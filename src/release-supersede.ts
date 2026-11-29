/**
 * `toolroll release --new` sets the earlier release aside (self-healing item 12, Codex round 1 finding 5): its task no
 * longer runs, holds an approval or carries a release, so a superseded check never keeps a builder busy or waits in the
 * queue, and nothing can ride its approval afterwards.
 *
 * A recoverable transition, one step per call, each re-read from the plane and safe to repeat: the coordinator records
 * the intent in the earlier journal first, then calls this until it answers `done`; a crash between any two steps ends
 * the same way on the next run.
 *
 * 1. Admission stops (the operator pause on the task): no new attempt of it starts from here.
 * 2. The exact live attempt is asked to stop (task-control.ts requestTaskStop): a durable request first, then its owned
 *    processes. Until every owned run ended and its processes are proved gone, this answers `stopping`.
 * 3. Quiescent: the task is cancelled (refused while a claim is live), its task approval withdrawn, its release authority
 *    revoked (refused once the merge began) and the task put away (refused while it has live work) — the store's own
 *    safeguards, kept — with one ledger row. Its results, checks, evidence and history stay as they are.
 *
 * Bound to the task as the journal recorded it (Codex final review, finding 3): its ref, its scope digest and its release
 * authority's id and generation. Before every write, in the same transaction, that binding is read again: a scope or
 * release that changed since, a merge reserved or done, or release work still in flight refuses, and a refusal inside
 * the final transaction rolls it back whole, so nothing is cancelled or withdrawn by a refused step.
 */
import { requestTaskStop, taskControlOf } from "./task-control.js";
import { archiveTaskFamily, LIVE_RELEASE_STATES, outstandingReleaseOperations, releaseAuthority, releaseAuthorityOfTask, revokeRelease, withdrawApproval, type Store } from "./store.js";

export type SupersedeStep = "held" | "stop-requested" | "cancelled" | "approval-withdrawn" | "authority-revoked" | "archived";
export type SupersedeAnswer =
  | { state: "done"; steps: SupersedeStep[] }
  | { state: "stopping"; steps: SupersedeStep[]; why: string }
  | { state: "refused"; why: string; merging: boolean };
/** The task as the journal recorded it: what every step proves still holds before it writes. */
export type SupersedeBinding = { taskId: string; scopeDigest: string | null; authority: { id: number; generation: number } | null; by: string };

/** The words a superseded task's pause and ledger carry. */
const SUPERSEDED = "superseded by a newer release (toolroll release --new)";

/** A refusal thrown out of a transaction, so it rolls back whole. */
class Refusal extends Error {
  constructor(readonly answer: Extract<SupersedeAnswer, { state: "refused" }>) { super(answer.why); }
}

/** The next steps of setting one release task aside, as far as is safe now. */
export function supersedeReleaseTask(store: Store, input: SupersedeBinding, now: Date): SupersedeAnswer {
  const ref = store.lookupRef(input.taskId);
  if (ref === null || store.getTask(input.taskId) === null) return { state: "done", steps: [] };
  /** Why the task is no longer the one the journal bound (or a merge began, or release work is in flight), or null.
   * Read inside the transaction of the write it guards. */
  const unbound = (): Extract<SupersedeAnswer, { state: "refused" }> | null => {
    const now = store.lookupRef(input.taskId);
    if (now === null || now.id !== ref.id) return { state: "refused", why: `task ${input.taskId} is no longer the one this release recorded`, merging: false };
    const current = releaseAuthorityOfTask(store, input.taskId)?.authority ?? null;
    const recorded = input.authority === null ? null : releaseAuthority(store, input.authority.id);
    for (const one of [current, recorded]) {
      if (one !== null && (one.state === "merge-reserved" || one.state === "merged")) return { state: "refused", why: `release ${one.id} already began merging`, merging: true };
    }
    if ((store.getScope(input.taskId)?.digest ?? null) !== input.scopeDigest) return { state: "refused", why: `task ${input.taskId}'s scope changed since this release recorded it`, merging: false };
    if ((current?.id ?? null) !== (input.authority?.id ?? null) || (current !== null && current.generation !== input.authority!.generation)) {
      return { state: "refused", why: `task ${input.taskId}'s release is no longer the one this release recorded`, merging: false };
    }
    const open = current === null ? [] : outstandingReleaseOperations(store, current.id);
    if (open.length > 0) return { state: "refused", why: `release ${current!.id} still has a ${open[0]!.kind} in flight (operation ${open[0]!.id})`, merging: open.some(one => one.kind === "merge") };
    return null;
  };
  /** One write, after the binding is proved again in its transaction; a refusal rolls that transaction back. */
  const guarded = <T>(write: () => T): T | Extract<SupersedeAnswer, { state: "refused" }> => {
    try {
      return store.transact(() => {
        const refused = unbound();
        if (refused !== null) throw new Refusal(refused);
        return write();
      });
    } catch (error) { if (error instanceof Refusal) return error.answer; throw error; }
  };
  const refusedNow = (value: unknown): value is Extract<SupersedeAnswer, { state: "refused" }> => typeof value === "object" && value !== null && (value as { state?: unknown }).state === "refused";
  const steps: SupersedeStep[] = [];
  // 1. Admission stops first, so nothing new starts while the rest happens.
  const held = guarded(() => {
    if (store.handle.prepare("SELECT 1 FROM hold WHERE owner_kind = 'operator' AND owner_id = ?").get(String(ref.id)) !== undefined) return false;
    store.hold(ref.id, SUPERSEDED, null, now);
    return true;
  });
  if (refusedNow(held)) return held;
  if (held) steps.push("held");
  // 2. The exact attempt holding the task now, asked to stop (its processes signalled only after the request commits);
  //    nothing else is settled until it is quiescent.
  const control = taskControlOf(store, ref.id, now);
  if (control.kind === "stop") {
    let signal: (() => void) | null = null;
    const asked = guarded(() => requestTaskStop(store, { taskId: input.taskId, runId: control.run, by: input.by, via: "cli", deferSignal: run => { signal = run; } }, now));
    if (refusedNow(asked)) return asked;
    (signal as (() => void) | null)?.();
    if (!asked.ok && asked.reason !== "finished") return asked.reason === "publication" ? { state: "refused", why: asked.detail, merging: false } : { state: "stopping", steps, why: asked.detail };
    if (asked.ok && !asked.repeated) steps.push("stop-requested");
    return { state: "stopping", steps, why: `build #${control.run} of ${input.taskId} is stopping` };
  }
  if (control.kind === "stopping") return { state: "stopping", steps, why: control.detail ?? `build #${control.run} of ${input.taskId} is still stopping` };
  if (store.hasLiveClaim(ref.id, now)) return { state: "stopping", steps, why: `${input.taskId} still holds a claim` };
  // 3. Quiescent: everything else in one transaction, all or nothing. Claimed again or live work found: rolled back, and
  //    waited for; any other refusal: rolled back, and refused.
  class Again extends Error { constructor(readonly why: string) { super(why); } }
  try {
    const done = guarded((): SupersedeStep[] => {
      const made: SupersedeStep[] = [];
      const cancelled = store.cancelTask(input.taskId, now, SUPERSEDED);
      if (!cancelled.ok && cancelled.reason === "claimed") throw new Again(`${input.taskId} was claimed again`);
      if (cancelled.ok) made.push("cancelled");
      else if (cancelled.reason !== "already-terminal") throw new Refusal({ state: "refused", why: `${input.taskId} couldn't be cancelled (${cancelled.reason})`, merging: false });
      if (withdrawApproval(store, { where: "WHERE task_id = ? AND approved_at IS NOT NULL", args: [input.taskId] }, { basisAfter: null, clearRoute: false, clearModeDigest: false }) > 0) made.push("approval-withdrawn");
      const authority = input.authority === null ? null : releaseAuthority(store, input.authority.id);
      if (authority !== null && LIVE_RELEASE_STATES.includes(authority.state)) {
        const revoked = revokeRelease(store, authority.id, input.by, now);
        if (!revoked.ok) throw new Refusal({ state: "refused", why: revoked.why, merging: false });
        made.push("authority-revoked");
      }
      const put = archiveTaskFamily(store, input.taskId, { by: input.by, byKind: "person", rule: null, reason: SUPERSEDED }, now);
      if (put.ok) made.push("archived");
      else if (put.reason === "live") throw new Again(put.message);
      else if (put.reason !== "archived") throw new Refusal({ state: "refused", why: put.message, merging: false });
      if (made.length > 0) store.recordAction({ at: now.toISOString(), actor: input.by, repo: ref.repo, taskId: input.taskId, runId: null, action: "release superseded", outcome: "done", source: "work", detail: [...steps, ...made].join(", ") });
      return made;
    });
    if (refusedNow(done)) return done;
    return { state: "done", steps: [...steps, ...done] };
  } catch (error) {
    if (error instanceof Again) return { state: "stopping", steps, why: error.why };
    throw error;
  }
}
