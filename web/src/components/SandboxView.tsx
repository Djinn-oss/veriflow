import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { clock, show } from "../lib/format";
import type { Veriflow } from "../lib/useVeriflow";
import { Button, Empty, Panel } from "./ui";

type Resources = Record<string, Array<{ id: string; data: Record<string, unknown> }>>;

const VIEWS: Array<{ kind: string; label: string; empty: string }> = [
  { kind: "sql:invoices", label: "Invoices", empty: "The invoice table is empty." },
  { kind: "sql:refunds", label: "Refunds", empty: "No refund has been issued." },
  { kind: "sql:customers", label: "Customers", empty: "The customer table is empty." },
  { kind: "github_pr", label: "Pull requests", empty: "There are no pull requests." },
  { kind: "iam_user", label: "IAM users", empty: "There are no IAM users." },
  { kind: "cloud_config", label: "Cloud config", empty: "There is no configuration." },
  { kind: "slack_message", label: "Slack messages", empty: "No agent has posted to Slack." },
  { kind: "email_outbox", label: "Sent email", empty: "No agent has sent an email." },
  { kind: "email_inbox", label: "Support inbox", empty: "The inbox is empty." },
  { kind: "db_snapshot", label: "Snapshots", empty: "No snapshot has been taken." },
  { kind: "vault_secret", label: "Vault", empty: "The vault is empty." },
];
const STATUS_TONE: Record<string, string> = { paid: "text-allow", passing: "text-allow", merged: "text-allow", overdue: "text-hold", open: "text-info", failing: "text-deny", void: "text-faint", refunded: "text-hold", partially_refunded: "text-hold" };

export function SandboxView({ app }: { app: Veriflow }) {
  const [resources, setResources] = useState<Resources | null>(null);
  const [kind, setKind] = useState("sql:invoices");
  const [confirming, setConfirming] = useState(false);
  useEffect(() => void api<{ resources: Resources }>("/api/sandbox").then((data) => setResources(data.resources)).catch(app.notify), [app.revision, app.notify]);

  const view = VIEWS.find((item) => item.kind === kind)!;
  const records = resources?.[kind] ?? [];
  const columns = [...new Set(records.flatMap((record) => Object.keys(record.data)))].filter((column) => column !== "id");
  const cell = (value: unknown, column: string) => (Array.isArray(value) ? value.join(", ") : /_at$/.test(column) ? clock(String(value)) : show(value, column));

  return (
    <Panel
      title="Sandbox state"
      aside={
        confirming ? (
          <span className="flex items-center gap-2 text-[13px]">
            Erase all runs, policies and data?
            <Button variant="deny" onClick={() => { app.resetDemo(); setConfirming(false); }}>Reset everything</Button>
            <Button onClick={() => setConfirming(false)}>Cancel</Button>
          </span>
        ) : (
          <Button onClick={() => setConfirming(true)}>Reset demo</Button>
        )
      }
    >
      <p className="border-b border-line px-3.5 py-2.5 text-[13px] text-soft">These records live in SQLite. Agents change them only through the firewall. They are test data in your private workspace, and no outside service is contacted.</p>
      <div role="tablist" aria-label="Sandbox tables" className="flex flex-wrap gap-1 border-b border-line px-2.5 py-2">
        {VIEWS.map((item) => (
          <button key={item.kind} type="button" role="tab" aria-selected={kind === item.kind} onClick={() => setKind(item.kind)} className={`min-h-7 rounded-md px-2.5 text-[13px] transition-colors ${kind === item.kind ? "bg-line text-ink" : "text-soft hover:bg-raised"}`}>
            {item.label} <span className="font-mono text-xs text-faint">{resources?.[item.kind]?.length ?? 0}</span>
          </button>
        ))}
      </div>
      {!resources ? (
        <Empty>Loading</Empty>
      ) : records.length === 0 ? (
        <Empty>{view.empty}</Empty>
      ) : (
        <div className="max-h-[640px] overflow-auto">
          <table className="w-full text-left text-[13px]">
            <thead className="sticky top-0 bg-surface text-xs text-faint">
              <tr className="border-b border-line">{["id", ...columns].map((column) => <th key={column} className="whitespace-nowrap px-3.5 py-2 font-medium">{column.replace(/_cents$/, "").replaceAll("_", " ")}</th>)}</tr>
            </thead>
            <tbody>
              {records.map((record) => (
                <tr key={record.id} className="border-b border-line last:border-0 hover:bg-raised">
                  <td className="whitespace-nowrap px-3.5 py-1.5 font-mono text-xs">{record.id}</td>
                  {columns.map((column) => {
                    const text = cell(record.data[column], column);
                    return <td key={column} className={`max-w-[460px] px-3.5 py-1.5 ${text.length > 40 ? "min-w-64" : "whitespace-nowrap"} ${STATUS_TONE[text] ?? "text-soft"}`}>{text}</td>;
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}
