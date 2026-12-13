import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { PipeCdpClient } from "./browser-control.js";
import { imageMime } from "./canvas-reads.js";
import type { ReadPage } from "./canvas-server.js";
import { chromeLaunchArgs } from "./chrome-launch.js";

const blocked = { method: "Fetch.failRequest", params: { errorReason: "BlockedByClient" } };
const policy = [
  "default-src 'self'", "script-src 'self' 'unsafe-inline' 'unsafe-eval'", "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:", "font-src 'self' data:", "worker-src 'none'", "frame-src 'none'", "object-src 'none'",
  "base-uri 'self'", "form-action 'none'", "sandbox allow-scripts allow-same-origin",
].join("; ");

function permitted(origin: string, url: string): boolean {
  try {
    const parsed = new URL(url);
    return url.startsWith(origin + "/") && parsed.origin === origin && !parsed.username && !parsed.password;
  } catch { return false; }
}

// Never continue a browser request. Only return bytes obtained over the verified server
// socket. Do not propagate cookies, authentication challenges, reporting, preload or Alt-Svc.
export async function servePausedRequest(origin: string, request: { url: string; method: string }, read: ReadPage) {
  if (request.method !== "GET" || !permitted(origin, request.url)) return blocked;
  const { pathname, search } = new URL(request.url);
  if (pathname.startsWith("//")) return blocked;
  const { status, headers, body } = await read(pathname + search);
  const responseHeaders = [{ name: "Content-Security-Policy", value: policy }];
  if (status >= 300 && status < 400) {
    const location = headers["location"];
    if (typeof location !== "string") return blocked;
    const next = new URL(location, request.url).href;
    if (!permitted(origin, next)) return blocked;
    responseHeaders.push({ name: "Location", value: next });
  }
  for (const name of ["content-type", "content-encoding", "content-security-policy"]) {
    const value = headers[name];
    if (typeof value === "string") responseHeaders.push({ name, value });
  }
  return { method: "Fetch.fulfillRequest", params: { responseCode: status, responseHeaders, body: body.toString("base64") } };
}

export async function renderLive(browser: string, port: number, path: string, viewport: string, read: ReadPage, signal: AbortSignal, fullResolution = false): Promise<Buffer> {
  const origin = "http://127.0.0.1:" + port;
  const profile = mkdtempSync(join(tmpdir(), "so-cmd-canvas-browser-"));
  try {
    // No default bypass for loopback, no direct DNS, WebRTC, extensions, persistent
    // profile or debugging socket. Anything outside the attached target stays offline.
    const args = chromeLaunchArgs([
      "--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run", "--no-default-browser-check",
      "--disable-background-networking", "--disable-extensions", "--disable-sync", "--disable-quic",
      "--host-resolver-rules=MAP * ~NOTFOUND", "--proxy-server=http://offline.invalid:80", "--proxy-bypass-list=<-loopback>",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--disable-features=MediaRouter",
      "--user-data-dir=" + profile, "--remote-debugging-pipe", "about:blank",
    ], { ephemeral: true });
    const child = spawn(browser, args, {
      cwd: profile, stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], signal, timeout: 25_000, killSignal: "SIGKILL",
      env: { HOME: profile, TMPDIR: profile, PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" },
    });
    const client = new PipeCdpClient(child.stdio[3] as Writable, child.stdio[4] as Readable);
    const closed = new Promise<void>(resolve => {
      child.once("error", () => client.close());
      child.once("close", () => { client.close(); resolve(); });
    });
    try {
      const { targetId } = await client.send("Target.createTarget", { url: "about:blank" });
      const { sessionId } = await client.send("Target.attachToTarget", { targetId, flatten: true });
      if (typeof sessionId !== "string") throw new Error();
      client.sessionId = sessionId;
      await client.send("Page.enable");
      await client.send("Page.setLifecycleEventsEnabled", { enabled: true });
      await client.send("Network.enable");
      await client.send("Network.setBypassServiceWorker", { bypass: true });
      await client.send("Network.setCacheDisabled", { cacheDisabled: true });
      const [width, height] = viewport.split(",").map(Number);
      await client.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: fullResolution ? 2 : 1, mobile: width === 390 });
      // A module-heavy page can ask for dozens of scripts at once. Queue them
      // behind a small number of verified sockets instead of dropping assets.
      const lanes = Array.from({ length: 8 }, () => Promise.resolve());
      let count = 0, denied = false, ended = false;
      client.on("Fetch.requestPaused", event => {
        const { requestId, resourceType } = event;
        const request = event["request"] as { url: string; method: string };
        const lane = count++ % lanes.length;
        if (count > 512) { client.close(); return; }
        const serve = async () => {
          if (ended) return;
          const result = await servePausedRequest(origin, request, read).catch(() => blocked);
          if (resourceType === "Document" && (result === blocked || ("responseCode" in result.params && result.params.responseCode >= 400))) denied = true;
          await client.send(result.method, { requestId, ...result.params });
        };
        lanes[lane] = lanes[lane]!.then(serve).catch(() => client.close());
      });
      await client.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
      const idle = new Set<unknown>();
      let wake: (() => void) | undefined;
      client.on("Page.lifecycleEvent", event => {
        if (event["name"] === "networkIdle") { idle.add(event["loaderId"]); wake?.(); }
      });
      client.onClose(() => { ended = true; wake?.(); });
      const nav = await client.send("Page.navigate", { url: origin + path });
      if (!nav["loaderId"] || nav["errorText"]) throw new Error();
      while (!ended && !idle.has(nav["loaderId"])) await new Promise<void>(resolve => { wake = resolve; });
      const tree = await client.send("Page.getFrameTree");
      const url = (tree["frameTree"] as { frame: { url: string } }).frame.url;
      if (denied || !permitted(origin, url)) throw new Error();
      const shot = await client.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
      if (denied || typeof shot["data"] !== "string" || shot["data"].length > 24 * 1024 * 1024) throw new Error();
      const bytes = Buffer.from(shot["data"], "base64");
      if (imageMime(bytes) !== "image/png") throw new Error();
      return bytes;
    } finally {
      client.close();
      child.kill("SIGKILL");
      await closed;
    }
  } catch {
    throw new Error(`Couldn’t capture ${path}. Check that it loads from ${origin} without leaving that address.`);
  } finally {
    // Chrome's helpers can still be writing just after the main process exits (ENOTEMPTY); retry, and never let
    // a leftover temp folder turn a finished capture into a failure.
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* best effort */ }
  }
}
