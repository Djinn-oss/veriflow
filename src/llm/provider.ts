import type { Config } from "../config.js";
import type { Engine, Repo } from "../db/repo.js";
import { AnthropicClient } from "./anthropic.js";
import { LiveBrain } from "./live.js";
import { OpenAIClient } from "./openai.js";
import { SimulatorBrain } from "./simulator.js";
import type { Brain } from "./types.js";

export interface ModeInfo {
  mode: "live" | "simulator";
  engine: Engine;
  models: { supervisor: string; worker: string } | null;
  reason: string;
}

/** Chooses the brain for each call and the fallback order: Anthropic, OpenAI, simulator. */
export class BrainRouter {
  private readonly brains = new Map<Engine, Brain>();
  private readonly order: Engine[] = [];

  constructor(
    private readonly config: Config,
    private readonly repo: Repo,
    overrides: Brain[] = [],
  ) {
    if (overrides.length > 0) overrides.forEach((brain) => this.register(brain));
    else if (config.DEMO_MODE !== "simulator") {
      if (config.ANTHROPIC_API_KEY) {
        this.register(new LiveBrain(new AnthropicClient({ apiKey: config.ANTHROPIC_API_KEY, supervisorModel: config.ANTHROPIC_SUPERVISOR_MODEL, workerModel: config.ANTHROPIC_WORKER_MODEL })));
      }
      if (config.OPENAI_API_KEY) {
        this.register(new LiveBrain(new OpenAIClient({ apiKey: config.OPENAI_API_KEY, supervisorModel: config.OPENAI_SUPERVISOR_MODEL, workerModel: config.OPENAI_WORKER_MODEL })));
      }
    }
    if (!this.brains.has("simulator")) this.register(new SimulatorBrain(config.SIM_SPEED));
  }

  private register(brain: Brain): void {
    this.brains.set(brain.engine, brain);
    this.order.push(brain.engine);
  }

  private overBudget(): boolean {
    return this.repo.tokensUsedToday() >= this.config.LIVE_DAILY_TOKEN_BUDGET;
  }

  /** Scenarios are scripted so every judge sees the same attack. Custom tasks use a live model when there is one. */
  engineFor(scenarioId: string | null): Engine {
    return scenarioId !== null || this.overBudget() ? "simulator" : this.order[0]!;
  }

  /** The brains to try, best first, starting with the engine the workflow was created with. */
  candidates(engine: Engine): Brain[] {
    const start = engine !== "simulator" && this.overBudget() ? "simulator" : engine;
    const index = Math.max(0, this.order.indexOf(start));
    return this.order.slice(index).map((name) => this.brains.get(name)!);
  }

  info(): ModeInfo {
    const engine = this.order[0]!;
    if (engine === "simulator") return { mode: "simulator", engine, models: null, reason: "No LLM key is set. Agents run on the deterministic simulator." };
    if (this.overBudget()) return { mode: "simulator", engine: "simulator", models: null, reason: "The daily live LLM budget is used up. Agents run on the simulator until midnight UTC." };
    const anthropic = engine === "anthropic";
    return {
      mode: "live",
      engine,
      models: {
        supervisor: anthropic ? this.config.ANTHROPIC_SUPERVISOR_MODEL : this.config.OPENAI_SUPERVISOR_MODEL,
        worker: anthropic ? this.config.ANTHROPIC_WORKER_MODEL : this.config.OPENAI_WORKER_MODEL,
      },
      reason: "Custom tasks use the live model. One-click scenarios are scripted.",
    };
  }
}
