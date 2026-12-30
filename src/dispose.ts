// Assignment tracking grants no repair authority or attempts.
import { endingLeases } from "./host-custody.js";
import { STORAGE_HOLD_PREFIX } from "./needs-you.js";
import { recordAgentSaid } from "./store.js";
import { failLaunch, launchVerdictWords } from "./launch-failures.js";
import { blockAfterSignedOut } from "./fallback.js";
import { authorizeCheckOnly } from "./check-only.js";
import { forgetSettledHandoff } from "./handoff-taken.js";
import { proposeNewRoute } from "./route-change.js";
import { originalTaskBase, focusedTestCommandSupported } from "./observations.js";
/**
 * The build disposition service (Parity II Phase 2, v4 Q2 / v6 W1): the
 * operations that actually END an attempt — sealing parks, accepting
 * completions behind the completion fence, recording failures with their
 * strikes and holds, opening publication intents — extracted from tick's
 * and the standalone build command's finalizers into ONE place. The two
 * historical roads differ deliberately
 * (the standalone command completes no task, strikes nothing, publishes
 * nothing), and the policy record says so explicitly instead of forking
 * the logic: behavior on both is byte-identical to what the callers
 * inlined before.
 */

import { createHash } from "node:crypto";
import {
  interruptIfStopped,
  release,
  type FailureClass,
  finalize,
} from "./claim.js";
import { bodyHashOf, publicationBody } from "./publish.js";
import { modeTermsFromJson } from "./modes.js";
import { evidenceRoot, readVerifiedArtifact, writeEvidenceFile } from "./evidence.js";
import { queueBuildReview, regateAttempt } from "./build-review.js";
import { followBuiltRun } from "./check-repair.js";
import { askAnswerFacts } from "./findings.js";
import { InputsChanged, PreparedReads } from "./prepared-reads.js";
import { homedir } from "node:os";
import type { BuildResult } from "./builder.js";
import type { ClosedState, Store } from "./store.js";
import { nightlyTaskRef, releaseTaskRef } from "./store.js";
import { type ProofVerdict, type VerifyCommandFacts } from "./proof.js";
import { verificationEvidence, failedVerificationEvidence } from "./verification-evidence.js";
import { classifyGateFailure, describeGateFailure, gateFailureSummary, type GateFailureClass } from "./gate-failure.js";
import { propose, approve, checksOnlyRelease, liveReleaseOf, releaseCheckScope } from "./scope.js";
import { headWithin } from "./names.js";
import { recordExecClass } from "./route-store.js";
import {
  buildAndRecordWorkerDoneReceipt,
  markWorkerDonePending,
  recordWorkerDoneReceiptFailure,
} from "./worker-receipt.js";

/**
 * Which road is disposing. 'tick' = the unattended loop: full task
 * completion, strikes, quota, publication. 'standalone' = the one-off
 * `build` command: run records only — no task state, no strikes, no
 * publication (its historical shape).
 */
type DisposePolicy = "tick" | "standalone";

export type DisposeContext = {
  store: Store;
  policy: DisposePolicy;
  /** The lease this attempt ran under; undefined only on the standalone road. */
  leaseId: string | undefined;
  runId: number;
  taskId: string;
  taskRef: number;
  runner: string;
  /** The canonical repo, for the publication grant lookup (tick policy). */
  repo: string;
  branch: string;
  /** task_ref.origin — the publication selector consults it. */
  origin: string;
  provider: string;
  model: string | null;
  /** Where the attempt's tree lives — failure records name it. */
  worktreePath: string;
  /** The same evidence root the builder used. */
  evidenceRoot?: string;
  clock: () => Date;
};

export type Disposition =
  | { kind: "parked"; decisionId: number }
  | { kind: "park-fenced" }
  | { kind: "disowned" }
  | { kind: "built"; committed: boolean; noChange: boolean }
  | { kind: "built-fenced" }
  | { kind: "skipped"; reason: "unapproved" | "scope-changed" }
  | { kind: "fenced" }
  | { kind: "malformed"; sealed: boolean }
  | {
      kind: "failed";
      failureClass: FailureClass;
      disposition: string | null;
      strikes: number | null;
      sealed: boolean;
      /** The state sealed when strikes ran out on a task a person had already closed (disposition "closed"): it is
       * kept, with no incident, hold or page. Null for every other ending. */
      closedState: ClosedState | null;
    }
  /** The standalone road's simple record: outcome written, nothing else. */
  | { kind: "recorded"; outcome: "failed" | "refused" }
  /** v52: an operator's stop won before terminal settlement — the attempt
   * is sealed as interrupted with its work preserved, its own stop
   * settled, no strike and no retry. `stopRun` names the exact stopped
   * run (this one, or the owning ancestor whose stop it inherited). */
  | { kind: "stopped"; stopRun: number; requeued: boolean }
  /** The service stopped or restarted while the attempt ran (no one stopped
   * the task): its work is preserved, the run ends as interrupted, and the
   * task is back in the queue — no strike, no backoff — so the next builder
   * pass resumes it from the kept work. */
  | { kind: "handed-back"; requeued: boolean }
  /** `launch`: what launch-failures.ts made of it, in the words the watch log adds (empty when nothing was noted). */
  | { kind: "invariant"; reason: string; launch: string };

/** The reasons tick classifies as the attempt itself breaking. */
const TICK_FAILURE_REASONS = new Set([
  "agent",
  "agent-reported",
  "environment-blocked",
  "no-op",
  "no-handoff",
  "moved-head",
  "moved-branch",
  "timeout",
  "git",
  "commit-failure",
  "provider-init",
  "agent-error",
  "setup",
  "revision-brief",
  "skills-unavailable",
  "stopped",
  // Phase 3 (C1): the gateway's typed refusals consume the task strike
  // budget like every other infrastructure failure — the pre-claim skip
  // keeps the NORMAL road from ever reaching here; these arms bound the
  // races.
  "provider-unattested",
  "provider-protocol",
  "tool-denied",
]);

/** The standalone road's historical "broke" list — narrower, deliberately. */
const STANDALONE_BROKE_REASONS = new Set([
  "agent",
  "agent-reported",
  "environment-blocked",
  "no-op",
  "no-handoff",
  "moved-head",
  "timeout",
  "git",
]);

/** A committed build whose approved check passed gets the project's one
 * automatic review when its review switch is on (build-review.ts). So does a
 * regate whose check passed on the prepared candidate, though it settles as
 * no-change: its review stands in for the fresh build's. Other no-change
 * results and failed checks go straight to the person, as before. */
export function maybeRequestAutoReview(store: Store, repo: string, runId: number, committed: boolean, noChange: boolean, now: Date, root = evidenceRoot(homedir())): void {
  if (!committed || noChange) {
    const run = store.getRun(runId);
    if (run === null || !regateAttempt(store, run)) return;
  }
  queueBuildReview(store, repo, runId, root, now);
}

type PendingDoneReceipt = {
  taskId: string;
  runId: number;
  repo: string;
  evRoot: string;
  outcome: "succeeded" | "failed";
};

/**
 * Build and store the typed worker done receipt after settlement has already durably committed
 * `WORKER_DONE_PENDING_ACTION`. If building or storing fails, record a diagnosable error row and
 * leave the pending intent intact so the assignment sweep reconstructs it (never silently lost).
 */
function emitWorkerDoneReceipt(
  store: Store,
  pending: PendingDoneReceipt,
  now: Date,
): void {
  try {
    buildAndRecordWorkerDoneReceipt(store, pending, now);
  } catch (error) {
    try {
      recordWorkerDoneReceiptFailure(store, pending, error, now);
    } catch {
      /* WORKER_DONE_PENDING_ACTION is already durably committed for sweep reconstruction */
    }
  }
}

/** What ending the run will ask the engine is asked first, with no transaction open. */
export const disposeBuildOutcome = (context: DisposeContext, result: BuildResult): Disposition =>
  endingLeases(context.store, () => {
    const lease = context.leaseId ?? context.store.getRun(context.runId)?.leaseId;
    return lease === undefined ? [] : [lease];
  }, context.clock(), () =>
    context.store.askedBefore(context.clock(), () => disposeAndSave(context, result), { ending: context.runId }));

function disposeAndSave(context: DisposeContext, result: BuildResult): Disposition {
  // Stop and every terminal side effect compete under the same SQLite
  // write lock. A separate preliminary transaction leaves a completion gap.
  // Pending receipt intents commit atomically inside this transaction; the receipt itself
  // is built and stored right after commit so disk reads never hold the write lock and
  // any failure leaves a durable, diagnosable pending intent for sweep reconstruction.
  const end = (answerFacts: PreparedReads): Disposition => {
    const ended = disposeBuildOutcomeLocked(context, result, answerFacts);
    forgetSettledHandoff(context.store, context.runId);
    return ended;
  };
  const gather = (facts: PreparedReads): void => {
    if (result.ok && result.parked === undefined) askAnswerFacts(context.store, context.evidenceRoot ?? evidenceRoot(homedir()), context.runId, context.worktreePath, facts);
  };
  const facts = new PreparedReads();
  try {
    return facts.write(context.store, writing => {
      gather(facts);
      return writing ? end(facts) : null;
    })!;
  } catch (error) {
    if (!(error instanceof InputsChanged)) throw error;
    // Its findings moved on at every try. The build still ends; if one moves again, the answers stay saved.
    const last = new PreparedReads();
    gather(last);
    last.seal();
    return context.store.transact(() => end(last));
  }
}

function disposeBuildOutcomeLocked(
  context: DisposeContext,
  result: BuildResult,
  answerFacts: PreparedReads,
): Disposition {
  const { store, policy, leaseId, runId, taskId, taskRef, runner, repo, branch, origin, provider, model, worktreePath, clock } =
    context;
  const queueReceipt = (outcome: "succeeded" | "failed", evRoot = context.evidenceRoot ?? evidenceRoot(homedir())): void => {
    const pending = { taskId, runId, repo, evRoot, outcome };
    markWorkerDonePending(store, pending, clock());
    store.afterCommit(`worker-done:${runId}`, () => emitWorkerDoneReceipt(store, pending, clock()));
  };

  // A slow worker can wake after another one recovered its attempt. That ending stands: the next attempt goes by it.
  const settled = (): boolean => store.getRun(runId)?.outcome != null;

  // THE STOP FENCE at settlement (v52), before any arm below and inside
  // its own transaction: a stop recorded against this attempt (or the
  // ancestor it runs under) before this instant WINS — a late success is
  // never accepted as done, a park is never sealed, a failure never takes
  // a strike. The attempt ends as interrupted with its work preserved (a
  // commit it made stays on the branch as a reviewable artifact), its
  // stop settles, and the task waits under the stop's own hold. The
  // already-sealed revision endings are exempt exactly as below: their
  // finalizer fenced the stop itself, inside its own transaction.
  if (result.ok || (result.reason !== "plan-revised" && result.reason !== "plan-revision-blocked")) {
    const stopped = store.transact(() => {
      const run = store.getRun(runId);
      const fenceLease = leaseId ?? run?.leaseId;
      if (run === null || run.outcome !== null || fenceLease === undefined) return null;
      return interruptIfStopped(store, {
        leaseId: fenceLease,
        runId,
        taskId,
        ...(result.ok && result.parked === undefined ? { committed: result.committed } : {}),
        now: clock(),
      });
    });
    if (stopped !== null) return { kind: "stopped", stopRun: stopped.stopRun, requeued: stopped.requeued };
  }

  if (result.ok && result.parked !== undefined) {
    if (leaseId === undefined) return { kind: "park-fenced" };
    const sealed = finalize(store, leaseId, {
      kind: "park",
      runId,
      taskId,
      decision: result.parked.decision,
      artifactIds: result.parked.artifactIds,
      now: clock(),
    });
    if (!sealed.ok) return { kind: "park-fenced" };
    // A park is the system working, and it ends any failure streak — on the
    // loop's road. The standalone command never touched strikes.
    if (policy === "tick") store.resetStrikes(taskRef);
    return { kind: "parked", decisionId: sealed.decisionId };
  }

  if (result.ok) {
    if (policy === "standalone") {
      store.finishRun(runId, {
        outcome: result.noChange === true ? "no-change" : "built",
        ...(result.noChange === true ? { reason: "handoff" } : {}),
        committed: result.committed,
        now: clock(),
      });
      queueReceipt("succeeded");
      return { kind: "built", committed: result.committed, noChange: result.noChange === true };
    }
    if (leaseId === undefined) return { kind: "built-fenced" };
    // The completion has to be *accepted*, not assumed — one transaction
    // around the fenced release, the run's outcome, and the publication
    // intent, so "done" and "this must reach a PR" cannot come apart.
    const sealed = store.transact(() => {
      const fence = finalize(store, leaseId, { kind: "complete", state: "done", now: clock() });
      if (!fence.ok) return fence;
      // The disowned arm (external dispatch, v4 §24): the tracker closed
      // this mirror while it was being built.
      if (fence.arm === "disowned") {
        store.finishRun(runId, { outcome: "failed", reason: "external-closed", committed: result.committed, now: clock() });
        store.enqueueNotification(
          {
            source: { run: runId },
            dedupeKey: `run:${runId}:external-closed`,
            kind: "external-closed",
            subject: `${taskId}: the tracker closed this while it was being built`,
            body: `The branch ${branch} is kept as evidence; nothing is published. Reopen the tracker item and \`toolroll task reopen ${taskId}\` if the work should continue.`,
          },
          clock(),
        );
        return fence;
      }
      store.finishRun(runId, {
        outcome: result.noChange === true ? "no-change" : "built",
        ...(result.noChange === true ? { reason: "handoff" } : {}),
        committed: result.committed,
        now: clock(),
      });
      // A stated no-change publishes nothing.
      if (result.noChange !== true && result.committed) {
        // The approval that built this commit allows one automatic recheck of it, should its verdict go missing.
        authorizeCheckOnly(store, runId, clock());
        const grant = store.publicationGrantFor(repo);
        const headSha = store.getRun(runId)?.headRevision ?? null;
        if (
          grant !== null &&
          grant.publishOn !== "complete" &&
          headSha !== null &&
          headWithin(branch, grant.headPrefix) &&
          (grant.selector === "all" || origin === "ours") &&
          // A nightly check or a release's task is never published (store.createPublicationIntent refuses both).
          !nightlyTaskRef(store, taskRef) && !releaseTaskRef(store, taskRef)
        ) {
          const intentId = store.createPublicationIntent(
            {
              run: runId,
              taskRef,
              githubRepo: grant.githubRepo,
              remote: grant.remote,
              base: grant.base,
              head: branch,
              headSha,
              bodyHash: "",
              draft: grant.draft,
            },
            clock(),
          );
          // The body's identity is computed from the rows this very
          // transaction made durable — reproducible after any crash.
          const publication = store.publicationForRun(runId);
          if (publication !== null) {
            store.handle
              .prepare("UPDATE publication SET body_hash = ? WHERE id = ?")
              .run(bodyHashOf(publicationBody(store, publication)), intentId);
          }
        }
      }
      return fence;
    });
    if (sealed.ok && sealed.arm === "disowned") return { kind: "disowned" };
    if (sealed.ok) {
      store.resetStrikes(taskRef);
      // A release check did not use the credential, so its success cannot clear an agent's quota.
      if (!checksOnlyRelease(store.getScope(taskId), repo)) store.clearQuota(runner, provider, model ?? "", store.getRun(runId)?.authMode ?? undefined);
      const evRoot = context.evidenceRoot ?? evidenceRoot(homedir());
      // Settle builder finding replies (HandoffResult.findingReplies + mailbox) BEFORE queuing automatic review
      // so any verified answers are already recorded when the reviewer pass settles.
      followBuiltRun(store, repo, evRoot, runId, worktreePath, clock(), answerFacts);
      maybeRequestAutoReview(store, repo, runId, result.committed, result.noChange === true, clock(), context.evidenceRoot);
      queueReceipt("succeeded", evRoot);
      return { kind: "built", committed: result.committed, noChange: result.noChange === true };
    }
    store.transact(() => {
      if (!settled()) store.finishRun(runId, { outcome: "failed", reason: "fenced", committed: result.committed, now: clock() });
      store.enqueueNotification(
        {
          source: { run: runId },
          dedupeKey: `run:${runId}:fenced`,
          kind: "build-fenced",
          subject: `${taskId}: completed, but the lease was gone`,
          body: `The commit exists on ${branch}, but the world moved past this lease before the completion was accepted. Look before anything reuses it.`,
        },
        clock(),
      );
    });
    return { kind: "built-fenced" };
  }

  // ---- refusals and failures -----------------------------------------------

  // THE ALREADY-SEALED ENDINGS (adaptive execution plans). Every other arm
  // below ends the attempt itself — releases the claim, writes the run's
  // outcome, counts what it costs. These two arrive with all of that
  // already done: `finalize` (a `revision` ending) released the lease, appended the
  // ledger row, placed the hold when one was owed, finished the run, and
  // paged, all inside ONE fenced transaction — the planner road's shape,
  // where claim.ts owns the ending and dispose only reports it.
  //
  // So this branch exists to do NOTHING, deliberately, and it is placed
  // above the policy arms so that every road — tick and standalone —
  // skips them alike.
  //
  // Falling through instead would be wrong twice over. `release()` would
  // survive it (an already-released lease whose `released_by` is
  // 'released' reads as this same lease's duplicate hand-back, not a
  // fence), but `finishRun` overwrites unconditionally, so the sealed
  // `finished_at` would be restamped by a second, later writer; and the
  // bottom of the chain returns `invariant`, which means "the dispatcher
  // broke a rule it was supposed to uphold" — the opposite of what
  // happened here, where the machine worked exactly as designed.
  if (result.reason === "plan-revised" || result.reason === "plan-revision-blocked") {
    return { kind: "skipped", reason: result.reason as never };
  }

  if (policy === "standalone" && result.reason === "fenced" && settled()) return { kind: "fenced" };
  if (policy === "standalone" && !(result.reason === "stopped" && leaseId !== undefined)) {
    if (result.reason === "malformed-decision" && leaseId !== undefined) {
      const sealed = finalize(store, leaseId, {
        kind: "malformed",
        runId,
        taskId,
        problems: result.problems ?? [],
        now: clock(),
      });
      return { kind: "malformed", sealed: sealed.ok };
    }
    const outcome = STANDALONE_BROKE_REASONS.has(result.reason) ? "failed" : "refused";
    if (outcome === "failed") recordExecClass(store, runId, result.reason);
    store.finishRun(runId, { outcome, reason: result.reason, now: clock() });
    if (outcome === "failed") queueReceipt("failed");
    return { kind: "recorded", outcome };
  }

  if (result.reason === "unapproved" || result.reason === "scope-changed") {
    // Approval drifted between the prefilter and the builder's own gate.
    if (leaseId !== undefined) release(store, leaseId, clock());
    store.finishRun(runId, { outcome: "refused", reason: result.reason, now: clock() });
    return { kind: "skipped", reason: result.reason };
  }

  if (result.reason === "fenced") {
    // The lease did not survive the build. Nothing is ours to release.
    if (!settled()) store.finishRun(runId, { outcome: "refused", reason: "fenced", now: clock() });
    return { kind: "fenced" };
  }

  if (result.reason === "malformed-decision") {
    if (leaseId === undefined) return { kind: "malformed", sealed: false };
    const sealed = finalize(store, leaseId, {
      kind: "malformed",
      runId,
      taskId,
      problems: result.problems ?? [],
      now: clock(),
    });
    return { kind: "malformed", sealed: sealed.ok };
  }

  // A stop no operator asked for is the SERVICE stopping (the fence above
  // already settled every task stop): hand the attempt back, never strike it.
  if (result.reason === "stopped" && leaseId !== undefined) {
    const role = store.getRun(runId)?.role;
    if (role === "builder" || role === "scout") {
      const handed = finalize(store, leaseId, { kind: "hand-back", runId, taskId, message: result.message, now: clock() });
      if (!handed.ok) return { kind: "stopped", stopRun: handed.stopRun, requeued: handed.requeued };
      return { kind: "handed-back", requeued: handed.requeued };
    }
  }

  if (TICK_FAILURE_REASONS.has(result.reason)) {
    // Results routing (v148): the raw reason's execution class, kept on the run before the mapping below folds
    // timeouts and setup failures together (route-store.ts recordExecClass; first write wins).
    recordExecClass(store, runId, result.reason);
    // One fenced transaction decides what the failure means. The
    // classification trusts only what the machine itself observed.
    const failureClass: FailureClass =
      result.reason === "agent-reported"
        ? "agent-reported"
        // The agent's own process ran and stopped with an error of its own: said as that, never as the machine's.
        : result.reason === "agent-error"
          ? "agent-error"
        // Its settings blocked a tool: the same block meets every retry (claim.ts stops it at once).
        : result.reason === "tool-denied"
          ? "tool-denied"
        : result.reason === "environment-blocked"
          ? "environment-blocked"
        : result.reason === "no-handoff"
          ? "no-handoff"
          : result.reason === "no-op" || result.reason === "moved-head" || result.reason === "moved-branch"
          ? "no-op"
          : result.reason === "timeout" || result.reason === "git" || result.reason === "provider-init" || result.reason === "setup" || result.reason === "stopped" || result.reason === "provider-unattested" || result.reason === "provider-protocol"
            ? "retryable-infra"
            : result.reason === "commit-failure"
              ? "commit-failure"
              : "unknown";
    // The attempt's ending, in words, on the run itself: the class is what
    // the strikes count, the message is what a person reads (an agent's
    // own verdict was already recorded by the builder under the same key).
    if (result.reason !== "agent-reported" && result.message.trim() !== "") {
      store.recordOutcomeFacts(runId, { handoff: result.message });
    }
    // What the agent said on its way out, cleaned (agent-said.ts): the run keeps it for its failure panel.
    if (result.agentSaid !== undefined && result.agentSaid.length > 0) recordAgentSaid(store, runId, result.agentSaid);
    if (leaseId === undefined) {
      store.finishRun(runId, { outcome: "failed", reason: result.reason, now: clock() });
      queueReceipt("failed");
      return { kind: "failed", failureClass, disposition: null, strikes: null, sealed: false, closedState: null };
    }
    const sealed = finalize(store, leaseId, {
      kind: "failure",
      runId,
      taskId,
      failureClass,
      message: result.message,
      worktree: worktreePath,
      now: clock(),
    });
    if (sealed.ok && sealed.disposition === "closed") {
      queueReceipt("failed");
    }
    return {
      kind: "failed",
      failureClass,
      disposition: sealed.ok ? sealed.disposition : null,
      strikes: sealed.ok && "strikes" in sealed ? sealed.strikes : null,
      sealed: sealed.ok,
      closedState: sealed.ok && sealed.disposition === "closed" ? sealed.state : null,
    };
  }

  if (result.reason === "protected-storage") {
    // The storage check couldn't finish (protected-storage.ts): nothing spent,
    // no strike. The words are kept on the run, the task holds and tries
    // again on its own, and a person reads why and which program to allow.
    if (leaseId !== undefined) release(store, leaseId, clock());
    if (result.message.trim() !== "") store.recordOutcomeFacts(runId, { handoff: result.message });
    store.finishRun(runId, { outcome: "refused", reason: "protected-storage", now: clock() });
    holdForStorage(store, { taskRef, taskId, message: result.message }, clock());
    return { kind: "skipped", reason: "protected-storage" as never };
  }

  // no-claim, not-yours, not-leased, protected-branch, wrong-branch:
  // invariants the dispatcher was supposed to uphold.
  if (policy === "tick" && result.reason !== "auth-mode" && result.reason !== "stale-approval") {
    // Launch failures never loop (launch-failures.ts): noted against the task in the same transaction that hands its
    // claim back, so the next pass backs off instead of trying again at once, forever.
    const at = clock();
    const noted = failLaunch(store, { taskRef, taskId, reason: result.reason, message: result.message, lease: leaseId ?? null }, () => { if (leaseId !== undefined) release(store, leaseId, at); }, at);
    store.finishRun(runId, { outcome: "refused", reason: result.reason, now: clock() });
    return { kind: "invariant", reason: result.reason, launch: launchVerdictWords(noted, at) };
  }
  if (leaseId !== undefined) release(store, leaseId, clock());
  store.finishRun(runId, { outcome: "refused", reason: result.reason, now: clock() });
  // A fallback agent not signed in to its plan: the task waits for a person's retry, never loops (fallback.ts).
  if (result.reason === "auth-mode" && blockAfterSignedOut(store, runId, clock())) return { kind: "skipped", reason: "fallback-signed-out" as never };
  if (result.reason === "stale-approval") {
    // A deterministic refusal (setup review): the approval no longer
    // matches the routing, and nothing about the next pass changes that.
    // Retrying every pass wrote a thousand refused runs in minutes. So:
    // release, record, HOLD the task under a backoff the approval door
    // lifts, and page once per approval — the operator re-approves (or
    // reconfigures the build agent) and the hold goes with the yes.
    if (leaseId !== undefined) release(store, leaseId, clock());
    store.finishRun(runId, { outcome: "refused", reason: "stale-approval", now: clock() });
    holdStaleApproval(store, { taskRef, taskId, message: result.message }, clock());
    return { kind: "skipped", reason: "stale-approval" as never };
  }

  return { kind: "invariant", reason: result.reason, launch: "" };
}

/** How long a task waits after the storage check couldn't finish before it tries again on its own: doubled for each
 * time in a row it couldn't, up to STORAGE_RETRY_CAP_MS. */
const STORAGE_RETRY_MS = 10 * 60_000;
const STORAGE_RETRY_CAP_MS = 2 * 60 * 60_000;

/** How many of the task's latest attempts in a row the storage check stopped (the one just refused included). */
function storageStreak(store: Store, taskRef: number): number {
  let count = 0;
  for (const one of store.runsFor(taskRef)) {
    if (one.outcome === "refused" && one.reason === "protected-storage") count++;
    else if (one.finishedAt !== null) break;
  }
  return count;
}

/**
 * The storage HOLD: the check couldn't finish, so no launch can be fenced
 * now. The task waits STORAGE_RETRY_MS and tries again on its own (a person
 * who allowed access in Privacy & Security needn't do more), and "Try again"
 * (unhold) lifts it at once. One message per task an hour, with the words.
 */
function holdForStorage(store: Store, args: { taskRef: number; taskId: string; message: string }, now: Date): void {
  // Launch failures never loop (launch-failures.ts): each refusal in a row waits twice as long, and the person is
  // told once per run of them, not once an hour for as long as it lasts.
  const streak = Math.max(1, storageStreak(store, args.taskRef));
  const wait = Math.min(STORAGE_RETRY_CAP_MS, STORAGE_RETRY_MS * 2 ** (streak - 1));
  store.holdOwned({ taskRef: args.taskRef, ownerKind: "backoff", ownerId: `storage:${args.taskRef}`, reason: `${STORAGE_HOLD_PREFIX}${args.message}`, until: new Date(now.getTime() + wait) }, now);
  if (streak > 1) return;
  store.enqueueNotification(
    {
      source: { taskRef: args.taskRef },
      dedupeKey: `protected-storage:${args.taskRef}:${now.toISOString()}`,
      kind: "protected-storage",
      pushClass: "attention",
      link: `/t/${encodeURIComponent(args.taskId)}`,
      subject: `${args.taskId}: waiting for macOS permission`,
      body: `${args.message}\nIt tries again on its own in ${wait / 60_000} minutes, then less often.`,
    },
    now,
  );
}

/**
 * The stale-approval HOLD, shared by the post-build disposition above and
 * the tick's pre-admission refusal (v48 integrity): a pre-routing row
 * whose sealed profile no longer matches what would resolve is refused
 * BEFORE any run row exists — held under the backoff the approval door
 * lifts, paged once per approval — so the fail-closed admission never
 * turns into a refusal every pass.
 */
export function holdStaleApproval(store: Store, args: { taskRef: number; taskId: string; message: string }, now: Date): void {
  const scope = store.getScope(args.taskId);
  // Toolroll proposes the new exact route itself (route-change.ts): the person's one act is Approve, on one line.
  const proposed = proposeNewRoute(store, args.taskRef, args.taskId, now);
  store.holdOwned(
    {
      taskRef: args.taskRef,
      ownerKind: "backoff",
      ownerId: `stale:${args.taskRef}`,
      reason: "stale-approval — the approval no longer matches how builds are routed; approve the scope again on its page",
      until: new Date(now.getTime() + 6 * 60 * 60_000),
    },
    now,
  );
  store.enqueueNotification(
    {
      source: { taskRef: args.taskRef },
      dedupeKey: `stale-approval:${args.taskRef}:${scope?.approvedDigest ?? "none"}`,
      kind: "stale-approval",
      pushClass: "attention",
      link: `/t/${encodeURIComponent(args.taskId)}`,
      subject: `${args.taskId}: its agents changed — approve it again`,
      body: `${proposed?.words ?? args.message}\nNothing runs on it until it's approved again.`,
    },
    now,
  );
}

// ---- the bounded repair loop (v40, evidence-review-v1) --------------------

/** Whether a run's proof reasons name a LIE about the signed terms — an
 * altered criterion statement, or an overclaimed changed path — rather
 * than a gap in the work. The exact phrases `adjudicate()` uses for those
 * two rules, and no others; the integrity stop's own predicate. */
function isIntegrityRefutation(reasons: readonly string[]): boolean {
  return reasons.some(one => one.includes("was signed as") || one.includes("not in the sealed diff"));
}

/** Strict shrink: `to` is a proper subset of `from` — gnhf's no-progress
 * rule (docs/architecture.md:229), extended: an attempt that does not strictly
 * shrink the unresolved-criterion set counts as a failure. */
function strictlyShrunk(from: readonly string[], to: readonly string[]): boolean {
  if (to.length >= from.length) return false;
  const fromSet = new Set(from);
  return to.every(id => fromSet.has(id));
}

/** The public, envelope-documented name for each stop — distinct from the
 * store's own short `repair_chain.outcome` word (the DB enum is a
 * different namespace; these are the CLI/console-facing reason tokens,
 * registered in envelope.ts's DOCUMENTED_REASONS). */
type RepairStopReason = "repair-attempts-spent" | "repair-no-progress" | "repair-refused-integrity";

/**
 * The chain's happy exit (v40): the instant one of its own attempts
 * reaches `verified` or `attested`, the chain is done. Checked at every
 * completed build's own verdict-save point — not only after a review —
 * since a review can never UPGRADE a verdict past what `adjudicate`
 * already found (foldReview's monotonicity), so only the structural save
 * can ever produce one of these two words.
 */
export function maybeSettleRepairChain(store: Store, taskId: string, verdict: ProofVerdict, now: Date): void {
  if (verdict !== "verified" && verdict !== "attested") return;
  const chain = store.repairChainForDraft(taskId);
  if (chain === null || chain.outcome !== "drafted") return;
  store.settleRepairChain(chain.id, "resolved", now);
}

/** Read the sealed receipt, log and candidate inventory behind a failed gate
 * and say whether the failure is one no repair attempt could fix. An
 * unreadable or truncated inventory leaves the failure repairable. */
function unrelatedGateFailure(store: Store, evidenceRoot: string, failure: { receipt: string; log: string }, runId: number): Exclude<GateFailureClass, { kind: "repairable" }> | null {
  const receipt = JSON.parse(failure.receipt) as { result: VerifyCommandFacts; command?: { timeoutMs?: number } };
  let changed: string[] | null = null;
  const stat = store.artifactsFor(runId).find(a => a.kind === "diff-stat");
  if (stat && !stat.truncated && stat.captureStatus === "ok") {
    const read = readVerifiedArtifact(evidenceRoot, stat);
    if (read.ok) {
      try {
        const inventory = JSON.parse(read.content.toString("utf8")) as { filesTruncated?: boolean; files?: { path?: unknown }[] };
        if (inventory.filesTruncated === false && Array.isArray(inventory.files)) {
          changed = inventory.files.map(one => one.path).filter((path): path is string => typeof path === "string");
        }
      } catch { changed = null; }
    }
  }
  const classified = classifyGateFailure(receipt.result, failure.log, changed, receipt.command?.timeoutMs ?? null);
  return classified.kind === "repairable" ? null : classified;
}

/**
 * Run the approved gate again on the SAME commit (v70): a new attempt whose
 * prepared candidate is the last attempt's head. The machine checks the
 * commit out (no agent), seals a fresh diff, receipt and proof. When that
 * check passes and the project's review switch is on, the one automatic review
 * is queued for the new attempt (build-review.ts regateAttempt). Used by `task regate` (an operator's yes) and by
 * the automatic single rerun after a failure the change did not cause.
 */
export type RegateRefusal = "no-task" | "no-attempt" | "accepted-result" | "published" | "claimed" | "not-approved" | "not-rejected";
export function regateTask(
  store: Store,
  taskId: string,
  now: Date,
  approval: { kind: "operator"; name: string; token: string } | { kind: "mode"; name: string; modeDigest: string }
    // The release's own standing approval (check-failure.ts recheckReleaseTask, after a failure the plane confirmed as
    // infrastructure): only a prepared release candidate, whose scope and approval are kept exactly as they are.
    | { kind: "release"; name: string },
): { ok: true; run: number; head: string } | { ok: false; reason: RegateRefusal; message: string } {
  const ref = store.lookupRef(taskId);
  if (ref === null) return { ok: false, reason: "no-task", message: `no task ${taskId}` };
  const last = store.lastBuilderRun(ref.id);
  if (last === null || !last.headRevision) return { ok: false, reason: "no-attempt", message: `${taskId} has no finished attempt to rerun the check on` };
  const verdict = store.proofVerdictFor(last.id);
  if (verdict !== null && (verdict.verdict === "verified" || verdict.verdict === "attested")) return { ok: false, reason: "accepted-result", message: `${taskId}'s last result already reads ${verdict.verdict}; there is nothing to rerun` };
  if (store.proofAcceptance(last.id) !== null) return { ok: false, reason: "accepted-result", message: `${taskId}'s last result was accepted by an operator` };
  // Rejected: the proof was refuted, or the machine never got a passing
  // gate (a timed-out check reads "short", not "refuted"). A short verdict
  // whose gate passed is a result awaiting review, not one to rerun.
  const machinePassed = verdict?.machineVerdict === "verified" || verdict?.machineVerdict === "attested";
  if (verdict === null || !(verdict.verdict === "refuted" || (verdict.verdict === "short" && !machinePassed))) {
    return { ok: false, reason: "not-rejected", message: `${taskId}'s last result is still being assessed; wait for it or stop it` };
  }
  // A pushed or opened branch is revised through its pull request, never
  // rerun underneath it; a live claim means an attempt is still running.
  const publication = store.publicationForRun(last.id);
  if (publication !== null && (publication.state === "pushed" || publication.state === "opened")) return { ok: false, reason: "published", message: `${taskId}'s last result is published; revise it through its pull request` };
  if (store.hasLiveClaim(ref.id, now)) return { ok: false, reason: "claimed", message: `a runner holds ${taskId} right now — wait for the attempt to end, or stop it` };
  const scope = store.getScope(taskId);
  if (scope === null) return { ok: false, reason: "no-attempt", message: `${taskId} has no scope` };
  const head = last.headRevision;
  const actor = approval.kind === "operator" ? approval.name : approval.kind === "release" ? approval.name : `mode ${approval.name}`;
  // A release task: signed terms or a release check purpose (pipeline-speed.md, P0), each sealed with the approval.
  if (approval.kind === "release" && ((scope.candidate ?? null) === null || !releaseCheckScope(scope))) {
    return { ok: false, reason: "not-approved", message: `${taskId} isn't a release candidate; only a release reruns under its own approval` };
  }
  // A prepared candidate (a release gate, the nightly check) already names the approved commit, and the builder loads
  // exactly its tree on every attempt. The rerun keeps that scope and its approval as they are: nothing is proposed or
  // sealed again, so a regate can never swap the approved commit, its release terms or the person's yes for others
  // (2026-10-27: a regate rewrote release-0.9.73's candidate to its own build commit and the release refused it).
  if ((scope.candidate ?? null) !== null || releaseCheckScope(scope)) {
    const candidate = scope.candidate ?? null;
    if (candidate === null || scope.approvedDigest !== scope.digest || last.scopeDigest !== scope.digest) {
      return { ok: false, reason: "not-approved", message: `${taskId}'s approved commit or scope changed since attempt #${last.id}, or its approval no longer stands; approve its scope again instead` };
    }
    // A release's task runs again only while its one approval still stands for it (the dispatch would refuse it anyway).
    const release = liveReleaseOf(store, taskId, "dispatch", now);
    if (release.applies && !release.ok) return { ok: false, reason: "not-approved", message: `${taskId} can't run again: ${release.why}` };
    // Any other seal stands only while its authority does (an expired mode, a revoked approver): the queue would never
    // dispatch it, so the regate says so instead of queueing a rerun that can't start.
    if (!store.modeApprovalLive(ref.id, now)) return { ok: false, reason: "not-approved", message: `${taskId}'s approval no longer stands; approve its scope again instead` };
    return store.transact(() => {
      if (store.getTask(taskId)?.state !== "queued") {
        const queued = store.requeueTask(taskId, actor, now);
        if (!queued.ok) {
          const why: Record<string, RegateRefusal> = { claimed: "claimed", "accepted-result": "accepted-result", published: "published" };
          return { ok: false as const, reason: why[queued.reason] ?? "not-rejected", message: `${taskId} could not be queued again: ${queued.reason}` };
        }
      }
      store.addRunNote(last.id, "Toolroll", `The check will run again on the approved commit ${candidate.slice(0, 7)}, under the same approval, as a new attempt, ${approval.kind === "operator" ? `on ${approval.name}'s say-so` : approval.kind === "release" ? "because Toolroll confirmed the failure was its own infrastructure, not the code" : "automatically once, because the failure was outside this change"}.`, now);
      return { ok: true as const, run: last.id, head: candidate };
    });
  }
  return store.transact(() => {
    const proposed = propose(store, {
      taskId, goal: scope.goal, outOfScope: scope.outOfScope, touches: scope.touches, budgetMicrousd: scope.budgetMicrousd,
      acceptance: scope.acceptance, qualityMode: scope.qualityMode ?? "default",
      candidate: head, now,
    });
    let sealed = false;
    if (approval.kind === "operator") sealed = approve(store, taskId, approval.name, now, proposed.digest, approval.token).ok;
    else if (approval.kind === "mode") sealed = store.sealScopeApproval(taskId, actor, now, {}, { kind: "mode", modeDigest: approval.modeDigest });
    if (!sealed) return { ok: false as const, reason: "not-approved" as const, message: `${taskId}'s rerun scope could not be approved` };
    // A finished task returns to the queue; one already queued (a park, a
    // stop) simply dispatches with the rerun scope on its next turn.
    if (store.getTask(taskId)?.state !== "queued") {
      const queued = store.requeueTask(taskId, actor, now);
      if (!queued.ok) {
        const why: Record<string, RegateRefusal> = { claimed: "claimed", "accepted-result": "accepted-result", published: "published" };
        return { ok: false as const, reason: why[queued.reason] ?? "not-rejected", message: `${taskId} could not be queued again: ${queued.reason}` };
      }
    }
    store.addRunNote(last.id, "Toolroll", `The check will run again on this exact commit (${head.slice(0, 7)}) as a new attempt, ${approval.kind === "operator" ? `on ${approval.name}'s say-so` : "automatically once, because the failure was outside this change"}.`, now);
    return { ok: true as const, run: last.id, head };
  });
}

export type RepairTrigger =
  | { kind: "drafted"; draftTaskId: string; attempt: number; approved: boolean }
  | { kind: "stopped"; reason: RepairStopReason }
  /** The check runs once more on the same commit, with no agent: the failure looked unrelated to the change. */
  | { kind: "rerun" }
  | { kind: "none" };

/**
 * An explicitly requested repair from saved check or historical review findings.
 * Automatic calls are retired. Composes at
 * most one durable revision draft naming exactly the unmet criterion ids,
 * inheriting the source scope and rubric verbatim — or settles the chain
 * at one of its four independent stops (integrity, no-progress, attempts
 * cap; the fourth — existing spend/run rails — is the ordinary tick's own
 * job once a mode-approved draft dispatches as a normal builder run).
 *
 * Never dispatches anything itself: a mode-authorized draft is
 * auto-APPROVED here, but still builds through the ordinary tick, under
 * the ordinary rails and strikes — this function only ever composes a
 * task and, at most, one scope approval.
 */
export function maybeTriggerRepair(store: Store, repo: string, evidenceRoot: string, sourceRunId: number, verdict: ProofVerdict, now: Date, cause: "review" | "verification" = "review", automatic = false): RepairTrigger {
  if (verdict !== "short" && verdict !== "refuted") return { kind: "none" };
  // A review's findings go to the lead, and a person asks for their repair. A failed check is the one automatic road
  // (check-repair.ts), and only under a mode a person signed for it, checked below.
  if (automatic && cause !== "verification") return { kind: "none" };
  // One attempt per source run, ever (source_run UNIQUE) — checked first so
  // a re-fired trigger is a silent no-op, never a duplicate.
  if (store.repairChainFor(sourceRunId) !== null) return { kind: "none" };

  const run = store.getRun(sourceRunId);
  if (run === null) return { kind: "none" };
  const stored = store.proofVerdictFor(sourceRunId);
  if (stored === null) return { kind: "none" };
  // THE RERUN STOP (v70): this attempt was a rerun of the same commit — the
  // scope names that commit as its prepared candidate and the commit has
  // been attempted before. The machine has had its one retry; whatever
  // rejected it this time, a failed check or a contradicting review, goes
  // to a person. No repair draft, no third pass, on either road.
  {
    const rerunTask = store.refById(run.taskRef)?.externalId ?? "";
    // A prepared candidate's attempts each record their own commit of the candidate's tree, so a rerun under the same
    // approved scope is the same commit's check even when its head isn't the candidate itself.
    const rerunScope = store.getScope(rerunTask);
    const sameCommit = rerunScope !== null && (rerunScope.candidate === run.headRevision || ((rerunScope.candidate ?? null) !== null && rerunScope.digest === run.scopeDigest));
    if (run.headRevision && sameCommit && store.builderAttemptsAt(run.taskRef, run.headRevision) >= 2) {
      const contradicted = cause === "review";
      store.enqueueNotification({ source: { run: sourceRunId }, dedupeKey: `regate-failed:${sourceRunId}`, kind: "repair-evidence", pushClass: "attention",
        subject: contradicted ? "The rerun on the same commit was contradicted by its review" : "The project check failed again on the same commit",
        body: `Attempt #${sourceRunId} reran commit ${run.headRevision.slice(0, 7)} and ${contradicted ? "its review contradicted the result" : "the approved check failed again"}. No repair task was filed: decide whether the code or the check is wrong, then run \`toolroll task regate ${rerunTask}\` or re-scope a corrected candidate.`,
        link: `/t/${encodeURIComponent(rerunTask)}` }, now);
      return { kind: "none" };
    }
  }
  const direct = stored.matrix.length > 0 && stored.matrix.every(row => row.assessment !== undefined);
  const observation = cause === "review" && direct && !stored.matrix.some(row => row.review?.judgement === "contradicts") && stored.matrix.some(row => row.review?.judgement === "cannot-tell");
  if (cause === "review" && direct && !stored.matrix.some(row => row.review?.judgement === "contradicts") && !observation) return { kind: "none" };
  if (store.applicableStopFor(sourceRunId) !== null || store.activeHolds(run.taskRef, now).length > 0) return { kind: "none" };
  let observationGate: { digest: string; originalBase: string } | undefined;
  if (observation) {
    if (store.refForId(run.taskRef)?.repo !== repo) return { kind: "none" };
    const missing = stored.matrix.filter(row => row.review?.judgement === "cannot-tell");
    const supported = missing.every(row => row.requiredEvidence.includes("check") && !row.requiredEvidence.includes("screenshot") && !row.requiredEvidence.includes("manual-review")) && focusedTestCommandSupported(store.liveVerifyCommand(repo)?.command ?? "");
    if (!supported) {
      store.enqueueNotification({ source: { run: sourceRunId }, dedupeKey: `assessment-evidence:${sourceRunId}`, kind: "repair-evidence", pushClass: "attention", subject: "More evidence is needed", body: missing.flatMap(row => row.detail).join("\n"), link: `/r/${sourceRunId}` }, now);
      return { kind: "none" };
    }
    const gate = verificationEvidence(store, evidenceRoot, sourceRunId);
    const originalBase = originalTaskBase(store, store.externalIdFor(run.taskRef)!);
    if (!gate.ok || !gate.bytes || !originalBase || JSON.parse(gate.bytes).result?.exitCode !== 0 || stored.machineVerdict !== "verified") return { kind: "none" };
    observationGate = { digest: gate.digest, originalBase };
  }
  const mode = store.activeMode(repo, now);
  const terms = mode === null ? null : modeTermsFromJson(mode.termsJson);
  let verification: { sourceRun: number; digest: string } | undefined;
  if (cause === "verification") {
    // A signed repair mode is required for this automatic producer. A person
    // asking (check-repair.ts startCheckRepair) gets an unapproved draft instead.
    if ((automatic && terms?.repairAuto !== true) || run.finishedAt === null || !run.headRevision ||
      (run.outcome !== "built" && run.outcome !== "no-change")) return { kind: "none" };
    const owner = store.refForId(run.taskRef);
    if (owner === null || owner.repo !== repo || store.applicableStopFor(sourceRunId) !== null ||
      store.activeHolds(run.taskRef, now).length > 0 ||
      (!run.committed && !(run.outcome === "no-change" && store.repairChainForDraft(owner.externalId) !== null))) return { kind: "none" };
    const failure = failedVerificationEvidence(store, evidenceRoot, sourceRunId);
    if (failure.kind === "unavailable") {
      store.enqueueNotification({ source: { run: sourceRunId }, dedupeKey: `repair-evidence:${sourceRunId}`, kind: "repair-evidence", pushClass: "attention", subject: "Repair needs complete evidence", body: failure.problem, link: `/t/${encodeURIComponent(store.refById(run.taskRef)?.externalId ?? "")}` }, now);
      return { kind: "none" };
    }
    if (failure.kind !== "failed") return { kind: "none" };
    // A failure the change cannot have caused — the whole gate timing out,
    // or an untouched test's own timeout — is handed to a person, not to
    // another code-writing attempt (2026-09-18: mayhem-spire run 1784
    // drafted a repair for a balance probe the diff never touched).
    const unrelated = unrelatedGateFailure(store, evidenceRoot, failure, sourceRunId);
    if (unrelated !== null) {
      const taskId = store.refById(run.taskRef)?.externalId ?? "";
      // One automatic rerun of the check on the same commit, under the mode
      // that already authorizes automatic repair (a rerun is strictly less
      // than a repair). A second failure on the same commit goes to a person.
      const rerunBefore = run.headRevision ? store.builderAttemptsAt(run.taskRef, run.headRevision) : 0;
      if (mode !== null && terms?.repairAuto === true && run.headRevision && rerunBefore < 2) {
        const rerun = regateTask(store, taskId, now, { kind: "mode", name: mode.name, modeDigest: mode.digest });
        if (rerun.ok) {
          store.enqueueNotification({ source: { run: sourceRunId }, dedupeKey: `regate:${sourceRunId}`, kind: "repair-evidence",
            subject: unrelated.kind === "gate-timed-out" ? "The project check ran out of time; running it once more" : "A slow test outside this change failed the check; running it once more",
            body: `${gateFailureSummary(unrelated)} The check runs again once on the same commit ${run.headRevision.slice(0, 7)}, with no agent. If it fails again, a person decides.`,
            link: `/t/${encodeURIComponent(taskId)}` }, now);
          return { kind: "rerun" };
        }
      }
      store.enqueueNotification({ source: { run: sourceRunId }, dedupeKey: `repair-unrelated:${sourceRunId}`, kind: "repair-evidence", pushClass: "attention",
        subject: unrelated.kind === "gate-timed-out" ? "The project check ran out of time" : "A slow test outside this change failed the project check",
        body: describeGateFailure(unrelated, taskId), link: `/t/${encodeURIComponent(taskId)}` }, now);
      return { kind: "none" };
    }
    verification = { sourceRun: sourceRunId, digest: failure.digest };
  }
  const unresolved = stored.matrix
    .filter(row => cause === "review" && direct ? row.review?.judgement === (observation ? "cannot-tell" : "contradicts") : row.state === "missing" || row.state === "failed")
    .map(row => row.id)
    .sort();
  // The project gate is independent of agent-reported criterion passes.
  // This ledger target is not a new acceptance criterion or a changed verdict.
  if (verification !== undefined && !unresolved.includes("project checks")) unresolved.push("project checks");
  unresolved.sort();
  if (unresolved.length === 0) return { kind: "none" };

  const brief = store.refById(run.taskRef);
  const ref = brief === null ? null : store.lookupRef(brief.externalId);
  if (ref === null) return { kind: "none" };

  // Never repair: a scout task (a report, not a branch — nothing to build
  // back into).
  if (ref.deliverable === "report") return { kind: "none" };
  // Never repair: a run already published or holding a merge blocker.
  const publication = store.publicationForRun(sourceRunId);
  if (publication !== null && !(verification !== undefined && publication.state === "intended" && publication.attempts === 0)) return { kind: "none" };
  // Never repair: a task with an open decision or a pending steering note.
  if (store.decisionsForTask(ref.id).some(d => d.state === "open" || d.state === "expired")) return { kind: "none" };
  if (store.pendingSteerCount(ref.id) > 0) return { kind: "none" };
  // Never repair: a run whose proof was already accepted.
  if (store.proofAcceptance(sourceRunId) !== null) return { kind: "none" };

  const task = store.getTask(ref.externalId);
  const scope = store.getScope(ref.externalId);
  if (task === null || scope === null) return { kind: "none" };

  // THE LINEAGE (contract handoff task 2): the chain this task CONTINUES
  // is found through its revision ancestry, not only its own draft row —
  // an annotation or CI detour between two repair attempts keeps the
  // root, the attempts already spent, and the remaining automatic bound.
  // The next attempt number is one past the chain's highest, whichever
  // branch spent it; nothing resets because a person annotated a draft.
  const lineage = store.repairLineageOf(ref.externalId);
  if (lineage.problem !== undefined) {
    store.enqueueNotification({ source: { run: sourceRunId }, dedupeKey: `repair-lineage:${sourceRunId}`, kind: "repair-lineage", subject: `${ref.externalId}: repair ancestry needs attention`, body: lineage.problem, link: `/t/${encodeURIComponent(ref.externalId)}` }, now);
    return { kind: "stopped", reason: "repair-refused-integrity" };
  }
  const priorChain = lineage.continues;
  const rootTask = lineage.rootTask;
  const attempt = lineage.attempts.reduce((highest, row) => Math.max(highest, row.attempt), 0) + 1;

  const auto = terms?.repairAuto === true;
  const basis: "human" | "mode" = auto ? "mode" : "human";
  const modeDigest = auto && mode !== null ? mode.digest : null;
  /** Settle the row this task continues when it is still open; a stop
   * with no open row to settle records its own settled row instead. */
  const settleOrRecord = (outcome: "integrity-refused" | "no-progress" | "attempts-spent") => {
    if (priorChain !== null && priorChain.outcome === "drafted") store.settleRepairChain(priorChain.id, outcome, now);
    else store.recordRepairStop({ rootTask, sourceRun: sourceRunId, attempt, basis, modeDigest, unresolved, outcome }, now);
  };

  // THE INTEGRITY STOP (unconditional, both roads): a refutation that lies
  // about the signed terms is never handed back to the same machine
  // unattended — park for a human instead.
  if (isIntegrityRefutation(stored.reasons)) {
    settleOrRecord("integrity-refused");
    return { kind: "stopped", reason: "repair-refused-integrity" };
  }

  // THE NO-PROGRESS STOP (unconditional, both roads): two consecutive
  // attempts that fail to strictly shrink the unresolved set.
  if (priorChain !== null) {
    const history = store.repairChainForRoot(rootTask).map(row => [...row.unresolved].sort());
    const sequence = [...history, unresolved];
    if (sequence.length >= 3) {
      const last = sequence[sequence.length - 1]!;
      const mid = sequence[sequence.length - 2]!;
      const first = sequence[sequence.length - 3]!;
      if (!strictlyShrunk(mid, last) && !strictlyShrunk(first, mid)) {
        settleOrRecord("no-progress");
        return { kind: "stopped", reason: "repair-no-progress" };
      }
    }
  }

  // THE ATTEMPT CAP: bounds only the AUTOMATIC road (a mode's signed
  // repairMaxAttempts) — the default road's loop is already bounded by
  // requiring a fresh human "yes" for every attempt.
  if (auto && terms !== null && attempt > terms.repairMaxAttempts) {
    settleOrRecord("attempts-spent");
    return { kind: "stopped", reason: "repair-attempts-spent" };
  }

  // THE DRAFT: no log content, no new instructions — exactly the unmet
  // ids, their matrix detail sentences, and the reviewer's own
  // contradiction notes.
  const contradictions = store.criterionReviewsFor(sourceRunId).filter(one => one.judgement === "contradicts");
  const unresolvedDetail = stored.matrix.filter(row => unresolved.includes(row.id)).map(row => ({ id: row.id, statement: row.statement, detail: row.detail }));
  const draftBrief = {
    schema: 1 as const,
    kind: observation ? "evidence-observation" as const : "criterion-repair" as const,
    sourceTask: ref.externalId,
    sourceRun: sourceRunId,
    sourceScopeDigest: scope.digest,
    head: run.headRevision,
    rootTask,
    attempt,
    unresolved: unresolvedDetail,
    reviewerContradictions: contradictions.map(one => ({ id: one.criterionId, author: one.author, note: one.note })),
    ...(verification === undefined ? {} : { verification }),
    ...(observationGate === undefined ? {} : { originalBase: observationGate.originalBase, gateDigest: observationGate.digest }),
  };
  const briefBytes = Buffer.from(JSON.stringify(draftBrief, null, 2), "utf8");
  const key = writeEvidenceFile(evidenceRoot, sourceRunId, `repair-brief-${sourceRunId}-${attempt}.json`, briefBytes);
  // The draft files through the ONE revision boundary: the source's goal,
  // exclusions, touches, rubric, risk, quality, posture, budget, overrides
  // and pins are read from the SOURCE ROWS inside the seal — the scope
  // read above is only the digest this draft binds to, re-proved there.
  const drafted = store.openRepairDraft(
    {
      source: { task: ref.externalId, run: sourceRunId, scopeDigest: scope.digest },
      brief: { evidenceRoot, key, sha256: createHash("sha256").update(briefBytes).digest("hex"), bytes: briefBytes.length, capture: "machine-authored repair brief (exit 0)" },
      child: {
        title: observation ? `Collect missing evidence for ${ref.externalId}` : verification === undefined ? `repair ${ref.externalId}: ${unresolved.length} criteri${unresolved.length === 1 ? "on" : "a"} unmet` : `Fix failed checks for ${ref.externalId}`,
        repair: observation ? `Collect only the missing observations for ${unresolved.join(", ")}. Keep the saved candidate unchanged. The machine runs supported focused test observations and reuses its intact passing gate; a fresh review assesses the added evidence.` : verification === undefined ? `repair exactly the unmet criteria named below; a comment cannot widen the scope. Unmet: ${unresolved.join(", ")}.` : "Diagnose the saved failed project check and repair within the original scope. Preserve the acceptance criteria and verification command; the revision brief binds the exact failure evidence.",
      },
      rootTask,
      attempt,
      basis,
      modeDigest,
      unresolved,
    },
    now,
  );
  if (!drafted.ok) return { kind: "none" };

  let approved = false;
  if (auto && mode !== null) {
    const draftScope = store.getScope(drafted.id);
    // A scope whose profile could not resolve is unapprovable by the human
    // road; the mode road refuses the same way — the draft stays honestly
    // unapproved rather than sealing an approval nobody could act on.
    if (draftScope?.profileState === "resolved") {
      approved = store.sealScopeApproval(drafted.id, `mode ${mode.name}`, now, {}, { kind: "mode", modeDigest: mode.digest });
    }
  }
  if (observation && !approved) store.enqueueNotification({ source: { run: sourceRunId }, dedupeKey: `assessment-evidence:${sourceRunId}`,
    kind: "repair-evidence", pushClass: "attention", subject: "Review evidence collection", body: "A follow-up is ready to collect the missing observations without changing the saved code.", link: `/t/${encodeURIComponent(drafted.id)}` }, now);
  return { kind: "drafted", draftTaskId: drafted.id, attempt, approved };
}
