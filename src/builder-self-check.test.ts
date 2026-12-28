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
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { build, type Runner } from "./builder.js";
import { acquire, release } from "./claim.js";
import { createHash } from "node:crypto";
import { readVerifiedArtifact, writeEvidenceFile } from "./evidence.js";
import { run as exec } from "./exec.js";
import { forgetSettledHandoff } from "./handoff-taken.js";
import { parseHandoffResult, structuredHandoffView } from "./result-evidence-readers.js";
import { wholeChangeBaseOf } from "./task-base.js";
import { png } from "../test/canvas-fixture.js";
import { OK, T0, doneFrom, gitIn, makeFixture, promptOf } from "../test/build-checkout.js";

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
        reason: expect.stringContaining("couldn't verify"),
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
      // A problem first reported in the repair turn is on record, and the result the person reads lists it.
      expect(openHarnessProblems(store, {}).map(one => one.kind)).toContain("tool-failure");
      expect(structuredHandoffView(store.artifactsFor(runId), evidence)?.report.risks).toContain("quick-check binary printed no version");
    } finally {
      store.close();
    }
  });

  test("the turn that fixes a failed check hands in a result like any other", async () => {
    const { store, taskRef, runId, wt, evidence } = makeFixture("t-sc-completed", { quickCommand: "quick-check", checkLevel: "quick" });
    try {
      let turns = 0, checks = 0;
      const agent: Runner = async (_file, args) => {
        turns++;
        writeFileSync(join(wt, "names.ts"), `export const name = "${turns}";\n`);
        writeFileSync(join(wt, doneFrom(promptOf(args))), JSON.stringify(turns === 1 ? { version: 2, status: "completed", conclusion: "Updated names." }
          : { version: 2, status: "completed", conclusion: "Fixed it.", screenshots: [{ path: "a.png", caption: "After the fix" }] }));
        return { ...OK, stdout: JSON.stringify({ result: "ok", session_id: "sess-fix" }) };
      };
      const settled = await build(store, { taskId: "t-sc-completed", taskRef, runner: "builder-1", leaseId: "lease-sc", worktree: wt, branch: "feat/a", now: T0, clock: () => T0, runId, evidenceRoot: evidence, agent,
        verify: async () => ++checks === 1 ? { code: 1, stdout: "", stderr: "broken\n", timedOut: false, notFound: false } : OK });
      expect(turns).toBe(2);
      expect(settled).toMatchObject({ ok: true, committed: true });
      const proof = readVerifiedArtifact(evidence, store.artifactsFor(runId).find(one => one.kind === "proof")!);
      expect(proof.ok && JSON.parse(proof.content.toString("utf8")).screenshots).toEqual([{ path: "a.png", caption: "After the fix" }]);
    } finally {
      store.close();
    }
  });

  test.each([
    ["changes the result and lists no picture", "fixed", undefined, null],
    ["changes the result and lists the same picture", "fixed", "a.png", "a.png"],
    ["changes nothing", "first", undefined, "a.png"],
  ])("a fix that %s", async (_what, name, shot, kept) => {
    const { store, taskRef, runId, wt, evidence } = makeFixture("t-sc-shots", { quickCommand: "quick-check", checkLevel: "quick" });
    try {
      let turns = 0, checks = 0;
      const agent: Runner = async (_file, args) => {
        turns++;
        const path = turns === 1 ? "a.png" : shot;
        writeFileSync(join(wt, "names.ts"), `export const name = "${turns === 1 ? "first" : name}";\n`);
        writeFileSync(join(wt, doneFrom(promptOf(args))), JSON.stringify({ version: 2, status: "completed", conclusion: "Updated names.", ...(path === undefined ? {} : { screenshots: [{ path, caption: "The page" }] }) }));
        return { ...OK, stdout: JSON.stringify({ result: "ok", session_id: "sess-fix" }) };
      };
      expect(await build(store, { taskId: "t-sc-shots", taskRef, runner: "builder-1", leaseId: "lease-sc", worktree: wt, branch: "feat/a", now: T0, clock: () => T0, runId, evidenceRoot: evidence, agent,
        verify: async () => ++checks === 1 ? { code: 1, stdout: "", stderr: "broken\n", timedOut: false, notFound: false } : OK })).toMatchObject({ ok: true, committed: true });
      expect(turns).toBe(2);
      const proof = store.artifactsFor(runId).find(one => one.kind === "proof"), read = proof === undefined ? null : readVerifiedArtifact(evidence, proof);
      expect(read === null ? null : read.ok && JSON.parse(read.content.toString("utf8")).screenshots[0].path).toBe(kept);
    } finally {
      store.close();
    }
  });

  test.each([["leaves the listed picture alone", "b.png", "a.png"], ["takes the listed picture again", "a.png", null]])("a repair that edits, then stops as blocked, adds no picture to the committed result: it %s", async (_what, shot, kept) => {
    const { store, taskRef, runId, wt, evidence, sh } = makeFixture("t-sc-undone", { quickCommand: "quick-check", checkLevel: "quick" });
    try {
      let turns = 0;
      const agent: Runner = async (_file, args) => {
        turns++;
        const path = turns === 1 ? "a.png" : shot;
        writeFileSync(join(wt, "names.ts"), `export const name = "${turns === 1 ? "first" : "second"}";\n`);
        writeFileSync(join(wt, path), png(640, 480 + turns, undefined, true));
        writeFileSync(join(wt, doneFrom(promptOf(args))), JSON.stringify({ version: 2, conclusion: "Updated names.", screenshots: [{ path, caption: "The page" }],
          ...(turns === 1 ? { status: "completed" } : { status: "blocked", harnessProblems: [{ kind: "tool-failure", summary: "The database is not running", target: "postgres" }] }) }));
        return { ...OK, stdout: JSON.stringify({ result: "ok", session_id: "sess-fix" }) };
      };
      expect(await build(store, { taskId: "t-sc-undone", taskRef, runner: "builder-1", leaseId: "lease-sc", worktree: wt, branch: "feat/a", now: T0, clock: () => T0, runId, evidenceRoot: evidence, agent,
        verify: async () => ({ code: 1, stdout: "", stderr: "broken\n", timedOut: false, notFound: false }) })).toMatchObject({ ok: true, committed: true });
      expect(turns).toBe(2);
      expect(sh("show", "HEAD:names.ts")).toBe("export const name = \"first\";");
      const proof = store.artifactsFor(runId).find(one => one.kind === "proof"), read = proof === undefined ? null : readVerifiedArtifact(evidence, proof);
      expect(read === null ? [] : read.ok && JSON.parse(read.content.toString("utf8")).screenshots.map((one: { path: string }) => one.path)).toEqual(kept === null ? [] : [kept]);
      expect(store.artifactsFor(runId).filter(one => one.kind === "screenshot").map(one => one.capture)).toEqual(kept === null ? [] : [expect.stringContaining("a.png")]);
    } finally {
      store.close();
    }
  });

  test("a key anywhere in the result takes its other half out of the pictures listed with it, and out of a question sent back once", async () => {
    const key = ["AKIA", "Q7ZP2M".repeat(3).slice(0, 16)].join(""), half = "wJ4xQ7z7".repeat(5);
    for (const asks of [false, true]) {
      const { store, taskRef, runId, wt, evidence } = makeFixture(asks ? "t-sc-asked" : "t-sc-listed", { quickCommand: "quick-check", checkLevel: "quick" });
      try {
        let turns = 0;
        const question = (recommendation: string) => ({ urgency: "blocking", recap: `Signed in with ${half}.`, question: "Keep both?", recommendation, options: ["a", "b"].map(id => ({ id, label: id, consequence: id, reversible: true })) });
        const agent: Runner = async (_file, args) => {
          const prompt = promptOf(args), park = /STANDING-ORDERS-PARK-[0-9a-f]{16}\.json/.exec(prompt)?.[0];
          if (++turns === 2) writeFileSync(join(wt, park!), JSON.stringify(question("a")));
          else {
            writeFileSync(join(wt, "names.ts"), "export const name = \"new\";\n");
            writeFileSync(join(wt, "a.png"), png(640, 480, undefined, true));
            writeFileSync(join(wt, doneFrom(prompt)), JSON.stringify(asks ? { version: 2, status: "needs-decision", notes: key, decision: question("none-such") }
              : { version: 2, status: "completed", conclusion: `Signed in with ${key}.`, screenshots: [{ path: "a.png", caption: `Shows ${half}.` }] }));
          }
          return { ...OK, stdout: JSON.stringify({ result: "ok", session_id: "sess-fix" }) };
        };
        const settled = await build(store, { taskId: asks ? "t-sc-asked" : "t-sc-listed", taskRef, runner: "builder-1", leaseId: "lease-sc", worktree: wt, branch: "feat/a", now: T0, clock: () => T0, runId, evidenceRoot: evidence, agent, verify: async () => OK });
        expect(settled).toMatchObject(asks ? { ok: true, parked: { decision: { recap: "Signed in with [redacted: long-value]." } } } : { ok: true, committed: true });
        expect(turns).toBe(asks ? 2 : 1);
        const kept = store.artifactsFor(runId).filter(one => one.kind === "proof" || one.kind === "park-payload").map(one => { const read = readVerifiedArtifact(evidence, one); return read.ok ? read.content.toString("utf8") : ""; });
        expect(kept).toHaveLength(asks ? 2 : 1);
        for (const text of kept) expect(text).toContain("[redacted: long-value]");
        expect(kept.join("\n")).not.toContain(half);
      } finally {
        store.close();
      }
    }
  });

  test.each(["needs-decision", "plan-revision"])("what a repair turn asks instead of a fix reaches a person: %s", async status => {
    const { store, taskRef, runId, wt, evidence, sh } = makeFixture("t-sc-asks", { quickCommand: "quick-check", checkLevel: "quick" });
    try {
      const plan = ["## Approach", "Rename it.", "", "## Milestones", "- Rename names.ts", "", "## Dependencies", "- names.ts", "", "## Risks", "- none", "", "## Proof", "- c1: the check", ""].join("\n");
      const bytes = Buffer.from(plan);
      const authority = store.routeAuthorityFor(taskRef, "planner");
      const planner = store.startRun({ taskRef, role: "planner", leaseId: "lease-sc", runner: "builder-1", branch: "feat/a", worktree: wt, now: T0, ...(authority !== null && authority.ok ? { route: authority.stamp } : {}) });
      store.finishRun(planner, { outcome: "built", reason: "plan-drafted", now: T0 });
      store.saveArtifact({ run: planner, kind: "plan", key: writeEvidenceFile(evidence, planner, "plan.md", bytes), bytesOriginal: bytes.length, bytesStored: bytes.length, truncated: false, sha256: createHash("sha256").update(bytes).digest("hex"), capture: "planner handoff" }, T0);
      let turns = 0;
      const agent: Runner = async (_file, args) => {
        turns++;
        if (turns === 1) writeFileSync(join(wt, "names.ts"), "export const name = \"new\";\n");
        writeFileSync(join(wt, doneFrom(promptOf(args))), JSON.stringify(turns === 1 ? { version: 2, status: "completed", conclusion: "Updated names." }
          : status === "needs-decision" ? { version: 2, status, decision: { urgency: "blocking", recap: "The check wants the old name too.", question: "Keep both names?", recommendation: "both",
            options: [{ id: "both", label: "Keep both", consequence: "Callers keep working.", reversible: true }, { id: "one", label: "Only the new one", consequence: "Callers must change.", reversible: true }] } }
          : { version: 2, status, planRevision: { reason: "names.ts is generated.", evidenceLink: "git log names.ts", plan: plan.replace("Rename it.", "Change the generator.") } }));
        return { ...OK, stdout: JSON.stringify({ result: "ok", session_id: "sess-fix" }) };
      };
      const settled = await build(store, { taskId: "t-sc-asks", taskRef, runner: "builder-1", leaseId: "lease-sc", worktree: wt, branch: "feat/a", now: T0, clock: () => T0, runId, evidenceRoot: evidence, agent,
        verify: async () => ({ code: 1, stdout: "", stderr: "broken\n", timedOut: false, notFound: false }) });
      expect(turns).toBe(2);
      if (status === "needs-decision") expect(settled).toMatchObject({ ok: true, parked: { decision: { question: "Keep both names?" } } });
      else {
        expect(settled).toMatchObject({ ok: false, reason: "plan-revised", message: "names.ts is generated." });
        expect(store.currentPlanRevision(taskRef)).toMatchObject({ kind: "builder-proposal", reason: "names.ts is generated." });
      }
      // The first result stays committed on its branch for the attempt that follows the answer.
      expect(sh("show", "HEAD:names.ts")).toBe("export const name = \"new\";");
      expect(store.runsFor(taskRef).find(one => one.parentRun === runId)).toMatchObject({ outcome: "built" });
    } finally {
      store.close();
    }
  });

  test.each(["at once", "at once, by an agent that says nothing changed", "at once, but git can't say what was changed", "after a retry this computer stops too", "after a retry that runs out of time"])("a repair this computer stops keeps the committed result with its failed check, says why, and can be finished once that is fixed: %s", async when => {
    const taskId = "t-sc-blocked", { store, taskRef, runId, wt, evidence, sh, handoffOf } = makeFixture(taskId, { quickCommand: "quick-check", checkLevel: "quick" });
    try {
      let turns = 0, databaseUp = false, timesOut = false;
      const kinds = (run: number) => store.artifactsFor(run).map(one => one.kind);
      const agent: Runner = async (_file, args) => {
        turns++;
        if (timesOut) return { ...OK, code: 1, timedOut: true };
        if (turns === 1) writeFileSync(join(wt, "names.ts"), "export const name = \"new\";\n");
        writeFileSync(join(wt, doneFrom(promptOf(args))), JSON.stringify(turns > 1 && !databaseUp
          ? { version: 2, status: "blocked", conclusion: "Nothing else was changed.", harnessProblems: [{ kind: "tool-failure", summary: "The database is not running", target: "postgres" }] }
          : { version: 2, status: turns > 1 && when.endsWith("changed") ? "no-change" : "completed", conclusion: "Updated names." }));
        return { ...OK, stdout: JSON.stringify({ result: "ok", session_id: "sess-db" }) };
      };
      const verify: Runner = async () => databaseUp ? OK : { code: 1, stdout: "", stderr: "connection refused\n", timedOut: false, notFound: false };
      const attempt = (run: number, leaseId: string, over: { git?: Runner } = {}) => build(store, { taskId, taskRef, runner: "builder-1", leaseId, worktree: wt, branch: "feat/a", now: T0, clock: () => T0, runId: run, evidenceRoot: evidence, agent, verify, ...over });

      const settled = await attempt(runId, "lease-sc");
      expect(settled).toMatchObject({ ok: true, committed: true, summary: "Updated names." });
      expect(turns).toBe(2);
      // Everything a person reviews is there, and the check still reads as failed.
      expect(kinds(runId)).toEqual(expect.arrayContaining(["terminal-diff", "diff-stat", "handoff"]));
      expect(handoffOf(runId).selfCheck).toMatchObject({ checkStatus: "failed", checkExitCode: 1, reason: expect.stringContaining("The database is not running. Nothing else was changed.") });
      expect(structuredHandoffView(store.artifactsFor(runId), evidence)?.report.risks).toContain("The database is not running");
      expect(openHarnessProblems(store, { needsOwner: true }).map(one => one.quotedText)).toEqual([expect.stringContaining("The database is not running")]);

      // The person starts the database and runs the task again on the same plan: there is nothing left to change.
      const head = sh("rev-parse", "HEAD");
      store.finishRun(runId, { outcome: "built", committed: true, now: T0 });
      forgetSettledHandoff(store, runId);
      expect(release(store, "lease-sc", T0).ok).toBe(true);
      store.setTaskState(taskId, "done", T0);
      expect(store.requeueTask(taskId, "alex", T0)).toMatchObject({ ok: true, rejectedRun: runId });
      const start = (leaseId: string) => {
        acquire(store, taskRef, "builder-1", { token: "tok-b1", now: T0, ttlMs: 60 * 60_000, newLeaseId: () => leaseId });
        const authority = store.routeAuthorityFor(taskRef, "builder");
        return store.startRun({ taskRef, leaseId, runner: "builder-1", branch: "feat/a", worktree: wt, now: T0, ...(authority !== null && authority.ok ? { route: authority.stamp } : {}) });
      };
      if (!when.startsWith("at once")) {
        timesOut = when.endsWith("time");
        const between = start("lease-between"), reason = timesOut ? "timeout" : "environment-blocked";
        expect(await attempt(between, "lease-between")).toMatchObject({ ok: false, reason });
        store.finishRun(between, { outcome: "failed", reason, now: T0 });
        expect(release(store, "lease-between", T0).ok).toBe(true);
        store.setTaskState(taskId, "failed", T0);
        expect(store.requeueTask(taskId, "alex", T0)).toMatchObject({ ok: true });
        timesOut = false;
      }
      databaseUp = true;
      const again = start("lease-again");
      if (when.includes("git can't")) {
        // Never taken for "nothing changed": that would finish work nobody reviewed.
        const git: Runner = async (file, args, options) => args.includes("--quiet") && args.includes(head) ? { ...OK, code: 128, stderr: "fatal: no" } : exec(file, args, options);
        expect(await attempt(again, "lease-again", { git })).toMatchObject({ ok: false, reason: "git" });
        expect(turns).toBe(3);
        return;
      }
      expect(await attempt(again, "lease-again")).toMatchObject({ ok: true, committed: true });
      expect(turns).toBe(when.startsWith("at once") ? 3 : 4);
      expect(sh("rev-parse", "HEAD")).toBe(head);
      expect(kinds(again)).toEqual(expect.arrayContaining(["terminal-diff", "handoff"]));
      expect(handoffOf(again).selfCheck).toMatchObject({ checkStatus: "passed", checkExitCode: 0 });
      expect(openHarnessProblems(store, {})).toEqual([]);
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
      expect(structuredHandoffView(store.artifactsFor(runId), evidence)?.selfCheck?.line).toContain("quick check failed (exit 2)");
      expect(store.notesForRun(runId).map(one => one.note).join("\n")).toContain("lint failed");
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
