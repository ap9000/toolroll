import { catalogOf, occurrences, rebuildPreserving, tableSql } from "../acp-providers-schema.js";
import type { Database } from "../store.js";

export const V225_STEPS = ["computer-use"] as const;
const oldSources = "source IN ('work','request','access','sign-in','policy','api','mcp')";
const sources = "source IN ('work','request','access','sign-in','policy','api','mcp','computer')";
export const V225_WIDENED = [["action_ledger", oldSources, sources]] as const;

export const V225_TABLES = {
  computer_use_app: `CREATE TABLE computer_use_app (
  bundle_id TEXT PRIMARY KEY NOT NULL, added_by TEXT NOT NULL, added_at TEXT NOT NULL
)`,
  computer_use_project: `CREATE TABLE computer_use_project (
  repo TEXT PRIMARY KEY NOT NULL, enabled_by TEXT NOT NULL, enabled_at TEXT NOT NULL
)`,
  computer_use_peer: `CREATE TABLE computer_use_peer (
  id TEXT PRIMARY KEY NOT NULL, public_key TEXT NOT NULL UNIQUE, team_id TEXT NOT NULL,
  bundle_id TEXT NOT NULL, code_directory_hash TEXT NOT NULL, registered_by TEXT NOT NULL,
  registered_at TEXT NOT NULL, uid INTEGER NOT NULL, session_id TEXT NOT NULL
)`,
  computer_use_term: `CREATE TABLE computer_use_term (
  task TEXT NOT NULL, approved_digest TEXT NOT NULL, terms_json TEXT NOT NULL,
  PRIMARY KEY(task, approved_digest)
)`,
  computer_use_launch: `CREATE TABLE computer_use_launch (
  launch_id TEXT PRIMARY KEY NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('build','chat')),
  run_id INTEGER UNIQUE, task TEXT, approved_digest TEXT, turn_id TEXT UNIQUE, thread_id TEXT,
  person TEXT NOT NULL, repo TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
  peer_id TEXT NOT NULL, uid INTEGER NOT NULL, session_id TEXT NOT NULL, terms_json TEXT NOT NULL,
  credential_hash TEXT NOT NULL UNIQUE CHECK(length(credential_hash)=64),
  expires_at INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('active','revoked','expired','completed')),
  CHECK((kind='build' AND run_id IS NOT NULL AND task IS NOT NULL AND approved_digest IS NOT NULL
    AND turn_id IS NULL AND thread_id IS NULL) OR
    (kind='chat' AND turn_id IS NOT NULL AND thread_id IS NOT NULL
    AND run_id IS NULL AND task IS NULL AND approved_digest IS NULL))
)`,
  computer_use_grant: `CREATE TABLE computer_use_grant (
  grant_id TEXT PRIMARY KEY NOT NULL, launch_id TEXT NOT NULL REFERENCES computer_use_launch(launch_id),
  kind TEXT NOT NULL CHECK(kind IN ('view','control')), uid INTEGER NOT NULL, session_id TEXT NOT NULL,
  bundle_id TEXT NOT NULL, code_requirement TEXT NOT NULL, window_id INTEGER NOT NULL CHECK(window_id>0),
  window_title_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, answered_by TEXT NOT NULL,
  answered_via TEXT NOT NULL CHECK(answered_via IN ('mac','web','phone')), decision_id TEXT UNIQUE NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('active','paused','revoked','expired','completed')), reason TEXT
)`,
};
export const V225_INDEXES = {
  computer_use_active: "CREATE INDEX computer_use_active ON computer_use_launch(state) WHERE state='active'",
  computer_use_window: "CREATE UNIQUE INDEX computer_use_window ON computer_use_grant(launch_id,kind) WHERE state IN ('active','paused')",
};

const columns = [["console_instance", "cu_socket"], ["task_scope", "computer_use_json"]] as const;
const objects = { ...V225_TABLES, ...V225_INDEXES };
export function computerUseShapeProblem(db: Database): string | null {
  for (const [name, sql] of Object.entries(objects)) {
    if (db.prepare("SELECT sql FROM sqlite_master WHERE name=?").get(name)?.["sql"] !== sql) return name + " is missing or has an unknown shape";
  }
  for (const [table, field] of columns) {
    if (!db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name=? AND type='TEXT' AND dflt_value IS NULL AND [notnull]=0").get(table, field)) return table + " lacks " + field;
  }
  return occurrences(tableSql(db, "action_ledger") ?? "", sources) === 1 ? null : "unknown action ledger sources";
}

export function adoptComputerUse(db: Database): void {
  const sql = tableSql(db, "action_ledger") ?? "";
  if (occurrences(sql, oldSources) === 1 && !sql.includes(sources)) {
    rebuildPreserving(db, [{ table: "action_ledger", sql: sql.replace(oldSources, sources), before: catalogOf(db, "action_ledger") }], 225);
  } else if (occurrences(sql, sources) !== 1 || sql.includes(oldSources)) throw new Error("Unknown action ledger sources");
  for (const [table, field] of columns) {
    if (!db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name=?").get(table, field)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${field} TEXT`);
  }
  for (const [name, ddl] of Object.entries(objects)) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(name)) db.exec(ddl);
  }
}
