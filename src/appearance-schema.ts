import type { Database } from "./store.js";

export const V224_STEPS = Object.freeze(["appearance"] as const);

// Kept separate from the Advanced switch so choosing a palette cannot change its upgrade/demo default.
export const V224_APPEARANCE_DDL = `CREATE TABLE appearance_preference (
  account TEXT PRIMARY KEY NOT NULL,
  theme TEXT NOT NULL,
  scheme TEXT NOT NULL CHECK (scheme IN ('auto','light','dark')),
  interface TEXT NOT NULL CHECK (interface IN ('glass','classic')),
  accent TEXT NOT NULL CHECK (accent IN ('auto','system','theme','ink'))
)`;

export function appearanceShapeProblem(db: Database): string | null {
  return db.prepare("SELECT sql FROM sqlite_master WHERE name='appearance_preference'").get()?.["sql"] === V224_APPEARANCE_DDL
    ? null : "appearance_preference is missing or has an unknown shape";
}

export function adoptAppearance(db: Database): void {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='appearance_preference'").get()) db.exec(V224_APPEARANCE_DDL);
}
