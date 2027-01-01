import { deriveMachineId } from "../../cloudflare/src/contract.js";

export const utf8 = (s: string) => new TextEncoder().encode(s);
export const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
function decode(text: string) {
  const raw = Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), ch => ch.charCodeAt(0));
  if (encode(raw) !== text) throw new Error("Invalid encoding");
  return raw;
}

export interface Authority {
  PUSH_HOST: string;
  PUSH_ROUTE_KEY: string;
  APNS_TOPIC: string;
  APNS_ENV: "production" | "sandbox";
}

interface Route {
  relayMachinePub: string;
  token: string;
  iat: number;
  exp: number;
}

const binding = (env: Authority) => utf8(["toolroll-push-route-v1", env.PUSH_HOST, env.APNS_TOPIC, env.APNS_ENV].join("\0"));

async function routeKey(env: Authority) {
  const bytes = decode(env.PUSH_ROUTE_KEY);
  if (bytes.length !== 32) throw new Error("Invalid route key");
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}

// Trusted enrollment tool only. Never exposed as a Worker endpoint. The issuer must
// first verify control of the destination and the pairing with this exact Mac.
export async function sealRoute(env: Authority, route: Route) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: binding(env) },
    await routeKey(env), utf8(JSON.stringify(route)));
  return encode(new Uint8Array([...iv, ...new Uint8Array(sealed)]));
}

function current(iat: unknown, exp: unknown, now: number, ttl: number): boolean {
  return typeof iat === "number" && typeof exp === "number" && Number.isSafeInteger(iat) && Number.isSafeInteger(exp)
    && iat <= now && exp > now && exp - iat <= ttl;
}

export async function authenticate(body: Record<string, unknown>, env: Authority, now: number) {
  const { cap, tr_ct, tr_mid, tr_v, iat, exp, jti, sig, kind } = body;
  if (Object.keys(body).length !== 9 || tr_v !== 1 || (kind !== "alert" && kind !== "withdraw")
    || typeof tr_mid !== "string" || !/^[a-z2-7]{26}$/.test(tr_mid)
    || typeof tr_ct !== "string" || !/^[A-Za-z0-9+/]{1403}=$/.test(tr_ct)
    || btoa(atob(tr_ct)) !== tr_ct
    || typeof jti !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(jti)
    || typeof cap !== "string" || cap.length > 2048 || typeof sig !== "string" || sig.length !== 86
    || !current(iat, exp, now, 300)) return null;
  const raw = decode(cap);
  const opened = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(0, 12), additionalData: binding(env) },
    await routeKey(env), raw.slice(12));
  const route = JSON.parse(new TextDecoder().decode(opened)) as Route;
  if (!current(route.iat, route.exp, now, 31 * 86400) || typeof route.token !== "string"
    || !/^(?:[0-9a-f]{2}){32,128}$/.test(route.token) || typeof route.relayMachinePub !== "string") return null;
  const pub = decode(route.relayMachinePub);
  if (pub.length !== 32 || await deriveMachineId(pub) !== tr_mid) return null;
  const key = await crypto.subtle.importKey("raw", pub, "Ed25519", false, ["verify"]);
  // Include the registered token in the transcript, never as a separate wire field.
  const msg = ["toolroll-push-request-v1", env.PUSH_HOST, "POST", "/v1/ios/alert", env.APNS_ENV,
    tr_mid, route.token, kind, iat, exp, jti, cap, tr_ct].join("\0");
  if (!await crypto.subtle.verify("Ed25519", key, decode(sig), utf8(msg))) return null;
  return { token: route.token, tr_mid, tr_ct, kind, jti, exp: Math.min(route.exp, exp as number) };
}

export type Delivery = NonNullable<Awaited<ReturnType<typeof authenticate>>>;

// No durable replay ledger. Fail closed at capacity, never evict a live entry.
const used = new Map<string, number>();
let sweepAt = 0;
export function reserve({ jti, tr_mid, exp }: Delivery, now: number) {
  if (now >= sweepAt) {
    for (const [id, until] of used) if (until <= now) used.delete(id);
    sweepAt = now + 10;
  }
  const id = tr_mid + jti;
  if (exp <= now || used.has(id) || used.size >= 32768) return false;
  used.set(id, exp);
  return true;
}

// Separate rate-limit namespace and rotating keyed identifier, never the device token.
export async function deviceBucket(env: Authority, token: string, now: number) {
  const root = await crypto.subtle.importKey("raw", decode(env.PUSH_ROUTE_KEY), "HKDF", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey({
    name: "HKDF", hash: "SHA-256", salt: utf8(env.PUSH_HOST), info: utf8("toolroll-push-rate-v1"),
  }, root, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign"]);
  return encode(new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8("device\0" + Math.floor(now / 3600) + "\0" + token))));
}
