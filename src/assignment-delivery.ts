/** Durable, explicitly acknowledged delivery of assignment status events.
 * Callers authenticate the raw coordinator credential inside the same Store
 * transaction. Delivery receipts never complete tasks or grant authority.
 * This is the one way results reach a lead: an external coordinator reads its
 * owned assignments' events, and the built-in lead reads its follow grant's
 * (lead-follow.ts) through the same saved pages, replay and acknowledgment. */
import { createHash, randomBytes } from "node:crypto";
import type { Store } from "./store.js";
import type { AssignmentOwner } from "./assignment.js";
import { ASSIGNMENT_STATUS_ACTION, ASSIGNMENT_STATUS_BASELINE, LEAD_WAKE_STATES, followActor, LEAD_STALL_STATES, parseAssignmentStatusEvent, type AssignmentStatusEvent } from "./assignment-status.js";

type SavedDeliveryEvent = {
  id: number; createdAt: string; rootId: string; project: string;
  kind: "assignment-status"; digest: string; assignment: AssignmentStatusEvent["assignment"];
};
export type AssignmentDeliveryEvent = SavedDeliveryEvent | { id: number; unavailable: true };
type AssignmentDeliveryBatch = {
  version: 1; id: string | null; consumer: string; after: number; nextCursor: number;
  hasMore: boolean; events: AssignmentDeliveryEvent[];
};
type SavedBatch = Omit<AssignmentDeliveryBatch, "events"> & { events: SavedDeliveryEvent[] };
type Failure = { ok: false; reason: "invalid-input" | "unavailable" | "stale-batch" | "event-too-large"; message: string };
export type AssignmentInboxResult = { ok: true; batch: AssignmentDeliveryBatch; replayed: boolean } | Failure;
export type AssignmentDeliveryAckResult = { ok: true; alreadyAcknowledged: boolean; cursor: number } | Failure;
const MAX_PAGE_BYTES = 64 * 1024;
const fail = (reason: Failure["reason"], message: string): Failure => ({ ok: false, reason, message });
const validConsumer = (value: unknown): value is string => typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value);
const ownerSql = `COALESCE((SELECT 'lead:'||o.lead FROM team_task_owner o WHERE o.task_ref=t.id),(SELECT a.actor FROM action_ledger a WHERE a.task_id = t.external_id
  AND a.action = 'assignment claimed' AND a.source = 'work' ORDER BY a.id DESC LIMIT 1),
  'coordinator:' || t.coordinator_cid)`;

/** Who reads one inbox: the ledger actor its events and pages are saved under, the projects it may see now, which of
 * their tasks are still its own (SQL over task_ref t), and which saved events it may receive. */
type Reader = {
  actor: string;
  key: (consumer: string) => string;
  repos: () => string[] | null;
  admits: { sql: string; params: readonly unknown[] };
  receives: (event: AssignmentStatusEvent) => boolean;
  gone: string;
};
function coordinatorReader(store: Store, owner: AssignmentOwner): Reader {
  const actor = `coordinator:${owner.id}`;
  return { actor, key: consumer => createHash("sha256").update(JSON.stringify([owner.id, consumer])).digest("hex"),
    repos: () => admittedRepos(store, owner), admits: { sql: `${ownerSql} = ?`, params: [actor] },
    receives: event => event.assignment.owner?.id === owner.id && !(LEAD_STALL_STATES as readonly string[]).includes(event.assignment.state), gone: "The coordinator is no longer active." };
}
/** The built-in lead's follow grant (lead-follow.ts), which its caller has already proved, with the projects it covers. */
function followReader(grant: { id: number; repos: readonly string[] }): Reader {
  return { actor: followActor(grant.id), key: consumer => createHash("sha256").update(JSON.stringify(["follow", grant.id, consumer])).digest("hex"),
    repos: () => [...grant.repos], admits: { sql: "1 = 1", params: [] }, receives: () => true, gone: "Automatic crew updates are off." };
}

function admittedRepos(store: Store, owner: AssignmentOwner): string[] | null {
  if (owner.kind !== "coordinator" || typeof owner.id !== "string" || owner.id.length === 0) return null;
  const row = store.handle.prepare("SELECT projects_json AS repos,revoked_at FROM credential WHERE id = ? AND kind = 'coordinator'").get(owner.id);
  if (!row || row["revoked_at"] !== null) return null;
  try {
    const repos: unknown = JSON.parse(String(row["repos"]));
    return Array.isArray(repos) && repos.every(repo => typeof repo === "string") ? repos : null;
  } catch { return null; }
}
function exposedBatch(store: Store, reader: Reader, repos: string[], batch: SavedBatch): AssignmentDeliveryBatch {
  return { ...batch, events: batch.events.map(event => {
    const admitted = repos.includes(event.project) && store.handle.prepare(`SELECT 1 FROM task_ref t
      WHERE t.backend = 'built-in' AND t.external_id = ? AND t.repo = ? AND t.revision_of IS NULL AND ${reader.admits.sql}`)
      .get(event.rootId, event.project, ...(reader.admits.params as never[])) !== undefined;
    return admitted ? event : { id: event.id, unavailable: true as const };
  }) };
}
function eventFromRow(row: Record<string, unknown>, reader: Reader): SavedDeliveryEvent | null {
  const parsed = parseAssignmentStatusEvent(String(row["outcome"]));
  if (parsed === null || parsed.assignment.rootId !== row["task_id"] || !reader.receives(parsed)) return null;
  return { id: Number(row["id"]), createdAt: String(row["at"]), rootId: String(row["task_id"]),
    project: String(row["repo"]), kind: "assignment-status", digest: parsed.digest, assignment: parsed.assignment };
}
function pendingBatch(store: Store, reader: Reader, key: string): SavedBatch | null | Failure {
  const id = store.serviceCursor(`assignment-inbox:${key}:pending`);
  if (id === 0) return null;
  const invalid = () => fail("unavailable", "The saved delivery page is invalid; its cursor has not advanced.");
  const row = store.handle.prepare("SELECT outcome FROM action_ledger WHERE id = ? AND actor = ? AND action = ? AND source = 'work'")
    .get(id, reader.actor, `assignment delivery batch:${key}`);
  if (!row || Buffer.byteLength(String(row["outcome"])) > MAX_PAGE_BYTES) return invalid();
  let parsed: unknown;
  try { parsed = JSON.parse(String(row["outcome"])); } catch { return invalid(); }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return invalid();
  const range = parsed as Record<string, unknown>;
  if (reader.actor.startsWith("follow:") && range["version"] === 2) {
    const { id, consumer, after, nextCursor, digest } = range;
    if (typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id) || !validConsumer(consumer) ||
        !Number.isSafeInteger(after) || Number(after) < 0 || !Number.isSafeInteger(nextCursor) || Number(nextCursor) <= Number(after)) return invalid();
    const saved = followRange(store, reader, Number(after), Number(nextCursor));
    if (saved.digest !== digest || saved.nextCursor !== nextCursor) return invalid();
    return { version: 1, id, consumer, after: Number(after), nextCursor, hasMore: false, events: saved.events };
  }
  const batch = parsed as SavedBatch;
  if (Object.keys(batch).sort().join(",") !== "after,consumer,events,hasMore,id,nextCursor,version" || batch.version !== 1 ||
    typeof batch.id !== "string" || !/^[a-f0-9]{32}$/.test(batch.id) || !validConsumer(batch.consumer) ||
    !Number.isSafeInteger(batch.after) || batch.after < 0 || !Number.isSafeInteger(batch.nextCursor) || batch.nextCursor <= batch.after ||
    typeof batch.hasMore !== "boolean" || !Array.isArray(batch.events) || batch.events.length < 1 || batch.events.length > 100) return invalid();
  let previous = batch.after;
  for (const event of batch.events) {
    if (!event || !Number.isSafeInteger(event.id) || event.id <= previous) return invalid();
    const source = store.handle.prepare("SELECT id,at,task_id,repo,outcome FROM action_ledger WHERE id = ? AND actor = ? AND action = ? AND source = 'work'")
      .get(event.id, reader.actor, ASSIGNMENT_STATUS_ACTION);
    const original = source === undefined ? null : eventFromRow(source, reader);
    if (original === null || JSON.stringify(original) !== JSON.stringify(event)) return invalid();
    previous = event.id;
  }
  return previous === batch.nextCursor ? batch : invalid();
}

/** A read stages one immutable page. Until ACK, any process using this owner
 * and consumer receives that exact page, regardless of new status events or
 * a changed requested page size. Lost access replaces content with an opaque
 * tombstone; it does not prevent acknowledgment of that already issued page.
 * Consumer names identify independent inboxes. */
export function assignmentInbox(store: Store, owner: AssignmentOwner, query: { consumer: string; limit?: number }, now: Date): AssignmentInboxResult {
  return inbox(store, coordinatorReader(store, owner), query, now);
}

// The built-in reader can refer back to the immutable ledger instead of
// copying a burst into one oversized page. The checkpoint seals *all* rows,
// including intermediate transitions, while the model sees just net changes.
// One update covers a bounded run of changes; the rest waits for the next one. The
// cut depends only on the saved rows, so a replayed range always ends at the same place.
const FOLLOW_TASKS = 40, FOLLOW_ROWS = 500;
function followRange(store: Store, reader: Reader, after: number, through: number) {
  const rows = store.handle.prepare(`SELECT id,at,task_id,repo,outcome FROM action_ledger
    WHERE actor=? AND action=? AND source='work' AND id>? AND id<=? ORDER BY id LIMIT 20`);
  const prior = store.handle.prepare(`SELECT outcome FROM action_ledger WHERE actor=? AND task_id=? AND source='work'
    AND action IN (?,?) AND id<? ORDER BY id DESC LIMIT 1`);
  const latest = new Map<string, SavedDeliveryEvent>();
  const before = new Map<string, { digest: string | undefined; firstState: string; changed: boolean }>();
  const digest = createHash("sha256");
  let first = Infinity, last = -Infinity, nextCursor = after, read = 0, hasMore = false;
  const urgent = new Map<string, number>();
  function* unread() {
    for (;;) {
      const page = rows.all(reader.actor, ASSIGNMENT_STATUS_ACTION, nextCursor, through);
      yield* page;
      if (page.length < 20) return;
    }
  }
  for (const row of unread()) {
    const event = eventFromRow(row, reader);
    if (!event) throw Error("A saved task update is unreadable.");
    const at = Date.parse(event.createdAt);
    if (!Number.isFinite(at)) throw Error("A saved update has no date.");
    const root = event.rootId;
    if (read === FOLLOW_ROWS || (!before.has(root) && before.size === FOLLOW_TASKS)) { hasMore = true; break; }
    read++;
    let start = before.get(root);
    if (!start) {
      const previous = prior.get(reader.actor, root, ASSIGNMENT_STATUS_ACTION, ASSIGNMENT_STATUS_BASELINE, event.id);
      start = { digest: previous && parseAssignmentStatusEvent(String(previous["outcome"]))?.stateDigest,
        firstState: event.assignment.state, changed: false };
      before.set(root, start);
    } else if (start.firstState !== event.assignment.state) start.changed = true;
    nextCursor = event.id;
    digest.update(JSON.stringify(event));
    first = Math.min(first, at);
    last = Math.max(last, at);
    const state = event.assignment.state;
    const reverted = start.digest === createHash("sha256").update(JSON.stringify(event.assignment)).digest("hex");
    // A fresh stop after progress still needs attention even when the final snapshot is identical.
    const returned = start.changed && (state === "needs-decision" || state === "ready-to-check" || state === "stalled" || state === "skipped");
    if ((reverted && !returned) || !LEAD_WAKE_STATES.includes(state)) latest.delete(root);
    else latest.set(root, event);
    if (latest.has(root) && (state === "needs-decision" || state === "stalled" || state === "skipped")) {
      if (!urgent.has(root)) urgent.set(root, at);
    } else urgent.delete(root);
  }
  let due = Math.min(first + 600_000, last + 120_000);
  for (const at of urgent.values()) due = Math.min(due, at + 20_000);
  return { nextCursor, digest: digest.digest("hex"), due, hasMore, events: [...latest.values()] };
}

/** No timer or in-memory queue. Hold an unissued range until quiet, then
 * pin it across restarts. Only an attempt with no saved request can take
 * newer events, keeping the same batch id and its single retry allowance. */
export function leadFollowInbox(store: Store, grant: { id: number; repos: readonly string[] },
  query: { consumer: string; canExtend: (id: string, through: number) => boolean }, now: Date): AssignmentInboxResult | null {
  const reader = followReader(grant), key = reader.key(query.consumer);
  const after = store.serviceCursor(`assignment-inbox:${key}:acked`);
  const pending = pendingBatch(store, reader, key);
  if (pending && "ok" in pending) return pending;
  if (pending && (pending.consumer !== query.consumer || pending.after !== after)) return fail("unavailable", "The saved delivery page does not match its cursor.");
  if (pending?.id && !query.canExtend(pending.id, pending.nextCursor)) return { ok: true, batch: exposedBatch(store, reader, [...grant.repos], pending), replayed: true };
  const { nextCursor, due, digest, events, hasMore } = followRange(store, reader, after, Number.MAX_SAFE_INTEGER);
  // A full update has nothing to wait for.
  if (!pending && events.length && !hasMore && now.getTime() < due) return null;
  const batch: SavedBatch = { version: 1, consumer: query.consumer, after, nextCursor, events, hasMore,
    id: nextCursor === after ? null : pending?.id ?? randomBytes(16).toString("hex") };
  if (batch.id && pending?.nextCursor !== nextCursor) {
    const id = store.recordAction({ at: now.toISOString(), actor: reader.actor, repo: null, taskId: null, runId: null,
      action: `assignment delivery batch:${key}`, outcome: JSON.stringify({ version: 2, id: batch.id, consumer: query.consumer, after, nextCursor, digest }), source: "work" });
    store.setServiceCursor(`assignment-inbox:${key}:pending`, id, now);
  }
  return { ok: true, batch: exposedBatch(store, reader, [...grant.repos], batch), replayed: pending !== null };
}

function inbox(store: Store, reader: Reader, query: { consumer: string; limit?: number }, now: Date): AssignmentInboxResult {
  if (!validConsumer(query.consumer) || (query.limit !== undefined && (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 100)))
    return fail("invalid-input", "Use a consumer name of 1–64 characters and a page size of 1–100.");
  return store.transact(() => store.savepoint(() => {
    const repos = reader.repos();
    if (repos === null) return fail("unavailable", reader.gone);
    const key = reader.key(query.consumer), cursorKey = `assignment-inbox:${key}:acked`;
    const after = store.serviceCursor(cursorKey), pending = pendingBatch(store, reader, key);
    if (pending !== null) {
      if ("ok" in pending) return pending;
      if (pending.consumer !== query.consumer || pending.after !== after)
        return fail("unavailable", "The saved delivery page does not match its cursor.");
      return { ok: true as const, batch: exposedBatch(store, reader, repos, pending), replayed: true };
    }
    const limit = query.limit ?? 10;
    const rows = store.handle.prepare(`SELECT n.id,n.at,n.task_id,n.repo,n.outcome
      FROM action_ledger n JOIN task_ref t ON t.backend = 'built-in'
        AND t.external_id = n.task_id AND t.repo = n.repo AND t.revision_of IS NULL
      WHERE n.id > ? AND n.action = ? AND n.source = 'work' AND n.actor = ?
        AND n.repo IN (SELECT value FROM json_each(?)) AND ${reader.admits.sql}
      ORDER BY n.id LIMIT ?`).all(after, ASSIGNMENT_STATUS_ACTION, reader.actor, JSON.stringify(repos), ...(reader.admits.params as never[]), limit + 1);
    const batch: SavedBatch = { version: 1, id: null, consumer: query.consumer, after, nextCursor: after, hasMore: rows.length > limit, events: [] };
    for (const row of rows.slice(0, limit)) {
      const event = eventFromRow(row, reader);
      if (event === null) return fail("unavailable", "The next saved assignment event is invalid; no event was skipped.");
      batch.events.push(event);
      if (Buffer.byteLength(JSON.stringify(batch)) > MAX_PAGE_BYTES - 128) {
        batch.events.pop();
        if (batch.events.length === 0) return fail("event-too-large", "The next assignment event exceeds the delivery limit; no event was skipped.");
        batch.hasMore = true;
        break;
      }
      batch.nextCursor = event.id;
    }
    if (batch.events.length === 0) return { ok: true as const, batch, replayed: false };
    batch.id = randomBytes(16).toString("hex");
    const id = store.recordAction({ at: now.toISOString(), actor: reader.actor, repo: null, taskId: null, runId: null,
      action: `assignment delivery batch:${key}`, outcome: JSON.stringify(batch), source: "work" });
    store.setServiceCursor(`assignment-inbox:${key}:pending`, id, now);
    return { ok: true as const, batch, replayed: false };
  }));
}

/** ACK advances only the exact issued page, atomically. Replaying any prior
 * ACK is harmless, including while a newer page awaits acknowledgment. */
export function acknowledgeAssignmentDelivery(store: Store, owner: AssignmentOwner, query: { consumer: string; batchId: string }, now: Date): AssignmentDeliveryAckResult {
  return acknowledge(store, coordinatorReader(store, owner), query, now);
}

/** The built-in lead acknowledges its own page the same way, once it has handled it. */
export function acknowledgeLeadFollowDelivery(store: Store, grant: { id: number; repos: readonly string[] }, query: { consumer: string; batchId: string; through: number }, now: Date): AssignmentDeliveryAckResult {
  return acknowledge(store, followReader(grant), query, now);
}

function acknowledge(store: Store, reader: Reader, query: { consumer: string; batchId: string; through?: number }, now: Date): AssignmentDeliveryAckResult {
  if (!validConsumer(query.consumer) || typeof query.batchId !== "string" || !/^[a-f0-9]{32}$/.test(query.batchId))
    return fail("invalid-input", "Use the exact consumer and batch ID returned by the inbox.");
  return store.transact(() => store.savepoint(() => {
    const repos = reader.repos();
    if (repos === null) return fail("unavailable", reader.gone);
    const key = reader.key(query.consumer), cursorKey = `assignment-inbox:${key}:acked`;
    const cursor = store.serviceCursor(cursorKey), action = `assignment delivery acknowledged:${key}`;
    const pending = pendingBatch(store, reader, key);
    // The waiting page has no acknowledgement yet: that one takes it away. Only any other page is looked up in the ledger.
    const waiting = pending !== null && !("ok" in pending) && pending.id === query.batchId && pending.after === cursor;
    const acknowledged = waiting ? undefined : store.handle.prepare(`SELECT 1 FROM action_ledger WHERE actor = ? AND action = ? AND source = 'work'
      AND json_extract(outcome, '$.batchId') = ? LIMIT 1`).get(reader.actor, action, query.batchId);
    if (acknowledged) return { ok: true as const, alreadyAcknowledged: true, cursor };
    if (pending !== null && "ok" in pending) return pending;
    if (pending === null || pending.id !== query.batchId || (query.through !== undefined && query.through !== pending.nextCursor) || pending.consumer !== query.consumer || pending.after !== cursor)
      return fail("stale-batch", "This batch was not issued to this inbox; its cursor has not advanced.");
    // Access loss redacts replayed events; the exact issued page remains
    // acknowledgeable so its inaccessible entries cannot wedge this inbox.
    store.recordAction({ at: now.toISOString(), actor: reader.actor, repo: null, taskId: null, runId: null,
      action, outcome: JSON.stringify({ batchId: pending.id, after: pending.after, cursor: pending.nextCursor }), source: "work" });
    store.setServiceCursor(cursorKey, pending.nextCursor, now);
    store.setServiceCursor(`assignment-inbox:${key}:pending`, 0, now);
    return { ok: true as const, alreadyAcknowledged: false, cursor: pending.nextCursor };
  }));
}
