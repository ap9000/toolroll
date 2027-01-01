/** What the lead promised to follow up on. A commitment records the promise in the lead's words, the condition
 * that completes it, when to look next, where to report and when it lapses. The follow pass reads open ones
 * without a model and says one short line when the condition is met, on the channel the promise was made on;
 * nothing otherwise.
 * The table is additive (no schema version bump), so a build that predates it still opens the store. */
import { z } from 'zod';
import { readProjectAccess } from './project-access.js';
import { githubRepoOf } from './github-import.js';
import { scanForSecrets } from './secret-shapes.js';
import { reproveApprover, type VerifiedApprover } from './principal.js';
import { taskWaitSnapshot } from './lead-status.js';
import { excerpt } from './plane-review.js';
import type { Notification, Store } from './store.js';
import { assignmentOf, type AssignmentSnapshot } from './assignment.js';
import { LEAD_SAY_KIND } from './lead-voice.js';
import { leadNameOf } from './lead-identity.js';

/** The table: `LEAD_COMMITMENT_SCHEMA` in store.ts (additive, no version bump). */
const COMMITMENT_DAYS = 7;
const DAY_MS = 86_400_000;
/** How long an unmet condition waits before it is looked at again. */
const RECHECK_MS = 30_000;
const PASS_LIMIT = 50;

export type TaskState = AssignmentSnapshot['state'];
export const TASK_STATES: readonly TaskState[] = ['working', 'checking', 'needs-decision', 'ready-to-check', 'complete', 'cancelled'];
export const RUN_OUTCOMES = ['finished', 'built', 'failed'] as const;
export const CHECK_RESULTS = ['passed', 'failed', 'either'] as const;
/** Where a promise was made, and so where it is reported: `chat` is the console or terminal conversation; a phone
 * or team chat also gets the line as the lead's own message, on that chat only. */
const COMMITMENT_CHANNELS = ['chat', 'telegram', 'slack', 'discord', 'teams'] as const;
export type CommitmentChannel = typeof COMMITMENT_CHANNELS[number];
const PROMISE_KEY = 'lead-promise:';

const externalSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("github-pr"), number: z.int().positive(), event: z.enum(["merged", "closed", "review_comment"]) }),
  z.strictObject({ kind: z.literal("linear-issue"), identifier: z.string().max(64).regex(/^[A-Z0-9]+-[1-9][0-9]*$/),
    state: z.string().trim().min(1).max(80).regex(/^[^\x00-\x1f\x7f]+$/) }),
]);
type ExternalCondition = z.infer<typeof externalSchema>;
function external(c: CommitmentCondition): c is ExternalCondition {
  return c.kind === "github-pr" || c.kind === "linear-issue";
}

// The Lead names only an object in this project. Pin the admitted remote or the
// existing Linear feed that brought this issue into the project, never a model URL.
function externalSource(store: Store, repo: string, condition: ExternalCondition): string | null {
  if (condition.kind === "github-pr") {
    const slug = githubRepoOf(store.projectRemote(repo));
    return slug && slug.split("/").every(part => part !== "." && part !== "..") ? slug : null;
  }
  const trigger = store.handle.prepare(`SELECT t.id FROM flow_trigger t JOIN flow f ON f.id=t.flow
    JOIN flow_trigger_event e ON e.trigger=t.id JOIN flow_card c ON c.id=e.card AND c.flow=f.id
    WHERE f.repo=? AND f.state='active' AND t.kind='linear' AND t.state='active' AND e.key=?
    AND CASE WHEN json_valid(c.source_json) THEN json_extract(c.source_json,'$.kind') END='linear' ORDER BY t.id LIMIT 1`).get(repo, "linear:" + condition.identifier);
  return trigger ? "linear:" + trigger.id : null;
}

function canWait(store: Store, owner: string, threadId: number, repo: string): boolean {
  const account = store.accountOf(owner), thread = store.getLeadThread(threadId);
  if (!account || account.revokedAt || account.role !== "approver" || !thread || thread.closedAt || thread.approver !== owner
    || !store.accountCanAccess(owner, repo)) return false;
  if (thread.scope.kind === "project" && thread.scope.key !== repo) return false;
  if (thread.scope.kind === "task" && store.lookupRef(thread.scope.key)?.repo !== repo) return false;
  const room = store.handle.prepare("SELECT projects_json FROM team_conversation WHERE thread=?").get(threadId);
  return !room || (store.canUseTeamMateThread(owner, account.generation, threadId)
    && readProjectAccess(room.projects_json)?.includes(repo) === true);
}

/** `afterRun`: only a result newer than the one there was when the promise was made counts. */
export type CommitmentCondition =
  | ExternalCondition
  | { kind: 'task'; task: string; states: TaskState[] }
  | { kind: 'run'; run: number; outcome: typeof RUN_OUTCOMES[number] }
  | { kind: 'check'; task: string; result: typeof CHECK_RESULTS[number]; afterRun: number }
  | { kind: 'check'; run: number; result: typeof CHECK_RESULTS[number] }
  | { kind: 'time'; at: string };

export type Commitment = {
  id: number; owner: string; repo: string | null; thread: number; turn: number | null; channel: string;
  what: string; condition: CommitmentCondition; checkAt: string; expiresAt: string;
  state: 'open' | 'done' | 'cancelled' | 'expired'; createdAt: string; checkedAt: string | null;
  closedAt: string | null; closedBy: string | null; outcome: string | null;
};

const STATE_WORDS: Record<TaskState, string> = { working: 'being worked on', checking: 'being checked', 'needs-decision': 'waiting for you',
  stalled: 'stalled', 'ready-to-check': 'ready for you to check', complete: 'complete', cancelled: 'cancelled' };
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

function readCondition(text: string): CommitmentCondition | null {
  try {
    const value = JSON.parse(text);
    if (value?.kind === "github-pr" || value?.kind === "linear-issue") {
      const { source, generation, attempts, ...condition } = value;
      return externalSchema.safeParse(condition).data ?? null;
    }
    if (value?.kind === 'task' && typeof value.task === 'string' && Array.isArray(value.states) && value.states.every((one: unknown) => TASK_STATES.includes(one as TaskState))) return value;
    if (value?.kind === 'run' && Number.isSafeInteger(value.run) && RUN_OUTCOMES.includes(value.outcome)) return value;
    if (value?.kind === 'check' && CHECK_RESULTS.includes(value.result) && (typeof value.task === 'string' && Number.isSafeInteger(value.afterRun) || Number.isSafeInteger(value.run))) return value;
    if (value?.kind === 'time' && typeof value.at === 'string' && STAMP.test(value.at)) return value;
  } catch { /* unreadable: the row stays visible and is never acted on */ }
  return null;
}

function readCommitment(row: Record<string, unknown>): Commitment | null {
  const condition = readCondition(String(row['condition_json']));
  if (condition === null) return null;
  const text = (key: string) => row[key] == null ? null : String(row[key]);
  return { id: Number(row['id']), owner: String(row['owner']), repo: text('repo'), thread: Number(row['thread']), turn: row['turn'] == null ? null : Number(row['turn']),
    channel: String(row['channel']), what: String(row['what']), condition, checkAt: String(row['check_at']), expiresAt: String(row['expires_at']),
    state: String(row['state']) as Commitment['state'], createdAt: String(row['created_at']), checkedAt: text('checked_at'),
    closedAt: text('closed_at'), closedBy: text('closed_by'), outcome: text('outcome') };
}

/** The condition in a few words, for Settings and for the lead's own catch-up. */
export function conditionWords(store: Store, condition: CommitmentCondition): string {
  const title = (task: string) => `“${store.getTask(task)?.title ?? task}”`;
  if (condition.kind === 'github-pr') return 'when PR #' + condition.number + (condition.event === 'review_comment' ? ' receives a team review comment' : ' is ' + condition.event);
  if (condition.kind === 'linear-issue') return 'when ' + condition.identifier + ' reaches ' + condition.state;
  if (condition.kind === 'task') return `when ${title(condition.task)} is ${condition.states.map(one => STATE_WORDS[one]).join(' or ')}`;
  if (condition.kind === 'run') return `when the attempt on ${attemptOf(store, condition.run)} ${condition.outcome === 'finished' ? 'finishes' : condition.outcome === 'built' ? 'finishes with a result' : 'fails'}`;
  if (condition.kind === 'check') {
    const on = `the checks on ${'task' in condition ? title(condition.task) : attemptOf(store, condition.run)}`;
    return `when ${on} ${condition.result === 'either' ? 'finish' : condition.result === 'passed' ? 'pass' : 'fail'}`;
  }
  return `at ${condition.at.slice(0, 16).replace('T', ' ')} UTC`;
}

/** The task an attempt belongs to, by title. */
function attemptOf(store: Store, run: number): string {
  const task = store.refById(store.getRun(run)?.taskRef ?? -1)?.externalId;
  return task === undefined ? 'that attempt' : `“${store.getTask(task)?.title ?? task}”`;
}

export type CommitInput = { owner: string; repo: string | null; thread: number; turn: number | null; channel?: string; what: string;
  condition: CommitmentCondition; checkAt?: string | null };

/** Record a promise. The caller has already proved the task, attempt or project is within the owner's access. */
export function recordCommitment(store: Store, input: CommitInput, now: Date): Commitment {
  const what = input.what.trim().replace(/\s+/g, ' ');
  if (what.length < 3 || what.length > 240) throw Error('Say what you promised in one short sentence.');
  const channel = input.channel ?? 'chat';
  if (!(COMMITMENT_CHANNELS as readonly string[]).includes(channel)) throw Error('Report on a chat this conversation uses.');
  const condition = readCondition(JSON.stringify(input.condition));
  if (!condition) throw Error('Choose a valid follow-up condition.');
  let saved = JSON.stringify(condition);
  if (external(condition)) {
    if (!input.repo || !canWait(store, input.owner, input.thread, input.repo)) throw Error('Choose a project in this conversation.');
    const source = externalSource(store, input.repo, condition);
    if (!source) throw Error(condition.kind === 'github-pr' ? 'This project has no recorded GitHub repository.' : 'Choose an issue from an active Linear feed in this project.');
    if (scanForSecrets(what + JSON.stringify(condition)).length) throw Error('Remove credentials from the follow-up.');
    saved = JSON.stringify({ ...condition, source, generation: store.accountOf(input.owner)!.generation, attempts: 0 });
  }
  const expiresAt = new Date(now.getTime() + COMMITMENT_DAYS * DAY_MS).toISOString();
  let checkAt = input.checkAt ?? now.toISOString();
  if (input.condition.kind === 'time') {
    if (input.condition.at > expiresAt) throw Error(`A promise lasts ${COMMITMENT_DAYS} days; choose a time before then.`);
    checkAt = input.condition.at > checkAt ? input.condition.at : checkAt;
  }
  if (!STAMP.test(checkAt) || checkAt > expiresAt) throw Error(`Check within the next ${COMMITMENT_DAYS} days.`);
  const id = Number(store.handle.prepare(`INSERT INTO lead_commitment (owner, repo, thread, turn, channel, what, condition_json, check_at, expires_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(input.owner, input.repo, input.thread, input.turn, channel, what, saved, checkAt, expiresAt, now.toISOString()).lastInsertRowid);
  return getCommitment(store, id)!;
}

export function getCommitment(store: Store, id: number): Commitment | null {
  const row = store.handle.prepare('SELECT * FROM lead_commitment WHERE id = ?').get(id);
  return row === undefined ? null : readCommitment(row);
}

/** The reply that made a promise was shown: its turn is over, and it was answered or its text reached the conversation
 * before it failed. A turn still running has shown nothing yet, whatever it has written so far. */
const SHOWN = (turn: string) => `EXISTS (SELECT 1 FROM mate_turn t WHERE t.id = ${turn} AND (t.state = 'answered'
  OR t.state = 'failed' AND EXISTS (SELECT 1 FROM lead_message m WHERE m.turn = t.id AND m.role = 'assistant')))`;
/** A promise only counts once the reply that made it was shown: one from a reply still being written, or one that
 * failed without reaching the owner, was never heard. */
const HEARD = `(c.turn IS NULL OR ${SHOWN('c.turn')})`;

/** The owner's open promises that they heard, oldest first. */
export function openCommitments(store: Store, owner: string, limit = 20): Commitment[] {
  return store.handle.prepare(`SELECT c.* FROM lead_commitment c WHERE c.owner = ? AND c.state = 'open' AND ${HEARD} ORDER BY c.id LIMIT ?`).all(owner, limit)
    .map(readCommitment).filter((one): one is Commitment => one !== null);
}

/** The phone or team chat a lead message is for, when it is a met promise (`lead-promise:<channel>:<id>`); null for
 * every other notification, which goes wherever it always went. */
export function promiseChannelOf(row: Pick<Notification, 'dedupeKey'>): string | null {
  return row.dedupeKey.startsWith(PROMISE_KEY) ? row.dedupeKey.slice(PROMISE_KEY.length).split(':')[0] ?? null : null;
}

/** Stop following up. Only the owner (from Settings or through their lead) cancels; a closed one stays as it was. */
export function cancelCommitment(store: Store, owner: string, id: number, by: string, reason: string, now: Date): boolean {
  const changed = store.handle.prepare("UPDATE lead_commitment SET state = 'cancelled', closed_at = ?, closed_by = ?, outcome = ? WHERE id = ? AND owner = ? AND state = 'open'")
    .run(now.toISOString(), by, reason.trim().slice(0, 240) || 'Cancelled.', id, owner);
  return Number(changed.changes) === 1;
}

/** The newest result run for a task, for a check condition's baseline. */
export function latestResultRun(store: Store, task: string, repos: readonly string[], now: Date): number {
  return assignmentOf(store, task, now, { principal: 'operator', repos })?.receipt?.runId ?? 0;
}

/** What was observed when the condition is met, in one sentence; null while it is not. */
function observe(store: Store, one: Commitment, now: Date, root: string | undefined): string | null {
  const c = one.condition, repos = one.repo === null ? [] : [one.repo];
  const title = (task: string) => `“${store.getTask(task)?.title ?? task}”`;
  if (external(c)) return null;
  if (c.kind === 'time') return now.toISOString() >= c.at ? 'It is time.' : null;
  if (c.kind === 'task') {
    const a = assignmentOf(store, c.task, now, { principal: 'operator', repos }, root);
    return a !== null && c.states.includes(a.state) ? `${title(a.rootId)} is ${STATE_WORDS[a.state]}.` : null;
  }
  if (c.kind === 'run') {
    const run = store.getRun(c.run);
    if (run === null || run.outcome === null) return null;
    const ended = run.outcome === 'built' ? 'finished with a result' : run.outcome === 'failed' ? 'failed' : `ended (${run.outcome})`;
    if (c.outcome === 'built' && run.outcome !== 'built' || c.outcome === 'failed' && run.outcome !== 'failed') return null;
    return `The attempt on ${attemptOf(store, run.id)} ${ended}.`;
  }
  const matches = (status: string) => (status === 'passed' || status === 'failed') && (c.result === 'either' || c.result === status);
  if ('task' in c) {
    const a = assignmentOf(store, c.task, now, { principal: 'operator', repos }, root);
    const receipt = a?.receipt;
    if (!a || !receipt || receipt.runId <= c.afterRun || !matches(receipt.checks.status)) return null;
    return `The checks on ${title(a.rootId)} ${receipt.checks.status}.`;
  }
  const check = store.runCheckFor(c.run);
  if (check === null || !matches(check.status)) return null;
  return `The checks on ${attemptOf(store, c.run)} ${check.status}.`;
}

/** The promise as the end of "I said I would …": "I'll tell you when…" and "Tell you when…" both read "tell you when…". */
function promised(what: string): string {
  const bare = what.replace(/^I(?:'ll| will)\s+/i, '').replace(/[.!]+$/, '');
  return /^[A-Z][a-z]/.test(bare) ? bare.charAt(0).toLowerCase() + bare.slice(1) : bare;
}

/** The one-line summary written when a promise is met. */
export function commitmentMetLine(one: Pick<Commitment, 'what' | 'outcome'>): string {
  return `${one.outcome ?? 'Condition met.'} (I said I would ${promised(one.what)}.)`;
}

/** One deterministic pass over due promises (no model): expire, drop what can no longer be delivered or seen,
 * and report a met condition once — the state change and the message share one transaction. Returns how many reported. */
export function checkLeadCommitments(store: Store, now: Date, root?: string): number {
  const at = now.toISOString();
  let reported = 0;
  store.handle.prepare("UPDATE lead_commitment SET state = 'expired', closed_at = ?, outcome = 'Expired after 7 days without the condition being met.' WHERE state = 'open' AND expires_at <= ?").run(at, at);
  // A promise made in a reply that was not delivered (it failed before any text was shown, or its turn is gone) was
  // never heard: drop it now, whenever it was next due, so nothing waits on it. An interrupted reply whose text was
  // shown keeps its promises.
  store.handle.prepare(`UPDATE lead_commitment SET state = 'cancelled', closed_at = ?, closed_by = 'lead', outcome = 'The reply that made this promise was not delivered.'
    WHERE state = 'open' AND turn IS NOT NULL AND NOT EXISTS (SELECT 1 FROM mate_turn t WHERE t.id = lead_commitment.turn AND t.state IN ('queued', 'running'))
      AND NOT ${SHOWN('lead_commitment.turn')}`).run(at);
  const due = store.handle.prepare(`SELECT * FROM lead_commitment WHERE state = 'open' AND check_at <= ?
    AND CASE WHEN json_valid(condition_json) THEN COALESCE(json_extract(condition_json,'$.kind'),'') NOT IN ('github-pr','linear-issue') ELSE 1 END
    ORDER BY check_at, id LIMIT ?`).all(at, PASS_LIMIT);
  for (const row of due) {
    const one = readCommitment(row);
    const id = Number(row['id']);
    const close = (state: 'done' | 'cancelled', outcome: string) =>
      Number(store.handle.prepare("UPDATE lead_commitment SET state = ?, closed_at = ?, closed_by = 'lead', outcome = ?, checked_at = ? WHERE id = ? AND state = 'open'").run(state, at, outcome, at, id).changes) === 1;
    if (one === null) { close('cancelled', 'Its condition could not be read.'); continue; }
    // A reply still being written may yet be delivered; one that was not is dropped above.
    const turn = one.turn === null ? null : store.getLeadTurn(one.turn);
    if (turn !== null && (turn.state === 'queued' || turn.state === 'running')) continue;
    const account = store.accountOf(one.owner);
    if (account === null || account.revokedAt !== null || one.repo !== null && !store.accountCanAccess(one.owner, one.repo)) { close('cancelled', 'Access to this project ended.'); continue; }
    const thread = store.getLeadThread(one.thread);
    if (thread === null || thread.approver !== one.owner || thread.closedAt !== null) { close('cancelled', 'The conversation it was promised in was closed.'); continue; }
    let seen: string | null;
    try { seen = observe(store, one, now, root); } catch { seen = null; }
    if (seen === null) {
      store.handle.prepare("UPDATE lead_commitment SET checked_at = ?, check_at = ? WHERE id = ? AND state = 'open'").run(at, new Date(now.getTime() + RECHECK_MS).toISOString(), id);
      continue;
    }
    store.transact(() => {
      if (!close('done', seen!)) return;
      reportCommitment(store, one, seen!, now);
      reported++;
    });
  }
  return reported;
}

function reportCommitment(store: Store, one: Commitment, outcome: string, now: Date) {
  const line = commitmentMetLine({ what: one.what, outcome });
  // The shared conversation always keeps the line; a promise made on a phone or team chat is also said there, as
  // the lead's own message to its owner, on that chat alone (the usual delivery receipts apply).
  store.appendLeadMessage({ thread: one.thread, turn: null, role: 'assistant', text: line }, now);
  if (one.channel !== 'chat') store.enqueueNotification({ dedupeKey: `${PROMISE_KEY}${one.channel}:${one.id}`, kind: LEAD_SAY_KIND, subject: leadNameOf(store, one.owner),
    body: line.slice(0, 300), recipient: one.owner, source: { installation: true } }, now);
}

/** One outstanding read per promise. Charge attempts before I/O so even a crash
 * cannot retry forever. A successful observation of an unmet condition is idle,
 * not a failed attempt. A follow turn, if authorized, has its own two-try limit. */
export async function pollExternalCommitments(store: Store, repo: string, now: Date,
  read: (condition: ExternalCondition, source: string, since: string) => Promise<boolean>,
  clock: () => Date): Promise<void> {
  const due = store.handle.prepare(`SELECT c.* FROM lead_commitment c WHERE state='open' AND repo=? AND check_at<=?
    AND (expires_at<=? OR ${HEARD}) AND CASE WHEN json_valid(condition_json) THEN json_extract(condition_json,'$.kind') END IN ('github-pr','linear-issue')
    ORDER BY check_at,id LIMIT 4`).all(repo, now.toISOString(), now.toISOString());
  await Promise.all(due.map(async row => {
    if (String(row.expires_at) <= now.toISOString()) {
      store.handle.prepare(`UPDATE lead_commitment SET state='expired', closed_at=?, outcome='Expired after 7 days without the condition being met.'
        WHERE id=? AND state='open' AND expires_at<=?`).run(now.toISOString(), row.id, now.toISOString());
      return;
    }
    const one = readCommitment(row);
    if (!one) {
      cancelCommitment(store, String(row.owner), Number(row.id), "lead", "Its condition could not be read.", now);
      return;
    }
    if (!external(one.condition)) return;
    const c = one.condition, raw = JSON.parse(String(row.condition_json));
    const valid = () => canWait(store, one.owner, one.thread, repo) && typeof raw.source === 'string'
      && raw.source === externalSource(store, repo, c) && raw.generation === store.accountOf(one.owner)?.generation;
    const stop = (reason: string, at: string) => cancelCommitment(store, one.owner, one.id, 'lead', reason, new Date(at));
    const attempts = Number(raw.attempts);
    const claim = JSON.stringify({ ...raw, attempts: attempts + 1 });
    const at = now.toISOString();
    const started = store.transact(() => {
      if (!valid()) return void stop("The project or connection changed.", at);
      if (![0, 1].includes(attempts)) return void stop("Couldn’t check after two attempts.", at);
      return store.handle.prepare(`UPDATE lead_commitment SET checked_at=?,check_at=?,condition_json=?
        WHERE id=? AND state='open' AND condition_json=? AND check_at=? AND expires_at>?`)
        .run(at, new Date(now.getTime() + 120_000).toISOString(), claim, one.id, row.condition_json, one.checkAt, at).changes;
    });
    if (!started) return;
    let met: boolean | null = null;
    try { met = await read(c, raw.source, one.createdAt); } catch { /* never persist an external error body */ }
    store.transact(() => {
      const end = clock(), time = end.toISOString();
      if (!store.handle.prepare("SELECT 1 FROM lead_commitment WHERE id=? AND state='open' AND condition_json=? AND checked_at=? AND expires_at>?")
        .get(one.id, claim, at, time)) return;
      if (!valid()) return stop("The project or connection changed.", time);
      if (met === null) {
        if (attempts === 1) stop("Couldn’t check after two attempts.", time);
        return;
      }
      if (!met) {
        store.handle.prepare("UPDATE lead_commitment SET condition_json=? WHERE id=?").run(JSON.stringify({ ...raw, attempts: 0 }), one.id);
        return;
      }
      const outcome = c.kind === 'linear-issue' ? c.identifier + " reached " + c.state + "."
        : "PR #" + c.number + (c.event === "review_comment" ? " received a team review comment." : " was " + c.event + ".");
      store.handle.prepare("UPDATE lead_commitment SET state='done', closed_at=?, closed_by='lead', outcome=? WHERE id=?").run(time, outcome, one.id);
      reportCommitment(store, one, outcome, end);
    });
  }));
}

type BriefCard = { kind: "decision" | "failing-check" | "ready" | "open-pr"; title: string; task: string; pr?: number };

/** A bounded read of the Lead's admitted projects. Surface decisions and failures
 * first, then stale Ready results (the plane review's three days) and open PRs. */
export function buildMorningBrief(store: Store, who: VerifiedApprover, now: Date, only: string | null = null) {
  if (!reproveApprover(store, who).ok) return [];
  const before = new Date(now.getTime() - 3 * DAY_MS).toISOString();
  const repos = only === null ? who.repos.slice(0, 20) : who.repos.includes(only) ? [only] : [];
  return repos.filter(repo => store.accountCanAccess(who.name, repo)).map(repo => {
    const cards: BriefCard[] = [];
    const decisions = store.handle.prepare(`SELECT d.question, ref.external_id task FROM decision d JOIN run r ON r.id=d.run
      JOIN task_ref ref ON ref.id=r.task_ref WHERE ref.repo=? AND d.state IN ('open','expired') ORDER BY d.id LIMIT 3`).all(repo);
    for (const d of decisions) cards.push({ kind: "decision", title: excerpt(String(d.question)), task: String(d.task) });
    const prs = store.handle.prepare(`SELECT p.pr_number pr, p.last_check_state checks, ref.external_id task FROM publication p JOIN task_ref ref ON ref.id=p.task_ref
      WHERE ref.repo=? AND p.state='opened' AND p.pr_number>0 AND COALESCE(p.remote_state,'OPEN')='OPEN'
      ORDER BY (p.last_check_state='failing') DESC, p.id DESC LIMIT 3`).all(repo);
    for (const pr of prs) if (pr.checks === "failing") cards.push({ kind: "failing-check", title: "Checks failed on PR #" + pr.pr, task: String(pr.task), pr: Number(pr.pr) });
    const tasks = store.handle.prepare(`SELECT t.id,t.title,t.updated_at FROM task t JOIN task_ref ref ON ref.external_id=t.id AND ref.backend='built-in'
      WHERE ref.repo=? AND t.state='done' ORDER BY t.updated_at DESC LIMIT 30`).all(repo);
    for (const row of tasks) {
      if (cards.length >= 3) break;
      const task = String(row.id);
      if (store.taskFamilyOf(task, [repo], false)?.current.id !== task) continue;
      const snapshot = taskWaitSnapshot(store, task, now);
      if (snapshot?.reason !== "ready") continue;
      if (snapshot.check.status === "failed") cards.push({ kind: "failing-check", title: excerpt(String(row.title)), task });
      else if (String(row.updated_at) <= before) cards.push({ kind: "ready", title: excerpt(String(row.title)), task });
    }
    for (const pr of prs) if (pr.checks !== "failing") cards.push({ kind: "open-pr", title: "Review PR #" + pr.pr, task: String(pr.task), pr: Number(pr.pr) });
    return { repo, cards: cards.slice(0, 3) };
  });
}
