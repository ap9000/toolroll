import { queueWorkflow } from "../workflow-submission.js";
import { readSetup, workflowRoute } from "../task-setup.js";
import { stepMatches } from "../workflow-steps-live.js";
import { closeFinding } from "../task-recovery.js";
import { recordThreadOpening } from "../thread-opening.js";
import type {
  BrowserCodeShippingView,
  BrowserCodeThreadView,
  BrowserDecisionView,
  BrowserFastStartView,
  BrowserImportTaskView,
  BrowserNewTaskView,
  BrowserReleaseSheetView,
  BrowserRunView,
} from "../browser/views/extra-types.js";
import { checkAccessWords } from "../check-access.js";
import { USE_TOOLROLL_GUARD } from "../launch-access.js";
import { ciWords, noteReleaseReady, releaseApprovalCard, releaseSheetHref, releaseTaskOf, approveReleaseCard, type ReleaseApprovalCard } from "../release-approval.js";
import type { ApprovalFacts } from "../design/kit.js";
import type { Decision } from "../store.js";
import type { RouteStamp } from "../phase-routing.js";
import type { CodingItem } from "../agent-thread/coding-compat.js";
import type { StructuredHandoffView, TerminalDiffView } from "../result-evidence-readers.js";
import type { ProofBundleView } from "../result-projection.js";
import { releaseAccessWords } from "../release-card.js";
import { closedQuestionReason, closedQuestionWords, LIMITS, hasForbiddenControls, validateNote } from "../decision.js";
import { isOverdue, relativeAge } from "./chrome-helpers.js";
import { titleWithin } from "../task-text.js";
import { parseFeedbackImage, revisionBatchOf, revisionSourceOf, sameFeedbackImage } from "../result-review.js";
import { archiveTaskFamily, dropFeedbackImage, markTypedByPerson, PLAN_AGAIN_ACTIONS, planAgain, PLANNER_INCIDENT_KINDS, typedNotesFor, releaseAuthorityOfTask, restoreTaskFamily, revokeRelease, runCheckStamp, runLiveCommands } from "../store.js";
import { ranWords } from "../check-stamp.js";
import { applyTidy, approverStandsNow, familyRepoOf, releaseFactsOf, tidyDays, tidyDigest, tidyGroups, tidyPreview, TIDY_DEFAULT_DAYS } from "../tidy.js";
import { moveTasksToRoadmap, previewMoveToRoadmap } from "../move-to-roadmap.js";
import { parseRoadmapItemId } from "../roadmap-types.js";
import { steerCapabilityOf } from "../steer-capabilities.js";
import { canReveal, localCheckoutOf, revealInFinder } from "../checkout-proof.js";

/** A form's way back to a flow card ("flow:<flow>:<card>"), read strictly: numbers only, never a path. */
function returnedFlow(value: string | null): { flow: number; card: number } | null {
  const match = /^flow:([1-9][0-9]{0,9}):([1-9][0-9]{0,9})$/.exec(value ?? "");
  return match === null ? null : { flow: Number(match[1]), card: Number(match[2]) };
}
import { buildsOnly, ownSignInOf } from "../acp-agents.js";
import { handlersOf } from './handler-registry.js';
import { DEPRECATED_PAGE } from "../deprecations.js";
/** tasks handlers, moved without changing their route bodies. */
import { html, htmlString, joinHtml, textHtml, type Html } from "../html.js";
import { createHash,randomBytes,randomUUID } from "node:crypto";
import { existsSync,lstatSync,realpathSync } from "node:fs";
import { type IncomingMessage,type ServerResponse } from "node:http";
import { withActor } from "../actor.js";
import { gateWords } from "../approval-policy.js";
import { acceptAndCompleteAsOperator,assignmentOf,checkAssignmentAsOperator,owedAcceptance } from '../assignment.js';
import { ACCEPT_NEEDS_REASON } from '../result-acts.js';
import { codingHandoffPreview, createCodingHandoff, CodingActionError, type CodingRequest, type CodingSession, type CodingSnapshot } from '../agent-thread/coding-compat.js';
import { checkResponse, CONSOLE_FORMS, readForm } from "../contracts/console-api.js";
import { AGENTS_PICK_AGAIN, LOCAL_TASK_CHANGED, localOwnerChangeAgents, PLAN_AGAIN_FIRST, planAgainAsLocalOwner, planSourceOf, RESOLVE_INCIDENT_FIRST, requestPlanAsLocalOwner, retryAsLocalOwner, retryPinsOf, type AgentPickWhen } from "../local-owner-acts.js";
import { workVisit } from "./work-visit.js";
import { firstTaskSuggestions } from "../first-run.js";
import { fastTermsRows } from "../fast-terms.js";
import { fileReadGithubItem, readGithubItem } from "../github-import.js";
import { allowAutoPublish, autoPublishHeld } from "../release-auto.js";
import { startReleaseAction } from "../release-start.js";
import { CONSOLE_PASSKEY_DEVICE_ID, type PasskeyActionProof } from "../companion/passkey-gate.js";
import { listActiveAccountPasskeys, listPairedDevices, savePasskeyChallenge } from "../companion/store.js";
import { phoneAccessEnabled } from "../companion/access.js";
import { canSendApns, listActivePushTokens } from "../companion/push.js";
import { buildActionChallenge, PASSKEY_CHALLENGE_TTL_MS, PASSKEY_RP_ID } from "../companion/webauthn.js";
import { startCheckRepair } from "../check-repair.js";
import { askFailingFirst, dropFailingFirst, rerunEvidence, saveEvidencePair } from "../evidence-pair.js";
import { familyInWebReach, familyRootOf, getFinding, NOT_ON_TASK, resendFinding, runOnTask, sendFinding, sendReviewFinding } from "../findings.js";
import { labelProviderCapture, providerCapture } from "../provider-capture.js";
import { fastStartBuild, keepGrownChange, prepareFastStart, type PasswordFacts } from "../fast-start.js";
import { evidencePack } from "../evidence-pack.js";
import { SECRET_NOTE_REFUSAL, secretCommand } from "../secret-shapes.js";
import { readDisplayArtifact, readVerifiedArtifact,readVerifiedReport,scanForSecrets,writeEvidenceFile } from "../evidence.js";
import type { BrowserLivePeek, BrowserResultView } from "../browser-workspace.js";
import { liveWindowLines, liveWindowRecords, readLiveWindow } from "../live.js";
import { validKeyTail } from "../live-records.js";
import { runNotes } from "../live-notes.js";
import { isInternalErrorReason, latestFinishedAttempt, retryNoteOf } from '../needs-you.js';
import { REMOTE_MESSAGES } from "../operate-remote.js";
import { proveRunStopped } from "../stop-proof.js";
import { aggregateNewNames,observeWorktree,parseBaseTreeSnapshot,PEEK_LIMITS } from "../peek.js";
import { isTaskSize,PHASES as ROUTE_PHASES,type RouteOverride } from "../phase-routing.js";
import { applyModeToNewFiling,authorizePlanUnderMode } from "../plan-auto.js";
import { parseExecutionPlanDocument } from "../plan.js";
import { levelOfProfile } from "../policy.js";
import {
  authorizedProject, projectName,
} from "../project.js";
import { projectChoices } from "../project-choices.js";
import { fileTaskProposal } from "../proposal.js";
import { taskSetupSelection, startTaskWorkflow, taskPreset } from "../new-task-workflows.js";
import { isProviderId,PROVIDER_IDS,validateSpec,type ProviderId } from "../provider.js";
import { completeAndOpenPullRequest,currentResultRunId,mergeAsPerson } from '../pull-request-flow.js';
import { isQualityMode, qualityModeTitle, type QualityMode } from "../quality.js";
import { createResultRevision,requestResultChanges,feedbackImageProblem } from "../result-actions.js";
import { structuredHandoffView,terminalDiffView } from "../result-evidence-readers.js";
import { fileAddTestsTask,requestFollowUpChecks } from '../result-follow-ups.js';
import {
commentSourceKey,
isRevisionFeedback,
parseResultTab,
resultReturnTarget
} from "../result-review.js";
import { soloNow } from "../install-mode.js";
import { defaultChainFor, fastOwnerMay } from "../owner-mode.js";
import { passwordlessSessionFor,
acceptanceLinesToInput,
acceptanceToLines,
approvalOf,
approve as approveScope,
freshnessFor, localApprovalEligible, spendingOnlyOnSuccess, ssoNowAvailable, withFreshness,
modeFilingCoverage,PLACEHOLDER_RUBRIC,
proposeGuarded,
type UnattendedPermissionMode
} from "../scope.js";
import {
verifiedAuthor,
type Artifact,
type CheckProgress,
type TaskVersion,
type Run,
type Store
} from "../store.js";
import { canRetryBuildReview, retryBuildReview } from "../build-review.js";
import { runCostWords } from "../summary.js";
import { requestTaskStop,resumeTaskStop } from "../task-control.js";
import { templateByName } from "../templates.js";
import { TEXT_LIMITS } from "../text-limits.js";
import { EngineError } from "../engine-error.js";
import { applyRecovery, changedRequest, placeUnassigned, recoveryOffer } from "../native-recovery.js";
import { phoneHold, taskQuestion } from "../companion/task-question.js";
import { AGENT_VIEW_ID,agentQuestion,answerAgentQuestion,holdOwnAgentView,releaseOwnAgentView } from "../agent-board.js";
import { archiveVersionOf,WorkIndexCursorError,workIndexPage,type WorkIndexPage } from "../work-index.js";

import type { HandlerContext } from './handler-context.js';
import type { ServerRuntime } from './runtime.js';
import { loadResultFamily } from "./result-page.js";
import { pageReaderOf, pageReadsOf, providePages, withPageSnapshot } from "../work-reads.js";
import { requestContext } from "./request-context.js";
import { oneLineOf } from "../plain-words.js";
import { QUEUE_VIEW,sentenceCase,viewScreen,whenTime } from "./screen.js";
import { refuse } from "./refuse.js";
import { retiredHandler, retiredRedirect, TASK_VIEW_REDIRECTS } from "./retired-routes.js";
import { answersInPlace,refusedInPlace,chatReturnWithSaid,jsonBodyOf,matchTaskPath,redirect,respond,reviewHref,safeChatReturn,safeReturn,SAFETY,taskChatHref,taskHref } from "./http.js";
import { taskLinkOf } from "../task-link.js";
import { QUEUE_FRONT,type PeekAdmission,type TaskComposerPrefill } from "../task-projection.js";
import { runEfficiencyOf } from "../run-efficiency.js";
import { timingFor } from "../latency-timeline.js";
import { displayRuns, type DisplayRun } from "../run-model.js";
import { ACCEPT_ANYWAY_NEEDS_REASON,diffFileAnchor,editorFileHref,evidenceWords,parseReviewDiff,phaseWords,proofBundleView,rankReviewQueue,reasonWords,RESULT_REFUSALS,REVIEW_QUEUE_CAP,reviewCockpitDetailData,reviewCockpitViewData,reviewPriorityOf,runAgentWords,runNoun,withRefusal,type CompletedWorkRow,type RankedReviewRow,type ReviewCockpitView,type ReviewDiffFile } from "../result-projection.js";
import { wasInterrupted } from "../run-ending.js";
import { approvePlan, currentDocument, PLAN_UNAVAILABLE, planApprovalFor, recoveryKey, requestPlanOrRecover } from "../plan-approval.js";
import { approveRefusalWords,nonceHashOf,PermissionsWouldChange,requirementsFromEditor,resumeDigestOf,taskOf } from "../task-projection.js";
import { type Who } from "./session.js";
import { drawView,viewerOf } from "../workspace-ssr.js";
import { handoffWords, land, landedLine, landingWords, publishesThroughPullRequests, PULL_REQUESTS_INSTEAD, queueLandWhenClean, readLanding, reconcileUnfinishedLandings, resolveUnresolvedLanding, type UnresolvedLanding } from "../local-landing.js";
import { localActNow, localOwnerRefusal } from "../local-owner.js";
import { localChecksRefusal } from "../local-checks.js";
import { revisionApproval, sessionYesPossible } from "./send-back-build.js";
import { toolOfOption } from "../missing-tools.js";
import { firstTaskRouted } from "../welcome-facts.js";
import { plural } from "../design/kit.js";
import { carryTaskSource } from "../task-source.js";
import { ownWords } from "../flow-approved.js";

/** How long the first task's filing waits for this computer's sign-in check when one is under way: two of the
 * console's check deadlines (status-probe.ts BACKGROUND_STATUS_TIMEOUT_MS: the check asks once more when it can't
 * conclude) and a margin. */
const FIRST_TASK_DETECT_WAIT_MS = 8_000;
export function createTasksHandlers(runtime: ServerRuntime) {
  const { identities, store, peekSay, peekCache, PEEK_CACHE_TTL_MS, peekInFlight, PEEK_GLOBAL_INFLIGHT, peekBySession, PEEK_SESSION_INFLIGHT, clock, peekName, PEEK_FRAGMENT_BYTES, peekEvict, evidenceRoot, sendScreen, chromeFor, visible, consumeApprovalNonce, authenticateApprover, authenticateCredential, options, taskScreen, unscopedMode, admissionList, revisionViewOf, runIsTaskResult, leadPrincipal, familyOf, armTaskResume, runIsLive, revisionLedgerOf, resultDetailOf, reviewFactsFor, taskRepoOf, runVisible, restricted, codingActorAllowed, codingProjectAllowed, managedRepos, workAccess, failureOf, dockedConversation, familiesInView, explainAttempt, taskChatFocus, liveCeiling, projectOf, ceiling, bustBadge, revisionDestination } = runtime;

  /** A row admitted the address but its path parameter does not parse: the console's unknown page. */
  function noPage(who: Who, response: ServerResponse): void {
    return refuse(response, who, 404, "There's no page at this address.", "/chat");
  }

  /** The coding workspace and a session's own addresses: the row names the part, the path carries the session id. */
  type CodePart = "workspace" | "session" | "state" | "changes" | "ship" | "unknown";
  // `posted`: the session page's own POST (form token). A GET of changes or the shipping preview runs no git in the
  // agent's checkout: changes go back to the session page, the preview asks for one click.
  const showCode = (part: CodePart, posted = false) => async (ctx: HandlerContext): Promise<void> => {
    const { url, who, response, project } = ctx;
    if (who.via !== 'cookie' || !codingActorAllowed({ name: who.name, generation: who.session.generation })) return refuse(response, who, 403, 'Coding sessions require installation-wide operator access. You can manage project tasks in Work.', '/');
    const actor = { name: who.name, generation: who.session.generation };
    const sessionId = part === "workspace" || part === "unknown" ? null : /^\/code\/([a-f0-9]{32})/.exec(url.pathname)![1]!;
    const read = part === "state" || part === "changes" ? part : null;
    try {
      const selected = sessionId !== null && runtime.coding ? runtime.coding.get(sessionId, actor) : null;
      if (selected && !codingProjectAllowed(selected.repo)) return refuse(response, who, 403, 'That project is outside your access.', '/projects');
      if (!posted && part === 'changes' && selected) return redirect(response, `/code/${selected.id}`);
      if (!posted && part === 'ship' && selected) {
        return sendScreen(response, 200, viewScreen('Review for shipping', { kind: 'code-shipping', mode: 'confirm', sessionId: selected.id, title: selected.title }, { chrome: chromeFor(selected.repo, 'code') }));
      }
      if (part === 'ship' && selected) {
        const preview = codingHandoffPreview(store, { sessionId: selected.id, actor: who.name });
        return sendScreen(response, 200, viewScreen('Review for shipping', codeShippingFormData(preview), { chrome: chromeFor(selected.repo, 'code') }));
      }
      if (part === 'ship' || read !== null) {
        if (!selected || !runtime.coding) throw Error('The coding session is unavailable.');
        if (read === 'state' && url.searchParams.get('revision') === String(runtime.coding.revision(selected.id, actor))) return respond(response, 200, 'application/json', JSON.stringify({ unchanged: true }));
        const result = read === 'changes' ? await runtime.coding.changes(selected.id, actor) : runtime.coding.snapshot(selected.id, actor);
        if (!codingActorAllowed(actor) || !codingProjectAllowed(selected.repo)) return respond(response, 403, 'application/json', JSON.stringify({ ok: false, error: 'Your access changed. Sign in again.' }));
        return respond(response, 200, 'application/json', JSON.stringify(result));
      }
      if (part === "unknown") return refuse(response, who, 404, 'Coding session not found.', '/code');
      const requestedProject = url.searchParams.get('project');
      if (requestedProject !== null && (!visible(requestedProject) || ![...managedRepos(), ...store.listProjects().map(p => p.path)].includes(requestedProject))) return refuse(response, who, 403, 'That project is outside your access.', '/projects');
      const codeProject = selected?.repo ?? requestedProject ?? project;
      const chrome = chromeFor(codeProject, 'code');
      const snapshot = selected && runtime.coding ? runtime.coding.snapshot(selected.id, actor) : null;
      const sessions = runtime.coding?.list(actor).filter(s => codingProjectAllowed(s.repo)) ?? [];
      const view = codeThreadViewData({
        owner: who.name,
        projects: chrome.projects ?? [],
        sessions,
        selected: snapshot,
        project: codeProject,
        available: runtime.coding !== null,
        error: runtime.codingProblem ?? null,
      });
      const sensitive = snapshot === null || snapshot.requests.some(r => r.kind !== 'questions');
      return sendScreen(response, 200, viewScreen('Code', view, { chrome, ...(sensitive ? { sensitive: true } : {}) }));
    } catch (error) {
      if (!codingActorAllowed(actor)) return read !== null
        ? respond(response, 403, 'application/json', JSON.stringify({ ok: false, error: 'Your access changed. Sign in again.' }))
        : refuse(response, who, 403, 'Your access changed. Sign in again.', '/');
      const message = error instanceof Error ? error.message : 'The coding workspace is unavailable.';
      if (part === 'ship') {
        return sendScreen(response, 409, viewScreen('Review for shipping', { kind: 'code-notice', heading: 'Prepare this result', message, backLabel: 'Back to coding', backHref: `/code/${sessionId}` }, { chrome: chromeFor(project, 'code') }));
      }
      if (read !== null) return respond(response, 409, 'application/json', JSON.stringify({ ok: false, error: message }));
      return sendScreen(response, 404, viewScreen('Coding session unavailable', { kind: 'code-notice', heading: 'Session unavailable', message, backLabel: 'Open coding workspace', backHref: '/code' }, { chrome: chromeFor(project, 'code') }));
    }
  };


  /** A completed (or attempted) row as the review list ranks it: its proof reasons, CI standing, and the assignment
   * when that assignment's receipt is this very row. */
  function reviewRowOf(row: CompletedWorkRow, now: Date) {
    const store = pageReaderOf(runtime.store);
    const assignment = assignmentOf(store, row.taskId, now, workAccess(), evidenceRoot);
    return { ...row, proofReasons: row.runId === null ? [] : store.proofVerdictFor(row.runId)?.reasons ?? [], ciFailing: ciFailingFor(row.runId, row.prNumber),
      assignment: assignment?.activeTaskId === row.taskId && (assignment.receipt?.runId ?? null) === row.runId ? assignment : null };
  }

  /** The result a link names (the task's own result, or the exact run `namedRun` of it): its completed row when the
   * task is done (`inQueue` when the review list already holds it), else that attempt's own result (a failed or stopped
   * build has a result page too), with what went wrong and Retry / Accept anyway as the review page offers them.
   * Shared by /review and the task page's Result tab (docs/plans/one-page-task-and-agent.md). */
  function selectResultFor(wantedId: string, namedRun: number | null, project: string | null, who: Who, now: Date, inQueue: (RankedReviewRow | null) = null) {
    const store = pageReaderOf(runtime.store);
    const csrf = who.via === "cookie" ? who.session.csrf : "";
    const beyond = inQueue !== null ? null : completedRowFor(wantedId, project);
    const beyondRow = beyond === null ? null : reviewRowOf(beyond, now);
    const completedChoice = inQueue ?? (beyondRow === null ? null : { ...beyondRow, priority: reviewPriorityOf(beyondRow) });
    // A build that failed (or stopped) has its own result page too: the run named, or a failed task's latest attempt.
    const attempt = (completedChoice !== null && (namedRun === null || completedChoice.runId === namedRun)) ? null : attemptRowFor(wantedId, namedRun, project);
    const attemptRow = attempt === null ? null : reviewRowOf(attempt, now);
    const chosen = attemptRow !== null ? { ...attemptRow, priority: reviewPriorityOf(attemptRow) } : completedChoice;
    const selected = chosen === null ? null : reviewCockpitViewOf(chosen, who, now);
    // A build that delivered nothing reads Failed here, and so does a failed task's delivered result: what went wrong
    // is the card and Retry the ink act. That result may still be accepted, but only in outline, as Accept anyway, with
    // a reason.
    const delivered = selected?.run?.outcome === "built" || selected?.run?.outcome === "no-change";
    const failedTask = selected === null ? null : store.getTask(selected.taskId);
    if (selected !== null && attemptRow !== null && selected.run !== null && (!delivered || failedTask?.state === "failed")) {
      const attemptRun = store.getRun(selected.run.id);
      const runs = attemptRun === null ? [] : store.runsFor(attemptRun.taskRef);
      const latest = latestFinishedAttempt(runs);
      // Retry from here only when the task failed, nothing holds it, and this is its latest attempt or a result it delivered.
      const retry = failedTask?.state === "failed" && (latest?.id === selected.run.id || delivered) && csrf !== "" && who.role === "approver" && store.currentLiveLease(attemptRun!.taskRef, now) === null
        ? { action: `${taskHref(selected.taskId)}/requeue`, pins: retryPinsOf(store, selected.taskId) } : null;
      // Accept anyway: the same acceptance this task's latest result takes, never for an older one or one already accepted.
      const family = delivered ? familyOf(selected.taskId) : null;
      const acceptAnyway = delivered && csrf !== "" && who.role === "approver" && family?.current.id === selected.taskId && family.problem === null &&
        runs.find(runIsTaskResult)?.id === selected.run.id && store.proofAcceptance(selected.run.id) === null
        ? { action: `${taskHref(selected.taskId)}/accept-proof`, run: selected.run.id } : null;
      if (attemptRun !== null) {
        // A delivered result didn't fail itself: the task's failure is its latest attempt's.
        const failure = delivered ? failureOf(runs, null) : explainAttempt(attemptRun, null);
        selected.failure = { ...failure, retry: retry === null ? null : { ...retry, note: retryNoteOf(failure.suggestion) }, ...(acceptAnyway === null ? {} : { acceptAnyway }) };
      }
    }
    return { chosen, attemptRow, beyond, selected };
  }

  /** The picker follows the same selection rule as a direct link. Only one
   * delivered result per version can be current. Other ended attempts remain visible. */
  function resultAttempts(version: TaskVersion, runs: readonly Run[], project: string | null): number[] {
    const attempts = runs.filter(one => (one.role === "builder" || one.role === "scout") && (one.finishedAt !== null || one.outcome !== null));
    const delivered = (run: Run) => run.outcome === "built" || run.outcome === "no-change";
    const current = version.state === "failed" ? latestFinishedAttempt(attempts)
      : version.state === "done" && (project === null || version.repo === null || version.repo === project) && visible(version.repo)
        ? attempts.find(one => delivered(one) && one.finishedAt !== null) : null;
    return attempts.filter(one => !runIsLive(one) && (!delivered(one) || one.id === current?.id)).map(one => one.id);
  }

  /** A run's own task and its family's root: the task pages a result form may return to. */
  function runTasks(taskRef: number): string[] {
    const task = store.externalIdFor(taskRef);
    return task === null ? [] : [task, familyOf(task)?.root.id ?? task];
  }

  async function showReview(ctx: HandlerContext): Promise<void> {
    const { url, who, response, now, project, chosenProject } = ctx;
    // The review cockpit (Priority 5): every visible COMPLETED task,
    // ranked by review priority, with one selected result projected
    // from the records the task, run, and done pages already read —
    // scope, plan, run, artifacts, verdict, publication. The
    // ranking is a labeled presentation aid: it never rewrites the
    // stored verdict, and the sealed patch downloads exactly as stored.
    // Admission binds BEFORE the SQL limit (the done page's own rule),
    // and every row is re-proved against the ceiling before ranking.
    const resultRow = (row: CompletedWorkRow) => reviewRowOf(row, now);
    const rows = familiesInView(project, { states: ["done"], limit: REVIEW_QUEUE_CAP }).flatMap(family => {
        const row = completedRowFor(family.current.id, project);
        return row === null ? [] : [{ ...resultRow(row), title: family.root.title }];
      });
    const ranked = rankReviewQueue(rows);
    const wanted = url.searchParams.get("result");
    const wantedId =
      wanted === null || wanted.length === 0 || wanted.length > 64 || hasForbiddenControls(wanted) ? null : wanted;
    const inQueue = wantedId === null ? null : ranked.find(one => one.taskId === wantedId) ?? null;
    // A stable deep link outlives the queue window (v2 review, comment
    // 1): a completion older than the newest REVIEW_QUEUE_CAP resolves
    // directly — re-proved as done, in this project, and inside the
    // ceiling — so an old receipt never reads as unfinished or foreign.
    // The ranked queue itself stays bounded and says so.
    const expectedRun = url.searchParams.get("run");
    const namedRun = expectedRun !== null && /^[1-9]\d*$/.test(expectedRun) ? Number(expectedRun) : null;
    const csrf = who.via === "cookie" ? who.session.csrf : "";
    const picked = wantedId === null ? null : selectResultFor(wantedId, namedRun, project, who, now, inQueue);
    const chosen = picked?.chosen ?? null, attemptRow = picked?.attemptRow ?? null, beyond = picked?.beyond ?? null;
    const selectedRow = wantedId === null ? ranked[0] ?? null : chosen;
    // An exact link to a result this person can't see (or that never existed) reads the same either way.
    if (expectedRun !== null && wantedId !== null && chosen === null) return refuse(response, who, 404, "No such result in your projects.", "/");
    if (expectedRun !== null && (!/^[1-9]\d*$/.test(expectedRun) || selectedRow?.runId !== Number(expectedRun))) {
      return sendScreen(response, 409, viewScreen("Result changed", {
        kind: "notice-page",
        heading: "Result changed",
        body: "This acceptance link no longer matches the current result. Review the current task before accepting.",
        backLabel: "Review results",
        backHref: "/?view=ready",
      }, { chrome: chromeFor(project, "runs") }));
    }
    // One result view (one-workspace plan S1): a result this address shows lives on its task page now, at exactly the
    // run, section and feedback the address named (task-link.ts). The refusals above stay this address's own: a stale
    // run is still "Result changed", an unseen one still not found. The task page admits the person again itself.
    const resultHome = wantedId !== null && chosen !== null ? TASK_VIEW_REDIRECTS.review(url) : null;
    if (resultHome !== null) return redirect(response, resultHome);
    const selected = picked !== null ? picked.selected : selectedRow === null ? null : reviewCockpitViewOf(selectedRow, who, now);
    const reviewFocus = selected === null ? null : taskChatFocus(selected.taskId, now, who, { mintNonce: false });
    const reviewDocked = reviewFocus === null || selected === null ? null
      : dockedConversation(who, reviewFocus, null, now, reviewHref(selected.taskId), selected.run !== null && reviewFocus.family.versions.some(one => one.refId === store.getRun(selected.run!.id)?.taskRef) ? selected.run.id : null);
    const reviewView = reviewCockpitViewData({
      queue: ranked,
      queueCap: REVIEW_QUEUE_CAP,
      selected,
      beyondQueue: beyond !== null && attemptRow === null,
      missing: wantedId !== null && chosen === null ? wantedId : null,
      csrf,
      canRetryReview: who.via === "cookie" && who.role === "approver",
      noted: url.searchParams.get("noted") !== null,
      refusal: Object.hasOwn(RESULT_REFUSALS, url.searchParams.get("refused") ?? "") ? RESULT_REFUSALS[url.searchParams.get("refused")!]! : null,
      tab: parseResultTab(url.searchParams.get("tab")),
      user: who.name,
      now,
    });
    return sendScreen(response, 200, {
      title: "Results",
      chrome: chromeFor(wantedId === null ? project : chosenProject, "runs"),
      workspace: {
        view: reviewView,
        ...(reviewDocked === null ? {} : { conversation: reviewDocked }),
      },
    });
  }


  /** The queue's order view, under Tasks: dispatch order with drag handles (scheduling, never authority). */
  async function showOrder(ctx: HandlerContext): Promise<void> {
    const { url, who, response, project } = ctx;
    const csrf = who.via === "cookie" ? who.session.csrf : "";
    const revision = who.via === "cookie" ? who.session.projectRevision : 0;
    const fragment = url.searchParams.get("fragment") === "1";
    await workVisit(runtime, ctx, () => ({
      kind: "order", access: runtime.workAccess(), evidenceRoot: runtime.evidenceRoot, project,
      revision, fragment, projects: runtime.sidebarProjects(), asks: null,
      crew: fragment || who.via !== "cookie" ? null : runtime.managedRepos(),
    }), result => {
      if (result.kind !== "order") throw Error("Missing queue");
      const { view } = result;
      if (fragment) return respond(response, 200, "text/html; charset=utf-8", drawView(view, csrf, viewerOf(ctx.request.headers), ctx.now.getTime()) ?? html``);
      sendScreen(response, 200, { title: "order", chrome: chromeFor(project, "work"), workspace: { view } });
    });
  }

  /** /n/<number>: a push's task link, by the task's stored number, never its title. It opens the task's page only
   * inside the viewer's own projects; anything else is the same not-found as an unknown number. */
  async function showNumberedTask(ctx: HandlerContext): Promise<void> {
    const { url, who, response } = ctx;
    const number = Number(url.pathname.slice("/n/".length));
    const ref = Number.isSafeInteger(number) ? store.refForId(number) : null;
    const task = ref === null || ref.backend !== "built-in" ? null : ref.externalId;
    if (task === null || ref === null || ref.repo === null || !visible(ref.repo) || !store.accountCanAccess(who.name, ref.repo)) {
      return refuse(response, who, 404, "There's no page at this address.", "/");
    }
    const scope = store.getScope(task);
    const row = store.getTask(task);
    const waitingPlan = ref.plan === "drafted" && scope !== null && !approvalOf(scope).approved && row !== null && row.state !== "cancelled";
    return redirectGet(response, waitingPlan ? taskLinkOf({ task, decide: true }) : taskHref(task));
  }


  async function showNewTask(ctx: HandlerContext): Promise<void> {
    const picked = (() => { const name = ctx.url.searchParams.get("template"); return name === null ? null : templateByName(name); })();
    const prefill = picked !== null && picked.kind === "task"
      ? { title: picked.title, goal: picked.goal, not: picked.outOfScope ?? "", touches: picked.touches.join(", "), acceptance: acceptanceToLines(picked.acceptance).join("\n") }
      : null;
    // An idea's link (or any ?text=) puts words in the box: bounded to what the box takes, nothing filed.
    const text = ctx.url.searchParams.get("text");
    const project = ctx.url.searchParams.get("project");
    if (project !== null && (!visible(project) || !runtime.sidebarProjects().some(one => one.path === project))) {
      return refuse(ctx.response, ctx.who, 404, "That project is unavailable.", "/tasks/new");
    }
    return newTaskScreen(project === null ? ctx : { ...ctx, project }, 200, null, prefill, text === null ? null : text.slice(0, 200));
  }

  async function showTask(ctx: HandlerContext): Promise<void> {
    if (ctx.url.searchParams.get("tab") === "result") {
      // Authentication, session bookkeeping and the worker wait have all finished.
      return withPageSnapshot(store, () => {
        const facts = requestContext.getStore(), chrome = facts?.resultChrome;
        if (chrome && (runtime.workRevision.current() !== chrome.revision || clock().getTime() >= chrome.expiresAt)) {
          // A commit or a clock boundary raced delivery. Fall back to the pinned database.
          facts?.chromeReads?.clear();
          providePages(store, new Map());
        }
        showTaskPage({ ...ctx, now: clock() });
      });
    }
    showTaskPage(ctx);
  }

  function showTaskPage(ctx: HandlerContext): void {
    const store = pageReaderOf(runtime.store);
    const { url, who, response } = ctx;
    const task = matchTaskPath(url.pathname, "");
    if (task === null) return noPage(who, response);
    const family = familyOf(task.taskId);
    if (family === null) return refuse(response, who, 404, "no such task", "/");
    const version = url.searchParams.get("version");
    if (version !== null && !family.versions.some(one => one.id === version)) return refuse(response, who, 404, "That version is not available for this task.", taskHref(family.root.id));
    // A version's own address lands on its family's page, still asking for the plan editor when it did (Chat's Edit plan).
    if (task.taskId !== family.root.id) {
      // Everything else the address asked for (its tab, result run and view, a form's feedback) rides along.
      const kept = new URLSearchParams(url.searchParams);
      kept.delete("version");
      return redirect(response, `${taskHref(family.root.id)}?version=${encodeURIComponent(task.taskId)}${kept.size === 0 ? "" : `&${kept.toString()}`}`);
    }
    // One page per task (docs/plans/one-page-task-and-agent.md): the tab named, and the Result tab's result — the shown
    // version's own, or the exact run `run=` names, which must be a result of that very version.
    const tabWord = url.searchParams.get("tab");
    // The first tab (Plan, or Result once there is one) unless the address names Activity or Attempts.
    const tab = tabWord === "result" || tabWord === "activity" || tabWord === "attempts" ? tabWord : "plan";
    const runWord = url.searchParams.get("run");
    const named = runWord === null ? null : /^[1-9][0-9]{0,14}$/.test(runWord) ? Number(runWord) : -1;
    if (named === -1) return refuse(response, who, 404, "No such result for this task.", taskHref(family.root.id));
    const loaded = loadResultFamily(store, family, ctx.now, workAccess());
    // A run named without a version is shown with the version it belongs to: a saved link to a result outlives a newer
    // revision becoming current. A run of no version of this family is no result of it.
    const owner = named === null || version !== null ? null
      : loaded.versions.find(one => one.runs.some(run => run.id === named))?.task.id ?? null;
    const shown = version ?? owner ?? family.current.id;
    // A task's results are read in the task's own project (as its old result page read them, serve.ts): the task was
    // admitted above, and viewing it never changes the session's project.
    const readProject = (() => { const repo = store.lookupRef(shown)?.repo ?? null; return repo !== null && visible(repo) ? repo : ctx.project; })();
    const picked = selectResultFor(shown, named, readProject, who, ctx.now);
    if (named !== null && picked.chosen?.runId !== named) {
      // A result of this very task that is no longer the one shown here (a newer one replaced it): the same "Result
      // changed" the old result page said, with the way to the current one. Anything else is no result of it.
      const ran = store.getRun(named);
      const ours = ran !== null && runVisible(ran) && family.versions.some(one => one.refId === ran.taskRef) && runIsTaskResult(ran);
      if (ours) {
        return sendScreen(response, 409, viewScreen("Result changed", {
          kind: "notice-page",
          heading: "Result changed",
          body: "This link no longer matches the current result. Review the current result before accepting.",
          backLabel: "Open the current result",
          backHref: taskLinkOf({ task: family.root.id, result: true }),
        }, { chrome: chromeFor(family.root.repo, "tasks") }));
      }
      return refuse(response, who, 404, "No such result for this task.", taskHref(family.root.id));
    }
    const base = `${taskHref(family.root.id)}?${shown !== family.current.id ? `version=${encodeURIComponent(shown)}&` : ""}tab=result`;
    const csrf = who.via === "cookie" ? who.session.csrf : "";
    const result = picked.selected === null ? null : (() => {
      // Current: the result the task itself would show (its latest), however the address named it — the header then
      // owns its status and ceremonies, so no form is ever on the page twice.
      const latest = named === null ? picked.chosen?.runId ?? null : selectResultFor(shown, null, readProject, who, ctx.now).chosen?.runId ?? null;
      // (A result with no run, a task done by hand, is current when it is the version's own.)
      const current = shown === family.current.id && (picked.chosen?.runId ?? null) === latest;
      // An earlier result is its own page, with no task header: its document says its own status (a failed one, Failed).
      const detail = reviewCockpitDetailData(picked.selected, csrf, url.searchParams.get("noted") !== null, who.via === "cookie" && who.role === "approver",
        parseResultTab(url.searchParams.get("section")), who.name, { kind: "task", base, alone: !current });
      // What this person's last post from the result was refused for, said on it (the old result page's `refused=`).
      const refusedCode = url.searchParams.get("refused") ?? "";
      const refusal = Object.hasOwn(RESULT_REFUSALS, refusedCode) ? RESULT_REFUSALS[refusedCode]! : null;
      return { selected: refusal === null ? detail : { ...detail, problem: refusal }, current };
    })();
    // The task's Record section (`?tab=record`, which /t/:id/evidence now opens): read only when asked for.
    const recordPack = url.searchParams.get("tab") === "record" ? (() => {
      const access = workAccess();
      return evidencePack(store, family.root.id, access, who.name, ctx.now, evidenceRoot);
    })() : null;
    // The attempts the picker offers: exactly the runs this page would show for their version (the same rule as above).
    const admissible = new Set(loaded.versions.flatMap(one => resultAttempts(one.task, one.runs, readProject)));
    // The decision card is the page's default for a waiting plan (taskScreen still asks for an approver, a sheet approval
    // and decision data); `?decide=0` or editing the plan shows the approval box instead.
    const editPlan = url.searchParams.get("edit") === "plan";
    const decide = !editPlan && url.searchParams.get("decide") !== "0" && url.searchParams.get("decide") !== "false";
    return taskScreen(response, who, shown, null, 200, undefined, undefined, editPlan, { tab, result, admissible, recordPack, decide, loaded });
  }

  // v103: a task's evidence pack, as a printable page or JSON (the whole family, sealed ledger entries included).
  async function showTaskEvidence(ctx: HandlerContext): Promise<void> {
    const { url, who, response, now } = ctx;
    const evidence = matchTaskPath(url.pathname, "/evidence$");
    if (evidence === null) return noPage(who, response);
    const access = workAccess();
    const family = store.taskFamilyOf(evidence.taskId, access.repos, access.includeUnplaced);
    if (family === null || !visible(family.root.repo)) return refuse(response, who, 404, "no such task", "/");
    if (evidence.taskId !== family.root.id) return redirect(response, `${taskHref(family.root.id)}/evidence${url.search}`);
    // The record reads on the task page now, as its Record section (one-workspace plan S1); the download and the
    // printable page keep their addresses here.
    const recordHome = TASK_VIEW_REDIRECTS["task.evidence"](url, family.root.id);
    if (recordHome !== null) return redirectGet(response, recordHome);
    const pack = evidencePack(store, family.root.id, access, who.name, now, evidenceRoot);
    if (pack === null) return refuse(response, who, 404, "no such task", "/");
    if (url.searchParams.get("format") === "json") {
      response.writeHead(200, { "content-type": "application/json; charset=utf-8", "content-disposition": `attachment; filename="evidence-${family.root.id.replace(/[^A-Za-z0-9._-]/g, "_")}.json"`,
        "cache-control": "no-store", "x-content-type-options": "nosniff" });
      return void response.end(JSON.stringify(checkResponse("evidencePack", pack), null, 2));
    }
    return sendScreen(response, 200, viewScreen(`Full record · ${pack.task.title}`, { kind: "evidence", pack }, { chrome: chromeFor(family.root.repo, "tasks") }));
  }

  /** Build history lives on Agents now ("Finished in the last …"), and each task keeps its own attempts: the old address
   * keeps answering, as a GET alias. */
  async function showRuns(ctx: HandlerContext): Promise<void> {
    return redirectGet(ctx.response, "/agents");
  }

  function checkProgressFragment(progress: CheckProgress | null, id = "check-progress"): Html {
    if (progress === null) return html`<p id="${id}" class="check-progress mono" data-check-progress hidden></p>`;
    const state = !progress.final ? "live" : Object.values(progress.suites).some(one => one.state === "failed") ? "failed"
      : Object.values(progress.suites).every(one => one.state === "passed") ? "passed" : "unknown";
    return html`<p id="${id}" class="check-progress mono" data-check-progress data-final="${state}" role="status" aria-live="polite">${progress.line}</p>`;
  }

  function diffFileBodyHtml(one: ReviewDiffFile, commentable: boolean, fileAnchor: string | undefined): Html {
    const annotateIcon = html`<svg class="k-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="M8 10h8"/></svg>`;
    const hunks = one.hunks.map(hunk => {
      const first = hunk.lines.find(line => line.newLine !== null && line.kind !== "meta")?.newLine ?? null;
      return html`<section class="diff-hunk"${fileAnchor === undefined || first === null ? "" : html` id="${fileAnchor}-L${first}"`}><div class="diff-hunk-head">${hunk.header}</div><div class="diff-lines">${hunk.lines.map(line => {
        const lineNumber = line.newLine ?? line.oldLine;
        const side = line.newLine === null && line.oldLine !== null ? "old" : "new";
        const annotate = !commentable || lineNumber === null || line.kind === "meta"
          ? html`<span class="diff-annotate-space"></span>`
          : html`<button type="button" class="diff-annotate pick-line" data-path="${one.path}" data-line="${lineNumber}" data-side="${side}" aria-label="Annotate ${one.path}, ${side} line ${lineNumber}" title="Annotate this line">${annotateIcon}</button>`;
        const marker = line.kind === "addition" ? "+" : line.kind === "deletion" ? "−" : line.kind === "context" ? " " : "·";
        const named = lineNumber === null || line.kind === "meta" ? "" : html` data-diff-file="${one.path}" data-diff-line="${lineNumber}"`;
        return html`<div class="diff-line diff-${line.kind}"${named}>${annotate}<span class="diff-gutter">${line.oldLine ?? ""}</span><span class="diff-gutter">${line.newLine ?? ""}</span><code><b aria-hidden="true">${marker}</b>${line.text}</code></div>`;
      })}</div></section>`;
    });
    return html`${one.oldPath !== null && one.oldPath !== "/dev/null" && one.oldPath !== one.path ? html`<p class="diff-rename meta">from ${one.oldPath}</p>` : ""}${hunks}`;
  }

  function runFactsFragment(run: DisplayRun, live: boolean, route: RouteStamp | null = null): Html {
    if (run.outcome !== null) {
      return html`<p class="k-note" data-region-stop>It finished. <a class="k-link" href="/r/${run.id}">Reload for the final record</a></p>`;
    }
    if (!live) {
      return html`<p class="k-note" data-region-stop>It stopped without finishing. <a class="k-link" href="/r/${run.id}">Reload for the record</a></p>`;
    }
    const mono = (value: string): Html => html`<span class="k-mono">${value}</span>`;
    const rows: [string, Html | string | null][] = [
      ["Outcome", html`<span class="k-chip k-chip-info">running</span>`],
      ["Step", run.phase !== null ? phaseWords(run.phase) : null],
      ["Reason", run.reason === null ? null : isInternalErrorReason(run.reason) ? "stopped with an internal error (below)" : reasonWords(run.reason)],
      ["Agent", runAgentWords(route, run) ?? `${run.provider}${run.model === null ? "" : ` · ${run.model}`}`],
      ["Quality", qualityModeTitle(run.qualityMode ?? "default")],
      ["Computer", run.runner === null ? null : mono(run.runner)],
      ["Branch", run.branch === null ? null : mono(run.branch)],
      ["Started", run.startedAt === null ? null : whenTime(run.startedAt)],
      ["Agent started", run.providerStartedAt === null ? null : whenTime(run.providerStartedAt)],
      ["Elapsed", run.startedAt === null ? null : html`<time class="k-num" data-elapsed-since="${run.startedAt}"></time>`],
      ["Starting point", run.baseRevision === null ? null : mono(run.baseRevision.slice(0, 12))],
      ["Commit", run.headRevision === null ? null : mono(run.headRevision.slice(0, 12))],
      ["Tokens", run.tokensIn === null && run.tokensOut === null ? null : html`<span class="k-num">${(run.tokensIn ?? 0).toLocaleString()} in · ${(run.tokensOut ?? 0).toLocaleString()} out</span>`],
      ["Spend", run.providerStartedAt === null && run.tokensIn === null && run.tokensOut === null && run.costUsd === null ? null : runCostWords(run, true)],
    ];
    const shown = rows.filter((row): row is [string, Html | string] => row[1] !== null && row[1] !== "");
    return html`<dl class="k-facts">${shown.map(([label, value]) => html`<div><dt>${label}</dt><dd>${value}</dd></div>`)}</dl>`;
  }

  async function showRun(ctx: HandlerContext): Promise<void> {
    const { url, who, response, now, project } = ctx;
    const run = /^\/r\/([0-9]{1,15})$/.exec(url.pathname);
    if (run === null) return noPage(who, response);
    const found = store.getRun(Number(run[1]));
    if (found === null || !runVisible(found)) {
      return refuse(response, who, 404, "no such run", "/runs");
    }
    const taskId = store.externalIdFor(found.taskRef) ?? "?";
    const running = runIsLive(found);
    if (url.searchParams.get("fragment") === "check") {
      response.setHeader("cache-control", "no-store");
      return respond(response, 200, "text/html; charset=utf-8", checkProgressFragment(store.checkProgress(found.id)));
    }
    if (url.searchParams.get("fragment") === "diff-file") {
      // One changed file's lines, read when the person opens it on the result:
      // from this run's own sealed patch (verified as the result reads it), the same rows the result draws, and the
      // same pins (a browser session, a diff that verifies). The path picks a file of that patch, never anything else.
      response.setHeader("cache-control", "no-store");
      const path = url.searchParams.get("path") ?? "";
      const patch = terminalDiffView(store.artifactsFor(found.id), evidenceRoot)?.patch ?? null;
      const patchOk = patch !== null && !("problem" in patch);
      const file = patchOk ? parseReviewDiff(patch.text).files.find(one => one.path === path && one.hunks.length > 0) : undefined;
      if (file === undefined) return respond(response, 404, "text/plain; charset=utf-8", "no such file in this result");
      const facts = requestContext.getStore();
      if (url.searchParams.get("format") === "json") {
        return respond(response, 200, "application/json; charset=utf-8", JSON.stringify({
          path: file.path,
          oldPath: file.oldPath,
          hunks: file.hunks,
          anchor: diffFileAnchor(file.path),
          commentable: who.via === "cookie" && patchOk && patch.text.trim() !== "",
        }), facts === undefined ? undefined : { accept: facts.acceptEncoding, csrf: facts.csrf });
      }
      return respond(response, 200, "text/html; charset=utf-8", diffFileBodyHtml(file, who.via === "cookie" && patchOk && patch.text.trim() !== "", diffFileAnchor(file.path)),
        facts === undefined ? undefined : { accept: facts.acceptEncoding, csrf: facts.csrf });
    }
    if (url.searchParams.get("fragment") === "facts") {
      // The facts region alone — same auth and ceiling as the page; a
      // finished or no-longer-live run says so rather than growing forms
      // (finding 5; round-4 finding 15).
      return respond(response, 200, "text/html; charset=utf-8", runFactsFragment(displayRuns(store, [found])[0]!, running, store.runRoute(found.id)));
    }
    if (url.searchParams.get("fragment") === "peek") {
      // The live peek: cookie sessions only (v2 §3), never stored, never
      // cached by anything downstream.
      if (who.via !== "cookie") return respond(response, 403, "text/plain; charset=utf-8", "the live peek is a browser session's view");
      const editorMode = options.editorLinks !== undefined && found.runner === options.localRunner && who.session.editorLinks === true;
      if (url.searchParams.get("format") === "json") {
        const peeked = await peekJsonFragment(found.id, who.session.csrf, editorMode);
        response.setHeader("cache-control", "no-store");
        if (peeked.retryAfter !== undefined) response.setHeader("retry-after", String(peeked.retryAfter));
        return respond(response, peeked.status, "application/json", JSON.stringify(peeked.data));
      }
      const peeked = await peekFragment(
        found.id,
        who.session.csrf,
        editorMode,
      );
      response.setHeader("cache-control", "no-store");
      if (peeked.retryAfter !== undefined) response.setHeader("retry-after", String(peeked.retryAfter));
      return respond(response, peeked.status, "text/html; charset=utf-8", peeked.body);
    }
    if (url.searchParams.get("fragment") === "transcript") {
      // The live conversation's window (arc 1; live-conversation.md §3–4):
      // JSON over sanitized text or records — the sinks are textContent and
      // React text, never innerHTML. Guards, enumerated: cookie session; run
      // visible (proved above); this machine's runner asserted AND owning
      // the run; byte offsets validated; the file read through its own
      // descriptor with the exact numeric-id name, and its generation
      // matched. Display state, not evidence — and never cached.
      response.setHeader("cache-control", "no-store");
      if (who.via !== "cookie") return respond(response, 403, "application/json", JSON.stringify({ error: "session" }));
      const records = url.searchParams.get("shape") === "records";
      // Notes come from the store, not the file: they show even where the transcript cannot be read.
      const notesOf = () => (records ? runNotes(store, found, who.name, now) : {});
      if (options.localRunner === undefined || found.runner !== options.localRunner) {
        return respond(response, 200, "application/json", JSON.stringify({ error: "off", ...notesOf() }));
      }
      const fromRaw = url.searchParams.get("from") ?? "0";
      const from = /^[0-9]{1,15}$/.test(fromRaw) ? Number(fromRaw) : Number.NaN;
      if (!Number.isSafeInteger(from) || from < 0) {
        return respond(response, 400, "application/json", JSON.stringify({ error: "offset" }));
      }
      const sawGen = url.searchParams.get("gen");
      const live = runIsLive(found);
      // The final drain: a finished run's tail — including a torn last
      // line — may be read until the sweep removes the file.
      const window = readLiveWindow(evidenceRoot, found.id, from, !live);
      if (!window.ok) {
        if (window.reason === "replaced") {
          return respond(response, 409, "application/json", JSON.stringify({ error: "replaced" }));
        }
        // Missing or unreadable: nothing to show. Final only when the
        // run can never write again.
        // Nothing was read, so the key state the cursor carried is handed straight back.
        const inKey = url.searchParams.get("inkey") === "1";
        const keyTail = validKeyTail(url.searchParams.get("ktail") ?? "") ? url.searchParams.get("ktail") ?? "" : "";
        const empty = records ? { records: [], nextOffset: from, gen: sawGen, inKey, keyTail, final: !live } : { text: "", nextOffset: from, inKey, keyTail, final: !live };
        return respond(response, 200, "application/json", JSON.stringify({ ...empty, ...notesOf() }));
      }
      // An offset belongs to the file it was read from: another file starts over, visibly.
      if (sawGen !== null && sawGen !== "" && sawGen !== window.gen) {
        return respond(response, 409, "application/json", JSON.stringify({ error: "replaced" }));
      }
      // Re-proof after the read (peek discipline): the run row still says
      // what admission said — visible, and still this machine's — or nothing is shown.
      const again = store.getRun(found.id);
      if (again === null || !runVisible(again) || again.runner !== options.localRunner) {
        const inKey = url.searchParams.get("inkey") === "1";
        const keyTail = validKeyTail(url.searchParams.get("ktail") ?? "") ? url.searchParams.get("ktail") ?? "" : "";
        return respond(response, 200, "application/json", JSON.stringify(records ? { records: [], nextOffset: from, gen: window.gen, inKey, keyTail, final: true } : { text: "", nextOffset: from, inKey, keyTail, final: true }));
      }
      const final = !live && window.eof;
      // A key block split across reads stays hidden: the cursor carries whether the last read ended inside one.
      const tailRaw = url.searchParams.get("ktail") ?? "";
      const keys = { inKey: url.searchParams.get("inkey") === "1", tail: validKeyTail(tailRaw) ? tailRaw : "" };
      const commands = runLiveCommands(store, found.id, now);
      if (records) {
        const shown = liveWindowRecords(window, commands, keys);
        return respond(response, 200, "application/json", JSON.stringify({ records: shown, nextOffset: window.nextOffset, gen: window.gen, inKey: keys.inKey, keyTail: keys.tail ?? "", final, ...notesOf() }));
      }
      // The plain words, whatever the file's format; the offset moves by the bytes read even when nothing shows.
      const lines = liveWindowLines(window, { commands }, keys);
      return respond(
        response,
        200,
        "application/json",
        JSON.stringify({ text: lines.length === 0 ? "" : `${lines.join("\n")}\n`, nextOffset: window.nextOffset, gen: window.gen, inKey: keys.inKey, keyTail: keys.tail ?? "", final }),
      );
    }
    // One result page (2026-10-02): a builder's finished result opens on
    // its task's result page, titled with the task. The raw run record
    // waits there under Details, and here with ?record=1.
    // The same conditions as ever decide it; where it lands is the one result view, the task page at this run.
    const resultHome = TASK_VIEW_REDIRECTS["run.page"](url, taskId, found.id);
    if (resultHome !== null && !running && found.role === "builder" && (found.outcome === "built" || found.outcome === "no-change") &&
        completedRowFor(taskId, null)?.runId === found.id) {
      return redirect(response, resultHome);
    }
    // A build that failed or stopped opens on its own result page too: its changes, its checks and what went wrong.
    if (resultHome !== null && !running && (found.role === "builder" || found.role === "scout") && attemptRowFor(taskId, found.id, null) !== null) {
      return redirect(response, resultHome);
    }
    // Pollers exist only for a LIVE run — an orphaned null-outcome run
    // would otherwise be refetched forever (finding 15). The nonce is
    // sendScreen's business now.
    const artifacts = store.artifactsFor(found.id);
    const editor = options.editorLinks !== undefined && options.localRunner !== undefined && found.runner === options.localRunner
      && who.via === "cookie" && who.session.editorLinks === true && found.worktree !== null && existsSync(found.worktree)
      ? { worktree: found.worktree } : null;
    const editorToggle = options.editorLinks !== undefined && options.localRunner !== undefined && found.runner === options.localRunner
      && who.via === "cookie" ? { on: who.session.editorLinks === true } : null;
    const publication = store.publicationForRun(found.id);
    const ciRepair = publication !== null && publication.prNumber !== null && store.hasOpenCiEpisode(publication.githubRepo, publication.prNumber)
      ? { pr: publication.prNumber } : null;
    const hasResult = !running && (found.outcome === "built" || found.outcome === "no-change");
    const csrf = who.via === "cookie" ? who.session.csrf : "";
    const noted = url.searchParams.get("noted") !== null;
    const taskRow = store.getTask(taskId);
    const refRow = store.lookupRef(taskId);
    const selectedResult = !hasResult || taskRow === null || refRow === null ? null : (() => {
      const cRow = resultRowOf(taskRow, refRow.repo, familyOf(taskId)?.problem ?? null, found);
      const rView = reviewCockpitViewOf({ ...cRow, ciFailing: ciRepair !== null, priority: reviewPriorityOf({ ...cRow, ciFailing: ciRepair !== null }) }, who, now);
      return reviewCockpitDetailData(rView, csrf, noted, who.via === "cookie" && who.role === "approver", parseResultTab(url.searchParams.get("tab")), who.name, { kind: "run" });
    })();
    const view = runViewData({
      run: displayRuns(store, [found])[0]!,
      taskId,
      artifacts,
      // The selected result owns Changes. The plain record's fallback would duplicate the entire patch.
      terminal: selectedResult === null ? terminalDiffView(artifacts, evidenceRoot) : null,
      showPatch: url.searchParams.get("tab") === "changes",
      notes: store.notesForRun(found.id),
      csrf,
      comments: store.liveDiffComments(found.id).filter(isRevisionFeedback),
      ciRepair,
      peekable: options.localRunner !== undefined,
      running,
      editor,
      editorToggle,
      noted,
      structuredHandoff: structuredHandoffView(artifacts, evidenceRoot),
      proofBundle: proofBundleView(store, found, artifacts, evidenceRoot),
      route: store.runRoute(found.id),
      selectedResult,
      sourceDigest: store.getScope(taskId)?.digest ?? null,
    });
    return sendScreen(response, 200, {
      title: `${sentenceCase(runNoun(found))} #${found.id}`,
      chrome: chromeFor(project, "runs"),
      workspace: { view },
    });
  }

  async function showRunEvidence(ctx: HandlerContext): Promise<void> {
    const { url, who, response } = ctx;
    const runArtifact = /^\/r\/([0-9]{1,15})\/evidence\/([0-9]{1,15})$/.exec(url.pathname);
    if (runArtifact === null) return noPage(who, response);
    return runEvidence(response, Number(runArtifact[1]), Number(runArtifact[2]));
  }

  // v115: routines became scheduled flows; an old link to the list or to one routine lands on the flows page.
  async function showRoutines(ctx: HandlerContext): Promise<void> {
    return redirect(ctx.response, "/flows");
  }

  async function showRoutine(ctx: HandlerContext): Promise<void> {
    return redirect(ctx.response, "/flows");
  }

  async function showDecision(ctx: HandlerContext): Promise<void> {
    const { url, who, response, now } = ctx;
    const one = /^\/d\/([0-9]{1,15})$/.exec(url.pathname);
    if (one === null) return noPage(who, response);
    const decisionReturn = url.searchParams.get("return");
    return decisionScreen(ctx, Number(one[1]), decisionReturn === null ? null : safeChatReturn(decisionReturn), null, 200, now, null);
  }

  async function showDecisionEvidence(ctx: HandlerContext): Promise<void> {
    const { url, who, response } = ctx;
    const artifact = /^\/d\/([0-9]{1,15})\/evidence\/([0-9]{1,15})$/.exec(url.pathname);
    if (artifact === null) return noPage(who, response);
    return decisionEvidence(response, Number(artifact[1]), Number(artifact[2]));
  }

  /** Starting a coding session and each session's actions: the row names the action, the path carries the session id. */
  type CodeAction = "start" | "send" | "stop" | "resume" | "recover" | "continue" | "ship" | "answer" | "unknown";
  const codeAct = (verb: CodeAction) => async (ctx: HandlerContext): Promise<void> => {
    const { url, who, request, response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.code);
    const wantsJson = request.headers.accept?.includes('application/json') === true;
    const fail = (status: number, message: string, delivery: 'rejected' | 'pending' | 'unknown' = 'rejected', sessionId?: string): void => wantsJson
      ? respond(response, status, 'application/json', JSON.stringify({ ok: false, error: message, delivery, ...(sessionId ? { sessionId } : {}) }))
      : refuse(response, who, status, message, '/code');
    if (who.via !== 'cookie' || !codingActorAllowed({ name: who.name, generation: who.session.generation }) || store.isDemo()) return fail(403, 'Coding sessions require installation-wide operator access. You can manage project tasks in Work.');
    if (!runtime.coding) return fail(409, runtime.codingProblem || 'Open Toolroll on the machine with your installed coding agent.');
    if ([...new Set(body.keys())].some(key => body.sent.getAll(key).length !== 1)) return fail(400, 'Submit one value for each field.');
    const actor = { name: who.name, generation: who.session.generation };
    const permitted = (repo: string): boolean => visible(repo) && codingProjectAllowed(repo);
    const starting = verb === 'start';
    const sessionId = starting || verb === 'unknown' ? null : /^\/code\/([a-f0-9]{32})/.exec(url.pathname)![1]!;
    // Sprint 8: a coding session is Codex taking turns: the organisation policy decides whether it may (provider,
    // model, and a ceiling Codex can't run under), when it starts and on every action that makes it take another turn.
    const turnAction = ['send', 'resume', 'recover', 'continue', 'answer'].includes(verb);
    if (starting || turnAction) {
      const stopped = store.sessionPolicyRefusal('codex', starting ? body.get('model')?.trim() || null : null, 'coding sessions');
      if (stopped !== null) return fail(403, stopped);
    }
    try {
      let id: string;
      if (starting) {
        const repo = body.get('repo') ?? '';
        if (!permitted(repo)) return fail(403, 'Choose a project available to your account.');
        if (!authenticateApprover(who, body.get('password') ?? '').ok) return fail(403, 'Enter your Toolroll password to authorize this coding session.');
        const session = await runtime.coding.start(actor, { repo, title: body.get('title') ?? '', model: body.get('model')?.trim() || null, prompt: body.get('prompt') ?? '', requestId: body.get('requestId') ?? '' });
        id = session.id;
      } else {
        if (sessionId === null) return fail(404, 'Coding action not found.');
        id = sessionId;
        const session = runtime.coding.get(id, actor);
        if (!permitted(session.repo)) return fail(403, 'That project is outside your access.');
        if (verb === 'ship') {
          const made = createCodingHandoff(store, { sessionId: id, actor: who.name, repo: session.repo, base: body.get('base') ?? '', candidate: body.get('candidate') ?? '', title: body.get('title') ?? '', goal: body.get('goal') ?? '', acceptance: (body.get('acceptance') ?? '').split('\n').map(line => line.trim()).filter(Boolean).map((statement, index) => ({ id: `c${index + 1}`, statement, evidence: ['check', 'changed-path', ...(body.get('visual') === 'yes' ? ['screenshot'] : [])] })) });
          return wantsJson ? respond(response, 200, 'application/json', JSON.stringify({ ok: true, taskId: made.taskId })) : redirect(response, `/t/${encodeURIComponent(made.taskId)}`);
        }
        if (verb === 'send') await runtime.coding.send(id, actor, body.get('prompt') ?? '', body.get('requestId') ?? '');
        else if (verb === 'stop') await runtime.coding.stop(id, actor);
        else if (verb === 'resume') await runtime.coding.resume(id, actor);
        else if (verb === 'recover') await runtime.coding.recover(id, actor);
        else if (verb === 'continue') await runtime.coding.continueSaved(id, actor);
        else {
          const token = body.get('requestId') ?? '';
          const pending = runtime.coding.snapshot(id, actor).requests.find(r => r.id === token);
          if (!pending) return fail(409, 'This request is no longer waiting for an answer.');
          const decision = body.get('decision');
          if (decision !== 'accept' && decision !== 'decline' && decision !== 'cancel') return fail(400, 'Choose an explicit decision for this request.');
          // Additional access widens what the session reaches: a credential act, a password typed now, never the session.
          if (pending.kind !== 'questions' && decision === 'accept' && !authenticateCredential(who, body.get('password') ?? '').ok) return fail(403, 'Enter your password to approve this additional access.');
          const answers: unknown = body.has('answers') ? JSON.parse(body.get('answers')!) : Object.fromEntries(pending.questions.map(q => [q.id, { answers: [body.get(`question:${q.id}`) ?? ''] }]));
          runtime.coding.answer(id, actor, token, decision, answers);
        }
      }
      // Authorization is checked again after asynchronous startup/transport work.
      if (!codingActorAllowed(actor)) return fail(403, 'Your access changed. Sign in again.', 'unknown', id);
      return wantsJson ? respond(response, 200, 'application/json', JSON.stringify({ ok: true, id })) : redirect(response, `/code/${id}`);
    } catch (error) {
      if (!codingActorAllowed(actor)) return fail(403, 'Your access changed. Sign in again.', error instanceof CodingActionError ? error.delivery : 'rejected', error instanceof CodingActionError ? error.sessionId : undefined);
      const message = error instanceof Error ? error.message : 'The coding action could not finish. Your draft is preserved.';
      if (verb === 'ship' && !wantsJson) {
        try {
          const preview = codingHandoffPreview(store, { sessionId: sessionId!, actor: who.name });
          return sendScreen(response, 409, viewScreen('Review for shipping', codeShippingFormData(preview, body.sent, message), { chrome: chromeFor(preview.repo, 'code') }));
        } catch {}
      }
      return fail(409, message, error instanceof CodingActionError ? error.delivery : 'rejected', error instanceof CodingActionError ? error.sessionId : undefined);
    }
  };

  async function addTask(ctx: HandlerContext): Promise<void> {
    const { who, request, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.tasksAdd);
    // Same filing and review decisions as a native post. Only the response format changes.
    const project = projectOf(who, request);
    const composer = request.headers["x-toolroll-act"] === "file-task";
    const review = (name: string, view: BrowserFastStartView | BrowserImportTaskView) => composer
      ? respond(response, 200, "application/json", JSON.stringify(view))
      : sendScreen(response, 200, viewScreen(name, view, { chrome: chromeFor(project ?? null, "tasks") }));
    if (project === undefined) {
      return refuse(response, who, 403, "that project is outside what this server was configured to show");
    }
    // Stale-tab guard: a form rendered under one open project must not
    // create into a different one switched-to since (finding 6).
    if (who.via === "cookie") {
      const seen = body.get("projectRevision");
      if (seen !== null && seen !== String(who.session.projectRevision)) {
        if (composer) return answerActInPlace(response, "refused", "The open project changed. Copy your draft before reloading.", 409);
        return refuse(response, who, 409, "the open project changed since this form was rendered — reload and try again", "/tasks/new");
      }
    }
    const id = (body.get("id") ?? "").trim();
    // The New task box stops at a title's length (render-new-task.ts): the title is all the planner reads of a no-goal
    // filing. A direct POST longer than that is cut at a whole word, with an ellipsis (task-text.ts titleWithin), as a
    // belt; a refusal keeps the person's own words (the draft below).
    const typed = body.get("title") ?? "";
    const title = titleWithin(typed);
    // The EFFECTIVE placement (repo onboarding, findings 15/35): the
    // trimmed, nonempty posted repo, else the open project — an empty
    // input falls through correctly. In root mode the effective path is
    // proved by authorizedProject EXACTLY as typed-then-canonicalized,
    // and [canonical] is the admitted list — a fresh clone under a root
    // must be able to receive its first task without waiting to appear
    // in any table.
    const repoGiven = (body.get("repo") ?? "").trim();
    const effective = repoGiven !== "" ? repoGiven : (project ?? "");
    if (restricted() && !visible(effective === "" ? null : effective)) return refuse(response, who, 403, "That project is outside your access.", "/projects");
    // A scoped console refuses an EMPTY placement server-side (verification
    // finding 1): the form's `required` is a courtesy, not the guard — a
    // direct POST with no project open must not mint an unplaced task
    // under a ceiling. Unscoped mode keeps its historic unplaced filings.
    // A refusal from here on is the add page again with the person's own words (the old task list kept them too).
    const draft: TaskComposerPrefill = { title: typed, goal: body.get("goal") ?? "", not: body.get("not") ?? "", touches: body.get("touches") ?? "", acceptance: body.get("acceptance") ?? "", values: body.sent };
    if (!unscopedMode && effective === "") {
      return newTaskScreen(ctx, 400, "name a repository — no project is open, so the task must say where it belongs", draft);
    }
    let repo = effective;
    let admitted: string[] | null = unscopedMode ? null : admissionList() ?? [];
    // What this filing is decided on: re-checked inside the write below, after every await (project-identity.ts).
    const decidedOn = identities.generation();
    const rootMode = !unscopedMode && ceiling.roots.length > 0;
    if (rootMode && effective !== "") {
      // Resolved off the console's thread (project-identity.ts), then proved against the ceiling as that identity.
      const resolved = await identities.resolveNow(effective);
      if (resolved === "no-answer") return newTaskScreen(ctx, 503, `${effective} didn't answer — its folder may be on a drive that's disconnected, or waiting on macOS; try again in a moment`, draft);
      const canonical = resolved !== null && (await authorizedProject(liveCeiling(), resolved)) ? resolved : null;
      if (canonical === null) {
        return newTaskScreen(ctx, 403, `${effective} is outside what this server was configured to show`, draft);
      }
      repo = canonical;
      admitted = [canonical];
    }
    const goal = body.get("goal") ?? "";
    const notThis = body.get("not") ?? "";
    const touchesGiven = (body.get("touches") ?? "")
      .split(/[\n,]/)
      .map(one => one.trim())
      .filter(one => one !== "");
    const scout = body.get("scout") === "1";
    const permissionMode = body.get("permission-mode");
    if (permissionMode !== null && permissionMode !== "auto" && permissionMode !== "bypassPermissions") {
      return refuse(response, who, 400, "permissions must be Auto or Full access", "/tasks/new");
    }
    const qualityMode = body.get("quality-mode");
    if (qualityMode !== null && !isQualityMode(qualityMode)) {
      return refuse(response, who, 400, "quality must be Default or Strict / release", "/tasks/new");
    }
    const presetRaw = (body.get("preset") ?? "").trim();
    const preset = presetRaw === "" ? null : taskPreset(presetRaw);
    if (body.getAll("preset").length > 1 || presetRaw !== "" && preset === null) {
      return refuse(response, who, 400, "Unknown workflow preset.", "/tasks/new");
    }
    const message = [typed.trim(), goal].filter(Boolean).join("\n\n");
    const personForSetup = who.via === "cookie" && visible(repo) ? runtime.leadPrincipal(who) : null;
    let selection;
    try { selection = personForSetup ? taskSetupSelection(store, personForSetup, repo, preset) : undefined; }
    catch { return refuse(response, who, 409, "This workflow changed. Choose it again.", "/tasks/new"); }
    // Anything a workflow can't take (a link, "plan first", limits on the work) says how to file this one, and so does a
    // sign-in that can't approve one: the project's default doesn't reach it. Only a workflow asked for by name is refused.
    const plain = repo !== "" && body.get("scout") !== "1" && body.get("plan-first") !== "1" && (["from", "after", "id", "not", "touches", "acceptance"] as const).every(field => (body.get(field) ?? "").trim() === "")
      && (qualityMode === null || qualityMode === "default") && (permissionMode === null || permissionMode === "auto") && who.via === "cookie" && who.role === "approver" && who.authority === "full";
    const planning = body.get("planning") ?? undefined, communication = body.get("communication") ?? undefined;
    const { setup: resolved, problem: invalid } = readSetup(store, planning, communication, plain || preset ? selection : undefined);
    if (invalid || body.getAll("planning").length > 1 || body.getAll("communication").length > 1)
      return refuse(response, who, 400, invalid ?? "Choose one setup.", "/tasks/new");
    const { workflow, otherwise } = workflowRoute(store, { planning, communication, setup: resolved, preset: preset !== null, text: plain ? message : "" });
    let setup = resolved;
    // A workflow is a person's to start here, as on its own page: never an API token's.
    if ((preset !== null || workflow) && (who.via !== "cookie" || who.role !== "approver")) return refuse(response, who, 403, "Sign in as an approver to start a workflow.", "/tasks/new");
    // Its questions and approval take a password or passkey, so it isn't started where they can't be answered.
    if ((preset !== null || workflow) && who.via === "cookie" && who.authority !== "full") return refuse(response, who, 403, localOwnerRefusal(store.accountOf(who.name)?.passwordSet === true, "/tasks/new").message.replace("do this", "start a workflow"), "/tasks/new");
    if ((preset !== null || workflow) && (repo === "" || (body.get("from") ?? "").trim() !== "" || body.get("scout") === "1" || (body.get("after") ?? "").trim() !== "" || (body.get("id") ?? "").trim() !== ""
      || body.get("plan-first") === "1" || (body.get("not") ?? "").trim() !== "" || (body.get("touches") ?? "").trim() !== "")) {
      return refuse(response, who, 400, "A workflow has its own steps. Start it in a project, with a title and details only.", "/tasks/new");
    }
    // One filing door for every surface (Codex adoption review, finding 7).
    const after = (body.get("after") ?? "").trim();
    // As for task.create on the phone, match the request before preview work and claim it again
    // inside the filing transaction. Console receipts belong to the account, not a paired device.
    const key = body.get("filing-key");
    if (key !== null && (body.getAll("filing-key").length !== 1 || !/^[0-9a-f]{32}$/.test(key))) {
      return newTaskScreen(ctx, 400, "This draft has an invalid filing key. Open a new task and copy your changes.", draft);
    }
    const mutation = key === null ? {} : { actor: who.name, at: now, idempotencyKey: `console-file:${who.name}:${key}` };
    const digest = key === null ? "" : createHash("sha256").update(JSON.stringify([
      repo, ...CONSOLE_FORMS.tasksAdd.fields.filter(field => body.has("planning") || body.has("communication") || field !== "planning" && field !== "communication").map(field => posted.getAll(field)),
    ])).digest("hex");
    type Filing = { ok: true; id: string; problem: string | null; card?: string } | { ok: false; reason: string; message: string };
    const fileOnce = (file: () => Filing): Filing => store.transact(() => {
      if (identities.generation() !== decidedOn || (rootMode && repo !== "" && !visible(repo))) {
        return { ok: false as const, reason: "changed", message: "A project folder changed. Check the project and send it again." };
      }
      const saved = store.replay(mutation, "tasks.add", () => {
        const outcome = file();
        return outcome.ok ? { ...outcome, digest } : outcome;
      }, result => result.ok);
      if (saved.ok && key !== null) {
        const ref = store.lookupRef(saved.id);
        if (saved.digest !== digest || (saved.card === undefined ? ref === null || !visible(ref.repo) : !visible(repo))) {
          return { ok: false as const, reason: "changed", message: "This draft was already filed. Check Tasks before filing another." };
        }
      }
      return saved;
    });
    const answer = (made: Filing) => {
      if (!made.ok) {
        const status = made.reason === "backlog-full" ? 429 : made.reason === "changed" || made.reason === "head-moved" ? 409 : 400;
        if (preset && !preset.legacy && request.headers.accept?.includes("application/json"))
          return answerActInPlace(response, "refused", made.message, status);
        return newTaskScreen(ctx, status, made.message, draft);
      }
      if (made.card !== undefined) return composer ? respond(response, 200, "application/json", JSON.stringify({ outcome: made.card.startsWith("/chat?") ? "queued" : "started", href: made.card, setup })) : redirect(response, made.card);
      const actionContext = requestContext.getStore();
      if (actionContext !== undefined) actionContext.createdTask = made.id;
      if (composer) return respond(response, 200, "application/json", JSON.stringify({ outcome: "filed", task: made.id, problem: made.problem, ...(setup && { setup }) }));
      if (made.problem !== null) return taskScreen(response, who, made.id, made.problem, 200);
      return redirect(response, taskHref(made.id));
    };
    if (store.hasMutationRecord(mutation)) {
      return answer(fileOnce(() => ({ ok: false, reason: "changed", message: "Couldn’t verify this filing. Check Tasks before retrying." })));
    }
    if (workflow && setup) {
      const drafted = setup;
      const extra = !typed.trim() || body.get("acceptance") || qualityMode && qualityMode !== "default" || permissionMode && permissionMode !== "auto";
      if (extra && !otherwise) return refuse(response, who, 400, "Use a title and details for a workflow.", "/tasks/new");
      const enabled = runtime.chatEnablement(repo);
      if (!enabled.ok && !otherwise) return refuse(response, who, 409, enabled.why, "/tasks/new");
      const result = extra || !enabled.ok ? null : fileOnce(() => {
        const person = runtime.leadPrincipal(who);
        if (!person || !visible(repo) || !store.activeLeadSession(who.name, enabled.credentialKey))
          return { ok: false, reason: "changed", message: "Start a Lead conversation for this project first." };
        if (preset) taskSetupSelection(store, person, repo, preset);
        const queued = queueWorkflow(store, person, repo, message, drafted, now, key);
        return queued.ok ? { ok: true, id: "", problem: null, card: "/chat?project=" + encodeURIComponent(repo) } : queued;
      });
      if (result?.ok) runtime.personalQueue.kick();
      if (result && (result.ok || !otherwise)) return answer(result);
      setup = otherwise?.setup;
    }
    // From an issue or pull request (github-import.ts): read and quoted first; filing is the second press, on what was read.
    const fromLink = (body.get("from") ?? "").trim();
    if (fromLink !== "") {
      if (who.via !== "cookie" || repo === "") return newTaskScreen(ctx, 400, "Choose the project this issue belongs to.", draft);
      const read = await readGithubItem(store, { url: fromLink, repo });
      if (!read.ok) return newTaskScreen(ctx, 400, read.message, draft);
      if (body.get("from-read") !== "1") {
        const itemName = read.item.kind === "pull" ? `Pull request #${read.item.number}` : `Issue #${read.item.number}`;
        return review(itemName, {
          kind: "import-task",
          name: itemName,
          repo,
          url: read.item.url,
          title: read.item.title,
          body: read.item.body,
          head: read.item.head,
        });
      }
      const shown = body.get("from-head");
      if (read.item.kind === "pull" && shown !== null && shown !== read.item.head) return newTaskScreen(ctx, 409, "That pull request moved since you read it. Read it again.", draft);
      return answer(fileOnce(() => {
        const filed = fileReadGithubItem(store, read, { repo, actor: who.name }, now);
        return filed.ok ? { ok: true, id: filed.taskId, problem: null } : filed;
      }));
    }
    // Small work a person starts themselves: their words become the exact terms, and Build is their yes (fast-start.ts).
    // Anything else, or any doubt, is the ordinary filing below. `plain` is "Plan it first" from that form.
    if (who.via === "cookie" && body.get("plain") !== "1" && preset === null && repo !== "" && goal === "" && notThis === "" && touchesGiven.length === 0 && !scout && id === "" && after === ""
      && (qualityMode === null || qualityMode === "default") && (permissionMode === null || permissionMode === "auto")) {
      // Instant start: a first task filed while this computer's sign-in check is still answering (a console just started
      // on a busy computer) waits for that answer, bounded, so it goes to the agent the check finds (serve.ts
      // checkLocalAgents fills its models) and not to a plan for want of them. Only while models were never chosen here.
      if (firstTaskRouted(store) === null) await runtime.localAgentsSettled(FIRST_TASK_DETECT_WAIT_MS);
      // "Read code before planning" on is the person choosing Plan first: never solo's Just code.
      const explicitPlanning = body.get("planning-policy") === "choice";
      const planFirst = explicitPlanning ? body.get("plan-first") === "1" : (body.get("plan-first") === "1" ? true : undefined);
      const fast = await prepareFastStart(store, { actor: who.name, repo, title: typed.trim(), via: "console", ...(permissionMode === null ? {} : { permissionMode }), password: fastPasswordFacts(who),
        ...(planFirst === undefined ? {} : { planFirst }) }, now);
      // The terminal workbench's New task asks for the same offer as data (http.ts refusedInPlace's terminal act).
      if (fast.eligible && requestContext.getStore()?.terminalAct === true) return answerTermsInPlace(response, { preview: fast.preview, digest: fast.digest, terms: fastTermsRows(store, fast.scope, repo) });
      if (fast.eligible) {
        return review("Build this?", {
          kind: "fast-start",
          title: typed.trim(),
          repo,
          preview: fast.preview,
          digest: fast.digest,
          terms: fastTermsRows(store, fast.scope, repo).map(([k, v]) => [k, v]),
        });
      }
    }
    if (preset !== null) {
      // Its own steps file the work, so no task is filed beside it.
      return answer(fileOnce(() => {
        const person = runtime.leadPrincipal(who);
        if (!person || !person.repos.includes(repo) || !visible(repo)) return { ok: false, reason: "changed", message: "Choose an available project." };
        const started = startTaskWorkflow(store, person, repo, preset, title, goal, now, ownWords(who.via === "cookie"), undefined, setup);
        if (started.ok && rootMode) store.upsertProject(repo, projectName(repo), now);
        return started.ok ? { ok: true, id: "", problem: null, card: started.href } : { ok: false, reason: "invalid", message: started.message };
      }));
    }
    return answer(fileOnce(() => {
      let chainProblem: string | null = null;
      const filed = fileTaskProposal(
        store,
        {
          ...(id === "" ? {} : { id }),
          title,
          ...(repo === "" ? {} : { repo }),
          ...(goal === "" ? {} : { goal, acceptance: acceptanceLinesToInput((body.get("acceptance") ?? "").split("\n")) }),
          outOfScope: notThis === "" ? null : notThis,
          touches: touchesGiven,
          ...(permissionMode === null ? {} : { permissionMode }),
          ...(qualityMode === null ? {} : { qualityMode }),
          ...(scout ? { deliverable: "report" as const } : {}),
          planning:
            scout
              ? "skip"
              : body.get("planning-policy") === "choice"
                ? body.get("plan-first") === "1" ? "required" : "skip"
                : "auto",
          filedVia: "console", filedBy: { name: who.name, kind: "person" as const },
          ...(admitted === null ? {} : { admittedRepos: admitted }),
        },
        now,
      );
      if (filed.ok && filed.replayed) return { ok: true, id: filed.id, problem: null };
      if (filed.ok && after !== "") {
        const afterRef = store.lookupRef(after);
        const chained = store.getTask(after) !== null && afterRef !== null && visible(afterRef.repo)
          ? store.addEdge(filed.id, after) : { ok: false as const, reason: "that task does not exist here" };
        if (!chained.ok) chainProblem = chained.reason;
      }
      // Missing dependencies leave a reviewable, inert task. They must
      // never be silently dropped before automatic approval starts work.
      if (filed.ok && chainProblem === null && who.via === "cookie") applyModeToNewFiling(store, filed.id, who.name, now);
      if (!filed.ok) return filed;
      if (rootMode && repo !== "") store.upsertProject(repo, projectName(repo), now);
      const problem = chainProblem === null ? null : `the task was created, but could not be made to wait for ${after} — ${chainProblem}`;
      return { ok: true, id: filed.id, problem };
    }));
  }

  async function queueNote(ctx: HandlerContext): Promise<void> {
    const { who, request, response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.queue);
    const project = projectOf(who, request);
    if (project === undefined) {
      return refuse(response, who, 403, "that project is outside what this server was configured to show");
    }
    // The note is a global runner label, not project-scoped work: the
    // fleet screen (project-less) posts it too, so the null-project gate
    // applies only to moves, which their task-level check re-proves.
    const worker = (body.get("runner") ?? "").trim();
    const note = (body.get("note") ?? "").trim();
    if (note.length > 200 || hasForbiddenControls(note)) {
      return refuse(response, who, 400, "that note will not render, so it will not store", QUEUE_VIEW);
    }
    const set = store.setRunnerQueueNote(worker, note === "" ? null : note);
    if (!set.ok) return refuse(response, who, 404, "no such worker", QUEUE_VIEW);
    return redirect(response, body.get("from") === "fleet" ? "/fleet" : QUEUE_VIEW);
  }

  async function queueMove(ctx: HandlerContext): Promise<void> {
    const { who, request, response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.queue);
    const project = projectOf(who, request);
    if (project === undefined) {
      return refuse(response, who, 403, "that project is outside what this server was configured to show");
    }
    if (who.via === "cookie") {
      const seen = body.get("projectRevision");
      if (seen !== null && seen !== String(who.session.projectRevision)) {
        return refuse(response, who, 409, "the open project changed since this form was rendered — reload and try again", QUEUE_VIEW);
      }
    }
    // A drag posts in place (fetch) when it can; the page re-renders its
    // own fragment on success. A plain form still works with no script.
    const inPlace = body.get("respond") === "fragment";
    const fromFleet = who.via === "cookie" && body.get("projectRevision") === null;
    const respondMove = (status: number, message: string): void => {
      if (!inPlace) return status === 409 ? refuse(response, who, 409, message, QUEUE_VIEW) : redirect(response, QUEUE_VIEW);
      respond(response, status, "text/plain; charset=utf-8", message);
    };
    const moveReason = (reason: string): string =>
      reason === "stale"
        ? "the queue moved underneath you — it just reloaded"
        : reason === "claimed"
          ? "that task is being taken right now — it keeps its claim"
          : reason === "worker-retired"
            ? "that worker is retired — drag its work elsewhere, or register the name again"
            : reason === "no-such-worker"
              ? "no such worker"
              : "that task is not in this queue any more";
    const taskId = (body.get("task") ?? "").trim();
    const columnGiven = (body.get("column") ?? "").trim();
    const toRunner = columnGiven === "" || columnGiven === "anyone" ? null : columnGiven;
    const beforeGiven = (body.get("before") ?? "").trim();
    const revisionGiven = Number(body.get("queueRevision") ?? "");
    // The queue's own screen enforces the open project; the fleet screen
    // is cross-project, so the ceiling is the only wall it needs.
    const belongs = (id: string): boolean => {
      const ref = store.lookupRef(id);
      return ref !== null && visible(ref.repo) && (fromFleet || project === null || ref.repo === null || ref.repo === project);
    };
    if (!belongs(taskId) || (beforeGiven !== "" && beforeGiven !== QUEUE_FRONT && !belongs(beforeGiven))) {
      return respondMove(404, "that task is not in this queue");
    }
    // The no-script "move to the front" button cannot name the front: the
    // front of a task's partition is decided by the store's exact repo AND
    // assignment, and the page's snapshot is bounded — so the sentinel is
    // resolved HERE, against a fresh snapshot, into a real task id (slice
    // 1b, fix 1). It is honored only within the task's own column; a
    // cross-column front is not provable from a bounded snapshot.
    let beforeTaskId: string | null = beforeGiven === "" ? null : beforeGiven;
    if (beforeGiven === QUEUE_FRONT) {
      const ref = store.lookupRef(taskId);
      if (ref === null) return respondMove(404, "that task is not in this queue");
      if (ref.assignedRunner !== toRunner) {
        return respondMove(409, "move to the front works inside a task's own column — drag it across to reserve it elsewhere");
      }
      const now = clock();
      const snapshot = store.queueScoped(ref.repo, now);
      const self = snapshot.find(one => one.id === taskId);
      // A claim can land after the form rendered WITHOUT
      // bumping queueRevision, so the snapshot — not the form — decides
      // whether the card is still free. A taken or vanished card is the
      // typed refusal, never a silent no-op that would skip moveTask()'s
      // own claimed recheck.
      if (self === undefined) return respondMove(409, moveReason("unknown-task"));
      if (self.taken) return respondMove(409, moveReason("claimed"));
      const partition = snapshot.filter(
        one => one.repo === ref.repo && one.assignedRunner === ref.assignedRunner && !one.taken,
      );
      const front = partition[0];
      if (front === undefined) return respondMove(409, moveReason("unknown-task"));
      if (front.id === taskId) {
        // Already the front: a no-op, but only against the revision the
        // form was rendered with — this branch never reaches moveTask()'s
        // CAS, so the check is made here.
        if (!Number.isSafeInteger(revisionGiven) || revisionGiven !== store.queueRevision()) {
          return respondMove(409, moveReason("stale"));
        }
        return respondMove(200, "already at the front");
      }
      beforeTaskId = front.id;
    }
    const moved = store.moveTask(
      {
        taskId,
        toRunner,
        beforeTaskId,
        ...(Number.isSafeInteger(revisionGiven) ? { queueRevision: revisionGiven } : {}),
      },
      clock(),
    );
    if (!moved.ok) {
      return respondMove(409, moveReason(moved.reason));
    }
    return respondMove(200, "moved");
  }

  async function answerDecision(ctx: HandlerContext): Promise<void> {
    const { url, who, response, now, posted } = ctx;
    const answer = /^\/d\/([0-9]{1,15})\/answer$/.exec(url.pathname);
    if (answer === null) return noPage(who, response);
    const body = readForm(posted, CONSOLE_FORMS.decisionAnswer);
    const id = Number(answer[1]);
    const requestedReturn = body.get("return");
    const decisionBack = requestedReturn === "next"
      ? "/"
      : requestedReturn === null
        ? `/d/${id}`
        : safeChatReturn(requestedReturn);
    const decision = store.getDecision(id);
    if (decision === null) return refuse(response, who, 404, "no such decision");
    const answeringRun = store.getRun(decision.run);
    if (answeringRun !== null && !visible(taskRepoOf(answeringRun.taskRef))) {
      return refuse(response, who, 404, "no such decision");
    }
    const choice = body.get("choice") ?? "";
    const chosen = decision.options.find(option => option.id === choice);
    // Irreversible options never ride one accidental tap: the form arms
    // them behind an explicit confirmation field, and the server checks —
    // the client rendering is convenience, this is the rule.
    // The question page's own form hears a refusal in its box, with nothing changed; /next keeps its refusal page.
    const inPlace = requestedReturn !== "next";
    const pageBack = requestedReturn === null ? null : decisionBack;
    if (chosen !== undefined && !chosen.reversible && body.get("confirm") !== "yes") {
      if (inPlace) return decisionScreen(ctx, id, pageBack, `“${chosen.label}” can't be undone: tick the box to confirm it`, 400, now, { choice, note: body.get("note") });
      return refuse(response, who, 400, "an irreversible choice must be confirmed", requestedReturn === null ? `/d/${id}` : `/d/${id}?return=${encodeURIComponent(decisionBack)}`);
    }
    // Choosing an install puts software on this computer, outside any build's sandbox: a signed-in person's act, never a token's.
    if (who.via !== "cookie" && chosen !== undefined && toolOfOption(chosen.id) !== null) return refuse(response, who, 403, "Choosing an install takes a signed-in person. Answer this one in Toolroll.");
    const note = body.get("note");
    const answered = store.answerDecision(
      {
        id,
        choice,
        by: who.name,
        via: "web",
        ...(note === null || note === "" ? {} : { note }),
      },
      now,
    );
    if (!answered.ok) {
      const status = answered.reason === "bad-option" || answered.reason === "bad-note" ? 400 : 409;
      const closed = answered.reason === "closed" ? store.getDecision(id)?.supersededReason ?? null : null;
      const why = closed !== null ? closedQuestionWords(closed) : answered.reason === "already-answered" ? "already answered — somebody got there first" : answered.reason;
      if (answersInPlace(ctx.request)) return answerActInPlace(response, "refused", status === 409 ? why : "Check your choice and note.", status);
      if (inPlace && answered.reason !== "closed" && answered.reason !== "already-answered") {
        return decisionScreen(ctx, id, pageBack, answered.reason === "bad-option" ? "Choose one of the options" : answered.reason === "bad-note" ? `The note is too long or can't be sent (up to ${LIMITS.note} characters)` : why, status, now, { choice, note });
      }
      return refuse(response, who, status, why, requestedReturn === null ? `/d/${id}` : decisionBack);
    }
    if (answersInPlace(ctx.request)) return answerActInPlace(response, "done", "Answered.", 200);
    return redirect(response, decisionBack);
  }

  async function taskRecheckStopped(ctx: HandlerContext): Promise<void> {
    const { url, who, response, posted } = ctx;
    const act = matchTaskPath(url.pathname, "/recheck-stopped$");
    if (act === null) return noPage(who, response);
    const body = readForm(posted, CONSOLE_FORMS.recheckStopped);
    // Check again: Toolroll looks at this computer's processes for the build once more (stop-proof.ts) and settles it
    // when none of them is the build's. Nobody vouches that a build stopped, so there is nothing to confirm here.
    const back = taskHref(act.taskId);
    const ref = store.lookupRef(act.taskId);
    if (ref === null || !visible(ref.repo)) return refuse(response, who, 404, "no such task", "/");
    const named = (body.get("run") ?? "").trim();
    const run = /^[0-9]{1,15}$/.test(named) ? store.getRun(Number(named)) : null;
    const runTask = run === null ? null : store.externalIdFor(run.taskRef);
    if (run === null || runTask === null || familyOf(runTask)?.root.id !== (familyOf(act.taskId)?.root.id ?? act.taskId)) {
      return taskScreen(response, who, act.taskId, "That build isn't part of this task.", 409);
    }
    if (!store.accountCanAccess(who.name, ref.repo)) return taskScreen(response, who, act.taskId, "You can't act on this project's tasks.", 403);
    const proved = await proveRunStopped(store, run.id, clock);
    bustBadge();
    const left = store.stopQuiescenceFact(run.id);
    if (left !== null) {
      const words = proved.outcome === "blocked" ? `Build #${proved.run} ${proved.words}.`
        : left.kind === "alive" || left.kind === "open" ? `Something from build #${left.run} may still be running. Toolroll stops what it proves is the build's on its own.`
        : left.kind === "elsewhere" ? `Build #${left.run} ran on another computer; only that computer can check it stopped.`
        : left.kind === "unknown" ? `Toolroll still can't prove build #${left.run} stopped from this computer.`
        : `Toolroll is still making sure build #${left.run} stopped. This clears on its own.`;
      return taskScreen(response, who, act.taskId, words, 409);
    }
    const to = resultReturnTarget(body.get("return"), run.id, runTasks(run.taskRef));
    return redirect(response, body.get("return") ? to : back);
  }

  async function taskMerge(ctx: HandlerContext): Promise<void> {
    const { url, who, response, posted } = ctx;
    const act = matchTaskPath(url.pathname, "/merge$");
    if (act === null) return noPage(who, response);
    const body = readForm(posted, CONSOLE_FORMS.merge);
    // Merging is a person's act behind their password, typed again: a browser session, an approver, the exact
    // result's pull request. The flow re-reads GitHub before merging and records who merged in the ledger.
    if (store.isDemo()) return taskScreen(response, who, act.taskId, "The demo merges nothing.", 403);
    const ref = store.lookupRef(act.taskId);
    if (ref === null || !visible(ref.repo)) return refuse(response, who, 404, "no such task", "/");
    const named = (body.get("run") ?? "").trim();
    const run = /^[0-9]{1,15}$/.test(named) ? store.getRun(Number(named)) : null;
    const runTask = run === null ? null : store.externalIdFor(run.taskRef);
    const family = familyOf(act.taskId);
    if (run === null || runTask === null || familyOf(runTask)?.root.id !== (family?.root.id ?? act.taskId)) {
      return taskScreen(response, who, act.taskId, "That pull request isn't part of this task.", 409);
    }
    if (currentResultRunId(store, family) !== run.id) {
      return taskScreen(response, who, act.taskId, "The task has changed. Review its current result.", 409);
    }
    const fastOwner = who.via === "cookie" ? runtime.fastPrincipalOf(who, ctx.request) : null;
    if (who.via === "cookie" && who.authority === "local-owner" && !fastOwnerMay("pr-merge", fastOwner, clock())) {
      return taskScreen(response, who, act.taskId, "Sign in with your password to merge.", 403);
    }
    const merged = await mergeAsPerson(store, { ...(body.has("step") && { step: body.get("step") }), runId: run.id, name: who.name, password: body.get("token") ?? "", fastOwner, ...(body.get("anyway") === "1" ? { anyway: true } : {}), ...(options.publishExec === undefined ? {} : { exec: options.publishExec }), clock });
    if (!merged.ok) return taskScreen(response, who, act.taskId, merged.message, merged.reason === "password" ? 403 : 409);
    return redirect(response, `${taskHref(act.taskId)}#merge`);
  }

  type TaskVerb = "place" | "hold" | "unhold" | "requeue" | "cancel" | "scope" | "approve" | "plan" | "plan-edit" | "next" | "reopen" | "steer" | "reply" | "accept-proof" | "accept-revision" |
    "reject-revision" | "route" | "retry-review" | "complete" | "stop" | "pause" | "resume-arm" | "resume" | "block" | "unblock" | "repair-dependency" | "follow-up" | "stop-carrying";
  /** A task act bound to its verb: taskMutation owns each verb's checks. */
  const taskAct = (verb: TaskVerb) => async (ctx: HandlerContext): Promise<void> => {
    const { url, who, response, now, posted } = ctx;
    const act = matchTaskPath(url.pathname, `/${verb}$`);
    if (act === null) return noPage(who, response);
    return taskMutation(response, who, act.taskId, verb, posted, now, ctx.request);
  };

  // Cockpit E: Show in Finder — the checkout proved again right now (live, this machine's runner, inside the pool),
  // then Finder asked to reveal it with a fixed argv. Nothing runs in it; a Mac only.
  async function runReveal(ctx: HandlerContext): Promise<void> {
    const { url, who, response, now, posted } = ctx;
    const asked = /^\/r\/([0-9]{1,15})\/reveal$/.exec(url.pathname);
    if (asked === null) return noPage(who, response);
    readForm(posted, CONSOLE_FORMS.runReveal);
    const id = Number(asked[1]);
    const found = store.getRun(id);
    if (found === null || !visible(taskRepoOf(found.taskRef))) return refuse(response, who, 404, "no such run");
    if (store.isDemo()) return refuse(response, who, 403, "the demo authorizes nothing");
    const proof = localCheckoutOf(store, id, { runner: options.localRunner, poolRoot: options.poolRoot }, now);
    if (!proof.ok) return redirect(response, `/agents?run=${id}&said=reveal-refused`);
    if (!canReveal(options.revealPath !== undefined)) return redirect(response, `/agents?run=${id}&said=reveal-mac-only`);
    const shown = await (options.revealPath ?? revealInFinder)(proof.path);
    return redirect(response, `/agents?run=${id}&said=${shown ? "revealed" : "reveal-failed"}`);
  }
  async function runNote(ctx: HandlerContext): Promise<void> {
    const { url, who, response, now, posted } = ctx;
    const noted = /^\/r\/([0-9]{1,15})\/note$/.exec(url.pathname);
    if (noted === null) return noPage(who, response);
    const body = readForm(posted, CONSOLE_FORMS.runNote);
    // An operator's verdict beside the machine's record (M6): immutable,
    // bounded by the same validator as decision notes, ceiling-checked
    // like every run resource. Ordinary authenticated mutation — no
    // nonce, because nothing here approves anything.
    const id = Number(noted[1]);
    const found = store.getRun(id);
    if (found === null || !visible(taskRepoOf(found.taskRef))) {
      return refuse(response, who, 404, "no such run");
    }
    const note = validateNote(body.get("note") ?? "");
    if (!note.ok) return refuse(response, who, 400, note.problem);
    store.addRunNote(id, who.name, note.note, now);
    return redirect(response, `/r/${id}`);
  }

  async function runComment(ctx: HandlerContext): Promise<void> {
    const { url, who, response, now, posted, request: incoming } = ctx;
    const diffComment = /^\/r\/([0-9]{1,15})\/comment$/.exec(url.pathname);
    if (diffComment === null) return noPage(who, response);
    const body = readForm(posted, CONSOLE_FORMS.diffComment);
    // A review comment on the IMMUTABLE terminal diff (M6.8): bound to
    // the exact artifact and its hash. Ordinary authenticated mutation —
    // the nonce belongs to the approval screen that later restates the
    // batch, never to the comment box.
    const id = Number(diffComment[1]);
    const found = store.getRun(id);
    if (found === null || !visible(taskRepoOf(found.taskRef))) {
      return refuse(response, who, 404, "no such run");
    }
    // Where the reader came from (package 3): the cockpit's deep link,
    // the chat's result view, or the run page — validated to those exact
    // shapes. A refusal sends them back THERE, where the browser has kept
    // their draft, so a failed submission is recoverable in place.
    const returnTo = resultReturnTarget(body.get("return"), id, runTasks(found.taskRef));
    const selectedTab = parseResultTab(body.get("tab"));
    // A task page's Result tab keeps the result's own view in `section=` (its `tab` is the task's).
    const viewParam = returnTo.startsWith("/t/") ? "section" : "tab";
    const back = selectedTab === "summary" ? returnTo
      : `${returnTo.replace(/&section=(?:summary|changes|checks)$/, "")}${returnTo.includes("?") ? "&" : "?"}${viewParam}=${selectedTab}`;
    if (body.get("intent") === "drop-image") {
      // A saved note whose screenshot is gone or changed would block every revision that seals it. Its words stay:
      // the note is superseded by an exact imageless copy, and the original remains in history.
      // Who: a signed-in browser approver admitted to this run's project (checked above) — the same authority that
      // seals any saved note into a revision. What: only a screenshot that is unusable right now, re-proved inside
      // dropFeedbackImage's transaction, and recorded in the ledger under this person.
      if (who.via !== "cookie" || who.role !== "approver") return refuse(response, who, 403, "Only a signed-in approver can change saved feedback.", back);
      const comment = Number(body.get("comment") ?? "");
      if (!Number.isSafeInteger(comment) || comment < 1) return refuse(response, who, 400, "Choose a saved note.", back);
      const dropped = dropFeedbackImage(store, id, comment, who.name, one => feedbackImageProblem(store, evidenceRoot, id, one), now);
      if (!dropped.ok && dropped.reason === "not-authorized") return refuse(response, who, 403, "Only a signed-in approver on this project can change saved feedback.", back);
      if (!dropped.ok) return refuse(response, who, 409, dropped.reason === "image-usable"
        ? "That screenshot still verifies, so the note keeps it. Reload the result." : "That saved note changed or was already used. Reload the result.", back);
      return redirect(response, `${back}#request-changes`);
    }
    const image = parseFeedbackImage(body.get("image"));
    if (image === false) return refuse(response, who, 400, "Choose a screenshot from this result again. Your draft is unchanged.", back);
    // What the page filled in for the person (`context`: a check's failure, a quoted requirement) travels with the note,
    // ahead of what they typed (`note`); only what they typed is ever theirs to quote (one-workspace S5).
    const typedNote = (body.get("note") ?? "").trim();
    const sentNote = withContext(body.get("context"), typedNote);
    if (body.get("intent") === "revise") {
      // Send back and build (everyday-8 #7; everyday 9 A6): the person says yes to the revision in the same act, through
      // the ordinary approval (approve(): every rule, the exact digest, in the revision's own transaction). This computer's
      // local owner as the approve-plan act (approve() re-proves it and its eligibility); a signed-in approver wherever the
      // Approve button would take their yes with an empty password field (send-back-build.ts: session standing in, a
      // re-check waiting, a remembered password), approve() deciding as it does there. Anyone else, and any refusal (a vote kept for protected work included, taken back whole), keeps the
      // revised plan's own approval.
      const localBuild = who.via === "cookie" && who.authority === "local-owner" && who.role === "approver";
      const sessionBuild = who.via === "cookie" && who.authority !== "local-owner" && who.role === "approver" && sessionYesPossible(store, who.name, false);
      const buildNow = body.get("approve") === "1" && (localBuild || sessionBuild);
      // A re-check or remembered password spent by the yes is given back if the revision itself is refused.
      const result = spendingOnlyOnSuccess(() => requestResultChanges(store, evidenceRoot, {
        // Only the exact result this form was drawn for, while it is still its task's current one.
        ...(who.via === "cookie" ? {
          currentResult: () => {
            const task = store.externalIdFor(found.taskRef);
            const current = task === null ? null : assignmentOf(store, task, now, { principal: "operator", repos: admissionList() }, evidenceRoot);
            return current !== null && current.activeTaskId === task && current.receipt?.runId === id ? null
              : "A newer build of this task came in since this page was drawn. Open the current result, then send it back.";
          },
        } : {}),
        ...(buildNow ? {
          approveNow: (child: string) => sessionYesNow(store, child, who.name, now),
        } : {}),
        run: id, batch: body.get("batch"), source: body.get("source"), actor: who.name,
        repos: admissionList(), includeUnplaced: visible(null), allowMode: who.via === "cookie",
        // A browser session is a person's proof; a bearer credential is a machine's.
        origin: who.via === "cookie" ? "person" : "machine", typedWords: who.via === "cookie" ? typedNote : null,
        note: sentNote, path: body.get("path") ?? "", line: body.get("line") ?? "", request: body.get("request"), image,
      }, now), revised => !revised.ok);
      // Work's panel asked for its answer in place (read only after requestResultChanges decided).
      if (answersInPlace(incoming)) return result.ok ? answerActInPlace(response, "done", "Sent back. The revision is filed.", 200) : answerActInPlace(response, "refused", result.message, result.status);
      if (!result.ok) {
        const request = body.get("request") ?? "";
        // The queue's link can stop resolving when a newer attempt finishes. The exact
        // run record still hosts this account/run's recoverable feedback draft.
        const retryBase = image === null ? back : `/r/${id}?record=1`;
        const retryBack = /^[a-f0-9]{32}$/.test(request) ? `${retryBase}${retryBase.includes("?") ? "&" : "?"}conflict=${request}#request-changes` : retryBase;
        return refuse(response, who, result.status, result.message, retryBack);
      }
      return redirect(response, revisionDestination(result.id, returnTo));
    }
    const terminal = store.artifactsFor(id).find(one => one.kind === "terminal-diff");
    if (terminal === undefined) {
      return refuse(response, who, 400, "this run has no terminal diff to comment on", back);
    }
    // The bytes must VERIFY before words attach to them (audit IV-10):
    // "a comment on the exact reviewed bytes" is a lie if the bytes are
    // gone or no longer hash to their record.
    const proven = readVerifiedArtifact(evidenceRoot, terminal);
    if (!proven.ok) {
      return refuse(response, who, 409, `the terminal diff no longer verifies (${proven.problem}) — nothing to comment on`, back);
    }
    const note = validateNote(sentNote);
    if (!note.ok) return refuse(response, who, 400, note.problem, back);
    const rawPath = (body.get("path") ?? "").trim();
    if (rawPath.length > 300 || hasForbiddenControls(rawPath)) {
      return refuse(response, who, 400, "Enter a file path of up to 300 characters, without control characters.", back);
    }
    const rawLine = (body.get("line") ?? "").trim();
    const line = rawLine === "" ? null : Number(rawLine);
    if (line !== null && (!Number.isInteger(line) || line < 1 || line > 1_000_000)) {
      return refuse(response, who, 400, "Enter a whole line number from 1 to 1,000,000, or leave it blank.", back);
    }
    // The form's own request token (package 3) is the dedupe key: a
    // replayed or double submission finds its note already recorded and
    // lands on the same receipt instead of a second note. The token is
    // bound to the account, so nobody else's replay can consume it.
    const request = body.get("request");
    const sourceKey = commentSourceKey(who.name, request);
    const path = rawPath === "" ? null : rawPath;
    // Freshness, custody and the insert in one write transaction: a newer attempt finishing in between can't leave a
    // stale screenshot attached (check and write together).
    const saved = store.transact((): { problem: string } | { inserted: number | null } => {
      const imageProblem = feedbackImageProblem(store, evidenceRoot, id, image);
      if (imageProblem !== null) return { problem: imageProblem };
      const inserted = store.addDiffComment(
        { artifactId: terminal.id, runId: id, path, line, note: note.note, author: who.name, image, ...ownWords(who.via === "cookie"), ...(sourceKey === undefined ? {} : { sourceKey }) },
        now,
      );
      // What a browser session typed itself (one-workspace S5): the one road that may later quote words as a person's.
      if (inserted !== null && who.via === "cookie") markTypedByPerson(store, { comment: inserted }, who.name, typedNote, now);
      return { inserted };
    });
    if ("problem" in saved) return refuse(response, who, 409, saved.problem, `/r/${id}?record=1#request-changes`);
    const inserted = saved.inserted;
    if (inserted === null && sourceKey !== undefined) {
      // The token was used before (repair 2026-09-14, finding 1). A
      // request identity is IMMUTABLE: it names exactly one note on
      // exactly one result. The unchanged retry — same run, same file,
      // line and words — lands on its original receipt; any other reuse
      // is refused, and the refusal's way back carries `conflict=<token>`
      // so the browser mints a fresh identity for the words it still
      // holds. Nothing typed is lost either way.
      const earlier = store.diffCommentBySourceKey(sourceKey);
      const conflictBack = `${back}${back.includes("?") ? "&" : "?"}conflict=${request as string}#request-changes`;
      if (earlier === null || earlier.run !== id) {
        return refuse(response, who, 409, `this note's request identity was already used on another result (build #${earlier === null ? "?" : earlier.run}) — go back; your words are kept, and the form will carry a new identity`, conflictBack);
      }
      if (earlier.path !== path || earlier.line !== line || earlier.note !== note.note || !sameFeedbackImage(earlier.image, image)) {
        return refuse(response, who, 409, `this request identity already recorded a different note on this result (${earlier.path === null ? "no file" : `${earlier.path}${earlier.line === null ? "" : `:${earlier.line}`}`}: "${oneLineOf(earlier.note, 80)}") — go back; your edited words are kept as a new note, and the form will carry a new identity`, conflictBack);
      }
    }
    // Land back AT the request-changes form with the note field ready —
    // writing five notes in a row must cost five keystrokes of
    // navigation, not five scrolls (arc 6, finding 5/6). The receipt
    // names the request token, so the browser clears exactly the draft
    // that landed and no other.
    const receipt = sourceKey === undefined ? "1" : (request as string);
    return redirect(response, `${back}${back.includes("?") ? "&" : "?"}noted=${receipt}#request-changes`);
  }

  async function sessionEditorLinks(ctx: HandlerContext): Promise<void> {
    const { who, response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.editorLinks);
    // The session half of the editor-link activation (arc 6, finding 1):
    // only the person at the browser can say "this device holds the
    // worktrees". Per-session, dies with the session, grants nothing —
    // it only lets already-authorized pages RENDER vscode links.
    if (who.via !== "cookie") return refuse(response, who, 403, "editor links are a browser session's choice");
    if (options.editorLinks === undefined) return refuse(response, who, 404, "editor links are not enabled on this server");
    who.session.editorLinks = body.get("on") === "1";
    const back = body.get("return") ?? "/";
    return redirect(response, /^\/[a-z0-9/_-]*$/i.test(back) ? back : "/");
  }

  async function runRevise(ctx: HandlerContext): Promise<void> {
    const { url, who, response, now, posted } = ctx;
    const revise = /^\/r\/([0-9]{1,15})\/revise$/.exec(url.pathname);
    if (revise === null) return noPage(who, response);
    const body = readForm(posted, CONSOLE_FORMS.revise);
    // Seal exactly the displayed notes into a revision. An eligible person may approve it in the same act;
    // otherwise its new plan waits for approval. No model runs here.
    const id = Number(revise[1]);
    const found = store.getRun(id);
    if (found === null || !visible(taskRepoOf(found.taskRef))) {
      return refuse(response, who, 404, "no such run");
    }
    const back = resultReturnTarget(body.get("return"), id, runTasks(found.taskRef));
    const approveNow = body.get("approve") === "1" && who.via === "cookie" && who.role === "approver" ? revisionApproval(store, who.name, now) : undefined;
    const result = createResultRevision(store, evidenceRoot, {
      ...(approveNow === undefined ? {} : { approveNow }),
      ...(who.via !== "cookie" ? {} : { currentResult: () => {
        const task = store.externalIdFor(found.taskRef);
        const current = task === null ? null : assignmentOf(store, task, now, { principal: "operator", repos: admissionList() }, evidenceRoot);
        return current !== null && current.activeTaskId === task && current.receipt?.runId === id ? null : "A newer result is current. Open it before sending back.";
      } }),
      run: id, batch: body.get("batch"), source: body.get("source"), actor: who.name,
      repos: admissionList(), includeUnplaced: visible(null), allowMode: who.via === "cookie",
      origin: who.via === "cookie" ? "person" : "machine",
    }, now);
    if (!result.ok) return refuse(response, who, result.status, result.message, back);
    return redirect(response, revisionDestination(result.id, back));
  }

  // Follow-ups on a result: Run checks on its exact commit (a worker runs the
  // approved command once and seals the log), or file a task to add tests.
  const runFollowUp = (op: "checks" | "add-tests") => async (ctx: HandlerContext): Promise<void> => {
    const { url, who, response, now, posted } = ctx;
    const followUp = /^\/r\/([0-9]{1,15})\//.exec(url.pathname);
    if (followUp === null) return noPage(who, response);
    const body = readForm(posted, CONSOLE_FORMS.followUp);
    const id = Number(followUp[1]);
    const found = store.getRun(id);
    if (found === null || !visible(taskRepoOf(found.taskRef))) return refuse(response, who, 404, "no such run");
    // The task page that offered Run checks in place is a return target too: this run's own task, or its family's root.
    const back = resultReturnTarget(body.get("return"), id, runTasks(found.taskRef));
    if (who.via !== "cookie") return refuse(response, who, 403, "Sign in with a browser session to do this.", back);
    if (op === "checks") {
      if (who.role !== "approver") return refuse(response, who, 403, "An approver runs checks.", back);
      if (store.isDemo()) return refuse(response, who, 403, "The demo runs no checks.", back);
      const level = body.get("level") === "full" ? "full" as const : "quick" as const;
      // This computer's local owner (everyday 9 A6): the already-approved command only, as the exact act run-checks, on
      // work it could approve again now, on a solo install (local-checks.ts); the worker holds it under its ceiling.
      // Read with the request in one transaction.
      const asked = who.authority === "local-owner"
        ? store.transact(() => {
          if (localActNow(store, "run-checks") === null) return { ok: false as const, message: "Sign in with your password to do this." };
          const task = store.externalIdFor(found.taskRef);
          const problem = task === null ? "No such result." : localChecksRefusal(store, who.name, task);
          if (problem !== null) return { ok: false as const, message: problem };
          return requestFollowUpChecks(store, { runId: id, level, actor: who.name, why: "local-owner" }, now);
        })
        : requestFollowUpChecks(store, { runId: id, level, actor: who.name }, now);
      if (!asked.ok) return refuse(response, who, 409, asked.message, back);
      // Back where it was asked: the task page's status row says the checks are running; a result page shows them under #follow-ups.
      // The task page's Result section is the one result view: there too, under #follow-ups.
      return redirect(response, back.startsWith("/t/") && !/[?&]tab=result(?:[&#]|$)/.test(back) ? back : `${back.split("#")[0]}#follow-ups`);
    }
    const filed = fileAddTestsTask(store, evidenceRoot, { runId: id, actor: who.name, filedVia: "console", ...(admissionList() === null ? {} : { admittedRepos: admissionList()! }) }, now);
    if (!filed.ok) return refuse(response, who, 409, filed.message, back);
    return redirect(response, taskHref(filed.id));
  };

  async function runDraftRepair(ctx: HandlerContext): Promise<void> {
    const { url, who, response, now } = ctx;
    const draftRepair = /^\/r\/([0-9]{1,15})\/draft-repair$/.exec(url.pathname);
    if (draftRepair === null) return noPage(who, response);
    // CI repair, suggestion-first (M8.18): a red episode never spawns an
    // agent by itself — it EARNS a button, and the button creates one
    // unapproved task through the same revision machinery as review
    // comments. One draft per task/PR, ever: the merge blocker records it.
    const id = Number(draftRepair[1]);
    const found = store.getRun(id);
    if (found === null || !visible(taskRepoOf(found.taskRef))) {
      return refuse(response, who, 404, "no such run");
    }
    const publication = store.publicationForRun(id);
    if (publication === null || publication.prNumber === null) {
      return refuse(response, who, 400, "this run published no pull request", `/r/${id}`);
    }
    if (!store.hasOpenCiEpisode(publication.githubRepo, publication.prNumber)) {
      return refuse(response, who, 400, "no failing CI is observed on this PR right now", `/r/${id}`);
    }
    const sourceTaskId = store.externalIdFor(found.taskRef) ?? "?";
    const sourceScope = store.getScope(sourceTaskId);
    // The observed episode, not the click: the brief binds the head the
    // failure was SEEN on and when (audit C-2) — a PR that advanced since
    // is a different failure, and the click time is not an observation.
    const episode = store.latestOpenCiEpisode(publication.githubRepo, publication.prNumber as number);
    const brief = {
      schema: 1 as const,
      kind: "ci-repair" as const,
      sourceTask: sourceTaskId,
      sourceRun: id,
      sourceScopeDigest: sourceScope?.digest ?? null,
      head: found.headRevision,
      pr: publication.prNumber,
      prUrl: publication.prUrl,
      publishedHeadSha: publication.headSha,
      observedFailingHead: episode?.headSha ?? null,
      observedAt: episode?.createdAt ?? null,
    };
    const briefBytes = Buffer.from(JSON.stringify(brief, null, 2), "utf8");
    const briefName = `ci-repair-brief-${randomBytes(6).toString("hex")}.json`;
    const key = writeEvidenceFile(evidenceRoot, id, briefName, briefBytes);
    // The SAME revision boundary the annotation road and the criterion
    // repair use (contract handoff task 2): the inherited terms come from
    // the source rows inside the seal; the scope read above only names
    // the digest this draft was composed against.
    // One draft per task/PR, ever: the PR's merge blocker names it, lifted or not, and is written in the seal's transaction.
    const sealed = store.transact(() => {
      const prior = store.raw().prepare("SELECT task_id FROM merge_blocker WHERE publication = ? AND task_id IS NOT NULL ORDER BY rowid LIMIT 1").get(publication.id);
      if (prior !== undefined) return { ok: false as const, reason: "duplicate" as const, detail: String(prior["task_id"]) };
      const result = store.sealRevision(
        {
          source: { task: sourceTaskId, run: id, scopeDigest: sourceScope?.digest ?? null },
          brief: { evidenceRoot, key, sha256: createHash("sha256").update(briefBytes).digest("hex"), bytes: briefBytes.length, capture: "machine-authored ci-repair brief (exit 0)" },
          child: {
            title: `repair ${sourceTaskId}: CI failing on PR #${publication.prNumber}`,
            repair:
              `repair the failing CI on PR #${publication.prNumber} (failing head ${(episode?.headSha ?? publication.headSha).slice(0, 12)}). ` +
              `Read the failing checks on GitHub before approving; this draft carries no log content.`,
          },
          commentIds: null,
          requestedBy: who.name,
        },
        now,
      );
      // The merge blocker rides the SAME breath as the draft (merge grant,
      // findings 3/12/13): while this repair exists, the source PR merges
      // NOTHING — sticky until the operator's unblock act or the PR closes.
      if (result.ok) store.createMergeBlocker(publication.id, result.id, now);
      return result;
    });
    if (!sealed.ok) {
      return refuse(
        response,
        who,
        sealed.reason === "duplicate" ? 409 : sealed.reason === "stale-source" || sealed.reason === "comments-taken" ? 409 : 400,
        sealed.reason === "duplicate" ? `already drafted as ${sealed.detail}` : `could not draft: ${sealed.detail}`,
        `/r/${id}`,
      );
    }
    return redirect(response, taskHref(sealed.id));
  }

  async function resolveIncident(ctx: HandlerContext): Promise<void> {
    const { url, who, response, now, posted } = ctx;
    const resolve = /^\/i\/([0-9]{1,15})\/resolve$/.exec(url.pathname);
    if (resolve === null) return noPage(who, response);
    const body = readForm(posted, CONSOLE_FORMS.resolveIncident);
    const id = Number(resolve[1]);
    // The ceiling applies to incident mutation exactly as to every other
    // resource (v3 review, finding 3): resolve incident → run → task, and
    // an incident outside this server's scope does not exist here. The
    // task id is captured BEFORE resolving — afterwards the incident is
    // no longer open and could not be found again.
    const openRow = store.openIncidents().find(one => one.id === id);
    const incidentRun = openRow === undefined ? null : store.getRun(openRow.run);
    if (openRow !== undefined && incidentRun !== null && !visible(taskRepoOf(incidentRun.taskRef))) {
      return refuse(response, who, 404, "no such incident");
    }
    const resolved = store.resolveIncident(id, who.name, now);
    if (!resolved) return refuse(response, who, 409, "already resolved, or never open");
    const back = body.get("return") === "inbox" ? "/" : openRow === undefined ? "/" : taskHref(openRow.taskId);
    return redirect(response, back);
  }


  async function peekFragment(runId: number, sessionKey: string, editorMode = false): Promise<{ status: number; body: Html; retryAfter?: number }> {
    // The cache and the in-flight coalescer hold the fragment's bytes (runtime's types); they are markup this made.
    const said = (message: string, final?: boolean): Html => peekSay(message, final);
    const guarded = peekGuards(runId);
    if (!guarded.ok) return { status: 200, body: said(guarded.message, guarded.final === true) };
    const { run, worktree, epoch, entries } = guarded.admit;
    // The cache and the in-flight coalescer both vary by LINK MODE (arc 6,
    // finding 3): a linked fragment rendered for one session must never be
    // served to a session that has not activated links on its device.
    const key = `${runId}:${run.baseRevision}:${epoch}:${editorMode ? "links" : "plain"}`;
    const cached = peekCache.get(key);
    if (cached !== undefined && Date.now() - cached.at <= PEEK_CACHE_TTL_MS) {
      return { status: 200, body: cached.fragment };
    }
    if (cached !== undefined) {
      peekCache.delete(key);
      runtime.peekCacheBytes -= cached.bytes;
    }
    // Coalesce per run; bound per session and globally (finding 10).
    const flightKey = `${runId}:${editorMode ? "links" : "plain"}`;
    const inFlight = peekInFlight.get(flightKey);
    if (inFlight !== undefined) return { status: 200, body: (await inFlight) };
    if (peekInFlight.size >= PEEK_GLOBAL_INFLIGHT) return { status: 429, body: said("the live view is busy — it retries by itself"), retryAfter: 10 };
    if ((peekBySession.get(sessionKey) ?? 0) >= PEEK_SESSION_INFLIGHT) {
      return { status: 429, body: said("too many live views from this session"), retryAfter: 10 };
    }
    peekBySession.set(sessionKey, (peekBySession.get(sessionKey) ?? 0) + 1);
    const work = (async (): Promise<Html> => {
      const seen = await observeWorktree(worktree, entries.entries, PEEK_LIMITS);
      // The fence, proved AGAIN after the walk (findings 16/28): the same
      // run still open, the same claim, the SAME epoch — or the whole
      // observation is discarded, never rendered, never cached.
      const after = peekGuards(runId);
      if (!after.ok || after.admit.epoch !== epoch) {
        return peekSay("the checkout changed hands mid-look — nothing is shown");
      }
      if (!seen.ok) return peekSay(seen.reason);
      const stamp = clock().toISOString().slice(11, 19);
      const parts: Html[] = [
        html`<p class="meta">Best-effort look at ${stamp} UTC — files can change mid-read</p>`,
      ];
      const changed = seen.rows.filter(one => one.kind === "changed");
      const deleted = seen.rows.filter(one => one.kind === "deleted");
      const unchecked = seen.rows.filter(one => one.kind === "unchecked");
      const fresh = aggregateNewNames(seen.newPaths);
      if (changed.length === 0 && deleted.length === 0 && fresh.total === 0) {
        parts.push(html`<p class="row">nothing has changed against the starting point yet</p>`);
      }
      // A name is linked ONLY when sanitize provably changed nothing (arc 6,
      // finding 3): a masked or normalized label must never carry an href
      // that discloses what the mask hid. Collapsed labels never link.
      const shownName = (path: string): Html => peekName(path);
      const linkedName = (path: string): Html => {
        const shown = shownName(path);
        if (!editorMode || htmlString(shown) !== htmlString(textHtml(path))) return shown;
        const href = editorFileHref(worktree, path);
        return href === null ? shown : html`<a href="${href}">${shown}</a>`;
      };
      const line = (row: { path: string; detail: string }, mark: string): Html =>
        html`<p class="row mono">${mark} ${linkedName(row.path)} <span class="meta">${row.detail}</span></p>`;
      for (const row of changed) parts.push(line(row, "~"));
      for (const row of deleted) parts.push(line(row, "−"));
      if (fresh.total > 0) {
        parts.push(html`<p class="meta">New files · ${fresh.total}</p>`);
        for (const row of fresh.rows) {
          parts.push(
            row.collapsed
              ? html`<p class="row mono">+ ${shownName(row.label)} <span class="meta">collapsed names — ${plural(row.count, "file", "files")}</span></p>`
              : html`<p class="row mono">+ ${shownName(row.label)}</p>`,
          );
        }
        if (fresh.renderedFiles < fresh.total) {
          parts.push(html`<p class="meta">…and ${fresh.total - fresh.renderedFiles} more (${fresh.total} new files total)</p>`);
        }
      }
      if (unchecked.length > 0) {
        parts.push(html`<p class="meta">Not verified this look — absence above does not mean unchanged:</p>`);
        for (const row of unchecked) parts.push(line(row, "?"));
      }
      if (seen.partial !== null) parts.push(html`<p class="meta">${seen.partial}</p>`);
      let fragment = joinHtml(parts, "\n");
      if (Buffer.byteLength(htmlString(fragment)) > PEEK_FRAGMENT_BYTES) {
        // The byte cap is enforced AFTER escaping (finding 32): an oversize
        // rendering is replaced whole by its exact counts.
        fragment = html`<p class="meta">Best-effort look at ${stamp} UTC</p><p class="row">${changed.length} changed · ${deleted.length} deleted · ${fresh.total} new · ${unchecked.length} unverified — too much to render live; the final diff will hold the detail</p>`;
      }
      const bytes = Buffer.byteLength(htmlString(fragment));
      peekCache.set(key, { fragment, bytes, at: Date.now() });
      runtime.peekCacheBytes += bytes;
      peekEvict();
      return fragment;
    })();
    peekInFlight.set(flightKey, work);
    try {
      return { status: 200, body: (await work) };
    } finally {
      peekInFlight.delete(flightKey);
      const left = (peekBySession.get(sessionKey) ?? 1) - 1;
      if (left <= 0) peekBySession.delete(sessionKey);
      else peekBySession.set(sessionKey, left);
    }
  }

  // ---- mutations -----------------------------------------------------------

  function taskMutation(
    response: ServerResponse,
    who: Who,
    taskId: string,
    verb: string,
    posted: URLSearchParams,
    now: Date,
    /** Read only to shape an answer in place (answersInPlace), after the act's proofs. */
    request: IncomingMessage | null = null,
  ): void {
    const ref = store.lookupRef(taskId);
    if (ref === null || store.getTask(taskId) === null) {
      return refuse(response, who, 404, "no such task", "/");
    }
    if (!visible(ref.repo)) {
      return refuse(response, who, 404, "no such task", "/");
    }

    switch (verb) {
      case "steer": {
        const body = readForm(posted, CONSOLE_FORMS.taskSteer);
        const note = body.get("note") ?? "";
        if (scanForSecrets(note).length || secretCommand(note)?.extra) {
          if (who.via !== "cookie") return refuse(response, who, 403, SECRET_NOTE_REFUSAL);
          if (request?.headers.accept === "application/json") return answerActInPlace(response, "refused", SECRET_NOTE_REFUSAL, 400);
          return taskScreen(response, who, taskId, SECRET_NOTE_REFUSAL, 400);
        }
        // Steering is a browser session's act, explicitly (arc 1 v2 §3):
        // identify() accepts bearer credentials generically, and those are
        // for machines — a person watching steers, cookie + CSRF only.
        if (who.via !== "cookie") {
          return refuse(response, who, 403, "steering is a browser session's act");
        }
        // The same gates as a pause or a stop (the route's act scope already refuses a viewer; this says why).
        if (who.role !== "approver") return taskScreen(response, who, taskId, "your login can watch — sending an agent a note is an approver's act", 403);
        if (store.isDemo()) return taskScreen(response, who, taskId, "the demo authorizes nothing", 403);
        // From the Agents view, the note is for the exact run on screen (live-conversation.md §6): filed only while that
        // run is still the task's live build, once per draft key. Nothing is filed on a refusal; the view keeps the draft.
        // An unsent note from an attempt that ended, sent on to the task's next attempt from that agent's page: filed
        // task-level, back to the same agent with its draft key so only a confirmed send clears the draft.
        if (body.has("after")) {
          const afterRaw = body.get("after") ?? "";
          const keyRaw = body.get("key") ?? "";
          const ended = /^[1-9][0-9]{0,14}$/.test(afterRaw) ? store.getRun(Number(afterRaw)) : null;
          const afterBack = body.get("return");
          const afterFlow = returnedFlow(afterBack);
          if (ended === null || ended.taskRef !== ref.id || !/^[A-Za-z0-9-]{8,64}$/.test(keyRaw) || body.has("run") || (afterBack !== null && afterBack !== "task" && afterFlow === null)) {
            return taskScreen(response, who, taskId, "that note did not say which agent it came from, so nothing was sent", 400);
          }
          // The same receipt as a send to that run: a draft already filed while it ran comes back as sent, not twice.
          const filed = typedSteer(store, who, () => store.fileSteerNoteForRun(taskId, verifiedAuthor(who.name), body.get("note") ?? "", now, { run: ended.id, key: keyRaw, onward: true }), now, body.get("note"));
          // From the task page or a flow card: back there with the draft's key (only that draft clears), or the refusal in words.
          if (afterBack !== null) {
            if (filed.ok) return redirect(response, afterFlow !== null ? `/flows/${afterFlow.flow}?card=${afterFlow.card}&sent=${keyRaw}` : `${taskHref(taskId)}?sent=${keyRaw}#steering`);
            return taskScreen(response, who, taskId, filed.reason === "task-finished" ? "this task is finished, so there's no next attempt to send it to" : filed.reason === "key-reused" ? "that form was already used — reload and send it again" : "that note will not store", 409);
          }
          if (filed.ok) return redirect(response, `/agents?run=${ended.id}&said=steered-next&sent=${keyRaw}`);
          return redirect(response, `/agents?run=${ended.id}&said=${filed.reason === "task-finished" ? "steer-next-finished" : filed.reason === "key-reused" ? "steer-stale" : "steer-invalid"}`);
        }
        // A form that asks for a run but names none properly is refused — never quietly filed unbound.
        if (body.get("return") === "agents" || body.get("return") === "task" || returnedFlow(body.get("return")) !== null || body.has("run") || body.has("key")) {
          const runRaw = body.get("run") ?? "";
          const keyRaw = body.get("key") ?? "";
          const flowBack = returnedFlow(body.get("return"));
          const from = flowBack !== null ? "task" : body.get("return");
          if ((from !== "agents" && from !== "task") || !/^[1-9][0-9]{0,14}$/.test(runRaw) || !/^[A-Za-z0-9-]{8,64}$/.test(keyRaw)) {
            return taskScreen(response, who, taskId, "that note did not say which agent it is for, so nothing was sent", 400);
          }
          const shown = store.getRun(Number(runRaw));
          if (shown === null || shown.taskRef !== ref.id) return taskScreen(response, who, taskId, "that run is not part of this task", 404);
          // An attempt that takes no notes (a planner, a scout, a reviewer, one repairing its handoff) is never filed one:
          // it would never read it (cockpit §4).
          const capability = steerCapabilityOf(store, shown.id, now);
          if (capability !== null && capability.send === null) {
            return from === "agents" ? redirect(response, `/agents?run=${shown.id}&said=steer-no-notes`) : taskScreen(response, who, taskId, capability.words, 409);
          }
          const bound = typedSteer(store, who, () => store.fileSteerNoteForRun(taskId, verifiedAuthor(who.name), body.get("note") ?? "", now, { run: shown.id, key: keyRaw }), now, body.get("note"));
          // From the task page: back to its steering card, or the refusal in words (the page keeps nothing to restore).
          if (from === "task") {
            // Back where it was written (the task page, or a flow card's task), with its draft's key: only that draft clears.
            if (bound.ok) return redirect(response, flowBack !== null ? `/flows/${flowBack.flow}?card=${flowBack.card}&sent=${keyRaw}` : `${taskHref(taskId)}?sent=${keyRaw}#steering`);
            return taskScreen(response, who, taskId, bound.reason === "attempt-ended" || bound.reason === "task-finished" ? "that attempt ended before your note, so nothing was sent — reload and send it to the current one"
              : bound.reason === "invalid-note" ? "that note will not store" : "that form was already used — reload and send it again", 409);
          }
          // The draft's own key comes back: only that draft is cleared from the box.
          if (bound.ok && request?.headers.accept === "application/json") return respond(response, 200, "application/json", JSON.stringify({ ok: true }));
          if (bound.ok) return redirect(response, `/agents?run=${shown.id}&said=steered&sent=${keyRaw}`);
          if (bound.reason === "attempt-ended" || bound.reason === "task-finished") return redirect(response, `/agents?run=${shown.id}&said=steer-ended`);
          if (bound.reason === "invalid-note") return redirect(response, `/agents?run=${shown.id}&said=steer-invalid`);
          return redirect(response, `/agents?run=${shown.id}&said=steer-stale`);
        }
        // The session IS the verified principal here — cookie + CSRF proved it.
        const filed = typedSteer(store, who, () => store.fileSteerNote(taskId, verifiedAuthor(who.name), body.get("note") ?? "", now), now, body.get("note"));
        if (!filed.ok) {
          const said =
            filed.reason === "task-finished"
              ? "this task is finished — a note has no next attempt to reach"
              : filed.reason === "invalid-note"
                ? (filed.problem ?? "that note will not store")
                : "no such task";
          return taskScreen(response, who, taskId, said, 400);
        }
        return redirect(response, taskHref(taskId));
      }
      case "reply": {
        const body = readForm(posted, CONSOLE_FORMS.taskReply);
        // A reply is steering, so it is a browser session's act too.
        if (who.via !== "cookie") return refuse(response, who, 403, "replying to an agent is a browser session's act");
        // The same gates as a pause: the route's act scope already refuses a viewer; these say why, and the demo answers nothing.
        if (who.role !== "approver") return taskScreen(response, who, taskId, "your login can watch — replying to an agent is an approver's act", 403);
        if (store.isDemo()) return taskScreen(response, who, taskId, "the demo authorizes nothing", 403);
        const id = Number(body.get("question") ?? "");
        const asked = Number.isSafeInteger(id) && id > 0 ? agentQuestion(store, id) : null;
        if (asked === null || asked.taskRef !== ref.id) return taskScreen(response, who, taskId, "that question is not on this task", 404);
        const answered = store.transact(() => {
          if (body.has("shown")) {
            const open = taskQuestion(store, ref.id, ref.repo, asked.run);
            if (!open || open.id !== id || open.closed || open.digest !== body.get("shown") || !store.accountCanAccess(who.name, ref.repo))
              return { ok: false, reason: "stale" } as const;
          }
          return answerAgentQuestion(store, { question: id, answer: body.get("answer") ?? "", author: who.name, at: now,
            // Only the answer is the person's; the note around it names the agent's question, which is the agent's words.
            file: (task, note) => typedSteer(store, who, () => store.fileSteerNote(task, verifiedAuthor(who.name), note, now), now, body.get("answer"), asked.question) });
        });
        if (body.has("shown") && !answered.ok) return taskScreen(response, who, taskId,
          answered.reason === "invalid-answer" ? "Shorten your answer and try again." : changedRequest, 409);
        if (request?.headers.accept === "application/json" && body.has("shown"))
          return respond(response, 200, "application/json", JSON.stringify({ ok: true }));
        const said = answered.ok ? "replied" : answered.reason === "invalid-answer" || answered.reason === "not-saved" ? "reply-invalid" : answered.reason === "closed" ? "reply-closed" : "reply-stale";
        return redirect(response, `/agents?run=${asked.run}&said=${said}`);
      }
      case "hold": {
        const body = readForm(posted, CONSOLE_FORMS.taskHold);
        const reason = (body.get("reason") ?? "").trim() || "held from the console";
        if (reason.length > 200 || hasForbiddenControls(reason)) {
          return taskScreen(response, who, taskId, "that reason will not render, so it will not store", 400);
        }
        // Operator-owned only, always: the form supplies a reason, never an
        // owner. Decision, incident, and backoff holds are not reachable
        // from here, whatever a request claims.
        store.hold(ref.id, reason, null, now);
        return redirect(response, taskHref(taskId));
      }
      case "block": {
        const body = readForm(posted, CONSOLE_FORMS.taskBlock);
        // Chains are scheduling, not authority (chains-and-next review,
        // finding 2): the edge decides WHEN the ready set admits the task;
        // approval still decides WHAT may build. Both ends are re-proved
        // here — existence and ceiling — and the
        // cycle refusal comes from the store's own closure check.
        const on = (body.get("on") ?? "").trim();
        const blocker = on === "" ? null : store.getTask(on);
        const blockerRef = on === "" ? null : store.lookupRef(on);
        if (blocker === null || blockerRef === null || !visible(blockerRef.repo)) {
          return taskScreen(response, who, taskId, "that task to wait for does not exist here", 404);
        }
        const added = store.addEdge(taskId, on);
        if (!added.ok) {
          return taskScreen(response, who, taskId, `could not make ${taskId} wait for ${on} — ${added.reason}`, 409);
        }
        return redirect(response, taskHref(taskId));
      }
      case "unblock": {
        const body = readForm(posted, CONSOLE_FORMS.taskBlock);
        const on = (body.get("on") ?? "").trim();
        const removed = store.transact(() => store.isInstanceOperator(who.name) && visible(store.lookupRef(on)?.repo ?? null)
          ? store.removeEdge(taskId, on) : { ok: false, reason: "not allowed" });
        if (!removed.ok) {
          return taskScreen(response, who, taskId, `${taskId} was not waiting on ${on}`, 409);
        }
        return redirect(response, taskHref(taskId));
      }
      case "repair-dependency": {
        const body = readForm(posted, CONSOLE_FORMS.taskRepairDependency);
        const blocker = (body.get("blocker") ?? "").trim();
        const operation = (body.get("operation") ?? "").trim();
        if (body.has("shown")) {
          if (who.via !== "cookie" || who.authority === "local-owner" || store.isDemo() || operation !== "unlink" ||
              !applyRecovery(store, taskId, who.name, now, "unlink", body.get("shown")!, visible, blocker))
            return taskScreen(response, who, taskId, changedRequest, 409);
          return redirect(response, taskHref(taskId));
        }
        const blockerTask = blocker === "" || !store.blockers(taskId).includes(blocker) ? null : store.getTask(blocker);
        if (blockerTask === null || (blockerTask.state !== "failed" && blockerTask.state !== "cancelled")) {
          return taskScreen(response, who, taskId, "what this task waits for changed — refresh the page and choose again", 409);
        }
        if (operation === "retry") {
          const blockerRef = store.lookupRef(blocker);
          if (blockerTask.state !== "failed" || blockerRef === null || !visible(blockerRef.repo)) {
            return taskScreen(response, who, taskId, "that failed task cannot be tried again here — wait for a different task or continue without it", 409);
          }
          const retried = store.requeueTask(blocker, who.name, now);
          if (!retried.ok) return taskScreen(response, who, taskId, `that task could not be queued again — ${retried.reason}`, 409);
          return redirect(response, taskHref(taskId));
        }
        if (operation === "unlink") {
          const removed = store.transact(() => store.isInstanceOperator(who.name) && visible(store.lookupRef(blocker)?.repo ?? null)
            ? store.removeEdge(taskId, blocker) : { ok: false, reason: "not allowed" });
          if (!removed.ok) return taskScreen(response, who, taskId, "what this task waits for changed — refresh the page and choose again", 409);
          return redirect(response, taskHref(taskId));
        }
        if (operation === "replace") {
          const replacement = (body.get("replacement") ?? "").trim();
          const replacementTask = replacement === "" ? null : store.getTask(replacement);
          const replacementRef = replacement === "" ? null : store.lookupRef(replacement);
          if (
            replacementTask === null ||
            replacementRef === null ||
            !visible(replacementRef.repo) ||
            (replacementTask.state !== "queued" && replacementTask.state !== "running")
          ) {
            return taskScreen(response, who, taskId, "choose another unfinished task from a project you can manage", 409);
          }
          const replaced = store.transact(() => store.isInstanceOperator(who.name) && visible(store.lookupRef(blocker)?.repo ?? null)
            ? store.replaceEdge(taskId, blocker, replacement) : { ok: false, reason: "not allowed" });
          if (!replaced.ok) return taskScreen(response, who, taskId, `this task could not wait for the selected work — ${replaced.reason}`, 409);
          return redirect(response, taskHref(taskId));
        }
        return taskScreen(response, who, taskId, "choose whether to try that task again, wait for a different task, or continue without it", 400);
      }
      case "next": {
        const body = readForm(posted, CONSOLE_FORMS.taskNext);
        if (body.get("undo") !== null) {
          const cleared = store.clearTaskPriority(taskId);
          if (!cleared.ok) return taskScreen(response, who, taskId, "this task could not be put back in filing order", 409);
          return redirect(response, taskHref(taskId));
        }
        const moved = store.moveTaskNext(taskId, now);
        if (!moved.ok) {
          const said =
            moved.reason === "not-queued"
              ? "only queued work can move up — this task is not waiting in the queue"
              : moved.reason === "claimed"
                ? "this task is being built right now — it needs no place in line"
                : "the queue rank could not be raised";
          return taskScreen(response, who, taskId, said, 409);
        }
        return redirect(response, taskHref(taskId));
      }
      case "reopen": {
        const body = readForm(posted, CONSOLE_FORMS.taskReopen);
        // Authenticated like every approving act: the session alone may
        // read; resuming external work takes the password, typed again.
        const token = (body.get("token") ?? "").trim();
        const authenticated = token !== "" ? authenticateApprover(who, token) : null;
        if (authenticated === null || !authenticated.ok) {
          return taskScreen(response, who, taskId, "reopening takes your password, typed again", 403);
        }
        const reopened = store.reopenMirror(taskId, who.name, now);
        if (!reopened.ok) {
          const said: Record<string, string> = {
            "unknown-task": "this task is not external work",
            "not-latched": "the tracker never closed this — there is nothing to reopen",
            "not-seen-open": "the tracker has not been seen open again since the close — reopen it there first; the next sync notices",
            claimed: "this task is being built right now",
            held: "a hold stands — lift it first",
            "question-open": "an unanswered question stands — answer or close it first",
            "incident-open": "an unresolved incident stands — resolve it first",
            "bad-state": "this task is not in a state reopen can take",
          };
          return taskScreen(response, who, taskId, said[reopened.reason] ?? "the task could not be reopened", 409);
        }
        return redirect(response, taskHref(taskId));
      }
      case "unhold": {
        // A terminal client's Resume names the hold it showed: released only while that exact hold stands (proved in
        // the release's own transaction). A browser's form names none and releases as before.
        const body = readForm(posted, CONSOLE_FORMS.taskUnhold);
        const shown = body.get("hold");
        if (body.has("shown")) {
          const released = store.transact(() => {
            const hold = phoneHold(store, ref.id, ref.repo, now);
            return who.via === "cookie" && who.role === "approver" && store.accountCanAccess(who.name, ref.repo) &&
              store.getTask(taskId)?.state !== "cancelled" && hold && String(hold.offer.id) === shown &&
              hold.offer.digest === body.get("shown") && store.unhold(ref.id, {}, now, hold);
          });
          if (!released) return taskScreen(response, who, taskId, changedRequest, 409);
          return redirect(response, taskHref(taskId));
        }
        if (shown !== null && !/^[1-9][0-9]{0,15}$/.test(shown)) return taskScreen(response, who, taskId, "not resumed: name the hold that was shown", 400);
        const ended = store.getTask(taskId)?.state;
        if (ended === "cancelled") return taskScreen(response, who, taskId, "This task was cancelled, so there is nothing to resume.", 409);
        const released = store.unhold(ref.id, {}, now, shown === null ? undefined : Number(shown));
        if ((shown !== null || ended === "done") && !released) return taskScreen(response, who, taskId, "This task's hold changed since it was shown — look again before resuming.", 409);
        return redirect(response, taskHref(taskId));
      }
      case "stop-carrying": {
        // One click, any active approver (release-once.md): later commits of this release ask again. Only ever stricter.
        const found = releaseAuthorityOfTask(store, taskId);
        if (found === null) return taskScreen(response, who, taskId, "This task isn't part of a release.", 409);
        const stopped = revokeRelease(store, found.authority.id, who.name, now);
        if (!stopped.ok) return taskScreen(response, who, taskId, stopped.why, 409);
        return redirect(response, `${taskHref(taskId)}#release`);
      }
      case "requeue": {
        const body = readForm(posted, CONSOLE_FORMS.taskRequeue);
        if (body.has("shown") && body.has("step")) return taskScreen(response, who, taskId, TASK_CHANGED_SINCE, 409);
        const guarded = <T>(run: () => T) => !body.has("step") ? run() : store.transact(() =>
          stepMatches(store, now, who.name, body.get("step"), "task.requeue", { task: taskId, run: Number(body.get("run")), digest: body.get("digest") ?? "" }) ? run() : null);
        if (body.has("shown")) {
          if (who.via === "cookie" && who.authority === "local-owner")
            return taskScreen(response, who, taskId, "Sign in with your password to do this.", 403);
          try {
            const retry = who.via === "cookie" && !store.isDemo()
              ? applyRecovery(store, taskId, who.name, now, "retry", body.get("shown")!, visible) : null;
            if (!retry || retry.problem) return taskScreen(response, who, taskId, retry?.problem ?? changedRequest, 409);
          } catch (error) {
            if (error instanceof EngineError && error.code === "stale_task") return taskScreen(response, who, taskId, changedRequest, 409);
            throw error;
          }
          return redirect(response, taskHref(taskId));
        }
        // Retry may carry a note for the next attempt: the same steering note, checked before anything changes. What the page
        // suggested (`context`) rides ahead of what the person typed (`note`); only the typed part is ever theirs to quote.
        const typedNote = (body.get("note") ?? "").trim();
        const note = withContext(body.get("context"), typedNote);
        if (note !== "" && who.via !== "cookie") return refuse(response, who, 403, "steering is a browser session's act");
        if (note !== "" && !validateNote(note).ok) return taskScreen(response, who, taskId, "that note will not store, so nothing was retried", 400);
        // Local-owner slice 3: the laptop's local owner retries its own approved build on its own road, bound to the
        // build and plan the page read. The same request again files no second note.
        let replayed = false;
        // A requeue with nothing to bind to while an incident stands: the way on, said, never "this task changed".
        const blocked = requeueBlockedWords(store, taskId, body.get("run"), body.get("digest"), who.via === "cookie" && who.authority === "local-owner");
        if (blocked !== null) return taskScreen(response, who, taskId, blocked, 409);
        if (who.via === "cookie" && who.authority === "local-owner") {
          const retried = guarded(() => localOwnerRetry(store, taskId, body.get("run"), body.get("digest"), now));
          if (!retried) return taskScreen(response, who, taskId, TASK_CHANGED_SINCE, 409);
          if (!retried.ok) return taskScreen(response, who, taskId, retried.message, retried.status);
          replayed = retried.replayed;
        } else {
          // The build and plan the page showed, when it sent them: proved inside the requeue's own transaction for every
          // caller, so a Retry pressed on a page that went stale never runs what the person didn't see.
          const sentRun = body.get("run") ?? null, sentDigest = body.get("digest") ?? null;
          let pins: { run: number; digest: string } | undefined;
          if (sentRun !== null || sentDigest !== null) {
            if (sentRun === null || !/^[1-9][0-9]{0,14}$/.test(sentRun) || sentDigest === null || !/^[a-f0-9]{32}$/.test(sentDigest)) return taskScreen(response, who, taskId, TASK_CHANGED_SINCE, 409);
            pins = { run: Number(sentRun), digest: sentDigest };
          }
          const requeued = guarded(() => store.requeueTask(taskId, who.name, now, undefined,
            pins && body.has("step") && store.lookupRef(taskId)?.deliverable === "report" ? { ...pins, workflowReport: true } : pins));
          if (!requeued) return taskScreen(response, who, taskId, TASK_CHANGED_SINCE, 409);
          if (!requeued.ok) {
            return taskScreen(response, who, taskId, requeued.reason === "stale" ? TASK_CHANGED_SINCE : `not requeued: ${requeued.reason}`, 409);
          }
        }
        if (note !== "" && !replayed) {
          const filed = typedSteer(store, who, () => store.fileSteerNote(taskId, verifiedAuthor(who.name), note, now), now, typedNote);
          if (!filed.ok) return taskScreen(response, who, taskId, "Retried. The note wasn't saved; add it under Steering.", 409);
        }
        if (answersInPlace(request)) return answerActInPlace(response, "done", "Retried.", 200);
        // Allow-listed return only — never an arbitrary URL from the form.
        return redirect(response, body.get("return") === "inbox" || body.get("return") === "next" ? "/" : taskHref(taskId));
      }
      case "follow-up": {
        const body = readForm(posted, CONSOLE_FORMS.taskFollowUp);
        // A scout's proposed follow-up, filed by the operator's tap (mate
        // arc §10): the ONE filing door, this task's repository, the scope
        // text stamped as the scout's — mode coverage never seals it.
        const indexRaw = body.get("index") ?? "";
        if (!/^[0-9]{1,2}$/.test(indexRaw)) return taskScreen(response, who, taskId, "which follow-up?", 400);
        const view = readVerifiedReport(store, evidenceRoot, ref.id);
        if (view === null || !view.ok) return taskScreen(response, who, taskId, "this task has no report to file from", 409);
        const followUp = view.report.followUps[Number(indexRaw)];
        if (followUp === undefined) return taskScreen(response, who, taskId, "the report proposes no such follow-up", 409);
        if (ref.repo === null) return taskScreen(response, who, taskId, "this task has no repository — file the follow-up by hand", 409);
        if (!visible(ref.repo)) return taskScreen(response, who, taskId, "that repository is outside what this server shows", 403);
        // Idempotent by construction (v4 review, finding 10): the filing's
        // id is derived from the source task, the report's run, and the
        // follow-up's place — a retried POST lands on the task the first
        // one filed instead of minting a twin.
        const followUpId = `${taskId.slice(0, 40)}-r${view.run}-f${Number(indexRaw) + 1}`;
        if (store.getTask(followUpId) !== null) return redirect(response, taskHref(followUpId));
        const repo = ref.repo;
        const filed = store.transact(() => {
          const made = fileTaskProposal(
            store,
            {
              id: followUpId,
              title: followUp.title,
              repo,
              goal: followUp.goal,
              // v39: the scout's report format does not yet draft a rubric
              // per follow-up — a placeholder names the operator's own
              // review as the outstanding work, the same posture a
              // coordinator's bare intent takes.
              acceptance: PLACEHOLDER_RUBRIC,
              filedVia: "console", filedBy: { name: who.name, kind: "person" as const },
              proposedVia: "scout",
              ...(unscopedMode ? {} : { admittedRepos: admissionList() ?? [] }),
            },
            now,
          );
          if (made.ok) carryTaskSource(store, taskId, made.id, now);
          return made;
        });
        if (!filed.ok) {
          if (filed.reason === "duplicate") return redirect(response, taskHref(followUpId));
          return taskScreen(response, who, taskId, `not filed: ${filed.message}`, filed.reason === "backlog-full" ? 429 : 400);
        }
        return redirect(response, taskHref(filed.id));
      }
      case "plan": {
        const planForm = readForm(posted, CONSOLE_FORMS.taskPlan);
        // Plan again (the stranger test, round 10): the planner tries again after a planning incident, bound to the
        // incident and the planning source the page read. The local owner's road is its own (request-plan's limits, a
        // pre-authorization withdrawn); a password session's arms nothing new and proves the same facts.
        if (planForm.get("incident") !== null) {
          const again = who.via === "cookie" && who.authority === "local-owner"
            ? localOwnerPlanAgain(store, taskId, planForm.get("incident"), planForm.get("source"), now)
            : personPlanAgain(store, taskId, who.name, planForm.get("incident"), planForm.get("source"), now);
          return again.ok ? redirect(response, taskHref(taskId)) : taskScreen(response, who, taskId, again.message, again.status);
        }
        // Plan it differently (web decision card): a note on an unapproved, drafted, unclaimed task files a steer note
        // and restarts planning, mirroring companion/work.ts task.replan. Nothing authorizes the new plan.
        const replanNote = planForm.get("note");
        if (replanNote !== null) {
          if (who.via !== "cookie") return refuse(response, who, 403, "asking for a new plan with a note is a browser session's act");
          if (who.role !== "approver") return taskScreen(response, who, taskId, "your login can watch — asking for a new plan is an approver's act", 403);
          if (store.isDemo()) return taskScreen(response, who, taskId, "the demo authorizes nothing", 403);
          // The draft the card showed (its approval-form digest), checked against the current draft inside the transaction.
          const replanned = replanTaskWithNote(store, who, taskId, replanNote, now, planForm.get("digest"), evidenceRoot);
          if (!replanned.ok) return taskScreen(response, who, taskId, replanned.message, replanned.status);
          return redirect(response, taskHref(taskId));
        }
        // Local-owner slice 2: the laptop's local owner asks on its own road, bound to the planning source it read.
        if (who.via === "cookie" && who.authority === "local-owner") {
          const asked = localOwnerPlan(store, taskId, planForm.get("source"), now, evidenceRoot);
          return asked.ok ? redirect(response, taskHref(taskId)) : taskScreen(response, who, taskId, asked.message, asked.status);
        }
        // The operator's explicit ask, refused transactionally when the
        // moment has passed — approved scope, live claim, or a plan
        // already under way (Codex planning review's requestPlan guard).
        const asked = requestPlanOrRecover(store, evidenceRoot, ref.id, now);
        if (!asked.ok) {
          return taskScreen(response, who, taskId, `not planned: ${asked.reason}`, 409);
        }
        // Only a full session: a local owner never pre-authorizes (plan-auto.ts refuses it there too).
        if (!("restarted" in asked) && who.via === "cookie" && who.authority === "full") authorizePlanUnderMode(store, taskId, who.name, now);
        return redirect(response, taskHref(taskId));
      }
      case "plan-edit": {
        const body = readForm(posted, CONSOLE_FORMS.taskPlanEdit);
        if (who.via !== "cookie") {
          return refuse(response, who, 403, "editing a plan is a browser session's act");
        }
        const scope = store.getScope(taskId);
        const { current, document: saved } = currentDocument(store, evidenceRoot, ref.id);
        if (ref.plan !== "drafted" || scope === null || !current || !saved) {
          return taskScreen(response, who, taskId, "there is no editable plan on this task", 409);
        }
        if (approvalOf(scope).approved) {
          return taskScreen(response, who, taskId, "this plan is already approved and locked — file a revision instead", 409);
        }
        if (store.hasLiveClaim(ref.id, now)) {
          return taskScreen(response, who, taskId, "this task is running — its plan cannot change underneath the agent", 409);
        }
        if ((body.get("saw-plan") ?? "") !== current.sha256) {
          return taskScreen(response, who, taskId, "the plan changed while this editor was open — read the latest version and try again", 409);
        }
        const document = (body.get("plan-document") ?? "").replace(/\r\n?/g, "\n").trim();
        const parsed = parseExecutionPlanDocument(document);
        if (!parsed.ok) {
          return taskScreen(response, who, taskId, `plan not saved: ${parsed.problems.map(one => one.message).join("; ")}`, 400);
        }
        const proof = parsed.document.proof.join("\n");
        const missing = scope.acceptance.filter(criterion => {
          const id = criterion.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          return !new RegExp(`(^|[^A-Za-z0-9_-])${id}([^A-Za-z0-9_-]|$)`).test(proof);
        });
        if (missing.length > 0) {
          return taskScreen(response, who, taskId, `plan not saved: Proof must name ${missing.map(one => one.id).join(", ")}`, 400);
        }
        if (document === saved.trim()) return redirect(response, taskHref(taskId));
        const content = Buffer.from(`${document}\n`, "utf8");
        if (content.length > TEXT_LIMITS.planDocumentBytes) {
          return taskScreen(response, who, taskId, `plan not saved: it is over ${TEXT_LIMITS.planDocumentBytes} bytes`, 400);
        }
        try {
          const name = `plan-edit-${randomUUID().replace(/-/g, "")}.md`;
          const key = writeEvidenceFile(evidenceRoot, current.run, name, content);
          const updated = store.transact(() => {
            const live = currentDocument(store, evidenceRoot, ref.id);
            if (live.missing || live.current?.id !== current.id || store.refForId(ref.id)?.plan !== "drafted" ||
                store.hasLiveClaim(ref.id, now) || store.scopeSealed(taskId) || store.getScope(taskId)?.digest !== scope.digest) return false;
            const artifact = store.saveArtifact({
              run: current.run, kind: "plan", key, bytesOriginal: content.length, bytesStored: content.length, truncated: false,
              sha256: createHash("sha256").update(content).digest("hex"), capture: `operator edit by ${who.name} (verified session)`,
            }, now);
            if (live.revision) store.insertPlanRevision({
              taskRef: ref.id, revision: store.nextPlanRevisionNumber(ref.id), artifact, parentHash: current.sha256,
              reason: "Edited before approval", evidenceLink: null, author: who.name, originRun: current.run, kind: "operator-edit",
              authorityKind: "plan-only", authorityDigest: live.revision.authorityDigest, changedFields: [], status: "applied",
            }, now);
            return true;
          });
          if (!updated) return taskScreen(response, who, taskId, "The plan changed. Open it again.", 409);
        } catch {
          return taskScreen(response, who, taskId, "the plan could not be saved safely — nothing changed", 500);
        }
        return redirect(response, taskHref(taskId));
      }
      case "accept-revision":
      case "reject-revision": {
        const body = readForm(posted, CONSOLE_FORMS.taskRevision);
        // Adaptive execution plans (v44): resolving a revision the builder
        // filed while its authority snapshot no longer matched the run it
        // started under — the ONLY road a 'blocked' plan_revision reaches,
        // since a plan-only proposal auto-applies without ever pausing here.
        if (who.via !== "cookie") {
          return refuse(response, who, 403, "resolving a plan revision is a browser session's act");
        }
        const revisionId = Number(body.get("revision-id") ?? "");
        const revision = Number.isFinite(revisionId) ? store.getPlanRevision(revisionId) : null;
        if (revision === null || revision.taskRef !== ref.id || revision.status !== "blocked") {
          return taskScreen(response, who, taskId, "that plan revision is no longer waiting on a decision — refresh and try again", 409);
        }
        const outcome = verb === "accept-revision" ? "applied" : "rejected";
        if (outcome === "applied") {
          // Accepting a revision that changed signed scope or publication
          // authority takes the password ceremony again — the same act
          // that would be required to approve that authority from scratch.
          const token = (body.get("token") ?? "").trim();
          if (!authenticateApprover(who, token).ok) {
            return taskScreen(response, who, taskId, "accepting this revision takes your password, typed again", 403);
          }
        }
        const resolved = store.resolvePlanRevision(revision.id, outcome, who.name, now);
        if (!resolved) {
          return taskScreen(response, who, taskId, "that plan revision is no longer waiting on a decision — refresh and try again", 409);
        }
        store.releaseOwnedHold("revision", String(revision.id));
        return redirect(response, taskHref(taskId));
      }
      case "cancel": {
        const body = readForm(posted, CONSOLE_FORMS.taskCancel);
        const reason = body.get("reason") ?? undefined;
        // A terminal client's confirm names what it showed (the state and the latest build, "none" for no build):
        // proved in the cancel's own transaction, so a task that moved on since is never cancelled unseen.
        const seenState = body.get("state"), seenRun = body.get("run");
        if ((seenState === null) !== (seenRun === null) || (seenRun !== null && !/^(?:none|[1-9][0-9]{0,15})$/.test(seenRun))) {
          return taskScreen(response, who, taskId, "not cancelled: name both the state and the build that were shown", 400);
        }
        // A browser or terminal session's confirm must name them (its form always does); the CLI and act tokens send
        // none today and keep the cancel as it was.
        if (who.via === "cookie" && seenState === null) return taskScreen(response, who, taskId, "not cancelled: name both the state and the build that were shown", 400);
        const seen = seenState === null || seenRun === null ? undefined : { state: seenState, run: seenRun === "none" ? null : Number(seenRun) };
        const cancelled = withActor({ account: who.name, lead: false }, () => store.cancelTask(taskId, now, reason, seen));
        if (!cancelled.ok && cancelled.reason === "changed") {
          return taskScreen(response, who, taskId, "This task changed since it was shown — look again before cancelling.", 409);
        }
        if (!cancelled.ok) {
          if (cancelled.reason === "reason-required" || cancelled.reason === "bad-reason") {
            return taskScreen(response, who, taskId,
              cancelled.reason === "reason-required"
                ? "Enter a reason for cancelling this coordinator filing."
                : "Use at most 500 plain characters, without hidden or control characters.",
              400, undefined, reason ?? "");
          }
          const words = cancelled.reason === "claimed" ? "This task is running right now. Stop it first, then cancel it."
            : cancelled.reason === "already-terminal" ? "This task has already ended."
            : `not cancelled: ${cancelled.reason}`;
          return taskScreen(response, who, taskId, words, 409);
        }
        return redirect(response, taskHref(taskId));
      }
      case "place": {
        const body = readForm(posted, CONSOLE_FORMS.taskPlace);
        if (who.via !== "cookie" || who.authority === "local-owner" || store.isDemo() ||
            !placeUnassigned(store, taskId, who.name, now, runtime, body.get("shown") ?? "", body.get("project") ?? ""))
          return taskScreen(response, who, taskId, changedRequest, 409);
        return redirect(response, taskHref(taskId));
      }
      case "route": {
        const body = readForm(posted, CONSOLE_FORMS.taskRoute);
        if (body.has("shown")) {
          const failure = saveRecoveryBuilder(store, who, taskId, body, visible, now);
          if (failure) return taskScreen(response, who, taskId, failure.message, failure.status);
          return redirect(response, taskHref(taskId));
        }
        // The Mac app's Change Models for the laptop's local owner (docs/plans/mac-change-models.md): only a planner or
        // builder pick, on its own road; the writer proves everything in one transaction. A password session's edit below
        // is unchanged.
        if (who.via === "cookie" && who.authority === "local-owner") {
          const changed = localOwnerRoute(store, taskId, body, now);
          if (!changed.ok) return taskScreen(response, who, taskId, changed.message, changed.status);
          const back = body.get("return") === "chat" ? taskChatHref(taskId) : taskHref(taskId);
          return redirect(response, body.get("return") === "chat" ? chatReturnWithSaid(back, changed.words) : `${chatReturnWithSaid(back, changed.words)}#agents`);
        }
        // THE AGENTS EDIT (v47): an approver's session sets the size,
        // overrides one role to an exact agent, or clears an override — ONE
        // authenticated transaction in the store that CAS-checks the scope
        // digest the form rendered (empty = "I saw no scope"), records the
        // change under this name, reconciles the planner pin, re-files the
        // scope so a sealed route goes visibly stale, and re-requests a
        // drafted plan when the planner changed. The viewer gate above
        // already refused a watcher; a live claim refuses
        // inside the transaction.
        const sizeGiven = body.get("size");
        const riskyGiven = body.getAll("risky");
        const phaseGiven = body.get("phase");
        const clearGiven = body.get("clear-phase");
        // The agent arrives as the form's `provider|model` choice (v48) or,
        // for older clients, as separate fields — either way it must be one
        // of the CONFIGURED, role-valid choices right now: the form offers
        // nothing else, and the server believes nothing else.
        const agentGiven = (body.get("agent") ?? "").trim();
        const providerGiven = agentGiven === "" ? body.get("provider") : agentGiven.slice(0, agentGiven.indexOf("|") === -1 ? agentGiven.length : agentGiven.indexOf("|"));
        const modelGiven = agentGiven === "" ? (body.get("model") ?? "").trim() : agentGiven.indexOf("|") === -1 ? "" : agentGiven.slice(agentGiven.indexOf("|") + 1).trim();
        const sawDigest = body.get("sawDigest");
        const phase = phaseGiven ?? clearGiven;
        if (phase !== null && !(ROUTE_PHASES as readonly string[]).includes(phase)) return taskScreen(response, who, taskId, "the role is planner, builder, or revision", 400);
        if (sizeGiven !== null && !isTaskSize(sizeGiven)) return taskScreen(response, who, taskId, "size is small, medium, or large", 400);
        if (riskyGiven.some(one => one !== "yes" && one !== "no")) return taskScreen(response, who, taskId, "risky is yes or no", 400);
        // A size keeps the task's risky flag unless the form says otherwise; marking risky keeps the size.
        const sizeEdit = sizeGiven === null && riskyGiven.length === 0 ? undefined : {
          size: sizeGiven !== null && isTaskSize(sizeGiven) ? sizeGiven : ref.sizing?.size ?? "medium",
          risky: riskyGiven.includes("yes") ? true : riskyGiven.includes("no") ? false : ref.sizing?.risky ?? false,
        };
        if (phase === null && sizeEdit === undefined) return taskScreen(response, who, taskId, "nothing to change about the agents", 400);
        if (phaseGiven !== null) {
          if (providerGiven === null || !isProviderId(providerGiven)) return taskScreen(response, who, taskId, `provider is one of ${PROVIDER_IDS.join(", ")}`, 400);
          if (modelGiven === "") return taskScreen(response, who, taskId, "name the exact model id — approvals bind exact agents", 400);
          const valid = validateSpec({ provider: providerGiven, model: modelGiven });
          if (!valid.ok) return taskScreen(response, who, taskId, `agents not changed: ${valid.problem}`, 400);
          if (phaseGiven === "review" && providerGiven === "gemini") return taskScreen(response, who, taskId, "gemini cannot review yet — choose claude or codex", 400);
          if ((phaseGiven === "plan" || phaseGiven === "review") && buildsOnly(providerGiven)) return taskScreen(response, who, taskId, `${ownSignInOf(providerGiven).name} builds and repairs only — choose another agent to ${phaseGiven}`, 400);
        }
        // The configured-choice proof lives INSIDE the edit transaction
        // (`configured`): the pair is held to the role's choices under the
        // configuration standing at that instant, and a stale choice
        // mutates nothing.
        const edited = store.editTaskRoute(
          ref.id,
          {
            by: who.name,
            authenticate: () => {
              const account = store.accountOf(who.name);
              return account !== null && account.revokedAt === null && account.role === "approver" ? { ok: true } : { ok: false, reason: "your login is no longer an approver" };
            },
            // A person's size replaces the classifier's; the risky flag rides with it.
            ...(sizeEdit === undefined ? {} : { size: sizeEdit }),
            ...(phase === null
              ? {}
              : { override: phaseGiven !== null ? { phase: phase as RouteOverride["phase"], provider: providerGiven as ProviderId, model: modelGiven } : { phase: phase as RouteOverride["phase"], clear: true as const } }),
            ...(sawDigest === null ? {} : { expectDigest: sawDigest === "" ? null : sawDigest }),
            configured: true,
          },
          now,
        );
        if (!edited.ok) {
          return taskScreen(response, who, taskId, edited.reason === "not-configured" ? `agents not changed: ${edited.detail}` : edited.detail, edited.reason === "unauthenticated" ? 403 : edited.reason === "nothing" || edited.reason === "not-configured" ? 400 : 409);
        }
        // v102: changing how a task runs is authoring it — the requester rule then refuses this person too.
        const routed = store.getScope(taskId);
        if (routed !== null) store.recordScopeAuthor(taskId, routed.digest, who.name, now);
        const toChat = body.get("return") === "chat";
        const back = toChat ? taskChatHref(taskId) : taskHref(taskId);
        const said = [
          ...(edited.staled ? ["agents changed — the earlier approval no longer covers this task; approve it again"] : []),
          ...(edited.replanned ? ["the planner changed after a draft landed — a new plan was requested"] : []),
        ];
        const target = said.length === 0 ? back : chatReturnWithSaid(back, said.join("; "));
        return redirect(response, toChat ? target : `${target}#agents`);
      }
      case "scope": {
        const body = readForm(posted, CONSOLE_FORMS.taskScope);
        const sawDigest = body.get("sawDigest");
        const permissionGiven = body.get("permission-mode");
        if (permissionGiven !== null && permissionGiven !== "" && permissionGiven !== "auto" && permissionGiven !== "bypassPermissions") {
          return taskScreen(response, who, taskId, "permissions must be Auto or Full access", 400);
        }
        const permissionMode: UnattendedPermissionMode =
          permissionGiven === "bypassPermissions"
            ? "bypassPermissions"
            : permissionGiven === "auto"
              ? "auto"
              : ref.permissionMode ?? store.permissionDefault().mode;
        const qualityGiven = body.get("quality-mode");
        if (qualityGiven !== null && qualityGiven !== "" && !isQualityMode(qualityGiven)) {
          return taskScreen(response, who, taskId, "quality must be Default or Strict / release", 400);
        }
        const qualityMode: QualityMode =
          qualityGiven === "strict"
            ? "strict"
            : qualityGiven === "default"
              ? "default"
              : ref.qualityMode ?? store.qualityDefault().mode;
        // The optional per-attempt dollar cap (v15) rides the same form.
        const budgetGiven = (body.get("budget-usd") ?? "").trim();
        const budgetUsd = budgetGiven === "" ? null : Number(budgetGiven);
        if (budgetUsd !== null && (!Number.isFinite(budgetUsd) || budgetUsd <= 0)) {
          return taskScreen(response, who, taskId, "the dollar cap is a positive amount", 400);
        }
        // The approval sheet's in-place editor carries the cap it was shown
        // exactly, in millionths, and "none" for no limit (never a default).
        const exactBudgetGiven = body.get("budget-microusd");
        const exactBudget = exactBudgetGiven === null ? undefined : exactBudgetGiven === "none" ? null : /^[1-9][0-9]{0,14}$/.test(exactBudgetGiven) ? Number(exactBudgetGiven) : NaN;
        if (Number.isNaN(exactBudget)) return taskScreen(response, who, taskId, "the dollar cap is a positive amount", 400);
        const inPlace = body.has("requirement-new");
        let saved: { ok: true } | { ok: false; status: number; message: string };
        try { saved = store.transact(():
          | { ok: true }
          | { ok: false; status: number; message: string } => {
          // C1/M3: the signer's own credentialed filing auto-approves —
          // coverage is asked INSIDE this transaction, the escalated
          // default and budget ride the filing, and the seal commits
          // atomically with it.
          // COOKIE ONLY (C1's channel table; surfaces round 1, finding 1):
          // bearer credentials are for machines, and a machine road must
          // never spend the signer's mode.
          const coverage =
            who.via === "cookie"
              ? modeFilingCoverage(store, ref.repo, who.name, now)
              : null;
          const before = store.getScope(taskId);
          const proposed = proposeGuarded(store, {
            taskId, author: who.name,
            goal: body.has("goal-brief") ? `${(body.get("goal") ?? "").trim()}${body.get("goal-brief")}` : body.get("goal") ?? "",
            outOfScope: body.get("not") ?? null,
            touches: (body.get("touches") ?? "").split(/[\n,]/),
            // The approval sheet's in-place editor sends Done when line by line.
            acceptance: inPlace
              ? requirementsFromEditor(body, before?.acceptance ?? [])
              : acceptanceLinesToInput((body.get("acceptance") ?? "").split("\n")),
            permissionMode,
            qualityMode,
            ...(exactBudget !== undefined
              ? exactBudget === null ? {} : { budgetMicrousd: exactBudget }
              : budgetUsd !== null
              ? { budgetMicrousd: Math.round(budgetUsd * 1_000_000) }
              : coverage?.defaultBudgetMicrousd != null
                ? { budgetMicrousd: coverage.defaultBudgetMicrousd }
                : {}),
            ...(coverage?.escalated === true ? { posture: "escalated" as const } : {}),
            sawDigest: sawDigest === null || sawDigest === "" ? null : sawDigest,
            taskRef: ref.id,
            now,
          });
          if (!proposed.ok) {
            return {
              ok: false,
              status: proposed.reason === "changed" || proposed.reason === "claimed" ? 409 : 400,
              message: proposed.message ?? (proposed.reason === "acceptance-required" ? "Not saved: add at least one requirement under Done when." : `scope not saved: ${proposed.reason}`),
            };
          }
          // Editing the plan in place never changes what the agent may do:
          // a save that would (a legacy setting, a newer policy or mode)
          // rolls back whole.
          if (inPlace && before?.profile != null && proposed.scope.profile != null && levelOfProfile(before.profile) !== levelOfProfile(proposed.scope.profile)) {
            throw new PermissionsWouldChange();
          }
          if (coverage !== null && ref.plan === "requested") {
            authorizePlanUnderMode(store, taskId, who.name, now);
          } else if (coverage !== null) {
            const filedScope = store.getScope(taskId);
            if (filedScope?.profileState === "resolved") {
              const sealedUnderMode = store.sealScopeApproval(taskId, who.name, now, {}, { kind: "mode", modeDigest: coverage.digest });
              // The quarantine speaks at the caller (review finding 7).
              if (!sealedUnderMode) {
                return { ok: false, status: 200, message: "scope saved — coordinator-filed: mode coverage cannot admit it; sign the scope" };
              }
            }
          }
          return { ok: true };
        }); } catch (error) {
          if (!(error instanceof PermissionsWouldChange)) throw error;
          saved = { ok: false, status: 409, message: "Not saved: this would change what the agent may do. Change permissions in Details, under edit the scope." };
        }
        if (!saved.ok) {
          // Refused because the plan moved on: the draft comes back with the version now on file, so saving it
          // again (having read the reason) can succeed instead of being refused the same way.
          const draft = new URLSearchParams(body.sent);
          if (saved.status === 409) draft.set("sawDigest", store.getScope(taskId)?.digest ?? "");
          return taskScreen(response, who, taskId, saved.message, saved.status, draft);
        }
        return redirect(response, taskHref(taskId));
      }
      case "approve": {
        if (who.via !== "cookie") return refuse(response, who, 403, REMOTE_MESSAGES["step-up"]);
        const body = readForm(posted, CONSOLE_FORMS.taskApprove);
        const requestedReturn = body.get("return");
        const approvalBack = requestedReturn === "next"
          ? "/"
          : requestedReturn === null
            ? taskHref(taskId)
            : safeChatReturn(requestedReturn);
        // The release sheet's Approve release (trusted-release-reports.md A7): the same door, its own page for words.
        const sheet = body.get("sheet") === "release";
        // Each caller names its outcome (live-pages-and-home.md B2.3); none is inferred from the status.
        const approvalProblem = (outcome: Exclude<ApprovalOutcome, "approved">, message: string, status: number): void => {
          if (sheet) return releaseSheet.sheetScreen({ who, response, project: null }, taskId, message, status);
          // Asked in place: the same proofs ran, only the answer's shape differs.
          if (answersInPlace(request)) return answerApprovalInPlace(response, outcome, message, status);
          if (requestedReturn !== null && requestedReturn !== "next") {
            return redirect(response, chatReturnWithSaid(approvalBack, message));
          }
          return taskScreen(response, who, taskId, message, status);
        };
        // The decision card's "Anything to add?": a password approval submits the card's form natively, so the note rides
        // this post; the one-click path sends it beside its digest and nonce. Checked before any proof is spent: a note that
        // won't store approves nothing. The release sheet has no note.
        const typedNote = sheet ? "" : (body.get("note") ?? "").trim();
        const checkedNote = typedNote === "" ? null : validateNote(typedNote);
        if (checkedNote !== null && !checkedNote.ok) {
          return approvalProblem("refused", `your note won't store, so nothing was approved: ${checkedNote.problem}`, 400);
        }
        const approvalNote = checkedNote?.note ?? null;
        const approvingRef = store.lookupRef(taskId);
        if (approvingRef?.plan === "requested") {
          return approvalProblem(
            "refused",
            "approval is blocked while planning is in progress — review the drafted plan first",
            409,
          );
        }
        // Step-up: the session got you here; only the token agrees. The
        // digest names what was seen; the nonce proves this exact form was
        // rendered to this approver and is spent either way.
        const digest = body.get("digest") ?? "";
        const token = body.get("token") ?? "";
        const nonce = body.get("nonce") ?? "";
        const passkey = parsePasskeyFormField(body.get("passkey"), request);
        if (!consumeApprovalNonce(nonce, who.name, taskId, digest)) {
          return approvalProblem("refused", "that approval form is stale — read it again", 409);
        }
        // An empty password stands for an explicit identity-provider re-check not yet spent, or (cockpit B2) a password
        // remembered on this session; approve() decides whether these terms may stand on a remembered one.
        // Easy-start C5: a laptop's local owner approves eligible work with no password (approve() proves it again).
        if (token === "" && passkey === undefined && !passwordlessSessionFor(store, who.name) && !ssoNowAvailable(who.name) && withFreshness("approve-standard", () => freshnessFor(who.name)) === null
          && !(who.authority === "local-owner" && localApprovalEligible(store, who.name, taskId).ok)) {
          return approvalProblem("refused", "approval requires your password, typed again", 400);
        }
        // The sheet binds the release card's digest (the nonce was minted for it): the shared card wrapper decides.
        if (sheet) return releaseSheet.approveFromSheet({ who, response, project: null }, taskId, digest, token, passkey);
        const scopeRow = store.getScope(taskId);
        if (scopeRow === null) return approvalProblem("refused", "this task has no scope to approve", 409);
        // What the form showed: the scope, the plan beside it, and the approval summary as it reads now (the project's usual
        // settings it names, a revision's sentence, the rules it says). Any of them changed since: the form is stale.
        const changedWords = "the scope or plan changed while this form was open — read the latest version and approve again";
        const expectedDigest = planApprovalFor(store, evidenceRoot, taskId, now)?.digest;
        if (!expectedDigest) return approvalProblem("refused", PLAN_UNAVAILABLE, 409);
        if (digest !== expectedDigest) {
          return approvalProblem("refused", changedWords, 409);
        }
        // A revision approves ONLY against a brief that still verifies
        // (Codex M5-M8 audit, IV-3): the batch the screen restated must be
        // provably the batch on disk at the moment of the yes — a brief
        // deleted or corrupted between render and click blocks the
        // approval instead of silently approving comment-free work.
        if (approvingRef !== null && approvingRef.revisionBriefArtifact !== null) {
          const view = revisionViewOf(approvingRef);
          if (view !== null && "problem" in view) {
            return approvalProblem("refused", `approval is blocked: ${view.problem}`, 409);
          }
        }
        // A re-check is spent only if this yes is kept (sealed, or a protected-work vote recorded).
        // Read again inside the seal's transaction: what the form showed is still what it would approve, then the yes.
        // The note is filed in the same transaction as a kept yes (transact nests), before any rebuild requeue or claim, so
        // the build that starts reads it. A note that doesn't file undoes the yes: the transaction rolls back whole, no
        // re-check is spent, and the answer says so in words.
        const approved = spendingOnlyOnSuccess(() => withFreshness("approve-standard", () => { try { return store.transact(() => {
          // Two devices can hold different valid forms for the same plan.
          if (approvalOf(store.getScope(taskId)).approved) return { ok: false as const, reason: "already-approved" as const };
          const kept = approvePlan(store, evidenceRoot, taskId, who.name, now, digest, token, { passkey });
          const unsaved = kept.ok && approvalNote !== null ? fileApprovalNote(store, who, taskId, approvalNote, now) : null;
          if (unsaved !== null) throw new ApprovalNoteRefused(unsaved);
          return kept;
        }); } catch (error) {
          if (!(error instanceof ApprovalNoteRefused)) throw error;
          return { ok: false as const, reason: "note-refused" as const, problem: error.problem };
        } }),
          result => !result.ok && !(result.reason === "second-approver" && !result.already));
        if (!approved.ok) {
          if (approved.reason === "already-approved") return approvalProblem("refused", "This plan was already approved.", 409);
          if (approved.reason === "note-refused") {
            return approvalProblem("refused", `Not approved: your note couldn't be saved (${approved.problem}). Change or remove the note and approve again.`, 400);
          }
          // v102: a first yes on protected work is recorded, not refused — the page says who else is needed.
          if (approved.reason === "second-approver") {
            const voted = gateWords({ verdict: "vote", have: approved.have, need: 2, already: approved.already });
            return approvalProblem("vote", approvalNote === null ? voted : `${voted} Your note wasn't saved: a note is filed once the task is approved.`, 200);
          }
          if (approved.reason === "policy") return approvalProblem("refused", approved.message, 403);
          if (approved.reason === "changed") return approvalProblem("refused", changedWords, 409);
          const status = approved.reason === "unrouted" ? 409 : 403;
          return approvalProblem("refused", approveRefusalWords(approved.reason), status);
        }
        // Approve & build again (the plan was rewritten after a build): the same yes requeues, only for the build the
        // sheet named, and only while it is still the task's latest result, made to an earlier plan than this one.
        const rebuildRaw = body.get("rebuild") ?? "";
        if (rebuildRaw !== "") {
          const named = /^[0-9]{1,15}$/.test(rebuildRaw) ? store.getRun(Number(rebuildRaw)) : null;
          // Built to an earlier plan than the one just approved (the scope this approval sealed, scopeRow.digest);
          // requeueTask re-proves, in its own transaction, that it is still the latest result and that scope approved.
          const offered = named != null && named.taskRef === ref.id && named.role === "builder" && !!named.scopeDigest && named.scopeDigest !== scopeRow.digest;
          const requeued = offered ? store.requeueTask(taskId, who.name, now, { run: named.id, scopeDigest: scopeRow.digest }) : null;
          if (requeued === null || (!requeued.ok && requeued.reason === "moved")) return approvalProblem("approved-not-rebuilt", "Approved. The task changed while this page was open, so it wasn't built again — check its status.", 200);
          if (!requeued.ok) return approvalProblem("approved-not-rebuilt", `Approved, but building again didn't start (${requeued.reason}). Use Build again.`, 200);
        }
        if (!sheet && answersInPlace(request)) return answerApprovalInPlace(response, "approved", "Approved.", 200);
        return redirect(response, approvalBack);
      }
      case "accept-proof": {
        const body = readForm(posted, CONSOLE_FORMS.taskAcceptProof);
        // Accepting is a person's act, like approving a scope (Priority
        // 2): a cookie session only, never a bearer credential.
        if (who.via !== "cookie") {
          return refuse(response, who, 403, "accepting a proof is a browser session's act");
        }
        // v40 fix: a reviewer run is never the attempt whose proof is
        // being accepted.
        const latest = store.runsFor(ref.id).find(runIsTaskResult);
        if (latest === undefined) {
          return taskScreen(response, who, taskId, "this task has no finished attempt to accept", 404);
        }
        const family = store.taskFamilyOf(taskId, admissionList(), false);
        if (Number(body.get("run")) !== latest.id || family?.current.id !== taskId || family.problem !== null) {
          return taskScreen(response, who, taskId, "This result changed. Review the current result before accepting.", 409);
        }
        const rawNote = (body.get("note") ?? "").trim();
        let note: string | null = null;
        if (rawNote !== "") {
          const validated = validateNote(rawNote);
          if (!validated.ok) {
            return taskScreen(response, who, taskId, validated.problem, 400);
          }
          note = validated.note;
        }
        // A failed task's result is accepted only anyway, on purpose: with a reason.
        if (note === null && store.getTask(taskId)?.state === "failed") {
          // Posted from the result page: back there, where the reason field is, with the refusal said on it.
          const back = body.get("return") === null ? null : safeReturn(body.get("return"));
          if (back !== null && (back.startsWith("/review?") || /^\/t\/[^/?#]+\?(?:[^#]*&)?tab=result(?:[&#]|$)/.test(back))) return redirect(response, withRefusal(back, "reason"));
          return taskScreen(response, who, taskId, ACCEPT_ANYWAY_NEEDS_REASON, 400);
        }
        // An exception is accepted only with its reason, by the completion's own rule (assignment.ts owedAcceptance):
        // an acceptance recorded here without one would let the completion that follows skip it (everyday-8 #5).
        if (note === null) {
          const current = assignmentOf(store, taskId, now, { principal: "operator", repos: admissionList() }, evidenceRoot);
          if (current?.receipt?.runId === latest.id && owedAcceptance(current.receipt, current.readiness?.blockers ?? []) === "exception") return taskScreen(response, who, taskId, `${ACCEPT_NEEDS_REASON}.`, 400);
        }
        store.acceptProof(latest.id, verifiedAuthor(who.name), note, now);
        return redirect(response, body.get("return") === null ? taskHref(taskId) : safeReturn(body.get("return")));
      }
      case "complete": {
        const body = readForm(posted, CONSOLE_FORMS.taskComplete);
        // The row admits only an approver's browser session; the principal re-proves that session's standing.
        const principal = who.via === "cookie" ? leadPrincipal(who) : null;
        if (principal === null) return answersInPlace(request) ? answerActInPlace(response, "refused", "Your access changed. Sign in again.", 403) : refuse(response, who, 403, "Your access changed. Sign in again.");
        const digest = body.get("receipt") ?? "";
        const namedRun = body.get("run") ?? "";
        const current = assignmentOf(store, taskId, now, { principal: "operator", repos: principal.repos }, evidenceRoot);
        if (current === null || current.receipt?.taskId !== taskId || !/^[0-9]{1,15}$/.test(namedRun) || current.receipt.runId !== Number(namedRun)) {
          const changed = "This result changed. Open the current result before marking it complete.";
          return answersInPlace(request) ? answerActInPlace(response, "refused", changed, 409) : taskScreen(response, who, taskId, changed, 409);
        }
        if (body.get("accept") === "1") {
          // Accept and finish: the person's acceptance and the completion of what it accepted, in one request
          // and one transaction. The receipt named is the one read, before accepting.
          const rawNote = (body.get("note") ?? "").trim();
          let note: string | null = null;
          if (rawNote !== "") {
            const validated = validateNote(rawNote);
            if (!validated.ok) return answersInPlace(request) ? answerActInPlace(response, "refused", validated.problem, 400) : taskScreen(response, who, taskId, validated.problem, 400);
            note = validated.note;
          }
          const publish = body.get("publish") === "1";
          const finished = acceptAndCompleteAsOperator(store, taskId, { runId: Number(namedRun), receiptDigest: digest, note }, principal, now, evidenceRoot,
            publish ? accepted => completeAndOpenPullRequest(store, { taskId, digest: accepted, runId: Number(namedRun), who: principal, root: evidenceRoot }, now) : undefined);
          if (!finished.ok) return answersInPlace(request) ? answerActInPlace(response, "refused", finished.message, finished.reason === "needs-reason" ? 400 : 409)
            : taskScreen(response, who, taskId, finished.message, finished.reason === "needs-reason" ? 400 : 409);
          // Work's panel asked for its answer in place (only after every proof above): the task is done.
          if (answersInPlace(request) && !publish) return answerActInPlace(response, "done", "Accepted. The task is complete.", 200);
          return redirect(response, publish ? `${taskHref(familyOf(taskId)?.root.id ?? taskId)}#merge` : body.get("return") === null ? reviewHref(taskId, Number(namedRun)) : safeReturn(body.get("return")));
        }
        if (body.get("publish") === "1") {
          // "Complete and open a pull request": the same exact-receipt completion, plus the owed PR for this
          // exact commit in one transaction. The watch process pushes and opens it; the task shows its progress.
          const opened = completeAndOpenPullRequest(store, { taskId, digest, runId: Number(namedRun), who: principal, root: evidenceRoot }, now);
          if (!opened.ok) return taskScreen(response, who, taskId, opened.message, 409);
          return redirect(response, `${taskHref(familyOf(taskId)?.root.id ?? taskId)}#merge`);
        }
        const completed = checkAssignmentAsOperator(store, taskId, digest, principal, now, evidenceRoot);
        if (!completed.ok) return answersInPlace(request) ? answerActInPlace(response, "refused", completed.message, 409) : taskScreen(response, who, taskId, completed.message, 409);
        if (answersInPlace(request)) return answerActInPlace(response, "done", "Marked complete.", 200);
        // Back where it was completed (the task page's Result tab, or the result page), as Accept and finish does.
        return redirect(response, body.get("return") === null ? reviewHref(taskId, Number(namedRun)) : safeReturn(body.get("return")));
      }
      case "retry-review": {
        const body = readForm(posted, CONSOLE_FORMS.taskRetryReview);
        if (who.via !== "cookie") return refuse(response, who, 403, "retrying an automatic review is a browser session's act");
        if (who.role !== "approver") return taskScreen(response, who, taskId, "your login can watch — retrying an automatic review is an approver's act", 403);
        if (store.isDemo()) return taskScreen(response, who, taskId, "the demo authorizes nothing", 403);
        const named = (body.get("run") ?? "").trim();
        if (!/^[0-9]{1,15}$/.test(named)) return taskScreen(response, who, taskId, "which build? retrying a review names one exact run", 400);
        const runId = Number(named);
        const retried = retryBuildReview(store, { taskId, runId, by: verifiedAuthor(who.name), now });
        if (!retried.ok) {
          return taskScreen(response, who, taskId, retried.message, retried.reason === "retired" ? 410 : 409);
        }
        return redirect(response, body.get("return") === null ? reviewHref(taskId, runId) : safeReturn(body.get("return")));
      }
      case "stop": {
        const body = readForm(posted, CONSOLE_FORMS.taskStop);
        // The exact-run stop (v52): a browser session's act, an approver's
        // act, naming ONE run. The store's transaction proves the run is
        // this task's current live attempt and records who asked before
        // any process is signalled; the answer is "stopping", never
        // "stopped". A repeated post is the same request; a stale one (a
        // finished run, a successor) is refused in words.
        if (who.via !== "cookie") return refuse(response, who, 403, "stopping a task is a browser session's act");
        if (who.role !== "approver") return taskScreen(response, who, taskId, "your login can watch — stopping an attempt is an approver's act", 403);
        if (store.isDemo()) return taskScreen(response, who, taskId, "the demo authorizes nothing", 403);
        const named = (body.get("run") ?? "").trim();
        if (!/^[0-9]{1,15}$/.test(named)) return taskScreen(response, who, taskId, "which attempt? the stop names one exact run", 400);
        const signals: Array<() => void> = [];
        const stop = () => requestTaskStop(store, { taskId, runId: Number(named), by: verifiedAuthor(who.name), via: "web",
          ...(body.has("step") && { deferSignal: send => signals.push(send) }) }, now);
        const asked = !body.has("step") ? stop() : store.transact(() =>
          stepMatches(store, now, who.name, body.get("step"), "task.stop", { task: taskId, run: Number(named) }) ? stop() : null);
        if (!asked) return taskScreen(response, who, taskId, TASK_CHANGED_SINCE, 409);
        for (const send of signals) send();
        if (!asked.ok) {
          const words: Record<string, string> = {
            "no-run": `there is no run #${named}`,
            "wrong-task": `run #${named} is not one of this task's attempts`,
            finished: `run #${named} already ended before the stop — nothing rewrites a finished attempt; reload to see the current state`,
            "not-live": `run #${named} is not the attempt holding this task now — reload and decide against the current attempt`,
            publication: `run #${named} already admitted its publication — an external request in flight is not recalled by a stop`,
          };
          return taskScreen(response, who, taskId, words[asked.reason] ?? asked.detail, 409);
        }
        const back = body.get("return") ?? "";
        // From the Agents board: back to the same agent, saying what happens now.
        if (back === "agents") return redirect(response, `/agents?run=${Number(named)}&said=stopping`);
        const stopFlow = returnedFlow(back);
        if (stopFlow !== null) return redirect(response, `/flows/${stopFlow.flow}?card=${stopFlow.card}`);
        return redirect(response, back === "chat" ? `${taskChatHref(taskId)}#task-control` : `${taskHref(taskId)}#task-control`);
      }
      case "pause": {
        const body = readForm(posted, CONSOLE_FORMS.taskPause);
        // Pause, and Pause and steer (live steering): a browser session's act, an approver's act, naming the ONE run
        // the page showed under the page's own request id. It stops the running Claude build's turn and keeps the
        // build; a note that rides along is filed in the same transaction and sent right after. mode=resume continues a
        // paused build with no note. Never a stop.
        if (who.via !== "cookie") return refuse(response, who, 403, "pausing a build is a browser session's act");
        if (who.role !== "approver") return taskScreen(response, who, taskId, "your login can watch — pausing a build is an approver's act", 403);
        if (store.isDemo()) return taskScreen(response, who, taskId, "the demo authorizes nothing", 403);
        const named = (body.get("run") ?? "").trim();
        if (!/^[0-9]{1,15}$/.test(named)) return taskScreen(response, who, taskId, "which build? a pause names one exact run", 400);
        const note = (body.get("note") ?? "").trim();
        // Resume: the paused build goes on where it stopped; no note is filed.
        const asked = body.get("mode") === "resume"
          ? store.requestResume({ taskId, runId: Number(named), by: verifiedAuthor(who.name), via: "web", requestId: body.get("request") ?? "" }, now)
          : typedSteer(store, who, () => { const paused = store.requestPause({ taskId, runId: Number(named), by: verifiedAuthor(who.name), via: "web", requestId: body.get("request") ?? "", ...(note === "" ? {} : { note }) }, now);
              return paused.ok && !paused.duplicate && paused.note !== null ? { ...paused, id: paused.note } : paused; }, now, note);
        if (!asked.ok) {
          const words: Record<string, string> = {
            stale: `build #${named} has stopped taking notes — reload to see the current attempt`,
            "not-paused": `build #${named} isn't paused any more — reload to see where it stands`,
            "invalid-request": "that form was incomplete — reload and try again",
            duplicate: "that form was already used for another build — reload and try again",
            "task-finished": "this task is finished",
            "unknown-task": "no such task",
          };
          return taskScreen(response, who, taskId, words[asked.reason] ?? asked.detail, asked.reason === "invalid-note" ? 400 : 409);
        }
        const back = body.get("return") ?? "";
        // A note that rode along came from a composer's draft: its key comes back, so only that draft clears.
        const keyRaw = body.get("key") ?? "";
        // Only a note this request actually stored clears its draft: a repeated request answers with the note it stored
        // the first time, and a draft edited since is not that note.
        const storedId = "note" in asked && typeof asked.note === "number" ? asked.note : null;
        const stored = storedId === null ? null : store.handle.prepare("SELECT note FROM task_steer WHERE id = ?").get(storedId)?.["note"];
        const sent = note !== "" && /^[A-Za-z0-9-]{8,64}$/.test(keyRaw) && typeof stored === "string" && stored.trim() === note ? keyRaw : null;
        // A note that rode along but is not the one this request stored (a reused form): said plainly, the draft kept.
        if (note !== "" && (typeof stored !== "string" || stored.trim() !== note)) {
          if (back === "agents") return redirect(response, `/agents?run=${Number(named)}&said=pause-note-stale`);
          return taskScreen(response, who, taskId, "that form was already used, so your note was not sent — it is still in the box; send it again", 409);
        }
        if (back === "agents") return redirect(response, `/agents?run=${Number(named)}&said=${body.get("mode") === "resume" ? "resuming" : note === "" ? "pausing" : "pausing-with-note"}${sent === null ? "" : `&sent=${sent}`}`);
        const pauseFlow = returnedFlow(back);
        if (pauseFlow !== null) return redirect(response, `/flows/${pauseFlow.flow}?card=${pauseFlow.card}${sent === null ? "" : `&sent=${sent}`}`);
        if (back === "task") return redirect(response, `${taskHref(taskId)}${sent === null ? "" : `?sent=${sent}`}#task-control`);
        return redirect(response, back === "chat" ? `${taskChatHref(taskId)}#task-control` : `${taskHref(taskId)}#task-control`);
      }
      case "resume-arm": {
        const body = readForm(posted, CONSOLE_FORMS.taskResume);
        return armTaskResume(response, who, taskId, (body.get("run") ?? "").trim(), body.get("return") === "chat" ? "chat" : "task", now);
      }
      case "resume": {
        const body = readForm(posted, CONSOLE_FORMS.taskResume);
        // The resume itself (v52): password typed again + the durable nonce
        // consumed INSIDE the store's resume transaction against the digest
        // re-derived from live state. A replay finds the nonce spent; a
        // changed approval finds the digest moved; a successor attempt finds
        // the run superseded — each refuses without starting work; a submitted nonce remains one-shot.
        if (who.via !== "cookie") return refuse(response, who, 403, "resuming a task is a browser session's act");
        if (who.role !== "approver") return taskScreen(response, who, taskId, "your login can watch — resuming an attempt is an approver's act", 403);
        if (store.isDemo()) return taskScreen(response, who, taskId, "the demo authorizes nothing", 403);
        const named = (body.get("run") ?? "").trim();
        if (!/^[0-9]{1,15}$/.test(named)) return taskScreen(response, who, taskId, "which attempt? the resume names the exact stopped run", 400);
        const runId = Number(named);
        const token = body.get("token") ?? "";
        if (!authenticateApprover(who, token).ok) {
          return taskScreen(response, who, taskId, "resuming takes your password, typed again", 403);
        }
        const nonceValue = body.get("nonce") ?? "";
        if (nonceValue === "") return taskScreen(response, who, taskId, "that confirmation form was incomplete — start again", 400);
        const resumed = store.transact(() => {
          const stop = store.stopOf(runId);
          if (stop === null || stop.taskRef !== ref.id) return { ok: false as const, reason: "no-stop" as const, detail: `run #${runId} is not a stopped attempt of this task` };
          const digest = resumeDigestOf(taskId, runId, stop.settledAt ?? "", store.getScope(taskId));
          if (!store.consumeCeremonyNonce(nonceHashOf(nonceValue), who.name, "run-resume", runId, digest, now)) {
            return { ok: false as const, reason: "stale" as const, detail: "that confirmation is stale, already used, or the approval changed since you read it — start again from the task" };
          }
          return resumeTaskStop(store, { taskId, runId, by: verifiedAuthor(who.name), via: "web" }, now);
        });
        if (!resumed.ok) {
          const words: Record<string, string> = {
            stale: resumed.detail,
            "no-stop": resumed.detail,
            stopping: `not yet — ${resumed.detail}`,
            occupied: `not yet — ${resumed.detail}`,
            "already-resumed": resumed.detail,
            superseded: resumed.detail,
            busy: resumed.detail,
            review: `run #${runId} is a review — use Review again, which keeps its bounded attempts`,
          };
          return taskScreen(response, who, taskId, words[resumed.reason] ?? resumed.detail, 409);
        }
        const back = body.get("return") ?? "";
        return redirect(response, back === "chat" ? `${taskChatHref(taskId)}#task-control` : `${taskHref(taskId)}#task-control`);
      }
      default:
        return refuse(response, who, 404, "That action isn't available here.", taskHref(taskId));
    }
  }

  /** An OBSERVED CI failure on a completed row's PR — the open episode the
   * watcher recorded for exactly that repository and number; never a guess
   * from quiet. One indexed publication read per row that has a PR. */
  function ciFailingFor(runId: number | null, prNumber: number | null): boolean {
    if (runId === null || prNumber === null) return false;
    const publication = store.publicationForRun(runId);
    return publication !== null && publication.prNumber === prNumber && store.hasOpenCiEpisode(publication.githubRepo, prNumber);
  }

  /**
   * One completed row by task id, for a `?result=` deep link the bounded
   * queue could not show — the done list's own predicate, re-proved per
   * read: the task is done, sits in this project (or in none), and its
   * repository passes the ceiling; the result run is the newest finished
   * built/no-change builder or scout attempt. Anything else is
   * null, and null reads exactly like a task that never existed.
   */
  function completedRowFor(taskId: string, project: string | null): CompletedWorkRow | null {
    const store = pageReaderOf(runtime.store);
    const family = familyOf(taskId);
    if (family === null) return null;
    const task = store.getTask(taskId);
    const ref = store.lookupRef(taskId);
    if (task === null || ref === null || task.state !== "done") return null;
    if (!(project === null || ref.repo === null || ref.repo === project) || !visible(ref.repo)) return null;
    const run =
      store.runsFor(ref.id).find(
        one =>
          (one.outcome === "built" || one.outcome === "no-change") &&
          one.finishedAt !== null &&
          (one.role === "builder" || one.role === "scout"),
      ) ?? null;
    return resultRowOf(task, ref.repo, family.problem, run);
  }

  /**
   * A build attempt that didn't deliver a result (failed, refused, stopped,
   * never finished) still has a result page: its changes, its checks and what
   * went wrong. The row for one: the run named by `runId` when it is an ended
   * builder or scout attempt of this task that isn't a delivered result, or a
   * failed task's latest attempt; with no run named, that latest attempt. The
   * same admission as a completed row: in this project (or none) and inside
   * the ceiling. Null otherwise, which reads like a task that never existed.
   */
  function attemptRowFor(taskId: string, runId: number | null, project: string | null): CompletedWorkRow | null {
    const store = pageReaderOf(runtime.store);
    const family = familyOf(taskId);
    const task = store.getTask(taskId);
    const ref = store.lookupRef(taskId);
    if (family === null || task === null || ref === null) return null;
    if (!(project === null || ref.repo === null || ref.repo === project) || !visible(ref.repo)) return null;
    const attempts = store.runsFor(ref.id).filter(one => (one.role === "builder" || one.role === "scout") && (one.finishedAt !== null || one.outcome !== null));
    const latest = task.state === "failed" ? latestFinishedAttempt(attempts) : null;
    const run = runId !== null ? attempts.find(one => one.id === runId) ?? null : latest;
    // A delivered result has its completed row; a failed task's latest attempt is what failed, whatever it ended as.
    if (run === null || runIsLive(run) || ((run.outcome === "built" || run.outcome === "no-change") && run.id !== latest?.id)) return null;
    return resultRowOf(task, ref.repo, family.problem, run);
  }

  function resultRowOf(task: NonNullable<ReturnType<Store["getTask"]>>, repo: string | null, historyProblem: string | null, run: Run | null): CompletedWorkRow {
    const store = pageReaderOf(runtime.store);
    const ref = { repo };
    const family = { problem: historyProblem };
    const publication = run === null ? null : store.publicationForRun(run.id);
    const verdict = run === null ? null : store.proofVerdictFor(run.id);
    return {
      taskId: task.id,
      title: task.title,
      repo: ref.repo,
      completedAt: task.updatedAt,
      historyProblem: family.problem,
      outcome: run?.outcome ?? null,
      handoff: run?.handoff ?? null,
      costUsd: run?.costUsd ?? null,
      provider: run?.provider ?? null,
      authMode: run?.authMode === "subscription" || run?.authMode === "api-key" || run?.authMode === "agent-login" ? run.authMode : null,
      ranMinutes:
        run === null || run.finishedAt === null
          ? null
          : Math.max(1, Math.round((new Date(run.finishedAt).getTime() - new Date(run.startedAt).getTime()) / 60_000)),
      prNumber: publication?.prNumber ?? null,
      prUrl: publication?.prUrl ?? null,
      publicationState: publication?.state ?? null,
      runId: run?.id ?? null,
      proofVerdict: verdict?.verdict ?? null,
      proofMatrix: verdict?.matrix ?? [],
      proofAccepted: run !== null && store.proofAcceptance(run.id) !== null,
    };
  }

  function reviewCockpitViewOf(row: RankedReviewRow, who: Who, now: Date): ReviewCockpitView {
    const store = pageReaderOf(runtime.store);
    const ref = store.lookupRef(row.taskId);
    const scope = store.getScope(row.taskId);
    // The result run, read once: the shared result detail below hangs off
    // this one record.
    const run = row.runId === null ? null : store.getRun(row.runId);
    const intent: ReviewCockpitView["intent"] =
      scope === null
        ? null
        : {
            goal: scope.goal,
            outOfScope: scope.outOfScope,
            touches: scope.touches,
            acceptance: scope.acceptance,
            approval: approvalOf(scope),
            approvedBy: scope.approvedBy,
          };
    const plan = (() => {
      if (ref === null) return null;
      const current = revisionLedgerOf(ref.id).current;
      if (current === null) return null;
      const parsed = parseExecutionPlanDocument(current.document);
      return {
        revision: current.revision,
        sha256: current.sha256,
        approach: parsed.ok ? oneLineOf(parsed.document.approach, 600) : null,
      };
    })();
    const base = {
      taskId: row.taskId,
      title: row.title,
      repo: row.repo,
      completedAt: row.completedAt,
      historyProblem: row.historyProblem ?? null,
      priority: row.priority,
      assignment: row.assignment ?? null,
      intent,
      plan,
      ...(store.isDemo() ? { demo: true } : {}),
    };
    if (run === null) {
      return { ...base, run: null, detail: null, reviewRetry: null, review: null, notes: [], timing: timingFor(store, null, row.taskId) };
    }
    const detail = resultDetailOf(run, who, now);
    return {
      ...base,
      run: {
        id: run.id,
        role: run.role,
        outcome: run.outcome,
        runner: run.runner,
        provider: run.provider,
        model: run.model,
        finishedAt: run.finishedAt,
        branch: run.branch,
        headRevision: run.headRevision,
        ranMinutes: row.ranMinutes,
        cost: runCostWords(run, false),
        summary: detail.handoff?.conclusion ?? run.handoff,
      },
      detail,
      // How it ran: derived from the run's own records once it has finished, display only. A read ahead of the page's
      // link (x-toolroll-read: prefetch) derives it and saves nothing.
      efficiency: (() => { try { return runEfficiencyOf(store, evidenceRoot, run.id, now, pageReadsOf(store) === null && requestContext.getStore()?.readPurpose !== "prefetch"); } catch { return null; } })(),
      // What its network was and what its proxy saw (egress.ts), display only.
      network: store.runNetwork(run.id),
      // Where the time went: its release check's parts and the task's deploys (latency-timeline.ts), display only.
      timing: timingFor(store, run.id, row.taskId),
      // How far its checks reached (check-access.ts), display only.
      checkAccess: store.runCheckAccess(run.id),
      // How its checks actually ran, by what was stamped at launch: said only for a result whose checks ran.
      checkRan: store.artifactsFor(run.id).some(one => one.kind === "check-log") ? ranWords(runCheckStamp(store, run.id)) : null,
      reviewRetry: store.reviewRetryStateOf(run.id),
      retryBuildReview: canRetryBuildReview(store, run.id),
      review: reviewFactsFor(run.id),
      notes: store.notesForRun(run.id),
      // One-workspace S5: only the words a signed-in person typed for this version, never planned scope or a reviewer's.
      youSaid: typedNotesFor(store, row.taskId, YOU_SAID_CAP),
    };
  }

  // ---- evidence ------------------------------------------------------------

  function decisionEvidence(response: ServerResponse, decisionId: number, artifactId: number): void {
    // The ceiling applies to decision evidence exactly as to run evidence
    // (v2 review, finding 2): a decision whose task belongs to a repo this
    // server may not serve does not exist here, and neither do its bytes.
    const decision = store.getDecision(decisionId);
    const decisionRun = decision === null ? null : store.getRun(decision.run);
    if (decisionRun !== null && !visible(taskRepoOf(decisionRun.taskRef))) {
      return respond(response, 404, "text/plain; charset=utf-8", "no such evidence");
    }
    // Only through the decision's own relation — an artifact id from another
    // run simply is not in this list, whatever the URL claims.
    const linked = store.evidenceFor(decisionId).find(one => one.id === artifactId);
    if (linked === undefined) {
      return respond(response, 404, "text/plain; charset=utf-8", "no such evidence");
    }
    return sendArtifact(response, linked);
  }

  function runEvidence(response: ServerResponse, runId: number, artifactId: number): void {
    const run = store.getRun(runId);
    if (run === null || !runVisible(run)) {
      return respond(response, 404, "text/plain; charset=utf-8", "no such run");
    }
    // Membership is the lookup's own predicate — there is no way to check
    // the run and fetch the artifact as two separate acts here.
    const linked = store.artifactForRun(runId, artifactId);
    if (linked === null) {
      return respond(response, 404, "text/plain; charset=utf-8", "no such evidence");
    }
    return sendArtifact(response, linked);
  }

  function sendArtifact(response: ServerResponse, linked: Artifact): void {
    const read = readDisplayArtifact(evidenceRoot, linked);
    if (!read.ok) {
      if ("withheld" in read) return respond(response, 403, "text/plain; charset=utf-8", read.problem);
      return respond(response, 410, "text/plain; charset=utf-8", "the evidence no longer matches its record");
    }
    // A validated screenshot is the one evidence kind meant to render
    // inline (thumbnails, full-image links) — every other kind stays a
    // downloaded text record, exactly as before.
    if (linked.kind === "screenshot") {
      const imageType = linked.key.endsWith(".png") ? "image/png" : linked.key.endsWith(".jpg") ? "image/jpeg" : null;
      if (imageType !== null) {
        response.writeHead(200, { ...SAFETY, "Content-Type": imageType, "Cache-Control": "private, max-age=31536000, immutable" });
        response.end(read.content);
        return;
      }
    }
    response.writeHead(200, {
      ...SAFETY,
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Disposition": `attachment; filename="evidence-${linked.id}.txt"`,
    });
    response.end(read.content);
  }

  /** The full guard list (v3 §4) — run on every request, hit or miss. */
  function peekGuards(runId: number): { ok: true; admit: PeekAdmission & { entries: NonNullable<PeekAdmission["entries"]> } } | { ok: false; message: string; final?: boolean } {
    if (options.localRunner === undefined || options.poolRoot === undefined) {
      return { ok: false, message: "live peek is off — start serve with --runner <name> naming this machine's runner", final: true };
    }
    const run = store.getRun(runId);
    if (run === null || !runVisible(run)) return { ok: false, message: "no such build", final: true };
    if (run.outcome !== null) return { ok: false, message: "this build has finished — the final diff below is the record", final: true };
    // The reviewer role (v29): artifact-only, honestly — there is no
    // checkout anywhere to watch, and there never was.
    if (run.worktree === null) {
      return { ok: false, message: "this run reviewed the sealed diff — no workspace existed to watch", final: true };
    }
    if (run.baseRevision === null) return { ok: false, message: "the build has not settled its starting point yet" };
    // The run's lease must be the task's CURRENT live lease — max generation,
    // unreleased, strictly unexpired. liveClaimByLease proves only that the
    // lease exists; a superseded lease would still pass it (round-4
    // finding 15), and superseded is forever, so the poller may stop.
    if (store.currentLiveLease(run.taskRef, clock()) !== run.leaseId) {
      return { ok: false, message: "the build is not actively running right now", final: true };
    }
    const row = store.getWorktree(run.worktree);
    if (row === null || row.taskRef !== run.taskRef) return { ok: false, message: "the checkout is not where the record says" };
    if (row.runner !== options.localRunner) {
      return { ok: false, message: "this build runs on another machine — open the console there to watch it", final: true };
    }
    // Adoption-path rows can carry no epoch (round-3 finding 37): no fence,
    // no peek — never a guess.
    if (row.leaseEpoch === null || row.leaseEpoch === undefined) {
      return { ok: false, message: "this checkout was set up before live watching existed — the next fresh build can be watched", final: true };
    }
    try {
      const real = realpathSync(run.worktree);
      const pool = realpathSync(options.poolRoot);
      if (real !== run.worktree || !(real === pool || real.startsWith(`${pool}/`)) || !lstatSync(run.worktree).isDirectory()) {
        return { ok: false, message: "the checkout is not inside this machine's pool" };
      }
    } catch {
      return { ok: false, message: "the checkout could not be found on this machine" };
    }
    // The snapshot: exactly one successful, untruncated base-tree artifact
    // whose envelope binds THIS run and THIS base (round-3 finding 42).
    const artifact = store.artifactsFor(runId).find(one => one.kind === "base-tree");
    if (artifact === undefined) return { ok: false, message: "no base snapshot was captured for this build" };
    if (artifact.captureStatus !== "ok" || artifact.truncated) {
      return { ok: false, message: "the base snapshot did not capture cleanly — this build cannot be watched live" };
    }
    const read = readVerifiedArtifact(evidenceRoot, artifact);
    if (!read.ok) return { ok: false, message: "the base snapshot no longer verifies" };
    const snapshot = parseBaseTreeSnapshot(read.content.toString("utf8"));
    if (snapshot === null || snapshot.run !== runId || snapshot.base !== run.baseRevision) {
      return { ok: false, message: "the base snapshot does not match this build" };
    }
    return { ok: true, admit: { run, worktree: run.worktree, epoch: row.leaseEpoch, entries: snapshot } };
  }

  /** The live subset of a bounded run page \u2014 one indexed lookup per row. */
  function liveRunIds(rows: readonly (Pick<Run, "id" | "outcome" | "leaseId" | "taskRef">)[]): Set<number> {
    const live = new Set<number>();
    for (const run of rows) if (runIsLive(run)) live.add(run.id);
    return live;
  }
  const tidyHandlers = createTidyHandlers(runtime);
  const releaseSheet = createReleaseSheetHandlers(runtime);
  /** The question page, with a refusal in its box when an answer was refused (the box keeps the choice to make). */
  function decisionScreen(ctx: HandlerContext, id: number, back: string | null, refusal: string | null, code: number, now: Date, draft: { choice: string | null; note: string | null } | null): void {
    const { who, response, project } = ctx;
    const decision = store.getDecision(id);
    if (decision === null) return refuse(response, who, 404, "no such decision");
    const run = store.getRun(decision.run);
    if (run !== null && !visible(taskRepoOf(run.taskRef))) {
      return refuse(response, who, 404, "no such decision");
    }
    const taskId = taskOf(store, decision);
    const ref = taskId === "?" ? null : store.lookupRef(taskId);
    const place = { title: ref === null ? null : store.getTask(taskId)?.title ?? null, repo: ref?.repo ?? null, run: run === null ? null : { id: run.id, role: run.role } };
    const view = decisionViewData(decision, taskId, store.evidenceFor(decision.id), now, place, back, refusal, draft);
    return sendScreen(response, code, viewScreen(place.title ?? `Question · ${taskId}`, view, { chrome: chromeFor(project, "none") }));
  }

  const registrations = handlersOf("tasks", {
    ...tidyHandlers,
    ...releaseSheet.routes,
    ...createAgentSignalHandlers(runtime),
    "code.page": showCode("workspace"),
    "code.session": showCode("session"),
    "code.state": showCode("state"),
    "code.changes": showCode("changes"),
    "code.ship": showCode("ship"),
    "code.changes-read": showCode("changes", true),
    "code.ship-preview": showCode("ship", true),
    "code.other": showCode("unknown"),
    // Retired into Tasks and the task page (DESIGN.md): each old address still answers, as a redirect.
    // Retired pages (docs/plans/plain-toolroll.md P1.4): permanent redirects, no page handler of their own.
    "inbox": async ctx => retiredRedirect("inbox", ctx.url, ctx.response),
    "work": async ctx => retiredRedirect("work", ctx.url, ctx.response),
    "next": async ctx => retiredRedirect("next", ctx.url, ctx.response),
    "board": async ctx => retiredRedirect("board", ctx.url, ctx.response),
    // A result keeps its own page; the bare list moved to Tasks' Ready view.
    "review": async ctx => ctx.url.searchParams.has("result") ? showReview(ctx) : retiredRedirect("review", ctx.url, ctx.response),
    "done": async ctx => retiredRedirect("done", ctx.url, ctx.response),
    "tasks": retiredHandler("tasks"),
    "queue": async ctx => retiredRedirect("queue", ctx.url, ctx.response),
    "n.task": showNumberedTask,
    "tasks.new": showNewTask,
    "task.page": showTask,
    "task.evidence": showTaskEvidence,
    "runs": showRuns,
    "run.page": showRun,
    "run.evidence": showRunEvidence,
    "routines": showRoutines,
    "routine.page": showRoutine,
    "decision.page": showDecision,
    "decision.evidence": showDecisionEvidence,
    "code.start": codeAct("start"),
    "code.send-send": codeAct("send"),
    "code.stop-send": codeAct("stop"),
    "code.resume-send": codeAct("resume"),
    "code.recover-send": codeAct("recover"),
    "code.continue-send": codeAct("continue"),
    "code.ship-send": codeAct("ship"),
    "code.answer-send": codeAct("answer"),
    "code.act-other": codeAct("unknown"),
    "tasks.add": addTask,
    "tasks.fast": buildNow,
    "task.act.keep-grown": keepGrown,
    "task.act.follow-through": followThroughAct,
    "queue.move": queueMove,
    "queue.note": queueNote,
    "decision.answer": answerDecision,
    "task.act.hold": taskAct("hold"),
    "task.act.unhold": taskAct("unhold"),
    "task.act.place": taskAct("place"),
    "task.act.requeue": taskAct("requeue"),
    "task.act.cancel": taskAct("cancel"),
    "task.act.scope": taskAct("scope"),
    "task.act.approve": taskAct("approve"),
    "task.act.plan": taskAct("plan"),
    "task.act.plan-edit": taskAct("plan-edit"),
    "task.act.next": taskAct("next"),
    "task.act.reopen": taskAct("reopen"),
    "task.act.steer": taskAct("steer"),
    "task.act.reply": taskAct("reply"),
    "task.act.accept-proof": taskAct("accept-proof"),
    "task.act.accept-revision": taskAct("accept-revision"),
    "task.act.reject-revision": taskAct("reject-revision"),
    "task.act.route": taskAct("route"),
    "task.act.retry-review": taskAct("retry-review"),
    "task.act.complete": taskAct("complete"),
    "task.act.merge": taskMerge,
    "task.act.land": taskLand,
    "task.land-again": taskLandAgain,
    "task.act.recheck-stopped": taskRecheckStopped,
    "task.act.stop": taskAct("stop"),
    "task.act.stop-carrying": taskAct("stop-carrying"),
    "task.act.pause": taskAct("pause"),
    "task.act.resume-arm": taskAct("resume-arm"),
    "task.act.resume": taskAct("resume"),
    "task.act.block": taskAct("block"),
    "task.act.unblock": taskAct("unblock"),
    "task.act.repair-dependency": taskAct("repair-dependency"),
    "task.act.follow-up": taskAct("follow-up"),
    "run.act.reveal": runReveal,
    "run.act.note": runNote,
    "run.act.comment": runComment,
    "run.act.revise": runRevise,
    "run.act.draft-repair": runDraftRepair,
    "run.act.checks": runFollowUp("checks"),
    "run.act.add-tests": runFollowUp("add-tests"),
    "session.editor-links": sessionEditorLinks,
    "incident.resolve": resolveIncident,
  });
  /** The add page, once more: blank, from a shipped template (`?template=`, as the old task list did), or with a refused
   * filing's own words and status (the draft keeps the project revision it was written against). */
  function newTaskScreen(ctx: HandlerContext, status: number, problem: string | null, draft: TaskComposerPrefill | null, text: string | null = null): Promise<void> | void {
    const { who, response, project } = ctx;
    if (problem !== null && ctx.request.headers["x-toolroll-act"] === "file-task") return answerActInPlace(response, "refused", problem, status);
    // A terminal client's act: the refusal's own words, in place (http.ts refusedInPlace).
    if (problem !== null && refusedInPlace(response, status, problem)) return;
    const chainable = store
      .listTasksScoped(project, undefined, 100, null)
      .filter(one => one.state !== "done" && one.state !== "cancelled" && visible(one.repo))
      .map(one => ({ id: one.id, title: one.title }));
    // A refused draft keeps the task it was to start after, even if the refreshed list no longer carries it.
    const after = draft?.values?.get("after") ?? "";
    if (after !== "" && !chainable.some(one => one.id === after)) chainable.unshift({ id: after, title: "(as submitted)" });
    const chrome = chromeFor(project, "tasks");
    const revision = draft?.values !== undefined ? undefined : who.via === "cookie" ? who.session.projectRevision : 0;
    // Ideas for the project the box starts on: what the first run found there (issues, TODOs), else the safe generic
    // ones while the first run is open; none once someone has filed work and nothing was found.
    const startsOn = draft?.values?.get("repo") ?? project ?? chrome.projects?.[0]?.path ?? null;
    const found = startsOn === null ? null : runtime.firstTasks.get(startsOn)?.found ?? null;
    const ideas = found ?? (runtime.firstRunStepsNow(ctx.now) !== null && !store.hasAnyWork() ? firstTaskSuggestions({ issues: [], todos: [] }) : []);
    const planDefault = defaultChainFor(store, startsOn, ctx.now) === "plan-first";
    const view = newTaskViewData(project, revision, problem, chainable, store.permissionDefault().mode, store.qualityDefault().mode, chrome.projects ?? [], draft, text, ideas, ctx.url.searchParams.get("from")?.slice(0, 300) ?? null, soloNow(store), planDefault);
    return sendScreen(response, status, viewScreen("New task", view, { chrome }));
  }
  /** What the password rule reads for this request (approval-password.ts), the same facts the approve forms read. */
  function fastPasswordFacts(who: Who): PasswordFacts {
    return { passwordless: passwordlessSessionFor(store, who.name), localOwner: who.via === "cookie" && who.authority === "local-owner",
      freshAt: withFreshness("approve-standard", () => freshnessFor(who.name, Date.now(), true))?.at ?? null, returnTo: "/tasks/new" };
  }

  /** Build: the fast start's one write. Every check is made again inside fastStartBuild's transaction. */
  async function buildNow(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.tasksFast);
    if (who.via !== "cookie") return refuse(response, who, 403, "Only a person starts a build this way.", "/tasks/new");
    const preview = body.get("preview") ?? "";
    const row = store.handle.prepare("SELECT repo, title FROM fast_preview WHERE id = ?").get(preview);
    const title = row === undefined ? "" : String(row["title"]);
    if (row !== undefined && !visible(String(row["repo"]))) return refuse(response, who, 403, "That project is outside your access.", "/projects");
    const built = spendingOnlyOnSuccess(() => withFreshness("approve-standard", () => fastStartBuild(store, { preview, digest: body.get("digest") ?? "", actor: who.name, via: "console", password: fastPasswordFacts(who),
      approveNow: (taskId, sawDigest, fast) => approveScope(store, taskId, who.name, now, sawDigest, "", {}, fast) }, now)), result => !result.ok);
    if (!built.ok) return newTaskScreen(ctx, built.reason === "changed" ? 409 : 403, built.message, { title, goal: "", not: "", touches: "", acceptance: "" });
    const actionContext = requestContext.getStore();
    if (actionContext !== undefined) actionContext.createdTask = built.taskId;
    return redirect(response, taskHref(built.taskId));
  }

  /** "Approve it to keep it": a fast start that grew gets a plan for its exact commit, on the ordinary approval. It seals nothing. */
  async function keepGrown(ctx: HandlerContext): Promise<void> {
    const { url, who, response, now, posted } = ctx;
    readForm(posted, CONSOLE_FORMS.keepGrown);
    const act = matchTaskPath(url.pathname, "/keep-grown$");
    if (act === null) return noPage(who, response);
    const kept = keepGrownChange(store, act.taskId, now);
    if (!kept.ok) return taskScreen(response, who, act.taskId, kept.message, 409);
    return redirect(response, taskHref(act.taskId));
  }

  /** Findings, a failed check's repair and evidence (render-follow-through.ts). Nothing here is an approval: a repair is a
   * draft, and its task page asks for the plan's approval as any other. */
  async function followThroughAct(ctx: HandlerContext): Promise<void> {
    const { url, who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.followThrough);
    const act = matchTaskPath(url.pathname, "/follow-through$");
    if (act === null) return noPage(who, response);
    const { taskId } = act;
    // Chat's gate, here too (findings.ts familyInReach): every project in this task's family, not only this page's.
    if (familyInWebReach(store, who, taskId, visible) === null) return refuse(response, who, 403, "That task is outside your access.", "/");
    const local = who.via === "cookie" && who.authority === "local-owner";
    if (local && body.get("act") !== "repair") return refuse(response, who, 403, localOwnerRefusal(store.accountOf(who.name)?.passwordSet === true, taskHref(taskId)).message, taskHref(taskId));
    const number = (name: "finding" | "run" | "capture") => Number(body.get(name) ?? "");
    const back = () => redirect(response, `${taskHref(taskId)}#findings`);
    const refused = (message: string) => taskScreen(response, who, taskId, message, 409);
    /** A finding or a run named by a form must belong to this task's family: this page's project was the one admitted. */
    const ownFinding = () => { const found = getFinding(store, number("finding")); return found !== null && found.familyRoot === familyRootOf(store, taskId) ? found : null; };
    const ownRun = () => runOnTask(store, number("run"), taskId);
    switch (body.get("act")) {
      case "send": {
        const line = body.get("line") ?? "";
        const pointer = body.get("pointer") ?? "";
        const sent = pointer !== "" ? sendReviewFinding(store, taskId, pointer, who.name, now)
          : sendFinding(store, { taskId, source: "person", by: who.name, summary: body.get("note") ?? "", file: body.get("file") || null, line: line === "" ? null : Number(line) }, now);
        return sent.ok ? back() : refused(sent.message);
      }
      case "resend": {
        if (ownFinding() === null) return refused("That finding isn't on this task.");
        const sent = resendFinding(store, number("finding"), now);
        return sent.ok ? back() : refused(sent.message);
      }
      case "close": {
        const roundRaw = (body.get("round") ?? "").trim();
        const runRaw = (body.get("run") ?? "").trim();
        const headRaw = (body.get("head") ?? "").trim();
        const scopeRaw = (body.get("scope_digest") ?? "").trim();
        const expectedRound = roundRaw === "" ? NaN : Number(roundRaw);
        const runId = runRaw === "" ? null : Number(runRaw);
        const closed = store.transact(() => {
          const finding = ownFinding();
          if (!finding || !familyInWebReach(store, who, taskId, visible)) {
            return { ok: false, message: "That finding isn't on this task." };
          }
          return closeFinding(store, {
            id: finding.id, expectedRound, runId, head: headRaw || null, scopeDigest: scopeRaw || null,
            by: who.name, note: body.get("note") ?? "",
          }, now);
        });
        return closed.ok ? back() : refused(closed.message);
      }
      case "repair": {
        if (!ownRun()) return refused(NOT_ON_TASK);
        const started = startCheckRepair(store, evidenceRoot, number("run"), now);
        return started.ok ? redirect(response, taskHref(started.draft)) : refused(started.message);
      }
      case "save-evidence": {
        if (!ownRun()) return refused(NOT_ON_TASK);
        const saved = saveEvidencePair(store, evidenceRoot, { taskId, runId: number("run"), by: who.name }, now);
        return saved.ok ? back() : refused(saved.message);
      }
      case "rerun-evidence": {
        const asked = rerunEvidence(store, taskId, who.name, now);
        return asked.ok ? back() : refused(asked.message);
      }
      case "failing-first-on": askFailingFirst(store, taskId, who.name, now); return back();
      case "failing-first-off": dropFailingFirst(store, taskId); return back();
      case "mark": {
        const capture = providerCapture(store, number("capture"));
        const label = body.get("label");
        if (capture === null || !runOnTask(store, capture.run, taskId) || (label !== "exhausted" && label !== "not-exhausted")) return refused("That capture isn't on this task.");
        labelProviderCapture(store, capture.id, label, who.name);
        return back();
      }
      default: return refused("Reload the page and try again.");
    }
  }

  /**
   * Land on main (everyday-8 #1, local-landing.ts): accepted work onto the project's own branch. Without a key the page
   * shows exactly what would land where, and its one button posts that key back; with the key it lands exactly that, or
   * says what changed. The same authority as Accept: an approver's browser session, or this computer's local owner
   * acting as exactly land-task (the route admits that act; the writer checks it again).
   */
  async function taskLand(ctx: HandlerContext): Promise<void> {
    const { url, who, response, posted, now } = ctx;
    const act = matchTaskPath(url.pathname, "/land$");
    if (act === null) return noPage(who, response);
    const body = readForm(posted, CONSOLE_FORMS.taskLand);
    if (store.isDemo()) return taskScreen(response, who, act.taskId, "The demo lands nothing.", 403);
    const ref = store.lookupRef(act.taskId);
    if (ref === null || !visible(ref.repo) || who.via !== "cookie") return refuse(response, who, 404, "no such task", "/");
    // Every page this shows is the work's own (everyday-9 #7): the family's current version, whose accepted result lands,
    // never an older attempt the form was posted from. Navigation only: what lands is read and proved from act.taskId.
    const shown = store.taskFamilyOf(act.taskId, null, true)?.current.id ?? act.taskId;
    if (ref.repo !== null && publishesThroughPullRequests(store, ref.repo)) return taskScreen(response, who, shown, PULL_REQUESTS_INSTEAD, 409);
    const local = who.authority === "local-owner";
    const principal = local ? null : leadPrincipal(who);
    if (!local && principal === null) return taskScreen(response, who, shown, "Your access changed. Sign in again.", 403);
    const access = { repos: principal !== null ? principal.repos : store.knownRepos().filter(repo => store.accountCanAccess(who.name, repo)) };
    const undo = body.get("undo") === "1";
    const whenClean = body.get("when-clean") === "1";
    const into = (body.get("into") ?? "").trim();
    const options = { root: evidenceRoot, ...(into === "" ? {} : { into }), ...(undo ? { undo: true } : {}) };
    const authority = principal !== null ? { kind: "person" as const, who: principal } : { kind: "local" as const };
    const renderDirtyScreen = (message: string, dirtyFiles: string[]) => sendScreen(response, 409, viewScreen("Checkout has uncommitted changes", {
      kind: "task-land",
      title: "Checkout has uncommitted changes",
      action: `${taskHref(act.taskId)}/land`,
      cancelHref: taskHref(shown),
      lines: [message],
      submitLabel: "Land when clean",
      key: "",
      into,
      undo: false,
      whenClean: true,
      dirtyFiles,
      openPrHref: `${taskHref(shown)}#merge`,
    }, { chrome: chromeFor(ref.repo, "tasks") }));
    const renderUnresolvedScreen = (message: string, unresolved: UnresolvedLanding) => sendScreen(response, 409, viewScreen("Unfinished landing needs attention", {
      kind: "task-land",
      title: "Unfinished landing needs attention",
      action: `${taskHref(act.taskId)}/land`,
      cancelHref: taskHref(shown),
      lines: [message],
      submitLabel: "Finish landing",
      key: "",
      into,
      undo: false,
      unresolved: { intentId: unresolved.intentId, branch: unresolved.branch, commit: unresolved.commit, old: unresolved.old },
    }, { chrome: chromeFor(ref.repo, "tasks") }));
    const resolveAction = (body.get("resolve") ?? "").trim();
    if (resolveAction === "complete" || resolveAction === "rollback" || resolveAction === "dismiss") {
      const intentId = Number(body.get("intent") ?? "");
      const shownIntent = Number.isSafeInteger(intentId) && intentId > 0
        ? { intentId, commit: (body.get("intent-commit") ?? "").trim(), old: (body.get("intent-old") ?? "").trim() }
        : null;
      const resolved = await resolveUnresolvedLanding(store, act.taskId, resolveAction, authority, access, now, { root: evidenceRoot }, shownIntent);
      if (!resolved.ok) {
        if (resolved.reason === "unresolved" && resolved.unresolved !== undefined && !answersInPlace(ctx.request)) {
          return renderUnresolvedScreen(resolved.message, resolved.unresolved);
        }
        return taskScreen(response, who, shown, resolved.message, resolved.reason === "authority" ? 403 : 409);
      }
      if (answersInPlace(ctx.request)) return answerActInPlace(response, "done", resolved.message, 200);
      return redirect(response, `${taskHref(shown)}?said=${encodeURIComponent(resolved.message)}`);
    }
    if (whenClean && !undo) {
      const queued = await queueLandWhenClean(store, act.taskId, into === "" ? {} : { into }, authority, access, now, { root: evidenceRoot });
      if (!queued.ok) return taskScreen(response, who, shown, queued.message, queued.reason === "authority" ? 403 : 409);
      if (answersInPlace(ctx.request)) return answerActInPlace(response, "done", queued.message, 200);
      return redirect(response, `${taskHref(shown)}?said=${encodeURIComponent(queued.message)}`);
    }
    const key = body.get("key") ?? "";
    if (key === "") {
      if (ref.repo !== null) {
        const ready = await reconcileUnfinishedLandings(store, ref.repo, authority, access, now, { root: evidenceRoot });
        if (ready && ready !== true) return taskScreen(response, who, shown, ready.message, 409);
      }
      const read = await readLanding(store, act.taskId, access, now, options);
      if (!read.ok) {
        if (read.reason === "unresolved" && read.unresolved !== undefined && !answersInPlace(ctx.request)) {
          return renderUnresolvedScreen(read.message, read.unresolved);
        }
        if (read.reason === "dirty" && read.dirtyFiles && read.dirtyFiles.length > 0 && !answersInPlace(ctx.request)) {
          return renderDirtyScreen(read.message, read.dirtyFiles);
        }
        return taskScreen(response, who, shown, read.message, 409);
      }
      if (!("plan" in read)) {
        if (answersInPlace(ctx.request)) return answerActInPlace(response, "done", read.landed.reverted === true ? landedLine(read.landed) : `Already on ${read.landed.ref.replace(/^refs\/heads\//, "")} (${read.landed.commit.slice(0, 7)}).`, 200);
        return redirect(response, taskHref(shown));
      }
      const plan = read.plan;
      // The terminal's Land (everyday-9 A4): the same lines and key as the page, for its own confirm; its Enter posts the key.
      if (answersInPlace(ctx.request)) return respond(response, 200, "application/json; charset=utf-8", JSON.stringify({ outcome: "land-terms", key: plan.key, lines: landingWords(plan) }));
      const title = undo ? "Undo landing" : `Land on ${plan.branch}`;
      return sendScreen(response, 200, viewScreen(title, {
        kind: "task-land",
        title,
        action: `${taskHref(act.taskId)}/land`,
        cancelHref: taskHref(shown),
        lines: landingWords(plan),
        submitLabel: undo ? "Undo it" : "Land it",
        key: plan.key,
        into,
        undo,
      }, { chrome: chromeFor(ref.repo, "tasks") }));
    }
    const done = await land(store, act.taskId, { key, ...(into === "" ? {} : { into }), ...(undo ? { undo: true } : {}) }, authority, access, now, { root: evidenceRoot });
    if (!done.ok) {
      if (done.reason === "unresolved" && done.unresolved !== undefined && !answersInPlace(ctx.request)) {
        return renderUnresolvedScreen(done.message, done.unresolved);
      }
      if (done.reason === "dirty" && done.dirtyFiles && done.dirtyFiles.length > 0 && !answersInPlace(ctx.request)) {
        return renderDirtyScreen(done.message, done.dirtyFiles);
      }
      return taskScreen(response, who, shown, done.message, done.reason === "authority" ? 403 : 409);
    }
    if (done.handoff !== null) {
      const words = `Landing commit ${done.commit.slice(0, 7)} is ready. Your project folder has ${done.branch} checked out, so Toolroll didn't touch it. ${handoffWords(done.handoff, done.commit)}`;
      // A browser goes back to the task page (redirect-after-POST), whose landing card reads the kept commit and its exact
      // command from the record: a reload shows it again and lands nothing.
      return answersInPlace(ctx.request) ? answerActInPlace(response, "done", words, 200, done.handoff.command) : redirect(response, `${taskHref(shown)}#land`);
    }
    if (answersInPlace(ctx.request)) return answerActInPlace(response, "done", `${done.kind === "undo" ? "Undone" : "Landed"} on ${done.branch} (${done.commit.slice(0, 7)}).`, 200);
    return redirect(response, taskHref(shown));
  }

  /** Land's address read again by a GET (a reload or Back after the POST): back to the task page's landing card, which
   * reads the saved outcome (a kept commit and its command, or where it landed). Reads no git, lands nothing. Kept last
   * in createTasksHandlers: password-freshness.test.ts pins the functions above by position. */
  async function taskLandAgain(ctx: HandlerContext): Promise<void> {
    const { url, who, response } = ctx;
    const act = matchTaskPath(url.pathname, "/land$");
    if (act === null) return noPage(who, response);
    const ref = store.lookupRef(act.taskId);
    if (ref === null || !visible(ref.repo)) return refuse(response, who, 404, "no such task", "/");
    return redirect(response, `${taskHref(store.taskFamilyOf(act.taskId, null, true)?.current.id ?? act.taskId)}#land`);
  }

  /** Kept at the end of createTasksHandlers so existing function indices stay pinned. */
  async function peekJsonFragment(runId: number, sessionKey: string, editorMode = false): Promise<{ status: number; data: BrowserLivePeek; retryAfter?: number }> {
    const guarded = peekGuards(runId);
    if (!guarded.ok) return { status: 200, data: { kind: "note", message: guarded.message, final: guarded.final === true } };
    const { worktree, epoch, entries } = guarded.admit;
    if ((peekBySession.get(sessionKey) ?? 0) >= PEEK_SESSION_INFLIGHT) {
      return { status: 429, data: { kind: "note", message: "too many live views from this session", final: false }, retryAfter: 10 };
    }
    peekBySession.set(sessionKey, (peekBySession.get(sessionKey) ?? 0) + 1);
    try {
      const seen = await observeWorktree(worktree, entries.entries, PEEK_LIMITS);
      const after = peekGuards(runId);
      if (!after.ok || after.admit.epoch !== epoch) {
        return { status: 200, data: { kind: "note", message: "the checkout changed hands mid-look — nothing is shown", final: false } };
      }
      if (!seen.ok) return { status: 200, data: { kind: "note", message: seen.reason, final: false } };
      const stamp = clock().toISOString().slice(11, 19);
      const sanitize = (path: string): string => {
        const normalized = path.replace(/[\u0000-\u001f\u007f]/g, "");
        return scanForSecrets(normalized).length > 0 ? "[redacted: a credential-shaped name]" : normalized;
      };
      const rowOf = (row: { path: string; detail: string }) => {
        const shown = sanitize(row.path);
        const href = editorMode && shown === row.path ? editorFileHref(worktree, row.path) : null;
        return { path: shown, detail: row.detail, href };
      };
      const changed = seen.rows.filter(one => one.kind === "changed").map(rowOf);
      const deleted = seen.rows.filter(one => one.kind === "deleted").map(rowOf);
      const unchecked = seen.rows.filter(one => one.kind === "unchecked").map(rowOf);
      const addedFiles = aggregateNewNames(seen.newPaths);
      const data: BrowserLivePeek = {
        kind: "snapshot",
        stamp,
        oversized: changed.length + deleted.length + addedFiles.rows.length + unchecked.length > 500,
        empty: changed.length === 0 && deleted.length === 0 && addedFiles.total === 0,
        changed,
        deleted,
        added: {
          total: addedFiles.total,
          rows: addedFiles.rows.map(row => ({ label: sanitize(row.label), collapsed: row.collapsed, count: row.count })),
          omitted: Math.max(0, addedFiles.total - addedFiles.renderedFiles),
        },
        unchecked,
        partial: seen.partial,
        counts: { changed: changed.length, deleted: deleted.length, added: addedFiles.total, unchecked: unchecked.length },
      };
      return { status: 200, data };
    } finally {
      const left = (peekBySession.get(sessionKey) ?? 1) - 1;
      if (left <= 0) peekBySession.delete(sessionKey);
      else peekBySession.set(sessionKey, left);
    }
  }

  return { registrations, showOrder, peekFragment, taskMutation, ciFailingFor, completedRowFor, attemptRowFor, resultRowOf, decisionEvidence, runEvidence, sendArtifact, peekGuards, liveRunIds };
}

/** Put away and Restore one task, and Put away old tasks (docs/plans/task-tidy.md): the preview reads only (GET-quiet);
 * putting away many is an approver's step-up bound to the digest of exactly what the preview showed. Each write
 * re-proves the person's standing inside its own transaction. */
export function createTidyHandlers(runtime: ServerRuntime) {
  const { store, evidenceRoot, sendScreen, chromeFor, visible, authenticateCredential, workAccess, bustBadge } = runtime;

  async function showArchive(ctx: HandlerContext): Promise<void> {
    const { url, who, response, now, project } = ctx;
    const rawQ = (url.searchParams.get("q") ?? "").replace(/[\p{Cc}\p{Cf}]/gu, " ").trim().slice(0, 200);
    const cursor = url.searchParams.get("cursor");
    const explicitProject = url.searchParams.get("project");
    const scope = url.searchParams.get("scope");
    const access = workAccess();
    const lens = scope === "all" ? null : explicitProject !== null && explicitProject !== "" ? explicitProject : project;
    if (lens !== null && !visible(lens)) return refuse(response, who, 403, "That project is outside your access.", "/archive");
    let page: WorkIndexPage;
    try {
      page = workIndexPage(store, now, access, {
        view: "archived",
        limit: 40,
        cursor,
        project: lens,
        query: rawQ === "" ? null : rawQ,
        root: evidenceRoot,
      });
    } catch (error) {
      if (error instanceof WorkIndexCursorError) return refuse(response, who, 400, "This archive page has expired. Open the first page.", "/archive");
      throw error;
    }
    const chrome = chromeFor(lens, "archive", undefined, lens === null ? "all" : "project");
    const known = chrome.projects ?? [];
    const multiProject = known.length > 1 || lens === null;
    const archiveHref = (over: { project?: string | null; all?: boolean; q?: string; cursor?: string | null } = {}): string => {
      const nextProj = over.all === true ? null : over.project === undefined ? lens : over.project;
      const nextQ = over.q === undefined ? rawQ : over.q;
      const nextCursor = over.cursor === undefined ? null : over.cursor;
      const params = new URLSearchParams();
      if (nextProj === null && project !== null) params.set("scope", "all");
      else if (nextProj !== null && (over.project !== undefined || explicitProject !== null)) params.set("project", nextProj);
      if (nextQ !== "") params.set("q", nextQ);
      if (nextCursor !== null) params.set("cursor", nextCursor);
      const qs = params.toString();
      return qs === "" ? "/archive" : `/archive?${qs}`;
    };
    const returnTo = archiveHref({});
    const canPutAway = who.via === "cookie" && who.role === "approver";
    const rows = page.items.flatMap(row => {
      if (row.archived === undefined) return [];
      return [{
        id: row.rootId,
        title: row.title,
        href: taskHref(row.rootId),
        project: multiProject || row.repo === null ? (row.repo === null ? "Unplaced" : projectName(row.repo)) : null,
        by: row.archived.by,
        byKind: row.archived.byKind,
        reason: row.archived.reason,
        at: row.archived.at,
        age: relativeAge(row.archived.at, now),
        restore: canPutAway ? { action: `${taskHref(row.rootId)}/restore`, returnTo } : null,
      }];
    });
    const projects = known.length < 2 ? null : [
      { key: "", label: "All", href: archiveHref({ all: true }), active: lens === null },
      ...known.map(one => ({ key: one.path, label: one.name, href: archiveHref({ project: one.path }), active: lens === one.path })),
    ];
    return sendScreen(response, 200, viewScreen("Archive", {
      kind: "archive",
      q: rawQ,
      project: lens,
      projects,
      totalCount: page.totals.archived,
      rows,
      pages: {
        first: cursor !== null ? archiveHref({ cursor: null }) : null,
        next: page.nextCursor === null ? null : archiveHref({ cursor: page.nextCursor }),
      },
      putAway: canPutAway ? { label: "Archive old tasks", href: "/tasks/archive" } : null,
    }, { chrome }));
  }

  async function showPutAway(ctx: HandlerContext): Promise<void> {
    const { url, who, response, now, project } = ctx;
    const days = tidyDays(url.searchParams.get("days"));
    if (days === null) return refuse(response, who, 400, "Choose a number of days from 1 to 365.", "/tasks/archive");
    const releases = releaseFactsOf(store);
    const items = tidyPreview(store, now, { releases, days, access: workAccess() });
    return sendScreen(response, 200, viewScreen("Archive old tasks", {
      kind: "archive-tasks",
      days,
      digest: tidyDigest(items, days),
      problem: url.searchParams.get("problem"),
      releasesSkipped: releases.problem,
      groups: tidyGroups(items, days).map(g => ({
        rule: g.rule,
        label: g.label,
        items: g.items.map(item => ({
          taskId: item.taskId,
          title: item.title,
          reason: item.reason,
          repoName: item.repo === null ? null : projectName(item.repo),
          versionsCount: item.members.length,
        })),
      })),
    }, { chrome: chromeFor(project, "work"), ...(items.length > 0 ? { sensitive: true } : {}) }));
  }

  async function applyPutAway(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.tasksPutAway);
    const days = tidyDays(body.get("days"));
    const back = (problem: string): void => redirect(response, `/tasks/archive?${new URLSearchParams({ ...(days === null || days === TIDY_DEFAULT_DAYS ? {} : { days: String(days) }), problem })}`);
    if (days === null) return back("Choose a number of days from 1 to 365.");
    if (!authenticateCredential(who, body.get("password") ?? "").ok) return back("Enter your Toolroll password to archive these.");
    const done = applyTidy(store, now, { by: who.name, days, digest: body.get("digest") ?? "", only: body.getAll("task"), releases: releaseFactsOf(store), access: workAccess() });
    if (!done.ok) return back(done.message);
    bustBadge();
    return redirect(response, "/?view=archived");
  }

  const oneTask = (kind: "archive" | "restore") => async (ctx: HandlerContext): Promise<void> => {
    const { url, who, response, now, posted } = ctx;
    const act = matchTaskPath(url.pathname, `/${kind}$`);
    if (act === null) return refuse(response, who, 404, "There's no page at this address.", "/");
    const body = readForm(posted, kind === "archive" ? CONSOLE_FORMS.taskArchive : CONSOLE_FORMS.taskRestore);
    const version = kind === "archive" ? body.get("version") : null;
    let changed = false;
    const standing = (refs: readonly number[], itemRepos: readonly (string | null)[] = []) => {
      const taskRepos = [...new Set(refs.map(ref => store.refById(ref)?.repo ?? null))];
      for (const taskRepo of taskRepos.length > 0 ? taskRepos : [familyRepoOf(store, refs)]) {
        if (!visible(taskRepo)) return `${who.name} can't put away or restore tasks in this project.`;
        const taskBlocked = approverStandsNow(store, who.name, taskRepo);
        if (taskBlocked !== null) return taskBlocked;
      }
      for (const itemRepo of itemRepos) {
        if (!visible(itemRepo) || approverStandsNow(store, who.name, itemRepo) !== null) {
          return `${who.name} can't restore this task because its linked Roadmap item is outside their projects.`;
        }
      }
      if (version != null && version !== archiveVersionOf(store, refs)) {
        changed = true;
        return "This task changed. Review it again.";
      }
      return null;
    };
    const done = kind === "archive"
      ? archiveTaskFamily(store, act.taskId, { by: who.name, byKind: "person", rule: null, reason: (body.get("reason") ?? "").trim() || "Put away by hand" }, now, { guard: standing })
      : restoreTaskFamily(store, act.taskId, who.name, now, standing);
    if (!done.ok && changed && answersInPlace(ctx.request)) return answerActInPlace(response, "refused", done.message, 409);
    if (!done.ok) return refuse(response, who, done.reason === "unknown-task" ? 404 : done.reason === "blocked" ? 403 : 409, done.message, taskHref(act.taskId));
    bustBadge();
    if (version != null && answersInPlace(ctx.request)) return answerActInPlace(response, "done", "Archived.", 200);
    const to = safeReturn(body.get("return"));
    return redirect(response, to === "/" ? taskHref(act.taskId) : to);
  };

  function parseMovePayload(posted: URLSearchParams, singleTaskId: string | null):
    | { ok: true; json: boolean; taskIds: string[]; itemId: string | null; reason: string | null; digest: string | null; returnTo: string | null }
    | { ok: false; message: string } {
    const rawJson = jsonBodyOf(posted);
    if (rawJson !== null) {
      if (!rawJson.ok) return { ok: false, message: "Malformed JSON body." };
      const data = rawJson.data;
      const rawIds = singleTaskId !== null
        ? [singleTaskId]
        : Array.isArray(data.taskIds)
          ? data.taskIds.filter((v): v is string => typeof v === "string" && v.trim() !== "").map(v => v.trim())
          : [];
      const itemId = typeof data.itemId === "string" && data.itemId.trim() !== "" ? data.itemId.trim() : null;
      const reason = typeof data.reason === "string" ? data.reason : null;
      const digest = typeof data.digest === "string" && data.digest.trim() !== "" ? data.digest.trim() : null;
      if (rawIds.length === 0 || rawIds.length > 100) return { ok: false, message: "Select 1 to 100 tasks to move." };
      if (itemId !== null && parseRoadmapItemId(itemId) === null) return { ok: false, message: "Choose a valid Roadmap item (rm-N)." };
      return { ok: true, json: true, taskIds: [...new Set(rawIds)], itemId, reason, digest, returnTo: null };
    }
    if (singleTaskId === null) return { ok: false, message: "JSON body required." };
    const body = readForm(posted, CONSOLE_FORMS.taskMoveToRoadmap);
    const itemIdRaw = (body.get("itemId") ?? "").trim();
    const itemId = itemIdRaw === "" ? null : itemIdRaw;
    if (itemId !== null && parseRoadmapItemId(itemId) === null) return { ok: false, message: "Choose a valid Roadmap item (rm-N)." };
    const reason = body.get("reason");
    const digestRaw = (body.get("digest") ?? "").trim();
    return { ok: true, json: false, taskIds: [singleTaskId], itemId, reason, digest: digestRaw === "" ? null : digestRaw, returnTo: body.get("return") };
  }

  async function previewMove(ctx: HandlerContext): Promise<void> {
    const { response, now, posted } = ctx;
    const parsed = parseMovePayload(posted, null);
    if (!parsed.ok) return respond(response, 400, "application/json", JSON.stringify({ ok: false, error: "usage", message: parsed.message }));
    const res = previewMoveToRoadmap(store, now, { taskIds: parsed.taskIds, itemId: parsed.itemId, reason: parsed.reason, access: workAccess() });
    if (!res.ok) {
      return respond(response, res.status, "application/json", JSON.stringify({ ok: false, error: res.error, message: res.message }));
    }
    return respond(response, 200, "application/json", JSON.stringify({ ok: true, preview: res.preview }));
  }

  const applyMove = (single: boolean) => async (ctx: HandlerContext): Promise<void> => {
    const { url, who, response, now, posted } = ctx;
    const act = single ? matchTaskPath(url.pathname, "/move-to-roadmap$") : null;
    if (single && act === null) return refuse(response, who, 404, "There's no page at this address.", "/");
    const parsed = parseMovePayload(posted, act?.taskId ?? null);
    if (!parsed.ok) {
      if (!single || jsonBodyOf(posted) !== null) return respond(response, 400, "application/json", JSON.stringify({ ok: false, error: "usage", message: parsed.message }));
      return refuse(response, who, 400, parsed.message, act !== null ? taskHref(act.taskId) : "/");
    }
    if (who.via !== "cookie" || who.role !== "approver") {
      return respond(response, 403, "application/json", JSON.stringify({ ok: false, error: "not-an-approver", message: "Only an approver can move tasks to the Roadmap." }));
    }
    if (who.authority === "local-owner" && localActNow(store, "roadmap-manage") === null) {
      const msg = localOwnerRefusal(store.accountOf(who.name)?.passwordSet === true, act !== null ? taskHref(act.taskId) : "/").message;
      if (parsed.json) return respond(response, 403, "application/json", JSON.stringify({ ok: false, error: "local-owner-refused", message: msg }));
      return refuse(response, who, 403, msg, act !== null ? taskHref(act.taskId) : "/");
    }
    const access = workAccess();
    const done = moveTasksToRoadmap(store, {
      person: who.name,
      agent: null,
      role: "approver",
      createdVia: "console",
      repos: access.repos,
      includeUnscoped: access.principal === "operator" && access.includeUnplaced === true,
      now,
    }, {
      taskIds: parsed.taskIds,
      itemId: parsed.itemId,
      reason: parsed.reason,
      ...ownWords(who.via === "cookie"),
      digest: parsed.digest,
      requireDigest: !single || parsed.digest !== null,
    });
    if (!done.ok) {
      if (parsed.json) {
        return respond(response, done.status, "application/json", JSON.stringify({
          ok: false, error: done.error, message: done.message,
          ...(done.preview === undefined ? {} : { digest: done.preview.digest, skipped: done.preview.skipped, preview: done.preview }),
        }));
      }
      return refuse(response, who, done.status, done.message, act !== null ? taskHref(act.taskId) : "/");
    }
    bustBadge();
    if (parsed.json) {
      const first = done.moved[0] ?? null;
      return respond(response, 200, "application/json", JSON.stringify({
        ok: true,
        moved: done.moved,
        skipped: done.skipped,
        digest: done.digest,
        ...(first === null ? {} : { itemId: first.itemId, itemHref: `/roadmap/${encodeURIComponent(first.itemId)}` }),
      }));
    }
    const to = safeReturn(parsed.returnTo);
    return redirect(response, to === "/" && act !== null ? taskHref(act.taskId) : to);
  };

  return {
    "archive.page": showArchive,
    "tasks.archive": showPutAway,
    "work.put-away": async (ctx: HandlerContext) => retiredRedirect("work.put-away", ctx.url, ctx.response),
    "work.put-away.apply": applyPutAway,
    "task.act.archive": oneTask("archive"),
    "task.act.restore": oneTask("restore"),
    "task.act.move-to-roadmap": applyMove(true),
    "work.move-to-roadmap.preview": previewMove,
    "work.move-to-roadmap": applyMove(false),
  };
}

/** A retired page's GET alias: a plain 302 (the shared 303 helper belongs to POST landings), as pages.ts morningAlias. */
function redirectGet(response: ServerResponse, to: string): void {
  response.writeHead(302, { ...SAFETY, Location: to });
  response.end();
}



/**
 * Easy-start C1 (N1): the two writes a page load used to make, as keyed POSTs the shell sends (wave 1c wires the
 * browser). `agents.seen`: a finished result this person opened leaves their unread Done. `agents.watch`: hold (on each
 * keep-alive) or release (on unload) the short lease that quiets chat pings while this person's page shows the agent.
 * Each re-proves the run is in the person's projects; a reply carries nothing else.
 */
function createAgentSignalHandlers(runtime: ServerRuntime) {
  const { store, runVisible } = runtime;
  const answer = (response: ServerResponse, status: number, ok: boolean) => respond(response, status, "application/json", JSON.stringify({ ok }));
  const visibleRun = (who: HandlerContext["who"], raw: string | null) => {
    const id = raw !== null && /^[1-9][0-9]{0,14}$/.test(raw) ? Number(raw) : null;
    const run = id === null ? null : store.getRun(id);
    const repo = run === null ? null : store.refForId(run.taskRef)?.repo ?? null;
    return run === null || !runVisible(run) || !store.accountCanAccess(who.name, repo) ? null : run;
  };
  async function agentSeen(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const run = visibleRun(who, readForm(posted, CONSOLE_FORMS.agentSeen).get("run"));
    if (run === null) return answer(response, 404, false);
    // Only once it finished: a page shown while it ran saw no finished version (cockpit §3).
    if (run.finishedAt === null) return answer(response, 409, false);
    const viewer = { name: who.name, generation: who.via === "cookie" ? who.session.generation : who.generation };
    const result = recordThreadOpening(store, viewer, "task:" + store.refForId(run.taskRef)?.externalId,
      { finished: run.id }, now, {}, runtime.visible, () => visibleRun(who, String(run.id)) !== null);
    return result ? answer(response, 200, true) : answer(response, 404, false);
  }
  async function agentWatch(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.agentWatch);
    const view = body.get("view") ?? "", op = body.get("op");
    if (!AGENT_VIEW_ID.test(view) || (op !== "hold" && op !== "release")) return answer(response, 400, false);
    if (op === "release") { releaseOwnAgentView(store, view, who.name, now); return answer(response, 200, true); }
    const run = visibleRun(who, body.get("run"));
    if (run === null) return answer(response, 404, false);
    const held = holdOwnAgentView(store, view, who.name, run.id, now);
    return answer(response, held ? 200 : 409, held);
  }
  return { "agents.seen": agentSeen, "agents.watch": agentWatch };
}

/**
 * One-tap release approval (docs/plans/trusted-release-reports.md, slice A): the sheet (`/t/<id>/release`), the push's
 * opaque locator (`/approve/<task ref>`, a GET that only redirects to the sheet) and the sheet's approval, which the
 * task approval POST hands here once its shared checks (cookie session, CSRF and the browser key at admission, the
 * single-use nonce, a password or a standing proof) passed. The approval itself is the shared card wrapper around the
 * unchanged approve() (release-approval.ts approveReleaseCard).
 */
export function createReleaseSheetHandlers(runtime: ServerRuntime) {
  const { store, sendScreen, chromeFor, visible, mintApprovalNonce, clock, authenticateCredential } = runtime;
  const missing = (who: Who, response: ServerResponse) => refuse(response, who, 404, "There's no release waiting for approval at this address.", "/work");
  /** What this person's iPhone can do for a release: connect, sign with a passkey, and be notified. */
  const phoneOf = (name: string) => {
    const identity = store.workspaceIdentity();
    return {
      access: phoneAccessEnabled(store.handle),
      paired: listPairedDevices(store.handle).some(d => d.accountName === name && d.activatedAt !== null && d.revokedAt === null && d.recoveryGeneration === identity.recoveryGeneration),
      passkey: listActiveAccountPasskeys(store.handle, identity.id, name, identity.recoveryGeneration).length > 0,
      notified: listActivePushTokens(store, { kind: "alert", approver: name }).length > 0 && canSendApns(store, runtime.options.configDir),
    };
  };

  /** The sheet, with a problem said where it happened. */
  function sheetScreen(ctx: Pick<HandlerContext, "who" | "response" | "project">, taskId: string, problem: string | null, status: number): void {
    const { who, response, project } = ctx;
    const ref = store.lookupRef(taskId);
    if (ref === null || !visible(ref.repo) || !store.accountCanAccess(who.name, ref.repo)) return missing(who, response);
    const built = releaseApprovalCard(store, taskId, { evidenceRoot: runtime.evidenceRoot, now: clock() });
    if (!built.ok) return missing(who, response);
    const card = built.card;
    const open = card.approved === null && card.refusal === null;
    // This computer's local owner can't approve a release: the full sign-in comes first (scope.ts localApprovalEligible).
    const local = who.via === "cookie" && who.authority === "local-owner" ? localOwnerRefusal(store.accountOf(who.name)?.passwordSet === true, releaseSheetHref(taskId)) : null;
    const nonce = open && local === null && who.via === "cookie" && who.role === "approver" ? mintApprovalNonce(who.name, taskId, card.digest) : "";
    const phone = phoneOf(who.name), hasPasskey = phone.passkey, hasPhone = phone.access && phone.paired;
    const held = who.role === "approver" ? autoPublishHeld(store, taskId) : null;
    // Releases ALWAYS require a live exact-action passkey: never promise passwordless or a remembered password.
    const view = releaseSheetViewData({ card, nonce, facts: { passwordless: false, remembered: false }, local, problem, held, hasPasskey, hasPhone });
    const sensitive = held !== null;
    return sendScreen(response, status, viewScreen(`Release ${card.seal.identity.packageVersion}`, view, { chrome: chromeFor(project ?? ref.repo, "work"), ...(sensitive ? { sensitive: true } : {}) }));
  }

  async function showSheet(ctx: HandlerContext): Promise<void> {
    const task = matchTaskPath(ctx.url.pathname, "/release$");
    if (task === null) return missing(ctx.who, ctx.response);
    return sheetScreen(ctx, task.taskId, null, 200);
  }

  /** The push's locator: proved a release in the person's projects from the plane's own state, then only redirected. */
  async function locate(ctx: HandlerContext): Promise<void> {
    const { who, response, url } = ctx;
    const raw = /^\/approve\/([1-9][0-9]{0,14})$/.exec(url.pathname)?.[1];
    const ref = raw === undefined ? null : store.refForId(Number(raw));
    if (ref === null || ref.backend !== "built-in" || !visible(ref.repo) || !store.accountCanAccess(who.name, ref.repo) || releaseTaskOf(store, ref.externalId) === null) return missing(who, response);
    return redirect(response, releaseSheetHref(ref.externalId));
  }

  /** The sheet's Approve release, after the approval POST's shared checks. */
  function approveFromSheet(ctx: Pick<HandlerContext, "who" | "response" | "project">, taskId: string, cardDigest: string, token: string, passkey?: PasskeyActionProof): void {
    const { who, response } = ctx;
    const now = clock();
    const answer = spendingOnlyOnSuccess(
      () => withFreshness("approve-standard", () => approveReleaseCard(store, { taskId, cardDigest, now, evidenceRoot: runtime.evidenceRoot, approveNow: (_, digest) => approvePlan(store, runtime.evidenceRoot, taskId, who.name, now, digest, token, { passkey }) })),
      result => !result.ok && !(result.reason === "approve" && result.result.reason === "second-approver" && !result.result.already));
    if (answer.ok) return redirect(response, releaseSheetHref(taskId));
    if (answer.reason !== "approve") return sheetScreen(ctx, taskId, answer.message, answer.reason === "not-release" ? 404 : 409);
    const refused = answer.result;
    if (refused.reason === "second-approver") return sheetScreen(ctx, taskId, gateWords({ verdict: "vote", have: refused.have, need: 2, already: refused.already }), 200);
    if (refused.reason === "policy") return sheetScreen(ctx, taskId, refused.message, 403);
    return sheetScreen(ctx, taskId, approveRefusalWords(refused.reason), refused.reason === "changed" || refused.reason === "unrouted" ? 409 : 403);
  }

  /** A held automatic release goes on: a person only, proved now. The watch then resumes it (release-next.ts). */
  async function goOn(ctx: HandlerContext): Promise<void> {
    const { who, url, posted, now, response } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.releaseGoOn);
    const task = matchTaskPath(url.pathname, "/release/go-on$");
    if (task === null || who.via !== "cookie") return missing(who, response);
    const ref = store.lookupRef(task.taskId);
    if (ref === null || !visible(ref.repo)) return missing(who, response);
    if (!authenticateCredential(who, body.get("password") ?? "", ref.repo).ok) return sheetScreen(ctx, task.taskId, "Enter your Toolroll password to let this release go on.", 403);
    const allowed = allowAutoPublish(store, { taskId: task.taskId, by: who.name, now });
    if (!allowed.ok) return sheetScreen(ctx, task.taskId, allowed.why, 409);
    return redirect(response, releaseSheetHref(task.taskId));
  }

  /** POST /release/start (plan-v2 §Slice B #4): Start a release from the console without a terminal. Kept last to preserve ordinals. */
  async function startRelease(ctx: HandlerContext): Promise<void> {
    const { who, posted, now, response, request } = ctx;
    if (who.via !== "cookie") return refuse(response, who, 403, "Only an approver signed in here can start a release.", "/work");
    const body = readForm(posted, CONSOLE_FORMS.releaseStart);
    const repoGiven = (body.get("repo") ?? "").trim();
    const repo = repoGiven !== "" ? repoGiven : (runtime.managedRepos().find(one => visible(one) && store.accountCanAccess(who.name, one)) ?? "");
    if (repo === "" || !visible(repo) || !runtime.managedRepos().includes(repo)) {
      return answersInPlace(request)
        ? answerActInPlace(response, "refused", "Choose a project available to your account.", 403)
        : refuse(response, who, 403, "Choose a project available to your account.", "/work");
    }
    const started = startReleaseAction(store, {
      repo,
      actor: who.name,
      version: body.get("version"),
      branch: body.get("branch"),
      full: body.get("full") === "1",
      now,
    }, runtime.options.releaseStart);
    if (!started.ok) {
      return answersInPlace(request)
        ? answerActInPlace(response, "refused", started.message, started.status)
        : refuse(response, who, started.status, started.message, "/work");
    }
    if (answersInPlace(request)) return answerActInPlace(response, "done", started.message, 200);
    return redirect(response, `/work?said=${encodeURIComponent(started.message)}`);
  }

  /** POST /t/:id/release/passkey/challenge (Codex slice B finding 8): mint a live WebAuthn challenge bound to {approve, taskId, sawDigest}. Kept last to preserve ordinals. */
  async function passkeyChallenge(ctx: HandlerContext): Promise<void> {
    const { who, url, posted, now, response, request } = ctx;
    const task = matchTaskPath(url.pathname, "/release/passkey/challenge$");
    if (task === null || who.via !== "cookie" || who.authority !== "full" || who.role !== "approver") {
      return respond(response, 403, "application/json; charset=utf-8", JSON.stringify({ ok: false, error: "Sign in with your full account to approve a release with your passkey." }));
    }
    const ref = store.lookupRef(task.taskId);
    if (ref === null || !visible(ref.repo) || !store.accountCanAccess(who.name, ref.repo)) {
      return respond(response, 404, "application/json; charset=utf-8", JSON.stringify({ ok: false, error: "There's no release waiting for approval at this address." }));
    }
    const built = releaseApprovalCard(store, task.taskId, { evidenceRoot: runtime.evidenceRoot, now: clock() });
    if (!built.ok) {
      return respond(response, 404, "application/json; charset=utf-8", JSON.stringify({ ok: false, error: "There's no release waiting for approval at this address." }));
    }
    const card = built.card;
    if (card.approved !== null || card.refusal !== null) {
      return respond(response, 409, "application/json; charset=utf-8", JSON.stringify({ ok: false, error: card.refusal ?? "This release is already approved." }));
    }
    const body = readForm(posted, CONSOLE_FORMS.releasePasskeyChallenge);
    const seenDigest = (body.get("digest") ?? "").trim();
    if (seenDigest !== card.digest) {
      return respond(response, 409, "application/json; charset=utf-8", JSON.stringify({ ok: false, error: "This release changed since the page loaded. Reload and try again." }));
    }
    const target = consoleWebAuthnTarget(request);
    if (target === null) {
      return respond(response, 400, "application/json; charset=utf-8", JSON.stringify({ ok: false, error: "Couldn't verify the browser origin for a passkey prompt." }));
    }
    const identity = store.workspaceIdentity();
    const passkeys = listActiveAccountPasskeys(store.handle, identity.id, who.name, identity.recoveryGeneration);
    if (passkeys.length === 0) {
      return respond(response, 409, "application/json; charset=utf-8", JSON.stringify({ ok: false, error: "No passkey is active for your account yet. Set one up in Settings → Phone, or use Approve on your iPhone." }));
    }
    const builtChallenge = buildActionChallenge({
      workspaceId: identity.id,
      recoveryGeneration: identity.recoveryGeneration,
      accountName: who.name,
      deviceId: CONSOLE_PASSKEY_DEVICE_ID,
      binding: { verb: "approve", taskId: task.taskId, sawDigest: card.approvalDigest },
    });
    savePasskeyChallenge(store.handle, {
      challenge: builtChallenge.challenge,
      kind: "approve",
      workspaceId: identity.id,
      accountName: who.name,
      deviceId: CONSOLE_PASSKEY_DEVICE_ID,
      recoveryGeneration: identity.recoveryGeneration,
      bindingJson: builtChallenge.bindingJson,
      expiresAt: new Date(now.getTime() + PASSKEY_CHALLENGE_TTL_MS).toISOString(),
    });
    return respond(response, 200, "application/json; charset=utf-8", JSON.stringify({
      ok: true,
      challenge: builtChallenge.challenge,
      rpId: target.rpId,
      userVerification: "required",
      deviceId: CONSOLE_PASSKEY_DEVICE_ID,
      digest: card.digest,
      allowCredentials: passkeys.map(k => ({ id: k.credentialId, type: "public-key" as const })),
    }));
  }

  /** POST /t/:id/release/push-phone (Codex slice B finding 8): send the companion release-approval push to the owner's iPhone. Kept last to preserve ordinals. */
  async function pushPhone(ctx: HandlerContext): Promise<void> {
    const { who, url, posted, now, response } = ctx;
    const task = matchTaskPath(url.pathname, "/release/push-phone$");
    if (task === null || who.via !== "cookie" || who.role !== "approver") {
      return respond(response, 403, "application/json; charset=utf-8", JSON.stringify({ ok: false, error: "Sign in as an approver to send a release approval to your iPhone." }));
    }
    const ref = store.lookupRef(task.taskId);
    if (ref === null || !visible(ref.repo) || !store.accountCanAccess(who.name, ref.repo)) {
      return respond(response, 404, "application/json; charset=utf-8", JSON.stringify({ ok: false, error: "There's no release waiting for approval at this address." }));
    }
    const built = releaseApprovalCard(store, task.taskId, { evidenceRoot: runtime.evidenceRoot, now: clock() });
    if (!built.ok) {
      return respond(response, 404, "application/json; charset=utf-8", JSON.stringify({ ok: false, error: "There's no release waiting for approval at this address." }));
    }
    const card = built.card;
    if (card.approved !== null || card.refusal !== null) {
      return respond(response, 409, "application/json; charset=utf-8", JSON.stringify({ ok: false, error: card.refusal ?? "This release is already approved." }));
    }
    const body = readForm(posted, CONSOLE_FORMS.releasePushPhone);
    const seenDigest = (body.get("digest") ?? "").trim();
    if (seenDigest !== "" && seenDigest !== card.digest) {
      return respond(response, 409, "application/json; charset=utf-8", JSON.stringify({ ok: false, error: "This release changed since the page loaded. Reload and try again." }));
    }
    const phone = phoneOf(who.name);
    const first = !phone.paired ? "Pair your iPhone" : !phone.access ? "Turn on phone access" : !phone.passkey ? "Turn on iPhone approvals" : null;
    if (first !== null) return respond(response, 409, "application/json; charset=utf-8", JSON.stringify({ ok: false, error: `${first} in Settings → Phone first.` }));
    noteReleaseReady(store, { taskId: task.taskId, now, to: who.name });
    const message = phone.notified
      ? "Sent to your iPhone. Open it there to approve with your passkey."
      : "Notifications to your iPhone aren't set up. Open Toolroll on it and choose this release under Needs you.";
    return respond(response, 200, "application/json; charset=utf-8", JSON.stringify({ ok: true, hasPhone: true, message }));
  }

  return { routes: { "task.release": showSheet, "task.release.go-on": goOn, "release.locate": locate, "release.start": startRelease, "task.release.passkey-challenge": passkeyChallenge, "task.release.push-phone": pushPhone }, sheetScreen, approveFromSheet };
}

/** What a plan approval asked in place came to (live-pages-and-home.md B2.3): approved; a first yes on protected work
 * recorded; approved but building again did not start; or refused, with nothing changed. */
export type ApprovalOutcome = "approved" | "vote" | "approved-not-rebuilt" | "refused";

/** The answer to an approval asked in place: its named outcome and the same words the page would show, as JSON. Written
 * only after the approve route's proofs, by the caller that knows the outcome. */
function answerApprovalInPlace(response: ServerResponse, outcome: ApprovalOutcome, words: string, status: number): void {
  respond(response, status, "application/json; charset=utf-8", JSON.stringify({ outcome, words }));
}

/**
 * The task page's plan button for the laptop's local owner (local-owner slice 2): bound to the planning source the page
 * read (the form's hidden `source`), never the task as it is now; the writer (local-owner-acts.ts) proves the rest in one
 * transaction. No mode pre-authorization and no pins: the full session's road above is never reached from here.
 */
function localOwnerPlan(store: Store, taskId: string, source: string | null | undefined, now: Date, root: string): { ok: true } | { ok: false; status: number; message: string } {
  if (typeof source !== "string" || !/^[a-f0-9]{64}$/.test(source)) return { ok: false, status: 409, message: LOCAL_TASK_CHANGED };
  const done = requestPlanAsLocalOwner(store, taskId, source, now, root);
  return done.ok ? { ok: true } : { ok: false, status: done.reason === "local-owner" || done.reason === "refused" ? 403 : 409, message: done.message };
}

/**
 * Retry for the laptop's local owner (local-owner slice 3): bound to the build and the approved plan the page read (the
 * form's hidden `run` and `digest`), never the task as it is now; the writer proves the rest in one transaction. A form
 * that carries neither (an older page) is refused, never bound to whatever is current.
 */
function localOwnerRetry(store: Store, taskId: string, run: string | null | undefined, digest: string | null | undefined, now: Date): { ok: true; replayed: boolean } | { ok: false; status: number; message: string } {
  if (typeof run !== "string" || !/^[1-9][0-9]{0,14}$/.test(run) || typeof digest !== "string" || !/^[a-f0-9]{32}$/.test(digest)) return { ok: false, status: 409, message: LOCAL_TASK_CHANGED };
  const done = retryAsLocalOwner(store, taskId, { run: Number(run), digest }, now);
  return done.ok ? { ok: true, replayed: done.replayed } : { ok: false, status: done.reason === "local-owner" || done.reason === "refused" || done.reason === "limit" ? 403 : 409, message: done.message };
}

/** An act's answer in place (Work's panel, the one-workspace plan S2a): `x-toolroll-act: in-place` asked for a small
 * JSON outcome instead of a page or a redirect. Read only after every proof and the write itself: it shapes the answer,
 * never the decision. `done`: the act was kept; `refused`: nothing changed, and `words` say why. `command`: the exact
 * command the words name, which Toolroll wrote from its own records, for a terminal to show whole on its own line
 * (everyday-9 C2); omitted when there is none, or none could be written safely. */
function answerActInPlace(response: ServerResponse, outcome: "done" | "refused", words: string, status: number, command: string | null = null): void {
  respond(response, status, "application/json; charset=utf-8", JSON.stringify(command === null ? { outcome, words } : { outcome, words, command }));
}



/** A note to the agent a browser session filed (one-workspace S5): in the same transaction, the words its own person typed
 * (`words`: their field's text only, never what the page filled in or what a reply answers) are recorded as theirs, the
 * one road that may later quote them. `question`: the agent's question a reply answers, kept apart from the quote. Any
 * other caller files the note unrecorded. */
function typedSteer<T extends { ok: boolean; id?: number }>(store: Store, who: Who, file: () => T, now: Date, words: string | null, question: string | null = null): T {
  return store.transact(() => {
    const filed = file();
    if (filed.ok && typeof filed.id === "number" && who.via === "cookie") markTypedByPerson(store, { steer: filed.id }, who.name, words, now, question);
    return filed;
  });
}

/** A note as the agent receives it: what the page filled in for the person (`context`: a retry's suggestion, a check's
 * failure, a quoted requirement), then what they typed. Either may be empty. */
function withContext(context: string | null, typed: string): string {
  return [(context ?? "").trim(), typed.trim()].filter(one => one !== "").join("\n\n");
}

/** The most "You said" quotes a result reads (one-workspace S5): the newest; the page folds all but a few. */
const YOU_SAID_CAP = 8;

/**
 * Build's offer to a terminal client (the terminal workbench's New task, solo-workbench plan T1): the exact terms a
 * small task would be approved on, and the preview and digest its Build posts to POST /tasks/fast, as
 * `{ outcome: "terms", preview, digest, terms: [{ label, words }] }` — the offer the page shows, as data. Nothing is
 * filed or approved here; Build re-proves the preview and digest as it does for the page.
 */
function answerTermsInPlace(response: ServerResponse, offer: { preview: string; digest: string; terms: ReadonlyArray<readonly [string, string]> }): void {
  respond(response, 200, "application/json; charset=utf-8", JSON.stringify({ outcome: "terms", preview: offer.preview, digest: offer.digest, terms: offer.terms.map(([label, words]) => ({ label, words })) }));
}

/** A Retry whose displayed build or plan moved on before the press (requeueTask's pins). */
const TASK_CHANGED_SINCE = "This task changed since you looked. Review it again.";

// ---- Plan again (the stranger test, round 10; plan-task-loop v2, S2). Kept last. -----------------------------------------

/** The form's Plan again pins, read strictly: an incident id and a planning source. Null when either is malformed. */
function planAgainPins(incident: string | null | undefined, source: string | null | undefined): { incident: number; source: string } | null {
  if (typeof incident !== "string" || !/^[1-9][0-9]{0,14}$/.test(incident) || typeof source !== "string" || !/^[a-f0-9]{64}$/.test(source)) return null;
  return { incident: Number(incident), source };
}

/** Plan again for the laptop's local owner: bound to the incident and planning source the page read; the writer
 * (local-owner-acts.ts planAgainAsLocalOwner) proves the rest in one transaction. */
function localOwnerPlanAgain(store: Store, taskId: string, incident: string | null | undefined, source: string | null | undefined, now: Date): { ok: true } | { ok: false; status: number; message: string } {
  const pins = planAgainPins(incident, source);
  if (pins === null) return { ok: false, status: 409, message: LOCAL_TASK_CHANGED };
  const done = planAgainAsLocalOwner(store, taskId, pins, now);
  return done.ok ? { ok: true } : { ok: false, status: done.reason === "local-owner" || done.reason === "refused" ? 403 : 409, message: done.message };
}

/**
 * Plan again for a password session (an approver, as the route's act scope already proved): the same store.ts planAgain,
 * bound to the incident and planning source the page read, with the person recorded. It leaves any pre-authorization as
 * resolving the incident always did and arms nothing new.
 */
export function personPlanAgain(store: Store, taskId: string, by: string, incident: string | null | undefined, source: string | null | undefined, now: Date): { ok: true } | { ok: false; status: number; message: string } {
  const pins = planAgainPins(incident, source);
  if (pins === null) return { ok: false, status: 409, message: LOCAL_TASK_CHANGED };
  const done = store.transact(() => {
    if (planSourceOf(store, taskId) !== pins.source) return { ok: false as const, reason: "stale" as const, message: LOCAL_TASK_CHANGED };
    return planAgain(store, { taskId, incident: pins.incident, by, actor: `operator:${by}`, action: PLAN_AGAIN_ACTIONS.person, detail: { source: pins.source, via: "browser" }, now });
  });
  return done.ok ? { ok: true } : { ok: false, status: done.reason === "refused" ? 403 : 409, message: done.message };
}

/** A requeue posted with no build and plan to bind to while an incident stands: a planning incident's way on for anyone
 * (Plan again: a requeue never stands in for a plan), or, for the local owner (who can't requeue without them), a build
 * incident's (resolve it first). Null when the requeue carries its pins, or nothing blocks it. */
function requeueBlockedWords(store: Store, taskId: string, run: string | null | undefined, digest: string | null | undefined, local: boolean): string | null {
  if ((run ?? "") !== "" || (digest ?? "") !== "") return null;
  const ref = store.lookupRef(taskId);
  if (ref === null) return null;
  const open = store.handle.prepare("SELECT incident.kind, run.role FROM incident JOIN run ON run.id = incident.run WHERE run.task_ref = ? AND incident.resolved_at IS NULL ORDER BY incident.id DESC LIMIT 1").get(ref.id);
  if (open === undefined) return null;
  if (open["role"] === "planner" && PLANNER_INCIDENT_KINDS.has(String(open["kind"]))) return PLAN_AGAIN_FIRST;
  return local ? RESOLVE_INCIDENT_FIRST : null;
}

// ---- Change Models from the Mac app (docs/plans/mac-change-models.md, revised). Kept last. -------------------------------

/** The route fields the local owner's road never takes: a size, a risky flag, clearing a role, or the older split agent. */
const LOCAL_ROUTE_REFUSED_FIELDS = ["size", "risky", "clear-phase", "provider", "model"] as const;

/**
 * POST /t/<task>/route for the laptop's local owner: `phase` (plan or build), `agent` (`provider|model`), `sawDigest` (the
 * scope digest the picker read; required) and `when` (`now`, the default, `next-run` or `restart`). Anything else this
 * route takes is refused here in words, never ignored. The form is read strictly; the writer (local-owner-acts.ts
 * localOwnerChangeAgents) proves the person, the task, the plan, the configured choice and the approval in one write.
 */
function localOwnerRoute(store: Store, taskId: string, body: { get(name: string): string | null; has(name: string): boolean }, now: Date):
  { ok: true; words: string } | { ok: false; status: number; message: string } {
  if (LOCAL_ROUTE_REFUSED_FIELDS.some(field => body.has(field))) return { ok: false, status: 400, message: "Only the planner's or the builder's model can be changed here." };
  const phase = body.get("phase");
  if (phase !== "plan" && phase !== "build") return { ok: false, status: 400, message: "Pick a model for the planner or the builder." };
  const agent = (body.get("agent") ?? "").trim();
  const bar = agent.indexOf("|");
  const provider = bar === -1 ? agent : agent.slice(0, bar), model = bar === -1 ? "" : agent.slice(bar + 1).trim();
  if (!isProviderId(provider) || model === "") return { ok: false, status: 400, message: "Pick one of the models offered." };
  const valid = validateSpec({ provider, model });
  if (!valid.ok) return { ok: false, status: 400, message: `That model can't be used: ${valid.problem}` };
  if (phase === "plan" && buildsOnly(provider)) return { ok: false, status: 400, message: `${ownSignInOf(provider).name} builds and repairs only. Choose another agent to plan.` };
  const sawDigest = body.get("sawDigest") ?? "";
  if (!/^[a-f0-9]{32}$/.test(sawDigest)) return { ok: false, status: 409, message: AGENTS_PICK_AGAIN };
  const whenGiven = body.get("when") ?? "";
  const when: AgentPickWhen | null = whenGiven === "" || whenGiven === "now" ? "now" : whenGiven === "next-run" || whenGiven === "restart" ? whenGiven : null;
  if (when === null) return { ok: false, status: 400, message: "Say when: now, next run, or restart." };
  const done = localOwnerChangeAgents(store, taskId, { phase, provider, model, sawDigest }, when, now);
  return done.ok ? { ok: true, words: done.words } : done;
}

/**
 * Send back and build for a signed-in approver (everyday 9 A6): the revision approved through the ordinary approve() with
 * an empty password field (its proof read there, as the Approve button's: a session standing in, a re-check, a password
 * remembered within its window, each live), in the revision's own transaction. Anything but a seal (a refusal, or a first vote on
 * protected work) is rolled back to nothing, and the revision is then planned and approved as before. Appended here:
 * src/password-freshness.test.ts pins this file's functions by position.
 */
function sessionYesNow(store: Store, child: string, by: string, now: Date): boolean {
  return revisionApproval(store, by, now)?.(child) ?? false;
}

const CODE_STATUS_LABELS: Readonly<Record<CodingSession["status"], string>> = {
  starting: "Starting Codex",
  ready: "Ready",
  working: "Working",
  "needs-input": "Needs your answer",
  stopping: "Stopping",
  interrupted: "Stopped",
  failed: "Stopped with an error",
  uncertain: "Delivery not confirmed",
  closed: "Session closed",
};

function codeStateLabel(session: CodingSession, requests: CodingRequest[] = []): string {
  if (session.status === "needs-input") {
    return requests.some(r => r.kind !== "questions") ? "Permission needed" : "Needs your answer";
  }
  return CODE_STATUS_LABELS[session.status];
}

function codeShippingFormData(
  preview: ReturnType<typeof codingHandoffPreview>,
  values?: URLSearchParams,
  error?: string,
): BrowserCodeShippingView {
  return {
    kind: "code-shipping",
    mode: "form",
    sessionId: preview.sessionId,
    title: preview.title,
    base: preview.base,
    candidate: preview.candidate,
    changedPaths: [...preview.changedPaths],
    goal: values?.get("goal") ?? preview.title,
    acceptance: values?.get("acceptance") ?? "",
    visual: values?.get("visual") === "yes",
    error: error ?? null,
  };
}

function codeThreadViewData(input: {
  owner: string;
  projects: { path: string; name: string }[];
  sessions: CodingSession[];
  selected: CodingSnapshot | null;
  project: string | null;
  available: boolean;
  error: string | null;
}): BrowserCodeThreadView {
  const nameOfRepo = (repo: string) => input.projects.find(p => p.path === repo)?.name ?? repo.split("/").filter(Boolean).at(-1) ?? repo;
  return {
    kind: "code-thread",
    owner: input.owner,
    available: input.available,
    error: input.error,
    project: input.project,
    projects: input.projects,
    sessions: input.sessions.map(s => ({
      id: s.id,
      title: s.title,
      repo: s.repo,
      projectName: nameOfRepo(s.repo),
      status: s.status,
      statusLabel: codeStateLabel(s),
    })),
    selected: input.selected === null ? null : {
      id: input.selected.session.id,
      title: input.selected.session.title,
      repo: input.selected.session.repo,
      projectName: nameOfRepo(input.selected.session.repo),
      model: input.selected.session.model ?? null,
      branch: input.selected.session.branch,
      worktree: input.selected.session.worktree,
      nativeThreadId: input.selected.session.nativeThreadId ?? null,
      initialPrompt: input.selected.session.initialRequest?.prompt ?? null,
      status: input.selected.session.status,
      statusLabel: codeStateLabel(input.selected.session, input.selected.requests),
      revision: input.selected.revision,
      turnId: input.selected.session.turnId ?? null,
      deliveryReviewRequired: Boolean(input.selected.session.deliveryReviewRequired),
      items: input.selected.items
        .filter((item: CodingItem) => item.type !== "reasoning")
        .map((item: CodingItem) => ({ id: item.id, type: item.type, ...(item.status == null ? {} : { status: item.status }), text: item.text })),
      requests: input.selected.requests.map(r => ({
        id: r.id,
        kind: r.kind,
        title: r.title ?? "",
        detail: r.detail ?? "",
        questions: r.questions.map(q => ({
          id: q.id,
          question: q.question,
          options: q.options.map(o => ({ label: o.label, description: o.description ?? "" })),
        })),
      })),
    },
    deprecatedNotice: DEPRECATED_PAGE.session,
    requestId: randomUUID(),
  };
}

function runViewData(input: {
  run: DisplayRun;
  taskId: string;
  artifacts: Artifact[];
  terminal: TerminalDiffView | null;
  showPatch: boolean;
  notes: { id: number; author: string; note: string; createdAt: string }[];
  csrf: string;
  comments: { id: number; createdAt: string; author: string; path: string | null; line: number | null; note: string }[];
  ciRepair: { pr: number } | null;
  peekable: boolean;
  running: boolean;
  editor: { worktree: string } | null;
  editorToggle: { on: boolean } | null;
  noted: boolean;
  structuredHandoff: StructuredHandoffView | null;
  proofBundle: ProofBundleView | null;
  route: RouteStamp | null;
  selectedResult: NonNullable<BrowserResultView["selected"]> | null;
  sourceDigest: string | null;
}): BrowserRunView {
  const { run, taskId, running } = input;
  const outcomeWord = running ? "Running"
    : run.role === "planner" && run.reason === "plan-drafted" ? "Planned"
    : wasInterrupted(run) ? "Interrupted"
    : sentenceCase(run.outcome ?? "never finished");
  const ranDuration = (() => {
    if (run.startedAt === null || run.finishedAt === null) return null;
    const ms = Date.parse(run.finishedAt) - Date.parse(run.startedAt);
    if (!Number.isFinite(ms) || ms < 0) return null;
    return ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : ms < 3_600_000 ? `${Math.round(ms / 60_000)} min` : `${Math.floor(ms / 3_600_000)} h ${Math.round((ms % 3_600_000) / 60_000)} min`;
  })();
  const facts: BrowserRunView["facts"] = [];
  const pushFact = (label: string, value: string | null, mono = false) => {
    if (value !== null && value !== "") facts.push({ label, value, ...(mono ? { mono: true } : {}) });
  };
  pushFact("Outcome", outcomeWord);
  pushFact("Step", running && run.phase !== null ? phaseWords(run.phase) : null);
  pushFact("Reason", run.reason === null ? null : isInternalErrorReason(run.reason) ? "stopped with an internal error (below)" : reasonWords(run.reason));
  pushFact("Agent", runAgentWords(input.route, run) ?? `${run.provider}${run.model === null ? "" : ` · ${run.model}`}`);
  pushFact("Quality", qualityModeTitle(run.qualityMode ?? "default"));
  pushFact("Computer", run.runner, true);
  pushFact("Branch", run.branch, true);
  pushFact("Started", run.startedAt);
  pushFact("Agent started", run.providerStartedAt);
  pushFact("Finished", run.finishedAt);
  if (!running) pushFact("Ran", ranDuration);
  pushFact("Starting point", run.baseRevision === null ? null : run.baseRevision.slice(0, 12), true);
  pushFact("Commit", run.headRevision === null ? null : run.headRevision.slice(0, 12), true);
  pushFact("Tokens", run.tokensIn === null && run.tokensOut === null ? null : `${(run.tokensIn ?? 0).toLocaleString()} in · ${(run.tokensOut ?? 0).toLocaleString()} out`);
  pushFact("Spend", run.providerStartedAt === null && run.tokensIn === null && run.tokensOut === null && run.costUsd === null ? null : runCostWords(run, running));

  const handoffConclusion = input.structuredHandoff?.conclusion ?? run.handoff;
  const handoff: BrowserRunView["handoff"] = handoffConclusion === null ? null : {
    conclusion: handoffConclusion,
    changes: input.structuredHandoff === null ? [] : [...input.structuredHandoff.changes],
    verification: input.structuredHandoff === null ? [] : [...input.structuredHandoff.verification],
    followUps: input.structuredHandoff === null ? [] : [...input.structuredHandoff.followUps],
  };

  const td = input.terminal;
  const hasPatch = td !== null && td.patch !== null && !("problem" in td.patch);
  const terminalDiff: BrowserRunView["terminalDiff"] = td === null ? null : {
    files: td.stat !== null && !("problem" in td.stat)
      ? td.stat.files.map(f => ({
          path: f.path,
          added: f.additions,
          removed: f.deletions,
          editorHref: input.editor === null ? null : editorFileHref(input.editor.worktree, f.path),
        }))
      : [],
    ...(td.patch !== null && "text" in td.patch ? input.showPatch ? { patchText: td.patch.text } : {} : { patchText: null }),
    truncated: td.patch !== null && "truncated" in td.patch ? td.patch.truncated : false,
    problem: td.patch !== null && "problem" in td.patch ? td.patch.problem
      : td.stat !== null && "problem" in td.stat ? td.stat.problem : null,
    downloadHref: `/r/${run.id}/evidence/${td.patch !== null && "artifactId" in td.patch ? td.patch.artifactId : 0}`,
  };

  const pb = input.proofBundle;
  const proofBundle: BrowserRunView["proofBundle"] = pb === null ? null : {
    summary: pb.verdict ?? "Recorded checks",
    checks: pb.proof === null ? [] : pb.proof.checks.map(c => ({ label: c.command, value: `exit ${c.exitCode} · ${c.summary}` })),
  };

  return {
    kind: "run",
    runId: run.id,
    title: `${sentenceCase(runNoun(run))} #${run.id}`,
    taskId,
    taskHref: taskHref(taskId),
    startedAt: run.startedAt,
    running,
    peekable: input.peekable,
    provider: run.provider,
    facts,
    handoff,
    terminalDiff,
    proofBundle,
    comments: input.comments.map(c => ({
      id: c.id,
      createdAt: c.createdAt,
      author: c.author,
      path: c.path,
      line: c.line,
      editorHref: c.path !== null && input.editor !== null ? editorFileHref(input.editor.worktree, c.path, c.line) : null,
      note: c.note,
    })),
    canComment: input.csrf !== "" && hasPatch,
    noted: input.noted,
    revisionSeal: input.csrf !== "" && input.comments.length > 0 ? {
      batch: revisionBatchOf(input.comments),
      source: revisionSourceOf(input.sourceDigest),
      request: randomBytes(16).toString("hex"),
    } : null,
    editorToggle: input.editorToggle,
    ciRepairPr: input.ciRepair?.pr ?? null,
    selectedResult: input.selectedResult,
    artifacts: input.artifacts.map(a => ({
      id: a.id,
      kindWords: evidenceWords(a.kind),
      bytesStored: a.bytesStored,
      bytesOriginal: a.bytesOriginal,
      truncated: a.truncated,
    })),
    notes: input.notes.map(n => ({ id: n.id, createdAt: n.createdAt, author: n.author, note: n.note })),
    canNote: input.csrf !== "",
    reasonDetail: isInternalErrorReason(run.reason) ? run.reason : null,
  };
}

function decisionViewData(
  decision: Decision,
  taskId: string,
  artifacts: Artifact[],
  now: Date,
  place: { title: string | null; repo: string | null; run: Pick<Run, "id" | "role"> | null },
  returnTo: string | null,
  refusal: string | null,
  draft: { choice: string | null; note: string | null } | null,
): BrowserDecisionView {
  return {
    kind: "decision",
    id: decision.id,
    taskId,
    taskTitle: place.title ?? taskId,
    projectName: place.repo === null ? null : projectName(place.repo),
    runWords: place.run === null ? null : `${runNoun(place.run)} #${place.run.id}`,
    runId: place.run?.id ?? null,
    createdAt: decision.createdAt,
    deadline: decision.deadline,
    state: decision.state,
    supersededReason: decision.supersededReason === null ? null : closedQuestionReason(decision.supersededReason),
    question: decision.question,
    recap: decision.recap,
    answeredBy: decision.answeredBy,
    answeredAt: decision.answeredAt,
    note: decision.note,
    choice: decision.choice,
    recommendation: decision.recommendation,
    options: decision.options.map(o => ({ id: o.id, label: o.label, consequence: o.consequence, reversible: o.reversible })),
    overdue: isOverdue(decision, now),
    returnTo,
    refusal,
    draft,
    artifacts: artifacts.map(a => ({ id: a.id, kindWords: evidenceWords(a.kind), bytesStored: a.bytesStored, truncated: a.truncated })),
  };
}

function newTaskViewData(
  project: string | null,
  projectRevision: number | undefined,
  problem: string | null,
  candidates: { id: string; title: string }[],
  permissionDefault: UnattendedPermissionMode,
  qualityDefault: QualityMode,
  projects: { path: string; name: string }[],
  prefill: TaskComposerPrefill | null,
  draft: string | null,
  suggestions: ReadonlyArray<{ label: string; draft: string }>,
  fromLink: string | null,
  solo: boolean,
  planDefault = !solo,
): BrowserNewTaskView {
  const all = project !== null && !projects.some(one => one.path === project) ? [{ path: project, name: projectName(project) }, ...projects] : [...projects];
  const items = projectChoices(all);
  const values = prefill?.values;
  const typedProject = items.length === 0;
  const chosenProject = values?.get("repo") ?? project ?? items[0]?.value ?? "";
  const planOn = values === undefined ? planDefault : values.get("plan-first") === "1";
  const quality = values?.get("quality-mode") ?? qualityDefault;
  const after = values?.get("after") ?? "";
  const permissionMode = values?.get("permission-mode") === "bypassPermissions" ? "bypassPermissions" : values?.get("permission-mode") === "auto" ? "auto" : permissionDefault;
  const text = prefill?.title ?? draft ?? "";
  const optionsUsed = fromLink !== null || (prefill !== null && (values === undefined || ["from", "goal", "acceptance", "not", "touches", "id", "after"].some(name => (values.get(name) ?? "") !== "") || values.get("scout") === "1"));
  const revRaw = projectRevision === undefined && values?.get("projectRevision") == null ? null : Number(projectRevision ?? values?.get("projectRevision") ?? 0);
  return {
    kind: "new-task",
    projects: items,
    chosenProject,
    typedProject,
    projectRevision: revRaw !== null && Number.isFinite(revRaw) ? revRaw : null,
    problem,
    fromTemplate: prefill !== null && values === undefined,
    solo,
    planOn,
    text,
    fromLink: values?.get("from") ?? fromLink ?? "",
    quality,
    after,
    candidates,
    goal: prefill?.goal ?? "",
    acceptance: prefill?.acceptance ?? "",
    not: prefill?.not ?? "",
    touches: prefill?.touches ?? "",
    scout: values?.get("scout") === "1",
    taskId: values?.get("id") ?? "",
    permissionMode,
    optionsUsed,
    suggestions: suggestions.map(one => ({ label: one.label, draft: one.draft, href: `/tasks/new?text=${encodeURIComponent(one.draft)}` })),
  };
}

function releaseSheetViewData(data: {
  card: ReleaseApprovalCard;
  nonce: string;
  facts: ApprovalFacts;
  local: { message: string; action: string; href: string } | null;
  problem: string | null;
  held: string | null;
  hasPasskey?: boolean;
  hasPhone?: boolean;
}): BrowserReleaseSheetView {
  const { card } = data;
  const id = card.seal.identity;
  const carries = card.seal.kind === "terms" && card.seal.terms.policy.carry;
  const checkKind = card.seal.kind === "check" && card.seal.purpose.check === "deploy"
    ? "Deploy check (~4 min)"
    : USE_TOOLROLL_GUARD ? "Full release check" : checkAccessWords(id.access);
  const ch = card.card.changes;
  return {
    kind: "release-sheet",
    taskId: card.taskId,
    repo: id.repo,
    packageVersion: id.packageVersion,
    projectName: projectName(id.repo),
    pr: id.pr,
    approvedSha: id.approvedSha,
    branch: id.branch,
    checkKind,
    accessWarning: releaseAccessWords(id.access),
    carries,
    ciWords: ciWords(card.ci, id.approvedSha),
    stopped: card.stopped === null ? null : { step: card.stopped.step },
    approved: card.approved === null ? null : { by: card.approved.by },
    refusal: card.refusal,
    local: data.local,
    nonce: data.nonce,
    digest: card.digest,
    passwordless: false,
    remembered: false,
    rememberedUntil: null,
    ...(data.hasPasskey === undefined ? {} : { hasPasskey: data.hasPasskey }),
    ...(data.hasPhone === undefined ? {} : { hasPhone: data.hasPhone }),
    problem: data.problem,
    held: data.held,
    changes: {
      commits: ch.commits === null ? null : ch.commits.map(c => ({ sha: c.sha, subject: c.subject })),
      baseline: ch.baseline,
      baselineUnreadable: ch.baselineUnreadable === true,
      ...(ch.why === undefined ? {} : { why: ch.why }),
    },
    terms: card.terms.map(t => ({ key: t.key, label: t.label, value: t.value })),
  };
}

/** Parse a serialized live WebAuthn passkey assertion from a console approval POST (kept last to preserve ordinals). */
function parsePasskeyFormField(raw: string | null, request?: IncomingMessage | null): PasskeyActionProof | undefined {
  if (raw === null || raw.trim() === "") return undefined;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    // Only a full WebAuthn assertion comes from a form. A passkey window (lease) is never named by a client: it is built
    // server-side from an authenticated companion device, so a browser session can't claim a phone's open window.
    const assertion = parsed["assertion"] as Record<string, unknown> | undefined;
    if (
      typeof parsed["deviceId"] === "string" &&
      typeof parsed["challenge"] === "string" &&
      assertion !== undefined &&
      assertion !== null &&
      typeof assertion === "object" &&
      typeof assertion["credentialId"] === "string" &&
      typeof assertion["authenticatorData"] === "string" &&
      typeof assertion["clientDataJSON"] === "string" &&
      typeof assertion["signature"] === "string" &&
      typeof assertion["userHandle"] === "string"
    ) {
      const base = {
        kind: "assertion" as const,
        deviceId: parsed["deviceId"],
        challenge: parsed["challenge"],
        assertion: {
          credentialId: assertion["credentialId"],
          authenticatorData: assertion["authenticatorData"],
          clientDataJSON: assertion["clientDataJSON"],
          signature: assertion["signature"],
          userHandle: assertion["userHandle"],
        },
      };
      if (base.deviceId === CONSOLE_PASSKEY_DEVICE_ID) {
        const target = request == null ? null : consoleWebAuthnTarget(request);
        if (target === null) return undefined;
        // Origin and rpId are derived strictly from the server-validated request host/scheme, never from client form JSON.
        return { ...base, rpId: target.rpId, expectedOrigin: target.expectedOrigin, consoleOrigin: true };
      }
      return base;
    }
  } catch { /* ignore invalid JSON */ }
  return undefined;
}

/** Derive trusted WebAuthn `{ rpId, expectedOrigin }` strictly from the server-validated HTTP request (kept last to preserve ordinals). */
function consoleWebAuthnTarget(request: IncomingMessage): { rpId: string; expectedOrigin: string } | null {
  const host = typeof request.headers.host === "string" ? request.headers.host.trim() : "";
  if (host === "") return null;
  const encrypted = (request.socket as { encrypted?: boolean } | undefined)?.encrypted === true;
  const forwardedProto = typeof request.headers["x-forwarded-proto"] === "string"
    ? request.headers["x-forwarded-proto"].split(",")[0]?.trim().toLowerCase()
    : "";
  const originHeader = typeof request.headers.origin === "string" ? request.headers.origin.trim() : "";
  let scheme: "http" | "https" = encrypted || forwardedProto === "https" ? "https" : "http";
  if (scheme === "http" && originHeader === `https://${host}`) scheme = "https";
  let parsed: URL;
  try {
    parsed = new URL(`${scheme}://${host}`);
  } catch {
    return null;
  }
  const hostname = parsed.hostname.toLowerCase();
  if (hostname === "") return null;
  const rpId = hostname === PASSKEY_RP_ID || hostname.endsWith(`.${PASSKEY_RP_ID}`) ? PASSKEY_RP_ID : hostname;
  return { rpId, expectedOrigin: parsed.origin };
}

const STALE_REPLAN_WORDS = "This plan changed while the card was open. Nothing was sent back: reopen the card to read the current plan.";

/** Plan it differently from the web decision card (appended last to preserve function ordinals in password-freshness.test.ts). */
function replanTaskWithNote(store: Store, who: Who, taskId: string, rawNote: string, now: Date, sawDigest: string | null, evidenceRoot: string): { ok: true } | { ok: false; status: number; message: string } {
  const checked = validateNote(rawNote);
  if (!checked.ok) return { ok: false, status: 400, message: checked.problem };
  if (scanForSecrets(checked.note).length > 0) return { ok: false, status: 400, message: "That note looks like it contains a secret or token. Remove it and try again." };
  try {
    return withActor({ account: who.name, lead: false }, () => store.transact((): { ok: true } | { ok: false; status: number; message: string } => {
      const account = store.accountOf(who.name);
      if (account === null || account.revokedAt !== null || account.role !== "approver") {
        return { ok: false, status: 403, message: "your login is no longer an approver" };
      }
      const liveRef = store.lookupRef(taskId);
      const taskRow = store.getTask(taskId);
      if (liveRef === null || taskRow === null) return { ok: false, status: 404, message: "no such task" };
      if (taskRow.state === "running" || store.hasLiveClaim(liveRef.id, now)) {
        return { ok: false, status: 409, message: "This task is running. Only an unstarted task can be replanned." };
      }
      if (taskRow.state === "done" || taskRow.state === "cancelled") {
        return { ok: false, status: 409, message: "This task has already ended." };
      }
      if (taskRow.state !== "queued" || store.runsFor(liveRef.id).some(run => run.role === "builder")) {
        return { ok: false, status: 409, message: "This task has already started. Only an unstarted task can be replanned." };
      }
      const scope = store.getScope(taskId);
      if (scope !== null && approvalOf(scope).approved) {
        return { ok: false, status: 409, message: "This task is already approved. Only an unapproved task can be replanned." };
      }
      if (liveRef.plan !== "drafted" && liveRef.plan !== null) {
        return { ok: false, status: 409, message: "This plan changed. Refresh and try again." };
      }
      // The note answers the draft the card showed: a draft replaced since (new plan, scope edit, changed summary) gets
      // nothing filed and nothing restarted. A post without the digest is refused the same way.
      // Computed the same way as the approve route's form digest: the scope, the plan beside it and the approval summary.
      const currentDigest = planApprovalFor(store, evidenceRoot, taskId, now)?.digest ?? recoveryKey(store, evidenceRoot, taskId);
      if (sawDigest === null || sawDigest === "" || currentDigest === null || sawDigest !== currentDigest) {
        return { ok: false, status: 409, message: STALE_REPLAN_WORDS };
      }
      const filed = typedSteer(store, who, () => store.fileSteerNote(taskId, verifiedAuthor(who.name), checked.note, now), now, checked.note);
      if (!filed.ok) return { ok: false, status: 409, message: "Couldn't save the note for the planner." };
      if (liveRef.plan === null) {
        const asked = store.requestPlan(liveRef.id, now);
        if (!asked.ok) throw Object.assign(new Error(`Couldn't request a new plan: ${asked.reason}.`), { replanStatus: 409 });
      } else if (!store.restartPlanning(liveRef.id, now)) {
        throw Object.assign(new Error("This plan changed. Refresh and try again."), { replanStatus: 409 });
      }
      store.recordAction({ at: now.toISOString(), actor: who.name, repo: liveRef.repo, taskId, runId: null, action: "plan sent back", outcome: "requested", source: "work", detail: "web decision card" });
      return { ok: true };
    }));
  } catch (error) {
    const message = error instanceof Error && "replanStatus" in error ? error.message : "Couldn't restart planning. Nothing changed.";
    return { ok: false, status: 409, message };
  }
}

/** The decision card's note, filed with the approval it rode in on (web decision card): the same steer door as the task
 * page's note, recorded as typed by its person. Called inside the approval's transaction after a kept yes; answers the
 * words for a note that didn't file (null when it did); the caller then rolls the yes back. Appended last to preserve
 * function ordinals in password-freshness.test.ts. */
function fileApprovalNote(store: Store, who: Who, taskId: string, note: string, now: Date): string | null {
  const filed = typedSteer(store, who, () => store.fileSteerNote(taskId, verifiedAuthor(who.name), note, now), now, note);
  if (filed.ok) return null;
  return filed.reason === "invalid-note" ? (filed.problem ?? "that note will not store") : filed.reason === "task-finished" ? "this task is already finished" : "no such task";
}

/** Thrown inside the approval transaction when its note did not file, so the yes rolls back with it (web decision card). */
class ApprovalNoteRefused extends Error {
  readonly problem: string;
  constructor(problem: string) { super(problem); this.problem = problem; }
}

function saveRecoveryBuilder(store: Store, who: HandlerContext["who"], task: string, body: Parameters<typeof localOwnerRoute>[2],
  visible: (repo: string | null) => boolean, now: Date) {
  const stale = { message: changedRequest, status: 409 };
  if (who.via !== "cookie" || store.isDemo() || body.get("phase") !== "build") return stale;
  try {
    return store.transact(() => {
      const digest = body.get("shown")!, target = body.get("agent");
      if (!target || store.getScope(task)?.digest !== body.get("sawDigest")) return stale;
      if (who.authority !== "local-owner")
        return applyRecovery(store, task, who.name, now, "route", digest, visible, target) ? null : stale;
      const offer = recoveryOffer(store, task, who.name, now, "route", visible);
      if (offer?.digest !== digest || !offer.choices?.some(one => one.id === target) || body.has("when")) return stale;
      const changed = localOwnerRoute(store, task, body, now);
      if (!changed.ok) return changed;
      const scope = store.getScope(task);
      if (!scope || scope.profileState === "unresolved") throw new EngineError("stale_task", changedRequest);
      return null;
    });
  } catch (error) {
    if (error instanceof EngineError && error.code === "stale_task") return stale;
    throw error;
  }
}
