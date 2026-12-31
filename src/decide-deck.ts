import { finishedWork, similarMinutes } from "./approval-decision.js";
import { buildAndLimitWords, namesExactFiles, typicalMinutes } from "./approval-summary.js";
import { routeFromJson } from "./phase-routing.js";
import { PLAN_UNAVAILABLE, planApprovalFor, recoveryKey } from "./plan-approval.js";
import { parseExecutionPlanDocument } from "./plan.js";
import { expired } from "./turbo.js";
/**
 * "Swipe to decide" deck projection (`GET /engine/decide/deck`, Companion `decide.deck`).
 *
 * Reads the exact same Needs-you projection (`workIndexPage("needs-you")` + `HomeAsks`) and Roadmap Inbox items
 * (`readRoadmapBoard`) and attaches fail-closed swipe policy per card and per choice.
 *
 * Strictly read-only (never mints approval nonces, never writes to SQLite). Every action delegates to an existing
 * console/companion act endpoint — zero new server authority. A swipe is always the signed-in person's act, never a
 * model's.
 *
 * Never by swipe alone (enforced fail-closed here and re-enforced by every existing server act endpoint):
 *  1. Destructive / red / irreversible choices (`blockCode: "destructive"`)
 *  2. Anything paid — API-key billing, paid fallback chain, or metered provider (`blockCode: "paid"`)
 *  3. Closing a security or trust-boundary finding (`blockCode: "security-finding"`)
 *  4. Answers already given elsewhere — answered decision, already-approved/voted plan, completed result, archived item (`blockCode: "already-answered"`)
 *  5. A default with an unanswered required question — open blocking decision, missing recommendation, missing required schema field, missing project (`blockCode: "unanswered-question"`)
 *  6. Anything needing a password or passkey — opens the passkey prompt or card instead (`blockCode: "auth-required"`)
 */

import { refArchived } from "./task-archive.js";
import { isProtectedWork } from "./approval-policy.js";
import { approvalPasswordField } from "./approval-password.js";
import { acceptWindowCovers, assignmentOf, owedAcceptance, resultSessionAllowed } from "./assignment.js";
import { resultEvidenceOf } from "./engine-reads.js";
import { ENGINE_API_VERSION } from "./contracts/engine-api.js";
import { ROADMAP_BUILTIN_SCHEMAS } from "./contracts/roadmap.js";
import {
  DECIDE_UNDO_WINDOW_MS,
  type DecideAuthKind,
  type DecideCard,
  type DecideChoice,
  type DecideChoiceTone,
  type DecideDeckRead,
  type DecidePromptKind,
  type DecideSwipeBlockCode,
} from "./decide-deck-types.js";
import { candidateReviewStanding, findingsOfTask, type Finding } from "./findings.js";
import { SUBSCRIPTION_CAPABLE } from "./keys.js";
import { oneLineOf, visibleWords } from "./plain-words.js";
import { taskNeedsLive } from "./companion/phone-policy.js";
import { projectName } from "./project.js";
import { forDisplay } from "./evidence.js";
import { readyMerges, type ReadyMerge } from "./ready-merges.js";
import { terminalDiffView } from "./result-evidence-readers.js";
import { limitWorkReuse } from "./work-reads.js";
import { releaseAskOf } from "./release-approval.js";
import { revisionSourceOf } from "./result-review.js";
import { parseBoardConfig, readRoadmapBoard, repoVisibleTo, type RoadmapViewerAccess } from "./roadmap-reads.js";
import { readStoredItemFields } from "./roadmap-schemas.js";
import {
  ROADMAP_DEFAULT_COLUMNS,
  ROADMAP_GLOBAL_BOARD_ID,
  type RoadmapCard,
  type RoadmapColumnSummary,
  type RoadmapSchemaDef,
} from "./roadmap-types.js";
import { approvalOf, approvalWindowCovers, liveChainFromJson, localWorkEligible, releaseCheckScope, type Scope } from "./scope.js";
import { relativeAge } from "./server/chrome-helpers.js";
import { NO_HOME_ASKS, releaseSheetHref, type HomeAskRow, type HomeAsks } from "./server/home-asks.js";
import type { Decision, Store, TaskRef } from "./store.js";
import { taskLinkOf } from "./task-link.js";
import { forYouView } from "./for-you.js";
import { openedSince, seenTasks } from "./thread-alerts.js";
import { workForYou, workIndexPage, workIndexTask, type WorkIndexItem, type WorkOrder } from "./work-index.js";
import type { WorkSummaryAccess } from "./work-summary.js";

const MAX_DECK_NEEDS = 40;
const MAX_DECK_ROADMAP = 40;
/** The longest request, as saved, that a card carries: more could not be read there. */
const STEP_ON_CARD = 1_200;

export type DecideDeckSurface = "web" | "companion" | "mac" | "tui";

export type DecideDeckViewer = {
  name: string;
  role: "approver" | "viewer";
  via: "cookie" | "bearer" | "companion";
  localOwner: boolean;
  /** When a password was last typed on this browser session (ms), or null. */
  freshAt: number | null;
  /** Passwordless mode on this session (web only). */
  passwordless?: boolean;
  /** Admitted canonical repos; `null` = unrestricted instance-wide access. */
  repos: readonly string[] | null;
  /** Whether unscoped global items (`repo IS NULL`) are visible. */
  includeUnscoped?: boolean;
  /** Companion only: true while this paired device has an active unlocked approvals lease and `alwaysAsk` is off. */
  passkeyUnlocked?: boolean;
  /** Companion only: that lease is a phone session, which also covers an ordinary merge (passkey-gate.ts PHONE_COVERAGE). */
  passkeySession?: boolean;
};

export type BuildDecideDeckInput = {
  store: Store;
  now: Date;
  evidenceRoot: string;
  project: string | null;
  projects: readonly { path: string; name: string }[];
  viewer: DecideDeckViewer;
  surface: DecideDeckSurface;
  asks?: HomeAsks;
  withEvidence?: boolean;
  /** Optional consent-door check for plans (when available from console runtime). */
  closedDoor?: (taskId: string) => { title: string; why: string; road: "scope" | "agents" } | null;
  /** Optional plan auth preview from the console's own `taskViewData(..., { mintNonce: false })` (avoids duplicating freshness logic). */
  planAuthPreview?: (taskId: string) => { freshAt: number | null; localEligible: boolean | null; localMessage?: string | null; formDigest?: string | null } | null;
  /** Optional Needs-you pagination cursor from a previous `DecideDeckRead.nextCursor`. */
  cursor?: string | null;
  /** Which of what waits comes first, as the list shows it. Without it, each kind keeps its own order. */
  order?: WorkOrder;
};

/** Whether an act asks this phone for its passkey (companion/phone-policy.ts authorizePhoneChange, which asks again).
 * `covers`: what its act needs of an unlocked phone (passkey-gate.ts PHONE_COVERAGE). */
function asksPasskey(store: Store, viewer: DecideDeckViewer, taskId: string, covers: "routine" | "session"): boolean {
  return (covers === "session" ? viewer.passkeySession : viewer.passkeyUnlocked) !== true || taskNeedsLive(store, taskId);
}

function makeChoice(base: Partial<DecideChoice> & Pick<DecideChoice, "id" | "label" | "actKind">): DecideChoice {
  return {
    id: base.id,
    label: base.label,
    consequence: base.consequence ?? null,
    tone: base.tone ?? "primary",
    destructive: base.destructive ?? false,
    swipeAllowed: base.swipeAllowed ?? false,
    blockCode: base.blockCode ?? null,
    reason: base.reason ?? null,
    requiresAuth: base.requiresAuth ?? "none",
    opensPrompt: base.opensPrompt ?? "none",
    actKind: base.actKind,
    endpoint: base.endpoint ?? null,
    taskId: base.taskId ?? null,
    runId: base.runId ?? null,
    decisionId: base.decisionId ?? null,
    optionId: base.optionId ?? null,
    holdId: base.holdId ?? null,
    incidentId: base.incidentId ?? null,
    roadmapItemId: base.roadmapItemId ?? null,
    roadmapVersion: base.roadmapVersion ?? null,
    targetColumnId: base.targetColumnId ?? null,
    digest: base.digest ?? null,
    batch: base.batch ?? null,
    source: base.source ?? null,
    withAcceptance: base.withAcceptance ?? false,
  };
}

function openChoice(href: string, label = "Open card", taskId: string | null = null, roadmapItemId: string | null = null): DecideChoice {
  return makeChoice({
    id: "open",
    label,
    tone: "neutral",
    swipeAllowed: false,
    blockCode: "needs-review",
    reason: "Open the card to review details before acting.",
    opensPrompt: "card",
    actKind: "open",
    endpoint: href,
    taskId,
    roadmapItemId,
  });
}

/** True when executing this scope involves paid/API-key billing (fail closed). */
function isScopePaid(store: Store, taskId: string, scope: Scope | null): boolean {
  if (scope === null) return false;
  // 1. Proposed fallback chain with any API-key or non-subscription provider.
  const chain = liveChainFromJson(scope.proposedChainJson ?? null);
  if (chain !== null) {
    for (const entry of chain) {
      if (entry.authMode === "api-key" || (SUBSCRIPTION_CAPABLE as Record<string, boolean>)[entry.profile.provider] !== true) {
        return true;
      }
    }
  }
  // 2. Scope's proposed or approved profile provider, or the task's configured build/plan provider.
  const ref = store.lookupRef(taskId);
  const repo = ref?.repo ?? null;
  const providers = new Set<string>();
  if (scope.profile?.provider) providers.add(scope.profile.provider);
  if (scope.approvedProfile?.provider) providers.add(scope.approvedProfile.provider);
  if (providers.size === 0) {
    for (const phase of ["build", "plan"] as const) {
      const cfg = repo !== null ? (store.phaseConfig(repo, phase) ?? store.phaseConfig("installation", phase)) : store.phaseConfig("installation", phase);
      if (cfg?.provider) providers.add(cfg.provider);
    }
  }
  for (const provider of providers) {
    if ((SUBSCRIPTION_CAPABLE as Record<string, boolean>)[provider] !== true) return true;
    const billed = store.agentsFor([provider])[0]?.billing ?? null;
    if (billed === "api-key") return true;
  }
  return false;
}

/** True when a finding is a security or trust-boundary finding (fail closed: anything not host-marked functional). */
function isSecurityOrTrustBoundaryFinding(finding: Pick<Finding, "state" | "invariantClass" | "source" | "tier" | "severity">): boolean {
  if (finding.state === "closed") return false;
  // Monotonic fail-closed rule matching `src/findings.ts:classifyReviewFinding`:
  // only explicitly classified `"functional"` findings are non-trust-boundary.
  return finding.invariantClass !== "functional";
}

function openSecurityFindingsForTask(store: Store, taskId: string): Finding[] {
  const all = findingsOfTask(store, taskId);
  return all.filter(isSecurityOrTrustBoundaryFinding);
}

function openDecisionsForTask(store: Store, taskId: string): Decision[] {
  const ref = store.lookupRef(taskId);
  if (ref === null) return [];
  return store.decisionsForTask(ref.id).filter(d => d.state === "open" && d.supersededReason === null);
}

function isRoadmapSecurityFinding(item: Pick<RoadmapCard, "schemaId" | "labels"> | { schemaId: string; labels: readonly { k: string; v: string }[] }): boolean {
  if (item.schemaId === "security-finding@1") return true;
  return item.labels.some(l =>
    l.k === "security"
    || (l.k === "kind" && /security|trust/i.test(l.v))
    || (l.k === "tag" && /security|trust-boundary/i.test(l.v)),
  );
}

/** Pure evaluator for a Decision/Question card — also directly unit-tested for already-answered, irreversible, and no-recommendation rules. */
export function evaluateDecisionCard(input: {
  decision: Decision;
  taskId: string;
  taskTitle: string;
  repo: string | null;
  project: string | null;
  age: string;
  canAct: boolean;
  surface: DecideDeckSurface;
  /** On a phone: its answer asks for the passkey. */
  asksPasskey?: boolean;
}): DecideCard {
  const { decision, taskId, taskTitle, repo, project, age, canAct, surface } = input;
  const href = `/d/${decision.id}`;
  const alreadyAnswered = decision.state !== "open" || decision.answeredAt !== null || decision.supersededReason !== null;
  const recId = decision.recommendation?.trim() || "";
  const recommended = decision.options.find(opt => opt.id === recId) ?? null;
  const hasUnansweredRequiredQuestion = !alreadyAnswered && recommended === null;

  const buildOptionChoice = (opt: Decision["options"][number], isMain: boolean): DecideChoice => {
    const destructive = !opt.reversible;
    const tone: DecideChoiceTone = destructive ? "danger" : isMain ? "primary" : "neutral";
    let swipeAllowed = canAct && !alreadyAnswered && !destructive;
    let blockCode: DecideSwipeBlockCode | null = null;
    let reason: string | null = null;
    let requiresAuth: DecideAuthKind = "none";
    let opensPrompt: DecidePromptKind = "none";

    if (!canAct) {
      swipeAllowed = false;
      blockCode = "viewer-only";
      reason = "Your account can view only; an approver decides.";
      opensPrompt = "card";
    } else if (alreadyAnswered) {
      swipeAllowed = false;
      blockCode = "already-answered";
      reason = "Already answered elsewhere.";
      opensPrompt = "card";
    } else if (destructive) {
      swipeAllowed = false;
      blockCode = "destructive";
      reason = "Irreversible or destructive choices can't be decided by swipe. Open the card to confirm.";
      requiresAuth = surface === "companion" && input.asksPasskey === true ? "passkey" : "none";
      opensPrompt = "card";
    } else if (surface === "companion" && input.asksPasskey === true) {
      swipeAllowed = false;
      blockCode = "auth-required";
      reason = "Needs your passkey.";
      requiresAuth = "passkey";
      opensPrompt = "passkey";
    }

    return makeChoice({
      id: `option:${opt.id}`,
      label: opt.label,
      consequence: opt.consequence,
      tone,
      destructive,
      swipeAllowed,
      blockCode,
      reason,
      requiresAuth,
      opensPrompt,
      actKind: "answer-decision",
      endpoint: `/d/${decision.id}/answer`,
      taskId,
      decisionId: decision.id,
      optionId: opt.id,
    });
  };

  let mainChoice: DecideChoice | null = null;
  let otherChoices: DecideChoice[] = [];
  if (recommended !== null) {
    mainChoice = buildOptionChoice(recommended, true);
    otherChoices = decision.options.filter(opt => opt.id !== recommended.id).map(opt => buildOptionChoice(opt, false));
  } else {
    otherChoices = decision.options.map(opt => buildOptionChoice(opt, false));
  }

  let cardSwipeAllowed = false;
  let cardBlockCode: DecideSwipeBlockCode | null = null;
  let cardReason: string | null = null;
  let cardRequiresAuth: DecideAuthKind = "none";

  if (!canAct) {
    cardBlockCode = "viewer-only";
    cardReason = "Your account can view only; an approver decides.";
  } else if (alreadyAnswered) {
    cardBlockCode = "already-answered";
    cardReason = "Already answered elsewhere.";
  } else if (hasUnansweredRequiredQuestion || mainChoice === null) {
    cardBlockCode = "unanswered-question";
    cardReason = "No recommended default — choose an option before deciding.";
  } else if (!mainChoice.swipeAllowed) {
    cardBlockCode = mainChoice.blockCode;
    cardReason = mainChoice.reason;
    cardRequiresAuth = mainChoice.requiresAuth;
  } else {
    cardSwipeAllowed = true;
  }

  const caveats: string[] = [];
  if (decision.options.some(opt => !opt.reversible)) {
    caveats.push("Includes an irreversible option.");
  }

  return {
    id: `decision:${decision.id}`,
    kind: "question",
    source: "needs-you",
    title: decision.question,
    summary: decision.recap ? oneLineOf(decision.recap, 220) : taskTitle,
    ...(surface === "companion" ? { quoted: decision.recap ? ["title", "summary"] : ["title"] } : {}),
    project,
    repo,
    age,
    at: decision.createdAt,
    href,
    chip: "Question",
    chipTone: "ask",
    facts: [taskTitle, `${decision.options.length} options`],
    caveats,
    swipeAllowed: cardSwipeAllowed,
    blockCode: cardBlockCode,
    reason: cardReason,
    requiresAuth: cardRequiresAuth,
    mainChoice,
    otherChoices,
    upChoice: null,
    taskId,
    roadmapItemId: null,
    roadmapBoardId: null,
    roadmapVersion: null,
    isPaid: false,
    hasSecurityFinding: false,
    alreadyAnswered,
    hasUnansweredRequiredQuestion,
  };
}

export type RoadmapInboxCardInput = {
  item: {
    id: string;
    version: number;
    boardId: string;
    columnId: string;
    repo: string | null;
    title: string;
    bodyPreview: string | null;
    priority: number;
    schemaId: string;
    labels: readonly { k: string; v: string }[];
    fields: Readonly<Record<string, string>>;
    requiredMissing: boolean;
    hasLinkedTasks: boolean;
    archivedAt: string | null;
    actorLabel: string;
    createdVia: string;
    provenance: string;
    createdAt: string;
  };
  nextUpColumnId: string | null;
  project: string | null;
  age: string;
  canEdit: boolean;
  canPromote: boolean;
  /** When the item has `repo === null` and the workspace has exactly one visible project, promote can target it; otherwise project choice is required. */
  singleProjectRepo: string | null;
};

const PRIORITY_NAMES: Readonly<Record<number, string>> = { 0: "No priority", 1: "Low", 2: "Medium", 3: "High" };

/** Pure evaluator for a Roadmap Inbox triage card. */
export function evaluateRoadmapInboxCard(input: RoadmapInboxCardInput): DecideCard {
  const { item, nextUpColumnId, project, age, canEdit, canPromote, singleProjectRepo } = input;
  const href = `/roadmap/${encodeURIComponent(item.id)}`;
  const alreadyAnswered = item.archivedAt !== null;
  const hasSecurityFinding = isRoadmapSecurityFinding(item);
  const hasUnansweredRequiredQuestion = item.requiredMissing;

  // Main choice (swipe right): Next up
  let mainSwipeAllowed = canEdit && !alreadyAnswered && !hasUnansweredRequiredQuestion && nextUpColumnId !== null;
  let mainBlockCode: DecideSwipeBlockCode | null = null;
  let mainReason: string | null = null;
  let mainPrompt: DecidePromptKind = "none";

  if (!canEdit) {
    mainSwipeAllowed = false;
    mainBlockCode = "viewer-only";
    mainReason = "Your account can view only; an approver triages Roadmap items.";
    mainPrompt = "card";
  } else if (alreadyAnswered) {
    mainSwipeAllowed = false;
    mainBlockCode = "already-answered";
    mainReason = "Already triaged or archived elsewhere.";
    mainPrompt = "card";
  } else if (hasUnansweredRequiredQuestion) {
    mainSwipeAllowed = false;
    mainBlockCode = "unanswered-question";
    mainReason = "Required fields are missing. Open the item to answer them first.";
    mainPrompt = "card";
  } else if (nextUpColumnId === null) {
    mainSwipeAllowed = false;
    mainBlockCode = "needs-review";
    mainReason = "No Next up column is configured on this board.";
    mainPrompt = "card";
  }

  const mainChoice = makeChoice({
    id: "roadmap:next_up",
    label: "Next up",
    consequence: "Moves this item from Inbox to Next up.",
    tone: "primary",
    destructive: false,
    swipeAllowed: mainSwipeAllowed,
    blockCode: mainBlockCode,
    reason: mainReason,
    opensPrompt: mainPrompt,
    actKind: "roadmap-move",
    endpoint: `/engine/roadmap/items/${encodeURIComponent(item.id)}/move`,
    roadmapItemId: item.id,
    roadmapVersion: item.version,
    targetColumnId: nextUpColumnId,
  });

  // Single other choice (swipe left): Archive (soft-archive, reversible via undo/restore; blocked on security findings!)
  let archiveSwipeAllowed = canEdit && !alreadyAnswered && !hasSecurityFinding;
  let archiveBlockCode: DecideSwipeBlockCode | null = null;
  let archiveReason: string | null = null;
  let archivePrompt: DecidePromptKind = "none";

  if (!canEdit) {
    archiveSwipeAllowed = false;
    archiveBlockCode = "viewer-only";
    archiveReason = "Your account can view only; an approver archives Roadmap items.";
    archivePrompt = "card";
  } else if (alreadyAnswered) {
    archiveSwipeAllowed = false;
    archiveBlockCode = "already-answered";
    archiveReason = "Already archived elsewhere.";
    archivePrompt = "card";
  } else if (hasSecurityFinding) {
    archiveSwipeAllowed = false;
    archiveBlockCode = "security-finding";
    archiveReason = "Security findings can't be closed by swipe. Open the item to review it.";
    archivePrompt = "card";
  }

  const archiveChoice = makeChoice({
    id: "roadmap:archive",
    label: "Archive",
    consequence: "Moves this item out of Inbox (restorable).",
    tone: "neutral",
    destructive: false,
    swipeAllowed: archiveSwipeAllowed,
    blockCode: archiveBlockCode,
    reason: archiveReason,
    opensPrompt: archivePrompt,
    actKind: "roadmap-archive",
    endpoint: `/engine/roadmap/items/${encodeURIComponent(item.id)}`,
    roadmapItemId: item.id,
    roadmapVersion: item.version,
  });

  // Up choice (swipe up): Turn into task (creates an unapproved task proposal via promote-preview + promote)
  const targetRepo = item.repo ?? singleProjectRepo;
  let promoteSwipeAllowed = canPromote && !alreadyAnswered && !hasUnansweredRequiredQuestion && targetRepo !== null && !item.hasLinkedTasks;
  let promoteBlockCode: DecideSwipeBlockCode | null = null;
  let promoteReason: string | null = null;
  let promotePrompt: DecidePromptKind = "none";

  if (!canPromote) {
    promoteSwipeAllowed = false;
    promoteBlockCode = "viewer-only";
    promoteReason = "Your account can view only; an approver turns items into tasks.";
    promotePrompt = "card";
  } else if (alreadyAnswered) {
    promoteSwipeAllowed = false;
    promoteBlockCode = "already-answered";
    promoteReason = "Already triaged or archived elsewhere.";
    promotePrompt = "card";
  } else if (hasUnansweredRequiredQuestion) {
    promoteSwipeAllowed = false;
    promoteBlockCode = "unanswered-question";
    promoteReason = "Required fields are missing before turning this into a task.";
    promotePrompt = "card";
  } else if (targetRepo === null) {
    promoteSwipeAllowed = false;
    promoteBlockCode = "unanswered-question";
    promoteReason = "Choose a project before turning this into a task.";
    promotePrompt = "card";
  } else if (item.hasLinkedTasks) {
    promoteSwipeAllowed = false;
    promoteBlockCode = "needs-review";
    promoteReason = "Already linked to a task. Open the item to confirm creating another.";
    promotePrompt = "card";
  }

  const upChoice = makeChoice({
    id: "roadmap:promote",
    label: "Turn into task",
    consequence: "Creates an unapproved task proposal for this item.",
    tone: "primary",
    destructive: false,
    swipeAllowed: promoteSwipeAllowed,
    blockCode: promoteBlockCode,
    reason: promoteReason,
    opensPrompt: promotePrompt,
    actKind: "roadmap-promote",
    endpoint: `/engine/roadmap/items/${encodeURIComponent(item.id)}/promote`,
    roadmapItemId: item.id,
    roadmapVersion: item.version,
    digest: targetRepo,
  });

  const facts: string[] = [item.id];
  if (item.priority > 0) facts.push(`Priority: ${PRIORITY_NAMES[item.priority] ?? item.priority}`);
  if (item.schemaId !== "item@1") facts.push(item.schemaId);
  if (item.actorLabel) facts.push(item.actorLabel);
  for (const label of item.labels.slice(0, 2)) {
    if (facts.length < 4) facts.push(`${label.k}=${label.v}`);
  }

  const caveats: string[] = [];
  if (item.provenance !== "person") caveats.push(`Filed via ${item.createdVia} (${item.provenance}) — stays unapproved if promoted.`);
  if (hasSecurityFinding) caveats.push("Security finding: cannot be archived/closed by swipe.");
  if (hasUnansweredRequiredQuestion) caveats.push("Missing required schema field.");

  return {
    id: `roadmap:${item.id}`,
    kind: "roadmap",
    source: "roadmap",
    title: item.title,
    summary: item.bodyPreview,
    project,
    repo: item.repo,
    age,
    at: item.createdAt,
    href,
    chip: "Inbox",
    chipTone: "ask",
    facts: facts.slice(0, 4),
    caveats,
    swipeAllowed: mainChoice.swipeAllowed,
    blockCode: mainChoice.blockCode,
    reason: mainChoice.reason,
    requiresAuth: "none",
    mainChoice,
    otherChoices: [archiveChoice],
    upChoice,
    taskId: null,
    roadmapItemId: item.id,
    roadmapBoardId: item.boardId,
    roadmapVersion: item.version,
    isPaid: false,
    hasSecurityFinding,
    alreadyAnswered,
    hasUnansweredRequiredQuestion,
  };
}

export type RoadmapChangeCardInput = {
  itemId: string;
  boardId: string;
  version: number;
  title: string;
  actor: string;
  rationale: string;
  before: { rank: number | null; columnId: string; tier: string | null; approval: string | null };
  after: { rank: number | null; columnId: string; tier: string | null; approval: string | null };
  canAct: boolean;
  repo?: string | null;
  project?: string | null;
  at?: string;
};

/** Evaluate a proposed roadmap reorder or tier/approval change as a decide-deck card (never a silent edit). */
export function evaluateRoadmapChangeCard(input: RoadmapChangeCardInput): DecideCard {
  const rankDiff = input.before.rank !== input.after.rank
    ? `Rank #${input.before.rank ?? "—"} → #${input.after.rank ?? "—"}`
    : null;
  const colDiff = input.before.columnId !== input.after.columnId
    ? `Column ${input.before.columnId} → ${input.after.columnId}`
    : null;
  const tierDiff = input.before.tier !== input.after.tier
    ? `Tier ${(input.before.tier ?? "none").toUpperCase()} → ${(input.after.tier ?? "none").toUpperCase()}`
    : null;
  const approvalDiff = input.before.approval !== input.after.approval
    ? `Approval ${input.before.approval ?? "none"} → ${input.after.approval ?? "none"}`
    : null;
  const diffs = [rankDiff, colDiff, tierDiff, approvalDiff].filter((x): x is string => x !== null);
  const blockCode: DecideSwipeBlockCode | null = input.canAct ? null : "viewer-only";
  const reason = blockCode === "viewer-only" ? "Sign in as an approver to apply roadmap changes." : null;
  const mainChoice = makeChoice({
    id: "approve-reorder",
    label: "Approve change",
    consequence: diffs.length > 0 ? diffs.join(" · ") : "Apply proposed roadmap change.",
    tone: "primary",
    swipeAllowed: blockCode === null,
    blockCode,
    reason,
    actKind: "roadmap-reorder",
    endpoint: "/engine/roadmap/proposals/reorder",
    roadmapItemId: input.itemId,
    roadmapVersion: input.version,
    targetColumnId: input.after.columnId,
  });
  const keepChoice = makeChoice({
    id: "keep-current",
    label: "Keep current",
    consequence: "Dismiss this proposal without changing the roadmap.",
    tone: "neutral",
    swipeAllowed: true,
    actKind: "open",
    endpoint: `/roadmap/${encodeURIComponent(input.itemId)}`,
    roadmapItemId: input.itemId,
    roadmapVersion: input.version,
  });
  return {
    id: `roadmap-change:${input.itemId}:v${input.version}`,
    kind: "roadmap-change",
    source: "roadmap",
    title: `Reorder ${input.itemId}: ${input.title}`,
    summary: input.rationale,
    project: input.project ?? null,
    repo: input.repo ?? null,
    age: "now",
    at: input.at ?? null,
    href: `/roadmap/${encodeURIComponent(input.itemId)}`,
    chip: "Roadmap change",
    chipTone: "ask",
    facts: [`By ${input.actor}`, ...diffs].slice(0, 4),
    caveats: [],
    swipeAllowed: mainChoice.swipeAllowed,
    blockCode: mainChoice.blockCode,
    reason: mainChoice.reason,
    requiresAuth: "none",
    mainChoice,
    otherChoices: [keepChoice],
    upChoice: null,
    taskId: null,
    roadmapItemId: input.itemId,
    roadmapBoardId: input.boardId,
    roadmapVersion: input.version,
    isPaid: false,
    hasSecurityFinding: false,
    alreadyAnswered: false,
    hasUnansweredRequiredQuestion: false,
  };
}

export type RoadmapBatchCardInput = {
  boardId: string;
  items: readonly { id: string; rank: number; title: string; tier: string | null; approval: string | null }[];
  releaseBranch: string | null;
  actor: string;
  rationale: string;
  canAct: boolean;
  repo?: string | null;
  project?: string | null;
  at?: string;
};

/** Evaluate a multi-item roadmap batch start as a decide-deck card. */
export function evaluateRoadmapBatchCard(input: RoadmapBatchCardInput): DecideCard {
  const unapproved = input.items.filter(i => i.approval !== "approved");
  const blockCode: DecideSwipeBlockCode | null = !input.canAct
    ? "viewer-only"
    : unapproved.length > 0
      ? "needs-review"
      : null;
  const reason = blockCode === "viewer-only"
    ? "Sign in as an approver to start a batch."
    : blockCode === "needs-review"
      ? `${unapproved.length} item(s) are not yet approved (${unapproved.map(u => u.id).join(", ")}).`
      : null;
  const batchLabel = input.releaseBranch ? `Start batch on ${input.releaseBranch}` : `Start batch (${input.items.length})`;
  const mainChoice = makeChoice({
    id: "start-batch",
    label: batchLabel,
    consequence: `Mark ${input.items.length} item(s) in progress${input.releaseBranch ? ` on ${input.releaseBranch}` : ""}.`,
    tone: "primary",
    swipeAllowed: blockCode === null,
    blockCode,
    reason,
    actKind: "roadmap-batch",
    endpoint: "/engine/roadmap/batch",
    batch: input.releaseBranch,
  });
  const cancelChoice = makeChoice({
    id: "cancel-batch",
    label: "Cancel",
    consequence: "Leave the queue unchanged.",
    tone: "neutral",
    swipeAllowed: true,
    actKind: "open",
    endpoint: "/roadmap",
  });
  const facts = input.items.slice(0, 3).map(i => `#${i.rank} ${i.id}${i.tier ? ` (${i.tier.toUpperCase()})` : ""}: ${oneLineOf(i.title, 48)}`);
  if (input.items.length > 3) facts.push(`+${input.items.length - 3} more item(s)`);
  return {
    id: `batch:${input.boardId}:${input.items.map(i => i.id).join(",")}`,
    kind: "batch",
    source: "roadmap",
    title: `Start batch of ${input.items.length} roadmap item${input.items.length === 1 ? "" : "s"}`,
    summary: input.rationale,
    project: input.project ?? null,
    repo: input.repo ?? null,
    age: "now",
    at: input.at ?? null,
    href: "/roadmap",
    chip: input.releaseBranch ?? "Batch",
    chipTone: unapproved.length > 0 ? "needs" : "live",
    facts: facts.slice(0, 4),
    caveats: unapproved.length > 0
      ? [`Unapproved items in batch: ${unapproved.map(u => u.id).join(", ")}. Review before starting.`]
      : [],
    swipeAllowed: mainChoice.swipeAllowed,
    blockCode: mainChoice.blockCode,
    reason: mainChoice.reason,
    requiresAuth: "none",
    mainChoice,
    otherChoices: [cancelChoice],
    upChoice: null,
    taskId: null,
    roadmapItemId: input.items[0]?.id ?? null,
    roadmapBoardId: input.boardId,
    roadmapVersion: null,
    isPaid: false,
    hasSecurityFinding: false,
    alreadyAnswered: false,
    hasUnansweredRequiredQuestion: false,
  };
}

export type GateReviewCardInput = {
  taskId: string;
  commitSha: string;
  title: string;
  trailer: string;
  files: readonly string[];
  summary: string;
  canAct: boolean;
  repo?: string | null;
  project?: string | null;
  at?: string;
};

/** Evaluate a Gate-change: or AGENTS.md policy diff pinned to an exact commit SHA (always fail-closed against swipe). */
export function evaluateGateReviewCard(input: GateReviewCardInput): DecideCard {
  const shortSha = input.commitSha.slice(0, 10);
  const blockCode: DecideSwipeBlockCode = input.canAct ? "needs-review" : "viewer-only";
  const reason = input.canAct
    ? `Gate or policy changes pinned to ${shortSha} require explicit review — swipe is disabled.`
    : "Sign in as an approver to review gate changes.";
  const mainChoice = makeChoice({
    id: "approve-gate",
    label: `Approve gate (${shortSha})`,
    consequence: `Approve ${input.trailer} pinned to commit ${shortSha}.`,
    tone: "primary",
    swipeAllowed: false,
    blockCode,
    reason,
    opensPrompt: "card",
    actKind: "gate-approve",
    endpoint: `/t/${encodeURIComponent(input.taskId)}`,
    taskId: input.taskId,
    digest: input.commitSha,
  });
  const rejectChoice = makeChoice({
    id: "reject-gate",
    label: "Reject",
    consequence: "Keep existing gate/policy ceilings unchanged.",
    tone: "danger",
    destructive: true,
    swipeAllowed: false,
    blockCode: "destructive",
    reason: "Rejecting a gate review requires explicit confirmation.",
    actKind: "open",
    endpoint: `/t/${encodeURIComponent(input.taskId)}`,
    taskId: input.taskId,
    digest: input.commitSha,
  });
  return {
    id: `gate-review:${input.taskId}:${shortSha}`,
    kind: "gate-review",
    source: "needs-you",
    title: input.title,
    summary: input.summary,
    project: input.project ?? null,
    repo: input.repo ?? null,
    age: "now",
    at: input.at ?? null,
    href: `/t/${encodeURIComponent(input.taskId)}`,
    chip: `Gate · ${shortSha}`,
    chipTone: "needs",
    facts: [
      `Commit ${shortSha}`,
      input.trailer,
      ...input.files.slice(0, 2),
    ].slice(0, 4),
    caveats: [`Pinned to commit ${shortSha}: re-review required if HEAD changes.`],
    swipeAllowed: false,
    blockCode,
    reason,
    requiresAuth: "none",
    mainChoice,
    otherChoices: [rejectChoice],
    upChoice: null,
    taskId: input.taskId,
    roadmapItemId: null,
    roadmapBoardId: null,
    roadmapVersion: null,
    isPaid: false,
    hasSecurityFinding: false,
    alreadyAnswered: false,
    hasUnansweredRequiredQuestion: false,
  };
}

/** Home and the swipe deck show the same short plan preview. The review still owns consent. */
export function planCardDetails(scope: Scope | null): Pick<DecideCard, "summary" | "facts"> {
  const facts: string[] = [];
  if (scope?.touches.length) facts.push(`${scope.touches.length} ${scope.touches.length === 1 ? "path" : "paths"}`);
  if (scope?.acceptance.length) facts.push(`${scope.acceptance.length} ${scope.acceptance.length === 1 ? "check" : "checks"}`);
  return { summary: scope?.goal ? oneLineOf(scope.goal, 220) : null, facts };
}

const countOf = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;

/** The plan's own first real risk, and how big the work is: what a phone's card says under the title. */
function planBrief(scope: Scope, ref: TaskRef | null, document: string | undefined, finished: () => ReturnType<typeof finishedWork>): Pick<DecideCard, "risk" | "size" | "terms"> {
  const plan = document === undefined ? null : parseExecutionPlanDocument(document);
  const risk = plan?.ok === true ? plan.document.risks.map(one => oneLineOf(one, 160)).find(one => !/^(?:none|no)\b.{0,24}$/i.test(one)) : undefined;
  const route = routeFromJson(scope.proposedRouteJson ?? null);
  const minutes = ref?.repo != null && route?.size != null ? typicalMinutes(similarMinutes(finished(), ref, route)) : null;
  const size = [scope.touches.length === 0 ? null : countOf(scope.touches.length, namesExactFiles(scope.touches) ? "file" : "path"),
    minutes === null ? null : `about ${minutes} min`].filter(one => one !== null).join(", ");
  return { terms: buildAndLimitWords(scope), ...(risk ? { risk } : {}), ...(size === "" ? {} : { size }) };
}

/** What in the project's rules makes this card's answer ask for the passkey every time. */
function passkeyFor(store: Store, card: DecideCard): string | undefined {
  if (card.mainChoice?.requiresAuth !== "passkey" || card.repo === null) return undefined;
  const rules = store.approvalRules(card.repo);
  if (rules.protectProject) return "protected project";
  if (rules.protectedPaths.length === 0) return undefined;
  if (card.kind !== "plan" && card.kind !== "result") return "project with protected files";
  const scope = card.taskId === null ? null : store.getScope(card.taskId);
  return scope !== null && isProtectedWork(rules, [...scope.touches]) ? "protected files" : undefined;
}

/** A result's size from its own verified patch: the lines only when every file is counted. */
function resultSize(evidence: DecideCard["evidence"]): Pick<DecideCard, "size"> {
  if (evidence === undefined || evidence.problem !== null) return {};
  const files = evidence.files.length + evidence.omittedFiles;
  if (files === 0) return {};
  const whole = evidence.omittedFiles === 0 && !evidence.patchTruncated;
  const sum = (key: "additions" | "deletions") => evidence.files.reduce((total, one) => total + one[key], 0);
  return { size: countOf(files, "file") + (whole ? `, +${sum("additions")} −${sum("deletions")}` : "") };
}

function buildPlanCard(input: {
  store: Store;
  item: WorkIndexItem;
  now: Date;
  viewer: DecideDeckViewer;
  surface: DecideDeckSurface;
  project: string | null;
  age: string;
  closedDoor?: BuildDecideDeckInput["closedDoor"];
  evidenceRoot: string;
  planAuthPreview?: BuildDecideDeckInput["planAuthPreview"];
  finished: () => ReturnType<typeof finishedWork>;
}): DecideCard {
  const { store, item, now, viewer, surface, project, age } = input;
  const taskId = item.activeTaskId;
  const href = taskLinkOf({ task: item.rootId });
  const scope = store.getScope(taskId);
  const ref = store.lookupRef(taskId);
  const canAct = viewer.role === "approver" && !store.isDemo();
  const paid = isScopePaid(store, taskId, scope);
  const secFindings = openSecurityFindingsForTask(store, taskId);
  const hasSecurityFinding = secFindings.length > 0;
  const openQuestions = openDecisionsForTask(store, taskId);
  const hasUnansweredRequiredQuestion = openQuestions.length > 0;
  const preview = surface !== "companion" && input.planAuthPreview ? input.planAuthPreview(taskId) : null;
  const live = preview?.formDigest === undefined ? planApprovalFor(store, input.evidenceRoot, taskId, now) : null;
  const effectiveDigest = preview?.formDigest === undefined ? live?.digest ?? null : preview.formDigest;
  const gate = scope !== null && canAct ? store.approvalGate(taskId, viewer.name, "person", effectiveDigest ?? undefined) : null;
  const alreadyApproved = scope !== null && ref !== null && approvalOf(scope).approved && store.modeApprovalLive(ref.id, now);
  const alreadyVoted = gate?.verdict === "vote" && gate.already === true;
  const alreadyAnswered = alreadyApproved || alreadyVoted;
  const isRelease = scope !== null && releaseCheckScope(scope);
  const rules = ref?.repo ? store.approvalRules(ref.repo) : null;
  const protectedWork = rules !== null && scope !== null && isProtectedWork(rules, [...scope.touches]);
  const door = input.closedDoor ? input.closedDoor(taskId) : null;

  let swipeAllowed = false;
  let blockCode: DecideSwipeBlockCode | null = null;
  let reason: string | null = null;
  let requiresAuth: DecideAuthKind = "none";
  let opensPrompt: DecidePromptKind = "none";

  if (!canAct) {
    blockCode = "viewer-only";
    reason = "Your account can view only; an approver decides.";
    opensPrompt = "card";
  } else if (alreadyAnswered) {
    blockCode = "already-answered";
    reason = alreadyVoted ? "You already voted on this protected plan; a second approver decides next." : "This plan is already approved.";
    opensPrompt = "card";
  } else if (scope === null || ref === null) {
    blockCode = "needs-review";
    reason = "This plan isn't ready to approve yet. Open the card.";
    opensPrompt = "card";
  } else if (effectiveDigest === null) {
    blockCode = "needs-review";
    reason = PLAN_UNAVAILABLE;
    opensPrompt = "card";
  } else if (hasSecurityFinding) {
    blockCode = "security-finding";
    reason = "Security and trust-boundary findings must be reviewed on the card before approving.";
    opensPrompt = "card";
  } else if (hasUnansweredRequiredQuestion) {
    blockCode = "unanswered-question";
    reason = "Answer the open question before approving this plan.";
    opensPrompt = "card";
  } else if (store.isCommitteePlanTask(taskId)) {
    blockCode = "needs-review";
    reason = "Committee plans must be reviewed on the card before approving.";
    opensPrompt = "card";
  } else if (paid) {
    blockCode = "paid";
    reason = "Paid work (API key or metered billing) can't be approved by swipe alone. Open the card to review cost.";
    opensPrompt = "card";
  } else if (door !== null || gate?.verdict === "refuse" || scope.profileState === "unresolved" || scope.routeEra == null || (scope.termsProblem ?? null) !== null) {
    blockCode = "needs-review";
    reason = door?.title ?? "This plan needs changes on the task page before it can be approved.";
    opensPrompt = "card";
  } else if (isRelease) {
    blockCode = "auth-required";
    requiresAuth = "passkey";
    opensPrompt = surface === "companion" ? "passkey" : "card";
    reason = surface === "companion" ? "Releases need your passkey — swipe opens the passkey prompt." : "Releases need your passkey on the release sheet.";
  } else if (surface === "companion") {
    const windowCovers = approvalWindowCovers(store, taskId, viewer.name);
    const mustPromptPasskey = !windowCovers || protectedWork || viewer.passkeyUnlocked !== true || gate?.verdict === "vote";
    if (mustPromptPasskey) {
      blockCode = "auth-required";
      requiresAuth = "passkey";
      opensPrompt = "passkey";
      reason = protectedWork || gate?.verdict === "vote"
        ? "Protected work — two approvers and a live passkey."
        : "Needs your passkey — swipe opens the passkey prompt.";
    } else {
      swipeAllowed = true;
    }
  } else {
    // Web / Mac / TUI: read the one authoritative password rule (`approvalPasswordField`),
    // using the console's `taskViewData(..., { mintNonce: false })` preview when supplied.
    const effectiveFreshAt = preview !== null ? preview.freshAt : viewer.freshAt;
    const field = approvalPasswordField(store, {
      name: viewer.name,
      taskId,
      scope,
      passwordless: viewer.passwordless === true,
      localOwner: viewer.localOwner,
      freshAt: effectiveFreshAt,
      returnTo: href,
    });
    if (protectedWork || gate?.verdict === "vote" || field.field === "required" || field.field === "local-refused" || preview?.localEligible === false) {
      blockCode = "auth-required";
      requiresAuth = "password";
      opensPrompt = "card";
      reason = protectedWork || gate?.verdict === "vote"
        ? "Protected work — two approvers and your password on the task page."
        : field.field === "local-refused"
          ? field.message
          : preview?.localMessage
            ? preview.localMessage
            : "Needs your password on the task page.";
    } else {
      swipeAllowed = true;
    }
  }


  // A release is approved on its own sheet, where all of it is read.
  const mainChoice = isRelease && surface === "companion" ? { ...openChoice(releaseSheetHref(taskId), "Review the release", taskId), blockCode, reason, requiresAuth } : makeChoice({
    id: "approve",
    label: "Approve",
    consequence: "Approves this plan so a builder can start.",
    tone: "primary",
    destructive: false,
    swipeAllowed,
    blockCode,
    reason,
    requiresAuth,
    opensPrompt,
    actKind: "approve-plan",
    endpoint: `/t/${encodeURIComponent(taskId)}/approve`,
    taskId,
    digest: effectiveDigest,
  });

  const sendBackChoice = makeChoice({
    id: "replan",
    label: effectiveDigest === null ? "Plan again" : "Send back",
    consequence: "Opens a note to ask for changes to the plan.",
    tone: "neutral",
    destructive: false,
    swipeAllowed: canAct && !alreadyAnswered,
    blockCode: !canAct ? "viewer-only" : alreadyAnswered ? "already-answered" : null,
    reason: !canAct ? "Your account can view only." : alreadyAnswered ? "Already approved." : null,
    opensPrompt: canAct && !alreadyAnswered ? "note" : "card",
    actKind: "replan",
    endpoint: `/t/${encodeURIComponent(taskId)}/plan`,
    taskId,
    digest: effectiveDigest ?? recoveryKey(store, input.evidenceRoot, taskId),
  });

  const protectedInBanner = protectedWork && (blockCode === "auth-required" || alreadyVoted);
  const { summary, facts } = planCardDetails(scope);
  if (paid) facts.push("API key (paid)");
  if (protectedWork && !protectedInBanner) facts.push("Protected work");

  const caveats: string[] = [];
  if (protectedWork && !protectedInBanner) caveats.push("Protected work requires two approvers.");
  if (paid) caveats.push("Uses paid API-key billing.");
  if (hasSecurityFinding) caveats.push("Open security/trust-boundary finding on this task.");
  if (hasUnansweredRequiredQuestion) caveats.push("Open question still waits on this task.");

  return {
    ...(surface === "companion" && scope !== null ? planBrief(scope, ref, live?.document, input.finished) : {}),
    ...(surface === "companion" ? { quoted: summary === null ? ["risk"] : ["summary", "risk"] } : {}),
    id: `task:${item.rootId}`,
    kind: isRelease ? "release" : "plan",
    source: "needs-you",
    title: item.title,
    summary: summary ?? item.status.detail,
    project,
    repo: item.repo,
    age,
    at: item.listedAt,
    href: isRelease ? releaseSheetHref(taskId) : href,
    chip: isRelease ? "Release" : "Plan",
    chipTone: isRelease ? "needs" : "ask",
    facts: facts.slice(0, 4),
    caveats,
    swipeAllowed: mainChoice.swipeAllowed,
    blockCode: mainChoice.blockCode,
    reason: mainChoice.reason,
    requiresAuth: mainChoice.requiresAuth,
    mainChoice,
    otherChoices: isRelease ? [] : [sendBackChoice],
    upChoice: null,
    taskId,
    roadmapItemId: null,
    roadmapBoardId: null,
    roadmapVersion: null,
    isPaid: paid,
    hasSecurityFinding,
    alreadyAnswered,
    hasUnansweredRequiredQuestion,
  };
}

function buildResultCard(input: {
  withEvidence: boolean;
  store: Store;
  item: WorkIndexItem;
  now: Date;
  evidenceRoot: string;
  access: WorkSummaryAccess;
  viewer: DecideDeckViewer;
  surface: DecideDeckSurface;
  project: string | null;
  age: string;
}): DecideCard {
  const { store, item, now, evidenceRoot, access, viewer, surface, project, age } = input;
  const taskId = item.activeTaskId;
  const canAct = viewer.role === "approver" && !store.isDemo();
  const ref = store.lookupRef(taskId);
  const scope = store.getScope(taskId);
  const assignment = assignmentOf(store, taskId, now, { principal: "operator", repos: access.repos }, evidenceRoot);
  const receipt = assignment?.receipt ?? null;
  const runId = receipt?.runId ?? item.primaryAction?.target.runId ?? null;
  const href = runId !== null ? taskLinkOf({ task: taskId, run: runId }) : taskLinkOf({ task: item.rootId });

  const alreadyAnswered = assignment !== null && assignment.completion !== null && assignment.completion.historical !== true;
  const openQuestions = openDecisionsForTask(store, taskId);
  const hasUnansweredRequiredQuestion = openQuestions.length > 0;
  const secFindings = openSecurityFindingsForTask(store, taskId);
  const lastBuilder = ref === null ? null : store.lastBuilderRun(ref.id);
  const head = lastBuilder === null ? null : (lastBuilder.headRevision ?? lastBuilder.baseRevision ?? null);
  const scopeDigest = lastBuilder?.scopeDigest ?? scope?.digest ?? null;
  const reviewStanding = lastBuilder !== null ? candidateReviewStanding(store, lastBuilder.id, head, scopeDigest) : null;
  const hasSecurityFinding = secFindings.length > 0 || (reviewStanding !== null && reviewStanding.unresolvedBlockers.length > 0);

  const rules = ref?.repo ? store.approvalRules(ref.repo) : null;
  const protectedWork = rules !== null && scope !== null && isProtectedWork(rules, [...scope.touches]);
  const isRelease = scope !== null && releaseCheckScope(scope);
  const owed = assignment?.state === "ready-to-check" ? owedAcceptance(receipt, assignment.readiness?.blockers ?? []) : null;
  const requiresNote = owed === "exception";
  const sourceKey = runId !== null ? revisionSourceOf(scopeDigest) : null;
  const pendingNotes = runId !== null ? store.liveDiffComments(runId) : [];
  const notesWaiting = pendingNotes.length;

  let swipeAllowed = false;
  let blockCode: DecideSwipeBlockCode | null = null;
  let reason: string | null = null;
  let requiresAuth: DecideAuthKind = "none";
  let opensPrompt: DecidePromptKind = "none";

  if (!canAct) {
    blockCode = "viewer-only";
    reason = "Your account can view only; an approver decides.";
    opensPrompt = "card";
  } else if (alreadyAnswered) {
    blockCode = "already-answered";
    reason = "This result was already accepted.";
    opensPrompt = "card";
  } else if (hasSecurityFinding) {
    blockCode = "security-finding";
    reason = "Security and trust-boundary findings can't be closed by swipe. Open the result to review them.";
    opensPrompt = "card";
  } else if (hasUnansweredRequiredQuestion) {
    blockCode = "unanswered-question";
    reason = "Answer the open question before accepting this result.";
    opensPrompt = "card";
  } else if (receipt === null || runId === null) {
    blockCode = "needs-review";
    reason = "Open the result to see what was saved before deciding.";
    opensPrompt = "card";
  } else if (requiresNote) {
    blockCode = "unanswered-question";
    reason = "Accepting this result requires a written exception reason on the card.";
    opensPrompt = "card";
  } else if (item.status.label !== "Ready" && item.primaryAction?.code !== "open-result") {
    blockCode = "needs-review";
    reason = oneLineOf(item.status.detail || "Open the result before accepting.", 140);
    opensPrompt = "card";
  } else if (isRelease) {
    blockCode = "auth-required";
    requiresAuth = "passkey";
    opensPrompt = surface === "companion" ? "passkey" : "card";
    reason = "Releases need your passkey before completing.";
  } else if (surface === "companion") {
    const windowCovers = assignment !== null && acceptWindowCovers(store, assignment, false, evidenceRoot);
    if (!windowCovers || protectedWork || viewer.passkeyUnlocked !== true) {
      blockCode = "auth-required";
      requiresAuth = "passkey";
      opensPrompt = "passkey";
      reason = protectedWork ? "Protected work — two approvers and a live passkey." : "Needs your passkey — swipe opens the passkey prompt.";
    } else {
      swipeAllowed = true;
    }
  } else {
    // Web: check local-owner eligibility / protected work.
    if (protectedWork) {
      blockCode = "auth-required";
      requiresAuth = "password";
      opensPrompt = "card";
      reason = "Protected work — two approvers and your password on the task page.";
    } else if (viewer.localOwner) {
      const localCheck = localWorkEligible(store, viewer.name, taskId, { act: "complete", changed: null });
      if (!localCheck.ok && localCheck.reason !== "local-mode-off") {
        blockCode = "auth-required";
        requiresAuth = "password";
        opensPrompt = "card";
        reason = localCheck.message;
      } else {
        swipeAllowed = true;
      }
    } else {
      swipeAllowed = true;
    }
  }

  const mainChoice = makeChoice({
    id: "accept",
    label: "Accept",
    consequence: "Accepts the result and marks this task complete.",
    tone: "primary",
    destructive: false,
    swipeAllowed,
    blockCode,
    reason,
    requiresAuth,
    opensPrompt,
    actKind: "accept-result",
    endpoint: `/t/${encodeURIComponent(taskId)}/complete`,
    taskId,
    runId,
    digest: receipt?.digest ?? null,
    withAcceptance: owed !== null,
  });

  const sendBackChoice = sendBackOf({ canAct, alreadyAnswered, notesWaiting, taskId, runId, href, sourceKey });

  const facts: string[] = [];
  if (runId !== null) facts.push(`Build #${runId}`);
  if (item.check === "failed") facts.push("Checks failed");
  else if (owed === null && receipt !== null) facts.push("Ready to accept");
  if (notesWaiting > 0) facts.push(`${notesWaiting} saved ${notesWaiting === 1 ? "note" : "notes"}`);

  const caveats: string[] = [];
  if (hasSecurityFinding) caveats.push("Unresolved security or review blocker on this result.");
  if (requiresNote) caveats.push("Requires an exception reason before accepting.");
  if (notesWaiting > 0) caveats.push(`${notesWaiting} saved review ${notesWaiting === 1 ? "note waits" : "notes wait"} on this result.`);

  const seen = input.withEvidence && lastBuilder && lastBuilder.taskRef === ref?.id ? resultEvidenceOf(store, evidenceRoot, lastBuilder, assignment, now) : {};
  return {
    id: `task:${item.rootId}`,
    kind: "result",
    ...seen,
    ...(surface === "companion" ? resultSize(seen.evidence) : {}),
    source: "needs-you",
    title: item.title,
    ...(surface === "companion" ? { quoted: lastBuilder?.handoff == null ? [] : ["summary"] } : {}),
    summary: oneLineOf(lastBuilder?.handoff ?? item.status.detail ?? "Check the result, then accept it or send it back.", 220),
    project,
    repo: item.repo,
    age,
    at: item.listedAt,
    href,
    chip: "Ready",
    chipTone: "done",
    facts: facts.slice(0, 4),
    caveats,
    swipeAllowed: mainChoice.swipeAllowed,
    blockCode: mainChoice.blockCode,
    reason: mainChoice.reason,
    requiresAuth: mainChoice.requiresAuth,
    mainChoice,
    otherChoices: [sendBackChoice],
    upChoice: null,
    taskId,
    roadmapItemId: null,
    roadmapBoardId: null,
    roadmapVersion: null,
    isPaid: false,
    hasSecurityFinding,
    alreadyAnswered,
    hasUnansweredRequiredQuestion,
  };
}

function buildFindingOrUnblockCard(input: {
  store: Store;
  item: WorkIndexItem;
  now: Date;
  viewer: DecideDeckViewer;
  surface: DecideDeckSurface;
  project: string | null;
  age: string;
}): DecideCard {
  const { store, item, now, viewer, surface, project, age } = input;
  const taskId = item.activeTaskId;
  const href = taskLinkOf({ task: item.rootId });
  const canAct = viewer.role === "approver" && !store.isDemo();
  const actionCode = item.primaryAction?.code ?? null;
  const secFindings = openSecurityFindingsForTask(store, taskId);
  const hasSecurityFinding = secFindings.length > 0;
  const scope = store.getScope(taskId);
  const paid = isScopePaid(store, taskId, scope);

  if (actionCode === "inspect-findings" || hasSecurityFinding) {
    const first = secFindings[0] ?? findingsOfTask(store, taskId).find(f => f.state !== "closed") ?? null;
    const isSec = hasSecurityFinding || (first !== null && isSecurityOrTrustBoundaryFinding(first));
    const blockCode: DecideSwipeBlockCode = !canAct ? "viewer-only" : isSec ? "security-finding" : "needs-review";
    const reason = !canAct
      ? "Your account can view only; an approver decides."
      : isSec
        ? "Security and trust-boundary findings can't be closed by swipe. Open the card to review both sides."
        : "Read both sides of the finding on the task page before closing.";
    return {
      id: `task:${item.rootId}`,
      kind: "finding",
      source: "needs-you",
      title: item.title,
      summary: first ? oneLineOf(first.summary, 220) : item.status.detail,
      ...(surface === "companion" ? { quoted: first ? ["summary"] : [] } : {}),
      project,
      repo: item.repo,
      age,
      at: item.listedAt,
      href: `${href}#findings`,
      chip: "Finding",
      chipTone: "failed",
      facts: first?.file ? [first.file] : ["Review finding"],
      caveats: isSec ? ["Security / trust-boundary finding — never closed by swipe."] : [],
      swipeAllowed: false,
      blockCode,
      reason,
      requiresAuth: "none",
      mainChoice: makeChoice({
        id: "open-finding",
        label: "Open finding",
        tone: "neutral",
        swipeAllowed: false,
        blockCode,
        reason,
        opensPrompt: "card",
        actKind: "open",
        endpoint: `${href}#findings`,
        taskId,
      }),
      otherChoices: [],
      upChoice: null,
      taskId,
      roadmapItemId: null,
      roadmapBoardId: null,
      roadmapVersion: null,
      isPaid: false,
      hasSecurityFinding: isSec,
      alreadyAnswered: false,
      hasUnansweredRequiredQuestion: false,
    };
  }

  // Required task setup fields missing -> unanswered required question.
  if (actionCode === "place-task" || actionCode === "write-scope" || actionCode === "select-agent") {
    const blockCode: DecideSwipeBlockCode = !canAct ? "viewer-only" : "unanswered-question";
    const reason = !canAct
      ? "Your account can view only."
      : "Required task details are missing. Open the card to answer them.";
    return {
      id: `task:${item.rootId}`,
      kind: "unblock",
      source: "needs-you",
      title: item.title,
      summary: oneLineOf(item.status.detail || "Required details are missing.", 220),
      project,
      repo: item.repo,
      age,
      at: item.listedAt,
      href,
      chip: item.chip ?? "Needs you",
      chipTone: "ask",
      facts: [item.primaryAction?.label ?? "Needs input"],
      caveats: [],
      swipeAllowed: false,
      blockCode,
      reason,
      requiresAuth: "none",
      mainChoice: openChoice(href, item.primaryAction?.label ?? "Open task", taskId),
      otherChoices: [],
      upChoice: null,
      taskId,
      roadmapItemId: null,
      roadmapBoardId: null,
      roadmapVersion: null,
      isPaid: false,
      hasSecurityFinding: false,
      alreadyAnswered: false,
      hasUnansweredRequiredQuestion: true,
    };
  }

  // Hold release (Companion requires unlocked passkey; web opens card or unholds).
  if (actionCode === "inspect-hold" || actionCode === "unhold") {
    const ref = store.lookupRef(taskId);
    const holds = ref === null ? [] : store.activeHolds(ref.id, now);
    const hold = (surface === "companion" ? holds.find(h => h.ownerKind === "operator") : null) ?? holds[0] ?? null;
    const inspectOnly = surface === "companion" && (ref === null || refArchived(store, ref.id) || hold?.ownerKind !== "operator"
      || holds.some(h => h.ownerKind === "operator" && h.ownerId !== String(ref.id)));
    const needsPasskey = surface === "companion" && asksPasskey(store, viewer, taskId, "routine");
    const swipeAllowed = canAct && hold !== null && !needsPasskey && !paid;
    const blockCode: DecideSwipeBlockCode | null = !canAct
      ? "viewer-only"
      : paid
        ? "paid"
        : needsPasskey
          ? "auth-required"
          : hold === null
            ? "needs-review"
            : null;
    const reason = !canAct
      ? "Your account can view only."
      : paid
        ? "Releasing this hold starts paid work. Open the card to review."
        : needsPasskey
          ? "Releasing a hold needs your passkey — swipe opens the passkey prompt."
          : hold === null
            ? "Open the task to review the hold."
            : null;
    const mainChoice = inspectOnly ? openChoice(href, "Review task", taskId) : makeChoice({
      id: "unhold",
      label: "Release hold",
      consequence: "Returns this task to the queue.",
      tone: "primary",
      swipeAllowed,
      blockCode,
      reason,
      requiresAuth: needsPasskey ? "passkey" : "none",
      opensPrompt: needsPasskey ? "passkey" : swipeAllowed ? "none" : "card",
      actKind: "unhold-task",
      endpoint: `/t/${encodeURIComponent(taskId)}/unhold`,
      taskId,
      holdId: hold?.id ?? null,
    });
    return {
      id: `task:${item.rootId}`,
      kind: "unblock",
      source: "needs-you",
      title: item.title,
      summary: oneLineOf(hold?.reason ?? item.status.detail ?? "Task is on hold.", 220),
      project,
      repo: item.repo,
      age,
      at: item.listedAt,
      href,
      chip: "On hold",
      chipTone: "ask",
      facts: ["On hold"],
      caveats: [],
      swipeAllowed: mainChoice.swipeAllowed,
      blockCode: mainChoice.blockCode,
      reason: mainChoice.reason,
      requiresAuth: mainChoice.requiresAuth,
      mainChoice,
      otherChoices: [],
      upChoice: null,
      taskId,
      roadmapItemId: null,
      roadmapBoardId: null,
      roadmapVersion: null,
      isPaid: paid,
      hasSecurityFinding: false,
      alreadyAnswered: false,
      hasUnansweredRequiredQuestion: false,
    };
  }

  // Failed build retry.
  if (actionCode === "retry-task") {
    const ref = store.lookupRef(taskId);
    const lastRun = ref === null ? null : store.lastBuilderRun(ref.id);
    const ready = canAct && !paid && lastRun !== null && scope !== null;
    const needsPasskey = ready && surface === "companion" && asksPasskey(store, viewer, taskId, "session");
    const swipeAllowed = ready && !needsPasskey;
    const blockCode: DecideSwipeBlockCode | null = !canAct ? "viewer-only" : paid ? "paid" : lastRun === null || scope === null ? "needs-review" : needsPasskey ? "auth-required" : null;
    const reason = !canAct
      ? "Your account can view only."
      : paid
        ? "Retrying starts paid work. Open the card to review."
        : lastRun === null || scope === null
          ? "Open the task to inspect the failure before retrying."
          : needsPasskey
            ? "Needs your passkey."
            : null;
    const mainChoice = makeChoice({
      id: "retry",
      label: "Retry build",
      consequence: "Queues a fresh attempt on the current plan.",
      tone: "primary",
      swipeAllowed,
      blockCode,
      reason,
      requiresAuth: needsPasskey ? "passkey" : "none",
      opensPrompt: swipeAllowed ? "none" : needsPasskey ? "passkey" : "card",
      actKind: "retry-task",
      endpoint: `/t/${encodeURIComponent(taskId)}/requeue`,
      taskId,
      runId: lastRun?.id ?? null,
      digest: scope?.digest ?? null,
    });
    return {
      id: `task:${item.rootId}`,
      kind: "unblock",
      source: "needs-you",
      title: item.title,
      summary: oneLineOf(item.status.detail || "The last build failed.", 220),
      project,
      repo: item.repo,
      age,
      at: item.listedAt,
      href,
      chip: item.chip ?? "Failed",
      chipTone: "failed",
      facts: lastRun ? [`Build #${lastRun.id}`] : ["Failed"],
      caveats: paid ? ["Uses paid API-key billing."] : [],
      swipeAllowed: mainChoice.swipeAllowed,
      blockCode: mainChoice.blockCode,
      reason: mainChoice.reason,
      requiresAuth: mainChoice.requiresAuth,
      mainChoice,
      otherChoices: [],
      upChoice: null,
      taskId,
      roadmapItemId: null,
      roadmapBoardId: null,
      roadmapVersion: null,
      isPaid: paid,
      hasSecurityFinding: false,
      alreadyAnswered: false,
      hasUnansweredRequiredQuestion: false,
    };
  }

  // Fallback unblock item (sign-in, builder offline, history problem, stopped, etc.) -> open card.
  const blockCode: DecideSwipeBlockCode = !canAct ? "viewer-only" : "needs-review";
  const reason = !canAct ? "Your account can view only." : "Open the card to resolve this item.";
  return {
    id: `task:${item.rootId}`,
    kind: "unblock",
    source: "needs-you",
    title: item.title,
    summary: oneLineOf(item.status.detail || "Needs your attention.", 220),
    project,
    repo: item.repo,
    age,
    at: item.listedAt,
    href,
    chip: item.chip ?? "Needs you",
    chipTone: item.askGroup === "wrong" ? "failed" : "ask",
    facts: item.primaryAction ? [item.primaryAction.label] : [],
    caveats: [],
    swipeAllowed: false,
    blockCode,
    reason,
    requiresAuth: "none",
    mainChoice: openChoice(href, item.primaryAction?.label ?? "Open card", taskId),
    otherChoices: [],
    upChoice: null,
    taskId,
    roadmapItemId: null,
    roadmapBoardId: null,
    roadmapVersion: null,
    isPaid: false,
    hasSecurityFinding: false,
    alreadyAnswered: false,
    hasUnansweredRequiredQuestion: false,
  };
}

function buildAskRowCard(row: HomeAskRow, kind: "release" | "flow" | "unblock", chip: string, canAct: boolean, now: Date, surface: DecideDeckSurface): DecideCard {
  const isRelease = kind === "release";
  const harnessProblemMatch = /^harness-problem:([1-9][0-9]*)$/.exec(row.id);
  if (harnessProblemMatch !== null) {
    const problemId = Number(harnessProblemMatch[1]);
    const blockCode: DecideSwipeBlockCode | null = canAct ? null : "viewer-only";
    const reason = canAct ? null : "Your account can view only.";
    const openOther = makeChoice({
      id: "open",
      label: row.action.label,
      tone: "neutral",
      swipeAllowed: false,
      blockCode: "needs-review",
      reason: "Open the card to inspect the run or system.",
      requiresAuth: "none",
      opensPrompt: "card",
      actKind: "open",
      endpoint: row.href,
    });
    return {
      id: row.id,
      kind,
      source: "needs-you",
      title: row.title,
      summary: row.line ? oneLineOf(row.line, 220) : null,
      project: row.repo ? projectName(row.repo) : null,
      repo: row.repo,
      age: row.at === null ? "" : relativeAge(row.at, now),
      at: row.at,
      href: row.href,
      chip,
      chipTone: "failed",
      facts: [row.action.label],
      caveats: [],
      swipeAllowed: canAct,
      blockCode,
      reason,
      requiresAuth: "none",
      mainChoice: makeChoice({
        id: "dismiss",
        label: "Dismiss",
        tone: "primary",
        swipeAllowed: canAct,
        blockCode,
        reason,
        requiresAuth: "none",
        opensPrompt: "none",
        actKind: "dismiss-harness-problem",
        endpoint: `/harness-problems/${problemId}/dismiss`,
        incidentId: problemId,
      }),
      otherChoices: [openOther],
      upChoice: null,
      taskId: null,
      roadmapItemId: null,
      roadmapBoardId: null,
      roadmapVersion: null,
      isPaid: false,
      hasSecurityFinding: false,
      alreadyAnswered: false,
      hasUnansweredRequiredQuestion: false,
      ...(row.agentQuote === undefined ? {} : { agentQuote: row.agentQuote }),
    };
  }
  const blockCode: DecideSwipeBlockCode = !canAct ? "viewer-only" : isRelease ? "auth-required" : "needs-review";
  const requiresAuth: DecideAuthKind = isRelease && canAct ? "passkey" : "none";
  const reason = !canAct
    ? "Your account can view only."
    : isRelease
      ? surface === "companion"
        ? "Releases need your passkey — swipe opens the passkey prompt."
        : "Releases need your passkey on the release sheet."
      : "Open the card to decide.";
  return {
    id: row.id,
    kind,
    source: "needs-you",
    title: row.title,
    summary: row.line ? oneLineOf(row.line, 220) : null,
    project: row.repo ? projectName(row.repo) : null,
    repo: row.repo,
    age: row.at === null ? "" : relativeAge(row.at, now),
    at: row.at,
    href: row.href,
    chip,
    chipTone: isRelease ? "needs" : kind === "unblock" ? "failed" : "ask",
    facts: [row.action.label],
    caveats: [],
    swipeAllowed: false,
    blockCode,
    reason,
    requiresAuth,
    mainChoice: makeChoice({
      id: "open",
      label: row.action.label,
      tone: "neutral",
      swipeAllowed: false,
      blockCode,
      reason,
      requiresAuth,
      opensPrompt: isRelease && surface === "companion" ? "passkey" : "card",
      actKind: "open",
      endpoint: row.href,
    }),
    otherChoices: [],
    upChoice: null,
    taskId: null,
    roadmapItemId: null,
    roadmapBoardId: null,
    roadmapVersion: null,
    isPaid: false,
    hasSecurityFinding: false,
    alreadyAnswered: false,
    hasUnansweredRequiredQuestion: false,
    ...(row.agentQuote === undefined ? {} : { agentQuote: row.agentQuote }),
  };
}

/** Whether a step's saved request can be read back whole: a tool and its input, as `stepDetail` saved them. */
function readableRequest(detail: string): boolean {
  try {
    const saved: unknown = JSON.parse(detail);
    return typeof saved === "object" && saved !== null && "tool" in saved && typeof saved.tool === "string" && saved.tool !== "" &&
      "input" in saved && typeof saved.input === "object" && saved.input !== null && !Array.isArray(saved.input);
  } catch { return false; }
}

/** Waiting steps of chats this person owns. `ids`: the first of each chat, already admitted for them (work-read.ts).
 * A swipe never allows one: what Toolroll classes as safe runs without asking (turbo-guardrails.ts classifyStep), nothing
 * saved with a waiting step says it is safe, and its words are never guessed from. The card's button allows it, with the
 * whole request on screen; one that can't be read there opens the chat. Every answer goes through the chat's own door
 * (turbo.ts decideStep), which checks the digest, the time and the turn again. */
function stepCards(store: Store, ids: readonly number[], viewer: DecideDeckViewer, now: Date): DecideCard[] {
  if (ids.length === 0) return [];
  const rows = store.handle.prepare(`SELECT s.*, h.title AS chat, h.provider FROM turbo_step s
    JOIN direct_chat_thread h ON h.id = s.thread_id JOIN direct_chat_turn t ON t.id = s.turn_id AND t.status = 'running' AND t.stop_requested_at IS NULL
    WHERE s.state = 'pending' AND s.id IN (SELECT value FROM json_each(?)) ORDER BY s.id`).all(JSON.stringify(ids));
  return rows.flatMap(row => {
    const at = String(row["created_at"]);
    if (expired(at, now)) return [];
    const id = Number(row["id"]), repo = String(row["repo"]), thread = String(row["thread_id"]), digest = String(row["input_digest"]);
    const detail = String(row["detail"]), hidden = Number(row["hidden"]) !== 0, long = detail.length > STEP_ON_CARD;
    const rules = store.approvalRules(repo);
    const everyTime = rules.protectProject || rules.protectedPaths.length > 0;
    const href = `/direct-chats/${thread}`, endpoint = `/engine/direct-chats/${thread}/steps/${id}`;
    const unread = hidden || (!long && !readableRequest(detail)) ? "Toolroll can’t show the full request. Open the chat to answer it."
      : long ? "This request is too long for a card. Open the chat to read it." : null;
    const locked = unread === null && (everyTime || viewer.passkeyUnlocked !== true);
    // Neither answer is a swipe, so an iPhone app that doesn't know steps can't make one out of it.
    const step = { taskId: null, digest, endpoint, swipeAllowed: false, blockCode: "needs-review" } as const;
    const mainChoice = makeChoice({ ...step, id: "allow-step", label: "Allow once", consequence: "Runs this step, and only this one.", actKind: "allow-step",
      reason: unread ?? "Read the request, then tap Allow once.",
      requiresAuth: locked ? "passkey" : "none", opensPrompt: unread !== null ? "card" : locked ? "passkey" : "none" });
    const chat = String(row["chat"] ?? "").trim();
    return [{
      id: `turbo:${id}`, kind: "step", source: "needs-you", title: "Allow this step?", summary: chat === "" ? null : oneLineOf(chat, 220),
      project: projectName(repo), repo, age: relativeAge(at, now), at, href, chip: "Permission", chipTone: "ask", facts: [], caveats: [],
      swipeAllowed: mainChoice.swipeAllowed, blockCode: mainChoice.blockCode, reason: mainChoice.reason, requiresAuth: mainChoice.requiresAuth, mainChoice,
      otherChoices: [makeChoice({ ...step, id: "deny-step", label: "Don’t allow", consequence: "The agent goes on without it.", tone: "neutral", actKind: "deny-step" })],
      upChoice: null, taskId: null, roadmapItemId: null, roadmapBoardId: null, roadmapVersion: null,
      isPaid: false, hasSecurityFinding: false, alreadyAnswered: false, hasUnansweredRequiredQuestion: false, provider: String(row["provider"]),
      ...(unread !== null ? {} : { request: { id, digest, title: String(row["summary"]), reason: String(row["reason"]), detail, hidden, askedAt: at } }),
    }];
  });
}

/** "Send back" with a note, on a result and on a pull request that is ready to merge. */
function sendBackOf(of: { canAct: boolean; alreadyAnswered: boolean; notesWaiting: number; taskId: string; runId: number | null; href: string; sourceKey: string | null }): DecideChoice {
  const { canAct, alreadyAnswered, notesWaiting, taskId, runId } = of;
  const blocked = !canAct || alreadyAnswered || runId === null || notesWaiting > 0;
  return makeChoice({
    id: "send-back",
    label: "Send back",
    consequence: "Opens a note to request a revision.",
    tone: "neutral",
    destructive: false,
    swipeAllowed: !blocked,
    blockCode: !canAct ? "viewer-only" : alreadyAnswered ? "already-answered" : blocked ? "needs-review" : null,
    reason: !canAct
      ? "Your account can view only."
      : alreadyAnswered
        ? "This result was already accepted."
        : notesWaiting > 0
          ? `${notesWaiting} saved ${notesWaiting === 1 ? "note waits" : "notes wait"} on the result. Open it to review before sending back.`
          : runId === null
            ? "No build to send back."
            : null,
    opensPrompt: blocked ? "card" : "note",
    actKind: "send-back-result",
    endpoint: runId === null ? of.href : `/r/${runId}/comment`,
    taskId,
    runId,
    batch: "",
    source: of.sourceKey,
  });
}

/** Pull requests ready to merge now: their checks passed, their full check is clear, and a person here decides (not a
 * workflow, a release or a project that merges by itself). The merge itself is the phone's own (companion/actions.ts
 * taskShip): it reads GitHub again and binds the passkey to the head and base named here. Never "merge anyway". */
function mergeCards(input: BuildDecideDeckInput, merges: readonly ReadyMerge[], projectLabelOf: (repo: string | null) => string | null): DecideCard[] {
  const { store, now, evidenceRoot, viewer } = input;
  return merges.map((merge): DecideCard => {
    const { run, taskId, repo, head, base, method, at, root } = merge;
    limitWorkReuse(); // The saved diff lives on disk.
    const stat = forDisplay(() => terminalDiffView(store.artifactsFor(run).filter(one => one.kind === "diff-stat"), evidenceRoot)?.stat);
    const counted = stat && !("problem" in stat) && stat.head === head ? stat : null;
    const hasSecurityFinding = openSecurityFindingsForTask(store, taskId).length > 0;
    const locked = !hasSecurityFinding && (viewer.passkeySession !== true || !resultSessionAllowed(store, taskId, run, evidenceRoot));
    const error = merge.error === null ? null : oneLineOf(merge.error, 160);
    const href = taskLinkOf({ task: root.id });
    // The commit, branch and way named here are what the phone shows, and all it may merge.
    const mainChoice = makeChoice({
      id: "merge", label: "Merge", consequence: `Merges ${head.slice(0, 7)} into ${base}.`, actKind: "merge", endpoint: `/r/${run}/merge`, taskId, runId: run, digest: head, source: base, optionId: method,
      swipeAllowed: !locked && !hasSecurityFinding, blockCode: hasSecurityFinding ? "security-finding" : locked ? "auth-required" : null,
      reason: hasSecurityFinding ? "A security finding is still open. Open the task to read it before you merge." : locked ? "Needs your passkey." : null,
      requiresAuth: locked ? "passkey" : "none", opensPrompt: hasSecurityFinding ? "card" : locked ? "passkey" : "none",
    });
    const sendBack = sendBackOf({ canAct: true, alreadyAnswered: false, notesWaiting: store.liveDiffComments(run).length, taskId, runId: run, href, sourceKey: revisionSourceOf(store.getRun(run)?.scopeDigest ?? null) });
    return {
      id: `merge:${run}`, kind: "merge", source: "needs-you", title: root.title, summary: null, project: projectLabelOf(repo), repo, age: relativeAge(at, now), at, href,
      chip: "Ready to merge", chipTone: "ask", facts: [`Into ${base}`, head.slice(0, 7)], caveats: error === null ? [] : [`Last try: ${error}`],
      swipeAllowed: mainChoice.swipeAllowed, blockCode: mainChoice.blockCode, reason: mainChoice.reason, requiresAuth: mainChoice.requiresAuth, mainChoice, otherChoices: [sendBack], upChoice: null,
      taskId, ...(root.id === taskId ? {} : { rootId: root.id }), roadmapItemId: null, roadmapBoardId: null, roadmapVersion: null,
      isPaid: false, hasSecurityFinding, alreadyAnswered: false, hasUnansweredRequiredQuestion: false,
      ...(counted === null || counted.fileCount === 0 ? {} : { size: countOf(counted.fileCount, "file") + (counted.additions + counted.deletions === 0 ? "" : `, +${counted.additions} −${counted.deletions}`) }),
    };
  });
}

/** The agent behind each task's card: its newest build or plan, else the agent chosen for it. One statement. */
function agentsOf(store: Store, cards: readonly DecideCard[]): Map<string, string> {
  const tasks = cards.flatMap(card => card.taskId === null ? [] : [card.taskId]);
  if (tasks.length === 0) return new Map();
  return new Map(store.handle.prepare(`SELECT t.external_id AS id, COALESCE((SELECT provider FROM run WHERE task_ref = t.id AND role <> 'reviewer' ORDER BY id DESC LIMIT 1),
      t.agent_provider, t.plan_provider) AS provider FROM task_ref t WHERE t.backend = 'built-in' AND t.external_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(tasks))
    .flatMap(row => typeof row["provider"] === "string" ? [[String(row["id"]), row["provider"]] as const] : []));
}

function readRoadmapInboxCards(
  store: Store,
  viewer: DecideDeckViewer,
  project: string | null,
  projects: readonly { path: string; name: string }[],
  now: Date,
): { cards: DecideCard[]; totalCount: number } {
  const canEdit = viewer.role === "approver" && !store.isDemo();
  const roadmapAccess: RoadmapViewerAccess = {
    person: viewer.name,
    repos: viewer.repos,
    includeUnscoped: viewer.includeUnscoped ?? (viewer.repos === null),
    canEdit,
    canPromote: canEdit,
  };

  // Discover all boards visible to this viewer (global + any project board matching filter).
  const boardRows = store.handle.prepare("SELECT id, repo, config_json FROM roadmap_board ORDER BY CASE WHEN id = 'global' THEN 0 ELSE 1 END, id ASC").all() as { id: string; repo: string | null; config_json: string | null }[];
  const boardIds: string[] = [];
  if (boardRows.length === 0) {
    boardIds.push(ROADMAP_GLOBAL_BOARD_ID);
  } else {
    for (const row of boardRows) {
      if (row.repo !== null && !repoVisibleTo(roadmapAccess, row.repo)) continue;
      if (project !== null && row.repo !== null && row.repo !== project) continue;
      boardIds.push(row.id);
    }
    if (!boardIds.includes(ROADMAP_GLOBAL_BOARD_ID)) boardIds.unshift(ROADMAP_GLOBAL_BOARD_ID);
  }

  const singleProjectRepo = project ?? (projects.length === 1 ? projects[0]!.path : null);
  const cards: DecideCard[] = [];
  const seenItems = new Set<string>();
  let totalCount = 0;

  for (const boardId of boardIds) {
    const board = readRoadmapBoard(store, roadmapAccess, now, {
      boardId,
      ...(project !== null ? { repo: project } : {}),
      perColumnLimit: MAX_DECK_ROADMAP,
    });
    if (board === null) continue;

    const inboxCol = board.columns.find(c => c.id === board.board.agentInboxColumnId)
      ?? board.columns.find(c => c.role === "inbox")
      ?? null;
    if (inboxCol === null || inboxCol.totalCount === 0) continue;
    totalCount += inboxCol.totalCount;
    if (cards.length >= MAX_DECK_ROADMAP || inboxCol.items.length === 0) continue;

    const nextUpCol = board.columns.find(c => c.role === "next_up") ?? null;

    // Load schemas for required-field checks.
    const rawBoard = store.handle.prepare("SELECT config_json FROM roadmap_board WHERE id = ?").get(boardId) as { config_json?: string | null } | undefined;
    const colSummaries: RoadmapColumnSummary[] = board.columns.length > 0
      ? board.columns.map(c => ({ id: c.id, name: c.name, role: c.role, wipLimit: c.wipLimit, position: c.position }))
      : [...ROADMAP_DEFAULT_COLUMNS.map(c => ({ id: c.id, name: c.name, role: c.role, wipLimit: null, position: c.position }))];
    const parsedConfig = parseBoardConfig(rawBoard?.config_json, colSummaries);
    const allSchemas: readonly RoadmapSchemaDef[] = [...ROADMAP_BUILTIN_SCHEMAS, ...parsedConfig.schemas];
    const schemaById = new Map(allSchemas.map(s => [s.id, s]));

    for (const item of inboxCol.items) {
      if (cards.length >= MAX_DECK_ROADMAP) break;
      if (seenItems.has(item.id) || item.archivedAt !== null) continue;
      seenItems.add(item.id);

      const numId = Number(item.id.slice(3));
      const rawRow = Number.isInteger(numId)
        ? store.handle.prepare("SELECT body, fields_json FROM roadmap_item WHERE id = ?").get(numId) as { body?: string; fields_json?: string } | undefined
        : undefined;
      const bodyText = typeof rawRow?.body === "string" && rawRow.body.trim() !== "" ? oneLineOf(rawRow.body, 220) : null;
      const schemaDef = schemaById.get(item.schemaId);
      const storedFields = readStoredItemFields(rawRow?.fields_json, item.schemaId, parsedConfig.schemas).fields;
      let requiredMissing = false;
      if (schemaDef !== undefined) {
        for (const f of schemaDef.fields) {
          if (f.required && (storedFields[f.name] === undefined || storedFields[f.name]!.trim() === "")) {
            requiredMissing = true;
            break;
          }
        }
      }

      const actorLabel = item.actor.agent ? `${item.actor.person} via ${item.actor.agent}` : item.actor.person;
      cards.push(evaluateRoadmapInboxCard({
        item: {
          id: item.id,
          version: item.version,
          boardId: item.boardId,
          columnId: item.columnId,
          repo: item.repo,
          title: item.title,
          bodyPreview: bodyText,
          priority: item.priority,
          schemaId: item.schemaId,
          labels: item.labels,
          fields: storedFields,
          requiredMissing,
          hasLinkedTasks: item.linkedTasks.length > 0 || item.extraTasksCount > 0,
          archivedAt: item.archivedAt,
          actorLabel,
          createdVia: item.createdVia,
          provenance: item.contentProvenance,
          createdAt: item.createdAt,
        },
        nextUpColumnId: nextUpCol?.id ?? null,
        project: item.repo ? projectName(item.repo) : null,
        age: relativeAge(item.createdAt, now),
        canEdit,
        canPromote: canEdit,
        singleProjectRepo,
      }));
    }
  }

  return { cards, totalCount: Math.max(totalCount, cards.length) };
}

/** A card's words are often an agent's or come from outside: one line each, with nothing hidden in them. */
function shownCard(card: DecideCard): DecideCard {
  const line = (text: string) => visibleWords(text);
  const words = <T extends string | null>(text: T) => (text === null ? null : visibleWords(text)) as T;
  const choice = <T extends DecideChoice | null>(one: T) => (one === null ? null : { ...one, label: line(one.label), consequence: words(one.consequence) }) as T;
  return { ...card, title: line(card.title), summary: words(card.summary), project: words(card.project), facts: card.facts.map(line), caveats: card.caveats.map(line),
    mainChoice: choice(card.mainChoice), otherChoices: card.otherChoices.map(choice), upChoice: choice(card.upChoice),
    ...(card.risk === undefined ? {} : { risk: line(card.risk).slice(0, 160) }),
    ...(card.terms === undefined ? {} : { terms: line(card.terms) }),
    ...(card.agentQuote == null ? {} : { agentQuote: { ...card.agentQuote, attribution: line(card.agentQuote.attribution), text: visibleWords(card.agentQuote.text, true) } }) };
}

/** The deck has its own scope and cursor, distinct from the Work list's Deck shortcut. */
export function deckPage(input: BuildDecideDeckInput) {
  const { store, now, evidenceRoot, project, viewer } = input;
  const cursor = input.cursor?.trim() || null;
  const includeUnplaced = viewer.includeUnscoped ?? (viewer.repos === null);
  const access: WorkSummaryAccess = {
    principal: "operator",
    repos: viewer.repos === null ? null : [...viewer.repos],
    includeUnplaced,
    viewer: viewer.name,
  };

  const options = {
    view: "needs-you",
    limit: MAX_DECK_NEEDS,
    ...(cursor !== null ? { cursor } : {}),
    ...(input.order === undefined ? {} : { order: input.order }),
    project,
    root: evidenceRoot,
  } as const;
  return { cursor, access, options, needsPage: workIndexPage(store, now, access, options) };
}

/** Build the ordered "Swipe to decide" deck for a signed-in person. Read-only. */
export function buildDecideDeck(input: BuildDecideDeckInput): DecideDeckRead {
  const { store, now, evidenceRoot, project, projects, viewer, surface } = input;
  const { cursor, access, needsPage } = deckPage(input);
  const canAct = viewer.role === "approver" && !store.isDemo();
  const multi = project === null && projects.length > 1;
  const projectLabelOf = (repo: string | null): string | null =>
    multi || repo === null ? (repo === null ? "Unplaced" : projectName(repo)) : projectName(repo);

  let history: ReturnType<typeof finishedWork> | undefined;
  const finished = () => history ??= finishedWork(store);
  const needsCards: DecideCard[] = [];
  const seenRoots = new Set<string>();
  let leads = 0;

  // Linked tasks are one card on the phone, the one that leads them, as on its list and in its counts (for-you.ts).
  const linked = surface === "companion" ? workForYou(store, now, access, { project }) : null;
  const groups = (linked?.groups ?? []).filter(one => project === null || one.repo === project);
  const heads = new Set(groups.map(one => one.id)), promoted = new Set(groups.filter(one => one.promoted).map(one => one.id));
  const said = new Set(groups.flatMap(one => one.grouped).filter(id => !heads.has(id)));
  const onPage = new Map(needsPage.items.map(item => [item.rootId, item]));
  const leading = cursor !== null ? [] : groups.flatMap(one => onPage.get(one.id) ?? workIndexTask(store, one.id, now, access, evidenceRoot) ?? []);
  // When each task's ask began, to tell which ones this person has opened since.
  const asked = new Map<string, { taskId: string; rootId: string; at: string }>();

  for (const item of [...leading, ...needsPage.items.filter(one => !heads.has(one.rootId))]) {
    if (item.archived !== undefined || !(item.status.views.includes("needs-you") || heads.has(item.rootId)) || said.has(item.rootId) || seenRoots.has(item.rootId)) continue;
    seenRoots.add(item.rootId);
    if (cursor === null && heads.has(item.rootId)) leads++;
    asked.set(item.activeTaskId, { taskId: item.activeTaskId, rootId: item.rootId, at: item.listedAt });
    const proj = projectLabelOf(item.repo);
    const age = relativeAge(item.listedAt, now);
    const action = item.primaryAction;

    // 1. Release tasks
    if (item.askGroup === "release" && canAct) {
      const rel = releaseAskOf(store, item.activeTaskId);
      const href = releaseSheetHref(item.activeTaskId);
      needsCards.push(buildAskRowCard(
        {
          id: `task:${item.rootId}`,
          title: item.title,
          href,
          repo: item.repo,
          at: item.listedAt,
          line: rel?.refusal ?? (rel ? `Version ${rel.version} waits for your approval.` : item.status.detail),
          action: { label: "Review the release", href },
        },
        "release",
        "Release",
        canAct,
        now,
        surface,
      ));
      continue;
    }

    // 2. Open agent questions / decisions
    const decisionId = action?.target.decisionId ?? null;
    const decision = decisionId !== null ? store.getDecision(decisionId) : (action?.code === "answer-decision" || item.askGroup === "answer" ? openDecisionsForTask(store, item.activeTaskId)[0] ?? null : null);
    if (decision !== null && (action?.code === "answer-decision" || item.askGroup === "answer")) {
      needsCards.push(evaluateDecisionCard({
        decision,
        taskId: item.activeTaskId,
        taskTitle: item.title,
        repo: item.repo,
        project: proj,
        age,
        canAct,
        surface,
        ...(surface === "companion" ? { asksPasskey: asksPasskey(store, viewer, item.activeTaskId, "routine") || store.proofAcceptance(decision.run)?.note != null } : {}),
      }));
      continue;
    }

    // 3. Plan approvals
    if (action?.code === "approve-scope" || item.askGroup === "approve" || promoted.has(item.rootId)) {
      needsCards.push(buildPlanCard({
        store, evidenceRoot, finished,
        item,
        now,
        viewer,
        surface,
        project: proj,
        age,
        ...(input.closedDoor === undefined ? {} : { closedDoor: input.closedDoor }),
        ...(input.planAuthPreview === undefined ? {} : { planAuthPreview: input.planAuthPreview }),
      }));
      continue;
    }

    // 4. Finished results waiting for review
    if (action?.code === "open-result" || item.askGroup === "review") {
      needsCards.push(buildResultCard({
        withEvidence: input.withEvidence ?? true,
        store,
        item,
        now,
        evidenceRoot,
        access,
        viewer,
        surface,
        project: proj,
        age,
      }));
      continue;
    }

    // 5. Findings and unblock tasks
    needsCards.push(buildFindingOrUnblockCard({
      store,
      item,
      now,
      viewer,
      surface,
      project: proj,
      age,
    }));
  }

  // Non-task Needs-you asks (held publications, flow cards, blocked projects, setup steps).
  const asks = input.asks ?? NO_HOME_ASKS;
  const askCards: DecideCard[] = [];
  if (canAct) {
    // Only the phone answers a chat's step from its card. The other apps show it in the chat.
    if (surface === "companion") askCards.push(...stepCards(store, (asks.turbo ?? []).map(one => Number(one.id.slice("turbo:".length))), viewer, now));
    for (const h of asks.held) askCards.push(buildAskRowCard(h, "release", "Release", canAct, now, surface));
    for (const f of asks.flows) askCards.push(buildAskRowCard(f, "flow", "Flow", canAct, now, surface));
    for (const p of asks.projects ?? []) askCards.push(buildAskRowCard(p, "unblock", "Folder access", canAct, now, surface));
    for (const h of asks.harnessProblems ?? []) askCards.push(buildAskRowCard(h, "unblock", "Harness problem", canAct, now, surface));
    for (const s of asks.setup) {
      if (s.key === "builder" && needsPage.builderWaits > 0) continue;
      askCards.push(buildAskRowCard(s, "unblock", "Setup", canAct, now, surface));
    }
  }

  const merges = surface === "companion" && canAct && cursor === null ? readyMerges(store, now, access, viewer.name, project) : [];
  if (surface === "companion") {
    needsCards.push(...mergeCards(input, merges, projectLabelOf));
    const agents = agentsOf(store, needsCards);
    for (const card of needsCards) {
      const provider = card.taskId === null ? undefined : agents.get(card.taskId);
      if (provider !== undefined) card.provider = provider;
    }
    // Which ones this person has opened since they asked, by the badge's own rule. One put off on the phone leaves the badge only if it was in it.
    const seen = seenTasks(store, viewer.name, [...asked.values(), ...merges]);
    for (const card of [...needsCards, ...askCards]) {
      if (card.kind === "step" ? openedSince(store, viewer.name, "direct:" + card.href.slice("/direct-chats/".length), card.at ?? "")
        : card.taskId !== null && seen.has(card.taskId)) card.seen = true;
      const root = card.taskId === null ? undefined : asked.get(card.taskId)?.rootId;
      if (root !== undefined && root !== card.taskId) card.rootId = root;
      const why = passkeyFor(store, card);
      if (why !== undefined) card.passkeyFor = why;
    }
  }
  let pageNeedsCards = cursor === null ? [...needsCards, ...askCards] : needsCards;
  // As the list mixes them: linked tasks first, then everything by when it began waiting.
  if (cursor === null && input.order !== undefined) {
    const lead = needsCards.slice(0, leads), way = input.order === "oldest" ? 1 : -1;
    pageNeedsCards = [...lead, ...pageNeedsCards.slice(lead.length).sort((a, b) =>
      a.at === null || b.at === null ? Number(a.at === null) - Number(b.at === null) : way * a.at.localeCompare(b.at))];
  }
  const roadmap = readRoadmapInboxCards(store, viewer, project, projects, now);
  const roadmapCards = cursor === null ? roadmap.cards : [];
  const cards = [...pageNeedsCards, ...roadmapCards];
  const tasks = needsPage.totals["needs-you"];
  const grouped = linked === null ? null : forYouView(linked, { project, rows: tasks, name: () => null, first: false });
  const needsTotal = Math.max(pageNeedsCards.length, (grouped?.count ?? tasks) + askCards.length + merges.length);
  const roadmapTotal = roadmap.totalCount;
  const totalCount = needsTotal + roadmapTotal;
  const nextCursor = needsPage.nextCursor;
  const hasMore = nextCursor !== null || (cursor === null && roadmapCards.length < roadmapTotal);
  const scopeName = project === null
    ? "All projects"
    : projects.find(one => one.path === project)?.name ?? projectName(project);

  return {
    version: ENGINE_API_VERSION,
    generatedAt: now.toISOString(),
    project,
    projectName: scopeName,
    totalCount,
    needsYouCount: needsTotal,
    roadmapInboxCount: roadmapTotal,
    canAct,
    undoWindowMs: DECIDE_UNDO_WINDOW_MS,
    room: "workspace",
    ...(hasMore ? { hasMore: true } : {}),
    ...(nextCursor !== null ? { nextCursor } : {}),
    cards: cards.map(shownCard),
  };
}
