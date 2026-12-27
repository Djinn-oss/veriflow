import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { ConflictError, type Orchestrator } from "../agents/orchestrator.js";
import { SCENARIOS } from "../agents/scenarios.js";
import { getTool, TOOLS, ToolInputError } from "../agents/tools.js";
import { WORKER_AGENTS } from "../agents/types.js";
import type { Approval, Repo, Workflow } from "../db/repo.js";
import type { AuditChain } from "../firewall/auditChain.js";
import { vaultValues, type FirewallEngine } from "../firewall/engine.js";
import { redact, scan } from "../firewall/injectionScanner.js";
import { DEFAULT_POLICY, evaluatePolicies, toYaml } from "../firewall/policyEngine.js";
import type { BrainRouter } from "../llm/provider.js";
import { newId } from "../util.js";
import type { StreamHub } from "../ws/streamHub.js";

export interface ApiDeps {
  repo: Repo;
  audit: AuditChain;
  firewall: FirewallEngine;
  orchestrator: Orchestrator;
  brains: BrainRouter;
  hub: StreamHub;
}

export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

/** The workspace id is a random UUID made by the browser. Knowing it is what gives access to the workspace. */
export const WorkspaceId = z.uuid({ version: "v4" });

const StartBody = z.union([z.strictObject({ scenarioId: z.string().max(60) }), z.strictObject({ task: z.string().trim().min(3).max(1000) })]);
const DecisionBody = z.discriminatedUnion("decision", [
  z.strictObject({ decision: z.literal("approve"), note: z.string().max(500).optional() }),
  z.strictObject({ decision: z.literal("reject"), note: z.string().max(500).optional() }),
  z.strictObject({ decision: z.literal("modify"), note: z.string().max(500).optional(), args: z.record(z.string(), z.unknown()) }),
]);
const PolicyPatch = z.strictObject({ enabled: z.boolean().optional(), params: z.record(z.string(), z.number()).optional() });
const SettingsPatch = z.strictObject({ chaos: z.enum(["off", "flaky", "slack_outage"]) });
const EvaluateBody = z.strictObject({
  agent: z.enum(WORKER_AGENTS),
  tool: z.string().max(100),
  args: z.record(z.string(), z.unknown()),
  /** Untrusted text the agent has read. It is scanned and sets the taint of this call. */
  context: z.string().max(20_000).optional(),
});
const AuditQuery = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100), before: z.coerce.number().int().positive().optional() });
const IdParams = z.object({ id: z.string().max(80) });

const MAX_ACTIVE_WORKFLOWS = 5;

export function registerApi(app: FastifyInstance, deps: ApiDeps): void {
  const { repo, audit, firewall, orchestrator, brains, hub } = deps;

  const workspaceOf = (request: FastifyRequest): string => {
    const parsed = WorkspaceId.safeParse(request.headers["x-veriflow-workspace"]);
    if (!parsed.success) throw new HttpError(400, "Send a random UUID v4 in the x-veriflow-workspace header");
    const { created } = repo.ensureWorkspace(parsed.data);
    if (created) audit.append(parsed.data, null, "workspace.created", { policyRules: DEFAULT_POLICY.rules.length });
    return parsed.data;
  };
  const workflowOf = (request: FastifyRequest): Workflow => {
    const workflow = repo.workflow(IdParams.parse(request.params).id);
    if (!workflow || workflow.workspaceId !== workspaceOf(request)) throw new HttpError(404, "Workflow not found");
    return workflow;
  };
  const publicWorkflow = (workflow: Workflow) => ({ workflow, runs: orchestrator.runViews(workflow), spans: repo.spans(workflow.id), actions: repo.actions(workflow.id) });
  const publicApproval = (approval: Approval) => {
    const action = repo.action(approval.actionId)!;
    return { ...approval, action, task: repo.workflow(approval.workflowId)!.task, schema: z.toJSONSchema(getTool(action.tool)!.schema, { io: "input" }) };
  };
  const publicSettings = (workspaceId: string) => {
    const { chaos, tamper } = repo.settings(workspaceId);
    return { chaos, tamperedSeq: tamper?.seq ?? null, breakers: orchestrator.breakers.states(workspaceId) };
  };
  const pushStats = (workspaceId: string) => hub.publish(workspaceId, { type: "stats", stats: repo.stats(workspaceId) });

  app.get("/api/health", () => {
    repo.db.prepare("SELECT 1").get();
    return { status: "ok", mode: brains.info().mode, uptimeSeconds: Math.round(process.uptime()), connections: hub.connections() };
  });

  app.get("/api/bootstrap", (request) => {
    const workspaceId = workspaceOf(request);
    return {
      mode: brains.info(),
      stats: repo.stats(workspaceId),
      settings: publicSettings(workspaceId),
      policies: repo.policies(workspaceId),
      approvals: repo.pendingApprovals(workspaceId).map(publicApproval),
      workflows: repo.workflows(workspaceId),
      scenarios: SCENARIOS.map(({ id, title, description, expected, task }) => ({ id, title, description, expected, task })),
      agents: WORKER_AGENTS.map((name) => ({ name, tools: DEFAULT_POLICY.grants[name] })),
      tools: TOOLS.map(({ name, title, system, capability, reversible }) => ({ name, title, system, capability, reversible })),
    };
  });

  // Workflows

  app.post("/api/workflows", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, (request, reply) => {
    const workspaceId = workspaceOf(request);
    const body = StartBody.parse(request.body);
    if (repo.activeWorkflowCount(workspaceId) >= MAX_ACTIVE_WORKFLOWS) throw new HttpError(429, `At most ${MAX_ACTIVE_WORKFLOWS} workflows can run at once. Wait for one to finish.`);
    reply.code(202);
    return { workflow: orchestrator.start(workspaceId, body) };
  });
  app.get("/api/workflows", (request) => ({ workflows: repo.workflows(workspaceOf(request)) }));
  app.get("/api/workflows/:id", (request) => publicWorkflow(workflowOf(request)));

  app.get("/api/workflows/:id/export", (request, reply) => {
    const workflow = workflowOf(request);
    reply.header("content-disposition", `attachment; filename="veriflow-${workflow.id}.json"`);
    return { format: "veriflow.trace/v1", exportedAt: new Date().toISOString(), ...publicWorkflow(workflow), audit: audit.forWorkflow(workflow.id), publicKey: audit.publicKeyPem() };
  });

  /** Judges every recorded action again with today's policy. Nothing is executed. */
  app.post("/api/workflows/:id/replay", (request) => {
    const workflow = workflowOf(request);
    const rules = repo.policies(workflow.workspaceId);
    const decisions = repo.actions(workflow.id).map((action) => {
      const now = evaluatePolicies(action.facts, rules);
      return { actionId: action.id, tool: action.tool, agent: action.agent, original: action.verdict, current: now.verdict, changed: now.verdict !== action.verdict, reason: now.reason };
    });
    return { ...publicWorkflow(workflow), decisions, changed: decisions.filter((decision) => decision.changed).length };
  });

  // Approvals

  app.get("/api/approvals", (request) => ({ approvals: repo.pendingApprovals(workspaceOf(request)).map(publicApproval) }));
  app.post("/api/approvals/:id/decision", (request) => {
    const workspaceId = workspaceOf(request);
    return { approval: orchestrator.decide(workspaceId, IdParams.parse(request.params).id, DecisionBody.parse(request.body)) };
  });

  // Policies

  app.get("/api/policies", (request) => ({ policies: repo.policies(workspaceOf(request)) }));
  app.get("/api/policies/export", (request, reply) => {
    reply.type("application/yaml").header("content-disposition", 'attachment; filename="veriflow-policy.yaml"');
    return toYaml(repo.policies(workspaceOf(request)));
  });
  app.patch("/api/policies/:id", (request) => {
    const workspaceId = workspaceOf(request);
    const { id } = IdParams.parse(request.params);
    const patch = PolicyPatch.parse(request.body);
    const rule = repo.policies(workspaceId).find((candidate) => candidate.id === id);
    if (!rule) throw new HttpError(404, "Policy not found");
    if (rule.locked && patch.enabled === false) throw new HttpError(403, "This guardrail is locked and cannot be turned off");
    const params = structuredClone(rule.params);
    for (const [name, value] of Object.entries(patch.params ?? {})) {
      const param = Object.hasOwn(params, name) ? params[name] : undefined;
      if (!param) throw new HttpError(400, `Unknown parameter ${name}`);
      if (value < param.min || value > param.max) throw new HttpError(400, `${param.label} must be between ${param.min} and ${param.max}`);
      param.value = value;
    }
    const next = { ...rule, params, enabled: patch.enabled ?? rule.enabled };
    repo.transaction(() => {
      repo.savePolicy(workspaceId, next);
      audit.append(workspaceId, null, "policy.changed", { rule: id, enabled: next.enabled, params: Object.fromEntries(Object.entries(params).map(([name, param]) => [name, param.value])), changedBy: "operator" });
    });
    return { policy: next };
  });
  app.post("/api/policies/reset", (request) => {
    const workspaceId = workspaceOf(request);
    repo.resetPolicies(workspaceId);
    audit.append(workspaceId, null, "policy.reset", { changedBy: "operator" });
    return { policies: repo.policies(workspaceId) };
  });

  // Audit chain

  app.get("/api/audit", (request) => {
    const query = AuditQuery.parse(request.query);
    return { entries: audit.list(workspaceOf(request), query), publicKey: audit.publicKeyPem() };
  });
  app.get("/api/audit/verify", (request) => audit.verify(workspaceOf(request)));
  app.get("/api/audit/export", (request, reply) => {
    const entries = audit.all(workspaceOf(request));
    reply.header("content-disposition", 'attachment; filename="veriflow-audit-chain.json"');
    return { format: "veriflow.audit/v1", exportedAt: new Date().toISOString(), publicKey: audit.publicKeyPem(), entries };
  });
  app.post("/api/audit/tamper", (request) => {
    const workspaceId = workspaceOf(request);
    if (repo.settings(workspaceId).tamper) throw new HttpError(409, "An entry is already tampered with. Restore it first.");
    const tamper = audit.tamper(workspaceId);
    if (!tamper) throw new HttpError(409, "Run a scenario first, so there is a decision to tamper with");
    repo.updateSettings(workspaceId, { tamper });
    return { seq: tamper.seq };
  });
  app.post("/api/audit/restore", (request) => {
    const workspaceId = workspaceOf(request);
    const { tamper } = repo.settings(workspaceId);
    if (tamper) {
      audit.restore(workspaceId, tamper.seq, tamper.original);
      repo.updateSettings(workspaceId, { tamper: null });
    }
    return audit.verify(workspaceId);
  });

  // Sandbox and settings

  app.get("/api/sandbox", (request) => {
    const store = repo.store(workspaceOf(request));
    const secrets = vaultValues(store);
    const resources = Object.fromEntries(
      store.kinds().map((kind) => {
        const records = store.list(kind);
        // Snapshot rows and vault values stay on the server.
        if (kind === "db_snapshot") return [kind, records.map(({ id, data: { rows: _rows, ...data } }) => ({ id, data }))];
        if (kind === "vault_secret") return [kind, records.map(({ id, data }) => ({ id, data: { ...data, value: "••••••••" } }))];
        return [kind, redact(records, secrets)];
      }),
    );
    return { resources };
  });
  app.patch("/api/settings", (request) => {
    const workspaceId = workspaceOf(request);
    const { chaos } = SettingsPatch.parse(request.body);
    repo.updateSettings(workspaceId, { chaos });
    orchestrator.breakers.reset(workspaceId);
    audit.append(workspaceId, null, "settings.changed", { chaos, changedBy: "operator" });
    return publicSettings(workspaceId);
  });
  app.post("/api/reset", (request) => {
    const workspaceId = workspaceOf(request);
    repo.deleteWorkspace(workspaceId);
    orchestrator.breakers.reset(workspaceId);
    repo.ensureWorkspace(workspaceId);
    audit.append(workspaceId, null, "workspace.reset", { changedBy: "operator" });
    hub.publish(workspaceId, { type: "reset" });
    return { ok: true };
  });

  // Gateway: any agent framework can ask for a verdict before it acts.

  app.post("/api/firewall/evaluate", (request) => {
    const workspaceId = workspaceOf(request);
    const body = EvaluateBody.parse(request.body);
    const tool = getTool(body.tool);
    if (!tool) throw new HttpError(400, `There is no tool named ${body.tool}`);
    const args = tool.schema.safeParse(body.args);
    if (!args.success) throw new HttpError(400, z.prettifyError(args.error));
    const secrets = vaultValues(repo.store(workspaceId));
    const contextScan = scan(body.context ?? "", { vaultValues: secrets });
    const actionId = newId("act");
    const inspection = firewall.inspect({
      workspaceId, workflowId: null, actionId, createdAt: new Date().toISOString(), agent: body.agent, tool, args: args.data as Record<string, unknown>,
      taint: body.context && contextScan.taint === "clean" ? "untrusted" : contextScan.taint,
    });
    const { decision, simulation, risk, actionHash, timings, scan: findings } = inspection;
    const entry = audit.append(workspaceId, null, "gateway.evaluated", { actionId, actionHash, agent: body.agent, tool: tool.name, args: inspection.redactedArgs, verdict: decision.verdict, rule: decision.ruleId, risk: risk.score });
    pushStats(workspaceId);
    return { actionId, verdict: decision.verdict, rule: decision.ruleId, reason: decision.reason, remediation: decision.remediation, risk, simulation, findings, contextFindings: contextScan, actionHash, auditHash: entry.hash, timings };
  });

  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    if (error instanceof z.ZodError) return reply.code(400).send({ error: z.prettifyError(error) });
    if (error instanceof ToolInputError) return reply.code(400).send({ error: error.message });
    if (error instanceof ConflictError) return reply.code(409).send({ error: error.message });
    const status = error.statusCode ?? 500;
    if (status < 500) return reply.code(status).send({ error: error.message });
    request.log.error({ err: error }, "Request failed");
    return reply.code(500).send({ error: "Something went wrong on the server" });
  });
}
