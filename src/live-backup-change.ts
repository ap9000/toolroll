/**
 * What the continuous copy (live-backup.ts) copies for: a change marker, and which check each copy passed.
 *
 * A copy is made only when the database changed since the copy that covers it (docs: database plan S3, Codex review
 * item 14). The marker is computed in one read transaction, by the same code on the live database and on a finished
 * copy, so the marker saved for a copy is the copy's own (bound to the snapshot, never a later revision):
 *
 * - the schema as written (every CREATE in sqlite_master) and user_version: any DDL, by anyone;
 * - the exact rows of every table the workspace revision never moves for (EXACT: its omitted tables, and a chat
 *   worker's poll cursor) less their liveness columns — delivery receipts, chat message refs, cursors, the revision
 *   itself;
 * - for every other table: its row count, its highest rowid and, per column, the total length of its values (less
 *   liveness columns, LIVENESS_COLUMNS); and for every table and index, its b-tree's shape from dbstat (pages, cells,
 *   payload and free bytes). This is the net for writers that bypass the Store's revision tracking: a row added or
 *   removed, a new rowid, or any value whose length changed in any column is seen.
 *
 * Left out on purpose (LIVE_ONLY): bookkeeping that is never restore content — the continuous copy's own record,
 * service heartbeats, latency timelines, who is watching an agent, and the derived run-efficiency cache. So the copy's
 * own writes never call for another copy.
 *
 * Honest limit: every write through the Store moves the workspace revision, which the marker reads exactly. A change
 * by a writer that bypasses the Store's revision tracking (a raw connection, a script, sqlite3 by hand) is seen only
 * when it changes a count, a rowid, a column's total length or a b-tree's shape; one that doesn't (a value rewritten
 * with another of the same length, or rows swapped for others of the same lengths under the same rowids) may wait for
 * the daily copy, which is made with the full integrity check whatever the marker says (LIVE_FULL_CHECK_EVERY_MS).
 *
 * Checks: each copy passes SQLite's quick_check; the first copy of each day (and the first after the full check is a
 * day old) passes the full integrity_check instead, which also checks UNIQUE constraints and that every index matches
 * its table. A quick-checked copy is named `*.quick.db`, so its name says which check it passed, and it is never the
 * recorded latest copy (live_backup.latest_*), which builds before change-only copies trust as fully checked for a
 * deploy; only a fully checked copy is recorded (live-backup.ts noteQuickCopy).
 */
import { Worker } from "node:worker_threads";
import { withoutLeadTokenEnv } from "./names.js";

/** A copy's check: SQLite's full integrity_check, or its quick_check. */
export type LiveCheck = "integrity" | "quick";

/** The full integrity check (and a copy whatever the marker says) at least this often. */
export const LIVE_FULL_CHECK_EVERY_MS = 86_400_000;

/** A quick-checked copy's name ends so; a copy named plain `.db` passed the full integrity check (as every copy did
 * before change-only copies). */
export const QUICK_SUFFIX = ".quick.db";

/** Which check a copy passed, from its name. */
export function liveCheckOf(file: string): LiveCheck {
  return file.endsWith(QUICK_SUFFIX) ? "quick" : "integrity";
}

/** Tables whose every write is bookkeeping, never restore content: left out of the marker whole. */
const LIVE_ONLY_TABLES: readonly string[] = Object.freeze(["live_backup", "service_lifecycle", "latency_timeline", "agent_view", "run_efficiency"]);

/** Columns rewritten in place as liveness (heartbeats, lease expiries, watch ticks, sign-in times): left out of the
 * per-column lengths, so a beat never calls for a copy. The same columns workspace-revision.ts calls quiet and the
 * deploy's comparison calls liveness (scripts/deploy-phases.mjs LIVENESS_ROWS). */
const LIVENESS_COLUMNS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  runner: ["heartbeat_at"], claim: ["heartbeat_at", "expires_at"], watch_lease: ["heartbeat_at", "expires_at"], watch_episode: ["ticks"],
  provider_readiness: ["observed_at"], web_session: ["last_seen"], backup_lease: ["holder", "held_until"],
});

/** Tables the workspace revision never moves for, read row for row, less their liveness columns. sqlite_sequence
 * leaves out the LIVE_ONLY tables' counters. */
const EXACT_TABLES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  schema_version: [], service_cursor: [], wake: [], sqlite_sequence: [],
  notification_delivery: [], push_delivery: [], chat_message_ref: [], team_read: [], team_request: [],
  // A chat worker's lease and rate-limit wait are liveness; its poll cursor is not.
  chat_runtime: ["owner", "lease_until", "generation", "heartbeat", "retry_at"],
});

/** The marker as plain JavaScript, for the copy threads (eval workers: no loader). `db` is a node:sqlite
 * DatabaseSync, `crypto` node:crypto. Reads only, in one read transaction. */
export const MARKER_SOURCE = `
function backupMarker(db, crypto) {
  const LIVE_ONLY = new Set(${JSON.stringify(LIVE_ONLY_TABLES)});
  const EXACT = ${JSON.stringify(EXACT_TABLES)};
  const LIVENESS = ${JSON.stringify(LIVENESS_COLUMNS)};
  const quote = name => '"' + String(name).replaceAll('"', '""') + '"';
  const plain = (key, value) => typeof value === "bigint" ? String(value) : value instanceof Uint8Array ? Buffer.from(value).toString("base64") : value;
  const hash = crypto.createHash("sha256");
  const put = (...parts) => { hash.update(JSON.stringify(parts, plain)); hash.update("\\n"); };
  db.exec("BEGIN");
  try {
    // The schema itself, not its cookie: an online backup doesn't carry the cookie over, and the marker must read the
    // same on the copy as on the database it copied.
    put("user_version", db.prepare("PRAGMA user_version").get().user_version);
    for (const one of db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all()) put("schema", one.type, one.name, one.tbl_name, one.sql);
    const objects = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('table', 'index') ORDER BY name").all();
    const owner = new Map(objects.map(one => [one.name, one.tbl_name]));
    const tables = new Set(objects.filter(one => one.type === "table").map(one => one.name));
    for (const table of Object.keys(EXACT).sort()) {
      if (!tables.has(table)) { put("absent", table); continue; }
      const columns = db.prepare("PRAGMA table_info(" + quote(table) + ")").all().map(row => row.name).filter(column => !EXACT[table].includes(column));
      const rows = db.prepare("SELECT " + columns.map(quote).join(", ") + " FROM " + quote(table) + " ORDER BY rowid");
      rows.setReturnArrays?.(true);
      put("rows", table, columns);
      for (const row of rows.iterate()) {
        if (table === "sqlite_sequence" && LIVE_ONLY.has(Array.isArray(row) ? row[0] : row.name)) continue;
        put(row);
      }
    }
    // Every other real table: rows, highest rowid, and each column's total length (liveness columns aside).
    for (const one of objects) {
      if (one.type !== "table" || one.name.startsWith("sqlite_") || LIVE_ONLY.has(one.name) || Object.hasOwn(EXACT, one.name)) continue;
      if (/^CREATE\\s+VIRTUAL\\b/i.test(one.sql ?? "")) continue; // its shadow tables are real tables, read here
      const skip = LIVENESS[one.name] ?? [];
      const columns = db.prepare("PRAGMA table_info(" + quote(one.name) + ")").all().map(row => row.name).filter(column => !skip.includes(column));
      const rowid = !/WITHOUT\\s+ROWID/i.test(one.sql ?? "");
      const parts = ["count(*)", rowid ? "max(rowid)" : "NULL", ...columns.map(column => "total(length(" + quote(column) + "))")];
      const totals = db.prepare("SELECT " + parts.join(", ") + " FROM " + quote(one.name));
      totals.setReturnArrays?.(true);
      put("table", one.name, columns, totals.get());
    }
    for (const tree of db.prepare("SELECT name, pageno, ncell, payload, unused FROM dbstat WHERE aggregate = TRUE ORDER BY name").all()) {
      const table = owner.get(tree.name) ?? tree.name;
      if (LIVE_ONLY.has(table) || Object.hasOwn(EXACT, table)) continue;
      put("tree", tree.name, tree.pageno, tree.ncell, tree.payload, tree.unused);
    }
  } finally { db.exec("COMMIT"); }
  return hash.digest("hex");
}
`;

const MARKER_THREAD = `
const { workerData, parentPort } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const crypto = require("node:crypto");
${MARKER_SOURCE}
try {
  const db = new DatabaseSync(workerData.source, { readOnly: true });
  try { db.exec("PRAGMA busy_timeout = 5000"); parentPort.postMessage({ ok: true, marker: backupMarker(db, crypto) }); } finally { db.close(); }
} catch (error) {
  parentPort.postMessage({ ok: false, problem: String((error && error.message) || error).slice(0, 300) });
}
`;

/** The database's marker now, on a worker thread (reads only). */
export function markerOffThread(source: string): Promise<{ ok: true; marker: string } | { ok: false; problem: string }> {
  return new Promise(done => {
    const thread = new Worker(MARKER_THREAD, { eval: true, workerData: { source }, env: withoutLeadTokenEnv(process.env) });
    let settled = false;
    const finish = (answer: { ok: true; marker: string } | { ok: false; problem: string }): void => { if (!settled) { settled = true; done(answer); } };
    thread.once("message", (message: { ok: boolean; marker?: string; problem?: string }) => finish(message.ok && typeof message.marker === "string"
      ? { ok: true, marker: message.marker } : { ok: false, problem: message.problem ?? "the change check failed" }));
    thread.once("error", (error: Error) => finish({ ok: false, problem: String(error.message).slice(0, 300) }));
    thread.once("exit", () => finish({ ok: false, problem: "the change check stopped before it finished" }));
  });
}

/**
 * What one continuous-copy loop remembers, in memory only: the copy it made that covers the database (its file,
 * size and marker), and when it last looked for a change. A new loop (a restart, or another process taking over)
 * starts empty, so its first due pass copies: nothing it did not make itself is taken as covering the database.
 */
export type LiveCopyMemory = { covered: { file: string; bytes: number; marker: string } | null; lookedAt: number | null };
export const newLiveCopyMemory = (): LiveCopyMemory => ({ covered: null, lookedAt: null });
