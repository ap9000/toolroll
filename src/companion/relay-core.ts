/**
 * The companion relay's protocol, once (normative contract: relay/PROTOCOL.md): the constants, tokens, claims,
 * challenges, rate buckets and deadlines, and one machine room's state machine (`RelayRoom`) — admission calls, the
 * connect order, frame routing and closes. Pure: no Node and no Workers globals beyond WebCrypto, TextEncoder and
 * atob/btoa, so the hosted relay (relay/cloudflare, a Durable Object over SQLite) and the reference relay
 * (relay-server.ts, Node over memory) are thin I/O shells around the same code, and relay/conformance/suite.ts holds
 * both to it. A host supplies storage and sockets (`RoomHost`); this file decides.
 */

export const MAX_NOISE_MESSAGE_BYTES = 65_535;
export const ENVELOPE_HEADER_BYTES = 5;
export const MAX_DAEMON_FRAME_BYTES = MAX_NOISE_MESSAGE_BYTES + ENVELOPE_HEADER_BYTES;
export const HEARTBEAT_PAYLOAD_BYTES = 8;

export const OP = Object.freeze({ PEER_OPEN: 0x01, PEER_DATA: 0x02, PEER_CLOSE: 0x03, HEARTBEAT: 0x04, HEARTBEAT_ACK: 0x05 });

/** Close codes (relay/PROTOCOL.md "Close codes"). */
export const CLOSE = Object.freeze({ normal: 1000, protocol: 4400, revoked: 4403, timeout: 4408, superseded: 4409, rateLimited: 4429, daemonGone: 4503 });

const DAY_MS = 24 * 60 * 60 * 1000;

/** relay/PROTOCOL.md, "Limits". The same numbers live in test/fixtures/companion-wire.json (the suites compare). */
export const LIMITS = Object.freeze({
  phoneFirstFrameMs: 10_000,
  phoneIdleMs: 90_000,
  daemonSilenceMs: 60_000,
  socketsPerMachine: 4,
  devicesPerMachine: 32,
  tombstonesPerMachine: 256,
  tombstoneMs: 30 * DAY_MS,
  roomIdleDeleteMs: 90 * DAY_MS,
  phoneUp: { framesPerMin: 600, framesBurst: 120, bytesPerMin: 4 * 1024 * 1024, bytesBurst: 1024 * 1024 },
  phoneDown: { bytesPerMin: 16 * 1024 * 1024, bytesBurst: 4 * 1024 * 1024 },
  machineUp: { bytesPerMin: 32 * 1024 * 1024, bytesBurst: 8 * 1024 * 1024 },
  machineDown: { bytesPerMin: 64 * 1024 * 1024, bytesBurst: 16 * 1024 * 1024 },
  registerPerMin: 20,
  connectPerMin: 120,
  clientPerMin: 600,
  registerBodyBytes: 4096,
  putBodyBytes: 16_384,
  postBodyBytes: 4096,
  challengeTtlMs: 60_000,
});

export const TOKEN = Object.freeze({ maxTtlSec: 300, skewSec: 30, maxPartBytes: 1024, pairMaxUses: 3 });

/** Replay budgets per principal within one machine (PROTOCOL.md "Replay"): the daemon's rows are reserved, each
 * device and each pair session has its own, and class totals bound the room (512 + 32 × 64 + 4 × 16). */
export const REPLAY = Object.freeze({ daemon: 512, perDevice: 64, perPairSession: 16, devicesTotal: 32 * 64, pairSessionsTotal: 4 * 16 });

export const MACHINE_ID = /^[a-z2-7]{26}$/;
export const ID = /^[A-Za-z0-9_-]{1,128}$/;
export const JTI = /^[A-Za-z0-9_-]{16,64}$/;
const B64URL = /^[A-Za-z0-9_-]+$/;

export type Role = "daemon" | "pair" | "device";
export type PrincipalKind = Role;
export type RefusalCode =
  | "bad_request" | "token_invalid" | "token_expired" | "token_not_yet_valid" | "device_revoked" | "machine_unknown"
  | "device_unknown" | "rate_limited" | "too_many_peers" | "replay_cache_full" | "daemon_unavailable";
export interface Refusal { status: number; code: RefusalCode; retryAfterSec?: number }

const refusal = (status: number, code: RefusalCode, retryAfterSec?: number): Refusal => retryAfterSec === undefined ? { status, code } : { status, code, retryAfterSec };
export const BAD_REQUEST = refusal(400, "bad_request");
export const TOKEN_INVALID = refusal(401, "token_invalid");
export const MACHINE_UNKNOWN = refusal(404, "machine_unknown");
export const SHED = refusal(429, "rate_limited", 60);

/** The principal a token's jti is charged to (the daemon, one deviceId or one pairSessionId) and its budget. */
export function principalOf(parsed: Pick<ParsedToken, "role" | "deviceId" | "pairSessionId">): { kind: PrincipalKind; key: string; own: number; total: number } {
  if (parsed.role === "device") return { kind: "device", key: `d:${parsed.deviceId}`, own: REPLAY.perDevice, total: REPLAY.devicesTotal };
  if (parsed.role === "pair") return { kind: "pair", key: `p:${parsed.pairSessionId}`, own: REPLAY.perPairSession, total: REPLAY.pairSessionsTotal };
  return { kind: "daemon", key: "daemon", own: REPLAY.daemon, total: REPLAY.daemon };
}

/** Uses a `jti` may have: pair tokens ride in the QR and a phone may retry, so 3; every other role once. */
export const maxUses = (role: Role): number => role === "pair" ? TOKEN.pairMaxUses : 1;

// ---- base64url / base32 / WebCrypto ----

export function fromB64Url(s: string): Uint8Array {
  if (!B64URL.test(s)) throw new Error("not base64url");
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, ch => ch.charCodeAt(0));
}

export function toB64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A 32-byte Ed25519 key in unpadded base64url, or null. */
export function relayKeyOrNull(value: unknown): Uint8Array | null {
  if (typeof value !== "string" || value.length !== 43) return null;
  try { const key = fromB64Url(value); return key.length === 32 ? key : null; } catch { return null; }
}

const utf8 = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text) as Uint8Array<ArrayBuffer>;
/** Bytes as WebCrypto takes them (a Node Buffer may sit on a shared pool). */
const bs = (bytes: Uint8Array): BufferSource => bytes as BufferSource;

export async function deriveMachineId(pubKey: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array([...utf8("toolroll-machine-id-v1\0"), ...pubKey])));
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let out = "", acc = 0, bits = 0;
  for (const byte of digest) {
    acc = ((acc << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) { bits -= 5; out += alphabet[(acc >>> bits) & 0x1f]; }
  }
  return out.slice(0, 26);
}

export async function verifyEd25519(pubRaw: Uint8Array, message: Uint8Array, sig: Uint8Array): Promise<boolean> {
  if (pubRaw.length !== 32 || sig.length !== 64) return false;
  try {
    const key = await crypto.subtle.importKey("raw", bs(pubRaw), { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify("Ed25519", key, bs(sig), bs(message));
  } catch {
    return false;
  }
}

// ---- Tokens (PROTOCOL.md "Tokens") ----

export interface ParsedToken {
  role: Role;
  machineId: string;
  deviceId?: string;
  pairSessionId?: string;
  /** The decoded claims object, unchecked beyond the fields above. */
  raw: Record<string, unknown>;
  input: Uint8Array;
  sig: Uint8Array;
}

/** Structure and routing fields only; every other claim is checked after the signature (checkClaims). */
export function parseToken(token: string): ParsedToken | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encoded, sigB64] = parts as [string, string];
  if (encoded.length === 0 || encoded.length > TOKEN.maxPartBytes || !B64URL.test(encoded) || sigB64.length !== 86 || !B64URL.test(sigB64)) return null;
  let raw: unknown;
  try { raw = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(fromB64Url(encoded))); } catch { return null; }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const c = raw as Record<string, unknown>;
  const role = c["role"], machineId = c["machineId"], deviceId = c["deviceId"], pairSessionId = c["pairSessionId"];
  if ((role !== "daemon" && role !== "pair" && role !== "device") || typeof machineId !== "string" || !MACHINE_ID.test(machineId)) return null;
  if (role === "device" && (typeof deviceId !== "string" || !ID.test(deviceId))) return null;
  if (role === "pair" && (typeof pairSessionId !== "string" || !ID.test(pairSessionId))) return null;
  return {
    role, machineId,
    ...(role === "device" ? { deviceId: deviceId as string } : {}),
    ...(role === "pair" ? { pairSessionId: pairSessionId as string } : {}),
    raw: c, input: utf8(`tr-relay-v1.${encoded}`), sig: fromB64Url(sigB64),
  };
}

/** The token an `Authorization: Bearer` header carries, parsed, or null. */
export const bearerToken = (header: string | null | undefined): ParsedToken | null =>
  typeof header === "string" && header.startsWith("Bearer ") ? parseToken(header.slice(7).trim()) : null;

export type TokenUse = "ws" | { method: "PUT" | "POST" | "DELETE"; path: string };
export type ClaimsResult = { ok: true; jti: string; exp: number } | { ok: false; code: "token_invalid" | "token_expired" | "token_not_yet_valid" };

const BASE_CLAIMS = ["v", "role", "machineId", "aud", "jti", "iat", "exp"];

/** The claim rules, after the signature: exactly the allowed keys, v=1, the exact audience, the jti grammar, integer
 * times with 0 < exp-iat ≤ 300, htm/htu exactly on (daemon-only) HTTP calls, then the clock. */
export function checkClaims(parsed: ParsedToken, aud: string, use: TokenUse, nowSec: number): ClaimsResult {
  const c = parsed.raw;
  const allowed = new Set(BASE_CLAIMS);
  if (parsed.role === "device") allowed.add("deviceId");
  if (parsed.role === "pair") allowed.add("pairSessionId");
  if (use !== "ws") { allowed.add("htm"); allowed.add("htu"); }
  const invalid = { ok: false as const, code: "token_invalid" as const };
  if (Object.keys(c).some(key => !allowed.has(key)) || BASE_CLAIMS.some(key => !(key in c))) return invalid;
  if (c["v"] !== 1 || typeof c["aud"] !== "string" || c["aud"] !== aud || aud.length === 0) return invalid;
  if (use !== "ws" && parsed.role !== "daemon") return invalid;
  if (typeof c["jti"] !== "string" || !JTI.test(c["jti"])) return invalid;
  const iat = c["iat"], exp = c["exp"];
  if (typeof iat !== "number" || typeof exp !== "number" || !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp)) return invalid;
  if (exp - iat <= 0 || exp - iat > TOKEN.maxTtlSec) return invalid;
  if (use !== "ws" && (c["htm"] !== use.method || c["htu"] !== use.path)) return invalid;
  if (iat > nowSec + TOKEN.skewSec) return { ok: false, code: "token_not_yet_valid" };
  if (exp <= nowSec - TOKEN.skewSec) return { ok: false, code: "token_expired" };
  return { ok: true, jti: c["jti"], exp };
}

/** One-time `jti` bookkeeping in memory (the reference relay's; the hosted relay keeps the same rows in SQLite): ids
 * per principal until 30 s past their expiry, each principal within its own budget. */
export class RelayReplayCache {
  private readonly rows = new Map<string, { principal: string; kind: PrincipalKind; exp: number; uses: number }>();
  private readonly perPrincipal = new Map<string, number>();
  private readonly perKind = new Map<PrincipalKind, number>();
  /** Consumes one use: "ok", "replayed" (used up) or "full" (this principal's budget is spent, nothing expired). */
  consume(principal: { kind: PrincipalKind; key: string }, jti: string, expSec: number, uses: number, nowSec: number): "ok" | "replayed" | "full" {
    const id = `${principal.key}\u0000${jti}`;
    const row = this.rows.get(id);
    if (row !== undefined) {
      if (row.uses >= uses) return "replayed";
      row.uses += 1;
      return "ok";
    }
    const budget = principalOf({ role: principal.kind });
    const over = (): boolean => (this.perPrincipal.get(principal.key) ?? 0) >= budget.own || (this.perKind.get(principal.kind) ?? 0) >= budget.total;
    if (over()) this.prune(nowSec);
    if (over()) return "full";
    this.rows.set(id, { principal: principal.key, kind: principal.kind, exp: expSec, uses: 1 });
    this.perPrincipal.set(principal.key, (this.perPrincipal.get(principal.key) ?? 0) + 1);
    this.perKind.set(principal.kind, (this.perKind.get(principal.kind) ?? 0) + 1);
    return "ok";
  }
  prune(nowSec: number): void {
    for (const [id, row] of this.rows) {
      if (row.exp >= nowSec - TOKEN.skewSec) continue;
      this.rows.delete(id);
      const left = (this.perPrincipal.get(row.principal) ?? 1) - 1;
      if (left <= 0) this.perPrincipal.delete(row.principal); else this.perPrincipal.set(row.principal, left);
      this.perKind.set(row.kind, (this.perKind.get(row.kind) ?? 1) - 1);
    }
  }
  get size(): number { return this.rows.size; }
  /** Rows charged to one principal (tests). */
  rowsOf(principalKey: string): number { return this.perPrincipal.get(principalKey) ?? 0; }
}

// ---- Envelope ----

export function encodeEnvelope(op: number, connId: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(ENVELOPE_HEADER_BYTES + payload.length);
  out[0] = op;
  new DataView(out.buffer).setUint32(1, connId >>> 0, false);
  out.set(payload, ENVELOPE_HEADER_BYTES);
  return out;
}

export const jsonBytes = (value: unknown): Uint8Array => utf8(JSON.stringify(value));

// ---- Challenges (stateless: 16 random bytes + expiry, HMAC-SHA256; no pool anyone can fill) ----

const challengeKey = (secret: string): Promise<CryptoKey> =>
  crypto.subtle.importKey("raw", utf8(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);

export async function mintChallenge(secret: string, nowMs: number): Promise<string> {
  const body = new Uint8Array(24);
  body.set(crypto.getRandomValues(new Uint8Array(16)), 0);
  new DataView(body.buffer).setBigUint64(16, BigInt(nowMs + LIMITS.challengeTtlMs), false);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", await challengeKey(secret), body));
  return toB64Url(new Uint8Array([...body, ...mac]));
}

/** Valid under any of `secrets` (the current one and, while rotating, the previous one) and not expired. */
export async function challengeValid(secrets: readonly string[], challenge: string, nowMs: number): Promise<boolean> {
  let raw: Uint8Array;
  try { raw = fromB64Url(challenge); } catch { return false; }
  if (raw.length !== 24 + 32) return false;
  const body = raw.slice(0, 24), mac = raw.slice(24);
  let signed = false;
  for (const secret of secrets) if (!signed) signed = await crypto.subtle.verify("HMAC", await challengeKey(secret), mac, body);
  return signed && Number(new DataView(body.buffer).getBigUint64(16, false)) > nowMs;
}

/** `POST /v1/machines/register`'s body checked against a challenge and the public host: the machine it proves, or why
 * not. */
export async function verifyRegistration(body: Record<string, unknown> | null, publicHost: string, secrets: readonly string[], nowMs: number): Promise<Refusal | { machineId: string; pub: string }> {
  const pub = relayKeyOrNull(body?.["relayMachinePub"]);
  const challenge = body?.["challenge"], signature = body?.["signature"];
  if (pub === null || typeof challenge !== "string" || typeof signature !== "string") return BAD_REQUEST;
  if (!(await challengeValid(secrets, challenge, nowMs))) return TOKEN_INVALID;
  let sig: Uint8Array;
  try { sig = fromB64Url(signature); } catch { return BAD_REQUEST; }
  if (!(await verifyEd25519(pub, utf8(`register\0${publicHost}\0${challenge}`), sig))) return TOKEN_INVALID;
  return { machineId: await deriveMachineId(pub), pub: toB64Url(pub) };
}

// ---- Routes, rate keys, buckets, deadlines ----

/** A path as logs name it (ids replaced). */
export const routeOf = (path: string): string => path.startsWith("/v1/machines/")
  ? path.replace(/^\/v1\/machines\/[^/]+/, "/v1/machines/:id").replace(/\/devices\/[^/]+$/, "/devices/:id") : path;

/** An admission call's target: DELETE /v1/machines/:id, PUT|POST /v1/machines/:id/devices or DELETE
 * /v1/machines/:id/devices/:deviceId. Null for any other path or method. */
export type AdmissionTarget = { method: "PUT" | "POST" | "DELETE"; path: string; machineId: string; devices: boolean; deviceId?: string };
export function admissionTarget(method: string | undefined, path: string): AdmissionTarget | null {
  const match = /^\/v1\/machines\/([a-z2-7]{26})(\/devices(?:\/([^/]*))?)?$/.exec(path);
  if (match === null || (method !== "PUT" && method !== "POST" && method !== "DELETE")) return null;
  const devices = match[2] !== undefined, deviceId = match[3];
  const shapeOk = !devices ? method === "DELETE" : deviceId === undefined ? method !== "DELETE" : method === "DELETE";
  return shapeOk ? { method, path, machineId: match[1]!, devices, ...(deviceId === undefined ? {} : { deviceId }) } : null;
}

/** The rate-limit key for a client address: IPv4 as is, IPv6 by its /64. */
export function rateKeyOf(ip: string | null | undefined): string {
  if (ip === null || ip === undefined || ip.length === 0) return "no-ip";
  const plain = ip.startsWith("::ffff:") && ip.includes(".") ? ip.slice(7) : ip;
  if (!plain.includes(":")) return plain;
  const [head, tail = ""] = plain.toLowerCase().split("::");
  const left = head!.split(":").filter(Boolean);
  const right = tail.split(":").filter(Boolean);
  const full = [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return `${full.slice(0, 4).join(":")}::/64`;
}

/** A token bucket whose state is two numbers, so it can ride in a socket attachment across hibernation. */
export interface BucketState { tokens: number; at: number }

export function bucketTake(state: BucketState, perMin: number, burst: number, cost: number, nowMs: number): boolean {
  state.tokens = Math.min(burst, state.tokens + (Math.max(0, nowMs - state.at) * perMin) / 60_000);
  state.at = nowMs;
  if (state.tokens < cost) return false;
  state.tokens -= cost;
  return true;
}

export const fullBucket = (burst: number, nowMs: number): BucketState => ({ tokens: burst, at: nowMs });

export interface Timing { phoneFirstFrameMs: number; phoneIdleMs: number; daemonSilenceMs: number }

/** Timing from the environment (tests): an override can only shorten a deadline. */
export function timingFrom(env: Record<string, unknown>): Timing {
  const pick = (name: string, fallback: number): number => {
    const raw = env[name];
    const value = typeof raw === "string" ? Number(raw) : typeof raw === "number" ? raw : NaN;
    return Number.isSafeInteger(value) && value > 0 && value <= fallback ? value : fallback;
  };
  return {
    phoneFirstFrameMs: pick("RELAY_PHONE_FIRST_FRAME_MS", LIMITS.phoneFirstFrameMs),
    phoneIdleMs: pick("RELAY_PHONE_IDLE_MS", LIMITS.phoneIdleMs),
    daemonSilenceMs: pick("RELAY_DAEMON_SILENCE_MS", LIMITS.daemonSilenceMs),
  };
}

/** One socket's state (a Durable Object keeps it in the socket's attachment, so a fresh instance decides the same). */
export interface SocketState {
  role: Role;
  /** Phones: their connId (never reused while the room exists). Daemon: 0. */
  connId: number;
  /** Daemon: its epoch. Phones: the epoch of the daemon they were admitted under. */
  epoch: number;
  peerId: string;
  openedAt: number;
  /** Phones: first frame (0 = none yet). */
  firstAt: number;
  /** Last frame in either direction (phones) or from the daemon. */
  lastAt: number;
  /** The relay or the daemon closed it: later frames are dropped and no (second) PEER_CLOSE goes out. */
  closed: boolean;
  /** Phones: up frames, up bytes, down bytes. */
  buckets?: [BucketState, BucketState, BucketState];
}

/** When this socket's deadline falls: first frame, idle, or daemon silence. */
export function socketDeadline(s: Pick<SocketState, "role" | "openedAt" | "firstAt" | "lastAt">, timing: Timing): { at: number; reason: "first_frame_timeout" | "idle_timeout" | "heartbeat_timeout" } {
  if (s.role === "daemon") return { at: Math.max(s.lastAt, s.openedAt) + timing.daemonSilenceMs, reason: "heartbeat_timeout" };
  if (s.firstAt === 0) return { at: s.openedAt + timing.phoneFirstFrameMs, reason: "first_frame_timeout" };
  return { at: Math.max(s.lastAt, s.firstAt) + timing.phoneIdleMs, reason: "idle_timeout" };
}

const phoneBuckets = (now: number): [BucketState, BucketState, BucketState] =>
  [fullBucket(LIMITS.phoneUp.framesBurst, now), fullBucket(LIMITS.phoneUp.bytesBurst, now), fullBucket(LIMITS.phoneDown.bytesBurst, now)];

// ---- One machine room ----

export interface MachineRow { machineId: string; pub: string; epoch: number; nextConnId: number }

/** What a room needs from its host: storage (synchronous, the room's own) and its sockets. */
export interface RoomHost<S> {
  now(): number;
  publicHost(): string;
  log(entry: Record<string, unknown>): void;
  /** The machine row, or null for a room nobody registered (or one deleted). */
  machine(): MachineRow | null;
  /** The device's live key, or its unexpired tombstone's key. */
  deviceKey(deviceId: string): { pub: string; revoked: boolean } | null;
  /** A device leaves the admitted set: its key kept as a tombstone. */
  removeDevice(deviceId: string): void;
  putDevice(deviceId: string, pub: string): "ok" | "full" | "rekeyed";
  replaceDevices(next: Map<string, string>): { gone: Set<string>; rekeyed: Set<string> };
  consumeJti(parsed: ParsedToken, jti: string, exp: number): "ok" | "replayed" | "full";
  /** A daemon opened under `epoch` (stored with the row). */
  daemonOpened(epoch: number): void;
  /** The next connId (never reused while the room exists). */
  takeConnId(): number;
  deleteRoom(): void | Promise<void>;
  /** Called after an accepted admission call (synchronously: its result is not awaited) or a tombstone write (the
   * host's own bookkeeping). */
  touched?(kind: "admitted" | "tombstoned"): void | Promise<void>;
  sockets(role: "daemon" | "phone"): Iterable<[S, SocketState]>;
  isOpen(ws: S): boolean;
  send(ws: S, data: Uint8Array): void;
  close(ws: S, code: number, reason: string): void;
  /** Persists a socket's state (`force`: now; else it may lag). */
  save(ws: S, state: SocketState, force?: boolean): void;
  /** The reference relay's whole-relay budget: a frame it may forward, and one it did. */
  admitFrame?(): boolean;
  forwarded?(): void;
}

export type Answer = { refusal: Refusal } | { ok: Record<string, unknown> };
type Phone<S> = { ws: S; att: SocketState };

/** One machine's room: who may connect, what is forwarded, what closes. */
export class RelayRoom<S> {
  /** All phones → daemon, and daemon → all phones (in memory: a fresh instance refills them, which only favours the user). */
  private readonly machineUp: BucketState;
  private readonly machineDown: BucketState;

  constructor(private readonly host: RoomHost<S>, readonly timing: Timing) {
    this.machineUp = fullBucket(LIMITS.machineUp.bytesBurst, host.now());
    this.machineDown = fullBucket(LIMITS.machineDown.bytesBurst, host.now());
  }

  /** The live daemon: the current epoch's socket, open and not retired. Old CLOSING sockets never count. */
  daemon(epoch = this.host.machine()?.epoch ?? -1): S | null {
    for (const [ws, att] of this.host.sockets("daemon")) if (att.epoch === epoch && !att.closed && this.host.isOpen(ws)) return ws;
    return null;
  }

  /** Live phone sockets (open, not closed by the relay or the daemon). */
  phones(): Phone<S>[] {
    const out: Phone<S>[] = [];
    for (const [ws, att] of this.host.sockets("phone")) if (!att.closed && this.host.isOpen(ws)) out.push({ ws, att });
    return out;
  }

  private stateOf(ws: S, role: "daemon" | "phone"): SocketState | null {
    for (const [one, att] of this.host.sockets(role)) if (one === ws) return att;
    return null;
  }

  /** Closes a phone the relay or the daemon decided to drop. Idempotent: at most one PEER_CLOSE. */
  closePhone(ws: S, att: SocketState, code: number, reason: string, notifyDaemon: boolean): void {
    if (att.closed) return;
    att.closed = true;
    this.host.save(ws, att, true);
    this.host.close(ws, code, reason);
    if (notifyDaemon) this.peerClose(att, reason);
    this.host.log({ event: "close", leg: att.role, code, reason });
  }

  private peerClose(att: SocketState, reason: string): void {
    const daemon = this.daemon();
    // Only to the daemon that opened it: a phone admitted under an older daemon is never news to a newer one.
    if (daemon === null || this.stateOf(daemon, "daemon")?.epoch !== att.epoch) return;
    this.host.send(daemon, encodeEnvelope(OP.PEER_CLOSE, att.connId, jsonBytes({ reason })));
  }

  /** Retires a daemon socket and every phone (they were talking to its Noise sessions; no PEER_CLOSE to anyone). */
  retireDaemon(ws: S | null, att: SocketState | null, code: number | null, reason: string): void {
    if (ws !== null && att !== null && !att.closed) {
      att.closed = true;
      this.host.save(ws, att, true);
      if (code !== null) this.host.close(ws, code, reason);
      this.host.log({ event: "close", leg: "daemon", code, reason });
    }
    for (const phone of this.phones()) this.closePhone(phone.ws, phone.att, CLOSE.daemonGone, "daemon_gone", false);
  }

  /** A daemon socket from an older epoch still around: closed on its own, without touching the current daemon's phones. */
  dropStaleDaemon(ws: S, att: SocketState): void {
    if (att.closed) return;
    att.closed = true;
    this.host.save(ws, att, true);
    this.host.close(ws, CLOSE.superseded, "superseded");
  }

  private closeDevice(deviceId: string, code: number, reason: string): void {
    this.markPending(code, reason, deviceId);
    for (const phone of this.phones()) if (phone.att.role === "device" && phone.att.peerId === deviceId) this.closePhone(phone.ws, phone.att, code, reason, true);
  }

  private claims(parsed: ParsedToken, use: TokenUse): Refusal | { jti: string; exp: number } {
    const checked = checkClaims(parsed, this.host.publicHost(), use, Math.floor(this.host.now() / 1000));
    return checked.ok ? { jti: checked.jti, exp: checked.exp } : refusal(401, checked.code);
  }

  private jti(parsed: ParsedToken, jti: string, exp: number): Refusal | null {
    const consumed = this.host.consumeJti(parsed, jti, exp);
    return consumed === "ok" ? null : consumed === "replayed" ? TOKEN_INVALID : refusal(429, "replay_cache_full", 30);
  }

  /** An admission call (`target` from admissionTarget): token → machine → signature → claims (htm/htu) → jti, then
   * the act. `body` reads the request's JSON object, bounded. */
  async admission(target: AdmissionTarget, parsed: ParsedToken | null, body: (maxBytes: number) => Promise<Record<string, unknown> | null>): Promise<Answer> {
    if (parsed === null) return { refusal: TOKEN_INVALID };
    const machine = this.host.machine();
    if (machine === null || machine.machineId !== target.machineId) return { refusal: MACHINE_UNKNOWN };
    if (parsed.machineId !== target.machineId) return { refusal: TOKEN_INVALID };
    const signed = await verifyEd25519(fromB64Url(machine.pub), parsed.input, parsed.sig);
    // After the await: the room may have been deleted meanwhile.
    const same = (): boolean => this.host.machine()?.pub === machine.pub;
    if (!same()) return { refusal: MACHINE_UNKNOWN };
    if (!signed) return { refusal: TOKEN_INVALID };
    const claims = this.claims(parsed, { method: target.method, path: target.path });
    if ("code" in claims) return { refusal: claims };
    const replay = this.jti(parsed, claims.jti, claims.exp);
    if (replay !== null) return { refusal: replay };
    this.host.touched?.("admitted"); // synchronous by contract: nothing awaits between the jti and the act

    if (!target.devices) {
      // DELETE /v1/machines/:id: the Mac turned phone access off or retires its keys.
      for (const [ws, att] of this.host.sockets("daemon")) if (!att.closed) { att.closed = true; this.host.save(ws, att, true); this.host.close(ws, CLOSE.normal, "machine_deleted"); }
      this.retireDaemon(null, null, null, "machine_deleted");
      this.markPending(CLOSE.normal, "machine_deleted");
      await this.host.deleteRoom();
      return { ok: { ok: true } };
    }
    if (target.method === "DELETE") {
      const deviceId = target.deviceId!;
      if (!ID.test(deviceId)) return { refusal: BAD_REQUEST };
      this.host.removeDevice(deviceId);
      this.closeDevice(deviceId, CLOSE.revoked, "device_revoked");
      await this.host.touched?.("tombstoned");
      return { ok: { ok: true } };
    }
    if (target.method === "POST") {
      const read = await body(LIMITS.postBodyBytes);
      const deviceId = read?.["deviceId"], pub = relayKeyOrNull(read?.["deviceRelayPub"]);
      if (typeof deviceId !== "string" || !ID.test(deviceId) || pub === null) return { refusal: BAD_REQUEST };
      if (!same()) return { refusal: MACHINE_UNKNOWN }; // deleted during the body read
      const outcome = this.host.putDevice(deviceId, toB64Url(pub));
      if (outcome === "full") return { refusal: BAD_REQUEST };
      // A device's key changed: its open sockets were admitted with the old key.
      if (outcome === "rekeyed") this.closeDevice(deviceId, CLOSE.superseded, "superseded");
      return { ok: { ok: true } };
    }
    // PUT: replace the whole admitted set in one step; devices that left it get a tombstone with their stored key.
    const list = (await body(LIMITS.putBodyBytes))?.["devices"];
    if (!Array.isArray(list) || list.length > LIMITS.devicesPerMachine) return { refusal: BAD_REQUEST };
    const next = new Map<string, string>();
    for (const item of list) {
      const entry = item !== null && typeof item === "object" && !Array.isArray(item) ? (item as Record<string, unknown>) : null;
      const deviceId = entry?.["deviceId"], pub = relayKeyOrNull(entry?.["deviceRelayPub"]);
      if (typeof deviceId !== "string" || !ID.test(deviceId) || pub === null || next.has(deviceId)) return { refusal: BAD_REQUEST };
      next.set(deviceId, toB64Url(pub));
    }
    if (!same()) return { refusal: MACHINE_UNKNOWN };
    const { gone, rekeyed } = this.host.replaceDevices(next);
    for (const deviceId of gone) this.markPending(CLOSE.revoked, "device_revoked", deviceId);
    for (const deviceId of rekeyed) this.markPending(CLOSE.superseded, "superseded", deviceId);
    for (const phone of this.phones()) {
      if (phone.att.role !== "device") continue;
      if (gone.has(phone.att.peerId)) this.closePhone(phone.ws, phone.att, CLOSE.revoked, "device_revoked", true);
      else if (rekeyed.has(phone.att.peerId)) this.closePhone(phone.ws, phone.att, CLOSE.superseded, "superseded", true);
    }
    if (gone.size > 0) await this.host.touched?.("tombstoned");
    return { ok: { ok: true, devices: next.size } };
  }

  /** Admissions decided but not yet accepted or cancelled. A phone's holds its slot under the room's cap; a revocation,
   * a rekey or the room's deletion meanwhile marks it (`refused`), so its accept refuses even if the socket sweep that
   * act ran never saw it. */
  private readonly pending = new Set<{ role: Role; peerId: string; refused?: { code: number; reason: string } }>();

  private markPending(code: number, reason: string, deviceId?: string): void {
    for (const one of this.pending) if (deviceId === undefined || (one.role === "device" && one.peerId === deviceId)) one.refused ??= { code, reason };
  }

  /** WS /v1/connect — relay/PROTOCOL.md "Connect order". After the signature's await nothing awaits until the decision:
   * a phone's slot is reserved with its cap check, in that turn. The host then calls exactly one of `accept` (with the
   * new socket) or `cancel` (the upgrade didn't happen; acceptWith does this for a socket that can't be made). `accept`
   * proves the decision again as the room is then, in one synchronous step: the room and its key unchanged, a device
   * still admitted with the key it signed with, not revoked, rekeyed or marked meanwhile; a daemon's epoch is the room's
   * next one at that moment, so racing daemons never share one. A decision that no longer holds closes the new socket
   * with the act that undid it, and nothing reaches the daemon. (The token itself is a connect-time credential: its
   * times were checked at the decision and its jti spent there; the machine key can't change under one machine id.) */
  async connect(parsed: ParsedToken | null): Promise<{ refusal: Refusal } | { role: Role; accept: (ws: S) => void; cancel: () => void }> {
    if (parsed === null) return { refusal: TOKEN_INVALID };
    const machine = this.host.machine();
    if (machine === null || machine.machineId !== parsed.machineId) return { refusal: MACHINE_UNKNOWN };
    let key: { pub: string; revoked: boolean };
    if (parsed.role === "device") {
      const found = this.host.deviceKey(parsed.deviceId!);
      if (found === null) return { refusal: this.daemon(machine.epoch) === null ? refusal(503, "daemon_unavailable") : refusal(404, "device_unknown") };
      key = found;
    } else {
      key = { pub: machine.pub, revoked: false };
    }
    const signed = await verifyEd25519(fromB64Url(key.pub), parsed.input, parsed.sig);
    // ---- From here to the decision nothing awaits. ----
    const after = this.host.machine();
    if (after === null || after.pub !== machine.pub) return { refusal: MACHINE_UNKNOWN };
    if (parsed.role === "device") {
      const again = this.host.deviceKey(parsed.deviceId!);
      if (again === null || again.pub !== key.pub || again.revoked !== key.revoked) return { refusal: TOKEN_INVALID };
    }
    if (!signed) return { refusal: TOKEN_INVALID };
    const claims = this.claims(parsed, "ws");
    if ("code" in claims) return { refusal: claims };
    // A revoked device is told so before its jti is consumed: it never writes to the replay cache.
    if (key.revoked) return { refusal: refusal(403, "device_revoked") };
    const replay = this.jti(parsed, claims.jti, claims.exp);
    if (replay !== null) return { refusal: replay };
    if (parsed.role !== "daemon" && this.daemon(after.epoch) === null) return { refusal: refusal(503, "daemon_unavailable") };
    const role = parsed.role, peerId = parsed.deviceId ?? parsed.pairSessionId ?? "daemon";
    const sameDevice = (one: { role: Role; peerId: string }): boolean => role === "device" && one.role === "device" && one.peerId === peerId;
    const phonesHeld = [...this.phones().map(phone => phone.att), ...[...this.pending].filter(one => one.role !== "daemon" && one.refused === undefined)];
    if (role !== "daemon" && phonesHeld.filter(one => !sameDevice(one)).length >= LIMITS.socketsPerMachine) return { refusal: refusal(429, "too_many_peers", 5) };
    const slot: { role: Role; peerId: string; refused?: { code: number; reason: string } } = { role, peerId };
    this.pending.add(slot);
    /** Why this decision no longer holds, now, or null. */
    const undone = (): { code: number; reason: string } | null => {
      if (slot.refused !== undefined) return slot.refused;
      const current = this.host.machine();
      if (current === null || current.pub !== after.pub) return { code: CLOSE.normal, reason: "machine_deleted" };
      if (role !== "device") return null;
      const now = this.host.deviceKey(peerId);
      return now === null || now.revoked ? { code: CLOSE.revoked, reason: "device_revoked" } : now.pub !== key.pub ? { code: CLOSE.superseded, reason: "superseded" } : null;
    };
    const turnAway = (ws: S, epoch: number, why: { code: number; reason: string }): void => {
      const now = this.host.now();
      this.host.save(ws, { role, connId: 0, epoch, peerId, openedAt: now, firstAt: 0, lastAt: now, closed: true }, true);
      this.host.close(ws, why.code, why.reason);
      this.host.log({ event: "close", leg: role, code: why.code, reason: why.reason });
    };
    return { role, cancel: () => { this.pending.delete(slot); }, accept: ws => {
      const why = undone();
      const live = this.pending.delete(slot);
      const now = this.host.now(), current = this.host.machine(), epoch = current?.epoch ?? -1;
      if (!live || why !== null || current === null) return turnAway(ws, epoch, why ?? { code: CLOSE.normal, reason: "cancelled" });
      if (role === "daemon") {
        // A newer daemon proved the machine key: the old one gets 4409 and its phones go with it.
        const old = this.daemon(epoch);
        this.retireDaemon(old, old === null ? null : this.stateOf(old, "daemon"), CLOSE.superseded, "superseded");
        this.host.daemonOpened(epoch + 1);
        this.host.save(ws, { role: "daemon", connId: 0, epoch: epoch + 1, peerId: "daemon", openedAt: now, firstAt: now, lastAt: now, closed: false }, true);
        this.host.log({ event: "open", leg: "daemon" });
        return;
      }
      // The daemon left (or was replaced) before the socket existed: this phone's Noise session has nobody to reach.
      const daemon = this.daemon(epoch);
      if (daemon === null) return turnAway(ws, epoch, { code: CLOSE.daemonGone, reason: "daemon_gone" });
      for (const phone of this.phones()) if (sameDevice(phone.att)) this.closePhone(phone.ws, phone.att, CLOSE.superseded, "superseded", true);
      const connId = this.host.takeConnId();
      this.host.save(ws, { role, connId, epoch, peerId, openedAt: now, firstAt: 0, lastAt: now, closed: false, buckets: phoneBuckets(now) }, true);
      this.host.send(daemon, encodeEnvelope(OP.PEER_OPEN, connId, jsonBytes({ role, id: peerId })));
      this.host.log({ event: "open", leg: role });
    } };
  }

  /** A frame from a socket of this room. */
  message(ws: S, att: SocketState, message: Uint8Array | string): void {
    if (att.closed) return; // dropped already: a late frame is ignored
    const now = this.host.now();
    att.lastAt = now;
    if (att.role === "daemon") { this.daemonFrame(ws, att, message, now); return; }
    if (att.firstAt === 0) { att.firstAt = now; this.host.save(ws, att, true); }
    if (typeof message === "string") { this.closePhone(ws, att, CLOSE.protocol, "binary_only", true); return; }
    if (message.byteLength > MAX_NOISE_MESSAGE_BYTES) { this.closePhone(ws, att, CLOSE.protocol, "oversize", true); return; }
    if (this.host.admitFrame?.() === false) { this.closePhone(ws, att, CLOSE.rateLimited, "rate_limited", true); return; }
    const [frames, bytes] = att.buckets ??= phoneBuckets(now);
    const size = message.byteLength;
    if (!bucketTake(frames, LIMITS.phoneUp.framesPerMin, LIMITS.phoneUp.framesBurst, 1, now)
      || !bucketTake(bytes, LIMITS.phoneUp.bytesPerMin, LIMITS.phoneUp.bytesBurst, size, now)
      || !bucketTake(this.machineUp, LIMITS.machineUp.bytesPerMin, LIMITS.machineUp.bytesBurst, size, now)) {
      this.closePhone(ws, att, CLOSE.rateLimited, "rate_limited", true);
      return;
    }
    const daemon = this.daemon();
    if (daemon === null || this.stateOf(daemon, "daemon")?.epoch !== att.epoch) { this.closePhone(ws, att, CLOSE.daemonGone, "daemon_gone", false); return; }
    this.host.forwarded?.();
    this.host.send(daemon, encodeEnvelope(OP.PEER_DATA, att.connId, message));
    this.host.save(ws, att);
  }

  private daemonFrame(ws: S, att: SocketState, message: Uint8Array | string, now: number): void {
    const machine = this.host.machine();
    if (machine === null || att.epoch !== machine.epoch) { this.dropStaleDaemon(ws, att); return; }
    if (typeof message === "string") { this.retireDaemon(ws, att, CLOSE.protocol, "binary_only"); return; }
    if (message.length < ENVELOPE_HEADER_BYTES || message.length > MAX_DAEMON_FRAME_BYTES) { this.retireDaemon(ws, att, CLOSE.protocol, "oversize"); return; }
    const op = message[0]!;
    const connId = new DataView(message.buffer, message.byteOffset, message.byteLength).getUint32(1, false);
    const payload = message.subarray(ENVELOPE_HEADER_BYTES);
    this.host.save(ws, att);
    if (op === OP.HEARTBEAT) {
      if (connId !== 0 || payload.length !== HEARTBEAT_PAYLOAD_BYTES) { this.retireDaemon(ws, att, CLOSE.protocol, "protocol"); return; }
      this.host.send(ws, encodeEnvelope(OP.HEARTBEAT_ACK, 0, payload));
      return;
    }
    if (op !== OP.PEER_DATA && op !== OP.PEER_CLOSE) { this.retireDaemon(ws, att, CLOSE.protocol, "protocol"); return; }
    const target = connId === 0 ? undefined : this.phones().find(phone => phone.att.connId === connId);
    if (target === undefined) return; // a late frame for a phone that is gone
    if (op === OP.PEER_CLOSE) { this.closePhone(target.ws, target.att, CLOSE.normal, "closed_by_daemon", false); return; }
    const down = (target.att.buckets ??= phoneBuckets(now))[2];
    // Over the phone's own downstream budget or the machine's, only that phone is closed (the frame isn't sent: it
    // would break its Noise stream anyway). Never the daemon.
    if (!bucketTake(down, LIMITS.phoneDown.bytesPerMin, LIMITS.phoneDown.bytesBurst, payload.length, now)
      || !bucketTake(this.machineDown, LIMITS.machineDown.bytesPerMin, LIMITS.machineDown.bytesBurst, payload.length, now)) {
      this.closePhone(target.ws, target.att, CLOSE.rateLimited, "rate_limited", true);
      return;
    }
    this.host.forwarded?.();
    target.att.lastAt = now; // idle counts traffic in either direction
    this.host.send(target.ws, payload);
    this.host.save(target.ws, target.att);
  }

  /** A socket's deadline passed (the host checked `socketDeadline`): it closes as timed out. */
  expire(ws: S, att: SocketState, reason: string): void {
    if (att.role === "daemon") this.retireDaemon(ws, att, CLOSE.timeout, reason);
    else this.closePhone(ws, att, CLOSE.timeout, reason, true);
  }

  /** The peer went away (or errored). Idempotent across close + error. */
  closed(ws: S, att: SocketState): void {
    if (att.closed) return;
    att.closed = true;
    this.host.save(ws, att, true);
    if (att.role !== "daemon") { this.peerClose(att, "peer_closed"); return; }
    if (att.epoch === this.host.machine()?.epoch) {
      this.host.log({ event: "close", leg: "daemon", reason: "daemon_left" });
      this.retireDaemon(null, null, null, "daemon_gone");
    }
  }
}

/** Makes the socket an accepted decision goes to (`open`) and accepts it there, with the decision cancelled exactly
 * once if the socket can't be made: a failed construction never keeps the room's reservation. */
export function acceptWith<S, T>(decided: { accept: (ws: S) => void; cancel: () => void }, open: () => T, socketOf: (made: T) => S): T {
  let made: T;
  try {
    made = open();
  } catch (error) {
    decided.cancel();
    throw error;
  }
  decided.accept(socketOf(made));
  return made;
}
