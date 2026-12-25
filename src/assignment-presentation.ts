/** Current assignment presentation shared by summaries and result views.
 * Saved assessments remain history; this projection never changes receipts,
 * checks, approvals, ownership, or the exact completion identity. */
import type { AssignmentSnapshot } from './assignment.js';
import { GOAL_ASSESSMENT_PENDING, manualReviewCriterionOf, plainReasonWords } from './proof.js';
import { failedCheckExit, type DisplayStatus, type StatusTone, type WorkStatus } from './workspace-projection.js';
import { assignmentStatusFacts, taskStatusOf, workToneOf, type PullRequestFact, type StatusAction, type TaskStatus, type TaskStatusFacts } from './task-status.js';
import { chatResultHref } from './chat-controls.js';
import { taskLinkOf } from './task-link.js';
import { startBuilderHref } from './needs-you.js';

export type AssignmentWorkStatus = DisplayStatus & Partial<Pick<WorkStatus, 'views' | 'rank'>>;
export type AssignmentAttention = { id: string; detail: string; tone: 'problem' | 'attention' };

/** Only the retired assessment requirement is history-only. Specific missing
 * material, defects and failed checks remain visible, including reviewer findings. */
export function historicalAssessmentReason(reason: string): boolean {
  return reason === GOAL_ASSESSMENT_PENDING || reason === 'no proof was written' || reason === 'No builder proof artifact is recorded.' || /^criterion "[^"]+" awaits independent goal assessment\.?$/.test(reason) ||
    /^semantic coverage: .* — (?:required .*|independent review is optional .*)$/.test(reason);
}

/** Known storage-cap notices do not mean the retained bytes are damaged. */
export function shortenedMaterialReason(detail: string): boolean {
  return detail === 'The check output was shortened when it was stored; its download holds only the stored part.' ||
    detail === 'The sealed diff was shortened when it was stored; its download holds only the stored part, not the full change.' ||
    detail === 'The report was shortened when it was stored; its download holds only the stored part.' ||
    detail === 'The check log was shortened when stored; only the retained output is available.' ||
    detail === 'The changed-file list was cut short; the counts are complete.' ||
    /^Saved (?:terminal-diff|report) #\d+ is incomplete\.$/.test(detail);
}

export type AssignmentStatusOptions = {
  workStatus?: AssignmentWorkStatus; diagnostics?: WorkStatus['diagnostics']; additionalAttention?: readonly string[];
  /** A live planner rather than a builder holds the work. */
  planning?: boolean;
  pullRequest?: PullRequestFact | null; action?: StatusAction | null; links?: TaskStatusFacts['links']; evidence?: TaskStatusFacts['evidence'];
};

/** The one shared status (task-status.ts) for this assignment. */
export function assignmentTaskStatusOf(assignment: AssignmentSnapshot, options: AssignmentStatusOptions = {}): TaskStatus {
  const work = options.workStatus;
  return taskStatusOf(assignmentStatusFacts(assignment, {
    work: work === undefined ? null : { token: work.token, ...(work.views === undefined ? {} : { views: work.views }), detail: work.detail },
    ...(options.planning === undefined ? {} : { planning: options.planning }),
    ...(options.pullRequest === undefined ? {} : { pullRequest: options.pullRequest }),
    ...(options.action === undefined ? {} : { action: options.action }),
    ...(options.links === undefined ? {} : { links: options.links }),
    ...(options.evidence === undefined ? {} : { evidence: options.evidence }),
  }));
}

export function assignmentPresentationOf(assignment: AssignmentSnapshot, options: AssignmentStatusOptions = {}) {
  const { state } = assignment, work = options.workStatus;
  const taskStatus = assignmentTaskStatusOf(assignment, options);
  // The headline and its sentence are the shared words; the token, views and
  // rank stay the existing projection's (pages and tests key off them).
  const shared = { label: taskStatus.headline, tone: workToneOf(taskStatus.headline), detail: taskStatus.sentence, action: null };
  const needsYou = taskStatus.headline === 'Needs you';
  // Waiting needs no one: never listed under Needs you.
  const waiting = taskStatus.headline === 'Waiting' || assignment.lead?.state === 'on-it';
  const ask = !waiting && (state === 'ready-to-check' || state === 'needs-decision' || state === 'stalled');
  const running = state === 'checking' && work?.views?.includes('running');
  const status: WorkStatus = state === 'working'
    ? { ...shared, token: `assignment-${state}`,
      views: [...new Set([...(work?.views?.filter(view => view !== 'completed' && !(waiting && view === 'needs-you')) ?? ['all' as const]), ...(needsYou ? ['needs-you' as const] : [])])], rank: needsYou ? 0 : waiting ? 2 : work?.rank ?? 2 }
    : { ...shared, token: `assignment-${state}`,
      views: ask ? ['all', 'needs-you'] : state === 'complete' ? ['all', 'completed'] : running ? ['all', 'running'] : ['all'],
      rank: ask ? 0 : running ? 1 : state === 'checking' || waiting ? 2 : state === 'complete' ? 3 : 4 };
  const ready = state === 'ready-to-check' || state === 'complete';
  const checks = assignment.receipt?.checks;
  const checkReason = (detail: string) => detail === checks?.detail || /^Checks (?:failed|passed|did not finish)/.test(detail) ||
    failedCheckExit([detail]) !== null;
  const materialReason = (detail: string): string | null => {
    const saved = /^Saved (check-log|terminal-diff|report) #(\d+)/.exec(detail);
    if (saved) {
      const current = assignment.receipt?.artifacts.filter(one => one.kind === saved[1]) ?? [];
      // An older attempt's missing file is a distinct limitation. Only the
      // one exact current file can share its detailed reader's explanation.
      return current.length === 1 && current[0]!.id === Number(saved[2]) ? saved[1] === 'terminal-diff' ? 'diff' : saved[1]! : `artifact:${saved[2]}`;
    }
    if (/^The (?:retained verification log|check log|check output) /.test(detail)) return 'check-log';
    if (detail.startsWith('The sealed diff ')) return 'diff';
    if (/^The report (?:was |is |cannot |no longer )/.test(detail)) return 'report';
    return null;
  };
  const attention = new Map<string, AssignmentAttention>();
  for (const detail of [...assignment.attention, ...(options.additionalAttention ?? [])]) {
    // A requirement only a person can confirm is not a problem: the result
    // names it in plain words beside its Accept action.
    if (historicalAssessmentReason(detail) || detail === assignment.detail || manualReviewCriterionOf(detail) !== null) continue;
    const material = materialReason(detail);
    const id = checks !== undefined && checkReason(detail) ? 'checks' : material === null ? `detail:${detail}` : `material:${material}`;
    // A read of the exact machine record owns the check outcome. A legacy
    // assessment cannot claim failure after the actual check passed.
    if (id === 'checks' && (checks?.status === 'passed' || assignment.detail.includes(checks!.detail))) continue;
    if ([...attention.values()].some(one => one.detail.includes(detail))) continue;
    const previous = attention.get(id);
    // Damage to the retained bytes outranks their earlier storage limit.
    if (previous !== undefined && shortenedMaterialReason(detail) && !shortenedMaterialReason(previous.detail)) continue;
    attention.set(id, { id, detail: id === 'checks' ? checks!.detail : detail, tone: 'problem' });
  }
  const diagnostics = (options.diagnostics ?? []).filter(one => {
    if (historicalAssessmentReason(one.detail) || one.detail === assignment.detail || attention.has(`detail:${one.detail}`)) return false;
    if (ready && (one.token === 'verification-needed' || one.token.startsWith('review-'))) return false;
    if (checks !== undefined && (one.token === 'checks-failed' || checkReason(one.detail))) return false;
    return true;
  });
  return { status, taskStatus, primaryAction: assignment.primaryAction, attention: [...attention.values()], diagnostics };
}

/** The existing verified receipt reader may discover damage after a verdict
 * was saved. Keep the limitation visible without inventing another work stage. */
export function assignmentWithEvidence(assignment: AssignmentSnapshot, resultStatus: DisplayStatus | null, resultRunId: number | null = assignment.receipt?.runId ?? null): AssignmentSnapshot {
  if (resultStatus?.token !== 'evidence-damaged') return assignment;
  return { ...assignment,
    attempts: assignment.attempts.map(attempt => attempt.taskId === assignment.activeTaskId && resultRunId !== null && attempt.runId === resultRunId ? { ...attempt, detail: resultStatus.detail } : attempt),
    attention: [...new Set([...assignment.attention, resultStatus.detail])],
  };
}

export function assignmentStatusOf(assignment: AssignmentSnapshot, workStatus?: AssignmentWorkStatus): WorkStatus {
  return assignmentPresentationOf(assignment, workStatus === undefined ? {} : { workStatus }).status;
}

const assignmentTaskHref = (assignment: AssignmentSnapshot, taskId: string): string => `/t/${encodeURIComponent(assignment.rootId)}?version=${encodeURIComponent(taskId)}`;

/** Navigation only. A control action still opens its existing exact ceremony. */
export function assignmentActionHref(assignment: AssignmentSnapshot): string | null {
  const action = assignment.primaryAction;
  if (action === null) return null;
  const { taskId, runId, decisionId } = action.target;
  if (action.code === 'inspect-findings') return taskLinkOf({ task: taskId, anchor: 'findings' });
  if (decisionId !== null) return `/d/${decisionId}`;
  if (action.code === 'inspect-decisions') return '/';
  if (action.code === 'sign-in') return '/settings/agents#providers';
  // The confirmation sits on the task page, behind the password.
  if (action.code === 'recheck-stopped') return `/t/${encodeURIComponent(assignment.rootId)}#recheck-stopped`;
  if (action.code === 'open-pr' && /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+$/.test(assignment.publication?.prUrl ?? '')) return assignment.publication!.prUrl;
  if (runId !== null && (action.code === 'open-result' || action.code === 'open-pr' || action.code === 'retry-review')) return taskLinkOf({ task: taskId, run: runId });
  if (runId !== null && (action.code === 'inspect-run' || action.code === 'reconcile-run')) return `/r/${runId}`;
  // The task page only repeats that no builder is connected: lead to the command that connects one.
  if (action.code === 'start-worker') return startBuilderHref(taskId);
  const anchor = action.code === 'approve-scope' ? '#approve'
    : action.code === 'inspect-stop' || action.code === 'resume-run' ? '#task-control'
    // Retry (and Build again) is the task's status card itself, at the top: no anchor to its options.
    : action.code === 'unhold' ? '#task-actions'
    : action.code === 'write-scope' || action.code === 'select-agent' ? '#scope'
    : action.code === 'inspect-hold' ? '#holds'
    : action.code === 'repair-dependency' ? '#run-status' : '';
  return assignmentTaskHref(assignment, taskId) + anchor;
}

type AssignmentAttemptRow = { taskId: string; label: string; href: string; runId: number | null; detail: string | null };

/** Every version of the assignment, oldest first, as the card lists them. */
function assignmentAttemptsOf(assignment: AssignmentSnapshot): AssignmentAttemptRow[] {
  return assignment.attempts.map((attempt, index) => ({
    taskId: attempt.taskId, label: `${index === 0 ? 'Original' : `Correction ${index}`} · ${attempt.label}`,
    href: assignmentTaskHref(assignment, attempt.taskId), runId: attempt.runId,
    detail: (assignment.state === 'checking' && attempt.taskId === assignment.activeTaskId) || attempt.detail === assignment.detail ? null : attempt.detail,
  }));
}

/** Only recognized storage limits and explicitly identified older records are
 * secondary. Unknown findings and damaged current material stay in view. */
function savedMaterialNotice(detail: string, assignment: AssignmentSnapshot): 'partial' | 'history' | null {
  if (shortenedMaterialReason(detail)) return 'partial';
  const earlier = /^Saved [\w-]+ #(\d+) \(run (\d+)\) is unavailable or changed\.$/.exec(detail);
  return earlier !== null && assignment.receipt !== null && Number(earlier[2]) < assignment.receipt.runId &&
    !assignment.receipt.artifacts.some(one => one.id === Number(earlier[1])) ? 'history' : null;
}

export type AssignmentCardOptions = Omit<AssignmentStatusOptions, 'links'> & { hideAction?: boolean; problem?: boolean; resultHref?: string; pullRequest?: PullRequestFact | null };

/** The status card's content: one projection for the server HTML and the
 * rebuilt task page, so the two never word the same state differently. The
 * headline, sentence and detail rows are the shared task status; the exact
 * recorded reasons stay one tap away under Details, never as red text. */
export type AssignmentCard = {
  token: string; tone: StatusTone; label: string;
  status: TaskStatus;
  action: { label: string; href: string; openResult: boolean } | null;
  /** Exact technical reasons and diagnostics, shown on request. */
  reasons: string[];
  diagnostics: { token: string; label: string; detail: string }[];
  notices: { summary: string; lines: string[] } | null;
  attempts: AssignmentAttemptRow[];
  lead: { label: string; active: boolean } | null;
};

export function assignmentCardOf(assignment: AssignmentSnapshot, options: AssignmentCardOptions = {}): AssignmentCard {
  const receipt = assignment.receipt;
  // The checks live on the one result page (a failed build has one too), where Run checks runs in place; never Chat,
  // which would only lead back to this card.
  const checksPage = receipt === null ? null : taskLinkOf({ task: receipt.taskId, run: receipt.runId, section: 'checks' });
  const links = receipt === null ? {} : { result: options.resultHref ?? chatResultHref(receipt.taskId, receipt.runId), checks: checksPage,
    pullRequest: `/t/${encodeURIComponent(assignment.rootId)}#merge`,
    ...(receipt.completionKind === 'research-report' ? {} : { runChecks: `${checksPage}#follow-ups` }) };
  const presentation = assignmentPresentationOf(assignment, { ...options, links });
  const { status, diagnostics, taskStatus } = presentation;
  const href = assignment.primaryAction?.code === 'open-result' && options.resultHref !== undefined ? options.resultHref : assignmentActionHref(assignment);
  const attention = presentation.attention.map(one => one.detail);
  const notices = [...attention, ...diagnostics.map(one => one.detail)].filter(one => savedMaterialNotice(one, assignment) !== null);
  const partial = notices.some(one => savedMaterialNotice(one, assignment) === 'partial');
  const history = notices.some(one => savedMaterialNotice(one, assignment) === 'history');
  const recorded = assignment.detail === taskStatus.sentence || taskStatus.headline === 'Ready' || taskStatus.headline === 'Complete' ? [] : [assignment.detail];
  return {
    token: status.token, tone: status.tone, label: status.label, status: taskStatus,
    action: options.hideAction || href === null ? null : { label: assignment.primaryAction!.label, href, openResult: options.resultHref !== undefined },
    reasons: [...new Set([...recorded, ...attention.filter(one => savedMaterialNotice(one, assignment) === null).map(plainReasonWords)])].filter(one => one !== taskStatus.sentence),
    diagnostics: diagnostics.filter(one => savedMaterialNotice(one.detail, assignment) === null)
      .map(one => ({ token: one.token, label: one.label, detail: one.detail })),
    notices: notices.length === 0 ? null : { summary: [partial ? 'Saved output is partial' : '', history ? 'Earlier material unavailable' : ''].filter(Boolean).join(' · '), lines: [...new Set(notices)] },
    attempts: assignmentAttemptsOf(assignment),
    lead: assignment.owner === null ? null : { label: assignment.owner.label, active: assignment.owner.active },
  };
}
