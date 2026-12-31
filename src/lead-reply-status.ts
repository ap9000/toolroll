import { publicChatText } from "./chat-display.js";
import { leadNeedWords, NEEDS } from "./needs-you.js";
import { safeCardText, storedTaskStatus } from "./flow-card-task.js";
import { displayLeadMessages } from "./lead-display.js";
import { WORKSPACE_REVISION_KEY, workspaceWrittenTables } from "./workspace-revision.js";
import type { LeadMessage, LeadProposal, Store } from "./store.js";

/** Resolve once per read, including tasks outside the visible Work window. */
export function replyTaskStatus(store: Store, repos: readonly string[], now: Date, root?: string, phone?: { canCheckAgents: boolean }) {
  type ReplyTask = Pick<LeadProposal, "taskHeadline" | "taskNeed" | "taskNeedTitle" | "taskCurrent">;
  const cache = new Map<string, ReplyTask | undefined>();
  return (id: string) => {
    if (!cache.has(id)) {
      const ref = store.lookupRef(id);
      const task = ref?.repo && repos.includes(ref.repo)
        ? storedTaskStatus(store, ref.externalId, ref.repo, now, root) : null;
      if (!task) {
        cache.set(id, undefined);
        return undefined;
      }
      const { headline, need, sentence } = task.status;
      const reply: ReplyTask = {
        taskCurrent: task.activeTaskId,
        taskNeedTitle: publicChatText(safeCardText(task.title, "Task"), 300),
        taskHeadline: headline === "Complete" ? "Done" : headline,
      };
      if (headline === "Needs you" && need) {
        const fallback = NEEDS[need.key].sentence({});
        const words = publicChatText(safeCardText(sentence, fallback), 300);
        const target = task.primary?.target;
        const finding = need.key === "finding" ? store.handle.prepare(
          "SELECT id FROM finding WHERE family_root=? AND state='with-person' AND repo IS ? ORDER BY id DESC LIMIT 1"
        ).get(task.rootId, ref?.repo ?? null)?.["id"] : undefined;
        reply.taskNeed = {
          ...leadNeedWords(need.key, words === "[sensitive text hidden]" ? fallback : words, phone),
          ...(need.key === "answer" && target?.decisionId ? { decision: target.decisionId } : {}),
          ...(need.key === "vanished" && target?.runId ? { run: target.runId } : {}),
          ...(need.key === "review-result" && task.result ? { run: task.result } : {}),
          ...(typeof finding === "number" ? { finding } : {}),
        };
      }
      cache.set(id, reply);
    }
    return cache.get(id);
  };
}

export function taskHeadlines(proposals: LeadProposal[], read: ReturnType<typeof replyTaskStatus>) {
  for (const proposal of proposals) {
    delete proposal.taskHeadline;
    delete proposal.taskNeed;
    delete proposal.taskNeedTitle;
    delete proposal.taskCurrent;
    const id = proposal.outcome?.["taskId"] ?? proposal.payload["task"]
      ?? (proposal.kind === "action" ? (proposal.payload["state"] as { task?: unknown } | undefined)?.task : null);
    if (typeof id === "string") Object.assign(proposal, read(id));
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
    SELECT p.id, p.kind, p.state, p.resolved_at, p.outcome_json, p.payload_json,
      CASE WHEN p.kind='action' AND p.state='confirmed' THEN
        (SELECT enabled FROM crew_board WHERE id=json_extract(p.payload_json,'$.state.line.board'))
        WHEN p.kind='steer' AND p.state='confirmed' THEN COALESCE((SELECT json_array(delivered_at,superseded_at,live_missed_at,mailed_at) FROM task_steer WHERE id=json_extract(p.outcome_json,'$.note')),
          (SELECT json_array((SELECT max(delivered_at) FROM crew_wake WHERE board_id=q.board_id AND post_seq=q.seq),
            (SELECT max(a.id) FROM crew_post a WHERE a.board_id=q.board_id AND a.id>q.id AND json_extract(a.claim_state,'$.answers')=q.id)) FROM crew_post q WHERE q.id=json_extract(p.outcome_json,'$.post'))) END AS crew FROM json_each(?3) ids
    CROSS JOIN lead_proposal p ON p.id=ids.value AND p.thread=?1
  )`;

// Bound every history probe. On overflow a write invalidates the read instead of hiding an older decision.
function history(query: string, fields: string, limit: number, alias = "entries") {
  return `(SELECT CASE WHEN count(*) > ${limit} THEN (SELECT value FROM service_cursor WHERE key='${WORKSPACE_REVISION_KEY}')
    ELSE json_group_array(json_array(${fields})) END FROM (${query} LIMIT ${limit + 1}) ${alias})`;
}

const runs = history("SELECT id,outcome FROM run WHERE task_ref=r.id ORDER BY id DESC",
  `id,outcome,
   (SELECT json_array(status,final) FROM run_check WHERE run=b.id),
   (SELECT json_array(verdict,decided_at) FROM proof_verdict WHERE run=b.id),
   (SELECT accepted_at FROM proof_acceptance WHERE run=b.id),
   (SELECT json_array(id,state) FROM decision WHERE run=b.id AND state IN ('open','expired') LIMIT 1)`, 16, "b");
const holds = history("SELECT id,held_at,until,reason FROM hold WHERE task_ref=r.id ORDER BY id",
  "id,held_at,until,substr(reason,1,300)", 8);
const answers = history("SELECT id,state FROM finding_answer WHERE finding=f.id ORDER BY round,run", "id,state", 8);
const findings = history("SELECT id,state,rounds FROM finding WHERE family_root=r.external_id AND repo=r.repo ORDER BY state,id",
  `id,state,rounds,${answers}`, 16, "f");

// Follow only same-project edges backed by the parent's revision brief, in either direction.
// UNION visits each version once even when several replies refer to the same family.
export const REPLY_TASK_FINGERPRINT = `(WITH RECURSIVE family(ref) AS (
  SELECT r.id FROM (SELECT DISTINCT COALESCE(json_extract(outcome_json,'$.taskId'),json_extract(payload_json,'$.task'),
      CASE WHEN kind='action' THEN json_extract(payload_json,'$.state.task') END) AS task FROM cards) ids
    CROSS JOIN task_ref r ON r.backend='built-in' AND r.external_id=ids.task AND r.repo IN (SELECT value FROM json_each(?4))
  UNION
  SELECT p.id FROM family x CROSS JOIN task_ref c ON c.id=x.ref
    CROSS JOIN task_ref p ON p.backend='built-in' AND p.external_id=c.revision_of AND p.repo=c.repo
    CROSS JOIN artifact a ON a.id=c.revision_brief_artifact AND a.kind='revision-brief'
    CROSS JOIN run b ON b.id=a.run AND b.task_ref=p.id
  UNION
  SELECT c.id FROM family x CROSS JOIN task_ref p ON p.id=x.ref
    CROSS JOIN task_ref c ON c.id IN (
      SELECT id FROM task_ref WHERE backend='built-in' AND revision_of=p.external_id AND repo=p.repo ORDER BY id LIMIT 65
    )
    CROSS JOIN artifact a ON a.id=c.revision_brief_artifact AND a.kind='revision-brief'
    CROSS JOIN run b ON b.id=a.run AND b.task_ref=p.id
  LIMIT 65
)
SELECT CASE WHEN count(*) > 64 THEN (SELECT value FROM service_cursor WHERE key='${WORKSPACE_REVISION_KEY}')
  ELSE json_group_array(json_array(t.id,substr(t.title,1,300),t.state,t.updated_at,r.repo,r.plan,r.revision_of,s.digest,s.approved_at,
    (SELECT MAX(id) FROM task_act WHERE task_ref=r.id), (SELECT 1 FROM task_archive WHERE task_ref=r.id),
    ${holds},${runs},${findings})) END
  FROM family x CROSS JOIN task_ref r ON r.id=x.ref CROSS JOIN task t ON t.id=r.external_id
  LEFT JOIN task_scope s ON s.task_id=t.id)`;
