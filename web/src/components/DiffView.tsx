import { useState } from "react";
import { kindLabel, show, usd } from "../lib/format";
import type { Change, Simulation } from "../lib/types";

const OP = {
  create: { sign: "+", tone: "text-allow", word: "create" },
  update: { sign: "~", tone: "text-hold", word: "change" },
  delete: { sign: "−", tone: "text-deny", word: "delete" },
};
const COLLAPSED = 5;
const HIDDEN_FIELDS = new Set(["rows", "checksum"]);

function ChangeRow({ change }: { change: Change }) {
  const { sign, tone, word } = OP[change.op];
  const record = change.after ?? change.before ?? {};
  const fields = Object.keys(record).filter((field) => !HIDDEN_FIELDS.has(field) && (change.op !== "update" || show(change.before?.[field]) !== show(change.after?.[field])));
  return (
    <li className="border-b border-line px-3 py-1.5 last:border-0">
      <p>
        <span className={`${tone} font-semibold`}>{sign} {word}</span> <span className="text-soft">{kindLabel(change.kind)}</span> <span className="text-ink">{change.id}</span>
      </p>
      {change.op === "update" ? (
        fields.map((field) => (
          <p key={field} className="break-words pl-4">
            <span className="text-faint">{field}: </span>
            <span className="text-deny line-through decoration-deny/60">{show(change.before?.[field], field)}</span>
            <span className="text-faint"> → </span>
            <span className="text-allow">{show(change.after?.[field], field)}</span>
          </p>
        ))
      ) : (
        <p className="break-words pl-4 text-soft">
          {fields.filter((field) => field !== "id").map((field) => (
            <span key={field} className="mr-3 inline-block max-w-full"><span className="text-faint">{field}:</span> {show(record[field], field)}</span>
          ))}
        </p>
      )}
    </li>
  );
}

/** What the action would do, as computed by running it on a copy of the data. */
export function DiffView({ simulation, executed }: { simulation: Simulation; executed: boolean }) {
  const [open, setOpen] = useState(false);
  const { changes, changeCount, exposureCents, populationSize, rowsAffected } = simulation;
  const visible = open ? changes : changes.slice(0, COLLAPSED);
  const facts = [
    changeCount === 0 ? "Reads only" : `${changeCount} record${changeCount === 1 ? "" : "s"}`,
    populationSize > 0 && rowsAffected > 0 ? `${Math.round((rowsAffected / populationSize) * 100)}% of the table` : "",
    exposureCents > 0 ? `${usd(exposureCents)} at stake` : "",
  ].filter(Boolean);
  return (
    <div className="overflow-hidden rounded-md border border-line bg-canvas font-mono text-xs">
      <div className="flex flex-wrap items-center justify-between gap-x-3 border-b border-line px-3 py-1.5 font-sans">
        <span className="font-medium">{executed ? "Effect" : "Predicted effect"}</span>
        <span className="text-soft">{facts.join(", ")}</span>
      </div>
      {!simulation.ok && <p className="px-3 py-2 text-deny">{simulation.error}</p>}
      {visible.length > 0 && <ul className="max-h-80 overflow-y-auto">{visible.map((change) => <ChangeRow key={`${change.kind}/${change.id}`} change={change} />)}</ul>}
      {changes.length > COLLAPSED && (
        <button type="button" onClick={() => setOpen(!open)} className="w-full border-t border-line px-3 py-1.5 text-left font-sans text-info hover:bg-raised">
          {open ? "Show fewer" : `Show all ${changes.length}${changeCount > changes.length ? ` of ${changeCount}` : ""}`}
        </button>
      )}
      {simulation.request && (
        <details className="border-t border-line">
          <summary className="cursor-pointer px-3 py-1.5 text-soft hover:text-ink">{simulation.request.method} {simulation.request.endpoint}</summary>
          {simulation.request.body !== undefined && (
            <pre className="overflow-x-auto whitespace-pre-wrap break-words px-3 pb-2 text-soft">{typeof simulation.request.body === "string" ? simulation.request.body : JSON.stringify(simulation.request.body, null, 2)}</pre>
          )}
        </details>
      )}
    </div>
  );
}
