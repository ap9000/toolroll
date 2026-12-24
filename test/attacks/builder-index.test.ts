import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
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
