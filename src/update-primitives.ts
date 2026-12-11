import { createHash, randomUUID } from "node:crypto";
import { closeSync, chmodSync, existsSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import { MIN_COMPAT_SCHEMA_VERSION, readSchemaVersion, SCHEMA_VERSION, settleProcesslessClaims, Store } from "./store.js";
import { isSqliteBusy, removeUpdateGate, retrySqliteBusy, retrySqliteBusyAsync } from "./update-gate.js";
import { readRuntimeUpdateJournal, type RuntimeUpdateJournalRecord } from "./contracts/update-journal.js";
import { join } from "node:path";
export { isSqliteBusy, retrySqliteBusy, retrySqliteBusyAsync };

/** Loaded on first use (as backup.ts and store.ts do), so modules that only import this one (the console,
 * and tests that load it in a browser-like environment) never need `node:sqlite` itself. */
function sqlite(): typeof import("node:sqlite") {
  return createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const fileHash = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

/** Durable receipts are private and independent of the runtime being replaced. */
export function durableJson(file: string, value: unknown): void {
  const temp = `${file}.${randomUUID()}.tmp`;
  const fd = openSync(temp, "wx", 0o600);
  try { writeFileSync(fd, JSON.stringify(value, null, 2)); fsyncSync(fd); }
  finally { closeSync(fd); }
  try {
    renameSync(temp, file);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* best-effort temp cleanup */ }
    throw error;
  }
  if (process.platform !== "win32") {
    const directory = openSync(dirname(file), "r");
    try { fsyncSync(directory); } finally { closeSync(directory); }
  }
}

function privateFile(file: string): void {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || (process.platform !== "win32" && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()))) throw Error("The update record must be an owner-only regular file.");
}

/** Which settled schema versions a caller works on: an update that never migrates only takes this build's own. */
export type SchemaAccepted = (version: number | null) => boolean;
const currentSchemaOnly: SchemaAccepted = version => version === SCHEMA_VERSION;
function connect(file: string, readOnly = false, accepts: SchemaAccepted = currentSchemaOnly): DatabaseSync {
  if (!existsSync(file) || lstatSync(file).isSymbolicLink()) throw Error("The task database is missing or linked. It was not recreated.");
  const db = new (sqlite().DatabaseSync)(file, { readOnly }); db.exec("PRAGMA busy_timeout=1000");
  const schema = readSchemaVersion(db);
  if (!schema.ok || !accepts(schema.version)) {
    db.close();
    if (schema.ok && schema.version !== null && Math.abs(schema.version) < MIN_COMPAT_SCHEMA_VERSION) throw Error(`This database is schema v${Math.abs(schema.version)}, older than v${MIN_COMPAT_SCHEMA_VERSION} (Toolroll 0.9.131): update through v0.9.131 first, then open it with this build. The installed app is unchanged.`);
    throw Error("This update needs the current database schema. Use the separate verified migration procedure; the installed app is unchanged.");
  }
  return db;
}

/** A finished run whose end Toolroll cannot show yet: in plain words, with the one command that clears it when a
 * person can. */
export type LingeringRun = { run: number; on: string; action: string | null };
/** How long an update waits on a finished run it cannot show has ended before it stops waiting and says why. */
export const LINGERING_LIMIT_MS = 120_000;

export function lingeringRun(db: DatabaseSync): LingeringRun | null {
  const store = new Store(db);
  for (const row of db.prepare("SELECT DISTINCT run FROM run_process WHERE exited_at IS NULL").all()) {
    const problem = store.stopQuiescenceProblem(Number(row.run));
    if (problem) return plainLingering(Number(row.run), problem);
  }
  return null;
}
export function lingeringWork(db: DatabaseSync): string | null {
  const lingering = lingeringRun(db);
  return lingering && lingeringWords(lingering);
}
export const lingeringWords = (l: LingeringRun) => l.action ? `${l.on}. To have Toolroll check again, run: ${l.action}` : `${l.on}.`;
/** What an update says when it stops waiting on `l`: what is in the way, the command, and that new work resumed. */
export const stoppedWaitingWords = (l: LingeringRun) => `Stopped waiting after 2 minutes. ${l.on}. ${clearWords(l)} New work resumed; nothing was changed.`;
/** The next step once an update has stopped on `l`. */
export const clearWords = (l: LingeringRun) => l.action ? `To have Toolroll check again, run ${l.action}, then update again.` : "Update again once it has stopped.";

/** An update that is waiting or stopped, what on, and the one action that clears it: for `toolroll status` and the
 * console. */
export type UpdateWaiting = { app: boolean; version: string; stopped: boolean; run: number | null; on: string; action: string | null; words: string; short: string };
export function updateWaitingWords(o: { app: boolean; version: string; stopped: boolean; lingering: LingeringRun | null }): UpdateWaiting {
  const { app, version, stopped, lingering: l } = o;
  const update = `${app ? "App update" : "Update"} to ${version}`;
  if (!l) {
    const on = "running work to finish";
    const words = `${update} is waiting for ${on}. New work is paused.`;
    return { app, version, stopped: false, run: null, on, action: null, words, short: words };
  }
  const next = l.action ? ` To have Toolroll check again, run ${l.action}${stopped ? ", then update again" : ""}.` : stopped ? " Update again once it has stopped." : "";
  return { app, version, stopped, run: l.run, on: l.on, action: l.action,
    words: `${update} ${stopped ? "stopped waiting" : "is waiting"}: ${l.on}.${next}`,
    short: `${update} ${stopped ? `stopped: run #${l.run} is in the way` : `is waiting on run #${l.run}`}.${next}` };
}

/** The same settling reconcile the background worker runs: a finished run's leftover record of a process that never
 * started settles once the run's process groups are proven gone. A record nothing can prove either way stays. */
export function settleLeftoverRecords(db: DatabaseSync, now: Date): number {
  return new Store(db).settleUnspawnedWitnesses(now);
}

/** Under the update hold, release any claim/run that never started a process (no `run_process`, no `provider_started_at`,
 * no live owned subprocess or worktree occupancy) and settle pending stops on processless runs. */
export function settleProcesslessUpdateClaims(db: DatabaseSync, now: Date, options?: { underHold?: boolean; graceMs?: number }): { releasedClaims: number; settledRuns: number; settledStops: number } {
  return settleProcesslessClaims(new Store(db), now, options);
}

/** Store.stopQuiescenceProblem's reasons, said for a person: no internal terms. Nobody vouches that a run stopped:
 * Toolroll proves it itself (stop-proof.ts), and `toolroll run settle` only has it look again now. */
export function plainLingering(fallbackRun: number, problem: string): LingeringRun {
  const run = Number(/run #(\d+)/.exec(problem)?.[1] ?? fallbackRun);
  const settle = `toolroll run settle ${run}`;
  const pid = /process (\d+)/.exec(problem)?.[1];
  if (/incomplete spawn witness|before its process witness was recorded/.test(problem)) return { run, on: `Run #${run} finished, and Toolroll is making sure none of its processes is still running`, action: settle };
  if (/belongs to another host|another host|another computer/.test(problem)) return { run, on: `Run #${run} finished on another computer, and Toolroll can only confirm its processes ended there`, action: `${settle} (on that computer)` };
  if (/can't be proven stopped: .* is using its folder/.test(problem)) return { run, on: `Run #${run} finished, but something Toolroll didn't start is using its folder`, action: settle };
  if (/can't be checked on this computer/.test(problem)) return { run, on: `Run #${run} finished, but Toolroll can't check this computer's processes`, action: settle };
  if (/incomplete native containment custody|cannot be proven empty/.test(problem)) return { run, on: `Run #${run} finished, but Toolroll can't confirm its sandbox is empty`, action: null };
  if (/still has members/.test(problem)) return { run, on: `Run #${run} finished, but processes are still running in its sandbox`, action: null };
  if (/workspace is still held/.test(problem)) return { run, on: `Run #${run} finished, but process ${pid ?? "?"} is still using its folder`, action: null };
  if (/workspace occupancy/.test(problem)) return { run, on: `Run #${run} finished, but Toolroll can't check whether its folder is still in use`, action: null };
  if (/may still be running|owned subprocess/.test(problem)) return { run, on: `Run #${run} finished, but ${pid ? `its process ${pid}` : "one of its processes"} is still running`, action: null };
  if (/still open/.test(problem)) return { run, on: `Run #${run} is still running`, action: null };
  return { run, on: `Run #${run} hasn't finished shutting down`, action: null };
}

export function sqliteLock(file: string, busyTimeoutMs = 0): DatabaseSync | null {
  try {
    // Create atomically as 0600 before SQLite opens it so concurrent callers never observe a 0644 creation window.
    closeSync(openSync(file, "wx", 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    privateFile(file);
  }
  const db = new (sqlite().DatabaseSync)(file);
  chmodSync(file, 0o600);
  try { db.exec(`PRAGMA busy_timeout=${busyTimeoutMs}; BEGIN EXCLUSIVE`); return db; }
  catch (error) { db.close(); if (String(error).includes("locked") || [5, 6].includes((error as { errcode?: number }).errcode ?? 0)) return null; throw error; }
}

/** Whether another process holds the lock in `file`, without making the file or changing it: a status read (a page
 * shows it, docs/plans/get-side-effects.md). A file that isn't there yet is held by nobody. */
export function lockHeld(file: string): boolean {
  let st: ReturnType<typeof lstatSync>;
  try { st = lstatSync(file); } catch { return false; }
  // Not a plain file of ours (a link, or one someone else made): treated as held, so nothing goes ahead on it.
  if (!st.isFile() || (typeof process.getuid === "function" && st.uid !== process.getuid())) return true;
  let db: DatabaseSync;
  // Read-only: it never makes the file. The holder's exclusive lock stops even a read.
  try { db = new (sqlite().DatabaseSync)(file, { readOnly: true }); } catch { return true; }
  try { db.exec("PRAGMA busy_timeout=0"); db.prepare("SELECT COUNT(*) FROM sqlite_master").get(); return false; }
  catch (error) { return String(error).includes("locked") || String(error).includes("busy") || [5, 6].includes((error as { errcode?: number }).errcode ?? 0); }
  finally { db.close(); }
}

function snapshot(db: DatabaseSync): string {
  const result: Record<string, unknown> = {};
  for (const table of ["task", "task_scope", "approver", "run", "artifact", "lead_message", "project"]) {
    const rows = db.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all();
    result[table] = rows;
  }
  return digest(result);
}

/** A private, verified copy of the task database, made under a write
 * reservation so no writer slips in between the snapshot and the copy. The
 * copy drops the update's own admission pause. `inside` runs before the
 * reservation is released, `after` once it is; returns the copy's hash. */
export async function verifiedDatabaseBackup(databaseFile: string, backupPath: string, gateId: string, inside: () => Promise<void> = async () => {}, after: () => void = () => {}, accepts: SchemaAccepted = currentSchemaOnly): Promise<string> {
  const db = connect(databaseFile, false, accepts);
  try {
    db.exec("BEGIN IMMEDIATE");
    // The write reservation prevents a concurrent writer; a separate read
    // connection is required because SQLite cannot back up a write transaction.
    const source = connect(databaseFile, true, accepts);
    let before: string;
    try { before = snapshot(source); await sqlite().backup(source, backupPath); } finally { source.close(); }
    chmodSync(backupPath, 0o600);
    const copied = connect(backupPath, false, accepts);
    try {
      if (copied.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok" || copied.prepare("PRAGMA foreign_key_check").all().length !== 0 || snapshot(copied) !== before) throw Error("Backup verification failed. The installed app is unchanged.");
      removeUpdateGate(copied, gateId);
    } finally { copied.close(); }
    await inside();
    db.exec("COMMIT");
    after();
    const fd = openSync(backupPath, "r"); try { fsyncSync(fd); } finally { closeSync(fd); }
    return fileHash(backupPath);
  } finally { db.close(); }
}

const TERMINAL_PHASES = new Set(["complete", "restored", "refused", "cancelled"]);

/** Read the active (non-terminal) update journal in `stateDir`, or null if none exists, is invalid, or is terminal. */
export function readActiveUpdateJournal(stateDir: string): RuntimeUpdateJournalRecord | null {
  try { return checkedActiveJournal(stateDir); } catch { return null; }
}

function checkedActiveJournal(stateDir: string): RuntimeUpdateJournalRecord | null {
  const file = join(stateDir, "toolroll-update.json");
  try { privateFile(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const raw = readFileSync(file, "utf8");
  // An empty owner-only regular file is the placeholder agent-fence.ts creates before any launch, not an active journal.
  if (raw.length === 0) return null;
  const read = readRuntimeUpdateJournal(JSON.parse(raw));
  if (!read.ok) throw Error("Invalid active update journal");
  return TERMINAL_PHASES.has(read.value.phase) ? null : read.value;
}

/**
 * Activation gate (feedback 191): while an active update journal has `activation: true` — or is rolling back before
 * the database backup is restored — the newly started worker adopts live run hosts and writes its heartbeat, but
 * claims no new work and defers settlement. Cleared by the updater on commit or once the backup is back in place;
 * ignored when no update is in progress.
 */
export function updateActivationGated(stateDir: string): boolean {
  let active;
  try { active = checkedActiveJournal(stateDir); } catch { return true; }
  return active !== null && (active.activation === true || (active.phase === "rolling-back" && active.restoredDatabase !== true));
}

/**
 * Whether the current update is handing live run hosts over to the successor worker. When true, stopping the
 * worker exits promptly while leaving detached run-host processes, claims and worktrees intact for adoption.
 */
export function updateHostHandoffActive(stateDir: string): boolean {
  const active = readActiveUpdateJournal(stateDir);
  return active !== null && active.handoff === true;
}

type Carried = { adopted: number; closedOut: number; retired: number };
/** `worker-adoption.json`: one aggregated record of this worker's startup adoption across every managed repo. Each
 * repo loop adds its own entry when its adoption is done; `carried` is their sum. A new worker process (`boot`)
 * starts the record afresh, so an earlier worker's repos never count for this one. */
export type WorkerAdoptionMarker = {
  v: 1;
  version: string;
  runner: string;
  boot: string;
  /** The runner's `registered_at` incarnation bound to this adoption record (optional for pre-0.9.164 markers). */
  registeredAt?: string;
  /** When the latest repo finished adopting. */
  at: string;
  carried: Carried;
  repos: Record<string, { at: string; carried: Carried }>;
};

/** This worker process: a record written by another process (an earlier worker) is never this one's. */
export const WORKER_ADOPTION_BOOT = randomUUID();

const adoptionMarkerPath = (stateDir: string) => join(stateDir, "worker-adoption.json");
const isCarried = (c: unknown): c is Carried => {
  const o = c as Record<string, unknown> | null;
  return o !== null && typeof o === "object" && ["adopted", "closedOut", "retired"].every(key => typeof o[key] === "number" && Number.isSafeInteger(o[key]) && (o[key] as number) >= 0);
};

export type WorkerAdoptionInfo = { version: string; runner: string; repo?: string; carried: Carried; boot?: string; registeredAt?: string };

/** Record that `repo`'s startup run-host adoption is done (before slow scans), merged into this worker's one record and
 * written atomically (temp file, fsync, rename). Synchronous read-modify-write, so the repo loops of one worker never
 * lose each other's entries. Returns true when durably written, false if the write failed (caller should retry). */
export function recordWorkerAdoptionDone(
  stateDir: string,
  info: WorkerAdoptionInfo,
  now: Date,
  writer: (file: string, value: unknown) => void = durableJson,
): boolean {
  const boot = info.boot ?? WORKER_ADOPTION_BOOT;
  const at = now.toISOString();
  const existing = readWorkerAdoptionMarker(stateDir);
  const sameIncarnation = existing !== null
    && existing.boot === boot
    && existing.version === info.version
    && existing.runner === info.runner
    && existing.registeredAt === info.registeredAt;
  const repos = sameIncarnation ? { ...existing.repos } : {};
  repos[info.repo ?? ""] = { at, carried: info.carried };
  const carried = Object.values(repos).reduce<Carried>((sum, one) => ({ adopted: sum.adopted + one.carried.adopted, closedOut: sum.closedOut + one.carried.closedOut, retired: sum.retired + one.carried.retired }), { adopted: 0, closedOut: 0, retired: 0 });
  const marker: WorkerAdoptionMarker = {
    v: 1,
    version: info.version,
    runner: info.runner,
    boot,
    ...(info.registeredAt === undefined ? {} : { registeredAt: info.registeredAt }),
    at,
    carried,
    repos,
  };
  try {
    writer(adoptionMarkerPath(stateDir), marker);
    return true;
  } catch {
    return false;
  }
}

export const ADOPTION_MARKER_RETRY_BASE_MS = 500;
export const ADOPTION_MARKER_RETRY_MAX_MS = 10_000;

/**
 * Bounded-backoff retry state for writing `worker-adoption.json`: a failed `durableJson` write is retried on later
 * heartbeats (500 ms -> 1 s -> 2 s -> ... capped at 10 s) instead of swallowed forever.
 */
export class AdoptionMarkerRetry {
  private failures = 0;
  private nextAttemptAtMs = 0;
  private written = false;

  constructor(
    private readonly baseMs = ADOPTION_MARKER_RETRY_BASE_MS,
    private readonly maxMs = ADOPTION_MARKER_RETRY_MAX_MS,
    private readonly writer: (file: string, value: unknown) => void = durableJson,
  ) {}

  get done(): boolean { return this.written; }
  get attemptsFailed(): number { return this.failures; }
  get nextDelayMs(): number {
    return this.failures === 0 ? 0 : Math.min(this.maxMs, this.baseMs * 2 ** Math.min(this.failures - 1, 10));
  }

  due(nowMs: number): boolean {
    return !this.written && nowMs >= this.nextAttemptAtMs;
  }

  tryRecord(stateDir: string, info: WorkerAdoptionInfo, now: Date): boolean {
    if (this.written) return true;
    const nowMs = now.getTime();
    if (nowMs < this.nextAttemptAtMs) return false;
    if (recordWorkerAdoptionDone(stateDir, info, now, this.writer)) {
      this.written = true;
      this.failures = 0;
      this.nextAttemptAtMs = 0;
      return true;
    }
    this.failures++;
    this.nextAttemptAtMs = nowMs + this.nextDelayMs;
    return false;
  }
}

/** Read the worker adoption record from `stateDir`, or null if absent or invalid. */
export function readWorkerAdoptionMarker(stateDir: string): WorkerAdoptionMarker | null {
  const file = adoptionMarkerPath(stateDir);
  if (!existsSync(file)) return null;
  try {
    privateFile(file);
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    if (raw["v"] !== 1 || typeof raw["version"] !== "string" || typeof raw["runner"] !== "string" || typeof raw["at"] !== "string") return null;
    const rawRegisteredAt = raw["registeredAt"];
    if (rawRegisteredAt !== undefined && (typeof rawRegisteredAt !== "string" || rawRegisteredAt === "")) return null;
    if (!isCarried(raw["carried"])) return null;
    const repos: WorkerAdoptionMarker["repos"] = {};
    const rawRepos = raw["repos"];
    if (rawRepos !== null && typeof rawRepos === "object" && !Array.isArray(rawRepos)) {
      for (const [repo, one] of Object.entries(rawRepos as Record<string, unknown>)) {
        const entry = one as Record<string, unknown> | null;
        if (entry !== null && typeof entry === "object" && typeof entry["at"] === "string" && isCarried(entry["carried"])) repos[repo] = { at: entry["at"], carried: entry["carried"] };
      }
    }
    return {
      v: 1,
      version: raw["version"],
      runner: raw["runner"],
      boot: typeof raw["boot"] === "string" ? raw["boot"] : "",
      ...(typeof rawRegisteredAt === "string" ? { registeredAt: rawRegisteredAt } : {}),
      at: raw["at"],
      carried: raw["carried"],
      repos,
    };
  } catch {
    return null;
  }
}

/** Whether `marker` proves that every repo in `repos` finished adopting after `sinceMs` (the old worker gone). */
export function adoptionCoversRepos(marker: WorkerAdoptionMarker, repos: readonly string[], sinceMs: number): boolean {
  const after = (at: string) => {
    const ms = Date.parse(at);
    return Number.isFinite(ms) && (!Number.isFinite(sinceMs) || ms > sinceMs);
  };
  if (!after(marker.at)) return false;
  return repos.every(repo => { const one = marker.repos[repo]; return one !== undefined && after(one.at); });
}
