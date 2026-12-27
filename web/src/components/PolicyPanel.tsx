import { Lock } from "lucide-react";
import { useEffect, useState } from "react";
import { download } from "../lib/api";
import type { Policy, PolicyParam } from "../lib/types";
import type { Veriflow } from "../lib/useVeriflow";
import { Button, Panel, Switch } from "./ui";

const UNIT: Record<PolicyParam["unit"], string> = { usd: "USD", rows: "rows", points: "points", calls: "calls" };

function ParamInput({ param, disabled, onSave }: { param: PolicyParam; disabled: boolean; onSave: (value: number) => void }) {
  const [text, setText] = useState(String(param.value));
  useEffect(() => setText(String(param.value)), [param.value]);
  const value = Number(text);
  const valid = text.trim() !== "" && value >= param.min && value <= param.max;
  const save = () => {
    if (valid && value !== param.value) onSave(value);
    else setText(String(param.value));
  };
  return (
    <label className="mt-2 flex items-center gap-2 text-xs text-soft">
      {param.label}
      <input
        type="number"
        value={text}
        min={param.min}
        max={param.max}
        disabled={disabled}
        aria-invalid={!valid}
        onChange={(event) => setText(event.target.value)}
        onBlur={save}
        onKeyDown={(event) => event.key === "Enter" && event.currentTarget.blur()}
        className={`ml-auto h-7 w-24 rounded-md border bg-canvas px-2 text-right font-mono text-[13px] text-ink disabled:opacity-50 ${valid ? "border-line" : "border-deny"}`}
      />
      <span className="w-9 text-faint">{UNIT[param.unit]}</span>
    </label>
  );
}

export function PolicyPanel({ policies, app }: { policies: Policy[]; app: Veriflow }) {
  // Rules with a dial come first, because those are the ones people try.
  const ordered = [...policies].sort((a, b) => Number(Object.keys(b.params).length > 0) - Number(Object.keys(a.params).length > 0) || Number(b.id === "refund-approval") - Number(a.id === "refund-approval"));
  ordered.sort((a, b) => Number(b.id === "refund-approval") - Number(a.id === "refund-approval"));
  return (
    <Panel
      title="Policy guardrails"
      aside={
        <span className="flex gap-1">
          <Button variant="ghost" onClick={() => void download("/api/policies/export", "veriflow-policy.yaml").catch(app.notify)}>YAML</Button>
          <Button variant="ghost" onClick={app.resetPolicies}>Defaults</Button>
        </span>
      }
    >
      <ul className="max-h-[620px] overflow-y-auto">
        {ordered.map((policy) => (
          <li key={policy.id} className="border-b border-line px-3.5 py-2.5 last:border-0">
            <div className="flex items-start gap-3">
              <div className={`min-w-0 flex-1 ${policy.enabled ? "" : "opacity-55"}`}>
                <p className="text-[13px] font-medium">
                  {policy.name}
                  <span className={`ml-2 text-xs font-normal ${policy.effect === "block" ? "text-deny" : "text-hold"}`}>{policy.effect === "block" ? "blocks" : "asks"}</span>
                </p>
                <p className="mt-0.5 text-xs text-faint">{policy.description}</p>
              </div>
              {policy.locked ? (
                <span title="This guardrail cannot be turned off" className="flex h-5 items-center gap-1 text-xs text-faint"><Lock className="size-3" aria-hidden /> Locked</span>
              ) : (
                <Switch checked={policy.enabled} label={`${policy.name} is ${policy.enabled ? "on" : "off"}`} onChange={(enabled) => app.updatePolicy(policy.id, { enabled })} />
              )}
            </div>
            {Object.entries(policy.params).map(([name, param]) => (
              <ParamInput key={name} param={param} disabled={!policy.enabled} onSave={(value) => app.updatePolicy(policy.id, { params: { [name]: value } })} />
            ))}
          </li>
        ))}
      </ul>
    </Panel>
  );
}
