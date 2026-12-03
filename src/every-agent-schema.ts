/**
 * v196: every agent can be saved where it is chosen.
 *
 * - chat_config and chat_turn admit every lead provider (ChatProviderId): a lead on a Gemini or Grok subscription
 *   failed its first turn on chat_turn's CHECK. chat_config was widened lazily by an older build (a CHECK failure
 *   rebuilt it under a new name); that shape is recognised exactly and rebuilt to the baseline's text.
 * - direct_chat_thread admits every Direct Chat agent (PROVIDER_ID_VALUES), kept as a CHECK.
 * - The four build-provider CHECKs v195 widened (phase and tier agents, alternates, a runner's readiness) admit Pi.
 * - Pi Direct Chat threads were saved as 'gemini' with a side file, direct-chat/providers.json, naming the Pi ones.
 *   The migration restores 'pi' from it in the same transaction as its own step, and records a receipt there
 *   (direct_chat_pi_import: when it ran, and the sha256 of the file it imported). A file is removed only once it is
 *   proven imported (its bytes hash to a receipt), after the commit. A missing file changes nothing; a damaged one
 *   changes nothing, stays where it is and is reported. The import runs here, not in the Direct Chat host, because the
 *   store knows the file's folder (the host's state folder is the database's folder). A leftover of the imported file
 *   (a crash between the commit and the removal) is only removed, never applied again over a later switch to Gemini.
 *   A file that differs from every receipt (one damaged at the upgrade and repaired since) is imported once, on a later
 *   open, only for the chats it still applies to: still Gemini, and untouched since the upgrade (no turn and no change
 *   after the migration's time), so a switch or a conversation since then is never undone. Its receipt is recorded
 *   with that import, the chats it no longer applies to are reported, and then it is removed. With no migration
 *   receipt at all (a database made new at v196) a file is left in place and reported.
 * - direct_chat_spend (new): one row per Direct Chat turn on a paid or untrusted model source, written in the same
 *   transaction as the turn (agent-thread/chat-spend.ts): who and what it counts toward, the pinned prices, the
 *   reservation, and how it settled. A subscription turn has none.
 * - direct_chat_tool_delivery (new): what each Direct Chat turn was handed of its project's tools, and what was left
 *   out with why, as a build's run_tool records it.
 * - direct_chat_pi_import (new): the Pi side file's import receipts (above).
 *
 * The lists are fixed facts of v196 (BASELINE_SCHEMA is built from them; tests hold them equal to the code's lists),
 * so the next agent added fails a test until a migration widens the CHECKs again. Tables are rebuilt with v195's
 * preserving rebuild: every row, rowid, counter, index and trigger kept, the catalog compared before and after.
 */
import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { catalogOf, occurrences, rebuildPreserving, tableSql, V195_PROVIDER_CHECK, V195_PROVIDERS, V195_WIDENED } from "./acp-providers-schema.js";
import type { Database } from "./store.js";

const clause = (ids: readonly string[]): string => `provider IN (${ids.map(id => `'${id}'`).join(",")})`;

/** Every build provider v196's CHECKs admit: v195's and Pi. */
export const V196_PROVIDERS = Object.freeze([...V195_PROVIDERS, "pi"] as const);
/** Every agent a Direct Chat thread may hold in v196 (PROVIDER_ID_VALUES): today the same ids, a separate fact. */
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
export const V196_STEPS = Object.freeze(["direct-chat-spend", "every-agent", "pi-threads"] as const);

/**
 * Direct Chat's charges (chat-spend.ts). A turn on a paid source (an API key, OpenRouter) is admitted with a row here
 * before its agent starts: its person and project, the billing it was admitted under, the prices pinned from the
 * catalogue then, the per-run cap it carries (when its agent can hold one) and what it reserved against the budgets.
 * It settles once: from the agent's own final usage ('settled'), as unknown spend when the turn ended without one
 * ('unknown': it counts at what it reserved and holds that key until a person accepts it), or released when the agent
 * never started. An untrusted turn (an agent signed in its own way, whose usage report Toolroll never prices) keeps a
 * row with no prices, reservation or tokens. Pinned columns never change; the state only moves forward.
 * An agent that reports a resumed session's usage as a running total (Codex, and OpenRouter on Codex) is charged only the
 * part since that session's previous turn: `resumed_session` (pinned) is the session the turn resumed; at settlement
 * `session_id` is the session it ran in and `session_in`/`session_out` the running total it reported, which the next turn
 * of that session subtracts. Unsure of the previous total, a turn is charged its whole total: never fewer tokens.
 * `credential_key` is the accounting identity of the key a priced turn ran on (the one the lead's chat_turn rows use for
 * the same key, converse.ts credentialKeyOf): an unknown charge holds that key for the lead and Direct Chat alike. It is
 * pinned, except that a hold not yet accepted moves with its key when the key's identity changes (openrouter-key.ts).
 * Kept apart from direct_chat_turn (no foreign key) so deleting a chat never deletes what it cost.
 */
export const V196_DIRECT_CHAT_SPEND_DDL = `CREATE TABLE direct_chat_spend (
  turn_id           TEXT PRIMARY KEY CHECK (length(turn_id) = 32 AND turn_id NOT GLOB '*[^0-9a-f]*'),
  thread_id         TEXT NOT NULL CHECK (length(thread_id) = 32 AND thread_id NOT GLOB '*[^0-9a-f]*'),
  person            TEXT NOT NULL CHECK (length(person) BETWEEN 1 AND 200),
  repo              TEXT NOT NULL CHECK (length(repo) BETWEEN 1 AND 4096),
  agent             TEXT NOT NULL CHECK (length(agent) BETWEEN 1 AND 64),
  source            TEXT NOT NULL CHECK (source IN ('api-key', 'openrouter', 'agent-login')),
  trust             TEXT NOT NULL CHECK (trust IN ('priced', 'untrusted')),
  ledger_provider   TEXT NOT NULL CHECK (length(ledger_provider) BETWEEN 1 AND 64),
  model             TEXT NOT NULL CHECK (length(model) BETWEEN 1 AND 200),
  price_basis       TEXT NOT NULL CHECK (price_basis IN ('catalog', 'ceiling', 'reported', 'none')),
  price_in_usd      REAL CHECK (price_in_usd IS NULL OR price_in_usd >= 0),
  price_out_usd     REAL CHECK (price_out_usd IS NULL OR price_out_usd >= 0),
  cap_microusd      INTEGER CHECK (cap_microusd IS NULL OR cap_microusd > 0),
  reserved_microusd INTEGER NOT NULL CHECK (reserved_microusd >= 0),
  admitted_at       TEXT NOT NULL,
  state             TEXT NOT NULL CHECK (state IN ('reserved', 'settled', 'unknown', 'released')),
  ended_at          TEXT,
  end_detail        TEXT CHECK (end_detail IS NULL OR length(end_detail) <= 400),
  tokens_in         INTEGER CHECK (tokens_in IS NULL OR tokens_in >= 0),
  tokens_out        INTEGER CHECK (tokens_out IS NULL OR tokens_out >= 0),
  cost_basis        TEXT CHECK (cost_basis IS NULL OR cost_basis IN ('reported', 'estimated', 'unpriced')),
  settled_microusd  INTEGER CHECK (settled_microusd IS NULL OR settled_microusd >= 0),
  acknowledged_at   TEXT,
  acknowledged_by   TEXT CHECK (acknowledged_by IS NULL OR length(acknowledged_by) BETWEEN 1 AND 200),
  resumed_session   TEXT CHECK (resumed_session IS NULL OR length(resumed_session) BETWEEN 1 AND 256),
  session_id        TEXT CHECK (session_id IS NULL OR length(session_id) BETWEEN 1 AND 256),
  session_in        INTEGER CHECK (session_in IS NULL OR session_in >= 0),
  session_out       INTEGER CHECK (session_out IS NULL OR session_out >= 0),
  credential_key    TEXT CHECK (credential_key IS NULL OR (length(credential_key) = 64 AND credential_key NOT GLOB '*[^0-9a-f]*')),
  CHECK ((session_in IS NULL) = (session_out IS NULL)),
  CHECK (session_in IS NULL OR state = 'settled'),
  CHECK ((source = 'agent-login') = (trust = 'untrusted')),
  CHECK (trust = 'priced' OR (price_basis = 'none' AND price_in_usd IS NULL AND price_out_usd IS NULL AND cap_microusd IS NULL AND reserved_microusd = 0 AND tokens_in IS NULL AND tokens_out IS NULL)),
  CHECK ((price_in_usd IS NULL) = (price_out_usd IS NULL) AND (price_in_usd IS NULL) = (price_basis IN ('reported', 'none'))),
  CHECK ((state = 'reserved') = (ended_at IS NULL)),
  CHECK (state <> 'settled' OR cost_basis IS NOT NULL),
  CHECK (state = 'settled' OR cost_basis IS NULL),
  CHECK (cost_basis IS NULL OR (cost_basis = 'unpriced') = (settled_microusd IS NULL)),
  CHECK ((acknowledged_at IS NULL) = (acknowledged_by IS NULL)),
  CHECK (acknowledged_at IS NULL OR (state = 'unknown' AND settled_microusd = reserved_microusd)),
  CHECK (state <> 'unknown' OR acknowledged_at IS NOT NULL OR settled_microusd IS NULL)
);
CREATE INDEX direct_chat_spend_admitted ON direct_chat_spend (admitted_at);
CREATE INDEX direct_chat_spend_held ON direct_chat_spend (credential_key) WHERE state = 'unknown' AND acknowledged_at IS NULL;
CREATE TRIGGER direct_chat_spend_settles_once BEFORE UPDATE ON direct_chat_spend
WHEN NEW.turn_id IS NOT OLD.turn_id OR NEW.thread_id IS NOT OLD.thread_id OR NEW.person IS NOT OLD.person OR NEW.repo IS NOT OLD.repo
  OR NEW.agent IS NOT OLD.agent OR NEW.source IS NOT OLD.source OR NEW.trust IS NOT OLD.trust OR NEW.ledger_provider IS NOT OLD.ledger_provider
  OR NEW.model IS NOT OLD.model OR NEW.price_basis IS NOT OLD.price_basis OR NEW.price_in_usd IS NOT OLD.price_in_usd OR NEW.price_out_usd IS NOT OLD.price_out_usd
  OR NEW.cap_microusd IS NOT OLD.cap_microusd OR NEW.reserved_microusd IS NOT OLD.reserved_microusd OR NEW.admitted_at IS NOT OLD.admitted_at
  OR NEW.resumed_session IS NOT OLD.resumed_session
  OR (NEW.credential_key IS NOT OLD.credential_key AND NOT (OLD.state = 'unknown' AND OLD.acknowledged_at IS NULL AND NEW.credential_key IS NOT NULL))
  OR OLD.state IN ('settled', 'released')
  OR (OLD.state = 'unknown' AND (NEW.state IS NOT 'unknown' OR NEW.ended_at IS NOT OLD.ended_at OR NEW.end_detail IS NOT OLD.end_detail
    OR NEW.tokens_in IS NOT OLD.tokens_in OR NEW.tokens_out IS NOT OLD.tokens_out OR NEW.session_id IS NOT OLD.session_id
    OR NEW.session_in IS NOT OLD.session_in OR NEW.session_out IS NOT OLD.session_out OR OLD.acknowledged_at IS NOT NULL))
BEGIN
  SELECT RAISE(ABORT, 'a Direct Chat charge is pinned when it is admitted and settles once');
END`;

/**
 * What each Direct Chat turn was handed of its project's tools (docs/every-agent-plan.md step 4), as a build's run_tool
 * records its own: the agent, the tools by name and digest, and those left out with why — never a secret. Written
 * once by whoever prepared the turn's tools (the host for Claude and Codex, the turn's own process for an ACP agent).
 * Kept apart from direct_chat_turn (no foreign key), as its spend is, so the record outlives a deleted chat.
 */
export const V196_DIRECT_CHAT_TOOLS_DDL = `CREATE TABLE direct_chat_tool_delivery (
  turn_id    TEXT PRIMARY KEY CHECK (length(turn_id) = 32 AND turn_id NOT GLOB '*[^0-9a-f]*'),
  thread_id  TEXT NOT NULL CHECK (length(thread_id) = 32 AND thread_id NOT GLOB '*[^0-9a-f]*'),
  person     TEXT NOT NULL CHECK (length(person) BETWEEN 1 AND 200),
  repo       TEXT NOT NULL CHECK (length(repo) BETWEEN 1 AND 4096),
  agent      TEXT NOT NULL CHECK (length(agent) BETWEEN 1 AND 64),
  tools_json TEXT NOT NULL CHECK (json_valid(tools_json) AND length(tools_json) <= 65536),
  created_at TEXT NOT NULL
)`;

/**
 * The Pi side file's import receipts (this file's header). One 'migrated' row, written by the migration's Pi step: when
 * it ran, the sha256 of the file it imported (none when there was no file or it was damaged) and how many chats it
 * restored. One 'imported' row per later import of a file that differed from every receipt. A file is removed only when
 * its bytes hash to a receipt here.
 */
export const V196_PI_IMPORT_DDL = `CREATE TABLE direct_chat_pi_import (
  id          INTEGER PRIMARY KEY,
  outcome     TEXT NOT NULL CHECK (outcome IN ('created', 'migrated', 'imported')),
  file_sha256 TEXT CHECK (file_sha256 IS NULL OR (length(file_sha256) = 64 AND file_sha256 NOT GLOB '*[^0-9a-f]*')),
  threads     INTEGER NOT NULL DEFAULT 0 CHECK (threads >= 0),
  at          TEXT NOT NULL,
  CHECK (outcome IN ('created', 'migrated') OR file_sha256 IS NOT NULL)
);
CREATE UNIQUE INDEX direct_chat_pi_import_migrated ON direct_chat_pi_import (outcome) WHERE outcome = 'migrated'`;

/** Process settlement is independent of a provider's reply. The agent's gated process identity is written before it
 * can execute; a dead wrapper therefore never loses custody of the agent's separate process group. */
export const V196_DIRECT_CHAT_CUSTODY_DDL = `CREATE TABLE direct_chat_custody (
  turn_id TEXT PRIMARY KEY REFERENCES direct_chat_turn(id) ON DELETE CASCADE,
  agent_pid INTEGER,
  agent_pgid INTEGER,
  agent_start TEXT,
  settled_at TEXT,
  CHECK ((agent_pid IS NULL AND agent_pgid IS NULL AND agent_start IS NULL)
    OR (agent_pid > 1 AND agent_pgid = agent_pid AND agent_start IS NOT NULL))
)`;

/** Each schema object v196's Direct Chat step declares (its spend and its tool deliveries), by name, in the text SQLite
 * keeps, with what can't be recorded when it is missing. */
const DIRECT_CHAT_SPEND_OBJECTS: readonly (readonly [type: string, name: string, sql: string, what: string])[] = Object.freeze(
  ([[V196_DIRECT_CHAT_SPEND_DDL, "Direct Chat spend"], [V196_DIRECT_CHAT_TOOLS_DDL, "Direct Chat tool deliveries"], [V196_PI_IMPORT_DDL, "Pi chat import receipts"], [V196_DIRECT_CHAT_CUSTODY_DDL, "Direct Chat process custody"]] as const).flatMap(([ddl, what]) => ddl.split(/\n(?=CREATE )/).map(sql => {
    const found = /^CREATE (?:UNIQUE )?(TABLE|INDEX|TRIGGER) (\w+)/.exec(sql);
    if (found === null) throw new Error("direct chat DDL: unnamed statement");
    return [found[1]!.toLowerCase(), found[2]!, sql.replace(/;\s*$/, ""), what] as const;
  })),
);

/** v196's Direct Chat spend step: creates direct_chat_spend, its indexes and its trigger, and direct_chat_tool_delivery.
 * Idempotent: objects already there in exactly this shape are kept; any other shape is refused with nothing changed. */
export function adoptDirectChatSpend(db: Database): void {
  for (const [type, name, sql] of DIRECT_CHAT_SPEND_OBJECTS) {
    const found = db.prepare("SELECT type, sql FROM sqlite_master WHERE name = ?").get(name);
    if (found === undefined) { db.exec(sql); continue; }
    if (found["type"] !== type || canonical(String(found["sql"] ?? "")) !== canonical(sql)) throw new Error(`the ${name} ${type} has an unknown shape; refusing to adopt it`);
  }
}

/** Whether direct_chat_spend, its indexes and its trigger are exactly v196's. Null when they are; else in words. */
export function directChatSpendShapeProblem(db: Database): string | null {
  for (const [type, name, sql, what] of DIRECT_CHAT_SPEND_OBJECTS) {
    const found = db.prepare("SELECT type, sql FROM sqlite_master WHERE name = ?").get(name);
    if (found === undefined) return `the ${name} ${type} is missing (${what} can't be recorded)`;
    if (found["type"] !== type || canonical(String(found["sql"] ?? "")) !== canonical(sql)) return `the ${name} ${type} has an unknown shape (${what} can't be recorded)`;
  }
  for (const [table, what] of [["direct_chat_spend", "Direct Chat spend"], ["direct_chat_tool_delivery", "Direct Chat tool deliveries"], ["direct_chat_pi_import", "Pi chat import receipts"], ["direct_chat_custody", "Direct Chat process custody"]] as const) {
    const extra = db.prepare("SELECT name FROM sqlite_master WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL").all(table)
      .map(row => String(row["name"])).filter(name => !DIRECT_CHAT_SPEND_OBJECTS.some(([, known]) => known === name));
    if (extra.length > 0) return `the ${table} table has an unknown ${extra[0]} (${what} can't be recorded)`;
  }
  return null;
}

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

/** The Pi thread ids the side file names and the sha256 of the very bytes they were read from; null when it is missing;
 * a problem in words when it can't be trusted. Read once, from one open file that is never followed through a link. */
function readPiSidecar(file: string): { ids: string[]; sha256: string } | { problem: string } | null {
  let fd: number;
  try { fd = openSync(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? null : { problem: code === "ELOOP" ? "it is not a plain file" : "it could not be read" };
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) return { problem: "it is not a plain file" };
    if (info.size > MAX_SIDECAR_BYTES) return { problem: "it is too large" };
    const bytes = readFileSync(fd);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const parsed = JSON.parse(bytes.toString("utf8")) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { problem: "it is not a list of chats" };
    const entries = Object.entries(parsed);
    if (!entries.every(([id, agent]) => HEX32.test(id) && agent === "pi")) return { problem: "it names something other than Pi chats" };
    return { ids: entries.map(([id]) => id), sha256 };
  } catch (error) {
    return { problem: error instanceof SyntaxError ? "it is damaged" : "it could not be read" };
  } finally { closeSync(fd); }
}

const damagedWords = (problem: string): string =>
  `Toolroll couldn't read its list of Pi chats (direct-chat/providers.json: ${problem}). Those chats still show as Gemini; the file was left in place.`;

/** v196's Pi step (inside the migration's transaction): the threads the side file names, saved as 'gemini', become
 * 'pi', and the receipt is written (its time, and the file's sha256 when it was imported). A missing file changes
 * nothing; a damaged one changes nothing and is reported. The file stays until removeImportedPiSidecar runs after the
 * new version is committed, so a crash here repeats the step harmlessly. */
export function importPiThreads(db: Database, databaseFile: string, now: Date = new Date()): void {
  if (db.prepare("SELECT 1 FROM direct_chat_pi_import WHERE outcome IN ('created', 'migrated')").get() !== undefined) return;
  const read = databaseFile === ":memory:" ? null : readPiSidecar(piSidecarPath(databaseFile));
  if (read !== null && "problem" in read) console.warn(damagedWords(read.problem));
  const imported = read !== null && !("problem" in read) ? read : null;
  let threads = 0;
  if (imported !== null) {
    const relabel = db.prepare("UPDATE direct_chat_thread SET provider = 'pi' WHERE id = ? AND provider = 'gemini'");
    for (const id of imported.ids) threads += Number(relabel.run(id).changes);
  }
  // An interrupted migration that already wrote its receipt (a crash after this step, before the version stamp) keeps it.
  db.prepare("INSERT INTO direct_chat_pi_import (outcome, file_sha256, threads, at) VALUES ('migrated', ?, ?, ?) ON CONFLICT DO NOTHING")
    .run(imported?.sha256 ?? null, threads, now.toISOString());
}

/**
 * After v196 is committed (and on every later open): a side file proven imported (its bytes hash to a receipt) is
 * removed. One that differs from every receipt is imported once, for the chats it still applies to (still Gemini, and
 * untouched since the migration's time), with its receipt in the same transaction, and removed after that commits; the
 * chats it no longer applies to are reported. A damaged file is left for a person to look at (the migration reported
 * it); with no migration receipt a file is left and reported. Never throws: a file that can't be handled now is tried
 * again on the next open, and a file is never applied twice.
 */
export function removeImportedPiSidecar(db: Database, databaseFile: string, now: Date = new Date()): void {
  if (databaseFile === ":memory:") return;
  const file = piSidecarPath(databaseFile);
  try {
    const read = readPiSidecar(file);
    if (read === null || "problem" in read) return;
    const proven = db.prepare("SELECT 1 AS hit FROM direct_chat_pi_import WHERE file_sha256 = ?").get(read.sha256) !== undefined;
    if (!proven) {
      const migrated = db.prepare("SELECT at FROM direct_chat_pi_import WHERE outcome = 'migrated'").get();
      if (migrated === undefined) {
        console.warn("Toolroll found a list of Pi chats (direct-chat/providers.json) from before this database was made. Nothing was changed; the file was left in place.");
        return;
      }
      const since = String(migrated["at"]);
      let restored = 0;
      db.exec("BEGIN IMMEDIATE");
      try {
        const relabel = db.prepare(`UPDATE direct_chat_thread SET provider = 'pi' WHERE id = ? AND provider = 'gemini' AND updated_at <= ?
          AND NOT EXISTS (SELECT 1 FROM direct_chat_turn t WHERE t.thread_id = direct_chat_thread.id AND t.created_at > ?)`);
        for (const id of read.ids) restored += Number(relabel.run(id, since, since).changes);
        db.prepare("INSERT INTO direct_chat_pi_import (outcome, file_sha256, threads, at) VALUES ('imported', ?, ?, ?)").run(read.sha256, restored, now.toISOString());
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
      const left = read.ids.length - restored;
      if (left > 0) console.warn(`Toolroll read its repaired list of Pi chats and restored ${restored} of them as Pi; ${left} ${left === 1 ? "was" : "were"} left as ${left === 1 ? "it is" : "they are"}, because ${left === 1 ? "it was" : "they were"} changed or used since the upgrade (or no longer exist).`);
    }
    rmSync(file, { force: true });
  } catch { /* tried again on the next open */ }
}
