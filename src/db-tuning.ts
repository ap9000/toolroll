import type { Database } from './store.js';

/**
 * One settings profile for every connection Toolroll opens to its main database: the console, its read workers, the
 * background worker, every CLI command and every child (DB phase 1, P1). Each of them opens through `new Store(...)`,
 * which applies this before anything else runs on the connection.
 *
 * Known exemptions: connections to the main file that never become a Store keep SQLite's defaults. Each is short-lived
 * or reads almost nothing, so the profile would buy nothing measurable:
 * - read-executor.ts's `PRAGMA data_version` probe (read-only, one pragma per check);
 * - live-backup.ts's source and copy connections (the online backup API copies pages without the page cache doing
 *   useful work, then an integrity check reads the copy once);
 * - quick-start.ts's schema-version probe (read-only, a few catalog reads);
 * - openStore's own preflight and upgrade steps, which run on the raw connection before `new Store(...)` (a current
 *   file runs only catalog reads there; an upgrade runs once per version).
 *
 * Chosen by measurement on an owner-size seeded copy at the real read-worker count (8 workers plus the console's
 * connection): 2 MiB to 16 MiB halved worker page time; 16 and 32 MiB were within noise; 64 MiB helped only on a 4x
 * copy, at more memory. MEMORY temp storage beat FILE there, with lower RSS.
 * - cache_size: each connection's private page cache. SQLite's default is 2 MiB; the work projection reads far more.
 * - temp_store: where the projection's materialized CTEs, automatic indexes and sorts live.
 * - journal_size_limit: a WAL that grew during a spike (a VACUUM, a backfill) shrinks back to this after a checkpoint
 *   resets it, instead of staying that size forever. It limits what stays on disk, not growth while readers hold
 *   a checkpoint back.
 *
 * Deliberately left alone:
 * - synchronous stays FULL (node's default for WAL): the owner's decision. On a Mac plain fsync does not flush the drive's
 *   own cache, so FULL alone cannot promise that a commit survives a power cut.
 * - mmap_size stays 0: an A/B on the read workers showed no gain worth an I/O error turning into SIGBUS.
 * - No ANALYZE or PRAGMA optimize: statistics made the work projection slower on the owner-size copy.
 * - busy_timeout is set by the Store's own open (CONCURRENT_WRITER_WAIT_MS), unchanged.
 */
export const CONNECTION_PROFILE = Object.freeze({
  cacheSizeKiB: 32 * 1024,
  tempStore: 'MEMORY' as 'MEMORY' | 'FILE' | 'DEFAULT',
  journalSizeLimitBytes: 64 * 1024 * 1024,
});

/** The pragmas. Each is a per-connection setting: none writes the file or changes its format. */
function connectionProfilePragmas(profile: typeof CONNECTION_PROFILE = CONNECTION_PROFILE): readonly string[] {
  return [`PRAGMA cache_size = -${profile.cacheSizeKiB}`, `PRAGMA journal_size_limit = ${profile.journalSizeLimitBytes}`, `PRAGMA temp_store = ${profile.tempStore}`];
}

/** Apply the profile to a raw connection before it is wrapped (Store's constructor). Each setting on its own: one a
 * connection refuses (SQLite won't move temp storage while a temp table is open in a transaction) keeps SQLite's default
 * for that one only. Settings never decide whether a store opens: the defaults are correct, only slower. */
export function tuneConnection(db: Database): void {
  for (const pragma of connectionProfilePragmas()) {
    try { db.exec(pragma); } catch { /* this one keeps its default */ }
  }
}

/** SQLITE_BUSY in its primary or any extended form (node:sqlite reports
 * the extended code as `errcode`; the low byte is the primary code). */
export function isDatabaseBusy(error: unknown): boolean { const code = (error as { errcode?: unknown } | null)?.errcode; return typeof code === "number" && (code & 0xff) === 5; }

const nodeCheckpointerToggle = new WeakMap<object, (disabled: boolean) => void>();

/** Register a Store's batched WAL checkpointer toggle so `disableNodeAutoCheckpoint(store.handle)` disables it too. */
export function registerNodeWalCheckpointer(target: object, setDisabled: (disabled: boolean) => void): void {
  nodeCheckpointerToggle.set(target, setDisabled);
}

/**
 * Disable Node's WAL checkpointing (`PRAGMA wal_autocheckpoint = 0` and any attached batched `WalCheckpointer`)
 * when paired with a live `toolroll-engine` checkpointer process (console, worker, housekeeper, dispatch worker),
 * ensuring a single checkpoint owner on the database.
 */
export function disableNodeAutoCheckpoint(db: Database): void {
  nodeCheckpointerToggle.get(db)?.(true);
  try { db.exec('PRAGMA wal_autocheckpoint = 0'); } catch { /* read-only or in-memory */ }
}

/** Re-enable Node's batched WAL checkpointer after an external owner (`toolroll-engine`) has stopped. */
export function enableNodeBatchedCheckpoint(db: Database): void {
  nodeCheckpointerToggle.get(db)?.(false);
}
