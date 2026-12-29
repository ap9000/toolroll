/** The lead queue's runtime (lead-queue-runtime.ts): a wake from inside a browser request never lends that request's
 * session facts to a queued message — the pass runs in the server's own context, and the queue re-proves the person. */
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createPersonalQueueRuntime } from "./lead-queue-runtime.js";
import { PersonalQueue } from "./lead-queue.js";
import { freshFacts, addApprover } from "./scope.js";
import { requestContext } from "./server/request-context.js";
import { verifyApproverStanding } from "./principal.js";
import { openStore, shortWriterWait, type ChatConfig, type Store } from "./store.js";
import { installUpdateGate, removeUpdateGate } from "./update-gate.js";
import { credentialKeyOf } from "./converse.js";
import { writerRecentlyBusy } from "./loop-yield.js";

const T0 = new Date("2026-10-20T12:00:00.000Z");
let store: Store;
beforeEach(() => { store = openStore(":memory:"); });
afterEach(() => store.close());

test("a wake from inside a browser request runs the queue in the server's own context: no actor, form token or Passwordless session leaks", async () => {
  const added = addApprover(store, "alex", T0);
  if (!added.ok) throw new Error("approver");
  const standing = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, ["/repo"]);
  if (!standing.ok) throw new Error("standing");
  const who = standing.who;
  const session = store.getLeadSession(store.mintLeadSession({ approver: "alex", approverGeneration: who.generation, credentialKey: "k", ceilingMicrousd: 1_000_000, ceilingDigest: who.ceilingDigest, termsDigest: "t".repeat(64) }, T0))!;
  const thread = store.openLeadThread("alex", who.ceilingDigest, T0).thread;
  // Something of alex's runs, a message waits behind it, then the running turn ends.
  const opened = store.openLeadTurn({ approver: "alex", session: session.id, thread: thread.id, credentialKey: "k", reservedMicrousd: 0, dailyTurns: 50, weeklyCeilingMicrousd: 25_000_000, deadlineMs: 60_000 }, T0);
  if (!opened.ok) throw new Error(opened.reason);
  const queue = new PersonalQueue(store);
  expect(queue.sendOrQueue({ approver: "alex", approverGeneration: who.generation, session: session.id, ceilingDigest: who.ceilingDigest, thread: thread.id, text: "waiting", requestId: "a".repeat(32), context: null }, T0).kind).toBe("queued");
  store.handle.prepare("UPDATE mate_turn SET state = 'answered'").run();

  const seen: { request: unknown; fresh: unknown }[] = [];
  const runtime = createPersonalQueueRuntime({
    store, evidenceRoot: "/nowhere", clock: () => T0, everyMs: 60_000,
    // The first thing a claim's run consults: record the async context it runs in.
    admittedReposFor: account => { seen.push({ request: requestContext.getStore(), fresh: freshFacts.getStore() }); return account === "alex" ? ["/repo"] : []; },
    contextStands: () => true, provider: () => null, names: { project: path => path, modes: {} },
  });
  runtime.start();
  try {
    // A browser request of someone else's, with a form token and a Passwordless session, wakes the queue.
    requestContext.run({ csrf: "leaked-token", returnTo: "/", actor: "mallory", passwordless: true },
      () => freshFacts.run({ passwordAt: T0.toISOString() } as never, () => runtime.kick()));
    for (let i = 0; i < 100 && seen.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10));
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0]).toEqual({ request: undefined, fresh: undefined });
    // Chat is off here (no provider): the message waits, with its words, instead of being lost.
    expect(queue.backlog("alex")).toEqual([expect.objectContaining({ status: "queued", error: expect.stringContaining("chat is off") })]);
  } finally { await runtime.close(); }
});

const KEY = "sk-ant-test-key";
const CONFIG: ChatConfig = { provider: "anthropic-api", model: "claude-sonnet-5", dailyTurns: 50, weeklyCeilingMicrousd: 25_000_000, priceInMicrousd: 3, priceOutMicrousd: 15, updatedAt: T0.toISOString(), updatedBy: "alex" };

/** alex, a live session and thread, and one message of theirs waiting (queued behind a turn that then ends unless `keep`). */
function waitingMessage(keep = false) {
  const added = addApprover(store, "alex", T0);
  if (!added.ok) throw new Error("approver");
  const standing = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, ["/repo"]);
  if (!standing.ok) throw new Error("standing");
  const who = standing.who;
  const session = store.getLeadSession(store.mintLeadSession({ approver: "alex", approverGeneration: who.generation, credentialKey: credentialKeyOf("anthropic-api", KEY), ceilingMicrousd: 10_000_000, ceilingDigest: who.ceilingDigest, termsDigest: "t".repeat(64) }, T0))!;
  const thread = store.openLeadThread("alex", who.ceilingDigest, T0).thread;
  const opened = store.openLeadTurn({ approver: "alex", session: session.id, thread: thread.id, credentialKey: credentialKeyOf("anthropic-api", KEY), reservedMicrousd: 0, dailyTurns: 50, weeklyCeilingMicrousd: 25_000_000, deadlineMs: 60_000 }, T0);
  if (!opened.ok) throw new Error(opened.reason);
  expect(store.startLeadTurn(opened.id, T0).ok).toBe(true);
  const queue = new PersonalQueue(store);
  const sent = queue.sendOrQueue({ approver: "alex", approverGeneration: who.generation, session: session.id, ceilingDigest: who.ceilingDigest, thread: thread.id, text: "waiting", requestId: "a".repeat(32), context: null }, T0);
  if (sent.kind !== "queued") throw new Error("expected the message to wait");
  if (!keep) store.handle.prepare("UPDATE mate_turn SET state = 'answered'").run();
  return { queue, message: sent.row.message, thread: thread.id, turn: opened.id };
}

const settle = async (done: () => boolean) => { for (let i = 0; i < 200 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 10)); };

test("an update pausing admission makes a waiting message wait (words kept), and it runs once the update is done", async () => {
  const { queue, message } = waitingMessage();
  installUpdateGate(store.raw(), "0f0e0d0c-0b0a-4908-9706-050403020100");
  const fetched: string[] = [];
  const runtime = createPersonalQueueRuntime({
    store, evidenceRoot: "/nowhere", clock: () => T0, everyMs: 60_000, admittedReposFor: () => ["/repo"], contextStands: () => true,
    provider: () => ({ config: CONFIG, key: KEY }), names: { project: path => path, modes: {} },
    fetcher: (async (_url: string | URL | Request, init?: RequestInit) => { fetched.push(String(init?.body ?? "")); return new Response(JSON.stringify({ type: "message", content: [{ type: "text", text: "Answered." }], usage: { input_tokens: 10, output_tokens: 5 } }), { status: 200, headers: { "content-type": "application/json" } }); }) as typeof fetch,
  });
  runtime.start();
  try {
    runtime.kick();
    await settle(() => queue.get(message)?.error?.includes("updating") === true);
    expect(queue.get(message)).toMatchObject({ status: "queued", text: "waiting", error: expect.stringContaining("Toolroll is updating") });
    expect(fetched).toEqual([]);
    removeUpdateGate(store.raw(), "0f0e0d0c-0b0a-4908-9706-050403020100");
    runtime.kick();
    await settle(() => queue.get(message)?.status === "answered");
    expect(queue.get(message)).toMatchObject({ status: "answered" });
    expect(fetched.length).toBe(1);
  } finally { await runtime.close(); }
});

test("a waiting message is left alone while a turn of the person's still runs: it can be moved, removed and joined at any moment, and the live display goes on", async () => {
  const { queue, message, turn } = waitingMessage(true);
  const begun: number[] = [];
  let now = T0, asked = 0;
  const runtime = createPersonalQueueRuntime({
    store, evidenceRoot: "/nowhere", clock: () => now, everyMs: 60_000, admittedReposFor: () => ["/repo"], contextStands: () => true,
    provider: () => ({ config: CONFIG, key: KEY }), names: { project: path => path, modes: {} },
    fetcher: (async () => { asked++; return new Response(JSON.stringify({ type: "message", content: [{ type: "text", text: "Answered." }], usage: { input_tokens: 10, output_tokens: 5 } }), { status: 200, headers: { "content-type": "application/json" } }); }) as typeof fetch,
    live: { begin: thread => { begun.push(thread); return () => undefined; }, end: () => undefined },
  });
  const before = queue.get(message);
  expect(before).toMatchObject({ status: "queued", error: expect.stringMatching(/^Waiting: /) });
  try {
    // A pass that claimed it, even for a moment, would have moved its generation on.
    await runtime.drain();
    expect(queue.get(message)).toEqual(before);
    expect(begun).toEqual([]);
    expect(asked).toBe(0);
    // A turn past its deadline (its process is gone) holds nothing back: the message is sent on the next pass.
    now = new Date(Date.parse(store.getLeadTurn(turn)!.deadlineAt) + 1);
    await runtime.drain();
    await settle(() => queue.get(message)?.status !== "queued" && queue.get(message)?.status !== "running");
    expect(queue.get(message)).toMatchObject({ status: "answered" });
    expect(asked).toBe(1);
  } finally { await runtime.close(); }
});

// Another process writing to the database at the moment the queue has to. Before the message has a turn nothing was
// sent, so it goes back and is sent once; after that it is settled from its turn's record, and never sent again.
test.each([
  ["before anything was sent", { status: "answered", sent: 1 }],
  ["after the answer was saved", { status: "answered", sent: 1 }],
  ["while the answer came in", { status: "answered", sent: 1 }],
  ["each time the answer was saved", { status: "uncertain", sent: 1 }],
] as const)("a database another process holds %s: the message is sent once and says what is true", async (moment, wanted) => {
  store.close();
  const dir = mkdtempSync(join(tmpdir(), "so-lead-queue-busy-")), file = join(dir, "orders.db");
  store = openStore(file);
  shortWriterWait(store, 1);
  const { queue, message, thread } = waitingMessage();
  const other = new DatabaseSync(file);
  let held = false, armed = true, sent = 0;
  // The wait for the answer's save is the turn's own deadline: time goes past it once the message was seen running.
  const real = performance.now.bind(performance), time = vi.spyOn(performance, "now");
  let ahead = 0;
  time.mockImplementation(() => real() + ahead);
  const hold = (now: typeof moment) => { if (armed && now === moment) { armed = false; other.exec("BEGIN IMMEDIATE"); held = true; } };
  const free = () => { if (held) { held = false; other.exec("ROLLBACK"); } };
  const saveAnswer = store.finalizeLeadTurn.bind(store);
  store.finalizeLeadTurn = (...given) => { hold("while the answer came in"); if (moment === "each time the answer was saved") { armed = false; throw Object.assign(new Error("database is locked"), { errcode: 5 }); } return saveAnswer(...given); };
  const runtime = createPersonalQueueRuntime({
    store, evidenceRoot: "/nowhere", clock: () => T0, everyMs: 60_000, contextStands: () => true,
    // The first thing a claimed message's run reads: its claim is saved, and nothing else is yet.
    admittedReposFor: () => { hold("before anything was sent"); return ["/repo"]; },
    provider: () => ({ config: CONFIG, key: KEY }), names: { project: path => path, modes: {} },
    fetcher: (async () => { sent++; return new Response(JSON.stringify({ type: "message", content: [{ type: "text", text: "Answered." }], usage: { input_tokens: 10, output_tokens: 5 } }), { status: 200, headers: { "content-type": "application/json" } }); }) as typeof fetch,
  });
  // Held only for the write that says the message was answered: the next one goes through.
  const finish = runtime.queue.finish.bind(runtime.queue);
  runtime.queue.finish = (...given) => { hold("after the answer was saved"); try { return finish(...given); } finally { if (moment === "after the answer was saved") free(); } };
  try {
    const first = runtime.drain();
    await settle(() => !armed);
    expect(armed).toBe(false);
    // Nothing can be saved yet, and nothing untrue is said meanwhile.
    expect(queue.get(message)).toMatchObject({ status: "running", text: "waiting", error: expect.not.stringContaining("Delivery") });
    free();
    if (moment === "each time the answer was saved") ahead = 300_000;
    await first;
    for (let pass = 0; pass < 3; pass++) { await new Promise(resolve => setImmediate(resolve)); await settle(() => !writerRecentlyBusy(store)); await runtime.drain(); }
    expect(queue.get(message)).toMatchObject({ status: wanted.status, text: "waiting" });
    expect(sent).toBe(wanted.sent);
    expect(store.listLeadMessages(thread, 10).filter(one => one.role === "assistant")).toHaveLength(wanted.status === "answered" ? 1 : 0);
  } finally { time.mockRestore(); free(); await runtime.close(); other.close(); rmSync(dir, { recursive: true, force: true }); }
});

// The console's own wait at the lock is 15 seconds, and nothing else in it runs meanwhile. Saving what was paid for waits
// off the event loop: pages, chats and timers go on, and the model is asked once.
test.each(["what the step used", "the answer itself"])("a paid answer waits for another process's write (%s) while everything else goes on", async save => {
  store.close();
  const dir = mkdtempSync(join(tmpdir(), "so-lead-queue-busy-")), file = join(dir, "orders.db");
  store = openStore(file);
  const { queue, message, thread } = waitingMessage();
  const other = new DatabaseSync(file);
  let sent = 0, last = 0, longest = 0, beats = 0, ahead = 0;
  const real = performance.now.bind(performance), time = vi.spyOn(performance, "now");
  time.mockImplementation(() => real() + ahead);
  // The lock comes right as the write begins.
  const hold = () => { if (sent === 1 && last === 0) { other.exec("BEGIN IMMEDIATE"); last = real(); } };
  const db = store.handle, prepare = db.prepare.bind(db), saveAnswer = store.finalizeLeadTurn.bind(store);
  if (save === "the answer itself") store.finalizeLeadTurn = (...given) => { hold(); return saveAnswer(...given); };
  else vi.spyOn(db, "prepare").mockImplementation(((sql: string) => { if (/^\s*UPDATE chat_turn SET state = \?, failure_reason/.test(sql)) hold(); return prepare(sql); }) as typeof db.prepare);
  const beat = setInterval(() => {
    if (!other.isTransaction) return;
    const now = real();
    longest = Math.max(longest, now - last); last = now;
    // Held for more than a minute: longer than any wait but the turn's own deadline.
    if (++beats === 50) ahead = 60_000;
    if (beats === 100) other.exec("ROLLBACK");
  }, 5);
  const runtime = createPersonalQueueRuntime({
    store, evidenceRoot: "/nowhere", clock: () => T0, everyMs: 60_000, contextStands: () => true, admittedReposFor: () => ["/repo"],
    provider: () => ({ config: CONFIG, key: KEY }), names: { project: path => path, modes: {} },
    fetcher: (async () => { sent++; return new Response(JSON.stringify({ type: "message", content: [{ type: "text", text: "Answered." }], usage: { input_tokens: 10, output_tokens: 5 } }), { status: 200, headers: { "content-type": "application/json" } }); }) as typeof fetch,
  });
  try {
    await runtime.drain();
    expect(beats).toBe(100);
    expect(longest).toBeLessThan(1_000);
    expect(queue.get(message)).toMatchObject({ status: "answered" });
    expect(sent).toBe(1);
    expect(store.listLeadMessages(thread, 10).filter(one => one.role === "assistant")).toMatchObject([{ text: "Answered." }]);
  } finally { time.mockRestore(); clearInterval(beat); if (other.isTransaction) other.exec("ROLLBACK"); await runtime.close(); other.close(); rmSync(dir, { recursive: true, force: true }); }
}, 60_000);

test("a message put back by a busy database says it waits, and closing the console saves that", async () => {
  store.close();
  const dir = mkdtempSync(join(tmpdir(), "so-lead-queue-busy-")), file = join(dir, "orders.db");
  store = openStore(file);
  shortWriterWait(store, 1);
  const { queue, message } = waitingMessage();
  const other = new DatabaseSync(file);
  const runtime = createPersonalQueueRuntime({
    store, evidenceRoot: "/nowhere", clock: () => T0, everyMs: 60_000, contextStands: () => true,
    admittedReposFor: () => { if (!other.isTransaction) other.exec("BEGIN IMMEDIATE"); return ["/repo"]; },
    provider: () => ({ config: CONFIG, key: KEY }), names: { project: path => path, modes: {} }, fetcher: (async () => { throw new Error("nothing may be sent"); }) as typeof fetch,
  });
  try {
    await runtime.drain();
    other.exec("ROLLBACK");
    await runtime.close();
    expect(queue.get(message)).toMatchObject({ status: "queued", text: "waiting", turnId: null, error: "Waiting: Toolroll's database is busy. It runs in a moment." });
  } finally { other.close(); rmSync(dir, { recursive: true, force: true }); }
});
