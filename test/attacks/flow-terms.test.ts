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
