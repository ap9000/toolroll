/**
 * The Needs-you tray (unified/chat-v2.md §2, slice V2-B1): one projection of the one Needs-you engine.
 *
 * Home, Work's Needs-you view, the deck and this tray all count the same things: `trayOf` takes the deck the console
 * already built for this person (`buildDecideDeck` over `workIndexPage("needs-you")` + HomeAsks, fail-closed rules
 * attached per card) and adds the chat-native asks the deck does not list: the lead's open questions (`lead_ask`), the
 * lead's proposals waiting on a yes (`lead_proposal`), and a helper's open question (`subagent_question`). Each item
 * says where it opens and where its answer goes; nothing here acts, and nothing here widens: an item is an approval, a
 * question or something to open, and only a question may be saved for later (`tray_draft`). Approvals are never saved
 * and never batched: each is answered on its own route, under that route's step-up (chat-v2.md M3, A3).
 *
 * Asks a runtime holds (a terminal waiting on a person, a shared-browser takeover, a Mac permission) join in V2-G/H.
 */
import { hiddenText, HIDDEN_QUESTION } from "../helper-question.js";
import { admitsHistory, personalHistory } from "../principal.js";
import type { DecideCard, DecideDeckRead } from "../decide-deck-types.js";
import { projectAccessAllows, type ProjectAccess } from "../project-access.js";
import { LEAD_ASK_OTHER, type Store } from "../store.js";

/** What answering it takes: an approval goes through its own door, one at a time; a question has options; the rest opens. */
type TrayAuthority = "approval" | "question" | "open";

type TrayItem = {
  /** The need id, stable across reads: `card:<deck card id>`, `ask:<turn>`, `proposal:<id>`, `helper:<question id>`. */
  id: string;
  authority: TrayAuthority;
  title: string;
  line: string | null;
  project: string | null;
  at: string | null;
  /** Where it opens. */
  href: string;
  /** Where its answer goes (an existing route), or null when it only opens. */
  route: string | null;
  options: string[];
  /** Whether "Save & next" may keep an answer for it: questions only, and only ones the fail-closed rules allow. */
  saveable: boolean;
  /** The thread it belongs to, for chat-native asks. */
  threadKey: string | null;
  /** The lead that asks, when one is named. */
  lead: string | null;
  /** The deck's card, with its fail-closed policy, when the item is one. */
  card: DecideCard | null;
  /** A saved answer, when one is. */
  draft: { payload: TrayAnswer; updatedAt: string; expiresAt: string } | null;
};

/** What "Save & next" may keep: one of the question's options, or the person's own words. Nothing else fits. */
type TrayAnswer = { option: number | null; text: string | null };

function parseTrayAnswer(value: unknown): TrayAnswer | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  // The saved form carries both fields, one of them null; a sent form carries the one it means.
  const keys = Object.keys(value as Row).filter(key => (value as Row)[key] !== null);
  const option = (value as Row)["option"], text = (value as Row)["text"];
  if (keys.length === 1 && keys[0] === "option" && typeof option === "number" && Number.isInteger(option) && option >= 0 && option < 50) return { option, text: null };
  if (keys.length === 1 && keys[0] === "text" && typeof text === "string" && text.trim() !== "" && text.length <= 4_000) return { option: null, text: text.trim() };
  return null;
}

export type Tray = {
  version: 1;
  generatedAt: string;
  project: string | null;
  threadKey: string | null;
  items: TrayItem[];
  counts: {
    /** The deck's own Needs-you count: Home's figure. */
    needsYou: number;
    /** Chat-native asks added here. */
    chat: number;
    approvals: number;
    questions: number;
    total: number;
  };
  /** Saved answers whose need is gone; the client removes them. */
  staleDrafts: string[];
};

/** The viewer as the deck sees them: their account access, the admission list (`repos`, null for every project), whether
 * unscoped items are theirs to see, and the console's own visibility (a project it does not manage is invisible). */
export type TrayViewer = { name: string; role: "approver" | "viewer"; access: ProjectAccess; repos: readonly string[] | null; includeUnscoped: boolean; visible: (repo: string | null) => boolean };

type ChatScope = { project: string | null; threadKey: string | null; history: string | null };

/** Whether a project is in this viewer’s view, as the deck filters its rows. */
function inView(viewer: TrayViewer, project: string | null): boolean {
  if (project === null) return viewer.includeUnscoped;
  return viewer.visible(project) && (viewer.repos === null || viewer.repos.includes(project)) && projectAccessAllows(viewer.access, project);
}

type Row = Record<string, unknown>;
const text = (value: unknown): string => (value === null || value === undefined ? "" : String(value));

/** The tray's draft TTL: a saved answer that is a day old is dropped on read, so stale words never flush. */
const TRAY_DRAFT_TTL_MS = 86_400_000;

function optionsOf(value: unknown): string[] {
  try {
    const parsed: unknown = JSON.parse(text(value));
    return Array.isArray(parsed) ? parsed.map(one => typeof one === "string" ? one : typeof one === "object" && one !== null && typeof (one as Row)["label"] === "string" ? String((one as Row)["label"]) : text(one)) : [];
  } catch { return []; }
}

/** A deck card's authority: approvals and anything needing a password or passkey go through their door alone. */
function cardAuthority(card: DecideCard): TrayAuthority {
  const choices = [card.mainChoice, card.upChoice, ...card.otherChoices].filter((one): one is NonNullable<typeof one> => one !== null);
  if (card.kind === "plan" || card.kind === "release" || card.requiresAuth !== "none" || choices.some(one => one.requiresAuth !== "none")) return "approval";
  if (card.kind === "result" && choices.some(one => one.actKind === "accept-result")) return "approval";
  if (card.kind === "question") return "question";
  return "open";
}

function fromCard(card: DecideCard): TrayItem {
  const authority = cardAuthority(card);
  const choices = [card.mainChoice, ...card.otherChoices].filter((one): one is NonNullable<typeof one> => one !== null);
  return {
    id: `card:${card.id}`, authority, title: card.title, line: card.summary, project: card.repo, at: card.at, href: card.href,
    route: authority === "question" ? card.mainChoice?.endpoint ?? null : null,
    options: authority === "question" ? choices.map(one => one.label) : [],
    // The deck's fail-closed rules decide: a blocked question (already answered, unanswered required question…) is not saved either.
    saveable: authority === "question" && card.swipeAllowed && !card.alreadyAnswered,
    threadKey: null, lead: null, card, draft: null,
  };
}

/** The storage key of a lead thread: `team:` when a shared thread owns it, else `lead:`. */
function threadKeyOf(store: Store, leadThread: number): string {
  const team = store.handle.prepare("SELECT id FROM team_conversation WHERE thread = ?").get(leadThread);
  return team === undefined ? `lead:${leadThread}` : `team:${text(team["id"])}`;
}

/** A personal lead thread's project: its project scope, or its task's repo; null for the central thread. */
function threadProjectOf(store: Store, thread: Row): string | null {
  const kind = text(thread["scope_kind"]);
  if (kind === "project") return text(thread["scope_key"]);
  if (kind === "task") {
    const ref = store.handle.prepare("SELECT repo FROM task_ref WHERE backend = 'built-in' AND external_id = ?").get(text(thread["scope_key"]));
    return ref === undefined || ref["repo"] === null ? null : text(ref["repo"]);
  }
  return null;
}

/** The lead's open questions to this person, in their own threads (a shared thread's are answered in that thread). */
function leadAskItems(store: Store, viewer: TrayViewer, now: Date, scope: ChatScope): TrayItem[] {
  if (viewer.role !== "approver") return [];
  const rows = store.handle.prepare(`SELECT la.turn, la.thread, lt.ceiling_digest, lt.scope_kind, lt.scope_key, lt.closed_at FROM lead_ask la
      JOIN mate_turn mt ON mt.id = la.turn JOIN lead_thread lt ON lt.id = la.thread
      WHERE mt.approver = ? AND NOT EXISTS (SELECT 1 FROM team_conversation tc WHERE tc.thread = la.thread)
      AND NOT EXISTS (SELECT 1 FROM decision_anchor da WHERE da.kind = 'lead_ask' AND da.ref = CAST(la.turn AS TEXT) AND da.dismissed_at IS NOT NULL)
      ORDER BY la.created_at, la.turn`).all(viewer.name) as Row[];
  const items: TrayItem[] = [];
  for (const row of rows) {
    const turn = Number(row["turn"]);
    const found = store.leadAskState(turn, now);
    if (found.state !== "open") continue;
    const project = threadProjectOf(store, row);
    if (!scope.history || !admitsHistory(scope.history, row["ceiling_digest"]) || !inView(viewer, project)) continue;
    if (scope.project !== null && project !== scope.project) continue;
    const threadKey = threadKeyOf(store, Number(row["thread"]));
    if (scope.threadKey !== null && threadKey !== scope.threadKey) continue;
    const href = text(row["scope_kind"]) === "task" ? `/t/${encodeURIComponent(text(row["scope_key"]))}?chat=1` : text(row["scope_kind"]) === "project" ? `/chat?project=${encodeURIComponent(text(row["scope_key"]))}` : "/chat";
    items.push({
      id: `ask:${turn}`, authority: "question", title: found.ask.question, line: null, project, at: found.ask.createdAt, href,
      route: `/engine/chat/ask/${turn}/answer`, options: [...found.ask.options, LEAD_ASK_OTHER], saveable: true, threadKey, lead: null, card: null, draft: null,
    });
  }
  return items;
}

/** The lead's proposals waiting on this person's yes: approvals, through their own door. */
function proposalItems(store: Store, viewer: TrayViewer, now: Date, scope: ChatScope): TrayItem[] {
  if (viewer.role !== "approver") return [];
  const rows = store.handle.prepare(`SELECT p.id, p.kind, p.payload_json, p.created_at, p.thread, lt.ceiling_digest, lt.scope_kind, lt.scope_key FROM lead_proposal p
      JOIN lead_thread lt ON lt.id = p.thread WHERE p.state = 'pending' AND lt.approver = ? AND lt.closed_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM team_conversation tc WHERE tc.thread = p.thread) ORDER BY p.created_at, p.id`).all(viewer.name) as Row[];
  void now;
  const items: TrayItem[] = [];
  for (const row of rows) {
    let payload: Row = {};
    try { const parsed: unknown = JSON.parse(text(row["payload_json"])); if (typeof parsed === "object" && parsed !== null) payload = parsed as Row; } catch { /* an unreadable payload names nothing */ }
    const project = typeof payload["repo"] === "string" ? payload["repo"] : threadProjectOf(store, row);
    if (!scope.history || !admitsHistory(scope.history, row["ceiling_digest"]) || !inView(viewer, project)) continue;
    if (scope.project !== null && project !== scope.project) continue;
    const threadKey = threadKeyOf(store, Number(row["thread"]));
    if (scope.threadKey !== null && threadKey !== scope.threadKey) continue;
    const title = typeof payload["title"] === "string" ? payload["title"] : typeof payload["goal"] === "string" ? payload["goal"] : `A ${text(row["kind"])} the lead proposed`;
    items.push({
      id: `proposal:${Number(row["id"])}`, authority: "approval", title, line: "The lead proposed this; confirm it in the thread.", project, at: text(row["created_at"]),
      href: text(row["scope_kind"]) === "task" ? `/t/${encodeURIComponent(text(row["scope_key"]))}?chat=1` : "/chat",
      route: null, options: [], saveable: false, threadKey, lead: null, card: null, draft: null,
    });
  }
  return items;
}

/** A helper's open question asked of this person (answered on its own Settings route). */
function helperQuestionItems(store: Store, viewer: TrayViewer, scope: ChatScope): TrayItem[] {
  if (viewer.role !== "approver" || scope.threadKey !== null || !viewer.includeUnscoped) return [];
  const rows = store.handle.prepare("SELECT id, question, options_json, created_at, tool_call FROM subagent_question WHERE state = 'open' AND asked_of = ? AND suggestion IS NULL ORDER BY created_at, id").all(viewer.name) as Row[];
  return rows.map((row): TrayItem => {
    const linked = row["tool_call"] !== null;
    const ask = linked ? store.subagentQuestion(Number(row["id"])) : null;
    const title = linked ? ask?.question ?? HIDDEN_QUESTION : text(row["question"]);
    const options = linked ? ask?.options.map(one => one.label) ?? [] : optionsOf(row["options_json"]);
    const hidden = hiddenText(title, options);
    return {
      id: `helper:${Number(row["id"])}`, authority: hidden ? "open" : "question", title: hidden ? HIDDEN_QUESTION : title,
      line: hidden ? null : "A helper is waiting on your answer.", project: null, at: text(row["created_at"]),
      href: "/settings/lead/subagents", route: hidden ? null : `/settings/lead/subagents/questions/${Number(row["id"])}/answer`,
      options: hidden ? [] : options, saveable: !hidden, threadKey: null, lead: null, card: null, draft: null,
    };
  }).filter(() => scope.project === null);
}

/** One person's tray: the deck's items as the deck decided them, plus the chat-native asks, with saved answers attached. */
export function trayOf(input: { store: Store; now: Date; viewer: TrayViewer; deck: Pick<DecideDeckRead, "cards" | "needsYouCount">; project: string | null; threadKey?: string | null }): Tray {
  const { store, now, viewer, deck, project } = input;
  const account = store.accountOf(viewer.name);
  const repos = (viewer.repos ?? account?.projects ?? []).filter(repo => inView(viewer, repo));
  const history = account?.revokedAt === null ? personalHistory(account.generation, viewer.includeUnscoped && account.projects === null ? null : repos) : null;
  const scope = { project, threadKey: input.threadKey ?? null, history };
  const cards = scope.threadKey === null ? deck.cards.filter(card => card.source === "needs-you").map(fromCard) : [];
  const chat = [...leadAskItems(store, viewer, now, scope), ...proposalItems(store, viewer, now, scope), ...helperQuestionItems(store, viewer, scope)];
  const items = [...cards, ...chat];
  const drafts = store.handle.prepare("SELECT need_id, payload_json, updated_at, expires_at FROM tray_draft WHERE account = ?").all(viewer.name) as Row[];
  const staleDrafts: string[] = [];
  const byId = new Map(items.map(one => [one.id, one] as const));
  for (const draft of drafts) {
    const item = byId.get(text(draft["need_id"]));
    if (!item && !viewer.includeUnscoped) continue;
    if (item === undefined || !item.saveable || text(draft["expires_at"]) <= now.toISOString()) { staleDrafts.push(text(draft["need_id"])); continue; }
    let payload: TrayAnswer | null = null;
    try { payload = parseTrayAnswer(JSON.parse(text(draft["payload_json"]))); } catch { payload = null; }
    if (payload === null || (payload.option !== null && payload.option >= item.options.length)) { staleDrafts.push(text(draft["need_id"])); continue; }
    item.draft = { payload, updatedAt: text(draft["updated_at"]), expiresAt: text(draft["expires_at"]) };
  }
  const approvals = items.filter(one => one.authority === "approval").length, questions = items.filter(one => one.authority === "question").length;
  return {
    version: 1, generatedAt: now.toISOString(), project, threadKey: scope.threadKey, items,
    counts: { needsYou: deck.needsYouCount, chat: chat.length, approvals, questions, total: items.length },
    staleDrafts,
  };
}

/** Saves an answer for later: questions only, never an approval, never a need that is not this person's now. */
export function saveTrayDraft(store: Store, tray: Tray, account: string, needId: string, payload: unknown, now: Date): { ok: true } | { ok: false; status: 404 | 409 | 400; said: string } {
  const item = tray.items.find(one => one.id === needId);
  if (item === undefined) return { ok: false, status: 404, said: "That item is no longer waiting on you." };
  if (item.authority === "approval") return { ok: false, status: 409, said: "Approvals are answered one at a time, each with its own confirmation; they can't be saved for later." };
  if (!item.saveable) return { ok: false, status: 409, said: "This item can't be saved for later. Open it to answer." };
  const answer = parseTrayAnswer(payload);
  if (answer === null || (answer.option !== null && answer.option >= item.options.length)) return { ok: false, status: 400, said: "Save one of the question's options or your own words, nothing else." };
  const words = JSON.stringify(answer);
  store.handle.prepare(`INSERT INTO tray_draft (account, need_id, payload_json, terms_digest, updated_at, expires_at) VALUES (?, ?, ?, NULL, ?, ?)
    ON CONFLICT(account, need_id) DO UPDATE SET payload_json = excluded.payload_json, updated_at = excluded.updated_at, expires_at = excluded.expires_at`)
    .run(account, needId, words, now.toISOString(), new Date(now.getTime() + TRAY_DRAFT_TTL_MS).toISOString());
  return { ok: true };
}

export function removeTrayDraft(store: Store, account: string, needId: string): boolean {
  return Number(store.handle.prepare("DELETE FROM tray_draft WHERE account = ? AND need_id = ?").run(account, needId).changes) === 1;
}
