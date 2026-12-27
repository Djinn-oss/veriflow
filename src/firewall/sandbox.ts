import { ToolInputError } from "../agents/tools.js";
import type { ResourceChange, ResourceStore, Simulation, ToolContext, ToolDefinition, ToolOutput } from "../agents/types.js";
import { canonicalJson, errorMessage, sha256 } from "../util.js";

const key = (kind: string, id: string) => `${kind}\u0000${id}`;

/**
 * Copy-on-write view of a store. A tool runs against the overlay and the base stays untouched
 * until `commit`. The preview and the real execution are the same code on the same data.
 */
export class OverlayStore implements ResourceStore {
  private readonly writes = new Map<string, { kind: string; id: string; data: Record<string, unknown> | null }>();

  constructor(private readonly base: ResourceStore) {}

  get<T>(kind: string, id: string): T | undefined {
    const write = this.writes.get(key(kind, id));
    if (write) return (write.data ?? undefined) as T | undefined;
    return this.base.get<T>(kind, id);
  }

  list<T>(kind: string): Array<{ id: string; data: T }> {
    const merged = new Map(this.base.list<T>(kind).map((record) => [record.id, record.data]));
    for (const write of this.writes.values()) {
      if (write.kind !== kind) continue;
      if (write.data === null) merged.delete(write.id);
      else merged.set(write.id, write.data as T);
    }
    return [...merged].map(([id, data]) => ({ id, data }));
  }

  kinds(): string[] {
    return [...new Set([...this.base.kinds(), ...[...this.writes.values()].map((write) => write.kind)])];
  }

  put(kind: string, id: string, data: object): void {
    this.writes.set(key(kind, id), { kind, id, data: structuredClone(data) as Record<string, unknown> });
  }

  delete(kind: string, id: string): void {
    this.writes.set(key(kind, id), { kind, id, data: null });
  }

  changes(): ResourceChange[] {
    const changes: ResourceChange[] = [];
    for (const { kind, id, data } of this.writes.values()) {
      const before = this.base.get<Record<string, unknown>>(kind, id) ?? null;
      if (before === null && data === null) continue;
      if (before && data && canonicalJson(before) === canonicalJson(data)) continue;
      changes.push({ kind, id, op: before === null ? "create" : data === null ? "delete" : "update", before, after: data });
    }
    return changes;
  }

  commit(): void {
    for (const { kind, id, data } of this.writes.values()) {
      if (data === null) this.base.delete(kind, id);
      else this.base.put(kind, id, data);
    }
    this.writes.clear();
  }
}

/** Identifies an effect. An approval is bound to it, so a different effect needs a new approval. */
export function fingerprint(changes: ResourceChange[]): string {
  const ordered = [...changes].sort((a, b) => (key(a.kind, a.id) < key(b.kind, b.id) ? -1 : 1));
  return sha256(canonicalJson(ordered));
}

export interface PreparedExecution {
  output: ToolOutput;
  overlay: OverlayStore;
  fingerprint: string;
}

/** Runs the tool on an overlay. Nothing is durable until the caller commits the overlay. */
export function prepareExecution(tool: ToolDefinition, args: unknown, ctx: ToolContext): PreparedExecution {
  const overlay = new OverlayStore(ctx.store);
  const output = tool.run({ ...ctx, store: overlay }, args);
  return { output, overlay, fingerprint: fingerprint(overlay.changes()) };
}

const MAX_CHANGES_IN_PREVIEW = 60;

export function simulate(tool: ToolDefinition, args: unknown, ctx: ToolContext): Simulation {
  try {
    const { output, overlay, fingerprint: print } = prepareExecution(tool, args, ctx);
    const changes = overlay.changes();
    const rowChanges = changes.filter((change) => change.kind.startsWith("sql:"));
    return {
      ok: true,
      summary: output.summary,
      changes: changes.slice(0, MAX_CHANGES_IN_PREVIEW),
      changeCount: changes.length,
      rowsAffected: tool.capability === "sql" ? rowChanges.length : changes.length,
      populationSize: output.populationSize ?? 0,
      exposureCents: output.exposureCents ?? 0,
      request: output.request,
      fingerprint: print,
    };
  } catch (error) {
    if (!(error instanceof ToolInputError)) throw error;
    return { ok: false, error: errorMessage(error), summary: errorMessage(error), changes: [], changeCount: 0, rowsAffected: 0, populationSize: 0, exposureCents: 0, fingerprint: fingerprint([]) };
  }
}
