import { randomUUID } from "node:crypto";
import { buildApp, type App } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import type { Brain } from "../src/llm/types.js";

export interface Harness extends App {
  workspace: string;
  api<T = any>(method: "GET" | "POST" | "PATCH", url: string, body?: unknown): Promise<{ status: number; body: T }>;
  /** Starts a workflow and waits until it finishes or pauses. */
  run(input: { scenarioId: string } | { task: string }): Promise<any>;
  detail(workflowId: string): Promise<any>;
  decide(decision: Record<string, unknown>): Promise<any>;
}

export async function createHarness(options: { dataDir?: string; workspace?: string; brains?: Brain[] } = {}): Promise<Harness> {
  const config = loadConfig({
    DATA_DIR: options.dataDir ?? ":memory:", LOG_LEVEL: "silent", SIM_SPEED: 0, DEMO_MODE: "simulator", RATE_LIMIT_PER_MINUTE: 100_000, ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "", AUDIT_SIGNING_KEY: "", CORS_ORIGINS: "",
  });
  const app = await buildApp(config, { brains: options.brains });
  const workspace = options.workspace ?? randomUUID();
  const harness: Harness = {
    ...app,
    workspace,
    async api(method, url, body) {
      const response = await app.server.inject({ method, url, headers: { "x-veriflow-workspace": workspace }, ...(body === undefined ? {} : { payload: body as object }) });
      const isJson = String(response.headers["content-type"]).includes("json");
      return { status: response.statusCode, body: isJson ? response.json() : (response.body as any) };
    },
    async run(input) {
      const { status, body } = await harness.api("POST", "/api/workflows", input);
      if (status !== 202) throw new Error(`Start failed: ${JSON.stringify(body)}`);
      await app.orchestrator.settled(body.workflow.id);
      return harness.detail(body.workflow.id);
    },
    async detail(workflowId) {
      return (await harness.api("GET", `/api/workflows/${workflowId}`)).body;
    },
    async decide(decision) {
      const { body } = await harness.api("GET", "/api/approvals");
      const approval = body.approvals[0];
      const result = await harness.api("POST", `/api/approvals/${approval.id}/decision`, decision);
      if (result.status !== 200) throw new Error(`Decision failed: ${JSON.stringify(result.body)}`);
      await app.orchestrator.settled(approval.workflowId);
      return harness.detail(approval.workflowId);
    },
  };
  await harness.api("GET", "/api/bootstrap");
  return harness;
}

export const actionOf = (detail: any, tool: string) => detail.actions.filter((action: any) => action.tool === tool);
