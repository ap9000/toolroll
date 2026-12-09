/**
 * Checkout pool self-cleanup & fast `toolroll storage`:
 * (a) plan checkouts (toolroll-plan/*, standing-orders-plan/*) removed when clean, branch kept;
 * (b) replaced (task_replacement) and revised (revision_of) superseded versions' clean folders go, branch kept;
 * (c) results waiting for review > 7 days drop their clean folder (branch kept) and recreate on demand via `task attach` / `ensureCheckout`;
 * (d) `toolroll storage` uses persisted size cache + budgeted scan and finishes well under 5 s.
 * Dirty and in-use folders are never removed under any rule.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkoutPlan, cleanCheckouts } from "./checkout-cleanup.js";
import { run as exec } from "./exec.js";
import { isPlanBranch } from "./names.js";
import { runOperate } from "./operate.js";
import { register } from "./runner.js";
import { StorageSizes, storageSizesFile } from "./storage.js";
import { openStore, type Store } from "./store.js";
import { WorktreePool } from "./worktree.js";

const DAY = 86_400_000;
const T0 = new Date("2026-11-01T12:00:00.000Z");
const at = (days: number) => new Date(T0.getTime() + days * DAY);
const ROUTE = { routeDigest: "legacy", phase: "build", provider: "claude", model: null, chosen: "legacy" } as const;

describe("checkout pool self-cleanup and fast storage", () => {
  let dir: string, db: string, repo: string, poolRoot: string, store: Store, pool: WorktreePool;

  const git = (args: string[], cwd = repo) => exec("git", args, { cwd });
  const branchExists = async (branch: string) => (await git(["branch", "--list", branch])).stdout.includes(branch);

  beforeEach(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "so-pool-clean-")));
    db = join(dir, "orders.db");
    repo = join(dir, "repo");
    poolRoot = join(dir, "worktrees");
    mkdirSync(repo, { recursive: true });
    store = openStore(db);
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
    options: { branch?: string; state?: "queued" | "done" | "running"; open?: boolean; dirty?: boolean; when?: Date; role?: "builder" | "planner"; revisionOf?: string } = {},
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
    if (options.state === "done") store.setTaskState(id, "done", when);
    return { path, branch, ref, run, head };
  }

  test("(a) plan checkouts are immediately removable when clean (branch kept), never when dirty or in use", async () => {
    expect(isPlanBranch("toolroll-plan/abc")).toBe(true);
    expect(isPlanBranch("standing-orders-plan/abc")).toBe(true);
    expect(isPlanBranch("toolroll/abc")).toBe(false);

    const cleanPlan = await makeCheckout("plan-clean", { branch: "toolroll-plan/plan-clean", role: "planner", state: "queued" });
    const legacyPlan = await makeCheckout("plan-legacy", { branch: "standing-orders-plan/plan-legacy", role: "planner", state: "done" });
    const dirtyPlan = await makeCheckout("plan-dirty", { branch: "toolroll-plan/plan-dirty", role: "planner", state: "queued", dirty: true });
    const livePlan = await makeCheckout("plan-live", { branch: "toolroll-plan/plan-live", role: "planner", open: true });

    const plan = await checkoutPlan(store, pool, at(0), { manual: true });
    expect(plan.go.map(one => one.path).sort()).toEqual([cleanPlan.path, legacyPlan.path].sort());
    expect(plan.stay.find(one => one.path === dirtyPlan.path)?.why).toBe("has changes");
    expect(plan.stay.find(one => one.path === livePlan.path)?.why).toBe("in use");

    // WorktreePool.removeClean removes clean plan folder and keeps branch, while refusing dirty/in-use.
    expect(await pool.removeClean(dirtyPlan.path)).toBe("has changes");
    expect(await pool.removeClean(livePlan.path)).toBe("in use");
    expect(await pool.removeClean(cleanPlan.path)).toBe("removed");
    expect(existsSync(cleanPlan.path)).toBe(false);
    expect(await branchExists(cleanPlan.branch)).toBe(true);

    // Automatic cleanCheckouts removes remaining clean plan checkout, leaves dirty & in-use.
    const swept = await cleanCheckouts(store, pool, () => at(0), { manual: false, actor: "worker", repo });
    expect(swept.removed.map(one => one.path)).toEqual([legacyPlan.path]);
    expect(existsSync(legacyPlan.path)).toBe(false);
    expect(existsSync(dirtyPlan.path)).toBe(true);
    expect(existsSync(livePlan.path)).toBe(true);
    expect(await branchExists(legacyPlan.branch)).toBe(true);
  });

  test("(b) replaced and revised tasks drop superseded clean folders (branch kept), keeping dirty, in-use and shared-branch folders", async () => {
    // Replaced task (task_replacement): superseded clean folder goes immediately while replacement is still queued.
    const oldTask = await makeCheckout("old-task", { state: "done" });
    const replacement = await makeCheckout("new-task", { state: "queued" });
    store.handle.prepare("INSERT INTO task_replacement (task_ref, successor, at) VALUES (?, ?, ?)").run(oldTask.ref, "new-task", T0.toISOString());

    // Replaced task with dirty folder stays.
    const dirtyReplaced = await makeCheckout("old-dirty", { state: "done", dirty: true });
    store.createTask({ id: "new-dirty", title: "new-dirty" }, T0);
    store.handle.prepare("INSERT INTO task_replacement (task_ref, successor, at) VALUES (?, ?, ?)").run(dirtyReplaced.ref, "new-dirty", T0.toISOString());

    // Revised task on its own child branch: superseded parent clean folder goes even while child is active/waiting.
    const parent = await makeCheckout("rev-parent", { state: "done" });
    const child = await makeCheckout("rev-child", { state: "queued", revisionOf: "rev-parent" });

    // Legacy revision sharing parent's exact branch keeps the shared folder while active.
    const sharedParent = await makeCheckout("shared-parent", { state: "done" });
    store.createTask({ id: "shared-child", title: "shared-child" }, T0);
    const sharedChildRef = store.refFor("built-in", "shared-child").id;
    store.placeTask(sharedChildRef, repo);
    store.handle.prepare("UPDATE task_ref SET revision_of = 'shared-parent' WHERE id = ?").run(sharedChildRef);
    store.startRun({ taskRef: sharedChildRef, leaseId: "l-shared", runner: "builder-1", branch: sharedParent.branch, worktree: sharedParent.path, route: ROUTE, now: T0 });

    const plan = await checkoutPlan(store, pool, at(0), { manual: true });
    expect(plan.go.map(one => one.path).sort()).toEqual([oldTask.path, parent.path].sort());
    expect(plan.stay.find(one => one.path === replacement.path)?.why).toBe("task not finished");
    expect(plan.stay.find(one => one.path === child.path)?.why).toBe("task not finished");
    expect(plan.stay.find(one => one.path === dirtyReplaced.path)?.why).toBe("has changes");
    expect(plan.stay.find(one => one.path === sharedParent.path)?.why).toBe("in use");

    const cleaned = await cleanCheckouts(store, pool, () => at(0), { manual: false, actor: "worker", repo });
    expect(cleaned.removed.map(one => one.path).sort()).toEqual([oldTask.path, parent.path].sort());
    expect(existsSync(oldTask.path)).toBe(false);
    expect(existsSync(parent.path)).toBe(false);
    expect(await branchExists(oldTask.branch)).toBe(true);
    expect(await branchExists(parent.branch)).toBe(true);
    expect(existsSync(dirtyReplaced.path)).toBe(true);
    expect(existsSync(sharedParent.path)).toBe(true);
  });

  test("(c) result waiting for review > 7 days drops its clean folder (branch kept) and recreates on demand on task attach", async () => {
    const waiting = await makeCheckout("wait-review", { state: "done", when: T0 });
    const dirtyWaiting = await makeCheckout("wait-dirty", { state: "done", when: T0, dirty: true });

    // At 6 days: still kept as waiting for review.
    const day6 = await checkoutPlan(store, pool, at(6), { manual: true });
    expect(day6.go).toEqual([]);
    expect(day6.stay.find(one => one.path === waiting.path)?.why).toBe("waiting for review");

    // At 8 days: clean folder drops, dirty stays, branch stays.
    const day8 = await checkoutPlan(store, pool, at(8), { manual: true });
    expect(day8.go.map(one => one.path)).toEqual([waiting.path]);
    expect(day8.stay.find(one => one.path === dirtyWaiting.path)?.why).toBe("has changes");

    const cleaned = await cleanCheckouts(store, pool, () => at(8), { manual: false, actor: "worker", repo });
    expect(cleaned.removed.map(one => one.path)).toEqual([waiting.path]);
    expect(existsSync(waiting.path)).toBe(false);
    expect(existsSync(dirtyWaiting.path)).toBe(true);
    expect(await branchExists(waiting.branch)).toBe(true);

    // Opening via `toolroll task attach` recreates the folder on demand from the kept branch!
    store.close();
    const lines: string[] = [];
    let code: number;
    try {
      code = await runOperate("task", ["attach", "wait-review", "--json"], line => { lines.push(line); }, { databaseFile: db, now: at(9) });
    } finally {
      store = openStore(db);
    }
    expect(code, lines.join("\n")).toBe(0);
    const payload = JSON.parse(lines.join("\n")) as { worktree: string; recreated?: boolean; branch: string };
    expect(payload.worktree).toBe(waiting.path);
    expect(payload.recreated).toBe(true);
    expect(existsSync(waiting.path)).toBe(true);
    expect(existsSync(join(waiting.path, "wait_review.txt"))).toBe(true);
    expect((await git(["rev-parse", "HEAD"], waiting.path)).stdout.trim()).toBe(waiting.head);

    // Freshly recreated checkout is kept for another 7 days (not immediately deleted on day 9).
    const freshPool = new WorktreePool(store, { root: poolRoot });
    const day10 = await checkoutPlan(store, freshPool, at(10), { manual: true });
    expect(day10.go.find(one => one.path === waiting.path)).toBeUndefined();
  });

  test("(d) StorageSizes persists across runs and toolroll storage uses cached sizes and answers well under 5 s", async () => {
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
