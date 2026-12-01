/**
 * The open-source reference relay for the Toolroll companion (normative contract: relay/PROTOCOL.md).
 * Plain Node.js HTTP + `ws`, for self-hosting (relay/reference/Dockerfile) and for tests. The protocol itself is
 * relay-core.ts, shared with the hosted relay (relay/cloudflare); this file is its Node shell: memory for storage, one
 * timer per socket for its deadline, and the reference relay's own knobs (room cap, sockets per address, a whole-relay
 * frame budget, in-process rate limits). relay/conformance/suite.ts runs against both.
 *
 * The relay holds no Noise keys, cannot read payloads and cannot authorize any Toolroll act. All state is in memory: a
 * restart forgets every machine, and the Mac registers again when it sees 404 machine_unknown.
 */

import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import {
  admissionTarget, BAD_REQUEST, bearerToken, bucketTake, CLOSE, fullBucket, LIMITS, MACHINE_UNKNOWN, MAX_DAEMON_FRAME_BYTES, maxUses, mintChallenge,
  principalOf, rateKeyOf, RelayReplayCache, RelayRoom, routeOf, SHED, socketDeadline, TOKEN_INVALID, verifyRegistration,
  type BucketState, type MachineRow, type Refusal, type SocketState, type Timing,
} from "./relay-core.js";

/** relay/PROTOCOL.md, "Limits" (relay-core.ts). */
export const RELAY_LIMITS = LIMITS;
/** Close codes (relay/PROTOCOL.md "Close codes"). */
export const RelayClose = CLOSE;
export const clientRateKey = rateKeyOf;

export interface ReferenceRelayOptions {
  host?: string;
  port?: number;
  /** The relay's public host: token `aud` and the registration signature's host. Lowercased. Default `host:port` of
   * the listening socket (right for tests and a relay reached directly; behind a proxy set RELAY_PUBLIC_HOST). */
  publicHost?: string;
  /** Take the client address from the last `X-Forwarded-For` entry (set only behind a proxy you run). */
  trustProxy?: boolean;
  /** HMAC key for stateless registration challenges (random per process when unset), plus the previous one while
   * rotating. */
  challengeSecret?: string;
  previousChallengeSecret?: string;
  /** Build id shown by /v1/health. */
  build?: string;
  /** Timing overrides (tests). */
  phoneFirstFrameMs?: number;
  phoneIdleMs?: number;
  daemonSilenceMs?: number;
  /** Per client address per minute (register + challenge) and per machine + client address per minute (connect +
   * admission calls). */
  registerPerMin?: number;
  connectPerMin?: number;
  /** Per client address per minute across every machine (connect + admission calls), checked first: varying the
   * machine id can't get around the per-machine limit. */
  clientPerMin?: number;
  /** Machines held at once (reference only). At the cap the least recently active room with no sockets is dropped. */
  maxRooms?: number;
  /** Open WebSockets per client address (reference only). */
  maxSocketsPerIp?: number;
  /** Frames forwarded per minute across the whole relay before it sheds load with 503 (reference only; 0 = off). */
  globalFramesPerMin?: number;
  /** Clock for deterministic tests (token times, tombstones, room GC). */
  nowMs?: () => number;
  /** One structured line per refusal and close; never tokens, keys or full ids. */
  log?: (entry: Record<string, unknown>) => void;
}

export interface RunningReferenceRelay {
  url: string;
  wsUrl: string;
  port: number;
  publicHost: string;
  close: () => Promise<void>;
  /** Runs the hourly sweep now (room GC, expired tombstones and jti rows). */
  sweep: () => void;
  stats: () => { machines: number; forwardedThisWindow: number };
  /** Replay-cache rows a machine holds (tests), or null for an unknown machine. */
  replayRows: (machineId: string) => number | null;
}

interface MemoryRoom {
  row: MachineRow;
  devices: Map<string, string>;
  tombstones: Map<string, { pub: string; expiresAtMs: number }>;
  replay: RelayReplayCache;
  sockets: Map<WebSocket, SocketState>;
  timers: Map<WebSocket, ReturnType<typeof setTimeout>>;
  lastDaemonAtMs: number;
  lastActiveMs: number;
  protocol: RelayRoom<WebSocket>;
}

const STATUS_TEXT: Record<number, string> = { 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 429: "Too Many Requests", 503: "Service Unavailable" };

const refusalHeaders = (refusal: Refusal): Record<string, string> =>
  ({ "toolroll-relay-error": refusal.code, ...(refusal.retryAfterSec !== undefined ? { "retry-after": String(refusal.retryAfterSec) } : {}) });

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "content-length": Buffer.byteLength(payload), ...headers });
  res.end(payload);
}

function rejectUpgrade(socket: Duplex, refusal: Refusal): void {
  const text = JSON.stringify({ error: refusal.code });
  const headers = { ...refusalHeaders(refusal), date: new Date().toUTCString() };
  socket.end(`HTTP/1.1 ${refusal.status} ${STATUS_TEXT[refusal.status] ?? "Error"}\r\n`
    + Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join("")
    + `content-type: application/json\r\ncontent-length: ${Buffer.byteLength(text)}\r\nconnection: close\r\n\r\n${text}`);
  socket.destroy();
}

const rawBytes = (data: RawData): Buffer => Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);

/** Reads a JSON object body of at most `maxBytes` (null when longer, malformed or not an object). */
function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown> | null> {
  return new Promise(resolve => {
    const declared = Number(req.headers["content-length"] ?? "0");
    if (Number.isFinite(declared) && declared > maxBytes) { resolve(null); req.resume(); return; }
    const chunks: Buffer[] = [];
    let total = 0, done = false;
    const finish = (value: Record<string, unknown> | null) => { if (!done) { done = true; resolve(value); } };
    req.on("data", (chunk: Buffer) => {
      if (done) return;
      total += chunk.length;
      if (total > maxBytes) { finish(null); req.resume(); return; }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
        finish(parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null);
      } catch { finish(null); }
    });
    req.on("error", () => finish(null));
  });
}

/** Rate buckets by key with a bounded number of keys (full buckets are dropped first). */
class KeyedBuckets {
  private readonly buckets = new Map<string, BucketState>();
  constructor(private readonly perMin: number, private readonly maxKeys = 50_000) {}
  private full(bucket: BucketState, nowMs: number): boolean {
    return bucket.tokens + (Math.max(0, nowMs - bucket.at) * this.perMin) / 60_000 >= this.perMin;
  }
  take(key: string, nowMs: number): Refusal | null {
    let bucket = this.buckets.get(key);
    if (bucket === undefined) {
      if (this.buckets.size >= this.maxKeys) for (const [one, held] of this.buckets) if (this.full(held, nowMs)) this.buckets.delete(one);
      while (this.buckets.size >= this.maxKeys) this.buckets.delete(this.buckets.keys().next().value!);
      bucket = fullBucket(this.perMin, nowMs);
      this.buckets.set(key, bucket);
    }
    if (bucketTake(bucket, this.perMin, this.perMin, 1, nowMs)) return null;
    return { status: 429, code: "rate_limited", retryAfterSec: Math.max(1, Math.ceil((1 - bucket.tokens) / (this.perMin / 60_000) / 1000)) };
  }
}

/** A short, non-reversible tag for a machine id in logs. */
const idTag = (id: string): string => createHash("sha256").update(id).digest("hex").slice(0, 8);

export async function startReferenceRelay(opts: ReferenceRelayOptions = {}): Promise<RunningReferenceRelay> {
  const nowMs = opts.nowMs ?? (() => Date.now());
  const L = LIMITS;
  const timing: Timing = { phoneFirstFrameMs: opts.phoneFirstFrameMs ?? L.phoneFirstFrameMs, phoneIdleMs: opts.phoneIdleMs ?? L.phoneIdleMs, daemonSilenceMs: opts.daemonSilenceMs ?? L.daemonSilenceMs };
  const maxRooms = opts.maxRooms ?? 1_000;
  const maxSocketsPerIp = opts.maxSocketsPerIp ?? 64;
  const globalFramesPerMin = opts.globalFramesPerMin ?? 0;
  const log = opts.log ?? (() => {});
  const challengeSecrets = [opts.challengeSecret ?? randomBytes(32).toString("base64url"), opts.previousChallengeSecret].filter((one): one is string => typeof one === "string" && one.length > 0);
  const registerLimit = new KeyedBuckets(opts.registerPerMin ?? L.registerPerMin);
  const connectLimit = new KeyedBuckets(opts.connectPerMin ?? L.connectPerMin);
  const clientLimit = new KeyedBuckets(opts.clientPerMin ?? L.clientPerMin);
  const socketsByIp = new Map<string, number>();
  const rooms = new Map<string, MemoryRoom>();
  let publicHost = (opts.publicHost ?? "").toLowerCase();
  // The breaker is a windowed budget: it opens for the rest of the minute in which the relay forwarded too much, then
  // closes again on its own.
  let windowStartMs = nowMs();
  let forwardedThisWindow = 0;
  const breakerOpen = (): boolean => {
    if (globalFramesPerMin <= 0) return false;
    if (nowMs() - windowStartMs >= 60_000) { windowStartMs = nowMs(); forwardedThisWindow = 0; }
    return forwardedThisWindow >= globalFramesPerMin;
  };

  const clientKey = (req: IncomingMessage): string => {
    if (opts.trustProxy) {
      const forwarded = req.headers["x-forwarded-for"];
      const list = (Array.isArray(forwarded) ? forwarded.join(",") : forwarded ?? "").split(",").map(one => one.trim()).filter(Boolean);
      if (list.length > 0) return rateKeyOf(list[list.length - 1]);
    }
    return rateKeyOf(req.socket.remoteAddress);
  };
  const refused = (route: string, refusal: Refusal, extra: Record<string, unknown> = {}): Refusal => {
    log({ event: "refusal", route, status: refusal.status, code: refusal.code, ...extra });
    return refusal;
  };

  /** One socket's deadline timer: when it fires early (activity moved the deadline), it waits again. */
  const arm = (room: MemoryRoom, ws: WebSocket): void => {
    const att = room.sockets.get(ws);
    if (att === undefined || att.closed) return;
    const timer = setTimeout(() => {
      room.timers.delete(ws);
      if (att.closed) return;
      const due = socketDeadline(att, timing);
      if (due.at <= nowMs()) room.protocol.expire(ws, att, due.reason); else arm(room, ws);
    }, Math.max(1, socketDeadline(att, timing).at - nowMs()));
    timer.unref?.();
    room.timers.set(ws, timer);
  };
  const disarm = (room: MemoryRoom, ws: WebSocket): void => {
    clearTimeout(room.timers.get(ws));
    room.timers.delete(ws);
  };

  const newRoom = (machineId: string, pub: string, now: number): MemoryRoom => {
    const tag = idTag(machineId);
    const room = { row: { machineId, pub, epoch: 0, nextConnId: 0 }, devices: new Map(), tombstones: new Map(), replay: new RelayReplayCache(), sockets: new Map(),
      timers: new Map(), lastDaemonAtMs: now, lastActiveMs: now } as Omit<MemoryRoom, "protocol"> as MemoryRoom;
    /** A tombstone keeps the stored key for 30 days so a removed phone hears device_revoked (at most 256 per room). */
    const tombstone = (deviceId: string, key: string): void => {
      room.tombstones.delete(deviceId);
      if (room.tombstones.size >= L.tombstonesPerMachine) {
        let oldest: string | null = null, oldestAt = Infinity;
        for (const [id, stone] of room.tombstones) if (stone.expiresAtMs < oldestAt) { oldest = id; oldestAt = stone.expiresAtMs; }
        if (oldest !== null) room.tombstones.delete(oldest);
      }
      room.tombstones.set(deviceId, { pub: key, expiresAtMs: nowMs() + L.tombstoneMs });
    };
    room.protocol = new RelayRoom<WebSocket>({
      now: nowMs,
      publicHost: () => publicHost,
      log: entry => log({ ...entry, machine: tag }),
      machine: () => rooms.get(machineId) === room ? room.row : null,
      deviceKey: deviceId => {
        const live = room.devices.get(deviceId);
        if (live !== undefined) return { pub: live, revoked: false };
        const stone = room.tombstones.get(deviceId);
        return stone === undefined || stone.expiresAtMs <= nowMs() ? null : { pub: stone.pub, revoked: true };
      },
      removeDevice: deviceId => {
        const key = room.devices.get(deviceId);
        if (key === undefined) return;
        room.devices.delete(deviceId);
        tombstone(deviceId, key);
      },
      putDevice: (deviceId, key) => {
        const current = room.devices.get(deviceId);
        if (current === undefined && room.devices.size >= L.devicesPerMachine) return "full";
        room.devices.set(deviceId, key);
        room.tombstones.delete(deviceId);
        return current !== undefined && current !== key ? "rekeyed" : "ok";
      },
      replaceDevices: next => {
        const gone = new Set<string>(), rekeyed = new Set<string>();
        for (const [deviceId, key] of room.devices) {
          if (!next.has(deviceId)) { tombstone(deviceId, key); gone.add(deviceId); } else if (next.get(deviceId) !== key) rekeyed.add(deviceId);
        }
        room.devices = new Map(next);
        for (const deviceId of next.keys()) room.tombstones.delete(deviceId);
        return { gone, rekeyed };
      },
      consumeJti: (parsed, jti, exp) => room.replay.consume(principalOf(parsed), jti, exp, maxUses(parsed.role), Math.floor(nowMs() / 1000)),
      daemonOpened: epoch => { room.row.epoch = epoch; room.lastDaemonAtMs = room.lastActiveMs = nowMs(); },
      takeConnId: () => (room.row.nextConnId = room.row.nextConnId >= 0xffff_fff0 ? 1 : room.row.nextConnId + 1),
      deleteRoom: () => { if (rooms.get(machineId) === room) rooms.delete(machineId); log({ event: "machine_deleted", machine: tag }); },
      touched: kind => { if (kind === "admitted") room.lastActiveMs = nowMs(); },
      sockets: function* (role) { for (const entry of room.sockets) if ((entry[1].role === "daemon") === (role === "daemon")) yield entry; },
      isOpen: ws => ws.readyState === WebSocket.OPEN,
      send: (ws, data) => { if (ws.readyState === WebSocket.OPEN) ws.send(data, { binary: true }); },
      close: (ws, code, reason) => {
        disarm(room, ws);
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close(code, reason);
      },
      save: (ws, att) => { room.sockets.set(ws, att); },
      admitFrame: () => !breakerOpen(),
      forwarded: () => { forwardedThisWindow += 1; },
    }, timing);
    return room;
  };

  const sweep = (): void => {
    const now = nowMs();
    for (const room of [...rooms.values()]) {
      if (room.sockets.size === 0 && now - room.lastDaemonAtMs >= L.roomIdleDeleteMs) {
        rooms.delete(room.row.machineId);
        log({ event: "room_gc", machine: idTag(room.row.machineId) });
        continue;
      }
      for (const [id, stone] of room.tombstones) if (stone.expiresAtMs <= now) room.tombstones.delete(id);
      room.replay.prune(Math.floor(now / 1000));
    }
  };
  const sweepTimer = setInterval(sweep, 60 * 60 * 1000);
  sweepTimer.unref?.();

  /** At the cap, the oldest idle room that holds nothing makes way (its Mac registers again on 404). A room holding
   * admitted devices or tombstones is never evicted for a newcomer — only by the 90-day GC — so a registration flood
   * can't erase a real machine's phones or their revocations. */
  const makeRoom = (): boolean => {
    if (rooms.size < maxRooms) return true;
    const now = nowMs();
    let victim: MemoryRoom | null = null;
    for (const room of rooms.values()) {
      const empty = room.devices.size === 0 && room.tombstones.size === 0;
      if (room.sockets.size === 0 && (empty || now - room.lastDaemonAtMs >= L.roomIdleDeleteMs) && (victim === null || room.lastActiveMs < victim.lastActiveMs)) victim = room;
    }
    if (victim !== null) rooms.delete(victim.row.machineId);
    return victim !== null;
  };

  // ---- HTTP ----
  const handleHttp = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const path = new URL(req.url ?? "/", "http://relay.invalid").pathname; // never the Host header: a bad one must not throw
    const refuse = (refusal: Refusal, extra: Record<string, unknown> = {}): void => {
      refused(routeOf(path), refusal, extra);
      sendJson(res, refusal.status, { error: refusal.code }, refusalHeaders(refusal));
    };
    if (req.method === "GET" && path === "/v1/health") {
      const shedding = breakerOpen();
      sendJson(res, shedding ? 503 : 200, { ok: !shedding, version: 1, runtime: "reference", build: opts.build ?? "dev", configured: { publicHost: publicHost.length > 0 } });
      return;
    }
    if (breakerOpen()) return refuse(SHED);
    const ip = clientKey(req);

    if (req.method === "POST" && (path === "/v1/challenge" || path === "/v1/machines/register")) {
      const limited = registerLimit.take(ip, nowMs());
      if (limited !== null) return refuse(limited);
      if (path === "/v1/challenge") return sendJson(res, 200, { challenge: await mintChallenge(challengeSecrets[0]!, nowMs()), expiresInSec: L.challengeTtlMs / 1000 });
      const checked = await verifyRegistration(await readJsonBody(req, L.registerBodyBytes), publicHost, challengeSecrets, nowMs());
      if ("code" in checked) return refuse(checked);
      const existing = rooms.get(checked.machineId);
      if (existing !== undefined) existing.lastActiveMs = nowMs();
      else if (makeRoom()) rooms.set(checked.machineId, newRoom(checked.machineId, checked.pub, nowMs()));
      else return refuse(SHED);
      return sendJson(res, 200, { machineId: checked.machineId });
    }

    const target = admissionTarget(req.method, path);
    if (target === null) return refuse(BAD_REQUEST);
    const limited = clientLimit.take(ip, nowMs()) ?? connectLimit.take(`${target.machineId}|${ip}`, nowMs());
    if (limited !== null) return refuse(limited);
    const parsed = bearerToken(req.headers["authorization"]);
    const room = rooms.get(target.machineId);
    const answer = parsed === null ? { refusal: TOKEN_INVALID } : room === undefined ? { refusal: MACHINE_UNKNOWN }
      : await room.protocol.admission(target, parsed, max => readJsonBody(req, max));
    if ("refusal" in answer) refuse(answer.refusal, { machine: idTag(target.machineId) });
    else sendJson(res, 200, answer.ok);
  };

  const httpServer: Server = createServer((req, res) => {
    handleHttp(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 400, { error: "bad_request" }, refusalHeaders(BAD_REQUEST));
      else res.destroy();
    });
  });
  httpServer.headersTimeout = 10_000;
  httpServer.requestTimeout = 15_000;
  httpServer.keepAliveTimeout = 5_000;

  // Frames up to twice the cap reach the relay and get its 4400; anything bigger is refused by `ws` itself (1009).
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_DAEMON_FRAME_BYTES * 2 });

  /** WS /v1/connect — relay/PROTOCOL.md "Connect order" (relay-core.ts RelayRoom.connect), after this relay's own
   * limits: the whole-relay budget, sockets per address, then per address and per machine + address. */
  httpServer.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    /** This upgrade's slot in its address's socket count, held from the cap check until the socket is attached (then
     * attach owns it) or the upgrade ends any other way (refused, failed, or the socket closed meanwhile). */
    let slot: { ip: string } | null = null;
    /** The room's reservation for a decided phone, given back the same way when no socket comes of it. */
    let cancel: (() => void) | null = null;
    const release = (): void => {
      if (slot !== null) { dropSocket(slot.ip); slot = null; }
      if (cancel !== null) { cancel(); cancel = null; }
    };
    socket.once("close", release);
    const reject = (refusal: Refusal, extra: Record<string, unknown> = {}): void => { release(); rejectUpgrade(socket, refused("/v1/connect", refusal, extra)); };
    void (async () => {
      if (new URL(req.url ?? "/", "http://relay.invalid").pathname !== "/v1/connect") return reject(BAD_REQUEST);
      if (breakerOpen()) return reject(SHED);
      const ip = clientKey(req);
      if ((socketsByIp.get(ip) ?? 0) >= maxSocketsPerIp) return reject({ status: 429, code: "rate_limited", retryAfterSec: 30 });
      // Taken in the same turn as the check: upgrades from one address in flight together can't all pass it during the
      // awaits below.
      socketsByIp.set(ip, (socketsByIp.get(ip) ?? 0) + 1);
      slot = { ip };
      const clientLimited = clientLimit.take(ip, nowMs());
      if (clientLimited !== null) return reject(clientLimited);
      const parsed = bearerToken(req.headers["authorization"]);
      if (parsed === null) return reject(TOKEN_INVALID);
      const tag = { role: parsed.role, machine: idTag(parsed.machineId) };
      const limited = connectLimit.take(`${parsed.machineId}|${ip}`, nowMs());
      if (limited !== null) return reject(limited, tag);
      const room = rooms.get(parsed.machineId);
      if (room === undefined) return reject(MACHINE_UNKNOWN, tag);
      const decided = await room.protocol.connect(parsed);
      if ("refusal" in decided) return reject(decided.refusal, tag);
      cancel = decided.cancel;
      if (slot === null || socket.destroyed) return release(); // the client went away during the await
      // `ws` completes an upgrade without verifyClient synchronously, so the room's slot is taken in this same turn; a
      // handshake `ws` refuses destroys the socket, which releases the address's slot.
      wss.handleUpgrade(req, socket, head, ws => { slot = null; cancel = null; attach(room, ws, ip, decided.accept); });
    })().catch(() => { release(); rejectUpgrade(socket, BAD_REQUEST); });
  });

  const dropSocket = (ip: string): void => {
    const left = (socketsByIp.get(ip) ?? 1) - 1;
    if (left <= 0) socketsByIp.delete(ip); else socketsByIp.set(ip, left);
  };

  /** A socket admitted for `ip`: its address's slot (reserved at the cap check) is now this socket's, until it closes. */
  const attach = (room: MemoryRoom, ws: WebSocket, ip: string, accept: (ws: WebSocket) => void): void => {
    accept(ws);
    arm(room, ws);
    ws.on("message", (raw, isBinary) => {
      const att = room.sockets.get(ws);
      if (att !== undefined) room.protocol.message(ws, att, isBinary ? rawBytes(raw) : rawBytes(raw).toString("utf8"));
    });
    ws.on("close", () => {
      dropSocket(ip);
      disarm(room, ws);
      const att = room.sockets.get(ws);
      if (att !== undefined) room.protocol.closed(ws, att);
      room.sockets.delete(ws);
    });
    ws.on("error", () => {});
  };

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(opts.port ?? 0, opts.host ?? "127.0.0.1", () => { httpServer.off("error", reject); resolve(); });
  });
  const addr = httpServer.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;
  const bindHost = opts.host ?? "127.0.0.1";
  if (publicHost.length === 0) publicHost = `${bindHost}:${port}`.toLowerCase();

  return {
    url: `http://${bindHost}:${port}`,
    wsUrl: `ws://${bindHost}:${port}/v1/connect`,
    port,
    publicHost,
    sweep,
    stats: () => ({ machines: rooms.size, forwardedThisWindow }),
    replayRows: machineId => rooms.get(machineId)?.replay.size ?? null,
    close: async () => {
      clearInterval(sweepTimer);
      for (const room of rooms.values()) {
        for (const [ws, att] of room.sockets) { att.closed = true; disarm(room, ws); ws.close(1001, "relay_shutdown"); }
      }
      for (const client of wss.clients) client.terminate();
      await new Promise<void>(resolve => wss.close(() => resolve()));
      httpServer.closeAllConnections();
      await new Promise<void>(resolve => httpServer.close(() => resolve()));
    },
  };
}
