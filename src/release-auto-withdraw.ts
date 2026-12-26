import { chatControlHref } from "./chat-controls.js";
import { AUTO_WITHDRAWN_ACTION, LIVE_RELEASE_STATES, releaseAuthorityOfTask } from "./release-authority.js";
import { releaseOperations, revokeRelease, withdrawApproval, type Store } from "./store.js";

/** Inside the settings write transaction. An issued merge still needs its own reconciliation. */
export function withdrawAutoApprovals(store: Store, repo: string, by: string, now: Date,
  reason: "Turbo mode changed" | "Automatic release approval was turned off"): string[] {
  const withdrawn: string[] = [];
  const sealed = store.handle.prepare(`SELECT s.task_id FROM task_scope s JOIN task_ref r ON r.external_id = s.task_id AND r.backend = 'built-in'
      WHERE r.repo = ? AND s.approved_at IS NOT NULL AND s.approval_basis IN ('auto-check', 'auto-green')`).all(repo).map(row => String(row["task_id"]));
  for (const taskId of sealed) {
    const a = releaseAuthorityOfTask(store, taskId)?.authority ?? null;
    if (a !== null && a.state === "merged") continue;
    if (a !== null && a.state === "merge-reserved") {
      // A merge already issued (running, or its outcome unknown) is genuinely in flight: it finishes through its own
      // reconciliation. One only reserved, never issued, is stopped for good here, so it can't come back.
      const issued = releaseOperations(store, a.id).some(op => op.kind === "merge" && (op.state === "running" || op.state === "unknown" || op.state === "succeeded"));
      if (issued) {
        // In flight: it reconciles on its own (merged finishes; failed goes back to deploying) — but the seal is
        // withdrawn now, so a failed merge never regains the automatic approval, even with the setting back on.
        withdraw(store, taskId, now);
        continue;
      }
      store.handle.prepare("UPDATE release_authority SET state = 'revoked', ended_at = ?, ended_by = ?, rev = rev + 1 WHERE id = ? AND rev = ?")
        .run(now.toISOString(), `${by}: ${reason}`, a.id, a.rev);
      store.recordAction({ at: now.toISOString(), actor: by, repo: a.repo, taskId, runId: null, action: "release revoked", outcome: "revoked", source: "work", detail: `release ${a.id}: ${reason} before its merge was issued` });
    } else if (a !== null && LIVE_RELEASE_STATES.includes(a.state)) revokeRelease(store, a.id, `${by}: ${reason}`, now);
    unseal(store, taskId, now);
    withdrawn.push(taskId);
    store.enqueueNotification({ dedupeKey: `release-auto-withdrawn:${taskId}:${now.toISOString()}`, kind: "release-auto", subject: "Release needs your approval",
      body: `${reason}. Approve this release with your passkey.`, link: chatControlHref("task", taskId), source: { taskRef: store.lookupRef(taskId)!.id } }, now);
  }
  return withdrawn;
}

/** Take back an automatic seal for good: the task asks a person again (its result, if any, is kept), and its evidence is
 * marked withdrawn, so no later reading — the setting turned on again included — lets it stand. */
export function unseal(store: Store, taskId: string, now: Date): void {
  withdraw(store, taskId, now);
  withdrawApproval(store, { where: "WHERE task_id = ? AND approval_basis IN ('auto-check', 'auto-green')", args: [taskId] },
    { basisAfter: null, clearRoute: true, clearModeDigest: true });
}

/** Mark a task's automatic seal's evidence withdrawn for good (its seal row may stay while an issued merge reconciles). */
function withdraw(store: Store, taskId: string, now: Date): void {
  const sealedWith = store.handle.prepare("SELECT mode_digest FROM task_scope WHERE task_id = ? AND approval_basis IN ('auto-check', 'auto-green')").get(taskId)?.["mode_digest"];
  if (typeof sealedWith === "string") store.recordAction({ at: now.toISOString(), actor: "toolroll", repo: store.lookupRef(taskId)?.repo ?? null, taskId, runId: null, action: AUTO_WITHDRAWN_ACTION, outcome: sealedWith, source: "work" });
}
