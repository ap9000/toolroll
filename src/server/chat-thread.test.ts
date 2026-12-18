/** GET /engine/chat/thread/<key> and POST …/read (chat-thread.ts, chat-v2.md V2-A2): one page of a thread as the wire sends
 * it (messages with the console's blocks, the lead's cards and files; the pin; decisions), cursors that page, the
 * person's aliases, admission by the store's records, and a read mark that only moves forward. */
import { request as httpRequest } from "node:http";
import { brotliDecompressSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { chatThreadSchema } from "../contracts/engine-api.js";
import { credentialKeyOf } from "../converse.js";
import { verifyApproverStanding } from "../principal.js";
import { hashPassword } from "../scope.js";
import { LEAD_FOLLOW_MESSAGE } from "../store.js";
import { threadWindowExtras } from "./chat-thread.js";
import { jsonPost, trayWorld, type TrayWorld } from "../../test/chat-tray-world.js";
import { workspaceOf } from "../../test/serve-kit.js";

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

describe("SSR conversation older cursor, extras admission parity, and thread compression", () => {
  test("SSR /chat carries older and extras matching GET /engine/chat/thread, and never leaks another project's extras to a restricted-project account", async () => {
    // Give alex > 20 messages so `older` is non-null, plus an aside beside the pin and decision already on w.thread.
    const baseMs = w.clock.now.getTime();
    for (let i = 0; i < 22; i++) {
      w.store.appendLeadMessage({ thread: w.thread, turn: null, role: i % 2 === 0 ? "operator" : "assistant", text: `Alex history line ${i + 1}` }, new Date(baseMs - (25 - i) * 60_000));
    }
    const alexAsideAt = new Date(baseMs + 1_000).toISOString();
    w.store.handle.prepare("INSERT INTO thread_aside (thread_key, account, text, reply_to_key, origin, created_at) VALUES (?, 'alex', 'Alex private aside', NULL, 'console', ?)").run(`lead:${w.thread}`, alexAsideAt);

    const alexApi = await read(`lead:${w.thread}`, "?limit=20", { cookie: w.cookies.alex });
    expect(alexApi.status).toBe(200);
    const alexWin = alexApi.body as ReturnType<typeof chatThreadSchema.parse>;
    expect(alexWin.older).not.toBeNull();
    const alexExpectedExtras = alexWin.items.filter(one => one.kind !== "message");
    expect(alexExpectedExtras.map(one => one.kind)).toEqual(expect.arrayContaining(["aside", "pin", "decision"]));

    const alexHtml = await (await fetch(`${w.base}/chat`, { headers: { cookie: w.cookies.alex, accept: "text/html" } })).text();
    const alexWs = workspaceOf(alexHtml);
    expect(alexWs.conversation?.older).not.toBeNull();
    expect(alexWs.conversation?.extras).toEqual(alexExpectedExtras);
    // SSR's older cursor aligns with the 20 SSR-displayed messages so Show earlier returns strictly earlier items with zero overlap.
    const alexSsrKeys = new Set([
      ...alexWs.conversation!.messages.map(one => `lm:${one.id}`),
      ...(alexWs.conversation!.extras ?? []).map(one => one.key),
    ]);
    const alexEarlier = await read(`lead:${w.thread}`, `?limit=40&before=${encodeURIComponent(alexWs.conversation!.older!)}`, { cookie: w.cookies.alex });
    expect(alexEarlier.status).toBe(200);
    const alexEarlierWin = alexEarlier.body as ReturnType<typeof chatThreadSchema.parse>;
    expect(alexEarlierWin.items.length).toBe(4);
    expect(alexEarlierWin.items.filter(one => alexSsrKeys.has(one.key))).toEqual([]);
    expect(alexEarlierWin.older).toBeNull();

    // Restricted-project account (`rio`, limited strictly to `w.repo`, NEVER `w.scoped.repoB`), admitted to /chat via a team lead on `w.repo`.
    const repoB = w.scoped!.repoB;
    const invite = w.store.mintInvite("approver", "alex", w.clock.now, undefined, [w.repo]);
    expect(w.store.admitInviteAttempt(invite.token, w.clock.now)).not.toBeNull();
    expect(w.store.consumeInviteAndCreateAccount({ tokenValue: invite.token, name: "rio", credentialHash: hashPassword("pw-rio-12345") }, w.clock.now).ok).toBe(true);
    expect(w.store.accountOf("rio")?.projects).toEqual([w.repo]);
    const nowIso = w.clock.now.toISOString();
    w.store.handle.prepare("INSERT INTO team_lead (id, name, instructions, status, created_by, created_at) VALUES ('tl-a', 'Lead A', '', 'active', 'alex', ?)").run(nowIso);
    w.store.handle.prepare("INSERT INTO team_lead_project (lead, project) VALUES ('tl-a', ?)").run(w.repo);
    w.store.handle.prepare("INSERT INTO team_lead_member (lead, account, role, active) VALUES ('tl-a', 'rio', 'contributor', 1)").run();

    const rioVerified = verifyApproverStanding(w.store, "rio", 1, [w.repo, repoB], "personal");
    if (!rioVerified.ok) throw new Error("rio standing");
    const credentialKey = credentialKeyOf("anthropic-api", "sk-ant-test-key");
    const rioSession = w.store.mintLeadSession({ approver: "rio", approverGeneration: 1, credentialKey, ceilingMicrousd: 10_000_000, ceilingDigest: rioVerified.who.ceilingDigest, termsDigest: "r".repeat(64) }, w.clock.now);
    const rioThread = w.store.openLeadThread("rio", rioVerified.who, w.clock.now).thread.id;
    const rioTurn = w.store.openLeadTurn({ approver: "rio", session: rioSession, thread: rioThread, credentialKey, provider: "anthropic-api", principal: rioVerified.who, reservedMicrousd: 100, dailyTurns: 50, weeklyCeilingMicrousd: 25_000_000, deadlineMs: 60_000 }, w.clock.now);
    if (!rioTurn.ok) throw new Error(`rio turn: ${rioTurn.reason}`);
    const rioStarted = w.store.startLeadTurn(rioTurn.id, w.clock.now);
    if (!rioStarted.ok) throw new Error("rio turn start");
    w.store.appendLeadMessage({ thread: rioThread, turn: rioTurn.id, role: "assistant", text: "Repo A status ready." }, w.clock.now);
    const propA = w.store.draftLeadProposal({ thread: rioThread, turn: rioTurn.id, kind: "task", payload: { title: "Ship repoA feature", repo: w.repo }, ceilingDigest: rioVerified.who.ceilingDigest }, w.clock.now);
    w.store.promoteLeadProposals(rioTurn.id);
    w.store.finalizeLeadTurn(rioTurn.id, rioStarted.generation, { state: "answered", settledMicrousd: 50, unknownSpend: false, tokensIn: 10, tokensOut: 10 }, w.clock.now);

    // Seed a proposal and a task decision in forbidden repoB (on alex's thread / repoB task), and anchor all three onto rio's thread.
    const alexSession = w.store.activeLeadSession("alex")!;
    const propB = w.store.draftLeadProposal({ thread: w.thread, turn: w.turn, kind: "task", payload: { title: "SECRET_REPO_B_PROPOSAL", repo: repoB }, ceilingDigest: alexSession.ceilingDigest }, w.clock.now);
    w.store.promoteLeadProposals(w.turn);
    w.store.createTask({ id: "t-secret-b", title: "Secret B task" }, w.clock.now);
    const refB = w.store.refFor("built-in", "t-secret-b", "ours").id;
    w.store.placeTask(refB, repoB);
    const runB = w.store.startRun({ taskRef: refB, leaseId: "l-secret-b", runner: "r1", branch: "so/t-secret-b", worktree: "/w/t-secret-b", route: { routeDigest: "legacy", phase: "build", provider: "claude", model: null, chosen: "legacy" }, now: w.clock.now });
    const decB = w.store.saveDecision({ run: runB, urgency: "blocking", recap: "secret", question: "SECRET_REPO_B_DECISION", options: [{ id: "a", label: "Yes", consequence: "c", reversible: true }], recommendation: "a" }, w.clock.now);

    const tPlus = (ms: number) => new Date(baseMs + ms).toISOString();
    w.store.handle.prepare("INSERT INTO thread_pin (thread_key, pin_kind, lead, text, revision, created_at, refreshed_at) VALUES (?, 'status', NULL, 'Rio repoA pin', 1, ?, ?)").run(`lead:${rioThread}`, tPlus(2_000), tPlus(2_000));
    w.store.handle.prepare("INSERT INTO thread_aside (thread_key, account, text, reply_to_key, origin, created_at) VALUES (?, 'rio', 'Rio repoA aside', NULL, 'console', ?)").run(`lead:${rioThread}`, tPlus(3_000));
    w.store.handle.prepare("INSERT INTO decision_anchor (kind, ref, thread_key, under_message_key, created_at) VALUES ('proposal', ?, ?, NULL, ?)").run(String(propA), `lead:${rioThread}`, tPlus(4_000));
    w.store.handle.prepare("INSERT INTO decision_anchor (kind, ref, thread_key, under_message_key, created_at) VALUES ('proposal', ?, ?, NULL, ?)").run(String(propB), `lead:${rioThread}`, tPlus(5_000));
    w.store.handle.prepare("INSERT INTO decision_anchor (kind, ref, thread_key, under_message_key, created_at) VALUES ('decision', ?, ?, NULL, ?)").run(String(decB), `lead:${rioThread}`, tPlus(6_000));

    const rioLogin = await fetch(`${w.base}/login`, { method: "POST", body: new URLSearchParams({ name: "rio", token: "pw-rio-12345" }), redirect: "manual" });
    expect(rioLogin.status).toBe(303);
    const rioCookie = (rioLogin.headers.get("set-cookie") ?? "").split(";")[0]!;

    const rioApi = await read(`lead:${rioThread}`, "?limit=20", { cookie: rioCookie });
    expect(rioApi.status).toBe(200);
    const rioWin = rioApi.body as ReturnType<typeof chatThreadSchema.parse>;
    const rioExpectedExtras = rioWin.items.filter(one => one.kind !== "message");
    expect(rioExpectedExtras.map(one => one.kind)).toEqual(["pin", "aside", "decision"]);

    const rioRes = await fetch(`${w.base}/chat`, { headers: { cookie: rioCookie, accept: "text/html" } });
    expect(rioRes.status).toBe(200);
    const rioHtml = await rioRes.text();
    const rioWs = workspaceOf(rioHtml);
    expect(rioWs.conversation?.older).toBe(rioWin.older);
    expect(rioWs.conversation?.extras).toEqual(rioExpectedExtras);
    for (const admitted of ["Rio repoA pin", "Rio repoA aside", "Ship repoA feature"]) {
      expect(rioHtml).toContain(admitted);
    }
    // Forbidden repoB extras and alex's thread extras MUST NOT appear anywhere in SSR HTML or workspace JSON.
    for (const forbidden of ["SECRET_REPO_B_PROPOSAL", "SECRET_REPO_B_DECISION", "Alex private aside", "Shipping the totals fix"]) {
      expect(rioHtml).not.toContain(forbidden);
      expect(JSON.stringify(rioWs)).not.toContain(forbidden);
    }

    // GET /engine/chat/thread compresses responses >= 1 KB when the caller accepts brotli.
    const raw = await new Promise<{ status: number; encoding: string | undefined; vary: string | undefined; body: Buffer }>((resolve, reject) => {
      const req = httpRequest(`${w.base}/engine/chat/thread/${encodeURIComponent(`lead:${w.thread}`)}?limit=20`, {
        headers: { cookie: w.cookies.alex, accept: "application/json", "accept-encoding": "br" },
      }, res => {
        const chunks: Buffer[] = [];
        res.on("data", c => chunks.push(c as Buffer));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, encoding: res.headers["content-encoding"], vary: res.headers["vary"], body: Buffer.concat(chunks) }));
      });
      req.on("error", reject);
      req.end();
    });
    expect(raw.status).toBe(200);
    expect(raw.encoding).toBe("br");
    expect(raw.vary).toContain("Accept-Encoding");
    expect(chatThreadSchema.parse(JSON.parse(brotliDecompressSync(raw.body).toString("utf8"))).older).toBe(alexWin.older);
  });

  test("SSR message window and older cursor never strand the oldest visible message across internal automatic-update rows or out-of-order timestamps", async () => {
    // Give pat a clean personal lead thread so we can control the exact message count at the 20-item page boundary.
    const patVerified = verifyApproverStanding(w.store, "pat", 1, [w.repo, w.scoped!.repoB], "personal");
    if (!patVerified.ok) throw new Error("pat standing");
    const credentialKey = credentialKeyOf("anthropic-api", "sk-ant-test-key");
    const patSession = w.store.mintLeadSession({ approver: "pat", approverGeneration: 1, credentialKey, ceilingMicrousd: 10_000_000, ceilingDigest: patVerified.who.ceilingDigest, termsDigest: "p".repeat(64) }, w.clock.now);
    const patThread = w.store.openLeadThread("pat", patVerified.who.ceilingDigest, w.clock.now).thread.id;
    const patLogin = await fetch(`${w.base}/login`, { method: "POST", body: new URLSearchParams({ name: "pat", token: "pw-pat-12345" }), redirect: "manual" });
    expect(patLogin.status).toBe(303);
    const patCookie = (patLogin.headers.get("set-cookie") ?? "").split(";")[0]!;

    const reachableFromSsr = async (): Promise<{
      ssrIds: number[];
      ssrExtras: string[];
      older: string | null;
      pages: string[][];
      allIds: Set<number>;
      allExtraKeys: Set<string>;
    }> => {
      const html = await (await fetch(`${w.base}/chat`, { headers: { cookie: patCookie, accept: "text/html" } })).text();
      const conv = workspaceOf(html).conversation!;
      const ssrIds = conv.messages.map(one => one.id);
      const ssrExtras = (conv.extras ?? []).map(one => one.key);
      expect(new Set(ssrIds).size, "SSR message ids must be unique").toBe(ssrIds.length);
      expect(new Set(ssrExtras).size, "SSR extra keys must be unique").toBe(ssrExtras.length);
      const seenKeys = new Set<string>([...ssrIds.map(id => `lm:${id}`), ...ssrExtras]);
      const allIds = new Set<number>(ssrIds);
      const allExtraKeys = new Set<string>(ssrExtras);
      const pages: string[][] = [];
      let cursor = conv.older ?? null;
      for (let guard = 0; guard < 10 && cursor !== null; guard++) {
        const page = await read(`lead:${patThread}`, `?limit=40&before=${encodeURIComponent(cursor)}`, { cookie: patCookie });
        expect(page.status).toBe(200);
        const win = page.body as ReturnType<typeof chatThreadSchema.parse>;
        const pageKeys = win.items.map(one => one.key);
        expect(new Set(pageKeys).size, `earlier page ${guard + 1} keys must be unique`).toBe(pageKeys.length);
        const overlaps = pageKeys.filter(key => seenKeys.has(key));
        expect(overlaps, `earlier page ${guard + 1} must be disjoint from SSR and prior pages`).toEqual([]);
        const unseen = pageKeys.filter(key => !seenKeys.has(key));
        expect(unseen.length, `advertised earlier page ${guard + 1} must add unseen items`).toBeGreaterThan(0);
        pages.push(pageKeys);
        for (const item of win.items) {
          seenKeys.add(item.key);
          if (item.kind === "message" && item.key.startsWith("lm:")) allIds.add(Number(item.key.slice(3)));
          else allExtraKeys.add(item.key);
        }
        cursor = win.older;
      }
      expect(cursor, "pagination should terminate within guard").toBeNull();
      return { ssrIds, ssrExtras, older: conv.older ?? null, pages, allIds, allExtraKeys };
    };

    // 1. Exact M2 boundary: 21 stored lead_message rows in chronological order, including 1 internal Automatic update
    // operator request (20 visible messages total). The oldest visible message (#1) must be shown or reachable via older.
    const t0 = w.clock.now.getTime();
    const visibleIds: number[] = [];
    for (let i = 1; i <= 10; i++) {
      visibleIds.push(w.store.appendLeadMessage({ thread: patThread, turn: null, role: i % 2 === 1 ? "operator" : "assistant", text: `Pat msg #${i}` }, new Date(t0 + i * 1_000)));
    }
    const autoTurn = w.store.openLeadTurn({ approver: "pat", session: patSession, thread: patThread, credentialKey, provider: "anthropic-api", principal: patVerified.who, reservedMicrousd: 100, dailyTurns: 50, weeklyCeilingMicrousd: 25_000_000, deadlineMs: 60_000 }, new Date(t0 + 11_000));
    if (!autoTurn.ok) throw new Error(`autoTurn: ${autoTurn.reason}`);
    const autoStarted = w.store.startLeadTurn(autoTurn.id, new Date(t0 + 11_000));
    if (!autoStarted.ok) throw new Error("autoTurn start");
    const internalId = w.store.appendLeadMessage({ thread: patThread, turn: autoTurn.id, role: "operator", text: LEAD_FOLLOW_MESSAGE, activity: "Automatic update" }, new Date(t0 + 11_000));
    visibleIds.push(w.store.appendLeadMessage({ thread: patThread, turn: autoTurn.id, role: "assistant", text: "Automatic update reply", activity: "Automatic update · 1 task" }, new Date(t0 + 12_000)));
    w.store.finalizeLeadTurn(autoTurn.id, autoStarted.generation, { state: "answered", settledMicrousd: 10, unknownSpend: false, tokensIn: 10, tokensOut: 10 }, new Date(t0 + 12_000));
    for (let i = 13; i <= 21; i++) {
      visibleIds.push(w.store.appendLeadMessage({ thread: patThread, turn: null, role: i % 2 === 1 ? "operator" : "assistant", text: `Pat msg #${i}` }, new Date(t0 + i * 1_000)));
    }
    expect(visibleIds).toHaveLength(20);

    const at21 = await reachableFromSsr();
    expect(at21.older).toBeNull();
    expect(at21.allIds.has(internalId)).toBe(false);
    expect([...at21.allIds].sort((a, b) => a - b)).toEqual(visibleIds);

    // 1b. Codex M2 overlap case (a): 20 visible messages + a newer pin (21 timeline items total).
    // SSR shows all 20 messages and the pin, so `older` MUST be null (no redundant Show earlier button).
    const newerPinAt = new Date(t0 + 21_500).toISOString();
    const newerPinId = Number(w.store.handle.prepare(
      "INSERT INTO thread_pin (thread_key, pin_kind, lead, text, revision, created_at, refreshed_at) VALUES (?, 'status', NULL, 'Newer status pin', 1, ?, ?)",
    ).run(`lead:${patThread}`, newerPinAt, newerPinAt).lastInsertRowid);
    const at20WithPin = await reachableFromSsr();
    expect(at20WithPin.older, "20 visible messages + 1 newer pin must not advertise Show earlier").toBeNull();
    expect(at20WithPin.pages).toEqual([]);
    expect(at20WithPin.ssrExtras).toContain(`pin:${newerPinId}`);
    expect([...at20WithPin.allIds].sort((a, b) => a - b)).toEqual(visibleIds);

    // 2. 22 stored rows (21 visible + 1 internal + 1 newer pin): Show earlier must return only the 1 older message with zero overlap.
    visibleIds.push(w.store.appendLeadMessage({ thread: patThread, turn: null, role: "assistant", text: "Pat msg #22" }, new Date(t0 + 22_000)));
    const at22 = await reachableFromSsr();
    expect(at22.older).not.toBeNull();
    expect(at22.allIds.has(internalId)).toBe(false);
    expect([...at22.allIds].sort((a, b) => a - b)).toEqual(visibleIds);
    expect(at22.allExtraKeys.has(`pin:${newerPinId}`)).toBe(true);

    // 3. Out-of-order timestamps: a newer-id row with an earlier timestamp must not strand a newer-timestamp message.
    const backdatedId = w.store.appendLeadMessage({ thread: patThread, turn: null, role: "operator", text: "Backdated note" }, new Date(t0 + 500));
    visibleIds.push(backdatedId);
    const withBackdated = await reachableFromSsr();
    expect([...withBackdated.allIds].sort((a, b) => a - b)).toEqual([...visibleIds].sort((a, b) => a - b));

    // 4. Direct boundary guard: if displayedMessages stops newer than readTimeline's window, older anchors to the
    // oldest displayed message and strictly earlier extras defer to Show earlier so neither messages nor extras drop.
    w.store.handle.prepare("DELETE FROM thread_pin WHERE thread_key = ?").run(`lead:${patThread}`);
    const patDisplayed = w.store.listVisibleLeadMessages(patThread, 5).filter(m => m.id !== internalId);
    const oldestDisplayed = patDisplayed[0]!;
    const earlierPinAt = new Date(Date.parse(oldestDisplayed.createdAt) - 500).toISOString();
    w.store.handle.prepare("INSERT INTO thread_pin (thread_key, pin_kind, lead, text, revision, created_at, refreshed_at) VALUES (?, 'status', NULL, 'Earlier pin before displayed', 1, ?, ?)").run(`lead:${patThread}`, earlierPinAt, earlierPinAt);
    const guarded = threadWindowExtras(w.store, { name: "pat", generation: 1 }, `lead:${patThread}`, { enrolled: [w.repo, w.scoped!.repoB] }, 20, patDisplayed);
    expect(guarded.older).not.toBeNull();
    expect(guarded.extras.some(one => one.kind === "pin" && one.text === "Earlier pin before displayed")).toBe(false);
    const earlierPage = await read(`lead:${patThread}`, `?limit=40&before=${encodeURIComponent(guarded.older!)}`, { cookie: patCookie });
    expect(earlierPage.status).toBe(200);
    const earlierItems = (earlierPage.body as ReturnType<typeof chatThreadSchema.parse>).items;
    expect(earlierItems.some(one => one.kind === "pin" && one.text === "Earlier pin before displayed")).toBe(true);
    expect(earlierItems.some(one => one.kind === "message" && one.key === `lm:${visibleIds[0]}`)).toBe(true);

    // 5. Codex M2 overlap case (b) + intervening extras: 60 visible messages + newer pin + newer aside + intervening
    // extras between #41 and #43 (displaced out of readTimeline(limit=20)) + a strictly older aside before #41.
    // Every page must be strictly disjoint, every earlier page must add unseen items, and intervening extras must stay in SSR.
    w.store.handle.prepare("DELETE FROM thread_pin WHERE thread_key = ?").run(`lead:${patThread}`);
    for (let i = 23; i <= 60; i++) {
      visibleIds.push(w.store.appendLeadMessage({ thread: patThread, turn: null, role: i % 2 === 1 ? "operator" : "assistant", text: `Pat msg #${i}` }, new Date(t0 + i * 1_000)));
    }
    expect(visibleIds).toHaveLength(60);
    // Oldest of the 20 SSR messages is msg #41 (t0 + 41_000); msg #42 is at t0 + 42_000; msg #40 is at t0 + 40_000.
    const latestPinAt = new Date(t0 + 58_500).toISOString();
    const latestPinId = Number(w.store.handle.prepare(
      "INSERT INTO thread_pin (thread_key, pin_kind, lead, text, revision, created_at, refreshed_at) VALUES (?, 'status', NULL, 'Latest status pin', 2, ?, ?)",
    ).run(`lead:${patThread}`, latestPinAt, latestPinAt).lastInsertRowid);
    const latestAsideAt = new Date(t0 + 59_500).toISOString();
    const latestAsideId = Number(w.store.handle.prepare(
      "INSERT INTO thread_aside (thread_key, account, text, reply_to_key, origin, created_at) VALUES (?, 'pat', 'Latest aside', NULL, 'console', ?)",
    ).run(`lead:${patThread}`, latestAsideAt).lastInsertRowid);
    const interveningPinAt = new Date(t0 + 41_500).toISOString();
    const interveningPinId = Number(w.store.handle.prepare(
      "INSERT INTO thread_pin (thread_key, pin_kind, lead, text, revision, created_at, refreshed_at) VALUES (?, 'digest', NULL, 'Intervening digest pin between 41 and 42', 1, ?, ?)",
    ).run(`lead:${patThread}`, interveningPinAt, interveningPinAt).lastInsertRowid);
    const interveningAsideAt = new Date(t0 + 42_500).toISOString();
    const interveningAsideId = Number(w.store.handle.prepare(
      "INSERT INTO thread_aside (thread_key, account, text, reply_to_key, origin, created_at) VALUES (?, 'pat', 'Intervening aside between 42 and 43', NULL, 'console', ?)",
    ).run(`lead:${patThread}`, interveningAsideAt).lastInsertRowid);
    const olderAsideAt = new Date(t0 + 40_500).toISOString();
    const olderAsideId = Number(w.store.handle.prepare(
      "INSERT INTO thread_aside (thread_key, account, text, reply_to_key, origin, created_at) VALUES (?, 'pat', 'Older aside before 41', NULL, 'console', ?)",
    ).run(`lead:${patThread}`, olderAsideAt).lastInsertRowid);

    const at60 = await reachableFromSsr();
    expect(at60.ssrIds).toHaveLength(20);
    expect(at60.older).not.toBeNull();
    expect(at60.pages.length).toBeGreaterThanOrEqual(1);
    expect(at60.ssrExtras).toEqual([`pin:${interveningPinId}`, `aside:${interveningAsideId}`, `pin:${latestPinId}`, `aside:${latestAsideId}`]);
    expect(at60.ssrExtras).not.toContain(`aside:${olderAsideId}`);
    expect(at60.allExtraKeys.has(`aside:${olderAsideId}`)).toBe(true);
    expect([...at60.allIds].sort((a, b) => a - b)).toEqual([...visibleIds].sort((a, b) => a - b));
  });
});
