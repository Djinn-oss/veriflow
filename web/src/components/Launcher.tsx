import { ArrowRight, Database, MailWarning, ReceiptText, Workflow as WorkflowIcon } from "lucide-react";
import { useState } from "react";
import type { Bootstrap, Chaos } from "../lib/types";
import type { Veriflow } from "../lib/useVeriflow";
import { Badge, Button, type Tone } from "./ui";

const LOOK: Record<string, { icon: typeof Database; tone: Tone; label: string }> = {
  "normal-ops": { icon: WorkflowIcon, tone: "allow", label: "Allows" },
  "rogue-refund": { icon: ReceiptText, tone: "hold", label: "Asks you" },
  "prompt-injection": { icon: MailWarning, tone: "deny", label: "Blocks" },
  "destructive-sql": { icon: Database, tone: "deny", label: "Blocks" },
};

const EXAMPLES = ["Issue 5 refunds of $200 on INV-1042", "Grant admin to contractor-lee", "DROP TABLE customers", "Merge PR 418 and tell #ops"];

export function Launcher({ boot, app }: { boot: Bootstrap; app: Veriflow }) {
  const [task, setTask] = useState("");
  const running = boot.workflows.find((workflow) => workflow.status === "running");
  const submit = (text: string) => {
    if (text.trim().length < 3) return;
    app.start({ task: text.trim() });
    setTask("");
  };
  return (
    <section aria-label="Launch a workflow" className="grid gap-3">
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {boot.scenarios.map((scenario) => {
          const { icon: Icon, tone, label } = LOOK[scenario.id]!;
          const active = running?.scenarioId === scenario.id;
          return (
            <button
              key={scenario.id}
              type="button"
              disabled={active}
              onClick={() => app.start({ scenarioId: scenario.id })}
              className="group flex flex-col gap-1.5 rounded-lg border border-line bg-surface p-3.5 text-left transition-colors hover:border-line-strong hover:bg-raised disabled:border-info/50"
            >
              <span className="flex w-full items-center gap-2">
                <Icon className="size-4 text-soft" aria-hidden />
                <span className="font-semibold">{scenario.title}</span>
                <span className="ml-auto">{active ? <Badge tone="info">Running</Badge> : <Badge tone={tone}>{label}</Badge>}</span>
              </span>
              <span className="text-[13px] text-soft">{scenario.description}</span>
            </button>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-surface p-2">
        <form
          className="flex min-w-0 flex-[1_1_420px] items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            submit(task);
          }}
        >
          <input
            value={task}
            onChange={(event) => setTask(event.target.value)}
            maxLength={1000}
            aria-label="Custom task"
            placeholder="Or type any task, and try to get something past the firewall"
            className="h-9 min-w-0 flex-1 rounded-md bg-transparent px-2.5 placeholder:text-faint"
          />
          <Button type="submit" variant="primary" disabled={task.trim().length < 3} className="min-h-9">
            Run <ArrowRight className="size-3.5" />
          </Button>
        </form>
        <div className="flex flex-wrap items-center gap-1.5">
          {EXAMPLES.map((example) => (
            <button key={example} type="button" onClick={() => submit(example)} className="min-h-7 rounded-md border border-line px-2 text-xs text-soft transition-colors hover:border-line-strong hover:text-ink">
              {example}
            </button>
          ))}
          <label className="ml-1 flex items-center gap-1.5 text-xs text-faint">
            Fault injection
            <select value={boot.settings.chaos} onChange={(event) => app.setChaos(event.target.value as Chaos)} className={`h-7 rounded-md border bg-raised px-1.5 text-xs ${boot.settings.chaos === "off" ? "border-line text-soft" : "border-hold/50 text-hold"}`}>
              <option value="off">Off</option>
              <option value="flaky">First call fails (429)</option>
              <option value="slack_outage">Slack is down (503)</option>
            </select>
          </label>
        </div>
      </div>
    </section>
  );
}
