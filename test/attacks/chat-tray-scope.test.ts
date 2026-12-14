/**
 * The Needs-you tray's project scope (security review of V2-B1, two findings):
 *  1. Answering or dismissing the lead's question in a project the caller cannot reach now, as a narrowed person or
 *     through a token limited to another project: refused at the route and again in the handler, nothing sent, nothing
 *     written. The ask routes are admitted exactly as /engine/chat/send is.
 *  2. The tray lists an ask only where the deck would list its project: a project the console does not manage is
 *     invisible, a narrowed person sees no ask from a project outside their access, and an unscoped (central) ask is
 *     dropped when unscoped items are; Home's figure and the tray's stay one number.
 */
import { afterAll, beforeAll, expect, test } from "vitest";
import { mintApiToken } from "../../src/api-tokens.js";
import { jsonPost, trayWorld, type TrayWorld } from "../chat-tray-world.js";

let w: TrayWorld;
beforeAll(async () => { w = await trayWorld({ scoped: true }); }, 60_000);
afterAll(async () => { await w.close(); });

const token = (account: string, projects: string[] | null) => {
  const minted = mintApiToken();
  w.store.createApiToken({ id: minted.id, account, name: `t-${Math.random()}`, secretHash: minted.hash, access: "act", expiresAt: new Date(Date.now() + 86_400_000).toISOString(), by: account, projects }, w.clock.now);
  return minted.token;
};
const tray = async (auth: { cookie?: string; token?: string }, query = "") => {
  const headers: Record<string, string> = { accept: "application/json" };
  if (auth.cookie) headers["cookie"] = auth.cookie;
  if (auth.token) headers["authorization"] = `Bearer ${auth.token}`;
  const res = await fetch(`${w.base}/engine/chat/tray${query}`, { headers });
  const text = await res.text();
  const body = text.startsWith("{") ? JSON.parse(text) as { items: { id: string; project: string | null }[]; counts: { needsYou: number; chat: number } } : { items: [], counts: { needsYou: -1, chat: -1 } };
  return { status: res.status, body, text };
};
const operatorMessages = (thread: number) => w.store.listLeadMessages(thread, 100).filter(one => one.role === "operator").length;
const askThread = (turn: number) => w.store.leadAsk(turn)!.thread;

test("the tray never lists an ask from a project the console does not manage, for a cookie or a token", async () => {
  const { askB, askC, repoB, repoC } = w.scoped!;
  const full = await tray({ cookie: w.cookies.alex });
  expect(full.status).toBe(200);
  const ids = full.body.items.map(one => one.id);
  expect(ids).toContain(`ask:${w.turn}`);
  expect(ids).toContain(`ask:${askB}`);
  expect(ids).not.toContain(`ask:${askC}`);
  expect(full.body.items.map(one => one.project)).not.toContain(repoC);
  expect(JSON.stringify(full.body)).not.toContain("Archive the C exports");
  // A token limited to project A reads as the deck does: it names its project, or it is refused; project B's ask and the
  // unscoped central ask are outside it either way, and none of their words come back.
  const limitedToken = token("alex", [w.repo]);
  const unnamed = await tray({ token: limitedToken });
  expect([200, 403]).toContain(unnamed.status);
  expect(unnamed.body.items.map(one => one.id)).not.toContain(`ask:${askB}`);
  expect(unnamed.body.items.map(one => one.id)).not.toContain(`ask:${w.turn}`);
  expect(unnamed.text).not.toContain("Retry the B webhooks");
  const limited = await tray({ token: limitedToken }, `?project=${encodeURIComponent(w.repo)}`);
  expect(limited.status).toBe(200);
  expect(limited.body.items.map(one => one.id)).not.toContain(`ask:${askB}`);
  expect(limited.body.items.map(one => one.id)).not.toContain(`ask:${w.turn}`);
  expect(limited.body.items.map(one => one.project)).not.toContain(repoB);
  expect(limited.text).not.toContain("Retry the B webhooks");
});

test("a token limited to another project cannot answer or dismiss the question, and nothing is sent or written", async () => {
  const { askB } = w.scoped!;
  const limited = token("alex", [w.repo]);
  const before = operatorMessages(askThread(askB));
  for (const [path, body] of [[`/engine/chat/ask/${askB}/answer`, { option: 0 }], [`/engine/chat/ask/${askB}/dismiss`, {}]] as const) {
    const res = await jsonPost(w.base, path, limited, body);
    expect(res.status, path).toBe(403);
  }
  expect(operatorMessages(askThread(askB))).toBe(before);
  expect(w.store.handle.prepare("SELECT COUNT(*) AS n FROM decision_anchor").get()!["n"]).toBe(0);
  expect(w.store.leadAskState(askB, w.clock.now).state).toBe("open");
});

test("a person narrowed to another project after the question was asked sees no such ask and cannot answer or dismiss it; Home and the tray still agree", async () => {
  const { askB, repoB } = w.scoped!;
  expect(w.store.setAccountProjects("alex", [w.repo], "pat", w.clock.now)).toEqual({ ok: true });
  // Narrowing re-keys the account: sign in again, mint again.
  const login = await fetch(`${w.base}/login`, { method: "POST", body: new URLSearchParams({ name: "alex", token: "pw-alex-1234" }), redirect: "manual" });
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
  const narrowed = await tray({ cookie });
  expect(narrowed.status).toBe(200);
  expect(narrowed.body.items.map(one => one.id)).not.toContain(`ask:${askB}`);
  expect(narrowed.body.items.map(one => one.id)).not.toContain(`ask:${w.turn}`);
  expect(narrowed.body.items.map(one => one.project)).not.toContain(repoB);
  expect(narrowed.body.items.every(one => one.project === w.repo || one.id.startsWith("card:"))).toBe(true);
  const deck = await fetch(`${w.base}/engine/decide/deck`, { headers: { cookie, accept: "application/json" } });
  expect(((await deck.json()) as { needsYouCount: number }).needsYouCount).toBe(narrowed.body.counts.needsYou);
  const fresh = token("alex", null);
  const before = operatorMessages(askThread(askB));
  for (const [path, body] of [[`/engine/chat/ask/${askB}/answer`, { option: 0 }], [`/engine/chat/ask/${askB}/dismiss`, {}]] as const) {
    const res = await jsonPost(w.base, path, fresh, body);
    expect(res.status, path).toBe(403);
  }
  expect(operatorMessages(askThread(askB))).toBe(before);
  expect(w.store.handle.prepare("SELECT COUNT(*) AS n FROM decision_anchor").get()!["n"]).toBe(0);
});
