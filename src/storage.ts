/**
 * Where Toolroll's disk goes (`toolroll storage`): the folder
 * beside the database, by kind, and what storage retention takes care of.
 * Build checkouts and staged releases are the big ones; the worker removes a
 * finished task's clean checkout as the checkout cleanup setting says
 * (checkout-cleanup.ts), and the daily storage sweep (storage-sweep.ts) takes
 * idle tasks' clean checkouts and what slips through: stale test temp folders, leftover processes, extra
 * staged runtimes and dependency installs unused for a week.
 */
import { execFile, spawnSync } from "node:child_process";
import { lstatSync, readdirSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { DEPS_FOLDER, sharedCopies } from "./shared-deps.js";
import { withoutLeadTokenEnv } from "./names.js";
import type { Store } from "./store.js";
import { checkoutCleanupSchema, checkoutIdleSchema, type CheckoutCleanup, type CheckoutIdle } from "./contracts/storage.js";




export type { CheckoutCleanup, CheckoutIdle } from "./contracts/storage.js";
export const DEFAULT_CLEANUP: CheckoutCleanup = "finished";
export const CLEANUP_CHOICES: readonly { value: CheckoutCleanup; label: string; days: number | null }[] = [
  { value: "finished", label: "When its task is complete or cancelled", days: 0 },
  { value: "2d", label: "2 days after that", days: 2 },
  { value: "7d", label: "A week after that", days: 7 },
  { value: "never", label: "Never (only when you clean up)", days: null },
];

/** The other words each cleanup value may be typed as. */
const CLEANUP_ALIASES: Readonly<Record<CheckoutCleanup, readonly string[]>> = {
  finished: ["complete", "completed", "cancelled", "done", "0", "0d"],
  "2d": ["2", "2 days", "2days"],
  "7d": ["7", "7 days", "7days", "week", "a week", "1w"],
  never: ["off"],
};

/** `finished` (or complete, cancelled), `2d`, `7d` (or week, 1w), `never` (or off); undefined when it's none of those. */
export function parseCleanup(text: string): CheckoutCleanup | undefined {
  const value = text.trim().toLowerCase().replace(/\s+/g, " ");
  const named = checkoutCleanupSchema.safeParse(value);
  if (named.success) return named.data;
  return checkoutCleanupSchema.options.find(one => CLEANUP_ALIASES[one].includes(value));
}

export function cleanupWords(cleanup: CheckoutCleanup): string {
  return cleanup === "finished" ? "when its task is complete or cancelled"
    : cleanup === "never" ? "never (only when you clean up)"
    : `${cleanup === "2d" ? "2 days" : "a week"} after its task is complete or cancelled`;
}

export const DEFAULT_IDLE: CheckoutIdle = "14d";
export const IDLE_CHOICES: readonly { value: CheckoutIdle; label: string; days: number | null }[] = [
  { value: "7d", label: "After 7 days idle", days: 7 },
  { value: "14d", label: "After 14 days idle", days: 14 },
  { value: "30d", label: "After 30 days idle", days: 30 },
  { value: "never", label: "Never", days: null },
];

/** `7`, `14d`, `30 days`, `never` (or off); undefined when it's none of those. */
export function parseIdle(text: string): CheckoutIdle | undefined {
  const value = text.trim().toLowerCase().replace(/\s+/g, " ");
  if (value === "off") return "never";
  const days = /^(\d+)( ?d| days?)?$/.exec(value)?.[1];
  const parsed = checkoutIdleSchema.safeParse(days === undefined ? value : `${days}d`);
  return parsed.success ? parsed.data : undefined;
}

/** After "A task's clean folder is removed ". */
export function idleWords(idle: CheckoutIdle): string {
  const days = IDLE_CHOICES.find(one => one.value === idle)!.days;
  return days === null ? "never for being idle" : `after ${days} days idle`;
}

/** What the next sweep's idle cleanup takes, for `toolroll storage` and Settings → Storage. The sweep's own line says when. */
export function idleCleanupWords(plan: { cleanup: CheckoutCleanup; idle: CheckoutIdle; idleCount: number; idleBytes: number }): string {
  if (plan.cleanup === "never" || plan.idle === "never") return "Idle cleanup is off.";
  const limit = `${idleWords(plan.idle)[0]!.toUpperCase()}${idleWords(plan.idle).slice(1)}`;
  if (plan.idleCount === 0) return `${limit}, a task's clean folder goes. None are due.`;
  return `${limit}, a task's clean folder goes: the next sweep frees about ${bytesWords(plan.idleBytes)} (${plan.idleCount} folder${plan.idleCount === 1 ? "" : "s"}).`;
}

/** Bytes each path holds on disk: one `du` for them all (fast on a 300 MB checkout), a walk where it can't answer. */
export function diskBytes(paths: readonly string[]): Map<string, number> {
  const sizes = new Map<string, number>();
  if (paths.length === 0) return sizes;
  if (process.platform !== "win32") {
    for (let at = 0; at < paths.length; at += 200) {
      const batch = paths.slice(at, at + 200);
      // Bounded: a slow disk leaves the rest unmeasured rather than holding everything up.
      const du = spawnSync("du", ["-sk", ...batch], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 60_000, env: withoutLeadTokenEnv(process.env) });
      for (const line of (du.stdout ?? "").split("\n")) {
        const match = /^(\d+)\t(.+)$/.exec(line);
        if (match !== null && batch.includes(match[2]!)) sizes.set(match[2]!, Number(match[1]) * 1024);
      }
    }
  }
  for (const path of paths) if (!sizes.has(path)) sizes.set(path, treeBytes(path));
  return sizes;
}

export type StorageLine = { what: string; bytes: number; count?: number; note?: string };

/** Bytes a tree holds on disk (allocated blocks; links not followed). */
export function treeBytes(path: string): number {
  let total = 0;
  const pending = [path];
  while (pending.length > 0) {
    const at = pending.pop()!;
    let stat;
    try { stat = lstatSync(at); } catch { continue; }
    total += typeof stat.blocks === "number" ? stat.blocks * 512 : stat.size;
    if (!stat.isDirectory()) continue;
    let names: string[] = [];
    try { names = readdirSync(at); } catch { names = []; }
    for (const name of names) pending.push(join(at, name));
  }
  return total;
}

export function storageReport(store: Store, databaseFile: string, checkoutNote?: string): { folder: string; total: number; lines: StorageLine[] } {
  const folder = dirname(databaseFile);
  const base = basename(databaseFile);
  let names: string[] = [];
  try { names = readdirSync(folder); } catch { names = []; }
  const measured = diskBytes(names.map(name => join(folder, name)));
  const sizes = new Map(names.map(name => [name, measured.get(join(folder, name)) ?? 0]));
  const take = (match: (name: string) => boolean) => {
    let bytes = 0;
    for (const [name, size] of sizes) if (match(name)) { bytes += size; sizes.delete(name); }
    return bytes;
  };
  const checkouts = store.listWorktrees();
  let staged = 0;
  try { staged = readdirSync(join(folder, "staged-upgrades")).length; } catch { staged = 0; }
  const lines: StorageLine[] = [
    { what: "Database", bytes: take(name => name.startsWith(base)) },
    { what: "Build checkouts", bytes: take(name => name === "worktrees"), count: checkouts.length, ...(checkoutNote === undefined ? {} : { note: checkoutNote }) },
    { what: "Shared dependencies", bytes: take(name => name === DEPS_FOLDER), count: sharedCopies(join(folder, DEPS_FOLDER)).length, note: "one install per lockfile, linked into checkouts; one unused for a week goes" },
    { what: "Staged releases", bytes: take(name => name === "staged-upgrades"), count: staged, note: "kept: the one running, the one before it and the newest" },
    { what: "Evidence", bytes: take(name => name === "evidence"), note: "the audit record of every run; kept" },
    { what: "Backups", bytes: take(name => name === "backups") },
  ];
  lines.push({ what: "Everything else", bytes: [...sizes.values()].reduce((sum, one) => sum + one, 0) });
  return { folder, total: lines.reduce((sum, one) => sum + one.bytes, 0), lines };
}

export function bytesWords(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

/** diskBytes without holding the event loop: the same one `du` per 200 paths (excluding node_modules and private
 * remote-main folders) and the same bounds, awaited. A console measuring its checkouts (tens of GB) used to stall
 * every page for as long as `du` took. */
export async function diskBytesAsync(paths: readonly string[], run: typeof duOnce = duOnce): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  if (paths.length === 0) return sizes;
  const measure: string[] = [];
  for (const path of paths) {
    if (walkSkips(basename(path))) sizes.set(path, 0);
    else measure.push(path);
  }
  if (process.platform !== "win32" && measure.length > 0) {
    for (let at = 0; at < measure.length; at += 200) {
      const batch = measure.slice(at, at + 200);
      for (const line of (await run(batch)).split("\n")) {
        const match = /^(\d+)\t(.+)$/.exec(line);
        if (match !== null && batch.includes(match[2]!)) sizes.set(match[2]!, Number(match[1]) * 1024);
      }
    }
  }
  for (const path of measure) if (!sizes.has(path)) sizes.set(path, await treeBytesAsync(path));
  return sizes;
}

/** Names a size walk never enters: `node_modules` (linked shared installs count once under Shared dependencies) and
 * private Git copies of a remote's main (remote-main.ts), never evidence of a run. */
export function walkSkips(name: string): boolean {
  return name === "node_modules" || name.startsWith(".remote-main-") || name === REMOTE_MAINS_FOLDER;
}
/** The folder under the evidence root that holds each project's private copy of its remote's main (remote-main.ts). */
export const REMOTE_MAINS_FOLDER = ".remote-mains";
/** How many entries one async walk looks at before answering what it has counted. */
export const TREE_WALK_ENTRIES = 200_000;
/** How many entries between yields to the event loop. */
const TREE_WALK_YIELD = 256;

/** treeBytes without holding the event loop: async lstat and readdir, links never followed, `node_modules`,
 * `.remote-main-*` and `.remote-mains` never entered (root or descendants), a yield every few hundred entries, and
 * at most `maxEntries` looked at (a partial count past that: sizes are for display, never a decision). */
export async function treeBytesAsync(path: string, options: { maxEntries?: number } = {}): Promise<number> {
  if (walkSkips(basename(path))) return 0;
  const maxEntries = options.maxEntries ?? TREE_WALK_ENTRIES;
  let total = 0;
  let seen = 0;
  const pending = [path];
  while (pending.length > 0 && seen < maxEntries) {
    const at = pending.pop()!;
    seen++;
    if (seen % TREE_WALK_YIELD === 0) await new Promise<void>(done => setImmediate(done));
    let stat;
    try { stat = await lstat(at); } catch { continue; }
    total += typeof stat.blocks === "number" ? stat.blocks * 512 : stat.size;
    if (!stat.isDirectory()) continue;
    let names: string[] = [];
    try { names = await readdir(at); } catch { names = []; }
    for (const name of names) if (!walkSkips(name)) pending.push(join(at, name));
  }
  return total;
}

/** Arguments for `du` over a batch, excluding `node_modules` and private remote-main folders. */
export function duArgs(batch: readonly string[], platform: NodeJS.Platform = process.platform): string[] {
  const excludes = platform === "darwin"
    ? ["-I", "node_modules", "-I", ".remote-main-*", "-I", REMOTE_MAINS_FOLDER]
    : ["--exclude=node_modules", "--exclude=.remote-main-*", `--exclude=${REMOTE_MAINS_FOLDER}`];
  return ["-sk", ...excludes, ...batch];
}

/** `du -sk` over a batch, its output whatever it managed (a slow disk or a failure answers what it has, or nothing). */
function duOnce(batch: readonly string[]): Promise<string> {
  return new Promise(resolve => {
    execFile("du", duArgs(batch), { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 60_000, env: withoutLeadTokenEnv(process.env) }, (_error, stdout) => resolve(typeof stdout === "string" ? stdout : ""));
  });
}

/** Minimum interval between background checkout size refreshes (5 minutes). */
export const STORAGE_SIZE_REFRESH_MS = 5 * 60_000;

export type StorageSizesOptions = {
  everyMs?: number;
  now?: () => number;
  measure?: (path: string) => Promise<number>;
  stat?: (path: string) => Promise<{ mtimeMs: number }>;
};

/**
 * Background checkout size cache: worker paths read `sizeOf(path)` synchronously without awaiting a disk walk.
 * `refresh()` is single-flight, runs at most once per `everyMs` (5 min by default), and re-measures a wanted folder
 * one at a time only when its `lstat` mtime changed; paths that are gone are dropped.
 */
export class StorageSizes {
  private readonly everyMs: number;
  private readonly now: () => number;
  private readonly measure: (path: string) => Promise<number>;
  private readonly stat: (path: string) => Promise<{ mtimeMs: number }>;
  private readonly wanted = new Set<string>();
  private readonly entries = new Map<string, { mtimeMs: number; bytes: number }>();
  private inFlight: Promise<void> | null = null;
  private lastRunAt: number | null = null;

  constructor(options: StorageSizesOptions = {}) {
    this.everyMs = options.everyMs ?? STORAGE_SIZE_REFRESH_MS;
    this.now = options.now ?? (() => Date.now());
    this.measure = options.measure ?? (async path => (await diskBytesAsync([path])).get(path) ?? 0);
    this.stat = options.stat ?? (path => lstat(path));
  }

  /** Synchronous cache read; null when this path has not been measured yet (or was dropped). */
  sizeOf(path: string): number | null {
    return this.entries.get(path)?.bytes ?? null;
  }

  /** Register paths to keep measured on the background refresh cadence. */
  want(paths: readonly string[]): void {
    for (const path of paths) this.wanted.add(path);
  }

  /** Drop removed paths from the cache and refresh list. */
  forget(paths: readonly string[]): void {
    for (const path of paths) {
      this.entries.delete(path);
      this.wanted.delete(path);
    }
  }

  /** Single-flight refresh, throttled to at most once per `everyMs`. Measures one path at a time when mtime changed. */
  refresh(): Promise<void> {
    if (this.inFlight !== null) return this.inFlight;
    if (this.wanted.size === 0) return Promise.resolve();
    const startedAt = this.now();
    if (this.lastRunAt !== null && startedAt - this.lastRunAt < this.everyMs) return Promise.resolve();
    this.lastRunAt = startedAt;
    const run = (async () => {
      for (const path of [...this.wanted]) {
        let info: { mtimeMs: number };
        try { info = await this.stat(path); } catch { this.entries.delete(path); this.wanted.delete(path); continue; }
        const cached = this.entries.get(path);
        if (cached !== undefined && cached.mtimeMs === info.mtimeMs) continue;
        try {
          const bytes = await this.measure(path);
          this.entries.set(path, { mtimeMs: info.mtimeMs, bytes });
        } catch { /* keep prior cached size if any; retry next refresh */ }
      }
    })();
    this.inFlight = run.finally(() => { this.inFlight = null; });
    return this.inFlight;
  }
}

/** Process-wide checkout size cache shared by reconcile, checkout cleanup and slimming. */
export const storageSizes = new StorageSizes();

/**
 * Freed bytes for the folders a slim is about to remove: uses each folder's cached size when `cache` holds it,
 * otherwise measures just that folder through `measure` (by default `treeBytesAsync` — the bounded async walker:
 * entry limit, no symlinks, no `du`). Skipped folders (`node_modules`, `.remote-main-*`, `.remote-mains`) always
 * read 0 and are never measured, and a failed measure reads 0.
 */
export async function slimBytes(
  paths: readonly string[],
  cache: Pick<StorageSizes, "sizeOf"> = storageSizes,
  measure?: (path: string) => Promise<number>,
  options?: { maxEntries?: number },
): Promise<number> {
  const walk = measure ?? ((path: string) => treeBytesAsync(path, options));
  let total = 0;
  for (const path of paths) {
    if (walkSkips(basename(path))) continue;
    const cached = cache.sizeOf(path);
    if (cached !== null) {
      total += cached;
      continue;
    }
    try {
      const bytes = await walk(path);
      if (Number.isFinite(bytes) && bytes > 0) total += bytes;
    } catch { /* sizes are for display; a failed measure reads 0 */ }
  }
  return total;
}
