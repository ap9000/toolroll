/**
 * The work projection computes its dispatch facts (authority seals, sign-in pauses, builders, capabilities, blockers,
 * scope validity) only for versions that can still read them: a settled version (done, cancelled, failed) is classified
 * before the first branch that does (work-index.ts LAZY). Each case here puts one task in the one state those facts
 * decide, moves it through every settled state and back, and reads the same row again: a fact computed for the wrong
 * states (or not computed where a row needs it) changes a row here. Read through a request's kept copy and bare.
 */
import { afterEach, expect, test } from "vitest";
import { notInstalledWords } from "./agent-detect.js";
import { resolve } from "node:path";
import { workNeeds } from "./server/home.js";
import { NO_HOME_ASKS, setupAsks } from "./server/home-asks.js";
import { buildTasksView } from "./server/work-view-data.js";
import { pauseForAuth } from "./provider-auth.js";
import { STORAGE_HOLD_PREFIX } from "./needs-you.js";
import { collectNeeds } from "./needs-cli.js";
import { register } from "./runner.js";
import { addApprover, approve } from "./scope.js";
import { openStore, type Store, type TaskState } from "./store.js";
import { workCountsByProject, workIndexPage, workIndexTask, workOutcomeRows, workStateRows, type WorkIndexItem } from "./work-index.js";
import { withWorkReads } from "./work-reads.js";
import type { WorkSummaryAccess } from "./work-summary.js";

const T0 = new Date("2026-09-08T16:00:00.000Z");
const REPO = resolve("lazy-facts-test-repo");
const operator: WorkSummaryAccess = { principal: "operator", repos: null, includeUnplaced: true };
let store: Store;
afterEach(() => store?.close());

/** A placed task with approved terms (as dispatch.test.ts files one); with no models chosen, unapproved. */
function setup(models = true, extra: string[] = []): string {
  store = openStore(":memory:");
  if (models) for (const phase of ["build", "plan", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", T0);
  const added = addApprover(store, "operator", T0);
  if (!added.ok) throw new Error("approver bootstrap refused");
  for (const id of ["t-blocker", "t-lazy", ...extra]) {
    store.createTask({ id, title: id }, T0);
    store.placeTask(store.refFor("built-in", id).id, REPO);
    store.saveScope({ taskId: id, goal: `finish ${id}`, outOfScope: null, touches: [], acceptance: [], budgetMicrousd: null, proposedAt: T0.toISOString(), digest: `digest-${id}`, approvedAt: null, approvedBy: null, approvedDigest: null });
    if (!models) continue; // no models chosen: nothing can be approved (the no-agent case plans first)
    const signed = approve(store, id, "operator", T0, store.getScope(id)?.digest ?? "", added.token);
    if (!signed.ok) throw new Error(`approval refused: ${signed.reason}`);
  }
  return "t-lazy";
}
const enroll = (at = T0) => register(store, { name: "worker", host: "test", capacity: 1, repos: [REPO], now: at, newToken: () => "runner-token" });
const setState = (id: string, state: TaskState) => store.raw().prepare("UPDATE task SET state = ? WHERE id = ?").run(state, id);
/** The task's row as the list, the task page and a request's kept copy read it (all three must agree). */
function rowOf(id: string): WorkIndexItem {
  const listed = workIndexPage(store, T0, operator, { limit: 100 }).items.find(one => one.activeTaskId === id);
  if (listed === undefined) throw new Error(`${id} is not listed`);
  expect(listed).not.toHaveProperty("archiveVersion");
  expect(workIndexTask(store, id, T0, operator)).toEqual(listed);
  expect(withWorkReads(() => workIndexPage(store, T0, operator, { limit: 100 }).items.find(one => one.activeTaskId === id))).toEqual(listed);
  return listed;
}
/** The row in its active state (`act`: its primary action), then done, cancelled and failed, then active again, unchanged. */
function cycles(id: string, act: string, detail?: RegExp): void {
  const active = rowOf(id);
  expect(active.primaryAction?.code, JSON.stringify(active.status)).toBe(act);
  if (detail !== undefined) expect(active.status.detail).toMatch(detail);
  for (const state of ["done", "cancelled", "failed"] as const) {
    setState(id, state);
    const settled = rowOf(id);
    expect(settled.state).toBe(state);
    expect(settled.primaryAction?.code).not.toBe(act);
    if (state === "cancelled") expect(settled.status.label).toBe("Cancelled");
    if (state === "done") expect(settled.assignmentState).toBe("needs-decision");
  }
  setState(id, "queued");
  expect(rowOf(id)).toEqual(active);
}

test("worker_count: no builder connected", () => {
  cycles(setup(), "start-worker", /No builder works on this project/);
});

test("an unavailable builder keeps its install instructions in the waiting row", () => {
  const id = setup();
  enroll();
  store.recordProviderReadiness("worker", [{ provider: "claude", state: "unavailable", reason: "not installed", probe: "path" }], T0);
  const row = rowOf(id), words = notInstalledWords("claude")!;
  expect(row.status).toMatchObject({ label: words.title, detail: words.sentence });
});

test("online_count: the builder stopped checking in", () => {
  const id = setup();
  enroll(new Date(T0.getTime() - 3_600_000));
  cycles(id, "start-worker");
});

test("ten tasks waiting for one offline builder raise one ask before paging", () => {
  setup(true, Array.from({ length: 8 }, (_, i) => `offline-${i}`));
  enroll(new Date(T0.getTime() - 3_600_000));
  const check = () => {
    const needs = workIndexPage(store, T0, operator, { view: "needs-you", limit: 1 });
    expect(needs.totals).toMatchObject({ all: 10, "needs-you": 1, queued: 9 });
    expect(needs.nextCursor).toBeNull();
    expect(needs.items[0]?.primaryAction?.code).toBe("start-worker");
    const waiting = workIndexPage(store, T0, operator, { view: "queued" });
    expect(waiting.items.every(row => row.status.label === "Waiting" && row.ask === null)).toBe(true);
    expect(new Set(needs.items[0]?.blocker?.tasks)).toEqual(new Set([...waiting.items, ...needs.items].map(row => row.rootId)));
    expect(workStateRows(store, T0, operator).filter(row => row.needs)).toHaveLength(1);
  };
  check();
  withWorkReads(check);

  // A one-row page still previews the first 40 held families, newest reference first.
  const extra = Array.from({ length: 40 }, (_, i) => `later-${i}`);
  for (const id of extra) {
    store.createTask({ id, title: id }, T0);
    const ref = store.refFor("built-in", id).id;
    store.placeTask(ref, REPO);
    expect(store.requestPlan(ref, T0).ok).toBe(true);
  }
  const preview = () => workIndexPage(store, T0, operator, { view: "needs-you", limit: 1 }).items[0]?.blocker;
  const expected = { count: 50, tasks: extra.reverse(), reason: "Builder offline" };
  expect(preview()).toEqual(expected);
  expect(withWorkReads(preview)).toEqual(expected);
});

test("the terminal lists one sign-in with both tasks and keeps unrelated provider alerts", () => {
  const id = setup();
  enroll();
  const taskRef = store.lookupRef(id)!.id;
  const route = store.routeAuthorityFor(taskRef, "builder");
  if (!route?.ok) throw Error("fixture route");
  const runId = store.startRun({ taskRef, leaseId: "auth", runner: "worker", branch: "test", worktree: REPO, route: route.stamp, now: T0 });
  store.finishRun(runId, { outcome: "parked", now: T0 });
  for (const provider of ["claude", "codex"]) pauseForAuth(store, { provider, taskRef, runId, authMode: "subscription", now: T0 });
  const page = workIndexPage(store, T0, operator, { view: "needs-you" });
  expect(page.items[0]?.blocker?.count).toBe(2);
  const report = collectNeeds(store, T0, { stateDir: REPO, evidenceRoot: REPO, access: operator, viewer: null, env: {} });
  expect(report.items.map(one => one.id)).toEqual([page.items[0]!.rootId, "sign-in:codex"]);
  expect(report.items[0]?.reason).toContain("t-blocker");
});

test("storage waits group only matching causes in an admitted project", () => {
  setup(true, ["other-cause"]);
  store.createTask({ id: "elsewhere", title: "elsewhere" }, T0);
  const hidden = resolve("other-project");
  for (const id of ["t-blocker", "t-lazy", "other-cause", "elsewhere"]) {
    const taskRef = store.lookupRef(id)!.id;
    if (id === "elsewhere") expect(store.placeTask(taskRef, hidden)).toBe(true);
    store.holdOwned({ taskRef, ownerKind: "backoff", ownerId: `storage:${taskRef}`,
      reason: STORAGE_HOLD_PREFIX + (id === "other-cause" ? "Drive offline" : "Access denied"), until: null }, T0);
  }
  const needs = (repos: string[] | null) => workIndexPage(store, T0, { ...operator, repos }, { view: "needs-you" });
  expect(needs(null).items).toHaveLength(3);
  const scoped = needs([REPO]);
  expect(scoped.items).toHaveLength(2);
  expect(scoped.items[0]?.blocker?.tasks).toEqual(["t-lazy", "t-blocker"]);
});

test("five unanswered questions do not hold up unrelated work with a parking history", () => {
  const id = setup();
  enroll();
  const ref = store.lookupRef("t-blocker")!.id;
  const route = store.routeAuthorityFor(ref, "builder");
  if (!route?.ok) throw Error("fixture route");
  for (let i = 0; i < 5; i++) {
    const run = store.startRun({ taskRef: ref, leaseId: `question-${i}`, runner: "worker", branch: "test", worktree: REPO, route: route.stamp, now: T0 });
    store.finishRun(run, { outcome: "parked", now: T0 });
    store.saveDecision({ run, urgency: "blocking", recap: "Need input", question: "Which version?",
      options: ["a", "b"].map(key => ({ id: key, label: key, consequence: key, reversible: true })), recommendation: "a" }, T0);
  }
  store.raw().prepare("UPDATE task_ref SET park_rate = 1 WHERE external_id = ?").run(id);
  expect(store.countUnanswered()).toBe(5);
  expect(rowOf(id).ask).toBeNull();
  expect(rowOf("t-blocker").primaryAction?.code).toBe("answer-decision");
});

test("shared causes lead the first page without hiding unrelated decisions", () => {
  setup(true, ["plan"]);
  store.raw().prepare("UPDATE task_scope SET approval_basis = NULL WHERE task_id='plan'").run();
  const first = workIndexPage(store, T0, operator, { view: "needs-you", limit: 1 });
  expect(first.items[0]?.blocker?.count).toBe(2);
  const next = workIndexPage(store, T0, operator, { view: "needs-you", cursor: first.nextCursor });
  expect(next.items.map(row => row.rootId)).toEqual(["plan"]);
});

test("dependency_id and dependency_state: a cancelled blocker, named on the row", () => {
  const id = setup();
  enroll();
  expect(store.addEdge(id, "t-blocker")).toEqual({ ok: true });
  expect(store.cancelTask("t-blocker", T0, "superseded")).toMatchObject({ ok: true });
  cycles(id, "repair-dependency", /t-blocker was cancelled/);
});

test("scope_valid: terms this code never writes", () => {
  const id = setup();
  enroll();
  store.raw().prepare("UPDATE task_scope SET touches = 'not a list' WHERE task_id = ?").run(id);
  cycles(id, "write-scope");
});

test("dispatch_approval: approved terms whose authority no longer stands", () => {
  const id = setup();
  enroll();
  store.raw().prepare("UPDATE task_scope SET approval_basis = NULL WHERE task_id = ?").run(id);
  cycles(id, "approve-scope");
});

test("capability_gap: a requirement no verified capability meets", () => {
  const id = setup();
  enroll();
  store.raw().prepare("UPDATE task_ref SET capability_requirements = ? WHERE external_id = ?").run(JSON.stringify(["tool:missing"]), id);
  cycles(id, "repair-capability");
});

test("no_agent: a first run with no coding agent signed in on the builder", () => {
  const id = setup(false);
  enroll();
  expect(store.requestPlan(store.refFor("built-in", id).id, T0).ok).toBe(true);
  store.recordProviderReadiness("worker", [
    { provider: "claude", state: "unavailable", reason: "`claude` is not installed on this runner's PATH", probe: "path" },
    { provider: "codex", state: "unavailable", reason: "`codex` is not installed on this runner's PATH", probe: "path" },
  ], T0);
  cycles(id, "sign-in", /No coding agent is signed in/);
  expect(store.requestPlan(store.refFor("built-in", "t-blocker").id, T0).ok).toBe(true);
  const page = workIndexPage(store, T0, operator, { view: "needs-you" });
  expect(page.items[0]?.blocker?.count).toBe(2);
  const steps = setupAsks([{ key: "agent", title: "Agent", done: false, action: { kind: "command", command: "login" } }], true);
  expect(workNeeds({ store, now: T0, project: null, projects: [], access: operator, canAnswer: true, chat: false,
    closedDoor: () => null, asks: { ...NO_HOME_ASKS, setup: steps } }, page, false).total).toBe(1);
});

test("scope validity is remembered per connection by the terms' exact text: changed terms are validated again", () => {
  const id = setup();
  enroll();
  const valid = rowOf(id);
  expect(valid.primaryAction?.code).not.toBe("write-scope");
  const touches = store.raw().prepare("SELECT touches FROM task_scope WHERE task_id = ?").get(id)?.["touches"];
  for (let i = 0; i < 2; i++) {
    store.raw().prepare("UPDATE task_scope SET touches = 'not a list' WHERE task_id = ?").run(id);
    expect(rowOf(id).primaryAction?.code).toBe("write-scope");
    store.raw().prepare("UPDATE task_scope SET touches = ? WHERE task_id = ?").run(touches as string, id);
    expect(rowOf(id)).toEqual(valid);
  }
});

test("a failed task carries its failure into every Work view", () => {
  const id = setup();
  setState(id, "failed");
  const work = workIndexPage(store, T0, operator, { view: "needs-you" });
  const listed = buildTasksView({ project: null }, { view: "needs-you", work, now: T0, previous: false, multiProject: false });
  expect(listed.rows.find(row => row.id === id)?.word).toEqual({ word: "Failed", tone: "failed" });
});

test("review rows preserve the lifecycle and exact result when a build has no commit or readable receipt", () => {
  const id = setup();
  const ref = store.lookupRef(id)!.id;
  const route = store.routeAuthorityFor(ref, "builder");
  if (!route?.ok) throw new Error("route");
  const run = store.startRun({ taskRef: ref, leaseId: "fixture", runner: "worker", branch: "so/review", worktree: "/unused", route: route.stamp, now: T0 });
  store.stampRun(run, { scopeDigest: store.getScope(id)!.digest });
  store.finishRun(run, { outcome: "built", committed: true, now: T0 });
  setState(id, "done");
  const listed = (omitOutcome = false) => {
    const work = workIndexPage(store, T0, operator, { view: "needs-you", root: REPO });
    if (omitOutcome) for (const item of work.items) delete item.review;
    return buildTasksView({ project: null }, { view: "needs-you", work, now: T0, previous: false, multiProject: false }).rows.find(row => row.id === id);
  };
  expect(listed()).toMatchObject({ ask: "review", word: { word: "No saved commit", tone: "" } });
  store.recordOutcomeFacts(run, { headRevision: "a".repeat(40) });
  store.saveProofVerdict(run, "verified", [], T0);
  expect(listed()).toMatchObject({ ask: "review", status: { label: "Needs you" }, word: { word: "Checks unavailable", tone: "" },
    action: { href: `/t/${id}?tab=result&run=${run}` } });
  // A lifecycle label alone cannot stand in for a verified check.
  expect(listed(true)).toMatchObject({ word: { word: "Review needed", tone: "" } });
});

test("A40 a recorded send-back never puts the superseded result back in Needs you", () => {
  const id = setup();
  const ref = store.lookupRef(id)!.id;
  const route = store.routeAuthorityFor(ref, "builder");
  if (!route?.ok) throw new Error("route");
  const start = () => store.startRun({ taskRef: ref, leaseId: "fixture", runner: "worker", branch: "so/old", worktree: "/unused", route: route.stamp, now: T0 });
  const run = start();
  store.stampRun(run, { scopeDigest: store.getScope(id)!.digest });
  store.recordOutcomeFacts(run, { headRevision: "a".repeat(40) });
  store.finishRun(run, { outcome: "built", committed: true, now: T0 });
  setState(id, "done");
  expect(workIndexPage(store, T0, operator, { view: "needs-you" }).items.some(one => one.activeTaskId === id)).toBe(true);
  store.handle.prepare("INSERT INTO build_review(run,task_id,repo,state,sent_back_as,queued_at,finished_at) VALUES(?,?,?,'reviewed',?,?,?)").run(run, id, REPO, "successor", T0.toISOString(), T0.toISOString());
  store.createTask({ id: "successor", title: "Revision" }, T0);
  store.placeTask(store.lookupRef("successor")!.id, REPO);
  setState("successor", "cancelled");
  // Cancelling a successor must not revive its superseded result.
  // A later run without review must not hide the earlier durable supersession.
  const later = start();
  store.finishRun(later, { outcome: "no-change", now: T0 });
  expect(workIndexPage(store, T0, operator, { view: "needs-you" }).items.some(one => one.activeTaskId === id)).toBe(false);
  expect(workStateRows(store, T0, operator).find(one => one.rootId === id)).toMatchObject({ code: "sent-back", needs: false, personNeed: false });
  expect(workOutcomeRows(store, T0, operator, REPO, T0.toISOString(), 50).some(one => one.task_id === id)).toBe(false);
  expect(workCountsByProject(store, T0, operator).find(one => one.repo === REPO)?.doneRecently).toBe(0);
});

test("A40 a recorded send-back never hides a held finding, open decision, hold, or pending review", () => {
  const id = setup();
  const ref = store.lookupRef(id)!.id;
  const route = store.routeAuthorityFor(ref, "builder");
  if (!route?.ok) throw new Error("route");
  const run = store.startRun({ taskRef: ref, leaseId: "fixture", runner: "worker", branch: "so/old", worktree: "/unused", route: route.stamp, now: T0 });
  store.stampRun(run, { scopeDigest: store.getScope(id)!.digest });
  store.recordOutcomeFacts(run, { headRevision: "a".repeat(40) });
  store.finishRun(run, { outcome: "built", committed: true, now: T0 });
  setState(id, "done");
  store.handle.prepare("INSERT INTO build_review(run,task_id,repo,state,sent_back_as,queued_at,finished_at) VALUES(?,?,?,'reviewed',?,?,?)").run(run, id, REPO, "successor", T0.toISOString(), T0.toISOString());
  expect(workIndexPage(store, T0, operator, { view: "needs-you" }).items.some(one => one.activeTaskId === id)).toBe(false);

  // 1. A finding escalated to with-person stays in Needs you.
  const fid = Number(store.handle.prepare("INSERT INTO finding(family_root,task_id,repo,source,summary,action,state,sent_by,sent_at) VALUES(?,?,?,'build-review','Needs a decision','Decide','with-person','automatic review',?)").run(id, id, REPO, T0.toISOString()).lastInsertRowid);
  expect(workIndexPage(store, T0, operator, { view: "needs-you" }).items.some(one => one.activeTaskId === id)).toBe(true);
  expect(workIndexTask(store, id, T0, operator)?.status.label).not.toBe("Sent back");
  store.handle.prepare("DELETE FROM finding WHERE id = ?").run(fid);

  // 2. An unanswered decision on the run stays in Needs you.
  const did = store.saveDecision({
    run, urgency: "blocking", recap: "Need input.", question: "Which endpoint should this call?",
    options: [{ id: "v1", label: "v1", consequence: "Keep v1", reversible: true }, { id: "v2", label: "v2", consequence: "Use v2", reversible: true }],
    recommendation: "v2",
  }, T0);
  expect(workIndexPage(store, T0, operator, { view: "needs-you" }).items.some(one => one.activeTaskId === id)).toBe(true);
  store.handle.prepare("DELETE FROM decision WHERE id = ?").run(did);

  // 3. An active operator hold stays in Needs you.
  store.holdOwned({ taskRef: ref, ownerKind: "operator", ownerId: "alex", reason: "Check deployment window", until: null }, T0);
  expect(workIndexPage(store, T0, operator, { view: "needs-you" }).items.some(one => one.activeTaskId === id)).toBe(true);
  store.handle.prepare("DELETE FROM hold WHERE task_ref = ?").run(ref);

  // 4. Once cleared, the durable send-back suppresses the old result again.
  expect(workIndexPage(store, T0, operator, { view: "needs-you" }).items.some(one => one.activeTaskId === id)).toBe(false);
});

test("A40 a database without automatic review history still projects Work", () => {
  setup();
  store.handle.exec("DROP TABLE build_review");
  expect(() => workIndexPage(store, T0, operator)).not.toThrow();
});
