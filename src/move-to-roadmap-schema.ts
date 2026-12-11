/**
 * v220: widen roadmap_item_task.relation CHECK to include 'moved-from', and add nullable
 * task_archive.roadmap_item_id so a task moved to Roadmap stays out of active lists and Archive
 * while recording which Roadmap item tracks it (v218 and v219 are claimed by other open branches).
 */
import { catalogOf, occurrences, rebuildPreserving, tableSql } from "./acp-providers-schema.js";
import type { Database } from "./store.js";

export const V220_STEPS = Object.freeze(["move-to-roadmap"] as const);

export const V213_ROADMAP_ITEM_TASK_RELATION_CHECK =
  "relation IN ('promoted','follow-up','related')";
export const V220_ROADMAP_ITEM_TASK_RELATION_CHECK =
  "relation IN ('promoted','follow-up','related','moved-from')";

const V220_TASK_ARCHIVE_ROADMAP_COLUMN =
  "roadmap_item_id INTEGER REFERENCES roadmap_item(id)";

export const V217_TASK_ARCHIVE_DDL = `CREATE TABLE task_archive (
  task_ref INTEGER PRIMARY KEY REFERENCES task_ref(id),
  by       TEXT NOT NULL,
  by_kind  TEXT NOT NULL CHECK (by_kind IN ('person','tidy')),
  rule     TEXT,
  reason   TEXT NOT NULL,
  at       TEXT NOT NULL
)`;

/** Exact DDL SQLite stores after `ALTER TABLE task_archive ADD COLUMN roadmap_item_id ...`. */
export const V220_TASK_ARCHIVE_DDL = `CREATE TABLE task_archive (
  task_ref INTEGER PRIMARY KEY REFERENCES task_ref(id),
  by       TEXT NOT NULL,
  by_kind  TEXT NOT NULL CHECK (by_kind IN ('person','tidy')),
  rule     TEXT,
  reason   TEXT NOT NULL,
  at       TEXT NOT NULL
, ${V220_TASK_ARCHIVE_ROADMAP_COLUMN})`;

export const V220_WIDENED: readonly (readonly [table: string, before: string, after: string])[] = Object.freeze([
  ["roadmap_item_task", V213_ROADMAP_ITEM_TASK_RELATION_CHECK, V220_ROADMAP_ITEM_TASK_RELATION_CHECK],
] as const);

const canonical = (sql: string) => sql.replace(/\s+/g, " ").trim();

/** v220's shape check: roadmap_item_task admits 'moved-from' and task_archive holds roadmap_item_id. */
export function moveToRoadmapShapeProblem(db: Database): string | null {
  const linkSql = tableSql(db, "roadmap_item_task");
  if (linkSql === null) return "the roadmap_item_task table is missing";
  if (occurrences(linkSql, V220_ROADMAP_ITEM_TASK_RELATION_CHECK) !== 1 || occurrences(linkSql, V213_ROADMAP_ITEM_TASK_RELATION_CHECK) !== 0) {
    return "the roadmap_item_task table has an unknown shape (it can't record moved-from links)";
  }
  const archiveSql = tableSql(db, "task_archive");
  if (archiveSql === null || canonical(archiveSql) !== canonical(V220_TASK_ARCHIVE_DDL)) {
    return "the task_archive table has an unknown shape";
  }
  return null;
}

/** Runs in the store's migration transaction, with foreign keys disabled. Idempotent on already-migrated tables. */
export function adoptMoveToRoadmap(db: Database): void {
  if (moveToRoadmapShapeProblem(db) === null) return;
  const linkSql = tableSql(db, "roadmap_item_task");
  if (linkSql === null) throw new Error("the roadmap_item_task table is missing");
  if (!(occurrences(linkSql, V220_ROADMAP_ITEM_TASK_RELATION_CHECK) === 1 && occurrences(linkSql, V213_ROADMAP_ITEM_TASK_RELATION_CHECK) === 0)) {
    if (occurrences(linkSql, V213_ROADMAP_ITEM_TASK_RELATION_CHECK) !== 1 || occurrences(linkSql, V220_ROADMAP_ITEM_TASK_RELATION_CHECK) !== 0) {
      throw new Error("the roadmap_item_task table has an unknown shape; refusing to widen it");
    }
    const widened = linkSql.replace(V213_ROADMAP_ITEM_TASK_RELATION_CHECK, V220_ROADMAP_ITEM_TASK_RELATION_CHECK);
    rebuildPreserving(db, [{ table: "roadmap_item_task", sql: widened, before: catalogOf(db, "roadmap_item_task") }], 220);
  }
  const archiveSql = tableSql(db, "task_archive");
  if (archiveSql === null) throw new Error("the task_archive table is missing");
  if (canonical(archiveSql) !== canonical(V220_TASK_ARCHIVE_DDL)) {
    if (canonical(archiveSql) !== canonical(V217_TASK_ARCHIVE_DDL)) {
      throw new Error("the task_archive table has an unknown shape");
    }
    db.exec(`ALTER TABLE task_archive ADD COLUMN ${V220_TASK_ARCHIVE_ROADMAP_COLUMN}`);
  }
}
