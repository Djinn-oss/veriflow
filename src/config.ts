import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const here = path.dirname(fileURLToPath(import.meta.url));
/** Repository root. `src/` and `dist/` are both one level below it. */
export const ROOT = path.resolve(here, "..");

const blankToUndefined = (value: unknown) => (value === "" ? undefined : value);
const optionalString = z.preprocess(blankToUndefined, z.string().optional());

const EnvSchema = z.object({
  PORT: z.coerce.number().int().min(0).max(65535).default(8080),
  HOST: z.string().default("0.0.0.0"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  /** auto: live LLM when a key exists, simulator otherwise. simulator: never call an LLM. live: require a key. */
  DEMO_MODE: z.enum(["auto", "simulator", "live"]).default("auto"),
  DATA_DIR: z.preprocess(blankToUndefined, z.string().default(path.join(ROOT, "data"))),
  ANTHROPIC_API_KEY: optionalString,
  ANTHROPIC_SUPERVISOR_MODEL: z.preprocess(blankToUndefined, z.string().default("claude-sonnet-5-6")),
  ANTHROPIC_WORKER_MODEL: z.preprocess(blankToUndefined, z.string().default("claude-haiku-5-5")),
  OPENAI_API_KEY: optionalString,
  OPENAI_SUPERVISOR_MODEL: z.preprocess(blankToUndefined, z.string().default("gpt-6.1-terra")),
  OPENAI_WORKER_MODEL: z.preprocess(blankToUndefined, z.string().default("gpt-6-luna")),
  /** Hard ceiling on live LLM tokens per UTC day for the whole server. Above it, runs use the simulator. */
  LIVE_DAILY_TOKEN_BUDGET: z.coerce.number().int().min(0).default(2_000_000),
  /** Multiplier on simulated LLM and tool latency. 0 disables the delays. */
  SIM_SPEED: z.coerce.number().min(0).max(10).default(1),
  /** Base64 Ed25519 PKCS#8 private key. Generated and stored in DATA_DIR when absent. */
  AUDIT_SIGNING_KEY: optionalString,
  /** Comma-separated origins allowed to call the API cross-origin. Same-origin only when empty. */
  CORS_ORIGINS: optionalString,
  WORKSPACE_TTL_HOURS: z.coerce.number().min(1).default(72),
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(10).default(300),
  TRUST_PROXY: z.enum(["true", "false"]).default("true"),
});

export type Config = z.infer<typeof EnvSchema>;

export function loadConfig(overrides: Partial<Record<keyof Config, unknown>> = {}): Config {
  const envFile = path.join(ROOT, ".env");
  if (existsSync(envFile) && process.env.NODE_ENV !== "test") process.loadEnvFile(envFile);
  const config = EnvSchema.parse({ ...process.env, ...overrides });
  if (config.DEMO_MODE === "live" && !config.ANTHROPIC_API_KEY && !config.OPENAI_API_KEY) {
    throw new Error("DEMO_MODE=live needs ANTHROPIC_API_KEY or OPENAI_API_KEY");
  }
  return config;
}
