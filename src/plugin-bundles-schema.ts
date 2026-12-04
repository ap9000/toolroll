/** v197: local content pins and inert plug-in metadata in the existing Skill Library. */
import { catalogOf, rebuildPreserving, tableSql } from "./acp-providers-schema.js";
import type { Database } from "./store.js";
export const V197_STEPS = Object.freeze(["plugin-bundles"] as const);
export const V196_SKILL_BUNDLE_DDL = `CREATE TABLE skill_bundle (
  id                TEXT PRIMARY KEY,
  repo_url          TEXT NOT NULL,
  owner             TEXT NOT NULL,
  repo_name         TEXT NOT NULL,
  branch            TEXT NOT NULL,
  subpath           TEXT NOT NULL DEFAULT '',
  pinned_commit     TEXT NOT NULL CHECK (length(pinned_commit) = 40 AND pinned_commit NOT GLOB '*[^0-9a-f]*'),
  previous_commit   TEXT CHECK (previous_commit IS NULL OR (length(previous_commit) = 40 AND previous_commit NOT GLOB '*[^0-9a-f]*')),
  previous_revision INTEGER,
  skill_names_json  TEXT NOT NULL,
  auto_update       INTEGER NOT NULL DEFAULT 1 CHECK (auto_update IN (0, 1)),
  last_checked_at   TEXT,
  last_updated_at   TEXT,
  held_commit       TEXT CHECK (held_commit IS NULL OR (length(held_commit) = 40 AND held_commit NOT GLOB '*[^0-9a-f]*')),
  held_reason       TEXT,
  held_at           TEXT,
  actor             TEXT NOT NULL,
  created_at        TEXT NOT NULL
)`;
export const V197_SKILL_BUNDLE_DDL = `CREATE TABLE skill_bundle (
  id                TEXT PRIMARY KEY,
  repo_url          TEXT NOT NULL,
  owner             TEXT NOT NULL,
  repo_name         TEXT NOT NULL,
  branch            TEXT NOT NULL,
  subpath           TEXT NOT NULL DEFAULT '',
  pinned_commit     TEXT NOT NULL CHECK (length(pinned_commit) = CASE source_kind WHEN 'github' THEN 40 ELSE 64 END AND pinned_commit NOT GLOB '*[^0-9a-f]*'),
  previous_commit   TEXT CHECK (previous_commit IS NULL OR (length(previous_commit) = CASE source_kind WHEN 'github' THEN 40 ELSE 64 END AND previous_commit NOT GLOB '*[^0-9a-f]*')),
  previous_revision INTEGER,
  skill_names_json  TEXT NOT NULL,
  auto_update       INTEGER NOT NULL DEFAULT 1 CHECK (auto_update IN (0, 1)),
  last_checked_at   TEXT,
  last_updated_at   TEXT,
  held_commit       TEXT CHECK (held_commit IS NULL OR (length(held_commit) = CASE source_kind WHEN 'github' THEN 40 ELSE 64 END AND held_commit NOT GLOB '*[^0-9a-f]*')),
  held_reason       TEXT,
  held_at           TEXT,
  actor             TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  source_kind       TEXT NOT NULL DEFAULT 'github' CHECK (source_kind IN ('github', 'local')),
  metadata_json     TEXT NOT NULL DEFAULT '{}',
  previous_metadata_json TEXT,
  removed_at        TEXT
)`;
const canonical = (sql: string) => sql.replace(/\s+/g, " ").trim();
export function pluginBundlesShapeProblem(db: Database): string | null {
  const sql = tableSql(db, "skill_bundle");
  return sql !== null && canonical(sql) === canonical(V197_SKILL_BUNDLE_DDL) ? null : "the skill_bundle table has an unknown shape";
}
/** Runs in the store's migration transaction, with foreign keys disabled. */
export function adoptPluginBundles(db: Database): void {
  if (pluginBundlesShapeProblem(db) === null) return;
  const old = tableSql(db, "skill_bundle");
  if (old === null || canonical(old) !== canonical(V196_SKILL_BUNDLE_DDL)) throw Error("the skill_bundle table has an unknown shape");
  // Add columns first so the shared preserving rebuild can copy every column and keep the complete catalog.
  db.exec("ALTER TABLE skill_bundle ADD COLUMN source_kind TEXT NOT NULL DEFAULT 'github' CHECK (source_kind IN ('github', 'local'))");
  db.exec("ALTER TABLE skill_bundle ADD COLUMN metadata_json TEXT NOT NULL DEFAULT '{}'");
  db.exec("ALTER TABLE skill_bundle ADD COLUMN previous_metadata_json TEXT");
  db.exec("ALTER TABLE skill_bundle ADD COLUMN removed_at TEXT");
  rebuildPreserving(db, [{ table: "skill_bundle", sql: V197_SKILL_BUNDLE_DDL, before: catalogOf(db, "skill_bundle") }], 197);
}
