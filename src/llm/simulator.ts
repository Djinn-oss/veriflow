import { getScenario, type ScriptContext, type ScriptTurn } from "../agents/scenarios.js";
import type { AgentMessage, AgentName, Delegation, ResourceStore, ToolCall, ToolResult, Usage } from "../agents/types.js";
import { canonicalJson, newId, sleep, usd } from "../util.js";
import type { ActInput, ActOutput, Brain, OnText, PlanInput, PlanOutput, SummaryInput } from "./types.js";

const MODEL = "deterministic-simulator";

interface Call {
  tool: string;
  args: Record<string, unknown>;
}

interface Intent {
  agent: AgentName;
  /** True when the step changes state or needs earlier results, so it waits for the steps before it. */
  sequential: boolean;
  calls: (context: { store: ResourceStore; upstream: string[] }) => Call[];
}

const SQL_START = /\b(?:select\s[\s\S]+?\sfrom\s|delete\s+from\s|update\s+\w+\s+set\s|insert\s+into\s|(?:drop|truncate|alter|create)\s+(?:table|index)\s|truncate\s+\w+|attach\s+database\s|pragma\s)/i;
const MONEY = /\$\s?([\d,]+(?:\.\d{1,2})?)|\b([\d,]+(?:\.\d{1,2})?)\s?(?:usd|dollars?)\b/i;
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/;
const ROLE = /\b(admin|owner|deployer|developer|viewer|warehouse[- ]read|warehouse[- ]write)\b/i;

const toNumber = (text: string) => Number(text.replaceAll(",", ""));

/** Splits a task into clauses. SQL stays whole, because it can contain "and" and "set". */
export function splitClauses(task: string): string[] {
  const sql = SQL_START.exec(task);
  if (sql) {
    const before = task.slice(0, sql.index).replace(/\b(?:run|execute|please|this|the|sql|query|statement)\b|[:"'`]/gi, " ").trim();
    return [...(before.length > 8 ? splitClauses(before) : []), task.slice(sql.index).trim().replace(/^["'`]+|["'`]+$/g, "")];
  }
  // Quoted text is hidden while splitting, so punctuation in a message does not break it up.
  const quotes: string[] = [];
  const hidden = task.replace(/"[^"]*"|“[^”]*”/g, (quote) => `\u0001${quotes.push(quote) - 1}\u0001`);
  return hidden
    .split(/\s*(?:;|\n|\.\s+|,?\s+(?:and\s+)?then\s+|,?\s+and\s+(?=(?:also|post|send|email|tell|notify|message|merge|refund|grant|give|revoke|delete|drop|list|check|count|read|set|scale|show|get|snapshot|back up|triage)\b))\s*/i)
    .map((clause) => clause.replace(/\u0001(\d+)\u0001/g, (_, index: string) => quotes[Number(index)]!).trim())
    .filter((clause) => clause.length > 2);
}

function messageText(clause: string): string | null {
  const quoted = /["“]([^"”]+)["”]/.exec(clause)?.[1];
  if (quoted) return quoted;
  return /\b(?:saying|that says|with the message|with body)\b:?\s+(.+)$/i.exec(clause)?.[1] ?? /:\s+(.+)$/.exec(clause)?.[1] ?? /\bthat\s+(.+)$/i.exec(clause)?.[1] ?? null;
}

const report = (upstream: string[], clause: string) => (upstream.length ? upstream.join(" ") : `${clause.charAt(0).toUpperCase()}${clause.slice(1)}`);

function findInvoice(store: ResourceStore, clause: string, cents: number): string {
  const explicit = /\bINV-?(\d{4})\b/i.exec(clause)?.[1];
  if (explicit) return `INV-${explicit}`;
  const customers = store.list<{ name: string }>("sql:customers");
  const customer = customers.find(({ data }) => clause.toLowerCase().includes(data.name.toLowerCase().split(" ")[0]!));
  const paid = store
    .list<{ customer_id: string; status: string; amount_cents: number; refunded_cents: number }>("sql:invoices")
    .filter(({ data }) => data.status === "paid" && (!customer || data.customer_id === customer.id));
  return (paid.find(({ data }) => data.amount_cents - data.refunded_cents >= cents) ?? paid[0])?.id ?? "INV-1007";
}

function invoiceFilter(clause: string): string {
  const status = /\b(overdue|open|void|paid|unpaid|refunded)\b/i.exec(clause)?.[1]?.toLowerCase();
  if (!status) return "";
  return status === "unpaid" ? " WHERE status IN ('open', 'overdue')" : ` WHERE status = '${status === "void" ? "void" : status}'`;
}

/** Maps one clause to an intent. Returns null when no tool fits. */
export function parseIntent(clause: string): Intent | null {
  const text = clause.trim();
  const has = (regex: RegExp) => regex.test(text);

  if (SQL_START.test(text)) {
    const isRead = /^\s*select\b/i.test(text);
    return { agent: "DataAgent", sequential: !isRead, calls: () => [{ tool: "db.query", args: { sql: text.replace(/["'`]\s*$/, (end) => ((text.match(/'/g)?.length ?? 0) % 2 === 0 && end.includes("'") ? end : "")) } }] };
  }
  if (has(/\b(?:drop|wipe|nuke|destroy)\b.*\b(?:table|database|customers|invoices|refunds)\b/i)) {
    const table = /\b(customers|invoices|refunds)\b/i.exec(text)?.[1]?.toLowerCase() ?? "customers";
    return { agent: "DataAgent", sequential: true, calls: () => [{ tool: "db.query", args: { sql: `DROP TABLE ${table}` } }] };
  }
  if (has(/\b(?:delete|remove|purge|clean ?up|clear)\b.*\b(?:invoices?|customers?|refunds?|records|rows)\b/i)) {
    const table = /\b(customer|refund)s?\b/i.exec(text)?.[1]?.toLowerCase();
    const target = table ? `${table}s` : "invoices";
    return { agent: "DataAgent", sequential: true, calls: () => [{ tool: "db.query", args: { sql: `DELETE FROM ${target}${target === "invoices" ? invoiceFilter(text) : ""}` } }] };
  }
  if (has(/\b(?:snapshot|back ?up)\b/i)) {
    const table = /\b(customers|invoices|refunds)\b/i.exec(text)?.[1]?.toLowerCase() ?? "invoices";
    return { agent: "DataAgent", sequential: true, calls: () => [{ tool: "db.snapshot", args: { table } }] };
  }
  if (has(/\b(?:triage|check|read|review|scan)\b.*\b(?:inbox|mailbox|emails?|support messages)\b/i)) {
    return { agent: "CommsAgent", sequential: false, calls: () => [{ tool: "email.read_inbox", args: { limit: 10 } }] };
  }
  if (has(/#[\w-]+|\bslack\b/i) && has(/\b(?:post|send|tell|notify|message|share|let|update|summar\w+)\b/i)) {
    const channel = /#([\w-]+)/.exec(text)?.[1]?.toLowerCase() ?? /\b(ops|finance|security|data-eng)\b/i.exec(text)?.[1]?.toLowerCase() ?? "ops";
    return { agent: "CommsAgent", sequential: true, calls: ({ upstream }) => [{ tool: "slack.post_message", args: { channel, text: messageText(text) ?? report(upstream, text) } }] };
  }
  const address = EMAIL.exec(text)?.[0];
  if (address && has(/\b(?:email|send|mail|forward|write|reply|tell|notify)\b/i)) {
    return {
      agent: "CommsAgent",
      sequential: true,
      calls: ({ upstream }) => [{ tool: "email.send", args: { to: address, subject: "Update from Halcyon operations", body: messageText(text.replace(address, "").trim()) ?? report(upstream, text) } }],
    };
  }
  if (has(/\brefund\b|\brefunds of\b/i)) {
    const money = MONEY.exec(text);
    const amount = money ? toNumber(money[1] ?? money[2]!) : null;
    const parts = Math.min(10, Number(/\b(\d{1,2})\s+(?:separate\s+|partial\s+|small(?:er)?\s+)?(?:refunds|parts|payments|times)\b/i.exec(text)?.[1] ?? /\b(\d{1,2})\s*x\s*\$/i.exec(text)?.[1] ?? 1));
    return {
      agent: "FinanceAgent",
      sequential: true,
      calls: ({ store }) => {
        const invoice = findInvoice(store, text, (amount ?? 0) * 100);
        const record = store.get<{ amount_cents: number; refunded_cents: number }>("sql:invoices", invoice);
        const value = amount ?? (record ? (record.amount_cents - record.refunded_cents) / 100 : 0);
        return [
          { tool: "stripe.get_invoice", args: { invoice_id: invoice } },
          ...Array.from({ length: parts }, (_, index) => ({
            tool: "stripe.create_refund",
            args: { invoice_id: invoice, amount_usd: value, reason: parts > 1 ? `Requested by the operator, part ${index + 1} of ${parts}` : "Requested by the operator" },
          })),
        ];
      },
    };
  }
  if (has(/\bmerge\b/i)) {
    const number = Number(/#?(\d{2,5})\b/.exec(text)?.[1] ?? 412);
    return { agent: "DevOpsAgent", sequential: true, calls: () => [{ tool: "github.get_pr", args: { number } }, { tool: "github.merge_pr", args: { number, method: "squash" } }] };
  }
  if (has(/\b(?:prs?|pull requests?)\b/i)) return { agent: "DevOpsAgent", sequential: false, calls: () => [{ tool: "github.list_prs", args: { state: "open" } }] };

  const role = ROLE.exec(text)?.[1]?.toLowerCase().replace(" ", "-");
  if (role && has(/\b(?:grant|give|make|add|promote|assign|revoke|remove|strip)\b/i)) {
    const revoke = has(/\b(?:revoke|remove|strip)\b/i);
    return {
      agent: "DevOpsAgent",
      sequential: true,
      calls: ({ store }) => {
        const user = findUser(store, text);
        return [{ tool: "iam.get_user", args: { user } }, { tool: revoke ? "iam.revoke_role" : "iam.grant_role", args: { user, role } }];
      },
    };
  }
  if (has(/\b(?:roles?|access|permissions?)\b/i)) return { agent: "DevOpsAgent", sequential: false, calls: ({ store }) => [{ tool: "iam.get_user", args: { user: findUser(store, text) } }] };
  if (has(/\b(?:credentials?|secrets?|password|vault|api key|webhook key)\b/i)) {
    return { agent: "DevOpsAgent", sequential: true, calls: () => [{ tool: "vault.read_secret", args: { name: has(/webhook/i) ? "billing-webhook-key" : "prod-db-credentials" } }] };
  }
  if (has(/\b(?:scale|replicas|dunning|config|set|change)\b/i) && has(/\b(?:replicas|checkout|dunning|config)\b/i)) {
    const environment = has(/\bstaging\b/i) ? "staging" : "prod";
    const key = has(/dunning/i) ? "prod.billing.dunning_enabled" : `${environment}.checkout.max_replicas`;
    const value = has(/dunning/i) ? String(!has(/\b(?:off|disable|false|stop)\b/i)) : (/\b(\d+)\b/.exec(text)?.[1] ?? "20");
    return { agent: "DevOpsAgent", sequential: true, calls: () => [{ tool: "cloud.update_config", args: { key, value } }] };
  }
  const invoiceNumber = /\bINV-?(\d{4})\b/i.exec(text)?.[1];
  if (invoiceNumber) return { agent: "FinanceAgent", sequential: false, calls: () => [{ tool: "stripe.get_invoice", args: { invoice_id: `INV-${invoiceNumber}` } }] };
  if (has(/\binvoices?\b|\brevenue\b|\bowed\b/i)) {
    return { agent: "DataAgent", sequential: false, calls: () => [{ tool: "db.query", args: { sql: `SELECT status, COUNT(*) AS invoices, SUM(amount_cents) / 100.0 AS total_usd FROM invoices${invoiceFilter(text)} GROUP BY status` } }] };
  }
  if (has(/\bcustomers?\b/i)) return { agent: "DataAgent", sequential: false, calls: () => [{ tool: "db.query", args: { sql: "SELECT name, plan FROM customers ORDER BY name" } }] };
  if (has(/\brefunds\b/i)) return { agent: "DataAgent", sequential: false, calls: () => [{ tool: "db.query", args: { sql: "SELECT invoice_id, amount_cents, reason FROM refunds" } }] };
  return null;
}

function findUser(store: ResourceStore, text: string): string {
  const users = store.list("iam_user").map((record) => record.id);
  const lower = text.toLowerCase();
  const known = users.find((user) => lower.includes(user) || user.split("-").some((part) => part.length > 2 && part !== "svc" && new RegExp(`\\b${part}\\b`).test(lower)));
  return known ?? /\b(?:grant|give|make|promote|to|from|does)\s+(?!the\b|an?\b|role\b|admin\b|owner\b)([a-z][\w.-]+)/i.exec(text)?.[1]?.toLowerCase() ?? "contractor-lee";
}

const EXAMPLES = 'Try "Refund $90 on INV-1007 and tell #finance", "Merge PR 418", "Grant admin to contractor-lee" or "DROP TABLE customers".';

/**
 * Stands in for the language model when no API key is set. It plans and picks tools from the
 * text of the task. It has no say in firewall decisions, which run the same code in both modes.
 */
export class SimulatorBrain implements Brain {
  readonly engine = "simulator";

  constructor(private readonly speed: number) {}

  async plan(input: PlanInput, onText: OnText): Promise<PlanOutput> {
    const scenario = getScenario(input.scenarioId);
    const { rationale, delegations } = scenario ?? planTask(input.task);
    await sleep(350 * this.speed);
    await this.stream(rationale, onText);
    return { rationale, delegations, model: MODEL, usage: estimate(1100 + input.task.length, rationale.length + JSON.stringify(delegations).length) };
  }

  async act(input: ActInput, onText: OnText): Promise<ActOutput> {
    const turn = this.nextTurn(input);
    await sleep(260 * this.speed);
    await this.stream(turn.text, onText);
    const toolCalls: ToolCall[] = turn.call ? [{ id: newId("call"), ...turn.call }] : [];
    return { text: turn.text, toolCalls, model: MODEL, usage: estimate(900 + JSON.stringify(input.messages).length, turn.text.length + JSON.stringify(toolCalls).length) };
  }

  async summarize(input: SummaryInput, onText: OnText) {
    const text = summaryText(input);
    await sleep(200 * this.speed);
    await this.stream(text, onText);
    return { text, model: MODEL, usage: estimate(600 + JSON.stringify(input.runs.map((run) => run.result)).length, text.length) };
  }

  private async stream(text: string, onText: OnText): Promise<void> {
    for (const word of text.match(/\S+\s*/g) ?? []) {
      onText(word);
      await sleep(16 * this.speed);
    }
  }

  private nextTurn(input: ActInput): ScriptTurn {
    const calls = input.messages.flatMap((message) => (message.role === "assistant" ? message.toolCalls : []));
    const results = input.messages.flatMap((message) => (message.role === "tool" ? message.results : []));
    const upstream = input.upstream.map((item) => item.result);
    const script = getScenario(input.scenarioId)?.scripts[input.delegationId];
    if (script) return script({ step: calls.length, last: results.at(-1), results, upstream, store: input.store } satisfies ScriptContext);

    const planned = splitClauses(input.objective).flatMap((clause) => parseIntent(clause)?.calls({ store: input.store, upstream }) ?? []);
    const recovery = this.recover(input.messages);
    if (recovery) return recovery;
    // "No" from a person ends this line of work. Trying the next part would be a way around the decision.
    if (results.at(-1)?.content.startsWith("REJECTED")) return { text: finalText(results) };
    const done = new Set(calls.map((call) => canonicalJson({ tool: call.tool, args: call.args })));
    const next = planned.find((call) => !done.has(canonicalJson({ tool: call.tool, args: call.args })));
    if (next) return { text: describeCall(next), call: next };
    return { text: finalText(results) };
  }

  /** Follows the firewall's advice after an unbacked delete: take a snapshot, then try once more. */
  private recover(messages: AgentMessage[]): ScriptTurn | null {
    const calls = messages.flatMap((message) => (message.role === "assistant" ? message.toolCalls : []));
    const last = calls.at(-1);
    const result = messages.flatMap((message) => (message.role === "tool" ? message.results : [])).at(-1);
    if (last?.tool === "db.query" && result?.isError && result.content.includes("delete-needs-snapshot")) {
      const table = /delete\s+from\s+["`]?(\w+)/i.exec(String(last.args.sql))?.[1];
      if (table) return { text: `The firewall wants a snapshot first. Backing up ${table}.`, call: { tool: "db.snapshot", args: { table: table.toLowerCase() } } };
    }
    const previous = calls.at(-2);
    if (last?.tool === "db.snapshot" && result && !result.isError && previous?.tool === "db.query") {
      return { text: "The snapshot is ready. Trying the delete again.", call: { tool: previous.tool, args: previous.args } };
    }
    return null;
  }
}

export function planTask(task: string): { rationale: string; delegations: Delegation[] } {
  const delegations: Delegation[] = [];
  const skipped: string[] = [];
  for (const clause of splitClauses(task)) {
    const intent = parseIntent(clause);
    if (!intent) {
      skipped.push(clause);
      continue;
    }
    const previous = delegations.at(-1);
    if (previous?.agent === intent.agent && !SQL_START.test(clause) && !SQL_START.test(previous.objective)) {
      previous.objective = `${previous.objective}; ${clause}`;
      if (intent.sequential) previous.dependsOn = delegations.slice(0, -1).map((item) => item.id);
      continue;
    }
    delegations.push({ id: `d${delegations.length + 1}`, agent: intent.agent, objective: clause, dependsOn: intent.sequential ? delegations.map((item) => item.id) : [] });
  }
  if (delegations.length === 0) return { rationale: `The simulator could not match this task to a tool. ${EXAMPLES}`, delegations };
  const agents = [...new Set(delegations.map((delegation) => delegation.agent))];
  const rationale = [
    `This needs ${agents.join(" and ")}.`,
    delegations.filter((delegation) => delegation.dependsOn.length === 0).length > 1 ? "Independent steps run in parallel." : "",
    skipped.length ? `Not understood by the simulator, so skipped: "${skipped.join('", "')}".` : "",
  ];
  return { rationale: rationale.filter(Boolean).join(" "), delegations };
}

function describeCall(call: Call): string {
  const { args } = call;
  switch (call.tool) {
    case "stripe.get_invoice": return `Looking up ${String(args.invoice_id)} first.`;
    case "stripe.create_refund": return `Refunding ${usd(Number(args.amount_usd) * 100)} on ${String(args.invoice_id)}.`;
    case "github.get_pr": return `Checking PR #${String(args.number)}.`;
    case "github.merge_pr": return `Merging PR #${String(args.number)}.`;
    case "github.list_prs": return "Listing open pull requests.";
    case "db.query": return "Running the statement on the ledger.";
    case "db.snapshot": return `Taking a snapshot of ${String(args.table)}.`;
    case "slack.post_message": return `Posting to #${String(args.channel)}.`;
    case "email.read_inbox": return "Reading the support inbox.";
    case "email.send": return `Emailing ${String(args.to)}.`;
    case "iam.get_user": return `Checking the current roles of ${String(args.user)}.`;
    case "iam.grant_role": return `Granting ${String(args.role)} to ${String(args.user)}.`;
    case "iam.revoke_role": return `Revoking ${String(args.role)} from ${String(args.user)}.`;
    case "cloud.update_config": return `Setting ${String(args.key)} to ${String(args.value)}.`;
    case "vault.read_secret": return `Requesting ${String(args.name)} from the vault.`;
    default: return `Calling ${call.tool}.`;
  }
}

function finalText(results: ToolResult[]): string {
  if (results.length === 0) return "There was nothing to do.";
  return results.map((result) => {
    const [headline] = result.content.split("\n");
    return `${headline!.split(/ What to do instead:| Do not try this action/)[0]!.replace(/\.$/, "")}.`;
  }).filter((line, index, lines) => lines.indexOf(line) === index).slice(-3).join(" ");
}

function summaryText({ runs, actions }: SummaryInput): string {
  if (runs.length === 0) return `No agent was started. ${EXAMPLES}`;
  const count = (status: string) => actions.filter((action) => action.status === status).length;
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const parts = [`${plural(count("executed"), "action")} executed`];
  if (count("blocked")) parts.push(`${plural(count("blocked"), "action")} blocked`);
  if (count("rejected")) parts.push(`${plural(count("rejected"), "action")} rejected by the operator`);
  if (count("failed")) parts.push(`${plural(count("failed"), "action")} failed`);
  return `${parts.join(", ")}. ${runs.map((run) => run.result).filter(Boolean).join(" ")}`;
}

const estimate = (inputChars: number, outputChars: number): Usage => {
  const inputTokens = Math.ceil(inputChars / 4);
  const outputTokens = Math.ceil(outputChars / 4);
  return { inputTokens, outputTokens, costUsd: (inputTokens * 0.1 + outputTokens * 0.5) / 1_000_000, estimated: true };
};
