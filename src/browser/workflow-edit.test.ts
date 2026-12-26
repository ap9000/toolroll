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
import { ZonePanel } from "./views/flow-view.js";
import { addStep, lastStep, withoutStep, type Draft } from "./views/workflow-steps.js";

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
          if (["sort", "wait", "email", "request", "tool"].includes(path) && current) return track(current, path + ".");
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
    expect(summary.readOnly).toMatch(/Mac/);
    expect(summary.startSteps).toEqual([]);
    expect(Buffer.byteLength(JSON.stringify({ ok: true, result: summary }))).toBeLessThan(MAX_FRAME_PAYLOAD_BYTES);
  } finally { store.close(); }
});
