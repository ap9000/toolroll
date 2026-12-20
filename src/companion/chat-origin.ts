/**
 * Where a lead message came from, when it came from a paired iPhone (ADR 0006, schema v189).
 *
 * A phone message is a `lead_queue` row with origin 'phone' plus its `companion_chat_origin` row, written together in one
 * transaction (lead-queue.ts queueFromPhone). The origin row is two things at once:
 *  - the send's durable receipt: the same device and idempotency key with the same canonical request hash always
 *    returns this message, for as long as the row lives (a different hash is a conflict) — never re-resolved into a new
 *    session or a second message;
 *  - the provenance every later step re-proves (phoneOriginStands): the device is still paired, activated and not
 *    retired, under the same account at the same credential generation, in the same workspace at the same recovery
 *    generation. A 'phone' queue row with no origin row fails closed: it is never treated as console work.
 */
import type { Store } from "../store.js";
import { deviceAccountStands, getPairedDevice } from "./store.js";

export type ChatOrigin = {
  message: number;
  deviceId: string;
  account: string;
  accountGeneration: number;
  workspaceId: string;
  recoveryGeneration: string;
  idempotencyKey: string;
  requestHash: string;
  session: number;
  thread: number;
  threadKey: string;
  createdAt: string;
};

type Db = Store["handle"];

const readOrigin = (row: Record<string, unknown>): ChatOrigin => ({
  message: Number(row["message"]), deviceId: String(row["device_id"]), account: String(row["account"]),
  accountGeneration: Number(row["account_generation"]), workspaceId: String(row["workspace_id"]),
  recoveryGeneration: String(row["recovery_generation"]), idempotencyKey: String(row["idempotency_key"]),
  requestHash: String(row["request_hash"]), session: Number(row["session"]), thread: Number(row["thread"]),
  threadKey: String(row["thread_key"]), createdAt: String(row["created_at"]),
});

/** The origin row of one message, or null (a console message, or a phone row whose provenance is gone). */
function chatOriginOf(db: Db, message: number): ChatOrigin | null {
  const row = db.prepare("SELECT * FROM companion_chat_origin WHERE message = ?").get(message);
  return row === undefined ? null : readOrigin(row);
}

/** A device's receipt for one idempotency key, or null when it never sent with that key. */
export function chatReceiptOf(db: Db, deviceId: string, idempotencyKey: string): ChatOrigin | null {
  const row = db.prepare("SELECT * FROM companion_chat_origin WHERE device_id = ? AND idempotency_key = ?").get(deviceId, idempotencyKey);
  return row === undefined ? null : readOrigin(row);
}

/** Inside the queue's send transaction only (queueFromPhone). */
export function insertChatOrigin(db: Db, origin: ChatOrigin): void {
  db.prepare(`INSERT INTO companion_chat_origin (message, device_id, account, account_generation, workspace_id, recovery_generation,
      idempotency_key, request_hash, session, thread, thread_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(origin.message, origin.deviceId, origin.account, origin.accountGeneration, origin.workspaceId, origin.recoveryGeneration,
      origin.idempotencyKey, origin.requestHash, origin.session, origin.thread, origin.threadKey, origin.createdAt);
}

/** The keys this device sent in a thread, by message (so the phone can match its own optimistic bubbles). */
export function chatKeysOf(db: Db, deviceId: string, thread: number): Map<number, string> {
  return new Map(db.prepare("SELECT message, idempotency_key FROM companion_chat_origin WHERE device_id = ? AND thread = ?").all(deviceId, thread)
    .map(row => [Number(row["message"]), String(row["idempotency_key"])] as const));
}

/**
 * Whether a phone message may still run, read now: its origin row exists, and the device it names is still paired,
 * activated and not retired, under the same account at the same credential generation (the account active), in the
 * same workspace at the same recovery generation. False for anything missing or unreadable (fail closed).
 */
export function phoneOriginStands(store: Pick<Store, "handle" | "workspaceIdentity" | "accountOf">, message: number): boolean {
  try {
    const origin = chatOriginOf(store.handle, message);
    if (origin === null) return false;
    const device = getPairedDevice(store.handle, origin.deviceId);
    const identity = store.workspaceIdentity();
    if (device === null || device.revokedAt !== null || device.activatedAt === null) return false;
    if (device.accountName !== origin.account || device.accountGeneration !== origin.accountGeneration) return false;
    if (device.recoveryGeneration !== origin.recoveryGeneration || identity.recoveryGeneration !== origin.recoveryGeneration || identity.id !== origin.workspaceId) return false;
    return deviceAccountStands(device, store.accountOf(origin.account));
  } catch {
    return false;
  }
}

/** What a phone message says when its iPhone no longer stands. */
export const PHONE_ORIGIN_GONE = "Not sent: this iPhone was removed or signed out before it ran.";
export const PHONE_RESTORED = "Not sent: Toolroll was restored from a backup before it ran.";

/**
 * Ends phone work at once (a device retired, a restore): its waiting messages are cancelled and keep no words; a claimed
 * message that has not started is cancelled (its admission then fails); a running turn fails now, its generation moved,
 * so the returning loop's guard (lead.ts stillOurs) runs no tool and keeps no proposal. `which` names one device, or
 * `all` phone rows — including any whose origin row is missing. One transaction.
 */
export function cancelPhoneWork(store: Store, which: { deviceId: string } | { all: true } | { message: number }, why: string, now: Date): { cancelled: number; ended: number } {
  return store.transact(() => {
    const rows = "all" in which
      ? store.handle.prepare("SELECT message, turn_id FROM lead_queue WHERE origin = 'phone' AND status IN ('queued','running')").all()
      : "message" in which
        ? store.handle.prepare("SELECT message, turn_id FROM lead_queue WHERE origin = 'phone' AND status IN ('queued','running') AND message = ?").all(which.message)
        : store.handle.prepare(`SELECT q.message, q.turn_id FROM lead_queue q JOIN companion_chat_origin o ON o.message = q.message
            WHERE q.origin = 'phone' AND q.status IN ('queued','running') AND o.device_id = ?`).all(which.deviceId);
    let cancelled = 0, ended = 0;
    const stamp = now.toISOString();
    for (const row of rows) {
      const message = Number(row["message"]);
      const turn = row["turn_id"] === null || row["turn_id"] === undefined ? null : Number(row["turn_id"]);
      if (turn === null) {
        store.handle.prepare("UPDATE lead_queue SET status = 'cancelled', error = ?, revision = revision + 1, settled_at = ? WHERE message = ? AND status IN ('queued','running')")
          .run(why, stamp, message);
        store.forgetQueuedLeadMessage(message);
        cancelled++;
        continue;
      }
      const live = store.handle.prepare("SELECT session, reserved_microusd AS reserved FROM mate_turn WHERE id = ? AND state IN ('queued','running')").get(turn);
      if (live !== undefined) {
        // As failLiveLeadTurnsFor does for an approver's turns: charged its whole reservation, generation moved.
        store.handle.prepare("UPDATE mate_turn SET state = 'failed', failure_reason = 'revoked', generation = generation + 1, settled_microusd = ?, finished_at = ?, work = NULL WHERE id = ?")
          .run(Number(live["reserved"]), stamp, turn);
        store.handle.prepare("UPDATE lead_session SET spent_microusd = spent_microusd + ? WHERE id = ?").run(Number(live["reserved"]), Number(live["session"]));
        store.discardLeadProposals(turn);
        store.discardLeadTurnEvidence(turn);
      }
      store.handle.prepare("UPDATE lead_queue SET status = 'failed', error = ?, revision = revision + 1, settled_at = ? WHERE message = ? AND status = 'running'")
        .run(why, stamp, message);
      ended++;
    }
    return { cancelled, ended };
  });
}

/** Every waiting or running phone message whose origin no longer stands is ended (the queue's pass runs this): it covers
 * every road a device loses standing by — removal, a password change, an access change, a swept tombstone, a missing
 * origin row. */
export function cancelFallenPhoneWork(store: Store, now: Date): number {
  let ended = 0;
  for (const row of store.handle.prepare("SELECT message FROM lead_queue WHERE origin = 'phone' AND status IN ('queued','running')").all()) {
    const message = Number(row["message"]);
    if (phoneOriginStands(store, message)) continue;
    const done = cancelPhoneWork(store, { message }, PHONE_ORIGIN_GONE, now);
    ended += done.cancelled + done.ended;
  }
  return ended;
}
