/**
 * Pending automatic review status contract:
 * While an automatic review is configured and pending (queued or running) for the latest build,
 * status and dispatch name the reviewer and the result stays out of the Needs you view, counts,
 * handoff notifications, and the phone deck until the review finishes and a manual criterion remains.
 */
import { workRowChip } from "./task-projection.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { stubReviewRemote } from "../test/review-remotes.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "./store.js";
import { register } from "./runner.js";
import { addApprover, approve, propose } from "./scope.js";
import { storeEvidence } from "./evidence.js";
import { recordRunCheckLevel } from "./check-levels.js";
import { maybeRequestAutoReview } from "./dispose.js";
import { buildReviewOf, buildReviewPass } from "./build-review.js";
import { workCountsByProject, workIndexPage, workIndexTask, workStateRows } from "./work-index.js";
import { diagnoseTaskDispatch } from "./dispatch.js";
import { needsPerson, resultStatusOf, reviewFactsOf } from "./workspace-projection.js";
import { taskWorkSummaryOf, type WorkSummaryAccess } from "./work-summary.js";
import { assignmentOf, claimAssignment, syncAssignmentHandoffs } from "./assignment.js";
import { assignmentPresentationOf } from "./assignment-presentation.js";
import { COMPLETION_ACTION, COMPLETION_BY_MACHINE, LANDED_ACTOR } from "./result-completion.js";
import { telegramProgressCard } from "./telegram-progress.js";
import { phoneStatus, phoneTask, phoneTaskChoices } from "./telegram-status.js";
import { stageOfDispatch, taskStatusOf } from "./task-status.js";
import { projectStates } from "./agent-state.js";
import { workNeeds } from "./server/home.js";
import { NEEDS, reviewSentence, questionWhileReviewingWords } from "./needs-you.js";
import { sendFinding } from "./findings.js";
import { withWorkReads } from "./work-reads.js";
import { mintCoordinator } from "./coordinator.js";
import { mintApiToken } from "./api-tokens.js";
import { createDecisionServer } from "./serve.js";
import { closeServer, listenLocal } from "../test/test-world.js";
import { fakePid } from "../test/fake-pid.js";
import type { Runner } from "./builder.js";

const T0 = new Date("2026-12-05T10:00:00.000Z");
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const REPO = "/repos/review-pending-status";
const MANUAL_STATEMENT = "Check the phone and desktop layout by eye";

const cleanup: (() => void | Promise<void>)[] = [];
beforeEach(() => { stubReviewRemote(() => "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+new\n"); });
afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function setupWorld(reviewProvider: "codex" | "claude" = "codex") {
  const dir = mkdtempSync(join(tmpdir(), "so-review-pending-"));
  const root = join(dir, "evidence");
  const store = openStore(join(dir, "orders.db"));
  cleanup.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  store.setPhaseConfig("installation", "plan", "claude", "claude-opus-4-6", "alex", T0);
  store.setPhaseConfig("installation", "build", "claude", "claude-sonnet-4-6", "alex", T0);
  store.setPhaseConfig("installation", "review", reviewProvider, reviewProvider === "codex" ? "gpt-5.4" : "claude-opus-4-6", "alex", T0);
  store.setReviewSwitch(REPO, true, "alex", T0);
  register(store, { name: "builder-1", host: "test", capacity: 2, repos: [REPO], now: T0, newToken: () => "runner-token" });
  const alex = addApprover(store, "alex", T0);
  if (!alex.ok) throw new Error("approver bootstrap refused");
  const alexToken = alex.token;
  const access: WorkSummaryAccess = { principal: "operator", repos: [REPO], includeUnplaced: true, viewer: "alex" };

  /** Create a finished build with a manual-review criterion and checks Off so automatic review queues cleanly. */
  function createFinishedBuild(id: string): number {
    store.createTask({ id, title: `Task ${id}` }, T0);
    const ref = store.refFor("built-in", id).id;
    store.placeTask(ref, REPO, {}, T0);
    const proposed = propose(store, {
      taskId: id,
      goal: `Deliver ${id}`,
      touches: ["src/app.ts"],
      acceptance: [
        { id: "c1", statement: MANUAL_STATEMENT, how: null, evidence: ["manual-review"] },
        { id: "c2", statement: "Automated check passes", how: null, evidence: ["changed-path"] },
      ],
      now: T0,
    });
    const signed = approve(store, id, "alex", T0, proposed.digest, alexToken);
    if (!signed.ok) throw new Error(`approve failed: ${signed.reason}`);
    const authority = store.routeAuthorityFor(ref, "builder");
    if (!authority?.ok) throw new Error("route authority failed");
    const run = store.startRun({
      taskRef: ref,
      leaseId: `lease-${id}`,
      runner: "builder-1",
      branch: `toolroll/${id}`,
      worktree: join(dir, `wt-${id}`),
      route: authority.stamp,
      now: T0,
    });
    store.stampRun(run, { scopeDigest: store.getScope(id)!.digest, baseRevision: BASE });
    store.recordOutcomeFacts(run, { headRevision: HEAD, handoff: `Finished ${id}.` });
    store.finishRun(run, { outcome: "built", committed: true, now: T0 });
    store.setTaskState(id, "done", T0);
    recordRunCheckLevel(store, { id: run, taskId: id, repo: REPO }, "off", "project", T0);
    const manualDetail = `criterion "c1" requires manual-review evidence — an operator must accept it before this can verify`;
    store.saveProofVerdict(run, "short", [manualDetail], T0, [
      { id: "c1", statement: MANUAL_STATEMENT, requiredEvidence: ["manual-review"], state: "manual-review", detail: [manualDetail], answered: [{ kind: "manual-review", ref: "Ready to inspect" }], review: null },
      { id: "c2", statement: "Automated check passes", requiredEvidence: ["changed-path"], state: "pass", detail: [], answered: [{ kind: "changed-path", ref: "src/app.ts" }], review: null },
    ], "short");
    storeEvidence(store, root, run, "terminal-diff", "diff.patch", Buffer.from(`diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+new\n`), "git diff", T0, { captureStatus: "ok" });
    return run;
  }

  return { store, root, access, createFinishedBuild };
}

const cleanReviewer = (): Runner => async (_file, args, options) => {
  options?.onSpawn?.(fakePid(1));
  const prompt = options?.stdin ?? (args.includes("-p") ? args[args.indexOf("-p") + 1] ?? "" : "");
  const invariants = [...new Set([...prompt.matchAll(/^\| ([^\s:]+:[^\s[]+) \[/gm)].map(m => m[1]!))]
    .map(id => ({ id, status: "satisfied" as const, note: "Verified." }));
  return {
    code: 0,
    timedOut: false,
    notFound: false,
    stdout: JSON.stringify({ structured_output: { version: 1, findings: [], ...(invariants.length === 0 ? {} : { invariants }) }, session_id: "review-1" }),
    stderr: "",
  };
};

describe("pending automatic review stays out of Needs you", () => {
  test.each([
    [LANDED_ACTOR, "Merged on main"],
    ["operator:sam", COMPLETION_BY_MACHINE],
    ["operator:sam", null],
  ] as const)("a saved completion stays complete with manual criteria (%s, %s)", (actor, detail) => {
    const { store, root, access, createFinishedBuild } = setupWorld();
    const id = "finished", runId = createFinishedBuild(id);
    const read = () => assignmentOf(store, id, T0, access, root)!;
    const outcome = read().receipt!.digest;
    store.recordAction({ at: T0.toISOString(), actor, repo: REPO, taskId: id, runId, action: COMPLETION_ACTION, outcome, source: "work", detail });
    const current = read();
    expect(current.state).toBe("complete");
    expect.soft(assignmentPresentationOf(current).taskStatus.headline).toBe("Complete");
    expect.soft(workIndexTask(store, id, T0, access, root)?.status.label).toBe("Complete");
    expect(workIndexPage(store, T0, access, { view: "needs-you", root }).totals["needs-you"]).toBe(0);
    expect.soft(phoneTask(store, [REPO], id, T0, root).split("\n")[4]).toBe("Complete");
    expect.soft(phoneTaskChoices(store, [REPO], T0, id, 1, root)).toMatchObject([{ label: "Complete", group: "Complete" }]);
    expect(phoneStatus(store, [REPO], T0, null, root)).not.toContain("Needs attention");
  });

  test("queued and running automatic review reads Reviewing with reviewer name, stays out of Needs you, counts, handoffs and phone views, and enters Needs you with manual-check ask once reviewed", async () => {
    const { store, root, access, createFinishedBuild } = setupWorld("codex");
    const run = createFinishedBuild("admission-rule");

    // Queue automatic review (Codex queued behind busy builders).
    maybeRequestAutoReview(store, REPO, run, true, false, T0, root);
    expect(buildReviewOf(store, run)).toMatchObject({ state: "pending" });

    // Claim the assignment as a coordinator so syncAssignmentHandoffs would fire if it were ready-to-check.
    const coord = mintCoordinator(store, { name: "lead", repos: [REPO], by: "alex", now: T0 });
    if (!coord.ok) throw new Error("coordinator mint failed");
    expect(claimAssignment(store, "admission-rule", { kind: "coordinator", id: coord.cid, label: "lead" }, T0, root).ok).toBe(true);
    syncAssignmentHandoffs(store, T0, [REPO], root);
    const handoffsWhilePending = store.handle.prepare("SELECT * FROM notification WHERE kind = 'assignment-handoff'").all();
    expect(handoffsWhilePending).toHaveLength(0);

    // 1. Work index: absent from needs-you and ready views & counts; present in all as Reviewing.
    const needsPage = workIndexPage(store, T0, access, { view: "needs-you", root });
    expect(needsPage.items).toEqual([]);
    expect(needsPage.totals["needs-you"]).toBe(0);
    expect(needsPage.totals.ready).toBe(0);
    expect(needsPage.groups.review).toBe(0);
    expect(needsPage.asks.review).toBe(0);

    const allPage = workIndexPage(store, T0, access, { view: "all", root });
    expect(allPage.items).toHaveLength(1);
    const item = allPage.items[0]!;
    expect(item.rootId).toBe("admission-rule");
    expect(item.assignmentState).toBe("checking");
    expect(item.ask).toBeNull();
    expect(item.askGroup).toBeNull();
    expect(item.chip).toBeNull();
    expect(item.status.label).toBe("Reviewing");
    expect(workRowChip(item)).toEqual({ word: "Reviewing", tone: "live" });
    expect(item.status.detail).toBe("Assigned to Codex.");
    expect(item.status.views).not.toContain("needs-you");
    expect(item.status.views).not.toContain("ready");
    expect(item.primaryAction).toMatchObject({ code: "open-result", label: "Open result", access: "read", target: { taskId: "admission-rule", runId: run } });
    // Single-task lookup and kept-copy read agree.
    expect(workIndexTask(store, "admission-rule", T0, access, root)).toEqual(item);
    expect(withWorkReads(() => workIndexPage(store, T0, access, { view: "needs-you", root }).items)).toEqual([]);

    // Project counts, agent-state counts, and Home/Work needs (shared by phone deck work.rows).
    const byProject = workCountsByProject(store, T0, access);
    expect(byProject[0]?.totals["needs-you"]).toBe(0);
    expect(byProject[0]?.totals.ready).toBe(0);

    const states = projectStates(store, access, "alex", T0, root);
    expect(states[0]?.counts["needs-you"]).toBe(0);
    expect(states[0]?.counts.waiting).toBe(1);

    const needs = workNeeds({ store, now: T0, access, evidenceRoot: root, project: REPO, projects: [{ path: REPO, name: "repo" }], chat: false, canAnswer: true, approver: true, closedDoor: () => null }, allPage, false);
    expect(needs.total).toBe(0);
    expect(needs.tasks).toBe(0);
    expect(needs.groups).toEqual([]);

    // 2. Dispatch diagnosis & work summary & assignment status.
    const dispatch = diagnoseTaskDispatch(store, "admission-rule", T0);
    expect(dispatch).toMatchObject({
      code: "reviewing",
      condition: "waiting",
      summary: "Reviewing",
      detail: "Assigned to Codex.",
      action: null,
    });
    expect(needsPerson(dispatch)).toBe(false);
    expect(stageOfDispatch(dispatch!)).toEqual({ stage: "reviewing" });

    const summary = taskWorkSummaryOf(store, "admission-rule", T0, access)!;
    expect(summary.status.label).toBe("Reviewing");
    expect(summary.status.detail).toBe("Assigned to Codex.");
    expect(summary.status.views).not.toContain("needs-you");

    const assignment = assignmentOf(store, "admission-rule", T0, access, root)!;
    expect(assignment.state).toBe("checking");
    expect(assignment.handoff).toBeNull();
    const presentation = assignmentPresentationOf(assignment);
    expect(presentation.taskStatus.headline).toBe("Reviewing");
    expect(presentation.taskStatus.details.map(row => row.key)).toEqual(expect.arrayContaining(["checks", "requirements"]));
    expect(telegramProgressCard(store, store.getRun(run)!, "admission-rule", REPO, T0, root).status.headline).toBe("Reviewing");
    expect(presentation.taskStatus.sentence).toBe("Assigned to Codex.");
    expect(presentation.status.views).not.toContain("needs-you");

    // 3. Running automatic review (open reviewer run, build_review still pending): stays Reviewing, never result-needs-attention.
    const req = store.openReviewRequests()[0]!;
    const admitted = store.admitReview(req.id, { runner: "builder-1", token: "runner-token", provider: "codex", model: "gpt-5.4" }, T0);
    expect(admitted.ok).toBe(true);
    if (!admitted.ok) throw new Error("admitReview failed");
    store.handle.prepare("UPDATE build_review SET reviewer_run = ? WHERE run = ?").run(admitted.reviewerRunId, run);

    const runningNeeds = workIndexPage(store, T0, access, { view: "needs-you", root });
    expect(runningNeeds.items).toEqual([]);
    expect(runningNeeds.totals["needs-you"]).toBe(0);
    const runningItem = workIndexTask(store, "admission-rule", T0, access, root)!;
    expect(runningItem.status.label).toBe("Reviewing");
    expect(runningItem.status.detail).toBe("Assigned to Codex.");
    expect(runningItem.ask).toBeNull();
    const runningDispatch = diagnoseTaskDispatch(store, "admission-rule", T0)!;
    expect(runningDispatch).toMatchObject({ code: "reviewing", condition: "waiting", summary: "Reviewing", detail: "Assigned to Codex.", action: null });
    expect(needsPerson(runningDispatch)).toBe(false);

    // 4. Finish the automatic review cleanly -> item returns to Needs you with the manual-review ask.
    const T1 = new Date(T0.getTime() + 60_000);
    store.finishRun(admitted.reviewerRunId, { outcome: "no-change", reason: "reviewed", now: T1 });
    store.handle.prepare("UPDATE build_review SET state = 'reviewed', findings_json = ?, finished_at = ? WHERE run = ?")
      .run(JSON.stringify({ version: 1, findings: [] }), T1.toISOString(), run);
    store.bumpWake();

    const afterNeeds = workIndexPage(store, T1, access, { view: "needs-you", root });
    expect(afterNeeds.items).toHaveLength(1);
    expect(afterNeeds.totals["needs-you"]).toBe(1);
    expect(afterNeeds.totals.ready).toBe(1);
    expect(afterNeeds.groups.review).toBe(1);
    expect(afterNeeds.asks.review).toBe(1);

    const afterItem = afterNeeds.items[0]!;
    expect(afterItem.rootId).toBe("admission-rule");
    expect(afterItem.assignmentState).toBe("ready-to-check");
    expect(afterItem.ask).toBe("review");
    expect(afterItem.status.label).toBe("Needs you");
    expect(afterItem.status.detail).toBe(`Check this requirement yourself, then accept it: ${MANUAL_STATEMENT}`);
    expect(afterItem.status.views).toContain("needs-you");

    const afterProjectStates = projectStates(store, access, "alex", T1, root);
    expect(afterProjectStates[0]?.counts["needs-you"]).toBe(1);

    const afterWorkNeeds = workNeeds({ store, now: T1, access, evidenceRoot: root, project: REPO, projects: [{ path: REPO, name: "repo" }], chat: false, canAnswer: true, approver: true, closedDoor: () => null }, afterNeeds, false);
    expect(afterWorkNeeds.total).toBe(1);
    expect(afterWorkNeeds.tasks).toBe(1);

    const afterAssignment = assignmentOf(store, "admission-rule", T1, access, root)!;
    expect(afterAssignment.state).toBe("ready-to-check");
    expect(afterAssignment.handoff?.kind).toBe("result");
    const afterPresentation = assignmentPresentationOf(afterAssignment);
    expect(afterPresentation.taskStatus.headline).toBe("Needs you");
    expect(afterPresentation.taskStatus.sentence).toBe(`Check this requirement yourself, then accept it: ${MANUAL_STATEMENT}`);

    // Now the single ready-to-check handoff notification fires once.
    syncAssignmentHandoffs(store, T1, [REPO], root);
    const handoffsAfter = store.handle.prepare("SELECT subject FROM notification WHERE kind = 'assignment-handoff'").all();
    expect(handoffsAfter).toHaveLength(1);
    expect(handoffsAfter[0]).toMatchObject({ subject: "Ready" });
  });

  test("running buildReviewPass moves a pending task from Reviewing into Needs you with manual-check ask", async () => {
    const { store, root, access, createFinishedBuild } = setupWorld("claude");
    const run = createFinishedBuild("check-notify");
    maybeRequestAutoReview(store, REPO, run, true, false, T0, root);

    // Pending: absent from needs-you, names Claude.
    expect(workIndexPage(store, T0, access, { view: "needs-you", root }).items).toEqual([]);
    expect(workIndexTask(store, "check-notify", T0, access, root)?.status).toMatchObject({
      label: "Reviewing",
      detail: "Assigned to Claude.",
    });

    // Run buildReviewPass end-to-end.
    const T1 = new Date(T0.getTime() + 30_000);
    const reports = await buildReviewPass(store, {
      runner: "builder-1",
      token: "runner-token",
      repos: [REPO],
      root,
      clock: () => T1,
      agent: cleanReviewer(),
    });
    expect(reports).toEqual([{ run, outcome: "reviewed", detail: "0 findings, 0 high" }]);

    // After review finishes: in needs-you with manual-review ask.
    const needs = workIndexPage(store, T1, access, { view: "needs-you", root });
    expect(needs.items).toHaveLength(1);
    expect(needs.items[0]!.status).toMatchObject({
      label: "Needs you",
      detail: `Check this requirement yourself, then accept it: ${MANUAL_STATEMENT}`,
    });
  });

  test("a review that settles as not-reviewed never stays hidden and returns to Needs you", () => {
    const { store, root, access, createFinishedBuild } = setupWorld("codex");
    const run = createFinishedBuild("lead-approves-plans");
    maybeRequestAutoReview(store, REPO, run, true, false, T0, root);
    expect(workIndexPage(store, T0, access, { view: "needs-you", root }).totals["needs-you"]).toBe(0);

    // Mark review as not-reviewed (timeout/error fallback).
    const T1 = new Date(T0.getTime() + 60_000);
    store.handle.prepare("UPDATE build_review SET state = 'not-reviewed', reason = 'the reviewer timed out', finished_at = ? WHERE run = ?")
      .run(T1.toISOString(), run);

    const needs = workIndexPage(store, T1, access, { view: "needs-you", root });
    expect(needs.totals["needs-you"]).toBe(1);
    expect(needs.items[0]!.status).toMatchObject({
      label: "Needs you",
      detail: "This result's review standing did not pass. Review it again before accepting.",
    });
  });

  test("falls back to 'the automatic review' when no reviewer name resolves", () => {
    expect(reviewSentence(null)).toBe("Automatic review is pending.");
    expect(taskStatusOf({ stage: "reviewing" })).toMatchObject({
      headline: "Reviewing",
      tone: "live",
      sentence: "Automatic review is pending.",
      need: null,
    });
    const status = resultStatusOf({
      runId: 1,
      role: "builder",
      outcome: "built",
      verdict: "short",
      reasons: [],
      accepted: false,
      review: reviewFactsOf(null, () => false, true, null),
    });
    expect(status).toMatchObject({
      token: "reviewing",
      label: "Reviewing",
      detail: "Automatic review is pending.",
      tone: "live",
    });
  });

  test("workIndexPage tolerates an older database without the build_review table", () => {
    const { store, access } = setupWorld("codex");
    store.handle.exec("DROP TABLE build_review");
    const page = workIndexPage(store, T0, access, { view: "all" });
    expect(page.items).toEqual([]);
    expect(page.totals["needs-you"]).toBe(0);
  });

  test("the Work and phone-deck /work/rows endpoint excludes pending reviews from needs-you and surfaces them once reviewed", async () => {
    const { store, root, createFinishedBuild } = setupWorld("codex");
    const run = createFinishedBuild("admission-rule");
    maybeRequestAutoReview(store, REPO, run, true, false, T0, root);

    const token = mintApiToken();
    store.createApiToken({ id: token.id, account: "alex", name: "phone", secretHash: token.hash, access: "read", expiresAt: "2099-01-01T00:00:00.000Z", by: "alex" }, T0);
    const server = createDecisionServer({ store, evidenceRoot: root, repos: [REPO], clock: () => T0 });
    cleanup.push(() => closeServer(server));
    const base = await listenLocal(server);

    // A refused token answers with the sign-in page: fail on that, not on JSON parsing.
    const rowsOf = async (view: string): Promise<unknown> => {
      const res = await fetch(`${base}/work/rows?view=${view}`, { headers: { authorization: `Bearer ${token.token}`, accept: "application/json" } });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type") ?? "").toContain("application/json");
      return res.json();
    };
    const pendingNeeds = await rowsOf("needs-you") as { needsCount: number; rows: unknown[]; needs: unknown[] };
    expect(pendingNeeds.needsCount).toBe(0);
    expect(pendingNeeds.rows).toEqual([]);
    expect(pendingNeeds.needs).toEqual([]);

    const pendingAll = await rowsOf("all") as { needsCount: number; rows: { id: string; word: { word: string; tone: string }; detail: string; need: unknown }[] };
    expect(pendingAll.needsCount).toBe(0);
    expect(pendingAll.rows).toHaveLength(1);
    expect(pendingAll.rows[0]).toMatchObject({
      id: "admission-rule",
      word: { word: "Reviewing", tone: "live" },
      detail: "Assigned to Codex.",
      need: null,
    });

    // Settle the automatic review -> now appears in /work/rows?view=needs-you with the manual-review ask.
    store.handle.prepare("UPDATE build_review SET state = 'reviewed', findings_json = ?, finished_at = ? WHERE run = ?")
      .run(JSON.stringify({ version: 1, findings: [] }), T0.toISOString(), run);
    store.bumpWake();

    const settledNeeds = await rowsOf("needs-you") as { needsCount: number; rows: { id: string; ask: string | null; word: { word: string; tone: string }; detail: string }[] };
    expect(settledNeeds.needsCount).toBe(1);
    expect(settledNeeds.rows).toHaveLength(1);
    expect(settledNeeds.rows[0]).toMatchObject({
      id: "admission-rule",
      ask: "review",
      word: { word: "Ready" },
      detail: `Check this requirement yourself, then accept it: ${MANUAL_STATEMENT}`,
    });
  });

  test("a held finding on the family stays out of Needs you while the latest build is pending automatic review, then returns once reviewed", () => {
    const { store, root, access, createFinishedBuild } = setupWorld("codex");
    const run = createFinishedBuild("held-finding-pending");
    const sent = sendFinding(store, { taskId: "held-finding-pending", source: "person", by: "alex", summary: "Check edge case before shipping." }, T0);
    if (!sent.ok) throw new Error(sent.message);
    store.handle.prepare("UPDATE finding SET state = 'with-person' WHERE id = ?").run(sent.id);

    maybeRequestAutoReview(store, REPO, run, true, false, T0, root);
    expect(buildReviewOf(store, run)).toMatchObject({ state: "pending" });

    // While automatic review is pending: absent from Needs you and its count; status and dispatch say Reviewing.
    const pendingNeeds = workIndexPage(store, T0, access, { view: "needs-you", root });
    expect(pendingNeeds.items).toEqual([]);
    expect(pendingNeeds.totals["needs-you"]).toBe(0);
    expect(workStateRows(store, T0, access)).toMatchObject([{ rootId: "held-finding-pending", code: "reviewing", needs: false }]);

    const pendingItem = workIndexTask(store, "held-finding-pending", T0, access, root)!;
    expect(pendingItem.status.label).toBe("Reviewing");
    expect(pendingItem.status.detail).toBe("Assigned to Codex.");
    expect(pendingItem.status.views).not.toContain("needs-you");
    expect(pendingItem.ask).toBeNull();

    const pendingDispatch = diagnoseTaskDispatch(store, "held-finding-pending", T0)!;
    expect(pendingDispatch).toMatchObject({ code: "reviewing", condition: "waiting", summary: "Reviewing", detail: "Assigned to Codex.", action: null });
    expect(needsPerson(pendingDispatch)).toBe(false);

    const pendingSummary = taskWorkSummaryOf(store, "held-finding-pending", T0, access)!;
    expect(pendingSummary.status).toMatchObject({ token: "reviewing", label: "Reviewing", detail: "Assigned to Codex.", rank: 2 });
    expect(pendingSummary.status.views).not.toContain("needs-you");

    const pendingAssignment = assignmentOf(store, "held-finding-pending", T0, access, root)!;
    expect(pendingAssignment.state).toBe("checking");
    // Pages read the assignment together with its work status, as here.
    const pendingPresentation = assignmentPresentationOf(pendingAssignment, { workStatus: pendingSummary.status });
    expect(pendingPresentation.taskStatus.headline).toBe("Reviewing");
    expect(pendingPresentation.taskStatus.sentence).toBe("Assigned to Codex.");
    expect(pendingPresentation.status.views).not.toContain("needs-you");

    // Once build_review settles as reviewed, finding-held returns to Needs you.
    const T1 = new Date(T0.getTime() + 60_000);
    store.handle.prepare("UPDATE build_review SET state = 'reviewed', findings_json = ?, finished_at = ? WHERE run = ?")
      .run(JSON.stringify({ version: 1, findings: [] }), T1.toISOString(), run);
    store.bumpWake();

    const afterNeeds = workIndexPage(store, T1, access, { view: "needs-you", root });
    expect(afterNeeds.items).toHaveLength(1);
    expect(afterNeeds.totals["needs-you"]).toBe(1);
    expect(afterNeeds.items[0]!.status).toMatchObject({ label: "Needs you", detail: NEEDS.finding.sentence({}) });
    expect(afterNeeds.items[0]!.primaryAction).toMatchObject({ code: "inspect-findings", label: "Open finding" });
    expect(workStateRows(store, T1, access)).toMatchObject([{ rootId: "held-finding-pending", code: "finding-held", needs: true }]);

    const afterSummary = taskWorkSummaryOf(store, "held-finding-pending", T1, access)!;
    expect(afterSummary.status).toMatchObject({ token: "finding-held", label: "Needs you", detail: NEEDS.finding.sentence({}) });
    expect(afterSummary.status.views).toContain("needs-you");

    const afterAssignment = assignmentOf(store, "held-finding-pending", T1, access, root)!;
    const afterPresentation = assignmentPresentationOf(afterAssignment, { workStatus: afterSummary.status });
    expect(afterPresentation.taskStatus.headline).toBe("Needs you");
    expect(afterPresentation.taskStatus.sentence).toBe(NEEDS.finding.sentence({}));
  });

  test("an operator hold on a finished task with a pending automatic review reads reviewing and stays out of Needs you until review settles", () => {
    const { store, root, access, createFinishedBuild } = setupWorld("codex");
    const run = createFinishedBuild("held-task-pending");
    const ref = store.lookupRef("held-task-pending")!.id;
    store.hold(ref, "waiting on release window", null, T0);

    maybeRequestAutoReview(store, REPO, run, true, false, T0, root);
    expect(buildReviewOf(store, run)).toMatchObject({ state: "pending" });

    expect(workStateRows(store, T0, access)).toMatchObject([{ rootId: "held-task-pending", code: "reviewing", needs: false }]);
    const pendingNeeds = workIndexPage(store, T0, access, { view: "needs-you", root });
    expect(pendingNeeds.items).toEqual([]);
    expect(pendingNeeds.totals["needs-you"]).toBe(0);

    const pendingItem = workIndexTask(store, "held-task-pending", T0, access, root)!;
    expect(pendingItem.status.label).toBe("Reviewing");
    expect(pendingItem.status.detail).toBe("Assigned to Codex.");
    expect(pendingItem.status.views).not.toContain("needs-you");
    expect(pendingItem.ask).toBeNull();

    const pendingDispatch = diagnoseTaskDispatch(store, "held-task-pending", T0)!;
    expect(pendingDispatch).toMatchObject({ code: "reviewing", condition: "waiting", summary: "Reviewing", detail: "Assigned to Codex.", action: null });
    expect(needsPerson(pendingDispatch)).toBe(false);

    // Once the automatic review settles, the operator hold surfaces as result-needs-attention in Needs you.
    const T1 = new Date(T0.getTime() + 60_000);
    store.handle.prepare("UPDATE build_review SET state = 'reviewed', findings_json = ?, finished_at = ? WHERE run = ?")
      .run(JSON.stringify({ version: 1, findings: [] }), T1.toISOString(), run);
    store.bumpWake();

    expect(workStateRows(store, T1, access)).toMatchObject([{ rootId: "held-task-pending", code: "result-needs-attention", needs: true }]);
    const afterNeeds = workIndexPage(store, T1, access, { view: "needs-you", root });
    expect(afterNeeds.items).toHaveLength(1);
    expect(afterNeeds.totals["needs-you"]).toBe(1);
  });

  test("a failed reviewer attempt whose retry projection is retryable stays Reviewing with no manual-check ask while build_review is still pending", () => {
    const { store, root, access, createFinishedBuild } = setupWorld("codex");
    const run = createFinishedBuild("failed-attempt-pending");
    maybeRequestAutoReview(store, REPO, run, true, false, T0, root);

    // Admit the automatic review request, record reviewer_run, then fail the reviewer attempt while build_review stays pending.
    const req = store.openReviewRequests()[0]!;
    const admitted = store.admitReview(req.id, { runner: "builder-1", token: "runner-token", provider: "codex", model: "gpt-5.4" }, T0);
    expect(admitted.ok).toBe(true);
    if (!admitted.ok) throw new Error("admitReview failed");
    store.handle.prepare("UPDATE build_review SET reviewer_run = ? WHERE run = ?").run(admitted.reviewerRunId, run);
    store.finishRun(admitted.reviewerRunId, { outcome: "failed", reason: "reviewer-timeout", now: T0 });

    expect(store.reviewRetryStateOf(run)?.state).toBe("retryable");
    expect(buildReviewOf(store, run)).toMatchObject({ state: "pending" });

    const pendingDispatch = diagnoseTaskDispatch(store, "failed-attempt-pending", T0)!;
    expect(pendingDispatch).toMatchObject({
      code: "reviewing",
      condition: "waiting",
      summary: "Reviewing",
      detail: "Assigned to Codex.",
      action: null,
      review: { state: "retryable" },
    });
    expect(needsPerson(pendingDispatch)).toBe(false);

    const pendingSummary = taskWorkSummaryOf(store, "failed-attempt-pending", T0, access)!;
    expect(pendingSummary.status).toMatchObject({
      token: "reviewing",
      label: "Reviewing",
      detail: "Assigned to Codex.",
      rank: 2,
    });
    expect(pendingSummary.status.views).not.toContain("needs-you");

    const pendingNeeds = workIndexPage(store, T0, access, { view: "needs-you", root });
    expect(pendingNeeds.items).toEqual([]);
    expect(pendingNeeds.totals["needs-you"]).toBe(0);
    const pendingItem = workIndexTask(store, "failed-attempt-pending", T0, access, root)!;
    expect(pendingItem.status.label).toBe("Reviewing");
    expect(pendingItem.status.detail).toBe("Assigned to Codex.");
    expect(pendingItem.ask).toBeNull();

    // Once build_review settles as not-reviewed, the failed-review blocker surfaces in Needs you.
    const T1 = new Date(T0.getTime() + 60_000);
    store.handle.prepare("UPDATE build_review SET state = 'not-reviewed', reason = 'reviewer timed out', finished_at = ? WHERE run = ?")
      .run(T1.toISOString(), run);
    store.bumpWake();

    const afterNeeds = workIndexPage(store, T1, access, { view: "needs-you", root });
    expect(afterNeeds.items).toHaveLength(1);
    expect(afterNeeds.totals["needs-you"]).toBe(1);
    expect(afterNeeds.items[0]!.status).toMatchObject({
      label: "Needs you",
      detail: "This result's review standing did not pass. Review it again before accepting.",
    });
    const afterDispatch = diagnoseTaskDispatch(store, "failed-attempt-pending", T1)!;
    expect(afterDispatch.code).toBe("needs-verification");
    expect(afterDispatch.action).toBe("open-result");
  });

  test("a pending automatic review with no open decision reads reviewing; an open decision stays in Needs you with the decision words, never the manual-check ask", () => {
    const { store, root, access, createFinishedBuild } = setupWorld("codex");
    const run = createFinishedBuild("decision-pending");
    maybeRequestAutoReview(store, REPO, run, true, false, T0, root);
    expect(buildReviewOf(store, run)).toMatchObject({ state: "pending" });

    // Review pending, no decision: Reviewing, out of Needs you and its count.
    expect(workStateRows(store, T0, access)).toMatchObject([{ rootId: "decision-pending", code: "reviewing", needs: false }]);
    const quiet = workIndexPage(store, T0, access, { view: "needs-you", root });
    expect(quiet.items).toEqual([]);
    expect(quiet.totals["needs-you"]).toBe(0);
    const waiting = workIndexTask(store, "decision-pending", T0, access, root)!;
    expect(waiting.status.label).toBe("Reviewing");
    expect(waiting.status.detail).toBe("Assigned to Codex.");
    expect(waiting.status.views).not.toContain("needs-you");
    expect(diagnoseTaskDispatch(store, "decision-pending", T0)).toMatchObject({ code: "reviewing", summary: "Reviewing", detail: "Assigned to Codex." });

    // Review still pending, an open question on the build: Needs you, with words that name the question.
    const T1 = new Date(T0.getTime() + 60_000);
    const decisionId = store.saveDecision({ run, urgency: "blocking", recap: "two ways", question: "Which way?",
      options: [{ id: "a", label: "way a", consequence: "fine", reversible: true }], recommendation: "a" }, T1);
    store.bumpWake();
    expect(buildReviewOf(store, run)).toMatchObject({ state: "pending" });

    const words = questionWhileReviewingWords();
    expect(words).toBe("A question waits for you; the automatic review is still running.");
    expect(workStateRows(store, T1, access)).toMatchObject([{ rootId: "decision-pending", code: "waiting-decision", needs: true }]);
    const asked = workIndexPage(store, T1, access, { view: "needs-you", root });
    expect(asked.items).toHaveLength(1);
    expect(asked.totals["needs-you"]).toBe(1);
    const item = asked.items[0]!;
    expect(item.status).toMatchObject({ label: "Needs you", detail: words });
    expect(item.status.views).toContain("needs-you");
    expect(item.primaryAction).toMatchObject({ code: "answer-decision", label: "Answer the question", target: { decisionId } });
    expect(JSON.stringify(item)).not.toContain("Check this requirement yourself");
    const single = workIndexTask(store, "decision-pending", T1, access, root)!;
    expect(single.status.detail).toBe(words);
    expect(JSON.stringify(single)).not.toContain("Check this requirement yourself");
  });

  test("the Work list, the task summary and the task page say the same words for an open question while the automatic review is pending", async () => {
    const { store, root, access, createFinishedBuild } = setupWorld("codex");
    const run = createFinishedBuild("question-reviewing");
    maybeRequestAutoReview(store, REPO, run, true, false, T0, root);
    const decisionId = store.saveDecision({ run, urgency: "blocking", recap: "two ways", question: "Which way?",
      options: [{ id: "a", label: "way a", consequence: "fine", reversible: true }], recommendation: "a" }, T0);
    store.bumpWake();
    expect(buildReviewOf(store, run)).toMatchObject({ state: "pending" });
    const words = questionWhileReviewingWords();

    // Work list (needs-you view and the single row).
    const listed = workIndexPage(store, T0, access, { view: "needs-you", root }).items;
    expect(listed).toHaveLength(1);
    expect(listed[0]!.status.detail).toBe(words);
    expect(listed[0]!.primaryAction).toMatchObject({ code: "answer-decision", target: { decisionId } });
    expect(workIndexTask(store, "question-reviewing", T0, access, root)!.status.detail).toBe(words);

    // Task summary: the same sentence, the answer action kept and the question itself still on the decision.
    const summary = taskWorkSummaryOf(store, "question-reviewing", T0, access)!;
    expect(summary.status).toMatchObject({ token: "waiting-decision", detail: words, action: { label: "Answer question" } });
    expect(summary.status.views).toContain("needs-you");

    // Task page: the server-rendered status reads the same words.
    const token = mintApiToken();
    store.createApiToken({ id: token.id, account: "alex", name: "phone", secretHash: token.hash, access: "read", expiresAt: "2099-01-01T00:00:00.000Z", by: "alex" }, T0);
    const server = createDecisionServer({ store, evidenceRoot: root, repos: [REPO], clock: () => T0 });
    cleanup.push(() => closeServer(server));
    const base = await listenLocal(server);
    const page = await fetch(`${base}/t/question-reviewing`, { headers: { authorization: `Bearer ${token.token}` } });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain(words.replace(/'/g, "&#39;"));
    expect(html).toContain("Which way?");

    for (const surface of [JSON.stringify(listed), JSON.stringify(summary), html]) expect(surface).not.toContain("Check this requirement yourself");
  });
});
