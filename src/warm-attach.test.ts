import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { gitIn, standby } from "../test/warm-pool.js";

test.each(["restored", "move refused", "already attached"])("failed attachment preserves edits (%s)", async state => {
  const canRestore = state !== "move refused";
  const { pool, slot, target, request, store } = await standby();
  const runCheckout = pool.runCheckoutGit.bind(pool);
  const runRepo = pool.runRepoGit.bind(pool);
  const failure = { code: 1, stdout: "", stderr: "refused", timedOut: false, notFound: false };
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
