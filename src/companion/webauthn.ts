/**
 * Local WebAuthn (ES256 / P-256) verifier and canonical challenge builder for ADR 0005
 * (`docs/adr/0005-passkey-phone-approvals.md`). Zero external dependencies: uses Node's built-in `node:crypto` only.
 *
 * Security invariants enforced here:
 * - `rpId = "toolroll.dev"` and `origin = "https://toolroll.dev"` (configurable only for tests/forks).
 * - Unique 32-byte `user.id` per `(workspaceId, accountName)` so pairing multiple Macs never overwrites passkeys in
 *   iCloud Keychain: `SHA-256("toolroll-passkey-user-v1\0" || utf8(workspaceId) || "\0" || utf8(accountName))`.
 * - Registration requires `webauthn.create`, constant-time challenge match, `origin`, `rpIdHash`, `UP=1`, `UV=1`,
 *   `AT=1`, and an on-curve P-256 COSE public key (`kty: 2, alg: -7, crv: 1`).
 * - Assertion requires `webauthn.get`, constant-time challenge match (`base64url(SHA-256(canonicalActionChallenge))`),
 *   `origin`, `rpIdHash`, `UP=1` AND `UV=1`, constant-time `userHandle` match, valid ECDSA-SHA256 signature over
 *   `authData || SHA-256(clientDataJSON)`, and `signCount` policy (`0 -> 0` accepted for synced passkeys; otherwise
 *   strictly increasing `newSignCount > storedSignCount`).
 */

import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify as cryptoVerify } from "node:crypto";

export const PASSKEY_RP_ID = "toolroll.dev";
export const PASSKEY_RP_NAME = "Toolroll";
export const PASSKEY_ORIGIN = "https://toolroll.dev";
export const PASSKEY_CHALLENGE_TTL_MS = 120_000;

/** ASN.1 SubjectPublicKeyInfo prefix for uncompressed NIST P-256 public key (`0x04 || x || y`). */
const P256_SPKI_PREFIX = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d030107034200", "hex");
const P256_P = BigInt("0xffffffff00000001000000000000000000000000ffffffffffffffffffffffff");
const P256_B = BigInt("0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604b");

export type PasskeyVerb = "approve" | "accept" | "land" | "ship" | "unlock" | "resume" | "policy" | "update" | "flow" | "terminal";

/** Toolroll's own update acts that a paired operator phone confirms with a fresh passkey assertion. */
export type UpdatePasskeyAction = "start" | "cancel" | "rollback";

export interface WebAuthnRegistrationPayload {
  credentialId?: string;
  clientDataJSON: string; // base64url
  attestationObject: string; // base64url
}

export interface WebAuthnAssertionPayload {
  credentialId: string; // base64url
  clientDataJSON: string; // base64url
  authenticatorData: string; // base64url
  signature: string; // base64url (DER ECDSA)
  userHandle: string; // base64url
}

export type VerifiedRegistration =
  | {
    ok: true;
    credentialId: string;
    publicKeySpki: string;
    signCount: number;
    be: boolean;
    bs: boolean;
  }
  | { ok: false; code: string; message: string };

export type VerifiedAssertion =
  | {
    ok: true;
    credentialId: string;
    newSignCount: number;
    be: boolean;
    bs: boolean;
  }
  | { ok: false; code: string; message: string };

export function sha256(data: Buffer | string): Buffer {
  return createHash("sha256").update(data).digest();
}

export function randomChallenge32(): string {
  return randomBytes(32).toString("base64url");
}

/** Deterministic sorted-key JSON encoding for canonical challenge payloads and idempotency request hashes. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter(k => obj[k] !== undefined).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

/** ADR 0005 unique 32-byte opaque user.id per (workspaceId, accountName). */
export function derivePasskeyUserHandle(workspaceId: string, accountName: string): Buffer {
  return sha256(Buffer.concat([
    Buffer.from("toolroll-passkey-user-v1\0", "utf8"),
    Buffer.from(workspaceId, "utf8"),
    Buffer.from("\0", "utf8"),
    Buffer.from(accountName, "utf8"),
  ]));
}

export type RepairPreview = { tier: string; clear: boolean; provider: string; model?: string };

export type RuleBinding = {
  verb: "policy"; action: "routing"; project: string; title: string; digest: string;
  role: "accept" | "keep"; model: string; terms: string;
};

export type VerbChallengeBinding =
  | { verb: "terminal"; action: "access"; scopeDigest: string }
  | RuleBinding
  | { verb: "terminal"; action: "control" | "start-and-control"; operation: string; terminal: string; scopeDigest: string }
  | { verb: "approve"; taskId: string; sawDigest: string }
  /** `destination`: only when publishing, the exact place the pull request opens (null: publishing isn't set up). */
  | { verb: "accept"; taskId: string; runId: number | null; receiptDigest: string; noteHash: string; publish: boolean; destination?: PublishDestination | null }
  | { verb: "land"; taskId: string; planKey: string; into: string | null; undo: boolean }
  /** `githubRepo` and `base`: the repository and the base branch the pull request targets on GitHub, read fresh. */
  | { verb: "ship"; runId: number; taskId: string; prNumber: number; headSha: string; method: string; anyway: boolean; githubRepo: string; base: string }
  /** Unlock routine approvals on this phone for `minutes` (the account and device are bound by the challenge row). */
  | { verb: "unlock"; minutes: number; coverage?: 1; idleMinutes?: 15; hardMinutes?: number }
  | { verb: "policy"; action: "secret"; digest: string }
  | { verb: "policy"; action: "phone"; digest: string }
  /** Start one agent's own sign-in on this computer. */
  | { verb: "policy"; action: "agent-sign-in"; provider: "codex" | "claude" }
  /** Lift exactly one stop (task-control.ts resumeBindingOf): the task, its stopped attempt, and that stop as it stands. */
  | { verb: "resume"; taskId: string; runId: number; stopRequestedAt: string; stopSettledAt: string }
  | { verb: "policy"; action: "commands"; project: string; title: string; inherit: boolean; on: boolean }
  /** Change the exact Fast settings shown to this owner. */
  | { verb: "policy"; action: "fast"; on: boolean; digest: string }
  /** Loosen this phone's approvals setting to exactly `minutes` (the device and account are bound by the challenge row). */
  | { verb: "policy"; minutes: number }
  /** Switch the installation's owner mode from secure to fast (plan-v2 §Slice B #2). */
  | { verb: "policy"; ownerMode: "fast" }
  | { verb: "policy"; action: "models"; project: string; title: string; digest: string; role: string; provider: string | null; model: string | null; effort?: string; repairFollowed: RepairPreview[] }
  // A single-use challenge, covered by a change session except for protected waivers.
  | { verb: "flow"; action: "task.archive" | "task.scope" | "finding.close"; taskId: string; sawDigest: string; exception: boolean }
  | { verb: "flow"; action: "task-reply" | "release-hold" | "check-stop"; taskId: string; runId: number | null; target: number; sawDigest: string; noteHash: string }
  /** A workflow card decided from a paired iPhone (companion/flow-card.ts): the card exactly as shown (`sawDigest`, which
   * covers its visit), the decision, and the note and any edited draft by hash.
   * `title` and `flowName` are shown in the confirmation only. */
  | { verb: "flow"; action: "workflow"; review?: string; stamp: string; operation: string; proposal: number; project: string; revision: number; sawDigest: string; title: string }
  | { verb: "flow"; action: "decide"; flowId: number; cardId: number; title: string; flowName: string; sawDigest: string; decision: "approve" | "send-back"; noteHash: string; draftHash: string }
  /** A "Person chooses" zone answered from a paired iPhone: the visit it was sent on, the option by place and words, or a
   * reply (choice null) by hash. */
  | { verb: "flow"; action: "choose"; flowId: number; cardId: number; title: string; flowName: string; sawDigest: string; entry: number; choice: number | null; label: string | null; noteHash: string }
  /** Toolroll's own update (A51 exact-attempt binding): always a fresh single-use assertion, never a lease. */
  | {
    verb: "update";
    action: UpdatePasskeyAction;
    escalate: boolean;
    attemptId: string | null;
    from: string;
    to: string;
    when: "now" | "when-idle" | "at" | null;
    at: string | null;
  };

/** An Accept's note as both sides bind it: trimmed, and empty means none. */
export function normalizeAcceptNote(note: unknown): string | null {
  return typeof note === "string" && note.trim().length > 0 ? note.trim() : null;
}

/** Where a published result's pull request opens: the publication grant's material terms (the GitHub repository, the
 * remote pushed to, the base branch, the branch prefix and draft), the ones owePullRequest acts on. */
export type PublishDestination = { githubRepo: string; remote: string; base: string; headPrefix: string; draft: boolean };

function publishDestinationOf(grant: PublishDestination | null): PublishDestination | null {
  return grant === null ? null : { githubRepo: grant.githubRepo, remote: grant.remote, base: grant.base, headPrefix: grant.headPrefix, draft: grant.draft };
}

/** The destination a result's pull request would open on now: its run's project grant, as owePullRequest reads it
 * (publish.ts publicationGrantOf). */
export function publishDestinationForRun(store: { getRun(id: number): { taskRef: number } | null; refById(id: number): { repo: string | null } | null;
  publicationGrantFor(repo: string): PublishDestination | null }, runId: number): PublishDestination | null {
  const run = store.getRun(runId);
  const repo = run === null ? null : store.refById(run.taskRef)?.repo ?? null;
  return publishDestinationOf(repo === null ? null : store.publicationGrantFor(repo));
}

/** THE Accept binding, used by both challenge issuance and the domain gate: an omitted run is the receipt's own run,
 * and the note is normalized before hashing, so the same request always binds the same bytes. Publishing also binds
 * its destination as the grant stands now (`destination`, read by each side from the project's live grant), so a
 * publish never opens a pull request anywhere but where the person was shown. */
export function acceptBindingOf(input: { taskId: string; runId: number | null; receiptDigest: string; note: unknown; publish: boolean; destination?: PublishDestination | null | undefined },
  receiptRunId: number): Extract<VerbChallengeBinding, { verb: "accept" }> {
  return {
    verb: "accept",
    taskId: input.taskId,
    runId: input.runId ?? receiptRunId,
    receiptDigest: input.receiptDigest,
    noteHash: sha256(normalizeAcceptNote(input.note) ?? "").toString("hex"),
    publish: input.publish,
    ...(input.publish ? { destination: input.destination ?? null } : {}),
  };
}

/**
 * Builds the canonical verb-specific challenge payload and its SHA-256 base64url digest.
 * Distinct per verb so an assertion for one verb can never replay against another.
 */
export function buildActionChallenge(input: {
  workspaceId: string;
  recoveryGeneration: string;
  accountName: string;
  deviceId: string;
  binding: VerbChallengeBinding;
  nonce?: string;
}): { challenge: string; canonicalPayload: string; bindingJson: string; wording: string } {
  const nonce = input.nonce ?? randomChallenge32();
  const payload = {
    v: 1,
    verb: input.binding.verb,
    workspaceId: input.workspaceId,
    recoveryGeneration: input.recoveryGeneration,
    accountName: input.accountName,
    deviceId: input.deviceId,
    binding: input.binding,
    nonce,
  };
  const canonicalPayload = canonicalJson(payload);
  const challenge = sha256(canonicalPayload).toString("base64url");
  const bindingJson = canonicalJson(input.binding);
  const wording = wordingForBinding(input.binding);
  return { challenge, canonicalPayload, bindingJson, wording };
}

function wordingForBinding(binding: VerbChallengeBinding): string {
  switch (binding.verb) {
    case "approve":
      return `Approve task ${binding.taskId} plan (${binding.sawDigest.slice(0, 12)})`;
    case "accept":
      return `Accept task ${binding.taskId} result (${binding.receiptDigest.slice(0, 12)})${binding.publish ? ` and open pull request${binding.destination == null ? "" : ` on ${binding.destination.githubRepo} into ${binding.destination.base}`}` : ""}`;
    case "land":
      return `${binding.undo ? "Undo landing" : "Land"} task ${binding.taskId} (${binding.planKey})`;
    case "ship":
      return `Merge PR #${binding.prNumber} into ${binding.base} for task ${binding.taskId} at ${binding.headSha.slice(0, 10)} (${binding.method})`;
    case "unlock":
      return `Unlock approvals for ${minutesWords(binding.minutes)}`;
    case "resume":
      return `Resume task ${binding.taskId} from attempt #${binding.runId}`;
    case "policy":
      if ("action" in binding) {
        if (binding.action === "phone") return "Confirm this change on your iPhone";
        if (binding.action === "secret") return "Confirm this secret request";
        if (binding.action === "agent-sign-in") return `Sign in to ${binding.provider === "claude" ? "Claude" : "Codex"}`;
        if (binding.action === "commands") return `${binding.title}: ${binding.inherit ? "use the default and show" : "show"} commands and output for new runs`;
        if (binding.action === "routing") return `Turn on this rule for ${binding.title}\n${binding.terms}`;
        if (binding.action === "fast") return binding.on ? "Turn on Fast approvals" : "Restore previous approval settings";
        const choice = binding.provider === null
          ? `${binding.title}: reset ${binding.role} to defaults`
          : `${binding.title}: use ${binding.provider} · ${binding.model} for ${binding.role}`;
        const effort = binding.effort === "xhigh" ? "Extra high" : binding.effort;
        return [effort ? choice + " · Effort: " + effort.charAt(0).toUpperCase() + effort.slice(1) : choice, ...binding.repairFollowed.map(row =>
          `${row.tier === "strong" ? "Strong" : "Routine"} repair: ${row.clear ? "reset to" : "use"} ${row.provider} · ${row.model ?? "default"}`)].join("\n");
      }
      return "ownerMode" in binding
        ? "Switch Toolroll to Fast mode"
        : `Change approvals on this iPhone (${binding.minutes} minutes)`;
    case "terminal": return binding.action === "access" ? "Change terminal access for this phone" : (binding.action === "control" ? "Take control of " : "Start shell ") + binding.terminal;
    case "flow":
      if (binding.action === "task.archive") return `Archive ${binding.taskId}`;
      if (binding.action === "task.scope") return `Edit request for ${binding.taskId}`;
      if (binding.action === "finding.close") return `Close ${binding.exception ? "protected " : ""}finding on ${binding.taskId}`;
      if (binding.action === "task-reply") return `Answer question #${binding.target} on ${binding.taskId}, build #${binding.runId}`;
      if (binding.action === "check-stop") return `Check that build #${binding.target} stopped for ${binding.taskId}`;
      if (binding.action === "release-hold") return `Release hold #${binding.target} on ${binding.taskId}`;
      if (binding.action === "workflow") return binding.title;
      if (binding.action === "decide") {
        return binding.decision === "approve" ? `Approve “${binding.title}” in ${binding.flowName}` : `Send back “${binding.title}” in ${binding.flowName}`;
      }
      if (binding.action !== "choose") throw new Error("Unknown action");
      return binding.label === null ? `Reply to “${binding.title}” in ${binding.flowName}` : `Choose “${binding.label}” for “${binding.title}” in ${binding.flowName}`;
    case "update":
      if (binding.action === "cancel") return `Cancel Toolroll update to ${binding.to}`;
      if (binding.action === "rollback") return `Roll back Toolroll from ${binding.from} to ${binding.to}`;
      if (binding.when === "when-idle") return `Update Toolroll from ${binding.from} to ${binding.to} when idle`;
      if (binding.when === "at") return `Schedule Toolroll update from ${binding.from} to ${binding.to} at ${binding.at ?? "03:00"}`;
      return `Update Toolroll from ${binding.from} to ${binding.to} now`;
  }
}

/** The status fields needed to derive and verify an `update` passkey binding against live update state on disk. */
export interface UpdateBindingStatus {
  id: string | null;
  /** Exact journal UUID currently saved on disk (even if older than FINISHED_SHOWN_MS), or null if no journal exists. */
  latestJournalId: string | null;
  current: string;
  state: string;
  from: string;
  to: string | null;
  rollbackTo: string | null;
  /** Exact completed update journal UUID that rollback would restore from, or null/undefined when unavailable. */
  rollbackAttemptId?: string | null | undefined;
  cancellable: boolean;
  canEscalateNow: boolean;
  running: boolean;
}

const UPDATE_VERSION_RE = /^\d+\.\d+\.\d+$/;
const UPDATE_HH_MM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * Derives the exact `update` passkey binding from live status and request params, or returns why it cannot be bound.
 * Shared by `approval.challenge` and `update.{start,cancel,rollback}.v1` so challenge issuance and execution check
 * the exact same fields (including exact `attemptId`) against fresh status on disk.
 */
export function updateBindingForStatus(
  status: UpdateBindingStatus,
  action: UpdatePasskeyAction,
  params: Record<string, unknown>,
): { ok: true; binding: Extract<VerbChallengeBinding, { verb: "update" }> } | { ok: false; code: "invalid_params" | "stale"; message: string } {
  const expectedFrom = action === "rollback" ? status.current : status.from;
  const fromParam = params["from"];
  if (fromParam !== undefined && fromParam !== null) {
    if (typeof fromParam !== "string" || fromParam.length === 0) {
      return { ok: false, code: "invalid_params", message: "from must be a version string." };
    }
    if (fromParam !== expectedFrom) {
      return { ok: false, code: "stale", message: "Toolroll version changed. Refresh and try again." };
    }
  }
  const reqToRaw = params["version"] ?? params["to"];
  let reqTo: string | null = null;
  if (reqToRaw !== undefined && reqToRaw !== null) {
    if (typeof reqToRaw !== "string" || !UPDATE_VERSION_RE.test(reqToRaw)) {
      return { ok: false, code: "invalid_params", message: "version must be a release version (x.y.z)." };
    }
    reqTo = reqToRaw;
  }

  const hasAttemptParam = Object.prototype.hasOwnProperty.call(params, "attemptId") && params["attemptId"] !== undefined;
  const attemptParamRaw = params["attemptId"];
  if (hasAttemptParam && attemptParamRaw !== null && (typeof attemptParamRaw !== "string" || attemptParamRaw.length === 0)) {
    return { ok: false, code: "invalid_params", message: "attemptId must be a non-empty string or null." };
  }
  const attemptParam = hasAttemptParam ? (attemptParamRaw as string | null) : undefined;

  if (action === "start") {
    const whenRaw = params["when"] === undefined || params["when"] === null ? "now" : params["when"];
    if (whenRaw !== "now" && whenRaw !== "when-idle" && whenRaw !== "at") {
      return { ok: false, code: "invalid_params", message: "when must be now, when-idle, or at." };
    }
    let at: string | null = null;
    if (whenRaw === "at") {
      const atRaw = params["at"] === undefined || params["at"] === null ? "03:00" : params["at"];
      if (typeof atRaw !== "string" || !UPDATE_HH_MM_RE.test(atRaw)) {
        return { ok: false, code: "invalid_params", message: "at must be a local time like 03:00." };
      }
      at = atRaw;
    } else if (params["at"] !== undefined && params["at"] !== null) {
      return { ok: false, code: "invalid_params", message: "at is only valid when scheduling an update." };
    }

    const escalate = params["escalate"] === true || (status.canEscalateNow && whenRaw === "now");
    if (escalate) {
      if (!status.canEscalateNow || status.to === null || status.id === null || status.id === "" || whenRaw !== "now") {
        return { ok: false, code: "stale", message: "No waiting update can be started now. Refresh to check the current state." };
      }
      if (hasAttemptParam && attemptParam !== status.id) {
        return { ok: false, code: "stale", message: "That update attempt is no longer active. Refresh and try again." };
      }
      if (reqTo !== null && reqTo !== status.to) {
        return { ok: false, code: "stale", message: "Update target changed. Refresh and try again." };
      }
      return {
        ok: true,
        binding: { verb: "update", action: "start", escalate: true, attemptId: status.id, from: status.from, to: status.to, when: "now", at: null },
      };
    }

    if (
      status.state === "downloading" ||
      status.state === "restarting" ||
      status.state === "waiting-for-idle" ||
      status.state === "scheduled" ||
      status.state === "needs-attention"
    ) {
      return { ok: false, code: "stale", message: "An update is already under way. Refresh to check its current state." };
    }
    if (hasAttemptParam && attemptParam !== status.id && attemptParam !== status.latestJournalId) {
      return { ok: false, code: "stale", message: "Update state changed since you looked. Refresh and try again." };
    }
    if (status.to !== null && reqTo !== null && reqTo !== status.to) {
      return { ok: false, code: "stale", message: "The available Toolroll version changed. Refresh and try again." };
    }
    const to = reqTo ?? status.to;
    if (to === null) {
      return { ok: false, code: "stale", message: `Toolroll ${status.from} is already up to date.` };
    }
    return {
      ok: true,
      binding: { verb: "update", action: "start", escalate: false, attemptId: status.latestJournalId, from: status.from, to, when: whenRaw, at },
    };
  }

  if (action === "cancel") {
    if (!status.cancellable || status.to === null || status.id === null || status.id === "") {
      return { ok: false, code: "stale", message: "This update can no longer be cancelled. Refresh to check its current state." };
    }
    if (hasAttemptParam && attemptParam !== status.id) {
      return { ok: false, code: "stale", message: "That update attempt is no longer active. Refresh and try again." };
    }
    if (reqTo !== null && reqTo !== status.to) {
      return { ok: false, code: "stale", message: "Update target changed. Refresh and try again." };
    }
    return {
      ok: true,
      binding: { verb: "update", action: "cancel", escalate: false, attemptId: status.id, from: status.from, to: status.to, when: null, at: null },
    };
  }

  // rollback
  const rollbackAttemptId = status.rollbackAttemptId ?? null;
  if (status.rollbackTo === null || rollbackAttemptId === null || status.running || status.current === status.rollbackTo) {
    return { ok: false, code: "stale", message: "No previous Toolroll version is available to roll back to." };
  }
  if (hasAttemptParam && attemptParam !== rollbackAttemptId) {
    return { ok: false, code: "stale", message: "That completed update is no longer the rollback target. Refresh and try again." };
  }
  if (reqTo !== null && reqTo !== status.rollbackTo) {
    return { ok: false, code: "stale", message: "Rollback target changed. Refresh and try again." };
  }
  return {
    ok: true,
    binding: { verb: "update", action: "rollback", escalate: false, attemptId: rollbackAttemptId, from: status.current, to: status.rollbackTo, when: null, at: null },
  };
}

export function minutesWords(minutes: number): string {
  return minutes === 60 ? "1 hour" : minutes === 1 ? "1 minute" : `${minutes} minutes`;
}

/**
 * Structured ADR 0005 proof detail JSON (compatible with `scope.ts:proofDetailOf`, which reads `v`, `at`, `digest`).
 * Kept well under `store.recordAction`'s 300-character detail cap at production lengths (64-hex digests, 20-character
 * device ids). Paired actions record device standing without claiming a WebAuthn assertion.
 */
export function passkeyProofDetail(input: {
  at: Date;
  provedAtMs?: number;
  generation: number;
  digest: string;
  verb: PasskeyVerb;
  credentialId: string;
  pairedDeviceId: string;
  be: boolean;
  bs: boolean;
}): string {
  if (input.credentialId === "paired-device") return JSON.stringify({
    v: 1, at: input.at.toISOString(), generation: input.generation, digest: input.digest,
    verb: input.verb, dev: input.pairedDeviceId.slice(0, 40),
  });
  return JSON.stringify({
    v: 1,
    at: input.at.toISOString(),
    ...(input.provedAtMs === undefined ? {} : { provedAt: new Date(input.provedAtMs).toISOString() }),
    generation: input.generation,
    digest: input.digest,
    verb: input.verb,
    cred: sha256(input.credentialId).toString("hex").slice(0, 16),
    dev: input.pairedDeviceId.slice(0, 40),
    be: input.be,
    bs: input.bs,
  });
}

function constantTimeStringEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function decodeBase64UrlStrict(raw: unknown): Buffer | null {
  if (typeof raw !== "string" || raw.length === 0 || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  return Buffer.from(raw, "base64url");
}

function bytesToBigInt(buf: Buffer): bigint {
  let out = 0n;
  for (const byte of buf) out = (out << 8n) | BigInt(byte);
  return out;
}

function isOnP256Curve(xBuf: Buffer, yBuf: Buffer): boolean {
  if (xBuf.length !== 32 || yBuf.length !== 32) return false;
  const x = bytesToBigInt(xBuf);
  const y = bytesToBigInt(yBuf);
  if (x <= 0n || x >= P256_P || y <= 0n || y >= P256_P) return false;
  const lhs = (y * y) % P256_P;
  const rhs = (((x * x) % P256_P) * x - 3n * x + P256_B) % P256_P;
  const normalizedRhs = rhs < 0n ? rhs + P256_P : rhs;
  return lhs === normalizedRhs;
}

/** Encodes raw 32-byte (x, y) P-256 coordinates as SubjectPublicKeyInfo DER and checks Node crypto parses it. */
function p256CoordsToSpkiDer(x: Buffer, y: Buffer): Buffer | null {
  if (!isOnP256Curve(x, y)) return null;
  const spki = Buffer.concat([P256_SPKI_PREFIX, Buffer.from([0x04]), x, y]);
  try {
    const key = createPublicKey({ key: spki, format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ec") return null;
    return spki;
  } catch {
    return null;
  }
}

// ---- Minimal Strict CBOR Decoder (for WebAuthn attestationObject & COSE_Key) ---------------------------------------

export type CborValue = number | string | Buffer | boolean | null | CborValue[] | Map<number | string, CborValue>;

function decodeCborItem(buf: Buffer, offset: number, depth: number): { value: CborValue; next: number } {
  if (depth > 8 || offset >= buf.length) throw new Error("cbor_bounds");
  const initial = buf[offset++]!;
  const major = initial >> 5;
  const ai = initial & 0x1f;

  let arg = 0;
  if (ai < 24) {
    arg = ai;
  } else if (ai === 24) {
    if (offset + 1 > buf.length) throw new Error("cbor_eof");
    arg = buf[offset++]!;
  } else if (ai === 25) {
    if (offset + 2 > buf.length) throw new Error("cbor_eof");
    arg = buf.readUInt16BE(offset);
    offset += 2;
  } else if (ai === 26) {
    if (offset + 4 > buf.length) throw new Error("cbor_eof");
    arg = buf.readUInt32BE(offset);
    offset += 4;
  } else {
    // Indefinite length (31) or 64-bit integers are not needed for WebAuthn COSE P-256 keys/attestation.
    throw new Error("cbor_unsupported");
  }

  switch (major) {
    case 0:
      return { value: arg, next: offset };
    case 1:
      return { value: -1 - arg, next: offset };
    case 2: {
      if (offset + arg > buf.length) throw new Error("cbor_eof");
      return { value: Buffer.from(buf.subarray(offset, offset + arg)), next: offset + arg };
    }
    case 3: {
      if (offset + arg > buf.length) throw new Error("cbor_eof");
      return { value: buf.subarray(offset, offset + arg).toString("utf8"), next: offset + arg };
    }
    case 4: {
      if (arg > 256) throw new Error("cbor_limit");
      const arr: CborValue[] = [];
      for (let i = 0; i < arg; i++) {
        const item = decodeCborItem(buf, offset, depth + 1);
        arr.push(item.value);
        offset = item.next;
      }
      return { value: arr, next: offset };
    }
    case 5: {
      if (arg > 256) throw new Error("cbor_limit");
      const map = new Map<number | string, CborValue>();
      for (let i = 0; i < arg; i++) {
        const k = decodeCborItem(buf, offset, depth + 1);
        if (typeof k.value !== "number" && typeof k.value !== "string") throw new Error("cbor_key_type");
        const v = decodeCborItem(buf, k.next, depth + 1);
        map.set(k.value, v.value);
        offset = v.next;
      }
      return { value: map, next: offset };
    }
    case 7:
      if (ai === 20) return { value: false, next: offset };
      if (ai === 21) return { value: true, next: offset };
      if (ai === 22) return { value: null, next: offset };
      throw new Error("cbor_simple");
    default:
      throw new Error("cbor_major");
  }
}

function parseClientData(rawB64: unknown): { ok: true; raw: Buffer; type: string; challenge: string; origin: string } | { ok: false; code: string; message: string } {
  const raw = decodeBase64UrlStrict(rawB64);
  if (raw === null || raw.length > 8_192) return { ok: false, code: "invalid_client_data", message: "Invalid WebAuthn clientDataJSON." };
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
  } catch {
    return { ok: false, code: "invalid_client_data", message: "WebAuthn clientDataJSON is not valid JSON." };
  }
  if (parsed === null || typeof parsed !== "object" || typeof parsed["type"] !== "string" || typeof parsed["challenge"] !== "string" || typeof parsed["origin"] !== "string") {
    return { ok: false, code: "invalid_client_data", message: "WebAuthn clientDataJSON is missing required fields." };
  }
  return { ok: true, raw, type: parsed["type"], challenge: parsed["challenge"], origin: parsed["origin"] };
}

export function verifyRegistrationResponse(input: {
  payload: WebAuthnRegistrationPayload;
  expectedChallenge: string;
  rpId?: string;
  expectedOrigin?: string;
}): VerifiedRegistration {
  const rpId = input.rpId ?? PASSKEY_RP_ID;
  const expectedOrigin = input.expectedOrigin ?? PASSKEY_ORIGIN;
  const client = parseClientData(input.payload.clientDataJSON);
  if (!client.ok) return client;
  if (client.type !== "webauthn.create") {
    return { ok: false, code: "invalid_type", message: "Expected webauthn.create clientData type." };
  }
  if (!constantTimeStringEqual(client.challenge, input.expectedChallenge)) {
    return { ok: false, code: "challenge_mismatch", message: "Registration challenge does not match." };
  }
  if (client.origin !== expectedOrigin) {
    return { ok: false, code: "origin_mismatch", message: `Passkey origin must be ${expectedOrigin}.` };
  }

  const attRaw = decodeBase64UrlStrict(input.payload.attestationObject);
  if (attRaw === null || attRaw.length > 16_384) {
    return { ok: false, code: "invalid_attestation", message: "Invalid WebAuthn attestationObject." };
  }
  let attObj: CborValue;
  try {
    const decoded = decodeCborItem(attRaw, 0, 0);
    if (decoded.next !== attRaw.length) return { ok: false, code: "invalid_attestation", message: "Trailing bytes in attestationObject." };
    attObj = decoded.value;
  } catch {
    return { ok: false, code: "invalid_attestation", message: "Could not decode WebAuthn attestationObject CBOR." };
  }
  if (!(attObj instanceof Map)) return { ok: false, code: "invalid_attestation", message: "attestationObject must be a CBOR map." };
  const authData = attObj.get("authData");
  if (!Buffer.isBuffer(authData) || authData.length < 55) {
    return { ok: false, code: "invalid_auth_data", message: "Authenticator data is missing or truncated." };
  }

  const expectedRpHash = sha256(rpId);
  if (!timingSafeEqual(authData.subarray(0, 32), expectedRpHash)) {
    return { ok: false, code: "rp_id_mismatch", message: "Passkey rpIdHash does not match toolroll.dev." };
  }
  const flags = authData[32]!;
  const up = (flags & 0x01) !== 0;
  const uv = (flags & 0x04) !== 0;
  const be = (flags & 0x08) !== 0;
  const bs = (flags & 0x10) !== 0;
  const at = (flags & 0x40) !== 0;
  const ed = (flags & 0x80) !== 0;
  if (!up) return { ok: false, code: "user_presence_required", message: "Passkey registration requires user presence (UP=1)." };
  if (!uv) return { ok: false, code: "user_verification_required", message: "Passkey registration requires user verification (UV=1)." };
  if (!at) return { ok: false, code: "attested_credential_missing", message: "Passkey registration requires attested credential data (AT=1)." };

  const signCount = authData.readUInt32BE(33);
  const credIdLen = authData.readUInt16BE(53);
  if (credIdLen === 0 || credIdLen > 1023 || 55 + credIdLen >= authData.length) {
    return { ok: false, code: "invalid_credential_id", message: "Invalid passkey credentialId length." };
  }
  const credentialIdBuf = authData.subarray(55, 55 + credIdLen);
  const credentialId = credentialIdBuf.toString("base64url");
  if (input.payload.credentialId !== undefined && !constantTimeStringEqual(input.payload.credentialId, credentialId)) {
    return { ok: false, code: "credential_id_mismatch", message: "Credential ID does not match attested authData." };
  }

  let coseKey: CborValue;
  let coseEnd: number;
  try {
    const decoded = decodeCborItem(authData, 55 + credIdLen, 0);
    coseKey = decoded.value;
    coseEnd = decoded.next;
  } catch {
    return { ok: false, code: "invalid_cose_key", message: "Could not decode COSE public key." };
  }
  if (!ed && coseEnd !== authData.length) {
    return { ok: false, code: "invalid_auth_data", message: "Unexpected trailing bytes in authData." };
  }
  if (!(coseKey instanceof Map)) {
    return { ok: false, code: "invalid_cose_key", message: "COSE public key must be a CBOR map." };
  }
  const kty = coseKey.get(1);
  const alg = coseKey.get(3);
  const crv = coseKey.get(-1);
  const x = coseKey.get(-2);
  const y = coseKey.get(-3);
  if (kty !== 2 || alg !== -7 || crv !== 1 || !Buffer.isBuffer(x) || !Buffer.isBuffer(y)) {
    return { ok: false, code: "unsupported_algorithm", message: "Only ES256 (P-256) passkeys are supported." };
  }
  const spki = p256CoordsToSpkiDer(x, y);
  if (spki === null) {
    return { ok: false, code: "invalid_public_key", message: "Passkey public key is not a valid point on P-256." };
  }

  return {
    ok: true,
    credentialId,
    publicKeySpki: spki.toString("base64url"),
    signCount,
    be,
    bs,
  };
}

export function verifyAssertionResponse(input: {
  payload: WebAuthnAssertionPayload;
  expectedChallenge: string;
  expectedUserHandle: Buffer;
  storedPublicKeySpki: string;
  storedSignCount: number;
  rpId?: string;
  expectedOrigin?: string;
}): VerifiedAssertion {
  const rpId = input.rpId ?? PASSKEY_RP_ID;
  const expectedOrigin = input.expectedOrigin ?? PASSKEY_ORIGIN;
  const client = parseClientData(input.payload.clientDataJSON);
  if (!client.ok) return client;
  if (client.type !== "webauthn.get") {
    return { ok: false, code: "invalid_type", message: "Expected webauthn.get clientData type." };
  }
  if (!constantTimeStringEqual(client.challenge, input.expectedChallenge)) {
    return { ok: false, code: "challenge_mismatch", message: "Assertion challenge does not match." };
  }
  if (client.origin !== expectedOrigin) {
    return { ok: false, code: "origin_mismatch", message: `Passkey origin must be ${expectedOrigin}.` };
  }

  const authData = decodeBase64UrlStrict(input.payload.authenticatorData);
  const signature = decodeBase64UrlStrict(input.payload.signature);
  const userHandle = decodeBase64UrlStrict(input.payload.userHandle);
  if (authData === null || authData.length < 37 || authData.length > 8_192) {
    return { ok: false, code: "invalid_auth_data", message: "Invalid authenticatorData." };
  }
  if (signature === null || signature.length === 0 || signature.length > 256) {
    return { ok: false, code: "invalid_signature", message: "Invalid WebAuthn signature." };
  }
  if (userHandle === null || userHandle.length !== input.expectedUserHandle.length || !timingSafeEqual(userHandle, input.expectedUserHandle)) {
    return { ok: false, code: "user_handle_mismatch", message: "Passkey userHandle does not match this Workspace account." };
  }

  const expectedRpHash = sha256(rpId);
  if (!timingSafeEqual(authData.subarray(0, 32), expectedRpHash)) {
    return { ok: false, code: "rp_id_mismatch", message: "Passkey rpIdHash does not match toolroll.dev." };
  }
  const flags = authData[32]!;
  const up = (flags & 0x01) !== 0;
  const uv = (flags & 0x04) !== 0;
  const be = (flags & 0x08) !== 0;
  const bs = (flags & 0x10) !== 0;
  if (!up) return { ok: false, code: "user_presence_required", message: "Passkey approval requires user presence (UP=1)." };
  if (!uv) return { ok: false, code: "user_verification_required", message: "Passkey approval requires user verification (UV=1)." };

  const newSignCount = authData.readUInt32BE(33);
  // ADR 0005 signCount policy: accept 0 -> 0 (standard for Apple synced passkeys); otherwise require strictly increasing.
  if (!(input.storedSignCount === 0 && newSignCount === 0) && newSignCount <= input.storedSignCount) {
    return { ok: false, code: "sign_count_regression", message: "Passkey signCount did not advance." };
  }

  let publicKey;
  try {
    publicKey = createPublicKey({ key: Buffer.from(input.storedPublicKeySpki, "base64url"), format: "der", type: "spki" });
  } catch {
    return { ok: false, code: "invalid_public_key", message: "Stored passkey public key is unreadable." };
  }

  const signedData = Buffer.concat([authData, sha256(client.raw)]);
  const validSig = cryptoVerify("sha256", signedData, publicKey, signature);
  if (!validSig) {
    return { ok: false, code: "signature_invalid", message: "Passkey signature verification failed." };
  }

  return {
    ok: true,
    credentialId: input.payload.credentialId,
    newSignCount,
    be,
    bs,
  };
}
