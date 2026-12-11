/** v217: dispatch_skip records per-task dispatch skip episodes and closed history. */
import { tableSql } from "./acp-providers-schema.js";
import type { Database } from "./store.js";

export const V217_STEPS = Object.freeze(["dispatch-skip"] as const);

const V217_DISPATCH_SKIP_DDL = `CREATE TABLE dispatch_skip (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  task_ref   INTEGER NOT NULL REFERENCES task_ref(id) ON DELETE CASCADE,
  reason     TEXT NOT NULL,
  detail     TEXT,
  first_seen TEXT NOT NULL,
  last_seen  TEXT NOT NULL,
  ended_at   TEXT,
  count      INTEGER NOT NULL DEFAULT 1 CHECK (count >= 1)
)`;

const V217_DISPATCH_SKIP_OPEN_INDEX = "dispatch_skip_open";
const V217_DISPATCH_SKIP_OPEN_INDEX_DDL =
  `CREATE UNIQUE INDEX ${V217_DISPATCH_SKIP_OPEN_INDEX} ON dispatch_skip (task_ref, reason) WHERE ended_at IS NULL`;

const V217_DISPATCH_SKIP_TASK_INDEX = "dispatch_skip_by_task";
const V217_DISPATCH_SKIP_TASK_INDEX_DDL =
  `CREATE INDEX ${V217_DISPATCH_SKIP_TASK_INDEX} ON dispatch_skip (task_ref, first_seen, id)`;

export const V217_ALL_ADDED_DDL = Object.freeze([
  V217_DISPATCH_SKIP_DDL,
  V217_DISPATCH_SKIP_OPEN_INDEX_DDL,
  V217_DISPATCH_SKIP_TASK_INDEX_DDL,
] as const);

const V217_INDEXES = [
  [V217_DISPATCH_SKIP_OPEN_INDEX, V217_DISPATCH_SKIP_OPEN_INDEX_DDL],
  [V217_DISPATCH_SKIP_TASK_INDEX, V217_DISPATCH_SKIP_TASK_INDEX_DDL],
] as const;

const canonical = (sql: string) => sql.replace(/\s+/g, " ").trim();

function indexSql(db: Database, name: string): string | null {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(name);
  return row === undefined || row["sql"] === null ? null : String(row["sql"]);
}

export function dispatchSkipShapeProblem(db: Database): string | null {
  const skip = tableSql(db, "dispatch_skip");
  if (skip === null || canonical(skip) !== canonical(V217_DISPATCH_SKIP_DDL)) return "the dispatch_skip table has an unknown shape";
  for (const [name, ddl] of V217_INDEXES) {
    const idx = indexSql(db, name);
    if (idx === null || canonical(idx) !== canonical(ddl)) return `the ${name} index has an unknown shape`;
  }
  return null;
}

/** Runs in the store's migration transaction. */
export function adoptDispatchSkip(db: Database): void {
  if (dispatchSkipShapeProblem(db) === null) return;
  const skip = tableSql(db, "dispatch_skip");
  if (skip === null) db.exec(V217_DISPATCH_SKIP_DDL);
  else if (canonical(skip) !== canonical(V217_DISPATCH_SKIP_DDL)) throw Error("the dispatch_skip table has an unknown shape");
  for (const [name, ddl] of V217_INDEXES) {
    const idx = indexSql(db, name);
    if (idx === null) db.exec(ddl);
    else if (canonical(idx) !== canonical(ddl)) throw Error(`the ${name} index has an unknown shape`);
  }
}
