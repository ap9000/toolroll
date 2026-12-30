import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { flowTaskFixture } from "../test/flow-card-task.js";
import { decisionsFlow } from "../test/flow-decisions.js";
import { createScheduledFlow } from "./flow-schedule.js";
import { signUnattended } from "./flow-unattended.js";
import { flowCardWaitsOn, flowView } from "./flow-view-data.js";
import { flowFromSteps } from "./flows.js";
import { addApprover } from "./scope.js";
import { openStore, type Store } from "./store.js";

const now = new Date("2026-10-07T17:00:00Z");
let store: Store, fixture: ReturnType<typeof flowTaskFixture>;
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); store = openStore(":memory:"); fixture = flowTaskFixture(store, now); });
afterEach(() => { store.close(); vi.useRealTimers(); });
const view = () => flowView(store, store.getFlow(fixture.flow)!, { name: "alex", approver: true }, null);

test("agent cards read live task progress and keep the task link", () => {
  fixture.checkpoint(["completed", "completed", "current", "pending", "pending", "pending"]);
  const shown = view();
  expect(shown.cards[0]).toMatchObject({ waiting: "Building · step 3 of 6", task: { id: fixture.id, href: `/t/${fixture.id}` } });
  const selected = (name: string, approver = true) => flowView(store, store.getFlow(fixture.flow)!, { name, approver }, fixture.card).cards[0];
  expect(selected("alex")).toMatchObject({ progress: { steps: [{ tasks: [fixture.id] }], spent: null } });
  store.stampProviderStart(fixture.run, now);
  store.recordUsage(fixture.run, { costUsd: 0.125 });
  expect(selected("alex")).toMatchObject({ progress: { spent: 125000, partial: false } });
  expect(selected("alex", false)).not.toHaveProperty("progress");
  expect(selected("sam")).not.toMatchObject({ progress: expect.anything() });
  expect(store.getFlowCard(fixture.card)!.waiting).toBe("Filed as a task");
  fixture.question();
  expect(view().cards[0]!.waiting).toBe("Waiting on you: Use banker's rounding for refunds too?");
});

test("later zones keep their own waiting state instead of the previous task's progress", () => {
  fixture.checkpoint(["blocked"], "Staging is unavailable");
  store.moveFlowCard(fixture.card, { to: "review", outcome: "moved", actor: "alex" }, now);
  store.updateFlowCard(fixture.card, { waiting: "Waiting for your approval" }, now);
  expect(view().cards[0]).toMatchObject({ waiting: "Waiting for your approval", canDecide: true });
});

test("cross-project task progress is shown only when that project is admitted", () => {
  const other = "/repo/refunds";
  const flow = store.createFlow({ repo: other, name: "Refunds", by: "alex", definitionJson: store.getFlow(fixture.flow)!.definitionJson }, now);
  const card = store.addFlowCard({ flow, title: "Round refunds", description: null, stage: "build", by: "alex", byKind: "person" }, now);
  store.updateFlowCard(card, { task: fixture.id, waiting: "Filed as a task" }, now);
  fixture.checkpoint(["blocked"], "Refund service is unavailable");
  expect(flowView(store, store.getFlow(flow)!, { name: "alex", approver: true }, null).cards[0]!.waiting).toBe("Task unavailable");
  expect(flowView(store, store.getFlow(flow)!, { name: "alex", approver: true }, card).cards[0]).not.toMatchObject({ progress: expect.anything() });
  const shown = flowView(store, store.getFlow(flow)!, { name: "alex", approver: true }, null, { dir: null, repos: [fixture.repo, other] });
  expect(shown.cards[0]!.waiting).toBe("Stuck: Refund service is unavailable");
});

test("a card without a task keeps its filing error, and an empty zone stays empty", () => {
  store.updateFlowCard(fixture.card, { task: null, waiting: "Couldn't file the work: the backlog is full" }, now);
  expect(view().cards[0]!.waiting).toBe("Couldn't file the work: the backlog is full");
  expect(view().cards.filter(card => card.stage === "empty")).toEqual([]);
});

test("a scheduled flow's trigger says it's paused and what each run files, on demand", () => {
  const made = createScheduledFlow(store, { repo: "/repo/sched", name: "Nightly deps", stem: "nightly-deps", schedule: "daily:03:30", by: "alex",
    terms: { goal: "Refresh the lockfile.", outOfScope: "No major bumps.", touches: [], requirements: [], acceptance: [{ id: "c1", statement: "The suite passes.", how: null, evidence: ["check"] }], budgetPerRunMicrousd: null, costCeilingUsd: 5 } }, now);
  if (!made.ok) throw new Error(made.message);
  const [trigger] = flowView(store, store.getFlow(made.flow)!, { name: "alex", approver: true }, null).triggers;
  expect(trigger).toMatchObject({ state: "paused", name: "Daily at 03:30", detail: "Files “Nightly deps”" });
  expect(trigger!.order).toEqual(["Builds: Refresh the lockfile.", "Not this: No major bumps.", "Every 7 days: up to $5.00", "One at a time: it skips while the last one is unfinished.", "Each run waits for approval under the project's rules."]);
});

test("runs on its own: the view says until when, and who can't sign reads why", async () => {
  const flow = store.getFlow(fixture.flow)!;
  expect(view().unattended).toMatchObject({ active: null, canSign: false, scheduled: false, problem: "This flow has no schedule, so nothing would run on its own." });
  store.addFlowTrigger({ flow: flow.id, kind: "schedule", configJson: JSON.stringify({ kind: "schedule", schedule: "daily 09:00", title: "Checkout", description: null, zone: null }), hookHash: null, cursor: null, nextAt: null, by: "alex" }, now);
  expect(view().unattended).toMatchObject({ active: null, canSign: true, scheduled: true, schedules: [{ words: "“Checkout”, daily 09:00", optional: null }] });
  expect(view().unattended.terms.head[0]).toBe("Cards this flow's own schedule adds file their work approved by alex, without waiting in Needs you.");
  const signed = await signUnattended(store, { flow: flow.id, signer: "alex", ask: { days: 2, budgetMicrousd: null, dailyRunCap: 3 } }, now);
  if (!signed.ok) throw new Error(signed.message);
  const shown = view();
  expect(shown.unattended.active).toMatchObject({ until: "2026-10-09T17:00:00.000Z", untilWords: "Oct 9, 17:00 UTC", signedBy: "alex", dailyRunCap: 3, runsToday: 0, covers: ["“Checkout”, daily 09:00"] });
  expect(flowView(store, flow, { name: "alex", approver: false }, null).unattended).toMatchObject({ canSign: false, problem: "Only an approver can change this." });
  expect(flowView(store, flow, { name: "alex", approver: true }, null, { dir: null, repos: [], now: new Date("2026-10-09T17:00:00Z") }).unattended.active).toBeNull();
});

test("whoever approves scheduled runs or a browser reads every line the workflow's options can add", () => {
  const drawn = flowFromSteps([{ id: "build", title: "Build", kind: "task", instructions: "Build it." }, { id: "try", title: "Try it", kind: "check", script: "journeys", browser: true }]);
  store.saveFlowScript({ name: "journeys", repo: "/repo/sched", digest: "d".repeat(32), body: "echo ok", timeoutMinutes: 1, about: "", by: "alex" }, now);
  const id = store.createFlow({ repo: "/repo/sched", name: "Upkeep", by: "alex", definitionJson: JSON.stringify({ ...drawn, options: [{ id: "audit", label: "Security audit", kind: "toggle", steps: ["build"], value: "on",
    values: [{ id: "on", label: "On", says: "Also check for known problems." }, { id: "off", label: "Off", says: "" }] }] }) }, now);
  const shown = flowView(store, store.getFlow(id)!, { name: "alex", approver: true }, null);
  const line = "Option · Security audit, for Build\nOn (set now) → adds “Also check for known problems.”\nOff → adds nothing.\nAnyone who can approve here may switch it for later runs without another review.";
  expect(shown.options).toEqual([{ label: "Security audit", steps: ["build"], line }]);
  expect(shown.unattended.terms.rules).toContain(line);
  expect(shown.browser!.terms).toContain(line);
});

test("who may decide a card is the one shared rule (flowCardWaitsOn)", () => {
  if (!addApprover(store, "sam", now, { name: "alex", token: fixture.password }).ok) throw new Error("sam");
  const { flow, cards } = decisionsFlow(store);
  const name = new Map(Object.entries(cards).map(([key, id]) => [id, key]));
  const deciding = (viewer: { name: string; approver: boolean }) => {
    const shown = flowView(store, store.getFlow(flow)!, viewer, null).cards;
    for (const card of shown) expect(flowCardWaitsOn(store, store.getFlow(flow)!, store.getFlowCard(card.id)!, viewer).decide, `${viewer.name} ${name.get(card.id)}`).toBe(card.canDecide);
    return shown.filter(card => card.canDecide).map(card => name.get(card.id)).sort();
  };
  expect(deciding({ name: "alex", approver: true })).toEqual(["anyone", "mayaHanded", "owner"]);
  expect(deciding({ name: "sam", approver: true })).toEqual(["anyone", "mayaHanded", "sam"]);
  expect(deciding({ name: "jo", approver: true })).toEqual(["anyone", "mayaHanded"]);
  expect(deciding({ name: "sam", approver: false })).toEqual([]);
  store.updateFlowCard(cards.anyone!, { state: "done" }, now);
  expect(deciding({ name: "alex", approver: true })).toEqual(["mayaHanded", "owner"]);
});
