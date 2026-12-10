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
import { afterEach, describe, expect, test } from "vitest";
import { assignmentOf, finishAutomatically } from "./assignment.js";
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
import { followThroughData } from "./server/task-view-data.js";
import { register } from "./runner.js";
import { addApprover, approve, propose } from "./scope.js";
import { BUILT_IN, openStore, type Store } from "./store.js";
import { changedHistory, historySnapshot } from "./toolroll-update.js";
import { sealVerificationReceipt } from "./verification-evidence.js";
import { fakePid } from "../test/fake-pid.js";
import { v210Schema } from "../test/schema-history.js";

const T0 = new Date("2026-12-09T12:00:00.000Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const OK = { code: 0, stdout: "", stderr: "", timedOut: false, notFound: false };
const DIFF_PATCH = ["diff --git a/src/app.ts b/src/app.ts", "--- a/src/app.ts", "+++ b/src/app.ts", "@@ -1 +1,2 @@", "+export const v = 2;", ""].join("\n");

const dirs: string[] = [];
const stores: Store[] = [];
afterEach(() => {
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
  return async (_file, _args, options) => {
    seq++;
    options?.onSpawn?.(fakePid(seq));
    return {
      ...OK,
      stdout: JSON.stringify({ structured_output: { version: 1, findings }, session_id: `rev-${seq}` }),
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
  test("omitted invariantClass defaults to trust-boundary and model 'functional' on protected/auth findings is overridden", async () => {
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
      // Omitted invariantClass on an ordinary-looking file -> must still default to trust-boundary (never NULL).
      { severity: "HIGH", file: "src/math.ts", line: 1, scenario: "Division by zero returns NaN." },
      // Model claims 'functional' on a protected path -> overridden to trust-boundary.
      { severity: "HIGH", file: "src/billing/pay.ts", line: 1, scenario: "Rounding error in total.", invariantClass: "functional" },
      // Model claims 'functional' on an auth/approval scenario -> overridden to trust-boundary.
      { severity: "HIGH", file: "src/math.ts", line: 10, scenario: "Caller can bypass approval without password.", invariantClass: "functional" },
      // Truly non-protected functional finding -> stays functional.
      { severity: "HIGH", file: "src/math.ts", line: 30, scenario: "Off-by-one when formatting display label.", invariantClass: "functional" },
    ]);

    const saved = findingsOfTask(store, "t-h1");
    expect(saved).toHaveLength(4);
    // Zero build-review rows may ever have NULL invariant_class.
    for (const one of saved) expect(one.invariantClass).not.toBeNull();
    expect(saved.find(f => f.summary.includes("Division by zero"))?.invariantClass).toBe("trust-boundary");
    expect(saved.find(f => f.file === "src/billing/pay.ts")?.invariantClass).toBe("trust-boundary");
    expect(saved.find(f => f.summary.includes("bypass approval"))?.invariantClass).toBe("trust-boundary");
    expect(saved.find(f => f.summary.includes("Off-by-one"))?.invariantClass).toBe("functional");

    // Clean subsequent review with a real git diff + counted builder answers:
    // ONLY the truly functional finding auto-closes; every trust-boundary finding moves to proposed-close and keeps standing blocked.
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
    expect(after.find(f => f.summary.includes("Off-by-one"))).toMatchObject({ state: "closed", verifiedSha: head2 });
    for (const tb of after.filter(f => f.invariantClass === "trust-boundary")) {
      expect(tb.state).toBe("accepted");
      expect(tb.closureState).toBe("proposed-close");
    }
    const standing = candidateReviewStanding(store, run2, head2, scope2);
    expect(standing.passed).toBe(false);
    expect(standing.unresolvedBlockers).toHaveLength(3);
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
    maybeRequestAutoReview(store, repo, run2, true, false, at(3), root);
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
