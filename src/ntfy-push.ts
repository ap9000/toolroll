import { lookup } from "node:dns/promises";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { request as http } from "node:http";
import { request as https } from "node:https";
import { isIP } from "node:net";
import { join } from "node:path";
import { claimNotifications, finalizeNotification, notificationClaimHeld, notificationDestination } from "./notification-delivery.js";
import { releaseReadyObsolete } from "./release-approval.js";
import { isPublicAddress, type Lookup } from "./scout-net.js";
import type { Notification, Store } from "./store.js";

type Target = { url: URL; token?: string; showTitles: boolean };
const loopback = (host: string) => host === "localhost" || host === "127.0.0.1" || host === "::1";
const bare = (url: URL) => url.hostname.replace(/^\[|\]$/g, "");

// A file may never select where an environment credential or preview goes.
// Bind all three settings to the same source. No project config or token files.
function targetOf(dir: string, env: NodeJS.ProcessEnv): Target | null {
  let raw: unknown = env["TOOLROLL_NTFY_URL"];
  let showTitles = env["TOOLROLL_NTFY_SHOW_TITLES"] === "1";
  const token = env["TOOLROLL_NTFY_TOKEN"];
  if (raw === undefined) {
    if (token !== undefined) return null;
    let fd: number | undefined;
    try {
      const path = join(dir, "ntfy.json");
      const file = lstatSync(path);
      if (!file.isFile()) return null;
      fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== file.dev || stat.ino !== file.ino || stat.size > 4096 ||
          (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o022) !== 0))) return null;
      const bytes = Buffer.alloc(stat.size);
      if (readSync(fd, bytes) !== stat.size) return null;
      const config: unknown = JSON.parse(bytes.toString("utf8"));
      if (!config || typeof config !== "object" || Array.isArray(config)) return null;
      const record = config as Record<string, unknown>;
      if (Object.keys(record).some(key => key !== "url" && key !== "showTitles")) return null;
      if (record["showTitles"] !== undefined && typeof record["showTitles"] !== "boolean") return null;
      raw = record["url"];
      showTitles = record["showTitles"] === true;
    } catch { return null; } finally { if (fd !== undefined) closeSync(fd); }
  }
  if (typeof raw !== "string" || raw.length > 2048 || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  const host = bare(url);
  if (url.origin + url.pathname !== raw || !/^\/[A-Za-z0-9_-]{1,64}$/.test(url.pathname) ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && loopback(host))) ||
      (isIP(host) && !loopback(host) && !isPublicAddress(host)) ||
      (token !== undefined && !/^[A-Za-z0-9._~-]{1,512}$/.test(token))) return null;
  return { url, showTitles, ...(token !== undefined && { token }) };
}

const resolveHost: Lookup = async host => (await lookup(host, { all: true })).map(entry => entry.address);

// Even a subject or task name can be copied from a prompt. Only machine-authored
// class titles reach the ntfy server, never free text.
const titles = {
  decision: "Decision needed", pick: "Choose a result", merge: "Review a pull request",
  attention: "Attention needed", progress: "Checks in progress",
};

function publish(target: Target, row: Notification, resolve: Lookup, held: () => boolean): Promise<number> {
  const { url, token, showTitles } = target;
  const host = bare(url);
  const title = showTitles && row.pushClass && Object.hasOwn(titles, row.pushClass)
    ? "Toolroll: " + titles[row.pushClass] : "Toolroll";
  const send = url.protocol === "https:" ? https : http;
  // Pin the checked IP at connection time, preserving Host, SNI and TLS
  // verification. No pooled socket, proxy, redirect or response body is used.
  // Recheck the claim here too: Node skips custom lookup for IP literals.
  if (!held()) return Promise.reject(new Error("Unavailable destination"));
  return new Promise((done, reject) => {
    const req = send(url, {
      method: "POST", agent: false,
      signal: AbortSignal.timeout(10_000),
      headers: { "Content-Type": "text/plain; charset=utf-8", "X-Title": title, "X-Cache": "no",
        ...(token && { Authorization: "Bearer " + token }) },
      lookup: (_name, opts, callback) => {
        const addresses = host === "localhost" ? Promise.resolve(["127.0.0.1"]) : isIP(host) ? Promise.resolve([host]) : resolve(host);
        void addresses.then(all => {
          const ip = all[0];
          if (!ip || !all.every(address => isIP(address) && (loopback(host) ? loopback(address) : isPublicAddress(address))) || !held()) {
            throw new Error("Unavailable destination");
          }
          if (opts.all) callback(null, all.map(address => ({ address, family: isIP(address) })));
          else callback(null, ip, isIP(ip));
        }).catch(() => callback(new Error("Unavailable destination"), "", 0));
      },
    }, response => {
      done(response.statusCode ?? 0);
      response.destroy();
    });
    req.on("error", reject);
    req.end("Open Toolroll to see the update.");
  });
}

export async function ntfyPass(store: Store, options: {
  configDir: string; clock: () => Date; owner: string; env?: NodeJS.ProcessEnv; resolve?: Lookup;
}) {
  const { clock, owner } = options;
  const target = targetOf(options.configDir, options.env ?? process.env);
  if (!target || store.isDemo()) return undefined;
  const destination = notificationDestination("ntfy", target.url.href);
  const report = { sent: 0, failed: 0 };
  for (const row of claimNotifications(store, destination, owner, clock())) {
    const held = () => notificationClaimHeld(store, row, owner, clock());
    if (!held()) continue;
    if (!row.pushClass || store.leadQuiet(row) || releaseReadyObsolete(store, row) ||
        /^lead-promise:(telegram|slack|discord|teams):/.test(row.dedupeKey)) {
      finalizeNotification(store, row, owner, { ok: true, receipt: "skipped:quiet" }, clock());
      continue;
    }
    const status = await publish(target, row, options.resolve ?? resolveHost, held).catch(() => 0);
    const ok = status >= 200 && status < 300;
    const saved = finalizeNotification(store, row, owner, ok ? { ok, receipt: "ntfy" }
      : { ok, error: status ? "ntfy answered " + status : "ntfy delivery failed" }, clock());
    if (ok && saved) report.sent++;
    else report.failed++;
  }
  return report;
}
