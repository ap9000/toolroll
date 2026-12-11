/**
 * Builder self-check on current main (rm-89 / A55):
 * 1. After the builder's committed handoff, Toolroll merges fetched/trusted current main into the checkout
 *    through the hardened git helper (ignoring any ref the agent tried to move), runs the project's approved
 *    quick check, and records pass/fail + main SHA on the handoff artifact and typed HandoffResult.
 * 2. A quick-check failure goes back to the builder in the SAME session ONCE before handoff, commits the fix,
 *    and re-checks.
 * 3. A failure that remains after that one turn (or when the session cannot resume, or when main conflicts)
 *    is recorded explicitly as failed/conflict — never retried a second time, never silent.
 */
import { openHarnessProblems } from "./harness-problems.js";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { build, type Runner } from "./builder.js";
import { quickVerifyKey, setProjectCheckLevel } from "./check-levels.js";
import { acquire } from "./claim.js";
import { readVerifiedArtifact } from "./evidence.js";
import { parseHandoffResult } from "./result-evidence-readers.js";
import { register } from "./runner.js";
import { addApprover, approve, propose } from "./scope.js";
import { openStore } from "./store.js";
import { wholeChangeBaseOf } from "./task-base.js";
import { allowWhereUnfenced } from "../test/unfenced-test-support.js";

const OK = { code: 0, stdout: "", stderr: "", timedOut: false, notFound: false };
const T0 = new Date("2026-12-11T05:00:00.000Z");

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function gitIn(dir: string) {
  return (...args: string[]): string =>
    execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.invalid",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.invalid",
      },
    }).trim();
}

function makeFixture(taskId: string, opts: { quickCommand?: string; checkLevel?: "quick" | "full" | "off" } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-self-check-")));
  dirs.push(dir);
  const repo = join(dir, "repo");
  const wt = join(dir, "wt");
  const evidence = join(dir, "evidence");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  const repoSh = gitIn(repo);
  repoSh("config", "user.name", "Test");
  repoSh("config", "user.email", "test@example.invalid");
  writeFileSync(join(repo, "names.ts"), "export const name = \"old\";\n");
  writeFileSync(join(repo, "names.test.ts"), "// names test\n");
  repoSh("add", "-A");
  repoSh("commit", "-q", "-m", "init");
  repoSh("worktree", "add", "-q", "-b", "feat/a", wt, "main");
  const sh = gitIn(wt);

  const store = allowWhereUnfenced(openStore(":memory:"));
  for (const phase of ["build", "plan", "review"] as const) {
    store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", T0);
  }
  const added = addApprover(store, "alex", T0);
  if (!added.ok) throw new Error("approver bootstrap failed");
  store.createTask({ id: taskId, title: "Update names module" }, T0);
  const taskRef = store.refFor("built-in", taskId).id;
  register(store, { name: "builder-1", host: "h", capacity: 4, repos: [repo], now: T0, newToken: () => "tok-b1" });
  store.placeTask(taskRef, repo);
  store.saveWorktree({
    path: wt,
    repo,
    branch: "feat/a",
    runner: "builder-1",
    taskRef,
    createdAt: T0.toISOString(),
    leasedAt: T0.toISOString(),
    releasedAt: null,
    verified: true,
  });
  propose(store, {
    taskId,
    goal: "Update names module cleanly",
    acceptance: [{ id: "c1", statement: "names.ts exports the new name", how: null, evidence: ["check"] }],
    now: T0,
  });
  approve(store, taskId, "alex", T0, store.getScope(taskId)!.digest, added.token);
  if (opts.quickCommand !== undefined) {
    store.setVerifyCommand({ repo: quickVerifyKey(repo), command: opts.quickCommand, timeoutMs: 30_000, approvedBy: "alex" }, T0);
  }
  if (opts.checkLevel !== undefined) {
    setProjectCheckLevel(store, repo, opts.checkLevel, "alex", T0);
  }
  acquire(store, taskRef, "builder-1", { token: "tok-b1", now: T0, ttlMs: 60 * 60_000, newLeaseId: () => "lease-sc" });
  const authority = store.routeAuthorityFor(taskRef, "builder");
  const runId = store.startRun({
    taskRef,
    leaseId: "lease-sc",
    runner: "builder-1",
    branch: "feat/a",
    worktree: wt,
    now: T0,
    ...(authority !== null && authority.ok ? { route: authority.stamp } : {}),
  });

  const moveMain = (file: string, body: string): string => {
    const blob = execFileSync("git", ["-C", wt, "hash-object", "-w", "--stdin"], { input: body, encoding: "utf8" }).trim();
    const existing = sh("ls-tree", "main")
      .split("\n")
      .filter(line => !line.endsWith(`\t${file}`))
      .join("\n");
    const treeInput = existing === "" ? `100644 blob ${blob}\t${file}\n` : `${existing}\n100644 blob ${blob}\t${file}\n`;
    const tree = execFileSync("git", ["-C", wt, "mktree"], { input: treeInput, encoding: "utf8" }).trim();
    const commit = sh("commit-tree", tree, "-p", sh("rev-parse", "main"), "-m", `main updates ${file}`);
    sh("update-ref", "refs/heads/main", commit);
    return commit;
  };

  const handoffOf = (id: number) => {
    const artifact = store.artifactsFor(id).find(one => one.kind === "handoff")!;
    const read = readVerifiedArtifact(evidence, artifact);
    if (!read.ok) throw new Error(read.problem);
    return JSON.parse(read.content.toString("utf8")) as Record<string, unknown> & { selfCheck?: Record<string, unknown> };
  };

  return { store, taskRef, runId, wt, evidence, sh, moveMain, handoffOf };
}

const promptOf = (args: readonly string[]): string => args[args.indexOf("-p") + 1] ?? "";
const doneFrom = (prompt: string): string => /STANDING-ORDERS-DONE-[0-9a-f]{16}\.json/.exec(prompt)![0];

describe("builder self-check on current main", () => {
  test("merges trusted current main (ignoring refs moved by the agent), runs the approved quick check, and records pass + main SHA on handoff", async () => {
    const { store, taskRef, runId, wt, evidence, sh, moveMain, handoffOf } = makeFixture("t-sc-pass", {
      quickCommand: "quick-check",
      checkLevel: "quick",
    });
    try {
      const main = moveMain("other.ts", "export const other = 1;\n");
      const start = sh("rev-parse", "HEAD");
      const evil = sh("commit-tree", sh("rev-parse", `${start}^{tree}`), "-m", "planted");

      const agentCalls: string[][] = [];
      const agent: Runner = async (_file, args) => {
        agentCalls.push([...args]);
        const done = doneFrom(promptOf(args));
        writeFileSync(join(wt, "names.ts"), "export const name = \"toolroll\";\n");
        // Attempt to tamper with refs/heads/main during the build: must be ignored.
        sh("update-ref", "refs/heads/main", evil);
        writeFileSync(join(wt, done), JSON.stringify({ version: 2, status: "completed", conclusion: "Updated names." }));
        return { ...OK, stdout: JSON.stringify({ result: "Built.", session_id: "sess-pass" }) };
      };

      const verifyBases: (string | undefined)[] = [];
      const verify: Runner = async (_file, _args, options) => {
        verifyBases.push(options?.env?.["TOOLROLL_TASK_BASE"]);
        // Quick check sees both the builder's edit and main's file.
        expect(readFileSync(join(wt, "other.ts"), "utf8")).toBe("export const other = 1;\n");
        expect(readFileSync(join(wt, "names.ts"), "utf8")).toContain("toolroll");
        return { ...OK, stdout: "quick check ok\n" };
      };

      const settled = await build(store, {
        taskId: "t-sc-pass",
        taskRef,
        runner: "builder-1",
        leaseId: "lease-sc",
        worktree: wt,
        branch: "feat/a",
        now: T0,
        clock: () => T0,
        runId,
        evidenceRoot: evidence,
        agent,
        verify,
      });

      expect(settled).toMatchObject({ ok: true, committed: true });
      // Quick check passed on the merged tree, so no extra builder repair turn was needed.
      expect(agentCalls).toHaveLength(1);
      expect(verifyBases.length).toBeGreaterThanOrEqual(1);
      expect(verifyBases[0]).toBe(main);

      // The branch stands on Toolroll's merge of trusted main (not `evil`).
      const head = sh("rev-parse", "HEAD");
      expect(sh("rev-list", "--parents", "-n", "1", head).split(" ").slice(1)[1]).toBe(main);
      expect(wholeChangeBaseOf(store, taskRef, "feat/a")).toBe(main);

      // Whole-task diff excludes main's unrelated file.
      const stat = readVerifiedArtifact(evidence, store.artifactsFor(runId).find(one => one.kind === "diff-stat")!);
      expect(stat.ok && stat.content.toString("utf8")).not.toContain("other.ts");

      // Both the handoff artifact and typed HandoffResult record pass + main SHA.
      const expectedSelfCheck = {
        base: main,
        main,
        baseState: "merged",
        checkStatus: "passed",
        checkCommand: "quick-check",
        checkExitCode: 0,
        ran: true,
        repairAttempted: false,
        reason: null,
      };
      expect(handoffOf(runId).selfCheck).toMatchObject(expectedSelfCheck);
      const typed = parseHandoffResult(store.artifactsFor(runId), evidence);
      expect(typed.ok).toBe(true);
      if (typed.ok) expect(typed.result.selfCheck).toMatchObject(expectedSelfCheck);
    } finally {
      store.close();
    }
  });

  test("when the approved quick check fails on merged main, sends it back once in the same session, commits the fix, and re-checks", async () => {
    const { store, taskRef, runId, wt, evidence, sh, moveMain, handoffOf } = makeFixture("t-sc-repair", {
      quickCommand: "quick-check",
      checkLevel: "quick",
    });
    try {
      const main = moveMain("other.ts", "export const other = 2;\n");

      const agentCalls: string[][] = [];
      const agent: Runner = async (_file, args) => {
        agentCalls.push([...args]);
        const prompt = promptOf(args);
        const done = doneFrom(prompt);
        if (agentCalls.length === 1) {
          writeFileSync(join(wt, "names.ts"), "export const name = \"broken\";\n");
          writeFileSync(join(wt, done), JSON.stringify({ version: 2, status: "completed", conclusion: "Updated names." }));
          return { ...OK, stdout: JSON.stringify({ result: "Built.", session_id: "sess-fix" }) };
        }
        // Resumed in the exact same session with the failure details.
        expect(args[args.indexOf("--resume") + 1]).toBe("sess-fix");
        expect(prompt).toContain("quick-check");
        expect(prompt).toContain("TypeError: name must not be broken");
        expect(readFileSync(join(wt, "other.ts"), "utf8")).toBe("export const other = 2;\n");
        writeFileSync(join(wt, "names.ts"), "export const name = \"fixed\";\n");
        writeFileSync(join(wt, done), JSON.stringify({
          version: 2,
          status: "completed",
          conclusion: "Fixed names to pass quick check on current main.",
          selfCheck: { tests: [{ command: "npx vitest run names.test.ts", result: "passed" }], notes: ["Fixed broken export."] },
          harnessProblems: [{ kind: "tool-failure", summary: "quick-check binary printed no version", target: "quick-check" }],
        }));
        return { ...OK, stdout: JSON.stringify({ result: "Fixed.", session_id: "sess-fix" }) };
      };

      let quickCalls = 0;
      const verify: Runner = async () => {
        quickCalls += 1;
        const body = readFileSync(join(wt, "names.ts"), "utf8");
        if (body.includes("broken")) {
          return { code: 1, stdout: "", stderr: "TypeError: name must not be broken\n", timedOut: false, notFound: false };
        }
        return { ...OK, stdout: "all green\n" };
      };

      const settled = await build(store, {
        taskId: "t-sc-repair",
        taskRef,
        runner: "builder-1",
        leaseId: "lease-sc",
        worktree: wt,
        branch: "feat/a",
        now: T0,
        clock: () => T0,
        runId,
        evidenceRoot: evidence,
        agent,
        verify,
      });

      expect(settled).toMatchObject({ ok: true, committed: true, summary: "Fixed names to pass quick check on current main." });
      expect(agentCalls).toHaveLength(2);
      expect(quickCalls).toBeGreaterThanOrEqual(2);
      expect(sh("show", "HEAD:names.ts")).toBe("export const name = \"fixed\";");
      expect(handoffOf(runId).selfCheck).toMatchObject({
        base: main,
        main,
        baseState: "merged",
        checkStatus: "passed",
        checkCommand: "quick-check",
        checkExitCode: 0,
        ran: true,
        repairAttempted: true,
        reason: null,
        notes: ["Fixed broken export."],
      });
      expect(store.runsFor(taskRef).filter(one => one.parentRun === runId && one.reason === "self-check")).toHaveLength(1);
      // A problem first reported in the repair turn still reaches Needs you.
      expect(openHarnessProblems(store, {}).map(one => one.kind)).toContain("tool-failure");
    } finally {
      store.close();
    }
  });

  test("a failure that persists or ends unfinished never retries a second time and is never recorded as passed", async () => {
    const { store, taskRef, runId, wt, evidence, sh, handoffOf } = makeFixture("t-sc-still-fail", {
      quickCommand: "quick-check",
      checkLevel: "quick",
    });
    try {
      const main = sh("rev-parse", "main");
      const agentCalls: string[][] = [];
      const agent: Runner = async (_file, args) => {
        agentCalls.push([...args]);
        const done = doneFrom(promptOf(args));
        if (agentCalls.length === 1) {
          writeFileSync(join(wt, "names.ts"), "export const name = \"broken\";\n");
          writeFileSync(join(wt, done), JSON.stringify({ version: 2, status: "completed", conclusion: "Updated names." }));
        } else {
          writeFileSync(join(wt, "half.ts"), "// unfinished\n");
          writeFileSync(join(wt, done), JSON.stringify({ version: 2, status: "failed", conclusion: "Could not fix the failure." }));
        }
        return { ...OK, stdout: JSON.stringify({ result: "ok", session_id: "sess-fail" }) };
      };
      const verify: Runner = async () => ({ code: 1, stdout: "", stderr: "still broken\n", timedOut: false, notFound: false });

      const settled = await build(store, {
        taskId: "t-sc-still-fail",
        taskRef,
        runner: "builder-1",
        leaseId: "lease-sc",
        worktree: wt,
        branch: "feat/a",
        now: T0,
        clock: () => T0,
        runId,
        evidenceRoot: evidence,
        agent,
        verify,
      });

      expect(settled).toMatchObject({ ok: true, committed: true, summary: "Updated names." });
      // Bounded to one repair turn, never a second.
      expect(agentCalls).toHaveLength(2);
      expect(sh("ls-files", "half.ts")).toBe("");
      expect(existsSync(join(evidence, String(runId), "self-check-unfinished.patch"))).toBe(true);
      expect(handoffOf(runId).selfCheck).toMatchObject({
        base: main,
        main,
        baseState: "current",
        checkStatus: "failed",
        checkCommand: "quick-check",
        checkExitCode: 1,
        ran: true,
        repairAttempted: true,
      });
      expect(String(handoffOf(runId).selfCheck?.["reason"] ?? "")).toContain("Could not fix the failure.");
    } finally {
      store.close();
    }
  });

  test("a conflict with main records conflict clearly without silently passing", async () => {
    const { store, taskRef, runId, wt, evidence, moveMain, handoffOf } = makeFixture("t-sc-conflict", {
      quickCommand: "quick-check",
      checkLevel: "quick",
    });
    try {
      const main = moveMain("names.ts", "export const name = \"from-main\";\n");
      const agent: Runner = async (_file, args) => {
        const done = doneFrom(promptOf(args));
        writeFileSync(join(wt, "names.ts"), "export const name = \"from-branch\";\n");
        writeFileSync(join(wt, done), JSON.stringify({ version: 2, status: "completed", conclusion: "Updated names." }));
        return { ...OK, stdout: JSON.stringify({ result: "ok", session_id: "sess-c" }) };
      };
      const verify: Runner = async () => ({ ...OK });

      const settled = await build(store, {
        taskId: "t-sc-conflict",
        taskRef,
        runner: "builder-1",
        leaseId: "lease-sc",
        worktree: wt,
        branch: "feat/a",
        now: T0,
        clock: () => T0,
        runId,
        evidenceRoot: evidence,
        agent,
        verify,
      });

      expect(settled).toMatchObject({ ok: true, committed: true });
      expect(handoffOf(runId).selfCheck).toMatchObject({
        main,
        baseState: "conflict",
        checkStatus: "not-run",
        ran: false,
      });
      expect(String(handoffOf(runId).selfCheck?.["reason"] ?? "")).toContain("names.ts");
    } finally {
      store.close();
    }
  });

  test("when quick check fails and the agent cannot resume its session, records failed explicitly and never silently passes", async () => {
    const { store, taskRef, runId, wt, evidence, sh, handoffOf } = makeFixture("t-sc-no-resume", {
      quickCommand: "quick-check",
      checkLevel: "quick",
    });
    try {
      const main = sh("rev-parse", "main");
      const agent: Runner = async (_file, args) => {
        const done = doneFrom(promptOf(args));
        writeFileSync(join(wt, "names.ts"), "export const name = \"broken\";\n");
        writeFileSync(join(wt, done), JSON.stringify({ version: 2, status: "completed", conclusion: "Updated names." }));
        // No session_id -> session cannot be resumed.
        return { ...OK, stdout: JSON.stringify({ result: "Built." }) };
      };
      const verify: Runner = async () => ({ code: 2, stdout: "", stderr: "lint failed\n", timedOut: false, notFound: false });

      const settled = await build(store, {
        taskId: "t-sc-no-resume",
        taskRef,
        runner: "builder-1",
        leaseId: "lease-sc",
        worktree: wt,
        branch: "feat/a",
        now: T0,
        clock: () => T0,
        runId,
        evidenceRoot: evidence,
        agent,
        verify,
      });

      expect(settled).toMatchObject({ ok: true, committed: true });
      expect(handoffOf(runId).selfCheck).toMatchObject({
        base: main,
        main,
        baseState: "current",
        checkStatus: "failed",
        checkCommand: "quick-check",
        checkExitCode: 2,
        ran: true,
        repairAttempted: false,
      });
      expect(String(handoffOf(runId).selfCheck?.["reason"] ?? "")).toContain("can't continue its session");
    } finally {
      store.close();
    }
  });

  test("local-only repo without a landing branch or trunk HEAD records unavailable and continues without merging feature branches", async () => {
    const { store, taskRef, runId, wt, evidence, sh, handoffOf } = makeFixture("t-sc-local-feature", {
      checkLevel: "off",
    });
    const repo = store.getWorktree(wt)!.repo!;
    const repoSh = gitIn(repo);
    try {
      repoSh("checkout", "-qb", "feature/wip");
      writeFileSync(join(repo, "wip.ts"), "export const wip = true;\n");
      repoSh("add", "wip.ts");
      repoSh("commit", "-qm", "wip commit");
      const startHead = sh("rev-parse", "HEAD");

      const agent: Runner = async (_file, args) => {
        const done = doneFrom(promptOf(args));
        writeFileSync(join(wt, "names.ts"), "export const name = \"updated\";\n");
        writeFileSync(join(wt, done), JSON.stringify({ version: 2, status: "completed", conclusion: "Updated names." }));
        return { ...OK, stdout: JSON.stringify({ result: "Built.", session_id: "sess-local" }) };
      };

      const settled = await build(store, {
        taskId: "t-sc-local-feature",
        taskRef,
        runner: "builder-1",
        leaseId: "lease-sc",
        worktree: wt,
        branch: "feat/a",
        now: T0,
        clock: () => T0,
        runId,
        evidenceRoot: evidence,
        agent,
      });

      expect(settled).toMatchObject({ ok: true, committed: true });
      expect(sh("rev-parse", "HEAD^")).toBe(startHead);
      expect(existsSync(join(wt, "wip.ts"))).toBe(false);
      expect(handoffOf(runId).selfCheck).toMatchObject({
        main: null,
        baseState: "unavailable",
        checkStatus: "not-run",
        ran: false,
      });
    } finally {
      store.close();
    }
  });
});
