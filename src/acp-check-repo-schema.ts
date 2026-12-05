/** v198: bind ACP conformance check requests to the project (repo) whose network they run under. */
import { catalogOf, rebuildPreserving, tableSql, V195_ACP_PROVIDER_CHECK } from "./acp-providers-schema.js";
import type { Database } from "./store.js";

export const V198_STEPS = Object.freeze(["acp-check-repo"] as const);

export const V197_ACP_CHECK_REQUEST_DDL = `CREATE TABLE acp_check_request (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  provider            TEXT NOT NULL CHECK (${V195_ACP_PROVIDER_CHECK}),
  runner              TEXT NOT NULL,
  model               TEXT NOT NULL,
  conformance_version INTEGER NOT NULL,
  requested_by        TEXT NOT NULL,
  requested_at        TEXT NOT NULL,
  expires_at          TEXT NOT NULL,
  state               TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','running','passed','failed','expired')),
  watch_repo          TEXT,
  watch_owner         TEXT,
  task_ref            INTEGER REFERENCES task_ref(id),
  launch_json         TEXT,
  lease_id            TEXT,
  steps_used          INTEGER NOT NULL DEFAULT 0 CHECK (steps_used BETWEEN 0 AND 2),
  step1_run           INTEGER REFERENCES run(id),
  step2_run           INTEGER REFERENCES run(id),
  step1_passed        INTEGER NOT NULL DEFAULT 0 CHECK (step1_passed IN (0,1)),
  step2_passed        INTEGER NOT NULL DEFAULT 0 CHECK (step2_passed IN (0,1)),
  result              TEXT,
  finished_at         TEXT,
  settled_at          TEXT,
  settle_by           TEXT,
  settle_until        TEXT
)`;

export const V198_ACP_CHECK_REQUEST_DDL = `CREATE TABLE acp_check_request (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  provider            TEXT NOT NULL CHECK (${V195_ACP_PROVIDER_CHECK}),
  runner              TEXT NOT NULL,
  model               TEXT NOT NULL,
  conformance_version INTEGER NOT NULL,
  requested_by        TEXT NOT NULL,
  requested_at        TEXT NOT NULL,
  expires_at          TEXT NOT NULL,
  state               TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','running','passed','failed','expired')),
  watch_repo          TEXT,
  watch_owner         TEXT,
  task_ref            INTEGER REFERENCES task_ref(id),
  launch_json         TEXT,
  lease_id            TEXT,
  steps_used          INTEGER NOT NULL DEFAULT 0 CHECK (steps_used BETWEEN 0 AND 2),
  step1_run           INTEGER REFERENCES run(id),
  step2_run           INTEGER REFERENCES run(id),
  step1_passed        INTEGER NOT NULL DEFAULT 0 CHECK (step1_passed IN (0,1)),
  step2_passed        INTEGER NOT NULL DEFAULT 0 CHECK (step2_passed IN (0,1)),
  result              TEXT,
  finished_at         TEXT,
  settled_at          TEXT,
  settle_by           TEXT,
  settle_until        TEXT,
  repo                TEXT
)`;

/** Whitespace-insensitive, and blind to whether the table's own name is quoted: an earlier rebuild (v195's) stores
 * `CREATE TABLE "acp_check_request"`, a fresh baseline `CREATE TABLE acp_check_request`; both are the same table. */
const canonical = (sql: string) => sql.replace(/\s+/g, " ").trim().replace(/^CREATE TABLE "acp_check_request" \(/i, "CREATE TABLE acp_check_request (");

export function acpCheckRepoShapeProblem(db: Database): string | null {
  const sql = tableSql(db, "acp_check_request");
  return sql !== null && canonical(sql) === canonical(V198_ACP_CHECK_REQUEST_DDL) ? null : "the acp_check_request table has an unknown shape";
}

/** Runs in the store's migration transaction, with foreign keys disabled. */
export function adoptAcpCheckRepo(db: Database): void {
  if (acpCheckRepoShapeProblem(db) === null) return;
  const old = tableSql(db, "acp_check_request");
  if (old === null || canonical(old) !== canonical(V197_ACP_CHECK_REQUEST_DDL)) throw Error("the acp_check_request table has an unknown shape");
  db.exec("ALTER TABLE acp_check_request ADD COLUMN repo TEXT");
  rebuildPreserving(db, [{ table: "acp_check_request", sql: V198_ACP_CHECK_REQUEST_DDL, before: catalogOf(db, "acp_check_request") }], 198);
}
