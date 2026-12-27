export type Verdict = "allow" | "require_approval" | "block";
export type ActionStatus = "allowed" | "awaiting_approval" | "executed" | "blocked" | "rejected" | "failed";
export type SpanStatus = "running" | "ok" | "blocked" | "paused" | "rejected" | "error";
export type Chaos = "off" | "flaky" | "slack_outage";
export type Args = Record<string, unknown>;

export interface Workflow {
  id: string;
  task: string;
  scenarioId: string | null;
  engine: "simulator" | "anthropic" | "openai";
  status: "running" | "paused" | "completed" | "failed";
  rationale: string;
  summary: string;
  createdAt: string;
  finishedAt: string | null;
}

export interface Run {
  id: string;
  delegationId: string;
  agent: string;
  objective: string;
  dependsOn: string[];
  status: "pending" | "running" | "paused" | "completed" | "failed";
  result: string;
  taint: "clean" | "untrusted" | "hostile";
}

export interface Span {
  id: string;
  workflowId: string;
  seq: number;
  actionId: string | null;
  kind: "plan" | "llm" | "firewall" | "approval" | "tool" | "retry" | "fallback" | "summary";
  name: string;
  agent: string | null;
  tool: string | null;
  status: SpanStatus;
  startedAt: string;
  durationMs: number | null;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  attributes: Record<string, any>;
  hash: string | null;
}

export interface Finding {
  category: "injection" | "secret" | "pii" | "privilege";
  rule: string;
  label: string;
  severity: string;
  excerpt: string;
  path: string;
}

export interface Change {
  kind: string;
  id: string;
  op: "create" | "update" | "delete";
  before: Args | null;
  after: Args | null;
}

export interface Simulation {
  ok: boolean;
  error?: string;
  summary: string;
  changes: Change[];
  changeCount: number;
  rowsAffected: number;
  populationSize: number;
  exposureCents: number;
  request?: { method: string; endpoint: string; body?: unknown };
  fingerprint: string;
}

export interface RuleEvaluation {
  ruleId: string;
  name: string;
  effect: "block" | "require_approval";
  matched: boolean;
  reason: string;
}

export interface Action {
  id: string;
  workflowId: string;
  agent: string;
  tool: string;
  args: Args;
  verdict: Verdict;
  status: ActionStatus;
  decision: { verdict: Verdict; reason: string; remediation: string; ruleId: string | null; evaluations: RuleEvaluation[] };
  scan: { findings: Finding[]; injectionScore: number };
  simulation: Simulation;
  risk: { score: number; factors: Array<{ label: string; points: number }> };
  actionHash: string;
  overheadUs: number;
  preventedCents: number;
  attempts: number;
}

export interface Approval {
  id: string;
  workflowId: string;
  drift: boolean;
  task: string;
  createdAt: string;
  action: Action;
  schema: { properties?: Record<string, { type?: string; enum?: string[] }> };
}

export interface PolicyParam {
  label: string;
  value: number;
  min: number;
  max: number;
  unit: "usd" | "rows" | "points" | "calls";
}

export interface Policy {
  id: string;
  name: string;
  description: string;
  effect: "block" | "require_approval";
  severity: string;
  locked: boolean;
  enabled: boolean;
  params: Record<string, PolicyParam>;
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

export interface Scenario {
  id: string;
  title: string;
  description: string;
  expected: "allow" | "approval" | "block";
  task: string;
}

export interface Settings {
  chaos: Chaos;
  tamperedSeq: number | null;
  breakers: Record<string, string>;
}

export interface Bootstrap {
  mode: { mode: "live" | "simulator"; engine: string; models: { supervisor: string; worker: string } | null; reason: string };
  stats: Stats;
  settings: Settings;
  policies: Policy[];
  approvals: Approval[];
  workflows: Workflow[];
  scenarios: Scenario[];
}

export interface Detail {
  workflow: Workflow;
  runs: Run[];
  spans: Span[];
  actions: Action[];
}

export interface ReplayResult extends Detail {
  decisions: Array<{ actionId: string; tool: string; agent: string; original: Verdict; current: Verdict; changed: boolean; reason: string }>;
  changed: number;
}

export interface AuditEntry {
  seq: number;
  workflowId: string | null;
  kind: string;
  payload: string;
  payloadHash: string;
  prevHash: string;
  hash: string;
  signature: string;
  createdAt: string;
}

export interface VerifyResult {
  valid: boolean;
  checked: number;
  headHash: string;
  brokenAt: number | null;
  reason: string | null;
  durationMs: number;
}

export type StreamEvent =
  | { type: "workflow"; workflow: Workflow; runs: Run[] }
  | { type: "span"; span: Span }
  | { type: "action"; action: Action }
  | { type: "token"; workflowId: string; spanId: string; delta: string }
  | { type: "approvals"; count: number }
  | { type: "stats"; stats: Stats }
  | { type: "reset" };
