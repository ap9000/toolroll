/** Read-only context for the decision card. Nothing here grants authority or replaces complete approval terms. */
import { approvalDecisionOf, summaryContextOf, type ApprovalDecision } from "./approval-summary.js";
import { readVerifiedArtifact } from "./evidence.js";
import { routeFromJson } from "./phase-routing.js";
import { approvalOf, type Scope } from "./scope.js";
import { planProblemsOf, type Store } from "./store.js";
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
  const artifact = ref === null ? null : store.latestPlanArtifact(ref.id);
  const planner = runs.find(one => one.role === "planner" && one.planningGeneration === ref?.planningGeneration &&
    (artifact === null || one.id === artifact.run)) ?? null;
  let planDocument: string | null = null;
  if (artifact !== null) {
    try {
      const verified = readVerifiedArtifact(read.evidenceRoot, artifact);
      if (verified.ok) planDocument = verified.content.toString("utf8");
    } catch { /* Missing evidence remains unavailable, never guessed from the goal. */ }
  }
  const route = routeFromJson(scope.proposedRouteJson ?? null);
  const finishedSimilarMinutes: number[] = [];
  // Similar means the same project, deliverable, sealed size and risk. Unknown size/risk cannot establish similarity.
  if (ref?.repo != null && route?.size != null) {
    // Bounded: the most recent finished tasks only, and done once there is enough history for a median.
    const recentDone = store.listTasks("done").sort((a, b) => (b.updatedAt ?? b.createdAt).localeCompare(a.updatedAt ?? a.createdAt)).slice(0, HISTORY_SCAN);
    for (const task of recentDone) {
      if (finishedSimilarMinutes.length >= HISTORY_ENOUGH) break;
      if (task.id === taskId) continue;
      const other = store.lookupRef(task.id);
      if (other?.repo !== ref.repo || other.deliverable !== ref.deliverable) continue;
      const otherScope = store.getScope(task.id);
      const otherRoute = routeFromJson(otherScope?.proposedRouteJson ?? null);
      if (otherRoute?.size?.size !== route.size.size || otherRoute.risk !== route.risk) continue;
      const work = store.runsFor(other.id).filter(one => one.role === "builder" || one.role === "repair" || one.role === "reviewer");
      if (!work.some(one => one.role === "builder")) continue;
      const durations = work.map(one => one.finishedAt === null ? Number.NaN : (Date.parse(one.finishedAt) - Date.parse(one.startedAt)) / 60_000);
      if (durations.some(one => !Number.isFinite(one) || one <= 0)) continue;
      finishedSimilarMinutes.push(durations.reduce((a, b) => a + b, 0));
    }
  }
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
      if (gate.verdict === "refuse" || (gate.verdict === "vote" && gate.already)) return false;
    }
    return true;
  }).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const at = waiting.findIndex(one => one.id === taskId);
  const decision = approvalDecisionOf(scope, {
    title: store.taskFamilyOf(taskId, read.access.repos, read.access.principal === "operator" && read.access.includeUnplaced === true)?.root.title ?? store.getTask(taskId)?.title ?? scope.goal,
    planDocument, planner, reviewOn: ref?.repo != null && store.reviewSwitch(ref.repo, now).on,
    replan: (ref?.planningGeneration ?? 0) > 0 || runs.some(one => one.role === "builder" && one.finishedAt !== null &&
      one.scopeDigest != null && one.scopeDigest !== scope.digest),
    planFailedChecks: (artifact !== null && planDocument === null) || (planner !== null &&
      (planner.outcome === "failed" || planner.outcome === "refused" || (planProblemsOf(store, planner.id)?.length ?? 0) > 0)),
    finishedSimilarMinutes,
    // A direct read outside the waiting deck has no position in it.
    waiting: { index: at < 0 ? 0 : at + 1, total: waiting.length },
  }, summaryContextOf(store, taskId, scope, now));
  return { decision, waiting, at };
}
