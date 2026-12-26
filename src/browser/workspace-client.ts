import { clearPageDrafts } from "./canvas/page-drafts.js";
import type { BrowserWorkspace } from "../browser-workspace.js";
import { isThreadExtra } from "../live-delta.js";
import { PAGE_WORK_HEADER, PAGE_WORK_VERSION } from "../page-work-contract.js";
import { keyed } from "./mutation-key.js";

export const DRAFT_TTL = 86_400_000;
const DRAFT_PREFIX = "standing-orders:workspace-draft:";
const CARRY_PREFIX = "standing-orders:workspace-carry:";
const REQUEST = /^[a-f0-9]{32}$/;

export type DraftScope = { user: string; session: number; task: string | null };
export type ChatAttachment = { id: string; filename: string; mime: string; bytes: number };
export type PendingMessage = { request: string; text: string; attachmentIds?: string[] };
import { recordEdit, restoreHistory, type TextDraft } from "./draft-history.js";
export type ChatDraft = TextDraft & {
  request: string;
  submitted: boolean;
  pending: PendingMessage | null;
  at: number;
  attachments?: ChatAttachment[];
};
export type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function freshRequest(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), value => value.toString(16).padStart(2, "0")).join("");
}

function storageKey(prefix: string, scope: DraftScope): string {
  return `${prefix}${encodeURIComponent(scope.user)}:${prefix === DRAFT_PREFIX ? `${scope.session}:` : ""}${encodeURIComponent(scope.task ?? "")}`;
}

export function emptyDraft(request: string, now = Date.now()): ChatDraft {
  return { text: "", request, submitted: false, pending: null, at: now };
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validAttachment(value: unknown): value is ChatAttachment {
  return record(value) && typeof value.id === "string" && value.id.length > 0 && value.id.length <= 128
    && typeof value.filename === "string" && value.filename.length > 0 && value.filename.length <= 400
    && typeof value.mime === "string" && value.mime.length > 0 && value.mime.length <= 200
    && typeof value.bytes === "number" && Number.isFinite(value.bytes) && value.bytes >= 0;
}

function validPending(value: unknown, maxChars: number): value is PendingMessage {
  return record(value) && typeof value.request === "string" && REQUEST.test(value.request)
    && typeof value.text === "string" && value.text.length <= maxChars
    && (value.attachmentIds === undefined || (Array.isArray(value.attachmentIds) && value.attachmentIds.every(one => typeof one === "string" && one.length > 0 && one.length <= 128)));
}

export function restoreDraft(storage: DraftStorage, scope: DraftScope, request: string, maxChars: number, now = Date.now()): ChatDraft {
  const fallback = emptyDraft(request, now);
  try {
    const key = storageKey(DRAFT_PREFIX, scope);
    const saved: unknown = JSON.parse(storage.getItem(key) ?? "null");
    if (record(saved) && saved.user === scope.user && saved.session === scope.session && saved.task === scope.task
      && typeof saved.at === "number" && saved.at > now - DRAFT_TTL && saved.at <= now
      && typeof saved.text === "string" && saved.text.length <= maxChars
      && typeof saved.request === "string" && REQUEST.test(saved.request)
      && typeof saved.submitted === "boolean" && (saved.pending === null || validPending(saved.pending, maxChars))
      && (saved.attachments === undefined || (Array.isArray(saved.attachments) && saved.attachments.every(validAttachment)))) {
      return {
        ...restoreHistory(saved, maxChars), text: saved.text, request: saved.request, submitted: saved.submitted, pending: saved.pending, at: saved.at,
        ...(saved.attachments && saved.attachments.length > 0 ? { attachments: saved.attachments } : {}),
      };
    }
    storage.removeItem(key);
    // Only an explicit reconnect creates this account- and task-bound carry.
    const carryKey = storageKey(CARRY_PREFIX, scope);
    const carry: unknown = JSON.parse(storage.getItem(carryKey) ?? "null");
    storage.removeItem(carryKey);
    if (record(carry) && carry.user === scope.user && carry.task === scope.task
      && typeof carry.at === "number" && carry.at > now - DRAFT_TTL && carry.at <= now
      && typeof carry.text === "string" && carry.text.length <= maxChars) {
      return { ...fallback, text: carry.text };
    }
  } catch { /* An unavailable browser store must not prevent drafting. */ }
  return fallback;
}

export function saveDraft(storage: DraftStorage, scope: DraftScope, draft: ChatDraft): boolean {
  try {
    const key = storageKey(DRAFT_PREFIX, scope);
    if (draft.text || draft.undo?.length || draft.redo?.length || draft.pending || (draft.attachments && draft.attachments.length > 0)) storage.setItem(key, JSON.stringify({ ...scope, ...draft }));
    else storage.removeItem(key);
    return true;
  } catch { return false; }
}

export function carryDraft(storage: DraftStorage, scope: DraftScope, text: string, now = Date.now()): boolean {
  try {
    if (scope.user && text.trim()) storage.setItem(storageKey(CARRY_PREFIX, scope), JSON.stringify({ user: scope.user, task: scope.task, text, at: now }));
    return true;
  } catch { return false; }
}

export function editDraft(draft: ChatDraft, text: string, request: () => string = freshRequest, now = Date.now()): ChatDraft {
  return { ...draft, ...recordEdit(draft, text), request: draft.submitted ? request() : draft.request, submitted: false, at: now };
}

export function setDraftAttachments(draft: ChatDraft, attachments: readonly ChatAttachment[], request: () => string = freshRequest, now = Date.now()): ChatDraft {
  const next: ChatDraft = {
    ...restoreHistory(draft, 64000), text: draft.text,
    request: draft.submitted ? request() : draft.request,
    submitted: false,
    pending: draft.pending,
    at: now,
    ...(attachments.length > 0 ? { attachments: [...attachments] } : {}),
  };
  return next;
}

export function submitDraft(draft: ChatDraft, now = Date.now()): ChatDraft {
  const attachmentIds = (draft.attachments ?? []).map(one => one.id);
  if (draft.pending || (!draft.text.trim() && attachmentIds.length === 0)) return draft;
  const pending: PendingMessage = attachmentIds.length > 0
    ? { request: draft.request, text: draft.text, attachmentIds }
    : { request: draft.request, text: draft.text };
  return { ...draft, submitted: true, pending, at: now };
}

function sameAttachmentIds(draft: ChatDraft, pending: PendingMessage): boolean {
  const current = (draft.attachments ?? []).map(one => one.id);
  const sent = pending.attachmentIds ?? [];
  return current.length === sent.length && current.every((id, idx) => id === sent[idx]);
}

export function receiveDraft(draft: ChatDraft, asked: string | null, receipt: BrowserWorkspace["receipt"], request: () => string = freshRequest, now = Date.now()): ChatDraft {
  if (!asked || !receipt?.received || receipt.request !== asked || draft.pending?.request !== asked) return draft;
  if (draft.submitted && draft.request === asked && draft.text === draft.pending.text && sameAttachmentIds(draft, draft.pending)) return emptyDraft(request(), now);
  return { ...draft, pending: null, at: now };
}

/** The message was saved in the lead queue: exactly that request is accepted, so its draft is released for the next one. */
export function queuedDraft(draft: ChatDraft, asked: string, request: () => string = freshRequest, now = Date.now()): ChatDraft {
  if (draft.pending?.request !== asked) return draft;
  if (draft.submitted && draft.request === asked && draft.text === draft.pending.text && sameAttachmentIds(draft, draft.pending)) return emptyDraft(request(), now);
  return { ...draft, pending: null, at: now };
}

export function rejectDraft(draft: ChatDraft, asked: string): ChatDraft {
  return draft.pending?.request === asked ? { ...draft, pending: null, submitted: false } : draft;
}

/** A conversation shown before it existed carries session 0 (quiet page visits): the first send starts it, so a
 * read that finds it started is the same conversation, not a changed one. */
const NOT_STARTED_SESSION = 0;

export function sameConversation(before: BrowserWorkspace, after: BrowserWorkspace,
  /** The conversation this page's own send is known to have started: its acknowledgement, or its receipt there. */
  startedBySend: number | null = null): boolean {
  const started = before.conversation?.sessionId === NOT_STARTED_SESSION && after.conversation != null && after.conversation.sessionId > 0
    && after.conversation.sessionId === startedBySend;
  return before.user === after.user && (started || before.conversation?.sessionId === after.conversation?.sessionId)
    && before.conversation?.taskId === after.conversation?.taskId
    && before.conversation?.resultRunId === after.conversation?.resultRunId
    && (before.conversation?.project ?? null) === (after.conversation?.project ?? null);
}

export function localUrl(href: string): string {
  if (!href.startsWith("/") || href.startsWith("//")) throw new Error("Unexpected workspace address");
  return href;
}

/** Reject incomplete reads before accepting their session identity or receipt. */
/** Chat's first run: steps with a link that stays on this console or an exact command, and drafts as plain words. */
function isDetectedAgents(value: unknown): boolean {
  return record(value) && typeof value.summary === "string"
    && (value.recommendedDefault === null || typeof value.recommendedDefault === "string")
    && Array.isArray(value.agents) && value.agents.every(one => record(one)
      && typeof one.id === "string" && typeof one.name === "string" && typeof one.status === "string"
      && typeof one.recommended === "boolean");
}

function isFirstRun(value: unknown): boolean {
  return record(value) && (value.sandbox === null || typeof value.sandbox === "string")
    && (value.detectedAgents === undefined || value.detectedAgents === null || isDetectedAgents(value.detectedAgents))
    && Array.isArray(value.steps) && value.steps.every(step => record(step) && typeof step.key === "string" && typeof step.title === "string" && typeof step.done === "boolean"
      && (step.action === null || (record(step.action) && (step.action.kind === "command" ? typeof step.action.command === "string"
        : step.action.kind === "link" && typeof step.action.label === "string" && typeof step.action.href === "string" && step.action.href.startsWith("/")))))
    && Array.isArray(value.suggestions) && value.suggestions.every(one => record(one) && typeof one.label === "string" && typeof one.draft === "string" && typeof one.source === "string");
}

export function isWorkspace(value: unknown): value is BrowserWorkspace {
  if (!record(value) || value.version !== 1 || typeof value.path !== "string" || typeof value.title !== "string"
    || typeof value.user !== "string" || typeof value.csrf !== "string" || typeof value.refreshUrl !== "string"
    || typeof value.sensitive !== "boolean" || typeof value.crewTruncated !== "boolean"
    || !(value.catchUp === undefined || value.catchUp === null || record(value.catchUp))
    || !(value.controls === undefined || value.controls === null || record(value.controls))
    || !Array.isArray(value.notices) || !value.notices.every(item => typeof item === "string")) return false;
  if (!Array.isArray(value.navigation) || !value.navigation.every(item => record(item) && typeof item.label === "string" && typeof item.href === "string" && typeof item.active === "boolean" && (item.count === undefined || typeof item.count === "number"))) return false;
  // A rebuilt page's view model: its kind selects the component; the server
  // shapes the rest, and an unknown kind falls back to the page HTML.
  if (value.view !== undefined && value.view !== null && !(record(value.view) && typeof value.view.kind === "string")) return false;
  // The page's work, as data: its kinds are checked at the door (page-work.ts knownWork), where an unknown one loads a document.
  if (value.work !== undefined && !(Array.isArray(value.work) && value.work.every(item => record(item) && typeof item.kind === "string"))) return false;
  if (value.scripted !== undefined && typeof value.scripted !== "boolean") return false;
  if (value.liveRevision !== undefined && typeof value.liveRevision !== "string") return false;
  if (value.stepUp !== undefined && !(record(value.stepUp) && typeof value.stepUp.label === "string" && typeof value.stepUp.fresh === "boolean" && typeof value.stepUp.confirmHref === "string" && value.stepUp.confirmHref.startsWith("/"))) return false;
  if (value.localStepUp !== undefined && typeof value.localStepUp !== "string") return false;
  if (value.signIn !== undefined && !(Array.isArray(value.signIn) && value.signIn.every(item => record(item)
    && [item.provider, item.title, item.command, item.detail, item.resumeLabel, item.resumeHref].every(part => typeof part === "string") && String(item.resumeHref).startsWith("/")))) return false;
  if (value.nodeSqlite !== undefined && !(record(value.nodeSqlite) && typeof value.nodeSqlite.sqlite === "string" && typeof value.nodeSqlite.key === "string" && typeof value.nodeSqlite.message === "string")) return false;
  if (value.firstRun !== undefined && !isFirstRun(value.firstRun)) return false;
  if (value.refreshSeconds !== undefined && !(typeof value.refreshSeconds === "number" && Number.isFinite(value.refreshSeconds) && value.refreshSeconds >= 5)) return false;
  if (value.chats !== undefined && !(Array.isArray(value.chats) && value.chats.every(item => record(item) && (item.kind === "project" || item.kind === "task")
    && typeof item.title === "string" && typeof item.href === "string" && item.href.startsWith("/") && typeof item.active === "boolean" && (item.at === null || typeof item.at === "string")))) return false;
  if (!Array.isArray(value.projects) || !value.projects.every(item => record(item) && [item.name, item.path, item.href, item.knowledgeHref].every(part => typeof part === "string"))) return false;
  if (!Array.isArray(value.crew) || !value.crew.every(item => record(item) && [item.id, item.title, item.state, item.label, item.tone, item.href].every(part => typeof part === "string")
    && (item.project === null || typeof item.project === "string") && (item.resultHref === null || typeof item.resultHref === "string")
    && (item.action === null || (record(item.action) && typeof item.action.label === "string" && typeof item.action.href === "string")))) return false;
  if (!(value.focus === null || (record(value.focus) && typeof value.focus.id === "string" && typeof value.focus.title === "string"
    && (value.focus.live === null || (record(value.focus.live) && typeof value.focus.live.room === "string"))))) return false;
  if (!(value.result === null || (record(value.result) && typeof value.result.runId === "number" && record(value.result.panel)))) return false;
  if (!(value.receipt === null || (record(value.receipt) && typeof value.receipt.request === "string" && typeof value.receipt.received === "boolean"))) return false;
  const chat = value.conversation;
  return chat === null || (record(chat) && typeof chat.sessionId === "number" && typeof chat.user === "string"
    && typeof chat.version === "string" && typeof chat.requestId === "string" && REQUEST.test(chat.requestId)
    && typeof chat.maxChars === "number" && chat.maxChars > 0
    && (chat.taskId === null || typeof chat.taskId === "string") && (chat.resultRunId === null || typeof chat.resultRunId === "number")
    && (chat.project === undefined || chat.project === null || typeof chat.project === "string")
    && (chat.pendingTurnId === null || typeof chat.pendingTurnId === "number")
    && Array.isArray(chat.messages) && chat.messages.every(isMessage)
    && (chat.older === undefined || chat.older === null || typeof chat.older === "string")
    && (chat.extras === undefined || (Array.isArray(chat.extras) && chat.extras.every(isThreadExtra)))
    && (chat.previous === undefined || chat.previous === null || (record(chat.previous) && Array.isArray(chat.previous.messages) && chat.previous.messages.every(isMessage)))
    && (chat.failure === undefined || chat.failure === null || typeof chat.failure === "string"));
}

function isMessage(item: unknown): boolean {
  return record(item) && typeof item.id === "number"
    && (item.role === "operator" || item.role === "assistant") && typeof item.text === "string" && Array.isArray(item.blocks)
    && typeof item.createdAt === "string" && (item.activity === null || typeof item.activity === "string")
    && Array.isArray(item.cards) && item.cards.every(card => record(card) && typeof card.id === "number" && typeof card.kind === "string"
      && typeof card.label === "string" && typeof card.state === "string" && Array.isArray(card.body) && Array.isArray(card.links) && typeof card.dismissable === "boolean");
}

export class WorkspaceAuthError extends Error {}

/** Said on every read of a page the app may show: this app runs page work itself (task-page-in-app.md §2). */
const APP_WORK = { [PAGE_WORK_HEADER]: String(PAGE_WORK_VERSION) };

export type WorkspaceRead = { kind: "changed"; workspace: BrowserWorkspace; etag: string | null }
  | { kind: "unchanged"; etag: string; revision?: string | null };

/** The page's own form token where an answer came compressed (server/csrf-mask.ts): `m`, a mask and the masked token. */
const OWN_TOKEN = /"csrf":"(m[0-9a-f]{128})"/;
const MASKED_TOKEN = /(?<![0-9A-Za-z])m([0-9a-f]{64})([0-9a-f]{64})(?![0-9A-Za-z])/g;
function unmaskHex(mask: string, masked: string): string {
  let out = "";
  for (let i = 0; i < 64; i += 2) out += (parseInt(mask.slice(i, i + 2), 16) ^ parseInt(masked.slice(i, i + 2), 16)).toString(16).padStart(2, "0");
  return out;
}
/**
 * A workspace answer's text with the session's form token restored wherever the server masked it: the page keys its
 * drafts by the token and compares markup to decide what to redraw, and a mask is fresh in every answer. Only masks of
 * the answer's own token (its top-level `csrf`, the first one in the text) are restored; anything else is left as sent.
 */
export function unmaskTokens(text: string): string {
  const own = OWN_TOKEN.exec(text)?.[1];
  if (own === undefined) return text;
  const token = unmaskHex(own.slice(1, 65), own.slice(65));
  return text.replace(MASKED_TOKEN, (found, mask: string, masked: string) => unmaskHex(mask, masked) === token ? token : found);
}
/** A workspace answer's JSON, its form token restored (unmaskTokens). */
export function parseWorkspaceText(text: string): unknown {
  return JSON.parse(unmaskTokens(text));
}

export async function readWorkspace(workspace: BrowserWorkspace, request: string | null, fetcher: typeof fetch = fetch,
  options: { etag?: string | null; force?: boolean } = {}): Promise<WorkspaceRead> {
  const url = new URL(localUrl(workspace.refreshUrl), window.location.origin);
  url.searchParams.set("format", "workspace");
  if (request) url.searchParams.set("request", request);
  else url.searchParams.delete("request");
  const etag = request || options.force ? null : options.etag;
  const response = await fetcher(url.pathname + url.search, { credentials: "same-origin", cache: "no-store", headers: { accept: "application/json", ...APP_WORK, ...(etag ? { "if-none-match": etag } : {}) }, signal: AbortSignal.timeout(12_000) });
  if (response.status === 401 || response.status === 403 || response.redirected) {
    clearPageDrafts();
    throw new WorkspaceAuthError("Sign in again to reconnect. Your chat draft stays in this tab.");
  }
  const rev = response.headers.get("x-toolroll-revision");
  if (response.status === 304) {
    if (!etag) throw new Error("The update was incomplete. Your current view is preserved.");
    return { kind: "unchanged", etag: response.headers.get("etag") ?? etag, ...(rev === null ? {} : { revision: rev }) };
  }
  if (!response.ok) throw new Error("Updates are unavailable. Your work is still saved.");
  const data: unknown = parseWorkspaceText(await response.text());
  if (!isWorkspace(data)) throw new Error("The update was incomplete. Your current view is preserved.");
  return { kind: "changed", workspace: data.liveRevision === undefined && rev !== null ? { ...data, liveRevision: rev } : data, etag: response.headers.get("etag") };
}

/** Exactly one POST. A lost response is resolved only through readWorkspace. */
export async function sendMessage(workspace: BrowserWorkspace, message: PendingMessage, fetcher: typeof fetch = fetch,
  /** The task composer's mode ("build", "plan" or "answer"); the server refuses it anywhere else. */
  mode: string | null = null): Promise<{ refused: boolean; message: string | null; queued?: boolean; session?: number }> {
  const chat = workspace.conversation;
  if (!chat) throw new WorkspaceAuthError("Reconnect to the conversation before sending.");
  const body = new URLSearchParams({ csrf: workspace.csrf, message: message.text, request: message.request, "request-session": String(chat.sessionId) });
  if (message.attachmentIds && message.attachmentIds.length > 0) body.set("attachmentIds", JSON.stringify(message.attachmentIds));
  if (mode !== null && chat.taskId) body.set("mode", mode);
  if (chat.taskId) body.set("task", chat.taskId);
  else if (chat.project) body.set("project", chat.project);
  if (chat.resultRunId !== null) body.set("result", String(chat.resultRunId));
  const response = await fetcher("/chat", { method: "POST", credentials: "same-origin", body, headers: keyed({ accept: "application/json" }), signal: AbortSignal.timeout(15_000) });
  if (response.status === 401 || response.status === 403 || response.redirected) {
    clearPageDrafts();
    throw new WorkspaceAuthError("Sign in again to reconnect. Your chat draft stays in this tab.");
  }
  // Easy-start C2: Toolroll restarted since this tab got its key.
  if (response.status === 409 && !response.headers.get("content-type")?.includes("application/json")) throw new WorkspaceAuthError("Toolroll restarted. Reconnect to send; your draft stays in this tab.");
  if (response.headers.get("content-type")?.includes("application/json")) {
    const data: unknown = await response.json();
    if (record(data) && data.ok === false) return { refused: true, message: typeof data.said === "string" ? data.said : "Message not sent. Your draft is saved." };
    // Saved in the lead queue (the lead is busy): this request is durably accepted; it runs when the lead is free.
    // The conversation that took it (a first send from a page that showed none starts one).
    const session = record(data) && data.ok === true && data.request === message.request && typeof data.session === "number" && Number.isSafeInteger(data.session) && data.session > 0
      ? { session: data.session } : {};
    if (record(data) && data.ok === true && data.queued === true && data.request === message.request) return { refused: false, message: null, queued: true, ...session };
    return { refused: false, message: null, ...session };
  }
  // A native 303 may have followed through to HTML. It is not a receipt.
  return { refused: false, message: null };
}

export type TakeBackClientResult =
  | { ok: true; restoredText: string; attachmentIds: string[]; attachments: ChatAttachment[] }
  | { ok: false; message: string };

/** Retract the newest operator message within its 60-second window and restore its text + attachments. */
export async function takeBackMessage(
  workspace: BrowserWorkspace,
  messageId: number,
  fetcher: typeof fetch = fetch,
): Promise<TakeBackClientResult> {
  const chat = workspace.conversation;
  if (!chat) return { ok: false, message: "Reconnect to the conversation first." };
  const payload: Record<string, unknown> = {
    csrf: workspace.csrf,
    messageId: String(messageId),
  };
  if (chat.taskId) payload.task = chat.taskId;
  else if (chat.project) payload.project = chat.project;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
  };
  if (workspace.csrf !== "") headers["x-csrf-token"] = workspace.csrf;
  try {
    const response = await fetcher("/chat/mate/take-back", {
      method: "POST",
      credentials: "same-origin",
      headers: keyed(headers),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(12_000),
    });
    const data: unknown = await response.json().catch(() => null);
    if (!response.ok || !record(data) || data.ok !== true) {
      const msg = record(data) && typeof data.said === "string"
        ? data.said
        : record(data) && typeof data.error === "string"
          ? data.error
          : "That message can no longer be taken back.";
      return { ok: false, message: msg };
    }
    const restoredText = typeof data.restoredText === "string" ? data.restoredText : "";
    const attachmentIds = Array.isArray(data.attachmentIds)
      ? data.attachmentIds.filter((one): one is string => typeof one === "string")
      : [];
    const attachments = Array.isArray(data.attachments)
      ? data.attachments.filter(validAttachment)
      : [];
    return { ok: true, restoredText, attachmentIds, attachments };
  } catch {
    return { ok: false, message: "Couldn't take that message back. Check your connection and try again." };
  }
}

/** Whether a message the server answered without refusing or queuing it has its receipt yet: a non-refusal is not a
 * receipt (a native redirect, an error page and a 202 all look alike). Asks `refresh` until the draft no longer holds
 * that request as pending (only the receipt clears it there), at most `tries` times. */
export async function awaitReceipt(pendingRequest: () => string | null, request: string, refresh: () => Promise<void>,
  tries = 15, wait: (ms: number) => Promise<void> = ms => new Promise(done => setTimeout(done, ms))): Promise<boolean> {
  for (let attempt = 0; attempt < tries; attempt++) {
    if (pendingRequest() !== request) return true;
    await wait(attempt === 0 ? 300 : 1000);
    await refresh();
  }
  return pendingRequest() !== request;
}

/** How long a followed link waits for its page before the browser loads it as a document instead (A1.5). */
export const PAGE_READ_MS = 8_000;

/**
 * Read another page as data for an in-place change (docs/plans/live-pages-and-home.md A1.4, A1.5): `navigate` for a
 * followed link or Back (it extends the session as the page's own document load would), `prefetch` for a read ahead
 * (never minted, never extends the session). The page, or null for anything that is not exactly one: a redirect (a
 * sign-in, a moved page), an error or refusal, a 204, an answer that is not a complete workspace, more than
 * PAGE_READ_MS, a network error, or `signal` aborted (a later click). Null means "load it as a document".
 */
export async function readPage(href: string, purpose: "navigate" | "prefetch", fetcher: typeof fetch = fetch, signal?: AbortSignal): Promise<BrowserWorkspace | null> {
  let url: URL;
  try { url = new URL(localUrl(href), window.location.origin); } catch { return null; }
  if (url.origin !== window.location.origin) return null;
  url.hash = "";
  url.searchParams.set("format", "workspace");
  url.searchParams.delete("request");
  const stop = new AbortController();
  const abort = () => stop.abort();
  const timer = setTimeout(abort, PAGE_READ_MS);
  if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, { once: true });
  try {
    const response = await fetcher(url.pathname + url.search, { credentials: "same-origin", cache: "no-store", redirect: "manual", signal: stop.signal,
      headers: { accept: "application/json", "x-toolroll-read": purpose, ...APP_WORK } });
    if (response.status === 401) clearPageDrafts();
    if (response.status !== 200 || response.redirected || response.type === "opaqueredirect") return null;
    if (!(response.headers.get("content-type") ?? "").includes("application/json")) return null;
    const rev = response.headers.get("x-toolroll-revision");
    const data: unknown = parseWorkspaceText(await response.text());
    if (!isWorkspace(data)) return null;
    return data.liveRevision === undefined && rev !== null ? { ...data, liveRevision: rev } : data;
  } catch { return null; }
  finally { clearTimeout(timer); signal?.removeEventListener("abort", abort); }
}

/** Home's ask box keeps its words in this tab while the person moves between pages (A1.3), bound to this sign-in (a
 * digest of its form token) and the project it asks about; sent or emptied, it is gone. */
const ASK_PREFIX = "standing-orders:home-ask:";
export function draftSession(csrf: string): string {
  let hash = 2166136261;
  for (let i = 0; i < csrf.length; i++) hash = Math.imul(hash ^ csrf.charCodeAt(i), 16777619) >>> 0;
  return csrf ? hash.toString(16) : "";
}
function askKey(csrf: string, project: string | null): string {
  return `${ASK_PREFIX}${draftSession(csrf)}:${encodeURIComponent(project ?? "")}`;
}
export function askDraft(csrf: string, project: string | null, storage: DraftStorage | null = sessionStore(), now = Date.now()): string {
  try {
    const saved: unknown = JSON.parse(storage?.getItem(askKey(csrf, project)) ?? "null");
    return record(saved) && typeof saved.text === "string" && typeof saved.at === "number" && saved.at > now - DRAFT_TTL && saved.at <= now ? saved.text : "";
  } catch { return ""; }
}
export function keepAskDraft(csrf: string, project: string | null, text: string, storage: DraftStorage | null = sessionStore(), now = Date.now()): void {
  try {
    if (csrf === "") return;
    if (text === "") storage?.removeItem(askKey(csrf, project));
    else storage?.setItem(askKey(csrf, project), JSON.stringify({ text, at: now }));
  } catch { /* the words stay on this page only */ }
}
function sessionStore(): DraftStorage | null {
  try { return window.sessionStorage; } catch { return null; }
}
