import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import path from "node:path";

export type Db = Database.Database;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  settings TEXT NOT NULL,
  head_seq INTEGER NOT NULL DEFAULT 0,
  head_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workflows (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  task TEXT NOT NULL,
  scenario_id TEXT,
  engine TEXT NOT NULL,
  status TEXT NOT NULL,
  rationale TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_workflows_ws ON workflows(workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  delegation_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  agent TEXT NOT NULL,
  objective TEXT NOT NULL,
  depends_on TEXT NOT NULL,
  status TEXT NOT NULL,
  result TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_runs_wf ON agent_runs(workflow_id, position);

CREATE TABLE IF NOT EXISTS actions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  tool TEXT NOT NULL,
  args TEXT NOT NULL,
  verdict TEXT NOT NULL,
  status TEXT NOT NULL,
  facts TEXT NOT NULL,
  decision TEXT NOT NULL,
  scan TEXT NOT NULL,
  simulation TEXT NOT NULL,
  risk TEXT NOT NULL,
  action_hash TEXT NOT NULL,
  overhead_us INTEGER NOT NULL,
  prevented_cents INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_actions_wf ON actions(workflow_id, created_at);
CREATE INDEX IF NOT EXISTS idx_actions_rate ON actions(workspace_id, agent, created_at);

CREATE TABLE IF NOT EXISTS trace_spans (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  action_id TEXT,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  agent TEXT,
  tool TEXT,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  duration_ms REAL,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  attributes TEXT NOT NULL,
  hash TEXT
);
CREATE INDEX IF NOT EXISTS idx_spans_wf ON trace_spans(workflow_id, seq);

CREATE TABLE IF NOT EXISTS policy_rules (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  position INTEGER NOT NULL,
  enabled INTEGER NOT NULL,
  definition TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  action_id TEXT NOT NULL,
  span_id TEXT NOT NULL,
  status TEXT NOT NULL,
  drift INTEGER NOT NULL DEFAULT 0,
  fingerprint TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  modified_args TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_approvals_ws ON approvals(workspace_id, status);

CREATE TABLE IF NOT EXISTS audit_chain (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  workflow_id TEXT,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL,
  signature TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, seq)
);

CREATE TABLE IF NOT EXISTS sandbox_resources (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, kind, id)
);

CREATE TABLE IF NOT EXISTS llm_usage (
  day TEXT PRIMARY KEY,
  tokens INTEGER NOT NULL
);
`;

export function openDatabase(file: string): Db {
  if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  db.exec(SCHEMA);
  return db;
}
