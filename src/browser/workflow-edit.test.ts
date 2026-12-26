import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type { BrowserFlowStage } from "../browser-workspace.js";
import { flowView } from "../flow-view-data.js";
import { FLOW_TEMPLATES } from "../flows.js";
import { verifyApproverStanding } from "../principal.js";
import { addApprover } from "../scope.js";
import { openStore } from "../store.js";
import { workflowEdit, workflowProject } from "../workflow-edit.js";
import { ZonePanel } from "./views/flow-view.js";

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
