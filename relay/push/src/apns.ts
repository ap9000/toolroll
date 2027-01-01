import { encode, utf8, type Authority, type Delivery } from "./auth.js";
import { jsonResponse } from "../../cloudflare/src/contract.js";

export interface Provider extends Authority {
  APNS_P8: string;
  APNS_KEY_ID: string;
  APNS_TEAM_ID: string;
}

let cached: { key: string; issued: number; jwt: Promise<string> } | undefined;

async function mint(env: Provider, now: number) {
  const der = env.APNS_P8.replace(/-----[A-Z ]+-----|\s/g, "");
  const key = await crypto.subtle.importKey("pkcs8", Uint8Array.from(atob(der), c => c.charCodeAt(0)),
    { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const part = (obj: object) => encode(utf8(JSON.stringify(obj)));
  const jwt = part({ alg: "ES256", kid: env.APNS_KEY_ID }) + "." + part({ iss: env.APNS_TEAM_ID, iat: now });
  return jwt + "." + encode(new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, utf8(jwt))));
}

export async function providerToken(env: Provider, now: number) {
  const key = [env.APNS_TEAM_ID, env.APNS_KEY_ID, env.APNS_P8].join("\0");
  if (!cached || cached.key !== key || now < cached.issued || now - cached.issued >= 45 * 60) {
    cached = { key, issued: now, jwt: mint(env, now) };
  }
  const entry = cached;
  try { return await entry.jwt; }
  catch (error) {
    if (entry === cached) cached = undefined;
    throw error;
  }
}

export async function deliver(env: Provider, delivery: Delivery, now: number) {
  const { token, tr_mid, tr_ct, kind, jti, exp } = delivery;
  const alert = kind === "alert";
  const aps = alert ? { "mutable-content": 1, alert: { title: "Toolroll", body: "Update from your Mac" } } : { "content-available": 1 };
  const body = JSON.stringify({ aps, tr_v: 1, tr_mid, tr_ct });
  if (utf8(body).length > 4096) return jsonResponse(413, { code: "too_large" });
  const host = env.APNS_ENV === "production" ? "api.push.apple.com" : "api.sandbox.push.apple.com";
  const jwt = await providerToken(env, now);
  const upstream = await fetch("https://" + host + "/3/device/" + token, {
    method: "POST", body, redirect: "manual", signal: AbortSignal.timeout(10_000),
    headers: {
      authorization: "bearer " + jwt, "content-type": "application/json", "apns-topic": env.APNS_TOPIC,
      "apns-push-type": alert ? "alert" : "background", "apns-priority": alert ? "10" : "5",
      "apns-collapse-id": jti, "apns-expiration": String(exp),
    },
  });
  if (upstream.status === 200) {
    await upstream.body?.cancel();
    return jsonResponse(200, { code: "accepted" });
  }
  const failure = await upstream.json<{ reason?: string; timestamp?: number }>().catch(() => null);
  if (upstream.status === 410 || (upstream.status === 400 && failure?.reason === "BadDeviceToken")) {
    return jsonResponse(410, { code: "registration_expired",
      ...(Number.isSafeInteger(failure?.timestamp) && { invalidSince: failure?.timestamp }) });
  }
  if (failure?.reason === "ExpiredProviderToken" && await cached?.jwt === jwt) cached = undefined;
  if (upstream.status === 429) return jsonResponse(429, { code: "busy" });
  return jsonResponse(upstream.status === 400 ? 422 : 503, { code: "provider_error" });
}
