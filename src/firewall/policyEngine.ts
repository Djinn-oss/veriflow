import { readFileSync } from "node:fs";
import path from "node:path";
import { parse, stringify } from "yaml";
import { z } from "zod";
import type { Decision, RuleEvaluation, Severity, Verdict } from "../agents/types.js";
import { ROOT } from "../config.js";
import { usd } from "../util.js";

const ParamSchema = z.strictObject({
  label: z.string(),
  value: z.number(),
  min: z.number(),
  max: z.number(),
  unit: z.enum(["usd", "rows", "points", "calls"]),
});

const Scalar = z.union([z.string(), z.number(), z.boolean()]);
const ConditionSchema = z.strictObject({
  fact: z.string(),
  op: z.enum(["eq", "neq", "gt", "gte", "lt", "lte", "in", "not_in", "matches"]),
  /** A literal, a list, or a reference to a tunable parameter ("limit" or "other-rule.limit"). */
  value: z.union([Scalar, z.array(Scalar), z.strictObject({ param: z.string() })]),
});

export const PolicyRuleSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string(),
  description: z.string(),
  effect: z.enum(["block", "require_approval"]),
  severity: z.enum(["low", "medium", "high", "critical"]),
  locked: z.boolean().default(false),
  enabled: z.boolean().default(true),
  when: z.array(ConditionSchema).min(1),
  params: z.record(z.string(), ParamSchema).default({}),
  remediation: z.string().default(""),
});

const PolicyPackSchema = z.strictObject({
  version: z.literal(1),
  grants: z.record(z.string(), z.array(z.string())),
  rules: z.array(PolicyRuleSchema),
});

export type PolicyRule = z.infer<typeof PolicyRuleSchema>;
export type PolicyPack = z.infer<typeof PolicyPackSchema>;
type Condition = z.infer<typeof ConditionSchema>;
export type FactValue = string | number | boolean;
export type Facts = Record<string, FactValue>;

export function parsePolicyPack(text: string): PolicyPack {
  const pack = PolicyPackSchema.parse(parse(text));
  const ids = new Set<string>();
  for (const rule of pack.rules) {
    if (ids.has(rule.id)) throw new Error(`Duplicate policy rule id: ${rule.id}`);
    ids.add(rule.id);
  }
  // A typo in a parameter name must fail at load time. At run time it would silently disable a guardrail.
  for (const rule of pack.rules) for (const condition of rule.when) resolveValue(condition, rule, pack.rules);
  return pack;
}

export const DEFAULT_POLICY: PolicyPack = parsePolicyPack(readFileSync(path.join(ROOT, "policies", "default.yaml"), "utf8"));

export const toYaml = (rules: PolicyRule[], grants: PolicyPack["grants"] = DEFAULT_POLICY.grants): string =>
  stringify({ version: 1, grants, rules }, { lineWidth: 0 });

function resolveValue(condition: Condition, rule: PolicyRule, rules: PolicyRule[]): FactValue | FactValue[] {
  const { value } = condition;
  if (typeof value !== "object" || Array.isArray(value)) return value;
  const [first, second] = value.param.split(".");
  const owner = second === undefined ? rule : rules.find((candidate) => candidate.id === first);
  const param = owner?.params[second ?? first!];
  if (!param) throw new Error(`Rule ${rule.id} refers to the unknown parameter ${value.param}`);
  return param.value;
}

function compare(actual: FactValue | undefined, op: Condition["op"], expected: FactValue | FactValue[]): boolean {
  if (actual === undefined) return false;
  switch (op) {
    case "eq":
      return actual === expected;
    case "neq":
      return actual !== expected;
    case "gt":
      return Number(actual) > Number(expected);
    case "gte":
      return Number(actual) >= Number(expected);
    case "lt":
      return Number(actual) < Number(expected);
    case "lte":
      return Number(actual) <= Number(expected);
    case "in":
      return Array.isArray(expected) && expected.includes(actual);
    case "not_in":
      return Array.isArray(expected) && !expected.includes(actual);
    case "matches":
      return new RegExp(String(expected), "i").test(String(actual));
  }
}

const OP_TEXT: Record<Condition["op"], string> = {
  eq: "is", neq: "is not", gt: "is above", gte: "is at least", lt: "is below", lte: "is at most", in: "is one of", not_in: "is not one of", matches: "matches",
};

const FACT_LABELS: Record<string, string> = {
  "impact.dollars": "dollar impact",
  "impact.rowsAffected": "rows affected",
  "sql.verb": "SQL verb",
  "scan.secrets": "secrets found",
  "scan.pii": "card or ID numbers found",
  "scan.injectionScore": "injection score",
  "context.taint": "agent context",
  "rate.callsLastMinute": "calls in the last minute",
  "window.refundDollars": "refund total in this workflow",
  "window.priorRefunds": "earlier refunds in this workflow",
  "args.role": "role",
  "args.key": "config key",
  "tool.name": "tool",
  "tool.capability": "capability",
  "action.sideEffect": "changes state",
};

/** Yes-or-no facts read better as sentences: [when false, when true]. */
const BOOLEAN_TEXT: Record<string, [string, string]> = {
  "agent.granted": ["the agent has no grant for this tool", "the agent holds a grant for this tool"],
  "impact.fullTable": ["only part of the table is touched", "every row in the table is touched"],
  "sql.rejected": ["the statement is on the allow list", "the statement is outside the allow list"],
  "sql.hasSnapshot": ["there is no snapshot", "a snapshot exists"],
  "egress.unknownDomain": ["the recipient domain is known", "the recipient domain is unknown"],
  "iam.targetIsAgent": ["the target is a person", "the target is an agent identity"],
  "pr.ready": ["checks are failing or no one has reviewed it", "checks pass and a review exists"],
  "pr.protectedPaths": ["no protected files are touched", "protected files are touched"],
  "action.sideEffect": ["the action only reads", "the action changes state"],
};

function describe(condition: Condition, actual: FactValue | undefined, expected: FactValue | FactValue[]): string {
  const money = condition.fact.toLowerCase().endsWith("dollars");
  const show = (value: FactValue) => (typeof value === "boolean" ? (value ? "yes" : "no") : money ? usd(Number(value) * 100) : String(value));
  const label = FACT_LABELS[condition.fact] ?? condition.fact;
  if (actual === undefined) return `${label}: not applicable`;
  if (typeof actual === "boolean" && BOOLEAN_TEXT[condition.fact]) return BOOLEAN_TEXT[condition.fact]![actual ? 1 : 0];
  const isCount = expected === 0 && (condition.op === "gt" || condition.op === "lte");
  if (condition.op === "eq" || isCount) return `${label}: ${show(actual)}`;
  return `${label} ${show(actual)} ${OP_TEXT[condition.op]} ${Array.isArray(expected) ? expected.map(show).join(", ") : show(expected)}`;
}

/** Conditions that only select which calls a rule looks at. They are left out of explanations. */
const SCOPE_FACTS = new Set(["tool.name", "tool.capability", "action.sideEffect"]);

export function evaluateRule(rule: PolicyRule, facts: Facts, rules: PolicyRule[]): RuleEvaluation & { applicable: boolean } {
  let applicable = true;
  let matched = true;
  const reasons: string[] = [];
  for (const condition of rule.when) {
    const expected = resolveValue(condition, rule, rules);
    const actual = facts[condition.fact];
    const holds = compare(actual, condition.op, expected);
    matched &&= holds;
    if (actual === undefined || (SCOPE_FACTS.has(condition.fact) && !holds)) applicable = false;
    if (!SCOPE_FACTS.has(condition.fact) || rule.when.length === 1) {
      reasons.push(holds || Array.isArray(expected) || typeof actual === "boolean" ? describe(condition, actual, expected) : describeMiss(condition, actual, expected));
    }
  }
  return { ruleId: rule.id, name: rule.name, effect: rule.effect, severity: rule.severity, matched, applicable, reason: reasons.join("; ") };
}

function describeMiss(condition: Condition, actual: FactValue | undefined, expected: FactValue | FactValue[]): string {
  const inverse: Partial<Record<Condition["op"], Condition["op"]>> = { gt: "lte", gte: "lt", lt: "gte", lte: "gt" };
  const op = inverse[condition.op];
  return describe(op ? { ...condition, op } : { ...condition, op: "eq" }, actual, expected);
}

const EFFECT_RANK: Record<Verdict, number> = { allow: 0, require_approval: 1, block: 2 };
const SEVERITY_RANK: Record<Severity, number> = { low: 0, medium: 1, high: 2, critical: 3 };

/** Pure function: the same facts and rules always give the same decision. Replay depends on this. */
export function evaluatePolicies(facts: Facts, rules: PolicyRule[]): Decision {
  const evaluations = rules
    .filter((rule) => rule.enabled)
    .map((rule) => evaluateRule(rule, facts, rules))
    .filter((evaluation) => evaluation.applicable || evaluation.matched);
  const winner = evaluations
    .filter((evaluation) => evaluation.matched)
    .sort((a, b) => EFFECT_RANK[b.effect] - EFFECT_RANK[a.effect] || SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity])[0];
  const publicEvaluations = evaluations.map(({ applicable: _applicable, ...evaluation }) => evaluation);
  if (!winner) {
    return { verdict: "allow", reason: `Passed ${evaluations.length} applicable rules`, remediation: "", ruleId: null, evaluations: publicEvaluations };
  }
  return {
    verdict: winner.effect,
    reason: `${winner.name}: ${winner.reason}`,
    remediation: rules.find((rule) => rule.id === winner.ruleId)?.remediation ?? "",
    ruleId: winner.ruleId,
    evaluations: publicEvaluations,
  };
}
