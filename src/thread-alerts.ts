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
function alertThread(store: Store, row: Notification): string | null {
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
    "SELECT 1 FROM agent_seen s JOIN run r ON r.id=s.run WHERE s.account=? AND s.run=? AND ?<=r.finished_at",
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

// A second question or permission can arrive in the same clock tick as the first.
export function attentionVersion(store: Store, thread: string) {
  if (thread.startsWith("task:")) {
    const row = store.handle.prepare(`SELECT t.updated_at, s.digest,
      (SELECT MAX(id) FROM agent_question WHERE task_ref=r.id AND closed_at IS NULL) AS question
      FROM task t JOIN task_ref r ON r.external_id=t.id AND r.backend='built-in'
      LEFT JOIN task_scope s ON s.task_id=t.id WHERE t.id=?`).get(thread.slice(5));
    return JSON.stringify(row);
  }
  if (thread.startsWith("direct:")) {
    const row = store.handle.prepare(`SELECT updated_at, (SELECT MAX(id) FROM turbo_step WHERE thread_id=t.id) AS step,
      (SELECT id FROM direct_chat_turn WHERE thread_id=t.id ORDER BY seq DESC LIMIT 1) AS turn
      FROM direct_chat_thread t WHERE id=?`).get(thread.slice(7));
    return JSON.stringify(row);
  }
  return "";
}

export function openedSince(store: Store, account: string, thread: string, at: string) {
  const opened = readMarkOf(store, "alerts:" + thread, account);
  return !!opened && !!at && opened.at >= at && opened.key.endsWith("|" + attentionVersion(store, thread));
}
