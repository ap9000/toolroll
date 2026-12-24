import type { Database } from "./store.js";

export const V238_STEPS = ["lead-pages"] as const;
export const V238_DDL = [
  `CREATE TABLE lead_turn_page_ref (
  id INTEGER PRIMARY KEY AUTOINCREMENT, turn INTEGER NOT NULL REFERENCES mate_turn(id) ON DELETE CASCADE,
  thread INTEGER NOT NULL, repo TEXT NOT NULL, project TEXT NOT NULL, slug TEXT NOT NULL,
  action TEXT NOT NULL, actor TEXT NOT NULL, at TEXT NOT NULL, digest TEXT NOT NULL,
  options INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1, UNIQUE(turn,project,slug)
)`,
  "CREATE INDEX lead_page_latest ON lead_turn_page_ref(thread,project,slug,turn)",
];

function saved(db: Database, ddl: string) {
  return db.prepare("SELECT sql FROM sqlite_master WHERE name=?").get(ddl.split(" ")[2]!);
}
export function adoptLeadPages(db: Database) {
  for (const ddl of V238_DDL) if (!saved(db, ddl)) db.exec(ddl);
}
export function leadPagesShapeProblem(db: Database) {
  for (const ddl of V238_DDL) if (saved(db, ddl)?.["sql"] !== ddl) return `${ddl.split(" ")[2]} is missing or has an unknown shape`;
  return null;
}
