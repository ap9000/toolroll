/**
 * The phone's finishing step for a task, display only: what the task page offers once a result is ready or accepted —
 * open a pull request, merge it, or land it on the project's branch — read from the records the console's task page
 * reads (server/task-views.ts taskPullRequestOf and taskLandingOf, through the same shared readers). It grants nothing:
 * `approval.challenge` reads the exact terms again and binds the passkey to them, and each verb's own domain gate
 * decides again at the act (ADR 0005).
 */

import type { AssignmentAccess } from "../assignment.js";
import { assignmentOf } from "../assignment.js";
import { broughtInOnBranch, keptHandoffOf, landingBranchOf, landingHistoryOf, landingOf, needsLandingReview, publishesThroughPullRequests } from "../local-landing.js";
import { newestPullRequestOf, publishingOf, pullRequestBlocker, type PullRequestView } from "../pull-request-flow.js";
import type { Store, TaskFamily } from "../store.js";

type GitLook = (cwd: string, args: readonly string[]) => string | null;

export type PhoneFinish =
  /** Open a pull request for this result: from a result waiting on review (`accepted: false`: Accept and open one), or
   * for a result already accepted without one. `target` reads "owner/repo into main". */
  | { step: "open-pr"; accepted: boolean; run: number; receipt: string; target: string; canAct: boolean }
  /** The result's pull request: its state in the console's words, and whether Merge is offered (with the full-check
   * words when it would merge without waiting for it). */
  | { step: "merge"; run: number; pr: number | null; url: string | null; state: PullRequestView["state"]; label: string; detail: string;
      method: PullRequestView["mergeMethod"]; base: string | null; canMerge: boolean; anyway: string | null; mergeCommit: string | null; canAct: boolean }
  /** A project without pull requests: where the accepted work stands on its branch, and whether Land or Undo is offered. */
  | { step: "recover"; canAct: boolean }
  | { step: "land"; branch: string | null; landed: string | null; canLand: boolean; canUndo: boolean;
      kept: { commit: string; branch: string; command: string | null } | null; canAct: boolean };

/** The finishing step `viewer` sees for this task, or null when there is none. `canAct`: the viewer is an approver with
 * this project (who may act from the phone at all); the verb's gate proves it again. */
export function phoneFinishOf(store: Store, family: TaskFamily, viewer: string, input: { now: Date; access: AssignmentAccess; evidenceRoot: string; git: GitLook }): PhoneFinish | null {
  const taskId = family.current.id;
  const repo = store.lookupRef(taskId)?.repo ?? null;
  if (repo === null) return null;
  const account = store.accountOf(viewer);
  const canAct = account !== null && account.revokedAt === null && account.role === "approver" && store.accountCanAccess(viewer, repo);
  const publishing = publishingOf(store, repo);

  // A pull request any version opened: its state, and Merge when the console offers it (taskPullRequestOf).
  const view = newestPullRequestOf(store, family.versions.map(one => one.id));
  if (view !== null) {
    return { step: "merge", run: view.runId, pr: view.prNumber, url: view.prUrl, state: view.state, label: view.label, detail: view.detail,
      // The base the pull request was opened on (the sheet reads GitHub's current one before anything is signed).
      method: view.mergeMethod, base: store.publicationForRun(view.runId)?.base ?? null, canMerge: canAct && view.canMerge && view.prNumber !== null,
      anyway: view.fullCheck === null ? null : view.fullCheck.message, mergeCommit: view.mergeCommit, canAct };
  }

  const assignment = assignmentOf(store, taskId, input.now, input.access, input.evidenceRoot);
  const receipt = assignment?.receipt ?? null;
  if (publishing.on) {
    if (assignment === null || receipt === null || store.publicationForRun(receipt.runId) !== null || pullRequestBlocker(store, receipt.runId) !== null) return null;
    const target = `${publishing.githubRepo} into ${publishing.base}`;
    // Accepted without one: Open a pull request (taskPullRequestOf's offer).
    if (assignment.state === "complete") return { step: "open-pr", accepted: true, run: receipt.runId, receipt: receipt.digest, target, canAct };
    // Waiting on review: Accept and open a pull request (task-views.ts pullRequestTargetOf).
    if (assignment.state === "ready-to-check" && !publishing.legacy && receipt.taskId === taskId) {
      return { step: "open-pr", accepted: false, run: receipt.runId, receipt: receipt.digest, target, canAct };
    }
    return null;
  }
  if (publishesThroughPullRequests(store, repo)) return null;

  // Land on the project's branch (taskLandingOf).
  const rootId = family.root.id;
  if (canAct && needsLandingReview(store, repo, rootId)) return { step: "recover", canAct };
  const record = landingOf(store, rootId);
  const complete = assignment?.state === "complete";
  if (!complete && record === null) return null;
  const branch = landingBranchOf(store, repo, null);
  const history = landingHistoryOf(store, repo, rootId, complete ? receipt?.head ?? null : null, input.git);
  if (history !== null && !history.recorded) {
    return { step: "land", branch, landed: history.words, canLand: false, canUndo: canAct && !history.reverted && broughtInOnBranch(store, repo, rootId, input.git), kept: null, canAct };
  }
  const kept = complete && (record === null || record.undone) ? keptHandoffOf(store, repo, rootId, receipt?.head ?? null) : null;
  return {
    step: "land", branch, landed: history?.words ?? null,
    canLand: canAct && complete && (record === null || record.undone) && kept === null,
    canUndo: canAct && record !== null && !record.undone && history?.reverted !== true,
    kept: kept === null ? null : { commit: kept.commit, branch: kept.branch, command: kept.command },
    canAct,
  };
}
