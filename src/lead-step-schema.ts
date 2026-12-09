/** v210: lead_step, a per-step prompt-cache ledger for every Lead provider request (direct, subscription, and quick).
 * Additive: an older build never reads it. */
import { tableSql } from "./acp-providers-schema.js";
import type { Database } from "./store.js";

export const V210_STEPS = Object.freeze(["lead-step"] as const);

export const V210_LEAD_STEP_DDL = `CREATE TABLE lead_step (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  reply_id    INTEGER NOT NULL REFERENCES mate_turn(id) ON DELETE CASCADE,
  step        INTEGER NOT NULL CHECK (step >= 1),
  path        TEXT NOT NULL CHECK (path IN ('direct', 'subscription', 'quick')),
  provider    TEXT NOT NULL,
  model       TEXT NOT NULL,
  effort      TEXT,
  cache_read  INTEGER CHECK (cache_read IS NULL OR cache_read >= 0),
  cache_write INTEGER CHECK (cache_write IS NULL OR cache_write >= 0),
  uncached_in INTEGER CHECK (uncached_in IS NULL OR uncached_in >= 0),
  output      INTEGER CHECK (output IS NULL OR output >= 0),
  ttl         TEXT CHECK (ttl IS NULL OR ttl IN ('5m', '1h')),
  prefix_sha  TEXT NOT NULL,
  started_at  TEXT NOT NULL,
  ms          INTEGER NOT NULL CHECK (ms >= 0)
)`;

export const V210_LEAD_STEP_STARTED_INDEX_DDL = "CREATE INDEX lead_step_by_started ON lead_step (started_at)";
export const V210_LEAD_STEP_REPLY_INDEX_DDL = "CREATE INDEX lead_step_by_reply ON lead_step (reply_id, step)";

export const V210_ALL_ADDED_DDL = Object.freeze([
  V210_LEAD_STEP_DDL,
  V210_LEAD_STEP_STARTED_INDEX_DDL,
  V210_LEAD_STEP_REPLY_INDEX_DDL,
] as const);

const canonical = (sql: string) => sql.replace(/\s+/g, " ").trim();
const indexSql = (db: Database, name: string): string | null => {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(name);
  return typeof row?.["sql"] === "string" ? row["sql"] : null;
};

export function leadStepShapeProblem(db: Database): string | null {
  const table = tableSql(db, "lead_step");
  if (table === null || canonical(table) !== canonical(V210_LEAD_STEP_DDL)) return "the lead_step table has an unknown shape";
  const startedIdx = indexSql(db, "lead_step_by_started");
  if (startedIdx === null || canonical(startedIdx) !== canonical(V210_LEAD_STEP_STARTED_INDEX_DDL)) return "the lead_step_by_started index has an unknown shape";
  const replyIdx = indexSql(db, "lead_step_by_reply");
  if (replyIdx === null || canonical(replyIdx) !== canonical(V210_LEAD_STEP_REPLY_INDEX_DDL)) return "the lead_step_by_reply index has an unknown shape";
  return null;
}

/** Runs in the store's migration transaction. Creates what's missing; anything else by these names is refused. */
export function adoptLeadStep(db: Database): void {
  const table = tableSql(db, "lead_step");
  if (table === null) db.exec(V210_LEAD_STEP_DDL);
  else if (canonical(table) !== canonical(V210_LEAD_STEP_DDL)) throw Error("the lead_step table has an unknown shape");
  const startedIdx = indexSql(db, "lead_step_by_started");
  if (startedIdx === null) db.exec(V210_LEAD_STEP_STARTED_INDEX_DDL);
  else if (canonical(startedIdx) !== canonical(V210_LEAD_STEP_STARTED_INDEX_DDL)) throw Error("the lead_step_by_started index has an unknown shape");
  const replyIdx = indexSql(db, "lead_step_by_reply");
  if (replyIdx === null) db.exec(V210_LEAD_STEP_REPLY_INDEX_DDL);
  else if (canonical(replyIdx) !== canonical(V210_LEAD_STEP_REPLY_INDEX_DDL)) throw Error("the lead_step_by_reply index has an unknown shape");
}
