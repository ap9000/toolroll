/** The card under the Lead's words: which agent it told, asked or stopped, what that agent got, and where it stands. */
import { withActor } from "./actor.js";
import { afterEach, beforeEach, expect, test } from "vitest";
import { runLeadFollowPass } from "./lead-follow.js";
import { stepScript, crewRun, crewSweep, leadScript as script, type Call } from "../test/crew.js";
import { subscriptionCredentialKey } from "./converse.js";
import { projectLeadCard } from "./engine-chat.js";
import { confirmLeadProposal } from "./lead-doors.js";
import { handAgain, newTaskSent } from "./lead-sent.js";
import { runLeadTurn } from "./lead.js";
import { verifyApproverStanding, type VerifiedApprover } from "./principal.js";
import { addApprover } from "./scope.js";
import { openStore, type ChatConfig, type Store } from "./store.js";
import { Crew } from "./crew/board.js";
import { crewLines } from "./crew/change.js";
import { conversation } from "./crew/conversation.js";
import { pending } from "./crew/delivery.js";
import { phoneCrew } from "./crew/phone.js";
import { CrewPostInputSchema } from "./contracts/crew.js";

const T0 = new Date("2026-12-29T10:00:00.000Z"), clock = () => T0, repo = "/repo/alpha";
const config: ChatConfig = { provider: "claude-subscription", model: "default", dailyTurns: 50, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0, updatedAt: T0.toISOString(), updatedBy: "alex" };
let store: Store, crew: Crew, who: VerifiedApprover, thread: number, session: number, board: number, runs: Record<string, number>, sent = 0;

const request = () => (++sent).toString(16).padStart(32, "0");
async function fromMac(message: string, calls: Call[], extra: Partial<Parameters<typeof runLeadTurn>[0]> = {}) {
  const result = await runLeadTurn({ store, who, session: store.getLeadSession(session)!, thread: store.getLeadThread(thread)!, config, key: null, message, clock, requestId: request(),
    channel: "console", person: true, subscriptionRunner: script(calls), ...extra });
  if (!result.ok) throw Error(JSON.stringify(result));
}
const look = (call: Call) => runLeadFollowPass({ store, repos: () => [repo], evidenceRoot: "/nowhere", clock, provider: () => ({ config, key: null }), subscriptionRunner: stepScript([call]) });
const why = "The same check failed twice.";
const redirect: Call = ["propose_steer", { task: "ios", note: "Use the shared parser.", why }];
const stop = (task = "ios"): Call => ["propose_task_action", { task, operation: "stop", run: runs[task] }];
const cards = () => { const all = store.listLeadProposals(thread); crewLines(store, all, [repo]); return all.map(one => projectLeadCard(one, false, null)); };

beforeEach(() => {
  store = openStore(":memory:"); crew = new Crew(store);
  const added = addApprover(store, "alex", T0);
  if (!added.ok) throw Error("fixture");
  runs = { ios: crewRun(store, repo, "ios", "codex", added.token, T0), mac: crewRun(store, repo, "mac", "claude", added.token, T0), solo: crewRun(store, repo, "solo", "codex", added.token, T0) };
  const made = crewSweep(store, repo, ["ios", "mac"], T0);
  thread = made.thread;
  board = crew.register({ ...made, tasks: ["ios", "mac"], repo, owner: "alex" }, T0);
  crew.configure(board, true, T0);
  const standing = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repo], "personal");
  if (!standing.ok) throw Error(standing.reason);
  who = standing.who;
  session = store.mintLeadSession({ approver: "alex", approverGeneration: who.generation, credentialKey: subscriptionCredentialKey("claude-subscription"), ceilingMicrousd: 10_000_000, ceilingDigest: who.ceilingDigest, termsDigest: "t".repeat(64) }, T0);
});
afterEach(() => store.close());

const sentCards = () => cards().map(card => card.sent && [card.sent.act, card.sent.name, card.sent.text, card.sent.status]);

test("a direction shows as the agent it went to, its words, and only what a record proves", async () => {
  await fromMac("Tell ios to use the shared parser", [redirect]);
  await look(["tell_agent", {}]);
  const note = store.listSteerNotes(store.lookupRef("ios")!.id)[0]!.id, run = runs["ios"]!;
  expect(cards()[0]!.sent).toEqual({ act: "told", name: "Codex", provider: "codex", task: "ios", text: "Use the shared parser.", status: "Sending", by: "Lead", why: "You asked for this." });
  store.markSteerMailed(note, run, T0);
  expect(sentCards()).toEqual([["told", "Codex", "Use the shared parser.", "Sent"]]);
  store.recordLiveSend(note, run, T0);
  store.markLiveMissed(note, run, T0);
  expect(cards()[0]!.sent).toMatchObject({ status: "Not read", alert: true, again: true });
  // Send again only points at the note's file: the words went out once and never go twice.
  expect(handAgain(store, note)).toBe(true);
  expect(store.steerNote(note)).toMatchObject({ liveSends: 1, liveMissedAt: null });
  expect(sentCards()).toEqual([["told", "Codex", "Use the shared parser.", "Sent"]]);
  store.ackSteerNote(note, run, T0);
  expect(cards()[0]!.sent).toMatchObject({ status: "Read", readAt: T0.toISOString() });
  expect(handAgain(store, note)).toBe(false);
});

test("Send again needs the person's own card, their access to the project, and runs once per request", async () => {
  await fromMac("Tell ios to use the shared parser", [redirect]);
  await look(["tell_agent", {}]);
  const note = store.listSteerNotes(store.lookupRef("ios")!.id)[0]!.id, card = cards()[0]!.id, saved = new Map<string, Record<string, unknown>>();
  let seen = true;
  const again = (key: string, id = card) => phoneCrew(store, "crew.note.again", { card: id, idempotencyKey: key }, clock, { who: () => who, visible: () => seen, runVisible: () => true, authorize: () => undefined, control: () => ({}),
    write: (one, _hash, act) => { const value = saved.get(one) ?? act(() => undefined) as Record<string, unknown>; saved.set(one, value); return value; } });
  const [first, second] = ["00000000-0000-4000-8000-0000000000a1", "00000000-0000-4000-8000-0000000000a2"] as const;
  expect(() => again(first)).toThrow("read meanwhile");
  store.markSteerMailed(note, runs["ios"]!, T0);
  store.recordLiveSend(note, runs["ios"]!, T0);
  store.markLiveMissed(note, runs["ios"]!, T0);
  seen = false;
  expect(() => again(first)).toThrow("unavailable");
  seen = true;
  expect(() => again(first, card + 1)).toThrow("unavailable");
  expect([again(first), again(first)]).toEqual([{ sent: true }, { sent: true }]);
  expect(() => again(second)).toThrow("read meanwhile");
});

test("a question to one agent is a card, and its answer stays a message; to two it stays a message", async () => {
  const ask = (body: string): Call => ["crew_chat", { board, message: { kind: "question", body } }];
  await fromMac("How long until the tests are done?", [ask("@ios How long until the tests are done?")]);
  expect(sentCards()).toEqual([["asked", "Codex", "@ios How long until the tests are done?", "Not read yet"]]);
  const shown = () => conversation(store, "lead:" + thread, "alex", {}, T0, () => true, () => true)!.groups.flatMap(group => group.posts).map(one => one.body);
  expect(shown()).toEqual([]);
  const batch = pending(store, "ios", runs["ios"]!, T0)!;
  batch.offer("mail");
  batch.settle(T0);
  expect(cards()[0]!.sent).toMatchObject({ status: "Read", readAt: T0.toISOString() });
  const asked = Number(store.handle.prepare("SELECT max(id) AS id FROM crew_post").get()!["id"]);
  expect(crew.post(board, { kind: "lane", lane: "ios" }, CrewPostInputSchema.parse({ kind: "finding", body: "About 20 minutes.", replyTo: asked }), "answer", T0)).toMatchObject({ ok: true });
  expect(sentCards()![0]![3]).toBe("Answered");
  expect(shown()).toEqual(["About 20 minutes."]);
  await fromMac("Who has the header?", [ask("@ios @mac Who has the header?")]);
  expect([sentCards().length, shown().at(-1)]).toEqual([1, "@ios @mac Who has the header?"]);
});

test("a stop, a confirmed direction and a new task name their agent; outside the reader's projects nothing is looked up", async () => {
  await fromMac("Stop the ios task", [stop()], { instantLocal: { authority: "full" } });
  await look(["stop", {}]);
  expect(sentCards()).toEqual([["stopped", "Codex", "", "Stopping"]]);
  store.handle.prepare("UPDATE run_stop SET settled_at=?1,settlement='interrupted' WHERE run=?2").run(T0.toISOString(), runs["ios"]!);
  expect(sentCards()[0]![3]).toBe("Stopped");
  const all = store.listLeadProposals(thread);
  crewLines(store, all, []);
  expect(all.map(one => one.sent)).toEqual([undefined]);
  await fromMac("Tell solo to use the shared parser", [["propose_steer", { task: "solo", note: "Use the shared parser.", why }]], { person: false });
  expect(confirmLeadProposal(store, who, cards()[1]!.id, T0, { authority: "full", via: "web" })).toMatchObject({ ok: true });
  expect(cards()[1]!.sent).toMatchObject({ act: "told", name: "Codex", by: "Lead, confirmed by you" });
  await fromMac("Guide the other agent", [redirect], { person: false });
  const card = cards()[2]!.id;
  expect(withActor({ account: who.name, lead: true }, () => confirmLeadProposal(store, who, card, T0, { authority: "full", via: "web" }))).toMatchObject({ ok: true });
  expect(cards()[2]!.sent).toMatchObject({ by: "Lead" });
  const filed = { kind: "task" as const, state: "confirmed" as const, payload: { builderAgent: { provider: "codex", model: "default" } }, outcome: { taskId: "t-9", via: "web" }, taskHeadline: "Waiting", taskNeedTitle: "Speed up the list" };
  expect(newTaskSent(filed)).toMatchObject({ act: "new", name: "Codex", text: "Speed up the list", status: "Waiting" });
  expect([newTaskSent({ ...filed, payload: {} }), newTaskSent({ ...filed, taskNeed: { sentence: "Approve the plan.", action: "Review" } })]).toEqual([undefined, undefined]);
});
