import { reproveApprover, type VerifiedApprover } from "./principal.js";
import { leadFailureText } from "./lead.js";
import { initialWaitingError, LIVE_PERSONAL_TURN, notifyLeadQueueMessagesLeft, readQueueContextJson, turnAnsweredMessage } from "./lead-join.js";
import { takeFromCrew } from "./crew/copy.js";
import { shareWithCrew, type MayUse } from "./crew/everyone.js";
import { queueSlot } from "./lead-queue-order.js";
/**
 * The personal lead queue (docs/plans/lead-message-queue.md): a message sent while one of its author's personal lead
 * turns runs (or while earlier ones wait) waits here and runs one turn per message, in order — the same machinery
 * shared team conversations use (team-leads.ts), for the person's own threads (/chat, a task's or a project's chat).
 *
 * The row's words are its lead_message (pending until the engine's admission binds it, which clears pending in the
 * same statement). Admission itself is the engine's (runLeadTurn with queuedMessageId + onAdmitted): this module only
 * decides queue-or-run at send, claims the backlog's oldest row, binds, finishes, defers, removes and expires.
 */
import { createHash } from "node:crypto";
import type { LeadFailureDetail } from "./lead-latency-schema.js";
import { LEAD_JOIN_PENDING_PREFIX, LEAD_JOIN_SENT_PREFIX, type Store } from "./store.js";
import { chatReceiptOf, insertChatOrigin, type ChatOrigin } from "./companion/chat-origin.js";
import { attachConsoleImages, attachConsoleReady, consoleImagesFit, imageHashes, readyConsoleAttachments, type AttachmentFiles } from "./companion/attachments.js";
import type { LeadImageAttachment } from "./converse.js";

/** At most this many messages wait per person, and this many characters in all; a waiting message expires after 7 days. */
export const LEAD_QUEUE_MAX_MESSAGES = 10;
const LEAD_QUEUE_MAX_CHARS = 20_000;
export const LEAD_QUEUE_EXPIRY_MS = 7 * 86_400_000;

/** What a queued message was sent with: resolved and validated at send, re-validated before its turn. */
export type LeadQueueContext = { setup?: import("./contracts/task-setup.js").TaskSetup; imported?: import("./contracts/workflow-draft.js").ImportedWorkflow; task?: string; result?: number; mode?: string; project?: string; model?: string; provider?: string; channel?: string; crew?: number; token?: true };
type LeadQueueStatus = "queued" | "running" | "answered" | "failed" | "cancelled" | "uncertain";
export type LeadQueueRow = {
  message: number; thread: number; approver: string; approverGeneration: number; session: number; ceilingDigest: string;
  requestId: string; payloadHash: string; context: LeadQueueContext | null; status: LeadQueueStatus; revision: number;
  generation: number; runner: string | null; turnId: number | null; error: string | null; createdAt: string; text: string;
  /** Where it was sent from (v189): a 'phone' row runs only while its companion_chat_origin row proves its iPhone. */
  origin: "console" | "phone";
};
/** A claimed row: the fence every later step re-proves (status running, this runner, this generation and revision). */
export type LeadQueueClaim = LeadQueueRow & { runner: string; status: "running" };

/** The identity of a send: the same request with the same words, context and images is the same message (images, by
 * their hashes in order, only when there are any: a message without keeps the identity it always had). */
function leadQueuePayloadHash(thread: number, text: string, context: LeadQueueContext | null, images: readonly string[] = []): string {
  return createHash("sha256").update(JSON.stringify([thread, text, context === null ? null : canonical(context), ...(images.length === 0 ? [] : [images])])).digest("hex");
}
const canonical = (context: LeadQueueContext): LeadQueueContext => Object.fromEntries(Object.entries(context).filter(([, value]) => value !== undefined).sort(([a], [b]) => a.localeCompare(b)));

// Keep scheduling metadata out of the original send context and its idempotency hash.
function readContext(json: unknown): LeadQueueContext | null {
  return readQueueContextJson(json);
}

const readRow = (row: Record<string, unknown>): LeadQueueRow => ({
  message: Number(row["message"]), thread: Number(row["thread"]), approver: String(row["approver"]), approverGeneration: Number(row["approver_generation"]),
  session: Number(row["session"]), ceilingDigest: String(row["ceiling_digest"]), requestId: String(row["request_id"]), payloadHash: String(row["payload_hash"]),
  context: readContext(row["context_json"]), status: String(row["status"]) as LeadQueueStatus,
  revision: Number(row["revision"]), generation: Number(row["generation"]), runner: row["runner"] === null ? null : String(row["runner"]),
  turnId: row["turn_id"] === null ? null : Number(row["turn_id"]), error: row["error"] === null ? null : String(row["error"]),
  createdAt: String(row["created_at"]), text: String(row["text"] ?? ""),
  origin: row["origin"] === "phone" ? "phone" : "console",
});
const SELECT = "SELECT q.*, m.text FROM lead_queue q JOIN lead_message m ON m.id = q.message";

export type SendDecision =
  | { kind: "run" }
  | { kind: "queued"; row: LeadQueueRow; already: boolean }
  | { kind: "conflict" }
  | { kind: "full"; message: string };

export class PersonalQueue {
  /** `attachments`: where a waiting console message's images are kept (beside the database), or null (an in-memory
   * store keeps none: such a message waits with its words only). */
  constructor(private readonly store: Store, private readonly attachments: () => AttachmentFiles | null = () => null) {}
  private get db() { return this.store.handle; }

  /** The approver's backlog: rows waiting or claimed but not yet bound to a turn, oldest first. */
  backlog(approver: string): LeadQueueRow[] {
    return this.db.prepare(`${SELECT} WHERE q.approver = ? AND (q.status = 'queued' OR (q.status = 'running' AND q.turn_id IS NULL)) ORDER BY ${queueSlot("q")}`).all(approver).map(readRow);
  }

  /** Every queue row of a thread (what the thread shows next to its messages). */
  forThread(thread: number): LeadQueueRow[] {
    return this.db.prepare(`${SELECT} WHERE q.thread = ? ORDER BY ${queueSlot("q")}`).all(thread).map(readRow);
  }

  /** Compare the complete waiting list under the same write lock used by claimNext. */
  reorder(who: VerifiedApprover, thread: number, expected: unknown, order: unknown): boolean {
    if (!Array.isArray(expected) || !Array.isArray(order) || order.length < 2 || order.length > LEAD_QUEUE_MAX_MESSAGES ||
        expected.length !== order.length || new Set(order).size !== order.length) return false;
    return this.store.transact(() => {
      if (!reproveApprover(this.store, who).ok) return false;
      const rows = this.db.prepare(`SELECT q.*, ${queueSlot("q")} AS slot FROM lead_queue q
        WHERE thread = ? AND approver = ? AND status = 'queued' ORDER BY slot`).all(thread, who.name);
      if (rows.length !== expected.length || rows.some((row, i) => row["message"] !== expected[i] ||
          row["approver_generation"] !== who.generation || !who.acceptsCeiling(String(row["ceiling_digest"]))) ||
          order.some(id => !expected.includes(id))) return false;
      const update = this.db.prepare("UPDATE lead_queue SET context_json = ?, revision = revision + 1 WHERE message = ? AND status = 'queued'");
      for (const [i, message] of order.entries()) {
        if (expected[i] === message) continue;
        const context = readContext(rows[expected.indexOf(message)]!["context_json"]);
        update.run(JSON.stringify({ queueSlot: rows[i]!["slot"], context }), message);
      }
      return true;
    });
  }

  get(message: number): LeadQueueRow | null {
    const row = this.db.prepare(`${SELECT} WHERE q.message = ?`).get(message);
    return row === undefined ? null : readRow(row);
  }

  /**
   * Send: run now, or wait — in ONE transaction, so a turn ending between the check and the insert can't strand a
   * message. A request already saved with the same words and context is that message (never a second send, never a
   * removed one resurrected); with different ones it conflicts. Busy means a personal lead turn of this person is
   * queued or running, or something of theirs already waits.
   */
  sendOrQueue(input: { approver: string; approverGeneration: number; session: number; ceilingDigest: string; thread: number; text: string;
    sender?: string | null; enqueue?: boolean; requestId: string; context: LeadQueueContext | null; images?: readonly LeadImageAttachment[]; attachmentIds?: readonly string[];
    /** Asked again as the crew's copy is written. Without it nothing goes to a crew. */ mayUse?: MayUse }, now: Date): SendDecision {
    return this.store.transact(() => {
      const files = (input.images?.length ?? 0) > 0 ? this.attachments() : null;
      const images = files === null ? [] : input.images ?? [];
      const attachmentIds = input.attachmentIds ?? [];
      const hash = leadQueuePayloadHash(input.thread, input.text, input.context, [...imageHashes(images), ...attachmentIds]);
      const seen = this.db.prepare(`${SELECT} WHERE q.session = ? AND q.request_id = ?`).get(input.session, input.requestId);
      if (seen !== undefined) return String(seen["payload_hash"]) === hash ? { kind: "queued" as const, row: readRow(seen), already: true } : { kind: "conflict" as const };
      const live = this.db.prepare(`SELECT 1 FROM mate_turn WHERE approver = ? AND state IN ('queued','running')
        AND NOT EXISTS (SELECT 1 FROM team_conversation tc WHERE tc.thread = mate_turn.thread) LIMIT 1`).get(input.approver);
      const waiting = this.backlog(input.approver);
      if (!input.enqueue && live === undefined && waiting.length === 0) return { kind: "run" as const };
      if (waiting.length >= LEAD_QUEUE_MAX_MESSAGES) return { kind: "full" as const, message: `${LEAD_QUEUE_MAX_MESSAGES} messages are already waiting. Remove one, or wait for a reply.` };
      if (waiting.reduce((sum, one) => sum + one.text.length, 0) + input.text.length > LEAD_QUEUE_MAX_CHARS) {
        return { kind: "full" as const, message: "The messages waiting are already long. Remove one, or wait for a reply." };
      }
      // Its images are kept until it runs: they must fit the account's attachment space.
      if (images.length > 0 && !consoleImagesFit(this.store, input.approver, images)) {
        return { kind: "full" as const, message: "Your attachments use all the space Toolroll keeps for them. Send this without images, or wait for older conversations to end." };
      }
      if (attachmentIds.length > 0) readyConsoleAttachments(this.store, input.approver, attachmentIds, now);
      const priorInThread = waiting.filter(one => one.thread === input.thread);
      const hasAttachments = attachmentIds.length > 0 || (files !== null && images.length > 0);
      const waitingErr = initialWaitingError(this.store, {
        thread: input.thread,
        approver: input.approver,
        approverGeneration: input.approverGeneration,
        session: input.session,
        ceilingDigest: input.ceilingDigest,
        text: input.text,
        context: input.context,
        origin: "console",
        hasAttachments,
      }, priorInThread, now);
      const message = this.store.appendLeadMessage({ thread: input.thread, turn: null, role: "operator", text: input.text, activity: input.sender ?? null, pending: true }, now);
      this.db.prepare(`INSERT INTO lead_queue (message, thread, approver, approver_generation, session, ceiling_digest, request_id, payload_hash, context_json, status, error, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`).run(message, input.thread, input.approver, input.approverGeneration, input.session, input.ceilingDigest,
        input.requestId, hash, input.context === null ? null : JSON.stringify(canonical(input.context)), waitingErr, now.toISOString());
      if (input.context?.crew !== undefined) shareWithCrew(this.store, { id: message, text: input.text, account: input.approver, board: input.context.crew, thread: input.thread, phone: false, mayUse: input.mayUse ?? (() => false) }, now);
      // The images and uploaded attachments it was sent with wait with it.
      if (attachmentIds.length > 0) attachConsoleReady(this.store, input.approver, attachmentIds, message, input.thread, now);
      if (files !== null && images.length > 0) attachConsoleImages(this.store, files, { account: input.approver, message, thread: input.thread, images }, now);
      return { kind: "queued" as const, row: this.get(message)!, already: false };
    });
  }

  /**
   * The next message to run: per person, only the oldest of their backlog, only while none of theirs runs, and only when
   * `eligible` agrees (the runtime's admission stamp). Claiming keeps it in the backlog until its turn binds it.
   * A message sent straight away has a turn and no row here, so the turn itself counts: a claim it would refuse makes the
   * waiting message unmovable, unremovable and missed by the answer it could join. A turn past its deadline holds nothing
   * back: the next admission sweeps it.
   */
  claimNext(runner: string, now: Date, eligible: (row: LeadQueueRow) => boolean = () => true): LeadQueueClaim | null {
    if (this.db.prepare("SELECT 1 FROM lead_queue WHERE status = 'queued' LIMIT 1").get() === undefined) return null;
    return this.store.transact(() => {
      const heads = this.db.prepare(`${SELECT} WHERE q.status = 'queued'
        AND NOT EXISTS (SELECT 1 FROM lead_queue r WHERE r.approver = q.approver AND r.status = 'running')
        AND NOT EXISTS (SELECT 1 FROM mate_turn t WHERE t.approver = q.approver AND ${LIVE_PERSONAL_TURN})
        AND NOT EXISTS (SELECT 1 FROM lead_queue e WHERE e.approver = q.approver AND e.status = 'queued' AND ${queueSlot("e")} < ${queueSlot("q")})
        ORDER BY ${queueSlot("q")} LIMIT 50`).all(now.toISOString()).map(readRow);
      for (const row of heads) {
        if (!eligible(row)) continue;
        const changed = this.db.prepare("UPDATE lead_queue SET status = 'running', generation = generation + 1, runner = ?, claimed_at = ? WHERE message = ? AND status = 'queued'")
          .run(runner, now.toISOString(), row.message);
        if (Number(changed.changes) !== 1) continue;
        return { ...row, status: "running" as const, runner, generation: row.generation + 1 };
      }
      return null;
    });
  }

  /** The claim still stands: running, this runner, this generation and revision, unbound or bound to `turn`. */
  current(claim: LeadQueueClaim): boolean {
    return this.db.prepare("SELECT 1 FROM lead_queue WHERE message = ? AND status = 'running' AND runner = ? AND generation = ? AND revision = ?")
      .get(claim.message, claim.runner, claim.generation, claim.revision) !== undefined;
  }

  /** Inside the engine's admission transaction (onAdmitted): the claim binds to the turn that took it, exactly once. */
  bindTurn(claim: LeadQueueClaim, turnId: number): boolean {
    if (!this.current(claim)) return false;
    const turn = this.store.getLeadTurn(turnId);
    if (turn === null || turn.thread !== claim.thread || turn.approver !== claim.approver) return false;
    return Number(this.db.prepare("UPDATE lead_queue SET turn_id = ? WHERE message = ? AND turn_id IS NULL AND status = 'running' AND generation = ?")
      .run(turnId, claim.message, claim.generation).changes) === 1;
  }

  // Use the saved phone turn, including after recovery. Never put chat content in a notification.
  private notifyPhoneAnswer(message: number, now: Date): void {
    const row = this.db.prepare(`SELECT t.id, t.approver, t.thread FROM lead_queue q
      JOIN mate_turn t ON t.id=q.turn_id AND t.thread=q.thread AND t.approver=q.approver
      WHERE q.message=? AND q.origin='phone' AND q.status='answered' AND t.state='answered'`).get(message);
    if (!row) return;
    const turn = Number(row["id"]), thread = this.store.getLeadThread(Number(row["thread"]));
    if (!thread || thread.approver !== row["approver"] || thread.closedAt !== null) return;
    const scope = thread.scope;
    const ref = scope.kind === "task" ? this.store.lookupRef(scope.key) : null;
    if (scope.kind === "task" && !ref) return;
    const needsReply = this.store.phoneReplyNeeded(turn, now);
    this.store.enqueueNotification({
      dedupeKey: `phone-answer:${turn}`, recipient: thread.approver, body: "",
      source: ref ? { taskRef: ref.id } : scope.kind === "project" ? { project: scope.key } : { installation: true },
      ...(needsReply ? { kind: "lead-ask", pushClass: "attention" as const, subject: "Your reply is needed" }
        : { kind: "turn-finished", subject: "Reply ready" }),
    }, now);
  }

  /** The claim ends: answered (its turn's reply is in the thread), failed or cancelled (words kept as the error), or
   * uncertain (an outcome that can't be confirmed — never sent again). A message that never got a turn loses its words. */
  finish(claim: LeadQueueClaim, result: { status: "answered" | "failed" | "cancelled" | "uncertain"; error?: string; turnId?: number }, now: Date): boolean {
    const ok = this.store.transact(() => {
      const row = this.db.prepare("SELECT turn_id FROM lead_queue WHERE message = ? AND status = 'running' AND runner = ? AND generation = ?").get(claim.message, claim.runner, claim.generation);
      if (row === undefined) return false;
      if (result.turnId !== undefined && row["turn_id"] !== null && Number(row["turn_id"]) !== result.turnId) return false;
      this.db.prepare("UPDATE lead_queue SET status = ?, error = ?, turn_id = COALESCE(turn_id, ?), revision = revision + 1, settled_at = ? WHERE message = ?")
        .run(result.status, result.error ?? null, result.turnId ?? null, now.toISOString(), claim.message);
      if (result.status === "answered" && claim.origin === "phone") this.notifyPhoneAnswer(claim.message, now);
      if (row["turn_id"] === null && result.turnId === undefined) this.forgetWords(claim.message);
      return true;
    });
    if (ok) notifyLeadQueueMessagesLeft(this.store, [claim.message]);
    return ok;
  }

  /**
   * A message from a paired iPhone (ADR 0006): it always waits here (the runtime runs it under the queue's own rules: a
   * machine actor, no workbench look, no instant actions), and its row, its words, its origin and receipt, and a ledger
   * line (never the words) are one transaction. The receipt is looked up again inside it: the same device and key with
   * the same hash is that message (`already`), with another hash a conflict. The caps are the person's, shared with
   * console sends.
   */
  queueFromPhone(input: { approver: string; approverGeneration: number; session: number; ceilingDigest: string; thread: number; text: string;
    requestId: string; context: LeadQueueContext | null; hasAttachments?: boolean; mayUse?: MayUse; origin: Omit<ChatOrigin, "message" | "createdAt"> }, now: Date):
    | { kind: "queued"; row: LeadQueueRow; already: boolean } | { kind: "conflict" } | { kind: "full"; message: string } {
    return this.store.transact(() => {
      const receipt = chatReceiptOf(this.db, input.origin.deviceId, input.origin.idempotencyKey);
      if (receipt !== null) {
        const row = receipt.requestHash === input.origin.requestHash ? this.get(receipt.message) : null;
        return row === null ? { kind: "conflict" as const } : { kind: "queued" as const, row, already: true };
      }
      const waiting = this.backlog(input.approver);
      if (waiting.length >= LEAD_QUEUE_MAX_MESSAGES) return { kind: "full" as const, message: `${LEAD_QUEUE_MAX_MESSAGES} messages are already waiting. Wait for a reply, then send again.` };
      if (waiting.reduce((sum, one) => sum + one.text.length, 0) + input.text.length > LEAD_QUEUE_MAX_CHARS) {
        return { kind: "full" as const, message: "The messages waiting are already long. Wait for a reply, then send again." };
      }
      const priorInThread = waiting.filter(one => one.thread === input.thread);
      const waitingErr = initialWaitingError(this.store, {
        thread: input.thread,
        approver: input.approver,
        approverGeneration: input.approverGeneration,
        session: input.session,
        ceilingDigest: input.ceilingDigest,
        text: input.text,
        context: input.context,
        origin: "phone",
        ...(input.hasAttachments === true ? { hasAttachments: true } : {}),
      }, priorInThread, now);
      const hash = leadQueuePayloadHash(input.thread, input.text, input.context);
      const message = this.store.appendLeadMessage({ thread: input.thread, turn: null, role: "operator", text: input.text, pending: true }, now);
      this.db.prepare(`INSERT INTO lead_queue (message, thread, approver, approver_generation, session, ceiling_digest, request_id, payload_hash, context_json, status, error, created_at, origin)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, 'phone')`).run(message, input.thread, input.approver, input.approverGeneration, input.session, input.ceilingDigest,
        input.requestId, hash, input.context === null ? null : JSON.stringify(canonical(input.context)), waitingErr, now.toISOString());
      insertChatOrigin(this.db, { ...input.origin, message, createdAt: now.toISOString() });
      if (input.context?.crew !== undefined) shareWithCrew(this.store, { id: message, text: input.text, account: input.approver, board: input.context.crew, thread: input.thread, phone: true, mayUse: input.mayUse ?? (() => false) }, now);
      this.store.recordAction({ at: now.toISOString(), actor: input.approver, repo: null, taskId: input.context?.task ?? null, runId: null,
        action: "phone chat message", outcome: "queued", source: "request", detail: `device ${input.origin.deviceId} · message ${message}` });
      return { kind: "queued" as const, row: this.get(message)!, already: false };
    });
  }

  /** A refusal before admission (a cap, a budget, another turn): back to waiting with the words to show. */
  defer(claim: LeadQueueClaim, error: string): boolean {
    return Number(this.db.prepare(`UPDATE lead_queue SET status = 'queued', generation = generation + 1, revision = revision + 1, runner = NULL, claimed_at = NULL, error = ?
      WHERE message = ? AND status = 'running' AND turn_id IS NULL AND runner = ? AND generation = ?`).run(error, claim.message, claim.runner, claim.generation).changes) === 1;
  }

  /** Remove a waiting message (its author only, while it still waits): its words are forgotten, its request kept. */
  remove(approver: string, message: number, now: Date): "removed" | "started" | "not-found" {
    const outcome = this.store.transact(() => {
      const row = this.db.prepare("SELECT status FROM lead_queue WHERE message = ? AND approver = ?").get(message, approver);
      if (row === undefined) return "not-found" as const;
      if (row["status"] !== "queued" || !takeFromCrew(this.store, message)) return "started" as const;
      this.db.prepare("UPDATE lead_queue SET status = 'cancelled', error = 'Removed.', revision = revision + 1, settled_at = ? WHERE message = ?").run(now.toISOString(), message);
      this.forgetWords(message);
      return "removed" as const;
    });
    if (outcome === "removed") notifyLeadQueueMessagesLeft(this.store, [message]);
    return outcome;
  }

  /** Settle rows whose bound turn ended (by its recorded state), expire week-old waiting rows, and mark a claim that
   * never bound by its turn deadline uncertain (the binding is the proof; elapsed time never resends). */
  reconcile(now: Date, turnDeadlineMs: number): number {
    if (this.db.prepare(
      `SELECT 1 FROM lead_queue WHERE status IN ('running','queued')
       UNION ALL
       SELECT 1 FROM lead_queue WHERE turn_id IS NOT NULL AND (runner LIKE '${LEAD_JOIN_PENDING_PREFIX}%' OR runner LIKE '${LEAD_JOIN_SENT_PREFIX}%')
       LIMIT 1`,
    ).get() === undefined) return 0;
    const left: number[] = [];
    const changed = this.store.transact(() => {
      let count = 0;
      for (const row of this.db.prepare(`SELECT q.message, q.origin, q.runner, q.turn_id, t.state, t.failure_reason, t.failure_detail FROM lead_queue q JOIN mate_turn t ON t.id = q.turn_id
        WHERE (q.status = 'running' OR q.runner LIKE '${LEAD_JOIN_PENDING_PREFIX}%' OR q.runner LIKE '${LEAD_JOIN_SENT_PREFIX}%') AND t.state IN ('answered','failed')`).all()) {
        const messageId = Number(row["message"]);
        const turnId = Number(row["turn_id"]);
        const runner = row["runner"] === null ? "" : String(row["runner"]);
        if (runner.startsWith(LEAD_JOIN_PENDING_PREFIX)) {
          const back = this.db.prepare(
            `UPDATE lead_queue SET status = 'queued', turn_id = NULL, runner = NULL, claimed_at = NULL, settled_at = NULL, generation = generation + 1, revision = revision + 1, error = NULL
             WHERE message = ? AND runner LIKE '${LEAD_JOIN_PENDING_PREFIX}%'`,
          ).run(messageId);
          if (Number(back.changes) === 1) {
            this.db.prepare("UPDATE lead_message SET turn = NULL, pending = 1 WHERE id = ? AND turn = ? AND role = 'operator'").run(messageId, turnId);
            count += 1;
          }
          continue;
        }
        const answered = row["state"] === "answered" || turnAnsweredMessage(this.store, turnId, messageId);
        const status = answered ? "answered" : "failed";
        const error = answered ? null : leadFailureText(String(row["failure_reason"] ?? "failed"), row["failure_detail"] as LeadFailureDetail | null);
        const updated = Number(this.db.prepare(
          `UPDATE lead_queue SET status = ?, runner = NULL, error = ?, revision = revision + 1, settled_at = ?
           WHERE message = ? AND (status = 'running' OR runner LIKE '${LEAD_JOIN_SENT_PREFIX}%')`,
        ).run(status, error, now.toISOString(), messageId).changes);
        count += updated;
        if (updated > 0) left.push(messageId);
        if (row["state"] === "answered" && status === "answered" && row["origin"] === "phone") this.notifyPhoneAnswer(messageId, now);
      }
      const stale = new Date(now.getTime() - turnDeadlineMs).toISOString();
      const staleRows = this.db.prepare("SELECT message FROM lead_queue WHERE status = 'running' AND turn_id IS NULL AND claimed_at < ?").all(stale) as { message: unknown }[];
      for (const row of staleRows) {
        const id = Number(row.message);
        const u = Number(this.db.prepare("UPDATE lead_queue SET status = 'uncertain', error = 'Delivery could not be confirmed. Nothing was sent again.', revision = revision + 1, settled_at = ? WHERE message = ? AND status = 'running' AND turn_id IS NULL").run(now.toISOString(), id).changes);
        if (u > 0) { count += u; left.push(id); }
      }
      const old = new Date(now.getTime() - LEAD_QUEUE_EXPIRY_MS).toISOString();
      for (const row of this.db.prepare("SELECT message FROM lead_queue WHERE status = 'queued' AND created_at < ?").all(old)) {
        const id = Number(row["message"]);
        this.db.prepare("UPDATE lead_queue SET status = 'failed', error = 'Not sent: it waited too long.', revision = revision + 1, settled_at = ? WHERE message = ?").run(now.toISOString(), id);
        this.forgetWords(id);
        left.push(id);
        count++;
      }
      return count;
    });
    if (left.length > 0) notifyLeadQueueMessagesLeft(this.store, left);
    return changed;
  }

  /** End every waiting message sent under a session (it ended, or its person's chat was revoked). */
  cancelForSession(session: number, why: string, now: Date): number {
    const cancelled = this.store.transact(() => {
      const rows = this.db.prepare("SELECT message FROM lead_queue WHERE session = ? AND status = 'queued'").all(session);
      const ids: number[] = [];
      for (const row of rows) {
        const id = Number(row["message"]);
        this.db.prepare("UPDATE lead_queue SET status = 'cancelled', error = ?, revision = revision + 1, settled_at = ? WHERE message = ?").run(why, now.toISOString(), id);
        this.forgetWords(id);
        ids.push(id);
      }
      return ids;
    });
    if (cancelled.length > 0) notifyLeadQueueMessagesLeft(this.store, cancelled);
    return cancelled.length;
  }

  /** A message that never ran keeps no words, context or search copy (it stays pending, so never history). */
  private forgetWords(message: number): void {
    this.store.forgetQueuedLeadMessage(message);
  }
}
