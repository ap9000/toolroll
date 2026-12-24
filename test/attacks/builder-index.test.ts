import { mkdirSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { build } from "../../src/builder.js";
import { checkoutGit, refusal, teardownGit, viewedGitSync } from "../../src/teardown-git.js";
import { doneFrom, makeFixture, OK, promptOf, T0 } from "../build-checkout.js";

test.each(["--assume-unchanged", "--skip-worktree"])("a builder cannot hide a test edit with %s", async flag => {
  const taskId = "hidden-test";
  const { store, taskRef, runId, wt, evidence, sh } = makeFixture(taskId, { quickCommand: "quick-check", checkLevel: "quick" });
  try {
    let checked = false;
    const result = await build(store, {
      taskId, taskRef, runId, runner: "builder-1", leaseId: "lease-sc", worktree: wt, branch: "feat/a",
      now: T0, clock: () => T0, evidenceRoot: evidence,
      agent: async (_file, args) => {
        sh("update-index", flag, "--", "names.test.ts");
        writeFileSync(join(wt, "names.test.ts"), "// disabled\n");
        expect(sh("status", "--porcelain", "--", "names.test.ts")).toBe("");
        writeFileSync(join(wt, "names.ts"), 'export const name = "new";\n');
        writeFileSync(join(wt, doneFrom(promptOf(args))), JSON.stringify({ version: 2, status: "completed", conclusion: "Updated names." }));
        return { ...OK, stdout: JSON.stringify({ result: "Built." }) };
      },
      verify: async () => { checked = true; return OK; },
    });
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining("names.test.ts") });
    expect(checked).toBe(false);
  } finally {
    store.close();
  }
});

test("a marked path cannot pass a sealed diff, handoff or checkout cleanup", async () => {
  const { store, wt, sh } = makeFixture("hidden-diff");
  try {
    sh("update-index", "--skip-worktree", "--", "names.test.ts");
    writeFileSync(join(wt, "names.test.ts"), "// disabled\n");
    const diff = await checkoutGit()("git", ["--no-optional-locks", "diff", "--quiet", sh("rev-parse", "HEAD"), "--"], { cwd: wt });
    expect.soft(refusal(diff)).toContain("names.test.ts");
    expect.soft(() => viewedGitSync(wt, ["status", "--porcelain=v1", "-z"], {})).toThrow(/names\.test\.ts/);
    expect.soft(refusal(await teardownGit()(wt, ["status", "--porcelain"]))).toContain("names.test.ts");
  } finally {
    store.close();
  }
});

test("checkout settings cannot hide new files from a cleanliness check", async () => {
  const { store, wt, sh } = makeFixture("hidden-new");
  try {
    sh("config", "status.showUntrackedFiles", "no");
    sh("config", "core.untrackedCache", "true");
    sh("config", "core.fsmonitor", "true");
    writeFileSync(join(wt, "new.test.ts"), "// new test\n");
    const status = await checkoutGit()("git", ["status", "--porcelain"], { cwd: wt });
    expect(status.code).toBe(0);
    expect(status.stdout).toContain("?? new.test.ts");
  } finally {
    store.close();
  }
});

test("a same-size replacement with its timestamp restored still changes the sealed diff", async () => {
  const { store, wt, sh } = makeFixture("restored-time");
  try {
    const file = join(wt, "names.test.ts");
    const old = 1_600_000_000; // Older than the index, even on a whole-second filesystem.
    utimesSync(file, old, old);
    sh("add", "names.test.ts");
    sh("config", "core.trustctime", "false");
    sh("config", "core.checkStat", "minimal");
    writeFileSync(file + ".new", "// muted test\n");
    utimesSync(file + ".new", old, old);
    renameSync(file + ".new", file);
    expect(sh("status", "--porcelain")).toBe("");
    const git = checkoutGit();
    const diff = await git("git", ["diff", "--quiet", "HEAD", "--"], { cwd: wt });
    expect.soft(diff.code).toBe(1);
    expect((await git("git", ["config", "--bool", "--get", "core.trustctime"], { cwd: wt })).stdout.trim()).toBe("true");
  } finally {
    store.close();
  }
});

test("a checkout cannot override the operator's global ignore file", async () => {
  const { store, repo, wt, sh } = makeFixture("hidden-excludes");
  try {
    const local = join(repo, "local-ignore");
    writeFileSync(local, "new.test.ts\n");
    sh("config", "core.excludesFile", local);
    for (const name of ["new.test.ts", "personal.txt"]) writeFileSync(join(wt, name), "new\n");
    const status = ["status", "--porcelain", "--", "new.test.ts", "personal.txt"];
    expect(sh(...status)).toBe("?? personal.txt");
    const git = checkoutGit();
    expect.soft((await git("git", status, { cwd: wt })).stdout).toBe("?? new.test.ts\n?? personal.txt\n");
    const global = join(repo, "operator-config");
    writeFileSync(join(repo, "operator-ignore"), "personal.txt\n");
    writeFileSync(global, `[core]\nexcludesFile = ${join(repo, "operator-ignore")}\n`);
    expect.soft((await git("git", status, { cwd: wt, env: { GIT_CONFIG_GLOBAL: global } })).stdout).toBe("?? new.test.ts\n");
  } finally {
    store.close();
  }
});

test("the operator's ignore file at git's default place still applies", async () => {
  const { store, repo, wt } = makeFixture("default-ignore");
  try {
    const home = join(repo, "operator-home");
    mkdirSync(join(home, "git"), { recursive: true });
    writeFileSync(join(home, "git", "ignore"), "personal.txt\n");
    for (const name of ["new.test.ts", "personal.txt"]) writeFileSync(join(wt, name), "new\n");
    vi.stubEnv("XDG_CONFIG_HOME", home);
    vi.resetModules();
    const { checkoutGit: fresh } = await import("../../src/teardown-git.js");
    const status = await fresh()("git", ["status", "--porcelain", "--", "new.test.ts", "personal.txt"], { cwd: wt });
    expect(status.stdout).toBe("?? new.test.ts\n");
  } finally {
    vi.unstubAllEnvs();
    store.close();
  }
});
