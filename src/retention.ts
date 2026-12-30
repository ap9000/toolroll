import { crewPruner, planCrewCleanup, type CrewCleanup } from "./crew/retention.js";
import { reclaimDatabase } from "./database-reclaim.js";
/**
 * Retention (v105): how long Toolroll keeps run evidence and logs,
 * finished checkouts' records, chat messages and notifications. Until an
 * instance operator chooses a period, evidence is kept 28 days and every
 * other kind forever; a daily sweep deletes what is older than its period
 * and writes one action ledger entry saying what went and about how much
 * space it freed. Progress updates (lifecycle pings, never resolved by design) and undeliverable legacy delivery
 * receipts follow a fixed 30-day rule in the same sweep, whatever the periods (notification-retention.ts).
 *
 * Never deleted, whatever the settings: the action ledger (it is append-only),
 * and anything a task still needs. A task still needs its things until it is
 * cancelled, or done with its result marked complete: an unfinished task
 * (failed included: it can be requeued), a result not yet completed, a task
 * on hold, one with a live run, a release candidate, and the source of an
 * unfinished revision all keep theirs.
 *
 * Evidence goes as files: a run's evidence folder is emptied and a note left
 * in it, so its pages say the files were removed by retention rather than
 * damaged. Its database records (hashes, sizes, how each was captured) stay.
 */
import { existsSync, writeFileSync } from "node:fs";
import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { RETENTION_NOTE } from "./evidence.js";
import { cascadeRemovedMessages, leadMessageKeys } from "./chat-v2/cascade.js";
import { expireStaleHarnessProblems } from "./harness-problems.js";
import { finishedTask } from "./finished-task-sql.js";
import { lifecycleWords, NOTIFICATION_RETENTION_WORDS, sweepNotificationLifecycle, UNDER_LIFECYCLE_KEY, type NotificationLifecycleSweep } from "./notification-retention.js";
import { bytesWords, treeBytesAsync } from "./storage.js";
import type { Store } from "./store.js";
import { RETENTION_DAYS, retentionDaysSchema, retentionKindSchema, type RetentionKind, type RetentionPeriods } from "./contracts/retention.js";

/** A personal lead-queue row the sweep keeps (with its message): one still waiting, running or uncertain, and any of a
 * conversation that is still open — its request id is the tombstone that stops a removed message being sent again. */
const KEPT_QUEUE_ROW = (message: string): string => `lead_queue lq WHERE lq.message = ${message}
  AND (lq.status IN ('queued', 'running', 'uncertain') OR EXISTS (SELECT 1 FROM lead_session ls WHERE ls.id = lq.session AND ls.ended_at IS NULL))`;



export type { RetentionKind, RetentionPeriods } from "./contracts/retention.js";

export const RETENTION_KINDS: readonly { kind: RetentionKind; label: string; detail: string }[] = [
  { kind: "evidence", label: "Run evidence and logs", detail: "Diffs, check logs, screenshots and reports saved for each run" },
  { kind: "checkouts", label: "Finished checkout records", detail: "Records of build checkouts that were let go and are no longer on disk" },
  { kind: "chat", label: "Chat messages", detail: "Messages in lead and team chats" },
  { kind: "notifications", label: "Notifications", detail: `Resolved notifications. ${NOTIFICATION_RETENTION_WORDS}` },
];

/** The periods the page offers for each kind; the command line takes any number of days from 1 to 3650. */
const LONG_CHOICES: readonly (number | null)[] = [30, 90, 180, 365, 730, null];
const PERIOD_CHOICES: Readonly<Record<RetentionKind, readonly (number | null)[]>> = {
  evidence: [1, 7, 14, 28, null], checkouts: LONG_CHOICES, chat: LONG_CHOICES, notifications: LONG_CHOICES,
};
export const MIN_DAYS = RETENTION_DAYS.min;
const DAY_MS = 86_400_000;
/** A sweep is due once a day. */
export const SWEEP_EVERY_MS = DAY_MS;
/** At most this many runs, messages, notifications or records go per kind per sweep; the next sweep takes the rest. */
const SWEEP_BATCH = 2000;
const SWEEP_CURSOR = "retention:last-sweep";

/** What each kind keeps until someone chooses: evidence 28 days, everything else forever. */
export const DEFAULT_PERIODS: RetentionPeriods = { evidence: 28, checkouts: null, chat: null, notifications: null };

export function isRetentionKind(value: string): value is RetentionKind {
  return retentionKindSchema.safeParse(value).success;
}

/** "forever", or a number of days ("90", "90d"), weeks ("12w") or years ("1y"); undefined when it's none of those or out of range. */
export function parsePeriod(text: string): number | null | undefined {
  const value = text.trim().toLowerCase();
  if (value === "forever" || value === "never") return null;
  const match = /^(\d{1,4})\s*(d|days?|w|weeks?|y|years?)?$/.exec(value);
  if (match === null) return undefined;
  const unit = match[2]?.[0] ?? "d";
  const days = Number(match[1]) * (unit === "y" ? 365 : unit === "w" ? 7 : 1);
  return retentionDaysSchema.safeParse(days).success ? days : undefined;
}

export function periodWords(days: number | null): string {
  if (days === null) return "forever";
  if (days % 365 === 0) return days === 365 ? "1 year" : `${days / 365} years`;
  return days === 1 ? "1 day" : `${days} days`;
}

/** What the page offers for `kind`, with `current` among them (in order) when it was set some other way. */
export function periodChoices(kind: RetentionKind, current: number | null): readonly (number | null)[] {
  const offered = PERIOD_CHOICES[kind];
  return offered.includes(current) ? offered : [...offered, current].sort((a, b) => (a ?? Infinity) - (b ?? Infinity));
}

/** A period as the page and `retention show` say it: "28 days (default)" when nobody chose, "30 days (custom)" when it's not one the page offers. */
export function periodLabel(kind: RetentionKind, days: number | null, chosen: boolean): string {
  const words = periodWords(days);
  const label = `${words[0]!.toUpperCase()}${words.slice(1)}`;
  if (!chosen) return `${label} (default)`;
  return PERIOD_CHOICES[kind].includes(days) ? label : `${label} (custom)`;
}

export type RetentionCount = { kind: RetentionKind; days: number | null; count: number; bytes: number; more: boolean };
export type RetentionPlan = { at: string; counts: RetentionCount[]; items: RetentionItems };
type RetentionItems = {
  evidence: { run: number; bytes: number }[];
  checkouts: { path: string; releasedAt: string; bytes: number }[];
  chat: { id: number; bytes: number; board?: number }[];
  crew?: CrewCleanup;
  notifications: { id: number; bytes: number }[];
};

function cutoff(now: Date, days: number): string {
  return new Date(now.getTime() - days * DAY_MS).toISOString();
}

/** Whether a folder holds anything but the retention note. */
async function holdsFiles(dir: string): Promise<boolean> {
  try { return (await readdir(dir)).some(name => name !== RETENTION_NOTE); } catch { return false; }
}

/** What a sweep would delete now under `periods`, and how much space it would free. Reads only, and never holds the
 * event loop: folders are listed and measured asynchronously (treeBytesAsync: bounded, links never followed). */
export async function retentionPlan(store: Store, evidenceRoot: string, now: Date, periods: RetentionPeriods = store.retentionPeriods()): Promise<RetentionPlan> {
  const db = store.handle;
  const items: RetentionItems = { evidence: [], checkouts: [], chat: [], notifications: [] };
  const more: Record<RetentionKind, boolean> = { evidence: false, checkouts: false, chat: false, notifications: false };

  if (periods.evidence !== null) {
    const rows = db.prepare(`SELECT run.id AS id FROM run JOIN task_ref r ON r.id = run.task_ref
      WHERE run.finished_at IS NOT NULL AND run.finished_at < ? AND ${finishedTask("r")} ORDER BY run.id`).all(cutoff(now, periods.evidence));
    for (const row of rows) {
      const run = Number(row["id"]);
      const dir = join(evidenceRoot, String(run));
      if (!await holdsFiles(dir)) continue;
      if (items.evidence.length >= SWEEP_BATCH) { more.evidence = true; break; }
      items.evidence.push({ run, bytes: await folderBytes(dir) });
    }
  }

  if (periods.checkouts !== null) {
    const rows = db.prepare(`SELECT w.path AS path, w.released_at AS released_at, length(w.path) + length(w.repo) + length(w.branch) + 64 AS bytes FROM worktree w
      WHERE w.runner IS NULL AND w.released_at IS NOT NULL AND w.released_at < ?
        AND (w.task_ref IS NULL OR EXISTS (SELECT 1 FROM task_ref r WHERE r.id = w.task_ref AND ${finishedTask("r")})) ORDER BY w.released_at`).all(cutoff(now, periods.checkouts));
    for (const row of rows) {
      const path = String(row["path"]);
      // Only the record of a checkout that's gone from disk: the checkout itself is storage retention's (two days after it's let go).
      if (existsSync(path)) continue;
      if (items.checkouts.length >= SWEEP_BATCH) { more.checkouts = true; break; }
      items.checkouts.push({ path, releasedAt: String(row["released_at"]), bytes: Number(row["bytes"]) });
    }
  }

  if (periods.chat !== null) {
    const rows = db.prepare(`SELECT m.id AS id, length(m.text) + COALESCE(length(m.activity), 0) + 64 AS bytes FROM lead_message m JOIN lead_thread th ON th.id = m.thread
      WHERE m.created_at < ?
        AND NOT EXISTS (SELECT 1 FROM team_message tm WHERE tm.message = m.id AND tm.status IN ('queued', 'running', 'uncertain'))
        AND NOT EXISTS (SELECT 1 FROM ${KEPT_QUEUE_ROW("m.id")})
        AND NOT EXISTS (SELECT 1 FROM mate_turn turn WHERE turn.id = m.turn AND turn.state IN ('queued', 'running'))
        AND NOT (th.scope_kind = 'task' AND NOT EXISTS (SELECT 1 FROM task_ref r WHERE r.external_id = th.scope_key AND ${finishedTask("r")}))
      ORDER BY m.id LIMIT ?`).all(cutoff(now, periods.chat), SWEEP_BATCH + 1);
    more.chat = rows.length > SWEEP_BATCH;
    items.chat = rows.slice(0, SWEEP_BATCH).map(row => ({ id: Number(row["id"]), bytes: Number(row["bytes"]) }));
    const crew = planCrewCleanup(store, cutoff(now,periods.chat), items.chat, SWEEP_BATCH);
    items.crew = crew.cleanup;
    more.chat ||= crew.more;
  }

  if (periods.notifications !== null) {
    // Never a lifecycle key: putting a task away resolves its progress updates, and deleting one of a family on its own
    // makes the producer reuse a key still in use and drop its next update (notification-retention.ts goes by family).
    const rows = db.prepare(`SELECT n.id AS id, length(n.subject) + length(n.body) + 64 AS bytes FROM notification n
      WHERE n.created_at < ? AND n.resolved_at IS NOT NULL AND NOT ${UNDER_LIFECYCLE_KEY("n")}
        AND NOT EXISTS (SELECT 1 FROM notification_delivery d WHERE d.notification = n.id AND d.claim_owner IS NOT NULL AND d.claim_expires_at > ?)
        AND NOT (n.resolved_at IS NULL AND n.task_ref IS NOT NULL AND NOT EXISTS (SELECT 1 FROM task_ref r WHERE r.id = n.task_ref AND ${finishedTask("r")}))
      ORDER BY n.id LIMIT ?`).all(cutoff(now, periods.notifications), now.toISOString(), SWEEP_BATCH + 1);
    more.notifications = rows.length > SWEEP_BATCH;
    items.notifications = rows.slice(0, SWEEP_BATCH).map(row => ({ id: Number(row["id"]), bytes: Number(row["bytes"]) }));
  }

  const counts = RETENTION_KINDS.map(({ kind }) => ({
    kind, days: periods[kind], count: items[kind].length,
    bytes: (items[kind] as { bytes: number }[]).reduce((sum, one) => sum + one.bytes, 0), more: more[kind],
  }));
  return { at: now.toISOString(), counts, items };
}

/** Bytes a folder holds, the retention note aside. */
async function folderBytes(dir: string): Promise<number> {
  let total = 0;
  let names: string[] = [];
  try { names = await readdir(dir); } catch { names = []; }
  for (const name of names) if (name !== RETENTION_NOTE) total += await treeBytesAsync(join(dir, name));
  return total;
}

/** `lifecycle`: the fixed notification retention's pass (notification-retention.ts), which runs whatever the periods. */
export type RetentionSweep = { at: string; counts: RetentionCount[]; freed: number; ledgerId: number | null; lifecycle?: NotificationLifecycleSweep };

/** Delete what the plan names (checking each again first) and write one ledger entry. Nothing to do when every kind is forever. */
export async function sweepRetention(store: Store, evidenceRoot: string, now: Date, actor = "worker", options: { reclaim?: boolean } = {}): Promise<RetentionSweep> {
  const periods = store.retentionPeriods();
  store.setServiceCursor(SWEEP_CURSOR, now.getTime(), now);
  // Progress updates and undeliverable legacy receipts go on a fixed rule, whatever the chosen periods.
  const lifecycle = sweepNotificationLifecycle(store, now);
  store.handle.prepare(`DELETE FROM turbo_step WHERE id IN (SELECT id FROM turbo_step
    WHERE state<>'pending' AND created_at<? ORDER BY created_at LIMIT ?)`)
    .run(new Date(now.getTime() - 90 * 86400_000).toISOString(), RETENTION_BATCH);
  // Stale agent-reported harness problems auto-resolve once their run ends + retention window.
  try { expireStaleHarnessProblems(store, now); } catch { /* advisory cleanup never blocks retention */ }
  // A family held over (too large for one sweep) is reported in the ledger too.
  const lifecycleDid = lifecycle.settled + lifecycle.pings + lifecycle.legacyCleared + lifecycle.deferred.families > 0;
  if (!lifecycleDid && RETENTION_KINDS.every(({ kind }) => periods[kind] === null)) return { at: now.toISOString(), counts: [], freed: 0, ledgerId: null, lifecycle };
  const plan = await retentionPlan(store, evidenceRoot, now, periods);
  const db = store.handle;
  const done: Record<RetentionKind, { count: number; bytes: number }> = { evidence: { count: 0, bytes: 0 }, checkouts: { count: 0, bytes: 0 }, chat: { count: 0, bytes: 0 }, notifications: { count: 0, bytes: 0 } };

  // Evidence: each run's folder is emptied and a note left, so its pages say why the files are gone.
  if (periods.evidence !== null) {
    const still = db.prepare(`SELECT 1 FROM run JOIN task_ref r ON r.id = run.task_ref WHERE run.id = ? AND run.finished_at IS NOT NULL AND run.finished_at < ? AND ${finishedTask("r")}`);
    const before = cutoff(now, periods.evidence);
    for (const one of plan.items.evidence) {
      if (still.get(one.run, before) === undefined) continue;
      const dir = join(evidenceRoot, String(one.run));
      try { if (!(await lstat(dir)).isDirectory()) continue; } catch { continue; }
      let freed = 0;
      let names: string[] = [];
      try { names = await readdir(dir); } catch { continue; }
      for (const name of names) {
        if (name === RETENTION_NOTE) continue;
        const bytes = await treeBytesAsync(join(dir, name));
        try { await rm(join(dir, name), { recursive: true, force: true }); freed += bytes; } catch { /* left for the next sweep */ }
      }
      try { writeFileSync(join(dir, RETENTION_NOTE), `Removed by the retention setting on ${now.toISOString().slice(0, 10)}.\n`, { mode: 0o600 }); } catch { /* the folder's emptiness says it */ }
      done.evidence.count++;
      done.evidence.bytes += freed;
    }
  }

  // Short transactions of at most RETENTION_BATCH rows each, never one for the whole sweep (up to 2,000 checkouts, chat
  // messages and notifications, with a folder check per checkout, held every other process's writes behind it). A
  // checkout's folder is looked at before the lock: its row goes only while it is still that released, unowned row.
  const goneCheckouts = periods.checkouts === null ? [] : plan.items.checkouts.filter(one => !existsSync(one.path));
  const forget = db.prepare("DELETE FROM worktree WHERE path = ? AND runner IS NULL AND released_at = ?");
  for (const batch of batches(goneCheckouts)) store.transact(() => {
    for (const one of batch) {
      if (Number(forget.run(one.path, one.releasedAt).changes) === 1) { done.checkouts.count++; done.checkouts.bytes += one.bytes; }
    }
  });
  if (periods.chat !== null) {
    const team = db.prepare("DELETE FROM team_message WHERE message = ? AND status NOT IN ('queued', 'running', 'uncertain')");
    const message = db.prepare(`DELETE FROM lead_message WHERE id = ? AND NOT EXISTS (SELECT 1 FROM team_message WHERE message = ?)
      AND NOT EXISTS (SELECT 1 FROM ${KEPT_QUEUE_ROW("lead_message.id")})`);
    const asked = db.prepare("SELECT turn FROM lead_message WHERE id = ? AND role = 'assistant' AND turn IS NOT NULL");
    const searchCopy = db.prepare("DELETE FROM memory_search WHERE kind = 'conversation' AND ref = ?");
    // The lead's question goes with the reply that asked it; its buttons then say it expired.
    const ask = db.prepare("DELETE FROM lead_ask WHERE turn = ? AND NOT EXISTS (SELECT 1 FROM lead_message WHERE turn = ? AND role = 'assistant')");
    const crew = crewPruner(store,cutoff(now,periods.chat),RETENTION_BATCH);
    for (const batch of batches(plan.items.chat)) store.transact(() => {
      for (const one of batch) {
        if (one.board !== undefined) {
          if (crew.post(one.board,one.id)) { done.chat.count++; done.chat.bytes += one.bytes; }
          continue;
        }
        team.run(one.id);
        const turn = asked.get(one.id)?.["turn"];
        if (Number(message.run(one.id, one.id).changes) === 1) {
          // Its search copy goes with it (search never shows words the store no longer keeps), and its timeline side rows.
          searchCopy.run(`message:${one.id}`);
          cascadeRemovedMessages(db, leadMessageKeys([one.id]));
          done.chat.count++; done.chat.bytes += one.bytes;
          if (turn !== undefined && turn !== null) ask.run(Number(turn), Number(turn));
        }
      }
    });
    if (plan.items.crew) crew.finish(plan.items.crew,now);
  }
  if (periods.notifications !== null) {
    const deliveries = db.prepare("DELETE FROM notification_delivery WHERE notification = ?");
    const outbound = db.prepare("DELETE FROM chat_message_ref WHERE notification = ?");
    const pushes = db.prepare("DELETE FROM push_delivery WHERE notification = ?");
    const notification = db.prepare("DELETE FROM notification WHERE id = ?");
    for (const batch of batches(plan.items.notifications)) store.transact(() => {
      for (const one of batch) {
        deliveries.run(one.id); outbound.run(one.id); pushes.run(one.id);
        if (Number(notification.run(one.id).changes) === 1) { done.notifications.count++; done.notifications.bytes += one.bytes; }
      }
    });
  }

  const counts = plan.counts.map(one => ({ ...one, count: done[one.kind].count, bytes: done[one.kind].bytes }));
  const freed = counts.reduce((sum, one) => sum + one.bytes, 0) + lifecycle.bytes;
  const removed = freed > 0 || counts.some(one => one.count > 0) || lifecycle.pings + lifecycle.legacyCleared > 0;
  const what = [counts.filter(one => one.count > 0).map(countWords).join(", "), lifecycleWords(lifecycle)].filter(Boolean).join("; ");
  const detail = what === "" ? "nothing was due" : freed > 0 ? `${what}; about ${bytesWords(freed)} freed` : what;
  const ledgerId = store.recordAction({ at: now.toISOString(), actor, repo: null, taskId: null, runId: null, action: "retention sweep", outcome: removed ? "removed" : lifecycle.settled > 0 ? "changed" : "nothing due", source: "policy", detail });
  // `reclaim: false` (the service's housekeeping thread): no VACUUM, which holds the write lock for seconds.
  if (options.reclaim !== false) reclaimDatabase(store.handle, "retention");
  return { at: now.toISOString(), counts, freed, ledgerId, lifecycle };
}

/** Whether a day has passed since the last sweep. */
function retentionDue(store: Store, now: Date): boolean {
  return now.getTime() - store.serviceCursor(SWEEP_CURSOR) >= SWEEP_EVERY_MS;
}

/** The daily sweep, when it's due: one worker takes it (the cursor moves in the same transaction). */
export async function dailyRetention(store: Store, evidenceRoot: string, now: Date, options: { reclaim?: boolean } = {}): Promise<RetentionSweep | null> {
  const mine = store.transact(() => {
    if (!retentionDue(store, now)) return false;
    store.setServiceCursor(SWEEP_CURSOR, now.getTime(), now);
    return true;
  });
  return mine ? sweepRetention(store, evidenceRoot, now, "worker", options) : null;
}

export function lastSweepAt(store: Store): string | null {
  const at = store.serviceCursor(SWEEP_CURSOR);
  return at === 0 ? null : new Date(at).toISOString();
}

const NOUNS: Record<RetentionKind, [string, string]> = {
  evidence: ["run's evidence", "runs' evidence"],
  checkouts: ["checkout record", "checkout records"],
  chat: ["chat message", "chat messages"],
  notifications: ["notification", "notifications"],
};

export function countWords(one: Pick<RetentionCount, "kind" | "count">): string {
  return `${one.count} ${NOUNS[one.kind][one.count === 1 ? 0 : 1]}`;
}

/** "3 runs' evidence, 120 chat messages; about 41 MB freed", or "nothing was due". */
export function sweepWords(counts: readonly RetentionCount[], freed: number): string {
  const parts = counts.filter(one => one.count > 0).map(countWords);
  return parts.length === 0 ? "nothing was due" : `${parts.join(", ")}; about ${bytesWords(freed)} freed`;
}

/** Rows a retention transaction removes at most. */
const RETENTION_BATCH = 100;
function batches<T>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let at = 0; at < items.length; at += RETENTION_BATCH) out.push(items.slice(at, at + RETENTION_BATCH));
  return out;
}
