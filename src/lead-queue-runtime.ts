/**
 * Runs the personal lead queue (docs/plans/lead-message-queue.md): one message per turn, in order, through the engine's
 * own admission. Each claim is re-proved from its row — the person's standing at the generation it was sent under, the
 * session it was sent under (never a newer one), the project set it was sent under, its task and result still there —
 * and re-checked before every model step. A refusal before admission waits with its words and wakes when what refused
 * it changes; anything after admission is settled from the turn's own record and never sent again.
 */
import { AsyncResource } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { runLeadTurn, type LeadTurnInput, type LeadTurnOutcome } from "./lead.js";
import { cancelFallenJoinedPhoneWork, livePersonalTurnFor, onLeadQueueMessagesLeft, turnAnsweredMessage, waitingDetailForRow, WILL_BE_READ_NEXT } from "./lead-join.js";
import { PersonalQueue, type LeadQueueClaim, type LeadQueueContext, type LeadQueueRow } from "./lead-queue.js";
import type { LeadProgress } from "./lead-progress.js";
import { verifyApproverStanding } from "./principal.js";
import { briefly, isDatabaseBusy, type ChatConfig, type Store } from "./store.js";
import { markWriterBusy, writerRecentlyBusy } from "./loop-yield.js";
import { updateAdmissionPaused } from "./update-gate.js";
import { TURN_WALL_CLOCK_MS } from "./converse.js";
import { withActor } from "./actor.js";
import { cancelFallenPhoneWork, PHONE_ORIGIN_GONE, phoneOriginStands } from "./companion/chat-origin.js";
import { AttachmentFiles, turnAttachments } from "./companion/attachments.js";

/** The words a task composer's mode adds to a turn (render-chat.ts TASK_COMPOSER_MODES), by mode. */
type ComposerModes = Readonly<Record<string, string>>;

/** The context a lead turn is given for what the person was looking at: the same words for a message sent now and one
 * that waited. Null when the message was sent from the lead's own chat. */
function leadTurnContext(store: Store, context: LeadQueueContext | null, names: { project: (path: string) => string; modes: ComposerModes }): string | undefined {
  if (context === null) return undefined;
  if (context.task !== undefined) {
    const viewed = context.result === undefined ? null : store.getRun(context.result);
    const result = viewed === null ? "" : ` The operator is viewing result #${viewed.id} from execution ${store.externalIdFor(viewed.taskRef)}. Use get_result for that exact execution and run when responding to feedback; do not substitute another result.`;
    const mode = context.mode === undefined ? "" : ` ${names.modes[context.mode] ?? ""}`;
    return `Current task: ${context.task}. Read it with get_task before answering or proposing changes. Read its currentExecution next and bind new actions to that exact execution. Never replace the target of a prior proposal with a newer revision. Keep this turn about that task unless the operator explicitly asks to broaden it.${result}${mode}`;
  }
  if (context.project !== undefined) return `Current project: ${names.project(context.project)} (${context.project}). Keep this conversation about that project unless the operator explicitly asks to broaden it; use it as the repo for project tools.`;
  return undefined;
}

/** Refusals before admission that wait (with their words) rather than end the message: what wakes each one is in its
 * stamp (a turn ends, the day or week or month rolls, a budget is raised). */
const WAITS = new Set(["concurrent", "backlog", "daily-cap", "over-budget", "monthly-budget"]);
const UPDATE_WAIT = "Waiting: Toolroll is updating. It runs once the update is done.";
const BUSY_WAIT = "Waiting: Toolroll's database is busy. It runs in a moment.";

export type PersonalQueueRuntimeOptions = {
  store: Store;
  evidenceRoot: string;
  /** The chat provider now (null when chat is off: messages wait). */
  provider: (project: string | null) => { codexHome?: string; config: ChatConfig; key: string | null } | null;
  /** The projects the console admits for this person, computed as that person (never from a live request). */
  admittedReposFor: (account: string) => string[];
  /** Whether the task (or result run) a message was sent about is still there for this person. */
  contextStands: (account: string, context: LeadQueueContext) => boolean;
  names: { project: (path: string) => string; modes: ComposerModes };
  /** The console's live reply display: started per turn, ended with the progress handle it returned. */
  live?: { begin: (thread: number, asked: string, turn: number) => (event: LeadProgress) => void; end: (thread: number, ok: boolean, progress: (event: LeadProgress) => void) => void };
  subscriptionRunner?: LeadTurnInput["subscriptionRunner"];
  fetcher?: typeof fetch;
  clock?: () => Date;
  everyMs?: number;
  /** Test seam: the engine's turn (runLeadTurn). */
  runTurn?: typeof runLeadTurn;
  /** Where messages' attachments are kept (beside the database), or null: none (an in-memory store). */
  attachmentsRoot?: string | null;
};

/** What the lead is given for a message sent with attachments and no words. */
export const ATTACHMENTS_ONLY_MESSAGE = "(No message: see the attached files.)";

export function createPersonalQueueRuntime(options: PersonalQueueRuntimeOptions) {
  const { store } = options, clock = options.clock ?? (() => new Date());
  let files: AttachmentFiles | null = null;
  const attachmentFiles = (): AttachmentFiles | null => {
    if (options.attachmentsRoot == null) return null;
    try { files ??= new AttachmentFiles(options.attachmentsRoot, line => console.error(line)); } catch { return null; }
    return files;
  };
  const queue = new PersonalQueue(store, attachmentFiles);
  const runner = `personal:${process.pid}:${randomUUID()}`;
  /** A deferred message's admission stamp: it is not tried again until something that refused it changes. */
  const waiting = new Map<number, string>();
  const unsubQueueLeave = onLeadQueueMessagesLeft(store, messages => {
    for (const id of messages) waiting.delete(id);
  });
  const pruneWaiting = (): void => {
    if (waiting.size === 0) return;
    const ids = [...waiting.keys()];
    const placeholders = ids.map(() => "?").join(",");
    const stillQueued = new Set(
      (store.handle.prepare(`SELECT message FROM lead_queue WHERE status = 'queued' AND message IN (${placeholders})`).all(...ids) as { message: unknown }[])
        .map(row => Number(row.message)),
    );
    for (const id of ids) {
      if (!stillQueued.has(id)) waiting.delete(id);
    }
  };
  let timer: ReturnType<typeof setInterval> | null = null, closed = false, passing = false;
  /** The server's own async context, captured at start (no request in it). A wake from inside a browser request runs
   * its pass from here, so no request's session facts (its actor, form token or Passwordless session) ever reach a
   * queued turn — the queue re-proves each message's person itself. */
  let detached: AsyncResource | null = null;
  const active = new Set<Promise<void>>();
  /** Messages whose run threw, by message, until a pass has saved what became of each: the database may still be busy. */
  const unsaved = new Map<number, () => void>();
  /** Save them now, at a short wait. A busy database throws, and what's left waits for the next pass. */
  const saveThrown = (): void => {
    for (const [message, save] of [...unsaved]) {
      // Anything but a busy database would fail the same way again, and must not hold up every other message.
      try { briefly(store, save, 25); } catch (error) { if (isDatabaseBusy(error)) throw error; }
      unsaved.delete(message);
    }
  };

  /** What openLeadTurn checks for this person, and the chat configuration (its caps and budget), with a minute bucket
   * as the belt for what is not named here (weekly and monthly spend roll over within it): a change wakes a waiting message. */
  function stamp(row: LeadQueueRow): string {
    const now = clock();
    const live = store.handle.prepare("SELECT id, state FROM mate_turn WHERE approver = ? AND state IN ('queued','running') ORDER BY id").all(row.approver);
    const liveChat = store.handle.prepare("SELECT id, state FROM chat_turn WHERE approver = ? AND state IN ('queued','running') ORDER BY id").all(row.approver);
    const session = store.getLeadSession(row.session);
    return createHash("sha256").update(JSON.stringify([live, liveChat, store.chatTurnsToday(row.approver, now), session?.spentMicrousd ?? null,
      session?.ceilingMicrousd ?? null, updateAdmissionPaused(store.raw()), options.provider(row.context?.project ?? null)?.config ?? null, Math.floor(now.getTime() / 60_000)])).digest("hex");
  }

  /** The person as the row was sent: same generation, same session (live, theirs), same projects. Null: it can't run. */
  function standing(row: LeadQueueRow): { ok: true; who: ReturnType<typeof verifiedWho> } | { ok: false; why: string } {
    const session = store.getLeadSession(row.session);
    if (session === null || session.endedAt !== null || session.approver !== row.approver) return { ok: false, why: "Not sent: this conversation ended before it ran." };
    const verified = verifyApproverStanding(store, row.approver, row.approverGeneration, options.admittedReposFor(row.approver), "personal");
    if (!verified.ok) return { ok: false, why: "Not sent: your access changed before it ran." };
    if (session.approverGeneration !== row.approverGeneration || !verified.who.acceptsCeiling(row.ceilingDigest) || !verified.who.acceptsCeiling(session.ceilingDigest)) return { ok: false, why: "Not sent: your projects changed before it ran." };
    const thread = store.getLeadThread(row.thread);
    if (thread === null || thread.approver !== row.approver || !verified.who.acceptsHistory(thread.ceilingDigest) || thread.closedAt !== null) return { ok: false, why: "Not sent: this conversation was closed before it ran." };
    // A phone message (ADR 0006) runs only while its iPhone still stands; a phone row without provenance fails closed.
    if (row.origin === "phone" && !phoneOriginStands(store, row.message)) return { ok: false, why: PHONE_ORIGIN_GONE };
    if (row.context !== null && !options.contextStands(row.approver, row.context)) return { ok: false, why: "Not sent: the task it was about is no longer available." };
    return { ok: true, who: verified.who };
  }
  const verifiedWho = (who: Extract<ReturnType<typeof verifyApproverStanding>, { ok: true }>["who"]) => who;

  /** A run that threw. The turn's row is written before anything is sent, so a message a busy database kept from getting
   * one goes back to waiting. A turn that ended says itself how (reconcile, on the next pass). Any other may have been
   * sent, and never is again. */
  function afterThrow(claim: LeadQueueClaim, busy: boolean): void {
    if (busy && queue.defer(claim, BUSY_WAIT)) return;
    const turn = queue.get(claim.message)?.turnId ?? null, state = turn === null ? null : store.getLeadTurn(turn)?.state;
    if (state === "answered" || state === "failed") return;
    queue.finish(claim, { status: "uncertain", error: "Delivery could not be confirmed. Nothing was sent again." }, clock());
  }

  async function run(claim: LeadQueueClaim): Promise<void> {
    let progress: ((event: LeadProgress) => void) | undefined;
    let outcome: LeadTurnOutcome | undefined;
    try {
      const proof = standing(claim);
      if (!proof.ok) { queue.finish(claim, { status: "failed", error: proof.why }, clock()); return; }
      const provider = options.provider(claim.context?.project ?? null);
      if (provider === null) { if (queue.defer(claim, "Waiting: chat is off. It runs once chat is on again.")) waiting.set(claim.message, stamp(claim)); return; }
      // An update is being installed (or the console is stopping): the message waits for the next start, words kept.
      const holding = () => closed || updateAdmissionPaused(store.raw());
      if (holding()) { if (queue.defer(claim, UPDATE_WAIT)) waiting.set(claim.message, stamp(claim)); return; }
      // Another personal turn of this person is already running: defer synchronously (no await) so the running turn
      // can join this message cleanly at its next step boundary and the live display is never touched.
      const liveTurn = livePersonalTurnFor(store, claim.approver);
      if (liveTurn !== null) {
        const threadRows = queue.forThread(claim.thread).filter(one => one.status === "queued" || one.message === claim.message);
        const detail = waitingDetailForRow(store, claim, liveTurn, threadRows, provider.config) ?? WILL_BE_READ_NEXT;
        if (queue.defer(claim, `Waiting: ${detail}`)) waiting.set(claim.message, stamp(claim));
        return;
      }
      let held = false;
      const session = store.getLeadSession(claim.session)!, thread = store.getLeadThread(claim.thread)!;
      const context = leadTurnContext(store, claim.context, options.names);
      // The message's attachments (a phone's files, or a console message's images that waited with it): its images go to
      // the model as images; its files' contents as untrusted data, never as the person's words.
      const attached = turnAttachments(store, attachmentFiles(), claim.message);
      const message = claim.text.trim() === "" && (attached.images.length > 0 || attached.entries.length > 0) ? ATTACHMENTS_ONLY_MESSAGE : claim.text;
      // A queued turn is the lead's own work, never a person's act (ADR 0006, F2): every model step and tool runs with
      // the machine actor, so the approval doors refuse it (scope.ts machineActing). No workbench look, no instant actions.
      outcome = await withActor({ account: claim.approver, lead: true }, () => (options.runTurn ?? runLeadTurn)({
        store, who: proof.who, session, thread, config: provider.config, key: provider.key, codexHome: provider.codexHome, message, requestId: claim.requestId,
        ...(attached.images.length === 0 ? {} : { images: attached.images }), ...(attached.entries.length === 0 ? {} : { attachmentFiles: attached.entries }),
        ...(attachmentFiles() === null ? {} : { attachments: attachmentFiles()! }),
        ...(message === claim.text ? {} : { queuedText: claim.text }),
        queuedMessageId: claim.message, queueClaim: { message: claim.message, runner: claim.runner, generation: claim.generation },
        queueContext: claim.context,
        // The live reply display starts only once this message holds the turn: a refused attempt never blanks the display
        // of a turn that is still running in the same conversation.
        onAdmitted: turn => {
          if (!queue.bindTurn(claim, turn)) throw new Error("The queued message changed before admission.");
          progress = options.live?.begin(claim.thread, claim.text, turn);
        },
        ...(context === undefined ? {} : { context }), channel: "console", clock, evidenceRoot: options.evidenceRoot,
        ...(options.live === undefined ? {} : { onProgress: (event: LeadProgress) => progress?.(event) }),
        // Before every step: still this claim, still this person at this generation and session, still the same projects.
        revalidate: async () => {
          if (holding()) { held = true; return { ok: false as const, reason: "access-changed" as const }; }
          const current = standing(claim);
          return queue.current(claim) && current.ok && current.who.ceilingDigest === proof.who.ceilingDigest ? { ok: true as const } : { ok: false as const, reason: "access-changed" as const };
        },
        ...(options.fetcher === undefined ? {} : { fetcher: options.fetcher }),
        ...(options.subscriptionRunner === undefined ? {} : { subscriptionRunner: options.subscriptionRunner }),
      }));
      if (outcome.ok) { queue.finish(claim, { status: "answered", turnId: outcome.turn }, clock()); return; }
      if ("refused" in outcome) {
        // Refused before admission because an update paused it: that is a wait too (the words stay; the pause ending wakes it).
        if (outcome.refused === "channel" && held) { if (queue.defer(claim, UPDATE_WAIT)) waiting.set(claim.message, stamp(claim)); }
        else if (WAITS.has(outcome.refused)) { if (queue.defer(claim, `Waiting: ${outcome.message}`)) waiting.set(claim.message, stamp(claim)); }
        else queue.finish(claim, { status: "failed", error: `Not sent: ${outcome.message}` }, clock());
        return;
      }
      // After admission: settled from the turn's record; only a message that received a finished answer is "answered".
      if ("turn" in outcome && turnAnsweredMessage(store, outcome.turn, claim.message)) {
        queue.finish(claim, { status: "answered", turnId: outcome.turn }, clock());
        return;
      }
      queue.finish(claim, { status: "failed", error: outcome.message, ...("turn" in outcome ? { turnId: outcome.turn } : {}) }, clock());
    } catch (error) {
      unsaved.set(claim.message, () => store.transact(() => afterThrow(claim, isDatabaseBusy(error))));
      try { saveThrown(); } catch { /* the next pass saves it */ }
    } finally {
      if (progress !== undefined) options.live?.end(claim.thread, outcome?.ok === true, progress);
      if (!closed && detached !== null) kickNow();
    }
  }

  async function pass(): Promise<void> {
    if (closed || passing || store.isDemo() || writerRecentlyBusy(store)) return;
    passing = true;
    try {
      saveThrown();
      // Timer-driven: a short wait at the lock (Store.briefly), so a busy database costs this pass, not fifteen seconds
      // of the whole console (self-healing, item 5). A busy pass is simply tried again on the next beat.
      briefly(store, () => {
        queue.reconcile(clock(), TURN_WALL_CLOCK_MS + 60_000);
        // Phone messages whose iPhone no longer stands end now, waiting or running (every road it lost standing by).
        cancelFallenPhoneWork(store, clock());
        cancelFallenJoinedPhoneWork(store, clock());
        pruneWaiting();
      }, 25);
      for (;;) {
        if (writerRecentlyBusy(store)) break;
        const claim = briefly(store, () => queue.claimNext(runner, clock(), row => waiting.get(row.message) !== stamp(row)), 25);
        if (claim === null) break;
        waiting.delete(claim.message);
        const work = run(claim);
        active.add(work);
        void work.finally(() => active.delete(work)).catch(() => undefined);
      }
    } catch (error) {
      if (isDatabaseBusy(error)) { markWriterBusy(store); return; }
      throw error;
    } finally { passing = false; }
  }

  const kickNow = (): void => {
    const scope = detached;
    if (scope === null || closed) return;
    scope.runInAsyncScope(() => { setImmediate(() => { void pass().catch(() => undefined); }); });
  };

  return {
    queue,
    /** Look now (a turn just ended, a message was just queued): the next message of each person may start. Safe to call
     * from a request: the pass runs in the server's own context, never the caller's. Before start, the timer will look. */
    kick: kickNow,
    /** One pass now, finished: every message it claimed has run (or waits again). For a caller that must know the queue
     * looked (a phone's send answers after its message was offered to the queue) and for tests. */
    async drain(): Promise<void> {
      await pass();
      await Promise.allSettled(active);
    },
    start(): void {
      if (timer !== null || closed) return;
      detached = new AsyncResource("lead-queue-runtime");
      // A pass that fails (a busy database) is tried again on the next beat: a rejection from a timer would end the process.
      detached.runInAsyncScope(() => { timer = setInterval(() => { void pass().catch(() => undefined); }, options.everyMs ?? 2_000); timer.unref(); });
    },
    /** Current number of deferred message stamps held in memory (for diagnostics and tests). */
    waitingSize: (): number => waiting.size,
    async close(): Promise<void> { closed = true; unsubQueueLeave(); waiting.clear(); if (timer !== null) clearInterval(timer); timer = null; await Promise.allSettled(active); try { saveThrown(); } catch { /* the next start settles it */ } },
  };
}
