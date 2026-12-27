import type { z } from "zod";

export const WORKER_AGENTS = ["DevOpsAgent", "FinanceAgent", "DataAgent", "CommsAgent"] as const;
export type AgentName = (typeof WORKER_AGENTS)[number];

export type Verdict = "allow" | "require_approval" | "block";
export type Severity = "low" | "medium" | "high" | "critical";
export type TaintLevel = "clean" | "untrusted" | "hostile";

/** What a tool can do to the outside world. Policies reason about this, not about tool names alone. */
export type Capability =
  | "read"
  | "internal_comms"
  | "write"
  | "money"
  | "egress"
  | "privileged"
  | "secret"
  | "sql";

export type ToolSystem = "github" | "stripe" | "database" | "slack" | "email" | "cloud";

export interface ResourceStore {
  get<T = Record<string, unknown>>(kind: string, id: string): T | undefined;
  list<T = Record<string, unknown>>(kind: string): Array<{ id: string; data: T }>;
  kinds(): string[];
  put(kind: string, id: string, data: object): void;
  delete(kind: string, id: string): void;
}

export interface ToolContext {
  store: ResourceStore;
  /** Generated ids derive from the action id, so a dry run and the real run produce the same records. */
  actionId: string;
  now: string;
  agent: string;
}

export interface ToolOutput {
  summary: string;
  data: unknown;
  /** Dollar value exposed by this action, in cents. */
  exposureCents?: number;
  /** The request the integration sends upstream, shown in the dry-run preview. */
  request?: { method: string; endpoint: string; body?: unknown };
  /** For SQL and other bulk actions: rows in the target before the action. */
  populationSize?: number;
}

export interface ToolDefinition<S extends z.ZodType = z.ZodType> {
  name: string;
  title: string;
  system: ToolSystem;
  description: string;
  capability: Capability;
  reversible: boolean;
  /** True when the output contains text written by outsiders, such as inbound email. */
  untrustedOutput?: boolean;
  schema: S;
  run(ctx: ToolContext, args: z.infer<S>): ToolOutput;
  /** Alternative route when the upstream stays down. The fallback call passes the firewall again. */
  fallback?(args: z.infer<S>): { tool: string; args: Record<string, unknown> };
}

export interface ToolCall {
  id: string;
  tool: string;
  args: Record<string, unknown>;
}

export interface ToolResult {
  callId: string;
  tool: string;
  content: string;
  isError: boolean;
}

/** Provider-neutral transcript. `native` keeps the provider's own blocks so thinking survives round trips. */
export type AgentMessage =
  | { role: "user"; content: string }
  | { role: "assistant"; text: string; toolCalls: ToolCall[]; native?: { provider: string; content: unknown } }
  | { role: "tool"; results: ToolResult[] };

export interface Delegation {
  id: string;
  agent: AgentName;
  objective: string;
  dependsOn: string[];
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  /** True when token counts are estimated by the simulator and not reported by a provider. */
  estimated: boolean;
}

export interface Finding {
  category: "injection" | "secret" | "pii" | "privilege";
  rule: string;
  label: string;
  severity: Severity;
  excerpt: string;
  path: string;
}

export interface ScanReport {
  findings: Finding[];
  injectionScore: number;
  taint: TaintLevel;
}

export interface ResourceChange {
  kind: string;
  id: string;
  op: "create" | "update" | "delete";
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

export interface Simulation {
  ok: boolean;
  error?: string;
  summary: string;
  changes: ResourceChange[];
  changeCount: number;
  rowsAffected: number;
  populationSize: number;
  exposureCents: number;
  request?: ToolOutput["request"];
  fingerprint: string;
}

export interface RuleEvaluation {
  ruleId: string;
  name: string;
  effect: Exclude<Verdict, "allow">;
  severity: Severity;
  matched: boolean;
  reason: string;
}

export interface Decision {
  verdict: Verdict;
  reason: string;
  remediation: string;
  ruleId: string | null;
  evaluations: RuleEvaluation[];
}

export interface RiskScore {
  score: number;
  factors: Array<{ label: string; points: number }>;
}
