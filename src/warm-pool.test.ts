import { gitIn, makeRepo, standby } from "../test/warm-pool.js";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { cleanCheckouts } from "./checkout-cleanup.js";
import { register } from "./runner.js";
import { depsKey, linkedKey, lockDigest, nodeIdentity, promoteInstall } from "./shared-deps.js";
import { GIB } from "./storage.js";
import { openStore, type Store } from "./store.js";
import { addApprover } from "./scope.js";
import {
  applyWorktreeInclude,
  evictWarmPool,
  isWarmPath,
  listWarmSlots,
  refreshWarmPool,
  WARM_POOL_DISK_HEADROOM,
  WARM_SLOT_MAX_IDLE_MS,
  warmRoot,
} from "./warm-pool.js";
import { WorktreePool, worktreePath } from "./worktree.js";

const T0 = new Date("2026-12-10T10:00:00.000Z");
const at = (hours: number) => new Date(T0.getTime() + hours * 3_600_000);

test("refresh reports and preserves an attached slot even when main advances", async () => {
  const { pool, store, repo, slot, options } = await standby();
  gitIn(slot, "switch", "-qc", "personal");
  gitIn(slot, "commit", "--allow-empty", "-qm", "local work");
  const original = gitIn(slot, "rev-parse", "HEAD");
  gitIn(repo, "commit", "--allow-empty", "-qm", "new main");
  const result = await refreshWarmPool(store, pool, repo, () => at(1), options);
  expect(gitIn(repo, "rev-parse", "personal")).toBe(original);
  expect(gitIn(slot, "branch", "--show-current")).toBe("personal");
  expect(result.refreshed).toEqual([]);
  expect(result).toMatchObject({ attached: [slot] });
  expect((await evictWarmPool(pool, at(2), { all: true, occupied: options.occupied })).kept).toEqual([slot]);
});

describe("warm worktree pool & .worktreeinclude", () => {
  let root: string;
  let repo: string;
  let poolRoot: string;
  let dbFile: string;
  let store: Store;
  let pool: WorktreePool;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "warm-pool-test-")));
    repo = makeRepo(root);
    poolRoot = join(root, "worktrees");
    dbFile = join(root, "orders.db");
    store = openStore(dbFile);
    register(store, { name: "builder-1", host: "test-host", now: T0 });
    pool = new WorktreePool(store, { root: poolRoot });
  });

  afterEach(() => {
    store.close();
    try { execFileSync("chmod", ["-R", "u+w", root]); } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true });
  });

  test("refreshWarmPool creates bounded standby checkouts at current main, adopt() ignores them, and lease() claims one warmly", async () => {
    const mainHead = gitIn(repo, "rev-parse", "HEAD");
    const refreshed = await refreshWarmPool(store, pool, repo, () => T0, {
      targetPerRepo: 2,
      freeBytes: async () => 50 * GIB,
    });
    expect(refreshed.created).toHaveLength(2);
    expect(refreshed.kept).toBe(2);

    const slots = listWarmSlots(poolRoot, repo);
    expect(slots).toHaveLength(2);
    for (const slot of slots) {
      expect(isWarmPath(poolRoot, slot.path)).toBe(true);
      expect(slot.meta.baseCommit).toBe(mainHead);
      expect(existsSync(join(slot.path, "README.md"))).toBe(true);
    }

    // adopt() must NEVER adopt warm standby checkouts as orphaned task checkouts.
    const adopted = await pool.adopt(repo, T0);
    expect(adopted).toEqual({ ok: true, adopted: [], forgotten: [] });

    // Lease a brand new branch from main: claims a warm slot instead of cold worktree add!
    const leased = await pool.lease({
      repo,
      branch: "toolroll/task-1",
      base: "main",
      runner: "builder-1",
      now: T0,
    });
    expect(leased.ok).toBe(true);
    if (!leased.ok) return;
    expect(leased.created).toBe(true);
    expect(leased.warmClaimed).toBe(true);
    expect(gitIn(leased.worktree.path, "symbolic-ref", "-q", "HEAD")).toBe("refs/heads/toolroll/task-1");
    expect(gitIn(leased.worktree.path, "rev-parse", "HEAD")).toBe(mainHead);
    expect(gitIn(leased.worktree.path, "status", "--porcelain", "--untracked-files=all")).toBe("?? .standing-orders-lease");
    // One warm slot remains in the pool until housekeeping refreshes again (never refilled on the control loop!).
    expect(listWarmSlots(poolRoot, repo)).toHaveLength(1);
  });

  test("refreshWarmPool pre-links verified shared node_modules and lease() verifies and stamps setupDigest", async () => {
    const depsRoot = join(root, "deps");
    const approver = addApprover(store, "alex", T0);
    expect(approver.ok).toBe(true);
    const setup = store.setWorktreeSetup({ repo, command: "npm ci", timeoutMs: 60_000, approvedBy: "alex" }, T0);

    // Seed a verified shared install matching repo's lockfile.
    const seed = join(root, "seed");
    mkdirSync(join(seed, "node_modules", "left-pad"), { recursive: true });
    writeFileSync(join(seed, "package.json"), readFileSync(join(repo, "package.json")));
    writeFileSync(join(seed, "package-lock.json"), readFileSync(join(repo, "package-lock.json")));
    writeFileSync(join(seed, "node_modules", "left-pad", "index.js"), "module.exports = 42;\n");
    writeFileSync(join(seed, "node_modules", ".package-lock.json"), readFileSync(join(repo, "package-lock.json")));
    const lock = lockDigest(seed)!;
    const node = nodeIdentity()!;
    const key = depsKey(repo, setup.digest, lock, node);
    expect(promoteInstall({ root: depsRoot, repo, worktree: seed, key, lock, node, setupDigest: setup.digest, now: T0 })).toBe("link");

    const refreshed = await refreshWarmPool(store, pool, repo, () => T0, {
      targetPerRepo: 1,
      depsRoot,
      freeBytes: async () => 50 * GIB,
    });
    expect(refreshed.created).toHaveLength(1);
    const slot = listWarmSlots(poolRoot, repo)[0]!;
    expect(slot.meta.depsKey).toBe(key);
    expect(slot.meta.setupDigest).toBe(setup.digest);
    expect(linkedKey(slot.path, depsRoot)).toBe(key);

    // Lease claims the pre-warmed checkout and stamps setupDigest after re-verifying at claim time.
    const leased = await pool.lease({
      repo,
      branch: "toolroll/warm-deps",
      base: "main",
      runner: "builder-1",
      now: T0,
    });
    expect(leased.ok).toBe(true);
    if (!leased.ok) return;
    expect(leased.warmClaimed).toBe(true);
    expect(linkedKey(leased.worktree.path, depsRoot)).toBe(key);
    expect(store.getWorktree(leased.worktree.path)?.setupDigest).toBe(setup.digest);
    expect(readFileSync(join(leased.worktree.path, "node_modules", "left-pad", "index.js"), "utf8")).toBe("module.exports = 42;\n");

    // The note and shared installation are intact, but the checkout now loads another package.
    const [changed] = (await refreshWarmPool(store, pool, repo, () => T0, {
      targetPerRepo: 1, depsRoot, freeBytes: async () => 50 * GIB,
    })).created;
    const link = join(changed!, "node_modules", "left-pad");
    rmSync(link);
    symlinkSync(seed, link);
    const swapped = await pool.lease({ repo, branch: "toolroll/swapped", base: "main", runner: "builder-1", now: T0 });
    expect(swapped.ok).toBe(true);
    if (!swapped.ok) return;
    expect(swapped.warmClaimed).toBeUndefined();
    expect(store.getWorktree(swapped.worktree.path)?.setupDigest ?? null).toBeNull();
    expect(existsSync(join(swapped.worktree.path, "node_modules"))).toBe(false);
    expect(realpathSync(link)).toBe(seed);
    rmSync(link);
    symlinkSync(join(depsRoot, key, "node_modules", "left-pad"), link);

    // A fresh-base move between attachment and saving the lease can change the install.
    gitIn(repo, "switch", "-qc", "new-base");
    writeFileSync(join(repo, "package-lock.json"), '{"lockfileVersion":3,"packages":{}}\n');
    gitIn(repo, "commit", "-qam", "change dependencies");
    gitIn(repo, "switch", "-q", "main");
    store.createTask({ id: "fresh-deps", title: "Update dependencies" }, T0);
    const fresh = await pool.lease({
      repo, branch: "toolroll/fresh-deps", base: "main", runner: "builder-1", now: T0,
      taskRef: store.refFor("built-in", "fresh-deps").id, freshBase: { main: "new-base", recordedBase: null },
    });
    expect(fresh).toMatchObject({ ok: true, warmClaimed: true, base: { head: gitIn(repo, "rev-parse", "new-base") } });
    if (!fresh.ok) return;
    expect(store.getWorktree(fresh.worktree.path)?.setupDigest ?? null).toBeNull();
    expect(existsSync(join(fresh.worktree.path, "node_modules"))).toBe(false);

    // A local link changed during the last setup check, after Git attached the branch.
    await refreshWarmPool(store, pool, repo, () => T0, { targetPerRepo: 1, depsRoot, freeBytes: async () => 50 * GIB });
    const request = { repo, branch: "toolroll/late-swap", base: "main", runner: "builder-1", now: T0 };
    const target = worktreePath(pool.root, repo, request.branch);
    const lateLink = join(target, "node_modules", "left-pad");
    const readSetup = store.liveWorktreeSetup.bind(store);
    const duringSetup = vi.spyOn(store, "liveWorktreeSetup").mockImplementationOnce(project => {
      rmSync(lateLink);
      symlinkSync(seed, lateLink);
      return readSetup(project);
    });
    try { expect(await pool.lease(request)).toMatchObject({ ok: false }); }
    finally { duringSetup.mockRestore(); }
    expect(await pool.adopt(repo, T0)).toMatchObject({ adopted: [] });
    expect(await pool.lease({ ...request, reuseBranch: true })).toMatchObject({ ok: false });
    expect(realpathSync(lateLink)).toBe(seed);

    // Re-warm another slot, then poison package code inside the shared copy WITHOUT touching .package-lock.json.
    await refreshWarmPool(store, pool, repo, () => T0, {
      targetPerRepo: 1,
      depsRoot,
      freeBytes: async () => 50 * GIB,
    });
    const sharedModules = join(depsRoot, key, "node_modules");
    execFileSync("chmod", ["-R", "u+w", sharedModules]);
    writeFileSync(join(sharedModules, "left-pad", "index.js"), "module.exports = 99;\n");

    // Warm claim MUST detect the tampered package code, detach the link, retire the copy, and NOT stamp setupDigest!
    const poisonedClaim = await pool.lease({
      repo,
      branch: "toolroll/warm-deps-poisoned",
      base: "main",
      runner: "builder-1",
      now: T0,
    });
    expect(poisonedClaim.ok).toBe(true);
    if (!poisonedClaim.ok) return;
    expect(poisonedClaim.warmClaimed).toBe(true);
    expect(linkedKey(poisonedClaim.worktree.path, depsRoot)).toBeNull();
    expect(existsSync(join(poisonedClaim.worktree.path, "node_modules"))).toBe(false);
    expect(store.getWorktree(poisonedClaim.worktree.path)?.setupDigest ?? null).toBeNull();
    expect(existsSync(join(depsRoot, key, "retired"))).toBe(true);
  });

  test("refreshWarmPool updates stale warm slots when main moves forward and never touches dirty or occupied slots", async () => {
    await refreshWarmPool(store, pool, repo, () => T0, {
      targetPerRepo: 2,
      freeBytes: async () => 50 * GIB,
    });
    const [slotA, slotB] = listWarmSlots(poolRoot, repo);
    expect(slotA).toBeDefined();
    expect(slotB).toBeDefined();

    // Dirty slotA manually (simulating unexpected edits): warm pool must never reset or delete it.
    writeFileSync(join(slotA!.path, "uncommitted.txt"), "keep me\n");

    // Advance main by one commit.
    writeFileSync(join(repo, "README.md"), "# app v2\n");
    gitIn(repo, "add", "README.md");
    gitIn(repo, "commit", "-q", "-m", "v2");
    const newHead = gitIn(repo, "rev-parse", "HEAD");

    const updated = await refreshWarmPool(store, pool, repo, () => at(1), {
      targetPerRepo: 2,
      freeBytes: async () => 50 * GIB,
    });
    // Clean slotB moved to newHead; dirty slotA was left strictly untouched!
    expect(updated.refreshed).toContain(slotB!.path);
    expect(existsSync(join(slotA!.path, "uncommitted.txt"))).toBe(true);
    expect(readFileSync(join(slotB!.path, "README.md"), "utf8")).toBe("# app v2\n");
    expect(gitIn(slotB!.path, "rev-parse", "HEAD")).toBe(newHead);
  });

  test("bounds: refuses creating warm slots on low disk or unreadable statfs, and evicts warm slots after 2 days idle or on low disk before task checkouts", async () => {
    // Unreadable statfs (null) fails closed: creates nothing.
    const blind = await refreshWarmPool(store, pool, repo, () => T0, {
      targetPerRepo: 2,
      freeBytes: async () => null,
    });
    expect(blind.created).toEqual([]);
    expect(blind.skippedReason).toBe("low-disk");

    // Low disk below threshold + headroom creates nothing.
    const low = await refreshWarmPool(store, pool, repo, () => T0, {
      targetPerRepo: 2,
      lowDiskThresholdBytes: 10 * GIB,
      freeBytes: async () => 10 * GIB + WARM_POOL_DISK_HEADROOM - 1,
    });
    expect(low.created).toEqual([]);
    expect(low.skippedReason).toBe("low-disk");

    // Plenty of space: creates 2 warm slots.
    await refreshWarmPool(store, pool, repo, () => T0, {
      targetPerRepo: 2,
      freeBytes: async () => 50 * GIB,
    });
    expect(listWarmSlots(poolRoot, repo)).toHaveLength(2);

    // 2-day idle eviction removes expired clean warm slots.
    const afterTwoDays = new Date(T0.getTime() + WARM_SLOT_MAX_IDLE_MS + 60_000);
    const idleEvicted = await evictWarmPool(pool, afterTwoDays, { maxAgeMs: WARM_SLOT_MAX_IDLE_MS });
    expect(idleEvicted.removed).toHaveLength(2);
    expect(listWarmSlots(poolRoot, repo)).toHaveLength(0);

    // Re-create 2 warm slots AND a clean saved task checkout, then trigger low-disk cleanCheckouts.
    await refreshWarmPool(store, pool, repo, () => T0, {
      targetPerRepo: 2,
      freeBytes: async () => 50 * GIB,
    });
    store.createTask({ id: "task-keep", title: "keep" }, T0);
    const ref = store.refFor("built-in", "task-keep").id;
    store.placeTask(ref, repo);
    const taskLease = await pool.lease({ repo, branch: "toolroll/task-keep", base: "main", runner: "builder-1", taskRef: ref, now: T0 });
    expect(taskLease.ok).toBe(true);
    if (!taskLease.ok) return;
    await pool.release(taskLease.worktree.path, T0);
    // Re-fill warm pool back to 2.
    await refreshWarmPool(store, pool, repo, () => T0, { targetPerRepo: 2, freeBytes: async () => 50 * GIB });
    expect(listWarmSlots(poolRoot, repo)).toHaveLength(2);

    // Simulate low disk that recovers as soon as the 2 warm slots are evicted: task checkout MUST stay untouched!
    const free = 5 * GIB;
    const clean = await cleanCheckouts(store, pool, () => at(1), {
      manual: false,
      actor: "worker",
      idle: { occupied: () => false },
      lowDisk: {
        thresholdBytes: 10 * GIB,
        freeBytes: async () => {
          const warmLeft = listWarmSlots(poolRoot, repo).length;
          return warmLeft === 0 ? 12 * GIB : free;
        },
      },
    });
    expect(listWarmSlots(poolRoot, repo)).toHaveLength(0);
    expect(existsSync(taskLease.worktree.path)).toBe(true);
    expect(clean.removed.map(one => one.path)).not.toContain(taskLease.worktree.path);
  });

  test(".worktreeinclude copies gitignored regular files on lease, blocks symlinks/traversal/tracked files, and keeps modified copies on cleanup", async () => {
    writeFileSync(join(repo, ".worktreeinclude"), "# local secrets for dev\n.env\n.env.local\nconfig/*.local.json\nREADME.md\n../escape.txt\n");
    writeFileSync(join(repo, ".env"), "API_URL=http://localhost:4000\n");
    mkdirSync(join(repo, "config"), { recursive: true });
    writeFileSync(join(repo, "config", "dev.local.json"), '{"debug":true}\n');
    // Plant a symlink for .env.local pointing outside the repo: must NEVER be copied!
    const outsideSecret = join(root, "outside-secret.txt");
    writeFileSync(outsideSecret, "TOP_SECRET\n");
    symlinkSync(outsideSecret, join(repo, ".env.local"));

    await refreshWarmPool(store, pool, repo, () => T0, { targetPerRepo: 1, freeBytes: async () => 50 * GIB });
    // Idle warm slots MUST NOT pre-copy .env before a task claims them!
    const idleSlot = listWarmSlots(poolRoot, repo)[0]!;
    expect(existsSync(join(idleSlot.path, ".env"))).toBe(false);

    const leased = await pool.lease({ repo, branch: "toolroll/with-env", base: "main", runner: "builder-1", now: T0 });
    expect(leased.ok).toBe(true);
    if (!leased.ok) return;
    expect(leased.includedFiles?.sort()).toEqual([".env", "config/dev.local.json"]);
    expect(readFileSync(join(leased.worktree.path, ".env"), "utf8")).toBe("API_URL=http://localhost:4000\n");
    expect(readFileSync(join(leased.worktree.path, "config", "dev.local.json"), "utf8")).toBe('{"debug":true}\n');
    expect(lstatSync(join(leased.worktree.path, ".env")).isSymbolicLink()).toBe(false);
    expect(existsSync(join(leased.worktree.path, ".env.local"))).toBe(false);

    // Editing .env in the worktree must NOT mutate the operator's repo .env.
    writeFileSync(join(leased.worktree.path, ".env"), "API_URL=http://localhost:9999\n");
    expect(readFileSync(join(repo, ".env"), "utf8")).toBe("API_URL=http://localhost:4000\n");

    // Modified .env makes inspect() report "has changes" so cleanup preserves user/agent edits.
    await pool.release(leased.worktree.path, T0);
    expect(await pool.inspect(leased.worktree.path)).toBe("has changes");

    // Unmodified .worktreeinclude copies allow inspect() to report "clean"!
    const leasedClean = await pool.lease({ repo, branch: "toolroll/clean-env", base: "main", runner: "builder-1", now: T0 });
    expect(leasedClean.ok).toBe(true);
    if (!leasedClean.ok) return;
    await pool.release(leasedClean.worktree.path, T0);
    expect(await pool.inspect(leasedClean.worktree.path)).toBe("clean");

    // Calling applyWorktreeInclude directly never overwrites an existing file.
    writeFileSync(join(leasedClean.worktree.path, ".env"), "CUSTOM=1\n");
    const again = await applyWorktreeInclude(repo, leasedClean.worktree.path);
    expect(again.copied).toEqual([]);
    expect(readFileSync(join(leasedClean.worktree.path, ".env"), "utf8")).toBe("CUSTOM=1\n");
  });

  test("warmRoot refuses symlinks inside .warm/", async () => {
    mkdirSync(warmRoot(poolRoot), { recursive: true });
    const decoy = join(root, "decoy");
    mkdirSync(decoy, { recursive: true });
    symlinkSync(decoy, join(warmRoot(poolRoot), "poisoned"));
    // Even with a symlink present under .warm, refresh fails closed or skips poisoned paths cleanly without writing into decoy.
    const res = await refreshWarmPool(store, pool, repo, () => T0, { targetPerRepo: 1, freeBytes: async () => 50 * GIB });
    expect(existsSync(join(decoy, ".git"))).toBe(false);
    expect(res.kept).toBeGreaterThanOrEqual(0);
  });

  test("claimWarmSlot skips standby slots carrying untracked or non-regenerable ignored files", async () => {
    await refreshWarmPool(store, pool, repo, () => T0, { targetPerRepo: 2, freeBytes: async () => 50 * GIB });
    const slots = listWarmSlots(poolRoot, repo);
    expect(slots).toHaveLength(2);
    // Dirty slot 0 with a non-regenerable gitignored file and slot 1 with an untracked file.
    writeFileSync(join(slots[0]!.path, ".env.local"), "SECRET=1\n");
    writeFileSync(join(slots[1]!.path, "stray.txt"), "keep\n");

    const leased = await pool.lease({ repo, branch: "toolroll/skip-dirty-warm", base: "main", runner: "builder-1", now: T0 });
    expect(leased.ok).toBe(true);
    if (!leased.ok) return;
    // Neither dirty warm slot was claimed; lease fell back cleanly to a fresh cold checkout and preserved both dirty slots.
    expect(leased.warmClaimed).toBeUndefined();
    expect(existsSync(join(slots[0]!.path, ".env.local"))).toBe(true);
    expect(existsSync(join(slots[1]!.path, "stray.txt"))).toBe(true);
    await pool.release(leased.worktree.path, T0);
  });

  test("fail-closed OS-process occupancy protects clean warm slots from refresh, eviction, and claim even without a lease marker", async () => {
    await refreshWarmPool(store, pool, repo, () => T0, { targetPerRepo: 1, freeBytes: async () => 50 * GIB });
    const slot = listWarmSlots(poolRoot, repo)[0]!;
    expect(slot).toBeDefined();
    const initialHead = gitIn(slot.path, "rev-parse", "HEAD");

    // Spawn an unrecorded real OS process with cwd inside the clean warm slot (simulates a person's shell/editor).
    const child = spawn(process.execPath, ["-e", "process.stdout.write('ready\\n'); process.stdin.resume();"], {
      cwd: slot.path,
      stdio: ["pipe", "pipe", "ignore"],
    });
    try {
      await new Promise<void>((resolveReady, rejectReady) => {
        let out = "";
        child.once("error", rejectReady);
        child.once("exit", code => rejectReady(new Error(`helper exited early: ${code}`)));
        child.stdout.on("data", chunk => {
          out += String(chunk);
          if (out.includes("ready")) resolveReady();
        });
      });

      // Advance main: refreshWarmPool MUST NOT reset or touch the occupied slot.
      writeFileSync(join(repo, "README.md"), "# app v-occupied\n");
      gitIn(repo, "add", "README.md");
      gitIn(repo, "commit", "-q", "-m", "v-occupied");
      const refreshed = await refreshWarmPool(store, pool, repo, () => at(1), {
        targetPerRepo: 1,
        freeBytes: async () => 50 * GIB,
      });
      expect(refreshed.refreshed).not.toContain(slot.path);
      expect(gitIn(slot.path, "rev-parse", "HEAD")).toBe(initialHead);

      // Eviction without an explicit `occupied` callback (like housekeeping eviction) MUST NOT remove the occupied slot
      // (while evicting any unoccupied extra slot so only the occupied slot remains in the pool).
      const evicted = await evictWarmPool(pool, new Date(T0.getTime() + WARM_SLOT_MAX_IDLE_MS + 60_000), {
        all: true,
      });
      expect(evicted.removed).not.toContain(slot.path);
      expect(existsSync(slot.path)).toBe(true);
      expect(listWarmSlots(poolRoot, repo).map(one => one.path)).toEqual([slot.path]);

      // Claiming via pool.lease() MUST skip the occupied slot and fall back cleanly to a cold checkout.
      const leased = await pool.lease({ repo, branch: "toolroll/skip-occupied", base: "main", runner: "builder-1", now: at(1) });
      expect(leased.ok).toBe(true);
      if (!leased.ok) return;
      expect(leased.warmClaimed).toBeUndefined();
      expect(existsSync(slot.path)).toBe(true);
      expect(gitIn(slot.path, "rev-parse", "HEAD")).toBe(initialHead);
      await pool.release(leased.worktree.path, at(1));
    } finally {
      child.kill("SIGKILL");
      await new Promise<void>(resolveExit => child.once("close", () => resolveExit()));
    }
  });

  test("unreadable OS occupancy fails closed and late-arriving processes are caught on recheck right before mutation", async () => {
    await refreshWarmPool(store, pool, repo, () => T0, { targetPerRepo: 1, freeBytes: async () => 50 * GIB });
    const slot = listWarmSlots(poolRoot, repo)[0]!;
    const initialHead = gitIn(slot.path, "rev-parse", "HEAD");

    // Advance main so refresh wants to reset the slot.
    writeFileSync(join(repo, "README.md"), "# app v-recheck\n");
    gitIn(repo, "add", "README.md");
    gitIn(repo, "commit", "-q", "-m", "v-recheck");

    // 1. Throwing occupancy probe fails closed on refresh, eviction, and claim.
    const blindOccupied = () => { throw new Error("lsof unreadable"); };
    const refreshedBlind = await refreshWarmPool(store, pool, repo, () => at(1), {
      targetPerRepo: 1,
      freeBytes: async () => 50 * GIB,
      occupied: blindOccupied,
    });
    expect(refreshedBlind.refreshed).toEqual([]);
    expect(gitIn(slot.path, "rev-parse", "HEAD")).toBe(initialHead);

    const evictedBlind = await evictWarmPool(pool, at(1), { all: true, occupied: blindOccupied });
    expect(evictedBlind.removed).toEqual([]);
    expect(existsSync(slot.path)).toBe(true);

    const blindPool = new WorktreePool(store, { root: poolRoot, warmOccupied: blindOccupied });
    const blindLease = await blindPool.lease({ repo, branch: "toolroll/blind-occ", base: "main", runner: "builder-1", now: at(1) });
    expect(blindLease.ok).toBe(true);
    if (!blindLease.ok) return;
    expect(blindLease.warmClaimed).toBeUndefined();
    expect(existsSync(slot.path)).toBe(true);
    await blindPool.release(blindLease.worktree.path, at(1));

    // 2. Late-arriving process between initial check (false) and pre-mutation recheck (true) aborts refresh, eviction, and claim.
    let refreshChecks = 0;
    const lateRefresh = await refreshWarmPool(store, pool, repo, () => at(1), {
      targetPerRepo: 1,
      freeBytes: async () => 50 * GIB,
      occupied: () => ++refreshChecks >= 2,
    });
    expect(lateRefresh.refreshed).toEqual([]);
    expect(gitIn(slot.path, "rev-parse", "HEAD")).toBe(initialHead);

    let evictChecks = 0;
    const lateEvict = await evictWarmPool(pool, at(1), {
      all: true,
      occupied: () => ++evictChecks >= 2,
    });
    expect(lateEvict.removed).toEqual([]);
    expect(existsSync(slot.path)).toBe(true);

    let claimChecks = 0;
    const latePool = new WorktreePool(store, { root: poolRoot, warmOccupied: () => ++claimChecks >= 2 });
    const lateLease = await latePool.lease({ repo, branch: "toolroll/late-occ", base: "main", runner: "builder-1", now: at(1) });
    expect(lateLease.ok).toBe(true);
    if (!lateLease.ok) return;
    expect(lateLease.warmClaimed).toBeUndefined();
    expect(existsSync(slot.path)).toBe(true);
    expect(gitIn(slot.path, "rev-parse", "HEAD")).toBe(initialHead);
    await latePool.release(lateLease.worktree.path, at(1));

    // Also test exact-HEAD late arrival (between initial reserve check and `git worktree move`).
    let exactChecks = 0;
    const lateExactPool = new WorktreePool(store, { root: poolRoot, warmOccupied: () => ++exactChecks >= 2 });
    const lateExactLease = await lateExactPool.lease({ repo, branch: "toolroll/late-exact", base: initialHead, runner: "builder-1", now: at(1) });
    expect(lateExactLease.ok).toBe(true);
    if (!lateExactLease.ok) return;
    expect(lateExactLease.warmClaimed).toBeUndefined();
    expect(existsSync(slot.path)).toBe(true);
    await lateExactPool.release(lateExactLease.worktree.path, at(1));
  });

  test("bounds count dirty slots toward per-repo maximum and never overshoot maxTotalBytes", async () => {
    // Seed targetPerRepo = 2 slots, then dirty one of them: refresh MUST NOT create a 3rd slot.
    await refreshWarmPool(store, pool, repo, () => T0, {
      targetPerRepo: 2,
      freeBytes: async () => 50 * GIB,
      occupied: () => false,
    });
    const before = listWarmSlots(poolRoot, repo);
    expect(before).toHaveLength(2);
    writeFileSync(join(before[0]!.path, "dirty.txt"), "keep\n");

    const afterDirty = await refreshWarmPool(store, pool, repo, () => at(1), {
      targetPerRepo: 2,
      freeBytes: async () => 50 * GIB,
      occupied: () => false,
    });
    expect(afterDirty.created).toEqual([]);
    expect(listWarmSlots(poolRoot, repo)).toHaveLength(2);
    expect(existsSync(join(before[0]!.path, "dirty.txt"))).toBe(true);

    // Clear slots, then enforce a tiny maxTotalBytes budget smaller than one checkout: MUST NOT overshoot!
    rmSync(join(before[0]!.path, "dirty.txt"));
    await evictWarmPool(pool, at(1), { all: true, occupied: () => false });
    expect(listWarmSlots(poolRoot, repo)).toHaveLength(0);

    const tinyBudget = await refreshWarmPool(store, pool, repo, () => at(1), {
      targetPerRepo: 2,
      maxTotalBytes: 1,
      freeBytes: async () => 50 * GIB,
      occupied: () => false,
    });
    expect(tinyBudget.created).toEqual([]);
    expect(listWarmSlots(poolRoot, repo)).toHaveLength(0);

    // Budget fitting 1 slot but not 2: creates exactly 1 slot and does not overshoot for the 2nd.
    const oneSlot = await refreshWarmPool(store, pool, repo, () => at(1), {
      targetPerRepo: 1,
      freeBytes: async () => 50 * GIB,
      occupied: () => false,
    });
    expect(oneSlot.created).toHaveLength(1);
    const { diskBytesAsync } = await import("./storage.js");
    const singleBytes = (await diskBytesAsync([oneSlot.created[0]!])).get(oneSlot.created[0]!) ?? 0;
    expect(singleBytes).toBeGreaterThan(0);

    const cappedAtOne = await refreshWarmPool(store, pool, repo, () => at(1), {
      targetPerRepo: 2,
      maxTotalBytes: Math.floor(singleBytes * 1.5),
      freeBytes: async () => 50 * GIB,
      occupied: () => false,
    });
    expect(cappedAtOne.created).toEqual([]);
    expect(listWarmSlots(poolRoot, repo)).toHaveLength(1);
  });

  test("an over-budget new slot that is in use or changed is never force-deleted: it is kept and counted for eviction", async () => {
    await evictWarmPool(pool, at(2), { all: true, occupied: () => false });
    expect(listWarmSlots(poolRoot, repo)).toHaveLength(0);
    // A process is working inside the freshly created slot when the byte budget says it must roll back.
    const inUse = await refreshWarmPool(store, pool, repo, () => at(2), {
      targetPerRepo: 2,
      maxTotalBytes: 1,
      freeBytes: async () => 50 * GIB,
      occupied: () => true,
    });
    expect(inUse.created).toHaveLength(1);
    expect(existsSync(inUse.created[0]!)).toBe(true);
    expect(listWarmSlots(poolRoot, repo)).toHaveLength(1);
    // A file appears in the slot while its size is measured: Git refuses removal, and nothing forces it.
    await evictWarmPool(pool, at(3), { all: true, occupied: () => false });
    let wrote = false;
    const changed = await refreshWarmPool(store, pool, repo, () => at(3), {
      targetPerRepo: 1,
      maxTotalBytes: 1,
      freeBytes: async () => 50 * GIB,
      occupied: path => {
        if (!wrote && path.includes("warm-")) { writeFileSync(join(path, "unsaved.txt"), "work\n"); wrote = true; }
        return false;
      },
    });
    expect(changed.created).toHaveLength(1);
    expect(existsSync(join(changed.created[0]!, "unsaved.txt"))).toBe(true);
  });
});
