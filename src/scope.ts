import { onRollback } from "./asked-first.js";
import { approvalFormDigest, type PlanBinding } from "./approval-fingerprint.js";
import { resultRowsOf } from "./sqlite-telemetry.js";
// The rubric's vocabulary loads before anything that reaches the plan contract (see contracts/acceptance-terms.ts).
export { ACCEPTANCE_LIMITS, EVIDENCE_KINDS, type EvidenceKind } from "./contracts/acceptance-terms.js";
import { termDigest, type ComputerUseTerm } from "./computer-use/term.js";
import { directChatShipSealAllowed, flexibleCandidateChangeRefusal, laptopShipSealAllowed } from "./agent-thread/guards.js";
import { cardShowsScope, cardTermsDigest } from "./chat-terms.js";
import { mintSecret } from "./secret-mint.js";
import { ownerModeSetting } from "./owner-mode.js";
import { sessionStandsIn } from "./install-mode.js";
import { agentOnlyChange } from "./agent-change-check.js";
import { passwordlessOn } from "./passwordless.js";
import { routeChangeProblem } from "./route-change-check.js";
import { issueImported, keepAgentWords } from "./task-source.js";
import { currentPasswordSource, passwordGuardOf, provenPasswordAccount } from "./sign-in-guard.js";
import { validateScopeText } from "./task-text.js";
import { contractChangesOf } from "./contract-changes.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { currentLocalOwner, LOCAL_PASSWORD_ACTS, localModeOn, localOwnerInFlight, localOwnerRefusal, localOwnerStandsNow, type LocalOwnerAct, type LocalTransport } from "./local-owner.js";
import { projectAuthority } from "./project-access.js";
import { activeRemote, remoteWords } from "./remote-run.js";
import { claimActor, currentActor, validAccountName } from "./actor.js";
import { parseGrokToken, parseLeadToken } from "./api-tokens.js";
import { isAcpProfile, isAcpProvider, type AcpProviderId } from "./acp-agents.js";
import { levelOfProfile } from "./policy.js";
import { canonicalJson } from "./canonical-json.js";
import { checkPasskeyAction, consumePasskeyAction, deviceApprovalWindowMinutes, mintPairedDeviceApprovalWitness, passkeyRequiredForApprovals, usesPasskeyLease, verifyPasskeyLease, type ConsumedPasskeyApproval, type PasskeyActionProof, type PasskeyChecked, type PasskeyGateResult } from "./companion/passkey-gate.js";
import { passkeyProofDetail } from "./companion/webauthn.js";
export { isAcpProfile };
/**
 * What a task is allowed to become, agreed before anything builds it.
 *
 * The gap this closes is the one an operator notices immediately and a
 * scheduler never does: a task called "fix the payouts flow" is a sentence, and
 * an agent handed it at 3am will decide for itself what that means. It might
 * mean a two-line guard. It might mean rewriting the billing model. Nobody
 * agreed to the second one, and by morning it is a diff.
 *
 * So a scope is written down, and a human opts in to it, and the builder will
 * not run on a task where that has not happened. Not a code review after the
 * fact — an agreement about the goal, before the work.
 *
 * **Approval binds to the words that were approved.** The record keeps a digest
 * of the scope text, and approval stores the digest it saw. Rewriting the scope
 * afterwards does not carry the approval with it; the digests stop matching and
 * the task is unapproved again. Without that, "approved" would mean "was
 * approved once, in some form" — which is exactly the loophole an agent editing
 * its own brief would walk through.
 *
 * The scope is deliberately three plain fields rather than a template. What is
 * the goal, what is explicitly not in it, and which paths it expects to touch.
 * An operator reading that at a glance can tell whether they agree, and that
 * glance is the whole safety property.
 */

import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { networkFromValue, type NetworkProfile } from "./egress.js";
import { isWritesMode, type WritesMode } from "./writes-mode.js";
import { isCheckAccess, type CheckAccess } from "./check-access.js";
import { MAX_MACH_LOOKUP, MAX_READ_DENY, validMachLookup, validReadDeny } from "./legacy-access.js";
import { z } from "zod";
import { type EvidenceKind } from "./contracts/acceptance-terms.js";
import { parseContract } from "./contracts/contract.js";
import { readAcceptance, readScopeTerms, storedRubricSchema, type AcceptanceCriterion, type AcceptanceProblem, type ScopeTerms } from "./contracts/scope.js";
import type { Store, Mutation, VerifyCommand } from "./store.js";
import { taskArchived, taskCancelled } from "./task-archive.js";
import { releaseCiHoldOf, releaseCiHoldWords } from "./release-ci-hold.js";
import { releaseApprovalRefusal } from "./release-refusal.js";
import type { QualityMode } from "./quality.js";
import type { AuthMode } from "./keys.js";
import { isEffortLevel, type EffortLevel } from "./contracts/provider.js";
import type { ProviderId } from "./provider.js";
import {
  exactModelId,
  legOf,
  routeDigestOf,
  routeFromJson,
  routeJsonProblem,
  type PhaseRoute,
  type RiskLevel,
} from "./phase-routing.js";

/** Same shape as a runner's credential, for the same reasons. */
function mintToken(): string {
  return mintSecret(32);
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * A person's chosen password gets a real KDF. Bare sha256 is fine for the
 * minted 256-bit tokens — nothing brute-forces that space — but a password a
 * human picked lives in a much smaller one, so it is salted and stretched
 * (scrypt), and the stored string names its own scheme so both generations
 * of credential verify side by side.
 */
export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, 32).toString("hex");
  return `scrypt$${salt}$${hash}`;
}

/** Verify a presented secret against a stored hash of either scheme. */
export function verifyCredential(stored: string, presented: string): boolean {
  // v100: an account that signs in only with the identity provider has no password to match.
  if (stored.startsWith("sso-only$")) return false;
  if (stored.startsWith("scrypt$")) {
    const [, salt, hex] = stored.split("$");
    if (salt === undefined || hex === undefined) return false;
    const known = Buffer.from(hex, "hex");
    const candidate = scryptSync(presented, salt, 32);
    return known.length === candidate.length && timingSafeEqual(known, candidate);
  }
  return sameDigest(stored, hashToken(presented));
}

function sameDigest(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The execution profile (Parity II foundations, findings 1/2/13/14/22):
 * WHAT RUNS, bound into what the operator signs. A discriminated union —
 * each variant asserts only what its provider actually supports, with the
 * EFFECTIVE constants the argv will carry, never aspirations. The model
 * is always an exact string and always emitted on the argv: nothing in an
 * approved profile is left for later resolution to decide (ruling 10).
 * providerVersion and resolvedFrom are PROVENANCE and live outside these
 * shapes (finding 20) — they never enter a digest.
 */
export const CLAUDE_LIMITS = {
  // The activity watchdog is the real safety rail. Keep a very high turn
  // breaker only for a pathological loop; ordinary long-horizon work should
  // finish, checkpoint, or park long before it can reach this number.
  maxTurns: 1_000,
  repairMaxTurns: 4,
  timeoutSeconds: 1_200,
  repairTimeoutSeconds: 300,
} as const;
export const CODEX_SHAPED_LIMITS = {
  timeoutSeconds: 1200,
  repairTimeoutSeconds: 300,
} as const;
export const GEMINI_LIMITS = {
  timeoutSeconds: 1200,
  repairTimeoutSeconds: 300,
} as const;
/** Pi: one no-progress window per attempt, as Codex has. */
export const PI_LIMITS = {
  timeoutSeconds: 1200,
  repairTimeoutSeconds: 300,
} as const;
/** An ACP agent runs under two clocks at once: the whole attempt, and silence (no line from the agent). Silence finds a
 * stuck one; the whole-attempt clock is only for one that never ends. At an hour it stopped builds still at work. */
export const ACP_LIMITS = {
  timeoutSeconds: 6 * 3600,
  idleTimeoutSeconds: 900,
  repairTimeoutSeconds: 900,
  repairIdleTimeoutSeconds: 300,
} as const;

export type ClaudeProfile = {
  provider: "claude";
  /** The exact model string the argv carries. Never empty, never "default". */
  model: string;
  /** Claude's real argv semantic. `auto` is the safe unattended posture:
   * Claude's classifier allows routine project work and stops risky acts.
   * `acceptEdits` remains readable for approvals created before auto mode;
   * bypass is still a separate, explicitly signed escalation. */
  permissionArgv: "auto" | "acceptEdits" | "bypassPermissions";
  maxTurns: number;
  repairMaxTurns: number;
  timeoutSeconds: number;
  /** Absent on legacy approvals, where timeoutSeconds remains an absolute
   * wall clock. New approvals bind an activity watchdog instead. */
  timeoutKind?: "idle";
  repairTimeoutSeconds: number;
  /** Exact model for repairs, or the stable literal "inherit" (= the
   * build model, which is itself exact). */
  repairModel: string;
  /** Sealed native reasoning/thinking effort for builds (absent on legacy approvals). */
  effort?: EffortLevel;
  /** Sealed native reasoning/thinking effort for protocol repairs (absent on legacy approvals). */
  repairEffort?: EffortLevel;
  /** Sealed Claude alwaysThinkingEnabled setting (absent when not explicitly sealed). */
  alwaysThinking?: boolean;
  /** What the build may reach (egress.ts), resolved when the scope was written; absent on approvals sealed before
   * network policies, which run narrowed (egress.ts legacyNetwork). */
  network?: NetworkProfile;
  /** Where the build may write (writes-mode.ts), resolved when the scope was written; absent on approvals sealed before
   * write allowlists, which keep writing anywhere their fence allows. */
  writes?: WritesMode;
  /** How far its checks reach beyond the check fence (check-access.ts), sealed when wider than sandboxed; absent: sandboxed. */
  checkAccess?: Exclude<CheckAccess, "sandboxed">;
  /** The fence policy it was sealed under (agent-fence.ts FencePolicy): 2 from 0.9.70 (the home folder read as in
   * Anthropic's sandbox runtime, less `readDeny`); absent on approvals sealed before, which keep v1's home denies. */
  fencePolicy?: 2 | 3;
  /** What its builds and checks may not read (project-sandbox.ts), sealed when the project lists any. */
  readDeny?: string[];
  /** macOS services its builds may also reach (project-sandbox.ts), sealed when the project lists any. */
  machLookup?: string[];
};

export type CodexShapedProfile = {
  provider: "codex" | "openrouter";
  model: string;
  /** Codex's real constraint surface. Full access is rendered with the
   * CLI's combined --dangerously-bypass-approvals-and-sandbox switch; the
   * value here records the resulting sandbox posture in the signed profile. */
  sandboxMode: "workspace-write" | "danger-full-access";
  /** The tool has no argv turn limit. New approvals use an inactivity
   * watchdog; legacy approvals retain their signed wall-clock bound. */
  maxTurns: "unsupported";
  repairMaxTurns: "unsupported";
  timeoutSeconds: number;
  timeoutKind?: "idle";
  repairTimeoutSeconds: number;
  repairModel: string;
  effort?: EffortLevel;
  repairEffort?: EffortLevel;
  network?: NetworkProfile;
  /** Where the build may write (writes-mode.ts), resolved when the scope was written; absent on approvals sealed before
   * write allowlists, which keep writing anywhere their fence allows. */
  writes?: WritesMode;
  /** How far its checks reach beyond the check fence (check-access.ts), sealed when wider than sandboxed; absent: sandboxed. */
  checkAccess?: Exclude<CheckAccess, "sandboxed">;
  /** The fence policy it was sealed under (agent-fence.ts FencePolicy): 2 from 0.9.70 (the home folder read as in
   * Anthropic's sandbox runtime, less `readDeny`); absent on approvals sealed before, which keep v1's home denies. */
  fencePolicy?: 2 | 3;
  /** What its builds and checks may not read (project-sandbox.ts), sealed when the project lists any. */
  readDeny?: string[];
  /** macOS services its builds may also reach (project-sandbox.ts), sealed when the project lists any. */
  machLookup?: string[];
};

export type GeminiProfile = {
  provider: "gemini";
  model: string;
  /** Gemini's real dial (`--approval-mode`): auto_edit auto-approves edit
   * tools only (the acceptEdits parallel); yolo auto-approves everything
   * and files only where claude files bypassPermissions. `default` and
   * `plan` are not profile values — headless `default` just fails tools,
   * and `plan` is read-only while the protocol requires workspace writes. */
  approvalArgv: "auto_edit" | "yolo";
  /** No argv turn bound exists (v0.57.0 audit); new approvals use an
   * inactivity watchdog, while legacy approvals keep their signed clock. */
  maxTurns: "unsupported";
  repairMaxTurns: "unsupported";
  timeoutSeconds: number;
  timeoutKind?: "idle";
  repairTimeoutSeconds: number;
  repairModel: string;
  effort?: EffortLevel;
  repairEffort?: EffortLevel;
  network?: NetworkProfile;
  /** Where the build may write (writes-mode.ts), resolved when the scope was written; absent on approvals sealed before
   * write allowlists, which keep writing anywhere their fence allows. */
  writes?: WritesMode;
  /** How far its checks reach beyond the check fence (check-access.ts), sealed when wider than sandboxed; absent: sandboxed. */
  checkAccess?: Exclude<CheckAccess, "sandboxed">;
  /** The fence policy it was sealed under (agent-fence.ts FencePolicy): 2 from 0.9.70 (the home folder read as in
   * Anthropic's sandbox runtime, less `readDeny`); absent on approvals sealed before, which keep v1's home denies. */
  fencePolicy?: 2 | 3;
  /** What its builds and checks may not read (project-sandbox.ts), sealed when the project lists any. */
  readDeny?: string[];
  /** macOS services its builds may also reach (project-sandbox.ts), sealed when the project lists any. */
  machLookup?: string[];
};

/**
 * An agent over the Agent Client Protocol (acp-agents.ts, docs/plans/acp-adapter.md).
 * Full access inside the OS fence is the only posture: nothing else could be
 * made true (an agent may run commands without asking). There is no turn
 * limit; both clocks bound every attempt, and a repair has its own pair.
 */
export type AcpProfile = {
  provider: AcpProviderId;
  /** Exact, and one the agent offered when it was checked. */
  model: string;
  permission: "full";
  maxTurns: "unsupported";
  repairMaxTurns: "unsupported";
  timeoutSeconds: number;
  idleTimeoutSeconds: number;
  repairTimeoutSeconds: number;
  repairIdleTimeoutSeconds: number;
  repairModel: string;
  effort?: EffortLevel;
  repairEffort?: EffortLevel;
  network?: NetworkProfile;
  /** Where the build may write (writes-mode.ts), resolved when the scope was written; absent on approvals sealed before
   * write allowlists, which keep writing anywhere their fence allows. */
  writes?: WritesMode;
  /** How far its checks reach beyond the check fence (check-access.ts), sealed when wider than sandboxed; absent: sandboxed. */
  checkAccess?: Exclude<CheckAccess, "sandboxed">;
  /** The fence policy it was sealed under (agent-fence.ts FencePolicy): 2 from 0.9.70 (the home folder read as in
   * Anthropic's sandbox runtime, less `readDeny`); absent on approvals sealed before, which keep v1's home denies. */
  fencePolicy?: 2 | 3;
  /** What its builds and checks may not read (project-sandbox.ts), sealed when the project lists any. */
  readDeny?: string[];
  /** macOS services its builds may also reach (project-sandbox.ts), sealed when the project lists any. */
  machLookup?: string[];
};

/**
 * Pi (docs/every-agent-plan.md step 6). Pi has no permission prompts of its own: it runs commands without asking, so
 * full access inside the OS fence is its only posture, as an ACP agent's is. One no-progress clock bounds an attempt,
 * as Codex's does, and there is no turn limit.
 */
export type PiProfile = {
  provider: "pi";
  /** Exact, as `provider/model` (pi-build.ts): which of Pi's sign-ins pays is read from the provider part. */
  model: string;
  permission: "full";
  maxTurns: "unsupported";
  repairMaxTurns: "unsupported";
  timeoutSeconds: number;
  timeoutKind?: "idle";
  repairTimeoutSeconds: number;
  repairModel: string;
  effort?: EffortLevel;
  repairEffort?: EffortLevel;
  network?: NetworkProfile;
  /** Where the build may write (writes-mode.ts), resolved when the scope was written. */
  writes?: WritesMode;
  /** How far its checks reach beyond the check fence (check-access.ts), sealed when wider than sandboxed; absent: sandboxed. */
  checkAccess?: Exclude<CheckAccess, "sandboxed">;
  /** The fence policy it was sealed under (agent-fence.ts FencePolicy). */
  fencePolicy?: 2 | 3;
  /** What its builds and checks may not read (project-sandbox.ts), sealed when the project lists any. */
  readDeny?: string[];
  /** macOS services its builds may also reach (project-sandbox.ts), sealed when the project lists any. */
  machLookup?: string[];
};

export type ExecutionProfile = ClaudeProfile | CodexShapedProfile | GeminiProfile | AcpProfile | PiProfile;

/** Whether a profile's clock is a no-progress window (an ACP profile has both clocks; its overall one is a deadline). */
export function idleClock(profile: ExecutionProfile): boolean {
  return !isAcpProfile(profile) && profile.timeoutKind === "idle";
}

/**
 * The watchdogs an attempt runs under, from its sealed profile and the overall bound the caller resolved: an ACP
 * profile gets both clocks at once (the deadline and its silence window — a repair its own pair); the others one,
 * a no-progress window when the profile says idle, else a deadline.
 */
export function watchdogsOf(profile: ExecutionProfile, timeoutMs: number, repair = false): { timeoutMs?: number; idleTimeoutMs?: number } {
  if (isAcpProfile(profile)) return { timeoutMs, idleTimeoutMs: (repair ? profile.repairIdleTimeoutSeconds : profile.idleTimeoutSeconds) * 1000 };
  return profile.timeoutKind === "idle" ? { idleTimeoutMs: timeoutMs } : { timeoutMs };
}

/** The durable unattended permission choices exposed by the console. The
 * provider-specific argv is still what gets sealed into an approval; this
 * small cross-provider type is only the operator-facing policy. */
export type UnattendedPermissionMode = "auto" | "bypassPermissions";

export const PROFILE_DIGEST_VERSION = 2;

/** The stored snapshot bytes: version embedded IN the snapshot (finding 17). */
export function canonicalProfileJson(profile: ExecutionProfile): string {
  return canonicalJson({ digestVersion: PROFILE_DIGEST_VERSION, profile });
}

/** sha256 over a domain-separated canonical encoding, truncated to the
 * same 128 bits every other safety digest here uses (finding 21). */
export function profileDigestOf(profile: ExecutionProfile): string {
  return createHash("sha256")
    .update(`standing-orders:profile:${canonicalProfileJson(profile)}`, "utf8")
    .digest("hex")
    .slice(0, 32);
}

// ---- fallback chains (fallback.ts, docs/plans/fallback-chains.md) ----------
// Version 1 is history (v30-v114): an old approval still decodes and its digest
// still re-derives, so old tasks verify and render, and it holds no authority.
// Version 2 is what filing writes now: only it dispatches.
export const CHAIN_DIGEST_VERSION = 1;
export const LIVE_CHAIN_VERSION = 2;

/** One entry of an approved fallback chain: the WHOLE execution profile
 * (so a claude->codex switch cannot inherit one provider's repair config)
 * and the auth mode it runs under. Order is authority. */
export type ChainEntry = {
  profile: ExecutionProfile;
  authMode: "subscription" | "api-key";
};

/** The stored snapshot bytes for a chain: the version rides IN the
 * snapshot, exactly like a single profile's. */
export function canonicalChainJson(entries: readonly ChainEntry[], version: number = CHAIN_DIGEST_VERSION): string {
  return canonicalJson({ digestVersion: version, chain: entries });
}

/** sha256 over a domain-separated canonical chain encoding — a DIFFERENT
 * domain from a single profile ("standing-orders:chain:" vs
 * ":profile:"), so a chain digest can never collide with a profile
 * digest, truncated to the same 128 bits. */
export function chainDigestOf(entries: readonly ChainEntry[], version: number = CHAIN_DIGEST_VERSION): string {
  return createHash("sha256")
    .update(`standing-orders:chain:v${version}:${canonicalChainJson(entries, version)}`, "utf8")
    .digest("hex")
    .slice(0, 32);
}

/** Strict re-hydration of a stored chain — every entry proved through the
 * single-profile rehydrator; anything unexpected is null. */
export function chainFromJson(json: string | null, version: number = CHAIN_DIGEST_VERSION): ChainEntry[] | null {
  if (json === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object") return null;
  const wrapper = parsed as { digestVersion?: unknown; chain?: unknown };
  if (wrapper.digestVersion !== version) return null;
  // Exact keys on the wrapper and on every entry (v48 integrity): a
  // snapshot carrying anything this code never writes is not one it wrote.
  if (!exactKeys(wrapper, ["digestVersion", "chain"], [])) return null;
  if (!Array.isArray(wrapper.chain) || wrapper.chain.length === 0 || wrapper.chain.length > 4) return null;
  const entries: ChainEntry[] = [];
  const seen = new Set<string>();
  for (const raw of wrapper.chain) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
    const e = raw as { profile?: unknown; authMode?: unknown };
    if (!exactKeys(e, ["profile", "authMode"], [])) return null;
    // A malformed auth mode is a malformed entry — never a default.
    if (e.authMode !== "subscription" && e.authMode !== "api-key") return null;
    if (e.profile === null || typeof e.profile !== "object" || Array.isArray(e.profile)) return null;
    // The profile rehydrates through the SAME strict path, wrapped as its
    // own canonical snapshot so profileFromJson can prove it — and the
    // canonical bytes must be the stored bytes' own keys (canonicalJson
    // drops nothing, so an extra key survives into the strict parse).
    const profile = profileFromJson(canonicalProfileJson(e.profile as ExecutionProfile));
    if (profile === null) return null;
    // Duplicate exact entries are rejected (open q i): the key is the
    // profile digest + auth mode.
    const key = `${profileDigestOf(profile)}:${e.authMode}`;
    if (seen.has(key)) return null;
    seen.add(key);
    entries.push({ profile, authMode: e.authMode });
  }
  return entries;
}

/**
 * THE STRICT RAW TERMS READ (raw authority repair): the stored columns of
 * a scope or a standing order, proved EXACTLY — a JSON list is a list of
 * strings and nothing else, a rubric is a list of whole criteria carrying
 * exactly the keys this code writes and parsing with zero problems, a
 * budget is a safe integer or null. Nothing is filtered, defaulted, or
 * coerced on the way to an authority: the words say what is wrong, and
 * the caller refuses.
 */
export function exactStringList(value: unknown, what: string): { ok: true; list: string[] } | { ok: false; problem: string } {
  if (typeof value !== "string") return { ok: false, problem: `${what} is not stored as text` };
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return { ok: false, problem: `${what} is not valid JSON` };
  }
  if (!Array.isArray(parsed)) return { ok: false, problem: `${what} is not a JSON list` };
  if (!parsed.every(one => typeof one === "string")) return { ok: false, problem: `${what} carries an entry that is not a string` };
  return { ok: true, list: parsed as string[] };
}

export function exactAcceptance(value: unknown): { ok: true; criteria: AcceptanceCriterion[] } | { ok: false; problem: string } {
  if (value === null || value === undefined) return { ok: true, criteria: [] };
  if (typeof value !== "string") return { ok: false, problem: "the rubric is not stored as text" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return { ok: false, problem: "the rubric is not valid JSON" };
  }
  if (!Array.isArray(parsed)) return { ok: false, problem: "the rubric is not a JSON list" };
  // Stored, a criterion carries exactly the keys this code writes: the saved rubric schema is strict about them.
  const strict = parseContract(z.object({ acceptance: storedRubricSchema }), { acceptance: parsed });
  for (const issue of strict.ok ? [] : strict.issues) {
    const entry = /^acceptance\[(\d+)\]$/.exec(issue.path);
    if (entry === null) continue;
    if (issue.kind === "wrong-type" || issue.kind === "required") return { ok: false, problem: `rubric entry ${Number(entry[1]) + 1} is not an object` };
    if (issue.kind === "unknown-key") return { ok: false, problem: `rubric entry ${Number(entry[1]) + 1} carries a key this code never writes` };
  }
  const read = readAcceptance(parsed);
  if (read.problems.length > 0) return { ok: false, problem: `the rubric does not parse: ${read.problems.map(one => one.message).join("; ")}` };
  return { ok: true, criteria: read.criteria };
}

export function exactSafeIntegerOrNull(value: unknown, what: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return `${what} is not a safe integer`;
  return null;
}

/**
 * The longest clock a snapshot may bind, in seconds: a JavaScript timer
 * holds at most 2^31 − 1 milliseconds, and a bound past that fires at
 * once instead of never — a "timeout" that is not one. Every stored
 * clock is proved against this before it is believed (v48 integrity).
 */
export const MAX_TIMER_SECONDS = Math.floor(2_147_483_647 / 1000);

/** A positive integer the platform can represent exactly. */
export function safePositiveInteger(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0;
}

/** A positive whole number of seconds a timer can actually wait. */
export function timerSafeSeconds(v: unknown): v is number {
  return safePositiveInteger(v) && v <= MAX_TIMER_SECONDS;
}

/**
 * Whether an object carries exactly the named keys: every required key
 * present, only optional keys otherwise, nothing unknown. Stored snapshots
 * are proved this way so a key this code never writes is a refusal, never
 * an ignorable extra.
 */
export function exactKeys(value: object, required: readonly string[], optional: readonly string[]): boolean {
  const keys = Object.keys(value);
  if (required.some(key => !keys.includes(key))) return false;
  return keys.every(key => required.includes(key) || optional.includes(key));
}

/** The permission word each non-ACP provider's sealed profile carries, and the values it may hold. */
const SHAPED_PERMISSIONS: Readonly<Record<string, readonly [string, readonly string[]]>> = {
  claude: ["permissionArgv", ["auto", "acceptEdits", "bypassPermissions"]],
  codex: ["sandboxMode", ["workspace-write", "danger-full-access"]],
  openrouter: ["sandboxMode", ["workspace-write", "danger-full-access"]],
  gemini: ["approvalArgv", ["auto_edit", "yolo"]],
  pi: ["permission", ["full"]],
};

/** Strict re-hydration of a stored snapshot — every field type-proved;
 * anything unexpected is null, never a guess. */
export function profileFromJson(json: string | null): ExecutionProfile | null {
  if (json === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object") return null;
  const wrapper = parsed as { digestVersion?: unknown; profile?: unknown };
  if (wrapper.digestVersion !== PROFILE_DIGEST_VERSION) return null;
  // EXACT KEYS (v48 integrity): the wrapper carries the version and the
  // profile and nothing else, and the profile carries exactly its
  // provider's fields — a snapshot with a key this code never writes was
  // not written by this code and rehydrates as nothing, never as "the
  // known part of it".
  if (!exactKeys(wrapper, ["digestVersion", "profile"], [])) return null;
  const p = wrapper.profile as Record<string, unknown> | null | undefined;
  if (p === null || p === undefined || typeof p !== "object" || Array.isArray(p)) return null;
  // STRICT fields (v48 authority repair): a model is an exact id (the same shape every
  // provider argv accepts), a repair model is `inherit` or an exact id, a
  // turn bound is a positive SAFE integer, and a clock is a positive whole
  // number of seconds a timer can actually hold — a snapshot carrying
  // anything else (a negative turn count, a fractional second, a model
  // that is not an id, a clock past what setTimeout can wait) was not
  // written by this code and rehydrates as nothing.
  const str = (v: unknown): v is string => exactModelId(v);
  const repairRef = (v: unknown): v is string => v === "inherit" || exactModelId(v);
  const num = (v: unknown): v is number => safePositiveInteger(v);
  const clock = (v: unknown): v is number => timerSafeSeconds(v);
  const PROVIDER_KEYS = ["provider", "model", "maxTurns", "repairMaxTurns", "timeoutSeconds", "repairTimeoutSeconds", "repairModel"] as const;
  // The network a scope was written with: present and exact, or absent (an approval from before network policies).
  const network = p["network"] === undefined ? undefined : networkFromValue(p["network"]);
  if (network === null) return null;
  const writes = p["writes"];
  if (writes !== undefined && !isWritesMode(writes)) return null;
  // Check access is sealed only when wider than sandboxed: an explicit "sandboxed", or any other word, is not this code's.
  const sealedAccess = p["checkAccess"];
  if (sealedAccess !== undefined && (sealedAccess === "sandboxed" || !isCheckAccess(sealedAccess))) return null;
  const checkAccess = sealedAccess as Exclude<CheckAccess, "sandboxed"> | undefined;
  // Sandbox parity (v133): the policy version is exactly 2 when present; the lists, when present, are non-empty, sorted,
  // distinct and valid (project-sandbox.ts), as only this code writes them.
  const policy = p["fencePolicy"];
  if (policy !== undefined && policy !== 2 && policy !== 3) return null;
  const sealedList = (key: string, valid: (one: string) => boolean, max: number): string[] | undefined | null => {
    const list = p[key];
    if (list === undefined) return undefined;
    return Array.isArray(list) && list.length > 0 && list.length <= max && list.every(one => typeof one === "string" && valid(one))
      && list.every((one, at) => at === 0 || list[at - 1] < one) ? [...list as string[]] : null;
  };
  const readDeny = sealedList("readDeny", validReadDeny, MAX_READ_DENY);
  const machLookup = sealedList("machLookup", validMachLookup, MAX_MACH_LOOKUP);
  if (readDeny === null || machLookup === null) return null;
  if (policy === 3 && (network?.mode !== "open" || network.loopback !== "any" || network.hosts.length ||
      writes !== "anywhere" || readDeny !== undefined || machLookup !== undefined)) return null;
  const effort = p["effort"];
  if (effort !== undefined && !isEffortLevel(effort)) return null;
  const repairEffort = p["repairEffort"];
  if (repairEffort !== undefined && !isEffortLevel(repairEffort)) return null;
  const alwaysThinking = p["alwaysThinking"];
  if (alwaysThinking !== undefined && (p["provider"] !== "claude" || typeof alwaysThinking !== "boolean")) return null;
  const withNetwork = { ...(network === undefined ? {} : { network }), ...(writes === undefined ? {} : { writes }), ...(checkAccess === undefined ? {} : { checkAccess }),
    ...(policy === undefined ? {} : { fencePolicy: policy as 2 | 3 }), ...(readDeny === undefined ? {} : { readDeny }), ...(machLookup === undefined ? {} : { machLookup }),
    ...(effort === undefined ? {} : { effort }), ...(repairEffort === undefined ? {} : { repairEffort }),
    ...(alwaysThinking === undefined ? {} : { alwaysThinking }) };
  // Claude, Codex-shaped and Gemini profiles differ only in their permission word and whether turns are bounded.
  const shaped = typeof p["provider"] === "string" && Object.hasOwn(SHAPED_PERMISSIONS, p["provider"]) ? SHAPED_PERMISSIONS[p["provider"]] : undefined;
  if (shaped !== undefined) {
    const [modeKey, modes] = shaped;
    const turns = p["provider"] === "claude" ? num(p["maxTurns"]) && num(p["repairMaxTurns"]) : p["maxTurns"] === "unsupported" && p["repairMaxTurns"] === "unsupported";
    const shapedOptional = ["timeoutKind", "network", "writes", "checkAccess", "fencePolicy", "readDeny", "machLookup", "effort", "repairEffort", ...(p["provider"] === "claude" ? ["alwaysThinking"] : [])];
    if (
      exactKeys(p, [...PROVIDER_KEYS, modeKey], shapedOptional) &&
      str(p["model"]) && modes.includes(p[modeKey] as string) && turns &&
      clock(p["timeoutSeconds"]) && (p["timeoutKind"] === undefined || p["timeoutKind"] === "idle") && clock(p["repairTimeoutSeconds"]) &&
      repairRef(p["repairModel"])
    ) {
      return {
        provider: p["provider"], model: p["model"], [modeKey]: p[modeKey], maxTurns: p["maxTurns"], repairMaxTurns: p["repairMaxTurns"],
        timeoutSeconds: p["timeoutSeconds"], ...(p["timeoutKind"] === "idle" ? { timeoutKind: "idle" as const } : {}),
        repairTimeoutSeconds: p["repairTimeoutSeconds"], repairModel: p["repairModel"], ...withNetwork,
      } as ExecutionProfile;
    }
    return null;
  }
  if (typeof p["provider"] === "string" && isAcpProvider(p["provider"])) {
    if (
      exactKeys(p, [...PROVIDER_KEYS, "permission", "idleTimeoutSeconds", "repairIdleTimeoutSeconds"], ["network", "writes", "checkAccess", "fencePolicy", "readDeny", "machLookup", "effort", "repairEffort"]) &&
      str(p["model"]) &&
      p["permission"] === "full" &&
      p["maxTurns"] === "unsupported" && p["repairMaxTurns"] === "unsupported" &&
      clock(p["timeoutSeconds"]) && clock(p["idleTimeoutSeconds"]) && clock(p["repairTimeoutSeconds"]) && clock(p["repairIdleTimeoutSeconds"]) &&
      repairRef(p["repairModel"])
    ) {
      return {
        provider: p["provider"],
        model: p["model"],
        permission: "full",
        maxTurns: "unsupported",
        repairMaxTurns: "unsupported",
        timeoutSeconds: p["timeoutSeconds"],
        idleTimeoutSeconds: p["idleTimeoutSeconds"],
        repairTimeoutSeconds: p["repairTimeoutSeconds"],
        repairIdleTimeoutSeconds: p["repairIdleTimeoutSeconds"],
        repairModel: p["repairModel"],
        ...withNetwork,
      };
    }
    return null;
  }
  return null;
}

// ---- acceptance rubric (v39, Acceptance Contract v2) -----------------------
//
// The rubric an operator signs alongside the goal: what a finished build has
// to answer, by exact id, with typed references to evidence the plane itself
// captured. Every prior digest-bound field (budgetMicrousd, profile, chain)
// is additive and digests identically when absent — the rubric follows the
// same rule, so grandfathering an approval sealed before this migration is
// structural, not a special case. What makes the rubric MANDATORY is not the
// digest (which stays permissive, exactly like every field before it) — it is
// every authoring road refusing to save an empty one going forward
// (`proposeGuarded` and its siblings in templates, schedules, the demo, mate
// proposals, and the planner). `propose` itself, the primitive every one of
// those calls, stays permissive so a scope already on file — approved or not,
// written before this code existed — is never retroactively invalidated.
export type { AcceptanceCriterion, AcceptanceProblem };

/**
 * Parse a rubric from already-JSON-parsed input (the planner's handoff, a
 * console form, a template or a schedule's terms): fail closed, every
 * problem reported at once, each naming its path — the acceptance contract
 * (contracts/scope.ts) reads it. An absent or empty `value` parses to `[]`
 * with no problems: whether that is ALLOWED is a question for the caller
 * (`propose` says yes; every authoring road says no), never for this parser.
 */
export function parseAcceptanceCriteria(value: unknown): { criteria: AcceptanceCriterion[]; problems: AcceptanceProblem[] } {
  const read = readAcceptance(value);
  // Keep the prose shape plan.ts's existing acceptanceLine consumes. Validation stays in the contract; only this
  // compatibility boundary formats messages. That mapping takes a field followed by a space, not a colon, and
  // evidence-array indices belong in the detail because it recognizes only the criterion's index.
  return {
    ...read,
    problems: read.problems.map(problem => ({
      ...problem,
      message: problem.message
        .replace(/^(acceptance\[\d+\]\.evidence)\[(\d+)\]: /, (_, path: string, index: string) => `${path} entry ${Number(index) + 1}: `)
        .replace(/^(acceptance(?:\[\d+\])?(?:\.[A-Za-z]+)?): /, "$1 "),
    })),
  };
}

/** The exact bytes a rubric's SIGNED terms reduce to for the digest: sorted
 * by id, `how` dropped (advisory, never signed), evidence kinds sorted so
 * two equivalent lists never digest differently. */
/**
 * The plain-text rubric encoding shared by every non-JSON authoring
 * surface — the console's rubric textarea (one line each) and the CLI's
 * `--acceptance` flag (one line per `;`-separated entry): one criterion
 * per line, shaped
 *
 *   [id:] statement | evidence,kinds [| how]
 *
 * `id` is optional — auto-numbered `c1`, `c2`, ... in encounter order when
 * every line omits it, so a person can write the rubric without inventing
 * ids by hand. This function never validates; it only turns text into the
 * same plain-object shape `parseAcceptanceCriteria` already validates, so
 * both entry points can never drift on what counts as a valid criterion.
 */
/** The one criterion a filing may carry when nobody has written the rubric
 * yet: the console's scout follow-ups file with it, and `--acceptance plan`
 * on the command line expands to it. A mode with planAuto sends such a
 * filing to the planner instead of building against it. */
export const PLACEHOLDER_RUBRIC_STATEMENT = "The operator has reviewed this follow-up and written a real rubric before approving it.";
export const PLACEHOLDER_RUBRIC: AcceptanceCriterion[] = [{ id: "c1", statement: PLACEHOLDER_RUBRIC_STATEMENT, how: null, evidence: ["manual-review"] }];
export function rubricIsPlaceholder(acceptance: readonly { statement: string; evidence: readonly string[] }[]): boolean {
  return acceptance.length === 1 && acceptance[0]!.statement === PLACEHOLDER_RUBRIC_STATEMENT &&
    acceptance[0]!.evidence.length === 1 && acceptance[0]!.evidence[0] === "manual-review";
}

/** Split a `--acceptance` rubric into criteria. Criteria are `;`-separated,
 * but a `;` inside a statement must not split it: every criterion ends with
 * its `|<evidence kinds>` part, so a segment with no `|` is the front of the
 * next one and is glued back on. The single word `plan` means the placeholder. */
export function splitAcceptanceRubric(text: string): string[] {
  if (text.trim().toLowerCase() === "plan") return [`${PLACEHOLDER_RUBRIC_STATEMENT}|manual-review`];
  const out: string[] = [];
  let pending = "";
  for (const segment of text.split(";")) {
    const joined = pending === "" ? segment : `${pending};${segment}`;
    if (joined.includes("|")) { out.push(joined); pending = ""; }
    else pending = joined;
  }
  if (pending.trim() !== "") out.push(pending);
  return out;
}

export const isCommitSha = (value: string): boolean => /^[0-9a-f]{40}$/.test(value);

export function acceptanceLinesToInput(lines: readonly string[]): unknown[] {
  const out: unknown[] = [];
  let auto = 1;
  for (const raw of lines) {
    const line = raw.trim();
    if (line === "") continue;
    const idMatch = /^([A-Za-z0-9_-]{1,40}):\s*(.*)$/.exec(line);
    const id = idMatch?.[1];
    const rest = idMatch ? (idMatch[2] ?? "") : line;
    const parts = rest.split("|").map(p => p.trim());
    const statement = parts[0] ?? "";
    const evidence = (parts[1] ?? "").split(",").map(k => k.trim()).filter(k => k !== "");
    const how = parts[2] !== undefined && parts[2] !== "" ? parts[2] : null;
    out.push({ id: id ?? `c${auto++}`, statement, evidence, how });
  }
  return out;
}

/** The inverse of `acceptanceLinesToInput`, for pre-filling an editor from
 * a stored rubric — round-trips through `parseAcceptanceCriteria` exactly. */
export function acceptanceToLines(criteria: readonly AcceptanceCriterion[]): string[] {
  return criteria.map(c => `${c.id}: ${c.statement} | ${c.evidence.join(",")}${c.how === null ? "" : ` | ${c.how}`}`);
}

export function canonicalAcceptance(criteria: readonly AcceptanceCriterion[]): { id: string; statement: string; evidence: EvidenceKind[] }[] {
  return [...criteria]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map(c => ({ id: c.id, statement: c.statement.trim(), evidence: [...c.evidence].sort() }));
}

/**
 * A scope's terms, from the scope contract (contracts/scope.ts): what
 * success looks like in the operator's words (`goal`), what the task is
 * explicitly not allowed to turn into (`outOfScope`), the paths it expects
 * to touch (advisory, and worth stating), and the signed acceptance rubric
 * — `[]` on every scope proposed before v39 and on any legacy road that
 * still calls `propose` directly: a scope-producing ROAD enforces
 * non-emptiness, never this type, never `propose`, never the digest.
 */
export type SavedScopeTerms = { [K in keyof ScopeTerms]-?: Exclude<ScopeTerms[K], undefined> };

export type Scope = SavedScopeTerms & {
  taskId: string;
  /** v41: evidence policy, signed with the scope. Default is omitted from
   * the digest so every pre-v41 approval remains byte-for-byte valid. */
  qualityMode?: QualityMode;
  /** The dollar cap per build attempt, integer micro-dollars (v15) —
   * approved spend, restated at the yes, enforced by the provider's own
   * stop. NULL = no per-attempt cap was asked for. */
  budgetMicrousd: number | null;
  proposedAt: string;
  /** Of the scope as written. Approval is bound to this exact value. */
  digest: string;
  approvedAt: string | null;
  approvedBy: string | null;
  /** The digest that was actually agreed to, which may now be stale. */
  approvedDigest: string | null;
  /** How the approval happened (v29): 'password' = the ceremony;
   * 'mode' = sealed by the signer's live mode (modeDigest names it);
   * 'chat' = the owner's own two taps in their paired chat, under their chat-approval setting or a signed term
   * (modeDigest names that authority; the yes is the person's and doesn't lapse with it).
   * 'schedule' = a standing order's firing (modeDigest names the order); 'lead' = the owner's lead (never a person);
   * 'unknown' = a stored word this code doesn't write, which no reader treats as authority (approval-policy plan). */
  approvalBasis?: ApprovalBasis | "unknown" | null;
  modeDigest?: string | null;
  /** v24 (optional so hand-built scopes in tests stay valid): the working
   * execution profile, its resolution state, and the immutable snapshot
   * the approval act sealed. */
  profile?: ExecutionProfile | null;
  profileState?: "resolved" | "unresolved";
  unresolvedReason?: string | null;
  approvedProfile?: ExecutionProfile | null;
  /** The raw snapshot bytes the row carries (v48 integrity): what the
   * strict stored-scope projection proves, exactly, before any seal or
   * consent surface believes the rehydrated `profile`. */
  profileJson?: string | null;
  approvedProfileJson?: string | null;
  digestVersion?: number;
  /** v30-v114 fallback chains (history): the working and sealed chain
   * snapshots and which kind the approval sealed. Never written since v115
   * (a re-approval writes `profile` and clears the sealed chain); an old
   * chain approval still decodes and verifies. */
  proposedChainJson?: string | null;
  approvedChainJson?: string | null;
  approvalKind?: "profile" | "chain";
  /** v47 phase routing: the signed risk level, the WORKING canonical route
   * the digest bound, and the immutable snapshot the seal COPIED from it.
   * `routeEra` is the durable marker: null on a row PROVEN to predate v47
   * (legacy — its sealed profile alone governs), the route version on every
   * row filed since — for those, a missing or unreadable route is corrupt
   * and fails closed everywhere. */
  riskLevel?: RiskLevel;
  /** A prepared commit the machine checks out instead of running an agent
   * (v69). Signed into the digest; must descend from the task's base. */
  candidate?: string | null;
  proposedRouteJson?: string | null;
  approvedRouteJson?: string | null;
  routeEra?: number | null;
  /** THE RAW TERMS VERDICT (raw authority repair): null when every stored
   * term and metadata column read back EXACTLY — touches a JSON list of
   * strings, the rubric a list of whole criteria with no unknown key, the
   * budget a safe integer or null, the quality mode, risk level, approval
   * kind, profile state, digest version, and route era each one of the
   * words this code writes — and the words when one did not. The lenient
   * fields above (`touches`, `acceptance`, …) are the console's reading;
   * every authority — consent, seal, chain, dispatch — refuses on a
   * non-null verdict, so filtering, defaulting, or coercion can never
   * turn a corrupt row into authority. Undefined on a hand-built scope. */
  termsProblem?: string | null;
  /** Who wrote the text (mate arc, ruling 2): a confirmed lead proposal,
   * the coordinator, a scout, or a person (null). Read raw and proved by
   * `termsProblem` — a word outside these is a stated problem, never a
   * value that slips past the lead quarantine at a mode seal. `lead`: the lead wrote it through its token (CLI); it is
   * the lead's own text, not another machine's, so it isn't quarantined (`quarantinedAuthor`). */
  proposedVia?: ScopeAuthor | null;
  /** v135 (docs/plans/release-once.md): a release scope's terms — repository, version, pull request, approved commit,
   * carry policy, grant, check access, expiry. Part of the digest when present; a person's seal of them opens the
   * release's authority record. */
  releaseTerms?: ReleaseTerms | null;
  /** v138 (docs/plans/pipeline-speed.md, P0): a release check's purpose when the release can't carry (no terms) — this
   * exact candidate is a release's check. Part of the digest when present; never present beside terms. */
  releaseCheck?: ReleaseCheckPurpose | null;
  computerUse?: ComputerUseTerm | null;
};

/** Who wrote a scope's text, when not a person (approval-policy plan §1.4). */
export type ScopeAuthor = "mate" | "coordinator" | "scout" | "lead";
/** The authorities a seal can stand on (approval-policy plan §1.5). Anything else stands on nothing. */
/** `carried`: a later commit of a release carried under a person's release approval (release-once.md); only the carry
 * transaction ever writes it. */
/** `auto-check` / `auto-green`: a release task the plane approved itself under the project's "Approve automatically when
 * checks pass" (docs/plans/auto-approve-green.md) — `auto-check` lets its check run, `auto-green` is the release
 * approval once CI and that check passed. Only release-auto.ts writes them; neither is ever a person's. */
/** `lead-for-owner`: delegated approval of a routine build plan by the owner's lead in Fast mode (lead-plan-approval.ts);
 * approvedBy is the owner, never a person's approval for releases, deploy gates, or protected-result counters. */
export type ApprovalBasis = "password" | "mode" | "chat" | "grant" | "schedule" | "lead" | "lead-for-owner" | "carried" | "auto-check" | "auto-green";
export const APPROVAL_BASES: readonly ApprovalBasis[] = ["password", "mode", "chat", "grant", "schedule", "lead", "lead-for-owner", "carried", "auto-check", "auto-green"];

export type Approval =
  | { approved: true; at: string; by: string }
  | { approved: false; reason: "none" | "changed" | "never-proposed" };

export type ScopeInput = {
  taskId: string;
  /** v102: the person writing these words (a web edit, a chat confirmation, a coding hand-off); the requester rule refuses them. */
  author?: string;
  goal: string;
  outOfScope?: string | null;
  touches?: readonly string[];
  /** v24: an EXPLICIT profile skips resolution in the store (a schedule's
   * approved firings and the demo's illustrative scopes use this road). */
  profile?: ExecutionProfile;
  /** A task-level permission choice. When absent, the task's stored choice
   * (if any), then the installation default, decides the concrete profile. */
  permissionMode?: UnattendedPermissionMode;
  /** Concrete task quality choice. When absent, the task override and then
   * the installation default are resolved by the store. */
  qualityMode?: QualityMode;
  /** v69: a prepared commit to install as this attempt — no agent runs. */
  candidate?: string | null;
  /** Integer micro-dollars per build attempt; digest-bound when present. */
  budgetMicrousd?: number | null;
  /** The mode road's escalated filing default (C7): the resolved profile
   * seals claude bypassPermissions / gemini yolo; codex-shaped unchanged. */
  posture?: "escalated";
  /** Who wrote this text (mate arc, ruling 2): `mate` for a confirmed mate
   * proposal — mode coverage then never seals it; a human rewrite clears it. */
  proposedVia?: ScopeAuthor | null;
  /** v39: the signed acceptance rubric. Absent digests exactly like `[]` —
   * see `Scope.acceptance`. `propose` itself never requires this to be
   * non-empty; the roads that call it do. */
  acceptance?: readonly AcceptanceCriterion[];
  /** v135: release terms (release-carry.ts releaseTermsFor), from the plane's own records. Undefined keeps any terms
   * the scope already carries; null removes them. */
  releaseTerms?: ReleaseTerms | null;
  /** v138: a release check's purpose (release-carry.ts releaseCheckPurposeFor), from the plane's own records. Undefined
   * keeps any purpose the scope already carries; null removes it. */
  releaseCheck?: ReleaseCheckPurpose | null;
  computerUse?: ComputerUseTerm | null;
  now: Date;
  mutation?: Mutation;
};

/**
 * The exact bytes an operator agreed to.
 *
 * Every field that constrains the work goes in. If a change to a field would
 * change what an operator would have said, it has to move the digest, or the
 * approval it invalidates would be an approval of something else.
 */
export function digestOf(
  scope: Pick<Scope, "goal" | "outOfScope" | "touches"> & {
    budgetMicrousd?: number | null;
    /** v39: the rubric, folded in ONLY when non-empty — the same absent/`[]`
     * equivalence budgetMicrousd has always used, so a scope proposed before
     * this migration, or by a road that never sends one, digests to exactly
     * what it digested to before this field existed. `how` never enters
     * here (advisory, never signed); evidence kinds do. */
    acceptance?: readonly AcceptanceCriterion[];
    qualityMode?: QualityMode;
    /** v69: a prepared commit, folded in only when present so every earlier
     * digest is untouched. */
    candidate?: string | null;
    /** v135: release terms, folded in only when present. */
    releaseTerms?: ReleaseTerms | null;
    /** v138: a release check's purpose, folded in only when present. */
    releaseCheck?: ReleaseCheckPurpose | null;
  computerUse?: ComputerUseTerm | null;
  },
  // The execution target: a single profile (legacy v24), OR an explicit
  // fallback chain (v30). BOTH fold through the SAME outer `profileDigest`
  // key — the discriminator lives INSIDE the digest value (a chain digest
  // is domain-separated from a profile digest), NEVER as an outer field
  // (an outer field would change the legacy bytes; C1). A chain-of-one is
  // still an EXPLICIT chain and uses the chain digest, distinct from the
  // single-profile digest by design.
  target?: ExecutionProfile | null | { chain: readonly ChainEntry[]; version?: number },
  // v47: the phase route. EVERY route filed since v47 folds in — routine
  // shaped ones included — so the approval binds exactly which agent runs
  // each phase. Absent (null) only for a row proven to predate v47, whose
  // digest bytes are therefore untouched.
  route?: PhaseRoute | null,
): string {
  const innerDigest =
    target == null
      ? null
      : "chain" in target
        ? chainDigestOf(target.chain, target.version)
        : profileDigestOf(target);
  return createHash("sha256")
    .update(
      JSON.stringify({
        goal: scope.goal.trim(),
        outOfScope: scope.outOfScope?.trim() ?? null,
        touches: [...scope.touches].sort(),
        // Absent and null digest identically, so every pre-v15 approval
        // stays exactly as approved.
        ...(scope.budgetMicrousd == null ? {} : { budget: scope.budgetMicrousd }),
        // Same absent/[] equivalence as budget, one key up: a rubric-less
        // scope (every scope before v39, and any road that sends none)
        // digests identically to today.
        ...(scope.acceptance === undefined || scope.acceptance.length === 0
          ? {}
          : { acceptance: canonicalAcceptance(scope.acceptance) }),
        // Default is the historical behavior and therefore hashes exactly
        // like an absent v41 field. Strict is an explicit signed promise.
        ...(scope.qualityMode === "strict" ? { qualityMode: "strict" } : {}),
        ...(scope.candidate ? { candidate: scope.candidate } : {}),
        ...(scope.releaseTerms == null ? {} : { releaseTerms: releaseTermsDigest(scope.releaseTerms) }),
        ...(scope.computerUse == null ? {} : { computerUse: termDigest(scope.computerUse) }),
        ...(scope.releaseCheck == null ? {} : { releaseCheck: releaseCheckPurposeDigest(scope.releaseCheck) }),
        // The single outer key, whichever target produced its inner value:
        // absent => the golden and every profileless approval are untouched;
        // a legacy profile => its exact profileDigestOf; an explicit chain
        // => its chainDigestOf. Same key, discriminated value.
        ...(innerDigest == null ? {} : { profileDigest: innerDigest }),
        // The route's own domain-separated digest, under its own key —
        // absent only for a pre-v47 row.
        ...(route == null ? {} : { route: routeDigestOf(route) }),
      }),
      "utf8",
    )
    .digest("hex")
    // 128 bits. This is a safety token binding an approval to exact content,
    // so it has to be well past the reach of a deliberate collision search —
    // 64 bits is not, and the only cost of the longer one is a longer thing to
    // paste back.
    .slice(0, 32);
}

export function propose(store: Store, input: ScopeInput): Scope {
  return store.transact(() => {
    const previous = store.getScope(input.taskId);
    const saved = proposeLocked(store, input);
    if (remoteWords()) keepAgentWords(store, input.taskId, input.now);
    // A rewritten goal, exclusions, touches or rubric on a task that is planning starts its planning again (v119), in
    // the same transaction: the next planner plans for the new terms, never from the old plan or its answers. An
    // identical refile changes nothing; the planner's own handoff writes its draft without coming through here.
    const ref = store.lookupRef(input.taskId);
    if (ref !== null && ref.plan !== null && (previous === null || contractChangesOf(previous, saved).length > 0)) store.restartPlanning(ref.id, input.now);
    return saved;
  });
}

function proposeLocked(store: Store, input: ScopeInput): Scope {
  const { taskId, goal, outOfScope = null, touches = [], budgetMicrousd = null, acceptance = [], qualityMode = "default", now, mutation = {}, profile, permissionMode, posture, proposedVia = null } = input;

  const draft = { goal, computerUse: input.computerUse ?? null, outOfScope, touches: [...touches], budgetMicrousd, acceptance: [...acceptance], qualityMode, candidate: input.candidate ?? null };
  const previous = store.getScope(taskId);
  // A Flexible Ship's task checks exactly the commit its Ship imported (flexible-merge-guard.ts): never replaced, by
  // any road that writes a scope.
  const fixed = flexibleCandidateChangeRefusal(store, taskId, previous?.candidate, draft.candidate);
  if (fixed !== null) throw new Error(fixed);

  const scope: Scope = {
    taskId,
    ...draft,
    proposedAt: now.toISOString(),
    digest: digestOf(draft),
    // Keep who approved and when so a changed scope can explain why it needs approval again.
    approvedAt: previous?.approvedAt ?? null,
    approvedBy: previous?.approvedBy ?? null,
    approvedDigest: previous?.approvedDigest ?? null,
  };

  store.saveScope(scope, mutation, {
    ...(profile === undefined ? {} : { profile }),
    ...(permissionMode === undefined ? {} : { permissionMode }),
    ...(input.qualityMode === undefined ? {} : { qualityMode: input.qualityMode }),
    ...(posture === undefined ? {} : { posture }),
    ...(input.releaseTerms === undefined ? {} : { releaseTerms: input.releaseTerms }),
    ...(input.releaseCheck === undefined ? {} : { releaseCheck: input.releaseCheck }),
    proposedVia,
  });
  // The store may have RECOMPUTED the digest to bind the resolved profile
  // (v24 filing invariant) — what callers display must be what is stored.
  const saved = store.getScope(taskId) ?? scope;
  if (input.author !== undefined && input.author !== "") store.recordScopeAuthor(taskId, saved.digest, input.author, now);
  return saved;
}

export type GuardedProposeResult =
  | { ok: true; scope: Scope }
  | {
      ok: false;
      reason: "changed" | "claimed" | "bad-goal" | "bad-out-of-scope" | "bad-touches" | "bad-acceptance" | "acceptance-required";
      message?: string;
    };

/**
 * A scope edit from a surface where the editor might be stale — two browser
 * tabs, a form submitted after the world moved. `sawDigest` names the version
 * the editor was looking at (null: they saw no scope at all); a mismatch is a
 * refusal, never a silent overwrite of somebody else's words. Edits are also
 * refused while a live claim holds the task: the running build read its scope
 * at start, and rewording the agreement under it would make the digest lie
 * about what the work was agreed to. Field caps and control-character rules
 * live here because every one of these strings will later be rendered.
 *
 * v39: this is a scope-producing ROAD, not the `propose` primitive, so it is
 * where the rubric becomes mandatory — every edit through here (a fresh
 * proposal or a rewrite of an already-approved one) must carry at least one
 * criterion, or it is refused with a clear `acceptance-required` reason
 * rather than silently filing without one. A scope that already carries a
 * live, unrewritten approval from before this code existed never reaches
 * this function again unless somebody edits it — which is exactly when the
 * requirement should start applying.
 */
export function proposeGuarded(
  store: Store,
  input: Omit<ScopeInput, "acceptance"> & { sawDigest: string | null; taskRef: number | null; acceptance?: unknown },
): GuardedProposeResult {
  const touches = [...(input.touches ?? [])].map(one => one.trim()).filter(one => one !== "");
  // Plain words first for what a person typed (lengths, bytes, hidden text), then the scope contract.
  const badText = validateScopeText({ goal: input.goal, outOfScope: input.outOfScope ?? null, touches });
  if (badText !== null) return badText;
  const goal = input.goal.trim();
  const outOfScope = input.outOfScope?.trim() || null;
  const terms = readScopeTerms({ goal, outOfScope, touches, acceptance: input.acceptance });
  if (!terms.ok) {
    const reason = terms.field === "acceptance" ? "bad-acceptance" : terms.field === "touches" ? "bad-touches" : terms.field === "outOfScope" ? "bad-out-of-scope" : "bad-goal";
    return { ok: false, reason, message: terms.problems.map(one => one.message).join("; ") };
  }
  const acceptanceParse = { criteria: terms.terms.acceptance };
  if (acceptanceParse.criteria.length === 0) {
    return { ok: false, reason: "acceptance-required" };
  }

  return store.transact(() => {
    if (input.taskRef !== null && store.hasLiveClaim(input.taskRef, input.now)) {
      return { ok: false as const, reason: "claimed" as const };
    }
    const previous = store.getScope(input.taskId);
    if ((previous?.digest ?? null) !== input.sawDigest) {
      return { ok: false as const, reason: "changed" as const };
    }
    const scope = propose(store, { ...input, goal, outOfScope, touches, acceptance: acceptanceParse.criteria });
    return { ok: true as const, scope };
  });
}

/**
 * A person says yes.
 *
 * Takes the digest they were shown, so agreeing to a scope that changed while
 * they were reading it fails rather than silently approving the new one.
 */
/**
 * Register somebody who is allowed to agree to scopes.
 *
 * The token is shown once and stored only as a hash, exactly like a runner's.
 * It exists because an approval nobody has to authenticate is not a gate: an
 * agent that can run these commands can read a scope's digest out of `task
 * show` and approve its own brief with it. Requiring a credential the agent
 * was never given is what keeps "a person agreed to this" true.
 */
export type AddApproverResult =
  | { ok: true; name: string; token: string; bootstrap: boolean; chosen: boolean }
  | { ok: false; reason: "not-an-approver" | "weak-password" | "invalid-name" };

export function addApprover(
  store: Store,
  name: string,
  now: Date,
  by?: { name: string; token: string },
  newToken: () => string = mintToken,
  mutation: Mutation = {},
  /** A password the person chose. Absent, a token is minted and shown once. */
  password?: string,
): AddApproverResult {
  if (password !== undefined && password.length < 8) {
    return { ok: false, reason: "weak-password" };
  }
  // The first one bootstraps, because somebody has to be able to create the
  // first one and there is nobody to ask yet. Every one after it has to be
  // vouched for by an existing approver.
  //
  // Without that second rule the credential is worth nothing: an agent that
  // can run these commands would simply mint an approver for itself and
  // approve its own scope with it. The bootstrap window is real and is why
  // this is the first thing an operator should do, before anything else can
  // reach the queue.
  // ONE transaction around detection, vouching, and the write (Codex
  // people round 2, finding 1): a voucher revoked between the check and
  // the save must lose — BEGIN IMMEDIATE serializes against the
  // revocation cascade, so there is no between.
  return store.transact(() => {
  const existing = store.listApprovers();
  const bootstrap = existing.length === 0;

  if (!bootstrap) {
    // ACTIVE approver standing, not a bare hash match (Codex people round
    // 1, finding 1): a viewer's or a revoked person's credential is real
    // and still vouches for nothing — the CLI is a ceremony site like any
    // other, and this was the one road that forgot.
    // Creating an approver is a credential act (docs/plans/passwordless.md): a password typed now, never a session or
    // the CLI's remembered login under Passwordless.
    const vouching = by === undefined ? { ok: false as const } : proveCredential(store, by.name, by.token);
    if (!vouching.ok) {
      return { ok: false, reason: "not-an-approver" };
    }
  }

  if (!validAccountName(name) && store.accountOf(name) === null) return { ok: false, reason: "invalid-name" };
  if (password !== undefined) {
    store.saveApprover(name, hashPassword(password), now, mutation);
    return { ok: true, name, token: password, bootstrap, chosen: true };
  }
  const token = newToken();
  store.saveApprover(name, hashToken(token), now, mutation);
  return { ok: true, name, token, bootstrap, chosen: false };
  });
}

export type ApproveResult =
  | { ok: true; scope: Scope }
  | { ok: false; reason: "no-scope" | "changed" | "no-approvers" | "not-an-approver" | "profile-unresolved" | "unrouted" }
  /** v102: the project's approval rules stopped it — the requester can't approve, protected work needs a person —
   * or recorded this person's yes and needs a second one (`second-approver`). */
  | { ok: false; reason: "requester" | "person-required" }
  | { ok: false; reason: "second-approver"; have: number; need: number; already: boolean }
  /** Sprint 8: the organisation policy stops these terms (a provider, a model, the permission ceiling); `message` says which. */
  | { ok: false; reason: "policy"; message: string }
  /** Cockpit B2: a remembered password can't approve these terms (protected, escalated, or a quarantined filing). */
  | { ok: false; reason: "password-now" }
  /** Approval policy, phase 1: a machine credential (the lead's token, a remote API token) is not a person. */
  | { ok: false; reason: "machine-proof" }
  /** v145 (task-tidy.md): the task is put away; it is restored before anyone can approve it. */
  | { ok: false; reason: "archived" }
  /** The task was cancelled: a cancelled task takes no approval, by any road (a stale page, the CLI). */
  | { ok: false; reason: "cancelled" };

/**
 * Whether this name-and-token pair is a person the store knows. Shared by
 * every act that requires a human's authority — approving a scope, answering
 * a decision — because "who said yes" must never be a string the caller
 * typed. Fails closed: with no approver registered there is nobody who can
 * agree to anything, and treating that as "authority is not required here"
 * would make the gate optional — which is the same as not having one.
 */
/**
 * IDENTITY, split from authority (modes chain, D2/E2): who this credential
 * belongs to and what standing they hold. Viewers authenticate here and
 * read; every consequential act goes through authenticateApprover below,
 * which additionally demands ACTIVE approver standing — so the forty
 * ceremony sites enforce the role without one of them changing.
 */
export function authenticateAccount(
  store: Store,
  by: string,
  secret: string,
): { ok: true; role: "approver" | "viewer"; generation: number } | { ok: false; reason: "no-approvers" | "unknown" | "revoked" | "locked"; retryAfterMs?: number } {
  if (store.listApprovers().length === 0) return { ok: false, reason: "no-approvers" };
  // A remote run (runOperateAs) is its token's person: only that run's own credential names them, no password is
  // checked or counted, and a read token stands as a viewer.
  const remote = activeRemote();
  if (remote !== null) {
    const account = by === remote.account && secret === remote.secret ? store.accountOf(by) : null;
    if (account === null || account.revokedAt !== null) return { ok: false, reason: "unknown" };
    return { ok: true, role: remote.scope === "act" ? account.role : "viewer", generation: account.generation };
  }
  // A lead token signs in as its owner, only inside a command the lead runs with it (never a console sign-in).
  const acting = currentActor();
  if (acting?.lead === true && parseLeadToken(secret) !== null) {
    const lead = store.leadFor(secret), account = store.accountOf(by);
    if (lead === null || lead.owner !== by || acting.account !== by || account === null) return { ok: false, reason: "unknown" };
    return { ok: true, role: account.role, generation: account.generation };
  }
  // A Grok Bot token signs in as its owner ONLY inside a Grok Bot CLI invocation (`--as grok` / `TOOLROLL_AS=grok`).
  if (acting?.grok === true && parseGrokToken(secret) !== null) {
    const grok = store.grokFor(secret), account = store.accountOf(by);
    if (grok === null || grok.owner !== by || acting.account !== by || account === null || account.revokedAt !== null) return { ok: false, reason: "unknown" };
    return { ok: true, role: account.role, generation: account.generation };
  }
  // v99: wrong passwords in a row lock the name for a while from where they came, whatever road they came by. A
  // locked or held-back source is refused before the password is checked.
  const guard = passwordGuardOf(store), now = Date.now(), source = currentPasswordSource();
  const account = store.accountOf(by), proof = provenPasswordAccount.getStore();
  const proven = proof?.name === by && account !== null && account.revokedAt === null && proof.generation === account.generation;
  const wait = guard.preflight(by, now, source, proven);
  if (wait > 0) return { ok: false, reason: "locked", retryAfterMs: wait };
  // Unknown names and legacy minted-token/SSO accounts do the same one KDF as a password account. Throttled
  // attempts above do none, for either name class; never disclose account existence through password work.
  const dummy = `scrypt$${"0".repeat(32)}$${"0".repeat(64)}`;
  const hash = account?.credentialHash ?? dummy;
  if (!hash.startsWith("scrypt$")) verifyCredential(dummy, secret);
  // v147: an account with no password set (a local-mode owner) has a random hash; the KDF still runs (same timing), and
  // nothing it is given ever matches.
  const matches = verifyCredential(hash, secret) && account !== null && account.passwordSet;
  if (account === null || !matches) {
    guard.failed(by, now, source, account !== null);
    return { ok: false, reason: "unknown" };
  }
  guard.succeeded(by, source);
  if (account.revokedAt !== null) return { ok: false, reason: "revoked" };
  // Inside a command, the person who signed in is who acted (their own acts never ping them).
  claimActor(by);
  return { ok: true, role: account.role, generation: account.generation };
}

/**
 * v100: someone who signed in with the identity provider moments ago has no
 * password to type again. The console marks such a request with this, for
 * that person only, and an EMPTY password then stands for the fresh sign-in
 * at every step-up that reaches `authenticateApprover` (scope
 * approval, chat-action review, the console's own ceremonies). A typed
 * password is always checked, and nothing else stands in.
 */
/**
 * PASSWORD FRESHNESS (docs/plans/agents-cockpit.md B2), and the one place an empty password field is ever honoured.
 *
 * - An identity-provider re-check made **on request** (a step-up's re-authentication, never an ordinary sign-in) stands
 *   in for one password typed now, for ONE step-up of any kind, within five minutes: it is consumed by the act it
 *   proves (`sso-now`). Never reused across acts.
 * - A password verified on this session, or that explicit re-check, stands in for one hour — but only inside an
 *   allowlisted act (`withFreshness`), only for this person, only on a direct local request (`fresh-password`,
 *   `fresh-sso`). Never extended by use.
 * Every fact is read at the moment of the act (`FreshFacts` are live readers, not a snapshot), so a sign-out, a session
 * revoked or rotated, a credential change or Forget made while a request was in flight is seen by it.
 */
export type FreshOp = "approve-standard" | "chat-send" | "reply-question";
/** "session": Passwordless is on and this is the person's own live browser session (docs/plans/passwordless.md). */
/** "remote-token" / "lead-token": a machine credential stood in for the person (a remote run's API token, a lead's
 * token) — fine for ordinary acts it is allowed, never for a credential act (it would mint a way in with no password). */
/** "local-owner" (easy-start C1): the local owner of a laptop install, in an allowlisted act (local-owner.ts) — a person,
 * never a credential act, and its approvals stand only while local mode stays on at their generation. */
export type AuthMethod = "password-now" | "sso-now" | "fresh-password" | "fresh-sso" | "session" | "cli-login" | "remote-token" | "lead-token" | "grok-token" | "local-owner";

/**
 * The local CLI's remembered login, marked for the one command that read it (operate.ts credentialsFrom): with
 * Passwordless on, a proof made with it records "cli-login" — never a typed password — and no credential act accepts it.
 * Scoped to that command's async chain; a browser request in the console's own process never carries it.
 */
export const rememberedLogin = new AsyncLocalStorage<{ login: { name: string; token: string } | null }>();
export const FRESH_WINDOW_MS = 60 * 60_000;
/** How long an explicit provider re-check stands in for one password typed now. */
export const SSO_NOW_MS = 5 * 60_000;
export type FreshFacts = {
  actor: string;
  /** Straight from this computer: a loopback peer naming a loopback host, with no forwarding headers of any kind. */
  local: boolean;
  /** Verified loopback or Tailscale transport for Fast-mode session standing (defaults to `local` when absent). */
  fastTransport?: () => boolean;
  /** The request's route is on the freshness allowlist (route-table.ts `freshness: "allowlist"`): the table decides. */
  allowlisted: boolean;
  /** The session is still signed in, under the account's current credential generation, not revoked. */
  live: () => boolean;
  /** When a password was last verified on this session; when the provider last re-checked on request (window start);
   * and an unconsumed re-check for one step-up. */
  passwordAt: () => number | null;
  ssoReauthAt: () => number | null;
  ssoNow: () => number | null;
  /** Spend the re-check; the answer puts it back (a refund) when the act it proved doesn't happen. */
  consumeSsoNow: () => () => void;
  /** Nothing before this counts (Forget). */
  floor: () => number;
  /** Record a verified password entry on this session (the console decides whether this request may start one). */
  stamp: (at: number) => void;
};
export const freshFacts = new AsyncLocalStorage<FreshFacts | null>();
const refunds = new AsyncLocalStorage<(() => void)[]>();
/**
 * Run an act a re-check may prove, spending the re-check only if the act happens: when it throws (a rolled-back
 * transaction) or `failed` says it was refused, every re-check it spent is put back. ONLY for acts whose every effect
 * is in one database transaction (an approval, a chat approval proposal, a chat turn opening): there, "refused" and
 * "thrown" prove nothing happened. Every other step-up spends its re-check whatever comes of it (fail-closed: at worst
 * the person confirms with their provider again). Synchronous acts only.
 */
export function spendingOnlyOnSuccess<T>(act: () => T, failed: (result: T) => boolean): T {
  const spent: (() => void)[] = [];
  let result: T;
  try { result = refunds.run(spent, act); }
  catch (error) { for (const refund of spent) refund(); throw error; }
  if (failed(result)) for (const refund of spent) refund();
  // Succeeded here, but an enclosing act (an outer transaction, the request itself) may still fail: it owns them now.
  else refunds.getStore()?.push(...spent);
  return result;
}
const freshScope = new AsyncLocalStorage<FreshOp>();
/** Run an allowlisted act: within it, a fresh password or re-check may stand in for one typed now. */
export function withFreshness<T>(op: FreshOp, act: () => T): T { return freshScope.run(op, act); }
const within = (at: number | null, floor: number, spanMs: number, now: number): at is number =>
  at !== null && at > 0 && at > floor && at <= now + 60_000 && now - at < spanMs;
/** The freshness this act may stand on now, or null: only inside an allowlisted act on an allowlisted route, for this
 * person, on a direct local request, on a live session, within the window, after any Forget. `preview` asks it from a
 * page (a GET) about the allowlisted act its form posts to — for words only, never to authorise. */
export function freshnessFor(by: string, now = Date.now(), preview = false): { method: "fresh-password" | "fresh-sso"; at: number } | null {
  const op = freshScope.getStore(), facts = freshFacts.getStore();
  if (op === undefined || facts == null || facts.actor !== by || !(facts.allowlisted || preview) || !facts.local || !facts.live()) return null;
  const floor = facts.floor(), password = facts.passwordAt(), sso = facts.ssoReauthAt();
  if (within(password, floor, FRESH_WINDOW_MS, now)) return { method: "fresh-password", at: password };
  if (within(sso, floor, FRESH_WINDOW_MS, now)) return { method: "fresh-sso", at: sso };
  return null;
}
/** Whether an explicit provider re-check is waiting to stand in for one step-up (the page says "Confirmed with …"). */
export function ssoNowAvailable(by: string, now = Date.now()): boolean {
  const facts = freshFacts.getStore();
  return facts != null && facts.actor === by && facts.live() && within(facts.ssoNow(), facts.floor(), SSO_NOW_MS, now);
}

/**
 * Proof that this person is here now, for any account step-up (an approver's or not): a password typed now, or an
 * explicit provider re-check (consumed). The core of every console step-up; `authenticateApprover` adds standing.
 */
export function proveAccountNow(store: Store, by: string, token: string, options: { credential?: boolean } = {}): { ok: true; method: AuthMethod; at: number } | { ok: false; reason: "no-approvers" | "not-an-approver" } {
  const now = Date.now();
  // Easy-start C1: a local owner is decided FIRST, before Passwordless and freshness, whatever was typed. An allowlisted
  // act of its own, still standing (re-read here, inside the caller's transaction), is "local-owner"; anything else —
  // a credential act, a read, another person, local mode moved — proves nothing. It never upgrades to a typed password.
  // A lead's token or a remote API token in that chain is never the local owner (it stays a machine's proof below).
  const local = activeRemote() === null && currentActor()?.lead !== true && currentActor()?.grok !== true ? currentLocalOwner() : null;
  // Threads-everyday S6 (the owner's D2): on the closed list of acts that take a password typed into the form, it is
  // checked here, before the local owner's own act could answer: the owner standing now at the bound generations, then
  // the account's real password through the sign-in lockouts. Empty or wrong proves nothing (and never falls back to the
  // act); right is "password-now" for this one act only: no remembered password is stamped and the session is unchanged.
  if (local !== null && LOCAL_PASSWORD_ACTS.has(local.act as LocalOwnerAct)) {
    if (local.account !== by || !localOwnerInFlight(local) || !localOwnerStandsNow(store, local) || token === "") return { ok: false, reason: "not-an-approver" };
    const typed = authenticateAccount(store, by, token);
    if (!typed.ok) return { ok: false, reason: typed.reason === "no-approvers" ? "no-approvers" : "not-an-approver" };
    return { ok: true, method: "password-now", at: now };
  }
  if (local !== null) {
    if (options.credential === true || local.account !== by || local.act === "read" || !localOwnerInFlight(local) || !localOwnerStandsNow(store, local)) return { ok: false, reason: "not-an-approver" };
    return { ok: true, method: "local-owner", at: now };
  }
  const facts = freshFacts.getStore();
  if (facts != null && facts.actor === by && !facts.live()) return { ok: false, reason: "not-an-approver" };
  // An empty password is never checked as a password (and never counts toward a lockout).
  if (token === "") {
    // Fast mode (read live, single derivation via ownerMode + verified loopback/Tailscale transport): the single
    // install owner's own live browser session is the proof. Public HTTPS, LAN, non-owner accounts, CLIs, tokens,
    // chat bridges and detached work all fail closed and fall back to normal proofs.
    const transportOk = facts != null && (facts.fastTransport === undefined ? facts.local : facts.fastTransport());
    if (options.credential !== true && facts != null && facts.actor === by && facts.live() && transportOk && sessionStandsIn(store) && ownerModeSetting(store).owner === by) return { ok: true, method: "session", at: now };
    if (ssoNowAvailable(by, now)) {
      const at = facts!.ssoNow()!;
      const restore = facts!.consumeSsoNow();
      let spent = true;
      const refund = () => { if (spent) { spent = false; restore(); } };
      onRollback(refund);
      refunds.getStore()?.push(refund);
      return { ok: true, method: "sso-now", at };
    }
    if (options.credential === true) return { ok: false, reason: "not-an-approver" };
    const fresh = freshnessFor(by, now);
    return fresh === null ? { ok: false, reason: "not-an-approver" } : { ok: true, method: fresh.method, at: fresh.at };
  }
  const account = authenticateAccount(store, by, token);
  if (!account.ok) return { ok: false, reason: account.reason === "no-approvers" ? "no-approvers" : "not-an-approver" };
  // A machine credential named the person (authenticateAccount takes it as them): say so, never "a password typed now".
  if (activeRemote() !== null) return { ok: true, method: "remote-token", at: now };
  if (currentActor()?.lead === true && parseLeadToken(token) !== null) return { ok: true, method: "lead-token", at: now };
  if (currentActor()?.grok === true && parseGrokToken(token) !== null) return { ok: true, method: "grok-token", at: now };
  const remembered = rememberedLogin.getStore()?.login;
  // The CLI's remembered login is the password itself: only Passwordless turns it into the weaker "cli-login" (the
  // installation's own choice that signing in is enough). A solo install leaves it a password typed for this command,
  // so a credential act the remembered login answered before (runner register, after `up`) still answers.
  if (remembered != null && remembered.name === by && remembered.token === token && passwordlessOn(store)) return { ok: true, method: "cli-login", at: now };
  if (facts != null && facts.actor === by) facts.stamp(now);
  return { ok: true, method: "password-now", at: now };
}

/**
 * A credential act (docs/plans/passwordless.md, the closed list: one that creates or widens a way in): only a password
 * typed now, or a one-use identity-provider re-check, proves it — never a session, never a remembered password.
 */
/** Whether an empty password would pass for `by` right now because Passwordless is on and this is their live browser
 * session. Read only — the act itself proves it again inside `proveAccountNow`. */
export function passwordlessSessionFor(store: Store, by: string): boolean {
  const facts = freshFacts.getStore();
  const transportOk = facts != null && (facts.fastTransport === undefined ? facts.local : facts.fastTransport());
  return facts != null && facts.actor === by && facts.live() && transportOk && sessionStandsIn(store) && ownerModeSetting(store).owner === by;
}

/** Whether a proof is one a credential act accepts: a password typed now, or a one-use identity-provider re-check. */
export const credentialProof = (method: AuthMethod): boolean => method === "password-now" || method === "sso-now";

export function proveCredential(store: Store, by: string, token: string, repo?: string | null): { ok: true; method: AuthMethod; at: number } | { ok: false; reason: "no-approvers" | "not-an-approver" } {
  const proved = authenticateApprover(store, by, token, repo, { credential: true });
  if (!proved.ok) return proved;
  return credentialProof(proved.method) ? proved : { ok: false, reason: "not-an-approver" };
}

export function authenticateApprover(
  store: Store,
  by: string,
  token: string,
  repo?: string | null,
  options: { credential?: boolean } = {},
): { ok: true; method: AuthMethod; at: number } | { ok: false; reason: "no-approvers" | "not-an-approver" } {
  const proved = proveAccountNow(store, by, token, options);
  if (!proved.ok) return proved;
  const standing = approverStanding(store, by, repo);
  return standing.ok ? proved : standing;
}

/**
 * What an approval needs besides the password (v100: an identity-provider
 * sign-in moments ago stands in for the password; nothing stands in for
 * this): an active account in the approver role, with access to the project.
 */
export function approverStanding(store: Store, by: string, repo?: string | null): { ok: true } | { ok: false; reason: "no-approvers" | "not-an-approver" } {
  const account = store.accountOf(by);
  // A viewer's credential is real and still cannot agree to anything —
  // the words every refused ceremony shows are the viewer words.
  if (account === null || account.revokedAt !== null || account.role !== "approver") return { ok: false, reason: "not-an-approver" };
  const context = projectAuthority.getStore();
  const resource = repo === undefined ? (context?.actor === by ? context.repo : null) : repo;
  if (!store.accountCanAccess(by, resource)) return { ok: false, reason: "not-an-approver" };
  return { ok: true };
}

/**
 * C1's atomic road: file the scope AND seal its approval in ONE
 * transaction, under a mode the SAME transaction re-proves. The caller
 * has already authenticated the actor and matched channel rules; this
 * function owns the predicate's transactional half — mode active, actor
 * IS the signer, repo matches, and the sealed digest is the filed one
 * (trivially true here: they are the same transaction). Never
 * sealScopeApproval after a filing — that was the TOCTOU.
 */
/**
 * C1's coverage question, answerable from ANY filing road: does a live
 * mode make THIS actor's credentialed filing auto-approve here, and with
 * which defaults? Callers re-ask INSIDE their filing transaction — an
 * answer carried across transactions would be the TOCTOU again.
 */
export function modeFilingCoverage(
  store: Store,
  repo: string | null,
  actor: string,
  now: Date,
): { digest: string; escalated: boolean; defaultBudgetMicrousd: number | null } | null {
  const mode = repo === null ? null : store.activeMode(repo, now);
  if (mode === null || mode.signedBy !== actor) return null;
  try {
    const terms = JSON.parse(mode.termsJson) as {
      autoApproveFiling?: unknown;
      permissionDefault?: unknown;
      perAttemptBudgetMicrousd?: unknown;
    };
    if (terms.autoApproveFiling !== true) return null;
    return {
      digest: mode.digest,
      escalated: terms.permissionDefault === "escalated",
      defaultBudgetMicrousd:
        typeof terms.perAttemptBudgetMicrousd === "number" ? terms.perAttemptBudgetMicrousd : null,
    };
  } catch {
    return null;
  }
}

export function fileAndSealUnderMode(
  store: Store,
  input: ScopeInput & { repo: string | null; actor: string },
): { ok: true; scope: Scope; basis: "mode" } | { ok: false; reason: "no-mode" | "not-signer" | "not-covered" | "coordinator-filed" | "acceptance-required" | "profile-unresolved"; detail?: string } {
  return store.transact(() => {
    const mode = input.repo === null ? null : store.activeMode(input.repo, input.now);
    if (mode === null) return { ok: false as const, reason: "no-mode" as const };
    if (mode.signedBy !== input.actor) return { ok: false as const, reason: "not-signer" as const };
    let autoApprove = false;
    let defaultBudget: number | null = null;
    let escalated = false;
    try {
      const terms = JSON.parse(mode.termsJson) as { autoApproveFiling?: unknown; perAttemptBudgetMicrousd?: unknown; permissionDefault?: unknown };
      autoApprove = terms.autoApproveFiling === true;
      defaultBudget = typeof terms.perAttemptBudgetMicrousd === "number" ? terms.perAttemptBudgetMicrousd : null;
      escalated = terms.permissionDefault === "escalated";
    } catch {
      autoApprove = false;
    }
    if (!autoApprove) return { ok: false as const, reason: "not-covered" as const };
    // v39: a mode auto-approves a filing with NOBODY reading it at that
    // instant — of every road, this one can least afford to seal a scope
    // with no rubric to answer.
    if (parseAcceptanceCriteria(input.acceptance).criteria.length === 0) {
      return { ok: false as const, reason: "acceptance-required" as const };
    }
    const scope = propose(store, {
      ...input,
      ...(input.budgetMicrousd == null && defaultBudget !== null ? { budgetMicrousd: defaultBudget } : {}),
      ...(escalated ? { posture: "escalated" as const } : {}),
    });
    // A scope that cannot say exactly which agents run (v47: every phase
    // exact, the route readable) is never auto-sealed — the words say why.
    if (scope.profileState === "unresolved") {
      return { ok: false as const, reason: "profile-unresolved" as const, ...(scope.unresolvedReason == null ? {} : { detail: scope.unresolvedReason }) };
    }
    const sealed = store.sealScopeApproval(input.taskId, input.actor, input.now, input.mutation ?? {}, { kind: "mode", modeDigest: mode.digest });
    // The quarantine speaks through every caller (review finding 7): a
    // coordinator-filed task is never mode-admitted, and pretending the
    // seal landed would hide exactly the refusal the operator must see.
    if (!sealed) return { ok: false as const, reason: "coordinator-filed" as const };
    return { ok: true as const, scope: store.getScope(input.taskId) as Scope, basis: "mode" as const };
  });
}

/** Release approval is separate from starting checks or filing a task. */
export const RELEASE_PASSKEY_REQUIRED = "Open the release card to review and approve this release.";

export function approve(
  store: Store,
  taskId: string,
  by: string,
  now: Date,
  sawDigest: string,
  token: string,
  mutation: Mutation = {},
  /** A fast start (fast-start.ts): Build is this same yes, with its marker in the proof. Only that road passes it.
   * `typed`: a typed yes to a Start card (one-step-chat.md C5), the message that was the yes, recorded beside the marker. */
  fastStart?: { rule: string; at: string; typed?: { provider: string; event: string } },
  /** A person's own yes in chat (owner's decision, docs/plans/toolroll-cards.md): their tap or signed-in click stands in
   * for a password, so `token` is unused. Every rule below still applies. The caller has proved the person is the one
   * tapping. `shown` is what a card that showed its terms whole showed: those words, and the digest kept when it was
   * made. Null when the card showed less: the seal then opens none of the walls a person's reading opens. */
  chat?: { modeDigest: string; shown: { expect: string; terms: string } | null },
  /** The transaction checks a paired device's standing or consumes a live WebAuthn
   * assertion. The proof row distinguishes the two, including for release approval. */
  passkey?: PasskeyActionProof,
  binding?: PlanBinding,
): ApproveResult {
  // Read and write in one transaction, re-reading inside it — the credential
  // check included, so a token rotated between authentication and the write
  // cannot leave an approval signed by an authority that no longer exists.
  // Apart, a scope rewritten between the read and the write is overwritten by
  // this approval — which would resurrect the old wording *and* mark it
  // agreed, the precise opposite of what the digest is for.
  return store.transact(() => {
    if (currentActor()?.grok === true) return { ok: false as const, reason: "machine-proof" as const };
    const repoNow = store.lookupRef(taskId)?.repo ?? null;
    if (chat !== undefined && passkey !== undefined) return { ok: false as const, reason: "policy" as const, message: "Approval cannot combine chat and passkey proofs." };
    // ADR 0005 / chat-management.md §7 policy invariant: when passkeys are required for approvals, chat-code approvals are refused.
    if (chat !== undefined && passkeyRequiredForApprovals(store, repoNow)) {
      return { ok: false as const, reason: "policy" as const, message: "Passkey required for approvals on this project; chat approvals are disabled." };
    }
    const account = chat === undefined ? null : store.accountOf(by);
    // A machine never reaches this road, and the person's role and reach are read here, in the seal's transaction.
    if ((chat !== undefined || passkey !== undefined) && machineActing()) return { ok: false as const, reason: "machine-proof" as const };
    if (chat !== undefined && (account === null || account.revokedAt !== null || account.role !== "approver" || repoNow === null || !store.accountCanAccess(by, repoNow))) return { ok: false as const, reason: "not-an-approver" as const };
    let passkeyVerified: Extract<PasskeyGateResult, { ok: true }> | null = null;
    let passkeyChecked: PasskeyChecked | null = null;
    let passkeyApprovalWitness: ConsumedPasskeyApproval | undefined;
    let authenticated: { ok: true; method: AuthMethod | "chat" | "passkey" | "paired-device"; at: number } | { ok: false; reason: "no-approvers" | "not-an-approver" };
    const fingerprint = binding && approvalFormDigest(sawDigest, binding.documentHash, binding.termsKey);
    if (passkey !== undefined) {
      // A live assertion is checked here and consumed with the seal below; an approvals window is looked up by the gate.
      const checked = usesPasskeyLease(passkey)
        ? verifyPasskeyLease(store, { verb: "approve", accountName: by, repo: repoNow, proof: passkey, now })
        : checkPasskeyAction(store, { accountName: by, repo: repoNow, verb: "approve", expectedBinding: { verb: "approve", taskId, sawDigest: fingerprint ?? sawDigest }, proof: passkey, now });
      if (!checked.ok) {
        if (checked.code === "step_up_required") return { ok: false as const, reason: "password-now" as const };
        return checked.code === "not_an_approver"
          ? { ok: false as const, reason: "not-an-approver" as const }
          : { ok: false as const, reason: "policy" as const, message: checked.message };
      }
      passkeyVerified = checked;
      if (!usesPasskeyLease(passkey)) passkeyChecked = checked as PasskeyChecked;
      authenticated = { ok: true, method: usesPasskeyLease(passkey) ? "paired-device" : "passkey", at: checked.provedAtMs };
    } else if (chat !== undefined) {
      authenticated = { ok: true, method: "chat", at: now.getTime() };
    } else {
      authenticated = authenticateApprover(store, by, token, repoNow);
    }
    if (!authenticated.ok) return authenticated;
    // ONLY A PERSON APPROVES (docs/plans/approval-policy.md, phase 1): a lead token or a remote API token proves the
    // credential, not a person at a ceremony. Refused before any vote or proof row is written.
    if (!personProof(authenticated.method)) return { ok: false as const, reason: "machine-proof" as const };
    // Easy-start C5: a local owner approves only as the approve-plan act, and only eligible work (one shared rule:
    // localApprovalEligible, read again here inside the seal's transaction).
    const local = authenticated.method === "local-owner" ? currentLocalOwner() : null;
    if (authenticated.method === "local-owner") {
      // The laptop road (threads-everyday S7, the owner's D1): the ship-thread act seals exactly its own Ship's verify-only
      // task, only while that Ship is imported with its laptop consent and the install is still one where nobody has a
      // password (flexible-laptop.ts, read here in the seal's transaction); every rule below still applies.
      const laptopShip = local !== null && local.act === "ship-thread" && chat === undefined && fastStart === undefined
        && laptopShipSealAllowed(store, { by, taskId, candidate: store.getScope(taskId)?.candidate ?? null });
      const directChatShip = local !== null && local.act === "direct-chat-ship" && chat === undefined && fastStart === undefined
        && directChatShipSealAllowed(store, { by, taskId, candidate: store.getScope(taskId)?.candidate ?? null });
      // The Mac app's model pick (docs/plans/mac-change-models.md): the change-task-agents act re-seals only this
      // person's own standing yes that the pick itself staled, and only when nothing but the picked agent changed since.
      const agentChange = local !== null && local.act === "change-task-agents" && chat === undefined && fastStart === undefined
        && agentChangeSealAllowed(store, by, taskId);
      if (local === null || (local.act !== "approve-plan" && !(local.act === "build-now" && fastStart !== undefined) && !laptopShip && !directChatShip && !agentChange)) return { ok: false as const, reason: "policy" as const, message: localOwnerRefusal(store.accountOf(by)?.passwordSet === true, "/").message };
      const eligible = (laptopShip || directChatShip) ? localWorkEligible(store, by, taskId, { act: "ship" }) : localApprovalEligible(store, by, taskId);
      if (!eligible.ok) return { ok: false as const, reason: "policy" as const, message: eligible.message };
    }

    const scope = store.getScope(taskId);
    if (scope === null) return { ok: false as const, reason: "no-scope" as const };
    // A release takes no yes the release sheet would refuse (put away, CI held or failed, its check failed on this
    // commit, terms changed after an earlier yes), in the sheet's words, on every road: read here, before any vote.
    const releaseRefusal = releaseApprovalRefusal(store, taskId, scope);
    if (releaseRefusal !== null) return { ok: false as const, reason: "policy" as const, message: releaseRefusal };
    // A put-away task (v145) is restored first; sealScopeApproval refuses it too, on every road.
    if (taskArchived(store, taskId)) return { ok: false as const, reason: "archived" as const };
    // A cancelled task takes no yes either — read here, in the seal's transaction, before any vote or proof is
    // written: an approval page left open while the task was cancelled elsewhere, or the CLI, approves nothing.
    if (taskCancelled(store, taskId)) return { ok: false as const, reason: "cancelled" as const };

    // The digest is required, not optional. An operator reads a scope, somebody
    // rewrites it, and an approval that did not name what it saw would agree to
    // the new one in silence — which is the whole failure this guards.
    if (sawDigest !== scope.digest) return { ok: false as const, reason: "changed" as const };
    // What the card showed when it was made is what this yes is to: other words, or words leaving out a widening, aren't.
    const shown = chat?.shown ?? null;
    if (shown !== null && (cardTermsDigest(shown.terms) !== shown.expect || !cardShowsScope(scope, shown.terms))) return { ok: false as const, reason: "changed" as const };
    // The "what changed" line a person read describes this exact route, or this yes isn't to what they read (route-change.ts).
    if (routeChangeProblem(store, taskId, scope)) return { ok: false as const, reason: "changed" as const };
    // A fast start is never a task from outside (github-import.ts): that takes the ordinary ceremony.
    if (fastStart !== undefined && issueImported(store, taskId)) return { ok: false as const, reason: "policy" as const, message: "A task from outside takes the ordinary approval." };

    // An unresolved scope cannot say exactly what would run, so nobody can
    // agree to it (foundations finding 16) — restatement is the road.
    if (scope.profileState === "unresolved") {
      return { ok: false as const, reason: "profile-unresolved" as const };
    }
    // A row that predates agent routing cannot take a NEW yes (v48): an
    // approval now names exactly which agent plans, builds, repairs, and
    // reviews, and this row names none — re-filing routes it.
    if (scope.routeEra == null) {
      return { ok: false as const, reason: "unrouted" as const };
    }

    if (store.refreshLaunchDraft(taskId, sawDigest)) return { ok: false as const, reason: "changed" as const };

    // SEPARATION OF DUTIES (v102): the project's rules, asked first so the
    // answer is words, not a silent refusal from the seal. Protected work
    // keeps each person's yes to these exact bytes and seals on the second.
    // Sprint 8: the organisation policy, before any vote is kept: a disallowed provider or model, or terms above the
    // permission ceiling, are refused in words that name the rule.
    const policy = store.scopePolicyRefusal(taskId);
    if (policy !== null) return { ok: false as const, reason: "policy" as const, message: policy };
    // A release scope's yes opens its authority record (release-once.md); say first why it can't.
    const releaseProblem = scope.releaseTerms == null ? null : releaseSealProblem(store, scope.releaseTerms);
    if (releaseProblem !== null) return { ok: false as const, reason: "policy" as const, message: releaseProblem };
    // A console session alone cannot approve a release. On a paired phone
    // standing is checked above, and the release card must still match.
    if (releaseCheckScope(scope) && authenticated.method !== "passkey" && authenticated.method !== "paired-device") {
      return { ok: false as const, reason: "policy" as const, message: RELEASE_PASSKEY_REQUIRED };
    }
    // Filed while CI still ran: nobody approves it before the plane read exact-head CI passing (round 1, finding 4).
    const ciHold = releaseCiHoldOf(store, taskId);
    if (ciHold !== null) return { ok: false as const, reason: "policy" as const, message: releaseCiHoldWords(ciHold) };
    const gate = store.approvalGate(taskId, by, "person", fingerprint);
    if (gate.verdict === "refuse") return { ok: false as const, reason: gate.reason };
    // A remembered password (cockpit B2) or bounded Passkey session window (ADR 0005) approves only everyday work:
    // one approver, standard permissions, terms a person filed. Protected work, escalated terms, release scopes, and
    // quarantined filings always require a fresh ceremony now.
    if ((authenticated.method === "fresh-password" || authenticated.method === "fresh-sso") && !freshlyApprovable(store, taskId, scope, gate.verdict === "seal" && !gate.protectedWork)) {
      return { ok: false as const, reason: "password-now" as const };
    }
    const routine = approvalWindowCovers(store, taskId, by);
    // How the person was proved, beside every yes they give (a vote kept for protected work, or the seal): a password
    // typed now, a re-check now, or a remembered one — with when, the credential generation and the exact digest.
    const proved = () => store.recordAction({ at: now.toISOString(), actor: by, repo: store.lookupRef(taskId)?.repo ?? null, taskId, runId: null, action: APPROVAL_PROOF,
      outcome: authenticated.method, source: "work", detail: passkeyVerified !== null
        ? passkeyProofDetail({ at: now, ...(authenticated.method === "paired-device" ? { provedAtMs: passkeyVerified.provedAtMs } : {}), generation: passkeyVerified.accountGeneration, digest: scope.digest, verb: "approve",
          credentialId: passkeyVerified.credentialId, pairedDeviceId: passkeyVerified.deviceId, be: passkeyVerified.be, bs: passkeyVerified.bs })
        : (fastStart === undefined ? approvalProofDetail : fastProofDetail(fastStart))(authenticated.at, store.accountOf(by)?.generation ?? 0, scope.digest,
          local === null ? undefined : { generation: local.localGeneration, transport: local.transport }) });
    /** Consumes a live assertion with this yes (or mints a paired-device release witness for a standing paired phone). */
    const consumePasskeyOrFail = (opensWindow: boolean): ApproveResult | null => {
      if (passkeyChecked === null) {
        if (passkeyVerified !== null && releaseCheckScope(scope)) {
          const witness = mintPairedDeviceApprovalWitness(store, {
            accountName: by, deviceId: passkeyVerified.deviceId, repo: repoNow, taskId, sawDigest: fingerprint ?? sawDigest, ...(binding && { binding }),
          });
          if (witness === null) return { ok: false as const, reason: "policy" as const, message: "This iPhone is no longer paired or your account changed." };
          passkeyApprovalWitness = witness;
        }
        return null;
      }
      const consumed = consumePasskeyAction(store, passkeyChecked, { repo: repoNow, now, ...(binding && { binding }), ...(opensWindow ? { startsLease: { minutes: deviceApprovalWindowMinutes(store, passkeyChecked.deviceId) } } : {}) });
      if (!consumed.ok) return { ok: false as const, reason: "policy" as const, message: consumed.message };
      passkeyVerified = consumed;
      passkeyApprovalWitness = consumed.approvalWitness;
      return null;
    };
    if (gate.verdict === "vote") {
      if (!fingerprint) return { ok: false as const, reason: "changed" as const };
      // The same person again adds nothing: no new vote, no proof row (and the approval roads refund a re-check).
      if (gate.already) return { ok: false as const, reason: "second-approver" as const, have: gate.have, need: gate.need, already: true };
      const passkeyErr = consumePasskeyOrFail(false);
      if (passkeyErr !== null) return passkeyErr;
      store.recordApprovalVote(taskId, scope.digest, by, now, authenticated.method, fingerprint);
      proved();
      return { ok: false as const, reason: "second-approver" as const, have: gate.have, need: gate.need, already: gate.already };
    }
    // The vote, the seal and its proof stand or fall together: a seal that is refused takes this yes back with it
    // (savepoint rolled back), so a refusal leaves nothing written — the approval roads may then refund a re-check.
    const refused: { result?: ApproveResult } = {};
    try {
      return store.savepoint(() => {
        const passkeyErr = consumePasskeyOrFail(routine);
        if (passkeyErr !== null) { refused.result = passkeyErr; throw refused; }
        if (gate.protectedWork) store.recordApprovalVote(taskId, scope.digest, by, now, authenticated.method, fingerprint);
        // SEAL, never re-resolve: the approval snapshots the stored working
        // profile — the exact bytes the digest the approver signed was bound
        // to. Routing saveScope here would re-run resolution and could sign a
        // profile nobody saw.
        const sealed = chat === undefined ? store.sealScopeApproval(taskId, by, now, mutation, undefined, undefined, passkeyApprovalWitness, fingerprint)
          : store.sealScopeApproval(taskId, by, now, mutation, { kind: "chat", modeDigest: chat.modeDigest, ...(shown === null ? {} : { card: "shown" as const, cardDigest: shown.expect, shownTerms: shown.terms }) }, "person", undefined, fingerprint);
        const approved = sealed ? store.getScope(taskId) : null;
        if (!sealed || approved === null) { refused.result = { ok: false as const, reason: sealed ? "no-scope" as const : "changed" as const }; throw refused; }
        proved();
        return { ok: true as const, scope: approved };
      });
    } catch (error) {
      if (error === refused && refused.result !== undefined) return refused.result;
      throw error;
    }
  });
}

/** The ledger act that records how an approval's person was proved (password-now, sso-now, fresh-password, fresh-sso). */
export const APPROVAL_PROOF = "approval proved";
/** The proof row's detail: when the person was proved, the generation, and the exact digest they said yes to. */
export const approvalProofDetail = (at: number, generation: number, digest: string, local?: { generation: number; transport: LocalTransport }): string =>
  `${new Date(at).toISOString()} · generation ${generation}${local === undefined ? "" : ` · local ${local.generation} ${local.transport}`} · digest ${digest}`;
/** A fast start's proof: the v1 record proofDetailOf reads, with the marker. `local` keeps the legacy words
 * localSealStandsSql reads, so a local owner's seal stands on the same rule. */
const fastProofDetail = ({ typed, ...fastStart }: { rule: string; at: string; typed?: { provider: string; event: string } }) => (at: number, generation: number, digest: string, local?: { generation: number; transport: LocalTransport }): string =>
  JSON.stringify({ v: 1, at: new Date(at).toISOString(), generation, digest, fastStart, ...(typed === undefined ? {} : { typed: { provider: typed.provider, event: typed.event } }), ...(local === undefined ? {} : { local: `proof · local ${local.generation} ${local.transport} · seal` }) });
/** The proof of THIS approval: the approver's own row for these exact bytes (never another approval's words). */
export function approvalProofOf(store: Store, taskId: string, by: string, digest: string): { method: string; at: string } | null {
  const rows = store.handle.prepare("SELECT outcome, detail FROM action_ledger WHERE task_id = ? AND action = ? AND actor = ? ORDER BY id DESC LIMIT 50").all(taskId, APPROVAL_PROOF, by);
  for (const row of rows) {
    const read = proofDetailOf(row["detail"]);
    if (read === null || read.digest !== digest) continue;
    return { method: String(row["outcome"]), at: read.at };
  }
  return null;
}

/** ADR 0005: whether a phone's approvals window (or a yes that opens one) may carry this approval: one approver, standard
 * permissions, not filed by a machine (freshlyApprovable), no release terms, and not protected work — protection read
 * from the project's rules and the declared paths directly, never from whether separation of duties is already met. */
export function approvalWindowCovers(store: Store, taskId: string, by: string): boolean {
  const scope = store.getScope(taskId);
  const repo = store.lookupRef(taskId)?.repo ?? null;
  if (scope === null || repo === null || scope.releaseTerms != null) return false;
  if (isProtectedWork(store.approvalRules(repo), [...scope.touches])) return false;
  return store.approvalGate(taskId, by, "person").verdict === "seal" && freshlyApprovable(store, taskId, scope, true);
}

/** Whether a remembered password may approve these terms: one approver (no protected work), standard permissions
 * (never escalated), and not filed by a coordinator, a lead or a scout (those keep their own password ceremony). */
export function freshlyApprovable(store: Store, taskId: string, scope: Scope, singleApprover: boolean): boolean {
  if (!singleApprover || releaseCheckScope(scope)) return false;
  if (scope.profile == null || levelOfProfile(scope.profile) === "escalated") return false;
  const ref = store.handle.prepare("SELECT coordinator_cid FROM task_ref WHERE backend = 'built-in' AND external_id = ?").get(taskId);
  if (ref === undefined || ref["coordinator_cid"] != null) return false;
  const via = store.handle.prepare("SELECT proposed_via FROM task_scope WHERE task_id = ?").get(taskId)?.["proposed_via"];
  return !quarantinedAuthor(typeof via === "string" ? via : null);
}

/**
 * Whether this task may be built.
 *
 * `changed` is the interesting answer and the reason the digest exists: the
 * scope was approved, and then somebody — possibly an agent, possibly the
 * operator, possibly a different session — rewrote it. The old yes does not
 * transfer.
 */
export function approvalOf(scope: Scope | null): Approval {
  if (scope === null) return { approved: false, reason: "never-proposed" };
  if (scope.approvedAt === null || scope.approvedBy === null) {
    return { approved: false, reason: "none" };
  }
  if (scope.approvedDigest !== scope.digest) return { approved: false, reason: "changed" };
  // A seal stands on a known authority (approval-policy plan §1.5): one left out or undefined, null (a row from before
  // the basis column) or a word this code doesn't write is no approval.
  if (scope.approvalBasis === undefined || scope.approvalBasis === null || !(APPROVAL_BASES as readonly string[]).includes(scope.approvalBasis)) {
    return { approved: false, reason: "none" };
  }
  // Phase 1: only people approve, so a lead's seal (including an old one a lead token made through the person's road,
  // which Store.getScope reads as `lead`) is no approval, and the person sees the Approve control again.
  if (scope.approvalBasis === "lead") return { approved: false, reason: "none" };
  return { approved: true, at: scope.approvedAt, by: scope.approvedBy };
}

/**
 * THE STRICT STORED-SCOPE PROJECTION (v48 integrity): the ONE reading of
 * a filed scope that a seal and every consent surface believe. Nothing
 * lenient stands in for it — the working profile and route are
 * re-parsed from their raw bytes with exact keys, safe integers, and
 * timer-safe clocks; the route's build and repair legs ARE the profile's
 * exact pairs; and the row's digest re-derives, complete, from these very values. A legacy row (no
 * route era) has no authority a person can newly agree to. One
 * disagreement is the words, and nothing — no nonce, no password field,
 * no approve action, no seal — is exposed on it.
 */
export type ScopeAuthority =
  | { ok: true; profile: ExecutionProfile; route: PhaseRoute; digest: string; authMode: AuthMode | null; chain?: ChainEntry[] }
  | { ok: false; reason: "terms" | "unrouted" | "unresolved" | "profile" | "chain" | "route" | "parity" | "digest" | "auth-mode"; problem: string };

/** What the strict projection reads OUTSIDE the row (atomic authority
 * closure): the operator's stored auth mode for a provider, strictly — a
 * present file that says neither word is a stated problem, never the
 * default a lenient read would coerce it to. Filing, consent, the seal,
 * and the spawn all hand in the same reader, so one broken file closes
 * every door in the same words. */
export type ScopeAuthorityEnv = {
  authMode?: (provider: ProviderId) => { ok: true; mode: AuthMode } | { ok: false; problem: string };
};

/**
 * THE PARITY every projection proves between a route and the profile and
 * terms it was filed beside (atomic authority closure): the build and
 * repair legs ARE the profile's exact pairs, and the route's signed risk
 * and quality ARE the row's — a row whose risk says high over a route
 * recommended for routine was not filed by this code, and neither the
 * seal, the consent door, nor the dispatch proof believes it. One
 * function, so the working side, the sealed side, and the last-mile
 * dispatch proof cannot drift. Null when everything agrees.
 */
export function routeParityProblem(
  route: PhaseRoute,
  profile: ExecutionProfile,
  terms: { riskLevel: RiskLevel; qualityMode: QualityMode },
): string | null {
  const buildLeg = legOf(route, "build");
  const repairLeg = legOf(route, "repair");
  const repairModel = profile.repairModel === "inherit" ? profile.model : profile.repairModel;
  if (buildLeg.provider !== profile.provider || buildLeg.model !== profile.model || repairLeg.provider !== profile.provider || repairLeg.model !== repairModel) {
    return `the route builds on ${buildLeg.provider} · ${buildLeg.model} (repair ${repairLeg.provider} · ${repairLeg.model}) but the agent profile says ${profile.provider} · ${profile.model} (repair ${profile.provider} · ${repairModel})`;
  }
  if (buildLeg.effort !== undefined && profile.effort !== undefined && buildLeg.effort !== profile.effort) {
    return `the route builds at ${buildLeg.effort} effort but the agent profile seals ${profile.effort} effort`;
  }
  if (repairLeg.effort !== undefined && profile.repairEffort !== undefined && repairLeg.effort !== profile.repairEffort) {
    return `the route repairs at ${repairLeg.effort} effort but the agent profile seals ${profile.repairEffort} repair effort`;
  }
  if (route.risk !== terms.riskLevel) {
    return `the route was recommended for ${route.risk} risk but the scope's risk level is ${terms.riskLevel}`;
  }
  if (route.qualityMode !== terms.qualityMode) {
    return `the route was recommended for ${route.qualityMode} quality but the scope's quality mode is ${terms.qualityMode}`;
  }
  return null;
}

// Recovery reuses this exact raw-terms check before considering saved evidence.
// Decoding authority does not renew approval or authorize a process-custody write.
export function scopeAuthorityOf(scope: Scope, env: ScopeAuthorityEnv = {}): ScopeAuthority {
  // THE RAW TERMS FIRST (raw authority repair): a row whose stored terms
  // or metadata do not read back exactly is no authority at all — not
  // the filtered, defaulted, or coerced reading of it.
  if (scope.termsProblem != null) {
    return { ok: false, reason: "terms", problem: `the scope's stored terms cannot be read exactly (${scope.termsProblem})` };
  }
  if (scope.routeEra == null) {
    return { ok: false, reason: "unrouted", problem: "this scope predates agent routing — its terms name no agent for any role; re-file it to route it under today's agents" };
  }
  if (scope.profileState === "unresolved") {
    return { ok: false, reason: "unresolved", problem: scope.unresolvedReason ?? "the scope cannot say exactly what would run" };
  }
  const profileJson = scope.profileJson === undefined ? (scope.profile == null ? null : canonicalProfileJson(scope.profile)) : scope.profileJson;
  const profile = profileFromJson(profileJson);
  if (profile === null) {
    return { ok: false, reason: "profile", problem: profileJson === null ? "the scope carries no agent profile" : "the scope's agent profile cannot be read exactly (unknown keys, an unsafe number, or a clock no timer can hold)" };
  }
  // Fallback agents: a current chain whose base IS this profile. An older
  // chain (v30-v114) holds no authority: saving the scope again re-files it.
  const chain = scope.proposedChainJson == null ? null : liveChainFromJson(scope.proposedChainJson);
  if (scope.proposedChainJson != null && (chain === null || profileDigestOf(chain[0]!.profile) !== profileDigestOf(profile))) {
    return { ok: false, reason: "chain", problem: "this scope named fallback agents from an older version, or they can't be read — save the scope again to choose its agents" };
  }
  const routeJson = scope.proposedRouteJson ?? null;
  const route = routeFromJson(routeJson);
  if (route === null) {
    return { ok: false, reason: "route", problem: routeJson === null ? "the scope was filed under agent routing but carries no route" : `the scope's agent route cannot be read exactly (${routeJsonProblem(routeJson)})` };
  }
  const parity = routeParityProblem(route, profile, { riskLevel: scope.riskLevel ?? "routine", qualityMode: scope.qualityMode ?? "default" });
  if (parity !== null) return { ok: false, reason: "parity", problem: parity };
  const digest = digestOf(
    { goal: scope.goal, outOfScope: scope.outOfScope, touches: scope.touches, budgetMicrousd: scope.budgetMicrousd, acceptance: scope.acceptance, candidate: scope.candidate ?? null, qualityMode: scope.qualityMode ?? "default", releaseTerms: scope.releaseTerms ?? null, releaseCheck: scope.releaseCheck ?? null, computerUse: scope.computerUse ?? null },
    chain === null ? profile : { chain, version: LIVE_CHAIN_VERSION },
    route,
  );
  if (digest !== scope.digest) {
    return { ok: false, reason: "digest", problem: "the scope's reference does not re-derive from its own terms, agents, and route — file it again" };
  }
  // THE AUTH MODE, strictly (atomic authority closure): the credential the
  // profile's provider would spend under is read through the caller's
  // strict reader — a present mode file that says neither word closes
  // the door in its words, never the default a lenient read would coerce
  // it to (the spawn reads the same way, so nothing sealed here spends
  // on a credential the operator never named).
  let authMode: AuthMode | null = null;
  if (env.authMode !== undefined) {
    const read = env.authMode(profile.provider);
    if (!read.ok) return { ok: false, reason: "auth-mode", problem: read.problem };
    authMode = read.mode;
    // The base was filed under one credential; a yes on another isn't a yes to these terms.
    if (chain !== null && chain[0]!.authMode !== authMode) return { ok: false, reason: "auth-mode", problem: "the agent's sign-in changed since this was filed — save the scope again" };
  }
  return { ok: true, profile, route, digest, authMode, ...(chain === null ? {} : { chain }) };
}

/** The approval sheet's release lines (release-once.md): the release in one sentence, then what asks again. */
export function releaseTermsSentence(terms: ReleaseTerms): string {
  if (!terms.policy.carry) return `Release ${terms.packageVersion} from pull request #${terms.pr} at ${terms.approvedSha.slice(0, 7)}. Every later commit asks for your approval again.`;
  const outside = !checksReachWide(terms.access) ? "" : " This project's checks don't run in the sandbox: those later test-only commits will run outside the sandbox without being shown to you first.";
  return `Release ${terms.packageVersion} from pull request #${terms.pr} at ${terms.approvedSha.slice(0, 7)}. Later commits on this pull request that only change tests, docs or the changelog ship without asking you again, until it merges or for 3 days. You'll see each one in the release summary.${outside}`;
}
/** The approval sheet's line for a release check purpose (pipeline-speed.md, P0): a release that can't carry. */
export function releaseCheckSentence(purpose: ReleaseCheckPurpose): string {
  return `Release ${purpose.packageVersion} from pull request #${purpose.pr} at ${purpose.approvedSha.slice(0, 7)}. Every later commit asks for your approval again. If Toolroll's own machine fails during the check, it reruns this same commit's check (at most twice).`;
}
/** What asks again, in full: the terms behind the sentence. */
export function releaseAsksAgainWords(terms: ReleaseTerms): string[] {
  const p = terms.policy;
  return [
    "A later commit asks again when it changes anything but unit tests, the journey scripts, docs under docs/, the README or the changelog;",
    "when it touches AGENTS.md, CLAUDE.md, SECURITY.md, agent or CI settings, the test harness, helpers or fixtures;",
    `when it deletes, renames or changes the mode of a file, adds a binary, a symlink or a submodule; when it changes the production build;`,
    `when more than ${p.limits.lines} lines or ${p.limits.files} files change after this approval, or ${p.limits.churn} lines of churn;`,
    ...(p.protectProject ? ["when it changes anything: this project is protected;"] : p.protectedPaths.length === 0 ? [] : [`when it changes a protected path: ${p.protectedPaths.join(", ")};`]),
    `and always once the deploy starts. Repository ${terms.repo}, branch ${terms.branch} into ${terms.base}, check grant ${terms.grant.id}, ${!checksReachWide(terms.access) ? "checks in the sandbox" : `checks outside the sandbox${terms.access === "sandboxed" ? "" : ` (${terms.access})`}, carried because the project allows it`}, until ${terms.expiresAt}.`,
  ];
}

/** Whether a scope is approved, in words (describeScope's last line, approval-summary.ts). */
export function describeApproval(approval: Approval): string {
  if (approval.approved) return `yes, by ${approval.by} at ${approval.at}`;
  if (approval.reason === "changed") {
    return "no — edited after approval; approve it again";
  }
  return "no — nothing will build this until somebody agrees to it";
}

// ---- Only a person approves (docs/plans/approval-policy.md, phase 1). Kept last: the freshness tripwire pins places.

export { personProof } from "./person-proof.js";
import { personProof } from "./person-proof.js";
import { isProtectedWork, protectedChanges } from "./approval-policy.js";
import { permissionPlainWords } from "./chat-terms.js";
import { limitRecognised } from "./exhaustion.js";
import { SUBSCRIPTION_CAPABLE } from "./keys.js";
import { purposeCheckMode, releaseCheckPurposeDigest, releaseTermsDigest, type ReleaseCheckPurpose, type ReleaseTerms } from "./contracts/release-terms.js";
import { CHECK_ACCESS_WIDTH, autoEvidenceOf, belongsToRelease, carriesUnsandboxed, carryCovers, checksReachWide, newestReleaseGeneration, releaseAuthorityOfTask, releaseAutoApproves, releaseSealProblem, releaseStateAt, type AutoEvidence, type ReleaseAuthority, type ReleaseCarry } from "./release-authority.js";

/** Whether the command running now is a machine's: the lead (its token), Grok Bot (its token), or a remote API run. Trusted context only. */
export const machineActing = (): boolean => currentActor()?.lead === true || currentActor()?.grok === true || activeRemote() !== null;

/** A proof row's detail, either form: the legacy text (`<at> · generation <n> · digest <d>`) or the versioned record
 * (`{"v":1,"at":…,"digest":…}`, more fields allowed). Any other shape is no proof. */
export function proofDetailOf(detail: unknown): { at: string; digest: string } | null {
  if (typeof detail !== "string") return null;
  if (detail.startsWith("{")) {
    try {
      const parsed = JSON.parse(detail) as Record<string, unknown>;
      if (parsed === null || typeof parsed !== "object" || parsed["v"] !== 1 || typeof parsed["at"] !== "string" || typeof parsed["digest"] !== "string") return null;
      if (Number.isNaN(Date.parse(parsed["at"])) || parsed["digest"] === "") return null;
      return { at: parsed["at"], digest: parsed["digest"] };
    } catch { return null; }
  }
  const parts = detail.split(" · ");
  // Easy-start C5: a local owner's proof names its local generation and transport between the two (approvalProofDetail).
  const local = parts.length === 4 ? parts.splice(2, 1)[0]! : null;
  if (local !== null && !/^local \d+ (browser|terminal)$/.test(local)) return null;
  if (parts.length !== 3 || !parts[2]!.startsWith("digest ") || !/^generation \d+$/.test(parts[1]!) || Number.isNaN(Date.parse(parts[0]!))) return null;
  return { at: parts[0]!, digest: parts[2]!.slice("digest ".length) };
}

/**
 * A person's approval of this task as it stands: approved, on the current digest, by the ceremony (`password`) or a
 * paired-chat tap (`chat`), with a person's proof recorded for that approver and those exact bytes. Release, deploy
 * and the protected-work counters ask this; a lead, a mode, a grant, a schedule or an approval with no proof is not
 * a person's.
 */
export function personApprovalOf(store: Store, taskId: string): { ok: true; by: string; at: string; method: string } | { ok: false; why: string } {
  const scope = store.getScope(taskId);
  if (scope === null || scope.approvedAt === null || scope.approvedBy === null || scope.approvedDigest === null) return { ok: false, why: "not approved yet" };
  if (scope.approvedDigest !== scope.digest) return { ok: false, why: "the approval is for different scope text" };
  const basis = scope.approvalBasis ?? null;
  if (basis === "lead") return { ok: false, why: "approved by the lead, not by a person" };
  if (basis === "lead-for-owner") return { ok: false, why: "approved by your lead, not by a person" };
  if (basis === "auto-check" || basis === "auto-green") return { ok: false, why: "approved automatically, not by a person" };
  if (basis !== "password" && basis !== "chat") return { ok: false, why: `approved by ${basis === null ? "an unknown road" : basis === "grant" ? "a flow" : basis}, not by a person` };
  const origin = sealOriginOf(store, taskId, scope.approvedBy, scope.approvedDigest, scope.approvedAt);
  if (origin.origin === "machine") return { ok: false, why: origin.lead ? "approved by the lead, not by a person" : "approved with a machine credential, not by a person" };
  if (origin.origin !== "person") return { ok: false, why: "no record shows a person approved these exact words; approve it again" };
  return { ok: true, by: scope.approvedBy, at: scope.approvedAt, method: origin.method };
}

export type DeployCheckApprovalMethod = "passkey" | "paired-device";

/**
 * The person approval method that allows a main release's deploy check to run outside the agent guard: the approved
 * commit, or a build's own commit of exactly its files (`tree`). That check starts a stricter sandbox of its own, and
 * macOS refuses one inside another, so it alone starts outside the agent guard (invoke.ts fencedCommands). An
 * automatic approval, other files, any other check, or a `command` the approval didn't name never does.
 */
export function deployCheckApprovalMethodOf(store: Store, taskId: string, { sha, tree }: { sha: string; tree: string | null }, command: Pick<VerifyCommand, "id" | "digest">): DeployCheckApprovalMethod | null {
  const scope = store.getScope(taskId), purpose = scope?.releaseCheck ?? null;
  if (purposeCheckMode(purpose) !== "deploy" || purpose!.access !== "unsandboxed" || (purpose!.approvedSha !== sha && purpose!.approvedTree !== tree)
    || purpose!.grant.id !== command.id || purpose!.grant.digest !== command.digest || store.liveVerifyCommand(purpose!.repo)?.id !== command.id
    || !checksOnlyRelease(scope, store.lookupRef(taskId)?.repo ?? null)) return null;
  const approval = personApprovalOf(store, taskId);
  if (!approval.ok || (approval.method !== "passkey" && approval.method !== "paired-device")) return null;
  return approval.method;
}

export function deployCheckGuardNote(method: DeployCheckApprovalMethod): string {
  return method === "paired-device"
    ? "This check runs outside the agent guard: a person approved this release from their paired iPhone (login-only passkey)."
    : "This check runs outside the agent guard: a person approved this release with their passkey.";
}

export function passkeyDeployCheckOf(store: Store, taskId: string, commit: { sha: string; tree: string | null }, command: Pick<VerifyCommand, "id" | "digest">): boolean {
  return deployCheckApprovalMethodOf(store, taskId, commit, command) !== null;
}

/**
 * Who made a seal that says it came through a person's road (`password`, `chat`), from the acts recorded AT THAT SEAL
 * (approval policy §1.5): the proof rows its approver left at the seal's own instant, and the lead's task act then.
 * - `machine`: any proof there that isn't a person's (a lead or remote token, or a word this code doesn't know), or the
 *   lead's act — fail closed, whatever its digest says;
 * - `person`: a person's proof there for these exact bytes (parsed, either form);
 * - `automation`: a standing order's firing that no person's proof stands behind;
 * - `unproven`: none of these (a seal from before proof rows): it dispatches as before, and is never a person's yes.
 * An older proof for the same bytes never vouches for a later seal. The dispatch belts ask the same in SQL
 * (approval-authority.ts).
 */
export function sealOriginOf(store: Store, taskId: string, by: string, digest: string, at: string):
  { origin: "machine"; lead: boolean } | { origin: "person"; method: string } | { origin: "automation" } | { origin: "unproven" } {
  const page = resultRowsOf(store);
  const scope = page?.scopes.get(taskId)?.[0];
  const loaded = scope?.["approved_by"] === by && scope["approved_at"] === at ? page : undefined;
  const rows = loaded ? loaded.proofs.filter(row => row["task_id"] === taskId) : store.handle.prepare("SELECT outcome, detail FROM action_ledger WHERE task_id = ? AND action = ? AND actor = ? AND at = ? ORDER BY id DESC").all(taskId, APPROVAL_PROOF, by, at);
  const leadAct = loaded ? loaded.lead.has(taskId) : store.handle.prepare(`SELECT 1 AS hit FROM task_act a JOIN task_ref r ON r.id = a.task_ref AND r.backend = 'built-in'
      WHERE r.external_id = ? AND a.act = 'approved' AND a.lead = 1 AND a.account = ? AND a.at = ?`).get(taskId, by, at) !== undefined;
  const machine = rows.filter(row => !personProof(String(row["outcome"])));
  if (leadAct || machine.length > 0) return { origin: "machine", lead: leadAct || machine.some(row => row["outcome"] === "lead-token") };
  const person = rows.find(row => proofDetailOf(row["detail"])?.digest === digest);
  if (person !== undefined) return { origin: "person", method: String(person["outcome"]) };
  if (store.handle.prepare("SELECT 1 AS hit FROM flow_trigger_event WHERE task = ? LIMIT 1").get(taskId) !== undefined) return { origin: "automation" };
  return { origin: "unproven" };
}

/** Text another machine wrote (a confirmed chat proposal, a coordinator, a scout): no mode, grant, remembered password
 * or chat tap seals it. The lead's own CLI text (`lead`) is not quarantined. */
export const quarantinedAuthor = (via: string | null | undefined): boolean => via === "mate" || via === "coordinator" || via === "scout";

// ------------------------------------------------------------------------------------------------------------------
// One approval per release (docs/plans/release-once.md): the ONE reader of release authority.

/** What a release task is about to do. */
export type ReleaseAction = "dispatch" | "deploy" | "merge" | "complete";
export type LiveRelease =
  | { applies: false }
  | { applies: true; ok: true; authority: ReleaseAuthority; carry: ReleaseCarry | null }
  | { applies: true; ok: false; why: string; authority: ReleaseAuthority | null };

/** Which states each action may start from (deploy and merge also resume their own reservation). */
const RELEASE_ACTION_STATES: Record<ReleaseAction, readonly string[]> = {
  dispatch: ["open"], complete: ["open"], deploy: ["open", "deploying"], merge: ["deploying", "merge-reserved"],
};

/**
 * Whether a task that belongs to a release authority may do `action` now. It applies to EVERY such task, whether its
 * seal is the person's own or `carried`, and requires all of: the authority's current generation (never superseded,
 * revoked or expired before it started); a state that fits the action; the task is the authority's current tip; the
 * anchor's seal is a person's (personApprovalOf, unchanged) on the exact sealed anchor digest; the anchor's approver is
 * still an active approver with access to the project; for a carried task, a carry row for exactly this task, scope
 * digest, candidate and generation; the release check grant and check access as sealed (access only ever the fence);
 * a sealed policy this runtime knows; and, for deploy and merge, no open main-check failure blocking a composed check.
 * A task that belongs to no release reads `applies: false` — the ordinary rules decide it.
 */
export function liveReleaseOf(store: Store, taskId: string, action: ReleaseAction, now: Date = new Date()): LiveRelease {
  const found = releaseAuthorityOfTask(store, taskId);
  if (found === null) return { applies: false };
  const { authority: a, carry } = found;
  const refuse = (why: string): LiveRelease => ({ applies: true, ok: false, why, authority: a });
  // A put-away task (v145, task-tidy.md), or a put-away anchor, deploys, merges and carries nothing: restore it first.
  if (taskArchived(store, taskId) || taskArchived(store, a.anchorTask)) return refuse("the release task is put away");
  // A cancelled task, or a cancelled anchor, the same: cancelling ends what its approval allows.
  if (taskCancelled(store, taskId) || taskCancelled(store, a.anchorTask)) return refuse("the release task was cancelled");
  const newest = newestReleaseGeneration(store, a.repo, a.version, a.pr);
  if (newest === null || newest.id !== a.id) return refuse("a newer approval of this release replaced this one");
  if (a.state === "superseded") return refuse("a newer approval of this release replaced this one");
  if (a.state === "revoked") return refuse(`${a.endedBy ?? "an approver"} stopped carrying commits for this release`);
  // Expiry stops every live state (security review): an operation already reserved finishes only through reconciliation.
  if (releaseStateAt(a, now) === "expired") return refuse("the release approval expired");
  if (a.state === "merged") return refuse("the release was already merged");
  if (!RELEASE_ACTION_STATES[action].includes(a.state)) return refuse(a.state === "open" ? "the release hasn't started deploying" : `the release is already ${a.state === "deploying" ? "deploying" : "merging"}`);
  if (a.tipTask !== taskId) return refuse("this is not the release's current commit");
  const anchor = store.getScope(a.anchorTask);
  // A person's yes, or the plane's own automatic one while the project still approves releases automatically.
  const person = releaseApprovalOf(store, a.anchorTask, now);
  if (!person.ok) return refuse(`the release approval no longer stands: ${person.why}`);
  if (anchor === null || anchor.approvedDigest !== a.anchorDigest || anchor.digest !== a.anchorDigest) return refuse("the release approval is for different words");
  const account = store.accountOf(person.by);
  if (account === null || account.revokedAt !== null || account.role !== "approver" || !store.accountCanAccess(person.by, a.repo)) return refuse(`${person.by} can no longer approve in this project`);
  const scope = store.getScope(taskId);
  if (scope === null || scope.approvedDigest !== scope.digest) return refuse("this task's approved words changed");
  if (carry !== null) {
    if (carry.authority !== a.id || scope.approvalBasis !== "carried" || carry.scopeDigest !== scope.digest || carry.toSha !== scope.candidate || scope.modeDigest !== `${a.id}:${carry.id}`) {
      return refuse("this commit's carry doesn't match its record");
    }
  } else if (scope.candidate !== a.approvedSha) return refuse("this task isn't the approved commit");
  const grant = store.liveVerifyCommand(a.repo);
  if (grant === null || grant.id !== a.verifyCommand || grant.digest !== a.verifyDigest) return refuse("the release check command changed since the approval");
  // The checks reach no further than at the approval. Wider than the sandbox, a carried commit stands only while both
  // the sealed and the current "Carry release approvals when checks aren't sandboxed" allow it (the stricter of the two).
  const access = store.projectCheckAccess(a.repo);
  const sealedWidth = CHECK_ACCESS_WIDTH[a.accessDigest], nowWidth = CHECK_ACCESS_WIDTH[access];
  if (sealedWidth === undefined || nowWidth === undefined || nowWidth > sealedWidth) return refuse(a.accessDigest === "sandboxed" ? "the project's checks no longer run in the sandbox" : "the project's checks reach further than when the release was approved");
  if (carry !== null && a.policy !== null && (checksReachWide(a.accessDigest) || checksReachWide(access)) && (!carryCovers(a.accessDigest, a.policy) || !carriesUnsandboxed(store, a.repo))) {
    return refuse("carrying release approvals when checks aren't sandboxed is off");
  }
  if (a.policy === null) return refuse("this Toolroll doesn't know the release's carry rules; update Toolroll first");
  if (action === "deploy" || action === "merge") {
    const debt = mainDebtProblem(store, a.repo, taskId);
    if (debt !== null) return refuse(debt);
  }
  return { applies: true, ok: true, authority: a, carry };
}

/**
 * Open main-check failures (the nightly full check, part 3) block the deploy and the merge of a release whose gate
 * check was composed from a targeted run: a full pass is needed first. Null when nothing blocks.
 */
export function mainDebtProblem(store: Store, repo: string, taskId: string): string | null {
  const open = Number(store.handle.prepare("SELECT COUNT(*) AS n FROM main_check_failure WHERE repo = ? AND cleared_at IS NULL").get(repo)?.["n"] ?? 0);
  if (open === 0) return null;
  const ref = store.lookupRef(taskId);
  if (ref === null) return null;
  const newest = store.handle.prepare(`SELECT a.mode FROM run r JOIN release_check_attempt a ON a.run = r.id
      WHERE r.task_ref = ? AND r.role = 'builder' ORDER BY r.id DESC LIMIT 1`).get(ref.id);
  if (newest === undefined || newest["mode"] !== "targeted") return null;
  return `the nightly full check on main has ${open} open failure${open === 1 ? "" : "s"}, so a check made from a re-run of what failed can't deploy; a full check has to pass first`;
}

/**
 * A deploy gate (docs/plans/chat-management.md §0a.5): a scope whose signed terms name a prepared candidate or carry
 * release terms. Both are in the scope digest and written at filing, before any release authority exists, so this is
 * read from the scope alone: a first approval and a fallback gate filed without --release are deploy gates too. From
 * chat it is approved only through the release card.
 */
export function deployGateScope(scope: Pick<Scope, "candidate" | "releaseTerms">): boolean {
  return (scope.candidate ?? null) !== null || (scope.releaseTerms ?? null) !== null;
}

/**
 * Whether a scope's check is a release's check (docs/plans/pipeline-speed.md, P0): it carries signed release terms, or a
 * release check purpose sealed with it. Read from the scope's signed fields only, independent of whether the release can
 * carry. It makes the check stricter (a complete, valid report; CI never stands in for its units) and, through
 * check-failure.ts recheckReleaseTask, lets the plane rerun the identical candidate after confirmed infrastructure; it
 * never carries a later commit or approves anything.
 */
export function releaseCheckScope(scope: Pick<Scope, "releaseTerms" | "releaseCheck"> | null): boolean {
  return scope !== null && ((scope.releaseTerms ?? null) !== null || (scope.releaseCheck ?? null) !== null);
}

/** Only a builder checking the exact commit named by the release can run without a provider.
 * The approval preview has no placement yet. Dispatch and admission also match the stored project. */
export function checksOnlyRelease(scope: Scope | null, repo?: string | null): boolean {
  if (scope?.candidate == null) return false;
  const release = scope.releaseCheck ?? scope.releaseTerms;
  return release != null && release.approvedSha === scope.candidate && (repo === undefined || repo === release.repo)
    && scopeAuthorityOf(scope).ok;
}

/**
 * The plane's own automatic approval of a release task (docs/plans/auto-approve-green.md), read the way the dispatch
 * belts read it (release-authority.ts autoSealSql): sealed `kind` on the current digest, its evidence row naming exactly
 * this task, kind, digest and candidate, a release task (candidate and terms signed in), the project's setting on now,
 * and the person who turned it on still an approver there. Never a person's approval.
 */
export function autoReleaseApprovalOf(store: Store, taskId: string, kind: "auto-check" | "auto-green"):
  { ok: true; by: string; at: string; evidence: AutoEvidence } | { ok: false; why: string } {
  const scope = store.getScope(taskId);
  const ref = store.lookupRef(taskId);
  if (scope === null || scope.approvedAt === null || scope.approvedBy === null || scope.approvedDigest === null) return { ok: false, why: "not approved yet" };
  if (scope.approvedDigest !== scope.digest) return { ok: false, why: "the approval is for different scope text" };
  if (scope.approvalBasis !== kind) return { ok: false, why: kind === "auto-green" ? "not approved automatically" : "not checking automatically" };
  if ((scope.candidate ?? null) === null || (scope.releaseTerms ?? null) === null || ref === null || ref.repo === null) return { ok: false, why: "only a release task is approved automatically" };
  const evidence = autoEvidenceOf(store, taskId, scope.modeDigest, kind);
  if (evidence === null || evidence.digest !== scope.approvedDigest || evidence.candidate !== scope.candidate || evidence.by !== scope.approvedBy) return { ok: false, why: "no record shows what approved it automatically" };
  if (!releaseAutoApproves(store, ref.repo)) return { ok: false, why: "approving releases automatically was turned off" };
  const account = store.accountOf(scope.approvedBy);
  if (account === null || account.revokedAt !== null || account.role !== "approver" || !store.accountCanAccess(scope.approvedBy, ref.repo)) return { ok: false, why: `${scope.approvedBy}, who turned on automatic release approval, can no longer approve in this project` };
  return { ok: true, by: scope.approvedBy, at: scope.approvedAt, evidence };
}

/** A release's approval: a person's (personApprovalOf, unchanged), or the plane's own `auto-green`. Only release
 * readers ask this (liveReleaseOf, and the deploy gates inside `toolroll release`); everything else asks for a person. */
export function releaseApprovalOf(store: Store, taskId: string, _now: Date = new Date()): { ok: true; by: string; at: string; method: string } | { ok: false; why: string } {
  const person = personApprovalOf(store, taskId);
  if (person.ok) return person;
  if (store.getScope(taskId)?.approvalBasis !== "auto-green") return person;
  const auto = autoReleaseApprovalOf(store, taskId, "auto-green");
  return auto.ok ? { ok: true, by: auto.by, at: auto.at, method: "auto-green" } : auto;
}

/** When a password typed at `at` (ISO) stops standing in, for a page's words (ISO); null when `at` isn't a time. Words
 * only: freshnessFor decides whether it stands in, at the moment of use. */
export function freshUntil(at: string): string | null {
  const ms = Date.parse(at);
  return Number.isFinite(ms) ? new Date(ms + FRESH_WINDOW_MS).toISOString() : null;
}

// ---- easy-start C5: what a local owner may approve ------------------------------------------------------------------

export type LocalApprovalRefusal = "local-mode-off" | "not-owner" | "no-scope" | "release" | "protected" | "escalated" | "coordinator" | "unsandboxed" | "imported";
const LOCAL_APPROVAL_WORDS: Readonly<Record<LocalApprovalRefusal, string>> = {
  "local-mode-off": "Local mode is off: approve with your password.",
  "not-owner": "Only this computer's owner approves here without a password.",
  "no-scope": "This task has no plan to approve yet.",
  release: "Releases and deploys need your password.",
  protected: "Protected work needs your password and a second approver.",
  escalated: "Work with wider permissions needs your password.",
  coordinator: "Work a coordinator filed needs your password.",
  unsandboxed: "This project's checks run without a sandbox, so approving needs your password.",
  // Not an approve refusal (approve keeps today's rule); the type needs words for it.
  imported: "A task from outside needs your password.",
};

/**
 * Whether the local owner may approve this task without a password (easy-start plan C5). ONE rule, read by the
 * preview (the task page's approve form and the chat review render no password field when it is ok), the chat
 * precheck (an empty field passes) and the seal itself (approve(), inside its transaction). Refused: local mode off or
 * another person; no plan; release or deploy terms; protected or two-person work; an escalated profile; work a
 * coordinator filed; a project whose checks are stored as unsandboxed (or a plan that sealed that). Plans a lead or
 * a scout proposed are allowed.
 */
export function localApprovalEligible(store: Store, by: string, taskId: string): { ok: true } | { ok: false; reason: LocalApprovalRefusal; message: string } {
  // The one rule, shared with completing a result (localWorkEligible, below).
  return localWorkEligible(store, by, taskId, { act: "approve" });
}

// ---- Fallback chains (fallback.ts). Kept last too.

/** A chain that may dispatch: version 2, a base and at least one fallback. An older chain is history, never this. */
export function liveChainFromJson(json: string | null): ChainEntry[] | null {
  const chain = chainFromJson(json, LIVE_CHAIN_VERSION);
  return chain === null || chain.length < 2 ? null : chain;
}

// The chain's four providers by name, here rather than provider-auth.ts: this file sits under the contracts, and that one
// loads every adapter.
const CHAIN_AGENT_NAMES: Readonly<Record<string, string>> = { claude: "Claude", codex: "Codex", gemini: "Gemini", openrouter: "OpenRouter" };

/** The chain in full, the words a yes agrees to: order, agent, model, how it bills, what it may do, and whether Toolroll
 * can see it run out. Every approval surface shows these lines; empty for a scope with no chain. */
export function chainTermsLines(scope: Pick<Scope, "proposedChainJson">): string[] {
  const chain = liveChainFromJson(scope.proposedChainJson ?? null);
  if (chain === null) return [];
  return [
    "If an agent runs out of its plan, the work moves to the next one here:",
    ...chain.map((entry, at) => {
      const paid = entry.authMode === "api-key" || (SUBSCRIPTION_CAPABLE as Record<string, boolean>)[entry.profile.provider] !== true;
      const last = at === chain.length - 1;
      return `${at + 1}. ${CHAIN_AGENT_NAMES[entry.profile.provider] ?? entry.profile.provider} ${entry.profile.model}, ${paid ? "on an API key, which spends money, and only while the project allows paid fallback" : "its plan"}; ${permissionPlainWords(entry.profile) ?? "agent permissions not known"}. ${last ? "Last in the chain." : limitRecognised(entry.profile.provider, entry.authMode) ? "Moves on when its plan runs out." : "Won't move on: Toolroll can't yet recognise this agent running out."}`;
    }),
  ];
}

// ---- Local owner, slice 0 (docs/plans/local-owner-acts.md): one work rule for a no-password act. Kept last.

/** What a local owner hears when a result isn't one it may accept without a password. */
const LOCAL_COMPLETION_WORDS: Readonly<Record<LocalApprovalRefusal, string>> = {
  "local-mode-off": "Local mode is off, so accepting this result needs your password.",
  "not-owner": "Only this computer's owner accepts results here without a password.",
  "no-scope": "This task has no plan, so accepting its result needs your password.",
  release: "Accepting a release needs your password.",
  protected: "This result is protected work, so accepting it needs your password and a second person.",
  escalated: "Work with wider permissions needs your password.",
  coordinator: "Work a coordinator filed needs your password to accept.",
  unsandboxed: "This project's checks run without a sandbox, so accepting needs your password.",
  // Not a completion refusal (completion keeps slice 0's rule); the type needs words for it.
  imported: "A task from outside needs your password to accept.",
};
/** What a local owner hears when a task isn't one it may ask a plan for without a password (local-owner slice 2). */
const LOCAL_PLAN_WORDS: Readonly<Record<LocalApprovalRefusal, string>> = {
  "local-mode-off": "Local mode is off, so asking for a plan needs your password.",
  "not-owner": "Only this computer's owner asks for plans here without a password.",
  "no-scope": "This task has nothing to plan yet.",
  release: "Planning a release needs your password.",
  protected: "This is protected work, so planning it needs your password.",
  escalated: "Work with wider permissions needs your password to plan.",
  coordinator: "Work a coordinator filed needs your password to plan.",
  unsandboxed: "This project's checks run without a sandbox, so planning needs your password.",
  imported: "A task from outside needs your password to plan.",
};
/** What a local owner hears when a task isn't one whose models it may change without a password (mac-change-models.md). */
const LOCAL_AGENTS_WORDS: Readonly<Record<LocalApprovalRefusal, string>> = {
  "local-mode-off": "Local mode is off, so changing this task's models needs your password.",
  "not-owner": "Only this computer's owner changes a task's models here without a password.",
  "no-scope": "This task has no plan yet.",
  release: "Changing a release's models needs your password.",
  protected: "This is protected work, so changing its models needs your password.",
  escalated: "Work with wider permissions needs your password to change its models.",
  coordinator: "Work a coordinator filed needs your password to change its models.",
  unsandboxed: "This project's checks run without a sandbox, so changing models needs your password.",
  imported: "A task from outside needs your password to change its models.",
};
/** What a local owner hears when a build isn't one it may retry without a password (local-owner slice 3). */
const LOCAL_RETRY_WORDS: Readonly<Record<LocalApprovalRefusal, string>> = {
  "local-mode-off": "Local mode is off, so retrying needs your password.",
  "not-owner": "Only this computer's owner retries builds here without a password.",
  "no-scope": "This task has no approved plan to build again.",
  release: "Retrying a release needs your password.",
  protected: "This is protected work, so retrying it needs your password.",
  escalated: "Work with wider permissions needs your password to retry.",
  coordinator: "Work a coordinator filed needs your password to retry.",
  unsandboxed: "This project's checks run without a sandbox, so retrying needs your password.",
  imported: "A task from outside needs your password to retry.",
};

/** What a local owner hears when a result isn't one it may send back without a password (the eight plan, F-lite). */
const LOCAL_REVISE_WORDS: Readonly<Record<LocalApprovalRefusal, string>> = {
  "local-mode-off": "Local mode is off, so sending this result back needs your password.",
  "not-owner": "Only this computer's owner sends results back here without a password.",
  "no-scope": "This task has no plan, so sending its result back needs your password.",
  release: "Sending a release back needs your password.",
  protected: "This result is protected work, so sending it back needs your password.",
  escalated: "Work with wider permissions needs your password to send back.",
  coordinator: "Work a coordinator filed needs your password to send back.",
  unsandboxed: "This project's checks run without a sandbox, so sending back needs your password.",
  // Not a send-back refusal (it keeps completion's rule); the type needs words for it.
  imported: "A task from outside needs your password to send back.",
};

/** The act a local owner's work rule is read for: approving a plan, or completing (accepting) a result whose build
 * changed `changed` (the build's own diff; null when it can't be read, which counts as protected). Sending a result back
 * (`revise`) is read exactly as completing it is. */
export type LocalWorkPurpose = { act: "approve" } | { act: "complete" | "revise"; changed: readonly string[] | null } | { act: "plan" } | { act: "retry" }
  /** Change one task's planner or builder from the Mac app (docs/plans/mac-change-models.md): asking for a plan's rule
   * exactly (a task that may have no plan yet), in its own words. */
  | { act: "agents" }
  /** The laptop road's seal of a Ship's own verify-only task (threads-everyday S7, D1): approve's rule, except that its
   * prepared candidate (the thread's imported commit) is what that task is, not a release's or a deploy's. */
  | { act: "ship" };

/**
 * Whether the local owner may do this act on this task without a password: ONE rule (easy-start C5, split out for
 * local-owner slice 0), read inside the act's own transaction. Both acts refuse: local mode off or another person;
 * release or deploy work; protected or two-person work; work a coordinator filed (or a task with no built-in record).
 * Approving also refuses no plan, an escalated profile and a project stored as unsandboxed (what a build may do, which
 * is what an approval agrees to). Completing reads release work from the release records too, and protected work from
 * what the result actually changed as well as what its scope declared (v102's rule: declared paths are only a promise).
 * Asking for a plan (local-owner slice 2) reads approve's rule for a task that may have no scope yet (no declared paths
 * count as protected; the task's own permission mode counts as escalated), the release records too, and also refuses a
 * task from outside (an imported issue): a new act, so no existing act changes. Retrying (slice 3) is approve's rule
 * exactly (work the owner could approve again now), plus the release records and a task from outside. Sending a result
 * back (the terminal's send back) is completion's rule exactly, in its own words.
 */
export function localWorkEligible(store: Store, by: string, taskId: string, purpose: LocalWorkPurpose): { ok: true } | { ok: false; reason: LocalApprovalRefusal; message: string } {
  const words = purpose.act === "approve" || purpose.act === "ship" ? LOCAL_APPROVAL_WORDS : purpose.act === "complete" ? LOCAL_COMPLETION_WORDS : purpose.act === "revise" ? LOCAL_REVISE_WORDS
    : purpose.act === "plan" ? LOCAL_PLAN_WORDS : purpose.act === "agents" ? LOCAL_AGENTS_WORDS : LOCAL_RETRY_WORDS;
  const no = (reason: LocalApprovalRefusal) => ({ ok: false as const, reason, message: words[reason] });
  if (!localModeOn(store)) return no("local-mode-off");
  const owner = store.handle.prepare("SELECT owner FROM local_mode WHERE id = 1").get()?.["owner"];
  if (owner !== by) return no("not-owner");
  const scope = store.getScope(taskId);
  if ((purpose.act === "approve" || purpose.act === "retry" || purpose.act === "ship") && scope === null) return no("no-scope");
  // A Ship's own task carries its candidate by construction (flexible-ship.ts fileAndSeal): only signed release terms or
  // a release check, or a release's own task, make it a release's.
  if (scope !== null && ((purpose.act !== "ship" && deployGateScope(scope)) || releaseCheckScope(scope))) return no("release");
  if (purpose.act !== "approve" && (belongsToRelease(store, taskId) || releaseAuthorityOfTask(store, taskId) !== null)) return no("release");
  const ref = store.handle.prepare("SELECT repo, coordinator_cid, permission_mode FROM task_ref WHERE backend = 'built-in' AND external_id = ?").get(taskId);
  // Retrying spends again under an existing yes: only on work the owner could approve again now (approve's own rule).
  if (purpose.act === "approve" || purpose.act === "retry" || purpose.act === "ship") {
    const gate = store.approvalGate(taskId, by, "person");
    if (gate.verdict !== "seal" || gate.protectedWork) return no("protected");
    if (scope!.profile == null || levelOfProfile(scope!.profile) === "escalated") return no("escalated");
  } else if (purpose.act === "plan" || purpose.act === "agents") {
    // Approve's rule, read for a task that may have no scope yet: protected or two-person work (no declared paths count
    // as protected), and an escalated profile or task-level permission mode.
    const gate = store.approvalGate(taskId, by, "person");
    if (gate.verdict !== "seal" || gate.protectedWork) return no("protected");
    if ((scope?.profile != null && levelOfProfile(scope.profile) === "escalated") || ref?.["permission_mode"] === "bypassPermissions") return no("escalated");
  } else if (ref !== undefined && ref["repo"] != null) {
    // Declared (no declared paths counts as protected) or actually changed (an unreadable diff counts as changed).
    const rules = store.approvalRules(String(ref["repo"]));
    if ((rules.protectProject || rules.protectedPaths.length > 0)
      && (isProtectedWork(rules, scope?.touches ?? []) || purpose.changed === null || protectedChanges(rules, purpose.changed).length > 0)) return no("protected");
  }
  if (ref === undefined || ref["coordinator_cid"] != null) return no("coordinator");
  // What the build may do was agreed at its approval; a result already built is judged by what it is and changed.
  if (purpose.act === "complete" || purpose.act === "revise") return { ok: true };
  // Asking for a plan (a new act, so no behaviour changes): never a task from outside (a GitHub import, or a revision of one).
  if ((purpose.act === "plan" || purpose.act === "agents" || purpose.act === "retry") && issueImported(store, taskId)) return no("imported");
  // The stored level, never the launch cap: a project saved as unsandboxed is refused even though local mode confines it.
  const stored = ref["repo"] == null ? undefined : store.handle.prepare("SELECT level FROM project_check_access WHERE repo = ?").get(ref["repo"])?.["level"];
  if (stored === "unsandboxed" || scope?.profile?.checkAccess === "unsandboxed") return no("unsandboxed");
  return { ok: true };
}

/** Whether a step-up was a password typed now (the widening acts: choosing the projects folder, adding a repository from
 * outside it). Passwordless, a remembered password, a one-use provider re-check and a local owner all fail it. */
export function typedPasswordNow(proved: { ok: true; method: AuthMethod } | { ok: false }): boolean {
  return proved.ok && proved.method === "password-now";
}

/**
 * Whether the project's active tools now are exactly the ones the approval at `approvedDigest` sealed (same names and
 * digests). False when the task has no repository, no seal row, or a seal that can't be read: none proves what was seen.
 */
export function agentChangeToolsUnchanged(store: Store, taskId: string, approvedDigest: string): boolean {
  const repo = store.lookupRef(taskId)?.repo ?? null;
  if (repo === null) return false;
  const row = store.handle.prepare("SELECT tools_json FROM tool_seal WHERE task = ? AND approved_digest = ?").get(taskId, approvedDigest);
  if (row === undefined || typeof row["tools_json"] !== "string") return false;
  let sealed: unknown;
  try { sealed = JSON.parse(row["tools_json"]); } catch { return false; }
  if (!Array.isArray(sealed)) return false;
  const seen: string[] = [];
  for (const one of sealed) {
    const entry = one as { name?: unknown; digest?: unknown } | null;
    if (entry === null || typeof entry !== "object" || typeof entry.name !== "string" || typeof entry.digest !== "string") return false;
    seen.push(JSON.stringify([entry.name, entry.digest]));
  }
  const today = store.projectTools(repo).map(one => JSON.stringify([one.name, one.digest]));
  if (seen.length !== today.length) return false;
  seen.sort(); today.sort();
  return seen.every((one, index) => one === today[index]);
}

/**
 * approve()'s narrow branch for the Mac app's model pick (docs/plans/mac-change-models.md), read in the seal's own
 * transaction: the scope carries a standing seal that just went stale (approved, at a digest other than the current
 * one), that seal was this same person's own yes on a person's road (the ceremony or a chat tap, never a mode, grant,
 * schedule, lead or automatic seal), and between that seal and the re-filed scope nothing but one agent changed
 * (agent-change-check.ts: the planner, or the builder with its repair twin; the route's terms, what builds may reach and
 * do, the chain and billing all as sealed). Every other approve() rule still applies after it.
 */
export function agentChangeSealAllowed(store: Store, by: string, taskId: string): boolean {
  const scope = store.getScope(taskId);
  if (scope === null || scope.approvedAt === null || scope.approvedDigest === null || scope.approvedDigest === scope.digest) return false;
  if (scope.approvedBy !== by || (scope.approvalBasis !== "password" && scope.approvalBasis !== "chat")) return false;
  // approve() seals today's project tools: carrying the yes over is only this person's yes to them when the tools the
  // old yes saw are exactly today's. A missing or damaged seal proves nothing (fails closed).
  if (!agentChangeToolsUnchanged(store, taskId, scope.approvedDigest)) return false;
  return agentOnlyChange(
    { routeJson: scope.approvedRouteJson, profile: scope.approvedProfile, chainJson: scope.approvedChainJson },
    { routeJson: scope.proposedRouteJson, profile: scope.profile, chainJson: scope.proposedChainJson },
    provider => store.agentsFor([provider])[0]?.billing ?? null,
  ).ok;
}
