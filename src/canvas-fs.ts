/**
 * Reading folders someone else can write, without being sent elsewhere (canvas-reads.ts; Codex reviews of 2de983fd).
 *
 * Node has no openat: every open names a path, and the kernel resolves each folder on that path again, so a folder
 * checked a moment ago can be swapped for a link before the open (O_NOFOLLOW guards only the last name). The invariant
 * this file holds, in two parts:
 *
 * ABOVE A ROOT (the project's folder, the capture cache): every folder from `/` down to the root's parent must be
 * TRUSTED — a real folder (never a link) owned by this user or by root, and not writable by group or others (so no
 * sticky /tmp-style folder either). Nobody but this user or root can change a trusted folder, so nobody else can swap
 * anything above a root. Each one is opened in turn (O_DIRECTORY | O_NOFOLLOW), proved the folder lstat saw just before,
 * and checked through its open descriptor; a root under any other folder is refused. Those descriptors are let go once
 * the root is open (holding them proves nothing more: only their owners can change them).
 *
 * FROM A ROOT DOWN (folders a project writer may change): a scope holds each folder it walks open (so its inode can't be
 * reused while held) and proves, after every open and every read, that nothing changed on the way:
 *  - each folder is opened O_DIRECTORY | O_NOFOLLOW, and the folder opened is the one lstat saw just before;
 *  - every held folder from the root down to the one read from still has the identity it had when it was opened (an
 *    lstat of its path: a real folder, same device and inode), AND its own change time (ctime, read through the held
 *    descriptor, in nanoseconds) is unchanged — renaming, replacing or removing any entry in a folder changes its ctime,
 *    and nobody can set a ctime back, so a swap to a link and back between two checks still shows;
 *  - a file is a regular file with one link, opened O_NOFOLLOW | O_NONBLOCK, the file lstat saw just before, and all of
 *    the above holds again after its bytes are read.
 *
 * Bounds: a scope holds at most `budget` folders open at once (opening past it fails, closed: the read is absent); a
 * folder that is done with is let go (`release`); a folder is listed with opendir, a few entries at a time, stopping at
 * the caller's limit (never the whole folder read into memory first). Anything that fails reads as absent. The cost of
 * the ctime rule: a read that races a legitimate change in one of the folders on its path reads as absent once.
 */

import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync, type BigIntStats, type Stats } from "node:fs";
import { join, sep } from "node:path";

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const NONBLOCK = constants.O_NONBLOCK ?? 0;
const DIRECTORY = constants.O_DIRECTORY ?? 0;
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
/** Folders a scope may hold open at once. */
export const DIR_BUDGET = 16;

/** The dotted folders a scope opens; every other dotted name is refused. */
const DOTTED: ReadonlySet<string> = new Set([".youi", ".claude"]);
/** A name a scope opens: plain characters, never `..`, or one of the dotted folders above. */
const plainName = (name: string): boolean => (PLAIN_NAME.test(name) && !name.includes("..")) || DOTTED.has(name);

export interface HeldDir {
  readonly path: string;
  readonly fd: number;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly ctimeNs: bigint;
  readonly parent: HeldDir | null;
  /** A folder above a root, proved trusted when it was opened. */
  readonly trusted: boolean;
}

export interface HeldFile {
  readonly dir: HeldDir;
  readonly name: string;
  readonly fd: number;
  readonly stats: Stats;
}

/** Test seam: called with each path just before its lstat ("check") and just after its open ("opened"). */
type FsHook = (moment: "check" | "opened", kind: "dir" | "file", path: string) => void;
let hook: FsHook | null = null;
export function setCanvasFsHookForTest(next: FsHook | null): void { hook = next; }

/** Test seam: the most folders any scope held at once, and the directory entries read, since the last reset. */
const counters = { peakHeld: 0, entriesRead: 0 };
export function canvasFsCountersForTest(): { peakHeld: number; entriesRead: number } { return { ...counters }; }
export function resetCanvasFsCountersForTest(): void { counters.peakHeld = 0; counters.entriesRead = 0; }

const lstatBig = (path: string): BigIntStats | null => { try { return lstatSync(path, { bigint: true }); } catch { return null; } };
const myUid = (): bigint | null => typeof process.getuid === "function" ? BigInt(process.getuid()) : null;

/** A trusted folder: a real folder owned by this user or root, writable by nobody else. */
function trusted(stats: BigIntStats): boolean {
  const uid = myUid();
  return stats.isDirectory() && (stats.uid === 0n || (uid !== null && stats.uid === uid)) && (stats.mode & 0o022n) === 0n;
}

export class DirScope {
  private readonly dirs = new Set<HeldDir>();
  private readonly files = new Set<number>();
  private closed = false;

  constructor(private readonly budget: number = DIR_BUDGET) {}

  /** Folders held open now. */
  get held(): number { return this.dirs.size; }

  /** A folder named by its own real path, held, when every folder above it is trusted (see the top of this file). */
  root(path: string): HeldDir | null {
    let real: string;
    try { real = realpathSync(path); } catch { return null; }
    if (real !== path || !path.startsWith(sep)) return null;
    const parts = path.split(sep).filter(one => one !== "");
    if (parts.length === 0) return null;
    // `/` and every folder below it down to the root's parent, each opened and proved trusted in turn.
    let above: HeldDir | null = this.open(sep, null, true);
    for (const part of parts.slice(0, -1)) {
      if (above === null) return null;
      const next: HeldDir | null = this.open(join(above.path, part), above, true);
      this.release(above);
      above = next;
    }
    if (above === null) return null;
    const root = this.open(path, above, false);
    this.release(above);
    if (root === null) return null;
    // The root stands on its own: what is above it can only change by its owners.
    const standalone: HeldDir = { ...root, parent: null };
    this.dirs.delete(root);
    this.dirs.add(standalone);
    return standalone;
  }

  /** A run's own checkout by its real path, held. What is above it isn't judged, as `root` does: Toolroll made the
   * checkout and starts the run in it, and the run can't write above it. */
  checkout(path: string): HeldDir | null {
    let real: string;
    try { real = realpathSync(path); } catch { return null; }
    return real === path && path.startsWith(sep) ? this.open(path, null, false) : null;
  }

  /** `parent/name`, held, when it is a real folder and nothing from the root down to it changed. */
  child(parent: HeldDir, name: string): HeldDir | null {
    if (!plainName(name) || !this.holds(parent)) return null;
    return this.open(join(parent.path, name), parent, false);
  }

  private open(path: string, parent: HeldDir | null, mustTrust: boolean): HeldDir | null {
    if (this.closed || this.dirs.size >= this.budget) return null;
    hook?.("check", "dir", path);
    const before = lstatBig(path);
    if (before === null || before.isSymbolicLink() || !before.isDirectory() || (mustTrust && !trusted(before))) return null;
    let fd: number;
    try { fd = openSync(path, constants.O_RDONLY | DIRECTORY | NOFOLLOW | NONBLOCK); } catch { return null; }
    hook?.("opened", "dir", path);
    let opened: BigIntStats;
    try { opened = fstatSync(fd, { bigint: true }); } catch { closeSync(fd); return null; }
    const held: HeldDir = { path, fd, dev: opened.dev, ino: opened.ino, ctimeNs: opened.ctimeNs, parent, trusted: mustTrust };
    this.dirs.add(held);
    counters.peakHeld = Math.max(counters.peakHeld, this.dirs.size);
    const fine = opened.isDirectory() && opened.dev === before.dev && opened.ino === before.ino && (!mustTrust || trusted(opened))
      // The folder it was opened through didn't change while it was opened (a trusted folder: still the same folder).
      && (parent === null || (parent.trusted ? this.same(parent) : this.holds(parent)));
    if (!fine) { this.release(held); return null; }
    return held;
  }

  /** Still the same folder at the same path (identity only). */
  private same(dir: HeldDir): boolean {
    const there = lstatBig(dir.path);
    return there !== null && !there.isSymbolicLink() && there.isDirectory() && there.dev === dir.dev && there.ino === dir.ino;
  }

  /** The folder and every held folder above it are still the ones held, with no entry changed in any of them. */
  holds(dir: HeldDir): boolean {
    for (let at: HeldDir | null = dir; at !== null; at = at.parent) {
      if (!this.dirs.has(at)) return false;
      let now: BigIntStats;
      try { now = fstatSync(at.fd, { bigint: true }); } catch { return false; }
      if (now.ctimeNs !== at.ctimeNs || !this.same(at)) return false;
    }
    return true;
  }

  /** At most `max` plain entry names of a folder, read a few at a time (never the whole folder first), when the folder
   * still holds after listing; `more`: it had more than were read. */
  listUpTo(dir: HeldDir, max: number): { names: string[]; more: boolean } {
    if (!this.holds(dir)) return { names: [], more: false };
    const names: string[] = [];
    let inspected = 0;
    let more = false;
    let listing: ReturnType<typeof opendirSync>;
    try { listing = opendirSync(dir.path, { bufferSize: 32 }); } catch { return { names: [], more: false }; }
    try {
      for (let entry = listing.readSync(); entry !== null; entry = listing.readSync()) {
        counters.entriesRead += 1;
        if (inspected++ >= max) { more = true; break; }
        if (plainName(entry.name)) names.push(entry.name);
      }
    } catch { return { names: [], more: false }; } finally { try { listing.closeSync(); } catch { /* already closed */ } }
    return this.holds(dir) ? { names, more } : { names: [], more: false };
  }

  list(dir: HeldDir, max: number): string[] {
    return this.listUpTo(dir, max).names;
  }

  /** The entry's lstat (for ordering only: never trusted for a read). */
  peek(dir: HeldDir, name: string): Stats | null {
    if (!plainName(name)) return null;
    try { return lstatSync(join(dir.path, name)); } catch { return null; }
  }

  /** A regular one-link file in `dir`, opened (closed with the scope or `releaseFile`). */
  openFile(dir: HeldDir, name: string, cap: number): HeldFile | null {
    if (this.closed || !plainName(name) || DOTTED.has(name) || !this.holds(dir)) return null;
    const path = join(dir.path, name);
    hook?.("check", "file", path);
    const before = lstatBig(path);
    if (before === null || before.isSymbolicLink() || !before.isFile()) return null;
    let fd: number;
    try { fd = openSync(path, constants.O_RDONLY | NOFOLLOW | NONBLOCK); } catch { return null; }
    hook?.("opened", "file", path);
    this.files.add(fd);
    let stats: Stats;
    try { stats = fstatSync(fd); } catch { this.releaseFile(fd); return null; }
    if (!stats.isFile() || stats.nlink !== 1 || BigInt(stats.ino) !== before.ino || BigInt(stats.dev) !== before.dev || stats.size > cap || !this.holds(dir)) {
      this.releaseFile(fd);
      return null;
    }
    return { dir, name, fd, stats };
  }

  /** `length` bytes of an open file from `position`, or null when it came up short or its folders changed. */
  readAt(file: HeldFile, position: number, length: number): Buffer | null {
    const bytes = Buffer.alloc(length);
    let got = 0;
    try {
      while (got < length) {
        const read = readSync(file.fd, bytes, got, length - got, position + got);
        if (read <= 0) return null;
        got += read;
      }
    } catch { return null; }
    return this.holds(file.dir) ? bytes : null;
  }

  /** A whole small file (or its first `prefix` bytes), read and proved. */
  readFile(dir: HeldDir, name: string, cap: number, prefix?: number): { bytes: Buffer; stats: Stats } | null {
    const file = this.openFile(dir, name, cap);
    if (file === null) return null;
    try {
      const bytes = this.readAt(file, 0, Math.min(file.stats.size, prefix ?? file.stats.size));
      return bytes === null ? null : { bytes, stats: file.stats };
    } finally { this.releaseFile(file.fd); }
  }

  /** Lets a folder go (a folder below it can't be proved afterwards). */
  release(dir: HeldDir): void {
    if (!this.dirs.delete(dir)) return;
    try { closeSync(dir.fd); } catch { /* already closed */ }
  }

  releaseFile(fd: number): void {
    if (!this.files.delete(fd)) return;
    try { closeSync(fd); } catch { /* already closed */ }
  }

  close(): void {
    this.closed = true;
    for (const fd of this.files) { try { closeSync(fd); } catch { /* already closed */ } }
    this.files.clear();
    for (const dir of this.dirs) { try { closeSync(dir.fd); } catch { /* already closed */ } }
    this.dirs.clear();
  }
}

/** Runs `work` with a scope that is closed afterwards, whatever happens. */
export function withDirScope<T>(work: (scope: DirScope) => T): T {
  const scope = new DirScope();
  try { return work(scope); } finally { scope.close(); }
}
