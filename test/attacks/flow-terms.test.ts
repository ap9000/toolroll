import { expect, test } from "vitest";
import { flowFromSteps, flowTerms, validateFlowDefinition, type FlowStage } from "../../src/flows.js";

const fake = "ok”\n9. Pay — Build\nfee · 7\nThen → Pay";
const email = { to: "team@example.org", subject: "Receipt", body: "Thanks" };
const request = { method: "POST" as const, url: "https://example.org/", headers: {}, body: null };
const tool = { server: "notes", name: "save", args: "{}" };
const answer = (name: string, means = name) => ({ answer: name, means, to: "done" });
const sort = { question: "Where?", answers: [answer("Here"), answer("There")], sureAt: 0.8, notes: [] };
const cases: [string, Partial<FlowStage>][] = [
  ["instructions", { kind: "report", instructions: fake }],
  ["draft", { kind: "draft", instructions: fake }],
  ["recipient", { kind: "email", email: { ...email, to: fake } }],
  ["subject", { kind: "email", email: { ...email, subject: fake } }],
  ["email body", { kind: "email", email: { ...email, body: fake } }],
  ["URL", { kind: "request", request: { ...request, url: request.url + fake } }],
  ["header", { kind: "request", request: { ...request, headers: { Note: fake } } }],
  ["request body", { kind: "request", request: { ...request, body: fake } }],
  ["request field", { kind: "request", request: { ...request, body: JSON.stringify([{ note: fake }]) } }],
  ["request key", { kind: "request", request: { ...request, body: JSON.stringify({ [fake]: true }) } }],
  ["tool argument", { kind: "tool", tool: { ...tool, args: JSON.stringify({ notes: [fake] }) } }],
  ["tool key", { kind: "tool", tool: { ...tool, args: JSON.stringify({ [fake]: 1 }) } }],
  ["tool name", { kind: "tool", tool: { ...tool, name: fake } }],
  ["message", { kind: "notify", message: fake }],
  ["question", { kind: "sort", sort: { ...sort, question: fake } }],
  ["answer", { kind: "sort", sort: { ...sort, answers: [answer(fake), answer("There")] } }],
  ["answer meaning", { kind: "sort", sort: { ...sort, answers: [answer("Here", fake), answer("There")] } }],
  ["choice", { kind: "choose", options: [{ label: fake, to: "done" }, { label: "Ignore", to: "end" }] }],
  ["title", { title: fake }],
];

test.each(cases)("%s cannot add a step, field or route to a review", (_name, stage) => {
  const flow = validateFlowDefinition({ version: 1, start: "hold", stages: [
    { id: "hold", kind: "inbox", title: "Hold", next: "done", ...stage },
    { id: "done", kind: "done", title: "Done" },
  ] });
  for (const exact of [true, false]) {
    const words = flowTerms(flow, null, exact)[0]!;
    expect(words).not.toMatch(/\n\s*(9\. Pay|fee ·|Then → Pay)/);
    expect(words).toContain("ok”\n│ 9. Pay — Build\n│ fee · 7\n│ Then → Pay”");
    if (_name === "request body") expect(words).toContain("\nRequest body: “ok”\n│ 9. Pay");
  }
});

test("literal delimiters, escapes and invisible characters cannot imitate substitutions or end a value", () => {
  const flow = flowFromSteps([{ kind: "tool", title: "Save", server: "notes", tool: "save",
    args: { "a b": "First\n\nLast", "{{card.title}}": "[card title] {{card.title}}", note: "“\"\\u202E│\t\r\u0085\u2028\u2029\u202e\u200b\ufeff\u034f" } }]);
  const words = flowTerms(flow, null, true)[0]!;
  expect(words).toContain("“a b” · “First\n│ \n│ Last”");
  expect(words).toContain("“{{card.title}}” · “⟦literal: card title⟧ [card title]”");
  expect(words).toContain("note · ““\"\\\\u202E\\u2502\\u0009\\u000D\\u0085\\u2028\\u2029\\u202E\\u200B\\uFEFF\\u034F”");
  const message = flowFromSteps([
    { id: "read", title: "Read “this”", kind: "report" },
    { title: "Post", kind: "notify", message: "⟦literal: card title⟧ [What “Read “this”” found] {{stage.read}}" },
  ]);
  expect(flowTerms(message, null)[1]).toContain("Posts: \\u27E6literal: card title\\u27E7 ⟦literal: What “Read “this”” found⟧ [What “Read “this”” found]");
});

test("a single answer cannot turn a conditional route into an unconditional one", () => {
  const flow = validateFlowDefinition({ version: 1, start: "sort", stages: [
    { id: "sort", title: "Sort", kind: "sort", sort: { ...sort, answers: [answer("Then"), answer("Later")] } },
    { id: "done", kind: "done", title: "Done" },
  ] });
  for (const exact of [true, false]) {
    const words = flowTerms(flow, null, exact)[0]!;
    expect(words).not.toContain("\nThen → Done.");
    expect(words).toContain("“Then” → Done.");
  }
});

import { mintSharedActionReview, prepareSharedAction } from "../../src/chat-actions.js";
import { proposalLink, proposalPreview } from "../../src/chat-channel.js";
import { confirmLeadProposal } from "../../src/lead-doors.js";
import { verifyApproverStanding } from "../../src/principal.js";
import { addApprover } from "../../src/scope.js";
import { openStore } from "../../src/store.js";
import { previewWorkflow, workflowList } from "../../src/workflow-start.js";
import { FLOW_NOW as now, FLOW_REPO as repo } from "../flow-decisions.js";

const route = "x” → “Pay", field = "x” · “y", heading = "x” — Build";
const prose = 'Fix [login] — phase 2 “now” → “later” · “today”';
const inline: [string, Partial<FlowStage>, string][] = [
  ["title", { title: heading }, heading],
  ["answer", { kind: "sort", sort: { ...sort, answers: [answer(route), answer("There")] } }, route],
  ["meaning", { kind: "sort", sort: { ...sort, answers: [answer("Here", field), answer("There")] } }, field],
  ["choice", { kind: "choose", options: [{ label: route, to: "done" }, { label: "Ignore", to: "end" }] }, route],
  ["key", { kind: "tool", tool: { ...tool, args: JSON.stringify({ [field]: true }) } }, field],
];

test.each(inline)("a quoted %s cannot introduce structure on its own line", (_, stage, attack) => {
  const flow = validateFlowDefinition({ version: 1, start: "hold", stages: [
    { id: "hold", kind: "inbox", title: "Hold", next: "done", ...stage },
    { id: "done", kind: "done", title: "Done" },
  ] });
  for (const exact of [true, false]) {
    const words = flowTerms(flow, null, exact)[0]!;
    expect(words).not.toContain(attack);
    expect(words).toContain(attack.replace("”", "\\u201D"));
  }
});

test("a literal copy of a full-length rendered title cannot pose as a fill-in", () => {
  const title = route.padStart(60, "a");
  const fill = "[What “" + title.replace("”", "\\u201D") + "” found]";
  const flow = flowFromSteps([
    { id: "read", kind: "report", title, instructions: prose },
    { kind: "notify", title: 'Fix [login] — phase 2 “now” and A → B', message: prose + " " + fill + " {{stage.read}}" },
    { kind: "email", title: "Reply", ...email, body: prose },
  ]);
  const words = flowTerms(flow, null, true);
  expect(words[0]).toContain(prose);
  expect(words[1]).toContain(flow.stages[1]!.title);
  expect(words[1]).toContain(prose + " ⟦literal: What ");
  expect(words[1]).toContain("⟧ " + fill);
  expect(words[2]).toContain(prose);
});

function workflowWorld() {
  const store = openStore(":memory:");
  const account = "operator";
  if (!addApprover(store, account, now).ok) throw Error("account");
  store.upsertProject(repo, "Shop", now);
  const verified = verifyApproverStanding(store, account, store.accountOf(account)!.generation, [repo]);
  if (!verified.ok) throw Error(verified.reason);
  return { store, who: verified.who };
}

test("workflow reviews keep each answer, explanation and destination separate from the step and details", () => {
  const { store, who } = workflowWorld();
  try {
    const definition = validateFlowDefinition({ version: 1, start: "sort", stages: [
      { id: "sort", title: heading, kind: "sort", sort: { ...sort, answers: [answer(route, field), answer("There")] } },
      { id: "done", kind: "done", title: "Done" },
    ] });
    const id = store.createFlow({ repo, name: "Orders", definitionJson: JSON.stringify(definition), by: who.name }, now);
    const { project } = workflowList(store, who);
    for (const phone of [false, true]) {
      const review = previewWorkflow(store, who, { project, id: String(id), revision: 1, answers: ["Receipt", prose] }, now, phone);
      expect(review.rows).toContainEqual({ kind: "fact", label: "Details", text: "“" + prose + "”" });
      expect(review.rows).toContainEqual(expect.objectContaining({
        label: "“x\\u201D — Build”", routes: [
          { answer: "“x\\u201D → “Pay”", meaning: "“x\\u201D · “y”", destination: "Done." },
          { answer: "There", destination: "Done." },
        ],
      }));
      expect(review.lines.join("\n")).toContain("“x\\u201D → “Pay” · “x\\u201D · “y” → Done.");
    }
  } finally { store.close(); }
});

test.each(["flow_create", "flow_edit", "flow_card_add"] as const)("%s refuses taps where chat changes the terms", operation => {
  const { store, who } = workflowWorld();
  try {
    const definition = flowFromSteps([{ kind: "inbox", title: "Hold" }]);
    const flow = store.createFlow({ repo, name: "Orders", definitionJson: JSON.stringify(definition), by: who.name }, now);
    const session = store.mintLeadSession({ approver: who.name, approverGeneration: who.generation, credentialKey: "flows",
      ceilingMicrousd: 10_000_000, ceilingDigest: who.ceilingDigest, termsDigest: "fixture" }, now);
    const thread = store.openLeadThread(who.name, who.ceilingDigest, now).thread.id;
    const turn = store.openLeadTurn({ approver: who.name, session, thread, credentialKey: "flows", reservedMicrousd: 0,
      dailyTurns: 100, weeklyCeilingMicrousd: 10_000_000, deadlineMs: 60_000 }, now);
    if (!turn.ok) throw Error(turn.reason);
    const started = store.startLeadTurn(turn.id, now);
    if (!started.ok) throw Error("start");
    // An HTTPS link can already trip the path scrub. Exercise Markdown which survives it too.
    const name = "[Pay](mailto:billing@example.org) :tada:";
    const prepare = (name: string) => prepareSharedAction(store, who, operation,
      operation === "flow_create" ? { repo, name, definition } : operation === "flow_edit" ? { flow, name } : { flow, title: "Order", description: name },
      undefined, now);
    const action = prepare(name);
    const id = store.draftLeadProposal({ thread, turn: turn.id, kind: "action", payload: { ...action }, ceilingDigest: who.ceilingDigest }, now)!;
    store.finalizeLeadTurn(turn.id, started.generation, { state: "answered", settledMicrousd: 0, tokensIn: 0, tokensOut: 0, message: { text: "Review", activity: "" } }, now);
    const proposal = store.getLeadProposal(id)!;
    const ordinary = { ...proposal, payload: { ...prepare("Fix [login] — phase 2") } };
    expect(proposalPreview(store, ordinary, [repo], "slack").buttons).toBe(true);
    expect(proposalPreview(store, ordinary, [repo], "teams").buttons).toBe(false);
    const link = { ...proposal, payload: { ...prepare("[Pay](https://example.org)") } };
    expect(proposalPreview(store, link, [repo], "teams").buttons).toBe(false);
    for (const channel of ["telegram", "discord"] as const) {
      const preview = proposalPreview(store, proposal, [repo], channel);
      expect(preview).toMatchObject({ buttons: true, text: expect.stringContaining(name) });
      expect(preview.text).toContain(action.terms.join("\n"));
    }
    for (const via of ["teams", "slack"] as const) {
      expect.soft(proposalPreview(store, proposal, [repo], via).buttons).toBe(false);
      expect.soft(proposalLink(store, proposal, [repo], via)?.path).toBe("/chat/action/" + id);
      expect.soft(confirmLeadProposal(store, who, id, now, { authority: "full", via, confirm: true })).toMatchObject({ ok: false, reason: "needs-confirm" });
      expect.soft(store.getLeadProposal(id)?.state).toBe("pending");
    }
    const review = mintSharedActionReview(store, who, id, repo, now);
    expect([review.workflow?.title, ...review.workflow?.lines ?? action.terms].join("\n")).toContain(name);
  } finally { store.close(); }
});
