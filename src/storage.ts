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
import { lstatSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { lstat, readdir, statfs } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { DEPS_FOLDER, sharedCopies } from "./shared-deps.js";
import { withoutLeadTokenEnv } from "./names.js";
import type { Store } from "./store.js";
import { checkoutCleanupSchema, checkoutIdleSchema, checkoutLowDiskGbSchema, type CheckoutCleanup, type CheckoutIdle } from "./contracts/storage.js";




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
  { value: "2d", label: "After 2 days idle", days: 2 },
  { value: "7d", label: "After 7 days idle", days: 7 },
  { value: "14d", label: "After 14 days idle", days: 14 },
  { value: "30d", label: "After 30 days idle", days: 30 },
  { value: "never", label: "Never", days: null },
];

/** `2`, `2d`, `7`, `14d`, `30 days`, `never` (or off); undefined when it's none of those. */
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

export const GIB = 1024 ** 3;
export const DEFAULT_LOW_DISK_GB = 10;
export const LOW_DISK_CHOICES: readonly { value: number; label: string }[] = [
  { value: 5, label: "5 GB" },
  { value: 10, label: "10 GB" },
  { value: 20, label: "20 GB" },
  { value: 50, label: "50 GB" },
  { value: 0, label: "Off" },
];

/** `10`, `10gb`, `10 GB`, `off`, `never`, `0`; undefined when invalid or out of range (0..1000 GB). */
export function parseLowDiskGb(text: string): number | undefined {
  const value = text.trim().toLowerCase().replace(/\s+/g, " ");
  if (value === "off" || value === "never") return 0;
  const match = /^(\d+)( ?gb?)?$/.exec(value);
  if (match === null) return undefined;
  const parsed = checkoutLowDiskGbSchema.safeParse(Number(match[1]));
  return parsed.success ? parsed.data : undefined;
}

/** In words, for the ledger, CLI and Settings → Storage. */
export function lowDiskWords(gb: number): string {
  return gb === 0 ? "off" : `below ${gb} GB free`;
}

/**
 * Available free bytes on the volume holding `target`, read asynchronously via `fs.statfs` so it never blocks the
 * control loop. Walks up missing subdirectories (e.g. before the first checkout creates `worktrees/`). Returns null
 * when unreadable (fail closed: never triggers low-disk cleanup on error).
 */
export async function volumeFreeBytes(target: string): Promise<number | null> {
  let at = target;
  for (let hops = 0; hops < 16; hops++) {
    try {
      const info = await statfs(at);
      const bytes = Number(info.bavail) * Number(info.bsize);
      return Number.isFinite(bytes) && bytes >= 0 ? bytes : null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
      const parent = dirname(at);
      if (parent === at) return null;
      at = parent;
    }
  }
  return null;
}

/** What the next sweep's idle cleanup takes, for `toolroll storage` and Settings → Storage. The sweep's own line says when. */
export function idleCleanupWords(plan: { cleanup: CheckoutCleanup; idle: CheckoutIdle; idleCount: number; idleBytes: number }): string {
  if (plan.cleanup === "never" || plan.idle === "never") return "Idle cleanup is off.";
  const limit = `${idleWords(plan.idle)[0]!.toUpperCase()}${idleWords(plan.idle).slice(1)}`;
  if (plan.idleCount === 0) return `${limit}, a task's clean folder goes. None are due.`;
  return `${limit}, a task's clean folder goes: the next sweep frees about ${bytesWords(plan.idleBytes)} (${plan.idleCount} folder${plan.idleCount === 1 ? "" : "s"}).`;
}

/** Bytes each path holds on disk: one `du` for them all (fast on a 300 MB checkout), a walk where it can't answer.
 * When `skipFallbackOnTimeout` is true (budgeted summaries), paths `du` couldn't finish in `timeoutMs` stay omitted so
 * the caller can mark them as scanning instead of blocking on a slow JS tree walk. */
export function diskBytes(paths: readonly string[], timeoutMs = 60_000, skipFallbackOnTimeout = false): Map<string, number> {
  const sizes = new Map<string, number>();
  if (paths.length === 0) return sizes;
  if (process.platform !== "win32") {
    const deadline = Date.now() + timeoutMs;
    for (let at = 0; at < paths.length; at += 200) {
      const remaining = deadline - Date.now();
      if (skipFallbackOnTimeout && remaining <= 0) break;
      const batch = paths.slice(at, at + 200);
      // Bounded: a slow disk leaves the rest unmeasured rather than holding everything up.
      const du = spawnSync("du", duArgs(batch), { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: Math.max(100, remaining), killSignal: "SIGKILL", env: withoutLeadTokenEnv(process.env) });
      for (const line of (du.stdout ?? "").split("\n")) {
        const match = /^(\d+)\t(.+)$/.exec(line);
        if (match !== null && batch.includes(match[2]!)) sizes.set(match[2]!, Number(match[1]) * 1024);
      }
    }
  }
  if (!skipFallbackOnTimeout) {
    for (const path of paths) if (!sizes.has(path)) sizes.set(path, treeBytes(path));
  }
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

/** Path to the persisted directory size cache beside the database. */
export function storageSizesFile(databaseFile: string): string {
  return join(dirname(databaseFile), "storage-sizes.json");
}

function fileAllocatedBytes(path: string): { isDir: boolean; mtimeMs: number; bytes: number } | null {
  try {
    const stat = lstatSync(path);
    return { isDir: stat.isDirectory(), mtimeMs: stat.mtimeMs, bytes: typeof stat.blocks === "number" ? stat.blocks * 512 : stat.size };
  } catch {
    return null;
  }
}

/**
 * Storage summary backed by `cache` and an optional wall-clock `budgetMs` so `toolroll storage` answers quickly even
 * on tens of GB of checkouts. Regular files (including the SQLite database) are measured with instant `lstatSync`;
 * `worktrees` reuses `checkoutTotalBytes` when already summed by `checkoutPlan` instead of walking it a second time.
 */
export function storageReportCached(
  store: Store,
  databaseFile: string,
  options: { checkoutNote?: string; cache?: StorageSizes; checkoutTotalBytes?: number; checkoutCount?: number; budgetMs?: number; cacheOnly?: boolean } = {},
): { folder: string; total: number; lines: StorageLine[]; scanning: boolean } {
  const folder = dirname(databaseFile);
  const base = basename(databaseFile);
  let names: string[] = [];
  try { names = readdirSync(folder); } catch { names = []; }
  const deadline = options.budgetMs === undefined ? null : Date.now() + options.budgetMs;
  const sizes = new Map<string, number>();
  const toMeasure: string[] = [];
  let scanning = false;
  for (const name of names) {
    if (name === "worktrees" && options.checkoutTotalBytes !== undefined) {
      sizes.set(name, options.checkoutTotalBytes);
      continue;
    }
    const full = join(folder, name);
    const info = fileAllocatedBytes(full);
    if (info === null) { sizes.set(name, 0); continue; }
    if (!info.isDir) { sizes.set(name, info.bytes); continue; }
    const cached = options.cache?.cachedSizeOf(full) ?? null;
    if (cached !== null) {
      sizes.set(name, cached.bytes);
      if (!cached.upToDate) scanning = true;
      continue;
    }
    toMeasure.push(name);
  }
  if (toMeasure.length > 0) {
    if (options.cacheOnly === true || (deadline !== null && Date.now() >= deadline)) {
      scanning = true;
      for (const name of toMeasure) sizes.set(name, 0);
    } else {
      const remaining = deadline === null ? 60_000 : Math.max(100, deadline - Date.now());
      const fullPaths = toMeasure.map(name => join(folder, name));
      const measured = diskBytes(fullPaths, remaining, deadline !== null);
      for (const name of toMeasure) {
        const full = join(folder, name);
        const bytes = measured.get(full);
        if (bytes === undefined) {
          scanning = true;
          sizes.set(name, 0);
        } else {
          sizes.set(name, bytes);
          options.cache?.record(full, bytes);
        }
      }
    }
  }
  const take = (match: (name: string) => boolean) => {
    let bytes = 0;
    for (const [name, size] of sizes) if (match(name)) { bytes += size; sizes.delete(name); }
    return bytes;
  };
  const checkoutCount = options.checkoutCount ?? store.listWorktrees().length;
  let staged = 0;
  try { staged = readdirSync(join(folder, "staged-upgrades")).length; } catch { staged = 0; }
  const lines: StorageLine[] = [
    { what: "Database", bytes: take(name => name.startsWith(base)) },
    { what: "Build checkouts", bytes: take(name => name === "worktrees"), count: checkoutCount, ...(options.checkoutNote === undefined ? {} : { note: options.checkoutNote }) },
    { what: "Shared dependencies", bytes: take(name => name === DEPS_FOLDER), count: sharedCopies(join(folder, DEPS_FOLDER)).length, note: "one install per lockfile, linked into checkouts; one unused for a week goes" },
    { what: "Staged releases", bytes: take(name => name === "staged-upgrades"), count: staged, note: "kept: the one running, the one before it and the newest" },
    { what: "Evidence", bytes: take(name => name === "evidence"), note: "the audit record of every run; kept" },
    { what: "Backups", bytes: take(name => name === "backups") },
  ];
  lines.push({ what: "Everything else", bytes: [...sizes.values()].reduce((sum, one) => sum + one, 0) });
  return { folder, total: lines.reduce((sum, one) => sum + one.bytes, 0), lines, scanning };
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
function walkSkips(name: string): boolean {
  return name === "node_modules" || name.startsWith(".remote-main-") || name === REMOTE_MAINS_FOLDER;
}
/** The folder under the evidence root that holds each project's private copy of its remote's main (remote-main.ts). */
export const REMOTE_MAINS_FOLDER = ".remote-mains";
/** How many entries one async walk looks at before answering what it has counted. */
const TREE_WALK_ENTRIES = 200_000;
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
function duOnce(batch: readonly string[], timeoutMs = 60_000): Promise<string> {
  return new Promise(resolve => {
    execFile("du", duArgs(batch), { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: Math.max(100, timeoutMs), killSignal: "SIGKILL", env: withoutLeadTokenEnv(process.env) }, (_error, stdout) => resolve(typeof stdout === "string" ? stdout : ""));
  });
}

/**
 * Measure `paths` using `cache` first, bounding uncached `du` work to `budgetMs` when set. Any uncached path still
 * unmeasured after the budget (or cached with a changed mtime) sets `scanning: true` so the caller can trigger a
 * background scan without blocking.
 */
export async function diskBytesCached(
  paths: readonly string[],
  options: { cache?: StorageSizes; budgetMs?: number; cacheOnly?: boolean; run?: typeof duOnce } = {},
): Promise<{ sizes: Map<string, number>; scanning: boolean }> {
  const sizes = new Map<string, number>();
  let scanning = false;
  if (paths.length === 0) return { sizes, scanning };
  const uncached: string[] = [];
  for (const path of paths) {
    if (walkSkips(basename(path))) { sizes.set(path, 0); continue; }
    const hit = options.cache?.cachedSizeOf(path) ?? null;
    if (hit !== null) {
      sizes.set(path, hit.bytes);
      if (!hit.upToDate) scanning = true;
      continue;
    }
    uncached.push(path);
  }
  if (uncached.length === 0) return { sizes, scanning };
  if (options.cacheOnly === true || (options.budgetMs !== undefined && options.budgetMs <= 0)) {
    scanning = true;
    for (const path of uncached) sizes.set(path, 0);
    return { sizes, scanning };
  }
  const run = options.run ?? duOnce;
  const deadline = options.budgetMs === undefined ? null : Date.now() + options.budgetMs;
  const batchSize = deadline === null ? 200 : 25;
  if (process.platform !== "win32") {
    for (let at = 0; at < uncached.length; at += batchSize) {
      const remaining = deadline === null ? 60_000 : deadline - Date.now();
      if (deadline !== null && remaining <= 0) { scanning = true; break; }
      const batch = uncached.slice(at, at + batchSize);
      for (const line of (await run(batch, remaining)).split("\n")) {
        const match = /^(\d+)\t(.+)$/.exec(line);
        if (match !== null && batch.includes(match[2]!)) {
          const bytes = Number(match[1]) * 1024;
          sizes.set(match[2]!, bytes);
          options.cache?.record(match[2]!, bytes);
        }
      }
    }
  }
  for (const path of uncached) {
    if (sizes.has(path)) continue;
    if (deadline !== null) {
      scanning = true;
      sizes.set(path, 0);
      continue;
    }
    const bytes = await treeBytesAsync(path);
    sizes.set(path, bytes);
    options.cache?.record(path, bytes);
  }
  return { sizes, scanning };
}

/** Minimum interval between background checkout size refreshes (5 minutes). */
export const STORAGE_SIZE_REFRESH_MS = 5 * 60_000;

export type StorageSizesOptions = {
  everyMs?: number;
  now?: () => number;
  measure?: (path: string) => Promise<number>;
  stat?: (path: string) => Promise<{ mtimeMs: number }>;
};

/** Cached read-only checkout git inspection result persisted alongside directory sizes (summary display only). */
export type CachedInspectOutcome = "clean" | "has changes" | "has commits" | "not on its branch" | "unreadable";
type CachedInspectEntry = {
  mtimeMs: number;
  releasedAt: string | null;
  branch: string;
  inspect: CachedInspectOutcome;
  recreatable?: CachedInspectOutcome;
  headsKey?: string;
  checkedAtMs: number;
};
const CACHED_INSPECT_VALUES: ReadonlySet<string> = new Set(["clean", "has changes", "has commits", "not on its branch", "unreadable"]);
const isCachedInspectOutcome = (value: unknown): value is CachedInspectOutcome => typeof value === "string" && CACHED_INSPECT_VALUES.has(value);

/**
 * Background checkout size & summary-inspection cache: worker paths read `sizeOf(path)` synchronously without awaiting
 * a disk walk, and `toolroll storage` reads persisted sizes + inspection outcomes without stalling on git-views locks.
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
  private readonly inspections = new Map<string, CachedInspectEntry>();
  private inFlight: Promise<void> | null = null;
  private lastRunAt: number | null = null;
  private persistFile: string | null = null;

  constructor(options: StorageSizesOptions = {}) {
    this.everyMs = options.everyMs ?? STORAGE_SIZE_REFRESH_MS;
    this.now = options.now ?? (() => Date.now());
    this.measure = options.measure ?? (async path => (await diskBytesAsync([path])).get(path) ?? 0);
    this.stat = options.stat ?? (path => lstat(path));
  }

  /** Bind a JSON file beside the database so refreshes persist sizes across CLI invocations. */
  setPersistFile(file: string | null): void {
    if (file !== null && this.persistFile !== file && this.entries.size === 0) this.loadFrom(file);
    this.persistFile = file;
  }

  /** Load previously cached sizes (and any cached checkout inspections) from `file`; returns how many size entries were loaded. */
  loadFrom(file: string): number {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown; entries?: unknown; inspections?: unknown };
      if (parsed?.version !== 1 || parsed.entries === null || typeof parsed.entries !== "object") return 0;
      let loaded = 0;
      for (const [path, raw] of Object.entries(parsed.entries as Record<string, unknown>)) {
        if (raw === null || typeof raw !== "object") continue;
        const mtimeMs = (raw as { mtimeMs?: unknown }).mtimeMs;
        const bytes = (raw as { bytes?: unknown }).bytes;
        if (typeof mtimeMs === "number" && Number.isFinite(mtimeMs) && typeof bytes === "number" && Number.isFinite(bytes) && bytes >= 0) {
          this.entries.set(path, { mtimeMs, bytes });
          loaded++;
        }
      }
      if (parsed.inspections !== null && typeof parsed.inspections === "object") {
        for (const [path, raw] of Object.entries(parsed.inspections as Record<string, unknown>)) {
          if (raw === null || typeof raw !== "object") continue;
          const obj = raw as Record<string, unknown>;
          const mtimeMs = obj["mtimeMs"], releasedAt = obj["releasedAt"], branch = obj["branch"], inspect = obj["inspect"], checkedAtMs = obj["checkedAtMs"];
          const recreatable = obj["recreatable"], headsKey = obj["headsKey"];
          if (typeof mtimeMs === "number" && Number.isFinite(mtimeMs)
            && (releasedAt === null || typeof releasedAt === "string")
            && typeof branch === "string"
            && isCachedInspectOutcome(inspect)
            && typeof checkedAtMs === "number" && Number.isFinite(checkedAtMs)
            && (recreatable === undefined || isCachedInspectOutcome(recreatable))
            && (headsKey === undefined || typeof headsKey === "string")) {
            this.inspections.set(path, {
              mtimeMs, releasedAt, branch, inspect, checkedAtMs,
              ...(recreatable === undefined ? {} : { recreatable }),
              ...(headsKey === undefined ? {} : { headsKey }),
            });
          }
        }
      }
      return loaded;
    } catch {
      return 0;
    }
  }

  /** Atomically persist cached sizes and inspections to `file` (mode 0600). */
  saveTo(file: string): void {
    const entries: Record<string, { mtimeMs: number; bytes: number }> = {};
    for (const [path, one] of this.entries) entries[path] = one;
    const inspections: Record<string, CachedInspectEntry> = {};
    for (const [path, one] of this.inspections) inspections[path] = one;
    const payload: Record<string, unknown> = { version: 1, updatedAt: new Date(this.now()).toISOString(), entries };
    if (this.inspections.size > 0) payload["inspections"] = inspections;
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(temp, `${JSON.stringify(payload)}\n`, { mode: 0o600 });
    renameSync(temp, file);
  }

  /** Record a freshly measured byte count with its directory's current mtime. */
  record(path: string, bytes: number, mtimeMs?: number): void {
    let stamp = mtimeMs;
    if (stamp === undefined) {
      try { stamp = lstatSync(path).mtimeMs; } catch { return; }
    }
    this.entries.set(path, { mtimeMs: stamp, bytes });
  }

  /** Record a read-only checkout inspection (and optional recreatability proof) for summary reports. */
  recordInspect(
    path: string,
    info: { releasedAt: string | null; branch: string; inspect: CachedInspectOutcome; recreatable?: CachedInspectOutcome; headsKey?: string; mtimeMs?: number },
  ): void {
    let stamp = info.mtimeMs;
    if (stamp === undefined) {
      try { stamp = lstatSync(path).mtimeMs; } catch { return; }
    }
    this.inspections.set(path, {
      mtimeMs: stamp,
      releasedAt: info.releasedAt,
      branch: info.branch,
      inspect: info.inspect,
      ...(info.recreatable === undefined ? {} : { recreatable: info.recreatable }),
      ...(info.headsKey === undefined ? {} : { headsKey: info.headsKey }),
      checkedAtMs: this.now(),
    });
  }

  /**
   * Synchronous read of a cached checkout inspection for summary reports (`toolroll storage`). Returns null when absent,
   * missing on disk, or invalidated by a changed directory mtime, release time, or branch. When valid but older than
   * `everyMs`, returns the cached outcome with `upToDate: false` so reports answer instantly while a background scan refreshes.
   */
  cachedInspectOf(
    path: string,
    row: { releasedAt: string | null; branch: string },
    headsKey?: string,
  ): { inspect: CachedInspectOutcome; recreatable?: CachedInspectOutcome; upToDate: boolean } | null {
    const entry = this.inspections.get(path);
    if (entry === undefined || entry.releasedAt !== row.releasedAt || entry.branch !== row.branch) return null;
    try {
      if (lstatSync(path).mtimeMs !== entry.mtimeMs) return null;
    } catch {
      return null;
    }
    const withinWindow = this.now() - entry.checkedAtMs < this.everyMs;
    const recreatable = headsKey !== undefined && entry.headsKey === headsKey ? entry.recreatable : undefined;
    return {
      inspect: entry.inspect,
      ...(recreatable === undefined ? {} : { recreatable }),
      // Only clean checkouts need a separate check that their commits can be recreated.
      upToDate: withinWindow && (entry.inspect !== "clean" || headsKey === undefined || recreatable !== undefined),
    };
  }

  /** Synchronous cache read; null when this path has not been measured yet (or was dropped). */
  sizeOf(path: string): number | null {
    return this.entries.get(path)?.bytes ?? null;
  }

  /** Synchronous cache read with mtime check (`upToDate: false` means usable immediately while a scan updates). */
  cachedSizeOf(path: string): { bytes: number; upToDate: boolean } | null {
    const entry = this.entries.get(path);
    if (entry === undefined) return null;
    try {
      const mtimeMs = lstatSync(path).mtimeMs;
      return { bytes: entry.bytes, upToDate: mtimeMs === entry.mtimeMs };
    } catch {
      return null;
    }
  }

  /** Register paths to keep measured on the background refresh cadence. */
  want(paths: readonly string[]): void {
    for (const path of paths) this.wanted.add(path);
  }

  /** Drop removed paths from the cache and refresh list. */
  forget(paths: readonly string[]): void {
    for (const path of paths) {
      this.entries.delete(path);
      this.inspections.delete(path);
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
      if (this.persistFile !== null) {
        try { this.saveTo(this.persistFile); } catch { /* cache persistence is best-effort */ }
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
