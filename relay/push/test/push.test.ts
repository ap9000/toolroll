import { createDecipheriv, createHash, sign, generateKeyPairSync, hkdfSync, randomBytes, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { encode as cbor } from "cbor2";
import type { Attest } from "../src/enroll.js";
import { afterEach, expect, test, vi } from "vitest";
import { HostedPushSender, hostedPushConfig } from "../../../src/apns-push.js";
import { deriveMachineId } from "../../../src/companion/noise.js";
import { ed25519Sign, generateEd25519KeyPair } from "../../../src/companion/relay-auth.js";
import worker, { createWorker } from "../src/index.js";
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

const enrollment = { ...env, APP_ATTEST_ENABLED: "true", APNS_TEAM_ID: "R2LSGQ532L" };
const enrollUrl = origin + "/v1/ios/enroll";
const startUrl = enrollUrl + "/challenge";
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest();
const device = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const publicKey = device.publicKey.export({ type: "spki", format: "pem" }).toString();
const keyId = digest(device.publicKey.export({ type: "spki", format: "der" }).subarray(-65)).toString("base64");
const target = { relayMachinePub: route.relayMachinePub, deviceToken: token, keyId };
const transcript = (challenge: string) => ["toolroll-push-enroll-v1", env.PUSH_HOST, "production",
  enrollment.APNS_TEAM_ID, env.APNS_TOPIC, keyId, route.relayMachinePub, token, challenge].join("\0");
const fixture: Attest = params => {
  if (params.teamIdentifier !== enrollment.APNS_TEAM_ID || params.bundleIdentifier !== env.APNS_TOPIC ||
    params.allowDevelopmentEnvironment || !digest(String(params.challenge)).equals(params.attestation)) throw Error("Bad fixture");
  return { publicKey, keyId, environment: "production" };
};

function evidence(challenge: string, app = enrollment.APNS_TEAM_ID + "." + env.APNS_TOPIC, counter = 1, signer = device) {
  const authenticatorData = Buffer.concat([digest(app), Buffer.from([0, 0, 0, 0, counter])]);
  const hash = digest(transcript(challenge));
  const nonce = digest(Buffer.concat([authenticatorData, hash]));
  const signature = sign("sha256", nonce, signer.privateKey);
  const assertion = Buffer.from(cbor({ signature: new Uint8Array(signature), authenticatorData: new Uint8Array(authenticatorData) })).toString("base64");
  return { ...target, challenge, assertion, attestation: hash.toString("base64") };
}

test("App Attest enrollment, delivery and key reuse require a fresh signed challenge for the exact pairing", async () => {
  const calls = intercept();
  let clock = now;
  const local = createWorker(fixture, () => clock);
  const start = async () => {
    const r = await local.fetch(post(target, startUrl), enrollment);
    expect(r.headers.get("cache-control")).toBe("no-store");
    const result = await r.json();
    expect(result.exp).toBe(clock + 60);
    return result.challenge;
  };
  const submit = (body: object, gateway = local, config = enrollment) => gateway.fetch(post(body, enrollUrl), config);
  const challenge = await start();
  const valid = evidence(challenge);
  const another = await start();
  expect(another).not.toBe(challenge);
  for (const fields of [
    { deviceToken: "cd".repeat(32) }, { relayMachinePub: randomBytes(32).toString("base64url") },
    { keyId: randomBytes(32).toString("base64") }, { challenge: another }, { challenge: challenge + "=" },
    { challenge: challenge.replace(/\..*\./, "." + "x".repeat(32) + ".") }, { attestation: "YQ==" },
    { assertion: evidence(another).assertion }, { assertion: "YQ==" }, { assertion: valid.assertion + "=" },
    evidence(challenge, "FAKETEAM00.dev.toolroll.ios"), evidence(challenge, "R2LSGQ532L.other.app"),
    evidence(challenge, undefined, 0), evidence(challenge, undefined, 1, apple),
    { exp: now + 300 }, { keyReceipt: "" }, { verifier: true },
  ]) expect((await submit({ ...valid, ...fields })).status).toBe(403);
  expect((await submit(valid, worker)).status).toBe(403);
  for (const fields of [{ environment: "development" as const }, { keyId: "other" }]) {
    expect((await submit(valid, createWorker(p => ({ ...fixture(p), ...fields })))).status).toBe(403);
  }
  expect((await submit(valid, local, { ...enrollment, PUSH_ROUTE_KEY: randomBytes(32).toString("base64url") })).status).toBe(403);
  expect((await local.fetch(post(valid, enrollUrl), { ...enrollment, APNS_ENV: "sandbox" })).status).toBe(403);
  clock = now - 1;
  expect((await submit(valid)).status).toBe(403);
  clock = now + 60;
  expect((await submit(valid)).status).toBe(403);
  clock = now;
  const [first, second] = await Promise.all([submit(valid), submit(valid)]);
  expect([first.status, second.status].sort()).toEqual([200, 429]);
  const grant = await (first.ok ? first : second).json();
  expect(grant.exp).toBe(now + 31 * 86400);
  expect(JSON.stringify(grant)).not.toContain(token);
  expect(calls).toHaveLength(0);
  expect((await send("alert", Promise.resolve(grant.cap))).result.ok).toBe(true);
  const renewal = { ...target, challenge: another, assertion: evidence(another).assertion, keyReceipt: grant.keyReceipt };
  expect((await submit({ ...renewal, keyReceipt: "x" + grant.keyReceipt }, worker)).status).toBe(403);
  expect((await submit({ ...renewal, assertion: valid.assertion }, worker)).status).toBe(403);
  expect((await submit(renewal, worker)).status).toBe(200);
});

test("both enrollment paths fail closed on misconfiguration, malformed input and every rate limit", async () => {
  const challenge = (await (await worker.fetch(post(target, startUrl), enrollment)).json()).challenge;
  for (const url of [startUrl, enrollUrl]) {
    const body = url === startUrl ? target : evidence(challenge);
    for (const fields of [{ APP_ATTEST_ENABLED: undefined }, { APP_ATTEST_ENABLED: "yes" }, { APNS_TEAM_ID: "OTHERTEAM1" },
      { APNS_TOPIC: "dev.toolroll.ios.other" }, { PUSH_ROUTE_KEY: "bad" }, { APNS_ENV: "dev" }]) {
      expect((await worker.fetch(post(body, url), { ...enrollment, ...fields } as typeof enrollment)).status).toBe(503);
    }
    expect((await worker.fetch(post(body, url + "?extra"), enrollment)).status).toBe(404);
    for (const fields of [{ deviceToken: "ab" }, { deviceToken: token.toUpperCase() }, { keyId: "aaa" },
      { deviceToken: token + "1" }, { relayMachinePub: "A".repeat(43) }, { extra: true }]) {
      expect((await worker.fetch(post({ ...body, ...fields }, url), enrollment)).status).toBe(403);
    }
    for (const name of ["RL_CLIENT", "RL_DEVICE", "RL_MACHINE"]) {
      let bucket = "";
      const denied = { limit: async ({ key }: { key: string }) => { bucket = key; return { success: false }; } };
      expect((await worker.fetch(post(body, url), { ...enrollment, [name]: denied })).status).toBe(429);
      expect(bucket).not.toContain(token);
    }
  }
});
