// Whether the configured HTTPS console answers, and if not, why (the deployment's console checks, deploy-phases.mjs).
//
// Seen 2026-11-29: a deployment refused "The configured HTTPS console (...) does not answer ... Bring it back (for
// example `tailscale up`)" while Tailscale's HTTPS front was up: only this Mac's own Tailscale DNS resolver had dropped,
// so this Mac couldn't resolve its own tailnet name. Every other device could reach the console.
//
// When the plain ask fails and the console's host is a tailnet name (*.ts.net) that this Mac can't resolve, the console
// is asked once more at this Mac's own Tailscale address (100.64.0.0/10, from its network interfaces) — the name
// resolution alone is replaced. TLS is unchanged: the connection names the configured host (SNI), and its certificate
// is verified for the configured host by the default trust store, exactly as the plain ask would. A certificate that
// isn't the host's, or a machine that isn't serving it, answers nothing here. Answered that way, the console is
// reachable and the deployment says the true cause ("this Mac's Tailscale DNS isn't resolving its own name"); not
// answered, the refusal names it. Nothing here runs the Tailscale CLI or changes any setting.
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { networkInterfaces } from "node:os";

/** Tailscale's MagicDNS names: <machine>.<tailnet>.ts.net. */
export function isTailnetName(host) {
  return typeof host === "string" && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net$/i.test(host);
}

/** This machine's own Tailscale IPv4 addresses: an interface address in 100.64.0.0/10 (Tailscale's CGNAT range). */
export function ownTailnetAddresses(interfaces = networkInterfaces()) {
  const found = [];
  for (const list of Object.values(interfaces ?? {})) {
    for (const one of list ?? []) {
      if (one.internal || (one.family !== "IPv4" && one.family !== 4)) continue;
      const [a, b] = String(one.address).split(".").map(Number);
      if (a === 100 && b >= 64 && b <= 127 && !found.includes(one.address)) found.push(one.address);
    }
  }
  return found;
}

/** Whether `host` resolves here: ok, or the resolver's error code (ENOTFOUND, EAI_AGAIN, ...). */
export async function resolves(host, lookup = dnsLookup) {
  try { await lookup(host); return { ok: true }; }
  catch (error) { return { ok: false, code: error?.code ?? "unresolved" }; }
}

/**
 * GET `url` with the name resolved to `address`: everything else as for the URL itself — the TLS server name and the
 * certificate check are for the URL's own host (the default agentless https request, never rejectUnauthorized: false).
 * `request` is node:https's, injectable for tests. Answers { status } or null.
 */
export function getVia(url, address, { request = httpsRequest, timeoutMs = 10_000 } = {}) {
  return new Promise(resolveAnswer => {
    let settled = false;
    const done = value => { if (!settled) { settled = true; resolveAnswer(value); } };
    const lookup = (_host, options, callback) => {
      const cb = typeof options === "function" ? options : callback;
      if (typeof options === "object" && options?.all) cb(null, [{ address, family: 4 }]);
      else cb(null, address, 4);
    };
    let req;
    try {
      req = request(url, { method: "GET", agent: false, lookup, timeout: timeoutMs, headers: { accept: "text/html" } }, response => {
        done({ ok: response.statusCode >= 200 && response.statusCode < 300, status: response.statusCode });
        response.resume();
        response.destroy();
      });
    } catch { done(null); return; }
    req.on("timeout", () => { req.destroy(); done(null); });
    req.on("error", () => done(null));
    req.end();
  });
}

const answered = response => Boolean(response) && (response.ok || response.status === 303 || response.status === 302);

/**
 * Ask the configured console at `url`. Answers { response, note, cause }: `response` the answer that counts (null or a
 * non-answer when it doesn't answer); `note` the true cause when it answered only at this Mac's own address; `cause` why
 * it can't be reached, when that is more than "it doesn't answer". `fetch` is the plain ask (the deployment's own).
 * @param {string} url
 * @param {{ fetch: (url: string, init: { redirect: "manual", signal: AbortSignal }) => Promise<unknown>, lookup?: (host: string) => Promise<unknown>, interfaces?: () => NodeJS.Dict<import("node:os").NetworkInterfaceInfo[]>, via?: (target: string, address: string, timeoutMs: number) => Promise<unknown>, timeoutMs?: number }} effects
 */
export async function reachConsole(url, { fetch, lookup = dnsLookup, interfaces = () => networkInterfaces(), via = (target, address, timeoutMs) => getVia(target, address, { timeoutMs }), timeoutMs = 10_000 }) {
  const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs) }).catch(() => null);
  if (answered(response)) return { response, note: null, cause: null };
  let parsed;
  try { parsed = new URL(url); } catch { return { response, note: null, cause: null }; }
  const host = parsed.hostname;
  if (parsed.protocol !== "https:" || !isTailnetName(host)) return { response, note: null, cause: null };
  const resolved = await resolves(host, lookup);
  // The name resolves: the console really doesn't answer; nothing more to learn here.
  if (resolved.ok) return { response, note: null, cause: null };
  const own = ownTailnetAddresses(interfaces());
  if (own.length === 0) return { response, note: null, cause: `this Mac can't resolve ${host} (${resolved.code}) and has no Tailscale address of its own, so Tailscale looks disconnected here` };
  for (const address of own) {
    const direct = await via(url, address, timeoutMs).catch(() => null);
    if (answered(direct)) {
      return { response: direct, cause: null,
        note: `this Mac's Tailscale DNS isn't resolving its own name (${host}: ${resolved.code}); the console answered at this Mac's own Tailscale address ${address}, its certificate verified for ${host}` };
    }
  }
  return { response, note: null, cause: `this Mac's Tailscale DNS isn't resolving its own name (${host}: ${resolved.code}), and the console didn't answer at this Mac's own Tailscale address (${own.join(", ")}) either` };
}
