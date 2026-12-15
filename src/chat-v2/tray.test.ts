/**
 * The Needs-you tray (unified/chat-v2.md V2-B1): one projection of the one Needs-you engine. Home's figure and the
 * tray's are the same number; the lead's questions and proposals join it; a question's answer goes through the send
 * door as the person's own message; "Save & next" keeps questions only.
 */
import { verifyApproverStanding } from "../principal.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { chatTraySchema, decideDeckSchema } from "../contracts/engine-api.js";
import { buildDecideDeck } from "../decide-deck.js";
import { homeView } from "../server/home.js";
import { LEAD_ASK_OTHER, openStore } from "../store.js";
import { projectName } from "../project.js";
import { jsonPost, trayWorld, type TrayWorld } from "../../test/chat-tray-world.js";
import { seedWireWorld, WIRE_NOW } from "../../test/wire-world.js";
import { trayOf } from "./tray.js";

let w: TrayWorld;
beforeAll(async () => { w = await trayWorld(); }, 60_000);
afterAll(async () => { await w.close(); });

const read = async (query = "", cookie = w.cookies.alex) => {
  const res = await fetch(`${w.base}/engine/chat/tray${query}`, { headers: { cookie, accept: "application/json" } });
  return { status: res.status, body: res.status === 200 ? chatTraySchema.parse(await res.json()) : await res.json() as { error?: string } };
};

describe("GET /engine/chat/tray", () => {
  test("lists the deck's items with the lead's open question and pending proposal, counts as Home counts, and narrows to a thread", async () => {
    const deckRes = await fetch(`${w.base}/engine/decide/deck`, { headers: { cookie: w.cookies.alex, accept: "application/json" } });
    const deck = decideDeckSchema.parse(await deckRes.json());
    const tray = await read();
    expect(tray.status).toBe(200);
    if (tray.status !== 200) return;
    const body = tray.body as ReturnType<typeof chatTraySchema.parse>;
    expect(body.counts.needsYou).toBe(deck.needsYouCount);
    expect(body.items.filter(one => one.card !== null).map(one => one.id)).toEqual(deck.cards.filter(card => card.source === "needs-you").map(card => `card:${card.id}`));
    const ask = body.items.find(one => one.id === `ask:${w.turn}`);
    expect(ask).toMatchObject({ authority: "question", title: "Ship with two failing checks, or wait?", options: ["Ship now", "Wait for green", LEAD_ASK_OTHER], saveable: true, route: `/engine/chat/ask/${w.turn}/answer`, threadKey: `lead:${w.thread}`, href: "/chat", draft: null });
    const proposal = body.items.find(one => one.id === `proposal:${w.proposal}`);
    expect(proposal).toMatchObject({ authority: "approval", title: "Fix the two failing checks", saveable: false, route: null, project: w.repo });
    expect(body.counts).toMatchObject({ chat: 2, total: body.items.length });
    expect(body.counts.approvals).toBeGreaterThanOrEqual(1);
    expect(body.counts.questions).toBeGreaterThanOrEqual(1);

    const narrowed = await read(`?thread=${encodeURIComponent(`lead:${w.thread}`)}`);
    expect(narrowed.status).toBe(200);
    expect((narrowed.body as ReturnType<typeof chatTraySchema.parse>).items.map(one => one.id).sort()).toEqual([`ask:${w.turn}`, `proposal:${w.proposal}`]);
    expect((await read("?thread=room:1")).status).toBe(400);
    expect((await read("?thread=lead:1&thread=lead:2")).status).toBe(400);
    expect((await read("?page=2")).status).toBe(400);
  });

  test("a watch-only account reads no chat asks and may save nothing", async () => {
    const tray = await read("", w.cookies.vera);
    expect(tray.status).toBe(200);
    expect((tray.body as ReturnType<typeof chatTraySchema.parse>).counts.chat).toBe(0);
  });
});

describe("Save & next", () => {
  test("keeps one option or the person's words for a question, shows it in the tray, drops it on request; nothing else is saved", async () => {
    const need = `ask:${w.turn}`;
    expect((await jsonPost(w.base, "/engine/chat/tray/draft", w.tokens.alex, { need, payload: { option: 1 } })).status).toBe(200);
    let tray = await read();
    expect((tray.body as ReturnType<typeof chatTraySchema.parse>).items.find(one => one.id === need)?.draft).toMatchObject({ payload: { option: 1, text: null } });
    expect((await jsonPost(w.base, "/engine/chat/tray/draft", w.tokens.alex, { need, payload: { text: "Wait until pat is back" } })).status).toBe(200);
    tray = await read();
    expect((tray.body as ReturnType<typeof chatTraySchema.parse>).items.find(one => one.id === need)?.draft?.payload).toEqual({ option: null, text: "Wait until pat is back" });
    for (const bad of [{ option: 9 }, { option: "1" }, { text: "" }, { option: 1, text: "x" }, { approve: true }, "yes", null]) {
      const res = await jsonPost(w.base, "/engine/chat/tray/draft", w.tokens.alex, { need, payload: bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    expect((await jsonPost(w.base, "/engine/chat/tray/draft", w.tokens.alex, { need: "ask:999", payload: { option: 0 } })).status).toBe(404);
    expect((await jsonPost(w.base, "/engine/chat/tray/draft", w.tokens.alex, { need, payload: { option: 0 }, flush: true })).status).toBe(400);
    expect((await jsonPost(w.base, "/engine/chat/tray/draft/remove", w.tokens.alex, { need })).status).toBe(200);
    tray = await read();
    expect((tray.body as ReturnType<typeof chatTraySchema.parse>).items.find(one => one.id === need)?.draft).toBeNull();
    // A saved answer whose question is gone is named stale, never flushed.
    w.store.handle.prepare("INSERT INTO tray_draft (account, need_id, payload_json, updated_at, expires_at) VALUES ('alex', 'ask:424242', '{\"option\":0}', ?, ?)").run(w.clock.now.toISOString(), new Date(w.clock.now.getTime() + 3_600_000).toISOString());
    tray = await read();
    expect((tray.body as ReturnType<typeof chatTraySchema.parse>).staleDrafts).toEqual(["ask:424242"]);
  });
});

describe("POST /engine/chat/ask/:turn/answer and /dismiss", () => {
  test("the asked person's option becomes their own message through the send door; the question is then answered and its draft spent", async () => {
    expect((await jsonPost(w.base, "/engine/chat/tray/draft", w.tokens.alex, { need: `ask:${w.turn}`, payload: { option: 0 } })).status).toBe(200);
    const before = w.store.listLeadMessages(w.thread, 50).filter(one => one.role === "operator").length;
    const res = await jsonPost(w.base, `/engine/chat/ask/${w.turn}/answer`, w.tokens.alex, { option: 0 });
    expect(res.status).toBe(202);
    const messages = w.store.listLeadMessages(w.thread, 50).filter(one => one.role === "operator");
    expect(messages.length).toBe(before + 1);
    expect(messages.at(-1)).toMatchObject({ role: "operator", text: "Ship now" });
    expect(w.store.leadAskState(w.turn, w.clock.now).state).toBe("answered");
    expect(w.store.handle.prepare("SELECT COUNT(*) AS n FROM tray_draft WHERE need_id = ?").get(`ask:${w.turn}`)!["n"]).toBe(0);
    const again = await jsonPost(w.base, `/engine/chat/ask/${w.turn}/answer`, w.tokens.alex, { option: 1 });
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ ok: false, said: "This question was already answered." });
    expect((await read()).body).toMatchObject({ counts: { chat: 1 } });
  });

  test("a dismissal leaves the tray without a word to the lead, and is the asked person's alone", async () => {
    // A second question in a fresh turn.
    const session = w.store.activeLeadSession("alex")!.id;
    const alex = verifyApproverStanding(w.store, "alex", 1, [w.repo], "personal");
    if (!alex.ok) throw new Error("verify");
    const opened = w.store.openLeadTurn({ approver: "alex", principal: alex.who, session, thread: w.thread, credentialKey: w.store.getLeadSession(session)!.credentialKey, provider: "anthropic-api", reservedMicrousd: 500, dailyTurns: 50, weeklyCeilingMicrousd: 25_000_000, deadlineMs: 60_000 }, w.clock.now);
    if (!opened.ok) throw new Error(opened.reason);
    const begun = w.store.startLeadTurn(opened.id, w.clock.now);
    if (!begun.ok) throw new Error("start");
    w.store.appendLeadMessage({ thread: w.thread, turn: opened.id, role: "assistant", text: "Also: keep the old API one more release?" }, w.clock.now);
    w.store.recordLeadAsk({ turn: opened.id, thread: w.thread, question: "Keep the old API one more release?", options: ["Yes", "No"] }, w.clock.now);
    w.store.finalizeLeadTurn(opened.id, begun.generation, { state: "answered", settledMicrousd: 1, unknownSpend: false, tokensIn: 1, tokensOut: 1 }, w.clock.now);
    expect((await read()).body).toMatchObject({ counts: { chat: 2 } });
    const before = w.store.listLeadMessages(w.thread, 50).filter(one => one.role === "operator").length;
    expect((await jsonPost(w.base, `/engine/chat/ask/${opened.id}/dismiss`, w.tokens.pat, {})).status).toBe(404);
    expect((await jsonPost(w.base, `/engine/chat/ask/${opened.id}/dismiss`, w.tokens.alex, { why: "later" })).status).toBe(400);
    expect((await jsonPost(w.base, `/engine/chat/ask/${opened.id}/dismiss`, w.tokens.alex, {})).status).toBe(200);
    expect(w.store.listLeadMessages(w.thread, 50).filter(one => one.role === "operator").length).toBe(before);
    expect(w.store.leadAskState(opened.id, w.clock.now).state).toBe("open");
    expect(w.store.handle.prepare("SELECT kind, ref, thread_key, dismissed_by FROM decision_anchor WHERE kind = 'lead_ask'").all()).toEqual([{ kind: "lead_ask", ref: String(opened.id), thread_key: `lead:${w.thread}`, dismissed_by: "alex" }]);
    expect((await read()).body).toMatchObject({ counts: { chat: 1 } });
  });
});

describe("one Needs-you engine", () => {
  test("on the wire world, Home's Needs-you figure, the deck's and the tray's are one number", () => {
    const dir = mkdtempSync(join(tmpdir(), "so-tray-wire-"));
    const store = openStore(join(dir, "orders.db"));
    try {
      const world = seedWireWorld(store, dir, { tasks: 60 });
      const projects = world.repos.map(path => ({ path, name: projectName(path) }));
      const access = { principal: "operator" as const, repos: null, includeUnplaced: true, viewer: "alex" };
      const home = homeView({ store, now: WIRE_NOW, access, evidenceRoot: world.evidenceRoot, project: null, projects, chat: false, canAnswer: true, closedDoor: () => null });
      const deck = buildDecideDeck({ store, now: WIRE_NOW, evidenceRoot: world.evidenceRoot, project: null, projects, surface: "web",
        viewer: { name: "alex", role: "approver", via: "cookie", localOwner: false, freshAt: null, repos: null, includeUnscoped: true } });
      const tray = trayOf({ store, now: WIRE_NOW, deck, project: null, viewer: { name: "alex", role: "approver", access: null, repos: null, includeUnscoped: true, visible: () => true } });
      const needs = home.counts.find(one => one.key === "needs")!.value;
      expect(needs).toBeGreaterThan(0);
      expect(deck.needsYouCount).toBe(needs);
      expect(tray.counts.needsYou).toBe(needs);
      expect(tray.items.filter(one => one.card !== null)).toHaveLength(deck.cards.filter(card => card.source === "needs-you").length);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
