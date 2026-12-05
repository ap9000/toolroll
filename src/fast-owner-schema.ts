/** v199: owner_mode setting, project_network recovery column, and pending_local_land queue for Land when clean. */
import { catalogOf, rebuildPreserving, tableSql } from "./acp-providers-schema.js";
import type { Database } from "./store.js";

export const V199_STEPS = Object.freeze(["fast-owner"] as const);

export const V198_PROJECT_NETWORK_DDL = `CREATE TABLE project_network (
  repo          TEXT PRIMARY KEY,
  network_json  TEXT NOT NULL CHECK (length(network_json) <= 16384),
  updated_at    TEXT NOT NULL,
  updated_by    TEXT NOT NULL
)`;

export const V199_PROJECT_NETWORK_DDL = `CREATE TABLE project_network (
  repo                  TEXT PRIMARY KEY,
  network_json          TEXT NOT NULL CHECK (length(network_json) <= 16384),
  updated_at            TEXT NOT NULL,
  updated_by            TEXT NOT NULL,
  recovery_network_json TEXT CHECK (recovery_network_json IS NULL OR length(recovery_network_json) <= 16384)
)`;

export const V199_OWNER_MODE_DDL = `CREATE TABLE owner_mode (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  mode       TEXT NOT NULL CHECK (mode IN ('fast','secure')),
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`;

export const V199_PENDING_LOCAL_LAND_DDL = `CREATE TABLE pending_local_land (
  task_id        TEXT PRIMARY KEY,
  repo           TEXT NOT NULL,
  ref            TEXT NOT NULL,
  candidate      TEXT NOT NULL,
  receipt        TEXT NOT NULL,
  completion     TEXT NOT NULL,
  bindings_json  TEXT NOT NULL,
  requested_by   TEXT NOT NULL,
  requested_at   TEXT NOT NULL,
  account_gen    INTEGER NOT NULL CHECK (account_gen >= 0),
  authority_kind TEXT NOT NULL CHECK (authority_kind IN ('person','local','passkey')),
  local_gen      INTEGER CHECK (local_gen IS NULL OR local_gen >= 0),
  last_error     TEXT,
  last_try_at    TEXT,
  CHECK ((authority_kind = 'local' AND local_gen IS NOT NULL AND local_gen >= 0) OR (authority_kind IN ('person','passkey') AND local_gen IS NULL))
)`;

const canonical = (sql: string) => sql.replace(/\s+/g, " ").trim();

export function fastOwnerShapeProblem(db: Database): string | null {
  const net = tableSql(db, "project_network");
  if (net === null || canonical(net) !== canonical(V199_PROJECT_NETWORK_DDL)) return "the project_network table has an unknown shape";
  const mode = tableSql(db, "owner_mode");
  if (mode === null || canonical(mode) !== canonical(V199_OWNER_MODE_DDL)) return "the owner_mode table has an unknown shape";
  const pending = tableSql(db, "pending_local_land");
  if (pending === null || canonical(pending) !== canonical(V199_PENDING_LOCAL_LAND_DDL)) return "the pending_local_land table has an unknown shape";
  return null;
}

/** Runs in the store's migration transaction, with foreign keys disabled. */
export function adoptFastOwner(db: Database): void {
  if (fastOwnerShapeProblem(db) === null) return;
  const net = tableSql(db, "project_network");
  if (net === null) throw Error("the project_network table is missing");
  if (canonical(net) !== canonical(V199_PROJECT_NETWORK_DDL)) {
    if (canonical(net) !== canonical(V198_PROJECT_NETWORK_DDL)) throw Error("the project_network table has an unknown shape");
    db.exec("ALTER TABLE project_network ADD COLUMN recovery_network_json TEXT");
    rebuildPreserving(db, [{ table: "project_network", sql: V199_PROJECT_NETWORK_DDL, before: catalogOf(db, "project_network") }], 199);
  }
  const mode = tableSql(db, "owner_mode");
  if (mode === null) db.exec(V199_OWNER_MODE_DDL);
  else if (canonical(mode) !== canonical(V199_OWNER_MODE_DDL)) throw Error("the owner_mode table has an unknown shape");
  const pending = tableSql(db, "pending_local_land");
  if (pending === null) db.exec(V199_PENDING_LOCAL_LAND_DDL);
  else if (canonical(pending) !== canonical(V199_PENDING_LOCAL_LAND_DDL)) throw Error("the pending_local_land table has an unknown shape");
}
