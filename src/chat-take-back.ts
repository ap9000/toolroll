/**
 * 60-second "Take Back" undo for personal Lead chat messages.
 *
 * Rules:
 * - Only the newest operator message in an open, non-team Lead thread owned by the caller can be taken back.
 * - Only within `TAKE_BACK_WINDOW_MS` (60 seconds) of when it was sent.
 * - If a Lead turn is still running (or queued) for that message, cleanly aborts/stops it first, discards its
 *   draft/pending proposals, asks, evidence, and any partial/completed assistant reply from that turn, and removes
 *   the retracted message from thread history.
 * - Restores console attachments bound to the retracted message back to `ready` so the client can immediately put
 *   the exact text and attachments straight back into the composer.
 */
import { cascadeRemovedMessages, leadMessageKeys } from "./chat-v2/cascade.js";
import { takeFromCrew, wentToCrew } from "./crew/copy.js";
import { CREW_HAS_IT } from "./crew/everyone.js";
import { notifyLeadQueueMessagesLeft } from "./lead-join.js";
import type { Store } from "./store.js";
import { TAKE_BACK_WINDOW_MS, takeBackRemainingMs } from "./take-back-window.js";

export { TAKE_BACK_WINDOW_MS, takeBackRemainingMs };
export const TAKE_BACK_EXPIRED_MESSAGE = "That message can no longer be taken back.";
export const TAKE_BACK_SHARED_TURN_MESSAGE = "This message can't be taken back because this reply also includes another message.";
const RESTORED_ATTACHMENT_TTL_MS = 24 * 3_600_000;

type TakeBackAttachment = {
  id: string;
  filename: string;
  mime: string;
  bytes: number;
};

type TakeBackSuccess = {
  ok: true;
  messageId: number;
  threadId: number;
  stoppedTurnId: number | null;
  restoredText: string;
  attachmentIds: string[];
  attachments: TakeBackAttachment[];
};

type TakeBackRefusal = {
  ok: false;
  status: 409;
  reason: string;
};

export type TakeBackResult = TakeBackSuccess | TakeBackRefusal;

export type TakeBackCandidate = {
  id: number;
  role: string;
  createdAt: string;
  turn?: number | null;
};

/** Pure helper: whether `messageId` is the newest operator message in `messages`, alone in its turn, and within the 60s window. */
export function canTakeBackMessage(
  messages: readonly TakeBackCandidate[],
  messageId: number,
  nowMs: number = Date.now(),
): boolean {
  let newest: TakeBackCandidate | null = null;
  for (const one of messages) {
    if (one.role !== "operator") continue;
    if (newest === null || one.id > newest.id) newest = one;
  }
  if (newest === null || newest.id !== messageId) return false;
  if (newest.turn !== undefined && newest.turn !== null) {
    if (messages.some(one => one.role === "operator" && one.id !== newest!.id && one.turn === newest!.turn)) {
      return false;
    }
  }
  return takeBackRemainingMs(newest.createdAt, nowMs) > 0;
}

/**
 * Atomically take back the newest operator message in a personal Lead thread if sent within 60 seconds.
 */
export function takeBackLeadMessage(
  store: Store,
  input: {
    approver: string;
    threadId: number;
    messageId?: number | null;
    now: Date;
  },
): TakeBackResult {
  const { approver, threadId, messageId = null, now } = input;
  const stamp = now.toISOString();
  const db = store.handle;

  let leftQueueId: number | null = null;
  const result = store.transact<TakeBackResult>(() => {
    const threadRow = db
      .prepare("SELECT id, approver, closed_at FROM lead_thread WHERE id = ?")
      .get(threadId) as { id?: unknown; approver?: unknown; closed_at?: unknown } | undefined;
    if (threadRow === undefined || String(threadRow.approver) !== approver || threadRow.closed_at !== null) {
      return { ok: false, status: 409, reason: TAKE_BACK_EXPIRED_MESSAGE };
    }

    const isTeam = db.prepare("SELECT 1 FROM team_conversation WHERE thread = ? LIMIT 1").get(threadId);
    if (isTeam !== undefined) {
      return { ok: false, status: 409, reason: TAKE_BACK_EXPIRED_MESSAGE };
    }

    const newest = db
      .prepare("SELECT id, turn, text, created_at FROM lead_message WHERE thread = ? AND role = 'operator' ORDER BY id DESC LIMIT 1")
      .get(threadId) as { id?: unknown; turn?: unknown; text?: unknown; created_at?: unknown } | undefined;
    if (newest === undefined) {
      return { ok: false, status: 409, reason: TAKE_BACK_EXPIRED_MESSAGE };
    }

    const newestId = Number(newest.id);
    if (messageId !== null && messageId !== newestId) {
      return { ok: false, status: 409, reason: TAKE_BACK_EXPIRED_MESSAGE };
    }

    const createdAt = String(newest.created_at ?? "");
    const sentMs = Date.parse(createdAt);
    if (!Number.isFinite(sentMs) || now.getTime() - sentMs > TAKE_BACK_WINDOW_MS) {
      return { ok: false, status: 409, reason: TAKE_BACK_EXPIRED_MESSAGE };
    }

    const queueRow = db
      .prepare("SELECT turn_id FROM lead_queue WHERE message = ?")
      .get(newestId) as { turn_id?: unknown } | undefined;
    const messageTurnId = newest.turn === null || newest.turn === undefined ? null : Number(newest.turn);
    const queueTurnId = queueRow?.turn_id === null || queueRow?.turn_id === undefined ? null : Number(queueRow.turn_id);
    const turnId = messageTurnId ?? queueTurnId;

    // Never allow whole-turn Take Back when another operator message shares this turn: deleting the turn would
    // wipe out the earlier message's answer, proposals, and evidence. Waiting messages (turnId === null) still work.
    if (turnId !== null) {
      const otherMessage = db
        .prepare("SELECT 1 FROM lead_message WHERE thread = ? AND turn = ? AND role = 'operator' AND id != ? LIMIT 1")
        .get(threadId, turnId, newestId);
      const otherQueued = db
        .prepare("SELECT 1 FROM lead_queue WHERE turn_id = ? AND message != ? LIMIT 1")
        .get(turnId, newestId);
      if (otherMessage !== undefined || otherQueued !== undefined) {
        return { ok: false, status: 409, reason: TAKE_BACK_SHARED_TURN_MESSAGE };
      }
    }

    // A message to everyone goes back whole: before the Lead starts and before an agent has it, or not at all.
    if (wentToCrew(store, newestId) && (turnId !== null || !takeFromCrew(store, newestId))) {
      return { ok: false, status: 409, reason: CREW_HAS_IT };
    }

    let stoppedTurnId: number | null = null;
    if (turnId !== null) {
      const turnRow = db
        .prepare("SELECT id, session, state, reserved_microusd FROM mate_turn WHERE id = ? AND thread = ? AND approver = ?")
        .get(turnId, threadId, approver) as { id?: unknown; session?: unknown; state?: unknown; reserved_microusd?: unknown } | undefined;

      if (turnRow !== undefined) {
        const state = String(turnRow.state ?? "");
        if (state === "queued" || state === "running") {
          const reserved = Number(turnRow.reserved_microusd ?? 0);
          db.prepare(
            "UPDATE mate_turn SET state = 'failed', failure_reason = 'taken-back', generation = generation + 1, settled_microusd = ?, finished_at = ?, work = NULL WHERE id = ? AND state IN ('queued','running')",
          ).run(reserved, stamp, turnId);
          if (reserved > 0) {
            db.prepare("UPDATE lead_session SET spent_microusd = spent_microusd + ? WHERE id = ?").run(reserved, Number(turnRow.session));
          }
          stoppedTurnId = turnId;
        }
        // Clean up proposals, asks, evidence, and any partial/completed assistant replies from this turn.
        db.prepare("DELETE FROM lead_proposal WHERE turn = ? AND state IN ('drafting', 'pending')").run(turnId);
        db.prepare("DELETE FROM installation_fact WHERE key IN (SELECT 'page-revision:' || id FROM lead_turn_page_ref WHERE turn = ?)").run(turnId);
        db.prepare("DELETE FROM lead_turn_page_ref WHERE turn = ?").run(turnId);
        db.prepare("DELETE FROM lead_turn_evidence WHERE turn = ?").run(turnId);
        db.prepare("DELETE FROM lead_ask WHERE turn = ?").run(turnId);
        const replies = db.prepare("SELECT id FROM lead_message WHERE thread = ? AND turn = ? AND role = 'assistant'").all(threadId, turnId) as { id: unknown }[];
        db.prepare("DELETE FROM lead_message WHERE thread = ? AND turn = ? AND role = 'assistant'").run(threadId, turnId);
        cascadeRemovedMessages(db, leadMessageKeys(replies.map(row => Number(row.id))));
      }
    }

    // Restore console attachments bound to this message back to `ready` so the user can resend them immediately.
    const attachmentRows = db
      .prepare("SELECT id, filename, mime, bytes, origin, account FROM chat_attachment WHERE message = ? AND state = 'attached' ORDER BY rowid ASC")
      .all(newestId) as Array<{ id: unknown; filename: unknown; mime: unknown; bytes: unknown; origin: unknown; account: unknown }>;
    const restoredExpiry = new Date(now.getTime() + RESTORED_ATTACHMENT_TTL_MS).toISOString();
    const attachmentIds: string[] = [];
    const attachments: TakeBackAttachment[] = [];

    for (const row of attachmentRows) {
      const id = String(row.id);
      if (String(row.origin) === "console" && String(row.account) === approver) {
        db.prepare("UPDATE chat_attachment SET state = 'ready', message = NULL, thread = NULL, expires_at = ? WHERE id = ? AND state = 'attached'")
          .run(restoredExpiry, id);
        attachmentIds.push(id);
        attachments.push({
          id,
          filename: String(row.filename),
          mime: String(row.mime),
          bytes: Number(row.bytes),
        });
      } else {
        db.prepare("UPDATE chat_attachment SET state = 'retired', message = NULL, expires_at = NULL WHERE id = ? AND state = 'attached'")
          .run(id);
      }
    }

    // Remove the retracted operator message (cascades any waiting `lead_queue` row) and its timeline side rows.
    if (queueRow !== undefined) leftQueueId = newestId;
    db.prepare("DELETE FROM lead_message WHERE id = ?").run(newestId);
    cascadeRemovedMessages(db, leadMessageKeys([newestId]));

    return {
      ok: true,
      messageId: newestId,
      threadId,
      stoppedTurnId,
      restoredText: String(newest.text ?? ""),
      attachmentIds,
      attachments,
    };
  });
  if (result.ok && leftQueueId !== null) notifyLeadQueueMessagesLeft(store, [leftQueueId]);
  return result;
}
