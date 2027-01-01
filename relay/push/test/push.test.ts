import { createDecipheriv, generateKeyPairSync, hkdfSync, randomBytes, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, expect, test, vi } from "vitest";
import { HostedPushSender, hostedPushConfig } from "../../../src/apns-push.js";
import { deriveMachineId } from "../../../src/companion/noise.js";
import { ed25519Sign, generateEd25519KeyPair } from "../../../src/companion/relay-auth.js";
import worker from "../src/index.js";
import { providerToken } from "../src/apns.js";
import { sealRoute } from "../src/auth.js";

const now = Math.floor(Date.now() / 1000);
const token = "ab".repeat(32);
const keys = generateEd25519KeyPair();
const machineId = deriveMachineId(keys.publicKey);
const pairing = { machineId, deviceId: "phone", devicePsk: randomBytes(32) };
const machine = { machineId, relayPriv: keys.privateKey };
const apple = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const limit = () => ({ limit: async () => ({ success: true }) });
const env = {
  PUSH_HOST: "push.example.com", APNS_ENV: "production" as const, APNS_TOPIC: "dev.toolroll.ios",
  APNS_KEY_ID: "XXXXXXXXXX", APNS_TEAM_ID: "YYYYYYYYYY",
  APNS_P8: apple.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  PUSH_ROUTE_KEY: randomBytes(32).toString("base64url"),
  RL_CLIENT: limit(), RL_MACHINE: limit(), RL_DEVICE: limit(),
};
const origin = "https://" + env.PUSH_HOST;
const endpoint = origin + "/v1/ios/alert";
const route = { token, relayMachinePub: keys.publicKey.toString("base64url"), iat: now - 60, exp: now + 3600 };
const post = (body: unknown, url = endpoint) => new Request(url, { method: "POST", body: JSON.stringify(body) });

function intercept(status = 200, body = "") {
  const calls: Request[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push(new Request(url, init));
    return new Response(body, { status });
  });
  return calls;
}
afterEach(() => { vi.unstubAllGlobals(); });

async function send(kind = "alert", cap = sealRoute(env, route)) {
  let wire = "";
  const sender = new HostedPushSender({ origin, routes: { phone: await cap }, showTitles: true }, machine, () => now * 1000,
    async (url, init) => {
      expect(init?.redirect).toBe("error");
      wire = String(init?.body);
      return worker.fetch(new Request(url, init), env);
    });
  const result = kind === "alert"
    ? await sender.sendAlert(token, { notificationId: "43", detailedTitle: "A private title", body: "Secret task text", taskId: "secret-id" }, { pairing })
    : await sender.sendWithdrawal(token, "43", { pairing });
  return { result, wire };
}

function decrypt(wire: { tr_mid: string; tr_ct: string }, psk: Buffer, kind = "alert") {
  const aad = Buffer.from("toolroll/push/ios/" + kind + "/v1\0" + wire.tr_mid);
  const key = hkdfSync("sha256", psk, Buffer.from(wire.tr_mid), aad, 32);
  const box = Buffer.from(wire.tr_ct, "base64");
  const decipher = createDecipheriv("chacha20-poly1305", key, box.subarray(0, 12), { authTagLength: 16 });
  decipher.setAAD(aad, { plaintextLength: 1024 });
  decipher.setAuthTag(box.subarray(-16));
  return JSON.parse(Buffer.concat([decipher.update(box.subarray(12, -16)), decipher.final()]).toString());
}

test("the CryptoKit fixture opens byte-for-byte with the Node envelope", () => {
  const fixture = JSON.parse(readFileSync(new URL("alert.json", import.meta.url), "utf8"));
  expect(decrypt(fixture, Buffer.from(Array.from({ length: 32 }, (_, i) => i)))).toEqual({
    exp: 2000000300, payload: { aps: { alert: { title: "Toolroll", body: "Review résumé 🧪" } }, notificationId: "42" },
  });
});

test.each(["alert", "withdraw"])("Mac to Worker to APNs protects %s content and purpose", async kind => {
  const calls = intercept();
  const { result, wire } = await send(kind);
  expect(result.ok).toBe(true);
  expect(wire).not.toContain(token);
  expect(calls).toHaveLength(1);
  const upstream = calls[0]!;
  expect(upstream.url).toBe("https://api.push.apple.com/3/device/" + token);
  expect(upstream.redirect).toBe("manual");
  expect(upstream.headers.get("apns-topic")).toBe(env.APNS_TOPIC);
  expect(upstream.headers.get("apns-collapse-id")).toMatch(/^[\w-]{22}$/);
  const raw = await upstream.text();
  expect(raw + wire).not.toMatch(/secret-id|Secret task|private title|notificationId|withdrawId/);
  const outer = JSON.parse(raw);
  expect(outer).toEqual({ tr_v: 1, tr_mid: machineId, tr_ct: JSON.parse(wire).tr_ct, aps: kind === "alert"
    ? { "mutable-content": 1, alert: { title: "Toolroll", body: "Update from your Mac" } }
    : { "content-available": 1 } });
  const inner = decrypt(outer, pairing.devicePsk, kind);
  expect(inner.payload).toMatchObject(kind === "alert"
    ? { notificationId: "43", aps: { alert: { title: "A private title", body: "Secret task text" } } } : { withdrawId: "43" });
  expect(() => decrypt(outer, randomBytes(32), kind)).toThrow();
  const second = await send(kind);
  expect(JSON.parse(second.wire).tr_ct).not.toEqual(outer.tr_ct);
  expect((await worker.fetch(post(JSON.parse(wire)), env)).status).toBe(429);
  expect(calls).toHaveLength(2);
});

test("a machine cannot choose its own destination, send plaintext, change purpose, extend expiry or reuse a capability elsewhere", async () => {
  const calls = intercept();
  const { wire } = await send();
  const original = JSON.parse(wire);
  const resign = (fields: object, seed = keys.privateKey) => {
    const b = { ...original, ...fields, jti: randomBytes(16).toString("base64url") };
    const msg = ["toolroll-push-request-v1", env.PUSH_HOST, "POST", "/v1/ios/alert", "production", b.tr_mid,
      token, b.kind, b.iat, b.exp, b.jti, b.cap, b.tr_ct].join("\0");
    return { ...b, sig: ed25519Sign(seed, Buffer.from(msg)).toString("base64url") };
  };
  for (const body of [
    resign({ title: "plaintext" }), resign({ aps: { alert: "text" } }), resign({ token }),
    resign({ exp: now + 301 }), resign({ exp: now - 1, iat: now - 100 }), resign({ iat: now + 60 }),
    resign({ tr_mid: "a".repeat(26) }), resign({ tr_ct: "hello" }), resign({ tr_v: 2 }),
    resign({}, generateEd25519KeyPair().privateKey), { ...original, kind: "withdraw" },
    { ...original, tr_ct: "A".repeat(1403) + "=" },
    resign({ cap: await sealRoute(env, { ...route, exp: now - 1 }) }),
    resign({ cap: await sealRoute(env, { ...route, token: "a".repeat(65) }) }),
    resign({ cap: await sealRoute(env, { ...route, token: "ab".repeat(31) }) }),
    resign({ cap: await sealRoute(env, { ...route, token: "cd".repeat(32) }) }),
    resign({ cap: await sealRoute({ ...env, APNS_ENV: "sandbox" }, route) }),
    resign({ cap: await sealRoute({ ...env, PUSH_HOST: "another.example.com" }, route) }),
  ]) expect((await worker.fetch(post(body), env)).status).toBe(403);
  expect((await worker.fetch(post(original, endpoint + "?extra"), env)).status).toBe(404);
  expect((await worker.fetch(post({ data: "a".repeat(8193) }), env)).status).toBe(400);
  const huge = post(original);
  huge.headers.set("content-length", "10000");
  expect((await worker.fetch(huge, env)).status).toBe(413);
  const valid = resign({});
  for (const name of ["RL_MACHINE", "RL_CLIENT", "RL_DEVICE"]) {
    expect((await worker.fetch(post(valid), { ...env, [name]: { limit: async () => ({ success: false }) } })).status).toBe(429);
  }
  expect(calls).toHaveLength(1);
  const concurrent = await Promise.all([worker.fetch(post(valid), env), worker.fetch(post(valid), env)]);
  expect(concurrent.map(r => r.status).sort((a, b) => a - b)).toEqual([200, 429]);
  expect(calls).toHaveLength(2);
});

test("ES256 signature verifies, refreshes after 45 minutes and rotates on a changed key ID", async () => {
  const token = await providerToken(env, now);
  const [header, claims, signature] = token.split(".");
  expect(JSON.parse(Buffer.from(claims!, "base64url").toString())).toEqual({ iat: now, iss: env.APNS_TEAM_ID });
  expect(verify("sha256", Buffer.from(header + "." + claims), { key: apple.publicKey, dsaEncoding: "ieee-p1363" },
    Buffer.from(signature!, "base64url"))).toBe(true);
  expect(await providerToken(env, now + 2699)).toBe(token);
  const refreshed = await providerToken(env, now + 2700);
  expect(refreshed).not.toBe(token);
  expect(await providerToken({ ...env, APNS_KEY_ID: "ZZZZZZZZZZ" }, now + 2700)).not.toBe(refreshed);
});

test.each([[410, 410], [429, 429], [302, 503], [500, 503], [403, 503]])("APNs %i is reduced to a safe result", async (status, expected) => {
  intercept(status, JSON.stringify({ timestamp: 123, reason: status === 403 ? "ExpiredProviderToken" : token }));
  const { result } = await send();
  expect(result.status).toBe(expected);
  expect(result.invalidToken).toBe(status === 410);
  if (status === 410) expect(result.invalidSince).toBe(123);
  expect(JSON.stringify(result)).not.toContain(token);
});

test("a gateway override without an origin-bound grant never selects a direct fallback", () => {
  for (const url of ["off", origin, "http://localhost", origin + "?x", "https://user@example.com"]) {
    expect(hostedPushConfig({ env: { TOOLROLL_PUSH_URL: url }, homeDir: "/nonexistent" })).toBeNull();
  }
});
