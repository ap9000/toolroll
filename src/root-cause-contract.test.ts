/**
 * Root-cause-first contract (rm-90 / A28):
 * 1. Typed HandoffResult carries sanitized `rootCause` and `checkedSurfaces` for bug fixes.
 * 2. Automatic review reads them from the typed handoff into the reviewer brief, treating them as
 *    untrusted agent declarations (not verification) while still checking the diff.
 * 3. Missing `rootCause` or `checkedSurfaces` on a bug-fix task produces a real review finding,
 *    never a silent pass — while non-bug-fix tasks without them still pass cleanly.
 */
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { brief, build, repositoryAgentsInstructions, type Runner } from "./builder.js";
import { buildReviewOf, buildReviewPass, missingRootCauseFindings, reviewBrief } from "./build-review.js";
import { acquire } from "./claim.js";
import { readHandoffResult } from "./contracts/handoff.js";
import { HANDOFF_ITEM_CAP, HANDOFF_LIST_CAP, handoffRootCauseOf, parseHandoff } from "./decision.js";
import { maybeRequestAutoReview } from "./dispose.js";
import { storeEvidence } from "./evidence.js";
import { findingsOfTask } from "./findings.js";
import { parseHandoffResult } from "./result-evidence-readers.js";
import { register } from "./runner.js";
import { addApprover, approve, propose } from "./scope.js";
import { openStore } from "./store.js";
import { sealVerificationReceipt } from "./verification-evidence.js";
import { handoffBytes } from "../test/handoff-fixture.js";
import { allowWhereUnfenced } from "../test/unfenced-test-support.js";

const OK = { code: 0, stdout: "", stderr: "", timedOut: false, notFound: false };
const T0 = new Date("2026-12-11T05:20:00.000Z");
const REPO = "/code/thing";
const PATCH = "diff --git a/src/cart.ts b/src/cart.ts\n--- a/src/cart.ts\n+++ b/src/cart.ts\n@@ -1 +1 @@\n-export const cap = 0;\n+export const cap = 100;\n";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const stubGit = (dirty: boolean): Runner => async (_file, args) => {
  if (args.includes("rev-parse")) return { ...OK, stdout: args.includes("--abbrev-ref") ? "feat/a\n" : `${"a".repeat(40)}\n` };
  if (args.includes("symbolic-ref")) return args.includes("refs/remotes/origin/HEAD") ? { ...OK, code: 1 } : { ...OK, stdout: "main\n" };
  return args.includes("status") ? { ...OK, stdout: dirty ? " M src/payouts.ts\n" : "" } : { ...OK };
};

function setupReviewHarness(taskId: string, title: string, goal: string) {
  const root = makeDir("so-rc-review-");
  const store = allowWhereUnfenced(openStore(":memory:"));
  for (const phase of ["build", "plan", "review"] as const) {
    store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", T0);
  }
  const added = addApprover(store, "alex", T0);
  if (!added.ok) throw new Error("approver bootstrap failed");
  store.setReviewSwitch(REPO, true, "alex", T0);
  store.setVerifyCommand({ repo: REPO, command: "npm test", timeoutMs: 60_000, approvedBy: "alex" }, T0);
  register(store, { name: "worker-1", host: "h", capacity: 4, repos: [REPO], now: T0, newToken: () => "tok-w1" });

  store.createTask({ id: taskId, title }, T0);
  const taskRef = store.refFor("built-in", taskId).id;
  store.placeTask(taskRef, REPO);
  propose(store, {
    taskId,
    goal,
    acceptance: [{ id: "c1", statement: "Payout cap holds on every caller", how: "Check HTTP and worker callers", evidence: ["check"] }],
    now: T0,
  });
  approve(store, taskId, "alex", T0, store.getScope(taskId)!.digest, added.token);
  const authority = store.routeAuthorityFor(taskRef, "builder");
  const runId = store.startRun({
    taskRef,
    leaseId: `lease-${taskId}`,
    runner: "worker-1",
    branch: `toolroll/${taskId}`,
    worktree: root,
    now: T0,
    ...(authority !== null && authority.ok ? { route: authority.stamp } : {}),
  });
  store.stampRun(runId, { baseRevision: "a".repeat(40), scopeDigest: store.getScope(taskId)!.digest });
  store.recordOutcomeFacts(runId, { headRevision: "b".repeat(40), handoff: "Done." });
  store.finishRun(runId, { outcome: "built", committed: true, now: T0 });
  store.setTaskState(taskId, "done", T0);
  storeEvidence(store, root, runId, "terminal-diff", "terminal-diff.patch", Buffer.from(PATCH, "utf8"), "terminal-diff capture (exit 0)", T0, { captureStatus: "ok" });
  storeEvidence(store, root, runId, "check-log", "check.txt", Buffer.from("1 passed", "utf8"), "npm test", T0, { captureStatus: "ok" });
  sealVerificationReceipt(store, root, runId, "b".repeat(40), store.liveVerifyCommand(REPO)!, { configured: true, ran: true, exitCode: 0 }, T0);
  return { store, root, taskRef, runId };
}

describe("root-cause-first contract (rm-90 / A28)", () => {
  test("build() carries sanitized rootCause and checkedSurfaces onto typed HandoffResult", async () => {
    const wt = makeDir("so-rc-build-");
    const evidenceRoot = join(wt, ".evidence");
    const store = allowWhereUnfenced(openStore(":memory:"));
    try {
      for (const phase of ["build", "plan", "review"] as const) {
        store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", T0);
      }
      const added = addApprover(store, "alex", T0);
      if (!added.ok) throw new Error("approver bootstrap failed");
      store.createTask({ id: "t-rc-build", title: "Fix payout cap bypass in worker" }, T0);
      const taskRef = store.refFor("built-in", "t-rc-build").id;
      register(store, { name: "builder-1", host: "h", capacity: 4, repos: [REPO], now: T0, newToken: () => "tok-b1" });
      store.placeTask(taskRef, REPO);
      store.saveWorktree({
        path: wt, repo: REPO, branch: "feat/a", runner: "builder-1", taskRef,
        createdAt: T0.toISOString(), leasedAt: T0.toISOString(), releasedAt: null, verified: true,
      });
      propose(store, {
        taskId: "t-rc-build",
        goal: "Fix payout cap bypass across HTTP and worker callers",
        acceptance: [{ id: "c1", statement: "Both callers enforce the cap", how: "Verify in payouts.test.ts", evidence: ["check"] }],
        now: T0,
      });
      approve(store, "t-rc-build", "alex", T0, store.getScope("t-rc-build")!.digest, added.token);
      acquire(store, taskRef, "builder-1", { token: "tok-b1", now: T0, ttlMs: 60 * 60_000, newLeaseId: () => "lease-rc" });
      const authority = store.routeAuthorityFor(taskRef, "builder");
      const runId = store.startRun({
        taskRef, leaseId: "lease-rc", runner: "builder-1", branch: "feat/a", worktree: wt, now: T0,
        ...(authority !== null && authority.ok ? { route: authority.stamp } : {}),
      });

      let seenPrompt = "";
      const agent: Runner = async (_file, args, options) => {
        seenPrompt = args[args.indexOf("-p") + 1] ?? "";
        const done = /STANDING-ORDERS-DONE-[0-9a-f]{16}\.json/.exec(seenPrompt)![0];
        writeFileSync(join(options!.cwd!, done), JSON.stringify({
          version: 2,
          status: "completed",
          conclusion: "Enforced payout cap in shared validator.",
          rootCause: "Worker path bypassed validatePayoutCap while HTTP called it.",
          checkedSurfaces: ["src/server/payouts.ts:handlePayout", "src/worker/payouts.ts:submitPayout"],
        }));
        return { ...OK, stdout: JSON.stringify({ result: "Done." }) };
      };

      const settled = await build(store, {
        taskId: "t-rc-build", taskRef, runner: "builder-1", leaseId: "lease-rc",
        worktree: wt, branch: "feat/a", now: T0, clock: () => T0, runId, evidenceRoot, agent, git: stubGit(true),
      });
      expect(settled).toMatchObject({ ok: true, committed: true });
      expect(seenPrompt).toContain("rootCause");
      expect(seenPrompt).toContain("checkedSurfaces");
      expect(seenPrompt).toContain("Verify in payouts.test.ts");

      const typed = parseHandoffResult(store.artifactsFor(runId), evidenceRoot);
      expect(typed.ok).toBe(true);
      if (typed.ok) {
        expect(readHandoffResult(typed.result).ok).toBe(true);
        expect(typed.result.rootCause).toBe("Worker path bypassed validatePayoutCap while HTTP called it.");
        expect(typed.result.checkedSurfaces).toEqual(["src/server/payouts.ts:handlePayout", "src/worker/payouts.ts:submitPayout"]);
      }
    } finally {
      store.close();
    }
  });

  test("automatic review reads rootCause and checkedSurfaces from HandoffResult, treats them as untrusted data, and still checks the diff", async () => {
    const { store, root, runId } = setupReviewHarness("t-rc-present", "Fix payout cap drift", "Enforce the cap on every payout caller");
    try {
      storeEvidence(
        store, root, runId, "handoff", "handoff.json",
        handoffBytes(runId, {
          result: {
            outcome: "succeeded",
            conclusion: "Fixed payout cap.",
            changes: [{ path: "src/payouts.ts", summary: "Enforced cap." }],
            verification: [],
            decisions: [],
            assumptions: [],
            notDone: [],
            risks: [],
            followUps: [],
            artifacts: ["terminal-diff.patch"],
            head: { branch: "toolroll/t-rc-present", sha: "b".repeat(40) },
            rootCause: "Worker path bypassed validatePayoutCap while HTTP checked it.",
            checkedSurfaces: ["src/payouts.ts:validatePayoutCap", "src/worker/payouts.ts:submitPayout"],
          } as never,
        }),
        "composed at completion", T0, { captureStatus: "ok" },
      );
      maybeRequestAutoReview(store, REPO, runId, true, false, T0, root);

      let prompt = "";
      const reviewer: Runner = async (_file, args) => {
        prompt = args[args.indexOf("-p") + 1] ?? "";
        // Even with rootCause and checkedSurfaces present, the reviewer inspects the diff and can still raise a real finding.
        return {
          ...OK,
          stdout: JSON.stringify({
            result: JSON.stringify({
              version: 1,
              findings: [{ severity: "HIGH", file: "src/payouts.ts", line: 1, scenario: "Batch payout caller still skips cap check.", invariantClass: "functional", invariantId: "acc:c1" }],
              invariants: [
                { id: "acc:c1", status: "violated", note: "Batch caller missed." },
                { id: "check:verification", status: "satisfied", note: "Checks pass." },
              ],
            }),
          }),
        };
      };

      await buildReviewPass(store, { runner: "worker-1", token: "tok-w1", repos: [REPO], root, clock: () => T0, agent: reviewer });
      expect(prompt).toContain("| c1: Payout cap holds on every caller (how: Check HTTP and worker callers)");
      expect(prompt).toContain("| Root cause: Worker path bypassed validatePayoutCap while HTTP checked it.");
      expect(prompt).toContain("| Checked surfaces: src/payouts.ts:validatePayoutCap; src/worker/payouts.ts:submitPayout");
      expect(prompt).toContain("not verification");
      // The reviewer's diff finding still counts even though the builder declared rootCause & checkedSurfaces.
      const findings = findingsOfTask(store, "t-rc-present");
      expect(findings.some(f => f.severity === "HIGH" && f.summary.includes("Batch payout caller"))).toBe(true);
    } finally {
      store.close();
    }
  });

  test.each<[{ rootCause?: string; checkedSurfaces?: string[] }, string]>([
    [{}, "rootCause and checkedSurfaces"],
    [{ rootCause: "The cart was empty." }, "checkedSurfaces"],
    [{ checkedSurfaces: ["Cart"] }, "rootCause"],
  ])("automatic review records the missing audit after checking the diff (%#)", async (audit, missing) => {
    const { store, root, runId } = setupReviewHarness("t-rc-missing", "Fix crash on empty cart", "Prevent crash when cart is empty");
    try {
      storeEvidence(
        store, root, runId, "handoff", "handoff.json",
        handoffBytes(runId, {
          result: {
            outcome: "succeeded",
            conclusion: "Fixed crash.",
            ...audit,
            changes: [{ path: "src/payouts.ts", summary: "Guarded empty cart." }],
            verification: [],
            decisions: [],
            assumptions: [],
            notDone: [],
            risks: [],
            followUps: [],
            artifacts: ["terminal-diff.patch"],
            head: { branch: "toolroll/t-rc-missing", sha: "b".repeat(40) },
          },
        }),
        "composed at completion", T0, { captureStatus: "ok" },
      );
      maybeRequestAutoReview(store, REPO, runId, true, false, T0, root);

      let reviewerRan = 0;
      const cleanDiffReviewer: Runner = async () => {
        reviewerRan += 1;
        return {
          ...OK,
          stdout: JSON.stringify({
            result: JSON.stringify({
              version: 1,
              findings: [],
              invariants: [
                { id: "acc:c1", status: "satisfied", note: "Diff looks right." },
                { id: "check:verification", status: "satisfied", note: "Checks pass." },
              ],
            }),
          }),
        };
      };

      await buildReviewPass(store, { runner: "worker-1", token: "tok-w1", repos: [REPO], root, clock: () => T0, agent: cleanDiffReviewer });
      expect(reviewerRan).toBe(1);
      const review = buildReviewOf(store, runId);
      expect(review?.state).toBe("reviewed");
      const findings = findingsOfTask(store, "t-rc-missing");
      expect(findings).toHaveLength(1);
      expect(findings[0]!.summary).toContain(`missing required ${missing} in HandoffResult`);
    } finally {
      store.close();
    }
  });

  test("non-bug-fix tasks omitting rootCause and checkedSurfaces still pass cleanly", async () => {
    const { store, root, runId } = setupReviewHarness("t-rc-feature", "Add dark theme setting", "Let people choose a dark theme in settings");
    try {
      storeEvidence(
        store, root, runId, "handoff", "handoff.json",
        handoffBytes(runId, {
          result: {
            outcome: "succeeded",
            conclusion: "Added dark theme setting.",
            changes: [{ path: "src/payouts.ts", summary: "Added setting." }],
            verification: [],
            decisions: [],
            assumptions: [],
            notDone: [],
            risks: [],
            followUps: [],
            artifacts: ["terminal-diff.patch"],
            head: { branch: "toolroll/t-rc-feature", sha: "b".repeat(40) },
          },
        }),
        "composed at completion", T0, { captureStatus: "ok" },
      );
      maybeRequestAutoReview(store, REPO, runId, true, false, T0, root);

      const cleanReviewer: Runner = async () => ({
        ...OK,
        stdout: JSON.stringify({
          result: JSON.stringify({
            version: 1,
            findings: [],
            invariants: [
              { id: "acc:c1", status: "satisfied", note: "Looks good." },
              { id: "check:verification", status: "satisfied", note: "Checks pass." },
            ],
          }),
        }),
      });

      await buildReviewPass(store, { runner: "worker-1", token: "tok-w1", repos: [REPO], root, clock: () => T0, agent: cleanReviewer });
      expect(findingsOfTask(store, "t-rc-feature")).toEqual([]);
    } finally {
      store.close();
    }
  });

  test("missingRootCauseFindings reports partial and full omissions on bug fixes, never on non-bug-fix tasks", () => {
    expect(missingRootCauseFindings(true, null)).toMatchObject([{ severity: "MEDIUM", file: "handoff.json", scenario: expect.stringMatching(/rootCause and checkedSurfaces/) }]);
    expect(missingRootCauseFindings(true, { rootCause: "Only one path checked.", checkedSurfaces: [] })).toMatchObject([{ severity: "MEDIUM", scenario: expect.stringContaining("checkedSurfaces") }]);
    expect(missingRootCauseFindings(true, { rootCause: null, checkedSurfaces: ["src/cart.ts"] })).toMatchObject([{ severity: "MEDIUM", scenario: expect.stringContaining("rootCause") }]);
    expect(missingRootCauseFindings(true, { rootCause: "Shared guard missing.", checkedSurfaces: ["src/cart.ts"] })).toEqual([]);
    expect(missingRootCauseFindings(false, null)).toEqual([]);
    const prompt = reviewBrief("Fix cart", { goal: "Fix cart", outOfScope: null, acceptance: [{ id: "c1", statement: "Fixed", how: "Run test" }] }, PATCH, [], "", null, { handoffAudit: null, isBugFix: true });
    expect(prompt).toContain("| builder reported none");
    expect(prompt).toContain("(how: Run test)");
  });

  const done = (extra: Record<string, unknown>) => JSON.stringify({ version: 2, status: "completed", conclusion: "Fixed.", ...extra });
  test.each([
    {},
    { rootCause: null, checkedSurfaces: [] },
    { rootCause: " ", checkedSurfaces: ["Cart"] },
    { rootCause: "Missing guard.", checkedSurfaces: [""] },
    { rootCause: "bad \u202ecause", checkedSurfaces: ["esc \u001b[31m"] },
  ])("refused only when a successful handoff requires an audit (%#)", audit => {
    for (const status of ["completed", "no-change"]) {
      const text = done({ status, ...audit });
      expect(parseHandoff(text)).toMatchObject({ ok: true });
      const read = parseHandoff(text, { requireRootCause: true });
      if (read.ok) throw Error("Accepted an incomplete required audit");
      expect(read.problems).toMatchObject([{ reason: "missing-root-cause" }]);
      const sample = read.problems[0]!.message.match(/\{.*\}$/)?.[0] ?? "";
      expect(parseHandoff(sample, { requireRootCause: true })).toMatchObject({ ok: true, handoff: { status } });
    }
    for (const status of ["failed", "blocked"]) {
      expect(parseHandoff(done({ status, ...audit }), { requireRootCause: true })).toMatchObject({ ok: true });
    }
  });

  test("accepted when the required audit fits after trimming", () => {
    const parsed = parseHandoff(done({
      rootCause: "r".repeat(HANDOFF_ITEM_CAP + 40),
      checkedSurfaces: [...Array.from({ length: HANDOFF_LIST_CAP + 3 }, (_, i) => `src/s${i}.ts`), "bidi \u202eattack"],
    }), { requireRootCause: true });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.handoff.rootCause!.length).toBeLessThanOrEqual(HANDOFF_ITEM_CAP);
      expect(parsed.handoff.checkedSurfaces).toHaveLength(HANDOFF_LIST_CAP);
      expect(handoffRootCauseOf(parsed.handoff)).toEqual({ rootCause: parsed.handoff.rootCause, checkedSurfaces: parsed.handoff.checkedSurfaces });
    }
  });

  test("repositoryAgentsInstructions fences AGENTS.md for Claude unless its CLAUDE.md imports it, and brief() includes advisory how", () => {
    const wt = makeDir("so-agents-md-");
    writeFileSync(join(wt, "AGENTS.md"), "# Rules\nCheck siblings.\n", "utf8");
    // The same fenced instructions reach every provider: the result does not depend on which agent runs.
    expect(repositoryAgentsInstructions(wt)).toContain("| Check siblings.");
    // A CLAUDE.md that doesn't import AGENTS.md leaves Claude without the shared rules, so they are still fenced in;
    // one that imports them gives Claude them natively, and nothing is added twice (project-rules.ts).
    writeFileSync(join(wt, "CLAUDE.md"), "# Claude\n", "utf8");
    expect(repositoryAgentsInstructions(wt)).toContain("| Check siblings.");
    writeFileSync(join(wt, "CLAUDE.md"), "@AGENTS.md\n# Claude\n", "utf8");
    expect(repositoryAgentsInstructions(wt)).toBe("");

    const linked = makeDir("so-agents-link-");
    writeFileSync(join(linked, "outside.md"), "secret", "utf8");
    symlinkSync(join(linked, "outside.md"), join(linked, "AGENTS.md"));
    expect(repositoryAgentsInstructions(linked)).toContain("could not be safely included");

    const text = brief(
      {
        taskId: "t-b", goal: "Fix bug", outOfScope: null, touches: ["src/cart.ts"],
        acceptance: [{ id: "c1", statement: "Cart works", how: "Run cart.test.ts", evidence: ["check"] }],
        budgetMicrousd: null, proposedAt: T0.toISOString(), digest: "d".repeat(64),
        approvedAt: T0.toISOString(), approvedBy: "alex", approvedDigest: "d".repeat(64),
      },
      "toolroll/t-b", "DONE.json",
    );
    expect(text).toContain("`how` is advisory");
    expect(text).toContain("Run cart.test.ts");
    expect(text).toContain("Root-cause-first contract (required for bug fixes):");
  });
});
