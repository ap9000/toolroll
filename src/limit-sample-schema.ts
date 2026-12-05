/** v200: provider_limit_sample, a time series of every provider's usage-window readings (provider_limit keeps only the
 * latest), so how fast a window fills can be forecast. Additive: an older build never reads it. */
import { tableSql } from "./acp-providers-schema.js";
import type { Database } from "./store.js";

export const V200_STEPS = Object.freeze(["limit-samples"] as const);

export const V200_PROVIDER_LIMIT_SAMPLE_DDL = `CREATE TABLE provider_limit_sample (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  provider       TEXT NOT NULL,
  window         TEXT NOT NULL,
  used_percent   REAL NOT NULL,
  window_minutes INTEGER,
  resets_at      TEXT,
  reached        INTEGER NOT NULL DEFAULT 0 CHECK (reached IN (0, 1)),
  observed_at    TEXT NOT NULL
)`;

export const V200_PROVIDER_LIMIT_SAMPLE_INDEX_DDL = "CREATE INDEX provider_limit_sample_by ON provider_limit_sample (provider, window, observed_at)";

const canonical = (sql: string) => sql.replace(/\s+/g, " ").trim();
const indexSql = (db: Database): string | null => {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'provider_limit_sample_by'").get();
  return typeof row?.["sql"] === "string" ? row["sql"] : null;
};

export function limitSampleShapeProblem(db: Database): string | null {
  const table = tableSql(db, "provider_limit_sample");
  if (table === null || canonical(table) !== canonical(V200_PROVIDER_LIMIT_SAMPLE_DDL)) return "the provider_limit_sample table has an unknown shape";
  const index = indexSql(db);
  if (index === null || canonical(index) !== canonical(V200_PROVIDER_LIMIT_SAMPLE_INDEX_DDL)) return "the provider_limit_sample index has an unknown shape";
  return null;
}

/** Runs in the store's migration transaction. Creates what's missing; anything else by these names is refused. */
export function adoptLimitSamples(db: Database): void {
  const table = tableSql(db, "provider_limit_sample");
  if (table === null) db.exec(V200_PROVIDER_LIMIT_SAMPLE_DDL);
  else if (canonical(table) !== canonical(V200_PROVIDER_LIMIT_SAMPLE_DDL)) throw Error("the provider_limit_sample table has an unknown shape");
  const index = indexSql(db);
  if (index === null) db.exec(V200_PROVIDER_LIMIT_SAMPLE_INDEX_DDL);
  else if (canonical(index) !== canonical(V200_PROVIDER_LIMIT_SAMPLE_INDEX_DDL)) throw Error("the provider_limit_sample index has an unknown shape");
}
