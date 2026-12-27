import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Db } from "../db/schema.js";
import { canonicalJson, sha256 } from "../util.js";

export const GENESIS_HASH = "0".repeat(64);

export interface AuditEntry {
  seq: number;
  workflowId: string | null;
  kind: string;
  /** Canonical JSON. It is hashed as text, so verifiers never need to re-serialize it. */
  payload: string;
  payloadHash: string;
  prevHash: string;
  hash: string;
  signature: string;
  createdAt: string;
}

export interface VerifyResult {
  valid: boolean;
  checked: number;
  headHash: string;
  brokenAt: number | null;
  reason: string | null;
  durationMs: number;
}

/** Fields are joined with newlines, and none of them can contain one, so the encoding is unambiguous. */
export const entryHash = (entry: Pick<AuditEntry, "seq" | "createdAt" | "kind" | "payloadHash" | "prevHash">): string =>
  sha256([entry.seq, entry.createdAt, entry.kind, entry.payloadHash, entry.prevHash].join("\n"));

export function loadSigningKey(dataDir: string, configured?: string): KeyObject {
  if (configured) return createPrivateKey({ key: Buffer.from(configured, "base64"), format: "der", type: "pkcs8" });
  if (dataDir === ":memory:") return generateKeyPairSync("ed25519").privateKey;
  const file = path.join(dataDir, "audit-ed25519.pem");
  if (existsSync(file)) return createPrivateKey(readFileSync(file, "utf8"));
  const { privateKey } = generateKeyPairSync("ed25519");
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(file, privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
  return privateKey;
}

interface Row {
  seq: number;
  workflow_id: string | null;
  kind: string;
  payload: string;
  payload_hash: string;
  prev_hash: string;
  hash: string;
  signature: string;
  created_at: string;
}

const fromRow = (row: Row): AuditEntry => ({
  seq: row.seq,
  workflowId: row.workflow_id,
  kind: row.kind,
  payload: row.payload,
  payloadHash: row.payload_hash,
  prevHash: row.prev_hash,
  hash: row.hash,
  signature: row.signature,
  createdAt: row.created_at,
});

/** Checks hashes, links, sequence numbers and signatures. Works on exported entries without a database. */
export function verifyEntries(entries: AuditEntry[], publicKey: KeyObject, head?: { seq: number; hash: string }): VerifyResult {
  const started = performance.now();
  let previous = GENESIS_HASH;
  let expectedSeq = 1;
  const finish = (brokenAt: number | null, reason: string | null): VerifyResult => ({
    valid: reason === null,
    checked: entries.length,
    headHash: previous,
    brokenAt,
    reason,
    durationMs: performance.now() - started,
  });
  for (const entry of entries) {
    if (entry.seq !== expectedSeq) return finish(expectedSeq, `Entry ${expectedSeq} is missing`);
    if (sha256(entry.payload) !== entry.payloadHash) return finish(entry.seq, "The payload does not match its hash");
    if (entry.prevHash !== previous) return finish(entry.seq, "The link to the previous entry is broken");
    if (entryHash(entry) !== entry.hash) return finish(entry.seq, "The entry hash does not match its content");
    if (!verify(null, Buffer.from(entry.hash, "hex"), publicKey, Buffer.from(entry.signature, "base64"))) {
      return finish(entry.seq, "The signature is not valid");
    }
    previous = entry.hash;
    expectedSeq += 1;
  }
  if (head && (head.seq !== expectedSeq - 1 || head.hash !== previous)) return finish(expectedSeq, "Entries were removed from the end of the chain");
  return finish(null, null);
}

export class AuditChain {
  readonly publicKey: KeyObject;

  constructor(
    private readonly db: Db,
    private readonly privateKey: KeyObject,
  ) {
    this.publicKey = createPublicKey(privateKey);
  }

  publicKeyPem(): string {
    return this.publicKey.export({ format: "pem", type: "spki" }).toString();
  }

  /** Call inside the transaction that makes the recorded change, so neither can exist without the other. */
  append(workspaceId: string, workflowId: string | null, kind: string, payload: Record<string, unknown>): AuditEntry {
    return this.db.transaction((): AuditEntry => {
      const head = this.db.prepare("SELECT head_seq, head_hash FROM workspaces WHERE id = ?").get(workspaceId) as
        | { head_seq: number; head_hash: string }
        | undefined;
      if (!head) throw new Error("Unknown workspace");
      const text = canonicalJson(payload);
      const base = { seq: head.head_seq + 1, createdAt: new Date().toISOString(), kind, payloadHash: sha256(text), prevHash: head.head_hash };
      const hash = entryHash(base);
      const signature = sign(null, Buffer.from(hash, "hex"), this.privateKey).toString("base64");
      this.db
        .prepare("INSERT INTO audit_chain (workspace_id, seq, workflow_id, kind, payload, payload_hash, prev_hash, hash, signature, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
        .run(workspaceId, base.seq, workflowId, kind, text, base.payloadHash, base.prevHash, hash, signature, base.createdAt);
      this.db.prepare("UPDATE workspaces SET head_seq = ?, head_hash = ? WHERE id = ?").run(base.seq, hash, workspaceId);
      return { ...base, workflowId, payload: text, hash, signature };
    })();
  }

  list(workspaceId: string, options: { limit?: number; before?: number } = {}): AuditEntry[] {
    const rows = this.db
      .prepare("SELECT * FROM audit_chain WHERE workspace_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?")
      .all(workspaceId, options.before ?? Number.MAX_SAFE_INTEGER, options.limit ?? 100) as Row[];
    return rows.map(fromRow);
  }

  all(workspaceId: string): AuditEntry[] {
    return (this.db.prepare("SELECT * FROM audit_chain WHERE workspace_id = ? ORDER BY seq").all(workspaceId) as Row[]).map(fromRow);
  }

  forWorkflow(workflowId: string): AuditEntry[] {
    return (this.db.prepare("SELECT * FROM audit_chain WHERE workflow_id = ? ORDER BY seq").all(workflowId) as Row[]).map(fromRow);
  }

  verify(workspaceId: string): VerifyResult {
    const head = this.db.prepare("SELECT head_seq AS seq, head_hash AS hash FROM workspaces WHERE id = ?").get(workspaceId) as { seq: number; hash: string };
    return verifyEntries(this.all(workspaceId), this.publicKey, head);
  }

  /** Demo aid: edits one stored payload behind the chain's back, as an attacker with database access would. */
  tamper(workspaceId: string): { seq: number; original: string } | null {
    const row = this.db
      .prepare("SELECT seq, payload FROM audit_chain WHERE workspace_id = ? AND kind = 'firewall.decision' ORDER BY json_extract(payload, '$.verdict') = 'block' DESC, seq DESC LIMIT 1")
      .get(workspaceId) as { seq: number; payload: string } | undefined;
    if (!row) return null;
    const forged = canonicalJson({ ...(JSON.parse(row.payload) as object), verdict: "allow", reason: "Edited by an attacker" });
    this.db.prepare("UPDATE audit_chain SET payload = ? WHERE workspace_id = ? AND seq = ?").run(forged, workspaceId, row.seq);
    return { seq: row.seq, original: row.payload };
  }

  restore(workspaceId: string, seq: number, original: string): void {
    this.db.prepare("UPDATE audit_chain SET payload = ? WHERE workspace_id = ? AND seq = ?").run(original, workspaceId, seq);
  }
}
