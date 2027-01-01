import { approvalFormDigest, type PlanBinding } from "../approval-fingerprint.js";
/**
 * Transactional Passkey Verification Gate (ADR 0005).
 *
 * Called directly inside each verb's real domain transaction (`scope.ts:approve`,
 * `assignment.ts:acceptAndCompleteAsOperator`, `local-landing.ts:land`, `pull-request-flow.ts:mergeAsPerson`).
 * Never writes a parallel ledger entry outside the real domain gate. Also the one owner of approvals windows
 * (leases): only a committed consumption of a routine approve/accept or an unlock opens one.
 */

import { createHash } from "node:crypto";
import type { Store } from "../store.js";
import { isPhoneApprovalWindow, type PhoneApprovalWindow } from "../phone-approvals-schema.js";
import {
  consumePasskeyChallenge,
  deviceAccountStands,
  getAccountPasskey,
  getPairedDevice,
  getPasskeyChallenge,
  updateAccountPasskeyUsage,
} from "./store.js";
import {
  canonicalJson, passkeyProofDetail,
  derivePasskeyUserHandle,
  PASSKEY_CHALLENGE_TTL_MS,
  PASSKEY_ORIGIN,
  PASSKEY_RP_ID,
  verifyAssertionResponse,
  type PasskeyVerb,
  type VerbChallengeBinding,
  type WebAuthnAssertionPayload,
} from "./webauthn.js";

/** Reserved deviceId for a live WebAuthn passkey assertion made directly from the console browser (never a lease). */
export const CONSOLE_PASSKEY_DEVICE_ID = "console:browser";

export interface PasskeyAssertionProof {
  readonly kind?: "assertion";
  readonly deviceId: string;
  readonly challenge: string;
  readonly assertion: WebAuthnAssertionPayload;
  readonly rpId?: string;
  readonly expectedOrigin?: string;
  /** True ONLY when the server itself constructed this proof for a browser WebAuthn assertion on its own origin. */
  readonly consoleOrigin?: boolean;
}

/** The daemon resolves this phone against its own registry and the domain gate selects the covered act. */
export interface PasskeyLeaseUse {
  readonly kind: "lease";
  readonly challenge?: string;
  readonly sessionId?: string;
  readonly deviceId: string;
}

export type PasskeyActionProof = PasskeyAssertionProof | PasskeyLeaseUse;

const PASSKEY_WINDOW_OPTIONS = [0, 15, 60] as const;
export type PasskeyWindowMinutes = (typeof PASSKEY_WINDOW_OPTIONS)[number];
const DEFAULT_PASSKEY_WINDOW_MINUTES: PasskeyWindowMinutes = 60;

export function parsePasskeyWindowMinutes(raw: unknown): PasskeyWindowMinutes | null {
  const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  return n === 0 || n === 15 || n === 60 ? n : null;
}

export function usesPasskeyLease(proof: PasskeyActionProof): proof is PasskeyLeaseUse {
  return proof.kind === "lease";
}

/** Unforgeable witness produced only when `consumePasskeyAction` consumes a live exact-action `approve` assertion. */
export type ConsumedPasskeyApproval = { readonly __brand: "ConsumedPasskeyApproval" };

type ConsumedApprovalRecord = {
  readonly binding?: PlanBinding;
  readonly workspaceId: string;
  readonly recoveryGeneration: string;
  readonly accountName: string;
  readonly bindingJson: string;
  readonly challenge: string;
  readonly pairedDeviceId?: string;
};

const CONSUMED_APPROVALS = new WeakMap<object, ConsumedApprovalRecord>();

export type PasskeyGateResult =
  | {
    ok: true;
    accountName: string;
    accountGeneration: number;
    deviceId: string;
    credentialId: string;
    be: boolean;
    bs: boolean;
    /** When the live assertion behind this act was verified (for a window, the assertion that opened it). */
    provedAtMs: number;
    /** Present ONLY after `consumePasskeyAction` consumes a live `approve` assertion (never a lease). */
    approvalWitness?: ConsumedPasskeyApproval;
  }
  | { ok: false; code: string; message: string };

/** A verified, not yet consumed assertion. Only `checkPasskeyAction` makes one; `consumePasskeyAction` takes it once. */
export type PasskeyChecked = Extract<PasskeyGateResult, { ok: true }> & {
  readonly verb: PasskeyVerb;
  readonly challenge: string;
  readonly bindingJson: string;
  readonly consoleOrigin: boolean;
  readonly storedSignCount: number;
  readonly newSignCount: number;
};

/** The checked results this module made and nobody has consumed: a lookalike object built elsewhere is not one. */
const CHECKED = new WeakSet<object>();

/**
 * Shared release-authority boundary check: proves `witness` came from `consumePasskeyAction` consuming a live
 * exact-action `approve` WebAuthn challenge bound to `{ verb: "approve", taskId, sawDigest }` for `accountName`
 * in this workspace and recovery generation, and confirms the consumed row in SQLite.
 */
export function verifyConsumedPasskeyApproval(
  store: Pick<Store, "handle" | "workspaceIdentity">,
  witness: ConsumedPasskeyApproval | null | undefined,
  input: { accountName: string; taskId: string; digest: string },
): boolean {
  if (witness == null || typeof witness !== "object") return false;
  const rec = CONSUMED_APPROVALS.get(witness);
  if (rec === undefined) return false;
  const identity = store.workspaceIdentity();
  // Rebuild the signed fingerprint with the authority's own scope, never a scope supplied by the phone.
  const sawDigest = rec.binding ? approvalFormDigest(input.digest, rec.binding.documentHash, rec.binding.termsKey) : input.digest;
  const expectedBinding = canonicalJson({ verb: "approve", taskId: input.taskId, sawDigest });
  if (
    rec.workspaceId !== identity.id ||
    rec.recoveryGeneration !== identity.recoveryGeneration ||
    rec.accountName !== input.accountName ||
    rec.bindingJson !== expectedBinding
  ) {
    return false;
  }
  if (rec.pairedDeviceId !== undefined) {
    const standing = standingProblem(store as Store, {
      accountName: input.accountName, repo: null, anyProject: true,
      deviceId: rec.pairedDeviceId, credentialId: "", requirePasskey: false,
    });
    return "account" in standing;
  }
  const row = getPasskeyChallenge(store.handle, rec.challenge);
  return (
    row !== null &&
    row.consumedAt !== null &&
    row.kind === "approve" &&
    row.workspaceId === identity.id &&
    row.recoveryGeneration === identity.recoveryGeneration &&
    row.accountName === input.accountName &&
    row.bindingJson === expectedBinding
  );
}

/** Mints an unforgeable release-approval witness for a standing paired approver device (login-only passkey model). */
export function mintPairedDeviceApprovalWitness(
  store: Store,
  input: { accountName: string; deviceId: string; repo: string | null; taskId: string; sawDigest: string; binding?: PlanBinding },
): ConsumedPasskeyApproval | null {
  const standing = standingProblem(store, {
    accountName: input.accountName, repo: input.repo, deviceId: input.deviceId, credentialId: "", requirePasskey: false,
  });
  if (!("account" in standing)) return null;
  const identity = store.workspaceIdentity();
  const witness = Object.freeze({} as ConsumedPasskeyApproval);
  CONSUMED_APPROVALS.set(witness, {
    ...(input.binding && { binding: { ...input.binding } }),
    workspaceId: identity.id,
    recoveryGeneration: identity.recoveryGeneration,
    accountName: input.accountName,
    bindingJson: canonicalJson({ verb: "approve", taskId: input.taskId, sawDigest: input.sawDigest }),
    challenge: "",
    pairedDeviceId: input.deviceId,
  });
  return witness;
}

type GateInput = {
  accountName: string;
  /** The project acted on; `null` refuses. Unlocking approvals names no project: pass `anyProject: true`. */
  repo: string | null;
  anyProject?: true;
  deviceId: string;
  credentialId: string;
  consoleOrigin?: boolean;
  requirePasskey?: boolean;
};

/** Account, project, paired-device and (when required) credential standing, read now. */
function standingProblem(store: Store, input: GateInput): { code: string; message: string } | { account: NonNullable<ReturnType<Store["accountOf"]>> } {
  const identity = store.workspaceIdentity();
  const account = store.accountOf(input.accountName);
  if (account === null || account.revokedAt !== null || account.role !== "approver") {
    return { code: "not_an_approver", message: "Only an active approver account can authorize this act." };
  }
  if (input.anyProject !== true && (input.repo === null || !store.accountCanAccess(input.accountName, input.repo))) {
    return { code: "not_an_approver", message: "You don't have access to this project." };
  }
  if (input.deviceId === CONSOLE_PASSKEY_DEVICE_ID) {
    if (input.consoleOrigin !== true) {
      return { code: "device_revoked", message: "That browser passkey confirmation isn't valid here." };
    }
  } else {
    const device = getPairedDevice(store.handle, input.deviceId);
    if (
      device === null ||
      device.revokedAt !== null ||
      device.activatedAt === null ||
      device.accountName !== input.accountName ||
      device.recoveryGeneration !== identity.recoveryGeneration ||
      !deviceAccountStands(device, account)
    ) {
      return { code: "device_revoked", message: "This iPhone is no longer paired or your account changed." };
    }
  }
  if (input.requirePasskey !== false) {
    const cred = getAccountPasskey(store.handle, input.credentialId);
    if (
      cred === null ||
      cred.revokedAt !== null ||
      cred.workspaceId !== identity.id ||
      cred.accountName !== input.accountName ||
      cred.recoveryGeneration !== identity.recoveryGeneration
    ) {
      return { code: "credential_not_allowed", message: "That passkey is not active for your account on this Mac." };
    }
  }
  return { account };
}

/**
 * Verifies a single-use verb-specific passkey assertion without consuming it: standing, the challenge row (kind,
 * workspace, account, device, generation, exact binding, expiry, unused) and the WebAuthn assertion itself.
 * Cheap to re-check later: `consumePasskeyAction` re-reads standing and swaps the signCount from what was read here.
 */
export function checkPasskeyAction(
  store: Store,
  input: {
    accountName: string;
    repo: string | null;
    anyProject?: true;
    verb: PasskeyVerb;
    expectedBinding: VerbChallengeBinding;
    proof: PasskeyAssertionProof;
    now: Date;
  },
): PasskeyChecked | { ok: false; code: string; message: string } {
  const identity = store.workspaceIdentity();
  // Typed callers can't do otherwise; a lookalike object (a window proof, a missing assertion) is refused, not trusted.
  const proof = input.proof as Partial<PasskeyAssertionProof> | null;
  if (proof === null || typeof proof !== "object" || (proof.kind !== undefined && proof.kind !== "assertion") || typeof proof.deviceId !== "string"
    || typeof proof.challenge !== "string" || proof.assertion === null || typeof proof.assertion !== "object" || typeof proof.assertion.credentialId !== "string") {
    return { ok: false, code: "invalid_proof", message: "That passkey confirmation isn't valid." };
  }
  const consoleOrigin = input.proof.deviceId === CONSOLE_PASSKEY_DEVICE_ID && input.proof.consoleOrigin === true;
  const standing = standingProblem(store, { ...input, deviceId: input.proof.deviceId, credentialId: input.proof.assertion.credentialId, consoleOrigin });
  if (!("account" in standing)) return { ok: false, ...standing };

  const challengeRow = getPasskeyChallenge(store.handle, input.proof.challenge);
  if (challengeRow === null) {
    return { ok: false, code: "challenge_unknown", message: "Approval challenge not found. Request a fresh approval." };
  }
  if (challengeRow.consumedAt !== null) {
    return { ok: false, code: "challenge_used", message: "That approval challenge was already used." };
  }
  if (Date.parse(challengeRow.expiresAt) <= input.now.getTime()) {
    return { ok: false, code: "challenge_expired", message: "That approval challenge expired. Try again." };
  }
  if (challengeRow.kind !== input.verb) {
    return { ok: false, code: "verb_mismatch", message: "That passkey challenge belongs to a different action." };
  }
  if (
    challengeRow.workspaceId !== identity.id ||
    challengeRow.accountName !== input.accountName ||
    challengeRow.deviceId !== input.proof.deviceId ||
    challengeRow.recoveryGeneration !== identity.recoveryGeneration
  ) {
    return { ok: false, code: "challenge_binding_mismatch", message: "Approval challenge does not match this device or account." };
  }
  const expectedBindingJson = canonicalJson(input.expectedBinding);
  if (challengeRow.bindingJson !== expectedBindingJson) {
    return { ok: false, code: "binding_mismatch", message: "The target changed since the approval challenge was issued." };
  }

  const cred = getAccountPasskey(store.handle, input.proof.assertion.credentialId)!;
  const verified = verifyAssertionResponse({
    payload: input.proof.assertion,
    expectedChallenge: challengeRow.challenge,
    expectedUserHandle: derivePasskeyUserHandle(identity.id, input.accountName),
    storedPublicKeySpki: cred.publicKeySpki,
    storedSignCount: cred.signCount,
    rpId: input.proof.rpId ?? PASSKEY_RP_ID,
    expectedOrigin: input.proof.expectedOrigin ?? PASSKEY_ORIGIN,
  });
  if (!verified.ok) return verified;

  const checked: PasskeyChecked = {
    ok: true,
    accountName: input.accountName,
    accountGeneration: standing.account.generation,
    deviceId: input.proof.deviceId,
    credentialId: cred.credentialId,
    be: verified.be,
    bs: verified.bs,
    provedAtMs: input.now.getTime(),
    verb: input.verb,
    challenge: challengeRow.challenge,
    bindingJson: expectedBindingJson,
    consoleOrigin,
    storedSignCount: cred.signCount,
    newSignCount: verified.newSignCount,
  };
  CHECKED.add(checked);
  return checked;
}

/**
 * Consumes a checked assertion. MUST run inside the verb's `store.transact()` so challenge consumption, signCount,
 * proof row and domain change commit or roll back together. Standing is re-read now and the signCount moves only from
 * what the check read. `startsLease` (routine approve/accept, or an unlock) parks a window grant that
 * `startPasskeyLease` opens only once this consumption has committed.
 */
export function consumePasskeyAction(
  store: Store,
  checked: PasskeyChecked,
  input: { repo: string | null; anyProject?: true; now: Date; binding?: PlanBinding; startsLease?: { minutes: number } },
): PasskeyGateResult {
  if (!CHECKED.has(checked)) return { ok: false, code: "not_verified", message: "That passkey confirmation wasn't verified." };
  CHECKED.delete(checked);
  // A challenge's window grant belongs to its latest consumption only. An earlier one may have rolled back with its
  // domain transaction (the grant lives outside SQLite), so every attempt first drops whatever grant the challenge holds
  // and only a routine one that consumes parks its own. Transactions are synchronous and one at a time, so the grant
  // left when a consumption commits is that consumption's, or none: a rolled-back routine attempt followed by a
  // committed non-routine one never opens the stale window.
  const pending = registry(PENDING, store);
  pending.delete(checked.challenge);
  const standing = standingProblem(store, {
    ...checked,
    repo: input.repo,
    consoleOrigin: checked.consoleOrigin,
    ...(input.anyProject === true ? { anyProject: true as const } : {}),
  });
  if (!("account" in standing)) return { ok: false, ...standing };
  if (standing.account.generation !== checked.accountGeneration) {
    return { ok: false, code: "device_revoked", message: "This iPhone is no longer paired or your account changed." };
  }
  // Both writes or neither (a caller that returns this refusal normally still commits nothing of it).
  const refusedWith = (code: string, message: string) => Object.assign(new Error(message), { refusal: { ok: false as const, code, message } });
  try {
    store.savepoint(() => {
      if (!consumePasskeyChallenge(store.handle, checked.challenge, input.now)) throw refusedWith("challenge_used", "That approval challenge was already used or expired.");
      if (!updateAccountPasskeyUsage(store.handle, checked.credentialId, checked.storedSignCount, checked.newSignCount, input.now)) throw refusedWith("sign_count_regression", "Passkey signCount did not advance.");
    });
  } catch (error) {
    const refusal = (error as { refusal?: { ok: false; code: string; message: string } }).refusal;
    if (refusal !== undefined) return refusal;
    throw error;
  }
  const provedAtMs = input.now.getTime();
  const identity = store.workspaceIdentity();
  if (checked.deviceId !== CONSOLE_PASSKEY_DEVICE_ID && input.startsLease !== undefined && (checked.verb === "approve" || checked.verb === "accept" || checked.verb === "unlock" || checked.verb === "resume")) {
    for (const [k, one] of pending) if (provedAtMs - one.provedAtMs > PASSKEY_CHALLENGE_TTL_MS) pending.delete(k);
    pending.set(checked.challenge, {
      session: checked.verb === "unlock" && JSON.parse(checked.bindingJson).coverage === 1,
      identity: getPairedDevice(store.handle, checked.deviceId)!.phoneStaticPub.toString("base64url"),
      id: checked.challenge,
      tick: hosts.get(store)?.tick(),
      deviceId: checked.deviceId,
      accountName: checked.accountName,
      credentialId: checked.credentialId,
      recoveryGeneration: identity.recoveryGeneration,
      accountGeneration: checked.accountGeneration,
      provedAtMs,
      expiresAtMs: provedAtMs + input.startsLease.minutes * 60_000,
      be: checked.be,
      bs: checked.bs,
    });
  }
  let approvalWitness: ConsumedPasskeyApproval | undefined;
  if (checked.verb === "approve") {
    const witness = Object.freeze({} as ConsumedPasskeyApproval);
    CONSUMED_APPROVALS.set(witness, {
      ...(input.binding && { binding: { ...input.binding } }),
      workspaceId: identity.id,
      recoveryGeneration: identity.recoveryGeneration,
      accountName: checked.accountName,
      bindingJson: checked.bindingJson,
      challenge: checked.challenge,
    });
    approvalWitness = witness;
  }
  const { verb: _verb, challenge: _challenge, bindingJson: _b, consoleOrigin: _c, storedSignCount: _s, newSignCount: _n, ...result } = checked;
  return { ...result, provedAtMs, ...(approvalWitness === undefined ? {} : { approvalWitness }) };
}

/** Check and consume in one step (inside the verb's transaction). */
export function verifyPasskeyAction(
  store: Store,
  input: Parameters<typeof checkPasskeyAction>[1] & { startsLease?: { minutes: number } },
): PasskeyGateResult {
  const checked = checkPasskeyAction(store, input);
  if (!checked.ok) return checked;
  return consumePasskeyAction(store, checked, {
    repo: input.repo,
    now: input.now,
    ...(input.anyProject === true ? { anyProject: true as const } : {}),
    ...(input.startsLease === undefined ? {} : { startsLease: input.startsLease }),
  });
}

// ---- Approvals windows (leases): owned here, in memory only -------------------------------------------------------

/** A device's approvals window: in memory only (gone on restart), keyed by device and account, per store. */
interface PasskeyLease {
  id: string;
  identity: string;
  session: boolean;
  highWater?: number;
  tick: number | undefined;
  elapsed?: number;
  background?: number;
  disconnected?: number;
  touched?: number;
  deviceId: string;
  accountName: string;
  credentialId: string;
  recoveryGeneration: string;
  accountGeneration: number;
  provedAtMs: number;
  expiresAtMs: number;
  /** When a use last renewed it (a phone with its own setting only): it then runs a whole span from there. */
  renewedAtMs?: number;
  /** How long the passkey that opened it said, in minutes (an unlock may sign less than the setting): never exceeded. */
  signedMinutes?: number;
  be: boolean;
  bs: boolean;
}

type SessionHost = { tick: () => number; locked: (account?: string, device?: string) => void };
const hosts = new WeakMap<Store, SessionHost>();
export function observePhoneSessions(store: Store, host: SessionHost) { hosts.set(store, host); }

const LEASES = new WeakMap<Store, Map<string, PasskeyLease>>();
/** Window grants parked by a consumption, by challenge, until `startPasskeyLease` sees that consumption committed. */
const PENDING = new WeakMap<Store, Map<string, PasskeyLease>>();

// A lock also cancels in-flight secret reads, including when the phone never opened a window.
const SECRET_READS = new WeakMap<Store, Map<string, { deviceId: string; accountName: string }>>();

function registry<T>(of: WeakMap<Store, Map<string, T>>, store: Store): Map<string, T> {
  let map = of.get(store);
  if (map === undefined) { map = new Map(); of.set(store, map); }
  return map;
}
const leaseKey = (deviceId: string, accountName: string): string => `${deviceId}\0${accountName}`;

/**
 * Opens the approvals window a committed consumption parked (by its challenge): only a live assertion that was
 * verified and consumed for a routine approve/accept or an unlock, whose challenge row now reads consumed, by this
 * device and account. Returns when the window ends, or null when nothing opens (window set to Every approval, or no
 * such committed consumption).
 */
export function startPasskeyLease(store: Store, input: { deviceId: string; accountName: string; challenge: string }): string | null {
  const pending = registry(PENDING, store);
  const grant = pending.get(input.challenge);
  pending.delete(input.challenge);
  if (grant === undefined || grant.deviceId !== input.deviceId || grant.accountName !== input.accountName) return null;
  const row = getPasskeyChallenge(store.handle, input.challenge);
  if (row === null || row.consumedAt === null || row.deviceId !== input.deviceId || row.accountName !== input.accountName) return null;
  const windowMinutes = deviceApprovalWindowMinutes(store, input.deviceId);
  if (windowMinutes <= 0) return null;
  // The shorter of what the passkey signed (an unlock may ask for less) and this phone's setting (Codex final #4).
  const signedMinutes = Math.round((grant.expiresAtMs - grant.provedAtMs) / 60_000);
  const lease = { ...grant, signedMinutes, expiresAtMs: Math.min(grant.expiresAtMs, grant.provedAtMs + windowMinutes * 60_000) };
  registry(LEASES, store).set(leaseKey(input.deviceId, input.accountName), lease);
  return new Date(leaseEnd(lease, windowMinutes)).toISOString();
}

/** The device's approvals window, if it still stands now: window setting above zero (and never longer than it now
 * allows), same recovery and account generations, and the account, device and credential all still standing. */
export function activePasskeyLease(store: Store, deviceId: string, accountName: string, now: Date): PasskeyLease | null {
  const lease = standingPasskeyLease(store, deviceId, accountName, now);
  return lease && lease.background === undefined && lease.disconnected === undefined ? lease : null;
}

// A paused session can still be ended from Settings, but must never authorize a change.
export function standingPasskeyLease(store: Store, deviceId: string, accountName: string, now: Date): PasskeyLease | null {
  const leases = registry(LEASES, store);
  const key = leaseKey(deviceId, accountName);
  const lease = leases.get(key);
  if (lease === undefined) return null;
  const windowMinutes = deviceApprovalWindowMinutes(store, deviceId);
  const tick = hosts.get(store)?.tick();
  const last = lease.highWater ?? lease.provedAtMs;
  const elapsed = Math.max(now.getTime(), (lease.elapsed ?? last) + (tick !== undefined && lease.tick !== undefined ? tick - lease.tick : 0));
  const expiresAtMs = leaseEnd(lease, windowMinutes) - Math.floor(elapsed - now.getTime());
  const standing = standingProblem(store, { accountName, repo: null, anyProject: true, deviceId, credentialId: lease.credentialId });
  if (
    windowMinutes <= 0 ||
    !(now.getTime() >= (lease.highWater ?? lease.provedAtMs) && now.getTime() < expiresAtMs) ||
    lease.identity !== getPairedDevice(store.handle, deviceId)?.phoneStaticPub.toString("base64url") ||
    lease.recoveryGeneration !== store.workspaceIdentity().recoveryGeneration ||
    !("account" in standing) ||
    standing.account.generation !== lease.accountGeneration
  ) {
    leases.delete(key);
    hosts.get(store)?.locked(accountName, deviceId);
    return null;
  }
  lease.highWater = now.getTime();
  lease.elapsed = elapsed;
  lease.tick = tick;
  return { ...lease, expiresAtMs };
}

type Act<B> = B extends { verb: infer V extends string; action: infer A extends string } ? `${V}.${A}` : never;
type PhoneAct = PasskeyVerb | Act<VerbChallengeBinding> | "lead" | "answer" | "unhold" | "restore" | "direct" |
  "browser" | "workflow" | "workflow.tap" | "control" | "release" | "publish" | "protected" | "exception" | "vote" | "pair" | "enroll" | "decline" | "retry" | "send-back";
export const PHONE_COVERAGE = {
  approve: "routine", accept: "routine", resume: "routine", lead: "routine", answer: "routine",
  unhold: "routine", restore: "routine", direct: "routine", decline: "session", retry: "session", "send-back": "session",
  "flow.task.archive": "session", "flow.task.scope": "session", "flow.finding.close": "session",
  "flow.task-reply": "session", "flow.release-hold": "session", "flow.check-stop": "live",
  flow: "live", "flow.workflow": "session", "flow.decide": "session", "flow.choose": "session",
  terminal: "live", "terminal.control": "session", "terminal.start-and-control": "session", "terminal.access": "session",
  browser: "session", workflow: "session", "workflow.tap": "routine", control: "session",
  policy: "live", "policy.commands": "live", "policy.routing": "live", "policy.phone": "live", "policy.models": "session", "policy.secret": "live", "policy.fast": "live", "policy.agent-sign-in": "live",
  update: "live", "update.start": "live", "update.cancel": "live", "update.rollback": "live",
  unlock: "live", ship: "session", land: "session", release: "live", publish: "session", protected: "live",
  exception: "live", vote: "live", pair: "live", enroll: "live",
} satisfies Record<PhoneAct, "routine" | "session" | "live">;

export function phoneSecretDigest(salt: string, method: string, params: Record<string, unknown>) {
  const fields = ["threadId", "turn", "secretCard", "secretName", "destination", "secretValue", "secretRef", "replace", "githubRepo",
    "message", "sendAnyway", "session", "itemId", "field", "text"];
  return createHash("sha256").update(JSON.stringify([salt, method, ...fields.map(key => params[key] ?? null)])).digest("hex");
}

export function phoneStanding(store: Store, result: Extract<PasskeyGateResult, { ok: true }>, repo: string | null) {
  const identity = store.workspaceIdentity();
  const key = () => getPairedDevice(store.handle, result.deviceId)?.phoneStaticPub.toString("base64url");
  const device = key();
  const requirePasskey = result.credentialId !== "paired-device";
  return () => {
    const current = standingProblem(store, { ...result, repo, ...(repo === null && { anyProject: true as const }), requirePasskey });
    return !!device && key() === device && identity.id === store.workspaceIdentity().id &&
      identity.recoveryGeneration === store.workspaceIdentity().recoveryGeneration &&
      "account" in current && current.account.generation === result.accountGeneration;
  };
}

export function provePhoneSecret(store: Store, p: { deviceId: string; accountName: string }, repo: string | null,
  method: string, params: Record<string, unknown>, now: Date) {
  const scope = { repo, ...(repo === null ? { anyProject: true as const } : {}) };
  if (typeof params.secretProof !== "string") {
    const standing = standingProblem(store, { accountName: p.accountName, ...scope, deviceId: p.deviceId, credentialId: "", requirePasskey: false });
    if (!("account" in standing)) return null;
    const pairedResult: Extract<PasskeyGateResult, { ok: true }> = {
      ok: true, accountName: p.accountName, accountGeneration: standing.account.generation,
      deviceId: p.deviceId, credentialId: "paired-device", be: false, bs: false, provedAtMs: now.getTime(),
    };
    const valid = phoneStanding(store, pairedResult, repo);
    let spent = false;
    const stands = () => valid();
    return Object.assign(stands, { spend(at: Date) {
      if (!(store.handle as { isTransaction?: boolean }).isTransaction || spent || !stands())
        throw Error("This iPhone's access changed.");
      spent = true;
      store.recordAction({ at: at.toISOString(), actor: p.accountName, repo, taskId: null, runId: null,
        action: method + " proved", outcome: "paired-device", source: "request",
        detail: passkeyProofDetail({ ...pairedResult, at, generation: pairedResult.accountGeneration, digest: phoneSecretDigest("paired-device", method, params), verb: "policy", pairedDeviceId: p.deviceId }) });
    } });
  }
  let proof;
  try { proof = JSON.parse(params.secretProof); } catch { return null; }
  if (typeof proof?.salt !== "string" || proof.salt.length < 32 || typeof proof.challenge !== "string") return null;
  // The random salt travels only inside Noise so the saved challenge cannot serve as a password verifier.
  const digest = phoneSecretDigest(proof.salt, method, params);
  const result = checkPasskeyAction(store, {
    accountName: p.accountName, ...scope, now, verb: "policy",
    expectedBinding: { verb: "policy", action: "secret", digest },
    proof: { deviceId: p.deviceId, challenge: proof.challenge, assertion: proof.assertion },
  });
  if (!result.ok) return null;
  const valid = phoneStanding(store, result, repo);
  const reads = registry(SECRET_READS, store);
  const key = leaseKey(p.deviceId, p.accountName);
  const token = reads.get(key) ?? { deviceId: p.deviceId, accountName: p.accountName };
  reads.set(key, token);
  let spent = false;
  const stands = () => reads.get(key) === token && valid() && (spent || getPasskeyChallenge(store.handle, result.challenge)?.consumedAt === null);
  return Object.assign(stands, { spend(at: Date) {
    if (!(store.handle as { isTransaction?: boolean }).isTransaction || spent || !stands() || !consumePasskeyAction(store, result, { ...scope, now: at }).ok)
      throw Error("Confirm this secret again.");
    spent = true;
    store.recordAction({ at: at.toISOString(), actor: p.accountName, repo, taskId: null, runId: null,
      action: method + " proved", outcome: "passkey", source: "request",
      detail: passkeyProofDetail({ ...result, at, generation: result.accountGeneration, digest, verb: "policy", pairedDeviceId: p.deviceId }) });
  } });
}

export function sessionRequested(params: Record<string, unknown>) {
  const proof = params.assertion;
  return params.useFreshSession === true || (!!proof && typeof proof === "object" && "useFreshSession" in proof && proof.useFreshSession === true);
}

export function verifyBoundPhoneAction(store: Store, input: Omit<Parameters<typeof checkPasskeyAction>[1], "proof"> & { proof: PasskeyActionProof; startsLease?: { minutes: number }; preview?: true }): PasskeyGateResult {
  if (!usesPasskeyLease(input.proof)) return input.preview ? checkPasskeyAction(store, { ...input, proof: input.proof })
    : verifyPasskeyAction(store, { ...input, proof: input.proof });
  const { proof, expectedBinding: binding, now } = input;
  const verified = verifyPasskeyLease(store, { ...input, proof, binding });
  if (!verified.ok) return verified;
  if (typeof proof.challenge === "string" && proof.challenge.length > 0) {
    const row = getPasskeyChallenge(store.handle, proof.challenge);
    const mismatch = { ok: false, code: "binding_mismatch", message: "This request changed or expired. Review it again." } as const;
    if (!row || row.kind !== binding.verb || row.deviceId !== proof.deviceId || row.accountName !== input.accountName ||
        row.workspaceId !== store.workspaceIdentity().id || row.recoveryGeneration !== store.workspaceIdentity().recoveryGeneration ||
        row.bindingJson !== canonicalJson(binding) || row.consumedAt !== null || !(Date.parse(row.expiresAt) > now.getTime())) return mismatch;
    if (!input.preview && !consumePasskeyChallenge(store.handle, row.challenge, now)) return mismatch;
  }
  if (!input.preview && binding.verb === "terminal") {
    store.recordAction({ at: now.toISOString(), actor: input.accountName, repo: input.repo, taskId: null, runId: null,
      source: "request", action: "terminal " + binding.action, outcome: "passkey-fresh",
      detail: passkeyProofDetail({ ...verified, at: now, generation: verified.accountGeneration, digest: binding.scopeDigest,
        verb: "terminal", pairedDeviceId: proof.deviceId }) });
  }
  return verified;
}

export function verifyPasskeyLease(store: Store, input: { accountName: string; repo: string | null; proof: PasskeyLeaseUse; now: Date; verb?: PhoneAct; binding?: VerbChallengeBinding; anyProject?: true }): PasskeyGateResult {
  if (input.proof.deviceId === CONSOLE_PASSKEY_DEVICE_ID) {
    return { ok: false, code: "device_revoked", message: "That browser confirmation isn't valid here." };
  }
  const standing = standingProblem(store, { ...input, deviceId: input.proof.deviceId, credentialId: "", requirePasskey: false });
  if (!("account" in standing)) return { ok: false, ...standing };
  return {
    ok: true,
    accountName: input.accountName,
    accountGeneration: standing.account.generation,
    deviceId: input.proof.deviceId,
    credentialId: "paired-device",
    be: false,
    bs: false,
    provedAtMs: input.now.getTime(),
  };
}

/** Ends approvals windows (all, an account's, or one device's): lock, passkey revoke, window change, device removal. */
export function clearPasskeyLeases(store: Store, accountName?: string, deviceId?: string): void {
  for (const map of [registry(LEASES, store), registry(PENDING, store), registry(SECRET_READS, store)]) {
    for (const [k, lease] of map) {
      if ((accountName === undefined || lease.accountName === accountName) && (deviceId === undefined || lease.deviceId === deviceId)) map.delete(k);
    }
  }
  hosts.get(store)?.locked(accountName, deviceId);
}

/**
 * Policy invariant (ADR 0005 & docs/plans/chat-management.md §7):
 * Checks whether a workspace or project requires Passkeys for approvals (`passkey_approval_policy` table).
 * When enabled, `chat` (`chat-code`) approvals are refused.
 */
const PASSKEY_REQUIRED_WORKSPACE_SCOPE = "*";

export function passkeyRequiredForApprovals(store: Store, repo: string | null): boolean {
  const workspaceVal = store.handle
    .prepare("SELECT required FROM passkey_approval_policy WHERE scope = ?")
    .get(PASSKEY_REQUIRED_WORKSPACE_SCOPE)?.["required"];
  if (Number(workspaceVal) === 1) return true;
  if (repo !== null) {
    const projectVal = store.handle
      .prepare("SELECT required FROM passkey_approval_policy WHERE scope = ?")
      .get(repo)?.["required"];
    if (Number(projectVal) === 1) return true;
  }
  return false;
}

export function setPasskeyRequiredForApprovals(store: Store, enabled: boolean, repo?: string): void {
  const scope = repo ?? PASSKEY_REQUIRED_WORKSPACE_SCOPE;
  const existing = store.handle
    .prepare("SELECT window_minutes FROM passkey_approval_policy WHERE scope = ?")
    .get(scope);
  const windowMinutes = existing !== undefined
    ? (parsePasskeyWindowMinutes(Number(existing["window_minutes"])) ?? DEFAULT_PASSKEY_WINDOW_MINUTES)
    : DEFAULT_PASSKEY_WINDOW_MINUTES;
  if (enabled) {
    store.handle
      .prepare("INSERT INTO passkey_approval_policy (scope, required, window_minutes) VALUES (?, 1, ?) ON CONFLICT(scope) DO UPDATE SET required = 1")
      .run(scope, windowMinutes);
  } else if (scope === PASSKEY_REQUIRED_WORKSPACE_SCOPE && existing !== undefined) {
    store.handle.prepare("UPDATE passkey_approval_policy SET required = 0 WHERE scope = ?").run(scope);
  } else {
    store.handle.prepare("DELETE FROM passkey_approval_policy WHERE scope = ?").run(scope);
  }
}

/**
 * Workspace-level Passkey freshness window for routine phone approvals (`0` = every time, `15` = 15 min,
 * `60` = 1 hour default).
 */
export function passkeyApprovalWindowMinutes(store: Store): PasskeyWindowMinutes {
  const row = store.handle
    .prepare("SELECT window_minutes FROM passkey_approval_policy WHERE scope = ?")
    .get(PASSKEY_REQUIRED_WORKSPACE_SCOPE);
  if (row === undefined) return DEFAULT_PASSKEY_WINDOW_MINUTES;
  return parsePasskeyWindowMinutes(Number(row["window_minutes"])) ?? 0;
}

/** Sets the Workspace approvals window; returns what it was. Callers end open windows (`clearPasskeyLeases`). */
export function setPasskeyApprovalWindowMinutes(store: Store, minutes: PasskeyWindowMinutes): PasskeyWindowMinutes {
  const before = passkeyApprovalWindowMinutes(store);
  store.handle
    .prepare(`
      INSERT INTO passkey_approval_policy (scope, required, window_minutes)
      VALUES (?, 0, ?)
      ON CONFLICT(scope) DO UPDATE SET window_minutes = excluded.window_minutes
    `)
    .run(PASSKEY_REQUIRED_WORKSPACE_SCOPE, minutes);
  return before;
}

// ---- Each phone's own approvals setting (v193, owner decision 2026-11-29) ---------------------------------------------

/** A phone's approvals setting: its own (chosen at setup, changed on the phone or the Mac), or the workspace's window
 * for a pairing from before v193 (never loosened by the upgrade). `minutes` 0: a live passkey every time. */
export function phoneApprovalPolicyOf(store: Store, deviceId: string): { minutes: number; source: "phone" | "workspace" } {
  const row = store.handle.prepare("SELECT window_minutes FROM phone_approval_policy WHERE device_id = ?").get(deviceId);
  if (row !== undefined) {
    const minutes = Number(row["window_minutes"]);
    if (isPhoneApprovalWindow(minutes)) return { minutes, source: "phone" };
    return { minutes: 0, source: "phone" };
  }
  return { minutes: passkeyApprovalWindowMinutes(store), source: "workspace" };
}

/** How long this phone's approvals stay unlocked after a passkey (minutes; 0: every time). */
export function deviceApprovalWindowMinutes(store: Store, deviceId: string): number {
  return phoneApprovalPolicyOf(store, deviceId).minutes;
}

/**
 * Sets a phone's approvals setting, inside the caller's transaction. A looser one than it has now (a longer window, or
 * a window instead of every time) is the caller's to prove first (a live passkey from the phone, or the person's
 * password on the Mac); a tighter one needs nothing. Any change ends the phone's open window, so a looser setting only
 * applies from the next passkey. Recorded in the ledger (who, which phone, from what to what, from where).
 */
export function setPhoneApprovalPolicy(store: Store, input: { deviceId: string; minutes: PhoneApprovalWindow; by: string; via: "pairing" | "phone" | "mac"; now: Date }): { from: number; to: number } {
  const before = phoneApprovalPolicyOf(store, input.deviceId);
  const after = { minutes: input.minutes, source: "phone" as const };
  store.handle.prepare(`INSERT INTO phone_approval_policy (device_id, window_minutes, updated_at, updated_by, updated_via) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(device_id) DO UPDATE SET window_minutes = excluded.window_minutes, updated_at = excluded.updated_at, updated_by = excluded.updated_by, updated_via = excluded.updated_via`)
    .run(input.deviceId, input.minutes, input.now.toISOString(), input.by, input.via);
  store.recordAction({ at: input.now.toISOString(), actor: input.by, repo: null, taskId: null, runId: null, action: PHONE_APPROVALS_CHANGED, outcome: `${policyWords(before)} → ${policyWords(after)}`,
    source: "policy", detail: `device ${input.deviceId.slice(0, 40)} · ${input.via}` });
  clearPasskeyLeases(store, undefined, input.deviceId);
  return { from: before.minutes, to: input.minutes };
}

/** The ledger act a phone's approvals setting change writes. */
const PHONE_APPROVALS_CHANGED = "phone approvals changed";

/** Whether a phone's own setting of `to` minutes asks less often than the policy it has now (Codex final #3): any window
 * instead of every time; a longer window; or the same minutes made renewable (a pairing from before v193 has a fixed
 * window, its own setting renews by use). Asking every time is never looser. */
export function loosens(from: { minutes: number; source: "phone" | "workspace" }, to: number): boolean {
  if (to <= 0) return false;
  return from.minutes <= 0 || to > from.minutes || from.source !== "phone";
}

/** A policy in the ledger's words: "every time", "fixed 15 min" (the workspace's), "renewable 60 min" (the phone's). */
function policyWords(policy: { minutes: number; source: "phone" | "workspace" }): string {
  if (policy.minutes <= 0) return "every time";
  return `${policy.source === "phone" ? "renewable" : "fixed"} ${policy.minutes} min`;
}

function leaseEnd(lease: PasskeyLease, minutes: number): number {
  const span = Math.min(minutes, lease.signedMinutes ?? minutes) * 60_000;
  const last = lease.renewedAtMs ?? lease.provedAtMs;
  const hard = lease.session ? Math.min(span, 3_600_000) : Math.min(span * 2, 12 * 3_600_000);
  return Math.min(lease.provedAtMs + hard, last + (lease.session ? Math.min(span, 900_000) : span),
    lease.background ?? Infinity, lease.disconnected ?? Infinity);
}

export function phoneActivity(store: Store, p: { deviceId: string; accountName: string }, now: Date,
  event: "background" | "foreground" | "touch" | "connected" | "disconnected", grace = 120_000) {
  const lease = standingPasskeyLease(store, p.deviceId, p.accountName, now);
  if (event === "background" || event === "disconnected") {
    registry(SECRET_READS, store).delete(leaseKey(p.deviceId, p.accountName));
    hosts.get(store)?.locked(p.accountName, p.deviceId);
  }
  if (!lease) return;
  const stored = registry(LEASES, store).get(leaseKey(p.deviceId, p.accountName))!;
  if (event === "background" || event === "disconnected") {
    stored[event] ??= now.getTime() + grace;
  }
  if (event === "foreground") delete stored.background;
  if (event === "connected" || event === "foreground") delete stored.disconnected;
  if (event === "touch" && lease.session && !lease.background && !lease.disconnected && now.getTime() - (lease.touched ?? -Infinity) >= 60_000) {
    stored.touched = now.getTime();
    stored.renewedAtMs = now.getTime();
  }
}

export function renewPasskeyLease(store: Store, input: { deviceId: string; accountName: string; now: Date; id: string }): void {
  const lease = activePasskeyLease(store, input.deviceId, input.accountName, input.now);
  if (!lease || lease.id !== input.id) return;
  if (!lease.session && phoneApprovalPolicyOf(store, input.deviceId).source !== "phone") return;
  registry(LEASES, store).get(leaseKey(input.deviceId, input.accountName))!.renewedAtMs = input.now.getTime();
}

/** How a phone's approvals setting reads ("Ask every time", "Ask once an hour"). */
export function phoneApprovalWords(minutes: number): string {
  if (minutes <= 0) return "Ask every time";
  if (minutes === 60) return "Ask once an hour";
  if (minutes === 480) return "Ask once every 8 hours";
  return `Ask once every ${minutes} minutes`;
}
