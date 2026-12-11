/**
 * v216: task_edge.until_landed, landed_cleanup.trusted (proven by remote main or recorded merge),
 * and landed_cleanup_by_task index. Strictly additive (no table rebuild).
 */
import { tableSql } from "./acp-providers-schema.js";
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

const canonical = (sql: string) => sql.replace(/\s+/g, " ").trim();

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
}
