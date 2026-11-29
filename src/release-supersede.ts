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
 * Refused once the merge was reserved or happened: that release finishes, it is never started over.
 */
import { requestTaskStop, taskControlOf } from "./task-control.js";
import { archiveTaskFamily, LIVE_RELEASE_STATES, releaseAuthority, revokeRelease, withdrawApproval, type Store } from "./store.js";

export type SupersedeStep = "held" | "stop-requested" | "cancelled" | "approval-withdrawn" | "authority-revoked" | "archived";
export type SupersedeAnswer =
  | { state: "done"; steps: SupersedeStep[] }
  | { state: "stopping"; steps: SupersedeStep[]; why: string }
  | { state: "refused"; why: string; merging: boolean };

/** The words a superseded task's pause and ledger carry. */
const SUPERSEDED = "superseded by a newer release (toolroll release --new)";

/** The next steps of setting one release task aside, as far as is safe now. */
export function supersedeReleaseTask(store: Store, input: { taskId: string; authority: number | null; by: string }, now: Date): SupersedeAnswer {
  const ref = store.lookupRef(input.taskId);
  if (ref === null || store.getTask(input.taskId) === null) return { state: "done", steps: [] };
  const merging = (): string | null => {
    if (input.authority === null) return null;
    const authority = releaseAuthority(store, input.authority);
    return authority !== null && (authority.state === "merge-reserved" || authority.state === "merged") ? `release ${input.authority} already began merging` : null;
  };
  const began = merging();
  if (began !== null) return { state: "refused", why: began, merging: true };
  const steps: SupersedeStep[] = [];
  // 1. Admission stops first, so nothing new starts while the rest happens.
  if (store.handle.prepare("SELECT 1 FROM hold WHERE owner_kind = 'operator' AND owner_id = ?").get(String(ref.id)) === undefined) {
    store.hold(ref.id, SUPERSEDED, null, now);
    steps.push("held");
  }
  // 2. The exact attempt holding the task now, asked to stop; nothing else is settled until it is quiescent.
  const control = taskControlOf(store, ref.id, now);
  if (control.kind === "stop") {
    const asked = requestTaskStop(store, { taskId: input.taskId, runId: control.run, by: input.by, via: "cli" }, now);
    if (!asked.ok && asked.reason !== "finished") return asked.reason === "publication" ? { state: "refused", why: asked.detail, merging: false } : { state: "stopping", steps, why: asked.detail };
    if (asked.ok && !asked.repeated) steps.push("stop-requested");
    return { state: "stopping", steps, why: `build #${control.run} of ${input.taskId} is stopping` };
  }
  if (control.kind === "stopping") return { state: "stopping", steps, why: control.detail ?? `build #${control.run} of ${input.taskId} is still stopping` };
  if (store.hasLiveClaim(ref.id, now)) return { state: "stopping", steps, why: `${input.taskId} still holds a claim` };
  // 3. Quiescent: everything else in one transaction, each part re-checked there.
  return store.transact((): SupersedeAnswer => {
    const late = merging();
    if (late !== null) return { state: "refused", why: late, merging: true };
    const cancelled = store.cancelTask(input.taskId, now, SUPERSEDED);
    if (!cancelled.ok && cancelled.reason === "claimed") return { state: "stopping", steps, why: `${input.taskId} was claimed again` };
    if (cancelled.ok) steps.push("cancelled");
    else if (cancelled.reason !== "already-terminal") return { state: "refused", why: `${input.taskId} couldn't be cancelled (${cancelled.reason})`, merging: false };
    if (withdrawApproval(store, { where: "WHERE task_id = ? AND approved_at IS NOT NULL", args: [input.taskId] }, { basisAfter: null, clearRoute: false, clearModeDigest: false }) > 0) steps.push("approval-withdrawn");
    if (input.authority !== null) {
      const authority = releaseAuthority(store, input.authority);
      if (authority !== null && LIVE_RELEASE_STATES.includes(authority.state)) {
        const revoked = revokeRelease(store, input.authority, input.by, now);
        if (!revoked.ok) return { state: "refused", why: revoked.why, merging: false };
        steps.push("authority-revoked");
      }
    }
    const put = archiveTaskFamily(store, input.taskId, { by: input.by, byKind: "person", rule: null, reason: SUPERSEDED }, now);
    if (put.ok) steps.push("archived");
    else if (put.reason === "live") return { state: "stopping", steps, why: put.message };
    else if (put.reason !== "archived") return { state: "refused", why: put.message, merging: false };
    if (steps.length > 0) store.recordAction({ at: now.toISOString(), actor: input.by, repo: ref.repo, taskId: input.taskId, runId: null, action: "release superseded", outcome: "done", source: "work", detail: steps.join(", ") });
    return { state: "done", steps };
  });
}
