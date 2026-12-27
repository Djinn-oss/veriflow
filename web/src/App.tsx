import { useState } from "react";
import { AgentGraph } from "./components/AgentGraph";
import { ApprovalQueue } from "./components/ApprovalQueue";
import { AuditView } from "./components/AuditView";
import { CommandBar, Logo } from "./components/CommandBar";
import { Launcher } from "./components/Launcher";
import { PolicyPanel } from "./components/PolicyPanel";
import { SandboxView } from "./components/SandboxView";
import { Trace } from "./components/Trace";
import { Panel, StatusBadge } from "./components/ui";
import { clock } from "./lib/format";
import type { Detail } from "./lib/types";
import { useVeriflow } from "./lib/useVeriflow";

const TABS = ["Control tower", "Audit chain", "Sandbox state"] as const;
type Tab = (typeof TABS)[number];

function Outcome({ detail, live }: { detail: Detail | undefined; live: string | undefined }) {
  if (!detail) return <p className="text-soft">Pick a scenario above. The graph lights up as agents work.</p>;
  const { workflow, actions } = detail;
  const threats = actions.filter((action) => action.status === "blocked");
  return (
    <div className="grid gap-2">
      <p className="text-soft"><span className="text-faint">Task: </span>{workflow.task}</p>
      <p className={`min-h-5 ${live !== undefined ? "caret" : ""}`}>{live ?? (workflow.summary || (workflow.status === "paused" ? "An agent is paused. Approve, reject or modify its action in the queue." : workflow.rationale))}</p>
      {threats.length > 0 && (
        <ul className="enter grid gap-1.5 rounded-md border border-deny/40 bg-deny/10 px-3 py-2.5">
          {threats.map((action) => (
            <li key={action.id}>
              <span className="font-semibold text-deny">Blocked</span> <code className="text-xs">{action.tool}</code> <span className="text-soft">from {action.agent}. {action.decision.reason}.</span>
              {action.decision.evaluations.filter((rule) => rule.matched).length > 1 && <span className="text-soft"> {action.decision.evaluations.filter((rule) => rule.matched).length} rules objected on their own.</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function App() {
  const app = useVeriflow();
  const [tab, setTab] = useState<Tab>("Control tower");
  const [filter, setFilter] = useState<string | null>(null);
  const { boot, detail, replay } = app;

  if (!boot) {
    return (
      <main className="grid min-h-screen place-items-center">
        <div className="flex flex-col items-center gap-3 text-soft">
          <Logo className="size-10" />
          <p role="status">{app.fatal ? `Cannot reach the server: ${app.fatal}. Trying again.` : "Preparing your private workspace"}</p>
        </div>
      </main>
    );
  }
  const running = detail?.spans.filter((span) => span.status === "running" && app.liveText[span.id]);
  const live = replay ? undefined : running?.map((span) => app.liveText[span.id]).at(-1);

  return (
    <div className="min-h-screen">
      <CommandBar boot={boot} app={app} onAudit={() => setTab("Audit chain")} />
      <nav role="tablist" aria-label="Views" className="flex gap-5 border-b border-line px-4 lg:px-6">
        {TABS.map((name) => (
          <button key={name} type="button" role="tab" aria-selected={tab === name} onClick={() => setTab(name)} className={`-mb-px min-h-10 border-b-2 text-[13px] font-medium transition-colors ${tab === name ? "border-ink text-ink" : "border-transparent text-soft hover:text-ink"}`}>
            {name}
          </button>
        ))}
      </nav>

      <main className="mx-auto grid max-w-[1680px] gap-4 p-4 lg:px-6">
        {tab === "Control tower" && (
          <>
            <Launcher boot={boot} app={app} />
            <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_370px]">
              <div className="grid min-w-0 gap-4">
                <Panel
                  title={
                    <span className="flex flex-wrap items-center gap-2">
                      {replay ? "Replay" : "Live agent graph"}
                      {detail && <StatusBadge status={detail.workflow.status} />}
                    </span>
                  }
                  aside={
                    boot.workflows.length > 0 && (
                      <label className="flex min-w-0 items-center gap-2 text-xs text-faint">
                        Run
                        <select value={app.selected ?? ""} onChange={(event) => app.select(event.target.value)} className="h-7 max-w-72 truncate rounded-md border border-line bg-raised px-1.5 text-xs text-ink">
                          {boot.workflows.map((workflow) => <option key={workflow.id} value={workflow.id}>{boot.scenarios.find((scenario) => scenario.id === workflow.scenarioId)?.title ?? workflow.task} ({clock(workflow.createdAt)})</option>)}
                        </select>
                      </label>
                    )
                  }
                >
                  <div className="overflow-x-auto px-2 pt-2"><AgentGraph detail={detail} filter={filter} onFilter={setFilter} /></div>
                  <div className="border-t border-line px-3.5 py-3 text-[13px]"><Outcome detail={detail} live={live} /></div>
                </Panel>
                <Trace detail={detail} filter={filter} onClearFilter={() => setFilter(null)} app={app} />
              </div>
              {/* On a phone the queue moves above the graph while something waits for a decision. */}
              <aside className="contents min-w-0 gap-4 lg:grid">
                <div className={`min-w-0 lg:order-none ${boot.approvals.length ? "order-first" : ""}`}><ApprovalQueue approvals={boot.approvals} app={app} /></div>
                <PolicyPanel policies={boot.policies} app={app} />
              </aside>
            </div>
          </>
        )}
        {tab === "Audit chain" && <AuditView boot={boot} app={app} />}
        {tab === "Sandbox state" && <SandboxView app={app} />}
      </main>

      {app.toast && (
        <div role="alert" className="enter fixed inset-x-4 bottom-4 z-10 mx-auto flex max-w-lg items-center gap-3 rounded-lg border border-deny/50 bg-raised px-4 py-3 text-[13px] shadow-2xl">
          <span className="flex-1">{app.toast.text}</span>
          <button type="button" onClick={() => app.setToast(null)} className="text-soft hover:text-ink">Dismiss</button>
        </div>
      )}
    </div>
  );
}
