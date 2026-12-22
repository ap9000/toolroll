import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mintApiToken } from "./api-tokens.js";
import {
  canTakeBackMessage,
  TAKE_BACK_EXPIRED_MESSAGE,
  TAKE_BACK_WINDOW_MS,
  takeBackLeadMessage,
  takeBackRemainingMs,
} from "./chat-take-back.js";
import { AttachmentFiles, attachConsoleReady, chatAttachmentsRootFor, saveConsoleAttachment } from "./companion/attachments.js";
import { credentialKeyOf } from "./converse.js";
import { verifyApproverStanding } from "./principal.js";
import { addApprover } from "./scope.js";
import { createDecisionServer } from "./serve.js";
import { LEAD_STOPPED_NOTICE, openStore, type Store } from "./store.js";

const T0 = new Date("2026-12-01T12:00:00.000Z");

describe("chat-take-back unit rules", () => {
  let dir: string;
  let store: Store;
  let files: AttachmentFiles;
  let ceilingDigest: string;
  let sessionId: number;
  let threadId: number;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "so-take-back-unit-")));
    store = openStore(join(dir, "state.db"));
    files = new AttachmentFiles(chatAttachmentsRootFor(store)!);
    const alex = addApprover(store, "alex", T0);
    if (!alex.ok) throw new Error("alex");
    const verified = verifyApproverStanding(store, "alex", 1, ["/repo/a"]);
    if (!verified.ok) throw new Error("verify");
    ceilingDigest = verified.who.ceilingDigest;
    sessionId = store.mintLeadSession({
      approver: "alex",
      approverGeneration: 1,
      credentialKey: "cred-1",
      ceilingMicrousd: 10_000_000,
      ceilingDigest,
      termsDigest: "t".repeat(64),
    }, T0);
    threadId = store.openLeadThread("alex", ceilingDigest, T0).thread.id;
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("Stop keeps the work already shown, with a short notice; early Stop still leaves the notice; a revocation keeps nothing", () => {
    const shown = JSON.stringify({ v: 1, ms: 900, parts: [{ kind: "say", id: "s1", text: "I'll check the payout task." }] });
    const ended = (reason: string, work: string | null) => {
      const turn = store.openLeadTurn({ approver: "alex", session: sessionId, thread: threadId, credentialKey: "cred-1", provider: "anthropic-api",
        reservedMicrousd: 500, dailyTurns: 50, weeklyCeilingMicrousd: 25_000_000, deadlineMs: 60_000 }, T0);
      if (!turn.ok) throw new Error("turn open failed");
      store.handle.prepare("UPDATE mate_turn SET work = ? WHERE id = ?").run(work, turn.id);
      expect(store.failLiveLeadTurnsFor("alex", reason, T0, true, turn.id)).toBe(1);
      expect(store.handle.prepare("SELECT work FROM mate_turn WHERE id = ?").get(turn.id)).toEqual({ work: null });
      return store.listLeadMessages(threadId, 20).filter(one => one.turn === turn.id);
    };
    expect(ended("revoked", shown)).toEqual([]);
    expect(ended("stopped", null)).toMatchObject([{ role: "assistant", text: LEAD_STOPPED_NOTICE }]);
    expect(ended("stopped", JSON.stringify({ v: 1, ms: 5, parts: [] }))).toMatchObject([{ role: "assistant", text: LEAD_STOPPED_NOTICE }]);
    expect(ended("stopped", shown)).toMatchObject([{ role: "assistant", text: LEAD_STOPPED_NOTICE, work: shown }]);
  });

  test("takes back newest operator message within 60s, stops active turn, removes partial reply, and restores attachments", () => {
    const oldTime = new Date(T0.getTime() - 120_000);
    const firstMsgId = store.appendLeadMessage({ thread: threadId, turn: null, role: "operator", text: "Earlier question" }, oldTime);
    const firstReplyId = store.appendLeadMessage({ thread: threadId, turn: null, role: "assistant", text: "Earlier answer" }, new Date(oldTime.getTime() + 1_000));

    const sendTime = new Date(T0.getTime() - 15_000);
    const opened = store.openLeadTurn({
      approver: "alex",
      session: sessionId,
      thread: threadId,
      credentialKey: "cred-1",
      provider: "anthropic-api",
      reservedMicrousd: 500,
      dailyTurns: 50,
      weeklyCeilingMicrousd: 25_000_000,
      deadlineMs: 60_000,
    }, sendTime);
    if (!opened.ok) throw new Error("turn open failed");

    const newestMsgId = store.appendLeadMessage({ thread: threadId, turn: opened.id, role: "operator", text: "Actually wait, fix the retry policy" }, sendTime);
    // Simulate a partial assistant message written for the same turn
    store.appendLeadMessage({ thread: threadId, turn: opened.id, role: "assistant", text: "Partial reply…" }, new Date(sendTime.getTime() + 2_000));

    // Attach a console text file to the message
    const saved = saveConsoleAttachment(store, files, {
      account: "alex",
      filename: "pasted-snippet.txt",
      mime: "text/plain",
      dataBase64: Buffer.from("line 1\nline 2\n", "utf8").toString("base64"),
    }, sendTime);
    attachConsoleReady(store, "alex", [saved.id], newestMsgId, threadId, sendTime);
    // Timeline side rows (v226) on the retracted message, its partial reply and the kept earlier message.
    const replyId = Number(store.handle.prepare("SELECT id FROM lead_message WHERE turn = ? AND role = 'assistant'").get(opened.id)!["id"]);
    const at = sendTime.toISOString(), key = `lead:${threadId}`;
    const anchor = store.handle.prepare("INSERT INTO decision_anchor (kind, ref, thread_key, under_message_key, created_at) VALUES ('proposal', ?, ?, ?, ?)");
    anchor.run("1", key, `lm:${newestMsgId}`, at); anchor.run("2", key, `lm:${replyId}`, at); anchor.run("3", key, `lm:${firstReplyId}`, at);
    store.handle.prepare("INSERT INTO chat_external_ref (provider, installation, channel, external_msg_id, thread_key, message_key, direction, created_at) VALUES ('slack', 'T', 'C', 'x', ?, ?, 'out', ?)").run(key, `lm:${replyId}`, at);
    store.handle.prepare("INSERT INTO thread_aside (thread_key, account, text, reply_to_key, origin, created_at) VALUES (?, 'alex', 'between us', ?, 'console', ?)").run(key, `lm:${newestMsgId}`, at);
    store.handle.prepare("INSERT INTO thread_pin (thread_key, pin_kind, lead, message_key, text, created_at, refreshed_at) VALUES (?, 'status', NULL, ?, 'Working', ?, ?)").run(key, `lm:${newestMsgId}`, at, at);

    store.handle.prepare("UPDATE mate_turn SET work = '{}' WHERE id = ?").run(opened.id);
    const res = takeBackLeadMessage(store, { approver: "alex", threadId, messageId: newestMsgId, now: T0 });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.messageId).toBe(newestMsgId);
    expect(store.handle.prepare("SELECT work FROM mate_turn WHERE id = ?").get(opened.id)).toEqual({ work: null });
    expect(res.stoppedTurnId).toBe(opened.id);
    expect(res.restoredText).toBe("Actually wait, fix the retry policy");
    expect(res.attachmentIds).toEqual([saved.id]);
    expect(res.attachments).toEqual([{ id: saved.id, filename: "pasted-snippet.txt", mime: "text/plain", bytes: 14 }]);

    // Running turn was stopped with failure_reason='taken-back'
    const turnAfter = store.getLeadTurn(opened.id);
    expect(turnAfter?.state).toBe("failed");
    expect(turnAfter?.failureReason).toBe("taken-back");

    // Retracted operator message + partial assistant reply are gone; earlier messages remain
    const remaining = store.listLeadMessages(threadId, 20);
    expect(remaining.map(m => m.id)).toEqual([firstMsgId, firstReplyId]);

    // Attachment is restored to `ready` so it can be re-attached/sent immediately
    const attRow = store.handle.prepare("SELECT state, message, thread FROM chat_attachment WHERE id = ?").get(saved.id) as Record<string, unknown>;
    expect(attRow["state"]).toBe("ready");
    expect(attRow["message"]).toBeNull();
    expect(attRow["thread"]).toBeNull();

    // The retracted message's anchors and app references went with it; the aside and the pin stay, unanchored; the kept message keeps its anchor.
    expect(store.handle.prepare("SELECT ref FROM decision_anchor ORDER BY ref").all().map(row => row["ref"])).toEqual(["3"]);
    expect(store.handle.prepare("SELECT COUNT(*) AS n FROM chat_external_ref").get()!["n"]).toBe(0);
    expect(store.handle.prepare("SELECT text, reply_to_key FROM thread_aside").all()).toEqual([{ text: "between us", reply_to_key: null }]);
    expect(store.handle.prepare("SELECT text, message_key FROM thread_pin").all()).toEqual([{ text: "Working", message_key: null }]);
  });

  test("rejects taking back a message older than 60 seconds with 409", () => {
    const expiredTime = new Date(T0.getTime() - TAKE_BACK_WINDOW_MS - 1_000);
    const msgId = store.appendLeadMessage({ thread: threadId, turn: null, role: "operator", text: "Too old" }, expiredTime);

    const res = takeBackLeadMessage(store, { approver: "alex", threadId, messageId: msgId, now: T0 });
    expect(res).toEqual({ ok: false, status: 409, reason: TAKE_BACK_EXPIRED_MESSAGE });
    expect(store.listLeadMessages(threadId, 20).map(m => m.id)).toEqual([msgId]);
  });

  test("rejects taking back a message that is not the newest operator message", () => {
    const firstId = store.appendLeadMessage({ thread: threadId, turn: null, role: "operator", text: "First" }, new Date(T0.getTime() - 10_000));
    const secondId = store.appendLeadMessage({ thread: threadId, turn: null, role: "operator", text: "Second" }, new Date(T0.getTime() - 5_000));

    const res = takeBackLeadMessage(store, { approver: "alex", threadId, messageId: firstId, now: T0 });
    expect(res).toEqual({ ok: false, status: 409, reason: TAKE_BACK_EXPIRED_MESSAGE });
    expect(store.listLeadMessages(threadId, 20).map(m => m.id)).toEqual([firstId, secondId]);
  });

  test("pure helpers compute eligibility and remaining ms accurately", () => {
    const msgs = [
      { id: 1, role: "operator", createdAt: new Date(T0.getTime() - 5_000).toISOString() },
      { id: 2, role: "assistant", createdAt: new Date(T0.getTime() - 4_000).toISOString() },
      { id: 3, role: "operator", createdAt: new Date(T0.getTime() - 20_000).toISOString() },
    ];
    expect(canTakeBackMessage(msgs, 1, T0.getTime())).toBe(false);
    expect(canTakeBackMessage(msgs, 3, T0.getTime())).toBe(true);
    expect(takeBackRemainingMs(msgs[2]!.createdAt, T0.getTime())).toBe(40_000);
    expect(takeBackRemainingMs("not-a-date", T0.getTime())).toBe(0);
    expect(takeBackRemainingMs(new Date(T0.getTime() + 5_000).toISOString(), T0.getTime())).toBe(TAKE_BACK_WINDOW_MS);
    expect(takeBackRemainingMs(new Date(T0.getTime() - TAKE_BACK_WINDOW_MS).toISOString(), T0.getTime())).toBe(0);
    expect(takeBackRemainingMs(new Date(T0.getTime() - TAKE_BACK_WINDOW_MS - 1).toISOString(), T0.getTime())).toBe(0);
    expect(canTakeBackMessage(msgs, 3, T0.getTime() + 45_000)).toBe(false);
  });
});

describe("HTTP take-back endpoints (/chat/mate/take-back and /engine/chat/take-back)", () => {
  let dir: string;
  let repo: string;
  let store: Store;
  let server: Server;
  let base: string;
  let cookie: string;
  let csrf: string;
  let actToken: string;
  let nowDate: Date;

  async function loginWithCsrf(name: string, token: string): Promise<{ cookie: string; csrf: string }> {
    const res = await fetch(`${base}/login`, {
      method: "POST",
      body: new URLSearchParams({ name, token }),
      redirect: "manual",
    });
    expect(res.status).toBe(303);
    const c = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
    const chatRes = await fetch(`${base}/chat`, { headers: { cookie: c } });
    const html = await chatRes.text();
    const match = html.match(/name="csrf" value="([^"]+)"/) ?? html.match(/data-csrf="([^"]+)"/);
    if (!match?.[1]) throw new Error("could not find csrf token");
    return { cookie: c, csrf: match[1] };
  }

  beforeEach(async () => {
    nowDate = new Date("2026-12-01T12:00:00.000Z");
    dir = realpathSync(mkdtempSync(join(tmpdir(), "so-take-back-http-")));
    repo = join(dir, "repo");
    mkdirSync(repo);
    mkdirSync(join(dir, "evidence"));
    store = openStore(join(dir, "state.db"));
    const alex = addApprover(store, "alex", nowDate);
    if (!alex.ok) throw new Error("alex");

    const minted = mintApiToken();
    store.createApiToken({
      id: minted.id,
      account: "alex",
      name: "act",
      secretHash: minted.hash,
      access: "act",
      // A bearer token's expiry is read on the wall clock (guards.ts identify), not the test's clock.
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      by: "alex",
    }, nowDate);
    actToken = minted.token;

    store.setChatConfig({
      provider: "anthropic-api",
      model: "claude-sonnet-5",
      dailyTurns: 50,
      weeklyCeilingMicrousd: 25_000_000,
      priceInMicrousd: 3,
      priceOutMicrousd: 15,
    }, "alex", nowDate);

    server = createDecisionServer({
      store,
      repos: [repo],
      evidenceRoot: join(dir, "evidence"),
      clock: () => nowDate,
      chatEnv: { ANTHROPIC_API_KEY: "sk-ant-test-key" },
      chatFetcher: async () => new Response(JSON.stringify({
        type: "message",
        content: [{ type: "text", text: "On it." }],
        usage: { input_tokens: 10, output_tokens: 5 },
      }), { status: 200, headers: { "content-type": "application/json" } }),
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("address");
    base = `http://127.0.0.1:${addr.port}`;

    const verified = verifyApproverStanding(store, "alex", 1, [repo]);
    if (!verified.ok) throw new Error("verify");
    store.mintLeadSession({
      approver: "alex",
      approverGeneration: 1,
      credentialKey: credentialKeyOf("anthropic-api", "sk-ant-test-key"),
      ceilingMicrousd: 10_000_000,
      ceilingDigest: verified.who.ceilingDigest,
      termsDigest: "t".repeat(64),
    }, nowDate);

    const login = await loginWithCsrf("alex", alex.token);
    cookie = login.cookie;
    csrf = login.csrf;
  });

  afterEach(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("POST /chat/mate/take-back requires CSRF and restores message + attachments within 60s", async () => {
    // Upload an attachment first
    const attRes = await fetch(`${base}/chat/attachments`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json", "x-csrf-token": csrf, accept: "application/json" },
      body: JSON.stringify({ csrf, filename: "pasted-snippet.txt", mime: "text/plain", dataBase64: Buffer.from("hello\nworld").toString("base64") }),
    });
    expect(attRes.status).toBe(200);
    const attPayload = await attRes.json() as { attachment: { id: string } };

    // Send message over /engine/chat/send (waits for admission so message row exists immediately)
    const sendRes = await fetch(`${base}/engine/chat/send`, {
      method: "POST",
      headers: { authorization: `Bearer ${actToken}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ message: "Ship the hotfix", attachmentIds: [attPayload.attachment.id] }),
    });
    expect(sendRes.status).toBe(202);

    // Without CSRF, /chat/mate/take-back is refused
    const noCsrf = await fetch(`${base}/chat/mate/take-back`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({}),
    });
    expect(noCsrf.status).toBe(403);

    // Advance 10s (still within 60s) and take back with CSRF
    nowDate = new Date(nowDate.getTime() + 10_000);
    const takeBackRes = await fetch(`${base}/chat/mate/take-back`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json", "x-csrf-token": csrf, accept: "application/json" },
      body: JSON.stringify({ csrf }),
    });
    expect(takeBackRes.status).toBe(200);
    const payload = await takeBackRes.json() as { ok: boolean; restoredText: string; attachmentIds: string[] };
    expect(payload.ok).toBe(true);
    expect(payload.restoredText).toBe("Ship the hotfix");
    expect(payload.attachmentIds).toEqual([attPayload.attachment.id]);

    // Second take-back has nothing left -> 409
    const second = await fetch(`${base}/chat/mate/take-back`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json", "x-csrf-token": csrf, accept: "application/json" },
      body: JSON.stringify({ csrf }),
    });
    expect(second.status).toBe(409);
    const secondBody = await second.json() as { ok: boolean; said: string };
    expect(secondBody.ok).toBe(false);
    expect(secondBody.said).toBe(TAKE_BACK_EXPIRED_MESSAGE);
  });

  test("POST /engine/chat/take-back supports bearer auth and enforces 60s expiry with 409", async () => {
    const sendRes = await fetch(`${base}/engine/chat/send`, {
      method: "POST",
      headers: { authorization: `Bearer ${actToken}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ message: "Hold on, wait for CI" }),
    });
    expect(sendRes.status).toBe(202);

    // Advance past 60s window
    nowDate = new Date(nowDate.getTime() + 61_000);
    const expiredRes = await fetch(`${base}/engine/chat/take-back`, {
      method: "POST",
      headers: { authorization: `Bearer ${actToken}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({}),
    });
    expect(expiredRes.status).toBe(409);
    const expiredBody = await expiredRes.json() as { ok: boolean; said: string };
    expect(expiredBody.ok).toBe(false);
    expect(expiredBody.said).toBe(TAKE_BACK_EXPIRED_MESSAGE);

    // Send a fresh message and take it back immediately over bearer auth
    const send2 = await fetch(`${base}/engine/chat/send`, {
      method: "POST",
      headers: { authorization: `Bearer ${actToken}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ message: "Fresh message to retract" }),
    });
    expect(send2.status).toBe(202);

    const okRes = await fetch(`${base}/engine/chat/take-back`, {
      method: "POST",
      headers: { authorization: `Bearer ${actToken}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({}),
    });
    expect(okRes.status).toBe(200);
    const okBody = await okRes.json() as { ok: boolean; restoredText: string; attachmentIds: string[] };
    expect(okBody.ok).toBe(true);
    expect(okBody.restoredText).toBe("Fresh message to retract");
    expect(okBody.attachmentIds).toEqual([]);
  });
});
