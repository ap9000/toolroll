import { jsonResponse, readJsonObject } from "../../cloudflare/src/contract.js";
import { authenticate, deviceBucket, reserve } from "./auth.js";
import { deliver, type Provider } from "./apns.js";

interface Env extends Provider {
  RL_CLIENT: RateLimit;
  RL_MACHINE: RateLimit;
  RL_DEVICE: RateLimit;
}

const seconds = () => Math.floor(Date.now() / 1000);
const busy = () => jsonResponse(429, { code: "rate_limited" });

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      if (request.method !== "POST" || request.url !== "https://" + env.PUSH_HOST + "/v1/ios/alert") {
        return jsonResponse(404, { code: "not_found" });
      }
      if (!env.APNS_TOPIC || !env.APNS_KEY_ID || !env.APNS_TEAM_ID || !env.APNS_P8 || !env.PUSH_ROUTE_KEY
        || (env.APNS_ENV !== "production" && env.APNS_ENV !== "sandbox")) return jsonResponse(503, { code: "unavailable" });
      if (!(await env.RL_CLIENT.limit({ key: request.headers.get("cf-connecting-ip") ?? "unknown" })).success) return busy();
      if (Number(request.headers.get("content-length")) > 8192) return jsonResponse(413, { code: "too_large" });
      const body = await readJsonObject(request, 8192);
      if (!body) return jsonResponse(400, { code: "invalid_request" });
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
