import { jsonResponse, readJsonObject } from "../../cloudflare/src/contract.js";
import { authenticate, deviceBucket, reserve } from "./auth.js";
import { deliver } from "./apns.js";
import { enroll, type Attest, type EnrollmentEnv } from "./enroll.js";

const busy = () => jsonResponse(429, { code: "rate_limited" });

// Dependency injection is local to construction, never a request or Worker binding.
export function createWorker(attest?: Attest, seconds = () => Math.floor(Date.now() / 1000)) {
  return {
    async fetch(request: Request, env: EnrollmentEnv): Promise<Response> {
      try {
        const base = "https://" + env.PUSH_HOST + "/v1/ios/";
        const challenge = request.url === base + "enroll/challenge";
        const enrollment = request.url === base + "enroll";
        if (request.method !== "POST" || (!challenge && !enrollment && request.url !== base + "alert")) {
          return jsonResponse(404, { code: "not_found" });
        }
        if (!env.APNS_TOPIC || !env.APNS_KEY_ID || !env.APNS_TEAM_ID || !env.APNS_P8 || !env.PUSH_ROUTE_KEY
          || (env.APNS_ENV !== "production" && env.APNS_ENV !== "sandbox")) return jsonResponse(503, { code: "unavailable" });
        if (!(await env.RL_CLIENT.limit({ key: request.headers.get("cf-connecting-ip") ?? "unknown" })).success) return busy();
        const max = enrollment ? 32768 : 8192; // Includes Apple's CBOR certificate chain and receipt.
        if (Number(request.headers.get("content-length")) > max) return jsonResponse(413, { code: "too_large" });
        const body = await readJsonObject(request, max);
        if (!body) return jsonResponse(400, { code: "invalid_request" });
        if (challenge || enrollment) return await enroll(body, env, challenge, seconds, attest);
        const now = seconds();
        const delivery = await authenticate(body, env, now).catch(() => null);
        if (!delivery) return jsonResponse(403, { code: "invalid_request" });
        if (!(await env.RL_MACHINE.limit({ key: delivery.tr_mid })).success ||
          !(await env.RL_DEVICE.limit({ key: await deviceBucket(env, delivery.token, now) })).success ||
          !reserve(delivery, seconds())) return busy();
        return await deliver(env, delivery, now);
      } catch {
        // Do not expose fetch exceptions (including provider URLs) to logs or callers.
        return jsonResponse(503, { code: "unavailable" });
      }
    },
  };
}

export default createWorker();
