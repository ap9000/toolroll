/** Shared saved replies, explicit confirmations and progress for private chat transports. */
import { randomBytes } from "node:crypto";
import { answerChatQuestionPrompt, applyChatQuestionTap, applyTelegramQuestionTap, questionParts } from "./subagent-question.js";
import { applyChatAskTap, chatAskText } from "./chat-ask.js";
import {
  armedQuestion,
  channelRepos,
  resolveChannelLead,
  proposalPreview,
  phoneProposalPreview,
  phoneProposalLink,
  proposalOutcomeText,
  confirmedLink,
  confirmedCardText,
  couldNotAnswerText,
  handoffCardText,
  replyContextFor,
  mirrorToTaskChat,
  focusContextFor,
  taskInCeiling,
  tooLongText,
} from "./chat-channel.js";
import { CHAT_ACTIONS, sharedActionAllowsChallenge, sharedActionPayload } from "./chat-actions.js";
import { LEAD_MESSAGE_MAX_CHARS, leadFailureText, runLeadTurn, type LeadChannelProblem } from "./lead.js";
import { shapeReplyParts } from "./reply-shape.js";
import { checkedChunks, taskSubject } from "./outbound-privacy.js";
import { warmTurn, type WarmHooks } from "./chat-warmth.js";
import { openChatLive, planWithLive, settleLive, type ChatLiveTransport, type ChatLiveTurn } from "./chat-live.js";
import {
  askAboutProposal, confirmLeadProposal,
  confirmTypedStart,
  dismissLeadProposal,
} from "./lead-doors.js";
import { ceilingDigestOf, matchesCeiling, verifyApproverStanding } from "./principal.js";
import {
  ChatState,
  chatObject as object,
  ChatDeliveryError,
  chatHash,
  savedChatPart,
  type ChatBinding,
  type ChatContent,
  type ChatEvent,
  type ChatIdentity,
} from "./chat-delivery-state.js";
import { readChatActionBody, readChatMessageBody, readChatPairBody, readChatPart } from "./contracts/chat-content.js";
import { readProposalActionRow } from "./contracts/chat-callback-rows.js";
import { telegramButton } from "./contracts/telegram-callback.js";
import { cardContent, cardPart } from "./chat-card-part.js";
import { flowDoneCard } from "./flow-result-card.js";
import { cardsFirst, isCardProposal } from "./chat-card.js";
import {
  answerChatFlowPrompt,
  answerChoiceMessage,
  applyChatFlowTap,
  applyFlowChoiceTap,
  applyFlowConfirm,
  applyFlowTap,
  flowConfirmOf,
  flowDecisionParts,
  flowSendParts,
  flowSentContent,
  type FlowKeyboard,
  type FlowTapEffect,
} from "./chat-flow.js";
import { connectChannel, FLOW_WORDS, takeChannelMessage, watchedChannel } from "./chat-inbox.js";
import { triggerConfigOf } from "./flow-triggers.js";
import { telegramProgressCard } from "./telegram-progress.js";
import { enqueueEveningDigests, finishedView, isTaskFact, joinsBatch, needsPerson, quietCardView, wantedBeforePairing } from "./chat-quiet.js";
import { BATCH_MS, chatText, chatTitle } from "./chat-voice.js";
import { LEAD_SAY_KIND, enqueueLeadLapses, leadSayEarlier, leadSayText, leadSubjectOf } from "./lead-voice.js";
import { leadChannelOf, type ContextView } from "./lead-context.js";
import { promiseChannelOf } from "./lead-commitments.js";
import { chatOutcome, isAdmittedWait, isLeadWait, type ChatDoneOutcome, type ChatWaitOutcome } from "./chat-message-states.js";
import { phoneText, PHONE_HELP, phoneCommand, phoneStatus, phoneTaskView, phoneTaskChoices, phoneTaskListText, resolvePhoneTask, phoneFocusText, PHONE_NO_MATCH, PHONE_BACK_TO_LEAD } from "./telegram-status.js";
import { keyboardWith, linkNote, phoneLinkButton, type CallbackKeyboard, type InlineButton } from "./telegram-api.js";
import { applyRoomInbound, conversationRow, roomCardApprover, roomCommand, roomGrantAllowed, roomMessagesAfter, roomMessageText, teamDomain } from "./chat-rooms.js";
import { briefly, CONFIRM_TTL_MS, isDatabaseBusy, isTelegramProgressNotification, proposalTaskOf, type LeadProposal, type Notification, type Store, type TelegramConversation } from "./store.js";
import { TeamLeads } from "./team-leads.js";
import { typedStartOf } from "./typed-start.js";
import { isShotsKind, resultShotsFor } from "./result-shots.js";
import type { SubscriptionLeadRunner } from "./subscription-chat.js";
import { askAboutDecision, answersPrompt, applyDecideFeedback, applyDecideTap, decideFallbackLink, decideOffer, decideTargetOf, dropDecideTokens, hasLiveDecideTokens, linksFor, mergedText,
  mintDecideButtons, offerFingerprint, openPromptFor, recordChatMerge, type ChatMerge, type DecideButton, type DecideOffer, type DecideSeat, type DecideTarget } from "./chat-decide.js";
import { mergePullRequest } from "./pull-request-flow.js";
import { attentionSubjectOf, neverHeld, watchedPing } from "./agent-board.js";
/**
 * The watch at a chat app's final fence (cockpit §3, R11), right before the network: a notice about an agent its
 * person has open now waits, as a held part, until the watch ends; then it is delivered as usual. The subject is the
 * part's own run, or its task's live build. Only a part planned with `watch` (never a security alert or the digest)
 * can be held. True: held, so nothing is sent now.
 */
export function heldForWatch(state: ChatState, store: Store, part: number, event: { kind: string }, approver: string, content: ChatContent, now: Date): boolean {
  // Fail closed: only a notice planned as holdable (a kind a watch may hold) is ever held here.
  if (event.kind !== "notice" || content.watch !== true) return false;
  // One part may cover several tasks (a grouped card, a batch): it waits only while every one of them is watched,
  // until the first of those watches ends.
  const subjects = content.subjects ?? [{ ref: content.task ? store.lookupRef(content.task)?.id ?? null : null, run: content.run ?? null }];
  if (subjects.length === 0) return false;
  let until: string | null = null;
  for (const subject of subjects) {
    const decided = watchedPing(store, { kind: "notice", run: subject.run, taskRef: subject.ref }, approver, now);
    if (decided === "send" || decided === "skip") return false;
    if (until === null || decided.hold < until) until = decided.hold;
  }
  state.holdPart(part, until!);
  return true;
}
export { object as chatObject };
export type ChatActionEffect =
  | { kind: "ack"; text?: string }
  | { kind: "edit"; text: string; keyboard?: InlineButton[][]; entities?: unknown[]; listed?: boolean }
  | { kind: "flow-edit"; text: string; keyboard?: FlowKeyboard; place?: string[] }
  | { kind: "flow-prompt"; text: string; placeholder: string; prompt: { chatId: string; binding: number; card: number; entry: number; mode: "edit" | "send-back" } }
  | { kind: "question-prompt"; text: string; placeholder: string; question: number }
  | { kind: "decide-prompt"; id: number; text: string }
  | { kind: "say"; text: string }
  | { kind: "signal"; run: () => void };

type TelegramConversationHooks = {
  only?: "turns" | "replies";
  claim: () => TelegramConversation | null;
  renew: (id: number) => boolean;
  claimed: (id: number) => boolean;
  bindSession: (id: number, session: number) => boolean;
  bindTurn: (id: number, session: number, turn: number) => boolean;
  finish: (id: number, result: Parameters<Store["finishTelegramConversation"]>[2]) => boolean;
  notify: (row: TelegramConversation, text: string, keyboard?: CallbackKeyboard) => Promise<void>;
  deliver: (row: TelegramConversation, binding: ChatBinding, outcomeWord: ChatDoneOutcome) => Promise<boolean>;
  planReplyParts: (row: TelegramConversation, binding: ChatBinding, session: number, turn: number, reply: string, proposals: readonly LeadProposal[], repos: readonly string[]) => boolean;
  planTypedStartReply: (row: TelegramConversation, turn: { session: number; turn: number }, said: string, now: Date) => boolean;
  editStartCard: (row: TelegramConversation, binding: ChatBinding, cardMessage: string, taskId: string, repos: readonly string[]) => Promise<void>;
  requeueDraft: (row: TelegramConversation, binding: ChatBinding) => Promise<void>;
  replyImageFor: (row: TelegramConversation, binding: ChatBinding) => { run: number; artifact: number; sha256: string } | undefined;
  liveTurn: (row: TelegramConversation, binding: ChatBinding, sessionId: number, threadId: number, repos: readonly string[]) => ChatLiveTurn;
  report: { answered: number; refused: number; problems: string[] };
};

export type ChatDeliveryOptions = {
  store: Store;
  state: ChatState;
  label: string;
  identity: ChatIdentity;
  owner: string;
  member: (member: string, channel: string) => Promise<boolean>;
  readProjects: () => Promise<readonly string[]>;
  evidenceRoot: string;
  current: () => boolean;
  origin: () => string | null;
  subscriptionRunner?: SubscriptionLeadRunner;
  canNotify?: () => boolean;
  clock?: () => Date;
  partSize?: number;
  maxProposal?: number;
  /** The app's warm touch while the lead works on one owner message (typing), where the app and the bot's permissions allow it. */
  warm?: (event: ChatEvent, binding: ChatBinding) => WarmHooks;
  /** Live replies (docs/plans/responsive-chat.md §3.2): the app's transport for the live message that answers the
   * owner's own direct message; absent or null: the reply goes out whole at the end, as before. */
  live?: (event: ChatEvent, binding: ChatBinding) => ChatLiveTransport | null;
  /** Merges a pull request approved in chat (tests script it); otherwise the project's own merge. */
  merge?: (input: { runId: number; by: string }) => Promise<{ ok: true } | { ok: false; message: string }>;
  /** Telegram 2-tap Approve -> Yes/Cancel flow approval. */
  confirmFlowApprove?: boolean;
  /** Telegram typed "yes" Start-card confirmation. */
  handleTypedStart?: boolean;
  /** Telegram builder decision cards & note drafts. */
  decisionCards?: boolean;
  /** Telegram away-mode digest cadence (`chat_digest`). */
  digest?: boolean;
  /** Telegram `/tasks` inline `pick:<ref>` buttons. */
  taskPickerButtons?: boolean;
  /** Telegram `notification_delivery` + `chat_message_ref` receipt sync. */
  syncNotificationDelivery?: boolean;
  /** Telegram terms file upload before showing Approve/Cancel on `applyChatDecideTap`. */
  uploadTermsFile?: (binding: ChatBinding, file: { name: string; text: string }) => Promise<boolean>;
  /** Custom rendered-part length measurer for `shapeReplyParts` (e.g. `renderReply(s, "telegram").length`). */
  measurePart?: (text: string) => number;
  /** Allow `chat_action` tokens minted without a `chat_part` row (`part IS NULL`), plus Telegram card phrasing. */
  allowUnpartedActions?: boolean;
  /** Whether `runChatAction` and `planRoomMessages` require an active `chat_runtime` lease (defaults to true). */
  requireLease?: boolean;
  /** When an unparted decide card is tapped, emit an edit instead of a new ack message. */
  editUnpartedDecide?: boolean;
  /** Defer advancing `chat_room.cursor` until all parts of a room message are delivered. */
  deferRoomCursor?: boolean;
  /** Event kind used by `planRoomMessages` (defaults to `"message"`; `"notice"` for Telegram). */
  roomEventKind?: "message" | "notice";
  /** Shown message text override for unparted callback taps (e.g. `callback_query.message.text`). */
  shownText?: string;
  /** Immediate effect sink for synchronous callback taps (Telegram `answerCallbackQuery` / `editMessageText`). */
  onActionEffect?: (effect: ChatActionEffect) => void;
  /** Telegram action outcome counters. */
  onActionOutcome?: (outcome: { confirmed: boolean; ignored: boolean }) => void;
  /** Telegram conversation lifecycle hooks for `processChatEvent`. */
  telegramConversation?: TelegramConversationHooks;
};
const nowOf = (options: ChatDeliveryOptions) => options.clock?.() ?? new Date();
const CHAT_PART_SIZE = 2800;
export const splitChatText = (text: string, size = CHAT_PART_SIZE): string[] => {
  const parts: string[] = [];
  for (let at = 0; at < text.length; ) {
    let end = Math.min(at + size, text.length);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
    parts.push(text.slice(at, end));
    at = end;
  }
  return parts.length ? parts : ["No reply was recorded."];
};

export async function channelAccess(
  options: ChatDeliveryOptions,
  binding: ChatBinding,
  ceiling?: string,
): Promise<string[]> {
  const state = options.state;
  if (
    !options.current() ||
    !state.owns(options.identity.installation, options.owner, nowOf(options)) ||
    !state.live(binding)
  )
    throw new ChatDeliveryError("Chat access changed");
  const repos = channelRepos(
    options.store,
    binding.approver,
    await options.readProjects(),
  );
  if (ceiling !== undefined && !matchesCeiling(repos, ceiling))
    throw new ChatDeliveryError("Connected projects changed");
  if (!(await options.member(binding.member, binding.channel))) {
    state.revoke(options.identity.installation, nowOf(options));
    throw new ChatDeliveryError(`${options.label} account access changed`);
  }
  // The network wait above can outlive a local disconnect or lease.
  if (
    !options.current() ||
    !state.live(binding) ||
    !state.owns(options.identity.installation, options.owner, nowOf(options))
  )
    throw new ChatDeliveryError("Chat access changed");
  const latest = channelRepos(
    options.store,
    binding.approver,
    await options.readProjects(),
  );
  if (ceilingDigestOf(latest) !== ceilingDigestOf(repos))
    throw new ChatDeliveryError("Connected projects changed");
  if (
    !state.live(binding) ||
    !options.current() ||
    !state.owns(options.identity.installation, options.owner, nowOf(options))
  )
    throw new ChatDeliveryError("Chat access changed");
  return latest;
}

// ---- decisions that finish in the chat (chat-decide.ts), the same in every app --------------------------------------

/** Where a paired person taps: their binding, and the chat the card is in. */
const decideSeat = (state: ChatState, binding: ChatBinding, chat = binding.channel): DecideSeat =>
  ({ channel: state.provider, binding: binding.id, chat, approver: binding.approver, generation: binding.generation });

/** What a card about one result, plan, failure or pull request may act on in this person's chat now, under their
 * current ceiling; null keeps its link. Reads only. */
function decideOfferFor(options: ChatDeliveryOptions, binding: ChatBinding, target: DecideTarget | null | undefined, repos: readonly string[], now: Date): DecideOffer | null {
  if (target == null) return null;
  const principal = verifyApproverStanding(options.store, binding.approver, binding.generation, repos, "personal");
  return principal.ok ? decideOffer(options.store, target, principal.who, now, options.state.provider, options.evidenceRoot) : null;
}

/** A card's buttons as a part carries them. */
const decideRows = (rows: readonly DecideButton[][]): NonNullable<ChatContent["decide"]>["rows"] =>
  rows.map(row => row.map(one => "token" in one ? { label: one.label, token: one.token } : { label: one.label, link: one.link }));

/** The offer's buttons, minted now: they ride the part's message once it is sent (ChatState.partSent). */
function mintDecide(options: ChatDeliveryOptions, binding: ChatBinding, target: DecideTarget, offer: DecideOffer, now: Date): NonNullable<ChatContent["decide"]> {
  return { rows: decideRows(mintDecideButtons(options.store, decideSeat(options.state, binding), target, offer, now).rows) };
}

/** A merge approved in chat, waiting on GitHub, and the card that says how it went. */
type PendingMerge = { merge: ChatMerge; part: number | null; shown: string; content: ChatContent | null };
type DecidedEdit = NonNullable<NonNullable<ReturnType<typeof applyDecideTap>>["edit"]>;
type PendingFileUpload = { file: { name: string; text: string }; edit: DecidedEdit; unsent: DecidedEdit; binding: ChatBinding; part: number | null; content: ChatContent | null };

/** Said when a card that still waits for a tap can no longer be shown again in the chat. */
const CARD_GONE = "This card can't be updated here now. Open Toolroll to finish this.";

function decideInlineKeyboard(origin: string | null, rows: readonly DecideButton[][]): InlineButton[][] {
  return rows.map(row => row.flatMap((one): InlineButton[] => "token" in one ? [telegramButton(one.label, one.token)]
    : phoneLinkButton(origin, one.link) ?? [])).filter(row => row.length > 0);
}

/**
 * A decide button (chat-decide.ts), inside the tap's transaction: the same door, words and two taps as on Telegram.
 * The card it rode is repainted in place; Request changes asks for the next message; a merge goes out after.
 */
function applyChatDecideTap(
  options: ChatDeliveryOptions, event: ChatEvent, binding: ChatBinding, token: string, repos: readonly string[] | null, now: Date,
): { merge: PendingMerge | null; fileUpload: PendingFileUpload | null } {
  const { store, state } = options;
  if (repos === null && options.onActionEffect) {
    options.onActionEffect({ kind: "ack", text: "Your projects couldn't be read just now. Try again." });
    return { merge: null, fileUpload: null };
  }
  const activeRepos = repos ?? [];
  // The card the button rode: this person's part on that message.
  const row = state.prepare(`SELECT p.id, p.payload FROM chat_part p JOIN chat_event e ON e.provider = p.provider AND e.id = p.event
    WHERE p.provider = :provider AND e.binding = ? AND p.message = ? ORDER BY p.id DESC LIMIT 1`).get(binding.id, event.ts);
  const read = row === undefined ? null : readChatPart(String(row["payload"]));
  const card = read?.ok === true ? read.value : null;
  const shown = options.shownText ?? card?.text ?? "";
  const tapped = applyDecideTap(store, decideSeat(state, binding, event.channel), { token, message: event.ts, shown, repos: activeRepos, ...(options.evidenceRoot ? { root: options.evidenceRoot } : {}), now });
  if (tapped === null) {
    if (options.onActionEffect) {
      options.onActionOutcome?.({ confirmed: false, ignored: true });
      options.onActionEffect({ kind: "ack", text: "That button doesn't do anything now." });
    } else {
      state.plan(event.id, [{ text: "That button doesn't do anything now." }], now);
    }
    return { merge: null, fileUpload: null };
  }
  if (options.onActionEffect) {
    if (tapped.ignored === true) options.onActionOutcome?.({ confirmed: false, ignored: true });
    options.onActionEffect({ kind: "ack", text: tapped.ack.slice(0, 190) });
    if (tapped.file !== undefined && tapped.edit !== undefined && tapped.unsent !== undefined && options.uploadTermsFile !== undefined) {
      return { merge: null, fileUpload: { file: tapped.file, edit: tapped.edit, unsent: tapped.unsent, binding, part: row === undefined ? null : Number(row["id"]), content: card } };
    }
    if (tapped.file !== undefined) {
      if (tapped.edit !== undefined) dropDecideTokens(store, tapped.edit.tokens, now);
      options.onActionEffect({ kind: "edit", text: `${shown}\n\nThis release can't be approved here. Open it in Toolroll.`.trim().slice(0, 4000), keyboard: [] });
    } else if (tapped.edit !== undefined && tapped.edit.text.length > (options.maxProposal ?? 10_000) && tapped.edit.tokens.length > 0) {
      dropDecideTokens(store, tapped.edit.tokens, now);
      options.onActionEffect({ kind: "edit", text: `${tapped.edit.text.slice(0, 3_000)}…\n\nThis doesn't fit in one ${options.label} message, so you approve it in Toolroll. Nothing was done.`, keyboard: [] });
    } else if (tapped.edit !== undefined) {
      options.onActionEffect({ kind: "edit", text: tapped.edit.text.slice(0, 4000), keyboard: decideInlineKeyboard(options.origin(), tapped.edit.rows) });
    }
    if (tapped.prompt !== undefined) options.onActionEffect({ kind: "decide-prompt", id: tapped.prompt.id, text: tapped.prompt.text });
    return {
      merge: tapped.merge === undefined ? null : { merge: tapped.merge, part: null, shown: tapped.edit?.text ?? shown, content: null },
      fileUpload: null,
    };
  }
  const replies: ChatContent[] = [];
  let repainted: ChatContent | null = null;
  if (tapped.edit !== undefined && row !== undefined && card !== null) {
    const { decide: _decide, link: _link, also: _also, edit: _edit, ...kept } = card;
    repainted = { ...kept, text: tapped.edit.text, ...(tapped.edit.rows.length === 0 ? {} : { decide: { rows: decideRows(tapped.edit.rows) } }) };
    // A card that was dropped isn't brought back: what happened goes as a new message. A step that waits for a second
    // tap can't be shown on it, so the person is sent to the task.
    if (!state.repaint(Number(row["id"]), repainted)) replies.push({ text: tapped.edit.tokens.length === 0 ? tapped.ack : CARD_GONE });
  } else if (tapped.edit !== undefined && options.editUnpartedDecide) {
    repainted = { text: tapped.edit.text, edit: event.ts, ...(tapped.edit.rows.length === 0 ? {} : { decide: { rows: decideRows(tapped.edit.rows) } }) };
    replies.push(repainted);
  } else replies.push({ text: tapped.ack });
  if (tapped.prompt !== undefined) replies.push({ text: tapped.prompt.text, prompt: tapped.prompt.id });
  state.plan(event.id, replies, now);
  return {
    merge: tapped.merge === undefined || (row === undefined && !options.editUnpartedDecide) || repainted === null ? null
      : { merge: tapped.merge, part: row === undefined ? null : Number(row["id"]), shown: tapped.edit?.text ?? shown, content: repainted },
    fileUpload: null,
  };
}

/** GitHub is a network call: after the tap's transaction, then the card says how it went, and the ledger too. */
async function mergeFromChat(options: ChatDeliveryOptions, pending: PendingMerge): Promise<void> {
  const { merge } = pending;
  let merged: { ok: true } | { ok: false; message: string };
  try {
    const result = options.merge !== undefined ? await options.merge({ runId: merge.runId, by: merge.by })
      : await mergePullRequest(options.store, { runId: merge.runId, by: merge.by, clock: () => nowOf(options) });
    merged = result.ok ? { ok: true } : { ok: false, message: result.message };
  } catch {
    merged = { ok: false, message: "GitHub couldn't be reached just now. Try again from the task." };
  }
  recordChatMerge(options.store, merge, merged, nowOf(options));
  const text = mergedText(pending.shown, merged);
  const rows = merged.ok ? [] : linksFor({ kind: "merge", taskId: merge.taskId, run: merge.runId });
  if (pending.part === null || pending.content === null) {
    options.onActionEffect?.({ kind: "edit", text: text.slice(0, 4000), keyboard: decideInlineKeyboard(options.origin(), rows) });
    return;
  }
  const { decide: _decide, ...kept } = pending.content;
  // A merge that didn't land keeps a way to the task.
  options.state.repaint(pending.part, { ...kept, text, ...(merged.ok ? {} : { decide: { rows: decideRows(rows) } }) });
}

async function uploadTermsFromChat(options: ChatDeliveryOptions, pending: PendingFileUpload): Promise<void> {
  const sent = options.uploadTermsFile !== undefined ? await options.uploadTermsFile(pending.binding, pending.file).catch(() => false) : false;
  const shown = sent ? pending.edit : pending.unsent;
  dropDecideTokens(options.store, (sent ? pending.unsent : pending.edit).tokens, nowOf(options));
  options.onActionEffect?.({ kind: "edit", text: shown.text.slice(0, 4000), keyboard: decideInlineKeyboard(options.origin(), shown.rows) });
}

export async function processChatEvent(
  options: ChatDeliveryOptions,
): Promise<boolean> {
  if (options.telegramConversation !== undefined) return processTelegramChatEvent(options);
  const { store, identity } = options,
    state = options.state,
    now = nowOf(options);
  if (
    !state.owns(identity.installation, options.owner, now) ||
    !options.current()
  )
    return false;
  const event = state.next(identity.installation, now);
  if (!event) return false;
  // The live message for this pass's turn, if any (chat-live.ts). Closed before any reply is planned.
  let live: ChatLiveTurn | null = null;
  // Every reply planned from here lands on the event's live message when it has one (its first part edits it).
  const plan = (parts: ChatContent[], at: Date) => planWithLive(state, event.id, parts, at);
  try {
    if (event.kind === "pair") {
      if (!(await options.member(event.member, event.channel))) {
        state.finish(event.id, true);
        return true;
      }
      if (
        !state.owns(identity.installation, options.owner, nowOf(options)) ||
        !options.current()
      )
        return false;
      const body = readChatPairBody(event.payload);
      const paired = body.ok
        ? state.pair(identity, body.value.hash, event.member, event.channel, nowOf(options), event.id)
        : null;
      if (!paired) {
        state.finish(event.id, true);
        return true;
      }
      state
        .prepare("UPDATE chat_event SET binding=? WHERE provider=:provider AND id=?")
        .run(paired.id, event.id);
      state.plan(
        event.id,
        [
          {
            text: "Connected to Toolroll. Ask about a project, review a result, or describe what you want done. I’ll show any proposed change before you confirm it.",
          },
        ],
        nowOf(options),
      );
      return true;
    }
    // A channel as a flow's inbox (v89): "flow 12" connects it, and after that its messages are cards.
    if (event.kind === "message" && await channelInboxEvent(options, event)) return true;
    const binding = event.binding === null ? null : state.bindingById(event.binding);
    if (!binding) {
      state.finish(event.id, true);
      return true;
    }
    const repos = await channelAccess(options, binding);
    if (event.kind === "action") {
      const merging = applyChatAction(options, event, binding, repos);
      if (merging !== null) await mergeFromChat(options, merging);
      return true;
    }
    const body = readChatMessageBody(event.payload);
    if (!body.ok) {
      plan([{ text: `That message couldn't be read (${body.issues.map(issue => issue.line).join("; ")}). Send it again.` }], nowOf(options));
      return true;
    }
    const input = body.value;
    if (typeof input.unsupported === "string") {
      plan([{ text: input.unsupported }], nowOf(options));
      return true;
    }
    const text = String(input.text ?? "");
    // A subagent's question asked for this person's next message (v93): it is the answer.
    if (answerChatQuestionPrompt({ store, state, label: options.label }, event, binding,
      { text, ...(typeof input.originalLength === "number" ? { originalLength: input.originalLength } : {}) }, nowOf(options))) return true;
    // A flow decision asked for this person's next message (Edit, Send back): it is the draft or the note.
    if (answerChatFlowPrompt({ store, state, label: options.label }, event, binding,
      { text, ...(typeof input.originalLength === "number" ? { originalLength: input.originalLength } : {}) }, repos, nowOf(options))) return true;
    // After Request changes asked "What should change?": the person's next message in their own chat is the feedback
    // (a reply in another message's thread keeps its own meaning).
    if (event.channel === binding.channel && text.trim() !== "" && phoneCommand(text) === null) {
      const prompt = openPromptFor(store, { channel: state.provider, binding: binding.id, chat: binding.channel }, nowOf(options));
      if (prompt !== null && answersPrompt(prompt, event.thread !== "" && event.thread !== event.ts ? event.thread : null)) {
        const answer = applyDecideFeedback(store, decideSeat(state, binding), prompt, text, repos, options.evidenceRoot, nowOf(options));
        plan([{ text: answer.said, ...(answer.link === null ? {} : { link: answer.link }) }], nowOf(options));
        return true;
      }
    }
    // A "Person chooses" notice's thread reply is the note; the first other message after it is asked about (chat-flow.ts).
    if (answerChoiceMessage({ store, state, label: options.label }, event, binding,
      { text, ...(typeof input.originalLength === "number" ? { originalLength: input.originalLength } : {}), lead: input.lead === true }, nowOf(options), repos)) return true;
    // D5: a message naming a subagent ("@rosa …") is the lead's to read like any other: it asks the subagent for its
    // person with a card they confirm (propose_subagent ask), never by the transport passing it on unseen.
    // The task this message's turn is about, once chosen (kept on the event,
    // so a reply planned after a restart names the same task).
    let about: { task: string; run: number | null } | null =
      typeof object(input.about).task === "string" ? { task: String(object(input.about).task), run: typeof object(input.about).run === "number" ? Number(object(input.about).run) : null } : null;
    // Read-only commands answer from the database, never from a model.
    const command = phoneCommand(text);
    if (command !== null) {
      const now_ = nowOf(options);
      // The task this chat chose to talk about (/tasks, /task <name>), if any.
      const surface = options.label.toLowerCase();
      const focusedId = store.chatFocus(surface, binding.id);
      const focusedTitle = focusedId === null ? null : phoneText(store.getTask(focusedId)?.title ?? focusedId, 64);
      if (command.kind === "help") plan([{ text: PHONE_HELP }], now_);
      else if (command.kind === "status") plan([{ text: phoneStatus(store, repos, now_, focusedTitle, options.evidenceRoot) }], now_);
      else if (command.kind === "tasks") plan([{ text: phoneTaskListText(phoneTaskChoices(store, repos, now_, null, 8, options.evidenceRoot), focusedTitle) }], now_);
      else if (command.kind === "lead") {
        store.setChatFocus(surface, binding.id, null, now_);
        plan([{ text: PHONE_BACK_TO_LEAD }], now_);
      } else {
        const pick = resolvePhoneTask(store, repos, now_, command.id);
        if (pick.kind === "one") {
          store.setChatFocus(surface, binding.id, pick.id, now_);
          const view = phoneTaskView(store, repos, pick.view, now_, options.evidenceRoot);
          // The status names its task (and result): a reply to it is about that task.
          plan([{ text: phoneFocusText(view.text), ...(view.link === null ? {} : { link: view.link }), task: pick.view, ...(view.run === null ? {} : { run: view.run }) }], now_);
        } else if (pick.kind === "many") {
          plan([{ text: ["Several tasks match. Add a word from the title, or send one of these:", ...pick.choices.map(one => `• ${one.title} — /task ${one.id}`)].join("\n") }], now_);
        } else plan([{ text: PHONE_NO_MATCH }], now_);
      }
      return true;
    }
    // The team layer: `/team` anywhere, everything in a followed room, and a
    // DM that chose a conversation. Its replies are planned like any other.
    const room = state.room(identity.installation, event.channel);
    const isRoom = event.channel !== binding.channel;
    if (isRoom || room !== null || roomCommand(text) !== null) {
      const replies: ChatContent[] = [];
      const registry = await options.readProjects();
      const consumed = applyRoomInbound({
        store, channel: state.provider, backend: state.roomBackend(identity.installation, now), chatId: event.channel, isGroup: isRoom,
        sender: { approver: binding.approver, generation: binding.generation, binding: binding.id }, updateKey: event.id, text,
        projects: registry, origin: options.origin(), now, report: { ignored: 0 },
        say: (reply, link) => replies.push({ text: reply, ...(link ? { link } : {}), ...(isRoom ? { channel: event.channel } : {}) }),
      });
      if (consumed) {
        plan(replies, now);
        return true;
      }
    }
    if (text.length > LEAD_MESSAGE_MAX_CHARS) {
      plan(
        [
          {
            text: tooLongText(
              input.originalLength || text.length,
            ),
          },
        ],
        nowOf(options),
      );
      return true;
    }
    const request = chatHash(
      `${options.state.provider}:${binding.id}:${event.id}`,
    ).slice(0, 32);
    // The live message answers only the owner's own message in their own chat: never the bot's, never a room.
    const ownMessage = event.kind === "message" && event.member !== identity.bot && event.member === binding.member && event.channel === binding.channel;
    const transport = ownMessage ? options.live?.(event, binding) ?? null : null;
    // `ceiling`: the turn's; without one (still waiting) only the fixed "Waiting…" words may go, never the turn's.
    const openLive = (ceiling: string | null): ChatLiveTurn | null => {
      if (transport === null) return null;
      live ??= openChatLive({
        state, event, installation: identity.installation, transport, shape: { asked: text, appOrigin: options.origin() },
        fenced: () => options.current() && state.owns(identity.installation, options.owner, nowOf(options)) && state.live(binding),
        // False only on a definite refusal; a failed proof (a "slow down", a lost answer) throws: that view is dropped.
        standing: async () => {
          if (ceiling === null) return false;
          try {
            await channelAccess(options, binding, ceiling);
            return true;
          } catch (error) {
            if (error instanceof ChatDeliveryError && ["Chat access changed", "Connected projects changed", `${options.label} account access changed`].includes(error.code)) return false;
            throw error;
          }
        },
        now: () => nowOf(options),
      });
      return live;
    };
    let receipt =
      event.session === null
        ? null
        : store.leadRequestReceipt(event.session, request);
    if (!receipt) {
      if (new Date(event.created).getTime() + 600_000 < now.getTime()) {
        plan(
          [
            {
              text: "This message waited too long to start. Send it again when you’re ready.",
            },
          ],
          now,
        );
        return true;
      }
      const resolved = resolveChannelLead(
        store,
        { approver: binding.approver, approverGeneration: binding.generation },
        repos,
        now,
      );
      if (!resolved.ok && resolved.reason === "busy") {
        state.defer(
          event.id,
          "Assistant is answering another message",
          new Date(now.getTime() + 5000),
        );
        await openLive(null)?.queued();
        return true;
      }
      if (!resolved.ok) {
        plan(
          [
            {
              text: (resolved.said ?? "This chat is no longer paired.")
                .replaceAll("this phone", options.label)
                .replaceAll("the phone", options.label),
            },
          ],
          now,
        );
        return true;
      }
      if (event.session !== null && event.session !== resolved.session.id) {
        plan(
          [{ text: "This conversation was restarted after you sent that, so it wasn't answered. Send your message again." }],
          now,
        );
        return true;
      }
      state
        .prepare(
          "UPDATE chat_event SET session=? WHERE provider=:provider AND id=? AND state='queued'",
        )
        .run(resolved.session.id, event.id);
      const contexts = state
        .prepare(
          "SELECT p.payload FROM chat_part p JOIN chat_event e ON e.provider=p.provider AND e.id=p.event WHERE p.provider=:provider AND e.binding=? AND e.channel=? AND (p.message=? OR e.thread=?) AND p.state='sent' ORDER BY p.id DESC LIMIT 100",
        )
        .all(binding.id, binding.channel, event.thread, event.thread)
        // Context only: a part that can't be read adds none.
        .flatMap((row) => { const read = readChatPart(String(row.payload)); return read.ok ? [read.value] : []; })
        // A card is about the task it names, or the one confirming it filed.
        .map((c) => {
          if (c.task || c.proposal === undefined) return c;
          const about = proposalTaskOf(store.getLeadProposal(c.proposal));
          return about === null ? c : { ...c, task: about.task, ...(about.run === null ? {} : { run: about.run }) };
        });
      const targets = [
        ...new Map(
          contexts
            .filter((c) => c.task)
            .map((c) => [`${c.task}:${c.run ?? ""}`, c]),
        ).values(),
      ];
      if (targets.length > 1) {
        plan(
          [
            {
              text: "This thread is about more than one task. Reply to the message about the one you mean, or send /tasks to pick one.",
            },
          ],
          nowOf(options),
        );
        return true;
      }
      // No reply target: the task this chat chose, when it still exists here.
      const focused = targets.length === 0 ? store.chatFocus(options.label.toLowerCase(), binding.id) : null;
      const focusTask = focused !== null && taskInCeiling(store, focused, repos) ? focused : null;
      const context = targets[0] ?? (focusTask === null ? null : { text: "", task: focusTask, run: null });
      if (context?.task) {
        about = { task: context.task, run: context.run ?? null };
        state
          .prepare("UPDATE chat_event SET payload=? WHERE provider=:provider AND id=? AND state='queued'")
          .run(JSON.stringify({ ...input, about }), event.id);
      }
      // An unknown surface names no channel rather than a guess.
      const channel = leadChannelOf(options.label);
      // Only ever the owner's own message in their own chat: never the bot's, never a room.
      const warm = warmTurn(options.warm !== undefined && ownMessage ? options.warm(event, binding) : {});
      state.pinReplyCeiling(identity.installation, event.id, resolved.session.ceilingDigest, resolved.who.ceilingDigest, nowOf(options));
      const turnLive = openLive(resolved.who.ceilingDigest);
      const outcome = await runLeadTurn({
        store,
        who: resolved.who,
        session: resolved.session,
        thread: resolved.thread,
        config: resolved.config,
        key: null,
        message: text,
        requestId: request,
        ...(context?.task
          ? taskChatContext(context.task, focusTask !== null && targets.length === 0 ? focusContextFor : id => replyContextFor(id, context.run ?? null))
          : {}),
        ...(options.subscriptionRunner
          ? { subscriptionRunner: options.subscriptionRunner }
          : {}),
        clock: () => nowOf(options),
        evidenceRoot: options.evidenceRoot,
        mediaDelivery: "documents",
        ...(channel === undefined ? {} : { channel }),
        onProgress: (progress) => { warm.onProgress(progress); turnLive?.push(progress); },
        revalidate: async () => {
          try {
            await channelAccess(options, binding, resolved.who.ceilingDigest);
            return { ok: true };
          } catch (error) {
            const code = error instanceof ChatDeliveryError ? error.code : "";
            const reason: LeadChannelProblem = code === "Connected projects changed" ? "projects-changed"
              : code.endsWith("account access changed") ? "member-changed" : "access-changed";
            return { ok: false, reason };
          }
        },
      }).finally(async () => {
        warm.stop();
        // Live edits end, and the one in flight settles, before anything of the reply is planned.
        await turnLive?.close();
      });
      if (outcome.ok && !outcome.replayed && context?.task)
        mirrorToTaskChat(store, resolved.who, context.task, options.label, text, outcome.reply, nowOf(options));
      if (
        !state.owns(identity.installation, options.owner, nowOf(options)) ||
        !options.current()
      )
        return false;
      if (
        !outcome.ok &&
        "refused" in outcome &&
        (outcome.refused === "concurrent" || outcome.refused === "backlog")
      ) {
        // The lead is answering, or messages sent earlier wait in the person's lead queue: this one waits its turn.
        state.defer(
          event.id,
          outcome.refused === "backlog" ? "Waiting behind earlier messages" : "Assistant is answering another message",
          new Date(nowOf(options).getTime() + 5000),
        );
        await turnLive?.queued();
        return true;
      }
      receipt = store.leadRequestReceipt(resolved.session.id, request);
      if (!receipt) {
        plan(
          [
            {
              text: !outcome.ok
                ? phoneText(outcome.message, 1000)
                : "The assistant did not save a reply. Send your message again.",
            },
          ],
          nowOf(options),
        );
        return true;
      }
    }
    // A live message whose create never confirmed (this pass, or before a restart) is found first (Discord, by its
    // nonce) or marked uncertain, so the reply edits the right message or none.
    if (!(await settleLive(state, event.id, transport, () => nowOf(options)))) {
      // Whether the live message was posted is still unknown (its lookup failed): the reply waits, so it edits that
      // message rather than leaving it behind.
      state.defer(event.id, "Reply is waiting to send", new Date(Math.max(nowOf(options).getTime() + 5000, Date.parse(state.retryAt(identity.installation)) || 0)));
      return true;
    }
    store.sweepStaleLeadTurns(nowOf(options));
    const turn = store.getLeadTurn(receipt.turn);
    if (turn?.state === "running" || turn?.state === "queued") {
      state.defer(
        event.id,
        "Reply is still running",
        new Date(nowOf(options).getTime() + 5000),
      );
      return true;
    }
    if (turn?.state !== "answered") {
      plan(
        [
          {
            text: leadFailureText(turn?.failureReason ?? null, turn?.failureDetail ?? null),
          },
        ],
        nowOf(options),
      );
      return true;
    }
    const session = store.getLeadSession(turn.session);
    if (!session) {
      state.finish(event.id, true);
      return true;
    }
    await channelAccess(options, binding, state.replyCeiling(identity.installation, event.id, session.ceilingDigest));
    const reply =
      store
        .listLeadMessages(turn.thread, 200)
        .find(
          (message) => message.turn === turn.id && message.role === "assistant",
        )?.text ?? "The reply is no longer in the saved thread.";
    // The lead's answer about one task names it: a reply to it stays on that task.
    // Split as written, then shape each part: no cut ever lands inside a link, code or a bold anchor.
    // Checked whole before the cut (outbound-privacy.ts), then part by part at each app's client.
    const shapedParts = checkedChunks(reply, shapeReplyParts(reply, options.partSize ?? CHAT_PART_SIZE, { asked: text, appOrigin: options.origin() }), taskSubject(store, about?.task));
    const parts: ChatContent[] = (shapedParts.length > 0 ? shapedParts : splitChatText("")).map(
      (text) => (about === null ? { text, voice: true } : { text, voice: true, task: about.task, ...(about.run === null ? {} : { run: about.run }) }),
    );
    // The lead's question to its owner: its options as buttons, then "Something else", in their own chat (any thread);
    // in a room a tap is not their message, so the question and its options go out as text.
    const ask = store.leadAsk(turn.id);
    if (ask !== null)
      parts.push({ ...(event.channel === binding.channel ? { text: phoneText(ask.question, 1000), ask: { turn: ask.turn, options: ask.options } } : { text: phoneText(chatAskText(ask), 1000) }),
        ...(about === null ? {} : { task: about.task, ...(about.run === null ? {} : { run: about.run }) }) });
    for (const image of store.listLeadTurnEvidence(turn.id))
      parts.push({
        text: image.caption,
        image: {
          taskId: image.taskId,
          run: image.run,
          artifact: image.artifact,
          sha256: image.sha256,
        },
        task: image.taskId,
        run: image.run,
      });
    // Cards first, so what a card leads to sits right under it. A card is an ordinary part: it confirms nothing.
    for (const proposal of cardsFirst(store.listLeadProposals(turn.thread, ["pending"]).filter((p) => p.turn === turn.id)))
      parts.push(isCardProposal(proposal) ? cardPart(proposal) : { text: "", proposal: proposal.id });
    plan(parts, nowOf(options));
    return true;
  } catch (error) {
    // Nothing is planned while a live edit could still land.
    await (live as ChatLiveTurn | null)?.close();
    const problem =
      error instanceof ChatDeliveryError
        ? error
        : new ChatDeliveryError(`${options.label} is waiting to retry`);
    if (problem.permanent) {
      plan([{ text: problem.message }], nowOf(options));
      state.prepare("UPDATE chat_event SET next_at=NULL,problem=? WHERE provider=:provider AND id=?").run(problem.message, event.id);
      return true;
    }
    state
      .prepare(
        "UPDATE chat_runtime SET problem=? WHERE provider=:provider AND installation=? AND owner=?",
      )
      .run(problem.message, identity.installation, options.owner);
    state.defer(
      event.id,
      problem.message,
      new Date(nowOf(options).getTime() + problem.retryMs),
    );
    if (problem.code === "ratelimited")
      state
        .prepare("UPDATE chat_runtime SET retry_at=? WHERE provider=:provider AND installation=?")
        .run(
          new Date(nowOf(options).getTime() + problem.retryMs).toISOString(),
          identity.installation,
        );
    return true;
  }
}

async function processTelegramChatEvent(options: ChatDeliveryOptions): Promise<boolean> {
  const tg = options.telegramConversation!;
  const { store, state, identity } = options;
  const row = tg.claim();
  if (row === null) return false;
  const now = () => nowOf(options);
  const finish = (result: Parameters<Store["finishTelegramConversation"]>[2]): boolean => tg.finish(row.id, result);
  const binding = state.bindingById(row.binding);
  if (binding === null || binding.installation !== identity.installation || binding.generation !== row.approverGeneration || store.accountOf(binding.approver)?.role !== "approver") {
    finish({ state: "failed", outcome: "unpaired" });
    tg.report.refused++;
    return true;
  }
  const ageMs = now().getTime() - Date.parse(row.createdAt);
  const requeue = async (outcome: ChatWaitOutcome): Promise<void> => {
    const limit = isAdmittedWait(outcome) ? Number.POSITIVE_INFINITY : isLeadWait(outcome) ? 2 * 3_600_000 : 10 * 60_000;
    if (ageMs > limit) {
      await tg.notify(row, couldNotAnswerText(outcome === "registry-unavailable" ? "your projects couldn't be read" : "the assistant stayed busy with another message"));
      finish({ state: "failed", outcome: chatOutcome.gaveUp(outcome) });
      tg.report.refused++;
      return;
    }
    if (outcome === "backlog" && row.outcome !== "backlog") await tg.notify(row, "Queued behind your earlier messages. It goes to the lead once they're answered.");
    if (isLeadWait(outcome)) await tg.requeueDraft(row, binding);
    finish({ state: "queued", outcome, nextAttemptAt: new Date(now().getTime() + 5_000).toISOString() });
  };
  const sendOrHandOff = async (outcomeWord: ChatDoneOutcome): Promise<void> => {
    if (tg.only !== "turns") { await tg.deliver(row, binding, outcomeWord); return; }
    finish({ state: "queued", outcome: outcomeWord === "answered" ? "answered:sending" : "delivering", nextAttemptAt: now().toISOString() });
  };
  const recover = async (session: number, turnId: number, repos: readonly string[]): Promise<void> => {
    store.sweepStaleLeadTurns(now());
    const turn = store.getLeadTurn(turnId);
    if (turn === null) { finish({ state: "failed", outcome: "replayed:missing" }); tg.report.refused++; return; }
    tg.bindTurn(row.id, session, turnId);
    if (turn.state === "queued" || turn.state === "running") { await requeue("replayed:running"); return; }
    if (turn.state !== "answered") {
      await tg.notify(row, leadFailureText(turn.failureReason, turn.failureDetail ?? null));
      finish({ state: "failed", outcome: chatOutcome.replayedFailed(turn.failureReason) });
      tg.report.refused++;
      return;
    }
    const reply = store.listLeadMessages(turn.thread, 200).find(one => one.turn === turn.id && one.role === "assistant")?.text ?? "(the reply text is no longer in the thread)";
    const proposals = store.listLeadProposals(turn.thread, ["pending"]).filter(one => one.turn === turn.id);
    if (!tg.planReplyParts(row, binding, session, turnId, reply, proposals, repos) && state.replyParts(row.id).length === 0) return;
    await sendOrHandOff("replayed");
  };
  if (state.replyParts(row.id).length > 0) { await tg.deliver(row, binding, row.outcome === "answered:sending" ? "answered" : "replayed"); return true; }
  if (row.session !== null) {
    const admitted = store.leadRequestReceipt(row.session, row.request);
    if (admitted !== null) {
      store.sweepStaleLeadTurns(now());
      const turn = store.getLeadTurn(admitted.turn);
      if (turn !== null && (turn.state === "queued" || turn.state === "running")) {
        tg.bindTurn(row.id, row.session, admitted.turn);
        await requeue("replayed:running");
        return true;
      }
    }
  }
  let registry: readonly string[];
  try { registry = await options.readProjects(); } catch {
    tg.report.problems.push("telegram chat could not read the current project records");
    const admitted = row.session !== null && store.leadRequestReceipt(row.session, row.request) !== null;
    await requeue(admitted ? "registry-unavailable:admitted" : "registry-unavailable");
    return true;
  }
  const repos = channelRepos(store, binding.approver, registry);
  const typed = options.handleTypedStart && state.provider === "telegram" ? typedStartOf(store, "telegram", `m${row.id}`) : null;
  if (typed !== null) {
    const verified = verifyApproverStanding(store, binding.approver, binding.generation, repos, "personal");
    const unanchored: { said: string | null } = { said: null };
    let aborted = false;
    class TypedStartAbort extends Error {}
    try {
      store.transact(() => {
        const at = now();
        const answered = confirmTypedStart(store, verified.ok ? verified.who : null, { provider: "telegram", event: typed.event }, at, { binding: binding.id, ...(options.evidenceRoot === undefined ? {} : { evidenceRoot: options.evidenceRoot }) });
        const card = store.getLeadProposal(typed.proposal);
        const turn = card === null ? null : store.getLeadTurn(card.turn);
        if (turn === null) { if (answered.ok) throw new TypedStartAbort(); unanchored.said = answered.said; return; }
        if (answered.ok) state.consumeProposalActions(typed.proposal, at);
        const session = store.getLeadSession(turn.session);
        if (session && verified.ok) state.pinReplyCeiling(identity.installation, row.id, session.ceilingDigest, verified.who.ceilingDigest, at);
        if (!tg.planTypedStartReply(row, { session: turn.session, turn: turn.id }, answered.said, at)) throw new TypedStartAbort();
      });
    } catch (err) {
      if (err instanceof TypedStartAbort) aborted = true;
      else throw err;
    }
    if (aborted) return true;
    if (unanchored.said !== null) {
      await tg.notify(row, unanchored.said);
      finish({ state: "failed", outcome: "typed-start:not-counted" });
      tg.report.refused++;
      return true;
    }
    const settled = typedStartOf(store, "telegram", typed.event);
    if (settled?.outcome === "started" && settled.taskId !== null && tg.renew(row.id)) {
      await tg.editStartCard(row, binding, typed.cardMessage, settled.taskId, repos);
    }
    await sendOrHandOff("typed-start");
    return true;
  }
  if (row.session !== null) {
    const receipt = store.leadRequestReceipt(row.session, row.request);
    if (receipt !== null) { await recover(row.session, receipt.turn, repos); return true; }
  }
  if (isLeadWait(row.outcome) && ageMs > 2 * 3_600_000) { await requeue(row.outcome); return true; }
  const resolved = resolveChannelLead(store, { approver: binding.approver, approverGeneration: binding.generation }, repos, now());
  if (!resolved.ok && resolved.reason === "busy") { await requeue("busy"); return true; }
  if (!resolved.ok) {
    if (resolved.said !== null) await tg.notify(row, resolved.said);
    finish({ state: "failed", outcome: chatOutcome.refused(resolved.reason) });
    tg.report.refused++;
    return true;
  }
  const { who, session, thread, config } = resolved;
  const revalidate = async (): Promise<{ ok: true } | { ok: false; reason: LeadChannelProblem }> => {
    let read: readonly string[];
    try { read = await options.readProjects(); } catch { return { ok: false, reason: "projects-unreadable" }; }
    const liveBinding = state.bindingById(binding.id);
    if (liveBinding === null || liveBinding.installation !== identity.installation || liveBinding.generation !== binding.generation) return { ok: false, reason: "unpaired" };
    if (store.accountOf(liveBinding.approver)?.role !== "approver") return { ok: false, reason: "not-approver" };
    const latest = channelRepos(store, liveBinding.approver, read);
    return ceilingDigestOf(latest) === who.ceilingDigest ? { ok: true } : { ok: false, reason: "projects-changed" };
  };
  if (!tg.bindSession(row.id, session.id)) return true;
  state.pinReplyCeiling(identity.installation, row.id, session.ceilingDigest, who.ceilingDigest, now());
  // A busy database skips this beat: the claim outlasts it, and a throw from a timer would end the console.
  const heartbeat = setInterval(() => { try { briefly(store, () => tg.renew(row.id), 50); } catch (error) { if (!isDatabaseBusy(error)) throw error; } }, 30_000);
  heartbeat.unref?.();
  const live = tg.liveTurn(row, binding, session.id, thread.id, who.repos);
  const replyImage = tg.replyImageFor(row, binding);
  let outcome: Awaited<ReturnType<typeof runLeadTurn>>;
  try {
    outcome = await runLeadTurn({
      store, who, session, thread, config, key: null, message: row.text, requestId: row.request,
      ...(row.context === null ? {} : row.taskId === null ? { context: row.context }
        : taskChatContext(row.taskId, row.context === focusContextFor(row.taskId) ? focusContextFor
          : id => replyContextFor(id, row.sourceRun, replyImage), row.context)),
      ...(replyImage === undefined ? {} : { replyImage }),
      ...(options.subscriptionRunner === undefined ? {} : { subscriptionRunner: options.subscriptionRunner }),
      clock: now, evidenceRoot: options.evidenceRoot, revalidate, mediaDelivery: "documents", channel: "telegram", onProgress: live.push,
    });
  } finally {
    clearInterval(heartbeat);
    await live.close();
  }
  const receipt = store.leadRequestReceipt(session.id, row.request);
  if (receipt !== null) tg.bindTurn(row.id, session.id, receipt.turn);
  if (!outcome.ok && "refused" in outcome) {
    if (outcome.refused === "concurrent" || outcome.refused === "backlog") { await requeue(outcome.refused === "backlog" ? "backlog" : "busy"); return true; }
    await tg.notify(row, phoneText(outcome.message, 1_000));
    finish({ state: "failed", outcome: chatOutcome.refused(outcome.refused) });
    tg.report.refused++;
    return true;
  }
  if (!outcome.ok) {
    await tg.notify(row, phoneText(outcome.message, 1_000));
    finish({ state: "failed", outcome: chatOutcome.failed(outcome.failed) });
    tg.report.refused++;
    return true;
  }
  if (outcome.replayed) { await recover(session.id, outcome.turn, who.repos); return true; }
  if (row.taskId !== null) mirrorToTaskChat(store, who, row.taskId, options.label, row.text, outcome.reply, now());
  const proposals = store.listLeadProposals(thread.id, ["pending"]).filter(one => one.turn === outcome.turn);
  if (!tg.planReplyParts(row, binding, session.id, outcome.turn, outcome.reply, proposals, who.repos) && state.replyParts(row.id).length === 0) return true;
  await sendOrHandOff("answered");
  return true;
}

/**
 * A message in a channel (never a DM) that connects the channel to a flow,
 * or that the channel's flow takes as a card. False: not for an inbox.
 */
async function channelInboxEvent(options: ChatDeliveryOptions, event: ChatEvent): Promise<boolean> {
  const { store, identity } = options, state = options.state, app = state.provider;
  const binding = event.binding === null ? null : state.bindingById(event.binding);
  if (binding !== null && event.channel === binding.channel) return false;
  const body = readChatMessageBody(event.payload);
  // One that can't be read is answered, by path, on the ordinary path.
  if (!body.ok) return false;
  const text = body.value.text ?? "";
  if (FLOW_WORDS.test(text.trim())) {
    // Only a paired approver connects a channel, and only to a flow in their projects.
    if (binding === null || !state.live(binding)) { state.finish(event.id, true); return true; }
    const repos = await channelAccess(options, binding);
    const said = connectChannel(store, { app, installation: identity.installation, conversation: event.channel, binding, text, repos,
      followsConversation: state.room(identity.installation, event.channel) !== null }, nowOf(options));
    state.plan(event.id, [{ text: said, channel: event.channel }], nowOf(options));
    return true;
  }
  const trigger = watchedChannel(store, app, identity.installation, event.channel);
  const config = trigger === null ? null : triggerConfigOf(trigger);
  if (trigger === null || config?.kind !== "chat") return false;
  // What the bot says goes through the chat of whoever connected the channel; if they're gone, nothing is taken.
  const grant = state.bindingById(config.binding);
  if (grant === null || !state.live(grant)) { state.finish(event.id, true); return true; }
  // Teams names a thread by its first message on the conversation; Slack and Discord on the event.
  const root = app === "teams" ? /;messageid=([0-9]+)$/.exec(event.channel)?.[1] ?? event.ts : event.thread;
  const taken = takeChannelMessage(store, trigger, { app, conversation: event.channel, ts: event.ts, thread: root, text, who: binding?.approver ?? "someone" }, nowOf(options));
  if (taken.said === null) { state.finish(event.id); return true; }
  state.prepare("UPDATE chat_event SET binding=? WHERE provider=:provider AND id=?").run(grant.id, event.id);
  state.plan(event.id, [{ text: taken.said, channel: event.channel, ...(taken.link === undefined ? {} : { link: taken.link }) }], nowOf(options));
  return true;
}

function emitFlowEffects(options: ChatDeliveryOptions, effects: readonly FlowTapEffect[], messageId: string): void {
  for (const effect of effects) {
    if (effect.kind === "ack") options.onActionEffect?.({ kind: "ack", text: effect.text });
    else if (effect.kind === "edit") {
      if (effect.place !== undefined && effect.place.length > 0) options.state.placeFlowActions(effect.place, messageId);
      options.onActionEffect?.({ kind: "flow-edit", text: effect.text, ...(effect.keyboard === undefined ? {} : { keyboard: effect.keyboard }), ...(effect.place === undefined ? {} : { place: effect.place }) });
    } else options.onActionEffect?.({ kind: "flow-prompt", text: effect.text, placeholder: effect.placeholder, prompt: effect.prompt });
  }
}

function mintProposalButtons(state: ChatState, binding: ChatBinding, chatId: string, proposalId: number, phases: readonly ("confirm" | "dismiss" | "yes" | "cancel")[], messageId: string | undefined, now: Date): string[] {
  const minted: string[] = [];
  for (const phase of phases) {
    const token = randomBytes(16).toString("hex");
    state.createProposalAction({ token, binding: binding.id, proposal: proposalId, phase, chatId, ttlMs: phase === "yes" || phase === "cancel" ? CONFIRM_TTL_MS : 24 * 3_600_000, ...(messageId === undefined ? {} : { messageId }) }, now);
    minted.push(token);
  }
  return minted;
}

export function askAboutTap(store: Store, state: ChatState, binding: ChatBinding, token: string, channel: string, message: string,
  repos: readonly string[] | null, now: Date, root?: string): void {
  if (!repos || !state.live(binding)) return;
  const auth = verifyApproverStanding(store, binding.approver, binding.generation, repos, "personal");
  if (!auth.ok) return;
  if (token.startsWith("d:")) return askAboutDecision(store, decideSeat(state, binding, channel), token, message, auth.who, now, root);
  const button = state.prepare("SELECT proposal FROM chat_action WHERE provider=:provider AND token=? AND consumed IS NULL").get(token);
  if (button?.["proposal"] != null) askAboutProposal(store, auth.who, Number(button["proposal"]), now, root);
}

export function runChatAction(
  options: ChatDeliveryOptions,
  event: ChatEvent,
  binding: ChatBinding,
  repos: readonly string[] | null,
): { merge: PendingMerge | null; fileUpload: PendingFileUpload | null; signals: Array<() => void> } {
  const state = options.state,
    { store } = options,
    now = nowOf(options),
    signals: Array<() => void> = [];
  let merging: PendingMerge | null = null;
  let fileUpload: PendingFileUpload | null = null;
  store.deciding(() => {
    const body = readChatActionBody(event.payload);
    if (body.ok && !("problem" in body.value)) askAboutTap(store, state, binding, body.value.token, event.channel, event.ts, repos, now, options.evidenceRoot);
  }, () => {
    signals.length = 0;
    merging = null;
    fileUpload = null;
    if (
      (options.requireLease !== false && !state.owns(options.identity.installation, options.owner, now)) ||
      !options.current() ||
      !state.live(binding) ||
      event.member !== binding.member ||
      (event.channel !== binding.channel && state.room(options.identity.installation, event.channel)?.kind !== "group")
    )
      return;
    // A button the paired person tapped whose data couldn't be read is answered plainly: what was wrong, and that nothing was done.
    const body = readChatActionBody(event.payload);
    if (!body.ok || "problem" in body.value) {
      const problem = body.ok ? ("problem" in body.value ? body.value.problem : "") : body.issues.map(issue => issue.line).join("; ");
      const msg = `That button couldn't be read (${problem}). Nothing was done.`;
      if (options.onActionEffect) {
        options.onActionOutcome?.({ confirmed: false, ignored: true });
        options.onActionEffect({ kind: "ack", text: msg.slice(0, 190) });
      } else {
        state.plan(event.id, [{ text: msg }], now);
      }
      return;
    }
    const token = body.value.token;
    // A result's, plan's, failure's or pull request's own button (chat-decide.ts).
    if (token.startsWith("d:")) {
      const decided = applyChatDecideTap(options, event, binding, token, repos, now);
      merging = decided.merge;
      fileUpload = decided.fileUpload;
      return;
    }
    if (options.confirmFlowApprove && options.onActionEffect) {
      const seat = { id: binding.id, approver: binding.approver, chatId: binding.channel };
      const confirm = flowConfirmOf(store, token);
      if (confirm !== null) {
        if (confirm.binding !== binding.id || confirm.chatId !== event.channel || confirm.messageId !== event.ts) {
          options.onActionOutcome?.({ confirmed: false, ignored: true });
          options.onActionEffect({ kind: "ack", text: "That button isn't for this chat. Nothing was done." });
          return;
        }
        emitFlowEffects(options, applyFlowConfirm(store, seat, confirm, { text: options.shownText ?? "" }, repos, now), event.ts);
        return;
      }
      const flowAction = state.flowAction(token);
      if (flowAction !== null) {
        if (flowAction.binding !== binding.id || flowAction.chatId !== event.channel || (flowAction.messageId !== null && flowAction.messageId !== event.ts)) {
          options.onActionOutcome?.({ confirmed: false, ignored: true });
          return;
        }
        emitFlowEffects(options, applyFlowTap(store, seat, flowAction, { chatId: binding.channel, messageId: event.ts, text: options.shownText ?? "" }, repos, now), event.ts);
        return;
      }
      const choiceAction = state.flowChoice(token);
      if (choiceAction !== null) {
        if (choiceAction.binding !== binding.id || choiceAction.chatId !== event.channel || (choiceAction.messageId !== null && choiceAction.messageId !== event.ts)) {
          options.onActionOutcome?.({ confirmed: false, ignored: true });
          return;
        }
        const listed = (flowSentContent(store, choiceAction.card, choiceAction.entry)?.items?.length ?? 0) > 0;
        for (const effect of applyFlowChoiceTap(store, seat, choiceAction, { text: options.shownText ?? "" }, repos, now)) {
          if (effect.kind === "ack") options.onActionEffect({ kind: "ack", text: effect.text });
          else if (effect.kind === "edit") options.onActionEffect({ kind: "edit", text: effect.text, listed });
        }
        return;
      }
    }
    // A flow decision's button (v88) is answered by the flow's own door.
    if (applyChatFlowTap({ store, state, label: options.label }, event, binding, token, repos ?? [], now)) return;
    if (options.allowUnpartedActions && options.onActionEffect) {
      const questionAction = state.questionAction(token);
      if (questionAction !== null) {
        if (questionAction.binding !== binding.id || questionAction.chatId !== event.channel || (questionAction.messageId !== null && questionAction.messageId !== event.ts)) {
          options.onActionOutcome?.({ confirmed: false, ignored: true });
          return;
        }
        const seat = { id: binding.id, approver: binding.approver, chatId: binding.channel };
        for (const effect of applyTelegramQuestionTap(store, seat, questionAction, { text: options.shownText ?? "" }, now)) {
          if (effect.kind === "ack") options.onActionEffect({ kind: "ack", text: effect.text });
          else if (effect.kind === "edit") options.onActionEffect({ kind: "edit", text: effect.text });
          else options.onActionEffect({ kind: "question-prompt", text: effect.text, placeholder: effect.placeholder, question: effect.question });
        }
        return;
      }
    }
    // A subagent's question's button (v93) is answered by the question's own door.
    if (applyChatQuestionTap({ store, state, label: options.label }, event, binding, token, now)) return;
    // The lead's question to its owner: the tapped option becomes their next message.
    if (applyChatAskTap({ store, state }, event, binding, token, now)) return;
    const saved = options.allowUnpartedActions
      ? state.prepare(
          `SELECT a.token,COALESCE(a.part,0) AS part,a.part AS real_part,a.proposal,a.phase,a.expires,a.consumed,
             COALESCE(p.message,a.message) AS message,COALESCE(e.binding,a.binding) AS binding,COALESCE(e.channel,a.chat) AS channel,COALESCE(e.thread,'') AS thread
           FROM chat_action a LEFT JOIN chat_part p ON p.provider=a.provider AND p.id=a.part LEFT JOIN chat_event e ON e.provider=p.provider AND e.id=p.event
           WHERE a.provider=:provider AND a.token=? AND a.proposal IS NOT NULL`,
        ).get(token)
      : state.prepare(
          "SELECT a.token,a.part,a.proposal,a.phase,a.expires,a.consumed,p.message,e.binding,e.channel,e.thread FROM chat_action a JOIN chat_part p ON p.provider=a.provider AND p.id=a.part JOIN chat_event e ON e.provider=p.provider AND e.id=p.event WHERE a.provider=:provider AND a.token=?",
        ).get(token);
    const rawSaved = saved === undefined ? undefined : (() => { const { real_part: _real, ...rest } = saved as Record<string, unknown>; return rest; })();
    const realPart = saved === undefined ? null : options.allowUnpartedActions
      ? ((saved as Record<string, unknown>)["real_part"] == null ? null : Number((saved as Record<string, unknown>)["real_part"]))
      : Number((saved as Record<string, unknown>)["part"]);
    // The saved button, read by its schema: one that can't be read is a spent button, never a guess.
    const read = rawSaved === undefined ? null : readProposalActionRow(rawSaved);
    const action = read?.ok === true ? read.value : null;
    const selected = options.allowUnpartedActions ? state.room(options.identity.installation, event.channel) : null;
    const groupCard = options.allowUnpartedActions === true && event.channel !== binding.channel && selected?.kind === "group";
    const invalid =
      !action ||
      action.channel !== event.channel ||
      (options.allowUnpartedActions ? (action.message !== null && action.message !== event.ts) : action.message !== event.ts) ||
      (action.binding !== binding.id && (!groupCard || action.phase === "yes" || action.phase === "cancel")) ||
      (options.state.provider === "slack" && action.thread !== event.thread) ||
      (!options.allowUnpartedActions && (action.consumed !== null || action.expires <= now.toISOString()));
    if (invalid) {
      if (options.onActionEffect) {
        options.onActionOutcome?.({ confirmed: false, ignored: true });
        options.onActionEffect({ kind: "ack", text: "that button is stale — send /status to see what still waits" });
      } else {
        state.plan(event.id, [{ text: "That button expired or was already used. Ask for the current state before trying again." }], now);
      }
      return;
    }
    const proposal = store.getLeadProposal(action.proposal);
    let actionRepos: readonly string[] | null = repos;
    const shared = options.allowUnpartedActions && proposal !== null
      ? store.handle.prepare("SELECT id FROM team_conversation WHERE thread = ?").get(proposal.thread)
      : undefined;
    if (proposal !== null && (groupCard || shared !== undefined)) {
      let allowed = false;
      if (repos !== null && selected !== null && shared !== undefined && String(shared["id"]) === selected.conversation) {
        try {
          const domain = new TeamLeads(store, () => repos);
          const member = domain.access({ name: binding.approver, generation: binding.generation }, selected.conversation, "contributor");
          actionRepos = member.conversation.projects;
          const grant = state.bindingById(selected.binding);
          if (grant !== null && state.live(grant) && grant.installation === options.identity.installation && grant.approver === selected.boundBy) {
            const audience = domain.access({ name: grant.approver, generation: grant.generation }, selected.conversation, groupCard ? "manager" : "viewer");
            allowed = groupCard ? audience.conversation.visibility === "team" : grant.id === binding.id;
          }
        } catch { /* */ }
      }
      if (!allowed) {
        if (options.onActionEffect) {
          options.onActionOutcome?.({ confirmed: false, ignored: true });
          options.onActionEffect({ kind: "ack", text: "that button is no longer available in this conversation" });
        } else state.finish(event.id, true);
        return;
      }
    }
    if (!proposal) {
      if (options.onActionEffect) {
        options.onActionOutcome?.({ confirmed: false, ignored: true });
        state.consumeProposalAction(token, now);
        options.onActionEffect({ kind: "ack", text: "that card no longer exists" });
        options.onActionEffect({ kind: "edit", text: "This card no longer exists." });
      } else {
        state.finish(event.id, true);
      }
      return;
    }
    if (options.onActionEffect && options.allowUnpartedActions) {
      if (proposal.state !== "pending") {
        state.consumeProposalActions(proposal.id, now);
        options.onActionOutcome?.({ confirmed: false, ignored: true });
        options.onActionEffect({ kind: "ack", text: proposal.state === "confirmed" ? "already done" : proposal.state === "dismissed" ? "already dismissed" : "already acted on" });
        options.onActionEffect({ kind: "edit", text: proposalOutcomeText(proposal) });
        return;
      }
      if (action.expires <= now.toISOString()) {
        options.onActionOutcome?.({ confirmed: false, ignored: true });
        options.onActionEffect({ kind: "ack", text: "that button is stale — send /status to see what still waits" });
        return;
      }
    }
    if (actionRepos === null) {
      if (options.onActionEffect) {
        options.onActionOutcome?.({ confirmed: false, ignored: true });
        options.onActionEffect({ kind: "ack", text: "project access could not be read — tap again in a moment" });
      } else {
        state.finish(event.id, true);
      }
      return;
    }
    const verified = verifyApproverStanding(store, binding.approver, binding.generation, actionRepos, shared ? "fixed" : "personal");
    if (!verified.ok) {
      if (options.onActionEffect) {
        options.onActionOutcome?.({ confirmed: false, ignored: true });
        options.onActionEffect({ kind: "ack", text: "this chat no longer answers as an approver" });
      } else {
        state.finish(event.id, true);
      }
      return;
    }
    if (options.onActionEffect && options.allowUnpartedActions) {
      const preview = phoneProposalPreview(store, proposal, actionRepos);
      const origin = options.origin();
      const phase = action.phase;
      if (preview.closed) {
        state.consumeProposalActions(proposal.id, now);
        options.onActionOutcome?.({ confirmed: false, ignored: true });
        options.onActionEffect({ kind: "ack", text: "This question is closed." });
        options.onActionEffect({ kind: "edit", text: preview.text, keyboard: [] });
        return;
      }
      if (phase === "dismiss") {
        if (!state.consumeProposalAction(token, now)) {
          options.onActionOutcome?.({ confirmed: false, ignored: true });
          options.onActionEffect({ kind: "ack", text: "that button was already used" });
          return;
        }
        const done = dismissLeadProposal(store, verified.who, proposal.id, now);
        state.consumeProposalActions(proposal.id, now);
        options.onActionOutcome?.({ confirmed: false, ignored: !done });
        options.onActionEffect({ kind: "ack", text: done ? "dismissed" : "that proposal was already acted on" });
        options.onActionEffect({ kind: "edit", text: done ? "Dismissed." : proposalOutcomeText(store.getLeadProposal(proposal.id) ?? proposal) });
        return;
      }
      if (phase === "cancel") {
        state.consumeProposalAction(token, now);
        state.consumeProposalActions(proposal.id, now, ["yes", "cancel"]);
        const [confirmTok, dismissTok] = mintProposalButtons(state, binding, event.channel, proposal.id, ["confirm", "dismiss"], event.ts, now);
        const sharedAct = proposal.kind === "action" ? sharedActionPayload(proposal.payload) : null;
        const confirmLabel = sharedAct?.operation === "task_start" ? "Start work" : "Confirm";
        options.onActionOutcome?.({ confirmed: false, ignored: false });
        options.onActionEffect({ kind: "ack", text: "cancelled" });
        options.onActionEffect({ kind: "edit", text: preview.text, keyboard: [[telegramButton(confirmLabel, confirmTok!), telegramButton("Dismiss", dismissTok!)]] });
        return;
      }
      if (!preview.buttons) {
        state.consumeProposalActions(proposal.id, now);
        const wanted = phoneProposalLink(store, proposal, actionRepos, state.provider);
        const link = phoneLinkButton(origin, wanted);
        options.onActionOutcome?.({ confirmed: false, ignored: true });
        options.onActionEffect({ kind: "ack", text: link === null ? "this step finishes on the computer" : "open the button below to finish this step" });
        options.onActionEffect({ kind: "edit", text: handoffCardText(preview.text, linkNote(origin, wanted)), keyboard: keyboardWith(null, link) ?? [] });
        return;
      }
      const irreversible = proposal.kind === "answer" && proposal.payload["reversible"] === false;
      const sharedAction = proposal.kind === "action" ? sharedActionPayload(proposal.payload) : null;
      const challenged = sharedAction !== null && sharedActionAllowsChallenge(sharedAction, state.provider);
      const arm = (): void => {
        state.consumeProposalActions(proposal.id, now, ["yes", "cancel"]);
        const [yesTok, cancelTok] = mintProposalButtons(state, binding, event.channel, proposal.id, ["yes", "cancel"], event.ts, now);
        const body = preview.text.split("\n\nConfirm or Dismiss below")[0];
        if (challenged) {
          options.onActionEffect!({ kind: "ack", text: "confirm it" });
          options.onActionEffect!({ kind: "edit", text: `${body}\n\n${armedQuestion(proposal)}`, keyboard: [[telegramButton(`✓ Yes, ${CHAT_ACTIONS[sharedAction!.operation].label.toLowerCase()}`, yesTok!)], [telegramButton("Cancel", cancelTok!)]] });
        } else {
          options.onActionEffect!({ kind: "ack", text: "irreversible — confirm it" });
          options.onActionEffect!({ kind: "edit", text: `${body}\n\n⚠ Last step: this answer can't be undone. Confirm?`, keyboard: [[telegramButton("⚠ Yes, answer it", yesTok!)], [telegramButton("Cancel", cancelTok!)]] });
        }
      };
      if (phase === "confirm" && (irreversible || challenged)) {
        if (!state.consumeProposalAction(token, now)) {
          options.onActionOutcome?.({ confirmed: false, ignored: true });
          options.onActionEffect({ kind: "ack", text: "that button was already used" });
          return;
        }
        options.onActionOutcome?.({ confirmed: false, ignored: false });
        arm();
        return;
      }
      if (!state.consumeProposalAction(token, now)) {
        options.onActionOutcome?.({ confirmed: false, ignored: true });
        options.onActionEffect({ kind: "ack", text: phase === "yes" ? "that confirmation expired — start again from Confirm" : "that button was already used" });
        return;
      }
      const outcome = confirmLeadProposal(store, verified.who, proposal.id, now, {
        authority: "full", via: state.provider, binding: binding.id, ...(options.evidenceRoot ? { evidenceRoot: options.evidenceRoot } : {}),
        confirm: phase === "yes", deferSignal: signal => signals.push(signal),
      });
      if (!outcome.ok && outcome.reason === "needs-confirm") {
        options.onActionOutcome?.({ confirmed: false, ignored: false });
        arm();
        return;
      }
      state.consumeProposalActions(proposal.id, now);
      options.onActionOutcome?.({ confirmed: outcome.ok, ignored: false });
      options.onActionEffect({ kind: "ack", text: outcome.ok ? "✓ done" : "not done" });
      const wanted = confirmedLink(store, outcome, proposal, actionRepos);
      options.onActionEffect({ kind: "edit", text: confirmedCardText(store, outcome, proposal, linkNote(origin, wanted)), keyboard: keyboardWith(null, phoneLinkButton(origin, wanted)) ?? [] });
      return;
    }
    let content: ChatContent = {
      text: "",
      proposal: proposal.id,
      edit: event.ts,
    };
    const preview = proposalPreview(store, proposal, actionRepos, options.state.provider);
    const phase = action.phase;
    if (proposal.state !== "pending")
      content = { text: proposalOutcomeText(proposal), edit: event.ts };
    else if (preview.closed)
      content = { text: preview.text, edit: event.ts };
    else if (
      !preview.buttons ||
      preview.text.length > (options.maxProposal ?? 10_000)
    )
      content = { ...content, text: "Review this action in Toolroll." };
    else if (phase === "cancel") {
      state.tokens(
        realPart ?? action.part,
        proposal.id,
        ["confirm", "dismiss"],
        now,
      );
    } else if (phase === "dismiss") {
      const dismissed = dismissLeadProposal(
        store,
        verified.who,
        proposal.id,
        now,
      );
      content = {
        text: dismissed
          ? "Dismissed."
          : "This proposal could not be dismissed. Ask for its current state.",
        edit: event.ts,
      };
    } else if (
      phase === "confirm" &&
      proposal.kind === "answer" &&
      proposal.payload.reversible === false
    ) {
      content = { ...content, phase: "armed" };
      state.tokens(realPart ?? action.part, proposal.id, ["yes", "cancel"], now);
    } else {
      const outcome = confirmLeadProposal(
        store,
        verified.who,
        proposal.id,
        now,
        {
          // A paired chat seat speaks for its account's full authority (pairing is a full session's act).
          authority: "full",
          via: options.state.provider,
          binding: binding.id,
          ...(options.evidenceRoot ? { evidenceRoot: options.evidenceRoot } : {}),
          confirm: phase === "yes",
          deferSignal: (signal) => signals.push(signal),
        },
      );
      if (!outcome.ok && outcome.reason === "needs-confirm") {
        content = { ...content, phase: "armed" };
        state.tokens(realPart ?? action.part, proposal.id, ["yes", "cancel"], now);
      } else {
        content = {
          text: confirmedCardText(store, outcome, proposal, null),
          edit: event.ts,
          ...(outcome.ok && outcome.taskId ? { task: outcome.taskId } : {}),
        };
        const link = confirmedLink(store, outcome, proposal, actionRepos);
        if (link) content.link = link;
      }
    }
    // Repaint the original persisted card; retain one placement and fresh tokens. A card that was dropped isn't brought
    // back: an outcome goes as a new message, and a card that still waits for a tap sends the person to Toolroll.
    if (realPart === null || !state.repaint(realPart, content)) {
      const { edit: _edit, proposal: _proposal, phase: _phase, ...asNew } = content;
      state.plan(event.id, [content.proposal === undefined ? asNew : { text: CARD_GONE }], now);
    }
    if (!content.proposal)
      state
        .prepare(
          "UPDATE chat_action SET consumed=? WHERE provider=:provider AND proposal=? AND consumed IS NULL",
        )
        .run(now.toISOString(), proposal.id);
    else
      state
        .prepare("UPDATE chat_action SET consumed=? WHERE provider=:provider AND token=?")
        .run(now.toISOString(), token);
    state.finish(event.id);
  }, () => {
    signals.length = 0;
    merging = fileUpload = null;
    const text = "The work changed. Try again.";
    if (options.onActionEffect) options.onActionEffect({ kind: "ack", text });
    else store.transact(() => state.plan(event.id, [{ text }], now));
  });
  return { merge: merging, fileUpload, signals };
}

/** Run deferred signals, terms file upload, and merge follow-up after an action transaction commits. */
export async function settleChatActionFollowUp(
  options: ChatDeliveryOptions,
  followUp: { merge: PendingMerge | null; fileUpload: PendingFileUpload | null; signals: readonly (() => void)[] },
): Promise<void> {
  for (const signal of followUp.signals) signal();
  if (followUp.fileUpload !== null) await uploadTermsFromChat(options, followUp.fileUpload);
  if (followUp.merge !== null) await mergeFromChat(options, followUp.merge);
}

/** Bound to the paired member, exact channel/message, pending proposal and current ceiling. */
function applyChatAction(
  options: ChatDeliveryOptions,
  event: ChatEvent,
  binding: ChatBinding,
  repos: readonly string[],
): PendingMerge | null {
  const result = runChatAction(options, event, binding, repos);
  for (const signal of result.signals) signal();
  return result.merge;
}


/**
 * Carry new conversation messages to every room that follows one: the
 * lead's replies, teammates' messages (never the room's own), and each
 * reply's pending cards, as ordinary parts sent to the room's channel. A
 * room is a grant from one exact pairing and is rechecked before each
 * message; a room nobody paired can carry waits.
 */
export async function planRoomMessages(options: ChatDeliveryOptions): Promise<void> {
  const state = options.state, { store, identity } = options, now = nowOf(options);
  const owns = () => options.requireLease === false || state.owns(identity.installation, options.owner, nowOf(options));
  if (!owns() || !options.current()) return;
  const rooms = state.rooms(identity.installation);
  if (rooms.length === 0) return;
  const registry = await options.readProjects();
  if (!owns() || !options.current()) return;
  const domain = teamDomain(store, registry);
  const backend = state.roomBackend(identity.installation, now);
  const live = state.bindings(identity.installation).filter(one => state.live(one));
  for (const room of rooms) {
    const asRoom = { id: room.id, chatId: room.chat, kind: room.kind, conversation: room.conversation, boundBy: room.boundBy, binding: room.binding, cursor: room.cursor };
    if (!roomGrantAllowed(domain, backend, asRoom)) continue;
    const row = conversationRow(store, room.conversation);
    if (row === null) continue;
    for (const message of roomMessagesAfter(store, row.thread, room.cursor)) {
      const text = roomMessageText(message, state.provider, room.chat);
      let carrier: ChatBinding | null = null;
      if (room.kind === "private") carrier = live.find(one => one.channel === room.chat) ?? null;
      else {
        const approver = message.turn === null ? null : roomCardApprover(store, room.conversation, message.turn, live.map(one => one.approver));
        const preferred = approver === null ? undefined : live.find(one => one.approver === approver);
        carrier = preferred ?? live.find(one => one.id === room.binding) ?? null;
      }
      if (carrier === null) break;
      const parts: ChatContent[] = [];
      if (text !== null) {
        if (message.role === "assistant") for (const part of checkedChunks(text, shapeReplyParts(text, options.partSize ?? CHAT_PART_SIZE, { appOrigin: options.origin() }, options.measurePart))) parts.push({ text: part, voice: true, channel: room.chat });
        else parts.push({ text, channel: room.chat });
      }
      if (message.role === "assistant" && message.turn !== null)
        for (const proposal of store.listLeadProposals(row.thread, ["pending"]).filter(one => one.turn === message.turn)) parts.push({ text: "", proposal: proposal.id, channel: room.chat });
      const id = chatHash(`${state.provider}:room:${room.id}:${message.id}`);
      const target = carrier;
      store.transact(() => {
        if (parts.length > 0 && state.enqueue({ id, installation: identity.installation, binding: target.id, kind: options.roomEventKind ?? "message", channel: room.chat, member: target.member, ts: "", thread: "", payload: {}, created: now.toISOString() }))
          state.plan(id, parts, now);
        if (!options.deferRoomCursor || parts.length === 0) state.advanceRoomCursor(room.id, message.id);
      });
    }
  }
}

/** Quiet mode: the task's one card (or its group's) in this person's chat, planned once and then repainted in
 * place whenever what it says changes. */
function planQuietCard(options: ChatDeliveryOptions, binding: ChatBinding, notification: Parameters<typeof isTaskFact>[0] & { kind: string; taskRef: number | null; taskId: string | null; createdAt: string }, now: Date): void {
  const { state, store, identity } = options;
  if (notification.taskRef === null || notification.taskId === null) return;
  const card = store.chatCardFor(`${state.provider}:${binding.id}`, notification.taskRef, store.getTask(notification.taskId)?.createdAt ?? notification.createdAt, now);
  const view = quietCardView(store, card.tasks, now, options.evidenceRoot, binding.approver);
  if (view === null) return;
  // A card about one task is that task's: its person's watch may hold it at the final fence (never a security kind).
  // A card about its tasks is theirs: its person's watch may hold it at the final fence while every one of them is
  // watched (never for a security kind).
  const content: ChatContent = { text: view.text, link: view.link, ...(card.tasks.length === 1 ? { task: notification.taskId } : {}),
    ...(card.tasks.length > 0 && !neverHeld(notification.kind) ? { watch: true as const } : {}),
    ...(card.tasks.length > 1 && !neverHeld(notification.kind) ? { subjects: card.tasks.slice(0, 100).map(ref => ({ ref, run: null })) } : {}) };
  const shown = chatHash(JSON.stringify(content));
  if (card.message !== null) {
    if (card.digest === shown) return;
    state.prepare("UPDATE chat_part SET payload=?,state='pending',created=?,next_at=NULL WHERE provider=:provider AND id=? AND state!='dropped'").run(savedChatPart(content), now.toISOString(), Number(card.message));
    store.setChatCardMessage(card.id, card.message, shown);
    return;
  }
  const id = chatHash(`${state.provider}:card:${binding.id}:${card.id}`);
  state.enqueue({ id, installation: identity.installation, binding: binding.id, kind: "notice", channel: binding.channel, member: binding.member,
    ts: "", thread: "", payload: {}, created: now.toISOString() });
  state.plan(id, [content], now);
  const part = state.prepare("SELECT id FROM chat_part WHERE provider=:provider AND event=?").get(id);
  if (part !== undefined) store.setChatCardMessage(card.id, String(part.id), shown);
}

/** Any update for this person joins their open batch (two minutes from its first), and the batch's one message
 * is planned once, then repainted in place as more updates land. `notification`: an update that is not a finished
 * result (null for one that is). False when nothing in the batch reads as a line, so the update goes out on its own. */
function planFinished(options: ChatDeliveryOptions, binding: ChatBinding, taskRef: number, run: number | null, now: Date, notification: number | null = null, repos: readonly string[] = []): boolean {
  const { state, store, identity } = options;
  const batch = store.chatBatchFor(`${state.provider}:${binding.id}`, taskRef, run, now, BATCH_MS, notification);
  const view = finishedView(store, batch, now, options.evidenceRoot, binding.approver);
  if (view === null) return false;
  // A single update keeps its task and run, so a reply to it names that work.
  const single = batch.items.length === 1 ? batch.items[0]! : null;
  const task = single === null ? null : store.refById(single.taskRef)?.externalId ?? null;
  // Holdable when its fact is a kind a watch may hold (the batch line for a finished run, or the notification joining
  // it); a batch of several holds only while every one of them is watched.
  const joining = notification === null ? null : options.store.notificationById(notification);
  const holdable = batch.items.length > 0 && (joining === null || !neverHeld(joining.kind));
  const about = { ...(task === null ? {} : { task }), ...(single?.run == null ? {} : { run: single.run }), ...(holdable ? { watch: true as const } : {}),
    ...(holdable && batch.items.length > 1 ? { subjects: batch.items.slice(0, 100).map(one => ({ ref: one.taskRef, run: one.run })) } : {}) };
  // A message about one result, plan, failure or pull request acts in place (chat-decide.ts), as on Telegram: its
  // buttons are minted only when what it offers changed, or its own were spent (Not now), so an unchanged repaint keeps them.
  const offer = decideOfferFor(options, binding, view.target, repos, now);
  const content: ChatContent = offer === null
    ? { text: view.text, link: view.link, ...(view.also === undefined ? {} : { also: view.also }), ...about }
    : { text: offer.text ?? view.text, ...about };
  const shown = chatHash(JSON.stringify(offer === null ? content : [content, offerFingerprint(offer)]));
  if (batch.message !== null) {
    const placed = state.part(Number(batch.message));
    const live = offer === null || placed?.state === "pending" || (placed?.message != null && hasLiveDecideTokens(store, state.provider, binding.channel, placed.message, now));
    if (batch.digest === shown && live) return true;
    const painted: ChatContent = offer === null ? content : { ...content, decide: mintDecide(options, binding, view.target!, offer, now) };
    state.prepare("UPDATE chat_part SET payload=?,state='pending',created=?,next_at=NULL WHERE provider=:provider AND id=? AND state!='dropped'").run(savedChatPart(painted), now.toISOString(), Number(batch.message));
    store.setChatBatchMessage(batch.id, batch.message, shown);
    return true;
  }
  const id = chatHash(`${state.provider}:batch:${binding.id}:${batch.id}`);
  state.enqueue({ id, installation: identity.installation, binding: binding.id, kind: "notice", channel: binding.channel, member: binding.member,
    ts: "", thread: "", payload: {}, created: now.toISOString() });
  state.plan(id, [offer === null ? content : { ...content, decide: mintDecide(options, binding, view.target!, offer, now) }], now);
  const part = state.prepare("SELECT id FROM chat_part WHERE provider=:provider AND event=?").get(id);
  if (part !== undefined) store.setChatBatchMessage(batch.id, String(part.id), shown);
  return true;
}

/** Screenshots with a result (result-shots.ts), planned after the result's own message: each an upload that follows
 * it in its thread (Slack, Discord), or one link to them (Teams). A failed check is one plain line instead. */
function planResultShots(options: ChatDeliveryOptions, binding: ChatBinding, notification: Notification, repos: readonly string[], id: string, now: Date): void {
  const { state, store, identity } = options;
  const plan = resultShotsFor(store, options.evidenceRoot, repos, notification);
  if (plan.kind === "none" || notification.taskId === null || notification.run === null) return;
  const where = { task: notification.taskId, run: notification.run };
  // The result's message here: its finished-work batch (quiet), its progress card (every step), or the result's own
  // notice. The transport threads the screenshots under it once it is posted, and holds them until then.
  const follows = (() => {
    // A flow's screenshots follow the "Send to me" or "Person chooses" notice they go with.
    const visit = /^flow-shots:([1-9][0-9]*):([1-9][0-9]*)$/.exec(notification.dedupeKey);
    if (visit !== null) {
      for (const key of [`flow-send:${visit[1]}:${visit[2]}`, `flow-choose:${visit[1]}:${visit[2]}`]) {
        const notice = store.handle.prepare("SELECT id FROM notification WHERE dedupe_key=?").get(key);
        const part = notice === undefined ? undefined : state.prepare("SELECT id FROM chat_part WHERE provider=:provider AND event=? ORDER BY id DESC LIMIT 1").get(chatHash(`${state.provider}:notice:${binding.id}:${Number(notice["id"])}`));
        if (part !== undefined) return Number(part.id);
      }
      return null;
    }
    const batch = notification.taskRef === null ? null : store.chatBatchMessageFor(`${state.provider}:${binding.id}`, notification.taskRef, notification.run);
    if (batch !== null) return Number(batch);
    const card = state.prepare("SELECT part FROM chat_progress WHERE provider=:provider AND binding=? AND run=?").get(binding.id, notification.run);
    if (card !== undefined) return Number(card.part);
    for (const one of store.handle.prepare("SELECT id FROM notification WHERE source_run=? AND recipient IS NULL AND id<? ORDER BY id DESC").all(notification.run, notification.id)) {
      const part = state.prepare("SELECT id FROM chat_part WHERE provider=:provider AND event=? ORDER BY id LIMIT 1").get(chatHash(`${state.provider}:notice:${binding.id}:${Number(one["id"])}`));
      if (part !== undefined) return Number(part.id);
    }
    return null;
  })();
  const image = (artifact: number, sha256: string) => ({ taskId: where.task, run: where.run, artifact, sha256 });
  const parts: ChatContent[] = plan.kind === "line" ? [{ text: plan.text, ...where }]
    // Teams has no file upload here: one message that links to the saved result.
    : state.provider === "teams" ? [{ text: plan.shots.length === 1 ? plan.shots[0]!.caption : `${plan.shots[0]!.caption} · ${plan.shots.length} screenshots`,
      image: image(plan.shots[0]!.artifact, plan.shots[0]!.sha256), shot: { follows: null }, ...where }]
    : plan.shots.map(one => ({ text: one.caption, image: image(one.artifact, one.sha256), shot: { follows }, ...where }));
  state.enqueue({ id, installation: identity.installation, binding: binding.id, kind: "notice", channel: binding.channel, member: binding.member,
    ts: "", thread: "", payload: {}, created: now.toISOString() });
  state.plan(id, parts, now);
}

/** One progress card per exact result; separate urgent facts retain their own review link. */
export async function planChatNotifications(
  options: ChatDeliveryOptions,
): Promise<void> {
  const state = options.state,
    { store, identity } = options,
    bindings = state.bindings(identity.installation).filter(one => state.live(one));
  if (
    bindings.length === 0 ||
    !state.owns(identity.installation, options.owner, nowOf(options)) ||
    !options.current()
  )
    return;
  const registry = await options.readProjects();
  // An evening digest someone asked for is due: record it as their own notification, delivered below.
  try { enqueueEveningDigests(store, nowOf(options), options.evidenceRoot); } catch { /* Retried on the next pass. */ }
  enqueueLeadLapses(store, nowOf(options));
  const cursor = Number(
    state
      .prepare("SELECT notification FROM chat_runtime WHERE provider=:provider AND installation=?")
      .get(identity.installation)?.notification ?? 0,
  );
  // A person who paired after the cursor passed is still owed what wanted them before: once per pairing, their
  // unresolved attention notices and open decisions from before it, through the same door as every new one.
  for (const binding of bindings) {
    const owed = `owed-before-pairing:${binding.id}`;
    if (state.meta(identity.installation, owed) !== null) continue;
    for (const notification of store.notificationsWantedBefore(binding.created, cursor)) offerNotice(options, notification, binding, registry);
    state.setMeta(identity.installation, owed, "offered", nowOf(options));
  }
  // A ping held while its person watched the run (agent-board.ts watchedPing) is offered again once the watch lapses.
  for (const held of state.metaStartingWith(identity.installation, WATCH_HELD)) {
    if (held.value > nowOf(options).toISOString()) continue;
    state.deleteMeta(identity.installation, held.key);
    const [bindingId, notificationId] = held.key.slice(WATCH_HELD.length).split(":").map(Number);
    const binding = bindings.find(one => one.id === bindingId), notification = store.notificationById(notificationId ?? 0);
    if (binding !== undefined && notification !== null) offerNotice(options, notification, binding, registry);
  }
  // Every paired person is a destination of their own, under their own ceiling.
  for (const notification of store.notificationsAfter(cursor, 100)) {
    for (const binding of bindings) offerNotice(options, notification, binding, registry);
    state
      .prepare("UPDATE chat_runtime SET notification=? WHERE provider=:provider AND installation=?")
      .run(notification.id, identity.installation);
  }
}

/** A held ping's small fact: `watch-held:<binding>:<notification>` → when the watch lapses. */
const WATCH_HELD = "watch-held:";

/** One notification for one paired person: planned as their parts, or nothing. Never twice: each plan's event id is
 * the notification's for this binding. */
function offerNotice(options: ChatDeliveryOptions, notification: Notification, binding: ChatBinding, registry: Awaited<ReturnType<ChatDeliveryOptions["readProjects"]>>): void {
    const { state, store, identity } = options;
    const repos = channelRepos(store, binding.approver, registry);
    store.transact(() => {
      // One person's notification (v83) goes to that person alone, task or not.
      const personal = notification.recipient !== null;
      if (
        // From before the pairing, only what still wants a person (the rule every chat app shares, wantedBeforePairing).
        (notification.createdAt >= binding.created || wantedBeforePairing(notification)) &&
        notification.resolvedAt === null &&
        // A promise the lead made on another chat is reported there (lead-commitments.ts); one its owner asked for on
        // this chat is always said here, however quiet the lead's own work is kept.
        (promiseChannelOf(notification) ?? state.provider) === state.provider &&
        // Pings follow responsibility: the lead's work, this person's own act and a muted project stay in the console.
        (promiseChannelOf(notification) === state.provider || store.pingAllowed(notification, binding.approver)) &&
        // A flow decision for "anyone who approves" reaches every approver who can see the project.
        // A notification addressed to this person reaches them whatever project
        // their channel follows (a sign-in pause is the installation's, v108).
        (personal
          ? notification.recipient === binding.approver && (notification.project === null || repos.includes(notification.project))
          : (notification.taskId || notification.kind === "flow-decision") && notification.project !== null && repos.includes(notification.project))
      ) {
        // Watching the run on the Agents board holds this ping (re-offered above once the watch lapses); a finished
        // run they have since opened needs no ping at all.
        const watched = watchedPing(store, notification, binding.approver, nowOf(options));
        if (watched === "skip") return;
        if (watched !== "send") {
          state.setMeta(identity.installation, `${WATCH_HELD}${binding.id}:${notification.id}`, watched.hold, nowOf(options));
          return;
        }
        const run = store.telegramProgressRun(notification);
        const id = chatHash(
            `${options.state.provider}:notice:${binding.id}:${notification.id}`,
          ),
          now = nowOf(options);
        // Only when I'm needed (the default): the task's one card is edited in place, and a new message
        // follows only when this person is needed. Every step keeps the branches below unchanged.
        const quiet = !personal && isTaskFact(notification) && store.notificationPreference(binding.approver).mode === "quiet";
        if (isShotsKind(notification.kind)) {
          planResultShots(options, binding, notification, repos, id, now);
          return;
        }
        if (notification.kind === LEAD_SAY_KIND) {
          // The lead's words (lead-voice.ts): one message, repainted in place when a later say joins it.
          const content: ChatContent = { text: leadSayText(store, notification, binding.approver),
            ...(notification.link ? { link: { label: "Open", path: notification.link } } : {}) };
          const earlier = leadSayEarlier(store, notification).map(one => state.prepare("SELECT id FROM chat_part WHERE provider=:provider AND event=?")
            .get(chatHash(`${options.state.provider}:notice:${binding.id}:${one}`))).find(one => one !== undefined);
          if (earlier !== undefined) {
            state.prepare("UPDATE chat_part SET payload=?,state='pending',created=?,next_at=NULL WHERE provider=:provider AND id=? AND state!='dropped'").run(savedChatPart(content), now.toISOString(), Number(earlier.id));
            return;
          }
          state.enqueue({ id, installation: identity.installation, binding: binding.id, kind: "notice", channel: binding.channel, member: binding.member,
            ts: "", thread: "", payload: {}, created: now.toISOString() });
          state.plan(id, [content], now);
          return;
        }
        if (quiet) {
          planQuietCard(options, binding, notification, now);
          if (!needsPerson(notification)) return;
          if (notification.kind === "run-finished" && run) {
            // Finished work goes out only as the batch line; one left out on purpose (a release check, a replaced
            // task, the reader's own completion) stays quiet rather than falling through to another message.
            planFinished(options, binding, notification.taskRef!, run.id, now, null, repos);
            return;
          }
          // Every other update for this person within two minutes joins the same one message.
          else if (notification.kind !== "run-finished" && joinsBatch(notification)) {
            if (planFinished(options, binding, notification.taskRef!, run?.id ?? null, now, notification.id, repos)) return;
          }
        }
        if (!quiet && run && notification.taskId && notification.project !== null && isTelegramProgressNotification(notification)) {
          const card = telegramProgressCard(
            store,
            store.getRun(run.id)!,
            notification.taskId,
            notification.project,
            now,
            options.evidenceRoot,
            binding.approver,
          );
          const content: ChatContent = {
            text: card.text,
            task: notification.taskId,
            run: run.id,
            link: card.link,
            ...(attentionSubjectOf(store, notification) !== null ? { watch: true as const } : {}),
          };
          const digest = chatHash(JSON.stringify(content));
          const prior = state
            .prepare(
              "SELECT part,digest FROM chat_progress WHERE provider=:provider AND binding=? AND run=?",
            )
            .get(binding.id, run.id);
          if (prior) {
            if (prior.digest !== digest) {
              state
                .prepare(
                  "UPDATE chat_part SET payload=?,state='pending',created=?,next_at=NULL WHERE provider=:provider AND id=? AND state!='dropped'",
                )
                .run(
                  JSON.stringify(content),
                  now.toISOString(),
                  Number(prior.part),
                );
              state
                .prepare(
                  "UPDATE chat_progress SET digest=? WHERE provider=:provider AND binding=? AND run=?",
                )
                .run(digest, binding.id, run.id);
            }
          } else {
            state.enqueue({
              id,
              installation: identity.installation,
              binding: binding.id,
              kind: "notice",
              channel: binding.channel,
              member: binding.member,
              ts: "",
              thread: "",
              payload: {},
              created: now.toISOString(),
            });
            state.plan(id, [content], now);
            const part = state
              .prepare("SELECT id FROM chat_part WHERE provider=:provider AND event=?")
              .get(id)!;
            state
              .prepare("INSERT INTO chat_progress (provider,binding,run,part,digest) VALUES(:provider,?,?,?,?)")
              .run(binding.id, run.id, Number(part.id), digest);
          }
        } else if (notification.kind === "flow-decision") {
          // The draft as written, and Approve / Edit / Send back on its last part; a card that moved on is not news.
          const parts = flowDecisionParts(store, notification, state.provider);
          if (parts !== null) {
            state.enqueue({ id, installation: identity.installation, binding: binding.id, kind: "notice", channel: binding.channel, member: binding.member,
              ts: "", thread: "", payload: {}, created: now.toISOString() });
            state.plan(id, parts, now);
          }
        } else if (personal && flowSendParts(store, notification, state.provider) !== null) {
          // A flow's "Send to me" (flow-send.ts): what was done, with its links as buttons.
          state.enqueue({ id, installation: identity.installation, binding: binding.id, kind: "notice", channel: binding.channel, member: binding.member,
            ts: "", thread: "", payload: {}, created: now.toISOString() });
          state.plan(id, flowSendParts(store, notification, state.provider)!, now);
        } else if (personal && flowDoneCard(store, notification, now) !== null) {
          // A card that reached Done: what it went through, as a card with its links.
          state.enqueue({ id, installation: identity.installation, binding: binding.id, kind: "notice", channel: binding.channel, member: binding.member,
            ts: "", thread: "", payload: {}, created: now.toISOString() });
          state.plan(id, [cardContent(flowDoneCard(store, notification, now)!)], now);
        } else if (notification.kind === "flow-card" && questionParts(store, notification, binding) !== null) {
          // A subagent's question (v93): its options and "Answer in words" on the notice, for the person it asks.
          state.enqueue({ id, installation: identity.installation, binding: binding.id, kind: "notice", channel: binding.channel, member: binding.member,
            ts: "", thread: "", payload: {}, created: now.toISOString() });
          state.plan(id, questionParts(store, notification, binding)!, now);
        } else if (notification.pushClass !== null || personal || quiet) {
          state.enqueue({
            id,
            installation: identity.installation,
            binding: binding.id,
            kind: "notice",
            channel: binding.channel,
            member: binding.member,
            ts: "",
            thread: "",
            payload: {},
            created: now.toISOString(),
          });
          // A result, plan, failure or ready pull request acts in place (chat-decide.ts); otherwise its one link (a plan's
          // is Review & start, where the password step lives).
          const target = decideTargetOf(notification);
          const offer = decideOfferFor(options, binding, target, repos, now);
          const fallback = offer === null ? decideFallbackLink(target) : null;
          state.plan(
            id,
            [
              {
                // Never the task's id or a "— revision" suffix (chat-voice.ts).
                text: offer?.text ?? chatText(phoneText(
                  notification.body === "" ? leadSubjectOf(store, notification, binding.approver) : `${leadSubjectOf(store, notification, binding.approver)}\n\n${notification.body}`,
                  2500,
                ), notification.taskId === null ? [] : [{ id: notification.taskId, title: chatTitle(store, notification.taskId) }]),
                ...(notification.taskId ? { task: notification.taskId } : {}),
                ...(run ? { run: run.id } : {}),
                ...(attentionSubjectOf(store, notification) !== null ? { watch: true as const } : {}),
                ...(offer !== null ? { decide: mintDecide(options, binding, target!, offer, now) }
                  : fallback !== null ? { link: fallback }
                  : notification.link
                  ? { link: { label: notification.kind === "pull-request-ready" ? "Merge" : personal ? "Open" : "Review", path: notification.link } }
                  : {}),
              },
            ],
            now,
          );
        }
      }
    });
}


// A saved message from an older composer may have different words. Only restore handles
// when the complete server-authored template agrees with the saved reply target.
function taskChatContext(id: string, render: (id: string) => string, context = render(id)) {
  const contextView: ContextView = (redact, task) => context === render(id) ? render(task(id)) : redact(context);
  return { context, contextView };
}
