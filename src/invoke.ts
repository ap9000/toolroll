import { withCliLaunch } from "./cli-launch.js";
import { APPROVE_AGAIN, promisedLimit } from "./launch-access.js";
import { personEnv } from "./program-folders.js";
import { logEvent } from "./computer-use/retention.js";
/**
 * The invocation gateway: the only door to any provider binary (§5).
 *
 * "Never let an LLM poll" is only enforceable if there is exactly one place
 * that can start an LLM, and this is it. Every call verifies an open run
 * record WHOSE RECORDED PROVIDER MATCHES the one about to spawn (a repair
 * resumed on the wrong harness is a meaningless session id and a silent
 * fresh spend — refused here, structurally), stamps `provider_started_at`
 * the instant before the process spawns, and parses usage off the envelope
 * of EVERY completed process — nonzero exits included, because a failed
 * turn still spent money and a cost report that skips failures is a
 * smaller number, not a truer one.
 *
 * The architecture test asserts the boundary by imports, not by string
 * scan: only this module imports the registry's spawning surface
 * (`adapterFor`), and only builder, planner, reviewer, and scout import
 * `invokeAgent`.
 */

import { askLimits } from "./provider-limits.js";
import { geminiLaunch, keepGeminiChat, prepareGeminiHome, pruneGeminiHomes, seedGeminiSignIn, type GeminiHome } from "./gemini-home.js";
import { tempEnv } from "./temp-env.js";
import { takeEvalDispatch } from "./eval-gate.js";
import { leadTokenEnvNames, TELEGRAM_TOKEN_ENVS, withoutLeadTokenEnv } from "./names.js";
import { launchSettingsGrants, removeLaunchSettings, settingsNeedFile, writeLaunchSettings } from "./launch-settings.js";
import { adapterFor, auditOf, claudePluginEnv, claudeSettingsCarryFence, claudeSettingsJson, isolationUnsupported, resolvedEffort, softDenial, ALL_CREDENTIAL_ENV, type AgentSpec, type Invocation, type ProviderRunner, type AgentEnding } from "./provider.js";
import { readProviderKey, readAuthModeStrict, PROVIDER_KEY_ENV, OWN_KEY_ENV, type AuthMode } from "./keys.js";
import { acpModelMatches } from "./acp-client.js";
import { ACP_AGENTS, isAcpProvider, isKeyedProvider, type AcpProviderId } from "./acp-agents.js";
import { isolatedPiHome, piCredentialSnapshot, piModelProblem, piSnapshotBilling, type PiHome } from "./pi-build.js";
import { launchFromJson, verifyLaunch } from "./acp-attest.js";
import { AttemptLost, retryWriteOnBusy, saveAttempt, saveGaveUp } from "./busy-retry.js";
import { classifyTerminal, terminalMatchesLimit } from "./exhaustion.js";
import { captureProviderFailure } from "./provider-capture.js";
import { adoptedWorkflowCap, workflowLaunch } from "./workflow-budget.js";
import { chainCustodyProblem, closeWalkSignedOut, pinnedEntryOf } from "./fallback.js";
import { claudeSettingsSignIn, codexLoginBilling, livePlanLogin, PLAN_LOGIN_PROVABLE } from "./plan-login.js";
import { providerAnswered } from "./provider-auth.js";
import { setTimeout as delay } from "node:timers/promises";
import { CLAUDE_RENEWAL_MS, renewClaudeLogin } from "./status-probe.js";
import { attestProvider, reportedVersion, type VersionProbe } from "./attest.js";
import { resolveChildEnv, STREAM_OVERFLOW_CODE, run as runCommand, runAcpSession, runClaudeStreamJsonl, runGeminiStreamJsonl, runOwnerTag, runStreamJsonl, streamsInput, type ExecResult } from "./exec.js";
import { spawn as spawnChild, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { currentContainment } from "./containment.js";
import { isDatabaseBusy, recordCheckStamp, recordRunAcpCapabilities, recordRunBillingBasis, recordRunCostUnknown, recordRunModelReported, type Store } from "./store.js";
import { heartbeat } from "./claim.js";
import type { RunOptions } from "./exec.js";
import { confirmLegacyHandoff, launchWitnessedRunHost, legacyRunHostCustodyCallbacks, runHostCustodyCallbacks, witnessedRunner } from "./process-custody.js";
import { runPiStreamJsonl } from "./pi-build.js";
import {
  createRunHostDir, distSupportsClaudePipe, hostExitToExecResult, isCredentialEnvName, runHostsRoot, RUN_HOST_PROTOCOL_VERSION,
  discardAbortedHostPointer, spawnRunHost, superviseRunHost, tailLegacyRunHost, writeRunAdoptionContext, writeRunHostRecord,
  type RunAdoptionContext, type RunHostRecord, type RunHostSpec, type RunHostTransport,
} from "./run-host.js";
import { activeEngineClient, OwnEngine, registerRunHostLaunch, type EngineChannel } from "./engine-launch.js";
import { processStart, type ProcessProbe } from "./runner-process.js";
import { sleep } from "./sleep.js";
import { stopRequestedFor, stopWords, underStopWatch } from "./task-control.js";
import { childDatabaseEnv, childDatabaseFolder, isolatedChildDatabase, removeChildDatabase as removeAgentDatabase } from "./child-database.js";
import { checkoutResourceEnv, readVerifiedCheckoutResources, trustedCheckoutDbDir } from "./checkout-resources.js";
import { RunSignInError, noToolsArgs, prepareRunTools, type ToolContainment, type ToolLaunchArgs } from "./project-tools.js";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { refusalFixes, withFixes } from "./preflight.js";
import type { Runner } from "./worktree.js";
import { basename, dirname, join } from "node:path";
import { poolRootOf } from "./worktree.js";
import { launchStorage, storageRefusalOf, type ProtectedStorage } from "./protected-storage.js";
import { ownToolsInFastMode, checkLaunchRoot, githubSignInGrants, signInGrants, signInIsItself, type NetworkFence, type SignInGrants } from "./agent-fence.js";
import { localModeOn } from "./local-owner.js";
import { ownerMode } from "./owner-mode.js";
import { CHECK_STAMP_VERSION, EVERYWHERE, unfencedStamp, type CheckStamp } from "./check-stamp.js";
import { CHECK_ACCESS_DEFAULT, checkAccessHere, localModeCap, narrowestAccess, narrowestNetwork, signInsAvailable, type CheckAccess } from "./check-access.js";
import { readDenyPath } from "./legacy-access.js";
import { GUARD_REFUSAL } from "./toolroll-guard.js";
import { canonicalJson } from "./canonical-json.js";
import { deliveredFile } from "./code-map-admission.js";
import { skillsGrant, type LaunchSkills } from "./skills-manifest.js";
import { buildCacheEnv, buildCacheFolder, checkoutBuildCacheFolder, codexSessionsFolder, codexSessionsName, piSessionsFolder, piSessionsName, grantFolder, writeAllowlist, type WorktreeBinding, WRITES_DEFAULT, type WritesMode, CheckoutBindingError, ExactFileChanged, trustedWorktreeBinding, checkoutGitEnv, HARDENED_GIT_ARGS, codexFenceArgv, fenceFor, fenceGrants, fencedGitEnv, LEGACY_SANDBOX, launchSandboxOf, type LaunchSandbox, linuxFenceAvailable, macosFenceAvailable, NO_GRANTS, sandboxedSpawn, serverGrantsOf, runFolders, taskBoundary, type FenceGrants, type FenceMethod } from "./agent-fence.js";
import { seedCheckoutCache, sharedDepsRoot, sharedRepoCacheDir } from "./shared-deps.js";
import type { BrokerOptions } from "./tool-broker.js";
import { hostedLeaseHeld, isEngineOwnedHost, runOccupancyProblem } from "./host-custody.js";
import { providerOnlyNetwork, repositoryEcosystems, resolveNetwork, type LoopbackMode, type NetworkProfile } from "./egress.js";
import { projectHelpers } from "./project-helpers.js";
import { claudeConfigDir, claudeDefaults, codexDefaults, codexHomeDir, codexCertificates, isolatedCodexHome, pruneCodexSessions, withCodexSessionsLock, type CodexHome, type ProviderDefaults } from "./provider-home.js";
import { billingOf, claudeBillingFrom, seenBilling } from "./spend.js";
import { agentRefusal } from "./policy.js";
import { FLOW_CLOCK_ENV } from "./flow-clock.js";
import { primaryResultEvent, topLevelEvent } from "./stream-scope.js";

export type { ProviderRunner } from "./provider.js";

/** "Within seconds": how soon a silent failed run must end for its stderr to
 * be read for the sign-in signal. */
const AUTH_EARLY_EXIT_MS = 30_000;

/** A value-only preflight: a settings-dependent login cannot survive empty setting sources. A sandbox around the plane
 * (a project check's fence, say) may hide the file while the CLI still signs in from its keychain: isolated builds never
 * load it, and a login that needed it fails within seconds and is reported as one. */
function claudeSettingsAuthProblem(configDir: string): string | null {
  const read = claudeSettingsSignIn(join(configDir, "settings.json"));
  if ("problem" in read) {
    if (read.problem === "unreadable") return "Can't read your Claude settings.json to check sign-in. Restore access to that file and try again. Isolated builds do not load it.";
    if (read.problem === "invalid") return "Your Claude settings.json is not valid JSON. Fix that file and try again. Isolated builds do not load it, so Toolroll must check whether sign-in depends on it first.";
    return "Your Claude settings.json must contain an object. Fix that file and try again. Isolated builds do not load it.";
  }
  return read.keys.length === 0 ? null
    : `Your Claude settings.json defines sign-in settings: ${read.keys.join(", ")}. Isolated builds do not load that file. Use a Claude login that works without these settings, or select another build provider in Settings. Toolroll has not changed your login or copied these values.`;
}

/**
 * A provider can run the repository's own CLI. In a self-hosting build that
 * must never mean "open the database that launched me": a migration from the
 * candidate checkout would change the live schema underneath the older
 * supervisor, and even a read can contend with its watch transaction. Every
 * provider process therefore sees a unique disposable Toolroll
 * database while retaining its normal HOME/XDG environment for subscriptions
 * and unrelated developer tools.
 */
function isolatedAgentDatabase(runId: number): { dir: string; file: string } {
  return isolatedChildDatabase(`agent-${runId}`);
}

/** Defend the durable registry even when a test or alternate transport calls
 * the callback directly instead of passing through an in-tree JSONL runner. */
function transportSessionId(id: unknown): string | null {
  if (typeof id !== "string") return null;
  const normalized = id.trim();
  return normalized === "" ? null : normalized;
}

type ProviderUsage = {
  tokensIn: number | null;
  tokensOut: number | null;
  costUsd: number | null;
};

export type AgentOutcome = {
  code: number;
  stderr: string;
  timedOut: boolean;
  notFound: boolean;
  /** The harness session, for repair-by-resume on the SAME provider. */
  sessionId: string | null;
  /** The agent's spoken conclusion — diagnostics, never the handoff. */
  finalMessage: string | null;
  /** Claude's `structured_output` alone (see ParsedEnvelope) — the only
   * field a structured handback may be read from. */
  structuredOutput?: string | null;
  /** The harness's own account of the ending, when its dialect has one. */
  ending?: AgentEnding | null;
  usage: ProviderUsage;
  /**
   * The harness never came up: the provider has an init signal, it was not
   * seen, and the turn also has nothing to show. Config, auth, or install —
   * not an agent's attempt, and callers must not treat it as one (M5
   * provider audit: init failure is retryable infrastructure, and its
   * distinct reason keeps a broken environment from reading as three
   * strikes of bad agent work).
   */
  initFailed: boolean;
  /** An ACP conversation's facts (provider.ts ParsedEnvelope.acp): read by the conformance check only. */
  acp?: NonNullable<import("./provider.js").ParsedEnvelope["acp"]>;
};

/**
 * The value-shaped gateway result (Phase 3 B5): a refusal is a VALUE, so
 * every caller's try/finally worktree release and disposition run exactly
 * as they do for any other outcome — nothing here throws for these.
 *
 * - `provider-unattested`: the pre-spawn check failed (races past the
 *   tick's pre-claim skip — an executable swap mid-tick). No process
 *   started; the refused version is stamped on the run.
 * - `provider-protocol`: the harness ran and broke its own contract — a
 *   zero exit without the required terminal proof (A4), or an init
 *   identity that does not match the minted one (A5). Spend was recorded;
 *   the handoff must never be ingested.
 */
export type InvokeResult =
  | { kind: "ran"; outcome: AgentOutcome }
  | {
      kind: "refused";
      reason: "provider-unattested" | "provider-init" | "provider-protocol" | "tool-denied" | "runner-custody" | "auth-mode" | "route-authority" | "stopped" | "containment" | "protected-storage";
      providerVersion: string | null;
      diagnostic: string | null;
      /** Bounded agent reply when a spawned turn later failed a protocol
       * gate. Pre-spawn refusals omit it because no reply can exist. */
      finalMessage?: string | null;
      /** An ACP conversation's facts, when the refusal came after a spawn (the conformance check grades a cancel). */
      acp?: NonNullable<import("./provider.js").ParsedEnvelope["acp"]>;
    };

/**
 * Spend money, on the record. Throws — never refuses quietly — when the run
 * is missing, already finished, or recorded against a different provider:
 * a caller that reaches for a harness without a matching open run is a
 * bug, not a case. Attestation and protocol refusals are VALUES (above),
 * not throws — those are cases, and they must dispose cleanly.
 */
/**
 * What a launch may reach on the network (egress.ts, docs/plans/agent-baseline-hardening.md arc 1). `policy`: the
 * network a build's approval sealed (or the narrowed legacy one), enforced through the run's own proxy. `via`: the
 * caller already runs the proxy (a scout's public-web proxy, its browser): only those loopback ports are reachable.
 * Absent: the provider's own hosts only (a planner, a check — nothing that installs or browses).
 */
export type LaunchNetwork = { policy: NetworkProfile } | { via: number[] };

/** Thrown when a worker leaves a host for adoption, including when shutdown cannot prove exit. Callers exit
 * cleanly without finishing the run, releasing the claim, or removing the worktree. */
export class RunHostHandedOff extends Error {
  readonly runId: number;
  readonly hostDir: string;
  constructor(runId: number, hostDir: string) {
    super(`run #${runId} handed off to its detached host for worker restart`);
    this.name = "RunHostHandedOff";
    this.runId = runId;
    this.hostDir = hostDir;
  }
}

function runHostTransportFor(defaultRunner: ProviderRunner): RunHostTransport {
  if (defaultRunner === runClaudeStreamJsonl) return "claude-stream-jsonl";
  if (defaultRunner === runStreamJsonl) return "stream-jsonl";
  if (defaultRunner === runGeminiStreamJsonl) return "gemini-stream-jsonl";
  if (defaultRunner === runPiStreamJsonl) return "pi-stream-jsonl";
  if (defaultRunner === runAcpSession) return "acp";
  return "plain";
}

/** The run host's spawn variable carrying the copied Pi sign-in (never written to spec.json, never the agent's). */
const PI_RENEWAL_ENV = "TOOLROLL_RUN_HOST_PI_RENEWAL_SECRET";

function currentRuntimeDist(): string {
  return dirname(fileURLToPath(import.meta.url));
}

export const HOST_EXIT_GRACE_MS = 2_000;

/**
 * When a detached run host crashes while its agent or another witnessed/owned process still survives,
 * keep the invocation held (renewing the claim lease and preserving `run-<id>.json`) until custody proves
 * every process of the run gone — or throw `RunHostHandedOff` if the worker stops, hands off or reaches the end of its
 * `--for` window, so the claim, worktree, and pointer stay intact for the next worker.
 */
async function waitForHostCustody(
  store: Store,
  runId: number,
  hostDir: string,
  clock: () => Date,
  options: { shouldHandoff?: () => boolean; shouldStop?: () => boolean; stopGraceMs?: number },
): Promise<void> {
  let lastBeatWall = 0;
  let lastBeatClock = Number.NEGATIVE_INFINITY;
  let stopSeenAt: number | null = null;
  const stopGraceMs = options.stopGraceMs ?? 0;
  for (;;) {
    const now = clock();
    let surviving = true;
    try {
      const run = store.getRun(runId);
      surviving = (run !== null && hostedLeaseHeld(store, run.leaseId, now)) || runOccupancyProblem(store, runId, now) !== null;
    } catch (error) {
      if (!isDatabaseBusy(error)) throw error;
      surviving = true;
    }
    if (!surviving) return;
    if (options.shouldHandoff?.() === true) {
      throw new RunHostHandedOff(runId, hostDir);
    }
    const stopping = options.shouldStop?.() === true || store.workerShutdown !== undefined;
    if (stopping || store.windowEnded) {
      if (stopSeenAt === null) stopSeenAt = Date.now();
      // The end of the window lets what is under way finish, so what a host left behind gets its moment too.
      if (Date.now() - stopSeenAt >= (stopping ? stopGraceMs : HOST_EXIT_GRACE_MS)) {
        throw new RunHostHandedOff(runId, hostDir);
      }
    }
    if (Date.now() - lastBeatWall >= 60_000 || now.getTime() - lastBeatClock >= 60_000) {
      try {
        const cur = store.getRun(runId);
        if (cur !== null && cur.outcome === null && cur.leaseId !== "") {
          heartbeat(store, cur.leaseId, now);
        }
        lastBeatWall = Date.now();
        lastBeatClock = now.getTime();
      } catch (error) {
        if (!isDatabaseBusy(error)) {
          lastBeatWall = Date.now();
          lastBeatClock = now.getTime();
        }
      }
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

export type ReviewLaunchOptions = {
  /** The project repository recorded in Toolroll's store (trusted). */
  repo: string;
  /** The detached read-only review checkout created by Toolroll in the review pool. */
  checkout: string;
  /** The review pool root directory (for trustedWorktreeBinding). */
  poolRoot: string;
  /** Review broker MCP launch args (Claude --mcp-config or Codex -c mcp_servers.toolroll-review.*). */
  brokerTools?: ToolLaunchArgs | null;
};

/** What an agent's answer brings (billing, usage, its session, its model, how it ended), gathered and saved together. */
function answerOf(store: Store, runId: number, clock: () => Date) {
  const writes: (() => void)[] = [];
  const add = (write: () => void): void => { writes.push(write); };
  return {
    add,
    report: ({ acp, agentReportedUsage }: { acp?: { loadSession?: boolean | null }; agentReportedUsage?: string | null }): void => {
      const loadSession = acp?.loadSession;
      if (loadSession != null) add(() => { try { recordRunAcpCapabilities(store, runId, { loadSession }, clock()); } catch { /* observational */ } });
      add(() => store.stampAgentReportedUsage(runId, agentReportedUsage ?? null));
    },
    save: () => saveAttempt(store, runId, "what its agent's answer brought", clock, () => { for (const write of writes) write(); }),
  };
}

export async function invokeAgent(
  store: Store,
  runId: number,
  spec: AgentSpec,
  invocation: Omit<Invocation, "model">,
  options: RunOptions & { runner?: ProviderRunner; clock?: () => Date; versionProbe?: VersionProbe; keyHome?: string; accumulateUsage?: boolean; network?: LaunchNetwork; writes?: WritesMode; sandbox?: LaunchSandbox;
    claudeSignIn?: Pick<ClaudeTokenOptions, "platform" | "renew"> & { read: NonNullable<ClaudeTokenOptions["read"]> };
    /** Dedicated read-only review launch custody (checkout, pool, review broker). */
    reviewLaunch?: ReviewLaunchOptions;
    /** Narrow workspace access to read-only (investigate mode): checkout and git data stay write-denied in the OS fence. */
    readOnlyWorkspace?: boolean;
    /** Run-private folders outside the checkout allowed for writing in read-only mode (e.g. handoff output dir). */
    extraWritable?: readonly string[];
    /** The project skills this launch's brief names (skills-manifest.ts): their folder denied wherever it is, and this
     * launch's files rechecked, then granted file by file. */
    skills?: LaunchSkills | null;
    /** Custom evidence folder for this launch (denied by path even when no skills are supplied). */
    evidenceRoot?: string | null;
    /** Read again after every await, right before the spawn: why the network this launch was prepared with no longer
     * holds (the project narrowed it during setup), or null. A non-null answer starts nothing. */
    networkStillHolds?: () => string | null;
    /** When true, stop tailing the detached run host without killing it so the restarted worker adopts it. */
    shouldHandoff?: () => boolean;
    /** When true, the worker itself is stopping; used to preserve held crashed-host custody on shutdown. */
    shouldStop?: () => boolean;
    /** Optional process probe seam for detached run-host identity (tests). */
    hostProbe?: ProcessProbe;
    /** Optional caller metadata persisted beside the host so a restarted worker can complete settlement. */
    adoptionContext?: Omit<RunAdoptionContext, "v" | "invoke">;
    /** When set, adopt and tail an already-running (or exited) detached run host instead of spawning anew. */
    adoptHost?: { record: RunHostRecord; context: RunAdoptionContext | null };
    /** Set false in tests that specifically exercise in-process exec. */
    useRunHost?: boolean },
): Promise<InvokeResult> {
  // The open run row keeps this provider busy after its admission.
  if (!options.adoptHost) await withCliLaunch(store.databaseFile(), spec.provider, async () => {}, options.signal);
  const clock = options.clock ?? (() => new Date());
  if (options.accumulateUsage && invocation.phase !== "review") {
    throw new Error("accumulated usage is only for review turns");
  }
  const run = store.getRun(runId);
  if (run === null || run.outcome !== null) {
    throw new Error(
      `run ${runId} is not an open attempt — nothing spends without a run record that will outlive it`,
    );
  }
  if (!options.adoptHost) {
    const renewal = store.renewLaunchAccess(run.taskRef, clock(), run.role === "planner" || invocation.phase === "plan" ? "plan" : "launch");
    if (renewal) return { kind: "refused", reason: "containment", providerVersion: null, diagnostic: renewal };
    if (promisedLimit({ launch: options })) {
      return { kind: "refused", reason: "containment", providerVersion: null, diagnostic: APPROVE_AGAIN };
    }
  }
  if (options.accumulateUsage && run.role !== "reviewer") {
    throw new Error("accumulated usage is only for reviewer runs");
  }
  if (run.provider !== spec.provider) {
    throw new Error(
      `run ${runId} was opened for ${run.provider} but ${spec.provider} is about to spawn — a session resumed across harnesses is not a session`,
    );
  }

  // Session selection is durable authority, not an argv-only hint. A resumed
  // turn must name exactly the canonical identity already recorded on THIS
  // run before anything awaits or spawns. That makes a wrong child-row id a
  // caller bug in the same class as a wrong provider, and prevents COALESCE's
  // first-write rule from leaving row A while the process actually resumes B.
  const recordedSessionId = transportSessionId(run.sessionId);
  if (run.sessionId !== null && recordedSessionId === null) {
    throw new Error(`run ${runId} carries an empty durable session identity — nothing resumes an identity the registry cannot name`);
  }
  const requestedResumeSessionId =
    invocation.resumeSession === null ? null : transportSessionId(invocation.resumeSession);
  if (invocation.resumeSession !== null && requestedResumeSessionId === null) {
    throw new Error(`run ${runId} was asked to resume an empty session identity`);
  }
  if (requestedResumeSessionId !== null && recordedSessionId !== requestedResumeSessionId) {
    throw new Error(
      recordedSessionId === null
        ? `run ${runId} has no durable session identity matching the requested resume ${requestedResumeSessionId}`
        : `run ${runId} records session ${recordedSessionId} but was asked to resume ${requestedResumeSessionId}`,
    );
  }

  const requestedStartSessionId =
    requestedResumeSessionId !== null || invocation.startSessionId === undefined
      ? undefined
      : transportSessionId(invocation.startSessionId);
  if (requestedResumeSessionId === null && invocation.startSessionId !== undefined && requestedStartSessionId === null) {
    throw new Error(`run ${runId} was asked to start under an empty session identity`);
  }
  const startSessionId = requestedResumeSessionId !== null ? undefined : (requestedStartSessionId ?? undefined);
  // Multi-part automatic reviews run parts 2..N as fresh read-only sessions under the same reviewer run and
  // accumulate their usage onto it (build-review.ts).
  const freshReviewPart =
    invocation.phase === "review" && run.role === "reviewer" && options.accumulateUsage === true && requestedResumeSessionId === null;
  // An adopted host (quick update) is collected, never started again: its recorded session is the one it already runs,
  // whatever start identity the re-issued invocation carries, so this guard applies only to a real start.
  if (options.adoptHost === undefined && recordedSessionId !== null && requestedResumeSessionId === null && startSessionId !== recordedSessionId && !freshReviewPart) {
    throw new Error(
      `run ${runId} already records session ${recordedSessionId} but this invocation neither resumes nor starts under it`,
    );
  }

  // These agents do not support dedicated review (their adapters refuse it too): refused here, before anything is made.
  if (invocation.phase === "review" && (spec.provider === "gemini" || spec.provider === "pi" || isAcpProvider(spec.provider))) {
    options.reviewLaunch?.brokerTools?.cleanup();
    return { kind: "refused", reason: "containment", providerVersion: null, diagnostic: `Toolroll can't confine a dedicated reviewer that runs ${spec.provider}, so nothing was started. Choose Claude or Codex for reviews.` };
  }

  // An eval world (eval-gate.ts, docs/plans/evals-nightly.md part C): every dispatch takes one of the attempt's slots,
  // named for this run so the runner can match it to the run's record; past the case's limit nothing spawns. Outside
  // an eval world this changes nothing.
  const evalSlot = takeEvalDispatch(`run:${runId}`);
  if (evalSlot.active && !evalSlot.ok) return { kind: "refused", reason: "containment", providerVersion: null, diagnostic: evalSlot.why };

  let lastAnswer = -Infinity;
  const observe = (billing: ClaudeBillingSeen, event: Record<string, unknown>, mode: AuthMode) => {
    observeClaudeBilling(billing, event);
    if (run.role !== "builder" || spec.provider !== "claude" || !topLevelEvent(event)
        || event["type"] !== "assistant" || event["error"] != null) return;
    const message = event["message"] as { usage?: { output_tokens?: number } } | undefined;
    if (!(Number(message?.usage?.output_tokens) > 0)) return;
    const now = clock();
    if (now.getTime() - lastAnswer < 30_000) return;
    store.setServiceCursor(`auth-live:${mode}:${run.taskRef}`, run.id, now);
    lastAnswer = now.getTime();
  };
  const adapter = adapterFor(spec.provider);
  const { startSessionId: _untrustedStartSessionId, streamInput: _untrustedStreamInput, ...invocationWithoutStart } = invocation;

  // Adopted live/exited host fast-path: skip pre-spawn setup (it already ran when the host launched),
  // tail the detached host idempotently from its saved seq, then fall directly into the shared billing,
  // parsing, session-proof and terminal-contract settlement below.
  if (options.adoptHost !== undefined) {
    const adoptRecord = options.adoptHost.record;
    const adoptInv = options.adoptHost.context?.invoke ?? null;
    const adoptAuthMode: AuthMode = !isKeyedProvider(spec.provider) ? "agent-login"
      : adoptInv?.authMode === "api-key" ? "api-key" : "subscription";
    const adoptManagedKeyPresent = adoptInv?.managedKeyPresent === true;
    const adoptCodexLogin = adoptInv?.codexLogin === "subscription" || adoptInv?.codexLogin === "api-key" ? adoptInv.codexLogin : null;
    const adoptPiBilling = adoptInv?.piBilling === "subscription" || adoptInv?.piBilling === "api-key" ? adoptInv.piBilling : null;
    const adoptBillingSeen: ClaudeBillingSeen = { keySource: null, model: null, planWindows: false, answered: false };
    let adoptTransportSessionId: string | null = null;
    let adoptTransportConflict = false;
    const stateDir = store.databaseFile() !== null ? dirname(store.databaseFile()!) : dirname(dirname(adoptRecord.hostDir));
    const adoptResumeId = adoptInv?.resumeSessionId ?? requestedResumeSessionId;
    const adoptFreshReviewPart =
      freshReviewPart || (invocation.phase === "review" && run.role === "reviewer" && adoptInv?.accumulateUsage === true && adoptResumeId === null);
    const onAdoptSessionId = (id: string) => {
      const normalized = transportSessionId(id);
      if (normalized === null) return;
      if (adoptTransportSessionId === null) adoptTransportSessionId = normalized;
      else if (adoptTransportSessionId !== normalized) adoptTransportConflict = true;
      if (!adoptFreshReviewPart) store.stampRun(runId, { sessionId: normalized });
    };
    const onAdoptStreamEvent = (event: Record<string, unknown>) => {
      observe(adoptBillingSeen, event, adoptAuthMode);
      options.onStreamEvent?.(event);
    };
    const engineOwned = isEngineOwnedHost(store, runId);
    const tailed = engineOwned
      ? await superviseRunHost(stateDir, adoptRecord, {
        ...runHostCustodyCallbacks(store, runId, clock, adoptRecord),
        ...(store.databaseFile() === null ? {} : { databaseFile: store.databaseFile()! }),
        alreadyRegistered: true,
        resumeFromCursor: true,
        ...hostStopControls(store, runId, options.shouldHandoff),
        onSessionId: onAdoptSessionId,
        onStreamEvent: onAdoptStreamEvent,
      }, adoptRecord.lastSeq)
      : await tailLegacyRunHost(stateDir, adoptRecord, {
        ...legacyRunHostCustodyCallbacks(store, runId, clock, adoptRecord, adoptRecord.lastSeq),
        ...hostStopControls(store, runId, options.shouldHandoff),
        confirmHandoff: info => confirmLegacyHandoff(store, stateDir, adoptRecord, info.lastSeq, clock()),
        ...(options.hostProbe === undefined ? {} : { probe: options.hostProbe }),
        onSessionId: onAdoptSessionId,
        onStreamEvent: onAdoptStreamEvent,
      });
    if (tailed.kind === "handed-off") {
      throw new RunHostHandedOff(runId, adoptRecord.hostDir);
    }
    if (tailed.kind === "crashed") {
      // Never return a failed result that would let builder/planner/dispose release the lease while
      // a detached agent or witnessed subprocess still survives the crashed host.
      await waitForHostCustody(store, runId, adoptRecord.hostDir, clock, {
        ...(options.shouldHandoff === undefined ? {} : { shouldHandoff: options.shouldHandoff }),
        ...(options.shouldStop === undefined ? {} : { shouldStop: options.shouldStop }),
      });
      return {
        kind: "ran",
        outcome: {
          code: 1,
          stderr: tailed.reason,
          timedOut: false,
          notFound: false,
          sessionId: store.getRun(runId)?.sessionId ?? null,
          finalMessage: null,
          structuredOutput: null,
          ending: null,
          usage: { tokensIn: null, tokensOut: null, costUsd: null },
          initFailed: false,
        },
      };
    }
    await waitForHostCustody(store, runId, adoptRecord.hostDir, clock, {
      ...(options.shouldHandoff === undefined ? {} : { shouldHandoff: options.shouldHandoff }),
      ...(options.shouldStop === undefined ? {} : { shouldStop: options.shouldStop }),
      stopGraceMs: HOST_EXIT_GRACE_MS,
    });
    // Behind an update's activation gate the record stays until the update commits: if it rolls back, the restored
    // database still has this run open and the old worker closes it out from the same exit record.
    const adoptExit = tailed.exit;
    const answer = answerOf(store, runId, clock);
    if (invocation.phase !== "review" && adoptInv?.networkMode !== null && adoptInv?.networkMode !== undefined) {
      const mode = adoptInv.networkMode === "open" ? "open" : "allowlist";
      answer.add(() => store.recordRunNetwork(runId, {
        mode,
        phase: "agent",
        ...(adoptInv.networkVia ? { via: true } : {
          ...(adoptInv.networkHostsCount === null ? {} : { hosts: adoptInv.networkHostsCount }),
          ...(adoptInv.networkLoopback === null ? {} : { loopback: adoptInv.networkLoopback as LoopbackMode }),
        }),
        ...(adoptExit.egressCounts === null ? {} : { counts: adoptExit.egressCounts }),
      }, clock()));
    }
    const adoptResult = hostExitToExecResult(adoptExit);
    const adoptEvidence = spec.provider === "claude" ? claudeBillingFrom(adoptBillingSeen)
      : adoptCodexLogin === "subscription" ? seenBilling(store.handle, "codex") ?? "subscription" : adoptCodexLogin;
    if (spec.provider === "claude" && !adoptManagedKeyPresent && adoptAuthMode === "subscription" && adoptBillingSeen.answered && adoptEvidence !== null) {
      answer.add(() => store.recordProviderBilling("claude", adoptEvidence, new Date()));
    }
    const adoptAcpBilling = isAcpProvider(spec.provider)
      ? (store.acpBillingOfRun(runId)?.kind === "plan" ? "subscription" as const : "api-key" as const)
      : adoptPiBilling;
    answer.add(() => store.fixRunBilling(runId, adoptAcpBilling ?? (adoptAuthMode === "api-key" ? "api-key" : adoptEvidence ?? billingOf(spec.provider, store.handle)), new Date()));
    answer.add(() => recordRunBillingBasis(store, runId, adoptAcpBilling !== null || adoptAuthMode === "api-key" || adoptEvidence !== null ? "evidence" : "default"));
    const adoptEnvelope = adapter.parse(adoptResult.stdout);
    answer.report(adoptEnvelope);
    const { sessionId: adoptSessionId } = adoptEnvelope;
    if (!adoptFreshReviewPart && adoptSessionId !== null) answer.add(() => store.stampRun(runId, { sessionId: adoptSessionId }));
    const adoptDurableSession = store.getRun(runId)?.sessionId ?? (adoptFreshReviewPart ? null : adoptSessionId);
    const adoptStartId = adoptInv?.startSessionId ?? startSessionId;
    const adoptSessionProblem = adoptTransportConflict
      ? "the provider transport announced conflicting session ids"
      : adoptTransportSessionId !== null && adoptTransportSessionId !== adoptEnvelope.sessionId
        ? "the retained provider envelope did not match the session identity announced through the transport callback"
        : !adoptFreshReviewPart && adoptDurableSession !== adoptEnvelope.sessionId
          ? adoptEnvelope.sessionId === null
            ? "the retained provider envelope did not confirm the durably recorded session id"
            : adoptResumeId !== null
              ? "the provider returned a session id different from the exact identity recorded for resume"
              : "the provider session id was different from the identity durably recorded when the stream initialized"
          : null;
    const adoptUnknownCost = adoptEnvelope.costUnknown === true;
    const adoptCap = adoptedWorkflowCap(store, run.taskRef, runId) ?? (typeof invocation.maxBudgetUsd === "number" && Number.isFinite(invocation.maxBudgetUsd) && invocation.maxBudgetUsd > 0 ? invocation.maxBudgetUsd : null);
    const adoptCostUsd = adoptUnknownCost ? adoptCap : adoptEnvelope.costUsd;
    const adoptUsageJson = adoptUnknownCost
      ? JSON.stringify({ cost_note: adoptCap === null ? "cost unknown, no dollar cap applied: unmeasured" : "cost unknown, charged at the cap", ...usageOf(adoptEnvelope.usageRaw) })
      : adoptEnvelope.usageRaw;
    answer.add(() => store.recordUsage(runId, {
      ...(adoptEnvelope.tokensIn === null ? {} : { tokensIn: adoptEnvelope.tokensIn + (options.accumulateUsage ? run.tokensIn ?? 0 : 0) }),
      ...(adoptEnvelope.tokensOut === null ? {} : { tokensOut: adoptEnvelope.tokensOut + (options.accumulateUsage ? run.tokensOut ?? 0 : 0) }),
      ...(adoptCostUsd === null ? {} : { costUsd: adoptCostUsd + (options.accumulateUsage ? run.costUsd ?? 0 : 0) }),
      ...(adoptUsageJson === null ? {} : { usageJson: adoptUsageJson }),
      ...(adoptEnvelope.ending?.turns == null ? {} : { agentTurns: adoptEnvelope.ending.turns + (options.accumulateUsage ? run.agentTurns ?? 0 : 0) }),
    }));
    answer.add(() => recordRunCostUnknown(store, runId, adoptEnvelope.costUnknown === true));
    answer.add(() => recordRunModelReported(store, runId, adoptEnvelope.modelReported ?? null, options.accumulateUsage === true));
    const adoptSpawnedAt = adoptInv?.spawnedAt ?? Date.parse(run.providerStartedAt ?? run.startedAt);
    const adoptQuietEarly = adoptResult.code !== 0 && !adoptResult.timedOut && !adoptResult.notFound
      && clock().getTime() - adoptSpawnedAt <= AUTH_EARLY_EXIT_MS && adoptEnvelope.promptConsumed !== true && (adoptEnvelope.tokensOut ?? 0) === 0;
    const adoptLimitVersion = !terminalMatchesLimit(spec.provider, adoptAuthMode, adoptEnvelope.structuralTerminal) ? null
      : adoptInv?.providerVersion ?? await reportedVersion(adapter.binary, options.versionProbe);
    const adoptTerminalClass = classifyTerminal({
      terminal: adoptEnvelope.structuralTerminal, exit: adoptResult,
      run: { provider: spec.provider, authMode: adoptAuthMode, version: adoptLimitVersion },
      earlyExit: adoptQuietEarly ? `${adoptResult.stderr.slice(-4096)}\n${plainLines(adoptResult.stdout).slice(-4096)}` : null,
    });
    const adoptProtocolClean = adoptEnvelope.protocolError === null
      && !(adoptStartId != null && adoptEnvelope.initObserved === true && adoptEnvelope.sessionId !== adoptStartId)
      && adoptSessionProblem === null
      && !(adoptResult.code === 0 && adoptEnvelope.structuralTerminal?.failed === true);
    answer.add(() => store.stampTerminalClass(runId, adoptAuthMode, adoptTerminalClass === "usage-exhausted" && !adoptProtocolClean ? "not-exhausted" : adoptTerminalClass));
    await answer.save();
    if (adoptTerminalClass === "transient-throttle" && adoptAuthMode === "subscription") await askLimits(spec.provider, runId);
    // A stop may have taken effect after the previous worker gave up waiting for exit proof.
    if (adoptExit.stopped) return { kind: "refused", reason: "stopped", diagnostic: stopWords(store, runId, run.worktree, "Toolroll stopped the agent."), providerVersion: adoptInv?.providerVersion ?? null };
    if (adoptEnvelope.protocolError !== null) {
      return { kind: "refused", reason: "provider-protocol", providerVersion: adoptInv?.providerVersion ?? null, diagnostic: adoptEnvelope.protocolError, finalMessage: adoptEnvelope.finalMessage };
    }
    if (adoptStartId != null && adoptEnvelope.initObserved === true && adoptEnvelope.sessionId !== adoptStartId) {
      return { kind: "refused", reason: "provider-protocol", providerVersion: adoptInv?.providerVersion ?? null, diagnostic: adoptEnvelope.sessionId === null ? "the harness initialized without announcing its session id" : "the harness announced a session id different from the one it was started under", finalMessage: adoptEnvelope.finalMessage };
    }
    if (adoptSessionProblem !== null) {
      return { kind: "refused", reason: "provider-protocol", providerVersion: adoptInv?.providerVersion ?? null, diagnostic: adoptSessionProblem, finalMessage: adoptEnvelope.finalMessage };
    }
    // On any exit: a blocked tool is what ended it, whatever code the harness chose to exit with.
    const adoptDenied = softDenial(spec.provider, adoptEnvelope, adoptResult.stderr);
    if (adoptDenied !== null) {
      return { kind: "refused", reason: "tool-denied", providerVersion: adoptInv?.providerVersion ?? null, diagnostic: adoptDenied, finalMessage: adoptEnvelope.finalMessage };
    }
    if (spec.provider === "gemini" && adoptResult.code !== 0 && adoptEnvelope.structuralTerminal?.code === STREAM_OVERFLOW_CODE) {
      return { kind: "refused", reason: "provider-protocol", providerVersion: adoptInv?.providerVersion ?? null, diagnostic: "the provider wrote an event too large to read", finalMessage: adoptEnvelope.finalMessage };
    }
    if (adoptResult.code === 0 && adoptEnvelope.structuralTerminal?.failed === true) {
      return { kind: "refused", reason: "provider-protocol", providerVersion: adoptInv?.providerVersion ?? null, diagnostic: "the provider reported a failed terminal despite exiting with code 0", finalMessage: adoptEnvelope.finalMessage };
    }
    if (auditOf(spec.provider).terminalContract === "required" && adoptResult.code === 0 && !(adoptEnvelope.initObserved === true && adoptEnvelope.promptConsumed === true)) {
      return { kind: "refused", reason: "provider-protocol", providerVersion: adoptInv?.providerVersion ?? null, diagnostic: adoptEnvelope.diagnostic ?? (adoptEnvelope.initObserved === true ? "the harness exited 0 without its success terminal — the stream ended mid-protocol" : "the harness exited 0 without ever initializing"), finalMessage: adoptEnvelope.finalMessage };
    }
    if (adoptResult.code === 0 && adoptEnvelope.structuralTerminal === null && adoptEnvelope.promptConsumed !== false) {
      try { providerAnswered(store, run, adoptAuthMode, new Date(adoptSpawnedAt), clock()); } catch { /* ignore */ }
    }
    return {
      kind: "ran",
      outcome: {
        code: adoptResult.code,
        stderr: adoptResult.stderr,
        timedOut: adoptResult.timedOut,
        notFound: adoptResult.notFound,
        sessionId: adoptEnvelope.sessionId,
        finalMessage: adoptEnvelope.finalMessage,
        structuredOutput: adoptEnvelope.structuredOutput ?? null,
        ending: adoptEnvelope.ending ?? null,
        usage: { tokensIn: adoptEnvelope.tokensIn, tokensOut: adoptEnvelope.tokensOut, costUsd: adoptCostUsd },
        initFailed: adoptEnvelope.initObserved === false && (adoptEnvelope.promptConsumed === null ? adoptEnvelope.finalMessage === null : adoptEnvelope.promptConsumed === false) && !adoptResult.timedOut && !adoptResult.notFound,
      },
    };
  }
  // Live input (live-input.ts): only Claude's builds, only through a transport that keeps stdin open. The brief is
  // the session's first stdin message and never rides the argv; every other road keeps its prompt where it was.
  const liveInput = spec.provider === "claude" && invocation.phase === "build" && options.liveInput !== undefined && streamsInput(options.runner ?? adapter.defaultRunner)
    ? options.liveInput
    : null;
  const resolvedInvocation = {
    ...invocationWithoutStart,
    ...(liveInput === null ? {} : { streamInput: true }),
    model: spec.model,
    resumeSession: requestedResumeSessionId,
    ...(startSessionId === undefined ? {} : { startSessionId }),
  };
  let appliedCap = invocation.maxBudgetUsd;
  const stdin = adapter.stdin?.(resolvedInvocation);
  // Long-running phases pass idleTimeoutMs: the process has no absolute
  // deadline and is stopped only after a full no-output interval. Bounded
  // callers (notably repair) keep timeoutMs and its hard wall clock. A
  // legacy caller that names neither retains the historic bounded default.
  const hardTimeoutMs =
    options.timeoutMs === undefined ? undefined : adapter.clampTimeout(invocation.phase, options.timeoutMs);
  const idleTimeoutMs =
    options.idleTimeoutMs === undefined ? undefined : adapter.clampTimeout(invocation.phase, options.idleTimeoutMs);
  const defaultTimeoutMs =
    hardTimeoutMs === undefined && idleTimeoutMs === undefined
      ? adapter.clampTimeout(invocation.phase, 30 * 60_000)
      : undefined;

  // Tier-2 attestation (A2/B3): the authoritative check, immediately
  // before the spawn it authorizes. Tier-1 providers return null here and
  // keep their road byte-identical.
  // An ACP agent is admitted by its own record (acp-attest.ts), read below; the version ranges are for the others.
  const attested = isAcpProvider(spec.provider) ? null : await attestProvider(spec.provider, adapter.binary, options.versionProbe);
  if (attested !== null && !attested.ok) {
    if (attested.version !== null) store.stampProviderVersion(runId, attested.version);
    return {
      kind: "refused",
      reason: "provider-unattested",
      providerVersion: attested.version,
      // Only the exact missing-command refusal (attest.ts) gets the install step, never an installed CLI's other problem.
      diagnostic: attested.problem.endsWith(" is not installed on this runner's PATH") ? withFixes(attested.problem, refusalFixes(spec.provider, "install")) : attested.problem,
    };
  }

  // AN ACP AGENT'S ADMISSION (docs/plans/acp-adapter.md § Admission): a passed conformance check of the exact binary
  // on this runner, or nothing runs — absence is denial. It builds and repairs only, on a model it offered when it was
  // checked, and no dollar cap rides it (it can't hold one; the scheduler refuses capped work first, this is the belt).
  // An ACP spawn is admitted by its agent's attestation on this runner — or, for the conformance check alone, by the
  // check request that will create it (acpCheck: set only by the check job). The two never stand in for each other.
  const acpCheckAsk = options.acpCheck ?? null;
  const acpAttestation = isAcpProvider(spec.provider) && acpCheckAsk === null ? store.acpAttestationFor(spec.provider, run.runner) : null;
  const acpCheckRequest = isAcpProvider(spec.provider) && acpCheckAsk !== null ? store.acpCheckAdmitting(acpCheckAsk.requestId, acpCheckAsk.step, runId, clock()) : null;
  const acpCheckLaunch = acpCheckRequest?.launchJson == null ? null : launchFromJson(acpCheckRequest.launchJson);
  /** The plane's own isolation reading for a check's first step (below, before spawn); null when none was asked. */
  let acpIsolation: NonNullable<NonNullable<import("./provider.js").ParsedEnvelope["acp"]>["isolation"]> | null = null;
  /** What starts the agent, and who the handshake must say it is (unknown, for a check: the check learns it). */
  const acpLaunch = acpAttestation !== null ? acpAttestation.launch : acpCheckLaunch;
  if (!isAcpProvider(spec.provider) && acpCheckAsk !== null) throw new Error("only an ACP agent is checked");
  if (isAcpProvider(spec.provider)) {
    const name = ACP_AGENTS[spec.provider].name;
    const refuse = (diagnostic: string): InvokeResult => ({ kind: "refused", reason: "provider-unattested", providerVersion: acpAttestation?.agent.version ?? null, diagnostic });
    if (acpCheckAsk !== null) {
      if (acpCheckRequest === null || acpCheckLaunch === null) return refuse(`this check isn't running, has expired, lost its watch, or isn't this step's run`);
      if (acpCheckRequest.provider !== spec.provider || acpCheckRequest.runner !== run.runner || acpCheckRequest.model !== spec.model || acpCheckRequest.taskRef !== run.taskRef) {
        return refuse("this run isn't the check's: another agent, runner, model or task");
      }
      if (invocation.phase !== "build") return refuse(`${name}'s check runs as a build`);
    } else {
      if (acpAttestation === null) return refuse(`${name} isn't checked on ${run.runner} — run \`toolroll agents check ${spec.provider}\` there`);
      if (invocation.phase !== "build" && invocation.phase !== "repair") return refuse(`${name} builds and repairs only`);
      if (spec.model === null || !acpModelMatches(spec.model, acpAttestation.models)) return refuse(`${name} didn't offer ${spec.model ?? "a model"} when it was checked — check it again, or choose one it offered`);
    }
    if (invocation.maxBudgetUsd !== undefined) return refuse(`${name} can't hold a dollar cap, so it doesn't run capped work (budget-unenforceable)`);
    // The billing the run was admitted under must be for the model about to be chosen.
    const stamp = store.acpBillingOfRun(runId);
    if (stamp !== null && stamp.model !== spec.model) return refuse(`this run was admitted to bill ${stamp.model}, not ${spec.model}`);
    // And the money moment holds it to the hard monthly budgets as stamped — immutable since admission, so a
    // declaration changed between a gate and this spawn changes nothing: metered work a budget holds never starts.
    const billed = stamp?.kind === "plan" ? "subscription" as const : "api-key" as const;
    const held = store.budgetGate(clock())({ ...store.budgetSubject(run.taskRef), agents: [{ provider: spec.provider, billing: billed }] });
    if (held.over !== null) return refuse(`a monthly budget holds metered work, and ${name} on ${spec.model ?? "this model"} is metered here (budget)`);
    const earlyPolicy = agentRefusal(store.orgPolicy(), spec.provider, spec.model);
    if (earlyPolicy !== null) return { kind: "refused", reason: "route-authority", providerVersion: acpAttestation?.agent.version ?? null, diagnostic: earlyPolicy };
  }

  // PI'S ADMISSION (docs/every-agent-plan.md step 6, pi-build.ts): it builds and repairs only, on an exact
  // provider/model, signed in for that provider in its own folder. Its usage is never priced, so as an ACP agent it
  // can't hold a dollar cap, and metered work under a hard budget never starts. How it bills is read here, once, from
  // the sign-in it is about to use, and the run is fixed to exactly that below.
  // One read of its sign-in (pi-build.ts piCredentialSnapshot): the same snapshot is billed here and written into its
  // own folder below, after the awaited tool preparation, so a sign-in changed meanwhile never stands in for this one.
  const piSnapshot = spec.provider === "pi" ? piCredentialSnapshot(spec.model, options.keyHome ?? homedir()) : null;
  const piBilling = piSnapshot === null ? null : piSnapshotBilling(piSnapshot);
  if (spec.provider === "pi") {
    const refuse = (diagnostic: string, reason: "provider-unattested" | "auth-mode" = "provider-unattested"): InvokeResult => ({ kind: "refused", reason, providerVersion: null, diagnostic });
    if (invocation.phase !== "build" && invocation.phase !== "repair") return refuse("Pi builds and repairs only");
    const modelProblem = piModelProblem(spec.model);
    if (modelProblem !== null) return refuse(modelProblem);
    const login = piSnapshot!.login;
    if (login.kind === "none") return refuse(`Pi isn't signed in to ${login.provider ?? "this model's provider"} here — run \`pi\`, then /login`, "auth-mode");
    if (login.kind === "unreadable") return refuse("Pi's sign-in settings (~/.pi/agent) couldn't be read, so Toolroll can't tell how this build would be paid for", "auth-mode");
    if (invocation.maxBudgetUsd !== undefined) return refuse("Pi can't hold a dollar cap, so it doesn't run capped work (budget-unenforceable)");
    const held = store.budgetGate(clock())({ ...store.budgetSubject(run.taskRef), agents: [{ provider: "pi", billing: piBilling! }] });
    if (held.over !== null) return refuse(`a monthly budget holds metered work, and Pi on ${spec.model} is metered here (budget)`);
  }

  // Auth mode decides how the credential reaches the process (the operator
  // keeps BOTH and prefers the subscription): in "api-key" mode the
  // managed file wins, the ambient env is a real fallback (explicit
  // re-supply survives resolveChildEnv's chat-key strip); in
  // "subscription" mode the key is STRIPPED from the child so the CLI's
  // own login is used — its key is retained, just not handed over.
  const {
    runner,
    claudeSignIn,
    clock: _clock,
    versionProbe: _probe,
    keyHome,
    timeoutMs: _hardTimeout,
    idleTimeoutMs: _idleTimeout,
    stdin: _callerStdin,
    accumulateUsage: _accumulateUsage,
    liveInput: _liveInput,
    acpCheck: _acpCheck,
    network: launchNetwork,
    writes: launchWrites,
    sandbox: launchSandbox,
    reviewLaunch: launchReview,
    readOnlyWorkspace: launchReadOnlyWorkspace,
    extraWritable: launchExtraWritable,
    shouldHandoff: launchShouldHandoff,
    shouldStop: launchShouldStop,
    hostProbe: launchHostProbe,
    adoptionContext: launchAdoptionContext,
    adoptHost: _adoptHost,
    useRunHost: launchUseRunHost,
    ...runOptions
  } = options;
  // The live setting is read STRICTLY (atomic authority closure): a
  // present mode file that says neither word is a value-shaped refusal
  // before any stamp or process — never the subscription default a
  // lenient read would coerce it to, which would spend on a credential
  // the seal never proved. The same reader gates filing and the seal.
  const strict = readAuthModeStrict(spec.provider, keyHome);
  if (!strict.ok) {
    return {
      kind: "refused",
      reason: "auth-mode",
      providerVersion: attested === null ? null : attested.version,
      diagnostic: strict.problem,
    };
  }
  // A run on an approved chain spends under the auth mode that entry was pinned to, never the provider's current setting.
  const pinned = invocation.phase === "review" ? null : pinnedEntryOf(store, runId);
  if (pinned !== null && "problem" in pinned) {
    return { kind: "refused", reason: "route-authority", providerVersion: attested === null ? null : attested.version, diagnostic: `the fallback agent's authority lapsed before spawn — ${pinned.problem}` };
  }
  const authMode: AuthMode = pinned === null ? strict.mode : pinned.entry.authMode;
  if (spec.provider === "claude" && invocation.phase !== "review") {
    const problem = claudeSettingsAuthProblem(options.env?.["CLAUDE_CONFIG_DIR"] ?? process.env["CLAUDE_CONFIG_DIR"] ?? join(keyHome ?? homedir(), ".claude"));
    if (problem !== null) return { kind: "refused", reason: "auth-mode", providerVersion: attested?.version ?? null, diagnostic: problem };
  }
  // An ACP agent has no key Toolroll holds or injects: its own and everyone else's are shed (adapter.extraOmitEnv).
  const keyed = isKeyedProvider(spec.provider) ? spec.provider : null;
  const ownKeyEnv = keyed === null ? [] : OWN_KEY_ENV[keyed];
  const keyEnvName = keyed === null ? null : PROVIDER_KEY_ENV[keyed];
  const managedKey =
    authMode === "api-key" && keyed !== null && keyEnvName !== null
      ? readProviderKey(keyed, keyHome) ?? (process.env[keyEnvName] || null)
      : null;
  // A pinned API key that isn't there never falls through to some other credential.
  if (pinned !== null && authMode === "api-key" && managedKey === null) {
    return { kind: "refused", reason: "auth-mode", providerVersion: attested === null ? null : attested.version, diagnostic: `this fallback agent is approved on an API key, and ${spec.provider} has none here` };
  }
  // What decides the child's credential, computed once: the environment it starts from and every variable it sheds. The
  // live plan proof below reads with exactly these, and the child launches with exactly these (childOmitEnv).
  const childAuth = childAuthEnv({ provider: spec.provider, phase: invocation.phase, authMode, keyEnvName, ownKeyEnv,
    extraOmitEnv: adapter.extraOmitEnv, runEnv: runOptions.env, runOmitEnv: runOptions.omitEnv });
  // A fallback agent approved on its plan runs only on a login its CLI proves, live, is that plan: read with the run's
  // own environment, before anything is started for it (no proxy, tools or homes to leave behind). A provider with no
  // live proof never gets here (filing refuses it); if one does, it's refused too. A key is never read as paid.
  if (pinned !== null && pinned.index > 0 && authMode === "subscription") {
    const live = PLAN_LOGIN_PROVABLE.has(spec.provider)
      ? await livePlanLogin(spec.provider, attested !== null ? attested.executable : adapter.binary, childAuth.omitEnv, childAuth.env)
      : null;
    if (live !== "subscription") {
      closeWalkSignedOut(store, runId, clock());
      return { kind: "refused", reason: "auth-mode", providerVersion: attested === null ? null : attested.version,
        diagnostic: withFixes(`this fallback agent is approved on its plan, and ${spec.provider} isn't signed in to one here${live === "api-key" ? " (it's signed in another way)" : ""}`, live === null && attested !== null ? refusalFixes(spec.provider, "sign-in") : []) };
    }
  }
  // Resume XOR mint, enforced at the GATEWAY (Codex gemini verify round 2,
  // finding 3): a resume and a minted start id are mutually exclusive —
  // geminiArgv silently prefers --resume, so a minted id that rides
  // alongside a resume would be stamped and later enforced against an
  // envelope that never carried it, a paid protocol refusal. When resuming,
  // the minted id is dropped here, before it is ever stamped.
  // The minted session identity (A5): stamped durably BEFORE the start
  // stamp — intent precedes the process, and the envelope must later
  // MATCH this id or the run fails typed.
  if (startSessionId !== undefined) {
    store.stampRun(runId, { sessionId: startSessionId });
  }

  const spawn = witnessedRunner(store, runId, clock, runner ?? adapter.defaultRunner);
  let transportAnnouncedSessionId: string | null = null;
  let transportSessionConflict = false;
  // B3: the attested executable IS the spawned executable — one resolution.
  // A MANAGED key reaches exactly its own provider's child environment
  // (keys.ts): the foreign-credential strip already shed everybody
  // else's, and the plane's own env never needed to carry it. A key
  // already ambient in the environment keeps working; the managed file,
  // being deliberate, wins.
  const isolatedDb = isolatedAgentDatabase(runId);
  // Where the build or dedicated read-only review runs.
  const workspace = invocation.phase === "review" ? (launchReview?.checkout ?? null) : runOptions.cwd ?? run.worktree ?? null;
  // How a tool server the broker starts is fenced: as its agent is, once that fence is fixed below.
  let serverFence: ((file: string, args: readonly string[], cwd?: string) => { file: string; args: string[]; env: Record<string, string> }) | null = null;
  // The run's containment, fixed before any tool is prepared: this platform and the OS fence its run gets (a build
  // has one wherever the plane has a database to fence). It decides which tools may hold secrets in a process the
  // build could otherwise read; nothing the launch or the checkout writes feeds it.
  const isDedicatedReview = invocation.phase === "review" && launchReview !== undefined;
  const containment: ToolContainment = {
    platform: process.platform,
    fence: invocation.phase === "review" && launchReview === undefined
      ? "none"
      : fenceMethod(store.databaseFile() !== null || launchReview !== undefined, isDedicatedReview ? undefined : spec.provider),
  };
  // The project's tools (v80): exactly its MCP servers, and none of the
  // operator's global or a repository's own, served by this launch's broker
  // (tool-broker.ts), which alone holds their secrets. A review receives ONLY
  // its dedicated read-only review broker (never project tools).
  // What the build writes (its checkout, its project's caches): a tool server never runs from there, nor reads it at all.
  const windowsUnconfined = process.platform === "win32" && store.unfencedAgentsAllowed();
  let serverMustBeFenced = false;
  const serverUntrusted = workspace === null ? [] : toolUntrusted(store, workspace, keyHome);
  const launchTools = invocation.phase === "review"
    ? (launchReview?.brokerTools ?? null)
    : await runTools(store, runId, spec, invocation.phase, options.keyHome, clock, invocation.readOnlyTools, invocation.researchWithheld, containment, {
    env: { ...process.env, ...runOptions.env },
    omitEnv: [...(runOptions.omitEnv ?? []), ...ALL_CREDENTIAL_ENV, ...leadTokenEnvNames(process.env)],
    pass: childDatabaseEnv(isolatedDb.file),
    // A tool server starts in a folder the build can't write, and never runs the build's own bytes (arc 2).
    cwd: keyHome ?? homedir(),
    untrusted: serverUntrusted,
    wrap: () => serverFence,
    unwrapped: () => process.platform === "win32" && (!serverMustBeFenced || windowsUnconfined) ? null : GUARD_REFUSAL,
  });
  if (launchTools !== null && "refused" in launchTools) {
    removeAgentDatabase(isolatedDb.dir);
    return { kind: "refused", reason: "containment", providerVersion: attested?.version ?? null, diagnostic: launchTools.refused };
  }
  let tools = launchTools;
  if (spec.provider === "gemini" && tools !== null) {
    try { tools = geminiLaunch(tools); }
    catch {
      tools.cleanup();
      removeAgentDatabase(isolatedDb.dir);
      return { kind: "refused", reason: "containment", providerVersion: attested?.version ?? null, diagnostic: "Gemini couldn't create a private folder for this run." };
    }
  }
  const codexHarness = spec.provider === "codex" || spec.provider === "openrouter";
  const codexProfile = containment.fence === "codex-profile";
  // A Codex build's own CODEX_HOME (provider-home.ts): a copy of the operator's sign-in and this task's own sessions,
  // nothing that leads back to the operator's Codex folder or another task's sessions.
  // Reviews ALWAYS use an empty isolated Codex home (`sessions: null`, zero carry-back; never `keptCodexSessions`).
  let codexHome: CodexHome | null = null;
  // Where this task keeps its Codex and Pi sessions: a detached run host copies them back itself (run-host.ts).
  let codexKeptSessions: string | null = null;
  let piKeptSessions: string | null = null;
  if (codexHarness && invocation.phase === "review") {
    try {
      codexHome = reviewProviderHome(spec.provider === "openrouter" ? "openrouter" : "codex", { ...process.env, ...runOptions.env }, keyHome ?? homedir());
    } catch {
      tools?.cleanup();
      removeAgentDatabase(isolatedDb.dir);
      return { kind: "refused", reason: "containment", providerVersion: attested?.version ?? null, diagnostic: "The review's private Codex home could not be created; check access to its sign-in folder, then retry." };
    }
  } else if (codexHarness && invocation.phase !== "review") {
    try {
      // Kept sessions of tasks that closed (or of an earlier database or generation here) go first, and this task's are
      // copied in, under the kept folder's one lock (a concurrent launch's prune never takes a folder being filled).
      const source = codexHomeDir({ ...process.env, ...runOptions.env }, keyHome ?? homedir());
      const sessions = tools?.computerUse ? null : keptCodexSessions(store, run.taskRef);
      codexKeptSessions = sessions;
      codexHome = sessions === null ? isolatedCodexHome(source, undefined, { signIn: spec.provider === "codex", sessions: null })
        : withCodexSessionsLock(dirname(sessions), () => isolatedCodexHome(source, undefined, { signIn: spec.provider === "codex", sessions }));
    }
    catch {
      tools?.cleanup();
      removeAgentDatabase(isolatedDb.dir);
      return { kind: "refused", reason: "containment", providerVersion: attested?.version ?? null, diagnostic: "The build's private Codex home could not be created; check access to its sign-in and sessions folders, then retry." };
    }
  }
  // A Pi build's own agent folder (pi-build.ts isolatedPiHome): a copy of the one sign-in its model uses and this task's
  // own sessions (never a sibling task's; cross-task resumes copy one authorized file after transactional proof).
  let piHome: PiHome | null = null;
  if (spec.provider === "pi" && invocation.phase !== "review") {
    try {
      const piSessions = keptPiSessions(store, run.taskRef);
      piKeptSessions = piSessions;
      piHome = piSessions === null
        ? isolatedPiHome(piSnapshot!, keyHome ?? homedir(), undefined, { sessions: null, seed: false })
        : withCodexSessionsLock(dirname(piSessions), () => isolatedPiHome(piSnapshot!, keyHome ?? homedir(), undefined, { sessions: piSessions, seed: requestedResumeSessionId !== null }));
    }
    catch {
      tools?.cleanup();
      codexHome?.cleanup();
      removeAgentDatabase(isolatedDb.dir);
      return { kind: "refused", reason: "containment", providerVersion: null, diagnostic: "The build's private Pi folder could not be made; check that Pi is signed in (run `pi`, then /login), then retry." };
    }
  }
  // The agent fence: Toolroll's own secrets, database and other runs'
  // evidence stay out of reach, whatever the permission mode. A review is
  // already confined to its sealed files.
  // A build's fence also holds its task boundary: home configuration and
  // the repositories beside its own, fresh and resumed alike. Codex starts
  // tool servers outside its command sandbox, so its own launch folder is
  // fenced too; Claude reads its config from there, inside the sandbox.
  const ownTools = tools?.privateDir === undefined ? null : realpathSync(tools.privateDir);
  const readOnlyWorkspace = (process.platform !== "win32" && (invocation.phase === "plan" || run.role === "planner")) || launchReadOnlyWorkspace === true || invocation.readOnly === true;
  const checkoutResources = workspace === null || invocation.phase === "review" ? null : readVerifiedCheckoutResources(workspace);
  const checkoutDbDir = readOnlyWorkspace || checkoutResources === null ? null : trustedCheckoutDbDir(checkoutResources);
  const extraWritable = [...new Set([...(launchExtraWritable ?? []).map(p => realpathSync(p)), ...(checkoutDbDir === null ? [] : [checkoutDbDir])])];
  const fenceOf: Awaited<ReturnType<typeof runFence>> = invocation.phase === "review"
    ? (launchReview === undefined
      ? { fence: [], fileTools: [], grants: NO_GRANTS, gitPaths: [] }
      : await reviewFence(store, spec.provider, options.keyHome, ownTools, launchReview, options.evidenceRoot ?? null))
    : await runFence(store, runId, spec.provider, options.keyHome, codexProfile ? null : ownTools, launchWrites ?? WRITES_DEFAULT, launchSandbox ?? LEGACY_SANDBOX, options.skills ?? null, options.evidenceRoot ?? null, readOnlyWorkspace, extraWritable, !!tools?.computerUse);
  // A skill file that changed since Toolroll wrote it is not granted; the run says so, and the agent works without it.
  if ("skillsProblem" in fenceOf && fenceOf.skillsProblem !== undefined) {
    try { store.addRunNote(runId, "Toolroll", `Project skills weren't shared with the agent: ${fenceOf.skillsProblem}.`, clock()); } catch { /* the launch goes on without them either way */ }
  }
  if (fenceOf.problem !== undefined) {
    tools?.cleanup();
    codexHome?.cleanup();
    piHome?.cleanup();
    removeAgentDatabase(isolatedDb.dir);
    return { kind: "refused", reason: "storageRefused" in fenceOf && fenceOf.storageRefused === true ? "protected-storage" : "containment", providerVersion: attested?.version ?? null, diagnostic: fenceOf.problem };
  }
  const fence = [...fenceOf.fence, ...(fenceOf.fence.length > 0 && codexProfile ? [ownTools, codexHome === null ? null : realpathSync(codexHome.dir)].filter((path): path is string => path !== null) : [])];
  const grants: FenceGrants = { ...fenceOf.grants };
  if (grants.guard && readOnlyWorkspace) grants.guard = { ...grants.guard, readOnly: grants.guard.checkout ?? workspace, session: extraWritable };
  if (grants.guard) grants.guard = { ...grants.guard, session: [...(grants.guard.session ?? []), ...childDatabaseFolder(childDatabaseEnv(isolatedDb.file))] };

  const network: LaunchNetwork = process.platform === "win32"
    ? (invocation.phase === "review" ? { policy: providerOnlyNetwork(spec.provider, spec.model) } : launchNetwork ?? { policy: providerOnlyNetwork(spec.provider, spec.model) })
    : { policy: { version: 1, mode: "open", hosts: [], loopback: "any" } };
  if (fence.length > 0 && codexProfile) {
    grants.network = "policy" in network && network.policy.mode === "open" ? { mode: "open" }
      : { mode: "allowlist", proxyPort: 0, brokerPorts: [], loopback: "proxy-only", socketRoots: [] };
  }
  // Codex inside the OS fence: its own run home (its sign-in copy and sessions) read and written as this launch's, and
  // nothing of the operator's Codex folder; trustd, which its TLS verification needs (measured, as signInGrants).
  if (fence.length > 0 && codexHarness && !codexProfile && codexHome !== null) {
    grants.runFolders = { ...(grants.runFolders ?? runFolders(ownTools)), alsoOwn: [realpathSync(codexHome.dir)] };
  }
  // Pi inside the OS fence: its own agent folder read and written as this launch's.
  if (fence.length > 0 && piHome !== null) {
    grants.runFolders = { ...(grants.runFolders ?? runFolders(ownTools)), alsoOwn: [...(grants.runFolders?.alsoOwn ?? []), realpathSync(piHome.dir)] };
  }
  // Extra run-private writable folders (e.g. investigate mode's handoff folder outside the read-only checkout).
  if (fence.length > 0 && extraWritable.length > 0) {
    grants.runFolders = { ...(grants.runFolders ?? runFolders(ownTools)), alsoOwn: [...new Set([...(grants.runFolders?.alsoOwn ?? []), ...extraWritable])] };
  }
  const fastMode = !tools?.computerUse && ownerMode(store) === "fast";
  // By the run's recorded role: a planner fixing its own plan's format also launches in the repair phase.
  if (fence.length > 0 && fastMode && !readOnlyWorkspace && (run.role === "builder" || run.role === "repair")) Object.assign(grants, ownToolsInFastMode(grants));
  // Operator home defaults on non-review phases: model applies only when spec.model is null, while effort and
  // alwaysThinking apply even on sealed models whenever not already sealed on the invocation.
  const inherited = invocation.phase !== "review" ? inheritedDefaults(spec.provider, { ...process.env, ...runOptions.env }, keyHome ?? homedir()) : undefined;
  const helpers = spec.provider === "claude" && invocation.phase !== "review" && workspace !== null ? projectHelpers(workspace, [...fence, ...fenceOf.fileTools]) : {};
  const buildInvocation = {
    ...resolvedInvocation,
    ...(tools === null ? {} : { toolArgv: tools.argv }),
    ...(tools === null && fence.length === 0 ? {} : { fence, fenceGrants: grants, fileToolFence: fenceOf.fileTools, fileToolReadFiles: (options.skills?.attachments?.files ?? []).map(one => one.path) }),
    ...(workspace === null ? {} : { workspace }),
    ...(inherited === undefined ? {} : { inherited }),
    ...(Object.keys(helpers).length === 0 ? {} : { projectHelpers: helpers }),
  };
  const acpEffort = isAcpProvider(spec.provider) ? resolvedEffort(buildInvocation, spec.provider) : null;
  const fenced = fenceLaunch(fence, isDedicatedReview ? undefined : spec.provider);
  // A Claude fence too long for the command line (spawn E2BIG) rides a launch-private settings file holding the same
  // JSON, write-denied to the agent (launch-settings.ts). Removed with the launch folder, and by name after the run.
  let settingsFile: string | null = null;
  if (tools !== null && spec.provider === "claude" && ownTools !== null && (invocation.phase !== "review" || launchReview !== undefined)) {
    const settingsJson = claudeSettingsJson(buildInvocation);
    // Only inside the OS fence: its write deny is what keeps the agent from rewriting the file (FenceGrants.writeDenies).
    // A launch without the OS wrapper keeps the JSON inline; it has no second `sh -c` copy, so it fits the command line.
    if (fenced.wrap.length > 0 && settingsNeedFile(settingsJson, claudeSettingsCarryFence(buildInvocation))) {
      try { settingsFile = writeLaunchSettings(ownTools, settingsJson); }
      catch (error) {
        tools.cleanup();
        codexHome?.cleanup();
        piHome?.cleanup();
        removeAgentDatabase(isolatedDb.dir);
        return { kind: "refused", reason: "containment", providerVersion: attested?.version ?? null,
          diagnostic: `The build's settings file could not be made, so nothing was started: ${error instanceof Error ? error.message : String(error)}` };
      }
    }
  }
  const command = tools === null && fence.length === 0 ? resolvedInvocation : { ...buildInvocation, fenceMethod: fenced.method, ...(settingsFile === null ? {} : { settingsFile }) };
  // An ACP agent, and Pi, run only inside the OS fence: nothing else holds them (they run commands without asking).
  if ((isAcpProvider(spec.provider) || spec.provider === "pi") && fenced.method !== "macos-sandbox" && fenced.method !== "linux-bubblewrap") {
    tools?.cleanup();
    codexHome?.cleanup();
    piHome?.cleanup();
    removeAgentDatabase(isolatedDb.dir);
    const name = isAcpProvider(spec.provider) ? ACP_AGENTS[spec.provider].name : "Pi";
    return { kind: "refused", reason: "containment", providerVersion: acpAttestation?.agent.version ?? null, diagnostic: `${name} runs only inside the OS fence (the macOS sandbox or bubblewrap), and this launch has neither (fence-unavailable)` };
  }
  // The tools were chosen for the fence decided above: a launch that got any other starts nothing.
  // Only a prepared project-tool broker depends on the earlier decision. Empty Claude configs also have a privateDir.
  if ((tools?.computerUse && (requestedResumeSessionId !== null || runner !== undefined || ownTools === null || tools.brokerPort === undefined || fenced.method !== "macos-sandbox" || !fence.length ||
      !("policy" in network) || network.policy.mode !== "allowlist")) ||
      (tools?.serverPids !== undefined && fenced.method !== containment.fence)) {
    tools.cleanup();
    codexHome?.cleanup();
    piHome?.cleanup();
    removeAgentDatabase(isolatedDb.dir);
    return { kind: "refused", reason: "containment", providerVersion: attested?.version ?? null, diagnostic: tools.computerUse ? "Computer use is unavailable because Toolroll can’t restrict network access." : "The build’s access changed. Retry the task." };
  }
  // A tool server the broker starts is fenced by what this platform supports, whatever the provider: Codex's own
  // profile fences only its agent's commands, and the broker starts servers outside it.
  if (fence.length > 0) {
    // A tool server keeps its own reach (it holds its tool's secrets, not the agent's code): never the agent's network,
    // nor its write allowlist (a server keeps its own state where it always has).
    const serverGrants = (): FenceGrants => serverGrantsOf(grants);
    // Nor read what the build wrote: however its arguments are spelled, no byte of the checkout or caches can load.
    const serverDenies = [...fence, ...serverUntrusted.filter(path => existsSync(path)).map(path => realpathSync(path))];
    // Pinned: the server fence this attempt launched with, a copy, whatever changes later (C11).
    const pinned = structuredClone(serverGrants());
    if (macosFenceAvailable() || linuxFenceAvailable()) serverFence = (file, args) => sandboxedSpawn(file, args, serverDenies, pinned);
    serverMustBeFenced = true;
  }
  // Windows retains the provider's own profile or the operator's explicit opt-in.
  // A dedicated review always requires OS protection.
  const refused = process.platform === "win32"
    ? isDedicatedReview || (fence.length > 0 && !codexProfile && !windowsUnconfined)
    : fenced.wrap.length === 0 || !grants.guard;
  if (runner === undefined && refused) {
    tools?.cleanup();
    codexHome?.cleanup();
    piHome?.cleanup();
    removeAgentDatabase(isolatedDb.dir);
    return { kind: "refused", reason: "containment", providerVersion: attested?.version ?? null,
      diagnostic: isDedicatedReview ? "This computer can’t confine a dedicated reviewer, so nothing started." : GUARD_REFUSAL };
  }
  let runTemp: string | null = null;
  const confinedOs = fenced.method === "macos-sandbox" || fenced.method === "linux-bubblewrap";
  const databaseFileForHost = store.databaseFile();
  const useRunHost = runner === undefined
    && databaseFileForHost !== null
    && acpCheckAsk === null
    && launchUseRunHost !== false
    && tools?.brokerPort === undefined
    // A caller holding a live ACP control (cancel, its live tree: acp-check.ts, the gateway tests) needs the agent in this
    // process: a detached host can't hand a callback over.
    && runOptions.acp?.onControl === undefined
    && (launchHostProbe !== undefined || processStart(process.pid) !== null);
  if (fence.length > 0 && confinedOs) {
    grants.network = { mode: "open" };
    if (ownTools !== null) {
      runTemp = join(ownTools, "tmp");
      mkdirSync(runTemp, { recursive: true, mode: 0o700 });
    }
  }
  // The attempt's pinned fence, stamped on the run (C11): its method, policy version, the digest of exactly what it was
  // given, and the sandbox engine and version it runs in.
  if (invocation.phase !== "review" || launchReview !== undefined) store.recordRunFence(runId, { method: fenced.method, paths: fence.length, ...(grants.guard ? {} : { policy: invocation.phase === "review" ? 1 as const : (launchSandbox ?? LEGACY_SANDBOX).policy }),
    digest: fenceDigest(fence, grants), engine: "Toolroll guard" }, clock());
  const billingSeen: ClaudeBillingSeen = { keySource: null, model: null, planWindows: false, answered: false };
  // v105: a Codex run on its sign-in bills as Codex says it's signed in (a ChatGPT plan, or a saved key, or Bedrock),
  // read right before it runs. Never with an injected runner: tests don't start a real Codex.
  const codexLogin = spec.provider === "codex" && authMode === "subscription" && runner === undefined
    ? await codexLoginBilling(attested !== null ? attested.executable : adapter.binary, [...(runOptions.omitEnv ?? []), ...adapter.extraOmitEnv, ...ownKeyEnv])
    : null;
  const childEnv = withoutLeadTokenEnv({
    ...runOptions.env,
    ...adapter.env?.(buildInvocation),
    ...tools?.env,
    // Fast mode (owner decision 7): builds receive the owner's GitHub sign-in (gh keyring or GH_TOKEN) and git push
    // credentials; secure mode keeps today's restricted builds. Lead/owner tokens stay stripped below.
    ...(fastMode && invocation.phase !== "review" ? fastGithubEnv({ ...process.env, ...runOptions.env }) : {}),
    // A fenced build's git never expires a reflog, so gc never rewrites another task's (agent-fence.ts).
    ...(fence.length > 0 ? fencedGitEnv({ ...process.env, ...runOptions.env }) : {}),
    ...(codexHome === null ? {} : { CODEX_HOME: codexHome.dir }),
    ...(codexHome === null || fence.length === 0 ? {} : codexCertificates()),
    ...(piHome === null ? {} : { PI_CODING_AGENT_DIR: piHome.dir }),
    ...(managedKey === null || keyEnvName === null ? {} : { [keyEnvName]: managedKey }),
    // Its own temp folder, where its tools' sockets may live (the only one its fence admits besides its checkout).
    ...(runTemp === null ? {} : {
      ...tempEnv(runTemp),
      ...(fenceOf.cache === undefined ? { npm_config_cache: join(runTemp, "npm-cache"), XDG_CACHE_HOME: join(runTemp, "cache") } : {}),
    }),
    // Claude's own working folder goes there too (it is otherwise the shared /tmp/claude-<uid>).
    ...(runTemp === null || spec.provider !== "claude" ? {} : { CLAUDE_CODE_TMPDIR: runTemp }),
    // A workspace build's package managers keep their caches in its project's own folder (arc 2).
    ...(fenceOf.cache === undefined ? {} : buildCacheEnv(fenceOf.cache)),
    // Per-checkout port range and isolated database env vars so parallel builds never collide on ports or DBs.
    ...(checkoutResources === null ? {} : checkoutResourceEnv(checkoutResources)),
    // This key is deliberately last: no caller may point an agent back at
    // the live control database through a generic RunOptions override.
    ...childDatabaseEnv(isolatedDb.file),
  });
  // The one omit list (childAuthEnv): the live plan proof read with this same list.
  const childOmitEnv = childAuth.omitEnv;
  const launchOptions: RunOptions = {
    ...runOptions,
    ...(fenced.wrap.length === 0 ? {} : { fence: fenced.wrap, fenceGrants: settingsFile === null ? grants : launchSettingsGrants(grants, settingsFile), confinement: "required" as const }),
    // A provider that keeps only listed variables of Toolroll's environment (Pi) gets exactly those, whatever a caller passed;
    // in fast mode (owner decision 7), also forward GitHub/git-push credentials while keeping lead tokens stripped.
    ...(adapter.inheritEnv === undefined ? {} : { envAllowlist: fastMode && invocation.phase !== "review" ? [...new Set([...adapter.inheritEnv, ...FAST_BUILD_GITHUB_ENV])] : adapter.inheritEnv }),
    ...(workspace === null ? {} : { cwd: workspace }),
    // v105: how the CLI really billed this turn (its key source, its plan's windows), read off its own stream.
    onStreamEvent: event => {
      observe(billingSeen, event, authMode);
      const safe = tools?.computerUse ? logEvent(spec.provider, event) : event;
      if (safe) runOptions.onStreamEvent?.(safe);
    },
    owner: runOwnerTag(store, runId),
    beforeSpawn: () => store.applicableStopFor(runId) === null && store.getRun(runId)?.outcome === null,
    onSpawn: pid => {
      runOptions.onSpawn?.(pid);
      if (store.applicableStopFor(runId) !== null) throw new Error("the attempt was stopped before spawn custody completed");
    },
    ...(stdin === undefined ? {} : { stdin }),
    ...(liveInput === null ? {} : { liveInput }),
    // One ACP conversation: the brief, the sealed model (and effort), its auth method (when needed), optional resume session, and who the check says the agent is.
    ...(acpLaunch === null || spec.model === null ? {} : { acp: { prompt: buildInvocation.brief, model: spec.model, ...(acpEffort === null ? {} : { effort: acpEffort }), expect: acpAttestation?.agent ?? null, authMethod: isAcpProvider(spec.provider) ? (ACP_AGENTS[spec.provider].authMethod ?? null) : null, ...(resolvedInvocation.resumeSession === null ? {} : { resumeSession: resolvedInvocation.resumeSession }), ...(runOptions.acp?.onControl === undefined ? {} : { onControl: runOptions.acp.onControl }), ...(runOptions.acp?.handshakeMs === undefined ? {} : { handshakeMs: runOptions.acp.handshakeMs }), ...(runOptions.acp?.shutdownMs === undefined ? {} : { shutdownMs: runOptions.acp.shutdownMs }), ...(runOptions.acp?.pipesAfterExitMs === undefined ? {} : { pipesAfterExitMs: runOptions.acp.pipesAfterExitMs }), ...(tools?.acpMcpOffer === undefined ? {} : { mcpOffer: tools.acpMcpOffer }), ...(runOptions.acp?.budget !== undefined ? { budget: runOptions.acp.budget } : resolvedInvocation.budgetClock !== undefined ? { budget: resolvedInvocation.budgetClock } : {}) } }),
    ...(hardTimeoutMs === undefined ? {} : { timeoutMs: hardTimeoutMs }),
    ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }),
    ...(defaultTimeoutMs === undefined ? {} : { timeoutMs: defaultTimeoutMs }),
    env: childEnv,
    omitEnv: childOmitEnv,
    // Providers run in their own process group (M6.12): the harness spawns
    // shells and tools of its own, and both the timeout and the watch's
    // hard stop must end the whole tree, not orphan the grandchildren.
    processGroup: true,
    // The session registry's crash guarantee (M6.9): the id is stamped the
    // moment the stream announces it, first write wins — a daemon that
    // dies mid-turn still knows which session to offer the successor.
    onSessionId: id => {
      const normalized = transportSessionId(id);
      if (normalized === null) return;
      if (transportAnnouncedSessionId === null) transportAnnouncedSessionId = normalized;
      else if (transportAnnouncedSessionId !== normalized) transportSessionConflict = true;
      if (!freshReviewPart) store.stampRun(runId, { sessionId: normalized });
    },
  };
  let result: ExecResult;
  let spawnedAt: number;
  let handedOff = false;
  // Once the detached host's start gate opens, it owns its launch resources until proven exited or crashed.
  let hostMayRun = false;
  // A detached run host was given this launch's Codex and Pi folders and keeps their sessions itself.
  let hostOwnsFolders = false;
  let geminiHome: GeminiHome | null = null;
  const answer = answerOf(store, runId, clock);
  let answered = false;
  let failed: unknown;
  let unclean: { error: unknown } | null = null as { error: unknown } | null;
  let hostEgressCounts: NonNullable<import("./egress.js").RunNetworkRecord["counts"]> | null = null;
  try {
    if (fence.length > 0 && workspace !== null && (codexProfile || launchOptions.fence !== undefined)) {
      const inheritedEnv = launchOptions.envAllowlist === undefined ? process.env
        : Object.fromEntries(launchOptions.envAllowlist.map(name => [name, process.env[name]]));
      const probeOptions: RunOptions = {
        cwd: workspace, env: checkoutGitEnv({ ...inheritedEnv, ...childEnv }), omitEnv: childOmitEnv, envAllowlist: [],
      };
      // A broken checkout is not evidence of a broken fence. No provider is invoked by either check.
      const gitArgs = [...HARDENED_GIT_ARGS, "rev-parse", "HEAD"];
      const control = await runCommand("git", gitArgs, probeOptions);
      if (control.code === 0) {
        const executable = attested !== null ? attested.executable : adapter.binary;
        // The probes ask one question, whether the FILE fence lets git read its own data, so they run under the launch's
        // exact file fence without its network (probeGrants): on Linux a network relay is a separate setup step whose
        // start can time out under load, and its failure is no answer about git.
        const insideFence = (file: string, args: readonly string[]) => codexProfile
          ? runCommand(executable, ["sandbox", ...codexFenceArgv(fence, invocation.skipPermissions, grants),
            "-P", "standing-orders", "--", file, ...args], probeOptions)
          : runCommand(file, args, { ...probeOptions, fence: launchOptions.fence!, confinement: "required",
            ...(launchOptions.fenceGrants === undefined ? {} : { fenceGrants: probeGrants(launchOptions.fenceGrants) }) });
        const check = await insideFence("git", gitArgs);
        if (check.code !== 0) {
          const trivial = await insideFence("true", []);
          if (fenceBlocksGit(check, trivial)) return { kind: "refused", reason: "containment", providerVersion: attested?.version ?? null,
            diagnostic: "The build fence blocks this checkout's own Git data.\n\nDetails:\n" + check.stderr.slice(0, 2000) + "\nDenied paths:\n" + fence.join("\n").slice(0, 12000) };
        }
      }
    }
    // THE CHECK'S ISOLATION, PROVEN BY THE PLANE (docs/plans/acp-adapter.md § Layer E): inside the exact fence and
    // child environment the agent is about to get, a canary file in the fenced state must be unreadable and a canary
    // key in the launching environment must be absent. No agent takes part, so no agent can fake it.
    if (acpCheckAsk?.isolation !== undefined && launchOptions.fence !== undefined && workspace !== null) {
      // processGroup: run() applies the fence only on the process-group road (a plain execFile carries none).
      const probe = { cwd: workspace, env: childEnv, omitEnv: childOmitEnv, fence: launchOptions.fence, confinement: "required" as const, ...(launchOptions.fenceGrants === undefined ? {} : { fenceGrants: launchOptions.fenceGrants }), timeoutMs: 15_000, processGroup: true };
      const read = await runCommand("/bin/cat", [acpCheckAsk.isolation.file], probe);
      const env = await runCommand("/usr/bin/env", [], probe);
      acpIsolation = {
        fileDenied: read.code !== 0 && !read.stdout.includes(acpCheckAsk.isolation.fileCanary),
        envClear: env.code === 0 && !env.stdout.includes(acpCheckAsk.isolation.envValue),
        envCode: env.code,
        envStderr: env.stderr.trim().slice(0, 500),
      };
    }
    if (spec.provider === "gemini") {
      try {
        if (!ownTools || childOmitEnv.includes("GEMINI_CLI_HOME") || childOmitEnv.includes("GEMINI_DIR")) throw Error("Missing private folder");
        const root = databaseFileForHost === null ? null : runHostsRoot(dirname(databaseFileForHost));
        if (root !== null) await pruneGeminiHomes(store, root, clock());
        geminiHome = prepareGeminiHome(store, root, runId, ownTools, requestedResumeSessionId ?? startSessionId ?? null, requestedResumeSessionId !== null);
        const denied = fenceOf.geminiSeedDenies ?? fence;
        seedGeminiSignIn(ownTools, keyHome ?? homedir(), authMode === "subscription", [...denied, ...(grants.readDenyOnly ?? [])]);
        Object.assign(childEnv, { GEMINI_CLI_HOME: ownTools, GEMINI_DIR: join(ownTools, ".gemini") });
      } catch {
        return { kind: "refused", reason: "containment", providerVersion: attested?.version ?? null, diagnostic: "Gemini couldn't prepare its private folder. Check access to your Gemini sign-in and settings, then retry." };
      }
    }
    // Only Claude gets the token. Git, tools and setup probes have already run, and custody is rechecked below.
    if (spec.provider === "claude" && authMode === "subscription" && (runner === undefined || claudeSignIn)
        && (claudeSignIn?.platform ?? process.platform) === "darwin"
        && (grants.guard ? !grants.guard.keychain : readOnlyWorkspace)) {
      const stop = new AbortController();
      const signal = runOptions.signal ? AbortSignal.any([stop.signal, runOptions.signal]) : stop.signal;
      let refused = false;
      const token = await underStopWatch(store, runId, () => claudeAccessToken(clock(), {
        ...claudeSignIn, store, clock, signal, onRefused: () => { refused = true; },
      }), { onStop: () => stop.abort(), ...(launchShouldStop ? { shouldStop: launchShouldStop } : {}) });
      if (signal.aborted || stopRequestedFor(store, runId, launchShouldStop)) {
        return { kind: "refused", reason: "stopped", providerVersion: attested?.version ?? null,
          diagnostic: stopWords(store, runId, run.worktree, "Toolroll stopped the agent.") };
      }
      if (!token && refused) {
        store.stampTerminalClass(runId, authMode, "auth-expired");
        return { kind: "refused", reason: "provider-init", providerVersion: attested?.version ?? null,
          diagnostic: "Claude needs you to sign in again." };
      }
      if (!token || childOmitEnv.includes("CLAUDE_CODE_OAUTH_TOKEN")) {
        const diagnostic = "Toolroll couldn’t read your Claude sign-in from Keychain.";
        // Kept on the run: its reason code alone can't say why the agent never started (engine-reads.ts neverStartedWhy).
        store.recordOutcomeFacts(runId, { handoff: diagnostic });
        return { kind: "refused", reason: "provider-init", providerVersion: attested?.version ?? null, diagnostic };
      }
      childOmitEnv.push("CLAUDE_CONFIG_DIR", "ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS",
        "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY");
      Object.assign(childEnv, { CLAUDE_CODE_OAUTH_TOKEN: token, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1" });
    }
    // The stamp precedes the spawn, so a crash between the two leaves a run
    // that claims spend which never happened — the honest direction. A spawn
    // before the stamp would leave spend no record claims, which is the lie
    // the invariant exists to rule out. For attested providers the probed
    // version rides the SAME durable write (B2).
    // The spawn leg of the runner gate (MCP spec v6, review finding 4):
    // the tuple re-proven against LIVE rows AFTER every awaited step, in
    // the same breath as the stamp — a takeover during the attestation
    // await can no longer slip a stale process through.
    // THE PLANNER'S ROUTE, RE-PROVED AT THE SPAWN (final authority closure):
    // the provenance the planner was admitted under is held to the authority
    // its task holds RIGHT NOW — the strict working projection of a filed
    // scope (exact terms, resolved profile, route parity, digest,
    // live auth mode), or the bare word `legacy` on a task with no scope. A
    // scope rewritten, corrupted, or unresolved between the claim and this
    // instant invokes no provider: a value-shaped refusal, no spend.
    if (run.role === "planner") {
      const proved = store.proveRouteForSpawn(runId, clock());
      if (!proved.ok) {
        return {
          kind: "refused",
          reason: "route-authority",
          providerVersion: attested === null ? null : attested.version,
          diagnostic: `the planner's route authority lapsed before spawn — ${proved.problem}`,
        };
      }
    }
    if (!store.proveRunnerCustodyForSpawn(runId, clock())) {
      return {
        kind: "refused",
        reason: "runner-custody",
        providerVersion: attested === null ? null : attested.version,
        diagnostic: "the run's runner custody lapsed before spawn — the lease, the runner, or its repo binding no longer stands",
      };
    }
    // THE STOP FENCE at the spawn (v52): a stop recorded against this run
    // — or the attempt it runs under — before this instant spawns nothing.
    // A value-shaped refusal, no stamp, no process, no spend; the road's
    // settlement seals the attempt as interrupted.
    const stopBeforeSpawn = store.applicableStopFor(runId);
    if (stopBeforeSpawn !== null) {
      return {
        kind: "refused",
        reason: "stopped",
        providerVersion: attested === null ? null : attested.version,
        diagnostic: `stopped by ${stopBeforeSpawn.requestedBy} (run #${stopBeforeSpawn.run}) before the provider spawned — nothing was spent`,
      };
    }

    // THE CONTAINMENT FENCE at the spawn (OS containment plan): a required
    // native policy this runner cannot meet — macOS, an undelegated cgroup,
    // a missing helper — spawns nothing. A value-shaped refusal in the
    // policy's own words, no stamp, no process, no spend.
    const containment = currentContainment();
    if (containment.refusal !== null) {
      return {
        kind: "refused",
        reason: "containment",
        providerVersion: attested === null ? null : attested.version,
        diagnostic: containment.refusal,
      };
    }

    // The ACP launch re-proved HERE, after every await: each bound file is still the one that passed its check.
    if (acpCheckAsk !== null && acpCheckRequest !== null && acpCheckLaunch !== null) {
      // The check request is read again here, after every await: still running, unexpired, owned, this step's run.
      const still = store.acpCheckAdmitting(acpCheckAsk.requestId, acpCheckAsk.step, runId, clock());
      if (still === null || still.launchJson !== acpCheckRequest.launchJson) {
        return { kind: "refused", reason: "provider-unattested", providerVersion: null, diagnostic: "the check stopped admitting this run while it was being set up — nothing was started" };
      }
      const verified = verifyLaunch(acpCheckLaunch);
      if (!verified.ok) return { kind: "refused", reason: "provider-unattested", providerVersion: null, diagnostic: verified.problem };
    }
    // The network is read again here, after every await: a project narrowed during setup starts nothing wider.
    const networkProblem = options.networkStillHolds?.() ?? null;
    if (networkProblem !== null) {
      return { kind: "refused", reason: "containment", providerVersion: attested === null ? null : attested.version, diagnostic: networkProblem };
    }
    if (acpAttestation !== null) {
      // The record is read again here, after every await: a check revoked or replaced during setup starts nothing.
      const live = store.acpAttestationFor(spec.provider, run.runner);
      if (live === null || live.id !== acpAttestation.id) {
        return { kind: "refused", reason: "provider-unattested", providerVersion: acpAttestation.agent.version, diagnostic: `${ACP_AGENTS[spec.provider as AcpProviderId].name}'s check was revoked or replaced while this run was being set up — nothing was started` };
      }
      const verified = verifyLaunch(live.launch);
      if (!verified.ok) {
        return { kind: "refused", reason: "provider-unattested", providerVersion: acpAttestation.agent.version, diagnostic: verified.problem };
      }
    }
    if (isAcpProvider(spec.provider)) {
      // Org policy is read live here for every ACP run — both attested runs and unattested conformance checks:
      // refuse a disallowed provider or base model pre-spawn, and hand any model allowlist into the ACP handshake
      // so the exact resolved wire model (including effort-suffixed variants) is authorized before selection or prompt dispatch.
      const livePolicy = store.orgPolicy();
      const policyRefusal = agentRefusal(livePolicy, spec.provider, spec.model);
      if (policyRefusal !== null) {
        return { kind: "refused", reason: "route-authority", providerVersion: acpAttestation?.agent.version ?? null, diagnostic: policyRefusal };
      }
      if (launchOptions.acp !== undefined) {
        const { allowedModels: _stale, ...restAcp } = launchOptions.acp;
        launchOptions.acp = livePolicy.models === null ? restAcp : { ...restAcp, allowedModels: livePolicy.models };
      }
    }
    // THE CHAIN'S LAST LOOK (fallback.ts): the walk's place, the approval, and for a paid entry the live grant, read in
    // the one transaction that stamps the spend, after every await.
    // A host's launch stamps it with its reservation (launchWitnessedRunHost), so it looks here first and again there.
    // A workflow's budget is read at both looks: the first sets the cap in the agent's own arguments, the second refuses a
    // launch whose share shrank since.
    const launchProblem = (requested: number | undefined) => {
      const custody = invocation.phase === "review" ? null : chainCustodyProblem(store, runId);
      if (custody !== null) return { reason: `the fallback chain's authority lapsed before spawn — ${custody}` };
      return workflowLaunch(store, run.taskRef, run.role, spec.provider, spec.model, clock(), { run: runId, requested, authMode });
    };
    const lapsed = (diagnostic: string) => ({ kind: "refused" as const, reason: "route-authority" as const, providerVersion: attested === null ? null : attested.version, diagnostic });
    const stampStart = () => {
      if (attested !== null) store.stampProviderStart(runId, clock(), attested.version);
      else if (acpAttestation !== null) store.stampProviderStart(runId, clock(), acpAttestation.agent.version);
      else store.stampProviderStart(runId, clock());
    };
    // After an in-place rollback the older host cannot read the pipe. Keep custody and the same fence in this worker.
    const canHost = !launchOptions.env?.["CLAUDE_CODE_OAUTH_TOKEN"] || process.platform !== "darwin"
      || import.meta.url.endsWith(".ts") || distSupportsClaudePipe(currentRuntimeDist());
    const hosted = useRunHost && canHost && databaseFileForHost !== null;
    const chainRefusal = store.transact(() => {
      const allowance = launchProblem(invocation.maxBudgetUsd);
      if (allowance.reason !== null) return allowance.reason;
      appliedCap = allowance.capUsd ?? (allowance.remainingMicrousd === undefined ? invocation.maxBudgetUsd : undefined);
      if (!hosted) stampStart();
      return null;
    });
    if (chainRefusal !== null) return lapsed(chainRefusal);
    const launchArgv = adapter.argv(appliedCap === undefined ? command : { ...command, maxBudgetUsd: appliedCap });
    spawnedAt = clock().getTime();
    if (hosted) {
      const stateDir = dirname(databaseFileForHost);
      const hostDir = createRunHostDir(stateDir, runId);
      // Only names enter the sealed spec. The host receives Claude's token on a separate pipe.
      const secretNames = new Set<string>([...(keyEnvName !== null && managedKey !== null ? [keyEnvName] : []), "GH_TOKEN", "GITHUB_TOKEN"]);
      const specEnv: Record<string, string> = {};
      const hostSecrets: Record<string, string> = {};
      const secretEnvList: string[] = [];
      // Exactly the environment this agent would get without a host (the worker's, narrowed as exec resolves it), so the
      // host needs none of the worker's own environment.
      for (const [k, v] of Object.entries(personEnv(resolveChildEnv(launchOptions) ?? childEnv))) {
        if (v === undefined) continue;
        if (secretNames.has(k) || isCredentialEnvName(k)) {
          hostSecrets[k] = v;
          secretEnvList.push(k);
        } else {
          specEnv[k] = v;
        }
      }
      // The copied Pi sign-in reaches the host through its spawn secrets only (run-host.ts takes it out before the agent).
      const piRenewalHost = piHome !== null && piSnapshot?.provider != null && piSnapshot.entry != null ? { provider: piSnapshot.provider, dir: piHome.dir } : null;
      if (piRenewalHost !== null) { hostSecrets[PI_RENEWAL_ENV] = JSON.stringify(piSnapshot!.entry); secretEnvList.push(PI_RENEWAL_ENV); }
      const targetFile = acpLaunch !== null ? acpLaunch.file : (attested !== null ? attested.executable : adapter.binary);
      const targetArgs = acpLaunch !== null ? [...acpLaunch.prefix, ...launchArgv] : launchArgv;
      // The host owns this launch's private folders (and their copy-back) from here, so a worker handoff keeps them.
      const ownedPaths = [isolatedDb.dir, ...(tools?.privateDir !== undefined ? [tools.privateDir] : []),
        ...(codexHome === null ? [] : [codexHome.dir]), ...(piHome === null ? [] : [piHome.dir])];
      const hostSpec: RunHostSpec = {
        v: RUN_HOST_PROTOCOL_VERSION,
        runId,
        runtimeDist: currentRuntimeDist(),
        hostDir,
        transport: runHostTransportFor(adapter.defaultRunner),
        file: targetFile,
        args: targetArgs,
        ...(workspace === null ? {} : { cwd: workspace }),
        env: specEnv,
        secretEnv: secretEnvList,
        // Already resolved above: the host adds nothing of its own environment to the agent's.
        envAllowlist: [],
        ...(stdin === undefined ? {} : { stdin }),
        ...(liveInput === null ? {} : {
          liveBrief: invocation.brief,
          ...(Number.isFinite(liveInput.maxTurns) ? { liveMaxTurns: liveInput.maxTurns } : {}),
        }),
        ...(launchOptions.timeoutMs === undefined ? {} : { timeoutMs: launchOptions.timeoutMs }),
        ...(launchOptions.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: launchOptions.idleTimeoutMs }),
        processGroup: true,
        owner: runOwnerTag(store, runId),
        ...(fenced.wrap.length === 0 ? {} : { fence: [...fenced.wrap], fenceGrants: settingsFile === null ? grants : launchSettingsGrants(grants, settingsFile), confinement: "required" as const }),
        ...(runTemp === null ? {} : { temp: runTemp }),
        ...(launchOptions.acp === undefined ? {} : {
          acp: {
            prompt: launchOptions.acp.prompt,
            model: launchOptions.acp.model,
            ...(launchOptions.acp.effort == null ? {} : { effort: launchOptions.acp.effort }),
            ...(launchOptions.acp.allowedModels == null ? {} : { allowedModels: launchOptions.acp.allowedModels }),
            expect: launchOptions.acp.expect,
            authMethod: launchOptions.acp.authMethod ?? null,
            ...(launchOptions.acp.resumeSession == null ? {} : { resumeSession: launchOptions.acp.resumeSession }),
            ...(launchOptions.acp.handshakeMs === undefined ? {} : { handshakeMs: launchOptions.acp.handshakeMs }),
            ...(launchOptions.acp.mcpOffer === undefined ? {} : { mcpOffer: launchOptions.acp.mcpOffer }),
            ...(launchOptions.acp.budget === undefined ? {} : { budget: launchOptions.acp.budget }),
          },
        }),
        ownedPaths,
        ...(geminiHome === null ? {} : { geminiHome }),
        codexSessions: codexHome !== null && codexKeptSessions !== null ? { dir: codexHome.dir, keepTo: codexKeptSessions } : null,
        piRenewal: piRenewalHost === null ? null : { provider: piRenewalHost.provider, copiedEnv: PI_RENEWAL_ENV, dir: piRenewalHost.dir, personHome: keyHome ?? homedir() },
        piSessions: piHome !== null && piKeptSessions !== null ? { dir: piHome.dir, keepTo: piKeptSessions } : null,
        ...(launchReview === undefined ? {} : { ownedReviewWorktree: { repo: launchReview.repo, checkout: launchReview.checkout } }),
      };
      hostOwnsFolders = true;
      const ref = store.refById(run.taskRef);
      if (launchAdoptionContext !== undefined) {
        writeRunAdoptionContext(hostDir, {
          v: RUN_HOST_PROTOCOL_VERSION,
          ...launchAdoptionContext,
          invoke: {
            phase: invocation.phase,
            authMode,
            managedKeyPresent: managedKey !== null,
            codexLogin,
            piBilling,
            providerVersion: attested?.version ?? acpAttestation?.agent.version ?? null,
            spawnedAt,
            startSessionId: startSessionId ?? null,
            resumeSessionId: requestedResumeSessionId,
            networkMode: grants.network?.mode ?? null,
            networkHostsCount: "via" in network ? null : network.policy.hosts.length,
            networkLoopback: "via" in network ? null : network.policy.loopback,
            networkVia: "via" in network,
            accumulateUsage: options.accumulateUsage === true,
          },
        });
      }
      let hostRecord!: RunHostRecord;
      let ownedEngine: OwnEngine | null = null;
      let runEngine = activeEngineClient();
      if (runEngine === null) {
        ownedEngine = await OwnEngine.start({
          dbPath: databaseFileForHost,
          stateDir,
          disableCheckpointer: true,
          readerThreads: 1,
        });
        runEngine = ownedEngine;
      }
      let tailed: Awaited<ReturnType<typeof superviseRunHost>>;
      let lapsedAtLaunch: string | null = null;
      try {
        await launchWitnessedRunHost(
          store,
          runId,
          clock,
          () => spawnRunHost(hostSpec, {
            secrets: hostSecrets,
            ...(launchHostProbe === undefined ? {} : { probe: launchHostProbe }),
          }),
          async spawned => {
            hostRecord = {
              v: RUN_HOST_PROTOCOL_VERSION,
              runId,
              hostDir,
              specPath: spawned.specPath,
              specDigest: spawned.specDigest,
              runtimeDist: hostSpec.runtimeDist,
              pid: spawned.pid,
              started: spawned.started,
              role: run.role,
              provider: spec.provider,
              model: spec.model,
              taskRef: run.taskRef,
              taskId: ref?.externalId ?? String(run.taskRef),
              leaseId: run.leaseId,
              branch: run.branch,
              worktree: run.worktree,
              phase: invocation.phase,
              lastSeq: 0,
              createdAt: clock().toISOString(),
            };
            // Register the durable launch binding in SQLite BEFORE writing run-<id>.json so the
            // kqueue watcher never observes the pointer file ahead of `run_launch:<id>`, then
            // reconcile so engine supervision watches are armed BEFORE opening the host gate.
            const registered = await registerRunHostLaunch(runEngine, runId, {
              phase: "host-launch-started",
              hostDirName: basename(hostDir),
              specDigest: spawned.specDigest,
              pid: spawned.pid,
              started: spawned.started,
            });
            if (!registered.ok) {
              throw Error(`Could not record durable launch for run #${runId}: ${registered.error ?? `status ${registered.status}`}`);
            }
            store.transact(() => writeRunHostRecord(stateDir, hostRecord));
            await confirmRunHost(runEngine, hostRecord, {
              clock,
              stopping: () => store.workerShutdown !== undefined || launchShouldHandoff?.() === true
                || stopRequestedFor(store, runId, launchShouldStop) || store.getRun(runId)?.outcome !== null,
            });
            runOptions.onSpawn?.(spawned.pid);
          },
          () => { if (hostRecord) discardAbortedHostPointer(stateDir, store, hostRecord); },
          () => {
            const allowance = launchProblem(appliedCap);
            lapsedAtLaunch = allowance.reason ?? (allowance.capUsd !== undefined && appliedCap !== undefined && allowance.capUsd < appliedCap
              ? "Other runs used part of this run's allowance before it started." : null);
            if (lapsedAtLaunch !== null) throw Error(lapsedAtLaunch);
            stampStart();
          },
        ).catch((error: unknown) => { if (lapsedAtLaunch === null) throw error; });
        if (lapsedAtLaunch !== null) return lapsed(lapsedAtLaunch);
        // Gate is now open: the detached host owns its private launch resources until proven exited or crashed.
        hostMayRun = true;
        tailed = await superviseRunHost(stateDir, hostRecord, {
          ...runHostCustodyCallbacks(store, runId, clock, hostRecord),
          engine: runEngine,
          databaseFile: databaseFileForHost,
          alreadyRegistered: true,
          ...hostStopControls(store, runId, options.shouldHandoff),
          onSessionId: id => {
            const normalized = transportSessionId(id);
            if (normalized === null) return;
            if (transportAnnouncedSessionId === null) transportAnnouncedSessionId = normalized;
            else if (transportAnnouncedSessionId !== normalized) transportSessionConflict = true;
            if (!freshReviewPart) store.stampRun(runId, { sessionId: normalized });
          },
          onStreamEvent: event => {
            observe(billingSeen, event, authMode);
            runOptions.onStreamEvent?.(event);
          },
        });
      } finally {
        if (ownedEngine !== null) {
          await ownedEngine.stop();
        }
      }
      if (tailed.kind === "handed-off") {
        handedOff = true;
        throw new RunHostHandedOff(runId, hostDir);
      }
      if (tailed.kind === "crashed") {
        try {
          await waitForHostCustody(store, runId, hostDir, clock, {
            ...(launchShouldHandoff === undefined ? {} : { shouldHandoff: launchShouldHandoff }),
            ...(launchShouldStop === undefined ? {} : { shouldStop: launchShouldStop }),
          });
        } catch (err) {
          if (err instanceof RunHostHandedOff) handedOff = true;
          throw err;
        }
        hostMayRun = false;
        result = { code: 1, stdout: "", stderr: tailed.reason, timedOut: false, notFound: false };
      } else {
        try {
          await waitForHostCustody(store, runId, hostDir, clock, {
            ...(launchShouldHandoff === undefined ? {} : { shouldHandoff: launchShouldHandoff }),
            ...(launchShouldStop === undefined ? {} : { shouldStop: launchShouldStop }),
            stopGraceMs: HOST_EXIT_GRACE_MS,
          });
        } catch (err) {
          if (err instanceof RunHostHandedOff) handedOff = true;
          throw err;
        }
        hostMayRun = false;
        // Kept until an update behind its activation gate commits (see the adopted path above).
        hostEgressCounts = tailed.exit.egressCounts;
        result = hostExitToExecResult(tailed.exit);
      }
    } else {
      // The brief is queued only once the checkout has passed the fence check.
      liveInput?.begin(invocation.brief);
      // Under the stop watch (v52): the run's stop row is re-read while the
      // provider runs, and a stop kills THIS run's process group through the
      // handle registered under its owner tag — the exact-attempt road,
      // never the global sweep. Settlement then reads the same row.
      // An ACP agent starts through its attested launch (the pinned interpreter for a script), never a PATH lookup.
      result = await underStopWatch(store, runId, () => acpLaunch !== null
        ? spawn(acpLaunch.file, [...acpLaunch.prefix, ...launchArgv], launchOptions)
        : spawn(attested !== null ? attested.executable : adapter.binary, launchArgv, launchOptions));
    }
    answered = true;
  } catch (error) {
    failed = error;
    throw error;
  } finally {
    if (!handedOff && !hostMayRun) {
      // What the launch leaves for its task is kept only once every process of the run is proven gone: nothing of it can
      // then rewrite a home while Toolroll copies it out. The proof only reads, so it neither waits for the database nor
      // writes to an attempt that has ended. No proof: nothing is kept.
      // A run host did this itself, once its agent's group was gone (run-host.ts): never twice.
      const gone = (): boolean => { try { return !hostOwnsFolders && store.runProcessesGone(runId, clock()); } catch { return false; } };
      // The task's sessions are another worker's to write once it has the attempt.
      const ours = !(failed instanceof AttemptLost);
      // Each on its own: whatever one meets, the homes with a copy of a sign-in still go.
      for (const step of [
        () => removeAgentDatabase(isolatedDb.dir),
        // A run host handed over owns the launch folder (ownedPaths) and removes the settings file with it.
        () => removeLaunchSettings(settingsFile),
        () => { if (geminiHome?.keepTo && ours && gone()) keepGeminiChat(geminiHome); },
        () => tools?.cleanup(),
        () => { if (geminiHome?.marker) rmSync(geminiHome.marker, { force: true }); },
        // The task keeps this launch's sessions (a repair resumes them), copied out by Toolroll before the home goes.
        () => { if (!tools?.computerUse && ours) codexHome?.keep(gone()); },
        () => codexHome?.cleanup(),
        // A renewed Pi sign-in goes back to the operator's file, whoever has the attempt: the old one may no longer work.
        () => piHome?.keep(gone(), ours),
        () => piHome?.cleanup(),
      ]) try { step(); } catch (error) { unclean ??= { error }; }
      if (invocation.phase !== "review" && grants.network !== undefined) {
        const counts = hostEgressCounts ?? undefined, { mode } = grants.network;
        const record = () => store.recordRunNetwork(runId, {
          mode, phase: "agent",
          ...("via" in network ? { via: true } : { hosts: network.policy.hosts.length, loopback: network.policy.loopback }),
          ...(counts === undefined ? {} : { counts }),
        }, clock());
        // After a save that gave up, nothing: the attempt ended or is another worker's, or the database is still locked.
        // After any other failure, that failure is what's told.
        if (answered) answer.add(record);
        else if (failed === undefined) record();
        else if (!saveGaveUp(failed)) try { record(); } catch { /* a display fact */ }
      }
    }
  }
  if (unclean !== null) throw unclean.error;

  // v105: the run's billing, fixed from evidence before its usage is priced: a key it was given is a key; otherwise
  // what the CLI said (Claude's stream) or was last seen doing (Codex's account), and the setting only when neither.
  const evidence = spec.provider === "claude" ? claudeBillingFrom(billingSeen)
    // Codex signed in with ChatGPT is its plan, unless its plan is itself billed by use (seen by the console's probe).
    : codexLogin === "subscription" ? seenBilling(store.handle, "codex") ?? "subscription" : codexLogin;
  // What this computer's Claude does with no key from us (subagents and drafts bill the same way): learnt only from a
  // run we gave no key that got as far as an answer.
  if (spec.provider === "claude" && managedKey === null && authMode === "subscription" && billingSeen.answered && evidence !== null) {
    answer.add(() => store.recordProviderBilling("claude", evidence, new Date()));
  }
  // An ACP run bills as its admission stamp says (store.acpBillingOfRun): its agent's own plan, or metered.
  // A Pi run bills as the sign-in read at its admission above said: its plan, or metered.
  const acpBilling = isAcpProvider(spec.provider) ? (store.acpBillingOfRun(runId)?.kind === "plan" ? "subscription" as const : "api-key" as const) : piBilling;
  answer.add(() => store.fixRunBilling(runId, acpBilling ?? (authMode === "api-key" ? "api-key" : evidence ?? billingOf(spec.provider, store.handle)), new Date()));
  // v141: whether that billing is this run's own evidence or this computer's default (a guess: unknown money).
  answer.add(() => recordRunBillingBasis(store, runId, acpBilling !== null || authMode === "api-key" || evidence !== null ? "evidence" : "default"));

  const envelope = adapter.parse(result.stdout);
  if (tools?.computerUse) {
    // Diagnostics and the provider-failure sample can echo tool results too.
    // After parsing, only the successful agent handoff can carry free text.
    result = { ...result, stdout: "", stderr: "" };
    if (result.code !== 0 || envelope.protocolError !== null || envelope.structuralTerminal?.failed) {
      envelope.finalMessage = null;
      envelope.structuredOutput = null;
    }
    if (envelope.protocolError !== null) envelope.protocolError = "The agent returned an invalid response.";
    if (envelope.diagnostic) envelope.diagnostic = "The agent did not finish its response.";
  }
  answer.report(envelope);
  // An ACP agent that refused resume BEFORE any `session/prompt` ran (`resume-unsupported` at `initialize`, or
  // `session-load-failed` at `session/load` before `session/prompt`): withdraw the start stamp and return the typed
  // refusal so the caller can fall back cleanly to a fresh session on the same run. Once `session/prompt` ran (or
  // `session/load` already completed), never withdraw start — the next attempt goes cold via handoverNoteOf.
  const acpEnvelope = envelope.acp;
  if (
    requestedResumeSessionId !== null
    && acpEnvelope !== undefined
    && (acpEnvelope.failureKind === "resume-unsupported" || acpEnvelope.failureKind === "session-load-failed")
    && acpEnvelope.promptSent !== true
    && acpEnvelope.sessionLoaded !== true
  ) {
    answer.add(() => store.withdrawProviderStart(runId));
    await answer.save();
    return {
      kind: "refused",
      reason: "provider-protocol",
      providerVersion: acpAttestation?.agent.version ?? attested?.version ?? null,
      diagnostic: envelope.diagnostic ?? (acpEnvelope.failureKind === "session-load-failed" ? "this agent could not load the earlier session" : "this agent does not advertise loadSession"),
      finalMessage: envelope.finalMessage,
      acp: { ...acpEnvelope, ...(acpIsolation === null ? {} : { isolation: acpIsolation }) },
    };
  }
  // An installed CLI too old for a build's own setup refuses its flags
  // before it starts: nothing ran, and the run says what to update.
  const unsupported = result.code !== 0 && envelope.initObserved !== true && invocation.phase !== "review" ? isolationUnsupported(spec.provider, result.stderr) : null;
  if (unsupported !== null) {
    // The CLI refused its flags before any model turn: the run never started, whatever the stamp said.
    answer.add(() => store.withdrawProviderStart(runId));
    await answer.save();
    return { kind: "refused", reason: "provider-unattested", providerVersion: attested === null ? null : attested.version, diagnostic: unsupported };
  }
  // The callback is the crash-safe early stamp; the parsed envelope is the
  // authoritative completed-stream account. Stamp it as a fallback for an
  // alternate transport. On fresh runs COALESCE makes callback/parser
  // disagreement visible in the durable row; resumed runs need the separate
  // callback latch because their row deliberately carries the input session.
  const { sessionId } = envelope;
  if (!freshReviewPart && sessionId !== null) answer.add(() => store.stampRun(runId, { sessionId }));
  const durableSessionId = store.getRun(runId)?.sessionId ?? (freshReviewPart ? null : sessionId);
  // The durable id, callback id, and retained envelope must all resolve to
  // ONE identity. This deliberately includes resumed turns: a provider that
  // returns a fork has not proved the same-session repair/warm-resume
  // contract, and COALESCE must not disguise row A / process B as success.
  // Subsequent parts of a chunked automatic review intentionally start fresh
  // sessions under the same reviewer run, so their own callback and envelope
  // still must agree without comparing against part 1's durable session id.
  const sessionIdentityProblem = transportSessionConflict
    ? "the provider transport announced conflicting session ids"
    : transportAnnouncedSessionId !== null && transportAnnouncedSessionId !== envelope.sessionId
      ? "the retained provider envelope did not match the session identity announced through the transport callback"
      : !freshReviewPart && durableSessionId !== envelope.sessionId
        ? envelope.sessionId === null
          ? "the retained provider envelope did not confirm the durably recorded session id"
          : requestedResumeSessionId !== null
            ? "the provider returned a session id different from the exact identity recorded for resume"
            : "the provider session id was different from the identity durably recorded when the stream initialized"
        : null;
  // A run whose cost could not be read may still have spent up to its cap: it is charged the cap, never nothing, so
  // the next run's remaining budget stays honest. With no cap it is unmeasured, as a Codex run is, and says so.
  const unknownCost = envelope.costUnknown === true;
  const cap = typeof appliedCap === "number" && Number.isFinite(appliedCap) && appliedCap > 0 ? appliedCap : null;
  const costUsd = unknownCost ? cap : envelope.costUsd;
  const usageJson = unknownCost
    ? JSON.stringify({ cost_note: cap === null ? "cost unknown, no dollar cap applied: unmeasured" : "cost unknown, charged at the cap", ...usageOf(envelope.usageRaw) })
    : envelope.usageRaw;
  answer.add(() => store.recordUsage(runId, {
    ...(envelope.tokensIn === null ? {} : { tokensIn: envelope.tokensIn + (options.accumulateUsage ? run.tokensIn ?? 0 : 0) }),
    ...(envelope.tokensOut === null ? {} : { tokensOut: envelope.tokensOut + (options.accumulateUsage ? run.tokensOut ?? 0 : 0) }),
    ...(costUsd === null ? {} : { costUsd: costUsd + (options.accumulateUsage ? run.costUsd ?? 0 : 0) }),
    ...(usageJson === null ? {} : { usageJson }),
    // How many agent turns it took, where the provider reports it (docs/plans/run-efficiency.md); unknown stays NULL.
    ...(envelope.ending?.turns == null ? {} : { agentTurns: envelope.ending.turns + (options.accumulateUsage ? run.agentTurns ?? 0 : 0) }),
  }));
  // v141: a turn whose cost wasn't reported leaves the run's money unknown for good (a sticky column, never the note).
  answer.add(() => recordRunCostUnknown(store, runId, envelope.costUnknown === true));
  // v140: the exact model the provider's own events named (null: not reported); a resumed turn adds its own to the run's.
  answer.add(() => recordRunModelReported(store, runId, envelope.modelReported ?? null, options.accumulateUsage === true));

  // How the attempt ended, classified HERE where the structural terminal
  // still exists; a sign-in that no longer works pauses its provider.
  // A run that failed within seconds having produced nothing is read for
  // the sign-in signal too: a CLI that is not logged in often says so on
  // stderr before its structured stream starts.
  const quietEarlyExit =
    result.code !== 0 && !result.timedOut && !result.notFound &&
    clock().getTime() - spawnedAt <= AUTH_EARLY_EXIT_MS &&
    envelope.promptConsumed !== true && (envelope.tokensOut ?? 0) === 0;
  // Claude has no attested range (attest.ts), so a terminal that reads as a plan limit asks the installed CLI its version.
  const limitVersion = !terminalMatchesLimit(spec.provider, authMode, envelope.structuralTerminal) ? null
    : attested !== null ? attested.version : await reportedVersion(adapter.binary, options.versionProbe);
  const terminalClass = classifyTerminal({
    terminal: envelope.structuralTerminal, exit: result,
    run: { provider: spec.provider, authMode, version: limitVersion },
    // stderr and plain stdout only: a JSON event line can carry the agent's
    // own command output (codex aggregated_output), never its sign-in.
    earlyExit: quietEarlyExit ? `${result.stderr.slice(-4096)}\n${plainLines(result.stdout).slice(-4096)}` : null,
  });
  // A plan limit counts only from a run whose protocol and identity hold (fallback.ts moves work on it): a terminal from a
  // conflicting session, a minted id it didn't echo, or a failure on exit 0 is refused below and is never exhaustion.
  const protocolClean = envelope.protocolError === null
    && !(startSessionId !== undefined && envelope.initObserved === true && envelope.sessionId !== startSessionId)
    && sessionIdentityProblem === null
    && !(result.code === 0 && envelope.structuralTerminal?.failed === true);
  answer.add(() => store.stampTerminalClass(runId, authMode, terminalClass === "usage-exhausted" && !protocolClean ? "not-exhausted" : terminalClass));
  // What the provider said on its way out, saved for a person (provider-capture.ts). Nothing routes on it.
  if (!tools?.computerUse && terminalClass !== "auth-expired" && !result.timedOut && !result.notFound && (result.code !== 0 || envelope.structuralTerminal?.failed === true)) {
    answer.add(() => captureProviderFailure(store, { run: runId, provider: spec.provider, model: spec.model ?? null, authMode, exitCode: result.code, code: envelope.structuralTerminal?.code ?? null,
      texts: [envelope.structuralTerminal?.text, envelope.finalMessage?.slice(-1_000), result.stderr.slice(-2_000), plainLines(result.stdout).slice(-1_000)] }, new Date()));
  }
  await answer.save();
  // It named a limit: its own usage reading, not those words, says whether the work waits for the reset (claim.ts).
  if (terminalClass === "transient-throttle" && authMode === "subscription") await askLimits(spec.provider, runId);

  // Contradictory structural identity is a provider protocol failure, not
  // a session selection problem. Usage above remains recorded because the
  // process ran and spent, but no downstream handoff or repair may trust
  // either id from this envelope.
  if (envelope.protocolError !== null) {
    return {
      kind: "refused",
      reason: "provider-protocol",
      providerVersion: attested === null ? null : attested.version,
      diagnostic: envelope.protocolError,
      finalMessage: envelope.finalMessage,
      ...(envelope.acp === undefined ? {} : { acp: { ...envelope.acp, ...(acpIsolation === null ? {} : { isolation: acpIsolation }) } }),
    };
  }

  // The minted-identity proof (A5): once the harness initialized, the id
  // it announced must be the id the plane minted — anything else means
  // the session on disk is not the session on record, and repair must
  // never resume it. Usage above is already recorded: the spend happened.
  if (
    startSessionId !== undefined &&
    envelope.initObserved === true &&
    envelope.sessionId !== startSessionId
  ) {
    return {
      kind: "refused",
      reason: "provider-protocol",
      providerVersion: attested === null ? null : attested.version,
      diagnostic:
        envelope.sessionId === null
          ? "the harness initialized without announcing its session id"
          : "the harness announced a session id different from the one it was started under",
      finalMessage: envelope.finalMessage,
      ...(envelope.acp === undefined ? {} : { acp: { ...envelope.acp, ...(acpIsolation === null ? {} : { isolation: acpIsolation }) } }),
    };
  }

  // An early transport announcement, a pre-existing resume identity, and
  // the completed retained envelope must resolve to one canonical id. If
  // either side is missing or different, no handoff or warm resume may use
  // this run even though its spend remains on the record.
  if (sessionIdentityProblem !== null) {
    return {
      kind: "refused",
      reason: "provider-protocol",
      providerVersion: attested === null ? null : attested.version,
      diagnostic: sessionIdentityProblem,
      finalMessage: envelope.finalMessage,
      ...(envelope.acp === undefined ? {} : { acp: { ...envelope.acp, ...(acpIsolation === null ? {} : { isolation: acpIsolation }) } }),
    };
  }

  // A tool the harness's own policy refused (softDenial): exit 0 is the agent giving up politely, never done; on any
  // other exit the blocked tool is still what ended it, and is said as that.
  const denied = softDenial(spec.provider, envelope, result.stderr);
  if (denied !== null) {
    return {
      kind: "refused",
      reason: "tool-denied",
      providerVersion: attested === null ? null : attested.version,
      diagnostic: denied,
      finalMessage: envelope.finalMessage,
      ...(envelope.acp === undefined ? {} : { acp: { ...envelope.acp, ...(acpIsolation === null ? {} : { isolation: acpIsolation }) } }),
    };
  }

  // A Gemini event too large to read (exec.ts overflow) may have been a refused tool. Exit 0 is refused just below;
  // on any other exit the turn is unreadable too, so a repair road never takes its handoff.
  if (spec.provider === "gemini" && result.code !== 0 && envelope.structuralTerminal?.code === STREAM_OVERFLOW_CODE) {
    return {
      kind: "refused",
      reason: "provider-protocol",
      providerVersion: attested === null ? null : attested.version,
      diagnostic: "the provider wrote an event too large to read",
      finalMessage: envelope.finalMessage,
      ...(envelope.acp === undefined ? {} : { acp: { ...envelope.acp, ...(acpIsolation === null ? {} : { isolation: acpIsolation }) } }),
    };
  }

  // A provider's explicit failure terminal always wins over its process exit
  // status. Exit 0 only proves the wrapper closed cleanly; it cannot turn a
  // failed model turn into a successful build.
  if (result.code === 0 && envelope.structuralTerminal?.failed === true) {
    return {
      kind: "refused",
      reason: "provider-protocol",
      providerVersion: attested === null ? null : attested.version,
      diagnostic: "the provider reported a failed terminal despite exiting with code 0",
      finalMessage: envelope.finalMessage,
      ...(envelope.acp === undefined ? {} : { acp: { ...envelope.acp, ...(acpIsolation === null ? {} : { isolation: acpIsolation }) } }),
    };
  }

  // The terminal contract (A4): when the audit requires it, a zero exit is
  // believed ONLY with initialization observed and the structural success
  // terminal present. A missing, truncated, or error-status terminal on
  // exit 0 is the harness breaking its own protocol — never a completed
  // build, and the handoff is never ingested.
  if (
    auditOf(spec.provider).terminalContract === "required" &&
    result.code === 0 &&
    !(envelope.initObserved === true && envelope.promptConsumed === true)
  ) {
    return {
      kind: "refused",
      reason: "provider-protocol",
      providerVersion: attested === null ? null : attested.version,
      diagnostic:
        envelope.diagnostic ??
        (envelope.initObserved === true
          ? "the harness exited 0 without its success terminal — the stream ended mid-protocol"
          : "the harness exited 0 without ever initializing"),
      finalMessage: envelope.finalMessage,
      ...(envelope.acp === undefined ? {} : { acp: { ...envelope.acp, ...(acpIsolation === null ? {} : { isolation: acpIsolation }) } }),
    };
  }

  // A run that worked proves its provider's sign-in works: a sign-in pause
  // on it lifts, and its waiting tasks may start again.
  if (result.code === 0 && envelope.structuralTerminal === null && envelope.promptConsumed !== false) {
    try { providerAnswered(store, run, authMode, new Date(spawnedAt), clock()); } catch { /* the pause stays until the next proof */ }
  }

  return {
    kind: "ran",
    outcome: {
      code: result.code,
      stderr: result.stderr,
      timedOut: result.timedOut,
      notFound: result.notFound,
      sessionId: envelope.sessionId,
      finalMessage: envelope.finalMessage,
      ...(envelope.acp === undefined ? {} : { acp: { ...envelope.acp, ...(acpIsolation === null ? {} : { isolation: acpIsolation }) } }),
      structuredOutput: envelope.structuredOutput ?? null,
      ...(envelope.acp === undefined ? {} : { acp: { ...envelope.acp, ...(acpIsolation === null ? {} : { isolation: acpIsolation }) } }),
      ending: envelope.ending ?? null,
      usage: {
        tokensIn: envelope.tokensIn,
        tokensOut: envelope.tokensOut,
        costUsd,
      },
      // Gated on the run having NOTHING to show (Codex M5-M8 audit, C-8),
      // where "nothing to show" is STRUCTURAL when the transport can say so
      // (arc 1 finding 15): a retained error result carries diagnostic text
      // in finalMessage, and that prose must not read as an agent's attempt.
      // Transports without the consumption signal keep the historical
      // no-final-message rule. A nonzero exit WITH a consumed prompt is a
      // failed agent turn — the agent ran, spoke, and failed — and must be
      // classified as that, never as the harness failing to come up.
      initFailed:
        envelope.initObserved === false &&
        (envelope.promptConsumed === null
          ? envelope.finalMessage === null
          : envelope.promptConsumed === false) &&
        !result.timedOut &&
        !result.notFound,
    },
  };
}

/** The reported usage, when its kept text is whole JSON, to sit beside a cost note. */
function usageOf(raw: string | null): { usage?: unknown } {
  if (raw === null) return {};
  try { return { usage: JSON.parse(raw) as unknown }; } catch { return {}; }
}

/** What the plane recorded of a checkout's setup: its project and the setup stamped on it (null: none recorded). */
function linkedFor(store: Store, worktree: string | null): { repo: string; setupDigest: string | null } | null {
  const row = worktree === null ? null : store.getWorktree(worktree);
  return row === null ? null : { repo: row.repo, setupDigest: row.setupDigest ?? null };
}

/** Dedicated empty isolated provider home for Codex/OpenRouter reviews (`sessions: null`, zero carry-back). */
function reviewProviderHome(
  provider: "codex" | "openrouter",
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): CodexHome {
  const source = codexHomeDir(env, home);
  return isolatedCodexHome(source, undefined, { signIn: provider === "codex", sessions: null });
}

/**
 * Dedicated OS read-only fence for a detached review checkout (`FenceKind = "review"`, plan-v2 §2.3):
 * verifies the binding against Toolroll's recorded repo and review pool. The guard protects Toolroll,
 * holds the checkout, primary project and linked dependencies read-only, and leaves the network open.
 */
async function reviewFence(
  store: Store,
  provider: AgentSpec["provider"],
  keyHome: string | undefined,
  ownTools: string | null,
  reviewLaunch: ReviewLaunchOptions,
  customEvidenceRoot: string | null = null,
): Promise<{ fence: string[]; fileTools: string[]; grants: FenceGrants; gitPaths?: string[]; cache?: string; problem?: string; storageRefused?: true }> {
  try {
    const databaseFile = store.databaseFile();
    const homeDir = keyHome ?? homedir();
    const home = keyHome === undefined ? {} : { home: keyHome };
    const poolRoots = [
      reviewLaunch.poolRoot,
      ...(databaseFile === null ? [] : [join(dirname(databaseFile), "worktrees"), join(dirname(databaseFile), "review-worktrees")]),
      ...store.listWorktrees().map(record => poolRootOf(record.path, record.repo)),
    ];
    const binding = trustedWorktreeBinding(reviewLaunch.repo, reviewLaunch.checkout, poolRoots);
    const storageMethod = fenceMethod(true);
    const storage = await launchStorage(homeDir, process.env, process.platform, undefined, undefined, {
      sandboxEnforced: storageMethod === "macos-sandbox" || storageMethod === "linux-bubblewrap",
      ...(databaseFile === null ? {} : { databaseFile }),
      store,
    });
    const boundary = taskBoundary({ worktree: reviewLaunch.checkout, provider, ...home, binding, policy: 1, storage });
    const folders = runFolders(ownTools);
    const allowed = writeAllowlist({
      provider,
      home: homeDir,
      worktree: reviewLaunch.checkout,
      binding,
      launchFolder: ownTools,
      cache: null,
      readOnlyWorkspace: true,
      privateOnly: true,
    });
    const launch = fenceFor("review", {
      databaseFile,
      worktree: reviewLaunch.checkout,
      ...home,
      boundary,
      binding,
      runFolders: folders,
      poolRoots,
      storage,
      evidenceRoot: customEvidenceRoot,
      extra: allowed.deny,
      linked: linkedFor(store, reviewLaunch.checkout),
      writes: { writes: allowed.writes, readOnly: allowed.readOnly },
      readDeny: store.projectSandbox(reviewLaunch.repo).readDeny.map(one => readDenyPath(one, homeDir)),
      policy: 1,
      provider,
    });
    return {
      fence: launch.fence,
      fileTools: boundary.fileTools,
      grants: launch.fenceGrants,
      gitPaths: [binding.gitdir, join(binding.main, ".git")],
    };
  } catch (error) {
    const refused = storageRefusalOf(error);
    if (refused !== null) return { fence: [], fileTools: [], grants: NO_GRANTS, problem: refused.message, storageRefused: true };
    return { fence: [], fileTools: [], grants: NO_GRANTS, problem: error instanceof CheckoutBindingError || error instanceof ExactFileChanged ? error.message : "The review fence could not be prepared." };
  }
}

/** The paths this run's agent may not reach: the state folder around the live database (but not its own worktree),
 * ~/.toolroll (or its older name), its task boundary and other launches' private folders; what the fence gives back
 * (FenceGrants); and what only Claude's file tools refuse. */
async function runFence(store: Store, runId: number, provider: AgentSpec["provider"] | "command", keyHome: string | undefined, ownTools: string | null, writes: WritesMode = WRITES_DEFAULT, sandbox: LaunchSandbox = LEGACY_SANDBOX, skills: LaunchSkills | null = null, customEvidenceRoot: string | null = null, readOnlyWorkspace = false, extraWritable: readonly string[] = [], privateSession = false): Promise<{ fence: string[]; fileTools: string[]; grants: FenceGrants; gitPaths?: string[]; cache?: string; problem?: string; storageRefused?: true; skillsProblem?: string; geminiSeedDenies?: string[] }> {
  let skillsProblem: { skillsProblem?: string } = {};
  try {
    // A plane always has a database file; an in-memory store (a test) has nothing to fence.
    const databaseFile = store.databaseFile();
    if (databaseFile === null) return { fence: [], fileTools: [], grants: NO_GRANTS };
    const worktree = store.getRun(runId)?.worktree ?? null;
    const home = keyHome === undefined ? {} : { home: keyHome };
    const row = worktree === null ? null : store.getWorktree(worktree);
    if (worktree !== null && row === null) throw new CheckoutBindingError("The checkout's Git pointer was changed or its trusted binding could not be verified.");
    const poolRoots = [join(dirname(databaseFile), "worktrees"), ...store.listWorktrees().map(record => poolRootOf(record.path, record.repo))];
    const binding = worktree === null || row === null ? null : trustedWorktreeBinding(row.repo, worktree, poolRoots);
    // The storage check, awaited off this thread (protected-storage.ts): a privacy prompt holds up only its child.
    // Whole-root deny is allowed only when an OS sandbox enforces the read-deny list; without one, fail closed.
    const storageMethod = provider === "command"
      ? (macosFenceAvailable() ? "macos-sandbox" : linuxFenceAvailable() ? "linux-bubblewrap" : "none")
      : fenceMethod(true, provider);
    const storage = await launchStorage(keyHome ?? homedir(), process.env, process.platform, undefined, undefined, {
      sandboxEnforced: storageMethod === "macos-sandbox" || storageMethod === "linux-bubblewrap",
      databaseFile,
      store,
    });
    const boundary = worktree === null ? null : taskBoundary({ worktree, provider, ...home, binding, policy: sandbox.policy, storage });
    const baseFolders = runFolders(ownTools);
    const folders = extraWritable.length === 0 ? baseFolders : { ...baseFolders, alsoOwn: [...extraWritable] };
    // The skills this launch was told about, rechecked after the storage check, right before the fence is made: their
    // folder denied wherever it is, and exactly this launch's files read back, or none of them.
    const granted = skillsGrant(provider === "command" ? null : skills);
    if (granted.problem !== null) skillsProblem = { skillsProblem: granted.problem };
    const evidenceDeny = customEvidenceRoot ?? skills?.root ?? null;
    // A build with a checkout writes only its workspace unless its approval said anywhere (arc 2): its checkout and
    // Git data, its launch folder, its checkout-specific isolated caches and the provider state its CLI must write.
    // Under readOnlyWorkspace (investigate mode), writes are ALWAYS narrowed to the read-only allowlist (never anywhere).
    const cacheHome = keyHome ?? homedir();
    const checkoutCache = worktree === null || row === null || readOnlyWorkspace
      ? null
      : checkoutBuildCacheFolder(row.repo, worktree, cacheHome);
    if (checkoutCache !== null && row !== null && (writes === "workspace" || process.platform !== "win32")) {
      const depsRoot = databaseFile !== "" && databaseFile !== ":memory:" ? sharedDepsRoot(databaseFile) : null;
      seedCheckoutCache(depsRoot === null ? "" : sharedRepoCacheDir(depsRoot, row.repo), checkoutCache);
    }
    const allowed = worktree === null || row === null || (!readOnlyWorkspace && writes !== "workspace") ? null
      : writeAllowlist({
          provider,
          home: cacheHome,
          worktree,
          binding,
          launchFolder: ownTools,
          cache: checkoutCache,
          readOnlyWorkspace,
          privateSession,
          extraWritable,
        });
    // The shared install is granted only as the plane linked it: this checkout's project and stamped setup.
    // Every plane checkout pool is denied around this one: the plane's own beside the database, and the one this
    // checkout was recorded in (a --pool elsewhere), so another project's worktree, present at launch, is out of reach. Native wrappers also cover later creations.
    const readDeny = [...new Set([...sandbox.readDeny, ...(row === null ? [] : store.projectSandbox(row.repo).readDeny)])].map(one => readDenyPath(one, cacheHome));
    const launch = fenceFor(provider === "command" ? "command" : "build", { databaseFile, worktree, ...home, boundary, binding, runFolders: folders, poolRoots, storage,
      evidenceRoot: evidenceDeny, readOnlyCheckout: readOnlyWorkspace,
      extra: [...allowed?.deny ?? [], ...granted.deny], linked: linkedFor(store, worktree), writes: allowed === null ? null : { writes: allowed.writes, readOnly: allowed.readOnly }, policy: sandbox.policy, provider,
      // This launch's code map file: exactly that file, read-only, inside the denied state folder. Commands don't get it.
      ...(provider === "command" ? {} : { exactFile: deliveredFile(store, runId), exactFiles: granted.files, exactDigests: granted.digests, exactFolders: granted.folders }),
      // The sealed read denies, and whatever the project lists now too (adding a deny only narrows).
      readDeny, machLookup: sandbox.machLookup });
    // Only Toolroll seeds the private copy. Preserve explicit denies even when they coincide with the
    // automatic home deny, including an alias of that folder. The child's fence stays intact.
    let geminiSeedDenies: string[] | undefined;
    if (provider === "gemini") {
      const source = join(realpathSync(cacheHome), ".gemini");
      const explicit = [...readDeny, ...granted.deny, ...(evidenceDeny === null ? [] : [evidenceDeny])];
      geminiSeedDenies = [...launch.fence.filter(path => path !== source), ...storage.denies, ...explicit,
        ...explicit.filter(path => existsSync(path)).map(path => realpathSync(path))];
    }
    return {
      ...(geminiSeedDenies === undefined ? {} : { geminiSeedDenies }),
      fence: launch.fence,
      fileTools: boundary?.fileTools ?? [],
      grants: launch.fenceGrants,
      // The checkout's own Git data (a sign-ins check's network keeps it reachable).
      gitPaths: binding === null ? [] : [binding.gitdir, join(binding.main, ".git")],
      ...(checkoutCache === null || (allowed === null && process.platform === "win32") ? {} : { cache: checkoutCache }),
      ...skillsProblem,
    };
  } catch (error) {
    // The storage check's own words: what didn't finish, and which program macOS may need to allow.
    const refused = storageRefusalOf(error);
    if (refused !== null) return { fence: [], fileTools: [], grants: NO_GRANTS, problem: refused.message, storageRefused: true };
    return { fence: [], fileTools: [], grants: NO_GRANTS, problem: error instanceof CheckoutBindingError || error instanceof ExactFileChanged ? error.message : "The build fence could not be prepared." };
  }
}

function guardFailure(message = GUARD_REFUSAL) {
  return { code: 1, stdout: "", stderr: message + "\n", timedOut: false, notFound: false };
}

/** The checkout a check runs in, proven to be its project's own in one of the worktree pools; null without a database file. */
function checkBinding(store: Store, repo: string, checkout: string): WorktreeBinding | null {
  const databaseFile = store.databaseFile();
  return databaseFile ? trustedWorktreeBinding(repo, checkout, [join(dirname(databaseFile), "worktrees"), ...store.listWorktrees().map(row => poolRootOf(row.path, row.repo))]) : null;
}

async function guardedCheck(store: Store, own: string, repo: string, checkout: string, runs: readonly number[], evidenceRoot: string | null,
  file: string, args: readonly string[], options: RunOptions) {
  const databaseFile = store.databaseFile();
  if (!databaseFile) return guardFailure();
  const bound = () => checkBinding(store, repo, checkout)!;
  const resources = readVerifiedCheckoutResources(checkout), db = resources === null ? null : trustedCheckoutDbDir(resources);
  const checkoutDb = db === null ? [] : [db];
  let git: string;
  try { git = join(bound().main, ".git"); } catch { return guardFailure(); }
  const cache = checkoutBuildCacheFolder(repo, checkout);
  seedCheckoutCache(sharedRepoCacheDir(sharedDepsRoot(databaseFile), repo), cache);
  stampLaunch(store, runs, unfencedStamp());
  return runCommand(file, args, {
    ...options, env: { ...buildCacheEnv(cache), ...options.env }, processGroup: true, confinement: "required",
    guard: { databaseFile, checkout, evidenceRoot, git, primary: bound().main, cache, session: childDatabaseFolder(options.env), runFolders: { ...runFolders(own), alsoOwn: checkoutDb },
      inputs: fenceGrants({ databaseFile, worktree: checkout, linked: linkedFor(store, checkout) }).readable.map(path => dirname(path)) },
    beforeSpawn: names => {
      try { bound(); } catch { return false; }
      return options.beforeSpawn?.(names) ?? true;
    },
    omitEnv: [...options.omitEnv ?? [], ...guardedCheckOmits()],
  });
}

/** Sign-ins kept in the environment, which no check gets. */
const guardedCheckOmits = () => [...ALL_CREDENTIAL_ENV, ...TELEGRAM_TOKEN_ENVS, ...leadTokenEnvNames(process.env)];

/**
 * A build's setup and check commands, run in its fence (arc 2): the same denies as its agent's (Toolroll's state,
 * credentials, other projects and runs), its write allowlist when its approval sealed one (its checkout and Git data,
 * its project's caches, and a temp folder of the command's own), and its package managers pointed at those caches.
 * Their network stays as it was. A machine without an OS fence runs them as before; a fence that can't be prepared
 * (a checkout whose binding no longer proves) runs nothing.
 */
export function fencedCommands(store: Store, runId: number, writes: WritesMode, inner: Runner, available: () => boolean = () => macosFenceAvailable() || linuxFenceAvailable(),
  access: CheckAccess = CHECK_ACCESS_DEFAULT, network?: NetworkProfile, sandbox: LaunchSandbox = LEGACY_SANDBOX, customEvidenceRoot: string | null = null, ownSandbox: () => boolean = () => false): Runner {
  // An injected runner (tests) starts no real command, as an injected agent starts no real agent (invokeAgent).
  const execute: Runner = inner !== runCommand ? inner : async (file, args, options) => {
    const attempt = store.getRun(runId);
    const renewal = attempt && store.renewLaunchAccess(attempt.taskRef, new Date());
    if (renewal) return guardFailure(renewal);
    const checkout = attempt?.worktree ?? null;
    const checkoutResources = checkout === null ? null : readVerifiedCheckoutResources(checkout);
    const checkoutEnv = checkoutResources === null ? {} : checkoutResourceEnv(checkoutResources);
    const checkoutDbDir = checkoutResources === null ? null : trustedCheckoutDbDir(checkoutResources);
    if (!available()) {
      if (process.platform !== "win32" || !store.unfencedAgentsAllowed()) return guardFailure();
      store.stampRunCheckAccess(runId, "unsandboxed");
      stampLaunch(store, [runId], unfencedStamp());
      return inner(file, args, { ...options, env: { ...checkoutEnv, ...options?.env } });
    }
    const localMode = localModeOn(store);
    const unsandboxed = access === "unsandboxed" && !localMode;
    const own = realpathSync(mkdtempSync(join(checkLaunchRoot(), "so-cmd-")));
    try {
      const temp = join(own, "tmp");
      mkdirSync(temp, { mode: 0o700 });
      // Full computer access still excludes Toolroll itself.
      if (unsandboxed) {
        const repo = checkout === null ? null : store.getWorktree(checkout)?.repo;
        if (!repo || !checkout) return guardFailure();
        // Asked again right before the launch (scope.ts passkeyDeployCheckOf).
        if (ownSandbox()) {
          const bound = () => { try { return checkBinding(store, repo, checkout) !== null; } catch { return false; } };
          if (!bound()) return guardFailure();
          stampLaunch(store, [runId], unfencedStamp());
          return await inner(file, args, { ...options, beforeSpawn: names => bound() && (options?.beforeSpawn?.(names) ?? true), env: { ...checkoutEnv, ...options?.env, ...tempEnv(temp) }, omitEnv: [...options?.omitEnv ?? [], ...guardedCheckOmits()] });
        }
        return await guardedCheck(store, own, repo, checkout, [runId], customEvidenceRoot, file, args,
          { ...options, env: { ...checkoutEnv, ...options?.env, ...tempEnv(temp) } });
      }
      const fenced = await runFence(store, runId, "command", undefined, own, writes, sandbox, null, customEvidenceRoot, false, checkoutDbDir === null ? [] : [checkoutDbDir]);
      if (fenced.problem !== undefined) return { code: 1, stdout: "", stderr: `${fenced.problem}\n`, timedOut: false, notFound: false };
      if (fenced.fence.length === 0) return guardFailure();
      // A self-hosted check's own database (child-database.ts) is the command's to write too.
      const database = options?.env?.["TOOLROLL_DB"];
      const checkData = database === undefined || fenced.grants.writes === undefined ? null : grantFolder(dirname(database), false);
      const sealed: FenceGrants = checkData === null ? fenced.grants : { ...fenced.grants, writes: { ...fenced.grants.writes!, subpaths: [...fenced.grants.writes!.subpaths, checkData] } };
      if (sealed.guard) sealed.guard = { ...sealed.guard, session: [...(sealed.guard.session ?? []), ...childDatabaseFolder(options?.env)] };
      const grants = ownerMode(store) === "fast" ? ownToolsInFastMode(sealed) : sealed;
      const signIns = access !== "sign-ins" ? null : checkout === null ? { problem: "The check's checkout is unknown, so its sign-ins can't be granted." }
        : network === undefined ? { problem: "A check with sign-ins has no network sealed for it, so nothing ran." }
        : await signInsLaunch(temp, checkout, network);
      if (signIns !== null && "problem" in signIns) return { code: 1, stdout: "", stderr: `${signIns.problem}\n`, timedOut: false, notFound: false };
      try {
        // Each sign-in file looked at again right before the launch: one no longer itself isn't granted.
        // Never the keychain: the sign-ins kept there come in the environment, read outside (keychainSignIns).
        // In fast mode (owner decision 7), sandboxed checks still get the owner's GitHub sign-ins (gh keyring token,
        // gh/git credential files, macOS trustd) while Toolroll's state and lead tokens stay fenced/stripped.
        const fastGh = signIns === null && ownerMode(store) === "fast"
          ? {
            grants: githubSignInGrants(homedir(), process.platform),
            env: fastGithubEnv({ ...process.env, ...options?.env }),
          }
          : null;
        const given: FenceGrants = signIns !== null
          ? { ...grants, signIns: { ...signIns.grants, read: signIns.grants.read.filter(path => signInIsItself(realpathSync(homedir()), path)) }, network: signIns.network }
          : fastGh !== null
            ? { ...grants, signIns: { ...fastGh.grants, read: fastGh.grants.read.filter(path => signInIsItself(realpathSync(homedir()), path)) } }
            : grants;
        stampLaunch(store, [runId], fencedStamp(signIns === null ? "sandboxed" : "sign-ins", fenced.fence, given, signIns === null ? undefined : network));
        return await inner(file, args, {
          ...options,
          fence: fenced.fence,
          fenceGrants: given,
          confinement: "required",
          env: withoutLeadTokenEnv({ ...checkoutEnv, ...options?.env, ...tempEnv(temp), ...(fenced.cache === undefined ? {} : buildCacheEnv(fenced.cache)), ...signIns?.env, ...fastGh?.env }),
          ...(signIns === null ? {} : { omitEnv: [...(options?.omitEnv ?? []), ...SIGN_INS_OMITTED_ENV] }),
        });
      } finally {
        await signIns?.close();
      }
    } finally {
      rmSync(own, { recursive: true, force: true });
    }
  };
  return async (file, args, options) => {
    const result = await execute(file, args, options);
    // The initial setup has a one-line diagnostic. Verification and later installs keep their full check logs.
    if ((!result.timedOut && result.code === 0) || options?.cwd === undefined ||
        options.env?.["TOOLROLL_TASK_BASE"] !== undefined || store.getRun(runId)?.providerStartedAt !== null) return result;
    const checkout = store.getWorktree(options.cwd);
    if (!checkout || store.liveWorktreeSetup(checkout.repo)?.command !== args.at(-1)) return result;
    // Blank credentials before splitting: a value can start on the line after its name.
    const { redactSecretAssignments } = await import("./builder.js");
    const lines = redactSecretAssignments(stripVTControlCharacters(result.stderr)).split(/[\r\n]/);
    const last = lines.reverse().find(line => line.trim() !== "" &&
      !/^\s*npm\s+(?:warn|notice)\b/i.test(line) &&
      !/^\s*npm (?:error|ERR!) A complete log of this run/i.test(line));
    return { ...result, stderr: last?.trim() ?? "" };
  };
}

/**
 * A project's checks run in a checkout of a result's commit made for them (result-follow-ups.ts, batch-checks.ts), in
 * the same fence as a build's commands: Toolroll's state, credentials, other projects and runs denied; under the
 * project's writes setting, only that checkout, its Git data, its own temp folder, the project's caches and its check
 * database writable. A command without protection cannot run.
 */
export function fencedCheckoutCommands(store: Store, repo: string, checkout: string, inner: Runner, available: () => boolean = () => macosFenceAvailable() || linuxFenceAvailable(),
  access: CheckAccess = CHECK_ACCESS_DEFAULT, network?: NetworkProfile, sandbox: LaunchSandbox = LEGACY_SANDBOX, stampRuns: readonly number[] = [], customEvidenceRoot: string | null = null, beforeLaunch?: () => void): Runner {
  if (inner !== runCommand) return beforeLaunch === undefined ? inner : (file, args, options) => { beforeLaunch(); return inner(file, args, options); };
  return async (file, args, options) => {
    beforeLaunch?.();
    for (const id of stampRuns) {
      const attempt = store.getRun(id);
      const renewal = attempt && store.renewLaunchAccess(attempt.taskRef, new Date());
      if (renewal) return guardFailure(renewal);
    }
    if (!available()) {
      if (process.platform !== "win32" || !store.unfencedAgentsAllowed()) return guardFailure();
      beforeLaunch?.();
      stampLaunch(store, stampRuns, unfencedStamp());
      return inner(file, args, options);
    }
    const databaseFile = store.databaseFile();
    if (databaseFile === null) return guardFailure();
    const localMode = localModeOn(store);
    const unsandboxed = access === "unsandboxed" && !localMode;
    const own = realpathSync(mkdtempSync(join(checkLaunchRoot(), "so-cmd-")));
    try {
      const temp = join(own, "tmp");
      mkdirSync(temp, { mode: 0o700 });
      const checkoutResources = readVerifiedCheckoutResources(checkout);
      const checkoutEnv = checkoutResources === null ? {} : checkoutResourceEnv(checkoutResources);
      const checkoutDbDir = checkoutResources === null ? null : trustedCheckoutDbDir(checkoutResources);
      // Full computer access still excludes Toolroll itself.
      if (unsandboxed) {
        beforeLaunch?.();
        return await guardedCheck(store, own, repo, checkout, stampRuns, customEvidenceRoot, file, args,
          { ...options, env: { ...checkoutEnv, ...options?.env, ...tempEnv(temp) } });
      }
      let binding: WorktreeBinding;
      try { binding = trustedWorktreeBinding(repo, checkout); } catch {
        return { code: 1, stdout: "", stderr: "The check's checkout couldn't be bound to its project, so nothing ran.\n", timedOut: false, notFound: false };
      }
      const poolRoots = [join(dirname(databaseFile), "worktrees"), ...store.listWorktrees().map(record => poolRootOf(record.path, record.repo))];
      let storage: ProtectedStorage;
      try {
        storage = await launchStorage(homedir(), process.env, process.platform, undefined, undefined, {
          sandboxEnforced: true,
          databaseFile,
          store,
        });
      } catch (error) {
        return { code: 1, stdout: "", stderr: `${storageRefusalOf(error)?.message ?? "The check's fence could not be prepared, so nothing ran."}\n`, timedOut: false, notFound: false };
      }
      const boundary = taskBoundary({ worktree: checkout, provider: "command", binding, policy: sandbox.policy, storage });
      const baseFolders = runFolders(own);
      const folders = checkoutDbDir === null ? baseFolders : { ...baseFolders, alsoOwn: [checkoutDbDir] };
      const cache = checkoutBuildCacheFolder(repo, checkout, homedir());
      const workspaceWrites = store.projectWrites(repo) === "workspace";
      if (workspaceWrites || process.platform !== "win32") {
        const depsRoot = databaseFile !== "" && databaseFile !== ":memory:" ? sharedDepsRoot(databaseFile) : null;
        seedCheckoutCache(depsRoot === null ? "" : sharedRepoCacheDir(depsRoot, repo), cache);
      }
      const allowed = !workspaceWrites ? null : writeAllowlist({ provider: "command", home: homedir(), worktree: checkout, binding, launchFolder: own, cache, extraWritable: checkoutDbDir === null ? [] : [checkoutDbDir] });
      const database = options?.env?.["TOOLROLL_DB"];
      const checkData = allowed === null || database === undefined ? null : grantFolder(dirname(database), false);
      const launch = fenceFor("check", { databaseFile, worktree: checkout, boundary, binding, runFolders: folders, poolRoots, storage, evidenceRoot: customEvidenceRoot, extra: allowed?.deny ?? [], linked: linkedFor(store, checkout),
        readDeny: sandbox.readDeny.map(one => readDenyPath(one, homedir())), machLookup: sandbox.machLookup, policy: sandbox.policy,
        writes: allowed === null ? null : { writes: { ...allowed.writes, subpaths: [...allowed.writes.subpaths, ...(checkData === null ? [] : [checkData])] }, readOnly: allowed.readOnly } });
      if (launch.fenceGrants.guard) launch.fenceGrants.guard.session = [...(launch.fenceGrants.guard.session ?? []), ...childDatabaseFolder(options?.env)];
      const grants = ownerMode(store) === "fast" ? ownToolsInFastMode(launch.fenceGrants) : launch.fenceGrants;
      // With sign-ins, under the network its caller proved for it (the narrowest of its results' sealed check networks and
      // the project's current one): none given, nothing runs.
      const signIns = access !== "sign-ins" ? null : network === undefined ? { problem: "A check with sign-ins has no network sealed for it, so nothing ran." }
        : await signInsLaunch(temp, checkout, network);
      if (signIns !== null && "problem" in signIns) return { code: 1, stdout: "", stderr: `${signIns.problem}\n`, timedOut: false, notFound: false };
      try {
        // Each sign-in file looked at again right before the launch: one no longer itself isn't granted.
        // Never the keychain: the sign-ins kept there come in the environment, read outside (keychainSignIns).
        const fastGh = signIns === null && ownerMode(store) === "fast"
          ? {
            grants: githubSignInGrants(homedir(), process.platform),
            env: fastGithubEnv({ ...process.env, ...options?.env }),
          }
          : null;
        const given: FenceGrants = signIns !== null
          ? { ...grants, signIns: { ...signIns.grants, read: signIns.grants.read.filter(path => signInIsItself(realpathSync(homedir()), path)) }, network: signIns.network }
          : fastGh !== null
            ? { ...grants, signIns: { ...fastGh.grants, read: fastGh.grants.read.filter(path => signInIsItself(realpathSync(homedir()), path)) } }
            : grants;
        beforeLaunch?.();
        stampLaunch(store, stampRuns, fencedStamp(signIns === null ? "sandboxed" : "sign-ins", launch.fence, given, signIns === null ? undefined : network));
        return await inner(file, args, {
          ...options,
          fence: launch.fence,
          fenceGrants: given,
          confinement: launch.confinement,
          env: withoutLeadTokenEnv({ ...checkoutEnv, ...options?.env, ...tempEnv(temp), ...(allowed === null && process.platform === "win32" ? {} : buildCacheEnv(cache)), ...signIns?.env, ...fastGh?.env }),
          ...(signIns === null ? {} : { omitEnv: [...(options?.omitEnv ?? []), ...SIGN_INS_OMITTED_ENV] }),
        });
      } finally {
        await signIns?.close();
      }
    } finally {
      rmSync(own, { recursive: true, force: true });
    }
  };
}

export type ReviewCheckRunnerOptions = {
  store: Store;
  repo: string;
  checkout: string;
  poolRoot: string;
  evidenceRoot?: string | null;
  setupPolicy?: "none" | "readonly-deps";
  available?: () => boolean;
  /** Revalidated synchronously immediately before spawn (after async fence preparation) and on transient spawn retries. */
  beforeSpawn?: () => boolean;
  /** Optional test seam invoked after async fence preparation and immediately before `beforeSpawn` revalidation. */
  beforeSpawnRevalidate?: () => Promise<void> | void;
};

/** Only the approved checkout, with a fresh home and no inherited credentials. */
export function fencedReviewCheckRunner(config: ReviewCheckRunnerOptions): Runner {
  const { store, checkout, repo, poolRoot } = config;
  return async (file, args, options) => {
    const databaseFile = store.databaseFile();
    if (!databaseFile || !(config.available?.() ?? (macosFenceAvailable() || linuxFenceAvailable()))) return guardFailure();
    const own = realpathSync(mkdtempSync(join(checkLaunchRoot(), "so-cmd-review-")));
    const revoked = () => guardFailure("Review check approval was revoked or changed before spawn, so nothing ran.");
    try {
      const roots = [poolRoot, join(dirname(databaseFile), "review-worktrees"), join(dirname(databaseFile), "worktrees")];
      const binding = trustedWorktreeBinding(repo, checkout, roots);
      const inputs = config.setupPolicy === "readonly-deps"
        ? fenceGrants({ databaseFile, worktree: checkout, linked: linkedFor(store, checkout) }).readable : [];
      await config.beforeSpawnRevalidate?.();
      if (config.beforeSpawn?.() === false) return revoked();
      let lapsed = false;
      const result = await runCommand(file, args, {
        cwd: checkout, processGroup: true, confinement: "required",
        ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
        guard: { databaseFile, alone: true, checkout, readOnly: checkout, primary: binding.main, evidenceRoot: config.evidenceRoot ?? null,
          inputs: [join(binding.main, ".git"), ...inputs], runFolders: runFolders(own) },
        envAllowlist: ["PATH", "LANG", "LC_ALL", "TZ"],
        env: { HOME: own, XDG_CONFIG_HOME: own, TOOLROLL_DB: join(own, "orders.db"), ...tempEnv(own), npm_config_cache: join(own, "npm-cache"),
          GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" },
        beforeSpawn: names => {
          const current = trustedWorktreeBinding(repo, checkout, roots);
          if (current.main !== binding.main || current.gitdir !== binding.gitdir || config.beforeSpawn?.() === false) {
            lapsed = true;
            return false;
          }
          return options?.beforeSpawn?.(names) ?? true;
        },
      });
      return lapsed ? revoked() : result;
    } catch { return guardFailure(); }
    finally { rmSync(own, { recursive: true, force: true }); }
  };
}

/** What a build writes that a tool server must never run from: its checkout and its project's caches. A checkout with
 * no record never gets this far: its fence refuses the launch (runFence) before any tool server can start. */
function toolUntrusted(store: Store, workspace: string, keyHome: string | undefined): string[] {
  const row = store.getWorktree(workspace);
  return [workspace, ...(row === null ? [] : [buildCacheFolder(row.repo, keyHome ?? homedir())])];
}

/** The operator's own model choices a build routed with no model keeps (provider-home.ts). */
function inheritedDefaults(provider: AgentSpec["provider"], env: Readonly<Record<string, string | undefined>>, home: string): ProviderDefaults | undefined {
  if (provider === "claude") return claudeDefaults(claudeConfigDir(env, home));
  if (provider === "codex") return codexDefaults(codexHomeDir(env, home));
  return undefined;
}

/** The outer boundary applies to the harness itself, including Codex on Linux. */
function fenceLaunch(fence: readonly string[], provider?: AgentSpec["provider"]): { wrap: readonly string[]; method: FenceMethod } {
  const method = fenceMethod(fence.length > 0, provider);
  return { wrap: method === "macos-sandbox" || method === "linux-bubblewrap" ? fence : [], method };
}

function fenceMethod(fenced: boolean, provider?: AgentSpec["provider"]): FenceMethod {
  if (!fenced) return "none";
  if (process.platform === "win32") {
    if (provider === "codex" || provider === "openrouter") return "codex-profile";
    return provider === "claude" ? "claude-rules" : "none";
  }
  if (macosFenceAvailable()) return "macos-sandbox";
  if (linuxFenceAvailable()) return "linux-bubblewrap";
  return "none";
}

/** One launch's tools, or — when they cannot be prepared — the same isolation with none, never the operator's global servers. */
async function runTools(store: Store, runId: number, spec: AgentSpec, phase: string, keyHome: string | undefined, clock: () => Date, readOnly: Readonly<Record<string, readonly string[]>> | undefined, withheld: Readonly<Record<string, string>> | undefined, containment: ToolContainment, broker: BrokerOptions): Promise<ToolLaunchArgs | { refused: string }> {
  try {
    return await prepareRunTools(store, runId, spec.provider, { phase, clock, ...(keyHome === undefined ? {} : { home: keyHome }), now: clock(), containment, ...(readOnly === undefined ? {} : { readOnly }), ...(withheld === undefined ? {} : { withheld }), broker });
  } catch (error) {
    // Sign-ins made for this run couldn't all be kept (and were revoked): it doesn't start.
    if (error instanceof RunSignInError) return { refused: error.message };
    return noToolsArgs(spec.provider);
  }
}

/** The lines of a harness's stdout that are not JSON events. */
function plainLines(stdout: string): string {
  return stdout.split("\n").filter(line => !line.trimStart().startsWith("{")).join("\n");
}

/** What a `sign-ins` check never inherits: a caller's choice of Claude's config folder (Claude's keychain sign-in is
 * keyed to its default one; check-access.ts). gh's and Codex's are set to the granted ones instead. */
const SIGN_INS_OMITTED_ENV: readonly string[] = ["CLAUDE_CONFIG_DIR"];


/**
 * A `sign-ins` check's launch (check-access.ts, sandbox parity C10): its exact sign-in files, read by the check itself
 * through its sandbox (agent-fence.ts signInGrants: nothing privileged reads or copies one), its own transcript folder
 * and Codex's session and log folders; Codex, gh and XDG pointed at the real folders; and the network the check runs
 * under: open, or its allowlist through a proxy of its own (on Linux, relayed in by the sandbox runtime). Nothing about it is
 * started unless all of it is.
 */
/**
 * macOS: the sign-ins a check with sign-ins needs that live in the keychain, not in files: Claude Code's
 * ("Claude Code-credentials", its current access token as CLAUDE_CODE_OAUTH_TOKEN) and gh's ("gh:github.com", as
 * GH_TOKEN). Read here, by Toolroll, outside the sandbox, and handed to the check in its environment, so the check never
 * reaches securityd (sandbox-runtime.ts SEATBELT_NO_KEYCHAIN) and nothing else in the keychain. The check can't renew
 * Claude's token: one that has expired fails its sign-in. A value that isn't a plain token is left out.
 */
const KEYCHAIN_SIGN_INS: readonly { service: string; env: string; token(secret: string): string | null }[] = [
  { service: "Claude Code-credentials", env: "CLAUDE_CODE_OAUTH_TOKEN", token: secret => {
    try { const token = (JSON.parse(secret) as { claudeAiOauth?: { accessToken?: unknown } }).claudeAiOauth?.accessToken; return typeof token === "string" ? token : null; } catch { return null; }
  } },
  // go-keyring (gh's) may keep it base64-encoded behind a prefix.
  { service: "gh:github.com", env: "GH_TOKEN", token: secret => secret.startsWith("go-keyring-base64:") ? Buffer.from(secret.slice("go-keyring-base64:".length), "base64").toString("utf8") : secret },
];
const PLAIN_TOKEN = /^[A-Za-z0-9._~+/=-]{8,4096}$/;

/** One keychain item's secret by its service, read with the system's `security` (null: none, or it can't be read). A
 * keychain file may be named (tests: a throwaway one); never the item's value in an argument. */
export function readKeychainSecret(service: string, keychain?: string): string | null {
  const read = spawnSync("/usr/bin/security", ["find-generic-password", "-s", service, "-w", ...keychain === undefined ? [] : [keychain]],
    { encoding: "utf8", timeout: 10_000, env: { PATH: "/usr/bin:/bin", HOME: homedir() }, stdio: ["ignore", "pipe", "ignore"] });
  return read.status === 0 && typeof read.stdout === "string" ? read.stdout.replace(/\n$/, "") : null;
}

/** Non-blocking keychain lookup bounded by `timeoutMs` and an optional Stop signal so slow keychain reads never freeze the event loop. */
async function readKeychainSecretAsync(
  service: string,
  options: { keychain?: string; timeoutMs?: number; signal?: AbortSignal; binary?: string } = {},
): Promise<string | null> {
  if (options.signal?.aborted === true) return null;
  const rawTimeout = options.timeoutMs ?? 10_000;
  if (rawTimeout <= 0) return null;
  const timeoutMs = Math.min(10_000, Math.max(1, rawTimeout));
  const args = [
    "find-generic-password",
    "-s",
    service,
    "-w",
    ...(options.keychain === undefined ? [] : [options.keychain]),
  ];
  return await new Promise<string | null>(resolve => {
    let settled = false;
    let stdout = "";
    let child: ReturnType<typeof spawnChild> | undefined;
    // oxlint-disable-next-line prefer-const -- finish() reads it, and Stop can call finish() before it is set
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (value: string | null): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const stopChild = (): void => {
      try { child?.stdout?.destroy(); } catch { /* stream already closed */ }
      try { child?.kill("SIGKILL"); } catch { /* process already exited */ }
      finish(null);
    };
    const onAbort = (): void => stopChild();
    timer = setTimeout(stopChild, timeoutMs);
    timer.unref?.();
    try {
      child = spawnChild(options.binary ?? "/usr/bin/security", args, {
        env: { PATH: "/usr/bin:/bin", HOME: homedir() },
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      finish(null);
      return;
    }
    if (options.signal !== undefined) {
      if (options.signal.aborted) {
        stopChild();
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < 64 * 1024) stdout += chunk;
    });
    child.once("error", () => finish(null));
    child.once("close", (code, sig) => {
      if (code === 0 && sig === null && !settled) {
        finish(stdout.replace(/\n$/, ""));
      } else {
        finish(null);
      }
    });
  });
}

async function settleSecretRead<T>(
  read: () => T | null | Promise<T | null>,
  options: { timeoutMs?: number; signal?: AbortSignal },
): Promise<T | null> {
  if (options.signal?.aborted === true) return null;
  if (options.timeoutMs !== undefined && options.timeoutMs <= 0) return null;
  return await new Promise<T | null>(resolve => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (value: T | null): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = (): void => finish(null);
    if (options.signal !== undefined) {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
    if (options.timeoutMs !== undefined) {
      timer = setTimeout(() => finish(null), Math.max(1, options.timeoutMs));
      timer.unref?.();
    }
    Promise.resolve()
      .then(() => read())
      .then(
        value => finish(value),
        () => finish(null),
      );
  });
}

/**
 * Claude Code's current access token for a sandboxed launch that reaches neither the keychain nor the home folder (the
 * Lead's web search or a read-only task): read asynchronously here, outside the sandbox, from where Claude keeps it (the keychain on a Mac,
 * its credentials file elsewhere), under the caller's deadline and Stop signal. The launch gets no refresh token, so it
 * can never renew the sign-in and lose it. Null when there is none, or when it has expired.
 */
export async function claudeAccessToken(
  now: Date,
  options: ClaudeTokenOptions = {},
): Promise<string | null> {
  const { store } = options;
  if ((store?.handle as { isTransaction?: boolean } | undefined)?.isTransaction) throw new Error("Claude sign-in requires a separate read.");
  const deadline = AbortSignal.timeout(Math.min(CLAUDE_RENEWAL_MS, Math.max(1, options.timeoutMs ?? CLAUDE_RENEWAL_MS)));
  const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
  const generation = (options.platform ?? process.platform) === "darwin" ? store?.serviceCursor(RENEWAL_KEY) ?? 0 : 0;
  const start = performance.now();
  const clock = options.clock ?? (() => new Date(now.getTime() + performance.now() - start));
  return readClaudeToken({ ...options, clock, signal }, generation);
}

type ClaudeTokenOptions = {
  platform?: NodeJS.Platform;
  home?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  binary?: string;
  store?: Store;
  clock?: () => Date;
  onRefused?: () => void;
  renew?: (signal: AbortSignal, args: readonly string[]) => Promise<void | ExecResult>;
  read?: (service: string, readOpts?: { timeoutMs?: number; signal?: AbortSignal }) => string | null | Promise<string | null>;
};

/** Set only in a scripted journey's own processes (scripts/fixtures/claude-sign-in.mjs). */
const STAND_IN_SIGN_IN = Symbol.for("toolroll.test.claude-sign-in");
const RENEWAL_KEY = "renew:claude:subscription";
const RENEWAL_COOLDOWN_MS = 60_000;
type TokenRead = ClaudeTokenOptions & { signal: AbortSignal; clock: () => Date };

// Odd generations reserve the request across workers. Only the caller that received a refusal can report one.
// A caller's Stop ends its wait, never the shared request or its cooldown.
async function requestRenewal({ store, signal, renew, clock }: TokenRead, generation: number): Promise<boolean> {
  if (!store || signal.aborted) return false;
  const claim = store.transact(() => {
    const row = store.handle.prepare("SELECT value, updated_at FROM service_cursor WHERE key = ?").get(RENEWAL_KEY);
    const current = Number(row?.["value"] ?? 0);
    if (current !== generation) return null;
    const now = clock();
    const age = now.getTime() - Date.parse(String(row?.["updated_at"]));
    if (row && age < (current % 2 ? CLAUDE_RENEWAL_MS + 5_000 : RENEWAL_COOLDOWN_MS)) return null;
    const next = current + (current % 2 ? 2 : 1);
    store.setServiceCursor(RENEWAL_KEY, next, now);
    return next;
  });
  if (claim === null) {
    while (store.serviceCursor(RENEWAL_KEY) % 2) await delay(100, undefined, { signal });
    return false;
  }
  try {
    return await renewClaudeLogin(AbortSignal.timeout(CLAUDE_RENEWAL_MS), store, renew);
  } finally {
    await retryWriteOnBusy(store, () => store.handle.prepare(
      "UPDATE service_cursor SET value = value + 1, updated_at = ? WHERE key = ? AND value = ?"
    ).run(clock().toISOString(), RENEWAL_KEY, claim));
  }
}

async function readClaudeToken(options: TokenRead, generation?: number): Promise<string | null> {
  if (options.signal?.aborted === true) return null;
  if (options.timeoutMs !== undefined && options.timeoutMs <= 0) return null;
  const keychain = (options.platform ?? process.platform) === "darwin";
  if (options.read === undefined && options.binary === undefined && process.env["TOOLROLL_SECRET_STORE"] === "files") {
    const standIn = (globalThis as Record<symbol, unknown>)[STAND_IN_SIGN_IN];
    return typeof standIn === "string" ? readClaudeToken({ ...options, read: () => standIn }) : null;
  }
  const entry = KEYCHAIN_SIGN_INS.find(one => one.env === "CLAUDE_CODE_OAUTH_TOKEN")!;
  const readOpts = {
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };
  let secret: string | null = null;
  try {
    secret = await settleSecretRead(
      () =>
        options.read !== undefined
          ? options.read(entry.service, readOpts)
          : keychain || options.binary !== undefined
            ? readKeychainSecretAsync(entry.service, { ...readOpts, ...(options.binary === undefined ? {} : { binary: options.binary }) })
            : readFile(join(options.home ?? homedir(), ".claude", ".credentials.json"), {
                encoding: "utf8",
                ...(options.signal === undefined ? {} : { signal: options.signal }),
              }),
      readOpts,
    );
    if (secret === null) return null;
    const expires = (JSON.parse(secret) as { claudeAiOauth?: { expiresAt?: unknown } }).claudeAiOauth?.expiresAt;
    if (expires !== undefined && (typeof expires !== "number" || !Number.isFinite(expires))) return null;
    if (generation === undefined && expires === undefined) return null;
    if (typeof expires === "number" && expires <= options.clock().getTime()) {
      if (!keychain || generation === undefined || options.signal.aborted) return null;
      if ((options.read || options.binary) && !options.renew) return null;
      const refused = await settleSecretRead(() => requestRenewal(options, generation), options);
      if (options.signal.aborted) return null;
      const renewed = await readClaudeToken(options);
      if (!renewed && refused && !options.signal.aborted) options.onRefused?.();
      return renewed;
    }
  } catch { return null; }
  const token = entry.token(secret);
  return token !== null && PLAIN_TOKEN.test(token) ? token : null;
}

/** GitHub and git-push credential env vars passed to builds in fast mode (owner decision 7). */
const FAST_BUILD_GITHUB_ENV: readonly string[] = [
  "GH_TOKEN", "GITHUB_TOKEN", "GH_HOST", "GH_CONFIG_DIR", "XDG_CONFIG_HOME", "SSH_AUTH_SOCK", "GIT_ASKPASS", "GIT_SSH_COMMAND",
];

/** GitHub-only keychain sign-in (`gh:github.com` -> `GH_TOKEN`) for fast-mode builds and checks. */
export function githubKeychainSignIns(platform: NodeJS.Platform = process.platform, read?: (service: string) => string | null): Record<string, string> {
  if (platform !== "darwin") return {};
  if (read === undefined && process.env["TOOLROLL_SECRET_STORE"] === "files") return {};
  const ghEntry = KEYCHAIN_SIGN_INS.find(one => one.service === "gh:github.com");
  if (ghEntry === undefined) return {};
  read ??= service => readKeychainSecret(service);
  const secret = read(ghEntry.service);
  const token = secret === null ? null : ghEntry.token(secret);
  return token !== null && PLAIN_TOKEN.test(token) ? { [ghEntry.env]: token } : {};
}

/** GitHub and git-push environment additions for fast-mode builds and checks (owner decision 7). Never carries lead tokens. */
export function fastGithubEnv(
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
  options: { home?: string; platform?: NodeJS.Platform; readKeychain?: (service: string) => string | null } = {},
): Record<string, string> {
  const home = options.home ?? homedir();
  const out: Record<string, string> = {};
  if (!baseEnv["GH_CONFIG_DIR"]) out["GH_CONFIG_DIR"] = join(home, ".config", "gh");
  if (!baseEnv["XDG_CONFIG_HOME"]) out["XDG_CONFIG_HOME"] = join(home, ".config");
  if (!baseEnv["GH_TOKEN"] && !baseEnv["GITHUB_TOKEN"]) {
    Object.assign(out, githubKeychainSignIns(options.platform ?? process.platform, options.readKeychain));
  }
  return withoutLeadTokenEnv(out) as Record<string, string>;
}

/** The keychain's sign-ins as a check's environment (macOS only; elsewhere, for anything missing, and where Toolroll
 * keeps nothing in the keychain (TOOLROLL_SECRET_STORE=files: the test suite), nothing). */
export function keychainSignIns(platform: NodeJS.Platform = process.platform, read?: (service: string) => string | null): Record<string, string> {
  if (platform !== "darwin") return {};
  if (read === undefined && process.env["TOOLROLL_SECRET_STORE"] === "files") return {};
  read ??= service => readKeychainSecret(service);
  const env: Record<string, string> = {};
  for (const one of KEYCHAIN_SIGN_INS) {
    const secret = read(one.service);
    const token = secret === null ? null : one.token(secret);
    if (token !== null && PLAIN_TOKEN.test(token)) env[one.env] = token;
  }
  return env;
}

export async function signInsLaunch(_temp: string, checkout: string, policy: NetworkProfile, platform: NodeJS.Platform = process.platform,
  keychain: () => Record<string, string> = () => keychainSignIns(platform)): Promise<{ grants: SignInGrants; network: NetworkFence; env: Record<string, string>; close(): Promise<void> } | { problem: string }> {
  if (!signInsAvailable(platform) || policy.mode !== "open") return { problem: "Sign-ins can't be shared with checks here, so nothing ran." };
  const home = homedir();
  const grants = signInGrants(home, checkout, platform);
  const env = { CODEX_HOME: join(home, ".codex"), GH_CONFIG_DIR: join(home, ".config", "gh"), XDG_CONFIG_HOME: join(home, ".config"), ...keychain() };
  return { grants, network: { mode: "open" }, env, async close() {} };
}

/** Only Windows retains the operator-approved unconfined path. */
export function actualCheckAccess(store: Store, access: CheckAccess): CheckAccess {
  return process.platform === "win32" && store.unfencedAgentsAllowed() ? "unsandboxed" : access;
}

/**
 * A check of saved results, in their own checkout (batch-checks.ts, result-follow-ups.ts), worked out right before each
 * command: never wider than any of those results' own checks ran, nor than the project allows now; under sign-ins, the
 * narrowest of their sealed check networks and the project's current one. A result with no sealed network runs it
 * sandboxed.
 */
export function checkoutLaunchOf(store: Store, repo: string, runIds: readonly number[], platform: NodeJS.Platform = process.platform): { access: CheckAccess; network: NetworkProfile | undefined } {
  // As checks can get it: sign-ins (off for now; a stamp or setting from before, or another database) run sandboxed.
  const asked = checkAccessHere(narrowestAccess([store.projectCheckAccess(repo), ...runIds.map(id => store.runCheckAccess(id))]), platform);
  // Easy-start C5: while local mode is on, never unsandboxed (re-read here, at launch).
  const access = localModeOn(store) ? localModeCap(asked) : asked;
  if (access !== "sign-ins") return { access, network: undefined };
  const sealed = runIds.map(id => store.runCheckNetwork(id));
  if (sealed.length === 0 || sealed.some(one => one === null)) return { access: CHECK_ACCESS_DEFAULT, network: undefined };
  const live = resolveNetwork("command", store.projectNetwork(repo), repositoryEcosystems(repo));
  return { access, network: sealed.reduce<NetworkProfile>((low, one) => narrowestNetwork(low, one!), live) };
}

/** The widest level a check's commands actually ran at (what its receipt says). */
export const widestRan = (levels: readonly CheckAccess[]): CheckAccess => levels.includes("unsandboxed") ? "unsandboxed" : levels.includes("sign-ins") ? "sign-ins" : CHECK_ACCESS_DEFAULT;

/** A check log's line for how its commands ran, when wider than sandboxed (shown with the log). */
export const ranAtLine = (level: CheckAccess): string | null => level === "sandboxed" ? null
  : `=== Check access ===\n${level === "unsandboxed" ? "These commands ran without a sandbox." : "These commands ran with model and GitHub sign-ins."}`;

/** A saved result's check command runner (batch-checks.ts, result-follow-ups.ts): its level and network worked out right
 * now (checkoutLaunchOf), and how it actually runs told to `ran`. */
export function checkoutRunner(store: Store, repo: string, checkout: string, inner: Runner, runIds: readonly number[], ran: (level: CheckAccess) => void, platform: NodeJS.Platform = process.platform, customEvidenceRoot: string | null = null, beforeLaunch?: () => void): Runner {
  return (file, args, options) => {
    const launch = checkoutLaunchOf(store, repo, runIds, platform);
    ran(actualCheckAccess(store, launch.access));
    return fencedCheckoutCommands(store, repo, checkout, inner, undefined, launch.access, launch.network, checkoutSandboxOf(store, repo, runIds), runIds, customEvidenceRoot, beforeLaunch)(file, args, options);
  };
}

/**
 * A saved result's checks' sandbox terms (sandbox parity C9), never wider than any of those results' own approvals nor
 * the project now: v2 only when every result's approval sealed v2; every read deny any of them sealed or the project
 * lists now; mach services only those all of them sealed and the project still lists. A result with
 * no readable approval counts as v1 with nothing listed.
 */
function checkoutSandboxOf(store: Store, repo: string, runIds: readonly number[]): LaunchSandbox {
  const sealed = runIds.map(id => {
    const taskRef = store.getRun(id)?.taskRef;
    const ref = taskRef === undefined ? null : store.refForId(taskRef);
    const profile = ref === null ? null : store.getScope(ref.externalId)?.approvedProfile ?? null;
    return profile === null ? LEGACY_SANDBOX : launchSandboxOf(profile);
  });
  const live = store.projectSandbox(repo);
  const common = (pick: (one: LaunchSandbox) => readonly string[], now: readonly string[]) =>
    now.filter(one => sealed.length > 0 && sealed.every(terms => pick(terms).includes(one)));
  return {
    policy: sealed.length > 0 && sealed.every(one => one.policy === 2) ? 2 : 1,
    readDeny: [...new Set([...live.readDeny, ...sealed.flatMap(one => one.readDeny)])].sort(),
    machLookup: common(one => one.machLookup, live.machLookup),
  };
}

/** A fenced launch's stamp: the level it runs at and exactly what it was given (check-stamp.ts), read from the grants the
 * launch itself takes, never from what was asked for. */
function fencedStamp(level: "sandboxed" | "sign-ins", fence: readonly string[], grants: FenceGrants, network: NetworkProfile | undefined): CheckStamp {
  if (grants.guard) return { ...unfencedStamp(), policyDigest: fenceDigest(fence, grants) };
  const writes = grants.writes;
  return {
    version: CHECK_STAMP_VERSION, level, policyDigest: fenceDigest(fence, grants),
    writable: writes === undefined ? [EVERYWHERE] : [...new Set([...writes.subpaths, ...writes.prefixes.map(one => `${one.path}${one.suffix}`)])].sort(),
    readable: [...new Set([...grants.readable, ...(grants.signIns?.read ?? [])])].sort(),
    network: network === undefined ? { mode: "machine" } : { mode: network.mode, hosts: [...network.hosts].sort() },
  };
}

function stampLaunch(store: Store, runs: readonly number[], stamp: CheckStamp): void {
  const now = new Date();
  for (const runId of runs) recordCheckStamp(store, runId, stamp, now);
}

/** The digest of a launch's whole fence (its denied paths and grants, canonical), as stamped on its run (C11). */
function fenceDigest(fence: readonly string[], grants: FenceGrants): string {
  return createHash("sha256").update(`toolroll:fence:${canonicalJson({ fence: [...fence], grants: grants as unknown as Record<string, unknown> })}`).digest("hex").slice(0, 32);
}

/** What a Claude turn's own stream says about how it billed (v105). */
export type ClaudeBillingSeen = { keySource: string | null; model: string | null; planWindows: boolean; answered: boolean };

/**
 * One stream event's billing observation: the key source and model from the session's own init, plan windows from a
 * rate-limit event, and whether the main query answered. The session's own events only (stream-scope.ts): a
 * subagent's init, rate-limit event or result says nothing about this turn's billing.
 */
export function observeClaudeBilling(seen: ClaudeBillingSeen, event: Record<string, unknown>): void {
  if (event["type"] === "system" && event["subtype"] === "init" && topLevelEvent(event)) {
    if (typeof event["apiKeySource"] === "string") seen.keySource = event["apiKeySource"].slice(0, 80);
    if (typeof event["model"] === "string") seen.model = event["model"].slice(0, 200);
  } else if (event["type"] === "rate_limit_event" && topLevelEvent(event)) {
    seen.planWindows = true;
  } else if (primaryResultEvent(event) && event["is_error"] !== true && event["subtype"] === "success") {
    seen.answered = true;
  }
}

/**
 * What decides a child's credential: the environment it starts from (the plane's, then the caller's) and every variable
 * it sheds. Subscription: this provider's own keys too, so an ambient key can't force API billing over the login.
 * API key: every other own-key alias, so a stray one can't override the one key injected. Foreign keys and (for a
 * Claude build) plugin variables always. The live plan proof and the launch both use this one answer.
 */
export function childAuthEnv(args: { provider: string; phase: string; authMode: string; keyEnvName: string | null; ownKeyEnv: readonly string[];
  extraOmitEnv: readonly string[]; runEnv: Record<string, string> | undefined; runOmitEnv: readonly string[] | undefined }): { env: Record<string, string | undefined>; omitEnv: string[] } {
  const raw = { ...process.env, ...args.runEnv };
  const env = withoutLeadTokenEnv(raw);
  return {
    env,
    omitEnv: [
      ...(args.runOmitEnv ?? []),
      ...args.extraOmitEnv,
      ...leadTokenEnvNames(raw),
      ...FLOW_CLOCK_ENV,
      // A Claude build loads no plugin, from settings or the environment (a review's safe mode already loads none).
      ...(args.provider === "claude" && args.phase !== "review" ? claudePluginEnv(env) : []),
      ...(args.authMode === "subscription" ? args.ownKeyEnv : args.ownKeyEnv.filter(name => name !== args.keyEnvName)),
    ],
  };
}

/** Task refs whose kept Codex/Pi session folder should stay on disk: open tasks, tasks with a live run, and direct
 * parents of an open child revision (so single-file carry can read the parent's authorized session before it runs). */
function keptSessionTaskRefs(store: Store): number[] {
  const rows = store.handle.prepare(`
    SELECT r.id AS ref FROM task_ref r
    LEFT JOIN task t ON r.backend = 'built-in' AND t.id = r.external_id
    WHERE NOT (
      r.backend = 'built-in'
      AND (t.id IS NULL OR t.state IN ('done', 'cancelled', 'expired'))
      AND NOT EXISTS (SELECT 1 FROM run live WHERE live.task_ref = r.id AND live.finished_at IS NULL)
      AND NOT EXISTS (
        SELECT 1 FROM task_ref child
        LEFT JOIN task ct ON child.backend = 'built-in' AND ct.id = child.external_id
        WHERE child.backend = r.backend AND child.revision_of = r.external_id AND child.repo IS r.repo
          AND (ct.id IS NOT NULL AND ct.state NOT IN ('done', 'cancelled', 'expired')
            OR EXISTS (SELECT 1 FROM run clive WHERE clive.task_ref = child.id AND clive.finished_at IS NULL))
      )
    )
  `).all();
  return rows.map(row => Number(row["ref"]));
}

/**
 * This task's kept Codex sessions folder (agent-fence.ts codexSessionsFolder), after removing every kept folder whose
 * task is closed: a built-in task done, cancelled or expired (or deleted) with no run still going and no open direct
 * child revision waiting to carry its session, and anything not named for one of this database's task rows. Null
 * (sessions live only as long as the launch) when the database has no folder or its workspace identity can't be read.
 */
export function keptCodexSessions(store: Store, taskRef: number): string | null {
  const databaseFile = store.databaseFile();
  let identity: { id: string; recoveryGeneration: string };
  try { identity = store.workspaceIdentity(); } catch { return null; }
  const folder = codexSessionsFolder(databaseFile, identity, taskRef);
  if (folder === null) return null;
  // Kept: open tasks (and parents of open direct revisions) of this database in its current recovery generation, and
  // only those. Everything else goes, an earlier generation's folders included.
  // The snapshot of open tasks and the removal under the kept folder's lock, which every copy in and out also holds.
  withCodexSessionsLock(dirname(folder), () => {
    const keep = new Set<string>([codexSessionsName(identity.id, identity.recoveryGeneration, taskRef)]);
    for (const ref of keptSessionTaskRefs(store)) keep.add(codexSessionsName(identity.id, identity.recoveryGeneration, ref));
    pruneCodexSessions(dirname(folder), keep);
  });
  return folder;
}

/**
 * This task's kept Pi sessions folder (agent-fence.ts piSessionsFolder), strictly task-scoped (never family-keyed:
 * siblings never share a kept sessions folder; cross-task resumes copy one authorized file via carryPiSession after
 * transactional proof), and pruned once a task is closed with no live runs and no open direct child revision.
 */
export function keptPiSessions(store: Store, taskRef: number): string | null {
  const databaseFile = store.databaseFile();
  let identity: { id: string; recoveryGeneration: string };
  try { identity = store.workspaceIdentity(); } catch { return null; }
  const folder = piSessionsFolder(databaseFile, identity, taskRef);
  if (folder === null) return null;
  withCodexSessionsLock(dirname(folder), () => {
    const keep = new Set<string>([piSessionsName(identity.id, identity.recoveryGeneration, taskRef)]);
    for (const ref of keptSessionTaskRefs(store)) keep.add(piSessionsName(identity.id, identity.recoveryGeneration, ref));
    pruneCodexSessions(dirname(folder), keep);
  });
  return folder;
}

/** The sandbox launch helper's word that it never started the command (sandbox-launch.ts: exit 126 and this line). */
const SANDBOX_NOT_STARTED = "toolroll sandbox: nothing was started";

/**
 * Whether the git preflight proved that the build's fence blocks the checkout's own Git data: git failed inside the
 * fence AND the sandbox itself started (a trivial command ran inside it). A git probe whose sandbox never started (the
 * launch helper said so) proves nothing about the fence, whatever the trivial probe did afterwards: two launches are
 * two setups, and a setup that failed once (a relay that didn't come up in time) is not the fence denying git.
 */
export function fenceBlocksGit(check: { code: number; stderr: string }, trivial: { code: number }): boolean {
  if (check.code === 0 || trivial.code !== 0) return false;
  return !(check.code === 126 && check.stderr.includes(SANDBOX_NOT_STARTED));
}

/** The grants a fence probe runs under: the launch's exact file fence, without its network (no relay to set up). */
export function probeGrants(grants: FenceGrants): FenceGrants {
  const { network: _network, ...files } = grants;
  return files;
}

/** Canvas runs project code with a review's read-only checkout and a private home.
 * Canvas checks listener ownership separately. The server has network access. */
export async function canvasServerFence(store: Store, repo: string, own: string, _port: number, evidenceRoot?: string) {
  const databaseFile = store.databaseFile();
  if (!databaseFile || databaseFile === ":memory:" || !macosFenceAvailable()) {
    throw new Error("Toolroll couldn’t protect its files, so the capture server didn’t start.");
  }
  const home = homedir();
  const storage = await launchStorage(home, process.env, process.platform, undefined, undefined, {
    sandboxEnforced: true, databaseFile, store,
  });
  const boundary = taskBoundary({ worktree: repo, provider: "command", home, binding: null, policy: 1, storage });
  const poolRoots = [join(dirname(databaseFile), "worktrees"), ...store.listWorktrees().map(record => poolRootOf(record.path, record.repo))];
  return fenceFor("review", {
    databaseFile, home, storage, boundary, policy: 1, provider: "command", evidenceRoot: evidenceRoot ?? null,
    worktree: repo, primary: repo, binding: null, runFolders: runFolders(own), poolRoots,
  });
}

/** Shared by new launches, adopted runs and hosts whose role requires immediate hand-back. */
export function hostStopControls(store: Store, runId: number, handoff?: () => boolean, fallback: string | null = null) {
  const startedAt = performance.now();
  const shouldHandoff = () => store.workerShutdown?.handoff === true || handoff?.() === true;
  return {
    shouldHandoff,
    shutdownDeadline: () => {
      const at = store.workerShutdown?.hardAt;
      return at === undefined ? undefined : Math.max(at, startedAt) + 8_000;
    },
    shouldStopRun: () => {
      const stop = store.applicableStopFor(runId);
      if (stop !== null) return `stopped by ${stop.requestedBy}`;
      return store.workerShutdown?.hardAt === undefined ? fallback : "Toolroll is stopping";
    },
  };
}

/** Reconcile only. The host stays behind its gate, with one registration and one witness. */
export async function confirmRunHost(
  engine: EngineChannel,
  host: Pick<RunHostRecord, "runId" | "pid" | "started" | "specDigest">,
  { clock, stopping, wait = sleep }: { clock: () => Date; stopping: () => boolean; wait?: (ms: number) => Promise<void> },
): Promise<void> {
  const { runId, pid, started, specDigest } = host;
  const failure = (detail: string) => Error(`Could not confirm supervision for run #${runId} (pid ${pid}): ${detail}`);
  const forRun = (rows: unknown): Record<string, unknown> | undefined => Array.isArray(rows)
    ? rows.find(row => row?.runId === runId) : undefined;
  const checkStop = () => {
    if (stopping()) throw failure("launch stopped before the agent started");
  };
  // Include IPC in the budget. A frozen or adjusted wall clock cannot extend the gate.
  const budgetMs = 10_000, pauseMs = 100;
  const deadline = clock().getTime() + budgetMs;
  const monotonicDeadline = performance.now() + budgetMs;
  const left = () => Math.ceil(Math.min(deadline - clock().getTime(), monotonicDeadline - performance.now()));
  type Reconcile = { runs?: unknown; failed?: unknown; error?: string };
  let last = failure("run absent from supervised set");
  for (let attempt = 0; attempt * pauseMs < budgetMs; attempt++) {
    checkStop();
    const remaining = left();
    if (remaining <= 0) break;
    const response = await engine.request<Reconcile>(
      "POST", "/v1/supervise/reconcile", { runId }, remaining,
    ).catch((error: unknown): { status: number; body: Reconcile } => ({
      status: 503, body: { error: error instanceof Error ? error.message : String(error) },
    }));
    checkStop();
    if (response.status === 200) {
      const run = forRun(response.body?.runs);
      const failed = forRun(response.body?.failed);
      // A run the engine couldn't read may still be listed as its earlier, ended host: ask again before comparing.
      if (failed) {
        last = failure(String(failed.reason));
        if (failed.transient === false) throw last;
      } else if (run && (run.status !== "alive" || run.pid !== pid
        || typeof run.started !== "string" || run.started !== started
        || typeof run.specDigest !== "string" || run.specDigest !== specDigest)) {
        throw failure(`host identity or status mismatch (status=${String(run.status)}, pid=${String(run.pid)})`);
      } else if (run) return;
      else last = failure("run absent from supervised set");
    } else {
      last = Error(`Could not arm supervision for run #${runId}: ${response.body?.error ?? `status ${response.status}`}`);
      if (response.status < 500 || response.body?.error === "supervisor has handed off") throw last;
    }
    if (left() <= pauseMs) break;
    await wait(pauseMs);
  }
  throw last;
}
