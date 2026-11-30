/**
 * Lightweight Shared Human + Agent Browser Control Engine (ADR 0007).
 *
 * Uses the machine's existing Chrome/Chromium on demand with isolated per-profile `--user-data-dir` directories
 * (`~/.local/share/toolroll/browser-profiles/<slug>/`) so your daily Chrome profile is never touched, cookies persist
 * cleanly across sessions, and zero RAM is consumed while idle.
 *
 * Drives Chrome over pure Node 22 WebSocket CDP (zero extra npm dependencies):
 * - Accessibility-tree snapshots (`Accessibility.getFullAXTree`) with compact interactive refs (`e1..e80`), stripping
 *   password field values so secrets never leak to agents.
 * - Batched multi-step actions (`click`, `type`, `press`, `scroll`, `navigate`, `wait`) with host-verified `{ url, origin, title }`.
 * - Live compressed JPEG frame streaming + direct human input (`tap`, `scroll`, `key`, `text`, `navigate`, `back`, `forward`, `reload`).
 * - Human Takeover lock: while taken over, agent mutations are refused (`takeover_active`) and human secure text goes
 *   straight to CDP `Input.insertText` without entering LLM transcripts.
 * - Host-side 1Password injection via `CredentialBroker` (domain-checked against CDP-verified origin).
 */

import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { findHeadlessBrowser } from "./canvas-capture.js";
import type { CredentialBroker, CredentialField } from "./credential-broker.js";

export interface BrowserProfileInfo {
  id: string;
  label: string;
  allowedOrigins: string[];
  activeSession: BrowserSessionSummary | null;
}

export interface BrowserSessionSummary {
  id: string;
  profile: string;
  url: string;
  origin: string;
  title: string;
  width: number;
  height: number;
  takeover: boolean;
  takeoverReason: string | null;
  updatedAt: string;
}

export interface BrowserFrame extends BrowserSessionSummary {
  mime: "image/jpeg";
  data: string;
  canGoBack: boolean;
  canGoForward: boolean;
}

export interface BrowserAxNode {
  ref: string;
  role: string;
  name: string;
  value: string | null;
  focused: boolean;
}

export interface BrowserSnapshot {
  session: BrowserSessionSummary;
  nodes: BrowserAxNode[];
}

export type BrowserBatchAction =
  | { op: "navigate"; url: string }
  | { op: "click"; ref?: string; x?: number; y?: number }
  | { op: "type"; ref?: string; text: string; clear?: boolean }
  | { op: "press"; key: string }
  | { op: "scroll"; deltaY: number; x?: number; y?: number }
  | { op: "wait"; ms: number };

export type BrowserHumanInput =
  | { kind: "tap"; x: number; y: number }
  | { kind: "scroll"; x: number; y: number; deltaY: number }
  | { kind: "text"; text: string }
  | { kind: "key"; key: string }
  | { kind: "navigate"; url: string }
  | { kind: "back" }
  | { kind: "forward" }
  | { kind: "reload" };

export interface CdpTransport {
  send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  close(): void;
}

export interface BrowserControlDeps {
  home?: () => string;
  browserPath?: () => string | null;
  idleTimeoutMs?: number;
  nowMs?: () => number;
  onUpdated?: () => void;
  /** Test seam: provide a mock CDP session instead of spawning Chrome. */
  launchSession?: (profile: string, url: string) => Promise<{ transport: CdpTransport; closeProcess: () => void }>;
}

const PROFILE_SLUG = /^[a-z0-9][a-z0-9-]{0,31}$/;
const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 820;
const DEFAULT_IDLE_MS = 5 * 60_000;
const CDP_CALL_TIMEOUT_MS = 20_000;
const MAX_AX_NODES = 80;

const DEFAULT_PROFILES: ReadonlyArray<{ id: string; label: string }> = [
  { id: "default", label: "Default" },
  { id: "work", label: "Work" },
  { id: "personal", label: "Personal" },
];

const INTERACTIVE_ROLES = new Set([
  "button", "link", "textbox", "searchbox", "combobox", "checkbox", "radio", "switch",
  "tab", "menuitem", "option", "slider", "spinbutton", "listbox", "heading",
]);

function safeOriginOf(urlString: string): string {
  try {
    const u = new URL(urlString);
    return u.origin === "null" ? "" : u.origin;
  } catch {
    return "";
  }
}

function normalizeNavUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw Object.assign(new Error("URL is required."), { code: "invalid_params" });
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ? trimmed : `https://${trimmed}`;
  let u: URL;
  try { u = new URL(withScheme); } catch { throw Object.assign(new Error("That isn't a valid URL."), { code: "invalid_params" }); }
  if (u.protocol !== "https:" && u.protocol !== "http:" && u.href !== "about:blank") {
    throw Object.assign(new Error("Only http:// and https:// pages are allowed."), { code: "invalid_params" });
  }
  return u.href;
}

/** Pure Node 22 WebSocket client for Chrome DevTools Protocol (loopback only). */
export class WebSocketCdpClient implements CdpTransport {
  private ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private closed = false;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", ev => {
      try {
        const text = typeof ev.data === "string" ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString("utf8");
        const msg = JSON.parse(text) as { id?: number; result?: Record<string, unknown>; error?: { message?: string } };
        if (typeof msg.id !== "number") return;
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(msg.error.message ?? "CDP error"));
        else entry.resolve(msg.result ?? {});
      } catch { /* ignore malformed frame */ }
    });
    ws.addEventListener("close", () => this.failAll("Browser connection closed."));
    ws.addEventListener("error", () => this.failAll("Browser connection error."));
  }

  static connect(wsUrl: string, timeoutMs = 10_000): Promise<WebSocketCdpClient> {
    return new Promise((resolveConn, rejectConn) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => { try { ws.close(); } catch { /* ignore */ } rejectConn(new Error("Timed out connecting to Chrome DevTools.")); }, timeoutMs);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolveConn(new WebSocketCdpClient(ws));
      }, { once: true });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        rejectConn(new Error("Couldn't connect to Chrome DevTools."));
      }, { once: true });
    });
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new Error("Browser session is closed."));
    const id = this.nextId++;
    return new Promise((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectCall(new Error(`Browser timed out on ${method}.`));
      }, CDP_CALL_TIMEOUT_MS);
      this.pending.set(id, { resolve: resolveCall, reject: rejectCall, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.ws.close(); } catch { /* ignore */ }
    this.failAll("Browser session closed.");
  }

  private failAll(message: string): void {
    this.closed = true;
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(message));
    }
    this.pending.clear();
  }
}

function httpGetJson(url: string, timeoutMs = 2_000): Promise<unknown> {
  return new Promise((resolveJson, rejectJson) => {
    const req = http.get(url, { timeout: timeoutMs }, res => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", chunk => { body += chunk; });
      res.on("end", () => {
        try { resolveJson(JSON.parse(body)); } catch (err) { rejectJson(err); }
      });
    });
    req.on("error", rejectJson);
    req.on("timeout", () => { req.destroy(); rejectJson(new Error("CDP probe timed out")); });
  });
}

async function launchChromeCdp(browserBin: string, profileDir: string, startUrl: string): Promise<{ transport: CdpTransport; closeProcess: () => void }> {
  mkdirSync(profileDir, { recursive: true });
  const args = [
    "--headless=new",
    "--remote-debugging-port=0",
    "--remote-debugging-address=127.0.0.1",
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    `--window-size=${DEFAULT_WIDTH},${DEFAULT_HEIGHT}`,
    startUrl,
  ];
  const child: ChildProcess = spawn(browserBin, args, {
    stdio: ["ignore", "ignore", "pipe"],
    env: { ...process.env, HOME: homedir() },
  });

  let debugPort: number | null = null;
  const portReady = new Promise<number>((resolvePort, rejectPort) => {
    const timer = setTimeout(() => rejectPort(new Error("Chrome didn't open its DevTools port in time.")), 15_000);
    let stderrBuf = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
      const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderrBuf);
      if (m && debugPort === null) {
        debugPort = Number(m[1]);
        clearTimeout(timer);
        resolvePort(debugPort);
      }
    });
    child.on("error", err => { clearTimeout(timer); rejectPort(err); });
    child.on("exit", code => {
      if (debugPort === null) {
        clearTimeout(timer);
        rejectPort(new Error(`Chrome exited before starting (code ${code ?? "unknown"}).`));
      }
    });
  });

  const killChild = () => {
    try { child.kill("SIGTERM"); } catch { /* ignore */ }
  };

  try {
    const port = await portReady;
    let wsUrl: string | null = null;
    for (let attempt = 0; attempt < 25 && wsUrl === null; attempt += 1) {
      try {
        const list = await httpGetJson(`http://127.0.0.1:${port}/json/list`);
        if (Array.isArray(list)) {
          const page = list.find(one => one && typeof one === "object" && (one as Record<string, unknown>)["type"] === "page" && typeof (one as Record<string, unknown>)["webSocketDebuggerUrl"] === "string") as Record<string, unknown> | undefined;
          if (page) wsUrl = String(page["webSocketDebuggerUrl"]);
        }
      } catch { /* retry */ }
      if (wsUrl === null) await new Promise(r => setTimeout(r, 150));
    }
    if (wsUrl === null) throw new Error("Couldn't find an active page target in Chrome.");
    const transport = await WebSocketCdpClient.connect(wsUrl);
    await transport.send("Page.enable");
    await transport.send("DOM.enable");
    await transport.send("Accessibility.enable");
    await transport.send("Emulation.setDeviceMetricsOverride", {
      width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT, deviceScaleFactor: 1, mobile: false,
    });
    return { transport, closeProcess: killChild };
  } catch (err) {
    killChild();
    throw err;
  }
}

interface ActiveSession {
  id: string;
  profile: string;
  transport: CdpTransport;
  closeProcess: () => void;
  width: number;
  height: number;
  takeover: boolean;
  takeoverReason: string | null;
  lastUrl: string;
  lastTitle: string;
  lastActivityMs: number;
  refToBackendNodeId: Map<string, number>;
}

interface StoredProfileConfig {
  profiles: Array<{ id: string; label: string; allowedOrigins: string[] }>;
}

export class BrowserControlManager {
  private readonly home: () => string;
  private readonly browserPath: () => string | null;
  private readonly idleTimeoutMs: number;
  private readonly nowMs: () => number;
  private readonly onUpdated: (() => void) | undefined;
  private readonly launchOverride: BrowserControlDeps["launchSession"] | undefined;
  private readonly sessions = new Map<string, ActiveSession>();
  private reaper: ReturnType<typeof setInterval> | null = null;

  constructor(deps: BrowserControlDeps = {}) {
    this.home = deps.home ?? homedir;
    this.browserPath = deps.browserPath ?? (() => findHeadlessBrowser(this.home()));
    this.idleTimeoutMs = deps.idleTimeoutMs ?? DEFAULT_IDLE_MS;
    this.nowMs = deps.nowMs ?? Date.now;
    this.onUpdated = deps.onUpdated;
    this.launchOverride = deps.launchSession;
  }

  private profilesRoot(): string {
    return join(this.home(), ".local", "share", "toolroll", "browser-profiles");
  }

  private loadProfileConfigs(): Array<{ id: string; label: string; allowedOrigins: string[] }> {
    const base = DEFAULT_PROFILES.map(p => ({ id: p.id, label: p.label, allowedOrigins: [] as string[] }));
    try {
      const raw = JSON.parse(readFileSync(join(this.profilesRoot(), "profiles.json"), "utf8")) as StoredProfileConfig;
      if (Array.isArray(raw.profiles)) {
        for (const p of raw.profiles) {
          if (!PROFILE_SLUG.test(p.id)) continue;
          const existing = base.find(one => one.id === p.id);
          const origins = Array.isArray(p.allowedOrigins) ? p.allowedOrigins.filter((x): x is string => typeof x === "string") : [];
          if (existing) {
            if (typeof p.label === "string" && p.label.trim()) existing.label = p.label.trim().slice(0, 60);
            existing.allowedOrigins = origins;
          } else {
            base.push({ id: p.id, label: (typeof p.label === "string" && p.label.trim() ? p.label.trim() : p.id).slice(0, 60), allowedOrigins: origins });
          }
        }
      }
    } catch { /* defaults */ }
    return base;
  }

  setProfileAllowedOrigins(profile: string, origins: string[]): void {
    if (!PROFILE_SLUG.test(profile)) throw Object.assign(new Error("Invalid profile name."), { code: "invalid_params" });
    const list = this.loadProfileConfigs();
    const hit = list.find(one => one.id === profile);
    if (hit) hit.allowedOrigins = origins;
    else list.push({ id: profile, label: profile, allowedOrigins: origins });
    mkdirSync(this.profilesRoot(), { recursive: true });
    writeFileSync(join(this.profilesRoot(), "profiles.json"), `${JSON.stringify({ profiles: list }, null, 2)}\n`, { mode: 0o600 });
  }

  listProfiles(): BrowserProfileInfo[] {
    const configs = this.loadProfileConfigs();
    return configs.map(cfg => {
      const active = [...this.sessions.values()].find(s => s.profile === cfg.id) ?? null;
      return {
        id: cfg.id,
        label: cfg.label,
        allowedOrigins: cfg.allowedOrigins,
        activeSession: active ? this.summaryOf(active) : null,
      };
    });
  }

  private ensureReaper(): void {
    if (this.reaper !== null) return;
    this.reaper = setInterval(() => {
      const now = this.nowMs();
      for (const s of [...this.sessions.values()]) {
        if (now - s.lastActivityMs > this.idleTimeoutMs) this.closeSession(s.id);
      }
      if (this.sessions.size === 0 && this.reaper !== null) {
        clearInterval(this.reaper);
        this.reaper = null;
      }
    }, 30_000);
    this.reaper.unref?.();
  }

  private summaryOf(s: ActiveSession): BrowserSessionSummary {
    return {
      id: s.id,
      profile: s.profile,
      url: s.lastUrl,
      origin: safeOriginOf(s.lastUrl),
      title: s.lastTitle,
      width: s.width,
      height: s.height,
      takeover: s.takeover,
      takeoverReason: s.takeoverReason,
      updatedAt: new Date(s.lastActivityMs).toISOString(),
    };
  }

  private requireSession(sessionId: string): ActiveSession {
    const s = this.sessions.get(sessionId);
    if (!s) throw Object.assign(new Error("No active browser session with that id."), { code: "not_found" });
    s.lastActivityMs = this.nowMs();
    return s;
  }

  private checkOriginAllowed(profile: string, url: string): void {
    if (url === "about:blank") return;
    const cfg = this.loadProfileConfigs().find(p => p.id === profile);
    if (!cfg || cfg.allowedOrigins.length === 0) return;
    const origin = safeOriginOf(url);
    if (!cfg.allowedOrigins.includes(origin)) {
      throw Object.assign(new Error(`Origin ${origin} isn't allowed for browser profile "${profile}".`), { code: "origin_blocked" });
    }
  }

  private async refreshMeta(s: ActiveSession): Promise<{ canGoBack: boolean; canGoForward: boolean }> {
    const nav = await s.transport.send("Page.getNavigationHistory");
    const idx = typeof nav["currentIndex"] === "number" ? nav["currentIndex"] : 0;
    const entries = Array.isArray(nav["entries"]) ? nav["entries"] as Array<Record<string, unknown>> : [];
    const cur = entries[idx];
    if (cur) {
      if (typeof cur["url"] === "string") s.lastUrl = cur["url"];
      if (typeof cur["title"] === "string") s.lastTitle = cur["title"];
    }
    return { canGoBack: idx > 0, canGoForward: idx < entries.length - 1 };
  }

  async openSession(opts: { profile?: string; url?: string } = {}): Promise<BrowserSessionSummary> {
    const profile = opts.profile?.trim().toLowerCase() || "default";
    if (!PROFILE_SLUG.test(profile)) throw Object.assign(new Error("Profile name must be lowercase letters, digits, or dashes."), { code: "invalid_params" });
    const startUrl = opts.url ? normalizeNavUrl(opts.url) : "about:blank";
    this.checkOriginAllowed(profile, startUrl);

    const existing = [...this.sessions.values()].find(s => s.profile === profile);
    if (existing) {
      existing.lastActivityMs = this.nowMs();
      if (opts.url) {
        await existing.transport.send("Page.navigate", { url: startUrl });
        await this.refreshMeta(existing);
      }
      this.onUpdated?.();
      return this.summaryOf(existing);
    }

    const launched = this.launchOverride
      ? await this.launchOverride(profile, startUrl)
      : await (() => {
        const bin = this.browserPath();
        if (!bin) throw Object.assign(new Error("No Chrome or Chromium browser was found on your Mac."), { code: "unavailable" });
        return launchChromeCdp(bin, join(this.profilesRoot(), profile), startUrl);
      })();

    const id = `br-${profile}`;
    const session: ActiveSession = {
      id,
      profile,
      transport: launched.transport,
      closeProcess: launched.closeProcess,
      width: DEFAULT_WIDTH,
      height: DEFAULT_HEIGHT,
      takeover: false,
      takeoverReason: null,
      lastUrl: startUrl,
      lastTitle: startUrl === "about:blank" ? "New Tab" : startUrl,
      lastActivityMs: this.nowMs(),
      refToBackendNodeId: new Map(),
    };
    this.sessions.set(id, session);
    this.ensureReaper();
    try { await this.refreshMeta(session); } catch { /* initial blank page */ }
    this.onUpdated?.();
    return this.summaryOf(session);
  }

  /** Antigravity-style accessibility tree snapshot: compact interactive refs, password values stripped. */
  async snapshot(sessionId: string): Promise<BrowserSnapshot> {
    const s = this.requireSession(sessionId);
    await this.refreshMeta(s);
    const res = await s.transport.send("Accessibility.getFullAXTree");
    const rawNodes = Array.isArray(res["nodes"]) ? res["nodes"] as Array<Record<string, unknown>> : [];
    s.refToBackendNodeId.clear();
    const nodes: BrowserAxNode[] = [];
    let counter = 1;
    for (const raw of rawNodes) {
      if (raw["ignored"] === true) continue;
      const roleObj = raw["role"] as Record<string, unknown> | undefined;
      const role = typeof roleObj?.["value"] === "string" ? roleObj["value"].toLowerCase() : "";
      if (!INTERACTIVE_ROLES.has(role)) continue;
      const nameObj = raw["name"] as Record<string, unknown> | undefined;
      const name = typeof nameObj?.["value"] === "string" ? nameObj["value"].trim().slice(0, 140) : "";
      const backendId = typeof raw["backendDOMNodeId"] === "number" ? raw["backendDOMNodeId"] : null;
      const props = Array.isArray(raw["properties"]) ? raw["properties"] as Array<Record<string, unknown>> : [];
      const isPassword = props.some(p => p["name"] === "isPassword" && (p["value"] as Record<string, unknown> | undefined)?.["value"] === true)
        || /password|passcode|secret|otp|token/i.test(name);
      const focused = props.some(p => p["name"] === "focused" && (p["value"] as Record<string, unknown> | undefined)?.["value"] === true);
      const valObj = raw["value"] as Record<string, unknown> | undefined;
      const rawVal = typeof valObj?.["value"] === "string" ? valObj["value"].slice(0, 120) : null;
      const ref = `e${counter++}`;
      if (backendId !== null) s.refToBackendNodeId.set(ref, backendId);
      nodes.push({ ref, role, name, value: isPassword ? (rawVal ? "••••••" : null) : rawVal, focused });
      if (nodes.length >= MAX_AX_NODES) break;
    }
    return { session: this.summaryOf(s), nodes };
  }

  private async centerOfRef(s: ActiveSession, ref: string): Promise<{ x: number; y: number }> {
    const backendNodeId = s.refToBackendNodeId.get(ref);
    if (backendNodeId === undefined) throw Object.assign(new Error(`Unknown element ref "${ref}". Take a fresh snapshot first.`), { code: "invalid_params" });
    const box = await s.transport.send("DOM.getBoxModel", { backendNodeId });
    const model = box["model"] as Record<string, unknown> | undefined;
    const content = Array.isArray(model?.["content"]) ? model["content"] as number[] : null;
    if (!content || content.length < 8) throw Object.assign(new Error(`Element "${ref}" isn't visible right now.`), { code: "unavailable" });
    const x = (content[0]! + content[2]! + content[4]! + content[6]!) / 4;
    const y = (content[1]! + content[3]! + content[5]! + content[7]!) / 4;
    return { x, y };
  }

  private async clickPoint(s: ActiveSession, x: number, y: number): Promise<void> {
    await s.transport.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await s.transport.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await s.transport.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  }

  private async pressKey(s: ActiveSession, key: string): Promise<void> {
    const map: Record<string, { code: string; key: string; keyCode: number; text?: string }> = {
      Enter: { code: "Enter", key: "Enter", keyCode: 13, text: "\r" },
      Backspace: { code: "Backspace", key: "Backspace", keyCode: 8 },
      Tab: { code: "Tab", key: "Tab", keyCode: 9 },
      Escape: { code: "Escape", key: "Escape", keyCode: 27 },
      ArrowDown: { code: "ArrowDown", key: "ArrowDown", keyCode: 40 },
      ArrowUp: { code: "ArrowUp", key: "ArrowUp", keyCode: 38 },
    };
    const spec = map[key] ?? { code: key, key, keyCode: 0 };
    await s.transport.send("Input.dispatchKeyEvent", {
      type: "keyDown", key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.keyCode, nativeVirtualKeyCode: spec.keyCode,
      ...(spec.text ? { text: spec.text } : {}),
    });
    await s.transport.send("Input.dispatchKeyEvent", {
      type: "keyUp", key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.keyCode, nativeVirtualKeyCode: spec.keyCode,
    });
  }

  /** Executes a batch of browser actions in one round-trip (Cua / Antigravity style). */
  async actBatch(sessionId: string, actions: readonly BrowserBatchAction[], actor: "agent" | "human" = "agent"): Promise<{ session: BrowserSessionSummary; stepsRun: number }> {
    const s = this.requireSession(sessionId);
    if (actor === "agent" && s.takeover) {
      throw Object.assign(new Error("A person has taken over this browser session. Wait until they hand it back."), { code: "takeover_active" });
    }
    if (actions.length > 20) throw Object.assign(new Error("At most 20 actions per batch."), { code: "invalid_params" });
    let stepsRun = 0;
    for (const act of actions) {
      switch (act.op) {
        case "navigate": {
          const url = normalizeNavUrl(act.url);
          this.checkOriginAllowed(s.profile, url);
          await s.transport.send("Page.navigate", { url });
          break;
        }
        case "click": {
          const pt = act.ref ? await this.centerOfRef(s, act.ref)
            : (typeof act.x === "number" && typeof act.y === "number" ? { x: act.x, y: act.y } : null);
          if (!pt) throw Object.assign(new Error("click requires ref or (x, y)."), { code: "invalid_params" });
          await this.clickPoint(s, pt.x, pt.y);
          break;
        }
        case "type": {
          if (act.ref) {
            const pt = await this.centerOfRef(s, act.ref);
            await this.clickPoint(s, pt.x, pt.y);
          }
          await s.transport.send("Input.insertText", { text: act.text });
          break;
        }
        case "press":
          await this.pressKey(s, act.key);
          break;
        case "scroll":
          await s.transport.send("Input.dispatchMouseEvent", {
            type: "mouseWheel", x: act.x ?? s.width / 2, y: act.y ?? s.height / 2, deltaX: 0, deltaY: act.deltaY,
          });
          break;
        case "wait":
          await new Promise(r => setTimeout(r, Math.min(5_000, Math.max(0, act.ms))));
          break;
      }
      stepsRun += 1;
    }
    await this.refreshMeta(s);
    this.onUpdated?.();
    return { session: this.summaryOf(s), stepsRun };
  }

  /** Captures a compressed JPEG frame of the live browser for Mac/Web/iPhone viewing. */
  async frame(sessionId: string, quality = 62): Promise<BrowserFrame> {
    const s = this.requireSession(sessionId);
    const nav = await this.refreshMeta(s);
    const q = Math.min(90, Math.max(25, Math.round(quality)));
    const shot = await s.transport.send("Page.captureScreenshot", { format: "jpeg", quality: q });
    const data = typeof shot["data"] === "string" ? shot["data"] : "";
    return {
      ...this.summaryOf(s),
      mime: "image/jpeg",
      data,
      canGoBack: nav.canGoBack,
      canGoForward: nav.canGoForward,
    };
  }

  /** Direct human input (from Mac, Web, or remote iPhone): never logged to LLM transcripts. */
  async humanInput(sessionId: string, input: BrowserHumanInput): Promise<BrowserSessionSummary> {
    const s = this.requireSession(sessionId);
    switch (input.kind) {
      case "tap": {
        const px = Math.round(Math.min(1, Math.max(0, input.x)) * s.width);
        const py = Math.round(Math.min(1, Math.max(0, input.y)) * s.height);
        await this.clickPoint(s, px, py);
        break;
      }
      case "scroll": {
        const px = Math.round(Math.min(1, Math.max(0, input.x)) * s.width);
        const py = Math.round(Math.min(1, Math.max(0, input.y)) * s.height);
        await s.transport.send("Input.dispatchMouseEvent", {
          type: "mouseWheel", x: px, y: py, deltaX: 0, deltaY: Math.min(2000, Math.max(-2000, input.deltaY)),
        });
        break;
      }
      case "text":
        await s.transport.send("Input.insertText", { text: input.text });
        break;
      case "key":
        await this.pressKey(s, input.key);
        break;
      case "navigate": {
        const url = normalizeNavUrl(input.url);
        this.checkOriginAllowed(s.profile, url);
        await s.transport.send("Page.navigate", { url });
        break;
      }
      case "back": {
        const nav = await s.transport.send("Page.getNavigationHistory");
        const idx = typeof nav["currentIndex"] === "number" ? nav["currentIndex"] : 0;
        const entries = Array.isArray(nav["entries"]) ? nav["entries"] as Array<Record<string, unknown>> : [];
        if (idx > 0 && typeof entries[idx - 1]?.["id"] === "number") {
          await s.transport.send("Page.navigateToHistoryEntry", { entryId: entries[idx - 1]!["id"] });
        }
        break;
      }
      case "forward": {
        const nav = await s.transport.send("Page.getNavigationHistory");
        const idx = typeof nav["currentIndex"] === "number" ? nav["currentIndex"] : 0;
        const entries = Array.isArray(nav["entries"]) ? nav["entries"] as Array<Record<string, unknown>> : [];
        if (idx + 1 < entries.length && typeof entries[idx + 1]?.["id"] === "number") {
          await s.transport.send("Page.navigateToHistoryEntry", { entryId: entries[idx + 1]!["id"] });
        }
        break;
      }
      case "reload":
        await s.transport.send("Page.reload");
        break;
    }
    await this.refreshMeta(s);
    this.onUpdated?.();
    return this.summaryOf(s);
  }

  setTakeover(sessionId: string, active: boolean, reason: string | null = null): BrowserSessionSummary {
    const s = this.requireSession(sessionId);
    s.takeover = active;
    s.takeoverReason = active ? (reason ?? "Human took over") : null;
    this.onUpdated?.();
    return this.summaryOf(s);
  }

  /**
   * Injects a 1Password credential field straight into the focused browser field inside the trusted host process.
   * Secret bytes NEVER leave the Mac or enter any LLM context.
   */
  async fillCredential(sessionId: string, itemId: string, field: CredentialField, broker: CredentialBroker): Promise<{ ok: true; filled: CredentialField; origin: string }> {
    const s = this.requireSession(sessionId);
    await this.refreshMeta(s);
    const origin = safeOriginOf(s.lastUrl);
    if (!origin) throw Object.assign(new Error("Open a website before filling a 1Password login."), { code: "invalid_params" });
    const secret = await broker.fetchFieldForOrigin(itemId, origin, field);
    await s.transport.send("Input.insertText", { text: secret });
    return { ok: true, filled: field, origin };
  }

  closeSession(sessionId: string): boolean {
    const s = this.sessions.get(sessionId);
    if (!s) return false;
    this.sessions.delete(sessionId);
    s.transport.close();
    s.closeProcess();
    this.onUpdated?.();
    return true;
  }

  closeAll(): void {
    for (const id of [...this.sessions.keys()]) this.closeSession(id);
    if (this.reaper !== null) { clearInterval(this.reaper); this.reaper = null; }
  }
}
