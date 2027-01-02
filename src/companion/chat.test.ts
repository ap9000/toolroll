import { createCompanionWork } from "./work.js";
import { createTeamRuntime } from "../team-runtime.js";
import { consultationFixture } from "../../test/consultation.js";
import { proposeConsultation, listConsultations } from "../lead-consultation.js";
import { connectJobChat } from "../task-setup.js";
import { Crew } from "../crew/board.js";
/**
 * Lead chat from a paired iPhone (ADR 0006, Slice 1): the send's validation order and limits (F6), its durable receipt
 * (F5), threads and viewers (F8), whole-record byte bounds (F7), and the queued turn's authority and provenance (F2, F3).
 */
import { unlockPhone } from "../../test/webauthn-test-support.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { astra, leadModels } from "../../test/lead-effort.js";
import { leadCatalog } from "../lead-effort.js";
import { addApprover, approve, machineActing, propose } from "../scope.js";
import { openStore, type ChatConfig, type Store } from "../store.js";
import { fileTaskProposal } from "../proposal.js";
import { PersonalQueue } from "../lead-queue.js";
import { canvasProjectId } from "../canvas-reads.js";
import { leadConfigFor, saveSubscriptionLead } from "../project-lead.js";
import { canvasIdKey } from "./canvas.js";
import { phoneProjects } from "./projects.js";
import { createPersonalQueueRuntime } from "../lead-queue-runtime.js";
import { verifyApproverStanding } from "../principal.js";
import { subscriptionCredentialKey } from "../converse.js";
import { retireRestoredAuthority } from "../restore-retirement.js";
import { chatSnapshot } from "../server/live.js";
import { createLeadWorkLog } from "../lead-work.js";
import { answeredWords, callWords } from "../lead-words.js";
import type { LeadProgress } from "../lead-progress.js";
import { createLiveReply } from "../live-reply.js";
import type { LiveTurn } from "../server/chat-projection.js";
import type { ChatEnablement } from "../server/chat-projection.js";
import { boundedRead, CARD_UNAVAILABLE, CHAT_NOT_APPROVER, CHAT_READ_BYTES, CHAT_WATCH_RECORD_BYTES, chatTurnRecord, createCompanionChat, CompanionChatError } from "./chat.js";
import { cancelPhoneWork, PHONE_ORIGIN_GONE, PHONE_RESTORED } from "./chat-origin.js";
import { activatePendingDevice, loadOrCreateCompanionHostKeys, revokePairedDeviceRecord, savePendingDevice } from "./store.js";
import type { PairedDevicePrincipal } from "./daemon.js";

const T0 = new Date("2026-11-28T12:00:00.000Z");
const REPO = "/repo/chat";
const CONFIG: ChatConfig = { effort: null, provider: "claude-subscription", model: "default", dailyTurns: 50, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0, updatedAt: T0.toISOString(), updatedBy: "alex" };
const KEY = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const LEAD = { kind: "lead" } as const;

let store: Store;
let alexToken = "";
let clockAt = T0.getTime();
const clock = () => new Date(clockAt);
const liveTurns = new Map<number, LiveTurn>();

function pairPhone(deviceId: string, account = "alex", database = store): PairedDevicePrincipal {
  const store = database;
  const identity = store.workspaceIdentity();
  savePendingDevice(store.handle, { deviceId, accountName: account, deviceName: "iPhone", phoneStaticPub: Buffer.alloc(32, 1), deviceRelayPub: Buffer.alloc(32, 2),
    devicePsk: Buffer.alloc(32, 3), recoveryGeneration: identity.recoveryGeneration, accountGeneration: store.accountOf(account)!.generation, createdAt: clock().toISOString() });
  expect(activatePendingDevice(store, deviceId, clock())).toBe("activated");
  return { kind: "paired-device", deviceId, accountName: account, workspaceId: identity.id, recoveryGeneration: identity.recoveryGeneration, requestFromThisComputer: false };
}

const unlockedPhone = (id = "dev-a") => unlockPhone(store, clock, pairPhone(id));

const enablement = (): ChatEnablement => ({ ok: true, billing: "subscription", config: CONFIG as ChatConfig & { provider: "claude-subscription" }, key: null, keySource: null, price: null, credentialKey: subscriptionCredentialKey("claude-subscription") });

function harness(options: { enabled?: () => ChatEnablement; kick?: () => void; repos?: string[] } = {}, database = store) {
  const store = database;
  const queue = new PersonalQueue(store);
  const chat = createCompanionChat({
    runtime: {
      store, clock, managedRepos: () => options.repos ?? [REPO], visible: repo => repo !== null && (options.repos ?? [REPO]).includes(repo), chatEnablement: options.enabled ?? enablement,
      familyOf: task => store.taskFamilyOf(task, [REPO], false),
    },
    queue: { queue, kick: options.kick ?? (() => undefined) }, liveTurns, nowMs: () => clockAt, watchPollMs: 60_000,
  });
  return { chat, queue };
}

const counts = () => ({
  sessions: Number(store.handle.prepare("SELECT count(*) AS n FROM lead_session").get()!["n"]),
  threads: Number(store.handle.prepare("SELECT count(*) AS n FROM lead_thread").get()!["n"]),
  messages: Number(store.handle.prepare("SELECT count(*) AS n FROM lead_message").get()!["n"]),
  queued: Number(store.handle.prepare("SELECT count(*) AS n FROM lead_queue").get()!["n"]),
  origins: Number(store.handle.prepare("SELECT count(*) AS n FROM companion_chat_origin").get()!["n"]),
});
const codeOf = (work: () => unknown): string => {
  try { work(); return "ok"; } catch (error) { return error instanceof CompanionChatError ? error.code : `threw: ${String(error)}`; }
};
const send = (chat: ReturnType<typeof harness>["chat"], phone: PairedDevicePrincipal, text: string, key: string, thread: unknown = LEAD) =>
  chat.chatSend(phone, { thread, text, idempotencyKey: key }) as { message: number; replayed: boolean; delivery: { state: string } };

beforeEach(() => {
  store = openStore(":memory:");
  clockAt = T0.getTime();
  liveTurns.clear();
  const alex = addApprover(store, "alex", T0);
  if (!alex.ok) throw new Error("approver");
  alexToken = alex.token;
  store.setChatConfig({ provider: "claude-subscription", model: "default", dailyTurns: 50, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 }, "alex", T0);
  loadOrCreateCompanionHostKeys(store.handle, T0);
  for (const id of ["t-1", "t-2"]) if (!fileTaskProposal(store, { id, title: `Task ${id}`, repo: REPO, filedVia: "cli" }, T0).ok) throw new Error("task");
});
afterEach(() => store.close());

test("a paired phone reviews and confirms only its own saved advice request, once", () => {
  const f = consultationFixture();
  try {
    const { ctx, input, security, repos } = f;
    clockAt = ctx.now.getTime();
    loadOrCreateCompanionHostKeys(ctx.store.handle, clock());
    const phone = pairPhone("dev-a", "alex", ctx.store);
    const other = pairPhone("dev-b", "lee", ctx.store);
    const { chat } = harness({ repos }, ctx.store);
    const row = proposeConsultation(ctx, input);
    const second = proposeConsultation(ctx, { ...input, requestId: "follow-up", brief: { ...input.brief, objective: "Check shipping" } });
    const extra = Array.from({ length: 6 }, (_, i) =>
      proposeConsultation(ctx, { ...input, requestId: `more-${i}`, brief: { ...input.brief, objective: `Extra ${i}` } }));
    const request = { advice: row.id, idempotencyKey: KEY(1) };
    const pending = { pendingAdvice: true };
    expect(chat.chatRead(other, pending)).toEqual({ result: [] });
    expect(() => chat.chatCardConfirm(other, request)).toThrow();
    const page1 = chat.chatRead(phone, pending) as { result: typeof row[]; after?: string };
    expect(page1.result).toHaveLength(6);
    expect(page1.after).toBe(page1.result.at(-1)!.id);
    const page2 = chat.chatRead(phone, { ...pending, after: page1.after }) as { result: typeof row[]; after?: string };
    expect(page2.result).toHaveLength(2);
    expect(page2.after).toBeUndefined();
    expect([...page1.result, ...page2.result].map(item => item.id).sort()).toEqual([row, second, ...extra].map(item => item.id).sort());
    expect(() => chat.chatRead(phone, { ...pending, after: "missing-cursor" })).toThrow();
    expect(() => chat.chatCardConfirm(phone, { ...request, destination: "other" })).toThrow();
    expect(chat.chatCardConfirm(phone, request)).toMatchObject({ ok: true });
    expect(chat.chatCardConfirm(phone, request)).toMatchObject({ ok: true });
    const afterConfirm1 = chat.chatRead(phone, pending) as { result: typeof row[]; after?: string };
    const afterConfirm2 = chat.chatRead(phone, { ...pending, after: afterConfirm1.after }) as { result: typeof row[]; after?: string };
    expect([...afterConfirm1.result, ...afterConfirm2.result].map(item => item.id).sort()).toEqual([second, ...extra].map(item => item.id).sort());
    expect(listConsultations({ ...ctx, thread: security.threadId })).toEqual([{ ...row, status: "dispatched" }]);
    revokePairedDeviceRecord(ctx.store.handle, "dev-a", clock(), "removed");
    expect(() => chat.chatCardConfirm(phone, request)).toThrow();
    expect(() => chat.chatRead(phone, pending)).toThrow();
  } finally { f.dispose(); }
});

describe("chat.send: the order of checks (F6)", () => {
  test("phone chat can send immediately after a crash without a cost review", () => {
    const { chat } = harness();
    const phone = pairPhone("dev-a");
    const opened = store.openChatTurn({ ...CONFIG, credentialKey: subscriptionCredentialKey("claude-subscription"),
      approver: "alex", reservedMicrousd: 0, deadlineMs: 100 }, T0);
    if (!opened.ok || !store.startChatTurn(opened.id, T0).ok) throw Error("turn");
    store.sweepStaleChatTurns(new Date(T0.getTime() + 101));
    expect(chat.chatRead(phone, { thread: LEAD })).toMatchObject({ canSend: true });
    expect(chat.chatRead(phone, { thread: LEAD })).not.toHaveProperty("costTurn");
    expect(send(chat, phone, "What changed?", KEY(1)).message).toBeGreaterThan(0);
  });

  test("queue moves require the current conversation and exact waiting order", async () => {
    const { chat } = harness();
    const phone = await unlockedPhone();
    const a = send(chat, phone, "First", KEY(1)).message;
    const b = send(chat, phone, "Second", KEY(2)).message;
    const move = { thread: LEAD, expected: [a, b], order: [b, a] };
    expect(chat.chatReorder(phone, { ...move, order: [a, a] })).toBe(false);
    expect(chat.chatReorder(phone, move)).toBe(true);
    expect(chat.chatRead(phone, { thread: LEAD })).toMatchObject({ waiting: [b, a] });
    expect(chat.chatReorder(phone, move)).toBe(false);
  });
  test("a waiting message can be removed from the phone, only its own, only in its conversation, only while it waits", async () => {
    const { chat } = harness();
    const phone = await unlockedPhone();
    const a = send(chat, phone, "First", KEY(1)).message;
    const b = send(chat, phone, "Second", KEY(2)).message;
    expect(chat.chatQueuedRemove(phone, { thread: LEAD, message: 99_999 })).toBe(false);
    expect(chat.chatQueuedRemove(phone, { thread: LEAD, message: String(b) })).toBe(false);
    expect(chat.chatQueuedRemove(phone, { thread: LEAD, message: b })).toBe(true);
    expect(chat.chatRead(phone, { thread: LEAD })).toMatchObject({ waiting: [a] });
    expect(store.handle.prepare("SELECT status FROM lead_queue WHERE message = ?").get(b)).toEqual({ status: "cancelled" });
    expect((chat.chatRead(phone, { thread: LEAD }) as { messages: { id: number }[] }).messages.map(one => one.id)).toEqual([a]);
    expect(chat.chatQueuedRemove(phone, { thread: LEAD, message: b })).toBe(false);
    store.handle.prepare("UPDATE lead_queue SET status = 'running' WHERE message = ?").run(a);
    expect(chat.chatQueuedRemove(phone, { thread: LEAD, message: a })).toBe(false);
  });
  test("a message keeps the setup its sender chose, and shows nothing for one left to the Lead", () => {
    const { chat } = harness();
    const phone = pairPhone("dev-a"), other = pairPhone("dev-b");
    const with_ = (n: number, setup: object) => (chat.chatSend(phone, { thread: LEAD, text: `m${n}`, idempotencyKey: KEY(n), ...setup }) as { message: number }).message;
    const chosen = with_(1, { planning: "dynamic", communication: "isolated" });
    const auto = with_(2, { planning: "auto", communication: "auto" });
    const plain = with_(3, {});
    // Another of the person's phones reads the same.
    const read = chat.chatRead(other, { thread: LEAD }) as { messages: { id: number; setup?: unknown }[] };
    expect(new Map(read.messages.map(one => [one.id, one.setup]))).toEqual(new Map([
      [chosen, { planning: "dynamic", communication: "isolated" }], [auto, undefined], [plain, undefined]]));
  });
  test("each refusal writes no row and starts no session", () => {
    const { chat } = harness();
    const phone = pairPhone("dev-a");
    const before = counts();
    expect(codeOf(() => send(chat, phone, "   ", KEY(1)))).toBe("empty_message");
    expect(codeOf(() => send(chat, phone, "x".repeat(2_001), KEY(2)))).toBe("too_long");
    expect(codeOf(() => send(chat, phone, "use AKIAIOSFODNN7EXAMPLE and wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", KEY(3)))).toBe("secret_in_message");
    expect(codeOf(() => send(chat, phone, "hi", "not-a-uuid"))).toBe("invalid_params");
    expect(codeOf(() => send(chat, phone, "hi", KEY(4), { kind: "task", task: "nope" }))).toBe("not_found");
    expect(codeOf(() => chat.chatSend(phone, { thread: LEAD, text: "hi", idempotencyKey: KEY(5), attachments: [] }))).toBe("invalid_params");
    expect(counts()).toEqual(before);
  });

  test("the minute and the hour limits trip independently, per iPhone and per account", () => {
    const { chat, queue } = harness();
    const a = pairPhone("dev-a"), b = pairPhone("dev-b");
    const settle = () => store.handle.prepare("UPDATE lead_queue SET status = 'answered'").run();
    let n = 0;
    for (let i = 0; i < 6; i++) expect(send(chat, a, `a${i}`, KEY(++n)).replayed).toBe(false);
    const before = counts();
    expect(codeOf(() => send(chat, a, "a6", KEY(++n)))).toBe("rate_limited");
    expect(counts()).toEqual(before);
    // The other phone of the same account still has the account's minute: 4 more, then the account limit holds it too.
    for (let i = 0; i < 4; i++) send(chat, b, `b${i}`, KEY(++n));
    expect(codeOf(() => send(chat, b, "b4", KEY(++n)))).toBe("rate_limited");
    settle();
    // The hour: each minute the minute bucket is full again, but the hour bucket refills only one a minute. Sending as
    // fast as the minute allows, a send inside a minute's six is refused for the hour, alone.
    let hourHit = false;
    for (let minute = 0; minute < 20 && !hourHit; minute++) {
      clockAt += 60_000;
      for (let i = 0; i < 6; i++) {
        let refused: unknown = null;
        try { send(chat, a, `m${minute}-${i}`, KEY(++n)); } catch (error) { refused = error; }
        settle();
        if (refused === null) continue;
        expect((refused as CompanionChatError).code).toBe("rate_limited");
        hourHit = (refused as Error).message.includes("this hour");
        break;
      }
    }
    expect(hourHit).toBe(true);
    expect(queue.backlog("alex")).toEqual([]);
  });

  test("the queue's caps are the person's, shared with console sends", () => {
    const { chat, queue } = harness();
    const phone = pairPhone("dev-a");
    const who = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [REPO]);
    if (!who.ok) throw new Error("standing");
    // The first phone send starts the conversation and waits; console sends then wait behind it, phone sends fill the rest.
    send(chat, phone, "first", KEY(1));
    const session = store.activeLeadSession("alex")!, thread = store.liveLeadThreadFor("alex")!;
    for (let i = 0; i < 5; i++) {
      expect(queue.sendOrQueue({ approver: "alex", approverGeneration: who.who.generation, session: session.id, ceilingDigest: who.who.ceilingDigest, thread: thread.id, text: `console ${i}`, requestId: `${i}`.repeat(32).slice(0, 32), context: null }, clock()).kind).toBe("queued");
    }
    for (let i = 0; i < 4; i++) send(chat, phone, `phone ${i}`, KEY(10 + i));
    expect(queue.backlog("alex")).toHaveLength(10);
    const before = counts();
    expect(codeOf(() => send(chat, phone, "one too many", KEY(99)))).toBe("queue_full");
    expect(counts()).toEqual(before);
    expect(queue.sendOrQueue({ approver: "alex", approverGeneration: who.who.generation, session: session.id, ceilingDigest: who.who.ceilingDigest, thread: thread.id, text: "console late", requestId: "z".repeat(32), context: null }, clock()).kind).toBe("full");
  });
});

describe("chat.send: a refusal leaves nothing behind (review round 2)", () => {
  test("a full queue refuses a send to a task thread never opened: no thread, no session, no row is left", () => {
    const { chat, queue } = harness();
    const phone = pairPhone("dev-a");
    const who = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [REPO]);
    if (!who.ok) throw new Error("standing");
    send(chat, phone, "first", KEY(1));
    const session = store.activeLeadSession("alex")!, thread = store.liveLeadThreadFor("alex")!;
    for (let i = 0; i < 9; i++) {
      expect(queue.sendOrQueue({ approver: "alex", approverGeneration: who.who.generation, session: session.id, ceilingDigest: who.who.ceilingDigest, thread: thread.id, text: `console ${i}`, requestId: `${i}`.repeat(32).slice(0, 32), context: null }, clock()).kind).toBe("queued");
    }
    const before = counts();
    const ledger = Number(store.handle.prepare("SELECT count(*) AS n FROM action_ledger").get()!["n"]);
    expect(codeOf(() => send(chat, phone, "about t-2", KEY(2), { kind: "task", task: "t-2" }))).toBe("queue_full");
    expect(counts()).toEqual(before);
    expect(store.liveLeadThreadFor("alex", { kind: "task", key: "t-2" })).toBeNull();
    expect(store.activeLeadSession("alex")?.id).toBe(session.id);
    expect(Number(store.handle.prepare("SELECT count(*) AS n FROM action_ledger").get()!["n"])).toBe(ledger);
  });
});

describe("chat.send: the durable receipt (F5)", () => {
  test("a throw after the commit but before the answer: the retry returns the same message, and no second one exists", () => {
    let fail = true;
    const { chat } = harness({ kick: () => { if (fail) { fail = false; throw new Error("lost the answer"); } } });
    const phone = pairPhone("dev-a");
    expect(() => send(chat, phone, "hello", KEY(1))).toThrow("lost the answer");
    const again = send(chat, phone, "hello", KEY(1));
    expect(again.replayed).toBe(true);
    expect(counts()).toMatchObject({ messages: 1, queued: 1, origins: 1 });
    expect(store.handle.prepare("SELECT message FROM companion_chat_origin").get()!["message"]).toBe(again.message);
  });

  test("the session rotates between attempts: still the same message, never re-resolved into the new conversation", () => {
    const { chat } = harness();
    const phone = pairPhone("dev-a");
    const first = send(chat, phone, "hello", KEY(1));
    const session = store.activeLeadSession("alex")!;
    store.endLeadSession(session.id, "test", clock());
    const again = send(chat, phone, "hello", KEY(1));
    expect(again).toMatchObject({ message: first.message, replayed: true, delivery: { state: "not_sent" } });
    expect(counts()).toMatchObject({ messages: 1, queued: 1, origins: 1 });
    expect(store.activeLeadSession("alex")).toBeNull();
  });

  test("the same key with other words or another thread is a conflict, and writes nothing", () => {
    const { chat } = harness();
    const phone = pairPhone("dev-a");
    send(chat, phone, "hello", KEY(1));
    const before = counts();
    expect(codeOf(()=>chat.chatSend(phone,{thread:LEAD,text:"hello",idempotencyKey:KEY(1),communication:"isolated"}))).toBe("idempotency_key_conflict");
    expect(codeOf(() => send(chat, phone, "hello again", KEY(1)))).toBe("idempotency_key_conflict");
    expect(codeOf(() => send(chat, phone, "hello", KEY(1), { kind: "task", task: "t-1" }))).toBe("idempotency_key_conflict");
    expect(counts()).toEqual(before);
  });
});

describe("threads and who reads them (F8)", () => {
  test("fixed settings survive queuing without changing the person's words", () => {
    const { chat } = harness(), phone=pairPhone("setup");
    connectJobChat(store, () => {});
    const settings={planning:"preset",communication:"crew"};
    const sent=chat.chatSend(phone,{thread:LEAD,text:"Review both changes",idempotencyKey:KEY(1),...settings}) as {message:number};
    expect(chat.chatRead(phone,{thread:LEAD})).toMatchObject({messages:[{id:sent.message,text:"Review both changes",setup:settings}]});
    const crew=new Crew(store), thread=store.liveLeadThreadFor("alex")!.id;
    const board=crew.register({thread,repo:REPO,owner:"alex",card:1,title:"Launch review",tasks:["t-1","t-2"]},clock());
    store.handle.prepare("UPDATE crew_board SET enabled=1 WHERE id=?").run(board);
    const outcome=crew.post(board,{kind:"person",name:"alex"},{kind:"question",body:"What changed?",files:[],replyTo:null,toLane:null},"one",clock());
    if (!outcome.ok) throw Error(outcome.message);
    expect(chat.chatRead(phone,{thread:LEAD})).toMatchObject({leadId:"lead:"+thread,crew:{groups:[{job:"Launch review",posts:[{body:"What changed?"}]}]}});
    expect(chat.chatRead(phone,{thread:LEAD,crewCursor:outcome.post.id})).toMatchObject({crew:{groups:[]}});
    expect(codeOf(()=>chat.chatSend(phone,{thread:LEAD,text:"No",idempotencyKey:KEY(2),communication:"other"}))).toBe("invalid_params");
  });
  test("a task's thread is its family's own: the one the console's task chat speaks in", () => {
    const { chat } = harness();
    const phone = pairPhone("dev-a");
    const sent = send(chat, phone, "how is it going?", KEY(1), { kind: "task", task: "t-1" });
    const thread = store.liveLeadThreadFor("alex", { kind: "task", key: "t-1" });
    expect(thread).not.toBeNull();
    expect(store.handle.prepare("SELECT thread FROM lead_message WHERE id = ?").get(sent.message)!["thread"]).toBe(thread!.id);
    expect(store.liveLeadThreadFor("alex")).toBeNull();
    const read = chat.chatRead(phone, { thread: { kind: "task", task: "t-1" } }) as { key: string; messages: { text: string; key?: string; delivery?: { state: string } }[] };
    expect(read.key).toBe("task:t-1");
    expect(read.messages).toEqual([expect.objectContaining({ text: "how is it going?", key: KEY(1), delivery: { state: "saved", detail: null } })]);
  });

  test("New conversation keeps the earlier one: listed, read only, never sendable, and never another account's", () => {
    const { chat } = harness();
    const phone = pairPhone("dev-a");
    expect(chat.chatNew(phone, { thread: LEAD })).toEqual({ ok: true, past: null });
    send(chat, phone, "Plan the launch", KEY(1));
    // A message still waiting keeps the conversation where it is.
    expect(codeOf(() => chat.chatNew(phone, { thread: LEAD }))).toBe("busy");
    store.handle.prepare("UPDATE lead_queue SET status = 'answered'").run();
    store.handle.prepare("UPDATE lead_message SET pending = 0").run();
    const first = store.liveLeadThreadFor("alex")!.id;
    expect(chat.chatNew(phone, { thread: LEAD })).toEqual({ ok: true, past: first });
    expect(store.liveLeadThreadFor("alex")).toBeNull();
    expect(chat.chatRead(phone, { thread: LEAD })).toMatchObject({ messages: [], conversations: [{ id: first, title: "Plan the launch", place: null }] });
    const past = chat.chatRead(phone, { thread: { kind: "past", id: first } }) as Record<string, unknown>;
    expect(past).toMatchObject({ key: `past:${first}`, thread: { kind: "past", id: first }, canSend: false, busy: false });
    expect((past["messages"] as { text: string }[]).map(one => one.text)).toEqual(["Plan the launch"]);
    // An earlier conversation is only read: no send, stop, reorder, new or watch names it.
    for (const work of [() => send(chat, phone, "more", KEY(2), { kind: "past", id: first }), () => chat.chatNew(phone, { thread: { kind: "past", id: first } }),
      () => chat.chatStop(phone, { thread: { kind: "past", id: first }, turn: 1 })]) expect(codeOf(work)).toBe("invalid_params");
    expect(chat.chatWatchSubscribe(phone, { thread: { kind: "past", id: first } }, () => undefined).ok).toBe(false);
    expect(codeOf(() => chat.chatRead(phone, { thread: { kind: "past", id: "1" } }))).toBe("invalid_params");
    expect(codeOf(() => chat.chatRead(phone, { thread: { kind: "past", id: 9999 } }))).toBe("not_found");
    // Another account's phone never reads it, and its list doesn't name it.
    if (!addApprover(store, "sam", T0, { name: "alex", token: alexToken }).ok) throw new Error("sam");
    const other = pairPhone("dev-s", "sam");
    expect(codeOf(() => chat.chatRead(other, { thread: { kind: "past", id: first } }))).toBe("not_found");
    expect(chat.chatRead(other, { thread: LEAD })).toMatchObject({ conversations: [] });
  });

  test("New Lead from the phone: only the phone's projects, as the account, through the leads' own create", async () => {
    const repos = [REPO, "/repo/hidden"];
    let visible = [REPO];
    const team = createTeamRuntime({ store, clock, repos: () => repos, evidenceRoot: "", provider: () => ({ config: CONFIG, key: null }) });
    await team.close();
    const chat = createCompanionChat({
      runtime: { store, clock, managedRepos: () => repos, visible: repo => repo !== null && visible.includes(repo), chatEnablement: enablement, familyOf: task => store.taskFamilyOf(task, [REPO], false) },
      queue: { queue: new PersonalQueue(store), kick: () => undefined }, liveTurns, team: team.execute,
    });
    const phone = await unlockedPhone();
    const work = createCompanionWork({ runtime: { store, clock, evidenceRoot: "", managedRepos: () => repos,
      visible: repo => repo !== null && visible.includes(repo), runVisible: () => false, familyOf: task => store.taskFamilyOf(task, [REPO], false) } });
    const { projects, starters } = await chat.teamLeads!(phone, {}) as { projects: { id: string }[]; starters: { name: string }[] };
    expect(projects).toHaveLength(1);
    expect(starters.map(item => item.name)).toEqual(["Main", "Design", "Release", "Security", "Support"]);
    const id = projects[0]!.id;
    await expect(chat.teamLeadCreate!(phone, { name: "Ops", projects: ["p0000000000000000"], idempotencyKey: KEY(1) })).rejects.toMatchObject({ code: "not_found" });
    await expect(chat.teamLeadCreate!(phone, { name: " ", projects: [id], idempotencyKey: KEY(1) })).rejects.toMatchObject({ code: "invalid_params" });
    const input = { name: "Ops", preset: "Release", focus: "Builds", instructions: "Check tests", projects: [id], idempotencyKey: KEY(2) };
    const made = await chat.teamLeadCreate!(phone, input) as { leadId: string };
    expect(await chat.teamLeadCreate!(phone, input)).toEqual(made);
    const actor = { name: "alex", generation: store.accountOf("alex")!.generation };
    const leadId = made.leadId;
    expect(team.domain.snapshot(actor).leads).toMatchObject([{ id: leadId, projects: [REPO], domain_summary: "Builds", instructions: "Check tests", avatar_shape: "capsule" }]);
    expect(counts().messages).toBe(0);
    const changePin = (pinned: boolean, key: number) => work.call(phone, "lead.pins.set", { leadId, pinned, idempotencyKey: KEY(key) });
    expect(await changePin(true, 11)).toMatchObject({ pins: [{ leadId }] });
    expect((await team.execute(actor, { operation: "pins", args: {} })).result).toMatchObject({ pins: [{ leadId }] });
    const mixed = await team.execute(actor, { operation: "create-lead", args: { name: "Mixed", projects: repos } });
    const hidden = (mixed.result as { leadId: string }).leadId;
    const subset = await team.execute(actor, { operation: "create-conversation",
      args: { leadId: hidden, projects: [REPO], title: "Subset", visibility: "private" } });
    const outside = { leadId: hidden, conversationId: (subset.result as { conversationId: string }).conversationId };
    expect(await chat.teamLeads!(phone, {})).toMatchObject({ leads: [{ id: leadId }] });
    await expect(chat.chatRead(phone, outside)).rejects.toMatchObject({ code: "not_found" });
    await expect(chat.chatSend(phone, { ...outside, text: "Hello", idempotencyKey: KEY(7) })).rejects.toMatchObject({ code: "not_found" });
    const room = await team.execute(actor, { operation: "create-conversation", args: { leadId, projects: [REPO], title: "Ship", visibility: "private" } });
    const { conversationId } = room.result as { conversationId: string };
    const read = { leadId, conversationId };
    const message = { ...read, text: "What changed?", idempotencyKey: KEY(3) };
    await expect(chat.chatSend(phone, message)).rejects.toMatchObject({ code: "grant-needed" });
    const view = await team.execute(actor, { operation: "show", args: { conversationId } });
    expect((await team.execute(actor, { operation: "authorize", args: { conversationId, termsDigest: view.snapshot!.chatAuthorization!.termsDigest } })).ok).toBe(true);
    const receipt = await chat.chatSend(phone, message);
    expect(await chat.chatSend(phone, message)).toEqual(receipt);
    expect(await chat.chatRead(phone, { leadId })).toMatchObject({ selected: { id: conversationId }, messages: [{ text: message.text }] });
    expect(team.domain.snapshot(actor, conversationId).messages).toHaveLength(1);
    for (const wrong of [{ leadId: KEY(4) }, { conversationId: KEY(5) }]) {
      await expect(chat.chatRead(phone, { ...read, ...wrong })).rejects.toThrow();
      await expect(chat.chatSend(phone, { ...message, ...wrong })).rejects.toThrow();
    }
    visible = [];
    await expect(changePin(false, 12)).rejects.toThrow();
    await expect(chat.chatRead(phone, read)).rejects.toThrow();
    await expect(chat.chatSend(phone, message)).rejects.toThrow();
    visible = repos;
    expect(await changePin(false, 12)).toMatchObject({ pins: [] });
    store.saveApprover("alex", "c".repeat(64), clock());
    await expect(changePin(true, 13)).rejects.toThrow();
    await expect(chat.chatRead(phone, read)).rejects.toThrow();
    await expect(chat.chatSend(phone, message)).rejects.toThrow();
  });

  test("a read never opens a thread or starts a session", () => {
    const { chat } = harness();
    const phone = pairPhone("dev-a");
    const before = counts();
    expect(chat.chatRead(phone, { thread: LEAD })).toMatchObject({ key: "lead", messages: [], canSend: true });
    expect(chat.chatRead(phone, { thread: { kind: "task", task: "t-2" } })).toMatchObject({ key: "task:t-2", messages: [] });
    expect(counts()).toEqual(before);
  });

  test("a viewer gets no read, no send and no watch: the empty state's words", () => {
    const { chat } = harness();
    const phone = pairPhone("dev-a");
    send(chat, phone, "mine", KEY(1));
    store.handle.prepare("UPDATE approver SET role = 'viewer' WHERE name = 'alex'").run();
    expect(() => chat.chatRead(phone, { thread: LEAD })).toThrow(CHAT_NOT_APPROVER);
    expect(codeOf(() => chat.chatRead(phone, { thread: LEAD }))).toBe("not_approver");
    expect(codeOf(() => send(chat, phone, "again", KEY(2)))).toBe("not_approver");
    expect(chat.chatWatchSubscribe(phone, { thread: LEAD }, () => undefined)).toMatchObject({ ok: false, code: "not_approver" });
  });

  test("a retired iPhone reads nothing", () => {
    const { chat } = harness();
    const phone = pairPhone("dev-a");
    revokePairedDeviceRecord(store.handle, "dev-a", clock(), "removed");
    expect(codeOf(() => chat.chatRead(phone, { thread: LEAD }))).toBe("standing_revoked");
  });
});

describe("byte bounds (F7)", () => {
  const snapshot = (text: string, labels: string[] = []) => ({ steps: [{ tools: labels, toolCalls: labels.map((label, i) => ({ id: `${i}`, label, state: "running" as const })) }], phase: "writing" as const, status: "Writing…", text, done: false, ok: false });

  test.each([
    ["long plain text", snapshot("word ".repeat(30_000))],
    ["text that escapes to six bytes a character", snapshot("\u0001".repeat(20_000))],
    ["four-byte characters", snapshot("😀".repeat(20_000))],
    ["huge tool metadata", snapshot("ok", Array.from({ length: 500 }, () => "\u0002".repeat(5_000)))],
  ])("a watch record with %s fits whole under the frame budget", (_label, shot) => {
    const record = chatTurnRecord("lead", 1, 7, shot);
    expect(Buffer.byteLength(JSON.stringify(record), "utf8")).toBeLessThanOrEqual(CHAT_WATCH_RECORD_BYTES);
    expect(record).toMatchObject({ thread: "lead" });
  });

  test("a read drops whole oldest messages first, then cuts one message alone, never past 512 KiB with its envelope", () => {
    const message = (id: number, text: string) => ({ id, role: "assistant" as const, text, createdAt: T0.toISOString(), activity: null, cards: [] });
    const many = boundedRead({ v: 1 }, Array.from({ length: 40 }, (_, i) => message(i + 1, "y".repeat(30_000))), false) as { earlier: boolean; messages: { id: number }[] };
    expect(many.earlier).toBe(true);
    expect(many.messages.at(-1)!.id).toBe(40);
    expect(many.messages.every((one, i, all) => i === 0 || one.id === all[i - 1]!.id + 1)).toBe(true);
    expect(Buffer.byteLength(JSON.stringify({ ok: true, result: many }), "utf8")).toBeLessThanOrEqual(CHAT_READ_BYTES);
    const card = { id: 1, kind: "task", label: "New task", state: "pending", lines: Array.from({ length: 200 }, () => "z".repeat(5_000)), said: null, note: null, task: null };
    const one = boundedRead({ v: 1 }, [{ ...message(1, "\u0003".repeat(200_000)), cards: [card] }], false) as { messages: { truncated?: boolean; cards: { truncated?: boolean; lines: string[] }[] }[] };
    expect(one.messages[0]).toMatchObject({ truncated: true, cards: [{ truncated: true, lines: [] }] });
    expect(Buffer.byteLength(JSON.stringify({ ok: true, result: one }), "utf8")).toBeLessThanOrEqual(CHAT_READ_BYTES);
    // A card with long lines alone is marked cut (Open on your Mac only), never shown partly as if whole.
    const cut = boundedRead({ v: 1 }, [{ ...message(1, "fine"), cards: [card] }], false) as { messages: { cards: { truncated?: boolean }[] }[] };
    expect(cut.messages[0]!.cards[0]!.truncated).toBe(true);
  });
});

describe("chat.read: every field bounded, the whole envelope checked (review round 2)", () => {
  const within = (read: unknown) => Buffer.byteLength(JSON.stringify({ ok: true, result: read }), "utf8") <= CHAT_READ_BYTES;
  const message = (over: Record<string, unknown> = {}) => ({ id: 1, role: "assistant" as const, text: "ok", createdAt: T0.toISOString(), activity: null, cards: [], ...over });
  const card = (over: Record<string, unknown> = {}) => ({ id: 1, kind: "task", label: "New task", state: "pending", lines: ["a"], said: null, note: null, task: null, ...over });

  test("an oversized activity line is capped, alone or beside many messages", () => {
    const huge = "\u0004".repeat(600_000);
    expect(within(boundedRead({ v: 1 }, [message({ activity: huge })], false))).toBe(true);
    expect(within(boundedRead({ v: 1 }, Array.from({ length: 40 }, (_, i) => message({ id: i + 1, activity: huge })), false))).toBe(true);
  });

  test("an oversized card label, or a card too big whole, becomes an unavailable card: no terms in part", () => {
    const read = boundedRead({ v: 1 }, [message({ cards: Array.from({ length: 20 }, (_, i) => card({ id: i, label: "L".repeat(600_000) })) })], false) as { messages: { cards: { label: string; truncated?: boolean }[] }[] };
    expect(within(read)).toBe(true);
    expect(read.messages[0]!.cards.length).toBeLessThanOrEqual(8);
    expect(read.messages[0]!.cards.every(one => one.truncated === true && one.label.length <= 200)).toBe(true);
    const whole = boundedRead({ v: 1 }, [message({ cards: [card({ lines: Array.from({ length: 40 }, () => "z".repeat(2_000)) })] })], false) as { messages: { cards: { lines: string[]; note: string | null; truncated?: boolean }[] }[] };
    expect(whole.messages[0]!.cards[0]).toMatchObject({ lines: [], note: CARD_UNAVAILABLE, truncated: true });
  });

  test("an oversized head with no messages still answers within the budget, a valid read", () => {
    const read = boundedRead({ v: 1, key: "lead", thread: { kind: "task", task: "t-1", title: "T".repeat(600_000) }, leadName: "N".repeat(600_000), canSend: false,
      problem: "P".repeat(600_000), busy: false, stray: "S".repeat(600_000) }, [], false) as Record<string, unknown>;
    expect(within(read)).toBe(true);
    expect(read).toMatchObject({ v: 1, key: "lead", messages: [], canSend: false });
  });
});

describe("the watch (F7)", () => {
  test("a message saved between read and subscription is delivered even with no later writes", async () => {
    const { chat } = harness(), phone = pairPhone("dev-a");
    expect(chat.chatRead(phone, { thread: LEAD })).toMatchObject({ messages: [] });
    send(chat, phone, "Before the watch", KEY(1));
    const records: unknown[] = [];
    const watch = chat.chatWatchSubscribe(phone, { thread: LEAD }, data => records.push(JSON.parse(data.toString())));
    try {
      await Promise.resolve();
      expect(records).toContainEqual(expect.objectContaining({ k: "changed", thread: "lead" }));
    } finally { if (watch.ok) watch.unsubscribe(); }
  });

  test("each watch follows only the tasks in its own message window on the next tick", async () => {
    const { threadChatFingerprint } = await import("../server/live-deltas.js");
    const { chat } = harness(), phone = pairPhone("live-cards");
    send(chat, phone, "Show tasks", KEY(1));
    const thread = store.liveLeadThreadFor("alex", LEAD)!.id;
    const room = chat.liveRoomOf!(phone, null)!;
    const web = () => threadChatFingerprint(store, thread, "alex", [REPO]);
    const update = store.handle.prepare("UPDATE task SET state='running' WHERE id=?");
    for (let turn = 1; turn <= 41; turn++) {
      store.appendLeadMessage({ thread, turn, role: "assistant", text: "Update" }, T0);
      if (turn <= 2) store.draftLeadProposal({ thread, turn, kind: "control", payload: { task: "t-" + turn, control: "task" }, ceilingDigest: "" }, T0);
    }
    store.handle.prepare("UPDATE lead_proposal SET state='pending' WHERE thread=?").run(thread);
    const newest = chat.chatRead(phone, { thread: LEAD }) as { messages: { id: number }[] };
    const cursor = newest.messages[0]!.id;
    const older = chat.chatRead(phone, { thread: LEAD, before: cursor }) as typeof newest;
    expect(older.messages.map(row => row.id)).toEqual([cursor - 2, cursor - 1]);
    expect(codeOf(() => chat.chatRead(phone, { thread: LEAD, before: cursor + 200 }))).toBe("not_found");
    const before = web(), phoneBefore = room.fingerprint();
    update.run("t-1");
    expect.soft(web() === before, "older than both windows").toBe(true);
    expect.soft(room.fingerprint() === phoneBefore, "older than phone window").toBe(true);
    update.run("t-2");
    expect.soft(web() === before, "only the phone shows message 40").toBe(true);
    expect(room.fingerprint()).not.toBe(phoneBefore);
    // Web sorts by time and skips internal prompts. The last visible slot can predate the last 20 rows.
    store.handle.prepare("UPDATE lead_message SET created_at=? WHERE turn=2").run(new Date(T0.getTime() + 1).toISOString());
    for (let n = 0; n < 20; n++) store.appendLeadMessage({ thread, turn: 100 + n, role: "operator", text: "Internal", activity: "Automatic update" }, new Date(T0.getTime() + 2));
    const shown = web();
    store.handle.prepare("UPDATE task SET state='failed' WHERE id='t-2'").run();
    expect(web()).not.toBe(shown);
    // A still-pending card can move to a new automatic reply without changing its owning turn.
    store.appendLeadMessage({ thread, turn: 140, role: "assistant", text: "Follow up", activity: "Automatic update\nearlier=2,1" }, new Date(T0.getTime() + 3));
    const { register } = await import("../runner.js");
    for (const phase of ["plan", "build", "review"]) store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", T0);
    register(store, { name: "builder", host: "test", capacity: 2, repos: [REPO], now: T0, newToken: () => "fixture-builder" });
    store.setTaskState("t-1", "queued", T0);
    const plan = propose(store, { taskId: "t-1", goal: "Review refunds", now: T0 });
    const waiting = room.fingerprint();
    expect(chat.chatRead(phone, { thread: LEAD })).toMatchObject({ messages: expect.arrayContaining([
      expect.objectContaining({ text: "Follow up", cards: [expect.objectContaining({ task: "t-1", taskHeadline: "Needs you",
        taskNeed: { sentence: "Review the plan and approve it to start.", action: "Review plan", destination: "approve-scope" } })] }),
    ]) });
    expect(approve(store, "t-1", "alex", T0, plan.digest, alexToken).ok).toBe(true);
    expect(room.fingerprint()).not.toBe(waiting);
    expect(JSON.stringify(chat.chatRead(phone, { thread: LEAD }))).not.toContain('"taskNeed"');
    const carried = web(), phoneCarried = room.fingerprint();
    store.setTaskState("t-1", "cancelled", T0);
    expect(web()).not.toBe(carried);
    expect(room.fingerprint()).not.toBe(phoneCarried);
    expect(chat.chatRead(phone, { thread: LEAD })).toMatchObject({ messages: expect.arrayContaining([
      expect.objectContaining({ text: "Follow up", cards: [expect.objectContaining({ task: "t-1", taskHeadline: "Stopped" })] }),
    ]) });
    // A superseded automatic reply hides any pending card that wasn't carried forward.
    const prior = store.appendLeadMessage({ thread, turn: 141, role: "assistant", text: "Earlier", activity: "Automatic update" }, new Date(T0.getTime() + 4));
    store.handle.prepare("UPDATE lead_proposal SET turn=141 WHERE turn=2 AND thread=?").run(thread);
    store.appendLeadMessage({ thread, turn: 142, role: "assistant", text: "Latest", activity: "Automatic update\nearlier=" + prior }, new Date(T0.getTime() + 5));
    const latest = web(), phoneLatest = room.fingerprint();
    update.run("t-2");
    expect(web()).toBe(latest);
    expect(room.fingerprint()).toBe(phoneLatest);
    store.handle.prepare("UPDATE task_ref SET repo='/private' WHERE external_id='t-1'").run();
    const outside = [web(), room.fingerprint()];
    update.run("t-1");
    expect([web(), room.fingerprint()]).toEqual(outside);
    expect(JSON.stringify(chat.chatRead(phone, { thread: LEAD }))).not.toContain('"taskCurrent":"t-1"');
  });

  test("the phone refreshes when setup changes without a model change", () => {
    let enabled = enablement();
    const { chat } = harness({ enabled: () => enabled });
    const room = chat.liveRoomOf!(pairPhone("settings"), null)!;
    const before = room.fingerprint();
    enabled = { ok: false, code: "unresolved", why: "Folder unavailable" };
    expect(room.fingerprint()).not.toBe(before);
  });

  test("the phone sees changes to its model and project availability without sending", async () => {
    const repos: string[] = [];
    const { chat } = harness({ repos });
    const phone = pairPhone("dev-a");
    expect(chat.chatRead(phone, { thread: LEAD })).toMatchObject({ canSend: true });
    // Once enrolled, losing access to this project must disable sending.
    store.upsertProject(REPO, "chat", T0);
    repos.push(REPO);
    const project = canvasProjectId(REPO, canvasIdKey(store));
    const records: unknown[] = [];
    const watches = [LEAD, { kind: "project", project }].map(thread =>
      chat.chatWatchSubscribe(phone, { thread }, record => records.push(JSON.parse(record.toString("utf8")))));
    try {
      await Promise.resolve();
      records.length = 0; // after initial reconciliation
      store.transact(() => saveSubscriptionLead(store, REPO, { provider: "codex-subscription", model: "default" }, "alex", T0));
      chat.turnStarted(0);
      expect(records).toEqual([expect.objectContaining({ k: "changed", thread: "project:" + project })]);
      records.length = 0;
      repos.pop();
      chat.turnStarted(0);
      expect(records).toEqual([expect.objectContaining({ k: "changed", thread: "lead" })]);
      expect(chat.chatRead(phone, { thread: LEAD })).toMatchObject({ canSend: false, recovery: "projects" });
      repos.push(REPO);
      chat.turnStarted(0);
      expect(chat.chatRead(phone, { thread: LEAD })).toMatchObject({ canSend: true });
      expect(counts().threads).toBe(0);
    } finally { for (const watch of watches) if (watch.ok) watch.unsubscribe(); }
  });

  test("a new message in the thread is a `changed`; a retired iPhone ends the watch as denied", async () => {
    const { chat } = harness();
    const phone = pairPhone("dev-a");
    const records: Record<string, unknown>[] = [];
    let ended: string | undefined | null = null;
    const watch = chat.chatWatchSubscribe(phone, { thread: LEAD }, record => records.push(JSON.parse(record.toString("utf8"))), reason => { ended = reason; });
    expect(watch.ok).toBe(true);
    await Promise.resolve();
    records.length = 0; // after initial reconciliation
    send(chat, phone, "hello", KEY(1));
    expect(records).toEqual([expect.objectContaining({ k: "changed", thread: "lead" })]);
    revokePairedDeviceRecord(store.handle, "dev-a", clock(), "removed");
    chat.turnStarted(0);
    expect(ended).toBe("denied");
    if (watch.ok) watch.unsubscribe();
  });

  test("a stale stop never cancels a queued message and a revoked phone cannot stop", () => {
    const { chat } = harness(), phone = pairPhone("dev-a");
    send(chat, phone, "Keep this message", KEY(1));
    const stop = () => chat.chatStop(phone, { thread: LEAD, turn: 41 });
    expect(stop()).toBe(false);
    expect(counts().queued).toBe(1);
    revokePairedDeviceRecord(store.handle, "dev-a", clock(), "removed");
    expect(stop).toThrow();
  });

  test("the phone receives one counted read across steps and the start of the current silent step", () => {
    const reply = createLiveReply({});
    for (const step of [1, 2]) {
      const common = { turn: 41, step };
      reply.push({ kind: "step", ...common });
      reply.push({ kind: "tool", ...common, id: String(step), label: "Reading Mayhem Spire" });
      reply.push({ kind: "tool-result", ...common, id: String(step), outcome: { state: "succeeded" } });
    }
    reply.push({ kind: "step", step: 3, turn: 41 });
    const shot = chatSnapshot({ automatic: true, turn: 41, reply, stepAt: [10, 20, 30], steps: [], listeners: new Set(), done: false, ok: false });
    expect(shot.steps.flatMap(step => step.tools)).toEqual(["Reading Mayhem Spire ×2"]);
    expect(chatTurnRecord("lead", 1, 41, shot)).toMatchObject({
      automatic: true, stepStartedAt: 30, status: "Automatic update · Thinking about what it read · Step 3", text: "",
    });
  });

  test("the phone receives the lead's rows live and saved: the words being written travel once, and the oldest rows go first", () => {
    const reply = createLiveReply({}), work = createLeadWorkLog();
    const push = (event: LeadProgress) => { reply.push(event); work.push(event); };
    push({ kind: "step", turn: 9, step: 1 });
    push({ kind: "text", turn: 9, step: 1, text: "I'll check the task.", final: true });
    push({ kind: "tool", turn: 9, step: 1, id: "a", label: "Reading the task", words: callWords("get_task") });
    push({ kind: "tool-result", turn: 9, step: 1, id: "a", outcome: { state: "succeeded" }, words: answeredWords("get_task", { title: "Fix login" }) });
    const turn = { turn: 9, reply, work, startedAt: 1_000, steps: [], listeners: new Set<() => void>(), done: false, ok: false };
    expect(chatTurnRecord("lead", 1, 9, chatSnapshot(turn))).toMatchObject({ startedAt: 1_000, work: { v: 1, now: "Reading “Fix login”", parts: [{ kind: "say", id: "s1", text: "I'll check the task." }] } });
    push({ kind: "step", turn: 9, step: 2 });
    push({ kind: "text", turn: 9, step: 2, text: "It is ready to check. " });
    const writing = chatTurnRecord("lead", 2, 9, chatSnapshot(turn)) as { text: string; work: { now: null; parts: { id: string; text?: string }[] } };
    expect(writing.text).toBe("It is ready to check.");
    expect(writing.work).toMatchObject({ now: null, parts: [{ id: "s1" }, { id: "w1", summary: "Read “Fix login”" }, { id: "s2", text: "" }] });
    // Older phones keep what they read before.
    expect(writing).toMatchObject({ status: "Writing…", steps: [{ tools: [{ label: "Reading the task", state: "succeeded" }] }, { tools: [] }] });
    const parts = Array.from({ length: 60 }, (_, i) => ({ kind: "say" as const, id: `s${i}`, text: "w".repeat(1_900) }));
    const pageRefs = [{ id: 42, latest: true, revision: 1, options: false }];
    const read = boundedRead({ v: 1 }, [{ id: 1, role: "assistant", text: "ok", pageRefs, createdAt: T0.toISOString(), activity: null, cards: [], work: { v: 1, ms: 5, parts } }], false) as { messages: { work: { parts: { id: string }[] } }[] };
    expect(read.messages[0]).toMatchObject({ pageRefs });
    expect(Buffer.byteLength(JSON.stringify(read))).toBeLessThanOrEqual(CHAT_READ_BYTES);
    expect(read.messages[0]!.work.parts.length).toBeLessThan(6);
    expect(read.messages[0]!.work.parts.at(-1)!.id).toBe("s59");
  });

  test("standing is checked again when a paced snapshot leaves the Mac", async () => {
    const { chat } = harness();
    const phone = pairPhone("dev-a");
    send(chat, phone, "hello", KEY(1));
    const thread = store.liveLeadThreadFor("alex")!;
    const records: unknown[] = [];
    let ended: string | undefined;
    vi.useFakeTimers();
    const watch = chat.chatWatchSubscribe(phone, { thread: LEAD }, record => records.push(JSON.parse(record.toString())), reason => { ended = reason; });
    try {
      const turn: LiveTurn = { steps: [], done: false, ok: false, listeners: new Set(), turn: 41 };
      liveTurns.set(thread.id, turn);
      chat.turnStarted(thread.id);
      for (const listener of turn.listeners) listener();
      const sent = records.length;
      revokePairedDeviceRecord(store.handle, "dev-a", clock(), "removed");
      await vi.advanceTimersByTimeAsync(120);
      expect(ended).toBe("denied");
      expect(records).toHaveLength(sent);
    } finally {
      if (watch.ok) watch.unsubscribe();
      vi.useRealTimers();
    }
  });

  test("a running reply in the thread streams as bounded turn records, then a `changed` when it ends", async () => {
    const { chat } = harness();
    const phone = pairPhone("dev-a");
    send(chat, phone, "hello", KEY(1));
    const thread = store.liveLeadThreadFor("alex")!;
    const records: Record<string, unknown>[] = [];
    const watch = chat.chatWatchSubscribe(phone, { thread: LEAD }, record => records.push(JSON.parse(record.toString("utf8"))));
    await Promise.resolve();
    const turn: LiveTurn = { steps: [], done: false, ok: false, listeners: new Set(), turn: 41 };
    liveTurns.set(thread.id, turn);
    chat.turnStarted(thread.id);
    expect(records.at(-1)).toMatchObject({ k: "turn", thread: "lead", turn: 41, done: false });
    turn.done = true;
    turn.ok = true;
    for (const listener of turn.listeners) listener();
    expect(records.some(one => one["k"] === "turn" && one["done"] === true)).toBe(true);
    const second: LiveTurn = { steps: [], done: false, ok: false, listeners: turn.listeners, turn: 42 };
    liveTurns.set(thread.id, second);
    chat.turnStarted(thread.id);
    second.done = true;
    for (const listener of second.listeners) listener();
    expect(records.at(-1)).toMatchObject({ k: "turn", turn: 42, done: true });
    expect(records.map(r => r["seq"])).toEqual(records.map((_, i) => i + 1));
    expect(records.every(one => Buffer.byteLength(JSON.stringify(one), "utf8") <= CHAT_WATCH_RECORD_BYTES)).toBe(true);
    if (watch.ok) watch.unsubscribe();
  });
});

describe("the queued phone turn (F2, F3)", () => {
  type Runner = NonNullable<Parameters<typeof createPersonalQueueRuntime>[0]["subscriptionRunner"]>;
  const runtimeWith = (subscriptionRunner: Runner, extra: Partial<Parameters<typeof createPersonalQueueRuntime>[0]> = {}) => createPersonalQueueRuntime({
    store, evidenceRoot: "/nowhere", clock, everyMs: 60_000, admittedReposFor: () => [REPO], contextStands: () => true,
    provider: () => ({ config: CONFIG, key: null }), names: { project: path => path, modes: {} }, subscriptionRunner, ...extra,
  });
  const answer = (text: string, calls: { id: string; name: string; args: Record<string, unknown> }[] = []) =>
    ({ ok: true as const, answer: { text, calls, tokensIn: 1, tokensOut: 1, reportedCostMicrousd: null } });

  test("the first insert protects the full conversation, including legacy notes after narrowing", async () => {
    const { searchMemory } = await import("../project-memory.js");
    const { admitThread } = await import("../chat-v2/timeline.js");
    const actor = store.accountOf("alex")!;
    const full = verifyApproverStanding(store, "alex", actor.generation, [REPO], "personal");
    if (!full.ok) throw Error(full.reason);
    const old = store.openLeadThread("alex", full.who, T0).thread;
    expect.soft(old.ceilingDigest).toBe("all-projects");
    expect.soft(() => store.openLeadThread("alex", "all-projects", T0)).toThrow();
    const narrow = verifyApproverStanding(store, "alex", actor.generation, [REPO], "restricted");
    if (!narrow.ok) throw Error(narrow.reason);
    expect.soft(() => store.openLeadThread("alex", narrow.who, T0)).toThrow();
    expect.soft(store.liveLeadThreadFor("alex")?.id).toBe(old.id);
    // Simulate a pre-update conversation with a note appended outside a turn.
    store.handle.prepare("UPDATE lead_thread SET ceiling_digest=? WHERE id=?").run(full.who.ceilingDigest, old.id);
    store.appendLeadMessage({ thread: old.id, turn: null, role: "assistant", text: "cobaltbudget" }, T0);
    expect(store.startNewLeadThread("alex", old.scope, T0).ok).toBe(true);
    const hits = () => searchMemory(store, { actor: "alex", repos: [REPO], query: "cobaltbudget" });
    expect(hits()).toHaveLength(1);
    store.saveApprover("admin", "h".repeat(64), T0);
    expect(store.setAccountProjects("alex", [REPO], "admin", T0).ok).toBe(true);
    const limited = store.accountOf("alex")!;
    expect.soft(admitThread(store, { name: "alex", generation: limited.generation }, { kind: "lead", thread: old.id })).toBeNull();
    expect.soft(hits()).toEqual([]);
    expect.soft(codeOf(() => harness().chat.chatRead(pairPhone("narrow"), { thread: { kind: "past", id: old.id } }))).toBe("not_found");
  });

  test("a personal thread and its waiting messages survive registry edits and run with today's projects", async () => {
    const repos = [REPO, "/repo/old"];
    const { chat, queue } = harness({ repos });
    const phone = await unlockedPhone("dev-registry");
    const first = send(chat, phone, "Review the latest changes.", KEY(1)).message;
    const thread = store.liveLeadThreadFor("alex")!;
    const session = store.activeLeadSession("alex")!;
    repos.splice(0, 2, "/repo/new", REPO);
    expect(chat.chatRead(phone, { thread: LEAD })).toMatchObject({ waiting: [first] });
    const second = send(chat, phone, "Check the tests too.", KEY(2)).message;
    expect(chat.chatReorder(phone, { thread: LEAD, expected: [first, second], order: [second, first] })).toBe(true);
    expect(store.liveLeadThreadFor("alex")?.id).toBe(thread.id);
    expect(store.activeLeadSession("alex")?.id).toBe(session.id);
    const seen: string[][] = [];
    const runtime = runtimeWith(async () => answer("Done."), {
      admittedReposFor: () => repos,
      runTurn: async input => {
        seen.push([...input.who.repos]);
        return (await import("../lead.js")).runLeadTurn(input);
      },
    });
    try {
      await runtime.drain();
      expect(queue.get(second)?.status).toBe("answered");
      await runtime.drain(); // one waiting turn per person per queue pass
      expect(queue.get(first)?.status).toBe("answered");
      expect(seen).toEqual([repos, repos]);
    } finally { await runtime.close(); }
  });

  test("a limited account loses live and earlier messages when a project leaves", () => {
    store.saveApprover("admin", "h".repeat(64), T0);
    const repos = [REPO, "/repo/other"];
    expect(store.setAccountProjects("alex", repos, "admin", T0).ok).toBe(true);
    const { chat } = harness({ repos }), phone = pairPhone("limited");
    const digest = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [...repos, "/hidden"], "personal");
    if (!digest.ok) throw Error("standing");
    expect(digest.who.repos).toEqual(repos);
    const old = store.openLeadThread("alex", digest.who, T0).thread;
    store.appendLeadMessage({ thread: old.id, turn: null, role: "operator", text: "Restricted notes" }, T0);
    repos.reverse();
    expect(chat.chatRead(phone, { thread: LEAD })).toMatchObject({ messages: [{ text: "Restricted notes" }] });
    repos.shift();
    expect(chat.chatRead(phone, { thread: LEAD })).toMatchObject({ messages: [] });
    send(chat, phone, "What changed?", KEY(1));
    expect(chat.chatRead(phone, { thread: LEAD })).toMatchObject({ conversations: [] });
    expect(codeOf(() => chat.chatRead(phone, { thread: { kind: "past", id: old.id } }))).toBe("not_found");
  });

  test("a limited pairing gets no settings action it cannot use", () => {
    store.saveApprover("admin", "h".repeat(64), T0);
    expect(store.setAccountProjects("alex", [REPO], "admin", T0).ok).toBe(true);
    store.clearChatConfig();
    const read = harness().chat.chatRead(pairPhone("setup"), { thread: LEAD });
    expect(read).toMatchObject({ canSend: false });
    expect(read).not.toHaveProperty("recovery");
  });

  test("an unconfigured phone chat identifies the recovery destination", () => {
    store.clearChatConfig();
    expect(harness().chat.chatRead(pairPhone("setup"), { thread: LEAD })).toMatchObject({ canSend: false, recovery: "lead" });
  });

  test("the queued project reply runs under its own membership and leaves the central Lead alone", async () => {
    const { chat, queue } = harness();
    const phone = pairPhone("dev-project");
    const project = canvasProjectId(REPO, canvasIdKey(store));
    store.transact(() => saveSubscriptionLead(store, REPO, { provider: "codex-subscription", model: "default" }, "alex", T0));
    const sent = send(chat, phone, "What is next?", KEY(1), { kind: "project", project });
    const seen: (string | null)[] = [];
    const runtime = runtimeWith(async () => answer("Done."), {
      provider: repo => { seen.push(repo); return { config: leadConfigFor(store, repo)!, key: null }; },
    });
    try {
      await runtime.drain();
      expect(seen).toContain(REPO);
      expect(queue.get(sent.message)).toMatchObject({ status: "answered" });
      expect(store.activeLeadSession("alex")?.credentialKey).toEqual(subscriptionCredentialKey("codex-subscription"));
      expect(leadConfigFor(store, null)).toEqual(CONFIG);
    } finally { await runtime.close(); }
  });

  test("it runs as the lead's own work: a machine actor, so an approval attempted inside it is refused", async () => {
    const { chat, queue } = harness();
    const phone = pairPhone("dev-a");
    const sent = send(chat, phone, "approve t-1 for me", KEY(1));
    const seen: { machine: boolean; approval: unknown }[] = [];
    const runtime = runtimeWith(async () => {
      seen.push({ machine: machineActing(), approval: approve(store, "t-1", "alex", clock(), "d".repeat(64), "", {}, undefined, { modeDigest: "m", shown: null }) });
      return answer("I can't approve that; approve it yourself.");
    });
    await runtime.drain();
    expect(seen).toEqual([{ machine: true, approval: { ok: false, reason: "machine-proof" } }]);
    expect(queue.get(sent.message)).toMatchObject({ status: "answered", origin: "phone" });
    expect(machineActing()).toBe(false);
    expect(store.listNotifications("all")).toContainEqual(expect.objectContaining({ kind: "turn-finished", recipient: "alex", pushClass: null }));
    await runtime.close();
  });

  test("a phone watch tick and queue claim never read the model list", async () => {
    leadModels();
    const config = { ...CONFIG, priceInMicrousd: 0, priceOutMicrousd: 0, provider: "codex-subscription" as const, model: astra, effort: "persistent" as const };
    store.setChatConfig(config, "alex", T0);
    const { chat } = harness({ enabled: () => ({ ok: true, billing: "subscription", config, key: null, keySource: null, price: null, credentialKey: subscriptionCredentialKey(config.provider) }) });
    const phone = pairPhone("watch");
    const ticks: unknown[] = [];
    const watch = chat.chatWatchSubscribe(phone, { thread: LEAD }, data => ticks.push(JSON.parse(data.toString())));
    const read = vi.spyOn(fs, "readFileSync");
    const stat = vi.spyOn(fs, "lstatSync");
    syncBuiltinESMExports();
    let claimed = false;
    const queue = runtimeWith(async () => answer("unused"), {
      provider: repo => ({ config: leadConfigFor(store, repo)!, key: null }),
      runTurn: async input => { claimed = input.config.effort === "persistent"; return { ok: false, refused: "standing", message: "stop" }; },
    });
    const catalog = ([path]: readonly unknown[]) => String(path).endsWith("models_cache.json");
    try {
      await Promise.resolve();
      ticks.length = 0;
      send(chat, phone, "hello", KEY(1));
      chat.turnStarted(0);
      await queue.drain();
      expect(claimed).toBe(true);
      expect(ticks.length).toBeGreaterThan(0);
      expect(stat.mock.calls.filter(catalog)).toHaveLength(0);
      expect(read.mock.calls.filter(catalog)).toHaveLength(0);
      for (let i = 0; i < 2; i++) expect(leadCatalog().effortsFor(config.provider, astra)).toContain("persistent");
      expect(stat.mock.calls.filter(catalog)).toHaveLength(2);
      expect(read.mock.calls.filter(catalog)).toHaveLength(1);
    } finally {
      read.mockRestore();
      stat.mockRestore();
      syncBuiltinESMExports();
      if (watch.ok) watch.unsubscribe();
      await queue.close();
    }
  });

  test("it gets no workbench look and no instant actions", async () => {
    const { chat } = harness();
    const phone = pairPhone("dev-a");
    send(chat, phone, "hello", KEY(1));
    const inputs: Record<string, unknown>[] = [];
    const runtime = runtimeWith(async () => answer("hi"), { runTurn: (async (input: Record<string, unknown>) => { inputs.push(input); return { ok: false, refused: "channel", message: "stop" }; }) as never });
    await runtime.drain();
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).not.toHaveProperty("view");
    expect(inputs[0]).not.toHaveProperty("instantLocal");
    expect(inputs[0]).not.toHaveProperty("directChatStop");
    await runtime.close();
  });

  test.each(["record", "cancel"] as const)("the iPhone removed while the model answers (%s): no tool runs and no proposal is kept", async how => {
    const { chat, queue } = harness();
    const phone = pairPhone("dev-a");
    const sent = send(chat, phone, "hold t-1", KEY(1));
    const runtime = runtimeWith(async () => {
      if (how === "record") revokePairedDeviceRecord(store.handle, "dev-a", clock(), "removed");
      else { store.handle.prepare("UPDATE mate_turn SET work = '{}' WHERE state = 'running'").run(); revokePairedDeviceRecord(store.handle, "dev-a", clock(), "removed"); cancelPhoneWork(store, { deviceId: "dev-a" }, PHONE_ORIGIN_GONE, clock()); }
      return answer("", [{ id: "c1", name: "propose_hold", args: { task: "t-1", reason: "later" } }]);
    });
    await runtime.drain();
    expect(store.handle.prepare("SELECT count(*) AS n FROM lead_proposal").get()!["n"]).toBe(0);
    expect(store.activeHolds(store.lookupRef("t-1")!.id, clock())).toEqual([]);
    expect(queue.get(sent.message)?.status).toBe("failed");
    if (how === "cancel") expect(store.handle.prepare("SELECT work FROM mate_turn").all()).toEqual([{ work: null }]);
    await runtime.close();
  });

  test("the same turn with its iPhone still paired keeps its proposal (the control for the case above)", async () => {
    const { chat } = harness();
    const phone = pairPhone("dev-a");
    send(chat, phone, "hold t-1", KEY(1));
    let step = 0;
    const runtime = runtimeWith(async () => (step++ === 0 ? answer("", [{ id: "c1", name: "propose_hold", args: { task: "t-1", reason: "later" } }]) : answer("Drafted a hold.")));
    await runtime.drain();
    expect(store.handle.prepare("SELECT state FROM lead_proposal").all().map(row => row["state"])).toEqual(["pending"]);
    store.resolveObsoletePhoneAsks(clock());
    const ask = store.listNotifications("all").find(row => row.kind === "lead-ask")!;
    expect(ask).toMatchObject({ recipient: "alex", pushClass: "attention", resolvedAt: null });
    const id = Number(store.handle.prepare("SELECT id FROM lead_proposal").get()!["id"]);
    expect(store.casLeadProposal(id, "pending", "dismissed", "alex", null, clock())).toBe(true);
    store.resolveObsoletePhoneAsks(clock());
    expect(store.notificationById(ask.id)?.resolvedAt).toBe(clock().toISOString());
    await runtime.close();
  });

  test("removed while the Mac was down: after a restart the message never runs", async () => {
    const { chat, queue } = harness();
    const phone = pairPhone("dev-a");
    const sent = send(chat, phone, "hello", KEY(1));
    revokePairedDeviceRecord(store.handle, "dev-a", clock(), "removed");
    let called = 0;
    const runtime = runtimeWith(async () => { called++; return answer("hi"); });
    await runtime.drain();
    expect(called).toBe(0);
    expect(queue.get(sent.message)).toMatchObject({ status: "cancelled", error: PHONE_ORIGIN_GONE, text: "" });
    await runtime.close();
  });

  test("a phone row with no origin fails closed: never run as console work", async () => {
    const { chat, queue } = harness();
    const phone = pairPhone("dev-a");
    const sent = send(chat, phone, "hello", KEY(1));
    store.handle.prepare("DELETE FROM companion_chat_origin").run();
    let called = 0;
    const runtime = runtimeWith(async () => { called++; return answer("hi"); });
    await runtime.drain();
    expect(called).toBe(0);
    expect(queue.get(sent.message)?.status).toBe("cancelled");
    await runtime.close();
  });

  test("a password change (a new credential generation) ends the phone's waiting messages", async () => {
    const { chat, queue } = harness();
    const phone = pairPhone("dev-a");
    const sent = send(chat, phone, "hello", KEY(1));
    store.handle.prepare("UPDATE approver SET generation = generation + 1 WHERE name = 'alex'").run();
    const runtime = runtimeWith(async () => answer("hi"));
    await runtime.drain();
    expect(queue.get(sent.message)?.status).not.toBe("answered");
    expect(["cancelled", "failed"]).toContain(queue.get(sent.message)?.status);
    await runtime.close();
  });

  test("a restore ends phone work before it wipes the provenance, and the postcondition holds", () => {
    const { chat, queue } = harness();
    const phone = pairPhone("dev-a");
    const sent = send(chat, phone, "hello", KEY(1));
    store.transact(() => { retireRestoredAuthority(store, { now: clock(), actor: "test" }); });
    expect(queue.get(sent.message)).toMatchObject({ status: "cancelled", error: PHONE_RESTORED });
    expect(store.handle.prepare("SELECT count(*) AS n FROM lead_queue WHERE origin = 'phone' AND status IN ('queued','running')").get()!["n"]).toBe(0);
    expect(store.handle.prepare("SELECT count(*) AS n FROM companion_chat_origin").get()!["n"]).toBe(0);
  });
});

test("switching to the general Lead waits for a queued project message, then accepts the same retry", () => {
  const { chat, queue } = harness();
  const phone = pairPhone("dev-project");
  saveSubscriptionLead(store, REPO, { provider: "codex-subscription", model: "default" }, "alex", T0);
  const first = send(chat, phone, "Project status?", KEY(901), { kind: "project", project: canvasProjectId(REPO, canvasIdKey(store)) });
  const before = counts();
  const retry = () => send(chat, phone, "What's next?", KEY(902));
  expect(codeOf(retry)).toBe("busy");
  expect(counts()).toEqual(before);
  expect(queue.get(first.message)?.status).toBe("queued");
  expect(queue.remove("alex", first.message, T0)).toBe("removed");
  expect(retry().replayed).toBe(false);
});

test("project chat joins the console thread, binds retries to it and keeps the Mac path off the wire", () => {
  const { chat, queue } = harness();
  const phone = pairPhone("dev-project");
  const project = canvasProjectId(REPO, canvasIdKey(store));
  const thread = { kind: "project", project };
  const reply = send(chat, phone, "Where are we?", KEY(801), thread);
  const row = queue.get(reply.message)!;
  expect(store.liveLeadThreadFor("alex", { kind: "project", key: REPO })?.id).toBe(row.thread);
  expect(row.context).toEqual({ project: REPO });
  expect(codeOf(() => send(chat, phone, "Where are we?", KEY(801)))).toBe("idempotency_key_conflict");
  const read = chat.chatRead(phone, { thread });
  expect(read).toMatchObject({ key: "project:" + project, thread });
  expect(JSON.stringify(read)).not.toContain(REPO);
  expect(codeOf(() => chat.chatRead(phone, { thread: { ...thread, project: canvasProjectId("/hidden", canvasIdKey(store)) } }))).toBe("not_found");
});

test("the project picker and signing labels distinguish same-named projects and the installation without exposing paths", () => {
  const phone = pairPhone("dev-a");
  const repos = ["/private/first/app", "/private/second/app", "/private/All projects"];
  const projects = phoneProjects({ store, managedRepos: () => repos, visible: () => true }, phone);
  expect(new Set(["All projects", ...projects.map(one => one.name)]).size).toBe(4);
  for (const project of projects) expect(project.name).not.toContain("/private");
});
