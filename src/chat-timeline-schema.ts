/**
 * v226: the Chat v2 timeline's own facts (docs/plans: unified/chat-v2.md §2, slice V2-A1).
 *
 * Messages stay where they are (lead_message, team_message, direct_chat_turn); these tables add what the one timeline
 * needs and key every row by the canonical `thread_key` / `message_key` text (src/chat-v2/keys.ts). Strictly additive
 * and update-safe. `thread_aside` is disjoint from every model, memory, search and queue reader by construction: only
 * src/chat-v2/timeline.ts projects it, for people.
 */
import { tableSql } from "./acp-providers-schema.js";
import type { Database } from "./store.js";

export const V226_STEPS = Object.freeze(["chat-timeline"] as const);

/** The chat apps a mirrored message or an inbound aside can come from. */
export const CHAT_V2_APP_ORIGINS = ["telegram", "slack", "discord", "teams"] as const;
/** Where an aside was typed: a Toolroll surface or a chat app. */
export const ASIDE_ORIGINS = ["console", "phone", "mac", "tui", ...CHAT_V2_APP_ORIGINS] as const;

const V226_THREAD_ASIDE_DDL = `CREATE TABLE thread_aside (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_key   TEXT NOT NULL,
  account      TEXT NOT NULL,
  text         TEXT NOT NULL,
  blocks_json  TEXT,
  reply_to_key TEXT,
  origin       TEXT NOT NULL CHECK (origin IN ('console','phone','mac','tui','telegram','slack','discord','teams')),
  created_at   TEXT NOT NULL
)`;
const V226_THREAD_ASIDE_IDX = "CREATE INDEX thread_aside_thread ON thread_aside (thread_key, created_at, id)";

/** An aside's files live apart from chat_attachment, so no attachment reader can reach them. */
const V226_ASIDE_ATTACHMENT_DDL = `CREATE TABLE aside_attachment (
  id         TEXT PRIMARY KEY,
  aside      INTEGER NOT NULL REFERENCES thread_aside(id) ON DELETE CASCADE,
  mime       TEXT NOT NULL,
  bytes      INTEGER NOT NULL CHECK (bytes > 0),
  sha256     TEXT NOT NULL,
  filename   TEXT NOT NULL,
  created_at TEXT NOT NULL
)`;
const V226_ASIDE_ATTACHMENT_IDX = "CREATE INDEX aside_attachment_aside ON aside_attachment (aside)";

/** The lead's living status or digest message, one per lead per thread, edited in place. */
const V226_THREAD_PIN_DDL = `CREATE TABLE thread_pin (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_key   TEXT NOT NULL,
  pin_kind     TEXT NOT NULL CHECK (pin_kind IN ('status','digest')),
  lead         TEXT,
  message_key  TEXT,
  text         TEXT NOT NULL,
  revision     INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at   TEXT NOT NULL,
  refreshed_at TEXT NOT NULL
)`;
const V226_THREAD_PIN_ONE_IDX = "CREATE UNIQUE INDEX thread_pin_one ON thread_pin (thread_key, pin_kind, COALESCE(lead, ''))";

/** Places a task decision, chat proposal, lead question or ACP request under the message that asked it. */
const V226_DECISION_ANCHOR_DDL = `CREATE TABLE decision_anchor (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  kind              TEXT NOT NULL CHECK (kind IN ('decision','proposal','lead_ask','acp_request')),
  ref               TEXT NOT NULL,
  thread_key        TEXT NOT NULL,
  under_message_key TEXT,
  created_at        TEXT NOT NULL,
  dismissed_at      TEXT,
  dismissed_by      TEXT,
  CHECK ((dismissed_at IS NULL) = (dismissed_by IS NULL)),
  UNIQUE (kind, ref)
)`;
const V226_DECISION_ANCHOR_IDX = "CREATE INDEX decision_anchor_thread ON decision_anchor (thread_key, created_at, id)";

/** Our message ids against a chat app's, both directions. */
const V226_CHAT_EXTERNAL_REF_DDL = `CREATE TABLE chat_external_ref (
  provider        TEXT NOT NULL CHECK (provider IN ('telegram','slack','discord','teams')),
  installation    TEXT NOT NULL,
  channel         TEXT NOT NULL,
  external_msg_id TEXT NOT NULL,
  thread_key      TEXT NOT NULL,
  message_key     TEXT NOT NULL,
  direction       TEXT NOT NULL CHECK (direction IN ('in','out')),
  created_at      TEXT NOT NULL,
  PRIMARY KEY (provider, installation, channel, external_msg_id)
)`;
const V226_CHAT_EXTERNAL_REF_IDX = "CREATE INDEX chat_external_ref_message ON chat_external_ref (message_key)";

/** A Needs-you answer saved for later ("Save & next"); approvals are never saved here (chat-v2.md M3). */
const V226_TRAY_DRAFT_DDL = `CREATE TABLE tray_draft (
  account      TEXT NOT NULL,
  need_id      TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  terms_digest TEXT,
  updated_at   TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  PRIMARY KEY (account, need_id)
)`;

/** Where each person has read to; `last_read_at` is that item's timeline position, so the mark survives its removal. */
const V226_THREAD_READ_DDL = `CREATE TABLE thread_read (
  thread_key    TEXT NOT NULL,
  account       TEXT NOT NULL,
  last_read_key TEXT NOT NULL,
  last_read_at  TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (thread_key, account)
)`;

/** All / Mentions & Needs you / Muted per person per thread, optionally until a time. */
const V226_THREAD_NOTIFY_DDL = `CREATE TABLE thread_notify (
  thread_key TEXT NOT NULL,
  account    TEXT NOT NULL,
  level      TEXT NOT NULL CHECK (level IN ('all','mentions','muted')),
  until      TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (thread_key, account)
)`;

export const V226_ALL_ADDED_DDL = Object.freeze([
  V226_THREAD_ASIDE_DDL,
  V226_THREAD_ASIDE_IDX,
  V226_ASIDE_ATTACHMENT_DDL,
  V226_ASIDE_ATTACHMENT_IDX,
  V226_THREAD_PIN_DDL,
  V226_THREAD_PIN_ONE_IDX,
  V226_DECISION_ANCHOR_DDL,
  V226_DECISION_ANCHOR_IDX,
  V226_CHAT_EXTERNAL_REF_DDL,
  V226_CHAT_EXTERNAL_REF_IDX,
  V226_TRAY_DRAFT_DDL,
  V226_THREAD_READ_DDL,
  V226_THREAD_NOTIFY_DDL,
] as const);

/** Every table this migration adds, parents before children. */
export const CHAT_V2_TABLES = Object.freeze(["thread_aside", "aside_attachment", "thread_pin", "decision_anchor", "chat_external_ref", "tray_draft", "thread_read", "thread_notify"] as const);

const canonical = (sql: string) => sql.replace(/\s+/g, " ").trim();
const nameOf = (ddl: string): string => /^CREATE (?:UNIQUE )?(?:TABLE|INDEX) (\S+)/.exec(ddl)![1]!;
const isIndex = (ddl: string): boolean => /^CREATE (?:UNIQUE )?INDEX /.test(ddl);
const indexSql = (db: Database, name: string): string | null => {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(name);
  return typeof row?.["sql"] === "string" ? row["sql"] : null;
};

export function chatTimelineShapeProblem(db: Database): string | null {
  for (const ddl of V226_ALL_ADDED_DDL) {
    const name = nameOf(ddl);
    const found = isIndex(ddl) ? indexSql(db, name) : tableSql(db, name);
    if (found === null || canonical(found) !== canonical(ddl)) return `${name} is missing or has an unknown shape`;
  }
  return null;
}

export function adoptChatTimeline(db: Database): void {
  for (const ddl of V226_ALL_ADDED_DDL) {
    const name = nameOf(ddl);
    if ((isIndex(ddl) ? indexSql(db, name) : tableSql(db, name)) === null) db.exec(ddl);
  }
}
