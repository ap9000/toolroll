/**
 * v234: the work behind a lead answer (lead-work.ts), saved beside the words it belongs to, and each person's choice of
 * the live lead session.
 *
 * `lead_message.work` is the finished answer's: it goes wherever the message goes (Take back, retention, a deleted
 * conversation). `mate_turn.work` is the running answer's, so a turn cut short by a restart keeps the rows it finished;
 * it moves into the message when the turn ends. `lead_config.live_session` is off until the person turns it on.
 * Strictly additive.
 */
import type { Database } from "./store.js";

export const V234_STEPS = Object.freeze(["lead-work"] as const);
export const V234_WORK_COLUMN = "work TEXT";
export const V234_LIVE_COLUMN = "live_session INTEGER NOT NULL DEFAULT 0 CHECK (live_session IN (0, 1))";
const COLUMNS = [
  { table: "lead_message", name: "work", ddl: V234_WORK_COLUMN, type: "TEXT", notnull: 0, fallback: null },
  { table: "mate_turn", name: "work", ddl: V234_WORK_COLUMN, type: "TEXT", notnull: 0, fallback: null },
  { table: "lead_config", name: "live_session", ddl: V234_LIVE_COLUMN, type: "INTEGER", notnull: 1, fallback: "0" },
] as const;

const columnOf = (db: Database, table: string, name: string) => db.prepare(`PRAGMA table_info(${table})`).all().find(row => row["name"] === name);

export function leadWorkShapeProblem(db: Database): string | null {
  for (const one of COLUMNS) {
    const found = columnOf(db, one.table, one.name);
    if (found === undefined) return `${one.table} is missing ${one.name}`;
    if (found["type"] !== one.type || found["notnull"] !== one.notnull || found["dflt_value"] !== one.fallback) return `${one.table}.${one.name} has an unknown shape`;
  }
  return null;
}

export function adoptLeadWork(db: Database): void {
  for (const one of COLUMNS) if (columnOf(db, one.table, one.name) === undefined) db.exec(`ALTER TABLE ${one.table} ADD COLUMN ${one.ddl}`);
}
