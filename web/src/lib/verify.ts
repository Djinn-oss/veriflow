import type { AuditEntry } from "./types";

const encoder = new TextEncoder();
async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export interface BrowserCheck {
  valid: boolean;
  checked: number;
  brokenAt: number | null;
}

/** Recomputes the whole chain in the browser, so the check does not rely on the server's word. */
export async function verifyInBrowser(entries: AuditEntry[]): Promise<BrowserCheck | null> {
  if (!globalThis.crypto?.subtle) return null;
  let previous = "0".repeat(64);
  for (const [index, entry] of entries.entries()) {
    const payloadHash = await sha256(entry.payload);
    const hash = await sha256([entry.seq, entry.createdAt, entry.kind, payloadHash, previous].join("\n"));
    if (entry.seq !== index + 1 || payloadHash !== entry.payloadHash || entry.prevHash !== previous || hash !== entry.hash) {
      return { valid: false, checked: entries.length, brokenAt: entry.seq };
    }
    previous = entry.hash;
  }
  return { valid: true, checked: entries.length, brokenAt: null };
}
