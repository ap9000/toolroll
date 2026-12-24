import { existsSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { build, checkBuildIndex } from "../../src/builder.js";
import { checkoutGit, viewedGitSync } from "../../src/teardown-git.js";
import { WorktreePool } from "../../src/worktree.js";
import { doneFrom, makeFixture, OK, promptOf, T0 } from "../build-checkout.js";

async function sparseBuild(cone: boolean) {
  const taskId = "sparse-build";
  const fixture = makeFixture(taskId, { leaseLater: true, quickCommand: "quick-check", checkLevel: "quick" });
  const { store, repo, repoSh, poolRoot, taskRef, wt, sh } = fixture;
  onTestFinished(() => store.close());
  for (const dir of ["a", "b"]) {
    mkdirSync(join(repo, dir));
    writeFileSync(join(repo, dir, "f"), "tracked\n");
  }
  repoSh("add", ".");
  repoSh("commit", "-qm", "add folders");
  repoSh("sparse-checkout", "set", ...(cone ? ["--cone", "--sparse-index", "a"] : ["--no-cone", "/names*", "/a/f"]));
  const pool = new WorktreePool(store, { root: poolRoot });
  const lease = await pool.lease({ repo, taskRef, runner: "builder-1", branch: "feat/a", base: "main", now: T0 });
  if (!lease.ok) throw Error(lease.message);
  expect(lease.worktree.path).toBe(wt);
  expect(sh("ls-files", "-v", "--", "b/f")).toBe("S b/f");
  expect(existsSync(join(wt, "b/f"))).toBe(false);
  return { ...fixture, taskId, pool };
}

test.each([true, false])("a sparse lease builds and passes its check (cone %s)", async cone => {
  const { store, taskId, taskRef, runId, wt, evidence, handoffOf, repo, pool } = await sparseBuild(cone);
  const result = await build(store, {
    taskId, taskRef, runId, runner: "builder-1", leaseId: "lease-sc", worktree: wt, branch: "feat/a",
    now: T0, clock: () => T0, evidenceRoot: evidence,
    agent: async (_file, args) => {
      writeFileSync(join(wt, "names.ts"), 'export const name = "new";\n');
      writeFileSync(join(wt, doneFrom(promptOf(args))), JSON.stringify({ version: 2, status: "completed", conclusion: "Updated names." }));
      return { ...OK, stdout: JSON.stringify({ result: "Built." }) };
    },
    verify: async () => OK,
  });
  expect(result, result.ok ? "" : result.message).toMatchObject({ ok: true, committed: true });
  expect(handoffOf(runId).selfCheck).toMatchObject({ checkStatus: "passed" });
  expect(viewedGitSync(wt, ["status", "--porcelain"], { binding: { repo } }).status).toBe(0);
  expect(await pool.inspect(wt)).toBe("clean");
  expect((await pool.release(wt, T0)).ok).toBe(true);
  expect(viewedGitSync(repo, ["status", "--porcelain"], { binding: { repo } }).stdout).toBe("");
  await expect(checkBuildIndex(checkoutGit(), wt, null)).rejects.toThrow('"b/f" (skip-worktree)');
});

test.each([true, false])("only the project's missing, excluded files may be skipped (cone %s)", async cone => {
  const { wt, repo, sh, repoSh } = await sparseBuild(cone);
  const git = checkoutGit(undefined, "build", { repo });
  const check = async (path: string, flag = "skip-worktree") => {
    await expect.soft(checkBuildIndex(git, wt, repo)).rejects.toThrow(`"${path}" (${flag})`);
  };

  // An excluded path can carry both flags. An ordinary skipped file must not mask a later one.
  sh("update-index", "--assume-unchanged", "b/f");
  await check("b/f", "assume-unchanged");
  sh("update-index", "--no-assume-unchanged", "b/f");
  sh("update-index", "--assume-unchanged", "names.ts");
  await check("names.ts", "assume-unchanged");
  sh("update-index", "--no-assume-unchanged", "names.ts");

  mkdirSync(join(wt, "b"));
  writeFileSync(join(wt, "b/f"), "hidden\n");
  await check("b/f");
  rmSync(join(wt, "b/f"));
  symlinkSync("missing", join(wt, "b/f"));
  await check("b/f");
  rmSync(join(wt, "b/f"));

  renameSync(join(wt, "b"), join(wt, "elsewhere"));
  symlinkSync("elsewhere", join(wt, "b"));
  await check("b/f");
  rmSync(join(wt, "b"));

  // Replacing both the build's mode and its patterns cannot legitimize a hidden deletion.
  sh("sparse-checkout", "set", ...(cone ? ["--no-cone", "/names*"] : ["--cone", "missing"]));
  expect(sh("ls-files", "-v", "--", "a/f")).toBe("S a/f");
  expect(existsSync(join(wt, "a/f"))).toBe(false);
  await check("a/f");

  // A redirected project info directory must not let the build supply the patterns.
  const info = join(repo, ".git", "info");
  renameSync(info, info + ".saved");
  symlinkSync(join(sh("rev-parse", "--absolute-git-dir"), "info"), info);
  await check("a/f");
  rmSync(info);
  renameSync(info + ".saved", info);

  // Even a stale patterns file grants nothing after the person turns sparse checkout off.
  repoSh("config", "--worktree", "core.sparseCheckout", "false");
  sh("update-index", "--no-skip-worktree", "a/f");
  await check("b/f");
});

test("a compact directory cannot hide a file selected by non-cone project rules", async () => {
  const { wt, sh, repo } = await sparseBuild(false);
  sh("sparse-checkout", "set", "--cone", "--sparse-index", "b");
  expect(sh("ls-files", "-v", "--sparse")).toContain("S a/");
  await expect(checkBuildIndex(checkoutGit(undefined, "build", { repo }), wt, repo)).rejects.toThrow(/a\//);
});
