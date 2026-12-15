import { freshFacts, freshnessFor, spendingOnlyOnSuccess, withFreshness } from "../scope.js";
import { forgetOpenRouterKey, saveOpenRouterKey } from "../openrouter-key.js";
import { approvalPasswordField } from "../approval-password.js";
import { CHAT_ACTION_LOCAL_ACTS, localOwnerRefusal } from "../local-owner.js";
import { handlersOf } from './handler-registry.js';
/** chat handlers, moved without changing their route bodies. */
import { randomBytes } from "node:crypto";
import type { LeadQueueContext } from "../lead-queue.js";
import { chmodSync,rmSync as rmFileSync,writeFileSync as writeFsFileSync } from "node:fs";
import { dirname,join } from "node:path";
import { assignmentCatchUp } from '../assignment-brief.js';
import { assignmentOf,checkAssignmentAsOperator } from '../assignment.js';
import type {
  BrowserActionReviewView,
  BrowserChatFallbackView,
  BrowserDemoChatView,
  BrowserDemoResultView,
} from "../browser/views/extra-types.js";
import { browserWorkActionHref,type BrowserCatchUpBrief,type BrowserCatchUpItem,type BrowserChatControls,type BrowserFirstRun,type BrowserHome,type BrowserHomeCount,type BrowserPhoneCard } from '../browser-workspace.js';
import { CHAT_ACTIONS,mintSharedActionReview,sharedActionPayload,sharedActionReviewPath } from '../chat-actions.js';
import { TAKE_BACK_EXPIRED_MESSAGE, takeBackLeadMessage } from '../chat-take-back.js';
import { CONSOLE_FORMS,readForm } from "../contracts/console-api.js";
import {
  attachConsoleImages,
  attachConsoleReady,
  AttachmentError,
  AttachmentFiles,
  chatAttachmentsRootFor,
  parseAttachmentIdsField,
  readyConsoleAttachments,
  saveConsoleAttachment,
  turnAttachmentsForRows,
  type AttachmentRow,
} from "../companion/attachments.js";
import { ATTACHMENTS_ONLY_MESSAGE } from "../lead-queue-runtime.js";
import { remoteAllows } from "../operate-remote.js";
import {
buildDataDocument,
composeRequest,
isSubscriptionChatProvider,
isSupersededFallbackPrice,
LEAD_MAX_IMAGES_PER_MESSAGE,
parseAssistantEnvelope,
parseLeadImagesField,
performChatRequest,
plausibleChatKey,
priceOf,
settleForPrice,
TURN_WALL_CLOCK_MS,
worstCaseForPrice
} from "../converse.js";
type DemoResultView = BrowserDemoResultView;
import type { DemoExchange } from "../demo.js";
import { builderReadyFor,firstRunBuilderRepo,withDispatchDiagnoses } from "../dispatch.js";
import { readVerifiedArtifact,scanForSecrets } from "../evidence.js";
import { firstTaskSuggestions,HOW_IT_WORKS,START_COMMAND,withBuilderStep,type FirstTaskSuggestion } from "../first-run.js";
import { browserFirstRunAgentsFromCache } from "../first-run-detect.js";
import { leadBriefData } from '../lead-context.js';
import { configureLeadFollow,leadFollowStartDefault,leadFollowStatus } from '../lead-follow.js';
import { leadActivity } from "../lead-voice.js";
import { limitsView } from "../settings-data.js";
import { confirmCoordinatorProposal,confirmLeadProposal,dismissCoordinatorProposal,dismissLeadProposal } from "../lead-doors.js";
import type { LeadProgress } from "../lead-progress.js";
import { createLiveReply } from "../live-reply.js";
import type { ShapeOptions } from "../reply-shape.js";
import { LEAD_MESSAGE_MAX_CHARS,runLeadTurn } from "../lead.js";
import { livePin } from "../model-catalog.js";
import { verifyApproverByPassword,verifyApproverStanding,type VerifiedApprover } from "../principal.js";
import {
projectName
} from "../project.js";
import { fileTaskProposal } from "../proposal.js";
import { providerName } from "../provider-auth.js";
import { validModelId } from "../provider.js";
import { loadOrCreateVapidKeys,loadVapidKeys,validatePushEndpoint } from "../push.js";
import {
parseResultTab
} from "../result-review.js";
import type { ChatConfig, ChatTurn, CoordinatorProposal, Decision, DirectChatProviderId, LeadSession, LeadThread } from "../store.js";
import type { BrowserEarlierConversation } from "../browser-workspace.js";
import { pastConversation, pastConversations, pastIdOf } from "./past-conversations.js";
import {
resolveChatDailyTurns,
type Store
} from "../store.js";
import { runActivityOf } from "../task-activity.js";
import { loadBotToken } from "../telegram.js";
import { WORK_INDEX_MAX_LIMIT,type WorkIndexItem } from "../work-index.js";
import type { HandlerContext } from './handler-context.js';
import type { ServerRuntime } from './runtime.js';
import { binaryViewRunner, viewAllowedFor } from '../view-tools.js';
import { html } from "../html.js";
import { requestContext } from "./request-context.js";
import { type Chrome,type Screen } from "./screen.js";
import { chatMoney } from "./chrome-helpers.js";
import { refuse } from "./refuse.js";
import { chatPanelResultHref,chatReturnWithLatest,chatRefusal,chatReturnWithSaid,jsonBodyOf,projectChatHref,redirect,respond,safeChatReturn,safeReturn,taskChatHref,taskHref } from "./http.js";
import { rereadBrowser } from "./live.js";
import { coordinatorProposalData,decisionsFor,leadBrowserMessages,leadChatVersion,NOT_STARTED_SESSION,PHONE_CARD_FACT,replacedBrowserMessages,TASK_COMPOSER_MODES,taskChatFocusData,teamProposalCardData,type AssignmentChatSnapshot,type ChatEnablement,type LeadThreadRows,type LiveTurn,type TaskChatFocus,type TaskComposerMode } from "./chat-projection.js";
import { type ProjectPeek } from "../task-projection.js";
import { hardBlockerOf,homePhaseWords,owedAcceptanceOf,resultPanelData } from "../result-projection.js";
import { drawFocusTask,viewerOf } from "../workspace-ssr.js";
import { browserCaller,oneLineUa,type ChatCandidate,type Session,type Who } from "./session.js";
export function createChatHandlers(
  runtime: ServerRuntime,
  extras?: {
    directChatHost?: () => import("../agent-thread/direct-host.js").DirectChatHost | null;
    directChatStop?: (owner: string, threadId: string) => { ok: true; stopped: boolean; stopping: boolean } | { ok: false; status: number; error: string };
    directChatDiff?: (owner: string, threadId: string) => { ok: true; diff: { changedFiles: string[]; diffText: string; dirty: boolean }; running: boolean } | { ok: false; status: number; error: string };
    publishDirectChat?: (threadId: string) => void;
    sharedBrowser?: import("./shared-browser.js").SharedBrowserLeadRunner;
  },
) {
  const { firstRunStepsNow, managedRepos, leadWords, store, options, phoneSetup, visible, liveTurns, leadSaid, evidenceRoot, clock, sessions, CHAT_CANDIDATE_TTL_MS, chatFetcher, CHAT_CANDIDATES_PER_APPROVER, chatCeilingDigest, workAccess, familyOf, firstTasks, leadPrincipal, taskChatFocus, chatScopeOf, leadConversationRows, demoLeadHere, sendScreen, chromeFor, teamBrowserReply, team, teamChatProvider, runVisible, runIsLive, resultDetailOf, pullRequestTargetOf, chatEnablement, sharedIndexPage, startLeadConversation, projectFamilyPeek, needsYouBadge, liveRefreshSeconds, chatCatalog, mintApprovalNonce, checkLocalAgents, agentSignInCommand, bustBadge, authenticateApprover, revisionDestination, armTaskResume, consumeApprovalNonce } = runtime;


  // The read-only refresh (package 2): the same JSON status as before —
  // session binding, the send receipt, the live turn — plus a version
  // of the DISPLAYED facts and, only when the caller's version differs,
  // the server-rendered thread / task fragments the page swaps into
  // its safe regions. No-store, cookie-and-approver only, the same
  // admission and ceiling checks as the page; nothing here writes.
  async function mateStatus(ctx: HandlerContext): Promise<void> {
    const { url, response, now } = ctx;
    const who = browserCaller(ctx.who);
    const chatProject = url.searchParams.get("task") ? null : chatProjectOf(url.searchParams.getAll("project").filter(one => one !== ""));
    const enabled = chatEnablement(chatProject);
    const found = enabled.ok ? store.activeLeadSession(who.name, enabled.credentialKey) : null;
    const principal = leadPrincipal(who);
    // Quiet page visits: a membership conversation not started yet is still a page to keep current (its task's
    // progress and approval); it reads as session 0, and nothing here starts it.
    const notStarted = principal !== null && enabled.ok && enabled.billing === "subscription" && (found === null || found.ceilingDigest !== principal.ceilingDigest);
    const session = notStarted ? null : found;
    if (principal === null || (!notStarted && (session === null || session.ceilingDigest !== principal.ceilingDigest || session.approverGeneration !== principal.generation))) {
      return respond(response, 200, "application/json", JSON.stringify({ session: null }));
    }
    const sessionId = session?.id ?? NOT_STARTED_SESSION;
    const request = url.searchParams.get("request") ?? "";
    // Received: the engine took it, or the lead queue holds it (a queued acknowledgement lost on the way still frees the draft).
    const received = session !== null && /^[a-f0-9]{32}$/.test(request) && store.leadRequestReceived(session.id, request);
    const requestedTask = url.searchParams.get("task");
    const focusTask = requestedTask === null || requestedTask === "" ? null : taskChatFocus(requestedTask, now, who, { mintNonce: false });
    if (requestedTask !== null && requestedTask !== "" && focusTask === null) {
      // The lens's task is gone or no longer admitted: the page keeps its
      // draft and says so; it never falls back to the unified thread.
      return respond(response, 200, "application/json", JSON.stringify({ session: sessionId, task: requestedTask, unavailable: true, received }));
    }
    if (chatProject === undefined) return respond(response, 200, "application/json", JSON.stringify({ session: sessionId, unavailable: true, received }));
    const rows = leadConversationRows(who, principal, focusTask, now, chatProject);
    const version = leadChatVersion({ ...rows, focusTask });
    return respond(response, 200, "application/json", JSON.stringify({
      session: sessionId,
      task: focusTask?.id ?? "",
      version,
      pending: rows.pending !== null,
      received,
      approval: focusTask?.approval?.digest ?? "",
    }));
  }
  // `toolroll demo`: Chat is the scripted lead, never a model.
  async function demoLive(ctx: HandlerContext): Promise<void> {
    const { who, response } = ctx;
    const lead = demoLeadHere();
    if (lead === null || who.via !== "cookie") return respond(response, 404, "application/json", JSON.stringify({ ok: false }));
    const exchanges = lead.exchanges();
    return respond(response, 200, "application/json", JSON.stringify({
      version: lead.version(), working: exchanges.some(one => one.state === "working"),
      exchanges,
    }));
  }
  async function chatView(ctx: HandlerContext): Promise<void> {
    const { url, who, response, now } = ctx;
    if (demoLeadHere() !== null && who.via === "cookie" &&
      !["task", "result", "project", "conversation", "team", "proposal"].some(name => url.searchParams.has(name))) {
      const lead = demoLeadHere()!;
      const said = url.searchParams.get("said")?.slice(0, 300) ?? null;
      const exchanges = lead.exchanges();
      return sendScreen(response, 200, {
        title: "Chat",
        chrome: chromeFor(null, "chat", undefined, "all"),
        workspace: { view: demoChatViewData(exchanges, lead.version(), said, demoResultView) },
      });
    }
    // Cookie sessions only (Codex v3 review, change 7): drafts live in
    // THIS session's memory; a bearer caller has nowhere to keep them.
    if (who.via !== "cookie") return refuse(response, who, 403, "chat is a browser surface — it keeps your drafts in the session");
    const teamAsked = url.searchParams.get('team') === '1' || url.searchParams.has('conversation') || url.searchParams.has('lead') || url.searchParams.has('proposal');
    if (teamAsked && url.searchParams.get('private') !== '1' && !url.searchParams.has('task') && !url.searchParams.has('result') && !url.searchParams.has('project')) {
      const reply = teamBrowserReply(await team.execute({ name: who.name, generation: who.session.generation }, {
        operation: url.searchParams.has('conversation') ? 'show' : 'list',
        args: { ...(url.searchParams.has('conversation') ? { conversationId: url.searchParams.get('conversation') } : {}),
          ...(url.searchParams.has('lead') ? { leadId: url.searchParams.get('lead') } : {}) },
      }), { name: who.name, generation: who.session.generation });
      if (!reply.ok || !reply.snapshot) return refuse(response, who, 403, reply.message, '/chat?private=1');
      if (url.searchParams.has('proposal')) {
        const id = Number(url.searchParams.get('proposal')), selected = reply.snapshot.selected;
        const proposal = Number.isSafeInteger(id) && id > 0 ? store.getLeadProposal(id) : null;
        if (!selected || !proposal || proposal.thread !== selected.threadId) return refuse(response, who, 404, 'This proposal is unavailable.', '/chat');
        const back = '/chat?conversation=' + encodeURIComponent(selected.id);
        const decision = proposal.kind === 'answer' && typeof proposal.payload['decision'] === 'number' ? store.getDecision(proposal.payload['decision']) : null;
        const card = teamProposalCardData(store, { name: who.name, generation: who.session.generation }, proposal, reply.snapshot, decision, clock(), teamChatProvider);
        return sendScreen(response, 200, {
          title: 'Review action',
          chrome: chromeFor(null, 'chat', undefined, 'all'),
          workspace: { view: { kind: 'action-review', mode: 'team-proposal', backHref: back, card } },
        });
      }
      const said = url.searchParams.get('said')?.slice(0, 1_000);
      return sendScreen(response, 200, {
        title: 'Chat',
        chrome: chromeFor(null, 'chat', undefined, 'all'),
        workspace: { team: reply.snapshot, notices: said ? [said] : [] },
      });
    }
    // Settling a turn past its deadline (its spend) and expiring old proposals are the background passes' work, never a
    // page visit's (docs/plans/get-side-effects.md); the lead's follow pass sweeps every few seconds.
    sweepChatDrafts(Date.now());
    // An earlier conversation (New conversation): /chat?past=<thread>, read only, in its own place; never someone else's.
    const pastAsked = url.searchParams.has("past");
    const pastId = pastIdOf(url.searchParams.get("past"));
    const past = !pastAsked ? null : pastId === null ? null : pastConversation(store, { visible, managedRepos }, who.name, pastId);
    if (pastAsked && (past === null || who.role !== "approver")) return refuse(response, who, 404, "That conversation isn't available.", "/chat");
    const requestedTask = past !== null ? null : url.searchParams.get("task");
    const focusTask = taskChatFocus(requestedTask, now, who, { mintNonce: !requestContext.getStore()?.workspaceRead });
    // A project's own thread (v77): /chat?project=<path>. A task lens wins.
    const chatProject = past !== null ? (past.thread.scope.kind === "project" ? past.thread.scope.key : null)
      : focusTask !== null ? null : chatProjectOf(url.searchParams.getAll("project"));
    if (chatProject === undefined) return refuse(response, who, 404, "That project is not available in this workspace.", "/chat");
    if (focusTask !== null && requestedTask !== focusTask.id) {
      url.searchParams.set("task", focusTask.id);
      return redirect(response, `/chat?${url.searchParams.toString()}`);
    }
    // A seal receipt names the exact child it returned. Reopening an old
    // receipt must not present a newer revision's approval as its answer.
    const requestedRevision = url.searchParams.get("revision");
    if (requestedRevision !== null) {
      if (focusTask === null || !focusTask.family.versions.some(one => one.id === requestedRevision) || url.searchParams.has("result")) {
        return refuse(response, who, 404, "That revision is not available for this task.", "/");
      }
      if (requestedRevision !== focusTask.executionId) return redirect(response, `${taskHref(focusTask.id)}?version=${encodeURIComponent(requestedRevision)}`);
    }
    // The result detail (package 3): `?result=<run>` names one finished
    // build OF THIS TASK; anything else — another task's run, a live or
    // failed attempt, a number that is no run — says so and shows the
    // conversation alone. The task lens is never inferred from the run.
    const requestedResult = url.searchParams.get("result");
    const resultRun = (() => {
      if (focusTask === null || requestedResult === null || !/^[0-9]{1,15}$/.test(requestedResult)) return null;
      const found = store.getRun(Number(requestedResult));
      if (found === null || !runVisible(found) || !focusTask.family.versions.some(one => one.refId === found.taskRef)) return null;
      if (runIsLive(found) || (found.outcome !== "built" && found.outcome !== "no-change")) return null;
      return found;
    })();
    const roomId = url.searchParams.get('conversation');
    const resultLink = (href: string) => roomId ? href + '&conversation=' + encodeURIComponent(roomId) : href;
    // Accept and finish is here: the one act that accepts the person's own checks and finishes the task.
    // Never offered where Complete is refused whatever is accepted (a failed check, a HIGH finding).
    const finishes = resultRun !== null && who.role === 'approver' && focusTask?.assignment?.state === 'ready-to-check' && focusTask.assignment.receipt?.runId === resultRun.id &&
      hardBlockerOf(focusTask.assignment) === null;
    const resultPanelRendered =
      resultRun === null
        ? null
        : resultPanelData(resultDetailOf(resultRun, who, now), {
            place: "chat",
            tab: parseResultTab(url.searchParams.get("tab")),
            csrf: who.session.csrf,
            user: who.name,
            noted: url.searchParams.get("noted") !== null,
            requestToken: randomBytes(16).toString("hex"),
            hrefFor: one => resultLink(chatPanelResultHref(focusTask?.id ?? "", resultRun.id, one)),
            returnTo: resultLink(chatPanelResultHref(focusTask?.id ?? "", resultRun.id)),
            back: { href: roomId ? "/chat?conversation=" + encodeURIComponent(roomId) : taskChatHref(focusTask?.id ?? ""), label: "Back to chat" },
            finishes,
          });
    const resultCompletion = resultRun !== null && finishes && focusTask?.assignment?.receipt != null
      ? {
          action: `${taskHref(focusTask.assignment.receipt.taskId)}/complete`,
          receipt: focusTask.assignment.receipt.digest,
          run: resultRun.id,
          pullRequestTo: pullRequestTargetOf(resultRun.id),
          accept: owedAcceptanceOf(focusTask.assignment.receipt),
        }
      : null;
    const resultPanelDataValue = resultPanelRendered !== null && resultRun !== null
      ? { runId: resultRun.id, panel: resultPanelRendered, completion: resultCompletion }
      : null;
    const focusProblem = requestedTask !== null && focusTask === null
      ? "That task is not available in this workspace."
      : requestedResult !== null && focusTask !== null && resultRun === null
        ? "That result is not available for this task. The conversation is shown without it."
        : null;
    if (roomId) {
      const shared = await team.execute({ name: who.name, generation: who.session.generation }, { operation: 'show', args: { conversationId: roomId } });
      if (!shared.ok || !shared.snapshot?.selected) return refuse(response, who, 404, shared.message, '/chat');
      if (focusTask && !shared.snapshot.selected.projects.includes(store.lookupRef(focusTask.executionId)?.repo ?? '')) return refuse(response, who, 404, 'This task is outside the thread’s projects.', '/chat?conversation=' + encodeURIComponent(roomId));
      return sendScreen(response, 200, {
        title: 'Chat',
        chrome: chromeFor(null, 'chat', undefined, 'all'),
        workspace: { team: shared.snapshot,
          focus: focusTask ? taskChatFocusData(focusTask, who.session.csrf, requestContext.getStore()?.workspaceRead === true, false, taskHref(focusTask.executionId) + "#approve") : null,
          result: resultPanelDataValue,
          notices: focusProblem ? [focusProblem] : [],
        },
      });
    }
    // Pending cards, and the recently answered ones so the door's words are read (last 30).
    const repos = managedRepos();
    const allCoordinatorRows = who.role === "approver" ? store.listCoordinatorProposals({ repos, states: ["pending", "confirmed", "refused"], limit: 30 }) : [];
    const coordinatorRows = focusTask === null
      ? allCoordinatorRows
      : allCoordinatorRows.filter(one => focusTask.family.versions.some(version => version.id === one.payload["task"]));
    const enabled = chatEnablement(chatProject);
    const pending = store.liveChatTurnFor(who.name);
    const latched = enabled.ok ? store.latchedChatTurns(enabled.credentialKey) : [];
    // The mate (mate arc §5): while a mate session is live, /chat IS the
    // thread — the same rows the CLI reads. Without one, fleet chat as
    // before, plus the card that mints a session.
    const leadSession = enabled.ok && who.role === "approver" ? store.activeLeadSession(who.name, enabled.credentialKey) : null;
    const principal = enabled.ok && who.role === "approver" ? leadPrincipal(who) : null;
    // Chat opens ready to talk (2026-09-23): an approver in good standing
    // needs no second password to start their own conversation. Quiet page
    // visits (2026-10-27): a visit only shows it. With no membership
    // conversation yet (or only one under another ceiling), the page shows
    // the composer and the first message starts one (chatSend); nothing
    // here writes. Direct-API chat keeps a one-tap Start with its visible
    // spending limit (no password).
    const settingsView = url.searchParams.get("settings") === "1";
    const notStarted = !settingsView && enabled.ok && enabled.billing === "subscription" && principal !== null &&
      (leadSession === null || leadSession.ceilingDigest !== principal.ceilingDigest);
    // A session under another ceiling is not continuable from here; a GET
    // writes nothing (slice-2 review, finding 7) — the mint card below
    // starts a new conversation, and minting ends the old session.
    const ceilingStale = !notStarted && enabled.ok && leadSession !== null && principal !== null && leadSession.ceilingDigest !== principal.ceilingDigest;
    const brief = assignmentCatchUp(store, now, { principal: "operator", repos }, { limit: 6 }, evidenceRoot);
    const catchUpData = leadBriefData(brief);
    const chatProjects = repos.map((repo, index) => {
      let peek: ProjectPeek | null = null;
      try {
        peek = projectFamilyPeek(repo, now);
      } catch {
        // The project rail is orientation, like chrome's project peek: a
        // failed count must not make the conversation itself disappear.
      }
      return { id: `r${index + 1}`, label: projectName(repo), path: repo, peek };
    });
    let fleetSnapshot: AssignmentChatSnapshot | null = null;
    if (repos.length > 0) {
      try {
        fleetSnapshot = store.chatSnapshot(repos, now);
        const summaries = sharedIndexPage({ principal: 'operator', repos, includeUnplaced: false, viewer: who.name }, { limit: 100, ...(evidenceRoot === undefined ? {} : { root: evidenceRoot }) }).items;
        fleetSnapshot.assignmentStates = Object.fromEntries(summaries.flatMap(value =>
          [value.rootId, value.activeTaskId].map(id => [id, { state: value.assignmentState, label: value.status.label, detail: value.status.detail }])));
        fleetSnapshot.attentionCount = needsYouBadge(null);
      } catch {
        // The project rail already degrades each pulse independently.
        // A failed briefing query must not make the conversation vanish.
      }
    }
    // The first run belongs to the lead conversation, for someone who can act on it.
    const firstRun = focusTask === null && who.role === "approver" ? chatFirstRun(now, chatProject) : undefined;
    const phone = focusTask === null && who.via === "cookie" ? phoneCard(who, now) : undefined;
    // Console v2: the landing's live view (who is working, four counts, Catch up in tabs).
    const home = focusTask === null && chatProject === null && !roomId ? chatHomeOf(who, repos, now) : null;
    const withFirstRun = (shown: Screen): Screen => firstRun === undefined && phone === undefined && home === null ? shown
      : { ...shown, ...(home === null ? {} : { refreshSeconds: liveRefreshSeconds() }),
        workspace: { ...shown.workspace, ...(firstRun === undefined ? {} : { firstRun }), ...(phone === undefined ? {} : { phone }), ...(home === null ? {} : { home }) } };
    if (enabled.ok && principal !== null && (past !== null || notStarted || (leadSession !== null && !ceilingStale))) {
      {
        const said = past !== null ? null : takeLeadNote(who.session.csrf, notStarted ? null : leadSession?.id ?? null);
        const shown = leadScreenData(chromeFor(null, "chat", undefined, "all"), {
            session: notStarted || ceilingStale ? null : leadSession,
            approver: who.name,
            ...leadConversationRows(who, principal, focusTask, now, chatProject, past?.thread ?? null),
            past: past === null ? null : { id: past.thread.id, title: past.place === null ? "Earlier conversation" : `Earlier conversation · ${past.place}`, endedAt: past.thread.closedAt ?? "",
              current: past.thread.scope.kind === "task" ? taskChatHref(past.thread.scope.key) : past.thread.scope.kind === "project" ? projectChatHref(past.thread.scope.key) : "/chat" },
            earlier: earlierLinks(who.name),
            chatProject,
            latched,
            config: enabled.config,
            turnsToday: store.chatTurnsToday(who.name, now),
            weeklySpent: store.chatWeeklySpendMicrousd(enabled.credentialKey, now),
            follow: leadFollowStatus(store, who.name),
            focusTask,
            csrf: who.session.csrf,
            problem: url.searchParams.get("said") ?? focusProblem ?? said,
            now,
            catchUpData,
            resultPanelData: resultPanelDataValue,
            resultRunId: resultRun?.id ?? null,
          });
        // An earlier conversation shows alone: no first run, phone card or landing beside it.
        return sendScreen(response, 200, past !== null ? shown : withFirstRun(shown));
      }
    }
    const problemText = url.searchParams.get("said") ??
      focusProblem ??
      (ceilingStale ? "Project access changed. Your tasks and results are saved. Start a conversation with the current projects to continue." : null) ??
      takeLeadNote(who.session.csrf, null);
    const fallbackView = chatFallbackViewData({
      firstRunShown: firstRun !== undefined,
      enabled,
      pending,
      latched,
      chat: who.session.chat ?? null,
      recent: store.recentChatTurns(who.name, 10),
      turnsToday: store.chatTurnsToday(who.name, now),
      weeklySpent: enabled.ok ? store.chatWeeklySpendMicrousd(enabled.credentialKey, now) : 0,
      projectsCount: chatProjects.length,
      focusTask,
      canManage: who.role === "approver",
      problem: problemText,
      coordinatorRows,
      coordinatorDecisions: decisionsFor(store, coordinatorRows),
      now,
      returnTo: focusTask === null ? "/chat" : taskChatHref(focusTask.id),
      followDefault: leadFollowStartDefault(store, who.name),
    });
    const fallbackSensitive = enabled.ok && ((!isSubscriptionChatProvider(enabled.config.provider) && who.role === "approver") || fallbackView.candidates.length > 0);
    return sendScreen(
      response,
      200,
      withFirstRun({
        title: "chat",
        chrome: chromeFor(null, "chat", undefined, "all"),
        ...(fallbackSensitive ? { sensitive: true } : {}),
        workspace: {
          view: fallbackView,
          ...(focusTask === null ? {} : { focus: taskChatFocusData(focusTask, who.session.csrf, requestContext.getStore()?.workspaceRead === true, false, taskHref(focusTask.executionId) + "#approve") }),
          ...(resultPanelDataValue === null ? {} : { result: resultPanelDataValue }),
        },
      }),
    );
  }
  async function chatAck(ctx: HandlerContext): Promise<void> {
    const { url, who, response, project } = ctx;
    if (who.via !== "cookie") return refuse(response, who, 403, "acknowledgement is a browser ceremony");
    const turn = store.getChatTurn(Number(url.pathname.split("/")[3]));
    if (turn === null || !turn.unknownSpend || turn.acknowledgedAt !== null) {
      return refuse(response, who, 404, "no acknowledgement is waiting there", "/chat");
    }
    // The one nonce in chat — this screen restates exact financial terms
    // and re-enables spend, which is precisely what nonces are for.
    const nonce = mintApprovalNonce(who.name, `chat-ack-${turn.id}`, String(turn.reservedMicrousd));
    const reply = store.leadTurnOfStep(turn.id);
    const replyCharge = reply === null ? null : reply.settledMicrousd ?? reply.reservedMicrousd;
    return sendScreen(response, 200, {
      title: "chat",
      chrome: chromeFor(project, "chat"),
      sensitive: true,
      workspace: {
        view: {
          kind: "action-review",
          mode: "chat-ack",
          turnId: turn.id,
          provider: turn.provider,
          model: turn.model,
          failureReason: turn.failureReason ?? "crashed",
          replyChargeWords: replyCharge === null ? null : chatMoney(replyCharge),
          reservedWords: chatMoney(turn.reservedMicrousd),
          nonce,
        },
      },
    });
  }
  async function sharedActionReview(ctx: HandlerContext): Promise<void> {
    const { url, response } = ctx;
    const who = browserCaller(ctx.who);
    const proposalId = Number(url.pathname.split("/")[3]);
    const reviewProposal = store.getLeadProposal(proposalId);
    const sharedConversation = reviewProposal ? store.handle.prepare('SELECT id FROM team_conversation WHERE thread=?').get(reviewProposal.thread) : null;
    let principal: VerifiedApprover | null = null;
    if (sharedConversation) {
      try {
        const access = team.domain.access({ name: who.name, generation: who.session.generation }, String(sharedConversation['id']), 'contributor');
        const checked = verifyApproverStanding(store, who.name, who.session.generation, access.conversation.projects);
        principal = checked.ok ? checked.who : null;
      } catch { return refuse(response, who, 404, 'This proposal is unavailable.', '/chat'); }
    } else principal = leadPrincipal(who);
    if(principal===null)return refuse(response,who,403,'Your access changed. Sign in again.','/chat');
    try {
      const id=proposalId,saved=store.getLeadProposal(id),savedAction=saved?.kind==='action'?sharedActionPayload(saved.payload):null;
      if(saved&&savedAction&&saved.state!=='pending'&&(sharedConversation!==null||store.getLeadThread(saved.thread)?.approver===principal.name)&&principal.repos.includes(savedAction.repo)&&store.accountCanAccess(principal.name,savedAction.repo)) {
        const task = typeof saved.outcome?.['taskId']==='string' ? saved.outcome['taskId'] : typeof savedAction.request['task']==='string' ? savedAction.request['task'] : null;
        // A flow action leads back to its flow (a page path of our own making, never the proposal's words).
        const flowId = savedAction.operation.startsWith('flow_') && Number.isSafeInteger(savedAction.request['flow']) ? Number(savedAction.request['flow']) : null;
        const destination = task ? taskHref(task) : flowId !== null ? `/flows/${flowId}` : `/settings/${(savedAction.operation==='plugin_install'||savedAction.operation.startsWith('skill_'))?'skills':'knowledge'}?repo=${encodeURIComponent(savedAction.repo)}`;
        const said = typeof saved.outcome?.['said']==='string' ? saved.outcome['said'] : saved.state==='dismissed'?'Action dismissed.':saved.state==='expired'?'This proposal expired. Ask for a fresh proposal.':'This action has no completed outcome yet.';
        return sendScreen(response, 200, {
          title: 'Action outcome',
          chrome: chromeFor(savedAction.repo, 'chat'),
          workspace: {
            view: {
              kind: 'action-review',
              mode: 'outcome',
              title: savedAction.title,
              said,
              destination,
              linkLabel: task ? 'Open task' : flowId !== null ? 'Open flow' : 'Open project settings',
            },
          },
        });
      }
      const review=mintSharedActionReview(store,principal,id,evidenceRoot,clock()),action=review.payload;
      // Cockpit B2: approving standard work may stand on a password remembered on this session, exactly as on the task
      // page (the same rule approve() applies when the form comes back); the field then may be left empty.
      // The one password rule every approve form reads (approval-password.ts).
      const freshSince=(()=>{
        const task=typeof action.request['task']==='string'?action.request['task']:null;
        if(action.operation!=='scope_approve'||task===null)return null;
        const scope=store.getScope(task),fresh=withFreshness('approve-standard',()=>freshnessFor(who.name,Date.now(),true));
        if(scope===null)return null;
        const field=approvalPasswordField(store,{name:who.name,taskId:task,scope,passwordless:false,localOwner:false,freshAt:fresh?.at??null,returnTo:'/chat'});
        return field.field==='remembered'?new Date(field.since):null;
      })();
      // Easy-start C5: a laptop's local owner confirms its own acts without a password (an approval only when it is
      // eligible: localApprovalEligible, the rule the seal applies again); anything else says how to get a password.
      const reviewTask=typeof action.request['task']==='string'?action.request['task']:null;
      const localScope=reviewTask===null?null:store.getScope(reviewTask);
      const localOk=who.authority==='local-owner'&&CHAT_ACTION_LOCAL_ACTS[action.operation]!==null&&(action.operation!=='scope_approve'||(reviewTask!==null&&localScope!==null&&approvalPasswordField(store,{name:who.name,taskId:reviewTask,scope:localScope,passwordless:false,localOwner:true,freshAt:null,returnTo:'/chat'}).field==='none'));
      const localWords=who.authority==='local-owner'&&!localOk?localOwnerRefusal(store.accountOf(who.name)?.passwordSet===true,'/chat'):null;
      const passwordMode: Extract<BrowserActionReviewView, { mode: 'confirm' }>['passwordMode'] =
        !CHAT_ACTIONS[action.operation].password || localOk ? 'none'
          : localWords !== null ? 'local-refusal'
          : freshSince !== null ? 'remembered'
          : 'required';
      return sendScreen(response, 200, {
        title: 'Review action',
        chrome: chromeFor(action.repo, 'chat'),
        ...(passwordMode === 'required' || passwordMode === 'remembered' ? { sensitive: true } : {}),
        workspace: {
          view: {
            kind: 'action-review',
            mode: 'confirm',
            proposalId: id,
            title: action.title,
            evidenceRunId: action.operation === 'result_accept' ? Number(action.request['run']) : null,
            terms: [...action.terms],
            nonce: review.nonce,
            label: CHAT_ACTIONS[action.operation].label,
            passwordMode,
            ...(localWords !== null ? { localRefusal: localWords } : {}),
            ...(freshSince !== null ? { freshSince: freshSince.toISOString() } : {}),
          },
        },
      });
    }catch(error){return refuse(response,who,409,error instanceof Error?error.message:'This action could not be reviewed.','/chat');}
  }
  // Session-gated: the key is not secret, but strangers get nothing.
  async function pushKey(ctx: HandlerContext): Promise<void> {
    const { who, response } = ctx;
    if (who.via !== "cookie") return respond(response, 403, "application/json", JSON.stringify({ error: "session" }));
    // The pair is made as the console starts (docs/plans/get-side-effects.md); this only reads it.
    const keys = options.telegramTokenFile === undefined ? null : loadVapidKeys(dirname(options.telegramTokenFile));
    response.setHeader("cache-control", "no-store");
    if (keys === null) return respond(response, 503, "application/json", JSON.stringify({ error: "push is not set up on this console" }));
    return respond(response, 200, "application/json", JSON.stringify({ key: keys.publicKey }));
  }
  // What this computer's agent CLIs said last, and whether the lead is on. A read: the answer comes from the background
  // checks or a Check now (POST /lead/check), never from this request (docs/plans/get-side-effects.md).
  const leadState = () => JSON.stringify({ lead: store.getChatConfig() === null ? "off" : "on", agent: runtime.localSignIn?.signedIn ?? null,
    checkedAt: runtime.localSignIn === null ? null : new Date(runtime.localSignIn.at).toISOString(), command: agentSignInCommand() });
  async function leadStatus(ctx: HandlerContext): Promise<void> {
    const { who, response } = ctx;
    if (who.via !== "cookie") return respond(response, 403, "application/json", JSON.stringify({ error: "sign in" }));
    response.setHeader("cache-control", "no-store");
    return respond(response, 200, "application/json", leadState());
  }
  // While no agent is signed in, Chat asks this computer again on its own (onboarding), and Settings → Lead has Check
  // now: a fresh, non-spending sign-in check at most every few seconds, and the lead turns on as soon as one is found
  // (the lead-by-default rule). A POST with the person's form token, so no prefetch or link preview can set it off.
  async function leadCheck(ctx: HandlerContext): Promise<void> {
    const { response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.leadCheck);
    if (Date.now() - runtime.leadRecheckedAt > 4_000) {
      runtime.leadRecheckedAt = Date.now();
      await Promise.race([checkLocalAgents(true), new Promise(done => setTimeout(done, 8_000).unref?.())]);
    }
    const back = body.get("return");
    if (back !== null) return redirect(response, safeReturn(back));
    response.setHeader("cache-control", "no-store");
    return respond(response, 200, "application/json", leadState());
  }
  async function taskStatus(ctx: HandlerContext): Promise<void> {
    const { url, who, response, now } = ctx;
    if (who.via !== "cookie") return respond(response, 403, "text/plain; charset=utf-8", "sign in to see this task");
    const focus = taskChatFocus(url.searchParams.get("task"), now, who, { mintNonce: false });
    if (focus === null) return respond(response, 404, "text/plain; charset=utf-8", "this task is not available in this workspace");
    response.setHeader("cache-control", "no-store");
    const storeFacts = requestContext.getStore();
    const ssoFacts = storeFacts?.sso;
    const stepUp = ssoFacts === undefined ? undefined : {
      label: ssoFacts.label,
      fresh: ssoFacts.fresh,
      confirmHref: `/login/sso?reauth=1&return=${encodeURIComponent(taskChatHref(focus.id))}`,
    };
    const rendered = drawFocusTask(
      taskChatFocusData(focus, who.session.csrf, true),
      who.session.csrf,
      viewerOf(ctx.request.headers),
      now.getTime(),
      {
        passwordless: storeFacts?.passwordless === true,
        ...(storeFacts?.fastActs && storeFacts.fastActs.length > 0 ? { fastActs: storeFacts.fastActs } : {}),
        ...(stepUp === undefined ? {} : { stepUp }),
        ...(storeFacts?.localStepUp === undefined ? {} : { localStepUp: storeFacts.localStepUp }),
      },
    );
    return respond(response, 200, "text/html; charset=utf-8", rendered ?? html``);
  }
  // The scripted demo lead's acts: ask, approve, change a plan, complete or send back a result.
  async function demoAsk(ctx: HandlerContext): Promise<void> {
    const { who, response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.demo);
    const lead = demoLeadHere();
    if (lead === null || who.via !== "cookie") return refuse(response, who, 404, "There's no page at this address.", "/chat");
    if (who.role !== "approver") return redirect(response, `/chat?said=${encodeURIComponent("Your login can watch. Approving and completing is an approver's act.")}`);
    const now = clock();
    const message = (body.get("message") ?? "").trim();
    if (message === "") return redirect(response, `/chat?said=${encodeURIComponent("Type a request first.")}`);
    const asked = lead.ask(message, now);
    return redirect(response, `/chat#demo-${asked.id}`);
  }
  const demoAct = (verb: "approve" | "change" | "revise" | "complete") => async (ctx: HandlerContext): Promise<void> => {
    const { url, who, response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.demo);
    const lead = demoLeadHere();
    if (lead === null || who.via !== "cookie") return refuse(response, who, 404, "There's no page at this address.", "/chat");
    if (who.role !== "approver") return redirect(response, `/chat?said=${encodeURIComponent("Your login can watch. Approving and completing is an approver's act.")}`);
    const now = clock();
    const id = Number(url.pathname.split("/")[3]);
    const note = body.get("note") ?? "";
    const done = verb === "approve" ? lead.approve(id, now)
      : verb === "change" ? lead.change(id, note, now)
      : verb === "revise" ? lead.requestChanges(id, note, now)
      : lead.complete(id, now, (taskId, runId) => {
        const principal = leadPrincipal(who);
        if (principal === null) return { ok: false, message: "Your access changed. Sign in again." };
        const current = assignmentOf(store, taskId, now, { principal: "operator", repos: principal.repos }, evidenceRoot);
        if (current?.receipt?.runId !== runId) return { ok: false, message: "This result changed. Reload before marking it complete." };
        const completed = checkAssignmentAsOperator(store, taskId, current.receipt.digest, principal, now, evidenceRoot);
        return completed.ok ? { ok: true } : { ok: false, message: completed.message };
      });
    bustBadge();
    if (!done.ok) return redirect(response, `/chat?said=${encodeURIComponent(done.message)}`);
    const latest = lead.exchanges().at(-1);
    return redirect(response, verb === "change" || verb === "revise" ? `/chat#demo-${latest?.id ?? id}` : `/chat#demo-${id}-work`);
  };
  async function pushSubscribe(ctx: HandlerContext): Promise<void> {
    const { who, request, response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.pushSubscribe);
    // Enrolling a durable notification sink is a CEREMONY (arc 3 finding
    // 6): browser session + CSRF + the password typed again; bearer
    // identities are machines and are refused outright.
    if (who.via !== "cookie") return refuse(response, who, 403, "push enrollment is a browser session's act");
    if (store.isDemo()) return refuse(response, who, 403, "the sandbox never pushes");
    const password = body.get("token") ?? "";
    if (password === "" || !authenticateApprover(who, password).ok) {
      return redirect(response, `/settings/alerts?said=${encodeURIComponent("enrolling this device takes your password, typed again")}#this-device`);
    }
    const endpoint = body.get("endpoint") ?? "";
    const p256dh = body.get("p256dh") ?? "";
    const auth = body.get("auth") ?? "";
    const checked = validatePushEndpoint(endpoint);
    if (!checked.ok) return redirect(response, `/settings/alerts?said=${encodeURIComponent(checked.problem)}#this-device`);
    const p256dhBytes = Buffer.from(p256dh, "base64url");
    const authBytes = Buffer.from(auth, "base64url");
    if (p256dhBytes.length !== 65 || p256dhBytes[0] !== 4 || authBytes.length !== 16) {
      return redirect(response, `/settings/alerts?said=${encodeURIComponent("that subscription's keys are not the shape a browser mints")}#this-device`);
    }
    const keys = loadOrCreateVapidKeys(dirname(options.telegramTokenFile ?? "."));
    const generation = store.approverGeneration(who.name) ?? 1;
    const enrolled = store.enrollPushSubscription(
      {
        endpoint,
        p256dh,
        auth,
        approver: who.name,
        approverGeneration: generation,
        uaWords: oneLineUa(request.headers["user-agent"]),
        vapidFingerprint: keys.fingerprint,
      },
      clock(),
    );
    if (!enrolled.ok) {
      return redirect(response, `/settings/alerts?said=${encodeURIComponent(enrolled.reason === "approver-cap" ? "five devices per person — remove one first" : "twenty devices per installation — remove one first")}#this-device`);
    }
    return redirect(response, `/settings/alerts?said=${encodeURIComponent("this device now gets a buzz when the plane needs a person")}#this-device`);
  }
  async function pushRemove(ctx: HandlerContext): Promise<void> {
    const { who, response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.pushRemove);
    if (who.via !== "cookie") return refuse(response, who, 403, "push removal is a browser session's act");
    const id = Number(body.get("id") ?? "");
    const mine = store.listPushSubscriptions(who.name).find(one => one.id === id && one.retiredAt === null);
    if (mine === undefined) return redirect(response, `/settings/alerts?said=${encodeURIComponent("that device is not yours to remove, or it is already gone")}#this-device`);
    store.retirePushSubscription(mine.id, `removed by ${who.name}`, clock());
    return redirect(response, `/settings/alerts?said=${encodeURIComponent("removed — that device stops receiving pushes")}#this-device`);
  }
  async function phoneDismiss(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.phoneDismiss);
    store.recordInstallationFact(PHONE_CARD_FACT, who.name, now);
    return body.get("quiet") === "1" ? respond(response, 204, "text/plain; charset=utf-8", "") : redirect(response, "/chat");
  }
  async function chatConfig(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.chatConfig);
    // The console's own door into `config set chat` (operator request:
    // chat lives mainly in the web UI). Same ceremony weight as the CLI
    // verb: the password typed again authenticates the approver, the
    // write is audited under their name, and the KEY still never
    // touches a form or this database — environment only.
    if (who.via !== "cookie") return refuse(response, who, 403, "chat setup is a browser surface");
    const back = body.get("return") === "/settings/lead" ? "/settings/lead" : safeChatReturn(body.get("return"));
    const password = body.get("token") ?? "";
    if (password === "" || !authenticateApprover(who, password).ok) {
      return redirect(response, chatRefusal(back, "configuring chat spend takes your password, typed again"));
    }
    if (body.get("off") === "1") {
      store.clearChatConfig();
      return redirect(response, chatReturnWithSaid(back, "chat is off — its settings were removed"));
    }
    const forget = body.get("forget-key") ?? "";
    if (forget === "anthropic-api" || forget === "openrouter-api") {
      const warning = forgetChatKey(forget);
      return redirect(response, chatReturnWithSaid(back, warning ?? (forget === "openrouter-api"
        ? "the stored OpenRouter key is removed — builders and Direct Chat used it too (an environment variable, if set, still applies)"
        : "the stored key file is gone (an environment variable, if set, still applies)")));
    }
    const provider = body.get("provider") ?? "";
    const requestedModel = (body.get("model") ?? "").trim();
    const weeklyText = (body.get("weekly-usd") ?? "").trim();
    const weekly = Number(weeklyText);
    const dailyText = (body.get("daily-turns") ?? "").trim();
    if (
      provider !== "anthropic-api" &&
      provider !== "openrouter-api" &&
      provider !== "claude-subscription" &&
      provider !== "codex-subscription" &&
      provider !== "gemini-subscription" &&
      provider !== "grok-subscription"
    ) {
      return redirect(response, chatRefusal(back, "pick a chat provider"));
    }
    const subscription = isSubscriptionChatProvider(provider);
    const daily = dailyText === "" ? resolveChatDailyTurns(provider) : (/^\d+$/.test(dailyText) ? Number(dailyText) : NaN);
    const model = requestedModel === "" && subscription ? "default" : requestedModel;
    if (!validModelId(model)) {
      return redirect(response, chatRefusal(back, "the model id must be 1–128 letters, digits, dots, slashes, colons, underscores, or dashes"));
    }
    // The key, when pasted, is stored FIRST (0600 file, Telegram-token
    // precedent) so the catalog fetch below can already use it. It never
    // touches the database and is never echoed back.
    const pastedKey = (body.get("key") ?? "").trim();
    if (pastedKey !== "") {
      if (subscription) return redirect(response, chatRefusal(back, "subscription chat uses the CLI's cached login — do not paste an API key"));
      const stored = storeChatKey(provider as DirectChatProviderId, pastedKey);
      if (!stored.ok) return redirect(response, chatRefusal(back, stored.message));
    }
    // The pin: anthropic models come from the compiled table; openrouter
    // models come from OpenRouter's OWN catalog, priced by the authority
    // that will bill them. No price found anywhere = refused, not guessed.
    // Live list prices (Settings → Models) come first; the compiled table
    // is the fallback when the catalog has never been fetched.
    let pin = subscription ? { inMicrousd: 0, outMicrousd: 0 } : livePin(store, provider, model) ?? priceOf(model);
    if (provider === "openrouter-api") {
      const catalog = await chatCatalog();
      const hit = catalog?.find(one => one.id === model);
      if (hit !== undefined && !isSupersededFallbackPrice(model, hit.price.inMicrousd, hit.price.outMicrousd)) pin = hit.price;
    }
    if (!subscription && pin === null) {
      return redirect(response, chatRefusal(back, provider === "openrouter-api" ? "that model is not in OpenRouter's catalog (or the catalog is unreachable) — chat cannot reserve spend it cannot bound" : "that model has no pinned price — chat cannot reserve spend it cannot bound"));
    }
    if (!subscription && (!Number.isFinite(weekly) || weekly <= 0)) {
      return redirect(response, chatRefusal(back, "the weekly ceiling is a positive dollar amount — chat without one is unbounded, not configured"));
    }
    if (dailyText !== "" && (!Number.isInteger(daily) || daily <= 0 || daily > 1_000)) {
      return redirect(response, chatRefusal(back, subscription
        ? "daily turns is a whole number between 1 and 1000, or leave blank for no limit"
        : "daily turns is a whole number between 1 and 1000"));
    }
    store.setChatConfig(
      {
        provider,
        model,
        dailyTurns: daily,
        weeklyCeilingMicrousd: subscription ? 0 : Math.round(weekly * 1_000_000),
        priceInMicrousd: pin!.inMicrousd,
        priceOutMicrousd: pin!.outMicrousd,
      },
      who.name,
      now,
    );
    return redirect(response, back);
  }
  // ---- the mate (mate arc §5) ------------------------------------------
  async function leadMint(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.leadMint);
    if (who.via !== "cookie") return refuse(response, who, 403, "the lead is a browser surface");
    const back = safeChatReturn(body.get("return"));
    const enabled = chatEnablement();
    if (!enabled.ok) return redirect(response, chatReturnWithSaid(back, enabled.why));
    // The one password ceremony of a conversation (§1): it restates the
    // terms — this spend ceiling, over these projects — and mints the
    // session every later turn debits without asking again.
    const ceilingText = (body.get("ceiling-usd") ?? "").trim();
    const ceilingUsd = enabled.billing === "subscription" ? 0 : Number(ceilingText);
    if (enabled.billing === "metered" && (!Number.isFinite(ceilingUsd) || ceilingUsd <= 0 || ceilingUsd > 1_000)) {
      return redirect(response, chatReturnWithSaid(back, "the session ceiling is a dollar amount between 0 and 1000"));
    }
    // The signed-in session is the authority (an approver in good
    // standing); a typed password, when sent, is still checked.
    const token = body.get("token") ?? "";
    const verified = token === "" ? verifyApproverStanding(store, who.name, who.session.generation, managedRepos()) : verifyApproverByPassword(store, who.name, token, managedRepos());
    if (!verified.ok) return redirect(response, chatReturnWithSaid(back, token === "" ? "Your access changed. Sign in again to start chat." : "That password did not match."));
    // The start form always posts follow=no and, when the box is ticked, also follow=yes. Any yes is an explicit on
    // that wins over an earlier off; only no is an explicit off; no field at all keeps the default (on for a
    // first-time owner, otherwise the owner's carried choice).
    const follows = body.getAll("follow");
    const follow = follows.includes("yes") ? "explicit-on" : follows.includes("no") ? "explicit-off" : true;
    if (startLeadConversation(who, verified.who, enabled, ceilingUsd, follow, now) === null) {
      return redirect(response, chatReturnWithSaid(back, "Lead is still answering. Try again when the conversation is quiet."));
    }
    return redirect(response, back);
  }
  async function leadFollow(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.leadFollow);
    if (who.via !== "cookie") return refuse(response, who, 403, "Open the conversation to change automatic updates.");
    const principal = leadPrincipal(who), session = store.activeLeadSession(who.name);
    // A conversation its first message started from a task or project page has no main thread yet: this act opens it.
    const thread = principal && session && session.ceilingDigest === principal.ceilingDigest ? store.openLeadThread(who.name, principal.ceilingDigest, now).thread : null;
    if (!principal || !session || !thread || !configureLeadFollow(store, principal, session, thread, body.get("enabled") === "yes", now)) return refuse(response, who, 409, "Conversation access changed. Start chat again.", "/chat");
    return redirect(response, safeChatReturn(body.get("return")));
  }
  async function leadEnd(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.leadEnd);
    if (who.via !== "cookie") return refuse(response, who, 403, "the lead is a browser surface");
    const back = safeChatReturn(body.get("return"));
    // Ending spend and forgetting the thread takes no password: any
    // approver may revoke (§1), and the thread is theirs to drop (ruling 11).
    store.failLiveLeadTurnsFor(who.name, "ended", now);
    store.endLeadSessionsFor(who.name, who.name, now);
    store.closeLeadThreadsFor(who.name, now);
    leadSaid.delete(who.session.csrf);
    return redirect(response, back);
  }
  /** This person's earlier conversations as the chat page lists them. */
  function earlierLinks(name: string): BrowserEarlierConversation[] {
    try {
      return pastConversations(store, { visible, managedRepos }, name).map(one => ({ id: one.id, title: one.title, place: one.place, at: one.at, href: `/chat?past=${one.id}` }));
    } catch { return []; }
  }
  /** New conversation: the conversation in this place (the lead's, a project's or a task's) moves to Earlier with its
   * words kept, and the next message starts a fresh one. Refused while a reply runs or a message waits. */
  async function leadNew(ctx: HandlerContext): Promise<void> {
    const { who, request, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.leadNew);
    if (who.via !== "cookie") return refuse(response, who, 403, "the lead is a browser surface");
    const wantsJson = String(request.headers["accept"] ?? "").includes("application/json");
    const back = safeChatReturn(body.get("return"));
    const answer = (status: number, ok: boolean, said: string, closed: number | null = null): void => wantsJson
      ? respond(response, status, "application/json", JSON.stringify({ ok, said, past: closed }))
      : ok ? redirect(response, chatReturnWithSaid(back, said)) : refuse(response, who, status, said, back);
    if (who.role !== "approver" || leadPrincipal(who) === null) return answer(403, false, "Only approvers chat with the lead.");
    const task = body.get("task")?.trim();
    const focus = task ? taskChatFocus(task, now, who, { mintNonce: false }) : null;
    if (task && !focus) return answer(404, false, "That task is not available in this workspace.");
    const project = focus ? null : chatProjectOf(body.getAll("project").filter(Boolean));
    if (project === undefined) return answer(404, false, "That project is not available in this workspace.");
    const started = store.startNewLeadThread(who.name, chatScopeOf(focus, project), now);
    if (!started.ok) return answer(409, false, "Wait for the reply to finish, or stop it, then start a new conversation.");
    return answer(200, true, started.closed === null ? "New conversation." : "New conversation. The earlier one is under Earlier.", started.closed);
  }
  /** Remove a message still waiting in the person's lead queue: theirs only, only while it waits; its words are forgotten. */
  async function leadQueuedRemove(ctx: HandlerContext): Promise<void> {
    const { url, who, request, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.leadQueuedRemove);
    if (who.via !== "cookie") return refuse(response, who, 403, "the lead is a browser surface");
    const wantsJson = String(request.headers["accept"] ?? "").includes("application/json");
    const back = safeChatReturn(body.get("return"));
    const outcome = runtime.personalQueue.queue.remove(who.name, Number(url.pathname.split("/")[3]), now);
    const words = outcome === "removed" ? "Removed. It won't be sent." : outcome === "started" ? "Already sent: it started before it could be removed." : "That message isn't waiting.";
    if (wantsJson) return respond(response, outcome === "not-found" ? 404 : outcome === "started" ? 409 : 200, "application/json", JSON.stringify({ ok: outcome === "removed", said: words }));
    if (outcome === "not-found") return refuse(response, who, 404, words, back);
    return redirect(response, chatReturnWithSaid(back, words));
  }
  async function leadStop(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.leadStop);
    if (who.via !== "cookie") return refuse(response, who, 403, "the lead is a browser surface");
    const back = safeChatReturn(body.get("return"));
    const rawTurn = (body.get("turn") ?? "").trim();
    const wanted = rawTurn === "" ? null : Number(rawTurn);
    const live = store.liveLeadTurnFor(who.name);
    if (live === null || (wanted !== null && (!Number.isInteger(wanted) || live.id !== wanted))) {
      noteLead(who.session.csrf, null, "that turn has already finished");
      return redirect(response, chatReturnWithLatest(back));
    }
    // A stopped direct-API turn is conservatively charged its reserved
    // worst case: dispatch may already have happened. Membership turns
    // reserve zero. The conversation itself stays live.
    store.failLiveLeadTurnsFor(who.name, "stopped", now, true, live.id);
    noteLead(who.session.csrf, live.id, "stopped — the conversation is still open");
    return redirect(response, chatReturnWithLatest(back));
  }
  async function reorderLead({ who, response, posted, now }: HandlerContext): Promise<void> {
    const body = readForm(posted, CONSOLE_FORMS.leadReorder);
    const ids = (key: "order" | "expected") => (body.get(key) ?? "").split(",").map(Number);
    const ok = store.transact(() => {
      const principal = resolveLeadPrincipal(who);
      if (!principal) return false;
      const task = body.get("task")?.trim();
      const focus = task ? taskChatFocus(task, now, who, { mintNonce: false }) : null;
      if (task && !focus) return false;
      const project = focus ? null : chatProjectOf(body.getAll("project").filter(Boolean));
      if (project === undefined) return false;
      const thread = store.liveLeadThreadFor(who.name, chatScopeOf(focus, project));
      return !!thread && thread.ceilingDigest === principal.ceilingDigest &&
        runtime.personalQueue.queue.reorder({ ...principal, name: who.name }, thread.id, ids("expected"), ids("order"));
    });
    respond(response, ok ? 200 : 409, "application/json", JSON.stringify({ ok, said: ok ? "Queue updated." : "The queue changed. Check the order and try again." }));
  }
  async function takeBackLead(ctx: HandlerContext, mode: { allowBearer: boolean }): Promise<void> {
    const { who, response, now, posted } = ctx;
    if (!mode.allowBearer && who.via !== "cookie") return refuse(response, who, 403, "the lead is a browser surface");
    const body = readForm(posted, CONSOLE_FORMS.leadTakeBack);
    const principal = resolveLeadPrincipal(who);
    if (principal === null) {
      return respond(response, 403, "application/json", JSON.stringify({ ok: false, said: "Your sign-in changed. Sign in again.", error: "standing" }));
    }
    const rawTask = body.get("task");
    const requestedTask = rawTask === null || rawTask.trim() === "" ? null : rawTask.trim();
    const focusTask = requestedTask === null ? null : taskChatFocus(requestedTask, now, who, { mintNonce: false });
    if (requestedTask !== null && focusTask === null) {
      return respond(response, 404, "application/json", JSON.stringify({ ok: false, said: "That task is not available in this workspace.", error: "not-found" }));
    }
    const chatProject = focusTask !== null ? null : chatProjectOf(body.getAll("project").filter(one => one !== ""));
    if (chatProject === undefined) {
      return respond(response, 404, "application/json", JSON.stringify({ ok: false, said: "That project is not available in this workspace.", error: "not-found" }));
    }
    const rawMessageId = body.get("messageId");
    let messageId: number | null = null;
    if (rawMessageId !== null && rawMessageId.trim() !== "") {
      const parsed = Number(rawMessageId.trim());
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        return respond(response, 400, "application/json", JSON.stringify({ ok: false, said: "Invalid message id.", error: "invalid_params" }));
      }
      messageId = parsed;
    }
    const found = store.liveLeadThreadFor(who.name, chatScopeOf(focusTask, chatProject));
    if (found === null || found.ceilingDigest !== principal.ceilingDigest) {
      return respond(response, 409, "application/json", JSON.stringify({ ok: false, said: TAKE_BACK_EXPIRED_MESSAGE, error: TAKE_BACK_EXPIRED_MESSAGE }));
    }
    const result = takeBackLeadMessage(store, { approver: who.name, threadId: found.id, messageId, now });
    if (!result.ok) {
      return respond(response, result.status, "application/json", JSON.stringify({ ok: false, said: result.reason, error: result.reason }));
    }
    endLiveTurn(result.threadId, false);
    const live = liveTurns.get(result.threadId);
    if (live !== undefined) {
      if (live.expiry) clearTimeout(live.expiry);
      liveTurns.delete(result.threadId);
    }
    runtime.personalQueue.kick();
    return respond(response, 200, "application/json", JSON.stringify({
      ok: true,
      messageId: result.messageId,
      restoredText: result.restoredText,
      attachmentIds: result.attachmentIds,
      attachments: result.attachments,
    }));
  }
  const leadTakeBack = (ctx: HandlerContext): Promise<void> => takeBackLead(ctx, { allowBearer: false });
  const engineChatTakeBack = (ctx: HandlerContext): Promise<void> => takeBackLead(ctx, { allowBearer: true });
  const chatProposalAct = (op: "confirm" | "dismiss") => async (ctx: HandlerContext): Promise<void> => {
    const { url, who, request, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.leadProposal);
    if (who.via !== "cookie") return refuse(response, who, 403, "the lead is a browser surface");
    const back = safeChatReturn(body.get("return"));
    const id = Number(url.pathname.split("/")[3]);
    const proposalRow=store.getLeadProposal(id);
    const shared=proposalRow&&store.handle.prepare('SELECT id FROM team_conversation WHERE thread=?').get(proposalRow.thread);
    const proposalTaskHref = (taskId: string) => taskChatHref(taskId) + (shared ? '&conversation=' + encodeURIComponent(String(shared['id'])) : '');
    let principal:VerifiedApprover|null=null;
    if(shared){
      try { const access=team.domain.access({name:who.name,generation:who.session.generation},String(shared['id']),'contributor');
        const proof=verifyApproverStanding(store,who.name,who.session.generation,access.conversation.projects); principal=proof.ok?proof.who:null;
      } catch { return refuse(response,who,404,'This proposal is unavailable.',back); }
    } else principal=leadPrincipal(who);
    // Confirm in place (chat cards): the same door and checks, answered in
    // JSON so the conversation stays where it is; the card's refreshed
    // state carries the result. The secure review screen stays a form.
    const cardJson = String(request.headers["accept"] ?? "").includes("application/json") && !body.has("nonce");
    const cardAnswer = (status: number, ok: boolean, said: string, taskId: string | null = null): void =>
      respond(response, status, "application/json", JSON.stringify({ ok, said, taskId }));
    if (principal === null) return cardJson ? cardAnswer(403, false, "Your sign-in changed. Sign in again.") : refuse(response, who, 403, "Your sign-in changed. Sign in again.", back);
    if (op === "dismiss") {
      const dismissed = dismissLeadProposal(store, principal, id, now);
      if (cardJson) return cardAnswer(dismissed ? 200 : 409, dismissed, dismissed ? "Dismissed." : "That card was already acted on.");
      if (!dismissed) noteLead(who.session.csrf, null, "that proposal was already acted on");
      return redirect(response, chatReturnWithLatest(back));
    }
    // A scope approval's re-check is spent only if the whole confirmation commits (one transaction: the proposal's
    // settlement included). Any other action spends it whatever comes of it (its effects aren't all in the database).
    const confirmIt = () => confirmLeadProposal(store, principal, id, now, { authority: who.authority, chatProvider: teamChatProvider, confirm: body.get("confirm") === "yes", via: "web", person: who.via === "cookie", evidenceRoot, ...(body.has("nonce") ? {actionReview:{nonce:body.get("nonce")??"",password:body.get("token")??""}} : {}) });
    const proposed = store.getLeadProposal(id);
    const proposedAction = proposed?.kind === "action" ? sharedActionPayload(proposed.payload) : null;
    const approving = proposedAction?.operation === "scope_approve";
    const outcome = approving ? spendingOnlyOnSuccess(confirmIt, result => !result.ok || ("already" in result && result.already === true)) : confirmIt();
    if (outcome.ok && proposedAction !== null && (proposedAction.operation === "direct_chat_start" || proposedAction.operation === "direct_chat_reply")) {
      const host = extras?.directChatHost?.() ?? null;
      if (host === null) {
        const msg = "Direct Chat host is not available on this server.";
        store.handle.prepare("UPDATE lead_proposal SET state = 'refused', outcome_json = ? WHERE id = ?")
          .run(JSON.stringify({ ok: false, kind: "action", reason: "refused", said: msg, via: "web" }), id);
        return cardJson ? cardAnswer(503, false, msg) : refuse(response, who, 503, msg, back);
      }
      const req = proposedAction.request;
      if (proposedAction.operation === "direct_chat_start") {
        const created = await host.createThread({
          owner: who.name,
          localGeneration: who.authority === "local-owner" ? who.session.localGeneration : null,
          accountGeneration: who.session.generation,
          requestId: randomBytes(16).toString("hex"),
          repo: proposedAction.repo,
          provider: String(req["provider"]) as import("../agent-thread/direct-host.js").DirectChatProvider,
          modelId: String(req["model"] ?? ""),
          ...(typeof req["effort"] === "string" && req["effort"] !== "" ? { effort: req["effort"] } : {}),
          prompt: String(req["prompt"] ?? ""),
        });
        if (!created.ok) {
          store.handle.prepare("UPDATE lead_proposal SET state = 'refused', outcome_json = ? WHERE id = ?")
            .run(JSON.stringify({ ok: false, kind: "action", reason: "refused", said: created.error, via: "web" }), id);
          return cardJson ? cardAnswer(created.status, false, created.error) : redirect(response, chatReturnWithLatest(back));
        }
        const said = `Started Direct Chat "${created.thread.title}".`;
        const href = `/direct-chats/${encodeURIComponent(created.thread.id)}`;
        store.handle.prepare("UPDATE lead_proposal SET outcome_json = ? WHERE id = ?")
          .run(JSON.stringify({ ok: true, kind: "action", taskId: null, said, href, via: "web" }), id);
        return cardJson ? cardAnswer(200, true, said, null) : redirect(response, chatReturnWithLatest(back));
      } else {
        const chatId = String(req["chat"] ?? "");
        const sent = await host.sendMessage({
          owner: who.name,
          threadId: chatId,
          requestId: randomBytes(16).toString("hex"),
          prompt: String(req["prompt"] ?? ""),
        });
        if (!sent.ok) {
          store.handle.prepare("UPDATE lead_proposal SET state = 'refused', outcome_json = ? WHERE id = ?")
            .run(JSON.stringify({ ok: false, kind: "action", reason: "refused", said: sent.error, via: "web" }), id);
          return cardJson ? cardAnswer(sent.status, false, sent.error) : redirect(response, chatReturnWithLatest(back));
        }
        const said = "Sent follow-up message to Direct Chat.";
        const href = `/direct-chats/${encodeURIComponent(chatId)}`;
        store.handle.prepare("UPDATE lead_proposal SET outcome_json = ? WHERE id = ?")
          .run(JSON.stringify({ ok: true, kind: "action", taskId: null, said, href, via: "web" }), id);
        return cardJson ? cardAnswer(200, true, said, null) : redirect(response, chatReturnWithLatest(back));
      }
    }
    if (cardJson) {
      if (!outcome.ok) return cardAnswer(outcome.reason === "standing" ? 403 : outcome.reason === "not-yours" ? 404 : 409, false, outcome.said);
      return cardAnswer(200, true, outcome.said, outcome.taskId);
    }
    if (!outcome.ok && (outcome.reason === "not-yours" || outcome.reason === "standing")) {
      return refuse(response, who, outcome.reason === "standing" ? 403 : 404, outcome.said, back);
    }
    if (outcome.kind === "action" && body.has("nonce")) {
      if (!outcome.ok && outcome.reason === "needs-confirm") return refuse(response,who,409,outcome.said,sharedActionReviewPath(id));
      return redirect(response,sharedActionReviewPath(id));
    }
    if (!outcome.ok && shared) return redirect(response, chatReturnWithSaid(back, outcome.said));
    if (!outcome.ok && outcome.reason === "needs-confirm") noteLead(who.session.csrf, null, outcome.said);
    // A confirmed task proposal leads to the task it actually created
    // (package 2): the lens over this same conversation, whose journey
    // and plan are the next step. The id is the door's recorded
    // outcome, never a title or the assistant's prose; a refused,
    // replayed, or unavailable confirmation returns as before, with
    // the card carrying the door's words.
    if (outcome.ok && outcome.kind === "task" && outcome.taskId !== null && taskChatFocus(outcome.taskId, now, who, { mintNonce: false }) !== null) {
      return redirect(response, `${proposalTaskHref(outcome.taskId)}#task-chat-live`);
    }
    if (outcome.ok && outcome.kind === "review" && outcome.taskId !== null) {
      const proposal = store.getLeadProposal(id)!;
      // A revision confirmed here returns to its receipt: the newest
      // reply, whose confirmed card names the revision and links to the
      // plan. Landing at the top left that message under the phone's
      // fixed composer (build #1604 feedback).
      return redirect(response, proposal.payload["operation"] === "revise"
        ? chatReturnWithLatest(revisionDestination(outcome.taskId, proposalTaskHref(outcome.taskId)))
        : `${proposalTaskHref(outcome.taskId)}&result=${Number(proposal.payload["run"])}#request-changes`);
    }
    if (outcome.ok && outcome.kind === "task_action" && outcome.taskId !== null) {
      const proposal = store.getLeadProposal(id)!;
      if (proposal.payload["operation"] === "resume" && who.via !== "cookie") {
        return armTaskResume(response, who, outcome.taskId, String(proposal.payload["run"]), "chat", now);
      }
      return redirect(response, `${proposalTaskHref(outcome.taskId)}#task-chat-live`);
    }
    return redirect(response, chatReturnWithLatest(back));
  };
  // Coordinator proposals (mate arc v3): confirmed by any approver whose
  // ceiling admits the repo; the card lives on /chat and on the task.
  const coordinatorProposalAct = (op: "confirm" | "dismiss") => async (ctx: HandlerContext): Promise<void> => {
    const { url, who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.coordinatorProposal);
    if (who.via !== "cookie") return refuse(response, who, 403, "proposals are confirmed from the browser or the CLI");
    const principal = leadPrincipal(who);
    if (principal === null) return refuse(response, who, 403, "Your sign-in changed. Sign in again.", "/chat");
    const id = Number(url.pathname.split("/")[2]);
    store.sweepCoordinatorProposals(now);
    const back = body.get("return") === null ? "/chat" : safeReturn(body.get("return"));
    if (op === "dismiss") {
      dismissCoordinatorProposal(store, principal, id, now);
      return redirect(response, back);
    }
    const outcome = confirmCoordinatorProposal(store, principal, id, now, { authority: who.authority, confirm: body.get("confirm") === "yes", via: "web" });
    if (!outcome.ok && (outcome.reason === "not-yours" || outcome.reason === "standing")) {
      return refuse(response, who, outcome.reason === "standing" ? 403 : 404, outcome.said, back);
    }
    return redirect(response, outcome.ok || outcome.reason !== "needs-confirm" ? back : `${back}${back.includes("?") ? "&" : "?"}said=${encodeURIComponent(outcome.said)}`);
  };
  let cachedAttachmentFiles: AttachmentFiles | null | undefined;
  const resolveAttachmentFiles = (): AttachmentFiles | null => {
    if (cachedAttachmentFiles !== undefined) return cachedAttachmentFiles;
    const root = chatAttachmentsRootFor(store);
    if (root === null) { cachedAttachmentFiles = null; return null; }
    try { cachedAttachmentFiles = new AttachmentFiles(root, line => console.error(line)); } catch { cachedAttachmentFiles = null; }
    return cachedAttachmentFiles;
  };

  const resolveLeadPrincipal = (who: Who): VerifiedApprover | null => {
    if (who.via === "cookie") return who.role === "approver" ? leadPrincipal(who) : null;
    if (who.role !== "approver") return null;
    const account = store.accountOf(who.name);
    if (account === null || account.role !== "approver") return null;
    const allowedRepos = who.principal !== undefined
      ? runtime.managedRepos().filter(repo => remoteAllows(store, who.principal!, repo))
      : runtime.managedRepos();
    const verified = verifyApproverStanding(store, who.name, who.generation, allowedRepos);
    return verified.ok ? verified.who : null;
  };

  /** POST /chat/attachments: upload one Lead chat attachment (image, PDF, text/markdown/JSON/code) and return its id. */
  async function chatUploadAttachment(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const principal = resolveLeadPrincipal(who);
    if (principal === null) {
      return respond(response, 403, "application/json", JSON.stringify({ ok: false, error: "standing", message: "Sign in as an approver to attach files in Lead chat." }));
    }
    const body = readForm(posted, CONSOLE_FORMS.chatAttachment);
    const filename = (body.get("filename") ?? "").trim();
    const mime = (body.get("mime") ?? "").trim();
    const dataBase64 = body.get("dataBase64") ?? "";
    if (filename === "" || mime === "" || dataBase64.trim() === "") {
      return respond(response, 400, "application/json", JSON.stringify({ ok: false, error: "invalid_params", message: "filename, mime, and dataBase64 are required." }));
    }
    const files = resolveAttachmentFiles();
    if (files === null) {
      return respond(response, 503, "application/json", JSON.stringify({ ok: false, error: "unavailable", message: "Attachments aren't available on this database." }));
    }
    try {
      const saved = saveConsoleAttachment(store, files, { account: who.name, filename, mime, dataBase64 }, now);
      return respond(response, 200, "application/json", JSON.stringify({
        ok: true,
        attachment: { id: saved.id, filename: saved.filename, mime: saved.mime, bytes: saved.bytes },
      }));
    } catch (err) {
      if (err instanceof AttachmentError) {
        const status = err.code === "too_large" ? 413 : err.code === "unsupported_type" ? 415 : err.code === "unavailable" ? 503 : 400;
        return respond(response, status, "application/json", JSON.stringify({ ok: false, error: err.code, message: err.message }));
      }
      return respond(response, 500, "application/json", JSON.stringify({ ok: false, error: "internal", message: "Couldn't store that attachment." }));
    }
  }

  async function sendLeadMessage(ctx: HandlerContext, mode: { forceJson: boolean; allowBearer: boolean }): Promise<void> {
    const { who, request, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.chat);
    if (!mode.allowBearer && who.via !== "cookie") return refuse(response, who, 403, "chat is a browser surface");
    const requestedTask = body.get("task");
    const focusTask = taskChatFocus(requestedTask, now, who);
    const chatProject = focusTask !== null ? null : chatProjectOf(body.getAll("project"));
    // The enhanced send (package 2): the SAME endpoint, fields, request
    // receipt key, and session binding as the native form — only the
    // answer differs. A fetch that asks for JSON gets the refusal's
    // words or an acceptance instead of a redirect; nothing is retried,
    // cleared, or authorized here that the native POST would not.
    const wantsJson = mode.forceJson || String(request.headers["accept"] ?? "").includes("application/json");
    if (requestedTask !== null && focusTask === null) {
      return wantsJson
        ? respond(response, 404, "application/json", JSON.stringify({ ok: false, said: "That task is not available in this workspace.", session: null }))
        : redirect(response, chatReturnWithSaid("/chat", "That task is not available in this workspace."));
    }
    if (chatProject === undefined) {
      return wantsJson
        ? respond(response, 404, "application/json", JSON.stringify({ ok: false, said: "That project is not available in this workspace.", session: null }))
        : redirect(response, chatReturnWithSaid("/chat", "That project is not available in this workspace."));
    }
    const back = focusTask !== null ? taskChatHref(focusTask.id) : chatProject !== null ? projectChatHref(chatProject) : "/chat";
    const said = (status: number, words: string, session: number | null = null): void =>
      wantsJson ? respond(response, status, "application/json", JSON.stringify({ ok: false, said: words, session })) : redirect(response, chatReturnWithSaid(back, words));
    const parsedAttach = parseAttachmentIdsField(body.get("attachmentIds") ?? body.get("attachments"));
    if (!parsedAttach.ok) return said(400, parsedAttach.message);
    const attachmentIds = parsedAttach.ids;
    const userImages = parseLeadImagesField(body.get("images"));
    const hasAttachments = attachmentIds.length > 0 || userImages.length > 0;
    const rawMessage = (body.get("message") ?? "").trim();
    const effectiveMessage = rawMessage === "" && hasAttachments ? ATTACHMENTS_ONLY_MESSAGE : rawMessage;
    const resultValue = body.get("result");
    const viewedRun = resultValue === null ? null : /^[0-9]{1,15}$/.test(resultValue) ? store.getRun(Number(resultValue)) : null;
    if (resultValue !== null && (body.getAll("result").length !== 1 || viewedRun === null || focusTask === null || !runVisible(viewedRun) || !focusTask.family.versions.some(one => one.refId === viewedRun.taskRef))) {
      return said(409, "That result is no longer available for this task. Review the task before sending.");
    }
    const resultContext = viewedRun === null ? "" : ` The operator is viewing result #${viewedRun.id} from execution ${store.externalIdFor(viewedRun.taskRef)}. Use get_result for that exact execution and run when responding to feedback; do not substitute another result.`;
    // The task composer's mode (console v2): fixed words for this turn only.
    // It steers what the lead proposes and grants nothing: every action
    // still arrives as a card the person confirms under its own rules.
    const modeValue = body.get("mode");
    if (modeValue !== null && (focusTask === null || body.getAll("mode").length !== 1 || !Object.hasOwn(TASK_COMPOSER_MODES, modeValue))) {
      return said(400, "Choose Build, Plan only or Just answer, then send again. Your draft is saved.");
    }
    const modeContext = modeValue === null ? "" : ` ${TASK_COMPOSER_MODES[modeValue as TaskComposerMode]}`;
    const enabled = chatEnablement(chatProject);
    if (!enabled.ok) return said(409, enabled.why);
    // A live mate session: the message is a mate turn — no password, the
    // session's ceremony already covered it (§1); the engine refuses on
    // its own terms and the thread shows why.
    let leadSession = who.role === "approver" ? store.activeLeadSession(who.name, enabled.credentialKey) : null;
    // Quiet page visits: a membership conversation starts with its first message, never with a page view. A page
    // shown before one existed binds its sends to session 0; that send starts it (the same approver standing a visit
    // used to need), and a retry or double submit of the same request lands in the conversation it started.
    let startedHere = false;
    const binding = body.getAll("request-session");
    const unbound = binding.length === 0 || (binding.length === 1 && binding[0] === String(NOT_STARTED_SESSION));
    if (!unbound && leadSession === null && store.activeLeadSession(who.name) !== null) return said(409, "The Lead conversation changed. Reload and send your message again.");
    if (who.role === "approver" && enabled.billing === "subscription" && unbound) {
      const principal = resolveLeadPrincipal(who);
      if (principal === null) return wantsJson ? said(403, "Your sign-in changed. Sign in again.") : refuse(response, who, 403, "Your sign-in changed. Sign in again.", back);
      const sentRequest = body.get("request");
      if (sentRequest !== null && (body.getAll("request").length !== 1 || !/^[a-f0-9]{32}$/.test(sentRequest))) return said(409, "This conversation changed. Reload it before sending your message.");
      const usable = leadSession !== null && leadSession.ceilingDigest === principal.ceilingDigest && leadSession.approverGeneration === principal.generation;
      // The conversation this very request started, if it started one: a retry or double submit lands only there.
      const startedBy = sentRequest === null ? null : store.leadStartReceipt(who.name, sentRequest);
      if (startedBy !== null) {
        if (!usable || leadSession === null || leadSession.id !== startedBy.session) return said(409, "This conversation ended or changed. Reload it before sending your message.", leadSession?.id ?? null);
        startedHere = true;
      } else if (usable && leadSession !== null) {
        // A page that showed no conversation never sends into one it did not start.
        if (binding.length === 1) return said(409, "This conversation changed. Reload it before sending your message.", leadSession.id);
      } else {
        // Nothing starts for a message that would be refused anyway.
        if (effectiveMessage === "" || rawMessage.length > LEAD_MESSAGE_MAX_CHARS) return said(400, `a message is 1 to ${LEAD_MESSAGE_MAX_CHARS} characters`);
        if (rawMessage !== "" && scanForSecrets(rawMessage).length > 0) return said(400, "that looks like a credential — chat never forwards or stores those");
        if (attachmentIds.length > 0) {
          try { readyConsoleAttachments(store, who.name, attachmentIds, now); }
          catch (err) { return said(400, err instanceof AttachmentError ? err.message : "An attachment isn't available any more. Attach it again."); }
        }
        const scope = chatScopeOf(focusTask, chatProject);
        // The start and its record are one write: a retry finds it, and never starts a second conversation.
        const started = startLeadConversation(who, principal, enabled, 0, true, now, scope, sentRequest ?? undefined);
        if (started === null) return said(409, "Lead is answering another message. Send again when it finishes.");
        leadSession = store.activeLeadSession(who.name, enabled.credentialKey);
        if (leadSession === null || leadSession.id !== started) return said(409, "This conversation changed. Reload it before sending your message.");
        startedHere = true;
      }
    }
    if (leadSession !== null) {
      const sentRequest = body.get("request");
      if (sentRequest !== null && !startedHere && (body.getAll("request").length !== 1 || body.getAll("request-session").length !== 1 || body.get("request-session") !== String(leadSession.id))) {
        return said(409, "This conversation changed. Reload it before sending your message.");
      }
      // Every send has one identity (a form without one gets it here): a message that waits is known by it.
      const requestId = sentRequest ?? randomBytes(16).toString("hex");
      const principal = resolveLeadPrincipal(who);
      if (principal === null) return wantsJson ? said(403, "Your sign-in changed. Sign in again.") : refuse(response, who, 403, "Your sign-in changed. Sign in again.", back);
      if (effectiveMessage === "" || rawMessage.length > LEAD_MESSAGE_MAX_CHARS) {
        return said(400, `a message is 1 to ${LEAD_MESSAGE_MAX_CHARS} characters`, leadSession.id);
      }
      let readyRows: AttachmentRow[] = [];
      if (attachmentIds.length > 0) {
        try { readyRows = readyConsoleAttachments(store, who.name, attachmentIds, now); }
        catch (err) { return said(400, err instanceof AttachmentError ? err.message : "An attachment isn't available any more. Attach it again.", leadSession.id); }
      }
      const opened = store.openLeadThread(who.name, principal.ceilingDigest, now, chatScopeOf(focusTask, chatProject));
      // The personal queue (docs/plans/lead-message-queue.md): while this person's lead is busy, or something of theirs
      // waits, the message waits its turn instead of being refused. A request the engine already took replays as before.
      const queueContext: LeadQueueContext | null = focusTask !== null
        ? { task: focusTask.id, ...(viewedRun === null ? {} : { result: viewedRun.id }), ...(modeValue === null ? {} : { mode: modeValue }) }
        : chatProject !== null ? { project: chatProject } : null;
      // The images and uploaded attachments sent with it wait with it (kept beside the database as the message's
      // attachments; the queue gives them to its turn), exactly as they go with a message that runs now.
      const queueIt = () => runtime.personalQueue.queue.sendOrQueue({ approver: who.name, approverGeneration: principal.generation, session: leadSession.id,
        ceilingDigest: principal.ceilingDigest, thread: opened.thread.id, text: rawMessage, requestId, context: queueContext,
        ...(userImages.length > 0 ? { images: userImages } : {}),
        ...(attachmentIds.length > 0 ? { attachmentIds } : {}) }, clock());
      // A message the engine would refuse for a secret never waits (nothing stored): it goes straight to the engine,
      // which refuses it before any row exists, exactly as when the lead is free.
      if (scanForSecrets(rawMessage).length === 0 && store.leadRequestReceipt(leadSession.id, requestId) === null) {
        let decided: ReturnType<typeof queueIt>;
        try { decided = queueIt(); }
        catch (err) { return said(400, err instanceof AttachmentError ? err.message : "An attachment isn't available any more. Attach it again.", leadSession.id); }
        if (decided.kind === "conflict") return said(409, "This message was already sent with different words. Reload the conversation to see it.", leadSession.id);
        if (decided.kind === "full") return said(409, decided.message, leadSession.id);
        if (decided.kind === "queued") {
          runtime.personalQueue.kick();
          return wantsJson
            ? respond(response, 202, "application/json", JSON.stringify({ ok: true, queued: true, session: leadSession.id, task: focusTask?.id ?? "", ...(chatProject === null ? {} : { project: chatProject }), request: requestId, message: decided.row.message, status: decided.row.status }))
            : redirect(response, chatReturnWithLatest(back));
        }
      }
      // Idle-turn attachments: prepare images + DATA entries before admission (so secret scanning & budget reservation
      // cover them), bind rows atomically to `messageId` inside `onAdmitted`, and pass `attachments` for `get_attachment`.
      const files = resolveAttachmentFiles();
      const prepared = readyRows.length > 0 ? turnAttachmentsForRows(files, readyRows) : { images: [], entries: [] };
      const turnImages = [...prepared.images, ...userImages].slice(0, LEAD_MAX_IMAGES_PER_MESSAGE);
      // The live display starts once this message holds a turn: a refusal (a secret, a turn still running) never blanks
      // the display of a reply that is still running in the same conversation.
      let onProgress: ((event: LeadProgress) => void) | undefined;
      // Partials are shaped as the final reply is: for this message, with this console's own addresses.
      const liveShape: ShapeOptions = { asked: effectiveMessage, appOrigin: requestContext.getStore()?.appOrigins ?? null };
      const ended = (ok: boolean) => { if (onProgress !== undefined) endLiveTurn(opened.thread.id, ok, onProgress); };
      // JSON senders keep the draft until admission or queueing. Admission happens before the model runs.
      type Admission = { refused: string } | { queued: boolean };
      const { promise: admission, resolve: finishAdmission } = deferredAdmission<Admission>();
      // Detached work never carries this request's browser session (Passwordless reads it): it runs with no session facts.
      const canActLocally = who.via === "cookie" && viewAllowed(request, who);
      const wantsInstantLocal = canActLocally && body.get("instant") === "1";
      const noteForCookie = (words: string): void => { if (who.via === "cookie") noteLead(who.session.csrf, null, words); };
      void freshFacts.run(null, () => runLeadTurn({ store, who: principal, session: leadSession, thread: opened.thread, config: enabled.config, key: enabled.key, message: effectiveMessage,
        ...(rawMessage === "" ? { queuedText: rawMessage } : {}),
        ...(turnImages.length > 0 ? { images: turnImages } : {}),
        ...(prepared.entries.length > 0 ? { attachmentFiles: prepared.entries } : {}),
        ...(files !== null ? { attachments: files } : {}),
        onAdmitted: (_turn, messageId) => {
          if (messageId !== undefined) {
            if (attachmentIds.length > 0) attachConsoleReady(store, who.name, attachmentIds, messageId, opened.thread.id, clock());
            if (userImages.length > 0 && files !== null) attachConsoleImages(store, files, { account: who.name, message: messageId, thread: opened.thread.id, images: userImages }, clock());
          }
          onProgress = beginLiveTurn(opened.thread.id, liveShape);
          finishAdmission({ queued: false });
        }, onProgress: event => onProgress?.(event), channel: "console", requestId,
        // The workbench's look and safe reversible local actions are this computer's person's own: a browser session
        // from this computer, signed in as this computer's local owner, or as the one person of a single-person install.
        ...(canActLocally ? {
          view: viewRunner,
          ...(wantsInstantLocal ? { instantLocal: { authority: who.authority, evidenceRoot, chatProvider: teamChatProvider } } : {}),
          ...(extras?.directChatStop === undefined ? {} : { directChatStop: extras.directChatStop }),
          ...(extras?.directChatDiff === undefined ? {} : { directChatDiff: extras.directChatDiff }),
          ...(extras?.publishDirectChat === undefined ? {} : { publishDirectChat: extras.publishDirectChat }),
          ...(extras?.sharedBrowser === undefined ? {} : { sharedBrowser: extras.sharedBrowser }),
        } : {}), ...(focusTask === null && chatProject !== null ? { context: `Current project: ${projectName(chatProject)} (${chatProject}). Keep this conversation about that project unless the operator explicitly asks to broaden it; use it as the repo for project tools.` } : {}), ...(focusTask === null ? {} : { context: `Current task: ${focusTask.id}. Read it with get_task before answering or proposing changes. Read its currentExecution next and bind new actions to that exact execution. Never replace the target of a prior proposal with a newer revision. Keep this turn about that task unless the operator explicitly asks to broaden it.${resultContext}${modeContext}` }), fetcher: chatFetcher, ...(options.subscriptionChatRunner === undefined ? {} : { subscriptionRunner: options.subscriptionChatRunner }), clock, evidenceRoot }))
        .then(outcome => {
          // Lost a race to another turn of this person's between deciding and admission: it waits instead of being refused.
          if (!outcome.ok && "refused" in outcome && (outcome.refused === "concurrent" || outcome.refused === "backlog")) {
            try {
              if (queueIt().kind === "queued") {
                finishAdmission({ queued: true });
                ended(false);
                return;
              }
            } catch { /* fall through to refusal */ }
          }
          // A turn that saved its outcome in the thread (one stopped at its deadline) is said there, once. Any other turn
          // that ended failed is said from its saved row (leadConversationRows `failure`), which a restart keeps; only a
          // refusal before any turn existed is said from memory.
          if (!outcome.ok && !("saved" in outcome && outcome.saved === true) && !("turn" in outcome)) noteForCookie(outcome.message);
          finishAdmission(outcome.ok ? { queued: false } : { refused: outcome.message });
          ended(outcome.ok);
        })
        .catch(err => {
          const msg = err instanceof AttachmentError ? err.message : "Lead could not start this message. Try again.";
          finishAdmission({ refused: msg });
          noteForCookie(err instanceof AttachmentError ? err.message : "the turn failed unexpectedly");
          ended(false);
        })
        // A personal turn ended: the next waiting message (this person's or anyone's) may start now.
        .finally(() => runtime.personalQueue.kick());
      if (wantsJson) {
        // Browser clients poll their request receipt. The TUI and engine/chat/send treat this response as acknowledgement.
        const waitForAdmission = mode.forceJson || request.headers["x-toolroll-client"] === "terminal";
        const result = waitForAdmission ? await admission : { queued: false };
        if ("refused" in result) return said(409, result.refused, leadSession.id);
        if (waitForAdmission && !result.queued && !store.leadRequestReceived(leadSession.id, requestId)) return said(409, "Lead did not receive the message. Send it again.", leadSession.id);
        return respond(response, 202, "application/json", JSON.stringify({ ok: true, ...(result.queued ? { queued: true } : {}),
          session: leadSession.id, task: focusTask?.id ?? "", ...(chatProject === null ? {} : { project: chatProject }), request: requestId }));
      }
      return redirect(response, chatReturnWithLatest(back));
    }
    if (wantsJson) return said(409, "This conversation ended. Reload to continue.");
    if (who.via !== "cookie") return said(409, "Start a Lead conversation first.");
    if (focusTask !== null) {
      return redirect(response, chatReturnWithSaid(back, "Start the conversation first, then ask about this task without another password prompt."));
    }
    if (enabled.billing === "subscription") {
      return redirect(response, `/chat?said=${encodeURIComponent("start the conversation first — the one password ceremony opens the subscription-backed session")}`);
    }
    // The password, typed again, on EVERY message (v2 ruling 2): chat is
    // spend, and a seven-day cookie is not a spend credential.
    const message = (body.get("message") ?? "").trim();
    if (message === "" || message.length > 2_000) {
      return redirect(response, `/chat?said=${encodeURIComponent("a message is 1 to 2000 characters")}`);
    }
    // Secrets refuse BEFORE any row or request exists — nothing stored,
    // nothing sent (v3 brief; scanForSecrets is the same high-confidence
    // set the evidence path trusts).
    if (scanForSecrets(message).length > 0) {
      return redirect(response, `/chat?said=${encodeURIComponent("that looks like a credential — chat never forwards or stores those")}`);
    }
    store.sweepStaleChatTurns(now);
    const turnRepos = managedRepos();
    const snapshot = withDispatchDiagnoses(store, store.chatSnapshot(turnRepos, now), now);
    const { document } = buildDataDocument(snapshot);
    // The WHOLE outbound body is scanned — a token in a task title
    // refuses the turn exactly like one typed in the box (v2 ruling 4).
    const composed = composeRequest({
      provider: enabled.config.provider,
      model: enabled.config.model,
      key: "",
      dataDocument: document,
      userMessage: message,
    });
    if (scanForSecrets(composed.body).length > 0) {
      return redirect(response, `/chat?said=${encodeURIComponent("fleet context contains something credential-shaped — chat refuses to send it; find and remove it first")}`);
    }
    // Sprint 8: the organisation policy allows this chat's provider and model, or the turn doesn't start.
    const disallowed = store.agentPolicyRefusal(enabled.config.provider, enabled.config.model);
    if (disallowed !== null) return redirect(response, `/chat?said=${encodeURIComponent(disallowed)}`);
    const reserved = worstCaseForPrice(enabled.price, Buffer.byteLength(composed.body, "utf8"), composed.maxOutputTokens);
    // The password comes last, right where the turn opens: every refusal above leaves an explicit re-check unspent,
    // and a turn that doesn't open (a cap, a budget) puts it back.
    const password = body.get("token") ?? "";
    const opened = spendingOnlyOnSuccess(() => {
      // Typed now, or (cockpit B2) a password or explicit provider re-check given on this session, on a direct local
      // request, within its window. An ordinary provider sign-in never starts that window.
      if (!withFreshness("chat-send", () => authenticateApprover(who, password)).ok) return null;
      return store.openChatTurn(
        {
          approver: who.name,
          credentialKey: enabled.credentialKey,
          provider: enabled.config.provider,
          model: enabled.config.model,
          reservedMicrousd: reserved,
          dailyTurns: resolveChatDailyTurns(enabled.config.provider, enabled.config.dailyTurns),
          weeklyCeilingMicrousd: enabled.config.weeklyCeilingMicrousd,
          deadlineMs: TURN_WALL_CLOCK_MS + 10_000,
        },
        now,
      );
    }, result => result === null || !result.ok);
    if (opened === null) {
      return redirect(response, `/chat?said=${encodeURIComponent("chat spends — your password, typed again, with every message")}`);
    }
    if (!opened.ok) {
      const said =
        opened.reason === "latched"
          ? "a turn with unknown cost blocks this credential — acknowledge it below first"
          : opened.reason === "concurrent"
            ? "one turn at a time — this one is still running"
            : opened.reason === "daily-cap"
              ? "the daily turn cap is reached"
              : opened.reason === "monthly-budget"
                ? "a monthly budget this counts toward holds it: used up, or its cost can't be priced yet (the Spend page says which)"
                : "the weekly spend ceiling would be exceeded";
      return redirect(response, `/chat?said=${encodeURIComponent(said)}`);
    }
    void runChatTurn(opened.id, who.session, enabled, message, document, turnRepos);
    return redirect(response, "/chat#latest");
  }
  const chatSend = (ctx: HandlerContext): Promise<void> => sendLeadMessage(ctx, { forceJson: false, allowBearer: false });
  const engineChatSend = (ctx: HandlerContext): Promise<void> => sendLeadMessage(ctx, { forceJson: true, allowBearer: true });

  // ---- The lead's questions answered from the Needs-you tray (chat-v2.md V2-B1) ------------------------------------
  // An answer is the person's own next message in the thread that asked, through the same door as anything they type
  // (sendLeadMessage): the same standing, session, queue and refusals. Only the person the lead asked may answer, only
  // while the question is open and the thread it was asked in is still their live one; nothing else is read from the
  // body, so no approval, nonce or digest rides along.
  const askSaid = (response: HandlerContext["response"], status: number, said: string): void => respond(response, status, "application/json", JSON.stringify({ ok: false, said }));
  /** The signed-in approver as they stand now, or null after the refusal was sent. */
  function proveApprover(ctx: HandlerContext): { name: string } | null {
    const { who, request, response } = ctx;
    if (who.via === "cookie") {
      const current = rereadBrowser(runtime, request, who);
      if (current === null || current.role !== "approver") { askSaid(response, 403, "Sign in as an approver to answer the Lead."); return null; }
      return { name: current.name };
    }
    const account = store.accountOf(who.name);
    if (who.via !== "bearer" || account === null || account.revokedAt !== null || account.generation !== who.generation || account.role !== "approver" || who.principal?.scope !== "act") {
      askSaid(response, 403, "Sign in as an approver to answer the Lead."); return null;
    }
    return { name: who.name };
  }
  /** The thread's project: its project scope, or its task's project; null for the central thread. */
  const threadProjectOf = (thread: LeadThread): string | null =>
    thread.scope.kind === "project" ? thread.scope.key : thread.scope.kind === "task" ? store.lookupRef(thread.scope.key)?.repo ?? null : null;
  /** The question named in the path as this caller may act on it, or null after the refusal was sent. The route admits
   * as /engine/chat/send does; the same is proved again here, at the moment of use: no project-limited person or
   * project-limited token, and the thread's project visible to this caller and within their access now. */
  function askOf(ctx: HandlerContext, person: { name: string }): { turn: number; found: ReturnType<Store["leadAskState"]>; thread: LeadThread } | null {
    const { url, response, now, who } = ctx;
    const turn = Number(url.pathname.split("/")[4]);
    const leadTurn = Number.isSafeInteger(turn) ? store.getLeadTurn(turn) : null;
    const ask = leadTurn === null ? null : store.leadAsk(turn);
    // Someone else's question is no question of this person's: the same words as none.
    if (leadTurn === null || ask === null || leadTurn.approver !== person.name) { askSaid(response, 404, "No such question."); return null; }
    const thread = store.getLeadThread(ask.thread);
    if (thread === null) { askSaid(response, 404, "No such question."); return null; }
    const project = threadProjectOf(thread);
    const limited = runtime.restricted() || store.accountOf(person.name)?.projects !== null || (who.via === "bearer" && who.principal?.projects != null);
    if (limited || (project !== null && (!visible(project) || !managedRepos().includes(project) || !store.accountCanAccess(person.name, project)))) {
      askSaid(response, 403, "This area requires instance access. Your account operates within its assigned projects.");
      return null;
    }
    return { turn, found: store.leadAskState(turn, now), thread };
  }
  async function engineChatAskAnswer(ctx: HandlerContext): Promise<void> {
    const { response, now } = ctx;
    const person = proveApprover(ctx);
    if (person === null) return;
    const named = askOf(ctx, person);
    if (named === null) return;
    const { turn, found, thread } = named;
    if (found.state !== "open") return askSaid(response, 409, found.state === "answered" ? "This question was already answered." : "This question expired. If it still matters, say it in the thread.");
    if (store.handle.prepare("SELECT 1 FROM team_conversation WHERE thread = ?").get(thread.id) !== undefined) return askSaid(response, 409, "Answer this question in its shared thread.");
    if (thread.closedAt !== null || store.liveLeadThreadFor(person.name, thread.scope)?.id !== thread.id) return askSaid(response, 409, "That question belongs to an earlier conversation. Open the thread to continue.");
    const raw = jsonBodyOf(ctx.posted);
    if (raw === null || !raw.ok) return askSaid(response, 400, "Send the answer as JSON: an option number or your own words.");
    const keys = Object.keys(raw.data);
    const option = raw.data["option"], words = raw.data["text"];
    const chosen = keys.length === 1 && keys[0] === "option" && typeof option === "number" && Number.isInteger(option) && option >= 0 && option < found.ask.options.length ? found.ask.options[option]! : null;
    const typed = keys.length === 1 && keys[0] === "text" && typeof words === "string" && words.trim() !== "" && words.length <= 4_000 ? words.trim() : null;
    if (chosen === null && typed === null) return askSaid(response, 400, "Send the answer as JSON: an option number or your own words.");
    const posted = new URLSearchParams({ message: chosen ?? typed! });
    if (thread.scope.kind === "task") posted.set("task", thread.scope.key);
    if (thread.scope.kind === "project") posted.set("project", thread.scope.key);
    await sendLeadMessage({ ...ctx, posted }, { forceJson: true, allowBearer: true });
    // Sent: the question is answered by that message, and a saved answer for it is spent.
    if (store.leadAskState(turn, now).state === "answered") store.handle.prepare("DELETE FROM tray_draft WHERE account = ? AND need_id = ?").run(person.name, `ask:${turn}`);
  }
  async function engineChatAskDismiss(ctx: HandlerContext): Promise<void> {
    const { response, now } = ctx;
    const person = proveApprover(ctx);
    if (person === null) return;
    const named = askOf(ctx, person);
    if (named === null) return;
    const raw = jsonBodyOf(ctx.posted);
    if (raw !== null && (!raw.ok || Object.keys(raw.data).length !== 0)) return askSaid(response, 400, "A dismissal takes no body.");
    const { turn, thread } = named;
    const team = store.handle.prepare("SELECT id FROM team_conversation WHERE thread = ?").get(thread.id);
    const threadKey = team === undefined ? `lead:${thread.id}` : `team:${String(team["id"])}`;
    // Dismissed in the tray only: the lead is told nothing, the question stays in the thread, and it leaves the tray.
    store.transact(() => {
      store.handle.prepare(`INSERT INTO decision_anchor (kind, ref, thread_key, under_message_key, created_at, dismissed_at, dismissed_by) VALUES ('lead_ask', ?, ?, NULL, ?, ?, ?)
        ON CONFLICT(kind, ref) DO UPDATE SET dismissed_at = excluded.dismissed_at, dismissed_by = excluded.dismissed_by`).run(String(turn), threadKey, now.toISOString(), now.toISOString(), person.name);
      store.handle.prepare("DELETE FROM tray_draft WHERE account = ? AND need_id = ?").run(person.name, `ask:${turn}`);
    });
    respond(response, 200, "application/json", JSON.stringify({ ok: true }));
  }
  async function chatFile(ctx: HandlerContext): Promise<void> {
    const { url, who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.chatFile);
    if (who.via !== "cookie") return refuse(response, who, 403, "chat is a browser surface");
    const key = url.pathname.split("/")[3] as string;
    const chat = who.session.chat;
    const candidate = chat?.candidates.get(key);
    // The filing act creates durable rows from model text: password again.
    const password = body.get("token") ?? "";
    if (password === "" || !authenticateApprover(who, password).ok) {
      return redirect(response, `/chat?said=${encodeURIComponent("filing a draft takes your password, typed again")}`);
    }
    if (chat === undefined || candidate === undefined) {
      return refuse(response, who, 404, "that draft is gone — drafts live in the session and do not survive restarts", "/chat");
    }
    // Single-use CAS with no await between check and claim (v2 new 3).
    if (candidate.state !== "pending") return refuse(response, who, 409, "that draft is already being filed", "/chat");
    candidate.state = "filing";
    const enabled = chatEnablement();
    if (!enabled.ok || candidate.approver !== who.name || candidate.ceilingDigest !== chatCeilingDigest()) {
      candidate.state = "pending";
      return refuse(response, who, 409, "the world changed since this draft was made — it cannot be filed", "/chat");
    }
    // Re-validated at the act: the door runs every field check again, and
    // the fields are scanned for secrets before they become durable.
    const acceptanceFields = candidate.draft.acceptance.flatMap(c => [c.statement, ...(c.how === null ? [] : [c.how])]);
    const fields = [candidate.draft.title, candidate.draft.goal, candidate.draft.outOfScope ?? "", ...candidate.draft.touches, ...acceptanceFields];
    if (scanForSecrets(fields.join("\n")).length > 0) {
      chat.candidates.delete(key);
      return refuse(response, who, 400, "that draft contains something credential-shaped — discarded", "/chat");
    }
    const filedVia = `chat:${enabled.config.provider}`;
    const made = fileTaskProposal(
      store,
      {
        title: candidate.draft.title,
        repo: candidate.repoPath,
        goal: candidate.draft.goal,
        outOfScope: candidate.draft.outOfScope,
        touches: candidate.draft.touches,
        acceptance: candidate.draft.acceptance,
        filedVia, filedBy: { name: who.name, kind: "person" as const },
        admittedRepos: managedRepos(),
      },
      now,
    );
    if (!made.ok) {
      candidate.state = "pending";
      return refuse(response, who, 400, `the door refused it: ${made.message}`, "/chat");
    }
    chat.candidates.delete(key);
    return redirect(response, taskHref(made.id));
  }
  async function chatAckSend(ctx: HandlerContext): Promise<void> {
    const { url, who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.chatAck);
    if (who.via !== "cookie") return refuse(response, who, 403, "acknowledgement is a browser ceremony");
    const turn = store.getChatTurn(Number(url.pathname.split("/")[3]));
    if (turn === null) return refuse(response, who, 404, "no such turn", "/chat");
    const password = body.get("token") ?? "";
    if (password === "" || !authenticateApprover(who, password).ok) {
      return refuse(response, who, 403, "acknowledging unknown spend takes your password", "/chat");
    }
    const nonce = body.get("nonce") ?? "";
    if (!consumeApprovalNonce(nonce, who.name, `chat-ack-${turn.id}`, String(turn.reservedMicrousd))) {
      return refuse(response, who, 409, "this screen expired — reopen it and read the terms again", "/chat");
    }
    if (!store.acknowledgeChatTurn(turn.id, who.name, now)) {
      return refuse(response, who, 409, "already acknowledged", "/chat");
    }
    return redirect(response, "/chat");
  }
  /** Chat's first run: the steps, first tasks until the first task exists, and the sandbox while no agent is signed in. */
  function chatFirstRun(now: Date, project: string | null): BrowserFirstRun | undefined {
    const repo = project ?? managedRepos()[0] ?? null;
    // Done only when a task in this project could start: a live builder bound to it, as dispatch decides.
    const steps = withBuilderStep(firstRunStepsNow(now), builderReadyFor(store, firstRunBuilderRepo(store, project, visible, managedRepos()), now));
    if (steps === null) return undefined;
    const taskFiled = steps.find(one => one.key === "task")?.done ?? true;
    const agent = steps.find(one => one.key === "agent");
    const lead = leadWords();
    const detectedAgents = browserFirstRunAgentsFromCache(runtime.localAgents, runtime.localSignIn);
    return {
      steps,
      suggestions: taskFiled || repo === null ? [] : firstTasksFor(repo),
      sandbox: null,
      intro: HOW_IT_WORKS,
      lead: lead === null ? null : { words: `Chat uses ${lead}`, href: "/settings/lead" },
      // With no lead yet and no agent signed in, the page asks this computer again on its own.
      recheck: store.getChatConfig() === null && agent !== undefined && !agent.done ? "/lead/check" : null,
      ...(detectedAgents === null ? {} : { detectedAgents }),
    };
  }
  /** After the first Ready result, once (onboarding): the phone, by a chat app or the console over Tailscale. */
  /** Chat's one-line pointer to the phone setup: after the first Ready result, until put away or Telegram is paired. */
  function phoneCard(who: Who & { via: "cookie" }, now: Date): BrowserPhoneCard | undefined {
    if (who.role !== "approver" || store.isDemo() || store.firstSuccessAt(now) === null || store.installationFact(PHONE_CARD_FACT) !== null) return undefined;
    const botId = options.telegramTokenFile === undefined ? null : loadBotToken(process.env, options.telegramTokenFile)?.botId ?? null;
    if (botId !== null && store.liveTelegramBindings(botId).length > 0) return undefined;
    return phoneSetup(who);
  }
  /** The project a chat request names: exactly one, visible to this person
   * and one of this console's projects; undefined when refused. */
  function chatProjectOf(values: string[]): string | null | undefined {
    if (values.length === 0) return null;
    const wanted = values[0] ?? "";
    return values.length === 1 && visible(wanted) && managedRepos().includes(wanted) ? wanted : undefined;
  }
  /** Which live display each progress handle started: ending a turn ends only its own display (a turn stopped from
   * another window that settles late can never end the next turn's). */
  const progressOf = new WeakMap<(event: LeadProgress) => void, LiveTurn>();
  function beginLiveTurn(thread: number, shape: ShapeOptions = {}, automatic = false): (event: LeadProgress) => void {
    const previous = liveTurns.get(thread);
    if (previous?.expiry) clearTimeout(previous.expiry);
    const live: LiveTurn = { automatic, steps: [], done: false, ok: false, listeners: previous?.listeners ?? new Set(), startedAt: clock().getTime(), stepAt: [], reply: createLiveReply(shape) };
    liveTurns.set(thread, live);
    // A page that has this conversation open follows the reply (GET /live, its chat room).
    runtime.liveTurnStarted(thread);
    const newStep = () => { live.steps.push({ tools: [], toolCalls: [], text: "" }); live.stepAt!.push(clock().getTime()); };
    const current = () => live.steps.at(-1) ?? (newStep(), live.steps.at(-1)!);
    const progress = (event: LeadProgress): void => {
      if (live.done) return;
      live.turn ??= event.turn;
      live.reply?.push(event);
      if (event.kind === "step") newStep();
      else if (event.kind === "tool") {
        current().tools.push(event.label);
        current().toolCalls.push({ id: event.id, label: event.label, state: "running" });
      } else if (event.kind === "tool-result") {
        for (const step of live.steps) {
          const index = step.toolCalls.findIndex(tool => tool.id === event.id);
          if (index !== -1) {
            if (event.label) step.tools[index] = event.label;
            step.toolCalls[index] = { ...step.toolCalls[index]!, ...(event.label ? { label: event.label } : {}), ...event.outcome };
            break;
          }
        }
      } else if (event.kind === "text") {
        current().text = event.text;
        (live.confirmed ??= [])[live.steps.length - 1] = event.final === true;
      } else if (event.kind === "blocked") {
        // Held back as a possible password or key: no step keeps its words (the Live grid's tile reads these too).
        for (const step of live.steps) step.text = "";
      }
      for (const listener of live.listeners) listener();
    };
    progressOf.set(progress, live);
    return progress;
  }
  function endLiveTurn(thread: number, ok: boolean, progress?: (event: LeadProgress) => void): void {
    const live = liveTurns.get(thread);
    if (live === undefined || live.done) return;
    if (progress !== undefined && progressOf.get(progress) !== live) return;
    live.done = true;
    live.ok = ok;
    live.reply?.close(ok ? "answered" : "failed");
    live.endedAt = clock().getTime();
    for (const listener of live.listeners) listener();
    live.expiry = setTimeout(() => { if (liveTurns.get(thread) === live) liveTurns.delete(thread); }, 60_000);
    live.expiry.unref();
  }
  function noteLead(csrf: string, turn: number | null, message: string): void {
    if (leadSaid.size >= 500) {
      const oldest = leadSaid.keys().next().value;
      if (oldest !== undefined) leadSaid.delete(oldest);
    }
    leadSaid.set(csrf, { turn, message });
  }
  function takeLeadNote(csrf: string, liveSession: number | null): string | null {
    const noted = leadSaid.get(csrf);
    if (noted === undefined) return null;
    leadSaid.delete(csrf);
    if (noted.turn === null) return noted.message;
    const turn = store.getLeadTurn(noted.turn);
    return turn !== null && turn.session === liveSession ? noted.message : null;
  }
  /** A finished demo exchange's result, read back from the evidence its run actually stored. */
  function demoResultView(exchange: DemoExchange): DemoResultView | null {
    if (exchange.runId === null || exchange.taskId === null) return null;
    const artifacts = store.artifactsFor(exchange.runId);
    const text = (kind: string): string | null => {
      const artifact = artifacts.find(one => one.kind === kind);
      if (artifact === undefined) return null;
      const read = readVerifiedArtifact(evidenceRoot, artifact);
      return read.ok ? read.content.toString("utf8") : null;
    };
    const shot = artifacts.find(one => one.kind === "screenshot");
    const stat = (() => { try { return JSON.parse(text("diff-stat") ?? "null") as { additions: number; deletions: number; fileCount: number } | null; } catch { return null; } })();
    const assignment = assignmentOf(store, exchange.taskId, clock(), { principal: "operator", repos: managedRepos() }, evidenceRoot);
    const log = text("check-log");
    return {
      diff: text("terminal-diff"),
      checkLog: log === null ? null : log.slice(log.indexOf("$ ") === -1 ? 0 : log.indexOf("$ ")),
      checks: { status: assignment?.receipt?.checks.status ?? "unavailable", detail: assignment?.receipt?.checks.detail ?? "Saved checks are unavailable." },
      screenshot: shot === undefined ? null : { href: `/r/${exchange.runId}/evidence/${shot.id}`, caption: exchange.plan.screenshot.caption },
      additions: stat?.additions ?? 0,
      deletions: stat?.deletions ?? 0,
      files: stat?.fileCount ?? 0,
      taskHref: taskHref(exchange.taskId),
    };
  }

  function storeChatKey(provider: DirectChatProviderId, key: string): { ok: true } | { ok: false; message: string } {
    // OpenRouter is the one shared key (openrouter-key.ts): the lead's form writes it where builders and Direct Chat read
    // it, and the lead's old file goes, so a person's new key is the only one left.
    if (provider === "openrouter-api") {
      if (!plausibleChatKey(provider, key)) return { ok: false, message: "that does not look like an API key (expected sk-…) — nothing was stored" };
      if (!saveOpenRouterKey(key, { home: runtime.providerHome, configDir: options.configDir }).ok) return { ok: false, message: "that does not look like an API key — nothing was stored" };
      runtime.catalogCache = null;
      return { ok: true };
    }
    if (options.configDir === undefined) {
      return { ok: false, message: "this server has no config directory — export the key in the serve environment instead" };
    }
    if (!plausibleChatKey(provider, key)) {
      return { ok: false, message: "that does not look like an API key (expected sk-…) — nothing was stored" };
    }
    const file = join(options.configDir, `chat-key-${provider}`);
    writeFsFileSync(file, `${key.trim()}\n`, { mode: 0o600 });
    // writeFileSync applies the mode only on creation; assert it regardless.
    chmodSync(file, 0o600);
    runtime.catalogCache = null; // a new key may see a different catalog
    return { ok: true };
  }

  function forgetChatKey(provider: DirectChatProviderId): string | null {
    if (provider === "openrouter-api") {
      const forgotten = forgetOpenRouterKey({ home: runtime.providerHome, configDir: options.configDir });
      runtime.catalogCache = null;
      return forgotten.warning;
    }
    if (options.configDir === undefined) return null;
    try {
      rmFileSync(join(options.configDir, `chat-key-${provider}`));
    } catch {
      // never stored — nothing to forget
    }
    runtime.catalogCache = null;
    return null;
  }

  /** Session-memory hygiene: drafts age out; a filed or dead session frees
   * its bytes; the per-approver cap spans ALL that approver's sessions. */
  function sweepChatDrafts(nowMs: number): void {
    for (const session of sessions.values()) {
      if (session.chat === undefined) continue;
      for (const [key, candidate] of session.chat.candidates) {
        if (nowMs - candidate.createdAt > CHAT_CANDIDATE_TTL_MS) session.chat.candidates.delete(key);
      }
    }
  }

  /** The one network call a turn makes, run detached from the request that
   * opened it. Every failure maps to the closed enum BEFORE anything can
   * log it; a turn that may have started but has no usable usage LATCHES
   * (unknown spend blocks the credential until acknowledged).  */
  async function runChatTurn(
    turnId: number,
    session: Session,
    enabled: Extract<ChatEnablement, { ok: true; billing: "metered" }>,
    userMessage: string,
    dataDocument: string,
    turnRepos: readonly string[],
  ): Promise<void> {
    const started = store.startChatTurn(turnId, new Date());
    if (!started.ok) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TURN_WALL_CLOCK_MS);
    let result: Awaited<ReturnType<typeof performChatRequest>>;
    try {
      result = await performChatRequest(
        {
          provider: enabled.config.provider,
          model: enabled.config.model,
          key: enabled.key,
          dataDocument,
          userMessage,
          signal: controller.signal,
        },
        chatFetcher,
      );
    } catch {
      result = { ok: false, problem: "network" };
    } finally {
      clearTimeout(timer);
    }
    const finish = (outcome: Parameters<Store["finalizeChatTurn"]>[2]): boolean =>
      store.finalizeChatTurn(turnId, started.generation, outcome, new Date());
    const tell = (reply: string | null, staticError: string | null, proposalsDiscarded = false): void => {
      const chat = session.chat ?? { candidates: new Map(), lastTurn: null };
      chat.lastTurn = { id: turnId, reply, staticError, proposalsDiscarded };
      session.chat = chat;
    };
    if (!result.ok) {
      if (result.problem.startsWith("status-")) {
        // The provider ANSWERED with an error: nothing billed.
        finish({ state: "failed", failureReason: "provider-error", settledMicrousd: 0 });
        tell(null, "The chat provider turned the request down. Nothing was kept or charged. Try again in a minute.");
      } else if (result.problem === "timeout") {
        finish({ state: "failed", failureReason: "timeout", settledMicrousd: null, unknownSpend: true });
        tell(null, "The reply took too long and was stopped, and its cost isn't known yet, so chat is paused. Confirm the cost on this page to turn chat back on.");
      } else if (result.problem === "network") {
        finish({ state: "failed", failureReason: "provider-error", settledMicrousd: null, unknownSpend: true });
        tell(null, "The chat provider stopped responding partway through, and the cost isn't known, so chat is paused. Confirm the cost on this page to turn chat back on.");
      } else {
        // 200 with an unusable wrapper: billed, amount unproven.
        finish({ state: "failed", failureReason: "malformed-reply", settledMicrousd: null, unknownSpend: true });
        tell(null, "The chat provider sent back an answer that couldn't be read, and its cost isn't known, so chat is paused. Confirm the cost on this page to turn chat back on.");
      }
      return;
    }
    // The pinned math, or the provider's own reported charge when that is
    // HIGHER — the ledger never undercounts what actually left the wallet.
    const pinnedSettle = settleForPrice(enabled.price, result.answer.tokensIn, result.answer.tokensOut);
    const settled = Math.max(pinnedSettle, result.answer.reportedCostMicrousd ?? 0);
    // v140: what the provider's response body itself reported (absent: unreported, kept NULL).
    const reported = { modelReported: result.answer.modelReported ?? null, reportedCostUsd: result.answer.reportedCostUsd ?? null };
    if (result.answer.stopReason === "refusal") {
      finish({
        state: "failed",
        failureReason: "provider-error",
        tokensIn: result.answer.tokensIn,
        tokensOut: result.answer.tokensOut,
        settledMicrousd: settled,
        ...reported,
      });
      tell(null, "The chat provider declined to answer that request. Nothing was kept. Rephrase your message and try again.");
      return;
    }
    if (result.answer.stopReason === "max_tokens") {
      finish({
        state: "failed",
        failureReason: "over-cap",
        tokensIn: result.answer.tokensIn,
        tokensOut: result.answer.tokensOut,
        settledMicrousd: settled,
        ...reported,
      });
      tell(null, "The reply was cut off before it finished (output limit reached). Ask to continue or retry with a narrower request.");
      return;
    }
    const envelope = parseAssistantEnvelope(result.answer.text);
    if (!envelope.ok) {
      finish({
        state: "failed",
        failureReason: "malformed-reply",
        tokensIn: result.answer.tokensIn,
        tokensOut: result.answer.tokensOut,
        settledMicrousd: settled,
        ...reported,
      });
      tell(null, "the model's answer was malformed and was discarded");
      return;
    }
    const chat = session.chat ?? { candidates: new Map<string, ChatCandidate>(), lastTurn: null };
    session.chat = chat;
    let kept = 0;
    for (const draft of envelope.envelope.proposals) {
      const repoIndex = Number(draft.repoId.slice(1)) - 1;
      const repoPath = turnRepos[repoIndex];
      if (repoPath === undefined) continue;
      while (approverCandidateCount(session.name) >= CHAT_CANDIDATES_PER_APPROVER) evictOldestCandidate(session.name);
      const key = randomBytes(16).toString("hex");
      chat.candidates.set(key, {
        key,
        draft,
        repoPath,
        provider: enabled.config.provider,
        approver: session.name,
        ceilingDigest: chatCeilingDigest(turnRepos),
        createdAt: Date.now(),
        state: "pending",
      });
      kept++;
    }
    finish({
      state: "answered",
      tokensIn: result.answer.tokensIn,
      tokensOut: result.answer.tokensOut,
      settledMicrousd: settled,
      replyBytes: Buffer.byteLength(envelope.envelope.reply, "utf8"),
      candidateCount: kept,
      ...reported,
    });
    tell(envelope.envelope.reply, null, envelope.proposalsDiscarded);
  }

  /** The Chat landing's live view: each agent at work now with its task and
   * phase, four counts, plan-window use (never dollars: subscriptions don't
   * bill per run) and Catch up's items, each tagged with its tab. Reads only. */
  function chatHomeOf(who: Who, repos: readonly string[], now: Date): BrowserHome {
    const access = workAccess();
    const admitted = (repo: string | null) => repo === null ? visible(null) : repos.includes(repo);
    const agents = store.liveRuns(now).filter(run => admitted(run.repo)).map(run => {
      const root = familyOf(run.taskId)?.root ?? null;
      return { runId: run.id, taskId: root?.id ?? run.taskId, title: root?.title ?? run.title, href: taskHref(root?.id ?? run.taskId),
        agent: `${providerName(run.provider)} on ${run.runner}`, phase: homePhaseWords(run), project: run.repo === null ? null : projectName(run.repo), since: run.startedAt,
        activity: runActivityOf(store, run, now) };
    });
    // The three whole views, read at most once per workspace revision (and on a read worker first when one is attached).
    const view = (name: "all" | "needs-you" | "completed") => sharedIndexPage(access, { view: name, limit: WORK_INDEX_MAX_LIMIT, ...(evidenceRoot === undefined ? {} : { root: evidenceRoot }) });
    const all = view("all"), needs = view("needs-you"), done = view("completed");
    const weekAgo = new Date(now.getTime() - 7 * 86_400_000).toISOString();
    const counts: BrowserHomeCount[] = [
      { key: "working", label: "Working now", value: agents.length, href: "/?view=running" },
      // Each by its shared headline, as the Tasks list words it: a result whose checks failed waits on you, it isn't ready.
      { key: "waiting", label: "Waiting on you", value: needs.items.filter(one => one.status.label !== "Ready").length, href: "/?view=needs-you" },
      { key: "ready", label: "Ready", value: needs.items.filter(one => one.status.label === "Ready").length, href: "/?view=needs-you" },
      { key: "done", label: "Done this week", value: done.items.filter(one => (one.completion?.at ?? one.updatedAt) >= weekAgo).length, href: "/?view=completed" },
    ];
    const tabOf = (one: WorkIndexItem): BrowserCatchUpItem["tab"] => one.assignmentState === "ready-to-check" ? one.status.label === "Ready" ? "ready" : "needs-you"
      : one.assignmentState === "needs-decision" ? "needs-you" : one.assignmentState === "working" || one.assignmentState === "checking" ? "running" : "finished";
    const catchUp = all.items.filter(one => tabOf(one) !== "finished" || one.updatedAt >= weekAgo).slice(0, 40).map(one => ({
      id: one.rootId, title: one.title, href: taskHref(one.rootId), project: one.repo === null ? null : projectName(one.repo), tab: tabOf(one),
      label: one.status.label, tone: one.status.tone, detail: one.status.detail, at: one.updatedAt,
      action: (() => {
        const href = one.status.label === "Needs you" && one.primaryAction !== null ? browserWorkActionHref(one) : null;
        return href === null ? null : { label: one.primaryAction!.label, href };
      })(),
    }));
    const windows = who.via === "cookie" && store.isInstanceOperator(who.name) ? limitsView(store.providerLimits(), [], { project: projectName, subagent: id => `Subagent ${id}` }, now) : null;
    // One line: what this person's lead is doing now and when it last acted.
    const activity = leadActivity(store, who.name);
    const leadTask = activity?.taskId == null ? null : store.lookupRef(activity.taskId);
    const lead = activity === null ? null : { name: activity.name, doing: activity.doing, at: activity.at,
      href: leadTask == null || !admitted(leadTask.repo) ? null : taskHref(familyOf(activity.taskId!)?.root.id ?? activity.taskId!) };
    return {
      agents, counts, catchUp, allHref: "/", ...(lead === null ? {} : { lead }),
      planUse: (windows?.tiles ?? []).map(one => ({ name: one.name, window: one.window, percent: one.percent, detail: one.detail, tone: one.tone })),
    };
  }
  /** The first tasks last found for a project (docs/plans/get-side-effects.md): the background checks ask gh and
   * git grep while the first run is open; a page shows what they found, or the generic three. */
  function firstTasksFor(repo: string): FirstTaskSuggestion[] {
    return firstTasks.get(repo)?.found ?? firstTaskSuggestions({ issues: [], todos: [] });
  }

  function approverCandidateCount(approver: string): number {
    let count = 0;
    for (const session of sessions.values()) {
      if (session.chat === undefined) continue;
      for (const candidate of session.chat.candidates.values()) {
        if (candidate.approver === approver) count++;
      }
    }
    return count;
  }

  function evictOldestCandidate(approver: string): void {
    let oldest: { session: Session; key: string; at: number } | null = null;
    for (const session of sessions.values()) {
      if (session.chat === undefined) continue;
      for (const candidate of session.chat.candidates.values()) {
        if (candidate.approver !== approver) continue;
        if (oldest === null || candidate.createdAt < oldest.at) {
          oldest = { session, key: candidate.key, at: candidate.createdAt };
        }
      }
    }
    if (oldest !== null) oldest.session.chat?.candidates.delete(oldest.key);
  }
  const registrations = handlersOf("chat", {
    "chat.mate-status": mateStatus,
    "chat.demo-live": demoLive,
    "chat.page": chatView,
    "chat.ack": chatAck,
    "chat.action": sharedActionReview,
    "push.key": pushKey,
    "lead.status": leadStatus,
    "lead.check": leadCheck,
    "chat.task-status": taskStatus,
    "chat.demo.ask": demoAsk,
    "chat.demo.approve": demoAct("approve"),
    "chat.demo.change": demoAct("change"),
    "chat.demo.revise": demoAct("revise"),
    "chat.demo.complete": demoAct("complete"),
    "push.subscribe": pushSubscribe,
    "push.remove": pushRemove,
    "onboarding.phone-dismiss": phoneDismiss,
    "chat.config": chatConfig,
    "chat.mate-mint": leadMint,
    "chat.mate-follow": leadFollow,
    "chat.mate-end": leadEnd,
    "chat.mate-new": leadNew,
    "chat.mate-stop": leadStop,
    "chat.mate-take-back": leadTakeBack,
    "chat.queued-remove": leadQueuedRemove,
    "chat.proposal.confirm": chatProposalAct("confirm"),
    "chat.proposal.dismiss": chatProposalAct("dismiss"),
    "coordinator.proposal.confirm": coordinatorProposalAct("confirm"),
    "coordinator.proposal.dismiss": coordinatorProposalAct("dismiss"),
    "chat.send": chatSend,
    "chat.attachments": chatUploadAttachment,
    "engine.chat.send": engineChatSend,
    "engine.chat.ask-answer": engineChatAskAnswer,
    "engine.chat.ask-dismiss": engineChatAskDismiss,
    "engine.chat.reorder": reorderLead,
    "engine.chat.take-back": engineChatTakeBack,
    "chat.file": chatFile,
    "chat.ack-send": chatAckSend,
  });
  // (Last in this factory: chatSend reads them per request, after it is built.)
  /** Whether this request may restyle the workbench: from this computer, by this computer's own person. */
  const viewRunner = options.viewRunner ?? binaryViewRunner();
  const viewAllowed = (request: import("node:http").IncomingMessage, who: { name: string; via: string; authority?: string }): boolean =>
    viewAllowedFor({ via: who.via, ...(who.authority === undefined ? {} : { authority: who.authority }), name: who.name,
      fromThisComputer: runtime.fromThisComputer(request), approvers: store.listApprovers().map(one => one.name) });
  return { registrations, chatFirstRun, phoneCard, chatProjectOf, beginLiveTurn, endLiveTurn, noteLead, takeLeadNote, demoResultView, storeChatKey, forgetChatKey, sweepChatDrafts, runChatTurn, chatHomeOf, firstTasksFor, approverCandidateCount, evictOldestCandidate };
}

function deferredAdmission<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function demoChatViewData(
  exchanges: readonly DemoExchange[],
  version: number,
  problem: string | null,
  resultOf: (exchange: DemoExchange) => DemoResultView | null,
): BrowserDemoChatView {
  const results: BrowserDemoChatView["results"] = {};
  for (const ex of exchanges) {
    if (ex.state === "ready" || ex.state === "complete" || ex.state === "sent-back") {
      results[ex.id] = resultOf(ex);
    }
  }
  return {
    kind: "demo-chat",
    exchanges: exchanges.map(ex => ({
      id: ex.id,
      asked: ex.asked,
      reply: ex.reply,
      plan: {
        project: ex.plan.project,
        title: ex.plan.title,
        goal: ex.plan.goal,
        boundaries: [...ex.plan.boundaries],
        checks: [...ex.plan.checks],
        conclusion: ex.plan.conclusion,
      },
      note: ex.note,
      state: ex.state,
      stage: ex.stage ?? "",
      progress: ex.progress,
    })),
    results,
    version,
    problem,
    startCommand: START_COMMAND,
  };
}

function leadScreenData(chrome: Chrome, data: LeadThreadRows & {
  session: LeadSession | null;
  approver: string;
  chatProject: string | null;
  follow: { enabled: boolean; detail: string };
  resultRunId: number | null;
  latched: ChatTurn[];
  config: ChatConfig;
  turnsToday: number;
  weeklySpent: number;
  catchUpData: BrowserCatchUpBrief["brief"];
  csrf: string;
  problem: string | null;
  now: Date;
  resultPanelData: import("../browser-workspace.js").BrowserWorkspace["result"];
  past?: { id: number; title: string; endedAt: string; current: string } | null;
  earlier?: BrowserEarlierConversation[];
}): Screen {
  const subscription = isSubscriptionChatProvider(data.config.provider);
  const chatProject = data.focusTask === null ? data.chatProject ?? null : null;
  const returnTo = data.focusTask !== null ? taskChatHref(data.focusTask.id) : chatProject !== null ? projectChatHref(chatProject) : "/chat";
  const sessionId = data.session?.id ?? NOT_STARTED_SESSION;
  const approver = data.session?.approver ?? data.approver;
  const controls: BrowserChatControls = {
    returnTo,
    provider: data.config.provider,
    model: data.config.model,
    subscription,
    turnsToday: data.turnsToday,
    dailyTurns: data.config.dailyTurns,
    spentWords: chatMoney(data.session?.spentMicrousd ?? 0),
    ceilingWords: chatMoney(data.session?.ceilingMicrousd ?? 0),
    weeklySpentWords: chatMoney(data.weeklySpent),
    weeklyCeilingWords: chatMoney(data.config.weeklyCeilingMicrousd),
    startedAt: data.session === null ? null : `${data.session.mintedAt.slice(0, 16).replace("T", " ")}Z`,
    follow: data.session === null ? null : { enabled: data.follow.enabled, detail: data.follow.detail },
    recentTurns: data.recent.map(turn => ({
      id: turn.id,
      state: turn.state,
      failureReason: turn.failureReason,
      costWords: subscription ? "membership" : chatMoney(turn.settledMicrousd ?? turn.reservedMicrousd),
    })),
  };
  const catchUpReturn = data.focusTask === null ? null : returnTo;
  const catchUpBrief: BrowserCatchUpBrief = {
    brief: data.focusTask === null ? data.catchUpData ?? null : null,
    coordinatorProposals: data.coordinatorProposals.map(one =>
      coordinatorProposalData(one, data.now, data.decisions.get(typeof one.payload["decision"] === "number" ? one.payload["decision"] : -1) ?? null, catchUpReturn)),
    latchedTurns: data.latched.map(turn => turn.id),
  };
  return {
    title: "chat",
    chrome,
    workspace: {
      conversation: {
        sessionId,
        user: approver,
        version: leadChatVersion(data),
        messages: leadBrowserMessages(data, data.focusTask === null && chatProject === null ? null : returnTo, { task: data.focusTask?.id ?? null, project: chatProject }),
        pendingTurnId: data.pending?.id ?? null,
        requestId: randomBytes(16).toString("hex"),
        maxChars: LEAD_MESSAGE_MAX_CHARS,
        taskId: data.focusTask?.id ?? null,
        resultRunId: data.resultRunId ?? null,
        project: chatProject,
        failure: data.pending === null ? data.failure ?? null : null,
        ...(data.previous == null ? {} : { previous: { messages: replacedBrowserMessages(data.previous) } }),
        // Chat v2: the thread's key for the timeline window, and where this person has read to (the unread hairline).
        threadKey: data.thread == null ? null : `lead:${data.thread}`,
        readMark: data.readMark ?? null,
        ...(data.past == null ? {} : { past: data.past }),
        ...(data.earlier === undefined ? {} : { earlier: data.earlier }),
      },
      focus: data.focusTask === null ? null : taskChatFocusData(data.focusTask, data.csrf, requestContext.getStore()?.workspaceRead === true, data.pending !== null),
      result: data.resultPanelData ?? null,
      catchUp: catchUpBrief,
      controls,
      notices: data.problem === null ? [] : [data.problem],
    },
  };
}

function chatFallbackViewData(data: {
  firstRunShown: boolean;
  enabled: { ok: true; billing: "metered" | "subscription"; config: ChatConfig } | { ok: false; why: string; code?: string };
  pending: ChatTurn | null;
  latched: ChatTurn[];
  chat: { candidates: Map<string, { key: string; draft: import("../converse.js").ChatDraft; repoPath: string }>; lastTurn: { id: number; reply: string | null; staticError: string | null; proposalsDiscarded: boolean } | null } | null;
  recent: ChatTurn[];
  turnsToday: number;
  weeklySpent: number;
  projectsCount: number;
  focusTask: TaskChatFocus | null;
  canManage: boolean;
  problem: string | null;
  coordinatorRows: CoordinatorProposal[];
  coordinatorDecisions: Map<number, Decision>;
  now: Date;
  returnTo: string;
  followDefault: boolean;
}): BrowserChatFallbackView {
  const heading = data.focusTask === null ? "Chat" : data.focusTask.title;
  if (!data.enabled.ok) {
    return {
      kind: "chat-fallback",
      heading,
      projectsCount: data.projectsCount,
      problem: data.problem,
      startCommand: START_COMMAND,
      disabledState: {
        code: data.enabled.code ?? "off",
        why: data.enabled.why,
        canManage: data.canManage,
        firstRunShown: data.firstRunShown,
      },
      canManage: data.canManage,
      subscription: false,
      provider: "",
      model: "",
      turnsToday: data.turnsToday,
      dailyTurns: 0,
      weeklySpentWords: chatMoney(data.weeklySpent),
      weeklyCeilingWords: "$0.00",
      latched: [],
      pending: null,
      mint: null,
      coordinatorProposals: [],
      lastTurn: null,
      candidates: [],
      recentTurns: [],
    };
  }
  const config = data.enabled.config;
  const subscription = isSubscriptionChatProvider(config.provider);
  return {
    kind: "chat-fallback",
    heading,
    projectsCount: data.projectsCount,
    problem: data.problem,
    startCommand: START_COMMAND,
    disabledState: null,
    canManage: data.canManage,
    subscription,
    provider: config.provider,
    model: config.model,
    turnsToday: data.turnsToday,
    dailyTurns: config.dailyTurns,
    weeklySpentWords: chatMoney(data.weeklySpent),
    weeklyCeilingWords: chatMoney(config.weeklyCeilingMicrousd),
    latched: data.latched.map(t => ({ id: t.id, reservedWords: chatMoney(t.reservedMicrousd) })),
    pending: data.pending === null ? null : { id: data.pending.id, details: `${data.pending.provider} · ${data.pending.model}` },
    mint: !data.canManage ? null : {
      subscription: data.enabled.billing === "subscription",
      providerLabel: providerName(config.provider),
      weeklyCeilingWords: chatMoney(config.weeklyCeilingMicrousd),
      returnTo: data.returnTo,
      follow: data.followDefault,
    },
    coordinatorProposals: data.canManage
      ? data.coordinatorRows.map(one => coordinatorProposalData(one, data.now, data.coordinatorDecisions.get(typeof one.payload["decision"] === "number" ? one.payload["decision"] : -1) ?? null, data.returnTo))
      : [],
    lastTurn: data.chat?.lastTurn ?? null,
    candidates: [...(data.chat?.candidates.values() ?? [])].map(one => ({
      key: one.key,
      title: one.draft.title,
      kind: one.draft.kind,
      goal: one.draft.goal,
      outOfScope: one.draft.outOfScope ?? null,
      touches: [...(one.draft.touches ?? [])],
      repoName: projectName(one.repoPath),
    })),
    recentTurns: data.recent.map(t => ({
      id: t.id,
      state: t.state,
      failureReason: t.failureReason,
      tokensIn: t.tokensIn,
      tokensOut: t.tokensOut,
      costWords: subscription ? "membership" : chatMoney(t.settledMicrousd ?? t.reservedMicrousd),
    })),
  };
}
