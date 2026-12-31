/**
 * Track P3a: Unified Lead Chat Attachments (`POST /chat/attachments`), `attachmentIds` on `POST /chat` and
 * `POST /engine/chat/send` (cookie + bearer), and the idle-turn attachment delivery bug fix (real `<messageId>.<n>`
 * handles, `chat_attachment` rows bound to message+thread, image + DATA passed to Lead, and `get_attachment` tool).
 */
import { crewSweep } from "../../test/crew.js";
import { Crew } from "../crew/board.js";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mintApiToken } from "../api-tokens.js";
import { credentialKeyOf } from "../converse.js";
import { verifyApproverStanding } from "../principal.js";
import { addApprover } from "../scope.js";
import { leadCrewCall } from "../crew/lead.js";
import { createDecisionServer } from "../serve.js";
import { openStore, type Store } from "../store.js";

const T0 = new Date("2026-11-29T12:00:00.000Z");

const chunk = (type: string, body: Buffer): Buffer => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  return Buffer.concat([length, Buffer.from(type, "latin1"), body, Buffer.alloc(4)]);
};
const pngBytes = (): Buffer => {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(8, 0);
  ihdr.writeUInt32BE(8, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", Buffer.alloc(24, 7)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
};

let dir: string;
let repo: string;
let store: Store;
let server: Server;
let base: string;
let cookie: string;
let csrf: string;
let alexToken: string;
let actToken: string;
let viewerToken: string;
const llmBodies: Record<string, unknown>[] = [];
let llmResponder: (body: Record<string, unknown>, call: number) => Record<string, unknown>;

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
  if (!match?.[1]) throw new Error("could not find csrf token in /chat html");
  return { cookie: c, csrf: match[1] };
}

beforeEach(async () => {
  llmBodies.length = 0;
  llmResponder = () => ({
    type: "message",
    content: [{ type: "text", text: "Received your attachments." }],
    usage: { input_tokens: 20, output_tokens: 10 },
  });
  dir = realpathSync(mkdtempSync(join(tmpdir(), "so-chat-att-http-")));
  repo = join(dir, "repo");
  mkdirSync(repo);
  mkdirSync(join(dir, "evidence"));
  store = openStore(join(dir, "state.db"));
  const alex = addApprover(store, "alex", T0);
  if (!alex.ok) throw new Error("alex");
  alexToken = alex.token;
  const vera = addApprover(store, "vera", T0, { name: "alex", token: alex.token });
  if (!vera.ok) throw new Error("vera");
  store.handle.prepare("UPDATE approver SET role = 'viewer' WHERE name = 'vera'").run();

  const mintedAct = mintApiToken();
  store.createApiToken({
    id: mintedAct.id,
    account: "alex",
    name: "act",
    secretHash: mintedAct.hash,
    access: "act",
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    by: "alex",
  }, new Date());
  actToken = mintedAct.token;

  const mintedViewer = mintApiToken();
  store.createApiToken({
    id: mintedViewer.id,
    account: "vera",
    name: "viewer-act",
    secretHash: mintedViewer.hash,
    access: "act",
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    by: "alex",
  }, new Date());
  viewerToken = mintedViewer.token;

  // Enable direct Anthropic API chat using a fake fetcher so no real network call happens.
  store.setChatConfig({
    provider: "anthropic-api",
    model: "claude-sonnet-5",
    dailyTurns: 50,
    weeklyCeilingMicrousd: 25_000_000,
    priceInMicrousd: 3,
    priceOutMicrousd: 15,
  }, "alex", T0);

  let call = 0;
  server = createDecisionServer({
    store,
    evidenceRoot: join(dir, "evidence"),
    repos: [repo],
    clock: () => new Date(),
    chatEnv: { ANTHROPIC_API_KEY: "sk-ant-test-key" },
    chatFetcher: (async (_url: string | URL | Request, init?: RequestInit) => {
      call += 1;
      const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      llmBodies.push(parsed);
      const reply = llmResponder(parsed, call);
      return new Response(JSON.stringify(reply), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch,
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  base = `http://127.0.0.1:${addr.port}`;
  const logged = await loginWithCsrf("alex", alex.token);
  cookie = logged.cookie;
  csrf = logged.csrf;
  // Open an idle Lead conversation session for alex (no running turn).
  const standing = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repo]);
  if (!standing.ok) throw new Error("standing");
  store.mintLeadSession({
    approver: "alex",
    approverGeneration: standing.who.generation,
    credentialKey: credentialKeyOf("anthropic-api", "sk-ant-test-key"),
    ceilingMicrousd: 10_000_000,
    ceilingDigest: standing.who.ceilingDigest,
    termsDigest: "t".repeat(64),
  }, new Date());
});

afterEach(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test("Mac crew chat requires the signed-in owner and replays a lost send receipt", async () => {
  const task = "search";
  for (const id of [task, "results"]) {
    store.createTask({ id, title: "Check " + id }, T0);
    store.placeTask(store.lookupRef(id)!.id, repo, {}, T0);
  }
  const { sweep, thread } = crewSweep(store, repo, [task, "results"], T0);
  const headers = { cookie, "x-csrf-token": csrf };
  const call = (method: string, params: object, auth: Record<string,string> = headers) =>
    fetch(base + "/engine/chat/crew", { method:"POST", headers:{ origin: base, "content-type":"application/json", ...auth },
      body: JSON.stringify({ method: "crew.board." + method, params }) });
  const configure = { sweep, enabled: true, idempotencyKey: "78fa7251-b3f3-4f69-869d-141923867aff" };
  expect((await call("configure", configure, { cookie })).ok).toBe(false);
  expect((await call("configure", configure, { authorization: "Bearer " + actToken })).ok).toBe(false);
  const { board } = await (await call("configure", configure)).json() as { board: number };
  expect(await (await call("list", {thread})).json()).toMatchObject({ jobs:[{board, enabled:true, finished:false}] });
  const message = { board, body:"Does empty search work?", kind:"question", idempotencyKey:"a14cdd42-f219-45ad-8f74-e1103f7f563a" };
  const sent = await (await call("post", message)).json() as { id:number };
  expect(await (await call("post", message)).json()).toMatchObject({ id: sent.id, replayed:true });
  expect((await call("post", { ...message, body: "Different" })).ok).toBe(false);
  expect(await (await call("read",{ board })).json()).toMatchObject({ posts:[{ id:sent.id, body:message.body }] });

  // The Lead's own change reads as one line on Mac and web, and turning it off there ends its button.
  const standing = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repo], "personal");
  if (!standing.ok) throw new Error(standing.reason);
  const { id: session, credentialKey } = store.activeLeadSession("alex")!;
  const turn = store.openLeadTurn({ principal: standing.who, approver: "alex", session, thread, credentialKey, reservedMicrousd: 0, dailyTurns: 100, weeklyCeilingMicrousd: 10_000_000, deadlineMs: 60_000 }, new Date());
  if (!turn.ok) throw new Error(turn.reason);
  const started = store.startLeadTurn(turn.id, new Date());
  if (!started.ok) throw new Error("start");
  const lead = (on: boolean) => leadCrewCall(store, standing.who, thread, turn.id, "key", { change: { job: `sweep:${sweep}`, on } }, new Date(), text => text, { message: on ? "Turn on crew chat" : "Turn off crew chat", own: true, ownWords: true });
  expect(lead(false)).toMatchObject({ ok: true });
  store.finalizeLeadTurn(turn.id, started.generation, { state: "answered", settledMicrousd: 0, tokensIn: 0, tokensOut: 0, message: { text: "Done.", activity: "" } }, new Date());
  const lines = async () => (await (await fetch(base + "/engine/chat", { headers: { cookie } })).json() as { messages: { cards: { said: string; crew?: object }[] }[] }).messages.flatMap(one => one.cards.map(card => [card.said, card.crew]));
  expect(await lines()).toEqual([["Turned off crew chat.", { board, on: false }]]);
  expect((await call("configure", { board, enabled: true, idempotencyKey: "0b1b9b7e-54d8-4f0e-8d8c-4c2f7f3f1a10" })).ok).toBe(true);
  expect(await lines()).toEqual([["Turned off crew chat.", { board }]]);

  // Someone else's crew and one that never existed answer alike, and neither read nor write reaches it.
  const bea = addApprover(store, "bea", new Date(), { name:"alex", token:alexToken });
  if (!bea.ok) throw new Error("bea");
  const other = await loginWithCsrf("bea", bea.token), hers = { cookie: other.cookie, "x-csrf-token": other.csrf };
  const key = "c4f1f0f4-52f7-4d0e-9d5b-0b7a2c1d9e33", fields = { body:"Hello", kind:"question", idempotencyKey:key };
  for (const [method, mine, missing] of [
    ["read", { board }, { board:board+90 }], ["thread", { board, thread:sent.id }, { board:board+90, thread:sent.id }], ["spend", { board }, { board:board+90 }],
    ["post", { board, ...fields }, { board:board+90, ...fields }], ["reply", { board, replyTo:sent.id, ...fields }, { board:board+90, replyTo:sent.id, ...fields }],
    ["resolve", { board, post:sent.id, path:"a.ts", body:"Hello", idempotencyKey:key }, { board:board+90, post:sent.id, path:"a.ts", body:"Hello", idempotencyKey:key }],
    ["configure", { board, enabled:false, idempotencyKey:key }, { board:board+90, enabled:false, idempotencyKey:key }],
    ["configure", { sweep, enabled:false, idempotencyKey:key }, { sweep:sweep+90, enabled:false, idempotencyKey:key }], ["list", { thread }, { thread:thread+90 }],
  ] as const) {
    const [a, b] = [await call(method, mine, hers), await call(method, missing, hers)];
    expect([a.status, await a.text()], method).toEqual([b.status, await b.text()]);
    expect(a.status, method).toBe(403);
  }
  expect(await (await call("list", {thread})).json()).toMatchObject({ jobs:[{board, enabled:true}] });
  store.handle.prepare("UPDATE approver SET role = 'viewer' WHERE name = 'alex'").run();
  for (const [method, params] of [["read",{ board }],["post",{ board, ...fields }]] as const) expect((await call(method, params)).ok).toBe(false);
});

describe("POST /chat/attachments validation and auth", () => {
  test("accepts PNG and Markdown on cookie (with x-csrf-token) and bearer act, rejects SVG, secrets, viewers, and missing CSRF", async () => {
    // Missing CSRF on cookie -> 403
    const noCsrf = await fetch(`${base}/chat/attachments`, {
      method: "POST",
      headers: { cookie, origin: base, "content-type": "application/json" },
      body: JSON.stringify({ filename: "notes.md", mime: "text/markdown", dataBase64: Buffer.from("# Hi\n").toString("base64") }),
    });
    expect(noCsrf.status).toBe(403);

    // Cookie + x-csrf-token -> 200
    const pngRes = await fetch(`${base}/chat/attachments`, {
      method: "POST",
      headers: { cookie, origin: base, "x-csrf-token": csrf, "content-type": "application/json" },
      body: JSON.stringify({ filename: "../bad/shot.png", mime: "image/png", dataBase64: pngBytes().toString("base64") }),
    });
    expect(pngRes.status).toBe(200);
    const pngJson = await pngRes.json() as { ok: boolean; attachment: { id: string; filename: string; mime: string; bytes: number } };
    expect(pngJson.ok).toBe(true);
    expect(pngJson.attachment.id).toMatch(/^[a-f0-9]{32}$/);
    expect(pngJson.attachment.mime).toBe("image/png");
    expect(pngJson.attachment.filename).not.toContain("..");

    // Bearer act -> 200
    const mdRes = await fetch(`${base}/chat/attachments`, {
      method: "POST",
      headers: { authorization: `Bearer ${actToken}`, "content-type": "application/json" },
      body: JSON.stringify({ filename: "spec.md", mime: "text/markdown", dataBase64: Buffer.from("# Spec\nDetails here.\n").toString("base64") }),
    });
    expect(mdRes.status).toBe(200);
    expect(await mdRes.json()).toMatchObject({ ok: true, attachment: { filename: "spec.md", mime: "text/markdown" } });

    // SVG rejected -> 415
    const svgRes = await fetch(`${base}/chat/attachments`, {
      method: "POST",
      headers: { authorization: `Bearer ${actToken}`, "content-type": "application/json" },
      body: JSON.stringify({ filename: "x.svg", mime: "image/svg+xml", dataBase64: Buffer.from("<svg/>").toString("base64") }),
    });
    expect(svgRes.status).toBe(415);

    // Text with secret rejected -> 400
    const secretRes = await fetch(`${base}/chat/attachments`, {
      method: "POST",
      headers: { authorization: `Bearer ${actToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        filename: "env.txt",
        mime: "text/plain",
        dataBase64: Buffer.from("aws_access_key_id=AKIAIOSFODNN7EXAMPLE\naws_secret_access_key=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY\n").toString("base64"),
      }),
    });
    expect(secretRes.status).toBe(400);

    // Viewer refused -> 403
    const viewerRes = await fetch(`${base}/chat/attachments`, {
      method: "POST",
      headers: { authorization: `Bearer ${viewerToken}`, "content-type": "application/json" },
      body: JSON.stringify({ filename: "a.txt", mime: "text/plain", dataBase64: Buffer.from("hello").toString("base64") }),
    });
    expect(viewerRes.status).toBe(403);
  });
});

describe("Idle-turn Lead attachment delivery (POST /chat & POST /engine/chat/send)", () => {
  test("binds uploaded PNG + Markdown attachments on an IDLE turn via POST /chat, delivers real <messageId>.<n> handle, and resolves get_attachment", async () => {
    const upPng = await (await fetch(`${base}/chat/attachments`, {
      method: "POST",
      headers: { cookie, origin: base, "x-csrf-token": csrf, "content-type": "application/json" },
      body: JSON.stringify({ filename: "screen.png", mime: "image/png", dataBase64: pngBytes().toString("base64") }),
    })).json() as { attachment: { id: string } };
    const upMd = await (await fetch(`${base}/chat/attachments`, {
      method: "POST",
      headers: { cookie, origin: base, "x-csrf-token": csrf, "content-type": "application/json" },
      body: JSON.stringify({ filename: "summary.md", mime: "text/markdown", dataBase64: Buffer.from("# Summary\nLine two: 99\n").toString("base64") }),
    })).json() as { attachment: { id: string } };

    // Script the model to discover get_attachment via find_tools (call 1), read the document handle (call 2), then reply (call 3).
    let seenHandle: string | null = null;
    llmResponder = (body, call) => {
      if (call === 1) {
        const serialized = JSON.stringify(body);
        const m = serialized.match(/\\"file\\":\\"(\d+\.\d+)\\"/);
        seenHandle = m?.[1] ?? null;
        if (seenHandle) {
          return {
            type: "message",
            content: [{ type: "tool_use", id: "tool_find_1", name: "find_tools", input: { query: "attachment" } }],
            usage: { input_tokens: 20, output_tokens: 10 },
          };
        }
      }
      if (call === 2 && seenHandle) {
        return {
          type: "message",
          content: [{ type: "tool_use", id: "tool_att_1", name: "get_attachment", input: { file: seenHandle } }],
          usage: { input_tokens: 25, output_tokens: 10 },
        };
      }
      return {
        type: "message",
        content: [{ type: "text", text: "Read the screenshot and report." }],
        usage: { input_tokens: 30, output_tokens: 12 },
      };
    };

    // Lead is completely IDLE (no running turn, no existing thread). Send via POST /chat with attachmentIds.
    const sendRes = await fetch(`${base}/chat`, {
      method: "POST",
      headers: { cookie, origin: base, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        csrf,
        message: "Review these two files",
        attachmentIds: `${upPng.attachment.id},${upMd.attachment.id}`,
      }),
      redirect: "manual",
    });
    expect(sendRes.status).toBe(303);

    // Wait for the background Lead turn to complete (3 LLM round-trips: find_tools + get_attachment + final text).
    for (let i = 0; i < 150 && llmBodies.length < 3; i++) {
      await new Promise(resolve => setTimeout(resolve, 10)); // guard: bound polls for the model requests, 150 tries
    }
    expect(llmBodies.length).toBe(3);

    // 1. Both attachment rows transitioned from ready -> attached with the real message & thread id!
    const rows = store.handle.prepare("SELECT id, state, message, thread FROM chat_attachment WHERE id IN (?, ?) ORDER BY id")
      .all(upPng.attachment.id, upMd.attachment.id) as { id: string; state: string; message: number | null; thread: number | null }[];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.state).toBe("attached");
      expect(row.message).toBeTypeOf("number");
      expect(row.thread).toBeTypeOf("number");
    }
    expect(rows[0]!.message).toBe(rows[1]!.message);

    // 2. Call 1 to Lead contained BOTH the inline PNG image block AND the real `<messageId>.<n>` handle (never `pending.`).
    const firstPayload = JSON.stringify(llmBodies[0]);
    expect(firstPayload).toContain("image/png");
    expect(firstPayload).toContain("summary.md");
    expect(firstPayload).not.toContain('\\"file\\":\\"pending.');
    expect(seenHandle).toBe(`${rows[0]!.message}.2`);

    // 3. Call 3 to Lead contained the get_attachment tool result with the actual Markdown content!
    const thirdPayload = JSON.stringify(llmBodies[2]);
    expect(thirdPayload).toContain("Line two: 99");
  });

  test("a message to everyone runs at once on an idle Lead, reaches the crew with it, and is refused for a program's token", async () => {
    const { thread, sweep } = crewSweep(store, repo, [], T0), crew = new Crew(store);
    for (const id of ["ios", "mac"]) { store.createTask({ id, title: id }, T0); store.placeTask(store.lookupRef(id)!.id, repo, {}, T0); }
    const board = crew.register({ thread, owner: "alex", repo, tasks: ["ios", "mac"], sweep }, T0);
    crew.configure(board, true, T0);
    const send = (message: string, headers: Record<string, string>) => fetch(`${base}/engine/chat/send`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ message, crew: String(board) }) });
    expect((await send("From a program", { authorization: `Bearer ${actToken}` })).status).toBe(403);
    const sent = await send("Dark mode comes first.", { cookie, origin: base, "x-csrf-token": csrf });
    expect(sent.status).toBe(202);
    expect(await sent.json()).not.toHaveProperty("queued");
    const [message, ...more] = store.listLeadMessages(thread, 10).filter(one => one.role === "operator");
    expect([message!.text, more]).toEqual(["Dark mode comes first.", []]);
    expect(store.handle.prepare("SELECT body, json_extract(claim_state,'$.leadMessage') AS message FROM crew_post").all()).toEqual([{ body: "Dark mode comes first.", message: message!.id }]);
  });

  test("POST /engine/chat/send accepts JSON { message, attachmentIds } over bearer act (including attachment-only idle send)", async () => {
    const up = await (await fetch(`${base}/chat/attachments`, {
      method: "POST",
      headers: { authorization: `Bearer ${actToken}`, "content-type": "application/json" },
      body: JSON.stringify({ filename: "notes.txt", mime: "text/plain", dataBase64: Buffer.from("Important context line").toString("base64") }),
    })).json() as { attachment: { id: string } };

    // Attachment-only message on an idle Lead via bearer JSON POST /engine/chat/send
    const sendRes = await fetch(`${base}/engine/chat/send`, {
      method: "POST",
      headers: { authorization: `Bearer ${actToken}`, "content-type": "application/json" },
      body: JSON.stringify({ message: "", attachmentIds: [up.attachment.id] }),
    });
    expect(sendRes.status).toBe(202);
    const sendJson = await sendRes.json() as { ok: boolean; session: number; request: string };
    expect(sendJson.ok).toBe(true);
    expect(sendJson.session).toBeTypeOf("number");
    expect(sendJson.request).toMatch(/^[a-f0-9]{32}$/);

    for (let i = 0; i < 150 && llmBodies.length < 1; i++) {
      await new Promise(resolve => setTimeout(resolve, 10)); // guard: bound polls for the model requests, 150 tries
    }
    expect(llmBodies.length).toBe(1);
    const row = store.handle.prepare("SELECT state, message, thread FROM chat_attachment WHERE id = ?")
      .get(up.attachment.id) as { state: string; message: number | null; thread: number | null };
    expect(row.state).toBe("attached");
    expect(row.message).toBeTypeOf("number");
    expect(row.thread).toBeTypeOf("number");
    expect(JSON.stringify(llmBodies[0])).toContain(`\\"file\\":\\"${row.message}.1\\"`);
  });
});
