/** Skill steps: Claude writes the questions or options for a card, a person answers, and the answers go on. The card is
 * real, and so are the passes; only Claude's reply is given here. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { listAvailableSkills } from "./builtin-skills.js";
import { stageReferenceProblems } from "./contracts/stage-output.js";
import { advanceFlows, flowDefinitionOf, flowGoalCuts, moveCardInFlow, startPresetWorkflow } from "./flow-engine.js";
import { flowCardWaitsOn, flowView } from "./flow-view-data.js";
import { runFlowSteps, type StepIo } from "./flow-steps.js";
import { flowFromSteps, readFlowDefinition } from "./flows.js";
import { projectStates } from "./agent-state.js";
import { addApprover } from "./scope.js";
import { applySkillStepAction, readSkillStepSession } from "./skill-step-runtime.js";
import { importLibrarySkill } from "./skill-library.js";
import { openStore, type Store } from "./store.js";
import { WORKFLOW_PRESETS, workflowPresetOf, workflowPresetSummaries } from "./workflow-presets.js";

const T0 = new Date("2026-12-26T18:00:00Z"), at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000), repo = "/repos/app";
const QUESTIONS = { questions: [
  { heading: "Offline limit", prompt: "How much should stay offline?", context: "The cache keeps 50 threads.", choices: [{ label: "Last 50 threads", recommended: true }, { label: "Everything", consequence: "Uses more space." }] },
  { heading: "Conflicts", prompt: "Who wins a conflict?", choices: [{ label: "The newest edit" }, { label: "The Mac", summary: "It holds the database.", recommended: true }] },
] };
const OPTIONS = { prompt: "How should sync work?", options: ["Pull", "Push", "Both"].map((title, n) => ({ title, summary: `${title} changes.`, pros: ["Simple"], cons: [], recommended: n === 0 })) };

let store: Store, prompts: string[], replies: (string | Error)[];
beforeEach(() => {
  store = openStore(":memory:");
  prompts = []; replies = [];
  for (const name of ["alex", "sam"]) addApprover(store, name, T0);
  store.upsertProject(repo, "App", T0);
});
afterEach(() => store.close());

const io = (): StepIo => ({ draft: async ({ prompt }: { prompt: string }) => {
  prompts.push(prompt);
  const reply = replies.shift();
  if (reply === undefined) throw new Error("Claude was asked once too often");
  return reply instanceof Error ? { ok: false, said: reply.message } : { ok: true, text: reply, ms: 5 };
} }) as unknown as StepIo;
const pass = async (minute: number) => { advanceFlows(store, repo, at(minute)); await runFlowSteps(store, repo, at(minute), io()); };
const flowOf = (steps: Parameters<typeof flowFromSteps>[0]) => store.createFlow({ repo, name: "Work", by: "alex", definitionJson: JSON.stringify(flowFromSteps(steps, null)) }, T0);
const cardOf = (flow: number, stage: string) => store.addFlowCard({ flow, title: "Offline threads", description: "Keep recent threads readable.", stage, by: "alex", byKind: "person" }, T0);
const act = (card: number, action: Record<string, unknown>, minute = 1, who = "alex") => {
  const row = store.getFlowCard(card)!, flow = store.getFlow(row.flow)!;
  // Written here as the visit's own count: 1 is what Claude wrote, 2 is after the first answer.
  const expectedRevision = row.entry * 1_000_000 + (action["expectedRevision"] as number);
  return applySkillStepAction(store, flow, flowDefinitionOf(flow)!, card, who, { ...action, expectedRevision }, at(minute));
};
const session = (card: number) => readSkillStepSession(store.getFlowCard(card)!);
const waits = (card: number, name = "alex") => { const row = store.getFlowCard(card)!; return flowCardWaitsOn(store, store.getFlow(row.flow)!, row, { name, approver: true }).skill; };
const asks = () => projectStates(store, { principal: "coordinator", repos: [repo] }, "alex", T0).flatMap(one => one.flowAsks).length;

const ask = [{ id: "ask", title: "Ask", kind: "skill", skill: "grill-me", next: "Tell" }, { id: "tell", title: "Tell", kind: "inbox" }] as Parameters<typeof flowFromSteps>[0];
const pick = [{ id: "ask", title: "Pick", kind: "skill", skill: "mock-abc", next: "Tell" }, { id: "tell", title: "Tell", kind: "inbox" }] as Parameters<typeof flowFromSteps>[0];

describe("questions", () => {
  test("nothing is shown until Claude wrote it; then the card waits on its person, once", async () => {
    const card = cardOf(flowOf(ask), "ask");
    advanceFlows(store, repo, T0);
    expect(session(card)).toBeNull();
    expect([waits(card), asks()]).toEqual([false, 0]);
    replies = [JSON.stringify(QUESTIONS)];
    await pass(0); await pass(1); await pass(2);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("Offline threads");
    expect(session(card)!.questionCard!.questions.map(one => [one.prompt, one.answer])).toEqual([["How much should stay offline?", null], ["Who wins a conflict?", null]]);
    expect(session(card)!.liveSpec!.sections.map(one => one.body)).toEqual(["Keep recent threads readable.", "Not decided yet.", "Not decided yet."]);
    expect([waits(card), waits(card, "sam"), asks()]).toEqual([true, false, 1]);
    // The open step is the apps' to draw: its data is never read out as a step's output.
    const shown = flowView(store, store.getFlow(store.getFlowCard(card)!.flow)!, { name: "alex", approver: true }, card, { dir: null, repos: [repo] }).cards[0]!;
    expect(shown.outputs).toEqual([]);
    expect(shown.waiting).toBe("Waiting for alex to answer, in the Mac or iPhone app");
  });

  test("the brief holds what was answered, and is approved only when every question is", async () => {
    const card = cardOf(flowOf(ask), "ask");
    replies = [JSON.stringify(QUESTIONS)];
    await pass(0);
    expect(() => act(card, { action: "approve-spec", expectedRevision: 1 })).toThrow("Answer every question first.");
    act(card, { action: "answer-question", expectedRevision: 1, questionId: "q1", customText: "The last 20" });
    expect(() => act(card, { action: "answer-question", expectedRevision: 1, questionId: "q2", choiceId: "c1" })).toThrow(/updated elsewhere/);
    expect(() => act(card, { action: "answer-question", expectedRevision: 2, questionId: "q2", choiceId: "c9" })).toThrow(/Choose one/);
    expect(() => act(card, { action: "answer-question", expectedRevision: 2, questionId: "q2", customText: ["ghp", "t".repeat(36)].join("_") })).toThrow(/password or key/);
    act(card, { action: "answer-question", expectedRevision: 2, questionId: "q2", decideForMe: true });
    expect(act(card, { action: "approve-spec", expectedRevision: 3 }).movedTo).toBe("tell");
    const now = store.getFlowCard(card)!;
    expect(now.stage).toBe("tell");
    expect(now.outputs["ask.brief"]).toBe("# Brief: Offline threads\n\n## Request\nKeep recent threads readable.\n\n## Offline limit\nThe last 20\n\n## Conflicts\nThe Mac: It holds the database. (Claude's suggestion)");
    expect(now.outputs["ask.decisions"]).toBe("- How much should stay offline? The last 20\n- Who wins a conflict? The Mac");
    expect(Object.keys(now.outputs).some(key => key.startsWith("__"))).toBe(false);
  });

  test("a card moved away while it waits asks again from the start when it comes back", async () => {
    const card = cardOf(flowOf(ask), "ask");
    replies = [JSON.stringify(QUESTIONS), JSON.stringify(QUESTIONS)];
    await pass(0);
    const firstVisit = session(card)!.revision;
    act(card, { action: "answer-question", expectedRevision: 1, questionId: "q1", choiceId: "c1" });
    expect(moveCardInFlow(store, store.getFlowCard(card)!, "tell", "alex", at(2))).toMatchObject({ ok: true });
    expect([session(card), waits(card), asks()]).toEqual([null, false, 0]);
    expect(moveCardInFlow(store, store.getFlowCard(card)!, "ask", "alex", at(3))).toMatchObject({ ok: true });
    expect(() => act(card, { action: "answer-question", expectedRevision: 2, questionId: "q2", choiceId: "c1" }, 3)).toThrow(/isn't ready/);
    await pass(4);
    expect(session(card)!.questionCard!.questions.every(one => one.answer === null)).toBe(true);
    // A screen left open on the first visit can't answer the second one's questions.
    const flow = store.getFlow(store.getFlowCard(card)!.flow)!;
    for (const revision of [firstVisit, firstVisit + 1])
      expect(() => applySkillStepAction(store, flow, flowDefinitionOf(flow)!, card, "alex", { action: "answer-question", expectedRevision: revision, questionId: "q1", choiceId: "c1" }, at(5))).toThrow(/updated elsewhere/);
  });

  test("only the card's person answers", async () => {
    const card = cardOf(flowOf(ask), "ask");
    replies = [JSON.stringify(QUESTIONS)];
    await pass(0);
    expect(() => act(card, { action: "answer-question", expectedRevision: 1, questionId: "q1", choiceId: "c1" }, 1, "sam")).toThrow("Only alex answers here.");
    expect(session(card)!.questionCard!.questions[0]!.answer).toBeNull();
  });
});

describe("who is asked, and what the build is told", () => {
  test("whoever starts a preset is asked, also in a workflow someone else started first", async () => {
    const start = (who: string) => { const made = startPresetWorkflow(store, { repo, preset: workflowPresetOf("refactor")!, title: "Tidy exports" }, who, T0); if (!made.ok) throw Error(made.message); return made.cardId; };
    const first = start("alex"), second = start("sam");
    expect(store.getFlowCard(second)!.flow).toBe(store.getFlowCard(first)!.flow);
    replies = [JSON.stringify(QUESTIONS), JSON.stringify(QUESTIONS)];
    await pass(0);
    expect([waits(first), waits(first, "sam"), waits(second), waits(second, "sam")]).toEqual([true, false, false, true]);
    // Given to someone else while it is open: the words follow, on the next pass.
    store.setFlowCardOwner(second, "alex", "sam", at(1));
    await pass(1);
    expect(store.getFlowCard(second)!.waiting).toBe("Waiting for alex to answer, in the Mac or iPhone app");
    expect(startPresetWorkflow(store, { repo, preset: workflowPresetOf("refactor")!, title: "Tidy", description: "x".repeat(4_001) }, "alex", T0)).toEqual({ ok: false, message: "Keep the details to 4,000 characters to start a workflow." });
  });

  test("a brief too long for the build's goal is attached to it whole", async () => {
    const made = startPresetWorkflow(store, { repo, preset: workflowPresetOf("refactor")!, title: "Tidy exports", description: "Keep every export. ".repeat(210).trim() }, "alex", T0);
    if (!made.ok) throw Error(made.message);
    replies = [JSON.stringify(QUESTIONS)];
    await pass(0);
    act(made.cardId, { action: "answer-question", expectedRevision: 1, questionId: "q1", customText: "Only the last 20 threads" });
    act(made.cardId, { action: "answer-question", expectedRevision: 2, questionId: "q2", choiceId: "c1" });
    act(made.cardId, { action: "approve-spec", expectedRevision: 3 });
    advanceFlows(store, repo, at(2));
    const task = store.getFlowCard(made.cardId)!.task!, goal = store.getScope(task)!.goal;
    expect(goal).toContain("[The brief approved in Scope & Risks: attached in full below]");
    expect(flowGoalCuts(store, task, goal)).toEqual([{ label: "The brief approved in Scope & Risks", text: expect.stringContaining("Only the last 20 threads") as string }]);
  });
});

describe("a skill of your own", () => {
  test("one named like a built-in runs only where it was chosen, and what it asks can always be answered", async () => {
    const home = mkdtempSync(join(tmpdir(), "so-skill-step-"));
    try {
      const text = "---\nname: grill-me\ndescription: Ask our way.\nui_primitives: [live-spec]\n---\nAsk about OUR RULES.";
      importLibrarySkill(store, { actor: "alex", files: [{ path: "SKILL.md", base64: Buffer.from(text).toString("base64") }], source: "manual", home, env: {} }, T0);
      const own = listAvailableSkills(store, repo).find(one => one.name === "grill-me")!;
      expect(own.source).not.toBe("builtin");
      const pinned = (version: string) => cardOf(flowOf([{ id: "ask", title: "Ask", kind: "skill", skill: { name: "grill-me", version }, next: "Tell" }, { id: "tell", title: "Tell", kind: "inbox" }]), "ask");
      const builtin = cardOf(flowOf(ask), "ask"), chosen = pinned(own.version);
      replies = [JSON.stringify(QUESTIONS), JSON.stringify(QUESTIONS)];
      await pass(0);
      expect(prompts.map(one => one.includes("OUR RULES"))).toEqual([false, true]);
      for (const card of [builtin, chosen]) expect(session(card)!.primitives).toEqual(["question-card", "live-spec"]);
      const old = pinned("0".repeat(64));
      await pass(1);
      expect(store.getFlowCard(old)!.waiting).toBe("The grill-me skill changed. Open the workflow and choose it again to use the new version.");
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});

describe("options", () => {
  test("nothing is chosen for the person, and the choice goes on", async () => {
    const card = cardOf(flowOf(pick), "ask");
    replies = [JSON.stringify(OPTIONS)];
    await pass(0);
    expect(session(card)!.abPicker).toMatchObject({ selectedOptionId: null, locked: false });
    act(card, { action: "select-option", expectedRevision: 1, optionId: "B" });
    act(card, { action: "select-option", expectedRevision: 2, optionId: "C", lockAndContinue: true });
    expect(store.getFlowCard(card)).toMatchObject({ stage: "tell", outputs: { "ask.chosenOption": "Option C: Both\nBoth changes." } });
  });
});

describe("when Claude can't write it", () => {
  test("a reply that can't be read is asked for once more, and never shown", async () => {
    const card = cardOf(flowOf(pick), "ask");
    replies = ["Here are some ideas!", "```json\n" + JSON.stringify(OPTIONS) + "\n```"];
    await pass(0);
    expect(prompts[1]).toContain("it isn't one JSON object");
    expect(session(card)!.abPicker!.options).toHaveLength(3);
  });

  test("after three tries it says so and stays for a person", async () => {
    const card = cardOf(flowOf(ask), "ask");
    replies = [new Error("Claude isn't signed in on this computer."), new Error("Claude isn't signed in on this computer."), new Error("Claude isn't signed in on this computer.")];
    for (const minute of [0, 6, 30, 60]) await pass(minute);
    expect(session(card)).toBeNull();
    expect(store.getFlowCard(card)).toMatchObject({ stage: "ask", waiting: expect.stringContaining("Claude isn't signed in on this computer.") as string });
    expect(prompts).toHaveLength(3);
  });

  test("a card that moved while Claude was writing isn't pulled back", async () => {
    const card = cardOf(flowOf(ask), "ask");
    const late = { ...io(), draft: async () => { moveCardInFlow(store, store.getFlowCard(card)!, "tell", "alex", T0); return { ok: true as const, text: JSON.stringify(QUESTIONS), ms: 5 }; } } as StepIo;
    await runFlowSteps(store, repo, T0, late);
    expect(store.getFlowCard(card)).toMatchObject({ stage: "tell", outputs: {} });
  });
});

describe("presets", () => {
  test("each is a workflow that can be saved, and its result waits at an ordinary approval", () => {
    for (const preset of WORKFLOW_PRESETS) {
      const read = readFlowDefinition(preset.definition);
      expect(read.ok, preset.id).toBe(true);
      expect(stageReferenceProblems(preset.definition, null), preset.id).toEqual([]);
      const before = preset.definition.stages.filter(one => one.next === "done");
      expect(before.map(one => one.kind), preset.id).toEqual(["approval"]);
      expect(preset.steps.map(one => [one.id, one.title, one.kind])).toEqual(preset.definition.stages.filter(one => one.kind !== "done").map(one => [one.id, one.title, one.kind]));
    }
  });

  test("starting one adds one card and files nothing beside it; a changed workflow of that name is used and shown", () => {
    const preset = workflowPresetOf("bug-fix")!;
    expect(workflowPresetSummaries().find(one => one.id === "bug-fix")!.workflow).toBeNull();
    const first = startPresetWorkflow(store, { repo, preset, title: "Totals are wrong" }, "alex", T0);
    if (!first.ok) throw new Error(first.message);
    expect(store.listTasks()).toEqual([]);
    const second = startPresetWorkflow(store, { repo, preset, title: "Another" }, "sam", T0);
    expect(second).toMatchObject({ ok: true, flowId: first.flowId });
    const saved = { id: first.flowId, name: "Bug Fix", definition: flowFromSteps([{ id: "fix", title: "Just fix it", kind: "task", instructions: "Fix {{card.title}}" }], null) };
    expect(store.saveFlow(first.flowId, { name: saved.name, by: "alex", definitionJson: JSON.stringify(saved.definition), sawRevision: 1 }, T0)).toBe(true);
    expect(startPresetWorkflow(store, { repo, preset, title: "Unverified" }, "sam", T0)).toMatchObject({ ok: false });
    expect(store.flowCards(first.flowId, false)).toHaveLength(2);
    expect(workflowPresetSummaries([saved]).find(one => one.id === "bug-fix")).toMatchObject({ workflow: String(first.flowId), about: "Runs your saved workflow of this name. It has no approval step.", steps: [{ id: "fix", title: "Just fix it", kind: "task" }] });
  });

  test("a project's own skill is offered only when its file says what the step shows", () => {
    expect(listAvailableSkills(store, repo).map(one => one.name)).toEqual(["grill-me", "mock-abc"]);
  });
});
