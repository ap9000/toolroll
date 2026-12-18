/**
 * The Chat v2 thread window over HTTP (chat-v2.md V2-A2):
 *   GET  /engine/chat/thread/<key>[?limit=&before=|after=]   one page of the thread (chatThread), oldest first
 *   POST /engine/chat/thread/<key>/read   { key, at }        where this person has read to (thread_read), their own mark
 *
 * The key is the thread's own (`lead:<id>`, `team:<id>`, `direct:<id>`) or the person's alias (`task:<id>`, `project:<repo>`),
 * URL-encoded in the path. Admission is the timeline's (src/chat-v2/timeline.ts admitThread: the store's own records,
 * proved before and after the read, the installation's managed projects as the enrolled list); the route policy admits
 * signed-in cookie and bearer callers and nothing more, as the deck does. Messages come back with the blocks the
 * console renders (chat-projection.ts leadBrowserMessages, the same code the page's own HTML uses), the lead's cards as
 * GET /engine/chat sends them, and their files. Reading writes nothing; the read mark is the one write, the person's own.
 */
import type { BrowserThreadExtra } from "../browser-workspace.js";
import { admitThread, readTimeline, type AdmissionFacts, type TimelineItem } from "../chat-v2/timeline.js";
import { comparePositions, encodeCursor, parseMessageKey, parseThreadKey, type TimelinePosition } from "../chat-v2/keys.js";
import { checkEngineResponse, type ChatThread, type ChatThreadItem } from "../contracts/engine-api.js";
import { projectLeadCard } from "../engine-chat.js";
import { leadNameOf } from "../lead-identity.js";
import { projectAccessAllows, type ProjectAccess } from "../project-access.js";
import type { LeadMessage, LeadProposal, Store } from "../store.js";
import { admitRemoteTerminalRequest, isRemoteTerminalRequest, sendTerminalConnectionRefusal } from "../terminal-connection.js";
import { decisionsFor, leadBrowserMessages } from "./chat-projection.js";
import type { HandlerContext } from "./handler-context.js";
import { handlersOf } from "./handler-registry.js";
import { jsonBodyOf, respond } from "./http.js";
import { rereadBrowser } from "./live.js";
import { requestContext } from "./request-context.js";
import type { ServerRuntime } from "./runtime.js";

const PAGE_DEFAULT = 20;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
type Row = Record<string, unknown>;
const text = (value: unknown): string => (value === null || value === undefined ? "" : String(value));

/** The key named in the path, decoded once; null when it is no thread key. */
function threadKeyFromPath(pathname: string): string | null {
  const raw = pathname.split("/")[4];
  if (raw === undefined) return null;
  let decoded: string;
  try { decoded = decodeURIComponent(raw); } catch { return null; }
  return parseThreadKey(decoded) === null ? null : decoded;
}

/** Where `account` has read to in `threadKey`, as the store keeps it. */
export function readMarkOf(store: Store, threadKey: string, account: string): { key: string; at: string } | null {
  const row = store.handle.prepare("SELECT last_read_key, last_read_at FROM thread_read WHERE thread_key = ? AND account = ?").get(threadKey, account);
  return row === undefined ? null : { key: text(row["last_read_key"]), at: text(row["last_read_at"]) };
}

/** The project a proposal belongs to: the repo it names, or its task's project; null when it names neither. */
function proposalProjectOf(store: Store, proposal: LeadProposal): string | null {
  if (typeof proposal.payload["repo"] === "string") return proposal.payload["repo"];
  const task = proposal.payload["task"];
  if (typeof task !== "string") return null;
  return store.lookupRef(task)?.repo ?? null;
}

/** The items as the wire sends them: lead messages gain the console's blocks, the lead's cards and their files. A card
 * is one of the lead's offered proposals (never a drafting one) for the very turn of the message, within `access`. */
function enrichItems(store: Store, items: readonly TimelineItem[], leadThreads: readonly number[], access: ProjectAccess, visible: (repo: string | null) => boolean): ChatThreadItem[] {
  const ids = items.flatMap(one => one.kind === "message" && one.key.startsWith("lm:") ? [Number(one.key.slice(3))] : []);
  const blocksOf = new Map<number, ChatThreadItem extends { kind: "message"; blocks: infer B } ? B : never>();
  const attachmentsOf = new Map<number, { id: string; filename: string; mime: string; bytes: number }[]>();
  const cardsOf = new Map<number, ReturnType<typeof projectLeadCard>[]>();
  if (ids.length > 0) {
    const marks = ids.map(() => "?").join(",");
    const rows = store.handle.prepare(`SELECT id, thread, turn, role, text, activity, created_at, pending FROM lead_message WHERE id IN (${marks}) ORDER BY id`).all(...ids) as Row[];
    const messages: LeadMessage[] = rows.map(row => ({ id: Number(row["id"]), thread: Number(row["thread"]), turn: row["turn"] === null ? null : Number(row["turn"]), role: text(row["role"]) === "assistant" ? "assistant" : "operator",
      text: text(row["text"]), activity: row["activity"] === null ? null : text(row["activity"]), createdAt: text(row["created_at"]), ...(Number(row["pending"]) === 1 ? { pending: true as const } : {}) }));
    // The same renderer as the page: paragraphs and code for the lead, a steer comment or paragraph for a person.
    for (const rendered of leadBrowserMessages({ messages, proposals: [], decisions: new Map(), pending: null, ask: null, staleAsk: null, asks: new Map(), queue: new Map() }, null)) {
      blocksOf.set(rendered.id, rendered.blocks.filter(block => block.kind === "paragraph" || block.kind === "list" || block.kind === "code" || block.kind === "steer") as never);
    }
    for (const row of store.handle.prepare(`SELECT id, filename, mime, bytes, message FROM chat_attachment WHERE state = 'attached' AND message IN (${marks}) ORDER BY rowid`).all(...ids) as Row[]) {
      const list = attachmentsOf.get(Number(row["message"])) ?? [];
      list.push({ id: text(row["id"]), filename: text(row["filename"]), mime: text(row["mime"]), bytes: Number(row["bytes"]) });
      attachmentsOf.set(Number(row["message"]), list);
    }
    const turns = new Set(messages.flatMap(one => one.role === "assistant" && one.turn !== null ? [one.turn] : []));
    const proposals: LeadProposal[] = leadThreads.flatMap(thread => store.listLeadProposals(thread, ["pending", "confirming", "confirmed", "refused", "dismissed", "expired"]))
      .filter(one => turns.has(one.turn))
      .filter(one => { const repo = proposalProjectOf(store, one); return repo === null ? access === null : visible(repo) && projectAccessAllows(access, repo); });
    if (proposals.length > 0) {
      const decisions = decisionsFor(store, proposals);
      const byTurn = new Map<number, LeadProposal[]>();
      for (const one of proposals) byTurn.set(one.turn, [...(byTurn.get(one.turn) ?? []), one]);
      for (const message of messages) {
        if (message.role !== "assistant" || message.turn === null) continue;
        const own = byTurn.get(message.turn) ?? [];
        if (own.length > 0) cardsOf.set(message.id, own.map(one => projectLeadCard(one, true, typeof one.payload["decision"] === "number" ? decisions.get(one.payload["decision"]) ?? null : null)));
      }
    }
  }
  return items.map(item => {
    if (item.kind !== "message") return wireExtraOf(item);
    const id = item.key.startsWith("lm:") ? Number(item.key.slice(3)) : null;
    const blocks = id === null ? null : blocksOf.get(id) ?? null;
    return { ...item, blocks: blocks ?? [{ kind: "paragraph", lines: [[{ kind: "text", text: item.text }]] }], cards: id === null ? [] : cardsOf.get(id) ?? [], attachments: id === null ? [] : attachmentsOf.get(id) ?? [] };
  });
}

/** Project one non-message timeline item (aside, pin, decision) into the wire shape shared by HTTP and SSR. */
function wireExtraOf(item: Exclude<TimelineItem, { kind: "message" }>): BrowserThreadExtra {
  if (item.kind === "decision") {
    const { ref, ...rest } = item;
    return { ...rest, refId: ref, options: [...item.options], href: decisionHref(item) };
  }
  return item;
}

function extraPositionOf(extra: BrowserThreadExtra): TimelinePosition | null {
  if (extra.kind === "decision") {
    return { ts: extra.at, rank: 4, seq: extra.anchorId, key: extra.key };
  }
  const parsed = parseMessageKey(extra.key);
  if (extra.kind === "aside" && parsed?.kind === "aside") {
    return { ts: extra.at, rank: 2, seq: parsed.id, key: extra.key };
  }
  if (extra.kind === "pin" && parsed?.kind === "pin") {
    return { ts: extra.at, rank: 3, seq: parsed.id, key: extra.key };
  }
  return null;
}

/**
 * The newest page's `older` cursor and non-message `extras` (asides, pins, decisions) for SSR `/chat` and live
 * `chat-message` deltas, read through the exact same `readTimeline` admission and per-item project-access filter
 * as `GET /engine/chat/thread/<key>`. Fails closed to `{ older: null, extras: [] }` when not admitted.
 *
 * When `displayedMessages` is provided, verifies that no visible message in the timeline window precedes the oldest
 * displayed message without being shown; if one does, anchors `older` to the oldest displayed message and defers
 * strictly earlier extras so "Show earlier" fetches them without a gap.
 */
export function threadWindowExtras(
  store: Store,
  viewer: { name: string; generation: number },
  threadKey: string,
  facts: AdmissionFacts,
  limit = PAGE_DEFAULT,
  displayedMessages?: readonly { id: number; createdAt: string }[],
): { older: string | null; extras: BrowserThreadExtra[] } {
  const read = readTimeline(store, viewer, threadKey, { limit, ...facts });
  if (!read.ok) return { older: null, extras: [] };
  const extras: BrowserThreadExtra[] = [];
  for (const item of read.window.items) {
    if (item.kind !== "message") extras.push(wireExtraOf(item));
  }
  if (displayedMessages === undefined || displayedMessages.length === 0) {
    return { older: read.window.older, extras };
  }
  const displayedKeys = new Set(displayedMessages.map(one => `lm:${one.id}`));
  let oldestDisplayed: TimelinePosition = {
    ts: displayedMessages[0]!.createdAt,
    rank: 0,
    seq: displayedMessages[0]!.id,
    key: `lm:${displayedMessages[0]!.id}`,
  };
  for (let i = 1; i < displayedMessages.length; i++) {
    const one = displayedMessages[i]!;
    const pos: TimelinePosition = { ts: one.createdAt, rank: 0, seq: one.id, key: `lm:${one.id}` };
    if (comparePositions(pos, oldestDisplayed) < 0) oldestDisplayed = pos;
  }
  const hasUndisplayedEarlierMessage = read.window.items.some(item => {
    if (item.kind !== "message" || displayedKeys.has(item.key)) return false;
    const parsed = parseMessageKey(item.key);
    if (parsed?.kind !== "lm") return false;
    return comparePositions({ ts: item.at, rank: 0, seq: parsed.id, key: item.key }, oldestDisplayed) < 0;
  });
  if (!hasUndisplayedEarlierMessage) {
    return { older: read.window.older, extras };
  }
  const keptExtras = extras.filter(extra => {
    const pos = extraPositionOf(extra);
    return pos === null || comparePositions(pos, oldestDisplayed) >= 0;
  });
  return { older: encodeCursor(oldestDisplayed), extras: keptExtras };
}

/** Where a decision item opens: its own route, never an answer from here. */
function decisionHref(item: Extract<TimelineItem, { kind: "decision" }>): string | null {
  switch (item.decisionKind) {
    case "decision": return `/d/${encodeURIComponent(item.ref)}`;
    case "proposal": return null;
    case "lead_ask": return null;
    case "acp_request": return null;
  }
}

export function createChatThreadHandlers(runtime: ServerRuntime) {
  const { store } = runtime;
  const refusal = (ctx: HandlerContext, status: number, error: string): void => respond(ctx.response, status, "application/json", JSON.stringify({ error }));

  /** Admission facts for this caller: the managed projects, and a project-limited token's projects as its limit. */
  const factsOf = (ctx: HandlerContext): AdmissionFacts => ({ enrolled: runtime.managedRepos(), limitedTo: ctx.who.via === "bearer" ? ctx.who.principal?.projects ?? null : null });

  /** The caller as they stand now (the deck's own proof), or null after the refusal was sent. */
  function prove(ctx: HandlerContext): { name: string; generation: number } | null {
    const { who, request } = ctx;
    if (who.via === "cookie") {
      const current = rereadBrowser(runtime, request, who);
      if (current === null) { refusal(ctx, 403, "session"); return null; }
      return { name: current.name, generation: current.session.generation };
    }
    const account = store.accountOf(who.name);
    const expectedRole = who.principal?.scope === "read" ? "viewer" : account?.role;
    if (account === null || account.revokedAt !== null || account.generation !== who.generation || expectedRole !== who.role) { refusal(ctx, 403, "session"); return null; }
    if (who.principal !== undefined && isRemoteTerminalRequest(request)) {
      const admitted = admitRemoteTerminalRequest(request, store, who.principal, runtime.clock);
      if (!admitted.ok) { sendTerminalConnectionRefusal(request, ctx.response, admitted.status, admitted.error); return null; }
    }
    return { name: who.name, generation: who.generation };
  }

  async function chatThread(ctx: HandlerContext): Promise<void> {
    const { url } = ctx;
    const viewer = prove(ctx);
    if (viewer === null) return;
    const key = threadKeyFromPath(url.pathname);
    if (key === null) return refusal(ctx, 404, "thread");
    const params = url.searchParams;
    if ([...params.keys()].some(one => !["limit", "before", "after"].includes(one)) || ["limit", "before", "after"].some(one => params.getAll(one).length > 1)) return refusal(ctx, 400, "request");
    const limitText = params.get("limit");
    const limit = limitText === null ? PAGE_DEFAULT : /^[1-9]\d{0,2}$/.test(limitText) ? Number(limitText) : NaN;
    if (Number.isNaN(limit)) return refusal(ctx, 400, "request");
    const facts = factsOf(ctx);
    const read = readTimeline(store, viewer, key, { limit, before: params.get("before"), after: params.get("after"), ...facts });
    if (!read.ok) return refusal(ctx, read.reason === "not-admitted" ? 404 : 400, read.reason === "not-admitted" ? "thread" : "request");
    const admission = admitThread(store, viewer, parseThreadKey(key)!, facts);
    if (admission === null) return refusal(ctx, 404, "thread");
    // The viewer's access for what a message carries: their account's, already narrowed by a project-limited token's.
    const access = admission.access;
    const body: ChatThread = {
      version: 1, thread: read.window.thread, threads: [...read.window.threads], role: read.window.role, leadName: admission.leadName || leadNameOf(store, viewer.name),
      items: enrichItems(store, read.window.items, admission.threads.flatMap(one => one.leadThread === null ? [] : [one.leadThread]), access, runtime.visible),
      older: read.window.older, newer: read.window.newer,
      readMark: readMarkOf(store, read.window.threads[0] ?? key, viewer.name),
    };
    const reqFacts = requestContext.getStore();
    respond(ctx.response, 200, "application/json", JSON.stringify(checkEngineResponse("chatThread", body)),
      reqFacts === undefined ? undefined : { accept: reqFacts.acceptEncoding, csrf: reqFacts.csrf });
  }

  /** The person's own read mark: the key and position of the newest item they saw, kept only when it moves forward. */
  async function chatThreadRead(ctx: HandlerContext): Promise<void> {
    const viewer = prove(ctx);
    if (viewer === null) return;
    const key = threadKeyFromPath(ctx.url.pathname);
    if (key === null) return refusal(ctx, 404, "thread");
    const raw = jsonBodyOf(ctx.posted);
    if (raw === null || !raw.ok) return refusal(ctx, 400, "request");
    const { key: itemKey, at } = raw.data;
    const keys = Object.keys(raw.data).sort().join(",");
    if (keys !== "at,key" || typeof itemKey !== "string" || (parseMessageKey(itemKey) === null && !/^anchor:\d{1,15}$/.test(itemKey)) || typeof at !== "string" || !ISO.test(at)) return refusal(ctx, 400, "request");
    const facts = factsOf(ctx);
    const admission = admitThread(store, viewer, parseThreadKey(key)!, facts);
    if (admission === null) return refusal(ctx, 404, "thread");
    const storageKey = admission.threads[0]?.key ?? key;
    const now = ctx.now.toISOString();
    store.transact(() => {
      // Checked and written together: admitted above, re-proved here, and a mark only ever moves forward.
      if (admitThread(store, viewer, parseThreadKey(key)!, facts) === null) return;
      store.handle.prepare(`INSERT INTO thread_read (thread_key, account, last_read_key, last_read_at, updated_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(thread_key, account) DO UPDATE SET last_read_key = excluded.last_read_key, last_read_at = excluded.last_read_at, updated_at = excluded.updated_at
        WHERE excluded.last_read_at >= thread_read.last_read_at`).run(storageKey, viewer.name, itemKey, at, now);
    });
    respond(ctx.response, 200, "application/json", JSON.stringify({ ok: true, readMark: readMarkOf(store, storageKey, viewer.name) }));
  }

  return { registrations: handlersOf("chat", { "engine.chat.thread": chatThread, "engine.chat.thread-read": chatThreadRead }) };
}
