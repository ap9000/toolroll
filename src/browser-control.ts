/**
 * Lightweight Shared Human + Agent Browser Control Engine (ADR 0007).
 *
 * Uses the machine's existing Chrome/Chromium on demand with isolated per-profile `--user-data-dir` directories
 * (`~/.local/share/toolroll/browser-profiles/<slug>/`) so your daily Chrome profile is never touched, cookies persist
 * cleanly across sessions, and zero RAM is consumed while idle.
 *
 * Drives Chrome over its own CDP pipe (`--remote-debugging-pipe`: no debugging port for anything else to reach):
 * - Accessibility-tree snapshots (`Accessibility.getFullAXTree`) with compact interactive refs (`e1..e80`), stripping
 *   password field values so secrets never leak to agents.
 * - Batched multi-step actions (`click`, `type`, `press`, `scroll`, `navigate`, `wait`) with host-verified `{ url, origin, title }`.
 * - Live compressed JPEG frame streaming + direct human input (`tap`, `scroll`, `key`, `text`, `navigate`, `back`, `forward`, `reload`).
 * - Human Takeover lock: while taken over, agent mutations are refused (`takeover_active`) and human secure text goes
 *   straight to CDP `Input.insertText` without entering LLM transcripts.
 * - Host-side 1Password injection via `CredentialBroker` (domain-checked against CDP-verified origin), only into the
 *   focused field of that kind in the top frame; filled secrets and secure human text stay masked in later snapshots.
 */

import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { Readable, Writable } from "node:stream";

import { chromeLaunchArgs } from "./chrome-launch.js";
import type { CredentialBroker, CredentialField } from "./credential-broker.js";
import { BROWSER_APPS } from "./program-folders.js";
import { withoutProtectedEnv } from "./protected-storage.js";

/** An installed Chrome or Chromium that no build can change (program-folders.ts): it runs outside the guard. */
function findHeadlessBrowser(): string | null {
  const fixed = [
    ...BROWSER_APPS.map(app => join(app, "Contents/MacOS", basename(app, ".app"))),
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
  ];
  for (const p of fixed) {
    try { if (statSync(p).isFile()) return p; } catch { /* next */ }
  }
  return null;
}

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

interface BrowserAxNode {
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

/** Who acts: an agent is refused while a person has taken over; a person acts only while they have. */
export type BrowserActor = "agent" | "human";

export type BrowserHumanInput =
  | { kind: "tap"; x: number; y: number }
  | { kind: "scroll"; x: number; y: number; deltaY: number }
  | { kind: "text"; text: string; secure?: boolean }
  | { kind: "key"; key: string }
  | { kind: "navigate"; url: string }
  | { kind: "back" }
  | { kind: "forward" }
  | { kind: "reload" };

export interface CdpTransport {
  send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  close(): void;
  /** CDP events of the page session; returns the unsubscribe. Without it a 1Password fill is refused. */
  on?(event: string, listener: (params: Record<string, unknown>) => void): () => void;
  /** Called once when the connection to the browser ends (closed, crashed or exited). */
  onClose?(listener: () => void): void;
}

export interface BrowserControlDeps {
  home?: () => string;
  browserPath?: () => string | null;
  idleTimeoutMs?: number;
  nowMs?: () => number;
  onUpdated?: () => void;
  /** Test seam: provide a mock CDP session instead of spawning Chrome. */
  launchSession?: (profile: string, url: string) => Promise<{ transport: CdpTransport; closeProcess: () => void }>;
  /** How long Chrome gets to exit after SIGTERM before its exact pid gets SIGKILL. */
  killGraceMs?: number;
}

const PROFILE_SLUG = /^[a-z0-9][a-z0-9-]{0,31}$/;
const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 820;
const DEFAULT_IDLE_MS = 5 * 60_000;
const CDP_CALL_TIMEOUT_MS = 20_000;
const MAX_AX_NODES = 80;
const MASK = "••••••";
/** Any run this long of a remembered secret (or the whole of a shorter one) masks the text holding it. */
const SECRET_RUN = 4;
const FILL_WORLD = "toolroll-credential-fill";

/**
 * Runs in an isolated world of the CDP-verified top frame, so page script can't patch the DOM bindings it uses. Finds the
 * focused element (through open shadow roots, never into a frame: a focused frame is its own <iframe> element) and
 * accepts only an enabled <input> of the field's kind on the expected origin. Given a value it fills that same element
 * in the same step, so no focus change or navigation can come between the check and the write, and returns the element
 * (its node is masked from then on).
 */
const FOCUSED_FIELD_FILL = `function (field, origin, value) {
  let el = document.activeElement;
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
  if (window !== window.top || location.origin !== origin || !el || el.tagName !== "INPUT" || el.disabled || el.readOnly) return false;
  const type = el.type, auto = String(el.getAttribute("autocomplete") || "").toLowerCase().split(/\\s+/);
  const pw = auto.includes("current-password") || auto.includes("new-password");
  const ok = field === "password" ? type === "password" || (pw && type === "text")
    : !pw && (field === "username" ? ["text", "email", "tel"] : ["text", "tel", "number", "password"]).includes(type);
  if (!ok || value === null) return ok;
  el.value = value;
  el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertReplacementText" }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return el;
}`;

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

const coded = (code: string, message: string): Error => Object.assign(new Error(message), { code });

/**
 * Chrome DevTools Protocol over the browser's own pipe (`--remote-debugging-pipe`, fds 3 and 4): Chrome opens no
 * debugging port, so nothing else on the Mac (another account, a web page, an agent's shell) can find or drive it.
 * Messages are NUL-terminated JSON; page commands ride the attached target's flattened session.
 */
export class PipeCdpClient implements CdpTransport {
  sessionId: string | null = null;
  private nextId = 1;
  private partial = Buffer.alloc(0);
  private readonly pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly listeners = new Map<string, Set<(params: Record<string, unknown>) => void>>();
  private closeListeners: Array<() => void> = [];
  private closed = false;

  constructor(private readonly toChrome: Writable, fromChrome: Readable) {
    fromChrome.on("data", (chunk: Buffer) => {
      let buf = Buffer.concat([this.partial, chunk]);
      for (let end = buf.indexOf(0); end !== -1; end = buf.indexOf(0)) {
        this.receive(buf.subarray(0, end).toString("utf8"));
        buf = buf.subarray(end + 1);
      }
      this.partial = buf;
    });
    fromChrome.on("close", () => this.failAll("Browser connection closed."));
    fromChrome.on("error", () => this.failAll("Browser connection error."));
    toChrome.on("error", () => this.failAll("Browser connection error."));
  }

  on(event: string, listener: (params: Record<string, unknown>) => void): () => void {
    const set = this.listeners.get(event) ?? new Set();
    this.listeners.set(event, set.add(listener));
    return () => { set.delete(listener); };
  }

  onClose(listener: () => void): void {
    if (this.closed) listener();
    else this.closeListeners.push(listener);
  }

  private receive(text: string): void {
    let msg: { id?: number; method?: string; sessionId?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { message?: string } };
    try { msg = JSON.parse(text) as typeof msg; } catch { return; }
    if (msg.id === undefined && typeof msg.method === "string") {
      if (msg.sessionId === (this.sessionId ?? undefined)) for (const one of this.listeners.get(msg.method) ?? []) one(msg.params ?? {});
      return;
    }
    const entry = typeof msg.id === "number" ? this.pending.get(msg.id) : undefined;
    if (!entry) return;
    this.pending.delete(msg.id!);
    clearTimeout(entry.timer);
    if (msg.error) entry.reject(new Error(msg.error.message ?? "CDP error"));
    else entry.resolve(msg.result ?? {});
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new Error("Browser session is closed."));
    const id = this.nextId++;
    const session = this.sessionId !== null && !method.startsWith("Target.") ? { sessionId: this.sessionId } : {};
    return new Promise((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectCall(new Error(`Browser timed out on ${method}.`));
      }, CDP_CALL_TIMEOUT_MS);
      this.pending.set(id, { resolve: resolveCall, reject: rejectCall, timer });
      this.toChrome.write(`${JSON.stringify({ id, method, params, ...session })}\0`);
    });
  }

  close(): void {
    if (this.closed) return;
    this.failAll("Browser session closed.");
    try { this.toChrome.end(); } catch { /* ignore */ }
  }

  private failAll(message: string): void {
    this.closed = true;
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(message));
    }
    this.pending.clear();
    const listeners = this.closeListeners;
    this.closeListeners = [];
    for (const one of listeners) one();
  }
}

async function launchChromeCdp(browserBin: string, profileDir: string, startUrl: string, killGraceMs: number): Promise<{ transport: CdpTransport; closeProcess: () => void }> {
  // The profile holds the session's cookies: this account's alone.
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  chmodSync(profileDir, 0o700);
  // Its keychain on a Mac needs the person's own home. A Linux system's launcher would take options from there.
  const home = process.platform === "darwin" ? homedir() : profileDir;
  const args = chromeLaunchArgs([
    "--headless=new",
    "--remote-debugging-pipe",
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    `--window-size=${DEFAULT_WIDTH},${DEFAULT_HEIGHT}`,
    startUrl,
  ], { ephemeral: false });
  const child = spawn(browserBin, args, {
    stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
    env: { ...withoutProtectedEnv(process.env), HOME: home, ...(process.platform === "darwin" ? {} : { XDG_CONFIG_HOME: undefined }) }, // no 1Password session or chat token in the browser
  });
  const client = new PipeCdpClient(child.stdio[3] as Writable, child.stdio[4] as Readable);
  child.on("error", () => client.close());
  child.on("exit", () => client.close());
  // SIGTERM, then SIGKILL to this exact child if it hasn't exited by the deadline.
  const killChild = () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const deadline = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) try { child.kill("SIGKILL"); } catch { /* gone */ }
    }, killGraceMs);
    deadline.unref?.();
    child.once("exit", () => clearTimeout(deadline));
    try { child.kill("SIGTERM"); } catch { /* ignore */ }
  };

  try {
    let targetId: string | null = null;
    for (let attempt = 0; attempt < 25 && targetId === null; attempt += 1) {
      const listed = await client.send("Target.getTargets");
      const page = (Array.isArray(listed["targetInfos"]) ? listed["targetInfos"] as Array<Record<string, unknown>> : [])
        .find(one => one["type"] === "page" && typeof one["targetId"] === "string");
      if (page) targetId = String(page["targetId"]);
      else await new Promise(r => setTimeout(r, 150));
    }
    if (targetId === null) throw new Error("Couldn't find an active page target in Chrome.");
    const attached = await client.send("Target.attachToTarget", { targetId, flatten: true });
    if (typeof attached["sessionId"] !== "string") throw new Error("Couldn't attach to the page in Chrome.");
    client.sessionId = attached["sessionId"];
    await client.send("Page.enable");
    await client.send("DOM.enable");
    await client.send("Accessibility.enable");
    await client.send("Emulation.setDeviceMetricsOverride", {
      width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT, deviceScaleFactor: 1, mobile: false,
    });
    return { transport: client, closeProcess: killChild };
  } catch (err) {
    client.close();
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
  /** Keyed digests, by run length, of every SECRET_RUN-long run of each secret filled here or text a person typed
   * securely (a filled username: the whole of it). Any agent-visible text holding one is masked. The key is this
   * session's own and only digests are kept, never the secret. Kept for the session's life. */
  secretKey: Buffer;
  secrets: Map<number, Set<string>>;
  /** Elements a secret was filled into: their name and value are masked whatever they hold, for the session's life. */
  maskedNodes: Set<number>;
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
  private readonly killGraceMs: number;
  private readonly sessions = new Map<string, ActiveSession>();
  private reaper: ReturnType<typeof setInterval> | null = null;

  constructor(deps: BrowserControlDeps = {}) {
    this.home = deps.home ?? homedir;
    this.browserPath = deps.browserPath ?? (findHeadlessBrowser);
    this.idleTimeoutMs = deps.idleTimeoutMs ?? DEFAULT_IDLE_MS;
    this.nowMs = deps.nowMs ?? Date.now;
    this.onUpdated = deps.onUpdated;
    this.launchOverride = deps.launchSession;
    this.killGraceMs = deps.killGraceMs ?? 5_000;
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
    mkdirSync(this.profilesRoot(), { recursive: true, mode: 0o700 });
    writeFileSync(join(this.profilesRoot(), "profiles.json"), `${JSON.stringify({ profiles: list }, null, 2)}\n`, { mode: 0o600 });
  }

  listProfiles(viewer: BrowserActor = "agent"): BrowserProfileInfo[] {
    const configs = this.loadProfileConfigs();
    return configs.map(cfg => {
      const active = [...this.sessions.values()].find(s => s.profile === cfg.id) ?? null;
      return {
        id: cfg.id,
        label: cfg.label,
        allowedOrigins: cfg.allowedOrigins,
        activeSession: active === null ? null : viewer === "agent" ? this.forAgent(active, this.summaryOf(active)) : this.summaryOf(active),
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

  /** The takeover lock: an agent is refused while a person has the session, a person until they take it over. */
  private requireActor(s: ActiveSession, actor: BrowserActor): void {
    if (actor === "agent" && s.takeover) throw coded("takeover_active", "A person has taken over this browser session. Wait until they hand it back.");
    if (actor === "human" && !s.takeover) throw coded("takeover_required", "Take over this browser session before controlling it.");
  }

  private mac(s: ActiveSession, text: string): string {
    return createHmac("sha256", s.secretKey).update(text).digest("base64");
  }

  /** Remembers every `run`-long run of `secret` (the whole of it when shorter), never evicted. */
  private remember(s: ActiveSession, secret: string, run = SECRET_RUN): void {
    const len = Math.min(secret.length, run);
    if (len === 0) return;
    const macs = s.secrets.get(len) ?? new Set<string>();
    for (let i = 0; i + len <= secret.length; i += 1) macs.add(this.mac(s, secret.slice(i, i + len)));
    s.secrets.set(len, macs);
  }

  /** The mask when `text` holds any remembered run, else `text`. */
  private redact(s: ActiveSession, text: string): string {
    for (const [len, macs] of s.secrets) {
      for (let i = 0; i + len <= text.length; i += 1) if (macs.has(this.mac(s, text.slice(i, i + len)))) return MASK;
    }
    return text;
  }

  /** The one road out to an agent: every string in a result (url, origin, title, names, values, messages) masked. */
  private forAgent<T>(s: ActiveSession, value: T): T {
    if (typeof value === "string") return this.redact(s, value) as T;
    if (Array.isArray(value)) return value.map(one => this.forAgent(s, one)) as T;
    if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.forAgent(s, v)])) as T;
    return value;
  }

  /** Runs `work` for `actor`; an agent's result and any error message it gets pass through `forAgent`. */
  private async answer<T>(s: ActiveSession, actor: BrowserActor, work: () => Promise<T>): Promise<T> {
    if (actor !== "agent") return work();
    try {
      return this.forAgent(s, await work());
    } catch (err) {
      if (err instanceof Error) {
        err.message = this.redact(s, err.message);
        if (err.stack !== undefined) err.stack = this.redact(s, err.stack); // the stack repeats the message
      }
      throw err;
    }
  }

  /** One CDP input step, refused the moment the actor no longer holds the session (a takeover or hand-back that
   * lands while an earlier step was awaited). */
  private async input(s: ActiveSession, actor: BrowserActor, method: string, params: Record<string, unknown>): Promise<void> {
    this.requireActor(s, actor);
    await s.transport.send(method, params);
  }

  /** The top frame's id and origin as Chrome reports them now, never a URL a caller or the page claimed. */
  private async verifiedTop(s: ActiveSession): Promise<{ frameId: string; origin: string }> {
    const tree = await s.transport.send("Page.getFrameTree");
    const frame = (tree["frameTree"] as Record<string, unknown> | undefined)?.["frame"] as Record<string, unknown> | undefined;
    const frameId = typeof frame?.["id"] === "string" ? frame["id"] : "";
    const origin = safeOriginOf(typeof frame?.["url"] === "string" ? frame["url"] : "");
    const claimed = frame?.["securityOrigin"];
    if (!frameId || !origin || (typeof claimed === "string" && claimed !== origin)) {
      throw coded("invalid_params", "Open a website before filling a 1Password login.");
    }
    return { frameId, origin };
  }

  /** The tab's CDP-verified top-frame origin, or "" when no website is open. */
  async verifiedOrigin(sessionId: string, actor: BrowserActor = "agent"): Promise<string> {
    const s = this.requireSession(sessionId);
    return this.answer(s, actor, () => this.verifiedTop(s).then(top => top.origin, () => ""));
  }

  /** A fresh isolated world in the top frame, by its system-unique id (a numeric context id can be reused by another
   * process after a navigation; this one can't). */
  private async isolatedWorld(s: ActiveSession, frameId: string): Promise<string> {
    const unavailable = () => coded("unavailable", "Couldn't reach the page to fill the login.");
    if (s.transport.on === undefined) throw unavailable();
    const created: Array<Record<string, unknown>> = [];
    const off = s.transport.on("Runtime.executionContextCreated", params => { created.push((params["context"] ?? {}) as Record<string, unknown>); });
    try {
      const world = await s.transport.send("Page.createIsolatedWorld", { frameId, worldName: FILL_WORLD });
      await s.transport.send("Runtime.enable"); // reports every live context, this world included
      await s.transport.send("Runtime.disable");
      const context = created.find(one => one["id"] === world["executionContextId"] && one["name"] === FILL_WORLD
        && (one["auxData"] as Record<string, unknown> | undefined)?.["frameId"] === frameId);
      if (typeof context?.["uniqueId"] !== "string") throw unavailable();
      return context["uniqueId"];
    } finally {
      off();
    }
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

  async openSession(opts: { profile?: string; url?: string } = {}, actor: BrowserActor = "agent"): Promise<BrowserSessionSummary> {
    const profile = opts.profile?.trim().toLowerCase() || "default";
    if (!PROFILE_SLUG.test(profile)) throw Object.assign(new Error("Profile name must be lowercase letters, digits, or dashes."), { code: "invalid_params" });
    const startUrl = opts.url ? normalizeNavUrl(opts.url) : "about:blank";
    this.checkOriginAllowed(profile, startUrl);

    const existing = [...this.sessions.values()].find(s => s.profile === profile);
    if (existing) {
      existing.lastActivityMs = this.nowMs();
      return this.answer(existing, actor, async () => {
        if (opts.url) {
          this.requireActor(existing, actor);
          await existing.transport.send("Page.navigate", { url: startUrl });
          await this.refreshMeta(existing);
        }
        this.onUpdated?.();
        return this.summaryOf(existing);
      });
    }

    const launched = this.launchOverride
      ? await this.launchOverride(profile, startUrl)
      : await (() => {
        const bin = this.browserPath();
        if (!bin) throw Object.assign(new Error("No Chrome or Chromium browser was found on your Mac."), { code: "unavailable" });
        return launchChromeCdp(bin, join(this.profilesRoot(), profile), startUrl, this.killGraceMs);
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
      secretKey: randomBytes(32),
      secrets: new Map(),
      maskedNodes: new Set(),
    };
    this.sessions.set(id, session);
    // A browser that crashed or exited takes its session with it.
    launched.transport.onClose?.(() => { if (this.sessions.get(id) === session) this.closeSession(id); });
    this.ensureReaper();
    try { await this.refreshMeta(session); } catch { /* initial blank page */ }
    this.onUpdated?.();
    return this.answer(session, actor, async () => this.summaryOf(session));
  }

  /** Antigravity-style accessibility tree snapshot: compact interactive refs; password values, filled elements and
   * remembered secrets masked. An agent reads none while a person has taken over. */
  async snapshot(sessionId: string, actor: BrowserActor = "agent"): Promise<BrowserSnapshot> {
    const s = this.requireSession(sessionId);
    this.requireActor(s, actor);
    await this.refreshMeta(s);
    const res = await s.transport.send("Accessibility.getFullAXTree");
    this.requireActor(s, actor); // taken over while the tree was read: nothing goes back
    const rawNodes = Array.isArray(res["nodes"]) ? res["nodes"] as Array<Record<string, unknown>> : [];
    s.refToBackendNodeId.clear();
    const nodes: BrowserAxNode[] = [];
    let counter = 1;
    // Kept a little past the cut so a secret running across it is still seen, masked, then cut.
    const keep = (text: string, limit: number) => text.slice(0, limit + 256);
    for (const raw of rawNodes) {
      if (raw["ignored"] === true) continue;
      const roleObj = raw["role"] as Record<string, unknown> | undefined;
      const role = typeof roleObj?.["value"] === "string" ? roleObj["value"].toLowerCase() : "";
      if (!INTERACTIVE_ROLES.has(role)) continue;
      const nameObj = raw["name"] as Record<string, unknown> | undefined;
      const name = typeof nameObj?.["value"] === "string" ? keep(nameObj["value"].trim(), 140) : "";
      const backendId = typeof raw["backendDOMNodeId"] === "number" ? raw["backendDOMNodeId"] : null;
      const props = Array.isArray(raw["properties"]) ? raw["properties"] as Array<Record<string, unknown>> : [];
      const isPassword = props.some(p => p["name"] === "isPassword" && (p["value"] as Record<string, unknown> | undefined)?.["value"] === true)
        || /password|passcode|secret|otp|token/i.test(name);
      const focused = props.some(p => p["name"] === "focused" && (p["value"] as Record<string, unknown> | undefined)?.["value"] === true);
      const valObj = raw["value"] as Record<string, unknown> | undefined;
      const rawVal = typeof valObj?.["value"] === "string" ? keep(valObj["value"], 120) : null;
      const ref = `e${counter++}`;
      if (backendId !== null) s.refToBackendNodeId.set(ref, backendId);
      const filled = backendId !== null && s.maskedNodes.has(backendId);
      nodes.push({ ref, role, name: filled ? MASK : name, value: filled ? MASK : isPassword ? (rawVal ? MASK : null) : rawVal, focused });
      if (nodes.length >= MAX_AX_NODES) break;
    }
    const seen = this.forAgent(s, { session: this.summaryOf(s), nodes });
    return { ...seen, nodes: seen.nodes.map(one => ({ ...one, name: one.name.slice(0, 140), value: one.value?.slice(0, 120) ?? null })) };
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

  private async clickPoint(s: ActiveSession, actor: BrowserActor, x: number, y: number): Promise<void> {
    await this.input(s, actor, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await this.input(s, actor, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await s.transport.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 }); // never leave it pressed
  }

  private async pressKey(s: ActiveSession, actor: BrowserActor, key: string): Promise<void> {
    const map: Record<string, { code: string; key: string; keyCode: number; text?: string }> = {
      Enter: { code: "Enter", key: "Enter", keyCode: 13, text: "\r" },
      Backspace: { code: "Backspace", key: "Backspace", keyCode: 8 },
      Tab: { code: "Tab", key: "Tab", keyCode: 9 },
      Escape: { code: "Escape", key: "Escape", keyCode: 27 },
      ArrowDown: { code: "ArrowDown", key: "ArrowDown", keyCode: 40 },
      ArrowUp: { code: "ArrowUp", key: "ArrowUp", keyCode: 38 },
    };
    const spec = map[key] ?? { code: key, key, keyCode: 0 };
    await this.input(s, actor, "Input.dispatchKeyEvent", {
      type: "keyDown", key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.keyCode, nativeVirtualKeyCode: spec.keyCode,
      ...(spec.text ? { text: spec.text } : {}),
    });
    await s.transport.send("Input.dispatchKeyEvent", {
      type: "keyUp", key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.keyCode, nativeVirtualKeyCode: spec.keyCode,
    });
  }

  /** Executes a batch of browser actions in one round-trip (Cua / Antigravity style). */
  async actBatch(sessionId: string, actions: readonly BrowserBatchAction[], actor: BrowserActor = "agent"): Promise<{ session: BrowserSessionSummary; stepsRun: number }> {
    const s = this.requireSession(sessionId);
    return this.answer(s, actor, () => this.runBatch(s, actions, actor));
  }

  private async runBatch(s: ActiveSession, actions: readonly BrowserBatchAction[], actor: BrowserActor): Promise<{ session: BrowserSessionSummary; stepsRun: number }> {
    this.requireActor(s, actor);
    if (actions.length > 20) throw Object.assign(new Error("At most 20 actions per batch."), { code: "invalid_params" });
    let stepsRun = 0;
    for (const act of actions) {
      this.requireActor(s, actor); // a takeover mid-batch stops the rest
      switch (act.op) {
        case "navigate": {
          const url = normalizeNavUrl(act.url);
          this.checkOriginAllowed(s.profile, url);
          await this.input(s, actor, "Page.navigate", { url });
          break;
        }
        case "click": {
          const pt = act.ref ? await this.centerOfRef(s, act.ref)
            : (typeof act.x === "number" && typeof act.y === "number" ? { x: act.x, y: act.y } : null);
          if (!pt) throw Object.assign(new Error("click requires ref or (x, y)."), { code: "invalid_params" });
          await this.clickPoint(s, actor, pt.x, pt.y);
          break;
        }
        case "type": {
          if (act.ref) {
            const pt = await this.centerOfRef(s, act.ref);
            await this.clickPoint(s, actor, pt.x, pt.y);
          }
          await this.input(s, actor, "Input.insertText", { text: act.text });
          break;
        }
        case "press":
          await this.pressKey(s, actor, act.key);
          break;
        case "scroll":
          await this.input(s, actor, "Input.dispatchMouseEvent", {
            type: "mouseWheel", x: act.x ?? s.width / 2, y: act.y ?? s.height / 2, deltaX: 0, deltaY: act.deltaY,
          });
          break;
        case "wait":
          await new Promise(r => setTimeout(r, Math.min(5_000, Math.max(0, act.ms))));
          break;
        default:
          throw coded("invalid_params", "Unknown browser action.");
      }
      stepsRun += 1;
    }
    await this.refreshMeta(s);
    this.onUpdated?.();
    return { session: this.summaryOf(s), stepsRun };
  }

  /** Captures a compressed JPEG frame of the live browser for a person viewing on Mac/Web/iPhone. Never an agent's: a
   * picture of a revealed field can't be masked. */
  async frame(sessionId: string, quality = 62, viewer: BrowserActor = "agent"): Promise<BrowserFrame> {
    if (viewer === "agent") throw coded("not_allowed", "Browser screenshots go only to people; use a snapshot.");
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

  /** Direct human input (from Mac, Web, or remote iPhone) while taken over: never logged to LLM transcripts, and secure
   * text stays masked in later agent snapshots. */
  requireTakeover(sessionId: string) {
    this.requireActor(this.requireSession(sessionId), "human");
  }

  async ordinaryText(sessionId: string, text: string, check: () => void) {
    const s = this.requireSession(sessionId);
    this.requireActor(s, "human");
    const { frameId, origin } = await this.verifiedTop(s);
    const uniqueContextId = await this.isolatedWorld(s, frameId);
    this.requireActor(s, "human");
    // Focus can move between CDP calls. Check and insert in one isolated-world turn.
    const insert = async (value: string | null) => s.transport.send("Runtime.callFunctionOn", {
      uniqueContextId, returnByValue: true, silent: true, arguments: [{ value: origin }, { value }],
      functionDeclaration: `function(origin, text) {
        const el = document.activeElement;
        if (window !== window.top || location.origin !== origin || !el || el.disabled || el.readOnly ||
            !(el.tagName === "TEXTAREA" || el.tagName === "INPUT" && ["text","search"].includes(el.type)) ||
            /pass|otp|token|secret|key|code|credential|pin|auth|cc-/i.test([el.id,el.name,el.autocomplete,el.placeholder,el.getAttribute("aria-label")].join(" "))) return false;
        if (text === null) return true;
        el.setRangeText(text, el.selectionStart, el.selectionEnd, "end");
        el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
        return true;
      }`,
    });
    if (((await insert(null)).result as { value?: unknown })?.value !== true) return null;
    this.requireActor(s, "human");
    check();
    return ((await insert(text)).result as { value?: unknown })?.value === true ? this.summaryOf(s) : null;
  }

  async humanInput(sessionId: string, input: BrowserHumanInput, check: () => void = () => {}): Promise<BrowserSessionSummary> {
    const s = this.requireSession(sessionId);
    this.requireActor(s, "human");
    switch (input.kind) {
      case "tap": {
        const px = Math.round(Math.min(1, Math.max(0, input.x)) * s.width);
        const py = Math.round(Math.min(1, Math.max(0, input.y)) * s.height);
        await this.clickPoint(s, "human", px, py);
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
        if (input.secure === true) this.remember(s, input.text);
        await s.transport.send("Input.insertText", { text: input.text });
        break;
      case "key":
        await this.pressKey(s, "human", input.key);
        break;
      case "navigate": {
        const url = normalizeNavUrl(input.url);
        this.checkOriginAllowed(s.profile, url);
        await s.transport.send("Page.navigate", { url });
        break;
      }
      case "back": {
        const nav = await s.transport.send("Page.getNavigationHistory");
        check();
        const idx = typeof nav["currentIndex"] === "number" ? nav["currentIndex"] : 0;
        const entries = Array.isArray(nav["entries"]) ? nav["entries"] as Array<Record<string, unknown>> : [];
        if (idx > 0 && typeof entries[idx - 1]?.["id"] === "number") {
          await s.transport.send("Page.navigateToHistoryEntry", { entryId: entries[idx - 1]!["id"] });
        }
        break;
      }
      case "forward": {
        const nav = await s.transport.send("Page.getNavigationHistory");
        check();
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
   * Fills a 1Password field inside the trusted host process: the secret goes from `op` straight into the focused field
   * of that kind (a real password field for a password) in the CDP-verified top frame, whose origin the item must
   * match. Never a text box, textarea, editable region, frame or another site. Secret bytes NEVER leave the Mac or
   * enter any LLM context, and later snapshots mask them.
   */
  async fillCredential(
    sessionId: string, itemId: string, field: CredentialField, broker: CredentialBroker, actor: BrowserActor = "agent",
    /** The caller's own standing, proved again right before the secret is written (throws to refuse). */
    stillAllowed: () => void = () => {},
  ): Promise<{ ok: true; filled: CredentialField; origin: string }> {
    const s = this.requireSession(sessionId);
    return this.answer(s, actor, () => this.fill(s, itemId, field, broker, actor, stillAllowed));
  }

  private async fill(s: ActiveSession, itemId: string, field: CredentialField, broker: CredentialBroker, actor: BrowserActor, stillAllowed: () => void): Promise<{ ok: true; filled: CredentialField; origin: string }> {
    this.requireActor(s, actor);
    const { frameId, origin } = await this.verifiedTop(s);
    const uniqueContextId = await this.isolatedWorld(s, frameId);
    const inFocusedField = (value: string | null) => s.transport.send("Runtime.callFunctionOn", {
      functionDeclaration: FOCUSED_FIELD_FILL, uniqueContextId, returnByValue: false, silent: true,
      arguments: [{ value: field }, { value: origin }, { value }],
    }).then(res => res["exceptionDetails"] === undefined ? (res["result"] ?? {}) as Record<string, unknown> : {});
    const refused = () => coded("field_mismatch", `Refused: select the site's ${field === "otp" ? "one-time code" : field} field on ${origin} first (not a text box, a frame or another site).`);
    if ((await inFocusedField(null))["value"] !== true) throw refused();
    stillAllowed();
    const secret = await broker.fetchFieldForOrigin(itemId, origin, field);
    this.requireActor(s, actor); // the lock or the caller's standing may have changed while 1Password answered
    stillAllowed();
    this.remember(s, secret, field === "username" ? secret.length : SECRET_RUN);
    const filled = await inFocusedField(secret);
    if (typeof filled["objectId"] !== "string") throw refused();
    // The element now holds the secret: masked by identity from here on, whatever it shows later.
    const node = await s.transport.send("DOM.describeNode", { objectId: filled["objectId"] }).catch(() => ({}) as Record<string, unknown>);
    const backendNodeId = (node["node"] as Record<string, unknown> | undefined)?.["backendNodeId"];
    if (typeof backendNodeId === "number") s.maskedNodes.add(backendNodeId);
    await s.transport.send("Runtime.releaseObject", { objectId: filled["objectId"] }).catch(() => {});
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
