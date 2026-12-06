/** v200: run.crash_recoveries column for capping detached run-host crash recoveries per run. */
import type { Database } from "./store.js";

export const V200_STEPS = Object.freeze(["run-crash-recoveries"] as const);

function hasRunColumn(db: Database, name: string): boolean {
  const rows = db.prepare("PRAGMA table_info(run)").all() as { name?: unknown }[];
  return rows.some(r => String(r.name) === name);
}

export function runHostShapeProblem(db: Database): string | null {
  if (!hasRunColumn(db, "crash_recoveries")) return "the run table is missing crash_recoveries";
  return null;
}

/** Runs in the store's migration transaction. */
export function adoptRunHostSchema(db: Database): void {
  if (runHostShapeProblem(db) === null) return;
  db.exec("ALTER TABLE run ADD COLUMN crash_recoveries INTEGER NOT NULL DEFAULT 0 CHECK (crash_recoveries >= 0)");
}
