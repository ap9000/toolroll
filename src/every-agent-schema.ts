/**
 * v196: every agent can be saved where it is chosen.
 *
 * - chat_config and chat_turn admit every lead provider (ChatProviderId): a lead on a Gemini or Grok subscription
 *   failed its first turn on chat_turn's CHECK. chat_config was widened lazily by an older build (a CHECK failure
 *   rebuilt it under a new name); that shape is recognised exactly and rebuilt to the baseline's text.
 * - direct_chat_thread admits every Direct Chat agent (DIRECT_CHAT_AGENT_IDS), kept as a CHECK.
 * - The four build-provider CHECKs v195 widened (phase and tier agents, alternates, a runner's readiness) admit Pi.
 * - Pi Direct Chat threads were saved as 'gemini' with a side file, direct-chat/providers.json, naming the Pi ones.
 *   The migration restores 'pi' from it in the same transaction as its own step; the file is removed only after the
 *   new version is committed. A missing file changes nothing; a damaged one changes nothing, stays where it is and is
 *   reported. The import runs here, not in the Direct Chat host, because it must run exactly once: the store knows
 *   the file's folder (the host's state folder is the database's folder), and once v196 is committed nothing writes
 *   the side file again, so a leftover file (a crash between the commit and the removal) is only removed, never
 *   applied a second time over a later switch to Gemini.
 *
 * The lists are fixed facts of v196 (BASELINE_SCHEMA is built from them; tests hold them equal to the code's lists),
 * so the next agent added fails a test until a migration widens the CHECKs again. Tables are rebuilt with v195's
 * preserving rebuild: every row, rowid, counter, index and trigger kept, the catalog compared before and after.
 */
import { existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { catalogOf, occurrences, rebuildPreserving, tableSql, V195_PROVIDER_CHECK, V195_PROVIDERS, V195_WIDENED } from "./acp-providers-schema.js";
import type { Database } from "./store.js";

const clause = (ids: readonly string[]): string => `provider IN (${ids.map(id => `'${id}'`).join(",")})`;

/** Every build provider v196's CHECKs admit: v195's and Pi. */
export const V196_PROVIDERS = Object.freeze([...V195_PROVIDERS, "pi"] as const);
/** Every agent a Direct Chat thread may hold in v196 (DIRECT_CHAT_AGENT_IDS): today the same ids, a separate fact. */
export const V196_DIRECT_CHAT_AGENTS = Object.freeze([...V196_PROVIDERS] as const);
/** Every lead provider v196's chat CHECKs admit (ChatProviderId). */
export const V196_CHAT_PROVIDERS = Object.freeze(["anthropic-api", "openrouter-api", "claude-subscription", "codex-subscription", "gemini-subscription", "grok-subscription"] as const);

/** The CHECK clauses BASELINE_SCHEMA declares. */
export const V196_PROVIDER_CHECK = clause(V196_PROVIDERS);
export const V196_DIRECT_CHAT_CHECK = clause(V196_DIRECT_CHAT_AGENTS);
export const V196_CHAT_CHECK = clause(V196_CHAT_PROVIDERS);
const V195_CHAT_CHECK = clause(V196_CHAT_PROVIDERS.slice(0, 4));
const V195_DIRECT_CHAT_CHECK = "provider IN ('claude', 'codex', 'gemini')";

/** chat_config as BASELINE_SCHEMA declares it (the text SQLite keeps), and the text a lazily widened one is rebuilt to. */
export const V196_CHAT_CONFIG_DDL = `CREATE TABLE chat_config (
  id                      INTEGER PRIMARY KEY CHECK (id = 1),
  provider                TEXT NOT NULL CHECK (${V196_CHAT_CHECK}),
  model                   TEXT NOT NULL,
  daily_turns             INTEGER NOT NULL DEFAULT 50,
  -- The rolling 7-day spend ceiling, integer micro-dollars (change 4):
  -- reservations count against it transactionally. Subscription-backed
  -- chat stores zero: there is no truthful dollar meter on plan usage.
  weekly_ceiling_microusd INTEGER NOT NULL,
  -- The PINNED price (v13b): snapshotted from the provider's own catalog
  -- (or the compiled table) at the authenticated save, integer
  -- micro-dollars per token. Reservations and settlement use THESE, so an
  -- upstream price change never silently moves the ledger math —
  -- re-saving re-pins. NULL only on rows written before the columns
  -- existed; readers fall back to the compiled table then.
  price_in_microusd       INTEGER,
  price_out_microusd      INTEGER,
  updated_at              TEXT NOT NULL,
  updated_by              TEXT NOT NULL
)`;

const BUILD_TABLES = ["phase_config", "phase_tier_config", "phase_tier_alternate", "provider_readiness"] as const;
/** Each widened table, with its clause before v196 and after. */
export const V196_WIDENED: readonly (readonly [table: string, before: string, after: string])[] = Object.freeze([
  ["chat_config", V195_CHAT_CHECK, V196_CHAT_CHECK],
  ["chat_turn", V195_CHAT_CHECK, V196_CHAT_CHECK],
  ["direct_chat_thread", V195_DIRECT_CHAT_CHECK, V196_DIRECT_CHAT_CHECK],
  ...BUILD_TABLES.map(table => [table, V195_PROVIDER_CHECK, V196_PROVIDER_CHECK] as const),
]);

/** The v196 migration's steps, in order (a test seam may stop after each). */
export const V196_STEPS = Object.freeze(["every-agent", "pi-threads"] as const);

const canonical = (sql: string): string => sql.replace(/\s+/g, " ").trim();
/** chat_config as an older build's lazy widening left it (its CREATE renamed in place), whitespace aside. */
export const LAZY_CHAT_CONFIG = canonical(`CREATE TABLE "chat_config" ( id INTEGER PRIMARY KEY CHECK (id = 1), provider TEXT NOT NULL CHECK (${V196_CHAT_CHECK}),
  model TEXT NOT NULL, daily_turns INTEGER NOT NULL DEFAULT 50, weekly_ceiling_microusd INTEGER NOT NULL, price_in_microusd INTEGER, price_out_microusd INTEGER,
  updated_at TEXT NOT NULL, updated_by TEXT NOT NULL )`);

/** Whether a table already holds v196's clause (and none of the old one). */
const widened = (sql: string, before: string, after: string): boolean => occurrences(sql, after) === 1 && occurrences(sql, before) === 0;

/** v196's widening step (inside an IMMEDIATE transaction with foreign_keys OFF). Idempotent: a table already widened is
 * left alone. */
export function adoptEveryAgent(db: Database): void {
  const pending: { table: string; sql: string; before: string }[] = [];
  for (const [table, before, after] of V196_WIDENED) {
    const sql = tableSql(db, table);
    if (sql === null) throw new Error(`the ${table} table is missing`);
    if (table === "chat_config" && canonical(sql) === LAZY_CHAT_CONFIG) {
      pending.push({ table, sql: V196_CHAT_CONFIG_DDL, before: catalogOf(db, table) });
      continue;
    }
    if (widened(sql, before, after)) continue;
    if (occurrences(sql, before) !== 1 || occurrences(sql, after) !== 0) throw new Error(`the ${table} table has an unknown shape; refusing to widen its provider check`);
    pending.push({ table, sql: sql.replace(before, after), before: catalogOf(db, table) });
  }
  rebuildPreserving(db, pending, 196);
}

/** v196's shape, as a current file must hold it: every v196 clause exactly once and none of the old ones, and v195's
 * clauses on the ACP tables v196 leaves alone. */
export function everyAgentShapeProblem(db: Database): string | null {
  for (const [table, before, after] of [...V195_WIDENED.filter(([table]) => !(BUILD_TABLES as readonly string[]).includes(table)), ...V196_WIDENED]) {
    const sql = tableSql(db, table);
    if (sql === null) return `the ${table} table is missing`;
    if (!widened(sql, before, after) || (table === "chat_config" && canonical(sql) === LAZY_CHAT_CONFIG)) return `the ${table} table has an unknown shape (it can't record every agent)`;
  }
  return null;
}

/** Where the older build kept the Pi side file: the Direct Chat host's state folder is the database's folder. */
export const piSidecarPath = (databaseFile: string): string => join(dirname(databaseFile), "direct-chat", "providers.json");
const HEX32 = /^[0-9a-f]{32}$/;
const MAX_SIDECAR_BYTES = 4 * 1024 * 1024;

/** The Pi thread ids the side file names; null when it is missing; a problem in words when it can't be trusted. */
function readPiSidecar(file: string): { ids: string[] } | { problem: string } | null {
  if (!existsSync(file)) return null;
  try {
    const info = lstatSync(file);
    if (!info.isFile()) return { problem: "it is not a plain file" };
    if (info.size > MAX_SIDECAR_BYTES) return { problem: "it is too large" };
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { problem: "it is not a list of chats" };
    const entries = Object.entries(parsed);
    if (!entries.every(([id, agent]) => HEX32.test(id) && agent === "pi")) return { problem: "it names something other than Pi chats" };
    return { ids: entries.map(([id]) => id) };
  } catch (error) {
    return { problem: error instanceof SyntaxError ? "it is damaged" : "it could not be read" };
  }
}

/** v196's Pi step (inside the migration's transaction): the threads the side file names, saved as 'gemini', become
 * 'pi'. A missing file changes nothing; a damaged one changes nothing and is reported. The file stays until
 * removeImportedPiSidecar runs after the new version is committed, so a crash here repeats the step harmlessly. */
export function importPiThreads(db: Database, databaseFile: string): void {
  if (databaseFile === ":memory:") return;
  const read = readPiSidecar(piSidecarPath(databaseFile));
  if (read === null) return;
  if ("problem" in read) {
    console.warn(`Toolroll couldn't read its list of Pi chats (direct-chat/providers.json: ${read.problem}). Those chats still show as Gemini; the file was left in place.`);
    return;
  }
  const relabel = db.prepare("UPDATE direct_chat_thread SET provider = 'pi' WHERE id = ? AND provider = 'gemini'");
  for (const id of read.ids) relabel.run(id);
}

/** After v196 is committed (and on every later open, to finish one a crash interrupted): removes a side file the
 * database already holds. A damaged file is left for a person to look at. Never throws: a file that can't be removed
 * now is tried again on the next open, and it is never applied again. */
export function removeImportedPiSidecar(databaseFile: string): void {
  if (databaseFile === ":memory:") return;
  const file = piSidecarPath(databaseFile);
  try {
    const read = readPiSidecar(file);
    if (read !== null && !("problem" in read)) rmSync(file, { force: true });
  } catch { /* tried again on the next open */ }
}
