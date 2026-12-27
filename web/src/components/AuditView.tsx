import { Download, ShieldCheck, ShieldX } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { api, download } from "../lib/api";
import { clock, shortHash } from "../lib/format";
import type { AuditEntry, Bootstrap, VerifyResult } from "../lib/types";
import type { Veriflow } from "../lib/useVeriflow";
import { verifyInBrowser, type BrowserCheck } from "../lib/verify";
import { Button, Empty, Panel, StatusBadge } from "./ui";

const KIND: Record<string, string> = {
  "workspace.created": "Workspace created", "workspace.reset": "Workspace reset", "workflow.started": "Workflow started", "workflow.finished": "Workflow finished", "workflow.recovered": "Workflow resumed after a restart", "supervisor.routed": "Supervisor delegated",
  "firewall.decision": "Firewall decision", "firewall.invalid_call": "Invalid tool call", "gateway.evaluated": "Gateway decision", "approval.requested": "Approval requested", "approval.decided": "Operator decided", "tool.executed": "Action executed",
  "tool.fallback": "Fallback route", "llm.fallback": "LLM fallback", "agent.finished": "Agent finished", "policy.changed": "Policy changed", "policy.reset": "Policy reset", "settings.changed": "Settings changed",
};

function describe(payload: Record<string, any>): string {
  return String(payload.reason ?? payload.summary ?? payload.result ?? payload.rationale ?? payload.decision ?? payload.task ?? payload.rule ?? payload.tool ?? "");
}

export function AuditView({ boot, app }: { boot: Bootstrap; app: Veriflow }) {
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<{ server: VerifyResult; browser: BrowserCheck | null } | null>(null);
  const tampered = boot.settings.tamperedSeq;
  const [forged, setForged] = useState<number | null>(tampered);

  const load = useCallback(async () => setEntries((await api<{ entries: AuditEntry[] }>("/api/audit?limit=200")).entries), []);
  useEffect(() => void load().catch(app.notify), [load, app.revision, app.notify]);

  const verify = useCallback(async () => {
    setChecking(true);
    try {
      const [server, exported] = await Promise.all([app.checkIntegrity(), api<{ entries: AuditEntry[] }>("/api/audit/export")]);
      setResult({ server, browser: await verifyInBrowser(exported.entries) });
    } catch (error) {
      app.notify(error);
    } finally {
      setChecking(false);
    }
  }, [app.checkIntegrity, app.notify]);

  const toggleTamper = async () => {
    try {
      if (forged === null) setForged((await api<{ seq: number }>("/api/audit/tamper", { method: "POST" })).seq);
      else {
        await api("/api/audit/restore", { method: "POST" });
        setForged(null);
      }
      await load();
      await verify();
    } catch (error) {
      app.notify(error);
    }
  };

  const valid = result?.server.valid && result.browser?.valid !== false;
  const { stats } = boot;
  return (
    <div className="grid gap-4">
      <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-line bg-line sm:grid-cols-3 xl:grid-cols-6">
        {[
          ["Workflows", String(stats.workflows)],
          ["Actions checked", String(stats.actions)],
          ["Executed", String(stats.allowed)],
          ["Blocked", String(stats.blocked)],
          ["Check time p50 / p95", `${stats.firewallP50Ms.toFixed(2)} / ${stats.firewallP95Ms.toFixed(2)} ms`],
          [boot.mode.mode === "live" ? "LLM tokens" : "LLM tokens (estimated)", `${stats.tokens.toLocaleString("en-US")} ($${stats.costUsd.toFixed(4)})`],
        ].map(([label, value]) => (
          <div key={label} className="bg-surface px-3.5 py-3">
            <dt className="text-xs text-faint">{label}</dt>
            <dd className="mt-0.5 font-mono text-[15px] tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>

      <Panel
        title="Audit chain"
        aside={
          <div className="flex flex-wrap gap-1.5">
            <Button variant="primary" onClick={() => void verify()} disabled={checking}><ShieldCheck className="size-3.5" /> {checking ? "Verifying" : "Verify chain integrity"}</Button>
            <Button variant={forged === null ? "deny" : "plain"} onClick={() => void toggleTamper()}>{forged === null ? "Tamper with an entry" : `Restore entry #${forged}`}</Button>
            <Button onClick={() => void download("/api/audit/export", "veriflow-audit-chain.json").catch(app.notify)}><Download className="size-3.5" /> Export</Button>
          </div>
        }
      >
        {result && (
          <div role="status" className={`enter flex items-start gap-3 border-b px-3.5 py-3 ${valid ? "border-allow/30 bg-allow/5" : "border-deny/40 bg-deny/10"}`}>
            {valid ? <ShieldCheck className="mt-0.5 size-5 text-allow" /> : <ShieldX className="mt-0.5 size-5 text-deny" />}
            <div className="text-[13px]">
              <p className={`font-mono font-semibold ${valid ? "text-allow" : "text-deny"}`}>{valid ? "VERIFIED ✓" : `TAMPERING DETECTED AT ENTRY #${result.server.brokenAt}`}</p>
              <p className="mt-0.5 text-soft">
                {valid
                  ? `The server checked the hashes, links and Ed25519 signatures of ${result.server.checked} entries in ${result.server.durationMs.toFixed(1)} ms.`
                  : `${result.server.reason}. Someone edited the database directly, and the chain shows where.`}{" "}
                {result.browser === null ? "This page is not on HTTPS, so your browser could not repeat the check." : result.browser.valid ? "Your browser recomputed every SHA-256 hash and agrees." : `Your browser recomputed the hashes and also stopped at entry #${result.browser.brokenAt}.`}
              </p>
            </div>
          </div>
        )}
        {!entries ? (
          <Empty>Loading the chain</Empty>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] text-left text-[13px]">
              <thead className="text-xs text-faint">
                <tr className="border-b border-line">{["#", "Time", "Event", "Detail", "Previous hash", "Hash"].map((heading) => <th key={heading} className="px-3.5 py-2 font-medium">{heading}</th>)}</tr>
              </thead>
              <tbody>
                {entries.map((entry) => {
                  const payload = JSON.parse(entry.payload) as Record<string, any>;
                  const broken = result && !result.server.valid && result.server.brokenAt === entry.seq;
                  return [
                    <tr key={entry.seq} className={`border-b border-line transition-colors hover:bg-raised ${broken ? "bg-deny/10" : ""}`}>
                      <td className="px-3.5 py-1.5 font-mono tabular-nums text-faint">{entry.seq}</td>
                      <td className="px-3.5 py-1.5 font-mono text-xs text-soft">{clock(entry.createdAt)}</td>
                      <td className="whitespace-nowrap px-3.5 py-1.5">
                        <button type="button" aria-expanded={open === entry.seq} onClick={() => setOpen(open === entry.seq ? null : entry.seq)} className="font-medium underline-offset-2 hover:underline">{KIND[entry.kind] ?? entry.kind}</button>{" "}
                        {payload.verdict && <StatusBadge status={payload.verdict} />}
                      </td>
                      <td className="max-w-[420px] truncate px-3.5 py-1.5 text-soft" title={describe(payload)}>{describe(payload)}</td>
                      <td className="px-3.5 py-1.5 font-mono text-xs text-faint">{shortHash(entry.prevHash)}</td>
                      <td className={`px-3.5 py-1.5 font-mono text-xs ${broken ? "text-deny" : "text-allow"}`}>{shortHash(entry.hash)}</td>
                    </tr>,
                    open === entry.seq && (
                      <tr key={`${entry.seq}-open`} className="border-b border-line bg-canvas/60">
                        <td colSpan={6} className="px-3.5 py-3">
                          <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words font-mono text-xs text-soft">{JSON.stringify(payload, null, 2)}</pre>
                          <p className="mt-2 break-all font-mono text-[11px] text-faint">hash {entry.hash}</p>
                          <p className="break-all font-mono text-[11px] text-faint">signature {entry.signature}</p>
                        </td>
                      </tr>
                    ),
                  ];
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}
