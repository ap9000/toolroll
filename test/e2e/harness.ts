import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deflateSync, crc32 } from "node:zlib";
import type { CdpTransport } from "../../src/browser-control.js";
import type { PairingQrPayload } from "../../src/companion/daemon.js";
import { FrameType } from "../../src/companion/framing.js";
import { generateEd25519KeyPair } from "../../src/companion/relay-auth.js";
import { tailscaleStandIn } from "../../scripts/isolated-env.mjs";
import { PairingPhone, PhoneSession, PhoneSocket, hostedUrlOf, type PairedPhone } from "../companion-phone.js";
import { testPort } from "../free-port.js";

export const REPO_ROOT = resolve(import.meta.dirname, "../..");
export const BIN_PATH = join(REPO_ROOT, "dist", "bin.js");

const AGENT_VARS = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "GEMINI_CLI", "CURSOR_AGENT", "OPENCODE", "GOOSE_TERMINAL", "AIDER_CHAT", "CODEX_SANDBOX", "CODEX_SANDBOX_NETWORK_DISABLED", "CODEX_THREAD_ID", "CODEX_CI", "CODEX_MANAGED_BY_NPM", "CODEX_MANAGED_BY_BUN"];

/** Handed out already in this process, and perhaps not listened on yet. */
const handed = new Set<number>();
export async function freePort(): Promise<number> {
  const listen = (s: Server, port: number, host: string) => new Promise<number | null>(res => {
    s.once("error", () => res(null));
    s.listen({ port, host, exclusive: true }, () => res((s.address() as { port: number }).port));
  });
  for (let i = 0; i < 64; i++) {
    const tried = testPort();
    if (handed.has(tried)) continue;
    const s4 = createServer();
    const port = await listen(s4, tried, "127.0.0.1");
    await new Promise<void>(r => (s4.listening ? s4.close(() => r()) : r()));
    if (port !== null) { handed.add(port); return port; }
  }
  throw new Error("unable to find a free loopback port");
}

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
  json: Record<string, unknown> | null;
}

export interface E2EServer {
  baseUrl: string;
  port: number;
  setupCode?: string;
  pid: number;
  stop: () => Promise<void>;
}

export interface E2ERelay {
  url: string;
  publicHost: string;
  port: number;
  stop: () => Promise<void>;
}

export class HttpSession {
  cookie = "";
  key = "";
  epoch = "";
  csrf = "";
  constructor(readonly baseUrl: string) {}

  private extractKey(html: string): void {
    const m = /var d=(\{[^<]*\});try\{localStorage\.setItem/.exec(html);
    if (!m) return;
    try {
      const outer = JSON.parse(m[1]!) as { value?: string };
      if (typeof outer.value === "string") {
        const inner = JSON.parse(outer.value) as { key?: string; epoch?: string };
        if (typeof inner.key === "string") this.key = inner.key;
        if (typeof inner.epoch === "string") this.epoch = inner.epoch;
      }
    } catch { /* ignore */ }
  }

  private captureCookies(res: Response): void {
    const setCookies = res.headers.getSetCookie?.() ?? [];
    for (const raw of setCookies) {
      const pair = raw.split(";")[0] ?? "";
      if (pair.startsWith("standing-orders_session=")) this.cookie = pair;
    }
  }

  async signup(setupCode: string, name: string, password: string): Promise<Response> {
    const gateRes = await fetch(`${this.baseUrl}/login`, { redirect: "manual" });
    const gateCookie = (gateRes.headers.getSetCookie?.()[0] ?? "").split(";")[0] ?? "";
    const res = await fetch(`${this.baseUrl}/signup`, {
      method: "POST",
      redirect: "manual",
      headers: { ...(gateCookie ? { cookie: gateCookie } : {}), origin: this.baseUrl, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code: setupCode, name, password }),
    });
    this.captureCookies(res);
    if (res.status === 200) this.extractKey(await res.clone().text());
    if (this.cookie) await this.refreshCsrf();
    return res;
  }

  async login(name: string, password: string): Promise<Response> {
    const res = await fetch(`${this.baseUrl}/login`, {
      method: "POST",
      redirect: "manual",
      headers: { origin: this.baseUrl, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ name, token: password }),
    });
    this.captureCookies(res);
    if (res.status === 200) this.extractKey(await res.clone().text());
    if (this.cookie) await this.refreshCsrf();
    return res;
  }

  async refreshCsrf(path = "/"): Promise<string> {
    let target = path;
    for (let hop = 0; hop < 4; hop++) {
      const res = await this.get(target);
      const loc = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && loc) {
        target = loc.startsWith("http") ? new URL(loc).pathname + new URL(loc).search : loc;
        continue;
      }
      const body = await res.text();
      const formMatch = /name="csrf" value="((?:m[0-9a-f]+)?[0-9a-f]{64})"/.exec(body);
      if (formMatch) { this.csrf = formMatch[1]!; return this.csrf; }
      const jsonMatch = /"csrf":"((?:m[0-9a-f]+)?[0-9a-f]{64})"/.exec(body);
      if (jsonMatch) { this.csrf = jsonMatch[1]!; return this.csrf; }
      return this.csrf;
    }
    return this.csrf;
  }

  async get(path: string, headers: Record<string, string> = {}): Promise<Response> {
    return fetch(`${this.baseUrl}${path}`, {
      redirect: "manual",
      headers: { ...(this.cookie ? { cookie: this.cookie } : {}), ...headers },
    });
  }

  async getJson<T = unknown>(path: string, headers: Record<string, string> = {}): Promise<{ status: number; data: T; headers: Headers }> {
    const res = await this.get(path, { accept: "application/json", ...headers });
    const data = await res.json() as T;
    return { status: res.status, data, headers: res.headers };
  }

  async postForm(path: string, fields: Record<string, string>, headers: Record<string, string> = {}): Promise<Response> {
    const body = new URLSearchParams({ ...(this.csrf ? { csrf: this.csrf } : {}), ...fields });
    return fetch(`${this.baseUrl}${path}`, {
      method: "POST",
      redirect: "manual",
      headers: {
        ...(this.cookie ? { cookie: this.cookie } : {}),
        origin: this.baseUrl,
        "content-type": "application/x-www-form-urlencoded",
        ...(this.key ? { "x-toolroll-key": this.key } : {}),
        ...headers,
      },
      body,
    });
  }
}

/** A throwaway computer. `tailnetName`: the name its Tailscale gives it (none: Tailscale isn't running). */
export function createE2EWorld({ tailnetName = null }: { tailnetName?: string | null } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tr-w-")));
  const home = join(root, "home");
  const xdgConfig = join(root, "xdg-config");
  const xdgCache = join(root, "xdg-cache");
  const xdgData = join(root, "xdg-data");
  const xdgState = join(root, "xdg-state");
  const tmp = join(root, "tmp");
  const stateDir = join(root, "state");
  const db = join(stateDir, "toolroll.db");
  const repo = join(root, "repo");
  const binDir = join(root, "bin");
  for (const d of [home, xdgConfig, xdgCache, xdgData, xdgState, tmp, stateDir, repo, binDir]) mkdirSync(d, { recursive: true });

  const gitconfig = join(root, ".gitconfig");
  writeFileSync(gitconfig, "[user]\n\tname = E2E Tester\n\temail = e2e@example.com\n[init]\n\tdefaultBranch = main\n");
  const fakeTailscale = join(binDir, "tailscale");
  writeFileSync(fakeTailscale, tailscaleStandIn(tailnetName));
  chmodSync(fakeTailscale, 0o755);

  const baseEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !AGENT_VARS.includes(k) && k !== "NODE_OPTIONS" && k !== "TOOLROLL_TAILNET") baseEnv[k] = v;
  }
  const env: Record<string, string> = {
    ...baseEnv,
    PATH: `${binDir}:/opt/homebrew/bin:/usr/local/bin:${baseEnv["PATH"] ?? "/usr/bin:/bin"}`,
    HOME: home,
    USERPROFILE: home,
    ZDOTDIR: home,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_CACHE_HOME: xdgCache,
    XDG_DATA_HOME: xdgData,
    XDG_STATE_HOME: xdgState,
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
    TOOLROLL_DB: db,
    STANDING_ORDERS_DB: db,
    TOOLROLL_SECRET_STORE: "files",
    TOOLROLL_STORAGE_SWEEP: "off",
    TOOLROLL_NO_UPDATE_CHECK: "1",
    TOOLROLL_NO_PLAN_PROBE: "1",
    // Only a test with its own tailnet name needs to ask the world's stand-in.
    TOOLROLL_PATH_AS_GIVEN: "1",
    ...(tailnetName === null ? { TOOLROLL_TAILNET: "off" } : {}),
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };

  execFileSync("git", ["init", "-q", "-b", "main", repo], { env });
  writeFileSync(join(repo, "README.md"), "# E2E Repo\n");
  execFileSync("git", ["-C", repo, "add", "README.md"], { env });
  execFileSync("git", ["-C", repo, "commit", "-qm", "init"], { env });

  const cleanups: Array<() => Promise<void> | void> = [];

  async function cli(args: readonly string[], opts: { input?: string; extraEnv?: Record<string, string>; cwd?: string } = {}): Promise<CliResult> {
    return new Promise((res, reject) => {
      const child = spawn(process.execPath, [BIN_PATH, ...args], {
        cwd: opts.cwd ?? repo,
        env: { ...env, ...opts.extraEnv },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "", stderr = "";
      child.stdout.on("data", d => { stdout += String(d); });
      child.stderr.on("data", d => { stderr += String(d); });
      child.on("error", reject);
      child.on("close", code => {
        let json: Record<string, unknown> | null = null;
        try { json = JSON.parse(stdout.trim()) as Record<string, unknown>; } catch { /* text output */ }
        res({ code: code ?? 1, stdout, stderr, json });
      });
      if (opts.input !== undefined) child.stdin.end(opts.input);
      else child.stdin.end();
    });
  }

  function stopProcess(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.killed) return Promise.resolve();
    return new Promise(res => {
      const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* ignore */ } res(); }, 4_000);
      child.once("close", () => { clearTimeout(timer); res(); });
      try { child.kill("SIGTERM"); } catch { clearTimeout(timer); res(); }
    });
  }

  async function startRelay(): Promise<E2ERelay> {
    const port = await freePort();
    const publicHost = `127.0.0.1:${port}`;
    const child = spawn(process.execPath, ["--import", "tsx", join(REPO_ROOT, "relay", "reference", "server.ts")], {
      cwd: REPO_ROOT,
      env: { ...env, HOST: "127.0.0.1", PORT: String(port), RELAY_PUBLIC_HOST: publicHost },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const info = await new Promise<{ url: string; publicHost: string }>((res, rej) => {
      let buf = "", err = "";
      const timer = setTimeout(() => rej(new Error(`relay timeout: ${err}`)), 15_000);
      child.stderr.on("data", d => { err += String(d); });
      child.stdout.on("data", d => {
        buf += String(d);
        for (const line of buf.split("\n")) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line) as { event?: string; url?: string; publicHost?: string };
            if (parsed.event === "listening" && parsed.url) { clearTimeout(timer); res({ url: parsed.url, publicHost: parsed.publicHost ?? publicHost }); return; }
          } catch { /* wait */ }
        }
      });
      child.once("close", c => { clearTimeout(timer); rej(new Error(`relay exited ${c}: ${err}`)); });
    });
    const stop = () => stopProcess(child);
    cleanups.push(stop);
    return { url: info.url, publicHost: info.publicHost, port, stop };
  }

  async function startServer(opts: { repos?: readonly string[]; phonePort?: number; relayUrl?: string; allowHost?: string; extraEnv?: Record<string, string> } = {}): Promise<E2EServer> {
    const port = await freePort();
    const repos = opts.repos ?? [repo];
    const args = ["serve", "--port", String(port), "--db", db, "--json"];
    if (repos.length > 0) args.push("--repo", repos.join(","));
    if (opts.allowHost) args.push("--allow-host", opts.allowHost);
    const serverEnv: Record<string, string> = {
      ...env,
      ...(opts.phonePort !== undefined ? { TOOLROLL_PHONE_PORT: String(opts.phonePort) } : {}),
      ...(opts.relayUrl !== undefined ? { TOOLROLL_RELAY_URL: opts.relayUrl } : {}),
      ...opts.extraEnv,
    };
    const child = spawn(process.execPath, [BIN_PATH, ...args], {
      cwd: repo,
      env: serverEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const started = await new Promise<{ port: number; setupCode?: string }>((res, rej) => {
      let buf = "", err = "";
      const timer = setTimeout(() => rej(new Error(`serve timeout: ${buf} ${err}`)), 20_000);
      child.stderr.on("data", d => { err += String(d); });
      child.stdout.on("data", d => {
        buf += String(d);
        try {
          const parsed = JSON.parse(buf.trim()) as { ok?: boolean; port?: number; setupCode?: string };
          if (parsed.ok && typeof parsed.port === "number") {
            clearTimeout(timer);
            res({ port: parsed.port, ...(parsed.setupCode ? { setupCode: parsed.setupCode } : {}) });
            return;
          }
        } catch { /* wait for complete JSON */ }
        for (const line of buf.split("\n")) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line) as { ok?: boolean; port?: number; setupCode?: string };
            if (parsed.ok && typeof parsed.port === "number") {
              clearTimeout(timer);
              res({ port: parsed.port, ...(parsed.setupCode ? { setupCode: parsed.setupCode } : {}) });
              return;
            }
          } catch { /* wait */ }
        }
      });
      child.once("close", c => { clearTimeout(timer); rej(new Error(`serve exited ${c}: ${buf} ${err}`)); });
    });
    const stop = () => stopProcess(child);
    cleanups.push(stop);
    return { baseUrl: `http://127.0.0.1:${started.port}`, port: started.port, ...(started.setupCode ? { setupCode: started.setupCode } : {}), pid: child.pid ?? 0, stop };
  }

  async function pairPhone(session: HttpSession, password: string, via: "direct" | "relay", deviceName = "E2E iPhone"): Promise<{ paired: PairedPhone; qr: PairingQrPayload; connect: () => Promise<PhoneSession> }> {
    const access = await session.postForm("/settings/phone/access", { act: "on", hosted: "1", password });
    if (access.status >= 400) throw new Error(`phone access failed: ${access.status}`);
    await session.refreshCsrf("/settings/phone");
    const pairRes = await session.postForm("/settings/phone/pair", { password });
    const html = await pairRes.text();
    const m = /aria-label="Pairing code"[^>]*>([^<]+)<\/textarea>/.exec(html);
    if (!m) throw new Error(`pairing QR payload missing in status ${pairRes.status}`);
    const qr = JSON.parse(m[1]!.replaceAll("&quot;", "\"").replaceAll("&amp;", "&").replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">")) as PairingQrPayload;

    const relayKey = generateEd25519KeyPair();
    const target = via === "direct" ? qr.paths.find(p => p.kind === "direct") : qr.paths.find(p => p.kind === "hosted");
    if (!target) throw new Error(`missing ${via} path in QR: ${JSON.stringify(qr.paths)}`);
    const wsUrl = via === "direct"
      ? `${target.url}?role=pair&id=${encodeURIComponent(qr.pairSessionId)}`
      : hostedUrlOf(qr);
    const token = via === "direct" ? null : qr.pairConnToken!;
    const wire = await PhoneSocket.open(wsUrl, token);
    cleanups.push(() => wire.close());

    const pairing = await PairingPhone.scan(qr, wire, { relayKey });
    await pairing.ready(deviceName);
    for (let i = 0; i < 30; i++) {
      const view = await session.getJson<{ status: string }>(`/settings/phone/pairings/${encodeURIComponent(qr.pairSessionId)}`);
      if (view.data.status === "awaiting_confirm") break;
      await new Promise(r => setTimeout(r, 50));
    }
    const conf = await session.postForm("/settings/phone/confirm", { pairing: qr.pairSessionId, setup: "1" });
    if (conf.status >= 400) throw new Error(`phone confirm failed: ${conf.status}`);
    const outcome = await pairing.answer(1);
    if (!outcome || !outcome.ok) throw new Error(`pair outcome failed: ${JSON.stringify(outcome)}`);
    const paired = pairing.paired(outcome.result);
    await pairing.done(paired.deviceId);
    const done = await pairing.answer(3);
    if (!done || !done.ok) throw new Error(`pair.done failed: ${JSON.stringify(done)}`);
    wire.close();

    return {
      paired,
      qr,
      connect: async () => {
        const sUrl = via === "direct"
          ? `${qr.paths.find(p => p.kind === "direct")!.url}?role=device&id=${encodeURIComponent(paired.deviceId)}`
          : hostedUrlOf(qr);
        const sTok = via === "direct" ? null : PhoneSession.token(paired);
        const sWire = await PhoneSocket.open(sUrl, sTok);
        cleanups.push(() => sWire.close());
        return PhoneSession.connect(paired, sWire);
      },
    };
  }

  function installFakeOp(items: ReadonlyArray<{ id: string; title: string; vault: string; urls: string[]; username: string; password: string; otp: string }>): string {
    const dataPath = join(root, "fake-op-items.json");
    writeFileSync(dataPath, JSON.stringify(items));
    const opPath = join(binDir, "op");
    writeFileSync(opPath, `#!/usr/bin/env node
import { readFileSync } from "node:fs";
const args = process.argv.slice(2);
const items = JSON.parse(readFileSync(${JSON.stringify(dataPath)}, "utf8"));
if (args[0] === "item" && args[1] === "list") {
  console.log(JSON.stringify(items.map(i => ({ id: i.id, title: i.title, vault: { name: i.vault }, urls: i.urls.map(href => ({ href })) }))));
} else if (args[0] === "item" && args[1] === "get") {
  const id = args[2];
  const item = items.find(i => i.id === id);
  if (!item) { console.error("not found"); process.exit(1); }
  if (args.includes("--otp")) console.log(item.otp);
  else if (args.some(a => a.includes("PASSWORD"))) console.log(JSON.stringify({ value: item.password }));
  else console.log(JSON.stringify({ value: item.username }));
} else { process.exit(1); }
`);
    chmodSync(opPath, 0o755);
    return opPath;
  }

  async function cleanup(): Promise<void> {
    while (cleanups.length > 0) {
      try { await cleanups.pop()!(); } catch { /* ignore */ }
    }
    rmSync(root, { recursive: true, force: true });
  }

  return { root, home, stateDir, db, repo, binDir, env, cli, startRelay, startServer, pairPhone, installFakeOp, cleanup };
}

function makePng(width = 16, height = 16, rgb: [number, number, number] = [20, 90, 200]): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const h = Buffer.alloc(8); h.writeUInt32BE(data.length, 0); h.write(type, 4, "latin1");
    const c = Buffer.alloc(4); c.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, "latin1"), data])) >>> 0, 0);
    return Buffer.concat([h, data, c]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    rows[y * (width * 3 + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const o = y * (width * 3 + 1) + 1 + x * 3;
      rows[o] = rgb[0]; rows[o + 1] = rgb[1]; rows[o + 2] = rgb[2];
    }
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

export function seedCanvasCache(home: string, repo: string): void {
  mkdirSync(join(repo, ".youi", "screens"), { recursive: true });
  mkdirSync(join(repo, ".youi", "requests"), { recursive: true });
  writeFileSync(join(repo, ".youi", "screens", "app.json"), JSON.stringify({
    schema: "toolroll.app-screens/v1",
    project: "demo",
    surfaces: [{
      id: "ios", kind: "ios", label: "iPhone", build: { project: "ios/App.xcodeproj", scheme: "App", bundleId: "dev.example.app" },
      device: "iPhone 17 Pro", paths: ["ios"], appearances: ["light", "dark"],
      screens: [{ id: "inbox", title: "Work", launch: ["--demo"], view: "ios/App.swift" }],
    }],
  }));
  writeFileSync(join(repo, ".youi", "screens", "screens.json"), JSON.stringify({
    schema: "youiyoux.screens/v1", project: "demo", screens: [{ route: "/work", path: "/" }],
  }));
  const repoHash = createHash("sha256").update(repo).digest("hex").slice(0, 12);
  const appDir = join(home, ".cache", "toolroll", "canvas", repoHash, "app", "ios", "s-aaaaaaaaaaaa");
  mkdirSync(appDir, { recursive: true });
  writeFileSync(join(appDir, "inbox-light.png"), makePng(16, 16, [240, 240, 240]));
  writeFileSync(join(appDir, "inbox-dark.png"), makePng(16, 16, [20, 20, 20]));
  writeFileSync(join(appDir, "index.json"), JSON.stringify({
    schema: "toolroll.app-captures/v1", surface: "ios", device: "iPhone 17 Pro", os: "iOS 26.0",
    state_key: "s-aaaaaaaaaaaa", commit: "0123456789", captured_at: "2026-11-28T09:00:00Z",
    captures: [
      { screen: "inbox", appearance: "light", file: "inbox-light.png", commit: "0123456789", captured_at: "2026-11-28T09:00:00Z" },
      { screen: "inbox", appearance: "dark", file: "inbox-dark.png", commit: "0123456789", captured_at: "2026-11-28T09:00:00Z" },
    ],
  }));
}

export function createMockCdp(initialUrl = "https://developer.apple.com/account") {
  let url = initialUrl;
  let title = "Apple Developer";
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const listeners = new Set<(params: Record<string, unknown>) => void>();
  let worlds = 0;
  const transport: CdpTransport = {
    on(event, listener) {
      if (event === "Runtime.executionContextCreated") listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async send(method, params = {}) {
      calls.push({ method, params });
      switch (method) {
        case "Page.navigate":
          url = String(params["url"]);
          title = `Page ${url}`;
          return {};
        case "Runtime.enable": // reports the fill's isolated world
          for (const one of listeners) one({ context: { id: worlds, uniqueId: `world-${worlds}`, name: "toolroll-credential-fill", auxData: { frameId: "main" } } });
          return {};
        case "DOM.describeNode":
          return { node: { backendNodeId: 102 } };
        case "Page.getNavigationHistory":
          return { currentIndex: 0, entries: [{ id: 1, url, title }] };
        case "Page.getFrameTree":
          return { frameTree: { frame: { id: "main", url, securityOrigin: new URL(url).origin } } };
        case "Page.createIsolatedWorld":
          worlds += 1;
          return { executionContextId: worlds };
        case "Runtime.callFunctionOn": // the focused field is a password field on the page's own origin: checked, then filled
          return (params["arguments"] as Array<{ value: unknown }>)[2]?.value === null ? { result: { type: "boolean", value: true } } : { result: { type: "object", objectId: "field-1" } };
        case "Page.captureScreenshot":
          return { data: Buffer.from("fake-jpeg").toString("base64") };
        case "Accessibility.getFullAXTree":
          return {
            nodes: [
              { ignored: false, role: { value: "textbox" }, name: { value: "Apple ID" }, value: { value: "alex@example.com" }, backendDOMNodeId: 101, properties: [{ name: "focused", value: { value: true } }] },
              { ignored: false, role: { value: "textbox" }, name: { value: "Password" }, value: { value: "hunter2-secret" }, backendDOMNodeId: 102, properties: [{ name: "isPassword", value: { value: true } }] },
              { ignored: false, role: { value: "button" }, name: { value: "Sign In" }, backendDOMNodeId: 103, properties: [] },
            ],
          };
        case "DOM.getBoxModel":
          return { model: { content: [100, 200, 200, 200, 200, 240, 100, 240] } };
        default:
          return {};
      }
    },
    close() {},
  };
  return { transport, calls, setUrl: (next: string) => { url = next; } };
}

export async function callRpcWithError(
  phone: PhoneSession,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ ok: true; result: unknown } | { ok: false; code: string; message: string }> {
  const streamId = await phone.open(method, params);
  const chunks: Buffer[] = [];
  for (;;) {
    const f = await phone.frame();
    if (f === null) throw new Error(`closed: ${phone.wire.closeReason}`);
    if (f.streamId !== streamId) continue;
    if (f.type === FrameType.RES) return JSON.parse(f.payload.toString("utf8")) as { ok: true; result: unknown };
    if (f.type === FrameType.CHUNK) { chunks.push(f.payload); await phone.credit(streamId, 1); continue; }
    if (f.type === FrameType.END) return JSON.parse(Buffer.concat(chunks).toString("utf8")) as { ok: true; result: unknown };
    if (f.type === FrameType.ERROR) {
      const err = JSON.parse(f.payload.toString("utf8")) as { code: string; message?: string };
      return { ok: false, code: err.code, message: err.message ?? "" };
    }
  }
}
