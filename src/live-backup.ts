/**
 * Continuous online database copies (docs/plans/actors-lessons.md): executed natively in
 * `toolroll-engine` (`backup.rs`: stepped online backup, change marker, daily full
 * integrity check, quick check, pruning, and daemon background loop).
 *
 * This module retains folder validation, copy listing, and thin async/sync bridges to Rust.
 */
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { checkBackupFolder } from "./backup.js";
import { execEngineHousekeepingAsync, execEngineHousekeepingSync } from "./engine-launch.js";
import type { LiveBackupCopy, LiveBackupSettings, Store } from "./store.js";

/** A copy's check: full `PRAGMA integrity_check` (`.db`) or `PRAGMA quick_check` (`.quick.db`). */
export type LiveCheck = "integrity" | "quick";
const QUICK_SUFFIX = ".quick.db";
const liveCheckOf = (name: string): LiveCheck => name.endsWith(QUICK_SUFFIX) ? "quick" : "integrity";

/** What a loop remembers in memory about the last copy it made. */
export type LiveCopyMemory = { covered: { file: string; bytes: number; marker: string } | null; lookedAt: number | null };
export const newLiveCopyMemory = (): LiveCopyMemory => ({ covered: null, lookedAt: null });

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

/** This database's copies in a folder, newest first (plain files named for it only). */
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

/** Read a database's change marker off the Node event loop via Rust `toolroll-engine backup live-marker`. */
export async function markerOffThread(source: string): Promise<{ ok: true; marker: string } | { ok: false; problem: string }> {
  return execEngineHousekeepingAsync<{ ok: true; marker: string } | { ok: false; problem: string }>(
    "backup",
    "live-marker",
    { source },
    { dbPath: null },
  );
}

/** Keep the newest `keep`, the newest of each of the last 7 days, and `protect`; remove the rest via Rust. */
export function pruneLiveCopies(folder: string, tag: string, keep: number, now: Date, protect: string | null | readonly (string | null)[]): number {
  const protectedList = (typeof protect === "string" || protect === null ? [protect] : protect)
    .filter((one): one is string => one !== null);
  const res = execEngineHousekeepingSync<{ removed: number }>(
    "backup",
    "live-prune",
    { folder, tag, keep, now: now.toISOString(), protect: protectedList },
    { dbPath: null },
  );
  return res.removed;
}

/** A pass's outcome: a new copy (and the check it passed), nothing changed since `file`, a problem, or null. */
export type LivePass = { ok: true; copy: LiveBackupCopy; check: LiveCheck; unchanged?: undefined } | { ok: true; unchanged: true; file: string }
  | { ok: false; problem: string } | null;

type RustLivePassOutcome =
  | { kind: "not-due" }
  | { kind: "unchanged"; file: string }
  | { kind: "copied"; copy: LiveBackupCopy; check: LiveCheck }
  | { kind: "failed"; problem: string };

/** One continuous-copy pass via Rust `toolroll-engine backup live-pass`, updating `memory` in place. */
export async function liveBackupPass(
  _store: Store,
  databaseFile: string,
  holder: string,
  forbidden: () => readonly string[],
  clock: () => Date = () => new Date(),
  memory: LiveCopyMemory = newLiveCopyMemory(),
): Promise<LivePass> {
  const res = await execEngineHousekeepingAsync<{ outcome: RustLivePassOutcome; memory: LiveCopyMemory }>(
    "backup",
    "live-pass",
    {
      holder,
      forbidden: [...forbidden()],
      now: clock().toISOString(),
      memory,
    },
    { dbPath: databaseFile },
  );
  memory.covered = res.memory.covered;
  memory.lookedAt = res.memory.lookedAt;
  const out = res.outcome;
  if (out.kind === "not-due") return null;
  if (out.kind === "unchanged") return { ok: true, unchanged: true, file: out.file };
  if (out.kind === "copied") return { ok: true, copy: out.copy, check: out.check };
  return { ok: false, problem: out.problem };
}
