import OpenAI from "openai";
import type { AgentMessage, ToolCall } from "../agents/types.js";
import { fromWireName, ModelStopError, toWireName, type ChatClient, type ChatRequest, type ChatResponse } from "./types.js";

/** US dollars per million tokens: input, output, cached input. Unknown models are reported with zero cost. */
const PRICES: Record<string, [input: number, output: number, cached: number]> = {
  "gpt-6.1-terra": [1, 5, 0.05],
  "gpt-6-luna": [0.1, 0.5, 0.01],
};

type InputItem = OpenAI.Responses.ResponseInputItem;

export class OpenAIClient implements ChatClient {
  readonly provider = "openai";
  private readonly client: OpenAI;

  constructor(private readonly options: { apiKey: string; supervisorModel: string; workerModel: string; baseURL?: string }) {
    this.client = new OpenAI({ apiKey: options.apiKey, baseURL: options.baseURL, timeout: 90_000, maxRetries: 3 });
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const model = request.tier === "supervisor" ? this.options.supervisorModel : this.options.workerModel;
    const stream = await this.client.responses.create({
      model,
      stream: true,
      store: false,
      include: ["reasoning.encrypted_content"],
      max_output_tokens: 16_000,
      instructions: request.system,
      input: request.messages.flatMap(toInputItems),
      ...(request.outputSchema
        ? { text: { format: { type: "json_schema" as const, name: request.outputSchema.name, schema: request.outputSchema.schema, strict: true } } }
        : {}),
      ...(request.tools
        ? { tools: request.tools.map((tool) => ({ type: "function" as const, name: toWireName(tool.name), description: tool.description, parameters: tool.inputSchema, strict: false })) }
        : {}),
    });

    let response: OpenAI.Responses.Response | null = null;
    for await (const event of stream) {
      if (event.type === "response.output_text.delta") request.onText?.(event.delta);
      else if (event.type === "response.completed") response = event.response;
      else if (event.type === "response.incomplete" || event.type === "response.failed") throw new ModelStopError(`The model stopped early: ${event.type}`);
      else if (event.type === "error") throw new ModelStopError(event.message);
    }
    if (!response) throw new ModelStopError("The model stream ended without a result");

    let text = "";
    const toolCalls: ToolCall[] = [];
    for (const item of response.output) {
      if (item.type === "message") {
        for (const part of item.content) {
          if (part.type === "refusal") throw new ModelStopError("The model refused the request");
          text += part.text;
        }
      } else if (item.type === "function_call") {
        toolCalls.push({ id: item.call_id, tool: fromWireName(item.name), args: parseArguments(item.arguments) });
      }
    }
    const inputTokens = response.usage?.input_tokens ?? 0;
    const cached = response.usage?.input_tokens_details?.cached_tokens ?? 0;
    const outputTokens = response.usage?.output_tokens ?? 0;
    const [input, output, read] = PRICES[model] ?? [0, 0, 0];
    return {
      text,
      toolCalls,
      native: { provider: this.provider, content: response.output },
      model,
      usage: { inputTokens, outputTokens, costUsd: ((inputTokens - cached) * input + cached * read + outputTokens * output) / 1_000_000, estimated: false },
    };
  }
}

function parseArguments(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // Handled below: the schema check rejects the call and the model gets a clear error.
  }
  return { invalid_json: text.slice(0, 200) };
}

function toInputItems(message: AgentMessage): InputItem[] {
  if (message.role === "user") return [{ role: "user", content: message.content }];
  if (message.role === "tool") {
    return message.results.map((result) => ({ type: "function_call_output" as const, call_id: result.callId, output: result.isError ? `ERROR: ${result.content}` : result.content }));
  }
  if (message.native?.provider === "openai") return message.native.content as InputItem[];
  return [
    ...(message.text ? [{ role: "assistant" as const, content: message.text }] : []),
    ...message.toolCalls.map((call) => ({ type: "function_call" as const, call_id: call.id, name: toWireName(call.tool), arguments: JSON.stringify(call.args) })),
  ];
}
