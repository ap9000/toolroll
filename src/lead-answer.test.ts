/** The card of a question the Lead answered: in its chat and on the task, and what happens when the person changes the answer. */
import { afterEach, beforeEach, expect, test } from "vitest";
import { leadBench, repo, T0, type LeadBench } from "../test/lead-bench.js";
import { crewLines } from "./crew/change.js";
import { phoneCrew } from "./crew/phone.js";
import { stepCardsOf } from "./engine-reads.js";
import { openStep } from "./lead-step.js";
import { projectLeadCard } from "./engine-chat.js";

let b: LeadBench;
beforeEach(() => { b = leadBench(); saved.clear(); });
afterEach(() => b.store.close());

/** The agent asks, and the Lead answers from the plan the person approved. */
async function answered(task = "ios"): Promise<number> {
  b.store.recordAction({ at: T0.toISOString(), actor: "alex", repo: null, taskId: null, runId: null, action: "lead follow configured", source: "work",
    outcome: JSON.stringify({ version: 1, enabled: true, repos: [repo], session: b.session, thread: b.thread, generation: b.who.generation }) });
  const question = b.ask(task, "What is this for?", "the-goal");
  openStep(b.store, b.who, { session: b.session, thread: b.thread, task }, { from: "question", question }, T0);
  await b.look([["answer_question", { question, source: 1 }]]);
  return b.cards().at(-1)!.id;
}
const chat = () => b.cards().at(-1)!.sent;
const steps = (viewer: string | null = "alex", task = "ios", phone = false) => stepCardsOf({ ...(phone && { phone: { findings: [], status: () => {} } }), store: b.store, family: b.store.taskFamilyOf(task, [repo], false)!, now: T0, access: { principal: "operator", repos: [repo] }, evidenceRoot: "/nowhere", viewer });
const page = (viewer: string | null = "alex") => steps(viewer).leadAnswers;
const saved = new Map<string, Record<string, unknown>>();
let live = 0;
const change = (card: number, answer: string, key = b.request(), over: { seen?: boolean; name?: string } = {}) => {
  live = 0;
  const who = { ...b.who, name: over.name ?? b.who.name };
  return phoneCrew(b.store, "crew.answer.change", { card, answer, idempotencyKey: `00000000-0000-4000-8000-${key.slice(-12)}` }, b.clock, {
    who: () => who, visible: () => over.seen !== false, runVisible: () => true, control: () => ({}), authorize: (_repo, _defer, asks) => { if (asks()) live++; },
    write: (one, _hash, act) => { const value = saved.get(one) ?? act(() => undefined) as Record<string, unknown>; saved.set(one, value); return value; } });
};
const finish = (task = "ios") => {
  b.store.handle.prepare("UPDATE run SET outcome='built', finished_at=? WHERE id=?").run(T0.toISOString(), b.runs[task]!);
  b.store.handle.prepare("DELETE FROM claim WHERE lease_id=?").run("lease-" + task);
  b.store.setTaskState(task, "done", T0);
};

test("the chat and the task show the same card: the question, the answer, its source, and no alert anywhere", async () => {
  const before = steps();
  const card = await answered();
  expect(chat()).toEqual({ act: "told", name: "Codex", provider: "codex", task: "ios", text: "Do the work", status: "Sending", by: "Lead",
    answer: { asked: "What is this for?", from: "The approved plan", change: true } });
  expect(page()).toEqual([{ card, sent: chat() }]);
  // It adds nothing to what the task asks for or says about itself.
  const { leadAnswers, ...rest } = steps();
  expect([before.leadAnswers, rest]).toEqual([undefined, before]);
  // An answer nobody picked up is said, but it is no call to the person.
  const note = b.store.listSteerNotes(b.store.lookupRef("ios")!.id)[0]!.id;
  b.store.markSteerMailed(note, b.runs["ios"]!, T0); b.store.recordLiveSend(note, b.runs["ios"]!, T0); b.store.markLiveMissed(note, b.runs["ios"]!, T0);
  expect(chat()).toMatchObject({ status: "Not read" });
  expect([chat()!.alert, chat()!.again]).toEqual([undefined, undefined]);
});

test("the person's answer reaches the agent as theirs, once, and the Lead's stays as the one it replaced", async () => {
  const card = await answered();
  expect(change(card, "Only the list.", "f".repeat(32))).toEqual({ sent: true });
  expect(change(card, "Only the list.", "f".repeat(32))).toEqual({ sent: true });
  expect(b.notes().slice(1)).toEqual([["alex", 'Correction to the answer you got to your question "the-goal". The person decided: Only the list.']]);
  expect(chat()).toMatchObject({ text: "Only the list.", status: "Sending", answer: { asked: "What is this for?", was: "Do the work" } });
  expect([chat()!.answer!.change, chat()!.answer!.sendBack]).toEqual([undefined, undefined]);
  expect(page()).toEqual([{ card, sent: chat() }]);
  expect(() => change(card, "Another one.")).toThrow("changed already");
});

test.each(["Only the list.", "Keep the list. " + "Keep the old ordering. ".repeat(25).trim()])("after the agent has finished, the answer is saved and offered to go back with the result (%#)", async words => {
  const card = await answered();
  finish();
  expect(chat()!.answer!.change).toBe(true);
  const note = `New answer to your question "the-goal": ${words}`;
  expect(change(card, words)).toEqual({ sent: false, finished: true, sendBack: note });
  expect(b.notes()).toHaveLength(1);
  expect(chat()).toMatchObject({ text: words, status: "Not sent", answer: { was: "Do the work", sendBack: note } });
  // Once the result was accepted there is nothing to send back, and nothing more to change.
  b.store.noteTaskAct(b.store.lookupRef("ios")!.id, "completed", T0, undefined, { account: "alex", lead: false });
  expect(chat()!.answer!.sendBack).toBeUndefined();
});

test("an accepted result takes no new answer", async () => {
  const card = await answered();
  finish();
  b.store.noteTaskAct(b.store.lookupRef("ios")!.id, "completed", T0, undefined, { account: "alex", lead: false });
  expect(chat()!.answer!.change).toBeUndefined();
  expect(() => change(card, "Only the list.")).toThrow("reaches nobody");
});

test("only the person whose Lead it was may change it, with access to the project, and never with a key in it", async () => {
  const card = await answered();
  expect(page("sam")![0]!.sent.answer!.change).toBeUndefined();
  expect(steps("alex", "ios", true).leadAnswers).toEqual(page());
  expect(steps("sam", "ios", true).leadAnswers).toBeUndefined();
  expect(() => change(card, "Mine.", undefined, { name: "sam" })).toThrow("unavailable");
  expect(() => change(card, "Mine.", undefined, { seen: false })).toThrow("unavailable");
  expect(() => change(card + 1, "Mine.")).toThrow("unavailable");
  expect(() => change(card, "  ")).toThrow("Write an answer");
  expect(() => change(card, ["Use ", "sk-ant-", "api03-", "A1b2C3d4".repeat(12)].join(""))).toThrow("holds a key");
  const all = b.store.listLeadProposals(b.thread);
  // History shows the card and offers nothing.
  crewLines(b.store, all, [repo], true);
  expect(projectLeadCard(all.at(-1)!, false, null).sent!.answer).toEqual({ asked: "What is this for?", from: "The approved plan" });
  expect(b.notes()).toHaveLength(1);
});

test("a changed answer asks for a passkey only where a direction to that agent does", async () => {
  const card = await answered();
  b.store.setApprovalRules(repo, { notRequester: false, protectProject: true, protectedPaths: [] }, "alex", T0);
  change(card, "Only the list.");
  expect(live).toBe(1);
});
