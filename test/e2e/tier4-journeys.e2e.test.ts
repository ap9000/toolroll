import { inboxCaptureKey } from "../canvas-fixture.js";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { BrowserControlManager } from "../../src/browser-control.js";
import { ChatCore } from "../../src/chat-core.js";
import { derivePasskeyUserHandle } from "../../src/companion/webauthn.js";
import { flowViewSchema } from "../../src/contracts/console-api.js";
import {
  automationsSchema,
  engineContractDigest,
  helloSchema,
  leadChatSchema,
  stepCardsSchema,
  taskResultSchema,
  workRowsSchema,
} from "../../src/contracts/engine-api.js";
import { CredentialBroker } from "../../src/credential-broker.js";
import { saveTeamsCredentials, teamsIdentity } from "../../src/teams-api.js";
import { telegramHookSecret } from "../../src/telegram.js";
import { assertionPayload, registrationPayload, simulatedPasskey } from "../webauthn-test-support.js";
import { callRpcWithError, createE2EWorld, createMockCdp, freePort, HttpSession, seedCanvasCache } from "./harness.js";

const PASS = "e2e-journey-pass-12345";

describe("Tier 4 — Real-World Multi-Step Application Journeys (1–6)", () => {
  const worlds: Array<ReturnType<typeof createE2EWorld>> = [];
  const makeWorld = () => {
    const w = createE2EWorld();
    worlds.push(w);
    return w;
  };

  afterEach(async () => {
    while (worlds.length > 0) await worlds.pop()!.cleanup();
  });

  test("Journey 1: First-run onboarding (setupCode) -> /welcome SSR -> task creation -> Engine API & ledger verify", async () => {
    const w = makeWorld();
    const srv = await w.startServer();
    expect(srv.setupCode).toMatch(/^\d{6}$/);

    const hz = await fetch(`${srv.baseUrl}/healthz`);
    expect(hz.status).toBe(200);

    const s = new HttpSession(srv.baseUrl);
    const signed = await s.signup(srv.setupCode!, "founder", PASS);
    expect([200, 303]).toContain(signed.status);

    const welcomeHtml = await (await s.get("/welcome")).text();
    expect(welcomeHtml).toContain('id="standing-orders-workspace"');
    expect(welcomeHtml).not.toContain("<!--$!-->");
    expect(welcomeHtml).not.toMatch(/#ab6400|#ffca16|#fff4d5|--so-warning/i);

    const add = await s.postForm("/tasks/add", { title: "Ship onboarding flow", repo: w.repo, "planning-policy": "choice", "plan-first": "1" });
    expect(add.status).toBe(303);
    const tid = (add.headers.get("location") ?? "").replace(/^\/t\//, "");

    const rows = workRowsSchema.parse((await s.getJson("/work/rows")).data);
    expect(rows.rows.some(r => r.id === tid)).toBe(true);
    stepCardsSchema.parse((await s.getJson(`/t/${tid}/steps`)).data);
    taskResultSchema.parse((await s.getJson(`/t/${tid}/result`)).data);

    const verify = await w.cli(["ledger", "verify", "--db", w.db, "--json"]);
    expect(verify.code).toBe(0);
    expect(verify.json).toMatchObject({ ok: true, chain: { ok: true } });
  });

  test("Journey 2: Multi-channel ChatOps (Telegram, Teams, Slack, Discord) -> Lead view & SSE live updates", async () => {
    const w = makeWorld();
    expect((await w.cli(["approver", "add", "owner", "--password", PASS, "--db", w.db, "--json"])).code).toBe(0);
    expect((await w.cli(["repos", "add", w.repo, "--json"])).code).toBe(0);
    expect((await w.cli(["bridge", "telegram", "token", "111222333:ABCDEF1234567890abcdef1234567890abcd", "--db", w.db, "--json"])).code).toBe(0);
    const tgSecret = telegramHookSecret(w.stateDir, true)!;
    const teamsId = teamsIdentity("55555555-5555-5555-5555-555555555555", "66666666-6666-6666-6666-666666666666");
    saveTeamsCredentials(w.stateDir, { ...teamsId, tenant: teamsId.team!, secret: "teams-journey-secret-123" });

    const srv = await w.startServer();
    const s = new HttpSession(srv.baseUrl);
    await s.login("owner", PASS);

    // Inbound Telegram update + Teams JWT gate check + ChatCore provider isolation
    expect((await fetch(`${srv.baseUrl}/hooks/telegram`, {
      method: "POST",
      headers: { "x-telegram-bot-api-secret-token": tgSecret },
      body: JSON.stringify({ update_id: 5001, message: { message_id: 1, date: 1700000000, chat: { id: 10, type: "private" }, from: { id: 10, is_bot: false, first_name: "O" }, text: "status" } }),
    })).status).toBe(200);
    expect((await fetch(`${srv.baseUrl}/teams/messages`, { method: "POST", body: "{}" })).status).toBe(401);

    const mem = new DatabaseSync(":memory:");
    mem.exec("CREATE TABLE chat_meta (provider TEXT NOT NULL, installation TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL);");
    const slack = new ChatCore({ handle: mem } as unknown as ConstructorParameters<typeof ChatCore>[0], "slack");
    const discord = new ChatCore({ handle: mem } as unknown as ConstructorParameters<typeof ChatCore>[0], "discord");
    slack.prepare("INSERT INTO chat_meta VALUES (:provider, 'inst', 'room', 'r1')").run();
    expect(discord.prepare("SELECT * FROM chat_meta WHERE provider = :provider").all()).toHaveLength(0);
    mem.close();

    // SSE + Lead JSON
    const ac = new AbortController();
    const sse = await fetch(`${srv.baseUrl}/live?room=workspace`, { headers: { cookie: s.cookie, accept: "text/event-stream", "x-toolroll-live": "1" }, signal: ac.signal });
    const reader = sse.body!.getReader();
    const dec = new TextDecoder();
    let seen = "";
    while (!seen.includes("event: hello")) seen += dec.decode((await reader.read()).value, { stream: true });
    await s.postForm("/tasks/add", { title: "ChatOps follow-up", repo: w.repo, "planning-policy": "choice", "plan-first": "1" });
    while (!seen.includes("event: change")) seen += dec.decode((await reader.read()).value, { stream: true });
    expect(seen).toContain("event: change");
    ac.abort();

    leadChatSchema.parse((await s.getJson("/engine/chat")).data);
  });

  test("Journey 3: Paired Companion Noise_IKpsk2 + Reference Relay + Gate 1/2 Passkey + Canvas v2 Pin-to-Task", async () => {
    const w = makeWorld();
    seedCanvasCache(w.home, w.repo);
    expect((await w.cli(["approver", "add", "owner", "--password", PASS, "--db", w.db, "--json"])).code).toBe(0);
    expect((await w.cli(["repos", "add", w.repo, "--json"])).code).toBe(0);
    const relay = await w.startRelay();
    const srv = await w.startServer({ phonePort: await freePort(), relayUrl: relay.url });
    const s = new HttpSession(srv.baseUrl);
    await s.login("owner", PASS);

    const pairing = await w.pairPhone(s, PASS, "relay", "Journey3 iPhone");
    const phone = await pairing.connect();
    expect(await phone.call("device.hello")).toMatchObject({ ok: true });

    const projs = await phone.call("canvas.projects") as { ok: true; result: { projects: Array<{ id: string }> } };
    const pid = projs.result.projects[0]!.id;

    // Secret scan refusal
    expect(await phone.call("canvas.pin.create", { project: pid, screen: "app:ios/inbox", x: 0.5, y: 0.5, body: `sk-ant-api03-${"z".repeat(32)}` })).toMatchObject({ ok: false, code: "secret_refused" });

    // Clamped draft pin -> convert to task
    const pin = await phone.call("canvas.pin.create", { project: pid, screen: "app:ios/inbox", variant: "light", key: await inboxCaptureKey(phone, pid, "light"), x: -0.2, y: 1.5, body: "Polish header", createTask: false }) as { ok: true; result: { pin: { id: string } } };
    const onDisk = JSON.parse(readFileSync(join(w.repo, ".youi", "requests", `${pin.result.pin.id}.json`), "utf8")) as { canvas: { xFrac: number; yFrac: number } };
    expect(onDisk.canvas).toMatchObject({ xFrac: 0.02, yFrac: 0.98 });
    const filed = await phone.call("canvas.pin.task", { project: pid, pin: pin.result.pin.id }) as { ok: true; result: { task: { id: string } } };
    expect(filed.ok).toBe(true);

    // Enroll passkey + unlock lease + verify task.land never accepts lease
    const begin = await phone.call("passkey.register.begin", {}) as { ok: true; result: { challenge: string } };
    const key = simulatedPasskey("j3-key");
    expect(await phone.call("passkey.register.finish", { challenge: begin.result.challenge, ...registrationPayload(key, begin.result.challenge), label: "J3" })).toMatchObject({ ok: true });
    const userHandle = derivePasskeyUserHandle(pairing.qr.workspaceId, "owner");
    const unlock = await phone.call("approval.challenge", { verb: "unlock" }) as { ok: true; result: { challenge: string } };
    expect(await phone.call("passkey.unlock", { challenge: unlock.result.challenge, assertion: assertionPayload(key, unlock.result.challenge, userHandle), idempotencyKey: randomUUID() })).toMatchObject({ ok: true });
    expect(await phone.call("task.accept", {
      task: filed.result.task.id, runId: 1, receiptDigest: "0".repeat(64),
      publish: true, useFreshSession: true, idempotencyKey: randomUUID(),
    })).toEqual({ ok: false, code: "passkey_step_up_required" });
    expect(await callRpcWithError(phone, "task.land", {
      task: filed.result.task.id, key: "0".repeat(16), useFreshSession: true, idempotencyKey: randomUUID(),
    })).toMatchObject({ ok: false, code: "invalid_params", message: expect.stringMatching(/challenge is required/i) });
    phone.wire.close();
  });

  test("Journey 4: Shared Browser Control (browser.v1) + Host-Side 1Password Anti-Phishing & Takeover Lock", async () => {
    const w = makeWorld();
    const opBin = w.installFakeOp([
      { id: "itemapple12345", title: "Apple ID", vault: "Work", urls: ["https://apple.com", "https://idmsa.apple.com"], username: "alex@example.com", password: "j4-secret-never-serialized", otp: "654321" },
    ]);
    expect((await w.cli(["approver", "add", "owner", "--password", PASS, "--db", w.db, "--json"])).code).toBe(0);
    expect((await w.cli(["repos", "add", w.repo, "--json"])).code).toBe(0);
    const srv = await w.startServer({ phonePort: await freePort() });
    const s = new HttpSession(srv.baseUrl);
    await s.login("owner", PASS);
    const pairing = await w.pairPhone(s, PASS, "direct", "Journey4 iPhone");
    const phone = await pairing.connect();
    await phone.call("device.hello");
    expect(await phone.call("browser.profiles")).toMatchObject({ ok: true });
    phone.wire.close();

    const cdp = createMockCdp("https://idmsa.apple.com");
    const mgr = new BrowserControlManager({ home: () => w.home, launchSession: async () => ({ transport: cdp.transport, closeProcess: () => {} }) });
    const broker = new CredentialBroker({ opPath: () => opBin });
    const br = await mgr.openSession({ profile: "work", url: "https://idmsa.apple.com" });
    expect((await mgr.snapshot(br.id)).nodes[1]?.value).toBe("••••••");
    mgr.setTakeover(br.id, true, "Login");
    await expect(mgr.actBatch(br.id, [{ op: "click", ref: "e3" }], "agent")).rejects.toMatchObject({ code: "takeover_active" });
    const list = await broker.listMatching("https://idmsa.apple.com");
    expect(JSON.stringify(list)).not.toContain("j4-secret-never-serialized");
    expect(await mgr.fillCredential(br.id, "itemapple12345", "password", broker, "human")).toEqual({ ok: true, filled: "password", origin: "https://idmsa.apple.com" });

    // Phishing navigation -> origin_mismatch
    await mgr.humanInput(br.id, { kind: "navigate", url: "https://badapple.com" });
    await expect(mgr.fillCredential(br.id, "itemapple12345", "password", broker, "human")).rejects.toMatchObject({ code: "origin_mismatch" });
    mgr.setTakeover(br.id, false);
    expect((await mgr.actBatch(br.id, [{ op: "click", ref: "e3" }], "agent")).stepsRun).toBe(1);
    mgr.closeAll();
  });

  test("Journey 5: Agent Threads + CLI + Server Restart Persistence + Key Epoch 409/Rekey + Ledger Verify", async () => {
    const w = makeWorld();
    expect((await w.cli(["approver", "add", "owner", "--password", PASS, "--db", w.db, "--json"])).code).toBe(0);
    expect((await w.cli(["repos", "add", w.repo, "--json"])).code).toBe(0);

    const s1 = await w.startServer();
    const sess = new HttpSession(s1.baseUrl);
    await sess.login("owner", PASS);
    expect((await sess.postForm("/settings/flexible", { enabled: "on", password: PASS })).status).toBe(303);
    expect((await sess.postForm("/tasks/add", { title: "Before restart", repo: w.repo, "planning-policy": "choice", "plan-first": "1" })).status).toBe(303);
    await s1.stop();

    const s2 = await w.startServer();
    const stale = new HttpSession(s2.baseUrl);
    stale.cookie = sess.cookie;
    stale.key = sess.key;
    stale.csrf = sess.csrf;
    for (let i = 0; i < 20; i++) {
      const p = await stale.getJson<{ projects: unknown[] }>("/engine/projects");
      if (p.status === 200 && p.data.projects.length > 0) break;
      await new Promise(r => setTimeout(r, 50)); // guard: bound polls until the project is listed
    }
    expect((await stale.postForm("/tasks/add", { title: "Stale key post", repo: w.repo })).status).toBe(409);
    expect((await stale.postForm("/login/rekey", { token: PASS, return: "/" })).status).toBe(200);

    const fresh = new HttpSession(s2.baseUrl);
    await fresh.login("owner", PASS);
    expect((await fresh.getJson<{ on: boolean }>("/agents/live/threads")).data.on).toBe(true);
    expect((await w.cli(["thread", "list", "--as", "owner", "--token", PASS, "--db", w.db, "--json"])).code).toBe(0);
    expect((await w.cli(["thread", "list", "--db", w.db, "--json"], { extraEnv: { TOOLROLL_REMOTE_TOKEN: "so_fake" } })).code).toBe(3);
    expect((await w.cli(["ledger", "verify", "--db", w.db, "--json"])).code).toBe(0);
  });

  test("Journey 6: Flow Creation, Unattended Step-Up Policy & Cross-Client Engine API Contract Parity", async () => {
    const w = makeWorld();
    expect((await w.cli(["approver", "add", "owner", "--password", PASS, "--db", w.db, "--json"])).code).toBe(0);
    expect((await w.cli(["repos", "add", w.repo, "--json"])).code).toBe(0);
    const srv = await w.startServer();
    const s = new HttpSession(srv.baseUrl);
    await s.login("owner", PASS);

    const preview = await s.postForm("/flows/new/research", { repo: w.repo, name: "J6 Flow", intent: "preview", "send-result": "yes" });
    expect(preview.status).toBe(200);
    const digest = /name="previewed" value="([^"]*)"/.exec(await preview.text())?.[1];
    expect(digest).toBeTruthy();

    const created = await s.postForm("/flows/new/research", { repo: w.repo, name: "J6 Flow", intent: "create", "send-result": "yes", previewed: digest! });
    expect(created.status).toBe(303);
    const flowPath = created.headers.get("location") ?? "";
    expect(flowPath).toMatch(/^\/flows\/\d+/);
    const flowId = /^\/flows\/(\d+)/.exec(flowPath)![1]!;

    flowViewSchema.parse((await s.getJson(`/flows/${flowId}?format=json`)).data);
    automationsSchema.parse((await s.getJson("/engine/automations")).data);

    // Unattended signing requires password step-up (refused without password)
    const noPass = await s.postForm(`/flows/${flowId}/unattended`, { password: "" });
    expect([400, 403]).toContain(noPass.status);

    const hello = helloSchema.parse((await s.getJson("/engine/hello")).data);
    expect(hello.contract).toBe(engineContractDigest());
  });
});
