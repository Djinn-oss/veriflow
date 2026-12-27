import { createHash, randomBytes } from "node:crypto";

/** JSON with recursively sorted keys, so equal values always produce equal hashes. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}

export const sha256 = (input: string): string => createHash("sha256").update(input, "utf8").digest("hex");

export const newId = (prefix: string): string => `${prefix}_${randomBytes(9).toString("hex")}`;

export const sleep = (ms: number): Promise<void> =>
  ms <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms));

export const usd = (cents: number): string =>
  (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });

export const truncate = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Applies `fn` to every string inside a JSON-like value and keeps the structure. */
export function mapStrings<T>(value: T, fn: (text: string, path: string) => string, path = ""): T {
  if (typeof value === "string") return fn(value, path) as T;
  if (Array.isArray(value)) return value.map((item, index) => mapStrings(item, fn, `${path}[${index}]`)) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, mapStrings(item, fn, path ? `${path}.${key}` : key)]),
    ) as T;
  }
  return value;
}
