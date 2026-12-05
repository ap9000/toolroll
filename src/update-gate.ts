import type { Database } from "./store.js";
import { activeCodingUpdateWork, installCodingUpdateGate, removeCodingUpdateGate } from "./agent-thread/coding-compat.js";
import { activeTerminalUpdateWork, installTerminalUpdateGate, removeTerminalUpdateGate } from "./terminal-catalog.js";

export const UPDATE_PAUSED = "Toolroll is updating. Current work can finish; new work will resume after the update. Open Update status in the desktop app.";

/** Whether an error is a transient SQLite busy/locked contention error that should be retried with backoff. */
export function isSqliteBusy(error: unknown): boolean {
  const code = (error as { errcode?: unknown } | null)?.errcode;
  if (typeof code === "number" && (code === 5 || code === 6 || (code & 0xff) === 5 || (code & 0xff) === 6)) return true;
  const text = String(error);
  return /\bSQLITE_(?:BUSY|LOCKED)\b|database is locked|database table is locked/i.test(text);
}

const syncPauseBuf = new Int32Array(new SharedArrayBuffer(4));
function pauseSync(ms: number): void {
  try { Atomics.wait(syncPauseBuf, 0, 0, ms); } catch { /* fallback: immediate retry */ }
}

/** Retry a synchronous SQLite write on transient SQLITE_BUSY/SQLITE_LOCKED with bounded exponential backoff. */
export function retrySqliteBusy<T>(fn: () => T, options: { attempts?: number; baseMs?: number; sleepSync?: (ms: number) => void } = {}): T {
  const attempts = Math.max(1, options.attempts ?? 6);
  const baseMs = Math.max(1, options.baseMs ?? 50);
  const pause = options.sleepSync ?? pauseSync;
  for (let attempt = 0; ; attempt++) {
    try { return fn(); }
    catch (error) {
      if (!isSqliteBusy(error) || attempt + 1 >= attempts) throw error;
      pause(Math.min(1000, baseMs * (2 ** attempt)));
    }
  }
}

/** Retry an async SQLite write on transient SQLITE_BUSY/SQLITE_LOCKED with bounded exponential backoff. */
export async function retrySqliteBusyAsync<T>(fn: () => T | Promise<T>, sleep: (ms: number) => Promise<void>, options: { attempts?: number; baseMs?: number } = {}): Promise<T> {
  const attempts = Math.max(1, options.attempts ?? 6);
  const baseMs = Math.max(1, options.baseMs ?? 50);
  for (let attempt = 0; ; attempt++) {
    try { return await fn(); }
    catch (error) {
      if (!isSqliteBusy(error) || attempt + 1 >= attempts) throw error;
      await sleep(Math.min(1000, baseMs * (2 ** attempt)));
    }
  }
}

const prefix = "so_desktop_update_";
const rows = (db: Database) => db.prepare("SELECT name, sql FROM sqlite_master WHERE type='trigger' AND name GLOB 'so_desktop_update_*' ORDER BY name").all();
const statements = (id: string, frozen = false): string[] => {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw Error("Invalid update identity.");
  return [
    `CREATE TRIGGER ${prefix}claim BEFORE INSERT ON claim BEGIN SELECT RAISE(ABORT, '${UPDATE_PAUSED} [${id}]'); END`,
    `CREATE TRIGGER ${prefix}mate BEFORE INSERT ON mate_turn BEGIN SELECT RAISE(ABORT, '${UPDATE_PAUSED} [${id}]'); END`,
    `CREATE TRIGGER ${prefix}run BEFORE INSERT ON run ${frozen ? "" : "WHEN NEW.parent_run IS NULL AND NOT EXISTS (SELECT 1 FROM claim WHERE lease_id=NEW.lease_id AND released_at IS NULL) "}BEGIN SELECT RAISE(ABORT, '${UPDATE_PAUSED} [${id}]'); END`,
    // An already-owned lead turn may finish its remaining provider steps.
    `CREATE TRIGGER ${prefix}chat BEFORE INSERT ON chat_turn ${frozen ? "" : "WHEN NEW.mate_turn IS NULL "}BEGIN SELECT RAISE(ABORT, '${UPDATE_PAUSED} [${id}]'); END`,
  ];
};

/** A gate statement as SQLite may keep it: a table RENAME re-quotes names, and a later build may name the lead's turns
 * lead_turn (D5). This build's updater lifts a gate it made under either name. */
const same = (sql: string) => sql.replace(/"([A-Za-z_][A-Za-z0-9_]*)"/g, "$1").replace(/\b(?:mate|lead)_turn\b/g, "mate_turn");
const owns = (wanted: readonly string[], sql: unknown) => wanted.map(same).includes(same(String(sql)));

/** SQLite enforces the gate even for a CLI racing an old in-memory snapshot.
 * Existing leases, replies, heartbeats and task data remain writable. */
export function installUpdateGate(db: Database, id: string): void {
  const wanted = statements(id);
  retrySqliteBusy(() => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const existing = rows(db);
      if (existing.length > 0 && (existing.length !== wanted.length || existing.some(row => !owns([...wanted, ...statements(id, true)], row.sql)))) throw Error("Another or unrecognized update owns admission. Recover that update first.");
      if (existing.length === 0) for (const statement of wanted) db.exec(statement);
      db.exec("COMMIT");
    } catch (error) { try { db.exec("ROLLBACK"); } catch { /* already rolled back */ } throw error; }
  });
  retrySqliteBusy(() => installCodingUpdateGate(db, id));
  retrySqliteBusy(() => installTerminalUpdateGate(db, id));
}

export function removeUpdateGate(db: Database, id: string): void {
  const wanted = [...statements(id), ...statements(id, true)];
  retrySqliteBusy(() => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const existing = rows(db);
      if (existing.some(row => !owns(wanted, row.sql))) throw Error("This update does not own the admission pause. Nothing was cleared.");
      removeCodingUpdateGate(db, id);
      removeTerminalUpdateGate(db, id);
      for (const row of existing) db.exec(`DROP TRIGGER "${String(row.name)}"`);
      db.exec("COMMIT");
    } catch (error) { try { db.exec("ROLLBACK"); } catch { /* already rolled back */ } throw error; }
  });
}

export function updateAdmissionPaused(db: Database): boolean { return rows(db).length > 0; }

export function updateGateOwned(db: Database, id: string): boolean {
  const wanted = [...statements(id), ...statements(id, true)], existing = rows(db);
  return existing.length === statements(id).length && existing.every(row => owns(wanted, row.sql));
}

export function activeUpdateWork(db: Database): Record<string, number> {
  const count = (sql: string) => Number(db.prepare(sql).get()?.n ?? 0);
  return {
    runs: count("SELECT count(*) n FROM run WHERE outcome IS NULL"),
    claims: count("SELECT count(*) n FROM claim WHERE released_at IS NULL"),
    conversations: count("SELECT count(*) n FROM mate_turn WHERE state IN ('queued','running')") + count("SELECT count(*) n FROM chat_turn WHERE state IN ('queued','running')"),
    stopping: count("SELECT count(*) n FROM run_stop WHERE settled_at IS NULL"),
    ...activeCodingUpdateWork(db),
    // Live terminals in a console that is still running (terminal-catalog.ts).
    ...activeTerminalUpdateWork(db),
  };
}

/** Last admission race closes in the same SQLite write transaction as the
 * empty-work check. Existing work is never killed to satisfy an update. */
export function freezeUpdateGate(db: Database, id: string): boolean {
  return retrySqliteBusy(() => {
    db.exec("BEGIN IMMEDIATE");
    try {
      if (!updateGateOwned(db, id)) throw Error("The update no longer owns admission.");
      installCodingUpdateGate(db, id);
      installTerminalUpdateGate(db, id);
      const idle = Object.values(activeUpdateWork(db)).every(n => n === 0);
      if (idle) {
        for (const row of rows(db)) db.exec(`DROP TRIGGER "${String(row.name)}"`);
        for (const sql of statements(id, true)) db.exec(sql);
      }
      db.exec("COMMIT"); return idle;
    } catch (error) { try { db.exec("ROLLBACK"); } catch { /* already rolled back */ } throw error; }
  });
}
