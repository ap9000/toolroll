import { newTaskSent } from "../lead-sent.js";
import { workflowOperation } from "../chat-actions.js";
/**
 * Pure non-HTML chat projections, state types, and constants shared across
 * server/chat, server/live, companion/chat, and engine-api.
 */
import { projectName } from "../project.js";
import { displayLeadMessages, proposalsFor } from "../lead-display.js";
import { createHash } from "node:crypto";
import type { TaskOrigin } from "../task-source.js";
import type { AssignmentSnapshot } from "../assignment.js";
import { handoffIntentTerms, parseHandoffIntentInput } from "../agent-handoff.js";
import { assignmentCardOf } from "../assignment-presentation.js";
import type {
  BrowserActionCard,
  BrowserCardBlock,
  BrowserCardSpan,
  BrowserCoordinatorProposal,
  BrowserFamilyHistory,
  BrowserFocusTask,
  BrowserMessage,
  BrowserReplyBlock,
  BrowserReplyInline,
  BrowserThreadExtra,
} from "../browser-workspace.js";
import { publicCard, cardOfProposal, cardPlainOf, cardsFirst, isCardProposal } from "../chat-card.js";
import { CHAT_ACTIONS, sharedActionNeedsReview, sharedActionPayload, sharedActionReviewPath } from "../chat-actions.js";
import { CHAT_CONTROLS, chatControlHref, isChatControl } from "../chat-controls.js";
import { CHAT_TASK_ACTIONS, isChatTaskAction } from "../chat-task-actions.js";
import { isCheckLevel } from "../check-levels.js";
import type { ModelPrice } from "../converse.js";
import { closedQuestionReason } from "../decision.js";
import type { DispatchDiagnosis } from "../dispatch.js";
import { firstTaskJourney } from "../first-run.js";
import { FLOW_HREF } from "../flow-engine.js";
import { passwordlessRendering } from "../html.js";
import { PROPOSAL_WAIT_REASON, proposalActGate } from "../lead-doors.js";
import type { LeadLiveStep } from "../lead-progress.js";
import type { LeadQueueRow } from "../lead-queue.js";
import type { LiveReply } from "../live-reply.js";
import { shownWork, WAITING_FOR_ANSWER, type LeadWorkLog } from "../lead-work.js";
import type { FailureExplanation } from "../needs-you.js";
import { oneLineOf } from "../plain-words.js";
import { replyPieces, shapeReply } from "../reply-shape.js";
import { completionReceiptData, type CompletionReceiptView } from "../result-projection.js";
import type { Scope } from "../scope.js";
import type {
  ChatConfig,
  CheckProgress,
  CoordinatorProposal,
  Decision,
  DirectChatProviderId,
  LeadAsk,
  LeadMessage,
  LeadProposal,
  LeadTurn,
  Publication,
  RepairChainRow,
  Store,
  SubscriptionChatProviderId,
  TaskFamily,
  TaskState,
} from "../store.js";
import type { TaskControlView } from "../task-control.js";
import { safePrUrl } from "../task-link.js";
import {
  agentsSummaryWords,
  consentDoorOf,
  sizeConsequence,
  type MilestoneProgressView,
  type PlanContractView,
  type PlanRevisionLedgerView,
  type RevisionView,
  type RouteView,
} from "../task-projection.js";
import { assignmentStageOf, stageOfCode } from "../task-status.js";
import type { TeamChatProviderResolver } from "../team-chat-authorization.js";
import type { TeamSnapshot } from "../team-contract.js";
import { buildProgressOf, type DisplayStatus } from "../workspace-projection.js";
import { relativeAge } from "./chrome-helpers.js";
import { chatResultHref, taskChatHref, taskHref } from "./http.js";
import { requestContext } from "./request-context.js";
import { approvalSheetPartsData, decisionCardData, planRevisionLedgerData, profileWordsPlain, taskControlData } from "./task-view-data.js";
import { flowReviewLabel } from "../flows.js";
import { draftedLines } from "../workflow-card-data.js";

/** The installation fact that the lead was turned on by default, once (its value: the provider). */
export const LEAD_BY_DEFAULT_FACT = "lead-on-by-default";
/** The installation fact that the phone card was put away. */
export const PHONE_CARD_FACT = "phone-card-dismissed";


/** The task composer's modes (console v2), as the words the lead reads for that one turn. */
export type TaskComposerMode = "build" | "plan" | "answer";
export const TASK_COMPOSER_MODES: Record<TaskComposerMode, string> = {
  build: "The operator chose Build: if they ask for a change to the result, read it with get_result and propose a revision of this task with propose_review (operation revise) for them to confirm. Nothing builds until they confirm the card.",
  plan: "The operator chose Plan only: answer with a short plan for what they ask. Do not propose a revision, a new task or any other action this turn.",
  answer: "The operator chose Just answer: answer from what you can read. Do not propose any action this turn.",
};

/** The decisions the cards on a page name, for the answer card's consequences and the builder's recommendation. */
export function decisionsFor(store: Store, proposals: readonly { kind: string; payload: Record<string, unknown> }[]): Map<number, Decision> {
  const out = new Map<number, Decision>();
  for (const one of proposals) {
    if (one.kind !== "answer" || typeof one.payload["decision"] !== "number") continue;
    const decision = store.getDecision(one.payload["decision"]);
    if (decision !== null) out.set(decision.id, decision);
  }
  return out;
}

export const REPLACED_THREAD_DIVIDER = "New conversation — the projects I can reach changed";

/** A conversation shown before it exists (quiet page visits): its page binds sends to this session id, and the first
 * send starts the conversation (chatSend). A visit never starts one. */
export const NOT_STARTED_SESSION = 0;

/** Live replies (chat streaming): per thread, the turn being answered —
 * each step's tools in plain words and its text as it is written. Memory
 * only and display only; the saved turn stays the record. */
export type LiveTurn = {
  automatic?: boolean;
  steps: LeadLiveStep[];
  done: boolean;
  ok: boolean;
  listeners: Set<() => void>;
  expiry?: NodeJS.Timeout;
  turn?: number;
  startedAt?: number;
  endedAt?: number;
  stepAt?: number[];
  confirmed?: boolean[];
  reply?: LiveReply;
  /** The rows every surface draws (lead-work.ts). */
  work?: LeadWorkLog;
};

export type ChatEnablement =
  | { ok: true; billing: "metered"; config: ChatConfig & { provider: DirectChatProviderId }; key: string; keySource: "environment" | "stored"; price: ModelPrice; credentialKey: string }
  | { ok: true; billing: "subscription"; config: ChatConfig & { provider: SubscriptionChatProviderId }; key: null; keySource: null; price: null; credentialKey: string }
  | { ok: false; code: "demo" | "unscoped" | "roots" | "unresolved" | "empty" | "unconfigured" | "unpriced" | "no-key"; why: string };

/** Fixed destinations only. Native clients supply the navigation, never a server-provided URL. */
export function chatRecovery(code: Extract<ChatEnablement, { ok: false }>["code"], why: string, operator: boolean):
  { problem: string; recovery?: "lead" | "projects" | "demo" } {
  switch (code) {
    case "demo": return { problem: why, recovery: "demo" };
    case "unconfigured": case "no-key": case "unpriced":
      return operator ? { problem: why, recovery: "lead" } : { problem: "Ask a workspace operator to set up the Lead." };
    case "empty": case "roots": case "unscoped": case "unresolved":
      return operator ? { problem: why, recovery: "projects" } : { problem: "Ask a workspace operator to check your project access." };
  }
}

/** The lead thread a change in reachable projects closed (mate arc ruling 9): its saved words and card outcomes, never continued. */
export type ReplacedThread = { messages: LeadMessage[]; proposals: LeadProposal[]; decisions: Map<number, Decision> };

export type TaskChatFocus = {
  executionId: string;
  failure?: FailureExplanation | null;
  guide?: boolean;
  family: TaskFamily;
  historyData: BrowserFamilyHistory | null;
  status: DisplayStatus;
  assignment: AssignmentSnapshot | null;
  id: string;
  title: string;
  state: TaskState;
  project: string | null;
  now: Date;
  dispatch: DispatchDiagnosis | null;
  scope: "none" | "needs approval" | "approved";
  plan: "requested" | "drafted" | null;
  planRevisions: PlanRevisionLedgerView | null;
  milestoneProgress: MilestoneProgressView[] | null;
  claimed: boolean;
  liveRun: { id: number; runner: string; startedAt: string; phase: string | null } | null;
  checkProgress: CheckProgress | null;
  control: TaskControlView;
  route: RouteView | null;
  approval: {
    scope: Scope;
    nonce: string;
    digest: string;
    planDocument: string | null;
    planContract: PlanContractView | null;
    deliverable: "branch" | "report";
    revision: RevisionView | null;
    coordinator: { label: string; filedAgo: string | null } | null;
    origin?: TaskOrigin | null;
    repairChain: RepairChainRow | null;
    releaseCiRunning?: boolean;
    summary?: import("../approval-summary.js").ApprovalSummary | null;
  } | null;
  decisions: (Decision & { taskId: string; repo: string | null; provider?: string | null })[];
  publication: Publication | null;
  result: CompletionReceiptView | null;
};

function chatStatusSentence(focus: TaskChatFocus): string | undefined {
  if (focus.state === "failed" && focus.failure != null) return [focus.failure.line, focus.failure.evidence].filter(Boolean).join(" ");
  const steps = focus.liveRun === null ? null : buildProgressOf(focus.milestoneProgress);
  return steps === null ? undefined : steps.line;
}

export function taskChatFocusData(
  focus: TaskChatFocus,
  csrf: string,
  fragment = false,
  inert = false,
  approvalHref = taskChatHref(focus.id) + "#task-chat-action",
): BrowserFocusTask {
  const receiptLeads = focus.state === "done" && focus.result !== null;
  const approvalLeads = focus.dispatch?.action === "approve-scope" ||
    (focus.assignment?.primaryAction?.code === "approve-scope" && focus.assignment.primaryAction.target.taskId === focus.executionId);
  const folded = focus.approval !== null && !approvalLeads;
  const approvalData: BrowserFocusTask["approval"] = (() => {
    const app = focus.approval;
    if (focus.plan === "requested" || app === null) return null;
    if (inert) return { kind: "finish-chat", folded };
    if (fragment) return { kind: "review-link", href: approvalHref, folded };
    if (app.revision !== null && "problem" in app.revision) {
      return { kind: "revision-problem", problem: app.revision.problem, taskHref: `${taskHref(focus.id)}#approve`, folded };
    }
    const door = consentDoorOf(app.scope, focus.route);
    if (!door.open) {
      return {
        kind: "consent-closed",
        title: door.title,
        why: door.why,
        href: `${taskHref(focus.id)}#${door.road === "agents" ? "agents" : "scope"}`,
        actionLabel: door.road === "agents" ? "Change the agents →" : "Edit the plan →",
        folded,
      };
    }
    if (app.nonce === "") {
      return { kind: "unresolved-profile", note: profileWordsPlain(app.scope), taskHref: `${taskHref(focus.id)}#scope`, folded };
    }
    const returnTo = taskChatHref(focus.id);
    const parts = approvalSheetPartsData({
      surface: "chat",
      action: `${taskHref(focus.executionId)}/approve`,
      csrf,
      nonce: app.nonce,
      digest: app.digest,
      returnTo,
      scope: app.scope,
      summary: app.summary ?? null,
      planDocument: app.planDocument,
      planContract: app.planDocument === null ? null : app.planContract,
      revision: app.revision,
      revisionSourceHref: app.revision === null ? "" : chatResultHref(focus.id, app.revision.sourceRun),
      repairChain: app.repairChain,
      route: focus.route,
      coordinator: app.coordinator,
      origin: app.origin ?? null,
      deliverable: app.deliverable,
      releaseCiRunning: app.releaseCiRunning === true,
      rebuild: focus.assignment?.need != null && "key" in focus.assignment.need && focus.assignment.need.key === "replan" ? focus.assignment.need.build : null,
      editHref: `${taskHref(focus.id)}?edit=plan#plan-editor`,
      notNowHref: "/chat",
      sticky: false,
      earlier: { active: focus.assignment?.earlierActive ?? 0, running: focus.assignment?.earlierRunning ?? 0 },
      edit: null,
    });
    return {
      kind: "sheet",
      action: `${taskHref(focus.executionId)}/approve`,
      digest: app.digest,
      nonce: app.nonce,
      returnTo,
      sheet: parts.sheetData,
      passwordless: passwordlessRendering(),
      folded,
    };
  })();
  const polling = !inert && ((focus.approval === null || focus.plan === "requested") && focus.state !== "done" && focus.state !== "cancelled" || focus.control.kind === "stopping" || focus.control.kind === "stop");
  const publication = focus.publication;
  const prUrl = publication === null ? null : safePrUrl(publication.prUrl);
  return {
    id: focus.id,
    executionId: focus.executionId,
    title: focus.title,
    live: polling ? { room: `task:${encodeURIComponent(focus.family.root.id)}` } : null,
    approvalDigest: focus.approval?.digest ?? "",
    planState: focus.plan ?? "",
    journey: focus.guide === true && focus.state !== "cancelled"
      ? firstTaskJourney(
          focus.assignment !== null
            ? assignmentStageOf(focus.assignment, { token: focus.status.token }, focus.plan === "requested" && focus.approval === null)
            : stageOfCode(focus.status.token, { planning: focus.plan === "requested" && focus.approval === null }),
          focus.scope === "approved",
          focus.state === "done",
        )
      : null,
    assignment: focus.assignment === null ? null : {
      rootId: focus.assignment.rootId,
      card: assignmentCardOf(focus.assignment, {
        workStatus: focus.status,
        hideAction: focus.approval !== null && approvalLeads,
        ...(receiptLeads ? { resultHref: chatResultHref(focus.id, focus.result!.runId) } : {}),
      }),
    },
    assignmentSentence: chatStatusSentence(focus) ?? null,
    resultHref: receiptLeads ? chatResultHref(focus.id, focus.result!.runId) : null,
    status: focus.status,
    hideStatusAction: focus.approval !== null && approvalLeads,
    liveRunId: focus.liveRun?.id ?? null,
    dispatch: focus.dispatch,
    receipt: receiptLeads ? completionReceiptData(focus.result!, focus.id, "chat", focus.status, focus.assignment, focus.assignment === null) : null,
    checkProgress: focus.checkProgress,
    control: taskControlData(focus.control, focus.executionId, "chat", inert),
    agentsStrip: focus.route === null ? null : {
      unreadable: focus.route.kind === "unreadable",
      summary: agentsSummaryWords(focus.route),
      taskId: focus.executionId,
    },
    milestoneProgress: focus.milestoneProgress === null ? null : focus.scope !== "approved"
      ? focus.milestoneProgress.map(one => ({ ...one, planned: true as const }))
      : focus.milestoneProgress,
    planRevisions: planRevisionLedgerData(focus.planRevisions, focus.executionId, csrf),
    approval: approvalData,
    history: focus.historyData ?? null,
    decisions: focus.decisions.map(one => ({
      id: one.id,
      question: one.question,
      recap: oneLineOf(one.recap, 160),
      linkOnly: focus.approval !== null || inert,
      href: focus.approval !== null || inert ? `/d/${one.id}?return=${encodeURIComponent(taskChatHref(focus.id))}` : null,
      card: focus.approval !== null || inert ? null : decisionCardData({ ...one, taskId: focus.id, repo: one.repo }, focus.now, false, taskChatHref(focus.id), false, one.provider ?? null),
    })),
    previousResult: focus.result !== null && !receiptLeads ? completionReceiptData(focus.result, focus.id, "chat") : null,
    publication: publication === null ? null : {
      prNumber: publication.prNumber,
      prUrl,
      state: publication.state,
      lastCheckState: publication.lastCheckState,
    },
  };
}

function renderChatBlocks(raw: string, asked?: string): BrowserReplyBlock[] {
  const inline = (line: string): BrowserReplyInline[] => replyPieces(line);
  const text = shapeReply(raw, { structured: true, appOrigin: requestContext.getStore()?.appOrigins ?? null, ...(asked === undefined ? {} : { asked }) });
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: BrowserReplyBlock[] = [];
  let paragraph: string[] = [];
  let list: { ordered: boolean; items: { value?: number; pieces: BrowserReplyInline[] }[] } | null = null;
  const flushParagraph = (): void => {
    if (paragraph.length === 0) return;
    out.push({ kind: "paragraph", lines: paragraph.map(inline) });
    paragraph = [];
  };
  const closeList = (): void => {
    if (list === null) return;
    out.push({ kind: "list", ordered: list.ordered, items: list.items });
    list = null;
  };
  let fence: { lang: string; lines: string[] } | null = null;
  const closeFence = (): void => {
    const open = fence;
    if (open === null) return;
    out.push({ kind: "code", lang: open.lang, code: open.lines.join("\n") });
    fence = null;
  };
  for (const line of lines) {
    const open = fence;
    if (open !== null) {
      if (/^\s{0,3}```\s*$/.test(line)) closeFence(); else open.lines.push(line);
      continue;
    }
    const fenceMark = /^\s{0,3}```\s*([A-Za-z0-9_+.#-]{0,24})\s*$/.exec(line);
    if (fenceMark !== null) { flushParagraph(); closeList(); fence = { lang: fenceMark[1]!, lines: [] }; continue; }
    const bullet = /^\s*[-*]\s+(.+)$/.exec(line);
    const numbered = /^\s*(\d{1,9})[.)]\s+(.+)$/.exec(line);
    if (bullet !== null || numbered !== null) {
      flushParagraph();
      const ordered = numbered !== null;
      if (list !== null && list.ordered !== ordered) closeList();
      if (list === null) list = { ordered, items: [] };
      const itemText = bullet?.[1] ?? numbered?.[2] ?? "";
      list.items.push(numbered === null ? { pieces: inline(itemText) } : { value: Number(numbered[1]), pieces: inline(itemText) });
    } else if (line.trim() === "") {
      flushParagraph(); closeList();
    } else {
      closeList();
      paragraph.push(line);
    }
  }
  flushParagraph(); closeList(); closeFence();
  return out;
}

function steerCommentBlock(text: string): BrowserReplyBlock | null {
  const steer = /^On ("(?:[^"\\\n]|\\.){1,1200}"):(\d{1,9})( \(removed line\))? \(run #(\d{1,12})\): ([\s\S]+)\n\n>(?: ([^\n]*))?$/.exec(text);
  if (steer === null) return null;
  const [, quoted, line, removed, run, comment, code = ""] = steer;
  let path: unknown;
  try { path = JSON.parse(quoted!); } catch { return null; }
  if (typeof path !== "string" || path === "" || /[\u0000-\u001f]/.test(path) || comment!.trim() === "") return null;
  return { kind: "steer", path, line: line!, removed: removed !== undefined, run: run!, code, comment: comment! };
}

type ProposalCardView = {
  id: number;
  kind: LeadProposal["kind"];
  payload: Record<string, unknown>;
  state: string;
  outcome: Record<string, unknown> | null;
  by: { mate: true } | { mate: false; name: string; ago: string };
  actionBase: string;
};

function reviewWords(action: { operation: string } | null): string {
  return action?.operation === "task_start" ? "Review and start" : "Review action";
}

function proposalCardData(view: ProposalCardView, inert: boolean, decision: Decision | null): BrowserActionCard {
  const payload = view.payload;
  const text = (key: string): string => (typeof payload[key] === "string" ? (payload[key] as string) : "");
  const task = text("task");
  const project = projectName(text("repo"));
  if (view.kind === "answer" && decision?.supersededReason != null) {
    const closedBody: BrowserCardBlock[] = [
      { kind: "p", parts: [{ kind: "link", label: decision.question, href: `/d/${decision.id}` }] },
      { kind: "p", parts: [closedQuestionReason(decision.supersededReason)], className: "meta" },
    ];
    return { id: view.id, kind: view.kind, label: "Question closed", state: view.state as BrowserActionCard["state"], body: closedBody, said: null, links: [], primary: null, dismissable: false, note: null };
  }
  if (isCardProposal(view)) {
    const saved = cardOfProposal(view);
    const shown = saved && publicCard(saved, view.id);
    const links = shown?.buttons.map(one => ({ label: one.label, href: one.path })) ?? [];
    const label = shown?.title ?? "Card";
    const cardBody: BrowserCardBlock[] = shown === null ? [{ kind: "p", parts: [cardPlainOf(view)] }] : [{ kind: "chat-card", card: shown }];
    return { id: view.id, kind: view.kind, label, state: "pending", body: cardBody, said: null, links, primary: null, dismissable: false, note: null, data: true };
  }
  const labels: Record<LeadProposal["kind"], { label: string; action: string }> = {
    task: { label: payload["report"] === true ? "Scout investigation" : "New task", action: "file task" },
    next: { label: "Queue priority", action: "move to front" },
    reserve: { label: "Worker assignment", action: payload["worker"] === null ? "release" : "reserve" },
    hold: { label: "Pause work", action: "hold" },
    unhold: { label: "Resume work", action: "release hold" },
    steer: { label: "Guidance for the agent", action: "add guidance" },
    scope: { label: "Plan change", action: "save plan" },
    answer: { label: "Decision answer", action: "confirm answer" },
    cancel: { label: "Cancel task", action: "open task" },
    repair: { label: "Task is waiting", action: text("operation") === "retry" ? "try again" : text("operation") === "replace" ? "wait for another task" : "continue without it" },
    agents: { label: "Agents change", action: "change agents" },
    review: { label: text("operation") === "revise" ? "Changes to make" : "Note for later", action: text("operation") === "revise" ? "Send back" : "Save for later" },
    control: { label: "Open control", action: "Open" },
    action: { label: text("title") || "Review action", action: sharedActionPayload(payload) ? CHAT_ACTIONS[sharedActionPayload(payload)!.operation].label : "Unavailable" },
    task_action: { label: payload["operation"] === "stop" ? "Stop task?" : payload["operation"] === "resume" ? "Resume task?" : "Task update", action: isChatTaskAction(payload["operation"]) ? CHAT_TASK_ACTIONS[payload["operation"]].label : "Unavailable" },
  };
  const presentation = labels[view.kind];
  const hasSpans = (spans: BrowserCardSpan[]): boolean => spans.some(span => typeof span !== "string" || span !== "");
  const factSpans = (...rows: [string, BrowserCardSpan[]][]): BrowserCardBlock[] => {
    const visible = rows.filter(([, value]) => hasSpans(value)).map(([label, value]) => ({ label, value }));
    return visible.length === 0 ? [] : [{ kind: "facts", rows: visible }];
  };
  const monoSpanLines = (value: unknown): BrowserCardSpan[] => {
    if (!Array.isArray(value)) return [];
    const spans: BrowserCardSpan[] = [];
    for (const [index, entry] of (value as string[]).entries()) {
      if (index > 0) spans.push({ kind: "br" });
      spans.push({ kind: "mono", text: String(entry) });
    }
    return spans;
  };
  let bodyBlocks: BrowserCardBlock[] = [];
  if (view.kind === "task") {
    const planning = text("planning") || "auto";
    const planningWords = payload["report"] === true ? "not needed — this is an investigation"
      : planning === "required" ? "inspect the project and draft a plan first"
      : planning === "skip" ? "start from this proposed scope"
      : "inspect first when the work needs repository context";
    const checksWords = isCheckLevel(payload["checks"]) ? { quick: "Quick checks", full: "Full checks", off: "Off — built, not checked" }[payload["checks"]] : "";
    const rawIntent = payload["handoffIntent"];
    const parsedIntent = rawIntent !== undefined && rawIntent !== null && typeof rawIntent === "object" && !Array.isArray(rawIntent)
      ? parseHandoffIntentInput(rawIntent as Record<string, unknown>, null, { allowUserWordsField: true })
      : null;
    const intentLines = parsedIntent?.ok ? handoffIntentTerms(parsedIntent.intent) : [];
    bodyBlocks = [
      { kind: "heading", parts: [text("title")] },
      { kind: "p", parts: [text("goal")], className: "proposal-summary" },
      ...factSpans(
        ["project", [{ kind: "mono", text: project }]],
        ["deliverable", [payload["report"] === true ? "report only" : "branch"]],
        ["planning", [planningWords]],
        ["checks", checksWords === "" ? [] : [checksWords]],
        ["out of scope", text("not") === "" ? [] : [text("not")]],
        ["may touch", monoSpanLines(payload["touches"])],
      ),
      ...intentLines.map(line => ({ kind: "p" as const, parts: [line], wrap: true })),
    ];
  } else if (view.kind === "action") {
    const action = sharedActionPayload(payload);
    bodyBlocks = action === null ? [{ kind: "p", parts: ["This action is unavailable."] }]
      : action.operation === "task_start"
        ? [{ kind: "heading", parts: [action.title] }, ...factSpans(["project", [{ kind: "mono", text: action.repo.split(/[\\/]/).filter(Boolean).at(-1) ?? action.repo }]])]
        : action.state["compiled"] ? draftedLines(action.request["definition"]).map((line, i) => ({ kind: "p", parts: [line], ...(i > 0 && { wrap: true }) }))
        : sharedActionNeedsReview(action) ? []
        : action.terms.map(term => ({ kind: "p", parts: [term], wrap: true }));
  } else if (view.kind === "task_action") {
    const operation = payload["operation"];
    const detailText = isChatTaskAction(operation) ? CHAT_TASK_ACTIONS[operation].detail : "Action unavailable.";
    bodyBlocks = [
      { kind: "heading", parts: [text("taskTitle") || task] },
      ...(operation === "stop" || operation === "resume" ? [{ kind: "p", parts: [`${task} · Run #${String(payload["run"] ?? "?")}`], className: "meta" } as BrowserCardBlock] : []),
      { kind: "p", parts: [detailText] },
      ...(text("dependency") === "" ? [] : [{ kind: "p", parts: [text("dependencyTitle")] } as BrowserCardBlock]),
    ];
  } else if (view.kind === "control") {
    const control = payload["control"];
    const label = isChatControl(control) ? CHAT_CONTROLS[control].label : "Control unavailable";
    if (isChatControl(control) && view.state === "pending" && !inert) {
      const title = text("taskTitle");
      const href = chatControlHref(control, task, payload["run"], payload["project"]);
      return { id: view.id, kind: view.kind, label: title === "" ? label : title, state: "pending", body: [], said: null, links: [], primary: { kind: "link", label, href }, dismissable: false, note: null };
    }
    bodyBlocks = [
      { kind: "heading", parts: [label] },
      ...(text("taskTitle") === "" ? [] : [{ kind: "p", parts: [text("taskTitle")] } as BrowserCardBlock]),
    ];
  } else if (view.kind === "review") {
    const snapshot = payload["snapshot"] as import("../chat-review.js").ReviewSnapshot | undefined;
    const ids = Array.isArray(payload["notes"]) ? (payload["notes"] as number[]) : [];
    const selected = snapshot?.notes.filter(one => ids.includes(one.id)) ?? [];
    const notes = [...selected, ...(text("note") === "" ? [] : [{ note: text("note"), path: text("path") || null, line: typeof payload["line"] === "number" ? payload["line"] : null, image: (payload["image"] && typeof payload["image"] === "object" ? payload["image"] as { run: number; artifact: number } : null) }])];
    bodyBlocks = [
      { kind: "heading", parts: [text("taskTitle") || task] },
      { kind: "review-notes", items: notes.map(one => ({ ...(one.image == null ? {} : { image: { run: one.image.run, artifact: one.image.artifact } }), ...(one.path === null ? {} : { path: one.path, line: one.line }), note: one.note })) },
      { kind: "p", parts: [text("operation") === "revise" ? (payload["approveNow"] === true ? "Builds again on the same terms with these notes." : "Updates this task. Your approval settings apply.") : "No work starts."], className: "meta" },
    ];
  } else if (view.kind === "next") {
    const position = `${String(payload["position"] ?? "?")} of ${String(payload["of"] ?? "?")}`;
    bodyBlocks = [
      { kind: "heading", parts: ["Move ", { kind: "link", label: task, href: taskHref(task) }, " to the front"] },
      ...factSpans(["current position", [position]], ["project", [{ kind: "mono", text: project }]]),
    ];
  } else if (view.kind === "reserve") {
    const destination = payload["worker"] === null ? "shared queue" : text("worker");
    bodyBlocks = [
      { kind: "heading", parts: [payload["worker"] === null ? "Release " : "Reserve ", { kind: "link", label: task, href: taskHref(task) }] },
      ...factSpans(["destination", [destination]], ["project", [{ kind: "mono", text: project }]]),
    ];
  } else if (view.kind === "hold") {
    bodyBlocks = [
      { kind: "heading", parts: ["Hold ", { kind: "link", label: task, href: taskHref(task) }] },
      { kind: "p", parts: [text("reason")], className: "proposal-summary" },
      ...factSpans(["project", [{ kind: "mono", text: project }]]),
    ];
  } else if (view.kind === "unhold") {
    bodyBlocks = [
      { kind: "heading", parts: ["Release ", { kind: "link", label: task, href: taskHref(task) }, " from its hold"] },
      ...factSpans(["project", [{ kind: "mono", text: project }]]),
    ];
  } else if (view.kind === "steer" && payload["mode"] === "pause") {
    const taskTitle = text("taskTitle") || task;
    bodyBlocks = [
      { kind: "heading", parts: ["Pause ", { kind: "link", label: taskTitle, href: taskHref(task) }] },
      ...factSpans(["project", [{ kind: "mono", text: project }]]),
      { kind: "p", parts: ["Its current turn stops and the build keeps running; its next note continues it."], className: "meta proposal-disclosure" },
    ];
  } else if (view.kind === "steer" && payload["mode"] === "resume") {
    const taskTitle = text("taskTitle") || task;
    bodyBlocks = [
      { kind: "heading", parts: ["Resume ", { kind: "link", label: taskTitle, href: taskHref(task) }] },
      ...factSpans(["project", [{ kind: "mono", text: project }]]),
      { kind: "p", parts: ["It goes on where it stopped. No note is sent."], className: "meta proposal-disclosure" },
    ];
  } else if (view.kind === "steer" && payload["mode"] === "pause-and-steer") {
    const taskTitle = text("taskTitle") || task;
    bodyBlocks = [
      { kind: "heading", parts: ["Pause ", { kind: "link", label: taskTitle, href: taskHref(task) }, " and send a note"] },
      { kind: "p", parts: [text("note")], className: "proposal-summary" },
      ...factSpans(["project", [{ kind: "mono", text: project }]]),
      { kind: "p", parts: ["Its current turn stops first. The task’s scope doesn’t change."], className: "meta proposal-disclosure" },
    ];
  } else if (view.kind === "steer") {
    const taskTitle = text("taskTitle") || task;
    bodyBlocks = [
      { kind: "heading", parts: ["Guidance for ", { kind: "link", label: taskTitle, href: taskHref(task) }] },
      { kind: "p", parts: [text("note")], className: "proposal-summary" },
      ...(text("why") ? [{ kind: "p" as const, parts: [`Why: ${text("why")}`] }] : []),
      ...factSpans(["project", [{ kind: "mono", text: project }]]),
      { kind: "p", parts: ["A running agent reads it when it next checks for notes; otherwise the next attempt does. The task’s scope doesn’t change."], className: "meta proposal-disclosure" },
    ];
  } else if (view.kind === "agents") {
    const taskTitle = text("taskTitle") || task;
    const role = text("role");
    const clear = payload["clear"] === true;
    const agentWords = text("provider") === "" ? "" : `${text("provider")} · ${text("model")}`;
    const size = text("size");
    const sizeLine = size === "" ? "" : `${size}${payload["risky"] === true ? ", risky" : ""} change`;
    const taskSpan: BrowserCardSpan = { kind: "link", label: taskTitle, href: taskHref(task) };
    const headingSpans: BrowserCardSpan[] = role !== "" && !clear
      ? ["Run ", taskSpan, `'s ${role} on `, { kind: "mono", text: agentWords }]
      : role !== "" && clear ? ["Let the recommended " + role + " stand for ", taskSpan]
      : size !== "" ? ["Treat ", taskSpan, ` as a ${sizeLine}`]
      : ["Change the agents for ", taskSpan];
    const disclosure = `Recorded under your name when you confirm. ${text("approval") === "approved" ? "The current approval no longer covers the task afterwards — approve it again on the task." : "The next approval seals these agents."}`;
    bodyBlocks = [
      { kind: "heading", parts: headingSpans },
      ...(text("why") === "" ? [] : [{ kind: "p", parts: [text("why")], className: "proposal-summary" } as BrowserCardBlock]),
      ...factSpans(
        ["agents now", text("before") === "" ? [] : [text("before")]],
        ["size", size === "" ? [] : [sizeConsequence(size, payload["risky"] === true)]],
        ["role", role === "" ? [] : [`${role} → `, clear ? "the recommendation" : { kind: "mono", text: agentWords }]],
        ["project", [{ kind: "mono", text: project }]],
      ),
      { kind: "p", parts: [disclosure], className: "meta proposal-disclosure" },
    ];
  } else if (view.kind === "scope") {
    bodyBlocks = [
      { kind: "heading", parts: ["Rewrite ", { kind: "link", label: task, href: taskHref(task) }] },
      { kind: "p", parts: [text("goal")], className: "proposal-summary" },
      ...factSpans(
        ["out of scope", text("not") === "" ? [] : [text("not")]],
        ["may touch", monoSpanLines(payload["touches"])],
        ["project", [{ kind: "mono", text: project }]],
      ),
    ];
  } else if (view.kind === "repair") {
    const blocker = text("blocker");
    const operation = text("operation");
    const replacement = text("replacement");
    const taskTitle = text("taskTitle") || task;
    const blockerTitle = text("blockerTitle") || blocker;
    const replacementTitle = text("replacementTitle") || replacement;
    const taskSpan: BrowserCardSpan = { kind: "link", label: taskTitle, href: taskHref(task) };
    const blockerSpan: BrowserCardSpan = { kind: "link", label: blockerTitle, href: taskHref(blocker) };
    const replacementSpan: BrowserCardSpan[] = replacement === "" ? [] : [{ kind: "link", label: replacementTitle, href: taskHref(replacement) }];
    const headingSpans: BrowserCardSpan[] = operation === "retry" ? ["Try ", blockerSpan, " again"]
      : operation === "replace" ? ["Have ", taskSpan, " wait for different work"]
      : ["Let ", taskSpan, " continue without ", blockerSpan];
    const consequence = operation === "retry" ? `${taskTitle} will keep waiting while ${blockerTitle} gets another attempt.`
      : operation === "replace" ? `${taskTitle} will wait for ${replacementTitle} instead.`
      : `${taskTitle} may be ready to run once it no longer waits for ${blockerTitle}.`;
    bodyBlocks = [
      { kind: "heading", parts: headingSpans },
      { kind: "p", parts: [consequence], className: "proposal-summary" },
      ...factSpans(
        ["task that is waiting", [taskSpan]],
        ["work it needed", [blockerSpan, ` · ${text("sawBlockerState")}`]],
        ["wait for instead", replacementSpan],
        ["project", [{ kind: "mono", text: project }]],
      ),
    ];
  } else if (view.kind === "answer") {
    const decisionId = typeof payload["decision"] === "number" ? payload["decision"] : 0;
    const pick = text("option");
    const disclosure = `${payload["readConsequences"] === true ? `${view.by.mate ? "The lead" : "The coordinator"} read every consequence but not the builder's recommendation` : `${view.by.mate ? "The lead" : "The coordinator"} did not read the consequences`}. You see both here${decision !== null && decision.state !== "open" ? " · this decision is no longer open" : ""}.`;
    bodyBlocks = [
      { kind: "heading", parts: ["Answer ", { kind: "link", label: `decision #${decisionId}`, href: `/d/${decisionId}` }, " on ", { kind: "link", label: task, href: taskHref(task) }] },
      ...(decision === null ? [] : [{ kind: "p", parts: [decision.question], className: "proposal-summary" } as BrowserCardBlock]),
      {
        kind: "answer-options",
        ...(decision === null ? { missing: true, options: [] } : {
          options: decision.options.map(one => ({
            id: one.id,
            label: one.label,
            picked: one.id === pick,
            irreversible: !one.reversible,
            recommended: one.id === decision.recommendation,
            consequence: one.consequence,
          })),
        }),
      },
      { kind: "rationale", label: text("optionLabel"), rationale: text("rationale") },
      { kind: "p", parts: [disclosure], className: "meta proposal-disclosure" },
    ];
  } else {
    bodyBlocks = [
      { kind: "heading", parts: ["Cancel ", { kind: "link", label: task, href: taskHref(task) }] },
      { kind: "p", parts: [text("reason")], className: "proposal-summary" },
      ...factSpans(["project", [{ kind: "mono", text: project }]]),
    ];
  }
  const outcome = view.outcome as { said?: unknown; taskId?: unknown; href?: unknown } | null;
  const said = outcome !== null && typeof outcome.said === "string" ? outcome.said : null;
  const flowHref = view.state === "confirmed" && outcome !== null && typeof outcome.href === "string" && FLOW_HREF.test(outcome.href) ? outcome.href : null;
  const irreversible = view.kind === "answer" && payload["reversible"] === false;
  const filedTask = outcome !== null && typeof outcome.taskId === "string" ? outcome.taskId : null;
  const reviewAction = view.kind === "action" ? sharedActionPayload(payload) : null;
  const sentence = (words: string): string => words.charAt(0).toUpperCase() + words.slice(1);
  const pending = view.state === "pending" && !inert;
  if (flowHref && workflowOperation(reviewAction?.operation)) return {
    id: view.id, kind: "action", label: reviewAction.operation === "flow_create" ? "Workflow created" : "Workflow started",
    state: "confirmed", body: [], said: null, note: null, primary: null, dismissable: false,
    links: [{ label: "Open workflow", href: flowHref }],
  };
  if (pending && workflowOperation(reviewAction?.operation)) return {
    id: view.id, kind: "action", workflow: true,
    label: reviewAction.state["compiled"] ? flowReviewLabel(String(reviewAction.request["name"])) : reviewAction.operation === "flow_create" ? "Create workflow" : "Start workflow",
    state: "pending", body: bodyBlocks, said: null, note: null, links: [], dismissable: true,
    primary: { kind: "link", label: "Review workflow", href: sharedActionReviewPath(view.id) },
  };
  const primary: BrowserActionCard["primary"] = !pending ? null
    : reviewAction !== null && sharedActionNeedsReview(reviewAction) ? { kind: "link", label: reviewWords(reviewAction), href: sharedActionReviewPath(view.id) }
    : view.kind === "control" ? (isChatControl(payload["control"]) ? { kind: "link", label: CHAT_CONTROLS[payload["control"]].label, href: chatControlHref(payload["control"], task, payload["run"], payload["project"]) } : null)
    : view.kind === "cancel" ? { kind: "link", label: "Open task", href: taskHref(task) }
    : { kind: "confirm", label: sentence(presentation.action), irreversible, native: view.kind === "task_action" && payload["operation"] === "resume" };
  return {
    id: view.id,
    kind: view.kind,
    label: presentation.label,
    state: view.state as BrowserActionCard["state"],
    body: bodyBlocks,
    said: view.state === "confirmed" || view.state === "refused" ? said : null,
    links: view.state !== "confirmed" ? [] : [
      ...(filedTask === null ? [] : [{ label: view.kind === "task" ? "Open the new task" : "Open the task", href: taskHref(filedTask) }]),
      ...(flowHref === null ? [] : [{ label: "Open workflow", href: flowHref }]),
    ],
    primary,
    dismissable: pending && view.kind !== "control",
    note: view.state === "pending" && inert ? PROPOSAL_WAIT_REASON
      : pending && view.kind === "cancel" ? "Cancelling is confirmed on the task itself."
      : view.state === "dismissed" ? "Dismissed."
      : view.state === "expired" ? "Expired — this conversation moved on."
      : null,
  };
}

export function leadProposalCardData(proposal: LeadProposal, inert: boolean, decision: Decision | null): BrowserActionCard {
  const card = proposalCardData({ id: proposal.id, kind: proposal.kind, payload: proposal.payload, state: proposal.state, outcome: proposal.outcome, by: { mate: true }, actionBase: "/chat/proposal" }, inert, decision);
  const sent = proposal.sent ?? newTaskSent(proposal);
  if (proposal.crew || sent) return { ...card, label: sent?.name ?? "Crew chat", body: [], ...(proposal.crew && { crew: proposal.crew }), ...(sent && { sent }) };
  return proposal.taskHeadline ? { ...card, taskHeadline: proposal.taskHeadline } : card;
}

export function teamProposalCardData(
  store: Store,
  actor: { name: string; generation: number },
  proposal: LeadProposal,
  _snapshot: TeamSnapshot,
  decision: Decision | null,
  now: Date,
  provider: TeamChatProviderResolver,
): BrowserActionCard {
  const gate = proposalActGate(store, actor, proposal.thread, now, provider);
  const reason = !gate.ok ? gate.said : null;
  // A shared draft needs the team review route, whose access check uses the conversation.
  const { workflow: _personal, ...card } = leadProposalCardData(proposal, reason !== null, decision);
  if (reason !== null && reason !== PROPOSAL_WAIT_REASON && proposal.state === "pending") {
    return { ...card, note: reason };
  }
  return card;
}

export function coordinatorProposalData(proposal: CoordinatorProposal, now: Date, decision: Decision | null, returnTo: string | null = null): BrowserCoordinatorProposal {
  const card = proposalCardData(
    { id: proposal.id, kind: proposal.kind, payload: proposal.payload, state: proposal.state, outcome: proposal.outcome, by: { mate: false, name: proposal.name, ago: relativeAge(proposal.createdAt, now) }, actionBase: "/proposals" },
    false,
    decision,
  );
  return {
    card,
    state: proposal.state,
    byName: proposal.name,
    byAgo: relativeAge(proposal.createdAt, now),
    inert: false,
    returnTo,
  };
}

export type LeadThreadRows = {
  consultations?: import("../contracts/lead-consultation.js").LeadConsultation[] | null;

  failure?: string | null;
  previous?: ReplacedThread | null;
  /** Chat v2: the lead thread the rows came from, and where this person has read to in it. */
  thread?: number | null;
  threadKey?: string | null;
  readMark?: { key: string; at: string } | null;
  older?: string | null;
  extras?: BrowserThreadExtra[];
  messages: LeadMessage[];
  proposals: LeadProposal[];
  decisions: Map<number, Decision>;
  coordinatorProposals: CoordinatorProposal[];
  pending: LeadTurn | null;
  recent: LeadTurn[];
  focusTask: TaskChatFocus | null;
  ask?: LeadAsk | null;
  staleAsk?: number | null;
  asks?: Map<number, LeadAsk>;
  queue?: Map<number, LeadQueueRow>;
};

/** A conversation shown read only offers nothing to send. */
function withoutAgain({ again: _again, ...sent }: NonNullable<BrowserActionCard["sent"]>) { return sent; }

function queuedStateBlock(row: LeadQueueRow, back: string | null): BrowserReplyBlock | null {
  if (row.status === "queued") {
    const waiting = row.error?.startsWith("Waiting: ") === true ? row.error.slice("Waiting: ".length) : WAITING_FOR_ANSWER;
    return { kind: "queued", messageId: row.message, status: "queued", detail: waiting, removeAction: `/chat/queued/${row.message}/remove`, returnTo: back };
  }
  if (row.status === "running" && row.turnId === null) {
    return { kind: "queued", messageId: row.message, status: "starting", detail: "", removeAction: null, returnTo: null };
  }
  if (row.status === "cancelled" || row.status === "failed") {
    const fallback = row.status === "failed" && row.turnId !== null
      ? "Delivered with no answer. Send your message again."
      : "It was not sent.";
    return { kind: "queued", messageId: row.message, status: row.status, detail: row.error ?? fallback, removeAction: null, returnTo: null };
  }
  if (row.status === "uncertain") {
    return { kind: "queued", messageId: row.message, status: "uncertain", detail: row.error ?? "Delivery could not be confirmed. Nothing was sent again.", removeAction: null, returnTo: null };
  }
  return null;
}

export function leadBrowserMessages(
  rows: Pick<LeadThreadRows, "messages" | "proposals" | "decisions" | "pending" | "ask" | "staleAsk" | "asks" | "queue">,
  back: string | null,
  target: { task: string | null; project: string | null } = { task: null, project: null },
): BrowserMessage[] {
  const open = rows.pending === null ? rows.ask?.turn ?? null : null;
  const composerId = target.task === null ? "lead-message" : "task-message";
  const askedBlock = (turn: number | null): BrowserReplyBlock | null => {
    const ask = turn === null ? undefined : rows.asks?.get(turn);
    if (ask === undefined) return null;
    return {
      kind: "ask",
      turn: ask.turn,
      question: ask.question,
      options: ask.options,
      open: ask.turn === open,
      stale: ask.turn === rows.staleAsk,
      composerId,
      task: target.task,
      project: target.project,
    };
  };
  // Queued questions keep their original ids. Pair each answer with the question admitted to its turn.
  const questions = new Map<number | null, string>();
  const order = [...(rows.queue?.values() ?? [])].filter(row => row.status === "queued").map(row => row.message);
  const messages: BrowserMessage[] = displayLeadMessages(rows.messages).map(message => {
    const blocks: BrowserReplyBlock[] = message.role === "operator"
      ? (() => {
          if (!message.pending) {
            const prev = questions.get(message.turn);
            questions.set(message.turn, prev === undefined ? message.text : `${prev}\n${message.text}`);
          }
          const out: BrowserReplyBlock[] = [];
          if (message.text !== "") {
            out.push(steerCommentBlock(message.text) ?? { kind: "paragraph", lines: [[{ kind: "text", text: message.text }]] });
          }
          const queued = rows.queue?.get(message.id);
          const q = queued === undefined ? null : queuedStateBlock(queued, back);
          if (q?.kind === "queued" && q.status === "queued" && order.length > 1) q.move = { order, ...target };
          if (q !== null) out.push(q);
          return out;
        })()
      : (() => {
          const out = renderChatBlocks(message.text, questions.get(message.turn));
          const ask = askedBlock(message.turn);
          if (ask !== null) out.push(ask);
          return out;
        })();
    const cards = (message.turn === null && !message.carried) || message.role === "operator" ? [] : cardsFirst(proposalsFor(message, rows.proposals))
      .map(one => leadProposalCardData(one, rows.pending !== null, rows.decisions.get(typeof one.payload["decision"] === "number" ? one.payload["decision"] : -1) ?? null));
    return {
      id: message.id, role: message.role, text: message.text, blocks,
      ...(message.pageRefs ? { pageRefs: message.pageRefs } : {}),
      ...(message.automatic ? { automatic: true } : {}),
      ...(message.updateTitle ? { updateTitle: message.updateTitle } : {}),
      ...(message.earlierUpdate ? { earlierUpdate: true } : {}),
      activity: message.activity, createdAt: message.createdAt,
      ...shownWork(
        message.work,
        cards.length > 0 || message.role === "operator",
        message.role === "assistant"
          ? (questions.has(message.turn) ? { asked: questions.get(message.turn)! } : {})
          : undefined,
      ),
      cards,
    };
  });
  // Permute only still-waiting bubbles. The transcript and message ids stay intact.
  if (order.length < 2) return messages;
  const byId = new Map(messages.map(message => [message.id, message]));
  const visible = order.filter(id => byId.has(id));
  let next = 0;
  return messages.map(message => visible.includes(message.id) ? byId.get(visible[next++]!)! : message);
}

export function replacedBrowserMessages(previous: ReplacedThread): BrowserMessage[] {
  return leadBrowserMessages({ ...previous, pending: null, ask: null, asks: new Map() }, null).map(message => ({
    ...message,
    cards: message.cards.map(card => ({ ...card, ...(card.crew && { crew: { board: card.crew.board, ...(card.crew.task && { task: card.crew.task }) } }), ...(card.sent && { sent: withoutAgain(card.sent) }), primary: null, dismissable: false })),
  }));
}

export function leadChatVersion(rows: LeadThreadRows): string {
  const focus = rows.focusTask;
  const facts = [
    rows.messages.map(one => [one.id, one.role, one.turn, one.pageRefs]),
    ...(rows.consultations === undefined ? [] : [rows.consultations?.map(row => [row.id, row.status])]),
    rows.queue === undefined ? null : [...rows.queue.values()].map(one => [one.message, one.status, one.revision, one.error]),
    rows.previous == null ? null : rows.previous.messages.map(one => one.id),
    rows.proposals.map(one => [one.id, one.state, one.taskHeadline, one.taskNeed, one.taskNeedTitle, one.taskCurrent, one.crew, one.sent, one.outcome === null ? null : JSON.stringify(one.outcome)]),
    rows.coordinatorProposals.map(one => [one.id, one.state, one.outcome === null ? null : JSON.stringify(one.outcome)]),
    [...rows.decisions.values()].map(one => [one.id, one.state, one.choice ?? null]),
    rows.pending === null ? null : [rows.pending.id, rows.pending.steps],
    rows.ask?.turn ?? null,
    rows.recent[0] === undefined ? null : [rows.recent[0].id, rows.recent[0].state, rows.recent[0].failureReason],
    focus === null
      ? null
      : [
          focus.id, focus.executionId, focus.historyData, focus.title, focus.state, focus.scope, focus.plan, focus.claimed,
          focus.approval === null ? null : [focus.approval.digest, focus.approval.nonce === "" ? "closed" : "open", focus.approval.revision !== null && "problem" in focus.approval.revision ? focus.approval.revision.problem : null],
          focus.liveRun === null ? null : [focus.liveRun.id, focus.liveRun.phase, focus.liveRun.runner],
          focus.control,
          focus.dispatch === null ? null : [focus.dispatch.code, focus.dispatch.summary, focus.dispatch.detail],
          focus.decisions.map(one => [one.id, one.state]),
          focus.result === null ? null : [focus.result.runId, focus.result.outcome, focus.result.verdict],
          focus.publication === null ? null : [focus.publication.id, focus.publication.state, focus.publication.lastCheckState],
          focus.milestoneProgress === null ? null : focus.milestoneProgress.map(one => [one.id, one.state, one.note, one.planned ?? false]),
          focus.planRevisions === null ? null : [focus.planRevisions.current?.sha256 ?? null, focus.planRevisions.current?.status ?? null, focus.planRevisions.pending?.sha256 ?? null, focus.planRevisions.pending?.status ?? null, focus.planRevisions.history.length],
          focus.route === null ? null : [focus.route.kind, focus.route.digest, focus.route.editable, focus.route.problem],
        ],
  ];
  return createHash("sha256").update(JSON.stringify(facts)).digest("hex").slice(0, 16);
}
