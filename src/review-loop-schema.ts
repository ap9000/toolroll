/**
 * v212: Review-loop Slice 1 unified findings model (plan-v2 §2.1).
 *
 * Strictly additive and rollback-safe:
 * - adds `review_pass` (one row per reviewer attempt, binding `reviewed_head` and `scope_digest`, separating `primary`
 *   and `final` passes),
 * - adds `pass_kind` (`DEFAULT 'primary'`) on `review_request` and `run` and extends the 4 root-review partial unique
 *   indexes with `pass_kind`,
 * - adds nullable/defaulted review-loop columns to `finding`,
 * - adds append-only `finding_event`, `finding_occurrence` (persisting repeated `build-review:<run>:<index>` review
 *   identities onto the reused finding), and broker-authored `review_check_receipt`,
 * - populates `review_pass` from existing `build_review` rows, populates `finding_occurrence` from existing `finding`
 *   keys, and stamps `tier` + fail-closed `invariant_class = 'trust-boundary'` on existing `build-review` `finding` rows
 *   without inserting rows into pre-existing tables during migration rehearsal (`toolroll-update.ts changedHistory`).
 */
import { tableSql } from "./acp-providers-schema.js";
import type { Database } from "./store.js";

export const V212_STEPS = Object.freeze(["review-loop-v1"] as const);

export const V212_PASS_KIND_COLUMN = "pass_kind TEXT NOT NULL DEFAULT 'primary' CHECK (pass_kind IN ('primary', 'final'))";

/** Columns v212 adds to `finding`, in exact baseline / ALTER TABLE order. */
export const V212_FINDING_COLUMNS = Object.freeze([
  "tier TEXT CHECK (tier IS NULL OR tier IN ('blocker', 'follow-up'))",
  "invariant_id TEXT",
  "invariant_class TEXT CHECK (invariant_class IS NULL OR invariant_class IN ('trust-boundary', 'functional'))",
  "closure_state TEXT CHECK (closure_state IS NULL OR closure_state IN ('proposed-close'))",
  "bounces INTEGER NOT NULL DEFAULT 0 CHECK (bounces >= 0)",
  "escalation TEXT CHECK (escalation IS NULL OR escalation IN ('lead', 'person'))",
  "verified_sha TEXT",
  "verified_by_run INTEGER",
  "waived_run INTEGER",
  "waived_head TEXT",
  "waived_scope_digest TEXT",
  "follow_up_task TEXT",
] as const);

const V212_FINDING_COLUMN_NAMES = Object.freeze([
  "tier",
  "invariant_id",
  "invariant_class",
  "closure_state",
  "bounces",
  "escalation",
  "verified_sha",
  "verified_by_run",
  "waived_run",
  "waived_head",
  "waived_scope_digest",
  "follow_up_task",
] as const);

export const V210_REVIEW_INDEXES = Object.freeze([
  ["one_open_review_request", "CREATE UNIQUE INDEX one_open_review_request\n  ON review_request (run) WHERE consumed_at IS NULL"],
  ["root_review_attempt_ordinal", "CREATE UNIQUE INDEX root_review_attempt_ordinal\n  ON run (parent_run, review_attempt) WHERE role = 'reviewer' AND review_attempt IS NOT NULL"],
  ["one_live_root_review_per_source", "CREATE UNIQUE INDEX one_live_root_review_per_source\n  ON run (parent_run) WHERE role = 'reviewer' AND review_attempt IS NOT NULL AND outcome IS NULL"],
  ["one_successful_root_review_per_source", "CREATE UNIQUE INDEX one_successful_root_review_per_source\n  ON run (parent_run) WHERE role = 'reviewer' AND review_attempt IS NOT NULL AND outcome = 'no-change'"],
] as const);

export const V212_REVIEW_INDEXES = Object.freeze([
  ["one_open_review_request", "CREATE UNIQUE INDEX one_open_review_request\n  ON review_request (run, pass_kind) WHERE consumed_at IS NULL"],
  ["root_review_attempt_ordinal", "CREATE UNIQUE INDEX root_review_attempt_ordinal\n  ON run (parent_run, pass_kind, review_attempt) WHERE role = 'reviewer' AND review_attempt IS NOT NULL"],
  ["one_live_root_review_per_source", "CREATE UNIQUE INDEX one_live_root_review_per_source\n  ON run (parent_run, pass_kind) WHERE role = 'reviewer' AND review_attempt IS NOT NULL AND outcome IS NULL"],
  ["one_successful_root_review_per_source", "CREATE UNIQUE INDEX one_successful_root_review_per_source\n  ON run (parent_run, pass_kind) WHERE role = 'reviewer' AND review_attempt IS NOT NULL AND outcome = 'no-change'"],
] as const);

const V212_REVIEW_PASS_DDL = `CREATE TABLE review_pass (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  source_run          INTEGER NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  task_id             TEXT NOT NULL,
  repo                TEXT NOT NULL,
  pass_kind           TEXT NOT NULL DEFAULT 'primary' CHECK (pass_kind IN ('primary', 'final')),
  pass_mode           TEXT NOT NULL DEFAULT 'full' CHECK (pass_mode IN ('full', 'incremental')),
  request_id          INTEGER REFERENCES review_request(id) ON DELETE SET NULL,
  reviewer_run        INTEGER UNIQUE REFERENCES run(id) ON DELETE SET NULL,
  state               TEXT NOT NULL CHECK (state IN ('pending', 'reviewed', 'not-reviewed')),
  base_head           TEXT,
  reviewed_head       TEXT,
  scope_digest        TEXT,
  prior_reviewed_head TEXT,
  comparison_gap      TEXT,
  invariants_json     TEXT,
  sent_back_as        TEXT,
  reason              TEXT,
  queued_at           TEXT NOT NULL,
  finished_at         TEXT
)`;

const V212_REVIEW_PASS_PENDING_IDX = "CREATE UNIQUE INDEX review_pass_one_pending ON review_pass (source_run, pass_kind) WHERE state = 'pending'";
const V212_REVIEW_PASS_REVIEWED_IDX = "CREATE UNIQUE INDEX review_pass_one_reviewed ON review_pass (source_run, pass_kind) WHERE state = 'reviewed'";
const V212_REVIEW_PASS_SOURCE_IDX = "CREATE INDEX review_pass_by_source ON review_pass (source_run, id DESC)";

const V212_FINDING_EVENT_DDL = `CREATE TABLE finding_event (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  finding_id INTEGER NOT NULL REFERENCES finding(id) ON DELETE CASCADE,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('builder', 'reviewer', 'lead', 'person', 'system', 'check')),
  run_id     INTEGER,
  round      INTEGER NOT NULL DEFAULT 1,
  kind       TEXT NOT NULL CHECK (kind IN ('opened', 'fixed', 'disagree', 'question', 'close_proposed', 'closed', 'reopened', 'amended', 'escalated', 'follow_up_filed')),
  sha        TEXT,
  file       TEXT,
  line       INTEGER,
  detail     TEXT,
  receipt_id INTEGER,
  verdict    TEXT,
  problem    TEXT,
  at         TEXT NOT NULL
)`;

const V212_FINDING_EVENT_IDX = "CREATE INDEX finding_event_by_finding ON finding_event (finding_id, id)";

const V212_FINDING_OCCURRENCE_DDL = `CREATE TABLE finding_occurrence (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  review_key TEXT NOT NULL UNIQUE,
  finding_id INTEGER NOT NULL REFERENCES finding(id) ON DELETE CASCADE,
  source_run INTEGER,
  at         TEXT NOT NULL
)`;

const V212_FINDING_OCCURRENCE_FINDING_IDX = "CREATE INDEX finding_occurrence_by_finding ON finding_occurrence (finding_id, id)";
const V212_FINDING_OCCURRENCE_RUN_IDX = "CREATE INDEX finding_occurrence_by_run ON finding_occurrence (source_run) WHERE source_run IS NOT NULL";

const V212_REVIEW_CHECK_RECEIPT_DDL = `CREATE TABLE review_check_receipt (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  reviewer_run    INTEGER NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  source_run      INTEGER NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  head            TEXT NOT NULL,
  command_id      TEXT NOT NULL,
  approval_digest TEXT NOT NULL,
  targets_json    TEXT NOT NULL DEFAULT '[]',
  status          TEXT NOT NULL CHECK (status IN ('passed', 'failed', 'inconclusive', 'refused')),
  exit_code       INTEGER,
  timed_out       INTEGER NOT NULL DEFAULT 0 CHECK (timed_out IN (0, 1)),
  output_digest   TEXT,
  excerpt         TEXT,
  at              TEXT NOT NULL
)`;

const V212_REVIEW_CHECK_RECEIPT_IDX = "CREATE INDEX review_check_receipt_by_reviewer ON review_check_receipt (reviewer_run, head)";

export const V212_ALL_ADDED_DDL = Object.freeze([
  V212_REVIEW_PASS_DDL,
  V212_REVIEW_PASS_PENDING_IDX,
  V212_REVIEW_PASS_REVIEWED_IDX,
  V212_REVIEW_PASS_SOURCE_IDX,
  V212_FINDING_EVENT_DDL,
  V212_FINDING_EVENT_IDX,
  V212_FINDING_OCCURRENCE_DDL,
  V212_FINDING_OCCURRENCE_FINDING_IDX,
  V212_FINDING_OCCURRENCE_RUN_IDX,
  V212_REVIEW_CHECK_RECEIPT_DDL,
  V212_REVIEW_CHECK_RECEIPT_IDX,
] as const);

const ADDED_TABLES: readonly [name: string, ddl: string][] = [
  ["review_pass", V212_REVIEW_PASS_DDL],
  ["finding_event", V212_FINDING_EVENT_DDL],
  ["finding_occurrence", V212_FINDING_OCCURRENCE_DDL],
  ["review_check_receipt", V212_REVIEW_CHECK_RECEIPT_DDL],
];

const ADDED_INDEXES: readonly [name: string, ddl: string][] = [
  ["review_pass_one_pending", V212_REVIEW_PASS_PENDING_IDX],
  ["review_pass_one_reviewed", V212_REVIEW_PASS_REVIEWED_IDX],
  ["review_pass_by_source", V212_REVIEW_PASS_SOURCE_IDX],
  ["finding_event_by_finding", V212_FINDING_EVENT_IDX],
  ["finding_occurrence_by_finding", V212_FINDING_OCCURRENCE_FINDING_IDX],
  ["finding_occurrence_by_run", V212_FINDING_OCCURRENCE_RUN_IDX],
  ["review_check_receipt_by_reviewer", V212_REVIEW_CHECK_RECEIPT_IDX],
];

const canonical = (sql: string) => sql.replace(/\s+/g, " ").trim();

const indexSql = (db: Database, name: string): string | null => {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(name);
  return typeof row?.["sql"] === "string" ? row["sql"] : null;
};

const tableCols = (db: Database, table: string): Set<string> => {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name?: unknown }[];
  return new Set(rows.map(row => String(row.name)));
};

export function reviewLoopV1ShapeProblem(db: Database): string | null {
  if (!tableCols(db, "review_request").has("pass_kind")) return "the review_request table is missing pass_kind";
  if (!tableCols(db, "run").has("pass_kind")) return "the run table is missing pass_kind";
  const findingCols = tableCols(db, "finding");
  for (const name of V212_FINDING_COLUMN_NAMES) {
    if (!findingCols.has(name)) return `the finding table is missing ${name}`;
  }
  for (const [name, ddl] of V212_REVIEW_INDEXES) {
    const sql = indexSql(db, name);
    if (sql === null || canonical(sql) !== canonical(ddl)) return `the ${name} index has an unknown shape`;
  }
  for (const [name, ddl] of ADDED_TABLES) {
    const sql = tableSql(db, name);
    if (sql === null || canonical(sql) !== canonical(ddl)) return `the ${name} table has an unknown shape`;
  }
  for (const [name, ddl] of ADDED_INDEXES) {
    const sql = indexSql(db, name);
    if (sql === null || canonical(sql) !== canonical(ddl)) return `the ${name} index has an unknown shape`;
  }
  return null;
}

/** Runs inside the store's migration transaction. Strictly additive; unknown shapes are refused. */
export function adoptReviewLoopV1(db: Database): void {
  if (!tableCols(db, "review_request").has("pass_kind")) {
    db.exec(`ALTER TABLE review_request ADD COLUMN ${V212_PASS_KIND_COLUMN}`);
  }
  if (!tableCols(db, "run").has("pass_kind")) {
    db.exec(`ALTER TABLE run ADD COLUMN ${V212_PASS_KIND_COLUMN}`);
  }
  const findingCols = tableCols(db, "finding");
  for (let i = 0; i < V212_FINDING_COLUMN_NAMES.length; i++) {
    if (!findingCols.has(V212_FINDING_COLUMN_NAMES[i]!)) {
      db.exec(`ALTER TABLE finding ADD COLUMN ${V212_FINDING_COLUMNS[i]!}`);
    }
  }
  for (let i = 0; i < V212_REVIEW_INDEXES.length; i++) {
    const [name, targetDdl] = V212_REVIEW_INDEXES[i]!;
    const [, priorDdl] = V210_REVIEW_INDEXES[i]!;
    const current = indexSql(db, name);
    if (current === null) {
      db.exec(targetDdl);
    } else if (canonical(current) === canonical(priorDdl)) {
      db.exec(`DROP INDEX ${name}`);
      db.exec(targetDdl);
    } else if (canonical(current) !== canonical(targetDdl)) {
      throw Error(`the ${name} index has an unknown shape`);
    }
  }
  for (const [name, ddl] of ADDED_TABLES) {
    const current = tableSql(db, name);
    if (current === null) db.exec(ddl);
    else if (canonical(current) !== canonical(ddl)) throw Error(`the ${name} table has an unknown shape`);
  }
  for (const [name, ddl] of ADDED_INDEXES) {
    const current = indexSql(db, name);
    if (current === null) db.exec(ddl);
    else if (canonical(current) !== canonical(ddl)) throw Error(`the ${name} index has an unknown shape`);
  }

  // Idempotently populate the new `review_pass` table from existing `build_review` rows whose source run exists,
  // carrying both `reviewed_head` and `scope_digest` so candidate standing never guesses either.
  if (db.prepare("SELECT 1 FROM build_review LIMIT 1").get() !== undefined) {
    db.exec(`
      INSERT INTO review_pass (
        source_run, task_id, repo, pass_kind, pass_mode, request_id, reviewer_run, state,
        base_head, reviewed_head, scope_digest, sent_back_as, reason, queued_at, finished_at
      )
      SELECT
        b.run, b.task_id, b.repo, 'primary', 'full',
        CASE WHEN b.request IS NOT NULL AND EXISTS (SELECT 1 FROM review_request rr WHERE rr.id = b.request) THEN b.request ELSE NULL END,
        CASE WHEN b.reviewer_run IS NOT NULL AND EXISTS (SELECT 1 FROM run r2 WHERE r2.id = b.reviewer_run) THEN b.reviewer_run ELSE NULL END,
        b.state,
        r.base_revision,
        COALESCE(r.head_revision, r.base_revision),
        COALESCE(r.scope_digest, (SELECT ts.digest FROM task_scope ts WHERE ts.task_id = b.task_id)),
        b.sent_back_as, b.reason, b.queued_at, b.finished_at
      FROM build_review b
      JOIN run r ON r.id = b.run
      WHERE NOT EXISTS (
        SELECT 1 FROM review_pass rp WHERE rp.source_run = b.run AND rp.pass_kind = 'primary'
      )
    `);
  }

  // Pre-existing `build-review` findings get their new `tier` and fail-closed `invariant_class = 'trust-boundary'`
  // stamped (leaving `severity IS NULL` person/lead/check rows untouched and adding zero rows to `finding` so
  // update rehearsal's `changedHistory` stays exact).
  db.exec(`
    UPDATE finding
    SET
      tier = COALESCE(tier, CASE WHEN severity = 'HIGH' THEN 'blocker' WHEN severity IS NOT NULL THEN 'follow-up' ELSE NULL END),
      invariant_class = COALESCE(invariant_class, 'trust-boundary')
    WHERE source = 'build-review' AND (tier IS NULL OR invariant_class IS NULL)
  `);

  // Idempotently seed `finding_occurrence` with every pre-existing finding's `source_key`.
  if (db.prepare("SELECT 1 FROM finding WHERE source_key IS NOT NULL LIMIT 1").get() !== undefined) {
    db.exec(`
      INSERT OR IGNORE INTO finding_occurrence (review_key, finding_id, source_run, at)
      SELECT source_key, id, source_run, sent_at
      FROM finding
      WHERE source_key IS NOT NULL
    `);
  }
}
