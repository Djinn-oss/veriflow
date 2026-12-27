import type { Action } from "../lib/types";
import { DiffView } from "./DiffView";
import { Badge, riskTone, StatusIcon, TONE_TEXT } from "./ui";

export function Findings({ action }: { action: Action }) {
  if (action.scan.findings.length === 0) return null;
  return (
    <ul className="grid gap-1">
      {action.scan.findings.map((finding) => (
        <li key={`${finding.rule}${finding.path}`} className="flex flex-wrap items-baseline gap-x-2 text-[13px]">
          <Badge tone="deny">{finding.category}</Badge>
          <span>{finding.label}</span>
          <code className="break-all text-xs text-soft">{finding.path}: {finding.excerpt}</code>
        </li>
      ))}
    </ul>
  );
}

export function RiskScore({ action }: { action: Action }) {
  const { score, factors } = action.risk;
  return (
    <div className="flex items-start gap-3">
      <div className="text-center">
        <p className={`font-mono text-2xl font-semibold leading-none tabular-nums ${TONE_TEXT[riskTone(score)]}`}>{score}</p>
        <p className="mt-1 text-xs text-faint">risk</p>
      </div>
      <ul className="grid flex-1 grid-cols-1 gap-x-4 text-xs text-soft">
        {factors.slice(0, 5).map((factor) => (
          <li key={factor.label} className="flex justify-between gap-2">
            <span>{factor.label}</span>
            <span className="font-mono tabular-nums">+{factor.points}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function RuleList({ action }: { action: Action }) {
  const rules = [...action.decision.evaluations].sort((a, b) => Number(b.matched) - Number(a.matched));
  return (
    <ul className="grid gap-1 text-xs">
      {rules.map((rule) => (
        <li key={rule.ruleId} className="flex items-start gap-2">
          <span className="mt-0.5"><StatusIcon status={rule.matched ? rule.effect : "ok"} /></span>
          <span className={rule.matched ? "text-ink" : "text-faint"}>
            {rule.name}: <span className={rule.matched ? "text-soft" : undefined}>{rule.reason}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}

export function ActionDetail({ action }: { action: Action }) {
  return (
    <div className="grid gap-3 lg:grid-cols-2">
      <div className="grid content-start gap-3">
        <p className="text-[13px]">
          {action.decision.reason}
          {action.decision.verdict === "block" && action.decision.remediation && <span className="mt-1 block text-soft">Advice sent to the agent: {action.decision.remediation}</span>}
        </p>
        <Findings action={action} />
        <RiskScore action={action} />
        <RuleList action={action} />
      </div>
      <div className="grid content-start gap-2">
        <DiffView simulation={action.simulation} executed={action.status === "executed"} />
        <p className="break-all font-mono text-[11px] text-faint">action {action.actionHash}</p>
        <p className="break-all font-mono text-[11px] text-faint">effect {action.simulation.fingerprint}</p>
      </div>
    </div>
  );
}
