/**
 * Narrowed checkout pool cleanup & fast cached `toolroll storage`:
 * (a) recorded plan folders (`toolroll-plan/*`, `standing-orders-plan/*` once plan is drafted + scope saved)
 *     go ONLY through the sweep's strong-proof (`proveRecreatable`) + OS occupancy (`options.idle.occupied`) path;
 * (b) superseded versions' clean folders (`task_replacement` and settled `revision_of` ancestors) go ONLY through
 *     that same strong-proof + OS occupancy sweep path;
 * Both honor `checkout_cleanup = "never"` (never = never), stay untouched by worker-only passes without OS occupancy,
 * refuse dirty/rewound/worktree-local-ref/occupied folders, and never remove while the task family has a live claim,
 * queued attempt, or open run.
 * (c) `toolroll storage` uses persisted size cache + budgeted scan and answers promptly.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkoutPlan, cleanCheckouts, cleanFinishedOnce, ONCE_ACTION, SWEEP_RECLAIM_CURSOR, sweepReclaimBacklog } from "./checkout-cleanup.js";
import { acquireDeploymentLock } from "./deploy-lock.js";
import { run as exec } from "./exec.js";
import { isPlanBranch } from "./names.js";
import { runOperate } from "./operate.js";
import { COMPLETION_ACTION } from "./result-completion.js";
import { register } from "./runner.js";
import { addApprover, approve, propose } from "./scope.js";
import { StorageSizes, storageSizesFile } from "./storage.js";
import { saveSweep, SWEEP_CURSOR, type SweepRecord } from "./storage-sweep.js";
import { idleStorageSweep, sweepSchedule } from "./storage-sweep-schedule.js";
import { openStore, setCheckoutIdle, type Store } from "./store.js";
import { holdHandoff } from "./warm-slot.js";
import { WorktreePool, worktreePath } from "./worktree.js";

const DAY = 86_400_000;
const T0 = new Date("2026-11-01T12:00:00.000Z");
const at = (days: number) => new Date(T0.getTime() + days * DAY);
const ROUTE = { routeDigest: "legacy", phase: "build", provider: "claude", model: null, chosen: "legacy" } as const;

describe("narrowed checkout sweep cleanup and fast storage", () => {
  let dir: string, db: string, repo: string, poolRoot: string, store: Store, pool: WorktreePool;
  let approverToken: string;

  const git = (args: string[], cwd = repo) => exec("git", args, { cwd });
  const branchExists = async (branch: string) => (await git(["branch", "--list", branch])).stdout.includes(branch);
  const sweep = (when: Date, occupied: (path: string) => boolean = () => false) =>
    cleanCheckouts(store, pool, () => when, { manual: false, actor: "worker", idle: { occupied } });

  beforeEach(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "so-pool-clean-")));
    db = join(dir, "orders.db");
    repo = join(dir, "repo");
    poolRoot = join(dir, "worktrees");
    mkdirSync(repo, { recursive: true });
    store = openStore(db);
    const alex = addApprover(store, "alex", T0);
    if (!alex.ok) throw new Error("approver");
    approverToken = alex.token;
    store.setPhaseConfig("installation", "plan", "claude", "claude-opus-4-6", "alex", T0);
    store.setPhaseConfig("installation", "build", "claude", "claude-sonnet-4-6", "alex", T0);
    store.setPhaseConfig("installation", "review", "claude", "claude-opus-4-6", "alex", T0);
    register(store, { name: "builder-1", host: "test", now: T0 });
    await git(["init", "-q", "-b", "main"]);
    await git(["config", "user.email", "test@example.com"]);
    await git(["config", "user.name", "Test"]);
    writeFileSync(join(repo, "README.md"), "hello\n");
    await git(["add", "."]);
    await git(["commit", "-qm", "first"]);
    pool = new WorktreePool(store, { root: poolRoot });
  });

  afterEach(() => {
    try { store.close(); } catch { /* closed */ }
    rmSync(dir, { recursive: true, force: true });
  });

  async function makeCheckout(
    id: string,
    options: {
      branch?: string;
      state?: "queued" | "done" | "running" | "cancelled";
      open?: boolean;
      dirty?: boolean;
      when?: Date;
      role?: "builder" | "planner";
      revisionOf?: string;
      planRecorded?: boolean;
      planRequested?: boolean;
    } = {},
  ): Promise<{ path: string; branch: string; ref: number; run: number; head: string }> {
    const when = options.when ?? T0;
    const branch = options.branch ?? `toolroll/${id}`;
    if (store.lookupRef(id) === null) {
      store.createTask({ id, title: id }, when);
      store.placeTask(store.refFor("built-in", id).id, repo);
    }
    const ref = store.refFor("built-in", id).id;
    if (options.revisionOf !== undefined) store.handle.prepare("UPDATE task_ref SET revision_of = ? WHERE id = ?").run(options.revisionOf, ref);
    const leased = await pool.lease({ repo, branch, base: "main", reuseBranch: true, runner: "builder-1", taskRef: ref, now: when });
    if (!leased.ok) throw new Error(leased.message);
    const path = leased.worktree.path;
    const fileName = `${id.replace(/[^a-z0-9]/gi, "_")}.txt`;
    writeFileSync(join(path, fileName), `${id}\n`);
    await git(["add", fileName], path);
    await git(["commit", "-qm", id], path);
    const head = (await git(["rev-parse", "HEAD"], path)).stdout.trim();
    const role = options.role ?? "builder";
    const authority = store.routeAuthorityFor(ref, role);
    const route = authority?.ok ? authority.stamp : { ...ROUTE, phase: role === "planner" ? ("plan" as const) : ("build" as const) };
    const run = store.startRun({ taskRef: ref, leaseId: `l-${id}-${branch}`, runner: "builder-1", role, branch, worktree: path, route, now: when });
    store.recordOutcomeFacts(run, { headRevision: head });
    if (options.open) {
      if (options.dirty) writeFileSync(join(path, "uncommitted.txt"), "keep me\n");
      store.setTaskState(id, "running", when);
      return { path, branch, ref, run, head };
    }
    store.finishRun(run, { outcome: role === "planner" ? "no-change" : "built", now: when });
    expect((await pool.release(path, when)).ok).toBe(true);
    if (options.dirty) writeFileSync(join(path, "uncommitted.txt"), "keep me\n");
    if (options.planRecorded) {
      propose(store, { taskId: id, goal: `Plan for ${id}`, now: when });
      store.handle.prepare("UPDATE task_ref SET plan = 'drafted' WHERE id = ?").run(ref);
    } else if (options.planRequested) {
      store.handle.prepare("UPDATE task_ref SET plan = 'requested' WHERE id = ?").run(ref);
    }
    if (options.state === "done" || options.state === "cancelled") store.setTaskState(id, options.state, when);
    return { path, branch, ref, run, head };
  }

  test.each(["finished", "7d"] as const)("%s: (a) recorded plan folders go only via sweep strong-proof + occupancy, honor never, and stop on active family or unrecorded state", async cleanup => {
    expect(isPlanBranch("toolroll-plan/abc")).toBe(true);
    expect(isPlanBranch("standing-orders-plan/abc")).toBe(true);
    expect(isPlanBranch("toolroll/abc")).toBe(false);

    // Disable 14d idle cleanup so only the plan-recorded sweep rule can act here.
    setCheckoutIdle(store, "never", "alex", T0);

    const recorded = await makeCheckout("plan-ok", { branch: "toolroll-plan/plan-ok", role: "planner", planRecorded: true, state: "cancelled" });
    const legacy = await makeCheckout("plan-legacy", { branch: "standing-orders-plan/plan-legacy", role: "planner", planRecorded: true, state: "cancelled" });
    const unrecorded = await makeCheckout("plan-unrecorded", { branch: "toolroll-plan/plan-unrecorded", role: "planner" });
    const dirty = await makeCheckout("plan-dirty", { branch: "toolroll-plan/plan-dirty", role: "planner", planRecorded: true, state: "cancelled", dirty: true });
    const ownRef = await makeCheckout("plan-ownref", { branch: "toolroll-plan/plan-ownref", role: "planner", planRecorded: true, state: "cancelled" });
    await git(["update-ref", "refs/worktree/keep", "HEAD"], ownRef.path);
    const occupied = await makeCheckout("plan-occ", { branch: "toolroll-plan/plan-occ", role: "planner", planRecorded: true, state: "cancelled" });
    const claimed = await makeCheckout("plan-claimed", { branch: "toolroll-plan/plan-claimed", role: "planner", planRecorded: true, state: "cancelled" });
    store.handle.prepare("INSERT INTO claim (lease_id, task_ref, lease_generation, runner, acquired_at, expires_at, heartbeat_at) VALUES ('cl-1', ?, 1, 'builder-1', ?, ?, ?)")
      .run(claimed.ref, T0.toISOString(), at(1).toISOString(), T0.toISOString());
    const approvedQueued = await makeCheckout("plan-approved", { branch: "toolroll-plan/plan-approved", role: "planner", planRecorded: true });
    expect(approve(store, "plan-approved", "alex", T0, store.getScope("plan-approved")!.digest, approverToken).ok).toBe(true);
    const liveRun = await makeCheckout("plan-open", { branch: "toolroll-plan/plan-open", role: "planner", open: true });

    store.setCheckoutCleanup(cleanup, "alex", T0);
    // Even elapsed ordinary retention cannot bypass reclaim guards.
    expect((await cleanCheckouts(store, pool, () => at(8), { manual: false, actor: "worker", repo })).removed).toEqual([]);

    // Cleanup = "never" blocks plan folder removal even in sweep.
    store.setCheckoutCleanup("never", "alex", T0);
    expect((await sweep(at(0))).removed).toEqual([]);
    store.setCheckoutCleanup(cleanup, "alex", T0);

    // Sweep removes only clean, unoccupied, strong-proof-verified recorded plan folders with no live claim / queued attempt / open run.
    const swept = await sweep(at(8), p => p === occupied.path);
    expect(swept.removed.map(one => one.path).sort()).toEqual([recorded.path, legacy.path].sort());
    expect(existsSync(recorded.path)).toBe(false);
    expect(existsSync(legacy.path)).toBe(false);
    expect(await branchExists(recorded.branch)).toBe(true);
    expect(await branchExists(legacy.branch)).toBe(true);
    for (const kept of [unrecorded, dirty, ownRef, occupied, claimed, approvedQueued, liveRun]) {
      expect(existsSync(kept.path), kept.branch).toBe(true);
    }
  });

  test("(b) superseded versions' clean folders go via sweep strong-proof + occupancy even under 7d cleanup, never while family has live work", async () => {
    // Set 7d cleanup and disable 14d idle cleanup so only superseded sweep reclaim can remove at day 0.
    store.setCheckoutCleanup("7d", "alex", T0);
    setCheckoutIdle(store, "never", "alex", T0);

    // 1. Replaced task (task_replacement) whose successor is finished (no queued/live work) -> goes via sweep.
    const replacedReady = await makeCheckout("rep-old", { state: "cancelled" });
    const replacementDone = await makeCheckout("rep-new", { state: "done" });
    store.handle.prepare("INSERT INTO task_replacement (task_ref, successor, at) VALUES (?, ?, ?)").run(replacedReady.ref, "rep-new", T0.toISOString());

    // 2. Replaced task whose successor is still queued -> stays!
    const replacedBusy = await makeCheckout("rep-busy-old", { state: "cancelled" });
    await makeCheckout("rep-busy-new", { state: "queued" });
    store.handle.prepare("INSERT INTO task_replacement (task_ref, successor, at) VALUES (?, ?, ?)").run(replacedBusy.ref, "rep-busy-new", T0.toISOString());

    // 3. Settled revision_of ancestor -> parent goes immediately under 7d cleanup while completed child waits 7d.
    const revParent = await makeCheckout("rev-p", { state: "done" });
    const revChild = await makeCheckout("rev-c", { state: "done", revisionOf: "rev-p" });
    store.recordAction({ at: T0.toISOString(), actor: "alex", repo, taskId: "rev-p", runId: revChild.run, action: COMPLETION_ACTION, outcome: "completed", source: "request", detail: "accepted" });

    // 4. Superseded folder with a worktree-local ref (strong proof refuses) and an occupied superseded folder -> both stay!
    const revOwnRef = await makeCheckout("rep-ownref", { state: "cancelled" });
    await makeCheckout("rep-ownref-new", { state: "done" });
    store.handle.prepare("INSERT INTO task_replacement (task_ref, successor, at) VALUES (?, ?, ?)").run(revOwnRef.ref, "rep-ownref-new", T0.toISOString());
    await git(["update-ref", "refs/worktree/kept", "HEAD"], revOwnRef.path);

    const revOcc = await makeCheckout("rep-occ", { state: "cancelled" });
    await makeCheckout("rep-occ-new", { state: "done" });
    store.handle.prepare("INSERT INTO task_replacement (task_ref, successor, at) VALUES (?, ?, ?)").run(revOcc.ref, "rep-occ-new", T0.toISOString());

    // Worker-only pass (no OS occupancy callback) respects 7d wait and removes nothing at day 0.
    expect((await cleanCheckouts(store, pool, () => at(0), { manual: false, actor: "worker", repo })).removed).toEqual([]);

    // Cleanup = "never" keeps everything.
    store.setCheckoutCleanup("never", "alex", T0);
    expect((await sweep(at(0))).removed).toEqual([]);
    store.setCheckoutCleanup("7d", "alex", T0);

    // Sweep reclaims only the two clean, unoccupied, strong-proof-verified superseded folders.
    const swept = await sweep(at(0), p => p === revOcc.path);
    expect(swept.removed.map(one => one.path).sort()).toEqual([replacedReady.path, revParent.path].sort());
    expect(existsSync(replacedReady.path)).toBe(false);
    expect(existsSync(revParent.path)).toBe(false);
    expect(await branchExists(replacedReady.branch)).toBe(true);
    expect(await branchExists(revParent.branch)).toBe(true);
    for (const kept of [replacementDone, replacedBusy, revChild, revOwnRef, revOcc]) {
      expect(existsSync(kept.path), kept.branch).toBe(true);
    }
  });

  test.each(["finished", "7d"] as const)("%s: elapsed superseded cleanup still requires strong proof, occupancy and an idle family", async cleanup => {
    store.setCheckoutCleanup(cleanup, "alex", T0);
    setCheckoutIdle(store, "never", "alex", T0);
    const old: Awaited<ReturnType<typeof makeCheckout>>[] = [];
    for (const id of ["clean", "own-ref", "occupied", "queued", "open", "claimed"]) {
      const one = await makeCheckout(`old-${id}`, { state: "cancelled" });
      await makeCheckout(`new-${id}`, { state: id === "queued" ? "queued" : "done", open: id === "open" });
      store.handle.prepare("INSERT INTO task_replacement (task_ref, successor, at) VALUES (?, ?, ?)").run(one.ref, `new-${id}`, T0.toISOString());
      if (id === "own-ref") await git(["update-ref", "refs/worktree/kept", "HEAD"], one.path);
      if (id === "claimed") store.handle.prepare("INSERT INTO claim (lease_id, task_ref, lease_generation, runner, acquired_at, expires_at, heartbeat_at) VALUES ('family-claim', ?, 1, 'builder-1', ?, ?, ?)")
        .run(store.lookupRef(`new-${id}`)!.id, T0.toISOString(), at(9).toISOString(), T0.toISOString());
      old.push(one);
    }
    expect((await cleanCheckouts(store, pool, () => at(8), { manual: false, actor: "worker" })).removed).toEqual([]);
    expect((await cleanCheckouts(store, pool, () => at(8), { manual: true, actor: "alex", idle: { occupied: () => true } })).removed).toEqual([]);
    const swept = await cleanFinishedOnce(store, pool, () => at(8), { actor: "worker", occupied: path => path === old[2]!.path });
    expect(swept.removed.map(one => one.path)).toEqual([old[0]!.path]);
    for (const one of old.slice(1)) expect(existsSync(one.path), one.branch).toBe(true);
    expect((await sweep(at(8), path => path === old[2]!.path)).removed).toEqual([]);
  });

  test("storage counts a quarantined checkout even without a lease record", async () => {
    const branch = "toolroll/interrupted";
    const path = worktreePath(poolRoot, repo, branch);
    mkdirSync(path, { recursive: true });
    holdHandoff(poolRoot, path, join(poolRoot, ".warm", "repo", "warm-0-12345678"), repo, branch);
    const lines: string[] = [];
    store.close();
    try {
      expect(await runOperate("storage", ["--json"], line => { lines.push(line); }, { databaseFile: db, tempRoots: [] })).toBe(0);
    } finally {
      store = openStore(db);
    }
    const report = JSON.parse(lines.join("\n"));
    expect(report.checkouts).toMatchObject({ count: 1, cleanCount: 0, quarantined: [{ path, reason: expect.any(String) }] });
    expect(report.lines.find((one: { what: string }) => one.what === "Build checkouts")?.count).toBe(1);
  });

  test("(c) StorageSizes persists across runs and toolroll storage uses cached sizes and answers well under 5 s", async () => {
    const item = await makeCheckout("cached-one", { state: "done", when: T0 });
    const cacheFile = storageSizesFile(db);

    // Populate persisted cache via `toolroll storage scan`.
    store.close();
    const scanLines: string[] = [];
    let scanCode: number;
    try {
      scanCode = await runOperate("storage", ["scan", "--json"], line => { scanLines.push(line); }, { databaseFile: db, now: at(1) });
    } finally {
      store = openStore(db);
    }
    expect(scanCode, scanLines.join("\n")).toBe(0);
    expect(existsSync(cacheFile)).toBe(true);

    const reloaded = new StorageSizes();
    expect(reloaded.loadFrom(cacheFile)).toBeGreaterThan(0);
    expect(reloaded.sizeOf(item.path)).toBeGreaterThan(0);

    // Running `toolroll storage --json` with warm cache measures nothing again.
    store.close();
    let gitCalls = 0;
    const outLines: string[] = [];
    let code: number;
    try {
      code = await runOperate("storage", ["--json"], line => { outLines.push(line); }, { databaseFile: db, now: at(1), gitRunner: (file, args, options) => { gitCalls++; return exec(file, args, options); } });
    } finally {
      store = openStore(db);
    }
    expect(code, outLines.join("\n")).toBe(0);
    expect(gitCalls).toBe(0);
    const report = JSON.parse(outLines.join("\n")) as { total: number; checkouts: { count: number; totalBytes: number } };
    expect(report.checkouts.count).toBe(1);
    expect(report.checkouts.totalBytes).toBeGreaterThan(0);
    expect(report.total).toBeGreaterThan(0);

    // Cold cache with tight budget (0 ms) returns promptly with scanning: true instead of stalling.
    const coldCache = new StorageSizes();
    const bounded = await checkoutPlan(store, pool, at(1), { manual: true, sizes: coldCache, budgetMs: 0 });
    expect(bounded.scanning).toBe(true);
  });

  test("(d) realistic family (plan run + build run waiting for review + cancelled ancestor with stale plan=requested): report shows it, sweep schedules and reclaims plan folder", async () => {
    setCheckoutIdle(store, "never", "alex", T0);
    store.setCheckoutCleanup("finished", "alex", T0);
    // Mark one-time finished cleanup done and record a recent automatic sweep (1 hour ago), as on a live install.
    const prevSweepAt = new Date(T0.getTime() + 60 * 60_000);
    store.recordAction({ at: T0.toISOString(), actor: "worker", repo: null, taskId: null, runId: null, action: ONCE_ACTION, outcome: "nothing due", source: "policy", detail: "done" });
    const prevRecord: SweepRecord = { at: prevSweepAt.toISOString(), source: "automatic", actor: "worker", parts: [{ kind: "checkouts", count: 0, bytes: 0, failed: 0, items: [] }] };
    saveSweep(store, prevRecord);
    store.setServiceCursor(SWEEP_CURSOR, prevSweepAt.getTime(), prevSweepAt);

    // 1. Realistic family: cancelled earlier task with stale plan='requested' replaced by feat-1,
    //    which ran a planner on toolroll-plan/feat-1, approved its scope, and built on toolroll/feat-1 (waiting for review).
    const abandonedAncestor = await makeCheckout("feat-old", { branch: "toolroll-plan/feat-old", role: "planner", planRequested: true, state: "cancelled", when: T0 });
    const planRun = await makeCheckout("feat-1", { branch: "toolroll-plan/feat-1", role: "planner", planRecorded: true, when: T0 });
    expect(approve(store, "feat-1", "alex", T0, store.getScope("feat-1")!.digest, approverToken).ok).toBe(true);
    const buildRun = await makeCheckout("feat-1", { branch: "toolroll/feat-1", role: "builder", state: "done", when: T0 });
    store.handle.prepare("INSERT INTO task_replacement (task_ref, successor, at) VALUES (?, ?, ?)").run(abandonedAncestor.ref, "feat-1", T0.toISOString());

    // 2. Also a dirty plan folder in another realistic waiting-for-review family -> must stay!
    const dirtyPlan = await makeCheckout("feat-dirty", { branch: "toolroll-plan/feat-dirty", role: "planner", planRecorded: true, dirty: true, when: T0 });
    expect(approve(store, "feat-dirty", "alex", T0, store.getScope("feat-dirty")!.digest, approverToken).ok).toBe(true);
    const dirtyBuild = await makeCheckout("feat-dirty", { branch: "toolroll/feat-dirty", role: "builder", state: "done", when: T0 });

    const checkAt = new Date(prevSweepAt.getTime() + 60 * 60_000);
    // Backlog detector finds both clean plan folders (and sees dirtyPlan as a candidate until inspected).
    expect(sweepReclaimBacklog(store, checkAt).count).toBeGreaterThanOrEqual(2);

    // `toolroll storage` reports cleanable plan folders (NOT "nothing to clean up") and keeps builds waiting for review.
    store.close();
    const outLines: string[] = [];
    const textLines: string[] = [];
    try {
      expect(await runOperate("storage", ["scan", "--json"], () => {}, { databaseFile: db, now: checkAt })).toBe(0);
      expect(await runOperate("storage", ["--json"], line => { outLines.push(line); }, { databaseFile: db, now: checkAt })).toBe(0);
      expect(await runOperate("storage", [], line => { textLines.push(line); }, { databaseFile: db, now: checkAt })).toBe(0);
    } finally {
      store = openStore(db);
      pool = new WorktreePool(store, { root: poolRoot });
    }
    const report = JSON.parse(outLines.join("\n")) as { scanning: boolean; checkouts: { cleanCount: number; waitingReview: number; withChanges: number } };
    expect(report.scanning).toBe(false);
    expect(report.checkouts.cleanCount).toBe(2);
    expect(report.checkouts.waitingReview).toBe(2);
    expect(report.checkouts.withChanges).toBe(1);
    expect(textLines.join("\n")).not.toContain("nothing to clean up");

    // Automatic sweep schedule treats the upgrade reclaim backlog as due now instead of waiting 24 h.
    const prevEnv = process.env["TOOLROLL_STORAGE_SWEEP"];
    delete process.env["TOOLROLL_STORAGE_SWEEP"];
    try {
      store.acquireWatchLease("builder-1", repo, "toolroll-service:watch-1", 10 * 60_000, checkAt);
      expect(sweepSchedule(store, checkAt).state).toBe("due");
      const launched: string[] = [];
      idleStorageSweep(store, { databaseFile: db, pool, tempRoots: [], owner: {} }, () => checkAt, {
        running: false,
        stop() {},
        start(req, complete) {
          launched.push(req.at);
          complete({ ok: true, record: { at: req.at, source: "automatic", actor: req.actor, parts: [{ kind: "checkouts", count: 2, bytes: 0, failed: 0, items: [] }] } });
          return true;
        },
      });
      expect(launched).toEqual([checkAt.toISOString()]);
      expect(store.serviceCursor(SWEEP_RECLAIM_CURSOR)).toBe(checkAt.getTime());
      // After draining (only dirtyPlan stays with changedAt <= reclaim cursor), schedule settles back to recent (no spin).
      const swept = await sweep(checkAt);
      expect(swept.removed.map(one => one.path).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual(
        [abandonedAncestor.path, planRun.path].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
      );
      expect(existsSync(planRun.path)).toBe(false);
      expect(existsSync(abandonedAncestor.path)).toBe(false);
      expect(existsSync(buildRun.path)).toBe(true);
      expect(existsSync(dirtyPlan.path)).toBe(true);
      expect(existsSync(dirtyBuild.path)).toBe(true);
      expect(await branchExists(planRun.branch)).toBe(true);
      expect(await branchExists(abandonedAncestor.branch)).toBe(true);
      const laterAt = new Date(checkAt.getTime() + 2 * 60 * 60_000);
      store.acquireWatchLease("builder-1", repo, "toolroll-service:watch-1", 10 * 60_000, laterAt);
      expect(sweepSchedule(store, laterAt).state).toBe("recent");
    } finally {
      if (prevEnv === undefined) delete process.env["TOOLROLL_STORAGE_SWEEP"];
      else process.env["TOOLROLL_STORAGE_SWEEP"] = prevEnv;
    }
  });

  test("(e) toolroll storage uses persisted inspection cache with zero git calls on second run, skips inline work while scan is locked, and never exceeds budget on slow git", async () => {
    setCheckoutIdle(store, "never", "alex", T0);
    store.setCheckoutCleanup("finished", "alex", T0);
    const planItem = await makeCheckout("fast-plan", { branch: "toolroll-plan/fast-plan", role: "planner", planRecorded: true, state: "done", when: T0 });
    const cacheFile = storageSizesFile(db);

    // 1. Warm cache via `toolroll storage scan` (populates both sizes and checkout inspections).
    store.close();
    const scanOut: string[] = [];
    try {
      expect(await runOperate("storage", ["scan", "--json"], line => { scanOut.push(line); }, { databaseFile: db, now: at(1) })).toBe(0);
    } finally {
      store = openStore(db);
    }
    const scanJson = JSON.parse(scanOut.join("\n")) as { measured: number; inspected: number };
    expect(scanJson.measured).toBeGreaterThan(0);
    expect(scanJson.inspected).toBe(1);

    // 2. Second `toolroll storage` run uses cached sizes + cached inspection with ZERO git invocations.
    let gitCalls = 0;
    const countingGit = async (file: string, args: readonly string[], opts?: Parameters<typeof exec>[2]) => {
      gitCalls++;
      return exec(file, args, opts);
    };
    store.close();
    const out2: string[] = [];
    try {
      expect(await runOperate("storage", ["--json"], line => { out2.push(line); }, { databaseFile: db, now: at(1), gitRunner: countingGit })).toBe(0);
    } finally {
      store = openStore(db);
    }
    expect(gitCalls).toBe(0);
    const report2 = JSON.parse(out2.join("\n")) as { scanning?: boolean; checkouts: { cleanCount: number; totalBytes: number } };
    expect(report2.scanning).toBe(false);
    expect(report2.checkouts.cleanCount).toBe(1);
    expect(report2.checkouts.totalBytes).toBeGreaterThan(0);

    // 3. When a background scan holds the scan lock, `toolroll storage` stays cache-only (zero git calls) and returns immediately.
    const lock = acquireDeploymentLock(join(dir, "storage-scan.lock.sqlite"), 0);
    try {
      // Remove persisted cache so any inline fallback would otherwise spawn git/du.
      rmSync(cacheFile, { force: true });
      store.close();
      const outLocked: string[] = [];
      try {
        expect(await runOperate("storage", ["--json"], line => { outLocked.push(line); }, { databaseFile: db, now: at(1), gitRunner: countingGit })).toBe(0);
      } finally {
        store = openStore(db);
        pool = new WorktreePool(store, { root: poolRoot });
      }
      expect(gitCalls).toBe(0);
      expect((JSON.parse(outLocked.join("\n")) as { scanning?: boolean }).scanning).toBe(true);
    } finally {
      lock.release();
    }

    // Expiry before inspection and a timeout inside Git each have to defer the checkout.
    const warm = new StorageSizes(), tick = at(1).getTime();
    warm.record(planItem.path, report2.checkouts.totalBytes);
    const clock = vi.spyOn(Date, "now").mockReturnValueOnce(tick).mockReturnValue(tick + 1);
    try {
      const expired = await checkoutPlan(store, new WorktreePool(store, { root: poolRoot, runner: countingGit }), at(1),
        { manual: true, sizes: warm, budgetMs: 1 });
      expect(expired.scanning).toBe(true);
      expect(gitCalls).toBe(0);

      warm.saveTo(cacheFile);
      const limits: (number | undefined)[] = [], lines: string[] = [];
      store.close();
      try {
        expect(await runOperate("storage", ["--json"], line => { lines.push(line); }, {
          databaseFile: db, now: at(1), gitRunner: async (_file, _args, options) => {
            limits.push(options?.timeoutMs);
            return { code: 1, timedOut: true, stdout: "", stderr: "", notFound: false };
          },
        })).toBe(0);
      } finally { store = openStore(db); }
      expect(limits).toEqual([2_000]);
      expect(JSON.parse(lines.join("\n"))).toMatchObject({ scanning: true, checkouts: { cleanCount: 0 } });
    } finally { clock.mockRestore(); }
    expect(existsSync(planItem.path)).toBe(true);
  });

  test.each(["occupancy", "family"] as const)("reclaim keeps all files when %s changes during removal preflight", async change => {
    setCheckoutIdle(store, "never", "alex", T0);
    store.setCheckoutCleanup("finished", "alex", T0);
    const item = await makeCheckout("preflight-plan", {
      branch: "toolroll-plan/preflight-plan", role: "planner", planRecorded: true, state: "cancelled",
    });
    store.createTask({ id: "preflight-rev", title: "Sibling revision" }, T0);
    const sibling = store.refFor("built-in", "preflight-rev").id;
    store.placeTask(sibling, repo);
    store.handle.prepare("UPDATE task_ref SET revision_of = ? WHERE id = ?").run("preflight-plan", sibling);
    store.setTaskState("preflight-rev", "done", T0);
    const protocolFile = join(item.path, "STANDING-ORDERS-DONE-preflight.json");
    writeFileSync(protocolFile, "{}\n");
    let proven = false, removing = false, flipped = false, occupied = false;
    const runner: import("./worktree.js").Runner = async (file, args, opts) => {
      const result = await exec(file, args, opts);
      if (proven && opts?.cwd === repo && args.includes("config")) removing = true;
      if (removing && !flipped && args.includes("ls-files")) {
        flipped = true;
        if (change === "occupancy") occupied = true;
        else store.setTaskState("preflight-rev", "queued", at(1));
      }
      return result;
    };
    const racePool = new WorktreePool(store, { root: poolRoot, runner });
    const prove = racePool.proveRecreatable.bind(racePool);
    racePool.proveRecreatable = async (row, heads) => {
      const result = await prove(row, heads);
      proven = true;
      return result;
    };
    const result = await cleanCheckouts(store, racePool, () => at(1), {
      manual: false, actor: "worker", only: new Set([item.path]),
      idle: { occupied: () => occupied },
    });
    expect(flipped).toBe(true);
    expect(result.removed).toEqual([]);
    expect(existsSync(item.path)).toBe(true);
    expect(existsSync(protocolFile)).toBe(true);
    expect(store.getWorktree(item.path)).not.toBeNull();
  });

  test("(f) reclaim re-checks family state and OS occupancy under the same reservation AFTER awaited proofs and git inspections, immediately before removal", async () => {
    setCheckoutIdle(store, "never", "alex", T0);
    store.setCheckoutCleanup("finished", "alex", T0);

    // Case 1: A sibling task in the same family opens a run DURING awaited `proveRecreatable`.
    const planA = await makeCheckout("race-plan-a", { branch: "toolroll-plan/race-plan-a", role: "planner", planRecorded: true, state: "cancelled", when: T0 });
    store.createTask({ id: "race-plan-a-rev", title: "sibling revision" }, T0);
    const sibRefA = store.refFor("built-in", "race-plan-a-rev").id;
    store.placeTask(sibRefA, repo);
    store.handle.prepare("UPDATE task_ref SET revision_of = ? WHERE id = ?").run("race-plan-a", sibRefA);
    store.setTaskState("race-plan-a-rev", "done", T0);

    const origProve = pool.proveRecreatable.bind(pool);
    let openedDuringProof = false;
    pool.proveRecreatable = async (row, heads) => {
      const result = await origProve(row, heads);
      if (row.path === planA.path && !openedDuringProof) {
        openedDuringProof = true;
        // Simulate a sibling opening a run while proveRecreatable awaited git.
        store.startRun({ taskRef: sibRefA, leaseId: "l-race-sib-a", runner: "builder-1", role: "builder", branch: "toolroll/race-plan-a-rev", worktree: join(poolRoot, "race-sib-a"), route: ROUTE, now: at(1) });
      }
      return result;
    };
    try {
      const resA = await cleanCheckouts(store, pool, () => at(1), { manual: false, actor: "worker", only: new Set([planA.path]), idle: { occupied: () => false } });
      expect(openedDuringProof).toBe(true);
      expect(resA.removed).toEqual([]);
      expect(existsSync(planA.path)).toBe(true);
    } finally {
      pool.proveRecreatable = origProve;
    }

    // Case 2: An external process enters the checkout (OS occupancy flips true) AFTER `proveRecreatable`,
    // during `removeCleanCopy`'s awaited `git status --porcelain`, immediately before `git worktree remove`.
    let proveFinished = false;
    let occupiedNow = false;
    let flippedDuringRemove = false;
    const racePool = new WorktreePool(store, {
      root: poolRoot,
      runner: async (file, args, opts) => {
        const res = await exec(file, args, opts);
        if (proveFinished && !flippedDuringRemove && args.includes("status") && args.includes("--porcelain")) {
          flippedDuringRemove = true;
          occupiedNow = true;
        }
        return res;
      },
    });
    const planB = await makeCheckout("race-plan-b", { branch: "toolroll-plan/race-plan-b", role: "planner", planRecorded: true, state: "cancelled", when: T0 });
    const origProveB = racePool.proveRecreatable.bind(racePool);
    racePool.proveRecreatable = async (row, heads) => {
      const result = await origProveB(row, heads);
      if (row.path === planB.path) proveFinished = true;
      return result;
    };
    const resB = await cleanCheckouts(store, racePool, () => at(1), {
      manual: false,
      actor: "worker",
      only: new Set([planB.path]),
      idle: { occupied: () => occupiedNow },
    });
    expect(proveFinished).toBe(true);
    expect(flippedDuringRemove).toBe(true);
    expect(resB.removed).toEqual([]);
    expect(existsSync(planB.path)).toBe(true);

    // Case 3: A sibling becomes queued / takes a live claim AFTER `proveRecreatable`, during `removeCleanCopy`'s `git status`.
    let proveFinishedC = false;
    let claimedDuringRemove = false;
    const planC = await makeCheckout("race-plan-c", { branch: "toolroll-plan/race-plan-c", role: "planner", planRecorded: true, state: "cancelled", when: T0 });
    store.createTask({ id: "race-plan-c-rev", title: "sibling claim" }, T0);
    const sibRefC = store.refFor("built-in", "race-plan-c-rev").id;
    store.placeTask(sibRefC, repo);
    store.handle.prepare("UPDATE task_ref SET revision_of = ? WHERE id = ?").run("race-plan-c", sibRefC);
    store.setTaskState("race-plan-c-rev", "done", T0);

    const racePoolC = new WorktreePool(store, {
      root: poolRoot,
      runner: async (file, args, opts) => {
        const res = await exec(file, args, opts);
        if (proveFinishedC && !claimedDuringRemove && args.includes("status") && args.includes("--porcelain")) {
          claimedDuringRemove = true;
          store.handle.prepare("INSERT INTO claim (lease_id, task_ref, lease_generation, runner, acquired_at, expires_at, heartbeat_at) VALUES (?, ?, 1, 'builder-1', ?, ?, ?)")
            .run("lease-race-c", sibRefC, at(1).toISOString(), at(2).toISOString(), at(1).toISOString());
        }
        return res;
      },
    });
    const origProveC = racePoolC.proveRecreatable.bind(racePoolC);
    racePoolC.proveRecreatable = async (row, heads) => {
      const result = await origProveC(row, heads);
      if (row.path === planC.path) proveFinishedC = true;
      return result;
    };
    const resC = await cleanCheckouts(store, racePoolC, () => at(1), {
      manual: false,
      actor: "worker",
      only: new Set([planC.path]),
      idle: { occupied: () => false },
    });
    expect(proveFinishedC).toBe(true);
    expect(claimedDuringRemove).toBe(true);
    expect(resC.removed).toEqual([]);
    expect(existsSync(planC.path)).toBe(true);
  });
});
