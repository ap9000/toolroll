/**
 * The Chat v2 timeline (unified/chat-v2.md §2, slice V2-A1): one thread, many senders, one read model.
 *
 * Storage stays where it is. Personal lead threads and shared threads keep their rows in lead_message, which
 * team_message extends (LEFT JOIN, never UNION: team_message.message references lead_message.id, so a shared thread's
 * message is one row, named once). Direct chats keep direct_chat_turn, whose one row is two items: the person's
 * `dct:<id>:u` at created_at and the agent's `dct:<id>:a` at finished_at (or created_at while it runs). Asides, pins and
 * decision anchors come from the v226 tables, keyed by the thread's storage key.
 *
 * Keys. A thread's storage key is `lead:<lead_thread.id>` for every personal thread whatever its scope, `team:<conversation>`
 * for a shared thread and `direct:<thread>` for a direct chat. `task:<id>` and `project:<repo>` are the viewer's own
 * aliases: they resolve to that person's lead threads with that scope (several when a ceiling change closed one), and
 * the window names the storage keys it covered. One key, one thread: `lead:` never names a shared thread or a scoped one.
 *
 * Order. Every item has a position (time, source rank at equal times, number within its source, key); comparePositions
 * is total, so pages have exact edges and a page re-read after new writes keeps its order. Cursors are positions.
 *
 * Admission. Re-proved before and after the read from Toolroll's own records, never from the request: `lead:` threads
 * to their approver; `team:` threads to active participants who are active lead members with access to every project
 * of the thread (a watch-only account reads); `direct:` chats to their owner; aliases to the person whose threads they
 * are, with access to the project or the task's project. Every item that carries a project of its own (a decision
 * anchor's task) is then filtered by the viewer's project access, so a viewer sees the same page a world without that
 * project would give (attack row A14). Asides are projected only here, only for people: no model, memory, search or
 * queue reader imports this module.
 */
import { otherMacWords } from "../agent-thread/chat-move.js";
import { tokenProjects } from "../api-tokens.js";
import { admitsHistory, ALL_PROJECTS_HISTORY, personalHistory } from "../principal.js";
import { leadNameOf } from "../lead-identity.js";
import { projectAccessAllows, readProjectAccess, type ProjectAccess } from "../project-access.js";
import { LEAD_FOLLOW_MESSAGE, type Store } from "../store.js";
import { comparePositions, decodeCursor, encodeCursor, parseThreadKey, threadKeyText, type ThreadKey, type TimelinePosition } from "./keys.js";

type TimelineRole = "owner" | "viewer" | "contributor" | "manager";

type Sender =
  | { kind: "person"; name: string }
  | { kind: "lead"; leadId: string | null; name: string }
  | { kind: "agent"; provider: string; model: string | null };

type DecisionKind = "decision" | "proposal" | "lead_ask" | "acp_request";
type DecisionState = "open" | "answered" | "dismissed" | "overtaken";

export type TimelineItem =
  | { kind: "message"; key: string; sender: Sender; text: string; at: string; origin: string; pending?: true }
  | { kind: "aside"; key: string; sender: Sender & { kind: "person" }; text: string; at: string; replyTo: string | null }
  | { kind: "pin"; key: string; pinKind: "status" | "digest"; sender: Sender & { kind: "lead" }; text: string; at: string; editedAt: string; revision: number }
  | { kind: "decision"; key: string; anchorId: number; decisionKind: DecisionKind; ref: string; underMessageKey: string | null; question: string; options: readonly string[]; state: DecisionState; answeredBy: string | null; at: string };

type TimelineWindow = {
  /** The key as asked. */
  thread: string;
  /** The storage keys the window covered (an alias may cover several personal threads). */
  threads: readonly string[];
  role: TimelineRole;
  /** Oldest first. */
  items: TimelineItem[];
  /** Cursors for the page before the first item and after the last, or null at either end. */
  older: string | null;
  newer: string | null;
};

export type TimelineRead =
  | { ok: true; window: TimelineWindow }
  | { ok: false; reason: "bad-key" | "bad-cursor" | "not-admitted" };

export type TimelineViewer = { name: string; generation: number };

export type Admission = {
  key: ThreadKey;
  role: TimelineRole;
  /** Storage keys, each with its lead thread id when it is one. */
  threads: readonly { key: string; leadThread: number | null }[];
  direct: { id: string; owner: string; provider: string; model: string } | null;
  /** The shared thread's lead, or null for a personal lead. */
  leadId: string | null;
  leadName: string;
  /** Who the personal thread's operator messages are from (the shared thread names each author). */
  approver: string;
  /** The viewer's project access, for per-item filtering. */
  access: ProjectAccess;
};

const TIMELINE_PAGE_DEFAULT = 20;
const TIMELINE_PAGE_MAX = 100;

/** Source ranks at equal times: what was said, then the reply, then what people said aside, then the lead's pin, then a decision. */
const RANK = { message: 0, directAnswer: 1, aside: 2, pin: 3, decision: 4 } as const;

type Row = Record<string, unknown>;
const text = (value: unknown): string => (value === null || value === undefined ? "" : String(value));
const num = (value: unknown): number => Number(value);

function rank(role: unknown): number { return role === "manager" ? 2 : role === "contributor" ? 1 : 0; }
const ROLES: readonly TimelineRole[] = ["viewer", "contributor", "manager"];

export type AdmissionFacts = {
  enrolled?: readonly string[];
  limitedTo?: ProjectAccess;
  /** The console bounds project visibility independently of the caller's token. */
  consoleRepos?: ProjectAccess;
  /** A wait needs the latest thread, even when an alias also covers older history. */
  requireLatest?: boolean;
};

/**
 * Whether `viewer` may read the thread now, and as what; null when not. Reads Toolroll's records only. A shared thread
 * is also refused when `enrolled` is given and a project of the thread is no longer among them, as TeamLeads.access does.
 */
export function admitThread(store: Store, viewer: TimelineViewer, key: ThreadKey, facts: AdmissionFacts = {}): Admission | null {
  const db = store.handle;
  const account = store.accountOf(viewer.name);
  if (account === null || account.revokedAt !== null || account.generation !== viewer.generation) return null;
  const personalAccess = tokenProjects(account.projects, facts.limitedTo ?? null);
  const access = tokenProjects(personalAccess, facts.consoleRepos ?? null);
  const taskRepo = (task: string): string | null | undefined => {
    const ref = db.prepare("SELECT repo FROM task_ref WHERE backend = 'built-in' AND external_id = ?").get(task);
    return ref === undefined ? undefined : ref["repo"] === null ? null : text(ref["repo"]);
  };
  /** A personal thread's admission; `repo` is the project it is scoped to, checked against the viewer's access when given. */
  const personal = (rows: Row[], repo?: string | null): Admission | null => {
    if (repo !== undefined && (repo === null ? access !== null : !projectAccessAllows(access, repo))) return null;
    const history = personalHistory(account.generation, access?.filter(repo => !facts.enrolled || facts.enrolled.includes(repo)) ?? null);
    // An unrestricted person's own history survives console changes. Scoped histories still need an exact match.
    const threads = rows.filter(one => admitsHistory(history, one["ceiling_digest"])
      || (personalAccess === null && one["ceiling_digest"] === ALL_PROJECTS_HISTORY));
    // An empty alias is idle. If a latest row exists, a wait must be allowed to see it.
    if ((key.kind === "lead" || facts.requireLatest) && threads.at(-1) !== rows.at(-1)) return null;
    return { key, role: "owner", threads: threads.map(one => ({ key: `lead:${one["id"]}`, leadThread: num(one["id"]) })), direct: null, leadId: null, leadName: leadNameOf(store, viewer.name), approver: viewer.name, access };
  };
  switch (key.kind) {
    case "lead": {
      const row = db.prepare("SELECT id, approver, scope_kind, scope_key, ceiling_digest FROM lead_thread WHERE id = ? AND NOT EXISTS (SELECT 1 FROM team_conversation tc WHERE tc.thread = lead_thread.id)").get(key.thread);
      if (row === undefined || text(row["approver"]) !== viewer.name) return null;
      // A scoped thread is reached by its alias, so one key names one thread.
      if (text(row["scope_kind"]) !== "lead") return null;
      return personal([row]);
    }
    case "project": {
      if (!projectAccessAllows(access, key.repo)) return null;
      const rows = db.prepare("SELECT id, ceiling_digest FROM lead_thread WHERE approver = ? AND scope_kind = 'project' AND scope_key = ? AND NOT EXISTS (SELECT 1 FROM team_conversation tc WHERE tc.thread = lead_thread.id) ORDER BY id").all(viewer.name, key.repo) as Row[];
      return personal(rows, key.repo);
    }
    case "task": {
      const repo = taskRepo(key.task);
      if (repo === undefined) return null;
      const rows = db.prepare("SELECT id, ceiling_digest FROM lead_thread WHERE approver = ? AND scope_kind = 'task' AND scope_key = ? AND NOT EXISTS (SELECT 1 FROM team_conversation tc WHERE tc.thread = lead_thread.id) ORDER BY id").all(viewer.name, key.task) as Row[];
      return personal(rows, repo);
    }
    case "direct": {
      if (account.role !== "approver") return null;
      const row = db.prepare("SELECT id, owner, repo, provider, model_id FROM direct_chat_thread WHERE id = ?").get(key.thread);
      if (row === undefined || text(row["owner"]) !== viewer.name || !projectAccessAllows(access, text(row["repo"]))) return null;
      return { key, role: "owner", threads: [{ key: `direct:${key.thread}`, leadThread: null }], direct: { id: key.thread, owner: viewer.name, provider: text(row["provider"]), model: text(row["model_id"]) }, leadId: null, leadName: leadNameOf(store, viewer.name), approver: viewer.name, access };
    }
    case "team": {
      const row = db.prepare(`SELECT tc.id, tc.lead, tc.thread, tc.visibility, tc.created_by, tc.projects_json, tl.name AS lead_name,
          (SELECT role FROM team_participant tp WHERE tp.conversation = tc.id AND tp.account = ? AND tp.active = 1) AS participant_role,
          (SELECT role FROM team_lead_member lm WHERE lm.lead = tc.lead AND lm.account = ? AND lm.active = 1) AS member_role
        FROM team_conversation tc JOIN team_lead tl ON tl.id = tc.lead WHERE tc.id = ?`).get(viewer.name, viewer.name, key.conversation);
      if (row === undefined || row["participant_role"] === null || row["member_role"] === null) return null;
      if (text(row["visibility"]) === "private" && text(row["created_by"]) !== viewer.name) return null;
      const projects = readProjectAccess(row["projects_json"]);
      if (projects === null || projects.length === 0 || projects.some(repo => !projectAccessAllows(access, repo) || (facts.enrolled !== undefined && !facts.enrolled.includes(repo)))) return null;
      const lowest = Math.min(rank(row["participant_role"]), rank(row["member_role"]));
      const role = account.role === "approver" ? ROLES[lowest]! : "viewer";
      return { key, role, threads: [{ key: `team:${key.conversation}`, leadThread: num(row["thread"]) }], direct: null, leadId: text(row["lead"]), leadName: text(row["lead_name"]), approver: viewer.name, access };
    }
  }
}

type Positioned = { position: TimelinePosition; item: TimelineItem; project: string | null };
type Direction = "older" | "newer";

/** SQL for rows of source rank `R` on the right side of `cursor`: before it (older) or after it (newer). */
function bound(column: string, seqColumn: string, R: number, cursor: TimelinePosition | null, direction: Direction): { sql: string; params: (string | number)[] } {
  if (cursor === null) return { sql: "1", params: [] };
  const [strict, loose] = direction === "older" ? ["<", "<="] : [">", ">="];
  if (R === cursor.rank) return { sql: `(${column}, ${seqColumn}) ${strict} (?, ?)`, params: [cursor.ts, cursor.seq] };
  // At the cursor's very time, a lower rank is older and a higher rank newer.
  const atTie = direction === "older" ? R < cursor.rank : R > cursor.rank;
  return { sql: `${column} ${atTie ? loose : strict} ?`, params: [cursor.ts] };
}

/** Whether `candidate` is strictly on the right side of `cursor`. */
function beyond(candidate: TimelinePosition, cursor: TimelinePosition | null, direction: Direction): boolean {
  if (cursor === null) return true;
  const order = comparePositions(candidate, cursor);
  return direction === "older" ? order < 0 : order > 0;
}

function optionsOf(value: unknown): string[] {
  try {
    const parsed: unknown = JSON.parse(text(value));
    return Array.isArray(parsed) ? parsed.map(one => typeof one === "string" ? one : typeof one === "object" && one !== null && typeof (one as Row)["label"] === "string" ? String((one as Row)["label"]) : text(one)).slice(0, 12) : [];
  } catch { return []; }
}

function proposalState(state: string): DecisionState {
  switch (state) {
    case "drafting": case "pending": case "confirming": return "open";
    case "confirmed": return "answered";
    case "expired": return "overtaken";
    default: return "dismissed";
  }
}

/** Resolves one anchor to its decision item and the project it belongs to (null when it is the thread's own). */
function decisionOf(store: Store, row: Row): Positioned | null {
  const db = store.handle;
  const anchorId = num(row["id"]), kind = text(row["kind"]) as DecisionKind, ref = text(row["ref"]), at = text(row["created_at"]);
  const dismissed = row["dismissed_at"] !== null;
  const position: TimelinePosition = { ts: at, rank: RANK.decision, seq: anchorId, key: `anchor:${anchorId}` };
  const base = { kind: "decision" as const, key: position.key, anchorId, decisionKind: kind, ref, underMessageKey: row["under_message_key"] === null ? null : text(row["under_message_key"]), at };
  const dismissedBy = dismissed ? text(row["dismissed_by"]) : null;
  switch (kind) {
    case "decision": {
      const found = db.prepare("SELECT d.question, d.options, d.state, d.answered_by, tr.repo FROM decision d JOIN run r ON r.id = d.run JOIN task_ref tr ON tr.id = r.task_ref WHERE d.id = ?").get(Number(ref));
      if (found === undefined) return null;
      const state: DecisionState = dismissed ? "dismissed" : text(found["state"]) === "answered" ? "answered" : "open";
      return { position, project: found["repo"] === null ? null : text(found["repo"]), item: { ...base, question: text(found["question"]), options: optionsOf(found["options"]), state, answeredBy: state === "answered" ? text(found["answered_by"]) || null : dismissedBy } };
    }
    case "proposal": {
      const found = db.prepare("SELECT kind, payload_json, state, resolved_by FROM lead_proposal WHERE id = ?").get(Number(ref));
      if (found === undefined) return null;
      let payload: Row = {};
      try { const parsed: unknown = JSON.parse(text(found["payload_json"])); if (typeof parsed === "object" && parsed !== null) payload = parsed as Row; } catch { /* an unreadable payload names no project and no title */ }
      const repo = typeof payload["repo"] === "string" ? payload["repo"] : null;
      const state = dismissed ? "dismissed" : proposalState(text(found["state"]));
      const question = typeof payload["title"] === "string" ? payload["title"] : typeof payload["goal"] === "string" ? payload["goal"] : `${text(found["kind"])} proposal`;
      return { position, project: repo, item: { ...base, question, options: [], state, answeredBy: state === "answered" ? text(found["resolved_by"]) || null : dismissedBy } };
    }
    case "lead_ask": {
      // An answered question is removed with its reply (store.dropLeadAsk): a row that is still here is open.
      const found = db.prepare("SELECT question, options_json FROM lead_ask WHERE turn = ?").get(Number(ref));
      if (found === undefined) return null;
      return { position, project: null, item: { ...base, question: text(found["question"]), options: optionsOf(found["options_json"]), state: dismissed ? "dismissed" : "open", answeredBy: dismissedBy } };
    }
    case "acp_request": {
      const found = db.prepare("SELECT td.request_ref, td.decision, td.by, ft.repo FROM thread_decision td LEFT JOIN flexible_thread ft ON ft.id = td.thread WHERE td.decision_id = ?").get(ref);
      if (found === undefined) return null;
      return { position, project: found["repo"] === null || found["repo"] === undefined ? null : text(found["repo"]), item: { ...base, question: text(found["request_ref"]), options: [], state: dismissed ? "dismissed" : "answered", answeredBy: dismissed ? dismissedBy : text(found["by"]) || null } };
    }
  }
}

/** The `limit + 1` candidates of each source on the right side of the cursor, nearest first; merged and cut by the caller. */
function candidates(store: Store, admission: Admission, cursor: TimelinePosition | null, direction: Direction, limit: number): Positioned[] {
  const db = store.handle;
  const out: Positioned[] = [];
  const order = direction === "older" ? "DESC" : "ASC";
  const take = limit + 1;
  const keys = admission.threads.map(one => one.key);
  const leadThreads = admission.threads.map(one => one.leadThread).filter((one): one is number => one !== null);
  if (leadThreads.length > 0) {
    // A project alias can span several threads. Seek each thread's own time index before merging.
    const where = bound("m.created_at", "m.id", RANK.message, cursor, direction);
    const query = db.prepare(`SELECT m.id, m.role, m.text, m.activity, m.created_at, m.pending, tm.author
        FROM lead_message m LEFT JOIN team_message tm ON tm.message = m.id
        WHERE m.thread=? AND ${where.sql}
          AND NOT (m.role = 'operator' AND (coalesce(m.activity, '') = 'Automatic update'
            OR (m.turn IS NOT NULL AND m.pending = 0 AND m.activity IS NULL AND m.text = ?)))
        ORDER BY m.created_at ${order}, m.id ${order} LIMIT ?`);
    const rows: Row[] = [];
    for (const thread of leadThreads) {
      rows.push(...query.all(thread, ...where.params, LEAD_FOLLOW_MESSAGE, take));
      if (rows.length <= take) continue;
      const sign = direction === "older" ? -1 : 1;
      rows.sort((a, b) => sign * (text(a["created_at"]).localeCompare(text(b["created_at"])) || num(a["id"]) - num(b["id"])));
      rows.length = take;
    }
    const origins = new Map<string, string>();
    if (rows.length > 0) {
      for (const ref of db.prepare(`SELECT message_key, provider FROM chat_external_ref WHERE direction = 'in' AND message_key IN (${rows.map(() => "?").join(",")})`).all(...rows.map(one => `lm:${num(one["id"])}`)) as Row[]) origins.set(text(ref["message_key"]), text(ref["provider"]));
    }
    for (const row of rows) {
      const key = `lm:${num(row["id"])}`, at = text(row["created_at"]);
      const title = text(row["activity"]).split("\n", 1)[0]!;
      const automatic = /^Automatic update(?: · \d+ tasks?)?$/.test(title);
      const sender: Sender = text(row["role"]) === "assistant"
        ? { kind: "lead", leadId: admission.leadId, name: automatic ? title : admission.leadName }
        : { kind: "person", name: row["author"] === null || row["author"] === undefined ? admission.approver : text(row["author"]) };
      out.push({ position: { ts: at, rank: RANK.message, seq: num(row["id"]), key }, project: null,
        item: { kind: "message", key, sender, text: text(row["text"]), at, origin: origins.get(key) ?? "toolroll", ...(num(row["pending"]) === 1 ? { pending: true } : {}) } });
    }
  }
  if (admission.direct !== null) {
    // Turns are sequential, so seq orders both of a turn's items; the person's side is never later than the agent's.
    const where = cursor === null ? { sql: "1", params: [] as (string | number)[] } : direction === "older" ? { sql: "t.created_at <= ?", params: [cursor.ts] } : { sql: "COALESCE(t.finished_at, t.created_at) >= ?", params: [cursor.ts] };
    const rows = db.prepare(`SELECT t.id, t.seq, t.request_id, t.user_prompt, t.assistant_text, t.status, t.created_at, t.finished_at FROM direct_chat_turn t
        WHERE t.thread_id = ? AND ${where.sql} ORDER BY t.seq ${order} LIMIT ?`).all(admission.direct.id, ...where.params, take) as Row[];
    const elsewhere = otherMacWords(db, admission.direct.id);
    const agent: Sender = { kind: "agent", provider: admission.direct.provider, model: admission.direct.model || null };
    for (const row of rows) {
      const turn = text(row["id"]), seq = num(row["seq"]), asked = text(row["created_at"]), answered = row["finished_at"] === null ? asked : text(row["finished_at"]);
      const u: TimelinePosition = { ts: asked, rank: RANK.message, seq: seq * 2, key: `dct:${turn}:u` };
      const a: TimelinePosition = { ts: answered, rank: RANK.directAnswer, seq: seq * 2 + 1, key: `dct:${turn}:a` };
      if (beyond(u, cursor, direction)) out.push({ position: u, project: null, item: { kind: "message", key: u.key, sender: { kind: "person", name: elsewhere(row["request_id"]) ? "Another Mac" : admission.direct.owner }, text: text(row["user_prompt"]), at: asked, origin: "toolroll" } });
      if (beyond(a, cursor, direction)) out.push({ position: a, project: null, item: { kind: "message", key: a.key, sender: agent, text: text(row["assistant_text"]), at: answered, origin: "toolroll", ...(text(row["status"]) === "running" ? { pending: true } : {}) } });
    }
  }
  const inKeys = keys.map(() => "?").join(",");
  {
    const where = bound("created_at", "id", RANK.aside, cursor, direction);
    const rows = db.prepare(`SELECT id, account, text, reply_to_key, created_at FROM thread_aside WHERE thread_key IN (${inKeys}) AND ${where.sql} ORDER BY created_at ${order}, id ${order} LIMIT ?`).all(...keys, ...where.params, take) as Row[];
    for (const row of rows) {
      const key = `aside:${num(row["id"])}`, at = text(row["created_at"]);
      out.push({ position: { ts: at, rank: RANK.aside, seq: num(row["id"]), key }, project: null, item: { kind: "aside", key, sender: { kind: "person", name: text(row["account"]) }, text: text(row["text"]), at, replyTo: row["reply_to_key"] === null ? null : text(row["reply_to_key"]) } });
    }
  }
  {
    const where = bound("p.created_at", "p.id", RANK.pin, cursor, direction);
    const rows = db.prepare(`SELECT p.id, p.pin_kind, p.lead, p.text, p.revision, p.created_at, p.refreshed_at, tl.name AS lead_name FROM thread_pin p LEFT JOIN team_lead tl ON tl.id = p.lead
        WHERE p.thread_key IN (${inKeys}) AND ${where.sql} ORDER BY p.created_at ${order}, p.id ${order} LIMIT ?`).all(...keys, ...where.params, take) as Row[];
    for (const row of rows) {
      const key = `pin:${num(row["id"])}`, at = text(row["created_at"]);
      const sender = { kind: "lead" as const, leadId: row["lead"] === null ? null : text(row["lead"]), name: row["lead_name"] === null || row["lead_name"] === undefined ? admission.leadName : text(row["lead_name"]) };
      out.push({ position: { ts: at, rank: RANK.pin, seq: num(row["id"]), key }, project: null, item: { kind: "pin", key, pinKind: text(row["pin_kind"]) === "digest" ? "digest" : "status", sender, text: text(row["text"]), at, editedAt: text(row["refreshed_at"]), revision: num(row["revision"]) } });
    }
  }
  {
    const where = bound("created_at", "id", RANK.decision, cursor, direction);
    const rows = db.prepare(`SELECT id, kind, ref, under_message_key, created_at, dismissed_at, dismissed_by FROM decision_anchor WHERE thread_key IN (${inKeys}) AND ${where.sql} ORDER BY created_at ${order}, id ${order} LIMIT ?`).all(...keys, ...where.params, take) as Row[];
    for (const row of rows) {
      const resolved = decisionOf(store, row);
      if (resolved !== null) out.push(resolved);
    }
  }
  return out;
}

/** One page of a thread for `viewer`, admitted before and after the read. */
export function readTimeline(store: Store, viewer: TimelineViewer, keyText: string, options: { limit?: number; before?: string | null; after?: string | null } & AdmissionFacts = {}): TimelineRead {
  const key = parseThreadKey(keyText);
  if (key === null) return { ok: false, reason: "bad-key" };
  if (options.before != null && options.after != null) return { ok: false, reason: "bad-cursor" };
  const cursorText = options.before ?? options.after ?? null;
  const cursor = cursorText === null ? null : decodeCursor(cursorText);
  if (cursorText !== null && cursor === null) return { ok: false, reason: "bad-cursor" };
  const direction: Direction = options.after != null ? "newer" : "older";
  const limit = Math.min(TIMELINE_PAGE_MAX, Math.max(1, Math.trunc(options.limit ?? TIMELINE_PAGE_DEFAULT)));

  const admission = admitThread(store, viewer, key, options);
  if (admission === null) return { ok: false, reason: "not-admitted" };

  // Items of a project the viewer cannot read are dropped after the fetch, and the fetch goes on from where it ended
  // until a page and one more admitted item are in hand or the sources run out, a bounded number of times. Whether a
  // further page exists is decided on admitted items alone, so a filtered item never shows as a page that turns up empty.
  const admitted: Positioned[] = [];
  let from = cursor, exhausted = false;
  for (let round = 0; round < 16 && admitted.length <= limit && !exhausted; round++) {
    const need = limit + 1 - admitted.length;
    const nearest = candidates(store, admission, from, direction, need)
      .filter(one => beyond(one.position, from, direction))
      .sort((a, b) => direction === "older" ? comparePositions(b.position, a.position) : comparePositions(a.position, b.position));
    const found = nearest.slice(0, need);
    if (found.length === 0) break;
    for (const one of found) if (one.project === null || projectAccessAllows(admission.access, one.project)) admitted.push(one);
    from = found[found.length - 1]!.position;
    exhausted = nearest.length < need;
  }
  const picked = admitted.slice(0, limit), more = admitted.length > limit;

  // Re-proved after reading: an account revoked or narrowed meanwhile receives nothing read.
  const again = admitThread(store, viewer, key, options);
  if (again === null) return { ok: false, reason: "not-admitted" };

  const ordered = direction === "older" ? picked.reverse() : picked;
  const first = ordered[0], last = ordered[ordered.length - 1];
  const olderEdge = direction === "older" ? more : cursor !== null;
  const newerEdge = direction === "newer" ? more : cursor !== null;
  return { ok: true, window: {
    thread: threadKeyText(key), threads: admission.threads.map(one => one.key), role: again.role, items: ordered.map(one => one.item),
    older: first !== undefined && olderEdge ? encodeCursor(first.position) : null,
    newer: last !== undefined && newerEdge ? encodeCursor(last.position) : null,
  } };
}
