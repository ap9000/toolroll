/**
 * v187: the companion's tables (docs/plans/companion-app/noise-relay-protocol.md), made by the versioned migration only.
 * Nothing at run time creates or alters them: a read finds them (every opened store is at this version) or the store
 * refused to open.
 *
 * - companion_access: whether phone access is on, the hosted relay that was approved, and the direct listener's last
 *   bound port.
 * - companion_host_keys: this Mac's Noise static key and relay identity (one row).
 * - companion_paired_device: each paired phone. A row starts PENDING (activated_at NULL) when the owner confirms, and
 *   is activated by the phone's pair.done or first session hello within 10 minutes; a pending row nobody activated is
 *   deleted. A retired phone keeps its row (and keys) as a tombstone for 30 days, with why (revoked_reason), so its next
 *   connection gets an authenticated refusal; then the row is deleted.
 *
 * Legacy adoption: builds before v187 made these tables ad hoc on first use, in a few shapes. Each shape is recognised
 * by its exact columns and carried over (adoptLegacyCompanion); a table under one of these names in any other shape
 * stops the migration rather than being guessed at.
 */
import type { Database } from "../store.js";

export const COMPANION_RETIRED_REASONS = ["removed", "password_changed", "access_changed", "restored", "migration", "contested", "pairing_failed"] as const;



/** v187's tables, as a current file holds them. */
const V187_TABLES = Object.freeze(["companion_access", "companion_host_keys", "companion_paired_device"] as const);

/** Tables builds before v187 made and v187 removes (no code reads them). Note: companion_push_token returns in v194. */
const V187_DROPPED_TABLES = Object.freeze(["companion_idempotency"] as const);

/** A column as PRAGMA table_info reports it: name, declared type, NOT NULL, primary-key position. */
type Column = readonly [name: string, type: string, notNull: 0 | 1, pk: number];
const shapeOf = (columns: readonly Column[]): string => JSON.stringify(columns);

function columnsOf(db: Database, table: string): Column[] {
  return db.prepare(`PRAGMA table_info(${table})`).all()
    .map(row => [String(row["name"]), String(row["type"]).toUpperCase(), Number(row["notnull"]) === 1 ? 1 : 0, Number(row["pk"])] as const);
}

const tableExists = (db: Database, table: string): boolean =>
  db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;

const ACCESS_BASE: Column[] = [["singleton", "INTEGER", 0, 1], ["enabled", "INTEGER", 1, 0], ["changed_by", "TEXT", 1, 0], ["changed_at", "TEXT", 1, 0]];
const ACCESS_V187: Column[] = [...ACCESS_BASE, ["hosted_relay", "TEXT", 0, 0], ["direct_port", "INTEGER", 0, 0]];
/** companion_access as builds before v187 made it: the switch alone, then with the approved relay. */

const HOST_KEYS_V187: Column[] = [["singleton", "INTEGER", 0, 1], ["noise_static_priv", "TEXT", 1, 0], ["noise_static_pub", "TEXT", 1, 0],
  ["relay_priv", "TEXT", 1, 0], ["relay_pub", "TEXT", 1, 0], ["machine_id", "TEXT", 1, 0], ["created_at", "TEXT", 1, 0]];

const DEVICE_V187: Column[] = [["device_id", "TEXT", 0, 1], ["account_name", "TEXT", 1, 0], ["device_name", "TEXT", 1, 0], ["phone_static_pub", "TEXT", 1, 0],
  ["device_relay_pub", "TEXT", 1, 0], ["device_psk", "TEXT", 1, 0], ["recovery_generation", "TEXT", 1, 0], ["account_generation", "INTEGER", 1, 0],
  ["created_at", "TEXT", 1, 0], ["activated_at", "TEXT", 0, 0], ["last_seen_at", "TEXT", 0, 0], ["revoked_at", "TEXT", 0, 0], ["revoked_reason", "TEXT", 0, 0]];
/** companion_paired_device as builds before v187 made it: without, then with, the account's credential generation. */


const TARGET: Record<(typeof V187_TABLES)[number], string> = {
  companion_access: shapeOf(ACCESS_V187),
  companion_host_keys: shapeOf(HOST_KEYS_V187),
  companion_paired_device: shapeOf(DEVICE_V187),
};

/** The v187 tables as a current (or resumed) file must hold them: each there in exactly this build's shape, and the
 * removed ones gone. Null when they are; else what is wrong, in words. */
export function companionShapeProblem(db: Database): string | null {
  for (const table of V187_TABLES) {
    if (!tableExists(db, table)) return `the phone access table ${table} is missing`;
    if (shapeOf(columnsOf(db, table)) !== TARGET[table]) return `the phone access table ${table} has an unknown shape`;
  }
  for (const table of V187_DROPPED_TABLES) if (tableExists(db, table)) return `the retired phone access table ${table} is still here`;
  return null;
}





const V188_TABLES = Object.freeze(["account_passkeys", "passkey_challenges", "device_idempotency", "passkey_approval_policy"] as const);

const PASSKEYS_V188: Column[] = [
  ["credential_id", "TEXT", 0, 1], ["workspace_id", "TEXT", 1, 0], ["account_name", "TEXT", 1, 0],
  ["user_handle", "TEXT", 1, 0], ["public_key_spki", "TEXT", 1, 0], ["sign_count", "INTEGER", 1, 0],
  ["label", "TEXT", 1, 0], ["created_at", "TEXT", 1, 0], ["last_used_at", "TEXT", 0, 0],
  ["recovery_generation", "TEXT", 1, 0], ["revoked_at", "TEXT", 0, 0],
];
const CHALLENGES_V188: Column[] = [
  ["challenge", "TEXT", 0, 1], ["kind", "TEXT", 1, 0], ["workspace_id", "TEXT", 1, 0],
  ["account_name", "TEXT", 1, 0], ["device_id", "TEXT", 1, 0], ["recovery_generation", "TEXT", 1, 0],
  ["binding_json", "TEXT", 1, 0], ["expires_at", "TEXT", 1, 0], ["consumed_at", "TEXT", 0, 0],
];
const IDEMPOTENCY_V188: Column[] = [
  ["device_id", "TEXT", 1, 1], ["idempotency_key", "TEXT", 1, 2], ["method", "TEXT", 1, 0],
  ["request_hash", "TEXT", 1, 0], ["state", "TEXT", 1, 0], ["outcome_json", "TEXT", 0, 0],
  ["updated_at", "TEXT", 1, 0],
];
const POLICY_V188: Column[] = [
  ["scope", "TEXT", 0, 1], ["required", "INTEGER", 1, 0], ["window_minutes", "INTEGER", 1, 0],
];

const TARGET_V188: Record<(typeof V188_TABLES)[number], string> = {
  account_passkeys: shapeOf(PASSKEYS_V188),
  passkey_challenges: shapeOf(CHALLENGES_V188),
  device_idempotency: shapeOf(IDEMPOTENCY_V188),
  passkey_approval_policy: shapeOf(POLICY_V188),
};

export function companionPasskeyShapeProblem(db: Database): string | null {
  for (const table of V188_TABLES) {
    if (!tableExists(db, table)) return `the passkey approval table ${table} is missing`;
    if (shapeOf(columnsOf(db, table)) !== TARGET_V188[table]) return `the passkey approval table ${table} has an unknown shape`;
  }
  return null;
}

/**
 * v189 (ADR 0006, lead chat from paired devices): where a lead message came from, kept for the life of the message.
 *
 * - lead_queue.origin: 'console' (every row before v189, and every console send) or 'phone'. A 'phone' row runs only
 *   while its companion_chat_origin row proves the device still stands; a 'phone' row without one fails closed.
 * - companion_chat_origin: the phone send's receipt and provenance, written in the same transaction as the queue row —
 *   the device, the account and its credential generation, the workspace and its recovery generation, the phone's
 *   idempotency key and the canonical request hash, the session and the thread it was sent into. A replay with the same
 *   key and hash returns this message for as long as the row lives (not the 24-hour device_idempotency horizon); the
 *   same key with another hash is a conflict. Wiped on restore (ADR 0001) after the phone work it names is cancelled.
 */

const V189_TABLES = Object.freeze(["companion_chat_origin"] as const);

const CHAT_ORIGIN_V189: Column[] = [
  ["message", "INTEGER", 0, 1], ["device_id", "TEXT", 1, 0], ["account", "TEXT", 1, 0], ["account_generation", "INTEGER", 1, 0],
  ["workspace_id", "TEXT", 1, 0], ["recovery_generation", "TEXT", 1, 0], ["idempotency_key", "TEXT", 1, 0], ["request_hash", "TEXT", 1, 0],
  ["session", "INTEGER", 1, 0], ["thread", "INTEGER", 1, 0], ["thread_key", "TEXT", 1, 0], ["created_at", "TEXT", 1, 0],
];


/** The v189 shapes as a current file holds them: lead_queue.origin as this build declares it, and companion_chat_origin
 * in exactly this build's shape. Null when they are; else what is wrong, in words. */
export function companionChatShapeProblem(db: Database): string | null {
  const origin = columnsOf(db, "lead_queue").find(([name]) => name === "origin");
  if (origin === undefined) return "the lead queue's phone origin column is missing";
  if (origin[1] !== "TEXT" || origin[2] !== 1) return "the lead queue's phone origin column has an unknown shape";
  const declared = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'lead_queue'").get();
  if (!String(declared?.["sql"] ?? "").includes("CHECK (origin IN ('console', 'phone'))")) return "the lead queue's phone origin column has an unknown shape";
  for (const table of V189_TABLES) {
    if (!tableExists(db, table)) return `the phone chat table ${table} is missing`;
    if (shapeOf(columnsOf(db, table)) !== shapeOf(CHAT_ORIGIN_V189)) return `the phone chat table ${table} has an unknown shape`;
  }
  // The receipt's identity (ADR 0006, F5): one message per device and key, enforced by SQLite itself. Without a unique
  // index on exactly (device_id, idempotency_key) two racing sends could both be saved.
  if (!uniqueIndexOn(db, "companion_chat_origin", ["device_id", "idempotency_key"])) return "the phone chat table companion_chat_origin has lost its receipt uniqueness";
  return null;
}

/** Whether `table` has a full (not partial) unique index on exactly these columns, in this order. */
function uniqueIndexOn(db: Database, table: string, columns: readonly string[]): boolean {
  for (const index of db.prepare(`PRAGMA index_list(${table})`).all()) {
    if (Number(index["unique"]) !== 1 || Number(index["partial"]) !== 0) continue;
    const names = db.prepare(`PRAGMA index_info(${JSON.stringify(String(index["name"]))})`).all()
      .sort((a, b) => Number(a["seqno"]) - Number(b["seqno"])).map(row => String(row["name"]));
    if (names.length === columns.length && names.every((name, at) => name === columns[at])) return true;
  }
  return false;
}

/**
 * v191 (ADR 0006, Slice 2): attachments both ways in lead chat.
 *
 * - chat_attachment: one attached file, by id (32 hex, random). Its bytes live outside the database, deduplicated by
 *   hash at `<dataDir>/chat-attachments/blobs/<aa>/<sha256>` (files 0600, folders 0700); a row is the only way to them —
 *   nothing is ever found or authorized by its hash alone. `origin` says who added it: 'phone' (a paired iPhone's
 *   upload, `device_id` set), 'console' (an image sent from the browser that had to wait in the queue) or 'lead'. A
 *   'ready' row is uploaded but not yet sent (it expires after 24 hours); 'attached' rows belong to one message
 *   (`message`, `thread`) for as long as the thread lives, then 30 days; 'retired' rows keep no bytes. `kind` 'page' is
 *   one page of a PDF the phone rendered as an image (`source` names the PDF's sha256 it came from, `page` its number):
 *   the lead only reads images, so a PDF reaches it as its first pages, labelled as rendered on the iPhone.
 * - companion_upload: one resumable upload from a paired iPhone (`chat.upload.begin|part|finish`): what it promised
 *   (hash, size, type, name), how much has arrived, and the attachment it became. The same device and idempotency key
 *   is the same upload (resumed from `received`); its bytes wait at `<dataDir>/chat-attachments/uploads/<upload_id>`,
 *   never under a name the phone chose. Wiped on restore (ADR 0001); unsent attachments are retired with it.
 */
const V191_SCHEMA = `
CREATE TABLE IF NOT EXISTS chat_attachment (
  id TEXT PRIMARY KEY,
  account TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('phone', 'console', 'lead')),
  device_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('image', 'file', 'page')),
  source TEXT,
  page INTEGER,
  mime TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes > 0),
  sha256 TEXT NOT NULL,
  filename TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('ready', 'attached', 'retired')),
  thread INTEGER,
  message INTEGER,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  CHECK ((state = 'attached') = (message IS NOT NULL)),
  CHECK ((origin = 'phone') = (device_id IS NOT NULL)),
  CHECK ((kind = 'page') = (source IS NOT NULL AND page IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_chat_attachment_message ON chat_attachment (message) WHERE message IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_chat_attachment_account ON chat_attachment (account, state);
CREATE INDEX IF NOT EXISTS idx_chat_attachment_sha ON chat_attachment (sha256);
CREATE TABLE IF NOT EXISTS companion_upload (
  upload_id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  account TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('image', 'file', 'page')),
  source TEXT,
  page INTEGER,
  mime TEXT NOT NULL,
  filename TEXT NOT NULL,
  expected_sha256 TEXT NOT NULL,
  expected_bytes INTEGER NOT NULL CHECK (expected_bytes > 0),
  received INTEGER NOT NULL DEFAULT 0 CHECK (received >= 0 AND received <= expected_bytes),
  state TEXT NOT NULL CHECK (state IN ('uploading', 'done')),
  attachment TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  CHECK ((state = 'done') = (attachment IS NOT NULL)),
  UNIQUE (device_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_companion_upload_device ON companion_upload (device_id, state);
`;

export const V191_STEPS = Object.freeze(["chat-attachments"] as const);
export const V191_TABLES = Object.freeze(["chat_attachment", "companion_upload"] as const);

const CHAT_ATTACHMENT_V191: Column[] = [
  ["id", "TEXT", 0, 1], ["account", "TEXT", 1, 0], ["origin", "TEXT", 1, 0], ["device_id", "TEXT", 0, 0], ["kind", "TEXT", 1, 0],
  ["source", "TEXT", 0, 0], ["page", "INTEGER", 0, 0], ["mime", "TEXT", 1, 0], ["bytes", "INTEGER", 1, 0], ["sha256", "TEXT", 1, 0],
  ["filename", "TEXT", 1, 0], ["state", "TEXT", 1, 0], ["thread", "INTEGER", 0, 0], ["message", "INTEGER", 0, 0], ["created_at", "TEXT", 1, 0],
  ["expires_at", "TEXT", 0, 0],
];
const COMPANION_UPLOAD_V191: Column[] = [
  ["upload_id", "TEXT", 0, 1], ["device_id", "TEXT", 1, 0], ["account", "TEXT", 1, 0], ["idempotency_key", "TEXT", 1, 0], ["kind", "TEXT", 1, 0],
  ["source", "TEXT", 0, 0], ["page", "INTEGER", 0, 0], ["mime", "TEXT", 1, 0], ["filename", "TEXT", 1, 0], ["expected_sha256", "TEXT", 1, 0],
  ["expected_bytes", "INTEGER", 1, 0], ["received", "INTEGER", 1, 0], ["state", "TEXT", 1, 0], ["attachment", "TEXT", 0, 0], ["created_at", "TEXT", 1, 0],
  ["expires_at", "TEXT", 1, 0],
];
const TARGET_V191: Record<(typeof V191_TABLES)[number], string> = {
  chat_attachment: shapeOf(CHAT_ATTACHMENT_V191),
  companion_upload: shapeOf(COMPANION_UPLOAD_V191),
};

/** v191's step: the two tables, made. Idempotent: a table already here (a resumed epoch) must be exactly this shape. */
export function adoptChatAttachments(db: Database): void {
  for (const table of V191_TABLES) {
    if (tableExists(db, table) && shapeOf(columnsOf(db, table)) !== TARGET_V191[table]) throw new Error(`the chat attachment table ${table} has an unknown shape; refusing to adopt it`);
  }
  db.exec(V191_SCHEMA);
}

/** The v191 tables as a current file holds them: each in exactly this build's shape, and an upload's identity — one per
 * device and key — enforced by SQLite itself. Null when they are; else what is wrong, in words. */
export function chatAttachmentShapeProblem(db: Database): string | null {
  for (const table of V191_TABLES) {
    if (!tableExists(db, table)) return `the chat attachment table ${table} is missing`;
    if (shapeOf(columnsOf(db, table)) !== TARGET_V191[table]) return `the chat attachment table ${table} has an unknown shape`;
  }
  if (!uniqueIndexOn(db, "companion_upload", ["device_id", "idempotency_key"])) return "the chat attachment table companion_upload has lost its upload uniqueness";
  const declared = String(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'chat_attachment'").get()?.["sql"] ?? "");
  if (!declared.includes("CHECK ((state = 'attached') = (message IS NOT NULL))") || !declared.includes("CHECK ((origin = 'phone') = (device_id IS NOT NULL))")) {
    return "the chat attachment table chat_attachment has lost its checks";
  }
  return null;
}

/**
 * v192 (ADR 0006, Slice 3 / Wave 2): `decision.answered_via`, `run_stop.requested_via` and `run_stop.resumed_via`
 * widen to admit `'phone'` so answering questions, stopping live runs, and confirming allowlisted chat cards from a
 * paired iPhone record their true provenance in SQLite. No saved row changes.
 */
export const V192_STEPS = Object.freeze(["phone-via"] as const);

const VIA_V191 = "IN ('cli','web','telegram','slack','discord','teams')";
const VIA_V192 = "IN ('cli','web','telegram','slack','discord','teams','phone')";

const DECISION_V192_INDEXES = `
CREATE INDEX IF NOT EXISTS decision_attention ON decision (run, id) WHERE state IN ('open','expired');
CREATE INDEX IF NOT EXISTS work_open_decision ON decision (run, id DESC) WHERE state <> 'answered' AND answered_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS one_open_decision_per_run ON decision (run) WHERE state IN ('open','expired');
`;

const DECISION_V192_TRIGGERS = `
CREATE TRIGGER IF NOT EXISTS ledger_decision_opened AFTER INSERT ON decision BEGIN
  INSERT INTO action_ledger(at,actor,repo,task_id,run_id,action,outcome,source) VALUES (NEW.created_at,'system',(SELECT repo FROM task_ref WHERE id = (SELECT task_ref FROM run WHERE id = NEW.run)),(SELECT external_id FROM task_ref WHERE id = (SELECT task_ref FROM run WHERE id = NEW.run)),NEW.run,'decision opened',NEW.state,'work');
END;
CREATE TRIGGER IF NOT EXISTS ledger_decision_answered AFTER UPDATE OF answered_at ON decision
WHEN NEW.answered_at IS NOT NULL AND OLD.answered_at IS NULL AND NEW.superseded_reason IS NULL BEGIN
  INSERT INTO action_ledger(at,actor,repo,task_id,run_id,action,outcome,source) VALUES (NEW.answered_at,COALESCE(NEW.answered_by,'system'),(SELECT repo FROM task_ref WHERE id = (SELECT task_ref FROM run WHERE id = NEW.run)),(SELECT external_id FROM task_ref WHERE id = (SELECT task_ref FROM run WHERE id = NEW.run)),NEW.run,'decision answered',NEW.state,'work');
END;
CREATE TRIGGER IF NOT EXISTS ledger_decision_closed AFTER UPDATE OF answered_at ON decision
WHEN NEW.answered_at IS NOT NULL AND OLD.answered_at IS NULL AND NEW.superseded_reason IS NOT NULL BEGIN
  INSERT INTO action_ledger(at,actor,repo,task_id,run_id,action,outcome,source) VALUES (NEW.answered_at,COALESCE(NEW.answered_by,'system'),(SELECT repo FROM task_ref WHERE id = (SELECT task_ref FROM run WHERE id = NEW.run)),(SELECT external_id FROM task_ref WHERE id = (SELECT task_ref FROM run WHERE id = NEW.run)),NEW.run,'decision closed',NEW.superseded_reason,'work');
END;
`;

const RUN_STOP_V192_INDEXES = `
CREATE INDEX IF NOT EXISTS run_stop_by_task ON run_stop (task_ref, requested_at DESC);
`;

function rebuildViaTable(db: Database, table: "decision" | "run_stop", expectedOccurrences: number): void {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  if (row === undefined) throw new Error(`the ${table} table is missing; refusing to widen its via check`);
  const sql = String(row["sql"]);
  const v192Count = sql.split(VIA_V192).length - 1;
  if (v192Count === expectedOccurrences) return;
  const v191Count = sql.split(VIA_V191).length - 1;
  if (v191Count !== expectedOccurrences) {
    throw new Error(`the ${table} table has an unknown shape; refusing to widen its via check`);
  }
  const sequenceBefore = tableExists(db, "sqlite_sequence")
    ? (db.prepare("SELECT name, seq FROM sqlite_sequence ORDER BY rowid").all() as { name: string; seq: number | bigint }[])
    : [];
  const temp = `${table}_v192`;
  const nextSql = sql
    .replace(new RegExp(`^CREATE\\s+TABLE\\s+(?:"${table}"|${table})(?=\\s|\\()`, "i"), `CREATE TABLE "${temp}"`)
    .replaceAll(VIA_V191, VIA_V192);
  const cols = columnsOf(db, table).map(([name]) => name).join(", ");
  db.exec(`DROP TABLE IF EXISTS "${temp}"`);
  db.exec(nextSql);
  db.exec(`INSERT INTO "${temp}" (${cols}) SELECT ${cols} FROM "${table}"`);
  db.exec(`DROP TABLE "${table}"`);
  db.exec(`ALTER TABLE "${temp}" RENAME TO "${table}"`);
  if (sequenceBefore.some(item => item.name === table)) {
    db.exec("DELETE FROM sqlite_sequence");
    const restore = db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)");
    for (const item of sequenceBefore) restore.run(item.name, typeof item.seq === "bigint" ? item.seq : BigInt(item.seq));
  } else if (tableExists(db, "sqlite_sequence")) {
    db.prepare("DELETE FROM sqlite_sequence WHERE name = ?").run(table);
  }
}

/** v192's step (called inside an IMMEDIATE transaction with foreign_keys OFF): widens decision & run_stop via checks. */
export function adoptPhoneVia(db: Database): void {
  if (phoneViaShapeProblem(db) === null) return;
  rebuildViaTable(db, "decision", 1);
  db.exec(DECISION_V192_INDEXES);
  db.exec(DECISION_V192_TRIGGERS);
  rebuildViaTable(db, "run_stop", 2);
  db.exec(RUN_STOP_V192_INDEXES);
  const broken = db.prepare("PRAGMA foreign_key_check").all();
  if (broken.length > 0) throw new Error("foreign keys did not survive the v192 phone-via rebuild");
}

const DECISION_V192_COLUMNS: Column[] = [
  ["id", "INTEGER", 0, 1], ["run", "INTEGER", 1, 0], ["urgency", "TEXT", 1, 0], ["state", "TEXT", 1, 0], ["recap", "TEXT", 1, 0], ["question", "TEXT", 1, 0],
  ["options", "TEXT", 1, 0], ["recommendation", "TEXT", 1, 0], ["assignee", "TEXT", 0, 0], ["deadline", "TEXT", 0, 0], ["created_at", "TEXT", 1, 0],
  ["answered_at", "TEXT", 0, 0], ["answered_by", "TEXT", 0, 0], ["contestant", "INTEGER", 0, 0], ["closed_reason", "TEXT", 0, 0], ["answered_via", "TEXT", 0, 0],
  ["choice", "TEXT", 0, 0], ["note", "TEXT", 0, 0], ["session_turn", "INTEGER", 0, 0], ["delivered_turn", "INTEGER", 0, 0], ["superseded_reason", "TEXT", 0, 0],
];
const DECISION_V206_COLUMNS: Column[] = [
  ["id", "INTEGER", 0, 1], ["run", "INTEGER", 1, 0], ["urgency", "TEXT", 1, 0], ["state", "TEXT", 1, 0], ["recap", "TEXT", 1, 0], ["question", "TEXT", 1, 0],
  ["options", "TEXT", 1, 0], ["recommendation", "TEXT", 1, 0], ["assignee", "TEXT", 0, 0], ["deadline", "TEXT", 0, 0], ["created_at", "TEXT", 1, 0],
  ["answered_at", "TEXT", 0, 0], ["answered_by", "TEXT", 0, 0], ["answered_via", "TEXT", 0, 0],
  ["choice", "TEXT", 0, 0], ["note", "TEXT", 0, 0], ["superseded_reason", "TEXT", 0, 0],
];
const RUN_STOP_V192_COLUMNS: Column[] = [
  ["run", "INTEGER", 0, 1], ["task_ref", "INTEGER", 1, 0], ["requested_by", "TEXT", 1, 0], ["requested_via", "TEXT", 1, 0], ["requested_at", "TEXT", 1, 0],
  ["settled_at", "TEXT", 0, 0], ["settlement", "TEXT", 0, 0], ["resumed_at", "TEXT", 0, 0], ["resumed_by", "TEXT", 0, 0], ["resumed_via", "TEXT", 0, 0],
];
/** DDL compared without whitespace or IF NOT EXISTS (SQLite keeps an object's text as it was written). */
const canonicalObject = (sql: string): string => sql.replace(/IF NOT EXISTS\s+/gi, "").replace(/\s+/g, " ").replace(/\s*([(),;])\s*/g, "$1").replace(/;$/, "").trim();
/** Every index and trigger the two tables must carry, exactly as v192 (re)makes them. */
const V192_OBJECTS: ReadonlyMap<string, string> = new Map(
  `${DECISION_V192_INDEXES}\n${RUN_STOP_V192_INDEXES}`.split(";").map(one => one.trim()).filter(one => one !== "")
    .concat(DECISION_V192_TRIGGERS.split(/END;\s*/).map(one => one.trim()).filter(one => one !== "").map(one => `${one}\nEND`))
    .map(sql => [/(?:INDEX|TRIGGER)\s+(?:IF NOT EXISTS\s+)?([a-z_]+)/i.exec(sql)![1]!, canonicalObject(sql)] as const));

/** Whether decision and run_stop carry v192's whole shape (Codex Wave 2 #7): their columns, each widened CHECK once and
 * no old one, and every index and trigger exactly as v192 makes it (uniqueness and conditions included).
 * v205 drops the redundant decision_attention index (duplicated by UNIQUE INDEX one_open_decision_per_run): on pre-v205
 * databases (where task_dispatch_state does not yet exist) decision_attention is still required; on v205+ databases
 * decision_attention is allowed to be absent (and v205's own shape validator requires its absence). */
export function phoneViaShapeProblem(db: Database): string | null {
  const decisionSql = String(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'decision'").get()?.["sql"] ?? "");
  if (decisionSql.split(VIA_V192).length - 1 !== 1 || decisionSql.includes(VIA_V191)) return "the decision table's phone via check is missing";
  const stopSql = String(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'run_stop'").get()?.["sql"] ?? "");
  if (stopSql.split(VIA_V192).length - 1 !== 2 || stopSql.includes(VIA_V191)) return "the run_stop table's phone via check is missing";
  const pastV206Decision = decisionSql.includes("IN ('scope-changed','cancelled','contestant')");
  const actualDecisionShape = shapeOf(columnsOf(db, "decision"));
  if (actualDecisionShape !== shapeOf(pastV206Decision ? DECISION_V206_COLUMNS : DECISION_V192_COLUMNS)) return "the decision table has an unknown shape";
  if (shapeOf(columnsOf(db, "run_stop")) !== shapeOf(RUN_STOP_V192_COLUMNS)) return "the run_stop table has an unknown shape";
  const pastV205 = tableExists(db, "task_dispatch_state");
  for (const [name, expected] of V192_OBJECTS) {
    const found = db.prepare("SELECT sql FROM sqlite_master WHERE type IN ('index', 'trigger') AND name = ?").get(name);
    if (found === undefined || found["sql"] === null) {
      if (pastV205 && name === "decision_attention") continue;
      return `the ${name} index or trigger is missing`;
    }
    if (canonicalObject(String(found["sql"])) !== expected) return `the ${name} index or trigger has an unknown shape`;
  }
  return null;
}

/**
 * v194: APNs push token registration for paired iOS companion devices (alert tokens and ActivityKit Live Activity tokens).
 * Tokens are sensitive device routing credentials and must NEVER be logged; they are wiped on device revocation,
 * periodic sweep, and workspace restore (ADR 0001).
 */
const V194_SCHEMA = `
CREATE TABLE IF NOT EXISTS companion_push_token (
  device_id TEXT NOT NULL,
  token_hex TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('alert', 'liveactivity')),
  activity_id TEXT NOT NULL DEFAULT '',
  sandbox INTEGER NOT NULL DEFAULT 0 CHECK (sandbox IN (0, 1)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (device_id, kind, activity_id)
);
CREATE INDEX IF NOT EXISTS idx_companion_push_token_hex ON companion_push_token (token_hex);
`;

export const V194_STEPS = Object.freeze(["companion-push-tokens"] as const);

const COMPANION_PUSH_TOKEN_V194: Column[] = [
  ["device_id", "TEXT", 1, 1],
  ["token_hex", "TEXT", 1, 0],
  ["kind", "TEXT", 1, 2],
  ["activity_id", "TEXT", 1, 3],
  ["sandbox", "INTEGER", 1, 0],
  ["updated_at", "TEXT", 1, 0],
];

const COMPANION_PUSH_TOKEN_V194_SHAPE = shapeOf(COMPANION_PUSH_TOKEN_V194);

/** v194's step: creates companion_push_token and its token lookup index. Idempotent on resume. */
export function adoptCompanionPushTokens(db: Database): void {
  if (tableExists(db, "companion_push_token") && shapeOf(columnsOf(db, "companion_push_token")) !== COMPANION_PUSH_TOKEN_V194_SHAPE) {
    throw new Error("the companion push token table companion_push_token has an unknown shape; refusing to adopt it");
  }
  db.exec(V194_SCHEMA);
}

/** Whether companion_push_token and its index match v194's exact shape. Null when valid; else a plain-English problem. */
export function companionPushTokensShapeProblem(db: Database): string | null {
  if (!tableExists(db, "companion_push_token")) return "the companion push token table companion_push_token is missing";
  if (shapeOf(columnsOf(db, "companion_push_token")) !== COMPANION_PUSH_TOKEN_V194_SHAPE) {
    return "the companion push token table companion_push_token has an unknown shape";
  }
  const declared = String(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'companion_push_token'").get()?.["sql"] ?? "");
  if (!declared.includes("CHECK (kind IN ('alert', 'liveactivity'))") || !declared.includes("CHECK (sandbox IN (0, 1))")) {
    return "the companion push token table companion_push_token has lost its checks";
  }
  const idx = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_companion_push_token_hex'").get();
  if (idx === undefined || idx["sql"] === null) return "the idx_companion_push_token_hex index is missing";
  return null;
}
