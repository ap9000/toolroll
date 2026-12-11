/**
 * Warm worktree pool and `.worktreeinclude` materialization.
 *
 * Pre-creates a small bounded pool of clean detached worktrees at each active
 * project's current default branch (`<poolRoot>/.warm/<repo>-<hash>/warm-...`),
 * refreshed ONLY during off-loop housekeeping (never on the control loop).
 *
 * When `WorktreePool.lease()` starts a new task branch from a base commit, it
 * claims a verified clean warm checkout with `git worktree move` + `symbolic-ref`
 * (O(1) rename on the same volume) instead of checking out thousands of files
 * cold, and optionally reuses pre-linked read-only `shared-deps` verified right
 * at claim time.
 *
 * Cleanup and bounds:
 * - Bounded per-repo count (default 2, max 4), global count (max 8), total warm
 *   bytes (2 GiB), and disk free headroom above `checkoutLowDiskGb(store)`.
 * - Fails closed when free disk space is unreadable (`statfs` returns null).
 * - Respects the 2-day idle policy and low-disk cleanup from 0.9.161: expired
 *   warm slots are evicted in housekeeping/sweep, and low-disk cleanup evicts
 *   clean warm slots FIRST before touching any saved task checkouts.
 * - Never touches dirty, occupied, or live-spared worktrees.
 *
 * `.worktreeinclude`:
 * - Copies gitignored regular files (such as `.env`) from the project's main
 *   repository into newly leased checkouts (never into idle warm slots before
 *   claim). Rejects tracked files, symlinks, `.git`, `node_modules`, path
 *   traversal, and oversized copies. Records sha256 digests beside the checkout
 *   (`<checkout>.included.json`, outside the build's write allowlist) so
 *   unmodified copies do not block cleanup while user/agent edits are preserved.
 */

import { trustedWorktreeBinding } from "./agent-fence.js";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { ExecResult } from "./exec.js";
import { loopSlicer } from "./loop-yield.js";
import { markNeverIndex } from "./never-index.js";
import { detachShared, linkInto, linkedKey, readyCopy, sharedDepsRoot, sharingFor } from "./shared-deps.js";
import { GIB, IDLE_CHOICES, diskBytesAsync, volumeFreeBytes } from "./storage.js";
import { checkoutIdle, checkoutLowDiskGb, type Store } from "./store.js";
import { processesInStrict } from "./stop-proof.js";
import type { Git } from "./teardown-git.js";
import {
  branchCreatedMessage,
  isRegenerableIgnoredPath,
  reserveCheckout,
  safePoolPath,
  worktreeProcessOccupancy,
  type KeptWhy,
  type WorktreePool,
} from "./worktree.js";

const DAY_MS = 86_400_000;
const READ_ONLY = ["--no-optional-locks"] as const;

const WARM_DIR = ".warm";
const WARM_POOL_TARGET_PER_REPO = 2;
const WARM_POOL_MAX_PER_REPO = 4;
const WARM_POOL_MAX_TOTAL = 8;
const WARM_POOL_MAX_BYTES = 2 * GIB;
export const WARM_POOL_DISK_HEADROOM = 2 * GIB;
/** Warm standby slots never sit around past 2 days idle (or the configured idle limit when shorter). */
export const WARM_SLOT_MAX_IDLE_MS = 2 * DAY_MS;
/** Housekeeping budget per project reconcile pass for warm pool maintenance. */
export const WARM_POOL_PASS_MS = 20_000;

export const WORKTREE_INCLUDE_FILE = ".worktreeinclude";
const WORKTREE_INCLUDE_MAX_FILES = 100;
const WORKTREE_INCLUDE_MAX_BYTES = 10 * 1024 * 1024;
const WORKTREE_INCLUDE_FILE_MAX_BYTES = 64 * 1024;
const WARM_META_SUFFIX = ".warm.json";
const INCLUDED_RECORD_SUFFIX = ".included.json";

type WarmSlotMeta = {
  version: 1;
  repo: string;
  baseCommit: string;
  baseRef: string;
  createdAt: string;
  refreshedAt: string;
  depsKey: string | null;
  setupDigest: string | null;
};

export type WarmSlotRecord = {
  path: string;
  metaPath: string;
  meta: WarmSlotMeta;
};

export type WarmPoolOptions = {
  targetPerRepo?: number;
  maxTotal?: number;
  maxTotalBytes?: number;
  freeBytes?: () => Promise<number | null>;
  lowDiskThresholdBytes?: number;
  maxIdleMs?: number;
  budgetMs?: number;
  stopping?: () => boolean;
  depsRoot?: string | null;
  /** OS-process occupancy check (defaults to fail-closed `processesInStrict`). */
  occupied?: (path: string) => boolean;
};

export type WarmRefreshResult = {
  created: string[];
  refreshed: string[];
  evicted: string[];
  kept: number;
  skippedReason?: "disabled" | "low-disk" | "idle-project" | "no-base" | "budget" | "unsafe-pool";
};

export type WarmClaimResult =
  | {
      ok: true;
      slotPath: string;
      baseCommit: string;
      fastForwarded: boolean;
      prelinkedSetupDigest: string | null;
    }
  | { ok: false; reason: string };

type IncludedRecord = {
  version: 1;
  files: Record<string, string>;
};

type WorktreeIncludeRule = {
  negate: boolean;
  anchored: boolean;
  dirOnly: boolean;
  pattern: string;
};

function normalisePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "");
}

function safeSegment(text: string): string {
  const cleaned = text.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^[.-]+/, "");
  return cleaned === "" ? "x" : cleaned;
}

function basenameOf(repo: string): string {
  const parts = normalisePath(repo).split("/");
  return parts[parts.length - 1] ?? "repo";
}

function canonical(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}

/** Root folder for standby warm worktrees inside the pool root (same volume for O(1) `git worktree move`). */
export function warmRoot(poolRoot: string): string {
  return join(poolRoot, WARM_DIR);
}

/** Per-project warm standby folder, collision-free across repos sharing a basename. */
function warmRepoDir(poolRoot: string, repo: string): string {
  const norm = normalisePath(canonical(repo));
  const digest = createHash("sha256").update(norm, "utf8").digest("hex").slice(0, 8);
  return join(warmRoot(poolRoot), `${safeSegment(basenameOf(repo))}-${digest}`);
}

/** True when `target` is inside `<poolRoot>/.warm` (used so `WorktreePool.adopt()` ignores warm standby slots). */
export function isWarmPath(poolRoot: string, target: string): boolean {
  const root = normalisePath(canonical(warmRoot(poolRoot)));
  const resolvedTarget = normalisePath(canonical(target));
  if (resolvedTarget === root || resolvedTarget.startsWith(`${root}/`)) return true;
  const lexicalRoot = normalisePath(resolve(warmRoot(poolRoot)));
  const lexicalTarget = normalisePath(resolve(target));
  return lexicalTarget === lexicalRoot || lexicalTarget.startsWith(`${lexicalRoot}/`);
}

/** Target warm slot count per repo (clamped 0..4, honoring `TOOLROLL_WARM_POOL_SIZE`). */
function warmTargetCount(env: NodeJS.ProcessEnv = process.env, override?: number): number {
  const raw = override !== undefined ? override : env["TOOLROLL_WARM_POOL_SIZE"] !== undefined ? Number(env["TOOLROLL_WARM_POOL_SIZE"]) : WARM_POOL_TARGET_PER_REPO;
  if (!Number.isFinite(raw)) return WARM_POOL_TARGET_PER_REPO;
  return Math.max(0, Math.min(WARM_POOL_MAX_PER_REPO, Math.floor(raw)));
}

function warmMetaPath(slotPath: string): string {
  return `${slotPath}${WARM_META_SUFFIX}`;
}

function readWarmMeta(metaPath: string): WarmSlotMeta | null {
  try {
    const stat = lstatSync(metaPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16 * 1024) return null;
    const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as WarmSlotMeta;
    if (
      parsed?.version === 1 &&
      typeof parsed.repo === "string" &&
      typeof parsed.baseCommit === "string" &&
      /^[0-9a-f]{40,64}$/.test(parsed.baseCommit) &&
      typeof parsed.baseRef === "string" &&
      typeof parsed.createdAt === "string" &&
      typeof parsed.refreshedAt === "string"
    ) {
      return {
        version: 1,
        repo: parsed.repo,
        baseCommit: parsed.baseCommit,
        baseRef: parsed.baseRef,
        createdAt: parsed.createdAt,
        refreshedAt: parsed.refreshedAt,
        depsKey: typeof parsed.depsKey === "string" ? parsed.depsKey : null,
        setupDigest: typeof parsed.setupDigest === "string" ? parsed.setupDigest : null,
      };
    }
  } catch { /* missing or unreadable */ }
  return null;
}

function writeWarmMeta(metaPath: string, meta: WarmSlotMeta): void {
  const temp = `${metaPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  mkdirSync(dirname(metaPath), { recursive: true });
  writeFileSync(temp, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, metaPath);
}

/** List all valid warm standby slots under `poolRoot` (optionally filtered to one `repo`), newest-refreshed first. */
export function listWarmSlots(poolRoot: string, repo?: string): WarmSlotRecord[] {
  const base = warmRoot(poolRoot);
  if (!safePoolPath(poolRoot, base) || !existsSync(base)) return [];
  const wantRepo = repo === undefined ? null : normalisePath(canonical(repo));
  const out: WarmSlotRecord[] = [];
  let repoDirs: string[];
  try { repoDirs = readdirSync(base); } catch { return []; }
  for (const dirName of repoDirs) {
    const repoDir = join(base, dirName);
    try {
      const stat = lstatSync(repoDir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
    } catch { continue; }
    let entries: string[];
    try { entries = readdirSync(repoDir); } catch { continue; }
    for (const entry of entries) {
      if (!entry.startsWith("warm-") || entry.endsWith(WARM_META_SUFFIX) || entry.endsWith(".occupancy")) continue;
      const slotPath = join(repoDir, entry);
      try {
        const st = lstatSync(slotPath);
        if (!st.isDirectory() || st.isSymbolicLink()) continue;
      } catch { continue; }
      const metaPath = warmMetaPath(slotPath);
      const meta = readWarmMeta(metaPath);
      if (meta === null) continue;
      if (wantRepo !== null && normalisePath(canonical(meta.repo)) !== wantRepo) continue;
      out.push({ path: slotPath, metaPath, meta });
    }
  }
  return out.sort((a, b) => b.meta.refreshedAt.localeCompare(a.meta.refreshedAt) || a.path.localeCompare(b.path));
}

function effectiveIdleLimitMs(store: Store, override?: number): number {
  if (override !== undefined) return override;
  const configured = IDLE_CHOICES.find(one => one.value === checkoutIdle(store))?.days ?? null;
  if (configured === null) return WARM_SLOT_MAX_IDLE_MS;
  return Math.min(WARM_SLOT_MAX_IDLE_MS, configured * DAY_MS);
}

/** True when a repo already has recorded activity and ALL of it is older than `maxIdleMs` (dormant repo). */
function projectIdlePast(store: Store, repo: string, now: Date, maxIdleMs: number): boolean {
  try {
    const row = store.handle
      .prepare(
        `SELECT MAX(at) AS last_at FROM (
           SELECT r.started_at AS at FROM run r JOIN task_ref t ON t.id = r.task_ref WHERE t.repo = ?
           UNION ALL
           SELECT r.finished_at AS at FROM run r JOIN task_ref t ON t.id = r.task_ref WHERE t.repo = ? AND r.finished_at IS NOT NULL
           UNION ALL
           SELECT tk.updated_at AS at FROM task tk JOIN task_ref tr ON tr.external_id = tk.id AND tr.backend = 'built-in' WHERE tr.repo = ?
           UNION ALL
           SELECT w.leased_at AS at FROM worktree w WHERE w.repo = ? AND w.leased_at IS NOT NULL
         )`,
      )
      .get(repo, repo, repo, repo) as { last_at?: unknown } | undefined;
    const last = typeof row?.last_at === "string" && row.last_at !== "" ? Date.parse(row.last_at) : NaN;
    if (!Number.isFinite(last)) return false; // Brand-new repo with no history yet may still be warmed.
    return now.getTime() - last > maxIdleMs;
  } catch {
    return false;
  }
}

async function resolveDefaultBase(
  pool: WorktreePool,
  repo: string,
): Promise<{ ref: string; commit: string } | null> {
  // Prefer origin/HEAD, else the repo's checked-out branch, else HEAD.
  const originHead = await pool.runRepoGit(repo, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], READ_ONLY);
  let ref = originHead.code === 0 ? originHead.stdout.trim() : "";
  if (ref === "") {
    const sym = await pool.runRepoGit(repo, ["symbolic-ref", "--quiet", "HEAD"], READ_ONLY);
    ref = sym.code === 0 ? sym.stdout.trim() : "HEAD";
  }
  const rev = await pool.runRepoGit(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], READ_ONLY);
  const commit = rev.stdout.trim();
  if (rev.code !== 0 || !/^[0-9a-f]{40,64}$/.test(commit)) return null;
  return { ref, commit };
}

/** Try to pre-link an already-verified shared `node_modules` copy into a warm slot (never runs `npm ci` here). */
function prelinkVerifiedDeps(
  store: Store,
  repo: string,
  slotPath: string,
  depsRoot: string | null,
): { depsKey: string | null; setupDigest: string | null } {
  if (depsRoot === null) return { depsKey: null, setupDigest: null };
  const setup = store.liveWorktreeSetup(repo);
  if (setup === null) return { depsKey: null, setupDigest: null };
  const sharing = sharingFor({ repo, worktree: slotPath, setup, root: depsRoot });
  if (sharing === null) return { depsKey: null, setupDigest: null };
  const currentLinked = linkedKey(slotPath, depsRoot);
  if (currentLinked === sharing.key && readyCopy(depsRoot, sharing.key) !== null) {
    return { depsKey: sharing.key, setupDigest: setup.digest };
  }
  if (currentLinked !== null) detachShared(slotPath, depsRoot);
  const ready = readyCopy(depsRoot, sharing.key);
  if (ready === null) return { depsKey: null, setupDigest: null };
  const linked = linkInto(slotPath, ready);
  if (linked === null) return { depsKey: null, setupDigest: null };
  return { depsKey: sharing.key, setupDigest: setup.digest };
}

/** Fail-closed OS-process occupancy check: true if any live process works inside `path` or the OS listing is unreadable. */
function defaultSlotOccupied(path: string): boolean {
  try { return processesInStrict([path]).size > 0; } catch { return true; }
}

/** Combined lease-marker and OS-process occupancy check; both fail closed on any read error. */
function isSlotOccupied(path: string, occupied?: (path: string) => boolean): boolean {
  try { if (worktreeProcessOccupancy(path).held) return true; } catch { return true; }
  const check = occupied ?? defaultSlotOccupied;
  try { return check(path); } catch { return true; }
}

async function removeCleanWarmSlot(
  pool: WorktreePool,
  slot: WarmSlotRecord,
  options: { spare?: (path: string) => boolean; occupied?: (path: string) => boolean } = {},
): Promise<boolean> {
  if (!safePoolPath(pool.root, slot.path)) return false;
  if (options.spare?.(slot.path) === true) return false;
  try { if (worktreeProcessOccupancy(slot.path).held) return false; } catch { return false; }
  const release = await reserveCheckout(slot.path);
  if (release === null) return false;
  try {
    if (options.spare?.(slot.path) === true) return false;
    if (isSlotOccupied(slot.path, options.occupied)) return false;
    const clean = await pool.inspect(slot.path);
    if (clean !== "clean") return false;
    // Recheck occupancy immediately before removal (both here and synchronously inside teardownGit preflight).
    const beforeRemove = (): boolean =>
      options.spare?.(slot.path) !== true && !isSlotOccupied(slot.path, options.occupied);
    if (!beforeRemove()) return false;
    const removed = await pool.removeCleanWarmWorktree(slot.meta.repo, slot.path, beforeRemove);
    if (!removed) return false;
    try { rmSync(slot.metaPath, { force: true }); } catch { /* best-effort */ }
    return true;
  } finally {
    await release();
  }
}

/**
 * Evict clean, unoccupied warm standby slots:
 * - Expired slots past `maxAgeMs` (respecting 2-day idle limit)
 * - Or oldest-first during `lowDisk` cleanup until `freeBytes() >= thresholdBytes`
 * - Or `all: true` when draining a repo or shutting down warm pool
 * Never removes dirty, occupied, or live-spared slots.
 */
export async function evictWarmPool(
  pool: WorktreePool,
  now: Date,
  options: {
    repo?: string;
    maxAgeMs?: number;
    spare?: (path: string) => boolean;
    occupied?: (path: string) => boolean;
    lowDisk?: { thresholdBytes: number; freeBytes: () => Promise<number | null> };
    all?: boolean;
  } = {},
): Promise<{ removed: string[]; kept: string[] }> {
  const slots = listWarmSlots(pool.root, options.repo);
  const removed: string[] = [];
  const kept: string[] = [];
  if (slots.length === 0) return { removed, kept };

  // Oldest first so eviction drops the stalest standby slots first.
  const ordered = [...slots].sort((a, b) => a.meta.refreshedAt.localeCompare(b.meta.refreshedAt) || a.path.localeCompare(b.path));
  const slice = loopSlicer();
  let free: number | null = options.lowDisk === undefined ? null : await options.lowDisk.freeBytes();

  for (const slot of ordered) {
    await slice();
    const ageMs = now.getTime() - Date.parse(slot.meta.refreshedAt);
    const expired = options.maxAgeMs !== undefined && Number.isFinite(ageMs) && ageMs > options.maxAgeMs;
    const needDisk = options.lowDisk !== undefined && free !== null && free < options.lowDisk.thresholdBytes;
    if (!options.all && !expired && !needDisk) continue;
    const gone = await removeCleanWarmSlot(pool, slot, {
      ...(options.spare === undefined ? {} : { spare: options.spare }),
      ...(options.occupied === undefined ? {} : { occupied: options.occupied }),
    });
    if (gone) {
      removed.push(slot.path);
      if (options.lowDisk !== undefined) free = await options.lowDisk.freeBytes();
    } else {
      kept.push(slot.path);
    }
  }
  return { removed, kept };
}

/**
 * Refresh the warm worktree pool for one project during off-loop housekeeping (never on the control loop).
 */
export async function refreshWarmPool(
  store: Store,
  pool: WorktreePool,
  repo: string,
  now: () => Date,
  options: WarmPoolOptions = {},
): Promise<WarmRefreshResult> {
  const created: string[] = [];
  const refreshed: string[] = [];
  const evicted: string[] = [];

  const target = warmTargetCount(process.env, options.targetPerRepo);
  const maxTotal = options.maxTotal ?? WARM_POOL_MAX_TOTAL;
  const maxTotalBytes = options.maxTotalBytes ?? WARM_POOL_MAX_BYTES;
  const maxIdleMs = effectiveIdleLimitMs(store, options.maxIdleMs);
  const deadline = options.budgetMs === undefined ? null : Date.now() + options.budgetMs;
  const outOfTime = () => options.stopping?.() === true || (deadline !== null && Date.now() >= deadline);
  const lowDiskGb = checkoutLowDiskGb(store);
  const lowDiskThresholdBytes = options.lowDiskThresholdBytes ?? (lowDiskGb > 0 ? lowDiskGb * GIB : 0);
  const readFreeBytes = options.freeBytes ?? (() => volumeFreeBytes(pool.root));
  const dbFile = store.databaseFile();
  const depsRoot = options.depsRoot !== undefined ? options.depsRoot : dbFile !== null && dbFile !== "" && dbFile !== ":memory:" ? sharedDepsRoot(dbFile) : null;

  const root = warmRoot(pool.root);
  if (!safePoolPath(pool.root, root)) {
    return { created, refreshed, evicted, kept: 0, skippedReason: "unsafe-pool" };
  }

  const occupiedOpt = options.occupied === undefined ? {} : { occupied: options.occupied };

  // 1. Always evict expired (> 2d / idle limit) warm slots first.
  const expired = await evictWarmPool(pool, now(), { repo, maxAgeMs: maxIdleMs, ...occupiedOpt });
  evicted.push(...expired.removed);

  // 2. If disabled or the project itself has been idle past maxIdleMs, drain and stop.
  if (target === 0) {
    const drained = await evictWarmPool(pool, now(), { repo, all: true, ...occupiedOpt });
    evicted.push(...drained.removed);
    return { created, refreshed, evicted, kept: listWarmSlots(pool.root, repo).length, skippedReason: "disabled" };
  }
  if (projectIdlePast(store, repo, now(), maxIdleMs)) {
    const drained = await evictWarmPool(pool, now(), { repo, all: true, ...occupiedOpt });
    evicted.push(...drained.removed);
    return { created, refreshed, evicted, kept: listWarmSlots(pool.root, repo).length, skippedReason: "idle-project" };
  }

  // 3. Measure free disk space (fail closed when unreadable!).
  const free = await readFreeBytes();
  if (free === null || (lowDiskThresholdBytes > 0 && free < lowDiskThresholdBytes)) {
    if (free !== null && lowDiskThresholdBytes > 0 && free < lowDiskThresholdBytes) {
      const drained = await evictWarmPool(pool, now(), {
        repo,
        lowDisk: { thresholdBytes: lowDiskThresholdBytes, freeBytes: readFreeBytes },
        ...occupiedOpt,
      });
      evicted.push(...drained.removed);
    }
    return { created, refreshed, evicted, kept: listWarmSlots(pool.root, repo).length, skippedReason: "low-disk" };
  }

  // 4. Resolve current default branch commit.
  const base = await resolveDefaultBase(pool, repo);
  if (base === null) {
    return { created, refreshed, evicted, kept: listWarmSlots(pool.root, repo).length, skippedReason: "no-base" };
  }

  const repoDir = warmRepoDir(pool.root, repo);
  if (!safePoolPath(pool.root, repoDir)) {
    return { created, refreshed, evicted, kept: 0, skippedReason: "unsafe-pool" };
  }

  // 5. Refresh existing clean warm slots for this repo to current main & verify pre-linked deps.
  let repoSlots = listWarmSlots(pool.root, repo);
  // Trim excess clean slots above target.
  if (repoSlots.length > target) {
    const excess = repoSlots.slice(target);
    for (const slot of excess) {
      if (outOfTime()) break;
      if (await removeCleanWarmSlot(pool, slot, occupiedOpt)) evicted.push(slot.path);
    }
    repoSlots = listWarmSlots(pool.root, repo);
  }

  for (const slot of repoSlots) {
    if (outOfTime()) return { created, refreshed, evicted, kept: listWarmSlots(pool.root, repo).length, skippedReason: "budget" };
    if (!safePoolPath(pool.root, slot.path)) continue;
    const release = await reserveCheckout(slot.path);
    if (release === null) continue;
    try {
      if (isSlotOccupied(slot.path, options.occupied)) continue;
      const state = await pool.inspect(slot.path);
      if (state !== "clean") continue; // NEVER reset or delete a dirty slot!
      if (slot.meta.baseCommit !== base.commit) {
        // Recheck occupancy immediately before mutating the slot with `git reset --keep`.
        if (isSlotOccupied(slot.path, options.occupied)) continue;
        const moved = await pool.runCheckoutGit(repo, slot.path, ["reset", "--keep", base.commit]);
        const headNow = await pool.runCheckoutGit(repo, slot.path, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], READ_ONLY);
        if (moved.code !== 0 || headNow.code !== 0 || headNow.stdout.trim() !== base.commit || await pool.inspect(slot.path) !== "clean") {
          continue;
        }
        if (depsRoot !== null && isSlotOccupied(slot.path, options.occupied)) continue;
        const deps = prelinkVerifiedDeps(store, repo, slot.path, depsRoot);
        writeWarmMeta(slot.metaPath, {
          ...slot.meta,
          baseCommit: base.commit,
          baseRef: base.ref,
          refreshedAt: now().toISOString(),
          depsKey: deps.depsKey,
          setupDigest: deps.setupDigest,
        });
        refreshed.push(slot.path);
      } else if (depsRoot !== null) {
        // Already at current main; opportunistically pre-link verified deps if newly available (recheck occupancy first).
        if (isSlotOccupied(slot.path, options.occupied)) continue;
        const deps = prelinkVerifiedDeps(store, repo, slot.path, depsRoot);
        if (deps.depsKey !== slot.meta.depsKey || deps.setupDigest !== slot.meta.setupDigest) {
          writeWarmMeta(slot.metaPath, {
            ...slot.meta,
            depsKey: deps.depsKey,
            setupDigest: deps.setupDigest,
          });
        }
      }
    } finally {
      await release();
    }
  }

  // 6. Create missing slots up to target while respecting disk headroom, ALL existing slots (including dirty/occupied),
  //    global slot count, and total byte cap (checked before creation and rolled back if a new slot would overshoot).
  const minCreateFree = lowDiskThresholdBytes + WARM_POOL_DISK_HEADROOM;
  if (free < minCreateFree) {
    return { created, refreshed, evicted, kept: listWarmSlots(pool.root, repo).length, skippedReason: "low-disk" };
  }

  const repoSlotsNow = listWarmSlots(pool.root, repo);
  const needed = Math.max(0, target - repoSlotsNow.length);
  if (needed === 0) {
    return { created, refreshed, evicted, kept: repoSlotsNow.length };
  }

  const allSlots = listWarmSlots(pool.root);
  let totalSlots = allSlots.length;
  let totalBytes = 0;
  let estimatedSlotBytes = 0;
  if (allSlots.length > 0) {
    const measured = await diskBytesAsync(allSlots.map(one => one.path));
    for (const one of allSlots) {
      const bytes = measured.get(one.path);
      if (bytes === undefined) {
        return { created, refreshed, evicted, kept: listWarmSlots(pool.root, repo).length, skippedReason: "low-disk" };
      }
      totalBytes += bytes;
    }
    const repoMeasured = repoSlotsNow
      .map(one => measured.get(one.path))
      .filter((n): n is number => n !== undefined && n > 0);
    if (repoMeasured.length > 0) {
      estimatedSlotBytes = Math.min(...repoMeasured);
    }
  }

  mkdirSync(repoDir, { recursive: true });
  markNeverIndex(pool.root);
  markNeverIndex(root);
  markNeverIndex(repoDir);

  for (let i = 0; i < needed; i++) {
    if (outOfTime()) {
      return { created, refreshed, evicted, kept: listWarmSlots(pool.root, repo).length, skippedReason: "budget" };
    }
    if (totalSlots >= maxTotal || totalBytes >= maxTotalBytes) break;
    if (estimatedSlotBytes > 0 && totalBytes + estimatedSlotBytes > maxTotalBytes) break;
    const freeNow = await readFreeBytes();
    if (freeNow === null || freeNow < minCreateFree) {
      return { created, refreshed, evicted, kept: listWarmSlots(pool.root, repo).length, skippedReason: "low-disk" };
    }

    const slotName = `warm-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
    const slotPath = join(repoDir, slotName);
    if (!safePoolPath(pool.root, slotPath)) {
      return { created, refreshed, evicted, kept: listWarmSlots(pool.root, repo).length, skippedReason: "unsafe-pool" };
    }
    const release = await reserveCheckout(slotPath);
    if (release === null) continue;
    try {
      const added = await pool.runRepoGit(repo, ["worktree", "add", "--detach", slotPath, base.commit]);
      if (added.code !== 0) break;
      const deps = prelinkVerifiedDeps(store, repo, slotPath, depsRoot);
      const slotSize = (await diskBytesAsync([slotPath])).get(slotPath);
      if (slotSize === undefined || totalBytes + slotSize > maxTotalBytes) {
        // Roll back the unpublished slot only through the same safe path as eviction: unoccupied, clean, and Git's own
        // removal. When that refuses, the checkout is never force-deleted; it is published below and counted, so the
        // next eviction pass handles it like any other slot.
        const safeToRemove = (): boolean => !isSlotOccupied(slotPath, options.occupied);
        const rolledBack = safeToRemove()
          && await pool.inspect(slotPath) === "clean"
          && await pool.removeCleanWarmWorktree(repo, slotPath, safeToRemove);
        if (rolledBack) break;
      }
      const stamp = now().toISOString();
      writeWarmMeta(warmMetaPath(slotPath), {
        version: 1,
        repo: canonical(repo),
        baseCommit: base.commit,
        baseRef: base.ref,
        createdAt: stamp,
        refreshedAt: stamp,
        depsKey: deps.depsKey,
        setupDigest: deps.setupDigest,
      });
      created.push(slotPath);
      totalSlots++;
      totalBytes += slotSize ?? 0;
      estimatedSlotBytes = slotSize ?? estimatedSlotBytes;
      if (slotSize === undefined || totalBytes > maxTotalBytes) break;
    } finally {
      await release();
    }
  }

  return { created, refreshed, evicted, kept: listWarmSlots(pool.root, repo).length };
}

/**
 * Single-call cleanliness + HEAD inspection of a detached warm standby slot.
 * Parses `git status --porcelain=v2 -z --branch --untracked-files=all --ignored=matching --ignore-submodules=all`
 * to prove the slot is detached, has zero tracked/untracked changes, zero non-regenerable ignored files,
 * and returns its exact HEAD commit oid. Fails closed (`null`) on any unexpected entry or error.
 */
async function inspectWarmSlotFast(
  runCheckoutGit: (repo: string, cwd: string, gitArgs: readonly string[], prefix?: readonly string[]) => Promise<ExecResult>,
  repo: string,
  slotPath: string,
): Promise<{ head: string } | null> {
  const res = await runCheckoutGit(
    repo,
    slotPath,
    ["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all", "--ignored=matching", "--ignore-submodules=all"],
    READ_ONLY,
  );
  if (res.code !== 0) return null;
  let head: string | null = null;
  let detached = false;
  for (const entry of res.stdout.split("\0")) {
    if (entry === "") continue;
    if (entry.startsWith("# branch.oid ")) {
      const candidate = entry.slice("# branch.oid ".length).trim();
      if (!/^[0-9a-f]{40,64}$/.test(candidate)) return null;
      head = candidate;
      continue;
    }
    if (entry.startsWith("# branch.head ")) {
      detached = entry.slice("# branch.head ".length).trim() === "(detached)";
      continue;
    }
    if (entry.startsWith("# ")) continue;
    if (entry.startsWith("! ")) {
      const ignored = entry.slice(2);
      if (!isRegenerableIgnoredPath(ignored)) return null;
      continue;
    }
    // Any tracked change, conflict, rename, or untracked file means the slot is dirty.
    return null;
  }
  return detached && head !== null ? { head } : null;
}

/**
 * Atomically claim a clean warm standby checkout for a new branch `(branch, oid)` during `WorktreePool.lease()`.
 * Never creates new warm slots (that belongs strictly to housekeeping). Falls back cleanly on any mismatch.
 */
export async function claimWarmSlot(args: {
  store: Store;
  poolRoot: string;
  repo: string;
  target: string;
  branch: string;
  oid: string;
  runRepoGit: (repo: string, gitArgs: readonly string[], prefix?: readonly string[]) => Promise<ExecResult>;
  runCheckoutGit: (repo: string, cwd: string, gitArgs: readonly string[], prefix?: readonly string[]) => Promise<ExecResult>;
  teardown: Git;
  inspect: (path: string) => Promise<"clean" | KeptWhy>;
  depsRoot: string | null;
  /** OS-process occupancy check (defaults to fail-closed `processesInStrict`). */
  occupied?: (path: string) => boolean;
}): Promise<WarmClaimResult> {
  const slots = listWarmSlots(args.poolRoot, args.repo);
  if (slots.length === 0) return { ok: false, reason: "empty" };

  // Prefer exact commit match first, then newest slots.
  const ordered = [...slots].sort((a, b) => {
    const aExact = a.meta.baseCommit === args.oid ? 0 : 1;
    const bExact = b.meta.baseCommit === args.oid ? 0 : 1;
    if (aExact !== bExact) return aExact - bExact;
    return b.meta.refreshedAt.localeCompare(a.meta.refreshedAt);
  });

  for (const slot of ordered) {
    if (!safePoolPath(args.poolRoot, slot.path) || !safePoolPath(args.poolRoot, args.target)) continue;
    const release = await reserveCheckout(slot.path);
    if (release === null) continue;
    let branchCreated = false;
    try {
      if (isSlotOccupied(slot.path, args.occupied)) continue;
      const checked = await inspectWarmSlotFast(args.runCheckoutGit, args.repo, slot.path);
      if (checked === null) continue;
      const slotHead = checked.head;
      let fastForwarded = false;
      if (slotHead !== args.oid) {
        // When moving a slot's HEAD, run full inspect first (proves HEAD has no orphaned commits) before reset --keep.
        if (await args.inspect(slot.path) !== "clean") continue;
        // Recheck OS-process occupancy immediately before `git reset --keep`.
        if (isSlotOccupied(slot.path, args.occupied)) continue;
        const moved = await args.runCheckoutGit(args.repo, slot.path, ["reset", "--keep", args.oid]);
        const after = moved.code === 0 ? await inspectWarmSlotFast(args.runCheckoutGit, args.repo, slot.path) : null;
        if (after === null || after.head !== args.oid) {
          continue;
        }
        fastForwarded = true;
      }

      const branchRes = await args.runRepoGit(args.repo, [
        "update-ref", "--create-reflog", "-m", branchCreatedMessage(args.branch),
        `refs/heads/${args.branch}`, args.oid, "0".repeat(args.oid.length),
      ]);
      if (branchRes.code !== 0) return { ok: false, reason: branchRes.stderr.trim() || "branch-create-failed" };
      branchCreated = true;

      if (!safePoolPath(args.poolRoot, args.target)) {
        await args.teardown(args.repo, ["update-ref", "-d", `refs/heads/${args.branch}`, args.oid]);
        branchCreated = false;
        return { ok: false, reason: "unsafe-target" };
      }
      // Recheck OS-process occupancy immediately before `git worktree move`.
      if (isSlotOccupied(slot.path, args.occupied)) {
        await args.teardown(args.repo, ["update-ref", "-d", `refs/heads/${args.branch}`, args.oid]);
        branchCreated = false;
        continue;
      }

      const moveRes = await args.runRepoGit(args.repo, ["worktree", "move", slot.path, args.target]);
      if (moveRes.code !== 0) {
        await args.teardown(args.repo, ["update-ref", "-d", `refs/heads/${args.branch}`, args.oid]);
        branchCreated = false;
        continue;
      }

      // Attach moved detached worktree directly to the newly created branch (same commit, zero tree rewrite).
      const attachRes = await args.runCheckoutGit(args.repo, args.target, ["symbolic-ref", "HEAD", `refs/heads/${args.branch}`]);
      let attached = false;
      if (attachRes.code === 0) {
        try {
          const binding = trustedWorktreeBinding(args.repo, args.target, [args.poolRoot]);
          const headBytes = readRegularBounded(join(binding.gitdir, "HEAD"), 1024);
          attached = headBytes !== null && headBytes.toString("utf8").trim() === `ref: refs/heads/${args.branch}`;
        } catch {
          attached = false;
        }
      }
      if (!attached) {
        // Move already happened; try to remove target and roll back branch so cold fallback stays clean.
        await args.teardown(args.repo, ["worktree", "remove", "--force", args.target]);
        await args.teardown(args.repo, ["update-ref", "-d", `refs/heads/${args.branch}`, args.oid]);
        try { rmSync(slot.metaPath, { force: true }); } catch { /* ignore */ }
        return { ok: false, reason: "attach-failed" };
      }

      try { rmSync(slot.metaPath, { force: true }); } catch { /* best-effort */ }

      // Re-verify pre-linked shared dependencies right at claim time (never trust stale sidecar metadata!).
      // Fast path checks exact computed key once (single readyCopy/manifestDigest) before falling back to legacy scan.
      let prelinkedSetupDigest: string | null = null;
      if (args.depsRoot !== null) {
        const linked = linkedKey(args.target, args.depsRoot);
        const liveSetup = args.store.liveWorktreeSetup(args.repo);
        if (linked !== null) {
          const direct = liveSetup === null ? null : sharingFor({ repo: args.repo, worktree: args.target, setup: liveSetup });
          const matched = liveSetup !== null && direct !== null && (
            (direct.key === linked && readyCopy(args.depsRoot, linked) !== null) ||
            (direct.key !== linked && sharingFor({ repo: args.repo, worktree: args.target, setup: liveSetup, root: args.depsRoot })?.key === linked)
          );
          if (matched && liveSetup !== null) {
            prelinkedSetupDigest = liveSetup.digest;
          } else {
            // Lockfile or setup changed since warming: detach stale link cleanly so builder runs fresh link/setup.
            detachShared(args.target, args.depsRoot);
          }
        }
      }

      return {
        ok: true,
        slotPath: slot.path,
        baseCommit: args.oid,
        fastForwarded,
        prelinkedSetupDigest,
      };
    } finally {
      if (branchCreated && !existsSync(args.target)) {
        await args.teardown(args.repo, ["update-ref", "-d", `refs/heads/${args.branch}`, args.oid]);
      }
      await release();
    }
  }

  return { ok: false, reason: "no-clean-slot" };
}

// ---------------------------------------------------------------------------
// `.worktreeinclude`: copy gitignored regular files into newly leased checkouts
// ---------------------------------------------------------------------------

/** Sidecar digest record placed BESIDE the checkout (outside build write allowlist, invisible to `git status`). */
function includedRecordPath(checkoutPath: string): string {
  return `${checkoutPath}${INCLUDED_RECORD_SUFFIX}`;
}

function readIncludedRecord(checkoutPath: string): IncludedRecord | null {
  try {
    const file = includedRecordPath(checkoutPath);
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 256 * 1024) return null;
    const parsed = JSON.parse(readFileSync(file, "utf8")) as IncludedRecord;
    if (parsed?.version !== 1 || parsed.files === null || typeof parsed.files !== "object" || Array.isArray(parsed.files)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function forgetIncludedRecord(checkoutPath: string): void {
  try { rmSync(includedRecordPath(checkoutPath), { force: true }); } catch { /* best-effort */ }
}

function readRegularBounded(filePath: string, maxBytes: number): Buffer | null {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return null;
    return readFileSync(fd);
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** Parse `.worktreeinclude` rules (gitignore-style lines; refuses traversal, `.git`, and `node_modules`). */
function parseWorktreeInclude(text: string): WorktreeIncludeRule[] {
  const rules: WorktreeIncludeRule[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    let body = trimmed;
    let negate = false;
    if (body.startsWith("!")) {
      negate = true;
      body = body.slice(1).trim();
    }
    if (body === "" || body.includes("\0") || body.includes("\\")) continue;
    let anchored = false;
    if (body.startsWith("/")) {
      anchored = true;
      body = body.slice(1);
    }
    let dirOnly = false;
    if (body.endsWith("/")) {
      dirOnly = true;
      body = body.slice(0, -1);
    }
    if (body === "") continue;
    const segments = body.split("/");
    if (segments.some(seg => seg === "" || seg === "." || seg === ".." || seg === ".git" || seg === "node_modules")) continue;
    if (body.includes("/")) anchored = true;
    rules.push({ negate, anchored, dirOnly, pattern: body });
  }
  return rules;
}

/** Match a single path segment against a simple wildcard pattern (`*`, `?`) without regex backtracking. */
function segmentMatches(pattern: string, segment: string): boolean {
  let pi = 0;
  let si = 0;
  let starPi = -1;
  let starSi = -1;
  while (si < segment.length) {
    if (pi < pattern.length && (pattern[pi] === "?" || pattern[pi] === segment[si])) {
      pi++;
      si++;
    } else if (pi < pattern.length && pattern[pi] === "*") {
      starPi = pi++;
      starSi = si;
    } else if (starPi !== -1) {
      pi = starPi + 1;
      si = ++starSi;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === "*") pi++;
  return pi === pattern.length;
}

function segmentsMatch(patSegs: readonly string[], pathSegs: readonly string[], pi = 0, si = 0): boolean {
  while (pi < patSegs.length && si < pathSegs.length) {
    const pat = patSegs[pi]!;
    if (pat === "**") {
      if (pi === patSegs.length - 1) return true;
      for (let k = si; k <= pathSegs.length; k++) {
        if (segmentsMatch(patSegs, pathSegs, pi + 1, k)) return true;
      }
      return false;
    }
    if (!segmentMatches(pat, pathSegs[si]!)) return false;
    pi++;
    si++;
  }
  while (pi < patSegs.length && patSegs[pi] === "**") pi++;
  return pi === patSegs.length && si === pathSegs.length;
}

function matchesIncludeRules(relPath: string, rules: readonly WorktreeIncludeRule[]): boolean {
  const pathSegs = relPath.split("/");
  let matched = false;
  for (const rule of rules) {
    const patSegs = rule.pattern.split("/");
    let hit = false;
    if (rule.dirOnly) {
      if (rule.anchored) {
        hit = pathSegs.length > patSegs.length && segmentsMatch(patSegs, pathSegs.slice(0, patSegs.length));
      } else {
        for (let i = 0; i < pathSegs.length - 1; i++) {
          if (segmentMatches(rule.pattern, pathSegs[i]!)) { hit = true; break; }
        }
      }
    } else if (rule.anchored) {
      hit = segmentsMatch(patSegs, pathSegs);
    } else {
      hit = segmentMatches(rule.pattern, pathSegs[pathSegs.length - 1]!);
    }
    if (hit) matched = !rule.negate;
  }
  return matched;
}

function copyFileCoW(src: string, dst: string, mode: number): void {
  try {
    copyFileSync(src, dst, fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") throw error;
    // Fallback when filesystem doesn't support reflink/clonefile.
    copyFileSync(src, dst, fsConstants.COPYFILE_EXCL);
  }
  // Preserve regular permission bits (ignore suid/sgid/sticky).
  try {
    const safeMode = mode & 0o777;
    if (safeMode !== 0) {
      // copyFileSync already preserves mode on POSIX, keep as-is when readable.
    }
  } catch { /* ignore */ }
}

/**
 * Copy gitignored regular files listed in `<repo>/.worktreeinclude` into `target`.
 * Never copies tracked files, symlinks, `.git`, `node_modules`, or anything escaping `repo`.
 * Never overwrites existing files in `target`.
 */
export async function applyWorktreeInclude(
  repo: string,
  target: string,
  git?: Git,
): Promise<{ copied: string[]; skipped: string[] }> {
  const copied: string[] = [];
  const skipped: string[] = [];
  const repoReal = canonical(repo);
  const includeFile = join(repoReal, WORKTREE_INCLUDE_FILE);
  const raw = readRegularBounded(includeFile, WORKTREE_INCLUDE_FILE_MAX_BYTES);
  if (raw === null) return { copied, skipped };
  const rules = parseWorktreeInclude(raw.toString("utf8"));
  if (rules.length === 0) return { copied, skipped };

  let ignoredPaths: string[];
  if (git !== undefined) {
    const listed = await git(repoReal, [...READ_ONLY, "ls-files", "--others", "--ignored", "--exclude-standard", "-z"]);
    if (listed.code !== 0) return { copied, skipped };
    ignoredPaths = listed.stdout.split("\0").filter(Boolean);
  } else {
    // Fallback when invoked directly without a custom Git runner (e.g. unit test seam): use hardened git check.
    const { teardownGit } = await import("./teardown-git.js");
    const { run } = await import("./exec.js");
    const listed = await teardownGit(run, { repo: repoReal })(repoReal, [...READ_ONLY, "ls-files", "--others", "--ignored", "--exclude-standard", "-z"]);
    if (listed.code !== 0) return { copied, skipped };
    ignoredPaths = listed.stdout.split("\0").filter(Boolean);
  }

  const targetReal = canonical(target);
  const digests: Record<string, string> = readIncludedRecord(target)?.files ?? {};
  let totalBytes = 0;

  for (const rel of ignoredPaths) {
    if (copied.length >= WORKTREE_INCLUDE_MAX_FILES) { skipped.push(rel); continue; }
    if (rel.startsWith("/") || rel.includes("\0") || rel.includes("\\")) { skipped.push(rel); continue; }
    const segs = rel.split("/");
    if (segs.some(seg => seg === "" || seg === "." || seg === ".." || seg === ".git" || seg === "node_modules")) {
      continue;
    }
    if (!matchesIncludeRules(rel, rules)) continue;

    const src = join(repoReal, rel);
    let st: ReturnType<typeof lstatSync>;
    try { st = lstatSync(src); } catch { skipped.push(rel); continue; }
    if (!st.isFile() || st.isSymbolicLink()) { skipped.push(rel); continue; }

    // Ensure no symlink in any ancestor component escapes `repoReal`.
    let realSrc: string;
    try { realSrc = realpathSync(src); } catch { skipped.push(rel); continue; }
    const relFromRepo = relative(repoReal, realSrc);
    if (relFromRepo === "" || relFromRepo.startsWith("..") || isAbsolute(relFromRepo)) {
      skipped.push(rel);
      continue;
    }

    if (totalBytes + st.size > WORKTREE_INCLUDE_MAX_BYTES) {
      skipped.push(rel);
      continue;
    }

    const dst = join(targetReal, rel);
    const dstParent = dirname(dst);
    if (!safePoolPath(targetReal, dstParent)) { skipped.push(rel); continue; }
    try {
      lstatSync(dst);
      // Already exists in target: never overwrite.
      skipped.push(rel);
      continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") { skipped.push(rel); continue; }
    }

    const bytes = readRegularBounded(src, WORKTREE_INCLUDE_MAX_BYTES - totalBytes);
    if (bytes === null) { skipped.push(rel); continue; }

    try {
      mkdirSync(dstParent, { recursive: true });
      if (!safePoolPath(targetReal, dstParent)) { skipped.push(rel); continue; }
      copyFileCoW(src, dst, st.mode);
      digests[rel] = createHash("sha256").update(bytes).digest("hex");
      totalBytes += bytes.length;
      copied.push(rel);
    } catch {
      skipped.push(rel);
    }
  }

  if (copied.length > 0) {
    const recordFile = includedRecordPath(target);
    const temp = `${recordFile}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(temp, `${JSON.stringify({ version: 1, files: digests }, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, recordFile);
  }

  return { copied, skipped };
}

function fileMatchesDigest(checkoutPath: string, relPath: string, expectedSha: string): boolean {
  const full = join(checkoutPath, relPath);
  const bytes = readRegularBounded(full, WORKTREE_INCLUDE_MAX_BYTES);
  if (bytes === null) return false;
  return createHash("sha256").update(bytes).digest("hex") === expectedSha;
}

/**
 * True when an ignored entry reported by `git ls-files --others --ignored --exclude-standard --directory`
 * consists exclusively of unmodified `.worktreeinclude` copies (and/or regenerable ignored paths).
 * Any modification or extra non-regenerable file returns false so cleanup preserves it as `"has changes"`.
 */
export function isUnmodifiedIncludedPath(checkoutPath: string, rawEntry: string): boolean {
  const record = readIncludedRecord(checkoutPath);
  if (record === null) return false;
  const trimmed = rawEntry.endsWith("/") ? rawEntry.slice(0, -1) : rawEntry;
  if (trimmed === "") return false;
  if (!rawEntry.endsWith("/")) {
    const expected = record.files[trimmed];
    return expected !== undefined && fileMatchesDigest(checkoutPath, trimmed, expected);
  }
  // Directory entry: walk inside without following symlinks and verify every leaf is either regenerable or an unmodified included file.
  const prefix = `${trimmed}/`;
  const hasAnyIncluded = Object.keys(record.files).some(key => key.startsWith(prefix));
  if (!hasAnyIncluded) return false;
  const stack: string[] = [trimmed];
  let visited = 0;
  while (stack.length > 0) {
    const curRel = stack.pop()!;
    const curFull = join(checkoutPath, curRel);
    let names: string[];
    try { names = readdirSync(curFull); } catch { return false; }
    for (const name of names) {
      if (++visited > 2_000) return false;
      const childRel = `${curRel}/${name}`;
      if (isRegenerableIgnoredPath(childRel)) continue;
      const childFull = join(checkoutPath, childRel);
      let st: ReturnType<typeof lstatSync>;
      try { st = lstatSync(childFull); } catch { return false; }
      if (st.isSymbolicLink()) return false;
      if (st.isDirectory()) {
        stack.push(childRel);
      } else if (st.isFile()) {
        const expected = record.files[childRel];
        if (expected === undefined || !fileMatchesDigest(checkoutPath, childRel, expected)) return false;
      } else {
        return false;
      }
    }
  }
  return true;
}
