import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentMessage } from "../src/agents/types.js";
import { AnthropicClient } from "../src/llm/anthropic.js";
import { LiveBrain, validatePlan } from "../src/llm/live.js";
import { OpenAIClient } from "../src/llm/openai.js";
import { ModelStopError } from "../src/llm/types.js";
import { actionOf, createHarness } from "./helpers.js";

/** A local HTTP server that speaks a provider's streaming format, so the real SDKs run unmodified. */
let server: Server | undefined;
const requests: any[] = [];

async function serve(respond: (body: any, call: number) => { status?: number; events?: Array<Record<string, unknown>> }): Promise<string> {
  requests.length = 0;
  server = createServer((request: IncomingMessage, response) => {
    let raw = "";
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      const body = JSON.parse(raw);
      requests.push(body);
      const { status = 200, events = [] } = respond(body, requests.length);
      if (status !== 200) return void response.writeHead(status, { "content-type": "application/json", "retry-after-ms": "1" }).end('{"type":"error","error":{"type":"overloaded_error","message":"busy"}}');
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of events) response.write(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`);
      response.end();
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

type Block = { type: "text"; text: string } | { type: "thinking"; signature: string } | { type: "tool_use"; id: string; name: string; input: unknown };

function anthropicEvents(blocks: Block[], stopReason: string): Array<Record<string, unknown>> {
  return [
    { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 50 } } },
    ...blocks.flatMap((block, index) => {
      const start = block.type === "text" ? { type: "text", text: "" } : block.type === "thinking" ? { type: "thinking", thinking: "", signature: "" } : { ...block, input: {} };
      const delta =
        block.type === "text" ? { type: "text_delta", text: block.text } : block.type === "thinking" ? { type: "signature_delta", signature: block.signature } : { type: "input_json_delta", partial_json: JSON.stringify(block.input) };
      return [{ type: "content_block_start", index, content_block: start }, { type: "content_block_delta", index, delta }, { type: "content_block_stop", index }];
    }),
    { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 20 } },
    { type: "message_stop" },
  ];
}

const anthropic = (baseURL: string) => new AnthropicClient({ apiKey: "test", supervisorModel: "claude-sonnet-5-6", workerModel: "claude-haiku-5-5", baseURL });
const openai = (baseURL: string) => new OpenAIClient({ apiKey: "test", supervisorModel: "gpt-6.1-terra", workerModel: "gpt-6-luna", baseURL: `${baseURL}/v1` });
const ask = { tier: "worker" as const, system: "s", messages: [{ role: "user" as const, content: "hi" }] };

describe("Anthropic adapter", () => {
  it("runs a full workflow: plan, tool call, tool result, summary", async () => {
    const url = await serve((body) => {
      if (body.output_config.format) {
        return { events: anthropicEvents([{ type: "text", text: JSON.stringify({ rationale: "One query.", delegations: [{ id: "d1", agent: "DataAgent", objective: "Count customers", depends_on: [] }] }) }], "end_turn") };
      }
      if (!body.tools) return { events: anthropicEvents([{ type: "text", text: "There are 8 customers." }], "end_turn") };
      if (body.messages.length === 1) {
        return { events: anthropicEvents([{ type: "thinking", signature: "sig-1" }, { type: "text", text: "Counting." }, { type: "tool_use", id: "tu_1", name: "db__query", input: { sql: "SELECT COUNT(*) AS n FROM customers" } }], "tool_use") };
      }
      return { events: anthropicEvents([{ type: "text", text: "8 customers." }], "end_turn") };
    });
    const app = await createHarness({ brains: [new LiveBrain(anthropic(url))] });
    try {
      const detail = await app.run({ task: "How many customers do we have?" });
      expect(detail.workflow).toMatchObject({ status: "completed", engine: "anthropic", summary: "There are 8 customers." });
      expect(actionOf(detail, "db.query")[0].status).toBe("executed");
      expect(requests.map((body) => body.model)).toEqual(["claude-sonnet-5-6", "claude-haiku-5-5", "claude-haiku-5-5", "claude-haiku-5-5"]);
      // Thinking and tool_use blocks go back exactly as they came, followed by the tool result.
      expect(requests[2].messages[1].content).toEqual([
        { type: "thinking", thinking: "", signature: "sig-1" },
        { type: "text", text: "Counting." },
        { type: "tool_use", id: "tu_1", name: "db__query", input: { sql: "SELECT COUNT(*) AS n FROM customers" } },
      ]);
      expect(requests[2].messages[2].content[0]).toMatchObject({ type: "tool_result", tool_use_id: "tu_1", is_error: false });
      for (const body of requests) {
        for (const banned of ["temperature", "top_p", "top_k", "thinking", "tool_choice"]) expect(body).not.toHaveProperty(banned);
        expect(body.messages.at(-1).role).toBe("user");
      }
    } finally {
      await app.close();
    }
  });

  it("retries an overloaded API and prices the usage", async () => {
    const url = await serve((_body, call) => (call === 1 ? { status: 529 } : { events: anthropicEvents([{ type: "text", text: "ok" }], "end_turn") }));
    const response = await anthropic(url).chat(ask);
    expect(requests).toHaveLength(2);
    expect(response.usage).toMatchObject({ inputTokens: 150, outputTokens: 20, estimated: false });
    expect(response.usage.costUsd).toBeCloseTo((100 * 0.1 + 50 * 0.01 + 20 * 0.5) / 1e6, 12);
  });

  it.each(["refusal", "max_tokens"])("does not run tools when the model stops with %s", async (reason) => {
    const url = await serve(() => ({ events: anthropicEvents([{ type: "tool_use", id: "t", name: "db__query", input: {} }], reason) }));
    await expect(anthropic(url).chat(ask)).rejects.toBeInstanceOf(ModelStopError);
  });
});

describe("OpenAI adapter", () => {
  const completed = (output: unknown[]) => ({ type: "response.completed", response: { id: "r", output, usage: { input_tokens: 100, output_tokens: 10, input_tokens_details: { cached_tokens: 40 } } } });

  it("reads text and tool calls, and sends the native items back", async () => {
    const output = [
      { type: "reasoning", id: "rs", summary: [], encrypted_content: "abc" },
      { type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Looking.", annotations: [] }] },
      { type: "function_call", id: "fc", call_id: "call_1", name: "db__query", arguments: '{"sql":"SELECT 1"}', status: "completed" },
    ];
    const url = await serve(() => ({ events: [{ type: "response.output_text.delta", delta: "Looking." }, completed(output)] }));
    const deltas: string[] = [];
    const first = await openai(url).chat({ ...ask, onText: (delta) => deltas.push(delta) });
    expect(first).toMatchObject({ text: "Looking.", toolCalls: [{ id: "call_1", tool: "db.query", args: { sql: "SELECT 1" } }] });
    expect(first.usage.costUsd).toBeCloseTo((60 * 0.1 + 40 * 0.01 + 10 * 0.5) / 1e6, 12);
    expect(deltas).toEqual(["Looking."]);

    const history: AgentMessage[] = [
      ...ask.messages,
      { role: "assistant", text: first.text, toolCalls: first.toolCalls, native: first.native },
      { role: "tool", results: [{ callId: "call_1", tool: "db.query", content: "1 row", isError: false }] },
    ];
    await openai(url).chat({ ...ask, messages: history });
    expect(requests[1].input).toEqual([{ role: "user", content: "hi" }, ...output, { type: "function_call_output", call_id: "call_1", output: "1 row" }]);
    expect(requests[1].store).toBe(false);
  });

  it("treats an incomplete response as a failure", async () => {
    const url = await serve(() => ({ events: [{ type: "response.incomplete", response: {} }] }));
    await expect(openai(url).chat(ask)).rejects.toBeInstanceOf(ModelStopError);
  });
});

describe("plan validation", () => {
  const delegation = (id: string, depends_on: string[] = []) => ({ id, agent: "DataAgent", objective: "x", depends_on });
  it("accepts a graph in order", () => {
    expect(validatePlan({ rationale: "", delegations: [delegation("a"), delegation("b", ["a"])] }).delegations[1]!.dependsOn).toEqual(["a"]);
  });
  it.each([
    ["a cycle", [delegation("a", ["b"]), delegation("b", ["a"])]],
    ["a duplicate id", [delegation("a"), delegation("a")]],
    ["an unknown agent", [{ ...delegation("a"), agent: "RootAgent" }]],
    ["too many steps", Array.from({ length: 7 }, (_, index) => delegation(`d${index}`))],
  ])("rejects %s", (_name, delegations) => {
    expect(() => validatePlan({ rationale: "", delegations })).toThrow();
  });
});
