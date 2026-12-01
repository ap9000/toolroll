/**
 * Ed25519 relay authentication tokens, deterministic machineId proof-of-possession,
 * and 5-byte outer multi-phone routing envelope (`docs/plans/companion-app/noise-relay-protocol.md` §4).
 */

import {
  createPrivateKey,
  generateKeyPairSync,
  randomUUID,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";
import { MAX_NOISE_MESSAGE_BYTES } from "./noise.js";
import { checkClaims, HEARTBEAT_PAYLOAD_BYTES, parseToken, type ParsedToken, type TokenUse } from "./relay-core.js";

export const MAX_RELAY_TOKEN_TTL_SEC = 5 * 60; // 5 minutes
export const RELAY_ENVELOPE_HEADER_BYTES = 5;

const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

export interface Ed25519KeyPair {
  privateKey: Buffer; // 32 raw seed bytes
  publicKey: Buffer; // 32 raw public bytes
}

export function generateEd25519KeyPair(): Ed25519KeyPair {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const privDer = privateKey.export({ format: "der", type: "pkcs8" });
  const pubDer = publicKey.export({ format: "der", type: "spki" });
  return {
    privateKey: Buffer.from(privDer.subarray(privDer.length - 32)),
    publicKey: Buffer.from(pubDer.subarray(pubDer.length - 32)),
  };
}

function ed25519PrivateKeyObject(raw: Buffer): KeyObject {
  if (raw.length !== 32) throw new Error(`Ed25519 private key must be 32 bytes (got ${raw.length})`);
  return createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, raw]), format: "der", type: "pkcs8" });
}

export function ed25519Sign(privateKey: Buffer, data: Buffer): Buffer {
  return cryptoSign(null, data, ed25519PrivateKeyObject(privateKey));
}

/** Proof-of-possession signature for `POST /v1/machines/register`. */
export function signRegistrationPop(privateKey: Buffer, relayHost: string, challenge: string): string {
  const msg = Buffer.from(`register\0${relayHost}\0${challenge}`, "utf8");
  return ed25519Sign(privateKey, msg).toString("base64url");
}


export type RelayRole = "daemon" | "pair" | "device";

export interface RelayTokenClaims {
  v: 1;
  role: RelayRole;
  machineId: string;
  deviceId?: string;
  pairSessionId?: string;
  /** The relay's public host (exact, lowercase). A token minted for one relay is refused by every other. */
  aud: string;
  /** HTTP admission calls only: the method and exact path the token is for. WebSocket tokens never carry them. */
  htm?: "PUT" | "POST" | "DELETE";
  htu?: string;
  jti: string;
  iat: number; // unix seconds
  exp: number; // unix seconds
}

export function signRelayToken(
  privateKey: Buffer,
  claims: Omit<RelayTokenClaims, "v" | "jti" | "iat" | "exp"> & { ttlSec?: number; nowSec?: number; jti?: string },
): string {
  const nowSec = claims.nowSec ?? Math.floor(Date.now() / 1000);
  const ttl = Math.min(Math.max(1, claims.ttlSec ?? MAX_RELAY_TOKEN_TTL_SEC), MAX_RELAY_TOKEN_TTL_SEC);
  const payload: RelayTokenClaims = {
    v: 1,
    role: claims.role,
    machineId: claims.machineId,
    aud: claims.aud,
    ...(claims.htm !== undefined ? { htm: claims.htm } : {}),
    ...(claims.htu !== undefined ? { htu: claims.htu } : {}),
    ...(claims.deviceId !== undefined ? { deviceId: claims.deviceId } : {}),
    ...(claims.pairSessionId !== undefined ? { pairSessionId: claims.pairSessionId } : {}),
    jti: claims.jti ?? randomUUID(),
    iat: nowSec,
    exp: nowSec + ttl,
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = ed25519Sign(privateKey, Buffer.from(`tr-relay-v1.${encoded}`, "ascii")).toString("base64url");
  return `${encoded}.${sig}`;
}

// ---- Verification: the relay's own (relay-core.ts), named for this module's callers -------------------------------

export { HEARTBEAT_PAYLOAD_BYTES, RelayReplayCache, REPLAY as RELAY_REPLAY_BUDGETS } from "./relay-core.js";

/** Structure only (relay-core.ts parseToken): null for anything a relay answers 401 token_invalid. */
export const parseRelayToken = parseToken;

/** The claim rules (relay-core.ts checkClaims), checked after the signature; `role` narrows to one role. */
export function checkRelayClaims(parsed: ParsedToken, expect: { aud: string; use: TokenUse; role?: RelayRole; nowSec: number }):
  { ok: true; claims: RelayTokenClaims } | { ok: false; code: "token_invalid" | "token_expired" | "token_not_yet_valid" } {
  if (expect.role !== undefined && parsed.role !== expect.role) return { ok: false, code: "token_invalid" };
  const checked = checkClaims(parsed, expect.aud, expect.use, expect.nowSec);
  return checked.ok ? { ok: true, claims: parsed.raw as unknown as RelayTokenClaims } : checked;
}

// ---- Multi-phone outer routing envelope (Relay <-> Daemon leg) --------------

export const RelayOp = {
  PEER_OPEN: 0x01,
  PEER_DATA: 0x02,
  PEER_CLOSE: 0x03,
  /** Daemon → relay every 20 s: `[4B 0][8B BE ms timestamp]`. */
  HEARTBEAT: 0x04,
  /** Relay → daemon, echoing the heartbeat's 8 bytes. */
  HEARTBEAT_ACK: 0x05,
} as const;

export type RelayOpCode = (typeof RelayOp)[keyof typeof RelayOp];

/** A daemon heartbeat envelope for `nowMs` (the relay echoes the same 8 bytes in HEARTBEAT_ACK). */
export function encodeHeartbeat(nowMs: number, op: typeof RelayOp.HEARTBEAT | typeof RelayOp.HEARTBEAT_ACK = RelayOp.HEARTBEAT): Buffer {
  const payload = Buffer.alloc(HEARTBEAT_PAYLOAD_BYTES);
  payload.writeBigUInt64BE(BigInt(Math.max(0, Math.floor(nowMs))));
  return encodeRelayEnvelope({ op, connId: 0, payload });
}

export interface RelayEnvelope {
  op: RelayOpCode;
  connId: number; // uint32 BE
  payload: Buffer;
}

export function encodeRelayEnvelope(env: RelayEnvelope): Buffer {
  if (env.op === RelayOp.PEER_DATA && env.payload.length > MAX_NOISE_MESSAGE_BYTES) {
    throw new Error(`PEER_DATA payload ${env.payload.length} exceeds ${MAX_NOISE_MESSAGE_BYTES}`);
  }
  const out = Buffer.allocUnsafe(RELAY_ENVELOPE_HEADER_BYTES + env.payload.length);
  out.writeUInt8(env.op, 0);
  out.writeUInt32BE(env.connId >>> 0, 1);
  env.payload.copy(out, RELAY_ENVELOPE_HEADER_BYTES);
  return out;
}

export function decodeRelayEnvelope(raw: Buffer): RelayEnvelope {
  if (raw.length < RELAY_ENVELOPE_HEADER_BYTES) {
    throw new Error(`Relay envelope truncated: ${raw.length} bytes`);
  }
  const op = raw.readUInt8(0);
  if (op < RelayOp.PEER_OPEN || op > RelayOp.HEARTBEAT_ACK) {
    throw new Error(`Unknown relay opcode: 0x${op.toString(16)}`);
  }
  const connId = raw.readUInt32BE(1);
  const payload = Buffer.from(raw.subarray(RELAY_ENVELOPE_HEADER_BYTES));
  if (op === RelayOp.PEER_DATA && payload.length > MAX_NOISE_MESSAGE_BYTES) {
    throw new Error(`PEER_DATA exceeds ${MAX_NOISE_MESSAGE_BYTES} bytes`);
  }
  if ((op === RelayOp.HEARTBEAT || op === RelayOp.HEARTBEAT_ACK) && (connId !== 0 || payload.length !== HEARTBEAT_PAYLOAD_BYTES)) {
    throw new Error(`Heartbeat envelope must be [4B 0][8B timestamp]`);
  }
  return { op: op as RelayOpCode, connId, payload };
}
