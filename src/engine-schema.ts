/**
 * v205 (Slice 0): Rust engine base schema & first conditional cleanup.
 *
 * Adds the four engine-owned tables (no cascading FKs from TS-owned tables; sole writer is toolroll-engine):
 *   - task_dispatch_state (+ covering partial indexes task_dispatch_ready_slot_idx,
 *     task_dispatch_ready_provider_idx, task_dispatch_next_eval_idx)
 *   - engine_dirty (bounded coexistence invalidation queue; triggers install in v206)
 *   - engine_event (bounded replayable SSE change feed)
 *   - housekeeping_cursor (resumable cursor table)
 *
 * Conditionally removes verified dead objects (safe on both clean v203 baselines and upgraded older live DBs):
 *   - orphan tables: check_progress, eval_baseline_pin, eval_debt, execution_slot (+ execution_slot_live)
 *   - duplicate index: decision_attention (duplicate of UNIQUE INDEX one_open_decision_per_run)
 *   - dead columns: run.{contestant, attended_authorization}, runner.capacity_mode,
 *     spend_defaults.{race_per_agent_microusd, race_total_microusd, race_agents}
 *
 * Preserves deploy_in_flight (actively written by deploy-browser/deploy-candidate), agent_board_open (used by
 * agents-board.ts), and v192's phone-via CHECKs/triggers/unique index on decision and run_stop.
 */
import type { Database } from "./store.js";

export const V205_STEPS = Object.freeze(["engine-base"] as const);

const V205_TASK_DISPATCH_STATE_DDL = `CREATE TABLE task_dispatch_state (
  task_ref        INTEGER PRIMARY KEY,
  task_id         TEXT NOT NULL UNIQUE,
  repo            TEXT,
  runner_slot     TEXT NOT NULL DEFAULT '',
  priority        INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL,
  state           TEXT NOT NULL CHECK (state IN ('ready', 'blocked', 'running', 'terminal')),
  dispatch_role   TEXT CHECK (dispatch_role IN ('builder', 'planner', 'scout')),
  blocker_code    TEXT,
  next_eval_at    TEXT,
  provider_key    TEXT NOT NULL DEFAULT '',
  auth_key        TEXT NOT NULL DEFAULT '',
  updated_at      TEXT NOT NULL
)`;

const V205_TASK_DISPATCH_INDEXES_DDL = [
  "CREATE INDEX task_dispatch_ready_slot_idx ON task_dispatch_state (repo, runner_slot, priority DESC, created_at ASC, task_ref ASC) WHERE state = 'ready'",
  "CREATE INDEX task_dispatch_ready_provider_idx ON task_dispatch_state (repo, runner_slot, provider_key, auth_key, priority DESC, created_at ASC, task_ref ASC) WHERE state = 'ready'",
  "CREATE INDEX task_dispatch_next_eval_idx ON task_dispatch_state (next_eval_at) WHERE next_eval_at IS NOT NULL",
] as const;

const V205_ENGINE_DIRTY_DDL = `CREATE TABLE engine_dirty (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT NOT NULL CHECK (kind IN ('task', 'task_id', 'blocker_task', 'gate')),
  key_id     TEXT NOT NULL,
  created_at TEXT NOT NULL
)`;

const V205_ENGINE_EVENT_DDL = `CREATE TABLE engine_event (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind         TEXT NOT NULL,
  repo         TEXT,
  task_ref     INTEGER,
  run_id       INTEGER,
  payload_json TEXT NOT NULL,
  created_at   TEXT NOT NULL
)`;

const V205_HOUSEKEEPING_CURSOR_DDL = `CREATE TABLE housekeeping_cursor (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`;

export const V205_ALL_ADDED_DDL = [
  V205_TASK_DISPATCH_STATE_DDL,
  ...V205_TASK_DISPATCH_INDEXES_DDL,
  V205_ENGINE_DIRTY_DDL,
  V205_ENGINE_EVENT_DDL,
  V205_HOUSEKEEPING_CURSOR_DDL,
] as const;

const DEAD_TABLES = ["check_progress", "eval_baseline_pin", "eval_debt", "execution_slot"] as const;
const DEAD_INDEXES = ["execution_slot_live", "decision_attention"] as const;
const DEAD_COLUMNS: readonly (readonly [table: string, column: string])[] = [
  ["run", "contestant"],
  ["run", "attended_authorization"],
  ["runner", "capacity_mode"],
  ["spend_defaults", "race_per_agent_microusd"],
  ["spend_defaults", "race_total_microusd"],
  ["spend_defaults", "race_agents"],
];

function tableExists(db: Database, name: string): boolean {
  return db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

function indexExists(db: Database, name: string): boolean {
  return db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'index' AND name = ?").get(name) !== undefined;
}

function hasColumn(db: Database, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info("${table}")`).all() as { name?: unknown }[];
  return rows.some(row => String(row.name) === column);
}

function columnNames(db: Database, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info("${table}")`).all() as { name?: unknown }[];
  return rows.map(row => String(row.name));
}

const EXPECTED_TABLES: Readonly<Record<string, readonly string[]>> = {
  task_dispatch_state: [
    "task_ref", "task_id", "repo", "runner_slot", "priority", "created_at",
    "state", "dispatch_role", "blocker_code", "next_eval_at", "provider_key", "auth_key", "updated_at",
  ],
  engine_dirty: ["seq", "kind", "key_id", "created_at"],
  engine_event: ["seq", "kind", "repo", "task_ref", "run_id", "payload_json", "created_at"],
  housekeeping_cursor: ["key", "value", "updated_at"],
};

const EXPECTED_INDEXES = [
  "task_dispatch_ready_slot_idx",
  "task_dispatch_ready_provider_idx",
  "task_dispatch_next_eval_idx",
] as const;

const VIA_V192 = "IN ('cli','web','telegram','slack','discord','teams','phone')";

/** Whether the database carries v205's exact engine-base shape and cleanups (null = valid). */
export function engineBaseShapeProblem(db: Database): string | null {
  for (const [table, expected] of Object.entries(EXPECTED_TABLES)) {
    if (!tableExists(db, table)) return `the ${table} table is missing`;
    const actual = columnNames(db, table);
    if (actual.length !== expected.length || actual.some((col, idx) => col !== expected[idx])) {
      return `the ${table} table has an unknown shape`;
    }
  }
  const dispatchSql = String(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'task_dispatch_state'").get()?.["sql"] ?? "");
  if (/ON\s+DELETE\s+CASCADE/i.test(dispatchSql) || /REFERENCES\s+task_ref/i.test(dispatchSql)) {
    return "task_dispatch_state must not carry a cascading foreign key from task_ref";
  }
  for (const idx of EXPECTED_INDEXES) {
    if (!indexExists(db, idx)) return `the ${idx} index is missing`;
  }
  for (const table of DEAD_TABLES) {
    if (tableExists(db, table)) return `retired table ${table} is still present`;
  }
  for (const idx of DEAD_INDEXES) {
    if (indexExists(db, idx)) return `retired index ${idx} is still present`;
  }
  for (const [table, column] of DEAD_COLUMNS) {
    if (hasColumn(db, table, column)) return `retired column ${table}.${column} is still present`;
  }
  // Confirm v192's widened phone-via CHECKs and surviving decision/run_stop invariants remain intact.
  const decisionSql = String(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'decision'").get()?.["sql"] ?? "");
  if (decisionSql.split(VIA_V192).length - 1 !== 1) return "the decision table's phone via check is missing";
  const stopSql = String(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'run_stop'").get()?.["sql"] ?? "");
  if (stopSql.split(VIA_V192).length - 1 !== 2) return "the run_stop table's phone via check is missing";
  for (const keep of ["work_open_decision", "one_open_decision_per_run", "run_stop_by_task"]) {
    if (!indexExists(db, keep)) return `the ${keep} index is missing`;
  }
  return null;
}

/** Runs inside openStore's IMMEDIATE migration transaction. Completely conditional and idempotent. */
export function adoptEngineBaseSchema(db: Database): void {
  if (engineBaseShapeProblem(db) === null) return;
  if (!tableExists(db, "task_dispatch_state")) db.exec(V205_TASK_DISPATCH_STATE_DDL);
  for (const ddl of V205_TASK_DISPATCH_INDEXES_DDL) {
    const name = /CREATE INDEX\s+([a-z0-9_]+)/i.exec(ddl)?.[1];
    if (name !== undefined && !indexExists(db, name)) db.exec(ddl);
  }
  if (!tableExists(db, "engine_dirty")) db.exec(V205_ENGINE_DIRTY_DDL);
  if (!tableExists(db, "engine_event")) db.exec(V205_ENGINE_EVENT_DDL);
  if (!tableExists(db, "housekeeping_cursor")) db.exec(V205_HOUSEKEEPING_CURSOR_DDL);

  for (const idx of DEAD_INDEXES) {
    if (indexExists(db, idx)) db.exec(`DROP INDEX "${idx}"`);
  }
  for (const table of DEAD_TABLES) {
    if (tableExists(db, table)) db.exec(`DROP TABLE "${table}"`);
  }
  for (const [table, column] of DEAD_COLUMNS) {
    if (hasColumn(db, table, column)) {
      db.exec(`ALTER TABLE "${table}" DROP COLUMN "${column}"`);
    }
  }
}
