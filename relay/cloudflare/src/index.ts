/**
 * The hosted Toolroll companion relay: a Cloudflare Worker routing to one Durable Object per machine, with the
 * WebSocket Hibernation API. The protocol is src/companion/relay-core.ts, shared with the Node reference relay
 * (src/companion/relay-server.ts); relay/conformance/suite.ts runs against both. This file is its Workers shell.
 *
 * It holds no Noise keys and never sees plaintext. State that must survive the object being evicted between events
 * lives in SQLite (the machine, admitted devices, tombstones, used token ids) or in each socket's attachment (its
 * deadlines and rate buckets); memory is only a cache of the attachments.
 */

import { DurableObject } from "cloudflare:workers";
import {
  acceptWith, admissionTarget, BAD_REQUEST, bearerToken, jsonResponse, LIMITS, mintChallenge, principalOf, maxUses, rateKeyOf, readJsonObject, refusalResponse, RelayRoom,
  routeOf, SHED, socketDeadline, timingFrom, verifyRegistration, type MachineRow, type Refusal, type RoomHost, type SocketState, type Timing,
} from "./contract.js";

export interface Env {
  MACHINE_ROOM: DurableObjectNamespace;
  /** Per client address: challenges and registrations. */
  RL_REGISTER?: RateLimit;
  /** Per machine + client address: WebSocket connects and admission calls. */
  RL_CONNECT?: RateLimit;
  /** Per client address across every machine: checked first on connects and admission calls, before any Durable
   * Object is touched (varying the machine id can't escape RL_CONNECT). */
  RL_CLIENT?: RateLimit;
  /** The relay's public host: token `aud` and the registration signature's host. Required. */
  RELAY_PUBLIC_HOST?: string;
  /** HMAC keys for registration challenges (`wrangler secret put CHALLENGE_SECRET`); the previous one is accepted
   * while rotating. */
  CHALLENGE_SECRET?: string;
  CHALLENGE_SECRET_PREVIOUS?: string;
  /** The deployed commit, shown by /v1/health (`npm run relay:deploy` sets it). */
  BUILD_ID?: string;
  /** Tests only: shorter deadlines (an override can never lengthen one). */
  RELAY_PHONE_FIRST_FRAME_MS?: string;
  RELAY_PHONE_IDLE_MS?: string;
  RELAY_DAEMON_SILENCE_MS?: string;
}

/** One structured log line (Workers Logs). Never tokens, keys, challenges or full ids. */
const log = (entry: Record<string, unknown>): void => console.log(JSON.stringify(entry));

/** A short prefix of a machine id: enough to correlate lines, not the id. */
const machineTag = (machineId: string): string => machineId.slice(0, 6);

function refuse(route: string, refusal: Refusal, extra: Record<string, unknown> = {}): Response {
  log({ event: "refusal", route, status: refusal.status, code: refusal.code, ...extra });
  return refusalResponse(refusal);
}

const publicHostOf = (env: Env): string => (env.RELAY_PUBLIC_HOST ?? "").trim().toLowerCase();
const challengeSecrets = (env: Env): string[] =>
  [env.CHALLENGE_SECRET, env.CHALLENGE_SECRET_PREVIOUS].filter((one): one is string => typeof one === "string" && one.length >= 32);
const limited = async (binding: RateLimit | undefined, key: string): Promise<boolean> => binding !== undefined && !(await binding.limit({ key })).success;
// Only the verified Mac registration suggests initial placement. Never store edge coordinates.
function placement(request: Request): DurableObjectLocationHint | undefined {
  const colo = request.cf?.colo;
  if (typeof colo === "string") {
    if (/^(SEA|SFO|SJC|LAX|PDX|YVR|DEN|PHX|LAS)$/.test(colo)) return "wnam";
    if (/^(WAW|OTP|SOF|PRG|BUD|KBP)$/.test(colo)) return "eeur";
    if (/^(DXB|DOH|BAH|TLV|RUH)$/.test(colo)) return "me";
  }
  const regions: Record<string, DurableObjectLocationHint> = {
    NA: "enam", SA: "sam", EU: "weur", AS: "apac", AF: "afr", OC: "oc",
  };
  return regions[String(request.cf?.continent)];
}
const roomOf = (env: Env, machineId: string, locationHint?: DurableObjectLocationHint): DurableObjectStub =>
  env.MACHINE_ROOM.get(env.MACHINE_ROOM.idFromName(machineId), locationHint ? { locationHint } : {});

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    const route = routeOf(path);
    const configured = { challengeSecret: challengeSecrets(env).length > 0, publicHost: publicHostOf(env).length > 0, rateLimits: env.RL_REGISTER !== undefined && env.RL_CONNECT !== undefined && env.RL_CLIENT !== undefined };

    if (request.method === "GET" && path === "/v1/health") {
      const ok = configured.challengeSecret && configured.publicHost;
      return jsonResponse(ok ? 200 : 503, { ok, version: 1, runtime: "cloudflare-do", build: env.BUILD_ID ?? "dev", configured });
    }
    // Misconfigured (no public host): nothing can verify, so everything waits (health above says why).
    if (!configured.publicHost) return refuse(route, SHED);
    const client = rateKeyOfHeader(request);

    if (request.method === "POST" && (path === "/v1/challenge" || path === "/v1/machines/register")) {
      if (await limited(env.RL_REGISTER, client)) return refuse(route, SHED);
      const secrets = challengeSecrets(env);
      if (secrets.length === 0) return refuse(route, SHED);
      if (path === "/v1/challenge") return jsonResponse(200, { challenge: await mintChallenge(secrets[0]!, Date.now()), expiresInSec: LIMITS.challengeTtlMs / 1000 });
      const checked = await verifyRegistration(await readJsonObject(request, LIMITS.registerBodyBytes), publicHostOf(env), secrets, Date.now());
      if ("code" in checked) return refuse(route, checked);
      return roomOf(env, checked.machineId, placement(request)).fetch("https://room/internal/register", { method: "POST", body: JSON.stringify({ machineId: checked.machineId, relayMachinePub: checked.pub }) });
    }

    if (path === "/v1/connect") {
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return refuse(route, BAD_REQUEST);
      if (await limited(env.RL_CLIENT, client)) return refuse(route, SHED);
      const parsed = bearerToken(request.headers.get("authorization"));
      if (parsed === null) return refuse(route, { status: 401, code: "token_invalid" });
      if (await limited(env.RL_CONNECT, `${parsed.machineId}|${client}`)) return refuse(route, SHED, { role: parsed.role, machine: machineTag(parsed.machineId) });
      return roomOf(env, parsed.machineId).fetch(request);
    }

    const target = admissionTarget(request.method, path);
    if (target === null) return refuse(route, BAD_REQUEST);
    if (await limited(env.RL_CLIENT, client)) return refuse(route, SHED);
    if (await limited(env.RL_CONNECT, `${target.machineId}|${client}`)) return refuse(route, SHED, { machine: machineTag(target.machineId) });
    return roomOf(env, target.machineId).fetch(request);
  },
};

const rateKeyOfHeader = (request: Request): string => rateKeyOf(request.headers.get("cf-connecting-ip"));

// ---- The machine room ----

interface MachineSqlRow extends Record<string, SqlStorageValue> { machine_id: string; pub: string; last_daemon_at: number; next_conn_id: number; epoch: number }
interface KeyRow extends Record<string, SqlStorageValue> { pub: string }

/** How stale an attachment's lastAt / buckets may get before they are written back (no storage is involved). */
const FLUSH_MS = 1_000;
/** last_daemon_at is a storage write: refresh it at most daily (it only drives the 90-day room GC). */
const DAEMON_SEEN_WRITE_MS = 24 * 60 * 60 * 1000;
const OPEN = 1;

function attachmentOf(ws: WebSocket): SocketState | null {
  try { return ws.deserializeAttachment() as SocketState | null; } catch { return null; }
}
function saveAttachment(ws: WebSocket, att: SocketState): void {
  try { ws.serializeAttachment(att); } catch { /* the socket is gone */ }
}

export class MachineRoomDO extends DurableObject<Env> {
  protected readonly state: DurableObjectState;
  private readonly timing: Timing;
  private readonly room: RelayRoom<WebSocket>;
  /** Fresh copies of attachments (by `${role}:${connId|epoch}`), written back every FLUSH_MS. */
  private readonly mem = new Map<string, { att: SocketState; flushedAt: number }>();

  constructor(state: DurableObjectState, env: Env) {
    super(state, env);
    this.state = state;
    this.timing = timingFrom(env as unknown as Record<string, unknown>);
    this.room = new RelayRoom(this.host(), this.timing);
    // No DDL here: a request for a machine nobody registered must leave no storage behind. register() creates the
    // schema; every other path reads the machine row first and stops at machine_unknown when there is none.
  }

  private get sql(): SqlStorage {
    return this.state.storage.sql;
  }

  private ensureSchema(): void {
    this.sql.exec("CREATE TABLE IF NOT EXISTS machine (k INTEGER PRIMARY KEY CHECK (k = 1), machine_id TEXT NOT NULL, pub TEXT NOT NULL, last_daemon_at INTEGER NOT NULL, next_conn_id INTEGER NOT NULL DEFAULT 0, epoch INTEGER NOT NULL DEFAULT 0)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS device (device_id TEXT PRIMARY KEY, pub TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS tombstone (device_id TEXT PRIMARY KEY, pub TEXT NOT NULL, expires_at INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS jti (principal TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, exp INTEGER NOT NULL, uses INTEGER NOT NULL, PRIMARY KEY (principal, id))");
    this.sql.exec("CREATE INDEX IF NOT EXISTS jti_exp ON jti (exp)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS jti_kind ON jti (kind)");
  }

  /** The machine row, or null for a room nobody registered (or one deleted) — read-only: an absent table is null. */
  private machine(): MachineSqlRow | null {
    if (this.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'machine'").toArray().length === 0) return null;
    return this.sql.exec<MachineSqlRow>("SELECT machine_id, pub, last_daemon_at, next_conn_id, epoch FROM machine WHERE k = 1").toArray()[0] ?? null;
  }

  private key(att: SocketState): string {
    return att.role === "daemon" ? `daemon:${att.epoch}` : `phone:${att.connId}`;
  }

  /** The freshest view of a socket's attachment (memory if this instance has seen it, else what the socket carries). */
  private view(ws: WebSocket): SocketState | null {
    const stored = attachmentOf(ws);
    if (stored === null) return null;
    const cached = this.mem.get(this.key(stored));
    if (cached === undefined) {
      // Never flushed by this instance: the frame that woke it is written back, or the room forgets it on going to sleep.
      this.mem.set(this.key(stored), { att: stored, flushedAt: 0 });
      return stored;
    }
    if (stored.closed) cached.att.closed = true;
    return cached.att;
  }

  private flush(ws: WebSocket, att: SocketState, force = false): void {
    const entry = this.mem.get(this.key(att));
    if (!force && entry !== undefined && Date.now() - entry.flushedAt < FLUSH_MS) return;
    saveAttachment(ws, att);
    this.mem.set(this.key(att), { att, flushedAt: Date.now() });
  }

  /** A tombstone keeps the stored key for 30 days so a removed phone hears device_revoked (at most 256 per room). */
  private writeTombstone(deviceId: string, pub: string): void {
    this.sql.exec("INSERT INTO tombstone (device_id, pub, expires_at) VALUES (?, ?, ?) ON CONFLICT (device_id) DO UPDATE SET pub = excluded.pub, expires_at = excluded.expires_at",
      deviceId, pub, Date.now() + LIMITS.tombstoneMs);
    this.sql.exec("DELETE FROM tombstone WHERE device_id IN (SELECT device_id FROM tombstone ORDER BY expires_at ASC LIMIT max(0, (SELECT COUNT(*) FROM tombstone) - ?))", LIMITS.tombstonesPerMachine);
  }

  /** The room's storage and sockets, as relay-core.ts asks for them. */
  private host(): RoomHost<WebSocket> {
    const sql = (): SqlStorage => this.sql;
    return {
      now: () => Date.now(),
      publicHost: () => publicHostOf(this.env),
      log,
      machine: (): MachineRow | null => {
        const row = this.machine();
        return row === null ? null : { machineId: row.machine_id, pub: row.pub, epoch: row.epoch, nextConnId: row.next_conn_id };
      },
      deviceKey: deviceId => {
        const live = sql().exec<KeyRow>("SELECT pub FROM device WHERE device_id = ?", deviceId).toArray()[0];
        if (live !== undefined) return { pub: live.pub, revoked: false };
        const stone = sql().exec<KeyRow>("SELECT pub FROM tombstone WHERE device_id = ? AND expires_at > ?", deviceId, Date.now()).toArray()[0];
        return stone === undefined ? null : { pub: stone.pub, revoked: true };
      },
      removeDevice: deviceId => this.state.storage.transactionSync(() => {
        const row = sql().exec<KeyRow>("SELECT pub FROM device WHERE device_id = ?", deviceId).toArray()[0];
        if (row === undefined) return;
        sql().exec("DELETE FROM device WHERE device_id = ?", deviceId);
        this.writeTombstone(deviceId, row.pub);
      }),
      putDevice: (deviceId, pub) => this.state.storage.transactionSync(() => {
        const current = sql().exec<KeyRow>("SELECT pub FROM device WHERE device_id = ?", deviceId).toArray()[0];
        if (current === undefined) {
          if (sql().exec<{ n: number }>("SELECT COUNT(*) AS n FROM device").one().n >= LIMITS.devicesPerMachine) return "full";
          sql().exec("INSERT INTO device (device_id, pub) VALUES (?, ?)", deviceId, pub);
        } else if (current.pub !== pub) {
          sql().exec("UPDATE device SET pub = ? WHERE device_id = ?", pub, deviceId);
        }
        sql().exec("DELETE FROM tombstone WHERE device_id = ?", deviceId);
        return current !== undefined && current.pub !== pub ? "rekeyed" : "ok";
      }),
      replaceDevices: next => this.state.storage.transactionSync(() => {
        const existing = new Map(sql().exec<{ device_id: string; pub: string }>("SELECT device_id, pub FROM device").toArray().map(row => [row.device_id, row.pub]));
        const gone = new Set<string>(), rekeyed = new Set<string>();
        for (const [deviceId, pub] of existing) {
          if (next.has(deviceId)) continue;
          sql().exec("DELETE FROM device WHERE device_id = ?", deviceId);
          this.writeTombstone(deviceId, pub);
          gone.add(deviceId);
        }
        for (const [deviceId, pub] of next) {
          const before = existing.get(deviceId);
          if (before === pub) continue;
          if (before === undefined) sql().exec("INSERT INTO device (device_id, pub) VALUES (?, ?)", deviceId, pub);
          else { sql().exec("UPDATE device SET pub = ? WHERE device_id = ?", pub, deviceId); rekeyed.add(deviceId); }
          sql().exec("DELETE FROM tombstone WHERE device_id = ?", deviceId);
        }
        return { gone, rekeyed };
      }),
      // One use of the jti from its principal's own budget, in one synchronous statement (this turn, no await in
      // between). Ids are remembered per principal, so a device can neither spend nor collide with the daemon's.
      consumeJti: (parsed, jti, exp) => {
        const who = principalOf(parsed);
        const consume = (): boolean => sql().exec(
          "INSERT INTO jti (principal, kind, id, exp, uses) SELECT ?, ?, ?, ?, 1 "
          + "WHERE ((SELECT COUNT(*) FROM jti WHERE principal = ?) < ? AND (SELECT COUNT(*) FROM jti WHERE kind = ?) < ?) "
          + "OR EXISTS (SELECT 1 FROM jti WHERE principal = ? AND id = ?) "
          + "ON CONFLICT (principal, id) DO UPDATE SET uses = uses + 1 WHERE uses < ? RETURNING uses",
          who.key, who.kind, jti, exp, who.key, who.own, who.kind, who.total, who.key, jti, maxUses(parsed.role),
        ).toArray().length === 1;
        if (consume()) return "ok";
        if (sql().exec("SELECT 1 FROM jti WHERE principal = ? AND id = ?", who.key, jti).toArray().length === 1) return "replayed";
        // This principal's budget is spent: drop what has expired (the alarm does this too) and try once more.
        sql().exec("DELETE FROM jti WHERE exp < ?", Math.floor(Date.now() / 1000) - 30);
        return consume() ? "ok" : "full";
      },
      daemonOpened: epoch => {
        const now = Date.now();
        if (now - (this.machine()?.last_daemon_at ?? now) > DAEMON_SEEN_WRITE_MS) sql().exec("UPDATE machine SET epoch = ?, last_daemon_at = ? WHERE k = 1", epoch, now);
        else sql().exec("UPDATE machine SET epoch = ? WHERE k = 1", epoch);
      },
      // connIds are never reused while the room exists (a late PEER_CLOSE can't name a newer phone).
      takeConnId: () => {
        const last = this.machine()?.next_conn_id ?? 0;
        const connId = last >= 0xffff_fff0 ? 1 : last + 1;
        sql().exec("UPDATE machine SET next_conn_id = ? WHERE k = 1", connId);
        return connId;
      },
      deleteRoom: () => this.deleteRoom(),
      touched: async kind => { if (kind === "tombstoned") await this.armBy(this.nextHousekeeping(this.machine()!, true)); },
      sockets: function* (this: MachineRoomDO, role: "daemon" | "phone") {
        for (const ws of this.state.getWebSockets(role)) { const att = this.view(ws); if (att !== null) yield [ws, att] as [WebSocket, SocketState]; }
      }.bind(this),
      isOpen: ws => ws.readyState === OPEN,
      send: (ws, data) => { try { ws.send(data); } catch { /* closed: its close handler does the bookkeeping */ } },
      close: (ws, code, reason) => { try { ws.close(code, reason); } catch { /* already closing */ } },
      save: (ws, att, force) => this.flush(ws, att, force),
    };
  }

  // ---- alarm: the earliest deadline across sockets, plus the far housekeeping deadlines ----

  /** The far deadlines: replay rows and tombstones expiring, and — only while nothing is connected — the room's idle GC
   * (a connected room is never collected, so its GC deadline must not keep the alarm firing). */
  private nextHousekeeping(machine: MachineSqlRow, idle: boolean): number {
    const jti = this.sql.exec<{ m: number | null }>("SELECT MIN(exp) AS m FROM jti").toArray()[0]?.m ?? null;
    const stone = this.sql.exec<{ m: number | null }>("SELECT MIN(expires_at) AS m FROM tombstone").toArray()[0]?.m ?? null;
    let next = idle ? machine.last_daemon_at + LIMITS.roomIdleDeleteMs : Infinity;
    if (jti !== null) next = Math.min(next, (jti + 31) * 1000);
    if (stone !== null) next = Math.min(next, stone);
    return next;
  }

  /** Makes sure an alarm fires no later than `at`. */
  private async armBy(at: number): Promise<void> {
    const current = await this.state.storage.getAlarm();
    if (current === null || current > at) await this.state.storage.setAlarm(at);
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    const machine = this.machine();
    if (machine === null) return;
    let next = Infinity, sockets = 0, daemonLive = false;
    for (const ws of this.state.getWebSockets()) {
      const att = this.view(ws);
      if (att === null || att.closed || ws.readyState !== OPEN) continue;
      if (att.role === "daemon" && att.epoch !== machine.epoch) { this.room.dropStaleDaemon(ws, att); continue; }
      const due = socketDeadline(att, this.timing);
      if (due.at <= now) { this.room.expire(ws, att, due.reason); continue; }
      sockets += 1;
      if (att.role === "daemon") daemonLive = true;
      next = Math.min(next, due.at);
    }
    // A daemon connected for months still counts as seen (a daily write at most), so its room never ages toward GC.
    if (daemonLive && now - machine.last_daemon_at > DAEMON_SEEN_WRITE_MS) this.sql.exec("UPDATE machine SET last_daemon_at = ? WHERE k = 1", now);
    this.sql.exec("DELETE FROM jti WHERE exp < ?", Math.floor(now / 1000) - 30);
    this.sql.exec("DELETE FROM tombstone WHERE expires_at <= ?", now);
    if (sockets === 0 && now - machine.last_daemon_at >= LIMITS.roomIdleDeleteMs) {
      log({ event: "room_gc", machine: machineTag(machine.machine_id) });
      await this.deleteRoom();
      return;
    }
    next = Math.min(next, this.nextHousekeeping(machine, sockets === 0));
    if (next === Infinity) return; // nothing connected or pending: no alarm until something arrives
    await this.state.storage.setAlarm(Math.max(next, now + 1));
  }

  private async deleteRoom(): Promise<void> {
    await this.state.storage.deleteAlarm();
    await this.state.storage.deleteAll();
    this.mem.clear();
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    try {
      if (path === "/internal/register" && request.method === "POST") return await this.register(request);
      if (path === "/v1/connect") return await this.admitSocket(request);
      // PUT/POST /v1/machines/:id/devices, DELETE /v1/machines/:id/devices/:deviceId, DELETE /v1/machines/:id.
      const target = admissionTarget(request.method, path);
      if (target === null) return refuse(routeOf(path), BAD_REQUEST);
      const tag = { machine: machineTag(target.machineId) };
      const answer = await this.room.admission(target, bearerToken(request.headers.get("authorization")), max => readJsonObject(request, max));
      if ("refusal" in answer) return refuse(routeOf(path), answer.refusal, tag);
      if (!target.devices) log({ event: "machine_deleted", ...tag });
      return jsonResponse(200, answer.ok);
    } catch (error) {
      log({ event: "error", route: routeOf(path), message: error instanceof Error ? error.message.slice(0, 200) : "unknown" });
      return refusalResponse(BAD_REQUEST);
    }
  }

  private async register(request: Request): Promise<Response> {
    const { machineId, relayMachinePub } = (await request.json()) as { machineId: string; relayMachinePub: string };
    const now = Date.now();
    // The id is derived from the key, so a stored row never changes key: write the first time, then only refresh the
    // GC clock when it is old.
    this.ensureSchema();
    const existing = this.machine();
    if (existing === null) this.sql.exec("INSERT INTO machine (k, machine_id, pub, last_daemon_at, next_conn_id, epoch) VALUES (1, ?, ?, ?, 0, 0)", machineId, relayMachinePub, now);
    else if (now - existing.last_daemon_at > DAEMON_SEEN_WRITE_MS) this.sql.exec("UPDATE machine SET last_daemon_at = ? WHERE k = 1", now);
    await this.armBy(this.nextHousekeeping(this.machine()!, true));
    return jsonResponse(200, { machineId });
  }

  /** WS /v1/connect — relay/PROTOCOL.md "Connect order" (relay-core.ts RelayRoom.connect). */
  private async admitSocket(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return refuse("/v1/connect", BAD_REQUEST);
    const parsed = bearerToken(request.headers.get("authorization"));
    const decided = await this.room.connect(parsed);
    if ("refusal" in decided) return refuse("/v1/connect", decided.refusal, parsed === null ? {} : { role: parsed.role, machine: machineTag(parsed.machineId) });
    // The room reserved this admission with its decision: the socket is made and accepted here, and if it can't be made
    // the reservation is cancelled (exactly once) before the error goes on.
    const [client] = acceptWith(decided, () => {
      const pair = new WebSocketPair();
      this.state.acceptWebSocket(pair[1], [decided.role === "daemon" ? "daemon" : "phone"]);
      return [pair[0], pair[1]] as const;
    }, made => made[1]);
    const response = new Response(null, { status: 101, webSocket: client });
    await this.armBy(Date.now() + (decided.role === "daemon" ? this.timing.daemonSilenceMs : this.timing.phoneFirstFrameMs));
    return response;
  }

  async webSocketMessage(ws: WebSocket, message: ArrayBuffer | string): Promise<void> {
    const att = this.view(ws);
    if (att !== null) this.room.message(ws, att, typeof message === "string" ? message : new Uint8Array(message));
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    // Complete the close handshake (a no-op where the runtime already answered the client's close frame).
    try { ws.close(code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000, reason.slice(0, 100)); } catch { /* already closing */ }
    this.closed(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.closed(ws);
  }

  /** The peer went away (or errored). Idempotent across close + error. */
  private closed(ws: WebSocket): void {
    const att = this.view(ws);
    if (att === null) return;
    this.room.closed(ws, att);
    this.mem.delete(this.key(att));
  }
}
