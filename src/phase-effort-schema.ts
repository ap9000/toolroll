/** v236. An absent effort keeps the existing phase and size defaults. */
import type { Database } from "./store.js";

export const V236_STEPS = Object.freeze(["phase-effort"] as const);
export const V236_EFFORT_COLUMN = "effort TEXT CHECK (effort IS NULL OR effort IN ('low','medium','high','xhigh','max','ultra'))";
const tables = ["phase_config", "phase_tier_config"] as const;
const effortColumn = (db: Database, table: string) => db.prepare(`PRAGMA table_info(${table})`).all().find(row => row["name"] === "effort");

export function phaseEffortShapeProblem(db: Database): string | null {
  for (const table of tables) {
    const column = effortColumn(db, table);
    const ddl = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)?.["sql"];
    if (!column || column["type"] !== "TEXT" || column["notnull"] !== 0 || column["dflt_value"] !== null ||
        typeof ddl !== "string" || !ddl.includes(V236_EFFORT_COLUMN)) return `${table}.effort is missing or has an unknown shape`;
  }
  return null;
}

export function adoptPhaseEffort(db: Database): void {
  for (const table of tables) if (!effortColumn(db, table)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${V236_EFFORT_COLUMN}`);
}
