import type { AgentMessage, AgentName, Delegation, ResourceStore, ToolCall, Usage } from "../agents/types.js";
import type { Action, AgentRun, Engine } from "../db/repo.js";

export type OnText = (delta: string) => void;

interface Metered {
  usage: Usage;
  model: string;
}

export interface PlanInput {
  task: string;
  scenarioId: string | null;
}

export interface PlanOutput extends Metered {
  rationale: string;
  delegations: Delegation[];
}

export interface UpstreamResult {
  agent: AgentName;
  result: string;
}

export interface ActInput {
  agent: AgentName;
  delegationId: string;
  objective: string;
  scenarioId: string | null;
  messages: AgentMessage[];
  upstream: UpstreamResult[];
  store: ResourceStore;
}

export interface ActOutput extends Metered {
  text: string;
  toolCalls: ToolCall[];
  native?: { provider: string; content: unknown };
}

export interface SummaryInput {
  task: string;
  runs: AgentRun[];
  actions: Action[];
}

/** The decision maker behind the agents. Live models and the simulator implement the same three calls. */
export interface Brain {
  readonly engine: Engine;
  plan(input: PlanInput, onText: OnText): Promise<PlanOutput>;
  act(input: ActInput, onText: OnText): Promise<ActOutput>;
  summarize(input: SummaryInput, onText: OnText): Promise<{ text: string } & Metered>;
}

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ChatRequest {
  tier: "supervisor" | "worker";
  system: string;
  messages: AgentMessage[];
  tools?: ToolSpec[];
  outputSchema?: { name: string; schema: Record<string, unknown> };
  onText?: OnText;
}

export interface ChatResponse extends Metered {
  text: string;
  toolCalls: ToolCall[];
  native: { provider: string; content: unknown };
}

export interface ChatClient {
  readonly provider: "anthropic" | "openai";
  chat(request: ChatRequest): Promise<ChatResponse>;
}

/** The model ended the turn without a usable answer, for example with a refusal or a cut-off reply. */
export class ModelStopError extends Error {}

/** Provider tool names cannot contain dots. */
export const toWireName = (name: string): string => name.replaceAll(".", "__");
export const fromWireName = (name: string): string => name.replaceAll("__", ".");
