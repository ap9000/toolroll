/**
 * The engine API's reads (solo-workbench plan v2, A0; contracts/engine-api.ts): a task's step cards and a result's
 * diff, file by file. Pure reads over the store and the sealed evidence: nothing here decides who may see what — the
 * route table and the handlers (server/engine-api.ts) admit the caller and the task before any of these runs, and
 * each read is given only what that admission resolved.
 *
 * Cheap on purpose: the step cards read the task's one assignment snapshot, its own work status and its runs (one
 * task's facts, never the whole Work projection or the task page); the diff reads the sealed patch and parses only the
 * file asked for, so the 2 MB result document is never built for a terminal.
 */
import { reviewerOffline } from "./runner.js";
import { REVIEW_OFFLINE } from "./needs-you.js";
import { checkDisplay } from "./check-display.js";
import { runActivityOf } from "./task-activity.js";
import { steerCapabilityOf } from "./steer-capabilities.js";
import { fileOverlapOf } from "./file-overlap.js";
import { displayRuns, type DisplayRun } from "./run-model.js";
import { closeSync, constants as fsConstants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { agentSaidOf, refArchived, movedToRoadmapOf, planProblemsOf, taskVersionLanded, type Artifact, type Run, type Store, type TaskFamily } from "./store.js";
import { movedToRoadmapLabel } from "./move-to-roadmap.js";
import { parseRoadmapItemId } from "./roadmap-types.js";
import { codexOfflineDependencySuggestion, failedAttemptSentence, latestFinishedAttempt, stopSuggestionOf } from "./needs-you.js";
import { pendingAgentChangeOf, planSourceOf, retryPinsOf } from "./local-owner-acts.js";
import { assignmentOf, owedAcceptance, personCompletionRefusal, type AssignmentSnapshot } from "./assignment.js";
import { assignmentCardOf } from "./assignment-presentation.js";
import { behindMainOf, landedNowOf } from "./merge-checklist.js";
import { upToDateNote } from "./revision-catch-up.js";
import { publishesThroughPullRequests } from "./local-landing.js";
import { liveQuickCommand } from "./check-levels.js";
import { assignmentStageOf, stageOfCode } from "./task-status.js";
import { taskRoad, type RoadChecks } from "./first-run.js";
import { CHECKS_FAILED_AGAIN, stepRowsOf, type StepRowFacts } from "./workspace-projection.js";
import { approvalOf } from "./scope.js";
import { approvalSummaryOf, summaryContextOf } from "./approval-summary.js";
import { planReadingFor } from "./plan-reading.js";
import { approvalFormDigest } from "./approval-fingerprint.js";
import { currentDocument } from "./plan-approval.js";
import { approvalDecisionFor } from "./approval-decision.js";
import { taskWorkSummaryOf, type WorkSummaryAccess } from "./work-summary.js";
import { familyStamp } from "./companion/list-actions.js";
import { recoveryOffer } from "./native-recovery.js";
import { findingCandidate, resultPins } from "./task-recovery.js";
import { plannerSourceProblemOf } from "./planner-source.js";
import { archiveVersionOf, prefetchResultRuns } from "./work-index.js";
import { workReadsOf } from "./work-reads.js";
import { structuredHandoffView, terminalDiffView } from "./result-evidence-readers.js";
import { leadScreenshots, previewChanges, previewChecks } from "./result-evidence-summary.js";
import { resultProof } from "./result-proof.js";
import { parseReviewDiff, screenshotView } from "./result-projection.js";
import { parseReport } from "./scout-report.js";
import { revisionSourceOf } from "./result-review.js";
import { DIFF_CONTEXT_MAX, ENGINE_API_VERSION, type AgentsRead, type ResultDiff, type ResultEvidenceSummary, type ResultDiffContext, type ResultDiffFile, type StepCard, type StepCards, type TaskResult } from "./contracts/engine-api.js";
import { agentSetupOf, agentUsesOf, detectionLines, NO_AGENT_YET, npmRegistryOf, type AgentDetection, type AgentUseFacts } from "./agent-detect.js";
import { cleanSourcePathsFromNumstat, forDisplay, isTransientDiffBloat, readVerifiedArtifact, readVerifiedProofForRun, verifyArtifact, redactPatchLines, savedPatch, reportShotsOf, scanPatchForSecrets } from "./evidence.js";
import { fastCompletionProblem } from "./fast-start.js";
import { hideKeyFiles, hiddenKeyLine, HIDDEN_LINE, HIDDEN_NAME, keyBodyShaped, keyMaterialIn, patchLines } from "./diff-keys.js";
import { cleanLiveText } from "./live-records.js";
import { keyShaped } from "./agent-thread/session.js";
import { viewedGitSync } from "./teardown-git.js";
import { wasInterrupted } from "./run-ending.js";
import { shownRunCostUsd } from "./reported-usage.js";
import { askingAgent } from "./provider-auth.js";
import { agentChoicesFor, routeOfTask } from "./agentconfig.js";
import { cleanFindingText, findingAppliesToCandidate, getFinding, findingFromWords, findingRowsOfFamily, FINDING_TEXT_LIMIT } from "./findings.js";
import { FINDINGS_MAX } from "./contracts/review-findings.js";
import { taskControlOf } from "./task-control.js";
import { setupOfTask } from "./task-setup.js";
import { leadAnswersOf } from "./lead-sent.js";
import { diagnoseTaskDispatch } from "./dispatch.js";
import { taskWaits } from "./for-you.js";

/** A run that is the task's delivered result (task-views.ts runIsTaskResult): a finished build or investigation. */
const isResultRun = (run: Pick<Run, "role" | "finishedAt">): boolean => run.finishedAt !== null && (run.role === "builder" || run.role === "scout");

/** Any builder or scout run a live terminal can open on (finished, failed, or still running). */
const isTakeOverRun = (run: Pick<Run, "role">): boolean => run.role === "builder" || run.role === "scout";

const VALID_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** A recorded full git commit SHA (SHA-1 or SHA-256), or null. */
const validSha = (value: string | null | undefined): string | null =>
  value !== null && value !== undefined && VALID_SHA.test(value) ? value : null;

/** The commit Toolroll opens a build terminal on: the build's own saved commit when it made one, else the base commit it started from. */
export const takeOverRevisionOf = (run: Pick<Run, "headRevision" | "baseRevision">): string | null =>
  validSha(run.headRevision) ?? validSha(run.baseRevision);

/** Approvals no person gave at the moment of approval (a check rule's own yes). */
const AUTOMATIC = new Set(["auto-check", "auto-green"]);

type StepRead = {
  localRunner?: string | undefined;
  includeQuestion?: boolean;
  phone?: { findings: NonNullable<StepCards["findings"]>; status: (value: ReturnType<typeof assignmentCardOf>["status"], assignment: AssignmentSnapshot) => void };
  store: Store; family: TaskFamily; now: Date; access: WorkSummaryAccess; evidenceRoot: string;
  /** Who is reading (their completion is what `review.accept.needs` speaks of); null: nobody in particular. */
  viewer?: string | null;
  taskRecovery?: boolean;
  canRecover?: boolean;
  canSee?: (repo: string | null) => boolean;
  /** Compute `agentChoices` (the model picker asks with `?choices=1`); every other read leaves it null — it is the
   * costly part of the read and only the picker needs it. */
  withChoices?: boolean };

/** One task's step cards: the task page's road and rows (taskRoad, stepRowsOf) over the facts they read, each with
 * the agent, time and cost of the runs behind it. */
export function stepCardsOf({ store, localRunner, family, phone, now, access, evidenceRoot, viewer = null, canRecover = false, taskRecovery = false, withChoices = false, includeQuestion = false,
  canSee = repo => repo === null ? access.principal === "operator" && access.includeUnplaced === true : access.repos === null || access.repos.includes(repo) }: StepRead): StepCards {
  const current = family.current, root = family.root;
  const recoveryAvailable = () => canRecover && current.state !== "running" && current.state !== "cancelled"
    && !store.hasLiveClaim(current.refId, now) && !refArchived(store, current.refId);
  // An unverified link never grants access to another version or to any build action.
  if (family.problem !== null) {
    const archived = refArchived(store, current.refId);
    const stamp = recoveryAvailable() && !store.handle.prepare("SELECT 1 FROM run WHERE task_ref=? AND finished_at IS NULL LIMIT 1").get(current.refId)
      ? familyStamp(store, current.id, canSee) : null;
    return {
      version: ENGINE_API_VERSION, task: { id: current.id, root: current.id, title: current.title, state: current.state, project: current.repo },
      chain: "plan-first", headline: archived ? "Archived" : current.state === "cancelled" ? "Cancelled" : "Needs you", room: "task:" + encodeURIComponent(current.id),
      cards: null, models: null, liveRun: null, latestRun: null, review: null, shell: null, failure: null, waiting: null,
      held: null, retry: null, planStopped: null, plan: null, planQueued: false, approval: null, scopeDigest: null,
      agentChoices: null, pendingAgentChange: null, landing: null,
      ...(stamp ? { recovery: { kind: "archive", task: current.id, summary: family.problem, stamp, version: archiveVersionOf(store, [current.refId]) } } : {}),
    };
  }
  // Share the assignment's request-local reads of the current task and its check history.
  const reads = workReadsOf(store), reader = reads?.store ?? store;
  const ref = reader.lookupRef(current.id);
  const scope = reader.getScope(current.id);
  const runs = ref === null ? [] : displayRuns(store, reader.runsFor(ref.id));
  // Each version contributes one result to the assignment. Read their ledger entries in one
  // pass, as on Work, instead of scanning the ledger separately for every check and follow-up.
  if (reads) prefetchResultRuns(store, family.versions.flatMap(version => {
    const result = (version.id === current.id ? runs : reader.runsFor(version.refId)).find(isResultRun);
    return result ? [result.id] : [];
  }), reads);
  const assignment = assignmentOf(store, current.id, now, access, evidenceRoot);
  // The task's own work status (one task's facts, not the whole Work projection), as the task page reads it.
  const item = taskWorkSummaryOf(reader, current.id, now, access);
  const live = runs.find(run => run.finishedAt === null && !reviewerOffline(store, run, now)) ?? null;
  const planning = live?.role === "planner";
  const card = assignment === null || item === null ? null : assignmentCardOf(assignment, { workStatus: item.status, planning });
  const approval = approvalOf(scope);
  const approved = approval.approved;
  const report = ref?.deliverable === "report";
  const plannerRuns = runs.filter(run => run.role === "planner");
  // "Just code": no plan was asked for or written and the person's yes came with the task, so the chain has no Plan
  // and no Approval step (a client leaves those cards out).
  const justCode = plannerRuns.length === 0 && (ref?.plan ?? null) === null && approved;
  const journey = current.state === "cancelled" || item === null ? null : (() => {
    const read = assignment !== null ? assignmentStageOf(assignment, { token: item.status.token, views: item.status.views }, planning) : stageOfCode(item.status.token, { planning });
    const checks: RoadChecks = card?.status.check ?? null;
    return taskRoad(read, approved, current.state === "done", { checks, report });
  })();
  const facts: StepRowFacts = {
    journey,
    scout: report,
    status: card === null ? null : { status: { headline: card.status.headline }, attempts: card.attempts },
    approved: scope !== null && approved && scope.approvedBy !== null && scope.approvedAt !== null
      ? { by: scope.approvedBy, at: scope.approvedAt, automatic: AUTOMATIC.has(String(scope.approvalBasis ?? "")), rule: null, ...(scope.approvalBasis === "lead-for-owner" ? { viaLead: true } : {}) } : null,
    approve: null,
    plan: plannerRuns.length === 0 && ref?.plan == null ? null
      : { lead: null, by: plannerRuns[0]?.provider ?? null, at: plannerRuns.find(run => run.finishedAt !== null)?.finishedAt ?? null, planning },
    result: assignment?.receipt == null ? null : { selected: assignment.receipt },
    thread: runs.filter(isResultRun).map(run => ({ kind: "result", at: run.finishedAt! })),
  };
  const rows = stepRowsOf(facts);
  const checking = live?.phase === "verifying-proof";
  const checked = checking ? live : runs.find(one => one.id === assignment?.receipt?.runId);
  const check = checked && checkDisplay(store, checked.id, checking ? "running" : card?.status.check ?? null,
    checking ? null : assignment?.receipt?.checks.running ?? assignment?.receipt?.checks.level, now, checked.runner === localRunner);
  const checkRow = rows?.find(row => row.key === "checks");
  if (check && checkRow && checkRow.sentence !== CHECKS_FAILED_AGAIN && (checkRow.state === "done" || checkRow.state === "current" || checkRow.mark === "stuck")) {
    checkRow.sentence = check.sentence;
  }
  const cap = live ? steerCapabilityOf(store, live.id, now) : null;
  const part = assignment?.review?.reviewerRun === live?.id ? assignment?.review?.reviewPart : undefined;
  const setup = reader.lookupRef(root.id)?.workflowTask ? setupOfTask(store, root.id, viewer) : undefined;
  const builds = runs.filter(run => run.role === "builder" || run.role === "scout" || run.role === "repair");
  const reviews = runs.filter(run => run.role === "reviewer");
  // The Plan card's attempts are the planning attempts (root planner runs), never their correction children.
  const behind: Record<StepCard["key"], Run[]> = { plan: plannerRuns.filter(run => run.parentRun === null), approve: [], build: builds, checks: [], review: reviews, ready: [] };
  // The waiting approval's terms: the one summary every surface shows (approval-summary.ts), its key what a yes pins.
  const terms = scope === null || approved || ref?.plan === "requested" ? null : (() => {
    const summary = approvalSummaryOf(scope, summaryContextOf(store, current.id, scope, now));
    const saved = currentDocument(store, evidenceRoot, current.refId);
    return { key: saved.missing ? "" : approvalFormDigest(scope.digest, saved.current?.sha256 ?? null, summary.key), revision: summary.revision,
      reading: planReadingFor(store, evidenceRoot, current.refId, scope, summary, undefined, saved),
      decision: approvalDecisionFor(store, current.id, scope, now, { evidenceRoot, access, viewer, canSee }),
      rows: [...summary.revisionChanges, ...summary.decisions, ...(summary.why === null ? [] : [{ label: "Why model", words: summary.why }]), ...summary.differs].map(one => ({ label: one.label, words: one.words, lines: "lines" in one ? [...(one.lines ?? [])] : [] })),
      warnings: summary.warnings.map(one => one.words), usualLabel: summary.usualLabel, usual: summary.usual.map(one => ({ label: one.label, words: one.words })) };
  })();
  const cards: StepCard[] | null = current.state === "cancelled" ? cancelledCards(builds, current.updatedAt ?? null) : rows === null ? null : rows.map(row => ({
    key: row.key, label: row.label, state: row.state, mark: row.mark, sentence: row.sentence, at: row.at, needsYou: row.needsYou,
    inChain: !(justCode && (row.key === "plan" || row.key === "approve")),
    ...runFacts(behind[row.key]),
    ...(row.key === "approve" && terms !== null ? { terms } : {}),
  }));
  // The automatic review, where one ran: its own card after Checks (a chain's Review step reads the same way).
  if (cards !== null && reviews.length > 0) {
    const latest = reviews[0]!;
    const offline = reviewerOffline(store, latest, now);
    const state: StepCard["state"] = offline ? "stuck" : latest.finishedAt === null ? "current" : latest.outcome === "failed" || latest.outcome === "refused" ? "stuck" : "done";
    const at = cards.findIndex(one => one.key === "ready");
    cards.splice(at === -1 ? cards.length : at, 0, {
      key: "review", label: "Review", state, mark: offline ? "wait" : state === "current" ? "live" : state === "stuck" ? "stuck" : "done",
      sentence: offline ? REVIEW_OFFLINE : state === "current" ? part ? `Reviewing, ${part}` : "Reviewing now" : state === "stuck" ? "The review didn't finish" : "Reviewed",
      at: latest.finishedAt, needsYou: false, inChain: true, ...runFacts(reviews),
    });
  }
  const moved = item?.status.token === "moved-to-roadmap" ? movedToRoadmapOf(store, current.id) : null;
  const movedMeta = moved === null ? null : (() => {
    const parsedId = parseRoadmapItemId(moved.roadmapItemId);
    const row = parsedId === null ? undefined : store.handle.prepare("SELECT title, repo FROM roadmap_item WHERE id = ?").get(parsedId) as { title?: unknown; repo?: unknown } | undefined;
    const itemRepo = row?.repo == null ? null : String(row.repo);
    const itemTitle = row?.title != null && canSee(itemRepo) ? String(row.title) : null;
    return { itemId: moved.roadmapItemId, itemTitle, by: moved.by, reason: moved.reason, at: moved.at };
  })();
  if (card && assignment) phone?.status(card.status, assignment);
  const findings = phone?.findings ?? findingsOf(store, root.id, canSee);
  function recoveryOf(): StepCards["recovery"] {
    const task = current.id;
    if (!movedMeta && canRecover && viewer && current.state === "running" && !store.currentLiveLease(current.refId, now))
      return recoveryOffer(store, task, viewer, now, "retry", canSee);
    if (movedMeta || live || !recoveryAvailable()) return;
    const held = findings.find(one => one.state === "with-person");
    if (held) {
      const one = getFinding(store, held.id);
      if (one && one.repo === current.repo) {
        const bound = (() => {
          if (phone && current.state === "done") {
            const pins = resultPins(store, task, current.refId);
            if (!pins || !findingAppliesToCandidate(store, one, pins.run, task)) return null;
            return { runId: pins.run, head: pins.head, scopeDigest: pins.digest, requiresCandidate: true };
          }
          const builder = store.lastBuilderRun(current.refId);
          return findingCandidate(store, one, task, builder, builder?.scopeDigest ?? scope?.digest ?? null);
        })();
        if (!bound) return;
        if (!bound.requiresCandidate || (bound.head && bound.runId && bound.scopeDigest)) {
          const reply = one.answer?.round === one.rounds ? cleanFindingText(one.answer.detail, FINDING_TEXT_LIMIT) : "";
          const summary = reply ? `Reported issue\n${held.summary}\n\nBuilder’s reply\n${reply}` : held.summary;
          return { kind: "finding", task, summary, finding: one.id, round: one.rounds,
            ...(bound.runId && bound.head && bound.scopeDigest ? { run: bound.runId, head: bound.head, digest: bound.scopeDigest } : {}) };
        }
      }
    }
    if (scope && ref?.plan === "requested" && !approved && current.state === "queued" && item?.status.token === "planner-source") {
      const issue = plannerSourceProblemOf(store, task);
      if (issue) return { kind: "scope", task, summary: issue.detail, source: scope.digest, goal: scope.goal,
        paths: scope.touches.join("\n"), exclusions: scope.outOfScope ?? "", requirements: scope.acceptance.map(c => c.statement),
        budget: String(scope.budgetMicrousd ?? "none") };
    }
    if (viewer) {
      const kind = assignment?.primaryAction?.code === "recheck-stopped" ? "recheck"
        : item?.status.token === "terminal-dependency" ? "unlink"
        : item?.status.token === "signed-out" ? "resume"
        : item?.status.token === "needs-agent-profile" ? "route"
        : item?.status.token === "needs-scope" ? "initial" : null;
      if (kind) return recoveryOffer(store, task, viewer, now, kind, canSee);
    }
    const prior = family.otherActive.find(version => version.id === assignment?.primaryAction?.target.taskId);
    if (prior && current.state === "done" && prior.repo === current.repo && canSee(prior.repo)) {
      const ask = planAskOf(store, prior.id, prior.state, store.lookupRef(prior.id), store.getScope(prior.id),
        store.runsFor(prior.refId).some(run => run.finishedAt === null), now, false);
      if (ask) return { kind: "plan", task: prior.id, summary: prior.title, source: ask.source };
    }
  }
  const recovery = recoveryOf();
  const leadAnswers = family.versions.every(one => canSee(one.repo)) && canSee(current.repo) ? leadAnswersOf(store, family, viewer, phone !== undefined) : [];
  // A family can be waiting on a previous attempt. Never attach the options from another decision.
  const target = assignment?.primaryAction?.target;
  const question = includeQuestion && access.principal === "operator" && target?.decisionId && canSee(current.repo)
    ? store.getDecision(target.decisionId) : null;
  return {
    ...(recovery ? { recovery } : {}),
    ...(leadAnswers.length > 0 ? { leadAnswers } : {}),
    version: ENGINE_API_VERSION,
    ...(question && question.run === target?.runId && question.state !== "answered" && !question.answeredAt && !question.supersededReason ? {
      question: {
        id: question.id, text: question.question, recap: question.recap, agent: askingAgent(store, question.run),
        options: question.options.map(one => ({ id: one.id, label: one.label, consequence: one.consequence,
          recommended: one.id === question.recommendation, reversible: one.reversible })),
      },
    } : {}),
    task: { id: current.id, root: root.id, title: root.title, state: current.state, project: current.repo },
    chain: justCode ? "just-code" : "plan-first",
    // A moved or cancelled task keeps its own headline.
    headline: movedMeta !== null ? movedToRoadmapLabel(movedMeta.itemId) : current.state === "cancelled" ? "Cancelled" : card?.status.headline ?? null,
    ...(live && !movedMeta && recovery?.kind !== "retry" ? fileOverlapOf(store, live.id) : {}),
    liveRun: movedMeta !== null || recovery?.kind === "retry" ? null : live?.id ?? null,
    ...(live && !movedMeta && recovery?.kind !== "retry" ? {
      steer: { canSteer: cap?.send != null, reason: cap?.send ? null : cap?.words ?? null, pause: cap?.pause === true,
        stopRun: cap?.stop?.run ?? null, stopLabel: cap?.stop?.label ?? null },
      liveProgress: {
        title: checking && check ? "Running checks" : live.role === "reviewer" ? part ? `Reviewing · ${part}` : "Reviewing" : card?.status.headline ?? "Working",
        detail: checking && check ? [check.name, check.line].filter(Boolean).join(" · ")
          : runActivityOf(store, live, now).now?.reason.text ?? "",
        startedAt: checking ? check?.start ?? null : live.startedAt,
        changes: live.role === "builder" && live.worktree !== null && live.runner === localRunner,
      },
    } : {}),
    // The newest run of this task, live or finished: what a cancel names as the build it showed (store.cancelTask).
    latestRun: runs.reduce<number | null>((max, run) => max === null || run.id > max ? run.id : max, null),
    // The agent each step of THIS task runs (its approved, proposed or recommended route); null when it has no exact route.
    models: (() => {
      const routed = routeOfTask(store, current.id, ref, now);
      return routed?.kind === "route" ? routed.route.legs.map(leg => ({ phase: leg.phase, provider: leg.provider, model: leg.model, chosen: leg.chosen })) : null;
    })(),
    cards,
    // The result this task's page offers Accept and Send back on (chat-decide.ts resultFresh reads the same facts).
    review: movedMeta !== null ? null : assignment !== null && assignment.state === "ready-to-check" && assignment.receipt !== null && assignment.receipt.taskId === current.id
      ? { run: assignment.receipt.runId, receipt: assignment.receipt.digest, source: revisionSourceOf(scope?.digest ?? null),
        accept: acceptFactsOf(store, assignment, viewer, evidenceRoot) } : null,
    // The build Open build shell would open (the result waiting, else the newest build), and why it can't be, in the
    // words the start refuses with (server/terminals.ts takeOverOf): asked before anything is confirmed.
    shell: movedMeta !== null ? null : shellOf(store, family,
      assignment !== null && assignment.state === "ready-to-check" && assignment.receipt !== null && assignment.receipt.taskId === current.id
        ? assignment.receipt.runId : builds[0]?.id ?? null, current.refId, runs),
    failure: movedMeta !== null ? null : current.state === "failed" ? failureOf(store, ref?.id ?? null, current.repo, builds) : null,
    waiting: movedMeta !== null ? null : (() => {
      const waiting = waitingOf(store, current.id, now);
      if (waiting === null) return null;
      // What the agent said on its way out of the attempt that failed (a build, or a plan attempt), while it waits to try
      // again (the Steps tab shows it).
      const last = waiting.attempt === "plan" ? latestFinishedPlanner(plannerRuns) : latestFinishedAttempt(builds);
      return { ...waiting, agentSaid: last !== null && last.outcome === "failed" ? agentSaidOf(store, last.id) : null };
    })(),
    held: movedMeta !== null || current.state === "cancelled" || (!taskRecovery && current.state === "done") ? null : heldOf(store, ref?.id ?? null, builds, now),
    retry: movedMeta === null && (current.state === "failed" || (taskRecovery && assignment?.primaryAction?.code === "retry-task" && assignment.primaryAction.target.taskId === current.id))
      ? retryPinsOf(store, current.id) : null,
    planStopped: movedMeta !== null ? null : planStoppedOf(store, current.id, ref?.id ?? null, plannerRuns),
    plan: movedMeta !== null ? null : planAskOf(store, current.id, current.state, ref, scope, live !== null, now, terms?.key === ""),
    planQueued: movedMeta !== null || recovery ? false : planQueuedOf(store, current.state, ref, scope, live !== null, now),
    ...(movedMeta === null && item?.status.token === "waiting-dependency" ? waitsForOf(store, current.id, now, access, canSee) : {}),
    approval: scope !== null && approved && scope.approvedBy !== null
      ? { by: scope.approvedBy, you: viewer !== null && scope.approvedBy === viewer, automatic: AUTOMATIC.has(String(scope.approvalBasis ?? "")) } : null,
    // A model pick (POST /t/<task>/route): the digest it binds to, the configured choices it may name, and one waiting.
    scopeDigest: scope?.digest ?? null,
    agentChoices: movedMeta !== null || scope === null || !withChoices ? null : agentChoicesOf(store, current.id, ref, now),
    pendingAgentChange: ref === null ? null : pendingAgentChangeOf(store, ref.id),
    // Its landing history, when its work is already on its branch (display only).
    landing: assignment === null ? null : landedNowOf(store, assignment),
    // The approved check, when it holds the result back without a failure headline saying so: failed (a Complete task's
    // check that ran again), out of date (its command changed) or unreadable. A terminal marks only a failure as one.
    ...(card?.status.check === "failed" || card?.status.check === "stale" || card?.status.check === "unreadable" ? { check: card.status.check } : {}),
    ...(movedMeta !== null ? {} : (() => { const offer = runChecksOfferOf(store, assignment, card?.status.check ?? null); return offer === null ? {} : { runChecks: offer }; })()),
    // An accepted result behind main (stranger 17): Send back brings it up to date, so a terminal's r offers it too.
    ...(movedMeta !== null ? {} : (() => { const offer = assignment === null || assignment.receipt?.taskId !== current.id ? null : behindMainOfferOf(store, assignment, scope?.digest ?? null); return offer === null ? {} : { behindMain: offer }; })()),
    // Every build of this task, its revisions' included, newest first: "attempt N" is the Nth of them, as the task page
    // numbers its results (one count the person reads everywhere; the console's build ids count across tasks).
    familyBuilds: familyBuildsOf(reader, family, current.refId, runs),
    // The findings sent to this family (omitted when empty), and the stopped attempt its Resume names (omitted when none;
    // skipped for done, cancelled, live, or ready-to-check tasks so ordinary step reads stay within wire/SQL budgets).
    ...(findings.length === 0 ? {} : { findings }),
    ...(() => {
      if (movedMeta !== null || ref === null || current.state === "done" || current.state === "cancelled" || live !== null || assignment?.state === "ready-to-check" || !runs.some(r => r.role !== "reviewer" && r.outcome !== null)) return {};
      const control = taskControlOf(reader, ref.id, now);
      return control.kind === "paused" ? { stopped: { run: control.run } } : {};
    })(),
    ...(movedMeta === null ? {} : { movedToRoadmap: movedMeta }),
    ...(setup && { setup }),
    room: `task:${encodeURIComponent(root.id)}`,
  };
}

/** What a waiting task waits for, in its row's own words (for-you.ts taskWaits). A task the reader can't see is never named. */
function waitsForOf(store: Store, id: string, now: Date, access: WorkSummaryAccess, canSee: (repo: string | null) => boolean): Pick<StepCards, "waitsFor"> {
  const edges = store.blockerEdges(id), dispatch = diagnoseTaskDispatch(store, id, now, access.repos);
  // A follow-up waiting for its own parent has no link to name: its row's words stand.
  if (dispatch?.blockerTaskId != null && !edges.some(one => one.blocker === dispatch.blockerTaskId)) return {};
  const waitsFor = taskWaits(edges.map(({ blocker, untilLanded }) => {
    // Whether it still holds this task up is read for every one, so a finished one never shows; its title only where it may be seen.
    const ref = store.lookupRef(blocker), admitted = ref !== null && canSee(ref.repo), task = store.getTask(blocker);
    return { id: blocker, title: admitted ? task?.title ?? null : null, state: task?.state ?? null, admitted, ...(untilLanded && !taskVersionLanded(store, blocker) ? { untilLanded: true } : {}) };
  }));
  return waitsFor === null ? {} : { waitsFor };
}

/** The builds of every version of a task, newest first (the current version's runs already read are reused). */
function familyBuildsOf(store: Store, family: TaskFamily, currentRef: number, currentRuns: readonly Run[]): number[] {
  const isBuild = (run: Run) => run.role === "builder" || run.role === "scout" || run.role === "repair";
  return family.versions.flatMap(version => version.refId === currentRef ? currentRuns : store.runsFor(version.refId))
    .filter(isBuild).map(run => run.id).sort((a, b) => b - a);
}

/** The family's findings as rows (StepCards.findings): newest first, at most FINDINGS_MAX, read in one statement, only
 * those on a project the reader can see, their words cleaned (no controls, no secrets). */
function findingsOf(store: Store, familyRoot: string, canSee: (repo: string | null) => boolean): NonNullable<StepCards["findings"]> {
  return findingRowsOfFamily(store, familyRoot, FINDINGS_MAX).filter(one => one.repo !== null && canSee(one.repo)).map(one => ({
    id: one.id, source: one.source, from: cleanFindingText(findingFromWords(one), 200), severity: one.severity,
    file: one.file === null ? null : cleanFindingText(one.file, 500) || null, line: one.line, summary: cleanFindingText(one.summary, FINDING_TEXT_LIMIT), state: one.state,
  }));
}

/** What Run checks again posts (POST /r/<run>/checks `level`, the task page's own Run checks): the current result's build
 * and the level the project has a command for, when its check failed, is out of date, can't be read or didn't run.
 * Display only: who may run them is the console's to decide at the post (server/tasks.ts runFollowUp), exactly as for
 * the page. Null otherwise; nothing is read unless the check holds the result back. */
function runChecksOfferOf(store: Store, assignment: AssignmentSnapshot | null, check: string | null): NonNullable<StepCards["runChecks"]> | null {
  if (check !== "failed" && check !== "stale" && check !== "unreadable" && check !== "not-run") return null;
  const receipt = assignment?.receipt ?? null;
  if (receipt === null || receipt.head === null || receipt.completionKind === "research-report" || assignment!.repo === null || store.isDemo()) return null;
  const level = store.liveVerifyCommand(assignment!.repo) !== null ? "full" as const : liveQuickCommand(store, assignment!.repo) !== null ? "quick" as const : null;
  return level === null ? null : { run: receipt.runId, level };
}

/** What Send back posts for an accepted result behind its project's main (StepCards.behindMain): only in a project
 * without pull requests, not landed, and not after a catch-up that conflicted with main as it is now (then sending it
 * back can't help). Display only: the post proves everything again. Null otherwise. */
function behindMainOfferOf(store: Store, assignment: AssignmentSnapshot, scopeDigest: string | null): NonNullable<StepCards["behindMain"]> | null {
  const receipt = assignment.receipt;
  if (assignment.state !== "complete" || receipt === null || receipt.head === null || receipt.completionKind === "research-report" || assignment.repo === null || store.isDemo()) return null;
  if (publishesThroughPullRequests(store, assignment.repo) || landedNowOf(store, assignment) !== null) return null;
  const standing = behindMainOf(store, assignment, undefined);
  if (standing === null || standing.main === null || standing.behind === null || standing.behind === 0 || standing.conflict !== null) return null;
  return { run: receipt.runId, receipt: receipt.digest, source: revisionSourceOf(scopeDigest), main: standing.main, behind: standing.behind, note: upToDateNote(standing.main) };
}

/** The words Open build shell is refused with when its build has nothing to open on, as the start itself says them
 * (server/terminals.ts takeOverOf, which re-proves every one of them when a terminal is asked for). */
export const SHELL_NO_RESULT = "This build has no saved result yet. Wait for it to finish (or stop it), then open the build shell.";
export const SHELL_NO_COMMIT = "This build has no saved commit to open a terminal on.";

/** Open build shell's build (`run`) and why it can't be opened (null: it can be, as far as the saved facts say). */
function shellOf(store: Store, family: TaskFamily, runId: number | null, currentRef?: number, currentRuns?: readonly Run[]): StepCards["shell"] {
  if (runId === null) return null;
  const cached = currentRuns?.find(one => one.id === runId && isTakeOverRun(one)) ?? null;
  const run = cached
    ?? family.versions
      .flatMap(version => version.refId === currentRef && currentRuns !== undefined ? currentRuns : store.runsFor(version.refId))
      .find(one => one.id === runId && isTakeOverRun(one))
    ?? null;
  if (run === null) return { run: runId, why: SHELL_NO_RESULT };
  if (takeOverRevisionOf(run) === null) return { run: runId, why: SHELL_NO_COMMIT };
  return { run: runId, why: null };
}

/** A failed task's latest finished build attempt in one plain line, how many attempts in a row failed (newest first,
 * stopping at the first that didn't), and its suggestion (needs-you.ts, the words the task page says). */
function failureOf(store: Store, taskRef: number | null, repo: string | null, builds: readonly Run[]): NonNullable<StepCards["failure"]> {
  const last = latestFinishedAttempt(builds);
  // The engine's own count (claim.ts addStrike): failures since the last success or the last person's Retry, which
  // clears them (store.requeueTask resetStrikes). The words "N consecutive failures" mean exactly that.
  const failedInARow = taskRef === null ? 0
    : Number(store.handle.prepare("SELECT strikes FROM task_ref WHERE id = ?").get(taskRef)?.["strikes"] ?? 0);
  const agentSaid = last === null ? null : agentSaidOf(store, last.id);
  const codexHint = last === null || last.provider !== "codex" ? null : codexOfflineDependencySuggestion({
    provider: last.provider,
    agentSaid,
    hasSetup: repo !== null && store.liveWorktreeSetup(repo) !== null,
  });
  return { line: failedAttemptSentence(last?.reason), failedInARow, suggestion: last === null ? null : (codexHint ?? stopSuggestionOf(last.reason)),
    agentSaid };
}

/** A cancelled task's history: its builds as they ran, then Cancelled, the end (no road goes on from there). */
function cancelledCards(builds: readonly Run[], at: string | null): StepCard[] {
  const out: StepCard[] = [];
  const latest = builds[0] ?? null;
  if (latest !== null) {
    const failed = latest.outcome === "failed" || latest.outcome === "refused" || wasInterrupted(latest);
    out.push({ key: "build", label: "Build", state: failed ? "stuck" : "done", mark: failed ? "stuck" : "done",
      sentence: failed ? failedAttemptSentence(latest.reason).replace(/[.\s]+$/, "") : "The build finished", at: latest.finishedAt,
      needsYou: false, inChain: true, ...runFacts(builds) });
  }
  out.push({ key: "ready", label: "Cancelled", state: "skipped", mark: "skipped", sentence: "Cancelled: nothing else will run for this task.",
    at, needsYou: false, inChain: true, ...runFacts([]) });
  return out;
}

/** A person's hold on a queued task (the operator's own: "Hold the next attempt", the terminal's Stop retrying): what
 * Resume releases (POST /t/<task>/unhold with `hold`, proved where it is released), its reason, and the last build's
 * failure in a short line. Null when no such hold stands. */
function heldOf(store: Store, taskRef: number | null, builds: readonly Run[], now: Date): StepCards["held"] {
  if (taskRef === null) return null;
  const hold = store.activeHolds(taskRef, now).find(one => one.ownerKind === "operator") ?? null;
  if (hold === null) return null;
  const last = latestFinishedAttempt(builds);
  return { id: hold.id, reason: hold.reason,
    lastFailure: last !== null && last.outcome === "failed" ? failedAttemptSentence(last.reason).replace(/[.\s]+$/, "") : null };
}

/** When a waiting task tries again, why its last attempt stopped, and whether that attempt was a build or a plan
 * (contracts/engine-api.ts waitingSchema). */
type Waiting = { retryAt: string | null; lastFailure: string | null; attempt: "build" | "plan" };

/** A queued task waiting to start again: when the next try is due (its backoff hold's end; null: when a builder is
 * free) and the last build's failure in one short line. Null unless the task is queued and its last build failed or a
 * backoff holds it. */
export function waitingOf(store: Store, taskId: string, now: Date): Waiting | null {
  return waitingForTasks(store, [taskId], now).get(taskId) ?? null;
}


/** The agent behind each Work row, by the row's id: the run its thread shows (`run`), else its newest build or plan, else
 * the agent chosen for it. One statement for the page; a row with no agent yet is left out. */
export function agentsForRows(store: Store, rows: readonly { id: string; task: string; run: number | null }[]): Map<string, string> {
  if (rows.length === 0) return new Map();
  return new Map(store.handle.prepare(`SELECT json_extract(j.value,'$.id') AS id, COALESCE((SELECT provider FROM run WHERE id = json_extract(j.value,'$.run')),
      (SELECT provider FROM run WHERE task_ref = t.id AND role <> 'reviewer' ORDER BY id DESC LIMIT 1), t.agent_provider, t.plan_provider) AS provider
    FROM json_each(?) j JOIN task_ref t ON t.backend = 'built-in' AND t.external_id = json_extract(j.value,'$.task')`).all(JSON.stringify(rows))
    .flatMap(row => typeof row["provider"] === "string" ? [[String(row["id"]), row["provider"]] as const] : []));
}

/**
 * waitingOf for many tasks at once (the Work rows read): one statement whatever the number of rows, never a few per
 * row. Tasks with nothing to wait on are absent.
 */
export function waitingForTasks(store: Store, taskIds: readonly string[], now: Date): Map<string, Waiting> {
  const out = new Map<string, Waiting>();
  const ids = [...new Set(taskIds)];
  if (ids.length === 0) return out;
  const at = now.toISOString();
  // One statement: the queued built-in tasks among them, each with its earliest-held active backoff (activeHolds' order)
  // and its latest finished build attempt (ended means a finish time or an outcome: latestFinishedAttempt).
  const rows = store.handle.prepare(`SELECT task.id AS task,
      EXISTS (SELECT 1 FROM hold WHERE hold.task_ref = task_ref.id AND hold.owner_kind = 'backoff' AND (hold.until IS NULL OR hold.until > ?)) AS held,
      (SELECT hold.until FROM hold WHERE hold.task_ref = task_ref.id AND hold.owner_kind = 'backoff' AND (hold.until IS NULL OR hold.until > ?) ORDER BY hold.held_at, hold.id LIMIT 1) AS until,
      (SELECT run.outcome FROM run WHERE run.task_ref = task_ref.id AND run.role IN ('builder', 'scout', 'repair', 'planner') AND NOT (run.role = 'planner' AND run.parent_run IS NOT NULL) AND (run.finished_at IS NOT NULL OR run.outcome IS NOT NULL) ORDER BY run.id DESC LIMIT 1) AS outcome,
      (SELECT run.reason FROM run WHERE run.task_ref = task_ref.id AND run.role IN ('builder', 'scout', 'repair', 'planner') AND NOT (run.role = 'planner' AND run.parent_run IS NOT NULL) AND (run.finished_at IS NOT NULL OR run.outcome IS NOT NULL) ORDER BY run.id DESC LIMIT 1) AS reason,
      (SELECT run.role FROM run WHERE run.task_ref = task_ref.id AND run.role IN ('builder', 'scout', 'repair', 'planner') AND NOT (run.role = 'planner' AND run.parent_run IS NOT NULL) AND (run.finished_at IS NOT NULL OR run.outcome IS NOT NULL) ORDER BY run.id DESC LIMIT 1) AS role,
      (SELECT run.handoff FROM run WHERE run.task_ref = task_ref.id AND run.role IN ('builder', 'scout', 'repair', 'planner') AND NOT (run.role = 'planner' AND run.parent_run IS NOT NULL) AND (run.finished_at IS NOT NULL OR run.outcome IS NOT NULL) ORDER BY run.id DESC LIMIT 1) AS handoff
    FROM task JOIN task_ref ON task_ref.backend = 'built-in' AND task_ref.external_id = task.id
    WHERE task.state = 'queued' AND task.id IN (${ids.map(() => "?").join(", ")})
      -- A person's hold (Stop retrying, a pause, a question, an incident) means it isn't waiting to try again.
      AND NOT EXISTS (SELECT 1 FROM hold WHERE hold.task_ref = task_ref.id AND hold.owner_kind <> 'backoff' AND (hold.until IS NULL OR hold.until > ?))`).all(at, at, ...ids, at);
  for (const row of rows) {
    const failed = row["outcome"] === "failed";
    const held = Number(row["held"]) === 1;
    if (!failed && !held) continue;
    out.set(String(row["task"]), {
      retryAt: held && row["until"] != null ? String(row["until"]) : null,
      lastFailure: !failed ? null : ((row["role"] === "planner" ? neverStartedWhy(row["reason"], row["handoff"]) : null) ??
        failedAttemptSentence(row["reason"] == null ? null : String(row["reason"])).replace(/[.\s]+$/, "")),
      // The latest attempt that ended was a planning turn (the planner's own backoff): the plan is tried again, not a build.
      attempt: row["role"] === "planner" ? "plan" : "build",
    });
  }
  return out;
}

/** Who ran a step's latest run, when its runs started and ended, and their cost together (an API-key run's priced spend, reported-usage.ts shownRunCostUsd). Runs are newest first. */
export function runFacts(runs: readonly DisplayRun[]): Pick<StepCard, "agent" | "startedAt" | "latestStartedAt" | "finishedAt" | "costUsd" | "runs"> {
  const latest = runs[0] ?? null;
  const costs = runs.map(shownRunCostUsd).filter((one): one is number => typeof one === "number" && Number.isFinite(one));
  return {
    agent: latest === null ? null : { provider: latest.provider, model: latest.modelReported ?? latest.model ?? null,
      ...(latest.modelChange && { modelChange: latest.modelChange.line }) },
    startedAt: runs.at(-1)?.startedAt ?? null,
    ...(latest?.startedAt && { latestStartedAt: latest.startedAt }),
    finishedAt: latest?.finishedAt ?? null,
    costUsd: costs.length === 0 ? null : Math.round(costs.reduce((sum, one) => sum + one, 0) * 1e6) / 1e6,
    runs: runs.map(run => run.id),
  };
}

// ---- the result's diff, file by file -------------------------------------------------------------------------------

/** The family's result runs, newest first: every run the Result tab can pick. */
export function resultRunsOf(store: Store, family: TaskFamily): Run[] {
  return family.versions.flatMap(version => store.runsFor(version.refId)).filter(isResultRun).sort((a, b) => b.id - a.id);
}

/** Every builder or scout run in the family that a live terminal can open on, newest first. */
export function takeOverRunsOf(store: Store, family: TaskFamily): Run[] {
  return family.versions.flatMap(version => store.runsFor(version.refId)).filter(isTakeOverRun).sort((a, b) => b.id - a.id);
}

/** The patch cut at each file's `diff --git` line: each file's own text, in the patch's order. */
export function patchFiles(text: string): string[] {
  // Each part without the newline that ends it (that newline belongs to the boundary, not to a last empty line).
  return text.replace(/\r\n/g, "\n").split(/^(?=diff --git )/m).filter(part => part.startsWith("diff --git ")).map(part => part.replace(/\n$/, ""));
}

type DiffSource = { ok: true; patch: string; truncated: boolean; stat: ReturnType<typeof terminalDiffView> } | { ok: false; problem: string };

function liveFallbackDiffOf(store: Store, run: Run, view: NonNullable<ReturnType<typeof terminalDiffView>>): DiffSource | null {
  const base = validSha(run.baseRevision);
  const head = validSha(run.headRevision);
  if (base === null || head === null) return null;
  let repo: string | null = null;
  try { repo = store.refById(run.taskRef)?.repo ?? null; } catch { repo = null; }
  if (repo === null) return null;
  let cleanPaths: string[] = [];
  const stat = view.stat;
  if (stat !== null && !("problem" in stat) && !stat.filesTruncated) {
    cleanPaths = stat.files
      .filter(one => one.additions !== null && !isTransientDiffBloat(one.path))
      .map(one => one.path)
      .sort((a, b) => (a.startsWith("evidence/") ? 1 : 0) - (b.startsWith("evidence/") ? 1 : 0) || a.localeCompare(b))
      .slice(0, 200);
  } else {
    try {
      const ns = viewedGitSync(
        repo,
        ["--no-replace-objects", "diff", "--numstat", "-z", base, head],
        { timeoutMs: 10_000, maxBuffer: 4 * 1024 * 1024, binding: { repo } },
      );
      if (ns.status === 0 && typeof ns.stdout === "string") {
        cleanPaths = cleanSourcePathsFromNumstat(ns.stdout, 200);
      }
    } catch { /* fall back to whatever view.stat had */ }
    if (cleanPaths.length === 0 && stat !== null && !("problem" in stat)) {
      cleanPaths = stat.files
        .filter(one => one.additions !== null && !isTransientDiffBloat(one.path))
        .map(one => one.path)
        .slice(0, 200);
    }
  }
  if (cleanPaths.length === 0) return null;
  try {
    const ran = viewedGitSync(
      repo,
      ["--no-replace-objects", "--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--no-color", base, head, "--", ...cleanPaths],
      { timeoutMs: 10_000, maxBuffer: 4 * 1024 * 1024, binding: { repo } },
    );
    if (ran.status !== 0 || typeof ran.stdout !== "string" || ran.stdout.trim() === "") return null;
    const patch = savedPatch(ran.stdout);
    return { ok: true, patch, truncated: true, stat: view };
  } catch {
    return null;
  }
}

function diffSourceOf(store: Store, evidenceRoot: string, run: Run, view = terminalDiffView(store.artifactsFor(run.id), evidenceRoot)): DiffSource {
  if (view === null) return { ok: false, problem: "This result recorded no changes." };
  if (view.patch === null) return { ok: false, problem: "This result's changes weren't saved." };
  if ("problem" in view.patch) {
    const fallback = liveFallbackDiffOf(store, run, view);
    if (fallback !== null) return fallback;
    return { ok: false, problem: `This result's changes can't be shown: ${view.patch.problem}.` };
  }
  return { ok: true, patch: view.patch.text, truncated: view.patch.truncated, stat: view };
}

function resultScreensOf(store: Store, root: string, run: Run, artifacts: Artifact[]) {
  const proof = artifacts.some(file => file.kind === "proof") ? forDisplay(() => readVerifiedProofForRun(store, root, run.id)) : null;
  const files = artifacts.filter(file => file.kind === "screenshot");
  const { screenshots, uncapturedScreenshots } = screenshotView(run, files, root, proof?.ok ? proof.proof : null, verifyArtifact);
  const shots = screenshots.filter(one => one.problem === null && files.some(file => file.id === one.artifactId && !file.truncated && file.captureStatus !== "failed"));
  return { shots, unavailable: uncapturedScreenshots.length + screenshots.length - shots.length };
}

type ReviewRead = { family: TaskFamily; access: WorkSummaryAccess; now: Date };
function reviewFor(store: Store, root: string, run: Run, read?: ReviewRead) {
  const current = read?.family.current;
  return read && current?.state === "done" && current.refId === run.taskRef
    ? assignmentOf(store, current.id, read.now, read.access, root) : null;
}

function patchIndex(patch: string) {
  const parts = patchFiles(patch);
  return { parts, files: parts.map((text, index) => changedFile(text, index, path => path)) };
}

// The deck already has the receipt it offers to Accept. Never join another run's
// evidence to it, or substitute a fresh checkout diff for missing saved bytes.
export function resultEvidenceOf(store: Store, root: string, run: Run, assignment: AssignmentSnapshot | null, now: Date | undefined,
  saved: { artifacts?: Artifact[]; proof?: TaskResult["proof"]; screens?: ReturnType<typeof resultScreensOf>; view?: ReturnType<typeof terminalDiffView>; index?: ReturnType<typeof patchIndex> } = {}): { evidence?: ResultEvidenceSummary } {
  const receipt = assignment?.receipt;
  const commit = validSha(run.headRevision);
  if (!now || assignment?.state !== "ready-to-check" || !receipt || receipt.runId !== run.id || !commit || receipt.head !== commit ||
    receipt.taskId !== store.externalIdFor(run.taskRef)) return {};
  const artifacts = saved.artifacts ?? store.artifactsFor(run.id);
  if (receipt.artifacts.length !== artifacts.length || artifacts.some((file, i) =>
    file.id !== receipt.artifacts[i]?.id || file.sha256 !== receipt.artifacts[i]?.sha256)) return {};
  const { shots, unavailable } = saved.screens ?? resultScreensOf(store, root, run, artifacts);
  const screenshots = leadScreenshots(shots.map(one => ({ artifact: one.artifactId, caption: one.caption })));
  const proof = saved.proof ?? forDisplay(() => resultProof(store, root, run, artifacts, now).proof);
  const view = saved.view === undefined ? forDisplay(() => terminalDiffView(artifacts, root)) : saved.view;
  const stat = view?.stat;
  // A resumed build's patch starts at the whole task's base, which can predate this attempt.
  const inventory = artifacts.find(file => file.kind === "diff-stat");
  const valid = stat && !("problem" in stat) && inventory && !inventory.truncated && inventory.captureStatus !== "failed"
    && Number.isSafeInteger(stat.fileCount) && stat.fileCount >= 0 ? stat : null;
  const patch = view?.patch;
  const unverified = (view && !valid) || (patch && "problem" in patch);
  const problem = valid && valid.head !== commit ? "The saved changes belong to another commit."
    : unverified ? "The saved changes couldn’t be verified."
    : !patch && run.outcome !== "no-change" ? "No changes were saved." : null;
  const verified = !problem && patch && "text" in patch ? patch : null;
  const { files, parts } = verified ? saved.index ?? patchIndex(verified.text) : { files: [], parts: [] };
  return { evidence: {
    task: receipt.taskId, run: run.id, commit, receipt: receipt.digest, screenshots,
    checks: previewChecks(receipt.checks, proof ?? [], artifacts),
    omittedScreenshots: shots.length - screenshots.length, unavailableScreens: unavailable,
    ...previewChanges(files, parts, valid?.head === commit ? valid.fileCount : 0),
    patchTruncated: verified?.truncated ?? false, problem,
  } };
}

/** A result's changed files with their counts, from its sealed patch (counted from the patch itself, so the list and the
 * hunks read the same bytes), and the saved stat's totals where it verified. */
export function resultDiffOf(store: Store, evidenceRoot: string, taskId: string, run: Run | null): ResultDiff {
  const empty = (problem: string): ResultDiff => ({ version: ENGINE_API_VERSION, task: taskId, run: run?.id ?? null, totals: null, files: [], patchTruncated: false, problem });
  if (run === null) return empty("No result yet.");
  const source = diffSourceOf(store, evidenceRoot, run);
  if (!source.ok) return empty(source.problem);
  const { files } = patchIndex(source.patch);
  const stat = source.stat?.stat;
  const totals = stat == null || "problem" in stat ? null
    : { files: stat.fileCount, additions: stat.additions, deletions: stat.deletions, binary: stat.binaryCount, filesTruncated: stat.filesTruncated };
  return { version: ENGINE_API_VERSION, task: taskId, run: run.id, totals, files, patchTruncated: source.truncated, problem: null };
}

/** A patch's file as the list shows it: its counts read from its own lines, its names as `shown` says them. */
function changedFile(text: string, index: number, shown: (path: string) => string): ResultDiff["files"][number] {
  const parsed = parseReviewDiff(text, "index").files[0];
  let additions = 0, deletions = 0, inHunk = false;
  for (const line of text.split("\n")) {
    if (line.startsWith("@@ ")) inHunk = true;
    else if (inHunk && line.startsWith("+")) additions += 1;
    else if (inHunk && line.startsWith("-")) deletions += 1;
  }
  const binary = /^(?:Binary files .* differ|GIT binary patch)$/m.test(text);
  return { file: index, path: shown(parsed?.path ?? "changed file"), oldPath: parsed?.oldPath == null ? null : shown(parsed.oldPath), additions, deletions, binary, hunks: parsed?.hunks.length ?? 0 };
}

/** File `file` of a patch, parsed (`clean` first), or null when there is no such file. */
function patchFileOf(patch: string, file: number, clean: (text: string) => string = text => text) {
  const text = patchFiles(patch)[file];
  const parsed = text === undefined ? null : parseReviewDiff(clean(text));
  const one = parsed?.files[0];
  return parsed === null || one === undefined ? null : { text: text!, one, linesTruncated: parsed.linesTruncated };
}

/** One file's hunks from a result's sealed patch, or null when the result or the file isn't there. */
export function resultDiffFileOf(store: Store, evidenceRoot: string, taskId: string, run: Run, file: number): ResultDiffFile | null {
  const source = diffSourceOf(store, evidenceRoot, run);
  const parsed = source.ok ? patchFileOf(source.patch, file) : null;
  if (parsed === null) return null;
  const one = parsed.one;
  return { version: ENGINE_API_VERSION, task: taskId, run: run.id, file: { file, path: one.path, oldPath: one.oldPath, meta: one.meta, hunks: one.hunks, lineCount: patchLineCount(one.hunks) }, linesTruncated: parsed.linesTruncated };
}

/** What accepting a waiting result means for `viewer`, read the way the completion reads it (assignment.ts
 * acknowledgeCurrent, acceptAndCompleteAsOperator; result-page's personCompletionRefusal): words only, never permission. */
function acceptFactsOf(store: Store, assignment: AssignmentSnapshot, viewer: string | null, evidenceRoot: string): NonNullable<StepCards["review"]>["accept"] {
  const receipt = assignment.receipt!;
  const blockers = assignment.readiness?.blockers ?? [];
  // Cheap first (wire budgets): only a project that protects something can need a second person, and only then are the
  // result's changed files read (protectedResultProblem answers null at once for a project without rules, so this is
  // the same answer as personCompletionRefusal's, without reading every build's file list for nothing).
  const rules = assignment.repo === null ? null : store.approvalRules(assignment.repo);
  const guarded = rules !== null && (rules.protectProject || rules.protectedPaths.length > 0);
  return {
    owed: owedAcceptance(receipt, blockers),
    blockers: blockers.map(one => one.message),
    needs: guarded ? personCompletionRefusal(store, receipt.taskId, receipt.runId, viewer, evidenceRoot) : fastCompletionProblem(store, receipt.taskId, receipt.runId, viewer),
  };
}

/** The largest file a context read loads (its head blob), and the longest line it sends. */
const CONTEXT_FILE_BYTES = 2 * 1024 * 1024;
const CONTEXT_LINE_CHARS = 2_000;
const HIDDEN_CONTEXT = "This file holds what looks like a private key or secret, so its hidden lines aren't shown here.";
/**
 * Lines `from`..`from + count - 1` of one file of a result as its build left it, to show context its hunks hide
 * (T2's context expand). The file is the patch's own file `file` (the same sealed bytes the hunks read), read at the
 * run's recorded head commit from the project's repository as Toolroll records them (`repo`, `run.headRevision`), never
 * from anything a checkout says: the head must be the one the saved stat names, and the read goes through the hardened
 * view (viewedGitSync: no config, hooks, filters or network the checkout chose). At most DIFF_CONTEXT_MAX lines, from a
 * file of at most CONTEXT_FILE_BYTES that is text; a line that looks like a key is replaced as the saved diff does.
 * null when the result or the file isn't there.
 */
export function resultDiffContextOf(store: Store, evidenceRoot: string, taskId: string, run: Run, file: number, from: number, count: number,
  repo: string | null): ResultDiffContext | null {
  const source = diffSourceOf(store, evidenceRoot, run);
  const parsed = source.ok ? patchFileOf(source.patch, file) : null;
  if (parsed === null || !source.ok) return null;
  const { text, one } = parsed;
  const answer = (lines: ResultDiffContext["lines"], lineCount: number | null, problem: string | null): ResultDiffContext =>
    ({ version: ENGINE_API_VERSION, task: taskId, run: run.id, file, from, lines, lineCount, problem });
  const unread = "The rest of this file can't be read here. Press w to see it in the browser.";
  if (!Number.isSafeInteger(from) || from < 1 || !Number.isSafeInteger(count) || count < 1 || count > DIFF_CONTEXT_MAX) return answer([], null, unread);
  if (/^deleted file mode /m.test(text) || /^\+\+\+ \/dev\/null$/m.test(text)) return answer([], 0, "This file was removed by the change.");
  // The patch can be the only place a marker survives, for example when the edit removed it.
  if (hiddenKeyLine(text)) return answer([], null, HIDDEN_CONTEXT);
  const stat = source.stat?.stat;
  const head = run.headRevision;
  if (repo === null || head === null || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(head) || stat == null || "problem" in stat || stat.head !== head) return answer([], null, unread);
  // Which file: the one git itself listed as changed for this run (the saved stat, its names NUL-delimited from git),
  // matched exactly by the patch file's name. Text inside the patch never chooses another file to read.
  const path = stat.files.map(changed => changed.path).find(changed => changed === one.path) ?? null;
  if (path === null || path === "" || path.startsWith("/") || path.split("/").some(part => part === ".." || part === "." || part === "")
    || /[\u0000-\u001f\u007f]/.test(path)) return answer([], null, unread);
  let bytes: Buffer;
  try {
    const listed = viewedGitSync(repo, ["--no-replace-objects", "--literal-pathspecs", "ls-tree", "-z", "-l", "--full-tree", head, "--", path],
      { timeoutMs: 10_000, maxBuffer: 64 * 1024, binding: { repo } });
    if (listed.status !== 0) return answer([], null, unread);
    const entry = listed.stdout.split("\0").map(row => /^(\d{6}) (\w+) ([0-9a-f]{40,64}) +(\d+|-)\t(.+)$/s.exec(row)).find(match => match !== null && match[5] === path);
    if (entry == null) return answer([], 0, "This file isn't in the result's commit.");
    const [, mode, kind, oid, sized] = entry as unknown as [string, string, string, string, string];
    if (kind !== "blob" || (mode !== "100644" && mode !== "100755") || sized === "-") return answer([], null, "This file isn't text.");
    const size = Number(sized);
    if (size > CONTEXT_FILE_BYTES) return answer([], null, "This file is too large to show here. Press w to see it in the browser.");
    const read = viewedGitSync(repo, ["--no-replace-objects", "cat-file", "blob", oid], { timeoutMs: 10_000, maxBuffer: size + 1024, binding: { repo }, buffer: true });
    if (read.status !== 0 || read.stdout.length !== size) return answer([], null, unread);
    bytes = read.stdout;
  } catch {
    return answer([], null, unread);
  }
  return contextLines(bytes, from, count, answer);
}

function contextLines<T>(bytes: Buffer, from: number, count: number, answer: (lines: ResultDiffContext["lines"], lineCount: number | null, problem: string | null) => T): T {
  let content: string;
  try {
    if (bytes.includes(0)) throw new Error("binary");
    content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return answer([], null, "This file isn't text.");
  }
  // A private key can span lines, and any window could start or end inside one: a file holding key material anywhere
  // shows none of its hidden lines here (not only the lines asked for).
  if (keyMaterialIn(content)) return answer([], null, HIDDEN_CONTEXT);
  const all = content.split("\n");
  if (all.at(-1) === "") all.pop();
  const lineCount = all.length;
  const whole = all.slice(from - 1, from - 1 + count).map(line => line.replace(/\r$/, ""));
  // The saved diff's rule for keys (evidence.ts), on each line WHOLE (before any cut, so a key across the cut is found):
  // checked as lines the change adds, each hit replaced by its marker; only then is a long line shortened.
  const hits = new Map(scanPatchForSecrets(["diff --git a/f b/f", `@@ -0,0 +1,${whole.length} @@`, ...whole.map(line => `+${line}`)].join("\n")).map(hit => [hit.line - 3, hit.name] as const));
  const lines = whole.map((line, index) => {
    const name = hits.get(index);
    const clean = cleanLiveText(line);
    const shown = name !== undefined ? `[redacted: ${name} detected on this line]` : keyBodyShaped(clean) ? HIDDEN_LINE : clean.slice(0, CONTEXT_LINE_CHARS);
    return { newLine: from + index, text: shown };
  });
  return answer(lines, lineCount, null);
}

/** `GET /t/<task>/result[?run=<id>]`: the task's human-readable verified deliverable (scout report, builder handoff, and verified screenshots). */
export function taskResultOf(store: Store, evidenceRoot: string, family: TaskFamily, run: Run | null, now: Date, access?: WorkSummaryAccess): TaskResult {
  const ref = store.lookupRef(family.current.id);
  const deliverable: "code" | "report" = ref?.deliverable === "report" || run?.role === "scout" ? "report" : "code";
  if (run === null) return { version: ENGINE_API_VERSION, task: family.root.id, deliverable, run: null, role: null, outcome: null, verdict: null, summary: null, report: null, handoff: null, screenshots: [] };
  const review = access ? reviewFor(store, evidenceRoot, run, { family, now, access }) : null;
  const artifacts = store.artifactsFor(run.id);
  const reportArtifact = [...artifacts].reverse().find(one => one.kind === "report");
  let report: TaskResult["report"] = null;
  if (reportArtifact !== undefined) {
    let read: ReturnType<typeof readVerifiedArtifact>;
    try {
      read = readVerifiedArtifact(evidenceRoot, reportArtifact);
    } catch {
      read = { ok: false, problem: "the report file could not be read" };
    }
    if (!read.ok) {
      report = { ok: false, problem: read.problem };
    } else {
      const parsed = parseReport(read.content.toString("utf8"), { stored: true });
      if (!parsed.ok) {
        report = {
          ok: false,
          problem: reportArtifact.truncated
            ? "the report was shortened at storage and cannot be read; the missing part was never captured"
            : "the stored report is not a report this console can read",
        };
      } else {
        const shots = reportShotsOf(artifacts, evidenceRoot, run.id, parsed.report.images).map(shot => ({
          file: shot.file,
          caption: shot.caption,
          url: shot.url,
          artifactUrl: shot.artifactId === null ? null : `/r/${run.id}/evidence/${shot.artifactId}`,
          problem: shot.problem,
        }));
        report = {
          ok: true,
          title: parsed.report.title,
          summary: parsed.report.summary,
          document: parsed.report.report,
          truncated: reportArtifact.truncated,
          items: parsed.report.items,
          followUps: parsed.report.followUps,
          shots,
        };
      }
    }
  }
  const handoffView = structuredHandoffView(artifacts, evidenceRoot);
  const handoff: TaskResult["handoff"] = handoffView === null ? null : {
    conclusion: handoffView.conclusion,
    changes: handoffView.changes,
    verification: handoffView.verification,
    followUps: handoffView.followUps,
    decisions: handoffView.report.decisions,
    assumptions: handoffView.report.assumptions,
    notDone: handoffView.report.notDone,
    risks: handoffView.report.risks,
  };
  const proof = forDisplay(() => resultProof(store, evidenceRoot, run, artifacts, now));
  const screens = resultScreensOf(store, evidenceRoot, run, artifacts);
  const screenshots = screens.shots.map(one => ({
    caption: one.caption, path: one.path, url: `/r/${run.id}/evidence/${one.artifactId}`,
  }));
  const unavailableScreens = screens.unavailable + (report?.ok ? report.shots.filter(shot => shot.problem !== null).length : 0);
  const verdictRow = store.proofVerdictFor(run.id);
  const summary = (report !== null && report.ok ? report.summary : null) ?? handoff?.conclusion ?? null;
  return { version: ENGINE_API_VERSION, task: family.root.id, deliverable, run: run.id, role: run.role, outcome: run.outcome, verdict: verdictRow?.verdict ?? null, summary, report, handoff, screenshots,
    ...resultEvidenceOf(store, evidenceRoot, run, review, now, { artifacts, screens, proof: proof.proof }),
    ...proof, ...(unavailableScreens ? { unavailableScreens } : {}) };
}

/** An agent's setup as the agents read says it: Toolroll's own commands (agent-detect.ts AGENT_SETUP). */
function setupOf(id: string, home: string | null = null): AgentsRead["agents"][number]["setup"] {
  const setup = agentSetupOf(id);
  if (setup === null) return { install: null, canInstall: false, signIn: null, canSignIn: false, key: null, check: null, note: null, registry: null, registryUnsure: false };
  const pkg = setup.installRun?.binary === "npm" ? setup.installRun.args[2] ?? null : null;
  const registry = pkg === null || home === null ? { url: null, unsure: false } : npmRegistryOf(home, pkg);
  return { install: setup.install, canInstall: setup.installRun !== null, signIn: setup.signIn, canSignIn: setup.signInRun !== null, key: setup.key, check: setup.check, note: setup.note,
    registry: registry.url, registryUnsure: registry.unsure };
}

/** `GET /engine/agents`: the last detection of this computer's agents (agent-detect.ts) as the contract says it; null
 * (not looked for yet) reads as no agents and the "looking" line. */
export function agentsReadOf(detection: AgentDetection | null, view: "full" | "summary" = "full", home: string | null = null,
  /** Claude's note as this person's own live status for threads (their sign-in, the switch), in place of the setup's. */
  claudeNote: string | null = null,
  /** Toolroll's records an agent's uses read at the moment of the read (an ACP agent's check), not at detection. */
  facts: AgentUseFacts = {}): AgentsRead {
  // Every agent under its exact id (`gemini` the Gemini CLI, `antigravity` the agy ACP agent, both shown as Gemini):
  // a picker finds each one it offers here; a screen that lists agents chooses which to show.
  const rawAgents = detection?.agents ?? [];
  const agents = rawAgents.map(one => {
    const setup = setupOf(one.id, home);
    return { id: one.id, name: one.name, state: one.state, how: one.how, signIn: one.signIn, ready: one.ready, next: one.next,
      setup: one.id === "claude" && claudeNote !== null ? { ...setup, note: claudeNote } : setup, ...agentUsesOf(one, rawAgents, facts) };
  });
  const first = detection?.firstTask ?? null;
  const firstTask = first === null ? null : { id: first, name: agents.find(one => one.id === first)?.name ?? first };
  // Summary (a person who isn't an instance operator, server/welcome.ts agentInventoryOf): who the first task goes to,
  // never which agents this computer has.
  if (view === "summary") {
    const lines = firstTask !== null ? [`Your first task goes to ${firstTask.name}.`] : detection === null ? detectionLines(null) : [NO_AGENT_YET];
    return { version: ENGINE_API_VERSION, checkedAt: detection?.checkedAt ?? null, agents: [], firstTask, lines };
  }
  return { version: ENGINE_API_VERSION, checkedAt: detection?.checkedAt ?? null, agents, firstTask, lines: detectionLines(detection) };
}

// ---- Plan failures (the stranger test, round 10) --------------------------------------------------------------------

/** The incidents only a planning turn opens (claim.ts sealPlanFailure): Plan again resolves them, never Retry. */
const PLANNER_INCIDENTS: Readonly<Record<string, "plan" | "question" | "stalled">> = Object.freeze({
  "malformed-plan": "plan", "malformed-decision": "question", "plan-attempts-exhausted": "stalled",
});

/** The newest planning attempt that ended (a finish time or an outcome), or null: a root planner run, never its
 * correction child (claim.ts sealPlanFailure keeps the attempt's reason and what the agent said on the root). */
function latestFinishedPlanner(planners: readonly Run[]): Run | null {
  let latest: Run | null = null;
  for (const run of planners) if (run.parentRun === null && (run.finishedAt !== null || (run.outcome ?? null) !== null) && (latest === null || run.id > latest.id)) latest = run;
  return latest;
}

/** Why a planner never started, in the words Toolroll kept on its run (invoke.ts). Null when none were. */
function neverStartedWhy(reason: unknown, handoff: unknown): string | null {
  return reason === "provider-init" && typeof handoff === "string" && handoff !== "" ? handoff.replace(/[.\s]+$/, "") : null;
}

/** The line a stopped plan reads as: what stopped it, in plain words (needs-you.ts), never the attempt's own message. */
function planStoppedLine(kind: "plan" | "question" | "stalled", strikes: number, reason: string | null, handoff: string | null): string {
  if (kind === "plan") return "The plan didn't pass its checks.";
  if (kind === "question") return "The planner's question didn't pass its checks.";
  const why = neverStartedWhy(reason, handoff) ?? failedAttemptSentence(reason).replace(/[.\s]+$/, "").replace(/^./, first => first.toLowerCase());
  return `Planning stopped after ${Math.max(strikes, 1)} failed attempts in a row: ${why}.`;
}

/**
 * A plan that stopped and waits for Plan again (contracts/engine-api.ts stepCardsSchema.planStopped): this version's open
 * incident from a planning turn, what stopped it in plain words, why the plan was refused and what the agent said
 * (cleaned: planProblemsOf, agentSaidOf), and what Plan again binds to (the incident and the planning source the screen
 * read; null when it can't be asked as it stands). Read facts only: Plan again proves every one of them again.
 */
function planStoppedOf(store: Store, taskId: string, taskRef: number | null, planners: readonly Run[]): StepCards["planStopped"] {
  if (taskRef === null) return null;
  const row = store.handle.prepare(`SELECT incident.id, incident.kind, incident.run FROM incident JOIN run ON run.id = incident.run
      WHERE run.task_ref = ? AND run.role = 'planner' AND incident.resolved_at IS NULL ORDER BY incident.id DESC LIMIT 1`).get(taskRef);
  if (row === undefined) return null;
  const kind = PLANNER_INCIDENTS[String(row["kind"])];
  if (kind === undefined) return null;
  const run = Number(row["run"]);
  const attempt = planners.find(one => one.id === run);
  const strikes = Number(store.handle.prepare("SELECT plan_strikes FROM task_ref WHERE id = ?").get(taskRef)?.["plan_strikes"] ?? 0);
  const source = planSourceOf(store, taskId);
  const plan = store.handle.prepare("SELECT plan FROM task_ref WHERE id = ?").get(taskRef)?.["plan"];
  return {
    incident: Number(row["id"]), kind, line: planStoppedLine(kind, strikes, attempt?.reason ?? null, attempt?.handoff ?? null),
    problems: planProblemsOf(store, run), agentSaid: agentSaidOf(store, run),
    again: source !== null && plan === "requested" ? { source } : null,
  };
}

/**
 * What asking for a plan binds to (stepCardsSchema.plan), under the task page's own "plan first" rule
 * (render-tasks.ts canPlan): no plan asked for yet, no approved scope, nothing running, queued, and not a coordinator's
 * filing. Null otherwise. The request proves it all again.
 */
function planAskOf(store: Store, taskId: string, state: string, ref: { id: number; plan: string | null } | null,
  scope: ReturnType<Store["getScope"]>, live: boolean, now: Date, unavailable: boolean): StepCards["plan"] {
  if (ref === null || (ref.plan !== null && !(ref.plan === "drafted" && unavailable)) || state !== "queued" || live || store.hasLiveClaim(ref.id, now)) return null;
  if (scope !== null && approvalOf(scope).approved) return null;
  if (store.coordinatorProvenanceOf(taskId) !== null) return null;
  const source = planSourceOf(store, taskId);
  return source === null ? null : { source };
}

/** planStoppedOf for one task as its page reads it (server/task-views.ts): the same facts the steps carry. */
export function planStoppedFor(store: Store, taskId: string): StepCards["planStopped"] {
  const ref = store.lookupRef(taskId);
  return ref === null ? null : planStoppedOf(store, taskId, ref.id, store.runsFor(ref.id).filter(run => run.role === "planner"));
}

/** A file's length at the result when its own patch says it: an added file (one hunk from nothing, `-0,0 +1,N`) is N
 * lines; a deleted one (`-1,N +0,0`) is none. Null for every other file (only a context read at the result knows). */
export function patchLineCount(hunks: readonly { header: string }[]): number | null {
  if (hunks.length !== 1) return null;
  const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(hunks[0]!.header);
  if (header === null) return null;
  const [oldStart, oldCount, newStart, newCount] = [header[1], header[2] ?? "1", header[3], header[4] ?? "1"].map(Number) as [number, number, number, number];
  if (oldStart === 0 && oldCount === 0) return newStart === 1 || newCount === 0 ? newCount : null;
  if (newStart === 0 && newCount === 0) return 0;
  return null;
}

/**
 * A planner's own backoff as a page reads it (server/task-views.ts): the latest root planning attempt's failure in one
 * line and what its agent said (cleaned: agentSaidOf), while Toolroll waits to plan again. Null unless the task waits
 * on a planning attempt. Words for the person's own page only: never sent outside Toolroll.
 */
export function planBackoffFor(store: Store, taskId: string, now: Date): { line: string; agentSaid: string[] | null } | null {
  const waiting = waitingOf(store, taskId, now);
  if (waiting === null || waiting.attempt !== "plan") return null;
  const ref = store.lookupRef(taskId);
  if (ref === null) return null;
  const last = latestFinishedPlanner(store.runsFor(ref.id).filter(run => run.role === "planner"));
  return {
    line: waiting.lastFailure === null ? "Toolroll tries the plan again soon." : `Last plan attempt failed · ${waiting.lastFailure}. Toolroll tries the plan again soon.`,
    agentSaid: last !== null && last.outcome === "failed" ? agentSaidOf(store, last.id) : null,
  };
}

/**
 * A plan asked for that waits to start (stepCardsSchema.planQueued): queued, the plan requested, no approved scope, nothing
 * running and no hold of any kind. Dispatch starts its planner on its own (operate.ts: a requested plan is the one spend
 * on a task with no approved scope), so a person can stop it before it starts; a task filed with no plan asked for and
 * no approval reads false (nothing would start). Read facts only: the hold proves its own.
 */
function planQueuedOf(store: Store, state: string, ref: { id: number; plan: string | null } | null, scope: ReturnType<Store["getScope"]>, live: boolean, now: Date): boolean {
  if (ref === null || ref.plan !== "requested" || state !== "queued" || live || store.hasLiveClaim(ref.id, now)) return false;
  if (scope !== null && approvalOf(scope).approved) return false;
  return store.activeHolds(ref.id, now).length === 0;
}

/** The agents a model pick may name for this task, by role: the configured, selectable choices the route edit proves again
 * (agentconfig.ts agentChoicesFor over the task's own route). */
function agentChoicesOf(store: Store, taskId: string, ref: ReturnType<Store["lookupRef"]>, now: Date): NonNullable<StepCards["agentChoices"]> {
  const routed = routeOfTask(store, taskId, ref, now);
  const choices = agentChoicesFor(store, ref?.repo ?? null, routed?.kind === "route" ? routed.route : null);
  const pairs = (phase: "plan" | "build") => choices[phase].filter(one => one.selectable).map(one => ({ provider: one.provider, model: one.model }));
  return { plan: pairs("plan"), build: pairs("build") };
}

// ---- a Flexible thread's changes, file by file ---------------------------------------------------------------------

/** What a thread's changes read gave (flexible-import.ts readFlexibleChanges): its patch, nothing committed yet, or why
 * it couldn't be read, in words. */
export type ThreadChanges = { ok: true; patch: string; truncated: boolean } | { ok: true; none: true } | { ok: false; message: string };

/** Hide key files before any limit, then clean the remaining lines, preserving diff signs and hunk numbers. */
export function shownPatch(text: string, bound: (patch: string) => string = patch => patch): string {
  return patchLines(bound(hideKeyFiles(text)).replace(/\r\n/g, "\n"), false, keyShaped);
}

/** A thread's file name as shown: cleaned, or hidden when it looks like a key. */
export const shownName = (path: string): string => keyShaped(path) ? HIDDEN_NAME : cleanLiveText(path);

/** A thread's changed files with their counts (`task` is the thread's id; `run` the number of its latest turn, which
 * the file reads name back), from its committed work against the commit it started from. `edited`: the agent's records
 * here show it edited files (said when nothing is committed). */
export function threadDiffOf(thread: string, turn: number, changes: ThreadChanges, seen: { edited?: boolean } = {}): ResultDiff {
  const empty = (problem: string): ResultDiff => ({ version: ENGINE_API_VERSION, task: thread, run: turn, totals: null, files: [], patchTruncated: false, problem });
  if (!changes.ok) return empty(`This thread's changes can't be read: ${cleanLiveText(changes.message)}`);
  // The agent edited files but committed none of it (everyday 9, B2): said as what to do. Ship takes commits; Save as
  // branch commits what the agent left once its agent has stopped (stranger 17).
  if ("none" in changes && seen.edited === true) return empty("The agent has uncommitted edits. Ask it to commit them, or end the thread and save it as a branch: that saves them too.");
  if ("none" in changes) return empty("No committed changes yet. Ask the agent to commit its work: Ship sends committed work only.");
  const files = patchFiles(hideKeyFiles(changes.patch)).map((text, index) => changedFile(text, index, shownName));
  if (files.length === 0) return empty("No committed changes yet. Ask the agent to commit its work: Ship sends committed work only.");
  return { version: ENGINE_API_VERSION, task: thread, run: turn, totals: null, files, patchTruncated: changes.truncated, problem: null };
}

/** One file's hunks of a thread's changes, cleaned and with key-shaped lines hidden; null when there is no such file. */
export function threadDiffFileOf(thread: string, turn: number, changes: ThreadChanges, file: number): ResultDiffFile | null {
  const parsed = !changes.ok || "none" in changes ? null : patchFileOf(changes.patch, file, shownPatch);
  if (parsed === null) return null;
  const one = parsed.one;
  return { version: ENGINE_API_VERSION, task: thread, run: turn,
    file: { file, path: shownName(one.path), oldPath: one.oldPath === null ? null : shownName(one.oldPath),
      meta: one.meta.map(cleanLiveText), hunks: one.hunks.map(hunk => ({ ...hunk, header: cleanLiveText(hunk.header) })),
      lineCount: patchLineCount(one.hunks) },
    linesTruncated: parsed.linesTruncated };
}

// ---- live worktree diff for an active run (GET /agents/live/run/<id>/diff & Companion run.diff) --------------------

/** Cached per run so polling/SSE never hammers git on an active worktree. */
const LIVE_DIFF_CACHE_MS = 3_000;
const LIVE_DIFF_CACHE_MAX = 64;
const LIVE_DIFF_PATCH_CAP = 512 * 1024;
const LIVE_DIFF_STATUS_CAP = 256 * 1024;
const LIVE_DIFF_UNTRACKED_MAX_FILES = 50;
const LIVE_DIFF_UNTRACKED_FILE_CAP = 64 * 1024;
const LIVE_DIFF_TIMEOUT_MS = 4_000;

type LiveDiffSnapshot = {
  at: number;
  worktree: string;
  patch: string;
  truncated: boolean;
  filesTruncated: boolean;
  problem: string | null;
};

const liveWorktreeDiffCache = new Map<number, LiveDiffSnapshot>();

const isInternalLivePath = (rel: string): boolean => {
  const first = rel.split("/")[0] ?? "";
  return first === ".git" || first.startsWith(".toolroll-") || first.startsWith(".standing-orders-");
};

const isSafeRelPath = (rel: string): boolean =>
  rel !== "" && !rel.startsWith("/") && !rel.includes("\0") && !/[\u0000-\u001f\u007f]/.test(rel)
    && !rel.split("/").some(part => part === ".." || part === "." || part === "");

/** Redact every line flagged by `scanPatchForSecrets` on top of `shownPatch`'s key-block & keyShaped filter. */
export function redactLivePatch(rawPatch: string, bound?: (patch: string) => string): string {
  const cleaned = shownPatch(rawPatch, bound);
  return redactPatchLines(cleaned);
}

/** Synthesize a bounded unified diff for one untracked regular text file (skipping symlinks and binary files). */
function untrackedFilePatch(worktreeReal: string, rel: string, remainingBytes: number): { patch: string; truncated: boolean } | null {
  if (!isSafeRelPath(rel) || isInternalLivePath(rel)) return null;
  const full = join(worktreeReal, rel);
  let parentReal: string;
  try { parentReal = realpathSync(dirname(full)); } catch { return null; }
  if (parentReal !== worktreeReal && !parentReal.startsWith(`${worktreeReal}${sep}`)) return null;
  let fd: number;
  try { fd = openSync(full, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK); } catch { return null; }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) return null;
    const cap = Math.min(LIVE_DIFF_UNTRACKED_FILE_CAP, Math.max(0, remainingBytes));
    if (cap <= 0) return null;
    // A prefix cannot rule out a key marker in the unread tail.
    if (stats.size > cap) return { patch: "", truncated: true };
    const toRead = stats.size;
    const buf = Buffer.alloc(toRead);
    let got = 0;
    while (got < toRead) {
      const n = readSync(fd, buf, got, toRead - got, got);
      if (n <= 0) break;
      got += n;
    }
    if (got !== toRead || fstatSync(fd).size !== got) return { patch: "", truncated: true };
    if (buf.includes(0)) return null; // binary file skipped
    let text: string;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(buf); } catch { return null; }
    const normalized = text.replace(/\r\n/g, "\n");
    const lines = normalized === "" ? [] : normalized.endsWith("\n") ? normalized.slice(0, -1).split("\n") : normalized.split("\n");
    if (lines.length === 0) {
      return { patch: `diff --git a/${rel} b/${rel}\nnew file mode 100644\n--- /dev/null\n+++ b/${rel}`, truncated: false };
    }
    return {
      patch: [
        `diff --git a/${rel} b/${rel}`,
        "new file mode 100644",
        "--- /dev/null",
        `+++ b/${rel}`,
        `@@ -0,0 +1,${lines.length} @@`,
        ...lines.map(line => `+${line}`),
      ].join("\n"),
      truncated: false,
    };
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** Parse `git status --porcelain=v1 -z` to extract untracked file paths (`?? <path>`). */
function untrackedPathsFromStatus(stdout: string): string[] {
  const out: string[] = [];
  const entries = stdout.split("\0");
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const path = entry.slice(3);
    if (xy === "??") {
      if (isSafeRelPath(path) && !isInternalLivePath(path)) out.push(path);
    } else if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
      i += 1; // skip the original path in porcelain -z rename/copy entries
    }
  }
  return out;
}

function liveWorktreeSnapshotOf(run: Run, repo: string, nowMs: number, recompute = false): LiveDiffSnapshot {
  const worktree = run.worktree!;
  const cached = liveWorktreeDiffCache.get(run.id);
  if (!recompute && cached !== undefined && cached.worktree === worktree && nowMs - cached.at < LIVE_DIFF_CACHE_MS) {
    return cached;
  }
  const storeCache = (snapshot: LiveDiffSnapshot): LiveDiffSnapshot => {
    if (liveWorktreeDiffCache.size >= LIVE_DIFF_CACHE_MAX) {
      liveWorktreeDiffCache.delete(liveWorktreeDiffCache.keys().next().value!);
    }
    liveWorktreeDiffCache.set(run.id, snapshot);
    return snapshot;
  };
  let worktreeReal: string;
  try { worktreeReal = realpathSync(worktree); } catch {
    return storeCache({ at: nowMs, worktree, patch: "", truncated: false, filesTruncated: false, problem: "The run's worktree isn't available yet." });
  }
  const deadline = Date.now() + LIVE_DIFF_TIMEOUT_MS + 1_000;
  try {
    const status = viewedGitSync(worktreeReal, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], {
      timeoutMs: LIVE_DIFF_TIMEOUT_MS, deadline, maxBuffer: LIVE_DIFF_STATUS_CAP, binding: { repo },
    });
    if (status.status !== 0) {
      return storeCache({ at: nowMs, worktree, patch: "", truncated: false, filesTruncated: false, problem: "Couldn't read the run's live worktree status." });
    }
    const baseRef = validSha(run.baseRevision) ?? "HEAD";
    let diffRes = viewedGitSync(worktreeReal, ["diff", "--no-color", "--unified=3", baseRef], {
      timeoutMs: LIVE_DIFF_TIMEOUT_MS, deadline, maxBuffer: LIVE_DIFF_PATCH_CAP + 65_536, binding: { repo },
    });
    if (diffRes.status !== 0 && baseRef !== "HEAD") {
      diffRes = viewedGitSync(worktreeReal, ["diff", "--no-color", "--unified=3", "HEAD"], {
        timeoutMs: LIVE_DIFF_TIMEOUT_MS, deadline, maxBuffer: LIVE_DIFF_PATCH_CAP + 65_536, binding: { repo },
      });
    }
    let truncated = diffRes.status !== 0;
    if (truncated && !diffRes.stdout) {
      return storeCache({ at: nowMs, worktree, patch: "", truncated: false, filesTruncated: false, problem: "Couldn't read the run's live diff." });
    }
    // When git itself stopped early, only the sections before the last one are complete.
    const trackedPatch = truncated ? diffRes.stdout.slice(0, diffRes.stdout.lastIndexOf("\ndiff --git ") + 1) : diffRes.stdout;
    const untracked = untrackedPathsFromStatus(status.stdout);
    let filesTruncated = truncated || untracked.length > LIVE_DIFF_UNTRACKED_MAX_FILES;
    const parts: string[] = trackedPatch.trim() === "" ? [] : [trackedPatch.replace(/\n$/, "")];
    let usedBytes = Buffer.byteLength(trackedPatch, "utf8");
    for (const rel of untracked.slice(0, LIVE_DIFF_UNTRACKED_MAX_FILES)) {
      const remaining = LIVE_DIFF_PATCH_CAP - usedBytes;
      if (remaining < 256) { truncated = true; filesTruncated = true; break; }
      const added = untrackedFilePatch(worktreeReal, rel, remaining);
      if (added === null) continue;
      if (added.truncated) { truncated = true; filesTruncated = true; continue; }
      parts.push(added.patch);
      usedBytes += Buffer.byteLength(added.patch, "utf8") + 1;
    }
    let redacted = redactLivePatch(parts.join("\n"));
    if (Buffer.byteLength(redacted) > LIVE_DIFF_PATCH_CAP) {
      truncated = true;
      const prefix = Buffer.from(redacted).subarray(0, LIVE_DIFF_PATCH_CAP);
      redacted = prefix.subarray(0, prefix.lastIndexOf(10) + 1).toString("utf8");
    }
    return storeCache({ at: nowMs, worktree, patch: redacted, truncated, filesTruncated, problem: null });
  } catch {
    return storeCache({ at: nowMs, worktree, patch: "", truncated: false, filesTruncated: false, problem: "Couldn't read the run's live changes right now." });
  }
}

export type LiveRunDiffOptions = { local: boolean; repo: string | null; nowMs?: number; onFile?: (patch: string) => void };
export type LiveRunDiff = ResultDiff & { live: boolean };
export type LiveRunDiffFile = ResultDiffFile & { live: boolean };
export type LiveRunDiffContext = ResultDiffContext & { live: boolean };

/** The same verified or redacted patch as the file viewer, before display clipping. */
export function diffTextOf(store: Store, root: string, run: Run, live?: LiveRunDiffOptions & { nowMs: number }) {
  if (live && run.finishedAt === null) {
    if (!live.local || !live.repo || !run.worktree) return null;
    const snap = liveWorktreeSnapshotOf(run, live.repo, live.nowMs);
    return snap.problem === null ? { patch: snap.patch.split("\n").map(cleanLiveText).join("\n"), truncated: snap.truncated || snap.filesTruncated } : null;
  }
  const source = diffSourceOf(store, root, run);
  return source.ok ? { patch: source.patch, truncated: source.truncated } : null;
}

/** A run's changed files: sealed post-run diff when finished (`live: false`), or bounded secret-redacted live worktree
 * diff while active (`live: true`). */
export function runDiffOf(store: Store, evidenceRoot: string, run: Run, options: LiveRunDiffOptions): LiveRunDiff {
  const taskId = store.externalIdFor(run.taskRef) ?? `run-${run.id}`;
  if (run.finishedAt !== null) {
    return { ...resultDiffOf(store, evidenceRoot, taskId, run), live: false };
  }
  if (!options.local) {
    return { version: ENGINE_API_VERSION, live: true, task: taskId, run: run.id, totals: null, files: [], patchTruncated: false,
      problem: "This run is on another computer; its live changes can't be read here." };
  }
  if (run.worktree === null || options.repo === null) {
    return { version: ENGINE_API_VERSION, live: true, task: taskId, run: run.id,
      totals: { files: 0, additions: 0, deletions: 0, binary: 0, filesTruncated: false }, files: [], patchTruncated: false, problem: null };
  }
  const snap = liveWorktreeSnapshotOf(run, options.repo, options.nowMs ?? Date.now());
  if (snap.problem !== null) {
    return { version: ENGINE_API_VERSION, live: true, task: taskId, run: run.id, totals: null, files: [], patchTruncated: false, problem: snap.problem };
  }
  const files = patchFiles(snap.patch).map((text, index) => changedFile(text, index, shownName));
  const additions = files.reduce((sum, one) => sum + one.additions, 0);
  const deletions = files.reduce((sum, one) => sum + one.deletions, 0);
  const binary = files.filter(one => one.binary).length;
  return {
    version: ENGINE_API_VERSION,
    live: true,
    task: taskId,
    run: run.id,
    totals: { files: files.length, additions, deletions, binary, filesTruncated: snap.filesTruncated },
    files,
    patchTruncated: snap.truncated,
    problem: null,
  };
}

/** One file's hunks of a run's diff (sealed when finished, live worktree when active); null when absent. */
export function runDiffFileOf(store: Store, evidenceRoot: string, run: Run, file: number, options: LiveRunDiffOptions): LiveRunDiffFile | null {
  const taskId = store.externalIdFor(run.taskRef) ?? `run-${run.id}`;
  if (run.finishedAt !== null) {
    const sealed = resultDiffFileOf(store, evidenceRoot, taskId, run, file);
    return sealed === null ? null : { ...sealed, live: false };
  }
  if (!options.local || run.worktree === null || options.repo === null) return null;
  const snap = liveWorktreeSnapshotOf(run, options.repo, options.nowMs ?? Date.now());
  if (snap.problem !== null) return null;
  const parsed = patchFileOf(snap.patch, file);
  if (parsed === null) return null;
  options.onFile?.(parsed.text);
  const one = parsed.one;
  return {
    version: ENGINE_API_VERSION,
    live: true,
    task: taskId,
    run: run.id,
    file: {
      file,
      path: shownName(one.path),
      oldPath: one.oldPath === null ? null : shownName(one.oldPath),
      meta: one.meta.map(cleanLiveText),
      hunks: one.hunks.map(hunk => ({ ...hunk, header: cleanLiveText(hunk.header) })),
      lineCount: patchLineCount(one.hunks),
    },
    linesTruncated: parsed.linesTruncated,
  };
}

/** Lines `from..from+count-1` around a hunk of one file in a run's diff (sealed or live worktree); null when absent. */
export function runDiffContextOf(store: Store, evidenceRoot: string, run: Run, file: number, from: number, count: number, options: LiveRunDiffOptions): LiveRunDiffContext | null {
  const taskId = store.externalIdFor(run.taskRef) ?? `run-${run.id}`;
  if (run.finishedAt !== null) {
    const sealed = resultDiffContextOf(store, evidenceRoot, taskId, run, file, from, count, options.repo);
    return sealed === null ? null : { ...sealed, live: false };
  }
  if (!options.local || run.worktree === null || options.repo === null) return null;
  // Hidden lines come from disk, so a cached patch could describe an earlier version.
  if (options.nowMs === undefined) return null;
  const snap = liveWorktreeSnapshotOf(run, options.repo, options.nowMs, options.onFile !== undefined);
  if (snap.problem !== null) return null;
  const parsed = patchFileOf(snap.patch, file);
  if (parsed === null) return null;
  options.onFile?.(parsed.text);
  const { text, one } = parsed;
  const answer = (lines: ResultDiffContext["lines"], lineCount: number | null, problem: string | null): LiveRunDiffContext =>
    ({ version: ENGINE_API_VERSION, live: true, task: taskId, run: run.id, file, from, lines, lineCount, problem });
  const unread = "The rest of this file can't be read here.";
  if (!Number.isSafeInteger(from) || from < 1 || !Number.isSafeInteger(count) || count < 1 || count > DIFF_CONTEXT_MAX) return answer([], null, unread);
  if (/^deleted file mode /m.test(text) || /^\+\+\+ \/dev\/null$/m.test(text)) return answer([], 0, "This file was removed by the change.");
  if (!isSafeRelPath(one.path) || isInternalLivePath(one.path)) return answer([], null, unread);
  let worktreeReal: string, parentReal: string;
  try {
    worktreeReal = realpathSync(run.worktree);
    parentReal = realpathSync(dirname(join(worktreeReal, one.path)));
  } catch { return answer([], null, unread); }
  if (parentReal !== worktreeReal && !parentReal.startsWith(`${worktreeReal}${sep}`)) return answer([], null, unread);
  let bytes: Buffer;
  let fd: number;
  try { fd = openSync(join(worktreeReal, one.path), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK); } catch { return answer([], null, unread); }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) return answer([], null, "This file isn't text.");
    if (stats.size > CONTEXT_FILE_BYTES) return answer([], null, "This file is too large to show here.");
    bytes = Buffer.alloc(stats.size);
    let at = 0;
    while (at < stats.size) {
      const n = readSync(fd, bytes, at, stats.size - at, at);
      if (n <= 0) return answer([], null, unread);
      at += n;
    }
  } catch { return answer([], null, unread); } finally { closeSync(fd); }
  return contextLines(bytes, from, count, answer);
}
