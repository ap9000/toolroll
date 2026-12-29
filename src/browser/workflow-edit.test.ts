import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type { BrowserFlowStage } from "../browser-workspace.js";
import { flowView } from "../flow-view-data.js";
import { MAX_FRAME_PAYLOAD_BYTES } from "../companion/framing.js";
import { addFlowTriggerTo } from "../flow-triggers.js";
import { FLOW_TEMPLATES, flowFromSteps } from "../flows.js";
import { verifyApproverStanding } from "../principal.js";
import { addApprover } from "../scope.js";
import { openStore } from "../store.js";
import { workflowEdit, workflowProject } from "../workflow-edit.js";
import { unreached } from "../flow-reach.js";
import { STEP_GROUPS } from "../workflow-kinds.js";
import { startBlock } from "../workflow-blocks.js";
import type { FlowStageKind, TriggerConfig } from "../contracts/flow.js";
import { STAGE_HANDOFFS, stageFieldsOf } from "../contracts/stage-output.js";
import { ZonePanel } from "./views/flow-view.js";
import { matchingSteps } from "./views/workflow-step-library.js";
import { addStep, blockEditor, moveStep, type Words } from "./views/workflow-block-edits.js";
import { copyStep, lastStep, optionsGone, startSpots, withoutStep, type Draft } from "./views/workflow-steps.js";

// Observe data read by the controls, independent of their layout, text and styling.
test("the web settings read every field described to native clients, and only those fields", () => {
  const store = openStore(":memory:"), now = new Date("2026-11-11T12:00:00Z");
  const repo = "/repos/shop", repos = [repo, "/repos/returns"];
  try {
    addApprover(store, "sam", now);
    for (const path of repos) store.upsertProject(path, path.slice(7), now);
    const actor = verifyApproverStanding(store, "sam", store.accountOf("sam")!.generation, repos, "personal");
    if (!actor.ok) throw Error(actor.reason);
    const id = store.createFlow({ repo, name: "Coding", by: "sam", definitionJson: JSON.stringify(FLOW_TEMPLATES[0]!.definition) }, now);
    const view = flowView(store, store.getFlow(id)!, { name: "sam", approver: true }, null, { dir: null, repos, now });
    view.tools = [{ name: "notes", functions: ["save"], about: "Keep a note", ready: true }];
    view.subagents = [{ handle: "helper", label: "Helper", name: "Helper", working: true, href: "/settings/lead/subagents/1" }];
    const edit = workflowEdit(store, actor.who, workflowProject(repo), String(id), false, { dir: null, sortReady: false });
    const unused = () => { throw Error("Rendering should only read the draft"); };
    for (const { kind, defaults, fields } of edit.kinds) {
      const expected = new Set(fields.flatMap(f => [f.path, ...(f.options ?? []).flatMap(o => Object.keys(o.set))]));
      for (const field of fields) {
        // Header names are map keys. Other lists store the fields on each entry.
        if (field.path === "request.headers") continue;
        for (const item of field.item ?? []) if (item.path) expected.add(field.path + "." + item.path);
      }
      const seen = new Set<string>();
      function track<T extends object>(value: T, prefix = ""): T {
        return new Proxy(value, { get(target, key, receiver) {
          const current = Reflect.get(target, key, receiver);
          if (typeof key !== "string" || !prefix && ["id", "kind", "title", "zone"].includes(key)) return current;
          const path = prefix + key;
          if (["sort", "wait", "email", "request", "tool", "skill"].includes(path) && current) return track(current, path + ".");
          seen.add(path);
          if (Array.isArray(current)) return current.map(item => typeof item === "object" ? track(item, path + ".") : item);
          return current;
        } });
      }
      for (const variant of kind === "wait" ? [{}, { wait: { for: "hours", minutes: 0 } }, { wait: { for: "time", minutes: 60 } }]
        : kind === "approval" ? [{}, { toOwner: false }] : [{}]) {
        const sample = structuredClone({ ...view.stages[0], kind, ...defaults, ...variant } as BrowserFlowStage);
        if (sample.sort) sample.sort.notes = [{ id: "impact", question: "Impact?", kind: "score", levels: ["Low", "High"] }];
        if (kind === "subagent" || kind === "check") sample.routes = [{ answer: "Ready", to: view.stages[1]!.id }];
        const stage = track(sample);
        renderToStaticMarkup(createElement(ZonePanel, { stage, stages: [stage, view.stages[1]!], view, csrf: "",
          apply: unused, update: unused, pickKind: unused, remove: unused, makeStart: unused, onClose: unused }));
      }
      expect(seen, kind).toEqual(expected);
    }
  } finally { store.close(); }
});

test("a new step is always led to, and deleting one keeps the only way on", () => {
  const zone = { x: 0, y: 0, w: 260, h: 300, color: "slate" };
  const step = (id: string, kind: BrowserFlowStage["kind"], next: string | null, more: Partial<BrowserFlowStage> = {}): BrowserFlowStage =>
    ({ id, title: id, kind, zone, instructions: null, planning: null, approver: null, message: null, close: null, script: null, sort: null, next, onFail: null, ...more });
  const draft = (...stages: BrowserFlowStage[]): Draft => ({ name: "Orders", owner: "sam", start: stages[0]!.id, stages: [...stages, step("done", "done", null)] });
  const names = (from: Draft) => unreached(from.stages, [from.start]).map(s => s.id);
  const inbox = { kind: "inbox" as const, label: "Holding", about: "" };
  const options = (...to: string[]) => ({ options: to.map((one, i) => ({ label: "Choice " + (i + 1), to: one })) });
  for (const [to, led] of [[["end", "end"], [0, null]], [["end", "ship"], [1, "ship"]], [["ship", "ship"], [0, "ship"]]] as const) {
    const asked = draft(step("ask", "choose", null, options(...to)), step("ship", "inbox", "done"));
    const next = addStep(asked, inbox, "new", asked.stages[0]);
    expect(next.stages[0]!.options!.map(one => one.to)).toEqual(to.map((one, i) => i === led[0] ? "new" : one));
    expect(next.stages.find(s => s.id === "new")!.next).toBe(led[1]);
    expect(names(next)).not.toContain("new");
  }
  // With no answers yet there is nothing to put it on, so it is named rather than linked.
  for (const empty of [{ options: [] }, { sort: { question: "", answers: [], sureAt: 0.8, notes: [] } }]) {
    const bare = draft(step("ask", "options" in empty ? "choose" : "sort", null, empty));
    expect(names(addStep(bare, inbox, "new", bare.stages[0]))).toContain("new");
  }
  // "end" closes a choice's card. Anywhere else it is a step like any other.
  const end = step("end", "inbox", "done");
  const closes = draft(step("ask", "choose", null, options("end", "done")), end);
  expect(names(closes)).toEqual(["end"]);
  expect(withoutStep(closes, end).stages[0]!.options!.map(one => one.to)).toEqual(["end", "done"]);
  const sorts = draft(step("ask", "sort", null, { sort: { question: "", answers: [{ answer: "Yes", means: "", to: "end" }, { answer: "No", means: "", to: "end" }], sureAt: 0.8, notes: [] } }), end);
  expect(names(sorts)).toEqual([]);
  expect(addStep(sorts, inbox, "new", sorts.stages[0]).stages.find(s => s.id === "new")!.next).toBe("end");
  expect(names(withoutStep(sorts, sorts.stages[0]!))).toEqual([]);
  expect(withoutStep(sorts, sorts.stages[0]!).start).toBe("end");
  // Nothing picked: never after a step no card reaches.
  const island = draft(step("start", "inbox", "done"), step("alone", "inbox", null));
  expect(names(island)).toEqual(["alone"]);
  expect(lastStep(island, island.stages)?.id).toBe("start");
  // A script's answers are ways on too.
  const routed = draft(step("start", "inbox", "script"), step("script", "check", null, { routes: [{ answer: "Ready", to: "ship" }] }), step("ship", "inbox", "done"));
  expect(names(withoutStep(routed, routed.stages[1]!))).toEqual([]);
  // Two ways on can't both be kept: the steps left behind are the ones named.
  const split = draft(step("ask", "choose", null, options("one", "two")), step("one", "inbox", "done"), step("two", "inbox", "done"));
  expect(names(withoutStep(split, split.stages[0]!))).toEqual(["two"]);
});

const place = (x: number, y: number, h = 220) => ({ x, y, w: 260, h, color: "slate" });
const step = (id: string, kind: BrowserFlowStage["kind"], next: string | null, more: Partial<BrowserFlowStage> = {}): BrowserFlowStage =>
  ({ id, title: id, kind, zone: place(0, 0), instructions: null, planning: null, approver: null, message: null, close: null, script: null, sort: null, next, onFail: null, ...more });
const drawn = (...stages: BrowserFlowStage[]): Draft => ({ name: "Returns", owner: "sam", start: stages[0]!.id, stages });
const get = (from: Draft, id: string) => from.stages.find(one => one.id === id)!;
/** Every step a step's own ways lead to, by the way's name. */
const ways = (one: BrowserFlowStage) => [["next", one.next], ["onFail", one.onFail], ["limit", one.limit?.to ?? null],
  ...[...one.sort?.answers ?? [], ...one.routes ?? []].map(row => [row.answer, row.to]), ...(one.options ?? []).map(row => [row.label, row.to])] as [string, string | null][];
/** Rows of a drawing, read left to right then back, as a workflow of six steps wraps on the canvas. */
const returns = () => drawn(step("new", "inbox", "look", { zone: place(0, 0) }), step("look", "report", "decide", { zone: place(300, 0) }),
  step("decide", "approval", "stock", { zone: place(600, 0), onFail: "look" }), step("stock", "request", "tell", { zone: place(600, 280) }),
  step("tell", "notify", "done", { zone: place(300, 280) }), step("done", "done", null, { zone: place(0, 280) }));
const covers = (a: { x: number; y: number; w: number; h: number }, b: typeof a) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const apart = (from: Draft) => expect(from.stages.flatMap((a, i) => from.stages.slice(i + 1).filter(b => covers(a.zone, b.zone)).map(b => a.id + " on " + b.id))).toEqual([]);

function withKinds(use: (kinds: ReturnType<typeof workflowEdit>["kinds"]) => void) {
  const store = openStore(":memory:"), now = new Date("2026-11-11T12:00:00Z"), repo = "/repos/shop";
  try {
    addApprover(store, "sam", now); store.upsertProject(repo, "shop", now);
    const actor = verifyApproverStanding(store, "sam", store.accountOf("sam")!.generation, [repo], "personal");
    if (!actor.ok) throw Error(actor.reason);
    use(workflowEdit(store, actor.who, workflowProject(repo), "t-coding", false, { dir: null, sortReady: false }).kinds);
  } finally { store.close(); }
}

test("a new step of any kind goes on to what came after, never back or to itself", () => withKinds(kinds => {
  for (const kind of kinds.filter(one => one.kind !== "done")) for (const { id } of returns().stages.filter(one => one.kind !== "done")) {
    const from = returns(), after = get(from, id), next = addStep(from, kind as never, "added", after), added = get(next, "added"), what = kind.kind + " after " + after.id;
    expect(get(next, after.id).next, what).toBe("added");
    const on = ways(added).filter(([, to]) => to !== null);
    // A choice's "Ignore" ends the card on purpose. Every other way it names leads on.
    expect(on.length, what).toBeGreaterThan(0);
    for (const [way, to] of on) expect([after.next, ...(way === "Ignore" ? ["end"] : [])], what + ", " + way).toContain(to);
    expect(next.stages.flatMap(one => ways(one).filter(([, to]) => to === one.id)), what).toEqual([]);
    apart(next);
  }
  // After a named answer, it goes on to where that answer led.
  const sorts = drawn(step("sort", "sort", null, { sort: { question: "?", answers: [{ answer: "Yes", means: "", to: "a" }, { answer: "No", means: "", to: "b" }], sureAt: 0.8, notes: [] } }),
    step("a", "inbox", null, { zone: place(320, 0) }), step("b", "inbox", null, { zone: place(320, 280) }));
  for (const kind of kinds.filter(one => one.kind !== "done")) for (const [branch, to] of [[0, "a"], [1, "b"]] as const) {
    const next = addStep(sorts, kind as never, "added", sorts.stages[0], `sort.answers.${branch}.to`);
    expect(get(next, "sort").sort!.answers.map(one => one.to)).toEqual(branch ? ["a", "added"] : ["added", "b"]);
    expect(ways(get(next, "added")).filter(([way, on]) => on !== null && way !== "Ignore").map(([, on]) => on)).toContain(to);
    apart(next);
  }
}));

test("deleting the step work is sent back to clears that way, and never leaves a step leading to itself", () => {
  const next = withoutStep(returns(), get(returns(), "look"));
  expect(get(next, "new").next).toBe("decide");
  expect(get(next, "decide")).toMatchObject({ next: "stock", onFail: null });
  const all = drawn(step("start", "inbox", "a"), step("a", "check", "b", { onFail: "b", limit: { minutes: 5, to: "b" }, routes: [{ answer: "Again", to: "b" }] }), step("b", "inbox", "a"));
  expect(ways(get(withoutStep(all, all.stages[2]!), "a"))).toEqual([["next", null], ["onFail", null], ["limit", null], ["Again", ""]]);
  const asks = drawn(step("ask", "choose", null, { options: [{ label: "Fix", to: "fix" }] }), step("fix", "inbox", "ask"));
  expect(get(withoutStep(asks, asks.stages[1]!), "ask").options).toEqual([{ label: "Fix", to: "end" }]);
});

test("searching steps puts the name asked for first, and a ready step before one that needs setting up", () => withKinds(kinds => {
  const view = { kinds, stepGroups: STEP_GROUPS } as never;
  const found = (words: string) => matchingSteps(view, words).flatMap(group => group.kinds.map(kind => kind.kind));
  expect(found("wait")[0]).toBe("wait");
  expect(found("  WAIT ")[0]).toBe("wait");
  expect(found("send")[0]).toBe("send");
  expect(found("person")).toEqual(expect.arrayContaining(["approval", "choose"]));
  expect(found("")).toEqual(kinds.filter(one => one.kind !== "done").map(one => one.kind));
  const two = [{ kind: "sort", label: "Sort", about: "", group: "a", needs: "Add a key first." }, { kind: "send", label: "Sort later", about: "", group: "a" }, { kind: "wait", label: "Note", about: "sort", group: "b" }];
  const pick = (rows: typeof two, words: string) => matchingSteps({ kinds: rows, stepGroups: [{ id: "a", label: "A" }, { id: "b", label: "B" }] } as never, words).flatMap(group => group.kinds.map(kind => kind.label));
  expect(pick(two, "sort")).toEqual(["Sort", "Sort later", "Note"]);
  expect(pick(two, "so")).toEqual(["Sort later", "Sort", "Note"]);
}));

test("a copied step follows the one it was made from, with its settings, and goes where that one went", () => {
  const from = returns(), next = copyStep(from, get(from, "stock"), "stock-2");
  expect(get(next, "stock").next).toBe("stock-2");
  expect(get(next, "stock-2")).toEqual({ ...get(from, "stock"), id: "stock-2", title: "stock copy", zone: get(next, "stock-2").zone });
  expect(next.stages.map(one => one.id)).toEqual(["new", "look", "decide", "stock", "stock-2", "tell", "done"]);
  expect(unreached(next.stages, [next.start])).toEqual([]);
  apart(next);
  // Changing the copy leaves the original alone.
  const asks = drawn(step("ask", "choose", null, { title: "A".repeat(60), options: [{ label: "Ship", to: "ship" }] }), step("ship", "inbox", null, { zone: place(320, 0) }));
  const twice = copyStep(asks, asks.stages[0]!, "ask-2");
  expect(get(twice, "ask-2").options).toEqual([{ label: "Ship", to: "ship" }]);
  expect(get(twice, "ask-2").options).not.toBe(asks.stages[0]!.options);
  expect(get(twice, "ask-2").title).toHaveLength(60);
  // A name is never cut through the middle of a character.
  const boxes = copyStep(from, { ...get(from, "stock"), title: "📦".repeat(30) }, "stock-3");
  expect(get(boxes, "stock-3").title).toBe("📦".repeat(27) + " copy");
  // Its ways out are its own answers, so nothing leads to the copy until someone points one there.
  expect(unreached(twice.stages, [twice.start]).map(one => one.id)).toEqual(["ask-2"]);
});

test("moving a step takes its place on the canvas too", () => {
  const after = (id: string) => ({ after: id, link: "next", label: "" });
  const from = returns(), next = moveStep(from, "stock", after("decide"), after("tell"))!;
  expect(next.stages.map(one => one.id)).toEqual(["new", "look", "decide", "tell", "stock", "done"]);
  expect(get(next, "tell").zone).toMatchObject({ x: 600, y: 280 });
  expect(get(next, "stock").zone).toMatchObject({ x: 300, y: 280 });
  expect(moveStep(next, "stock", after("tell"), after("decide"))).toEqual(from);
  // Further away it goes in between, and covers nothing.
  const far = moveStep(from, "tell", after("stock"), { after: null, link: "next", label: "" })!;
  expect([far.start, get(far, "tell").next, get(far, "stock").next]).toEqual(["tell", "new", "done"]);
  apart(far);
});

test("a new step sits in line between its neighbours, and what starts cards covers none of them", () => {
  const inbox = { kind: "inbox" as const, label: "Holding", about: "" };
  const from = returns();
  // Down the side the drawing turns on: between them, at their size, and in the same column.
  const next = addStep(from, inbox, "added", get(from, "decide"));
  expect(get(next, "added").zone).toMatchObject({ x: 600, w: 260, h: 220 });
  expect(get(next, "added").zone.y).toBeGreaterThan(get(next, "decide").zone.y);
  expect(get(next, "stock").zone.y).toBeGreaterThan(get(next, "added").zone.y);
  expect(get(next, "look").zone).toEqual(get(from, "look").zone);
  // Where there is room already, nothing else moves.
  const wide = drawn(step("a", "inbox", "b", { zone: place(0, 0) }), step("b", "inbox", null, { zone: place(900, 0) }));
  const roomy = addStep(wide, inbox, "added", wide.stages[0]);
  expect(get(roomy, "b").zone).toEqual(wide.stages[1]!.zone);
  expect(get(roomy, "added").zone).toMatchObject({ y: 0 });
  // With room beside the step, but on the arrow into it, the box goes above instead.
  expect(startSpots(roomy.stages, [{ id: "b", height: 78 }])[0]!.side).toBe("Top");
  expect(startSpots(roomy.stages, [{ id: "a", height: 78 }])[0]!.side).toBe("Left");
  for (const one of [next, roomy, from]) for (const id of one.stages.map(s => s.id)) {
    const boxes = startSpots(one.stages, [{ id, height: 78 }, { id: one.start, height: 126 }]);
    for (const box of boxes) expect(one.stages.filter(s => covers(box, s.zone)).map(s => s.id), id).toEqual([]);
    expect(id !== one.start && covers(boxes[0]!, boxes[1]!), id).toBe(false);
  }
});

test("the Coding workflow is described to the Mac and iPhone apps as in their shared example", () => {
  const store = openStore(":memory:"), now = new Date("2026-11-11T12:00:00Z"), repo = "/repos/Shop";
  try {
    addApprover(store, "sam", now);
    store.upsertProject(repo, "Shop", now);
    const actor = verifyApproverStanding(store, "sam", store.accountOf("sam")!.generation, [repo], "personal");
    if (!actor.ok) throw Error(actor.reason);
    expect(JSON.parse(readFileSync("test/fixtures/workflow-edit.json", "utf8")))
      .toEqual(workflowEdit(store, actor.who, workflowProject(repo), "t-coding", true, { dir: null, sortReady: false }));
  } finally { store.close(); }
});

test("the Mac and iPhone apps are told which step each start begins in, and nothing else about it", () => {
  const store = openStore(":memory:"), now = new Date("2026-11-11T12:00:00Z"), repo = "/repos/Shop";
  try {
    addApprover(store, "sam", now);
    store.upsertProject(repo, "Shop", now);
    const actor = verifyApproverStanding(store, "sam", store.accountOf("sam")!.generation, [repo], "personal");
    if (!actor.ok) throw Error(actor.reason);
    const steps = flowFromSteps([{ id: "inbox", title: "Inbox", kind: "inbox" }, { id: "triage", title: "Triage", kind: "report", instructions: "Look into it." }]);
    const id = store.createFlow({ repo, name: "Orders", by: "sam", definitionJson: JSON.stringify(steps) }, now);
    const start = (config: object) => expect(addFlowTriggerTo(store, store.getFlow(id)!, config, "sam", now, null)).toMatchObject({ ok: true });
    const open = (phone: boolean) => workflowEdit(store, actor.who, workflowProject(repo), String(id), phone, { dir: null, sortReady: false });
    start({ kind: "button", label: "Check orders", questions: ["Which order?"], zone: "triage" });
    start({ kind: "schedule", schedule: "daily 09:00", title: "Morning check", zone: "inbox" });
    start({ kind: "button", label: "Anything else" });
    for (const phone of [false, true])
      expect(open(phone).startSteps).toEqual([{ step: "triage", name: "The “Check orders” button" }, { step: "inbox", name: "“Daily at 09:00”" }]);
    // A reply that outgrows the phone's frame is only a summary, with no starts in it.
    for (let i = 0; i < 40; i++) start({ kind: "button", label: `Check order ${i}`, zone: "triage" });
    expect(open(false).startSteps).toHaveLength(42);
    const summary = open(true);
    expect(summary.readOnly).toBe("This workflow needs a full review.");
    expect(summary.startSteps).toEqual([]);
    expect(Buffer.byteLength(JSON.stringify({ ok: true, result: summary }))).toBeLessThan(MAX_FRAME_PAYLOAD_BYTES);
  } finally { store.close(); }
});

test("removing or changing the last step an option speaks to says that the option goes too", () => {
  const { stages } = flowFromSteps([{ id: "look", title: "Look", kind: "report" }, { id: "build", title: "Build", kind: "task" }]);
  const options = [{ label: "Security audit", steps: ["build"], line: "" }, { label: "Depth", steps: ["look", "build"], line: "" }];
  const kept = (steps: readonly { id: string }[]) => optionsGone(options, steps as Parameters<typeof optionsGone>[1]);
  expect(kept(stages)).toEqual([]);
  expect(kept(stages.filter(one => one.id !== "build"))).toEqual(["The option “Security audit” goes too."]);
  expect(kept(stages.map(one => ({ ...one, kind: "notify" })))).toEqual(["The options “Security audit” and “Depth” go too."]);
});

test("each start is one plain sentence, and a paused one says so", () => {
  const said = (config: object) => startBlock(config as TriggerConfig, false).say;
  for (const [schedule, words] of [["weekdays:09:00", "Every weekday at 9:00"], ["daily:14:30", "Every day at 14:30"], ["weekly:1:08:00", "Every Monday at 8:00"], ["every:120", "Every 2 hours"]] as const)
    expect(said({ kind: "schedule", schedule, title: "Late orders" })).toBe(words);
  expect(startBlock({ kind: "schedule", schedule: "daily:09:00", title: "Late orders" } as TriggerConfig, true)).toMatchObject({ gives: "Late orders", paused: true });
  expect(startBlock({ kind: "schedule", schedule: "daily:09:00", title: "Orders {{date}}" } as TriggerConfig, false).gives).toBe("Request");
  expect(said({ kind: "button", label: "Check orders" })).toBe("When someone presses “Check orders”");
  expect(said({ kind: "email", sender: "sam@example.com", subject: null })).toBe("When an email arrives from sam@example.com");
  expect(said({ kind: "chat", app: "slack" })).toBe("When someone writes in Slack");
  expect(said({ kind: "github", watch: "issues", repo: "shop/app", label: "bug" })).toBe("When an issue labeled bug opens in shop/app");
  expect(said({ kind: "linear", label: null, team: "Shop", state: "Ready" })).toBe("When a Linear issue in Shop moves to Ready");
});

test("the apps are told what each block hands on, and no hint shows a fill-in as it is saved", () => {
  const kinds = (JSON.parse(readFileSync("test/fixtures/workflow-edit.json", "utf8")) as { kinds: { kind: FlowStageKind; block: { hands?: string[] }; fields: { hint?: string; advanced?: boolean }[] }[] }).kinds;
  expect(kinds.length).toBe(Object.keys(STAGE_HANDOFFS).length);
  for (const { kind, block, fields } of kinds) {
    expect(block.hands, kind).toEqual(STAGE_HANDOFFS[kind] === null ? undefined : stageFieldsOf(kind));
    for (const { hint } of fields) expect(hint ?? "", kind).not.toMatch(/[{}]|[Ff]ill-in/);
  }
  expect(kinds.flatMap(kind => kind.fields).filter(field => field.hint?.includes("Insert adds")).every(field => field.advanced)).toBe(true);
});

test("a workflow that only fits the phone without the blocks' own words can still be edited there", () => {
  const store = openStore(":memory:"), now = new Date("2026-11-11T12:00:00Z"), repo = "/repos/Shop";
  try {
    const sam = addApprover(store, "sam", now);
    if (!sam.ok) throw Error(sam.reason);
    store.upsertProject(repo, "Shop", now);
    const actor = verifyApproverStanding(store, "sam", store.accountOf("sam")!.generation, [repo], "personal");
    if (!actor.ok) throw Error(actor.reason);
    const id = store.createFlow({ repo, name: "Orders", by: "sam", definitionJson: JSON.stringify(FLOW_TEMPLATES[0]!.definition) }, now);
    const open = (phone: boolean) => workflowEdit(store, actor.who, workflowProject(repo), String(id), phone, { dir: null, sortReady: false });
    const size = (reply: unknown) => Buffer.byteLength(JSON.stringify({ ok: true, result: reply }));
    expect(open(true).kinds.every(kind => kind.block)).toBe(true);
    // Everyone who can decide is a choice in the reply, so a big team is what fills it.
    for (let i = 0; i < 400 && size(open(false)) <= MAX_FRAME_PAYLOAD_BYTES; i++)
      expect(addApprover(store, `someone-who-approves-at-the-shop-${i}`, now, { name: "sam", token: sam.token })).toMatchObject({ ok: true });
    const reply = open(true);
    expect(size(open(false))).toBeGreaterThan(MAX_FRAME_PAYLOAD_BYTES);
    expect(reply.readOnly).toBeNull();
    expect(reply.stages).toEqual(open(false).stages);
    expect(reply.kinds.length).toBeGreaterThan(0);
    expect(reply.kinds.some(kind => kind.block)).toBe(false);
    expect(size(reply)).toBeLessThanOrEqual(MAX_FRAME_PAYLOAD_BYTES);
  } finally { store.close(); }
});

/** The engine's words for a workflow with these steps, and what the editor makes of it. */
function editing(use: (open: (draft: Draft, more?: Partial<Words>) => ReturnType<typeof blockEditor>) => void) {
  const store = openStore(":memory:"), now = new Date("2026-11-11T12:00:00Z"), repo = "/repos/shop";
  try {
    addApprover(store, "sam", now); store.upsertProject(repo, "shop", now);
    const actor = verifyApproverStanding(store, "sam", store.accountOf("sam")!.generation, [repo], "personal");
    if (!actor.ok) throw Error(actor.reason);
    const words = { ...workflowEdit(store, actor.who, workflowProject(repo), "t-coding", false, { dir: null, sortReady: false }), begins: [], startSteps: [] };
    use((draft, more = {}) => blockEditor({ ...words, ...more }, draft));
  } finally { store.close(); }
}

test("a block goes only where it cuts nothing off, and Finish only where nothing follows", () => editing(open => {
  const editor = open(returns()), kind = (name: string) => editor.kinds.find(one => one.kind === name)!, at = (after: string) => editor.outline.spots.find(spot => spot.after === after)!;
  expect(kind("approval").label).toBe("Ask someone");
  expect(editor.add(kind("done"), "end", at("look"))).toBeNull();
  expect(editor.kindsAt(at("look")).map(one => one.kind)).not.toContain("done");
  expect(editor.kindsFor(get(returns(), "look")).map(one => one.kind)).not.toContain("done");
  const asks = editor.add(kind("sort"), "sort", at("look"))!;
  expect(get(asks, "sort").sort!.answers.map(one => one.to)).toEqual(["decide", "decide"]);
  // An email reads out a draft's words only where a draft has been made.
  const writes = open(drawn(step("tell", "notify", "write"), step("write", "draft", null, { zone: place(300, 0) })));
  const mail = (after: string) => get(writes.add(kind("email"), "mail", writes.outline.spots.find(spot => spot.after === after)!)!, "mail").email!.body;
  expect([mail("tell"), mail("write")]).toEqual(["", "{{stage.write}}"]);
  // Picked without a place it follows the chosen block, or goes to the end that is open.
  expect(writes.placeFor(kind("notify"), "tell")!.after).toBe("tell");
  expect(writes.placeFor(kind("notify"), null)!.after).toBe("write");
  expect(editor.placeFor(kind("done"), null)).toBeUndefined();
  // Up and down take the nearest place that works, and there is none past an end.
  expect(writes.nudge(get(writes.draft, "write"), -1)!.start).toBe("write");
  expect(writes.nudge(get(writes.draft, "write"), 1)).toBeNull();
}));

test("deleting a step says what else it changes, and who waits for it", () => editing(open => {
  const waiting = [{ step: "look", name: "Refunds" }, { step: "tell", name: "Other" }];
  const from = drawn(step("look", "draft", "ask", { title: "Write it" }), step("ask", "approval", "tell", { title: "Ask someone", onFail: "look" }),
    step("tell", "notify", null, { title: "Tell the team", message: "{{stage.look}}" }));
  const editor = open(from, { waiting });
  expect(editor.deleted(["look"], withoutStep(from, from.stages[0]!))).toEqual(["“Tell the team” uses the draft from Write it, which will be missing.",
    "If sent back on “Ask someone” now leads nowhere.", "The workflow “Refunds” starts when a request gets here. It won’t start this way any more."]);
  expect(editor.deleted(["ask"], withoutStep(from, from.stages[1]!))).toEqual([]);
  const picks = drawn(step("pick", "choose", null, { options: [{ label: "Fix", to: "fix" }, { label: "Go", to: "go" }] }), step("fix", "notify", "go"), step("go", "notify", null));
  expect(open(picks).deleted(["fix"], withoutStep(picks, picks.stages[1]!))).toEqual(["“Fix” on “pick” now goes to “go”."]);
}));

test("who waits for a step is told on the web only, and only from projects the person can open", () => {
  const store = openStore(":memory:"), now = new Date("2026-11-11T12:00:00Z");
  try {
    addApprover(store, "sam", now);
    for (const name of ["shop", "secret"]) store.upsertProject("/repos/" + name, name, now);
    const actor = verifyApproverStanding(store, "sam", store.accountOf("sam")!.generation, ["/repos/shop"], "personal");
    if (!actor.ok) throw Error(actor.reason);
    const flow = (repo: string, name: string) => store.createFlow({ repo, name, by: "sam", definitionJson: JSON.stringify({ version: 1, start: "look", stages: [step("look", "inbox", null)] }) }, now);
    const watched = flow("/repos/shop", "Returns");
    const waits = (repo: string, name: string) => store.addFlowTrigger({ flow: flow(repo, name), kind: "flow", configJson: JSON.stringify({ kind: "flow", flow: watched, when: "look", zone: null }), hookHash: null, cursor: null, nextAt: null, by: "sam" }, now);
    waits("/repos/shop", "Refunds"); waits("/repos/secret", "Hidden");
    store.updateFlowTrigger(waits("/repos/shop", "Stopped"), { state: "paused" }, now);
    const read = (phone: boolean) => workflowEdit(store, actor.who, workflowProject("/repos/shop"), String(watched), phone, { dir: null, sortReady: false }).waiting;
    expect(read(false)).toEqual([{ step: "look", name: "Refunds" }]);
    expect(read(true)).toBeUndefined();
  } finally { store.close(); }
});

test("a block is offered where the Mac and iPhone offer it", () => {
  const read = (name: string) => JSON.parse(readFileSync(`test/fixtures/${name}.json`, "utf8")), words = read("workflow-edit") as Words;
  const rows = (read("workflow-chain").workflows as { name: string; start: string; stages: BrowserFlowStage[]; adds?: [string, string, boolean][] }[]).filter(one => one.adds);
  expect(rows).not.toEqual([]);
  for (const { start, stages, adds } of rows) {
    const editor = blockEditor(words, { name: "", owner: "", start, stages: stages.map(one => ({ ...step(one.id, one.kind, one.next), ...one })) });
    for (const [kind, after, offered] of adds!) expect(editor.kindsAt(editor.outline.spots.find(spot => spot.after === after)).some(one => one.kind === kind), `${kind} after ${after}`).toBe(offered);
  }
});

test("a start in a project the person can't open is said, not named, and the blocks can still be moved", () => {
  const store = openStore(":memory:"), now = new Date("2026-11-11T12:00:00Z");
  try {
    addApprover(store, "sam", now);
    for (const name of ["shop", "secret"]) store.upsertProject("/repos/" + name, name, now);
    const actor = verifyApproverStanding(store, "sam", store.accountOf("sam")!.generation, ["/repos/shop"], "personal");
    if (!actor.ok) throw Error(actor.reason);
    const flow = (repo: string, name: string, stages: BrowserFlowStage[]) => store.createFlow({ repo, name, by: "sam", definitionJson: JSON.stringify({ version: 1, start: stages[0]!.id, stages }) }, now);
    const hidden = flow("/repos/secret", "Hidden", [step("in", "inbox", null)]), id = flow("/repos/shop", "Returns", [step("look", "inbox", "wait"), step("wait", "inbox", null)]);
    const starts = (config: object, kind: string) => store.addFlowTrigger({ flow: id, kind, configJson: JSON.stringify(config), hookHash: null, cursor: null, nextAt: null, by: "sam" }, now);
    starts({ kind: "flow", flow: hidden, when: "in", zone: null }, "flow");
    starts({ kind: "button", label: "Report a return", zone: "wait", questions: ["What came back?"] }, "button");
    const words = workflowEdit(store, actor.who, workflowProject("/repos/shop"), String(id), false, { dir: null, sortReady: false }) as Words;
    expect(words.begins!.map(one => [one.say, one.step])).toEqual([["When something you can’t open here happens", undefined], ["When someone presses “Report a return”", "wait"]]);
    expect(JSON.stringify(words)).not.toContain("Hidden");
    const editor = blockEditor(words, { name: words.name, owner: words.owner, start: words.start, stages: words.stages as Draft["stages"] });
    expect(editor.nudge(editor.find("look")!, 1)?.start).toBe("wait");
  } finally { store.close(); }
});
