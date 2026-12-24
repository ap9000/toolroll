import { execFileSync } from "node:child_process";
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

test.each([true, false])("a large sparse index allows absent files and names a present one (cone %s)", async cone => {
  const { wt, repo, repoSh, sh, store } = makeFixture("large-sparse");
  onTestFinished(() => store.close());
  const blob = sh("rev-parse", "HEAD:names.ts");
  const paths = Array.from({ length: 20_000 }, (_, i) =>
    i < 10_000 ? `absent/sub-${i}/file` : `partial/file-${i}`);
  paths[0] = "absent/valid-\ufffd-名";
  execFileSync("git", ["-C", wt, "update-index", "-z", "--index-info"], {
    input: paths.map(path => `100644 ${blob}\t${path}\0`).join(""),
  });
  const rules = cone ? ["--cone", "included"] : ["--no-cone", "/names*"];
  repoSh("sparse-checkout", "set", ...rules);
  sh("sparse-checkout", "set", ...rules);
  expect(sh("ls-files", "--sparse", "-v").split("\n").filter(line => line.startsWith("S "))).toHaveLength(paths.length);
  mkdirSync(join(wt, "partial"), { recursive: true });
  const git = checkoutGit(undefined, "build", { repo });
  await expect.soft(checkBuildIndex(git, wt, repo)).resolves.toBeUndefined();
  const last = paths.at(-1)!;
  writeFileSync(join(wt, last), "present\n");
  await expect(checkBuildIndex(git, wt, repo)).rejects.toThrow(`"${last}" (skip-worktree)`);

  // An absent file in the last batch must still reach the project's rules.
  rmSync(join(wt, last));
  repoSh("sparse-checkout", "set", "--no-cone", "/names*", "/" + last);
  await expect(checkBuildIndex(git, wt, repo)).rejects.toThrow(`"${last}" (skip-worktree)`);
});

test("a skipped path with invalid UTF-8 explains why the check stopped", async () => {
  const { wt, repo, sh, store } = makeFixture("sparse-bytes");
  onTestFinished(() => store.close());
  const path = Buffer.from([0x62, 0x2f, 0xff, 0]);
  execFileSync("git", ["-C", wt, "update-index", "-z", "--index-info"], {
    input: Buffer.concat([Buffer.from(`100644 ${sh("rev-parse", "HEAD:names.ts")}\t`), path]),
  });
  execFileSync("git", ["-C", wt, "update-index", "--skip-worktree", "-z", "--stdin"], { input: path });
  await expect(checkBuildIndex(checkoutGit(undefined, "build", { repo }), wt, repo)).rejects.toThrow(/UTF-8/);
});

test.each(["quick", "full"] as const)("a timeout after a finished %s check explains the discarded result", async level => {
  const taskId = "index-timeout";
  const { store, repo, wt, taskRef, runId, evidence } = makeFixture(taskId,
    level === "quick" ? { quickCommand: "quick-check", checkLevel: level } : { checkLevel: level });
  onTestFinished(() => store.close());
  if (level === "full") store.setVerifyCommand({ repo, command: "full-check", timeoutMs: 30_000, approvedBy: "test" }, T0);
  const git = checkoutGit(undefined, "build", { repo });
  let finished = false;
  const result = await build(store, {
    taskId, taskRef, runId, runner: "builder-1", leaseId: "lease-sc", worktree: wt, branch: "feat/a",
    now: T0, clock: () => T0, evidenceRoot: evidence,
    agent: async (_file, args) => {
      writeFileSync(join(wt, "names.ts"), 'export const name = "new";\n');
      writeFileSync(join(wt, doneFrom(promptOf(args))), JSON.stringify({ version: 2, status: "completed", conclusion: "Updated names." }));
      return { ...OK, stdout: JSON.stringify({ result: "Built." }) };
    },
    git: async (file, args, options) => finished && args.includes("ls-files")
      ? { ...OK, code: 124, timedOut: true } : git(file, args, options),
    verify: async () => { finished = true; return OK; },
  });
  expect(finished).toBe(true);
  if (level === "full") expect(store.runCheckFor(runId)).toMatchObject({ status: "not-run", exitCode: null });
  else expect(result).toMatchObject({ ok: false, reason: "git" });
  expect(store.notesForRun(runId).map(one => one.note).join("\n")).toMatch(/finished.*result.*ran out of time/i);
});
