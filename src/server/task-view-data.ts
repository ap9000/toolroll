import { findingCandidate } from "../task-recovery.js";
import { PLAN_UNAVAILABLE } from "../plan-approval.js";
/**
 * Pure non-HTML task view data builders extracted from `src/server/render-tasks.ts`
 * and `src/server/render-follow-through.ts`.
 */
import { randomUUID } from "node:crypto";
import { plainPermissionSummary } from "../card-presentation.js";
import { agentModelName } from "../model-names.js";
import { coordinatorProposalData } from "./chat-projection.js";
import type { RunActivity } from "../activity-line.js";
import { gateWords } from "../approval-policy.js";
import { approvalSummaryOf, REPAIR_BRIEF, type ApprovalDecision, type ApprovalSummary, type SummaryRow } from "../approval-summary.js";
import { assignmentCardOf, assignmentStatusOf, type AssignmentCard, type AssignmentCardOptions } from "../assignment-presentation.js";
import type { AssignmentSnapshot } from "../assignment.js";
import { holdOwnerWords } from "../board.js";
import { PARENT_WAIT_OWNER, parentOfWaitReason, parentWaitWords } from "../follow-up-parent.js";
import type {
  BrowserAgentControls,
  BrowserDecisionCard,
  BrowserFamilyHistory,
  BrowserPlanDocEditor,
  BrowserPlanEditor,
  BrowserPlanRevisionLedger,
  BrowserPlanSheet,
  BrowserPlanTermRow,
  BrowserResultChecksView,
  BrowserScopeFormData,
  BrowserTaskAgentsCard,
  BrowserTaskApproval,
  BrowserTaskControl,
  BrowserTaskDetailGroup,
  BrowserTaskFact,
  BrowserTaskLanding,
  BrowserTaskLeadBlock,
  BrowserTaskMore,
  BrowserTaskPullRequest,
  BrowserTaskSection,
  BrowserTaskSectionContent,
  BrowserTaskStatusFallback,
  BrowserTaskThreadItem,
  BrowserTaskView,
} from "../browser-workspace.js";
import { checkAccessWords } from "../check-access.js";
import { checkRepairsOfTask, checkRepairWords } from "../check-repair.js";
import type { StepCards } from "../contracts/engine-api.js";
import { closedQuestionReason, closedQuestionWords } from "../decision.js";
import { NO_AGENT_TITLE, type DispatchDiagnosis } from "../dispatch.js";
import { codexCommandsOffline, networkWords } from "../egress.js";
import type { ReportView } from "../evidence.js";
import { evidencePairsOf, evidenceWords as evidencePairWords, failingFirstOf, failingFirstWords } from "../evidence-pair.js";
import { candidateReviewStanding, FINDING_ROUND_LIMIT, findingFromWords, findingLine, findingsOfTask, findingStandingWords } from "../findings.js";
import { taskRoad, type RoadChecks } from "../first-run.js";
import { starterForWork } from "../flow-starters.js";
import type { Gap } from "../gaps.js";
import { handoffBriefForTask, taskHandoffLines } from "../agent-handoff.js";
import { passwordlessRendering } from "../html.js";
import { taskWaits } from "../for-you.js";
import { failedAttemptSentence, retryNoteOf, START_BUILDER_COMMAND, startBuilderHref, STORAGE_HOLD_PREFIX, type FailureExplanation } from "../needs-you.js";
import { PHASES as ROUTE_PHASES, TASK_SIZES } from "../phase-routing.js";
import { oneLineOf } from "../plain-words.js";
import type { CommitteePlanRecord } from "../plan-committee.js";
import { parseExecutionPlanDocument } from "../plan.js";
import { projectName } from "../project.js";
import { sandboxTermsWords } from "../legacy-access.js";
import { coverageStateWords, dispatchStatusToken, manualReviewOnly, plainReasonWords, reviewConflict, semanticCoverage, type CriterionMatrixRow, type ProofVerdict } from "../proof.js";
import { providerName } from "../provider-auth.js";
import { providerCaptures } from "../provider-capture.js";
import { qualityModeTitle, type QualityMode } from "../quality.js";
import { RELEASE_CI_RUNNING_WORDS } from "../release-ci-hold.js";
import type { ReleaseView } from "../release-view.js";
import { completionReceiptData, homePhaseWords, incidentWords, reasonWords, receiptStatusOf, runNoun, verificationExplanation, verificationRecovered, type CompletionReceiptView, type EvidenceLinkMap, type TaskPullRequest } from "../result-projection.js";
import { evidenceShortenedWords } from "../result-review.js";
import { wasInterrupted } from "../run-ending.js";
import { acceptanceToLines, approvalOf, freshUntil, type Scope, type UnattendedPermissionMode } from "../scope.js";
import { steerDestinationWords, steerStandingParts } from "../steer-status.js";
import type { DisplayRun } from "../run-model.js";
import type { CheckProgress, CoordinatorProposal, Decision, ExternalMirror, Hold, Incident, Publication, PublicationGrant, RepairChainRow, ReviewRetryState, Run, SteerNote, Store, Task } from "../store.js";
import { shownRunCostUsd } from "../reported-usage.js";
import { NO_USAGE_WORDS, noUsageCountWords, reportedNoUsage, runCostWords } from "../summary.js";
import { baseStandingWords, type TaskBaseView } from "../task-base.js";
import type { TaskControlView } from "../task-control.js";
import { safePrUrl, taskLinkFromLegacy, taskLinkOf } from "../task-link.js";
import {
  agentNameWords,
  agentsSummaryWords,
  approvalProofWords,
  approvedKitOf,
  autoReleaseWords,
  cancelPinsOf,
  consentDoorOf,
  earlierVersionsWords,
  EVIDENCE_SHEET,
  publicationFactsOf,
  revisionLineageWords,
  revisionSentence,
  ROLE_NOUN,
  sizeConsequence,
  statusActionHref,
  taskRecoveryHref,
  type LocalApprovalView,
  type MilestoneProgressView,
  type PlanContractView,
  type PlanRevisionLedgerView,
  type RevisionView,
  type RouteView,
  type TaskLanding,
} from "../task-projection.js";
import { linkWords, originNote, requestName, requestWords, type TaskOrigin } from "../task-source.js";
import { assignmentStageOf, demoChecksOf, requirementWordOf, stageOfCode, STATUS_MORE } from "../task-status.js";
import { archivedWords } from "../tidy.js";
import { movedToRoadmapLabel, movedToRoadmapWords } from "../move-to-roadmap.js";
import { buildProgressOf, dispatchActionLabel, earlierAttemptsWords, receiptPublicationWords, resultStatusOf, REVIEW_TOKENS, stepRowsOf, workStatusOf, type DisplayStatus, type ReviewFacts, type WorkStatus } from "../workspace-projection.js";
import { isOverdue } from "./chrome-helpers.js";
import { reviewHref, taskChatHref, taskHref } from "./http.js";
import { sentenceCase } from "./screen.js";

export type FollowThroughData = {
  findings: Extract<BrowserTaskSectionContent, { kind: "findings" }> | null;
  findingCount: number;
  openFindings: number;
  repairs: Extract<BrowserTaskSectionContent, { kind: "repairs" }> | null;
  evidence: Extract<BrowserTaskSectionContent, { kind: "evidence" }> | null;
  handover: Extract<BrowserTaskSectionContent, { kind: "handover-note" }> | null;
};

export function followThroughData(store: Store, root: string, taskId: string, href: string, canAct: boolean, now: Date): FollowThroughData {
  const findings = findingsOfTask(store, taskId);
  const repairs = checkRepairsOfTask(store, taskId).filter(one => one.state !== "closed");
  const pairs = evidencePairsOf(store, root, taskId, now);
  const step = failingFirstOf(store, taskId);
  const stepWords = failingFirstWords(step);
  const ref = store.lookupRef(taskId);
  const hasRun = ref !== null && store.runsFor(ref.id).some(one => one.role === "builder" && one.finishedAt !== null);
  const family = store.taskFamilyOf(taskId, null, true);
  const familyRuns = new Set((family?.versions.map(one => one.id) ?? [taskId]).flatMap(id => { const r = store.lookupRef(id); return r === null ? [] : store.runsFor(r.id).map(run => run.id); }));
  const captures = providerCaptures(store, null, 200).filter(one => familyRuns.has(one.run)).slice(0, 5);
  const latestFailed = repairs.find(one => one.state !== "fixed");
  const currentBuilder = ref === null ? null : store.lastBuilderRun(ref.id);
  const currentHead = currentBuilder === null ? null : (currentBuilder.headRevision ?? currentBuilder.baseRevision ?? null);
  const currentScopeDigest = currentBuilder?.scopeDigest ?? store.getScope(taskId)?.digest ?? null;
  const hasCandidateClosedFinding = currentBuilder !== null && findings.some(
    one => one.state === "closed" && (one.source === "build-review" || one.tier === "blocker"),
  );
  const currentStanding = hasCandidateClosedFinding
    ? candidateReviewStanding(store, currentBuilder.id, currentHead, currentScopeDigest)
    : null;
  const unresolvedOnCurrent = new Set(
    (currentStanding?.unresolvedBlockers ?? [])
      .map(b => b.id)
      .filter((id): id is number => id !== null),
  );
  const briefView = handoffBriefForTask(store, root, taskId, now);
  const items = findings.map(one => {
    const { runId, head, scopeDigest, requiresCandidate } = findingCandidate(store, one, taskId, currentBuilder, currentScopeDigest);
    const needsCandidateRenewal = one.state === "closed" && currentBuilder !== null && unresolvedOnCurrent.has(one.id);
    const hasBoundCandidate = !requiresCandidate || (runId !== null && head !== null && scopeDigest !== null);
    let state: string = one.state;
    let standing = findingStandingWords(one);
    if (needsCandidateRenewal && currentBuilder !== null) {
      state = "needs review";
      const curTag = `build #${currentBuilder.id}${currentHead === null ? "" : ` (${currentHead.slice(0, 7)})`}`;
      const priorWords = one.waivedRun !== null
        ? `Closed for earlier build #${one.waivedRun}${one.waivedHead === null ? "" : ` (${one.waivedHead.slice(0, 7)})`} by ${one.closedBy ?? "a person"}`
        : one.verifiedSha !== null
          ? `Verified on earlier commit ${one.verifiedSha.slice(0, 7)}`
          : "Closed on an earlier candidate";
      standing = hasBoundCandidate
        ? `${priorWords}; still open for ${curTag}.`
        : `${priorWords}; still open for ${curTag} (wait for a finished commit before closing).`;
    }
    const canClose = (one.state !== "closed" || needsCandidateRenewal) && hasBoundCandidate;
    const canResend = one.state === "accepted" || one.state === "rejected" || (needsCandidateRenewal && one.rounds < FINDING_ROUND_LIMIT);
    return {
      id: one.id,
      state,
      line: findingLine(one),
      standing,
      from: findingFromWords(one),
      round: one.rounds,
      runId,
      head,
      scopeDigest,
      canClose,
      canResend,
      ...(needsCandidateRenewal ? { closeLabel: "Close for this build" } : {}),
    };
  });
  const open = items.filter(item => item.state !== "closed").length;
  return {
    findingCount: findings.length,
    openFindings: open,
    findings: findings.length === 0 && !canAct ? null : {
      kind: "findings",
      taskHref: href,
      canAct,
      items,
    },
    repairs: repairs.length === 0 ? null : {
      kind: "repairs",
      taskHref: href,
      canAct,
      items: repairs.map(one => ({
        state: one.state,
        words: checkRepairWords(one),
        repairTask: one.repairTask,
        sourceRun: one.sourceRun,
      })),
    },
    evidence: pairs.length === 0 && stepWords === null && captures.length === 0 && !(canAct && hasRun) ? null : {
      kind: "evidence",
      taskHref: href,
      canAct,
      pairs: pairs.map(one => ({
        reading: one.reading,
        words: evidencePairWords(one),
        beforeRun: one.before.run,
        afterRun: one.after?.run ?? null,
        screenshots: one.before.screenshots.length + (one.after?.screenshots.length ?? 0),
        beforeScreenshots: [...one.before.screenshots],
        afterScreenshots: [...(one.after?.screenshots ?? [])],
      })),
      stepWords,
      stepOutput: step?.output ?? null,
      failingFirst: step !== null,
      latestFailedRun: latestFailed?.sourceRun ?? null,
      hasRun,
      captures: captures.map(one => ({ id: one.id, provider: one.provider, run: one.run, label: one.label, text: one.text.slice(0, 500) })),
    },
    handover: briefView === null || !briefView.hasContent ? null : {
      kind: "handover-note",
      text: taskHandoffLines(briefView).join("\n"),
    },
  };
}

export type ApprovalSheetInput = {
  surface: "task" | "chat";
  action: string;
  csrf: string;
  nonce: string;
  digest: string;
  returnTo: string | null;
  scope: Scope;
  planDocument: string | null;
  planContract: PlanContractView | null | undefined;
  planCommittee?: CommitteePlanRecord | null;
  revision: Extract<RevisionView, { sourceRun: number }> | null;
  revisionSourceHref: string;
  repairChain: RepairChainRow | null;
  route: RouteView | null | undefined;
  coordinator: { label: string; filedAgo: string | null } | null;
  origin?: TaskOrigin | null;
  deliverable: "branch" | "report";
  rebuild?: number | null;
  editHref: string;
  notNowHref: string;
  sticky: boolean;
  earlier: { active: number; running: number };
  edit: { action: string; draft: URLSearchParams | null; problem: string | null; open: boolean; stepsHref: string | null } | null;
  freshSince?: string | null;
  localOwner?: LocalApprovalView | null;
  releaseCiRunning?: boolean;
  summary?: ApprovalSummary | null;
  decision?: ApprovalDecision | null;
};

export function approvalSheetPartsData(input: ApprovalSheetInput): {
  label: string;
  sheetData: BrowserPlanSheet;
  editorData: BrowserPlanEditor | null;
  sheetLead: string;
} {
  const { scope } = input;
  const repairText = REPAIR_BRIEF.exec(scope.goal);
  const summary = input.summary ?? approvalSummaryOf(scope);
  const goalShown = repairText === null ? scope.goal : scope.goal.slice(0, repairText.index);
  const statementsOf = (ids: string): string => ids.split(",").map(id => id.trim()).map(id => scope.acceptance.find(one => one.id === id)?.statement ?? id).map(one => one.replace(/[.\s]+$/, "")).join("; ");
  const repairBuild = input.revision?.sourceRun ?? input.repairChain?.sourceRun ?? null;
  const builtBy = repairBuild === null ? "the last build" : `build #${repairBuild}`;
  const sentence = input.revision !== null && (repairText === null || input.revision.comments.length > 0)
    ? revisionSentence(input.revision, scope.acceptance)
    : repairText === null ? null
    : repairText[2] !== undefined ? `Fixes what ${builtBy} missed: ${statementsOf(repairText[2])}.`
    : repairText[3] !== undefined ? `Shows what ${builtBy} couldn't show for: ${statementsOf(repairText[3])}. The saved code stays the same.`
    : `Fixes the checks that failed in ${builtBy}.`;
  const plan = input.planDocument === null ? null : parseExecutionPlanDocument(input.planDocument);
  const milestones = plan !== null && plan.ok ? plan.document.milestones : [];
  const warnings: string[] = [];
  const earlier = earlierVersionsWords(input.earlier.active, input.earlier.running);
  if (earlier !== null) warnings.push(earlier);
  const rebuild = input.rebuild ?? null;
  const edit = input.edit;
  const draft = edit?.draft ?? null;
  const requirements = draft?.getAll("requirement") ?? scope.acceptance.map(one => one.statement);
  const hows = draft?.getAll("requirement-how") ?? scope.acceptance.map(one => one.evidence.length === 1 ? one.evidence[0]! : "keep");
  const added = draft?.get("requirement-new") ?? "";
  const addedHow = draft?.get("requirement-new-how") ?? "manual-review";
  const keptMode = scope.profile === null || scope.profile === undefined
    ? "auto"
    : scope.profile.provider === "claude"
      ? (scope.profile.permissionArgv === "bypassPermissions" ? "bypassPermissions" : "auto")
      : scope.profile.provider === "gemini"
        ? (scope.profile.approvalArgv === "yolo" ? "bypassPermissions" : "auto")
        : "sandboxMode" in scope.profile && scope.profile.sandboxMode === "danger-full-access" ? "bypassPermissions" : "auto";
  const releaseRows = summary.decisions.filter(one => one.fields.includes("releaseTerms") || one.fields.includes("releaseCheck"));
  const parsedPlan = plan !== null && plan.ok ? plan.document : null;
  const approach = parsedPlan?.approach.trim() ?? "";
  const firstSentence = (text: string): string => /^[\s\S]+?[.!?](?=\s|$)/.exec(text)?.[0] ?? text;
  const sheetLead = approach !== "" ? firstSentence(approach) : goalShown.trim();
  const approachRest = approach !== "" ? approach.slice(sheetLead.length).trim() : "";
  const statementKey = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const signedKeys = scope.acceptance.map(one => statementKey(one.statement));
  const extraProof = (parsedPlan?.proof ?? []).filter(line => { const key = statementKey(line); return key !== "" && !signedKeys.includes(key); });
  const fixes = (text: string): string => /^[A-Z][a-z]/.test(text) ? `${text.charAt(0).toLowerCase()}${text.slice(1)}` : text;
  const revisionLead = ((): string | null => {
    if (sentence !== null) {
      const missed = /^Fixes what (.+?) missed: ([\s\S]*)$/.exec(sentence);
      if (missed !== null) return `Revises ${missed[1]}: fixes ${fixes(missed[2]!)}`;
      const checks = /^Fixes the checks that failed in (.+)\.$/.exec(sentence);
      if (checks !== null) return `Revises ${checks[1]}: fixes the checks that failed.`;
      const shows = /^Shows what (.+?) couldn't show for: ([\s\S]*)$/.exec(sentence);
      if (shows !== null) return `Revises ${shows[1]}: shows what it couldn't show for: ${shows[2]}`;
      const back = /^Sends back (.+)\.$/.exec(sentence);
      if (back !== null) return `Revises ${back[1]}.`;
      return sentence;
    }
    return summary.revision === null ? null : summary.revision.replace(/^This revises ([^.]+\.).*$/s, "Revises $1");
  })();
  const revising = revisionLead !== null;
  const briefText = repairText === null ? null : scope.goal.slice(repairText.index).replace(/^\s*—\s*/, "");
  const briefShown = briefText === null ? null : briefText.replace(/\b(c\d+)\b/g, id => {
    const named = scope.acceptance.find(one => one.id === id);
    // The signed brief stays whole (a yes never sees less than it signs): each id keeps its place, its words beside it.
    return named === undefined ? id : `${id} (“${named.statement.replace(/[.\s]+$/, "")}”)`;
  });
  const riskyRows = [...summary.decisions.filter(one => one.risky === true && !one.fields.includes("releaseTerms") && !one.fields.includes("releaseCheck")), ...summary.differs];
  const termRowData = (one: SummaryRow): BrowserPlanTermRow => {
    if (one.label === "Done when") {
      return {
        label: one.label,
        words: one.words,
        lines: [],
        criteria: scope.acceptance.map(c => ({ statement: c.statement, evidence: c.evidence.map(kind => EVIDENCE_SHEET[kind] ?? kind).join(" · ") })),
      };
    }
    if (one.fields.includes("touches") && scope.touches.length > 0) {
      return { label: one.label, words: one.words, lines: [], touchPaths: [...scope.touches] };
    }
    return { label: one.label, words: one.words, lines: [...(one.lines ?? [])] };
  };
  const contract = input.planContract;
  const hasAmendment = contract !== null && contract !== undefined && !("problem" in contract) && (contract.filed || contract.revision === true) && contract.changes.length > 0;
  const amendmentData: BrowserPlanSheet["before"]["amendment"] = !hasAmendment || contract === null || contract === undefined || "problem" in contract ? null : {
    heading: `The plan makes ${contract.changes.length} change${contract.changes.length === 1 ? "" : "s"} ${contract.revision === true ? "from your notes" : "to what you filed"}`,
    lines: contract.changes.map(change => {
      switch (change.field) {
        case "goal": return { prefix: `Goal was: ${change.before}`, mono: null };
        case "outOfScope": return { prefix: change.after === null ? "No longer rules anything out" : change.before === null ? `Now rules out: ${change.after}` : `Won't touch was: ${change.before}`, mono: null };
        case "touches": return { prefix: change.kind === "added" ? "Adds the path" : "Drops the path", mono: change.path };
        case "acceptance": return { prefix: change.kind === "added" ? `Adds a check: ${change.after?.statement ?? ""}` : change.kind === "removed" ? `Drops a check: ${change.before?.statement ?? ""}` : `Rewords a check: ${change.after?.statement ?? ""}`, mono: null };
      }
    }),
    why: contract.amendment ?? null,
  };
  const contractNoteData: BrowserPlanSheet["before"]["contractNote"] = input.planDocument === null || hasAmendment ? null
    : contract === null || contract === undefined ? { text: "No record compares this plan with what was filed. Check the rows above against your request.", run: null }
    : "problem" in contract ? { text: contract.problem, run: contract.run }
    : !contract.filed && contract.revision !== true ? { text: "Nothing was filed before planning, so every term is the planner's proposal.", run: null }
    : null;
  const usualSummaryText = summary.usual.length === 0 ? "" : (summary.usualSummary === "" ? summary.usualLabel : `${summary.usualLabel}: ${summary.usualSummary}`);
  const sheetData: BrowserPlanSheet = {
    digest: input.digest,
    ...(input.decision == null ? {} : { decision: input.decision }),
    deliverable: input.deliverable,
    lead: sheetLead,
    approachRest,
    coordinator: input.coordinator ?? null,
    reportNote: input.deliverable === "report",
    originNote: originNote(input.origin),
    revisionLead,
    revising,
    unparsedDocument: plan !== null && !plan.ok ? (input.planDocument ?? "") : null,
    goalShown: goalShown.trim() === sheetLead && !revising ? null : goalShown,
    briefShown,
    revisionCard: input.revision === null || input.revision.comments.length === 0 ? null : {
      sourceRun: input.revision.sourceRun,
      sourceHref: input.revisionSourceHref,
      comments: input.revision.comments.map(one => ({
        author: one.author,
        note: one.note,
        path: one.path,
        line: one.line,
        image: one.image == null ? null : { run: one.image.run, artifact: one.image.artifact },
      })),
    },
    release: releaseRows.length === 0 ? null : {
      texts: releaseRows.map(one => one.words),
      ciRunningNote: input.releaseCiRunning === true ? RELEASE_CI_RUNNING_WORDS : null,
      asksAgain: releaseRows.flatMap(one => one.fields.includes("releaseTerms") && scope.releaseTerms?.policy.carry === true ? [...(one.lines ?? [])] : []),
      extraLines: releaseRows.flatMap(one => one.fields.includes("releaseTerms") && scope.releaseTerms?.policy.carry === true ? [] : [...(one.lines ?? [])]),
    },
    steps: [...milestones],
    doneWhen: {
      criteria: scope.acceptance.map(one => ({ statement: one.statement, evidence: one.evidence.map(kind => EVIDENCE_SHEET[kind] ?? kind).join(" · ") })),
      extraProof: [...extraProof],
    },
    before: {
      amendment: amendmentData,
      summaryWarnings: summary.warnings.map(one => one.words),
      revisionNotes: summary.revisionNotes.filter(one => summary.revisionChanges.length === 0 || !/ from that build: /.test(one)),
      revisionChanges: summary.revisionChanges.map(termRowData),
      warnings: [...warnings],
      riskyRows: riskyRows.map(termRowData),
      risks: [...(parsedPlan?.risks ?? [])],
      dependencies: [...(parsedPlan?.dependencies ?? [])],
      contractNote: contractNoteData,
      ...(input.planCommittee == null ? {} : {
        committee: {
          members: input.planCommittee.members.map(m => `${m.provider} · ${m.model}`),
          agreementSummary: input.planCommittee.agreementSummary,
          disagreements: input.planCommittee.disagreements,
          drafts: input.planCommittee.drafts.map(d => ({ label: d.label, agent: d.agent, approach: d.approach })),
        },
      }),
    },
    mayDo: {
      decisions: summary.decisions.filter(one => one.risky !== true && !one.fields.some(field => field === "goal" || field === "acceptance" || field === "releaseTerms" || field === "releaseCheck")).map(termRowData),
      whyModel: summary.why,
      ...(summary.routingReason ? { routingReason: summary.routingReason } : {}),
      usualSummary: usualSummaryText,
      usual: summary.usual.map(one => ({ label: one.label, words: one.words })),
      versionShort: scope.digest.slice(0, 8),
      record: contract !== null && contract !== undefined && !("problem" in contract) && (contract.filed || contract.revision === true) && !hasAmendment
        ? { run: contract.run, words: contract.revision === true ? "Same terms as the previous version." : "The plan keeps exactly what you filed." } : null,
    },
  };
  const editorData: BrowserPlanEditor | null = edit === null ? null : {
    action: edit.action,
    open: !(draft === null && !edit.open),
    problem: edit.problem,
    sawDigest: draft?.get("sawDigest") ?? scope.digest,
    goalBrief: repairText === null ? null : repairText[0]!,
    permissionMode: keptMode,
    qualityMode: scope.qualityMode ?? "default",
    budgetMicrousd: scope.budgetMicrousd === null ? "none" : String(scope.budgetMicrousd),
    goal: draft?.get("goal") ?? goalShown,
    touches: draft?.get("touches") ?? scope.touches.join("\n"),
    not: draft?.get("not") ?? scope.outOfScope ?? "",
    requirements: requirements.map((value, index) => ({
      value,
      how: hows[index] ?? "manual-review",
      plannedEvidence: scope.acceptance[index] ? [...scope.acceptance[index]!.evidence] : null,
    })),
    added,
    addedHow,
    stepsHref: edit.stepsHref,
  };
  return {
    label: rebuild !== null ? "Approve and retry" : "Approve",
    sheetData,
    editorData,
    sheetLead,
  };
}

function approveKitOf(input: ApprovalSheetInput, freshSince: string | null): NonNullable<BrowserTaskView["approve"]> {
  const parts = approvalSheetPartsData(input);
  const rebuild = input.rebuild ?? null;
  const after = rebuild !== null ? "builds it again to this plan" : input.deliverable === "report" ? "starts the investigation" : "starts the build";
  const until = freshSince === null ? null : freshUntil(freshSince);
  return {
    action: input.action,
    fields: { nonce: input.nonce, digest: input.digest, ...(rebuild === null ? {} : { rebuild: String(rebuild) }) },
    label: parts.label,
    heading: rebuild !== null ? "The plan changed" : input.deliverable === "report" ? "Investigation ready" : "Plan ready",
    text: `Approving ${after}.`,
    kind: "standard",
    facts: { passwordless: passwordlessRendering() || input.localOwner?.eligible === true, remembered: until !== null },
    rememberedUntil: until,
    ...(input.localOwner?.eligible === true ? { termsWords: "No password needed on this computer." } : {}),
    sheet: parts.sheetData,
    editor: parts.editorData,
  };
}

function agentsCardData(
  taskId: string,
  view: RouteView | null | undefined,
  canEdit: boolean,
): BrowserTaskAgentsCard | null {
  if (view === null || view === undefined) return null;
  const p = view.projection;
  const phases = ROUTE_PHASES.filter((phase): phase is "plan" | "build" | "repair" => phase !== "review").map(phase => {
    const options = view.choices[phase].filter(one => one.selectable);
    const stale = view.choices[phase].find(one => one.current && !one.selectable) ?? null;
    return {
      phase,
      roleNoun: ROLE_NOUN[phase],
      options: options.map(one => ({ value: `${one.provider}|${one.model}`, label: `${one.provider} · ${one.model}${one.current ? " — current" : ""}`, current: one.current })),
      staleLabel: stale === null ? null : `${stale.provider} · ${stale.model}`,
    };
  });
  return {
    taskId,
    view,
    summary: agentsSummaryWords(view),
    canEdit,
    phases,
    sizeOptions: TASK_SIZES.map(one => ({ value: one, label: sizeConsequence(one, false), selected: one === (p?.size?.size ?? "medium") })),
    risky: p?.size?.risky === true,
    overrides: view.overrides.map(one => ({
      phase: one.phase,
      roleNoun: ROLE_NOUN[one.phase],
      provider: one.provider,
      model: one.model,
      by: one.by,
      at: one.at,
    })),
  };
}

export function taskControlData(
  control: TaskControlView,
  taskId: string,
  surface: "task" | "chat",
  inert = false,
  stopElsewhere = false,
  livePause: import("../task-projection.js").LivePauseFact | null = null,
): BrowserTaskControl {
  return {
    taskId,
    surface,
    inert,
    stopElsewhere,
    // A paused build needs its Resume: shown, never behind a fold.
    folded: control.kind === "review-stopped" || control.kind === "stopping",
    control,
    livePause,
  };
}

export function decisionCardData(
  decision: Decision & { taskId: string; repo?: string | null },
  now: Date,
  chip: boolean,
  returnTo: string | null = null,
  degraded = false,
  provider: string | null = null,
): BrowserDecisionCard {
  return {
    id: decision.id,
    agent: provider === null ? null : providerName(provider),
    askedAt: decision.createdAt,
    taskId: decision.taskId,
    question: decision.question,
    recap: decision.recap,
    project: chip && decision.repo != null ? projectName(decision.repo) : null,
    overdue: isOverdue(decision, now),
    degraded,
    returnTo,
    options: decision.options.map(option => ({
      id: option.id,
      label: option.label,
      consequence: option.consequence,
      reversible: option.reversible,
      recommended: option.id === decision.recommendation,
    })),
  };
}

export function planRevisionLedgerData(
  ledger: PlanRevisionLedgerView | null | undefined,
  taskId: string,
  csrf: string,
): BrowserPlanRevisionLedger | null {
  if (ledger === null || ledger === undefined || ledger.current === null || (ledger.pending === null && ledger.history.length === 0)) return null;
  const changedAuthority = (field: string): string => {
    if (field === "scopeDigest" || field === "signed-scope") return "the work you approved";
    if (field === "deliverable" || field === "publication-authority") return "what the task may deliver";
    return field.replace(/[-_]+/g, " ");
  };
  const parsedPending = ledger.pending === null ? null : parseExecutionPlanDocument(ledger.pending.document);
  return {
    taskId,
    canAct: csrf !== "",
    currentRevision: ledger.current.revision,
    currentReason: ledger.current.reason,
    currentEvidenceLink: ledger.current.evidenceLink,
    pending: ledger.pending === null ? null : {
      id: ledger.pending.id,
      revision: ledger.pending.revision,
      reason: ledger.pending.reason,
      authorityKind: ledger.pending.authorityKind,
      changedAuthorityWords: ledger.pending.changedFields.map(changedAuthority).join(" and "),
      evidenceLink: ledger.pending.evidenceLink,
      document: ledger.pending.document,
      parsed: parsedPending !== null && parsedPending.ok ? parsedPending.document : null,
      requiresPassword: ledger.pending.authorityKind === "authority-change",
    },
    history: ledger.history.length <= 1 ? [] : ledger.history.map(one => ({
      revision: one.revision,
      status: sentenceCase(one.status),
      author: one.author,
      createdAt: one.createdAt,
      reason: one.reason,
    })),
  };
}

export function profileWordsPlain(scope: Pick<Scope, "profile" | "profileState" | "unresolvedReason" | "digestVersion">): string {
  if (scope.profileState === "unresolved") {
    return `Filed, but it can't be approved yet — ${scope.unresolvedReason ?? "the plan can't say exactly what would run"}. Edit the plan to fix it.`;
  }
  const profile = scope.profile ?? null;
  if (profile === null) {
    return (scope.digestVersion ?? 1) < 2 ? "Approved before agents were chosen per task: it keeps the setup of that day" : "";
  }
  return `Runs on ${agentModelName(profile.provider, profile.model)} — ${plainPermissionSummary(profile)}.`;
}

function originWords(origin: TaskOrigin): string {
  const flow = origin.flow === null ? null : origin.flow === "hidden" ? "from a flow" : origin.flow === "removed" ? "from a flow (removed)" : `from flow “${origin.flow.name}”`;
  const source = origin.source === null ? null : `${origin.source.label} (${origin.source.proved})`;
  const request = origin.request == null ? null : `from ${requestName(origin.request)}`;
  return [flow, source, request].filter(one => one !== null).join(" · ");
}

function originParts(origin: TaskOrigin): BrowserTaskFact["parts"] {
  const parts: BrowserTaskFact["parts"] = [];
  if (origin.flow !== null) parts.push(origin.flow === "hidden" ? "A flow" : origin.flow === "removed" ? "A flow (removed)" : { label: `Flow “${origin.flow.name}”`, href: origin.flow.href });
  if (origin.source !== null) {
    if (parts.length > 0) parts.push(" · ");
    parts.push(origin.source.label, ` (${origin.source.proved})`);
    if (origin.source.url !== null) parts.push(" · ", { label: linkWords(origin.source.url), href: origin.source.url });
  }
  if (origin.request != null) {
    if (parts.length > 0) parts.push(" · ");
    const where = requestWords(origin.request);
    parts.push(`${requestName(origin.request)}${where === "" ? "" : `: ${where}`}`);
  }
  return parts;
}

function agentlessRoute(dispatch: { summary: string } | null, route: RouteView | null | undefined): boolean {
  return dispatch?.summary === NO_AGENT_TITLE && route?.kind === "unreadable" && (route.problem ?? "").includes("has no exact model");
}

export type TaskViewInput = {
  guide?: boolean;
  failure?: FailureExplanation | null;
  runChecks?: { action: string; level: "quick" | "full"; returnTo: string } | null;
  demo?: boolean;
  assignment?: AssignmentSnapshot | null;
  checkProgress?: CheckProgress | null;
  rootId?: string;
  rootTitle?: string;
  historyData?: BrowserFamilyHistory | null;
  followThroughData?: FollowThroughData | null;
  versionLabel?: string | null;
  archived?: { by: string; byKind: "person" | "tidy"; reason: string; at: string } | null;
  movedToRoadmap?: { itemId: string; itemTitle: string | null; by: string; reason: string; at: string } | null;
  promotedFromRoadmap?: { itemId: string; itemTitle: string | null; earlierTasks: { taskId: string; title: string }[] } | null;
  canPutAway?: boolean;
  status?: DisplayStatus;
  task: Task;
  dispatch?: DispatchDiagnosis | null;
  control?: TaskControlView;
  strikes: number;
  filer?: { name: string | null; kind: string } | null;
  budgetHold?: string | null;
  policyHold?: string | null;
  approvalRules?: { words: string; votes: string[]; needsTwo: boolean } | null;
  plan: "requested" | "drafted" | null;
  planSource?: string | null;
  retryPins?: { run: number; digest: string } | null;
  planStopped?: StepCards["planStopped"];
  planBackoff?: { line: string; agentSaid: string[] | null } | null;
  planDocument: string | null;
  planAuto?: boolean;
  documentHash?: string | null;
  planUnavailable?: boolean;
  planContract?: PlanContractView | null;
  planCommittee?: CommitteePlanRecord | null;
  planRevisions?: PlanRevisionLedgerView | null;
  milestoneProgress?: MilestoneProgressView[] | null;
  deliverable?: "branch" | "report";
  report?: ReportView | null;
  revision?: RevisionView | null;
  repairChain?: RepairChainRow | null;
  publication?: Publication | null;
  repo: string | null;
  filedVia?: string | null;
  origin?: TaskOrigin | null;
  coordinator?: { label: string; filedAgo: string | null } | null;
  holds: Hold[];
  claimed: boolean;
  waitsFor?: { id: string; title: string | null; state: string | null; admitted: boolean; untilLanded?: boolean }[];
  waitCandidates?: { id: string; title: string }[];
  liveRunId?: number | null;
  activity?: RunActivity | null;
  livePause?: import("../task-projection.js").LivePauseFact | null;
  steerComposer?: { controls: BrowserAgentControls; steer: { action: string; run: number } | null } | null;
  steerRecent?: number[];
  /** Questions the Lead answered on this task (lead-sent.ts). */
  leadAnswers?: ReturnType<typeof import("../lead-sent.js").leadAnswersOf>;
  approvalFresh?: string | null;
  routeChange?: string | null;
  fastGrown?: string | null;
  approvalLocal?: LocalApprovalView | null;
  approvalProof?: { method: string; at: string } | null;
  autoRelease?: { kind: "checking" | "approved"; candidate: string } | null;
  releaseCiRunning?: boolean;
  release?: ReleaseView | null;
  canStopRelease?: boolean;
  worker?: { answering: number; registered: number; totalRegistered: number; lastHeard: string | null };
  gaps?: Gap[];
  peekable?: boolean;
  position?: { position: number; total: number; column: string | null } | null;
  mirror?: ExternalMirror | null;
  scope: Scope | null;
  approvalDigest?: string | null;
  approvalSummary?: ApprovalSummary | null;
  approvalDecision?: ApprovalDecision | null;
  /** The next plan waiting on this person after this one (read with the decision, from the same deck). */
  approvalNext?: { taskId: string; left: number } | null;
  spendDefaults?: { buildPerRunMicrousd: number | null } | null;
  permissionDefault?: UnattendedPermissionMode;
  permissionMode?: UnattendedPermissionMode | null;
  qualityDefault?: QualityMode;
  qualityMode?: QualityMode | null;
  route?: RouteView | null;
  chosenAgents?: { builder: { provider: string; model: string } | null; reviewer: { provider: string; model: string } | null } | null;
  resultRecord?: string | null;
  canEditRoute?: boolean;
  canChangeDependencies?: boolean;
  runs: DisplayRun[];
  completion?: {
    runId: number;
    outcome: string | null;
    hasTerminalDiff: boolean;
    hasHandoff: boolean;
    proofVerdict: ProofVerdict | null;
    machineVerdict: ProofVerdict | null;
    proofReasons: string[];
    proofMatrix: CriterionMatrixRow[];
    proofMatrixLinks: EvidenceLinkMap;
    proofAccepted: boolean;
    qualityMode?: "default" | "strict";
    repairChain: RepairChainRow | null;
    reviewRetry?: ReviewRetryState | null;
    review?: ReviewFacts | null;
    receipt: CompletionReceiptView | null;
  } | null;
  canRetryReview?: boolean;
  decisions: Decision[];
  incidents: Incident[];
  coordinatorProposals?: { rows: CoordinatorProposal[]; decisions: Map<number, Decision>; now: Date } | null;
  steering?: SteerNote[];
  steeringLive?: boolean;
  steeringRun?: number | null;
  grant?: PublicationGrant | null;
  pullRequest?: TaskPullRequest | null;
  landing?: TaskLanding | null;
  base?: TaskBaseView | null;
  family?: { root: { id: string; title: string; createdAt: string; goal?: string | null }; versions: { id: string; title: string; state: string }[]; runs: (DisplayRun & { taskId: string })[] } | null;
  degraded?: "sensitive" | "pane";
  csrf: string;
  nonce: string;
  scopeDraft?: URLSearchParams;
  editPlan?: boolean;
  cancelDraft?: string;
  problem: string | null;
  now: Date;
};

const compactCount = (count: number): string => count >= 1000 ? `${Math.round(count / 1000)}k` : String(count);

/** An API-key run that reported tokens but has no priced spend or provider cost: its usage is measured, only its price
 * is unknown, so it says "price unknown", never "unmeasured". */
const priceUnknown = (run: Run): boolean =>
  shownRunCostUsd(run) === null && (run.tokensIn !== null || run.tokensOut !== null)
  && (run.authMode === "api-key" || ((run.authMode ?? null) === null && run.spendBilling === "api-key"));

/** The attempts without a dollar figure, in words: price unknown (tokens reported) and API-key attempts that reported
 * no usage (summary.ts reportedNoUsage), apart from unmeasured. */
function costGapParts(rows: readonly Run[], noun: string): string[] {
  const missing = rows.filter(one => shownRunCostUsd(one) === null);
  const unknown = missing.filter(priceUnknown).length, noUsage = missing.filter(reportedNoUsage).length;
  const unmeasured = missing.length - unknown - noUsage;
  return [
    ...(unknown > 0 ? [`${unknown}${noun} price unknown`] : []),
    ...(noUsage > 0 ? [noUsageCountWords(noUsage, noun)] : []),
    ...(unmeasured > 0 ? [`${unmeasured}${noun} unmeasured`] : []),
  ];
}

/** What a task's attempts cost, in one line: an API-key run's priced spend (reported-usage.ts shownRunCostUsd), a
 * subscription run's API-price equivalent kept apart, an API-key run with tokens but no price as "price unknown", and
 * what went unmeasured. */
export function runSpendWords(rows: readonly Run[], liveRunId: number | null): string {
  if (rows.length === 0) return "no attempt yet";
  const measured = rows.filter(one => shownRunCostUsd(one) !== null);
  const unknown = rows.filter(priceUnknown);
  const dollars = measured.reduce((sum, one) => sum + (shownRunCostUsd(one) ?? 0), 0);
  const subscription = measured.filter(one => one.authMode === "subscription");
  const subscriptionEquivalent = subscription.reduce((sum, one) => sum + (shownRunCostUsd(one) ?? 0), 0);
  const metered = measured.filter(one => one.authMode !== "subscription");
  const meteredDollars = metered.reduce((sum, one) => sum + (shownRunCostUsd(one) ?? 0), 0);
  const reported = rows.filter(one => one.tokensIn !== null || one.tokensOut !== null);
  const tokens = reported.reduce((sum, one) => sum + (one.tokensIn ?? 0) + (one.tokensOut ?? 0), 0);
  const tokenWords = reported.length === 0 ? "tokens unreported"
    : reported.length < rows.length ? `${compactCount(tokens)} tokens from ${reported.length}/${rows.length} attempts`
    : `${compactCount(tokens)} tokens`;
  if (subscription.length > 0) {
    return [
      ...(metered.length > 0 ? [`$${meteredDollars.toFixed(2)} API-key usage`] : []),
      `$${subscriptionEquivalent.toFixed(2)} API-price equivalent from subscription usage (not an API charge)`,
      tokenWords,
      ...costGapParts(rows, " attempt(s)"),
    ].join(" · ");
  }
  if (measured.length === rows.length) return `$${dollars.toFixed(2)} · ${tokenWords} · measured`;
  if (measured.length === 0) {
    if (unknown.length > 0) {
      const rest = costGapParts(rows.filter(one => !priceUnknown(one)), " attempt(s)");
      return [`price unknown — ${tokenWords}`, ...rest].join(" · ");
    }
    return reported.length > 0 ? `unmeasured — ${tokenWords}, no dollar figure reported`
      : rows.some(one => one.id === liveRunId) ? "unmeasured so far — the figure lands when the attempt finishes"
      : rows.every(reportedNoUsage) ? NO_USAGE_WORDS
      : rows.some(reportedNoUsage) ? costGapParts(rows, " attempt(s)").join(" · ")
      : "not reported";
  }
  return `$${dollars.toFixed(2)} measured across ${measured.length}/${rows.length} attempts — ${costGapParts(rows, "").join(", ")} · ${tokenWords}`;
}

/** The usage section's row per provider: attempts, tokens and dollars, with API-key runs that reported tokens but have
 * no price said as "price unknown", apart from what went unmeasured. */
export function providerSpendRows(runs: readonly Run[]): { provider: string; summary: string }[] {
  const byProvider = new Map<string, { runs: number; tokensIn: number; tokensOut: number; costUsd: number; measured: number }>();
  for (const run of runs) {
    const entry = byProvider.get(run.provider) ?? { runs: 0, tokensIn: 0, tokensOut: 0, costUsd: 0, measured: 0 };
    entry.runs += 1; entry.tokensIn += run.tokensIn ?? 0; entry.tokensOut += run.tokensOut ?? 0;
    if (shownRunCostUsd(run) !== null) { entry.costUsd += shownRunCostUsd(run) ?? 0; entry.measured += 1; }
    byProvider.set(run.provider, entry);
  }
  return [...byProvider.entries()].map(([provider, spend]) => {
    const providerRuns = runs.filter(run => run.provider === provider);
    const subRuns = providerRuns.filter(run => run.authMode === "subscription" && shownRunCostUsd(run) !== null);
    const subEq = subRuns.reduce((sum, run) => sum + (shownRunCostUsd(run) ?? 0), 0);
    const metRuns = providerRuns.filter(run => run.authMode !== "subscription" && shownRunCostUsd(run) !== null);
    const metCost = metRuns.reduce((sum, run) => sum + (shownRunCostUsd(run) ?? 0), 0);
    const unknown = providerRuns.filter(priceUnknown).length;
    const noUsage = providerRuns.filter(reportedNoUsage).length;
    const dollars = subRuns.length > 0
      ? [...(metRuns.length > 0 ? [`$${metCost.toFixed(2)} API-key usage`] : []), `$${subEq.toFixed(2)} subscription API-price equivalent — not an API charge`, ...costGapParts(providerRuns, "")].join(" · ")
      : spend.measured === spend.runs ? `$${spend.costUsd.toFixed(2)}`
      : spend.measured === 0 ? (unknown === spend.runs ? "price unknown" : noUsage === spend.runs ? NO_USAGE_WORDS : unknown === 0 && noUsage === 0 ? "dollar cost unmeasured" : costGapParts(providerRuns, "").join(" · "))
      : `$${spend.costUsd.toFixed(2)} across ${spend.measured}/${spend.runs} measured${unknown > 0 ? ` · ${unknown} price unknown` : ""}${noUsage > 0 ? ` · ${noUsageCountWords(noUsage, "")}` : ""}`;
    return { provider, summary: `${spend.runs} attempt(s) · ${compactCount(spend.tokensIn)} in / ${compactCount(spend.tokensOut)} out · ${dollars}` };
  });
}

/** Task options and Search share these facts without building a task page for every match. */
export function taskOptions(input: {
  state: Task["state"]; control: TaskControlView | undefined; plan: TaskViewInput["plan"];
  approved: boolean; claimed: boolean; coordinated: boolean; canPost: boolean;
}) {
  const { state, control } = input;
  const stopControlsActive = control !== undefined && ["stopping", "paused", "review-stopped"].includes(control.kind);
  const canPlan = input.plan === null && !input.approved && !input.claimed && state === "queued" && !input.coordinated;
  const showHold = input.canPost && !stopControlsActive && !canPlan &&
    (state === "queued" || state === "running" || state === "failed");
  return { stopControlsActive, canPlan, showHold };
}

export function buildTaskView(data: TaskViewInput): BrowserTaskView {
  const { task, scope } = data;
  const resultStatus =
    task.state !== "done"
      ? null
      : data.completion?.receipt !== null && data.completion?.receipt !== undefined
        ? receiptStatusOf(data.completion.receipt)
        : resultStatusOf(
            data.completion === null || data.completion === undefined
              ? null
              : {
                  runId: data.completion.runId,
                  role: data.runs.find(one => one.id === data.completion?.runId)?.role ?? null,
                  outcome: data.completion.outcome,
                  verdict: data.completion.proofVerdict,
                  reasons: data.completion.proofReasons,
                  accepted: data.completion.proofAccepted,
                  recordComplete: data.completion.hasHandoff && data.completion.hasTerminalDiff,
                  review: data.completion.review ?? null,
                },
            publicationFactsOf(data.publication ?? null),
          );
  const status = data.status ?? workStatusOf({ id: task.id, title: task.title, repo: data.repo, state: task.state, updatedAt: task.updatedAt, dispatch: data.dispatch ?? null, result: null, publication: null, liveRunId: data.liveRunId ?? null, control: data.control ?? { kind: "none" } }, resultStatus ?? undefined);
  const inReview = resultStatus !== null && REVIEW_TOKENS.has(resultStatus.token);
  const liveRunId = data.liveRunId ?? null;
  const liveRun = liveRunId === null ? undefined : data.runs.find(one => one.id === liveRunId);
  const liveHistoryRunId = data.control?.kind === "stop" && data.control.role === "reviewer" && data.completion?.review?.reviewerAlive === true ? data.control.run : liveRunId;
  const degraded = data.degraded === "sensitive";
  const steering = data.steering ?? [];
  const steeringLive = data.steeringLive === true;
  const approval = approvalOf(scope);
  const inlineScopeDraft = data.scopeDraft?.has("requirement-new") === true;
  const scopeDraft = inlineScopeDraft ? undefined : data.scopeDraft;
  const currentRevisionForDisplay = data.planRevisions?.current ?? null;
  const displayedPlanDocument = currentRevisionForDisplay !== null && currentRevisionForDisplay.revision > 1 ? currentRevisionForDisplay.document : data.planDocument;
  const displayedPlan = displayedPlanDocument === null ? null : parseExecutionPlanDocument(displayedPlanDocument);
  const planMilestoneCount = displayedPlan !== null && displayedPlan.ok ? displayedPlan.document.milestones.length : null;
  const planStanding = approval.approved && currentRevisionForDisplay !== null && currentRevisionForDisplay.revision > 1
    ? `approved · revision ${currentRevisionForDisplay.revision}`
    : approval.approved ? "approved" : "review before starting";
  const sheetStatesContract = scope !== null && !approval.approved && data.plan === "drafted" && data.dispatch?.action !== "repair-dependency" &&
    !(data.revision != null && "problem" in data.revision) && scope.profileState !== "unresolved" && consentDoorOf(scope, data.route).open;
  const consentDoor = consentDoorOf(scope, data.route);
  const revisionInApproval = scope !== null && !approval.approved && data.plan !== "requested" &&
    scope.profileState !== "unresolved" && consentDoor.open && data.dispatch?.action !== "repair-dependency" &&
    (data.revision == null || !("problem" in data.revision));
  const approvalLeads = data.dispatch?.action === "approve-scope" ||
    (data.assignment?.primaryAction?.code === "approve-scope" && data.assignment.primaryAction.target.taskId === task.id);
  const sheetInput: ApprovalSheetInput | null =
    scope === null || data.approvalDigest == null || approval.approved || task.state === "cancelled" || data.plan === "requested" || (data.revision != null && "problem" in data.revision) ||
    scope.profileState === "unresolved" || !consentDoor.open ? null : {
      surface: "task",
      action: `${taskHref(task.id)}/approve`,
      csrf: data.csrf,
      nonce: data.nonce,
      digest: data.approvalDigest,
      summary: data.approvalSummary ?? null,
      decision: data.approvalDecision ?? null,
      freshSince: data.approvalFresh ?? null,
      localOwner: data.approvalLocal ?? null,
      returnTo: null,
      scope,
      planDocument: data.plan === "drafted" ? data.planDocument : null,
      planContract: data.plan === "drafted" ? data.planContract ?? null : null,
      planCommittee: data.plan === "drafted" ? data.planCommittee ?? null : null,
      revision: data.revision == null || "problem" in data.revision ? null : data.revision,
      revisionSourceHref: data.revision == null || "problem" in data.revision ? "" : `/r/${data.revision.sourceRun}`,
      repairChain: data.repairChain ?? null,
      route: data.route,
      coordinator: data.coordinator ?? null,
      origin: data.origin ?? null,
      deliverable: data.deliverable ?? "branch",
      releaseCiRunning: data.releaseCiRunning === true,
      rebuild: data.assignment?.need != null && "key" in data.assignment.need && data.assignment.need.key === "replan" ? data.assignment.need.build : null,
      editHref: data.csrf !== "" && data.documentHash != null && data.planDocument !== null ? "#plan-edit" : "#scope",
      notNowHref: "/",
      sticky: approvalLeads,
      earlier: { active: data.assignment?.earlierActive ?? 0, running: data.assignment?.earlierRunning ?? 0 },
      edit: data.csrf === "" ? null : {
        action: `${taskHref(task.id)}/scope`,
        draft: inlineScopeDraft ? data.scopeDraft ?? null : null,
        problem: inlineScopeDraft ? data.problem : null,
        open: data.editPlan === true,
        stepsHref: data.documentHash != null && data.planDocument !== null ? "#plan-edit" : null,
      },
    };
  const minutesOf = (run: Run): string | null => {
    if (run.finishedAt === null) return null;
    const ms = new Date(run.finishedAt).getTime() - new Date(run.startedAt).getTime();
    return ms >= 0 ? `${Math.max(1, Math.round(ms / 60_000))}m` : null;
  };
  const tokensOf = (run: Run): string | null =>
    run.tokensIn === null && run.tokensOut === null ? null
      : `${run.tokensIn === null ? "?" : compactCount(run.tokensIn)}/${run.tokensOut === null ? "?" : compactCount(run.tokensOut)} tok`;
  const spendWords = (rows: Run[]): string => runSpendWords(rows, liveRunId);
  const thisAttempt = liveRun ?? data.runs[0];
  const publishesAs = (() => {
    const grant = data.grant ?? null;
    if (data.repo === null) return "no project — no publication grant can apply";
    if (grant === null) return "branch only — publishing is not set up";
    if (grant.publishOn === "complete") {
      return `pull requests to ${grant.githubRepo} into ${grant.base} when completed · ${grant.mergeWhenGreen === true ? "merges when checks pass" : "a person merges"} (${grant.mergeMethod ?? "squash"})`;
    }
    return [
      grant.capabilities.includes("push-branch") ? `may push ${grant.headPrefix}* to ${grant.githubRepo}` : "cannot push",
      grant.capabilities.includes("open-pr") ? `may open a PR against ${grant.base}${grant.draft ? " (draft)" : ""}` : null,
      grant.merge === true ? `may merge${grant.mergeMethod == null ? "" : ` (${grant.mergeMethod})`}` : "cannot merge",
    ].filter((part): part is string => part !== null).join(" · ");
  })();
  const facts: BrowserTaskFact[] = [];
  const lastRun = data.runs[0];
  if (liveRun !== undefined) facts.push({ label: "Builder", parts: [`${liveRun.runner} · `, { label: `build #${liveRun.id}`, href: `/r/${liveRun.id}` }, " running"] });
  else if (lastRun !== undefined) facts.push({ label: "Last attempt", parts: [{ label: `${runNoun(lastRun)} #${lastRun.id}`, href: `/r/${lastRun.id}` }, ` · ${lastRun.role === "planner" && lastRun.reason === "plan-drafted" ? "planned" : wasInterrupted(lastRun) ? "interrupted" : lastRun.id === liveHistoryRunId ? "running" : lastRun.outcome ?? "never finished"} · ${lastRun.runner}`] });
  if (data.position !== null && data.position !== undefined && task.state === "queued") {
    facts.push({ label: "Queue", parts: [`${data.position.position} of ${data.position.total}${data.position.column === null ? " in the shared queue" : ` in ${data.position.column}'s queue`} · `, { label: "Reorder", href: "/?view=order" }] });
  }
  facts.push(scope === null ? { label: "Plan", parts: ["none yet"] }
    : approval.approved && data.autoRelease != null ? { label: "Approved plan", parts: [autoReleaseWords(data.autoRelease)] }
    : approval.approved && data.release?.kind === "carried" ? { label: "Approved plan", parts: [`Approved with ${data.release.approver ?? "a person"}'s release approval · `, { label: `Release ${data.release.version}`, href: taskHref(data.release.anchorTask) }] }
    : approval.approved && scope.approvalBasis === "lead-for-owner" ? { label: "Approved plan", parts: [`Approved by your lead for ${approval.by}`, ...(approval.at === null ? [] : [" · ", { at: approval.at }]), ` · ${qualityModeTitle(scope.qualityMode ?? "default")}`] }
    : approval.approved ? { label: "Approved plan", parts: [`Approved by ${approval.by}${approvalProofWords(data.approvalProof)}`, ...(approval.at === null ? [] : [" · ", { at: approval.at }]), ` · ${qualityModeTitle(scope.qualityMode ?? "default")}`] }
    : { label: "Plan", parts: [approval.reason === "changed" ? "Edited after approval: it needs a new approval" : "not approved"] });
  if (data.release?.kind === "anchor") facts.push({ label: "Release", parts: [`Approved for release ${data.release.version}`, ...(data.release.landed.length === 0 ? [] : [` · later commits: ${data.release.landed.map(one => one.sha.slice(0, 7)).join(", ")}`]), ...(data.release.carrying ? [] : [" · later commits ask again"])] });
  facts.push({ label: "Publishes as", parts: [publishesAs] });
  if (data.filer != null) facts.push({ label: "Filed by", parts: [data.filer.name === null ? "automation" : data.filer.kind === "coordinator" ? `${data.filer.name}, through your lead` : data.filer.name] });
  if (data.approvalRules != null) {
    const votes = data.approvalRules.votes;
    facts.push({ label: "Approval rules", parts: [data.approvalRules.needsTwo && !approval.approved
      ? (votes.length === 0 ? "needs two approvers" : `approved by ${votes.join(", ")} · needs one more`)
      : data.approvalRules.words] });
  }
  facts.push({ label: "Audit", parts: [{ label: "Audit record", href: taskLinkOf({ task: task.id, record: true }) }] });
  if (data.budgetHold != null) facts.push({ label: "Budget", parts: [`${data.budgetHold} · `, { label: "Spend", href: "/spend" }] });
  if (data.policyHold != null) facts.push({ label: "Policy", parts: [`${data.policyHold} · `, { label: "Policy", href: "/settings/policy" }] });
  if (data.publication !== null && data.publication !== undefined && data.pullRequest?.view == null) {
    const prHref = safePrUrl(data.publication.prUrl), pr = `PR #${data.publication.prNumber ?? "?"}`;
    facts.push({ label: "Published", parts: [prHref === null ? pr : { label: pr, href: prHref },
      ` · ${data.publication.state}${data.publication.remoteState !== null ? ` · ${data.publication.remoteState.toLowerCase()} on GitHub` : ""}${data.publication.lastCheckState !== null ? ` · CI ${data.publication.lastCheckState} at last observation` : " · no checks observed"}`] });
  }
  facts.push({ label: "This attempt", parts: [thisAttempt === undefined ? "no attempt yet" : spendWords([thisAttempt])] });
  facts.push({ label: "Task total", parts: [spendWords(data.runs)] });
  if (data.strikes > 0) facts.push({ label: "Strikes", parts: [`${data.strikes} failed attempt(s)`] });
  const openDecisions = data.decisions.filter(one => one.state === "open" || one.state === "expired");
  const stalled = task.state === "failed" || data.incidents.some(one => one.resolvedAt === null);
  const dependencyChoiceNeeded = data.dispatch?.action === "repair-dependency";
  const waitsFor = data.waitsFor ?? [];
  const candidates = (data.waitCandidates ?? []).filter(one => !waitsFor.some(existing => existing.id === one.id));
  const { stopControlsActive, canPlan, showHold } = taskOptions({
    state: task.state, control: data.control, plan: data.plan, approved: approval.approved,
    claimed: data.claimed, coordinated: data.coordinator != null, canPost: data.csrf !== "",
  });
  const cardRetries = task.state === "failed" && data.assignment != null && data.csrf !== "";
  const planAgainPins = data.planStopped?.again ?? null;
  const canCancel = task.state === "queued" || task.state === "running" || task.state === "failed";
  const sectionParts: BrowserTaskSection[] = [];
  const sectionData = (title: string, content: BrowserTaskSectionContent | null, open: boolean, count?: number, id = title.replace(/\s+/g, "-")): void => {
    if (content === null) return;
    sectionParts.push({ id, title: sentenceCase(title), content, open, count: count ?? null });
  };
  const receiptLeads = data.assignment == null && task.state === "done" && data.completion?.receipt != null;
  const pullRequestActs = data.csrf !== "" && (data.pullRequest?.view?.canMerge === true || (data.pullRequest?.view == null && data.pullRequest?.offer != null));
  const pullRequestFact = data.pullRequest?.fact != null && data.pullRequest.view?.runId === data.assignment?.receipt?.runId ? data.pullRequest.fact : undefined;
  const approvalOpen = !(scope === null || approval.approved || task.state === "cancelled" || data.plan === "requested");
  const assignmentOptions: AssignmentCardOptions | null = data.assignment == null ? null : {
    workStatus: status,
    hideAction: (approvalOpen && approvalLeads) || pullRequestActs,
    problem: status.tone === "problem",
    planning: data.dispatch?.code === "running" && data.dispatch.role === "planner",
    ...(pullRequestFact === undefined ? {} : { pullRequest: pullRequestFact }),
    diagnostics: [...((status as WorkStatus).diagnostics ?? []), ...(status.tone === "problem" && status.detail !== data.assignment.detail ? [status] : [])],
  };
  const pullRequestHidden = data.pullRequest == null || (pullRequestFact !== undefined && (data.pullRequest.view?.state === "failed" || data.pullRequest.view?.state === "merged"));
  const previousResultData = data.completion?.receipt == null || receiptLeads ? null : {
    title: data.assignment != null && task.state === "done" ? "Result" : "Previous result",
    receipt: completionReceiptData(data.completion.receipt, task.id, "task", data.assignment == null ? receiptStatusOf(data.completion.receipt) : assignmentStatusOf(data.assignment), data.assignment ?? null, data.assignment == null),
  };
  const parked = data.archived != null || data.movedToRoadmap != null;
  const statusCardFallback: BrowserTaskStatusFallback | null = parked ? null : {
    checkProgress: data.checkProgress ?? null,
    receipt: data.assignment == null && receiptLeads && data.completion?.receipt != null
      ? completionReceiptData(data.completion.receipt, task.id, "task", status)
      : null,
    statusCard: data.assignment == null && !receiptLeads ? (() => {
      const recovery = status.token === "waiting-decision" ? `${taskHref(task.id)}#task-questions`
        : status.token === "stopping" || status.token === "stopped" ? `${taskHref(task.id)}#task-control`
        : taskRecoveryHref(task.id, data.dispatch ?? null);
      const href = status.action?.kind === "open-task" ? recovery ?? `${taskHref(task.id)}#scope` : statusActionHref(status, task.id, liveRunId, null);
      return {
        token: status.token,
        label: status.label,
        detail: status.detail,
        action: !(approvalOpen && approvalLeads) && status.action !== null && href !== null ? { label: status.action.label, href } : null,
        diagnostics: [...((status as WorkStatus).diagnostics ?? [])].map(one => ({ token: one.token, label: one.label, detail: one.detail })),
      };
    })() : null,
  };
  const needsScopeActive = scope === null && data.plan === null && task.state === "queued" && data.dispatch?.code !== "needs-scope" && data.dispatch?.code !== "waiting-dependency" && !dependencyChoiceNeeded;
  const optionsOpen = data.assignment?.primaryAction?.code === "unhold" || data.assignment?.primaryAction?.code === "retry-task";
  const ftData = data.followThroughData ?? null;
  if (data.coordinatorProposals != null && data.coordinatorProposals.rows.length > 0) {
    sectionData("proposals", {
      kind: "proposals",
      taskHref: taskHref(data.task.id),
      proposals: data.coordinatorProposals.rows.map(one => coordinatorProposalData(one, data.coordinatorProposals!.now, data.coordinatorProposals!.decisions.get(typeof one.payload["decision"] === "number" ? one.payload["decision"] : -1) ?? null, taskHref(data.task.id))),
    }, true, data.coordinatorProposals.rows.length);
  }
  if (data.decisions.length > 0) {
    sectionData("decisions", {
      kind: "decisions",
      items: data.decisions.map(decision => ({
        id: decision.id,
        question: decision.question,
        meta: `${decision.supersededReason !== null ? closedQuestionWords(decision.supersededReason) : decision.state}${isOverdue(decision, data.now) ? " · overdue" : ""}`,
      })),
    }, true, data.decisions.length);
  }
  if (data.incidents.length > 0) {
    sectionData("incidents", {
      kind: "incidents",
      planStopped: data.planStopped == null ? null : { line: data.planStopped.line, problems: data.planStopped.problems, agentSaid: data.planStopped.agentSaid },
      items: data.incidents.map(one => ({
        id: one.id,
        words: incidentWords(one.kind),
        planAgain: one.resolvedAt === null && data.planStopped?.incident === one.id && data.planStopped.again != null && data.csrf !== ""
          ? { action: `${taskHref(task.id)}/plan`, fields: { incident: String(one.id), source: data.planStopped.again.source } } : null,
        resolveAction: one.resolvedAt === null && !(data.planStopped?.incident === one.id) && data.csrf !== "" ? `/i/${one.id}/resolve` : null,
        resolvedBy: one.resolvedAt === null ? null : (one.resolvedBy ?? "?"),
      })),
    }, true, data.incidents.length, "incidents");
  }
  if (data.report !== null && data.report !== undefined || data.deliverable === "report") {
    sectionData("report", data.report == null
      ? { kind: "report", placeholder: true, problem: null, ok: null }
      : !data.report.ok
        ? { kind: "report", placeholder: false, problem: { text: data.report.problem, runId: data.report.run }, ok: null }
        : {
            kind: "report", placeholder: false, problem: null,
            ok: {
              runId: data.report.run,
              title: data.report.report.title,
              summary: data.report.report.summary,
              report: data.report.report.report,
              items: [...data.report.report.items],
              shots: data.report.shots.map(s => ({ file: s.file, artifactId: s.artifactId, caption: s.caption, problem: s.problem })),
              followUps: data.report.report.followUps.map((f, index) => ({
                title: f.title, goal: f.goal, index, canFile: data.csrf !== "" && data.repo !== null, noRepo: data.repo === null,
              })),
              followUpAction: `${taskHref(task.id)}/follow-up`,
            },
          }, true);
  }
  if (data.runs.length > 0) {
    sectionData(data.assignment == null ? "attempts" : "Build activity", {
      kind: "attempts",
      heading: data.assignment == null,
      rows: data.runs.map(run => {
        const live = run.id === liveHistoryRunId;
        const badgeWord = !live && run.role === "planner" && run.reason === "plan-drafted" ? "Planned"
          : !live && wasInterrupted(run) ? "Interrupted"
          : live ? "Running" : sentenceCase(run.outcome ?? "never finished");
        const badgeClass = live ? "badge badge-running" : !live && (wasInterrupted(run) || (run.role === "planner" && run.reason === "plan-drafted")) ? "badge" : `badge badge-${run.outcome ?? "cut"}`;
        const bits = [run.provider, run.modelChange?.line ?? run.model, minutesOf(run), tokensOf(run), runCostWords({ ...run, costUsd: shownRunCostUsd(run) }, run.id === liveRunId), run.parentRun !== null ? `↳ of #${run.parentRun}` : null].filter((b): b is string => b !== null);
        return { id: run.id, noun: `${runNoun(run)[0]!.toUpperCase()}${runNoun(run).slice(1)}`, badgeWord, badgeClass, reason: run.reason === null ? null : reasonWords(run.reason), bits, startedAt: run.startedAt };
      }),
    }, data.assignment == null, data.runs.length, "attempts");
  }
  if (data.runs.length > 0) sectionData("usage", { kind: "spend", rows: providerSpendRows(data.runs) }, false);
  if (steering.length > 0 || (data.csrf !== "" && task.state !== "done" && task.state !== "cancelled")) {
    sectionData("steering", {
      kind: "steering",
      notes: steering.map(one => { const parts = steerStandingParts(one, steeringLive); return { author: one.author, createdAt: one.createdAt, standingWords: parts.words, readAt: parts.readAt, note: one.note }; }),
      form: data.csrf === "" || task.state === "done" || task.state === "cancelled" ? null : {
        action: `${taskHref(task.id)}/steer`, run: data.steeringRun ?? null, key: data.steeringRun == null ? null : randomUUID(), destinationWords: steerDestinationWords(steeringLive),
      },
    }, steering.length > 0, steering.length);
  }
  if (ftData !== null) {
    if (ftData.findings !== null) sectionData("findings", ftData.findings, ftData.openFindings > 0, ftData.findingCount);
    if (ftData.repairs !== null) sectionData("failed checks", ftData.repairs, true);
    if (ftData.evidence !== null) sectionData("before and after", ftData.evidence, false);
    if (ftData.handover !== null) sectionData("handover note", ftData.handover, false);
  }
  const budgetDefaultPrefill = scope?.budgetMicrousd != null ? (scope.budgetMicrousd / 1_000_000).toFixed(2)
    : data.spendDefaults?.buildPerRunMicrousd != null ? (data.spendDefaults.buildPerRunMicrousd / 1_000_000).toFixed(2) : "";
  const profilePermMode: "auto" | "bypassPermissions" | null = scope?.profile?.provider === "claude"
    ? (scope.profile.permissionArgv === "bypassPermissions" ? "bypassPermissions" : "auto")
    : scope?.profile?.provider === "gemini" ? (scope.profile.approvalArgv === "yolo" ? "bypassPermissions" : "auto")
    : scope?.profile?.provider === "codex" || scope?.profile?.provider === "openrouter"
      ? (scope.profile.sandboxMode === "danger-full-access" ? "bypassPermissions" : "auto") : null;
  const scopeFormData: BrowserScopeFormData | null = data.csrf === "" ? null : {
    action: `${taskHref(task.id)}/scope`,
    open: scope === null || scopeDraft !== undefined,
    summary: `${scope === null ? "Write the plan" : "Edit the plan"}${approval.approved ? " (it asks for approval again)" : ""}`,
    problem: scopeDraft === undefined ? null : data.problem,
    goal: scopeDraft?.get("goal") ?? scope?.goal ?? "",
    not: scopeDraft?.get("not") ?? scope?.outOfScope ?? "",
    touches: scopeDraft?.get("touches") ?? (scope?.touches ?? []).join("\n"),
    acceptance: scopeDraft?.get("acceptance") ?? acceptanceToLines(scope?.acceptance ?? []).join("\n"),
    budgetUsd: scopeDraft?.get("budget-usd") ?? budgetDefaultPrefill,
    permissionMode: scopeDraft?.get("permission-mode") === "bypassPermissions" ? "bypassPermissions" : scopeDraft?.get("permission-mode") === "auto" ? "auto" : data.permissionMode ?? profilePermMode ?? data.permissionDefault ?? "auto",
    qualityMode: scopeDraft?.get("quality-mode") === "strict" ? "strict" : scopeDraft?.get("quality-mode") === "default" ? "default" : scope?.qualityMode ?? data.qualityMode ?? data.qualityDefault ?? "default",
    sawDigest: scopeDraft?.get("sawDigest") ?? scope?.digest ?? "",
    autofocusGoal: scopeDraft !== undefined,
  };
  const rel = data.release ?? null;
  sectionData("plan", {
    kind: "scope",
    noPlanNote: scope === null,
    release: rel === null ? null : rel.kind === "carried"
      ? { kind: "carried", version: rel.version, approver: rel.approver ?? null, anchorTask: rel.anchorTask, pr: rel.pr, carrying: false, state: "", why: null, untilLabel: "", landed: [], obligations: [], nightly: null, githubNightly: [], stopAction: null }
      : { kind: "anchor", version: rel.version, approver: null, anchorTask: null, pr: rel.pr, carrying: rel.carrying, state: rel.state, why: rel.why ?? null,
          untilLabel: new Intl.DateTimeFormat("en-US", { weekday: "short", hour: "numeric", minute: "2-digit" }).format(new Date(rel.expiresAt)),
          landed: rel.landed.map(one => ({ task: one.task, shaShort: one.sha.slice(0, 7), filesSummary: one.files.map(f => `${f.path} (+${f.added} −${f.deleted})`).join(", ") })),
          obligations: [...rel.obligations],
          nightly: rel.nightly === null ? null : { outcome: rel.nightly.outcome ?? null, shaShort: rel.nightly.sha.slice(0, 7), openMainFailures: rel.openMainFailures },
          githubNightly: [...rel.githubNightly],
          stopAction: rel.carrying && data.canStopRelease === true && data.csrf !== "" ? `${taskHref(task.id)}/stop-carrying` : null },
    reuseRecipeHref: data.repo !== null && data.scope !== null ? `/recipes/from-task?task=${encodeURIComponent(task.id)}` : null,
    auditHref: `${taskHref(data.rootId ?? task.id)}/evidence`,
    agents: agentsCardData(task.id, agentlessRoute(data.dispatch ?? null, data.route) ? null : data.route, data.canEditRoute === true && data.csrf !== ""),
    revision: revisionInApproval || data.revision == null ? null : "problem" in data.revision
      ? { problem: data.revision.problem, kindLabel: "Revision brief", sourceRun: 0, comments: [], lineage: [] }
      : {
          problem: null,
          kindLabel: data.revision.kind === "ci-repair" ? "CI repair" : data.revision.kind === "criterion-repair" ? "Criterion repair" : "Revision feedback",
          sourceRun: data.revision.sourceRun,
          comments: data.revision.comments.map(one => ({ author: one.author, image: one.image == null ? null : { run: one.image.run, artifact: one.image.artifact }, path: one.path, line: one.line, note: one.note })),
          lineage: data.revision.lineage === null ? [] : revisionLineageWords(data.revision.lineage),
        },
    repairChain: data.completion != null ? null : (data.repairChain ?? null),
    form: scopeFormData,
  }, scopeDraft !== undefined || (data.plan !== "requested" && !approvalOpen && !(scope === null && canPlan)), undefined, "scope");
  const canChangeDependencies = data.canChangeDependencies === true && data.csrf !== "";
  if (!dependencyChoiceNeeded && task.state !== "done" && task.state !== "cancelled" && (waitsFor.length > 0 || (canChangeDependencies && candidates.length > 0))) {
    sectionData("waits for", {
      kind: "waits-for",
      taskId: task.id,
      canAct: canChangeDependencies,
      waitsFor: waitsFor.map(one => ({
        id: one.id,
        state: one.untilLanded === true
          ? (one.state === "done" || one.state === null ? "Waiting to land" : `${sentenceCase(one.state)} · waiting to land`)
          : one.state === null ? null : sentenceCase(one.state),
        admitted: one.admitted,
      })),
      candidates: candidates.map(one => ({ id: one.id, title: one.title })),
    }, waitsFor.length > 0, waitsFor.length);
  }
  if (data.holds.length > 0) {
    sectionData("holds", {
      kind: "holds",
      items: data.holds.map(hold => ({
        text: hold.ownerKind === "backoff" && hold.reason.startsWith(STORAGE_HOLD_PREFIX)
          ? `waiting for macOS permission — ${hold.reason.slice(STORAGE_HOLD_PREFIX.length)}`
          : hold.ownerKind === "backoff" && parentOfWaitReason(hold.reason) !== null ? parentWaitWords(parentOfWaitReason(hold.reason)!)
          : `${holdOwnerWords(hold.ownerKind)} — ${hold.reason}`,
        until: hold.until,
      })),
    }, true, data.holds.length);
  }

  const familyRuns = data.family?.runs ?? data.runs.map(run => ({ ...run, taskId: task.id }));
  const versionLabelOf = (taskId: string): string => {
    const index = data.family?.versions.findIndex(one => one.id === taskId) ?? -1;
    return index <= 0 ? "" : ` · revision ${index}`;
  };
  const thread: BrowserTaskThreadItem[] = [];
  const filedBy = data.filer?.name ?? data.coordinator?.label ?? null;
  const rootFiled = data.family?.root.createdAt ?? task.createdAt;
  thread.push({ key: "filed", at: rootFiled, kind: "filed", who: "person", author: filedBy ?? "", title: "Filed the task",
    text: (() => { const goal = data.family?.root.goal ?? scope?.goal ?? null; return goal === null ? null : oneLineOf(goal, 280); })(), link: null, more: null });
  const newestBuilt = familyRuns.filter(run => run.outcome === "built" && run.role !== "planner" && run.role !== "reviewer").sort((a, b) => b.id - a.id)[0];
  const statusCard = data.assignment != null && assignmentOptions !== null ? assignmentCardOf(data.assignment, assignmentOptions) : null;
  // Checking and Reviewing are later parts of the same live build: it keeps Stop and its record, and can't be archived.
  const building = (statusCard?.status.headline === "Building" || statusCard?.status.headline === "Checking" || statusCard?.status.headline === "Reviewing") && liveRun !== undefined && liveRun.role !== "planner" && liveRun.role !== "reviewer";
  const earlierStopped = !building ? []
    : familyRuns.filter(run => run.id < liveRun.id && (run.role === "builder" || run.role === "scout") && run.outcome !== "built" && run.outcome !== "no-change" && run.id !== liveHistoryRunId);
  const foldedAttempts = new Set(earlierStopped.map(run => run.id));
  for (const run of familyRuns) {
    if (foldedAttempts.has(run.id)) continue;
    const live = run.id === liveHistoryRunId || (run.outcome === null && run.id === liveRunId);
    const noun = runNoun(run);
    const href = { label: `${noun[0]!.toUpperCase()}${noun.slice(1)} #${run.id}`, href: `/r/${run.id}` };
    const revision = versionLabelOf(run.taskId);
    if (run.role === "planner") {
      thread.push({ key: `run-${run.id}`, at: run.finishedAt ?? run.startedAt, kind: "plan", who: "agent", author: run.runner,
        title: live ? "Planning" : run.reason === "plan-drafted" ? "Drafted a plan" : `Planning ended · ${run.outcome === null ? "never finished" : run.reason === null ? run.outcome : reasonWords(run.reason)}`,
        text: null, link: href, more: null });
      continue;
    }
    if (live) {
      thread.push({ key: `run-${run.id}`, at: run.startedAt, kind: "progress", who: "agent", author: run.runner,
        title: `${run.role === "reviewer" ? "Reviewing" : run.role === "scout" ? "Investigating" : "Building"}${revision}`,
        text: `${homePhaseWords(run)}.`, link: href, more: null });
      continue;
    }
    const title = run.role === "reviewer" ? "Reviewed the result"
      : run.outcome === "built" ? (run.role === "scout" ? "Report ready" : "Result ready")
      : run.outcome === "no-change" ? "Finished with no change"
      : run.outcome === "parked" ? "Stopped to ask"
      : run.outcome === null ? "Attempt never finished"
      : `${noun[0]!.toUpperCase()}${noun.slice(1)} ${run.outcome}`;
    thread.push({ key: `run-${run.id}`, at: run.finishedAt ?? run.startedAt, kind: "result", who: "agent", author: run.runner,
      title: `${title}${revision}`, text: run.handoff === null ? (run.outcome === "failed" ? failedAttemptSentence(run.reason) : run.reason === null || run.outcome === "built" ? null : reasonWords(run.reason)) : oneLineOf(run.handoff, 600),
      link: href,
      ...(run.finishedAt !== null && (run.role === "builder" || run.role === "scout") ? { proof: { task: run.taskId, run: run.id } } : {}),
      more: previousResultData !== null && run.id === newestBuilt?.id && run.taskId === task.id ? { summary: STATUS_MORE, receipt: previousResultData.receipt } : null });
  }
  const liveAt = liveRun?.startedAt ?? task.updatedAt;
  const hasPlanCard = data.planDocument !== null || (data.plan === "requested" && !(data.dispatch?.code === "planner-source" || data.dispatch?.code === "signed-out"));
  if (hasPlanCard) thread.push({ key: "plan", at: familyRuns.filter(run => run.role === "planner").map(run => run.finishedAt ?? run.startedAt).sort().at(-1) ?? task.updatedAt,
    kind: "plan", who: "agent", author: "", title: data.planDocument !== null ? "Plan written" : data.revision != null && !("problem" in data.revision) ? "Updating the plan" : "Planning", text: null, link: null, more: null });
  if ((data.milestoneProgress?.length ?? 0) > 0) {
    const planned = !approval.approved || data.milestoneProgress!.every(one => one.planned === true);
    const items = planned ? data.milestoneProgress!.map(one => ({ ...one, planned: true as const })) : data.milestoneProgress!;
    thread.push({ key: "progress", at: liveAt, kind: planned ? "plan" : "progress", who: "agent", author: "", title: planned ? "Plan" : "Progress", text: null, link: null, progress: items, more: null });
  }
  if (data.planRevisions != null && data.planRevisions.current != null && (data.planRevisions.pending != null || data.planRevisions.history.length > 0)) {
    const waiting = data.planRevisions.pending ?? null;
    thread.push({ key: "plan-revisions", at: liveAt, kind: "progress", who: "agent", author: "", title: waiting === null ? "Plan changes" : "Recommends a plan change",
      text: waiting === null ? null : oneLineOf(waiting.reason, 280), link: { label: waiting === null ? "See the plan changes" : "Decide on the task page", href: "#plan-revisions" }, more: null });
  }
  if (data.revision != null && !("problem" in data.revision)) {
    const feedback = data.revision;
    thread.push({ key: "revision", at: task.createdAt, kind: "reply", who: "person", author: feedback.comments[0]?.author ?? "You",
      title: feedback.kind === "ci-repair" ? "Asked for a CI repair" : feedback.kind === "criterion-repair" ? "Asked for a repair" : "Asked for changes",
      text: feedback.comments.map(one => `${one.image ? `Screenshot ${one.image.artifact} · result #${one.image.run} — ` : ""}${one.path === null ? "" : `${one.path}${one.line === null ? "" : `:${one.line}`} — `}${one.note.trim()}`).filter(one => one !== "").join("\n") || null,
      link: { label: `From build #${feedback.sourceRun}`, href: `/r/${feedback.sourceRun}` }, more: null });
  }
  for (const decision of data.decisions) {
    if (decision.state === "open" || decision.state === "expired") continue;
    thread.push({ key: `question-${decision.id}`, at: decision.createdAt, kind: "question", who: "agent", author: "", title: "Asked",
      text: decision.question, link: { label: "Question", href: `/d/${decision.id}` }, more: null });
    if (decision.supersededReason !== null) {
      thread.push({ key: `answer-${decision.id}`, at: decision.answeredAt ?? decision.createdAt, kind: "progress", who: "agent", author: "", title: "Closed without an answer",
        text: closedQuestionReason(decision.supersededReason), link: null, more: null });
    } else if (decision.answeredAt !== null) {
      const chosen = decision.options.find(one => one.id === decision.choice)?.label ?? decision.choice;
      thread.push({ key: `answer-${decision.id}`, at: decision.answeredAt, kind: "reply", who: "person", author: decision.answeredBy ?? "You", title: "Answered",
        text: [chosen, decision.note].filter((one): one is string => one !== null && one !== "").join(" — ") || null, link: null, more: null });
    }
  }
  if (openDecisions.length > 0) thread.push({ key: "questions", at: openDecisions.map(one => one.createdAt).sort()[0] ?? task.updatedAt, kind: "question", who: "agent", author: "",
    title: openDecisions.length === 1 ? "Asked you a question" : `Asked you ${openDecisions.length} questions`, text: openDecisions.map(one => oneLineOf(one.question, 280)).join("\n"),
    link: { label: openDecisions.length === 1 ? "Answer it on the task page" : "Answer them on the task page", href: "#task-questions" }, more: null });
  for (const note of data.steering ?? []) {
    thread.push({ key: `steer-${note.id}`, at: note.createdAt, kind: "reply", who: "person", author: note.author, title: "Note to the agent", text: note.note, link: null, more: null });
  }
  thread.sort((a, b) => a.at === b.at ? 0 : a.at < b.at ? -1 : 1);

  const lastRunForAgent = liveRun ?? familyRuns.filter(run => run.role !== "reviewer").sort((a, b) => b.id - a.id)[0];
  const work: BrowserTaskFact[] = [];
  work.push({ label: "Status", parts: [data.movedToRoadmap != null ? movedToRoadmapLabel(data.movedToRoadmap.itemId) : data.archived != null ? "Archived" : data.assignment != null && assignmentOptions !== null ? assignmentCardOf(data.assignment, assignmentOptions).status.headline : status.label] });
  if (data.repo !== null) work.push({ label: "Project", parts: [projectName(data.repo)] });
  // A review starts at the pinned base. Only the result head can say where the work stands now.
  const reviewable = data.assignment?.receipt?.completionKind != null;
  if (data.base != null) work.push({ label: reviewable ? "Review started from" : "Base",
    parts: [baseStandingWords(data.base, reviewable || data.landing?.onBranch === true)] });
  const buildLeg = data.route?.projection?.legs.find(one => one.phase === "build");
  const customAgent = data.chosenAgents?.builder != null || data.route?.legacy != null || (buildLeg != null && buildLeg.chosen !== "recommended");
  work.push({ label: "Agent", ...(customAgent ? { vital: "Agent" } : {}), parts: [lastRunForAgent !== undefined ? `${lastRunForAgent.provider}${lastRunForAgent.model === null ? "" : ` · ${lastRunForAgent.modelChange?.line ?? lastRunForAgent.model}`} on ${lastRunForAgent.runner}`
    : data.chosenAgents?.builder != null ? `${data.chosenAgents.builder.provider} · ${data.chosenAgents.builder.model}`
    : data.route?.legacy != null ? `${data.route.legacy.provider} · ${data.route.legacy.model}` : "The project's default"] });
  if (data.chosenAgents?.reviewer != null) {
    work.push({ label: "Reviewer", vital: "Reviewer", parts: [`${data.chosenAgents.reviewer.provider} · ${data.chosenAgents.reviewer.model}`] });
  }
  if (scope !== null) work.push({ label: "Checks level", parts: [qualityModeTitle(scope.qualityMode ?? "default")] });
  for (const label of ["Builder", "Last attempt", "Queue", "Budget", "Policy", "Strikes"]) {
    const fact = facts.find(one => one.label === label);
    if (fact !== undefined) work.push(fact);
  }
  const links: BrowserTaskFact[] = [];
  if (data.movedToRoadmap != null) {
    links.push({ label: "Roadmap", parts: [{ label: data.movedToRoadmap.itemTitle ? `${data.movedToRoadmap.itemId} · ${data.movedToRoadmap.itemTitle}` : data.movedToRoadmap.itemId, href: `/roadmap/${encodeURIComponent(data.movedToRoadmap.itemId)}` }] });
  }
  if (data.promotedFromRoadmap != null) {
    links.push({ label: "Roadmap", parts: [{ label: data.promotedFromRoadmap.itemTitle ? `${data.promotedFromRoadmap.itemId} · ${data.promotedFromRoadmap.itemTitle}` : data.promotedFromRoadmap.itemId, href: `/roadmap/${encodeURIComponent(data.promotedFromRoadmap.itemId)}` }] });
    if (data.promotedFromRoadmap.earlierTasks.length > 0) {
      links.push({
        label: data.promotedFromRoadmap.earlierTasks.length === 1 ? "Earlier task" : "Earlier tasks",
        parts: data.promotedFromRoadmap.earlierTasks.flatMap((one, index) => [...(index === 0 ? [] : [", "]), { label: one.title, href: taskHref(one.taskId) }]),
      });
    }
  }
  if (data.family != null && data.family.root.id !== task.id) links.push({ label: "Parent", parts: [{ label: data.family.root.title, href: `${taskHref(data.family.root.id)}?version=${encodeURIComponent(data.family.root.id)}` }] });
  const blockers = data.waitsFor ?? [];
  const waitsForWords = data.dispatch?.code === "waiting-dependency" && (data.dispatch.blockerTaskId === null || blockers.some(one => one.id === data.dispatch!.blockerTaskId)) ? taskWaits(blockers) : null;
  // A task it waited for that has finished (and landed, where it waited for that) holds nothing up any more.
  const cleared = (one: (typeof blockers)[number]) => one.state === "done" && one.untilLanded !== true;
  const named = (some: typeof blockers) => some.flatMap((one, index) => [...(index === 0 ? [] : [", "]), one.admitted ? { label: one.title ?? one.id, href: taskHref(one.id) } : one.id]);
  const open = blockers.filter(one => !cleared(one)), past = blockers.filter(cleared);
  // The status line already names what a waiting task waits for; Details keeps the whole list.
  if (open.length > 0) links.push({ label: "Blocked by", ...(waitsForWords === null ? { vital: "Blocked by" } : {}), parts: named(open) });
  if (past.length > 0) links.push({ label: "Waited for", parts: named(past) });
  const laterVersions = (data.family?.versions ?? []).filter((_, index, all) => index > all.findIndex(version => version.id === task.id) && all.findIndex(version => version.id === task.id) >= 0);
  if (laterVersions.length > 0) links.push({ label: "Follow-ups", parts: laterVersions.flatMap((one, index) => [...(index === 0 ? [] : [", "]), { label: one.title, href: `${taskHref(data.family!.root.id)}?version=${encodeURIComponent(one.id)}` }]) });
  const published = facts.find(one => one.label === "Published");
  if (published !== undefined) links.push({ ...published, label: "Pull request", vital: "Pull request" });
  else if (data.pullRequest?.view != null) {
    const pr = data.pullRequest.view;
    const prHref = safePrUrl(pr.prUrl);
    links.push({ label: "Pull request", vital: "Pull request", parts: [prHref === null ? `#${pr.prNumber ?? "?"}` : { label: `#${pr.prNumber ?? "?"}`, href: prHref }, ` · ${pr.label}`] });
  }
  const review: BrowserTaskFact[] = [];
  const approvedScope = facts.find(one => one.label === "Approved plan" || one.label === "Plan");
  if (approvedScope !== undefined) review.push({ ...approvedScope, label: approvedScope.label === "Approved plan" ? "Approvals" : "Plan" });
  review.push({ label: "Who reviews", parts: [facts.find(one => one.label === "Approval rules")?.parts[0] as string | undefined ?? "Any approver in this project"] });
  review.push({ label: "Publishes as", parts: [publishesAs] });
  if (data.resultRecord != null) review.push({ label: "Result record", parts: [data.resultRecord] });
  const about: BrowserTaskFact[] = [];
  const filedFact = facts.find(one => one.label === "Filed by");
  about.push(filedFact ?? { label: "Filed by", parts: [filedBy ?? (data.origin != null ? "An automation" : data.filedVia == null ? "Not recorded" : `via ${data.filedVia}`)] });
  if (data.origin != null) about.push({ label: "From", parts: originParts(data.origin) });
  about.push({ label: "Filed", parts: [{ at: rootFiled }] });
  about.push({ label: "Updated", parts: [{ at: task.updatedAt }] });
  // Prefer the current attempt. If it reported nothing, keep earlier costs in view.
  const hasUsage = (run: Run) => shownRunCostUsd(run) !== null || run.tokensIn != null || run.tokensOut != null;
  const usage = thisAttempt && hasUsage(thisAttempt) ? "This attempt" : data.runs.some(hasUsage) ? "Task total" : null;
  for (const label of ["Audit", "This attempt", "Task total"]) {
    const fact = facts.find(one => one.label === label);
    if (fact !== undefined) about.push({ ...fact, ...(label === usage ? { vital: "Usage" } : {}), label: label === "Audit" ? "Audit" : label === "This attempt" ? "Usage, this attempt" : "Usage, all attempts" });
  }
  const details: BrowserTaskDetailGroup[] = [
    { title: "Work", facts: work },
    { title: "Links", facts: links },
    { title: "Review", facts: review },
    { title: "About", facts: about },
  ];
  const MANAGE = new Set(["steering", "waits-for", "holds"]);
  const finished = task.state === "done" || task.state === "cancelled";
  const failedCard = statusCard?.status.headline === "Failed";
  const bareSelfLink = (href: string): boolean => {
    if (href.includes("#")) return false;
    const [path, query = ""] = href.split("?");
    const version = new URLSearchParams(query).get("version");
    return [data.assignment?.rootId, data.rootId, task.id].some(id => id != null && path === `/t/${encodeURIComponent(id)}`) && (version === null || version === task.id);
  };
  const rebuild = data.csrf !== "" && data.assignment?.primaryAction?.code === "retry-task" && data.assignment.need != null && "key" in data.assignment.need && data.assignment.need.key === "rebuild"
    ? { action: `${taskHref(data.assignment.rootId)}/requeue`, pins: data.retryPins ?? null } : null;
  const retry = failedCard && task.state === "failed" && !data.claimed && !stopControlsActive && data.csrf !== ""
    ? { action: `${taskHref(task.id)}/requeue`, pins: data.retryPins ?? null, ...(data.failure == null ? {} : { note: retryNoteOf(data.failure.suggestion) }) } : null;
  const runChecks = data.runChecks ?? null;
  const resultPageOf = (href: string | null): string | null => href === null ? null : taskLinkFromLegacy(href) ?? href;
  const inPlaceChecks = (card: AssignmentCard): AssignmentCard => {
    const cardStatus = data.demo === true ? demoChecksOf(card.status) : card.status;
    return {
      ...card,
      status: {
        ...cardStatus,
        details: cardStatus.details.map(one =>
          one.action?.href?.endsWith("#follow-ups") === true
            ? { ...one, action: runChecks === null ? null : { label: one.action.label, href: runChecks.action } }
            : { ...one, href: resultPageOf(one.href), action: one.action === null ? null : { ...one.action, href: resultPageOf(one.action.href) } }),
      },
    };
  };
  const steps = building ? buildProgressOf(data.milestoneProgress ?? null) : null;
  const progress = steps === null ? null : {
    line: steps.line,
    stuck: steps.stuck === null ? null : { ...steps.stuck, action: data.csrf === "" ? null : { label: "Send the agent a note", href: "#steering" } },
  };
  const stop = building && data.control?.kind === "stop" && data.control.run === liveRun!.id && data.csrf !== ""
    ? { action: `${taskHref(task.id)}/stop`, run: data.control.run } : null;
  const pause = stop !== null && data.livePause?.run === stop.run
    ? { action: `${taskHref(task.id)}/pause`, run: stop.run, state: data.livePause.state, requests: [`web-${randomUUID()}`, `web-${randomUUID()}`, `web-${randomUUID()}`] as [string, string, string],
        until: data.livePause.until ?? null, limitMs: data.livePause.limitMs ?? null } : null;
  const record = building ? { label: `Build #${liveRun!.id} record`, href: `/r/${liveRun!.id}` } : null;
  const earlier = earlierStopped.length === 0 ? null : {
    summary: earlierAttemptsWords(earlierStopped.length),
    attempts: [...earlierStopped].sort((a, b) => a.id - b.id).map(run => ({
      label: `${runNoun(run)[0]!.toUpperCase()}${runNoun(run).slice(1)} #${run.id}`,
      href: `/r/${run.id}`,
      text: run.outcome === null ? "Never finished." : run.outcome === "failed" ? failedAttemptSentence(run.reason) : run.reason === null ? null : (words => `${words.charAt(0).toUpperCase()}${words.slice(1)}.`)(reasonWords(run.reason)),
    })),
  };
  const sectionIds = new Set(sectionParts.map(one => one.id));
  const rootOf = data.rootId ?? task.id;
  const more: BrowserTaskMore[] = [
    ...(runChecks !== null && data.csrf !== "" ? [{ group: "work" as const, label: "Run checks", kind: "post" as const, action: runChecks.action, fields: { level: runChecks.level, return: runChecks.returnTo } }] : []),
    ...(sectionIds.has("scope") && data.csrf !== "" ? [{ group: "work" as const, label: approval.approved || finished ? "Plan and agents" : "Edit plan", kind: "goto" as const, tab: "plan" as const, target: "scope" }] : []),
    ...(sectionIds.has("waits-for") ? [{ group: "work" as const, label: "Dependencies", kind: "goto" as const, tab: "plan" as const, target: "waits-for" }] : []),
    ...(sectionIds.has("holds") ? [{ group: "work" as const, label: "Holds", kind: "goto" as const, tab: "plan" as const, target: "holds" }] : []),
    ...(data.csrf !== "" ? [{ group: "work" as const, label: "Task options", kind: "goto" as const, tab: "plan" as const, target: "task-diagnostics" }] : []),
    ...(data.canPutAway === true && data.csrf !== "" && !parked && !building ? [
      { group: "work" as const, label: "Move to Roadmap…", kind: "move-to-roadmap" as const },
      { group: "work" as const, label: "Archive", kind: "post" as const, action: `${taskHref(task.id)}/archive`, fields: { return: taskHref(task.id) } },
    ] : []),
    { group: "share", label: "Copy link", kind: "copy" },
    ...(canCancel ? [{ group: "danger" as const, label: "Cancel task", kind: "goto" as const, tab: "plan" as const, target: "cancel-task" }] : []),
  ];
  const plannerRun = familyRuns.filter(run => run.role === "planner" && run.outcome !== null).sort((a, b) => b.id - a.id)[0];
  const sheetShown = scope === null ? null : sheetInput ?? {
    surface: "task" as const, action: "", csrf: "", nonce: "", digest: scope.digest, returnTo: null, scope, summary: data.approvalSummary ?? null, decision: data.approvalDecision ?? null,
    planDocument: data.planDocument ?? null, planContract: data.planContract ?? null, planCommittee: data.planCommittee ?? null,
    revision: data.revision == null || "problem" in data.revision ? null : data.revision,
    revisionSourceHref: data.revision == null || "problem" in data.revision ? "" : `/r/${data.revision.sourceRun}`,
    repairChain: data.repairChain ?? null, route: data.route, coordinator: data.coordinator ?? null, origin: data.origin ?? null,
    deliverable: data.deliverable ?? "branch", releaseCiRunning: data.releaseCiRunning === true, editHref: "#scope", notNowHref: "/", sticky: false,
    earlier: { active: data.assignment?.earlierActive ?? 0, running: data.assignment?.earlierRunning ?? 0 }, edit: null,
  };
  const sheetParts = sheetShown === null ? null : approvalSheetPartsData(sheetShown);
  const approvalWaitsHere = !parked && sheetInput !== null && !dependencyChoiceNeeded && data.csrf !== "";
  const planUpdating = data.planDocument === null && data.plan === "requested" && data.revision != null && !("problem" in data.revision) && hasPlanCard;
  const docEditorData: BrowserPlanDocEditor | null = data.planDocument === null || data.csrf === "" || data.documentHash == null || approval.approved
    ? null : { action: `${taskHref(task.id)}/plan-edit`, sawPlan: data.documentHash, document: data.planDocument };
  const planCardData: NonNullable<BrowserTaskView["plan"]>["card"] =
    data.planDocument === null
      ? data.plan === "requested" && !(data.dispatch?.code === "planner-source" || data.dispatch?.code === "signed-out")
        ? data.revision != null && !("problem" in data.revision)
          ? { kind: "updating" }
          : { kind: "requested", planAuto: Boolean(data.planAuto), running: data.dispatch?.code === "running" }
        : null
      : {
          kind: "execution",
          approved: approval.approved,
          milestoneCount: planMilestoneCount,
          standing: planStanding,
          document: displayedPlanDocument ?? data.planDocument,
          parsed: displayedPlan !== null && displayedPlan.ok ? displayedPlan.document : null,
          contract: approval.approved || sheetStatesContract ? null : (data.planContract ?? null),
        };
  const planView: BrowserTaskView["plan"] = scope === null
    ? (!hasPlanCard ? null : { lead: null, by: null, at: null, card: planCardData, sheet: null, docEditor: null, planning: data.plan === "requested", updating: planUpdating, key: "card" })
    : {
        lead: oneLineOf(sheetParts!.sheetLead, 160),
        by: plannerRun === undefined ? null : plannerRun.modelChange?.line ?? agentNameWords(plannerRun.provider, plannerRun.model),
        at: plannerRun?.finishedAt ?? scope.proposedAt ?? null,
        planning: planUpdating,
        updating: planUpdating,
        key: `${planUpdating ? "updating:" : planCardData?.kind === "requested" ? `requested:${Boolean(data.planAuto)}:` : ""}${approvalWaitsHere ? "editor" : `sheet:${scope.digest}`}`,
        card: data.planDocument === null ? planCardData : null,
        sheet: approvalWaitsHere ? null : sheetParts!.sheetData,
        docEditor: docEditorData,
      };
  const approvalView: BrowserTaskApproval | null = parked || dependencyChoiceNeeded || scope === null || approval.approved || task.state === "cancelled" || data.plan === "requested"
    ? null
    : data.planUnavailable
      ? { key: "plan-unavailable", kind: "plan-unavailable", leads: approvalLeads, problem: PLAN_UNAVAILABLE,
          retry: data.plan === "drafted" && task.state === "queued" && !data.claimed && !data.coordinator && data.csrf && data.planSource
            ? { action: `${taskHref(task.id)}/plan`, source: data.planSource } : null }
    : data.revision != null && "problem" in data.revision
      ? { key: `rev-problem:${data.revision.problem}`, kind: "revision-problem", leads: approvalLeads, problem: data.revision.problem }
    : scope.profileState === "unresolved"
      ? { key: `unresolved:${scope.unresolvedReason ?? ""}`, kind: "unresolved-profile", leads: approvalLeads, note: profileWordsPlain(scope), editHref: "#scope" }
    : !consentDoor.open
      ? { key: `closed:${consentDoor.road}:${consentDoor.title}`, kind: "consent-closed", leads: approvalLeads, title: consentDoor.title, why: consentDoor.why, href: `${taskHref(task.id)}#${consentDoor.road === "agents" ? "agents" : "scope"}`, actionLabel: consentDoor.road === "agents" ? "change the agents →" : "edit the plan →" }
    : sheetInput !== null && sheetParts !== null
      ? { key: `sheet:${sheetInput.digest}`, kind: "sheet", leads: approvalLeads, sheet: sheetParts.sheetData,
        ...(data.approvalDecision == null ? {} : { decision: data.approvalDecision }) }
    : null;
  const ledgerData = planRevisionLedgerData(data.planRevisions, task.id, data.csrf);
  const prData: BrowserTaskPullRequest | null = pullRequestHidden || data.pullRequest == null ? null : {
    taskId: data.pullRequest.taskId,
    offer: data.pullRequest.view === null && data.pullRequest.offer !== null && data.csrf !== "" ? { digest: data.pullRequest.offer.digest, runId: data.pullRequest.offer.runId } : null,
    view: data.pullRequest.view === null ? null : {
      runId: data.pullRequest.view.runId,
      state: data.pullRequest.view.state,
      tone: data.pullRequest.view.state === "ready" || data.pullRequest.view.state === "merged" ? "ok" : data.pullRequest.view.state === "failing" || data.pullRequest.view.state === "failed" ? "problem" : "waiting",
      label: data.pullRequest.view.label,
      prNumber: data.pullRequest.view.prNumber,
      prHref: safePrUrl(data.pullRequest.view.prUrl),
      detail: data.pullRequest.view.detail,
      revisionHref: data.pullRequest.view.revisionTask !== null && data.pullRequest.view.state === "failing" ? taskHref(data.pullRequest.view.revisionTask) : null,
      mergeCommitShort: data.pullRequest.view.mergeCommit === null ? null : data.pullRequest.view.mergeCommit.slice(0, 12),
      targetBranch: data.pullRequest.target ?? "the base branch",
      canMerge: data.pullRequest.view.canMerge && data.csrf !== "" && data.pullRequest.view.prNumber !== null,
      mergeMethod: data.pullRequest.view.mergeMethod,
      needsAnyway: data.pullRequest.view.fullCheck !== null,
    },
  };
  const landingData: BrowserTaskLanding | null = data.landing == null ? null : {
    taskId: data.landing.taskId,
    landed: data.landing.landed,
    canLand: data.landing.canLand && data.csrf !== "",
    canUndo: data.landing.canUndo && data.csrf !== "",
    onBranch: data.landing.onBranch === true,
    behind: data.landing.canLand && data.csrf !== "" ? data.landing.behind ?? null : null,
    kept: data.landing.landed === null && data.landing.kept != null ? {
      commitShort: data.landing.kept.commit.slice(0, 7),
      branch: data.landing.kept.branch,
      command: data.landing.kept.command,
      words: data.landing.kept.words,
    } : null,
  };
  const leadBlocks: BrowserTaskLeadBlock[] = [];
  if (data.historyData != null) leadBlocks.push({ key: "history", history: data.historyData });
  // One Stop (and Pause) per page. Its home is the control card (#task-control: the stop's redirect, the chat's live
  // fragment); the Building card carries it instead only beside its milestone progress, and the control card then keeps
  // only its details.
  const stopOnBuilding = stop !== null && progress !== null;
  const effectiveControl = taskControlData(data.control ?? { kind: "none" }, task.id, "task", false, stopOnBuilding, data.livePause ?? null);
  if (effectiveControl.control.kind !== "none") leadBlocks.push({ key: "control", control: effectiveControl });
  if (data.problem !== null && data.scopeDraft === undefined) leadBlocks.push({ key: "problem", text: data.problem });
  if (openDecisions.length > 0) leadBlocks.push({ key: "questions", cards: openDecisions.map(one => decisionCardData({ ...one, taskId: task.id, repo: data.repo }, data.now, false, null, degraded, familyRuns.find(run => run.id === one.run)?.provider ?? null)) });
  if (data.leadAnswers !== undefined && data.leadAnswers.length > 0) leadBlocks.push({ key: "lead-answers", csrf: data.csrf, cards: data.leadAnswers });
  if (ledgerData !== null) leadBlocks.push({ key: "plan-revisions", ledger: ledgerData });
  if (data.routeChange != null) leadBlocks.push({ key: "route-change", text: data.routeChange });
  if (data.fastGrown != null && data.csrf !== "") leadBlocks.push({ key: "fast-grown", text: data.fastGrown, action: `${taskHref(task.id)}/keep-grown` });
  if (prData !== null) leadBlocks.push({ key: "pull-request", pr: prData });
  if (landingData !== null) leadBlocks.push({ key: landingData.onBranch ? "landed" : "landing", landing: landingData });
  if (needsScopeActive) leadBlocks.push({ key: "needs-scope", coordinatorLabel: data.coordinator?.label ?? null });
  if (data.mirror != null) {
    const mirror = data.mirror;
    const mirrorState = task.state === "done" && mirror.remoteState !== "open" ? "completed here; closed on the tracker"
      : mirror.remoteState === "open" ? (mirror.dispatchOk ? "open on the tracker" : "seen open again — reopen below to resume")
      : mirror.remoteState === "closed" ? "closed on the tracker"
      : "gone from the tracker";
    const reopenable = mirror.remoteState === "open" && !mirror.dispatchOk && mirror.closeGeneration !== null &&
      mirror.syncGeneration > mirror.closeGeneration && ["cancelled", "failed", "queued"].includes(task.state) && data.csrf !== "";
    leadBlocks.push({
      key: "mirror",
      linkHref: mirror.backend === "github-issues" ? `https://github.com/${mirror.remoteRepo}/issues/${mirror.remoteId}` : null,
      label: `${mirror.remoteRepo}#${mirror.remoteId}`,
      stateText: mirrorState,
      reopenAction: reopenable ? `${taskHref(task.id)}/reopen` : null,
    });
  }
  if (liveRunId !== null && liveRun !== undefined && (data.degraded !== undefined || data.peekable === true)) {
    leadBlocks.push({
      key: "attempt",
      instance: String(liveRunId),
      runId: liveRun.id,
      runner: liveRun.runner ?? "",
      startedAt: liveRun.startedAt,
      minutes: Math.max(0, Math.round((data.now.getTime() - new Date(liveRun.startedAt).getTime()) / 60_000)),
      degradedText: data.degraded === undefined ? null : data.degraded === "sensitive" ? "This page carries a password ceremony, so the live view stays on the build page" : "The live view is on the build page",
      peekable: data.degraded === undefined && data.peekable === true,
    });
  }
  const dispatchMatrix = (matrix: readonly CriterionMatrixRow[], links: EvidenceLinkMap, verdict: ProofVerdict | null): BrowserResultChecksView["matrix"] => {
    const checkKinds: Record<"check" | "changed-path" | "screenshot" | "manual-review", string> = { check: "Checks", "changed-path": "Changed files", screenshot: "Screenshots", "manual-review": "You check" };
    return matrix.map(row => {
      const state = row.state;
      const awaitingAssessment = row.assessment?.evidenceState === "pass" && row.review === null;
      const confirmed = row.assessment !== undefined && state === "pass";
      const label = requirementWordOf(row, verdict);
      const badgeClass = label === "Met" ? "badge-done" : label === "You check" ? "badge-manual-review" : "badge-note";
      const detailLines = row.detail.filter(line => !(row.assessment && row.review && line === `${row.review.author} ${row.review.judgement === "contradicts" ? "contradicts" : "needs more evidence for"} criterion "${row.id}": ${row.review.note}`) && !(state === "manual-review" && /^criterion "[^"\n]+" requires manual-review evidence — an operator must accept it before this can verify$/.test(line)));
      const review = row.review;
      const coverage = row.coverage;
      const answered = row.answered ?? [];
      return {
        id: row.id, statement: row.statement, state, label, badgeClass, awaitingAssessment, confirmed, upheldOnly: review?.judgement === "upholds" && !confirmed, detail: detailLines,
        review: review === null ? null : { judgement: review.judgement, note: review.note, author: review.author },
        coverage: coverage === undefined ? null : { state: coverage.state, gaps: [...coverage.gaps], ...(coverage.priorSupport === undefined ? {} : { priorSupport: coverage.priorSupport }), words: coverageStateWords(coverage), ...(coverage.assets === undefined ? {} : { assets: coverage.assets }) },
        requiredLabels: row.requiredEvidence.map(kind => checkKinds[kind]).join(", ") || "Nothing named",
        answered: Object.entries(checkKinds).flatMap(([kind, kindLabel]) => {
          const refs = answered.filter(one => one.kind === kind);
          if (refs.length === 0) return [];
          return [{ kindLabel, refs: refs.map(ref => ({ ref: ref.ref, anchor: null, artifactId: links.get(`${ref.kind}:${ref.ref}`) ?? (ref.kind === "changed-path" ? links.get("changed-path:*") : undefined) ?? null })) }];
        }),
      };
    });
  };
  const dispatchData = ((): Extract<BrowserTaskSectionContent, { kind: "task-diagnostics" }>["dispatch"] => {
    if (data.dispatch?.action === "approve-scope" && (data.nonce ?? "") !== "" && task.state !== "cancelled") return null;
    const workToken = resultStatus?.token ?? data.dispatch?.code ?? "unknown";
    const headline = status.label;
    const makeBox = (
      tone: "ok" | "problem", title: string, code: string, detailText: string,
      extra: Partial<Extract<NonNullable<Extract<BrowserTaskSectionContent, { kind: "task-diagnostics" }>["dispatch"]>, { kind: "box" }>> = {},
    ): Extract<BrowserTaskSectionContent, { kind: "task-diagnostics" }>["dispatch"] => ({
      kind: "box", tone, isFailedClass: tone === "problem" && !inReview && headline === "Failed", title: inReview ? "Recorded checks" : title, code, workToken,
      prefixRunLink: null, detailText, strongBlockerTitle: null, automaticRecoveryBadge: false, detailSuffix: "", runningLink: null, actionLink: null,
      repairDependency: null, recoveryStartWorker: null, recoveryLink: null, reviewRetry: null, reviewLink: null, acceptProof: null, proofDetails: null,
      ...extra,
    });
    if (task.state !== "done") {
      const diagnosis = data.dispatch ?? null;
      if (diagnosis === null) return makeBox("problem", "Can't tell yet", "unknown", "Reload this task to see whether it can start.");
      if (diagnosis.code === "running" && liveRun !== undefined) {
        return makeBox("ok", diagnosis.summary, diagnosis.code, "", { runningLink: { runner: liveRun.runner ?? "", runId: liveRun.id } });
      }
      const blocker = diagnosis.blockerTaskId === null ? null : (data.waitsFor ?? []).find(one => one.id === diagnosis.blockerTaskId) ?? null;
      const actionLink = (() => {
        switch (diagnosis.action) {
          case "write-scope": return { prefix: " ", label: "Write the plan", href: "#scope", suffix: " or use plan first." };
          case "select-agent": return { prefix: " ", label: "Choose an available provider and model", href: "#scope", suffix: "." };
          case "approve-scope": return { prefix: " ", label: "Review the plan and approve it", href: "#approve", suffix: "." };
          case "answer-decision": return { prefix: " ", label: "Answer the waiting question", href: "#decisions", suffix: "." };
          case "unhold": return { prefix: " ", label: diagnosis.code === "storage-blocked" || diagnosis.code === "launch-blocked" ? "Try again" : "Remove hold", href: "#holds", suffix: diagnosis.code === "storage-blocked" ? " once it's allowed." : diagnosis.code === "launch-blocked" ? "." : " when it can continue." };
          case "repair-capability": return { prefix: " ", label: "Repair the requirement", href: "/caps", suffix: "." };
          case "repair-dependency": return blocker?.admitted === true ? { prefix: " ", label: "Review that task", href: taskHref(blocker.id), suffix: "." } : null;
          default: return null;
        }
      })();
      const repairDependency = diagnosis.action === "repair-dependency" && blocker?.admitted && canChangeDependencies ? {
        endpoint: `${taskHref(task.id)}/repair-dependency`,
        blockerId: blocker.id,
        canRetry: blocker.admitted && blocker.state === "failed",
        replacements: (data.waitCandidates ?? []).filter(one => !(data.waitsFor ?? []).some(w => w.id === one.id)).map(one => ({ id: one.id, title: one.title })),
      } : null;
      const recoveryStartWorker = !stopControlsActive && diagnosis.action === "start-worker" ? {
        label: dispatchActionLabel(diagnosis), firstConnection: diagnosis.code === "no-worker-registered", command: START_BUILDER_COMMAND, href: startBuilderHref(task.id),
      } : null;
      const recoveryHref = !stopControlsActive && diagnosis.action !== null && diagnosis.action !== "repair-dependency" && diagnosis.action !== "start-worker" && diagnosis.action !== "retry-task"
        ? taskRecoveryHref(task.id, diagnosis) : null;
      const recoveryLink = recoveryHref === null ? null : { label: dispatchActionLabel(diagnosis), href: recoveryHref };
      const positive = diagnosis.code === "ready";
      const dStatus = positive ? "ready" : diagnosis.code === "running" || diagnosis.code === "waiting-dependency" ? "waiting" : "blocked";
      const repairing = diagnosis.action === "repair-dependency" && blocker !== null;
      return makeBox(positive ? "ok" : "problem", repairDependency ? "Choose what happens next" : diagnosis.summary, dStatus,
        repairing ? (blocker?.admitted === true ? "" : "This task is waiting for other work that did not finish.") : diagnosis.detail, {
          ...(repairing && blocker?.admitted === true ? { strongBlockerTitle: blocker.title ?? blocker.id, detailSuffix: `, but that task was ${blocker.state ?? "stopped"}.` } : {}),
          actionLink, repairDependency, recoveryStartWorker, recoveryLink,
        });
    }
    const proof = data.completion ?? null;
    if (proof === null || resultStatus === null) {
      return makeBox("problem", "Marked done without a build record", "no-build-record", "The task is done, but no finished attempt is recorded, so there is nothing to verify.");
    }
    if (data.assignment?.receipt?.runId === proof.runId) {
      const acc = data.assignment.receipt.proofAcceptance;
      const cov = semanticCoverage(proof.proofMatrix, proof.qualityMode ?? "default");
      return {
        kind: "assigned-assessment",
        runId: proof.runId,
        accepted: acc === null ? null : { approver: acc.approver, note: acc.note },
        reasons: [...new Set(proof.proofReasons.map(plainReasonWords))],
        matrix: dispatchMatrix(proof.proofMatrix, proof.proofMatrixLinks, proof.proofVerdict),
        semanticCoverage: !proof.proofMatrix.some(r => r.review != null || r.assessment !== undefined) ? null : {
          satisfied: cov.satisfied === true ? "satisfied" : cov.satisfied === null ? "unsettled" : "unsatisfied",
          policy: cov.policy, upheldCount: cov.upheld.length, total: cov.total,
        },
      };
    }
    const reviewRetry = proof.reviewRetry != null && proof.reviewRetry.state !== "unrequested" ? {
      state: proof.reviewRetry.state,
      attempts: proof.reviewRetry.attempts.map(one => ({ attempt: one.attempt, outcome: one.outcome, runId: one.runId, reason: one.reason })),
    } : null;
    if (proof.outcome === "no-change") {
      const missing = [proof.hasHandoff ? null : "agent handoff", proof.hasTerminalDiff ? null : "terminal diff"].filter((o): o is string => o !== null);
      return makeBox(missing.length > 0 ? "problem" : "ok", resultStatus.label, resultStatus.token,
        missing.length > 0 ? ` concluded no change was needed, but its ${missing.join(" and ")} is missing.` : " concluded no change was needed; its handoff and machine-captured diff are on record.",
        { prefixRunLink: proof.runId, reviewRetry });
    }
    const accepted = proof.proofAccepted;
    const humanReview = manualReviewOnly({ verdict: proof.proofVerdict ?? "", reasons: proof.proofReasons, matrix: proof.proofMatrix });
    const conflict = reviewConflict(proof.proofMatrix, proof.machineVerdict, proof.proofVerdict);
    const cov = proof.proofMatrix.some(r => r.review != null || r.assessment !== undefined) ? semanticCoverage(proof.proofMatrix, proof.qualityMode ?? "default") : null;
    const proofDetails = proof.proofMatrix.length === 0 && !conflict && proof.repairChain == null ? null : {
      summary: proof.proofMatrix.length === 0 ? "Verification details" : `${proof.proofMatrix.length} requirement${proof.proofMatrix.length === 1 ? "" : "s"} · View details`,
      matrix: dispatchMatrix(proof.proofMatrix, proof.proofMatrixLinks, proof.proofVerdict),
      runId: proof.runId,
      semanticCoverage: cov === null ? null : { satisfied: cov.satisfied === true ? ("satisfied" as const) : cov.satisfied === null ? ("unsettled" as const) : ("unsatisfied" as const), policy: cov.policy, upheldCount: cov.upheld.length, total: cov.total },
      reviewConflict: conflict,
      repairChain: proof.repairChain ?? null,
    };
    const pubWords = (data.publication == null ? "" : ` ${receiptPublicationWords(publicationFactsOf(data.publication))}`)
      + (proof.receipt === null ? "" : ` ${evidenceShortenedWords(proof.receipt.facts.evidenceHealth)}`).replace(/ $/, "");
    if (resultStatus.token === "evidence-damaged") {
      return makeBox("problem", resultStatus.label, "evidence-damaged", ` finished. ${resultStatus.detail}${pubWords}`, {
        prefixRunLink: proof.runId, reviewRetry, proofDetails, reviewLink: { label: "Review what doesn't match", href: `/r/${proof.runId}` },
      });
    }
    if (proof.proofVerdict === "verified" && !accepted && !(proof.receipt?.checks !== undefined && ["ready-to-review", "pr-opened", "merge-observed", "pr-closed"].includes(resultStatus.token))) {
      return makeBox(resultStatus.tone === "problem" ? "problem" : "ok", resultStatus.label, resultStatus.token, ` finished. ${resultStatus.detail}${pubWords}`, {
        prefixRunLink: proof.runId, reviewRetry, proofDetails,
      });
    }
    if (proof.proofVerdict === "verified" && !accepted) {
      const recovered = verificationRecovered(proof.proofReasons);
      return makeBox("ok", resultStatus.label, dispatchStatusToken("verified"),
        recovered ? " finished. " : ` finished as ${proof.outcome ?? "terminal"}, and the repository's approved verification command passed against it.${pubWords}`,
        { prefixRunLink: proof.runId, automaticRecoveryBadge: recovered, detailSuffix: recovered ? pubWords : "", reviewRetry, proofDetails });
    }
    if (proof.proofVerdict === "attested" && !accepted) {
      return makeBox("ok", resultStatus.label, dispatchStatusToken("attested"),
        ` finished as ${proof.outcome ?? "terminal"}. No independent project check ran: the checks listed are the agent's own report, and each item below is labeled by source.${pubWords}`,
        { prefixRunLink: proof.runId, reviewRetry, proofDetails });
    }
    const machineToken = proof.proofVerdict === "refuted" ? dispatchStatusToken("refuted") : dispatchStatusToken("short");
    return makeBox(accepted ? "ok" : "problem", resultStatus.label, machineToken,
      ` finished. ${verificationExplanation(proof.proofVerdict, proof.proofReasons)}${accepted ? " An approver accepted it by hand; that acceptance leaves the machine's verdict above unchanged." : ""}${pubWords}`, {
        prefixRunLink: proof.runId, reviewRetry, proofDetails,
        reviewLink: { label: accepted ? "Review the recorded exception" : (resultStatus.action?.label ?? "Review evidence"), href: reviewHref(task.id) },
        acceptProof: !accepted && data.csrf !== "" ? { action: `${taskHref(task.id)}/accept-proof`, run: proof.runId, humanReview } : null,
      });
  })();
  const primaryActData = stopControlsActive || cardRetries ? null
    : planAgainPins !== null && data.planStopped != null && !data.claimed && data.csrf !== ""
      ? { verb: "plan", label: "Plan again", hidden: { incident: String(data.planStopped.incident), source: planAgainPins.source }, why: "The planner tries again. Nothing builds until you approve the plan.", whyClass: "plan" }
    : stalled && !data.claimed && data.planStopped == null
      ? { verb: "requeue", label: "Retry, keeping the branch and workspace", hidden: data.retryPins == null ? {} : { run: String(data.retryPins.run), digest: data.retryPins.digest }, why: "Clears the repeated failures and queues the task again. The branch and workspace are kept.", whyClass: "retry" }
    : canPlan
      ? { verb: "plan", label: "plan first", hidden: data.planSource == null ? {} : { source: data.planSource }, why: "plan first sends an agent to read the project, ask you questions and propose a plan. Nothing builds until you approve it.", whyClass: "plan" }
    : data.plan === "requested" ? null
    : task.state === "queued" && !data.claimed && (data.position?.position ?? 1) > 1
      ? { verb: "next", label: "build this next", hidden: {}, why: "moves it to the front of its queue: the next free builder takes it first. It still needs approval.", whyClass: "next" }
    : null;
  const provenanceText = data.coordinator != null
    ? `filed by ${data.coordinator.label}${data.coordinator.filedAgo === null ? "" : ` ${data.coordinator.filedAgo}`}`
    : data.origin != null ? originWords(data.origin)
    : data.filedVia != null ? `filed via ${data.filedVia}` : null;
  const diagnosticsSection: BrowserTaskSection = {
    id: "task-diagnostics",
    title: "Task options",
    open: optionsOpen,
    count: null,
    content: {
      kind: "task-diagnostics",
      identity: {
        taskId: task.id,
        executionTitle: data.rootTitle !== undefined && data.rootTitle !== task.title ? task.title : null,
        repoName: data.repo === null ? null : projectName(data.repo),
        provenance: provenanceText,
        isReport: data.deliverable === "report",
      },
      dispatch: dispatchData,
      actsBar: {
        taskId: task.id,
        primary: primaryActData,
        approvalTakesPrimary: approvalOpen,
        backToFilingOrder: task.state === "queued" && (data.position?.position ?? 2) === 1 && task.priority > 0,
        showHold,
        unholdLabel: data.csrf === "" ? null
          : data.holds.some(h => h.ownerKind === "operator") ? "Remove hold"
          : data.holds.some(h => h.ownerKind === "backoff" && (h.ownerId === `storage:${h.taskRef}` || (h.ownerId === `launch:${h.taskRef}` && h.until === null))) ? "Try again"
          // A follow-up waiting for its parent to land (follow-up-parent.ts): a person may start it now.
          : data.holds.some(h => h.ownerKind === "backoff" && h.ownerId === `${PARENT_WAIT_OWNER}${h.taskRef}`) ? "Start now" : null,
        claimedNote: data.claimed && !stopControlsActive ? { stalled } : null,
      },
    },
  };
  return {
    kind: "task",
    id: task.id,
    title: data.rootTitle ?? task.title,
    project: data.repo === null ? null : projectName(data.repo),
    scout: data.deliverable === "report",
    tabs: data.csrf === "" ? [] : [
      { label: "Overview", href: taskHref(data.rootId ?? task.id), active: true },
      { label: "Ask", href: taskChatHref(data.rootId ?? task.id), active: false },
    ],
    ...(waitsForWords === null ? {} : { waitsFor: waitsForWords }),
    version: data.versionLabel == null ? null : { label: data.versionLabel, current: { label: "Current work", href: taskHref(data.rootId ?? task.id) } },
    archived: data.archived == null ? null : { words: archivedWords(data.archived), at: data.archived.at,
      restore: data.canPutAway === true && data.csrf !== "" ? { action: `${taskHref(task.id)}/restore`, returnTo: taskHref(task.id) } : null },
    ...(data.movedToRoadmap == null ? {} : {
      movedToRoadmap: {
        itemId: data.movedToRoadmap.itemId,
        itemTitle: data.movedToRoadmap.itemTitle,
        itemHref: `/roadmap/${encodeURIComponent(data.movedToRoadmap.itemId)}`,
        label: movedToRoadmapLabel(data.movedToRoadmap.itemId),
        words: movedToRoadmapWords({ roadmapItemId: data.movedToRoadmap.itemId, by: data.movedToRoadmap.by, reason: data.movedToRoadmap.reason }),
        at: data.movedToRoadmap.at,
        restore: data.canPutAway === true && data.csrf !== "" ? { action: `${taskHref(task.id)}/restore`, returnTo: taskHref(task.id) } : null,
      },
    }),
    ...(data.canPutAway === true && data.csrf !== "" && !parked && !building ? {
      moveToRoadmap: { taskId: rootOf, title: data.rootTitle ?? task.title, repo: data.repo },
    } : {}),
    ...(data.promotedFromRoadmap == null ? {} : {
      promotedFromRoadmap: {
        itemId: data.promotedFromRoadmap.itemId,
        itemTitle: data.promotedFromRoadmap.itemTitle,
        itemHref: `/roadmap/${encodeURIComponent(data.promotedFromRoadmap.itemId)}`,
        earlierTasks: data.promotedFromRoadmap.earlierTasks.map(one => ({ taskId: one.taskId, title: one.title, href: taskHref(one.taskId) })),
      },
    }),
    status: statusCard === null || parked ? null : inPlaceChecks(failedCard ? { ...statusCard, action: null, status: { ...statusCard.status, sentence: data.failure?.line ?? statusCard.status.sentence } }
      : progress !== null || record !== null ? { ...statusCard, action: statusCard.action?.href === record?.href ? null : statusCard.action, status: { ...statusCard.status, sentence: progress?.line ?? statusCard.status.sentence } }
      : statusCard.action !== null && rebuild === null && bareSelfLink(statusCard.action.href) ? { ...statusCard, action: null } : statusCard),
    statusCard: statusCardFallback,
    failure: failedCard && data.failure != null ? { kind: data.failure.kind, ...(data.failure.reason === undefined ? {} : { reason: data.failure.reason }), line: data.failure.line, evidence: data.failure.evidence, suggestion: data.failure.suggestion, link: data.failure.link } : null,
    planning: data.planBackoff ?? null,
    retry,
    runChecks,
    progress: progress === null ? null : { ...progress, steps: (data.milestoneProgress ?? []).map(one => ({ title: one.description, state: one.state })) },
    plan: planView,
    activity: liveRun === undefined ? null : data.activity ?? null,
    work: (() => {
      const recorded = (run: Run): boolean => run.role === "builder" || run.role === "scout";
      const running = (run: Run): boolean => liveRun !== undefined && run.outcome === null && run.finishedAt === null && run.leaseId === liveRun.leaseId;
      const builds = data.runs.filter(recorded).sort((a, b) => b.id - a.id);
      const run = builds.find(running) ?? builds[0];
      if (run === undefined) return null;
      const live = running(run);
      return { run: run.id, live, agent: run.modelChange?.line ?? agentNameWords(run.provider, run.model), transcript: degraded ? null : `/r/${run.id}?fragment=transcript&shape=records` };
    })(),
    stop: stopOnBuilding ? stop : null,
    pause: stopOnBuilding ? pause : null,
    steering: data.csrf !== "" ? data.steerComposer ?? null : null,
    ...(data.csrf !== "" && (data.steerRecent?.length ?? 0) > 0 ? { steerRecent: data.steerRecent } : {}),
    record,
    earlier,
    approval: approvalView,
    approvalPlacement: approvalLeads ? "lead" : "plan",
    // A failed task's one act is its retry, as the shared status says on every surface (workspace-projection.ts: a
    // failure never yields to an approval); a plan that changed meanwhile is approved once the retry asks for it.
    approve: parked || sheetInput === null || dependencyChoiceNeeded || data.csrf === "" || retry != null ? null : approveKitOf(sheetInput, data.approvalFresh ?? null),
    approved: scope !== null && approval.approved ? approvedKitOf(scope, approval, data.approvalProof ?? null) : null,
    more,
    audit: facts.some(one => one.label === "Audit") ? { label: "Full record", href: taskLinkOf({ task: rootOf, record: true }) } : null,
    recheckStopped: data.csrf !== "" && data.assignment?.primaryAction?.code === "recheck-stopped" && data.assignment.primaryAction.target.runId !== null
      ? { action: `${taskHref(data.assignment.rootId)}/recheck-stopped`, run: data.assignment.primaryAction.target.runId } : null,
    rebuild,
    lead: leadBlocks,
    facts,
    sections: [
      ...(previousResultData === null || thread.some(one => one.more !== null) ? [] : [{ id: "result", title: previousResultData.title, content: { kind: "result" as const, receipt: previousResultData.receipt }, open: false, count: null }]),
      ...sectionParts.filter(one => !MANAGE.has(one.id) && one.id !== "decisions").map(one => one.id !== "scope" ? one : {
        ...one,
        ...(scopeDraft === undefined && (finished || approval.approved) ? { open: false } : {}),
      }),
    ],
    manage: [
      ...sectionParts.filter(one => MANAGE.has(one.id)),
      diagnosticsSection,
    ],
    cancel: !canCancel || data.csrf === "" ? null : {
      open: data.cancelDraft !== undefined,
      action: `${taskHref(task.id)}/cancel`,
      fields: Object.fromEntries(Object.entries(cancelPinsOf(task.state, data.runs)).map(([k, v]) => [k, String(v)])),
      hasCoordinator: data.coordinator != null,
      draft: data.cancelDraft ?? null,
    },
    journey: task.state === "cancelled" || data.status === undefined ? null : (() => {
      const planning = data.plan === "requested" && !approvalOpen;
      const read = data.assignment != null ? assignmentStageOf(data.assignment, { token: data.status.token }, planning) : stageOfCode(data.status.token, { planning });
      const checks: RoadChecks = statusCard?.status.check ?? null;
      const report = data.deliverable === "report" || data.report != null;
      return taskRoad(read, scope !== null && approvalOf(scope).approved, task.state === "done", { checks, report });
    })(),
    thread,
    details,
    chatHref: data.csrf === "" ? null : taskChatHref(data.rootId ?? task.id),
    everyTime: data.repo === null || data.csrf === "" ? null : (() => {
      const starter = starterForWork(`${task.title}\n${scope?.goal ?? ""}`);
      return { href: `/settings/flows?repo=${encodeURIComponent(data.repo)}&starter=${starter.id}#starter-${starter.id}`, starter: starter.name };
    })(),
  };
}

export { approvalSummaryOf, checkAccessWords, codexCommandsOffline, gateWords, networkWords, sandboxTermsWords, stepRowsOf };
