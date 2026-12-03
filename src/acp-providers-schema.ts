/**
 * v195: the provider CHECKs admit every agent this build can run. Grok, Copilot, Kiro, Amp and Droid joined the ACP
 * agents (acp-agents.ts ACP_PROVIDER_IDS) on 2026-12-01, but seven tables still held v194's lists, so choosing one of
 * them (a phase or tier agent, an ACP check, its billing or attestation, a runner's readiness) failed with a CHECK error.
 *
 * The lists are fixed facts of v195: BASELINE_SCHEMA is built from them and a test holds them equal to the code's own
 * (PROVIDER_ID_VALUES, ACP_PROVIDER_IDS), so the next agent added fails that test until a migration widens the CHECKs.
 *
 * Each table is rebuilt (SQLite's way to change a CHECK): its own DDL with the one clause widened, every column and row
 * (rowid included) copied, its AUTOINCREMENT sequence kept, and its indexes and triggers made again from the text
 * sqlite_master held before the drop. The table keeps its exact text (no RENAME rewrites it); afterwards its catalog
 * must equal what it was but for the widened clause, or the step throws and the transaction rolls back. A table whose
 * old clause is not there exactly once (and the new one absent) has an unknown shape and is refused. No saved row changes.
 *
 * Kept apart from the store so the baseline and the update road can read the lists without it.
 */
import type { Database } from "./store.js";

const KEYED = ["claude", "codex", "openrouter", "gemini"] as const;
const ACP_V194 = ["opencode", "cursor", "cline", "qwen", "goose", "antigravity"] as const;
/** The ACP agents v195's CHECKs admit, in ACP_PROVIDER_IDS order. */
export const V195_ACP_PROVIDERS = Object.freeze([...ACP_V194, "grok", "copilot", "kiro", "amp", "droid"] as const);
/** Every provider v195's CHECKs admit, in PROVIDER_ID_VALUES order. */
export const V195_PROVIDERS = Object.freeze([...KEYED, ...V195_ACP_PROVIDERS] as const);

const clause = (ids: readonly string[]): string => `provider IN (${ids.map(id => `'${id}'`).join(",")})`;
/** The CHECK clauses BASELINE_SCHEMA declares: any provider, and ACP agents only. */
export const V195_PROVIDER_CHECK = clause(V195_PROVIDERS);
export const V195_ACP_PROVIDER_CHECK = clause(V195_ACP_PROVIDERS);

/** Each widened table, with its clause before v195 and after. */
export const V195_WIDENED: readonly (readonly [table: string, before: string, after: string])[] = Object.freeze(
  ([["phase_tier_config", "all"], ["phase_tier_alternate", "all"], ["acp_attestation", "acp"], ["acp_billing", "acp"], ["acp_check_request", "acp"],
    ["phase_config", "all"], ["provider_readiness", "all"]] as const).map(([table, list]) => list === "all"
    ? [table, clause([...KEYED, ...ACP_V194]), V195_PROVIDER_CHECK] as const
    : [table, clause(ACP_V194), V195_ACP_PROVIDER_CHECK] as const));

/** The v195 migration's steps, in order (a test seam may stop after each). */
export const V195_STEPS = Object.freeze(["acp-providers"] as const);

/** A table's stored DDL, or null when it is missing. */
export const tableSql = (db: Database, table: string): string | null => {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  return row === undefined || row["sql"] === null ? null : String(row["sql"]);
};
export const occurrences = (text: string, part: string): number => text.split(part).length - 1;
const quoteId = (name: string): string => `"${name.replaceAll('"', '""')}"`;
/** A table's columns and catalog (its indexes, triggers and autoindexes, with their text), for before/after equality. */
export const catalogOf = (db: Database, table: string): string => JSON.stringify([
  db.prepare(`PRAGMA table_xinfo(${quoteId(table)})`).all(),
  db.prepare("SELECT type, name, sql FROM sqlite_master WHERE tbl_name = ? AND type <> 'table' ORDER BY type, name").all(table),
]);

/** Rebuilds one table with `sql` (its own DDL, one clause widened), keeping rows, rowids, indexes and triggers. */
function rebuild(db: Database, table: string, sql: string, version: number): void {
  const objects = db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY type, name").all(table)
    .map(row => String(row["sql"]));
  const columns = db.prepare(`PRAGMA table_info(${quoteId(table)})`).all();
  const keys = columns.filter(column => Number(column["pk"]) > 0);
  // A table with an INTEGER PRIMARY KEY keeps its rowid through that column; any other carries rowid explicitly.
  const aliased = keys.length === 1 && String(keys[0]!["type"]).toUpperCase() === "INTEGER";
  const list = [...(aliased ? [] : ["rowid"]), ...columns.map(column => quoteId(String(column["name"])))].join(", ");
  const held = `${table}_v${version}`;
  const createHeld = sql.replace(new RegExp(`^(CREATE\\s+TABLE\\s+)(?:"${table}"|${table})(?=\\s|\\()`, "i"), `$1${quoteId(held)}`);
  if (createHeld === sql) throw new Error(`the ${table} table has an unknown shape; refusing to widen its provider check`);
  db.exec(`DROP TABLE IF EXISTS ${quoteId(held)}`);
  db.exec(createHeld);
  db.exec(`INSERT INTO ${quoteId(held)} (${list}) SELECT ${list} FROM ${quoteId(table)}`);
  db.exec(`DROP TABLE ${quoteId(table)}`);
  db.exec(sql);
  db.exec(`INSERT INTO ${quoteId(table)} (${list}) SELECT ${list} FROM ${quoteId(held)}`);
  db.exec(`DROP TABLE ${quoteId(held)}`);
  for (const one of objects) db.exec(one);
}

/** v195's step (inside an IMMEDIATE transaction with foreign_keys OFF). Idempotent: a table already widened (a resumed
 * epoch, or a file made by this build's baseline) is left alone. */
export function adoptAcpProviders(db: Database): void {
  const pending: { table: string; sql: string; before: string }[] = [];
  for (const [table, before, after] of V195_WIDENED) {
    const sql = tableSql(db, table);
    if (sql === null) throw new Error(`the ${table} table is missing`);
    if (occurrences(sql, after) === 1 && occurrences(sql, before) === 0) continue;
    if (occurrences(sql, before) !== 1 || occurrences(sql, after) !== 0) throw new Error(`the ${table} table has an unknown shape; refusing to widen its provider check`);
    pending.push({ table, sql: sql.replace(before, after), before: catalogOf(db, table) });
  }
  rebuildPreserving(db, pending, 195);
}

/**
 * Rebuilds each pending table with its new DDL (inside an IMMEDIATE transaction with foreign_keys OFF): every row and
 * rowid copied, AUTOINCREMENT counters kept, indexes and triggers made again. Afterwards each table's DDL must be the
 * new text and its columns and catalog what they were (`before`), and foreign keys must still hold, or it throws.
 */
export function rebuildPreserving(db: Database, pending: readonly { table: string; sql: string; before: string }[], version: number): void {
  if (pending.length === 0) return;
  const hasSequence = db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'").get() !== undefined;
  const sequence = hasSequence ? db.prepare("SELECT name, seq FROM sqlite_sequence ORDER BY rowid").all() : [];
  for (const one of pending) {
    rebuild(db, one.table, one.sql, version);
    if (tableSql(db, one.table) !== one.sql || catalogOf(db, one.table) !== one.before) throw new Error(`the ${one.table} table did not survive the v${version} provider rebuild`);
  }
  if (hasSequence) {
    // The copies moved each AUTOINCREMENT counter to its highest saved id; put back the ones the table had (and their order).
    db.exec("DELETE FROM sqlite_sequence");
    const restore = db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)");
    for (const row of sequence) restore.run(row["name"] as string, row["seq"] as number | bigint);
  }
  if (db.prepare("PRAGMA foreign_key_check").all().length > 0) throw new Error(`foreign keys did not survive the v${version} provider rebuild`);
}

/** v195's shape, as a current or resumed file must hold it: every widened clause exactly once and none of the old ones. */
export function acpProvidersShapeProblem(db: Database): string | null {
  for (const [table, before, after] of V195_WIDENED) {
    const sql = tableSql(db, table);
    if (sql === null) return `the ${table} table is missing`;
    if (occurrences(sql, after) !== 1 || occurrences(sql, before) !== 0) return `the ${table} table has an unknown shape (it can't record the newer agents)`;
  }
  return null;
}
