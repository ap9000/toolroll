/** One message for the Lead and a job's agents: one row, one retry, one way back. */
import { afterEach, beforeEach, expect, test } from "vitest";
import { anchorRelease, crewPhone, crewRun, crewSweep, leadScript, wideReads } from "../../test/crew.js";
import { takeBackLeadMessage } from "../chat-take-back.js";
import { cancelPhoneWork } from "../companion/chat-origin.js";
import { createCompanionChat } from "../companion/chat.js";
import { CrewPostInputSchema } from "../contracts/crew.js";
import { subscriptionCredentialKey } from "../converse.js";
import { PersonalQueue, type LeadQueueContext } from "../lead-queue.js";
import { createPersonalQueueRuntime } from "../lead-queue-runtime.js";
import { projectReplyPages } from "../lead-pages.js";
import { verifyApproverStanding, type VerifiedApprover } from "../principal.js";
import { addApprover } from "../scope.js";
import { openStore, type ChatConfig, type Store } from "../store.js";
import { Crew } from "./board.js";
import { conversation } from "./conversation.js";
import { takeFromCrew, wentToCrew } from "./copy.js";
import { pending } from "./delivery.js";
import { CREW_HAS_IT, EVERYONE_RULE, sharedWith } from "./everyone.js";
import { publicChatText } from "../chat-display.js";
import { phoneCrew } from "./phone.js";
import { crewTools } from "./tools.js";

const T0 = new Date("2026-12-29T10:00:00.000Z"), clock = () => T0, repo = "/repo/alpha", me = { kind: "person", name: "alex" } as const;
const config: ChatConfig = { provider: "claude-subscription", model: "default", dailyTurns: 50, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0, updatedAt: T0.toISOString(), updatedBy: "alex" };
let store: Store, crew: Crew, who: VerifiedApprover, queue: PersonalQueue, thread: number, session: number, board: number, runs: Record<string, number>, mine: string[], sent = 0;
const request = () => (++sent).toString(16).padStart(32, "0");
const send = (text: string, context: LeadQueueContext | null = { crew: board }, requestId = request()) => {
  const result = queue.sendOrQueue({ approver: "alex", approverGeneration: who.generation, session, ceilingDigest: who.ceilingDigest, thread, text, requestId, context, enqueue: true, mayUse: repo => mine.includes(repo) }, T0);
  if (result.kind !== "queued") throw Error(result.kind);
  return result.row.message;
};
const copies = () => store.handle.prepare("SELECT body FROM crew_post WHERE author=? ORDER BY id").all(JSON.stringify(me)).map(row => row["body"]);
const given = (task: string) => pending(store, task, runs[task]!, T0);
const hand = (task: string) => { const batch = given(task)!; expect(batch.offer("mail")).toBe(true); batch.settle(T0); };
const page = (phone = false) => conversation(store, "lead:" + thread, "alex", {}, T0, () => true, () => true, phone)!;
const run = async (seen: string[] = [], ok = true) => {
  const steps = leadScript([]);
  const runtime = createPersonalQueueRuntime({ store, evidenceRoot: "/nowhere", clock, provider: () => ({ config, key: null }), admittedReposFor: () => [repo], contextStands: () => true, names: { project: name => name, modes: {} },
    subscriptionRunner: input => { seen.push(JSON.stringify(input)); return ok ? steps(input) : Promise.resolve({ ok: false, reason: "provider-error" } as never); } });
  try { await runtime.drain(); } finally { await runtime.close(); }
};

beforeEach(() => {
  mine = [repo];
  store = openStore(":memory:"); crew = new Crew(store); queue = new PersonalQueue(store);
  const added = addApprover(store, "alex", T0);
  if (!added.ok) throw Error("fixture");
  runs = { ios: crewRun(store, repo, "ios", "codex", added.token, T0), mac: crewRun(store, repo, "mac", "claude", added.token, T0) };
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

test("the phone and the chat show the same public titles", () => {
  const title = "123456:" + "a".repeat(26), shown = publicChatText(title, 200);
  store.handle.prepare("UPDATE crew_board SET title=? WHERE id=?").run(title, board);
  store.handle.prepare("UPDATE task SET title=? WHERE id='ios'").run(title);
  store.createSweep({ thread, owner: "alex", repo, title, brief: "Results", proposal: null, maxParallel: 2 }, T0);
  const message = send("How is it going?");
  crew.post(board, { kind: "lane", lane: "ios" }, { kind: "finding", body: "Ready.", files: [], replyTo: null, toLane: null }, "ios:1", T0);
  const chat = page(), phone = phoneCrew(store, "crew.board.list", { thread }, clock, {
    who: () => who, visible: () => true, runVisible: () => true, write: () => ({}), authorize: () => {}, control: () => ({}) });
  expect.soft(phone).toMatchObject({ jobs: [{ title: shown }], available: [{ title: shown }] });
  expect.soft(sharedWith(store, "alex", [repo], thread, [message]).get(message)?.job).toBe(shown);
  expect.soft(chat.running.find(one => one.task === "ios")?.title).toBe(shown);
  expect([chat.groups[0]?.job, chat.meters[0]?.job]).toEqual([shown, shown]);
});

test("the Lead and each agent get it once, and the chat shows one row", async () => {
  const message = send("Dark mode comes first."), seen: string[] = [];
  for (const task of ["ios", "mac"]) {
    expect(given(task)!.text).toContain("Dark mode comes first.");
    expect(given(task)!.text).toContain(EVERYONE_RULE);
  }
  expect(page().groups).toEqual([]);
  expect(sharedWith(store, "alex", [repo], thread, [message])).toEqual(new Map([[message, { board, job: "Search" }]]));
  await run(seen);
  expect(seen[0]).toContain(`crew chat ${board}`);
  expect(store.listLeadMessages(thread, 10).map(one => [one.role, one.text])).toEqual([["operator", "Dark mode comes first."], ["assistant", "Done."]]);
  expect(copies()).toEqual(["Dark mode comes first."]);
  // An ordinary message stays with the Lead.
  send("Only for the Lead.", null);
  expect(copies()).toEqual(["Dark mode comes first."]);
});

test("one request reaches the crew once and another can repeat delivered words", async () => {
  const id = request();
  expect(send("Use the new icons.", { crew: board }, id)).toBe(send("Use the new icons.", { crew: board }, id));
  expect(copies()).toHaveLength(1);
  hand("ios");
  await run([], false);
  const again = send("Use the new icons.");
  expect(copies()).toHaveLength(2);
  expect(given("ios")).not.toBeNull();
  expect([...sharedWith(store, "alex", [repo], thread, [again]).keys()]).toEqual([again]);
});

test.each(["newer", "older", "same"])("an unread crew message and a %s request", async kind => {
  send("Use rows.");
  await run([], false);
  if (kind === "newer") send("Use columns.");
  if (kind === "older") store.handle.prepare("UPDATE crew_post SET created_at=?").run(new Date(T0.getTime() - 120_000).toISOString());
  send("Use rows.");
  expect(copies().filter(one => one === "Use rows.")).toHaveLength(kind === "same" ? 1 : 2);
});

test("it is taken back whole, and only before the Lead starts and before an agent has it", async () => {
  const take = (messageId: number) => takeBackLeadMessage(store, { approver: "alex", threadId: thread, messageId, now: T0 });
  expect(take(send("Never mind this."))).toMatchObject({ ok: true, restoredText: "Never mind this." });
  expect([copies(), given("ios")]).toEqual([[], null]);
  expect(queue.remove("alex", send("Nor this."), T0)).toBe("removed");
  expect(copies()).toEqual([]);
  // Offered is already in the agent's hands, even before it answers.
  const read = send("This one is out.");
  expect(given("mac")!.offer("mail")).toBe(true);
  expect(take(read)).toEqual({ ok: false, status: 409, reason: CREW_HAS_IT });
  expect(queue.remove("alex", read, T0)).toBe("started");
  expect([copies(), store.listLeadMessages(thread, 10).at(-1)!.text]).toEqual([["This one is out."], "This one is out."]);
  await run();
  const started = send("The Lead has this.");
  await run();
  expect(take(started)).toEqual({ ok: false, status: 409, reason: CREW_HAS_IT });
  expect(copies()).toHaveLength(2);
});

test("an agent about to be handed a message that was just taken back doesn't get it", () => {
  const message = send("Never mind this."), mail = given("ios")!, brief = given("mac")!;
  expect(takeBackLeadMessage(store, { approver: "alex", threadId: thread, messageId: message, now: T0 })).toMatchObject({ ok: true });
  expect([mail.offer("mail"), brief.out()]).toEqual([false, false]);
  // Nothing is left over from the try: the next message arrives as usual.
  send("Use this instead.");
  expect(given("ios")!.text).toContain("Use this instead.");
  expect(given("ios")!.offer("mail")).toBe(true);
});

test("it reaches everyone, also when it speaks to one of them", () => {
  send("@ios finish the header first. Everyone else waits for the types.");
  for (const task of ["ios", "mac"]) expect(given(task)?.text, task).toContain("Everyone else waits");
});

test("a long crew chat isn't read through to find one message", () => {
  const message = send("Which heights did you settle on?");
  expect(wideReads(store, /crew_post/, () => {
    expect(sharedWith(store, "alex", [repo], thread, [message]).size).toBe(1);
    expect(wentToCrew(store, message)).toBe(true);
    expect(takeFromCrew(store, message)).toBe(true);
  })).toEqual([]);
});

const fetchPosts = (cursor = 0) => crewTools(store, runs["mac"]!, "mac", clock)!.request({ cursor }, () => true, "board.read");

test("an agent or the Lead that fetched it itself has it, so it stays and says so", async () => {
  const fetched = send("Read it yourself.");
  expect(await fetchPosts()).toContain("Read it yourself.");
  expect(takeBackLeadMessage(store, { approver: "alex", threadId: thread, messageId: fetched, now: T0 })).toEqual({ ok: false, status: 409, reason: CREW_HAS_IT });
  expect(queue.remove("alex", fetched, T0)).toBe("started");
  // The agent leaving the crew later doesn't change what it read.
  crew.leave(board, ["mac"]);
  expect(queue.remove("alex", fetched, T0)).toBe("started");
  const byLead = send("The Lead saw this one.");
  crew.read(board, { kind: "lead" }, 0, 10);
  expect(queue.remove("alex", byLead, T0)).toBe("started");
  // The person's own look at the crew chat hands it to nobody.
  const seen = send("Only I looked.");
  crew.read(board, me, 0, 10);
  expect(queue.remove("alex", seen, T0)).toBe("removed");
});

test("every way a waiting message is forgotten takes the crew's copy with it, or says the crew has it", async () => {
  const error = (message: number) => store.handle.prepare("SELECT error FROM lead_queue WHERE message=?").get(message)!["error"];
  const { id: workspaceId, recoveryGeneration } = store.workspaceIdentity();
  const fromPhone = (text: string) => {
    const n = request(), sent = queue.queueFromPhone({ approver: "alex", approverGeneration: who.generation, session, ceilingDigest: who.ceilingDigest, thread, text, requestId: n, context: { crew: board }, mayUse: () => true,
      origin: { deviceId: "phone", account: "alex", accountGeneration: who.generation, workspaceId, recoveryGeneration, idempotencyKey: `00000000-0000-4000-8000-${n.slice(-12)}`, requestHash: "h".repeat(64), session, thread, threadKey: "lead" } }, T0);
    if (sent.kind !== "queued") throw Error(sent.kind);
    return sent.row.message;
  };
  fromPhone("From the lost phone.");
  cancelPhoneWork(store, { deviceId: "phone" }, "This iPhone was removed.", T0);
  expect(copies()).toEqual([]);
  const read = fromPhone("An agent has this.");
  await fetchPosts();
  cancelPhoneWork(store, { deviceId: "phone" }, "This iPhone was removed.", T0);
  expect([copies(), error(read)]).toEqual([["An agent has this."], "Not sent to the Lead. The crew already has it."]);
  send("Before the end.");
  expect(store.endLeadSession(session, "alex", T0)).toBe(true);
  expect(copies()).toEqual(["An agent has this."]);
});

test("someone who may not use the crew's project here can't send to it, nor read its name", () => {
  const message = send("Dark mode comes first.");
  mine = [];
  expect(() => send("And this?")).toThrow("Send your message to the Lead.");
  expect([copies(), queue.backlog("alex").length]).toEqual([["Dark mode comes first."], 1]);
  const named = (repos: string[]) => { const all = store.listLeadMessages(thread, 10); projectReplyPages(store, "alex", repos, all); return all.map(one => one.crew?.job); };
  expect([named([repo]), named([]), named(["/repo/beta"])]).toEqual([["Search"], [undefined], [undefined]]);
  expect(conversation(store, "lead:" + thread, "alex", {}, T0, () => false, () => true)?.meters ?? []).toEqual([]);
  expect(sharedWith(store, "sam", [repo], thread, [message])).toEqual(new Map());
});

test("when the crew can't have it, the Lead doesn't get it either", () => {
  const nothing = () => expect([store.listLeadMessages(thread, 10), copies(), queue.backlog("alex")]).toEqual([[], [], []]);
  expect(() => send("Keys: \u202eabc")).toThrow("hidden characters");
  nothing();
  crew.configure(board, false, T0);
  expect(() => send("Hello all")).toThrow("Send your message to the Lead.");
  nothing();
  expect(() => send("Hello all", { crew: board + 1 })).toThrow("Send your message to the Lead.");
  nothing();
});

test("an agent's answer stands by itself, and the words come back when only the Lead's half was forgotten", () => {
  const message = send("Who owns the header?"), copy = Number(store.handle.prepare("SELECT id FROM crew_post").get()!["id"]);
  const answer = crew.post(board, { kind: "lane", lane: "ios" }, CrewPostInputSchema.parse({ kind: "finding", body: "I do.", replyTo: copy }), "a1", T0);
  expect(answer).toMatchObject({ ok: true, post: { threadRoot: null } });
  expect(page().groups.flatMap(group => group.posts).map(post => post.body)).toEqual(["I do."]);
  hand("ios");
  store.forgetQueuedLeadMessage(message);
  expect(page().groups.flatMap(group => group.posts).map(post => post.body)).toEqual(["Who owns the header?", "I do."]);
});

test("only the server says where everyone can be asked: never for a protected project or a release on an iPhone, nor once the chat is off", () => {
  expect(page(true).meters).toMatchObject([{ board, everyone: true }]);
  store.setApprovalRules(repo, { notRequester: false, protectProject: true, protectedPaths: [] }, "alex", T0);
  expect([page().meters[0]!.everyone, page(true).meters[0]!.everyone]).toEqual([true, undefined]);
  store.setApprovalRules(repo, { notRequester: false, protectProject: false, protectedPaths: [] }, "alex", T0);
  anchorRelease(store, repo, "ios", T0);
  expect([page().meters[0]!.everyone, page(true).meters[0]!.everyone]).toEqual([true, undefined]);
});

test("journey: the iPhone sends one message to everyone and reads it back as one row that names the job", () => {
  const phone = crewPhone(store, "alex", T0), { updatedAt: _at, updatedBy: _by, ...chosen } = config;
  store.setChatConfig({ ...chosen, priceInMicrousd: 0, priceOutMicrousd: 0 }, "alex", T0);
  const runtime = { store, clock, managedRepos: () => [repo], visible: (one: string | null) => one === repo, runVisible: () => true, familyOf: () => null };
  const chat = createCompanionChat({ runtime: { ...runtime, chatEnablement: () => ({ ok: true, billing: "subscription", config, key: null, keySource: null, price: null, credentialKey: subscriptionCredentialKey("claude-subscription") }) } as never,
    queue: { queue, kick: () => undefined }, liveTurns: new Map(), nowMs: () => T0.getTime(), watchPollMs: 60_000 });
  const params = (text: string, n: number) => ({ thread: { kind: "lead" }, text, crew: board, idempotencyKey: `00000000-0000-4000-8000-00000000000${n}` });
  chat.chatSend(phone, params("Dark mode comes first.", 1));
  expect(chat.chatSend(phone, params("Dark mode comes first.", 1))).toMatchObject({ replayed: true });
  const read = chat.chatRead(phone, { thread: { kind: "lead" } }) as { messages: { text: string; crew?: unknown }[]; crew: ReturnType<typeof page> };
  expect(read.messages).toMatchObject([{ text: "Dark mode comes first.", crew: { board, job: "Search" } }]);
  expect([read.crew.groups, read.crew.meters[0]!.everyone, copies().length]).toEqual([[], true, 1]);
  store.setApprovalRules(repo, { notRequester: false, protectProject: true, protectedPaths: [] }, "alex", T0);
  expect(() => chat.chatSend(phone, params("And this?", 2))).toThrow("Send your message to the Lead.");
  expect([copies().length, queue.backlog("alex").length]).toEqual([1, 1]);
});
