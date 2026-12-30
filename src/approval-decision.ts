/** Read-only context for the decision card. Nothing here grants authority or replaces complete approval terms. */
import { approvalDecisionOf, summaryContextOf, type ApprovalDecision } from "./approval-summary.js";
import { currentDocument, planApprovalFor } from "./plan-approval.js";
import { routeFromJson, type PhaseRoute } from "./phase-routing.js";
import { approvalOf, type Scope } from "./scope.js";
import { planProblemsOf, type Store, type TaskRef } from "./store.js";
import { taskArchived } from "./task-archive.js";
import { workStateRows } from "./work-index.js";
import { taskWorkSummaryOf, type WorkSummaryAccess } from "./work-summary.js";

export type DecisionReadContext = {
  evidenceRoot: string;
  access: WorkSummaryAccess;
  viewer: string | null;
  /** The caller's project admission, in addition to its Work allowlist. */
  canSee: (repo: string | null) => boolean;
};

/** How many recent finished tasks the estimate looks through, and how many similar ones are enough for its median. */
const HISTORY_SCAN = 200;
const HISTORY_ENOUGH = 25;

/** The most recent finished tasks, each with the minutes its builds, fixes and reviews took together. One statement. */
export function finishedWork(store: Store): { repo: string | null; deliverable: string; size: string | null; risk: string | null; minutes: number }[] {
  return store.handle.prepare(`WITH recent AS (SELECT id, COALESCE(updated_at, created_at) AS at FROM task WHERE state = 'done' ORDER BY at DESC LIMIT ?)
    SELECT f.repo, f.deliverable, MAX(json_extract(s.proposed_route_json, '$.size.size')) AS size, MAX(json_extract(s.proposed_route_json, '$.risk')) AS risk,
      SUM(ROUND((julianday(r.finished_at) - julianday(r.started_at)) * 1440, 3)) AS minutes
    FROM recent JOIN task_ref f ON f.backend = 'built-in' AND f.external_id = recent.id
      JOIN task_scope s ON s.task_id = recent.id AND json_valid(s.proposed_route_json)
      JOIN run r ON r.task_ref = f.id AND r.role IN ('builder', 'repair', 'reviewer')
    GROUP BY recent.id HAVING SUM(r.role = 'builder') > 0 AND SUM(r.finished_at IS NULL OR julianday(r.finished_at) <= julianday(r.started_at)) = 0
    ORDER BY recent.at DESC`).all(HISTORY_SCAN).map(row => ({
      repo: row["repo"] == null ? null : String(row["repo"]), deliverable: String(row["deliverable"]),
      size: row["size"] == null ? null : String(row["size"]), risk: row["risk"] == null ? null : String(row["risk"]), minutes: Number(row["minutes"]),
    }));
}

/** Similar means the same project, deliverable, sealed size and risk. Unknown size or risk cannot establish similarity. */
export function similarMinutes(finished: ReturnType<typeof finishedWork>, ref: Pick<TaskRef, "repo" | "deliverable">, route: PhaseRoute): number[] {
  return finished.filter(one => one.repo === ref.repo && one.deliverable === ref.deliverable && one.size === route.size?.size && one.risk === route.risk)
    .slice(0, HISTORY_ENOUGH).map(one => one.minutes);
}

export function approvalDecisionFor(store: Store, taskId: string, scope: Scope, now: Date, read: DecisionReadContext): ApprovalDecision {
  const { decision } = decisionAndDeck(store, taskId, scope, now, read);
  // The native stepCardSchema allows 80 characters per advisory line. Send only whole lines that fit.
  // Its separate Goal row still carries the full signed text. Web reads the unrestricted deck below.
  return { ...decision, summary: decision.summary.filter(line => line.length <= 80) };
}

/** The decision and the next one waiting on this person, read from the same deck once: oldest first, wrapping past the
 * end, never this task. `next` is null when nothing else waits; `left` is how many others wait. Browser-only: the
 * generated `ApprovalDecision` contract does not carry it. */
export function approvalDecisionWithNext(store: Store, taskId: string, scope: Scope, now: Date, read: DecisionReadContext):
  { decision: ApprovalDecision; next: { taskId: string; left: number } | null } {
  const { decision, waiting, at } = decisionAndDeck(store, taskId, scope, now, read);
  const others = waiting.filter(one => one.id !== taskId);
  if (others.length === 0) return { decision, next: null };
  // After this one: the first waiting task past its place, wrapping; outside the deck, the oldest.
  const after = at < 0 ? others[0]! : waiting.slice(at + 1).find(one => one.id !== taskId) ?? others[0]!;
  return { decision, next: { taskId: after.id, left: others.length } };
}

function decisionAndDeck(store: Store, taskId: string, scope: Scope, now: Date, read: DecisionReadContext) {
  const ref = store.lookupRef(taskId);
  const runs = ref === null ? [] : store.runsFor(ref.id);
  const saved = ref && currentDocument(store, read.evidenceRoot, ref.id);
  const artifact = saved?.plan ?? null;
  const planner = runs.find(one => one.role === "planner" && one.planningGeneration === ref?.planningGeneration &&
    (artifact === null || one.id === artifact.run)) ?? null;
  const planDocument = saved?.document ?? null;
  const route = routeFromJson(scope.proposedRouteJson ?? null);
  const finishedSimilarMinutes = ref?.repo != null && route?.size != null ? similarMinutes(finishedWork(store), ref, route) : [];
  // The deck is oldest first, with only the current, visible version of each task that needs this person's attention.
  // The shared Work projection names the families that need someone in one read; only those take the exact checks below.
  const asking = workStateRows(store, now, read.access).flatMap(row => {
    const task = row.needs ? store.getTask(row.taskId) : null;
    return task === null ? [] : [task];
  });
  const waiting = asking.filter(task => {
    // The deck is decisions waiting on a person (a plan to approve, a task to define): a task whose plan is already
    // approved is not in it, and is ruled out before the costlier family, archive and Work reads below.
    const pending = store.getScope(task.id);
    if (pending !== null && approvalOf(pending).approved) return false;
    const candidate = store.lookupRef(task.id);
    if (candidate === null || !read.canSee(candidate.repo) || (read.viewer !== null &&
      (candidate.repo === null || !store.accountCanAccess(read.viewer, candidate.repo)))) return false;
    const family = store.taskFamilyOf(task.id, read.access.repos, read.access.principal === "operator" && read.access.includeUnplaced === true);
    if (family === null || family.problem !== null || family.current.id !== task.id || taskArchived(store, task.id)) return false;
    const work = taskWorkSummaryOf(store, task.id, now, read.access);
    if (work?.status.views.includes("needs-you") !== true) return false;
    const waitingScope = store.getScope(task.id);
    if (read.viewer !== null && waitingScope !== null && !approvalOf(waitingScope).approved) {
      const gate = store.approvalGate(task.id, read.viewer, "person");
      if (gate.verdict === "refuse") return false;
      if (gate.verdict === "vote") {
        const live = planApprovalFor(store, read.evidenceRoot, task.id, now);
        if (live && store.approvalVotes(task.id, live.digest).some(vote => vote.approver === read.viewer)) return false;
      }
    }
    return true;
  }).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const at = waiting.findIndex(one => one.id === taskId);
  const decision = approvalDecisionOf(scope, {
    title: store.taskFamilyOf(taskId, read.access.repos, read.access.principal === "operator" && read.access.includeUnplaced === true)?.root.title ?? store.getTask(taskId)?.title ?? scope.goal,
    planDocument, planner, reviewOn: ref?.repo != null && store.reviewSwitch(ref.repo, now).on,
    replan: (ref?.planningGeneration ?? 0) > 0 || runs.some(one => one.role === "builder" && one.finishedAt !== null &&
      one.scopeDigest != null && one.scopeDigest !== scope.digest),
    planFailedChecks: saved?.missing === true || (planner !== null &&
      (planner.outcome === "failed" || planner.outcome === "refused" || (planProblemsOf(store, planner.id)?.length ?? 0) > 0)),
    finishedSimilarMinutes,
    // A direct read outside the waiting deck has no position in it.
    waiting: { index: at < 0 ? 0 : at + 1, total: waiting.length },
  }, summaryContextOf(store, taskId, scope, now));
  return { decision, waiting, at };
}
