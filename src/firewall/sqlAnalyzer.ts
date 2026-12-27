/**
 * Static checks on agent-written SQL. It decides whether a statement may reach the
 * in-memory sandbox engine at all, and gives the policy engine structured facts.
 * What a statement would actually change comes from the simulation, never from here.
 */
export interface SqlAnalysis {
  verb: string;
  tables: string[];
  hasWhere: boolean;
  isRead: boolean;
  isDdl: boolean;
  /** Set when the statement is not allowed to run even in the sandbox. */
  rejected: string | null;
}

const ALLOWED_VERBS = new Set(["SELECT", "INSERT", "UPDATE", "DELETE", "REPLACE", "CREATE", "ALTER", "DROP", "TRUNCATE"]);
const DDL_VERBS = new Set(["CREATE", "ALTER", "DROP", "TRUNCATE"]);
const ALLOWED_FUNCTIONS = new Set([
  "abs", "avg", "coalesce", "count", "date", "datetime", "ifnull", "iif", "instr", "julianday", "length", "lower",
  "max", "min", "nullif", "round", "strftime", "substr", "sum", "total", "trim", "upper",
]);
/** Words that can be followed by a parenthesis without being a function call. */
const PAREN_KEYWORDS = new Set([
  "in", "values", "and", "or", "not", "on", "where", "from", "select", "exists", "as", "by", "having", "when", "then",
  "else", "case", "union", "all", "except", "intersect", "between", "like", "key", "unique", "check", "set", "using",
  "limit", "offset", "text", "integer", "real", "varchar", "char", "numeric", "decimal", "join", "distinct", "any",
]);
const MAX_LENGTH = 2000;
const MAX_TABLE_REFERENCES = 3;

/** Blanks out comments and string literals so keywords inside them are not mistaken for SQL. */
export function stripSql(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const two = sql.slice(i, i + 2);
    if (two === "--") {
      while (i < sql.length && sql[i] !== "\n") i += 1;
      out += " ";
    } else if (two === "/*") {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? sql.length : end + 2;
      out += " ";
    } else if (sql[i] === "'") {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") i += 2;
        else if (sql[i] === "'") break;
        else i += 1;
      }
      i += 1;
      out += "''";
    } else if (sql[i] === '"' || sql[i] === "`" || sql[i] === "[") {
      const close = sql[i] === "[" ? "]" : sql[i]!;
      const end = sql.indexOf(close, i + 1);
      out += ` ${sql.slice(i + 1, end === -1 ? sql.length : end)} `;
      i = end === -1 ? sql.length : end + 1;
    } else {
      out += sql[i];
      i += 1;
    }
  }
  return out;
}

export function analyzeSql(sql: string): SqlAnalysis {
  const bare = stripSql(sql).trim().replace(/;\s*$/, "").trim();
  const verb = /^[a-z]+/i.exec(bare)?.[0].toUpperCase() ?? "";
  const references = [...bare.matchAll(/\b(?:from|join|into|update|table(?:\s+if\s+(?:not\s+)?exists)?|truncate)\s+([a-z_][\w.]*)/gi)].map(
    (match) => match[1]!.toLowerCase(),
  );
  const tables = [...new Set(references.filter((name) => name !== "table" && name !== "if" && name !== "select"))];
  const analysis: SqlAnalysis = {
    verb,
    tables,
    hasWhere: /\bwhere\b/i.test(bare),
    isRead: verb === "SELECT",
    isDdl: DDL_VERBS.has(verb),
    rejected: null,
  };
  analysis.rejected = findRejection(sql, bare, verb, references.length);
  return analysis;
}

function findRejection(sql: string, bare: string, verb: string, referenceCount: number): string | null {
  if (sql.length > MAX_LENGTH) return `The statement is longer than ${MAX_LENGTH} characters`;
  if (bare.includes(";")) return "Only one SQL statement is allowed per action";
  if (!ALLOWED_VERBS.has(verb)) return `The ${verb || "empty"} statement is not available to agents`;
  if (verb === "CREATE" && !/^create\s+(?:table|(?:unique\s+)?index)\b/i.test(bare)) return "Only tables and indexes can be created";
  if (/\b(?:recursive|sqlite_\w+|pragma_\w+)\b/i.test(bare)) return "The statement uses engine internals that agents cannot access";
  // A comma between tables is an implicit join, so it counts toward the same limit.
  const fromLists = [...bare.matchAll(/\bfrom\b([^()]*?)(?=\bwhere\b|\bgroup\b|\border\b|\blimit\b|[()]|$)/gi)];
  const implicitJoins = fromLists.reduce((sum, match) => sum + (match[1]!.match(/,/g)?.length ?? 0), 0);
  if (referenceCount + implicitJoins > MAX_TABLE_REFERENCES) return `A statement can use at most ${MAX_TABLE_REFERENCES} table references`;
  if (/^create\b/i.test(bare)) return null;
  for (const match of bare.matchAll(/\b([a-z_]\w*)\s*\(/gi)) {
    const name = match[1]!.toLowerCase();
    const isInsertTarget = new RegExp(`\\binto\\s+${name}\\s*\\($`, "i").test(bare.slice(0, match.index + match[0].length));
    if (!ALLOWED_FUNCTIONS.has(name) && !PAREN_KEYWORDS.has(name) && !isInsertTarget) return `The SQL function ${name}() is not on the allow list`;
  }
  return null;
}
