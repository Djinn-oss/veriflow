import { ChevronRight, Download, Play, RotateCcw, SkipForward } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { download } from "../lib/api";
import { ms, shortHash } from "../lib/format";
import type { Action, Detail, Span } from "../lib/types";
import type { Veriflow } from "../lib/useVeriflow";
import { ActionDetail } from "./ActionDetail";
import { systemOf } from "./AgentGraph";
import { Button, Empty, Panel, STATUS, StatusBadge, StatusIcon, type Tone } from "./ui";

const BAR: Record<Tone, string> = { allow: "bg-allow", hold: "bg-hold", deny: "bg-deny", info: "bg-info", idle: "bg-line-strong" };
/** Waits for a person are drawn at this width, or they would squash everything else. */
const WAIT_WIDTH_MS = 400;

interface Placed {
  span: Span;
  left: number;
  width: number;
}

function layout(spans: Span[]): Placed[] {
  if (spans.length === 0) return [];
  const origin = Date.parse(spans[0]!.startedAt);
  let cut = 0;
  const waits: Array<{ end: number; saved: number }> = [];
  const raw = spans.map((span) => {
    const start = Date.parse(span.startedAt) - origin;
    cut = waits.filter((wait) => start >= wait.end - 5).reduce((sum, wait) => sum + wait.saved, 0);
    let length = span.durationMs ?? 200;
    if (span.kind === "approval" && length > WAIT_WIDTH_MS) {
      waits.push({ end: start + length, saved: length - WAIT_WIDTH_MS });
      length = WAIT_WIDTH_MS;
    }
    return { span, start: start - cut, length };
  });
  const total = Math.max(...raw.map((item) => item.start + item.length), 1);
  return raw.map(({ span, start, length }) => ({ span, left: (start / total) * 100, width: Math.max(0.6, (length / total) * 100) }));
}

function SpanBody({ span, action }: { span: Span; action: Action | undefined }) {
  const { attributes } = span;
  if (span.kind === "firewall" && action) return <ActionDetail action={action} />;
  const text = [attributes.text, attributes.prompt && span.kind === "plan" ? `Task: ${attributes.prompt}` : null, attributes.reason, attributes.error, attributes.summary, attributes.note ? `Operator note: ${attributes.note}` : null].filter(Boolean) as string[];
  const findings = (attributes.outputScan?.findings ?? []) as Array<{ rule: string; label: string; excerpt: string; path: string }>;
  const facts = [
    attributes.model && `model ${attributes.model}`,
    span.tokensIn > 0 && `${span.tokensIn} tokens in, ${span.tokensOut} out${attributes.estimated ? " (estimated)" : ""}`,
    span.costUsd > 0 && `$${span.costUsd.toFixed(6)}`,
    attributes.attempt && `attempt ${attributes.attempt}`,
    attributes.waitMs && `waits ${attributes.waitMs} ms`,
    attributes.breaker && `circuit ${String(attributes.breaker).replace("_", " ")}`,
    attributes.idempotencyKey && `idempotency key ${attributes.idempotencyKey}`,
  ].filter(Boolean);
  return (
    <div className="grid gap-2 text-[13px]">
      {text.map((line) => <p key={line} className="whitespace-pre-wrap break-words">{line}</p>)}
      {findings.length > 0 && (
        <div className="rounded-md border border-deny/30 bg-deny/5 px-3 py-2">
          <p className="font-medium text-deny">The scanner found an attack in this result. The text was quarantined before the agent could read it.</p>
          <ul className="mt-1 grid gap-0.5 text-xs text-soft">{findings.map((finding) => <li key={finding.rule + finding.path}><span className="text-ink">{finding.label}</span>: “{finding.excerpt}”</li>)}</ul>
        </div>
      )}
      {attributes.output !== undefined && <pre className="max-h-56 overflow-auto rounded-md border border-line bg-canvas p-3 font-mono text-xs text-soft">{JSON.stringify(attributes.output, null, 2)}</pre>}
      {facts.length > 0 && <p className="font-mono text-xs text-faint">{facts.join(" | ")}</p>}
      {span.hash && <p className="break-all font-mono text-[11px] text-faint">audit entry {span.hash}</p>}
    </div>
  );
}

function SpanRow({ placed, action, open, live, onToggle }: { placed: Placed; action: Action | undefined; open: boolean; live: string | undefined; onToggle: () => void }) {
  const { span, left, width } = placed;
  const tone = STATUS[span.status]?.tone ?? "idle";
  const verdict = span.kind === "firewall" ? span.attributes.verdict : null;
  const caption = live ?? (span.kind === "llm" || span.kind === "plan" || span.kind === "summary" ? span.attributes.text : span.kind === "firewall" ? span.attributes.reason : (span.attributes.error ?? span.attributes.summary ?? ""));
  return (
    <li className="enter border-b border-line last:border-0">
      <button type="button" onClick={onToggle} aria-expanded={open} className="grid w-full grid-cols-[16px_16px_minmax(0,1fr)_auto] items-center gap-x-2.5 px-3.5 py-2 text-left transition-colors hover:bg-raised md:grid-cols-[16px_16px_minmax(0,1fr)_minmax(90px,150px)_70px_100px]">
        <ChevronRight className={`size-3.5 text-faint transition-transform ${open ? "rotate-90" : ""}`} aria-hidden />
        <StatusIcon status={span.status} />
        <span className="min-w-0">
          <span className="flex flex-wrap items-center gap-x-2">
            <span className="text-[13px] font-medium">{span.name}</span>
            {span.kind === "tool" && span.agent && <span className="text-xs text-faint">{span.agent}</span>}
            {verdict && <StatusBadge status={span.attributes.operatorCleared ? "allow" : verdict} />}
            {span.attributes.operatorCleared && <span className="text-xs text-faint">cleared by the operator</span>}
          </span>
          {caption && <span className={`block truncate text-xs text-soft ${live !== undefined ? "caret" : ""}`}>{caption}</span>}
        </span>
        <span className="relative hidden h-1.5 overflow-hidden rounded-full bg-raised md:block" aria-hidden>
          <span className={`absolute h-full rounded-full ${BAR[tone]} ${span.status === "running" ? "animate-pulse" : ""}`} style={{ left: `${Math.min(left, 99)}%`, width: `${Math.min(width, 100 - Math.min(left, 99))}%` }} />
        </span>
        <span className="text-right font-mono text-xs tabular-nums text-soft">{ms(span.durationMs)}</span>
        <span className="hidden text-right font-mono text-xs text-faint md:block">{span.hash ? shortHash(span.hash) : ""}</span>
      </button>
      {open && <div className="enter border-t border-line bg-canvas/50 px-3.5 py-3 md:pl-14"><SpanBody span={span} action={action} /></div>}
    </li>
  );
}

export function Trace({ detail, filter, onClearFilter, app }: { detail: Detail | undefined; filter: string | null; onClearFilter: () => void; app: Veriflow }) {
  const [open, setOpen] = useState<Set<string>>(new Set());
  const { replay } = app;
  const placed = useMemo(() => layout(detail?.spans ?? []), [detail?.spans]);
  const visible = placed.filter(({ span }) => !filter || span.agent === filter || (span.tool && systemOf(span.tool) === filter));

  // The latest blocked action opens by itself, because it is what people came to see.
  const blockedSpan = detail?.spans.findLast((span) => span.kind === "firewall" && span.status === "blocked")?.id;
  useEffect(() => setOpen(new Set(blockedSpan ? [blockedSpan] : [])), [blockedSpan, detail?.workflow.id]);

  const workflow = detail?.workflow;
  const toggle = (id: string) => setOpen((current) => {
    const next = new Set(current);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  return (
    <Panel
      title="Execution trace"
      aside={
        workflow && (
          <div className="flex flex-wrap items-center gap-1.5">
            {filter && <Button variant="ghost" onClick={onClearFilter}>Clear filter: {filter}</Button>}
            {replay ? (
              <>
                <span className="font-mono text-xs text-faint">{replay.cursor}/{replay.result.spans.length}</span>
                {replay.cursor < replay.result.spans.length && <Button onClick={() => app.setReplay({ ...replay, cursor: replay.result.spans.length, playing: false })}><SkipForward className="size-3.5" /> Skip to end</Button>}
                <Button onClick={() => app.setReplay(null)}>Close replay</Button>
              </>
            ) : (
              <Button disabled={workflow.status === "running"} onClick={() => app.startReplay(workflow.id)} title="Play the trace again and judge every action with the current policy. Nothing is executed."><Play className="size-3.5" /> Replay</Button>
            )}
            <Button onClick={() => void download(`/api/workflows/${workflow.id}/export`, `veriflow-${workflow.id}.json`).catch(app.notify)}><Download className="size-3.5" /> Export JSON</Button>
          </div>
        )
      }
    >
      {replay && replay.cursor >= replay.result.spans.length && (
        <div className="enter border-b border-line bg-info/5 px-3.5 py-2.5 text-[13px]">
          <p className="flex items-center gap-1.5 font-medium text-info">
            <RotateCcw className="size-3.5" aria-hidden />
            {replay.result.changed === 0
              ? `Under the current policy, all ${replay.result.decisions.length} verdicts stay the same.`
              : `Under the current policy, ${replay.result.changed} of ${replay.result.decisions.length} verdicts would change.`}
          </p>
          {replay.result.decisions.filter((decision) => decision.changed).map((decision) => (
            <p key={decision.actionId} className="mt-1 flex flex-wrap items-center gap-1.5">
              <code className="text-xs">{decision.tool}</code> <StatusBadge status={decision.original} /> → <StatusBadge status={decision.current} /> <span className="text-soft">{decision.reason}</span>
            </p>
          ))}
        </div>
      )}
      {visible.length === 0 ? (
        <Empty>{filter ? "No steps match this filter." : "Run a scenario to see every decision, check and effect here."}</Empty>
      ) : (
        <ol>
          {visible.map((item) => (
            <SpanRow key={item.span.id} placed={item} action={detail?.actions.find((action) => action.id === item.span.actionId)} open={open.has(item.span.id)} live={item.span.status === "running" ? app.liveText[item.span.id] : undefined} onToggle={() => toggle(item.span.id)} />
          ))}
        </ol>
      )}
    </Panel>
  );
}
