import { Buffer } from "node:buffer";
import { createHmac, hkdfSync, timingSafeEqual, X509Certificate } from "node:crypto";
import { decode as cbor } from "cbor2";
import { verifyAssertion, verifyAttestation, type VerifyAttestationParams } from "node-app-attest";
import { deriveMachineId, jsonResponse } from "../../cloudflare/src/contract.js";
import { decode, deviceBucket, encode, reserve, sealRoute } from "./auth.js";
import type { Provider } from "./apns.js";

export interface EnrollmentEnv extends Provider {
  APP_ATTEST_ENABLED?: string;
  RL_CLIENT: RateLimit;
  RL_MACHINE: RateLimit;
  RL_DEVICE: RateLimit;
}

const invalid = () => jsonResponse(403, { code: "invalid_request" });
const busy = () => jsonResponse(429, { code: "rate_limited" });
const cborOptions = { maxDepth: 8, rejectDuplicateKeys: true };
const lifetime = 31 * 86400;

// Only the Apple certificate step is replaceable by an offline fixture. Even
// fixture keys have to sign a real App Attest assertion for this exact request.
export type Attest = (params: VerifyAttestationParams) => {
  keyId: string; publicKey: string; environment: "production" | "development";
};

const verifyApple = (nowMs: number): Attest => params => {
  const { attStmt } = cbor<{ attStmt: { x5c: Uint8Array[] } }>(params.attestation, cborOptions);
  if (!Array.isArray(attStmt.x5c) || attStmt.x5c.length !== 2) throw new Error("Invalid chain");
  for (const [index, der] of attStmt.x5c.entries()) {
    if (!(der instanceof Uint8Array)) throw new Error("Invalid certificate");
    const cert = new X509Certificate(der);
    if (cert.ca !== (index === 1) || !(Date.parse(cert.validFrom) <= nowMs && nowMs < Date.parse(cert.validTo))) {
      throw new Error("Invalid certificate");
    }
  }
  // Pinned Apple root, certificate signatures, nonce extension, credential ID,
  // RP ID hash, zero initial counter and production/development AAGUID.
  return verifyAttestation(params);
};

function base64(value: unknown, max: number) {
  if (typeof value !== "string" || !value.length || value.length > max) throw new Error("Invalid field");
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) throw new Error("Invalid encoding");
  return bytes;
}

export async function enroll(body: Record<string, unknown>, env: EnrollmentEnv, issue: boolean,
  seconds: () => number, attest?: Attest) {
  // These are the signed companion's identifiers, never supplied by the caller.
  if (env.APP_ATTEST_ENABLED !== "true" || env.APNS_TEAM_ID !== "R2LSGQ532L" || env.APNS_TOPIC !== "dev.toolroll.ios"
    || !/^[\w-]{43}$/.test(env.PUSH_ROUTE_KEY)) return jsonResponse(503, { code: "unavailable" });
  const root = decode(env.PUSH_ROUTE_KEY);
  const { relayMachinePub, deviceToken, keyId, challenge, attestation, assertion, keyReceipt } = body;
  if (Object.keys(body).length !== (issue ? 3 : 6) ||
    typeof relayMachinePub !== "string" || relayMachinePub.length !== 43 ||
    typeof deviceToken !== "string" || !/^(?:[0-9a-f]{2}){32,128}$/.test(deviceToken) ||
    typeof keyId !== "string" || !/^[A-Za-z0-9+/]{43}=$/.test(keyId) ||
    Buffer.from(keyId, "base64").toString("base64") !== keyId) return invalid();
  const pub = Buffer.from(relayMachinePub, "base64url");
  if (pub.toString("base64url") !== relayMachinePub || !pub.some(Boolean)) return invalid();
  const mid = await deriveMachineId(pub);
  const now = seconds();
  if (!(await env.RL_MACHINE.limit({ key: "enroll:" + mid })).success ||
    !(await env.RL_DEVICE.limit({ key: "enroll:" + await deviceBucket(env, deviceToken, now) })).success) return busy();

  const key = hkdfSync("sha256", root, env.PUSH_HOST, "toolroll-push-enroll-v1", 32);
  const identity = [env.PUSH_HOST, env.APNS_ENV, env.APNS_TEAM_ID, env.APNS_TOPIC, keyId];
  const mac = (...fields: string[]) => createHmac("sha256", new Uint8Array(key)).update([...identity, ...fields].join("\0")).digest();
  const signChallenge = (stamp: string) => mac("challenge", relayMachinePub, deviceToken, stamp);
  if (issue) {
    const stamp = now + "." + encode(crypto.getRandomValues(new Uint8Array(24)));
    return jsonResponse(200, { challenge: stamp + "." + signChallenge(stamp).toString("base64url"), exp: now + 60 });
  }
  if (typeof challenge !== "string" || !/^\d{10}\.[\w-]{32}\.[\w-]{43}$/.test(challenge)) return invalid();
  const issued = Number(challenge.slice(0, 10));
  const expires = issued + 60;
  if (issued > now || expires <= now) return invalid();
  try {
    if (!timingSafeEqual(signChallenge(challenge.slice(0, -44)), decode(challenge.slice(-43)))) return invalid();
    const app = { teamIdentifier: env.APNS_TEAM_ID, bundleIdentifier: env.APNS_TOPIC };
    const payload = ["toolroll-push-enroll-v1", ...identity, relayMachinePub, deviceToken, challenge].join("\0");
    const signKey = (pem: string) => mac("attested-key", pem);
    let publicKey: string;
    if (typeof keyReceipt === "string" && keyReceipt.length < 512 && attestation === undefined) {
      // Apple attests a key once. The phone carries its authenticated public
      // key back on renewal, and must still prove possession on every request.
      const [pem, tag, extra] = keyReceipt.split(".");
      if (!pem || !tag || extra !== undefined) return invalid();
      const expectedTag = signKey(pem), actualTag = decode(tag);
      if (actualTag.length !== expectedTag.length || !timingSafeEqual(expectedTag, actualTag)) return invalid();
      publicKey = Buffer.from(decode(pem)).toString();
    } else if (keyReceipt === undefined) {
      const verified = (attest ?? verifyApple(now * 1000))({ ...app, keyId, challenge: payload, attestation: base64(attestation, 24576),
        allowDevelopmentEnvironment: env.APNS_ENV === "sandbox" });
      if (verified.keyId !== keyId || verified.environment !== (env.APNS_ENV === "production" ? "production" : "development")) return invalid();
      publicKey = verified.publicKey;
    } else return invalid();
    const bytes = base64(assertion, 4096);
    const { authenticatorData } = cbor<{ authenticatorData: Uint8Array }>(bytes, cborOptions);
    if (!(authenticatorData instanceof Uint8Array) || authenticatorData.length < 37) return invalid();
    // Stateless: verify a positive counter and fresh challenge, never infer a
    // globally monotonic counter without a device registry.
    verifyAssertion({ ...app, payload, assertion: bytes, publicKey, signCount: 0 });
    const iat = seconds();
    if (iat < issued || expires <= iat) return invalid();
    if (!reserve({ tr_mid: "enroll:" + mid, jti: challenge, exp: expires }, iat)) return busy();
    const exp = iat + lifetime;
    const cap = await sealRoute(env, { relayMachinePub, token: deviceToken, iat, exp });
    const pem = Buffer.from(publicKey).toString("base64url");
    return jsonResponse(200, { cap, exp, keyReceipt: pem + "." + signKey(pem).toString("base64url") });
  } catch {
    return invalid();
  }
}
