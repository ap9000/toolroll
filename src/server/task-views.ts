import { refArchived } from "../store.js";
import { displayRuns } from "../run-model.js";
import { broughtInOnBranch, keptHandoffOf, landingHistoryOf, landingOf, publishesThroughPullRequests } from "../local-landing.js";
import type { TaskLanding } from "../task-projection.js";
import { requestContext } from "./request-context.js";
import { heldFindingCount } from "../findings.js";
import { leadAnswersOf } from "../lead-sent.js";
import { withoutKeys } from "../secret-shapes.js";
import { familyInWebReach } from "../findings.js";
import { existsSync } from "node:fs";
import { resultRecordWordsOf } from "../route-results.js";
import { selectionEvidenceWords } from "../route-rules.js";
import { feedbackImageProblem } from "../result-actions.js";
import { parseFeedbackImage } from "../result-review.js";
import { releaseViewOf } from "../release-view.js";
import { RELEASE_STEPS } from "../release.js";
import { agentSaidOf, releaseProgressFor, shipChecksForTask, taskVersionLanded, type CiCheckRow, type ShipChecks } from "../store.js";
import type { TimingRow } from "../design/kit.js";
import type { PageWork } from "../page-work-contract.js";
import { releaseCiRunningOf } from "../release-ci-hold.js";
import { releaseObligationsOf } from "../release-recheck.js";
import { approvalProofOf, freshnessFor, withFreshness } from "../scope.js";
import { sessionYesPossible } from "./send-back-build.js";
import { approvalPasswordField } from "../approval-password.js";
import { fastChangeProblem, fastStarted } from "../fast-start.js";
import { routeChangeOf } from "../route-change.js";
import { liveAttemptOf, steerControlsFor } from "../steer-controls.js";
import { originOf } from "../task-source.js";
import { pageReadsOf } from "../work-reads.js";
import { recentGitReads, taskBaseOf } from "../task-base.js";
import { landedNowOf } from "../merge-checklist.js";
import { assignmentPresentationOf, assignmentStatusOf, assignmentWithEvidence, historicalAssessmentReason } from '../assignment-presentation.js';
import { assignmentOf,personCompletionRefusal,type AssignmentSnapshot } from '../assignment.js';
import { codexOfflineDependencySuggestion,failedAttemptSentence,failingCheckSuggestion,GENERAL_SUGGESTION,isInternalErrorReason,latestFinishedAttempt,missedRequirementLine,missedRequirementSuggestion,NO_REASON_RECORDED,stopSuggestionOf,type FailureExplanation } from '../needs-you.js';
import { planAutoPending } from "../plan-auto.js";
import { planSourceOf, retryPinsOf } from "../local-owner-acts.js";
import { planBackoffFor, planStoppedFor } from "../engine-reads.js";
import { readKnowledgeSnapshot } from "../project-knowledge.js";
import { learningView } from "../project-learning.js";
import { readSkillsSnapshot,skillTestResult } from "../project-skills.js";
import { currentPullRequestOf,publishingOf,pullRequestBlocker } from '../pull-request-flow.js';
import { structuredHandoffView,terminalDiffView } from "../result-evidence-readers.js";
import { resultCheckLevel } from '../result-follow-ups.js';
import { projectCheckSet } from '../check-levels.js';
import type { TaskFamily } from "../store.js";
import { taskRoadmapArchiveStateOf } from "../move-to-roadmap.js";
import { runActivityOf } from "../task-activity.js";
import { taskFingerprint } from "../task-live.js";
import { pullRequestFactOf } from '../task-status.js';
import { openWorkDecisionOf } from "../work-summary.js";
import { checkDisplay } from "../check-display.js";
import { CHECKS_FAILED_AGAIN, stepRowsOf } from "../workspace-projection.js";

import { lastIncludedWords } from "../memory-use.js";
import { plural } from "../design/kit.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { type ServerResponse } from "node:http";
import { agentChoicesFor,routeOfTask } from "../agentconfig.js";
import { rulesSummary } from "../approval-policy.js";
import { hasForbiddenControls } from "../decision.js";
import { diagnoseTaskDispatch } from "../dispatch.js";
import { redactParentWaitHold } from "../follow-up-parent.js";
import { readVerifiedArtifact,readVerifiedReport } from "../evidence.js";
import { computeGaps } from "../gaps.js";
import { projectRoute } from "../phase-routing.js";
import { milestonesOf,parseExecutionPlanDocument } from "../plan.js";
import { contractChangesOf,decodePlanContractRecord,describeContractChanges } from "../planner-source.js";
import { planCommitteeRecordOf } from "../plan-committee.js";
import {
projectName
} from "../project.js";
import {
isRevisionFeedback
} from "../result-review.js";
import { buildReviewOf } from "../review-switch.js";
import { isAlive as runnerAlive, reviewerOffline } from "../runner.js";
import {
approvalOf,
type Scope
} from "../scope.js";
import { oneLineOf } from "../plain-words.js";
import { type Chrome, type Screen } from "./screen.js";
import { refuse } from "./refuse.js";
import { archiveVersionOf } from "../work-index.js";
import { chatResultHref,refusedInPlace,taskChatHref,taskHref,type ServeOptions } from "./http.js";
import { decisionsFor, type TaskChatFocus } from "./chat-projection.js";
import { type ProjectPeek,type WorkRow } from "../task-projection.js";
import { completionReceiptView,diffFileAnchor,evidenceLinksFor,followUpsFor,orderChangedFiles,parseReviewDiff,proofBundleView,receiptStatusOf,withinSignedTouches,type CompletionReceiptView,type ResultDetail,type TaskPullRequest } from "../result-projection.js";
import { approvalSummaryOf, summaryContextOf } from "../approval-summary.js";
import { approvalDecisionWithNext } from "../approval-decision.js";
import { approvalFormDigest } from "../approval-fingerprint.js";
import { currentDocument } from "../plan-approval.js";
import { consentDoorOf,nonceHashOf,publicationFactsOf,resumeDigestOf,type MilestoneProgressView,type PlanContractView,type PlanRevisionLedgerView,type RevisionDocView,type RevisionView,type RouteView,type LocalApprovalView } from "../task-projection.js";
import { buildTaskView, followThroughData, type TaskViewInput } from "./task-view-data.js";
import { type Who } from "./session.js";
import { mergeReadyViewOf } from "./merge-ready-view.js";
import { machineChecked, machineCheckWords } from "../machine-check.js";
import type { TaskPageExtras } from "./runtime.js";
import type { BrowserFamilyHistory, BrowserResultLearning, BrowserTaskView } from "../browser-workspace.js";
import { budgetHoldWords,budgetLabel,monthOf } from "../spend.js";
import type { PlanRevision,TaskRef } from "../store.js";
import {
type Run,
type Store,
type Task,
type TaskState
} from "../store.js";
import { taskControlOf } from "../task-control.js";
import { taskLinkFromLegacy,taskLinkOf } from "../task-link.js";
import {
lastErrorLineOf,missedRequirementOf,
workStatusOf,
type ReviewFacts,
type WorkFacts
} from "../workspace-projection.js";
/** Shared task/result views, moved with their captured state. Lazy access preserves initialization order. */
export interface TaskViewsRuntime {
  store: Store;
  projectCounts: (now: Date) => import("../work-index.js").WorkProjectCounts[];
  admissionList: () => string[] | null;
  visible: (repo: string | null) => boolean;
  familyOf: (taskId: string) => TaskFamily | null;
  clock: () => Date;
  reviewFactsFor: (runId: number) => ReviewFacts | null;
  evidenceRoot: string;
  workAccess: () => { principal: "operator"; repos: string[] | null; includeUnplaced: boolean; viewer: string | null; };
  mintApprovalNonce: (name: string, taskId: string, digest: string) => string;
  restricted: () => boolean;
  options: ServeOptions;
  sendScreen: (response: ServerResponse, status: number, s: Screen) => void;
  chromeFor: (project: string | null, active: Chrome["active"], listPane?: unknown, scope?: Chrome["scope"]) => Chrome;
  unscopedMode: boolean;
  dockedConversation: (who: Who, focusTask: TaskChatFocus | null, chatProject: string | null, now: Date, back: string, resultRunId?: number | null) => import("../browser-workspace.js").BrowserConversation | null;
  liveRefreshSeconds: () => number;
}
function redactTaskViewHolds(runtime: Pick<TaskViewsRuntime, "store" | "visible">, holds: readonly import("../store.js").Hold[]): import("../store.js").Hold[] {
  return holds.map(hold => redactParentWaitHold(runtime.store, hold, runtime.visible));
}

/** Read-only facts shared with the list worker. No session, nonce issuer or response crosses that boundary. */
export function workRowReads(runtime: Pick<TaskViewsRuntime, "store" | "evidenceRoot">) {
  /** The Agents view (v47): the task's route from the ONE resolver dispatch
   * uses — sealed, proposed, live, a proven pre-routing profile, or
   * unreadable — projected with the readiness its runners have reported,
   * and the edit posture an approver's controls need. The scope digest
   * rides along so every change form can CAS against exactly what was
   * rendered (an empty value means "I saw no scope"). */
  function routeViewOf(taskId: string, ref: TaskRef | null, scope: Scope | null, now: Date, who: Pick<Who, "role">): RouteView | null {
    if (ref === null) return null;
    const routed = routeOfTask(runtime.store, taskId, ref, now);
    if (routed === null) return null;
    const live = runtime.store.hasLiveClaim(ref.id, now);
    const shared = {
      overrides: ref.routeOverrides ?? [],
      editable: who.role === "approver" && !live,
      editableWhy: who.role !== "approver" ? "your login can watch — choosing agents is an approver's act" : live ? "this task is running — its agents cannot change under a live claim" : null,
      replanOnPlanChange: ref.plan === "drafted" && scope !== null && !approvalOf(scope).approved,
      digest: scope?.digest ?? null,
      choices: agentChoicesFor(runtime.store, ref.repo, routed.kind === "route" ? routed.route : null),
      // Results routing: why an earned rule's model builds it, from the records as they stand now.
      evidence: routed.kind === "route" ? selectionEvidenceWords(runtime.store, routed.route, now) : null,
    } as const;
    if (routed.kind === "route") {
      return { kind: "route", source: routed.source, projection: projectRoute(routed.route, runtime.store.readinessLookupFor(ref.repo, ref.assignedRunner, now)), legacy: null, problem: null, ...shared };
    }
    if (routed.kind === "legacy") {
      return { kind: "legacy", source: null, projection: null, legacy: { provider: routed.profile.provider, model: routed.profile.model, repairModel: routed.profile.repairModel === "inherit" ? routed.profile.model : routed.profile.repairModel, approved: routed.approved }, problem: null, ...shared };
    }
    return { kind: "unreadable", source: null, projection: null, legacy: null, problem: routed.problem, ...shared };
  }

  /** What went wrong with the latest finished attempt (whatever its outcome, never an older failure). */
  function failureOf(runs: readonly Run[], assignment: AssignmentSnapshot | null, readLog = true): FailureExplanation {
    const last = latestFinishedAttempt(runs);
    if (last === null) return { kind: "reason", line: NO_REASON_RECORDED, evidence: null, suggestion: GENERAL_SUGGESTION, link: null };
    const full = runtime.store.getRun(last.id);
    return full === null ? { kind: "reason", ...(last.reason === "tool-denied" ? { reason: "tool-denied" } : {}), line: failedAttemptSentence(last.reason), evidence: null, suggestion: stopSuggestionOf(last.reason), link: null }
      : explainAttempt(full, assignment?.receipt?.runId === last.id ? assignment.receipt : null, readLog);
  }

  /** One finished attempt's failure in plain words: a failing check's last error line (linked to that line in its
   * saved log), else the first signed requirement it missed with the evidence line behind it, else its recorded reason
   * in plain words (or that none was recorded). Each comes with one suggestion of what to change, and a link to the
   * attempt's own result page, where its changes, checks and failure are; machine output reads as an internal error,
   * its detail behind a link to that line of the attempt's record. `readLog` false (a list's rows) reads no saved
   * check log: the requirement or the reason, from the database alone. */
  function explainAttempt(run: Run, receipt: AssignmentSnapshot["receipt"] | null, readLog = true): FailureExplanation {
    const taskId = runtime.store.externalIdFor(run.taskRef) ?? "";
    const page = taskLinkOf({ task: taskId, run: run.id });
    const see = taskId === "" ? null : { label: `See build #${run.id}`, href: page };
    const artifacts = runtime.store.artifactsFor(run.id);
    const logArtifact = !readLog ? null : receipt?.checks.status === "failed" && receipt.checks.logArtifactId !== null
      ? artifacts.find(one => one.id === receipt.checks.logArtifactId) ?? null
      : [...artifacts].reverse().find(one => one.kind === "check-log") ?? null;
    if (logArtifact !== null) {
      let read: ReturnType<typeof readVerifiedArtifact> | null = null;
      try { read = readVerifiedArtifact(runtime.evidenceRoot, logArtifact); } catch { read = null; }
      const text = read !== null && read.ok ? read.content.toString("utf8") : null;
      const exit = text === null ? null : /^\(exit (-?[0-9]+)\)$/m.exec(text);
      const failedCheck = receipt?.checks.status === "failed" || (exit !== null && exit !== undefined && Number(exit[1]) !== 0);
      const found = text !== null && failedCheck ? lastErrorLineOf(text) : null;
      if (found !== null) {
        const line = oneLineOf(found.text, 140);
        return { kind: "check", line: `The check failed: ${line}`, evidence: null, suggestion: failingCheckSuggestion(line),
          link: taskId === "" ? null : { label: `Check output, line ${found.line}`, href: taskLinkOf({ task: taskId, run: run.id, section: "checks", anchor: `check-log-L${found.line}` }) } };
      }
    }
    const verdict = runtime.store.proofVerdictFor(run.id);
    const missed = verdict === null ? null : missedRequirementOf(verdict.matrix);
    if (missed !== null) {
      return { kind: "requirement", line: missedRequirementLine(missed.statement), evidence: missed.evidence === null ? null : oneLineOf(missed.evidence, 240),
        suggestion: missedRequirementSuggestion(missed.statement), link: see };
    }
    const internal = isInternalErrorReason(run.reason);
    let codexHint: string | null = null;
    if (run.provider === "codex") {
      const repo = taskId === "" ? null : runtime.store.lookupRef(taskId)?.repo ?? null;
      codexHint = codexOfflineDependencySuggestion({
        provider: run.provider,
        agentSaid: agentSaidOf(runtime.store, run.id),
        hasSetup: repo !== null && runtime.store.liveWorktreeSetup(repo) !== null,
      });
    }
    // What the agent says is broken is the thing to fix, so it's shown, as the agent's words.
    const reported = run.reason === "environment-blocked" && run.handoff !== null ? `The agent reported: ${oneLineOf(withoutKeys(run.handoff), 240)}` : null;
    return { kind: "reason", ...(run.reason === "tool-denied" ? { reason: "tool-denied" } : {}), line: failedAttemptSentence(run.reason), evidence: reported, suggestion: codexHint ?? stopSuggestionOf(run.reason),
      link: internal ? { label: "The recorded error", href: `/r/${run.id}?record=1#run-reason-detail` } : see };
  }

  function revisionDocOf(row: PlanRevision): RevisionDocView | null {
    const artifact = runtime.store.getArtifact(row.artifact);
    if (artifact === null) return null;
    try {
      const verified = readVerifiedArtifact(runtime.evidenceRoot, artifact);
      if (!verified.ok) return null;
      return {
        id: row.id,
        revision: row.revision,
        status: row.status,
        reason: row.reason,
        evidenceLink: row.evidenceLink,
        author: row.author,
        kind: row.kind,
        authorityKind: row.authorityKind,
        changedFields: row.changedFields,
        document: verified.content.toString("utf8"),
        sha256: artifact.sha256,
        createdAt: row.createdAt,
        resolvedAt: row.resolvedAt,
        resolvedBy: row.resolvedBy,
      };
    } catch {
      return null;
    }
  }

  return { routeViewOf, failureOf, explainAttempt, revisionDocOf };
}

export function createTaskViews(runtime: TaskViewsRuntime) {
  const { routeViewOf, failureOf, explainAttempt, revisionDocOf } = workRowReads(runtime);
  // The task page's base line reads Git through a frozen view of the project (~0.2-0.5 s on a large repository) and
  // the page renders it twice per view and again on every live refresh: its answers are kept for a moment.
  const baseGit = recentGitReads();

  /** The first task's way to Ready shows until the first Ready result, and stays on the installation's first task. */
  function guided(rootId: string, now: Date): boolean {
    if (runtime.store.isDemo()) return false;
    const store = runtime.store;
    const firstSuccess = pageReadsOf(store) === null ? store.firstSuccessAt(now) : store.installationFact("first-success-at") ?? store.firstBuiltAt();
    if (firstSuccess === null) return true;
    const first = runtime.store.handle.prepare("SELECT id FROM task ORDER BY created_at, rowid LIMIT 1").get();
    return first !== undefined && String(first["id"]) === rootId;
  }
  function projectFamilyPeek(repo: string, now: Date): ProjectPeek {
    const row = runtime.projectCounts(now).find(one => one.repo === repo);
    return { waiting: row?.totals['needs-you'] ?? 0, running: row?.totals.running ?? 0,
      queued: row?.queued ?? 0, doneRecently: row?.doneRecently ?? 0 };
  }
  function familiesInView(project: string | null, options: Parameters<Store["taskFamiliesAdmitted"]>[2] = {}): TaskFamily[] {
    return runtime.store.taskFamiliesAdmitted(project === null ? runtime.admissionList() : runtime.visible(project) ? [project] : [], runtime.visible(null), options);
  }
  function familyTasksInView(project: string | null, state?: TaskState, limit = 200): (Task & { repo: string | null })[] {
    return familiesInView(project, { ...(state === undefined ? {} : { states: [state] }), limit })
      .map(family => ({ ...family.current, id: family.root.id, title: family.root.title }));
  }
  function revisionDestination(child: string, back: string): string {
    const root = runtime.familyOf(child)?.root.id ?? child;
    if (!back.startsWith("/chat?")) return `${taskHref(root)}?version=${encodeURIComponent(child)}`;
    const conversation = new URL(back, 'http://localhost').searchParams.get('conversation');
    return `${taskChatHref(root)}&revision=${encodeURIComponent(child)}${conversation ? '&conversation=' + encodeURIComponent(conversation) : ''}`;
  }
  function earlierLiveVersions(family: TaskFamily, now: Date): string[] {
    const ids = family.versions.filter(one => one.id !== family.current.id).map(one => one.id);
    if (ids.length === 0) return [];
    return runtime.store.taskActivityCandidates(family.root.repo === null ? [] : [family.root.repo], family.root.repo === null, now, ids)
      .filter(task => workRowOf(task, now).status.views.includes("running")).map(task => task.id);
  }

  /** Keep detailed receipt diagnostics; shared assignment reads own readiness. */
  function freshAssignment(assignment: AssignmentSnapshot | null, receipt: CompletionReceiptView | null): AssignmentSnapshot | null {
    if (assignment === null) return null;
    const value = assignmentWithEvidence(assignment, receipt === null ? null : receiptStatusOf(receipt), receipt?.runId ?? null);
    return receipt === null ? value : { ...value, attention: [...new Set([...value.attention, ...receipt.facts.evidenceProblems, ...receipt.caveats.filter(reason => !historicalAssessmentReason(reason))])] };
  }

  /**
   * One Work row's facts (workspace package 1), from the records the task
   * page already reads: the dispatch diagnosis, the latest finished
   * builder/scout run with its machine verdict and any acceptance, the
   * run's publication, and the live claim. The words come from the pure
   * projection so this row, the task page, the focused chat, and the
   * review cockpit cannot disagree about the same run.
   */
  function workRowOf(task: Task & { repo: string | null; family?: TaskFamily }, now: Date, receipt?: CompletionReceiptView | null): WorkRow {
    const ref = runtime.store.lookupRef(task.id);
    const runs = ref === null ? [] : runtime.store.runsFor(ref.id);
    const latest = runs.find(runIsTaskResult) ?? null;
    const verdict = latest === null ? null : runtime.store.proofVerdictFor(latest.id);
    const live = runs.find(one => runIsLive(one)) ?? null;
    const facts: WorkFacts = {
      id: task.id,
      heldFindings: heldFindingCount(runtime.store, task.id),
      title: task.title,
      repo: task.repo,
      state: task.state,
      updatedAt: task.updatedAt,
      dispatch: diagnoseTaskDispatch(runtime.store, task.id, now, runtime.admissionList()),
      result:
        task.state !== "done"
          ? null
          : latest === null
            ? null
            : {
                runId: latest.id,
                role: latest.role,
                outcome: latest.outcome,
                verdict: verdict?.verdict ?? null,
                reasons: verdict?.reasons ?? [],
                accepted: runtime.store.proofAcceptance(latest.id) !== null,
                checkLevel: resultCheckLevel(runtime.store, latest.id, now),
                ...(ref?.repo == null ? {} : { checkSet: projectCheckSet(runtime.store, ref.repo) }),
                review: runtime.reviewFactsFor(latest.id),
                ...(latest.outcome !== "no-change"
                  ? {}
                  : { recordComplete: (() => { const kinds = new Set(runtime.store.artifactsFor(latest.id).map(one => one.kind)); return kinds.has("handoff") && kinds.has("terminal-diff"); })() }),
              },
      publication: latest === null ? null : publicationFactsOf(runtime.store.publicationForRun(latest.id)),
      liveRunId: live === null ? null : live.id,
      ...(machineChecked(runtime.store, task.id) ? { machine: true } : {}),
      openDecision: ref === null ? null : openWorkDecisionOf(runtime.store, ref.id, now),
      unfinishedRunId: runs.find(one => one.outcome === null && one.role !== "reviewer")?.id ?? null,
      control: ref === null ? { kind: "none" } : taskControlOf(runtime.store, ref.id, now),
    };
    // Read the same evidence-health projection as the receipt, including
    // damaged files discovered after a stored verdict was written.
    const result = receipt === undefined && task.state === "done" && latest !== null && (latest.outcome === "built" || latest.outcome === "no-change")
      ? completionReceiptView(runtime.store, latest, runtime.store.artifactsFor(latest.id), runtime.evidenceRoot, runtime.reviewFactsFor(latest.id)) : receipt;
    const status = workStatusOf(facts, result == null ? undefined : receiptStatusOf(result));
    const earlierLive = task.family === undefined ? [] : earlierLiveVersions(task.family, now);
    if (earlierLive.length > 0 && !status.views.includes("running")) status.views = [...status.views, "running"];
    const otherActive = new Set([...(task.family?.otherActive.map(one => one.id) ?? []), ...earlierLive]).size;
    const recordedAssignment = task.family === undefined ? null : assignmentOf(runtime.store, task.id, now, runtime.workAccess(), runtime.evidenceRoot);
    const assignment = freshAssignment(recordedAssignment, result ?? null);
    const assignmentStatus = assignment === null ? status : assignmentStatusOf(assignment, status);
    if (status.views.includes("running") && !assignmentStatus.views.includes("running")) assignmentStatus.views = [...assignmentStatus.views, "running"];
    return { ...facts, executionId: task.id, id: task.family?.root.id ?? task.id, title: task.family?.root.title ?? task.title,
      familyNotice: task.family?.problem ?? (otherActive ? `${otherActive} earlier version${otherActive === 1 ? " is" : "s are"} still waiting or running. Open History.` : null),
      status: assignment === null ? status : { ...assignmentStatus, diagnostics: assignmentPresentationOf(assignment, { workStatus: status, diagnostics: [...(status.diagnostics ?? []), ...(status.tone === "problem" && status.detail !== assignment.detail ? [status] : [])] }).diagnostics }, assignment, assignmentProblem: status.tone === "problem", resultRunId: latest === null ? null : latest.id };
  }


  /**
   * The one liveness fact (round-4 findings 14/15): a run is being built
   * right now iff its outcome is null AND its lease is the task's current
   * live claim \u2014 maximum generation, unreleased, strictly unexpired. Every
   * "running" label, poller, and watch link derives from this; nothing
   * ever infers liveness from a null outcome alone.
   */
  function runIsLive(run: Pick<Run, "outcome" | "leaseId" | "taskRef"> & Partial<Pick<Run, "role" | "finishedAt" | "runner">>): boolean {
    if (run.role === "reviewer") return run.outcome === null && run.finishedAt === null && !reviewerOffline(runtime.store, run, runtime.clock());
    return run.outcome === null && runtime.store.currentLiveLease(run.taskRef, runtime.clock()) === run.leaseId;
  }

  /** Planner, reviewer, and structured-output correction bookkeeping can
   * finish around a build but are never the task's delivered result. */
  const runIsTaskResult = (run: Pick<Run, "role" | "finishedAt">): boolean =>
    run.finishedAt !== null && (run.role === "builder" || run.role === "scout");

  /** The task screen, shared by the GET and by every refusal that re-renders it. */
  /**
   * What a revision task's approval must restate (M6.8): the exact comment
   * batch, read back through the verified artifact path. A brief that no
   * longer verifies is a named problem on the screen — approving against
   * bytes nobody can prove is not approving anything.
   */
  function revisionViewOf(ref: ReturnType<Store["lookupRef"]>): RevisionView | null {
    if (ref === null || ref.revisionBriefArtifact === null) return null;
    const artifact = runtime.store.getArtifact(ref.revisionBriefArtifact);
    if (artifact === null) return { problem: "the revision brief is missing from this build's records" };
    const read = readVerifiedArtifact(runtime.evidenceRoot, artifact);
    if (!read.ok) return { problem: `the revision brief no longer verifies — ${read.problem}` };
    try {
      const parsed = JSON.parse(read.content.toString("utf8")) as {
        sourceTask?: unknown;
        sourceRun?: unknown;
        kind?: unknown;
        comments?: { id?: unknown; path?: unknown; line?: unknown; note?: unknown; author?: unknown; image?: unknown }[];
      };
      return {
        sourceTask: String(parsed.sourceTask ?? "?"),
        sourceRun: Number(parsed.sourceRun ?? 0),
        kind: parsed.kind === "ci-repair" ? "ci-repair" : parsed.kind === "criterion-repair" ? "criterion-repair" : "annotations",
        lineage: runtime.store.revisionLineageOf(ref.externalId, runtime.clock()),
        comments: (parsed.comments ?? []).slice(0, 100).map(one => ({
          id: typeof one.id === "number" && Number.isSafeInteger(one.id) ? one.id : null,
          path: one.path === null || one.path === undefined ? null : String(one.path),
          line: one.line === null || one.line === undefined ? null : Number(one.line),
          note: String(one.note ?? ""),
          author: String(one.author ?? "?"),
          image: parseFeedbackImage(one.image) || null,
        })),
      };
    } catch {
      return { problem: "the revision brief did not parse" };
    }
  }

  /** The task view's facts, shared by the full screen and the workbench
   * pane (attended A1): one assembly, one authorization story. */
  type ApprovalFields = Pick<TaskViewInput, "approvalDigest" | "approvalFresh" | "approvalLocal"> & { reviewable: boolean };
  function taskViewData(taskId: string, who: Who, problem: null, render: { mintNonce: false; approvalOnly: true }): ApprovalFields | null;
  function taskViewData(taskId: string, who: Who, problem: string | null, render?: { mintNonce?: boolean }): TaskViewInput | null;
  function taskViewData(taskId: string, who: Who, problem: string | null, render: { mintNonce?: boolean; approvalOnly?: boolean } = {}): TaskViewInput | ApprovalFields | null {
    const found = runtime.store.getTask(taskId);
    if (found === null) return null;
    const ref = runtime.store.lookupRef(taskId);
    if (ref !== null && !runtime.visible(ref.repo)) return null;
    const now = runtime.clock();
    const scope = runtime.store.getScope(taskId);
    const revision = revisionViewOf(ref);
    // A broken revision brief blocks the whole approval surface (audit
    // IV-3): no nonce is minted over a batch nobody can verify.
    const revisionBroken = revision !== null && "problem" in revision;
    const saved = ref && currentDocument(runtime.store, runtime.evidenceRoot, ref.id);
    // The nonce is minted at render, per viewer, bound to the digest being
    // shown — the browser approval flow starts here and nowhere else.
    // …and only through an OPEN consent door (v48): an unreadable route,
    // a route that cannot run, or a pre-routing row whose approval lapsed
    // gets recovery copy, never a nonce.
    const routeView = routeViewOf(taskId, ref, scope, now, who);
    // The approval summary (the terms diet), read once with its whole context: what every approval surface here shows,
    // and its key is part of the digest the form posts, so a change to what it says refuses a stale press.
    const approvalSummary = scope === null ? null : approvalSummaryOf(scope, summaryContextOf(runtime.store, taskId, scope, now, routeView?.evidence ?? null));
    const approvalDigest =
      scope === null || !approvalSummary || saved?.missing ? null : approvalFormDigest(scope.digest, saved?.current?.sha256 ?? null, approvalSummary.key);
    // The deck asks only for the session's approval terms. A task page additionally reads the
    // family, attempts and result, and may mint a nonce. Keep one approval rule for both.
    const reviewable = scope !== null && approvalDigest !== null && !approvalOf(scope).approved
      && !revisionBroken && ref?.plan !== "requested" && consentDoorOf(scope, routeView).open;
    const page = render.approvalOnly ? { approvalDigest, reviewable } : ((): TaskViewInput => {
      // A read-only refresh (package 2) reads the same facts WITHOUT minting:
      // a five-second poll must never churn the bounded nonce store, and a
      // fragment carries no password form to bind a nonce to.
      const nonce =
        who.via === "cookie" && reviewable
          ? render.mintNonce === false ? "unminted" : runtime.mintApprovalNonce(who.name, taskId, approvalDigest)
          : "";
      const runs = ref === null ? [] : runtime.store.runsFor(ref.id);
      const completion = (() => {
        // v40 fix: a reviewer run finishes AFTER the build it reviews and
        // carries no proof verdict of its own — without this filter, its
        // "no-change" outcome would hijack the task's own completion card
        // the instant a review lands, showing "proof missing" for a proof
        // that is right there on the builder's run.
        const latest = runs.find(runIsTaskResult);
        if (latest === undefined) return null;
        const artifacts = runtime.store.artifactsFor(latest.id);
        const verdict = runtime.store.proofVerdictFor(latest.id);
        const review = runtime.reviewFactsFor(latest.id);
        return {
          runId: latest.id,
          outcome: latest.outcome,
          hasTerminalDiff: artifacts.some(one => one.kind === "terminal-diff"),
          hasHandoff: artifacts.some(one => one.kind === "handoff"),
          // The closed machine-authored verdict (Priority 2), computed once
          // at completion by adjudicate() and never re-inferred here — null
          // only for a run that predates the proof system.
          proofVerdict: verdict?.verdict ?? null,
          machineVerdict: verdict?.machineVerdict ?? null,
          proofReasons: verdict?.reasons ?? [],
          proofMatrix: verdict?.matrix ?? [],
          proofMatrixLinks: evidenceLinksFor(artifacts),
          proofAccepted: runtime.store.proofAcceptance(latest.id) !== null,
          qualityMode: latest.qualityMode ?? "default",
          // Either direction: the ORIGINAL task's page finds the chain by
          // its own latest run (the one that triggered a draft); a DRAFT
          // task's page finds the SAME chain by being named as the draft.
          repairChain: runtime.store.repairChainFor(latest.id) ?? runtime.store.repairChainForDraft(taskId),
          // v50: the bounded review-retry history of this exact result —
          // the same projection the CLI and dispatch diagnosis read.
          reviewRetry: runtime.store.reviewRetryStateOf(latest.id),
          // The same review facts every other surface projects for this run.
          review,
          receipt:
            latest.outcome === "built" || latest.outcome === "no-change"
              ? completionReceiptView(runtime.store, latest, artifacts, runtime.evidenceRoot, review)
              : null,
        };
      })();
      // Adaptive execution plans (v44): the plan-revision ledger and live
      // milestone projection, both null for a task with no plan at all.
      // taskChatFocus below reads the SAME two calls, so the task page and
      // focused chat always render identical facts (c2).
      const planRevisions = ref === null ? null : revisionLedgerOf(ref.id);
      const planApproved = scope !== null && approvalOf(scope).approved;
      const milestoneProgress = ref === null ? null : progressOf(ref.id, planRevisions?.current?.document ?? null, !planApproved);
      const family = runtime.familyOf(taskId);
      const recordedAssignment = family?.current.id !== taskId ? null : assignmentOf(runtime.store, taskId, now, runtime.workAccess(), runtime.evidenceRoot);
      const assignment = freshAssignment(recordedAssignment, completion?.receipt ?? null);
      const progressRun = runs.find(one => runIsLive(one))?.id ?? completion?.runId ?? null;
      // The decision card is about a waiting approval: an approved task (a build, its result) never pays for it.
      const approvalDecisionRead = scope === null || approvalOf(scope).approved
        ? { decision: null, next: null }
        : approvalDecisionWithNext(runtime.store, taskId, scope, now, {
            evidenceRoot: runtime.evidenceRoot, access: runtime.workAccess(), viewer: who.name, canSee: repo => runtime.visible(repo),
          });
      const planBundle = ref === null || !saved?.document ? null : runtime.store.latestPlanContractBundle(ref.id);
      return {
          guide: guided(family?.root.id ?? taskId, now),
          assignment,
          checkProgress: progressRun === null ? null : runtime.store.checkProgress(progressRun),
          task: found,
          status: workRowOf({ ...found, repo: ref?.repo ?? null }, now, completion?.receipt).status,
          dispatch: diagnoseTaskDispatch(runtime.store, taskId, now, runtime.admissionList()),
          // v52: the exact-run control — the same projection the focused
          // chat and `task show` read.
          control: ref === null ? { kind: "none" as const } : taskControlOf(runtime.store, ref.id, now),
          canRetryReview: who.via === "cookie" && who.role === "approver",
          strikes: ref?.strikes ?? 0,
          filer: runtime.store.taskFiler(taskId),
          // v105: a waiting task whose monthly budget is used up says so.
          budgetHold: (() => {
            if (ref === null || found.state !== "queued") return null;
            // Only work billed to an API key waits on a budget (its approved agent's, or Claude's by default).
            const hold = runtime.store.budgetGate(now)({ ...runtime.store.budgetSubject(ref.id),
              agents: runtime.store.agentsFor([runtime.store.getScope(taskId)?.approvedProfile?.provider ?? "claude"]) });
            if (hold.over === null) return null;
            return hold.why === "unpriced" ? `${budgetHoldWords(hold, monthOf(now).name)}; this waits until then`
              : `${budgetLabel(hold.over)} monthly budget is used up, so this waits until next month or a higher budget`;
          })(),
          // Sprint 8: a waiting task the organisation policy stops says which rule, or that it runs lowered.
          policyHold: (() => {
            if (ref === null || found.state !== "queued") return null;
            const base = runtime.store.getScope(taskId)?.approvedProfile ?? null;
            if (base === null) return null;
            const verdict = runtime.store.runPolicy(base);
            return !verdict.ok ? `${verdict.message.replace(/ An instance operator can change it in Settings → Policy\.$/, "")} It waits until the policy allows it.` : verdict.lowered;
          })(),
          approvalRules: (() => {
            const repo = ref?.repo ?? null;
            if (repo === null) return null;
            const rules = runtime.store.approvalRules(repo);
            if (!rules.notRequester && !rules.protectProject && rules.protectedPaths.length === 0) return null;
            const gate = runtime.store.approvalGate(taskId, "\u0000nobody", "person");
            return { words: rulesSummary(rules), votes: runtime.store.approvalVotes(taskId, approvalOf(scope).approved ? undefined : approvalDigest ?? "").map(one => one.approver), needsTwo: gate.verdict === "vote" || (gate.verdict === "seal" && gate.protectedWork) };
          })(),
          plan: ref?.plan ?? null,
          planAuto: planAutoPending(runtime.store, taskId, now),
          planSource: planSourceOf(runtime.store, taskId),
          retryPins: retryPinsOf(runtime.store, taskId),
          // A plan that stopped on its checks (engine-reads.ts planStoppedFor): its words and what Plan again binds to.
          planStopped: planStoppedFor(runtime.store, taskId),
          // A planner's own backoff: the last attempt's reason and what its agent said, while it waits to plan again.
          planBackoff: planBackoffFor(runtime.store, taskId, now),
          planDocument: saved?.document ?? null,
          documentHash: saved?.current?.sha256 ?? null,
          planUnavailable: saved?.missing ?? false,
          planContract: ref === null || planBundle === null ? null : planContractViewOf(ref.id, scope, planBundle.contract),
          planCommittee: ref === null || planBundle === null ? null : planCommitteeRecordOf(runtime.store, runtime.evidenceRoot, ref.id, planBundle.committee),
          deliverable: ref?.deliverable ?? "branch",
          report: ref === null ? null : readVerifiedReport(runtime.store, runtime.evidenceRoot, ref.id),
          revision,
          planRevisions,
          milestoneProgress,
          // v40: the fallback for a task page with no completed run yet (a
          // freshly drafted, unapproved repair) — completion's own branches
          // cover every case once a run exists.
          repairChain: completion !== null ? null : runtime.store.repairChainForDraft(taskId),
          repo: ref?.repo ?? null,
          filedVia: runtime.store.filedViaOf(taskId),
          // v126: where the work came from (a flow, an outside event), from what was kept when it was filed.
          origin: (() => { const { repos, viewer } = runtime.workAccess(); return originOf(runtime.store, taskId, repo => repos === null || repos.includes(repo), viewer); })(),
          coordinator: (() => {
            const who = runtime.store.coordinatorProvenanceOf(taskId);
            if (who === null) return null;
            // RELATIVE age (round-2 finding 5): "12m ago" reads at a glance;
            // an absolute stamp makes the operator do arithmetic.
            const ago =
              who.filedAt === null
                ? null
                : (() => {
                    const minutes = Math.max(0, Math.round((now.getTime() - new Date(who.filedAt).getTime()) / 60_000));
                    if (minutes < 60) return `${minutes}m ago`;
                    if (minutes < 60 * 24) return `${Math.round(minutes / 60)}h ago`;
                    return `${Math.round(minutes / (60 * 24))}d ago`;
                  })();
            return { label: who.label, filedAgo: ago };
          })(),
          holds: ref === null ? [] : redactTaskViewHolds(runtime, runtime.store.activeHolds(ref.id, now)),
          claimed: ref === null ? false : runtime.store.hasLiveClaim(ref.id, now),
          // The chain, both directions of trust: blockers outside the ceiling
          // are named but wear no state and no link (same redaction the board
          // applies to blockerState).
          // One that has finished holds nothing up, so it isn't there at all.
          waitsFor: runtime.store.blockerEdges(taskId).flatMap(({ blocker: blockerId, untilLanded }) => {
            const blockerRef = runtime.store.lookupRef(blockerId);
            const admitted = blockerRef !== null && runtime.visible(blockerRef.repo);
            const found = runtime.store.getTask(blockerId), blocker = admitted ? found : null;
            const unlanded = untilLanded && !taskVersionLanded(runtime.store, blockerId), waitingToLand = admitted && unlanded;
            if (!admitted && found?.state === "done" && !unlanded) return [];
            return { id: !admitted && runtime.restricted() ? "restricted task" : blockerId, title: blocker === null ? null : blocker.title, state: blocker === null ? null : blocker.state, admitted, ...(waitingToLand ? { untilLanded: true } : {}) };
          }),
          // Candidates a "wait for" or replacement select may offer: this
          // TASK's own project, even when the sidebar is in all-project mode.
          // That keeps repair complete without ever mixing unrelated projects.
          waitCandidates: (() => {
            if (who.via !== "cookie") return [];
            const candidateRepo = ref?.repo ?? who.session.project;
            return candidateRepo === null
              ? []
              : runtime.store
                  .listTasksScoped(candidateRepo, undefined, 100, null)
                  .filter(one => one.id !== taskId && (one.state === "queued" || one.state === "running") && runtime.visible(one.repo))
                  .map(one => ({ id: one.id, title: one.title }));
          })(),
          // The one liveness fact, computed here where the store is: the run
          // whose lease is the task's CURRENT claim — not merely the first
          // unfinished run (round-4 finding, A1).
          liveRunId: (() => {
            if (ref === null) return null;
            const found = runtime.store.runsFor(ref.id).find(one => runIsLive(one));
            return found === undefined ? null : found.id;
          })(),
          // Live steering: the Claude build that takes Pause right now, and where its latest pause stands.
          livePause: (() => {
            const run = ref === null ? null : runtime.store.liveInputRun(ref.id, now);
            if (run === null) return null;
            const pause = runtime.store.livePauseOf(run);
            const until = pause?.pausedAt == null || pause.limitMs === null ? null : new Date(Date.parse(pause.pausedAt) + pause.limitMs).toISOString();
            return { run, state: pause?.state ?? null, until, limitMs: pause?.limitMs ?? null };
          })(),
          worker: (() => {
            const runners = runtime.store.listRunners().filter(one => one.retiredAt === null);
            const eligible = ref?.repo === null || ref?.repo === undefined
              ? []
              : runners.filter(one => one.repos.includes(ref.repo as string));
            const answering = eligible.filter(one => runnerAlive(one, now));
            return {
              answering: answering.length,
              registered: eligible.length,
              totalRegistered: runtime.restricted() ? eligible.length : runners.length,
              lastHeard: eligible.map(one => one.heartbeatAt).sort().at(-1) ?? null,
            };
          })(),
          gaps:
            ref?.repo === null || ref?.repo === undefined
              ? []
              : computeGaps(runtime.store, ref.repo, now).filter(one =>
                  one.unblocks.includes(taskId) || one.alsoBlocks.includes(taskId),
                ),
          peekable: runtime.options.localRunner !== undefined,
          position: runtime.store.queuePosition(taskId),
          mirror: runtime.store.mirrorByTask(taskId),
          scope,
          approvalDigest,
          approvalSummary,
          approvalDecision: approvalDecisionRead.decision,
          approvalNext: approvalDecisionRead.next,
          // The phase route (v47): one projection for the card, the ceremony,
          // and the focused chat, with the readiness this task's runners report.
          route: routeView,
          chosenAgents: ref !== null && ((ref.builderProvider != null && ref.builderModel != null) || (ref.reviewerProvider != null && ref.reviewerModel != null))
            ? {
                builder: ref.builderProvider != null && ref.builderModel != null ? { provider: ref.builderProvider, model: ref.builderModel } : null,
                reviewer: ref.reviewerProvider != null && ref.reviewerModel != null ? { provider: ref.reviewerProvider, model: ref.reviewerModel } : null,
              }
            : null,
          canEditRoute: who.role === "approver",
          canChangeDependencies: who.via === "cookie" && who.authority !== "local-owner" && runtime.store.isInstanceOperator(who.name),
          // Results routing (slice 1): the family's saved record, or the one its rows give now; never a reason to fail the page.
          resultRecord: resultRecordWordsOf(runtime.store, taskId, runtime.evidenceRoot, now),
          spendDefaults: runtime.store.getSpendDefaults(),
          permissionDefault: runtime.store.permissionDefault().mode,
          permissionMode: ref?.permissionMode ?? null,
          qualityDefault: runtime.store.qualityDefault().mode,
          qualityMode: ref?.qualityMode ?? null,
          publication: (() => {
            // The latest publication across this task's runs, with its
            // OBSERVED CI state (audit SD-5): the reviewer learns PR and CI
            // here instead of spelunking run pages.
            if (ref === null) return null;
            for (const one of runtime.store.runsFor(ref.id)) {
              const found = runtime.store.publicationForRun(one.id);
              if (found !== null) return found;
            }
            return null;
          })(),
          runs: displayRuns(runtime.store, runs),
          completion,
          decisions: ref === null ? [] : runtime.store.decisionsForTask(ref.id),
          incidents: ref === null ? [] : runtime.store.incidentsForTask(ref.id),
          coordinatorProposals: (() => {
            if (ref === null || ref.repo === null || who.role !== "approver") return null;
            const rows = runtime.store.listCoordinatorProposals({ repos: [ref.repo], taskId });
            return { rows, decisions: decisionsFor(runtime.store, rows), now };
          })(),
          leadAnswers: family === null || family.problem !== null ? [] : leadAnswersOf(runtime.store, family, who.role === "approver" && who.via === "cookie" ? who.name : null),
          steering: ref === null ? [] : runtime.store.listSteerNotes(ref.id),
          base: taskBaseOf(runtime.store, taskId, baseGit),
          steeringLive: ref !== null && runtime.store.steeringLiveBuild(ref.id, now) !== null,
          steeringRun: ref === null ? null : runtime.store.steeringLiveBuild(ref.id, now),
          release: ref === null ? null : releaseViewOf(runtime.store, ref.externalId, now, authority => releaseObligationsOf(runtime.store, runtime.evidenceRoot, authority)),
          canStopRelease: who.role === "approver" && who.via === "cookie",
          autoRelease: ref === null ? null : autoReleaseOf(runtime.store.getScope(ref.externalId)),
          releaseCiRunning: ref !== null && releaseCiRunningOf(runtime.store, ref.externalId) !== null,
          approvalProof: (() => {
            // The proof of the approval shown: its approver, its exact sealed digest (approvedDigest === digest when approved).
            const scope = ref === null ? null : runtime.store.getScope(ref.externalId);
            return scope === null || scope.approvedBy === null || scope.approvedDigest === null ? null
              : approvalProofOf(runtime.store, ref!.externalId, scope.approvedBy, scope.approvedDigest);
          })(),
          routeChange: ref === null ? null : routeChangeOf(runtime.store, ref.externalId),
          followThroughData: who === undefined || familyInWebReach(runtime.store, who, taskId, runtime.visible) === null ? null : followThroughData(runtime.store, runtime.evidenceRoot, taskId, taskHref(taskId), who.role === "approver" && who.via === "cookie" && !runtime.store.isDemo(), runtime.clock()),
          fastGrown: (() => {
            if (ref === null || runtime.store.getTask(ref.externalId)?.state !== "done" || !fastStarted(runtime.store, ref.externalId)) return null;
            const last = runtime.store.lastBuilderRun(ref.id);
            return last === null ? null : fastChangeProblem(runtime.store, ref.externalId, last.id);
          })(),
          steerRecent: ref === null ? [] : runtime.store.runsFor(ref.id).filter(one => one.outcome !== null).map(one => one.id).sort((a, b) => b - a).slice(0, 5),
          // The running attempt's composer, for an approver on a browser session (steer-controls.ts).
          steerComposer: (() => {
            const run = ref === null ? null : liveAttemptOf(runtime.store, ref.id, now);
            return run === null ? null : steerControlsFor(runtime.store, ref!.externalId, run, now, who?.role === "approver");
          })(),
          // "publishes as" reads ONLY publicationGrantFor(repo) — the grant
          // the publisher would act under — never listGrants(), which is
          // dispatch authority (slice 1c).
          grant: ref === null || ref.repo === null ? null : runtime.store.publicationGrantFor(ref.repo),
          csrf: who.via === "cookie" ? who.session.csrf : "",
          nonce,
          problem,
          now,
        };
    })();
    return {
        ...page,
        // Cockpit B2: whether this person's remembered password may approve these exact terms (the same rule approve()
        // applies), and since when.
        // The one password rule every approve form reads (approval-password.ts): remembered since when, or a local
        // owner's no-password approval (eligible, or why not and where to go).
        ...((): { approvalFresh: string | null; approvalLocal: LocalApprovalView | null } => {
          const scope = ref === null ? null : runtime.store.getScope(ref.externalId);
          if (scope === null || ref === null || who?.via !== "cookie") return { approvalFresh: null, approvalLocal: null };
          const fresh = withFreshness("approve-standard", () => freshnessFor(who.name, Date.now(), true));
          const field = approvalPasswordField(runtime.store, { name: who.name, taskId: ref.externalId, scope, passwordless: false,
            localOwner: who.authority === "local-owner", freshAt: fresh?.at ?? null, returnTo: taskHref(ref.externalId) });
          return { approvalFresh: field.field === "remembered" ? field.since : null,
            approvalLocal: field.field === "none" && field.why === "local-owner" ? { eligible: true as const }
              : field.field === "local-refused" ? { eligible: false as const, message: field.message, href: field.href, action: field.action } : null };
        })(),
    };
  }

  /** Resolve a task-scoped chat lens without trusting its query string.
   * Only an admitted task becomes model context or visible page copy. */
  function taskChatFocus(taskId: string | null, now: Date, who?: Who, options: { mintNonce?: boolean; current?: TaskViewInput } = {}): TaskChatFocus | null {
    if (taskId === null || taskId.length === 0 || taskId.length > 64 || hasForbiddenControls(taskId)) return null;
    const family = runtime.familyOf(taskId);
    if (family === null) return null;
    taskId = family.current.id;
    const task = family.current;
    const ref = runtime.store.lookupRef(taskId)!;
    const scope = runtime.store.getScope(taskId);
    // The focused chat is a lens over the task page's own assembled facts.
    // Reusing that projection keeps approval nonces, joint approval digests,
    // revision verification, decisions, and result evidence on one source
    // of truth instead of growing a chat-only lifecycle.
    const view = who === undefined || family.problem !== null ? null
      : options.current?.task.id === taskId ? options.current : taskViewData(taskId, who, null, options);
    const runs = view?.runs ?? runtime.store.runsFor(ref.id);
    const latest = runs.find(runIsTaskResult) ?? null;
    const approval = approvalOf(scope);
    const live = runs.find(one => runIsLive(one)) ?? null;
    const planRevisions = view?.planRevisions ?? revisionLedgerOf(ref.id);
    return {
      id: family.root.id,
      executionId: task.id,
      family,
      guide: guided(family.root.id, now),
      historyData: familyHistoryData(family),
      title: family.root.title,
      state: task.state,
      status: view?.status ?? workRowOf({ ...task, repo: ref.repo }, now).status,
      assignment: view?.assignment ?? assignmentOf(runtime.store, task.id, now, runtime.workAccess(), runtime.evidenceRoot),
      project: ref.repo === null ? null : projectName(ref.repo),
      now,
      dispatch: view?.dispatch ?? diagnoseTaskDispatch(runtime.store, taskId, now, runtime.admissionList()),
      scope: scope === null ? "none" : approval.approved ? "approved" : "needs approval",
      plan: ref.plan,
      // Adaptive execution plans (v44): the identical ledger/progress
      // projection the task page renders (c2) — reused from `view` when
      // available, computed fresh only when this call has no `who`.
      planRevisions,
      milestoneProgress: view?.milestoneProgress ?? progressOf(ref.id, planRevisions?.current?.document ?? null, !approval.approved),
      // What a failed task missed, said as the task page says it.
      failure: task.state === "failed" ? failureOf(family.versions.flatMap(version => runtime.store.runsFor(version.refId)), view?.assignment ?? assignmentOf(runtime.store, task.id, now, runtime.workAccess(), runtime.evidenceRoot)) : null,
      claimed: view?.claimed ?? runtime.store.hasLiveClaim(ref.id, now),
      liveRun: live === null ? null : { id: live.id, runner: live.runner, startedAt: live.startedAt, phase: live.phase },
      checkProgress: view?.checkProgress ?? (live === null && latest === null ? null : runtime.store.checkProgress((live ?? latest)!.id)),
      control: view?.control ?? taskControlOf(runtime.store, ref.id, now),
      route: view?.route ?? null,
      approval:
        view === null || view.approvalDigest == null || who?.role !== "approver" || scope === null || approval.approved
          ? null
          : {
              scope,
              nonce: view.nonce,
              digest: view.approvalDigest,
              summary: view.approvalSummary ?? null,
              planDocument: view.planDocument,
              planContract: view.planContract ?? null,
              deliverable: view.deliverable ?? "branch",
              revision: view.revision ?? null,
              coordinator: view.coordinator ?? null,
              origin: view.origin ?? null,
              repairChain: view.repairChain ?? null,
              releaseCiRunning: view.releaseCiRunning === true,
            },
      decisions: (view?.decisions ?? runtime.store.decisionsForTask(ref.id))
        .filter(one => one.state === "open" || one.state === "expired")
        .map(one => ({ ...one, taskId: task.id, repo: ref.repo, provider: runtime.store.getRun(one.run)?.provider ?? null })),
      publication: view?.publication ?? null,
      result:
        view?.completion?.receipt !== undefined && view.completion.receipt !== null
          ? view.completion.receipt
          : latest === null || (latest.outcome !== "built" && latest.outcome !== "no-change")
          ? null
          : completionReceiptView(runtime.store, latest, runtime.store.artifactsFor(latest.id), runtime.evidenceRoot, runtime.reviewFactsFor(latest.id)),
    };
  }

  /** The newest pull request any version of this task opened through Complete; else, for a result completed
   * without one, the offer to open it (an approver's browser session only). */
  /** Where "Complete and open a pull request" would open one for this result, or null when it isn't offered. */
  function pullRequestTargetOf(runId: number): string | null {
    const run = runtime.store.getRun(runId);
    const publishing = publishingOf(runtime.store, run === null ? null : runtime.store.refById(run.taskRef)?.repo ?? null);
    if (!publishing.on || publishing.legacy || runtime.store.publicationForRun(runId) !== null || pullRequestBlocker(runtime.store, runId) !== null) return null;
    return `${publishing.githubRepo} into ${publishing.base}`;
  }

  function taskPullRequestOf(taskId: string, who: Who): TaskPullRequest | null {
    const family = runtime.familyOf(taskId);
    const rootId = family?.root.id ?? taskId;
    const repo = runtime.store.lookupRef(taskId)?.repo ?? null;
    const publishing = publishingOf(runtime.store, repo);
    const target = publishing.on ? publishing.base : null;
    const view = currentPullRequestOf(runtime.store, family);
    if (view !== null) {
      const publication = runtime.store.publicationForRun(view.runId);
      const fact = publication === null ? null : { ...pullRequestFactOf({ ...publication, merged: view.state === "merged" })!,
        note: view.state === "merged" ? `${view.detail}${view.mergeCommit === null ? "" : ` Merge commit ${view.mergeCommit.slice(0, 12)}.`}` : null };
      return { taskId: rootId, view: { ...view, canMerge: view.canMerge && who.role === "approver" && who.via === "cookie" }, offer: null, target, fact };
    }
    if (!publishing.on || who.via !== "cookie" || who.role !== "approver") return null;
    const assignment = assignmentOf(runtime.store, taskId, runtime.clock(), runtime.workAccess(), runtime.evidenceRoot);
    const receipt = assignment?.receipt ?? null;
    if (assignment?.state !== "complete" || receipt === null || receipt.taskId !== family?.current.id || runtime.store.publicationForRun(receipt.runId) !== null || pullRequestBlocker(runtime.store, receipt.runId) !== null) return null;
    return { taskId: receipt.taskId, view: null, offer: { taskId: receipt.taskId, runId: receipt.runId, digest: receipt.digest }, target };
  }

  /** Land on main (everyday-8 #1): for a project with no pull requests, whether this task's accepted work landed on its
   * branch, and whether this viewer may land or undo it now. Null when neither applies. */
  function taskLandingOf(taskId: string, who: Who): TaskLanding | null {
    const repo = runtime.store.lookupRef(taskId)?.repo ?? null;
    if (repo === null || publishesThroughPullRequests(runtime.store, repo)) return null;
    const rootId = runtime.familyOf(taskId)?.root.id ?? taskId;
    const record = landingOf(runtime.store, rootId);
    const assignment = assignmentOf(runtime.store, taskId, runtime.clock(), runtime.workAccess(), runtime.evidenceRoot);
    const complete = assignment?.state === "complete";
    if (!complete && record === null) return null;
    const person = who.via === "cookie" && who.role === "approver";
    // Already on the branch though Toolroll didn't land it (merged by hand, or its handed-off commit brought in): said,
    // with no Land. Display only (everyday-9 A3): it grants nothing.
    const history = landingHistoryOf(runtime.store, repo, rootId, complete ? assignment?.receipt?.head ?? null : null, baseGit);
    // A later commit that exactly reverted it (the person's own revert) is said, and Undo, which would revert it again, isn't offered.
    if (history !== null && !history.recorded) return { taskId: rootId, landed: history.words, onBranch: true, canLand: false, canUndo: person && !history.reverted && broughtInOnBranch(runtime.store, repo, rootId, baseGit) };
    const standing = history;
    // A landing commit kept for the person's own merge (their folder had the branch checked out): its exact command,
    // read from the record, so a reload after Land still shows it.
    const kept = complete && (record === null || record.undone) ? keptHandoffOf(runtime.store, repo, rootId, assignment?.receipt?.head ?? null) : null;
    return { taskId: rootId, landed: standing?.words ?? null, onBranch: standing?.landed === true, canLand: person && complete && (record === null || record.undone), canUndo: person && record !== null && !record.undone && standing?.reverted !== true,
      ...(kept === null ? {} : { kept }) };
  }

  /** Run checks in place on a result's commit: an approver's browser session, outside the demo, when the project has a
   * check and none is waiting or running on it. Comes back to `returnTo`. */
  function runChecksHere(runId: number | null, who: Who, returnTo: string): { action: string; level: "quick" | "full"; returnTo: string } | null {
    if (runId === null || who.via !== "cookie" || who.role !== "approver" || runtime.store.isDemo()) return null;
    const run = runtime.store.getRun(runId);
    const followUps = run === null ? null : followUpsFor(runtime.store, runtime.evidenceRoot, run, runtime.clock());
    if (followUps === null || !(followUps.quick || followUps.full) || followUps.checks.some(one => one.state === "waiting" || one.state === "running")) return null;
    return { action: `/r/${runId}/checks`, level: followUps.full ? "full" : "quick", returnTo };
  }

  /**
   * One page per task (docs/plans/one-page-task-and-agent.md): the tab the address named, the Result tab's result with
   * every result attempt to pick from, and every link that would open a result page of this family (its /review deep
   * link, a build's /r/<n>) pointed at this page's Result tab instead — the person stays on the task.
   */
  function onePageView(view: BrowserTaskView, family: TaskFamily | null, runs: readonly (Run & { taskId: string })[], extras: TaskPageExtras): BrowserTaskView {
    const root = family?.root.id ?? view.id;
    const current = family?.current.id ?? view.id;
    const versions = new Set(family?.versions.map(one => one.id) ?? [view.id]);
    const results = new Map(runs.filter(run => runIsTaskResult(run) && (extras.admissible === undefined || extras.admissible.has(run.id))).map(run => [run.id, run.taskId] as const));
    const tabHref = (taskId: string, run: number | null, section: string | null, hash: string): string =>
      `${taskHref(root)}?${taskId !== current ? `version=${encodeURIComponent(taskId)}&` : ""}tab=result${run === null ? "" : `&run=${run}`}${section === null || section === "summary" ? "" : `&section=${section}`}${hash}`;
    const toTab = (href: string): string => {
      // A result's one address (task-link.ts), or an old one it replaced, at any version of this family: this page's
      // Result section, spelled from its root (the run's own version when the address named the root).
      const canonical = taskLinkFromLegacy(href) ?? href;
      const result = /^\/t\/([A-Za-z0-9._~%-]{1,200})\?tab=result(?:&run=([0-9]{1,15}))?(?:&section=(summary|changes|checks))?(#[A-Za-z0-9_.:-]{1,160})?$/.exec(canonical);
      if (result !== null) {
        const named = decodeURIComponent(result[1]!);
        const run = result[2] === undefined ? null : Number(result[2]);
        const taskId = run !== null && named === root && results.has(run) ? results.get(run)! : named;
        if (versions.has(taskId)) return tabHref(taskId, run, result[3] ?? null, result[4] ?? "");
      }
      const record = /^\/r\/([0-9]{1,15})$/.exec(href);
      if (record !== null && results.has(Number(record[1]))) return tabHref(results.get(Number(record[1]))!, Number(record[1]), null, "");
      return href;
    };
    const link = <T extends { href: string | null }>(one: T | null): T | null => one === null ? null : { ...one, href: one.href === null ? null : toTab(one.href) };
    const status = view.status === null ? null : { ...view.status, action: view.status.action === null ? null : link(view.status.action),
      status: { ...view.status.status, details: view.status.status.details.map(one => ({ ...one, href: one.href === null ? null : toTab(one.href), action: one.action === null ? null : link(one.action) })) } };
    const selected = extras.result?.selected ?? null;
    // Each result named as its attempt: the Nth build of this task, its revisions' included (the workbench counts the same).
    const builds = runs.filter(run => run.role === "builder" || run.role === "scout" || run.role === "repair").map(run => run.id).sort((a, b) => a - b);
    const byId = new Map(runs.map(run => [run.id, run]));
    const ordinal = new Map(builds.map((id, index) => [id, index]));
    const attempts = [...results.entries()].sort((a, b) => b[0] - a[0]).map(([id, taskId]) => {
      const run = byId.get(id)!;
      const outcome = run.outcome === "built" ? "result" : run.outcome === "no-change" ? "no change" : run.outcome === null ? "never finished" : run.outcome;
      const at = ordinal.get(id) ?? -1;
      return { label: `${at < 0 ? `Build #${id}` : `Attempt ${at + 1}`} · ${outcome}`, href: tabHref(taskId, id, null, ""), current: selected?.build === id };
    });
    return {
      ...view,
      status,
      ...(view.failure == null ? {} : { failure: { ...view.failure, link: link(view.failure.link) } }),
      ...(view.earlier == null ? {} : { earlier: { ...view.earlier, attempts: view.earlier.attempts.map(one => ({ ...one, href: toTab(one.href) })) } }),
      ...(view.thread === undefined ? {} : { thread: view.thread.map(one => ({ ...one, link: link(one.link) })) }),
      // The previous result's fold moves to the Result tab when there is one.
      sections: selected === null ? view.sections : view.sections.filter(one => one.id !== "result"),
      tab: extras.tab ?? "activity",
      result: selected === null ? null : { selected, current: extras.result!.current, attempts,
        // Fresh per-render request tokens (32 hex) are not what it shows: left out, so an unchanged result keeps its stamp.
        revision: createHash("sha256").update(JSON.stringify(selected).replace(/\b[a-f0-9]{32}\b/g, "")).digest("hex").slice(0, 16) },
    };
  }

  function taskScreen(
    response: ServerResponse,
    who: Who,
    taskId: string,
    problem: string | null,
    status: number,
    scopeDraft?: URLSearchParams,
    cancelDraft?: string,
    editPlan = false,
    extras: TaskPageExtras = {},
  ): void {
    // A terminal client's act: the refusal's own words, in place (http.ts refusedInPlace).
    if (problem !== null && refusedInPlace(response, status, problem)) return;
    const admittedFamily = runtime.familyOf(taskId);
    // A history that can't be read still shows the result the address named (the one result view): its own warning
    // says the history is unavailable, and its forms stay this result's.
    if (admittedFamily?.problem != null) {
      return runtime.sendScreen(response, status, {
        title: admittedFamily.root.title,
        chrome: runtime.chromeFor(admittedFamily.root.repo, "tasks"),
        workspace: {
          view: {
            kind: "task-history-problem",
            ...(who.via === "cookie" && who.role === "approver" && !refArchived(runtime.store, admittedFamily.current.refId)
              ? { archive: { href: taskHref(taskId) + "/archive", version: archiveVersionOf(runtime.store, [admittedFamily.current.refId]) } } : {}),
            title: admittedFamily.root.title,
            state: admittedFamily.current.state,
            problem: admittedFamily.problem,
            result: extras.result == null ? null : { selected: extras.result.selected, current: extras.result.current },
          },
        },
      });
    }
    const page = loadTaskPage(who, taskId, admittedFamily, problem, scopeDraft, cancelDraft, editPlan, extras);
    if (page === null) return refuse(response, who, 404, "no such task", "/");
    runtime.sendScreen(response, status, renderTaskPage(page));
  }

  function loadTaskPage(who: Who, taskId: string, family: TaskFamily | null, problem: string | null,
    scopeDraft: URLSearchParams | undefined, cancelDraft: string | undefined, editPlan: boolean, extras: TaskPageExtras) {
    const prefetch = requestContext.getStore()?.readPurpose === "prefetch";
    const archiveVersion = prefetch && who.via === "cookie" && who.role === "approver" && family?.current.id === taskId
      ? archiveVersionOf(runtime.store, family.versions.map(one => one.refId)) : null;
    const data = taskViewData(taskId, who, problem, { mintNonce: !prefetch });
    if (data === null) return null;
    const taskRefId = runtime.store.lookupRef(taskId)?.id ?? null;
    const roadmapArchive = taskRoadmapArchiveStateOf(runtime.store, taskRefId, family?.root.id ?? taskId, runtime.visible);
    const presentedData: TaskViewInput = {
      ...data,
      rootId: family?.root.id ?? taskId,
      rootTitle: family?.root.title ?? data.task.title,
      ...(family === null || data.assignment != null ? {} : { historyData: familyHistoryData(family) }),
      versionLabel: family !== null && family.current.id !== taskId ? `Viewing ${family.versions.findIndex(one => one.id === taskId) === 0 ? "Original" : `Revision ${family.versions.findIndex(one => one.id === taskId)}`} · ${family.current.state === "running" ? "A newer revision is running" : "A newer revision is current"}` : null,
      archived: roadmapArchive.archived,
      movedToRoadmap: roadmapArchive.movedToRoadmap,
      promotedFromRoadmap: roadmapArchive.promotedFromRoadmap,
      canPutAway: who.via === "cookie" && who.role === "approver",
      ...(scopeDraft === undefined ? {} : { scopeDraft }),
      ...(cancelDraft === undefined ? {} : { cancelDraft }),
      ...(editPlan ? { editPlan: true } : {}),
      pullRequest: taskPullRequestOf(taskId, who),
      landing: taskLandingOf(taskId, who),
      demo: runtime.store.isDemo(),
    };
    if (family !== null && family.problem === null) {
      presentedData.family = {
        root: { id: family.root.id, title: family.root.title, createdAt: family.root.createdAt, goal: runtime.store.getScope(family.root.id)?.goal ?? null },
        versions: family.versions.map(one => ({ id: one.id, title: one.title, state: one.state })),
        runs: displayRuns(runtime.store, (extras.loaded?.versions ?? family.versions.map(task => ({ task, runs: runtime.store.runsFor(task.refId) })))
          .flatMap(({ task, runs }) => (task.id === data.task.id ? data.runs : runs).map(run => ({ ...run, taskId: task.id })))),
      };
    }
    presentedData.failure = failureOf(presentedData.family?.runs ?? data.runs, data.assignment ?? null);
    presentedData.runChecks = runChecksHere(data.assignment?.receipt?.runId ?? null, who, taskHref(taskId));
    const liveRun = data.liveRunId == null ? undefined : data.runs.find(one => one.id === data.liveRunId);
    if (liveRun !== undefined) presentedData.activity = runActivityOf(runtime.store, liveRun, runtime.clock(), who.via === "cookie" && who.authority === "local-owner");
    const paneProject = runtime.restricted() ? runtime.store.lookupRef(taskId)?.repo ?? null : who.via === "cookie" ? who.session.project : null;
    const chrome = runtime.chromeFor(paneProject, "tasks");
    const mergeReady = mergeReadyViewOf(runtime.store, taskId, data.assignment ?? null, who, presentedData.runChecks ?? null, taskHref(taskId), landedOf(presentedData), data.base ?? null);
    const behind = mergeReady?.rows.find(one => one.key === "up-to-date" && one.mark === "no");
    if (behind !== undefined && presentedData.landing != null) {
      presentedData.landing = { ...presentedData.landing, behind: behind.act?.kind === "fix"
        ? { say: `${behind.say.split(". ")[0]}. Update it to bring those changes in and check both together.`, act: behind.act } : { say: behind.say, act: null } };
    }
    // A conversation about an older version still follows the current task. Its
    // approval is always read without a nonce, even alongside an open form.
    const focus = taskChatFocus(family?.root.id ?? taskId, runtime.clock(), who, {
      mintNonce: false, ...(problem === null && data.nonce === "" && pageReadsOf(runtime.store) !== null ? { current: data } : {}),
    });
    const docked = focus === null ? null : runtime.dockedConversation(who, focus, null, runtime.clock(), taskHref(focus.id));
    const rootId = family?.root.id ?? taskId;
    const live = who.via === "cookie" ? {
      room: `task:${encodeURIComponent(rootId)}`,
      at: (() => { try { return taskFingerprint(runtime.store, rootId, runtime.clock()); } catch { return null; } })(),
    } : null;
    const ship = shipViewOf(shipChecksForTask(runtime.store, rootId), runtime.clock());
    const release = releaseStepsViewOf(releaseProgressFor(runtime.store, rootId), runtime.clock());
    const machine = machineChecked(runtime.store, taskId);
    const words = machine ? machineCheckWords(runtime.store, taskId, data.liveRunId ?? null, release ?? null, runtime.clock()) : null;
    return {
      data: presentedData, rootId, family, archiveVersion, extras, chrome, docked, live, mergeReady, ship, release, machine, words,
      browser: who.via === "cookie", approver: who.role === "approver", localOwner: who.via === "cookie" && who.authority === "local-owner",
      refreshSeconds: runtime.liveRefreshSeconds(),
    } as const;
  }

  type TaskPage = NonNullable<ReturnType<typeof loadTaskPage>>;

  function renderTaskPage(page: TaskPage): Screen {
    const { data, rootId, family, extras, chrome, docked, live, mergeReady, ship, release, machine, words, refreshSeconds } = page;
    const firstView = buildTaskView(data);
    const sensitive =
      (data.pullRequest?.view?.canMerge === true && !page.localOwner) ||
      (firstView.approve != null && !firstView.approve.facts.passwordless) ||
      firstView.lead.some(b =>
        (b.key === "plan-revisions" && b.ledger.pending?.requiresPassword === true) ||
        (b.key === "mirror" && b.reopenAction !== null),
      );
    const builtView = sensitive ? buildTaskView({ ...data, degraded: "sensitive" }) : firstView;
    const decide = extras.decide === true && page.browser && page.approver
      && builtView.approval?.kind === "sheet" && builtView.approval.decision != null && builtView.approve != null
      ? {
          decision: builtView.approval.decision,
          approve: builtView.approve,
          cancel: builtView.cancel === null ? null : { action: builtView.cancel.action, fields: builtView.cancel.fields },
          planAction: `${taskHref(data.task.id)}/plan`,
          next: data.approvalNext == null ? null : { href: taskLinkOf({ task: data.approvalNext.taskId, decide: true }), left: data.approvalNext.left },
        }
      : null;
    let taskView: BrowserTaskView = {
      ...builtView,
      ...(page.archiveVersion === null ? {} : { archiveVersion: page.archiveVersion }),
      ...(decide === null ? {} : { decide }),
      ...(docked === null ? {} : { tabs: [] }),
      ...(page.approver ? {} : { chatHref: null }),
      ...(live === null ? {} : { live }),
    };
    const runs = data.family?.runs ?? data.runs.map(run => ({ ...run, taskId: data.task.id }));
    taskView = onePageView(taskView, family, runs, { ...extras, tab: extras.tab ?? "plan" });
    taskView = { ...taskView, ship, release, mergeReady };
    if (machine) {
      const card = taskView.status;
      if (words !== null && card !== null && (card.status.headline === "Building" || card.status.headline === "Checking")) taskView.status = { ...card, status: { ...card.status, sentence: words } };
      taskView.activity = null;
      taskView.steering = null;
      if (taskView.release != null) taskView.journey = null;
    }
    taskView.steps = stepRowsOf(taskView);
    const checkRow = taskView.steps?.find(row => row.key === "checks");
    if (checkRow && checkRow.sentence !== CHECKS_FAILED_AGAIN && (checkRow.state === "done" || checkRow.state === "current" || checkRow.mark === "stuck")) {
      const checking = data.runs.find(run => run.id === data.liveRunId && run.phase === "verifying-proof");
      const receipt = data.assignment?.receipt;
      const source = checking ?? data.runs.find(run => run.id === receipt?.runId);
      const check = source && checkDisplay(runtime.store, source.id, checking ? "running" : taskView.status?.status.check ?? null,
        checking ? null : receipt?.checks.running ?? receipt?.checks.level, runtime.clock(), page.localOwner && source.runner === runtime.options.localRunner);
      if (check) checkRow.sentence = check.sentence;
    }
    if (extras.result != null && !extras.result.current) {
      const build = extras.result.selected.build;
      const historical = { label: build === null ? "The task has moved on since." : `Build #${build}. The task has moved on since.`, href: taskHref(rootId) };
      const view: BrowserTaskView = {
        kind: "task", id: taskView.id, title: taskView.title, project: taskView.project, scout: taskView.scout, tabs: [],
        version: taskView.version, status: null, approval: null, lead: [], facts: [], sections: [], manage: [], cancel: null, thread: [],
        tab: "result", result: taskView.result ?? null, historical, more: [{ group: "share", label: "Copy link", kind: "copy" }],
      };
      return {
        title: `task · ${data.task.id}`,
        chrome,
        ...(sensitive ? { sensitive: true } : { refreshSeconds, functional: { script: "", app: [{ kind: "result" }] } }),
        workspace: { view },
      };
    }
    if (extras.recordPack != null) {
      taskView.sections = [
        ...taskView.sections.filter(one => one.id !== "record"),
        { id: "record", title: "Record", content: { kind: "record", pack: extras.recordPack }, open: true, count: null },
      ];
    }
    return {
      title: `task · ${data.task.id}`,
      chrome,
      ...(sensitive ? { sensitive: true } : { refreshSeconds }),
      ...(() => {
        if (sensitive) return {};
        const liveRunId = data.liveRunId ?? null;
        const liveRun = liveRunId === null ? undefined : data.runs.find(one => one.id === liveRunId);
        const app: PageWork[] = [
          ...(liveRun === undefined ? [] : [{ kind: "region" as const, region: "check-progress" as const, run: liveRun.id }]),
          ...(liveRun !== undefined && data.peekable === true ? [{ kind: "region" as const, region: "run-peek" as const, run: liveRun.id }] : []),
          ...(data.decisions.some(one => one.state === "open" || one.state === "expired") ? [{ kind: "answer" as const }] : []),
          ...(taskView.result !== null ? [{ kind: "result" as const }] : []),
        ];
        return app.length > 0 ? { functional: { script: "", app } } : {};
      })(),
      workspace: {
        view: taskView,
        ...(docked === null ? {} : { conversation: docked }),
      },
    };
  }

  /** Shared by task controls and chat proposals; both callers authorize the task first. */
  function armTaskResume(response: ServerResponse, who: Who, taskId: string, named: string, returnTo: "chat" | "task", now: Date): void {
    // The resume ceremony's first half (v52): minted by THIS POST, never
    // a GET. The nonce is bound to the exact run, this approver, and a
    // digest of the facts the confirmation restates — the run, its
    // settlement, and the scope's current approval — so a page read
    // before the approval changed cannot resume under the new terms.
    if (who.via !== "cookie") return refuse(response, who, 403, "resuming a task is a browser session's act");
    if (who.role !== "approver") return taskScreen(response, who, taskId, "your login can watch — resuming an attempt is an approver's act", 403);
    if (runtime.store.isDemo()) return taskScreen(response, who, taskId, "the demo authorizes nothing", 403);
    const ref = runtime.store.lookupRef(taskId);
    if (ref === null) return taskScreen(response, who, taskId, "That task is not available.", 404);
    if (!/^[0-9]{1,15}$/.test(named)) return taskScreen(response, who, taskId, "which attempt? the resume names the exact stopped run", 400);
    const runId = Number(named);
    const stop = runtime.store.stopOf(runId);
    const run = runtime.store.getRun(runId);
    if (stop === null || run === null || stop.taskRef !== ref.id) return taskScreen(response, who, taskId, `build #${runId} is not a stopped attempt of this task`, 409);
    if (run.role === "reviewer") return taskScreen(response, who, taskId, `build #${runId} was an old review. Nothing reruns it; open the saved result instead`, 409);
    if (stop.resumedAt !== null) return taskScreen(response, who, taskId, `build #${runId} was already resumed by ${stop.resumedBy ?? "?"}`, 409);
    const control = taskControlOf(runtime.store, ref.id, now);
    if (control.kind !== "paused" || control.run !== runId) {
      return taskScreen(response, who, taskId, control.kind === "stopping" ? `build #${runId} is still stopping. Toolroll is making sure it has ended` : `build #${runId} is no longer the one to resume. Reload and decide again`, 409);
    }
    const digest = resumeDigestOf(taskId, runId, stop.settledAt ?? "", runtime.store.getScope(taskId));
    const nonceValue = randomBytes(18).toString("base64url");
    const minted = runtime.store.mintCeremonyNonce(
      { hash: nonceHashOf(nonceValue), approver: who.name, subject: "run-resume", subjectId: runId, digest, ttlMs: 15 * 60_000 },
      now,
    );
    if (!minted.ok) return taskScreen(response, who, taskId, "too many unfinished confirmations are open — finish or let them expire", 429);
    const gate = diagnoseTaskDispatch(runtime.store, taskId, now, runtime.admissionList());
    const scope = runtime.store.getScope(taskId);
    const approved = scope !== null && approvalOf(scope).approved;
    const blocked = !approved ? "The plan isn't approved as it stands, so nothing builds until it is approved again."
      : gate !== null && gate.code !== "stopped" ? `${gate.summary}: ${gate.detail}` : null;
    return runtime.sendScreen(response, 200, {
      title: "resume",
      chrome: runtime.chromeFor(who.session.project, "tasks"),
      sensitive: true,
      workspace: {
        view: {
          kind: "task-resume",
          taskId,
          taskTitle: runtime.store.getTask(taskId)?.title ?? taskId,
          run: control.run,
          committed: control.committed,
          nonceValue,
          returnTo,
          blocked,
        },
      },
    });
  }

  /** The newest plan document for a task, verified before a byte renders.
   * Its hash is also the plan revision the approval form was minted for. */
  function planViewOf(taskRef: number): { document: string; sha256: string; run: number } | null {
    const artifact = runtime.store.latestPlanArtifact(taskRef);
    if (artifact === null) return null;
    try {
      const verified = readVerifiedArtifact(runtime.evidenceRoot, artifact);
      return verified.ok ? { document: verified.content.toString("utf8"), sha256: artifact.sha256, run: artifact.run } : null;
    } catch {
      return null;
    }
  }

  /**
   * The plan-contract record of the newest drafted plan (contract handoff,
   * task 1): what the planner was filed, what it proposed, its explicit
   * amendment, and every mechanical change between the two — verified
   * before a byte renders, and marked `current` only while the proposed
   * terms are still exactly the scope row (an operator's later edit turns
   * the record into history, never a claim about the row).
   */
  function planContractViewOf(taskRef: number, scope: Scope | null, preloaded?: import("../store.js").Artifact | null): PlanContractView | null {
    const artifact = preloaded !== undefined ? preloaded : runtime.store.latestPlanContractArtifact(taskRef);
    if (artifact === null) return null;
    try {
      const verified = readVerifiedArtifact(runtime.evidenceRoot, artifact);
      if (!verified.ok) return { run: artifact.run, problem: `the contract record no longer verifies — ${verified.problem}` };
      const record = decodePlanContractRecord(verified.content);
      if (record === null) return { run: artifact.run, problem: "the contract record is not the JSON it was sealed as" };
      return {
        run: artifact.run,
        sourceDigest: record.sourceDigest,
        filed: record.filed !== null,
        amendment: record.amendment,
        changes: record.changes,
        changeWords: describeContractChanges(record.changes),
        current: scope !== null && contractChangesOf(record.proposed, scope).length === 0,
        revision: runtime.store.revisionSourceOf(taskRef) !== null,
      };
    } catch {
      return { run: artifact.run, problem: "the contract record could not be read" };
    }
  }

  /**
   * The adaptive-plan ledger for one task: the revision currently in force,
   * any revision still 'blocked' awaiting an operator's accept or reject,
   * and the full immutable history. A task with no `plan_revision` rows at
   * all — every task filed before this feature, or one whose first
   * revision is still 'blocked' — reads `current` as a read-only
   * projection off the existing planner artifact (`planViewOf`), never
   * written back as a row: c1's "older builds with no checkpoints remain
   * readable."
   */
  function revisionLedgerOf(taskRef: number): PlanRevisionLedgerView {
    const history = runtime.store.listPlanRevisions(taskRef).map(revisionDocOf).filter((view): view is RevisionDocView => view !== null);
    const currentRow = runtime.store.currentPlanRevision(taskRef);
    const latestRow = runtime.store.latestPlanRevision(taskRef);
    const pending = latestRow !== null && latestRow.status === "blocked" ? revisionDocOf(latestRow) : null;
    let current = currentRow === null ? null : revisionDocOf(currentRow);
    if (current === null) {
      const legacy = planViewOf(taskRef);
      current =
        legacy === null
          ? null
          : {
              id: null,
              revision: 1,
              status: "applied",
              reason: "the plan the operator approved",
              evidenceLink: null,
              author: "planner",
              kind: "initial",
              authorityKind: "plan-only",
              changedFields: [],
              document: legacy.document,
              sha256: legacy.sha256,
              createdAt: "",
              resolvedAt: null,
              resolvedBy: null,
            };
    }
    return { current, pending, history };
  }

  /** The live milestone projection for a task: every milestone in the
   * CURRENT revision's document, in order, each carrying the newest
   * checkpoint's state for its exact id — a checkpoint filed against an
   * older, differently-worded revision simply has no matching ids, so its
   * milestones fall back to "pending" rather than showing stale progress
   * under a plan that no longer says that. */
  function progressOf(taskRef: number, currentDocument: string | null, planned = false): MilestoneProgressView[] | null {
    if (currentDocument === null) return null;
    const parsed = parseExecutionPlanDocument(currentDocument);
    if (!parsed.ok) return null;
    const milestones = milestonesOf(parsed.document);
    if (planned) {
      return milestones.map(milestone => ({ id: milestone.id, description: milestone.description, state: "pending", note: null, planned: true }));
    }
    const checkpoint = runtime.store.latestCheckpointForTask(taskRef);
    const byId = new Map((checkpoint?.snapshot.milestones ?? []).map(entry => [entry.id, entry]));
    return milestones.map(milestone => {
      const entry = byId.get(milestone.id);
      return { id: milestone.id, description: milestone.description, state: entry?.state ?? "pending", note: entry?.note ?? null };
    });
  }

  /**
   * The review cockpit's projection of ONE completed task (Priority 5):
   * approved intent from the scope and plan already on file, the result
   * run's sealed artifacts through the same verified readers the run page
   * uses, the stored verdict and matrix, the publication
   * rows. Nothing here is a new record: a manual completion (no run), a
   * legacy result (no proof verdict), and a broken artifact each read as
   * exactly what they are. Only the selected result is enriched — the
   * queue rows carry the done list's own facts and nothing more.
   */
  /**
   * The result detail (workspace package 3): every verified record one
   * finished run's result presentation reads, assembled once for the run
   * page, the review cockpit, and the chat's result view. Read-only.
   */
  function resultDetailOf(run: Run, who: Who, now: Date): ResultDetail {
    const taskId = runtime.store.externalIdFor(run.taskRef) ?? "?";
    const scope = runtime.store.getScope(taskId);
    const artifacts = runtime.store.artifactsFor(run.id);
    const terminal = terminalDiffView(artifacts, runtime.evidenceRoot);
    const proof = proofBundleView(runtime.store, run, artifacts, runtime.evidenceRoot);
    const handoff = structuredHandoffView(artifacts, runtime.evidenceRoot);
    const review = runtime.reviewFactsFor(run.id);
    const receipt = completionReceiptView(runtime.store, run, artifacts, runtime.evidenceRoot, review);
    // File anchors come from the PARSED sealed patch — a stat path with no
    // hunk in the patch gets no anchor, never a dangling one.
    const patch = terminal?.patch ?? null;
    const patchOk = patch !== null && !("problem" in patch);
    const diffIndex = patchOk ? parseReviewDiff(patch.text, "index") : null;
    const parsedPaths = diffIndex?.files.filter(one => one.hunks.length > 0).map(one => one.path) ?? [];
    const fileAnchors = new Map(parsedPaths.map(path => [path, diffFileAnchor(path)] as const));
    const statFiles = terminal?.stat !== null && terminal?.stat !== undefined && !("problem" in terminal.stat) ? terminal.stat.files : [];
    const cited = new Set<string>();
    for (const criterion of proof?.matrix ?? []) for (const answer of criterion.answered) if (answer.kind === "changed-path") cited.add(answer.ref);
    const touches = scope?.touches ?? [];
    const files = orderChangedFiles(
      statFiles.map(file => ({
        path: file.path,
        additions: file.additions,
        deletions: file.deletions,
        renamedFrom: file.renamedFrom ?? null,
        anchor: fileAnchors.get(file.path) ?? null,
        outsideTouches: touches.length > 0 && !withinSignedTouches(file.path, touches),
        cited: cited.has(file.path),
      })),
      cited.size > 0,
    );
    const publication = runtime.store.publicationForRun(run.id);
    let skillTest = false;
    let learningData: BrowserResultLearning | null = null;
    const learningRepo = runtime.store.refForId(run.taskRef)?.repo;
    if (learningRepo && runtime.visible(learningRepo)) {
      const data: BrowserResultLearning = { contextProblem: null, skillsSnapshot: null, knowledgeSnapshot: null, skillTestProblem: null, skillTest: null, learning: null };
      const csrf = who.via === "cookie" ? who.session.csrf : "";
      const canManage = who.role === "approver";
      try {
        const view = learningView(runtime.store, runtime.evidenceRoot, learningRepo, who.name);
        const lessons = view.lessons.filter(l => l.source === run.id);
        if (lessons.length > 0) {
          const platforms: Record<string, string> = { darwin: "macOS", win32: "Windows", linux: "Linux" };
          data.learning = {
            repo: view.repo,
            identity: view.identity,
            revision: view.revision,
            canManage: canManage && csrf !== "",
            source: run.id,
            lessons: lessons.map(l => ({
              id: l.id,
              version: l.version,
              sha: l.sha,
              observation: l.payload.observation,
              action: l.payload.action,
              lastIncluded: lastIncludedWords(view.use.get(`lesson:${l.id}`)),
              kindLabel: l.payload.kind === "system" ? "System suggestion · No change applied" : l.status === "adopted" ? "Adopted advice" : l.status === "disabled" ? "Disabled" : "Proposed lesson",
              isProject: l.payload.kind === "project",
              status: l.status,
              source: l.source,
              reviewer: l.reviewer,
              metaSummary: `${l.payload.paths.join(", ")} · ${l.payload.phases.join(", ")} · ${platforms[l.payload.platform] ?? l.payload.platform}`,
              evidence: l.payload.evidence.map(one => ({ runId: one.runId ?? l.source, artifactId: one.artifactId, excerpt: one.excerpt, sha256: one.sha256 })),
            })),
          };
        }
      } catch { /* Learning failures remain available in Settings; the result is independent. */ }
      try {
        const test = skillTestResult(runtime.store, run.id, who.name);
        if (test) {
          skillTest = true;
          data.skillTest = {
            run: test.run,
            repo: test.repo,
            sourceRun: test.sourceRun,
            feedback: test.feedback,
            revisions: [...test.revisions],
            canRevise: canManage && csrf !== "",
            nonce: canManage && csrf !== "" ? randomUUID() : null,
          };
        }
      } catch {
        data.skillTestProblem = "The saved skill test could not be verified.";
      }
      try {
        const skills = readSkillsSnapshot(runtime.store, run.id);
        const knowledge = readKnowledgeSnapshot(runtime.store, run.id);
        if (skills && skills.packages.length > 0) {
          data.skillsSnapshot = {
            packages: skills.packages.map(s => ({
              name: s.name,
              shaShort: s.sha.slice(0, 10),
              source: s.source,
              fileCountLabel: plural(s.files.length, "file", "files"),
              kb: Math.ceil(s.files.reduce((n, f) => n + Buffer.from(f.base64, "base64").length, 0) / 1024),
              skillMd: Buffer.from(s.files.find(f => f.path === "SKILL.md")!.base64, "base64").toString("utf8"),
              files: s.files.map(f => f.path),
            })),
          };
        }
        if (knowledge) {
          data.knowledgeSnapshot = {
            revision: knowledge.revision,
            inheritedFrom: knowledge.inheritedFrom,
            instructions: knowledge.instructions,
            references: knowledge.references.map(r => ({ title: r.title, path: r.path, sourceRevision: r.sourceRevision, content: r.content })),
            omitted: knowledge.omitted.map(r => ({ title: r.title, reason: r.reason })),
          };
        }
      } catch {
        data.contextProblem = "The context saved for this run could not be verified.";
      }
      if (data.contextProblem !== null || data.skillsSnapshot !== null || data.knowledgeSnapshot !== null
        || data.skillTestProblem !== null || data.skillTest !== null || data.learning !== null) {
        learningData = data;
      }
    }
    const family = runtime.familyOf(taskId);
    return {
      learningData,
      skillTest,
      taskId,
      rootId: family?.root.id ?? taskId,
      ...(family === null ? {} : { historyData: familyHistoryData(family) }),
      run: displayRuns(runtime.store, [run])[0]!,
      receipt,
      ...(() => {
        const value = assignmentOf(runtime.store, taskId, now, runtime.workAccess(), runtime.evidenceRoot);
        const assignment = value?.receipt?.runId === run.id && value.activeTaskId === taskId ? freshAssignment(value, receipt) : null;
        // The completion's own refusals for this viewer, by the same reading the server's completion uses: a person is a
        // signed-in browser; anything else is no person.
        const completeRefusal = assignment?.state !== "ready-to-check" || assignment.receipt === null ? null
          : personCompletionRefusal(runtime.store, assignment.receipt.taskId, run.id, who.via === "cookie" ? who.name : null, runtime.evidenceRoot,
              who.via === "cookie" && who.authority === "local-owner" ? { rootId: assignment.rootId } : null);
        // Work already on its branch (landingHistoryOf): nothing is left to review, so no review controls are offered.
        return { assignment, completeRefusal, landed: assignment !== null && landedNowOf(runtime.store, assignment) !== null };
      })(),
      handoff,
      proof,
      terminal,
      publication,
      pullRequestTo: pullRequestTargetOf(run.id),
      // Offered where the send-back's own yes can succeed (tasks.ts runComment): the local owner, or a signed-in approver
      // the Approve button would take with an empty field (send-back-build.ts). approve() still decides at the press.
      buildNowOnSendBack: who.via === "cookie" && who.role === "approver" && (who.authority === "local-owner" || sessionYesPossible(runtime.store, who.name, true)),
      publishing: pullRequestTargetOf(run.id) !== null ? "pull-request" : publishingOf(runtime.store, runtime.store.refById(run.taskRef)?.repo ?? null).on ? "other" : "off",
      ciFailing: publication !== null && publication.prNumber !== null && runtime.store.hasOpenCiEpisode(publication.githubRepo, publication.prNumber),
      files,
      outsideTouches: files.filter(one => one.outsideTouches).map(one => one.path),
      fileAnchors,
      diffIndex,
      comments: runtime.store.liveDiffComments(run.id).filter(isRevisionFeedback),
      // The same check that refuses a saved note's screenshot at revision time decides when it can be removed.
      unusableImageNotes: runtime.store.liveDiffComments(run.id).filter(one => isRevisionFeedback(one) && one.image != null
        && feedbackImageProblem(runtime.store, runtime.evidenceRoot, run.id, one.image) !== null).map(one => one.id),
      pastComments: runtime.store.allDiffComments(run.id).filter(one => one.reviewerRun === null && (one.consumedBy !== null || one.supersededBy !== null)),
      reviewerFindings: runtime.store.allDiffComments(run.id).filter(one => one.reviewerRun !== null),
      automaticReview: buildReviewOf(runtime.store, run.id),
      revisions: runtime.store.revisionsFromRun(run.id).flatMap(one => {
        const child = runtime.store.getTask(one.id);
        if (child === null || !runtime.visible(runtime.store.lookupRef(one.id)?.repo ?? null)) return [];
        // The same projection the Work list and the child's own page wear.
        const status = workRowOf({ ...child, repo: runtime.store.lookupRef(one.id)?.repo ?? null }, now).status;
        return [{ id: one.id, title: one.title, state: one.state, approved: approvalOf(runtime.store.getScope(one.id)).approved, standing: status.label, tone: status.tone }];
      }),
      sourceDigest: scope?.digest ?? null,
      followUps: followUpsFor(runtime.store, runtime.evidenceRoot, run, now),
      route: runtime.store.runRoute(run.id),
      // Editor links (arc 6): the deployment capability, THIS machine's
      // runner owning the run, the session's own device-side yes, and a
      // checkout to open — or nothing renders.
      editor:
        runtime.options.editorLinks !== undefined && runtime.options.localRunner !== undefined && run.runner === runtime.options.localRunner && who.via === "cookie" && who.session.editorLinks === true && run.worktree !== null && existsSync(run.worktree)
          ? { worktree: run.worktree }
          : null,
      signedCriteria: scope?.acceptance.length ?? 0,
      canAnnotate: who.via === "cookie" && patchOk && patch.text.trim() !== "",
    };
  }
  function familyHistoryData(family: TaskFamily): BrowserFamilyHistory | null {
    const problem = family.problem;
    const otherActive = family.versions.length < 2 ? 0 : new Set([...family.otherActive.map(one => one.id), ...earlierLiveVersions(family, runtime.clock())]).size;
    const versions = family.versions.length < 2 ? [] : family.versions.map((version, index) => {
      const label = index === 0 ? "Original" : `Revision ${index}`;
      const status = workRowOf(version, runtime.clock()).status;
      const runs = runtime.store.runsFor(version.refId).filter(runIsTaskResult);
      const href = `${taskHref(family.root.id)}?version=${encodeURIComponent(version.id)}`;
      return {
        id: version.id,
        label,
        current: version.id === family.current.id,
        statusLabel: status.label,
        href,
        runs: runs.map(run => ({
          id: run.id,
          href: run.outcome === "built" || run.outcome === "no-change" ? chatResultHref(family.root.id, run.id) : `/r/${run.id}`,
          outcomeLabel: run.outcome === "built" ? null : (run.outcome === "no-change" ? "No changes" : run.outcome === "failed" ? "Failed" : run.outcome ?? "Unfinished"),
        })),
      };
    });
    if (problem === null && versions.length < 2) return null;
    return { rootId: family.root.id, problem, otherActive, versions };
  }
  return { guided, projectFamilyPeek, familiesInView, familyTasksInView, revisionDestination, earlierLiveVersions, familyHistoryData, freshAssignment, workRowOf, runIsLive, runIsTaskResult, revisionViewOf, taskViewData, routeViewOf, taskChatFocus, pullRequestTargetOf, taskPullRequestOf, failureOf, explainAttempt, runChecksHere, taskScreen, armTaskResume, planViewOf, planContractViewOf, revisionDocOf, revisionLedgerOf, progressOf, resultDetailOf };
}

/** A release task the plane approved (or is checking) itself, for the task page (docs/plans/auto-approve-green.md). */
function autoReleaseOf(scope: Scope | null): { kind: "checking" | "approved"; candidate: string } | null {
  if (scope === null || scope.approvedDigest !== scope.digest || (scope.candidate ?? null) === null) return null;
  return scope.approvalBasis === "auto-green" ? { kind: "approved", candidate: scope.candidate! }
    : scope.approvalBasis === "auto-check" ? { kind: "checking", candidate: scope.candidate! } : null;
}

/** A pull request's checks as Ship shows them (DESIGN.md timing rows): each check on one elapsed-time axis
 * from the first one's start, its state in the five words' tones, and one line for the whole. Null: no checks read. */
export function shipViewOf(ship: ShipChecks | null, now: Date): NonNullable<BrowserTaskView["ship"]> | null {
  if (ship === null || ship.checks.length === 0) return null;
  const at = (iso: string | null): number | null => iso === null ? null : Date.parse(iso);
  const observed = Date.parse(ship.observedAt);
  const end = Number.isFinite(observed) ? observed : now.getTime();
  const starts = ship.checks.map(one => at(one.startedAt)).filter((one): one is number => one !== null && Number.isFinite(one));
  const origin = starts.length === 0 ? end : Math.min(...starts);
  const st = (state: CiCheckRow["state"]): TimingRow["st"] => state === "passed" ? "ok" : state === "failed" || state === "cancelled" ? "bad" : state === "running" ? "run" : state === "queued" ? "q" : "ok";
  const rows: TimingRow[] = ship.checks.map(one => {
    const start = at(one.startedAt), done = at(one.completedAt);
    const from = start ?? origin;
    return { name: one.name, ...(one.workflow === null || one.workflow === one.name ? {} : { sub: one.workflow }),
      ...(one.state === "skipped" ? { sub: "skipped" } : one.state === "neutral" ? { sub: "neutral" } : {}),
      st: st(one.state), start: Math.max(0, (from - origin) / 1000), dur: start === null ? 0 : Math.max(0, ((done ?? end) - start) / 1000) };
  });
  const passed = ship.checks.filter(one => one.state === "passed" || one.state === "skipped" || one.state === "neutral").length;
  const failed = ship.checks.filter(one => one.state === "failed" || one.state === "cancelled").length;
  // The overall status is the observation's own (the one merges read); the rows only time each check.
  // `none` (the pull request closed or merged, or GitHub reported no checks) is never painted as passed.
  const state = ship.observed === "failing" ? "failed" as const : ship.observed === "passing" ? "passed" as const : ship.observed === "running" ? "running" as const : "none" as const;
  return {
    pr: ship.prNumber, head: ship.headSha.slice(0, 7), state, rows,
    summary: state === "failed" ? (failed > 0 ? `${failed} of ${ship.checks.length} ${ship.checks.length === 1 ? "check" : "checks"} failed` : "Checks are failing on GitHub")
      : state === "running" ? `${passed} of ${ship.checks.length} checks passed` : state === "passed" ? `All ${ship.checks.length} ${ship.checks.length === 1 ? "check" : "checks"} passed`
      : "No current checks: the pull request is closed or merged, or GitHub reported none",
    observedAt: ship.observedAt,
  };
}

/** A release step's name in words (release.ts RELEASE_STEPS). */
const RELEASE_STEP_WORDS: Readonly<Record<string, string>> = {
  gate: "Release gate", approval: "Approval", check: "Release check", complete: "Complete the task", quiet: "Wait for quiet", deploy: "Deploy to this Mac",
  link: "Point the CLI at it", ci: "Pull request checks", merge: "Merge into main", tree: "Verify the merged tree", tag: "Tag", publish: "Publish to npm", homebrew: "Homebrew",
};

/** A release's steps as its progress view shows them: every step in order on one time axis, the ones not reached
 * queued, and where it stands in one line. Null: this task is no release. */
export function releaseStepsViewOf(progress: ReturnType<typeof releaseProgressFor>, now: Date): NonNullable<BrowserTaskView["release"]> | null {
  if (progress === null) return null;
  const origin = Date.parse(progress.startedAt);
  const recorded = new Map(progress.steps.map(one => [one.step, one]));
  const all = RELEASE_STEPS.filter(step => step !== "done");
  // A release that started part way (one carried under an earlier approval, or resumed from an older journal) shows
  // the steps from where its own record starts; a step missing between two recorded ones is a write that was lost.
  // A build running since the stop is the release's check, wherever the release last stopped; what follows it is to come.
  const building = progress.building, checkAt = all.indexOf("check");
  const firstAt = building === null ? all.findIndex(step => recorded.has(step)) : Math.min(all.findIndex(step => recorded.has(step)), checkAt);
  const lastAt = all.reduce((at, step, index) => recorded.has(step) ? index : at, -1);
  const steps = firstAt <= 0 ? all : all.slice(firstAt);
  const rows: TimingRow[] = steps.map(step => {
    const one = recorded.get(step);
    if (building !== null && step === "check") {
      const start = Date.parse(building.startedAt);
      return { name: RELEASE_STEP_WORDS[step] ?? step, st: "run" as const, start: Number.isFinite(start) && Number.isFinite(origin) ? Math.max(0, (start - origin) / 1000) : 0, dur: Number.isFinite(start) ? Math.max(0, (now.getTime() - start) / 1000) : 0 };
    }
    if (building !== null && all.indexOf(step) > checkAt) return { name: RELEASE_STEP_WORDS[step] ?? step, st: "q" as const, start: 0, dur: 0 };
    // A step with no record is never painted as done: between recorded ones it says so, after them it is queued.
    if (one === undefined) return all.indexOf(step) < lastAt ? { name: RELEASE_STEP_WORDS[step] ?? step, sub: "not recorded", st: "q" as const, start: 0, dur: 0 }
      : { name: RELEASE_STEP_WORDS[step] ?? step, st: "q" as const, start: 0, dur: 0 };
    const start = Date.parse(one.startedAt), end = one.endedAt === null ? now.getTime() : Date.parse(one.endedAt);
    // A failure the release has gone on from (resumed past it, or a build since) is history, not where it stands.
    const passed = one.state === "failed" && progress.stopped?.step !== step;
    const st: TimingRow["st"] = passed ? "history" : one.state === "done" ? "ok" : one.state === "failed" ? "bad" : one.state === "waiting" ? step === "approval" ? "wait" : "waiting" : "run";
    const waitingReason = st !== "waiting" ? null : step === "ci" ? "Waiting for PR checks"
      : step === "quiet" ? "Waiting for active work to finish" : `Waiting for ${(RELEASE_STEP_WORDS[step] ?? step).toLowerCase()}`;
    const detail = one.state === "done" ? null : one.detail ?? waitingReason;
    return { name: RELEASE_STEP_WORDS[step] ?? step, ...(detail === null ? {} : { sub: detail.slice(0, 160) }), st,
      start: Number.isFinite(start) && Number.isFinite(origin) ? Math.max(0, (start - origin) / 1000) : 0, dur: Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, (end - start) / 1000) : 0 };
  });
  const current = rows.findIndex(row => row.st === "run" || row.st === "wait" || row.st === "waiting" || row.st === "bad");
  // Released only on its own evidence: the last step (Homebrew, after publication) recorded done. A merge (authority
  // `merged`) is not a release: verifying the tree, the tag and publication still follow it.
  const done = progress.stopped === null && recorded.get("homebrew")?.state === "done";
  const at = current === -1 ? null : rows[current]!;
  const last = lastAt === -1 ? null : RELEASE_STEP_WORDS[all[lastAt]!] ?? all[lastAt]!;
  return {
    tag: progress.tag, version: progress.version, pr: progress.pr,
    rows,
    // Waiting is a person's act only at Approval; a step waiting on a machine (its check, GitHub's checks, quiet) is the
    // release running, never "Needs you".
    state: progress.stopped !== null ? "failed" : done ? "done" : at?.st === "wait" && steps[current] === "approval" ? "waiting" : "running",
    at: current === -1 ? null : { step: steps[current]!, name: at!.name, index: current + 1, of: rows.length },
    headline: done ? `Released ${progress.version}` : progress.stopped !== null ? `Stopped at ${RELEASE_STEP_WORDS[progress.stopped.step] ?? progress.stopped.step}`
      : at !== null ? `${at.name} · Step ${current + 1} of ${rows.length}` : last === null ? "Starting" : `${last} done · the next step starts on its own`,
    stopped: progress.stopped === null ? null : { step: RELEASE_STEP_WORDS[progress.stopped.step] ?? progress.stopped.step, message: progress.stopped.message, at: progress.stopped.at },
    startedAt: progress.startedAt,
  };
}

/** The task page's landing history words when its work is on the branch now (taskLandingOf), else null. */
function landedOf(data: { landing?: TaskLanding | null }): string | null {
  return data.landing?.onBranch === true ? data.landing.landed : null;
}
