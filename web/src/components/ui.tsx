import { Check, CircleDashed, Loader2, OctagonX, Pause, TriangleAlert, X } from "lucide-react";
import type { ButtonHTMLAttributes, ReactNode } from "react";

export type Tone = "allow" | "hold" | "deny" | "info" | "idle";

export const TONE_TEXT: Record<Tone, string> = { allow: "text-allow", hold: "text-hold", deny: "text-deny", info: "text-info", idle: "text-faint" };
const TONE_BADGE: Record<Tone, string> = {
  allow: "border-allow/30 bg-allow/10 text-allow",
  hold: "border-hold/30 bg-hold/10 text-hold",
  deny: "border-deny/30 bg-deny/10 text-deny",
  info: "border-info/30 bg-info/10 text-info",
  idle: "border-line bg-raised text-soft",
};

export const STATUS: Record<string, { tone: Tone; label: string }> = {
  allow: { tone: "allow", label: "Allow" },
  require_approval: { tone: "hold", label: "Needs approval" },
  block: { tone: "deny", label: "Block" },
  allowed: { tone: "info", label: "Allowed" },
  awaiting_approval: { tone: "hold", label: "Paused" },
  executed: { tone: "allow", label: "Executed" },
  blocked: { tone: "deny", label: "Blocked" },
  rejected: { tone: "deny", label: "Rejected" },
  failed: { tone: "deny", label: "Failed" },
  error: { tone: "deny", label: "Error" },
  running: { tone: "info", label: "Running" },
  paused: { tone: "hold", label: "Paused" },
  completed: { tone: "allow", label: "Completed" },
  pending: { tone: "idle", label: "Waiting" },
  ok: { tone: "allow", label: "Done" },
};

export function StatusIcon({ status, className = "size-3.5" }: { status: string; className?: string }) {
  const tone = TONE_TEXT[STATUS[status]?.tone ?? "idle"];
  const props = { className: `${className} ${tone} shrink-0`, "aria-hidden": true };
  if (status === "running" || status === "allowed") return <Loader2 {...props} className={`${props.className} animate-spin`} />;
  if (status === "blocked" || status === "block") return <OctagonX {...props} />;
  if (status === "paused" || status === "awaiting_approval" || status === "require_approval") return <Pause {...props} />;
  if (status === "error" || status === "failed") return <TriangleAlert {...props} />;
  if (status === "rejected") return <X {...props} />;
  if (status === "pending") return <CircleDashed {...props} />;
  return <Check {...props} />;
}

export function Badge({ tone, children, title }: { tone: Tone; children: ReactNode; title?: string }) {
  return (
    <span title={title} className={`inline-flex items-center gap-1 whitespace-nowrap rounded border px-1.5 py-px text-xs font-medium ${TONE_BADGE[tone]}`}>
      {children}
    </span>
  );
}

export function StatusBadge({ status }: { status: string }) {
  const { tone, label } = STATUS[status] ?? { tone: "idle" as const, label: status };
  return <Badge tone={tone}>{label}</Badge>;
}

const BUTTON = {
  primary: "border-ink bg-ink text-canvas hover:bg-white/85",
  allow: "border-allow bg-allow text-canvas hover:bg-allow/85",
  deny: "border-deny/50 bg-deny/10 text-deny hover:bg-deny/20",
  plain: "border-line bg-raised text-ink hover:border-line-strong hover:bg-line",
  ghost: "border-transparent bg-transparent text-soft hover:bg-raised hover:text-ink",
};

export function Button({ variant = "plain", className = "", ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: keyof typeof BUTTON }) {
  return (
    <button
      type="button"
      {...props}
      className={`inline-flex min-h-8 items-center justify-center gap-1.5 whitespace-nowrap rounded-md border px-2.5 text-[13px] font-medium transition-colors disabled:opacity-45 ${BUTTON[variant]} ${className}`}
    />
  );
}

export function Panel({ title, aside, children, className = "" }: { title: ReactNode; aside?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`min-w-0 overflow-hidden rounded-lg border border-line bg-surface ${className}`}>
      <header className="flex min-h-11 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-line px-3.5 py-1.5">
        <h2 className="text-[13px] font-semibold">{title}</h2>
        {aside}
      </header>
      {children}
    </section>
  );
}

export function Switch({ checked, onChange, label, disabled }: { checked: boolean; onChange: (next: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative h-5 w-9 shrink-0 rounded-full border transition-colors disabled:opacity-50 ${checked ? "border-allow bg-allow/80" : "border-line-strong bg-raised"}`}
    >
      <span className={`absolute left-0.5 top-0.5 size-3.5 rounded-full transition-transform ${checked ? "translate-x-4 bg-canvas" : "bg-soft"}`} />
    </button>
  );
}

export const riskTone = (score: number): Tone => (score >= 70 ? "deny" : score >= 35 ? "hold" : "allow");

export function Empty({ children }: { children: ReactNode }) {
  return <p className="px-3.5 py-6 text-center text-[13px] text-faint">{children}</p>;
}
