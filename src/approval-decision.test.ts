import { afterEach, beforeEach, expect, test } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { approvalDecisionFor } from "./approval-decision.js";
import { openStore, recordPlanProblems, type Store } from "./store.js";
import { digestOf, propose, type Scope } from "./scope.js";
import { renderExecutionPlanDocument } from "./plan.js";
import { stepCardsOf } from "./engine-reads.js";
import { stepCardsSchema } from "./contracts/engine-api.js";
import { approvalFormDigest } from "./task-projection.js";
import { approvalSummaryFor, approvalSummaryOf } from "./approval-summary.js";
import { answerTo } from "./asked-first.js";
import { planReadingFor, savePlanBrief } from "./plan-reading.js";
import { planApprovalFor } from "./plan-approval.js";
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
  store.setPlanState(ref, "requested");
  expect(planApprovalFor(store, evidenceRoot, "t-one", now)).toBeNull();
  store.setPlanState(ref, "drafted");
  expect(planApprovalFor(store, evidenceRoot, "t-one", now)).toBeNull();
  const document = renderExecutionPlanDocument({ approach: "List learned lessons. Save Keep and Drop.", milestones: ["Read", "List", "Save"], dependencies: ["None found."], risks: ["None found."], proof: ["Run tests"] });
  storeEvidence(store, evidenceRoot, planner, "plan", "plan.md", Buffer.from(document), "planner", now);
  const sha = store.latestPlanArtifact(ref)!.sha256;
  const digest = () => approvalFormDigest(store.getScope("t-one")!.digest, store.latestPlanArtifact(ref)!.sha256,
    approvalSummaryFor(store, "t-one", now)!.key);
  const before = digest();
  const brief = { title: "Keep the lessons you choose", lead: "Review lessons after each task.",
    gains: ["Read", "Keep", "Drop"].map(title => ({ title, line: "Choose a lesson." })), keeps: [],
    steps: ["Read", "List", "Save"], checks: [{ id: "c1", name: "Lessons appear" }] };
  const summary = approvalSummaryFor(store, "t-one", now)!;
  const reading = (terms = value) => planReadingFor(store, evidenceRoot, ref, terms, summary);
  expect(reading().brief).toBeUndefined();
  store.transact(() => {
    savePlanBrief(store, evidenceRoot, "t-one", planner, now, sha, { ...value, plan: document, brief, amendment: null });
    answerTo(() => ["after the plan brief"], () => true);
  });
  expect(store.planBriefFor(planner)).not.toBeNull();
  expect(reading()).toMatchObject({ brief, document, milestones: brief.steps, checks: [{ id: "c1", evidence: ["check"] }] });
  const cards = stepCardsOf({ store, evidenceRoot, family: store.taskFamilyOf("t-one", [repo], false)!, now,
    access: { principal: "operator", repos: [repo] } });
  const terms = stepCardsSchema.parse(cards).cards?.find(card => card.key === "approve")?.terms;
  expect(terms?.reading?.brief).toEqual(brief);
  expect(terms?.key).toBe(before);
  expect(digest()).toEqual(before);
  expect(reading().broadFiles).toBe(false);
  for (const touches of [[], ["**"], ["**/*"], ["*"], ["."], ["./"], ["/"], [".."], ["lib", "src/../**/*"]]) {
    expect(reading({ ...value, touches }).broadFiles, touches.join()).toBe(true);
  }
  expect(reading({ ...value, touches: ["src/**/*"] }).broadFiles).toBe(false);
  if (value.profile?.provider !== "claude") throw Error("Expected Claude");
  const agent = { ...value.profile, permissionArgv: "auto" as const, writes: "workspace" as const };
  const tools = approvalSummaryOf({ ...value, profile: agent }, { rules: null, revision: null,
    usual: { qualityMode: value.qualityMode ?? "strict", profile: { ...agent, permissionArgv: "acceptEdits" } } });
  expect(planReadingFor(store, evidenceRoot, ref, value, tools).differs).toContain("Tools");
  for (const change of [{ goal: "Another goal" }, { budgetMicrousd: 500 }, { qualityMode: "strict" as const }]) {
    const edited = { ...value, ...change };
    expect(reading({ ...edited, digest: digestOf(edited) }).brief).toBeUndefined();
  }
  const profile = value.profile!;
  for (const edited of [{ ...profile, model: "another" }, { ...profile, network: { version: 1 as const, mode: "open" as const, hosts: [], loopback: "any" as const } }]) {
    expect(reading({ ...value, profile: edited, digest: digestOf(value, edited) }).brief).toBeUndefined();
  }
  expect(planReadingFor(store, evidenceRoot, ref, value, { ...summary, key: "new terms" }).brief).toBeUndefined();
  expect(planReadingFor(store, evidenceRoot, ref, value, summary, "changed").brief).toBeUndefined();
  const path = join(evidenceRoot, store.latestPlanArtifact(ref)!.key);
  writeFileSync(path, "tampered");
  expect(planApprovalFor(store, evidenceRoot, "t-one", now)).toBeNull();
  expect(reading().brief).toBeUndefined();
  writeFileSync(path, document);
  expect(reading().brief).toEqual(brief);
  task("t-two"); scope("t-two");
  task("t-hidden", "/hidden"); scope("t-hidden");
  expect(read("t-one", value)).toMatchObject({ question: "Build “Lessons t-one”?", from: "Claude Opus", summary: ["List learned lessons.", "Read", "List"],
    planSteps: 3, planFiles: 1, waiting: { index: 1, total: 2 }, agents: { review: "Claude Opus" } });
  expect(read("t-two").waiting).toEqual({ index: 2, total: 2 });
  store.setReviewSwitch(repo, false, "alex", now);
  expect(read("t-one").agents.review).toBeNull();
  const edited = document.replace("List learned lessons.", "List all lessons.");
  storeEvidence(store, evidenceRoot, planner, "plan", "plan-edit.md", Buffer.from(edited), "operator edit", now);
  expect(reading().brief).toBeUndefined();
  expect(reading().document).toBe(edited);
  expect(digest()).not.toBe(before);
  recordPlanProblems(store, planner, ["Criterion is missing evidence"]);
  expect(read("t-one").recommended).toBe("replan");
  const artifact = store.latestPlanArtifact(ref)!;
  writeFileSync(join(evidenceRoot, artifact.key), "changed plan");
  expect(reading().brief).toBeUndefined();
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

test("an applied plan can be edited, and only a damaged unapproved draft can be planned again", async () => {
  const { createDecisionServer } = await import("./serve.js");
  const { planSession } = await import("../test/server-request.js");
  const { stagePlanEdit } = await import("../test/approval-terms.js");
  const { addApprover } = await import("./scope.js");
  const alex = addApprover(store, "alex", now);
  if (!alex.ok) throw Error("approver");
  const ref = task("edit");
  scope("edit");
  store.setPlanState(ref, "drafted");
  const apply = stagePlanEdit(store, evidenceRoot, "edit", now);
  const server = createDecisionServer({ store, evidenceRoot, repo, configDir: evidenceRoot, allowedHosts: ["127.0.0.1:18767"], clock: () => now });
  try {
    const { get, post } = await planSession(server, alex.token);
    const read = () => planApprovalFor(store, evidenceRoot, "edit", now)!;
    const initial = read();
    storeEvidence(store, evidenceRoot, initial.current!.run, "plan", "unused.md", Buffer.from("Unapplied"), "planner", now);
    expect(read().digest).toBe(initial.digest);
    apply();
    const current = read();
    const edit = (hash: string) => post("/t/edit/plan-edit", { "saw-plan": hash, "plan-document": current.document!.replace("Run tests", "Run c1 twice") });
    expect((await edit(initial.current!.sha256)).status).toBe(409);
    expect((await edit(current.current!.sha256)).status).toBe(303);
    expect(read().document).toContain("Run c1 twice");
    expect(store.currentPlanRevision(ref)).toMatchObject({ revision: 3, parentHash: current.current!.sha256 });
    expect((await post("/t/edit/plan", {})).status).toBe(409);
    writeFileSync(join(evidenceRoot, read().current!.key), "corrupt");
    const steps = stepCardsOf({ store, evidenceRoot, family: store.taskFamilyOf("edit", [repo], false)!, now,
      access: { principal: "operator", repos: [repo] } });
    expect(steps.plan?.source).toBeTruthy();
    const page = JSON.parse((await get("/t/edit?format=workspace")).body);
    expect(page.view.approval).toMatchObject({ kind: "plan-unavailable", retry: { action: "/t/edit/plan", source: steps.plan!.source } });
    expect(page.view.approve).toBeNull();
    const { buildDecideDeck } = await import("./decide-deck.js");
    const deck = () => buildDecideDeck({ store, now, evidenceRoot, project: repo, projects: [{ path: repo, name: "Lessons" }], surface: "web",
      viewer: { name: "alex", role: "approver", via: "cookie", localOwner: false, freshAt: null, repos: null, includeUnscoped: true } });
    const card = deck().cards.find(one => one.taskId === "edit")!;
    expect(card.mainChoice?.digest).toBeNull();
    const retry = card.otherChoices.find(one => one.actKind === "replan")!.digest!;
    expect(retry).toBeTruthy();
    expect((await post("/t/edit/plan", { source: steps.plan!.source })).status).toBe(303);
    expect(store.refForId(ref)).toMatchObject({ plan: "requested", planningGeneration: 1 });
    store.setPlanState(ref, "drafted");
    expect((await post("/t/edit/plan", { note: "Try again", digest: retry })).status).toBe(409);
    expect(store.listSteerNotes(ref)).toHaveLength(0);
    const digest = deck().cards.find(one => one.taskId === "edit")!.otherChoices.find(one => one.actKind === "replan")!.digest!;
    expect((await post("/t/edit/plan", { note: "Check twice", digest })).status).toBe(303);
    expect(store.refForId(ref)?.planningGeneration).toBe(2);
  } finally { server.close(); }
});
