import type { Database } from './store.js';

/**
 * One settings profile for every connection Toolroll opens to its main database: the console, its read workers, the
 * background worker, every CLI command and every child (DB phase 1, P1). Each of them opens through `new Store(...)`,
 * which applies this before anything else runs on the connection.
 *
 * Chosen by measurement on an owner-size copy at the real read-worker count (db-tuning.test.ts names the numbers):
 * - cache_size: each connection's private page cache. SQLite's default is 2 MiB; the work projection reads far more.
 * - temp_store: where the projection's materialized CTEs, automatic indexes and sorts live.
 * - journal_size_limit: a WAL that grew during a spike (a VACUUM, a backfill) shrinks back to this after a checkpoint
 *   resets it, instead of staying that size forever. It limits what stays on disk, not growth while readers hold
 *   a checkpoint back.
 *
 * Deliberately left alone:
 * - synchronous stays FULL (node's default for WAL): the owner's decision. Acknowledged commits survive power loss.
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
export function connectionProfilePragmas(profile: typeof CONNECTION_PROFILE = CONNECTION_PROFILE): readonly string[] {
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
