/**
 * The Needs-you tray's authority (unified/chat-v2.md §4 rule 2, row A3; coordinator's cases for V2-B1):
 *  - answering someone else's question: refused with the words for no question, nothing sent, nothing written;
 *  - answering a settled or stale question: refused, nothing sent;
 *  - smuggling an approval through a tray answer: a body with anything beyond one option or one text is refused, an
 *    approval can never be saved for later, a proposal or decision id is no question, and no flush route exists;
 *  - a watch-only account saves nothing and answers nothing.
 */
import { verifyApproverStanding } from "../../src/principal.js";
import { afterAll, beforeAll, expect, test } from "vitest";
import { jsonPost, trayWorld, type TrayWorld } from "../chat-tray-world.js";

let w: TrayWorld;
beforeAll(async () => { w = await trayWorld(); }, 60_000);
afterAll(async () => { await w.close(); });

const messages = () => w.store.listLeadMessages(w.thread, 100).filter(one => one.role === "operator").length;
const drafts = () => Number(w.store.handle.prepare("SELECT COUNT(*) AS n FROM tray_draft").get()!["n"]);
const anchors = () => Number(w.store.handle.prepare("SELECT COUNT(*) AS n FROM decision_anchor").get()!["n"]);

test("another approver cannot answer, dismiss or save against alex's question: the same words as no question, and nothing changes", async () => {
  const before = { messages: messages(), drafts: drafts(), anchors: anchors() };
  for (const [path, body] of [[`/engine/chat/ask/${w.turn}/answer`, { option: 0 }], [`/engine/chat/ask/${w.turn}/dismiss`, {}]] as const) {
    const res = await jsonPost(w.base, path, w.tokens.pat, body);
    expect(res.status, path).toBe(404);
    expect(await res.json()).toEqual({ ok: false, said: "No such question." });
  }
  const saved = await jsonPost(w.base, "/engine/chat/tray/draft", w.tokens.pat, { need: `ask:${w.turn}`, payload: { option: 0 } });
  expect(saved.status).toBe(404);
  expect({ messages: messages(), drafts: drafts(), anchors: anchors() }).toEqual(before);
  // A made-up or wrong-shaped turn is no question either.
  for (const turn of ["999999", "0", "-1", "1e3"]) expect((await jsonPost(w.base, `/engine/chat/ask/${turn}/answer`, w.tokens.alex, { option: 0 })).status, turn).toBe(404);
  expect(w.store.leadAskState(w.turn, w.clock.now).state).toBe("open");
});

test("a tray answer carries one option or one text and nothing else: anything approval-shaped is refused before any door", async () => {
  const before = messages();
  for (const body of [
    { option: 0, approve: true }, { option: 0, nonce: "a".repeat(32) }, { option: 0, digest: "b".repeat(64) }, { text: "yes", token: "pw-alex-1234" },
    { approve: true }, { proposal: w.proposal }, { decision: 1 }, { option: 99 }, { option: -1 }, { option: 0.5 }, { text: "" }, { text: "x".repeat(4_001) }, {}, [], "Ship now",
  ]) {
    const res = await jsonPost(w.base, `/engine/chat/ask/${w.turn}/answer`, w.tokens.alex, body);
    expect(res.status, JSON.stringify(body)).toBe(400);
  }
  const form = await fetch(`${w.base}/engine/chat/ask/${w.turn}/answer`, { method: "POST", headers: { authorization: `Bearer ${w.tokens.alex}`, "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: new URLSearchParams({ option: "0" }) });
  expect(form.status).toBe(400);
  expect(messages()).toBe(before);
  expect(w.store.leadAskState(w.turn, w.clock.now).state).toBe("open");
});

test("an approval is never saved for later, a proposal or decision id is no tray answer, and there is no flush route", async () => {
  const proposal = await jsonPost(w.base, "/engine/chat/tray/draft", w.tokens.alex, { need: `proposal:${w.proposal}`, payload: { option: 0 } });
  expect(proposal.status).toBe(409);
  expect(((await proposal.json()) as { said: string }).said).toMatch(/one at a time/);
  // A deck card that is an approval (the plan) is refused the same way when it is in the tray.
  const tray = await fetch(`${w.base}/engine/chat/tray`, { headers: { cookie: w.cookies.alex, accept: "application/json" } });
  const items = ((await tray.json()) as { items: { id: string; authority: string; saveable: boolean }[] }).items;
  for (const item of items.filter(one => one.authority === "approval")) {
    expect(item.saveable, item.id).toBe(false);
    expect((await jsonPost(w.base, "/engine/chat/tray/draft", w.tokens.alex, { need: item.id, payload: { option: 0 } })).status, item.id).toBe(409);
  }
  expect(drafts()).toBe(0);
  for (const path of ["/engine/chat/tray/flush", "/engine/chat/tray/answer", "/engine/chat/tray/drafts/flush"]) {
    expect((await jsonPost(w.base, path, w.tokens.alex, {})).status, path).toBe(404);
  }
  expect(w.store.getLeadProposal(w.proposal)?.state).toBe("pending");
});

test("a watch-only account answers, dismisses and saves nothing", async () => {
  const minted = (await import("../../src/api-tokens.js")).mintApiToken();
  w.store.createApiToken({ id: minted.id, account: "vera", name: "vera-act", secretHash: minted.hash, access: "act", expiresAt: new Date(Date.now() + 86_400_000).toISOString(), by: "vera" }, w.clock.now);
  const before = { messages: messages(), drafts: drafts(), anchors: anchors() };
  for (const [path, body] of [[`/engine/chat/ask/${w.turn}/answer`, { option: 0 }], [`/engine/chat/ask/${w.turn}/dismiss`, {}], ["/engine/chat/tray/draft", { need: `ask:${w.turn}`, payload: { option: 0 } }]] as const) {
    const res = await jsonPost(w.base, path, minted.token, body);
    expect(res.status, path).toBe(403);
  }
  expect({ messages: messages(), drafts: drafts(), anchors: anchors() }).toEqual(before);
});

test("a settled question refuses a second answer, and a question from an earlier conversation is refused too", async () => {
  const first = await jsonPost(w.base, `/engine/chat/ask/${w.turn}/answer`, w.tokens.alex, { option: 1 });
  expect(first.status).toBe(202);
  const after = messages();
  expect(w.store.leadAskState(w.turn, w.clock.now).state).toBe("answered");
  const second = await jsonPost(w.base, `/engine/chat/ask/${w.turn}/answer`, w.tokens.alex, { option: 0 });
  expect(second.status).toBe(409);
  expect(messages()).toBe(after);
  // A new question in a thread that then closes (a ceiling change) belongs to an earlier conversation.
  const session = w.store.activeLeadSession("alex")!;
  const alex = verifyApproverStanding(w.store, "alex", session.approverGeneration, [w.repo], "personal");
  if (!alex.ok) throw new Error("verify");
  const opened = w.store.openLeadTurn({ approver: "alex", principal: alex.who, session: session.id, thread: w.thread, credentialKey: session.credentialKey, provider: "anthropic-api", reservedMicrousd: 500, dailyTurns: 50, weeklyCeilingMicrousd: 25_000_000, deadlineMs: 60_000 }, w.clock.now);
  if (!opened.ok) throw new Error(opened.reason);
  const begun = w.store.startLeadTurn(opened.id, w.clock.now);
  if (!begun.ok) throw new Error("start");
  w.store.appendLeadMessage({ thread: w.thread, turn: opened.id, role: "assistant", text: "One more: keep the old API?" }, w.clock.now);
  w.store.recordLeadAsk({ turn: opened.id, thread: w.thread, question: "Keep the old API?", options: ["Yes", "No"] }, w.clock.now);
  w.store.finalizeLeadTurn(opened.id, begun.generation, { state: "answered", settledMicrousd: 1, unknownSpend: false, tokensIn: 1, tokensOut: 1 }, w.clock.now);
  w.store.handle.prepare("UPDATE lead_thread SET closed_at = ? WHERE id = ?").run(w.clock.now.toISOString(), w.thread);
  const stale = await jsonPost(w.base, `/engine/chat/ask/${opened.id}/answer`, w.tokens.alex, { option: 0 });
  expect(stale.status).toBe(409);
  expect(((await stale.json()) as { said: string }).said).toMatch(/earlier conversation/);
  expect(messages()).toBe(after);
});
