/**
 * v216: task_edge.until_landed, landed_cleanup.trusted (proven by remote main or recorded merge),
 * and landed_cleanup_by_task index. Strictly additive (no table rebuild).
 */
import { tableSql } from "./acp-providers-schema.js";
import { ENGINE_DIRTY_OVERFLOW_KEY, ENGINE_DIRTY_SPAN_CAP } from "./engine-triggers-schema.js";
import type { Database } from "./store.js";

export const V216_STEPS = Object.freeze(["wait-until-landed"] as const);

const V216_UNTIL_LANDED_COLUMN = "until_landed INTEGER NOT NULL DEFAULT 0 CHECK (until_landed IN (0, 1))";
const V216_TRUSTED_COLUMN = "trusted INTEGER NOT NULL DEFAULT 0 CHECK (trusted IN (0, 1))";

export const V214_TASK_EDGE_DDL = `CREATE TABLE task_edge (
  blocked TEXT NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  blocker TEXT NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  PRIMARY KEY (blocked, blocker),
  CHECK (blocked <> blocker)
)`;

/** Exact DDL SQLite stores after `ALTER TABLE task_edge ADD COLUMN until_landed ...`. */
export const V216_TASK_EDGE_DDL = `CREATE TABLE task_edge (
  blocked TEXT NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  blocker TEXT NOT NULL REFERENCES task(id) ON DELETE CASCADE, ${V216_UNTIL_LANDED_COLUMN},
  PRIMARY KEY (blocked, blocker),
  CHECK (blocked <> blocker)
)`;

export const V214_LANDED_CLEANUP_DDL = `CREATE TABLE landed_cleanup (
  id          INTEGER PRIMARY KEY,
  repo        TEXT NOT NULL,
  task_id     TEXT,
  run_id      INTEGER,
  receipt     TEXT,
  head        TEXT NOT NULL,
  how         TEXT NOT NULL CHECK (how IN ('merged', 'in-main', 'content-in-main')),
  reason      TEXT NOT NULL,
  completed   INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0, 1)),
  actor       TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  finished_at TEXT
)`;

/** Exact DDL SQLite stores after `ALTER TABLE landed_cleanup ADD COLUMN trusted ...`. */
export const V216_LANDED_CLEANUP_DDL = `CREATE TABLE landed_cleanup (
  id          INTEGER PRIMARY KEY,
  repo        TEXT NOT NULL,
  task_id     TEXT,
  run_id      INTEGER,
  receipt     TEXT,
  head        TEXT NOT NULL,
  how         TEXT NOT NULL CHECK (how IN ('merged', 'in-main', 'content-in-main')),
  reason      TEXT NOT NULL,
  completed   INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0, 1)),
  actor       TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  finished_at TEXT
, ${V216_TRUSTED_COLUMN})`;

const V216_LANDED_CLEANUP_TASK_INDEX = "landed_cleanup_by_task";
export const V216_LANDED_CLEANUP_TASK_INDEX_DDL =
  `CREATE INDEX ${V216_LANDED_CLEANUP_TASK_INDEX} ON landed_cleanup(task_id) WHERE task_id IS NOT NULL`;

const NOW_ISO = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const UNDER_CAP = `COALESCE((SELECT MAX(seq) - MIN(seq) FROM engine_dirty), 0) < ${ENGINE_DIRTY_SPAN_CAP}`;
const AT_OR_OVER_CAP = `COALESCE((SELECT MAX(seq) - MIN(seq) FROM engine_dirty), 0) >= ${ENGINE_DIRTY_SPAN_CAP}`;

function dirtyInsert(kind: "task_id" | "blocker_task", keyExpr: string, extraWhere?: string): string {
  const overCond = extraWhere === undefined ? AT_OR_OVER_CAP : `(${extraWhere}) AND ${AT_OR_OVER_CAP}`;
  const underCond = extraWhere === undefined ? UNDER_CAP : `(${extraWhere}) AND ${UNDER_CAP}`;
  return [
    `INSERT INTO housekeeping_cursor(key,value,updated_at) SELECT '${ENGINE_DIRTY_OVERFLOW_KEY}','1',${NOW_ISO} WHERE ${overCond} ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(housekeeping_cursor.value AS INTEGER)+1 AS TEXT),updated_at=excluded.updated_at;`,
    `INSERT INTO engine_dirty(kind,key_id,created_at) SELECT '${kind}',${keyExpr},${NOW_ISO} WHERE ${underCond};`,
  ].join(" ");
}

const RUN_TASK_ID = (col: "NEW.run_id" | "OLD.run_id") =>
  `(SELECT tr.external_id FROM run r JOIN task_ref tr ON tr.id = r.task_ref WHERE r.id = ${col} AND tr.backend = 'built-in')`;

/** Strictly-additive coexistence triggers invalidating native `task_dispatch_state` when `until_landed` or landing trust changes. */
export const V216_WAIT_UNTIL_LANDED_TRIGGERS: readonly string[] = [
  `CREATE TRIGGER engine_dirty_task_edge_until_landed_upd AFTER UPDATE OF until_landed ON task_edge WHEN OLD.until_landed IS NOT NEW.until_landed BEGIN ${dirtyInsert("task_id", "NEW.blocked")} END`,
  `CREATE TRIGGER engine_dirty_landed_cleanup_ins AFTER INSERT ON landed_cleanup WHEN NEW.run_id IS NOT NULL AND NEW.trusted = 1 AND ${RUN_TASK_ID("NEW.run_id")} IS NOT NULL BEGIN ${dirtyInsert("blocker_task", RUN_TASK_ID("NEW.run_id"))} END`,
  `CREATE TRIGGER engine_dirty_landed_cleanup_upd AFTER UPDATE OF trusted, run_id ON landed_cleanup WHEN OLD.trusted IS NOT NEW.trusted OR OLD.run_id IS NOT NEW.run_id BEGIN ${dirtyInsert("blocker_task", RUN_TASK_ID("NEW.run_id"), `NEW.run_id IS NOT NULL AND ${RUN_TASK_ID("NEW.run_id")} IS NOT NULL`)} ${dirtyInsert("blocker_task", RUN_TASK_ID("OLD.run_id"), `OLD.run_id IS NOT NULL AND OLD.run_id IS NOT NEW.run_id AND ${RUN_TASK_ID("OLD.run_id")} IS NOT NULL`)} END`,
  `CREATE TRIGGER engine_dirty_landed_cleanup_del AFTER DELETE ON landed_cleanup WHEN OLD.run_id IS NOT NULL AND OLD.trusted = 1 AND ${RUN_TASK_ID("OLD.run_id")} IS NOT NULL BEGIN ${dirtyInsert("blocker_task", RUN_TASK_ID("OLD.run_id"))} END`,
];

const canonical = (sql: string) => sql.replace(/\s+/g, " ").trim();
const canonicalTrigger = (sql: string) =>
  sql.replace(/IF NOT EXISTS\s+/gi, "").replace(/\s+/g, " ").replace(/\s*([(),;])\s*/g, "$1").replace(/;$/, "").trim();

const EXPECTED_V216_TRIGGERS: readonly [string, string, string][] = V216_WAIT_UNTIL_LANDED_TRIGGERS.map(ddl => [
  /CREATE TRIGGER\s+([a-z0-9_]+)/i.exec(ddl)![1]!,
  canonicalTrigger(ddl),
  ddl,
]);

function indexSql(db: Database, name: string): string | null {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(name);
  return row === undefined || row["sql"] === null ? null : String(row["sql"]);
}

export function waitUntilLandedShapeProblem(db: Database): string | null {
  const edge = tableSql(db, "task_edge");
  if (edge === null || canonical(edge) !== canonical(V216_TASK_EDGE_DDL)) return "the task_edge table has an unknown shape";
  const landed = tableSql(db, "landed_cleanup");
  if (landed === null || canonical(landed) !== canonical(V216_LANDED_CLEANUP_DDL)) return "the landed_cleanup table has an unknown shape";
  const idx = indexSql(db, V216_LANDED_CLEANUP_TASK_INDEX);
  if (idx === null || canonical(idx) !== canonical(V216_LANDED_CLEANUP_TASK_INDEX_DDL)) return `the ${V216_LANDED_CLEANUP_TASK_INDEX} index has an unknown shape`;
  for (const [name, expected] of EXPECTED_V216_TRIGGERS) {
    const found = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(name);
    if (found === undefined || found["sql"] === null) return `the ${name} trigger is missing`;
    if (canonicalTrigger(String(found["sql"])) !== expected) return `the ${name} trigger has an unknown shape`;
  }
  return null;
}

/** Runs in the store's migration transaction. Strictly additive and idempotent on resume. */
export function adoptWaitUntilLanded(db: Database): void {
  if (waitUntilLandedShapeProblem(db) === null) return;
  const edge = tableSql(db, "task_edge");
  if (edge === null) throw Error("the task_edge table is missing");
  if (canonical(edge) !== canonical(V216_TASK_EDGE_DDL)) {
    if (canonical(edge) !== canonical(V214_TASK_EDGE_DDL)) throw Error("the task_edge table has an unknown shape");
    db.exec(`ALTER TABLE task_edge ADD COLUMN ${V216_UNTIL_LANDED_COLUMN}`);
  }
  const landed = tableSql(db, "landed_cleanup");
  if (landed === null) throw Error("the landed_cleanup table is missing");
  if (canonical(landed) !== canonical(V216_LANDED_CLEANUP_DDL)) {
    if (canonical(landed) !== canonical(V214_LANDED_CLEANUP_DDL)) throw Error("the landed_cleanup table has an unknown shape");
    db.exec(`ALTER TABLE landed_cleanup ADD COLUMN ${V216_TRUSTED_COLUMN}`);
    db.exec("UPDATE landed_cleanup SET trusted = 1 WHERE completed = 1 OR how = 'merged'");
  }
  const idx = indexSql(db, V216_LANDED_CLEANUP_TASK_INDEX);
  if (idx === null) db.exec(V216_LANDED_CLEANUP_TASK_INDEX_DDL);
  else if (canonical(idx) !== canonical(V216_LANDED_CLEANUP_TASK_INDEX_DDL)) throw Error(`the ${V216_LANDED_CLEANUP_TASK_INDEX} index has an unknown shape`);
  for (const [name, expected, ddl] of EXPECTED_V216_TRIGGERS) {
    const found = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(name);
    if (found === undefined || canonicalTrigger(String(found["sql"] ?? "")) !== expected) {
      db.exec(`DROP TRIGGER IF EXISTS "${name}"`);
      db.exec(ddl);
    }
  }
}
