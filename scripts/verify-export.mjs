#!/usr/bin/env node
// Verifies an exported VeriFlow audit chain offline. It needs only Node.js.
// Usage: node scripts/verify-export.mjs veriflow-audit-chain.json
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";

const file = process.argv[2];
if (!file) {
  console.error("Usage: node scripts/verify-export.mjs <veriflow-audit-chain.json>");
  process.exit(2);
}
const { format, entries, publicKey } = JSON.parse(readFileSync(file, "utf8"));
if (format !== "veriflow.audit/v1") {
  console.error("This is not a VeriFlow audit chain export");
  process.exit(2);
}
const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const key = createPublicKey(publicKey);

let previous = "0".repeat(64);
for (const [index, entry] of entries.entries()) {
  const payloadHash = sha256(entry.payload);
  const hash = sha256([entry.seq, entry.createdAt, entry.kind, payloadHash, previous].join("\n"));
  const problem =
    entry.seq !== index + 1 ? "an entry is missing"
    : payloadHash !== entry.payloadHash ? "the payload was changed"
    : entry.prevHash !== previous ? "the link to the previous entry is broken"
    : hash !== entry.hash ? "the entry was changed"
    : !verify(null, Buffer.from(hash, "hex"), key, Buffer.from(entry.signature, "base64")) ? "the signature is not valid"
    : null;
  if (problem) {
    console.error(`NOT VALID at entry ${index + 1}: ${problem}`);
    process.exit(1);
  }
  previous = hash;
}
console.log(`VERIFIED: ${entries.length} entries, head ${previous}`);
console.log("Compare the public key in the file with the one from your server to confirm who signed it.");
