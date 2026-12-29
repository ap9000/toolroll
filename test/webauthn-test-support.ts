/**
 * Test support for the Gate 2 passkey suites: a minimal CBOR encoder to build WebAuthn attestationObjects and COSE
 * keys. Test-only; production code only ever decodes CBOR (webauthn.ts).
 */
import { createHash, generateKeyPairSync, randomUUID, sign as cryptoSign, type KeyObject } from "node:crypto";
import type { PairedDevicePrincipal } from "../src/companion/daemon.js";
import type { CompanionReadRuntime } from "../src/companion/reads.js";
import type { Store } from "../src/store.js";
import { derivePasskeyUserHandle, PASSKEY_ORIGIN, PASSKEY_RP_ID, type CborValue, type WebAuthnAssertionPayload } from "../src/companion/webauthn.js";

/** Minimal CBOR encoder for fixture attestationObjects / COSE keys. */
export function encodeCbor(value: CborValue): Buffer {
  const header = (major: number, n: number): Buffer => {
    if (n < 24) return Buffer.from([(major << 5) | n]);
    if (n < 0x100) return Buffer.from([(major << 5) | 24, n]);
    if (n < 0x10000) { const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(n, 1); return b; }
    const b = Buffer.alloc(5); b[0] = (major << 5) | 26; b.writeUInt32BE(n, 1); return b;
  };
  if (typeof value === "number") {
    if (!Number.isInteger(value)) throw new Error("non_integer");
    return value >= 0 ? header(0, value) : header(1, -1 - value);
  }
  if (Buffer.isBuffer(value)) return Buffer.concat([header(2, value.length), value]);
  if (typeof value === "string") {
    const b = Buffer.from(value, "utf8");
    return Buffer.concat([header(3, b.length), b]);
  }
  if (Array.isArray(value)) return Buffer.concat([header(4, value.length), ...value.map(encodeCbor)]);
  if (value instanceof Map) {
    const parts: Buffer[] = [header(5, value.size)];
    for (const [k, v] of value.entries()) parts.push(encodeCbor(k), encodeCbor(v));
    return Buffer.concat(parts);
  }
  if (value === false) return Buffer.from([0xf4]);
  if (value === true) return Buffer.from([0xf5]);
  if (value === null) return Buffer.from([0xf6]);
  throw new Error("unsupported_cbor");
}

// ---- a simulated platform passkey (ES256), for suites that drive the Gate 2 verbs end to end ----------------------


export interface SimulatedPasskey { credentialId: string; privateKey: KeyObject; x: Buffer; y: Buffer }

export function simulatedPasskey(name = `cred-${randomUUID()}`): SimulatedPasskey {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  return { credentialId: Buffer.from(name, "utf8").toString("base64url"), privateKey, x: Buffer.from(jwk.x, "base64url"), y: Buffer.from(jwk.y, "base64url") };
}

/** Where a simulated passkey lives: the phone's approval address unless a suite says another. */
const APPROVAL_ADDRESS = { rpId: PASSKEY_RP_ID, origin: PASSKEY_ORIGIN };

/** A `none`-attestation registration for `challenge` (UP, UV, BE, BS, AT; sign count 0). */
export function registrationPayload(key: SimulatedPasskey, challenge: string, at = APPROVAL_ADDRESS): { credentialId: string; clientDataJSON: string; attestationObject: string } {
  const rpHash = createHash("sha256").update(at.rpId).digest();
  const credId = Buffer.from(key.credentialId, "base64url");
  const credLen = Buffer.alloc(2);
  credLen.writeUInt16BE(credId.length, 0);
  const cose = new Map<number, number | Buffer>([[1, 2], [3, -7], [-1, 1], [-2, key.x], [-3, key.y]]);
  const authData = Buffer.concat([rpHash, Buffer.from([0x01 | 0x04 | 0x08 | 0x10 | 0x40]), Buffer.alloc(4), Buffer.alloc(16), credLen, credId, encodeCbor(cose)]);
  const attestation = encodeCbor(new Map<string, string | Buffer | Map<string, never>>([["fmt", "none"], ["attStmt", new Map<string, never>()], ["authData", authData]]));
  const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.create", challenge, origin: at.origin }), "utf8").toString("base64url");
  return { credentialId: key.credentialId, clientDataJSON, attestationObject: attestation.toString("base64url") };
}

/** An assertion over `challenge` by `key` for `userHandle` (UP, UV, BE, BS; sign count 0, as Apple's synced passkeys). */
export function assertionPayload(key: SimulatedPasskey, challenge: string, userHandle: Buffer, verified = true, at = APPROVAL_ADDRESS, signCount = 0): WebAuthnAssertionPayload {
  const count = Buffer.alloc(4); count.writeUInt32BE(signCount, 0);
  const authData = Buffer.concat([createHash("sha256").update(at.rpId).digest(), Buffer.from([0x01 | (verified ? 0x04 : 0) | 0x08 | 0x10]), count]);
  const clientRaw = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin: at.origin }), "utf8");
  const signature = cryptoSign("sha256", Buffer.concat([authData, createHash("sha256").update(clientRaw).digest()]), key.privateKey);
  return { credentialId: key.credentialId, clientDataJSON: clientRaw.toString("base64url"), authenticatorData: authData.toString("base64url"),
    signature: signature.toString("base64url"), userHandle: userHandle.toString("base64url") };
}

/** Pairs nothing: enrolls `key` for the principal's account through the real Gate 2 handlers (the Mac's consent window
 * opened first), then unlocks this phone's approvals with one live assertion. For suites that need a phone whose
 * approvals are unlocked (the window re-proved by every gated write). */
export async function enrollAndUnlock(actions: {
  openEnrollmentWindow: (account: string, deviceId?: string | null) => unknown;
  passkeyRegisterBegin: (p: never, params: Record<string, unknown>) => unknown;
  passkeyRegisterFinish: (p: never, params: Record<string, unknown>) => unknown;
  approvalChallenge: (p: never, params: Record<string, unknown>) => unknown;
  passkeyUnlock: (p: never, params: Record<string, unknown>) => unknown;
}, principal: { deviceId: string; accountName: string; workspaceId: string }, key: SimulatedPasskey, userHandle: Buffer, options: { unlock?: boolean; coverage?: 1 } = {}): Promise<void> {
  actions.openEnrollmentWindow(principal.accountName, principal.deviceId);
  const begin = await actions.passkeyRegisterBegin(principal as never, {}) as { challenge: string };
  await actions.passkeyRegisterFinish(principal as never, { challenge: begin.challenge, ...registrationPayload(key, begin.challenge), label: "iPhone" });
  if (options.unlock === false) return;
  const coverage = options.coverage ? { coverage: options.coverage } : {};
  const asked = await actions.approvalChallenge(principal as never, { verb: "unlock", ...coverage }) as { challenge: string };
  await actions.passkeyUnlock(principal as never, { ...coverage, challenge: asked.challenge, assertion: assertionPayload(key, asked.challenge, userHandle) });
}

export async function unlockPhone(store: Store, clock: () => Date, phone: PairedDevicePrincipal) {
  const { createCompanionActions } = await import("../src/companion/actions.js");
  const actions = createCompanionActions({ runtime: { store, clock, visible: () => true } as unknown as CompanionReadRuntime, workspaceLabel: () => "Shop" });
  await enrollAndUnlock(actions, phone, simulatedPasskey(), derivePasskeyUserHandle(phone.workspaceId, phone.accountName), { coverage: 1 });
  return phone;
}
