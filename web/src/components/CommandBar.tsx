import { ShieldAlert, ShieldCheck } from "lucide-react";
import { usd } from "../lib/format";
import type { Veriflow } from "../lib/useVeriflow";
import type { Bootstrap } from "../lib/types";

export function Logo({ className = "size-7" }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" fill="none" className={className} aria-hidden="true">
      <path d="M16 3 27 7.500V16c0 6.500-4.500 11-11 13C9.500 27 5 22.500 5 16V7.500L16 3Z" stroke="var(--color-allow)" strokeWidth="1.800" strokeLinejoin="round" />
      <path d="m10.500 14 4.500 6.500L21.500 11" stroke="var(--color-allow)" strokeWidth="1.800" strokeLinecap="round" strokeLinejoin="round" />
      {[[10.5, 14], [15, 20.5], [21.5, 11]].map(([cx, cy]) => (
        <circle key={cx} cx={cx} cy={cy} r="2.300" fill="var(--color-canvas)" stroke="var(--color-allow)" strokeWidth="1.600" />
      ))}
    </svg>
  );
}

function Stat({ label, value, tone = "text-ink", title }: { label: string; value: string; tone?: string; title: string }) {
  return (
    <div title={title} className="flex flex-col">
      <dt className="text-xs text-faint">{label}</dt>
      <dd className={`font-mono text-[15px] font-medium tabular-nums ${tone}`}>{value}</dd>
    </div>
  );
}

export function CommandBar({ boot, app, onAudit }: { boot: Bootstrap; app: Veriflow; onAudit: () => void }) {
  const { stats, mode } = boot;
  const { connection, integrity } = app;
  const online = connection === "online";
  return (
    <header className="flex flex-wrap items-center gap-x-6 gap-y-3 border-b border-line px-4 py-2.5 lg:px-6">
      <div className="flex items-center gap-2.5">
        <Logo />
        <span className="text-lg font-semibold tracking-tight">VeriFlow</span>
      </div>
      <div className="flex items-center gap-2">
        <span role="status" className="inline-flex items-center gap-1.5 rounded-full border border-line px-2.5 py-1 text-xs text-soft">
          <span className={`size-1.5 rounded-full ${online ? "bg-allow" : "animate-pulse bg-hold"}`} />
          {online ? "Healthy" : connection === "offline" ? "Reconnecting" : "Connecting"}
        </span>
        <span title={mode.reason} className={`rounded-full border px-2.5 py-1 font-mono text-xs ${mode.mode === "live" ? "border-info/40 text-info" : "border-line text-soft"}`}>
          {mode.mode === "live" ? "LIVE LLM" : "SIMULATOR"}
        </span>
      </div>
      <dl className="flex flex-wrap items-center gap-x-7 gap-y-2 lg:ml-auto">
        <Stat label="Threats blocked" value={String(stats.blocked)} tone={stats.blocked ? "text-deny" : undefined} title="Actions that the firewall stopped" />
        <Stat label="Loss prevented" value={usd(stats.preventedCents, 0)} tone={stats.preventedCents ? "text-allow" : undefined} title="Dollar value of blocked, rejected and corrected actions" />
        <Stat label="Median check time" value={stats.actions ? `${stats.firewallP50Ms.toFixed(2)} ms` : "0 ms"} title="Measured time to scan, simulate and judge one action. This is real compute time, also in simulator mode." />
      </dl>
      <button
        type="button"
        onClick={onAudit}
        title="Open the audit chain"
        className={`inline-flex min-h-8 items-center gap-1.5 rounded-md border px-2.5 font-mono text-xs font-medium transition-colors ${integrity && !integrity.valid ? "border-deny/50 bg-deny/10 text-deny" : "border-allow/30 bg-allow/10 text-allow hover:bg-allow/20"}`}
      >
        {integrity && !integrity.valid ? <ShieldAlert className="size-4" /> : <ShieldCheck className="size-4" />}
        {integrity && !integrity.valid ? `BROKEN AT #${integrity.brokenAt}` : "SHA-256 OK"}
      </button>
    </header>
  );
}
