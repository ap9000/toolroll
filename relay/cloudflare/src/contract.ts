/**
 * The relay contract as the Cloudflare worker uses it: the shared protocol (src/companion/relay-core.ts, also the
 * reference relay's) plus the Workers Response and body helpers. Node tests import this file directly and compare it
 * with test/fixtures/companion-wire.json and test/fixtures/companion-relay-contract.json.
 */
export * from "../../../src/companion/relay-core.js";
import type { Refusal } from "../../../src/companion/relay-core.js";

export function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers } });
}

export const refusalResponse = (refusal: Refusal): Response => jsonResponse(refusal.status, { error: refusal.code }, {
  "toolroll-relay-error": refusal.code, date: new Date().toUTCString(), ...(refusal.retryAfterSec !== undefined ? { "retry-after": String(refusal.retryAfterSec) } : {}),
});

/** Reads a JSON object body of at most `max` bytes, strict UTF-8 (null when longer, malformed or not an object). */
export async function readJsonObject(request: Request, max: number): Promise<Record<string, unknown> | null> {
  const declared = Number(request.headers.get("content-length") ?? "NaN");
  if (Number.isFinite(declared) && declared > max) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (request.body !== null) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) { await reader.cancel().catch(() => {}); return null; }
      chunks.push(value);
    }
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) { all.set(chunk, at); at += chunk.byteLength; }
  try {
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(all)) as unknown;
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
