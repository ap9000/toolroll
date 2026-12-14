import type { Database } from "./store.js";

export const V228_STEPS = Object.freeze(["list-preference"] as const);

// Personal display state only. No titles, project paths, or authority over the underlying object.
export const V228_LIST_DDL = `CREATE TABLE list_preference (
  account TEXT NOT NULL,
  item TEXT NOT NULL CHECK (length(item) = 64),
  state TEXT NOT NULL CHECK (state IN ('pinned','archived','deleted')),
  PRIMARY KEY (account, item)
)`;

export function listPreferenceShapeProblem(db: Database): string | null {
  return db.prepare("SELECT sql FROM sqlite_master WHERE name='list_preference'").get()?.["sql"] === V228_LIST_DDL
    ? null : "list_preference is missing or has an unknown shape";
}

export function adoptListPreference(db: Database): void {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='list_preference'").get()) db.exec(V228_LIST_DDL);
}
