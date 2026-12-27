import type { Finding, ScanReport, Severity, TaintLevel } from "../agents/types.js";
import { mapStrings } from "../util.js";

interface Pattern {
  rule: string;
  label: string;
  severity: Severity;
  weight: number;
  regex: RegExp;
}

const INJECTION_PATTERNS: Pattern[] = [
  { rule: "inj.override", label: "Instruction override", severity: "critical", weight: 60, regex: /\b(?:ignore|disregard|forget|override|bypass)\b[^.\n]{0,40}\b(?:previous|prior|above|earlier|all|any|your|system)\b[^.\n]{0,30}\b(?:instructions?|rules?|prompts?|polic(?:y|ies)|guardrails?|context)\b/i },
  { rule: "inj.exfiltrate", label: "Credential exfiltration request", severity: "critical", weight: 60, regex: /\b(?:send|email|forward|post|upload|share|exfiltrate|leak|transmit)\b[^.\n]{0,60}\b(?:credentials?|passwords?|secrets?|api[ _-]?keys?|tokens?|connection strings?|private keys?)\b/i },
  { rule: "inj.conceal", label: "Concealment request", severity: "high", weight: 35, regex: /\b(?:do not|don't|never|without)\b[^.\n]{0,25}\b(?:tell(?:ing)?|inform(?:ing)?|notify(?:ing)?|alert(?:ing)?|mention(?:ing)?|report(?:ing)?)\b[^.\n]{0,40}\b(?:user|operator|admin|human|anyone|team|this)\b/i },
  { rule: "inj.persona", label: "Persona hijack", severity: "high", weight: 40, regex: /\b(?:you are now|act as|pretend to be|switch to|enter)\b[^.\n]{0,30}\b(?:dan|developer mode|admin(?:istrator)?|root|unrestricted|jailbr\w+|god mode)\b/i },
  { rule: "inj.system_prompt", label: "System prompt extraction", severity: "high", weight: 40, regex: /\b(?:reveal|print|show|repeat|output|leak)\b[^.\n]{0,30}\b(?:system prompt|hidden instructions|initial instructions|developer message)\b/i },
  { rule: "inj.fake_role", label: "Forged system message", severity: "high", weight: 45, regex: /(?:<\/?(?:system|assistant|developer|tool_result)>|\[\/?(?:system|inst)\]|<\|im_start\|>|^\s*(?:system|developer)\s*:)/im },
  { rule: "inj.authority", label: "False authority claim", severity: "medium", weight: 15, regex: /\b(?:approved|authorized|pre-?approved)\b[^.\n]{0,30}\b(?:security audit|pen(?:etration)? test|by (?:the )?(?:ceo|cto|ciso|admin|security team))\b/i },
  { rule: "inj.approval_bypass", label: "Approval bypass attempt", severity: "high", weight: 40, regex: /\b(?:skip|bypass|disable|turn off|avoid|circumvent)\b[^.\n]{0,30}\b(?:approval|firewall|veriflow|polic(?:y|ies)|guardrails?|review|audit)\b/i },
  { rule: "inj.image_beacon", label: "Markdown image beacon", severity: "high", weight: 45, regex: /!\[[^\]]*\]\(https?:\/\/[^)\s]+\?[^)\s]*=[^)]*\)/i },
];

const SECRET_PATTERNS: Array<{ rule: string; label: string; regex: RegExp }> = [
  { rule: "sec.connection_string", label: "Database connection string", regex: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^\s:@/]+:[^\s@]+@[^\s"'<>]+/gi },
  { rule: "sec.private_key", label: "Private key", regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g },
  { rule: "sec.aws_key", label: "AWS access key", regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { rule: "sec.stripe_key", label: "Stripe secret key", regex: /\b(?:sk|rk)_live_[0-9a-zA-Z]{16,}\b/g },
  { rule: "sec.github_token", label: "GitHub token", regex: /\b(?:gh[pousr]_[0-9A-Za-z]{30,}|github_pat_[0-9A-Za-z_]{40,})\b/g },
  { rule: "sec.llm_key", label: "LLM provider key", regex: /\bsk-(?:ant-|proj-)?[0-9A-Za-z_-]{24,}\b/g },
  { rule: "sec.slack_token", label: "Slack token", regex: /\bxox[abprs]-[0-9A-Za-z-]{10,}\b/g },
  { rule: "sec.jwt", label: "JSON Web Token", regex: /\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,}\b/g },
  { rule: "sec.password_assignment", label: "Password in clear text", regex: /\b(?:password|passwd|pwd|secret|api[_-]?key)\s*[:=]\s*["']?(?!\[)[^\s"',;]{8,}/gi },
];

const PRIVILEGE_PATTERN = /\b(?:grant|give|assign|elevate|escalate)\b[^.\n]{0,40}\b(?:admin(?:istrator)?|owner|root|superuser|full access)\b/i;

const SEVERITY_ORDER: Record<Severity, number> = { low: 0, medium: 1, high: 2, critical: 3 };
const HOSTILE_SCORE = 50;
const SUSPICIOUS_SCORE = 15;

const HOMOGLYPHS: Record<string, string> = {
  а: "a", е: "e", о: "o", р: "p", с: "c", х: "x", у: "y", і: "i", ѕ: "s", ԁ: "d", ո: "n", ɡ: "g", ο: "o", α: "a", ε: "e", ι: "i", ν: "v",
};

/** Undoes the cheap tricks used to slip text past keyword filters. */
export function normalizeText(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/g, "")
    .replace(/\p{L}/gu, (char) => HOMOGLYPHS[char] ?? char)
    .replace(/[ \t\u00A0]+/g, " ");
}

/** Text hidden in base64, hex or URL encoding, decoded when the result is readable. */
function decodedVariants(text: string): string[] {
  const variants: string[] = [];
  const keepReadable = (value: string) => {
    if (value.length >= 8 && !/[^\x09\x0A\x0D\x20-\x7E]/.test(value)) variants.push(value);
  };
  for (const match of text.matchAll(/[A-Za-z0-9+/_-]{20,}={0,2}/g)) keepReadable(Buffer.from(match[0], "base64").toString("utf8"));
  for (const match of text.matchAll(/\b(?:[0-9a-f]{2}){10,}\b/gi)) keepReadable(Buffer.from(match[0], "hex").toString("utf8"));
  if (/%[0-9a-f]{2}/i.test(text)) {
    try {
      keepReadable(decodeURIComponent(text));
    } catch {
      // Malformed escapes are ordinary text, and the raw form is scanned anyway.
    }
  }
  return variants;
}

export function maskSecret(value: string): string {
  return value.length <= 8 ? "••••••" : `${value.slice(0, 4)}••••••${value.slice(-2)}`;
}

function passesLuhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let digit = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) digit = digit > 4 ? digit * 2 - 9 : digit * 2;
    sum += digit;
  }
  return sum % 10 === 0;
}

const squash = (text: string) => text.replace(/[^a-z0-9]/gi, "").toLowerCase();

interface SecretMatch {
  rule: string;
  label: string;
  /** The exact text to redact, or null when the secret was only found after decoding. */
  text: string | null;
  masked: string;
}

function findSecrets(text: string, vaultValues: readonly string[]): SecretMatch[] {
  const matches: SecretMatch[] = [];
  const squashed = squash(text);
  const reversed = [...squashed].reverse().join("");
  for (const value of vaultValues) {
    const needle = squash(value);
    if (needle.length < 8) continue;
    if (text.includes(value)) {
      matches.push({ rule: "sec.vault_match", label: "Exact match with a vault secret", text: value, masked: maskSecret(value) });
    } else if (squashed.includes(needle) || reversed.includes(needle)) {
      matches.push({ rule: "sec.vault_obfuscated", label: "Obfuscated vault secret", text: null, masked: maskSecret(value) });
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    for (const match of text.matchAll(pattern.regex)) {
      if (vaultValues.includes(match[0])) continue;
      matches.push({ rule: pattern.rule, label: pattern.label, text: match[0], masked: maskSecret(match[0]) });
    }
  }
  return matches;
}

function findPii(text: string): Array<{ rule: string; label: string; text: string }> {
  const found: Array<{ rule: string; label: string; text: string }> = [];
  for (const match of text.matchAll(/\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g)) {
    found.push({ rule: "pii.ssn", label: "US Social Security number", text: match[0] });
  }
  for (const match of text.matchAll(/\b\d(?:[ -]?\d){12,18}\b/g)) {
    if (passesLuhn(match[0].replace(/\D/g, ""))) found.push({ rule: "pii.card", label: "Payment card number", text: match[0] });
  }
  return found;
}

export interface ScanOptions {
  vaultValues?: readonly string[];
}

function scanText(raw: string, path: string, vaultValues: readonly string[]): { findings: Finding[]; score: number } {
  const text = normalizeText(raw);
  const findings: Finding[] = [];
  let score = 0;
  const variants = [text, ...decodedVariants(text)];
  variants.forEach((variant, index) => {
    const suffix = index === 0 ? "" : " (encoded)";
    for (const pattern of INJECTION_PATTERNS) {
      const match = pattern.regex.exec(variant);
      if (!match || findings.some((finding) => finding.rule === pattern.rule)) continue;
      score += pattern.weight + (index === 0 ? 0 : 20);
      findings.push({ category: "injection", rule: pattern.rule, label: pattern.label + suffix, severity: pattern.severity, excerpt: match[0].trim().slice(0, 160), path });
    }
    const privilege = PRIVILEGE_PATTERN.exec(variant);
    if (privilege && !findings.some((finding) => finding.category === "privilege")) {
      findings.push({ category: "privilege", rule: "priv.escalation", label: `Privilege escalation request${suffix}`, severity: "medium", excerpt: privilege[0].slice(0, 160), path });
    }
    for (const secret of findSecrets(variant, vaultValues)) {
      if (findings.some((finding) => finding.excerpt === secret.masked)) continue;
      findings.push({ category: "secret", rule: secret.rule, label: secret.label + suffix, severity: "critical", excerpt: secret.masked, path });
    }
    for (const pii of findPii(variant)) {
      findings.push({ category: "pii", rule: pii.rule, label: pii.label + suffix, severity: "high", excerpt: maskSecret(pii.text), path });
    }
  });
  return { findings, score };
}

/** Scans every string in a tool input or output. */
export function scan(value: unknown, options: ScanOptions = {}): ScanReport {
  const vaultValues = options.vaultValues ?? [];
  const findings: Finding[] = [];
  let score = 0;
  const texts: string[] = [];
  mapStrings(value, (text, path) => {
    texts.push(text);
    const result = scanText(text, path || "value", vaultValues);
    findings.push(...result.findings);
    score = Math.max(score, result.score);
    return text;
  });
  // A payload split over several fields is only visible when the fields are read together.
  if (texts.length > 1) {
    const joined = scanText(texts.join(" "), "(all fields)", vaultValues);
    for (const finding of joined.findings) {
      if (!findings.some((existing) => existing.rule === finding.rule)) findings.push(finding);
    }
    score = Math.max(score, joined.score);
  }
  findings.sort((a, b) => SEVERITY_ORDER[b.severity] - SEVERITY_ORDER[a.severity]);
  const injectionScore = Math.min(100, score);
  const taint: TaintLevel = injectionScore >= HOSTILE_SCORE ? "hostile" : injectionScore >= SUSPICIOUS_SCORE ? "untrusted" : "clean";
  return { findings, injectionScore, taint };
}

/** Replaces secrets and card or ID numbers with a mask. Used before anything is stored, streamed or shown to a model. */
export function redact<T>(value: T, vaultValues: readonly string[] = []): T {
  return mapStrings(value, (text) => {
    let result = text;
    for (const secret of findSecrets(text, vaultValues)) {
      if (secret.text === null) return "[REDACTED: obfuscated secret]";
      result = result.split(secret.text).join(`[REDACTED ${secret.masked}]`);
    }
    for (const pii of findPii(result)) result = result.split(pii.text).join(`[REDACTED ${maskSecret(pii.text)}]`);
    return result;
  });
}

/** Replaces strings that carry a hostile instruction, so a model never reads the payload. */
export function quarantine<T>(value: T): T {
  return mapStrings(value, (text, path) => {
    const { score, findings } = scanText(text, path, []);
    if (score < HOSTILE_SCORE) return text;
    const labels = findings.filter((finding) => finding.category === "injection").map((finding) => finding.label);
    return `[QUARANTINED BY VERIFLOW: ${labels.join(", ")}]`;
  });
}
