/** v209: per-task CLI agent choice columns on task_ref (strictly additive). */
import type { Database } from "./store.js";

export const V209_STEPS = Object.freeze(["task-agents"] as const);

/** The columns v209 adds to task_ref, in the exact order baseline and ALTER TABLE write them. */
export const V209_TASK_AGENT_COLUMNS = Object.freeze([
  "builder_provider TEXT",
  "builder_model TEXT",
  "reviewer_provider TEXT",
  "reviewer_model TEXT",
] as const);

const V209_COLUMN_NAMES = Object.freeze(["builder_provider", "builder_model", "reviewer_provider", "reviewer_model"] as const);

function taskRefColumns(db: Database): Set<string> {
  const rows = db.prepare("PRAGMA table_info(task_ref)").all() as { name?: unknown }[];
  return new Set(rows.map(r => String(r.name)));
}

export function taskAgentsShapeProblem(db: Database): string | null {
  const cols = taskRefColumns(db);
  for (const name of V209_COLUMN_NAMES) {
    if (!cols.has(name)) return `the task_ref table is missing ${name}`;
  }
  return null;
}

/** Runs in the store's migration transaction. */
export function adoptTaskAgentsSchema(db: Database): void {
  const cols = taskRefColumns(db);
  for (let i = 0; i < V209_COLUMN_NAMES.length; i++) {
    if (!cols.has(V209_COLUMN_NAMES[i]!)) {
      db.exec(`ALTER TABLE task_ref ADD COLUMN ${V209_TASK_AGENT_COLUMNS[i]!}`);
    }
  }
}
