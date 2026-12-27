import { useEffect, useRef, useState } from "react";
import type { Detail, Span } from "../lib/types";
import type { Tone } from "./ui";

const AGENTS = ["DevOpsAgent", "FinanceAgent", "DataAgent", "CommsAgent"];
const SYSTEMS = [
  { id: "github", label: "GitHub" },
  { id: "stripe", label: "Stripe" },
  { id: "database", label: "Ledger DB" },
  { id: "slack", label: "Slack" },
  { id: "email", label: "Email" },
  { id: "cloud", label: "IAM and cloud" },
];
const PREFIX_TO_SYSTEM: Record<string, string> = { github: "github", stripe: "stripe", db: "database", slack: "slack", email: "email", iam: "cloud", cloud: "cloud", vault: "cloud" };
export const systemOf = (tool: string): string => PREFIX_TO_SYSTEM[tool.split(".")[0]!] ?? "cloud";

const shorten = (text: string) => (text.length <= 27 ? text : `${text.slice(0, 26).trimEnd()}…`);

const STROKE: Record<Tone, string> = { allow: "var(--color-allow)", hold: "var(--color-hold)", deny: "var(--color-deny)", info: "var(--color-info)", idle: "var(--color-line-strong)" };

const agentY = (index: number) => 62 + index * 82;
const toolY = (index: number) => 36 + index * 59;
const CENTER = 185;
const curve = (x1: number, y1: number, x2: number, y2: number) => `M${x1} ${y1}C${(x1 + x2) / 2} ${y1} ${(x1 + x2) / 2} ${y2} ${x2} ${y2}`;

/** A real check takes under a millisecond, so a visited node stays lit long enough to be seen. */
const GLOW_MS = 900;

function useGlow(spans: Span[]): Set<string> {
  const [lit, setLit] = useState<Set<string>>(new Set());
  const seen = useRef(new Map<string, string>());
  const until = useRef(new Map<string, number>());
  const workflow = useRef<string | null>(null);
  useEffect(() => {
    const now = Date.now();
    const id = spans[0]?.workflowId ?? null;
    const first = workflow.current !== id;
    if (first) {
      workflow.current = id;
      seen.current.clear();
      until.current.clear();
    }
    for (const span of spans) {
      if (seen.current.get(span.id) === span.status) continue;
      seen.current.set(span.id, span.status);
      if (first && span.status !== "running") continue;
      for (const key of keysOf(span)) until.current.set(key, now + GLOW_MS);
    }
    const refresh = () => setLit(new Set([...until.current].filter(([, time]) => time > Date.now()).map(([key]) => key)));
    refresh();
    const timer = setTimeout(refresh, GLOW_MS + 30);
    return () => clearTimeout(timer);
  }, [spans]);
  return lit;
}

function keysOf(span: Span): string[] {
  if (span.kind === "plan") return ["user", "supervisor", "user>supervisor"];
  if (span.kind === "summary") return ["supervisor"];
  if (span.kind === "llm") return [`agent:${span.agent}`, `supervisor>${span.agent}`];
  if (span.kind === "firewall") return [`agent:${span.agent}`, "firewall", `${span.agent}>firewall`];
  if (span.tool) return ["firewall", `tool:${systemOf(span.tool)}`, `firewall>${systemOf(span.tool)}`];
  return [];
}

interface NodeProps {
  x: number;
  y: number;
  width: number;
  title: string;
  caption: string;
  tone: Tone;
  lit: boolean;
  dim?: boolean;
  selected?: boolean;
  onClick?: () => void;
}

function Node({ x, y, width, title, caption, tone, lit, dim, selected, onClick }: NodeProps) {
  const height = 44;
  const interactive = onClick
    ? {
        role: "button",
        tabIndex: 0,
        "aria-pressed": selected ?? false,
        "aria-label": `${title}: ${caption}. Filter the trace.`,
        onClick,
        onKeyDown: (event: React.KeyboardEvent) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onClick();
          }
        },
      }
    : {};
  return (
    <g transform={`translate(${x - width / 2} ${y - height / 2})`} className={onClick ? "cursor-pointer" : undefined} opacity={dim ? 0.55 : 1} style={{ transition: "opacity 200ms" }} {...interactive}>
      {lit && <rect x={-4} y={-4} width={width + 8} height={height + 8} rx={12} fill={STROKE[tone === "idle" ? "info" : tone]} className="halo" />}
      <rect width={width} height={height} rx={8} fill="var(--color-raised)" stroke={selected ? "var(--color-ink)" : STROKE[lit && tone === "idle" ? "info" : tone]} strokeWidth={selected ? 1.8 : 1.2} style={{ transition: "stroke 200ms" }} />
      <text x={width / 2} y={18.5} textAnchor="middle" fill="var(--color-ink)" fontSize="12.500" fontWeight="600">{title}</text>
      <text x={width / 2} y={34} textAnchor="middle" fill={tone === "idle" ? "var(--color-faint)" : STROKE[tone]} fontSize="11">{caption}</text>
    </g>
  );
}

export function AgentGraph({ detail, filter, onFilter }: { detail: Detail | undefined; filter: string | null; onFilter: (key: string | null) => void }) {
  const spans = detail?.spans ?? [];
  const lit = useGlow(spans);
  const runs = detail?.runs ?? [];
  const last = <T,>(items: T[]) => items[items.length - 1];
  const checks = spans.filter((span) => span.kind === "firewall" && span.status !== "running");
  const blocked = (detail?.actions ?? []).filter((action) => action.status === "blocked").length;
  const waiting = (detail?.actions ?? []).filter((action) => action.status === "awaiting_approval").length;
  const lastCheck = last(checks);
  const firewallTone: Tone = waiting ? "hold" : lit.has("firewall") && lastCheck?.status === "blocked" ? "deny" : blocked ? "deny" : checks.length ? "allow" : "idle";
  const toggle = (key: string) => onFilter(filter === key ? null : key);

  const agentState = (agent: string): { tone: Tone; caption: string } => {
    const run = last(runs.filter((item) => item.agent === agent && item.status !== "pending")) ?? runs.find((item) => item.agent === agent);
    // Taint is a property of the run as a whole, so it shows only once the read that caused it is visible.
    if (run?.taint === "hostile" && spans.some((span) => span.agent === agent && span.attributes.taint === "hostile")) return { tone: "deny", caption: "read hostile content" };
    if (!run) return { tone: "idle", caption: "idle" };
    if (run.status === "pending") return { tone: "idle", caption: "waiting" };
    if (run.status === "running") return { tone: "info", caption: "working" };
    if (run.status === "paused") return { tone: "hold", caption: "paused for approval" };
    return run.status === "failed" ? { tone: "deny", caption: "failed" } : { tone: "allow", caption: "done" };
  };
  const toolState = (system: string): { tone: Tone; caption: string } => {
    const span = last(spans.filter((item) => item.kind === "tool" && item.tool && systemOf(item.tool) === system));
    const actions = (detail?.actions ?? []).filter((action) => systemOf(action.tool) === system);
    if (span?.status === "running") return { tone: "info", caption: "calling" };
    if (span?.status === "error") return { tone: "deny", caption: "failing" };
    if (span) return { tone: "allow", caption: shorten(String(span.attributes.summary ?? "done")) };
    if (actions.some((action) => action.status === "blocked")) return { tone: "idle", caption: "never reached" };
    return { tone: "idle", caption: "idle" };
  };
  const edgeTone = (span: Span | undefined): Tone => (!span ? "idle" : span.status === "blocked" || span.status === "error" ? "deny" : span.status === "paused" ? "hold" : span.status === "running" ? "info" : "allow");

  const edge = (key: string, path: string, tone: Tone, used: boolean) => (
    <path key={key} d={path} fill="none" stroke={STROKE[used ? tone : "idle"]} strokeOpacity={used ? (lit.has(key) ? 1 : 0.55) : 0.45} strokeWidth={lit.has(key) ? 2 : 1.2} className={lit.has(key) ? "flow" : undefined} style={{ transition: "stroke 200ms" }} />
  );

  return (
    <svg viewBox="0 0 1000 370" className="block h-auto w-full min-w-[720px]" role="group" aria-label="Live agent graph" fontFamily="var(--font-sans)">
      {edge("user>supervisor", curve(132, CENTER, 172, CENTER), "allow", spans.length > 0)}
      {AGENTS.map((agent, index) => {
        const run = runs.find((item) => item.agent === agent && item.status !== "pending");
        return edge(`supervisor>${agent}`, curve(292, CENTER, 372, agentY(index)), "allow", run !== undefined);
      })}
      {AGENTS.map((agent, index) => {
        const check = last(checks.filter((span) => span.agent === agent));
        return edge(`${agent}>firewall`, curve(508, agentY(index), 596, CENTER), edgeTone(check), check !== undefined);
      })}
      {SYSTEMS.map((system, index) => {
        const span = last(spans.filter((item) => item.kind === "tool" && item.tool && systemOf(item.tool) === system.id));
        return edge(`firewall>${system.id}`, curve(720, CENTER, 806, toolY(index)), edgeTone(span), span !== undefined);
      })}

      <Node x={82} y={CENTER} width={100} title="User task" caption={detail ? "received" : "none yet"} tone={spans.length ? "allow" : "idle"} lit={lit.has("user")} />
      <Node x={232} y={CENTER} width={120} title="Supervisor" caption={runs.length ? `${runs.length} delegation${runs.length === 1 ? "" : "s"}` : lit.has("supervisor") ? "planning" : "idle"} tone={runs.length ? "allow" : "idle"} lit={lit.has("supervisor")} />
      {AGENTS.map((agent, index) => {
        const state = agentState(agent);
        return <Node key={agent} x={440} y={agentY(index)} width={136} title={agent} {...state} lit={lit.has(`agent:${agent}`)} dim={runs.length > 0 && !runs.some((run) => run.agent === agent)} selected={filter === agent} onClick={() => toggle(agent)} />;
      })}

      <g>
        {lit.has("firewall") && <rect x={592} y={67} width={132} height={236} rx={16} fill={STROKE[firewallTone === "idle" ? "info" : firewallTone]} className="halo" />}
        <rect x={596} y={71} width={124} height={228} rx={12} fill="var(--color-raised)" stroke={STROKE[firewallTone]} strokeWidth={1.6} style={{ transition: "stroke 200ms" }} />
        <path d="M658 90 676 97.500v13.500c0 10-7.500 17-18 20.500-10.500-3.500-18-10.500-18-20.500V97.500L658 90Z" fill="none" stroke={STROKE[firewallTone]} strokeWidth="1.800" strokeLinejoin="round" />
        <path d={blocked && !waiting ? "m652 105 12 12m0-12-12 12" : waiting ? "M654 104v13m8-13v13" : "m650.500 110.500 5.500 6 10-11.500"} fill="none" stroke={STROKE[firewallTone]} strokeWidth="1.800" strokeLinecap="round" />
        <text x={658} y={154} textAnchor="middle" fill="var(--color-ink)" fontSize="13" fontWeight="600">VeriFlow Firewall</text>
        {[
          ["Scan", checks.length ? "text and secrets" : "ready"],
          ["Simulate", checks.length ? "exact effect" : "ready"],
          ["Judge", lastCheck ? `${lastCheck.durationMs?.toFixed(2)} ms last` : "ready"],
        ].map(([name, caption], index) => (
          <g key={name} transform={`translate(610 ${180 + index * 36})`}>
            <circle cx={4} cy={-4} r={3} fill={STROKE[checks.length ? "allow" : "idle"]} />
            <text x={14} fill="var(--color-ink)" fontSize="12">{name}</text>
            <text x={14} y={14} fill="var(--color-faint)" fontSize="10.500">{caption}</text>
          </g>
        ))}
      </g>

      {SYSTEMS.map((system, index) => (
        <Node key={system.id} x={891} y={toolY(index)} width={170} title={system.label} {...toolState(system.id)} lit={lit.has(`tool:${system.id}`)} selected={filter === system.id} onClick={() => toggle(system.id)} />
      ))}
    </svg>
  );
}
