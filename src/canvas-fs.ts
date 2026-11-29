/**
 * Reading folders someone else can write, without being sent elsewhere (canvas-reads.ts; Codex review of 2de983fd, F1).
 *
 * Node has no openat: every open names a path, and the kernel resolves each folder on that path again, so a folder
 * checked a moment ago can be swapped for a link before the open (O_NOFOLLOW guards only the last name). A DirScope
 * holds every folder it walks open (so its inode can't be reused while held) and proves, after every open and every
 * read, that nothing changed on the way:
 *  - each folder is opened O_DIRECTORY | O_NOFOLLOW, and the folder opened is the one lstat saw just before;
 *  - every held folder above (and including) the one read from still has the identity it had when it was opened (an
 *    lstat of its path: a real folder, same device and inode), AND its own change time (ctime, read through the held
 *    descriptor, in nanoseconds) is unchanged — renaming, replacing or removing any entry in a folder changes its ctime,
 *    and nobody can set a ctime back, so a swap to a link and back between two checks still shows;
 *  - a file is a regular file with one link, opened O_NOFOLLOW | O_NONBLOCK, the file lstat saw just before, and all of
 *    the above holds again after its bytes are read.
 * Anything that fails reads as absent. Held descriptors stay open until the scope closes (withDirScope / `close()`).
 * The cost of the ctime rule: a read that races a legitimate change in one of the folders on its path (a capture being
 * written, a request being saved) reads as absent once; the next read sees it.
 */

import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, type BigIntStats, type Stats } from "node:fs";
import { join } from "node:path";

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const NONBLOCK = constants.O_NONBLOCK ?? 0;
const DIRECTORY = constants.O_DIRECTORY ?? 0;
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;

/** A name a scope opens: plain characters, never `..`; `.youi` is the one dotted folder read. */
export const plainName = (name: string): boolean => (PLAIN_NAME.test(name) && !name.includes("..")) || name === ".youi";

export interface HeldDir {
  readonly path: string;
  readonly fd: number;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly ctimeNs: bigint;
  readonly parent: HeldDir | null;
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

const lstatBig = (path: string): BigIntStats | null => { try { return lstatSync(path, { bigint: true }); } catch { return null; } };

export class DirScope {
  private readonly dirs: HeldDir[] = [];
  private readonly files = new Set<number>();
  private closed = false;

  /** A folder named by its own real path (no link anywhere on it), held. */
  root(path: string): HeldDir | null {
    let real: string;
    try { real = realpathSync(path); } catch { return null; }
    return real === path ? this.open(path, null) : null;
  }

  /** `parent/name`, held, when it is a real folder and nothing above it changed. */
  child(parent: HeldDir, name: string): HeldDir | null {
    if (!plainName(name) || !this.holds(parent)) return null;
    return this.open(join(parent.path, name), parent);
  }

  private open(path: string, parent: HeldDir | null): HeldDir | null {
    if (this.closed) return null;
    hook?.("check", "dir", path);
    const before = lstatBig(path);
    if (before === null || before.isSymbolicLink() || !before.isDirectory()) return null;
    let fd: number;
    try { fd = openSync(path, constants.O_RDONLY | DIRECTORY | NOFOLLOW | NONBLOCK); } catch { return null; }
    hook?.("opened", "dir", path);
    let opened: BigIntStats;
    try { opened = fstatSync(fd, { bigint: true }); } catch { closeSync(fd); return null; }
    const held: HeldDir = { path, fd, dev: opened.dev, ino: opened.ino, ctimeNs: opened.ctimeNs, parent };
    this.dirs.push(held);
    if (!opened.isDirectory() || opened.dev !== before.dev || opened.ino !== before.ino) return null;
    // The folder it was opened through didn't change while it was opened.
    if (parent !== null && !this.holds(parent)) return null;
    return held;
  }

  /** The folder and every folder above it are still the ones held, with no entry changed in any of them. */
  holds(dir: HeldDir): boolean {
    for (let at: HeldDir | null = dir; at !== null; at = at.parent) {
      let now: BigIntStats;
      try { now = fstatSync(at.fd, { bigint: true }); } catch { return false; }
      if (now.ctimeNs !== at.ctimeNs) return false;
      const there = lstatBig(at.path);
      if (there === null || there.isSymbolicLink() || !there.isDirectory() || there.dev !== at.dev || there.ino !== at.ino) return false;
    }
    return true;
  }

  /** A folder's entry names (plain ones only), when the folder still holds after listing it. */
  list(dir: HeldDir, max: number): string[] {
    if (!this.holds(dir)) return [];
    let names: string[];
    try { names = readdirSync(dir.path); } catch { return []; }
    return this.holds(dir) ? names.filter(plainName).slice(0, max) : [];
  }

  /** The entry's lstat (for ordering only: never trusted for a read). */
  peek(dir: HeldDir, name: string): Stats | null {
    if (!plainName(name)) return null;
    try { return lstatSync(join(dir.path, name)); } catch { return null; }
  }

  /** A regular one-link file in `dir`, opened (closed with the scope or `release`). */
  openFile(dir: HeldDir, name: string, cap: number): HeldFile | null {
    if (this.closed || !plainName(name) || name === ".youi" || !this.holds(dir)) return null;
    const path = join(dir.path, name);
    hook?.("check", "file", path);
    const before = lstatBig(path);
    if (before === null || before.isSymbolicLink() || !before.isFile()) return null;
    let fd: number;
    try { fd = openSync(path, constants.O_RDONLY | NOFOLLOW | NONBLOCK); } catch { return null; }
    hook?.("opened", "file", path);
    this.files.add(fd);
    let stats: Stats;
    try { stats = fstatSync(fd); } catch { this.release(fd); return null; }
    if (!stats.isFile() || stats.nlink !== 1 || BigInt(stats.ino) !== before.ino || BigInt(stats.dev) !== before.dev || stats.size > cap || !this.holds(dir)) {
      this.release(fd);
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
    } finally { this.release(file.fd); }
  }

  release(fd: number): void {
    if (!this.files.delete(fd)) return;
    try { closeSync(fd); } catch { /* already closed */ }
  }

  close(): void {
    this.closed = true;
    for (const fd of this.files) { try { closeSync(fd); } catch { /* already closed */ } }
    this.files.clear();
    for (const dir of this.dirs.splice(0)) { try { closeSync(dir.fd); } catch { /* already closed */ } }
  }
}

/** Runs `work` with a scope that is closed afterwards, whatever happens. */
export function withDirScope<T>(work: (scope: DirScope) => T): T {
  const scope = new DirScope();
  try { return work(scope); } finally { scope.close(); }
}
