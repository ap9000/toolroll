/**
 * v102: what a result actually changed, read from the build's sealed diff
 * inventory, and whether a result that changed protected files may go out.
 * Completion and publication share this so neither can be the gap.
 */
import type { Run, Store } from "./store.js";
import { readVerifiedArtifact } from "./evidence.js";

/** The ledger action a person's (or lead's) completion of a result writes. */
export const COMPLETION_ACTION = "assignment handoff checked";

/** The ledger action Toolroll's own pull request merge writes (pull-request-flow.ts). */
export const MERGED_ACTION = "pull request merged";

/** The actor of an automatic completion: the result's work already landed (landed-cleanup.ts). Its ledger detail is
 * the plain-English reason ("its pull request merged"), the one place every surface reads it from. */
export const LANDED_ACTOR = "system:landed";

/** The actor of a green result Toolroll finished on its own in Fast mode (auto-finish.ts): a machine, never a person,
 * so it is never the second person on protected work and never a fast start's Accept. */
export const AUTO_FINISH_ACTOR = "toolroll:auto-finish";

/** Who may complete a result, as a completion's ledger actor: a person, a lead, Toolroll when the work landed, or
 * Toolroll finishing a green result in Fast mode. */
export const COMPLETER_ACTOR = /^(?:(?:operator|coordinator|lead):.+|system:landed|toolroll:auto-finish)$/;

/** Whether a completion's actor is Toolroll finishing a green result on its own. */
export const finishedAutomatically = (actor: string | null | undefined): boolean => actor === AUTO_FINISH_ACTOR;

/** Why Toolroll marked a result complete, from its completion's actor and detail; null for a person's completion. */
export function landedReasonOf(actor: string | null | undefined, detail: string | null | undefined): string | null {
  return actor === LANDED_ACTOR ? detail?.trim() || "its work is already in main" : null;
}

/** Whether a task's family is marked complete. Completion is recorded on the
 * family's root against its current version's latest result, so the root, a
 * superseded revision and the current version all read Complete together. */
export function familyCompleted(store: Store, taskId: string): boolean {
  const family = store.taskFamilyOf(taskId, null, true);
  return store.handle.prepare(`SELECT 1 AS hit FROM action_ledger INDEXED BY work_completion
    WHERE task_id IN (?, ?) AND action = ? AND source = 'work'
      AND run_id = (SELECT run.id FROM run INDEXED BY work_result WHERE run.task_ref = ?
        AND run.finished_at IS NOT NULL AND run.role IN ('builder','scout') ORDER BY run.id DESC LIMIT 1) LIMIT 1`)
    .get(taskId, family?.root.id ?? taskId, COMPLETION_ACTION, family?.current.refId ?? store.lookupRef(taskId)?.id ?? -1) !== undefined;
}

/** A run's pull request: when it merged (null: not merged), at which head, and its number. */
export type PullRequestMerge = { run: number; mergedAt: string | null; headSha: string; number: number | null };

/** A merged merge intent for the pull request's own head: Toolroll merged exactly that commit. */
const INTENT_MERGED_AT = `(SELECT MIN(COALESCE(i.settled_at, i.created_at)) FROM merge_intent i WHERE i.publication = p.id AND i.state = 'merged' AND i.head_sha = p.head_sha)`;

/**
 * Proof the pull request merged at its recorded head, never at a commit pushed on top of it: (a) a merged merge intent
 * for that head; (b) the PR watch's merged observation (state 'none', written when it saw MERGED or CLOSED) names that
 * head; or (c) Toolroll's own merge left its ledger row for the run and no observation names another head (a merge from
 * Toolroll checks GitHub's head first, or merges with --match-head-commit). A reserved observation not yet read has an
 * empty head and names nothing.
 */
const MERGED_HEAD_PROVEN = `(${INTENT_MERGED_AT} IS NOT NULL
    OR EXISTS (SELECT 1 FROM ci_observation o WHERE o.github_repo = p.github_repo AND o.pr_number = p.pr_number AND o.state = 'none' AND o.head_sha = p.head_sha)
    OR (EXISTS (SELECT 1 FROM action_ledger l WHERE l.run_id = p.run AND l.action = '${MERGED_ACTION}')
      AND NOT EXISTS (SELECT 1 FROM ci_observation o WHERE o.github_repo = p.github_repo AND o.pr_number = p.pr_number AND o.state = 'none' AND o.head_sha <> '' AND o.head_sha <> p.head_sha)))`;

/**
 * The merged test, one for every reader: an opened pull request merged on GitHub (the PR watch saw MERGED, or its
 * follow-up recorded the merge) or through Toolroll (a merged merge intent for the pull request's own head), and only
 * when the merged head is proven to be the recorded one. When: the follow-up's merge time, else the intent's, else when
 * the watch saw it.
 */
const PULL_REQUEST_MERGE = `SELECT p.run AS run, p.head_sha AS head_sha, p.pr_number AS number,
    CASE WHEN p.state <> 'opened' OR NOT ${MERGED_HEAD_PROVEN} THEN NULL ELSE COALESCE(f.merged_at, ${INTENT_MERGED_AT},
      CASE WHEN p.remote_state = 'MERGED' THEN p.updated_at END) END AS merged_at
  FROM publication p LEFT JOIN pull_request_follow f ON f.publication = p.id`;

const mergeOf = (row: Record<string, unknown>): PullRequestMerge => ({ run: Number(row["run"]), mergedAt: row["merged_at"] === null ? null : String(row["merged_at"]),
  headSha: String(row["head_sha"]), number: row["number"] === null ? null : Number(row["number"]) });

/** One run's pull request and whether it merged, or null when the run has none. */
export function pullRequestMerge(store: Store, runId: number): PullRequestMerge | null {
  const row = store.handle.prepare(`${PULL_REQUEST_MERGE} WHERE p.run = ?`).get(runId);
  return row === undefined ? null : mergeOf(row);
}

/** A task's current result (its newest finished build or scout run, the one completion is recorded against), and when
 * that exact head's pull request merged (null: not merged, merged at another head, or work came after it). */
export type CurrentResult = { run: number; head: string | null; finishedAt: string; mergedAt: string | null };

/**
 * Every task's current result, by task_ref id, read in one pass. A merge belongs to the run and head it merged: it
 * counts only while that run is still the newest work on its task. A later build or scout run is a new current result,
 * whose own pull request has to merge; a repair run that finished after it with another (or an unknown) head makes it
 * wait for review again, and one at the merged head changes nothing. (A repair of the build itself runs while that
 * build is open, so it finishes before it and is part of its result.)
 */
export function currentResults(store: Store): Map<number, CurrentResult> {
  const out = new Map<number, CurrentResult>();
  const rows = store.handle.prepare(`SELECT res.task_ref AS ref, res.id AS id, res.head_revision AS head, res.finished_at AS finished_at
    FROM run res WHERE res.id IN (SELECT MAX(x.id) FROM run x WHERE x.finished_at IS NOT NULL AND x.role IN ('builder','scout') GROUP BY x.task_ref)`).all();
  const merges = new Map(store.handle.prepare(`${PULL_REQUEST_MERGE} WHERE p.run IN (SELECT MAX(x.id) FROM run x WHERE x.finished_at IS NOT NULL AND x.role IN ('builder','scout') GROUP BY x.task_ref)`)
    .all().map(row => [Number(row["run"]), mergeOf(row)]));
  // Finished repair runs, by task: work that may have come after its result.
  const repairs = new Map<number, { finishedAt: string; head: string | null }[]>();
  for (const row of store.handle.prepare("SELECT task_ref AS ref, finished_at, head_revision AS head FROM run WHERE role = 'repair' AND finished_at IS NOT NULL").all()) {
    const ref = Number(row["ref"]);
    repairs.set(ref, [...repairs.get(ref) ?? [], { finishedAt: String(row["finished_at"]), head: row["head"] === null ? null : String(row["head"]) }]);
  }
  for (const row of rows) {
    const ref = Number(row["ref"]), run = Number(row["id"]), head = row["head"] === null ? null : String(row["head"]), finishedAt = String(row["finished_at"]);
    const merge = merges.get(run);
    const workedOn = (repairs.get(ref) ?? []).some(one => one.finishedAt > finishedAt && one.head !== head);
    out.set(ref, { run, head, finishedAt, mergedAt: merge !== undefined && head !== null && merge.headSha === head && !workedOn ? merge.mergedAt : null });
  }
  return out;
}

/** The files a build changed, renames on both sides; null when the inventory can't be read whole. */
export function changedFilesOf(store: Store, runId: number, root: string): string[] | null {
  const stat = store.artifactsFor(runId).find(one => one.kind === "diff-stat");
  if (stat === undefined || stat.truncated || stat.captureStatus !== "ok") return null;
  const read = readVerifiedArtifact(root, stat);
  if (!read.ok) return null;
  try {
    const inventory = JSON.parse(read.content.toString("utf8")) as { filesTruncated?: boolean; files?: { path?: unknown; renamedFrom?: unknown }[] };
    if (inventory.filesTruncated !== false || !Array.isArray(inventory.files)) return null;
    // A rename changes both places: moving a protected file out of its folder touches it.
    return inventory.files.flatMap(one => [one.path, one.renamedFrom]).filter((path): path is string => typeof path === "string" && path !== "");
  } catch { return null; }
}

/** Everything a result's branch carries: this build's changes and every build of every task it revises (a
 * revision builds on its source's head, so its branch holds the source's commits too). null when any of
 * them can't be read whole. An earlier build with no recorded diff is skipped by default; with
 * `missing: "unknown"` (the local owner's boundary) it is skipped only when its run record proves it committed
 * nothing, and any other one makes the whole answer unknown. */
export function familyChangedFiles(store: Store, taskId: string, runId: number, root: string, options: { missing?: "skip" | "unknown" } = {}): string[] | null {
  const files = new Set<string>();
  const runs = new Map<number, Run | null>([[runId, null]]);
  const chain = store.revisionAncestryStatus(taskId).chain;
  for (const id of chain.length === 0 ? [taskId] : chain) {
    const ref = store.lookupRef(id);
    if (ref === null) continue;
    for (const run of store.runsFor(ref.id)) if ((run.role === "builder" || run.role === "repair") && (id !== taskId || run.id === runId)) runs.set(run.id, run);
  }
  for (const [id, run] of runs) {
    // A build that never recorded a diff contributed nothing to the branch; one whose diff can't be read counts as protected.
    // Under "unknown", a missing inventory proves nothing by itself: only a finished run that committed nothing is skipped.
    if (!store.artifactsFor(id).some(one => one.kind === "diff-stat") && id !== runId) {
      if (options.missing !== "unknown" || (run?.committed === false && run.finishedAt !== null)) continue;
      return null;
    }
    const changed = changedFilesOf(store, id, root);
    if (changed === null) return null;
    for (const file of changed) files.add(file);
  }
  return [...files];
}

/** Why a build's branch must wait before it's pushed (and so before any PR or merge): it (or a task it
 * revises) changed protected files on a one-person approval, and nobody but its approver and requesters
 * has marked it complete. */
export function protectedPublicationHold(store: Store, runId: number, root: string): string | null {
  const run = store.getRun(runId);
  const taskId = run === null ? null : store.externalIdFor(run.taskRef);
  if (taskId === null) return null;
  const changed = familyChangedFiles(store, taskId, runId, root);
  if (store.protectedResultProblem(taskId, changed, null) === null) return null;
  // Only a person's completion counts here (approval policy §1.7a): one a machine credential made, or one from before
  // completions said who made them, never stands as the second person.
  const completers = store.handle.prepare("SELECT DISTINCT actor FROM action_ledger WHERE run_id = ? AND action = ? AND detail = ?").all(runId, COMPLETION_ACTION, COMPLETION_BY_PERSON)
    .map(row => String(row["actor"])).filter(actor => actor.startsWith("operator:")).map(actor => actor.slice("operator:".length));
  if (completers.some(name => store.protectedResultProblem(taskId, changed, name) === null)) return null;
  return "held: it changed protected files on a one-person approval, so it publishes once someone other than its approver marks it complete";
}

/** A completion's mark (v134, approval policy §1.7a): whether a person or a machine credential made it. */
export const COMPLETION_BY_PERSON = "proof person";
export const COMPLETION_BY_MACHINE = "proof machine";
/** An automatic completion's mark: Toolroll finished a green result in Fast mode (auto-finish.ts), as Accept and finish would. */
export const COMPLETION_AUTOMATIC = "finished automatically";

/** Whether this person completing an already-complete result would release a protected publication hold: protected
 * work needs someone other than its approver, no person's completion on record provides it, and this person can. */
export function personCompletionOwed(store: Store, taskId: string, runId: number, receiptDigest: string, person: string, root: string): boolean {
  const changed = familyChangedFiles(store, taskId, runId, root);
  if (store.protectedResultProblem(taskId, changed, null) === null || store.protectedResultProblem(taskId, changed, person) !== null) return false;
  return store.handle.prepare("SELECT 1 FROM action_ledger WHERE run_id = ? AND action = ? AND outcome = ? AND actor = ? AND detail = ?")
    .get(runId, COMPLETION_ACTION, receiptDigest, `operator:${person}`, COMPLETION_BY_PERSON) === undefined;
}
