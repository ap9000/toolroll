/** A self-check retries the command alone. The final gate remains independent. */
import { modeDigestOf, modeTermsJson, presetTerms } from "./modes.js";
import { disposeBuildOutcome } from "./dispose.js";
import { checkRepairOfRun } from "./check-repair.js";
import { quickVerifyKey } from "./check-levels.js";
import { formatBuildDebrief } from "./lead-debrief.js";
import { recordActionWhole } from "./action-ledger.js";
import { LAND_INTENT, LAND_SETTLED } from "./local-landing.js";
import { forgetTrustedMain, recordTrustedMain } from "./store.js";
import { openHarnessProblems } from "./harness-problems.js";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { build, type Runner } from "./builder.js";
import { parseHandoffResult, structuredHandoffView } from "./result-evidence-readers.js";
import { OK, T0, doneFrom, makeFixture, promptOf } from "../test/build-checkout.js";

describe("builder self-check on current main", () => {
  test.each(["remote", "landing", "failed read"])("uses the latest trusted %s when main moves during the build", async source => {
    const taskId = "t-refresh";
    const { store, taskRef, runId, wt, evidence, sh, moveMain, handoffOf } = makeFixture(taskId, { quickCommand: "quick-check", checkLevel: "quick" });
    try {
      const repo = store.getWorktree(wt)!.repo!;
      const url = "https://git.example/project.git";
      const old = sh("rev-parse", "main");
      if (source !== "landing") {
        store.upsertProject(repo, "project", T0, { remoteUrl: url });
        expect(recordTrustedMain(store, repo, old, url, T0)).toBe(true);
      }
      let latest = "";
      const bases: (string | undefined)[] = [];
      const agent: Runner = async (_file, args) => {
        latest = moveMain("other.ts", "export const other = 3;\n");
        if (source === "landing") {
          const entry = { at: T0.toISOString(), actor: "toolroll", repo, taskId: "other", runId: null };
          const intent = recordActionWhole(store.handle, { ...entry, action: LAND_INTENT, outcome: "pending", source: "request" },
            { v: 1, kind: "land", key: "k", ref: "refs/heads/main", old, commit: latest, mode: "ref" });
          recordActionWhole(store.handle, { ...entry, action: LAND_SETTLED, outcome: `${intent}:landed`, source: "work" }, { v: 1 });
        } else if (source === "remote") {
          expect(recordTrustedMain(store, repo, latest, url, T0)).toBe(true);
          moveMain("untrusted.ts", "local only");
        } else forgetTrustedMain(store, repo, "offline", T0);
        writeFileSync(join(wt, "names.ts"), "export const name = 'new';\n");
        writeFileSync(join(wt, doneFrom(promptOf(args))), JSON.stringify({ version: 2, status: "completed", conclusion: "Updated names." }));
        return { ...OK, stdout: JSON.stringify({ result: "Built.", session_id: "sess-refresh" }) };
      };
      const verify: Runner = async (_file, _args, options) => {
        bases.push(options?.env?.["TOOLROLL_TASK_BASE"]);
        return OK;
      };
      expect(await build(store, { taskId, taskRef, runner: "builder-1", leaseId: "lease-sc", worktree: wt, branch: "feat/a",
        now: T0, clock: () => T0, runId, evidenceRoot: evidence, agent, verify })).toMatchObject({ ok: true, committed: true });
      const unavailable = source === "failed read";
      expect(handoffOf(runId).selfCheck).toMatchObject(unavailable
        ? { main: null, baseState: "not-refreshed" }
        : { main: latest, base: latest, baseState: "merged" });
      if (unavailable) expect(structuredHandoffView(store.artifactsFor(runId), evidence)?.selfCheck?.line).toContain("no recent read");
      expect(new Set(bases)).toEqual(new Set([unavailable ? old : latest]));
      expect(existsSync(join(wt, "other.ts"))).toBe(!unavailable);
      expect(existsSync(join(wt, "untrusted.ts"))).toBe(false);
    } finally {
      store.close();
    }
  });

  const timeout = { ...OK, code: 124, timedOut: true, stderr: "first attempt timed out" };
  const failure = { ...OK, code: 1, stderr: "FAIL names.test.ts\nExpected a valid name\nTests 1 failed" };
  const slow = { ...failure, stderr: "FAIL names.test.ts\nTest timed out in 5000ms\nTests 1 failed" };
  const pass = { ...OK, stdout: "ready on retry" };
  test.each([
    ["timeout", timeout, pass], ["killed", { ...OK, code: 1, signal: "SIGKILL", stderr: "interrupted" }, pass],
    ["killed in the check sandbox", { ...OK, code: 137, stderr: "killed" }, pass],
    ["busy machine", { ...OK, code: 1, transientSpawnFailure: true, stderr: "spawn sh EAGAIN" }, pass],
    ["ordinary exit mentioning EAGAIN", { ...OK, code: 1, stderr: "spawn sh EAGAIN" }, null],
    ["assertion before timeout", { ...failure, timedOut: true }, null],
    ["untouched test timeout", slow, pass], ["repeated timeout", timeout, timeout],
    ["retry changed checkout", timeout, pass], ["failed retry", timeout, failure], ["assertion", failure, null],
    ["changed test timeout", slow, null], ["changed checkout", timeout, null], ["withdrawn approval", timeout, null],
  ] as const)("retries only a transient failure on the same commit before any repair (%s)", async (scenario, first, second) => {
    const taskId = "t-sc-retry";
    // No Full command, so every invocation here is a self-check.
    const { store, taskRef, runId, wt, evidence, sh, moveMain, handoffOf } = makeFixture(taskId, { quickCommand: "quick-check", checkLevel: "full" });
    try {
      const main = moveMain("other.ts", "export const other = 2;\n");
      const launches: unknown[] = [];
      const repair = second !== pass && scenario !== "changed checkout" && scenario !== "withdrawn approval";
      const afterRepair = scenario === "failed retry" ? OK : timeout;
      let turns = 0;
      const agent: Runner = async (_, args) => {
        turns++;
        if (turns === 2) {
          expect(args[args.indexOf("--resume") + 1]).toBe("sess-check");
          for (const line of (second ?? first).stderr.split("\n")) expect(promptOf(args)).toContain(line);
          expect(launches).toHaveLength(second ? 2 : 1);
        }
        writeFileSync(join(wt, "names.ts"), "export const name = 'new';\n");
        if (scenario === "changed test timeout") writeFileSync(join(wt, "names.test.ts"), "// changed\n");
        writeFileSync(join(wt, doneFrom(promptOf(args))), JSON.stringify({
          version: 2, status: "completed", conclusion: "Updated names.",
          harnessProblems: [{ kind: "tool-failure", summary: "quick-check binary printed no version", target: "quick-check" }],
        }));
        return { ...OK, stdout: JSON.stringify({ result: "Built.", session_id: "sess-check" }) };
      };
      const verify: Runner = async (file, args, options) => {
        launches.push({ file, args, head: sh("rev-parse", "HEAD"), base: options?.env?.["TOOLROLL_TASK_BASE"], timeout: options?.timeoutMs });
        if (scenario === "changed checkout" || (scenario === "retry changed checkout" && launches.length === 2)) writeFileSync(join(wt, "names.ts"), "changed during check");
        if (scenario === "withdrawn approval") store.clearVerifyCommand(quickVerifyKey(store.getWorktree(wt)!.repo!), "operator", T0);
        if (turns === 2) return afterRepair;
        return launches.length === 1 ? first : second ?? OK;
      };
      const settled = await build(store, { taskId, taskRef, runner: "builder-1", leaseId: "lease-sc", worktree: wt, branch: "feat/a",
        now: T0, clock: () => T0, runId, evidenceRoot: evidence, agent, verify });
      expect(settled).toMatchObject({ ok: true, committed: true, summary: "Updated names." });
      expect(turns).toBe(repair ? 2 : 1);
      expect(store.runsFor(taskRef).filter(one => one.parentRun === runId)).toHaveLength(repair ? 1 : 0);
      expect(launches).toHaveLength((second ? 2 : 1) + Number(repair));
      expect(launches[0]).toMatchObject({ base: main, head: sh("rev-parse", "HEAD"), timeout: 30_000 });
      expect(sh("show", "HEAD:names.ts")).toContain("'new'");
      expect(existsSync(join(evidence, String(runId), "self-check-unfinished.patch"))).toBe(false);
      const last = repair ? afterRepair : second ?? first;
      const passed = second === pass && scenario !== "retry changed checkout";
      expect(handoffOf(runId).selfCheck).toMatchObject({ main, base: main, baseState: "merged", ran: true, repairAttempted: repair,
        checkCommand: "quick-check", checkStatus: passed || last === OK ? "passed" : "failed", checkExitCode: last.timedOut ? null : last.code });
      const view = structuredHandoffView(store.artifactsFor(runId), evidence)!;
      expect(openHarnessProblems(store, {}).map(one => one.kind)).toContain("tool-failure");
      expect(view.report.risks).toContain("quick-check binary printed no version");
      const logs = store.notesForRun(runId).map(one => one.note).filter(note => note.startsWith("Self-check attempt"));
      expect(logs).toHaveLength(second ? 2 : 1);
      expect(logs[0]).toContain(first.stderr);
      if (second) {
        expect(launches[1]).toEqual(launches[0]);
        expect(logs[1]).toContain(second.stderr || second.stdout);
      }
      const typed = parseHandoffResult(store.artifactsFor(runId), evidence);
      if (!typed.ok || !typed.result.selfCheck) throw Error("missing typed check");
      expect(typed.result.selfCheck).toEqual(handoffOf(runId).selfCheck);
      const debrief = formatBuildDebrief({ taskId, title: "Names", runId, conclusion: "Updated names.", selfCheck: typed.result.selfCheck });
      for (const line of [view.selfCheck!.line, debrief]) {
        expect(line.includes("Passed on the second try")).toBe(passed);
        expect(line).not.toContain("failed (exit 0)");
        if (scenario === "failed retry") expect(line).toContain("quick check passed after 1 retry");
      }
    } finally { store.close(); }
  });

  test("a quick retry leaves the separate full project check eligible for its signed rerun", async () => {
    const taskId = "t-gate";
    const { store, taskRef, runId, wt, evidence, handoffOf } = makeFixture(taskId, { quickCommand: "quick-check", checkLevel: "full" });
    try {
      const repo = store.getWorktree(wt)!.repo!;
      store.setVerifyCommand({ repo, command: "full-check", approvedBy: store.getScope(taskId)!.approvedBy!, timeoutMs: 30_000 }, T0);
      const terms = { ...presetTerms("standard", new Date(T0.getTime() + 86_400_000).toISOString()), repairAuto: true, repairMaxAttempts: 1 };
      store.signMode({ repo, name: "standard", termsJson: modeTermsJson(terms), digest: modeDigestOf(terms),
        signedBy: store.getScope(taskId)!.approvedBy!, absoluteExpiry: terms.absoluteExpiry, publication: terms.publication }, T0);
      const context = { store, taskId, taskRef, runner: "builder-1", leaseId: "lease-sc", branch: "feat/a", clock: () => T0, runId, evidenceRoot: evidence };
      const checks: string[] = [];
      const built = await build(store, { ...context, worktree: wt, now: T0, agent: async (_, args) => {
        writeFileSync(join(wt, "names.ts"), "export const name = 'new';");
        writeFileSync(join(wt, doneFrom(promptOf(args))), JSON.stringify({ version: 2, status: "completed", conclusion: "Updated names." }));
        return { ...OK, stdout: JSON.stringify({ result: "Built." }) };
      }, verify: async (_, args) => { checks.push(args.at(-1)!); return checks.length === 2 ? pass : slow; } });
      expect(built).toMatchObject({ ok: true, committed: true });
      expect(disposeBuildOutcome({ ...context, policy: "tick", repo, origin: "ours", provider: "claude", model: "sonnet", worktreePath: wt }, built).kind).toBe("built");
      expect(checks).toEqual(["quick-check", "quick-check", "full-check"]);
      expect(checkRepairOfRun(store, runId)?.state).toBe("rerunning");
      expect(handoffOf(runId).selfCheck).toMatchObject({ checkStatus: "passed", repairAttempted: false });
      expect(store.runCheckFor(runId)).toMatchObject({ status: "failed", suites: [expect.anything()] });
    } finally { store.close(); }
  });
});
