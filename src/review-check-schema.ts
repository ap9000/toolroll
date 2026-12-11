/**
 * v218: Per-project approved review check suites (`project_review_check`, plan-v2 §2.3 Slice 4).
 *
 * Strictly additive and update-safe: binds each review-check command ID (`shell` with zero caller args,
 * or `files` argv-only `execFile` with `binary`, `base_args_json`, `target_globs`, `max_files`),
 * `setup_policy`, `timeout_ms` (<= 90s), `purpose = 'review-only'`, and canonical `digest` per project.
 */
import { tableSql } from "./acp-providers-schema.js";
import type { Database } from "./store.js";

export const V218_STEPS = Object.freeze(["project-review-check"] as const);

const V218_PROJECT_REVIEW_CHECK_DDL = `CREATE TABLE project_review_check (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  repo            TEXT NOT NULL,
  command_id      TEXT NOT NULL CHECK (length(command_id) BETWEEN 1 AND 64),
  kind            TEXT NOT NULL CHECK (kind IN ('shell', 'files')),
  command         TEXT,
  binary          TEXT,
  base_args_json  TEXT NOT NULL DEFAULT '[]',
  target_globs    TEXT NOT NULL DEFAULT '[]',
  max_files       INTEGER NOT NULL DEFAULT 10 CHECK (max_files BETWEEN 0 AND 20),
  setup_policy    TEXT NOT NULL DEFAULT 'none' CHECK (setup_policy IN ('none', 'readonly-deps')),
  timeout_ms      INTEGER NOT NULL DEFAULT 90000 CHECK (timeout_ms BETWEEN 1000 AND 90000),
  purpose         TEXT NOT NULL DEFAULT 'review-only' CHECK (purpose = 'review-only'),
  digest          TEXT NOT NULL,
  approved_by     TEXT NOT NULL,
  approved_at     TEXT NOT NULL,
  revoked_by      TEXT,
  revoked_at      TEXT,
  CHECK ((kind = 'shell' AND command IS NOT NULL AND binary IS NULL) OR (kind = 'files' AND command IS NULL AND binary IS NOT NULL)),
  CHECK ((revoked_at IS NULL) = (revoked_by IS NULL))
)`;

const V218_PROJECT_REVIEW_CHECK_LIVE_IDX = "CREATE UNIQUE INDEX project_review_check_live ON project_review_check (repo, command_id) WHERE revoked_at IS NULL";
const V218_PROJECT_REVIEW_CHECK_REPO_IDX = "CREATE INDEX project_review_check_by_repo ON project_review_check (repo, id DESC)";

export const V218_ALL_ADDED_DDL = Object.freeze([
  V218_PROJECT_REVIEW_CHECK_DDL,
  V218_PROJECT_REVIEW_CHECK_LIVE_IDX,
  V218_PROJECT_REVIEW_CHECK_REPO_IDX,
] as const);

const canonical = (sql: string) => sql.replace(/\s+/g, " ").trim();

const indexSql = (db: Database, name: string): string | null => {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(name);
  return typeof row?.["sql"] === "string" ? row["sql"] : null;
};

export function projectReviewCheckShapeProblem(db: Database): string | null {
  const tbl = tableSql(db, "project_review_check");
  if (tbl === null || canonical(tbl) !== canonical(V218_PROJECT_REVIEW_CHECK_DDL)) {
    return "the project_review_check table has an unknown shape";
  }
  const liveIdx = indexSql(db, "project_review_check_live");
  if (liveIdx === null || canonical(liveIdx) !== canonical(V218_PROJECT_REVIEW_CHECK_LIVE_IDX)) {
    return "the project_review_check_live index has an unknown shape";
  }
  const repoIdx = indexSql(db, "project_review_check_by_repo");
  if (repoIdx === null || canonical(repoIdx) !== canonical(V218_PROJECT_REVIEW_CHECK_REPO_IDX)) {
    return "the project_review_check_by_repo index has an unknown shape";
  }
  return null;
}

export function adoptProjectReviewCheck(db: Database): void {
  if (tableSql(db, "project_review_check") === null) {
    db.exec(V218_PROJECT_REVIEW_CHECK_DDL);
  }
  if (indexSql(db, "project_review_check_live") === null) {
    db.exec(V218_PROJECT_REVIEW_CHECK_LIVE_IDX);
  }
  if (indexSql(db, "project_review_check_by_repo") === null) {
    db.exec(V218_PROJECT_REVIEW_CHECK_REPO_IDX);
  }
}
