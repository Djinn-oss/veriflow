import { Check, Pencil, X } from "lucide-react";
import { useState } from "react";
import type { Approval, Args } from "../lib/types";
import type { Veriflow } from "../lib/useVeriflow";
import { DiffView } from "./DiffView";
import { RiskScore } from "./ActionDetail";
import { Badge, Button, Panel } from "./ui";

function Card({ approval, app }: { approval: Approval; app: Veriflow }) {
  const { action } = approval;
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<Record<string, string> | null>(null);

  const decide = async (body: { decision: "approve" | "reject" | "modify"; args?: Args }) => {
    setBusy(true);
    try {
      await app.decide(approval, body);
    } catch (error) {
      app.notify(error);
      setBusy(false);
    }
  };
  const sendDraft = () => {
    // The form edits text. Numbers go back to numbers, as the tool schema says.
    const args = Object.fromEntries(Object.entries(draft!).map(([name, value]) => [name, ["number", "integer"].includes(approval.schema.properties?.[name]?.type ?? "") ? Number(value) : value]));
    void decide({ decision: "modify", args });
  };

  return (
    <li className="enter grid gap-3 border-b border-line p-3.5 last:border-0">
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <code className="text-[13px] font-semibold">{action.tool}</code>
          <span className="text-xs text-faint">{action.agent}</span>
          {approval.drift && <Badge tone="hold" title="The data changed after the last approval, so the effect is different">Effect changed</Badge>}
        </div>
        <p className="mt-1 text-[13px] text-soft">{action.decision.reason}</p>
        <p className="mt-1.5 border-l-2 border-line-strong pl-2.5 text-[13px]">Task: {approval.task}</p>
      </div>
      <RiskScore action={action} />
      <DiffView simulation={action.simulation} executed={false} />
      {draft && (
        <form className="grid gap-2" onSubmit={(event) => { event.preventDefault(); sendDraft(); }}>
          {Object.entries(draft).map(([name, value]) => (
            <label key={name} className="grid gap-1 text-xs text-soft">
              {name}
              <input value={value} onChange={(event) => setDraft({ ...draft, [name]: event.target.value })} className="h-8 rounded-md border border-line bg-canvas px-2 font-mono text-[13px] text-ink" />
            </label>
          ))}
          <div className="flex gap-2">
            <Button type="submit" variant="allow" disabled={busy} className="flex-1">Approve with changes</Button>
            <Button onClick={() => setDraft(null)}>Cancel</Button>
          </div>
        </form>
      )}
      {!draft && (
        <div className="grid grid-cols-[1fr_1fr_auto] gap-2">
          <Button variant="allow" disabled={busy} onClick={() => void decide({ decision: "approve" })}><Check className="size-3.5" /> Approve</Button>
          <Button variant="deny" disabled={busy} onClick={() => void decide({ decision: "reject" })}><X className="size-3.5" /> Reject</Button>
          <Button disabled={busy} onClick={() => setDraft(Object.fromEntries(Object.entries(action.args).map(([name, value]) => [name, String(value)])))}><Pencil className="size-3.5" /> Modify</Button>
        </div>
      )}
    </li>
  );
}

export function ApprovalQueue({ approvals, app }: { approvals: Approval[]; app: Veriflow }) {
  return (
    <Panel title="Approval queue" aside={approvals.length > 0 && <Badge tone="hold">{approvals.length} waiting</Badge>} className={approvals.length ? "border-hold/50" : ""}>
      {approvals.length === 0 ? (
        <p className="px-3.5 py-5 text-[13px] text-soft">Nothing is waiting for you. Run <button type="button" className="text-info underline underline-offset-2" onClick={() => app.start({ scenarioId: "rogue-refund" })}>Rogue Refund</button> to pause an agent here.</p>
      ) : (
        <ul>{approvals.map((approval) => <Card key={approval.id} approval={approval} app={app} />)}</ul>
      )}
    </Panel>
  );
}
