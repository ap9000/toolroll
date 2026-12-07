/** v203: run.crash_recoveries column for capping detached run-host crash recoveries per run. */
import type { Database } from "./store.js";

export const V203_STEPS = Object.freeze(["run-crash-recoveries"] as const);

/** The column v203 adds to run, exactly as the baseline and the migration write it. */
export const V203_CRASH_RECOVERIES_COLUMN = "crash_recoveries INTEGER NOT NULL DEFAULT 0 CHECK (crash_recoveries >= 0)";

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
  db.exec(`ALTER TABLE run ADD COLUMN ${V203_CRASH_RECOVERIES_COLUMN}`);
}
