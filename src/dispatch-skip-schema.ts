/** v217: dispatch_skip records per-task dispatch skip reasons until claimed. */
import { tableSql } from "./acp-providers-schema.js";
import type { Database } from "./store.js";

export const V217_STEPS = Object.freeze(["dispatch-skip"] as const);

export const V217_DISPATCH_SKIP_DDL = `CREATE TABLE dispatch_skip (
  task_ref   INTEGER NOT NULL REFERENCES task_ref(id) ON DELETE CASCADE,
  reason     TEXT NOT NULL,
  detail     TEXT,
  first_seen TEXT NOT NULL,
  last_seen  TEXT NOT NULL,
  count      INTEGER NOT NULL DEFAULT 1 CHECK (count >= 1),
  PRIMARY KEY (task_ref, reason)
)`;

const canonical = (sql: string) => sql.replace(/\s+/g, " ").trim();

export function dispatchSkipShapeProblem(db: Database): string | null {
  const skip = tableSql(db, "dispatch_skip");
  if (skip === null || canonical(skip) !== canonical(V217_DISPATCH_SKIP_DDL)) return "the dispatch_skip table has an unknown shape";
  return null;
}

/** Runs in the store's migration transaction. */
export function adoptDispatchSkip(db: Database): void {
  if (dispatchSkipShapeProblem(db) === null) return;
  const skip = tableSql(db, "dispatch_skip");
  if (skip === null) db.exec(V217_DISPATCH_SKIP_DDL);
  else if (canonical(skip) !== canonical(V217_DISPATCH_SKIP_DDL)) throw Error("the dispatch_skip table has an unknown shape");
}
