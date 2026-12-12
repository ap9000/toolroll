import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { evictWarmPool } from "./warm-pool.js";
import { gitIn, standby } from "../test/warm-pool.js";

test.each(["branch creation", "move", "attachment"])("an edit during %s stays with the slot and the lease starts cold", async phase => {
  const { slot, pool, request, target } = await standby();
  const runRepo = pool.runRepoGit.bind(pool);
  const runCheckout = pool.runCheckoutGit.bind(pool);
  let moved = false;
  pool.runRepoGit = async (repo, args, prefix) => {
    const result = await runRepo(repo, args, prefix);
    if (args[0] === "update-ref" && phase === "branch creation") writeFileSync(join(slot, "draft"), "saved");
    if (args[1] === "move" && args[2] === slot) {
      moved = true;
      if (phase === "move") writeFileSync(join(target, "draft"), "saved");
    }
    return result;
  };
  pool.runCheckoutGit = async (repo, cwd, args, prefix) => {
    const result = await runCheckout(repo, cwd, args, prefix);
    if (phase === "attachment" && args[0] === "symbolic-ref") writeFileSync(join(target, "draft"), "saved");
    return result;
  };
  const lease = await pool.lease(request);
  expect(lease.ok).toBe(true);
  if (!lease.ok) return;
  expect(lease.warmClaimed).toBeUndefined();
  expect(moved).toBe(phase !== "branch creation");
  expect(readFileSync(join(slot, "draft"), "utf8")).toBe("saved");
  expect(existsSync(join(target, "draft"))).toBe(false);
  expect(gitIn(target, "branch", "--show-current")).toBe(request.branch);
});

test.each(["dist", ".cache", "node_modules", "config.worktree"])("a slot with unexpected %s is never handed to a task", async name => {
  const { slot, pool, request, target } = await standby();
  const path = name === "config.worktree" ? join(gitIn(slot, "rev-parse", "--git-dir"), name) : join(slot, name, "extra");
  if (name !== "config.worktree") mkdirSync(join(slot, name));
  writeFileSync(path, "[core]\n\tignoreCase = true\n");
  const lease = await pool.lease(request);
  expect(lease.ok).toBe(true);
  if (!lease.ok) return;
  expect(lease.warmClaimed).toBeUndefined();
  const eviction = await evictWarmPool(pool, request.now, { all: true, occupied: () => false });
  expect(eviction.kept).toEqual([slot]);
  expect(existsSync(path)).toBe(true);
  expect(existsSync(join(target, name))).toBe(false);
});

test("claim rechecks detached HEAD after inspecting a stale slot", async () => {
  const { slot, pool, request, repo } = await standby();
  const original = gitIn(slot, "rev-parse", "HEAD");
  gitIn(repo, "commit", "--allow-empty", "-qm", "advance");
  const inspect = pool.inspect.bind(pool);
  pool.inspect = async path => {
    const state = await inspect(path);
    if (path === slot) gitIn(slot, "switch", "-qc", "personal");
    return state;
  };
  const lease = await pool.lease(request);
  expect(lease.ok).toBe(true);
  if (!lease.ok) return;
  expect(lease.warmClaimed).toBeUndefined();
  expect(gitIn(slot, "branch", "--show-current")).toBe("personal");
  expect(gitIn(repo, "rev-parse", "personal")).toBe(original);
  expect(gitIn(lease.worktree.path, "rev-parse", "HEAD")).toBe(gitIn(repo, "rev-parse", "main"));
});
