import { matchesWorkflowTap } from "./workflow-tap.js";
import { leadRoute, sameMessage, type LeadRequest } from "./lead-policy.js";
export { isSafeInstantLocalProposal } from "./lead-policy.js";
import { draftedFor, withActor } from "./actor.js";
import { currentDirectCard, executeSharedAction, isChatAction, sharedActionPayload, sharedActionAllowsChallenge, sharedActionNeedsReview, startFromTerminalWords, typedStartOpens, phoneSharedActionAllowed, PHONE_CARDS_LIVE, PHONE_CARDS_LATER, PHONE_NOT_CONFIRMABLE, type SharedActionOptions } from './chat-actions.js';
import { TYPED_START_REFUSED, typedStartCard, typedStartOf } from "./typed-start.js";
/**
 * The confirm doors (mate arc §2, ruling 7; v3 §9): a pending proposal —
 * the lead's, or a coordinator's over the gateway — becomes an act only
 * here, as the operator's own act through the plane's existing
 * primitives, in ONE transaction that re-proves everything the card was
 * rendered under. The console and the CLI both call these; the HTTP edge
 * adds csrf and the cookie, the CLI adds the password — neither adds
 * authority the door does not check itself.
 *
 * The door's answer is typed and rendered on the card: `done` with the
 * plain words of what happened, or `refused` with the reason the primitive
 * gave. A stale proposal (the queue moved, the hold changed hands, the
 * scope was rewritten, the decision answered) is a refusal, never a
 * silent re-read.
 */
import { closedQuestionWords } from "./decision.js";
import { steerDestinationWords } from "./steer-status.js";
import { isCheckLevel, setTaskCheckLevel } from "./check-levels.js";
import { leadTurnKeepsProposals, verifiedAuthor, type LeadProposal, type Store } from "./store.js";
import { agentQuestion, answerAgentQuestion } from "./agent-board.js";
import type { VerifiedApprover } from "./principal.js";
import { isVerifiedApprover, reproveApprover } from "./principal.js";
import { TURN_WALL_CLOCK_MS } from './converse.js';
import { teamChatAuthorization, subscriptionTeamChatProvider, type TeamChatProviderResolver } from './team-chat-authorization.js';
import { readProjectAccess } from "./project-access.js";
import { TeamLeads } from './team-leads.js';
import {
  HandoffBriefBudgetError,
  HandoffBriefStorageError,
  handoffIntentDigest,
  handoffIntentDigestsMatch,
  parseConfirmedHandoffIntent,
  parseHandoffIntentInput,
  persistTaskHandoffIntent,
  type ConfirmedHandoffIntent,
} from "./agent-handoff.js";
import { validateTaskAgentChoice } from "./agentconfig.js";
import { fileTaskProposal } from "./proposal.js";
import { APPROVAL_PROOF, approvalOf, machineActing, proofDetailOf, proposeGuarded } from "./scope.js";
import { ACCEPT_PROVED_ACTION, askAboutResult } from "./assignment.js";
import { verifyPasskeyLease } from "./companion/passkey-gate.js";
import { isTaskSize, PHASES, specWords } from "./phase-routing.js";
import { isProviderId } from "./provider.js";
import type { Phase, ProviderId } from "./provider.js";
import { applyChatReview, type ReviewRequest } from "./chat-review.js";
import { applyChatTaskAction, mayChangeDependency, operatorRequired } from "./chat-task-actions.js";
import { currentLocalOwner, localOwnerRefusal, proposalLocalAct, withLocalAct, type Authority } from "./local-owner.js";
import { chatStartPreview, consumeChatStartPreview } from "./fast-start.js";
import { soloChatSeatRefusal } from "./install-mode.js";
import { rememberLessonParent } from "./review-lessons.js";
import { carryTaskSource } from "./task-source.js";

/** Easy-start C1: whether this door is a local owner's — named by the caller, or the chain's own (the stricter wins). */
function localDoor(options: Pick<DoorOptions, "authority">): boolean {
  return options.authority !== "full" || currentLocalOwner() !== null;
}
function localDoorWords(store: Store, name: string): string {
  return localOwnerRefusal(store.accountOf(name)?.passwordSet === true, "/chat").message;
}

export type ProposalKind = LeadProposal["kind"];

export type DoorOutcome =
  | { ok: true; kind: ProposalKind; said: string; taskId: string | null; href?: string; note?: number; awaiting?: true; already?: true }
  | { ok: false; kind: ProposalKind | null; reason: DoorRefusal; said: string };

type DoorRefusal =
  | "standing"
  | "not-yours"
  | "ceiling-changed"
  | "not-pending"
  | "session-ended"
  | "turn-not-answered"
  | "turn-running"
  | "not-confirmable"
  | "needs-confirm"
  | "stale"
  | "claimed"
  | "not-queued"
  | "unknown-task"
  | "unknown-decision"
  | "already-answered"
  | "expired"
  | "outside-ceiling"
  /** A phone's card that also needs its approvals unlocked (a steer Resume): the card stays pending. */
  | "needs-unlock"
  | "refused";

export type DoorOptions = {
  /**
   * Easy-start C1: whose authority confirms — a full session (or the CLI, a paired phone, a chat relay), or a laptop's
   * local owner. Named by every caller; the door also reads the local owner its chain acts as, and the stricter wins.
   */
  authority: Authority;
  /** Resolved inside the transaction. Without it, only current subscription terms are available. */
  chatProvider?: TeamChatProviderResolver;
  evidenceRoot?: string;
  /** Only the secure human review endpoint supplies this; never saved or model-authored. */
  actionReview?: SharedActionOptions["review"];
  /** The existing ceremony for an irreversible decision option: `confirm=yes`, typed explicitly (ruling 12). */
  confirm?: boolean;
  /** The web door only: a person's signed-in browser session, never a token. An approval from the web needs it. */
  person?: boolean;
  /** A linked chat's own binding: which chat the yes came from, for the ledger. */
  binding?: number;
  /** A paired iPhone's device id (ADR 0006 Slice 3): verified for solo seat standing inside the confirm transaction. */
  deviceId?: string;
  /** Only the dedicated, unlocked Direct Chat dispatch. Never a chat.card.confirm tap. */
  directChatRequest?: string;
  phoneChange?: ReturnType<typeof import("./companion/phone-policy.js").authorizePhoneChange>;
  workflowTap?: SharedActionOptions["workflowTap"];
  /** A typed yes to a Start card on Telegram (one-step-chat.md C5), set only by confirmTypedStart: the one new way past
   * the "confirm this" gate, for `task_start` alone. It is not `confirm`, mints no review and changes no `via`. */
  typedStart?: { provider: string; event: string };
  /** Which surface answered — recorded on the decision, the stop and the
   * proposal's outcome. Named by the caller, never defaulted (v3 review,
   * finding 1); `telegram` is the paired phone, never relabelled as the CLI. `phone` is the Toolroll iPhone app (a
   * paired device): never a person's session (no `person`, `typedStart` or `confirm`), and only phoneConfirmable cards. */
  via: "web" | "cli" | "telegram" | "slack" | "discord" | "teams" | "phone";
  /** Applied at once from this computer: the person saw no card. */
  instant?: boolean;
  /**
   * A composing caller already inside a transaction (the Telegram bridge
   * applies a tap in the update's own transaction) hands the door its
   * commit hook: the stop's process signal then fires after THAT commit,
   * never before it, exactly as the door's own transaction would order it.
   */
  deferSignal?: ((signal: () => void) => void) | undefined;
};

/** A coordinator proposal lives seven days (§9); the door refuses an older one whatever the sweep did (v3 review, finding 3). */
const COORDINATOR_PROPOSAL_TTL_MS = 7 * 24 * 3_600_000;

function payloadString(payload: Record<string, unknown>, key: string): string | null {
  const value = payload[key];
  return typeof value === "string" ? value : null;
}
function payloadNumber(payload: Record<string, unknown>, key: string): number | null {
  const value = payload[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function payloadStrings(payload: Record<string, unknown>, key: string): string[] {
  const value = payload[key];
  return Array.isArray(value) ? value.filter((one): one is string => typeof one === "string") : [];
}

function payloadPlanning(payload: Record<string, unknown>): "auto" | "required" | "skip" | null {
  const value = payload["planning"] ?? "auto";
  return value === "auto" || value === "required" || value === "skip" ? value : null;
}

/**
 * Confirm one of the lead's proposals as `who`. The whole check-and-act
 * is one transaction: brand and standing (re-proved inside); the
 * proposal's thread is this approver's; a LIVE session minted by this
 * generation under this ceiling; its turn answered; `pending →
 * confirming` CAS; the primitive; `confirming → confirmed | refused`.
 */
const VIA_WORDS: Record<DoorOptions["via"], string> = {
  web: "From the lead chat", cli: "From the command line", telegram: "From Telegram", slack: "From Slack", discord: "From Discord", teams: "From Teams",
  phone: "From the iPhone app",
};
const CARD_WORDS: Partial<Record<ProposalKind, string>> = {
  task: "New task", next: "Queue priority", reserve: "Worker assignment", hold: "Pause work", unhold: "Resume work",
  steer: "Guidance for the agent", scope: "Plan change", answer: "Decision answer", repair: "Waiting task",
  agents: "Agents change", task_action: "Task update", action: "Action",
};

/** Copy the outcome to an existing task conversation only when it belongs there. */
function recordInTaskChat(store: Store, who: VerifiedApprover, proposal: NonNullable<ReturnType<Store["getLeadProposal"]>>, outcome: Extract<DoorOutcome, { ok: true }>, via: DoorOptions["via"], now: Date): void {
  const target = typeof proposal.payload["task"] === "string" ? proposal.payload["task"] : proposal.kind === "task" ? outcome.taskId : null;
  if (target === null) return;
  const root = store.taskFamilyOf(target, who.repos, false)?.root.id ?? target;
  const source = store.getLeadThread(proposal.thread);
  if (source === null || (source.scope.kind === "task" && source.scope.key === root)) return;
  const where = via !== "web" ? VIA_WORDS[via] : source.scope.kind === "project" ? "From the project chat" : VIA_WORDS.web;
  const label = proposal.kind === "review" ? (proposal.payload["operation"] === "revise" ? "Changes to make" : "Note for later") : CARD_WORDS[proposal.kind] ?? "Action";
  const said = outcome.said.charAt(0).toUpperCase() + outcome.said.slice(1);
  store.appendLeadNote(store.liveLeadThreadFor(who.name, { kind: "task", key: root }), store.lookupRef(target)?.repo ?? null, `${where} — ${label}: ${said}`, now);
}

/** The plain reasons a card shows instead of its controls; the door refuses with the same words. */
const PROPOSAL_CONTRIBUTOR_REASON = "An authorized contributor can act on this proposal.";
export const PROPOSAL_CHAT_REASON = "Enable chat in this conversation before acting on a proposal.";
export const PROPOSAL_WAIT_REASON = "Available when the current reply finishes.";

/** Unbound claims get the same wall-clock allowance as a provider turn. */
export const TEAM_UNBOUND_CLAIM_MS = TURN_WALL_CLOCK_MS;

export type ProposalGate = { ok: true } | { ok: false; reason: Extract<DoorRefusal, "not-yours" | "session-ended" | "turn-running">; said: string };

/**
 * Whether `who` may act on a card in `thread` right now: the one gate the
 * cards and the confirm door share. Re-proved from saved state and live provider facts, so
 * every caller (console, CLI, Telegram) reaches the same answer: the thread
 * is theirs (or they contribute to its team conversation), chat is enabled
 * for it under their current generation, and no turn in that thread is
 * live. A team message still marked running after its turn finished is not
 * live; the delivery sweep settles it.
 */
export function proposalActGate(store: Store, who: { name: string; generation: number }, thread: number, now: Date, provider: TeamChatProviderResolver = () => subscriptionTeamChatProvider(store)): ProposalGate {
  const row = store.getLeadThread(thread);
  const shared = row === null ? undefined : store.handle.prepare("SELECT id,projects_json FROM team_conversation WHERE thread=?").get(thread);
  if (row === null || (shared ? !store.canUseTeamMateThread(who.name, who.generation, thread) : row.approver !== who.name)) return { ok: false, reason: "not-yours", said: PROPOSAL_CONTRIBUTOR_REASON };
  const session = shared ? store.teamMateSession(who.name, thread) : store.activeLeadSession(who.name);
  const authorized = shared
    ? teamChatAuthorization(store, who, { id: String(shared['id']), threadId: thread, projects: [...(readProjectAccess(shared['projects_json']) ?? [])] }, provider()).enabled
    : session !== null && session.endedAt === null && session.approverGeneration === who.generation;
  if (!authorized) {
    return { ok: false, reason: "session-ended", said: PROPOSAL_CHAT_REASON };
  }
  const live = store.handle.prepare(`SELECT 1 FROM mate_turn WHERE thread=? AND state IN ('queued','running')
    UNION ALL SELECT 1 FROM team_message q JOIN team_conversation c ON c.id=q.conversation LEFT JOIN mate_turn t ON t.id=q.turn_id
      WHERE c.thread=? AND q.status='running' AND ((q.turn_id IS NULL AND q.claimed_at>?) OR t.state IN ('queued','running')) LIMIT 1`).get(thread, thread, new Date(now.getTime() - TEAM_UNBOUND_CLAIM_MS).toISOString());
  return live === undefined ? { ok: true } : { ok: false, reason: "turn-running", said: PROPOSAL_WAIT_REASON };
}

const standingRefusal = () => ({ ok: false, kind: null, reason: "standing", said: "Your sign-in changed. Sign in again." }) as const;

function emitTeamProposalChanged(store: Store, shared: Record<string, unknown> | undefined, actor: string, now: Date) {
  if (shared) store.handle.prepare("INSERT INTO team_event(lead,conversation,kind,actor,created_at) VALUES(?,?,?,?,?)").run(shared["lead"], shared["id"], "proposal-changed", actor, now.toISOString());
}

function ownedLeadProposal(store: Store, who: VerifiedApprover, proposalId: number) {
  const proposal = store.getLeadProposal(proposalId);
  if (proposal === null) return null;
  const thread = store.getLeadThread(proposal.thread);
  const shared = thread === null ? undefined : store.handle.prepare("SELECT id,lead FROM team_conversation WHERE thread=?").get(thread.id);
  if (thread === null || (shared ? who.allProjects || !store.canUseTeamMateThread(who.name, who.generation, thread.id) : thread.approver !== who.name)) return null;
  return { proposal, thread, shared };
}

export function withDeferredSignals<T>(fn: (defer: (signal: () => void) => void) => T): T {
  const signals: (() => void)[] = [];
  const result = fn(signal => signals.push(signal));
  for (const signal of signals) signal();
  return result;
}

export function localActFor(store: Store, who: VerifiedApprover, proposal: Pick<LeadProposal, "kind" | "payload">, options: Pick<DoorOptions, "authority">):
  { ok: true; act: import("./local-owner.js").LocalOwnerAct | null } | { ok: false; outcome: DoorOutcome } {
  if (!localDoor(options)) return { ok: true, act: null };
  const op = proposal.kind === "action" ? sharedActionPayload(proposal.payload)?.operation : proposal.payload["operation"];
  const act = proposalLocalAct(proposal.kind, op);
  return act === null ? { ok: false, outcome: { ok: false, kind: proposal.kind, reason: "refused", said: localDoorWords(store, who.name) } } : { ok: true, act };
}

function runProposalBody(
  store: Store,
  who: VerifiedApprover,
  proposal: NonNullable<ReturnType<Store["getLeadProposal"]>>,
  now: Date,
  localAct: import("./local-owner.js").LocalOwnerAct | null,
  sharedOpts: SharedActionOptions,
  legacyOpts: DoorOptions & { allowMode?: boolean; deferSignal: NonNullable<import("./task-control.js").StopRequest["deferSignal"]> },
): DoorOutcome {
  const execute = <T,>(body: () => T): T => localAct === null ? body() : withLocalAct(localAct, body);
  return proposal.kind === "action"
    ? { ...execute(() => executeSharedAction(store, who, proposal.id, sharedActionPayload(proposal.payload)!, now, { ...sharedOpts, deferSignal: legacyOpts.deferSignal })), kind: proposal.kind }
    : execute(() => executeProposal(store, who, proposal.kind, proposal.payload, now, legacyOpts));
}

export function askAboutProposal(store: Store, who: VerifiedApprover, proposalId: number, now: Date, root?: string): void {
  const own = ownedLeadProposal(store, who, proposalId);
  if (!own) return;
  const act = phoneCardActOf(own.proposal);
  if (act?.kind !== "resume" && act?.kind !== "accept") return;
  const ref = store.lookupRef(act.task);
  if (!ref || !store.accountCanAccess(who.name, ref.repo) || store.getRun(act.runId)?.taskRef !== ref.id) return;
  if (act.kind === "resume") store.askAboutResume(act.runId, ref.id);
  else askAboutResult(store, act.task, act.receiptDigest, who, now, root);
}

export function confirmLeadProposal(store: Store, who: VerifiedApprover, proposalId: number, now: Date, options: DoorOptions): DoorOutcome {
  if (!isVerifiedApprover(who)) return standingRefusal();
  return withDeferredSignals(ownDefer => {
    const defer = options.deferSignal ?? ownDefer;
    return store.deciding<DoorOutcome>(() => askAboutProposal(store, who, proposalId, now, options.evidenceRoot), () => {
      if (!reproveApprover(store, who).ok) return standingRefusal();
      const own = ownedLeadProposal(store, who, proposalId);
      if (own === null) return { ok: false, kind: null, reason: "not-yours", said: "no such proposal" } as const;
      const { proposal, thread, shared } = own;
      // The card's own gate: chat enabled for this thread and no live turn in it.
      const gate = proposalActGate(store, who, thread.id, now, options.chatProvider);
      if (!gate.ok) return { ok: false, kind: proposal.kind, reason: gate.reason, said: gate.said } as const;
      const session = (shared ? store.teamMateSession(who.name, thread.id) : store.activeLeadSession(who.name))!;
      if (!who.acceptsHistory(thread.ceilingDigest) || !who.acceptsCeiling(proposal.ceilingDigest) || !who.acceptsCeiling(session.ceilingDigest)) {
        return { ok: false, kind: proposal.kind, reason: "ceiling-changed", said: "Your projects changed since this was drafted, so it can't be confirmed. Ask for it again." } as const;
      }
      const turn = store.getLeadTurn(proposal.turn);
      if (!leadTurnKeepsProposals(turn) || proposal.state === "drafting") {
        return { ok: false, kind: proposal.kind, reason: "turn-not-answered", said: "this proposal's turn did not finish — it cannot be confirmed" } as const;
      }
      if (proposal.kind === "cancel") return { ok: false, kind: proposal.kind, reason: "not-confirmable", said: "Cancel from the task page." } as const;
      if (proposal.kind === "control") return { ok: false, kind: proposal.kind, reason: "not-confirmable", said: "Open the linked control to complete this action." } as const;
      // The iPhone app (ADR 0006), before the CAS: only an allowlisted card, never with a person's flags; the card stays pending.
      if (options.via === "phone") {
        const workflow = proposal.kind === "action" && !shared && options.authority === "full" &&
          matchesWorkflowTap(options.workflowTap, who, proposalId, sharedActionPayload(proposal.payload), options.deviceId);
        if (options.workflowTap && !workflow) return standingRefusal();
        const refusal = !workflow && options.directChatRequest === undefined ? phoneDoorRefusal(proposal.kind, proposal.payload, options) : null;
        if (refusal !== null) return { ok: false, kind: proposal.kind, reason: "not-confirmable", said: refusal } as const;
        const seat = soloChatSeatRefusal(store, { provider: "phone", binding: undefined, deviceId: options.deviceId, approver: who.name });
        if (seat !== null) return { ok: false, kind: proposal.kind, reason: "standing", said: seat } as const;
        if (options.directChatRequest !== undefined) {
          const card = proposal.kind === "action" && proposal.state === "pending" && !shared && !store.isDemo()
            && options.deviceId && options.authority === "full" && store.isInstanceOperator(who.name)
            ? currentDirectCard(store, who, proposalId, "pending", now) : null;
          if (!card || !options.deviceId || !(options.phoneChange?.valid(now) ?? verifyPasskeyLease(store, { verb: "lead", accountName: who.name, repo: card.repo, proof: { kind: "lease", deviceId: options.deviceId }, now }).ok))
            return { ok: false, kind: proposal.kind, reason: "refused", said: "This chat card is no longer available." } as const;
          if (!store.casLeadProposal(proposalId, "pending", "confirming", who.name, { via: "phone", deviceId: options.deviceId, request: options.directChatRequest }, now))
            return { ok: false, kind: proposal.kind, reason: "not-pending", said: "This card was already used." } as const;
          return { ok: true, kind: proposal.kind, said: "Confirmed.", taskId: null } as const;
        }
        const target = typeof proposal.payload["task"] === "string" ? store.lookupRef(proposal.payload["task"]) : null;
        const locked = options.phoneChange?.valid(now) ? null : phoneUnlockRefusal(store, proposal.kind, proposal.payload, who, options.deviceId, target?.repo ?? null, now);
        if (locked !== null) return { ok: false, kind: proposal.kind, reason: "needs-unlock", said: locked } as const;
      }
      // A typed yes opens nothing but a Start card's own gate (checked with the action below): any other kind refuses.
      if (options.typedStart !== undefined && proposal.kind !== "action") return { ok: false, kind: proposal.kind, reason: "refused", said: TYPED_START_REFUSED } as const;
      if (proposal.kind === "action") {
        if (proposal.state !== "pending") return { ok: false, kind: proposal.kind, reason: "not-pending", said: "This proposal was already acted on." } as const;
        // A card of a kind that no longer exists (an act was removed since it was drafted) is stale, never run.
        if (typeof proposal.payload["operation"] === "string" && !isChatAction(proposal.payload["operation"])) return { ok: false, kind: proposal.kind, reason: "stale", said: "This action is no longer available. Ask for a fresh proposal." } as const;
        const action = sharedActionPayload(proposal.payload);
        if (action === null) return { ok: false, kind: proposal.kind, reason: "refused", said: "This action is incomplete." } as const;
        if (options.via === "cli" && action.operation === "task_start") return { ok: false, kind: proposal.kind, reason: "not-confirmable", said: startFromTerminalWords(store, action) } as const;
        const typed = typedStartOpens(store, proposal.id, action, { via: options.via, ...(options.typedStart === undefined ? {} : { typedStart: options.typedStart }), authority: localDoor(options) ? "local-owner" : "full" });
        if (options.typedStart !== undefined && !typed) return { ok: false, kind: proposal.kind, reason: "refused", said: TYPED_START_REFUSED } as const;
        const challenged = options.via !== "web" && options.via !== "cli" && options.via !== "phone" && ((options.confirm === true && sharedActionAllowsChallenge(action, options.via)) || typed);
        if (sharedActionNeedsReview(action, options.via) && !challenged && !options.workflowTap && (options.via !== "web" || options.actionReview === undefined || options.confirm !== true)) return { ok: false, kind: proposal.kind, reason: "needs-confirm", said: "Review this action in the secure confirmation screen." } as const;
      }
      // Easy-start C1, before the CAS: a local owner confirms only allowlisted kinds/operations.
      const local = localActFor(store, who, proposal, options);
      if (!local.ok) return local.outcome;
      // An irreversible answer takes the explicit field BEFORE the CAS: a missing confirmation leaves the card pending, not refused.
      if (proposal.kind === "answer" && proposal.payload["reversible"] === false && options.confirm !== true) {
        return { ok: false, kind: proposal.kind, reason: "needs-confirm", said: "an irreversible choice must be confirmed explicitly" } as const;
      }
      if (!store.casLeadProposal(proposalId, "pending", "confirming", who.name, null, now)) {
        return { ok: false, kind: proposal.kind, reason: "not-pending", said: "this proposal was already acted on" } as const;
      }
      const outcome = runProposalBody(store, who, proposal, now, local.act, {
        via: options.via, authority: local.act === null ? "full" : "local-owner",
        ...(options.person === undefined ? {} : { person: options.person }),
        ...(options.binding === undefined ? {} : { binding: options.binding }),
        ...(options.deviceId === undefined ? {} : { deviceId: options.deviceId }),
        ...(options.workflowTap ? { workflowTap: options.workflowTap } : {}),
        ...(options.evidenceRoot === undefined ? {} : { root: options.evidenceRoot }),
        ...(options.actionReview === undefined ? {} : { review: options.actionReview }),
        ...(options.confirm === undefined ? {} : { confirm: options.confirm }),
        ...(options.typedStart === undefined ? {} : { typedStart: options.typedStart }),
      }, { ...options, deferSignal: defer });
      if (!outcome.ok && outcome.reason === "needs-confirm") {
        store.casLeadProposal(proposalId, "confirming", "pending", null, null, now);
        return outcome;
      }
      // A first yes on protected work is kept, and the card stays pending for the second approver.
      if (outcome.ok && outcome.awaiting === true) {
        store.casLeadProposal(proposalId, "confirming", "pending", null, null, now);
        emitTeamProposalChanged(store, shared || undefined, who.name, now);
        return outcome;
      }
      if (!store.casLeadProposal(proposalId, "confirming", outcome.ok ? "confirmed" : "refused", who.name, { ...outcome, via: options.via }, now))
        throw Error("This proposal was already acted on.");
      if (outcome.ok && !shared) recordInTaskChat(store, who, proposal, outcome, options.via, now);
      if (shared) {
        if (outcome.ok && outcome.kind === "task" && outcome.taskId) new TeamLeads(store, () => store.handle.prepare("SELECT project FROM team_lead_project WHERE lead=?").all(shared["lead"]).map(row => String(row["project"]))).recordTaskOwner(outcome.taskId, String(shared["lead"]), String(shared["id"]), { name: who.name, generation: who.generation }, now);
        emitTeamProposalChanged(store, shared, who.name, now);
      }
      return outcome;
    }, () => ({ ok: false, kind: null, reason: "refused", said: "The work changed. Try again." }));
  });
}

/**
 * Execute one safe, reversible proposal immediately while its local solo turn is still running, through the exact
 * same doors and authority checks as `confirmLeadProposal`. Protected actions, approvals, merges, team rooms and
 * disallowed local-owner acts are refused cleanly (leaving the proposal drafting so it becomes a normal card).
 */
export function executeLocalInstantProposal(
  store: Store,
  who: VerifiedApprover,
  proposalId: number,
  now: Date,
  options: { authority: Authority; evidenceRoot?: string; chatProvider?: TeamChatProviderResolver },
  request?: LeadRequest,
): DoorOutcome {
  if (!isVerifiedApprover(who)) return standingRefusal();
  return withActor({ account: who.name, lead: true }, () => withDeferredSignals(defer => store.transact(() => {
    if (!reproveApprover(store, who).ok) return standingRefusal();
    const proposal = store.getLeadProposal(proposalId);
    if (proposal === null || proposal.state !== "drafting") return { ok: false, kind: proposal?.kind ?? null, reason: "not-pending", said: "That proposal is not ready." } as const;
    const thread = store.getLeadThread(proposal.thread);
    const shared = thread !== null && store.handle.prepare("SELECT id FROM team_conversation WHERE thread=?").get(thread.id);
    if (thread === null || shared || thread.approver !== who.name) return { ok: false, kind: proposal.kind, reason: "not-yours", said: "Instant actions are only for your own local conversation." } as const;
    if (!who.acceptsHistory(thread.ceilingDigest) || !who.acceptsCeiling(proposal.ceilingDigest)) return { ok: false, kind: proposal.kind, reason: "ceiling-changed", said: "Your projects changed." } as const;
    const live = store.getLeadTurn(proposal.turn);
    const route = request && leadRoute(store, who, proposal.kind, proposal.payload, request, now);
    if (!request?.local || route?.path !== "now" || route.tool === "tell_agent" || thread.closedAt || live?.state !== "running" || live.thread !== thread.id
      || live.approver !== who.name || live.deadlineAt <= now.toISOString() || !sameMessage(store, thread.id, proposal.turn, request.words)) {
      return { ok: false, kind: proposal.kind, reason: "needs-confirm", said: "This action still requires your confirmation." } as const;
    }
    const local = localActFor(store, who, proposal, options);
    if (!local.ok) return local.outcome;
    const selected = route.tool === "send_back" ? { ...proposal, payload: { ...proposal.payload, note: route.note } } : proposal;
    const outcome = runProposalBody(store, who, selected, now, local.act, {
      via: "web", person: true, authority: local.act === null ? "full" : "local-owner",
      ...(options.evidenceRoot === undefined ? {} : { root: options.evidenceRoot }),
    }, {
      authority: options.authority, via: "web", person: true, instant: true, allowMode: false, deferSignal: defer,
      ...(options.evidenceRoot === undefined ? {} : { evidenceRoot: options.evidenceRoot }),
      ...(options.chatProvider === undefined ? {} : { chatProvider: options.chatProvider }),
    });
    if (!outcome.ok) return outcome;
    if (selected !== proposal) store.handle.prepare("UPDATE lead_proposal SET payload_json=? WHERE id=?").run(JSON.stringify(selected.payload), proposalId);
    store.casLeadProposal(proposalId, "drafting", "confirmed", draftedFor(who.name, "lead", false), { ...outcome, via: "web", instant: true }, now);
    recordInTaskChat(store, who, proposal, outcome, "web", now);
    return outcome;
  })));
}

/** The operator declines the lead's card: `pending → dismissed`. */
export function dismissLeadProposal(store: Store, who: VerifiedApprover, proposalId: number, now: Date): boolean {
  if (!isVerifiedApprover(who)) return false;
  return store.transact(() => {
    if (!reproveApprover(store, who).ok) return false;
    const own = ownedLeadProposal(store, who, proposalId);
    if (own === null || !who.acceptsHistory(own.thread.ceilingDigest) || !who.acceptsCeiling(own.proposal.ceilingDigest)) return false;
    const changed = store.casLeadProposal(proposalId, "pending", "dismissed", who.name, null, now);
    // A dismissed Start card's preview can't be used again (one-step-chat.md C1): consumed in the same transaction.
    const start = changed && own.proposal.kind === "action" ? sharedActionPayload(own.proposal.payload) : null;
    if (start?.operation === "task_start" && typeof start.request["preview"] === "string") consumeChatStartPreview(store, start.request["preview"], now);
    if (changed) emitTeamProposalChanged(store, own.shared || undefined, who.name, now);
    return changed;
  });
}

/**
 * Confirm a coordinator's proposal (v3 §9) as `who`: any approver whose
 * ceiling admits the row's repo. One transaction: standing re-proved
 * inside; the repo inside this ceiling; `pending → confirming`; the shared
 * executor; `confirming → confirmed | refused`. No lead session is
 * involved — nothing here spends.
 */
export function confirmCoordinatorProposal(store: Store, who: VerifiedApprover, proposalId: number, now: Date, options: DoorOptions): DoorOutcome {
  if (!isVerifiedApprover(who)) return standingRefusal();
  // Easy-start C1: a coordinator's proposal is never a local owner's to confirm (work a coordinator files needs a password).
  if (localDoor(options)) return { ok: false, kind: null, reason: "refused", said: localDoorWords(store, who.name) };
  return withDeferredSignals(defer => store.transact(() => {
    if (!reproveApprover(store, who).ok) return standingRefusal();
    const proposal = store.getCoordinatorProposal(proposalId);
    if (proposal === null || !who.repos.includes(proposal.repo)) return { ok: false, kind: null, reason: "not-yours", said: "no such proposal in your projects" } as const;
    if (Date.parse(proposal.createdAt) + COORDINATOR_PROPOSAL_TTL_MS <= now.getTime()) {
      store.casCoordinatorProposal(proposalId, "pending", "expired", null, null, now);
      return { ok: false, kind: proposal.kind, reason: "expired", said: "this proposal is older than seven days — it expired" } as const;
    }
    if (proposal.kind === "cancel") return { ok: false, kind: proposal.kind, reason: "not-confirmable", said: "Cancel from the task page." } as const;
    if (options.via === "phone") {
      const refusal = phoneDoorRefusal(proposal.kind, proposal.payload, options);
      if (refusal !== null) return { ok: false, kind: proposal.kind, reason: "not-confirmable", said: refusal } as const;
    }
    if (proposal.kind === "answer" && proposal.payload["reversible"] === false && options.confirm !== true) {
      return { ok: false, kind: proposal.kind, reason: "needs-confirm", said: "an irreversible choice must be confirmed explicitly" } as const;
    }
    if (!store.casCoordinatorProposal(proposalId, "pending", "confirming", who.name, null, now)) {
      return { ok: false, kind: proposal.kind, reason: "not-pending", said: "this proposal was already acted on" } as const;
    }
    const outcome = executeProposal(store, who, proposal.kind, proposal.payload, now, { ...options, scopeAuthor: "coordinator", deferSignal: defer });
    store.casCoordinatorProposal(proposalId, "confirming", outcome.ok ? "confirmed" : "refused", who.name, { ...outcome }, now);
    return outcome;
  }));
}

export function dismissCoordinatorProposal(store: Store, who: VerifiedApprover, proposalId: number, now: Date): boolean {
  if (!isVerifiedApprover(who)) return false;
  return store.transact(() => {
    if (!reproveApprover(store, who).ok) return false;
    const proposal = store.getCoordinatorProposal(proposalId);
    if (proposal === null || !who.repos.includes(proposal.repo)) return false;
    return store.casCoordinatorProposal(proposalId, "pending", "dismissed", who.name, null, now);
  });
}

type ExecBase = {
  store: Store;
  actor: VerifiedApprover;
  kind: ProposalKind;
  payload: Record<string, unknown>;
  now: Date;
  options: DoorOptions & { scopeAuthor?: "mate" | "coordinator"; allowMode?: boolean; deferSignal: NonNullable<import("./task-control.js").StopRequest["deferSignal"]> };
  admitted: (repo: string | null) => boolean;
  refuse: (reason: DoorRefusal, said: string) => DoorOutcome;
};
type TaskExec = ExecBase & { taskId: string; ref: NonNullable<ReturnType<Store["lookupRef"]>> };

function placeUnchanged(store: Store, taskId: string, payload: Record<string, unknown>): boolean {
  const here = store.queuePosition(taskId);
  const sawPosition = payloadNumber(payload, "position");
  const sawColumn = payload["column"];
  return here !== null && here.position === sawPosition && (here.column ?? null) === (typeof sawColumn === "string" ? sawColumn : null);
}

function executeSteer({ store, actor, kind, payload, now, options, ref, taskId, refuse }: TaskExec): DoorOutcome {
  const taskName = payloadString(payload, "taskTitle") ?? taskId;
  const mode = payload["mode"];
  // The words are the draft's, so the note says so. The person's own name stays for what they typed.
  const by = verifiedAuthor(draftedFor(actor.name, options.scopeAuthor === "coordinator" ? "program" : "lead", options.instant !== true));
  if (mode === "resume") {
    if (options.via === "phone") {
      const locked = options.phoneChange?.valid(now) ? null : phoneUnlockRefusal(store, kind, payload, actor, options.deviceId, ref.repo, now);
      if (locked !== null) return refuse("needs-unlock", locked);
    }
    const sawRun = payloadNumber(payload, "sawRun"), request = payloadString(payload, "request");
    if (sawRun === null || request === null) return refuse("refused", "this proposal is missing what it saw");
    const asked = store.requestResume({ taskId, runId: sawRun, by: options.instant ? by : verifiedAuthor(actor.name), via: options.via === "phone" ? "phone" : "chat", requestId: request }, now);
    if (!asked.ok) {
      return refuse(asked.reason === "stale" || asked.reason === "not-paused" ? "stale" : "refused",
        asked.reason === "stale" ? "that build has stopped taking notes — look again" : asked.reason === "not-paused" ? "that build isn't paused any more — look again" : asked.detail);
    }
    return { ok: true, kind, said: `Resuming ${taskName} where it stopped.`, taskId };
  }
  if (mode === "pause" || mode === "pause-and-steer") {
    const sawRun = payloadNumber(payload, "sawRun"), request = payloadString(payload, "request"), note = payloadString(payload, "note");
    if (sawRun === null || request === null || (mode === "pause-and-steer" && note === null)) return refuse("refused", "this proposal is missing what it saw");
    const asked = store.requestPause({ taskId, runId: sawRun, by: options.instant ? by : verifiedAuthor(actor.name), via: options.via === "phone" ? "phone" : "chat", requestId: request, ...(mode === "pause-and-steer" ? { note: note as string, noteBy: by } : {}) }, now);
    if (!asked.ok) return refuse(asked.reason === "stale" ? "stale" : "refused", asked.reason === "stale" ? "that build has stopped taking notes — look again" : asked.detail);
    return { ok: true, kind, said: mode === "pause" ? `Pausing ${taskName}. Its next note continues it.` : `Pausing ${taskName}, then sending your note.`, taskId };
  }
  const note = payloadString(payload, "note");
  if (note === null) return refuse("refused", "this proposal carries no guidance");
  const question = payloadNumber(payload, "question");
  if (question !== null) {
    const asked = agentQuestion(store, question);
    if (asked === null || asked.taskRef !== ref.id) return refuse("stale", "that question is not on this task");
    const answered = answerAgentQuestion(store, { question, answer: note, author: actor.name, at: now, file: (task, text) => store.fileSteerNote(task, by, text, now) });
    if (!answered.ok) {
      return answered.reason === "invalid-answer" || answered.reason === "not-saved"
        ? refuse("refused", answered.problem ?? "that reply could not be saved")
        : refuse("stale", "the agent's question already closed or its attempt ended — look again");
    }
    return { ok: true, kind, said: `Reply sent to the agent working on ${taskName}.`, taskId, note: answered.note };
  }
  const filed = store.fileSteerNote(taskId, by, note, now);
  if (!filed.ok) {
    const said = filed.reason === "task-finished" ? "this task is finished — guidance has no next attempt to reach" : filed.reason === "invalid-note" ? (filed.problem ?? "that guidance could not be saved") : "no such task";
    return refuse("refused", said);
  }
  const steered = store.lookupRef(taskId);
  const live = steered !== null && store.steeringLiveBuild(steered.id, now) !== null;
  const liveInput = steered !== null && store.liveInputRun(steered.id, now) !== null;
  return { ok: true, kind, said: `Guidance saved for ${taskName}. ${steerDestinationWords(live, liveInput)}`, taskId, note: filed.id };
}

function executeRepair({ store, actor, kind, payload, now, taskId, admitted, refuse }: TaskExec): DoorOutcome {
  const blocker = payloadString(payload, "blocker"), operation = payloadString(payload, "operation"), sawBlockerState = payloadString(payload, "sawBlockerState");
  const taskName = payloadString(payload, "taskTitle") ?? taskId, blockerName = payloadString(payload, "blockerTitle") ?? blocker ?? "that task";
  if (blocker === null || !store.blockers(taskId).includes(blocker)) return refuse("stale", "this task no longer waits for that work — look again");
  if (!mayChangeDependency(store, actor.name, operation)) return refuse("refused", operatorRequired);
  const blockerRef = store.lookupRef(blocker);
  if (!blockerRef || !admitted(blockerRef.repo)) return refuse("refused", "That dependency is outside this conversation’s projects.");
  const blockerTask = store.getTask(blocker);
  if (blockerTask === null || blockerTask.state !== sawBlockerState || (blockerTask.state !== "failed" && blockerTask.state !== "cancelled")) {
    return refuse("stale", "the task it was waiting for changed since this was proposed — look again");
  }
  if (operation === "retry") {
    if (blockerTask.state !== "failed") return refuse("stale", "that failed task cannot be tried again from this conversation");
    const retried = store.requeueTask(blocker, actor.name, now);
    return retried.ok ? { ok: true, kind, said: `${blockerName} was queued again; ${taskName} will follow when it finishes`, taskId } : refuseFromReason(kind, retried.reason);
  }
  if (operation === "unlink") {
    return store.removeEdge(taskId, blocker).ok ? { ok: true, kind, said: `${taskName} can now continue without ${blockerName}`, taskId } : refuse("stale", "this task no longer waits for that work — look again");
  }
  if (operation === "replace") {
    const replacement = payloadString(payload, "replacement"), replacementName = payloadString(payload, "replacementTitle") ?? replacement ?? "the selected task";
    const replacementRef = replacement === null ? null : store.lookupRef(replacement), replacementTask = replacement === null ? null : store.getTask(replacement);
    if (replacement === null || replacementRef === null || !admitted(replacementRef.repo) || replacementTask === null || (replacementTask.state !== "queued" && replacementTask.state !== "running")) {
      return refuse("stale", "the selected task is no longer unfinished work in your projects — look again");
    }
    const replaced = store.replaceEdge(taskId, blocker, replacement);
    return replaced.ok ? { ok: true, kind, said: `${taskName} will now wait for ${replacementName} instead of ${blockerName}`, taskId } : refuse("stale", `this task could not wait for the selected work — ${replaced.reason}`);
  }
  return refuse("refused", "this request does not say how the waiting task should continue");
}

const DIRECT_EXECUTORS: Partial<Record<ProposalKind, (ctx: ExecBase) => DoorOutcome>> = {
  task: ({ store, actor, kind, payload, now, admitted, refuse }) => {
    const repo = payloadString(payload, "repo"), title = payloadString(payload, "title"), goal = payloadString(payload, "goal"), planning = payloadPlanning(payload);
    if (!admitted(repo) || title === null || goal === null) return refuse("outside-ceiling", "that project is not one of yours");
    if (planning === null) return refuse("refused", "that proposal carries an invalid planning choice");
    const rawIntent = payload["handoffIntent"];
    const rawIntentDigest = payload["handoffIntentDigest"];
    let confirmedIntent: ConfirmedHandoffIntent | null = null;
    if (rawIntentDigest !== undefined) {
      confirmedIntent = parseConfirmedHandoffIntent(rawIntent);
      if (confirmedIntent === null || !handoffIntentDigestsMatch(handoffIntentDigest(confirmedIntent), rawIntentDigest)) {
        return refuse("refused", "Task handoff intent does not match the confirmed digest.");
      }
    }
    const parsedIntent = confirmedIntent === null && rawIntent !== undefined && rawIntent !== null && typeof rawIntent === "object" && !Array.isArray(rawIntent)
      ? parseHandoffIntentInput(rawIntent as Record<string, unknown>, null, { allowUserWordsField: true })
      : null;
    if (parsedIntent !== null && !parsedIntent.ok) return refuse("refused", parsedIntent.message);
    const intent = confirmedIntent ?? (parsedIntent?.ok ? parsedIntent.intent : null);
    const isInvestigate = payload["report"] === true || intent?.mode === "investigate";
    const baseTouches = payloadStrings(payload, "touches");
    const mergedTouches = intent?.boundaries?.ownsPaths?.length
      ? [...new Set([...baseTouches, ...intent.boundaries.ownsPaths])].slice(0, 50)
      : baseTouches;
    const parseAgentChoice = (raw: unknown, role: "builder" | "reviewer"): { ok: true; spec: { provider: string; model: string } | null } | { ok: false; message: string } => {
      if (raw === undefined || raw === null) return { ok: true, spec: null };
      if (typeof raw !== "object" || Array.isArray(raw)) return { ok: false, message: `Invalid ${role} agent choice.` };
      const rec = raw as Record<string, unknown>;
      if (typeof rec["provider"] !== "string" || typeof rec["model"] !== "string") return { ok: false, message: `Invalid ${role} agent choice.` };
      const checked = validateTaskAgentChoice(store, repo as string, role, `${rec["provider"]}:${rec["model"]}`);
      return checked.ok ? { ok: true, spec: checked.spec } : { ok: false, message: checked.problem };
    };
    const builderChoice = parseAgentChoice(payload["builderAgent"], "builder");
    if (!builderChoice.ok) return refuse("refused", builderChoice.message);
    const reviewerChoice = parseAgentChoice(payload["reviewerAgent"], "reviewer");
    if (!reviewerChoice.ok) return refuse("refused", reviewerChoice.message);
    const filed = fileTaskProposal(store, {
      title, repo: repo as string, goal, outOfScope: payloadString(payload, "not"), touches: mergedTouches, acceptance: payload["acceptance"],
      ...(isInvestigate ? { deliverable: "report" as const } : {}), planning, filedVia: "mate", filedBy: { name: actor.name, kind: "person" as const }, proposedVia: "mate", admittedRepos: [...actor.repos],
      ...(builderChoice.spec === null ? {} : { builderAgent: builderChoice.spec }),
      ...(reviewerChoice.spec === null ? {} : { reviewerAgent: reviewerChoice.spec }),
    }, now);
    if (!filed.ok) return refuse("refused", `not filed: ${filed.message}`);
    // From a report (lead-tools.ts): it keeps where that task came from.
    const follows = payloadString(payload, "follows");
    if (follows !== null) { carryTaskSource(store, follows, filed.id, now); rememberLessonParent(store, follows, filed.id, now); }
    if (isCheckLevel(payload["checks"])) setTaskCheckLevel(store, filed.id, payload["checks"], actor.name, now);
    if (confirmedIntent !== null) {
      try {
        persistTaskHandoffIntent(store, filed.id, confirmedIntent, { replace: true });
      } catch (error) {
        if (error instanceof HandoffBriefBudgetError || error instanceof HandoffBriefStorageError) {
          return refuse("refused", error.message);
        }
        throw error;
      }
    } else if (intent !== null) {
      const scope = store.getScope(filed.id);
      try {
        persistTaskHandoffIntent(
          store,
          filed.id,
          {
            ...intent,
            objective: intent.objective ?? goal,
            mode: intent.mode ?? (isInvestigate ? "investigate" : "build"),
            acceptance: intent.acceptance ?? (scope?.acceptance ?? []).map(a => a.statement),
            constraints: [...(intent.constraints ?? []), ...(scope?.outOfScope ? [scope.outOfScope] : [])],
          },
          { replace: true },
        );
      } catch (error) {
        if (error instanceof HandoffBriefBudgetError || error instanceof HandoffBriefStorageError) {
          return refuse("refused", error.message);
        }
        throw error;
      }
    }
    return { ok: true, kind, said: filed.planning ? `filed ${filed.id} — the planner is reading the project before you approve anything` : `Filed ${filed.id}. Approve its plan to start work.`, taskId: filed.id };
  },
  answer: ({ store, actor, kind, payload, now, options, admitted, refuse }) => {
    const decisionId = payloadNumber(payload, "decision"), option = payloadString(payload, "option");
    const decision = decisionId === null ? null : store.getDecision(decisionId);
    if (decision === null || option === null) return refuse("unknown-decision", "no such decision");
    const run = store.getRun(decision.run), ref = run === null ? null : store.refById(run.taskRef);
    if (ref === null || !admitted(ref.repo)) return refuse("unknown-decision", "no such decision in your projects");
    const chosen = decision.options.find(one => one.id === option);
    if (chosen === undefined) return refuse("stale", "that option no longer exists on the decision");
    if (decision.supersededReason !== null) return refuse("stale", closedQuestionWords(decision.supersededReason));
    if (decision.state === "answered") return refuse("already-answered", "already answered — somebody got there first");
    if (decision.state !== "open" || (decision.deadline !== null && Date.parse(decision.deadline) <= now.getTime())) {
      return refuse("stale", "this decision is no longer open — answer it on its own page if you still mean to");
    }
    if (!chosen.reversible && options.confirm !== true) return refuse("needs-confirm", "an irreversible choice must be confirmed explicitly");
    if (options.via === "phone" && !chosen.reversible) return refuse("not-confirmable", PHONE_NOT_CONFIRMABLE);
    if (options.via === "phone" && !PHONE_CARDS_LIVE) return refuse("not-confirmable", PHONE_CARDS_LATER);
    const answered = store.answerDecision({ id: decision.id, choice: chosen.id, by: actor.name, via: options.via }, now);
    if (!answered.ok || answered.duplicate === true) {
      return !answered.ok && answered.reason !== "already-answered" ? refuse("refused", `not answered: ${answered.reason}`) : refuse("already-answered", "already answered — somebody got there first");
    }
    return { ok: true, kind, said: `decision #${decision.id} answered: ${chosen.label}`, taskId: ref.externalId };
  },
};

const TASK_EXECUTORS: Partial<Record<ProposalKind, (ctx: TaskExec) => DoorOutcome>> = {
  task_action: ({ store, actor, kind, payload, now, options, refuse }) => {
    const result = applyChatTaskAction(store, actor, payload, now, options.via !== "cli", { deferSignal: options.deferSignal, via: options.via, person: doorPerson(options), ...(options.evidenceRoot === undefined ? {} : { evidenceRoot: options.evidenceRoot }), ...(options.binding === undefined ? {} : { binding: options.binding }), ...(options.deviceId === undefined ? {} : { deviceId: options.deviceId }) });
    return result.ok ? { ok: true, kind, taskId: result.taskId, said: result.said } : refuse("stale", result.message);
  },
  next: ({ store, kind, payload, now, taskId, refuse }) => {
    const sawRevision = payloadNumber(payload, "queueRevision");
    if (sawRevision === null || sawRevision !== store.queueRevision() || !placeUnchanged(store, taskId, payload)) return refuse("stale", "the queue moved since this was proposed — look again");
    const moved = store.moveTaskNext(taskId, now);
    return moved.ok ? { ok: true, kind, said: `${taskId} moved to the front of its column`, taskId } : refuseFromReason(kind, moved.reason);
  },
  reserve: ({ store, kind, payload, now, taskId, refuse }) => {
    const sawRevision = payloadNumber(payload, "queueRevision"), worker = payload["worker"];
    if (sawRevision === null || (worker !== null && typeof worker !== "string")) return refuse("stale", "this proposal is missing what it saw");
    if (!placeUnchanged(store, taskId, payload)) return refuse("stale", "the queue moved since this was proposed — look again");
    const moved = store.moveTask({ taskId, toRunner: worker as string | null, beforeTaskId: null, queueRevision: sawRevision }, now);
    return moved.ok ? { ok: true, kind, said: worker === null ? `${taskId} released to the shared queue` : `${taskId} reserved for ${worker as string}`, taskId } : refuseFromReason(kind, moved.reason);
  },
  hold: ({ store, kind, payload, now, ref, taskId, refuse }) => {
    const reason = payloadString(payload, "reason");
    if (reason === null) return refuse("refused", "this proposal carries no reason");
    const standing = store.activeHolds(ref.id, now).find(one => one.ownerKind === "operator") ?? null;
    const sawHold = payload["sawHold"];
    if ((standing?.id ?? null) !== (typeof sawHold === "number" ? sawHold : null)) return refuse("stale", "the hold on this task changed since this was proposed — look again");
    store.hold(ref.id, reason, null, now);
    return { ok: true, kind, said: `${taskId} held: ${reason}`, taskId };
  },
  unhold: ({ store, kind, payload, now, ref, taskId, refuse }) => {
    const holdId = payloadNumber(payload, "holdId");
    const standing = store.activeHolds(ref.id, now).find(one => one.ownerKind === "operator") ?? null;
    if (standing === null || standing.id !== holdId) return refuse("stale", "that hold is no longer the one standing — look again");
    store.unhold(ref.id);
    return { ok: true, kind, said: `${taskId} released from its hold`, taskId };
  },
  steer: executeSteer,
  repair: executeRepair,
  agents: ({ store, actor, kind, payload, now, ref, taskId, refuse }) => {
    // Re-proves standing, digest CAS, live claim, and configured pair inside store.editTaskRoute.
    const phase = payload["phase"], clear = payload["clear"] === true, provider = payloadString(payload, "provider"), model = payloadString(payload, "model");
    const size = payload["size"], risky = payload["risky"];
    if (size !== undefined && (!isTaskSize(size) || typeof risky !== "boolean")) return refuse("refused", "this proposal carries an unknown size");
    if (phase !== undefined && (typeof phase !== "string" || !PHASES.includes(phase as Phase))) return refuse("refused", "this proposal names an unknown role");
    if (phase === undefined && size === undefined) return refuse("refused", "this proposal changes nothing about the agents");
    let override: { phase: Phase; provider: ProviderId; model: string } | { phase: Phase; clear: true } | undefined;
    if (typeof phase === "string") {
      if (clear) override = { phase: phase as Phase, clear: true };
      else {
        if (provider === null || model === null || !isProviderId(provider)) return refuse("refused", "this proposal names no exact agent");
        override = { phase: phase as Phase, provider, model };
      }
    }
    const reviewRoute = phase === "review" ? payloadString(payload, "sawReviewRoute") : null;
    if (phase === "review" && reviewRoute === null) return refuse("stale", "Check the current reviewer and propose the change again.");
    const edited = store.editTaskRoute(ref.id, {
      ...(reviewRoute === null ? {} : { expectReviewRoute: reviewRoute }),
      by: actor.name,
      authenticate: () => { const s = reproveApprover(store, actor); return s.ok ? { ok: true } : { ok: false, reason: `your approver standing changed (${s.reason}) — sign in again` }; },
      ...(isTaskSize(size) && typeof risky === "boolean" ? { size: { size, risky } } : {}),
      ...(override === undefined ? {} : { override }),
      expectDigest: payloadString(payload, "sawDigest"),
      configured: true,
    }, now);
    if (!edited.ok) {
      if (edited.reason === "not-configured") return refuse("stale", `${specWords({ provider: provider as string, model: model as string })} is no longer one of the configured agents for that role — look again`);
      if (edited.reason === "changed") return refuse("stale", edited.detail);
      if (edited.reason === "live-claim") return refuse("claimed", "this task is being built right now");
      if (edited.reason === "unauthenticated") return refuse("standing", edited.detail);
      if (edited.reason === "no-task") return refuse("unknown-task", "no such task");
      return refuse("refused", edited.detail);
    }
    const routed = taskId === null ? null : store.getScope(taskId);
    if (routed !== null && taskId !== null) store.recordScopeAuthor(taskId, routed.digest, actor.name, now);
    const taskName = payloadString(payload, "taskTitle") ?? taskId;
    const roleWord = typeof phase === "string" ? ({ plan: "planner", build: "builder", repair: "repair", review: "reviewer" } as Record<string, string>)[phase] ?? phase : null;
    const changed = [
      ...(isTaskSize(size) ? [`it is now a ${size}${risky === true ? ", risky" : ""} change`] : []),
      ...(roleWord === null ? [] : clear ? [`the ${roleWord} choice was cleared — the recommendation stands again`] : [`the ${roleWord} is now ${specWords({ provider: provider as string, model: model as string })}`]),
    ];
    return { ok: true, kind, said: `Agents changed for ${taskName}: ${changed.join("; ")}${edited.staled ? " — the earlier approval no longer covers this task; approve it again" : ""}${edited.replanned ? " — a new plan was requested" : ""}`, taskId };
  },
  scope: ({ store, actor, kind, payload, now, options, ref, taskId, refuse }) => {
    const goal = payloadString(payload, "goal");
    if (goal === null) return refuse("refused", "this proposal carries no goal");
    const proposed = proposeGuarded(store, { taskId, author: actor.name, goal, outOfScope: payloadString(payload, "not"), touches: payloadStrings(payload, "touches"), acceptance: payload["acceptance"], sawDigest: payloadString(payload, "sawDigest"), taskRef: ref.id, proposedVia: options.scopeAuthor ?? "mate", now });
    return proposed.ok ? { ok: true, kind, said: `${taskId}'s plan changed. Approve it on the task page.`, taskId } : refuseFromReason(kind, proposed.reason);
  },
};

/**
 * The shared executor: one kind, one payload, the operator's own act through the primitive that owns it.
 * Module-private: only the doors above reach it, and it re-proves brand and standing itself.
 */
function executeProposal(
  store: Store,
  actor: VerifiedApprover,
  kind: ProposalKind,
  payload: Record<string, unknown>,
  now: Date,
  options: DoorOptions & { scopeAuthor?: "mate" | "coordinator"; allowMode?: boolean; deferSignal: NonNullable<import("./task-control.js").StopRequest["deferSignal"]> },
): DoorOutcome {
  if (!isVerifiedApprover(actor) || !reproveApprover(store, actor).ok) return { ok: false, kind, reason: "standing", said: "Your sign-in changed. Sign in again." };
  if (options.via === "phone") {
    const refusal = phoneDoorRefusal(kind, payload, options);
    if (refusal !== null) return { ok: false, kind, reason: "not-confirmable", said: refusal };
  }
  if (options.via !== "web" && options.via !== "cli") {
    const solo = soloChatSeatRefusal(store, { provider: options.via, binding: options.binding, deviceId: options.deviceId, approver: actor.name });
    if (solo !== null) return { ok: false, kind, reason: "standing", said: solo };
  }
  const admitted = (repo: string | null): boolean => repo !== null && actor.repos.includes(repo) && store.accountCanAccess(actor.name, repo);
  const refuse = (reason: DoorRefusal, said: string): DoorOutcome => ({ ok: false, kind, reason, said });
  const base: ExecBase = { store, actor, kind, payload, now, options, admitted, refuse };
  const direct = DIRECT_EXECUTORS[kind];
  if (direct !== undefined) return direct(base);
  const taskExec = TASK_EXECUTORS[kind];
  if (kind !== "review" && taskExec === undefined) return refuse("not-confirmable", "this kind of proposal has no door");
  const taskId = payloadString(payload, "task");
  if (taskId === null) return refuse("unknown-task", "no such task");
  const ref = store.lookupRef(taskId);
  if (ref === null || !admitted(ref.repo)) return refuse("unknown-task", "no such task in your projects");
  if (kind === "review") {
    if (options.evidenceRoot === undefined) return refuse("refused", "The saved result is not available on this connection.");
    const request = { ...payload, approveNow: payload["approveNow"] === true && options.via === "web" && options.person === true } as unknown as ReviewRequest;
    if (request.snapshot == null || request.snapshot.task !== taskId || (request.operation !== "note" && request.operation !== "revise")) return refuse("refused", "This feedback card is incomplete. Ask again.");
    // A review card is the lead's (or a coordinator's) proposal; a person confirming it here decided the result needs
    // these changes, so the revision is theirs. Under the lead's own chain or a remote run nobody confirmed it: lead.
    const allowMode = options.allowMode ?? (options.via !== "cli");
    const result = applyChatReview(store, actor, options.evidenceRoot, request, now, allowMode, machineActing() ? "lead" : "person");
    return result.ok ? { ok: true, kind, taskId: result.taskId, said: result.said } : refuse("stale", result.message);
  }
  return taskExec!({ ...base, taskId, ref });
}

function refuseFromReason(kind: ProposalKind, reason: string): DoorOutcome {
  const known: Record<string, { reason: DoorRefusal; said: string }> = {
    stale: { reason: "stale", said: "the queue moved since this was proposed — look again" },
    changed: { reason: "stale", said: "the scope was rewritten since this was proposed — look again" },
    claimed: { reason: "claimed", said: "this task is being built right now" },
    "not-queued": { reason: "not-queued", said: "only queued work can move — this task is not waiting in the queue" },
    "unknown-task": { reason: "unknown-task", said: "no such task" },
  };
  const typed = known[reason];
  return typed === undefined ? { ok: false, kind, reason: "refused", said: `refused: ${reason}` } : { ok: false, kind, ...typed };
}

// ---- a typed yes to a Start card (docs/plans/one-step-chat.md C5) -----------------------------------------------------

export type TypedStartOutcome = { ok: true; taskId: string; said: string } | { ok: false; said: string };
/** What a typed yes that started the work says (the tap's own words). */
export const TYPED_START_STARTED = "Started. It's building now.";

/**
 * Act on a typed yes recorded at ingress, as the Telegram worker takes its message (no lead turn runs for it). ONE
 * transaction: a settled record returns its saved outcome (a redelivery, or a crash after the write); otherwise the
 * approver and the pairing are re-proved, the card is found again from the tables by the same ids (the last sent part,
 * the reply or the very next message, the one pending proposal from an answered turn in the person's own thread), its
 * stamp must still be the one recorded and its preview unexpired and unused, and then it confirms through the door with
 * `typedStart`: everything after that gate is the tap's road (the single-use step, the person's own chat setting and
 * limits, fastStartBuild, approve()). Any failed check settles the record as not counted, and nothing starts.
 */
export function confirmTypedStart(store: Store, who: VerifiedApprover | null, typed: { provider: "telegram"; event: string }, now: Date, options: { binding: number; evidenceRoot?: string }): TypedStartOutcome {
  return store.transact((): TypedStartOutcome => {
    const row = typedStartOf(store, typed.provider, typed.event);
    if (row === null) return { ok: false, said: TYPED_START_REFUSED };
    if (row.outcome !== null) return row.outcome === "started" && row.taskId !== null ? { ok: true, taskId: row.taskId, said: TYPED_START_STARTED } : { ok: false, said: TYPED_START_REFUSED };
    const settle = (outcome: "started" | "refused" | "not-counted", taskId: string | null, said: string): TypedStartOutcome => {
      store.handle.prepare("UPDATE chat_typed_start SET outcome = ?, task_id = ?, finished = ? WHERE provider = ? AND event = ? AND outcome IS NULL")
        .run(outcome, taskId, now.toISOString(), typed.provider, typed.event);
      return outcome === "started" && taskId !== null ? { ok: true, taskId, said } : { ok: false, said };
    };
    const notCounted = (): TypedStartOutcome => settle("not-counted", null, TYPED_START_REFUSED);
    if (who === null || !isVerifiedApprover(who) || !reproveApprover(store, who).ok) return notCounted();
    const binding = store.liveTelegramBindingById(options.binding);
    if (binding === null || binding.approver !== who.name || binding.approverGeneration !== who.generation) return notCounted();
    const message = store.handle.prepare("SELECT binding, channel, ts, thread FROM chat_event WHERE provider = 'telegram' AND id = ? AND kind = 'message'").get(typed.event);
    if (message === undefined || Number(message["binding"]) !== binding.id || String(message["channel"]) !== binding.chatId) return notCounted();
    const again = typedStartCard(store, { binding: binding.id, chatId: binding.chatId, approver: who.name }, { id: String(message["ts"]), replyTo: message["thread"] === "" ? null : String(message["thread"]) });
    if (again === null || again.proposal !== row.proposal || again.cardMessage !== row.cardMessage || again.how !== row.how || again.stamp !== row.stamp) return notCounted();
    const proposal = store.getLeadProposal(row.proposal);
    const action = proposal?.kind === "action" ? sharedActionPayload(proposal.payload) : null;
    if (proposal === null || action === null || action.stamp !== row.stamp) return notCounted();
    if (chatStartPreview(store, String(action.request["preview"] ?? ""), who.name, proposal.turn, now) === null) return notCounted();
    const outcome = confirmLeadProposal(store, who, row.proposal, now, { authority: "full", via: "telegram", binding: binding.id, typedStart: typed,
      ...(options.evidenceRoot === undefined ? {} : { evidenceRoot: options.evidenceRoot }) });
    if (outcome.ok && outcome.taskId !== null) return settle("started", outcome.taskId, TYPED_START_STARTED);
    return settle("refused", null, outcome.ok ? TYPED_START_REFUSED : `${TYPED_START_REFUSED} (${outcome.said.replace(/\.$/, "")}.)`);
  });
}

// ---- the iPhone app's cards (docs/adr/0006-lead-chat-from-paired-devices.md) ------------------------------------------

/** Card kinds a paired iPhone may ever confirm: reversible acts that approve nothing. Never unhold, scope, agents,
 * review, repair, cancel or control. */
const PHONE_CARD_KINDS: ReadonlySet<ProposalKind> = new Set<ProposalKind>(["task", "next", "reserve", "hold", "steer", "answer", "task_action", "action"]);
/** Task actions a paired iPhone may confirm. Never `resume`: lifting a stop is an approval (passkey verbs only). */
export const PHONE_TASK_ACTIONS: ReadonlySet<string> = new Set(["stop", "retry", "plan", "wait_for", "stop_waiting", "run_checks", "run_full_checks", "add_tests"]);

/** The positive allowlist (ADR 0006): whether a card of this kind and payload may ever be confirmed from a paired iPhone.
 * Everything else, approvals above all, goes through the passkey verbs or the Mac. */
export function phoneConfirmable(kind: ProposalKind, payload: Record<string, unknown>): boolean {
  if (!PHONE_CARD_KINDS.has(kind)) return false;
  if (kind === "answer") return payload["reversible"] !== false;
  if (kind === "task_action") return typeof payload["operation"] === "string" && PHONE_TASK_ACTIONS.has(payload["operation"]);
  if (kind === "action") {
    const action = sharedActionPayload(payload);
    return action !== null && phoneSharedActionAllowed(action);
  }
  // Steering, by its known modes only (Codex Wave 2 #1): a note, a pause, or a Resume — which also needs the phone's
  // approvals unlocked, checked at the door (phoneUnlockRefusal) before the card is used up.
  if (kind === "steer") return payload["mode"] === undefined || (typeof payload["mode"] === "string" && PHONE_STEER_MODES.has(payload["mode"]));
  return true;
}

/** The steering modes a paired iPhone may confirm. */
const PHONE_STEER_MODES: ReadonlySet<string> = new Set(["pause", "pause-and-steer", "resume"]);

/** Cards a phone confirms only while its approvals are unlocked (owner decision, 2026-11-29): a steer Resume lets a
 * paused build go on. Read with the phone's own setting and re-proved standing; null when it may go on. */
function phoneUnlockRefusal(store: Store, kind: ProposalKind, payload: Record<string, unknown>, who: { name: string }, deviceId: string | undefined, repo: string | null, now: Date): string | null {
  if (kind === "task_action" && payload["operation"] === "stop_waiting") return "Confirm this change with your passkey.";
  if (!(kind === "steer" && payload["mode"] === "resume")) return null;
  if (deviceId === undefined) return PHONE_UNLOCK_WORDS;
  const leased = verifyPasskeyLease(store, { verb: "lead", accountName: who.name, repo, proof: { kind: "lease", deviceId }, now });
  return leased.ok ? null : PHONE_UNLOCK_WORDS;
}
const PHONE_UNLOCK_WORDS = "Unlock approvals with your passkey, then tap again.";

/** Why a paired iPhone may not confirm this card now, or null. A phone never carries a person's flags (`person`,
 * `typedStart`), nor `confirm` except on a reversible answer; and until the cards ship (Slice 3) every card waits for
 * the Mac. Checked before the CAS and again at the shared executors. */
export function phoneDoorRefusal(kind: ProposalKind, payload: Record<string, unknown>, options: Pick<DoorOptions, "person" | "typedStart" | "confirm">): string | null {
  if (options.person !== undefined || options.typedStart !== undefined) return PHONE_NOT_CONFIRMABLE;
  if (options.confirm !== undefined && !(kind === "answer" && payload["reversible"] !== false)) return PHONE_NOT_CONFIRMABLE;
  if (!phoneConfirmable(kind, payload)) return PHONE_NOT_CONFIRMABLE;
  return PHONE_CARDS_LIVE ? null : PHONE_CARDS_LATER;
}

/** Whether a door's yes is a person's own (resuming lifts a stop only for one): the web's signed-in browser when it says
 * so; a linked chat's tap; never the CLI, and never a paired iPhone (ADR 0006, F1) — whatever flags its call carries. */
export function doorPerson(options: Pick<DoorOptions, "via" | "person">): boolean {
  if (options.via === "web") return options.person === true;
  return options.via !== "cli" && options.via !== "phone";
}

// ---- Slice 3: what a card's button does on the iPhone app, and settling a card a passkey verb already did ------------

/**
 * What a pending card offers on the iPhone app, derived here from the saved proposal (never from what the phone sends):
 * - `tap`: an allowlisted card (phoneConfirmable), confirmed through confirmLeadProposal with `via: "phone"`;
 * - `approve`, `accept`, `resume`: an approval, run only by the passkey verbs (`task.approve`, `task.accept`,
 *   `task.resume`) bound to the card's own task and the exact terms saved on it — a plan's digest; a result's run and
 *   receipt; a stopped attempt. The card settles once a proof for exactly that binding exists (provedCardOf);
 * - `mac`: everything else, on the Mac.
 * Null for a card that isn't pending.
 */
export type PhoneCardAct =
  | { kind: "tap" }
  | { kind: "approve"; task: string; digest: string }
  | { kind: "accept"; task: string; runId: number; receiptDigest: string }
  | { kind: "resume"; task: string; runId: number }
  | { kind: "mac" };

export function phoneCardActOf(proposal: Pick<LeadProposal, "kind" | "payload" | "state">): PhoneCardAct | null {
  if (proposal.state !== "pending") return null;
  const payload = proposal.payload;
  if (proposal.kind === "task_action" && payload["operation"] === "resume") {
    const task = payloadString(payload, "task"), run = payloadNumber(payload, "run");
    return task !== null && run !== null ? { kind: "resume", task, runId: run } : { kind: "mac" };
  }
  if (proposal.kind === "action") {
    const action = sharedActionPayload(payload);
    if (action === null) return { kind: "mac" };
    const task = typeof action.state["task"] === "string" ? action.state["task"] : null;
    if (action.operation === "scope_approve") {
      const digest = (action.state["scope"] as { digest?: unknown } | null | undefined)?.digest;
      return task !== null && typeof digest === "string" && digest !== "" ? { kind: "approve", task, digest } : { kind: "mac" };
    }
    if (action.operation === "result_accept") {
      const run = (action.state["run"] as { id?: unknown } | null | undefined)?.id, receipt = action.state["receipt"];
      return task !== null && typeof run === "number" && typeof receipt === "string" && receipt !== "" ? { kind: "accept", task, runId: run, receiptDigest: receipt } : { kind: "mac" };
    }
    if (action.operation === "task_resume") {
      const run = action.request["run"];
      return task !== null && typeof run === "number" ? { kind: "resume", task, runId: run } : { kind: "mac" };
    }
  }
  return phoneConfirmable(proposal.kind, payload) ? { kind: "tap" } : { kind: "mac" };
}

/**
 * Whether a passkey verb already did exactly what an approval card asked: a proof row for the card's own task and its
 * exact binding — `approval proved` for that plan digest while the scope stands approved at it (a second approver's
 * kept vote is not an approval), `accept proved` for that receipt, or that very stop lifted. Never a similar task, an
 * older proof, or another digest. The words say what happened, or null when nothing did.
 */
export function provedCardOf(store: Store, act: PhoneCardAct): string | null {
  const proofs = (task: string, action: string) => store.handle.prepare("SELECT detail FROM action_ledger WHERE task_id = ? AND action = ?").all(task, action)
    .map(row => proofDetailOf(row["detail"])?.digest ?? null);
  if (act.kind === "approve") {
    // The card's plan must still be the task's plan, approved now (Codex final #5): a rewrite keeps the old approval
    // fields, so an approval of an earlier digest is never this card's.
    const scope = store.getScope(act.task);
    return scope !== null && scope.digest === act.digest && scope.approvedDigest === act.digest && approvalOf(scope).approved
      && proofs(act.task, APPROVAL_PROOF).includes(act.digest) ? "Approved." : null;
  }
  if (act.kind === "accept") return proofs(act.task, ACCEPT_PROVED_ACTION).includes(act.receiptDigest) ? "Accepted." : null;
  if (act.kind === "resume") {
    const ref = store.lookupRef(act.task), stop = store.stopOf(act.runId);
    return ref !== null && stop !== null && stop.taskRef === ref.id && stop.resumedAt !== null ? "Stop lifted." : null;
  }
  return null;
}

/**
 * Settle an approval card whose act a passkey verb already did (provedCardOf), so the console and every surface read it
 * as done: `pending → confirmed`, recorded as the iPhone app's, in one transaction with the approver's standing and the
 * thread's ownership re-proved. Authorizes nothing: without the exact proof it refuses and the card stays pending.
 */
/** An approval card whose plan was rewritten since it was drafted: its terms are no longer the task's. */
export const CARD_SUPERSEDED = "Superseded — the plan changed.";
export function phoneCardSuperseded(store: Store, act: PhoneCardAct): boolean {
  if (act.kind !== "approve") return false;
  const scope = store.getScope(act.task);
  return scope === null || scope.digest !== act.digest;
}

export function settleProvedCard(store: Store, who: VerifiedApprover, proposalId: number, now: Date): DoorOutcome {
  if (!isVerifiedApprover(who)) return { ok: false, kind: null, reason: "standing", said: "Your sign-in changed. Sign in again." };
  return store.transact((): DoorOutcome => {
    if (!reproveApprover(store, who).ok) return { ok: false, kind: null, reason: "standing", said: "Your sign-in changed. Sign in again." };
    const proposal = store.getLeadProposal(proposalId);
    const thread = proposal === null ? null : store.getLeadThread(proposal.thread);
    if (proposal === null || thread === null || thread.approver !== who.name) return { ok: false, kind: null, reason: "not-yours", said: "no such proposal" };
    const act = phoneCardActOf(proposal);
    if (act === null) return { ok: false, kind: proposal.kind, reason: "not-pending", said: "This proposal was already acted on." };
    if (act.kind !== "approve" && act.kind !== "accept" && act.kind !== "resume") return { ok: false, kind: proposal.kind, reason: "not-confirmable", said: PHONE_NOT_CONFIRMABLE };
    const repo = store.lookupRef(act.task)?.repo;
    if (!repo || !who.repos.includes(repo) || !store.accountCanAccess(who.name, repo) || !who.acceptsHistory(thread.ceilingDigest)) return { ok: false, kind: null, reason: "not-yours", said: "no such proposal" };
    if (phoneCardSuperseded(store, act)) return { ok: false, kind: proposal.kind, reason: "stale", said: CARD_SUPERSEDED };
    const said = provedCardOf(store, act);
    if (said === null) return { ok: false, kind: proposal.kind, reason: "needs-confirm", said: "Confirm this with your passkey first." };
    const outcome = { ok: true as const, kind: proposal.kind, said, taskId: act.task };
    if (!store.casLeadProposal(proposalId, "pending", "confirmed", who.name, { ...outcome, via: "phone", proved: "passkey" }, now)) {
      return { ok: false, kind: proposal.kind, reason: "not-pending", said: "This proposal was already acted on." };
    }
    return outcome;
  });
}
