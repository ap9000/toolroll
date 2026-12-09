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
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkoutPlan, cleanCheckouts, cleanFinishedOnce } from "./checkout-cleanup.js";
import { run as exec } from "./exec.js";
import { isPlanBranch } from "./names.js";
import { runOperate } from "./operate.js";
import { COMPLETION_ACTION } from "./result-completion.js";
import { register } from "./runner.js";
import { addApprover, approve, propose } from "./scope.js";
import { StorageSizes, storageSizesFile } from "./storage.js";
import { openStore, setCheckoutIdle, type Store } from "./store.js";
import { WorktreePool } from "./worktree.js";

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
    const route = { ...ROUTE, phase: role === "planner" ? ("plan" as const) : ("build" as const) };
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

    // Running `toolroll storage --json` with warm cache answers quickly (< 5 s) with measured bytes.
    store.close();
    const started = Date.now();
    const outLines: string[] = [];
    let code: number;
    try {
      code = await runOperate("storage", ["--json"], line => { outLines.push(line); }, { databaseFile: db, now: at(1) });
    } finally {
      store = openStore(db);
    }
    const elapsedMs = Date.now() - started;
    expect(code, outLines.join("\n")).toBe(0);
    expect(elapsedMs).toBeLessThan(5_000);
    const report = JSON.parse(outLines.join("\n")) as { total: number; checkouts: { count: number; totalBytes: number } };
    expect(report.checkouts.count).toBe(1);
    expect(report.checkouts.totalBytes).toBeGreaterThan(0);
    expect(report.total).toBeGreaterThan(0);

    // Cold cache with tight budget (0 ms) returns promptly with scanning: true instead of stalling.
    const coldCache = new StorageSizes();
    const boundedStarted = Date.now();
    const bounded = await checkoutPlan(store, pool, at(1), { manual: true, sizes: coldCache, budgetMs: 0 });
    expect(Date.now() - boundedStarted).toBeLessThan(2_000);
    expect(bounded.scanning).toBe(true);
  });
});
