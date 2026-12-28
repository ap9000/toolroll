import type { ForYou } from "./for-you.js";
import type { WorkStateRow } from "./work-index.js";
import type { Notification, Store } from "./store.js";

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

// The notification primary key is the only ordered index shared by all three kinds of thread.
const latest = new WeakMap<Store, { cursor: number; ids: Map<string, number> }>();
function newestAlert(store: Store, thread: string, account: string) {
  let index = latest.get(store);
  const end = Number(store.handle.prepare("SELECT max(id) AS id FROM notification").get()?.["id"] ?? 0);
  if (!index || index.cursor > end) latest.set(store, index = { cursor: 0, ids: new Map() });
  while (index.cursor < end) {
    const rows = store.handle.prepare(`SELECT id,recipient,dedupe_key,link,task_id FROM notification
      WHERE id>? AND id<=? ORDER BY id LIMIT 256`).all(index.cursor, end);
    if (!rows.length) break;
    for (const row of rows) {
      const recipient = row["recipient"] as string | null;
      const target = alertThread(store, { recipient, dedupeKey: String(row["dedupe_key"]),
        link: row["link"] as string | null, taskId: row["task_id"] as string | null });
      index.cursor = Number(row["id"]);
      if (target) index.ids.set(JSON.stringify([target, recipient]), index.cursor);
    }
  }
  return Math.max(index.ids.get(JSON.stringify([thread, account])) ?? 0, index.ids.get(JSON.stringify([thread, null])) ?? 0);
}

// A second question or permission can arrive in the same clock tick as the first.
export function attentionVersion(store: Store, thread: string, account: string) {
  const alert = newestAlert(store, thread, account);
  if (thread.startsWith("task:")) {
    const row = store.handle.prepare(`SELECT t.updated_at, s.digest,
      (SELECT MAX(id) FROM agent_question WHERE task_ref=r.id AND closed_at IS NULL) AS question,
      (SELECT MAX(d.id) FROM run u JOIN decision d ON d.run=u.id WHERE u.task_ref=r.id AND d.state<>'answered' AND d.answered_at IS NULL) AS decision,
      (SELECT MAX(id) FROM hold WHERE task_ref=r.id) AS held,
      (SELECT MAX(run) FROM run_stop WHERE task_ref=r.id AND resumed_at IS NULL) AS stopped
      FROM task t JOIN task_ref r ON r.external_id=t.id AND r.backend='built-in'
      LEFT JOIN task_scope s ON s.task_id=t.id WHERE t.id=?`).get(thread.slice(5));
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

export function openedSince(store: Store, account: string, thread: string, at: string) {
  const opened = readMarkOf(store, "alerts:" + thread, account);
  return !!opened && !!at && opened.at >= at && opened.key.endsWith("|" + attentionVersion(store, thread, account));
}

export function unreadNeeds(store: Store, account: string, total: number, linked: ForYou, project: string | null,
  families: (opened: ReadonlySet<string>) => readonly Pick<WorkStateRow, "repo" | "rootId" | "taskId" | "at" | "needs">[], turbo: readonly { href: string; at?: string | null }[] = [], seenHeads?: Set<string>) {
  const quiet = turbo.filter(step => openedSince(store, account, "direct:" + step.href.slice("/direct-chats/".length), step.at ?? ""));
  const opened = new Set<string>();
  let after = "alerts:task:";
  const page = store.handle.prepare(`SELECT thread_key FROM thread_read WHERE thread_key>? AND thread_key<'alerts:task;'
    AND account=? ORDER BY thread_key LIMIT 256`);
  for (;;) {
    const keys = page.all(after, account);
    for (const key of keys) {
      after = String(key["thread_key"]);
      opened.add(after.slice("alerts:task:".length));
    }
    if (keys.length < 256) break;
  }
  let unread = total - quiet.length;
  if (opened.size) {
    const heads = new Set(linked.groups.map(group => group.id));
    const grouped = new Set(linked.groups.flatMap(group => group.grouped));
    for (const row of families(opened)) {
      if (!opened.has(row.taskId) || (project !== null && project !== row.repo)) continue;
      if (!heads.has(row.rootId) && (!row.needs || grouped.has(row.rootId))) continue;
      if (openedSince(store, account, "task:" + row.taskId, row.at)) {
        unread--;
        if (heads.has(row.rootId)) seenHeads?.add(row.rootId);
      }
    }
  }
  return Math.max(0, unread);
}
