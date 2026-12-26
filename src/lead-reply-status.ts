import { storedTaskStatus } from "./flow-card-task.js";
import { displayLeadMessages } from "./lead-display.js";
import { WORKSPACE_REVISION_KEY, workspaceWrittenTables } from "./workspace-revision.js";
import type { LeadMessage, LeadProposal, Store } from "./store.js";

/** Resolve once per read, including tasks outside the visible Work window. */
export function replyTaskStatus(store: Store, repos: readonly string[], now: Date, root?: string) {
  const cache = new Map<string, string | undefined>();
  return (id: string) => {
    if (!cache.has(id)) {
      const ref = store.lookupRef(id);
      const headline = ref?.repo && repos.includes(ref.repo)
        ? storedTaskStatus(store, ref.externalId, ref.repo, now, root)?.status.headline : undefined;
      cache.set(id, headline === "Complete" ? "Done" : headline);
    }
    return cache.get(id);
  };
}

export function taskHeadlines(proposals: LeadProposal[], read: ReturnType<typeof replyTaskStatus>) {
  for (const proposal of proposals) {
    const id = proposal.outcome?.["taskId"] ?? proposal.payload["task"];
    if (typeof id !== "string") continue;
    const headline = read(id);
    if (headline) proposal.taskHeadline = headline;
  }
}

export const CHAT_PAGE_MESSAGES = 20;

/** Match proposalsFor: only pending cards move to a newer automatic reply. */
export function replyTurns(messages: LeadMessage[]) {
  const turns = new Set<number>(), pending = new Set<number>();
  for (const message of displayLeadMessages(messages)) {
    if (message.role !== "assistant") continue;
    if (message.turn !== null) {
      turns.add(message.turn);
      if (!message.earlierUpdate) pending.add(message.turn);
    }
    for (const turn of message.carried ?? []) pending.add(turn);
  }
  return { turns, pending };
}

// No (thread,turn) proposal index. Resolve the window's row IDs on a chat change, then
// probe by primary key on task writes. Never cache status, permissions or message content.
export function prepareReplyWindow(store: Store, read: (thread: number) => LeadMessage[]) {
  const db = store.handle;
  const revision = db.prepare("SELECT value FROM service_cursor WHERE key=?");
  const proposals = db.prepare(`SELECT id FROM lead_proposal WHERE thread=? AND
    ((state<>'pending' AND turn IN (SELECT value FROM json_each(?))) OR (state='pending' AND turn IN (SELECT value FROM json_each(?))))`);
  const windows = new Map<number, { rev: number; messages: string; cards: string }>();
  return (thread: number) => {
    const rev = Number(revision.get(WORKSPACE_REVISION_KEY)?.["value"]);
    const cached = windows.get(thread);
    const reusable = Number.isSafeInteger(rev) && (db as { isTransaction?: boolean }).isTransaction === false;
    if (reusable && cached && cached.rev <= rev) {
      const writes = workspaceWrittenTables(db, cached.rev, rev);
      if (writes && !writes.has("lead_message") && !writes.has("lead_proposal") && !writes.has("lead_thread")) {
        cached.rev = rev;
        return cached;
      }
    }
    const rows = read(thread);
    const { turns, pending } = replyTurns(rows);
    const ids = turns.size || pending.size ? proposals.all(thread, JSON.stringify([...turns]), JSON.stringify([...pending])) : [];
    const window = { rev, messages: JSON.stringify(rows.map(row => row.id)), cards: JSON.stringify(ids.map(row => row["id"])) };
    if (reusable) {
      if (windows.size >= 64) windows.delete(windows.keys().next().value!);
      windows.set(thread, window);
    }
    return window;
  };
}

// Unary + keeps SQLite on the (turn,project,slug) index instead of walking every Page in the thread.
export const REPLY_CARDS = `visible AS MATERIALIZED (
    SELECT m.id, m.turn, m.pending, length(m.text) AS chars FROM json_each(?2) ids
    CROSS JOIN lead_message m ON m.id=ids.value AND m.thread=?1
  ), pages AS (
    SELECT id, revision FROM lead_turn_page_ref WHERE turn IN (SELECT turn FROM visible) AND +thread=?1
  ), cards AS MATERIALIZED (
    SELECT p.id, p.kind, p.state, p.resolved_at, p.outcome_json, p.payload_json FROM json_each(?3) ids
    CROSS JOIN lead_proposal p ON p.id=ids.value AND p.thread=?1
  )`;

export const REPLY_TASK_FINGERPRINT = `(SELECT group_concat(json_array(t.id, t.state, t.updated_at, r.repo, r.plan, s.approved_at,
      (SELECT MAX(id) FROM task_act WHERE task_ref=r.id),
      (SELECT MAX(id) FROM hold WHERE task_ref=r.id),
      (SELECT json_array(b.id,b.outcome,c.status,c.final,
          (SELECT MAX(id) FROM decision WHERE run=b.id AND state IN ('open','expired'))) FROM run b LEFT JOIN run_check c ON c.run=b.id
        WHERE b.task_ref=r.id ORDER BY b.id DESC LIMIT 1)))
    FROM (SELECT DISTINCT COALESCE(json_extract(outcome_json,'$.taskId'),json_extract(payload_json,'$.task'),
        CASE WHEN kind='action' THEN json_extract(payload_json,'$.state.task') END) AS task FROM cards) ids
    CROSS JOIN task t ON t.id=ids.task
    CROSS JOIN task_ref r ON r.backend='built-in' AND r.external_id=t.id LEFT JOIN task_scope s ON s.task_id=t.id)`;
