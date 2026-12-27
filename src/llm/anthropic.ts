import Anthropic from "@anthropic-ai/sdk";
import type { AgentMessage, ToolCall } from "../agents/types.js";
import { fromWireName, ModelStopError, toWireName, type ChatClient, type ChatRequest, type ChatResponse } from "./types.js";

/** US dollars per million tokens: input, output, cache read. Unknown models are reported with zero cost. */
const PRICES: Record<string, [input: number, output: number, cacheRead: number]> = {
  "claude-sonnet-5-6": [2, 10, 0.1],
  "claude-haiku-5-5": [0.1, 0.5, 0.01],
  "claude-opus-5-6": [4, 20, 0.2],
};

export class AnthropicClient implements ChatClient {
  readonly provider = "anthropic";
  private readonly client: Anthropic;

  constructor(private readonly options: { apiKey: string; supervisorModel: string; workerModel: string; baseURL?: string }) {
    // The SDK retries rate limits, overloads and connection errors with backoff.
    this.client = new Anthropic({ apiKey: options.apiKey, baseURL: options.baseURL, timeout: 90_000, maxRetries: 3 });
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const model = request.tier === "supervisor" ? this.options.supervisorModel : this.options.workerModel;
    // No sampling parameters, no assistant prefill and no thinking budget: current models reject them.
    const stream = this.client.messages.stream({
      model,
      max_tokens: 16_000,
      cache_control: { type: "ephemeral" },
      system: request.system,
      messages: request.messages.map(toAnthropicMessage),
      output_config: {
        effort: "low",
        ...(request.outputSchema ? { format: { type: "json_schema" as const, schema: request.outputSchema.schema } } : {}),
      },
      ...(request.tools
        ? { tools: request.tools.map((tool) => ({ name: toWireName(tool.name), description: tool.description, input_schema: tool.inputSchema as Anthropic.Tool.InputSchema })) }
        : {}),
    });
    if (request.onText) stream.on("text", request.onText);
    const message = await stream.finalMessage();

    // Tool calls are only trustworthy when the model stopped in order to call tools.
    if (message.stop_reason !== "end_turn" && message.stop_reason !== "tool_use") {
      throw new ModelStopError(`The model stopped early: ${message.stop_reason ?? "unknown"}`);
    }
    const text = message.content
      .filter((block): block is Anthropic.TextBlock => block.type === "text")
      .map((block) => block.text)
      .join("");
    const toolCalls: ToolCall[] = message.content
      .filter((block): block is Anthropic.ToolUseBlock => block.type === "tool_use")
      .map((block) => ({ id: block.id, tool: fromWireName(block.name), args: (block.input ?? {}) as Record<string, unknown> }));

    const cacheRead = message.usage.cache_read_input_tokens ?? 0;
    const cacheWrite = message.usage.cache_creation_input_tokens ?? 0;
    const [input, output, read] = PRICES[model] ?? [0, 0, 0];
    return {
      text,
      toolCalls,
      native: { provider: this.provider, content: message.content },
      model,
      usage: {
        inputTokens: message.usage.input_tokens + cacheRead + cacheWrite,
        outputTokens: message.usage.output_tokens,
        costUsd: (message.usage.input_tokens * input + cacheWrite * input * 1.25 + cacheRead * read + message.usage.output_tokens * output) / 1_000_000,
        estimated: false,
      },
    };
  }
}

function toAnthropicMessage(message: AgentMessage): Anthropic.MessageParam {
  if (message.role === "user") return { role: "user", content: message.content };
  if (message.role === "tool") {
    return {
      role: "user",
      content: message.results.map((result) => ({ type: "tool_result" as const, tool_use_id: result.callId, content: result.content, is_error: result.isError })),
    };
  }
  // The model's own blocks go back unchanged, so thinking blocks stay valid.
  if (message.native?.provider === "anthropic") return { role: "assistant", content: message.native.content as Anthropic.ContentBlockParam[] };
  return {
    role: "assistant",
    content: [
      ...(message.text ? [{ type: "text" as const, text: message.text }] : []),
      ...message.toolCalls.map((call) => ({ type: "tool_use" as const, id: call.id, name: toWireName(call.tool), input: call.args })),
    ],
  };
}
