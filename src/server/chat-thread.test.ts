/** GET /engine/chat/thread/<key> and POST …/read (chat-thread.ts, chat-v2.md V2-A2): one page of a thread as the wire sends
 * it (messages with the console's blocks, the lead's cards and files; the pin; decisions), cursors that page, the
 * person's aliases, admission by the store's records, and a read mark that only moves forward. */
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { chatThreadSchema } from "../contracts/engine-api.js";
import { jsonPost, trayWorld, type TrayWorld } from "../../test/chat-tray-world.js";

let w: TrayWorld;
beforeAll(async () => { w = await trayWorld({ scoped: true }); }, 60_000);
afterAll(async () => { await w.close(); });

const read = async (key: string, query = "", auth: { cookie?: string; token?: string } = { cookie: w.cookies.alex }) => {
  const headers: Record<string, string> = { accept: "application/json" };
  if (auth.cookie) headers["cookie"] = auth.cookie;
  if (auth.token) headers["authorization"] = `Bearer ${auth.token}`;
  const res = await fetch(`${w.base}/engine/chat/thread/${encodeURIComponent(key)}${query}`, { headers });
  const json = await res.json() as unknown;
  return { status: res.status, body: res.status === 200 ? chatThreadSchema.parse(json) : json as { error: string } };
};

describe("GET /engine/chat/thread/<key>", () => {
  test("the owner's thread: messages with blocks, the lead's cards and the question under its message; a page's cursors round-trip", async () => {
    w.store.handle.prepare("INSERT INTO decision_anchor (kind, ref, thread_key, under_message_key, created_at) VALUES ('lead_ask', ?, ?, ?, ?)").run(String(w.turn), `lead:${w.thread}`, `lm:2`, w.clock.now.toISOString());
    w.store.handle.prepare("INSERT INTO thread_pin (thread_key, pin_kind, lead, text, revision, created_at, refreshed_at) VALUES (?, 'status', NULL, 'Shipping the totals fix', 2, ?, ?)").run(`lead:${w.thread}`, w.clock.now.toISOString(), w.clock.now.toISOString());
    const all = await read(`lead:${w.thread}`);
    expect(all.status).toBe(200);
    if (all.status !== 200) return;
    const body = all.body as ReturnType<typeof chatThreadSchema.parse>;
    expect(body).toMatchObject({ thread: `lead:${w.thread}`, threads: [`lead:${w.thread}`], role: "owner", older: null, newer: null, readMark: null });
    expect(body.items.map(one => one.kind)).toEqual(["message", "message", "pin", "decision"]);
    const [asked, reply, pin, decision] = body.items;
    expect(asked).toMatchObject({ kind: "message", key: "lm:1", sender: { kind: "person", name: "alex" }, blocks: [{ kind: "paragraph", lines: [[{ kind: "text", text: "Can we ship the totals fix tonight?" }]] }], cards: [], attachments: [] });
    expect(reply).toMatchObject({ kind: "message", key: "lm:2", sender: { kind: "lead" } });
    expect(reply?.kind === "message" ? reply.blocks[0]!.kind : null).toBe("paragraph");
    expect(reply?.kind === "message" ? reply.cards.map(card => [card.label, card.state]) : null).toEqual([["New task", "pending"]]);
    expect(pin).toMatchObject({ kind: "pin", pinKind: "status", revision: 2, text: "Shipping the totals fix", sender: { kind: "lead", name: body.leadName } });
    expect(decision).toMatchObject({ kind: "decision", decisionKind: "lead_ask", refId: String(w.turn), underMessageKey: "lm:2", question: "Ship with two failing checks, or wait?", options: ["Ship now", "Wait for green"], state: "open", href: null });
    // Pages: the newest one item, then the rest before it, then forward again.
    const last = await read(`lead:${w.thread}`, "?limit=1");
    expect(last.status === 200 && (last.body as ReturnType<typeof chatThreadSchema.parse>).items.map(one => one.key)).toEqual(["anchor:1"]);
    const olderCursor = last.status === 200 ? (last.body as ReturnType<typeof chatThreadSchema.parse>).older : null;
    expect(olderCursor).not.toBeNull();
    const before = await read(`lead:${w.thread}`, `?limit=2&before=${encodeURIComponent(olderCursor!)}`);
    expect(before.status === 200 && (before.body as ReturnType<typeof chatThreadSchema.parse>).items.map(one => one.key)).toEqual(["lm:2", "pin:1"]);
    const newer = before.status === 200 ? (before.body as ReturnType<typeof chatThreadSchema.parse>).newer : null;
    const after = await read(`lead:${w.thread}`, `?limit=5&after=${encodeURIComponent(newer!)}`);
    expect(after.status === 200 && (after.body as ReturnType<typeof chatThreadSchema.parse>).items.map(one => one.key)).toEqual(["anchor:1"]);
    // The person's own alias for a project thread reaches the same shape.
    const alias = await read(`project:${w.scoped!.repoB}`);
    expect(alias.status === 200 && (alias.body as ReturnType<typeof chatThreadSchema.parse>).items.map(one => one.kind === "message" ? [one.sender.kind, one.text] : one.kind)).toEqual([["lead", "Retry the B webhooks?"]]);
  });

  test("admission is the thread's: another approver, a stale cursor, a bad key or a bad query are refused, and a bearer token reads its owner's thread", async () => {
    expect(await read(`lead:${w.thread}`, "", { token: w.tokens.pat })).toMatchObject({ status: 404, body: { error: "thread" } });
    expect(await read(`lead:${w.thread}`, "", { token: w.tokens.alex })).toMatchObject({ status: 200 });
    expect(await read("room:1")).toMatchObject({ status: 404, body: { error: "thread" } });
    expect(await read(`lead:${w.thread}`, "?before=AAAA")).toMatchObject({ status: 400, body: { error: "request" } });
    expect(await read(`lead:${w.thread}`, "?limit=0")).toMatchObject({ status: 400 });
    expect(await read(`lead:${w.thread}`, "?page=2")).toMatchObject({ status: 400 });
    expect(await read(`lead:${w.thread}`, "", { cookie: w.cookies.vera })).toMatchObject({ status: 404 });
  });
});

describe("POST /engine/chat/thread/<key>/read", () => {
  test("marks where this person has read to, only forward, only their own thread, with one exact body", async () => {
    const at = w.clock.now.toISOString();
    const marked = await jsonPost(w.base, `/engine/chat/thread/${encodeURIComponent(`lead:${w.thread}`)}/read`, w.tokens.alex, { key: "lm:2", at });
    expect(marked.status).toBe(200);
    expect(await marked.json()).toEqual({ ok: true, readMark: { key: "lm:2", at } });
    expect((await read(`lead:${w.thread}`)).body).toMatchObject({ readMark: { key: "lm:2", at } });
    // Backwards never: an earlier mark leaves the newer one.
    const earlier = new Date(w.clock.now.getTime() - 60_000).toISOString();
    expect(await (await jsonPost(w.base, `/engine/chat/thread/${encodeURIComponent(`lead:${w.thread}`)}/read`, w.tokens.alex, { key: "lm:1", at: earlier })).json()).toEqual({ ok: true, readMark: { key: "lm:2", at } });
    for (const body of [{ key: "lm:2" }, { key: "lm:2", at: "yesterday" }, { key: "DROP", at }, { key: "lm:2", at, approve: true }, []]) {
      expect((await jsonPost(w.base, `/engine/chat/thread/${encodeURIComponent(`lead:${w.thread}`)}/read`, w.tokens.alex, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await jsonPost(w.base, `/engine/chat/thread/${encodeURIComponent(`lead:${w.thread}`)}/read`, w.tokens.pat, { key: "lm:2", at })).status).toBe(404);
    expect(w.store.handle.prepare("SELECT COUNT(*) AS n FROM thread_read").get()!["n"]).toBe(1);
  });
});
