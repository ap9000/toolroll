import type { Database } from "./store.js";

export const V237_STEPS = ["turbo"] as const;
export const V237_DDL = [
  `CREATE TABLE turbo_project (
  repo TEXT PRIMARY KEY NOT NULL, state TEXT NOT NULL CHECK(state IN ('on','off')), scopes TEXT NOT NULL,
  paused_by TEXT, paused_at TEXT, version INTEGER NOT NULL, updated_by TEXT NOT NULL, updated_at TEXT NOT NULL
)`,
  `CREATE TABLE turbo_step (
  id INTEGER PRIMARY KEY AUTOINCREMENT, repo TEXT NOT NULL, thread_id TEXT NOT NULL, turn_id TEXT NOT NULL,
  tool_use_id TEXT NOT NULL, input_digest TEXT NOT NULL, scope TEXT, verdict TEXT NOT NULL CHECK(verdict IN ('auto','ask')),
  reason TEXT, summary TEXT NOT NULL, detail TEXT NOT NULL CHECK(length(detail)<=4000), hidden INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('auto','pending','allowed','denied','expired','withdrawn')),
  decided_by TEXT, decided_at TEXT, created_at TEXT NOT NULL, UNIQUE(turn_id,tool_use_id)
)`,
  "CREATE INDEX turbo_turn ON turbo_step(turn_id,state)",
  "CREATE INDEX turbo_repo ON turbo_step(repo,id)",
  "CREATE INDEX turbo_thread ON turbo_step(thread_id,id)",
  "CREATE INDEX turbo_pending ON turbo_step(thread_id,id) WHERE state='pending'",
  "CREATE INDEX turbo_auto ON turbo_step(thread_id,id) WHERE state='auto'",
  "CREATE INDEX turbo_retention ON turbo_step(created_at) WHERE state<>'pending'",
  `CREATE TRIGGER turbo_final BEFORE UPDATE ON turbo_step WHEN OLD.state <> 'pending'
BEGIN SELECT RAISE(ABORT,'This step is already settled'); END`,
];

function saved(db: Database, ddl: string) {
  return db.prepare("SELECT sql FROM sqlite_master WHERE name=?").get(ddl.split(" ")[2]!);
}
export function adoptTurbo(db: Database) {
  for (const ddl of V237_DDL) if (!saved(db, ddl)) db.exec(ddl);
}
export function turboShapeProblem(db: Database) {
  for (const ddl of V237_DDL) if (saved(db, ddl)?.["sql"] !== ddl) return `${ddl.split(" ")[2]} is missing or has an unknown shape`;
  return null;
}
