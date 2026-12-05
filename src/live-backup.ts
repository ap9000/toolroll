/**
 * The continuous copy (docs/plans/actors-lessons.md): every few minutes (default 5) the worker looks for a change since
 * the copy that covers the database, and only when something changed (live-backup-change.ts: the marker) takes an
 * online SQLite backup of the database into a folder (default `backups/live` beside it), checks it, hashes it and
 * renames it into place. Each copy passes SQLite's quick_check (named `*.quick.db`); at least once a day a copy is made
 * whatever the marker says and passes the full `PRAGMA integrity_check` (named plain `.db`), and only such a copy is
 * recorded as the latest verified copy (path, sha256, time, schema), the record older builds trust. The first due
 * pass after a start always copies. It keeps the newest 24, the newest of each of the last 7 days and the recorded copy.
 *
 * Off the hot path: the change check, the copy, the check and the hash run on worker threads, so neither the console
 * nor the worker's loops wait for them. A pass that finds nothing changed writes nothing. One process copies at a time
 * (the live_backup lease).
 *
 * The folder is checked every time before use: a plain directory this user owns, not a link and reached through none,
 * not writable by others, and inside the permanent fenced `backups` namespace beside the actual database, outside
 * every project and build checkout (backup.ts checkBackupFolder). Restoring stays manual (`toolroll restore <file>` with Toolroll stopped). A deploy reuses the latest copy only
 * when it is fresh, its schema matches and its content proves equal to the database it would otherwise copy, and runs
 * the full integrity check itself on a quick-checked one (scripts/deploy-phases.mjs liveCopyBackup).
 */
import { randomBytes, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { checkBackupFolder, databaseTag } from "./backup.js";
import { holdLiveBackup, liveBackupState, recordLiveBackup, releaseLiveBackup, type LiveBackupCopy, type LiveBackupSettings, type Store } from "./store.js";
import { LIVE_FULL_CHECK_EVERY_MS, liveCheckOf, MARKER_SOURCE, markerOffThread, newLiveCopyMemory, QUICK_SUFFIX, type LiveCheck, type LiveCopyMemory } from "./live-backup-change.js";
import { withoutLeadTokenEnv } from "./names.js";

/** Daily copies are kept this many days besides the newest `keep`. */
const LIVE_DAILY_DAYS = 7;
/** How long one copy may hold the lease. */
const LEASE_MS = 15 * 60_000;

/** `backups/live` beside the database, through its real path (the folder check refuses a path through a link). */
export function defaultLiveFolder(databaseFile: string): string {
  let database = resolve(databaseFile);
  try { database = realpathSync(database); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  let at = dirname(database);
  try { at = realpathSync(at); } catch { /* not there yet: as given */ }
  return join(at, "backups", "live");
}
export const liveFolderOf = (settings: LiveBackupSettings, databaseFile: string): string => settings.folder ?? defaultLiveFolder(databaseFile);

/** Why a folder can't hold the copies, or null. Missing is fine (it is made on first use, then checked again). */
export function liveFolderProblem(folder: string, forbidden: readonly string[], protectedRoot?: string): string | null {
  const said = checkBackupFolder(folder, forbidden);
  if (said !== null) return said;
  if (protectedRoot !== undefined) {
    const rel = relative(resolve(protectedRoot), resolve(folder));
    if (rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel)) return `Choose a location inside the protected backup folder ${protectedRoot}.`;
  }
  let stat;
  try { stat = lstatSync(folder); } catch { return null; }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return `${folder} isn't a plain folder.`;
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return `${folder} belongs to another user.`;
  if ((stat.mode & 0o022) !== 0) return `Other users can write to ${folder}.`;
  let real: string;
  try { real = realpathSync(folder); } catch { return `${folder} can't be read.`; }
  if (real !== resolve(folder)) return `${folder} goes through a link; choose its real path (${real}).`;
  return null;
}

const NAME = (tag: string) => new RegExp(`^live-${tag}-(\\d{4}-\\d{2}-\\d{2})-(\\d{6})(?:-(\\d+))?(?:\\.quick)?\\.db$`);
const PARTIAL = (tag: string) => new RegExp(`^\\.live-${tag}-.*\\.partial$`);
const stampOf = (now: Date) => now.toISOString().replace(/\.\d+Z$/, "").replace("T", "-").replace(/:/g, "");

/** This database's copies in a folder, newest first (plain files named for it only), with the check each passed and
 * when it was made (its name's UTC stamp). */
export function liveCopies(folder: string, tag: string): { name: string; path: string; day: string; check: LiveCheck; madeAt: string }[] {
  let names: string[];
  try { names = readdirSync(folder); } catch { return []; }
  const pattern = NAME(tag);
  return names.flatMap(name => {
    const m = pattern.exec(name);
    if (m === null) return [];
    try { if (!lstatSync(join(folder, name)).isFile()) return []; } catch { return []; }
    const time = m[2]!, madeAt = `${m[1]}T${time.slice(0, 2)}:${time.slice(2, 4)}:${time.slice(4, 6)}.000Z`;
    return [{ name, path: join(folder, name), day: m[1]!, check: liveCheckOf(name), madeAt, order: `${m[1]}-${m[2]}-${(m[3] ?? "1").padStart(6, "0")}` }];
  }).sort((a, b) => a.order < b.order ? 1 : a.order > b.order ? -1 : 0).map(({ name, path, day, check, madeAt }) => ({ name, path, day, check, madeAt }));
}

/** When this database's newest copy that passed the full integrity check was made, or null (none in the folder). */
export function lastFullCheckAt(folder: string, tag: string): string | null {
  return liveCopies(folder, tag).find(one => one.check === "integrity")?.madeAt ?? null;
}

/** Keep the newest `keep`, the newest of each of the last LIVE_DAILY_DAYS days, and `protect`; remove the rest (and
 * this database's partial files older than an hour). Never anything not named for this database. */
export function pruneLiveCopies(folder: string, tag: string, keep: number, now: Date, protect: string | null | readonly (string | null)[]): number {
  const copies = liveCopies(folder, tag);
  const kept = new Set(copies.slice(0, Math.max(1, keep)).map(one => one.path));
  const oldest = new Date(now.getTime() - (LIVE_DAILY_DAYS - 1) * 86_400_000).toISOString().slice(0, 10);
  const days = new Set<string>();
  for (const one of copies) if (one.day >= oldest && !days.has(one.day)) { days.add(one.day); kept.add(one.path); }
  for (const one of typeof protect === "string" || protect === null ? [protect] : protect) if (one !== null) kept.add(resolve(one));
  let removed = 0;
  for (const one of copies) if (!kept.has(one.path)) { try { rmSync(one.path); removed++; } catch { /* the next pass tries again */ } }
  try {
    for (const name of readdirSync(folder).filter(one => PARTIAL(tag).test(one))) {
      const path = join(folder, name), stat = lstatSync(path);
      if (stat.isFile() && now.getTime() - stat.mtimeMs > 60 * 60_000) rmSync(path, { force: true });
    }
  } catch { /* the next pass tries again */ }
  return removed;
}

/** The thread's whole job, plain JavaScript (an eval worker: no loader, the same in a checkout and when installed). The
 * marker is the copy's own, read from the copy once it passed its check: bound to exactly the snapshot copied. */
const COPY_THREAD = `
const { workerData, parentPort } = require("node:worker_threads");
const { DatabaseSync, backup } = require("node:sqlite");
const fs = require("node:fs"), crypto = require("node:crypto"), path = require("node:path");
${MARKER_SOURCE}
(async () => {
  const { source, partial, target, check } = workerData;
  try {
    const db = new DatabaseSync(source);
    db.exec("PRAGMA busy_timeout = 5000");
    // SQLite inherits the private file: no world-readable partial exists even briefly.
    fs.closeSync(fs.openSync(partial, "wx", 0o600));
    try { await backup(db, partial, { rate: 1000000 }); } finally { db.close(); }
    fs.chmodSync(partial, 0o600);
    const copy = new DatabaseSync(partial);
    let schemaVersion, marker;
    try {
      copy.exec("PRAGMA journal_mode = DELETE");
      const pragma = check === "integrity" ? "integrity_check" : "quick_check";
      const answer = copy.prepare("PRAGMA " + pragma).all();
      if (answer.length !== 1 || answer[0][pragma] !== "ok") throw new Error(check === "integrity" ? "the copy failed SQLite's integrity check" : "the copy failed SQLite's quick check");
      schemaVersion = Number(copy.prepare("SELECT version FROM schema_version").get()?.version);
      if (!Number.isSafeInteger(schemaVersion) || schemaVersion < 1) throw new Error("the copy has no settled schema version");
      // A marker that can't be read (no dbstat in this SQLite) only means the next pass copies again.
      try { marker = backupMarker(copy, crypto); } catch { marker = null; }
    } finally { copy.close(); }
    const hash = crypto.createHash("sha256"), buffer = Buffer.alloc(1 << 20), fd = fs.openSync(partial, "r");
    try { let n; while ((n = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, n)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(partial, target);
    const dir = fs.openSync(path.dirname(target), "r");
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
    parentPort.postMessage({ ok: true, sha256: hash.digest("hex"), bytes: fs.statSync(target).size, schemaVersion, marker });
  } catch (error) {
    try { fs.rmSync(partial, { force: true }); } catch {}
    parentPort.postMessage({ ok: false, problem: String((error && error.message) || error).slice(0, 300) });
  }
})();
`;

type Copied = { ok: true; copy: Omit<LiveBackupCopy, "madeAt">; check: LiveCheck; marker: string | null } | { ok: false; problem: string };

/** One copy on a worker thread: copied, checked (the full integrity check, or the quick check: its name says which),
 * hashed and renamed into place with its change marker, or a problem (nothing left behind). */
function copyOffThread(source: string, folder: string, tag: string, now: Date, check: LiveCheck = "integrity"): Promise<Copied> {
  const stamp = stampOf(now), end = check === "quick" ? QUICK_SUFFIX : ".db";
  let name = `live-${tag}-${stamp}${end}`;
  for (let n = 2; (() => { try { lstatSync(join(folder, name)); return true; } catch { return false; } })(); n++) name = `live-${tag}-${stamp}-${n}${end}`;
  const target = join(folder, name), partial = join(folder, `.live-${tag}-${stamp}.${randomBytes(4).toString("hex")}.partial`);
  return new Promise(done => {
    const thread = new Worker(COPY_THREAD, { eval: true, workerData: { source, partial, target, check }, env: withoutLeadTokenEnv(process.env) });
    let settled = false;
    const finish = (answer: Copied): void => { if (!settled) { settled = true; done(answer); } };
    thread.once("message", (message: { ok: boolean; sha256?: string; bytes?: number; schemaVersion?: number; marker?: string | null; problem?: string }) => finish(message.ok
      ? { ok: true, check, marker: typeof message.marker === "string" ? message.marker : null, copy: { file: target, sha256: String(message.sha256), bytes: Number(message.bytes), schemaVersion: Number(message.schemaVersion) } }
      : { ok: false, problem: message.problem ?? "the copy failed" }));
    thread.once("error", (error: Error) => { rmSync(partial, { force: true }); finish({ ok: false, problem: String(error.message).slice(0, 300) }); });
    thread.once("exit", () => finish({ ok: false, problem: "the copy stopped before it finished" }));
  });
}

/** Whether a pass is due: on, and the latest copy, the latest try and (this loop's) latest look for a change are all at
 * least the schedule old. */
function liveCopyDue(store: Store, now: Date, memory?: LiveCopyMemory): boolean {
  const state = liveBackupState(store);
  if (!state.settings.enabled) return false;
  const every = state.settings.everyMinutes * 60_000;
  const last = Math.max(state.latest === null ? 0 : Date.parse(state.latest.madeAt), state.triedAt === null ? 0 : Date.parse(state.triedAt), memory?.lookedAt ?? 0);
  return !Number.isFinite(last) || now.getTime() - last >= every;
}

/** A pass's outcome: a new copy (and the check it passed), nothing changed since the copy (`file`) that covers the
 * database, a problem, or null (not due, or another process holds the lease). */
export type LivePass = { ok: true; copy: LiveBackupCopy; check: LiveCheck; unchanged?: undefined } | { ok: true; unchanged: true; file: string }
  | { ok: false; problem: string } | null;

/** Whether this loop's own copy is still the newest copy in the folder, in place at its size (cheap: no hash). A newer
 * one (another process's) means this loop no longer knows what covers the database. */
function stillCovers(covered: LiveCopyMemory["covered"], folder: string, tag: string): covered is NonNullable<LiveCopyMemory["covered"]> {
  if (covered === null || liveCopies(folder, tag)[0]?.path !== covered.file) return false;
  try { const stat = lstatSync(covered.file); return stat.isFile() && stat.size === covered.bytes; } catch { return false; }
}

/** A quick-checked copy is never the recorded latest copy (live_backup.latest_*): builds before change-only copies read
 * that record as a copy that passed the full integrity check and may reuse it for a deploy. It is found in the folder
 * instead (liveCopies: its name says its check); the record only says a copy was made, so the schedule waits. */
function noteQuickCopy(store: Store, now: Date): void {
  store.handle.prepare("UPDATE live_backup SET tried_at = ?, problem = NULL WHERE id = 1").run(now.toISOString());
}

/**
 * One pass, when due. Unless the full check is due (LIVE_FULL_CHECK_EVERY_MS since the newest fully checked copy),
 * a loop whose own copy is still the latest compares the database's marker with that copy's, off the thread: equal,
 * nothing is written. Otherwise: hold the lease, check the folder, copy (quick check, or the full one when due),
 * record and prune. `memory` is the loop's (startLiveBackups); a pass without one remembers nothing, so it copies.
 */
export async function liveBackupPass(store: Store, databaseFile: string, holder: string, forbidden: () => readonly string[], clock: () => Date = () => new Date(),
  memory: LiveCopyMemory = newLiveCopyMemory()): Promise<LivePass> {
  const now = clock();
  if (!liveCopyDue(store, now, memory)) return null;
  const tag = databaseTag(databaseFile), protectedRoot = dirname(defaultLiveFolder(databaseFile));
  const before = liveBackupState(store);
  const folder = liveFolderOf(before.settings, databaseFile);
  const usable = liveFolderProblem(folder, forbidden(), protectedRoot) === null;
  const lastFull = usable ? lastFullCheckAt(folder, tag) : null;
  // A full check stamped in the future (the clock moved back) is no proof of a recent one.
  const fullAge = lastFull === null ? NaN : now.getTime() - Date.parse(lastFull);
  const fullDue = !(fullAge >= 0 && fullAge < LIVE_FULL_CHECK_EVERY_MS);
  if (usable && !fullDue && stillCovers(memory.covered, folder, tag)) {
    const covered = memory.covered;
    memory.lookedAt = now.getTime();
    const seen = await markerOffThread(databaseFile);
    // Unreadable is not unchanged: it copies.
    if (seen.ok && seen.marker === covered.marker) return { ok: true, unchanged: true, file: covered.file };
  }
  if (!holdLiveBackup(store, holder, now, new Date(now.getTime() + LEASE_MS))) return null;
  try {
    const state = liveBackupState(store);
    const at = liveFolderOf(state.settings, databaseFile);
    const fail = (problem: string) => { recordLiveBackup(store, { ok: false, problem }, clock()); return { ok: false as const, problem }; };
    let problem = liveFolderProblem(at, forbidden(), protectedRoot);
    if (problem !== null) return fail(problem);
    try { mkdirSync(at, { recursive: true, mode: 0o700 }); } catch (error) { return fail(`${at} couldn't be made (${(error as Error).message})`); }
    // Checked again now that it exists: what was made (or found) is what is used.
    problem = liveFolderProblem(at, forbidden(), protectedRoot);
    if (problem !== null) return fail(problem);
    const full = at !== folder || fullDue || lastFullCheckAt(at, tag) === null;
    const made = await copyOffThread(databaseFile, at, tag, now, full ? "integrity" : "quick");
    if (!made.ok) return fail(made.problem);
    const copy: LiveBackupCopy = { ...made.copy, madeAt: now.toISOString() };
    // Only a fully checked copy becomes the recorded latest copy (noteQuickCopy says why).
    if (made.check === "integrity") recordLiveBackup(store, { ok: true, copy }, clock());
    else noteQuickCopy(store, clock());
    memory.covered = made.marker === null ? null : { file: copy.file, bytes: copy.bytes, marker: made.marker };
    memory.lookedAt = now.getTime();
    // The recorded (fully checked) copy is kept too, however many quick copies follow it.
    pruneLiveCopies(at, tag, state.settings.keep, clock(), [copy.file, liveBackupState(store).latest?.file ?? null]);
    return { ok: true, copy, check: made.check };
  } finally { releaseLiveBackup(store, holder); }
}

/** The loop in the worker: a pass a minute (the first after 30 s), with one memory of the copy it made. The returned
 * stop waits for a copy under way. */
export function startLiveBackups(store: Store, databaseFile: string, forbidden: () => readonly string[], everyMs = 60_000): () => Promise<void> {
  const holder = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
  // In memory only: a restart starts empty, so its first due pass copies.
  const memory = newLiveCopyMemory();
  let stopped = false, timer: NodeJS.Timeout | null = null, running: Promise<unknown> = Promise.resolve();
  const pass = (): void => {
    if (stopped) return;
    running = liveBackupPass(store, databaseFile, holder, forbidden, () => new Date(), memory).catch(() => null).finally(() => {
      if (!stopped) { timer = setTimeout(pass, everyMs); timer.unref?.(); }
    });
  };
  timer = setTimeout(pass, 30_000);
  timer.unref?.();
  return async () => {
    stopped = true;
    if (timer !== null) clearTimeout(timer);
    // A copy under way gets a few seconds; past that the process may end under it (its partial file is removed later).
    await Promise.race([running, new Promise(resolveWait => setTimeout(resolveWait, 10_000).unref?.())]);
  };
}
