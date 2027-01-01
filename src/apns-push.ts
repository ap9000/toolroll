/**
 * Zero-dependency APNs HTTP/2 sender for the Toolroll iOS Companion.
 *
 * Uses `node:crypto` (ES256 JWT cached up to 50 minutes per Apple's 60-minute spec)
 * and `node:http2` (persistent pooled sessions to `api.push.apple.com` and
 * `api.sandbox.push.apple.com`), with an injectable transport seam for deterministic tests.
 *
 * Supports 3 push types:
 * 1. Alert push (`apns-push-type: alert`, `apns-collapse-id`, `time-sensitive` for
 *    approvals/questions/reviews, privacy-safe generic title/body unless opted in,
 *    category `TOOLROLL_DECISION`).
 * 2. Silent withdrawal push (`apns-push-type: background`, `content-available: 1`,
 *    `withdrawId` + `apns-collapse-id`) so iOS clears stale Lock Screen notifications
 *    the instant a card/task is answered on Mac/Web.
 * 3. Live Activity push (`apns-push-type: liveactivity`, topic `<bundleId>.push-type.liveactivity`)
 *    for remote Dynamic Island & Lock Screen build progress updates.
 *
 * Security / privacy:
 * - Never hardcode key contents in the repository.
 * - Never log private keys, signing tokens, or raw APNs device tokens.
 * - Outbound alert text passes `privateValue` before leaving this computer.
 */

import { createCipheriv, hkdfSync, randomBytes, createPrivateKey, sign as cryptoSign, type KeyObject } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import * as http2 from "node:http2";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { ed25519Sign } from "./companion/relay-auth.js";
import { privateValue } from "./outbound-privacy.js";

export const APNS_PRODUCTION_AUTHORITY = "https://api.push.apple.com";
export const APNS_SANDBOX_AUTHORITY = "https://api.sandbox.push.apple.com";

/** Apple allows APNs provider tokens up to 60 minutes; rotate at 50 minutes. */
export const APNS_JWT_MAX_AGE_MS = 50 * 60 * 1000;
const APNS_REQUEST_TIMEOUT_MS = 10_000;
export const APNS_DECISION_CATEGORY = "TOOLROLL_DECISION";

/** Defaults for the app's public identifiers (both are published by Apple in the app and its site association). */
export const DEFAULT_APNS_TEAM_ID = "R2LSGQ532L";
export const DEFAULT_APNS_BUNDLE_ID = "dev.toolroll.ios";

/** Apple reference epoch: 2001-01-01T00:00:00Z in Unix seconds (for Swift JSONDecoder default Date). */
const APPLE_REFERENCE_DATE_UNIX_SEC = 978_307_200;

const APNS_TOKEN_HEX = /^[0-9a-fA-F]{64,256}$/;
const APNS_ID_KEY = /^[A-Za-z0-9]{10}$/;
const APNS_BUNDLE_ID = /^[A-Za-z0-9.-]{3,128}$/;

export interface ApnsConfig {
  keyId: string;
  teamId: string;
  bundleId: string;
  /** Path to `.p8` file (either `keyPath` or `privateKeyPem` is provided). */
  keyPath?: string;
  /** In-memory PEM private key (primarily for tests or preloaded config). */
  privateKeyPem?: string;
  /** Optional default sandbox mode when a token record does not specify one. */
  defaultSandbox?: boolean;
  /** Whether alert payloads may include task titles (default false: privacy-safe generic text). */
  showTitles?: boolean;
}

export interface LoadApnsConfigOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  /** Optional workspace/config directory checked for `apns.json` before `~/.toolroll/apns.json`. */
  configDir?: string;
}

interface RawApnsJson {
  pushUrl?: unknown;
  pushRoutes?: unknown;
  keyId?: unknown;
  teamId?: unknown;
  bundleId?: unknown;
  keyPath?: unknown;
  sandbox?: unknown;
  defaultSandbox?: unknown;
  showTitles?: unknown;
}

function expandHome(rawPath: string, homeDir: string): string {
  if (rawPath === "~") return homeDir;
  if (rawPath.startsWith("~/")) return join(homeDir, rawPath.slice(2));
  return resolve(rawPath);
}

function readJsonFile(path: string): RawApnsJson | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parsed !== null && typeof parsed === "object" ? (parsed as RawApnsJson) : null;
  } catch {
    return null;
  }
}

function parseBoolEnv(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes") return true;
  if (v === "0" || v === "false" || v === "no") return false;
  return undefined;
}

let reportedMissingKey = false;
function missingKey(): null {
  if (!reportedMissingKey) {
    reportedMissingKey = true;
    console.warn("iPhone push is off. Put one AuthKey_<ID>.p8 in ~/.toolroll/keys or set keyPath and keyId in ~/.toolroll/apns.json.");
  }
  return null;
}

/** The single `AuthKey_<KEYID>.p8` in a folder; none or several (ambiguous) means no auto-discovered key. */
function discoverKeyFile(dir: string): string | undefined {
  let names: string[];
  try { names = readdirSync(dir); } catch { return undefined; }
  const keys = names.filter(name => /^AuthKey_[A-Za-z0-9]{10}\.p8$/.test(name));
  return keys.length === 1 ? join(dir, keys[0]!) : undefined;
}

/**
 * Resolve APNs configuration from:
 * 1. Environment variables (`TOOLROLL_APNS_KEY_PATH`, `TOOLROLL_APNS_KEY_ID`,
 *    `TOOLROLL_APNS_TEAM_ID`, `TOOLROLL_APNS_BUNDLE_ID`, `TOOLROLL_APNS_SANDBOX`, `TOOLROLL_APNS_SHOW_TITLES`)
 * 2. `<configDir>/apns.json` or `~/.toolroll/apns.json`
 * 3. Auto-discovery: the one `AuthKey_<KEYID>.p8` in `~/.toolroll/keys` (the key ID is read from its name)
 *
 * Returns `null` if no usable `.p8` key file exists on disk (or if `TOOLROLL_APNS_DISABLED=1`).
 */
export function loadApnsConfig(opts: LoadApnsConfigOptions = {}): ApnsConfig | null {
  const env = opts.env ?? process.env;
  if (parseBoolEnv(env["TOOLROLL_APNS_DISABLED"]) === true) return null;

  const home = opts.homeDir ?? homedir();
  const toolrollDir = join(home, ".toolroll");
  const json =
    (opts.configDir !== undefined ? readJsonFile(join(opts.configDir, "apns.json")) : null) ??
    readJsonFile(join(toolrollDir, "apns.json"));

  const defaultKeyPath = discoverKeyFile(join(toolrollDir, "keys"));

  const envKeyPath = env["TOOLROLL_APNS_KEY_PATH"]?.trim();
  const jsonKeyPath = typeof json?.keyPath === "string" && json.keyPath.trim() !== "" ? json.keyPath.trim() : undefined;
  const candidateKeyPath = envKeyPath || jsonKeyPath || defaultKeyPath;

  const explicitId = env["TOOLROLL_APNS_KEY_ID"]?.trim() ||
    (typeof json?.keyId === "string" ? json.keyId.trim() : "");
  if (candidateKeyPath === undefined) return explicitId ? null : missingKey();
  const keyPath = expandHome(candidateKeyPath, home);
  const keyId = explicitId || /AuthKey_([A-Za-z0-9]{10})\.p8$/.exec(keyPath)?.[1];
  if (!keyId) return missingKey();
  if (!existsSync(keyPath)) return null;

  const teamId =
    env["TOOLROLL_APNS_TEAM_ID"]?.trim() ||
    (typeof json?.teamId === "string" && json.teamId.trim() !== "" ? json.teamId.trim() : undefined) ||
    DEFAULT_APNS_TEAM_ID;

  const bundleId =
    env["TOOLROLL_APNS_BUNDLE_ID"]?.trim() ||
    (typeof json?.bundleId === "string" && json.bundleId.trim() !== "" ? json.bundleId.trim() : undefined) ||
    DEFAULT_APNS_BUNDLE_ID;

  if (!APNS_ID_KEY.test(keyId) || !APNS_ID_KEY.test(teamId) || !APNS_BUNDLE_ID.test(bundleId)) {
    return null;
  }

  const defaultSandbox =
    parseBoolEnv(env["TOOLROLL_APNS_SANDBOX"]) ??
    (typeof json?.defaultSandbox === "boolean" ? json.defaultSandbox : typeof json?.sandbox === "boolean" ? json.sandbox : false);

  const showTitles =
    parseBoolEnv(env["TOOLROLL_APNS_SHOW_TITLES"]) ??
    (typeof json?.showTitles === "boolean" ? json.showTitles : false);

  return { keyId, teamId, bundleId, keyPath, defaultSandbox, showTitles };
}

/** Validate and normalize a hex-encoded APNs device or Live Activity token. */
export function normalizeApnsToken(raw: string): string | null {
  const trimmed = raw.trim();
  if (!APNS_TOKEN_HEX.test(trimmed) || trimmed.length % 2 !== 0) return null;
  return trimmed.toLowerCase();
}

// ---- ES256 JWT signing & caching --------------------------------------------

const b64url = (buf: Buffer | string): string => Buffer.from(buf).toString("base64url");

/** Mint one ES256 APNs provider JWT (`alg: ES256`, `kid`, `iss`, `iat`), IEEE-P1363 signature. */
function signApnsJwt(
  key: KeyObject,
  keyId: string,
  teamId: string,
  issuedAtSec: number,
): string {
  const header = b64url(JSON.stringify({ alg: "ES256", kid: keyId }));
  const claims = b64url(JSON.stringify({ iss: teamId, iat: Math.floor(issuedAtSec) }));
  const signingInput = `${header}.${claims}`;
  const sig = cryptoSign("sha256", Buffer.from(signingInput, "utf8"), {
    key,
    dsaEncoding: "ieee-p1363",
  });
  return `${signingInput}.${b64url(sig)}`;
}

/** Caches the signed APNs ES256 JWT for up to 50 minutes (per Apple's 60-min spec). */
export class ApnsJwtCache {
  private readonly key: KeyObject;
  private readonly keyId: string;
  private readonly teamId: string;
  private readonly maxAgeMs: number;
  private readonly clock: () => number;
  private cached: { token: string; mintedAtMs: number } | null = null;

  constructor(opts: {
    privateKeyPem: string;
    keyId: string;
    teamId: string;
    maxAgeMs?: number;
    clock?: () => number;
  }) {
    this.key = createPrivateKey({ key: opts.privateKeyPem, format: "pem" });
    this.keyId = opts.keyId;
    this.teamId = opts.teamId;
    this.maxAgeMs = opts.maxAgeMs ?? APNS_JWT_MAX_AGE_MS;
    this.clock = opts.clock ?? (() => Date.now());
  }

  getToken(): string {
    const nowMs = this.clock();
    if (
      this.cached !== null &&
      nowMs >= this.cached.mintedAtMs &&
      nowMs - this.cached.mintedAtMs < this.maxAgeMs
    ) {
      return this.cached.token;
    }
    const token = signApnsJwt(this.key, this.keyId, this.teamId, Math.floor(nowMs / 1000));
    this.cached = { token, mintedAtMs: nowMs };
    return token;
  }

  invalidate(): void {
    this.cached = null;
  }
}

// ---- HTTP/2 transport -------------------------------------------------------

export interface ApnsRequest {
  authority: string;
  path: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
}

export interface ApnsResponse {
  status: number;
  apnsId: string | null;
  reason: string | null;
  timestamp?: number | null;
}

export type ApnsTransport = (request: ApnsRequest) => Promise<ApnsResponse>;

/**
 * Pooled HTTP/2 client transport using Node's built-in `node:http2`.
 * Maintains at most one live session per authority (production / sandbox),
 * reconnecting transparently if closed or after GOAWAY.
 */
export class Http2ApnsTransport {
  private readonly sessions = new Map<string, http2.ClientHttp2Session>();

  private sessionFor(authority: string): http2.ClientHttp2Session {
    const existing = this.sessions.get(authority);
    if (existing !== undefined && !existing.closed && !existing.destroyed) {
      return existing;
    }
    const session = http2.connect(authority);
    session.unref?.();
    const drop = () => {
      if (this.sessions.get(authority) === session) this.sessions.delete(authority);
    };
    session.on("close", drop);
    session.on("goaway", () => {
      drop();
      session.close();
    });
    session.on("error", () => {
      drop();
      session.destroy();
    });
    this.sessions.set(authority, session);
    return session;
  }

  readonly send: ApnsTransport = (request: ApnsRequest): Promise<ApnsResponse> => {
    return new Promise<ApnsResponse>((resolvePromise, rejectPromise) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        fn();
      };

      const session = this.sessionFor(request.authority);
      const bodyBuf = Buffer.from(request.body, "utf8");
      const req = session.request({
        ":method": "POST",
        ":path": request.path,
        ...request.headers,
        "content-type": "application/json",
        "content-length": String(bodyBuf.byteLength),
      });

      let status = 0;
      let apnsId: string | null = null;
      const chunks: Buffer[] = [];

      req.setTimeout(request.timeoutMs, () => {
        req.close(http2.constants.NGHTTP2_CANCEL);
        done(() => rejectPromise(new Error("APNs HTTP/2 request timed out")));
      });

      req.on("response", headers => {
        status = Number(headers[":status"] ?? 0);
        const rawId = headers["apns-id"];
        apnsId = typeof rawId === "string" ? rawId : null;
      });

      req.on("data", chunk => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });

      req.on("end", () => {
        let reason: string | null = null;
        let timestamp: number | null = null;
        if (chunks.length > 0) {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
              reason?: unknown;
              timestamp?: unknown;
            };
            if (typeof parsed.reason === "string") reason = parsed.reason;
            if (typeof parsed.timestamp === "number") timestamp = parsed.timestamp;
          } catch {
            // Non-JSON body (unexpected); keep reason null.
          }
        }
        done(() => resolvePromise({ status, apnsId, reason, timestamp }));
      });

      req.on("error", err => {
        done(() => rejectPromise(err));
      });

      req.end(bodyBuf);
    });
  };

  close(): void {
    for (const session of this.sessions.values()) {
      try {
        session.close();
      } catch {
        session.destroy();
      }
    }
    this.sessions.clear();
  }
}

// ---- Push payloads & invalidation classification ----------------------------

type ApnsInterruptionLevel = "passive" | "active" | "time-sensitive";

export interface ApnsAlertInput {
  alertScope?: string;
  taskScope?: string;
  notificationId: string;
  /** Generic privacy-safe title (defaults to "Toolroll"). */
  title?: string;
  /** Generic privacy-safe body (checked with `privateValue`). */
  body: string;
  /** Optional task/notification title used only when `showTitles` is explicitly true AND privacy-safe. */
  detailedTitle?: string | null;
  /** Optional detailed body used only when `showTitles` is explicitly true AND privacy-safe. */
  detailedBody?: string | null;
  showTitles?: boolean;
  /** Whether this alert represents an approval, question, or review requiring attention. */
  timeSensitive?: boolean;
  badge?: number | null;
  /** Safe console/app link path (e.g. `/n/42` or `/d/7`). */
  url?: string | null;
  taskId?: string | null;
  category?: string;
  expirationSec?: number;
}

export interface ApnsLiveActivityContentState {
  needsCount: number;
  runningCount: number;
  runningMore: boolean;
  topTaskId: string | null;
  topMac?: string | null;
  topTitle: string | null;
  topStatus: string | null;
  topNeedsYou: boolean;
  /** ISO date or Date — encoded as Apple reference date seconds for ActivityKit's JSONDecoder. */
  updatedAt: Date | number;
  workspaceLabel: string;
}

export interface ApnsLiveActivityInput {
  event: "update" | "end";
  contentState: ApnsLiveActivityContentState;
  /** Unix timestamp in seconds (defaults to clock now). */
  timestampSec?: number;
  /** Optional stale date in Unix seconds (ActivityKit marks stale after this). */
  staleDateSec?: number;
  /** Optional dismissal date in Unix seconds (for `end` events). */
  dismissalDateSec?: number;
}

export interface ApnsDeliveryResult {
  ok: boolean;
  status: number;
  apnsId: string | null;
  reason: string | null;
  /** True when APNs explicitly reports the token is dead/invalid (410 Unregistered or BadDeviceToken). */
  invalidToken: boolean;
  invalidSince?: number;
}

/** Whether APNs rejected this device token permanently so it must be pruned from storage. */
function isInvalidApnsTokenResponse(res: Pick<ApnsResponse, "status" | "reason">): boolean {
  if (res.status === 410) return true;
  if (res.status === 400 && (res.reason === "BadDeviceToken" || res.reason === "DeviceTokenNotForTopic")) {
    return true;
  }
  return false;
}

const TIME_SENSITIVE_CLASSES = new Set(["decision", "pick", "merge", "release"]);
const TIME_SENSITIVE_KINDS = new Set([
  "decision",
  "task-ask",
  "direct-chat-step",
  "plan-ready",
  "pull-request-ready",
  "acceptance-ready",
  "release-ready",
]);

/** Approvals, questions, and reviews use Apple's `time-sensitive` interruption level. */
export function isTimeSensitiveNotification(input: { pushClass?: string | null; kind?: string | null }): boolean {
  if (input.pushClass != null && TIME_SENSITIVE_CLASSES.has(input.pushClass)) return true;
  if (input.kind != null && TIME_SENSITIVE_KINDS.has(input.kind)) return true;
  return false;
}

/**
 * Build a privacy-safe APNs alert payload.
 * Generic words are always used unless `showTitles` is explicitly opted in, and even then
 * any string that fails `privateValue` falls back to generic words.
 */
function buildAlertApnsPayload(input: ApnsAlertInput): Record<string, unknown> {
  const safeFallbackTitle = "Toolroll";
  const safeFallbackBody = "Toolroll needs your attention";

  let title = input.title && !privateValue(input.title) ? input.title : safeFallbackTitle;
  let body = input.body && !privateValue(input.body) ? input.body : safeFallbackBody;

  if (input.showTitles === true) {
    if (input.detailedTitle && input.detailedTitle.trim() !== "" && !privateValue(input.detailedTitle)) {
      title = input.detailedTitle.trim().slice(0, 100);
    }
    if (input.detailedBody && input.detailedBody.trim() !== "" && !privateValue(input.detailedBody)) {
      body = input.detailedBody.trim().slice(0, 180);
    }
  }

  const interruptionLevel: ApnsInterruptionLevel = input.timeSensitive ? "time-sensitive" : "active";
  const aps: Record<string, unknown> = {
    alert: { title, body },
    sound: "default",
    category: input.category ?? APNS_DECISION_CATEGORY,
    "interruption-level": interruptionLevel,
    "thread-id": "toolroll",
  };
  if (typeof input.badge === "number" && Number.isSafeInteger(input.badge) && input.badge >= 0) {
    aps["badge"] = input.badge;
  }

  const payload: Record<string, unknown> = {
    aps,
    notificationId: input.notificationId,
  };
  if (input.alertScope && /^[0-9a-f]{24}$/.test(input.alertScope)) payload["alertScope"] = input.alertScope;
  if (input.taskScope && /^[0-9a-f]{24}$/.test(input.taskScope)) payload["taskScope"] = input.taskScope;
  if (input.url && !privateValue(input.url)) payload["url"] = input.url;
  if (input.taskId && /^[A-Za-z0-9_-]{1,128}$/.test(input.taskId)) payload["taskId"] = input.taskId;
  return payload;
}

/** Build a silent background withdrawal payload so iOS clears stale Lock Screen alerts. */
function buildWithdrawalApnsPayload(notificationId: string, badge?: number | null): Record<string, unknown> {
  const aps: Record<string, unknown> = { "content-available": 1 };
  if (typeof badge === "number" && Number.isSafeInteger(badge) && badge >= 0) {
    aps["badge"] = badge;
  }
  return {
    aps,
    withdrawId: notificationId,
  };
}

/** Build an ActivityKit remote push payload matching Swift `CompanionActivityContent`. */
function buildLiveActivityApnsPayload(input: ApnsLiveActivityInput, nowSec: number): Record<string, unknown> {
  const updatedUnixSec =
    input.contentState.updatedAt instanceof Date
      ? input.contentState.updatedAt.getTime() / 1000
      : input.contentState.updatedAt;
  const updatedAppleRefSec = updatedUnixSec - APPLE_REFERENCE_DATE_UNIX_SEC;

  const safeTitle =
    input.contentState.topTitle !== null && !privateValue(input.contentState.topTitle)
      ? input.contentState.topTitle.slice(0, 80)
      : null;
  const safeWorkspace = !privateValue(input.contentState.workspaceLabel)
    ? input.contentState.workspaceLabel.slice(0, 40)
    : "Your Mac";

  const contentState: Record<string, unknown> = {
    needsCount: input.contentState.needsCount,
    runningCount: input.contentState.runningCount,
    runningMore: input.contentState.runningMore,
    topTaskId: input.contentState.topTaskId,
    topTitle: safeTitle,
    topStatus: input.contentState.topStatus,
    topNeedsYou: input.contentState.topNeedsYou,
    updatedAt: updatedAppleRefSec,
    workspaceLabel: safeWorkspace,
  };
  if (input.contentState.topMac !== undefined) {
    contentState["topMac"] = input.contentState.topMac;
  }

  const aps: Record<string, unknown> = {
    timestamp: Math.floor(input.timestampSec ?? nowSec),
    event: input.event,
    "content-state": contentState,
  };
  if (input.staleDateSec !== undefined) aps["stale-date"] = Math.floor(input.staleDateSec);
  if (input.dismissalDateSec !== undefined) aps["dismissal-date"] = Math.floor(input.dismissalDateSec);

  return { aps };
}

// ---- ApnsSender -------------------------------------------------------------

export interface ApnsSenderOptions {
  config: ApnsConfig;
  transport?: ApnsTransport;
  clock?: () => number;
  timeoutMs?: number;
  /** Called immediately when APNs returns `410 Unregistered` or `BadDeviceToken` so callers prune the dead token. */
  onInvalidToken?: (tokenHex: string, reason: string) => void | Promise<void>;
}

export class ApnsSender {
  readonly config: ApnsConfig;
  private readonly jwtCache: ApnsJwtCache;
  private readonly transport: ApnsTransport;
  private readonly ownedHttp2: Http2ApnsTransport | null;
  private readonly clock: () => number;
  private readonly timeoutMs: number;
  private readonly onInvalidToken: ((tokenHex: string, reason: string) => void | Promise<void>) | undefined;

  constructor(opts: ApnsSenderOptions) {
    this.config = opts.config;
    const pem =
      opts.config.privateKeyPem ??
      (opts.config.keyPath !== undefined ? readFileSync(opts.config.keyPath, "utf8") : undefined);
    if (pem === undefined || pem.trim() === "") {
      throw new Error("APNs config requires keyPath or privateKeyPem");
    }
    this.clock = opts.clock ?? (() => Date.now());
    this.jwtCache = new ApnsJwtCache({
      privateKeyPem: pem,
      keyId: opts.config.keyId,
      teamId: opts.config.teamId,
      clock: this.clock,
    });
    if (opts.transport !== undefined) {
      this.transport = opts.transport;
      this.ownedHttp2 = null;
    } else {
      this.ownedHttp2 = new Http2ApnsTransport();
      this.transport = this.ownedHttp2.send;
    }
    this.timeoutMs = opts.timeoutMs ?? APNS_REQUEST_TIMEOUT_MS;
    this.onInvalidToken = opts.onInvalidToken;
  }

  /** Send an alert notification (Type 1). */
  async sendAlert(
    deviceTokenHex: string,
    alert: ApnsAlertInput,
    opts: AlertOptions = {},
  ): Promise<ApnsDeliveryResult> {
    const token = normalizeApnsToken(deviceTokenHex);
    if (token === null) {
      await this.onInvalidToken?.(deviceTokenHex, "MalformedDeviceToken");
      return { ok: false, status: 400, apnsId: null, reason: "MalformedDeviceToken", invalidToken: true };
    }
    const showTitles = alert.showTitles ?? this.config.showTitles ?? false;
    const exp = Math.floor(this.clock() / 1000) + 300;
    const payload = opts.pairing
      ? encryptedPush(opts.pairing, "alert", buildAlertApnsPayload({ ...alert, showTitles }), exp)
      : buildAlertApnsPayload({ ...alert, showTitles });
    const headers: Record<string, string> = {
      "apns-push-type": "alert",
      "apns-topic": this.config.bundleId,
      "apns-priority": "10",
      "apns-collapse-id": opts.pairing ? randomBytes(16).toString("base64url") : alert.notificationId.slice(0, 64),
      ...(opts.pairing && { "apns-expiration": String(exp) }),
    };
    if (alert.expirationSec !== undefined) {
      headers["apns-expiration"] = String(Math.floor(alert.expirationSec));
    }
    return this.deliver(token, opts.sandbox ?? this.config.defaultSandbox ?? false, headers, payload);
  }

  /** Send a silent background withdrawal push (Type 2) so iOS clears stale Lock Screen alerts. */
  async sendWithdrawal(
    deviceTokenHex: string,
    notificationId: string,
    opts: AlertOptions = {},
  ): Promise<ApnsDeliveryResult> {
    const token = normalizeApnsToken(deviceTokenHex);
    if (token === null) {
      await this.onInvalidToken?.(deviceTokenHex, "MalformedDeviceToken");
      return { ok: false, status: 400, apnsId: null, reason: "MalformedDeviceToken", invalidToken: true };
    }
    const exp = Math.floor(this.clock() / 1000) + 300;
    const plain = buildWithdrawalApnsPayload(notificationId, opts.badge);
    const payload = opts.pairing ? encryptedPush(opts.pairing, "withdraw", plain, exp) : plain;
    const headers: Record<string, string> = {
      "apns-push-type": "background",
      "apns-topic": this.config.bundleId,
      "apns-priority": "5",
      "apns-collapse-id": opts.pairing ? randomBytes(16).toString("base64url") : notificationId.slice(0, 64),
      ...(opts.pairing && { "apns-expiration": String(exp) }),
    };
    return this.deliver(token, opts.sandbox ?? this.config.defaultSandbox ?? false, headers, payload);
  }

  /** Send an ActivityKit Live Activity push (Type 3). */
  async sendLiveActivity(
    activityTokenHex: string,
    input: ApnsLiveActivityInput,
    opts: { sandbox?: boolean } = {},
  ): Promise<ApnsDeliveryResult> {
    const token = normalizeApnsToken(activityTokenHex);
    if (token === null) {
      await this.onInvalidToken?.(activityTokenHex, "MalformedDeviceToken");
      return { ok: false, status: 400, apnsId: null, reason: "MalformedDeviceToken", invalidToken: true };
    }
    const nowSec = Math.floor(this.clock() / 1000);
    const payload = buildLiveActivityApnsPayload(input, nowSec);
    const headers: Record<string, string> = {
      "apns-push-type": "liveactivity",
      "apns-topic": `${this.config.bundleId}.push-type.liveactivity`,
      "apns-priority": "10",
    };
    return this.deliver(token, opts.sandbox ?? this.config.defaultSandbox ?? false, headers, payload);
  }

  private async deliver(
    tokenHex: string,
    sandbox: boolean,
    pushHeaders: Record<string, string>,
    payload: Record<string, unknown>,
  ): Promise<ApnsDeliveryResult> {
    const authority = sandbox ? APNS_SANDBOX_AUTHORITY : APNS_PRODUCTION_AUTHORITY;
    const headers: Record<string, string> = {
      authorization: `bearer ${this.jwtCache.getToken()}`,
      ...pushHeaders,
    };
    const body = JSON.stringify(payload);

    let res: ApnsResponse;
    try {
      res = await this.transport({
        authority,
        path: `/3/device/${tokenHex}`,
        headers,
        body,
        timeoutMs: this.timeoutMs,
      });
    } catch {
      return { ok: false, status: 0, apnsId: null, reason: "NetworkError", invalidToken: false };
    }

    if (res.status === 403 && res.reason === "ExpiredProviderToken") {
      this.jwtCache.invalidate();
    }

    const invalidToken = isInvalidApnsTokenResponse(res);
    if (invalidToken) {
      await this.onInvalidToken?.(tokenHex, res.reason ?? `HTTP_${res.status}`);
    }

    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      apnsId: res.apnsId,
      reason: res.reason,
      invalidToken,
      ...(typeof res.timestamp === "number" && { invalidSince: res.timestamp }),
    };
  }

  close(): void {
    this.ownedHttp2?.close();
  }
}

interface PushPairing {
  machineId: string;
  deviceId: string;
  devicePsk: Buffer;
}
interface AlertOptions {
  sandbox?: boolean;
  badge?: number | null;
  pairing?: PushPairing;
}
type PushKind = "alert" | "withdraw";

// A pairing already has fresh independent key material. Bind the derived key to
// the machine and purpose so a background withdrawal cannot become an alert.
function encryptedPush(pairing: PushPairing, kind: PushKind, payload: object, exp: number) {
  const { machineId, devicePsk } = pairing;
  if (devicePsk.length !== 32 || !/^[a-z2-7]{26}$/.test(machineId)) throw new Error("Invalid push pairing");
  const aad = Buffer.from("toolroll/push/ios/" + kind + "/v1\0" + machineId);
  const key = hkdfSync("sha256", devicePsk, Buffer.from(machineId), aad, 32);
  const nonce = randomBytes(12);
  const cipher = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
  const padded = Buffer.alloc(1024, 32);
  const json = Buffer.from(JSON.stringify({ exp, payload }));
  // Fallback is encrypted too. Don't truncate a UTF-8 sequence or leak the original length.
  const fallback = { aps: { alert: { title: "Toolroll", body: "Update from your Mac" } } };
  (json.length <= padded.length ? json : Buffer.from(JSON.stringify({ exp, payload: fallback }))).copy(padded);
  cipher.setAAD(aad, { plaintextLength: padded.length });
  const ct = Buffer.concat([nonce, cipher.update(padded), cipher.final(), cipher.getAuthTag()]);
  const aps = kind === "alert" ? { "mutable-content": 1, ...fallback.aps } : { "content-available": 1 };
  return { aps, tr_v: 1, tr_mid: machineId, tr_ct: ct.toString("base64") };
}

interface HostedConfig {
  origin: string;
  routes: Record<string, string>;
  showTitles: boolean;
}

/** undefined selects direct APNs. An explicitly disabled or invalid gateway never falls back. */
export function hostedPushConfig(opts: LoadApnsConfigOptions = {}): HostedConfig | null | undefined {
  const env = opts.env ?? process.env;
  if (parseBoolEnv(env["TOOLROLL_APNS_DISABLED"]) === true) return null;
  const json = (opts.configDir === undefined ? null : readJsonFile(join(opts.configDir, "apns.json"))) ??
    readJsonFile(join(opts.homeDir ?? homedir(), ".toolroll", "apns.json"));
  const raw = env["TOOLROLL_PUSH_URL"] ?? json?.pushUrl;
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.protocol !== "https:" || (raw !== url.origin && raw !== url.origin + "/")) return null;
  // Only use grants explicitly provisioned for this exact origin.
  const byOrigin = json?.pushRoutes as Record<string, unknown> | undefined;
  const routes = byOrigin?.[url.origin];
  if (!routes || typeof routes !== "object" || Array.isArray(routes) || !Object.keys(routes).length ||
    !Object.values(routes).every(cap => typeof cap === "string" && /^[A-Za-z0-9_-]{64,2048}$/.test(cap))) return null;
  return { origin: url.origin, routes: routes as Record<string, string>,
    showTitles: parseBoolEnv(env["TOOLROLL_APNS_SHOW_TITLES"]) ?? json?.showTitles === true };
}

const failed = (status: number, reason: string): ApnsDeliveryResult =>
  ({ ok: false, status, reason, apnsId: null, invalidToken: false });

export class HostedPushSender {
  constructor(
    private readonly config: HostedConfig,
    private readonly machine: { machineId: string; relayPriv: Buffer },
    private readonly clock: () => number = Date.now,
    private readonly post: typeof fetch = fetch,
  ) {}

  sendAlert(token: string, alert: ApnsAlertInput, opts: AlertOptions) {
    return this.send(token, "alert", buildAlertApnsPayload({ ...alert, showTitles: this.config.showTitles }), opts);
  }
  sendWithdrawal(token: string, id: string, opts: AlertOptions) {
    return this.send(token, "withdraw", buildWithdrawalApnsPayload(id, opts.badge), opts);
  }

  private async send(token: string, kind: PushKind, plain: object, opts: AlertOptions): Promise<ApnsDeliveryResult> {
    const { pairing } = opts;
    if (!pairing || pairing.machineId !== this.machine.machineId || normalizeApnsToken(token) !== token) return failed(403, "InvalidPairing");
    const cap = this.config.routes[pairing.deviceId];
    if (typeof cap !== "string") return failed(403, "MissingRoute");
    const iat = Math.floor(this.clock() / 1000), exp = iat + 300;
    const jti = randomBytes(16).toString("base64url");
    const { tr_mid, tr_ct, tr_v } = encryptedPush(pairing, kind, plain, exp);
    const url = new URL("/v1/ios/alert", this.config.origin);
    if (url.protocol !== "https:" || url.origin !== this.config.origin) return failed(403, "InvalidGateway");
    const msg = ["toolroll-push-request-v1", url.host, "POST", url.pathname, opts.sandbox ? "sandbox" : "production",
      tr_mid, token, kind, iat, exp, jti, cap, tr_ct].join("\0");
    const sig = ed25519Sign(this.machine.relayPriv, Buffer.from(msg)).toString("base64url");
    try {
      const response = await this.post(url, {
        method: "POST", headers: { "content-type": "application/json" }, redirect: "error",
        signal: AbortSignal.timeout(APNS_REQUEST_TIMEOUT_MS),
        body: JSON.stringify({ tr_v, tr_mid, tr_ct, kind, cap, iat, exp, jti, sig }),
      });
      const { status } = response;
      if (status !== 200 && status !== 410) {
        await response.body?.cancel();
        return failed(status, "GatewayRejected");
      }
      const result = await response.json() as { code: string; invalidSince?: number };
      if (status === 200 && result.code === "accepted") return { ok: true, status, reason: null, apnsId: null, invalidToken: false };
      if (status === 410 && result.code === "registration_expired") {
        return { ...failed(status, "Unregistered"), invalidToken: true,
          ...(typeof result.invalidSince === "number" && { invalidSince: result.invalidSince }) };
      }
      return failed(status, "GatewayRejected");
    } catch { return failed(0, "NetworkError"); }
  }
}
