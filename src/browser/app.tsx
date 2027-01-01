import { stopLeadTurn, useTurnEscape } from "./turn-escape.js";
import { rootErrors, ViewBoundary, ViewProblem } from "./view-boundary.js";
import { lazy, Suspense, startTransition, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { StatusGlyph, type GlyphKind } from "./ui/status-glyph.js";
import type { FormEvent } from "react";
import { clearPageDrafts, startPageDrafts } from "./canvas/page-drafts.js";
import { createRoot, hydrateRoot } from "react-dom/client";
import type { BrowserCrewItem, BrowserProjectState, BrowserRailTask, BrowserWorkspace } from "../browser-workspace.js";
import { DISPLAY_STATES, type DisplayState } from "../agent-state-words.js";
import {
  Alert, Artifact, ArtifactContent, Disclosure, FastOwnerActsContext, LocalStepUpContext, MessageContent, FormToken, Passwordless, PostForm, StepUpContext } from "./ui/index.js";
import {
  awaitReceipt, carryDraft, editDraft, emptyDraft, isWorkspace, queuedDraft, readWorkspace, receiveDraft, rejectDraft,
  draftSession, parseWorkspaceText, restoreDraft, sameConversation, saveDraft, sendMessage, setDraftAttachments, submitDraft, WorkspaceAuthError,
} from "./workspace-client.js";
import { undoKey } from "./draft-history.js";
import type { ChatAttachment, ChatDraft, DraftScope, DraftStorage } from "./workspace-client.js";
import { LiveReplyBubble, useLiveReply } from "./live-reply.js";
import { browserCrewFromIndex } from "../browser-crew.js";
import type { TeamSnapshot } from "../team-contract.js";
import { ReplyBlocks } from "./ui/reply-blocks.js";
import { TaskDetails, ViewHost, type ThreadChat, type BoardScope } from "./views/index.js";
import { threadWhen, whenTitle } from "./views/when.js";
import { HeadlineBadge, headlineGlyph } from "./views/status-summary.js";
import { Button as ViewButton, cn } from "./ui/index.js";
import { updateNoticeWords } from "../update-notice.js";
import { shortAge } from "../when.js";
import { setLiveQuiet, updateProgress, useLiveRoom } from "./live.js";
import { knownWork, usePageWork } from "./page-work.js";
import { createChime } from "./chime.js";
import { ActivityLine, useWorkspaceLive } from "./live-task.js";
import { closeAll, installKitBehavior } from "./ui/kit/behavior.js";
import { completeKitSprite, KButton, KIcon, KLinkButton } from "./ui/kit/index.js";
import { returnSends } from "./return-sends.js";
import { PhoneHeader } from "./phone-header.js";
import { LiveState, PhoneTabs, publishNeeds, Rail, useNeeds } from "./shell.js";
import { SearchMenu } from "./search-menu.js";
import "./workspace.css";
import { followAppearance } from "./appearance.js";
// Styles of modules a split chunk may share land in the one stylesheet only when the entry imports them itself.
import "./shell.css";
import "./search.css";
import "./lead-chat.css";
import { keyed, markAgentSeen } from "./mutation-key.js";
import { documentLeaving, installNavigation, loadDocument, pageHeld, whenStayed } from "./navigate.js";
import { ActionCards, DeferredPart, FirstRun, FocusTaskCard, LeadChat, LineSteer, lazyPartsReady, TeamChat, Toaster, WorkspaceResult } from "./lazy-views.js";
import { installLazyDiffs } from "./lazy-diff.js";
import { toast } from "./toast.js";
import { PresenceSeed } from "./presence.js";
import { differsFromBrowser, hydrated, ON_SERVER, releaseHydration, PagePath, pathnameOf, pinForHydration, rememberViewport, rememberZone, renderMatches, renderNow, renderNowMs, renderPinned, searchOf, useBrowserState, whenHydrated, type RenderEnv } from "./render-env.js";


function isSettingsFrame(pathname: string): boolean {
  return pathname === "/settings" || pathname.startsWith("/settings/") || pathname === "/setup" || pathname.startsWith("/setup/")
    || pathname === "/people" || pathname === "/mode" || pathname === "/control" || pathname === "/spend";
}

let renderNoticeQueued = false;
function notifyWorkspaceRendered(): void {
  if (renderPinned()) { whenHydrated(notifyWorkspaceRendered); return; }
  if (renderNoticeQueued) return;
  renderNoticeQueued = true;
  queueMicrotask(() => {
    renderNoticeQueued = false;
    window.dispatchEvent(new CustomEvent("standing-orders:workspace-rendered"));
  });
}

function browserStorage(): DraftStorage {
  try { return window.sessionStorage; } catch {
    return { getItem: () => null, removeItem: () => undefined, setItem: () => { throw new Error("Storage unavailable"); } };
  }
}

function scopeOf(workspace: BrowserWorkspace): DraftScope | null {
  const chat = workspace.conversation;
  return chat ? { user: workspace.user, session: chat.sessionId, task: chat.taskId ?? (chat.project ? `project:${chat.project}` : null) } : null;
}

function canRefreshWorkspace(): boolean { return !document.hidden && navigator.onLine !== false; }

const FULL_WIDTH_PAGES = new Set(["/tasks", "/tasks/archive", "/archive", "/library", "/agents", "/code", "/roadmap"]);

/** The page's message box as it starts: the draft saved for its conversation, or the words a link started. A server or
 * hydrating render (render-env.ts) reads no browser storage: the saved draft is restored once the page has hydrated. */
function startingDraft(page: BrowserWorkspace, stored = !renderPinned()): ChatDraft {
  const scope = scopeOf(page);
  const restored = page.conversation && scope
    ? stored ? restoreDraft(browserStorage(), scope, page.conversation.requestId, page.conversation.maxChars) : emptyDraft(page.conversation.requestId, renderNowMs())
    : emptyDraft("", renderNowMs());
  // A link may start a message for the person to finish (?draft=…); a draft they already have wins.
  const started = page.conversation ? (stored ? new URLSearchParams(window.location.search) : searchOf(page.path)).get("draft") : null;
  return started && restored.text === "" && restored.pending === null ? { ...restored, text: started.slice(0, page.conversation!.maxChars) } : restored;
}

function sameScope(a: DraftScope | null, b: DraftScope | null): boolean {
  return a !== null && b !== null && a.user === b.user && a.session === b.session && a.task === b.task;
}

/** The workspace this document started as (its first render), and the one on screen now: acceptWorkspace reads them. */
let documentStart: BrowserWorkspace | null = null;
let onScreen: BrowserWorkspace | null = null;

/** How a workspace reaches the screen: the page's own re-read, a followed link (or Back), or a shown prefetch confirmed (A2). */
export type AcceptHow = "refresh" | "navigate" | "confirm";

/**
 * The one door for every workspace that reaches the screen (docs/plans/live-pages-and-home.md A1.2), checked before
 * anything of `next` is rendered:
 * 1. A sensitive page is its own document: shown only in the document that started as that sensitive page; anywhere
 *    else the browser loads its address as a document and nothing of it is rendered here, for every road.
 * 2. In place only between eligible pages: a followed link (or a confirmation) needs `inPlace` on the page left and on
 *    `next`, else a document load.
 * 3. A page that gains a page script on its own re-read (`inPlace` turns false under "refresh") is kept as today: no
 *    script runs until the next document load.
 * 4. A document that ran a page script string never changes pages in place (docs/plans/task-page-in-app.md §3): its
 *    listeners live as long as the document, so the next page gets a clean one.
 * 5. A page whose work this app does not know (a newer server) is loaded as a document.
 * True: show `next`. False: a document load has started instead (`href`, else `next`'s own address), or, when this
 * document is already leaving (navigate.ts documentLeaving), nothing at all: a script never cancels the browser's own
 * navigation, and nothing of `next` is rendered either way.
 */
export function acceptWorkspace(next: BrowserWorkspace, how: AcceptHow, href: string = next.path, replace = false): boolean {
  if (documentStart && (documentStart.csrf !== next.csrf || documentStart.user !== next.user)) {
    clearPageDrafts();
    loadDocument(href, replace);
    return false;
  }
  const startedAsThis = documentStart !== null && documentStart.sensitive && documentStart.path === next.path;
  if (next.sensitive && !startedAsThis) { loadDocument(href, replace); return false; }
  if (how !== "refresh" && (onScreen?.inPlace !== true || next.inPlace !== true)) { loadDocument(href, replace); return false; }
  if (how !== "refresh" && (documentStart?.scripted === true || !knownWork(next.work))) { loadDocument(href, replace); return false; }
  return true;
}
/** Whether the app may run the work of the page on screen: never on a password page, in a document that ran a page
 * script string (its listeners are still attached), or on a page shown ahead of its own read. */
function mayRunWork(page: BrowserWorkspace): boolean {
  return !page.sensitive && documentStart?.scripted !== true && !pageHeld();
}

export function useWorkspace(initial: BrowserWorkspace) {
  // Mounted once per document: what it first shows is the page this document started as.
  useState(() => { if (!ON_SERVER) { documentStart = initial; onScreen = initial; } return null; });
  // The page on screen as it arrived (a document load or an in-place change); `epoch` counts the in-place changes.
  const [page, setPage] = useState(initial);
  const [epoch, setEpoch] = useState(0);
  const [workspace, setWorkspace] = useState(initial);
  const [draft, setDraft] = useState<ChatDraft>(() => startingDraft(initial));
  // Drawn by the server and hydrated: the draft saved in this tab, now that the page can read it.
  const hydrated = useRef(renderPinned());
  useLayoutEffect(() => {
    if (!hydrated.current) return;
    hydrated.current = false;
    const saved = startingDraft(initial, true);
    if (saved.text !== "" || saved.undo?.length || saved.redo?.length || saved.pending !== null || saved.submitted || (saved.attachments?.length ?? 0) > 0) { state.current.draft = saved; setDraft(saved); }
    if (navigator.onLine === false) setOffline(true);
  }, []);
  useEffect(() => {
    const url = new URL(window.location.href);
    if (!url.searchParams.has("draft")) return;
    url.searchParams.delete("draft");
    window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  }, [epoch]);
  const [notice, setNotice] = useState("");
  const [storageAvailable, setStorageAvailable] = useState(true);
  const [sending, setSending] = useState(false);
  const [stale, setStale] = useState(false);
  const [offline, setOffline] = useState(() => !renderPinned() && navigator.onLine === false);
  // `state.current.workspace` is the single synchronously updated authoritative snapshot (H3);
  // never overwrite it from render-time `workspace` state.
  const state = useRef({ workspace: initial, draft, stale, sending, notice });
  Object.assign(state.current, { draft, stale, sending, notice });
  const refreshRef = useRef<(force: boolean) => void>(() => {});
  const polling = useRef(false);
  const refreshQueued = useRef(false);
  const refreshTag = useRef<string | null>(null);
  const refreshRetry = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearRefreshRetry = useCallback(() => {
    if (refreshRetry.current !== null) clearTimeout(refreshRetry.current);
    refreshRetry.current = null;
  }, []);
  const mounted = useRef(true);
  const sendLatch = useRef(false);
  /** Moves with every in-place page change: a read or send begun for the page before lands on nothing. */
  const generation = useRef(0);
  /** The page on screen was read ahead and is not confirmed yet (A2.1): it reads nothing and sends nothing. */
  const provisional = useRef(false);
  useLayoutEffect(() => { onScreen = workspace; }, [workspace]);

  /** The conversation this page's own send started, by its acknowledgement (quiet page visits). */
  const startedBySend = useRef<number | null>(null);
  const updateDraft = useCallback((next: ChatDraft) => {
    state.current.draft = next;
    setDraft(next);
    // The draft lives with the conversation shown now: once a first send started it, a reload restores it from there.
    const owner = scopeOf(state.current.workspace);
    if (owner) setStorageAvailable(saveDraft(browserStorage(), owner, next));
  }, []);

  // On a sensitive page no room opens at all (live.ts setLiveQuiet, set by WorkspaceApp), whatever this follows.
  const liveDeltas = useWorkspaceLive(page, epoch, workspace.conversation, stale, state, refreshTag, setWorkspace, refreshRef);
  const liveActive = liveDeltas.active;
  const check = useCallback(async (force = true, retry = false, manual = false): Promise<void> => {
    clearRefreshRetry();
    if (!mounted.current || state.current.stale || provisional.current || !liveActive || (!manual && !canRefreshWorkspace())) return;
    // A send, a nudge or an explicit refresh during a read runs immediately afterward,
    // rather than lose its receipt check or start an overlapping request.
    if (polling.current) { refreshQueued.current = true; return; }
    refreshQueued.current = false;
    polling.current = true;
    liveDeltas.readStart();
    let settled = false;
    const asked = state.current.draft.pending?.request ?? null;
    const gen = generation.current;
    try {
      const read = await readWorkspace(state.current.workspace, asked, fetch, { etag: refreshTag.current, force });
      if (!mounted.current || gen !== generation.current) return;
      if (manual) setOffline(false);
      // A receipt query is a different representation from the ordinary view.
      refreshTag.current = asked ? null : read.etag;
      if (read.kind === "unchanged") {
        settled = true;
        liveDeltas.readEnd(read);
        if (!state.current.draft.pending && state.current.notice) setNotice("");
        return;
      }
      const next = read.workspace;
      // The one door (acceptWorkspace): a page that became sensitive loads as its own document, and this page stops.
      if (!acceptWorkspace(next, "refresh")) {
        // This document is already leaving (the browser's own navigation), so nothing was loaded over it. If it stays
        // after all (a cancelled leave), it reads again then, in full (this read's tag would answer "unchanged"), and
        // the door loads the sensitive page as its own document.
        if (documentLeaving()) { refreshTag.current = null; whenStayed(() => { if (gen === generation.current) void check(true); }); return; }
        state.current.stale = true; setStale(true); return;
      }
      // A page that showed no conversation accepts the one its own send started: acknowledged, or holding its receipt.
      const started = startedBySend.current ?? (asked !== null && next.receipt?.request === asked && next.receipt.received ? next.conversation?.sessionId ?? null : null);
      if (!sameConversation(state.current.workspace, next, started)) {
        // A read that lands while this page's first send is still on its way decides nothing: the send's own
        // acknowledgement, or the read it asks for afterwards, says whether the started conversation is this one.
        if (state.current.workspace.conversation?.sessionId === 0 && sendLatch.current) return;
        state.current.stale = true;
        setStale(true);
        setNotice("This conversation changed or ended.");
        return;
      }
      const received = receiveDraft(state.current.draft, asked, next.receipt);
      const before = scopeOf(state.current.workspace);
      const moved = state.current.workspace.conversation?.sessionId !== next.conversation?.sessionId;
      settled = true;
      const finalWorkspace = liveDeltas.readEnd(read) ?? next;
      if (finalWorkspace !== next) refreshTag.current = null;
      state.current.workspace = finalWorkspace;
      if (received !== state.current.draft || moved) updateDraft(received);
      // The draft moved with the conversation its first send started: the record kept under session 0 goes.
      if (moved && before) saveDraft(browserStorage(), before, emptyDraft(""));
      setWorkspace(finalWorkspace);
      setNotice(received.pending ? "Delivery is not confirmed. Check again before sending another message." : "");
    } catch (error) {
      if (!mounted.current || gen !== generation.current) return;
      if (error instanceof WorkspaceAuthError) { state.current.stale = true; setStale(true); }
      setNotice(error instanceof WorkspaceAuthError ? error.message : "Couldn’t refresh this page. Check your connection and try again.");
      // One failure-only retry: a server fingerprint may stay unchanged after this missed read.
      // A second failure waits for a new event or an explicit refresh; healthy pages never poll.
      if (!retry && !state.current.stale && canRefreshWorkspace()) {
        refreshRetry.current = setTimeout(() => { refreshRetry.current = null; void check(true, true); }, 2_000);
      }
    } finally {
      // A page changed in place meanwhile owns the latch now (adopt reset it).
      if (gen === generation.current) {
        if (!settled) liveDeltas.readEnd(null);
        polling.current = false;
      }
      if (gen === generation.current && refreshQueued.current && mounted.current && !state.current.stale && canRefreshWorkspace()) {
        refreshQueued.current = false;
        void check(true);
      }
    }
  }, [page, liveActive, updateDraft, clearRefreshRetry]);
  refreshRef.current = force => { void check(force); };

  // A queue edit can start in the task or the main conversation.
  useEffect(() => {
    const refresh = () => { void check(); };
    window.addEventListener("toolroll-queue-changed", refresh);
    return () => window.removeEventListener("toolroll-queue-changed", refresh);
  }, [check]);

  useEffect(() => {
    mounted.current = true;
    if (!liveActive) return () => { mounted.current = false; };
    const visible = () => { if (!document.hidden) void check(true); else clearRefreshRetry(); };
    const online = () => { setOffline(false); void check(); };
    const offlineNow = () => { clearRefreshRetry(); setOffline(true); };
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("online", online);
    window.addEventListener("offline", offlineNow);
    return () => {
      mounted.current = false;
      clearRefreshRetry();
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("online", online);
      window.removeEventListener("offline", offlineNow);
    };
  }, [check, liveActive, clearRefreshRetry]);

  useEffect(() => { if (stale) clearRefreshRetry(); }, [stale, clearRefreshRetry]);

  /** What became of a send: the server took it (or queued it), refused it, it is unconfirmed (no answer to read), or
   * nothing was sent at all. */
  type SendOutcome = "accepted" | "queued" | "refused" | "unconfirmed" | "skipped";
  const send = async (event: FormEvent, mode: string | null = null): Promise<SendOutcome> => {
    event.preventDefault();
    const current = state.current;
    // A reply in progress no longer blocks a send: the server queues it (docs/plans/lead-message-queue.md).
    if (sendLatch.current || current.stale || provisional.current || offline || current.draft.pending || (!current.draft.text.trim() && (current.draft.attachments?.length ?? 0) === 0)) return "skipped";
    const next = submitDraft(current.draft);
    if (!next.pending) return "skipped";
    sendLatch.current = true;
    setSending(true);
    updateDraft(next);
    setNotice("");
    const gen = generation.current;
    try {
      const result = await sendMessage(current.workspace, next.pending, fetch, mode);
      // Another page is on screen now: what became of this send is read there (its saved draft holds the receipt).
      if (!mounted.current || gen !== generation.current) return result.refused ? "refused" : result.queued === true ? "queued" : "accepted";
      if (current.workspace.conversation?.sessionId === 0 && result.session !== undefined) startedBySend.current = result.session;
      if (result.refused) {
        updateDraft(rejectDraft(state.current.draft, next.pending.request));
        setNotice(result.message ?? "Message not sent. Your draft is saved.");
        return "refused";
      } else if (result.queued === true) {
        updateDraft(queuedDraft(state.current.draft, next.pending.request));
        setNotice(""); // The waiting message itself says when it is read, or why it waits.
        void check();
        return "queued";
      } else {
        setNotice("Checking delivery…");
        void check();
        return "accepted";
      }
    } catch (error) {
      if (!mounted.current || gen !== generation.current) return "unconfirmed";
      if (error instanceof WorkspaceAuthError) { state.current.stale = true; setStale(true); }
      setNotice(error instanceof WorkspaceAuthError ? error.message : "Delivery is not confirmed. Check again before sending another message.");
      void check();
      return "unconfirmed";
    } finally {
      if (gen === generation.current) {
        sendLatch.current = false;
        if (mounted.current) setSending(false);
      }
    }
  };

  const reconnect = () => {
    const owner = scopeOf(state.current.workspace);
    if (owner) carryDraft(browserStorage(), owner, state.current.draft.text);
    window.location.reload();
  };

  // Server-owned prompt buttons retain normal native submission. Bind their
  // receipt to this conversation without attaching the old composer script.
  useEffect(() => {
    const onSubmit = (event: SubmitEvent) => {
      const form = event.target;
      if (!(form instanceof HTMLFormElement) || form.dataset.workspaceComposer !== undefined || form.getAttribute("action") !== "/chat") return;
      const current = state.current;
      if (!current.workspace.conversation) return;
      if (current.stale || sendLatch.current || current.draft.pending || navigator.onLine === false) {
        event.preventDefault();
        setNotice("Wait for the current message before sending another.");
        return;
      }
      if (form.getAttribute("aria-busy") === "true") { event.preventDefault(); return; }
      const bind = (name: string, value: string) => {
        if (form.querySelector(`[name="${name}"]`)) return;
        const input = document.createElement("input"); input.type = "hidden"; input.name = name; input.value = value; form.append(input);
      };
      bind("request", current.workspace.conversation.requestId);
      bind("request-session", String(current.workspace.conversation.sessionId));
      if (current.workspace.conversation.taskId) bind("task", current.workspace.conversation.taskId);
      if (current.workspace.conversation.resultRunId !== null) bind("result", String(current.workspace.conversation.resultRunId));
      if (event.defaultPrevented) return;
      sendLatch.current = true;
      form.setAttribute("aria-busy", "true");
    };
    const restored = () => {
      sendLatch.current = false;
      document.querySelectorAll('form[action="/chat"][aria-busy="true"]:not([data-workspace-composer])').forEach(form => form.removeAttribute("aria-busy"));
      void check();
    };
    document.addEventListener("submit", onSubmit);
    window.addEventListener("pageshow", restored);
    return () => { document.removeEventListener("submit", onSubmit); window.removeEventListener("pageshow", restored); };
  }, [check]);

  /** A message written somewhere other than the composer (a comment on a diff line): the composer's one send path,
   * so it takes the same queue and receipt. Never over words the person is still writing. Null when it went. */
  const steer = async (text: string): Promise<string | null> => {
    const current = state.current;
    if (current.draft.text.trim() !== "" || current.draft.pending) return "Send or clear the message you're writing first.";
    if (sendLatch.current || current.stale || provisional.current || navigator.onLine === false) return "The conversation isn't connected. Try again in a moment.";
    updateDraft(editDraft(current.draft, text));
    const request = state.current.draft.request;
    const outcome = await send({ preventDefault() {} } as FormEvent);
    // Queued is a durable acknowledgement; anything else the server didn't refuse counts only once its receipt is read.
    if (outcome === "queued") return null;
    if (outcome === "accepted") {
      return await awaitReceipt(() => state.current.draft.pending?.request ?? null, request, () => check())
        ? null : "Delivery isn't confirmed. Check the chat for it before sending it again.";
    }
    // Refused or never sent: the words came back to the composer. Take them out again; the form keeps them.
    const after = state.current.draft;
    if (after.pending === null && after.text === text) updateDraft(editDraft(after, ""));
    // Unconfirmed: it may have arrived. The composer's note says to check before sending again; so does this.
    return outcome === "unconfirmed"
      ? "Delivery isn't confirmed. Check the chat for it before sending it again."
      : "The lead didn't take it. The note above the message box says why.";
  };

  /** Another page, changed in place (A1.3): every piece of state starts from it, as a document load would. The message
   * box keeps its words when the conversation is the same one, and takes the saved draft for a different one.
   * `ahead`: a page read ahead, shown until its ordinary read is adopted (A2.1); until then it reads and sends nothing. */
  const adopt = useCallback((next: BrowserWorkspace, ahead = false) => {
    generation.current += 1;
    provisional.current = ahead;
    liveDeltas.adopt(state.current.workspace, next, ahead);
    clearRefreshRetry();
    polling.current = false; refreshQueued.current = false; refreshTag.current = null;
    startedBySend.current = null; sendLatch.current = false;
    const kept = sameScope(scopeOf(state.current.workspace), scopeOf(next));
    const nextDraft = kept ? state.current.draft : startingDraft(next);
    state.current = { workspace: next, draft: nextDraft, stale: false, sending: false, notice: "" };
    setPage(next); setWorkspace(next); setDraft(nextDraft);
    setNotice(""); setStale(false); setSending(false); setStorageAvailable(true);
    setEpoch(value => value + 1);
  }, [clearRefreshRetry]);

  return { workspace, page, epoch, adopt, draft, notice, storageAvailable, sending, stale, offline, send, check, reconnect, steer,
    replyDone: liveDeltas.replyDone,
    history: (event: import("react").KeyboardEvent<HTMLTextAreaElement>) => {
      const current = state.current.draft;
      undoKey(event, current, next => updateDraft({ ...editDraft(current, next.text), ...next }));
    },
    edit: (text: string) => updateDraft(editDraft(state.current.draft, text)),
    addAttachment: (attachment: ChatAttachment) => {
      const existing = state.current.draft.attachments ?? [];
      if (existing.some(one => one.id === attachment.id)) return;
      updateDraft(setDraftAttachments(state.current.draft, [...existing, attachment]));
    },
    removeAttachment: (id: string) => {
      const existing = state.current.draft.attachments ?? [];
      updateDraft(setDraftAttachments(state.current.draft, existing.filter(one => one.id !== id)));
    } };
}

/** "4m", "2h", "3d" since the task last changed; the exact minute is in the title. Recounted on each refresh. */
function CrewAge({ at }: { at: string }) {
  const words = shortAge(at, renderNow());
  return words === "" ? null : <time className="so-work-age" dateTime={at} title={whenTitle(at)}>{words}</time>;
}

export function CrewRows({ workspace, items }: { workspace: BrowserWorkspace; items: BrowserWorkspace["crew"] }) {
  // Two lines a task: its glyph, title and age; then the state word, who is on it and the project. A reason is one
  // more quiet line that opens in place; the one act that resolves it sits on that line.
  return <ul className="so-work-list">{items.map(item => <li key={item.id} data-workspace-task={item.id} data-work-status={item.state}>
    <div className="so-work-row">
      <a className="so-work-link" href={item.resultHref ?? item.href} aria-current={workspace.focus?.id === item.id ? "page" : undefined}>
        <div className="so-work-heading"><StatusGlyph kind={headlineGlyph(item.tone)} className="so-work-glyph" /><span className="so-work-title" title={item.title}>{item.title}</span><CrewAge at={item.updatedAt} /></div>
        <p className="so-work-meta"><span className="so-work-state" data-headline={item.label}>{item.label}</span>
          {item.lead && !item.detail?.includes(item.lead) && <span className="so-work-project" data-crew-lead>{item.lead}</span>}
          {item.project && <span className="so-work-project">{workspace.projects.find(project => project.path === item.project)?.name ?? item.project.split(/[\\/]/).filter(Boolean).pop()}</span>}
        </p>
        {item.activity !== undefined && <ActivityLine activity={item.activity} className="so-work-activity text-caption" />}
        {item.activity?.now?.fileOverlap && <span className="so-work-activity block break-words text-caption text-muted-foreground">{item.activity.now.fileOverlap}</span>}
      </a>
      {item.detail && <details className="so-work-reason" key={item.detail}>
        <summary title={item.detail}><span>{item.detail}</span><svg aria-hidden="true" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="m4 6 4 4 4-4" /></svg></summary>
      </details>}
      {item.action && item.action.href !== (item.resultHref ?? item.href) && <a className="so-work-action" href={item.action.href}>{item.action.label}</a>}
    </div>
  </li>)}</ul>;
}

/** Active work leads; finished work waits behind one disclosure. */
/** Which Crew group a task sits in: a person is needed (Needs you, Failed, Ready), an agent is on it, or it waits. */
type CrewGroup = "needs" | "running" | "waiting";
export function crewGroupOf(item: BrowserCrewItem): CrewGroup {
  const glyph = headlineGlyph(item.tone);
  return glyph === "decide" || glyph === "failed" || glyph === "review" ? "needs" : glyph === "building" ? "running" : "waiting";
}
/** Running rows shown before the fold: twenty builds read as five and a count, not twenty cards. */
export const CREW_RUNNING_SHOWN = 5;
const CREW_GROUPS: { key: CrewGroup; label: string; glyph: GlyphKind }[] = [
  { key: "needs", label: "Needs you", glyph: "decide" }, { key: "running", label: "Running", glyph: "building" }, { key: "waiting", label: "Waiting", glyph: "idle" }];

function Crew({ workspace }: { workspace: BrowserWorkspace }) {
  const isFinished = (item: BrowserWorkspace["crew"][number]) => item.tone === "done" || item.state === "cancelled";
  const active = workspace.crew.filter(item => !isFinished(item));
  const finished = workspace.crew.filter(isFinished);
  return <section className="so-crew" aria-labelledby="crew-title" data-workspace-crew>
    <div className="so-section-heading"><h2 id="crew-title">Crew</h2><a href="/">All tasks</a></div>
    {workspace.crew.length === 0 ? <div className="so-crew-empty"><p>No tasks yet.</p><p>Work you start with the lead appears here.</p></div> : <>
      {active.length === 0 && <p className="so-crew-quiet">Nothing is running or waiting on you.</p>}
      {CREW_GROUPS.map(group => {
        const rows = active.filter(item => crewGroupOf(item) === group.key);
        if (rows.length === 0) return null;
        const shown = group.key === "running" ? rows.slice(0, CREW_RUNNING_SHOWN) : rows;
        const folded = rows.slice(shown.length);
        return <div key={group.key} className="so-crew-group" data-crew-group={group.key}>
          <h3 className="so-crew-group-title"><StatusGlyph kind={group.glyph} />{group.label}<span>{rows.length}</span></h3>
          <CrewRows workspace={workspace} items={shown} />
          {folded.length > 0 && <Disclosure summary={`${folded.length} more running`} className="so-crew-more"><CrewRows workspace={workspace} items={folded} /></Disclosure>}
        </div>;
      })}
      {finished.length > 0 && <Disclosure summary={`Finished (${finished.length}${workspace.crewTruncated ? "+" : ""})`} className="so-crew-finished"><CrewRows workspace={workspace} items={finished} /></Disclosure>}
    </>}
    {workspace.crewTruncated && <a className="so-all-work" href="/">View more tasks</a>}
  </section>;
}

/** A summary snapshot as the summary room sends it (its `at`), read strictly: anything malformed is no snapshot. */
export function readProjectStates(raw: unknown): BrowserProjectState[] | null {
  if (typeof raw !== "string") return null;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!Array.isArray(parsed)) return null;
  const text = (value: unknown, max: number) => typeof value === "string" && value.length <= max;
  const states: BrowserProjectState[] = [];
  for (const one of parsed) {
    if (one === null || typeof one !== "object") return null;
    const { path, name, href, state, counts, tasks, more, others, asks, needsYou } = one as Record<string, unknown>;
    if (!Array.isArray(asks)) return null;
    const asked: BrowserProjectState["asks"] = [];
    for (const ask of asks) {
      if (ask === null || typeof ask !== "object") return null;
      const a = ask as Record<string, unknown>;
      if (typeof a["key"] !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(a["key"]) || !(a["task"] === null || text(a["task"], 400))
        || !(a["run"] === null || (typeof a["run"] === "number" && Number.isInteger(a["run"]) && a["run"] > 0)) || !text(a["at"], 64)) return null;
      asked.push({ key: a["key"], task: a["task"] as string | null, run: a["run"] as number | null, at: a["at"] as string });
    }
    if (others !== undefined && others !== true) return null;
    if (needsYou !== undefined && (typeof needsYou !== "number" || !Number.isInteger(needsYou) || needsYou < 0)) return null;
    if (!(path === null || text(path, 4096)) || !text(name, 400) || !text(href, 8192) || !(href as string).startsWith("/")
      || !DISPLAY_STATES.includes(state as DisplayState) || counts === null || typeof counts !== "object"
      || !Array.isArray(tasks) || typeof more !== "number" || !Number.isInteger(more) || more < 0) return null;
    const read = Object.fromEntries(DISPLAY_STATES.map(key => [key, (counts as Record<string, unknown>)[key]]));
    if (Object.values(read).some(value => typeof value !== "number" || !Number.isInteger(value) || value < 0)) return null;
    const rail: BrowserRailTask[] = [];
    for (const task of tasks) {
      if (task === null || typeof task !== "object") return null;
      const t = task as Record<string, unknown>;
      if (!text(t["id"], 400) || !text(t["title"], 2000) || !text(t["href"], 8192) || !(t["href"] as string).startsWith("/")
        || !DISPLAY_STATES.includes(t["state"] as DisplayState) || !text(t["line"], 2000)) return null;
      rail.push({ id: t["id"] as string, title: t["title"] as string, href: t["href"] as string, state: t["state"] as DisplayState, line: t["line"] as string });
    }
    states.push({ path: path as string | null, name: name as string, href: href as string, state: state as DisplayState, counts: read as BrowserProjectState["counts"], tasks: rail, more, asks: asked,
      ...(others === true ? { others: true as const } : {}), ...(needsYou === undefined ? {} : { needsYou: needsYou as number }) });
  }
  return states;
}

/** How long a part waits after the summary room's `gone` before it joins again. */
export const SUMMARY_REJOIN_MS = 2_000;
/** The page's one summary snapshot, shared by every part that shows it (the rail, the phone chip, the sheet): the
 * page's own read until the summary room says more; `gone` or a lost stream clears it until the next read. */
const summary = { states: null as BrowserProjectState[] | null, needsYou: null as number | null, from: null as BrowserWorkspace["projectStates"] | null, listeners: new Set<() => void>() };
function setSummary(states: BrowserProjectState[] | null, needsYou: number | null = null): void {
  summary.states = states;
  summary.needsYou = needsYou;
  for (const listener of [...summary.listeners]) listener();
}

/** The page's project states, kept current by the summary room; none on a sensitive page. Reading it never watches
 * or sees anything. */
export function useProjectStates(workspace: BrowserWorkspace): BrowserProjectState[] | null {
  const off = workspace.sensitive || workspace.projectStates === undefined;
  // A new page read is the newest word: it replaces whatever the room said before it.
  // The server's render (ssr.tsx) keeps nothing between requests: it reads the page's own states and writes no summary.
  if (ON_SERVER) return off ? null : workspace.projectStates ?? null;
  if (!off && summary.from !== workspace.projectStates) { summary.from = workspace.projectStates; summary.states = workspace.projectStates ?? null; summary.needsYou = null; }
  const [, render] = useState(0);
  // After `gone` (the reader's scope moved, or the server said so), this part leaves the room and asks again shortly:
  // the new join is admitted for the scope as it is now, and its first word is the snapshot for it.
  const [away, setAway] = useState(false);
  useEffect(() => {
    const listener = () => render(n => n + 1);
    summary.listeners.add(listener);
    return () => { summary.listeners.delete(listener); };
  }, []);
  useEffect(() => {
    if (!away) return;
    const back = window.setTimeout(() => setAway(false), SUMMARY_REJOIN_MS);
    return () => window.clearTimeout(back);
  }, [away]);
  useLiveRoom(off || away ? null : "summary", (event, data) => {
    if (event === "gone") { setSummary(null); setAway(true); return; }
    if (event === "lost") { setSummary(null); return; }
    if (event !== "change") return;
    const next = readProjectStates(data["at"]);
    // Every project's Needs-you count rides beside the snapshot (serve.ts projectSummaryFor).
    const total = data["needsYou"];
    if (next !== null) setSummary(next, typeof total === "number" && Number.isInteger(total) && total >= 0 ? total : null);
  }, true);
  return off ? null : summary.states;
}

/** The one Needs-you count (shell.tsx useNeeds), kept current: when the summary room says work moved, its snapshot
 * carries the same count, so no page reads a list again for its number. Used once per page (AttentionMarks). */
export function useLiveNeeds(workspace: BrowserWorkspace): ReturnType<typeof useNeeds> {
  const states = useProjectStates(workspace);
  const needs = useNeeds(workspace);
  useEffect(() => { if (states !== null) publishNeeds(states, summary.needsYou); }, [states]);
  return needs;
}

/** The tab's own marks (cockpit §3): "(2) " before its title and a dot on its icon while something needs this person.
 * Driven by the summary, which a hidden tab keeps; the page's own title is never otherwise changed. */
export function titleWithCount(title: string, count: number): string {
  const bare = title.replace(/^\(\d+\+?\) /, "");
  return count > 0 ? `(${count > 99 ? "99+" : count}) ${bare}` : bare;
}
function AttentionMarks({ workspace }: { workspace: BrowserWorkspace }) {
  const states = useProjectStates(workspace);
  // The tab's "(N)" is the one Needs-you count the rail and phone header show (workspace.needsYou), never a second sum.
  const count = useLiveNeeds(workspace).count;
  // The chime hears every snapshot this page sees (it plays only when this browser turned it on).
  const chime = useRef<ReturnType<typeof createChime> | null>(null);
  useEffect(() => {
    // What this tab shows: a task's page, or one agent opened on the Agents board.
    chime.current = createChime(undefined, () => {
      const at = new URL(window.location.href);
      const task = at.pathname.startsWith("/t/") ? decodeURIComponent(at.pathname.slice(3).split("/")[0] ?? "") || null : null;
      const run = at.pathname === "/agents" && /^[1-9][0-9]{0,9}$/.test(at.searchParams.get("run") ?? "") ? Number(at.searchParams.get("run")) : null;
      return { visible: document.visibilityState === "visible", task, run };
    });
    return () => { chime.current?.close(); chime.current = null; };
  }, []);
  useEffect(() => { if (states !== null) chime.current?.see(states); }, [states]);
  useEffect(() => {
    document.title = titleWithCount(document.title, count);
    const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"][type="image/svg+xml"]');
    if (icon !== null) icon.href = count > 0 ? "/icon-attention.svg" : "/icon.svg";
  }, [count, workspace.title]);
  return null;
}

/** A page's own scope wins, including null (all projects). Only pages without one inherit the session. */
export function currentProjectOf(workspace: BrowserWorkspace): BrowserWorkspace["projects"][number] | undefined {
  const { view, conversation } = workspace;
  function scope() {
    if (view?.kind === "work" || view?.kind === "home" || view?.kind === "archive") return view.project;
    if (view?.kind === "roadmap") return view.query.repo ?? view.board.board.repo;
    if (view?.kind === "roadmap-item") return view.detail.item.repo;
    if (view?.kind === "project-detail") return view.path;
    if (view?.kind === "agents" || view?.kind === "projects") return null;
    if (view?.kind === "tasks") return view.projects?.find(one => one.active)?.key ?? workspace.needsYou?.scope;
    if (conversation && !view && !conversation.taskId) return conversation.project;
    const query = searchOf(workspace.path);
    if (query.get("scope") === "all") return null;
    return query.get("project") ?? query.get("repo") ?? workspace.crew.find(task => task.id === workspace.focus?.id)?.project ?? workspace.openProject;
  }
  const named = scope();
  return workspace.projects.find(project => project.path === named);
}

/** The task composer's modes: what the lead may come back with. Every action
 * still arrives as a card the person confirms; the mode grants nothing. */
const TASK_MODES = [
  { id: "build", label: "Build", hint: "Changes come back for you to confirm" },
  { id: "plan", label: "Plan only", hint: "A plan only; nothing is filed" },
  { id: "answer", label: "Just answer", hint: "An answer only" },
] as const;
type TaskMode = (typeof TASK_MODES)[number]["id"];

/** The task's conversation as thread entries, and the composer that ends the
 * thread. Sending is the same one POST to /chat as every chat composer. */
function useTaskThreadChat(controller: ReturnType<typeof useWorkspace>): ThreadChat | null {
  const { workspace, draft, notice, storageAvailable, sending, stale, offline } = controller;
  const chat = workspace.conversation;
  const box = useRef<HTMLTextAreaElement>(null);
  const modeName = useId();
  const [mode, setMode] = useState<TaskMode>("build");
  // Only a task page's thread watches here; every other conversation has its own LeadChat.
  const active = chat !== null && !!chat.taskId && !workspace.team && workspace.view?.kind === "task";
  const busy = chat !== null && chat.pendingTurnId !== null;
  const [stopError, setStopError] = useState("");
  useTurnEscape(active && busy, () => {
    if (chat?.pendingTurnId == null) return;
    void stopLeadTurn(workspace.csrf, chat.pendingTurnId).then(result => {
      setStopError(result === "idle" ? "" : result);
      void controller.check();
    });
  });
  const live = useLiveReply(chat, active && (busy || (draft.pending !== null && !sending)), controller.replyDone);
  useLayoutEffect(() => { const el = box.current; if (el) { const phone = matchMedia("(max-width: 760px)").matches; el.style.height = phone ? "0px" : "auto"; el.style.height = `${Math.min(180, Math.max(phone ? 44 : 48, el.scrollHeight))}px`; } }, [draft.text]);
  if (!active || chat === null) return null;
  // A reply in progress doesn't disable sending: the next message waits in the lead queue.
  const disabled = sending || stale || offline || draft.pending !== null || !draft.text.trim();
  const delivery = offline ? "Offline. Your draft stays in this tab." : sending ? "Sending…" : stale ? notice || "Conversation changed." : (busy && stopError) || notice || (draft.pending ? "Checking delivery…" : "");
  const hint = TASK_MODES.find(one => one.id === mode)!.hint;
  return {
    entries: chat.messages.map(message => ({ key: `message-${message.id}`, at: message.createdAt,
      waiting: message.blocks.some(block => block.kind === "queued" && block.status === "queued"), node:
      <li key={`message-${message.id}`} data-message-id={message.id} data-thread-kind="message" className="so-thread-entry relative flex gap-3">
        <span aria-hidden="true" className="relative z-[1] flex size-6 shrink-0 items-center justify-center rounded-full border border-border bg-card text-[10.5px] font-semibold text-muted-foreground">{message.role === "operator" ? "Y" : (workspace.leadName ?? "Toolroll").slice(0, 1).toUpperCase()}</span>
        <div className="min-w-0 flex-1 pb-5 phone:pb-4">
          <p className="flex min-h-6 flex-wrap items-baseline gap-x-2 text-body leading-6">
            <span className="font-medium">{message.role === "operator" ? "You" : message.automatic ? "Automatic update" : workspace.leadName ?? "Toolroll"}</span>
            <time dateTime={message.createdAt} className="ml-auto text-xs tabular-nums text-muted-foreground">{threadWhen(message.createdAt)}</time>
          </p>
          <MessageContent className={message.role === "operator" ? "so-thread-mine" : "so-thread-theirs"}>
            <ReplyBlocks blocks={message.blocks} wrapCopy={message.role === "assistant"} />
            {message.activity && <Disclosure summary="Activity"><p className="so-activity-copy">{message.activity}</p></Disclosure>}
            {message.cards.length > 0 && <DeferredPart><ActionCards cards={message.cards} csrf={workspace.csrf} onChanged={() => { void controller.check(); }} /></DeferredPart>}
          </MessageContent>
        </div>
      </li> })),
    footer: <div className="so-task-composer flex flex-col gap-2">
      {(busy || live !== null) && <LiveReplyBubble live={live} leadName={workspace.leadName ?? "Toolroll"} />}
      {!busy && live === null && chat.failure && <p className="so-live-failed" role="alert" data-lead-failed>{chat.failure}</p>}
      {delivery && <div className="so-connection" role={stale ? "alert" : "status"}><span>{delivery}</span>
        {stale ? <ViewButton variant="secondary" size="sm" onClick={controller.reconnect}>Reconnect</ViewButton> : !sending && <ViewButton variant="ghost" size="sm" onClick={() => { void controller.check(true, false, true); }}>Check again</ViewButton>}
      </div>}
      <PostForm onSubmit={event => { void controller.send(event, mode); }} action="/chat" data-workspace-composer data-task-composer aria-busy={sending}
        className="so-task-composer-box rounded-[28px] border border-transparent bg-composer px-4 pb-2.5 pt-3 transition-[border-color] duration-100 phone:px-3">
        <label htmlFor="task-message" className="sr-only">{`Message ${workspace.leadName ?? "the lead"}`}</label>
        <textarea ref={box} id="task-message" name="message" rows={2} maxLength={chat.maxChars} placeholder="Message the agent: ask, or ask for a change" value={draft.text}
          className="block max-h-[180px] min-h-12 w-full resize-none px-0.5 pb-2 text-[16px] leading-relaxed outline-none placeholder:text-muted-foreground phone:min-h-11 phone:text-[17px]"
          onChange={event => controller.edit(event.target.value)} onKeyDown={event => {
            controller.history(event);
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && (returnSends() || event.metaKey || event.ctrlKey)) { event.preventDefault(); if (!disabled) event.currentTarget.form?.requestSubmit(); }
          }} aria-describedby="task-composer-hint" />
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <div role="radiogroup" aria-label="Mode" className="so-mode-switch">
            {TASK_MODES.map(one => <label key={one.id} className="so-mode" data-mode={one.id}>
              <input type="radio" name={modeName} value={one.id} checked={mode === one.id} onChange={() => setMode(one.id)} />
              <span>{one.label}</span>
            </label>)}
          </div>
          <span id="task-composer-hint" className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{!storageAvailable ? "Draft stays on this page only." : draft.text.length > chat.maxChars - 200 ? `${draft.text.length} / ${chat.maxChars}` : hint}</span>
          <ViewButton type="submit" size="sm" disabled={disabled} aria-label="Send message" className={cn("ml-auto")}><KIcon name="send" /><span>Send</span></ViewButton>
        </div>
      </PostForm>
    </div>,
  };
}

/** The workspace scrolls inside its panes; the window never should. A #section
 * link can still scroll the window (the browser jumps to the section before the
 * panes exist), which left the page above the screen and blank on a phone. Put
 * the window back, and bring the section into view inside its pane instead. */
/** A demo database says so once: the whole sentence on a desk, one line on a phone. */
function DemoNotice({ demo }: { demo: BrowserWorkspace["demo"] }) {
  if (demo === undefined) return null;
  return <Alert className="so-demo-notice" data-demo-notice title={demo.text}>
    <span className="so-demo-notice-full">{demo.text}</span><span className="so-demo-notice-short">{demo.short}</span>
  </Alert>;
}

function useWindowStaysPut(epoch: number) {
  useEffect(() => {
    const settle = () => { if (window.scrollX !== 0 || window.scrollY !== 0) window.scrollTo(0, 0); };
    const reveal = () => {
      const id = decodeURIComponent(window.location.hash.slice(1));
      // A Settings area's ?section=<id> (settings plan v2 §2.5) with no fragment: that section, scrolled to and focused.
      const section = id === "" ? new URLSearchParams(window.location.search).get("section") : null;
      const asked = section !== null && /^[a-z][a-z-]{0,39}$/.test(section) ? document.querySelector<HTMLElement>(`[data-section="${section}"]`) : null;
      const target = asked ?? (id === "" || id === "workspace-main" ? null : document.getElementById(id));
      // A link to exact lines inside a folded file (a result's mismatch, a check log) opens its folds first.
      for (let node = target?.parentElement ?? null; node !== null; node = node.parentElement) if (node instanceof HTMLDetailsElement) node.open = true;
      target?.scrollIntoView({ block: "start" });
      asked?.focus({ preventScroll: true });
      settle();
    };
    const frame = requestAnimationFrame(reveal);
    window.addEventListener("scroll", settle, { passive: true });
    window.addEventListener("hashchange", reveal);
    return () => { cancelAnimationFrame(frame); window.removeEventListener("scroll", settle); window.removeEventListener("hashchange", reveal); };
  }, [epoch]);
}

/** The views built from the revamp kit; a server page says so with `data-kit-page` on its root, or by drawing the kit's
 * own phone header (`k-ph`: pageHeader, phoneHeader, settingsShell), which the shell's phone header replaces. */
const KIT_VIEWS = new Set([
  "tasks", "task", "agents", "work", "search", "projects", "flow", "whats-new", "roadmap", "roadmap-item", "archive", "library", "library-item",
  // SettingsBrowserView
  "settings-home", "settings-area", "settings-spend", "settings-mode", "settings-mode-confirm",
  "settings-control", "settings-models", "settings-tools", "settings-project", "settings-project-picker",
  "settings-approval", "settings-updates", "settings-knowledge", "settings-learning", "settings-lead",
  "settings-chat-app", "settings-chat-approval", "settings-skills", "settings-phone", "settings-passkeys", "settings-sessions",
  "people", "caps",
  // ExtraBrowserView kinds that draw KPageHeader, KPhoneHeader, KDoc, or KNotFound
  "flows-list", "flow-import", "new-flow", "gallery-use", "kit", "kit-gallery", "subagents", "subagent",
  "ledger", "not-found", "project-detail", "project-browse", "project-github", "project-pick", "project-outside-add",
  "code-map", "flaky-tests", "new-task", "fast-start", "import-task", "run", "decision", "evidence", "release-sheet", "welcome",
]);
export function isKitPage(workspace: BrowserWorkspace): boolean {
  if (workspace.team) return false;
  if (workspace.view != null) return KIT_VIEWS.has(workspace.view.kind);
  // The lead chat draws its own top bar (lead-chat.tsx); a result or task opened beside it keeps the older frame.
  if (workspace.conversation && pathnameOf(workspace.path) === "/chat" && !workspace.focus && !workspace.result) return true;
  return false;
}

/** The rail's width (workspace.css hides `.so-sidebar` at 760px and narrower): a phone never draws it, so the server
 * leaves it out of the page and the app never hydrates it; turned wider (a phone on its side), it appears. Read as the
 * server drew it while the page hydrates (render-env.ts), then from the browser. */
const PHONE_QUERY = "(max-width: 760px)";
function useDeskWidth(): boolean {
  const [phone, setPhone] = useBrowserState(() => renderMatches(PHONE_QUERY), () => window.matchMedia(PHONE_QUERY).matches);
  useEffect(() => {
    const query = window.matchMedia(PHONE_QUERY);
    const sync = () => setPhone(query.matches);
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);
  return !phone;
}

/** The root has hydrated (render-env.ts pinForHydration lets go of the server's env once every boundary has too); a
 * page whose env read differently from this browser's own draws again with its own (start). */
let redrawWorkspace: (() => void) | null = null;
function useRenderEnvReleased(): void {
  const [, redraw] = useState(0);
  useLayoutEffect(() => {
    redrawWorkspace = () => startTransition(() => redraw(n => n + 1));
    hydrated();
    return () => { redrawWorkspace = null; };
  }, []);
}

/**
 * The workspace (docs/plans/live-pages-and-home.md A1.3): a shell mounted once per document (the providers, the rail,
 * the phone header and its drawer, the notices, Search) around the page, which is keyed by the
 * page's epoch: an in-place change remounts the header's page parts, `#workspace-main` and the side panels from the new
 * workspace, so page state (a live task, the agents board, a pinned approval, a guarded region) starts from it.
 */
const QuoteSelection = lazy(() => import("./quote-selection.js").then(module => ({ default: module.QuoteSelection })));

export function WorkspaceApp({ initial }: { initial: BrowserWorkspace }) {
  useEffect(() => followAppearance(initial.csrf), [initial.csrf]);
  useRenderEnvReleased();
  const controller = useWorkspace(initial);
  const epoch = controller.epoch;
  // Set before the parts' rooms settle (a layout effect runs before their passive ones); kept in step on a re-read.
  const shortcutUser = controller.workspace.user;
  useEffect(() => {
    let active = true;
    let uninstall: (() => void) | undefined;
    // Like the toast host, load after the initial controls have hydrated.
    void new Promise<void>(resolve => whenHydrated(() => setTimeout(resolve, 0)))
      .then(() => import("./shortcuts.js")).then(({ installShortcuts }) => {
        if (active) uninstall = installShortcuts(shortcutUser);
      }, () => { if (active) toast.error("Reload to use keyboard shortcuts."); });
    return () => { active = false; uninstall?.(); };
  }, [shortcutUser]);
  useLayoutEffect(() => { setLiveQuiet(controller.workspace.sensitive); }, [controller.workspace.sensitive]);
  const resultHost = useRef<HTMLDivElement>(null);
  const [teamSnapshot, setTeamSnapshot] = useState<TeamSnapshot | undefined>(initial.team);
  const workspace = teamSnapshot?.tasks ? { ...controller.workspace, ...browserCrewFromIndex(teamSnapshot.tasks, teamSnapshot.selected?.id) } : controller.workspace;
  const [phoneView, setPhoneView] = useState<"chat" | "work">(workspace.result || workspace.focus ? "work" : "chat");
  // Easy-start C2: a result opened here is seen (a keyed act, never the page read's side effect).
  const seenRun = workspace.result?.runId ?? null;
  // Never from a page shown ahead of its own read: the confirmed page is the next epoch, and is seen then.
  useEffect(() => { if (seenRun !== null && !pageHeld()) markAgentSeen(seenRun, workspace.csrf); }, [seenRun, workspace.csrf, epoch]);
  const hasWork = workspace.focus !== null || workspace.result !== null;
  const selectedTask = workspace.crew.find(item => item.id === workspace.focus?.id);
  const isChat = pathnameOf(workspace.path) === "/chat";
  const view = workspace.view;
  const reconnect = view?.kind === "gallery-use" ? undefined : workspace.reconnect;
  // Board switches and filters happen inside Roadmap, without a new workspace read.
  const [board, setBoard] = useState<BoardScope | null>(null);
  const section = isChat ? "Chat" : view?.kind === "task" ? "Work" : workspace.title;
  // The Ask panel (v77): a page with its own view and its own conversation
  // keeps the page in the middle and the conversation beside it.
  // A task page (console v2): the conversation is the page's own thread, and
  // the right sheet is its Details (a Details sheet on a phone).
  const taskView = !workspace.team && workspace.view?.kind === "task" ? workspace.view : null;
  const docked = !workspace.team && workspace.conversation !== null && workspace.view != null && taskView === null;
  const [panelTab, setPanelTab] = useState<"chat" | "crew">("chat");
  const pageOnly = !workspace.team && (!workspace.conversation || docked || taskView !== null);
  const [quoting, setQuoting] = useState(false);
  useEffect(() => {
    if (quoting) return;
    const start = () => {
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed && selection.anchorNode?.parentElement?.closest(".diff-lines,.agents-diff-lines,pre[data-patch],pre[data-direct-chat-diff]")) setQuoting(true);
    };
    document.addEventListener("selectionchange", start);
    return () => document.removeEventListener("selectionchange", start);
  }, [quoting]);
  const taskChat = useTaskThreadChat(controller);
  useEffect(() => {
    if (taskView === null) return;
    const show = () => setPhoneView("work");
    window.addEventListener("so:show-details", show);
    // A link that arrives at a fold in Details (#scope, #holds…) opens the sheet on a phone.
    const id = decodeURIComponent(window.location.hash.slice(1));
    if (id !== "" && document.getElementById(id)?.closest("[data-task-details]")) show();
    return () => window.removeEventListener("so:show-details", show);
  }, [taskView === null, epoch]);
  // The Tasks page already lists every task; the Crew panel would repeat it.
  // A flow's canvas needs the whole width.
  // Pages that are themselves a list of work, or need the width (the board's columns, a coding session), go without the side panel.
  const pathname = pathnameOf(workspace.path);
  const settingsPath = !workspace.team && !workspace.conversation && isSettingsFrame(pathname);
  // A page built from the revamp kit (DESIGN.md) brings its own top bar and spacing: no page padding, no side
  // panel, and no desk header (search lives in the rail); on a phone the shell's header is the phone header.
  const kitPage = isKitPage(workspace);
  // The older settings frame (docs/plans/settings-revamp.md §4): one column, no Crew sheet, the breadcrumb in the header.
  // A kit settings page (settingsShell) draws its own frame: the section nav beside one 760px column.
  const settingsFrame = settingsPath && !kitPage;
  // The side sheet is only ever a page's own: the Ask panel beside a page, a task's Details, or a result opened from the
  // chat. Nothing else repeats the task list beside a page (the rail and Home hold it).
  const hidePanel = settingsFrame || kitPage || !hasWork || pageOnly && !docked && FULL_WIDTH_PAGES.has(pathname);
  const crumbs = settingsPath ? (workspace.crumbs ?? []).filter(one => one.href === null || (one.href.startsWith("/") && !one.href.startsWith("//"))) : [];
  const [dismissedUpdate, setDismissedUpdate] = useState<string | null>(null);
  // Operators receive the initial snapshot on every connection, including after a restart.
  // Never navigate or reload another page in response to an update (it may contain a draft).
  const [progress, setProgress] = useState<ReturnType<typeof updateProgress>>(null);
  useLiveRoom(workspace.sensitive ? null : "summary", (event, data) => {
    if (event === "update.changed" && data["event"] === event) {
      const next = updateProgress(data["status"]);
      setProgress(next);
      // Read availability through the normal workspace path to honor the operator's dismissals.
      if (next?.state === "available" && progress && (progress.state !== "available" || progress.to !== next.to)) void controller.check();
    }
    if ((event === "lost" || event === "reload") && progress?.state !== "restarting") setProgress(null);
  });
  useEffect(() => {
    if (progress?.state !== "restarting") return;
    // Never hide an actual outage indefinitely if the service cannot return.
    const timer = window.setTimeout(() => setProgress(null), Math.max(60, Math.min(180, progress.expectedRestartSeconds * 2)) * 1000);
    return () => window.clearTimeout(timer);
  }, [progress]);
  const service = !workspace.sensitive && progress && !["idle", "available", "done", "cancelled"].includes(progress.state) ? progress : null;
  const update = !workspace.sensitive && !service && workspace.update !== undefined && workspace.update.version !== dismissedUpdate &&
    !(progress?.state === "done" && progress.to === workspace.update.version) ? workspace.update : null;
  const NODE_SQLITE_DISMISSED_KEY = "toolroll.dismissed-node-sqlite";
  const [dismissedNodeSqlite, setDismissedNodeSqlite] = useState<string | null>(null);
  useEffect(() => {
    try { setDismissedNodeSqlite(window.localStorage.getItem(NODE_SQLITE_DISMISSED_KEY)); } catch { /* storage unavailable */ }
  }, []);
  const nodeSqlite = workspace.nodeSqlite !== undefined && workspace.nodeSqlite.key !== dismissedNodeSqlite ? workspace.nodeSqlite : null;
  // The demo notice scrolls away with a page; a chat keeps it above.
  const demo = workspace.demo;
  const pageScrolls = !workspace.team && !(workspace.conversation && !docked && taskView === null);
  // After the first Ready result: one line pointing to the phone setup in Settings, until put away.
  const [phoneDismissed, setPhoneDismissed] = useState(false);
  const phone = isChat && workspace.conversation !== null && !docked && taskView === null && !phoneDismissed ? workspace.phone ?? null : null;
  const states = useProjectStates(workspace);
  const desk = useDeskWidth();
  const current = board ? board.project : currentProjectOf(workspace)?.path ?? null;
  const phoneTitle = view?.kind === "roadmap" ? board?.name ?? view.board.board.name
    : view?.kind === "roadmap-item" ? view.detail.item.id
    : view?.kind === "agents" ? view.live ? "Live" : view.selected ? view.selected.project ?? "Agent" : "Agents"
    : crumbs.at(-1)?.label ?? section;
  const back = view?.kind === "library-item" ? view.back : view?.kind === "roadmap-item" ? "/roadmap"
    : view?.kind === "agents" && (view.live || view.selected) ? "/agents" : null;
  useEffect(notifyWorkspaceRendered, [epoch]);
  useWindowStaysPut(epoch);
  usePageWork(epoch, workspace.work, () => mayRunWork(workspace));
  // Following links in place (navigate.ts): the page on screen, the one door, and the swap. The swap closes every open
  // sheet and panel (the phone drawer, Search, a dialog) and resets what belongs to the page left, in one render.
  const shown = useRef(workspace);
  shown.current = controller.workspace;
  const adopt = controller.adopt;
  useEffect(() => installNavigation({
    current: () => shown.current,
    accept: (next, href, replace, how) => acceptWorkspace(next, how, href, replace),
    ready: lazyPartsReady,
    show: (next, ahead) => flushSync(() => {
      closeAll();
      adopt(next, ahead);
      setTeamSnapshot(next.team);
      setPhoneView(next.result || next.focus ? "work" : "chat");
      setPanelTab("chat");
    }),
  }), [adopt]);
  // On a phone the result opens as a sheet over the chat (workspace.css): the chat stays in view, dimmed, and out of
  // reach — no tab stop or tap lands under the sheet until it is put away.
  const mainColumn = useRef<HTMLDivElement>(null);
  const sheet = phoneView === "work" && hasWork && !docked && taskView === null && !hidePanel;
  useEffect(() => {
    const column = mainColumn.current;
    if (!column) return;
    const phone = matchMedia("(max-width: 760px)");
    const sync = () => column.toggleAttribute("inert", sheet && phone.matches);
    sync();
    phone.addEventListener("change", sync);
    return () => { phone.removeEventListener("change", sync); column.removeAttribute("inert"); };
  }, [sheet]);
  return <FormToken.Provider value={workspace.csrf}><Passwordless.Provider value={workspace.passwordless === true}><FastOwnerActsContext.Provider value={new Set(workspace.fastActs ?? [])}><StepUpContext.Provider value={workspace.stepUp}><LocalStepUpContext.Provider value={workspace.localStepUp}><PresenceSeed.Provider value={workspace.presence ?? null}><PagePath.Provider value={workspace.path}><Toaster /><AttentionMarks workspace={workspace} /><div className={`so-workspace${hidePanel ? " so-workspace--single" : ""}${kitPage ? " so-workspace--kit" : ""}${settingsFrame ? " so-workspace--settings" : ""}${docked || (taskView !== null && !kitPage) ? " so-workspace--docked" : ""}${taskView !== null && !kitPage ? " so-workspace--details" : ""}`} data-workspace-shell data-workspace-phone-view={phoneView} data-workspace-has-result={workspace.result !== null}>
    <a href="#workspace-main" className="so-skip-link">Skip to content</a>
    <aside className="so-sidebar">{desk && <Rail workspace={workspace} states={states} current={current}><PinnedLeads key={workspace.user} workspace={workspace} /></Rail>}</aside>
    <div ref={mainColumn} className={`so-main-column${isChat ? " so-main-column--chat" : ""}`}>
      <PhoneHeader key={workspace.path} workspace={workspace} title={phoneTitle} back={back} states={states} current={current} trailing={<>
        {isChat && hasWork && <ViewButton variant="secondary" size="sm" className="so-phone-work-button h-11 min-h-11" onClick={() => setPhoneView("work")}>Open work</ViewButton>}
        {docked && <ViewButton variant="secondary" size="sm" className="so-phone-work-button h-11 min-h-11" onClick={() => { setPanelTab("chat"); setPhoneView("work"); }}><KIcon name="chat" />Ask</ViewButton>}
        {taskView !== null && !kitPage && <ViewButton variant="secondary" size="sm" className="so-phone-work-button h-11 min-h-11" data-open-details onClick={() => setPhoneView("work")}>Task details</ViewButton>}
      </>} />
      {!kitPage && <header className="so-workspace-header">{crumbs.length > 0
        ? <nav className="kit-crumbs so-header-title" aria-label="Breadcrumb"><ol>{crumbs.map((one, at) => one.href === null
          ? <li key={at} aria-current="page">{one.label}</li> : <li key={at}><a href={one.href}>{one.label}</a></li>)}</ol></nav>
        : pageOnly || settingsFrame
        ? <p className="so-header-title">{section}</p>
        : <h1>{isChat ? workspace.leadName ?? "Toolroll" : section}</h1>}
        {workspace.focus && isChat && <span className="so-focus-label" title={workspace.focus.title}>{workspace.focus.title}</span>}
      </header>}
      {(workspace.notices.length > 0 || (workspace.signIn?.length ?? 0) > 0 || service !== null || update !== null || nodeSqlite !== null || phone !== null || reconnect !== undefined || (demo !== undefined && !pageScrolls)) && <div className="so-workspace-notices">
        {!pageScrolls && <DemoNotice demo={demo} />}
        {/* Easy-start C2: Toolroll restarted since this tab got its key: it reads, and reconnects to make changes. */}
        {reconnect !== undefined && <Alert className="so-update" data-reconnect={reconnect.kind}>
          {reconnect.kind === "password"
            ? <p><span>Toolroll restarted</span> · <a href={reconnect.href}>Reconnect</a></p>
            : <p><span>Toolroll restarted. Run <code>{reconnect.command}</code> to reconnect.</span></p>}
        </Alert>}
        {workspace.signIn?.map(item => <Alert key={item.provider} className="so-sign-in" data-sign-in={item.provider}>
          <p className="so-sign-in-title">{item.title}</p>
          {item.command !== "" && <p className="so-sign-in-detail">Run <code>{item.command}</code> on this computer, then resume.{item.detail === "" ? "" : ` ${item.detail}`}</p>}
          <PostForm action={item.resumeHref}><ViewButton className="max-[761px]:h-11 max-[761px]:min-h-11" size="sm" type="submit">{item.resumeLabel}</ViewButton></PostForm>
        </Alert>)}
        {workspace.notices.map((notice, index) => <Alert key={index}>{notice}</Alert>)}
        {service && <Alert className="so-update" data-update-state={service.state}>
          <p>{service.primary} · <a href="/settings/updates">Details</a></p>
        </Alert>}
        {update !== null && <Alert className="so-update" data-update={update.version}>
          <p><span>{updateNoticeWords(update)}</span> · <a href="/settings/updates">Review update</a></p>
          <PostForm action={update.dismissHref} onSubmit={event => {
            // Dismissed at once; the cookie that keeps it dismissed is saved in the background.
            event.preventDefault();
            setDismissedUpdate(update.version);
            void fetch(update.dismissHref, { method: "POST", headers: keyed({}), body: new URLSearchParams({ csrf: workspace.csrf, version: update.version, quiet: "1" }) }).catch(() => {});
          }}>
            <input type="hidden" name="version" value={update.version} />
            <ViewButton className="max-[761px]:size-11 max-[761px]:min-h-11" variant="ghost" size="icon" type="submit" aria-label={`Dismiss the notice about ${update.version}`}><KIcon name="x" /></ViewButton>
          </PostForm>
        </Alert>}
        {phone !== null && <Alert className="so-update so-phone-notice" data-phone-notice>
          <p><span>Use it from your phone too</span> · <a href="/settings/alerts#chat-apps">Set up</a></p>
          <PostForm action={phone.dismissHref} onSubmit={event => {
            // The same installation-wide put-away as before; the setup stays in Settings → Chat apps.
            event.preventDefault();
            setPhoneDismissed(true);
            void fetch(phone.dismissHref, { method: "POST", headers: keyed({}), body: new URLSearchParams({ csrf: workspace.csrf, quiet: "1" }) }).catch(() => {});
          }}>
            <ViewButton className="max-[761px]:size-11 max-[761px]:min-h-11" variant="ghost" size="icon" type="submit" aria-label="Dismiss the phone notice"><KIcon name="x" /></ViewButton>
          </PostForm>
        </Alert>}
        {nodeSqlite !== null && <Alert className="so-update so-node-sqlite-notice" data-node-sqlite={nodeSqlite.sqlite}>
          <div className="min-w-0">
            <p>Your Node's SQLite {nodeSqlite.sqlite} has a bug that can rarely damage Toolroll's database.</p>
            <details className="text-muted-foreground"><summary className="cursor-default">How to fix</summary><p className="mt-1 break-words">{nodeSqlite.message}</p></details>
          </div>
          <KButton variant="ghost" iconOnly="x" label="Dismiss the Node SQLite warning" className="max-[761px]:size-11 max-[761px]:min-h-11" onClick={() => {
            setDismissedNodeSqlite(nodeSqlite.key);
            try { window.localStorage.setItem(NODE_SQLITE_DISMISSED_KEY, nodeSqlite.key); } catch { /* kept in memory for this tab */ }
          }} />
        </Alert>}
      </div>}
      {quoting && <Suspense fallback={null}><QuoteSelection key={epoch} reveal={() => { setPanelTab("chat"); setPhoneView("chat"); }} /></Suspense>}
      {!desk && isChat && !hasWork && !workspace.team && workspace.sharedThreadsHref &&
        <KLinkButton variant="ghost" className="min-h-11 shrink-0 self-start min-[761px]:hidden" lead="chat" href={workspace.sharedThreadsHref} label="Shared threads" />}
      <main id="workspace-main" className="so-main-content" tabIndex={-1}><ViewBoundary key={epoch} name={workspace.navigation.find(item => item.active)?.label ?? "This view"}>
        {workspace.team ? <TeamChat canConfigure={!!workspace.canConfigureLead} initial={workspace.team} user={workspace.user} csrf={workspace.csrf} onSnapshot={setTeamSnapshot} /> : workspace.conversation && !docked && taskView === null ? <LeadChat controller={controller} /> : <div className="so-page-content" data-workspace-page><DemoNotice demo={demo} />{isChat && workspace.firstRun && <DeferredPart><FirstRun firstRun={workspace.firstRun} /></DeferredPart>}{workspace.view ? <ViewHost view={workspace.view} csrf={workspace.csrf} taskChat={taskChat} taskDetails={false} workspace={workspace} onBoard={setBoard} /> : null}</div>}
      </ViewBoundary></main>
    </div>
    {docked && <aside key={`ask-${epoch}`} className="so-supporting-panel so-ask-panel" data-workspace-detail aria-label="Ask">
      <div className="so-ask-header">
        <ViewButton variant="ghost" size="sm" className="so-phone-back min-[761px]:hidden max-[761px]:h-11 max-[761px]:min-h-11" onClick={() => setPhoneView("chat")}><KIcon name="back" />Back</ViewButton>
        <div role="tablist" aria-label="Panel" className="so-ask-tabs">
          <button type="button" role="tab" aria-selected={panelTab === "chat"} onClick={() => setPanelTab("chat")}>Chat</button>
          <button type="button" role="tab" aria-selected={panelTab === "crew"} onClick={() => setPanelTab("crew")}>Crew</button>
        </div>
      </div>
      <div className="so-ask-body" hidden={panelTab !== "chat"}><DeferredPart><LeadChat controller={controller} docked={workspace.view?.kind ?? "task"} /></DeferredPart></div>
      {panelTab === "crew" && <Crew workspace={workspace} />}
    </aside>}
    {taskView !== null && !kitPage && <aside key={`details-${epoch}`} className="so-supporting-panel so-details-panel" data-workspace-detail aria-label="Task details">
      <div className="so-details-header">
        <ViewButton variant="ghost" size="sm" className="so-phone-back min-[761px]:hidden max-[761px]:h-11 max-[761px]:min-h-11" onClick={() => setPhoneView("chat")}><KIcon name="back" />Back</ViewButton>
        <h2>Task details</h2>
      </div>
      <div data-view="task-details" className="w-full"><TaskDetails view={taskView} /></div>
    </aside>}
    {!hidePanel && !docked && taskView === null && <aside key={`work-${epoch}`} className={`so-supporting-panel${hasWork ? " so-supporting-panel--detail" : ""}`} data-workspace-detail>
      <div className="so-work-panel-header"><ViewButton variant="ghost" size="sm" className="so-phone-back min-[761px]:hidden max-[761px]:h-11 max-[761px]:min-h-11" onClick={() => setPhoneView("chat")}><KIcon name="back" />{isChat ? "Back to chat" : "Back"}</ViewButton>
        {hasWork && <><h2>{workspace.result ? "Result" : "Task"}</h2>{workspace.result && selectedTask && <HeadlineBadge label={selectedTask.label} tone={selectedTask.tone} className="so-current-task-state" data-workspace-current-task-state="" />}{workspace.result && <span className="so-work-run">run #{workspace.result.runId}</span>}<a href={teamSnapshot?.selected ? "/chat?conversation=" + encodeURIComponent(teamSnapshot.selected.id) : "/chat"} className="so-close-work" aria-label="Close work and return to the main chat"><KIcon name="x" /></a></>}
      </div>
      {hasWork ? <div className="so-work-detail-content">
        {workspace.focus && (workspace.result
          ? <Disclosure summary="Task details" className="so-result-task-details"><DeferredPart><FocusTaskCard key={workspace.focus.id} focus={workspace.focus} className="so-task-context" /></DeferredPart></Disclosure>
          : <DeferredPart><FocusTaskCard key={workspace.focus.id} focus={workspace.focus} className="so-task-context" /></DeferredPart>)}
        {workspace.result && <div ref={resultHost} className="so-result-host"><Artifact data-workspace-result={workspace.result.runId}><ArtifactContent><WorkspaceResult key={workspace.result.runId} result={workspace.result} /></ArtifactContent></Artifact>
          {/* A comment on a line of this result's change goes to the lead as the conversation's next message. */}
          {workspace.conversation && <DeferredPart><LineSteer key={workspace.result.runId} host={resultHost} run={workspace.result.runId} maxChars={workspace.conversation.maxChars} steer={controller.steer} /></DeferredPart>}</div>}
      </div> : null}
    </aside>}
    {/* A conversation's composer already says when the browser is offline. */}
    {service?.state !== "restarting" && <LiveState quietOffline={workspace.conversation !== null} />}
    {!desk && <PhoneTabs key={workspace.user} workspace={workspace} />}
    <SearchMenu workspace={workspace} />
  </div></PagePath.Provider></PresenceSeed.Provider></LocalStepUpContext.Provider></StepUpContext.Provider></FastOwnerActsContext.Provider></Passwordless.Provider></FormToken.Provider>;
}

// The cross-fade between pages is a nicety: when the browser skips it (the next
// page opts out, or the tab is hidden) its promises reject, and nothing waits on
// them. Settle them so a skipped fade never reads as a page error.
type Fade = { finished?: Promise<unknown>; ready?: Promise<unknown>; updateCallbackDone?: Promise<unknown> };
const settleFade = (event: Event) => {
  const fade = (event as Event & { viewTransition?: Fade | null }).viewTransition;
  for (const one of [fade?.finished, fade?.ready, fade?.updateCallbackDone]) one?.catch(() => undefined);
};

/** The render env the server drew this document's markup with (browser-shell.ts `data-render`), or null when the
 * document carries no server render (no server bundle, or a part of the page failed to draw): then the app renders it
 * afresh. */
export function documentRenderEnv(mount: HTMLElement): RenderEnv | null {
  try {
    const raw: unknown = JSON.parse(mount.getAttribute("data-render") ?? "null");
    if (raw === null || typeof raw !== "object") return null;
    const { now, zone, locale, width } = raw as Record<string, unknown>;
    return typeof now === "number" && Number.isFinite(now) && typeof zone === "string" && typeof locale === "string"
      && typeof width === "number" && Number.isFinite(width) ? { now, zone, locale, width } : null;
  } catch { return null; }
}

/** The page's own behaviour beyond React: the revamp kit's (composer, keyboard, overlays, switches) for kit markup from
 * React views and from the server pages the workspace places (DESIGN.md), a result's other changed files,
 * read when opened (lazy-diff.ts), and the keyboard shortcuts (shortcuts.ts). */
function installPageBehavior(): void {
  installKitBehavior();
  installLazyDiffs();
}

/** This build's bundle has run, so its scripts are cached: the next page's head asks for them only after its stylesheets
 * (browser-shell.ts SCRIPTS_CACHED_KEY). The value is this bundle's own address, so a new build is a first visit again. */
function rememberScriptsCached(): void {
  try {
    const entry = new URL(import.meta.url).pathname;
    if (localStorage.getItem("so-scripts") !== entry) localStorage.setItem("so-scripts", entry);
  } catch { /* No storage: every page asks early, as a first visit does. */ }
}

/** Said once a page drawn by the server has hydrated in full, before the workspace's rendered event. */
export const WORKSPACE_HYDRATED = "standing-orders:workspace-hydrated";

/** Start the workspace in this document: hydrate the server's markup of it, or render it afresh. */
function start(): void {
  completeKitSprite();
  window.addEventListener("pageswap", settleFade);
  window.addEventListener("pagereveal", settleFade);
  // The viewer's zone and width, for the next document the server draws (workspace-ssr.ts reads and checks them).
  rememberZone();
  rememberViewport();
  // The width now, while the page is as the server drew it: read once hydration has changed the page, it would make the
  // browser lay the whole page out on the spot just to answer.
  const width = Math.round(window.innerWidth);

  const mount = document.getElementById("standing-orders-workspace");
  const data = document.getElementById("standing-orders-workspace-data");
  const env = mount === null ? null : documentRenderEnv(mount);
  // Over the server's markup, the kit waits until React has adopted it: what it adjusts at install (a composer's
  // height) is React's to draw first.
  if (env === null) installPageBehavior();
  if (!mount) return;
  function unavailable(host: HTMLElement) {
    // Keep server content and native forms usable when startup fails.
    host.setAttribute("data-workspace-unavailable", "true");
    const notice = document.createElement("div");
    host.prepend(notice);
    createRoot(notice, rootErrors).render(<ViewProblem loading />);
    if (env !== null) installPageBehavior();
  }
  if (!data) return unavailable(mount);
  try {
    const initial: unknown = parseWorkspaceText(data.textContent ?? "null");
    if (!isWorkspace(initial)) throw new Error("Workspace data is incomplete");
    startPageDrafts(draftSession(initial.csrf));
    // A sensitive page holds no live connection, from its first render (the rooms its parts ask for stay closed).
    setLiveQuiet(initial.sensitive);
    // A split view this page shows (lazy-views.tsx) is drawn in the first render: its chunks were preloaded with the page.
    const workspace = initial;
    const app = <ViewBoundary><WorkspaceApp initial={workspace} /></ViewBoundary>;
    // A page the server drew is taken over without its deferred parts (deferredPartsOf), whose markup stays as drawn.
    void lazyPartsReady(workspace, env !== null).then(() => {
      if (env === null) { createRoot(mount, rootErrors).render(app); return; }
      // The first render reads the time, zone, locale and width the server drew with, so it matches the markup exactly;
      // they are let go once the page has hydrated, and it renders again with this browser's own if they differ.
      pinForHydration(env, mount, () => {
        installPageBehavior();
        rememberScriptsCached();
        if (differsFromBrowser(env, width)) redrawWorkspace?.();
        window.dispatchEvent(new CustomEvent(WORKSPACE_HYDRATED));
      });
      let mismatches = 0;
      hydrateRoot(mount, app, {
        ...rootErrors,
        // A markup mismatch makes React draw that part afresh: said in the console and counted on the mount, so the
        // speed budget and the hydration check see it (a mismatch is a bug: the two renders must be the same).
        onRecoverableError: () => {
          mount.setAttribute("data-hydration-errors", String(++mismatches));
          console.error("Toolroll hydration mismatch.");
          releaseHydration();
        },
      });
    }).catch(() => unavailable(mount));
  } catch {
    unavailable(mount);
  }
}
// Only in a page: the server's render (ssr.tsx) imports this module for WorkspaceApp alone. A page the server drew asks
// for this bundle from an inline script (browser-shell.ts), which may run before the rest of the document is parsed.
if (typeof document !== "undefined") {
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true }); else start();
}

// Pin data is client-only. Keep its editor and avatar assets off the initial page.
function PinnedLeads({ workspace }: { workspace: BrowserWorkspace }) {
  const [Pins, setPins] = useState<typeof import("./pinned-leads.js").default | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (failed) return;
    let current = true;
    void import("./pinned-leads.js").then(module => {
      if (current) setPins(() => module.default);
    }, () => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [failed]);
  if (failed) return <KButton variant="ghost" label="Retry loading pinned Leads" onClick={() => setFailed(false)} />;
  return Pins && <Pins workspace={workspace} />;
}
