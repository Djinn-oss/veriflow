import type { ChaosMode } from "../db/repo.js";
import type { ToolSystem } from "./types.js";

/** An upstream problem that a retry can fix. */
export class TransientToolError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

export class CircuitOpenError extends Error {}

export const RETRY = { maxAttempts: 3, baseMs: 200, maxMs: 2000 };

/** Exponential backoff with full jitter. A Retry-After from the server sets the minimum. */
export function backoffMs(attempt: number, retryAfterMs = 0, random: () => number = Math.random): number {
  const ceiling = Math.min(RETRY.maxMs, RETRY.baseMs * 2 ** (attempt - 1));
  return Math.max(retryAfterMs, Math.round(ceiling / 2 + (random() * ceiling) / 2));
}

export type BreakerState = "closed" | "open" | "half_open";

/** Stops calling an upstream that keeps failing, then lets one probe through after a cooldown. */
export class CircuitBreaker {
  private failures = 0;
  private openedAt = 0;
  private probing = false;

  constructor(
    private readonly threshold = 3,
    private readonly cooldownMs = 10_000,
    private readonly now: () => number = Date.now,
  ) {}

  get state(): BreakerState {
    if (this.failures < this.threshold) return "closed";
    return this.now() - this.openedAt >= this.cooldownMs ? "half_open" : "open";
  }

  /** Throws when the call must not go out. */
  acquire(): void {
    const state = this.state;
    if (state === "open" || (state === "half_open" && this.probing)) throw new CircuitOpenError("The circuit is open");
    if (state === "half_open") this.probing = true;
  }

  success(): void {
    this.failures = 0;
    this.probing = false;
  }

  failure(): void {
    this.failures += 1;
    this.probing = false;
    if (this.failures >= this.threshold) this.openedAt = this.now();
  }
}

export class BreakerRegistry {
  private readonly breakers = new Map<string, CircuitBreaker>();

  for(workspaceId: string, system: ToolSystem): CircuitBreaker {
    const key = `${workspaceId}:${system}`;
    let breaker = this.breakers.get(key);
    if (!breaker) this.breakers.set(key, (breaker = new CircuitBreaker()));
    return breaker;
  }

  reset(workspaceId: string): void {
    for (const key of this.breakers.keys()) if (key.startsWith(`${workspaceId}:`)) this.breakers.delete(key);
  }

  states(workspaceId: string): Record<string, BreakerState> {
    return Object.fromEntries([...this.breakers].filter(([key]) => key.startsWith(`${workspaceId}:`)).map(([key, breaker]) => [key.slice(workspaceId.length + 1), breaker.state]));
  }
}

/** Fault injection for the sandbox upstreams, chosen in the UI. */
export function injectFault(chaos: ChaosMode, system: ToolSystem, attempt: number): void {
  if (chaos === "slack_outage" && system === "slack") throw new TransientToolError("slack returned 503 Service Unavailable", 503);
  if (chaos === "flaky" && attempt === 1) throw new TransientToolError(`${system} returned 429 Too Many Requests`, 429, 250);
}

/** Typical round trip per upstream, used to pace the sandbox like a real integration. */
export const UPSTREAM_LATENCY_MS: Record<ToolSystem, number> = { github: 180, stripe: 240, database: 60, slack: 130, email: 170, cloud: 150 };
