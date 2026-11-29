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

export const V187_SCHEMA = `
CREATE TABLE IF NOT EXISTS companion_access (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  changed_by TEXT NOT NULL,
  changed_at TEXT NOT NULL,
  hosted_relay TEXT,
  direct_port INTEGER
);
CREATE TABLE IF NOT EXISTS companion_host_keys (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  noise_static_priv TEXT NOT NULL,
  noise_static_pub TEXT NOT NULL,
  relay_priv TEXT NOT NULL,
  relay_pub TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS companion_paired_device (
  device_id TEXT PRIMARY KEY,
  account_name TEXT NOT NULL,
  device_name TEXT NOT NULL,
  phone_static_pub TEXT NOT NULL,
  device_relay_pub TEXT NOT NULL,
  device_psk TEXT NOT NULL,
  recovery_generation TEXT NOT NULL,
  account_generation INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  activated_at TEXT,
  last_seen_at TEXT,
  revoked_at TEXT,
  revoked_reason TEXT CHECK (revoked_reason IS NULL OR revoked_reason IN ('removed', 'password_changed', 'access_changed', 'restored', 'migration', 'contested', 'pairing_failed')),
  CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL))
);
`;

/** The v187 migration's steps, in order (a test seam may stop at each; it runs inside the step's transaction). */
export const V187_STEPS = Object.freeze(["companion"] as const);

/** v187's tables, as a current file holds them. */
export const V187_TABLES = Object.freeze(["companion_access", "companion_host_keys", "companion_paired_device"] as const);

/** Tables builds before v187 made and v187 removes (no code reads them). */
export const V187_DROPPED_TABLES = Object.freeze(["companion_push_token", "companion_idempotency"] as const);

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
const ACCESS_LEGACY = [shapeOf(ACCESS_BASE), shapeOf([...ACCESS_BASE, ["hosted_relay", "TEXT", 0, 0]])];

const HOST_KEYS_V187: Column[] = [["singleton", "INTEGER", 0, 1], ["noise_static_priv", "TEXT", 1, 0], ["noise_static_pub", "TEXT", 1, 0],
  ["relay_priv", "TEXT", 1, 0], ["relay_pub", "TEXT", 1, 0], ["machine_id", "TEXT", 1, 0], ["created_at", "TEXT", 1, 0]];
const HOST_KEYS_LEGACY = shapeOf([...HOST_KEYS_V187.slice(0, 6), ["relay_url", "TEXT", 1, 0], ["created_at", "TEXT", 1, 0]]);

const DEVICE_V187: Column[] = [["device_id", "TEXT", 0, 1], ["account_name", "TEXT", 1, 0], ["device_name", "TEXT", 1, 0], ["phone_static_pub", "TEXT", 1, 0],
  ["device_relay_pub", "TEXT", 1, 0], ["device_psk", "TEXT", 1, 0], ["recovery_generation", "TEXT", 1, 0], ["account_generation", "INTEGER", 1, 0],
  ["created_at", "TEXT", 1, 0], ["activated_at", "TEXT", 0, 0], ["last_seen_at", "TEXT", 0, 0], ["revoked_at", "TEXT", 0, 0], ["revoked_reason", "TEXT", 0, 0]];
const DEVICE_LEGACY_BASE: Column[] = [["device_id", "TEXT", 0, 1], ["account_name", "TEXT", 1, 0], ["device_name", "TEXT", 1, 0], ["phone_static_pub", "TEXT", 1, 0],
  ["device_relay_pub", "TEXT", 1, 0], ["device_psk", "TEXT", 1, 0], ["next_device_psk", "TEXT", 0, 0], ["psk_version", "INTEGER", 1, 0],
  ["recovery_generation", "TEXT", 1, 0], ["created_at", "TEXT", 1, 0], ["last_seen_at", "TEXT", 0, 0], ["revoked_at", "TEXT", 0, 0]];
/** companion_paired_device as builds before v187 made it: without, then with, the account's credential generation. */
const DEVICE_LEGACY = { base: shapeOf(DEVICE_LEGACY_BASE), generation: shapeOf([...DEVICE_LEGACY_BASE, ["account_generation", "INTEGER", 0, 0]]) };

const DROPPED_SHAPES: Record<(typeof V187_DROPPED_TABLES)[number], string> = {
  companion_push_token: shapeOf([["device_id", "TEXT", 0, 1], ["apns_token", "TEXT", 1, 0], ["p256dh", "TEXT", 1, 0], ["auth_secret", "TEXT", 1, 0],
    ["include_titles", "INTEGER", 1, 0], ["updated_at", "TEXT", 1, 0]]),
  companion_idempotency: shapeOf([["device_id", "TEXT", 1, 1], ["idempotency_key", "TEXT", 1, 2], ["method", "TEXT", 1, 0], ["request_hash", "TEXT", 1, 0],
    ["state", "TEXT", 1, 0], ["outcome_json", "TEXT", 0, 0], ["updated_at", "TEXT", 1, 0]]),
};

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

/** One rebuild: the table under a temporary name in its v187 shape, every row copied (its rowid carried, so the
 * update's history check finds the same rows), the old one dropped and the new one renamed into place. */
function rebuild(db: Database, table: string, ddl: string, columns: readonly string[], select: readonly string[]): void {
  const next = `${table}_v187`;
  db.exec(`DROP TABLE IF EXISTS ${next}`);
  db.exec(ddl.replace(`CREATE TABLE IF NOT EXISTS ${table} (`, `CREATE TABLE ${next} (`));
  db.exec(`INSERT INTO ${next} (rowid, ${columns.join(", ")}) SELECT rowid, ${select.join(", ")} FROM ${table}`);
  db.exec(`DROP TABLE ${table}`);
  db.exec(`ALTER TABLE ${next} RENAME TO ${table}`);
}

const ddlOf = (table: string): string => {
  const statement = V187_SCHEMA.split(/;\s*\n/).map(one => one.trim()).find(one => one.startsWith(`CREATE TABLE IF NOT EXISTS ${table} (`));
  if (statement === undefined) throw new Error(`no v187 DDL for ${table}`);
  return statement;
};

/**
 * Carries the ad hoc companion tables of builds before v187 into the v187 shape, then makes whatever is missing.
 * Idempotent: a table already in its v187 shape is left alone. Throws (the caller rolls the step back) on a shape it
 * can't name.
 *
 * - companion_access: the approved relay and the direct port are added (saved rows read none).
 * - companion_host_keys: copied verbatim, without the never-read relay_url.
 * - companion_paired_device: every row copied, activated as of when it was paired; PSK-rotation columns that were never
 *   used are dropped. A row with no credential generation (paired before generations were kept) is kept but retired
 *   ('migration'): it can't be proved to belong to the account as it stands now — fail closed. An already-retired row
 *   keeps its time, as 'removed'.
 * - companion_push_token, companion_idempotency: dropped (nothing reads them).
 */
export function adoptLegacyCompanion(db: Database, now: Date): void {
  if (tableExists(db, "companion_access")) {
    const shape = shapeOf(columnsOf(db, "companion_access"));
    if (shape !== TARGET.companion_access) {
      if (!ACCESS_LEGACY.includes(shape)) throw new Error("the phone access table companion_access has an unknown shape; refusing to adopt it");
      if (!columnsOf(db, "companion_access").some(([name]) => name === "hosted_relay")) db.exec("ALTER TABLE companion_access ADD COLUMN hosted_relay TEXT");
      db.exec("ALTER TABLE companion_access ADD COLUMN direct_port INTEGER");
    }
  }
  if (tableExists(db, "companion_host_keys")) {
    const shape = shapeOf(columnsOf(db, "companion_host_keys"));
    if (shape !== TARGET.companion_host_keys) {
      if (shape !== HOST_KEYS_LEGACY) throw new Error("the phone access table companion_host_keys has an unknown shape; refusing to adopt it");
      const columns = HOST_KEYS_V187.map(([name]) => name);
      rebuild(db, "companion_host_keys", ddlOf("companion_host_keys"), columns, columns);
    }
  }
  if (tableExists(db, "companion_paired_device")) {
    const shape = shapeOf(columnsOf(db, "companion_paired_device"));
    if (shape !== TARGET.companion_paired_device) {
      if (shape !== DEVICE_LEGACY.base && shape !== DEVICE_LEGACY.generation) {
        throw new Error("the phone access table companion_paired_device has an unknown shape; refusing to adopt it");
      }
      const generation = shape === DEVICE_LEGACY.generation ? "account_generation" : "NULL";
      const stamp = `'${now.toISOString()}'`;
      const columns = DEVICE_V187.map(([name]) => name);
      const select = columns.map(name => {
        switch (name) {
          // -1 is no account's generation: a row without one stands for nobody (it is retired below anyway).
          case "account_generation": return `COALESCE(${generation}, -1)`;
          case "activated_at": return "created_at";
          case "revoked_at": return `CASE WHEN revoked_at IS NOT NULL THEN revoked_at WHEN ${generation} IS NULL THEN ${stamp} ELSE NULL END`;
          case "revoked_reason": return `CASE WHEN revoked_at IS NOT NULL THEN 'removed' WHEN ${generation} IS NULL THEN 'migration' ELSE NULL END`;
          default: return name;
        }
      });
      rebuild(db, "companion_paired_device", ddlOf("companion_paired_device"), columns, select);
    }
  }
  for (const table of V187_DROPPED_TABLES) {
    if (!tableExists(db, table)) continue;
    if (shapeOf(columnsOf(db, table)) !== DROPPED_SHAPES[table]) throw new Error(`the retired phone access table ${table} has an unknown shape; refusing to drop it`);
    db.exec(`DROP TABLE ${table}`);
  }
  db.exec(V187_SCHEMA);
}

/**
 * v188 (ADR 0005 / Gate 2): WebAuthn Passkeys for phone approvals, single-use verb-specific challenges, and
 * mutation idempotency tracking. All three tables are wiped unconditionally on backup restore (ADR 0001).
 */
export const V188_SCHEMA = `
CREATE TABLE IF NOT EXISTS account_passkeys (
  credential_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  account_name TEXT NOT NULL,
  user_handle TEXT NOT NULL,
  public_key_spki TEXT NOT NULL,
  sign_count INTEGER NOT NULL CHECK (sign_count >= 0),
  label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  recovery_generation TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_account_passkeys_owner ON account_passkeys (workspace_id, account_name, recovery_generation);
CREATE TABLE IF NOT EXISTS passkey_challenges (
  challenge TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('register', 'approve', 'accept', 'land', 'ship', 'unlock')),
  workspace_id TEXT NOT NULL,
  account_name TEXT NOT NULL,
  device_id TEXT NOT NULL,
  recovery_generation TEXT NOT NULL,
  binding_json TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_passkey_challenges_expires ON passkey_challenges (expires_at);
CREATE TABLE IF NOT EXISTS device_idempotency (
  device_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  method TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('in_flight', 'completed', 'unknown')),
  outcome_json TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (device_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_device_idempotency_updated ON device_idempotency (device_id, state, updated_at);
CREATE TABLE IF NOT EXISTS passkey_approval_policy (
  scope TEXT PRIMARY KEY,
  required INTEGER NOT NULL CHECK (required IN (0, 1)),
  window_minutes INTEGER NOT NULL DEFAULT 15 CHECK (window_minutes IN (0, 15, 60))
);
`;

export const V188_STEPS = Object.freeze(["companion-passkey"] as const);
export const V188_TABLES = Object.freeze(["account_passkeys", "passkey_challenges", "device_idempotency", "passkey_approval_policy"] as const);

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
export const V189_LEAD_QUEUE_ORIGIN = "origin TEXT NOT NULL DEFAULT 'console' CHECK (origin IN ('console', 'phone'))";
export const V189_SCHEMA = `
CREATE TABLE IF NOT EXISTS companion_chat_origin (
  message INTEGER PRIMARY KEY,
  device_id TEXT NOT NULL,
  account TEXT NOT NULL,
  account_generation INTEGER NOT NULL,
  workspace_id TEXT NOT NULL,
  recovery_generation TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  session INTEGER NOT NULL,
  thread INTEGER NOT NULL,
  thread_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (device_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_companion_chat_origin_account ON companion_chat_origin (account, created_at);
`;

export const V189_STEPS = Object.freeze(["companion-chat-origin"] as const);
export const V189_TABLES = Object.freeze(["companion_chat_origin"] as const);

const CHAT_ORIGIN_V189: Column[] = [
  ["message", "INTEGER", 0, 1], ["device_id", "TEXT", 1, 0], ["account", "TEXT", 1, 0], ["account_generation", "INTEGER", 1, 0],
  ["workspace_id", "TEXT", 1, 0], ["recovery_generation", "TEXT", 1, 0], ["idempotency_key", "TEXT", 1, 0], ["request_hash", "TEXT", 1, 0],
  ["session", "INTEGER", 1, 0], ["thread", "INTEGER", 1, 0], ["thread_key", "TEXT", 1, 0], ["created_at", "TEXT", 1, 0],
];

/**
 * v189's step: lead_queue gains `origin` (every saved row is a console send: they all predate phone chat) and
 * companion_chat_origin is made. Idempotent: a column or table already here (a resumed epoch) must be exactly this shape.
 */
export function adoptCompanionChatOrigin(db: Database): void {
  const queue = columnsOf(db, "lead_queue");
  if (queue.length === 0) throw new Error("the lead queue table lead_queue is missing; refusing to add phone origins");
  if (!queue.some(([name]) => name === "origin")) db.exec(`ALTER TABLE lead_queue ADD COLUMN ${V189_LEAD_QUEUE_ORIGIN}`);
  db.exec(V189_SCHEMA);
}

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
export const V191_SCHEMA = `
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
 * no old one, and every index and trigger exactly as v192 makes it (uniqueness and conditions included). */
export function phoneViaShapeProblem(db: Database): string | null {
  const decisionSql = String(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'decision'").get()?.["sql"] ?? "");
  if (decisionSql.split(VIA_V192).length - 1 !== 1 || decisionSql.includes(VIA_V191)) return "the decision table's phone via check is missing";
  const stopSql = String(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'run_stop'").get()?.["sql"] ?? "");
  if (stopSql.split(VIA_V192).length - 1 !== 2 || stopSql.includes(VIA_V191)) return "the run_stop table's phone via check is missing";
  if (shapeOf(columnsOf(db, "decision")) !== shapeOf(DECISION_V192_COLUMNS)) return "the decision table has an unknown shape";
  if (shapeOf(columnsOf(db, "run_stop")) !== shapeOf(RUN_STOP_V192_COLUMNS)) return "the run_stop table has an unknown shape";
  for (const [name, expected] of V192_OBJECTS) {
    const found = db.prepare("SELECT sql FROM sqlite_master WHERE type IN ('index', 'trigger') AND name = ?").get(name);
    if (found === undefined || found["sql"] === null) return `the ${name} index or trigger is missing`;
    if (canonicalObject(String(found["sql"])) !== expected) return `the ${name} index or trigger has an unknown shape`;
  }
  return null;
}
