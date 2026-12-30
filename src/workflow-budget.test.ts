import { verifyApproverStanding } from "./principal.js";
import { liveSteps, stepMatches } from "./workflow-steps-live.js";
import { confirmWorkflow, previewWorkflow } from "./workflow-start.js";
import { afterEach, beforeEach, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advanceFlows } from "./flow-engine.js";
import { acquire } from "./claim.js";
import { invokeAgent } from "./invoke.js";
import { phaseOfRole } from "./phase-routing.js";
import { register } from "./runner.js";
import { addApprover } from "./scope.js";
import { openStore, recordRunCostUnknown, type Store } from "./store.js";
import { budget, adoptedWorkflowCap, workflowLaunch, workflowSpending } from "./workflow-budget.js";
import { taskControlOf } from "./task-control.js";
import { prepareDynamic, startDynamic, draftTerms } from "./workflow-draft.js";
import { workflowCardData } from "./workflow-card-data.js";

const now = new Date("2026-12-29T10:00:00Z");
const job = { kind: "task" as const, agent: "claude", model: "sonnet", prompt: "Check the receipt." };
const caps = { steps: 8, parallel: 2, items: 4, rounds: 2, runs: 8, spendMicrousd: 4000000, minutes: 45 };
const draft = { preset: "bug-fix" as const, caps, steps: [{ id: "check", title: "Check", kind: "parallel" as const, jobs: [job, job] }] };
let repo: string, store: Store;
const tasks = ["a", "b"];
beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), "workflow-budget-")));
  store = openStore(":memory:");
  mkdirSync(join(repo, "tree"));
  addApprover(store, "alex", now);
  for (const phase of ["plan", "build", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "fixture", now);
  const review = prepareDynamic(store, repo, "Check", { goal: "Check", draft }, "alex");
  const { card } = startDynamic(store, repo, "Check", "alex", review, now);
  store.claimFlowStep({ card, entry: 1, stage: "check", kind: "draft", script: null, scriptVersion: null }, now);
  store.finishFlowStep(card, 1, { state: "waiting", result: "Waiting", decisionJson: JSON.stringify({ tasks }) }, now);
  register(store, { name: "fixture", host: "test", capacity: 3, repos: [repo], now, newToken: () => "fixture" });
  for (const id of tasks) {
    store.createTask({ id, title: "Check" }, now);
    const ref = store.refFor("built-in", id).id;
    store.placeTask(ref, repo);
    store.handle.prepare("UPDATE task_ref SET filed_via='flow:1:1' WHERE id=?").run(ref);
    store.handle.prepare("INSERT INTO flow_step_task(card,entry,task_id) VALUES (1,1,?)").run(id);
    expect(acquire(store, ref, "fixture", { now, token: "fixture", newLeaseId: () => id }).ok).toBe(true);
  }
});
afterEach(() => { store.close(); rmSync(repo, { recursive: true, force: true }); });

type Role = "planner" | "reviewer" | "scout" | "repair" | "builder";
function open(id: string, role: Role, parent?: number) {
  const taskRef = store.lookupRef(id)!.id;
  const run = store.startRun({ taskRef, runner: "fixture", leaseId: id, role: role === "planner" ? role : "builder",
    provider: "claude", model: "sonnet", branch: id, worktree: join(repo, "tree"), now,
    route: { routeDigest: "legacy", phase: role === "planner" ? "plan" : "build", provider: "claude", model: "sonnet", chosen: "legacy" } });
  if (role === "reviewer" || role === "repair" || role === "scout") {
    store.handle.prepare("UPDATE run SET role=?, parent_run=?,branch=?,worktree=? WHERE id=?")
      .run(role, parent ?? null, role === "reviewer" ? null : id, role === "reviewer" ? null : join(repo, "tree"), run);
  }
  return run;
}
function spent() {
  const run = open("a", "builder");
  store.stampProviderStart(run, now);
  store.recordUsage(run, { costUsd: 3.25 });
  store.finishRun(run, { outcome: "failed", now });
  return run;
}
async function launch(run: number, role: Role, requested?: number) {
  let cap: number | undefined;
  const result = await invokeAgent(store, run, { provider: "claude", model: "sonnet" }, {
    phase: phaseOfRole(role), brief: "Check", maxTurns: 2, permissionMode: "acceptEdits", skipPermissions: false,
    resumeSession: null, ...(requested !== undefined && { maxBudgetUsd: requested }),
  }, { keyHome: repo, clock: () => now, versionProbe: async () => ({ code: 0, stdout: "fixture" }),
    runner: async (_file, args) => {
      expect((store.handle as { isTransaction?: boolean }).isTransaction).toBe(false);
      const at = args.indexOf("--max-budget-usd");
      if (at >= 0) cap = Number(args[at + 1]);
      return { code: 0, stdout: "", stderr: "", timedOut: false, notFound: false };
    } });
  if (cap === undefined && result.kind === "refused") throw Error(result.reason);
  return cap;
}
test.each(["builder", "scout", "planner", "reviewer", "repair"] as const)("the %s command gets only the unspent amount", async role => {
  const parent = spent();
  expect(await launch(open("a", role, parent), role, role === "builder" ? 2 : undefined)).toBe(0.75);
});
test("parallel starts share the remainder and a recovered crash releases only its unused share", async () => {
  spent();
  const a = open("a", "builder"), b = open("b", "builder");
  const amounts = await Promise.all([launch(a, "builder", 0.45), launch(b, "builder", 0.45)]);
  expect([...amounts].sort((x, y) => x! - y!)).toEqual([0.3, 0.45]);
  store.handle.prepare("VACUUM INTO ?").run(join(repo, "store.db"));
  store.close();
  store = openStore(join(repo, "store.db"));
  expect(adoptedWorkflowCap(store, store.lookupRef("a")!.id, a)).toBe(amounts[0]);
  const left = () => budget(store, store.getFlowCard(1)!, caps, 1, now, "a");
  expect(left().reason).toContain("reserved");
  store.recordUsage(a, { costUsd: 0.1 });
  store.finishRun(a, { outcome: "interrupted", reason: "crash", now });
  expect(left().perTask).toBe(650000 - Math.round(adoptedWorkflowCap(store, store.lookupRef("b")!.id, b)! * 1e6));
});
const reviewed = (run?: number, time = now) => store.transact(() =>
  workflowLaunch(store, store.lookupRef("a")!.id, "reviewer", "claude", "sonnet", time, run === undefined ? undefined : { run, requested: 20 }));
test("a finished build is still reviewed, inside the limits, once the workflow is on its next step or done", () => {
  const built = spent();
  store.finishFlowStep(1, 1, { state: "passed", result: "Done", decisionJson: JSON.stringify({ tasks }) }, now);
  store.moveFlowCard(1, { to: "check", outcome: "ok", actor: "flow" }, now);
  expect(reviewed()).toMatchObject({ reason: null });
  store.updateFlowCard(1, { state: "done", waiting: null }, now);
  expect(reviewed()).toMatchObject({ reason: null });
  const run = open("a", "reviewer", built);
  expect(reviewed(run)).toEqual({ reason: null, remainingMicrousd: 750000, capUsd: 0.75 });
  expect(adoptedWorkflowCap(store, store.lookupRef("a")!.id, run)).toBe(0.75);
  // Nobody can raise the limits of a finished workflow, so its review ends with the reason instead of waiting.
  expect(reviewed(undefined, new Date(now.getTime() + 45 * 60000))).toEqual({ reason: "The 45-minute limit was reached." });
  // A build still needs its own step, and a stopped workflow reviews nothing more.
  expect(workflowLaunch(store, store.lookupRef("a")!.id, "builder", "claude", "sonnet", now).reason).toContain("changed or stopped");
  store.updateFlowCard(1, { state: "cancelled" }, now);
  expect(reviewed()).toEqual({ reason: "The approved workflow changed or stopped." });
});
test("the approval identifies the step whose cost cannot be capped", () => {
  const mixed = { ...draft, steps: [{ ...draft.steps[0]!, jobs: [job, { ...job, agent: "codex" }] }] };
  expect(workflowCardData({ draft: mixed, goal: "Check" })?.steps[0]).toMatchObject({ uncappedAgents: ["codex"] });
  expect(draftTerms(mixed).join("\n")).toContain("can’t limit");
  const parent = spent(), run = open("a", "reviewer", parent), ref = store.lookupRef("a")!.id;
  store.handle.prepare("UPDATE run SET provider='codex' WHERE id=?").run(run);
  const begin = (time: Date) => store.transact(() => {
    const limit = workflowLaunch(store, ref, "reviewer", "codex", "fixture", time, { run, requested: 20 });
    if (!limit.reason) store.stampProviderStart(run, time);
    return limit;
  });
  expect(begin(now)).toEqual({ reason: null, remainingMicrousd: 750000 });
  expect(adoptedWorkflowCap(store, ref, run)).toBeUndefined();
  expect(begin(new Date(now.getTime() + 45 * 60000)).reason).toContain("minute");
  store.recordUsage(run, { costUsd: 0.25 });
  store.finishRun(run, { outcome: "no-change", now });
  expect(budget(store, store.getFlowCard(1)!, caps, 1, now, "b").perTask).toBe(500000);
});

function start(id: string, role: Role, requested: number, provider = "claude", parent?: number, authMode: "subscription" | "api-key" = "api-key") {
  const run = open(id, role, parent);
  store.handle.prepare("UPDATE run SET provider=? WHERE id=?").run(provider, run);
  const result = store.transact(() => {
    const grant = workflowLaunch(store, store.lookupRef(id)!.id, role, provider, "sonnet", now, { run, requested, authMode });
    if (!grant.reason) store.stampProviderStart(run, now);
    return grant;
  });
  return { run, ...result };
}
const live = () => liveSteps(store, now, "alex", 1, 1);
const left = () => budget(store, store.getFlowCard(1)!, caps, 1, now, "b");

test.each(["subscription", "api-key"] as const)("%s crash before usage settles without blocking the next task", mode => {
  const { run } = start("a", "builder", 1.25, "claude", undefined, mode);
  expect(store.getRun(run)?.authMode).toBe(mode);
  expect(store.recoverRunnerWork("fixture", now).runs).toContain(run);
  const charged = mode === "subscription" ? 0 : 1250000;
  expect(left().perTask).toBe(caps.spendMicrousd - charged);
  expect(live()).toMatchObject({ spentMicrousd: charged, costUnknown: charged > 0, costPending: false });
  if (charged) expect(live().costNote).toMatch(/unknown.*counted at.*limit/i);
  expect(live().steps[1]?.spentMicrousd).toBe(charged);
});

test("a person can continue past exactly the unpriced runs they saw, once", () => {
  const verified = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repo]);
  if (!verified.ok) throw Error("identity");
  const unpriced = () => {
    const { run } = start("a", "reviewer", 2, "codex");
    recordRunCostUnknown(store, run, true);
    store.finishRun(run, { outcome: "interrupted", reason: "crash", now });
  };
  unpriced();
  const attempt = () => store.transact(() => workflowLaunch(store, store.lookupRef("b")!.id, "builder", "claude", "sonnet", now));
  expect(attempt().reason).toContain("Review the limits");
  const workflow = { limits: 1, revision: 1, caps };
  const { digest, nonce, button, lines } = previewWorkflow(store, verified.who, workflow, now, false);
  expect(button).toBe("Continue");
  expect(lines.join(" ")).toContain("unknown");
  const confirm = () => confirmWorkflow(store, verified.who, { workflow, digest, nonce }, now, repo);
  expect(attempt().reason).toContain("Review the limits");
  expect(confirm().revision).toBe(2);
  expect(attempt().reason).toBeNull();
  expect(live()).toMatchObject({ costUnknown: true, costNote: expect.stringContaining("without a limit") });
  unpriced();
  expect(attempt().reason).toContain("Review the limits");
  expect(confirm).toThrow();
});

test("a reviewer's allowance survives moving to another entry and still limits the next launch", () => {
  const parent = spent(), reviewer = start("a", "reviewer", 0.25, "claude", parent);
  expect(reviewer.capUsd).toBe(0.25);
  store.moveFlowCard(1, { to: "check", actor: "flow", outcome: "ok", expectEntry: 1 }, now);
  store.claimFlowStep({ card: 1, entry: 2, stage: "check", kind: "draft", script: null, scriptVersion: null }, now);
  store.finishFlowStep(1, 2, { state: "waiting", result: "Waiting", decisionJson: JSON.stringify({ tasks: ["b"] }) }, now);
  expect(adoptedWorkflowCap(store, store.lookupRef("a")!.id, reviewer.run)).toBe(0.25);
  expect(start("b", "builder", 1).capUsd).toBe(0.5);
});

test.each(["builder", "reviewer"] as const)("a %s on a new lease can be stopped from its exact step", role => {
  const parent = spent();
  store.handle.prepare("UPDATE run SET lease_id='prior' WHERE id=?").run(parent);
  const run = open("a", role, parent);
  if (role === "builder") store.handle.prepare("UPDATE run SET parent_run=? WHERE id=?").run(parent, run);
  if (role === "reviewer") {
    store.setTaskState("a", "done", now);
    store.moveFlowCard(1, { to: "accept", actor: "flow", outcome: "ok", expectEntry: 1 }, now);
  }
  const { version, steps } = live();
  const child = steps[1]!;
  expect(child).toMatchObject({ state: "running", actions: [{ method: "task.stop", tier: "none", task: "a", run }] });
  const matches = () => stepMatches(store, now, "alex", { version, card: 1, flow: 1, step: child.id, entry: 1 }, "task.stop", { task: "a", run });
  expect(matches()).toBe(true);
  expect(store.requestRunStop({ taskRef: store.lookupRef("a")!.id, runId: run, by: "alex", via: "phone" }, now).ok).toBe(true);
  expect(matches()).toBe(false);
});

test("a reported placeholder for an unknown cost still shows the ceiling and cannot free it", () => {
  const { run } = start("a", "builder", 4);
  store.recordUsage(run, { costUsd: 4 });
  recordRunCostUnknown(store, run, true);
  store.finishRun(run, { outcome: "failed", now });
  expect(live()).toMatchObject({ costUnknown: true, spentMicrousd: 4000000, costPending: false });
  expect(live().costNote).toContain("counted");
  expect(left().reason).toContain("spending limit");
});

test("a repair on its parent's lease is stopped through the owner alone", () => {
  const parent = open("a", "builder"), child = open("a", "repair", parent);
  expect(live().steps[1]?.actions).toEqual([{ method: "task.stop", tier: "none", run: parent, task: "a" }]);
  expect(store.requestRunStop({ taskRef: store.lookupRef("a")!.id, runId: child, by: "alex", via: "phone" }, now))
    .toMatchObject({ ok: false, reason: "not-live" });
});

test("a final unknown cost pauses before acceptance and a late settlement invalidates Continue", () => {
  const verified = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repo]);
  if (!verified.ok) throw Error("identity");
  const first = start("a", "reviewer", 2, "codex"), second = start("b", "reviewer", 2, "codex");
  store.finishRun(first.run, { outcome: "no-change", now });
  for (const id of tasks) store.setTaskState(id, "done", now);
  advanceFlows(store, repo, now);
  expect(live().steps[0]?.state).toBe("limit");
  const workflow = { limits: 1, revision: 1, caps };
  const { digest, nonce } = previewWorkflow(store, verified.who, workflow, now, false);
  store.finishRun(second.run, { outcome: "no-change", now });
  expect(() => confirmWorkflow(store, verified.who, { workflow, digest, nonce }, now, repo)).toThrow();
  expect(live().steps[0]?.state).toBe("limit");
  const fresh = previewWorkflow(store, verified.who, workflow, now, false);
  confirmWorkflow(store, verified.who, { workflow, digest: fresh.digest, nonce: fresh.nonce }, now, repo);
  advanceFlows(store, repo, now);
  expect(live().current).toBe("accept");
});

test("a charge that arrives during a review can be accepted without raising the limit", () => {
  const verified = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repo]);
  if (!verified.ok) throw Error("identity");
  const { run } = start("a", "reviewer", 2, "codex");
  store.finishRun(run, { outcome: "interrupted", now });
  const attempt = () => store.transact(() => workflowLaunch(store, store.lookupRef("b")!.id, "builder", "claude", "sonnet", now));
  expect(attempt().reason).toContain("Review the limits");
  const workflow = { limits: 1, revision: 1, caps };
  const { digest, nonce } = previewWorkflow(store, verified.who, workflow, now, false);
  store.recordUsage(run, { costUsd: 0.75 });
  expect(() => confirmWorkflow(store, verified.who, { workflow, digest, nonce }, now, repo)).toThrow();
  const fresh = previewWorkflow(store, verified.who, workflow, now, false);
  expect(fresh.lines.join(" ")).toContain("$3.25");
  confirmWorkflow(store, verified.who, { workflow, digest: fresh.digest, nonce: fresh.nonce }, now, repo);
  expect(attempt().remainingMicrousd).toBe(3250000);
});

test("a repair, a planner's helper and a nested helper spend from their open parent, and the total holds", () => {
  const parent = start("a", "builder", 3);
  expect(parent.capUsd).toBe(3);
  store.recordUsage(parent.run, { costUsd: 1 });
  // The rest of the parent's own share, not what is left of the workflow.
  const repair = start("a", "repair", 20, "claude", parent.run);
  expect(repair).toMatchObject({ reason: null, capUsd: 2 });
  expect(left().perTask).toBe(1000000);
  store.recordUsage(repair.run, { costUsd: 0.5 });
  const nested = start("a", "repair", 20, "claude", repair.run);
  expect(nested.capUsd ?? 0).toBe(0);
  store.finishRun(repair.run, { outcome: "built", now });
  expect(start("a", "repair", 1, "claude", parent.run)).toMatchObject({ reason: null, capUsd: 1 });
  expect(left().perTask).toBe(1000000);
  const other = start("b", "builder", 20);
  expect(other.capUsd).toBe(1);
  const { paid, reserved } = workflowSpending(store, store.getFlowCard(1)!, caps) as { paid: number; reserved: number };
  expect(paid + reserved).toBe(caps.spendMicrousd);
  expect(store.getFlowCard(1)?.waiting ?? "").not.toContain("Review the limits");
});

test("a parent whose cost isn't known yet lends nothing", () => {
  const parent = start("a", "planner", 4);
  expect(start("a", "repair", 1, "claude", parent.run).reason).toContain("share of the budget");
  expect(live().steps[0]?.state).not.toBe("limit");
});

test("a shortage clears by itself when the other run ends; a real limit still waits for a person", () => {
  const first = start("a", "builder", 4);
  const waiting = start("b", "builder", 1);
  expect(waiting).toMatchObject({ held: true, reason: "Other runs have reserved the remaining budget." });
  expect(store.getFlowCard(1)?.waiting ?? "").not.toContain("Review the limits");
  expect(store.handle.prepare("SELECT 1 FROM notification WHERE subject='Workflow limit reached'").get()).toBeUndefined();
  store.recordUsage(first.run, { costUsd: 1 });
  store.finishRun(first.run, { outcome: "built", now });
  expect(store.transact(() => workflowLaunch(store, store.lookupRef("b")!.id, "builder", "claude", "sonnet", now))).toMatchObject({ reason: null, remainingMicrousd: 3000000 });
  const late = new Date(now.getTime() + 45 * 60000);
  expect(store.transact(() => workflowLaunch(store, store.lookupRef("b")!.id, "builder", "claude", "sonnet", late)).reason).toContain("Review the limits");
});

test("the next step waits for reserved money without asking anyone, then starts", () => {
  const more = prepareDynamic(store, repo, "More", { goal: "Check", draft: { ...draft, caps: { ...caps, parallel: 1 }, steps: [{ ...job, id: "one", title: "One" }, { ...job, id: "two", title: "Two" }] } }, "alex");
  const { flow, card } = startDynamic(store, repo, "More", "alex", more, now);
  expect(advanceFlows(store, repo, now).filed).toHaveLength(1);
  const first = store.handle.prepare("SELECT task_id FROM flow_step_task WHERE card=?").get(card)!["task_id"] as string;
  store.handle.prepare("UPDATE task SET state='done' WHERE id=?").run(first);
  // Another run on that task is still open, holding everything.
  const { run } = start("a", "builder", 4);
  store.handle.prepare("UPDATE run SET task_ref=? WHERE id=?").run(store.lookupRef(first)!.id, run);
  advanceFlows(store, repo, now);
  expect(advanceFlows(store, repo, now).filed).toEqual([]);
  expect(store.getFlowCard(card)?.waiting).toBe("Other runs have reserved the remaining budget.");
  store.recordUsage(run, { costUsd: 1 });
  store.finishRun(run, { outcome: "built", now });
  expect(advanceFlows(store, repo, now).filed).toHaveLength(1);
  expect(store.getFlow(flow)?.state).toBe("active");
});

test("Stop is offered on the review that is running, not on a newer run nobody holds", () => {
  const built = start("a", "builder", 1);
  store.recordUsage(built.run, { costUsd: 1 });
  store.finishRun(built.run, { outcome: "built", now });
  const review = start("a", "reviewer", 1, "claude", built.run);
  store.handle.prepare("UPDATE run SET lease_id='review',review_attempt=1 WHERE id=?").run(review.run);
  start("a", "builder", 1);
  store.handle.prepare("UPDATE claim SET released_at=? WHERE lease_id='a'").run(now.toISOString());
  const ref = store.lookupRef("a")!.id;
  expect(taskControlOf(store, ref, now)).toMatchObject({ kind: "stop", run: review.run });
  expect(live().steps[1]).toMatchObject({ state: "running", actions: [{ method: "task.stop", tier: "none", task: "a", run: review.run }] });
  expect(store.requestRunStop({ runId: review.run, taskRef: ref, by: "alex", via: "web" }, now).ok).toBe(true);
});

test("a run whose worker is gone isn't shown as running, because no stop reaches it", () => {
  start("a", "builder", 1);
  expect(live().steps[1]).toMatchObject({ state: "running", actions: [{ method: "task.stop" }] });
  store.handle.prepare("UPDATE claim SET released_at=? WHERE lease_id='a'").run(now.toISOString());
  expect(live().steps[1]?.state).not.toBe("running");
});
