import { inboxCaptureKey } from "../canvas-fixture.js";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { z } from "zod";
import { BrowserControlManager } from "../../src/browser-control.js";
import { ChatCore } from "../../src/chat-core.js";
import { derivePasskeyUserHandle } from "../../src/companion/webauthn.js";
import {
  engineContractDigest,
  leadChatSchema,
  stepCardsSchema,
  workRowsSchema,
} from "../../src/contracts/engine-api.js";
import { CredentialBroker } from "../../src/credential-broker.js";
import { localOwnerMayConfirm } from "../../src/local-owner.js";
import { withoutProtectedEnv } from "../../src/protected-storage.js";
import { saveTeamsCredentials, teamsIdentity } from "../../src/teams-api.js";
import { telegramHookSecret } from "../../src/telegram.js";
import { PhoneSession, PhoneSocket } from "../companion-phone.js";
import { assertionPayload, registrationPayload, simulatedPasskey } from "../webauthn-test-support.js";
import { callRpcWithError, createE2EWorld, createMockCdp, freePort, HttpSession, seedCanvasCache } from "./harness.js";

const PASS = "e2e-pairwise-12345";
const VIEWER_PASS = "viewer-pairwise-12345";

describe("Tier 3 — Cross-Feature Pairwise Combinations (P1–P20)", () => {
  const world = createE2EWorld();
  let relayUrl = "";
  let baseUrl = "";
  let srvStop: () => Promise<void>;
  let admin: HttpSession;
  let viewer: HttpSession;
  let readBearer = "";
  let opBin = "";
  let taskId = "";

  beforeAll(async () => {
    seedCanvasCache(world.home, world.repo);
    opBin = world.installFakeOp([
      { id: "itemapple12345", title: "Apple", vault: "Work", urls: ["https://apple.com"], username: "alex@example.com", password: "pw-pairwise-secret", otp: "123456" },
    ]);
    expect((await world.cli(["approver", "add", "owner", "--password", PASS, "--db", world.db, "--json"])).code).toBe(0);
    expect((await world.cli(["repos", "add", world.repo, "--json"])).code).toBe(0);
    const tok = await world.cli(["tokens", "create", "--as", "owner", "--name", "ro", "--access", "read", "--days", "30", "--password-stdin", "--db", world.db, "--json"], { input: `${PASS}\n` });
    readBearer = String(tok.json?.["token"]);

    const relay = await world.startRelay();
    relayUrl = relay.url;
    const phonePort = await freePort();
    const srv = await world.startServer({ phonePort, relayUrl });
    baseUrl = srv.baseUrl;
    srvStop = srv.stop;
    admin = new HttpSession(baseUrl);
    await admin.login("owner", PASS);

    const inv = await admin.postForm("/people/invite", { role: "viewer", token: PASS });
    const jm = /\/join\/([A-Za-z0-9_-]{16,64})/.exec(await inv.text());
    await fetch(`${baseUrl}/join/${jm![1]}`, {
      method: "POST",
      redirect: "manual",
      headers: { origin: baseUrl, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ name: "viewer1", password: VIEWER_PASS }),
    });
    viewer = new HttpSession(baseUrl);
    await viewer.login("viewer1", VIEWER_PASS);
  });

  afterAll(async () => { await world.cleanup(); });

  test("P1: Web Console × Engine API — POST /tasks/add updates GET /work/rows & GET /t/:id/steps", async () => {
    const add = await admin.postForm("/tasks/add", { title: "P1 Pairwise Task", repo: world.repo, "planning-policy": "choice", "plan-first": "1" });
    expect(add.status).toBe(303);
    taskId = (add.headers.get("location") ?? "").replace(/^\/t\//, "");
    const rows = workRowsSchema.parse((await admin.getJson("/work/rows")).data);
    expect(rows.rows.some(r => r.id === taskId && r.title === "P1 Pairwise Task")).toBe(true);
    stepCardsSchema.parse((await admin.getJson(`/t/${taskId}/steps`)).data);
  });

  test("P2: Web Console × Appearance — a saved theme holds across SSR views with zero amber", async () => {
    const app = await admin.postForm("/settings/appearance", { theme: "violet-index", scheme: "dark", interface: "glass", accent: "theme" });
    expect(app.status).toBe(303);
    for (const path of ["/", "/projects", "/flows", "/settings"]) {
      const html = await (await admin.get(path)).text();
      expect(html).toContain('data-accent="theme"');
      expect(html).toContain('data-theme="violet-index"');
      expect(html).toContain('data-scheme="dark"');
      expect(html).not.toMatch(/#ab6400|#ffca16|#fff4d5|--tr-warning/i);
    }
    expect((await admin.postForm("/settings/appearance", { theme: "system", scheme: "auto", interface: "glass", accent: "auto" })).status).toBe(303);
  });

  test("P3: Web Console × SSE Live Bus — /live emits change on POST /tasks/add", async () => {
    const ac = new AbortController();
    const sse = await fetch(`${baseUrl}/live?room=workspace`, { headers: { cookie: admin.cookie, accept: "text/event-stream", "x-toolroll-live": "1" }, signal: ac.signal });
    const reader = sse.body!.getReader();
    const dec = new TextDecoder();
    let seen = "";
    const readUntil = async (needle: string) => {
      const end = Date.now() + 6_000;
      while (!seen.includes(needle) && Date.now() < end) {
        const { value, done } = await reader.read();
        if (done) break;
        seen += dec.decode(value, { stream: true });
      }
    };
    await readUntil("event: hello");
    await admin.postForm("/tasks/add", { title: "P3 SSE Task", repo: world.repo, "planning-policy": "choice", "plan-first": "1" });
    await readUntil("event: change");
    expect(seen).toContain("event: change");
    ac.abort();
  });

  test("P4: CLI × HTTP Server — CLI task add shows in /work/rows; HTTP archive hides from CLI list", async () => {
    const cliAdd = await world.cli(["task", "add", "P4 CLI Task", "--repo", world.repo, "--db", world.db, "--json"]);
    expect(cliAdd.code).toBe(0);
    const tid = String((cliAdd.json?.["task"] as { id?: string } | undefined)?.id ?? cliAdd.json?.["id"]);
    const rows = workRowsSchema.parse((await admin.getJson("/work/rows")).data);
    expect(rows.rows.some(r => r.id === tid)).toBe(true);
    const arch = await admin.postForm(`/t/${tid}/archive`, { reason: "done" });
    expect(arch.status).toBe(303);
    const list = await world.cli(["task", "list", "--db", world.db, "--json"]);
    expect(JSON.stringify(list.json)).not.toContain(`"id":"${tid}"`);
  });

  test("P5: CLI × SQLite Persistence — ledger checkpoint & verify survive mutations", async () => {
    const cp = await world.cli(["ledger", "checkpoint", "--as", "owner", "--token", PASS, "--db", world.db, "--json"]);
    expect(cp.code).toBe(0);
    const v = await world.cli(["ledger", "verify", "--db", world.db, "--json"]);
    expect(v.code).toBe(0);
    expect(v.json).toMatchObject({ ok: true, chain: { ok: true } });
  });

  test("P6: HTTP Guards × Engine API — terminalKeyed & strict linkRedemption checks", async () => {
    expect((await admin.getJson(`/t/${taskId}/approval`)).status).toBe(403);
    const bad = await fetch(`${baseUrl}/login/once`, { method: "POST", headers: { origin: baseUrl, "content-type": "application/json", "x-toolroll-client": "terminal" }, body: JSON.stringify({ code: "A".repeat(43) }) });
    expect(bad.status).toBe(403);
  });

  test("P7: CSRF/Key Epoch × Server Restart — stale x-toolroll-key returns 409, /login/rekey recovers", async () => {
    const oldSession = new HttpSession(baseUrl);
    await oldSession.login("owner", PASS);
    await srvStop();

    const phonePort2 = await freePort();
    const srv2 = await world.startServer({ phonePort: phonePort2, relayUrl });
    baseUrl = srv2.baseUrl;
    srvStop = srv2.stop;

    // Re-point session to restarted server with stale key
    const stale = new HttpSession(baseUrl);
    stale.cookie = oldSession.cookie;
    stale.key = oldSession.key;
    stale.csrf = oldSession.csrf;
    for (let i = 0; i < 20; i++) {
      const p = await stale.getJson<{ projects: unknown[] }>("/engine/projects");
      if (p.status === 200 && p.data.projects.length > 0) break;
      await new Promise(r => setTimeout(r, 50)); // guard: bound polls until the project is listed
    }
    const refused = await stale.postForm("/tasks/add", { title: "After restart stale", repo: world.repo });
    expect(refused.status).toBe(409);

    // Rekey via /login/rekey issues fresh key for new epoch
    const rekey = await stale.postForm("/login/rekey", { token: PASS, return: "/" });
    expect(rekey.status).toBe(200);
    admin = new HttpSession(baseUrl);
    viewer = new HttpSession(baseUrl);
    await admin.login("owner", PASS);
    await viewer.login("viewer1", VIEWER_PASS);
  });

  test("P8: Auth Revocation × Companion Gate 1 — removing paired phone revokes Noise standing", async () => {
    const pairing = await world.pairPhone(admin, PASS, "relay", "Revoke Test iPhone");
    const phone = await pairing.connect();
    expect(await phone.call("device.hello")).toMatchObject({ ok: true });
    expect(await phone.call("work.rows")).toMatchObject({ ok: true });

    const rm = await admin.postForm("/settings/phone/remove", { device: pairing.paired.deviceId, password: PASS });
    expect(rm.status).toBe(303);
    // Subsequent RPC or reconnect is rejected
    const after = await phone.call("work.rows").catch(() => ({ ok: false, code: "standing_revoked" }));
    expect(after.ok).toBe(false);
    phone.wire.close();
  });

  test("P9 & P10: 4 Chat Channels × Lead Actions & Local-Owner Guard", async () => {
    expect((await world.cli(["bridge", "telegram", "token", "999999:ABCDEF1234567890abcdef1234567890abcd", "--db", world.db, "--json"])).code).toBe(0);
    const tgSecret = telegramHookSecret(world.stateDir, true)!;
    expect((await fetch(`${baseUrl}/hooks/telegram`, { method: "POST", headers: { "x-telegram-bot-api-secret-token": tgSecret }, body: JSON.stringify({ update_id: 777 }) })).status).toBe(200);

    const id = teamsIdentity("33333333-3333-3333-3333-333333333333", "44444444-4444-4444-4444-444444444444");
    saveTeamsCredentials(world.stateDir, { ...id, tenant: id.team!, secret: "teams-secret-value-123456" });
    expect((await fetch(`${baseUrl}/teams/messages`, { method: "POST", body: "{}" })).status).toBe(401);

    const mem = new DatabaseSync(":memory:");
    mem.exec("CREATE TABLE chat_meta (provider TEXT NOT NULL, installation TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL);");
    const slack = new ChatCore({ handle: mem } as unknown as ConstructorParameters<typeof ChatCore>[0], "slack");
    const discord = new ChatCore({ handle: mem } as unknown as ConstructorParameters<typeof ChatCore>[0], "discord");
    slack.prepare("INSERT INTO chat_meta VALUES (:provider, 'i', 'k', 's')").run();
    expect(discord.prepare("SELECT value FROM chat_meta WHERE provider = :provider").all()).toEqual([]);
    mem.close();

    expect(localOwnerMayConfirm("task")).toBe(true);
    expect(localOwnerMayConfirm("scope")).toBe(false);
  });

  test("P11 & P12: Agent Threads × RBAC × Persistence across server restart", async () => {
    expect((await admin.postForm("/settings/flexible", { enabled: "on", password: PASS })).status).toBe(303);
    expect((await fetch(`${baseUrl}/agents/live/threads`, { headers: { authorization: `Bearer ${readBearer}` } })).status).toBe(403);
    expect((await viewer.postForm("/agents/live/thread", { repo: world.repo, message: "blocked" })).status).toBe(403);

    await srvStop();
    const srv3 = await world.startServer({ phonePort: await freePort(), relayUrl });
    baseUrl = srv3.baseUrl;
    srvStop = srv3.stop;
    admin = new HttpSession(baseUrl);
    viewer = new HttpSession(baseUrl);
    await admin.login("owner", PASS);
    await viewer.login("viewer1", VIEWER_PASS);
    expect((await admin.getJson<{ on: boolean }>("/agents/live/threads")).data.on).toBe(true);
    expect((await world.cli(["thread", "list", "--as", "owner", "--token", PASS, "--db", world.db, "--json"])).code).toBe(0);
    expect((await admin.postForm("/settings/flexible", { enabled: "off", password: PASS })).status).toBe(303);
  });

  test("P13 & P14: Canvas v2 × Companion Noise+Relay × Web Console task visibility", async () => {
    const pairing = await world.pairPhone(admin, PASS, "relay", "Canvas Pair Phone");
    const phone = await pairing.connect();
    await phone.call("device.hello");
    const projs = await phone.call("canvas.projects") as { ok: true; result: { projects: Array<{ id: string }> } };
    const pid = projs.result.projects[0]!.id;
    const created = await phone.call("canvas.pin.create", { project: pid, screen: "app:ios/inbox", variant: "light", key: await inboxCaptureKey(phone, pid, "light"), x: 0.5, y: 0.5, body: "P13 Canvas Pin Task", createTask: true }) as { ok: true; result: { task: { id: string } } };
    expect(created.ok).toBe(true);
    const tid = created.result.task.id;
    const rows = workRowsSchema.parse((await admin.getJson("/work/rows")).data);
    expect(rows.rows.some(r => r.id === tid)).toBe(true);
    expect((await admin.get(`/t/${tid}`)).status).toBe(200);
    phone.wire.close();
  });

  test("P15 & P16: Browser v1 × Companion Noise + Protected Storage + 1Password Broker", async () => {
    const pairing = await world.pairPhone(admin, PASS, "direct", "Browser Pair Phone");
    const phone = await pairing.connect();
    await phone.call("device.hello");
    expect(await phone.call("browser.profiles")).toMatchObject({ ok: true });
    phone.wire.close();

    const cdp = createMockCdp("https://idmsa.apple.com");
    const mgr = new BrowserControlManager({ home: () => world.home, launchSession: async () => ({ transport: cdp.transport, closeProcess: () => {} }) });
    const broker = new CredentialBroker({ opPath: () => opBin });
    const s = await mgr.openSession({ profile: "work", url: "https://idmsa.apple.com" });
    mgr.setTakeover(s.id, true);
    await expect(mgr.actBatch(s.id, [{ op: "click", ref: "e3" }], "agent")).rejects.toMatchObject({ code: "takeover_active" });
    const res = await mgr.fillCredential(s.id, "itemapple12345", "password", broker, "human");
    expect(res).toEqual({ ok: true, filled: "password", origin: "https://idmsa.apple.com" });
    expect(withoutProtectedEnv({ OP_SESSION_1: "secret", KEEP: "ok" })).toEqual({ KEEP: "ok" });
    mgr.closeAll();
  });

  test("P17 & P18: Gate 2 Passkey + Reference Relay jti replay refusal", async () => {
    const pairing = await world.pairPhone(admin, PASS, "relay", "P17 Phone");
    const phone = await pairing.connect();
    await phone.call("device.hello");
    const begin = await phone.call("passkey.register.begin", {}) as { ok: true; result: { challenge: string } };
    const key = simulatedPasskey("p17-cred");
    expect(await phone.call("passkey.register.finish", { challenge: begin.result.challenge, ...registrationPayload(key, begin.result.challenge), label: "P17" })).toMatchObject({ ok: true });
    const userHandle = derivePasskeyUserHandle(pairing.qr.workspaceId, "owner");
    const ask = await phone.call("approval.challenge", { verb: "unlock" }) as { ok: true; result: { challenge: string } };
    expect(await phone.call("passkey.unlock", { challenge: ask.result.challenge, assertion: assertionPayload(key, ask.result.challenge, userHandle), idempotencyKey: randomUUID() })).toMatchObject({ ok: true });
    expect(await phone.call("task.accept", {
      task: taskId, runId: 1, receiptDigest: "0".repeat(64),
      publish: true, useFreshSession: true, idempotencyKey: randomUUID(),
    })).toEqual({ ok: false, code: "passkey_step_up_required" });
    expect(await callRpcWithError(phone, "task.land", {
      task: taskId, key: "0".repeat(16), useFreshSession: true, idempotencyKey: randomUUID(),
    })).toMatchObject({ ok: false, code: "invalid_params", message: expect.stringMatching(/challenge is required/i) });
    phone.wire.close();

    // Replay same device relay token jti against Reference Relay -> 401 token_invalid
    const tok = PhoneSession.token(pairing.paired);
    const s1 = await PhoneSocket.open(`ws://127.0.0.1:${new URL(relayUrl).port}/v1/connect`, tok);
    s1.close();
    await expect(PhoneSocket.open(`ws://127.0.0.1:${new URL(relayUrl).port}/v1/connect`, tok)).rejects.toThrow(/refused 401/);
  });

  test("P19 & P20: Companion Chat & work.rows × Engine Contracts parity", async () => {
    const pairing = await world.pairPhone(admin, PASS, "direct", "P19 Phone");
    const phone = await pairing.connect();
    await phone.call("device.hello");

    const phoneChatReadSchema = z.object({
      v: z.literal(1),
      key: z.string(),
      thread: z.object({ kind: z.enum(["lead", "task"]) }),
      leadName: z.string(),
      canSend: z.boolean(),
      problem: z.string().nullable(),
      busy: z.boolean(),
      earlier: z.boolean(),
      messages: z.array(z.object({ id: z.number().int(), role: z.enum(["operator", "assistant"]), text: z.string() })),
    });
    const httpChat = leadChatSchema.parse((await admin.getJson("/engine/chat")).data);
    const rpcChat = await phone.call("chat.read", { thread: { kind: "lead" } }) as { ok: true; result: unknown };
    expect(rpcChat.ok).toBe(true);
    const parsedChat = phoneChatReadSchema.parse(rpcChat.result);
    expect(parsedChat.leadName).toBe(httpChat.leadName);
    expect(parsedChat.busy).toBe(httpChat.busy);
    expect(parsedChat.messages.map(m => m.id)).toEqual(httpChat.messages.map(m => m.id));

    const httpRows = workRowsSchema.parse((await admin.getJson("/work/rows")).data);
    const rpcRows = await phone.call("work.rows", {}) as { ok: true; result: unknown };
    expect(rpcRows.ok).toBe(true);
    const parsedRpc = workRowsSchema.parse(rpcRows.result);
    expect(parsedRpc.rows.map(r => r.id)).toEqual(httpRows.rows.map(r => r.id));

    const hello = await admin.getJson<{ contract: string }>("/engine/hello");
    expect(hello.data.contract).toBe(engineContractDigest());
    phone.wire.close();
  });
});
