import { createPublicKey, generateKeyPairSync, verify as cryptoVerify } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  APNS_DECISION_CATEGORY,
  APNS_JWT_MAX_AGE_MS,
  APNS_PRODUCTION_AUTHORITY,
  APNS_SANDBOX_AUTHORITY,
  ApnsJwtCache,
  ApnsSender,
  DEFAULT_APNS_BUNDLE_ID,
  DEFAULT_APNS_TEAM_ID,
  isTimeSensitiveNotification,
  loadApnsConfig,
  normalizeApnsToken,
  type ApnsRequest,
  type ApnsResponse,
} from "./apns-push.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "toolroll-apns-test-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTestKeyPair(): { privateKeyPem: string; publicKeyPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

const VALID_TOKEN = "a".repeat(64);
const VALID_LA_TOKEN = "b".repeat(128);

describe("loadApnsConfig", () => {
  test("a custom filename needs an explicit key ID", () => {
    const home = tempDir();
    const path = join(home, "custom.p8");
    writeFileSync(path, makeTestKeyPair().privateKeyPem);
    const env = { TOOLROLL_APNS_KEY_PATH: path };
    expect(loadApnsConfig({ homeDir: home, env })).toBeNull();
    expect(loadApnsConfig({ homeDir: home, env: { ...env, TOOLROLL_APNS_KEY_ID: "KEYID12345" } })).toMatchObject({ keyId: "KEYID12345" });
  });

  test("does not guess between several key files in ~/.toolroll/keys", () => {
    const home = tempDir();
    const { privateKeyPem } = makeTestKeyPair();
    const keyDir = join(home, ".toolroll", "keys");
    mkdirSync(keyDir, { recursive: true });
    writeFileSync(join(keyDir, "AuthKey_KEYID12345.p8"), privateKeyPem, { mode: 0o600 });
    writeFileSync(join(keyDir, "AuthKey_OTHER67890.p8"), privateKeyPem, { mode: 0o600 });
    expect(loadApnsConfig({ homeDir: home, env: {} })).toBeNull();
  });

  test("auto-discovers ~/.toolroll/keys/AuthKey_KEYID12345.p8 with default IDs", () => {
    const home = tempDir();
    const { privateKeyPem } = makeTestKeyPair();
    const keyDir = join(home, ".toolroll", "keys");
    mkdirSync(keyDir, { recursive: true });
    const keyPath = join(keyDir, `AuthKey_${"KEYID12345"}.p8`);
    writeFileSync(keyPath, privateKeyPem, { mode: 0o600 });

    const cfg = loadApnsConfig({ homeDir: home, env: {} });
    expect(cfg).toEqual({
      keyId: "KEYID12345",
      teamId: DEFAULT_APNS_TEAM_ID,
      bundleId: DEFAULT_APNS_BUNDLE_ID,
      keyPath,
      defaultSandbox: false,
      showTitles: false,
    });
  });

  test("reads ~/.toolroll/apns.json and allows env overrides", () => {
    const home = tempDir();
    const { privateKeyPem } = makeTestKeyPair();
    const toolrollDir = join(home, ".toolroll");
    mkdirSync(toolrollDir, { recursive: true });
    const customKey = join(toolrollDir, "AuthKey_ABCDE12345.p8");
    writeFileSync(customKey, privateKeyPem, { mode: 0o600 });
    writeFileSync(
      join(toolrollDir, "apns.json"),
      JSON.stringify({
        keyPath: "~/.toolroll/AuthKey_ABCDE12345.p8",
        keyId: "ABCDE12345",
        teamId: "TEAM123456",
        bundleId: "dev.toolroll.ios.beta",
        sandbox: true,
        showTitles: true,
      }),
    );

    const fromJson = loadApnsConfig({ homeDir: home, env: {} });
    expect(fromJson).toMatchObject({
      keyId: "ABCDE12345",
      teamId: "TEAM123456",
      bundleId: "dev.toolroll.ios.beta",
      keyPath: customKey,
      defaultSandbox: true,
      showTitles: true,
    });

    const fromEnv = loadApnsConfig({
      homeDir: home,
      env: {
        TOOLROLL_APNS_TEAM_ID: "ENVTEAM999",
        TOOLROLL_APNS_SANDBOX: "false",
      },
    });
    expect(fromEnv).toMatchObject({
      keyId: "ABCDE12345",
      teamId: "ENVTEAM999",
      defaultSandbox: false,
    });
  });

  test("returns null when no key exists or disabled via env", () => {
    const home = tempDir();
    expect(loadApnsConfig({ homeDir: home, env: {} })).toBeNull();

    const { privateKeyPem } = makeTestKeyPair();
    const keyDir = join(home, ".toolroll", "keys");
    mkdirSync(keyDir, { recursive: true });
    writeFileSync(join(keyDir, `AuthKey_${"KEYID12345"}.p8`), privateKeyPem);
    expect(loadApnsConfig({ homeDir: home, env: { TOOLROLL_APNS_DISABLED: "1" } })).toBeNull();
  });
});

describe("ApnsJwtCache", () => {
  test("mints valid ES256 JWT and caches for 50 minutes before rotating", () => {
    const { privateKeyPem, publicKeyPem } = makeTestKeyPair();
    let now = 1_760_000_000_000;
    const cache = new ApnsJwtCache({
      privateKeyPem,
      keyId: "KEYID12345",
      teamId: "R2LSGQ532L",
      clock: () => now,
    });

    const jwt1 = cache.getToken();
    const parts = jwt1.split(".");
    expect(parts).toHaveLength(3);

    const header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8")) as Record<string, unknown>;
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
    expect(header).toEqual({ alg: "ES256", kid: "KEYID12345" });
    expect(payload).toEqual({ iss: "R2LSGQ532L", iat: Math.floor(now / 1000) });

    // Verify P-256 IEEE-P1363 signature
    const ok = cryptoVerify(
      "sha256",
      Buffer.from(`${parts[0]}.${parts[1]}`, "utf8"),
      { key: createPublicKey(publicKeyPem), dsaEncoding: "ieee-p1363" },
      Buffer.from(parts[2]!, "base64url"),
    );
    expect(ok).toBe(true);

    // Cached within 50 min
    now += APNS_JWT_MAX_AGE_MS - 1_000;
    expect(cache.getToken()).toBe(jwt1);

    // Rotated at 50 min
    now += 1_000;
    const jwt2 = cache.getToken();
    expect(jwt2).not.toBe(jwt1);
    const payload2 = JSON.parse(Buffer.from(jwt2.split(".")[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
    expect(payload2["iat"]).toBe(Math.floor(now / 1000));
  });
});

describe("ApnsSender", () => {
  function setupSender(responder: (req: ApnsRequest) => ApnsResponse | Promise<ApnsResponse>, showTitles = false) {
    const { privateKeyPem } = makeTestKeyPair();
    const requests: ApnsRequest[] = [];
    const pruned: Array<{ tokenHex: string; reason: string }> = [];
    let now = 1_760_000_000_000;
    const sender = new ApnsSender({
      config: {
        keyId: "KEYID12345",
        teamId: DEFAULT_APNS_TEAM_ID,
        bundleId: DEFAULT_APNS_BUNDLE_ID,
        privateKeyPem,
        showTitles,
      },
      clock: () => now,
      transport: async req => {
        requests.push(req);
        return responder(req);
      },
      onInvalidToken: (tokenHex, reason) => {
        pruned.push({ tokenHex, reason });
      },
    });
    return { sender, requests, pruned, advance: (ms: number) => { now += ms; } };
  }

  test("sends Alert push with time-sensitive level, collapse-id, category, and privacy-safe copy by default", async () => {
    const { sender, requests } = setupSender(() => ({ status: 200, apnsId: "apns-1", reason: null }));

    const res = await sender.sendAlert(
      VALID_TOKEN,
      {
        notificationId: "notif-42",
        body: "#42 has a question",
        detailedTitle: "Secret task title",
        detailedBody: "Fix auth in /Users/alex/secret-repo",
        timeSensitive: isTimeSensitiveNotification({ pushClass: "decision", kind: "decision" }),
        badge: 3,
        url: "/n/42",
        taskId: "task-42",
      },
      { sandbox: false },
    );

    expect(res).toEqual({ ok: true, status: 200, apnsId: "apns-1", reason: null, invalidToken: false });
    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.authority).toBe(APNS_PRODUCTION_AUTHORITY);
    expect(req.path).toBe(`/3/device/${VALID_TOKEN}`);
    expect(req.headers["apns-push-type"]).toBe("alert");
    expect(req.headers["apns-topic"]).toBe(DEFAULT_APNS_BUNDLE_ID);
    expect(req.headers["apns-collapse-id"]).toBe("notif-42");
    expect(req.headers["apns-priority"]).toBe("10");
    expect(req.headers["authorization"]).toMatch(/^bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

    const parsed = JSON.parse(req.body) as { aps: Record<string, unknown>; notificationId: string; url: string; taskId: string };
    expect(parsed.aps["category"]).toBe(APNS_DECISION_CATEGORY);
    expect(parsed.aps["interruption-level"]).toBe("time-sensitive");
    expect(parsed.aps["badge"]).toBe(3);
    // showTitles is false, so detailed title/body must NOT leak
    expect(parsed.aps["alert"]).toEqual({ title: "Toolroll", body: "#42 has a question" });
    expect(parsed.notificationId).toBe("notif-42");
    expect(parsed.url).toBe("/n/42");
    expect(parsed.taskId).toBe("task-42");
  });

  test("scrubs private paths/secrets even when showTitles is opted in", async () => {
    const { sender, requests } = setupSender(() => ({ status: 200, apnsId: "apns-2", reason: null }), true);

    await sender.sendAlert(VALID_TOKEN, {
      notificationId: "notif-99",
      body: "#99 is ready to review",
      detailedTitle: "Safe Task Title",
      detailedBody: "Leaked /Users/alex/private/project path",
      timeSensitive: false,
    });

    const parsed = JSON.parse(requests[0]!.body) as { aps: { alert: { title: string; body: string }; "interruption-level": string } };
    expect(parsed.aps.alert.title).toBe("Safe Task Title");
    // detailedBody contained a home path so it fell back to the generic safe body
    expect(parsed.aps.alert.body).toBe("#99 is ready to review");
    expect(parsed.aps["interruption-level"]).toBe("active");
  });

  test("sends Silent Withdrawal push with background type, priority 5, content-available, and withdrawId", async () => {
    const { sender, requests } = setupSender(() => ({ status: 200, apnsId: "apns-w1", reason: null }));

    const res = await sender.sendWithdrawal(VALID_TOKEN, "notif-42", { sandbox: true, badge: 0 });
    expect(res.ok).toBe(true);
    const req = requests[0]!;
    expect(req.authority).toBe(APNS_SANDBOX_AUTHORITY);
    expect(req.headers["apns-push-type"]).toBe("background");
    expect(req.headers["apns-priority"]).toBe("5");
    expect(req.headers["apns-collapse-id"]).toBe("notif-42");
    expect(req.headers["apns-topic"]).toBe(DEFAULT_APNS_BUNDLE_ID);
    expect(JSON.parse(req.body)).toEqual({
      aps: { "content-available": 1, badge: 0 },
      withdrawId: "notif-42",
    });
  });

  test("sends Live Activity push with liveactivity topic and ActivityKit content-state", async () => {
    const { sender, requests } = setupSender(() => ({ status: 200, apnsId: "apns-la1", reason: null }));

    const updatedAt = new Date("2026-12-01T12:00:00Z");
    const res = await sender.sendLiveActivity(
      VALID_LA_TOKEN,
      {
        event: "update",
        contentState: {
          needsCount: 1,
          runningCount: 2,
          runningMore: false,
          topTaskId: "task-7",
          topTitle: null,
          topStatus: "Running",
          topNeedsYou: false,
          updatedAt,
          workspaceLabel: "Your Mac",
        },
        staleDateSec: 1_760_000_900,
      },
      { sandbox: false },
    );

    expect(res.ok).toBe(true);
    const req = requests[0]!;
    expect(req.headers["apns-push-type"]).toBe("liveactivity");
    expect(req.headers["apns-topic"]).toBe(`${DEFAULT_APNS_BUNDLE_ID}.push-type.liveactivity`);
    expect(req.path).toBe(`/3/device/${VALID_LA_TOKEN}`);
    const body = JSON.parse(req.body) as { aps: Record<string, unknown> };
    expect(body.aps["event"]).toBe("update");
    expect(body.aps["timestamp"]).toBe(1_760_000_000);
    expect(body.aps["stale-date"]).toBe(1_760_000_900);
    expect(body.aps["content-state"]).toEqual({
      needsCount: 1,
      runningCount: 2,
      runningMore: false,
      topTaskId: "task-7",
      topTitle: null,
      topStatus: "Running",
      topNeedsYou: false,
      updatedAt: updatedAt.getTime() / 1000 - 978_307_200,
      workspaceLabel: "Your Mac",
    });
  });

  test("auto-prunes tokens on 410 Unregistered and 400 BadDeviceToken, but not on 500 or 429", async () => {
    let nextRes: ApnsResponse = { status: 410, apnsId: null, reason: "Unregistered" };
    const { sender, pruned } = setupSender(() => nextRes);

    const r1 = await sender.sendAlert(VALID_TOKEN, { notificationId: "1", body: "hi" });
    expect(r1.ok).toBe(false);
    expect(r1.invalidToken).toBe(true);
    expect(pruned).toEqual([{ tokenHex: VALID_TOKEN, reason: "Unregistered" }]);

    nextRes = { status: 400, apnsId: null, reason: "BadDeviceToken" };
    const r2 = await sender.sendWithdrawal(VALID_TOKEN, "1");
    expect(r2.invalidToken).toBe(true);
    expect(pruned).toHaveLength(2);
    expect(pruned[1]).toEqual({ tokenHex: VALID_TOKEN, reason: "BadDeviceToken" });

    nextRes = { status: 500, apnsId: null, reason: "InternalServerError" };
    const r3 = await sender.sendAlert(VALID_TOKEN, { notificationId: "2", body: "hi" });
    expect(r3.ok).toBe(false);
    expect(r3.invalidToken).toBe(false);
    expect(pruned).toHaveLength(2);

    nextRes = { status: 429, apnsId: null, reason: "TooManyRequests" };
    const r4 = await sender.sendAlert(VALID_TOKEN, { notificationId: "3", body: "hi" });
    expect(r4.invalidToken).toBe(false);
    expect(pruned).toHaveLength(2);
  });

  test("normalizeApnsToken validates hex format and rejects invalid strings", () => {
    expect(normalizeApnsToken("A".repeat(64))).toBe("a".repeat(64));
    expect(normalizeApnsToken("short")).toBeNull();
    expect(normalizeApnsToken("z".repeat(64))).toBeNull();
    expect(normalizeApnsToken("a".repeat(65))).toBeNull();
  });
});
