import { afterEach, beforeEach, expect, test } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { approvalDecisionFor } from "./approval-decision.js";
import { openStore, recordPlanProblems, type Store } from "./store.js";
import { propose, type Scope } from "./scope.js";
import { renderExecutionPlanDocument } from "./plan.js";
import { storeEvidence } from "./evidence.js";

const now = new Date("2026-12-04T12:00:00Z");
const repo = "/projects/lessons";
let store: Store, evidenceRoot: string;
beforeEach(() => {
  store = openStore(":memory:");
  evidenceRoot = mkdtempSync(join(tmpdir(), "decision-card-"));
  for (const phase of ["plan", "build", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "opus", "alex", now);
});
afterEach(() => { store.close(); rmSync(evidenceRoot, { recursive: true, force: true }); });

function task(id: string, project = repo, size: "small" | "large" = "small"): number {
  store.createTask({ id, title: `Lessons ${id}` }, now);
  const ref = store.lookupRef(id)!;
  store.placeTask(ref.id, project);
  expect(store.applySizing(id, { size, risky: false, source: "person", reason: "Fixture size" }, { followPlanning: false }, now)).toMatchObject({ ok: true });
  return ref.id;
}
function scope(id: string): Scope {
  return propose(store, { taskId: id, goal: "Show learned lessons", touches: ["src/lessons.ts"], outOfScope: null,
    acceptance: [{ id: "c1", statement: "Lessons appear", evidence: ["check"], how: null }], now });
}
function run(taskRef: number, role: "planner" | "builder" | "reviewer", minutes: number): number {
  const started = new Date(now.getTime() - minutes * 60_000);
  const id = store.startRun({ taskRef, role: role === "reviewer" ? "builder" : role, leaseId: `${taskRef}-${role}`, runner: "fixture", branch: "work",
    worktree: "/work", now: started,
    route: { routeDigest: "legacy", phase: role === "planner" ? "plan" : "build", provider: "claude", model: "opus", chosen: "legacy" } });
  store.finishRun(id, { outcome: role === "builder" ? "built" : "no-change", now });
  // Historical reviewer rows, for the duration reader; no review is dispatched by this fixture.
  if (role === "reviewer") store.handle.prepare("UPDATE run SET role = 'reviewer', branch = NULL, worktree = NULL, parent_run = (SELECT MIN(id) FROM run WHERE task_ref = ? AND role = 'builder') WHERE id = ?").run(taskRef, id);
  return id;
}
function read(id: string, value = store.getScope(id)!) {
  return approvalDecisionFor(store, id, value, now, { evidenceRoot, access: { principal: "operator", repos: [repo] }, viewer: null, canSee: project => project === repo });
}

test("reads only the verified current plan, planner, review switch, and waiting deck position", () => {
  const ref = task("t-one");
  const planner = run(ref, "planner", 2);
  const value = scope("t-one");
  store.setPlanState(ref, "drafted");
  const document = renderExecutionPlanDocument({ approach: "List learned lessons. Save Keep and Drop.", milestones: ["Read", "List", "Save"], dependencies: ["None found."], risks: ["None found."], proof: ["Run tests"] });
  storeEvidence(store, evidenceRoot, planner, "plan", "plan.md", Buffer.from(document), "planner", now);
  task("t-two"); scope("t-two");
  task("t-hidden", "/hidden"); scope("t-hidden");
  expect(read("t-one", value)).toMatchObject({ question: "Build “Lessons t-one”?", from: "Claude Opus", summary: ["List learned lessons.", "Read", "List"],
    planSteps: 3, planFiles: 1, waiting: { index: 1, total: 2 }, agents: { review: "Claude Opus" } });
  expect(read("t-two").waiting).toEqual({ index: 2, total: 2 });
  store.setReviewSwitch(repo, false, "alex", now);
  expect(read("t-one").agents.review).toBeNull();
  recordPlanProblems(store, planner, ["Criterion is missing evidence"]);
  expect(read("t-one").recommended).toBe("replan");
  const artifact = store.latestPlanArtifact(ref)!;
  writeFileSync(join(evidenceRoot, artifact.key), "changed plan");
  expect(read("t-one")).toMatchObject({ planSteps: null, planFiles: null, summary: ["Show learned lessons"], recommended: "replan" });
});

test("estimates from at least three finished similar tasks on this project, summing build and review", () => {
  task("t-current"); scope("t-current");
  const finish = (id: string, build: number, review: number, project = repo, size: "small" | "large" = "small") => {
    const ref = task(id, project, size);
    run(ref, "builder", build);
    run(ref, "reviewer", review);
    scope(id);
    store.setTaskState(id, "done", now);
  };
  finish("t-a", 10, 5);
  finish("t-b", 20, 5);
  finish("t-other-project", 90, 5, "/other");
  finish("t-other-size", 90, 5, repo, "large");
  expect(read("t-current").estimateMinutes).toBeNull();
  finish("t-c", 30, 5);
  expect(read("t-current").estimateMinutes).toBe(25);
});


test("opening one decision reads only the tasks that need someone, however many are finished", () => {
  for (const id of ["w-one", "w-two"]) { task(id); scope(id); }
  const reads = (): number => {
    const handle = store.handle, prepare = handle.prepare.bind(handle);
    let count = 0;
    handle.prepare = ((sql: string) => { count++; return prepare(sql); }) as typeof handle.prepare;
    try { expect(read("w-one").waiting).toEqual({ index: 1, total: 2 }); } finally { handle.prepare = prepare; }
    return count;
  };
  const before = reads();
  for (let i = 0; i < 40; i++) {
    const id = `old-${i}`;
    task(id); scope(id);
    store.handle.prepare("UPDATE task SET state = 'cancelled' WHERE id = ?").run(id);
  }
  expect(reads() - before).toBeLessThan(20);
});
