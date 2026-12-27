export const usd = (cents: number, digits = 2): string => (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: digits, maximumFractionDigits: digits });

export function ms(value: number | null): string {
  if (value === null) return "…";
  if (value < 1) return `${value.toFixed(2)} ms`;
  if (value < 10) return `${value.toFixed(1)} ms`;
  if (value < 1000) return `${Math.round(value)} ms`;
  if (value < 60_000) return `${(value / 1000).toFixed(1)} s`;
  return `${Math.floor(value / 60_000)} min ${Math.round((value % 60_000) / 1000)} s`;
}

export const shortHash = (hash: string): string => `${hash.slice(0, 8)}…${hash.slice(-4)}`;

export const clock = (iso: string): string => new Date(iso).toLocaleTimeString("en-US", { hour12: false });

const KIND_LABELS: Record<string, string> = {
  "sql:invoices": "invoices", "sql:customers": "customers", "sql:refunds": "refunds", sql_table: "table schema", github_pr: "pull request", iam_user: "IAM user", cloud_config: "config", slack_message: "Slack message", email_outbox: "sent email", db_snapshot: "snapshot",
};
export const kindLabel = (kind: string): string => KIND_LABELS[kind] ?? kind.replace(/^sql:/, "").replaceAll("_", " ");

export function show(value: unknown, field = ""): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "number" && field.endsWith("_cents")) return usd(value);
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}
