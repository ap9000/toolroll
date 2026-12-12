import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { gitIn, standby } from "../test/warm-pool.js";
import { checkoutPlan } from "./checkout-cleanup.js";
import { evictWarmPool, refreshWarmPool } from "./warm-pool.js";
import { HANDOFF_HOLD, holdHandoff } from "./warm-slot.js";
import { WorktreePool } from "./worktree.js";

const failure = { code: 1, stdout: "", stderr: "refused", timedOut: false, notFound: false };

test.each(["restored", "move refused", "already attached"])("failed attachment preserves edits (%s)", async state => {
  const canRestore = state !== "move refused";
  const { pool, slot, target, request, store } = await standby();
  const runCheckout = pool.runCheckoutGit.bind(pool);
  const runRepo = pool.runRepoGit.bind(pool);
  pool.runCheckoutGit = async (repo, cwd, args, prefix) => {
    if (cwd !== target || args[0] !== "symbolic-ref") return runCheckout(repo, cwd, args, prefix);
    if (state === "already attached") expect((await runCheckout(repo, cwd, args, prefix)).code).toBe(0);
    writeFileSync(join(target, "draft"), "keep");
    return failure;
  };
  pool.runRepoGit = (repo, args, prefix) => args[1] === "move" && args[2] === target && !canRestore
    ? Promise.resolve(failure) : runRepo(repo, args, prefix);
  const lease = await pool.lease(request);
  expect(readFileSync(join(canRestore ? slot : target, "draft"), "utf8")).toBe("keep");
  if (!canRestore) {
    expect(lease).toMatchObject({ ok: false, reason: "git" });
    if (!lease.ok) expect(lease.message).toContain(target);
    expect(store.getWorktree(target)).toBeNull();
  } else {
    expect(lease.ok).toBe(true);
    expect(existsSync(join(target, "draft"))).toBe(false);
    expect(gitIn(target, "branch", "--show-current")).toBe(request.branch);
  }
});

test("Storage cannot discard changes in a held checkout even with a released row", async () => {
  const { pool, target, request, store, repo, slot } = await standby();
  expect((await pool.lease(request)).ok).toBe(true);
  expect((await pool.release(target, request.now)).ok).toBe(true);
  holdHandoff(pool.root, target, slot, repo, request.branch);
  writeFileSync(join(target, "draft"), "keep");
  expect(await pool.discardChanges(target)).toMatchObject({ ok: false });
  expect(readFileSync(join(target, "draft"), "utf8")).toBe("keep");
  expect(store.getWorktree(target)).not.toBeNull();
});

test("Storage lists a missing checkout whose hold still blocks retries", async () => {
  const { pool, target, request, repo, slot, store } = await standby();
  mkdirSync(join(target, ".."), { recursive: true });
  holdHandoff(pool.root, target, slot, repo, request.branch);
  expect(await pool.lease(request)).toMatchObject({ ok: false });
  expect(await checkoutPlan(store, pool, request.now, { manual: true, repo, cacheOnly: true })).toMatchObject({
    count: 1, go: [], stay: [{ path: target, branch: request.branch, why: "quarantined", missing: true, bytes: 0 }],
  });
});

test("a failed return with only ignored files stays quarantined across adoption, retry and cleanup", async () => {
  const { pool, slot, target, request, store, repo } = await standby();
  const runCheckout = pool.runCheckoutGit.bind(pool);
  const runRepo = pool.runRepoGit.bind(pool);
  const extra = join(target, "dist", "extra.js");
  pool.runCheckoutGit = async (project, cwd, args, prefix) => {
    const result = await runCheckout(project, cwd, args, prefix);
    if (args[0] === "symbolic-ref") {
      mkdirSync(join(target, "dist"));
      writeFileSync(extra, "keep");
    }
    return result;
  };
  pool.runRepoGit = (project, args, prefix) => args[1] === "move" && args[2] === target
    ? Promise.resolve(failure) : runRepo(project, args, prefix);
  expect(await pool.lease(request)).toMatchObject({ ok: false });

  const next = new WorktreePool(store, { root: pool.root, warmOccupied: () => false });
  const adoption = await next.adopt(repo, request.now);
  expect(await next.lease({ ...request, reuseBranch: true })).toMatchObject({ ok: false });
  expect(adoption).toMatchObject({ adopted: [] });
  expect(store.getWorktree(target)).toBeNull();
  const plan = () => checkoutPlan(store, next, request.now, { manual: true, repo });
  const heldPlan = { count: 2, go: [], stay: expect.arrayContaining([
    expect.objectContaining({ path: target, why: "quarantined" }),
    expect.objectContaining({ path: slot, why: "quarantined", missing: true, bytes: 0 }),
  ]) };
  expect(await plan()).toMatchObject(heldPlan);

  // Even a released row from another reconciliation cannot authorize reuse or removal.
  const at = request.now.toISOString();
  const row = { path: target, repo, branch: "unknown", runner: null, taskRef: null, createdAt: at, leasedAt: null, releasedAt: at, verified: false };
  store.saveWorktree(row);
  expect(await next.lease(request)).toMatchObject({ ok: false });
  expect(await next.slim(row, () => true)).toMatchObject({ ok: false });
  expect((await next.prune([row], () => true)).removed).toEqual([]);
  expect(await next.discard(target, request.now)).toMatchObject({ ok: false });
  expect(await plan()).toMatchObject(heldPlan);
  expect(readFileSync(extra, "utf8")).toBe("keep");

  // Removing the checkout by hand does not silently lift the hold. Only explicit recovery does.
  unlinkSync(extra);
  gitIn(repo, "worktree", "remove", target);
  await next.adopt(repo, request.now);
  expect(await next.lease({ ...request, reuseBranch: true })).toMatchObject({ ok: false });
  unlinkSync(target + HANDOFF_HOLD);
  unlinkSync(slot + HANDOFF_HOLD);
  expect(await next.lease({ ...request, reuseBranch: true })).toMatchObject({ ok: true, created: true });
});

test("the target stays quarantined when saving the lease fails at commit", async () => {
  const { pool, target, request, store, repo } = await standby();
  // Make the INSERT succeed and only the outer COMMIT fail.
  store.handle.exec(`
    CREATE TABLE lease_failure (path TEXT REFERENCES worktree(path) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER fail_commit AFTER INSERT ON worktree BEGIN
      INSERT INTO lease_failure VALUES ('missing');
    END;
  `);
  await expect(pool.lease(request)).rejects.toThrow(/foreign key/i);
  store.handle.exec("DROP TRIGGER fail_commit");
  expect(store.getWorktree(target)).toBeNull();
  expect(await pool.adopt(repo, request.now)).toMatchObject({ adopted: [] });
  expect(await pool.lease({ ...request, reuseBranch: true })).toMatchObject({ ok: false });
});

test("a replaced hold cannot be cleared by the original transfer", async () => {
  const { pool, target, request, store, repo } = await standby();
  const hold = target + HANDOFF_HOLD;
  const stop = store.onCommit(() => {
    if (!store.getWorktree(target)) return;
    stop();
    renameSync(hold, hold + ".saved");
    symlinkSync("missing", hold);
  });
  expect(await pool.lease(request)).toMatchObject({ ok: false });
  expect(store.getWorktree(target)).toBeNull();
  expect(await pool.adopt(repo, request.now)).toMatchObject({ adopted: [] });
  expect(await pool.lease({ ...request, reuseBranch: true })).toMatchObject({ ok: false });
});

test("when Git reports failure after moving back, even a clean slot stays out of circulation", async () => {
  const { pool, slot, request, store, repo, target, options } = await standby();
  const runRepo = pool.runRepoGit.bind(pool);
  const runCheckout = pool.runCheckoutGit.bind(pool);
  pool.runCheckoutGit = (project, cwd, args, prefix) => args[0] === "symbolic-ref"
    ? Promise.resolve(failure) : runCheckout(project, cwd, args, prefix);
  pool.runRepoGit = async (project, args, prefix) => {
    const result = await runRepo(project, args, prefix);
    return args[1] === "move" && args[2] === target ? failure : result;
  };
  expect(await pool.lease(request)).toMatchObject({ ok: false });
  const head = gitIn(slot, "rev-parse", "HEAD");
  gitIn(repo, "commit", "--allow-empty", "-qm", "advance");
  const next = new WorktreePool(store, { root: pool.root, warmOccupied: options.occupied });
  expect((await refreshWarmPool(store, next, repo, () => request.now, options)).refreshed).toEqual([]);
  expect(await next.lease({ ...request, branch: "another" })).toMatchObject({ ok: true, created: true });
  expect((await evictWarmPool(next, request.now, { all: true, occupied: options.occupied })).kept).toEqual([slot]);
  expect(gitIn(slot, "rev-parse", "HEAD")).toBe(head);
  expect((await checkoutPlan(store, next, request.now, { manual: true })).stay).toContainEqual(expect.objectContaining({ path: slot, why: "quarantined" }));
});
