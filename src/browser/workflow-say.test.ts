/** Saying a step on the web: what the Mac and iPhone do with the same answers (WorkflowSayTests.swift, test/fixtures/workflow-say.json). */
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import type { SaidReply } from "../workflow-try.js";
import { blockEditor, type Words } from "./views/workflow-block-edits.js";
import type { Draft } from "./views/workflow-steps.js";
import { saySpot } from "./views/workflow-say.js";
import { Saying, SayRefused, silent } from "./views/workflow-saying.js";

const replies = JSON.parse(readFileSync("test/fixtures/workflow-say.json", "utf8")) as Record<string, SaidReply>;
const words = JSON.parse(readFileSync("test/fixtures/workflow-edit.json", "utf8")) as Words;
const at = { after: "get", link: "next", label: "" };

/** The engine's side, answered by the test one at a time. */
function said(stale = true) {
  const asked: Record<string, unknown>[] = [], waits: { done: (reply: SaidReply) => void; fail: (why: unknown) => void }[] = [];
  const saying = new Saying({ pause: async () => {}, stale: async () => stale,
    post: one => { asked.push(one); return new Promise((done, fail) => { waits.push({ done, fail }); }); } });
  const turned = () => new Promise<void>(done => { setImmediate(done); });
  return { saying, asked,
    say: (text: string, spot = at) => { saying.write(text); return saying.send(spot, () => "the workflow"); },
    answer: async (reply: string | SaidReply) => { waits.shift()!.done(typeof reply === "string" ? replies[reply]! : reply); await turned(); },
    fail: async (why: unknown) => { waits.shift()!.fail(why); await turned(); } };
}

test("a change goes on from the last answer, and a question is answered where it was asked", async () => {
  const { saying, asked, say, answer } = said();
  expect([saying.holds, saying.canSend]).toEqual([false, false]);
  void say("  Tell the team in Slack ");
  expect([saying.state.phase.is, saying.state.words, saying.state.said]).toEqual(["thinking", "", "Tell the team in Slack"]);
  await answer("question");
  expect(saying.state.phase).toEqual({ is: "asks", asked: "Which channel should it go to?", options: ["#support", "#orders"] });
  void say("#support", { ...at, after: "tell" });
  expect(asked).toEqual([{ workflow: "the workflow", said: "Tell the team in Slack", after: "get", link: "next" },
    { workflow: "the workflow", said: "#support", after: "get", link: "next", earlier: "question" }]);
  await answer("address");
  expect(saying.state.phase.is).toBe("made");
  void say("Shorter");
  saying.stop();
  expect([saying.state.phase.is, saying.state.words]).toEqual(["made", "Shorter"]);
});

test("the words stay when it can't be done, is refused or never arrives", async () => {
  const { saying, asked, say, answer, fail } = said();
  void say("Email each customer");
  await answer("cant");
  expect(saying.state).toMatchObject({ words: "Email each customer", phase: { is: "cant", offers: ["report", "task"] } });
  saying.dismiss();
  expect(saying.state).toMatchObject({ words: "Email each customer", phase: { is: "writing" }, spot: null });
  for (const [why, problem] of [[new SayRefused("said", "This looks like a key. Take it out first."), "This looks like a key. Take it out first."],
    [new SayRefused("revision", "Reload."), "Someone else changed this workflow. Their changes are here now. Send it again."],
    [new TypeError("offline"), "Couldn’t reach Toolroll. Your words are still here."]] as const) {
    void say("Use it");
    await fail(why);
    expect(saying.state).toMatchObject({ words: "Use it", problem, phase: { is: "writing" } });
  }
  // An answer too old to go on from starts over.
  void say("Tell the team");
  await answer("message");
  void say("Shorter");
  await fail(new SayRefused("earlier", "That was a while ago. Say it again."));
  expect(saying.state).toMatchObject({ words: "Shorter", phase: { is: "writing" }, problem: "That was a while ago. Say it again." });
  void say("Shorter");
  expect(asked.at(-1)).not.toHaveProperty("earlier");
  saying.write("a".repeat(1_001));
  expect([saying.left, saying.canSend]).toEqual([-1, false]);
});

test("a late answer never lands and its turn is ended, and a few lost reads are tried again", async () => {
  const { saying, asked, say, answer, fail } = said();
  void say("Tell the team");
  saying.reset();
  await answer({ id: "turn-1", state: "working" });
  expect(asked.at(-1)).toEqual({ id: "turn-1", stop: true });
  await answer("cant");
  expect([saying.state.phase.is, saying.holds]).toEqual(["writing", false]);
  void say("Tell the team");
  await answer({ id: "turn-2", state: "working" });
  for (let n = 0; n < 20; n++) await fail(new TypeError("offline"));
  await answer("message");
  expect(saying.state.phase.is).toBe("made");
});

test("said steps go in one after the other, a choice leads on, and what would break the workflow is refused", () => {
  const draft: Draft = { name: words.name, owner: words.owner, start: words.start, stages: words.stages as Draft["stages"] };
  const editor = blockEditor(words, draft), stages = (name: string) => { const reply = replies[name]!; if (reply.state !== "blocks") throw Error(name); return reply.blocks.map(one => one.stage); };
  const spot = (after: string | null) => editor.outline.spots.find(one => one.after === after)!, last = editor.outline.spots.at(-1)!;
  const both = editor.placing(stages("message"), spot(draft.start));
  if (!("draft" in both)) throw Error(both.refused);
  const find = (id: string) => both.draft.stages.find(one => one.id === id)!, was = draft.stages.find(one => one.id === draft.start)!;
  expect([find(draft.start).next, find("step-1").next, find("step-2").next, find("step-2").message]).toEqual(["step-1", "step-2", was.next, "{{stage.step-1}}"]);
  expect(draft.stages.some(one => one.id === "step-1")).toBe(false);
  const choice = editor.placing(stages("choice"), spot(draft.start));
  expect("draft" in choice && choice.draft.stages.find(one => one.id === "step-1")!.options!.map(one => one.to)).toEqual([was.next, was.next]);
  expect(editor.placing(stages("message"), { after: "gone", link: "next", label: "" })).toEqual({ refused: "Its place in the workflow is gone. Say it again." });
  const blank = editor.placing([{ ...stages("message")[1]!, message: "{{stage.later}}" }], last);
  expect("refused" in blank && blank.refused).toContain("missing");
});

test("a place whose step is gone is never the start", () => {
  const editor = blockEditor(words, { name: words.name, owner: words.owner, start: words.start, stages: words.stages as unknown as Draft["stages"] });
  const [first, last] = [editor.outline.spots.find(spot => spot.after !== null)!, editor.outline.spots.at(-1)!], gone = { ...first, after: "deleted" };
  const kind = editor.kinds.find(one => one.kind === "notify")!;
  expect(editor.add(kind, "one", first)).not.toBeNull();
  expect(editor.add(kind, "one", gone)).toBeNull();
  // The answer waits where its step was asked for, else after the chosen block, else at the end.
  expect(saySpot(editor, { ...silent, spot: first }, null)).toEqual(first);
  expect(saySpot(editor, { ...silent, spot: gone }, first.after)).toEqual(first);
  expect(saySpot(editor, { ...silent, spot: gone }, null)).toEqual(last);
});
