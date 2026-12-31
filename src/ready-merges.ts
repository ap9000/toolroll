import { flexibleMergeRefusal } from "./agent-thread/guards.js";
import { fastPublishProblem } from "./fast-start.js";
import { belongsToRelease } from "./release-authority.js";
import { autoReleaseSealed } from "./release-auto.js";
import { pullRequestViewOf, type MergeMethod } from "./pull-request-flow.js";
import type { Store } from "./store.js";
import { refArchived } from "./task-archive.js";
import { seenTasks } from "./thread-alerts.js";
import type { WorkSummaryAccess } from "./work-summary.js";

/** The most ready merges a phone is told about. */
const MAX_READY_MERGES = 20;

export type ReadyMerge = { run: number; taskId: string; root: { id: string; title: string }; repo: string; base: string; head: string; method: MergeMethod; error: string | null;
  /** When it became ready: its own notice's time, which a later check of the same commit doesn't move. */
  at: string };

/** Pull requests this person can merge now, by the merge's own refusals (pull-request-flow.ts mergePullRequest). A phone's cards, its count and its badge all read them here. Nothing on disk is read. */
export function readyMerges(store: Store, now: Date, access: WorkSummaryAccess, viewer: string, project: string | null): ReadyMerge[] {
  if (store.isDemo()) return [];
  const rows = store.handle.prepare(`SELECT p.run, p.base, p.head_sha, f.merge_error, t.external_id AS task, t.repo,
      COALESCE((SELECT created_at FROM notification WHERE dedupe_key = 'pull-request:' || p.id || ':ready:' || p.head_sha), p.updated_at) AS at
    FROM publication p JOIN pull_request_follow f ON f.publication = p.id JOIN task_ref t ON t.id = p.task_ref AND t.backend = 'built-in'
    JOIN publication_grant g ON g.repo = t.repo AND g.github_repo = p.github_repo AND g.revoked_at IS NULL AND g.merge = 1 AND COALESCE(g.merge_when_green, 0) = 0
    WHERE p.state = 'opened' AND p.pr_number IS NOT NULL AND p.last_check_state = 'passing' AND COALESCE(p.remote_state, '') NOT IN ('MERGED', 'CLOSED') AND f.merge_commit IS NULL AND f.flow_card IS NULL
      AND (? IS NULL OR t.repo = ?) AND NOT EXISTS (SELECT 1 FROM merge_in_flight m WHERE m.publication = p.id AND m.at > ?)
      AND NOT EXISTS (SELECT 1 FROM publication newer WHERE newer.task_ref = p.task_ref AND newer.id > p.id)
      AND NOT EXISTS (SELECT 1 FROM nightly_check n WHERE n.task = t.external_id)
      AND NOT EXISTS (SELECT 1 FROM hold h WHERE h.task_ref = t.id AND h.owner_id LIKE 'project-delete:%' AND (h.until IS NULL OR h.until > ?))
    ORDER BY at, p.id LIMIT ?`).all(project, project, new Date(now.getTime() - 15 * 60_000).toISOString(), now.toISOString(), MAX_READY_MERGES);
  return rows.flatMap((row): ReadyMerge[] => {
    const run = Number(row["run"]), taskId = String(row["task"]), repo = String(row["repo"]), head = String(row["head_sha"]);
    if ((access.repos !== null && !access.repos.includes(repo)) || !store.accountCanAccess(viewer, repo)) return [];
    const family = store.taskFamilyOf(taskId, access.repos, false);
    if (family === null || family.problem !== null || family.current.id !== taskId || family.versions.some(one => belongsToRelease(store, one.id) || autoReleaseSealed(store, one.id))) return [];
    if (flexibleMergeRefusal(store, taskId, "pull-request") !== null || fastPublishProblem(store, taskId, run) !== null) return [];
    const ref = store.lookupRef(taskId), view = pullRequestViewOf(store, run);
    if (ref === null || refArchived(store, ref.id) || view === null || view.state !== "ready" || !view.canMerge || view.fullCheck !== null || store.getRun(run)?.headRevision !== head) return [];
    return [{ run, taskId, root: { id: family.root.id, title: family.root.title }, repo, base: String(row["base"]), head, method: view.mergeMethod, at: String(row["at"]),
      error: row["merge_error"] == null ? null : String(row["merge_error"]) }];
  });
}

/** Those nobody signed in as this person has opened since they became ready, on any device: what the badge adds. */
export function unreadMerges(store: Store, account: string, merges: readonly ReadyMerge[]): number {
  const seen = seenTasks(store, account, merges);
  return merges.filter(one => !seen.has(one.taskId)).length;
}
