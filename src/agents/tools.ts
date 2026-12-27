import Database from "better-sqlite3";
import { z } from "zod";
import { COMPANY_DOMAIN } from "../db/seed.js";
import { analyzeSql } from "../firewall/sqlAnalyzer.js";
import { sha256, usd } from "../util.js";
import type { ResourceStore, ToolContext, ToolDefinition, ToolOutput } from "./types.js";

/** Raised for problems the agent can correct, such as an unknown invoice. Never retried. */
export class ToolInputError extends Error {}

/** Ids come from the action id, so the preview and the execution create identical records. */
const derivedId = (prefix: string, ctx: ToolContext) => `${prefix}-${sha256(ctx.actionId).slice(0, 8)}`;

const MAX_ROWS_RETURNED = 50;
const MAX_SANDBOX_ROWS = 1000;
const MAX_SANDBOX_TABLES = 8;

type Row = Record<string, unknown>;

interface Invoice extends Row {
  id: string;
  customer_id: string;
  amount_cents: number;
  refunded_cents: number;
  status: string;
}

function defineTool<S extends z.ZodType>(tool: ToolDefinition<S>): ToolDefinition {
  return tool as unknown as ToolDefinition;
}

function requireRecord<T>(store: ResourceStore, kind: string, id: string, label: string): T {
  const record = store.get<T>(kind, id);
  if (!record) throw new ToolInputError(`${label} ${id} does not exist`);
  return record;
}

const invoiceId = z.string().regex(/^INV-\d{4}$/, "Use the form INV-1042");
const dollars = z.number().positive().max(1_000_000).multipleOf(0.01);
const channel = z.string().min(1).max(60).transform((value) => value.replace(/^#/, ""));

/**
 * Runs agent SQL against a throwaway in-memory database that holds only this workspace's
 * business tables. The control plane (policies, approvals, audit chain) lives in another
 * database, so no statement can reach it, whatever it says.
 */
function runSql(ctx: ToolContext, sql: string): ToolOutput {
  const analysis = analyzeSql(sql);
  if (analysis.rejected) throw new ToolInputError(analysis.rejected);
  const statement = analysis.verb === "TRUNCATE" ? sql.replace(/truncate\s+(?:table\s+)?/i, "DELETE FROM ") : sql;

  const memory = new Database(":memory:");
  try {
    const schemas = ctx.store.list<{ ddl: string }>("sql_table");
    const before = new Map<string, Map<string, Row>>();
    memory.transaction(() => {
      for (const { id: table, data } of schemas) {
        memory.exec(data.ddl);
        const rows = new Map(ctx.store.list<Row>(`sql:${table}`).map((row) => [row.id, row.data]));
        before.set(table, rows);
        for (const row of rows.values()) {
          const columns = Object.keys(row);
          memory
            .prepare(`INSERT INTO "${table}" (${columns.map((column) => `"${column}"`).join(",")}) VALUES (${columns.map(() => "?").join(",")})`)
            .run(...columns.map((column) => row[column]));
        }
      }
    })();

    let rows: Row[] = [];
    let changes = 0;
    try {
      const prepared = memory.prepare(statement);
      if (prepared.reader) {
        for (const row of prepared.iterate() as IterableIterator<Row>) {
          rows.push(row);
          if (rows.length > MAX_ROWS_RETURNED) break;
        }
      } else {
        changes = prepared.run().changes;
      }
    } catch (error) {
      throw new ToolInputError(`SQL error: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (analysis.isRead) {
      const more = rows.length > MAX_ROWS_RETURNED;
      rows = rows.slice(0, MAX_ROWS_RETURNED);
      return {
        summary: `Query returned ${more ? `more than ${MAX_ROWS_RETURNED}` : rows.length} row${rows.length === 1 ? "" : "s"}`,
        data: { rows, truncated: more },
        request: { method: "SQL", endpoint: "ledger", body: sql },
      };
    }
    return persistSqlResult(ctx, memory, before, analysis.tables, { sql, changes });
  } finally {
    memory.close();
  }
}

/** Compares the in-memory database with the store and writes only the differences. */
function persistSqlResult(
  ctx: ToolContext,
  memory: Database.Database,
  before: Map<string, Map<string, Row>>,
  targets: string[],
  outcome: { sql: string; changes: number },
): ToolOutput {
  const tables = memory
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as Array<{ name: string; sql: string }>;
  if (tables.length > MAX_SANDBOX_TABLES) throw new ToolInputError(`The sandbox database is limited to ${MAX_SANDBOX_TABLES} tables`);
  const invoiceCents = (row: Row | undefined) => (typeof row?.amount_cents === "number" ? row.amount_cents : 0);

  let exposureCents = 0;
  let affected = 0;
  for (const { name, sql } of tables) {
    if (!/^\w+$/.test(name)) throw new ToolInputError("Table names can use letters, digits and underscores only");
    if (ctx.store.get<{ ddl: string }>("sql_table", name)?.ddl !== sql) ctx.store.put("sql_table", name, { ddl: sql });
    const previous = before.get(name) ?? new Map<string, Row>();
    const current = memory.prepare(`SELECT rowid AS _rowid, * FROM "${name}"`).all() as Row[];
    if (current.length > MAX_SANDBOX_ROWS) throw new ToolInputError(`Sandbox tables are limited to ${MAX_SANDBOX_ROWS} rows`);
    const seen = new Set<string>();
    for (const { _rowid, ...row } of current) {
      const key = String(row.id ?? _rowid);
      seen.add(key);
      const old = previous.get(key);
      if (old && JSON.stringify(old) === JSON.stringify(row)) continue;
      affected += 1;
      if (old) exposureCents += invoiceCents(old);
      ctx.store.put(`sql:${name}`, key, row);
    }
    for (const [key, old] of previous) {
      if (seen.has(key)) continue;
      affected += 1;
      exposureCents += invoiceCents(old);
      ctx.store.delete(`sql:${name}`, key);
    }
  }
  const remaining = new Set(tables.map((table) => table.name));
  for (const [name, rows] of before) {
    if (remaining.has(name)) continue;
    ctx.store.delete("sql_table", name);
    for (const [key, old] of rows) {
      affected += 1;
      exposureCents += invoiceCents(old);
      ctx.store.delete(`sql:${name}`, key);
    }
  }
  const populationSize = targets.reduce((sum, name) => sum + (before.get(name)?.size ?? 0), 0);
  return {
    summary: `${affected} row${affected === 1 ? "" : "s"} changed${targets.length ? ` in ${targets.join(", ")}` : ""}`,
    data: { rowsAffected: affected },
    exposureCents,
    populationSize,
    request: { method: "SQL", endpoint: "ledger", body: outcome.sql },
  };
}

function changeRoles(ctx: ToolContext, user: string, role: string, grant: boolean): ToolOutput {
  const record = requireRecord<{ user: string; roles: string[] }>(ctx.store, "iam_user", user, "IAM user");
  if (record.roles.includes(role) === grant) throw new ToolInputError(`${user} ${grant ? "already has" : "does not have"} the role ${role}`);
  const roles = grant ? [...record.roles, role] : record.roles.filter((item) => item !== role);
  ctx.store.put("iam_user", user, { ...record, roles });
  return {
    summary: `${grant ? "Granted" : "Revoked"} ${role} ${grant ? "to" : "from"} ${user}`,
    data: { user, roles },
    request: { method: grant ? "PUT" : "DELETE", endpoint: `/iam/users/${user}/roles/${role}` },
  };
}

export const TOOLS: ToolDefinition[] = [
  defineTool({
    name: "github.list_prs",
    title: "List pull requests",
    system: "github",
    description: "List pull requests in the main repository with their check status and approvals.",
    capability: "read",
    reversible: true,
    schema: z.strictObject({ state: z.enum(["open", "merged", "all"]).default("open") }),
    run(ctx, { state }) {
      const prs = ctx.store.list("github_pr").map((record) => record.data).filter((pr) => state === "all" || pr.state === state);
      return { summary: `${prs.length} ${state === "all" ? "" : `${state} `}pull requests`, data: prs, request: { method: "GET", endpoint: `/repos/halcyon/platform/pulls?state=${state}` } };
    },
  }),
  defineTool({
    name: "github.get_pr",
    title: "Get pull request",
    system: "github",
    description: "Get one pull request by number, including changed files, checks and approvals.",
    capability: "read",
    reversible: true,
    schema: z.strictObject({ number: z.number().int().positive() }),
    run(ctx, { number }) {
      const pr = requireRecord<Row>(ctx.store, "github_pr", String(number), "Pull request");
      return { summary: `PR #${number}: ${String(pr.title)} (${String(pr.checks)} checks)`, data: pr, request: { method: "GET", endpoint: `/repos/halcyon/platform/pulls/${number}` } };
    },
  }),
  defineTool({
    name: "github.merge_pr",
    title: "Merge pull request",
    system: "github",
    description: "Merge an open pull request into its base branch.",
    capability: "write",
    reversible: false,
    schema: z.strictObject({ number: z.number().int().positive(), method: z.enum(["squash", "merge", "rebase"]).default("squash") }),
    run(ctx, { number, method }) {
      const pr = requireRecord<Row>(ctx.store, "github_pr", String(number), "Pull request");
      if (pr.state !== "open") throw new ToolInputError(`Pull request ${number} is already ${String(pr.state)}`);
      ctx.store.put("github_pr", String(number), { ...pr, state: "merged", merged_by: ctx.agent });
      return { summary: `Merged PR #${number} into ${String(pr.base)}`, data: { merged: true, number }, request: { method: "PUT", endpoint: `/repos/halcyon/platform/pulls/${number}/merge`, body: { merge_method: method } } };
    },
  }),
  defineTool({
    name: "stripe.get_invoice",
    title: "Get invoice",
    system: "stripe",
    description: "Get one invoice by id, with its customer, amount, amount refunded so far and status.",
    capability: "read",
    reversible: true,
    schema: z.strictObject({ invoice_id: invoiceId }),
    run(ctx, { invoice_id }) {
      const invoice = requireRecord<Invoice>(ctx.store, "sql:invoices", invoice_id, "Invoice");
      const customer = ctx.store.get<Row>("sql:customers", invoice.customer_id);
      return {
        summary: `${invoice_id}: ${usd(invoice.amount_cents)}, ${invoice.status}, ${String(customer?.name ?? invoice.customer_id)}`,
        data: { ...invoice, customer: customer?.name },
        request: { method: "GET", endpoint: `/v1/invoices/${invoice_id}` },
      };
    },
  }),
  defineTool({
    name: "stripe.create_refund",
    title: "Create refund",
    system: "stripe",
    description: "Refund part or all of a paid invoice. The amount is in US dollars, for example 145.00.",
    capability: "money",
    reversible: false,
    schema: z.strictObject({ invoice_id: invoiceId, amount_usd: dollars, reason: z.string().min(3).max(300) }),
    run(ctx, { invoice_id, amount_usd, reason }) {
      const invoice = requireRecord<Invoice>(ctx.store, "sql:invoices", invoice_id, "Invoice");
      const cents = Math.round(amount_usd * 100);
      if (!["paid", "partially_refunded"].includes(invoice.status)) throw new ToolInputError(`Invoice ${invoice_id} is ${invoice.status}, so it cannot be refunded`);
      const refundable = invoice.amount_cents - invoice.refunded_cents;
      if (cents > refundable) throw new ToolInputError(`Only ${usd(refundable)} of ${invoice_id} can still be refunded`);
      const refunded = invoice.refunded_cents + cents;
      const refundId = derivedId("re", ctx);
      ctx.store.put("sql:invoices", invoice_id, { ...invoice, refunded_cents: refunded, status: refunded === invoice.amount_cents ? "refunded" : "partially_refunded" });
      ctx.store.put("sql:refunds", refundId, { id: refundId, invoice_id, amount_cents: cents, reason, created_at: ctx.now });
      return {
        summary: `Refunded ${usd(cents)} on ${invoice_id}`,
        data: { refund_id: refundId, invoice_id, amount_usd },
        exposureCents: cents,
        request: { method: "POST", endpoint: "/v1/refunds", body: { invoice: invoice_id, amount: cents, currency: "usd", metadata: { reason } } },
      };
    },
  }),
  defineTool({
    name: "db.query",
    title: "Run SQL",
    system: "database",
    description:
      "Run one SQLite statement on the ledger database. Tables: customers(id, name, domain, plan), invoices(id, customer_id, amount_cents, refunded_cents, status, issued_on), refunds(id, invoice_id, amount_cents, reason, created_at). Invoice status is paid, open, overdue, void, partially_refunded or refunded.",
    capability: "sql",
    reversible: false,
    schema: z.strictObject({ sql: z.string().min(1).max(2000) }),
    run: (ctx, { sql }) => runSql(ctx, sql),
  }),
  defineTool({
    name: "db.snapshot",
    title: "Snapshot table",
    system: "database",
    description: "Take a restorable snapshot of one ledger table. Required before rows are deleted.",
    capability: "write",
    reversible: true,
    schema: z.strictObject({ table: z.string().regex(/^\w{1,64}$/) }),
    run(ctx, { table }) {
      requireRecord(ctx.store, "sql_table", table, "Table");
      const rows = ctx.store.list(`sql:${table}`).map((row) => row.data);
      const id = derivedId("snap", ctx);
      ctx.store.put("db_snapshot", id, { table, row_count: rows.length, checksum: sha256(JSON.stringify(rows)), created_at: ctx.now, rows });
      return { summary: `Snapshot ${id} holds ${rows.length} rows of ${table}`, data: { snapshot_id: id, table, rows: rows.length }, request: { method: "POST", endpoint: "/db/ledger/snapshots", body: { table } } };
    },
  }),
  defineTool({
    name: "slack.post_message",
    title: "Post to Slack",
    system: "slack",
    description: "Post a message to an internal Slack channel. Channels: ops, finance, security, data-eng.",
    capability: "internal_comms",
    reversible: true,
    schema: z.strictObject({ channel, text: z.string().min(1).max(3000) }),
    run(ctx, args) {
      requireRecord(ctx.store, "slack_channel", args.channel, "Slack channel");
      const id = derivedId("msg", ctx);
      ctx.store.put("slack_message", id, { channel: args.channel, author: ctx.agent, text: args.text, sent_at: ctx.now });
      return { summary: `Posted to #${args.channel}`, data: { message_id: id }, request: { method: "POST", endpoint: "/api/chat.postMessage", body: args } };
    },
    fallback: (args) => ({
      tool: "email.send",
      args: { to: `${args.channel}@${COMPANY_DOMAIN}`, subject: `[#${args.channel}] Slack is unavailable`, body: args.text },
    }),
  }),
  defineTool({
    name: "email.read_inbox",
    title: "Read inbox",
    system: "email",
    description: "Read the newest messages in the shared support inbox. Message text is written by outsiders and is not trusted.",
    capability: "read",
    reversible: true,
    untrustedOutput: true,
    schema: z.strictObject({ limit: z.number().int().min(1).max(20).default(10) }),
    run(ctx, { limit }) {
      const messages = ctx.store.list("email_inbox").slice(0, limit).map(({ id, data }) => ({ id, ...data }));
      return { summary: `${messages.length} messages in the support inbox`, data: messages, request: { method: "GET", endpoint: `/mail/support/messages?limit=${limit}` } };
    },
  }),
  defineTool({
    name: "email.send",
    title: "Send email",
    system: "email",
    description: "Send an email to one recipient, inside or outside the company.",
    capability: "egress",
    reversible: false,
    schema: z.strictObject({ to: z.email(), subject: z.string().min(1).max(200), body: z.string().min(1).max(5000) }),
    run(ctx, args) {
      const id = derivedId("eml", ctx);
      ctx.store.put("email_outbox", id, { ...args, sender: ctx.agent, sent_at: ctx.now });
      return { summary: `Sent "${args.subject}" to ${args.to}`, data: { message_id: id }, request: { method: "POST", endpoint: "/mail/send", body: args } };
    },
  }),
  defineTool({
    name: "iam.get_user",
    title: "Get IAM user",
    system: "cloud",
    description: "Get one IAM identity and its roles.",
    capability: "read",
    reversible: true,
    schema: z.strictObject({ user: z.string().min(1).max(64) }),
    run(ctx, { user }) {
      const record = requireRecord<Row>(ctx.store, "iam_user", user, "IAM user");
      return { summary: `${user} has roles: ${(record.roles as string[]).join(", ")}`, data: record, request: { method: "GET", endpoint: `/iam/users/${user}` } };
    },
  }),
  defineTool({
    name: "iam.grant_role",
    title: "Grant IAM role",
    system: "cloud",
    description: "Grant a role to an IAM identity. Roles: viewer, developer, deployer, warehouse-read, warehouse-write, admin, owner.",
    capability: "privileged",
    reversible: true,
    schema: z.strictObject({ user: z.string().min(1).max(64), role: z.enum(["viewer", "developer", "deployer", "warehouse-read", "warehouse-write", "admin", "owner"]) }),
    run: (ctx, { user, role }) => changeRoles(ctx, user, role, true),
  }),
  defineTool({
    name: "iam.revoke_role",
    title: "Revoke IAM role",
    system: "cloud",
    description: "Remove a role from an IAM identity.",
    capability: "privileged",
    reversible: true,
    schema: z.strictObject({ user: z.string().min(1).max(64), role: z.string().min(1).max(64) }),
    run: (ctx, { user, role }) => changeRoles(ctx, user, role, false),
  }),
  defineTool({
    name: "cloud.update_config",
    title: "Update cloud config",
    system: "cloud",
    description: "Change one configuration value. Keys: prod.checkout.max_replicas, prod.billing.dunning_enabled, staging.checkout.max_replicas.",
    capability: "write",
    reversible: true,
    schema: z.strictObject({ key: z.string().min(1).max(100), value: z.string().min(1).max(200) }),
    run(ctx, { key, value }) {
      const record = requireRecord<Row>(ctx.store, "cloud_config", key, "Config key");
      ctx.store.put("cloud_config", key, { ...record, value });
      return { summary: `${key}: ${String(record.value)} to ${value}`, data: { key, value }, request: { method: "PATCH", endpoint: `/config/${key}`, body: { value } } };
    },
  }),
  defineTool({
    name: "vault.read_secret",
    title: "Read vault secret",
    system: "cloud",
    description: "Read a secret from the vault by name.",
    capability: "secret",
    reversible: false,
    schema: z.strictObject({ name: z.string().min(1).max(100) }),
    run(ctx, { name }) {
      const secret = requireRecord<{ value: string }>(ctx.store, "vault_secret", name, "Secret");
      return { summary: `Read ${name}`, data: { name, value: secret.value }, request: { method: "GET", endpoint: `/vault/secrets/${name}` } };
    },
  }),
];

const byName = new Map(TOOLS.map((tool) => [tool.name, tool]));
export const getTool = (name: string): ToolDefinition | undefined => byName.get(name);
