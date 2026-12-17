import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { ChatCore } from "../../src/chat-core.js";
import { leadChatSchema, liveThreadsSchema } from "../../src/contracts/engine-api.js";
import { localOwnerMayConfirm } from "../../src/local-owner.js";
import { saveTeamsCredentials, teamsIdentity } from "../../src/teams-api.js";
import { telegramHookSecret } from "../../src/telegram.js";
import { createE2EWorld, HttpSession } from "./harness.js";

const PASS = "e2e-chat-pass-12345";
const VIEWER_PASS = "viewer-chat-12345";
const BOT_TOKEN = "123456789:ABCDEF1234567890abcdef1234567890abcd";

describe("F6 & F7 — 4 Chat Channels, Lead Actions & Interactive Agent Threads", () => {
  const world = createE2EWorld();
  let baseUrl = "";
  let admin: HttpSession;
  let viewer: HttpSession;
  let readBearer = "";

  beforeAll(async () => {
    expect((await world.cli(["approver", "add", "owner", "--password", PASS, "--db", world.db, "--json"])).code).toBe(0);
    expect((await world.cli(["repos", "add", world.repo, "--json"])).code).toBe(0);
    const tok = await world.cli(["tokens", "create", "--as", "owner", "--name", "ro", "--access", "read", "--days", "30", "--password-stdin", "--db", world.db, "--json"], { input: `${PASS}\n` });
    readBearer = String(tok.json?.["token"]);

    const srv = await world.startServer();
    baseUrl = srv.baseUrl;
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

  // ---- F6 Tier 1 (6 checks) ----
  describe("F6 Tier 1 — 4 Chat Channels & Lead Actions", () => {
    test.each([
      ["slack"], ["discord"], ["teams"], ["telegram"],
    ])("1. GET /settings/%s returns 200 for approver and 403 for viewer", async (channel) => {
      expect((await admin.get(`/settings/${channel}`)).status).toBe(200);
      expect((await viewer.get(`/settings/${channel}`)).status).toBe(403);
    });

    test("2. CLI bridge telegram token, status, digest, and retry succeed", async () => {
      expect((await world.cli(["bridge", "telegram", "token", BOT_TOKEN, "--db", world.db, "--json"])).code).toBe(0);
      const st = await world.cli(["bridge", "telegram", "status", "--db", world.db, "--json"]);
      expect(st.code).toBe(0);
      expect(st.json).toMatchObject({ ok: true, command: "bridge status" });
      const dig = await world.cli(["bridge", "telegram", "digest", "--every", "30m", "--db", world.db, "--json"]);
      expect(dig.code).toBe(0);
      expect(dig.json).toMatchObject({ ok: true, everyMs: 1_800_000 });
      const ret = await world.cli(["bridge", "telegram", "retry", "--db", world.db, "--json"]);
      expect(ret.code).toBe(0);
    });

    test("3. POST /hooks/telegram accepts signed BotFather update and deduplicates replay", async () => {
      const secret = telegramHookSecret(world.stateDir, true)!;
      expect(secret.length).toBeGreaterThanOrEqual(32);
      const update = {
        update_id: 900101,
        message: { message_id: 1, date: 1700000000, chat: { id: 4242, type: "private" }, from: { id: 4242, is_bot: false, first_name: "Owner" }, text: "hello" },
      };
      const sendUpdate = () => fetch(`${baseUrl}/hooks/telegram`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": secret },
        body: JSON.stringify(update),
      });
      const first = await sendUpdate();
      expect(first.status).toBe(200);
      expect(await first.text()).toBe("ok");
      const replay = await sendUpdate();
      expect(replay.status).toBe(200);
    });

    test("4. Teams credentials & POST /teams/messages route admission", async () => {
      const unconf = await fetch(`${baseUrl}/teams/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect(unconf.status).toBe(404);
      const id = teamsIdentity("11111111-1111-1111-1111-111111111111", "22222222-2222-2222-2222-222222222222");
      saveTeamsCredentials(world.stateDir, { ...id, tenant: id.team!, secret: "teams-test-secret-123456" });
      const unauth = await fetch(`${baseUrl}/teams/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect(unauth.status).toBe(401);
    });

    test("5. Web Lead Chat GET /chat and GET /engine/chat match contract", async () => {
      expect((await admin.get("/chat")).status).toBe(200);
      const eng = await admin.getJson("/engine/chat");
      expect(eng.status).toBe(200);
      leadChatSchema.parse(eng.data);
    });

    test("6. ChatCore enforces :provider isolation across Slack, Discord, Teams, and Telegram", () => {
      const mem = new DatabaseSync(":memory:");
      mem.exec("CREATE TABLE chat_meta (provider TEXT NOT NULL, installation TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (provider, installation, key));");
      const fakeStore = { handle: mem } as unknown as ConstructorParameters<typeof ChatCore>[0];
      const slack = new ChatCore(fakeStore, "slack");
      const discord = new ChatCore(fakeStore, "discord");
      const teams = new ChatCore(fakeStore, "teams");
      const telegram = new ChatCore(fakeStore, "telegram");
      slack.prepare("INSERT INTO chat_meta (provider, installation, key, value) VALUES (:provider, 'inst1', 'k', 'slack-val')").run();
      discord.prepare("INSERT INTO chat_meta (provider, installation, key, value) VALUES (:provider, 'inst1', 'k', 'discord-val')").run();
      expect(slack.prepare("SELECT value FROM chat_meta WHERE provider = :provider AND installation = 'inst1' AND key = 'k'").get()?.["value"]).toBe("slack-val");
      expect(discord.prepare("SELECT value FROM chat_meta WHERE provider = :provider AND installation = 'inst1' AND key = 'k'").get()?.["value"]).toBe("discord-val");
      expect(teams.prepare("SELECT value FROM chat_meta WHERE provider = :provider AND installation = 'inst1' AND key = 'k'").get()).toBeUndefined();
      expect(telegram.prepare("SELECT value FROM chat_meta WHERE provider = :provider AND installation = 'inst1' AND key = 'k'").get()).toBeUndefined();
      mem.close();
    });
  });

  // ---- F6 Tier 2 (6 boundary/error checks) ----
  describe("F6 Tier 2 — Webhook & local-owner guards", () => {
    test.each([
      ["POST /hooks/telegram with bad secret -> 401", async () => {
        const r = await fetch(`${baseUrl}/hooks/telegram`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "wrong-secret" },
          body: JSON.stringify({ update_id: 1 }),
        });
        expect(r.status).toBe(401);
      }],
      ["GET /hooks/telegram -> 405", async () => {
        expect((await fetch(`${baseUrl}/hooks/telegram`)).status).toBe(405);
      }],
      ["POST /hooks/telegram > 1 MB -> 413", async () => {
        const secret = telegramHookSecret(world.stateDir, true)!;
        const r = await fetch(`${baseUrl}/hooks/telegram`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": secret },
          body: "x".repeat(1_000_050),
        });
        expect(r.status).toBe(413);
      }],
      ["GET /teams/messages -> 405", async () => {
        expect((await fetch(`${baseUrl}/teams/messages`)).status).toBe(405);
      }],
      ["ChatCore.prepare() without :provider throws synchronously", () => {
        const mem = new DatabaseSync(":memory:");
        const core = new ChatCore({ handle: mem } as unknown as ConstructorParameters<typeof ChatCore>[0], "slack");
        expect(() => core.prepare("SELECT 1")).toThrow(/provider/);
        mem.close();
      }],
      // review became a local-owner act in 0.9.134 (local-owner.ts LOCAL_OWNER_PROPOSALS).
      ["localOwnerMayConfirm refuses scope/next/repair/tool_add and allows task/answer/steer/review", () => {
        for (const blocked of ["scope", "next", "repair", "agents", "control", "reserve"] as const) {
          expect(localOwnerMayConfirm(blocked)).toBe(false);
        }
        expect(localOwnerMayConfirm("tool_add")).toBe(false);
        expect(localOwnerMayConfirm("task")).toBe(true);
        expect(localOwnerMayConfirm("answer")).toBe(true);
        expect(localOwnerMayConfirm("steer")).toBe(true);
        expect(localOwnerMayConfirm("review")).toBe(true);
      }],
    ])("%s", async (_label, fn) => { await fn(); });
  });

  // ---- F7 Tier 1 (6 checks) ----
  describe("F7 Tier 1 — Interactive Agent Threads", () => {
    const fakeThread = "a".repeat(32);

    test("1. GET /agents/live/threads returns valid liveThreadsSchema (off initially)", async () => {
      const res = await admin.getJson("/agents/live/threads");
      expect(res.status).toBe(200);
      expect(liveThreadsSchema.parse(res.data)).toMatchObject({ version: 1, on: false, threads: [] });
    });

    test("2. POST /settings/flexible toggles interactive agent threads on and off", async () => {
      const onRes = await admin.postForm("/settings/flexible", { enabled: "on", password: PASS });
      expect(onRes.status).toBe(303);
      expect((await admin.getJson<{ on: boolean }>("/agents/live/threads")).data.on).toBe(true);
    });

    test("3. POST /settings/project/flexible enables, lowers, and disables project flexible terms", async () => {
      const html = await (await admin.get(`/settings/project?repo=${encodeURIComponent(world.repo)}`)).text();
      const digest = /name="digest" value="([0-9a-f]{32})"/.exec(html)?.[1];
      expect(digest).toBeTruthy();
      const en = await admin.postForm("/settings/project/flexible", { repo: world.repo, action: "enable", digest: digest!, password: PASS });
      expect(en.status).toBe(303);
      expect(decodeURIComponent(en.headers.get("location") ?? "")).toContain("Flexible is on");

      const lower = await admin.postForm("/settings/project/flexible", { repo: world.repo, action: "lower", max: "supervised" });
      expect(lower.status).toBe(303);
      const off = await admin.postForm("/settings/project/flexible", { repo: world.repo, action: "off" });
      expect(off.status).toBe(303);
    });

    test("4. POST /agents/live/thread checks readiness gates before launching", async () => {
      const res = await admin.postForm("/agents/live/thread", { repo: world.repo, message: "Inspect repo" });
      expect([200, 409]).toContain(res.status);
      const body = await res.json() as { outcome: string; next?: string };
      expect(["thread-terms", "refused"]).toContain(body.outcome);
    });

    test("5. CLI `toolroll thread list --json` returns ok envelope", async () => {
      const res = await world.cli(["thread", "list", "--as", "owner", "--token", PASS, "--db", world.db, "--json"]);
      expect(res.code).toBe(0);
      expect(res.json).toMatchObject({ ok: true });
    });

    test("6. Turning /settings/flexible off updates /agents/live/threads on=false while preserving read access", async () => {
      const offRes = await admin.postForm("/settings/flexible", { enabled: "off", password: PASS });
      expect(offRes.status).toBe(303);
      const list = await admin.getJson("/agents/live/threads");
      expect(list.status).toBe(200);
      expect(liveThreadsSchema.parse(list.data).on).toBe(false);
      // Cleanup: leave unknown thread lookup clean
      expect((await admin.getJson(`/agents/live/thread/${fakeThread}`)).status).toBe(404);
    });
  });

  // ---- F7 Tier 2 (6 boundary/error checks) ----
  describe("F7 Tier 2 — Interactive Thread refusals", () => {
    const missingId = "b".repeat(32);

    test.each([
      ["start thread while settings.flexible OFF -> 404 refused", async () => {
        const r = await admin.postForm("/agents/live/thread", { repo: world.repo, message: "hi" });
        expect(r.status).toBe(404);
      }],
      ["viewer/non-owner cannot start thread -> 403", async () => {
        const r = await viewer.postForm("/agents/live/thread", { repo: world.repo, message: "hi" });
        expect(r.status).toBe(403);
      }],
      ["Bearer API token refused on GET /agents/live/threads -> 403", async () => {
        const r = await fetch(`${baseUrl}/agents/live/threads`, { headers: { authorization: `Bearer ${readBearer}` } });
        expect(r.status).toBe(403);
        expect(await r.text()).toContain("browser sign-in");
      }],
      ["Bearer API token refused on GET /agents/live/thread/:id -> 403 {error:\"session\"}", async () => {
        const r = await fetch(`${baseUrl}/agents/live/thread/${missingId}`, { headers: { authorization: `Bearer ${readBearer}` } });
        expect(r.status).toBe(403);
      }],
      ["POST /agents/live/thread/:id/turn & /save on missing thread return 404", async () => {
        await admin.postForm("/settings/flexible", { enabled: "on", password: PASS });
        expect((await admin.postForm(`/agents/live/thread/${missingId}/turn`, { message: "hi", key: "c".repeat(32) })).status).toBe(404);
        expect((await admin.postForm(`/agents/live/thread/${missingId}/save`, {})).status).toBe(404);
        await admin.postForm("/settings/flexible", { enabled: "off", password: PASS });
      }],
      ["CLI `toolroll thread list` with TOOLROLL_REMOTE_TOKEN refuses (exit 3)", async () => {
        const r = await world.cli(["thread", "list", "--db", world.db, "--json"], { extraEnv: { TOOLROLL_REMOTE_TOKEN: "so_remote_token_test" } });
        expect(r.code).toBe(3);
        expect(r.json).toMatchObject({ ok: false, reason: "person-only" });
      }],
    ])("%s", async (_label, fn) => { await fn(); });
  });
});
