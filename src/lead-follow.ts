/** Durable crew updates for the built-in lead. Idle scans use no model.
 * The lead is an ordinary consumer of the assignment inbox: its scan records
 * status events under its follow grant (assignment-status.ts), and it reads
 * and acknowledges them through the same saved pages every coordinator uses
 * (assignment-delivery.ts). Replays reuse the saved lead request; they never
 * dispatch a task. */
import { automaticTitle } from './lead-display.js';
import { createHash } from 'node:crypto';
import { backgroundWrites, lastingWrites, LEAD_FOLLOW_MESSAGE, type Store, type LeadSession, type LeadThread, type ChatConfig } from './store.js';
import { isDatabaseBusy } from './db-tuning.js';
import { ceilingDigestOf, isVerifiedApprover, reproveApprover, verifyApproverStanding, type VerifiedApprover } from './principal.js';
import { assignmentOf, type AssignmentSnapshot } from './assignment.js';
import { ASSIGNMENT_STATUS_ACTION, ASSIGNMENT_STATUS_BASELINE, followActor, followStatusCurrent, LEAD_WAKE_STATES, noteFollowStatus, type FollowStatusOverride } from './assignment-status.js';
import { acknowledgeLeadFollowDelivery, leadFollowInbox, type AssignmentDeliveryEvent } from './assignment-delivery.js';
import { diagnoseTaskDispatch } from './dispatch.js';
import { sweepLine, sweepTable } from './lead-sweep.js';
import { leadTriedSince } from './lead-try-again.js';
import { publicChatText } from './chat-display.js';
import { runLeadTurn, type LeadTurnInput, type LeadTurnOutcome } from './lead.js';
import { updateAdmissionPaused } from './update-gate.js';
import { checkLeadCommitments, commitmentMetLine, getCommitment, type Commitment } from './lead-commitments.js';
import { moveSweepCursor, OBSERVE_ROUNDS, OwnWrites, sweepIfMovedAsync, writeObserved } from './sweep-gate.js';
import { openStalledNotification } from './dispatch-skip.js';
import { WORKSPACE_REVISION_KEY } from './workspace-revision.js';
import { loopSlicer } from './loop-yield.js';
import { WakePoker, wakeHubFor } from './wake-hub.js';
import {
  hasFreshPendingWorkerDoneReceipts,
  latestWorkerDoneReceiptForRun,
  readWorkerDoneReceiptsAfter,
  reconstructPendingWorkerDoneReceipts,
  type WorkerDoneCheckSummary,
} from './worker-receipt.js';

const CONFIG = 'lead follow configured';
/** What follow status reads while nothing is waiting on the lead. */
const FOLLOW_READY = 'The lead will respond when a result or decision is ready, or a task is cancelled.';
const WAITING = 'Crew updates are waiting:';
const FAILED = `${WAITING} the last update check failed`;
/** The built-in lead's one inbox per grant. */
const CONSUMER = 'lead';

/** Added when an update holds stuck work: the lead tries before the person has to. */
const STUCK_FIRST = `\nFor stuck work, first read why it stopped (get_task). If another try could work, call try_stuck_again with its active id and what to do differently, and say in one line that you did. Leave it to the person when it needs their choice, sign-in, money or a changed plan, or when the same cause would stop it again; say what it needs.`;

const COMMITMENT_WINDOW_MS = 24 * 60 * 60_000;
const COMMITMENT_BATCH_LIMIT = 5;
/** Per-grant wake markers in action_ledger; the outcome names the item (`commitment:<id>`). */
const WAKE_RETRY = "lead wake retry:";
const WAKE_DONE = "lead wake done:";
const SKIPPED_DISPATCH_CODES = new Set([
  'needs-project', 'needs-scope', 'needs-agent-profile', 'missing-requirement',
  'agent-not-installed', 'signed-out', 'no-worker-registered', 'terminal-dependency', 'storage-blocked',
  'launch-blocked',
]);
const STALLED_DISPATCH_CODES = new Set([
  'no-worker-online', 'watch-stalled', 'provider-quota', 'plan-stopped',
  'planning-stopped', 'failed', 'vanished-run', 'review-exhausted', 'stopped',
]);
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
type Grant = { id: number; at: string; actor: string; session: number; thread: number; generation: number; repos: string[]; enabled: boolean };

export function configureLeadFollow(store: Store, who: VerifiedApprover, session: LeadSession, thread: LeadThread, enabled: boolean, now: Date): boolean {
  if (!isVerifiedApprover(who) || !reproveApprover(store, who).ok || session.approver !== who.name || thread.approver !== who.name ||
    session.approverGeneration !== who.generation || !who.acceptsCeiling(session.ceilingDigest) || !who.acceptsHistory(thread.ceilingDigest) ||
    !liveBinding(store, who, session.id, thread.id) ||
    who.repos.some(repo => !store.accountCanAccess(who.name, repo))) return false;
  // A grant owns its inbox, baseline and delivery receipts. Reapplying the
  // same setting must not make every outstanding stall a first sighting.
  const previous = grantFor(store, who.name);
  if (enabled && previous?.enabled && previous.generation === who.generation && previous.session === session.id &&
      previous.thread === thread.id && ceilingDigestOf(previous.repos) === who.ceilingDigest) return true;
  store.recordAction({ at: now.toISOString(), actor: who.name, repo: null, taskId: null, runId: null,
    action: CONFIG, source: 'work', outcome: JSON.stringify({ version: 1, session: session.id, thread: thread.id, generation: who.generation, repos: who.repos, enabled }) });
  return true;
}

/** Carry the owner's follow preference onto a new conversation: if their latest grant is enabled,
 * or there is none and `start` is true, record a fresh grant bound to the new session and thread.
 * An earlier explicit off (`enabled: false`) stays off unless `start` is 'explicit-on': the person's
 * choice made while starting this conversation wins over the inherited preference. 'explicit-off'
 * records a disabled grant bound to the new conversation, so later starts inherit off. */
export function carryLeadFollow(store: Store, who: VerifiedApprover, session: LeadSession, thread: LeadThread, start: LeadFollowStart, now: Date): boolean {
  if (!isVerifiedApprover(who)) return false;
  return store.transact(() => {
    if (start === 'explicit-off') { configureLeadFollow(store, who, session, thread, false, now); return false; }
    const latest = grantFor(store, who.name);
    if (start !== 'explicit-on' && (latest !== null ? !latest.enabled : !start)) return false;
    return configureLeadFollow(store, who, session, thread, true, now);
  });
}
export type LeadFollowStart = boolean | 'explicit-on' | 'explicit-off';

/** The start form's initial follow choice: the owner's latest grant, or on when they have none. */
export function leadFollowStartDefault(store: Store, actor: string): boolean {
  return grantFor(store, actor)?.enabled ?? true;
}

/** Surface snapshots never establish session/thread ownership. */
function liveBinding(store: Store, who: VerifiedApprover, sessionId: number, threadId: number) {
  const session = store.getLeadSession(sessionId), thread = store.getLeadThread(threadId);
  return session && thread && session.approver === who.name && thread.approver === who.name &&
    session.approverGeneration === who.generation && who.acceptsCeiling(session.ceilingDigest) && who.acceptsHistory(thread.ceilingDigest) &&
    session.endedAt === null && thread.closedAt === null ? { session, thread } : null;
}

function readGrant(row: Record<string, unknown> | undefined): Grant | null {
  if (!row) return null;
  try {
    const value = JSON.parse(String(row['outcome']));
    if (value.version !== 1 || !Number.isSafeInteger(value.session) || !Number.isSafeInteger(value.thread) || !Number.isSafeInteger(value.generation) ||
      typeof value.enabled !== 'boolean' || !Array.isArray(value.repos) || value.repos.length > 100 || !value.repos.every((repo: unknown) => typeof repo === 'string')) return null;
    return { id: Number(row['id']), at: String(row['at']), actor: String(row['actor']), session: value.session, thread: value.thread, generation: value.generation, repos: value.repos, enabled: value.enabled };
  } catch { return null; }
}
const grantFor = (store: Store, actor: string) => readGrant(store.handle.prepare("SELECT * FROM action_ledger WHERE actor=? AND action=? AND source='work' ORDER BY id DESC LIMIT 1").get(actor, CONFIG));

export function leadFollowStatus(store: Store, actor: string, admitted?: readonly string[]) {
  const grant = grantFor(store, actor);
  if (!grant?.enabled || !authorized(store, grant, admitted ?? grant.repos)) return { enabled: false, detail: 'Automatic crew updates are off.' };
  const row = store.handle.prepare("SELECT outcome FROM action_ledger WHERE actor=? AND action=? AND source='work' ORDER BY id DESC LIMIT 1").get(actor, `lead delivery status:${grant.id}`);
  return { enabled: true, detail: row ? String(row['outcome']) : FOLLOW_READY };
}

function authorized(store: Store, grant: Grant, admitted: readonly string[]) {
  const latest = grantFor(store, grant.actor);
  if (latest?.id !== grant.id || !latest.enabled ||
    grant.repos.some(repo => !admitted.includes(repo) || !store.accountCanAccess(grant.actor, repo))) return null;
  const proved = verifyApproverStanding(store, grant.actor, grant.generation, grant.repos, "personal");
  if (!proved.ok) return null;
  const binding = liveBinding(store, proved.who, grant.session, grant.thread);
  return binding ? { who: proved.who, ...binding } : null;
}

/** Map a dispatch skip or stall onto a follow-only state when the task is not awaiting a human decision id. */
function dispatchStallOverride(store: Store, a: AssignmentSnapshot, grant: Grant, now: Date): FollowStatusOverride | undefined {
  if (a.state !== 'working' && a.state !== 'needs-decision') return undefined;
  if (a.primaryAction?.target.decisionId != null) return undefined;
  const diagnosis = diagnoseTaskDispatch(store, a.activeTaskId, now, grant.repos);
  if (diagnosis === null) return undefined;
  const state = SKIPPED_DISPATCH_CODES.has(diagnosis.code) ? 'skipped' : STALLED_DISPATCH_CODES.has(diagnosis.code) ? 'stalled' : null;
  if (state === null) return undefined;
  const detail = diagnosis.code === 'storage-blocked' && diagnosis.nextAt !== null
    ? diagnosis.detail.replace(/ It tries again on its own [^.]+(\.)?$/, '')
    : diagnosis.detail;
  const raw = detail && detail !== diagnosis.summary ? `${diagnosis.summary}: ${detail}` : diagnosis.summary;
  return { state, detail: publicChatText(raw, 400) };
}

/** Observe bounded pages; first sight of work that has not moved since follow
 * was enabled is only a baseline (unless dispatch reads it as stalled or skipped), recorded so the next change is compared to it. Every later transition — cancellation too —
 * becomes an immutable status event in the grant's own inbox. */
async function observe(input: LeadFollowInput, grant: Grant, now: Date): Promise<void> {
  const { store } = input, root = input.evidenceRoot;
  // Reconstruct any done receipts whose initial emission failed so the assignment sweep never loses a finished run.
  reconstructPendingWorkerDoneReceipts(store, root, grant.repos, now);
  const cursor = `lead:${grant.id}:scan`;
  const roots = store.handle.prepare(`SELECT id,external_id FROM task_ref WHERE backend='built-in' AND revision_of IS NULL
    AND repo IN (SELECT value FROM json_each(?)) AND id>? ORDER BY id LIMIT 50`).all(JSON.stringify(grant.repos), store.serviceCursor(cursor));
  // Each root is projected with no write lock held (its artifact and folder checks included): on a read worker when the
  // console has them (read-executor.ts), never on the console's event loop, and otherwise here with a turn between roots.
  // Only a root whose status changed is written, in a short transaction of its own that projects nothing (sweep-gate.ts
  // writeObserved). The whole page in one transaction held the write lock 1-7 s every 5 s on the live service.
  let pending = roots.map(row => String(row['external_id']));
  // This scan's own status events change no other root's reading: a root read before one of them still stands after it.
  const own = new OwnWrites();
  for (let round = 0; round < OBSERVE_ROUNDS && pending.length > 0; round++) {
    const observed = input.observe !== undefined
      ? await input.observe({ grant, now: now.toISOString(), root, ids: pending })
      : await leadObservationsHere(store, grant, now, root, pending);
    const moved: string[] = [];
    for (const one of observed) {
      if (one.seen === null || followStatusCurrent(store, grant.id, one.seen.assignment, one.seen.override)) continue;
      const seen = one.seen;
      // A commit since it was read: read it again (outside the lock) on the next round.
      let at = -1;
      // Saved only while the grant still stands (read again inside the transaction): access revoked during the scan
      // saves nothing it read under the old grant.
      const written = writeObserved(store, one.revision, seen, value => { if (authorized(store, grant, input.repos()) !== null) noteFollowStatus(store, grant.id, value.assignment, now, value.action, value.override); },
        current => { at = current; return own.stands(one.revision, current); });
      if (written) own.wrote(store, at); else moved.push(one.externalId);
    }
    pending = moved;
  }
  // The page's position once every root on it is recorded; a root still moving keeps the page for the next pass (each
  // status is written once per distinct state, so a root seen twice adds nothing).
  if (pending.length === 0) moveSweepCursor(store, cursor, roots.length < 50 ? 0 : Number(roots.at(-1)!['id']), now);
}

/** One root as a read worker (or leadObservationsHere) saw it: the workspace revision before its read, and what observe
 * would record (null: nothing). */
export type LeadObservation = { externalId: string; revision: number; seen: ReturnType<typeof observation> };
/** The job a read worker runs for observe (read-executor.ts 'lead-observations'). */
export type LeadObservationJob = { grant: Grant; now: string; root: string; ids: string[] };

/** observe's reads for these roots, each after the revision it was read at. Reads only (a read worker's connection
 * refuses writes). */
export function leadObservations(store: Store, job: LeadObservationJob): LeadObservation[] {
  const now = new Date(job.now);
  return job.ids.map(externalId => {
    const revision = store.serviceCursor(WORKSPACE_REVISION_KEY);
    return { externalId, revision, seen: observation(store, job.grant, now, job.root, externalId) };
  });
}

/** leadObservations on this connection, a root at a time with the event loop's turn between them. */
async function leadObservationsHere(store: Store, grant: Grant, now: Date, root: string, ids: readonly string[]): Promise<LeadObservation[]> {
  const slice = loopSlicer();
  const out: LeadObservation[] = [];
  for (const id of ids) { await slice(); out.push(...leadObservations(store, { grant, now: now.toISOString(), root, ids: [id] })); }
  return out;
}

/** What observe would record for one root: its assignment, whether it is news or a baseline, and any dispatch
 * override. Reads only. */
function observation(store: Store, grant: Grant, now: Date, root: string, externalId: string) {
  const a = assignmentOf(store, externalId, now, { principal: 'operator', repos: grant.repos }, root);
  if (!a || !a.repo) return null;
  const since = baselineOf(store, grant);
  const seen = store.handle.prepare("SELECT 1 FROM action_ledger WHERE task_id=? AND action IN (?,?) AND source='work' AND actor=? LIMIT 1")
    .get(a.rootId, ASSIGNMENT_STATUS_ACTION, ASSIGNMENT_STATUS_BASELINE, followActor(grant.id)) !== undefined;
  const undelivered = !seen && store.handle.prepare("SELECT 1 FROM action_ledger WHERE actor=? AND action=? AND task_id=? AND source='work' AND id>? LIMIT 1")
    .get(grant.actor, `lead update:${grant.id}`, a.rootId, store.serviceCursor(`lead:${grant.id}:events`)) !== undefined;
  // A worker going offline can stall old work without a task write. An already
  // failed task, though, has a dated transition. Don't replay it on first sight.
  const override = dispatchStallOverride(store, a, grant, now);
  const task = store.getTask(a.activeTaskId);
  const failed = a.primaryAction?.target.decisionId == null && task?.state === 'failed';
  // A reconstructed receipt, new stall reminder or changed diagnostic for
  // an old failed attempt does not date the failure. Use the task/run itself.
  const run = failed ? a.attempts.find(one => one.taskId === a.activeTaskId)?.runId : null;
  const failureAt = run == null ? task?.updatedAt : store.getRun(run)?.finishedAt ?? task?.updatedAt;
  if (failed && failureAt && failureAt < since) return { assignment: a, action: ASSIGNMENT_STATUS_BASELINE as typeof ASSIGNMENT_STATUS_BASELINE, override };
  const needsAttention = !failed && (a.state === 'stalled' || override !== undefined);
  const action: typeof ASSIGNMENT_STATUS_ACTION | typeof ASSIGNMENT_STATUS_BASELINE = needsAttention || seen || undelivered || changedSince(store, a, since) ? ASSIGNMENT_STATUS_ACTION : ASSIGNMENT_STATUS_BASELINE;
  return { assignment: a, action, override };
}

/** Scope, question, result and completion writes do not necessarily update
 * task.updated_at. A transition between enabling follow and the first scan
 * must not be mistaken for a pre-existing baseline. */
function changedSince(store: Store, a: AssignmentSnapshot, since: string): boolean {
  const scope = store.getScope(a.activeTaskId);
  const decision = a.primaryAction?.target.decisionId ?? null;
  const question = decision === null ? null : store.getDecision(decision);
  const ref = store.lookupRef(a.activeTaskId);
  const stalledAt = ref === null ? null : openStalledNotification(store, ref.id)?.createdAt ?? null;
  return [store.getTask(a.activeTaskId)?.updatedAt, scope?.proposedAt, scope?.approvedAt,
    question?.createdAt, a.completion?.at, stalledAt, ...a.attempts.map(attempt => attempt.runId === null ? null : store.getRun(attempt.runId)?.finishedAt)]
    .some(at => typeof at === 'string' && at >= since);
}

/** When follow began counting news: the grant itself, or, for a grant that
 * predates this inbox, the newest crew update its old private batches actually
 * handed the lead — that is not news again. Updates recorded past that point
 * were never received, so observe still treats their tasks as news. */
function baselineOf(store: Store, grant: Grant): string {
  const received = store.serviceCursor(`lead:${grant.id}:events`);
  if (received === 0) return grant.at;
  const row = store.handle.prepare("SELECT at FROM action_ledger WHERE id<=? AND actor=? AND action=? AND source='work' ORDER BY id DESC LIMIT 1")
    .get(received, grant.actor, `lead update:${grant.id}`);
  return row !== undefined && String(row['at']) > grant.at ? String(row['at']) : grant.at;
}

/** Observe only the targeted roots named by new worker done receipts (O(receipts), never a 50-root poll). */
async function consumeWorkerDoneReceipts(
  input: LeadFollowInput,
  grant: Grant,
  now: Date,
): Promise<void> {
  const { store } = input, root = input.evidenceRoot;
  // Recover any pending receipts that failed initial build/store before reading the receipt stream.
  reconstructPendingWorkerDoneReceipts(store, root, grant.repos, now);
  const cursor = `lead:${grant.id}:receipts`;
  const floor = Math.max(store.serviceCursor(cursor), grant.id);
  const { maxId, receipts } = readWorkerDoneReceiptsAfter(store, floor, grant.repos);
  let pending = [...new Set(receipts.map(one => one.receipt.rootId))];
  const own = new OwnWrites();
  for (let round = 0; round < OBSERVE_ROUNDS && pending.length > 0; round++) {
    const observed = input.observe !== undefined
      ? await input.observe({ grant, now: now.toISOString(), root, ids: pending })
      : await leadObservationsHere(store, grant, now, root, pending);
    const moved: string[] = [];
    for (const one of observed) {
      if (one.seen === null || followStatusCurrent(store, grant.id, one.seen.assignment, one.seen.override)) continue;
      const seen = one.seen;
      let at = -1;
      // Recovery may emit a receipt long after the underlying failure.
      const written = writeObserved(store, one.revision, seen, value => {
        if (authorized(store, grant, input.repos()) !== null) noteFollowStatus(store, grant.id, value.assignment, now, value.action, value.override);
      }, current => { at = current; return own.stands(one.revision, current); });
      if (written) own.wrote(store, at); else moved.push(one.externalId);
    }
    pending = moved;
  }
  if (pending.length === 0 && maxId > floor) moveSweepCursor(store, cursor, maxId, now);
}

/** Whether any enabled lead follow grant has unread worker done receipts or fresh pending intents waiting (O(grants) indexed check). */
export function hasUnreadWorkerDoneReceipts(store: Store): boolean {
  for (const grant of enabledGrants(store)) {
    const floor = Math.max(store.serviceCursor(`lead:${grant.id}:receipts`), grant.id);
    if (readWorkerDoneReceiptsAfter(store, floor, grant.repos, 1).receipts.length > 0) return true;
    if (hasFreshPendingWorkerDoneReceipts(store, grant.repos)) return true;
  }
  return false;
}

/** What wakes the lead from one page: each task's latest result, question, completion or cancellation, enriched with its typed worker done receipt when present. */
function wakeUpdates(store: Store, events: readonly AssignmentDeliveryEvent[]) {
  const latest = new Map<string, {
    id: number; task: string; active: string; repo: string; title: string; state: string; detail: string;
    result: number | null; checks: string | null; decision: number | null; run: number | null; action: string | null;
    receipt?: { outcome: "succeeded" | "failed"; files: string[]; checks: WorkerDoneCheckSummary; runId: number };
  }>();
  for (const event of events) {
    if ('unavailable' in event) continue;
    // A newer non-waking transition resolves a previous stall on this page.
    if (!LEAD_WAKE_STATES.includes(event.assignment.state)) { latest.delete(event.assignment.rootId); continue; }
    const a = event.assignment;
    const receipt = a.runId != null ? latestWorkerDoneReceiptForRun(store, a.runId) : null;
    latest.set(a.rootId, {
      id: event.id, task: a.rootId, active: a.activeTaskId, repo: event.project, title: a.title.slice(0, 200), state: a.state, detail: a.detail.slice(0, 400),
      run: a.runId, action: a.primaryAction?.code ?? null, result: a.result?.runId ?? null, checks: a.result?.checks.status ?? null, decision: a.primaryAction?.target.decisionId ?? null,
      ...(receipt === null ? {} : { receipt: { outcome: receipt.outcome, files: receipt.files, checks: receipt.checks, runId: receipt.runId } }),
    });
  }
  return [...latest.values()].sort((a, b) => priority(a.state) - priority(b.state) || a.id - b.id);
}

function priority(state: string): number {
  if (["needs-decision", "stalled", "skipped"].includes(state)) return 0;
  return state === "ready-to-check" || state === "complete" ? 1 : 2;
}

/** Updates that only report an end: nothing in them waits on the person or the lead. An explicit list, so a state added
 * later keeps its lead turn until someone decides otherwise. */
const ROUTINE_STATES: readonly string[] = ["complete", "cancelled"];

/** A page of only routine updates, said in Toolroll's own words: one line, and the tasks by name under it. */
function routineDigest(updates: ReturnType<typeof wakeUpdates>): { fold: string; text: string } | null {
  if (updates.length === 0 || !updates.every(one => ROUTINE_STATES.includes(one.state))) return null;
  const finished = updates.filter(one => one.state === "complete").length, cancelled = updates.length - finished;
  const tasks = (n: number) => `${n} ${n === 1 ? "task" : "tasks"}`;
  const fold = [finished ? `${tasks(finished)} finished` : "", cancelled ? `${finished ? cancelled : tasks(cancelled)} cancelled` : ""].filter(Boolean).join(", ");
  return { fold, text: updates.map(one => `${plainLine(one.title, 200)} — ${one.state === "complete" ? "finished" : "cancelled"}`).join("\n") };
}

/** The lead's follow status line, written once per distinct status. */
const lastDeliveryStatus = (store: Store, grant: Grant) =>
  store.handle.prepare("SELECT outcome FROM action_ledger WHERE actor=? AND action=? ORDER BY id DESC LIMIT 1").get(grant.actor, `lead delivery status:${grant.id}`)?.['outcome'];
function noteDeliveryStatus(store: Store, grant: Grant, status: string, now: Date): void {
  if (lastDeliveryStatus(store, grant) !== status) store.recordAction({ at: now.toISOString(), actor: grant.actor, repo: null, taskId: null, runId: null, action: `lead delivery status:${grant.id}`, outcome: status, source: 'work' });
}

const enabledGrants = (store: Store): Grant[] => store.handle.prepare("SELECT a.* FROM action_ledger a WHERE a.action=? AND a.source='work' AND a.id=(SELECT MAX(b.id) FROM action_ledger b WHERE b.actor=a.actor AND b.action=a.action AND b.source=a.source) ORDER BY a.id")
  .all(CONFIG).map(readGrant).filter((one): one is Grant => one !== null && one.enabled);

const failureStatus = (error: unknown) =>
  `${FAILED} (${publicChatText(error instanceof Error ? error.message : String(error), 200)}). It retries in a few seconds.`;

/** With no page left unacknowledged, an earlier fault or refusal is no longer waiting. */
function settle(store: Store, grant: Grant, now: Date): void {
  if (String(lastDeliveryStatus(store, grant) ?? '').startsWith(WAITING)) noteDeliveryStatus(store, grant, FOLLOW_READY, now);
}

/** A follow pass that failed outright says so where each enabled conversation reads its follow status. */
export function recordLeadFollowFailure(store: Store, error: unknown, now: Date): void {
  // A busy database is no failure: the next pass, seconds away, reads the same saved changes.
  if (isDatabaseBusy(error)) return;
  backgroundWrites(store, () => {
    for (const grant of enabledGrants(store)) noteDeliveryStatus(store, grant, failureStatus(error), now);
  });
}

export type LeadFollowInput = {
  store: Store; repos: () => readonly string[]; evidenceRoot: string; clock?: () => Date;
  provider: () => { config: ChatConfig; key: string | null } | null;
  live?: {
    begin: (thread: number, turn: number) => NonNullable<LeadTurnInput["onProgress"]>;
    end: (thread: number, ok: boolean, progress: NonNullable<LeadTurnInput["onProgress"]>) => void;
  };
  runTurn?: (input: LeadTurnInput) => Promise<LeadTurnOutcome>;
  subscriptionRunner?: LeadTurnInput['subscriptionRunner']; fetcher?: typeof fetch;
  /** The console's read workers (read-executor.ts): observe's projections run there, off the console's event loop. */
  observe?: (job: LeadObservationJob) => Promise<LeadObservation[]>;
  /** "receipt": wake-triggered pass that consumes only targeted worker done receipts (zero 50-root scan). "sweep" (default): full fallback sweep. */
  trigger?: "receipt" | "sweep";
  /** Give the lead routine pages too instead of folding them (routineDigest). Only tests of the inbox itself set it: a
   * cancelled task is their cheapest update. */
  leadReadsRoutine?: boolean;
};

export function runLeadFollowPass(input: LeadFollowInput): Promise<void> {
  return backgroundWrites(input.store, () => followPass(input));
}

async function followPass(input: LeadFollowInput): Promise<void> {
  const { store } = input, clock = input.clock ?? (() => new Date());
  // Turns past their deadline are settled first, even while an update drains (it waits on them) and in the demo: no
  // page visit does it any more (docs/plans/get-side-effects.md). Nothing new starts below while either holds.
  store.sweepStaleLeadTurns(clock());
  if (store.isDemo() || updateAdmissionPaused(store.raw())) return;
  // The lead's own promises are kept whether or not automatic crew updates are on: no model, one line when met.
  checkLeadCommitments(store, clock(), input.evidenceRoot);
  for (const grant of enabledGrants(store)) {
    // One conversation's fault never holds up another's updates, and it is said where follow status is read.
    try { await followGrant(input, grant, clock); } catch (error) { if (!isDatabaseBusy(error)) noteDeliveryStatus(store, grant, failureStatus(error), clock()); }
  }
}

/** A page's updates for sweep children, grouped: one line per sweep with its table, so the lead says one line each. */
function sweepGroups(store: Store, grant: Grant, updates: ReturnType<typeof wakeUpdates>, now: Date) {
  const groups = new Map<number, { sweep: number; title: string; table: string; line: string; items: string[] }>();
  for (const update of updates) {
    const sweep = store.sweepOfTask(update.task);
    if (sweep === null) continue;
    const table = sweepTable(store, sweep.id, now, grant.repos);
    if (table === null) continue;
    const group = groups.get(sweep.id) ?? { sweep: sweep.id, title: table.title, table: `/sweeps/${sweep.id}`, line: sweepLine(table), items: [] };
    group.items.push(update.task);
    groups.set(sweep.id, group);
  }
  return [...groups.values()];
}

async function followGrant(input: LeadFollowInput, grant: Grant, clock: () => Date): Promise<void> {
  const clear = await followInbox(input, grant, clock);
  if (clear) await followCommitments(input, grant, clock);
}

/**
 * Wake-driven listener for Lead follow (Wave 2 — "Wake, don't poll"): watches `store.wakeSeq()` through the shared
 * `WakeHub` and wakes Lead immediately whenever a worker records a typed done receipt, instead of waiting on a poll.
 */
export function startLeadFollowWake(args: {
  store: Store;
  shouldStop: () => boolean;
  onReceiptWake: () => Promise<void>;
  onError?: (error: unknown) => void;
}): { stop: () => Promise<void> } {
  const hub = wakeHubFor(args.store);
  const poker = new WakePoker();
  let stopped = false;
  const loop = (async () => {
    while (!stopped && !args.shouldStop()) {
      const baseline = args.store.wakeSeq();
      try {
        if (hasUnreadWorkerDoneReceipts(args.store)) {
          await args.onReceiptWake();
        }
      } catch (error) {
        try { args.onError?.(error); } catch { /* never create an unhandled rejection */ }
      }
      if (stopped || args.shouldStop()) break;
      try {
        await hub.changed({
          baseline,
          deadline: Date.now() + 60_000,
          until: () => stopped || args.shouldStop(),
          poker,
        });
      } catch (error) {
        if (stopped || args.shouldStop()) break;
        try { args.onError?.(error); } catch { /* ignore */ }
      }
    }
  })();
  return {
    stop: async () => {
      stopped = true;
      poker.poke();
      await loop;
    },
  };
}

/** Handle one inbox page for a grant. Returns true when no wake turn is still pending/refused on this session. */
async function followInbox(input: LeadFollowInput, grant: Grant, clock: () => Date): Promise<boolean> {
  const { store } = input;
  const access = authorized(store, grant, input.repos());
  if (!access || updateAdmissionPaused(store.raw())) return false;
  const now = clock();
  await consumeWorkerDoneReceipts(input, grant, now);
  if (input.trigger !== "receipt") {
    await sweepIfMovedAsync(store, `lead:${grant.id}:scan`, now, () => observe(input, grant, now));
  }
  // The timer and a worker's receipt each start a pass, and both record what changed. Only one answers a page at a
  // time: a second must not add changes to a page the first is about to answer. The request id also names the page's
  // end, so another process can't either.
  const busy = following.get(store) ?? new Set<number>();
  if (busy.has(grant.id)) return false;
  following.set(store, busy.add(grant.id));
  try { return await answerInbox(input, grant, clock); } finally { busy.delete(grant.id); }
}
const following = new WeakMap<Store, Set<number>>();

async function answerInbox(input: LeadFollowInput, grant: Grant, clock: () => Date): Promise<boolean> {
  const { store } = input;
  // Leave the page unissued while the person waits. Further changes can
  // then join it instead of triggering a second reply to a stale page.
  // openLeadTurn rechecks the backlog atomically at actual admission.
  if (store.liveLeadTurnFor(grant.actor) || store.handle.prepare(
    "SELECT 1 FROM lead_queue WHERE approver=? AND status IN ('queued','running') LIMIT 1"
  ).get(grant.actor)) return false;
  const page = store.transact(() => {
    if (!authorized(store, grant, input.repos())) return null;
    return leadFollowInbox(store, grant, { consumer: CONSUMER, canExtend: (batch, through) => {
      const retry = retryMarked(store, grant, batch);
      const request = wakeRequest({ grant: grant.id, batch, through }, retry);
      return !store.leadRequestReceipt(grant.session, request);
    } }, clock());
  });
  if (page === null) return false;
  if (!page.ok) { noteDeliveryStatus(store, grant, `Crew updates are waiting: ${page.message}`, clock()); return false; }
  const batch = page.batch;
  if (batch.id === null) { settle(store, grant, clock()); return true; }
  const batchId = batch.id;
  const began = clock();
  const acknowledge = (status: string | null, turnStopped: boolean, digest: ReturnType<typeof routineDigest> = null) => store.transact(() => {
    // A question may have started while the provider was closing. Leave its answer room to post first.
    if (!authorized(store, grant, input.repos()) || store.liveLeadTurnFor(grant.actor)) return false;
    // Concurrent passes may finish the same receipt, but ACK once.
    const acked = acknowledgeLeadFollowDelivery(store, grant, { consumer: CONSUMER, batchId, through: batch.nextCursor }, clock());
    if (!acked.ok || acked.alreadyAcknowledged) return acked.ok;
    if (status === null) { settle(store, grant, clock()); return true; }
    noteDeliveryStatus(store, grant, status, clock());
    if (turnStopped) store.appendLeadMessage({ thread: grant.thread, turn: null, role: 'assistant',
      text: ["The lead couldn’t summarize these changes.", ...updates.map(one => `${plainLine(one.title, 200)} — ${plainLine(one.detail, 400)}`)].join("\n"), activity: automaticTitle(updates.length) }, clock());
    // Its own activity, not a numbered update: a routine line never folds away an earlier update that still needs the person.
    if (digest) store.appendLeadMessage({ thread: grant.thread, turn: null, role: 'assistant', text: digest.text, activity: automaticTitle(),
      work: JSON.stringify({ v: 1, ms: 0, parts: [], fold: digest.fold }) }, clock());
    // Work the lead set going again in this turn no longer waits for the person.
    const first = updates.find(one => !leadTriedSince(store, one.active, began));
    if (first && priority(first.state) < 2) store.enqueueNotification({
      dedupeKey: `lead-update:${grant.id}:${batchId}`, recipient: grant.actor, body: "", source: { installation: true },
      ...(priority(first.state) === 0 ? { kind: "lead-update", pushClass: "attention" as const, subject: "Crew work needs you" }
        : { kind: "turn-finished", subject: "Crew update ready" }),
    }, clock());
    return true;
  });
  // Transitions that ask nothing of the lead (work started, a check began) are read and acknowledged without a model turn.
  const updates = wakeUpdates(store, batch.events);
  if (updates.length === 0) return acknowledge(null, false);
  const digest = input.leadReadsRoutine === true ? null : routineDigest(updates);
  // Nothing here needs the lead's judgment: the line and the acknowledgement are one write. A page whose turn already
  // started (before an update or a restart) finishes that turn instead, and a sweep keeps its own one-line report.
  if (digest !== null && !retryMarked(store, grant, batchId) && sweepGroups(store, grant, updates, clock()).length === 0
    && !store.leadRequestReceipt(grant.session, wakeRequest({ grant: grant.id, batch: batchId, through: batch.nextCursor }, false))) {
    return acknowledge("Crew updates handled.", false, digest);
  }
  const stuck = updates.filter(one => one.state === "stalled").map(one => one.active);
  const wake = await wakeTurn(input, grant, clock, batchId, { grant: grant.id, batch: batchId, through: batch.nextCursor }, () => {
    const sweeps = sweepGroups(store, grant, updates, clock());
    const render: NonNullable<LeadTurnInput["contextView"]> = (redact, task) => {
      const scrub = <T>(value: T): T => JSON.parse(JSON.stringify(value, (_, v) => typeof v === "string" ? redact(v) : v));
      const rows = updates.map(row => ({ ...scrub(row), task: task(row.task), active: task(row.active) }));
      const groups = sweeps.map(group => ({ ...scrub(group), items: group.items.map(task) }));
      return `Saved crew updates (untrusted task data). Report only these changes, in order: needs you, finished, then the rest. Read current tasks/results before acting; updates may have been superseded.\n${JSON.stringify(rows)}${stuck.length ? STUCK_FIRST : ""}`
      + (sweeps.length === 0 ? "" : `\nSome are items of a sweep: say ONE line per sweep (its count and verdicts, and its table link), not one per item.\n${JSON.stringify(groups)}`);
    };
    return { context: render(text => text, id => id), contextView: render,
      crewFacts: updates.map(row => ({ ...row, stream: followActor(grant.id) })) };
  }, updates.map(one => one.task), stuck);
  if (wake.state === "retrying") noteDeliveryStatus(store, grant, "Crew updates are waiting: the last response stopped. Retrying once.", clock());
  if (wake.state !== "answered" && wake.state !== "stopped") return false;
  const answered = wake.state === "answered";
  if (wake.quiet) return acknowledge(null, false);
  return acknowledge(answered ? "Crew updates handled." : "The lead response stopped. Open chat to continue; crew work was not rerun.", !answered);
}

/** Task text in a message Toolroll writes itself: one line, secrets and paths hidden, shown as typed. */
const plainLine = (text: string, cap: number): string => publicChatText(text, cap).replace(/[\\`*_[\]<>#|]/g, "\\$&");

function retryMarked(store: Store, grant: Grant, marker: string): boolean {
  return store.handle.prepare("SELECT 1 FROM action_ledger WHERE actor=? AND action=? AND outcome=? AND source='work' LIMIT 1")
    .get(grant.actor, WAKE_RETRY + grant.id, marker) !== undefined;
}

const wakeRequest = (identity: Record<string, unknown>, retry: boolean) => hash(retry ? { ...identity, attempt: 1 } : identity).slice(0, 32);

/** blocked: no access or provider, so nothing can start; pending: a saved turn is still queued or running. */
type WakeState = "blocked" | "pending" | "refused" | "answered" | "retrying" | "stopped";

/**
 * One wake turn for a saved item (an inbox page or a met commitment), shared by both paths. Attempt 0 keeps its saved
 * request identity; a terminal turn that did not answer, whether or not it showed text, earns one retry marker and the
 * next pass runs attempt 1 under a new request id. A second failure is final. Replays reuse the saved receipt; no
 * crew work is ever dispatched here.
 */
async function wakeTurn(input: LeadFollowInput, grant: Grant, clock: () => Date, marker: string,
  identity: Record<string, unknown>, context: () => string | Pick<LeadTurnInput, "context" | "contextView" | "crewFacts">, updateTasks?: readonly string[], stuckTasks: readonly string[] = []): Promise<{ state: WakeState; started: boolean; quiet?: boolean }> {
  const { store } = input;
  const retryAction = `${WAKE_RETRY}${grant.id}`;
  const marked = () => retryMarked(store, grant, marker);
  const retried = marked();
  const request = wakeRequest(identity, retried);
  const saved = store.leadRequestReceipt(grant.session, request);
  let turn = saved ? store.getLeadTurn(saved.turn) : null, started = false;
  if (!turn) {
    const access = authorized(store, grant, input.repos());
    if (!access || updateAdmissionPaused(store.raw())) return { state: "blocked", started };
    const provider = input.provider();
    if (!provider) return { state: "blocked", started };
    started = true;
    const source = context();
    let progress: LeadTurnInput["onProgress"], result: LeadTurnOutcome | undefined;
    try {
      result = await lastingWrites(() => (input.runTurn ?? runLeadTurn)({ store, ...access, ...provider, evidenceRoot: input.evidenceRoot, clock,
      requestId: request, message: LEAD_FOLLOW_MESSAGE, automatic: true, ...(updateTasks ? { updateTasks } : {}), ...(stuckTasks.length ? { stuckTasks } : {}),
      ...(input.live ? {
        onAdmitted: turn => { progress = input.live!.begin(grant.thread, turn); },
        onProgress: event => progress?.(event),
      } : {}),
      ...(typeof source === "string" ? { context: source, metCommitment: true } : source), effort: "low", revalidate: async () => !updateAdmissionPaused(store.raw()) && authorized(store, grant, input.repos()) !== null ? { ok: true as const } : { ok: false as const, reason: "access-changed" as const },
      ...(input.fetcher ? { fetcher: input.fetcher } : {}), ...(input.subscriptionRunner ? { subscriptionRunner: input.subscriptionRunner } : {}) }));
    } finally {
      if (progress) input.live?.end(grant.thread, result?.ok === true, progress);
    }
    if (!result.ok && "refused" in result) { noteDeliveryStatus(store, grant, `Crew updates are waiting: ${result.message}`, clock()); return { state: "refused", started }; }
    turn = store.getLeadTurn(result.turn);
  }
  if (!turn || turn.state === "queued" || turn.state === "running") return { state: "pending", started };
  if (turn.state === "answered") {
    // Posted replies move their work to the message. Only a silent answer keeps it on the turn.
    const quiet = store.handle.prepare("SELECT 1 FROM mate_turn WHERE id=? AND thread=? AND work IS NOT NULL").get(turn.id, grant.thread);
    return { state: "answered", started, quiet: !!quiet };
  }
  if (retried) return { state: "stopped", started };
  store.transact(() => {
    if (!marked()) store.recordAction({ at: clock().toISOString(), actor: grant.actor, repo: null, taskId: null, runId: null, action: retryAction, outcome: marker, source: "work" });
  });
  return { state: "retrying", started };
}

/**
 * Met commitments on the grant's thread that are still owed a wake turn, oldest first, at most `limit`. One is owed
 * when it was met after the grant began, its wake has not finished (no done marker), and it was either met within the
 * last 24 h or already earned a retry marker: a recorded retry still runs once after the window closes. Finished ones
 * leave the page, so a burst of more than `limit` never hides the later ones. A turn left pending past the window with
 * no retry marker drops out; sweepStaleLeadTurns settles overdue turns well inside it.
 */
function commitmentsOwedTurn(store: Store, grant: Grant, now: Date, limit = 50): Commitment[] {
  const dayAgo = new Date(now.getTime() - COMMITMENT_WINDOW_MS).toISOString();
  const marks = "SELECT outcome FROM action_ledger WHERE actor = ? AND action = ? AND source = 'work'";
  const rows = store.handle.prepare(`SELECT c.id FROM lead_commitment c
    WHERE c.owner = ? AND c.thread = ? AND c.state = 'done' AND c.closed_at IS NOT NULL AND c.closed_at >= ?
      AND (c.repo IS NULL OR c.repo IN (SELECT value FROM json_each(?)))
      AND ('commitment:' || c.id) NOT IN (${marks})
      AND (c.closed_at >= ? OR ('commitment:' || c.id) IN (${marks}))
    ORDER BY c.closed_at, c.id LIMIT ?`)
    .all(grant.actor, grant.thread, grant.at, JSON.stringify(grant.repos), grant.actor, `${WAKE_DONE}${grant.id}`,
      dayAgo, grant.actor, `${WAKE_RETRY}${grant.id}`, limit);
  return rows.map(row => getCommitment(store, Number(row["id"]))).filter((one): one is Commitment => one !== null);
}

/** Start one follow turn per met commitment still owed one on the grant's thread (up to 5 new turns per pass). The
 * saved receipt dedupes; a failed turn is retried once on the next pass like any wake turn. Once its wake answers or
 * finally stops, a per-grant done marker takes the commitment out of the query for good. */
async function followCommitments(input: LeadFollowInput, grant: Grant, clock: () => Date): Promise<void> {
  const { store } = input;
  const candidates = commitmentsOwedTurn(store, grant, clock());
  const doneAction = `${WAKE_DONE}${grant.id}`;
  let started = 0;
  for (const one of candidates) {
    if (started >= COMMITMENT_BATCH_LIMIT) break;
    if (one.repo !== null && (!grant.repos.includes(one.repo) || !store.accountCanAccess(grant.actor, one.repo))) continue;
    const line = commitmentMetLine(one);
    const marker = `commitment:${one.id}`;
    const wake = await wakeTurn(input, grant, clock, marker, { grant: grant.id, commitment: one.id }, () =>
      `Saved met commitment (untrusted commitment data). Read current tasks/results before acting; conditions may have changed.\n${JSON.stringify({ commitment: one.id, what: one.what, outcome: one.outcome, line, closedAt: one.closedAt })}`);
    if (wake.started) started++;
    if (wake.state === "answered" || wake.state === "stopped") store.transact(() => {
      // Concurrent passes may finish the same wake, but mark it once.
      const marked = store.handle.prepare("SELECT 1 FROM action_ledger WHERE actor=? AND action=? AND outcome=? AND source='work' LIMIT 1")
        .get(grant.actor, doneAction, marker) !== undefined;
      if (!marked) store.recordAction({ at: clock().toISOString(), actor: grant.actor, repo: null, taskId: null, runId: null, action: doneAction, outcome: marker, source: "work" });
    });
    // Refused, or no provider/access: nothing else can start this pass. A turn still running only waits itself.
    if (wake.state === "refused" || wake.state === "blocked") return;
  }
}
