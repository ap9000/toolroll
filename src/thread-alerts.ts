import { createHash } from "node:crypto";
import type { ForYou } from "./for-you.js";
import type { WorkStateRow } from "./work-index.js";
import type { Notification, Store } from "./store.js";

export const THREAD_READ_WRITE = `INSERT INTO thread_read (thread_key, account, last_read_key, last_read_at, updated_at)
      VALUES (?,?,?,?,?) ON CONFLICT(thread_key,account) DO UPDATE SET last_read_key=excluded.last_read_key,
      last_read_at=excluded.last_read_at, updated_at=excluded.updated_at`;

export function readMarkOf(store: Store, thread: string, account: string) {
  const row = store.handle.prepare("SELECT last_read_key, last_read_at FROM thread_read WHERE thread_key=? AND account=?").get(thread, account);
  return row ? { key: String(row["last_read_key"]), at: String(row["last_read_at"]) } : null;
}

export function questionOf(store: Store, run: number) {
  return Number(store.handle.prepare(`SELECT q.id FROM agent_question q JOIN run r ON r.id=q.run AND r.attempt_key=q.attempt_key
    WHERE q.run=? AND q.closed_at IS NULL ORDER BY q.id DESC LIMIT 1`).get(run)?.["id"] ?? 0);
}

// A turn's own thread takes precedence over the project or task it was about.
function alertThread(store: Store, row: Pick<Notification, "link" | "dedupeKey" | "recipient" | "taskId">): string | null {
  const direct = /^\/direct-chats\/([\w.-]+)$/.exec(row.link ?? "");
  if (direct) return "direct:" + direct[1];
  const answer = /^phone-answer:(\d+)$/.exec(row.dedupeKey);
  const update = /^lead-update:(\d+):/.exec(row.dedupeKey);
  if (answer || update) {
    const thread = answer
      ? store.handle.prepare("SELECT thread FROM mate_turn WHERE id=? AND approver=?").get(Number(answer[1]), row.recipient)
      : store.handle.prepare(`SELECT json_extract(outcome,'$.thread') AS thread FROM action_ledger
          WHERE id=? AND actor=? AND action='lead follow configured' AND json_valid(outcome)`).get(Number(update![1]), row.recipient);
    return thread?.["thread"] ? "lead:" + thread["thread"] : null;
  }
  return row.taskId === null ? null : "task:" + row.taskId;
}

export function alertOpened(store: Store, account: string, row: Notification): boolean {
  if (row.recipient !== null && row.recipient !== account) return false;
  const thread = alertThread(store, row);
  if (!thread) return false;
  const opened = readMarkOf(store, "alerts:" + thread, account);
  if (opened && row.id <= Number(opened.key.split(":")[0])) return true;
  // The older finished-run POST covers only the run on that page.
  if (!opened && row.run && thread.startsWith("task:") && store.handle.prepare(
    "SELECT 1 FROM agent_seen s JOIN run r ON r.id=s.run WHERE s.account=? AND s.run=? AND s.seen_at>=r.finished_at AND ?<=r.finished_at",
  ).get(account, row.run, row.createdAt)) return true;
  const mark = readMarkOf(store, thread, account);
  if (!mark || (opened && mark.at <= opened.at)) return false;
  if (row.createdAt !== mark.at) return row.createdAt < mark.at;
  if (row.dedupeKey.startsWith("direct-chat:")) return mark.key === "dct:" + row.dedupeKey.slice(12) + ":a";
  if (row.dedupeKey.startsWith("phone-answer:")) {
    return !!store.handle.prepare("SELECT 1 FROM lead_message WHERE id=? AND turn=? AND role='assistant'").get(Number(mark.key.slice(3)), Number(row.dedupeKey.slice(13)));
  }
  return false;
}

// Notification has no thread index. Advance the shared or personal cursor in the outbox transaction.
function alertCursor(thread: string, account: string | null) {
  return "thread-alert:" + createHash("sha256").update(JSON.stringify([thread, account])).digest("hex");
}

export function noteThreadAlert(store: Store, id: number, row: Parameters<typeof alertThread>[1], now: Date) {
  const thread = alertThread(store, row);
  if (thread) store.setServiceCursor(alertCursor(thread, row.recipient), id, now);
}

function newestAlert(store: Store, thread: string, account: string) {
  return Math.max(store.serviceCursor(alertCursor(thread, account)), store.serviceCursor(alertCursor(thread, null)));
}

const taskAttention = `t.updated_at, s.digest,
      (SELECT MAX(id) FROM agent_question WHERE task_ref=r.id AND closed_at IS NULL) AS question,
      (SELECT MAX(d.id) FROM run u JOIN decision d ON d.run=u.id WHERE u.task_ref=r.id AND d.state<>'answered' AND d.answered_at IS NULL) AS decision,
      (SELECT MAX(id) FROM hold WHERE task_ref=r.id) AS held,
      (SELECT MAX(run) FROM run_stop WHERE task_ref=r.id AND resumed_at IS NULL) AS stopped`;
const taskFacts = `JOIN task_ref r ON r.external_id=t.id AND r.backend='built-in'
      LEFT JOIN task_scope s ON s.task_id=t.id`;

// A second question or permission can arrive in the same clock tick as the first.
export function attentionVersion(store: Store, thread: string, account: string) {
  const alert = newestAlert(store, thread, account);
  if (thread.startsWith("task:")) {
    const row = store.handle.prepare(`SELECT ${taskAttention} FROM task t ${taskFacts} WHERE t.id=?`).get(thread.slice(5));
    return JSON.stringify([row, alert]);
  }
  if (thread.startsWith("direct:")) {
    const row = store.handle.prepare(`SELECT updated_at, (SELECT MAX(id) FROM turbo_step WHERE thread_id=t.id) AS step,
      (SELECT id FROM direct_chat_turn WHERE thread_id=t.id ORDER BY seq DESC LIMIT 1) AS turn
      FROM direct_chat_thread t WHERE id=?`).get(thread.slice(7));
    return JSON.stringify([row, alert]);
  }
  return String(alert);
}

function sameAttention(key: string, version: string) {
  const prior = key.slice(key.indexOf("|") + 1);
  if (prior === version) return true;
  // Before per-thread cursors, the mark itself held the only indexed copy of the alert id.
  return version === "0" ? /^\d+$/.test(prior) : version.endsWith(",0]") && prior.replace(/,\d+\]$/, ",0]") === version;
}

export function openedSince(store: Store, account: string, thread: string, at: string) {
  const opened = readMarkOf(store, "alerts:" + thread, account);
  return !!opened && !!at && opened.at >= at && sameAttention(opened.key, attentionVersion(store, thread, account));
}

type Family = Pick<WorkStateRow, "repo" | "rootId" | "taskId" | "at" | "needs">;

type TaskTime = Pick<Family, "taskId" | "at">;

export function seenTasks(store: Store, account: string, tasks: readonly TaskTime[], seen = new Set<string>()) {
  if (!tasks.length) return seen;
  const query = store.handle.prepare(`SELECT m.last_read_key, t.id,
      MAX(COALESCE(shared.value,0), COALESCE(personal.value,0)) alert, ${taskAttention}
      FROM json_each(?) j
      CROSS JOIN thread_read m ON m.thread_key='alerts:task:'||(j.value->>0) AND m.account=? AND m.last_read_at>=j.value->>1
      CROSS JOIN task t ON t.id=j.value->>0 ${taskFacts}
      LEFT JOIN service_cursor shared ON shared.key=j.value->>2
      LEFT JOIN service_cursor personal ON personal.key=j.value->>3`);
  for (let start = 0; start < tasks.length; start += 256) {
    const batch = tasks.slice(start, start + 256).map(({ taskId, at }) =>
      [taskId, at, alertCursor("task:" + taskId, null), alertCursor("task:" + taskId, account)]);
    for (const { id, last_read_key, alert, ...version } of query.all(JSON.stringify(batch), account)) {
      if (sameAttention(String(last_read_key), JSON.stringify([version, alert]))) seen.add(String(id));
    }
  }
  return seen;
}

export function unreadNeeds(store: Store, account: string, total: number, linked: ForYou, project: string | null,
  families: () => readonly Family[], turbo: readonly { href: string; at?: string | null }[] = [],
  page?: { completed: TaskTime[]; heads: Set<string>; seen: Set<string> }) {
  const quiet = turbo.filter(step => openedSince(store, account, "direct:" + step.href.slice("/direct-chats/".length), step.at ?? ""));
  const heads = new Set(linked.groups.map(group => group.id));
  const grouped = new Set(linked.groups.flatMap(group => group.grouped));
  const rows = families().filter(row => (project === null || project === row.repo) && (row.needs || heads.has(row.rootId)));
  const seen = seenTasks(store, account, page ? [...rows, ...page.completed] : rows, page?.seen);
  let unread = total - quiet.length;
  for (const row of rows) {
    if (!seen.has(row.taskId)) continue;
    if (heads.has(row.rootId)) page?.heads.add(row.rootId);
    else if (grouped.has(row.rootId)) continue;
    unread--;
  }
  return Math.max(0, unread);
}
