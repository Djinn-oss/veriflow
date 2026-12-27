import type { Statement } from "better-sqlite3";
import type {
  AgentMessage, AgentName, Decision, Delegation, ResourceStore, RiskScore, ScanReport, Simulation, TaintLevel, ToolCall, ToolResult, Verdict,
} from "../agents/types.js";
import { GENESIS_HASH } from "../firewall/auditChain.js";
import { DEFAULT_POLICY, PolicyRuleSchema, type Facts, type PolicyRule } from "../firewall/policyEngine.js";
import { newId } from "../util.js";
import type { Db } from "./schema.js";
import { seedStore } from "./seed.js";

export type Engine = "simulator" | "anthropic" | "openai";
export type WorkflowStatus = "running" | "paused" | "completed" | "failed";
export type RunStatus = "pending" | "running" | "paused" | "completed" | "failed";
export type ActionStatus = "inspecting" | "allowed" | "awaiting_approval" | "executed" | "blocked" | "rejected" | "failed";
export type ChaosMode = "off" | "flaky" | "slack_outage";
export type SpanKind = "plan" | "llm" | "firewall" | "approval" | "tool" | "retry" | "fallback" | "summary";
export type SpanStatus = "running" | "ok" | "blocked" | "paused" | "rejected" | "error";

export interface WorkspaceSettings {
  chaos: ChaosMode;
  tamper: { seq: number; original: string } | null;
}

export interface Workflow {
  id: string;
  workspaceId: string;
  task: string;
  scenarioId: string | null;
  engine: Engine;
  status: WorkflowStatus;
  rationale: string;
  summary: string;
  createdAt: string;
  finishedAt: string | null;
}

/** The action an agent run is currently busy with. It is stored, so a restart resumes the same action. */
export interface CurrentAction {
  actionId: string;
  createdAt: string;
  call: ToolCall;
  approvalId: string | null;
  attempts: number;
  /** Set on fallback calls, so an outage cannot start a chain of fallbacks. */
  viaFallback: boolean;
}

export interface RunState {
  messages: AgentMessage[];
  queue: ToolCall[];
  results: ToolResult[];
  current: CurrentAction | null;
  taint: TaintLevel;
  turns: number;
}

export interface AgentRun {
  id: string;
  workflowId: string;
  delegationId: string;
  agent: AgentName;
  objective: string;
  dependsOn: string[];
  status: RunStatus;
  result: string;
  state: RunState;
}

export interface Span {
  id: string;
  workflowId: string;
  seq: number;
  actionId: string | null;
  kind: SpanKind;
  name: string;
  agent: string | null;
  tool: string | null;
  status: SpanStatus;
  startedAt: string;
  durationMs: number | null;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  attributes: Record<string, unknown>;
  hash: string | null;
}

export interface Action {
  id: string;
  workspaceId: string;
  workflowId: string;
  runId: string;
  agent: string;
  tool: string;
  /** Redacted. Raw arguments exist only in the run state while the action is open. */
  args: Record<string, unknown>;
  verdict: Verdict;
  status: ActionStatus;
  facts: Facts;
  decision: Decision;
  scan: ScanReport;
  simulation: Simulation;
  risk: RiskScore;
  actionHash: string;
  overheadUs: number;
  preventedCents: number;
  attempts: number;
  createdAt: string;
}

export interface Approval {
  id: string;
  workspaceId: string;
  workflowId: string;
  runId: string;
  actionId: string;
  spanId: string;
  status: "pending" | "approved" | "modified" | "rejected" | "superseded";
  drift: boolean;
  fingerprint: string;
  note: string;
  modifiedArgs: Record<string, unknown> | null;
  createdAt: string;
  decidedAt: string | null;
}

export interface Stats {
  workflows: number;
  actions: number;
  allowed: number;
  blocked: number;
  awaiting: number;
  preventedCents: number;
  firewallP50Ms: number;
  firewallP95Ms: number;
  tokens: number;
  costUsd: number;
}

type Row = Record<string, any>;
const json = JSON.stringify;

export class Repo {
  private readonly statements = new Map<string, Statement>();

  constructor(readonly db: Db) {}

  private sql(text: string): Statement {
    let statement = this.statements.get(text);
    if (!statement) this.statements.set(text, (statement = this.db.prepare(text)));
    return statement;
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  // Workspaces

  ensureWorkspace(id: string): { created: boolean } {
    const now = new Date().toISOString();
    if (this.sql("UPDATE workspaces SET last_seen_at = ? WHERE id = ?").run(now, id).changes > 0) return { created: false };
    this.transaction(() => {
      const settings: WorkspaceSettings = { chaos: "off", tamper: null };
      this.sql("INSERT INTO workspaces (id, settings, head_seq, head_hash, created_at, last_seen_at) VALUES (?,?,0,?,?,?)").run(id, json(settings), GENESIS_HASH, now, now);
      this.seedPolicies(id);
      seedStore(this.store(id));
    });
    return { created: true };
  }

  workspaceExists(id: string): boolean {
    return this.sql("SELECT 1 FROM workspaces WHERE id = ?").get(id) !== undefined;
  }

  deleteWorkspace(id: string): void {
    this.sql("DELETE FROM workspaces WHERE id = ?").run(id);
  }

  deleteIdleWorkspaces(olderThan: string): number {
    return this.sql("DELETE FROM workspaces WHERE last_seen_at < ?").run(olderThan).changes;
  }

  settings(id: string): WorkspaceSettings {
    return JSON.parse((this.sql("SELECT settings FROM workspaces WHERE id = ?").get(id) as Row).settings);
  }

  updateSettings(id: string, patch: Partial<WorkspaceSettings>): WorkspaceSettings {
    const next = { ...this.settings(id), ...patch };
    this.sql("UPDATE workspaces SET settings = ? WHERE id = ?").run(json(next), id);
    return next;
  }

  store(workspaceId: string): ResourceStore {
    return {
      get: <T>(kind: string, id: string) => {
        const row = this.sql("SELECT data FROM sandbox_resources WHERE workspace_id = ? AND kind = ? AND id = ?").get(workspaceId, kind, id) as Row | undefined;
        return row ? (JSON.parse(row.data) as T) : undefined;
      },
      list: <T>(kind: string) =>
        (this.sql("SELECT id, data FROM sandbox_resources WHERE workspace_id = ? AND kind = ? ORDER BY id").all(workspaceId, kind) as Row[]).map((row) => ({
          id: row.id as string,
          data: JSON.parse(row.data) as T,
        })),
      kinds: () => (this.sql("SELECT DISTINCT kind FROM sandbox_resources WHERE workspace_id = ? ORDER BY kind").all(workspaceId) as Row[]).map((row) => row.kind as string),
      put: (kind, id, data) => {
        this.sql(
          "INSERT INTO sandbox_resources (workspace_id, kind, id, data, updated_at) VALUES (?,?,?,?,?) ON CONFLICT (workspace_id, kind, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
        ).run(workspaceId, kind, id, json(data), new Date().toISOString());
      },
      delete: (kind, id) => {
        this.sql("DELETE FROM sandbox_resources WHERE workspace_id = ? AND kind = ? AND id = ?").run(workspaceId, kind, id);
      },
    };
  }

  // Policies

  private seedPolicies(workspaceId: string): void {
    const now = new Date().toISOString();
    DEFAULT_POLICY.rules.forEach((rule, position) => {
      this.sql("INSERT INTO policy_rules (workspace_id, id, position, enabled, definition, updated_at) VALUES (?,?,?,?,?,?)").run(workspaceId, rule.id, position, rule.enabled ? 1 : 0, json(rule), now);
    });
  }

  policies(workspaceId: string): PolicyRule[] {
    return (this.sql("SELECT enabled, definition FROM policy_rules WHERE workspace_id = ? ORDER BY position").all(workspaceId) as Row[]).map((row) => ({
      ...PolicyRuleSchema.parse(JSON.parse(row.definition)),
      enabled: row.enabled === 1,
    }));
  }

  savePolicy(workspaceId: string, rule: PolicyRule): void {
    this.sql("UPDATE policy_rules SET enabled = ?, definition = ?, updated_at = ? WHERE workspace_id = ? AND id = ?").run(rule.enabled ? 1 : 0, json(rule), new Date().toISOString(), workspaceId, rule.id);
  }

  resetPolicies(workspaceId: string): void {
    this.transaction(() => {
      this.sql("DELETE FROM policy_rules WHERE workspace_id = ?").run(workspaceId);
      this.seedPolicies(workspaceId);
    });
  }

  // Workflows

  createWorkflow(input: Pick<Workflow, "workspaceId" | "task" | "scenarioId" | "engine">): Workflow {
    const workflow: Workflow = { id: newId("wf"), status: "running", rationale: "", summary: "", createdAt: new Date().toISOString(), finishedAt: null, ...input };
    this.sql("INSERT INTO workflows (id, workspace_id, task, scenario_id, engine, status, created_at) VALUES (?,?,?,?,?,?,?)").run(workflow.id, workflow.workspaceId, workflow.task, workflow.scenarioId, workflow.engine, workflow.status, workflow.createdAt);
    return workflow;
  }

  private toWorkflow = (row: Row): Workflow => ({
    id: row.id, workspaceId: row.workspace_id, task: row.task, scenarioId: row.scenario_id, engine: row.engine, status: row.status, rationale: row.rationale, summary: row.summary, createdAt: row.created_at, finishedAt: row.finished_at,
  });

  workflow(id: string): Workflow | undefined {
    const row = this.sql("SELECT * FROM workflows WHERE id = ?").get(id) as Row | undefined;
    return row && this.toWorkflow(row);
  }

  workflows(workspaceId: string, limit = 25): Workflow[] {
    return (this.sql("SELECT * FROM workflows WHERE workspace_id = ? ORDER BY created_at DESC LIMIT ?").all(workspaceId, limit) as Row[]).map(this.toWorkflow);
  }

  unfinishedWorkflows(): Workflow[] {
    return (this.sql("SELECT * FROM workflows WHERE status = 'running'").all() as Row[]).map(this.toWorkflow);
  }

  activeWorkflowCount(workspaceId: string): number {
    return (this.sql("SELECT COUNT(*) AS n FROM workflows WHERE workspace_id = ? AND status = 'running'").get(workspaceId) as Row).n;
  }

  updateWorkflow(id: string, patch: Partial<Pick<Workflow, "status" | "rationale" | "summary" | "finishedAt" | "engine">>): Workflow {
    const next = { ...this.workflow(id)!, ...patch };
    this.sql("UPDATE workflows SET status = ?, rationale = ?, summary = ?, finished_at = ?, engine = ? WHERE id = ?").run(next.status, next.rationale, next.summary, next.finishedAt, next.engine, id);
    return next;
  }

  // Agent runs

  createRuns(workflowId: string, delegations: Delegation[]): void {
    this.transaction(() => {
      delegations.forEach((delegation, position) => {
        const state: RunState = { messages: [], queue: [], results: [], current: null, taint: "clean", turns: 0 };
        this.sql("INSERT INTO agent_runs (id, workflow_id, delegation_id, position, agent, objective, depends_on, status, state, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)").run(newId("run"), workflowId, delegation.id, position, delegation.agent, delegation.objective, json(delegation.dependsOn), "pending", json(state), new Date().toISOString());
      });
    });
  }

  private toRun = (row: Row): AgentRun => ({
    id: row.id, workflowId: row.workflow_id, delegationId: row.delegation_id, agent: row.agent, objective: row.objective, dependsOn: JSON.parse(row.depends_on), status: row.status, result: row.result, state: JSON.parse(row.state),
  });

  run(id: string): AgentRun | undefined {
    const row = this.sql("SELECT * FROM agent_runs WHERE id = ?").get(id) as Row | undefined;
    return row && this.toRun(row);
  }

  runs(workflowId: string): AgentRun[] {
    return (this.sql("SELECT * FROM agent_runs WHERE workflow_id = ? ORDER BY position").all(workflowId) as Row[]).map(this.toRun);
  }

  /** False when the run no longer exists, for example after the demo was reset. */
  saveRun(run: AgentRun): boolean {
    return this.sql("UPDATE agent_runs SET status = ?, result = ?, state = ?, updated_at = ? WHERE id = ?").run(run.status, run.result, json(run.state), new Date().toISOString(), run.id).changes > 0;
  }

  // Actions

  saveAction(action: Action): void {
    this.sql(
      `INSERT INTO actions (id, workspace_id, workflow_id, run_id, agent, tool, args, verdict, status, facts, decision, scan, simulation, risk, action_hash, overhead_us, prevented_cents, attempts, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT (id) DO UPDATE SET args = excluded.args, verdict = excluded.verdict, status = excluded.status, facts = excluded.facts, decision = excluded.decision, scan = excluded.scan,
         simulation = excluded.simulation, risk = excluded.risk, action_hash = excluded.action_hash, overhead_us = excluded.overhead_us, prevented_cents = excluded.prevented_cents, attempts = excluded.attempts`,
    ).run(
      action.id, action.workspaceId, action.workflowId, action.runId, action.agent, action.tool, json(action.args), action.verdict, action.status, json(action.facts), json(action.decision),
      json(action.scan), json(action.simulation), json(action.risk), action.actionHash, action.overheadUs, action.preventedCents, action.attempts, action.createdAt,
    );
  }

  private toAction = (row: Row): Action => ({
    id: row.id, workspaceId: row.workspace_id, workflowId: row.workflow_id, runId: row.run_id, agent: row.agent, tool: row.tool, args: JSON.parse(row.args), verdict: row.verdict, status: row.status,
    facts: JSON.parse(row.facts), decision: JSON.parse(row.decision), scan: JSON.parse(row.scan), simulation: JSON.parse(row.simulation), risk: JSON.parse(row.risk), actionHash: row.action_hash,
    overheadUs: row.overhead_us, preventedCents: row.prevented_cents, attempts: row.attempts, createdAt: row.created_at,
  });

  action(id: string): Action | undefined {
    const row = this.sql("SELECT * FROM actions WHERE id = ?").get(id) as Row | undefined;
    return row && this.toAction(row);
  }

  actions(workflowId: string): Action[] {
    return (this.sql("SELECT * FROM actions WHERE workflow_id = ? ORDER BY created_at, rowid").all(workflowId) as Row[]).map(this.toAction);
  }

  recentCalls(workspaceId: string, agent: string, sinceIso: string, excludeActionId: string): number {
    return (this.sql("SELECT COUNT(*) AS n FROM actions WHERE workspace_id = ? AND agent = ? AND created_at > ? AND id <> ?").get(workspaceId, agent, sinceIso, excludeActionId) as Row).n;
  }

  executedRefunds(workflowId: string, excludeActionId: string): { count: number; cents: number } {
    return this.sql(
      "SELECT COUNT(*) AS count, COALESCE(SUM(json_extract(simulation, '$.exposureCents')), 0) AS cents FROM actions WHERE workflow_id = ? AND tool = 'stripe.create_refund' AND status = 'executed' AND id <> ?",
    ).get(workflowId, excludeActionId) as { count: number; cents: number };
  }

  hasSnapshot(workflowId: string, tables: string[]): boolean {
    if (tables.length === 0) return false;
    const taken = new Set(
      (this.sql("SELECT json_extract(args, '$.table') AS name FROM actions WHERE workflow_id = ? AND tool = 'db.snapshot' AND status = 'executed'").all(workflowId) as Row[]).map((row) => String(row.name).toLowerCase()),
    );
    return tables.every((table) => taken.has(table));
  }

  // Spans

  insertSpan(span: Omit<Span, "seq">): Span {
    const seq = (this.sql("SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM trace_spans WHERE workflow_id = ?").get(span.workflowId) as Row).seq as number;
    this.sql(
      "INSERT INTO trace_spans (id, workflow_id, seq, action_id, kind, name, agent, tool, status, started_at, duration_ms, tokens_in, tokens_out, cost_usd, attributes, hash) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    ).run(span.id, span.workflowId, seq, span.actionId, span.kind, span.name, span.agent, span.tool, span.status, span.startedAt, span.durationMs, span.tokensIn, span.tokensOut, span.costUsd, json(span.attributes), span.hash);
    return { ...span, seq };
  }

  updateSpan(span: Span): void {
    this.sql("UPDATE trace_spans SET name = ?, status = ?, duration_ms = ?, tokens_in = ?, tokens_out = ?, cost_usd = ?, attributes = ?, hash = ? WHERE id = ?").run(span.name, span.status, span.durationMs, span.tokensIn, span.tokensOut, span.costUsd, json(span.attributes), span.hash, span.id);
  }

  private toSpan = (row: Row): Span => ({
    id: row.id, workflowId: row.workflow_id, seq: row.seq, actionId: row.action_id, kind: row.kind, name: row.name, agent: row.agent, tool: row.tool, status: row.status, startedAt: row.started_at,
    durationMs: row.duration_ms, tokensIn: row.tokens_in, tokensOut: row.tokens_out, costUsd: row.cost_usd, attributes: JSON.parse(row.attributes), hash: row.hash,
  });

  span(id: string): Span | undefined {
    const row = this.sql("SELECT * FROM trace_spans WHERE id = ?").get(id) as Row | undefined;
    return row && this.toSpan(row);
  }

  spans(workflowId: string): Span[] {
    return (this.sql("SELECT * FROM trace_spans WHERE workflow_id = ? ORDER BY seq").all(workflowId) as Row[]).map(this.toSpan);
  }

  /** Spans left open by a crash are closed before their run resumes. */
  closeOpenSpans(workflowId: string): void {
    this.sql("UPDATE trace_spans SET status = 'error', duration_ms = 0, attributes = json_set(attributes, '$.interrupted', json('true')) WHERE workflow_id = ? AND status = 'running'").run(workflowId);
  }

  // Approvals

  createApproval(input: Omit<Approval, "id" | "status" | "note" | "modifiedArgs" | "decidedAt" | "createdAt">): Approval {
    const approval: Approval = { ...input, id: newId("apr"), status: "pending", note: "", modifiedArgs: null, createdAt: new Date().toISOString(), decidedAt: null };
    this.sql("INSERT INTO approvals (id, workspace_id, workflow_id, run_id, action_id, span_id, status, drift, fingerprint, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)").run(approval.id, approval.workspaceId, approval.workflowId, approval.runId, approval.actionId, approval.spanId, approval.status, approval.drift ? 1 : 0, approval.fingerprint, approval.createdAt);
    return approval;
  }

  private toApproval = (row: Row): Approval => ({
    id: row.id, workspaceId: row.workspace_id, workflowId: row.workflow_id, runId: row.run_id, actionId: row.action_id, spanId: row.span_id, status: row.status, drift: row.drift === 1, fingerprint: row.fingerprint, note: row.note,
    modifiedArgs: row.modified_args ? JSON.parse(row.modified_args) : null, createdAt: row.created_at, decidedAt: row.decided_at,
  });

  approval(id: string): Approval | undefined {
    const row = this.sql("SELECT * FROM approvals WHERE id = ?").get(id) as Row | undefined;
    return row && this.toApproval(row);
  }

  pendingApprovals(workspaceId: string): Approval[] {
    return (this.sql("SELECT * FROM approvals WHERE workspace_id = ? AND status = 'pending' ORDER BY created_at").all(workspaceId) as Row[]).map(this.toApproval);
  }

  /** Returns false when someone decided first. The status check and the write are one statement. */
  decideApproval(id: string, status: Approval["status"], note: string, modifiedArgs: Record<string, unknown> | null): boolean {
    return this.sql("UPDATE approvals SET status = ?, note = ?, modified_args = ?, decided_at = ? WHERE id = ? AND status = 'pending'").run(status, note, modifiedArgs ? json(modifiedArgs) : null, new Date().toISOString(), id).changes === 1;
  }

  // Usage and stats

  tokensUsedToday(): number {
    return ((this.sql("SELECT tokens FROM llm_usage WHERE day = ?").get(new Date().toISOString().slice(0, 10)) as Row | undefined)?.tokens as number | undefined) ?? 0;
  }

  addTokens(tokens: number): void {
    this.sql("INSERT INTO llm_usage (day, tokens) VALUES (?, ?) ON CONFLICT (day) DO UPDATE SET tokens = tokens + excluded.tokens").run(new Date().toISOString().slice(0, 10), tokens);
  }

  stats(workspaceId: string): Stats {
    const counts = this.sql(
      `SELECT COUNT(*) AS actions, COALESCE(SUM(status = 'executed'), 0) AS allowed, COALESCE(SUM(status = 'blocked'), 0) AS blocked,
              COALESCE(SUM(status = 'awaiting_approval'), 0) AS awaiting, COALESCE(SUM(prevented_cents), 0) AS preventedCents
       FROM actions WHERE workspace_id = ?`,
    ).get(workspaceId) as Row;
    const usage = this.sql(
      "SELECT COALESCE(SUM(s.tokens_in + s.tokens_out), 0) AS tokens, COALESCE(SUM(s.cost_usd), 0) AS costUsd FROM trace_spans s JOIN workflows w ON w.id = s.workflow_id WHERE w.workspace_id = ?",
    ).get(workspaceId) as Row;
    const overhead = (this.sql("SELECT overhead_us AS us FROM actions WHERE workspace_id = ? ORDER BY overhead_us").all(workspaceId) as Row[]).map((row) => row.us as number);
    const percentile = (p: number) => (overhead.length === 0 ? 0 : overhead[Math.min(overhead.length - 1, Math.floor(p * overhead.length))]! / 1000);
    return {
      workflows: (this.sql("SELECT COUNT(*) AS n FROM workflows WHERE workspace_id = ?").get(workspaceId) as Row).n,
      actions: counts.actions, allowed: counts.allowed, blocked: counts.blocked, awaiting: counts.awaiting, preventedCents: counts.preventedCents,
      firewallP50Ms: percentile(0.5), firewallP95Ms: percentile(0.95), tokens: usage.tokens, costUsd: usage.costUsd,
    };
  }
}
