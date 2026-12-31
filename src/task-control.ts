import { taskNeedsLive } from "./companion/phone-policy.js";
/**
 * Safe task stop and resume (v52): the ONE domain API every surface — the
 * CLI, the authenticated console, the focused chat — speaks, and the fences
 * every execution road consults.
 *
 * The contract, in the operator's words: a stop names one exact active
 * attempt. The first answer is "stop requested", never "stopped" — the
 * request is durable before any process is signalled, and the attempt is
 * SETTLED only once all owned runs ended and retained process witnesses
 * establish exit. A dead worker can leave live subprocesses; recovery
 * keeps that stop pending. Other tasks keep running. The task stays
 * paused across restarts under a hold this stop owns, beside — never over —
 * any hold that already stood. Resume names the same exact attempt, refuses
 * until it is quiescent, lifts only that hold, approves nothing, and lets
 * the next pass re-prove the signed scope, take a fresh claim, and inherit
 * the preserved draft with fresh proof.
 *
 * Nothing here is a second engine: the stop rides the existing run, claim,
 * hold, recovery, and invocation-gateway machinery. This
 * module only names the door and the fence.
 */

import type { StopVia } from "./store.js";
import { existsSync } from "node:fs";
import { checkPasskeyAction, consumePasskeyAction, deviceApprovalWindowMinutes, usesPasskeyLease, verifyBoundPhoneAction, verifyPasskeyLease, type PasskeyActionProof } from "./companion/passkey-gate.js";
import { passkeyProofDetail, type VerbChallengeBinding } from "./companion/webauthn.js";
import { machineActing } from "./scope.js";
import { ownedProcessCount, runOwnerTag, terminateOwnedProcesses } from "./exec.js";
import { diagnoseTaskDispatch, type DispatchDiagnosis } from "./dispatch.js";
import type { Run, RunStop, Store } from "./store.js";

/** How often a running attempt re-reads its stop row while a child runs.
 * A stop is observed within this bound even when the console that filed
 * it lives in another process on the same database. */
export const STOP_WATCH_MS = 1_500;

/**
 * The stop fence, as a predicate: an operator stop applies to the run (its
 * own, or an owning ancestor's), or the caller's own watch-level stop says
 * so. Every road that used to ask `shouldStop?.()` asks this instead.
 */
export function stopRequestedFor(store: Store, runId: number, also?: () => boolean): boolean {
  if (also?.() === true) return true;
  return store.applicableStopFor(runId) !== null;
}

/** The words a road records when a stop wins: who asked, and where the
 * work stays. */
export function stopWords(store: Store, runId: number, worktree: string | null, fallback: string): string {
  const stop = store.applicableStopFor(runId);
  if (stop === null) return fallback;
  const where = worktree === null ? "its evidence is on record" : `the work is preserved in ${worktree}`;
  return `stopped by ${stop.requestedBy} (run #${stop.run}) — ${where}`;
}

/**
 * End every live child THIS process holds for one attempt and its owned
 * descendants — the exact-attempt handle, never a pid read from durable
 * state. Returns how many process groups were signalled.
 */
export function terminateStoppedAttempt(store: Store, runId: number): number {
  let terminated = 0;
  for (const owned of store.ownedRunsOf(runId)) terminated += terminateOwnedProcesses(runOwnerTag(store, owned));
  return terminated;
}

/** Whether this process still tracks a live child for the attempt or any
 * run it owns — the in-process half of "quiescent". */
export function attemptHasLiveChildren(store: Store, runId: number): boolean {
  return store.ownedRunsOf(runId).some(owned => ownedProcessCount(runOwnerTag(store, owned)) > 0);
}

/**
 * Run a child-bearing step under the stop watch: while `body` runs, the
 * run's stop row is re-read every `intervalMs`; the moment a stop applies
 * the run's owned children are killed through their handles and the
 * caller's `onStop` fires once. The body's own settlement then observes
 * the stop through `stopRequestedFor` and seals the attempt as
 * interrupted — this watch never writes an outcome itself.
 */
export async function underStopWatch<T>(
  store: Store,
  runId: number,
  body: () => Promise<T>,
  options: { intervalMs?: number; onStop?: () => void; shouldStop?: () => boolean } = {},
): Promise<T> {
  let fired = false;
  const look = (): void => {
    let applies = false;
    try {
      applies = stopRequestedFor(store, runId, options.shouldStop);
    } catch {
      // A read that cannot reach the database proves nothing; the next
      // beat asks again, and settlement asks one last time.
      return;
    }
    if (!applies) return;
    terminateStoppedAttempt(store, runId);
    // A later asynchronous step may have spawned since the previous beat.
    // Keep stopping children; only the notification is one-shot.
    if (fired) return;
    fired = true;
    try {
      options.onStop?.();
    } catch {
      // The watch's job is the kill; a listener's throw is its own.
    }
  };
  look();
  const timer = setInterval(look, options.intervalMs ?? STOP_WATCH_MS);
  timer.unref?.();
  try {
    return await body();
  } finally {
    clearInterval(timer);
  }
}

// ---- the operator doors ----------------------------------------------------

export type StopRequest = {
  taskId: string;
  runId: number;
  by: string;
  /** `phone` (the iPhone app, ADR 0006 Slice 3 / Wave 2): recorded directly in run_stop via v192. */
  via: StopVia;
  /** A composing confirmation transaction runs this effect only after it commits. */
  deferSignal?: ((signal: () => void) => void) | undefined;
};

export type StopOutcome =
  | { ok: true; stop: RunStop; repeated: boolean; terminated: number; taskId: string }
  | { ok: false; reason: "no-task" | "no-run" | "wrong-task" | "finished" | "not-live" | "publication"; detail: string };

/**
 * The shared stop door. Records the durable request first (one fenced
 * transaction: exact run, still open, this task's current claim, no
 * admitted publication), THEN signals every child this
 * process holds for the attempt. A worker in another process observes the
 * same row through its stop watch within STOP_WATCH_MS.
 */
export function requestTaskStop(store: Store, request: StopRequest, now: Date): StopOutcome {
  const ref = store.lookupRef(request.taskId);
  if (ref === null || store.getTask(request.taskId) === null) {
    return { ok: false, reason: "no-task", detail: `no task \`${request.taskId}\`` };
  }
  const asked = store.requestRunStop({ runId: request.runId, taskRef: ref.id, by: request.by, via: request.via }, now);
  if (!asked.ok) return asked;
  let terminated = 0;
  const signal = (): void => {
    terminated = terminateStoppedAttempt(store, request.runId);
  };
  if (request.deferSignal) request.deferSignal(signal);
  else signal();
  return { ok: true, stop: asked.stop, repeated: asked.repeated, terminated, taskId: request.taskId };
}

export type ResumeRequest = {
  taskId: string;
  runId: number;
  by: string;
  via: StopVia;
  /** `phone` only (ADR 0005 and 0006, `task.resume`): this phone's approvals window, re-proved in the resume's own
   * transaction, or a live passkey assertion for exactly this stop, verified against the stop as it stands and consumed
   * in the same transaction (it then opens the window). A phone without either never resumes. */
  passkey?: { accountName: string; proof: PasskeyActionProof };
  /** The workspace occupancy probe (the worktree pool's `inUse`): a
   * checkout some process still holds is not quiescent, whatever the
   * rows say — the concrete gate names the pid. */
  occupied?: (worktree: string) => { held: boolean; by?: number | string | undefined };
};

export type ResumeOutcome =
  | { ok: true; stop: RunStop; taskId: string; gate: DispatchDiagnosis | null }
  | { ok: false; reason: "no-task" | "no-stop" | "wrong-task" | "stopping" | "already-resumed" | "superseded" | "busy" | "review" | "occupied" | "archived" | "passkey" | "changed"; detail: string };

/**
 * The shared resume door. Refuses in words until the exact stopped attempt
 * is quiescent — settled, every owned run ended, no live claim, its
 * workspace not held by any process this machine can still see — then
 * lifts exactly this stop's hold. `gate` reports what still keeps the
 * next pass from starting work (an approval that must be signed again, a
 * worker that is offline), so a resume that cannot yet start is never
 * mistaken for one that did. A stopped review is refused here and pointed
 * at the explicit bounded review-retry door.
 */
export function resumeTaskStop(store: Store, request: ResumeRequest, now: Date): ResumeOutcome {
  const ref = store.lookupRef(request.taskId);
  if (ref === null || store.getTask(request.taskId) === null) {
    return { ok: false, reason: "no-task", detail: `no task \`${request.taskId}\`` };
  }
  // Resuming is an approval: from a paired iPhone only with a live passkey for exactly this stop (`task.resume`), never a
  // card's tap; a passkey only from the phone, and never under the lead's (or a remote's) chain.
  if (request.via === "phone" && request.passkey === undefined) return { ok: false, reason: "review", detail: PHONE_RESUME_PASSKEY };
  if (request.passkey !== undefined && (request.via !== "phone" || machineActing())) return { ok: false, reason: "review", detail: PHONE_RESUME_PASSKEY };
  const run = store.getRun(request.runId);
  if (run !== null && run.worktree !== null && request.occupied !== undefined) {
    const held = request.occupied(run.worktree);
    if (held.held) {
      return { ok: false, reason: "occupied", detail: `run #${request.runId}'s workspace ${run.worktree} is still held by process ${String(held.by ?? "?")} — nothing resumes until it is gone` };
    }
  }
  if (attemptHasLiveChildren(store, request.runId)) {
    return { ok: false, reason: "stopping", detail: `run #${request.runId} still has a live process this worker is stopping` };
  }
  const resumed = request.passkey === undefined
    ? store.resumeRunStop({ runId: request.runId, taskRef: ref.id, by: request.by, via: request.via }, now)
    : resumeWithPasskey(store, { ...request, passkey: request.passkey }, ref, now);
  if (!resumed.ok) return resumed;
  const gate = diagnoseTaskDispatch(store, request.taskId, now);
  return { ok: true, stop: resumed.stop, taskId: request.taskId, gate: gate === null || gate.condition === "running" ? null : gate };
}

// ---- the projection ---------------------------------------------------------

/**
 * What a surface shows for one task (v52) — the SAME projection on the
 * task page, the focused chat, `task show`, and the status fragment, so no
 * two surfaces can disagree about which exact run a control names:
 *
 *   stop      — an attempt is live; the control names its run.
 *   stopping  — a stop is recorded and not yet settled.
 *   paused    — a settled stop stands on the task's newest attempt.
 *   review-stopped — a review attempt was stopped; "Review again" is the
 *               explicit bounded retry door.
 *   none      — nothing to control.
 */
export type TaskControlView =
  | { kind: "none" }
  | { kind: "stop"; run: number; role: Run["role"] }
  | { kind: "stopping"; run: number; role: Run["role"]; stop: RunStop; unsettledRun: boolean; detail?: string | null }
  | { kind: "paused"; run: number; role: Run["role"]; stop: RunStop; outcome: Run["outcome"]; committed: boolean; worktree: string | null }
  | { kind: "review-stopped"; run: number; sourceRun: number | null; stop: RunStop };

/** The head of a lease group: a run whose parent (if any) ran under a
 * different lease — a builder, a planner, a scout, a recovered-draft
 * successor, a warm park resume; never a repair turn or a correction. */
function isAttemptRoot(store: Store, run: Run): boolean {
  if (run.role === "reviewer") return run.reviewAttempt !== null && run.reviewAttempt !== undefined;
  if (run.parentRun === null) return true;
  return store.getRun(run.parentRun)?.leaseId !== run.leaseId;
}

export function taskControlOf(store: Store, taskRef: number, now: Date): TaskControlView {
  const runs = store.runsFor(taskRef);
  const holding = store.currentLiveLease(taskRef, now);
  const live =
    runs.find(run => run.outcome === null && run.role !== "reviewer" && holding !== null && run.leaseId === holding && isAttemptRoot(store, run)) ??
    runs.find(run => run.outcome === null && run.role === "reviewer" && isAttemptRoot(store, run)) ??
    null;
  if (live !== null) {
    const stop = store.stopOf(live.id);
    if (stop !== null && stop.settledAt === null) return { kind: "stopping", run: stop.run, role: live.role, stop, unsettledRun: true };
    if (stop === null) return { kind: "stop", run: live.id, role: live.role };
  }
  // A stop recorded but unsettled on a run that already ended is still
  // "stopping" — visibly needing attention, never silently paused.
  const pending = store.stopsForTask(taskRef).find(stop => stop.settledAt === null) ?? null;
  if (pending !== null) {
    const run = store.getRun(pending.run);
    return { kind: "stopping", run: pending.run, role: run?.role ?? "builder", stop: pending, unsettledRun: run?.outcome === null, detail: store.stopQuiescenceProblem(pending.run) };
  }
  const newest = runs.find(run => run.role !== "reviewer" && isAttemptRoot(store, run)) ?? null;
  if (newest !== null) {
    const stop = store.stopOf(newest.id);
    if (stop !== null && stop.settledAt !== null && stop.resumedAt === null) {
      return { kind: "paused", run: newest.id, role: newest.role, stop, outcome: newest.outcome, committed: newest.committed === true,
        // A folder idle cleanup removed held nothing uncommitted: a later run makes it again from the branch.
        worktree: newest.worktree !== null && existsSync(newest.worktree) ? newest.worktree : null };
    }
  }
  const newestReview = runs.find(run => run.role === "reviewer" && isAttemptRoot(store, run)) ?? null;
  if (newestReview !== null) {
    const stop = store.stopOf(newestReview.id);
    if (stop !== null && stop.settledAt !== null && stop.resumedAt === null) {
      return { kind: "review-stopped", run: newestReview.id, sourceRun: newestReview.parentRun, stop };
    }
  }
  return { kind: "none" };
}

/** What a resume from the iPhone app without its passkey says (ADR 0006, Slice 3: `task.resume` is the only road). */
export const PHONE_RESUME_PASSKEY = "Resuming needs your passkey. Use Resume on the card, or resume it on your Mac.";

// ---- resume with a passkey (ADR 0005 and 0006, `task.resume`) ------------------------------------------------------

/** The ledger act a passkey resume writes beside the stop it lifts: who, which passkey, which phone, which stop. */
export const RESUME_PROVED_ACTION = "resume proved";

/**
 * THE resume binding: the exact execution, its stopped attempt, and that stop's identity and state (when it was asked
 * for and when it settled), read now. Both the challenge and the gate use it, so the same stop always binds the same
 * bytes; a stop that moved on (resumed, a newer attempt stopped, still settling) binds other bytes or none, and the
 * assertion is refused. Null when nothing here can be resumed.
 */
export function resumeBindingOf(store: Store, taskId: string, runId: number, now: Date): Extract<VerbChallengeBinding, { verb: "resume" }> | null {
  const ref = store.lookupRef(taskId);
  if (ref === null) return null;
  const control = taskControlOf(store, ref.id, now);
  if (control.kind !== "paused" || control.run !== runId || control.stop.settledAt === null || control.stop.resumedAt !== null) return null;
  return { verb: "resume", taskId, runId, stopRequestedAt: control.stop.requestedAt, stopSettledAt: control.stop.settledAt };
}

/** The passkey's side of the resume: the assertion checked against the stop as it stands, then the resume and the
 * challenge's consumption and its proof row in one savepoint, inside one transaction — all of them or none. */
function resumeWithPasskey(store: Store, request: ResumeRequest & { passkey: NonNullable<ResumeRequest["passkey"]> }, ref: { id: number; repo: string | null },
  now: Date): ReturnType<Store["resumeRunStop"]> | { ok: false; reason: "passkey" | "changed"; detail: string } {
  const refused: { result?: { ok: false; reason: "passkey"; detail: string } } = {};
  try {
    return store.deciding(() => store.askAboutResume(request.runId, ref.id), () => {
      const binding = resumeBindingOf(store, request.taskId, request.runId, now);
      if (binding === null) return { ok: false as const, reason: "changed" as const, detail: "This stop changed since you looked. Nothing was resumed." };
      const proof = request.passkey.proof;
      if (usesPasskeyLease(proof)) {
        // The phone's approvals window (owner decision, 2026-11-29), looked up and re-proved here by the gate itself.
        if (taskNeedsLive(store, request.taskId, ref.repo)) return { ok: false as const, reason: "passkey" as const, detail: "Confirm with your passkey." };
        const leased = proof.challenge ? verifyBoundPhoneAction(store, { expectedBinding: binding, verb: "resume", accountName: request.passkey.accountName, repo: ref.repo, proof, now }) : verifyPasskeyLease(store, { verb: "resume", accountName: request.passkey.accountName, repo: ref.repo, proof, now });
        if (!leased.ok) return { ok: false as const, reason: "passkey" as const, detail: leased.message };
        const resumed = store.resumeRunStop({ runId: request.runId, taskRef: ref.id, by: request.by, via: "phone" }, now);
        if (!resumed.ok) return resumed;
        store.recordAction({ at: now.toISOString(), actor: request.passkey.accountName, repo: ref.repo, taskId: request.taskId, runId: request.runId, action: RESUME_PROVED_ACTION,
          outcome: "passkey-fresh", source: "request", detail: passkeyProofDetail({ at: now, provedAtMs: leased.provedAtMs, generation: leased.accountGeneration,
            digest: `${request.runId}@${binding.stopRequestedAt}`, verb: "resume", credentialId: leased.credentialId, pairedDeviceId: leased.deviceId, be: leased.be, bs: leased.bs }) });
        return resumed;
      }
      const checked = checkPasskeyAction(store, { accountName: request.passkey.accountName, repo: ref.repo, verb: "resume", expectedBinding: binding, proof, now });
      if (!checked.ok) {
        return checked.code === "binding_mismatch"
          ? { ok: false as const, reason: "changed" as const, detail: "This stop changed since you looked. Nothing was resumed." }
          : { ok: false as const, reason: "passkey" as const, detail: checked.message };
      }
      return store.savepoint(() => {
        const resumed = store.resumeRunStop({ runId: request.runId, taskRef: ref.id, by: request.by, via: "phone" }, now);
        if (!resumed.ok) return resumed;
        const consumed = consumePasskeyAction(store, checked, { repo: ref.repo, now, startsLease: { minutes: deviceApprovalWindowMinutes(store, checked.deviceId) } });
        if (!consumed.ok) { refused.result = { ok: false, reason: "passkey", detail: consumed.message }; throw refused; }
        store.recordAction({ at: now.toISOString(), actor: request.passkey.accountName, repo: ref.repo, taskId: request.taskId, runId: request.runId, action: RESUME_PROVED_ACTION,
          outcome: "passkey", source: "request", detail: passkeyProofDetail({ at: now, generation: consumed.accountGeneration, digest: `${request.runId}@${binding.stopRequestedAt}`, verb: "resume",
            credentialId: consumed.credentialId, pairedDeviceId: consumed.deviceId, be: consumed.be, bs: consumed.bs }) });
        return resumed;
      });
    }, () => ({ ok: false as const, reason: "changed" as const, detail: "The stop changed. Try again." }));
  } catch (error) {
    if (error === refused && refused.result !== undefined) return refused.result;
    throw error;
  }
}
