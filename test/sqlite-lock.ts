import { writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { workerData } from "node:worker_threads";

type Connection = Pick<DatabaseSync, "exec">;

// Count only SQLite's own refusals, including extended SQLITE_BUSY codes. The caller still gets the original error.
export function watchBegins<T extends Connection>(db: T, refused: (connection: T) => void, before?: () => void): () => void {
  const exec = db.exec;
  db.exec = function (this: T, sql: string) {
    if (sql !== "BEGIN IMMEDIATE") return exec.call(this, sql);
    before?.();
    try { exec.call(this, sql); } catch (error) {
      if ((Number((error as { errcode?: number }).errcode) & 0xff) === 5) refused(this);
      throw error;
    }
  };
  return () => { db.exec = exec; };
}

// Changing the other connection just before the next probe also proves the writer didn't give up.
export function onRetry(db: Connection, change: () => void, refusals = 1) {
  let remaining = refusals;
  const restore = watchBegins(db, () => { remaining--; }, () => {
    if (remaining !== 0) return;
    restore();
    change();
  });
  return restore;
}

// The dispatch thread has its own SQLite prototype. Only that worker may publish the retry marker.
const MARKER = "SQLITE_LOCK_TEST_MARKER";
const marker = process.env[MARKER];
if (marker && workerData?.databaseFile) {
  let refusals = 0;
  const restore = watchBegins(DatabaseSync.prototype, db => {
    if (db.location() !== workerData.databaseFile) return;
    // The save probes without waiting, including its last try. Checkout release uses the connection's own wait.
    if (db.prepare("PRAGMA busy_timeout").get()?.["timeout"] === 0) {
      if (++refusals === 2) writeFileSync(marker, "");
    } else if (refusals > 0) {
      restore();
      writeFileSync(`${marker}.handover`, "");
    }
  });
}

export function observeDispatchRetry<T>(file: string, dispatch: () => T): T {
  const before = { NODE_OPTIONS: process.env.NODE_OPTIONS, [MARKER]: process.env[MARKER] };
  // Node runs --require in a thread that starts from a string, and leaves --import out there.
  process.env.NODE_OPTIONS = `${before.NODE_OPTIONS ?? ""} --require=${JSON.stringify(fileURLToPath(import.meta.url))}`.trim();
  process.env[MARKER] = file;
  try { return dispatch(); } finally {
    for (const [name, value] of Object.entries(before)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
}
