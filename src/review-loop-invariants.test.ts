import { liveWitness } from "../test/live-witness.js";
/**
 * Review-loop Slice 1 invariants (codex-158full.md items 1-7 & plan-v2 §2.1-2.2).
 *
 * Each describe block encodes one of the 7 gate holes found in the first attempt plus the
 * HandoffResult.findingReplies untrusted builder reply channel and rollback projection:
 *   1. Trust-boundary findings are classified on the production review path (no NULL class).
 *   2. An unreadable diff or missing revision can never count as a verified fix (fail closed).
 *   3. A clean later review never closes an unanswered finding.
 *   4. A repeated HIGH reuses the finding and records the new review identity (no duplicate unclosable blockers).
 *   5. Historical HIGHs are backfilled so descendant candidates keep them.
 *   6. Candidate standing requires reviewed_head === head and the scope it was reviewed under.
 *   7. `finding close` requires the exact round/run/head/scope the person saw — never filled in from current state.
 *   8. `HandoffResult.findingReplies` is untrusted builder input verified against real git diffs.
 */
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { stubReviewRemote } from "../test/review-remotes.js";
import { assignmentOf, checkAssignmentAsOperator, finishAutomatically } from "./assignment.js";
import { buildReviewOf, buildReviewPass, startReviewSlots } from "./build-review.js";
import type { Runner } from "./builder.js";
import { followBuiltRun } from "./check-repair.js";
import type { BuildFinding } from "./contracts/review-findings.js";
import { maybeRequestAutoReview } from "./dispose.js";
import { storeEvidence, storeHandoffArtifact } from "./evidence.js";
import type { HandoffResult } from "./contracts/handoff.js";
import { setOwnerMode } from "./owner-mode.js";
import {
  attachFindings,
  backfillReviewFindings,
  backfillReviewFindingsAsync,
  candidateReviewStanding,
  closeFinding,
  findingsOfTask,
  getFinding,
  reconcileVerifiedBlockersOnCleanReview,
  recordReviewFindings,
  resendFinding,
  saveFindingAnswer,
  sendFinding,
  settleFindingAnswers,
} from "./findings.js";
import { modeDigestOf, modeTermsJson, presetTerms } from "./modes.js";
import { runOperate } from "./operate.js";
import { verifyApproverByPassword } from "./principal.js";
import { requestResultChanges } from "./result-actions.js";
import { revisionSourceOf } from "./result-review.js";
import { followThroughData } from "./server/task-view-data.js";
import { register } from "./runner.js";
import * as installedScope from "./scope.js";
import { addApprover, approve, propose } from "./scope.js";
import { BUILT_IN, handBackRunForSwitch, handBackServiceStoppedReview, openStore, retireCrashedRunHost, type Store } from "./store.js";
import { completionBlockersOf, reviewStandingBlockers } from "./task-status.js";
import { changedHistory, historySnapshot } from "./toolroll-update.js";
import { sealVerificationReceipt, verificationEvidence } from "./verification-evidence.js";
import { workIndexPage } from "./work-index.js";
import { withWorkReads } from "./work-reads.js";
import { deploymentCandidate } from "../scripts/deploy-candidate.mjs";
import { fakePid } from "../test/fake-pid.js";
import { v210Schema } from "../test/schema-history.js";

const T0 = new Date("2026-12-09T12:00:00.000Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const OK = { code: 0, stdout: "", stderr: "", timedOut: false, notFound: false };
const DIFF_PATCH = ["diff --git a/src/app.ts b/src/app.ts", "--- a/src/app.ts", "+++ b/src/app.ts", "@@ -1 +1,2 @@", "+export const v = 2;", ""].join("\n");

const dirs: string[] = [];
const stores: Store[] = [];
beforeEach(() => { stubReviewRemote(() => DIFF_PATCH); });
afterEach(() => {
  vi.restoreAllMocks();
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function scratch(prefix = "so-rl1-inv-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeGitRepo(files: Record<string, string>): {
  dir: string;
  commit: (updates: Record<string, string>, message?: string) => string;
  head: () => string;
} {
  const dir = scratch("so-rl1-git-");
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "tester",
      GIT_AUTHOR_EMAIL: "tester@example.com",
      GIT_COMMITTER_NAME: "tester",
      GIT_COMMITTER_EMAIL: "tester@example.com",
    },
  }).trim();
  git("init", "-q");
  const commit = (updates: Record<string, string>, message = "change"): string => {
    for (const [rel, content] of Object.entries(updates)) {
      const abs = join(dir, rel);
      mkdirSync(join(abs, ".."), { recursive: true });
      writeFileSync(abs, content);
    }
    git("add", ".");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  commit(files, "init");
  return { dir, commit, head: () => git("rev-parse", "HEAD") };
}

function reviewerAgent(findings: BuildFinding[]): Runner {
  let seq = 0;
  return async (file, args, options) => {
    seq++;
    options?.onSpawn?.(fakePid(seq));
    const prompt = options?.stdin ?? (args.includes("-p") ? args[args.indexOf("-p") + 1] ?? "" : "");
    const invariants = [...new Set([...prompt.matchAll(/^\| ([^\s:]+:[^\s[]+) \[/gm)].map(m => m[1]!))]
      .map(id => ({ id, status: "satisfied" as const, note: "Verified." }));
    const payload = { version: 1, findings, ...(invariants.length === 0 ? {} : { invariants }) };
    if (file === "codex" || args.includes("exec")) {
      return { ...OK, stdout: `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(payload) } })}\n` };
    }
    return {
      ...OK,
      stdout: JSON.stringify({ structured_output: payload, session_id: `rev-${seq}` }),
    };
  };
}

function makeWorld() {
  const dir = scratch("so-rl1-world-");
  const db = join(dir, "orders.db");
  const root = join(dir, "evidence");
  const repo = "/repos/rl1";
  const store = openStore(db);
  stores.push(store);
  const alex = addApprover(store, "alex", T0);
  if (!alex.ok) throw new Error("approver failed");
  const token = alex.token;
  for (const phase of ["plan", "build"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "alex", T0);
  store.setPhaseConfig("installation", "review", "claude", "opus", "alex", T0);
  register(store, { name: "builder-1", host: "test", capacity: 4, repos: [repo], now: T0, newToken: () => "tok-builder-1" });
  store.setVerifyCommand({ repo, command: "npm test", timeoutMs: 60_000, approvedBy: "alex" }, at(-1));
  const terms = presetTerms("hands-off", new Date(T0.getTime() + 86_400_000).toISOString());
  store.signMode({
    repo,
    name: "hands-off",
    termsJson: modeTermsJson(terms),
    digest: modeDigestOf(terms),
    signedBy: "alex",
    absoluteExpiry: terms.absoluteExpiry,
    publication: terms.publication,
  }, T0);

  let leaseSeq = 0;
  const fileTask = (taskId: string, goal = "Implement feature", touches?: string[]): string => {
    store.createTask({ id: taskId, title: `Task ${taskId}` }, T0);
    store.placeTask(store.lookupRef(taskId)!.id, repo);
    propose(store, {
      taskId,
      goal,
      ...(touches === undefined ? {} : { touches }),
      acceptance: [{ id: "c1", statement: "Checks pass", how: null, evidence: ["check"] }],
      now: T0,
    });
    const digest = store.getScope(taskId)!.digest;
    expect(approve(store, taskId, "alex", T0, digest, token)).toMatchObject({ ok: true });
    return digest;
  };

  const finishBuild = (taskId: string, opts: { base: string; head: string; worktree: string; handoffResult?: HandoffResult }) => {
    const ref = store.lookupRef(taskId)!;
    const authority = store.routeAuthorityFor(ref.id, "builder");
    if (!authority?.ok) throw new Error("route authority unavailable");
    const run = store.startRun({
      taskRef: ref.id,
      leaseId: `lease-${++leaseSeq}`,
      runner: "builder-1",
      branch: `so/${taskId}`,
      worktree: opts.worktree,
      route: authority.stamp,
      now: T0,
    });
    const scopeDigest = store.getScope(taskId)!.digest;
    store.stampRun(run, { scopeDigest, baseRevision: opts.base });
    storeEvidence(store, root, run, "terminal-diff", "terminal-diff.patch", Buffer.from(DIFF_PATCH), "git diff (exit 0)", T0, { captureStatus: "ok" });
    storeEvidence(store, root, run, "check-log", "check.txt", Buffer.from("1 passed"), "npm test", T0, { captureStatus: "ok" });
    if (opts.handoffResult !== undefined) {
      storeHandoffArtifact(store, root, {
        taskId,
        runId: run,
        provider: "claude",
        sessionId: null,
        branch: `so/${taskId}`,
        worktree: opts.worktree,
        base: opts.base,
        head: opts.head,
        outcome: "built",
        committed: true,
        decisionsIncorporated: [],
        conclusion: opts.handoffResult.conclusion,
        result: opts.handoffResult,
        freshness: { stampedAt: T0.toISOString(), currentAsOf: T0.toISOString() },
      }, T0);
    }
    store.recordOutcomeFacts(run, { headRevision: opts.head, handoff: "Done." });
    store.finishRun(run, { outcome: "built", committed: true, now: at(1) });
    store.setTaskState(taskId, "done", at(1));
    sealVerificationReceipt(store, root, run, opts.head, store.liveVerifyCommand(repo)!, { configured: true, ran: true, exitCode: 0 }, at(1));
    return { run, scopeDigest };
  };

  const runReview = (findings: BuildFinding[]) => buildReviewPass(store, {
    runner: "builder-1",
    token: "tok-builder-1",
    repos: [repo],
    root,
    clock: () => at(2),
    agent: reviewerAgent(findings),
  });

  return { dir, db, root, repo, store, token, fileTask, finishBuild, runReview };
}

describe("Hole 1 — trust-boundary classification on the production review path (no NULL class)", () => {
  test("omitted invariantClass and model 'functional' labels both stay trust-boundary (never downgraded by model)", async () => {
    const world = makeWorld();
    const { store, repo, root, fileTask, finishBuild, runReview } = world;
    store.setApprovalRules(repo, { notRequester: false, protectProject: false, protectedPaths: ["src/billing/**"] }, "alex", T0);
    const git = makeGitRepo({ "src/auth.ts": "v1\n", "src/billing/pay.ts": "v1\n", "src/math.ts": "v1\n" });
    const base = git.head();
    const head1 = git.commit({ "src/auth.ts": "v2\n", "src/billing/pay.ts": "v2\n", "src/math.ts": "v2\n" }, "r1");

    fileTask("t-h1", "Implement feature", ["src/math.ts"]);
    const { run: run1 } = finishBuild("t-h1", { base, head: head1, worktree: git.dir });
    maybeRequestAutoReview(store, repo, run1, true, false, at(1), root);

    await runReview([
      // Omitted invariantClass -> defaults to trust-boundary (never NULL).
      { severity: "HIGH", file: "src/math.ts", line: 1, scenario: "Division by zero returns NaN." },
      // Model claims 'functional' on a protected path -> stays trust-boundary.
      { severity: "HIGH", file: "src/billing/pay.ts", line: 1, scenario: "Rounding error in total.", invariantClass: "functional" },
      // Model claims 'functional' on an auth/approval scenario -> stays trust-boundary.
      { severity: "HIGH", file: "src/math.ts", line: 10, scenario: "Caller can bypass approval without password.", invariantClass: "functional" },
      // Even an ordinary-looking finding labeled 'functional' by a model stays trust-boundary (model cannot downgrade).
      { severity: "HIGH", file: "src/math.ts", line: 30, scenario: "Off-by-one when formatting display label.", invariantClass: "functional" },
    ]);

    const saved = findingsOfTask(store, "t-h1");
    expect(saved).toHaveLength(4);
    for (const one of saved) expect(one.invariantClass).toBe("trust-boundary");

    // Clean subsequent review with a real git diff + counted builder answers:
    // NO model-reported finding auto-closes; every protected finding moves only to proposed-close and keeps standing blocked.
    const revTask = buildReviewOf(store, run1)!.sentBackAs!;
    const head2 = git.commit({ "src/auth.ts": "v3\n", "src/billing/pay.ts": "v3\n", "src/math.ts": "v3\n" }, "r2");
    const { run: run2, scopeDigest: scope2 } = finishBuild(revTask, { base: head1, head: head2, worktree: git.dir });
    const revRef = store.lookupRef(revTask)!.id;
    attachFindings(store, revRef, run2, at(3));
    for (const f of findingsOfTask(store, revTask)) {
      saveFindingAnswer(store, run2, { key: "k", finding: f.id, answer: "fixed", detail: "Fixed in commit" }, at(3));
    }
    settleFindingAnswers(store, run2, git.dir, at(4));
    maybeRequestAutoReview(store, repo, run2, true, false, at(4), root);
    await runReview([]);

    const after = findingsOfTask(store, revTask);
    for (const tb of after) {
      expect(tb.state).toBe("accepted");
      expect(tb.closureState).toBe("proposed-close");
      expect(tb.verifiedSha).toBeNull();
    }
    const standing = candidateReviewStanding(store, run2, head2, scope2);
    expect(standing.passed).toBe(false);
    expect(standing.unresolvedBlockers).toHaveLength(4);
  });

  test("even a manually NULLed invariant_class row never auto-closes on clean review", () => {
    const world = makeWorld();
    const { store, fileTask, finishBuild } = world;
    const git = makeGitRepo({ "src/util.ts": "v1\n" });
    const base = git.head();
    const head1 = git.commit({ "src/util.ts": "v2\n" }, "r1");
    const head2 = git.commit({ "src/util.ts": "v3\n" }, "r2");
    fileTask("t-null-class");
    const { run: run1 } = finishBuild("t-null-class", { base, head: head1, worktree: git.dir });
    recordReviewFindings(store, {
      run: run1,
      taskId: "t-null-class",
      sentBackAs: null,
      high: [{ severity: "HIGH", file: "src/util.ts", line: 1, scenario: "Null class probe", invariantClass: "functional" }],
    }, at(1));
    const [f] = findingsOfTask(store, "t-null-class");
    // Simulate a corrupt/legacy row with NULL invariant_class.
    store.handle.prepare("UPDATE finding SET invariant_class = NULL WHERE id = ?").run(f!.id);
    const { run: run2 } = finishBuild("t-null-class", { base: head1, head: head2, worktree: git.dir });
    attachFindings(store, store.lookupRef("t-null-class")!.id, run2, at(2));
    saveFindingAnswer(store, run2, { key: "k", finding: f!.id, answer: "fixed", detail: "Changed util" }, at(2));
    settleFindingAnswers(store, run2, git.dir, at(3));
    reconcileVerifiedBlockersOnCleanReview(store, {
      taskId: "t-null-class",
      sourceRunId: run2,
      reviewerRunId: run2 + 10,
      reviewedHead: head2,
      currentHigh: [],
    }, at(4));
    expect(getFinding(store, f!.id)).toMatchObject({ state: "accepted", closureState: "proposed-close", invariantClass: "trust-boundary" });
  });
});

describe("Hole 2 — unreadable diff or missing revision fails closed", () => {
  test("unreadable checkout, missing/invalid revision, and untouched file are all refused; real diff (same or cited file) counts", () => {
    const store = openStore(":memory:");
    stores.push(store);
    store.createTask({ id: "t-h2", title: "Diff checks" }, T0);
    const taskRef = store.refFor(BUILT_IN, "t-h2").id;
    const legacy = { route: { routeDigest: "legacy", phase: "build" as const, provider: "claude", model: null, chosen: "legacy" as const } };
    const git = makeGitRepo({ "src/target.ts": "a\n", "src/helper.ts": "a\n", "src/other.ts": "a\n" });
    const shaA = git.head();
    const shaOnlyOther = git.commit({ "src/other.ts": "b\n" }, "unrelated");
    const shaHelper = git.commit({ "src/helper.ts": "b\n" }, "cross-file fix");
    const shaTarget = git.commit({ "src/target.ts": "b\n" }, "direct fix");

    let seq = 0;
    const probe = (opts: {
      findingRev: string | null;
      runHead: string;
      committed: boolean;
      worktree: string;
      citedFile?: string;
    }) => {
      seq++;
      const sent = sendFinding(store, {
        taskId: "t-h2",
        source: "build-review",
        by: "automatic review",
        summary: `defect ${seq}`,
        file: "src/target.ts",
        line: seq * 20,
        severity: "HIGH",
        revision: opts.findingRev,
        key: `build-review:${seq}:0`,
      }, T0);
      if (!sent.ok) throw Error(sent.message);
      if (opts.findingRev === null) {
        store.handle.prepare("UPDATE finding SET revision = NULL WHERE id = ?").run(sent.id);
      }
      const run = store.startRun({ taskRef, leaseId: `l-${seq}`, runner: "b", branch: "feat", worktree: opts.worktree, now: T0, ...legacy });
      attachFindings(store, taskRef, run, T0);
      saveFindingAnswer(store, run, {
        key: "k",
        finding: sent.id,
        answer: "fixed",
        detail: "Fixed it",
        ...(opts.citedFile === undefined ? {} : { file: opts.citedFile }),
      }, T0);
      store.recordOutcomeFacts(run, { headRevision: opts.runHead });
      store.finishRun(run, { outcome: opts.committed ? "built" : "no-change", committed: opts.committed, now: at(1) });
      settleFindingAnswers(store, run, opts.worktree, at(2));
      return getFinding(store, sent.id)!;
    };

    // 1. Nonexistent checkout -> unreadable diff MUST be refused (was counted in attempt 1).
    expect(probe({ findingRev: shaA, runHead: shaTarget, committed: true, worktree: "/nonexistent/checkout/for/rl1" }))
      .toMatchObject({ state: "open", answer: { state: "refused" } });
    // 2. Missing finding.revision -> refused.
    expect(probe({ findingRev: null, runHead: shaTarget, committed: true, worktree: git.dir }))
      .toMatchObject({ state: "open", answer: { state: "refused" } });
    // 3. Invalid finding.revision -> refused.
    expect(probe({ findingRev: "not-a-valid-sha", runHead: shaTarget, committed: true, worktree: git.dir }))
      .toMatchObject({ state: "open", answer: { state: "refused" } });
    // 4. Unrelated file changed, target untouched, no cited file -> refused.
    expect(probe({ findingRev: shaA, runHead: shaOnlyOther, committed: true, worktree: git.dir }))
      .toMatchObject({ state: "open", answer: { state: "refused" } });
    // 5. Cross-file fix citing a modified file -> counted.
    expect(probe({ findingRev: shaA, runHead: shaHelper, committed: true, worktree: git.dir, citedFile: "src/helper.ts" }))
      .toMatchObject({ state: "accepted", answer: { state: "counted", revision: shaHelper } });
    // 6. Direct fix modifying finding.file -> counted.
    expect(probe({ findingRev: shaA, runHead: shaTarget, committed: true, worktree: git.dir }))
      .toMatchObject({ state: "accepted", answer: { state: "counted", revision: shaTarget } });
  });
});

describe("Hole 3 — clean later review never closes an unanswered, rejected, or escalated finding", () => {
  test("open, rejected, with-person, and answerless-accepted functional findings all stay open/blocking across clean review", async () => {
    const world = makeWorld();
    const { store, repo, root, fileTask, finishBuild, runReview } = world;
    const git = makeGitRepo({ "src/calc.ts": "v1\n" });
    const base = git.head();
    const head1 = git.commit({ "src/calc.ts": "v2\n" }, "r1");

    fileTask("t-h3");
    const { run: run1 } = finishBuild("t-h3", { base, head: head1, worktree: git.dir });
    maybeRequestAutoReview(store, repo, run1, true, false, at(1), root);
    await runReview([
      { severity: "HIGH", file: "src/calc.ts", line: 1, scenario: "Open unanswered bug", invariantClass: "functional" },
      { severity: "HIGH", file: "src/calc.ts", line: 30, scenario: "Disagreed bug", invariantClass: "functional" },
      { severity: "HIGH", file: "src/calc.ts", line: 60, scenario: "Escalated bug", invariantClass: "functional" },
      { severity: "HIGH", file: "src/calc.ts", line: 90, scenario: "Tampered state without answer row", invariantClass: "functional" },
    ]);

    const revTask = buildReviewOf(store, run1)!.sentBackAs!;
    const all = findingsOfTask(store, revTask);
    const fOpen = all.find(f => f.summary.includes("Open unanswered"))!;
    const fRejected = all.find(f => f.summary.includes("Disagreed"))!;
    const fHeld = all.find(f => f.summary.includes("Escalated"))!;
    const fTampered = all.find(f => f.summary.includes("Tampered state"))!;

    const head2 = git.commit({ "src/calc.ts": "v3\n" }, "r2");
    const { run: run2, scopeDigest: scope2 } = finishBuild(revTask, { base: head1, head: head2, worktree: git.dir });
    attachFindings(store, store.lookupRef(revTask)!.id, run2, at(2));
    // fOpen gets NO reply at all.
    saveFindingAnswer(store, run2, { key: "k", finding: fRejected.id, answer: "disagree", file: "src/calc.ts", detail: "Not a bug" }, at(2));
    saveFindingAnswer(store, run2, { key: "k", finding: fHeld.id, answer: "question", detail: "Need spec" }, at(2));
    settleFindingAnswers(store, run2, git.dir, at(3));
    // Manually flip fTampered to 'accepted' WITHOUT a counted finding_answer row.
    store.handle.prepare("UPDATE finding SET state = 'accepted' WHERE id = ?").run(fTampered.id);

    maybeRequestAutoReview(store, repo, run2, true, false, at(3), root);
    await runReview([]); // Clean review omitting all 4 findings!

    expect(getFinding(store, fOpen.id)?.state).toBe("open");
    expect(getFinding(store, fRejected.id)?.state).toBe("rejected");
    expect(getFinding(store, fHeld.id)?.state).toBe("with-person");
    expect(getFinding(store, fTampered.id)?.state).toBe("accepted"); // Refused to close without counted answer row!

    const standing = candidateReviewStanding(store, run2, head2, scope2);
    expect(standing.passed).toBe(false);
    expect(standing.unresolvedBlockers).toHaveLength(4);
  });
});

describe("Hole 4 — repeated HIGH reuses the finding and records the new review identity (no phantom duplicate blockers)", () => {
  test("repeated authentication HIGH across rounds produces 1 finding, tracks both review_keys in finding_occurrence, and clears cleanly on bound closure", async () => {
    const world = makeWorld();
    const { store, repo, root, fileTask, finishBuild, runReview } = world;
    const git = makeGitRepo({ "src/auth.ts": "v1\n" });
    const base = git.head();
    const head1 = git.commit({ "src/auth.ts": "v2\n" }, "r1");

    fileTask("t-h4");
    const { run: run1 } = finishBuild("t-h4", { base, head: head1, worktree: git.dir });
    maybeRequestAutoReview(store, repo, run1, true, false, at(1), root);
    await runReview([{ severity: "HIGH", file: "src/auth.ts", line: 10, scenario: "Unauthenticated caller can read private records." }]);

    const rev1 = buildReviewOf(store, run1)!.sentBackAs!;
    const head2 = git.commit({ "src/auth.ts": "v3\n" }, "r2");
    const { run: run2 } = finishBuild(rev1, { base: head1, head: head2, worktree: git.dir });
    const [original] = findingsOfTask(store, rev1);
    attachFindings(store, store.lookupRef(rev1)!.id, run2, at(2));
    saveFindingAnswer(store, run2, { key: "k", finding: original!.id, answer: "fixed", detail: "Added session guard" }, at(2));
    settleFindingAnswers(store, run2, git.dir, at(3));

    // Round 2 raises the same auth HIGH again with drifted wording -> sends back (2nd and last auto send-back).
    maybeRequestAutoReview(store, repo, run2, true, false, at(3), root);
    await runReview([{ severity: "HIGH", file: "src/auth.ts", line: 12, scenario: "Missing auth check still exposes private records." }]);

    const rev2 = buildReviewOf(store, run2)!.sentBackAs!;
    const head3 = git.commit({ "src/auth.ts": "v4\n" }, "r3");
    const { run: run3, scopeDigest: scope3 } = finishBuild(rev2, { base: head2, head: head3, worktree: git.dir });
    // Round 3 raises the same auth HIGH a third time (send-backs exhausted -> stays on result).
    maybeRequestAutoReview(store, repo, run3, true, false, at(4), root);
    await runReview([{ severity: "HIGH", file: "src/auth.ts", line: 11, scenario: "Private records remain reachable without login." }]);

    const allFindings = findingsOfTask(store, rev2);
    expect(allFindings).toHaveLength(1);
    const finding = allFindings[0]!;
    expect(finding.id).toBe(original!.id);

    const occurrences = store.handle.prepare("SELECT review_key FROM finding_occurrence WHERE finding_id = ? ORDER BY review_key").all(finding.id)
      .map(r => String(r["review_key"]));
    expect(occurrences).toEqual([
      `build-review:${run1}:0`,
      `build-review:${run2}:0`,
      `build-review:${run3}:0`,
    ].sort());

    const beforeClose = candidateReviewStanding(store, run3, head3, scope3);
    expect(beforeClose.passed).toBe(false);
    expect(beforeClose.unresolvedBlockers).toHaveLength(1);
    expect(beforeClose.unresolvedBlockers[0]?.id).toBe(finding.id);

    // Bound human closure clears the single finding AND leaves ZERO phantom id: null blockers!
    expect(closeFinding(store, {
      id: finding.id,
      expectedRound: finding.rounds,
      runId: run3,
      head: head3,
      scopeDigest: scope3,
      by: "alex",
      note: "Verified route is intentionally public for health probe.",
    }, at(5))).toEqual({ ok: true });

    const afterClose = candidateReviewStanding(store, run3, head3, scope3);
    expect(afterClose.unresolvedBlockers).toEqual([]);
    expect(afterClose.passed).toBe(true);
  });

  test("conservative rollback projection on a clean later review also records finding_occurrence so closing clears standing cleanly", async () => {
    const world = makeWorld();
    const { store, repo, root, fileTask, finishBuild, runReview } = world;
    const git = makeGitRepo({ "src/auth.ts": "v1\n" });
    const base = git.head();
    const head1 = git.commit({ "src/auth.ts": "v2\n" }, "r1");
    fileTask("t-h4-proj");
    const { run: run1 } = finishBuild("t-h4-proj", { base, head: head1, worktree: git.dir });
    maybeRequestAutoReview(store, repo, run1, true, false, at(1), root);
    await runReview([{ severity: "HIGH", file: "src/auth.ts", line: 5, scenario: "Auth token bypass." }]);

    const rev1 = buildReviewOf(store, run1)!.sentBackAs!;
    const head2 = git.commit({ "src/auth.ts": "v3\n" }, "r2");
    const { run: run2, scopeDigest: scope2 } = finishBuild(rev1, { base: head1, head: head2, worktree: git.dir });
    const [finding] = findingsOfTask(store, rev1);
    attachFindings(store, store.lookupRef(rev1)!.id, run2, at(2));
    saveFindingAnswer(store, run2, { key: "k", finding: finding!.id, answer: "fixed", detail: "Fixed token verification" }, at(2));
    settleFindingAnswers(store, run2, git.dir, at(3));

    // Clean round-2 review leaves trust-boundary finding in proposed-close and projects it conservatively into build_review.findings_json.
    store.setPhaseTierAlternate("installation", "plan", "routine", "codex", "gpt-5.4", "alex", T0);
    maybeRequestAutoReview(store, repo, run2, true, false, at(3), root);
    await runReview([]);
    // Run the required independent final pass cleanly too so standing passes once the finding is closed.
    await runReview([]);

    // Old pre-v212 reader (`buildReviewOf`) sees the conservatively projected HIGH (fails closed!).
    expect(buildReviewOf(store, run2)?.high).toHaveLength(1);
    // New reader (`candidateReviewStanding`) still reports exactly 1 blocker (not 2!).
    const before = candidateReviewStanding(store, run2, head2, scope2);
    expect(before.unresolvedBlockers).toHaveLength(1);
    expect(before.unresolvedBlockers[0]?.id).toBe(finding!.id);

    // Bound human closure clears it cleanly with zero phantom blockers left behind from the projection.
    const latest = getFinding(store, finding!.id)!;
    expect(closeFinding(store, {
      id: latest.id,
      expectedRound: latest.rounds,
      runId: run2,
      head: head2,
      scopeDigest: scope2,
      by: "alex",
      note: "Verified fix in src/auth.ts.",
    }, at(4))).toEqual({ ok: true });
    expect(candidateReviewStanding(store, run2, head2, scope2)).toMatchObject({ passed: true, unresolvedBlockers: [] });
  });
});

describe("Hole 5 — historical HIGHs are preserved immediately on migration and backfilled durably on the production path", () => {
  test("v210 ancestral build_review HIGH with zero finding rows blocks descendant candidate before AND after production backfill", () => {
    const file = join(scratch("so-rl1-h5-"), "v210-history.db");
    const raw = new DatabaseSync(file);
    raw.exec(v210Schema());
    raw.exec("INSERT INTO schema_version (version) VALUES (210)");
    raw.prepare("INSERT INTO workspace_identity VALUES (1, ?, ?, ?)").run(randomUUID(), randomBytes(16).toString("hex"), T0.toISOString());
    raw.exec("INSERT INTO direct_chat_pi_import (outcome, file_sha256, threads, at) VALUES ('created', NULL, 0, '2026-12-09T00:00:00.000Z')");
    const head1 = "1".repeat(40);
    const head2 = "2".repeat(40);
    const scopeDigest = "d".repeat(64);
    raw.exec(`INSERT INTO task (id, title, state, created_at, updated_at) VALUES
      ('t-root', 'Root', 'done', '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z'),
      ('t-rev', 'Rev', 'done', '2026-12-09T00:05:00.000Z', '2026-12-09T00:05:00.000Z')`);
    raw.exec(`INSERT INTO task_ref (id, backend, external_id, repo, revision_of) VALUES
      (1, 'built-in', 't-root', '/repos/h5', NULL),
      (2, 'built-in', 't-rev', '/repos/h5', 't-root')`);
    raw.exec(`INSERT INTO run (id, task_ref, lease_id, runner, branch, worktree, role, provider, model, scope_digest, base_revision, head_revision, outcome, committed, started_at, finished_at) VALUES
      (10, 1, 'l1', 'w1', 'b1', '/wt1', 'builder', 'claude', 'sonnet', '${scopeDigest}', '${"0".repeat(40)}', '${head1}', 'built', 1, '2026-12-09T00:00:00.000Z', '2026-12-09T00:01:00.000Z'),
      (20, 2, 'l2', 'w1', 'b2', '/wt2', 'builder', 'claude', 'sonnet', '${scopeDigest}', '${head1}', '${head2}', 'built', 1, '2026-12-09T00:05:00.000Z', '2026-12-09T00:06:00.000Z')`);
    raw.exec(`INSERT INTO artifact (id, run, kind, key, sha256, bytes_stored, bytes_original, truncated, capture, capture_status, created_at) VALUES
      (1, 10, 'revision-brief', '10/revision-brief.md', '${"a".repeat(64)}', 10, 10, 0, 'revision-brief', 'ok', '2026-12-09T00:02:00.000Z')`);
    raw.exec("UPDATE task_ref SET revision_brief_artifact = 1 WHERE id = 2");
    // Root run had a HIGH finding in build_review ONLY (zero rows in `finding`). Descendant run had a clean review.
    raw.exec(`INSERT INTO build_review (run, task_id, repo, state, findings_json, sent_back_as, queued_at, finished_at) VALUES
      (10, 't-root', '/repos/h5', 'reviewed', '{"version":1,"findings":[{"severity":"HIGH","file":"src/auth.ts","line":7,"scenario":"Historical auth leak"}]}', 't-rev', '2026-12-09T00:01:00.000Z', '2026-12-09T00:02:00.000Z'),
      (20, 't-rev', '/repos/h5', 'reviewed', '{"version":1,"findings":[]}', NULL, '2026-12-09T00:06:00.000Z', '2026-12-09T00:07:00.000Z')`);
    const beforeHistory = historySnapshot(raw);
    raw.close();

    // Migrate v210 -> v212. Update rehearsal `changedHistory` must stay empty (migration inserts 0 rows into `finding`).
    const store = openStore(file);
    stores.push(store);
    expect(changedHistory(store.handle as unknown as DatabaseSync, beforeHistory)).toEqual([]);
    expect(store.handle.prepare("SELECT COUNT(*) AS n FROM finding").get()?.["n"]).toBe(0);

    // Immediately after migration (before backfill runs), descendant standing MUST STILL see the ancestral HIGH!
    const beforeBackfill = candidateReviewStanding(store, 20, head2, scopeDigest);
    expect(beforeBackfill.passed).toBe(false);
    expect(beforeBackfill.unresolvedBlockers).toHaveLength(1);
    expect(beforeBackfill.unresolvedBlockers[0]).toMatchObject({
      id: null,
      sourceKey: "build-review:10:0",
      sourceRun: 10,
      summary: "Historical auth leak",
    });

    // Production worker hook (`startReviewSlots.start`) runs durable backfill automatically.
    const slots = startReviewSlots(store);
    slots.start({
      runner: "w1",
      token: "tok",
      repos: ["/repos/h5"],
      root: scratch("so-rl1-h5-ev-"),
      clock: () => at(10),
    });
    expect(backfillReviewFindings(store, at(10))).toBe(0); // Idempotent no-op after worker backfill.

    const materialized = findingsOfTask(store, "t-rev");
    expect(materialized).toHaveLength(1);
    expect(materialized[0]).toMatchObject({
      source: "build-review",
      sourceRun: 10,
      tier: "blocker",
      invariantClass: "trust-boundary",
      summary: "Historical auth leak",
    });

    const afterBackfill = candidateReviewStanding(store, 20, head2, scopeDigest);
    expect(afterBackfill.passed).toBe(false);
    expect(afterBackfill.unresolvedBlockers).toHaveLength(1);
    expect(afterBackfill.unresolvedBlockers[0]?.id).toBe(materialized[0]!.id);

    // Bound human closure of the backfilled finding clears descendant standing cleanly.
    expect(closeFinding(store, {
      id: materialized[0]!.id,
      expectedRound: materialized[0]!.rounds,
      runId: 20,
      head: head2,
      scopeDigest,
      by: "alex",
      note: "Verified fixed on descendant commit.",
    }, at(11))).toEqual({ ok: true });
    expect(candidateReviewStanding(store, 20, head2, scopeDigest)).toMatchObject({ passed: true, unresolvedBlockers: [] });
  });
});

describe("Hole 6 — candidateReviewStanding validates exact head and scopeDigest (never manufacturing either)", () => {
  test("rejects wrong head, wrong scope, missing scope, stale review_pass head/scope, and legacy build_review fallback mismatch", async () => {
    const world = makeWorld();
    const { store, repo, root, fileTask, finishBuild, runReview } = world;
    const git = makeGitRepo({ "src/ok.ts": "v1\n" });
    const base = git.head();
    const head1 = git.commit({ "src/ok.ts": "v2\n" }, "clean");
    const otherHead = "f".repeat(40);

    fileTask("t-h6");
    const { run, scopeDigest } = finishBuild("t-h6", { base, head: head1, worktree: git.dir });
    maybeRequestAutoReview(store, repo, run, true, false, at(1), root);
    await runReview([]);

    // Exact match passes.
    expect(candidateReviewStanding(store, run, head1, scopeDigest)).toMatchObject({ passed: true, mismatchReason: null });

    // Caller head / scope mismatches fail closed.
    expect(candidateReviewStanding(store, run, otherHead, scopeDigest)).toMatchObject({ passed: false, mismatchReason: "run-head-mismatch" });
    expect(candidateReviewStanding(store, run, head1, "wrong-scope")).toMatchObject({ passed: false, mismatchReason: "run-scope-mismatch" });
    expect(candidateReviewStanding(store, run, head1, null)).toMatchObject({ passed: false, mismatchReason: "missing-scope" });

    // Mismatched review_pass.reviewed_head fails closed.
    store.handle.prepare("UPDATE review_pass SET reviewed_head = ? WHERE source_run = ?").run(otherHead, run);
    expect(candidateReviewStanding(store, run, head1, scopeDigest)).toMatchObject({ passed: false, mismatchReason: "reviewed-head-mismatch" });
    store.handle.prepare("UPDATE review_pass SET reviewed_head = ? WHERE source_run = ?").run(head1, run);

    // Mismatched or NULL review_pass.scope_digest fails closed.
    store.handle.prepare("UPDATE review_pass SET scope_digest = 'other-scope' WHERE source_run = ?").run(run);
    expect(candidateReviewStanding(store, run, head1, scopeDigest)).toMatchObject({ passed: false, mismatchReason: "reviewed-scope-mismatch" });
    store.handle.prepare("UPDATE review_pass SET scope_digest = NULL WHERE source_run = ?").run(run);
    expect(candidateReviewStanding(store, run, head1, scopeDigest)).toMatchObject({ passed: false, mismatchReason: "reviewed-scope-mismatch" });
    store.handle.prepare("UPDATE review_pass SET scope_digest = ? WHERE source_run = ?").run(scopeDigest, run);

    // Required final pass pending / not-reviewed blocks both standing and finishAutomatically (notGreenReason).
    setOwnerMode(store, "fast", "alex", T0);
    store.handle.prepare(`INSERT INTO review_pass (source_run, task_id, repo, pass_kind, pass_mode, state, base_head, reviewed_head, scope_digest, queued_at)
      VALUES (?, 't-h6', ?, 'final', 'full', 'pending', ?, ?, ?, ?)`).run(run, repo, base, head1, scopeDigest, at(2).toISOString());
    expect(candidateReviewStanding(store, run, head1, scopeDigest)).toMatchObject({ passed: false, finalPassBlocker: "pending" });
    const snap = assignmentOf(store, "t-h6", at(3), { principal: "operator", repos: [repo] }, root)!;
    expect(snap.readiness?.blockers.map(b => b.key)).toContain("review-final");
    expect(snap.receipt).not.toBeNull();
    expect(finishAutomatically(store, "t-h6", snap.receipt!.digest, at(3), root)).toMatchObject({ ok: false, reason: "not-ready" });
    // Remove review_pass rows to test legacy build_review fallback: STILL rejects wrong head and wrong scope!
    store.handle.prepare("DELETE FROM review_pass WHERE source_run = ?").run(run);
    expect(candidateReviewStanding(store, run, head1, scopeDigest)).toMatchObject({ passed: true });
    expect(candidateReviewStanding(store, run, otherHead, scopeDigest)).toMatchObject({ passed: false, mismatchReason: "run-head-mismatch" });
    expect(candidateReviewStanding(store, run, head1, "wrong-scope")).toMatchObject({ passed: false, mismatchReason: "run-scope-mismatch" });
  });
});

describe("Hole 7 — CLI finding close never fills bindings from live state", () => {
  test("requires explicit --round and (for review findings) exact --run, --head, --scope-digest; rejects stale round", async () => {
    const world = makeWorld();
    const { db, store, repo, root, token, fileTask, finishBuild, runReview } = world;
    const git = makeGitRepo({ "src/auth.ts": "v1\n" });
    const base = git.head();
    const head1 = git.commit({ "src/auth.ts": "v2\n" }, "r1");
    fileTask("t-h7");
    const { run: run1, scopeDigest } = finishBuild("t-h7", { base, head: head1, worktree: git.dir });
    maybeRequestAutoReview(store, repo, run1, true, false, at(1), root);
    await runReview([{ severity: "HIGH", file: "src/auth.ts", line: 5, scenario: "CLI close binding check." }]);

    const [finding] = findingsOfTask(store, "t-h7");
    expect(finding).toBeDefined();
    // Advance finding to round 2 so a stale round-1 CLI invocation can be tested too.
    store.handle.prepare("UPDATE finding SET state = 'rejected' WHERE id = ?").run(finding!.id);
    expect(resendFinding(store, finding!.id, at(2))).toMatchObject({ ok: true, round: 2 });

    const cli = async (...argv: string[]) => {
      const lines: string[] = [];
      const code = await runOperate(argv[0]!, [...argv.slice(1), "--db", db, "--json"], line => lines.push(line), { databaseFile: db, now: at(3) });
      return { code, body: JSON.parse(lines.at(-1) ?? "{}") as Record<string, unknown> };
    };
    const as = ["--as", "alex", "--token", token];
    const id = String(finding!.id);

    // `finding show` prints the exact binding tuple, and task-view-data exposes the same binding to the web Close form.
    const shown = await cli("finding", "show", id);
    expect(shown.body["binding"]).toEqual({ round: 2, run: run1, head: head1, scopeDigest });
    const webData = followThroughData(store, root, "t-h7", "/t/t-h7", true, at(3));
    expect(webData.findings?.items[0]).toMatchObject({ id: finding!.id, round: 2, runId: run1, head: head1, scopeDigest, canClose: true });

    // Omitting --round is refused as usage (never filled from live finding.rounds).
    expect((await cli("finding", "close", id, "--note", "skip round", ...as)).code).toBe(2);
    // Omitting --run/--head/--scope-digest on a review finding is refused (never filled from live DB).
    expect((await cli("finding", "close", id, "--round", "2", "--note", "unbound", ...as)).body).toMatchObject({ ok: false, reason: "refused" });
    // Stale round 1 (prepared before resend) is refused even with valid run/head/scope.
    expect((await cli("finding", "close", id, "--round", "1", "--run", String(run1), "--head", head1, "--scope-digest", scopeDigest, "--note", "stale", ...as)).body)
      .toMatchObject({ ok: false, reason: "refused" });
    // Wrong head or wrong scope is refused.
    expect((await cli("finding", "close", id, "--round", "2", "--run", String(run1), "--head", "e".repeat(40), "--scope-digest", scopeDigest, "--note", "wrong head", ...as)).body)
      .toMatchObject({ ok: false, reason: "refused" });
    expect((await cli("finding", "close", id, "--round", "2", "--run", String(run1), "--head", head1, "--scope-digest", "wrong-scope", "--note", "wrong scope", ...as)).body)
      .toMatchObject({ ok: false, reason: "refused" });
    expect(getFinding(store, finding!.id)?.state).toBe("open");

    // Exact reviewed tuple closes atomically and stamps waiver binding.
    expect((await cli("finding", "close", id, "--round", "2", "--run", String(run1), "--head", head1, "--scope-digest", scopeDigest, "--note", "verified safe", ...as)).body)
      .toMatchObject({ ok: true, closedBy: "alex" });
    expect(getFinding(store, finding!.id)).toMatchObject({
      state: "closed",
      closedBy: "alex",
      waivedRun: run1,
      waivedHead: head1,
      waivedScopeDigest: scopeDigest,
    });
  });
});

describe("HandoffResult.findingReplies — untrusted builder reply channel", () => {
  test("followBuiltRun ingests HandoffResult.findingReplies, verifies against real git diff, escalates question, and never closes blockers", async () => {
    const world = makeWorld();
    const { store, repo, root, fileTask, finishBuild, runReview } = world;
    const git = makeGitRepo({ "src/a.ts": "v1\n", "src/b.ts": "v1\n", "src/c.ts": "v1\n" });
    const base = git.head();
    const head1 = git.commit({ "src/a.ts": "v2\n" }, "r1");
    fileTask("t-h8");
    const { run: run1 } = finishBuild("t-h8", { base, head: head1, worktree: git.dir });
    maybeRequestAutoReview(store, repo, run1, true, false, at(1), root);
    await runReview([
      { severity: "HIGH", file: "src/a.ts", line: 1, scenario: "Real diff reply test", invariantClass: "functional" },
      { severity: "HIGH", file: "src/b.ts", line: 1, scenario: "Fake reply without diff", invariantClass: "functional" },
      { severity: "HIGH", file: "src/c.ts", line: 1, scenario: "Ambiguous spec question", invariantClass: "functional" },
    ]);

    const revTask = buildReviewOf(store, run1)!.sentBackAs!;
    const all = findingsOfTask(store, revTask);
    const fReal = all.find(f => f.file === "src/a.ts")!;
    const fFake = all.find(f => f.file === "src/b.ts")!;
    const fQuestion = all.find(f => f.file === "src/c.ts")!;

    // Commit changes ONLY src/a.ts (leaves src/b.ts untouched!).
    const head2 = git.commit({ "src/a.ts": "v3\n" }, "fix a only");
    const { run: run2, scopeDigest: scope2 } = finishBuild(revTask, {
      base: head1,
      head: head2,
      worktree: git.dir,
      handoffResult: {
        outcome: "succeeded",
        conclusion: "Answered findings",
        changes: [{ path: "src/a.ts", summary: "Updated src/a.ts" }],
        verification: [{ command: "npm test", status: "passed", logRef: "check.txt" }],
        decisions: [],
        assumptions: [],
        notDone: [],
        risks: [],
        followUps: [],
        artifacts: [],
        head: { branch: `so/${revTask}`, sha: head2 },
        findingReplies: [
          { findingId: fReal.id, reply: "fixed", sha: head2, reason: "Updated src/a.ts" },
          { findingId: fFake.id, reply: "fixed", sha: head2, reason: "Claimed fixed without changing src/b.ts" },
          { findingId: fQuestion.id, reply: "question", reason: "Should src/c.ts reject empty strings?" },
        ],
      },
    });
    attachFindings(store, store.lookupRef(revTask)!.id, run2, at(2));

    // Production settlement hook: ingests HandoffResult.findingReplies and verifies against real git diff.
    followBuiltRun(store, repo, root, run2, git.dir, at(3));

    // fReal: counted as accepted, STILL NOT closed by builder text alone!
    expect(getFinding(store, fReal.id)).toMatchObject({ state: "accepted", answer: { state: "counted", revision: head2 } });
    // fFake: refused because src/b.ts was not modified in head1..head2!
    expect(getFinding(store, fFake.id)).toMatchObject({ state: "open", answer: { state: "refused" } });
    // fQuestion: escalated immediately to with-person!
    expect(getFinding(store, fQuestion.id)).toMatchObject({ state: "with-person", escalation: "person" });

    // Builder replies alone NEVER clear candidate standing!
    const standing = candidateReviewStanding(store, run2, head2, scope2);
    expect(standing.passed).toBe(false);
    expect(standing.unresolvedBlockers).toHaveLength(3);
  });
});

describe("Codex rl1full BLOCKERs 1-6 and follow-ups 7-9", () => {
  test("BLOCKER 1 — model 'functional' label never downgrades or authorizes auto-closure (including invoices.ts cross-customer IDOR)", async () => {
    const world = makeWorld();
    const { store, repo, root, fileTask, finishBuild, runReview } = world;
    const git = makeGitRepo({ "src/api/invoices.ts": "v1\n", "src/math.ts": "v1\n" });
    const base = git.head();
    const head1 = git.commit({ "src/api/invoices.ts": "v2\n", "src/math.ts": "v2\n" }, "r1");

    fileTask("t-b1", "Expose invoice list", ["src/api/invoices.ts", "src/math.ts"]);
    const { run: run1 } = finishBuild("t-b1", { base, head: head1, worktree: git.dir });
    maybeRequestAutoReview(store, repo, run1, true, false, at(1), root);
    await runReview([
      { severity: "HIGH", file: "src/api/invoices.ts", line: 1, scenario: "Changing customerId returns another customer's invoices.", invariantClass: "functional" },
      { severity: "HIGH", file: "src/math.ts", line: 1, scenario: "Off-by-one when formatting display label.", invariantClass: "functional" },
    ]);

    const revTask = buildReviewOf(store, run1)!.sentBackAs!;
    const saved = findingsOfTask(store, revTask);
    expect(saved).toHaveLength(2);
    // Model labels can NEVER downgrade a finding to functional: both remain protected (trust-boundary).
    for (const one of saved) expect(one.invariantClass).toBe("trust-boundary");

    const head2 = git.commit({ "src/api/invoices.ts": "v3\n", "src/math.ts": "v3\n" }, "r2");
    const { run: run2, scopeDigest: scope2 } = finishBuild(revTask, { base: head1, head: head2, worktree: git.dir });
    attachFindings(store, store.lookupRef(revTask)!.id, run2, at(2));
    for (const f of saved) {
      saveFindingAnswer(store, run2, { key: "k", finding: f.id, answer: "fixed", detail: "Fixed in commit" }, at(2));
    }
    settleFindingAnswers(store, run2, git.dir, at(3));
    maybeRequestAutoReview(store, repo, run2, true, false, at(3), root);
    await runReview([]);

    // Neither finding auto-closed: protected findings stay blocking until a person closes them.
    for (const f of findingsOfTask(store, revTask)) {
      expect(f.state).toBe("accepted");
      expect(f.closureState).toBe("proposed-close");
      expect(f.verifiedSha).toBeNull();
    }
    const standing = candidateReviewStanding(store, run2, head2, scope2);
    expect(standing.passed).toBe(false);
    expect(standing.unresolvedBlockers).toHaveLength(2);

    // Even a host-classified functional label NEVER downgrades billing/API/cross-customer/data-access findings.
    const hostSecurity = sendFinding(store, {
      taskId: revTask,
      source: "build-review",
      by: "automatic review",
      summary: "Changing customerId returns another customer's invoices.",
      file: "src/api/invoices.ts",
      line: 25,
      severity: "HIGH",
      tier: "blocker",
      invariantClass: "functional",
      invariantClassOrigin: "host",
      run: run2,
      revision: head2,
      key: `build-review:${run2}:host-probe`,
    }, at(4));
    if (!hostSecurity.ok) throw new Error(hostSecurity.message);
    expect(getFinding(store, hostSecurity.id)?.invariantClass).toBe("trust-boundary");
  });

  test("BLOCKER 2 — automatic closure requires counted answer on exact reviewed head AND passing review_check_receipt", async () => {
    const world = makeWorld();
    const { store, repo, root, fileTask, finishBuild, runReview } = world;
    const git = makeGitRepo({ "src/calc.ts": "export const x = 1;\n" });
    const base = git.head();
    const headA = git.commit({ "src/calc.ts": "export const x = 2;\n" }, "a");
    const headB = git.commit({ "src/calc.ts": "export const x = 3;\n" }, "b");
    const headC = git.commit({ "src/calc.ts": "export const x = 3; // comment\n" }, "c");

    fileTask("t-b2", "Fix calculation");
    const { run: runA } = finishBuild("t-b2", { base, head: headA, worktree: git.dir });
    const sent = sendFinding(store, {
      taskId: "t-b2",
      source: "build-review",
      by: "automatic review",
      summary: "Off-by-one when formatting display label.",
      file: "src/calc.ts",
      line: 1,
      severity: "HIGH",
      tier: "blocker",
      invariantClass: "functional",
      invariantClassOrigin: "host",
      run: runA,
      revision: headA,
      key: `build-review:${runA}:0`,
    }, at(1));
    if (!sent.ok) throw new Error(sent.message);
    expect(getFinding(store, sent.id)?.invariantClass).toBe("functional");

    // Count answer at headB.
    const { run: runB, scopeDigest: scopeB } = finishBuild("t-b2", { base: headA, head: headB, worktree: git.dir });
    attachFindings(store, store.lookupRef("t-b2")!.id, runB, at(2));
    saveFindingAnswer(store, runB, { key: "k", finding: sent.id, answer: "fixed", detail: "Updated calc" }, at(2));
    settleFindingAnswers(store, runB, git.dir, at(3));
    expect(getFinding(store, sent.id)?.state).toBe("accepted");

    // Probe 1 (Codex's exact probe): review at headC with ZERO review_check_receipts and answer only on headB (not headC).
    const { run: runC, scopeDigest: scopeC } = finishBuild("t-b2", { base: headB, head: headC, worktree: git.dir });
    maybeRequestAutoReview(store, repo, runC, true, false, at(4), root);
    await runReview([]);
    expect(getFinding(store, sent.id)).toMatchObject({ state: "accepted", closureState: "proposed-close", verifiedSha: null });
    expect(candidateReviewStanding(store, runC, headC, scopeC)).toMatchObject({ passed: false });

    // Probe 2: review at exact headB with ZERO review_check_receipts -> STILL stays proposed-close!
    maybeRequestAutoReview(store, repo, runB, true, false, at(5), root);
    await runReview([]);
    expect(getFinding(store, sent.id)).toMatchObject({ state: "accepted", closureState: "proposed-close", verifiedSha: null });
    expect(candidateReviewStanding(store, runB, headB, scopeB)).toMatchObject({ passed: false });

    // Probe 3 (B4): even with counted exact-head answer + matching pass + passing broker receipt,
    // omitting an explicit `propose-close` for THIS finding (or proposing close for a different finding,
    // citing an invalid receiptId, or conflicting with `keep-open`) MUST leave it blocking!
    const revRunB = buildReviewOf(store, runB)!.reviewerRun!;
    const receiptB = Number(store.handle.prepare(`INSERT INTO review_check_receipt (
      reviewer_run, source_run, head, command_id, approval_digest, targets_json, status, exit_code, timed_out, at
    ) VALUES (?, ?, ?, 'quick', 'appr-b', '[]', 'passed', 0, 0, ?)`).run(revRunB, runB, headB, at(6).toISOString()).lastInsertRowid);

    // 3a. Omitted resolution -> MUST NOT auto-close (stays accepted / blocking).
    reconcileVerifiedBlockersOnCleanReview(store, {
      taskId: "t-b2",
      sourceRunId: runB,
      reviewerRunId: revRunB,
      reviewedHead: headB,
      scopeDigest: scopeB,
      currentHigh: [],
    }, at(6));
    expect(getFinding(store, sent.id)).toMatchObject({ state: "accepted", closureState: "proposed-close", verifiedSha: null });
    expect(candidateReviewStanding(store, runB, headB, scopeB)).toMatchObject({ passed: false });

    // 3b. Propose-close for a different findingId -> MUST NOT close `sent.id`.
    reconcileVerifiedBlockersOnCleanReview(store, {
      taskId: "t-b2",
      sourceRunId: runB,
      reviewerRunId: revRunB,
      reviewedHead: headB,
      scopeDigest: scopeB,
      currentHigh: [],
      resolutions: [{ findingId: sent.id + 999, proposal: "propose-close", note: "Wrong finding", receiptId: receiptB }],
    }, at(6));
    expect(getFinding(store, sent.id)).toMatchObject({ state: "accepted", verifiedSha: null });

    // 3c. Multipart conflict (`keep-open` + `propose-close` for same finding) -> `keep-open` wins, stays blocking.
    reconcileVerifiedBlockersOnCleanReview(store, {
      taskId: "t-b2",
      sourceRunId: runB,
      reviewerRunId: revRunB,
      reviewedHead: headB,
      scopeDigest: scopeB,
      currentHigh: [],
      resolutions: [
        { findingId: sent.id, proposal: "keep-open", note: "Still broken in part 1" },
        { findingId: sent.id, proposal: "propose-close", note: "Looks fine in part 2", receiptId: receiptB },
      ],
    }, at(6));
    expect(getFinding(store, sent.id)).toMatchObject({ state: "accepted", verifiedSha: null });

    // 3d. Explicit `propose-close` citing a non-existent receiptId -> MUST NOT fall back to defaultPassingReceiptId.
    reconcileVerifiedBlockersOnCleanReview(store, {
      taskId: "t-b2",
      sourceRunId: runB,
      reviewerRunId: revRunB,
      reviewedHead: headB,
      scopeDigest: scopeB,
      currentHigh: [],
      resolutions: [{ findingId: sent.id, proposal: "propose-close", note: "Bad receipt ref", receiptId: receiptB + 999 }],
    }, at(6));
    expect(getFinding(store, sent.id)).toMatchObject({ state: "accepted", verifiedSha: null });

    // 3e. Explicit `propose-close` for THIS finding + exact-head answer + matching pass + valid passing receipt -> auto-closes cleanly!
    reconcileVerifiedBlockersOnCleanReview(store, {
      taskId: "t-b2",
      sourceRunId: runB,
      reviewerRunId: revRunB,
      reviewedHead: headB,
      scopeDigest: scopeB,
      currentHigh: [],
      resolutions: [{ findingId: sent.id, proposal: "propose-close", note: "Verified fixed on headB.", receiptId: receiptB }],
    }, at(6));
    expect(getFinding(store, sent.id)).toMatchObject({ state: "closed", closureState: null, verifiedSha: headB, verifiedByRun: revRunB });
    expect(candidateReviewStanding(store, runB, headB, scopeB)).toMatchObject({ passed: true, unresolvedBlockers: [] });

    // Probe 4 (B4 residual): a closure carried to a new head needs the same explicit proposal and receipt check.
    const revRunC = buildReviewOf(store, runC)!.reviewerRun!;
    const receiptC = Number(store.handle.prepare(`INSERT INTO review_check_receipt (
      reviewer_run, source_run, head, command_id, approval_digest, targets_json, status, exit_code, timed_out, at
    ) VALUES (?, ?, ?, 'quick', 'appr-c', '[]', 'passed', 0, 0, ?)`).run(revRunC, runC, headC, at(7).toISOString()).lastInsertRowid);
    const reviewC = (resolutions?: { findingId: number; proposal: "propose-close" | "keep-open"; note: string; receiptId?: number }[]) =>
      reconcileVerifiedBlockersOnCleanReview(store, {
        taskId: "t-b2", sourceRunId: runC, reviewerRunId: revRunC, reviewedHead: headC, scopeDigest: scopeC, currentHigh: [],
        ...(resolutions === undefined ? {} : { resolutions }),
      }, at(7));
    // 4a. Omitted proposal -> the closure is NOT re-verified on headC.
    reviewC();
    expect(getFinding(store, sent.id)).toMatchObject({ state: "closed", verifiedSha: headB });
    // 4b. propose-close citing a receipt that doesn't exist -> still not re-verified (no fallback receipt).
    reviewC([{ findingId: sent.id, proposal: "propose-close", note: "Bad receipt", receiptId: receiptC + 999 }]);
    expect(getFinding(store, sent.id)).toMatchObject({ state: "closed", verifiedSha: headB });
    // 4c. Explicit propose-close with this head's passing receipt -> re-verified on headC.
    reviewC([{ findingId: sent.id, proposal: "propose-close", note: "Still fixed on headC.", receiptId: receiptC }]);
    expect(getFinding(store, sent.id)).toMatchObject({ state: "closed", verifiedSha: headC, verifiedByRun: revRunC });
  });

  test("BLOCKER 3 & Hole 6 — verified closure NEVER carries to another head or another scope (no verifiedByRun < runId shortcut)", async () => {
    const world = makeWorld();
    const { store, repo, root, fileTask, finishBuild, runReview } = world;
    const git = makeGitRepo({ "src/calc.ts": "v1\n" });
    const base = git.head();
    const headA = git.commit({ "src/calc.ts": "v2\n" }, "a");
    const headB = git.commit({ "src/calc.ts": "v3\n" }, "b-reverts-fix");

    fileTask("t-b3", "Fix calc");
    const { run: runA, scopeDigest: scopeA } = finishBuild("t-b3", { base, head: headA, worktree: git.dir });
    const sent = sendFinding(store, {
      taskId: "t-b3",
      source: "build-review",
      by: "automatic review",
      summary: "Off-by-one when formatting display label.",
      file: "src/calc.ts",
      line: 1,
      severity: "HIGH",
      tier: "blocker",
      invariantClass: "functional",
      run: runA,
      revision: base,
      key: `build-review:${runA}:0`,
    }, at(1));
    if (!sent.ok) throw new Error(sent.message);
    store.handle.prepare("UPDATE finding SET invariant_class = 'functional' WHERE id = ?").run(sent.id);

    // Run A gets a clean review and a verified closure on (headA, scopeA) with reviewerRun < runB.
    maybeRequestAutoReview(store, repo, runA, true, false, at(1), root);
    await runReview([]);
    const revRunA = buildReviewOf(store, runA)!.reviewerRun!;
    const receiptA = Number(store.handle.prepare(`INSERT INTO review_check_receipt (
      reviewer_run, source_run, head, command_id, approval_digest, targets_json, status, exit_code, timed_out, at
    ) VALUES (?, ?, ?, 'quick', 'appr-a', '[]', 'passed', 0, 0, ?)`).run(revRunA, runA, headA, at(2).toISOString()).lastInsertRowid);
    store.handle.prepare("UPDATE finding SET state = 'closed', closure_state = NULL, verified_sha = ?, verified_by_run = ?, closed_by = 'automatic review', closed_note = 'verified', closed_at = ? WHERE id = ?")
      .run(headA, revRunA, at(2).toISOString(), sent.id);
    store.handle.prepare(`INSERT INTO finding_event (finding_id, actor_kind, run_id, round, kind, sha, receipt_id, verdict, at)
      VALUES (?, 'reviewer', ?, 1, 'closed', ?, ?, ?, ?)`).run(sent.id, revRunA, headA, receiptA, scopeA, at(2).toISOString());

    // Exact (headA, scopeA) passes.
    expect(candidateReviewStanding(store, runA, headA, scopeA)).toMatchObject({ passed: true, unresolvedBlockers: [] });

    // Candidate B on a DIFFERENT head (headB) with runB > revRunA and clean review (no receipt on headB):
    // MUST NOT inherit verified closure from headA!
    const { run: runB } = finishBuild("t-b3", { base: headA, head: headB, worktree: git.dir });
    maybeRequestAutoReview(store, repo, runB, true, false, at(3), root);
    await runReview([]);
    expect(revRunA).toBeLessThan(runB);
    const standingDiffHead = candidateReviewStanding(store, runB, headB, scopeA);
    expect(standingDiffHead.passed).toBe(false);
    expect(standingDiffHead.unresolvedBlockers.map(b => b.id)).toContain(sent.id);

    // Candidate C on the SAME headA but a DIFFERENT scope digest: MUST NOT inherit verified closure from scopeA!
    propose(store, {
      taskId: "t-b3",
      goal: "Changed scope after verification",
      acceptance: [{ id: "c1", statement: "Checks pass", how: null, evidence: ["check"] }],
      now: at(4),
    });
    const scopeC = store.getScope("t-b3")!.digest;
    expect(scopeC).not.toBe(scopeA);
    expect(approve(store, "t-b3", "alex", at(4), scopeC, world.token)).toMatchObject({ ok: true });
    const { run: runC } = finishBuild("t-b3", { base, head: headA, worktree: git.dir });
    maybeRequestAutoReview(store, repo, runC, true, false, at(4), root);
    await runReview([]);
    const standingDiffScope = candidateReviewStanding(store, runC, headA, scopeC);
    expect(standingDiffScope.passed).toBe(false);
    expect(standingDiffScope.unresolvedBlockers.map(b => b.id)).toContain(sent.id);
  });

  test("BLOCKER 4 — manual completion, Work readiness, and deployment enforce complete standing (mismatched head/scope blocks all gates)", async () => {
    const world = makeWorld();
    const { store, repo, root, token, fileTask, finishBuild, runReview } = world;
    const git = makeGitRepo({ "src/ok.ts": "v1\n" });
    const base = git.head();
    const head1 = git.commit({ "src/ok.ts": "v2\n" }, "clean");
    const wrongHead = "e".repeat(40);

    fileTask("t-b4", "Clean feature");
    const { run, scopeDigest } = finishBuild("t-b4", { base, head: head1, worktree: git.dir });
    maybeRequestAutoReview(store, repo, run, true, false, at(1), root);
    await runReview([]);

    // Corrupt review_pass.reviewed_head (primary pass reviewed wrong commit, 0 HIGHs).
    store.handle.prepare("UPDATE review_pass SET reviewed_head = ? WHERE source_run = ?").run(wrongHead, run);
    expect(candidateReviewStanding(store, run, head1, scopeDigest)).toMatchObject({ passed: false, mismatchReason: "reviewed-head-mismatch" });

    // 1. assignmentOf readiness MUST carry a blocker (not empty!).
    const snap = assignmentOf(store, "t-b4", at(2), { principal: "operator", repos: [repo] }, root)!;
    expect(snap.readiness?.blockers.length).toBeGreaterThan(0);

    // 2. Work index MUST report the same blocker (Needs you, not Ready).
    const page = workIndexPage(store, at(2), { principal: "operator", repos: [repo] }, { root });
    const item = page.items.find(one => one.rootId === "t-b4");
    expect(item?.status.label).not.toBe("Ready");

    // 3. Manual completion MUST refuse.
    const verified = verifyApproverByPassword(store, "alex", token, [repo]);
    if (!verified.ok) throw new Error("approver fixture");
    const manual = checkAssignmentAsOperator(store, "t-b4", snap.receipt!.digest, verified.who, at(2), root);
    expect(manual).toMatchObject({ ok: false, reason: "not-ready" });

    // 4. Even if completion was recorded earlier before review_pass drifted, deploymentCandidate MUST refuse!
    store.handle.prepare("UPDATE review_pass SET reviewed_head = ? WHERE source_run = ?").run(head1, run);
    const greenSnap = assignmentOf(store, "t-b4", at(2), { principal: "operator", repos: [repo] }, root)!;
    expect(checkAssignmentAsOperator(store, "t-b4", greenSnap.receipt!.digest, verified.who, at(2), root)).toMatchObject({ ok: true });
    store.handle.prepare("UPDATE review_pass SET scope_digest = 'other-scope' WHERE source_run = ?").run(run);
    expect(() => deploymentCandidate(store, { runId: run, head: head1, evidenceRoot: root, now: at(3) }, {
      assignmentOf,
      verificationEvidence,
      installedScope,
      installedStanding: { candidateReviewStanding, reviewStandingBlockers },
    })).toThrow(/isn't ready to deploy/i);

    // 5. Review-disabled work (no review pass, no blockers) still completes manually and deploys cleanly.
    fileTask("t-b4-norev", "Review disabled feature");
    const { run: noRevRun } = finishBuild("t-b4-norev", { base, head: head1, worktree: git.dir });
    const noRevSnap = assignmentOf(store, "t-b4-norev", at(4), { principal: "operator", repos: [repo] }, root)!;
    expect(noRevSnap.readiness?.blockers).toEqual([]);
    expect(checkAssignmentAsOperator(store, "t-b4-norev", noRevSnap.receipt!.digest, verified.who, at(4), root)).toMatchObject({ ok: true });
    expect(deploymentCandidate(store, { runId: noRevRun, head: head1, evidenceRoot: root, now: at(4) }, {
      assignmentOf,
      verificationEvidence,
      installedScope,
      installedStanding: { candidateReviewStanding, reviewStandingBlockers },
    })).toMatchObject({ taskId: "t-b4-norev", runId: noRevRun });
  });

  test("BLOCKER 5 — human closure rejects a sibling candidate in the same family", async () => {
    const world = makeWorld();
    const { store, repo, root, fileTask, finishBuild } = world;
    const git = makeGitRepo({ "src/auth.ts": "v1\n" });
    const base = git.head();
    const headParent = git.commit({ "src/auth.ts": "v2\n" }, "parent");

    fileTask("t-b5", "Parent work");
    const { run: runParent } = finishBuild("t-b5", { base, head: headParent, worktree: git.dir });
    const rev1 = requestResultChanges(store, root, {
      run: runParent,
      source: revisionSourceOf(store.getScope("t-b5")!.digest),
      actor: "alex",
      repos: [repo],
      batch: "",
      note: "Left sibling revision",
      path: "",
      line: "",
      request: "1".repeat(32),
      allowMode: true,
      origin: "person",
    }, at(1));
    if (!rev1.ok) throw new Error(rev1.message);
    const rev2 = requestResultChanges(store, root, {
      run: runParent,
      source: revisionSourceOf(store.getScope("t-b5")!.digest),
      actor: "alex",
      repos: [repo],
      batch: "",
      note: "Right sibling revision",
      path: "",
      line: "",
      request: "2".repeat(32),
      allowMode: true,
      origin: "person",
    }, at(1));
    if (!rev2.ok) throw new Error(rev2.message);
    const leftTask = rev1.id;
    const rightTask = rev2.id;

    const headLeft = git.commit({ "src/auth.ts": "v3-left\n" }, "left");
    const headRight = git.commit({ "src/auth.ts": "v3-right\n" }, "right");
    const { run: runLeft, scopeDigest: scopeLeft } = finishBuild(leftTask, { base: headParent, head: headLeft, worktree: git.dir });
    const { run: runRight, scopeDigest: scopeRight } = finishBuild(rightTask, { base: headParent, head: headRight, worktree: git.dir });

    // Raise a trust-boundary finding on the LEFT sibling (runLeft).
    recordReviewFindings(store, {
      run: runLeft,
      taskId: leftTask,
      sentBackAs: null,
      high: [{ severity: "HIGH", file: "src/auth.ts", line: 1, scenario: "Left sibling auth bypass." }],
      revision: headLeft,
    }, at(2));
    const [leftFinding] = findingsOfTask(store, leftTask);
    expect(leftFinding).toBeDefined();

    // Closing the LEFT sibling's finding using the RIGHT sibling's exact tuple MUST be refused!
    const crossClose = closeFinding(store, {
      id: leftFinding!.id,
      expectedRound: leftFinding!.rounds,
      runId: runRight,
      head: headRight,
      scopeDigest: scopeRight,
      by: "alex",
      note: "Attempt cross-sibling closure",
    }, at(3));
    expect(crossClose).toMatchObject({ ok: false });
    expect(getFinding(store, leftFinding!.id)?.state).toBe("open");

    // Closing with the LEFT sibling's own exact tuple succeeds.
    expect(closeFinding(store, {
      id: leftFinding!.id,
      expectedRound: leftFinding!.rounds,
      runId: runLeft,
      head: headLeft,
      scopeDigest: scopeLeft,
      by: "alex",
      note: "Verified on left sibling",
    }, at(3))).toEqual({ ok: true });
  });

  test("BLOCKER 6 — candidate-specific waiver on A does not strand web flow on descendant candidate B", async () => {
    const world = makeWorld();
    const { store, repo, root, fileTask, finishBuild, runReview } = world;
    const git = makeGitRepo({ "src/auth.ts": "v1\n" });
    const base = git.head();
    const headA = git.commit({ "src/auth.ts": "v2\n" }, "a");

    fileTask("t-b6", "Auth work");
    const { run: runA, scopeDigest: scopeA } = finishBuild("t-b6", { base, head: headA, worktree: git.dir });
    // Disable auto send-back by filing finding directly on t-b6 / runA.
    recordReviewFindings(store, {
      run: runA,
      taskId: "t-b6",
      sentBackAs: null,
      high: [{ severity: "HIGH", file: "src/auth.ts", line: 1, scenario: "Auth guard bypass." }],
      revision: headA,
    }, at(1));
    const [finding] = findingsOfTask(store, "t-b6");
    expect(finding).toBeDefined();

    // Person closes finding for candidate A.
    expect(closeFinding(store, {
      id: finding!.id,
      expectedRound: finding!.rounds,
      runId: runA,
      head: headA,
      scopeDigest: scopeA,
      by: "alex",
      note: "Waived for candidate A",
    }, at(2))).toEqual({ ok: true });

    // Create descendant candidate B from candidate A.
    const rev = requestResultChanges(store, root, {
      run: runA,
      source: revisionSourceOf(scopeA),
      actor: "alex",
      repos: [repo],
      batch: "",
      note: "Follow-up change",
      path: "",
      line: "",
      request: "3".repeat(32),
      allowMode: true,
      origin: "person",
    }, at(3));
    if (!rev.ok) throw new Error(rev.message);
    const taskB = rev.id;
    const headB = git.commit({ "src/auth.ts": "v3\n" }, "b");
    const { run: runB, scopeDigest: scopeB } = finishBuild(taskB, { base: headA, head: headB, worktree: git.dir });
    maybeRequestAutoReview(store, repo, runB, true, false, at(4), root);
    await runReview([]);

    // Candidate B cannot inherit A's waiver -> standing blocks B.
    expect(candidateReviewStanding(store, runB, headB, scopeB)).toMatchObject({ passed: false });

    // Web projection for B MUST NOT hide the action: shows unresolved state, openFindings >= 1, canClose: true bound to B!
    const webB = followThroughData(store, root, taskB, `/t/${taskB}`, true, at(5));
    expect(webB.openFindings).toBeGreaterThanOrEqual(1);
    const itemB = webB.findings?.items.find(i => i.id === finding!.id);
    expect(itemB).toMatchObject({
      id: finding!.id,
      canClose: true,
      runId: runB,
      head: headB,
      scopeDigest: scopeB,
    });
    expect(itemB?.state).not.toBe("closed");

    // Submitting the bound action for B clears B cleanly without breaking A.
    expect(closeFinding(store, {
      id: itemB!.id,
      expectedRound: itemB!.round,
      runId: itemB!.runId,
      head: itemB!.head,
      scopeDigest: itemB!.scopeDigest,
      by: "alex",
      note: "Re-verified and closed for candidate B",
    }, at(6))).toEqual({ ok: true });
    expect(candidateReviewStanding(store, runB, headB, scopeB)).toMatchObject({ passed: true, unresolvedBlockers: [] });
  });

  test("FOLLOW-UP 7 — historical backfill translates legacy HIGH-only index keys without dropping LOW/MEDIUM findings", () => {
    const world = makeWorld();
    const { store, repo, fileTask, finishBuild } = world;
    const git = makeGitRepo({ "src/a.ts": "v1\n", "src/b.ts": "v1\n" });
    const base = git.head();
    const head1 = git.commit({ "src/a.ts": "v2\n", "src/b.ts": "v2\n" }, "r1");
    fileTask("t-f7");
    const { run } = finishBuild("t-f7", { base, head: head1, worktree: git.dir });

    // Legacy build_review has [LOW A, HIGH B], while pre-v212 finding table has HIGH B at key `:0` (HIGH-only index).
    const findingsJson = JSON.stringify({
      version: 1,
      findings: [
        { severity: "LOW", file: "src/a.ts", line: 1, scenario: "Legacy low finding A." },
        { severity: "HIGH", file: "src/b.ts", line: 5, scenario: "Legacy high finding B." },
      ],
    });
    store.handle.prepare("INSERT INTO build_review (run, task_id, repo, state, findings_json, queued_at, finished_at) VALUES (?, 't-f7', ?, 'reviewed', ?, ?, ?)")
      .run(run, repo, findingsJson, at(1).toISOString(), at(1).toISOString());
    const legacyHigh = store.handle.prepare(`INSERT INTO finding (
      family_root, task_id, repo, source, source_key, source_run, severity, tier, invariant_class,
      file, line, summary, action, revision, state, rounds, sent_by, sent_at
    ) VALUES ('t-f7', 't-f7', ?, 'build-review', ?, ?, 'HIGH', 'blocker', 'trust-boundary', 'src/b.ts', 5, 'Legacy high finding B.', 'Check it', ?, 'open', 1, 'automatic review', ?)`)
      .run(repo, `build-review:${run}:0`, run, head1, at(1).toISOString());
    const legacyHighId = Number(legacyHigh.lastInsertRowid);
    store.handle.prepare("INSERT INTO finding_occurrence (review_key, finding_id, source_run, at) VALUES (?, ?, ?, ?)")
      .run(`build-review:${run}:0`, legacyHighId, run, at(1).toISOString());

    // Backfill MUST insert LOW A into `finding` (not 0 findings!) rather than mapping `:0` and `:1` both to HIGH B.
    const inserted = backfillReviewFindings(store, at(2));
    expect(inserted).toBe(1);
    const all = findingsOfTask(store, "t-f7");
    expect(all).toHaveLength(2);
    expect(all.find(f => f.summary.includes("Legacy low finding A"))).toMatchObject({ tier: "follow-up", severity: "LOW" });
    expect(all.find(f => f.summary.includes("Legacy high finding B"))).toMatchObject({ id: legacyHighId, tier: "blocker", severity: "HIGH" });
    // FOLLOW-UP 9: backfill cursor is persisted so a second call is an O(1) no-op.
    expect(store.serviceCursor("review-findings-backfill")).toBeGreaterThanOrEqual(run);
    expect(backfillReviewFindings(store, at(3))).toBe(0);
  });

  test("FOLLOW-UP 8 — primary and final pass finding identities never collide on the same source run", async () => {
    const world = makeWorld();
    const { store, repo, root, fileTask, finishBuild, runReview } = world;
    const git = makeGitRepo({ "src/a.ts": "v1\n", "src/b.ts": "v1\n" });
    const base = git.head();
    const head1 = git.commit({ "src/a.ts": "v2\n", "src/b.ts": "v2\n" }, "r1");
    fileTask("t-f8");
    const { run, scopeDigest } = finishBuild("t-f8", { base, head: head1, worktree: git.dir });
    maybeRequestAutoReview(store, repo, run, true, false, at(1), root);
    await runReview([]);

    // Primary pass raises HIGH A at index 0; person waives HIGH A for (run, head1, scopeDigest).
    recordReviewFindings(store, {
      run,
      taskId: "t-f8",
      sentBackAs: null,
      high: [{ severity: "HIGH", file: "src/a.ts", line: 1, scenario: "Primary pass HIGH A." }],
      revision: head1,
      passKind: "primary",
    }, at(2));
    const [primaryFinding] = findingsOfTask(store, "t-f8");
    expect(closeFinding(store, {
      id: primaryFinding!.id,
      expectedRound: primaryFinding!.rounds,
      runId: run,
      head: head1,
      scopeDigest,
      by: "alex",
      note: "Waived primary HIGH A",
    }, at(3))).toEqual({ ok: true });
    expect(candidateReviewStanding(store, run, head1, scopeDigest)).toMatchObject({ passed: true });

    // Final pass on the SAME source run raises DIFFERENT HIGH B at index 0 -> MUST NOT collide with primary `:0`!
    recordReviewFindings(store, {
      run,
      taskId: "t-f8",
      sentBackAs: null,
      high: [{ severity: "HIGH", file: "src/b.ts", line: 1, scenario: "Final pass HIGH B." }],
      revision: head1,
      passKind: "final",
    }, at(4));
    const all = findingsOfTask(store, "t-f8");
    expect(all).toHaveLength(2);
    const standing = candidateReviewStanding(store, run, head1, scopeDigest);
    expect(standing.passed).toBe(false);
    expect(standing.unresolvedBlockers).toHaveLength(1);
    expect(standing.unresolvedBlockers[0]?.summary).toContain("Final pass HIGH B");
  });
});


describe("Remaining findings-gate defects", () => {
  test("failed primary review without findings blocks manual completion", async () => {
    const { store, repo, root, fileTask, finishBuild, runReview } = makeWorld();
    const git = makeGitRepo({ "src/app.ts": "v1\n" });
    fileTask("failed-primary");
    const { run, scopeDigest } = finishBuild("failed-primary", { base: git.head(), head: git.head(), worktree: git.dir });
    maybeRequestAutoReview(store, repo, run, true, false, at(1), root);
    await runReview([]);
    store.handle.prepare("UPDATE review_pass SET state = 'not-reviewed' WHERE source_run = ?").run(run);
    const standing = candidateReviewStanding(store, run, git.head(), scopeDigest);
    expect(standing).toMatchObject({ passed: false, primary: { state: "not-reviewed" }, unresolvedBlockers: [] });
    expect(reviewStandingBlockers(standing)).toContainEqual(expect.objectContaining({ key: "review-standing" }));
    expect(completionBlockersOf({ report: false, checks: null, checkRequired: false, matrix: [], verdict: null,
      accepted: false, high: 0, standing })).toContainEqual(expect.objectContaining({ key: "review-standing" }));
    expect(assignmentOf(store, "failed-primary", at(2), { principal: "operator", repos: [repo] }, root)!.readiness?.blockers)
      .toContainEqual(expect.objectContaining({ key: "review-standing" }));
  });

  test.each(["both", "candidateReviewStanding", "reviewStandingBlockers"] as const)(
    "deployment refuses missing installed standing readers: %s", missing => {
      const { store, repo, root, token, fileTask, finishBuild } = makeWorld();
      fileTask("old-runtime");
      const head = "a".repeat(40);
      const { run } = finishBuild("old-runtime", { base: "b".repeat(40), head, worktree: root });
      const snap = assignmentOf(store, "old-runtime", at(1), { principal: "operator", repos: [repo] }, root)!;
      const person = verifyApproverByPassword(store, "alex", token, [repo]);
      if (!person.ok) throw new Error("approver fixture");
      expect(checkAssignmentAsOperator(store, "old-runtime", snap.receipt!.digest, person.who, at(1), root)).toMatchObject({ ok: true });
      const readers = { candidateReviewStanding, reviewStandingBlockers };
      const installedStanding = missing === "both" ? null : { ...readers, [missing]: undefined };
      expect(() => deploymentCandidate(store, { runId: run, head, evidenceRoot: root, now: at(2) }, {
        assignmentOf, verificationEvidence, installedScope, installedStanding,
      })).toThrow(/review standing.*update Toolroll/i);
    },
  );

  test("CI upgrade path — pre-v212 installed runtime (no review_pass table, no installedStanding) deploys clean candidates and refuses failed/HIGH review records", () => {
    const { store, repo, root, token, fileTask, finishBuild } = makeWorld();
    fileTask("pre-v212-clean");
    const head = "a".repeat(40);
    const { run } = finishBuild("pre-v212-clean", { base: "b".repeat(40), head, worktree: root });
    const snap = assignmentOf(store, "pre-v212-clean", at(1), { principal: "operator", repos: [repo] }, root)!;
    const person = verifyApproverByPassword(store, "alex", token, [repo]);
    if (!person.ok) throw new Error("approver fixture");
    expect(checkAssignmentAsOperator(store, "pre-v212-clean", snap.receipt!.digest, person.who, at(1), root)).toMatchObject({ ok: true });
    // Simulate a pre-v212 database (0.9.154..0.9.158) before `review_pass` existed.
    store.handle.exec("DROP TABLE review_pass");
    const clean = deploymentCandidate(store, { runId: run, head, evidenceRoot: root, now: at(2) }, {
      assignmentOf, verificationEvidence, installedScope, installedStanding: null,
    });
    expect(clean.runId).toBe(run);

    // A pre-v212 database with a failed build_review MUST still fail closed!
    store.handle.prepare("INSERT INTO build_review (run, task_id, repo, state, reason, queued_at, finished_at) VALUES (?, 'pre-v212-clean', ?, 'not-reviewed', 'timed out', ?, ?)")
      .run(run, repo, at(1).toISOString(), at(1).toISOString());
    expect(() => deploymentCandidate(store, { runId: run, head, evidenceRoot: root, now: at(2) }, {
      assignmentOf, verificationEvidence, installedScope, installedStanding: null,
    })).toThrow(/review/i);

    // A pre-v212 database with a reviewed build_review carrying a HIGH finding MUST also fail closed!
    store.handle.prepare("UPDATE build_review SET state = 'reviewed', findings_json = ? WHERE run = ?")
      .run(JSON.stringify({ version: 1, findings: [{ severity: "HIGH", file: "src/a.ts", line: 1, scenario: "Unresolved bug" }] }), run);
    expect(() => deploymentCandidate(store, { runId: run, head, evidenceRoot: root, now: at(2) }, {
      assignmentOf, verificationEvidence, installedScope, installedStanding: null,
    })).toThrow(/review/i);
  });
});

describe("Sibling occurrence regression", () => {
  test("repeated sibling HIGHs each retain an actionable finding", async () => {
    const world = makeWorld();
    const { store, repo, root, fileTask, finishBuild } = world;
    const git = makeGitRepo({ "src/auth.ts": "v1\n" });
    const base = git.head();
    const headParent = git.commit({ "src/auth.ts": "v2\n" }, "parent");

    fileTask("t-b5", "Parent work");
    const { run: runParent } = finishBuild("t-b5", { base, head: headParent, worktree: git.dir });
    const rev1 = requestResultChanges(store, root, {
      run: runParent,
      source: revisionSourceOf(store.getScope("t-b5")!.digest),
      actor: "alex",
      repos: [repo],
      batch: "",
      note: "Left sibling revision",
      path: "",
      line: "",
      request: "1".repeat(32),
      allowMode: true,
      origin: "person",
    }, at(1));
    if (!rev1.ok) throw new Error(rev1.message);
    const rev2 = requestResultChanges(store, root, {
      run: runParent,
      source: revisionSourceOf(store.getScope("t-b5")!.digest),
      actor: "alex",
      repos: [repo],
      batch: "",
      note: "Right sibling revision",
      path: "",
      line: "",
      request: "2".repeat(32),
      allowMode: true,
      origin: "person",
    }, at(1));
    if (!rev2.ok) throw new Error(rev2.message);
    const leftTask = rev1.id;
    const rightTask = rev2.id;

    const headLeft = git.commit({ "src/auth.ts": "v3-left\n" }, "left");
    const headRight = git.commit({ "src/auth.ts": "v3-right\n" }, "right");
    const { run: runLeft, scopeDigest: scopeLeft } = finishBuild(leftTask, { base: headParent, head: headLeft, worktree: git.dir });
    const { run: runRight, scopeDigest: scopeRight } = finishBuild(rightTask, { base: headParent, head: headRight, worktree: git.dir });

    const high: BuildFinding = { severity: "HIGH", file: "src/auth.ts", line: 1, scenario: "Repeated sibling auth bypass." };
    const siblings = [[leftTask, runLeft, headLeft, scopeLeft], [rightTask, runRight, headRight, scopeRight]] as const;
    for (const [taskId, run, head] of siblings) {
      store.handle.prepare("INSERT INTO build_review (run, task_id, state, findings_json, repo, queued_at) VALUES (?, ?, 'reviewed', ?, '/repos/rl1', '2026-12-09T12:00:00Z')")
        .run(run, taskId, JSON.stringify({ findings: [high] }));
      recordReviewFindings(store, { run, taskId, sentBackAs: null, high: [high], revision: head }, at(2));
    }
    const siblingFindingIds = new Set<number>();
    for (const [, run, head, scopeDigest] of siblings) {
      const standing = candidateReviewStanding(store, run, head, scopeDigest);
      expect(standing.unresolvedBlockers).toHaveLength(1);
      const blocker = standing.unresolvedBlockers[0]!;
      expect(blocker.id).not.toBeNull();
      const finding = getFinding(store, blocker.id!)!;
      siblingFindingIds.add(finding.id);
      expect(store.handle.prepare("SELECT finding_id FROM finding_occurrence WHERE review_key = ?").get(`build-review:${run}:0`))
        .toMatchObject({ finding_id: finding.id });
      expect(closeFinding(store, { id: finding.id, expectedRound: finding.rounds, runId: run, head, scopeDigest,
        by: "alex", note: "Reviewed this sibling" }, at(3))).toEqual({ ok: true });
      expect(candidateReviewStanding(store, run, head, scopeDigest).unresolvedBlockers).toEqual([]);
    }
    expect(siblingFindingIds.size).toBe(2);
  });
});

test("historical fallback requires the parsed occurrence key for a repeated finding", () => {
  const { store, root, fileTask, finishBuild } = makeWorld();
  fileTask("alternate-key");
  const head = "a".repeat(40);
  const first = finishBuild("alternate-key", { base: "b".repeat(40), head, worktree: root });
  const second = finishBuild("alternate-key", { base: head, head, worktree: root });
  const high: BuildFinding = { severity: "HIGH", file: "src/auth.ts", line: 1, scenario: "Repeated auth bypass." };
  recordReviewFindings(store, { taskId: "alternate-key", run: first.run, high: [high], sentBackAs: null, revision: head }, at(1));
  const repeat = sendFinding(store, { taskId: "alternate-key", source: "build-review", by: "automatic review", summary: high.scenario,
    file: high.file, line: high.line, severity: "HIGH", run: second.run, key: `build-review:${second.run}:9` }, at(2));
  expect(repeat.ok).toBe(true);
  store.handle.prepare("INSERT INTO build_review (run, task_id, state, findings_json, repo, queued_at) VALUES (?, ?, 'reviewed', ?, '/repos/rl1', '2026-12-09T12:00:00Z')")
    .run(second.run, "alternate-key", JSON.stringify({ findings: [high] }));
  const standing = candidateReviewStanding(store, second.run, head, second.scopeDigest);
  expect(standing.unresolvedBlockers).toHaveLength(2);
  expect(standing.unresolvedBlockers).toContainEqual(expect.objectContaining({ id: null, sourceKey: `build-review:${second.run}:0` }));
  const finding = getFinding(store, standing.unresolvedBlockers.find(one => one.id !== null)!.id!)!;
  expect(closeFinding(store, { id: finding.id, expectedRound: finding.rounds, runId: second.run, head,
    scopeDigest: second.scopeDigest, by: "alex", note: "Reviewed the repeated finding" }, at(3))).toEqual({ ok: true });
  // Closing an occurrence at :9 cannot close the unrecorded HIGH at :0.
  expect(candidateReviewStanding(store, second.run, head, second.scopeDigest).unresolvedBlockers)
    .toEqual([expect.objectContaining({ id: null, sourceKey: `build-review:${second.run}:0` })]);
});


describe("Historical HIGH occurrence identity", () => {
  test.each(["primary", "final"] as const)("%s: one accounted occurrence cannot cover two nearby HIGHs", (passKind) => {
    const { store, root, fileTask, finishBuild } = makeWorld();
    fileTask("nearby-highs");
    const head = "a".repeat(40);
    const { run, scopeDigest } = finishBuild("nearby-highs", { base: "b".repeat(40), head, worktree: root });
    const first: BuildFinding = { severity: "HIGH", file: "src/auth.ts", line: 10, scenario: "Missing auth guard lets callers read private records." };
    const second: BuildFinding = { ...first, line: 15, scenario: "Missing auth guard lets callers delete private records." };
    recordReviewFindings(store, { taskId: "nearby-highs", run, high: [first], passKind, sentBackAs: null, revision: head }, at(1));
    store.handle.prepare("INSERT INTO review_pass (source_run, task_id, repo, pass_kind, state, reviewed_head, scope_digest, queued_at) VALUES (?, ?, '/repos/rl1', ?, 'reviewed', ?, ?, ?)")
      .run(run, "nearby-highs", passKind, head, scopeDigest, T0.toISOString());
    store.handle.prepare("INSERT INTO build_review (run, task_id, state, findings_json, repo, queued_at) VALUES (?, ?, 'reviewed', ?, '/repos/rl1', ?)")
      .run(run, "nearby-highs", JSON.stringify({ findings: [first, second] }), T0.toISOString());
    const standing = candidateReviewStanding(store, run, head, scopeDigest);
    expect(standing.passed).toBe(false);
    expect(standing.unresolvedBlockers).toHaveLength(2);
    const key = passKind === "final" ? `build-review:${run}:final:1` : `build-review:${run}:1`;
    expect(standing.unresolvedBlockers).toContainEqual(expect.objectContaining({ id: null, sourceKey: key, summary: second.scenario }));
  });

  test.each(["primary", "final"] as const)("%s occurrence cannot cover the other pass at the same index", (recordedPass) => {
    const { store, root, fileTask, finishBuild } = makeWorld();
    fileTask("cross-pass");
    const head = "a".repeat(40);
    const { run, scopeDigest } = finishBuild("cross-pass", { base: "b".repeat(40), head, worktree: root });
    const high: BuildFinding = { severity: "HIGH", file: "src/auth.ts", line: 10, scenario: "Missing auth guard." };
    recordReviewFindings(store, { taskId: "cross-pass", run, high: [high], passKind: recordedPass, sentBackAs: null, revision: head }, at(1));
    const parsedPass = recordedPass === "primary" ? "final" : "primary";
    store.handle.prepare("INSERT INTO review_pass (source_run, task_id, repo, pass_kind, state, reviewed_head, scope_digest, queued_at) VALUES (?, ?, '/repos/rl1', ?, 'reviewed', ?, ?, ?)")
      .run(run, "cross-pass", parsedPass, head, scopeDigest, T0.toISOString());
    store.handle.prepare("INSERT INTO build_review (run, task_id, state, findings_json, repo, queued_at) VALUES (?, ?, 'reviewed', ?, '/repos/rl1', ?)")
      .run(run, "cross-pass", JSON.stringify({ findings: [high] }), T0.toISOString());
    const key = parsedPass === "final" ? `build-review:${run}:final:0` : `build-review:${run}:0`;
    // Check the saved run and its historical projection from a later candidate.
    const later = finishBuild("cross-pass", { base: head, head, worktree: root });
    for (const candidate of [{ run, scopeDigest }, later]) {
      const standing = candidateReviewStanding(store, candidate.run, head, candidate.scopeDigest);
      expect(standing.unresolvedBlockers).toHaveLength(2);
      expect(standing.unresolvedBlockers).toContainEqual(expect.objectContaining({ id: null, sourceKey: key }));
    }
  });

  test("candidate A's waiver cannot account for candidate B's different historical occurrence", () => {
    const { store, root, fileTask, finishBuild } = makeWorld();
    fileTask("waived-nearby");
    const headA = "a".repeat(40);
    const first = finishBuild("waived-nearby", { base: "b".repeat(40), head: headA, worktree: root });
    const high: BuildFinding = { severity: "HIGH", file: "src/auth.ts", line: 10, scenario: "Missing auth guard lets callers read private records." };
    recordReviewFindings(store, { taskId: "waived-nearby", run: first.run, high: [high], sentBackAs: null, revision: headA }, at(1));
    const [finding] = findingsOfTask(store, "waived-nearby");
    expect(closeFinding(store, { id: finding!.id, expectedRound: finding!.rounds, runId: first.run, head: headA,
      scopeDigest: first.scopeDigest, by: "alex", note: "Waived for candidate A only" }, at(2))).toEqual({ ok: true });
    const headB = "c".repeat(40);
    const second = finishBuild("waived-nearby", { base: headA, head: headB, worktree: root });
    // Historical/partial data: B records an occurrence of A's finding, but not its distinct HIGH at index 1.
    store.handle.prepare("INSERT INTO finding_occurrence (review_key, finding_id, source_run, at) VALUES (?, ?, ?, ?)")
      .run(`build-review:${second.run}:0`, finding!.id, second.run, at(3).toISOString());
    const other: BuildFinding = { ...high, line: 15, scenario: "Missing auth guard lets callers delete private records." };
    store.handle.prepare("INSERT INTO build_review (run, task_id, state, findings_json, repo, queued_at) VALUES (?, ?, 'reviewed', ?, '/repos/rl1', ?)")
      .run(second.run, "waived-nearby", JSON.stringify({ findings: [high, other] }), T0.toISOString());
    const standing = candidateReviewStanding(store, second.run, headB, second.scopeDigest);
    expect(standing.passed).toBe(false);
    expect(standing.unresolvedBlockers).toHaveLength(2);
    expect(standing.unresolvedBlockers).toContainEqual(expect.objectContaining({ id: finding!.id }));
    expect(standing.unresolvedBlockers).toContainEqual(expect.objectContaining({ id: null, sourceKey: `build-review:${second.run}:1`, summary: other.scenario }));
    // A's exact waiver still closes A, and B's remaining historical HIGH survives a waiver of the reused finding.
    expect(candidateReviewStanding(store, first.run, headA, first.scopeDigest).unresolvedBlockers).toEqual([]);
    expect(closeFinding(store, { id: finding!.id, expectedRound: finding!.rounds, runId: second.run, head: headB,
      scopeDigest: second.scopeDigest, by: "alex", note: "Waived reused finding for B" }, at(4))).toEqual({ ok: true });
    expect(candidateReviewStanding(store, second.run, headB, second.scopeDigest).unresolvedBlockers)
      .toEqual([expect.objectContaining({ id: null, sourceKey: `build-review:${second.run}:1` })]);
  });
});

test("review hand-back helpers clear review_pass.reviewer_run alongside build_review and review_request", () => {
  const { store, root, fileTask, finishBuild } = makeWorld();
  const repo = "/repos/rl1";
  const now = at(1);
  const setupPendingPass = (taskId: string, leaseSuffix: string) => {
    fileTask(taskId);
    const { run: sourceRun } = finishBuild(taskId, { base: "a".repeat(40), head: "b".repeat(40), worktree: root });
    const req = store.requestReview(sourceRun, "automatic", now);
    if (!req.ok) throw new Error(`requestReview failed: ${req.reason}`);
    const reviewerRun = Number(store.handle.prepare(
      "INSERT INTO run (task_ref, lease_id, runner, role, provider, model, parent_run, review_attempt, pass_kind, started_at) VALUES (?, ?, 'w1', 'reviewer', 'claude', 'claude-sonnet-4-6', ?, 1, 'primary', ?)",
    ).run(store.refFor(BUILT_IN, taskId).id, `review:${leaseSuffix}`, sourceRun, now.toISOString()).lastInsertRowid);
    store.handle.prepare("UPDATE review_request SET consumed_at = ?, consumed_reason = 'dispatched', reviewer_run = ? WHERE id = ?")
      .run(now.toISOString(), reviewerRun, req.id);
    store.handle.prepare("INSERT INTO build_review (run, task_id, repo, state, request, reviewer_run, queued_at) VALUES (?, ?, ?, 'pending', ?, ?, ?)")
      .run(sourceRun, taskId, repo, req.id, reviewerRun, now.toISOString());
    store.handle.prepare("INSERT INTO review_pass (source_run, task_id, repo, pass_kind, pass_mode, request_id, reviewer_run, state, queued_at) VALUES (?, ?, ?, 'primary', 'full', ?, ?, 'pending', ?)")
      .run(sourceRun, taskId, repo, req.id, reviewerRun, now.toISOString());
    return { sourceRun, requestId: req.id, reviewerRun };
  };

  const stopped = setupPendingPass("hb-stop", "stop");
  const checkStopped = liveWitness(store, stopped.reviewerRun, now, at(2));
  expect(handBackServiceStoppedReview(store, stopped.reviewerRun, stopped.requestId, stopped.sourceRun, at(2))).toBe(true);
  checkStopped();
  expect(store.handle.prepare("SELECT reviewer_run FROM review_pass WHERE request_id = ?").get(stopped.requestId)).toEqual({ reviewer_run: null });

  const crashed = setupPendingPass("hb-crash", "crash");
  expect(retireCrashedRunHost(store, crashed.reviewerRun, "host crashed", at(3)).action).toBe("requeued");
  expect(store.handle.prepare("SELECT reviewer_run FROM review_pass WHERE request_id = ?").get(crashed.requestId)).toEqual({ reviewer_run: null });

  const switched = setupPendingPass("hb-switch", "switch");
  expect(handBackRunForSwitch(store, switched.reviewerRun, "runtime switch", at(4))).toBe(true);
  expect(store.handle.prepare("SELECT reviewer_run FROM review_pass WHERE request_id = ?").get(switched.requestId)).toEqual({ reviewer_run: null });
});

describe("0.9.159 Codex review blockers — backfill, candidate binding, work prefetch", () => {
  test("BLOCKER 1 — backfill preserves each distinct historical HIGH independently (never merges nearby HIGHs)", () => {
    const { store, repo, root, fileTask, finishBuild } = makeWorld();
    fileTask("bf-merge");
    const head = "a".repeat(40);
    const { run, scopeDigest } = finishBuild("bf-merge", { base: "b".repeat(40), head, worktree: root });
    const first: BuildFinding = { severity: "HIGH", file: "src/auth.ts", line: 10, scenario: "Missing auth guard lets callers read private records." };
    const second: BuildFinding = { severity: "HIGH", file: "src/auth.ts", line: 15, scenario: "Missing auth guard lets callers delete private records." };
    store.handle.prepare("INSERT INTO review_pass (source_run, task_id, repo, pass_kind, state, reviewed_head, scope_digest, queued_at) VALUES (?, ?, ?, 'primary', 'reviewed', ?, ?, ?)")
      .run(run, "bf-merge", repo, head, scopeDigest, at(1).toISOString());
    store.handle.prepare("INSERT INTO build_review (run, task_id, repo, state, findings_json, queued_at, finished_at) VALUES (?, ?, ?, 'reviewed', ?, ?, ?)")
      .run(run, "bf-merge", repo, JSON.stringify({ version: 1, findings: [first, second] }), at(1).toISOString(), at(1).toISOString());

    const inserted = backfillReviewFindings(store, at(2));
    expect(inserted).toBe(2);
    const all = findingsOfTask(store, "bf-merge");
    expect(all).toHaveLength(2);
    const [f1, f2] = all;
    expect(closeFinding(store, { id: f1!.id, expectedRound: f1!.rounds, runId: run, head, scopeDigest, by: "alex", note: "Closed first only" }, at(3))).toEqual({ ok: true });
    // Closing one of the two historical HIGHs MUST NOT make standing pass!
    const afterOne = candidateReviewStanding(store, run, head, scopeDigest);
    expect(afterOne.passed).toBe(false);
    expect(afterOne.unresolvedBlockers).toHaveLength(1);
    expect(afterOne.unresolvedBlockers[0]?.id).toBe(f2!.id);
    // Closing the second makes standing pass cleanly with zero phantom blockers.
    expect(closeFinding(store, { id: f2!.id, expectedRound: f2!.rounds, runId: run, head, scopeDigest, by: "alex", note: "Closed second too" }, at(4))).toEqual({ ok: true });
    expect(candidateReviewStanding(store, run, head, scopeDigest)).toMatchObject({ passed: true, unresolvedBlockers: [] });
  });

  test("BLOCKER 1b — pre-v212 [LOW, HIGH_1, HIGH_2] legacy HIGH-only keys translate cleanly without merging or colliding", () => {
    const { store, repo, root, fileTask, finishBuild } = makeWorld();
    fileTask("bf-legacy-multi");
    const head = "a".repeat(40);
    const { run, scopeDigest } = finishBuild("bf-legacy-multi", { base: "b".repeat(40), head, worktree: root });
    const low0: BuildFinding = { severity: "LOW", file: "src/a.ts", line: 1, scenario: "Minor naming cleanup." };
    const high1: BuildFinding = { severity: "HIGH", file: "src/auth.ts", line: 10, scenario: "Missing auth guard on read." };
    const high2: BuildFinding = { severity: "HIGH", file: "src/auth.ts", line: 14, scenario: "Missing auth guard on delete." };
    store.handle.prepare("INSERT INTO review_pass (source_run, task_id, repo, pass_kind, state, reviewed_head, scope_digest, queued_at) VALUES (?, ?, ?, 'primary', 'reviewed', ?, ?, ?)")
      .run(run, "bf-legacy-multi", repo, head, scopeDigest, at(1).toISOString());
    store.handle.prepare("INSERT INTO build_review (run, task_id, repo, state, findings_json, queued_at, finished_at) VALUES (?, ?, ?, 'reviewed', ?, ?, ?)")
      .run(run, "bf-legacy-multi", repo, JSON.stringify({ version: 1, findings: [low0, high1, high2] }), at(1).toISOString(), at(1).toISOString());
    // Pre-v212 stored HIGH_1 at :0 and HIGH_2 at :1 (HIGH-only indices).
    const h1 = Number(store.handle.prepare(`INSERT INTO finding (
      family_root, task_id, repo, source, source_key, source_run, severity, tier, invariant_class,
      file, line, summary, action, revision, state, rounds, sent_by, sent_at
    ) VALUES ('bf-legacy-multi', 'bf-legacy-multi', ?, 'build-review', ?, ?, 'HIGH', 'blocker', 'trust-boundary', ?, ?, ?, 'Check it', ?, 'open', 1, 'automatic review', ?)`)
      .run(repo, `build-review:${run}:0`, run, high1.file, high1.line, high1.scenario, head, at(1).toISOString()).lastInsertRowid);
    const h2 = Number(store.handle.prepare(`INSERT INTO finding (
      family_root, task_id, repo, source, source_key, source_run, severity, tier, invariant_class,
      file, line, summary, action, revision, state, rounds, sent_by, sent_at
    ) VALUES ('bf-legacy-multi', 'bf-legacy-multi', ?, 'build-review', ?, ?, 'HIGH', 'blocker', 'trust-boundary', ?, ?, ?, 'Check it', ?, 'open', 1, 'automatic review', ?)`)
      .run(repo, `build-review:${run}:1`, run, high2.file, high2.line, high2.scenario, head, at(1).toISOString()).lastInsertRowid);
    store.handle.prepare("INSERT INTO finding_occurrence (review_key, finding_id, source_run, at) VALUES (?, ?, ?, ?)").run(`build-review:${run}:0`, h1, run, at(1).toISOString());
    store.handle.prepare("INSERT INTO finding_occurrence (review_key, finding_id, source_run, at) VALUES (?, ?, ?, ?)").run(`build-review:${run}:1`, h2, run, at(1).toISOString());

    // Backfill must insert only LOW_0 (at :full:0) and map HIGH_1 (:full:1) and HIGH_2 (:2) to their distinct existing rows.
    expect(backfillReviewFindings(store, at(2))).toBe(1);
    expect(findingsOfTask(store, "bf-legacy-multi")).toHaveLength(3);
    expect(closeFinding(store, { id: h1, expectedRound: 1, runId: run, head, scopeDigest, by: "alex", note: "Closed h1" }, at(3))).toEqual({ ok: true });
    const mid = candidateReviewStanding(store, run, head, scopeDigest);
    expect(mid.passed).toBe(false);
    expect(mid.unresolvedBlockers).toHaveLength(1);
    expect(mid.unresolvedBlockers[0]?.id).toBe(h2);
    expect(closeFinding(store, { id: h2, expectedRound: 1, runId: run, head, scopeDigest, by: "alex", note: "Closed h2" }, at(4))).toEqual({ ok: true });
    expect(candidateReviewStanding(store, run, head, scopeDigest)).toMatchObject({ passed: true, unresolvedBlockers: [] });
  });

  test("BLOCKER 2 — backfill preserves final-pass identity so final-pass HIGHs are closable without phantom blockers", () => {
    const { store, repo, root, fileTask, finishBuild } = makeWorld();
    fileTask("bf-final");
    const head = "a".repeat(40);
    const { run, scopeDigest } = finishBuild("bf-final", { base: "b".repeat(40), head, worktree: root });
    const finalHigh: BuildFinding = { severity: "HIGH", file: "src/pay.ts", line: 42, scenario: "Double-spend on retry." };
    store.handle.prepare("INSERT INTO review_pass (source_run, task_id, repo, pass_kind, state, reviewed_head, scope_digest, queued_at, finished_at) VALUES (?, ?, ?, 'primary', 'reviewed', ?, ?, ?, ?)")
      .run(run, "bf-final", repo, head, scopeDigest, at(1).toISOString(), at(1).toISOString());
    store.handle.prepare("INSERT INTO review_pass (source_run, task_id, repo, pass_kind, state, reviewed_head, scope_digest, queued_at, finished_at) VALUES (?, ?, ?, 'final', 'reviewed', ?, ?, ?, ?)")
      .run(run, "bf-final", repo, head, scopeDigest, at(2).toISOString(), at(2).toISOString());
    store.handle.prepare("INSERT INTO build_review (run, task_id, repo, state, findings_json, queued_at, finished_at) VALUES (?, ?, ?, 'reviewed', ?, ?, ?)")
      .run(run, "bf-final", repo, JSON.stringify({ version: 1, findings: [finalHigh] }), at(2).toISOString(), at(2).toISOString());

    expect(backfillReviewFindings(store, at(3))).toBe(1);
    const [finding] = findingsOfTask(store, "bf-final");
    expect(finding).toBeDefined();
    expect(store.handle.prepare("SELECT review_key FROM finding_occurrence WHERE finding_id = ?").get(finding!.id))
      .toEqual({ review_key: `build-review:${run}:final:0` });
    expect(closeFinding(store, { id: finding!.id, expectedRound: finding!.rounds, runId: run, head, scopeDigest, by: "alex", note: "Verified fixed on final pass" }, at(4))).toEqual({ ok: true });
    expect(candidateReviewStanding(store, run, head, scopeDigest)).toMatchObject({ passed: true, unresolvedBlockers: [] });
  });

  test("BLOCKER 3 — legacy human closure without candidate binding never passes standing and can be explicitly bound", () => {
    const { store, repo, root, fileTask, finishBuild } = makeWorld();
    fileTask("legacy-close");
    const headA = "a".repeat(40);
    const { run: runA, scopeDigest: scopeA } = finishBuild("legacy-close", { base: "b".repeat(40), head: headA, worktree: root });
    const high: BuildFinding = { severity: "HIGH", file: "src/auth.ts", line: 9, scenario: "Unbound legacy closure bypass." };
    store.handle.prepare("INSERT INTO review_pass (source_run, task_id, repo, pass_kind, state, reviewed_head, scope_digest, queued_at, finished_at) VALUES (?, ?, ?, 'primary', 'reviewed', ?, ?, ?, ?)")
      .run(runA, "legacy-close", repo, headA, scopeA, at(1).toISOString(), at(1).toISOString());
    store.handle.prepare("INSERT INTO build_review (run, task_id, repo, state, findings_json, queued_at, finished_at) VALUES (?, ?, ?, 'reviewed', ?, ?, ?)")
      .run(runA, "legacy-close", repo, JSON.stringify({ version: 1, findings: [high] }), at(1).toISOString(), at(1).toISOString());
    recordReviewFindings(store, { run: runA, taskId: "legacy-close", sentBackAs: null, high: [high], revision: headA }, at(1));
    const [finding] = findingsOfTask(store, "legacy-close");
    // Simulate a legacy pre-v212 human closure row (state='closed', closed_by='alex', no waived_run/verified_sha).
    store.handle.prepare("UPDATE finding SET state = 'closed', closure_state = NULL, closed_by = 'alex', closed_note = 'legacy ok', closed_at = ?, waived_run = NULL, waived_head = NULL, waived_scope_digest = NULL, verified_sha = NULL WHERE id = ?")
      .run(at(2).toISOString(), finding!.id);

    // Standing MUST NOT pass without candidate binding, on runA OR on a descendant runB!
    const standingA = candidateReviewStanding(store, runA, headA, scopeA);
    expect(standingA.passed).toBe(false);
    expect(standingA.unresolvedBlockers).toEqual([expect.objectContaining({ id: finding!.id })]);
    const headB = "c".repeat(40);
    const { run: runB, scopeDigest: scopeB } = finishBuild("legacy-close", { base: headA, head: headB, worktree: root });
    store.handle.prepare("INSERT INTO review_pass (source_run, task_id, repo, pass_kind, state, reviewed_head, scope_digest, queued_at, finished_at) VALUES (?, ?, ?, 'primary', 'reviewed', ?, ?, ?, ?)")
      .run(runB, "legacy-close", repo, headB, scopeB, at(3).toISOString(), at(3).toISOString());
    expect(candidateReviewStanding(store, runB, headB, scopeB).passed).toBe(false);

    // Web follow-through surfaces it as needing candidate renewal and allows explicit bound closure on runB.
    const web = followThroughData(store, root, "legacy-close", "/t/legacy-close", true, at(3));
    expect(web.findings?.items.find(i => i.id === finding!.id)).toMatchObject({ canClose: true, runId: runB, head: headB, scopeDigest: scopeB });
    expect(closeFinding(store, { id: finding!.id, expectedRound: finding!.rounds, runId: runB, head: headB, scopeDigest: scopeB, by: "alex", note: "Explicitly bound to runB" }, at(4))).toEqual({ ok: true });
    expect(candidateReviewStanding(store, runB, headB, scopeB)).toMatchObject({ passed: true, unresolvedBlockers: [] });
    // Binding runB still does NOT retroactively pass runA!
    expect(candidateReviewStanding(store, runA, headA, scopeA).passed).toBe(false);
  });

  test("FOLLOW-UP 9 — workIndexPage prefetches historical review_pass rows without extra per-history SQL", () => {
    const { store, repo, root, fileTask, finishBuild } = makeWorld();
    fileTask("wi-hist");
    const head1 = "a".repeat(40), head2 = "b".repeat(40), head3 = "c".repeat(40);
    const b1 = finishBuild("wi-hist", { base: "0".repeat(40), head: head1, worktree: root });
    const b2 = finishBuild("wi-hist", { base: head1, head: head2, worktree: root });
    const b3 = finishBuild("wi-hist", { base: head2, head: head3, worktree: root });
    for (const [run, head, scope] of [[b1.run, head1, b1.scopeDigest], [b2.run, head2, b2.scopeDigest], [b3.run, head3, b3.scopeDigest]] as const) {
      store.handle.prepare("INSERT INTO review_pass (source_run, task_id, repo, pass_kind, state, reviewed_head, scope_digest, queued_at, finished_at) VALUES (?, ?, ?, 'primary', 'reviewed', ?, ?, ?, ?)")
        .run(run, "wi-hist", repo, head, scope, at(1).toISOString(), at(1).toISOString());
      store.handle.prepare("INSERT INTO build_review (run, task_id, repo, state, findings_json, queued_at, finished_at) VALUES (?, ?, ?, 'reviewed', ?, ?, ?)")
        .run(run, "wi-hist", repo, JSON.stringify({ version: 1, findings: [] }), at(1).toISOString(), at(1).toISOString());
    }
    let singlePassExecutions = 0;
    const rawDb = store.raw();
    const origPrepare = rawDb.prepare.bind(rawDb);
    rawDb.prepare = ((sql: string) => {
      const stmt = origPrepare(sql);
      if (sql.trim() === "SELECT * FROM review_pass WHERE source_run = ? ORDER BY id DESC") {
        const origAll = stmt.all.bind(stmt);
        stmt.all = ((...args: unknown[]) => {
          singlePassExecutions++;
          return origAll(...args);
        }) as typeof stmt.all;
      }
      return stmt;
    }) as typeof rawDb.prepare;
    try {
      withWorkReads(() => workIndexPage(store, at(2), { principal: "operator", repos: [repo] }, { root }));
    } finally {
      rawDb.prepare = origPrepare;
    }
    expect(singlePassExecutions).toBe(0);
  });

  test("pending earlier reviews never pin the durable backfill scan across 205 reviews", async () => {
    const { store, repo, root, fileTask, finishBuild } = makeWorld();
    fileTask("bf-pending");
    const runs: number[] = [];
    for (let i = 0; i < 205; i++) {
      const { run } = finishBuild("bf-pending", { base: "b".repeat(40), head: "a".repeat(40), worktree: root });
      runs.push(run);
      store.handle.prepare("INSERT INTO build_review (run, task_id, repo, state, findings_json, queued_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(run, "bf-pending", repo, i === 0 ? "pending" : "reviewed", JSON.stringify({ findings: [{ severity: "HIGH", file: `src/f${i}.ts`, line: 1, scenario: `Historical finding ${i}.` }] }), at(1).toISOString(), at(1).toISOString());
    }
    let turns = 0;
    const sweep = () => backfillReviewFindingsAsync(store, () => at(2), { turn: async () => { turns++; } });
    expect(await sweep()).toEqual({ inserted: 200, batches: 8, done: false });
    expect(turns).toBe(8);
    expect(store.serviceCursor("review-findings-backfill")).toBe(runs[199]);
    const second = await sweep();
    expect(second.inserted).toBe(5);
    expect(second.batches).toBeLessThanOrEqual(8);
    expect(store.serviceCursor("review-findings-backfill")).toBe(runs[204]);
    expect(findingsOfTask(store, "bf-pending")).toHaveLength(205);

    // Completing the early review after traversal must still reconcile its new findings.
    store.handle.prepare("UPDATE build_review SET state = 'reviewed', findings_json = ? WHERE run = ?")
      .run(JSON.stringify({ findings: [{ severity: "HIGH", file: "src/late.ts", line: 2, scenario: "Late pending review result." }] }), runs[0]!);
    expect((await sweep()).inserted).toBe(1);
    expect(findingsOfTask(store, "bf-pending")).toHaveLength(206);
    expect(store.serviceCursor("review-findings-backfill")).toBe(runs[204]);
    expect(await sweep()).toEqual({ inserted: 0, batches: 0, done: true });
  });

  test("pending reconciliation is paged independently, including empty reviews and pending final passes", async () => {
    const { store, repo, root, fileTask, finishBuild } = makeWorld();
    fileTask("bf-reconcile");
    const runs: number[] = [];
    for (let i = 0; i < 30; i++) {
      const { run, scopeDigest } = finishBuild("bf-reconcile", { base: "b".repeat(40), head: "a".repeat(40), worktree: root });
      runs.push(run);
      store.handle.prepare("INSERT INTO build_review (run, task_id, repo, state, queued_at) VALUES (?, ?, ?, ?, ?)")
        .run(run, "bf-reconcile", repo, i === 29 ? "reviewed" : "pending", at(1).toISOString());
      if (i === 29) store.handle.prepare("INSERT INTO review_pass (source_run, task_id, repo, pass_kind, state, reviewed_head, scope_digest, queued_at) VALUES (?, ?, ?, 'final', 'pending', ?, ?, ?)")
        .run(run, "bf-reconcile", repo, "a".repeat(40), scopeDigest, at(1).toISOString());
    }
    let turns = 0;
    const sweep = () => backfillReviewFindingsAsync(store, () => at(2), { batchSize: 10, maxBatches: 1, turn: async () => { turns++; } });
    for (let i = 0; i < 3; i++) {
      expect(await sweep()).toEqual({ inserted: 0, batches: 1, done: false });
      expect(store.serviceCursor("review-findings-backfill")).toBe(runs[i * 10 + 9]);
    }
    store.handle.prepare("UPDATE review_pass SET state = 'reviewed' WHERE source_run = ?").run(runs[29]!);
    for (const i of [0, 29]) store.handle.prepare("UPDATE build_review SET state = 'reviewed', findings_json = ? WHERE run = ?")
      .run(JSON.stringify({ findings: [{ severity: "HIGH", file: `src/late${i}.ts`, line: 1, scenario: `Late result ${i}.` }] }), runs[i]!);
    for (let i = 0; i < 3; i++) {
      expect(await sweep()).toEqual({ inserted: i === 1 ? 0 : 1, batches: 1, done: false });
      expect(store.serviceCursor("review-findings-reconcile")).toBe(runs[i * 10 + 9]);
      expect(store.serviceCursor("review-findings-backfill")).toBe(runs[29]);
    }
    expect(turns).toBe(6);
    expect(await sweep()).toEqual({ inserted: 0, batches: 1, done: true });
    expect(store.serviceCursor("review-findings-reconcile")).toBe(0);
    expect(store.handle.prepare("SELECT review_key FROM finding_occurrence WHERE source_run = ?").get(runs[29]!))
      .toEqual({ review_key: `build-review:${runs[29]}:final:0` });
  });

  test("BLOCKER 8 — paged backfill commits small bounded batches, yields the event loop between batches, and resumes from cursor", async () => {
    const { store, repo, root, fileTask, finishBuild } = makeWorld();
    fileTask("bf-paged");
    const head = "a".repeat(40);
    const runs: number[] = [];
    for (let i = 0; i < 12; i++) {
      const { run } = finishBuild("bf-paged", { base: "b".repeat(40), head, worktree: root });
      runs.push(run);
      store.handle.prepare("INSERT INTO build_review (run, task_id, repo, state, findings_json, queued_at, finished_at) VALUES (?, ?, ?, 'reviewed', ?, ?, ?)")
        .run(run, "bf-paged", repo, JSON.stringify({ version: 1, findings: [{ severity: "HIGH", file: `src/f${i}.ts`, line: i + 1, scenario: `Historical finding ${i}.` }] }), at(1).toISOString(), at(1).toISOString());
    }

    // Bounded sync call (`maxBatches: 1, batchSize: 4`) processes only 4 reviews and persists cursor at runs[3].
    const firstBatch = backfillReviewFindings(store, at(2), { batchSize: 4, maxBatches: 1 });
    expect(firstBatch).toBe(4);
    expect(store.serviceCursor("review-findings-backfill")).toBe(runs[3]);
    expect(findingsOfTask(store, "bf-paged")).toHaveLength(4);

    // Async paged backfill processes remaining 8 reviews in 2 batches of 4, yielding the event loop between them.
    let turnsObserved = 0;
    const res = await backfillReviewFindingsAsync(store, () => at(3), {
      batchSize: 4,
      maxBatches: 5,
      turn: async () => { turnsObserved++; },
    });
    expect(res).toEqual({ inserted: 8, batches: 2, done: true });
    expect(turnsObserved).toBeGreaterThanOrEqual(1);
    expect(store.serviceCursor("review-findings-backfill")).toBe(runs[11]);
    expect(findingsOfTask(store, "bf-paged")).toHaveLength(12);
    // Caught-up call is an immediate 0-batch O(1) no-op.
    expect(await backfillReviewFindingsAsync(store, () => at(4), { batchSize: 4 })).toEqual({ inserted: 0, batches: 0, done: true });
  });
});
