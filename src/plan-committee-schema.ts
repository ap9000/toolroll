/**
 * v221: Opt-in committee planning mode (`task_plan_mode`, rm-88).
 *
 * Strictly additive and rollback-safe:
 * - records per-task planning mode (`single` | `committee`) and whether a person explicitly approved paid API models
 *   for committee drafting/synthesis (`paid_approved`, `approved_by`).
 */
import { tableSql } from "./acp-providers-schema.js";
import type { Database } from "./store.js";

export const V221_STEPS = Object.freeze(["plan-committee"] as const);

const V221_TASK_PLAN_MODE_DDL = `CREATE TABLE task_plan_mode (
  task_ref      INTEGER PRIMARY KEY REFERENCES task_ref(id) ON DELETE CASCADE,
  mode          TEXT NOT NULL DEFAULT 'single' CHECK (mode IN ('single','committee')),
  paid_approved INTEGER NOT NULL DEFAULT 0 CHECK (paid_approved IN (0, 1)),
  approved_by   TEXT,
  updated_at    TEXT NOT NULL
)`;

export const V221_ALL_ADDED_DDL = Object.freeze([V221_TASK_PLAN_MODE_DDL] as const);

const canonical = (sql: string) => sql.replace(/\s+/g, " ").trim();

export function planCommitteeShapeProblem(db: Database): string | null {
  const sql = tableSql(db, "task_plan_mode");
  if (sql === null || canonical(sql) !== canonical(V221_TASK_PLAN_MODE_DDL)) {
    return "the task_plan_mode table is missing or has an unknown shape";
  }
  return null;
}

export function adoptPlanCommittee(db: Database): void {
  const current = tableSql(db, "task_plan_mode");
  if (current === null) {
    db.exec(V221_TASK_PLAN_MODE_DDL);
    return;
  }
  if (canonical(current) !== canonical(V221_TASK_PLAN_MODE_DDL)) {
    throw new Error("the task_plan_mode table has an unknown shape");
  }
}
