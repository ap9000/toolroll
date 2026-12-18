/**
 * v232: maintained summary columns on `lead_thread` + partial ordering index + maintenance triggers on `lead_message`.
 *
 * Eliminates the three correlated `lead_message` subqueries (`MAX(created_at)`, latest `text`, `COUNT(*)`), the
 * `EXISTS (lead_message)` probe, and the `USE TEMP B-TREE FOR ORDER BY` sort from `Store.listLeadThreads` (and the
 * `MAX(created_at)` + `EXISTS` subqueries from `pastLeadThreads` / `pastLeadThreadFor` / `replacedLeadThread`).
 *
 * Strictly additive (new columns with defaults, partial index, and triggers); existing rows are backfilled in the
 * migration transaction so `schemaShape` and row data match a fresh v232 database identically.
 */
import type { Database } from "./store.js";

export const V232_STEPS = Object.freeze(["lead-thread-summary"] as const);

export const V232_LEAD_THREAD_COLUMNS = Object.freeze([
  "message_count INTEGER NOT NULL DEFAULT 0",
  "last_message_id INTEGER",
  "last_message_at TEXT",
  "last_message_text TEXT",
] as const);

const V232_LEAD_THREAD_INDEX_DDL =
  "CREATE INDEX lead_thread_active_order ON lead_thread (approver, last_message_at DESC, id DESC) WHERE closed_at IS NULL AND message_count > 0";

/** Supports O(log N) MAX(created_at) recomputation in delete/update triggers even when many messages share a timestamp. */
const V232_LEAD_MESSAGE_CREATED_INDEX_DDL =
  "CREATE INDEX lead_message_thread_created ON lead_message (thread, created_at)";

const V232_LEAD_MESSAGE_TRIGGERS: readonly string[] = Object.freeze([
  `CREATE TRIGGER lead_message_summary_insert AFTER INSERT ON lead_message
BEGIN
  UPDATE lead_thread
  SET message_count = message_count + 1,
      last_message_at = CASE
        WHEN last_message_at IS NULL OR NEW.created_at > last_message_at THEN NEW.created_at
        ELSE last_message_at
      END,
      last_message_text = CASE
        WHEN last_message_id IS NULL OR NEW.id >= last_message_id THEN NEW.text
        ELSE last_message_text
      END,
      last_message_id = CASE
        WHEN last_message_id IS NULL OR NEW.id >= last_message_id THEN NEW.id
        ELSE last_message_id
      END
  WHERE id = NEW.thread;
END`,
  `CREATE TRIGGER lead_message_summary_update AFTER UPDATE ON lead_message
WHEN NEW.id IS NOT OLD.id OR NEW.thread IS NOT OLD.thread OR NEW.text IS NOT OLD.text OR NEW.created_at IS NOT OLD.created_at
BEGIN
  UPDATE lead_thread
  SET message_count = MAX(0, message_count - 1),
      last_message_at = CASE
        WHEN message_count <= 1 THEN NULL
        WHEN OLD.created_at = last_message_at THEN (SELECT MAX(m.created_at) FROM lead_message m WHERE m.thread = OLD.thread)
        ELSE last_message_at
      END,
      last_message_id = CASE
        WHEN message_count <= 1 THEN NULL
        WHEN OLD.id = last_message_id THEN (SELECT MAX(m.id) FROM lead_message m WHERE m.thread = OLD.thread)
        ELSE last_message_id
      END,
      last_message_text = CASE
        WHEN message_count <= 1 THEN NULL
        WHEN OLD.id = last_message_id THEN (SELECT m.text FROM lead_message m WHERE m.thread = OLD.thread ORDER BY m.id DESC LIMIT 1)
        ELSE last_message_text
      END
  WHERE id = OLD.thread AND NEW.thread != OLD.thread;
  UPDATE lead_thread
  SET message_count = CASE
        WHEN NEW.thread != OLD.thread THEN message_count + 1
        ELSE message_count
      END,
      last_message_at = CASE
        WHEN NEW.thread != OLD.thread THEN CASE
          WHEN last_message_at IS NULL OR NEW.created_at > last_message_at THEN NEW.created_at
          ELSE last_message_at
        END
        WHEN NEW.created_at != OLD.created_at THEN (SELECT MAX(m.created_at) FROM lead_message m WHERE m.thread = NEW.thread)
        ELSE last_message_at
      END,
      last_message_text = CASE
        WHEN NEW.thread != OLD.thread THEN CASE
          WHEN last_message_id IS NULL OR NEW.id >= last_message_id THEN NEW.text
          ELSE last_message_text
        END
        WHEN NEW.id != OLD.id THEN (SELECT m.text FROM lead_message m WHERE m.thread = NEW.thread ORDER BY m.id DESC LIMIT 1)
        WHEN last_message_id = NEW.id THEN NEW.text
        ELSE last_message_text
      END,
      last_message_id = CASE
        WHEN NEW.thread != OLD.thread THEN CASE
          WHEN last_message_id IS NULL OR NEW.id >= last_message_id THEN NEW.id
          ELSE last_message_id
        END
        WHEN NEW.id != OLD.id THEN (SELECT MAX(m.id) FROM lead_message m WHERE m.thread = NEW.thread)
        ELSE last_message_id
      END
  WHERE id = NEW.thread;
END`,
  `CREATE TRIGGER lead_message_summary_delete AFTER DELETE ON lead_message
BEGIN
  UPDATE lead_thread
  SET message_count = MAX(0, message_count - 1),
      last_message_at = CASE
        WHEN message_count <= 1 THEN NULL
        WHEN OLD.created_at = last_message_at THEN (SELECT MAX(m.created_at) FROM lead_message m WHERE m.thread = OLD.thread)
        ELSE last_message_at
      END,
      last_message_id = CASE
        WHEN message_count <= 1 THEN NULL
        WHEN OLD.id = last_message_id THEN (SELECT MAX(m.id) FROM lead_message m WHERE m.thread = OLD.thread)
        ELSE last_message_id
      END,
      last_message_text = CASE
        WHEN message_count <= 1 THEN NULL
        WHEN OLD.id = last_message_id THEN (SELECT m.text FROM lead_message m WHERE m.thread = OLD.thread ORDER BY m.id DESC LIMIT 1)
        ELSE last_message_text
      END
  WHERE id = OLD.thread;
END`,
]);

export const V232_ALL_ADDED_DDL: readonly string[] = Object.freeze([
  V232_LEAD_THREAD_INDEX_DDL,
  V232_LEAD_MESSAGE_CREATED_INDEX_DDL,
  ...V232_LEAD_MESSAGE_TRIGGERS,
]);

const EXPECTED_OBJECTS: readonly (readonly [type: "index" | "trigger", name: string, ddl: string])[] = [
  ["index", "lead_thread_active_order", V232_LEAD_THREAD_INDEX_DDL],
  ["index", "lead_message_thread_created", V232_LEAD_MESSAGE_CREATED_INDEX_DDL],
  ["trigger", "lead_message_summary_insert", V232_LEAD_MESSAGE_TRIGGERS[0]!],
  ["trigger", "lead_message_summary_update", V232_LEAD_MESSAGE_TRIGGERS[1]!],
  ["trigger", "lead_message_summary_delete", V232_LEAD_MESSAGE_TRIGGERS[2]!],
];

const EXPECTED_COLUMNS: readonly (readonly [name: string, type: string, notnull: number, dflt: string | null])[] = [
  ["message_count", "INTEGER", 1, "0"],
  ["last_message_id", "INTEGER", 0, null],
  ["last_message_at", "TEXT", 0, null],
  ["last_message_text", "TEXT", 0, null],
];

export function leadThreadSummaryShapeProblem(db: Database): string | null {
  const columns = db.prepare("PRAGMA table_info(lead_thread)").all();
  for (const [name, type, notnull, dflt] of EXPECTED_COLUMNS) {
    const existing = columns.find(row => row["name"] === name);
    if (existing === undefined) return `lead_thread is missing ${name}`;
    const dfltValue = existing["dflt_value"] === null || existing["dflt_value"] === undefined ? null : String(existing["dflt_value"]);
    if (existing["type"] !== type || existing["notnull"] !== notnull || dfltValue !== dflt) {
      return `lead_thread.${name} has an unknown shape`;
    }
  }
  for (const [type, name, ddl] of EXPECTED_OBJECTS) {
    const row = db.prepare("SELECT type, sql FROM sqlite_master WHERE name = ?").get(name);
    if (row === undefined) return `${type} ${name} is missing`;
    if (row["type"] !== type || String(row["sql"]) !== ddl) return `${type} ${name} has an unknown shape`;
  }
  return null;
}

export function adoptLeadThreadSummary(db: Database): void {
  const columns = db.prepare("PRAGMA table_info(lead_thread)").all();
  const names = new Set(columns.map(row => String(row["name"])));
  for (const column of V232_LEAD_THREAD_COLUMNS) {
    const name = column.split(" ")[0]!;
    if (!names.has(name)) db.exec(`ALTER TABLE "lead_thread" ADD COLUMN ${column}`);
  }
  for (const [, name, ddl] of EXPECTED_OBJECTS) {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(name) === undefined) {
      db.exec(ddl);
    }
  }
  // Backfill every existing thread from its saved messages (idempotent).
  db.exec(`UPDATE lead_thread
    SET message_count = COALESCE((SELECT COUNT(*) FROM lead_message m WHERE m.thread = lead_thread.id), 0),
        last_message_id = (SELECT MAX(m.id) FROM lead_message m WHERE m.thread = lead_thread.id),
        last_message_at = (SELECT MAX(m.created_at) FROM lead_message m WHERE m.thread = lead_thread.id),
        last_message_text = (SELECT m.text FROM lead_message m WHERE m.thread = lead_thread.id ORDER BY m.id DESC LIMIT 1)`);
}
