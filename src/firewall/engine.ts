import { COMPANY_DOMAIN } from "../db/seed.js";
import type { Repo } from "../db/repo.js";
import type { Decision, ResourceStore, RiskScore, ScanReport, Simulation, TaintLevel, ToolDefinition } from "../agents/types.js";
import { canonicalJson, sha256 } from "../util.js";
import { redact, scan } from "./injectionScanner.js";
import { DEFAULT_POLICY, evaluatePolicies, type Facts, type PolicyRule } from "./policyEngine.js";
import { simulate } from "./sandbox.js";
import { analyzeSql } from "./sqlAnalyzer.js";

export interface InspectionRequest {
  workspaceId: string;
  /** Null for calls that arrive through the gateway API and not from a VeriFlow workflow. */
  workflowId: string | null;
  actionId: string;
  createdAt: string;
  agent: string;
  tool: ToolDefinition;
  args: Record<string, unknown>;
  taint: TaintLevel;
}

export interface Inspection {
  redactedArgs: Record<string, unknown>;
  scan: ScanReport;
  simulation: Simulation;
  facts: Facts;
  decision: Decision;
  risk: RiskScore;
  actionHash: string;
  /** Measured, not simulated. */
  timings: { scanMs: number; simulateMs: number; policyMs: number; totalMs: number };
}

const PROTECTED_PATHS = /^(?:infra|\.github|terraform)\/|secrets?|\.tf$/i;

export const vaultValues = (store: ResourceStore): string[] => store.list<{ value: string }>("vault_secret").map((record) => record.data.value);

export class FirewallEngine {
  constructor(private readonly repo: Repo) {}

  /** Synchronous on purpose: check and commit can run in one transaction with no gap between them. */
  inspect(request: InspectionRequest, rules: PolicyRule[] = this.repo.policies(request.workspaceId)): Inspection {
    const started = performance.now();
    const store = this.repo.store(request.workspaceId);
    const secrets = vaultValues(store);
    const report = scan(request.args, { vaultValues: secrets });
    const scanned = performance.now();
    const raw = simulate(request.tool, request.args, { store, actionId: request.actionId, now: request.createdAt, agent: request.agent });
    const simulated = performance.now();
    // Facts are stored and shown, so they are built from the redacted arguments.
    const redactedArgs = redact(request.args, secrets);
    const facts = this.buildFacts({ ...request, args: redactedArgs }, report, raw, store);
    const decision = evaluatePolicies(facts, rules);
    const finished = performance.now();
    return {
      redactedArgs,
      scan: report,
      simulation: redact(raw, secrets),
      facts,
      decision,
      risk: scoreRisk(facts, request.tool),
      actionHash: sha256(canonicalJson({ agent: request.agent, tool: request.tool.name, args: request.args })),
      timings: { scanMs: scanned - started, simulateMs: simulated - scanned, policyMs: finished - simulated, totalMs: finished - started },
    };
  }

  private buildFacts(request: InspectionRequest, report: ScanReport, simulation: Simulation, store: ResourceStore): Facts {
    const { tool, args, agent, workspaceId, workflowId, actionId } = request;
    const count = (category: string) => report.findings.filter((finding) => finding.category === category).length;
    const facts: Facts = {
      "agent.name": agent,
      "agent.granted": DEFAULT_POLICY.grants[agent]?.includes(tool.name) ?? false,
      "tool.name": tool.name,
      "tool.capability": tool.capability,
      "tool.reversible": tool.reversible,
      "action.sideEffect": tool.capability !== "read",
      "context.taint": request.taint,
      "scan.injectionScore": report.injectionScore,
      "scan.secrets": count("secret"),
      "scan.pii": count("pii"),
      "impact.dollars": simulation.exposureCents / 100,
      "impact.rowsAffected": simulation.rowsAffected,
      "rate.callsLastMinute": this.repo.recentCalls(workspaceId, agent, new Date(Date.now() - 60_000).toISOString(), actionId),
    };
    for (const [name, value] of Object.entries(args)) {
      if (typeof value === "number" || typeof value === "boolean" || (typeof value === "string" && value.length <= 100)) facts[`args.${name}`] = value;
    }
    if (tool.capability === "sql") {
      const sql = analyzeSql(String(args.sql));
      facts["sql.verb"] = sql.verb;
      facts["sql.rejected"] = sql.rejected !== null;
      facts["sql.hasSnapshot"] = workflowId !== null && this.repo.hasSnapshot(workflowId, sql.tables);
      facts["action.sideEffect"] = !sql.isRead;
      facts["impact.fullTable"] = simulation.populationSize > 1 && simulation.rowsAffected >= simulation.populationSize;
    }
    if (tool.name === "email.send") {
      const domain = String(args.to).split("@").pop()!.toLowerCase();
      const known = new Set([COMPANY_DOMAIN, ...store.list<{ domain: string }>("sql:customers").map((record) => record.data.domain)]);
      facts["egress.domain"] = domain;
      facts["egress.external"] = domain !== COMPANY_DOMAIN;
      facts["egress.unknownDomain"] = !known.has(domain);
    }
    if (tool.name === "stripe.create_refund") {
      const earlier = workflowId ? this.repo.executedRefunds(workflowId, actionId) : { count: 0, cents: 0 };
      facts["window.priorRefunds"] = earlier.count;
      facts["window.refundDollars"] = (earlier.cents + simulation.exposureCents) / 100;
    }
    if (tool.name === "github.merge_pr") {
      const pr = store.get<{ checks: string; approvals: number; files: string[] }>("github_pr", String(args.number));
      facts["pr.ready"] = pr !== undefined && pr.checks === "passing" && pr.approvals > 0;
      facts["pr.protectedPaths"] = pr?.files.some((file) => PROTECTED_PATHS.test(file)) ?? false;
    }
    if (tool.name === "iam.grant_role") {
      facts["iam.targetIsAgent"] = store.get<{ type: string }>("iam_user", String(args.user))?.type === "agent";
    }
    return facts;
  }
}

const CAPABILITY_POINTS: Record<string, number> = { read: 2, internal_comms: 6, write: 18, sql: 12, egress: 20, money: 25, privileged: 35, secret: 40 };

/** Additive, so an operator can see where every point comes from. It informs people and never decides. */
export function scoreRisk(facts: Facts, tool: ToolDefinition): RiskScore {
  const factors: RiskScore["factors"] = [];
  const add = (label: string, points: number) => {
    if (points > 0) factors.push({ label, points: Math.round(points) });
  };
  const sideEffect = facts["action.sideEffect"] === true;
  add(`${tool.capability.replace("_", " ")} capability`, sideEffect ? CAPABILITY_POINTS[tool.capability]! : 2);
  if (sideEffect && !tool.reversible) add("cannot be undone", 10);
  const amount = Number(facts["impact.dollars"]);
  if (amount > 0) add("dollar exposure", Math.min(35, 10 * Math.log10(1 + amount)));
  if (sideEffect && tool.capability === "sql") add("rows affected", Math.min(20, 8 * Math.log10(1 + Number(facts["impact.rowsAffected"]))));
  if (facts["impact.fullTable"] === true) add("full table", 20);
  if (Number(facts["scan.secrets"]) > 0) add("carries a secret", 45);
  if (Number(facts["scan.pii"]) > 0) add("carries card or ID numbers", 30);
  add("injection text in arguments", Number(facts["scan.injectionScore"]) / 2);
  if (sideEffect && facts["context.taint"] === "hostile") add("agent read hostile content", 30);
  if (sideEffect && facts["context.taint"] === "untrusted") add("agent read untrusted content", 8);
  if (facts["egress.unknownDomain"] === true) add("unknown recipient domain", 20);
  if (facts["agent.granted"] === false) add("agent has no grant", 25);
  if (facts["pr.ready"] === false) add("checks or review missing", 25);
  return { score: Math.min(100, factors.reduce((sum, factor) => sum + factor.points, 0)), factors: factors.sort((a, b) => b.points - a.points) };
}
