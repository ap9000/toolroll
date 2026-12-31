import { stepPin } from "../contracts/workflow-steps.js";
import { liveSteps, stepMatches, stepProject } from "../workflow-steps-live.js";
import { EngineError } from "../engine-service.js";
import { authorizePhoneChange, BoundProofRequired, PhoneProofRequired, workflowNeedsLive, taskNeedsLive, taskChangeNeedsLive } from "./phone-policy.js";
/**
 * Gate 2 Companion Actions — Passkey Registration, Challenge Minting, Idempotency State Machine, and
 * Per-Verb Transactional Dispatch (`docs/adr/0005-passkey-phone-approvals.md`,
 * `docs/plans/companion-app/threat-model-and-routes.md` §3).
 *
 * Every high-trust mutation routes directly into Toolroll's real domain gate:
 *   - `task.approve` → `src/scope.ts:approve()` (never a release: that says ON_MAC)
 *   - `release.approve` → `src/release-approval.ts:approveReleaseCard()` around the same `approve()`, a live passkey only
 *   - `task.accept`  → `src/assignment.ts:acceptAndCompleteAsOperator()` (+ `completeAndOpenPullRequest` when `publish`)
 *   - `task.land`    → `src/local-landing.ts:land()`
 *   - `task.ship`    → `src/pull-request-flow.ts:mergeAsPerson()`
 *   - `task.resume`  → `src/task-control.ts:resumeTaskStop()` (the passkey verified and consumed with the resume)
 *
 * Every paired-device call runs under `PairedDevicePrincipal` (`requestFromThisComputer === false`), never over loopback.
 */

import { proveRunStopped } from "../stop-proof.js";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { readRuntimeUpdate } from "../toolroll-update.js";
import { updateStatus } from "../update-status.js";
import { PACKAGE_VERSION } from "../version.js";
import { acceptAndCompleteAsOperator, acceptWindowCovers, resultSessionAllowed, assignmentOf } from "../assignment.js";
import { answerSubagentQuestion } from "../subagent-work.js";
import { answerAgentQuestion } from "../agent-board.js";
import { isTaskChange, taskChangeBinding } from "./task-change.js";
import { phoneHold, stopCheck, taskQuestion } from "./task-question.js";
import { validateNote } from "../decision.js";
import { scanForSecrets } from "../evidence.js";
import { land, landingWords, readLanding, reconcileUnfinishedLandings, recoveryChoices, recoveryKeys, resolveUnresolvedLanding, sessionMayLand, unresolvedLandingOf, type LandingPlan, type UnresolvedResolveAction } from "../local-landing.js";
import { verifyApproverStanding, type VerifiedApprover } from "../principal.js";
import { completeAndOpenPullRequest, mergeAsPerson, pullRequestOnGitHub, pullRequestViewOf } from "../pull-request-flow.js";
import { approvalOf, approvalWindowCovers } from "../scope.js";
import { approvePlan, PLAN_UNAVAILABLE, planApprovalFor } from "../plan-approval.js";
import { changeFastApprovals, fastApprovalView } from "../fast-approvals.js";
import { approveReleaseCard, releaseApprovalCard, releaseTaskOf } from "../release-approval.js";
import { requestContext } from "../server/request-context.js";
import { canvasProjectId } from "../canvas-reads.js";
import { canvasIdKey } from "./canvas.js";
import { keyStatus } from "../keys.js";
import { changeWorkflow } from "../workflow-change.js";
import { EditProblem, workflowEdit } from "../workflow-edit.js";
import { workflowTries } from "../workflow-try.js";
import { workflowAdjusts } from "../workflow-adjust.js";
import { confirmWorkflow, onMac, previewWorkflow, workflowChallenge, workflowList, WorkflowFieldError } from "../workflow-start.js";
import { listAvailableSkills } from "../builtin-skills.js";
import { decideFlowCard, flowDefinitionOf } from "../flow-engine.js";
import { applySkillStepAction, readSkillStepSession, SkillStepError } from "../skill-step-runtime.js";
import { legacyWorkflowPresets } from "../new-task-workflows.js";
import { chooseFlowCard } from "../flow-send.js";
import { seesFlow } from "../flow-visible.js";
import { flowTextHash, phoneFlowCard, phoneFlowCardWire, type PhoneFlowCard } from "./flow-card.js";
import { markTypedByPerson, verifiedAuthor, type Store } from "../store.js";
import { resumeBindingOf, resumeTaskStop } from "../task-control.js";
import { isPhoneApprovalWindow, PHONE_APPROVAL_WINDOWS } from "../phone-approvals-schema.js";
import type { CompanionReadRuntime } from "./reads.js";
import { canSetCommandDefault, commandDefaultOn, commandSettings, dismissCommandNotice, savedCommands, setLiveCommands, stopSharedCommands } from "../live-detail.js";
import { phoneProjects } from "./projects.js";
import { deviceActors } from "../engine-service.js";
import type { PairedDevicePrincipal } from "./daemon.js";
import {
  claimDeviceIdempotency,
  consumePasskeyChallenge,
  DURABLE_RECEIPTS_PER_DEVICE,
  durableReceiptsOf,
  getDeviceIdempotency,
  getAccountPasskey,
  getPairedDevice,
  getPasskeyChallenge,
  insertAccountPasskey,
  listActiveAccountPasskeys,
  pruneDeviceIdempotency,
  prunePasskeyChallenges,
  readCompanionHostKeys,
  reconcileIdempotencyOnStartup,
  savePasskeyChallenge,
  settleDeviceIdempotency,
} from "./store.js";
import {
  acceptBindingOf,
  buildActionChallenge,
  canonicalJson,
  derivePasskeyUserHandle,
  minutesWords,
  normalizeAcceptNote,
  passkeyProofDetail,
  publishDestinationForRun,
  PASSKEY_CHALLENGE_TTL_MS,
  PASSKEY_ORIGIN,
  PASSKEY_RP_ID,
  PASSKEY_RP_NAME,
  randomChallenge32,
  sha256,
  updateBindingForStatus,
  verifyRegistrationResponse,
  type PasskeyVerb,
  type PublishDestination,
  type UpdatePasskeyAction,
  type VerbChallengeBinding,
  type WebAuthnAssertionPayload,
} from "./webauthn.js";
import {
  activePasskeyLease, coverageOf, sessionRequested, verifyBoundPhoneAction,
  clearPasskeyLeases,
  deviceApprovalWindowMinutes,
  phoneApprovalPolicyOf,
  phoneApprovalWords,
  loosens,
  renewPasskeyLease,
  setPhoneApprovalPolicy,
  startPasskeyLease,
  verifyPasskeyAction,
  type PasskeyActionProof,
  type PasskeyAssertionProof,
} from "./passkey-gate.js";
import type { PublishExec } from "../publish.js";
import type { Runner } from "../backend.js";

/** The ledger act an approvals unlock writes (who, which passkey, which phone, for how long). */
const APPROVALS_UNLOCKED_ACTION = "approvals unlocked";
/** The audit line a workflow act's passkey proof writes beside the flow's own decision line. */
const FLOW_PROVED_ACTION = "flow decision proved";
const FLOW_CHANGED = "This card changed since you opened it. Refresh and look again.";
const FLOW_NOT_YOURS = "This card doesn't wait on that from you now.";
const FLOW_ON_MAC = "Do this one on your Mac.";

/** Mac consent window duration for enrolling a passkey on an iPhone (5 minutes). */
export const PASSKEY_ENROLLMENT_WINDOW_MS = 5 * 60 * 1000;

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

export class CompanionActionError extends Error {
  constructor(
    readonly code:
      | "invalid_params"
      | "invalid_note"
      | "not_found"
      | "standing_revoked"
      | "enrollment_closed"
      | "no_passkey"
      | "passkey_failed"
      | "passkey_step_up_required"
      | "idempotency_key_conflict"
      | "in_progress"
      | "outcome_unknown"
      | "secret_in_message"
      | "refused"
      | "approvals_window_off"
      | "unavailable"
      | "not_operator"
      | "stale"
      /** Land / Ship: what the phone showed (and the passkey signed) is no longer what would happen. Nothing was done;
       * the phone shows the new terms for another look, never acts on them by itself. */
      | "changed"
      /** Merge: GitHub merged the pull request, but not into the base the passkey signed (recorded on the task). */
      | "merged_elsewhere",
    message: string,
  ) {
    super(message);
  }
}

type AgentSettings = ReturnType<typeof import("./agents.js").createCompanionAgents>;

export interface CompanionActionHandlers {
  agents?: ReturnType<AgentSettings>;
  passkeyStatus: (principal: PairedDevicePrincipal) => Promise<unknown> | unknown;
  passkeyLock: (principal: PairedDevicePrincipal) => Promise<unknown> | unknown;
  passkeyRegisterBegin: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => Promise<unknown> | unknown;
  passkeyRegisterFinish: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => Promise<unknown> | unknown;
  approvalChallenge: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => Promise<unknown> | unknown;
  taskApprove: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => Promise<unknown> | unknown;
  /** `release.approve`: the release card the phone read (its card digest), with a live passkey bound to that release. */
  releaseApprove: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => unknown;
  /** A workflow card for this approver (flow-card.ts), and acting on it with a fresh passkey tap bound to it. */
  workflowList: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => unknown;
  workflowOpen: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => unknown;
  workflowPreview: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => unknown;
  /** Flip an option, pause the schedule or leave merging to a person: what a signed-in person's tap may do alone. */
  workflowChange: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => unknown;
  workflowSay: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => unknown;
  workflowAdjust: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => unknown;
  workflowPresets: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => unknown;
  workflowSkillRead: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => unknown;
  workflowSkillAct: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => unknown;
  workflowConfirm: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => unknown;
  taskRespond: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => Promise<unknown>;
  flowCardRead: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => unknown;
  flowCardDecide: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => unknown;
  flowCardChoose: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => unknown;
  taskAccept: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => Promise<unknown> | unknown;
  taskLand: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => Promise<unknown> | unknown;
  taskShip: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => Promise<unknown> | unknown;
  /** `task.resume`: lift exactly one stop, inside this phone's approvals window or with a live passkey. */
  taskResume: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => Promise<unknown> | unknown;
  /** `passkey.policy`: this phone's approvals setting. Tightening needs nothing; loosening takes a live passkey. */
  passkeyPolicy: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => Promise<unknown> | unknown;
  /** `passkey.unlock`: one live passkey assertion opens this phone's approvals window (routine approve/accept only). */
  passkeyUnlock: (principal: PairedDevicePrincipal, params: Record<string, unknown>) => Promise<unknown> | unknown;
  /** Open a signed-in Mac consent window allowing an approver's iPhone to register a Passkey (it replaces the account's
   * open one). `windowId` names this window, so whoever opened it can close exactly it later. */
  openEnrollmentWindow: (accountName: string, deviceId?: string | null) => { expiresAtMs: number; windowId: string };
  /** Check whether an enrollment window is currently open for an account/device. */
  isEnrollmentOpen: (accountName: string, deviceId?: string | null) => boolean;
  /** Close the account's open enrollment window; with `windowId`, only while that very window is the open one. */
  closeEnrollmentWindow: (accountName: string, windowId?: string) => void;
  /** End approvals windows (passkey revoke, window change, device removal, lock): delegates to the gate's registry. */
  clearFreshLeases: (accountName?: string, deviceId?: string) => void;
  /** Sweep expired challenges & bounded idempotency retention (called on daemon startup & hourly sweep). */
  sweep: () => void;
}

export interface CompanionActionDeps {
  agents?: AgentSettings;
  runtime: CompanionReadRuntime;
  workspaceLabel: () => string;
  /** Called after a mutation commits so live UI subscribers refresh immediately. */
  onMutated?: () => void;
  /** Test/fork overrides for WebAuthn RP ID / origin and external runners. */
  rpId?: string;
  expectedOrigin?: string;
  git?: Runner;
  publishExec?: PublishExec;
  /** Merge from the phone (`ship`) is off (owner decision, 2026-11-29: GitHub can't condition a merge on its base, so
   * a retarget between the fresh read and the merge can't be prevented). The code path stays for later; only a test
   * turns it on. Production never sets this. */
  phoneMerge?: boolean;
}

/** What a phone hears when it approves a release on the plain approve road (an iPhone without the release card). It
 * never sends the person to the Mac, which can't approve a release either. No "changed" in it: the iPhone reads any refusal with that word as the changed-plan notice and asks again. */
export const RELEASE_NEEDS_CARD = "Open this release from Needs you to approve it. If it still can't be approved, update the Toolroll iPhone app.";

/** A release card the phone read no longer matches the one the Mac would approve. */
const RELEASE_CHANGED = "This release changed while you were reading it. Read it again.";

/** What a paired phone hears when it asks to merge: merging stays on the Mac for now. */
export const PHONE_MERGE_OFF = "Merging from iPhone is off for now. Merge it on your Mac.";

interface EnrollmentWindow {
  /** This window's own id (a later window for the same account or device gets a new one). */
  id: string;
  accountName: string;
  deviceId: string | null;
  expiresAtMs: number;
}

function parseAssertion(raw: unknown): WebAuthnAssertionPayload {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new CompanionActionError("invalid_params", "assertion object is required");
  }
  const obj = raw as Record<string, unknown>;
  const credentialId = obj["credentialId"];
  const clientDataJSON = obj["clientDataJSON"];
  const authenticatorData = obj["authenticatorData"];
  const signature = obj["signature"];
  const userHandle = obj["userHandle"];
  if (
    typeof credentialId !== "string" || credentialId.length === 0 ||
    typeof clientDataJSON !== "string" || clientDataJSON.length === 0 ||
    typeof authenticatorData !== "string" || authenticatorData.length === 0 ||
    typeof signature !== "string" || signature.length === 0 ||
    typeof userHandle !== "string" || userHandle.length === 0
  ) {
    throw new CompanionActionError("invalid_params", "assertion is missing required WebAuthn fields");
  }
  return { credentialId, clientDataJSON, authenticatorData, signature, userHandle };
}

function requireIdempotencyKey(params: Record<string, unknown>): string {
  const key = params["idempotencyKey"];
  if (typeof key !== "string" || !UUID_V4.test(key)) {
    throw new CompanionActionError("invalid_params", "idempotencyKey (UUIDv4) is required");
  }
  return key.toLowerCase();
}

function requireString(params: Record<string, unknown>, key: string): string {
  const val = params[key];
  if (typeof val !== "string" || val.length === 0) {
    throw new CompanionActionError("invalid_params", `${key} is required`);
  }
  return val;
}

/** What the phone shows before it asks for the passkey on a publish, a landing or a merge (display only; the binding is
 * what is signed). `lines`: the console's own sentences for the act. */
export type FinishTerms =
  | { kind: UnresolvedResolveAction; title: string; branch: string; commit: string; onto: string; recovery: Partial<ReturnType<typeof recoveryKeys>>; lines: string[] }
  | { kind: "open-pr"; title: string; target: string | null; destination: PublishDestination | null; lines: string[] }
  | { kind: "land" | "undo"; title: string; branch: string; commit: string | null; onto: string; checks: "passed" | "none"; handoff: boolean;
      remembers: boolean; lines: string[] }
  | { kind: "merge"; title: string; pr: number; url: string | null; head: string; method: string; githubRepo: string; base: string; checks: string | null;
      checksDetail: string | null; anyway: string | null; lines: string[] };

export function createCompanionActions(deps: CompanionActionDeps): CompanionActionHandlers {
  const { runtime } = deps;
  const store = runtime.store;
  const rpId = deps.rpId ?? PASSKEY_RP_ID;
  const expectedOrigin = deps.expectedOrigin ?? PASSKEY_ORIGIN;
  const windows = new Map<string, EnrollmentWindow>();
  const gate = deviceActors(runtime);
  /** Each live release challenge, by its challenge string: the exact card digest it was issued for, and to whom. The
   * passkey binding is the boundary's { verb, taskId, sawDigest } (plan fingerprint), and CI sits outside the scope
   * digest, so release.approve also requires the card digest it is sent to be the one this challenge was issued for. */
  const releaseChallenges = new Map<string, { cardDigest: string; taskId: string; accountName: string; deviceId: string; expiresAtMs: number }>();
  const stepSetup = () => ({ dir: runtime.options?.configDir ?? null, sortReady: keyStatus("openrouter", runtime.options?.connectionHome ?? homedir()).set });
  const tries = workflowTries({ store, clock: () => now(), setup: stepSetup, phone: true });
  const adjusts = workflowAdjusts({ store, clock: () => now(), setup: stepSetup });
  const pruneReleaseChallenges = (t: Date): void => {
    for (const [k, r] of releaseChallenges.entries()) if (t.getTime() > r.expiresAtMs) releaseChallenges.delete(k);
  };

  const clearFreshLeases = (accountName?: string, deviceId?: string): void => clearPasskeyLeases(store, accountName, deviceId);
  /** When this device's approvals window ends, or null (the gate's registry, re-checked now). */
  const windowUntil = (principal: PairedDevicePrincipal): string | null => {
    const lease = activePasskeyLease(store, principal.deviceId, principal.accountName, now());
    return lease === null ? null : new Date(lease.expiresAtMs).toISOString();
  };
  /** After a committed act: a live routine approve/accept opens the window (the gate decides); else what stands. */
  const windowAfter = (principal: PairedDevicePrincipal, proof: PasskeyActionProof): string | null => {
    // An act that rode the window committed: the window renews by use (its own setting only, up to its absolute end).
    if (proof.kind === "lease") renewPasskeyLease(store, { ...principal, id: proof.sessionId!, now: now() });
    return (proof.kind === "lease" ? null : startPasskeyLease(store, { deviceId: principal.deviceId, accountName: principal.accountName, challenge: proof.challenge }))
      ?? windowUntil(principal);
  };
  /** The proof a request carries: this device's approvals window (only where `lease` is allowed) or a live assertion. */
  const proofOf = (principal: PairedDevicePrincipal, params: Record<string, unknown>, lease: boolean): PasskeyActionProof => {
    if (sessionRequested(params)) {
      if (!lease) throw new CompanionActionError("passkey_step_up_required", "Confirm with your passkey for this action.");
      const active = activePasskeyLease(store, principal.deviceId, principal.accountName, now());
      return { kind: "lease", deviceId: principal.deviceId, sessionId: active?.id ?? "",
        ...(typeof params.challenge === "string" && params.challenge ? { challenge: params.challenge } : {}) };
    }
    return liveProofOf(principal, params);
  };
  const boundProof = (p: PairedDevicePrincipal, params: Record<string, unknown>) => {
    requireString(params, "challenge");
    return proofOf(p, params, true);
  };
  const liveProofOf = (principal: PairedDevicePrincipal, params: Record<string, unknown>): PasskeyAssertionProof =>
    ({ kind: "assertion", deviceId: principal.deviceId, challenge: requireString(params, "challenge"), assertion: parseAssertion(params["assertion"]), rpId, expectedOrigin });
  /** An unlock's length: the phone may ask for less than the Mac's window, never more. */
  const unlockMinutes = (params: Record<string, unknown>, windowMinutes: number): number => {
    if (params.coverage === 1) windowMinutes = Math.min(60, windowMinutes);
    const raw = params["minutes"];
    if (raw === undefined || raw === null) return windowMinutes;
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0) throw new CompanionActionError("invalid_params", "minutes must be a positive whole number");
    return Math.min(raw, windowMinutes);
  };
  const unlockBinding = (params: Record<string, unknown>, minutes: number): VerbChallengeBinding =>
    params.coverage === 1 ? { verb: "unlock", coverage: 1, minutes, hardMinutes: minutes, idleMinutes: 15 } : { verb: "unlock", minutes };
  const windowOff = (): CompanionActionError =>
    new CompanionActionError("approvals_window_off", "Your Mac asks for your passkey on every approval, so approvals can't be unlocked.");

  // Startup reconciliation (threat-model-and-routes.md §3): move lingering in_flight rows to unknown.
  if (savedCommands(store, null) !== null) store.transact(() => stopSharedCommands(store, runtime.clock()));
  reconcileIdempotencyOnStartup(store.handle, runtime.clock());
  pruneDeviceIdempotency(store.handle, runtime.clock());
  prunePasskeyChallenges(store.handle, runtime.clock());

  function now(): Date {
    return runtime.clock();
  }

  function standsApprover(principal: PairedDevicePrincipal): { accountName: string; account: NonNullable<ReturnType<typeof store.accountOf>>; who: VerifiedApprover; deviceName: string } {
    const accountName = principal.accountName;
    if (!gate.stands(principal)) throw new CompanionActionError("standing_revoked", "This iPhone is no longer paired.");
    const device = getPairedDevice(store.handle, principal.deviceId)!;
    const account = store.accountOf(accountName);
    if (account === null || account.role !== "approver") {
      throw new CompanionActionError("refused", "Only an approver account can authorize actions from iPhone.");
    }
    const repos = store.knownRepos().filter(r => runtime.visible(r) && store.accountCanAccess(accountName, r));
    const verified = verifyApproverStanding(store, accountName, account.generation, repos);
    if (!verified.ok) {
      throw new CompanionActionError("standing_revoked", "Your account standing changed. Pair again.");
    }
    return { accountName, account, who: verified.who, deviceName: device.deviceName };
  }

  function isEnrollmentOpen(accountName: string, deviceId: string | null = null): boolean {
    const win = windows.get(accountName);
    if (win === undefined) return false;
    if (now().getTime() > win.expiresAtMs) {
      windows.delete(accountName);
      return false;
    }
    return win.deviceId === null || deviceId === null || win.deviceId === deviceId;
  }

  function openEnrollmentWindow(accountName: string, deviceId: string | null = null): { expiresAtMs: number; windowId: string } {
    const expiresAtMs = now().getTime() + PASSKEY_ENROLLMENT_WINDOW_MS;
    const id = randomUUID();
    windows.set(accountName, { id, accountName, deviceId, expiresAtMs });
    return { expiresAtMs, windowId: id };
  }

  function closeEnrollmentWindow(accountName: string, windowId?: string): void {
    if (windowId !== undefined && windows.get(accountName)?.id !== windowId) return;
    windows.delete(accountName);
  }

  class RetryResult extends CompanionActionError {}

  /**
   * Runs a Gate 2 mutation under the `device_idempotency` state machine (conflict / in_flight / completed / unknown).
   * A finished request's outcome is stored discriminated: a replay returns the same result, or throws the same error.
   * `unknown` only when the outcome may have happened without being confirmed: a domain answer of `outcome_unknown`
   * (an external effect that ran but couldn't be read back) or an unexpected exception. Every other refusal is a
   * definite failure, replayed as that error.
   */
  async function withIdempotency<T>(
    principal: PairedDevicePrincipal,
    method: string,
    idempotencyKey: string,
    canonicalTarget: Record<string, unknown>,
    work: () => Promise<T> | T,
  ): Promise<T> {
    const requestHash = sha256(canonicalJson({ method, target: canonicalTarget })).toString("hex");
    const claim = claimDeviceIdempotency(store.handle, { deviceId: principal.deviceId, idempotencyKey, method, requestHash, now: now() });
    if (claim.status === "conflict") {
      throw new CompanionActionError("idempotency_key_conflict", "This idempotency key was already used for a different request.");
    }
    if (claim.status === "in_flight") throw new CompanionActionError("in_progress", "That action is already running on your Mac.");
    if (claim.status === "unknown") {
      throw new CompanionActionError("outcome_unknown", "The previous attempt didn't finish cleanly. Refresh to check the current state.");
    }
    if (claim.status === "completed") {
      const stored = JSON.parse(claim.outcomeJson) as { kind?: unknown; value?: unknown; code?: unknown; message?: unknown };
      if (stored.kind === "ok") return stored.value as T;
      if (stored.kind === "error" && typeof stored.code === "string" && typeof stored.message === "string") {
        throw new CompanionActionError(stored.code as CompanionActionError["code"], stored.message);
      }
      throw new CompanionActionError("outcome_unknown", "The previous attempt didn't finish cleanly. Refresh to check the current state.");
    }
    const settle = (state: "completed" | "unknown", outcome: unknown): void => {
      settleDeviceIdempotency(store.handle, principal.deviceId, idempotencyKey, state, outcome === null ? null : JSON.stringify(outcome), now());
      pruneDeviceIdempotency(store.handle, now());
    };
    let outcome: T;
    try {
      outcome = await work();
    } catch (error) {
      // A proof request or a rolled-back acceptance leaves the same key available to the phone.
      if (error instanceof PhoneProofRequired || error instanceof BoundProofRequired || error instanceof RetryResult) {
        store.handle.prepare("DELETE FROM device_idempotency WHERE device_id=? AND idempotency_key=? AND state='in_flight'")
          .run(principal.deviceId, idempotencyKey);
        throw error;
      }
      const refusal = error instanceof EngineError && error.code === "passkey_failed"
        ? new CompanionActionError("passkey_failed", error.message) : error;
      if (refusal instanceof CompanionActionError && refusal.code !== "outcome_unknown") {
        settle("completed", { kind: "error", code: refusal.code, message: refusal.message });
        throw refusal;
      }
      settle("unknown", null);
      if (error instanceof CompanionActionError) throw error;
      throw new CompanionActionError("outcome_unknown", "Something went wrong on your Mac. Refresh to check the current state.");
    }
    settle("completed", { kind: "ok", value: outcome });
    return outcome;
  }

  /** One verb: the device's standing, its idempotency key, then the work under the state machine (live UI refreshed after). */
  // ---- Workflow cards from the phone (flow-card.ts) --------------------------------------------------------------

  /** The projects this account may see now, read as the account (as familyInView reads a task): the served and saved
   * projects too, since a project may hold flows and no task yet. */
  const flowReposOf = (accountName: string): string[] => requestContext.run({ csrf: "", returnTo: "/", actor: accountName }, () =>
    [...new Set([...runtime.managedRepos(), ...store.listProjects().map(one => one.path), ...store.knownRepos()])]
      .filter(repo => runtime.visible(repo) && store.accountCanAccess(accountName, repo)));
  const positiveId = (params: Record<string, unknown>, key: string): number => {
    const raw = params[key];
    if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw <= 0) throw new CompanionActionError("invalid_params", `${key} must be a positive whole number`);
    return raw;
  };
  /** The card this approver may read, or not_found (missing and out of view answer alike). */
  function flowCardIn(accountName: string, params: Record<string, unknown>, questions = false): PhoneFlowCard {
    const read = phoneFlowCard(store, positiveId(params, "flow"), positiveId(params, "card"), { name: accountName }, flowReposOf(accountName), runtime.options?.configDir ?? null, questions);
    if (read === null) throw new CompanionActionError("not_found", "No such workflow card.");
    return read;
  }
  function workflowActor(principal: PairedDevicePrincipal) {
    const { accountName, account } = standsApprover(principal);
    const repos = requestContext.run({ csrf: "", returnTo: "/", actor: accountName }, () =>
      runtime.managedRepos().filter(repo => runtime.visible(repo) && store.accountCanAccess(accountName, repo)));
    const checked = verifyApproverStanding(store, accountName, account.generation, repos, "personal");
    if (!checked.ok) throw new CompanionActionError("standing_revoked", "Reconnect this phone.");
    return checked.who;
  }
  function flowWrite<T>(principal: PairedDevicePrincipal, params: Record<string, unknown>, write: (proof: PasskeyActionProof) => T): T {
    const { result, proof } = store.transact(() => {
      const proof = boundProof(principal, params);
      return { result: write(proof), proof };
    });
    if (proof.kind === "lease" && proof.sessionId) renewPasskeyLease(store, { ...principal, id: proof.sessionId, now: now() });
    return result;
  }

  function workflowCall<T>(work: () => T): T {
    try { return work(); }
    catch (error) {
      if (error instanceof CompanionActionError || error instanceof PhoneProofRequired || error instanceof BoundProofRequired) throw error;
      if (error instanceof WorkflowFieldError || error instanceof EditProblem) throw new CompanionActionError("invalid_params", JSON.stringify(error.feedback));
      if (error instanceof Error && error.message === onMac) throw new CompanionActionError("refused", onMac);
      throw new CompanionActionError("changed", "Couldn’t verify this workflow. Review it again.");
    }
  }

  function flowEligible(read: { flow: PhoneFlowCard["flow"]; row: Pick<PhoneFlowCard["row"], "primaryTask"> }, at: Date) {
    const definition = flowDefinitionOf(read.flow);
    if (!definition || workflowNeedsLive(store, read.flow.repo, definition)) return false;
    const task = read.row.primaryTask;
    if (!task) return true;
    const run = assignmentOf(store, task, at, { principal: "operator", repos: [read.flow.repo] }, runtime.evidenceRoot)?.receipt?.runId;
    return !!run && resultSessionAllowed(store, task, run, runtime.evidenceRoot);
  }

  function flowNoteOf(params: Record<string, unknown>): string | null {
    const raw = params["note"];
    if (raw === undefined || raw === null) return null;
    if (typeof raw !== "string") throw new CompanionActionError("invalid_params", "note must be text");
    const trimmed = raw.trim();
    if (trimmed === "") return null;
    if (scanForSecrets(trimmed).length > 0) {
      throw new CompanionActionError("secret_in_message", "That looks like it contains a password or key, so nothing was sent. Remove it and try again.");
    }
    const checked = validateNote(trimmed);
    if (!checked.ok) throw new CompanionActionError("invalid_note", `Your note couldn't be saved (${checked.problem}).`);
    return checked.note;
  }
  function taskResponse(params: Record<string, unknown>) {
    const action = params["action"], taskId = requireString(params, "task");
    if (store.isDemo() || !TASK_ID.test(taskId) || (action !== "task-reply" && action !== "release-hold" && action !== "check-stop"))
      throw new CompanionActionError("refused", "This task action isn’t available.");
    const note = flowNoteOf(params);
    if (action === "task-reply" ? !note || note.length > 1500 : note !== null)
      throw new CompanionActionError("invalid_note", "Write an answer of up to 1,500 characters.");
    const binding = { verb: "flow", action, taskId, target: positiveId(params, "target"),
      runId: action === "task-reply" ? positiveId(params, "run") : null,
      sawDigest: requireString(params, "digest"), noteHash: flowTextHash(note) } as const;
    return { binding, note };
  }

  function checkTaskResponse(account: string, { binding }: ReturnType<typeof taskResponse>, at: Date) {
    const { taskId, action, runId, target, sawDigest } = binding;
    const task = familyInView(runtime, account, taskId, true).current;
    if (task.id === taskId && task.repo && task.state !== "cancelled" && action === "check-stop" && stopCheck(store, task.refId, target)?.digest === sawDigest) {
      return { task, release: null };
    }
    if (task.id === taskId && task.repo !== null && (action === "release-hold" || task.state !== "done") && task.state !== "cancelled") {
      if (action === "task-reply") {
        const ask = taskQuestion(store, task.refId, task.repo, runId);
        if (ask && !ask.closed && ask.id === target && ask.digest === sawDigest) return { task, release: null };
      } else if (action === "release-hold") {
        const held = phoneHold(store, task.refId, task.repo, at);
        if (held?.offer.id === target && held.offer.digest === sawDigest) return { task, release: held };
      }
    }
    throw new CompanionActionError("changed", "This task changed. Review it again.");
  }

  type FlowFields =
    | { action: "decide"; decision: "approve" | "send-back"; note: string | null }
    | { action: "choose"; entry: number; choice: number | null; label: string | null; note: string | null };
  /** The act's own fields, normalized the same way for the challenge and the act. */
  function flowFieldsOf(action: "decide" | "choose", params: Record<string, unknown>): FlowFields {
    if (params["draft"] !== undefined) throw new CompanionActionError("invalid_params", "Edit the draft on your Mac.");
    const note = flowNoteOf(params);
    if (action === "decide") {
      const decision = params["decision"];
      if (decision !== "approve" && decision !== "send-back") throw new CompanionActionError("invalid_params", "decision must be approve or send-back");
      return { action, decision, note };
    }
    const entry = positiveId(params, "entry");
    const rawChoice = params["choice"];
    const choice = rawChoice === undefined || rawChoice === null ? null
      : typeof rawChoice === "number" && Number.isInteger(rawChoice) && rawChoice >= 0 && rawChoice <= 9 ? rawChoice
        : (() => { throw new CompanionActionError("invalid_params", "choice must be an option's place"); })();
    const rawLabel = params["label"];
    const label = rawLabel === undefined || rawLabel === null ? null : typeof rawLabel === "string" ? rawLabel
      : (() => { throw new CompanionActionError("invalid_params", "label must be text"); })();
    if ((choice === null) !== (label === null)) throw new CompanionActionError("invalid_params", "An option needs its place and its words.");
    if (choice === null && note === null) throw new CompanionActionError("invalid_params", "Say what you'd change.");
    // An option goes as chosen; words beside it would be dropped by the flow, so they are refused instead.
    if (choice !== null && note !== null) throw new CompanionActionError("invalid_params", "Choose an option, or reply in your own words, not both.");
    return { action, entry, choice, label, note };
  }
  /** The binding a workflow act's proof must carry, from the card as it stands and the act's fields: refused unless the
   * card waits on this act from this person now. */
  function flowBindingOf(read: PhoneFlowCard, action: "decide" | "choose", fields: FlowFields, step?: unknown): Extract<VerbChallengeBinding, { verb: "flow" }> {
    const common = { verb: "flow" as const, flowId: read.flow.id, cardId: read.row.id, title: read.row.title, flowName: read.flow.name,
      sawDigest: step === undefined ? read.digest : flowTextHash(JSON.stringify([read.digest, stepPin.parse(step)])) };
    if (read.ask === "elsewhere") throw new CompanionActionError("refused", read.said ?? FLOW_ON_MAC);
    if (fields.action === "decide") {
      if (action !== "decide" || read.ask !== "decide") throw new CompanionActionError("refused", FLOW_NOT_YOURS);
      return { ...common, action: "decide", decision: fields.decision, noteHash: flowTextHash(fields.note), draftHash: flowTextHash(null) };
    }
    if (action !== "choose" || (read.ask !== "choose" && read.ask !== "reply")) throw new CompanionActionError("refused", FLOW_NOT_YOURS);
    if (read.helper && (fields.note?.length ?? 0) > 2000)
      throw new CompanionActionError("invalid_note", "Shorten your answer to 2,000 characters.");
    const choose = read.card.choose;
    if (choose === null || choose === undefined || choose.entry !== fields.entry) throw new CompanionActionError("changed", FLOW_CHANGED);
    if (fields.choice !== null) {
      const option = choose.options.find(one => one.choice === fields.choice);
      if (read.ask !== "choose" || option === undefined || option.label !== fields.label) throw new CompanionActionError("changed", FLOW_CHANGED);
    } else if (choose.reply !== true) {
      // A reply goes only where this zone sends replies.
      throw new CompanionActionError("refused", "Choose one of the options; this step doesn't take a reply.");
    }
    return { ...common, action: "choose", entry: fields.entry, choice: fields.choice, label: fields.label, noteHash: flowTextHash(fields.note) };
  }
  class FlowRefusal extends Error {}
  /** One workflow act: idempotent; inside one transaction the card again, its digest, the act it allows, the bound
   * proof consumed, the audit line and the decision itself; a refused decision rolls the proof back. */
  async function flowAct(principal: PairedDevicePrincipal, params: Record<string, unknown>, action: "decide" | "choose"): Promise<unknown> {
    if (store.isDemo()) throw new CompanionActionError("refused", "The demo authorizes nothing.");
    const flowId = positiveId(params, "flow"), cardId = positiveId(params, "card");
    const saw = requireString(params, "digest");
    const fields = flowFieldsOf(action, params);
    const target = { flowId, cardId, digest: saw, ...fields, step: params["step"] };
    return perform(principal, params, `flow.card.${action}`, target, ({ accountName }) => {
      try {
        return flowWrite(principal, params, proof => {
          const at = now();
          const read = flowCardIn(accountName, { flow: flowId, card: cardId }, action === "choose");
          if (params["step"] !== undefined && !stepMatches(store, at, accountName, params["step"], `flow.card.${action}`, { flow: flowId, card: cardId }))
            throw new CompanionActionError("changed", FLOW_CHANGED);
          if (read.digest !== saw) throw new CompanionActionError("changed", FLOW_CHANGED);
          if (proof.kind === "lease" && !flowEligible(read, at)) throw new BoundProofRequired();
          const binding = flowBindingOf(read, action, fields, params["step"]);
          const verified = verifyBoundPhoneAction(store, { accountName, repo: read.flow.repo, verb: "flow", expectedBinding: binding, proof, now: at });
          if (!verified.ok && proof.kind === "lease") throw new BoundProofRequired();
          if (!verified.ok) throw new CompanionActionError("passkey_failed", verified.message);
          store.recordAction({ at: at.toISOString(), actor: accountName, repo: read.flow.repo, taskId: read.row.primaryTask, runId: null, action: FLOW_PROVED_ACTION, outcome: proof.kind === "lease" ? "passkey-fresh" : "passkey", source: "request",
            detail: passkeyProofDetail({ at, provedAtMs: verified.provedAtMs, generation: verified.accountGeneration, digest: read.digest, verb: "flow", credentialId: verified.credentialId,
              pairedDeviceId: verified.deviceId, be: verified.be, bs: verified.bs }) });
          if (read.helper && fields.action === "choose") {
            const result = answerSubagentQuestion(store, read.helper.id, { by: accountName, via: "phone",
              choice: fields.choice === null ? null : read.helper.options[fields.choice]!, text: fields.note }, at);
            if (!result.ok) throw new FlowRefusal(result.said);
            return result;
          }
          const repos = flowReposOf(accountName);
          const done = fields.action === "decide"
            ? decideFlowCard(store, { card: cardId, decision: fields.decision, note: fields.note, words: "own", actor: accountName, repos, evidenceRoot: runtime.evidenceRoot, entry: read.row.entry, where: "the iPhone" }, at)
            : chooseFlowCard(store, { card: cardId, entry: fields.entry, choice: fields.choice, ...(fields.label === null ? {} : { label: fields.label }), note: fields.note, words: "own",
              actor: accountName, where: "the iPhone", repos, evidenceRoot: runtime.evidenceRoot }, at);
          if (!done.ok) throw new FlowRefusal(done.message);
          return { ok: true, said: done.said };
        });
      } catch (error) {
        if (error instanceof FlowRefusal) throw new CompanionActionError("refused", error.message);
        throw error;
      }
    });
  }

  async function perform<T>(
    principal: PairedDevicePrincipal,
    params: Record<string, unknown>,
    method: string,
    target: Record<string, unknown>,
    work: (standing: ReturnType<typeof standsApprover>) => Promise<T> | T,
  ): Promise<T> {
    const standing = standsApprover(principal);
    const idempotencyKey = requireIdempotencyKey(params);
    return withIdempotency(principal, method, idempotencyKey, target, async () => {
      const out = await work(standing);
      deps.onMutated?.();
      return out;
    });
  }

  const fastContext = (by: string, at: Date) => ({
    by, now: at, visible: runtime.visible,
    projects: () => [...runtime.managedRepos(), ...store.listProjects().map(project => project.path), ...store.knownRepos()],
  });
  function fastBinding(by: string, params: Record<string, unknown>, at: Date) {
    const view = fastApprovalView(store, fastContext(by, at));
    if (!view || view.problem) throw new CompanionActionError("refused", view?.problem ?? "Only an owner can change Fast.");
    if (params["on"] !== !view.on || params["digest"] !== view.digest) throw new CompanionActionError("changed", "Settings changed. Review Fast again.");
    return { verb: "policy", action: "fast", on: !view.on, digest: view.digest } as const;
  }

  function commandTerms(p: PairedDevicePrincipal, params: Record<string, unknown>, signing: boolean, at: Date) {
    const { accountName } = standsApprover(p);
    const off = params["project"] === "all" && params["on"] === false;
    if (p.workspaceId !== store.workspaceIdentity().id || store.isDemo() || !store.isInstanceOperator(accountName) ||
        (!off && !canSetCommandDefault(store, accountName, at))) {
      throw new CompanionActionError("refused", "Only the owner can change command visibility.");
    }
    const { project, on, inherit } = params;
    const fields = ["action", "project", "on", "inherit", ...(signing ? ["verb"] : on ? ["challenge", "assertion"] : [])];
    if (Object.keys(params).some(key => !fields.includes(key)) || typeof project !== "string" || typeof on !== "boolean" ||
        typeof inherit !== "boolean" || (inherit && project === "all") || (signing && !on)) {
      throw new CompanionActionError("invalid_params", "Choose how to show commands.");
    }
    const target = project === "all" ? null : phoneProjects(runtime, p).find(row => row.id === project);
    if (target === undefined) throw new CompanionActionError("not_found", "Project unavailable.");
    if (inherit && commandDefaultOn(store, at) !== on) throw new CompanionActionError("changed", "The default changed. Choose again.");
    const binding = { verb: "policy", action: "commands", project, title: target?.name ?? "All projects", on, inherit } as const;
    return { binding, repo: target?.repo ?? null, accountName };
  }

  const agents = deps.agents?.(boundProof);
  return {
    ...(agents ? { agents } : {}),
    openEnrollmentWindow,
    isEnrollmentOpen,
    closeEnrollmentWindow,
    clearFreshLeases,
    sweep: () => {
      const t = now();
      prunePasskeyChallenges(store.handle, t);
      pruneReleaseChallenges(t);
      pruneDeviceIdempotency(store.handle, t);
      for (const [k, w] of windows.entries()) {
        if (t.getTime() > w.expiresAtMs) windows.delete(k);
      }
    },

    passkeyStatus: async principal => {
      const { accountName } = standsApprover(principal);
      const identity = store.workspaceIdentity();
      const active = listActiveAccountPasskeys(store.handle, identity.id, accountName, identity.recoveryGeneration);
      const fast = fastApprovalView(store, fastContext(accountName, now()));
      const lease = activePasskeyLease(store, principal.deviceId, accountName, now());
      const state = principal.workspaceId === identity.id && readCompanionHostKeys(store.handle) ? commandSettings(store, accountName, now()) : null;
      const commands = state ? {
        ...state,
        projects: !state.canEnable ? [] : phoneProjects(runtime, principal).flatMap(({ id, name, repo }) => {
          const on = savedCommands(store, repo);
          return on === null ? [] : [{ id, name, on }];
        }),
      } : null;
      return {
        ...(commands ? { commands } : {}),
        ...(fast ? { fast } : {}),
        registered: active.length > 0,
        count: active.length,
        enrollmentOpen: isEnrollmentOpen(accountName, principal.deviceId),
        rpId,
        ...(lease?.session ? { sessionOpen: true } : {}),
        windowMinutes: deviceApprovalWindowMinutes(store, principal.deviceId),
        freshUntil: lease ? new Date(lease.expiresAtMs).toISOString() : null,
        // This phone's own approvals setting (v193), or the workspace's window for a pairing from before it.
        policy: { ...phoneApprovalPolicyOf(store, principal.deviceId), words: phoneApprovalWords(deviceApprovalWindowMinutes(store, principal.deviceId)), choices: [...PHONE_APPROVAL_WINDOWS] },
      };
    },

    passkeyLock: async principal => {
      const { accountName } = standsApprover(principal);
      clearFreshLeases(accountName, principal.deviceId);
      return { ok: true, locked: true };
    },

    passkeyRegisterBegin: async principal => {
      const { accountName } = standsApprover(principal);
      if (!isEnrollmentOpen(accountName, principal.deviceId)) {
        throw new CompanionActionError(
          "enrollment_closed",
          "On your Mac, open Settings → Phone → Passkey approvals → Set up first.",
        );
      }
      const identity = store.workspaceIdentity();
      const t = now();
      prunePasskeyChallenges(store.handle, t);
      const challenge = randomChallenge32();
      const expiresAt = new Date(t.getTime() + PASSKEY_CHALLENGE_TTL_MS).toISOString();
      const userHandle = derivePasskeyUserHandle(identity.id, accountName).toString("base64url");
      const active = listActiveAccountPasskeys(store.handle, identity.id, accountName, identity.recoveryGeneration);

      savePasskeyChallenge(store.handle, {
        challenge,
        kind: "register",
        workspaceId: identity.id,
        accountName,
        deviceId: principal.deviceId,
        recoveryGeneration: identity.recoveryGeneration,
        bindingJson: canonicalJson({ kind: "register", deviceId: principal.deviceId }),
        expiresAt,
      });

      return {
        challenge,
        rp: { id: rpId, name: PASSKEY_RP_NAME },
        user: {
          id: userHandle,
          name: accountName,
          displayName: deps.workspaceLabel(),
        },
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
        attestation: "none",
        excludeCredentials: active.map(c => ({ id: c.credentialId, type: "public-key" })),
        expiresAt,
      };
    },

    passkeyRegisterFinish: async (principal, params) => {
      const challenge = requireString(params, "challenge");
      const clientDataJSON = requireString(params, "clientDataJSON");
      const attestationObject = requireString(params, "attestationObject");
      const credentialIdParam = typeof params["credentialId"] === "string" ? params["credentialId"] : undefined;
      const customLabel = typeof params["label"] === "string" && params["label"].trim().length > 0 ? params["label"].trim() : null;

      return store.transact(() => {
        const { accountName, deviceName } = standsApprover(principal);
        if (!isEnrollmentOpen(accountName, principal.deviceId)) {
          throw new CompanionActionError("enrollment_closed", "The passkey enrollment window closed. Start again on your Mac.");
        }
        const identity = store.workspaceIdentity();
        const t = now();
        const row = getPasskeyChallenge(store.handle, challenge);
        if (
          row === null ||
          row.kind !== "register" ||
          row.consumedAt !== null ||
          Date.parse(row.expiresAt) <= t.getTime() ||
          row.workspaceId !== identity.id ||
          row.accountName !== accountName ||
          row.deviceId !== principal.deviceId ||
          row.recoveryGeneration !== identity.recoveryGeneration
        ) {
          throw new CompanionActionError("passkey_failed", "That registration challenge expired or isn't valid. Try again.");
        }

        const verified = verifyRegistrationResponse({
          payload: {
            ...(credentialIdParam === undefined ? {} : { credentialId: credentialIdParam }),
            clientDataJSON,
            attestationObject,
          },
          expectedChallenge: row.challenge,
          rpId,
          expectedOrigin,
        });
        if (!verified.ok) {
          throw new CompanionActionError("passkey_failed", verified.message);
        }

        // ADR 0005: credentialId MUST be brand new.
        if (getAccountPasskey(store.handle, verified.credentialId) !== null) {
          throw new CompanionActionError("passkey_failed", "That passkey is already registered.");
        }

        const consumed = consumePasskeyChallenge(store.handle, row.challenge, t);
        if (!consumed) {
          throw new CompanionActionError("passkey_failed", "Registration challenge was already used.");
        }

        const userHandle = derivePasskeyUserHandle(identity.id, accountName).toString("base64url");
        const label = customLabel ?? deviceName;
        const inserted = insertAccountPasskey(store.handle, {
          credentialId: verified.credentialId,
          workspaceId: identity.id,
          accountName,
          userHandle,
          publicKeySpki: verified.publicKeySpki,
          signCount: verified.signCount,
          label,
          createdAt: t.toISOString(),
          recoveryGeneration: identity.recoveryGeneration,
        });
        if (!inserted) {
          throw new CompanionActionError("passkey_failed", "That passkey is already registered.");
        }
        closeEnrollmentWindow(accountName);
        deps.onMutated?.();
        return { ok: true, credentialId: verified.credentialId, label };
      });
    },

    approvalChallenge: async (principal, params) => {
      const { accountName, who, deviceName } = standsApprover(principal);
      const identity = store.workspaceIdentity();
      const activeCreds = listActiveAccountPasskeys(store.handle, identity.id, accountName, identity.recoveryGeneration);
      if (activeCreds.length === 0) {
        throw new CompanionActionError("no_passkey", "Set up a passkey in Settings before approving from this iPhone.");
      }

      const verbRaw = requireString(params, "verb");
      if (verbRaw !== "approve" && verbRaw !== "accept" && verbRaw !== "land" && verbRaw !== "ship" && verbRaw !== "unlock" && verbRaw !== "resume" && verbRaw !== "policy" && verbRaw !== "update" && verbRaw !== "flow") {
        throw new CompanionActionError("invalid_params", "verb must be approve, accept, land, ship, resume, policy, unlock, update, or flow");
      }
      const verb = verbRaw as PasskeyVerb;
      const forceFresh = params["forceFresh"] === true;
      const t = now();
      prunePasskeyChallenges(store.handle, t);
      pruneReleaseChallenges(t);

      let binding: VerbChallengeBinding;
      /** A release challenge: the card digest it is issued for (recorded with the challenge below). */
      let releaseCard: { cardDigest: string; taskId: string } | null = null;
      /** Whether this device's approvals window may carry the act (the domain gate's own rule, asked here as a hint). */
      let legacyWindowCovers = false;
      let eligible = false;
      let wording: string | null = null;
      /** What the phone shows before a publish, a landing or a merge: read with the binding, from the same records, so the
       * screen and the signed bytes can't disagree. Display only (the console's own words where it has them). */
      let terms: FinishTerms | null = null;
      if (verb === "approve") {
        const taskId = requireString(params, "task");
        if (!TASK_ID.test(taskId)) throw new CompanionActionError("invalid_params", "Invalid task id.");
        const family = familyInView(runtime, accountName, taskId, false);
        const scope = store.getScope(family.current.id);
        if (scope === null) throw new CompanionActionError("refused", "This task has no plan waiting for approval.");
        if (releaseTaskOf(store, family.current.id) !== null) {
          // A release: the card the phone read (release.card), rebuilt now. The passkey binds the same
          // { verb: "approve", taskId, sawDigest } the release-authority boundary checks, with the plan fingerprint;
          // release.approve checks the card digest again. Always a live tap, never the approvals window.
          const cardDigest = typeof params["cardDigest"] === "string" && params["cardDigest"].length > 0 ? params["cardDigest"] : null;
          if (cardDigest === null) throw new CompanionActionError("refused", RELEASE_NEEDS_CARD);
          const built = releaseApprovalCard(store, family.current.id, { evidenceRoot: runtime.evidenceRoot, now: t });
          if (!built.ok) throw new CompanionActionError("refused", built.why);
          if (built.card.digest !== cardDigest) throw new CompanionActionError("changed", RELEASE_CHANGED);
          if (built.card.approved !== null) throw new CompanionActionError("refused", `Already approved by ${built.card.approved.by}.`);
          if (built.card.refusal !== null) throw new CompanionActionError("refused", built.card.refusal);
          binding = { verb: "approve", taskId: family.current.id, sawDigest: built.card.approvalDigest };
          releaseCard = { cardDigest: built.card.digest, taskId: family.current.id };
          const id = built.card.seal.identity;
          wording = `Approve release ${id.packageVersion} (${id.approvedSha.slice(0, 7)})`;
        } else {
          const current = planApprovalFor(store, runtime.evidenceRoot, family.current.id, t);
          if (!current) throw new CompanionActionError("refused", PLAN_UNAVAILABLE);
          const sawDigest = current.digest;
          if (params["digest"] !== sawDigest) {
            throw new CompanionActionError("refused", "This plan changed. Refresh before approving.");
          }
          legacyWindowCovers = approvalWindowCovers(store, family.current.id, accountName);
          binding = { verb: "approve", taskId: family.current.id, sawDigest };
        }
      } else if (verb === "accept") {
        const taskId = requireString(params, "task");
        if (!TASK_ID.test(taskId)) throw new CompanionActionError("invalid_params", "Invalid task id.");
        const before = assignmentOf(store, taskId, t, { principal: "operator", repos: who.repos }, runtime.evidenceRoot);
        if (before === null || !runtime.visible(before.repo) || !store.accountCanAccess(accountName, before.repo)) {
          throw new CompanionActionError("not_found", "No such task.");
        }
        if (before.receipt === null) throw new CompanionActionError("refused", "This task has no result ready to accept.");
        const runId = typeof params["runId"] === "number" ? params["runId"] : null;
        const receiptDigest = typeof params["receiptDigest"] === "string" && params["receiptDigest"].length > 0 ? params["receiptDigest"] : before.receipt.digest;
        const publish = params["publish"] === true;
        if (receiptDigest !== before.receipt.digest || (runId !== null && runId !== before.receipt.runId)) {
          throw new CompanionActionError("refused", "This result changed. Refresh before accepting.");
        }
        eligible = acceptWindowCovers(store, before, false, runtime.evidenceRoot);
        legacyWindowCovers = eligible && !publish;
        // Publishing binds where the pull request opens (the grant as it stands now), and the phone is shown exactly that.
        const destination = publish ? publishDestinationForRun(store, before.receipt.runId) : undefined;
        binding = acceptBindingOf({ taskId, runId, receiptDigest, note: params["note"], publish, destination }, before.receipt.runId);
        if (publish) terms = openPullRequestTerms(destination ?? null, before.state === "complete");
      } else if (verb === "land") {
        const taskId = requireString(params, "task");
        if (!TASK_ID.test(taskId)) throw new CompanionActionError("invalid_params", "Invalid task id.");
        const into = typeof params["into"] === "string" && params["into"].length > 0 ? params["into"] : null;
        const undo = params["undo"] === true;
        const family = familyInView(runtime, accountName, taskId, false);
        const repo = family.root.repo;
        const ready = repo && await reconcileUnfinishedLandings(store, repo, { kind: "person", who }, { repos: who.repos }, t,
          { root: runtime.evidenceRoot, ...(deps.git ? { git: deps.git } : {}) });
        if (!ready) throw new CompanionActionError("refused", "Project unavailable.");
        if (ready !== true) throw new CompanionActionError("refused", ready.message);
        const read = await readLanding(store, taskId, { repos: who.repos }, t, {
          phoneReview: true, root: runtime.evidenceRoot,
          ...(deps.git === undefined ? {} : { git: deps.git }),
          ...(into === null ? {} : { into }),
          ...(undo ? { undo: true } : {}),
        });
        if (!read.ok && read.unresolved && !undo && into === null && read.unresolved.taskId === family.root.id) {
          const one = read.unresolved;
          const choices = await recoveryChoices(store, one, deps.git);
          if (!choices.ok) throw new CompanionActionError("refused", choices.message);
          const { recovery } = choices;
          const planKey = params.key ?? recovery.complete ?? recovery.dismiss;
          const kind = (["complete", "rollback", "dismiss"] as const).find(choice => recovery[choice] === planKey);
          if (!kind || typeof planKey !== "string") throw new CompanionActionError("changed", "This landing changed. Review it again.");
          const [title, effect] = {
            complete: one.mode === "files" ? ["Finish landing", "Update the project files to the reviewed commit and record the landing."]
              : one.kind === "undo" ? ["Record undo", "The branch is at the undo commit. Record the undo without changing files."]
              : ["Record landing", "The branch is at the reviewed commit. Record the landing without changing files."],
            rollback: ["Restore branch", one.mode === "ref" ? "Return the branch to the previous commit without changing files."
              : "Return the branch and any files updated by this landing to the previous commit."],
            dismiss: ["Clear notice", one.kind === "undo" ? "Leave the branch and files as they are. This won’t record the undo."
              : "Leave the branch and files as they are. This does not mark the task as landed."],
          }[kind] as [string, string];
          binding = { verb: "land", taskId, planKey, into: null, undo: false };
          terms = { kind, title, recovery, branch: one.branch, commit: one.commit, onto: one.old, lines: [choices.status, effect] };
          wording = title + " on " + one.branch + " (" + planKey + ")";
          eligible = sessionMayLand(store, one, runtime.evidenceRoot, t);
        } else {
          if (!read.ok) throw new CompanionActionError("refused", read.message);
          if (!("plan" in read)) throw new CompanionActionError("refused", "This result has already landed.");
          const planKey = typeof params["key"] === "string" && params["key"].length > 0 ? params["key"] : read.plan.key;
          if (planKey !== read.plan.key) throw new CompanionActionError("changed", "The landing plan changed. Review it again.");
          binding = { verb: "land", taskId, planKey, into, undo };
          terms = landTerms(read.plan);
          eligible = sessionMayLand(store, read.plan, runtime.evidenceRoot, t);
        }
      } else if (verb === "ship") {
        if (deps.phoneMerge !== true) throw new CompanionActionError("refused", PHONE_MERGE_OFF);
        const runIdRaw = params["runId"];
        if (typeof runIdRaw !== "number" || !Number.isInteger(runIdRaw) || runIdRaw <= 0) {
          throw new CompanionActionError("invalid_params", "runId is required");
        }
        const run = store.getRun(runIdRaw);
        const taskRef = run === null ? null : store.refById(run.taskRef);
        if (run === null || taskRef === null || taskRef.repo === null || !runtime.visible(taskRef.repo) || !store.accountCanAccess(accountName, taskRef.repo)) {
          throw new CompanionActionError("not_found", "No such run.");
        }
        const publication = store.publicationForRun(runIdRaw);
        const grant = store.publicationGrantFor(taskRef.repo);
        if (publication === null || publication.prNumber === null) {
          throw new CompanionActionError("refused", "This result has no open pull request to merge.");
        }
        const method = grant?.mergeMethod ?? "squash";
        const anyway = params["anyway"] === true;
        // The base the pull request targets on GitHub right now (it can be retargeted there): bound, and shown.
        const seen = await pullRequestOnGitHub(publication, deps.publishExec);
        if (seen === null || seen.base === null) throw new CompanionActionError("refused", "GitHub couldn't be read just now. Try again.");
        if (seen.state !== "OPEN") throw new CompanionActionError("refused", seen.state === "MERGED" ? "This pull request is already merged." : "This pull request is closed on GitHub.");
        if (seen.head !== publication.headSha) {
          throw new CompanionActionError("refused", "The pull request has commits that weren't part of the completed result, so it won't be merged from here.");
        }
        binding = { verb: "ship", runId: runIdRaw, taskId: taskRef.externalId, prNumber: publication.prNumber, headSha: publication.headSha, method, anyway,
          githubRepo: publication.githubRepo, base: seen.base };
        terms = mergeTerms(store, runIdRaw, binding);
        eligible = !anyway && resultSessionAllowed(store, taskRef.externalId, runIdRaw, runtime.evidenceRoot);
      } else if (verb === "resume") {
        const taskId = requireString(params, "task");
        if (!TASK_ID.test(taskId)) throw new CompanionActionError("invalid_params", "Invalid task id.");
        const runIdRaw = params["runId"];
        if (typeof runIdRaw !== "number" || !Number.isInteger(runIdRaw) || runIdRaw <= 0) throw new CompanionActionError("invalid_params", "runId is required");
        familyInView(runtime, accountName, taskId, true);
        eligible = !taskNeedsLive(store, taskId);
        const bound = resumeBindingOf(store, taskId, runIdRaw, t);
        if (bound === null) throw new CompanionActionError("changed", "This stop changed since you looked. Nothing was resumed.");
        binding = bound;
      } else if (verb === "policy" && (params.action === "secret" || params.action === "phone")) {
        const digest = requireString(params, "digest");
        if (!/^[a-f0-9]{64}$/.test(digest)) throw new CompanionActionError("invalid_params", "Invalid request.");
        binding = { verb: "policy", action: params.action, digest };
      } else if (verb === "policy" && params["action"] === "commands") {
        binding = commandTerms(principal, params, true, t).binding;
      } else if (verb === "policy" && params["action"] === "fast") {
        binding = fastBinding(accountName, params, t);
      } else if (verb === "policy" && (params["action"] === "models" || params["action"] === "routing") && agents) {
        binding = agents.challenge(principal, params);
      } else if (verb === "policy" && params["action"] === "agent-sign-in" && agents) {
        binding = agents.signIn.challenge(principal, params);
      } else if (verb === "policy") {
        // Loosening this phone's approvals setting: a live passkey, bound to the exact setting asked for.
        const minutes = params["minutes"];
        if (!isPhoneApprovalWindow(minutes)) throw new CompanionActionError("invalid_params", "minutes must be 0, 15, 60 or 480");
        binding = { verb: "policy", minutes };
        wording = `Change approvals on ${deviceName} to: ${phoneApprovalWords(minutes)}`;
      } else if (verb === "update") {
        // Toolroll's own update: standing instance operators only, always a live assertion bound to the exact attempt.
        if (!store.isInstanceOperator(accountName)) {
          throw new CompanionActionError("not_operator", "Only an instance operator can update Toolroll.");
        }
        const actionRaw = requireString(params, "action");
        if (actionRaw !== "start" && actionRaw !== "cancel" && actionRaw !== "rollback") {
          throw new CompanionActionError("invalid_params", "action must be start, cancel, or rollback");
        }
        const databaseFile = store.databaseFile();
        if (databaseFile === null || databaseFile === "" || databaseFile === ":memory:") {
          throw new CompanionActionError("unavailable", "Updates aren't available on this Mac.");
        }
        const stateDir = dirname(databaseFile);
        const current = runtime.options.updates?.current ?? PACKAGE_VERSION;
        const status = updateStatus({ stateDir, current, now: t });
        let latestJournalId: string | null = null;
        try { latestJournalId = readRuntimeUpdate(stateDir)?.id ?? null; } catch { latestJournalId = null; }
        const derived = updateBindingForStatus({ ...status, current, latestJournalId }, actionRaw as UpdatePasskeyAction, params);
        if (!derived.ok) throw new CompanionActionError(derived.code, derived.message);
        binding = derived.binding;
      } else if (verb === "flow" && isTaskChange(params.action)) {
        const task = requireString(params, "task");
        const repo = TASK_ID.test(task) && store.lookupRef(task)?.repo;
        if (!repo || !store.accountCanAccess(accountName, repo) ||
          !requestContext.run({ csrf: "", returnTo: "/", actor: accountName }, () => runtime.visible(repo))) {
          throw new CompanionActionError("not_found", "No such task.");
        }
        binding = taskChangeBinding(store, runtime.evidenceRoot, params.action, task, params, accountName);
        eligible = !taskChangeNeedsLive(store, binding, accountName);
      } else if (verb === "flow" && (params["action"] === "task-reply" || params["action"] === "release-hold" || params["action"] === "check-stop")) {
        const response = taskResponse(params);
        checkTaskResponse(accountName, response, t);
        binding = response.binding;
        eligible = !taskChangeNeedsLive(store, binding, accountName);
      } else if (verb === "flow" && params["action"] === "workflow") {
        binding = workflowCall(() => workflowChallenge(store, workflowActor(principal), params, t, ok => { eligible = ok; }));
      } else if (verb === "flow") {
        // A workflow card as the phone read it (flow.card.read): rebuilt now, the digest it showed, and the act it allows.
        const action = params["action"];
        if (action !== "decide" && action !== "choose") throw new CompanionActionError("invalid_params", "action must be decide or choose");
        const read = flowCardIn(accountName, params, action === "choose");
        if (requireString(params, "digest") !== read.digest) throw new CompanionActionError("changed", FLOW_CHANGED);
        eligible = flowEligible(read, t);
        if (params["step"] !== undefined && !stepMatches(store, t, accountName, params["step"], `flow.card.${action}`,
          { flow: read.flow.id, card: read.row.id })) throw new CompanionActionError("changed", FLOW_CHANGED);
        binding = flowBindingOf(read, action, flowFieldsOf(action, params), params["step"]);
      } else {
        const windowMinutes = deviceApprovalWindowMinutes(store, principal.deviceId);
        if (windowMinutes <= 0) throw windowOff();
        const minutes = unlockMinutes(params, windowMinutes);
        binding = unlockBinding(params, minutes);
        wording = params.coverage === 1 ? `Unlock changes on ${deviceName} for up to ${minutesWords(minutes)}` : `Unlock approvals on ${deviceName} for ${minutesWords(minutes)}`;
      }

      const coverage = coverageOf(binding);
      const sessionEligible = coverage !== "live" && (eligible || legacyWindowCovers || verb === "policy");
      const built = buildActionChallenge({
        workspaceId: identity.id,
        recoveryGeneration: identity.recoveryGeneration,
        accountName,
        deviceId: principal.deviceId,
        binding,
      });
      const allowCredentials = activeCreds.map(c => ({ id: c.credentialId, type: "public-key" }));

      const freshUntil = !forceFresh && legacyWindowCovers ? windowUntil(principal) : null;
      if (freshUntil !== null) {
        return { challenge: "", rpId, allowCredentials, userVerification: "required", verb, wording: built.wording, expiresAt: freshUntil, binding, freshApproved: true, freshUntil,
          ...(terms === null ? {} : { terms }) };
      }

      const expiresAt = new Date(t.getTime() + PASSKEY_CHALLENGE_TTL_MS).toISOString();
      savePasskeyChallenge(store.handle, {
        challenge: built.challenge,
        kind: verb,
        workspaceId: identity.id,
        accountName,
        deviceId: principal.deviceId,
        recoveryGeneration: identity.recoveryGeneration,
        bindingJson: built.bindingJson,
        expiresAt,
      });
      if (releaseCard !== null) {
        releaseChallenges.set(built.challenge, { ...releaseCard, accountName, deviceId: principal.deviceId, expiresAtMs: Date.parse(expiresAt) });
      }
      return {
        challenge: built.challenge, rpId, allowCredentials, userVerification: "required", verb, wording: wording ?? built.wording, expiresAt, binding,
        freshApproved: false, freshUntil: null, ...(sessionEligible ? { sessionEligible } : {}), ...(terms === null ? {} : { terms }),
      };
    },

    passkeyUnlock: async (principal, params) => {
      const { accountName } = standsApprover(principal);
      const proof = liveProofOf(principal, params);
      const windowMinutes = deviceApprovalWindowMinutes(store, principal.deviceId);
      if (windowMinutes <= 0) throw windowOff();
      const minutes = unlockMinutes(params, windowMinutes);
      store.transact(() => {
        const t = now();
        if (deviceApprovalWindowMinutes(store, principal.deviceId) !== windowMinutes) throw windowOff();
        const unlocked = verifyPasskeyAction(store, {
          accountName, repo: null, anyProject: true, verb: "unlock", expectedBinding: unlockBinding(params, minutes), proof, now: t, startsLease: { minutes },
        });
        if (!unlocked.ok) throw new CompanionActionError("passkey_failed", unlocked.message);
        store.recordAction({ at: t.toISOString(), actor: accountName, repo: null, taskId: null, runId: null, action: APPROVALS_UNLOCKED_ACTION, outcome: "passkey", source: "request",
          detail: passkeyProofDetail({ at: t, generation: unlocked.accountGeneration, digest: `${minutes}m`, verb: "unlock", credentialId: unlocked.credentialId,
            pairedDeviceId: unlocked.deviceId, be: unlocked.be, bs: unlocked.bs }) });
      });
      const freshUntil = startPasskeyLease(store, { deviceId: principal.deviceId, accountName, challenge: proof.challenge });
      return { ok: true, unlocked: freshUntil !== null, minutes, windowMinutes, freshUntil };
    },

    taskApprove: async (principal, params) => {
      const taskId = requireString(params, "task");
      const sawDigest = requireString(params, "digest");
      const rawNote = params["note"];
      let note: string | null = null;
      if (rawNote !== undefined && rawNote !== null) {
        if (typeof rawNote !== "string") throw new CompanionActionError("invalid_params", "note must be a string");
        const trimmed = rawNote.trim();
        if (trimmed !== "") {
          if (scanForSecrets(trimmed).length > 0) {
            throw new CompanionActionError("secret_in_message", "That looks like it contains a password or key, so nothing was approved or saved. Remove it and try again.");
          }
          const checked = validateNote(trimmed);
          if (!checked.ok) {
            throw new CompanionActionError("invalid_params", `Not approved: your note couldn't be saved (${checked.problem}). Change or remove the note and approve again.`);
          }
          note = checked.note;
        }
      }
      const proof = proofOf(principal, params, true);
      const target = { taskId, sawDigest, ...(note === null ? {} : { note }) };
      return perform(principal, params, "task.approve", target, ({ accountName }) => {
        const family = familyInView(runtime, accountName, taskId, false);
        // A release goes through its card (release.approve), never this road: said plainly, before approve() runs.
        if (releaseTaskOf(store, family.current.id) !== null) throw new CompanionActionError("refused", RELEASE_NEEDS_CARD);
        const at = now();
        class ApprovalNoteFailure extends Error {
          constructor(readonly problem: string) { super(problem); }
        }
        let res: ReturnType<typeof approvePlan>;
        try {
          res = store.transact(() => {
            if (approvalOf(store.getScope(family.current.id)).approved) throw new CompanionActionError("refused", "This plan was already approved.");
            const approved = approvePlan(store, runtime.evidenceRoot, family.current.id, accountName, at, sawDigest, "", { passkey: proof });
            if (approved.ok && note !== null) {
              const filed = store.fileSteerNote(family.current.id, verifiedAuthor(accountName), note, at);
              if (!filed.ok) {
                const problem = filed.reason === "invalid-note" ? (filed.problem ?? "that note will not store")
                  : filed.reason === "task-finished" ? "this task is already finished" : "no such task";
                throw new ApprovalNoteFailure(problem);
              }
            }
            return approved;
          });
        } catch (error) {
          if (error instanceof ApprovalNoteFailure) {
            throw new CompanionActionError("refused", `Not approved: your note couldn't be saved (${error.problem}). Change or remove the note and approve again.`);
          }
          throw error;
        }
        if (!res.ok) {
          if (res.reason === "password-now") throw new CompanionActionError("passkey_step_up_required", "Confirm with your passkey to approve this task.");
          if (res.reason === "changed") throw new CompanionActionError("refused", "This plan changed. Refresh and review the latest terms.");
          if (res.reason === "policy") throw new CompanionActionError("refused", res.message);
          // A second approver's vote is recorded, and opens no approvals window.
          if (res.reason === "second-approver") {
            return {
              ok: true,
              approved: false,
              secondApprover: true,
              have: res.have,
              need: res.need,
              ...(note === null ? {} : { noteSaved: false }),
            };
          }
          throw new CompanionActionError("refused", `Couldn't approve this task (${res.reason}).`);
        }
        return {
          ok: true,
          approved: true,
          task: family.current.id,
          digest: res.scope.digest,
          freshUntil: windowAfter(principal, proof),
          ...(note === null ? {} : { noteSaved: true }),
        };
      });
    },

    workflowList: (principal, params) => workflowCall(() => {
      const actor = workflowActor(principal);
      let project = typeof params["project"] === "string" ? params["project"] : undefined;
      if (project && !/^[a-f0-9]{64}$/.test(project)) {
        const key = canvasIdKey(store);
        const repo = actor.repos.find(r => canvasProjectId(r, key) === project);
        if (!repo) throw Error("Choose an available project.");
        project = repo;
      }
      return workflowList(store, actor, project, Number.isSafeInteger(params["offset"]) ? Number(params["offset"]) : 0);
    }),
    workflowOpen: (principal, params) => workflowCall(() => {
      const { project, id } = params;
      if (typeof project !== "string" || typeof id !== "string") throw new CompanionActionError("invalid_params", "Choose a workflow.");
      return workflowEdit(store, workflowActor(principal), project, id, true, stepSetup());
    }),
    workflowSay: (principal, params) => workflowCall(() => tries.say(workflowActor(principal), params["say"])),
    workflowAdjust: (principal, params) => workflowCall(() => {
      const reply = adjusts.adjust(workflowActor(principal), params["ask"]);
      if (reply.state === "sent") deps.onMutated?.();
      return reply;
    }),
    workflowPresets: (principal, params) => workflowCall(() => {
      const actor = workflowActor(principal);
      let repo = typeof params["project"] === "string" ? params["project"] : actor.repos[0] ?? "";
      if (repo && !actor.repos.includes(repo)) {
        const key = canvasIdKey(store);
        const match = actor.repos.find(r => canvasProjectId(r, key) === repo);
        repo = match ?? "";
      }
      const skills = repo && actor.repos.includes(repo) ? listAvailableSkills(store, repo) : [];
      return {
        presets: legacyWorkflowPresets(store, actor, repo),
        skills: skills.map(s => ({
          name: s.name,
          label: s.label,
          description: s.description,
          version: s.version,
          source: s.source,
          uiPrimitives: s.uiPrimitives,
          outputs: s.outputs,
        })),
      };
    }),
    workflowSkillRead: (principal, params) => workflowCall(() => {
      const actor = workflowActor(principal);
      const flowId = Number(params["flow"]), cardId = Number(params["card"]);
      if (!Number.isSafeInteger(flowId) || !Number.isSafeInteger(cardId)) throw new CompanionActionError("invalid_params", "Specify flow and card.");
      const flow = store.getFlow(flowId);
      if (!flow || !actor.repos.includes(flow.repo) || !seesFlow(flow, actor.name)) throw new CompanionActionError("not_found", "Workflow not found.");
      const definition = flowDefinitionOf(flow);
      const card = store.getFlowCard(cardId);
      if (!definition || !card || card.flow !== flow.id) throw new CompanionActionError("not_found", "Card not found.");
      const stage = definition.stages.find(s => s.id === card.stage);
      if (!stage || stage.kind !== "skill") return { session: null };
      return { session: card.state === "active" ? readSkillStepSession(card) : null };
    }),
    workflowSkillAct: (principal, params) => workflowCall(() => {
      const flowId = Number(params["flow"]), cardId = Number(params["card"]);
      if (!Number.isSafeInteger(flowId) || !Number.isSafeInteger(cardId)) throw new CompanionActionError("invalid_params", "Specify flow and card.");
      try {
        const { result, use } = store.transact(() => {
          const actor = workflowActor(principal), flow = store.getFlow(flowId);
          if (!flow || !actor.repos.includes(flow.repo) || !seesFlow(flow, actor.name)) throw new CompanionActionError("not_found", "Workflow not found.");
          const definition = flowDefinitionOf(flow);
          if (!definition) throw new CompanionActionError("refused", "This workflow cannot be read.");
          const row = store.getFlowCard(cardId), at = now();
          const use = authorizePhoneChange(store, principal, "workflow.skill.act", params, flow.repo, at, !row || !flowEligible({ flow, row }, at));
          return { result: applySkillStepAction(store, flow, definition, cardId, actor.name, params["action"], at), use };
        });
        use?.committed(now());
        deps.onMutated?.();
        return result;
      } catch (err) {
        if (err instanceof SkillStepError) {
          throw new CompanionActionError(err.code === "not-found" ? "not_found" : err.code === "not-yours" ? "refused" : err.code === "stale" ? "changed" : "invalid_params", err.message);
        }
        throw err;
      }
    }),
    workflowPreview: (principal, params) => workflowCall(() => previewWorkflow(store, workflowActor(principal), params["workflow"], now(), true)),
    workflowChange: (principal, params) => {
      const change = params["change"];
      return perform(principal, params, "workflow.change", { change }, () => workflowCall(() => {
        let use: ReturnType<typeof authorizePhoneChange> = undefined;
        const who = workflowActor(principal), { said } = changeWorkflow(store, who, change, now(), (repo, terms) => {
          use = authorizePhoneChange(store, principal, "workflow.change", params, repo, now(), workflowNeedsLive(store, repo, terms));
        });
        (use as ReturnType<typeof authorizePhoneChange>)?.committed(now());
        const { project, id } = change as { project: string; id: string }, { revision, intent } = workflowEdit(store, who, project, id, true, stepSetup());
        return { said, revision, intent };
      }));
    },
    workflowConfirm: (principal, params) => {
      return perform(principal, params, "workflow.confirm", { workflow: params["workflow"], digest: params["digest"], nonce: params["nonce"] },
        () => workflowCall(() => {
          if (params["challenge"] === undefined) return confirmWorkflow(store, workflowActor(principal), params, now(), runtime.evidenceRoot, undefined, true);
          try { return flowWrite(principal, params, proof => confirmWorkflow(store, workflowActor(principal), params, now(), runtime.evidenceRoot, proof)); }
          catch (error) {
            if (error instanceof PhoneProofRequired) throw new BoundProofRequired();
            throw error;
          }
        }));
    },
    taskRespond: (principal, params) => {
      const response = taskResponse(params), { binding, note } = response;
      if (binding.action === "check-stop") {
        const proof = liveProofOf(principal, params);
        return perform(principal, params, "task.respond", binding, async () => {
          store.transact(() => {
            const { accountName } = standsApprover(principal);
            const at = now(), { task } = checkTaskResponse(accountName, response, at);
            const checked = verifyPasskeyAction(store, { accountName, repo: task.repo, verb: "flow", expectedBinding: binding, proof, now: at });
            if (!checked.ok) throw new CompanionActionError("passkey_failed", checked.message);
            store.recordAction({ at: at.toISOString(), actor: accountName, repo: task.repo, taskId: task.id, runId: binding.target,
              action: "check-stop", outcome: "requested", source: "request", detail: "Check again from phone" });
          });
          // The same worker check as the task page. Only the process evidence can settle the stop.
          await proveRunStopped(store, binding.target, now);
          return { ok: true };
        });
      }
      return perform(principal, params, "task.respond", binding, () => {
        const use = store.transact(() => {
          const { accountName } = standsApprover(principal);
          const at = now(), { task, release } = checkTaskResponse(accountName, response, at);
          const grant = authorizePhoneChange(store, principal, "task.respond", params, task.repo, at, binding);
          if (binding.action === "task-reply") {
            const sent = answerAgentQuestion(store, { question: binding.target, answer: note!, author: accountName, at,
              file: (id, text) => store.fileSteerNote(id, verifiedAuthor(accountName), text, at) });
            if (!sent.ok) throw new CompanionActionError("changed", "The question changed. Your answer wasn’t sent.");
            // Only what the app's own field held (work.ts typedOf); an app that can't tell sends nothing here.
            const question = store.handle.prepare("SELECT question FROM agent_question WHERE id = ?").get(binding.target)?.["question"];
            if (typeof params["typed"] === "string") markTypedByPerson(store, { steer: sent.note }, accountName, params["typed"], at, String(question));
          } else if (!release || !store.unhold(task.refId, {}, at, release)) {
            throw new CompanionActionError("changed", "This hold changed. Nothing was released.");
          }
          return grant;
        });
        use?.committed(now());
        return { ok: true };
      });
    },
    flowCardRead: (principal, params) => {
      const { accountName } = standsApprover(principal);
      if (params["steps"] === true) {
        const flow = positiveId(params, "flow"), card = positiveId(params, "card");
        const project = stepProject(store, accountName, card);
        if (!project || project.flow.id !== flow || !flowReposOf(accountName).includes(project.flow.repo))
          throw new CompanionActionError("not_found", "This workflow is unavailable.");
        try { return liveSteps(store, runtime.clock(), accountName, flow, card, params["cursor"], deps.phoneMerge === true ? undefined : "Merging from iPhone is off for now."); }
        catch { throw new CompanionActionError("changed", FLOW_CHANGED); }
      }
      return phoneFlowCardWire(flowCardIn(accountName, params, params["questions"] === true));
    },
    flowCardDecide: (principal, params) => flowAct(principal, params, "decide"),
    flowCardChoose: (principal, params) => flowAct(principal, params, "choose"),

    releaseApprove: async (principal, params) => {
      const taskId = requireString(params, "task");
      const cardDigest = requireString(params, "cardDigest");
      // A release always takes a live passkey tap on this exact release: never the approvals window.
      if (sessionRequested(params)) throw new CompanionActionError("passkey_step_up_required", "Confirm with your passkey to approve this release.");
      const proof = liveProofOf(principal, params);
      return perform(principal, params, "release.approve", { taskId, cardDigest }, ({ accountName }) => {
        const family = familyInView(runtime, accountName, taskId, true);
        const id = family.current.id;
        // The tap must be for this exact card: the challenge was issued for one card digest (CI can change the card
        // without changing the scope digest the passkey signs). Refused before anything is sealed or consumed.
        pruneReleaseChallenges(now());
        const issued = releaseChallenges.get(proof.challenge);
        if (issued === undefined || issued.cardDigest !== cardDigest || issued.taskId !== id || issued.accountName !== accountName || issued.deviceId !== principal.deviceId) {
          throw new CompanionActionError("changed", RELEASE_CHANGED);
        }
        // The web sheet's one door: the card rebuilt and compared, the store re-read in one transaction, then the unchanged
        // approve() with that snapshot's scope digest, which checks and consumes the passkey with the seal.
        const at = now();
        const answer = approveReleaseCard(store, { taskId: id, cardDigest, now: at, evidenceRoot: runtime.evidenceRoot,
          approveNow: (_, digest) => approvePlan(store, runtime.evidenceRoot, id, accountName, at, digest, "", { passkey: proof }) });
        if (answer.ok) {
          releaseChallenges.delete(proof.challenge);
          return { ok: true, approved: true, task: id, digest: answer.scope.digest, freshUntil: windowUntil(principal) };
        }
        if (answer.reason === "changed") throw new CompanionActionError("changed", answer.message);
        if (answer.reason !== "approve") throw new CompanionActionError("refused", answer.message);
        const res = answer.result;
        if (res.reason === "second-approver") {
          releaseChallenges.delete(proof.challenge);
          return { ok: true, approved: false, secondApprover: true, have: res.have, need: res.need };
        }
        if (res.reason === "password-now") throw new CompanionActionError("passkey_step_up_required", "Confirm with your passkey to approve this release.");
        if (res.reason === "changed") throw new CompanionActionError("changed", RELEASE_CHANGED);
        if (res.reason === "policy") throw new CompanionActionError("refused", res.message);
        throw new CompanionActionError("refused", `Couldn't approve this release (${res.reason}).`);
      });
    },

    taskAccept: async (principal, params) => {
      const taskId = requireString(params, "task");
      /** Where the passkey's challenge said the pull request opens (a live publish only): compared again with the live
       * grant right before the pull request is owed. */
      const signedDestination = (challenge: unknown): PublishDestination | null | undefined => {
        const row = typeof challenge === "string" ? getPasskeyChallenge(store.handle, challenge) : null;
        if (row === null) return undefined;
        const bound = (JSON.parse(row.bindingJson) as { destination?: PublishDestination | null }).destination;
        return bound === undefined ? undefined : bound;
      };
      const receiptDigest = requireString(params, "receiptDigest");
      const runId = typeof params["runId"] === "number" ? params["runId"] : null;
      const note = normalizeAcceptNote(params["note"]);
      const publish = params["publish"] === true;
      const proof = proofOf(principal, params, !publish || !!params.challenge);
      return perform(principal, params, "task.accept", { taskId, runId, receiptDigest, note, publish }, ({ who }) => {
        let openedPrUrl: string | null = null;
        let openedPrNumber: number | null = null;
        const done = publish
          ? acceptAndCompleteAsOperator(store, taskId, { runId, receiptDigest, note, publish: true, passkey: proof }, who, now(), runtime.evidenceRoot, digest => {
            const targetRunId = runId ?? assignmentOf(store, taskId, now(), { principal: "operator", repos: who.repos }, runtime.evidenceRoot)?.receipt?.runId ?? null;
            if (targetRunId === null) return { ok: false, reason: "stale", message: "No result run found to publish." };
            const destination = signedDestination(params["challenge"]);
            const pub = completeAndOpenPullRequest(store, { taskId, digest, runId: targetRunId, who, root: runtime.evidenceRoot,
              ...(destination === undefined ? {} : { destination }) }, now());
            if (!pub.ok) return { ok: false, reason: pub.reason === "changed" ? "changed" : "not-publishable", message: pub.message };
            openedPrUrl = pub.publication.prUrl;
            openedPrNumber = pub.publication.prNumber;
            return { ok: true, digest };
          })
          : acceptAndCompleteAsOperator(store, taskId, { runId, receiptDigest, note, publish: false, passkey: proof }, who, now(), runtime.evidenceRoot);
        // Every refusal here rolled back whole (the pull request is only owed inside the same savepoint): a definite failure.
        if (!done.ok) {
          // Where it publishes changed since the challenge: nothing was accepted or published, and nothing consumed.
          if (done.reason === "retry") throw new RetryResult("changed", done.message);
          if (done.reason === "changed") throw new CompanionActionError("changed", "Where the pull request opens changed since you reviewed it. Nothing was accepted or published.");
          throw new CompanionActionError(done.reason === "step-up-required" ? "passkey_step_up_required" : "refused", done.message);
        }
        return { ok: true, accepted: true, published: publish, prUrl: openedPrUrl, prNumber: openedPrNumber, freshUntil: windowAfter(principal, proof) };
      });
    },

    taskLand: async (principal, params) => {
      const taskId = requireString(params, "task");
      const key = requireString(params, "key");
      const into = typeof params["into"] === "string" && params["into"].length > 0 ? params["into"] : undefined;
      const undo = params["undo"] === true;
      const proof = boundProof(principal, params);
      return perform(principal, params, "task.land", { taskId, key, into: into ?? null, undo }, async ({ who }) => {
        if (/^(complete|rollback|dismiss)-/.test(key)) {
          const family = familyInView(runtime, who.name, taskId, false);
          const one = unresolvedLandingOf(store, family.root.id);
          const action = one && (["complete", "rollback", "dismiss"] as const).find(kind => recoveryKeys(one)[kind] === key);
          if (!one || !action || into !== undefined || undo) throw new CompanionActionError("changed", "This landing changed. Review it again.");
          const resolved = await resolveUnresolvedLanding(store, taskId, action, { kind: "passkey", who, proof, clock: runtime.clock },
            { repos: who.repos }, now(), { root: runtime.evidenceRoot, ...(deps.git ? { git: deps.git } : {}) }, one);
          if (!resolved.ok) throw new CompanionActionError(resolved.reason === "authority" && proof.kind === "lease" ? "passkey_step_up_required" :
            resolved.reason === "stale" ? "changed" : "refused", resolved.message);
          if (resolved.outcome === "already-clear") throw new CompanionActionError("changed", resolved.message);
          if (proof.kind === "lease") renewPasskeyLease(store, { ...principal, now: now(), id: proof.sessionId! });
          return { ok: true, landed: resolved.outcome === "landed", mode: action === "complete" && one.kind === "undo" ? "undo" : action, branch: one.branch,
            commit: action === "rollback" ? one.old : one.commit, freshUntil: windowUntil(principal) };
        }
        const res = await land(
          store,
          taskId,
          { key, ...(into === undefined ? {} : { into }), ...(undo ? { undo: true } : {}) },
          { kind: "passkey", who, proof, clock: runtime.clock },
          { repos: who.repos },
          now(),
          { root: runtime.evidenceRoot, ...(deps.git === undefined ? {} : { git: deps.git }) },
        );
        // land() refuses only when nothing landed; a crash mid-landing throws and settles `unknown`. A landing (or a
        // replay of one) never opens an approvals window. A plan that moved on since the phone read it is `changed`.
        if (!res.ok) {
          if (proof.kind === "lease" && res.reason === "authority")
            throw new CompanionActionError("passkey_step_up_required", res.message);
          if (res.reason === "stale") throw new CompanionActionError("changed", "What would land changed since you reviewed it. Nothing landed.");
          throw new CompanionActionError("refused", res.message);
        }
        if (!res.replayed && proof.kind === "lease") renewPasskeyLease(store, { ...principal, now: now(), id: proof.sessionId! });
        return { ok: true, landed: true, replayed: res.replayed, branch: res.branch, commit: res.commit, mode: res.mode, handoffCommand: res.handoff?.command ?? null, freshUntil: windowUntil(principal) };
      });
    },

    taskShip: async (principal, params) => {
      if (deps.phoneMerge !== true) throw new CompanionActionError("refused", PHONE_MERGE_OFF);
      const runIdRaw = params["runId"];
      if (typeof runIdRaw !== "number" || !Number.isInteger(runIdRaw) || runIdRaw <= 0) {
        throw new CompanionActionError("invalid_params", "runId is required");
      }
      const anyway = params["anyway"] === true;
      const proof = boundProof(principal, params);
      return perform(principal, params, "task.ship", { runId: runIdRaw, anyway, step: params["step"] }, async ({ accountName }) => {
        const res = await mergeAsPerson(store, {
          runId: runIdRaw, step: params["step"],
          name: accountName,
          passkey: proof, evidenceRoot: runtime.evidenceRoot,
          anyway,
          ...(deps.publishExec === undefined ? {} : { exec: deps.publishExec }),
          clock: runtime.clock,
        });
        if (!res.ok) {
          if (proof.kind === "lease" && res.reason === "password")
            throw new CompanionActionError("passkey_step_up_required", res.message);
          // The merge ran but GitHub couldn't be read back: it may have merged. Anything else merged nothing.
          if (res.reason === "unconfirmed") throw new CompanionActionError("outcome_unknown", res.message);
          // The pull request, its head or its merge method moved on since the passkey signed them: nothing merged.
          if (res.reason === "changed") throw new CompanionActionError("changed", "This pull request changed since you reviewed it. Nothing merged.");
          // It merged, but not where the passkey said: recorded on the task as needing a person, never a plain refusal.
          if (res.reason === "elsewhere") throw new CompanionActionError("merged_elsewhere", res.message);
          throw new CompanionActionError("refused", res.message);
        }
        if (proof.kind === "lease") renewPasskeyLease(store, { ...principal, now: now(), id: proof.sessionId! });
        return { ok: true, shipped: true, commit: res.commit, freshUntil: windowUntil(principal) };
      });
    },

    taskResume: async (principal, params) => {
      const taskId = requireString(params, "task");
      if (!TASK_ID.test(taskId)) throw new CompanionActionError("invalid_params", "Invalid task id.");
      const runIdRaw = params["runId"];
      if (typeof runIdRaw !== "number" || !Number.isInteger(runIdRaw) || runIdRaw <= 0) throw new CompanionActionError("invalid_params", "runId is required");
      // This phone's approvals window carries it (owner decision, 2026-11-29); otherwise a live assertion, which then opens
      // the window.
      const proof = proofOf(principal, params, true);
      standsApprover(principal);
      const idempotencyKey = requireIdempotencyKey(params);
      const requestHash = sha256(canonicalJson({ method: "task.resume", target: { taskId, runId: runIdRaw } })).toString("hex");
      type Outcome = { kind: "ok"; value: Record<string, unknown>; replayed: boolean } | { kind: "error"; code: CompanionActionError["code"]; message: string };
      // The receipt's claim, the resume (its proof row and the passkey's consumption included) and the settled answer commit
      // together (Codex final #6): a crash leaves all of them or none. The receipt lasts for the pairing (durable method).
      const outcome = store.deciding(() => {
        const { accountName } = standsApprover(principal);
        familyInView(runtime, accountName, taskId, true);
        const ref = store.lookupRef(taskId);
        if (ref) store.askAboutResume(runIdRaw, ref.id);
      }, (): Outcome => {
        const { accountName } = standsApprover(principal);
        const t = now();
        if (getDeviceIdempotency(store.handle, principal.deviceId, idempotencyKey) === null && durableReceiptsOf(store.handle, principal.deviceId) >= DURABLE_RECEIPTS_PER_DEVICE) {
          return { kind: "error", code: "refused", message: "This iPhone has acted as many times as Toolroll keeps for one phone. Remove it in Settings → Phone on your Mac and pair it again." };
        }
        const claim = claimDeviceIdempotency(store.handle, { deviceId: principal.deviceId, idempotencyKey, method: "task.resume", requestHash, now: t });
        if (claim.status === "conflict") return { kind: "error", code: "idempotency_key_conflict", message: "This idempotency key was already used for a different request." };
        if (claim.status === "in_flight") return { kind: "error", code: "in_progress", message: "That action is already running on your Mac." };
        if (claim.status === "unknown") return { kind: "error", code: "outcome_unknown", message: "The previous attempt didn't finish cleanly. Refresh to check the current state." };
        if (claim.status === "completed") {
          const stored = JSON.parse(claim.outcomeJson) as { kind?: unknown; value?: unknown; code?: unknown; message?: unknown };
          if (stored.kind === "ok") return { kind: "ok", value: stored.value as Record<string, unknown>, replayed: true };
          return { kind: "error", code: String(stored.code) as CompanionActionError["code"], message: String(stored.message) };
        }
        const done = ((): Outcome => {
          try { familyInView(runtime, accountName, taskId, true); } catch (error) {
            if (!(error instanceof CompanionActionError)) throw error;
            return { kind: "error", code: "not_found", message: "No such task." };
          }
          const res = resumeTaskStop(store, { taskId, runId: runIdRaw, by: verifiedAuthor(accountName), via: "phone", passkey: { accountName, proof } }, t);
          if (res.ok) return { kind: "ok", value: { ok: true, resumed: true, task: taskId, runId: runIdRaw, waiting: res.gate === null ? null : res.gate.condition }, replayed: false };
          if (res.reason === "passkey") return { kind: "error", code: proof.kind === "lease" ? "passkey_step_up_required" : "passkey_failed", message: res.detail };
          if (res.reason === "changed" || res.reason === "already-resumed" || res.reason === "superseded") {
            return { kind: "error", code: "changed", message: res.reason === "changed" ? res.detail : "This stop changed since you looked. Nothing was resumed." };
          }
          return { kind: "error", code: "refused", message: res.detail };
        })();
        settleDeviceIdempotency(store.handle, principal.deviceId, idempotencyKey, "completed",
          JSON.stringify(done.kind === "ok" ? { kind: "ok", value: done.value } : { kind: "error", code: done.code, message: done.message }), t);
        return done;
      }, (): Outcome => ({ kind: "error", code: "changed", message: "The stop changed. Try again." }));
      if (outcome.kind === "error") throw new CompanionActionError(outcome.code, outcome.message);
      if (outcome.replayed) return { ...outcome.value, freshUntil: windowUntil(principal) };
      deps.onMutated?.();
      return { ...outcome.value, freshUntil: windowAfter(principal, proof) };
    },

    passkeyPolicy: async (principal, params) => {
      if (params["action"] === "commands") {
        const failure = store.transact(() => {
          const t = now();
          const { accountName } = standsApprover(principal);
          if (principal.workspaceId !== store.workspaceIdentity().id || !store.isInstanceOperator(accountName) || store.isDemo())
            throw new CompanionActionError("refused", "Only the owner can change command visibility.");
          if (typeof params["dismiss"] === "string" && Object.keys(params).length === 2) {
            if (!dismissCommandNotice(store, accountName, params["dismiss"], t)) throw new CompanionActionError("changed", "Reload Settings.");
            return null;
          }
          // Spend the signed answer even if the live terms changed. Only the independently resolved terms can authorize a write.
          let signed: string | null = null;
          if (params["assertion"]) {
            const proof = liveProofOf(principal, params);
            const row = getPasskeyChallenge(store.handle, proof.challenge);
            const original = row && JSON.parse(row.bindingJson) as VerbChallengeBinding;
            if (original?.verb !== "policy" || !("action" in original) || original.action !== "commands")
              throw new CompanionActionError("passkey_failed", "Choose again.");
            const repo = original.project === "all" ? null : phoneProjects(runtime, principal).find(p => p.id === original.project)?.repo ?? null;
            const verified = verifyPasskeyAction(store, { accountName, repo, ...(repo === null ? { anyProject: true } : {}),
              verb: "policy", expectedBinding: original, proof, now: t });
            if (!verified.ok) throw new CompanionActionError("passkey_failed", verified.message);
            if (repo === null && original.project !== "all") return { error: new CompanionActionError("not_found", "Project unavailable.") };
            signed = canonicalJson(original);
          }
          try {
            store.savepoint(() => {
              const { binding, repo } = commandTerms(principal, params, false, t);
              if (binding.on && !signed) throw new CompanionActionError("passkey_step_up_required", "Confirm with your passkey.");
              if (signed && signed !== canonicalJson(binding)) throw new CompanionActionError("passkey_failed", "Settings changed. Choose again.");
              setLiveCommands(store, { repo, commands: binding.inherit ? null : binding.on, by: accountName, via: "iPhone" }, t);
            });
            return null;
          } catch (error) { return { error }; }
        });
        if (failure) throw failure.error;
        deps.onMutated?.();
        return { ok: true };
      }
      if (params["action"] === "fast") {
        if (sessionRequested(params) || !params["assertion"]) throw new CompanionActionError("passkey_step_up_required", "Confirm Fast with your passkey.");
        if (Object.keys(params).some(k => !["action", "on", "digest", "challenge", "assertion"].includes(k))) throw new CompanionActionError("invalid_params", "Choose only Fast.");
        const { accountName } = standsApprover(principal);
        const t = now();
        const binding = fastBinding(accountName, params, t);
        const problem = changeFastApprovals(store, fastContext(accountName, t), binding.on, binding.digest, () => {
          standsApprover(principal);
          const checked = verifyPasskeyAction(store, { accountName, repo: null, anyProject: true,
            verb: "policy", expectedBinding: binding, proof: liveProofOf(principal, params), now: t });
          if (!checked.ok) throw new CompanionActionError("passkey_failed", checked.message);
          return "passkey";
        });
        if (problem) throw new CompanionActionError("refused", problem);
        deps.onMutated?.();
        return { ok: true, policy: phoneApprovalPolicyOf(store, principal.deviceId), freshUntil: null };
      }
      const minutes = params["minutes"];
      if (!isPhoneApprovalWindow(minutes)) throw new CompanionActionError("invalid_params", "minutes must be 0, 15, 60 or 480");
      for (const key of Object.keys(params)) if (!["minutes", "challenge", "assertion"].includes(key)) throw new CompanionActionError("invalid_params", `unknown parameter ${key}`);
      const changed = store.transact(() => {
        const { accountName } = standsApprover(principal);
        const t = now();
        const current = phoneApprovalPolicyOf(store, principal.deviceId);
        // Asking less often (a longer window, or a fixed one made renewable) is a person's yes, proved now with a live
        // passkey bound to exactly this setting; asking more often needs nothing. Decided and written in this one transaction.
        if (loosens(current, minutes)) {
          if (params["assertion"] === undefined) throw new CompanionActionError("passkey_step_up_required", "Confirm with your passkey to ask less often.");
          const verified = verifyPasskeyAction(store, { accountName, repo: null, anyProject: true, verb: "policy", expectedBinding: { verb: "policy", minutes }, proof: liveProofOf(principal, params), now: t });
          if (!verified.ok) throw new CompanionActionError("passkey_failed", verified.message);
        }
        return setPhoneApprovalPolicy(store, { deviceId: principal.deviceId, minutes, by: accountName, via: "phone", now: t });
      });
      deps.onMutated?.();
      return { ok: true, policy: { minutes: changed.to, source: "phone", words: phoneApprovalWords(changed.to), choices: [...PHONE_APPROVAL_WINDOWS] }, freshUntil: null };
    },
  };
}

// Kept after createCompanionActions: src/password-freshness.test.ts pins this file's functions by position.

/** Accept and open a pull request, or open one for a result already accepted (render-results.ts completionForm's words). */
function openPullRequestTerms(destination: PublishDestination | null, accepted: boolean): FinishTerms {
  const target = destination === null ? null : `${destination.githubRepo} into ${destination.base}`;
  return { kind: "open-pr", title: accepted ? "Open pull request" : "Accept and open pull request", target, destination,
    lines: [`${accepted ? "" : "Finishes the task. "}A pull request opens${target === null ? "" : ` on ${target}`} from this exact commit${destination?.draft === true ? ", as a draft" : ""}.`] };
}

/** A landing's terms: the lines the console's Land page reads (local-landing.ts landingWords), and the facts they name. */
function landTerms(plan: LandingPlan): FinishTerms {
  return { kind: plan.kind, title: plan.kind === "undo" ? "Undo landing" : `Land on ${plan.branch}`, branch: plan.branch,
    commit: plan.kind === "undo" ? plan.reverts?.landed ?? null : plan.squash?.commit ?? null, onto: plan.old, checks: plan.checks,
    handoff: plan.mode === "handoff", remembers: !plan.recorded, lines: landingWords(plan) };
}

/** A merge's terms: the bound pull request, head and method, and its checks as the console's pull request card reads them. */
function mergeTerms(store: Store, runId: number, binding: Extract<VerbChallengeBinding, { verb: "ship" }>): FinishTerms {
  const base = binding.base;
  const view = pullRequestViewOf(store, runId);
  const how = binding.method === "squash" ? "Squash-merges" : binding.method === "rebase" ? "Rebase-merges" : "Merges";
  const anyway = view?.fullCheck == null ? null : view.fullCheck.message;
  return { kind: "merge", title: `Merge pull request #${binding.prNumber}`, pr: binding.prNumber, url: view?.prUrl ?? null, head: binding.headSha,
    method: binding.method, githubRepo: binding.githubRepo, base, checks: view?.label ?? null, checksDetail: view?.detail ?? null, anyway,
    lines: [`${how} PR #${binding.prNumber} into ${base ?? "the base branch"} and deletes its branch.`] };
}

/** The task's family, in view for the account (asked as its request actor) on a project it can still access; `exact`:
 * the task is the family's current version. Else not_found. */
function familyInView(runtime: CompanionReadRuntime, accountName: string, taskId: string, exact: boolean): NonNullable<ReturnType<CompanionReadRuntime["familyOf"]>> {
  const family = requestContext.run({ csrf: "", returnTo: "/", actor: accountName }, () => runtime.familyOf(taskId));
  if (family === null || family.problem !== null || (exact && family.current.id !== taskId) || !runtime.visible(family.current.repo) || !runtime.store.accountCanAccess(accountName, family.current.repo)) {
    throw new CompanionActionError("not_found", "No such task.");
  }
  return family;
}
