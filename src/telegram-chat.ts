import { createHash, randomBytes } from "node:crypto";
import { telegramCardMessage } from "./card-render.js";
import { acceptanceEvidenceText } from "./chat-acceptance.js";
import { sharedActionPayload } from "./chat-actions.js";
import { cardOfProposal, cardPlainOf, cardsFirst, cardWithin, isCardProposal } from "./chat-card.js";
import {
  channelRepos as telegramConversationRepos, couldNotAnswerText,
  focusContextFor, handoffCardText, phoneProposalLink,
  phoneProposalPreview, proposalPreview, replyContextFor,
  startedTaskLink, taskInCeiling, tooLongText, whichTaskText,
  type PhoneLink,
} from "./chat-channel.js";
import {
  answersPrompt, applyDecideFeedback, decideFallbackLink, decideOffer, decideTargetOf,
  dropDecideTokens, hasLiveDecideTokens, isDecideToken, mintDecideButtons,
  offerFingerprint, openPromptFor, placeDecidePrompt, placeDecideTokens, retireDecideTokens,
  type DecideButton, type DecideOffer, type DecideSeat, type DecideTarget,
} from "./chat-decide.js";
import {
  chatHash, ChatState, partContent, type ChatPart,
} from "./chat-delivery-state.js";
import type { ChatEvent } from "./chat-delivery-state.js";
import {
  askAboutTap, planRoomMessages, processChatEvent, runChatAction, settleChatActionFollowUp, splitChatText,
  type ChatActionEffect, type ChatDeliveryOptions,
} from "./chat-delivery.js";
import { triggerConfigOf } from "./flow-triggers.js";
import { resultImageFileName, resultTaskLabel, safeResultImageCaption, verifyResultImage } from "./chat-evidence.js";
import {
  applyFlowReply, FLOW_DECIDE_KEY, flowButtons, flowChoiceButtons, flowChoiceHead,
  flowConfirmOf, flowDecisionAt, flowDecisionText, flowSendKeyboardRow, flowSentContent,
} from "./chat-flow.js";
import { connectChannel, FLOW_WORDS, takeChannelMessage, watchedChannel } from "./chat-inbox.js";
import { chatOutcome } from "./chat-message-states.js";
import { enqueueEveningDigests, finishedView, isTaskFact, joinsBatch, needsPerson, quietCardView, type QuietView } from "./chat-quiet.js";
import {
  applyRoomInbound, conversationRow, roomGrantAllowed, roomMessagesAfter,
  teamCommand, teamDomain, teamRequestId as roomRequestId, TELEGRAM_PAIR_FIRST as PAIR_FIRST, type RoomBackend,
} from "./chat-rooms.js";
import { BATCH_MS, chatText, chatTitle, factLinkLabel, mentions, nameTelegramBot } from "./chat-voice.js";
import { askOf, parseTelegramUpdate, pickOf, readTelegramButtonData, readTelegramUpdate, telegramButton, type TelegramUpdate } from "./contracts/telegram-callback.js";
import { closedQuestionWords, validateNote } from "./decision.js";
import { flowDoneCard } from "./flow-result-card.js";
import { cleanFlowMessage, fitFlowMessage } from "./flow-items.js";
import { FLOW_CHOOSE_KEY, FLOW_SEND_KEY, flowChoiceAt, flowSendTail } from "./flow-send.js";
import { retryWriteOnBusy } from "./busy-retry.js";
import { isDatabaseBusy } from "./db-tuning.js";
import { writerFree } from "./loop-yield.js";
import { LEAD_MESSAGE_MAX_CHARS } from "./lead.js";
import { TYPED_START_STARTED } from "./lead-doors.js";
import { LEAD_SAY_KIND, enqueueLeadLapses, leadSayEarlier, leadSayText, leadSubjectOf } from "./lead-voice.js";
import { checkedChunks, guardTelegram, outboundPrivate, privateValue, safeWords, taskSubject, type OutboundSubject } from "./outbound-privacy.js";
import { ceilingDigestOf, matchesCeiling, verifyApproverStanding } from "./principal.js";
import { renderReply, shapeReplyParts, telegramReply, type TelegramEntity } from "./reply-shape.js";
import { isShotsKind, resultShotsFor, type ResultShot } from "./result-shots.js";
import {
  CONFIRM_TTL_MS, isLifecycleNotification, isTelegramProgressNotification, LEAD_ASK_OTHER,
  TELEGRAM_HOLD_REASONS, type Decision, type LeadAsk, type Store,
  type TelegramBinding, type TelegramDelivery,
} from "./store.js";
import { applyTelegramQuestionReply, openQuestionOf, telegramQuestionButtons } from "./subagent-question.js";
import type { SubscriptionLeadRunner } from "./subscription-chat.js";
import { chatResultHref } from "./chat-controls.js";
import { createTelegramLiveDraft, forgetWaitingDraft, telegramAck, telegramWaitingDraft, type TelegramLiveTiming } from "./telegram-live.js";
import { telegramProgressCard, type ProgressEntity } from "./telegram-progress.js";
import {
  notificationIdentity, PHONE_BACK_TO_LEAD, PHONE_CONSOLE_FOOTER, PHONE_HELP, PHONE_NO_MATCH,
  phoneCommand, phoneFocusText, phoneStatus, phoneTaskChoices, phoneTaskListText, phoneTaskView,
  phoneText, resolvePhoneTask, type PhoneTaskChoice,
} from "./telegram-status.js";
import {
  DELIVERY_CLAIM_MS, hashPairingCode, keptEntities, keyboardWith, linkNote, phoneLinkButton, termsUpload,
  type CallbackKeyboard, type InlineButton, type TelegramTransport, type TelegramUpload,
} from "./telegram-api.js";
import { recordTypedStart, typedStartCard, typedStartOf, typedYes } from "./typed-start.js";

export {
  replyContextFor, NO_PHONE_LINK, NO_TASK_LINK, confirmedLink,
  proposalPreview, confirmedCardText,
  CHAT_ACTION_PARITY as TELEGRAM_ACTION_PARITY, parityGaps,
} from "./chat-channel.js";
export { teamCommand, TELEGRAM_PAIR_FIRST as PAIR_FIRST } from "./chat-rooms.js";
export function teamRequestId(chatId: string, updateId: number): string { return roomRequestId("telegram", chatId, String(updateId)); }

export const CONVERSATION_CLAIM_MS = 2 * 60_000;
export const CONVERSATION_WAIT_MAX_AGE_MS = 2 * 3_600_000;
const CARD_TTL_MS = 24 * 3_600_000;
const DELIVERY_MAX_AGE_MS = CARD_TTL_MS;
export const PART_RETRY_MS = [5_000, 15_000, 60_000, 300_000] as const;
export const PART_CAP = 3_900;
const TELEGRAM_TEXT_MAX = 4_096 - 300;
const PAGE_BUDGET = 10;
const TELEGRAM_MAX_WAITING = 10;
const UNREADABLE_REGISTRY = "current project access could not be read";
const WATCHED_SINCE_CLAIM = "Held: its person is watching this agent now";

export type TelegramReadProjects = () => Promise<readonly string[]>;
export type TelegramConversationOptions = {
  evidenceRoot: string;
  subscriptionRunner?: SubscriptionLeadRunner;
  phoneOrigin?: () => string | null;
  merge?: (input: { runId: number; by: string }) => Promise<{ ok: true } | { ok: false; message: string }>;
  liveTiming?: TelegramLiveTiming;
};
export type BridgeReport = {
  cycles?: number;
  pushed?: number;
  webhookActive?: boolean;
  contention?: number;
  deliveryWake?: boolean;
  sent: number;
  answered: number;
  paired: number;
  ignored: number;
  backlog: boolean;
  statusReplies?: number;
  noted?: number;
  chatQueued?: number;
  chatAnswered?: number;
  chatRefused?: number;
  chatConfirmed?: number;
  digests?: number;
  problems: string[];
};
type ConversationReport = { answered: number; refused: number; problems: string[] };

type Update = TelegramUpdate;
type SendResult = { ok: true; messageId: string | null } | { ok: false; error: string; retryAfter?: number };
type OutboundSender = (text: string, keyboard?: InlineButton[][], messageRows?: readonly TelegramDelivery[], entities?: TelegramEntity[], silent?: boolean) => Promise<SendResult>;
type Effect = () => Promise<void>;
type Context = {
  store: Store;
  state: ChatState;
  botId: string;
  transport: TelegramTransport;
  clock: () => Date;
  report: BridgeReport;
  owner: string;
  readProjects?: TelegramReadProjects | undefined;
  conversation?: TelegramConversationOptions | undefined;
  projects: readonly string[] | null;
};

export function splitParts(text: string): string[] { return splitChatText(text, PART_CAP); }
export function telegramRequestId(botId: string, bindingId: number, updateId: number): string {
  return createHash("sha256").update(`telegram:${botId}:${bindingId}:${updateId}`).digest("hex").slice(0, 32);
}

const tryOriginButton = (phoneOrigin: (() => string | null) | undefined, link: PhoneLink | null | undefined): InlineButton[] | null => {
  try { return link == null ? null : phoneLinkButton(phoneOrigin?.() ?? null, link); } catch { return null; }
};

async function telegramChannelProblem(
  store: Store,
  expected: { botId: string; bindingId: number; approverGeneration: number } & ({ repos: readonly string[] } | { ceilingDigest: string }),
  readProjects: () => Promise<readonly string[]>,
): Promise<string | null> {
  let registry: readonly string[];
  try { registry = await readProjects(); } catch { return UNREADABLE_REGISTRY; }
  const binding = store.liveTelegramBindingById(expected.bindingId);
  if (binding === null || binding.botId !== expected.botId || binding.approverGeneration !== expected.approverGeneration) return "this chat is no longer paired";
  if (store.accountOf(binding.approver)?.role !== "approver") return "the paired account is no longer an approver";
  const repos = telegramConversationRepos(store, binding.approver, registry);
  const same = "repos" in expected
    ? ceilingDigestOf(repos) === ceilingDigestOf(expected.repos)
    : matchesCeiling(repos, expected.ceilingDigest);
  return same ? null : "the connected projects changed";
}

function askKeyboard(ask: LeadAsk): CallbackKeyboard {
  const rows: CallbackKeyboard = [];
  for (let at = 0; at < ask.options.length; at += 2) {
    rows.push(ask.options.slice(at, at + 2).map((label, offset) => telegramButton(label.slice(0, 60), `ask:${ask.turn}:${at + offset}`)));
  }
  rows.push([telegramButton(LEAD_ASK_OTHER, `ask:${ask.turn}:x`)]);
  return rows;
}

export function mintCardTokens(store: Store, binding: TelegramBinding, proposal: number, now: Date, messageId?: string, chatId = binding.chatId): { keyboard: CallbackKeyboard; tokens: string[] } {
  const state = new ChatState(store, "telegram");
  const confirm = randomBytes(16).toString("hex");
  const dismiss = randomBytes(16).toString("hex");
  for (const [token, phase] of [[confirm, "confirm"], [dismiss, "dismiss"]] as const) {
    state.createProposalAction({ token, binding: binding.id, proposal, phase, chatId, ttlMs: CARD_TTL_MS, ...(messageId === undefined ? {} : { messageId }) }, now);
  }
  const saved = store.getLeadProposal(proposal);
  const label = saved?.kind === "action" && sharedActionPayload(saved.payload)?.operation === "task_start" ? "Start work" : "Confirm";
  return { keyboard: [[telegramButton(label, confirm), telegramButton("Dismiss", dismiss)]], tokens: [confirm, dismiss] };
}

function teamBackend(store: Store, botId: string, clock: () => Date): RoomBackend {
  return {
    room: chatId => store.telegramTeamChat(botId, chatId),
    bind: args => store.bindTelegramTeamChat({ botId, ...args }, clock()),
    unbind: (chatId, by) => store.unbindTelegramTeamChat(botId, chatId, by, clock()),
    grant: id => {
      const b = store.liveTelegramBindingById(id);
      return b === null || b.botId !== botId ? null : { chatId: b.chatId, approver: b.approver, generation: b.approverGeneration };
    },
  };
}

const receiptFor = (botId: string, chatId: string, messageId: string | null): string => `telegram:${botId}:${chatId}:${messageId ?? "?"}`;
const decideSeat = (binding: TelegramBinding): DecideSeat => ({ channel: "telegram", binding: binding.id, chat: binding.chatId, approver: binding.approver, generation: binding.approverGeneration });

function decideKeyboard(phoneOrigin: (() => string | null) | undefined, rows: readonly DecideButton[][]): InlineButton[][] {
  let origin: string | null = null;
  try { origin = phoneOrigin?.() ?? null; } catch { origin = null; }
  return rows.map(row => row.flatMap((one): InlineButton[] => "token" in one ? [telegramButton(one.label, one.token)] : phoneLinkButton(origin, one.link) ?? [])).filter(row => row.length > 0);
}

function viewKeyboard(phoneOrigin: (() => string | null) | undefined, view: QuietView): InlineButton[][] {
  try {
    const origin = phoneOrigin?.() ?? null;
    const row = [view.link, ...(view.also ?? [])].flatMap(link => phoneLinkButton(origin, link) ?? []);
    return row.length === 0 ? [] : [row];
  } catch { return []; }
}

function decideOfferFor(store: Store, binding: TelegramBinding, target: DecideTarget | null | undefined, projects: readonly string[], now: Date, root?: string): DecideOffer | null {
  if (target === null || target === undefined) return null;
  const principal = verifyApproverStanding(store, binding.approver, binding.approverGeneration, telegramConversationRepos(store, binding.approver, projects), "personal");
  return principal.ok ? decideOffer(store, target, principal.who, now, "telegram", root) : null;
}

async function deliverTelegramPart(
  transport: TelegramTransport, chatId: string, text: string, keyboard?: InlineButton[][], entities?: TelegramEntity[], silent?: boolean,
): Promise<SendResult> {
  let answer: Awaited<ReturnType<TelegramTransport>>;
  try {
    answer = await transport("sendMessage", {
      chat_id: chatId, text, ...(entities === undefined ? {} : { entities }), link_preview_options: { is_disabled: true },
      ...(silent === true ? { disable_notification: true } : {}),
      ...(keyboard === undefined ? {} : { reply_markup: { inline_keyboard: keyboard } }),
    });
  } catch { return { ok: false, error: "Telegram transport failed; delivery may be uncertain" }; }
  if (!answer.ok) {
    const retry = answer.parameters?.retry_after;
    return { ok: false, error: answer.description ?? "sendMessage failed", ...(typeof retry === "number" && Number.isFinite(retry) && retry > 0 ? { retryAfter: Math.ceil(retry) } : {}) };
  }
  const messageId = (answer.result as { message_id?: number } | undefined)?.message_id;
  return { ok: true, messageId: Number.isSafeInteger(messageId) && messageId! > 0 ? String(messageId) : null };
}

async function editProgress(transport: TelegramTransport, chatId: string, messageId: string, text: string, keyboard: InlineButton[][], entities?: ProgressEntity[]): Promise<SendResult & { replace?: boolean }> {
  let answer: Awaited<ReturnType<TelegramTransport>>;
  try {
    answer = await transport("editMessageText", {
      chat_id: chatId, message_id: Number(messageId), text, ...(entities === undefined ? {} : { entities }),
      link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: keyboard },
    });
  } catch { return { ok: false, error: "Telegram progress update is unconfirmed; it will retry in place" }; }
  if (!answer.ok && !answer.uncertain && /^Bad Request: message is not modified\b/i.test(answer.description ?? "")) return { ok: true, messageId };
  if (!answer.ok) {
    const retry = answer.parameters?.retry_after;
    return {
      ok: false, error: answer.description ?? "Telegram progress update failed",
      ...(typeof retry === "number" && Number.isFinite(retry) && retry > 0 ? { retryAfter: Math.ceil(retry) } : {}),
      replace: !answer.uncertain && /^Bad Request: message (?:to edit not found|can't be edited)$/i.test(answer.description ?? ""),
    };
  }
  const confirmed = (answer.result as { message_id?: number } | undefined)?.message_id;
  return String(confirmed) === messageId ? { ok: true, messageId } : { ok: false, error: "Telegram did not confirm the progress message identity" };
}

// ---- Outbound helpers & notifications -------------------------------------

const isUrgent = (row: Pick<TelegramDelivery, "dedupeKey" | "pushClass" | "kind">): boolean =>
  /^decision:\d+$/.test(row.dedupeKey) || row.pushClass === "attention" || row.kind === "acceptance-evidence" || row.kind === "acceptance-ready";
const joinsDigest = (row: Pick<TelegramDelivery, "kind" | "dedupeKey" | "pushClass">): boolean =>
  !isUrgent(row) && !isShotsKind(row.kind);
function digestEntry(row: TelegramDelivery, titleOf?: (taskId: string) => string): string {
  const title = row.taskId === null ? undefined : titleOf?.(row.taskId);
  const task = row.taskId === null ? [] : [{ id: row.taskId, ...(title === undefined ? {} : { title }) }];
  const subject = chatText(row.subject, task);
  const first = row.body.split("\n").map(one => one.trim()).find(one => one !== "");
  const body = first === undefined ? "" : `\n    ${first.length > 200 ? `${first.slice(0, 200).replace(/[\uD800-\uDBFF]$/, "")}…` : first}`;
  return `• ${notificationIdentity(row, title !== undefined && mentions(subject, title) ? undefined : title)}${subject}${chatText(body, task)}`;
}
function digestText(rows: readonly TelegramDelivery[], since: string | null, now: Date, titleOf?: (taskId: string) => string): string {
  const window = since === null ? "" : ` since ${since.slice(0, 16).replace("T", " ")}`;
  const lines = [`digest — ${rows.length} routine fact(s)${window} (as of ${now.toISOString().slice(0, 16).replace("T", " ")})`, ""];
  for (const row of rows) lines.push(digestEntry(row, titleOf));
  return lines.join("\n");
}
function taskOf(store: Store, decision: Decision): string {
  const run = store.getRun(decision.run);
  return run === null ? "?" : store.externalIdFor(run.taskRef) ?? "?";
}
function decisionAsk(decision: Decision): string {
  return [
    `Decide: ${decision.question}`,
    ...decision.options.map(option =>
      `• ${option.label}${option.id === decision.recommendation ? " (recommended)" : ""}${option.reversible ? "" : " ⚠ can't be undone"}: ${option.consequence}`),
    ...(decision.deadline === null ? [] : [`Decide by ${decision.deadline.slice(0, 16).replace("T", " ")} UTC`]),
  ].join("\n");
}
function armedDecisionText(option: Decision["options"][number], note: string | null): string {
  return [
    `${option.label}? ⚠ This can't be undone.`,
    option.consequence,
    ...(note === null ? [] : ["", "With your note:", ...note.split("\n").map(line => `| ${line}`)]),
  ].join("\n");
}
function answeredText(store: Store, decision: Decision): string {
  if (decision.supersededReason !== null) return [closedQuestionWords(decision.supersededReason), taskOf(store, decision)].join("\n");
  const chosen = decision.options.find(one => one.id === decision.choice)?.label ?? decision.choice ?? "?";
  return [
    `✓ Answered: ${chosen}`,
    `${taskOf(store, decision)} · by ${decision.answeredBy ?? "?"} via ${decision.answeredVia ?? "?"}`,
    ...(decision.note === null ? [] : ["with note:", ...decision.note.split("\n").map(line => `| ${line}`)]),
  ].join("\n");
}
const noteDigestOf = (note: string): string => createHash("sha256").update(note).digest("hex");
function expiredDraftGuard(state: ChatState, binding: TelegramBinding, decisionId: number, now: Date): boolean {
  const expired = state.prepare(
    `SELECT id FROM chat_note_draft WHERE provider = :provider AND binding = ? AND decision = ? AND state IN ('pending','armed') AND expires <= ?`,
  ).get(binding.id, decisionId, now.toISOString());
  if (expired === undefined) return false;
  state.setNoteDraftState(Number(expired["id"]), ["pending", "armed"], "discarded");
  return true;
}

async function deliverDigest(
  botId: string, binding: TelegramBinding, sender: OutboundSender, rows: readonly TelegramDelivery[], since: string | null, clock: () => Date, titleOf?: (taskId: string) => string,
): Promise<{ ok: true; receipt: string | null } | { ok: false; error: string }> {
  const text = digestText(rows, since, clock(), titleOf);
  if (privateValue(text)) {
    const sent = await sender(safeWords({ project: new Set(rows.map(row => row.project)).size === 1 ? rows[0]!.project : null }), undefined, rows);
    return sent.ok ? { ok: true, receipt: receiptFor(botId, binding.chatId, sent.messageId) } : sent;
  }
  let offset = text.indexOf("\n\n") + 2;
  const spans = rows.map(row => { const length = digestEntry(row, titleOf).length; const span = { row, start: offset, end: offset + length }; offset += length + 1; return span; });
  let last: string | null = null, at = 0;
  for (const part of splitParts(text)) {
    const sent = await sender(part, undefined, spans.filter(span => span.start < at + part.length && span.end > at).map(span => span.row));
    if (!sent.ok) return sent;
    last = sent.messageId; at += part.length;
  }
  return { ok: true, receipt: receiptFor(botId, binding.chatId, last) };
}

async function deliverOne(
  store: Store, state: ChatState, botId: string, binding: TelegramBinding, sender: OutboundSender, notification: TelegramDelivery,
  clock: () => Date, phoneOrigin?: () => string | null, evidenceRoot?: string, projects: readonly string[] = [],
  fileSender?: (file: { name: string; text: string }) => Promise<boolean>,
): Promise<{ ok: true; receipt: string | null } | { ok: false; error: string }> {
  const decisionId = /^decision:(\d+)$/.exec(notification.dedupeKey);
  const decision = decisionId === null ? null : store.getDecision(Number(decisionId[1]));
  if (decision !== null && (notification.taskRef === null || store.getRun(decision.run)?.taskRef !== notification.taskRef || (notification.run !== null && notification.run !== decision.run))) {
    return { ok: false, error: "Decision does not match notification provenance" };
  }
  if (decision === null || decision.state === "answered") {
    const alreadyAccepted = notification.kind === "acceptance-ready" && notification.run !== null && store.proofAcceptance(notification.run) !== null;
    let body = alreadyAccepted ? "This result already has recorded human acceptance. No further acceptance is needed." : notification.body;
    let current = true;
    if (notification.kind === "acceptance-ready" && !alreadyAccepted && notification.taskId !== null && notification.run !== null) {
      const principal = verifyApproverStanding(store, binding.approver, binding.approverGeneration, telegramConversationRepos(store, binding.approver, projects), "personal");
      if (!principal.ok) return { ok: false, error: "Current acceptance evidence access could not be verified" };
      const packet = acceptanceEvidenceText(store, principal.who, evidenceRoot, notification.taskId, notification.run);
      if (!packet.ok) { body = `Acceptance evidence unavailable: ${packet.message}`; current = false; }
      else if (!packet.isCurrent) { body = "A newer result is current. Request its evidence before accepting."; current = false; }
      else body = `${packet.text}\n\n${notification.body}`;
    }
    const title = notification.taskId === null ? undefined : chatTitle(store, notification.taskId);
    const task = notification.taskId === null ? [] : [{ id: notification.taskId, ...(title === undefined ? {} : { title }) }];
    const words = chatText(`${alreadyAccepted ? "Acceptance recorded" : leadSubjectOf(store, notification, binding.approver)}${body === "" ? "" : `\n\n${body}`}`, task);
    const target = alreadyAccepted || !current ? null : decideTargetOf(notification);
    const offer = decideOfferFor(store, binding, target, projects, clock(), evidenceRoot);
    const decided = offer === null ? null : mintDecideButtons(store, decideSeat(binding), target!, offer, clock());
    let parts = splitParts(offer?.text ?? `${notificationIdentity(notification, title !== undefined && mentions(words, title) ? undefined : title)}${words}`);
    const fallback = offer === null ? decideFallbackLink(target) : null;
    let button = fallback !== null ? tryOriginButton(phoneOrigin, fallback)
      : offer === null && notification.link !== null && !alreadyAccepted && current ? tryOriginButton(phoneOrigin, { label: factLinkLabel(notification.link), path: notification.link }) : null;
    const visit = FLOW_DECIDE_KEY.exec(notification.dedupeKey);
    const waiting = visit === null ? null : flowDecisionAt(store, Number(visit[1]), Number(visit[2]));
    const flowKeys = waiting === null ? null : flowButtons(store, binding, waiting, clock());
    const sentVisit = FLOW_SEND_KEY.exec(notification.dedupeKey) ?? FLOW_CHOOSE_KEY.exec(notification.dedupeKey);
    const sent = sentVisit === null ? null : flowSentContent(store, Number(sentVisit[1]), Number(sentVisit[2]));
    const choosing = sent === null || !FLOW_CHOOSE_KEY.test(notification.dedupeKey) || notification.recipient !== binding.approver ? null : flowChoiceAt(store, Number(sentVisit![1]), Number(sentVisit![2]));
    const choiceKeys = choosing === null || sent === null ? null : flowChoiceButtons(store, binding, choosing, sent, clock());
    const sentRow = sent === null ? null : (() => { try { return flowSendKeyboardRow(phoneOrigin?.() ?? null, sent); } catch { return []; } })();
    if (sentRow !== null) button = sentRow.length === 0 ? null : sentRow;
    const pull = sent === null ? [] : sent.links.flatMap(one => "url" in one ? [`${one.label}: ${one.url}`] : []).slice(0, 1);
    const choiceHead = choosing === null || sent === null ? null : flowChoiceHead(choosing, sent);
    const choiceTail = choosing === null ? [] : [...pull, `${choosing.flow.name}${sent?.from === undefined ? "" : ` · after ${sent.from}`}`];
    if (offer === null && flowKeys !== null && waiting !== null) parts = splitParts(`${notificationIdentity(notification)}${chatText(flowDecisionText(waiting, notification.body), task)}`);
    else if (offer === null && choiceHead !== null && sent !== null) parts = splitParts(`${notificationIdentity(notification)}${chatText([...choiceHead, "", sent.summary, "", ...choiceTail.flatMap((line, index) => index === 0 ? [line] : ["", line])].join("\n"), task)}`);
    let entities: TelegramEntity[][] = [];
    if (sent?.items !== undefined && sent.items.length > 0 && offer === null) {
      const subject = chatText(leadSubjectOf(store, notification, binding.approver), task);
      const head = choiceHead !== null ? `${notificationIdentity(notification)}${choiceHead.join("\n")}`
        : `${notificationIdentity(notification, title !== undefined && mentions(subject, title) ? undefined : title)}${subject}`;
      const message = cleanFlowMessage({ head, summary: sent.summary, items: sent.items, tail: choiceHead !== null ? choiceTail : flowSendTail(sent) }, words => chatText(words, task));
      const voiced = fitFlowMessage(message, TELEGRAM_TEXT_MAX, shaped => telegramReply(shaped).text.length).map(telegramReply);
      parts = voiced.map(one => one.text); entities = voiced.map(one => one.entities);
    }
    const resultCard = offer === null ? sent?.card ?? flowDoneCard(store, notification, clock()) : null;
    if (resultCard != null) {
      const message = telegramCardMessage(resultCard);
      entities = [...parts.map((_, at) => entities[at] ?? []), message.entities as TelegramEntity[]];
      parts = [...parts, message.text];
    }
    const keyedPart = parts.length - (resultCard != null ? 2 : 1);
    const asked = flowKeys === null && choiceKeys === null ? openQuestionOf(store, notification.dedupeKey) : null;
    const questionKeys = asked === null ? null : telegramQuestionButtons(store, binding, asked, clock());
    const keys = flowKeys ?? choiceKeys ?? questionKeys;
    if (offer?.file !== undefined && decided !== null && (fileSender === undefined || !await fileSender(offer.file))) {
      dropDecideTokens(store, decided.tokens, clock());
      return { ok: false, error: "The release's terms file wasn't accepted" };
    }
    let last: string | null = null;
    for (const [index, part] of parts.entries()) {
      const final = index === keyedPart;
      const decideKeys = decided === null ? [] : decideKeyboard(phoneOrigin, decided.rows);
      const keyboard = !final ? undefined : keys !== null ? [...keys.keyboard, ...(button === null ? [] : [button])] : decideKeys.length > 0 ? decideKeys : button !== null ? [button] : undefined;
      const sentPart = await sender(part, keyboard, undefined, entities[index]?.length ? entities[index] : undefined);
      if (!sentPart.ok) { if (decided !== null) dropDecideTokens(store, decided.tokens, clock()); return { ok: false, error: sentPart.error }; }
      last = sentPart.messageId;
    }
    if (flowKeys !== null && last !== null) state.placeFlowActions(flowKeys.tokens, last);
    if (choiceKeys !== null && last !== null) {
      state.placeFlowChoices(choiceKeys.tokens, last);
      if (sent?.reply === true) state.recordFlowPrompt({ chatId: binding.chatId, messageId: last, binding: binding.id, card: choosing!.card.id, entry: choosing!.card.entry, mode: "send-back" }, clock(), 7 * 24);
    }
    if (questionKeys !== null && last !== null) state.placeQuestionActions(questionKeys.tokens, last);
    if (decided !== null && last !== null) placeDecideTokens(store, decided.tokens, last);
    return { ok: true, receipt: receiptFor(botId, binding.chatId, last) };
  }
  const parts = splitParts([`${notificationIdentity(notification)}${decisionAsk(decision)}`, "", `Background: ${decision.recap}`].join("\n"));
  for (const part of parts.slice(0, -1)) {
    const sent = await sender(part);
    if (!sent.ok) return { ok: false, error: sent.error };
    if (sent.messageId !== null) state.recordDecisionMessage(binding.id, binding.chatId, sent.messageId, decision.id, clock());
  }
  const tokens = decision.options.map(option => ({ option, token: randomBytes(16).toString("hex") }));
  for (const { option, token } of tokens) state.createDecisionAction({ token, binding: binding.id, decision: decision.id, optionId: option.id, phase: "choose", chatId: binding.chatId }, clock());
  const keyboard = tokens.map(({ option, token }) => [telegramButton(`${option.label}${option.id === decision.recommendation ? " ✓" : ""}${option.reversible ? "" : " ⚠"}`, token)]);
  const sent = await sender(parts[parts.length - 1]!, keyboard);
  if (!sent.ok) return { ok: false, error: sent.error };
  if (sent.messageId !== null) {
    state.placeDecisionActions(tokens.map(({ token }) => token), sent.messageId);
    state.recordDecisionMessage(binding.id, binding.chatId, sent.messageId, decision.id, clock());
  }
  return { ok: true, receipt: receiptFor(botId, binding.chatId, sent.messageId) };
}

export async function deliverTelegramOutbox(
  store: Store, botId: string, transport: TelegramTransport, owner: string, clock: () => Date, report: BridgeReport,
  readProjects?: TelegramReadProjects, canDeliver?: () => boolean, phoneOrigin?: () => string | null, evidenceRoot?: string,
): Promise<void> {
  const state = new ChatState(store, "telegram");
  const bindings = store.liveTelegramBindings(botId);
  if (bindings.length === 0) {
    if (store.listNotifications("pending").some(row => !isLifecycleNotification(row) && !isShotsKind(row.kind))) {
      report.problems.push("outbox rows are pending but no chat is paired — `toolroll bridge telegram pair`");
    }
    return;
  }
  const digest = state.digest(), now = clock();
  await writerFree(store, 1_000);
  try { enqueueEveningDigests(store, now, evidenceRoot); } catch { report.problems.push("evening digest could not be prepared"); }
  enqueueLeadLapses(store, now);
  const digestDue = digest.everyMs === null || digest.lastSentAt === null || now.getTime() >= new Date(digest.lastSentAt).getTime() + digest.everyMs;
  for (const binding of bindings) {
    await deliverOutboxTo(store, state, botId, binding, transport, owner, clock, report, digest, digestDue, readProjects, canDeliver, phoneOrigin, evidenceRoot);
    await new Promise<void>(done => setImmediate(done));
  }
}


async function deliverOutboxTo(
  store: Store, state: ChatState, botId: string, binding: TelegramBinding, transport: TelegramTransport, owner: string,
  clock: () => Date, report: BridgeReport, digest: ReturnType<ChatState["digest"]>, digestDue: boolean,
  readProjects?: TelegramReadProjects, canDeliver?: () => boolean, phoneOrigin?: () => string | null, evidenceRoot?: string,
): Promise<void> {
  await writerFree(store, 500);
  const quiet = store.notificationPreference(binding.approver).mode === "quiet";
  const claimed = state.claimDeliveries(binding, owner, DELIVERY_CLAIM_MS, clock(), quiet || digestDue ? "all" : "urgent");
  const groups: TelegramDelivery[][] = [];
  for (const row of claimed) {
    const last = groups[groups.length - 1];
    if (!quiet && digest.everyMs !== null && joinsDigest(row) && last !== undefined && joinsDigest(last[0]!)) last.push(row);
    else groups.push([row]);
  }
  const deferRetry = (retryAfter: number | undefined): void => {
    if (retryAfter !== undefined) store.deferTelegram(botId, new Date(clock().getTime() + retryAfter * 1_000).toISOString());
  };
  for (const group of groups) {
    let projects: readonly string[] = [];
    const readAccess = async (): Promise<string | null> => {
      try { projects = await readProjects?.() ?? []; return null; } catch { return "Current Telegram delivery access could not be read"; }
    };
    const channelProblem = (): string | null => {
      try { return canDeliver !== undefined && !canDeliver() ? TELEGRAM_HOLD_REASONS.disabled : null; }
      catch { return "Current Telegram delivery access could not be read"; }
    };
    const retryAt = (): string => [store.telegramRetryAt(botId), new Date(clock().getTime() + 1_000).toISOString()].sort().at(-1)!;
    const rows: TelegramDelivery[] = [], blocked: { row: TelegramDelivery; error: string }[] = [];
    const preflight = (await readAccess()) ?? channelProblem();
    for (const row of group) {
      if (preflight === null && state.watchFence(row, binding, owner, clock()) !== "send") continue;
      const problem = preflight ?? state.deliveryProblem(row, binding, owner, projects, clock(), [...rows.map(one => one.id), row.id]);
      if (problem === null) rows.push(row);
      else blocked.push({ row, error: problem });
    }
    store.transact(() => {
      for (const { row, error } of blocked) state.finalizeDelivery(row, binding, owner, { ok: false, error, retryAt: retryAt() }, clock());
    });
    for (const { row, error } of blocked) report.problems.push(`notification ${row.id}: ${error}`);
    if (rows.length === 0) continue;
    const ids = rows.map(row => row.id);
    let sentAny = false;
    const subject: OutboundSubject = {
      project: new Set(rows.map(row => row.project)).size === 1 ? rows[0]!.project : null,
      withheld: rows.some(row => outboundPrivate([row.subject, row.body]) || taskSubject(store, row.taskId).withheld === true),
    };
    const guarded = guardTelegram(transport, subject);
    const wire: TelegramTransport = async (...args) => { const answer = await guarded(...args); if (answer.ok === true) sentAny = true; return answer; };
    const fileSender = async (file: { name: string; text: string }): Promise<boolean> => {
      try { return (await wire("sendDocument", { chat_id: binding.chatId, caption: "Every term of this release" }, undefined, termsUpload(file))).ok === true; } catch { return false; }
    };
    const fence = (beforeSend = !sentAny): string | null => {
      const channel = channelProblem();
      if (channel !== null) return channel;
      for (const row of rows) {
        const problem = state.deliveryProblem(row, binding, owner, projects, clock(), ids);
        if (problem !== null) return problem;
        if (beforeSend && state.watchFence(row, binding, owner, clock()) !== "send") return WATCHED_SINCE_CLAIM;
      }
      return null;
    };
    const guardedAccess = async (beforeSend = !sentAny): Promise<string | null> => (await readAccess()) ?? fence(beforeSend);
    const sender: OutboundSender = async (text, keyboard, messageRows = rows, entities, silent) => {
      const problem = await guardedAccess(true);
      if (problem !== null) return { ok: false, error: problem };
      const sent = await deliverTelegramPart(wire, binding.chatId, text, keyboard, entities, silent);
      if (!sent.ok) { deferRetry(sent.retryAfter); return sent; }
      if (sent.messageId === null) return { ok: false, error: "Telegram returned no confirmed message identity" };
      for (const row of messageRows) state.recordMessage(row, binding, sent.messageId, clock());
      const after = await guardedAccess(false);
      return after === null ? sent : { ok: false, error: after };
    };
    const editOrReplace = async (
      messageId: string, text: string, keyboard: InlineButton[][], fact: TelegramDelivery,
      opts: { entities?: ProgressEntity[]; replaceOnFail?: boolean; onEdit?: (() => void) | undefined },
    ): Promise<SendResult & { replace?: boolean }> => {
      const edited = await editProgress(wire, binding.chatId, messageId, text, keyboard, opts.entities);
      if (edited.ok) {
        opts.onEdit?.();
        const after = await guardedAccess(false);
        return after === null ? edited : { ok: false, error: after };
      }
      deferRetry(edited.retryAfter);
      if (opts.replaceOnFail !== false && edited.replace) return sender(text, keyboard, [fact], opts.entities);
      return edited;
    };
    const imageSender = async (row: TelegramDelivery): Promise<{ ok: true; receipt: string | null } | { ok: false; error: string }> => {
      const problem = await guardedAccess(true);
      if (problem !== null) return { ok: false, error: problem };
      const match = /^life:acceptance-evidence:r(\d+)-a(\d+)-([a-f0-9]{64}):\d+$/.exec(row.dedupeKey);
      if (match === null || row.taskId === null || row.run === null || store.getRun(Number(match[1]))?.parentRun !== row.run) return { ok: false, error: "Screenshot notification does not match its recorded review" };
      const family = store.taskFamilyOf(row.taskId, projects, false);
      const current = family?.current.id === row.taskId && store.runsFor(row.taskRef!).find(one => one.finishedAt !== null && ["builder", "repair", "scout"].includes(one.role))?.id === row.run;
      const skip = store.proofAcceptance(row.run) !== null ? "skipped:already-accepted" : !current ? "skipped:newer-result" : null;
      const verified = evidenceRoot === undefined ? { ok: false as const, problem: "the bridge cannot read evidence files" } : verifyResultImage(store, evidenceRoot, telegramConversationRepos(store, binding.approver, projects), { taskId: row.taskId, run: row.run, artifact: Number(match[2]), sha256: match[3]! });
      if (skip !== null) return { ok: true, receipt: skip };
      if (!verified.ok) {
        const sent = await sender(`A screenshot for result #${row.run} could not be sent: ${verified.problem}. Inspect the result before accepting.`);
        return sent.ok ? { ok: true, receipt: receiptFor(botId, binding.chatId, sent.messageId) } : sent;
      }
      const artifact = Number(match[2]);
      if (store.resultShotsSent(row.destination, row.run).has(artifact)) return { ok: true, receipt: "skipped:screenshot-sent" };
      store.markResultShotsSent(row.destination, row.run, [artifact], clock());
      let answer: Awaited<ReturnType<TelegramTransport>>;
      try {
        answer = await wire("sendDocument", { chat_id: binding.chatId, caption: `${resultTaskLabel(row.taskId)} · result #${row.run} · screenshot for acceptance` }, undefined, {
          field: "document", bytes: verified.bytes, contentType: verified.format === "png" ? "image/png" : "image/jpeg", fileName: resultImageFileName(row.taskId, row.run, artifact, verified.format),
        });
      } catch {
        store.unmarkResultShotsSent(row.destination, row.run, [artifact]);
        return { ok: false, error: "Screenshot delivery is unconfirmed; retry may duplicate it" };
      }
      const messageId = (answer.result as { message_id?: number } | undefined)?.message_id;
      if (!answer.ok || !Number.isSafeInteger(messageId)) {
        store.unmarkResultShotsSent(row.destination, row.run, [artifact]);
        deferRetry(answer.parameters?.retry_after);
        return { ok: false, error: answer.uncertain || (answer.ok && messageId == null) ? "Screenshot delivery is unconfirmed; retry may duplicate it" : "Telegram did not accept the screenshot" };
      }
      state.recordMessage(row, binding, String(messageId), clock());
      const after = await guardedAccess(false);
      return after === null ? { ok: true, receipt: receiptFor(botId, binding.chatId, String(messageId)) } : { ok: false, error: after };
    };
    const shotsSender = async (row: TelegramDelivery): Promise<{ ok: true; receipt: string | null } | { ok: false; error: string }> => {
      let receipt: string | null = null;
      for (let call = 0; call <= 4; call++) {
        const problem = await guardedAccess(true);
        if (problem !== null) return { ok: false, error: problem };
        const plan = resultShotsFor(store, evidenceRoot, telegramConversationRepos(store, binding.approver, projects), row, store.resultShotsSent(row.destination, row.run ?? 0));
        if (plan.kind === "none") return call > 0 ? { ok: true, receipt } : { ok: true, receipt: `skipped:screenshots-${plan.why}` };
        if (plan.kind === "line") {
          const sent = await sender(plan.text, undefined, [row]);
          return sent.ok ? { ok: true, receipt: receiptFor(botId, binding.chatId, sent.messageId) } : sent;
        }
        const photos = plan.shots.filter(one => one.photo);
        const batch: ResultShot[] = photos.length >= 2 ? photos : [plan.shots[0]!];
        const upload = (one: ResultShot, field: TelegramUpload["field"]): TelegramUpload =>
          ({ field, fileName: one.fileName, contentType: one.format === "png" ? "image/png" : "image/jpeg", bytes: one.bytes });
        const ids = batch.map(one => one.artifact);
        store.markResultShotsSent(row.destination, plan.run, ids, clock());
        let answer: Awaited<ReturnType<TelegramTransport>>;
        try {
          answer = batch.length > 1
            ? await wire("sendMediaGroup", { chat_id: binding.chatId, media: batch.map((one, index) => ({ type: "photo", media: `attach://shot${index}`, ...(index === 0 || one.numbered === true ? { caption: one.caption } : {}) })) },
              undefined, upload(batch[0]!, "shot0"), batch.slice(1).map((one, index) => upload(one, `shot${index + 1}`)))
            : batch[0]!.photo ? await wire("sendPhoto", { chat_id: binding.chatId, caption: batch[0]!.caption }, undefined, upload(batch[0]!, "photo"))
              : await wire("sendDocument", { chat_id: binding.chatId, caption: batch[0]!.caption }, undefined, upload(batch[0]!, "document"));
        } catch { answer = { ok: false, uncertain: true }; }
        if (!answer.ok && answer.uncertain !== true) {
          store.unmarkResultShotsSent(row.destination, plan.run, ids);
          deferRetry(answer.parameters?.retry_after);
          return { ok: false, error: "Telegram did not accept the screenshots" };
        }
        const messages = (Array.isArray(answer.result) ? answer.result : [answer.result])
          .map(one => (one as { message_id?: number } | undefined)?.message_id).filter((one): one is number => Number.isSafeInteger(one));
        if (!answer.ok || messages.length === 0) report.problems.push(`notification ${row.id}: Telegram did not confirm the screenshots; they are not sent again`);
        for (const one of messages) state.recordMessage(row, binding, String(one), clock());
        receipt = receiptFor(botId, binding.chatId, messages.length === 0 ? null : String(messages[0]));
      }
      return { ok: true, receipt };
    };
    const batched = !quiet && digest.everyMs !== null && joinsDigest(rows[0]!);
    const row = rows[0]!;
    const progressRun = batched ? null : state.progressRun(row);
    const progress = progressRun !== null && isTelegramProgressNotification(row);
    const updateProgress = async (onlyExisting: boolean): Promise<SendResult | null> => {
      if (progressRun === null || row.taskId === null || row.project === null) return null;
      const problem = await guardedAccess(true);
      if (problem !== null) return { ok: false, error: problem };
      const messageId = state.progressMessage(binding, progressRun);
      if (messageId === null && onlyExisting) return null;
      const card = telegramProgressCard(store, store.getRun(progressRun.id)!, row.taskId, row.project, clock(), evidenceRoot, binding.approver);
      const button = tryOriginButton(phoneOrigin, card.link);
      const keyboard = button === null ? [] : [button];
      if (messageId === null) return sender(card.text, keyboard, rows, card.entities);
      return editOrReplace(messageId, card.text, keyboard, row, {
        entities: card.entities, replaceOnFail: !onlyExisting,
        onEdit: onlyExisting ? undefined : () => state.recordMessage(row, binding, messageId, clock()),
      });
    };
    const updateCard = async (fact: TelegramDelivery & { taskRef: number; taskId: string }): Promise<SendResult> => {
      const problem = await guardedAccess(true);
      if (problem !== null) return { ok: false, error: problem };
      const card = store.chatCardFor(fact.destination, fact.taskRef, store.getTask(fact.taskId)?.createdAt ?? fact.createdAt, clock());
      const view = quietCardView(store, card.tasks, clock(), evidenceRoot, binding.approver);
      if (view === null) return { ok: true, messageId: card.message };
      const button = tryOriginButton(phoneOrigin, view.link);
      const keyboard = button === null ? [] : [button];
      const shown = createHash("sha256").update(JSON.stringify([view.text, view.entities, keyboard])).digest("hex");
      if (card.message !== null && card.digest === shown) { state.recordMessage(fact, binding, card.message, clock()); return { ok: true, messageId: card.message }; }
      if (card.message !== null) {
        const edited = await editOrReplace(card.message, view.text, keyboard, fact, {
          entities: view.entities, replaceOnFail: false,
          onEdit: () => { store.setChatCardMessage(card.id, card.message!, shown); state.recordMessage(fact, binding, card.message!, clock()); },
        });
        if (edited.ok || !edited.replace) return edited;
      }
      const sent = await sender(view.text, keyboard, [fact], view.entities, true);
      const placed = sent.ok ? sent.messageId : state.messageOf(fact.id, fact.destination);
      if (placed !== null) store.setChatCardMessage(card.id, placed, shown);
      return sent;
    };
    const quietOutcome = async (fact: TelegramDelivery & { taskRef: number; taskId: string; project: string }): Promise<{ ok: true; receipt: string | null } | { ok: false; error: string }> => {
      const card = await updateCard(fact);
      if (!card.ok) return card;
      if (!needsPerson(fact)) return { ok: true, receipt: receiptFor(botId, binding.chatId, card.messageId) };
      const readyRun = fact.kind === "run-finished" ? state.progressRun(fact) : null;
      if (readyRun !== null || (fact.kind !== "run-finished" && joinsBatch(fact))) {
        const batch = store.chatBatchFor(fact.destination, fact.taskRef, readyRun?.id ?? state.progressRun(fact)?.id ?? null, clock(), BATCH_MS, readyRun !== null ? null : fact.id);
        const lone = batch.items.length === 1 && batch.items[0]!.notification !== null;
        if (batch.message === null && lone) {
          const sent = await deliverOne(store, state, botId, binding, sender, fact, clock, phoneOrigin, evidenceRoot, projects, fileSender);
          const placed = state.messageOf(fact.id, fact.destination);
          if (placed !== null) store.setChatBatchMessage(batch.id, placed, "");
          return sent;
        }
        const view = finishedView(store, batch, clock(), evidenceRoot, binding.approver);
        if (view === null) {
          return readyRun !== null ? { ok: true, receipt: receiptFor(botId, binding.chatId, card.messageId) }
            : deliverOne(store, state, botId, binding, sender, fact, clock, phoneOrigin, evidenceRoot, projects, fileSender);
        }
        const offer = decideOfferFor(store, binding, view.target, projects, clock(), evidenceRoot);
        const text = offer?.text ?? view.text;
        const own = offer === null && lone && fact.link !== null ? tryOriginButton(phoneOrigin, { label: factLinkLabel(fact.link), path: fact.link }) : null;
        let keyboard = own !== null ? [own] : viewKeyboard(phoneOrigin, view);
        const shown = createHash("sha256").update(JSON.stringify(offer === null ? [view.text, keyboard] : [text, offerFingerprint(offer)])).digest("hex");
        let tokens: string[] = [];
        const termsFirst = async (): Promise<{ ok: false; error: string } | null> =>
          offer?.file === undefined || (fileSender !== undefined && await fileSender(offer.file)) ? null : { ok: false, error: "The release's terms file wasn't accepted" };
        const mintFor = (): void => {
          if (offer === null) return;
          const minted = mintDecideButtons(store, decideSeat(binding), view.target!, offer, clock());
          keyboard = decideKeyboard(phoneOrigin, minted.rows); tokens = minted.tokens;
        };
        if (batch.message !== null) {
          if (batch.digest === shown && (offer === null || hasLiveDecideTokens(store, "telegram", binding.chatId, batch.message, clock()))) {
            state.recordMessage(fact, binding, batch.message, clock());
            return { ok: true, receipt: receiptFor(botId, binding.chatId, batch.message) };
          }
          const problem = await guardedAccess(true);
          if (problem !== null) return { ok: false, error: problem };
          const terms = await termsFirst();
          if (terms !== null) return terms;
          mintFor();
          const edited = await editOrReplace(batch.message, text, keyboard, fact, {
            replaceOnFail: false,
            onEdit: () => {
              retireDecideTokens(store, "telegram", binding.chatId, batch.message!, clock());
              placeDecideTokens(store, tokens, batch.message!);
              store.setChatBatchMessage(batch.id, batch.message!, shown);
              state.recordMessage(fact, binding, batch.message!, clock());
            },
          });
          if (edited.ok) return { ok: true, receipt: receiptFor(botId, binding.chatId, batch.message) };
          dropDecideTokens(store, tokens, clock());
          if (!edited.replace) return edited;
        }
        if (batch.message === null) { const terms = await termsFirst(); if (terms !== null) return terms; }
        mintFor();
        const sent = await sender(text, keyboard.length === 0 ? undefined : keyboard, [fact]);
        const placed = sent.ok ? sent.messageId : state.messageOf(fact.id, fact.destination);
        if (placed !== null) store.setChatBatchMessage(batch.id, placed, shown);
        if (sent.ok && sent.messageId !== null) {
          if (batch.message !== null) retireDecideTokens(store, "telegram", binding.chatId, batch.message, clock());
          placeDecideTokens(store, tokens, sent.messageId);
        } else dropDecideTokens(store, tokens, clock());
        return sent.ok ? { ok: true, receipt: receiptFor(botId, binding.chatId, sent.messageId) } : sent;
      }
      return fact.kind === "acceptance-evidence" ? imageSender(fact) : deliverOne(store, state, botId, binding, sender, fact, clock, phoneOrigin, evidenceRoot, projects, fileSender);
    };
    const leadSayOutcome = async (fact: TelegramDelivery): Promise<{ ok: true; receipt: string | null } | { ok: false; error: string }> => {
      const words = leadSayText(store, fact, binding.approver);
      const button = fact.link === null ? null : tryOriginButton(phoneOrigin, { label: factLinkLabel(fact.link), path: fact.link });
      const keyboard = button === null ? [] : [button];
      const earlier = leadSayEarlier(store, fact).map(id => state.messageOf(id, fact.destination)).find(one => one !== null) ?? null;
      if (earlier !== null) {
        const problem = await guardedAccess(true);
        if (problem !== null) return { ok: false, error: problem };
        const edited = await editOrReplace(earlier, words, keyboard, fact, { replaceOnFail: false, onEdit: () => state.recordMessage(fact, binding, earlier, clock()) });
        if (edited.ok) return { ok: true, receipt: receiptFor(botId, binding.chatId, earlier) };
        if (!edited.replace) return edited;
      }
      const sent = await sender(words, keyboard.length === 0 ? undefined : keyboard, [fact]);
      return sent.ok ? { ok: true, receipt: receiptFor(botId, binding.chatId, sent.messageId) } : sent;
    };
    let outcome: { ok: true; receipt: string | null } | { ok: false; error: string };
    if (rows.length === 1 && isShotsKind(row.kind)) outcome = await shotsSender(row);
    else if (rows.length === 1 && row.kind === LEAD_SAY_KIND) outcome = await leadSayOutcome(row);
    else if (quiet && rows.length === 1 && isTaskFact(row)) outcome = await quietOutcome(row);
    else {
      if (!progress && progressRun !== null) await updateProgress(true);
      const updated = progress ? await updateProgress(false) : null;
      outcome = updated !== null ? updated.ok ? { ok: true as const, receipt: receiptFor(botId, binding.chatId, updated.messageId) } : updated
        : rows[0]!.kind === "acceptance-evidence" ? await imageSender(rows[0]!)
        : batched ? await deliverDigest(botId, binding, sender, rows, digest.lastSentAt, clock, taskId => chatTitle(store, taskId))
        : await deliverOne(store, state, botId, binding, sender, rows[0]!, clock, phoneOrigin, evidenceRoot, projects, fileSender);
    }
    const finalProblem = outcome.ok ? await guardedAccess(false) : null;
    const settled = finalProblem === null ? outcome : { ok: false as const, error: finalProblem };
    const skipped = settled.ok && settled.receipt !== null && settled.receipt.startsWith("skipped:");
    const finalized = store.transact(() => {
      let count = 0;
      for (const one of rows) {
        if (state.finalizeDelivery(one, binding, owner, settled.ok ? settled : { ...settled, retryAt: retryAt() }, clock()) && settled.ok) count++;
      }
      if (batched && count === rows.length) state.markDigestSent(clock());
      return count;
    });
    if (!skipped) report.sent += finalized;
    if (batched && finalized === rows.length) report.digests = (report.digests ?? 0) + 1;
    if (!settled.ok) report.problems.push(`${batched ? `digest of ${rows.length} notification(s)` : `notification ${rows[0]!.id}`}: ${settled.error}`);
    else if (finalized !== rows.length) report.problems.push("Telegram delivery claim expired before acknowledgement; retry may duplicate a message");
  }
}

// ---- Team room outbound via chat-delivery.ts ------------------------------

export async function deliverTelegramTeam(
  store: Store, botId: string, transport: TelegramTransport, clock: () => Date, report: BridgeReport,
  readProjects?: TelegramReadProjects, canDeliver?: () => boolean, phoneOrigin?: () => string | null, owner = "",
): Promise<void> {
  const state = new ChatState(store, "telegram");
  const chats = state.rooms(botId);
  if (chats.length === 0) return;
  try { if (canDeliver !== undefined && !canDeliver()) return; } catch { return; }
  let cachedProjects: readonly string[];
  try {
    await planRoomMessages({
      state, store, owner, label: "Telegram", clock, current: canDeliver ?? (() => true), evidenceRoot: "",
      identity: { installation: botId, app: "telegram", bot: botId, workspace: "" },
      readProjects: async () => { cachedProjects = await readProjects?.() ?? []; return cachedProjects; },
      member: async () => true, origin: phoneOrigin ?? (() => null), partSize: PART_CAP,
      measurePart: shaped => renderReply(shaped, "telegram").length,
      deferRoomCursor: true, roomEventKind: "notice", requireLease: false,
    });
  } catch { report.problems.push("team chats: current project access could not be read"); return; }
  const backend = teamBackend(store, botId, clock);
  for (const chat of chats) {
    const access = async (): Promise<readonly string[] | null> => {
      try {
        if (canDeliver !== undefined && !canDeliver()) return null;
        const enrolled = readProjects === undefined ? cachedProjects : await readProjects();
        if (canDeliver !== undefined && !canDeliver()) return null;
        if (state.room(botId, chat.chat)?.id !== chat.id) return null;
        const domain = teamDomain(store, enrolled);
        const asRoom = { id: chat.id, chatId: chat.chat, kind: chat.kind, conversation: chat.conversation, boundBy: chat.boundBy, binding: chat.binding, cursor: chat.cursor };
        if (!roomGrantAllowed(domain, backend, asRoom)) return null;
        const grant = state.bindingById(chat.binding)!;
        return domain.access({ name: grant.approver, generation: grant.generation }, chat.conversation, chat.kind === "group" ? "manager" : "viewer").conversation.projects;
      } catch { return null; }
    };
    if (await access() === null) continue;
    const row = conversationRow(store, chat.conversation);
    if (row === null) continue;
    for (const message of roomMessagesAfter(store, row.thread, chat.cursor)) {
      const eventId = chatHash(`telegram:room:${chat.id}:${message.id}`);
      const pending = state.prepare("SELECT * FROM chat_part WHERE provider = :provider AND event = ? AND state = 'pending' ORDER BY ordinal").all(eventId) as ChatPart[];
      let complete = true;
      for (const part of pending) {
        const enrolled = await access();
        if (enrolled === null) { complete = false; break; }
        const content = partContent(part.payload);
        if (content.proposal !== undefined) {
          const proposal = store.getLeadProposal(content.proposal);
          if (proposal === null || proposal.state !== "pending") { state.dropPart(part.id, "proposal settled"); continue; }
          const preview = proposalPreview(store, proposal, enrolled, "telegram");
          const tokens = preview.buttons ? state.partTokens(part.id, clock()).map(t => t.token) : [];
          const label = proposal.kind === "action" && sharedActionPayload(proposal.payload)?.operation === "task_start" ? "Start work" : "Confirm";
          const link = preview.buttons ? null : tryOriginButton(phoneOrigin, { label: "Open in Toolroll", path: `/chat?conversation=${encodeURIComponent(row.conversation)}&proposal=${proposal.id}` });
          const keyboard = preview.buttons && tokens.length >= 2 ? [[telegramButton(label, tokens[0]!), telegramButton("Dismiss", tokens[1]!)]] : link === null ? undefined : [link];
          const chunks = splitParts(preview.text);
          let lastId: string | null = null;
          for (const [idx, chunk] of chunks.entries()) {
            if (idx > 0 && await access() === null) { complete = false; break; }
            const sent = await deliverTelegramPart(transport, chat.chat, chunk, idx === chunks.length - 1 ? keyboard : undefined);
            if (!sent.ok || sent.messageId === null) {
              report.problems.push(`team card ${proposal.id}: ${sent.ok ? "Telegram did not confirm a message id" : sent.error}`);
              complete = false; break;
            }
            lastId = sent.messageId;
            report.sent++;
          }
          if (!complete) break;
          store.transact(() => {
            state.partSent(part.id, lastId, clock());
            if (tokens.length > 0 && lastId !== null) state.placeProposalActions(tokens, lastId);
          });
        } else {
          const sent = await deliverTelegramPart(transport, chat.chat, content.voice ? renderReply(content.text, "telegram") : content.text);
          if (!sent.ok || sent.messageId === null) {
            report.problems.push(`team chat ${chat.chat}: ${sent.ok ? "Telegram did not confirm a message id" : sent.error}`);
            complete = false; break;
          }
          state.partSent(part.id, sent.messageId, clock());
          report.sent++;
        }
      }
      if (!complete || await access() === null) break;
      if (state.prepare("SELECT 1 FROM chat_part WHERE provider = :provider AND event = ? AND state = 'pending' LIMIT 1").get(eventId) === undefined) {
        state.advanceRoomCursor(chat.id, message.id);
      }
    }
  }
}

// ---- Queued conversations via chat-delivery.ts ----------------------------

class PlanRefused extends Error {}
type TurnArgs = { store: Store; botId: string; transport: TelegramTransport; owner: string; clock: () => Date; readProjects: () => Promise<readonly string[]>; options: TelegramConversationOptions; report: ConversationReport; only?: "turns" | "replies" };

export async function processTelegramConversations(args: TurnArgs & { signal?: AbortSignal; limit?: number }): Promise<void> {
  const { store, botId, transport, owner, clock, readProjects, options, report, only } = args;
  const state = new ChatState(store, "telegram");
  // What happened on the wire is saved even while another process writes to the database; it is waited out off this loop.
  const saved = async <T>(write: () => T): Promise<T> => {
    const result = await retryWriteOnBusy(store, write);
    if (!result.ok) throw result.error;
    return result.value;
  };
  let held: number | null = null;
  const deliveryOpts: ChatDeliveryOptions = {
    state, store, owner, label: "Telegram", clock, evidenceRoot: options.evidenceRoot,
    current: () => true, readProjects, handleTypedStart: true,
    identity: { installation: botId, app: "telegram", bot: botId, workspace: "" },
    member: async () => true, origin: options.phoneOrigin ?? (() => null),
    ...(options.subscriptionRunner === undefined ? {} : { subscriptionRunner: options.subscriptionRunner }),
    partSize: PART_CAP,
    telegramConversation: {
      ...(only === undefined ? {} : { only }), report,
      claim: () => { const row = store.claimTelegramConversation(botId, owner, CONVERSATION_CLAIM_MS, clock(), only); held = row?.id ?? null; return row; },
      renew: id => store.renewTelegramConversation(id, owner, CONVERSATION_CLAIM_MS, clock()),
      claimed: id => { const cur = state.getMessage(id); return cur !== null && cur.claimOwner === owner && cur.claimExpiresAt !== null && cur.claimExpiresAt > clock().toISOString(); },
      bindSession: (id, session) => state.bindMessageSession(id, owner, session),
      bindTurn: (id, session, turn) => store.bindTelegramConversationTurn(id, owner, session, turn),
      finish: (id, result) => {
        const done = state.finishMessage(id, owner, result, clock());
        if (done && (result.state === "done" || result.state === "failed")) {
          const msg = state.getMessage(id);
          const binding = msg === null ? null : store.liveTelegramBindingById(msg.binding);
          forgetWaitingDraft(botId, id);
          if (msg !== null) void telegramAck({
            store, botId, transport, clock, chatId: msg.chatId, messageId: msg.messageId, on: false,
            paired: () => binding !== null && binding.botId === botId && binding.approverGeneration === msg.approverGeneration && store.accountOf(binding.approver)?.role === "approver",
            ...(options.liveTiming?.ackGapMs === undefined ? {} : { gapMs: options.liveTiming.ackGapMs }),
          });
        }
        return done;
      },
      notify: async (row, text) => {
        const binding = store.liveTelegramBindingById(row.binding);
        if (binding === null || binding.approverGeneration !== row.approverGeneration || store.accountOf(binding.approver)?.role !== "approver") return;
        if (!await saved(() => store.renewTelegramConversation(row.id, owner, CONVERSATION_CLAIM_MS, clock()))) return;
        try {
          const answer = await transport("sendMessage", { chat_id: binding.chatId, text, link_preview_options: { is_disabled: true }, reply_parameters: { message_id: Number(row.messageId) } });
          if (!answer.ok) report.problems.push(`telegram chat notice for update ${row.updateId} could not be sent: ${answer.description ?? "sendMessage failed"}`);
        } catch { report.problems.push(`telegram chat notice for update ${row.updateId} could not be sent: Telegram transport failed`); }
      },
      requeueDraft: async (row, binding) => {
        const still = (): boolean => {
          const live = state.bindingById(binding.id);
          const cur = state.getMessage(row.id);
          return live !== null && live.installation === botId && live.generation === row.approverGeneration && store.accountOf(live.approver)?.role === "approver" &&
            cur !== null && cur.claimOwner === owner && cur.claimExpiresAt !== null && cur.claimExpiresAt > clock().toISOString();
        };
        await telegramWaitingDraft({ store, botId, transport, clock, chatId: row.chatId, binding: row.binding, draftId: row.id, allowed: still, ...(options.liveTiming === undefined ? {} : { timing: options.liveTiming }) });
      },
      editStartCard: async (_row, binding, cardMessage, taskId, repos) => {
        if (state.bindingById(binding.id)?.generation !== binding.generation || store.accountOf(binding.approver)?.role !== "approver") return;
        const link = tryOriginButton(options.phoneOrigin, startedTaskLink(store, taskId, repos));
        try { await transport("editMessageText", { chat_id: binding.channel, message_id: Number(cardMessage), text: `✓ ${TYPED_START_STARTED}`, link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: link === null ? [] : [link] } }); } catch { /* */ }
      },
      planTypedStartReply: (row, turn, text, at) => state.planReplyParts(row.id, owner, turn, [{ kind: "reply", text, replyTo: row.messageId }], at),
      planReplyParts: (row, binding, session, turn, reply, proposals, repos) => {
        const tgBinding = store.liveTelegramBindingById(binding.id);
        if (tgBinding === null) return false;
        try {
          return store.transact(() => {
            const now = clock();
            const parts: Parameters<ChatState["planReplyParts"]>[3][number][] = checkedChunks(reply, shapeReplyParts(reply, PART_CAP, { asked: row.text, appOrigin: options.phoneOrigin?.() ?? null }, shaped => telegramReply(shaped).text.length)).map((text, index) => ({ kind: "reply", text, replyTo: index === 0 ? row.messageId : null }));
            const ask = store.leadAsk(turn);
            if (ask !== null) parts.push({ kind: "reply", text: phoneText(ask.question, 1_000), keyboard: askKeyboard(ask) });
            const selected = store.getLeadTurn(turn)?.state === "answered" ? store.listLeadTurnEvidence(turn) : [];
            for (const image of selected) parts.push({ kind: "image", text: image.caption, taskId: image.taskId, run: image.run, artifact: image.artifact, sha256: image.sha256 });
            for (const proposal of cardsFirst(proposals)) {
              if (isCardProposal(proposal)) { parts.push({ kind: "card", text: cardPlainOf(proposal), proposal: proposal.id, keyboard: null }); continue; }
              const preview = phoneProposalPreview(store, proposal, repos);
              parts.push({ kind: "card", text: preview.text, proposal: proposal.id, keyboard: preview.buttons ? mintCardTokens(store, tgBinding, proposal.id, now).keyboard : null });
            }
            if (!state.planReplyParts(row.id, owner, { session, turn }, parts, now)) throw new PlanRefused();
            return true;
          });
        } catch (error) { if (error instanceof PlanRefused) return false; throw error; }
      },
      liveTurn: (row, binding, sessionId, threadId, repos) => {
        let draftGeneration: number | null = null, draftRegistry: { at: number; repos: readonly string[] } | null = null;
        const turnRunning = (turnId: number): boolean => {
          const turn = store.getLeadTurn(turnId);
          if (turn === null || turn.state !== "running" || turn.session !== sessionId || turn.thread !== threadId) return false;
          draftGeneration ??= turn.generation;
          return turn.generation === draftGeneration;
        };
        const standing = async (turnId: number): Promise<boolean> => {
          const cur = state.getMessage(row.id);
          const claimed = cur !== null && cur.claimOwner === owner && cur.claimExpiresAt !== null && cur.claimExpiresAt > clock().toISOString();
          if (!turnRunning(turnId) || !claimed) return false;
          if (draftRegistry === null || clock().getTime() - draftRegistry.at > 5_000) {
            try { draftRegistry = { at: clock().getTime(), repos: await readProjects() }; } catch { draftRegistry = null; return false; }
          }
          const problem = await telegramChannelProblem(store, { botId, bindingId: binding.id, approverGeneration: binding.generation, repos }, async () => draftRegistry!.repos);
          const after = state.getMessage(row.id);
          return problem === null && turnRunning(turnId) && after !== null && after.claimOwner === owner && after.claimExpiresAt !== null && after.claimExpiresAt > clock().toISOString();
        };
        const draft = createTelegramLiveDraft({
          store, botId, transport, clock, chatId: binding.channel, binding: binding.id, draftId: row.id,
          shape: { asked: row.text, appOrigin: options.phoneOrigin?.() ?? null }, standing,
          paired: () => { const live = state.bindingById(binding.id); return live !== null && live.generation === binding.generation && store.accountOf(live.approver)?.role === "approver"; },
          ...(options.liveTiming === undefined ? {} : { timing: options.liveTiming }),
        });
        return { push: draft.onProgress, queued: async () => {}, close: draft.close };
      },
      replyImageFor: (row, binding) => {
        if (row.replyTo === null) return undefined;
        const tg = store.liveTelegramBindingById(binding.id);
        return tg === null ? undefined : state.messageBindings(tg, row.replyTo).find(one => one.taskId === row.taskId && one.run === row.sourceRun && one.image !== undefined)?.image;
      },
      deliver: async (row, binding, outcomeWord) => {
        const finish = (result: Parameters<Store["finishTelegramConversation"]>[2]): boolean => deliveryOpts.telegramConversation!.finish(row.id, result);
        const bound = state.getMessage(row.id)?.session ?? null;
        const session = bound === null ? null : store.getLeadSession(bound);
        if (session === null) {
          await deliveryOpts.telegramConversation!.notify(row, "This conversation was restarted before my reply went out, so it wasn't sent. Nothing was changed. Send your message again.");
          finish({ state: "failed", outcome: "unsent:no-session" });
          report.refused++;
          return false;
        }
        const defer = (until: Date, why: string): void => {
          report.problems.push(`telegram chat reply for update ${row.updateId} is waiting to be sent: ${why}`);
          finish({ state: "queued", outcome: "delivering", nextAttemptAt: until.toISOString() });
        };
        for (const part of state.replyParts(row.id)) {
          if (part.state !== "pending") continue;
          const now = clock();
          if (part.kind === "card") {
            const proposal = part.proposal === null ? null : store.getLeadProposal(part.proposal);
            if (proposal === null || proposal.state !== "pending") {
              if (!state.dropReplyPart(row.id, part.ordinal, owner, proposal === null ? "the proposal is gone" : `the proposal was already ${proposal.state}`, now)) return false;
              continue;
            }
          }
          if (now.getTime() - Date.parse(part.createdAt) > DELIVERY_MAX_AGE_MS) {
            report.problems.push(`telegram chat reply for update ${row.updateId} was not sent within a day: ${part.lastError ?? "unsent"}`);
            await deliveryOpts.telegramConversation!.notify(row, couldNotAnswerText("my reply couldn't be sent for a day"));
            finish({ state: "failed", outcome: chatOutcome.unsentGaveUp(part.lastError) });
            report.refused++;
            return false;
          }
          const limitedUntil = store.telegramRetryAt(botId);
          if (limitedUntil > now.toISOString()) { defer(new Date(limitedUntil), "Telegram asked for a pause"); return false; }
          let registry: readonly string[] | null = null;
          try { registry = await readProjects(); } catch { registry = null; }
          const problem = registry === null ? UNREADABLE_REGISTRY : await telegramChannelProblem(store, { botId, bindingId: binding.id, approverGeneration: binding.generation, ceilingDigest: state.replyCeiling(botId, row.id, session.ceilingDigest) }, async () => registry!);
          if (problem === UNREADABLE_REGISTRY) { defer(new Date(clock().getTime() + PART_RETRY_MS[0]), problem); return false; }
          if (problem !== null) {
            report.problems.push(`telegram chat reply for update ${row.updateId} was not sent: ${problem}`);
            await deliveryOpts.telegramConversation!.notify(row, `${problem.charAt(0).toUpperCase()}${problem.slice(1)}, so the assistant's reply was not sent. Nothing was changed. Send your message again if you still want it.`);
            finish({ state: "failed", outcome: chatOutcome.unsent(problem) });
            report.refused++;
            return false;
          }
          if (!store.renewTelegramConversation(row.id, owner, CONVERSATION_CLAIM_MS, clock())) return false;
          const repos = telegramConversationRepos(store, binding.approver, registry ?? []);
          const backoff = new Date(clock().getTime() + PART_RETRY_MS[Math.min(part.attempts, PART_RETRY_MS.length - 1)]!);
          let sendCall: () => ReturnType<TelegramTransport>;
          let method: "sendMessage" | "sendDocument";
          let confirm: (messageId: string) => boolean = messageId => state.settleReplyPart(row.id, part.ordinal, owner, { ok: true, messageId }, clock());
          if (part.kind === "image") {
            const image = part.taskId === null || part.run === null || part.artifact === null || part.sha256 === null
              ? { ok: false as const, problem: "the saved file's record changed" }
              : verifyResultImage(store, options.evidenceRoot, repos, { taskId: part.taskId, run: part.run, artifact: part.artifact, sha256: part.sha256 });
            const caption = safeResultImageCaption(part.text, part.taskId ?? "", part.run ?? 0);
            if (!image.ok) {
              report.problems.push(`telegram chat image for update ${row.updateId} was not sent: ${image.problem}`);
              const link = part.taskId !== null && part.run !== null && taskInCeiling(store, part.taskId, repos) ? { label: "Open result", path: chatResultHref(part.taskId, part.run) } : null;
              const button = tryOriginButton(options.phoneOrigin, link);
              method = "sendMessage";
              sendCall = () => transport("sendMessage", {
                chat_id: binding.channel, text: phoneText(`${caption} was not sent: ${image.problem}. Open the result to view it.`, 1_000),
                link_preview_options: { is_disabled: true }, reply_parameters: { message_id: Number(row.messageId) },
                ...(button === null ? {} : { reply_markup: { inline_keyboard: [button] } }),
              });
              confirm = () => state.dropReplyPart(row.id, part.ordinal, owner, image.problem, clock());
            } else {
              method = "sendDocument";
              sendCall = () => transport("sendDocument", { chat_id: binding.channel, caption }, undefined, {
                field: "document", fileName: resultImageFileName(part.taskId!, part.run!, part.artifact!, image.format),
                contentType: image.format === "png" ? "image/png" : "image/jpeg", bytes: image.bytes,
              });
            }
          } else {
            const proposal = part.kind === "card" && part.proposal !== null ? store.getLeadProposal(part.proposal) : null;
            const origin = proposal === null ? null : options.phoneOrigin?.() ?? null;
            const wanted = proposal === null ? null : phoneProposalLink(store, proposal, repos);
            const yes = part.kind === "reply" ? typedStartOf(store, "telegram", `m${row.id}`) : null;
            const started = yes !== null && yes.outcome === "started" && yes.taskId !== null ? tryOriginButton(options.phoneOrigin, startedTaskLink(store, yes.taskId, repos)) : null;
            const keyboard = keyboardWith(part.keyboard, started ?? phoneLinkButton(origin, wanted));
            const isCard = proposal !== null && isCardProposal(proposal);
            const rich = isCard ? cardOfProposal(proposal) : null;
            const shown = rich !== null && cardWithin(rich, repos) ? telegramCardMessage(rich) : null;
            const links = rich === null ? [] : rich.buttons.flatMap(one => phoneLinkButton(origin, one) ?? []).map(one => [one]);
            const voiced = part.kind === "reply" ? telegramReply(part.text) : null;
            const text = isCard ? shown?.text ?? (rich === null ? part.text : "This card's projects changed, so it wasn't sent.")
              : proposal !== null && part.keyboard === null ? handoffCardText(part.text, linkNote(origin, wanted)) : voiced?.text ?? part.text;
            const entities = isCard ? shown?.entities ?? [] : voiced?.entities ?? [];
            const buttons = isCard ? (shown === null || links.length === 0 ? undefined : links) : keyboard;
            method = "sendMessage";
            sendCall = () => transport("sendMessage", {
              chat_id: binding.channel, text, ...(entities.length === 0 ? {} : { entities }), link_preview_options: { is_disabled: true },
              ...(part.replyTo === null ? {} : { reply_parameters: { message_id: Number(part.replyTo) } }),
              ...(buttons === undefined ? {} : { reply_markup: { inline_keyboard: buttons } }),
            });
          }
          const firstFailure = part.kind === "reply" && state.replyParts(row.id).every(one => one.attempts <= (one.state === "sent" ? 1 : 0));
          const failed = async (until: Date, error: string, uncertain: boolean): Promise<void> => {
            if (!await saved(() => state.settleReplyPart(row.id, part.ordinal, owner, { ok: false, error, uncertain, retryAt: until.toISOString() }, clock()))) return;
            if (firstFailure) await deliveryOpts.telegramConversation!.notify(row, couldNotAnswerText(uncertain ? "my reply may not have reached Telegram" : "Telegram didn't accept my reply"));
            defer(until, error);
          };
          let answer: Awaited<ReturnType<TelegramTransport>>;
          try { answer = await sendCall(); } catch { await failed(backoff, "Telegram transport failed; delivery may be uncertain", true); return false; }
          if (!answer.ok) {
            const retry = answer.parameters?.retry_after;
            const retryAfter = typeof retry === "number" && Number.isFinite(retry) && retry > 0 ? Math.ceil(retry) : null;
            const uncertain = answer.uncertain === true;
            const error = `${answer.description ?? `${method} failed`}${uncertain ? "; delivery may be uncertain" : ""}${retryAfter === null ? "" : ` (retry after ${retryAfter}s)`}`;
            let until = backoff;
            if (retryAfter !== null) {
              const paused = new Date(clock().getTime() + retryAfter * 1_000);
              store.deferTelegram(botId, paused.toISOString());
              if (paused > until) until = paused;
            }
            await failed(until, error, uncertain);
            return false;
          }
          const id = (answer.result as { message_id?: number } | undefined)?.message_id;
          if (!Number.isSafeInteger(id) || id! <= 0) { await failed(backoff, "Telegram returned no confirmed message identity", true); return false; }
          const messageId = String(id);
          if (!await saved(() => confirm(messageId))) return false;
          if (part.keyboard !== null) state.placeProposalActions(part.keyboard.flat().map(one => one.callback_data), messageId);
        }
        if (finish({ state: "done", outcome: outcomeWord })) report.answered++;
        return true;
      },
    },
  };
  const limit = args.limit ?? 20;
  for (let count = 0; count < limit && args.signal?.aborted !== true; count++) {
    try {
      if (!await processChatEvent(deliveryOpts)) return;
    } catch (error) {
      report.problems.push(`telegram chat: ${error instanceof Error ? error.message : String(error)}`);
      // A database another process was writing to is no reason to hold the message until its claim runs out.
      const id = held;
      if (id !== null && isDatabaseBusy(error)) await retryWriteOnBusy(store, () => state.returnMessage(id, owner, clock()));
      return;
    }
  }
}

// ---- Inbound updates & callbacks ------------------------------------------

export async function drainTelegramUpdates(
  store: Store, botId: string, transport: TelegramTransport, owner: string, generation: number, initialOffset: number,
  clock: () => Date, report: BridgeReport, pollSeconds = 0, signal?: AbortSignal, readProjects?: TelegramReadProjects,
  conversation?: TelegramConversationOptions, interrupted?: () => boolean,
): Promise<void> {
  const context: Context = { store, state: new ChatState(store, "telegram"), botId, transport, clock, report, owner, readProjects, conversation, projects: null };
  let offset = initialOffset;
  for (let page = 0; page < PAGE_BUDGET; page++) {
    let answer: Awaited<ReturnType<TelegramTransport>>;
    try { answer = await transport("getUpdates", { offset, limit: 100, timeout: page === 0 ? pollSeconds : 0, allowed_updates: ["message", "callback_query"] }, page === 0 ? signal : undefined); }
    catch { if (page === 0 && signal?.aborted && interrupted?.() === true) { report.deliveryWake = true; return; } report.problems.push("getUpdates failed (Telegram transport error)"); return; }
    if (!answer.ok) {
      if (page === 0 && signal?.aborted && interrupted?.() === true) { report.deliveryWake = true; return; }
      const said = answer.description ?? "getUpdates failed";
      if (/terminated by other getUpdates/i.test(said)) { report.contention = (report.contention ?? 0) + 1; return; }
      if (/webhook is active/i.test(said)) { report.webhookActive = true; return; }
      report.problems.push(`getUpdates: ${said}`);
      return;
    }
    const updates: unknown[] = Array.isArray(answer.result) ? answer.result : [];
    if (updates.length === 0) return;
    for (const raw of updates) {
      const update = readTelegramUpdate(raw);
      if (!update.ok) {
        const id = (raw as { update_id?: unknown } | null)?.update_id;
        report.problems.push(`an update Telegram sent couldn't be read: ${update.issues.map(issue => issue.line).join("; ")}`);
        if (typeof id !== "number" || !Number.isSafeInteger(id)) return;
        offset = id + 1; continue;
      }
      await processUpdate(context, update.value, owner, generation);
      offset = update.value.update_id + 1;
    }
  }
  report.backlog = true;
}

export async function drainTelegramInbox(
  base: { store: Store; botId: string; transport: TelegramTransport; clock: () => Date; report: BridgeReport; readProjects?: TelegramReadProjects; conversation?: TelegramConversationOptions },
  owner: string, generation: number,
): Promise<number> {
  const context: Context = { ...base, state: new ChatState(base.store, "telegram"), owner, projects: null };
  let applied = 0;
  for (const queued of context.state.inbox(context.botId, PAGE_BUDGET * 100)) {
    const update = parseTelegramUpdate(queued.payload);
    if (update.ok && update.value.update_id === queued.updateId) await processUpdate(context, update.value, owner, generation);
    else if (!update.ok) context.report.problems.push(`a pushed update couldn't be read: ${update.issues.map(issue => issue.line).join("; ")}`);
    context.state.dropInbox(queued.updateId);
    applied++;
  }
  return applied;
}


async function processUpdate(context: Context, update: Update, owner: string, generation: number): Promise<void> {
  context.projects = update.message !== undefined ? await enrolledForMessage(context, update) : await projectsForTap(context, update);
  const { effects, followUps, deliveryOpts } = applyUpdate(context, update);
  for (const effect of effects.splice(0)) {
    try { await effect(); } catch { context.report.problems.push(`a telegram edit/ack failed for update ${update.update_id}`); }
  }
  if (deliveryOpts !== null) {
    for (const followUp of followUps) {
      await settleChatActionFollowUp(deliveryOpts, followUp);
      for (const effect of effects.splice(0)) {
        try { await effect(); } catch { context.report.problems.push(`a telegram edit/ack failed for update ${update.update_id}`); }
      }
    }
  }
  context.store.advanceBridgeCursor(context.botId, owner, generation, update.update_id, context.clock());
}

async function enrolledForMessage(context: Context, update: Update): Promise<readonly string[] | null> {
  const message = update.message;
  if (message?.chat === undefined || message.from === undefined || message.text === undefined || context.readProjects === undefined) return null;
  if (message.forward_origin !== undefined || message.forward_date !== undefined || message.via_bot !== undefined || message.sender_chat !== undefined || message.caption !== undefined) return null;
  const binding = context.store.liveTelegramBindingFor(context.botId, String(message.from.id));
  if (binding === null) return null;
  const chatId = String(message.chat.id);
  const isGroup = message.chat.type === "group" || message.chat.type === "supergroup";
  const trusted = isGroup
    ? context.store.telegramTeamChat(context.botId, chatId)?.kind === "group" || teamCommand(message.text) !== null || FLOW_WORDS.test(message.text.trim())
    : message.chat.type === "private" && chatId === binding.chatId;
  if (!trusted) return null;
  try { return await context.readProjects(); } catch { return null; }
}

async function projectsForTap(context: Context, update: Update): Promise<readonly string[] | null> {
  const callback = update.callback_query;
  if (callback?.from === undefined || callback.message?.chat === undefined || context.readProjects === undefined) return null;
  const token = callback.data ?? "";
  if (context.state.proposalAction(token) === null && context.state.flowAction(token) === null &&
    context.state.flowChoice(token) === null && flowConfirmOf(context.store, token) === null &&
    pickOf(token) === null && !isDecideToken(context.store, token)) return null;
  const binding = context.store.liveTelegramBindingFor(context.botId, String(callback.from.id));
  if (binding === null) return null;
  const chatId = String(callback.message.chat.id);
  if (chatId !== binding.chatId && context.state.room(context.botId, chatId)?.kind !== "group") return null;
  try { return await context.readProjects(); } catch { return null; }
}

function applyUpdate(context: Context, update: Update): {
  effects: Effect[];
  followUps: Array<ReturnType<typeof runChatAction>>;
  deliveryOpts: ChatDeliveryOptions | null;
} {
  const effects: Effect[] = [];
  const followUps: Array<ReturnType<typeof runChatAction>> = [];
  let deliveryOpts: ChatDeliveryOptions | null = null;
  const tap = update.callback_query;
  const ask = () => {
    if (!tap?.from || !tap.message?.chat || !tap.data || !context.projects) return;
    const owner = context.store.liveTelegramBindingFor(context.botId, String(tap.from.id));
    const binding = owner && context.state.bindingById(owner.id);
    if (binding) askAboutTap(context.store, context.state, binding, tap.data, String(tap.message.chat.id), String(tap.message.message_id),
      telegramConversationRepos(context.store, binding.approver, context.projects), context.clock(), context.conversation?.evidenceRoot);
  };
  const save = () => {
    effects.length = followUps.length = 0;
    deliveryOpts = null;
    if (!context.state.markUpdateApplied(update.update_id, "seen", context.clock())) return;
    if (update.message !== undefined) { applyMessage(context, update, effects); return; }
    if (update.callback_query !== undefined) {
      const report = { ...context.report };
      deliveryOpts = applyCallback({ ...context, report }, update, effects, followUps);
      context.store.afterCommit("telegram-tap", () => Object.assign(context.report, report));
      return;
    }
    context.report.ignored++;
  };
  if (tap?.data && (isDecideToken(context.store, tap.data) || context.state.proposalAction(tap.data))) {
    context.store.deciding(ask, save, () => {
      effects.length = followUps.length = 0;
      deliveryOpts = null;
      effects.push(async () => { await context.transport("answerCallbackQuery", { callback_query_id: tap.id, text: "The work changed. Try again." }); });
    });
  } else context.store.transact(save);
  return { effects, followUps, deliveryOpts };
}

function applyGroupInbox(context: Context, message: NonNullable<Update["message"]>, effects: Effect[]): boolean {
  const { store, state, botId, transport, clock } = context;
  const chatId = String(message.chat!.id), text = message.text ?? "";
  const reply = (said: string, link?: { label: string; path: string }) => effects.push(async () => {
    const button = tryOriginButton(context.conversation?.phoneOrigin, link);
    await transport("sendMessage", { chat_id: chatId, text: said, link_preview_options: { is_disabled: true }, reply_parameters: { message_id: message.message_id }, ...(button === null ? {} : { reply_markup: { inline_keyboard: [button] } }) });
  });
  if (FLOW_WORDS.test(text.trim())) {
    const binding = store.liveTelegramBindingFor(botId, String(message.from!.id));
    if (binding === null) { context.report.ignored++; return true; }
    if (context.projects === null) { reply("Couldn't check your projects just now. Try again in a moment."); return true; }
    const repos = telegramConversationRepos(store, binding.approver, context.projects);
    reply(connectChannel(store, { app: "telegram", installation: botId, conversation: chatId, binding, text, repos, followsConversation: state.room(botId, chatId) !== null }, clock()));
    return true;
  }
  const trigger = watchedChannel(store, "telegram", botId, chatId);
  const config = trigger === null ? null : triggerConfigOfOrNull(trigger);
  if (trigger === null || config !== "chat") return false;
  if (message.forward_origin !== undefined || message.forward_date !== undefined || message.via_bot !== undefined || message.sender_chat !== undefined) {
    context.report.ignored++;
    return true;
  }
  const sender = message.from as { id: number; username?: string; first_name?: string };
  const who = typeof sender.username === "string" ? `@${sender.username}` : typeof sender.first_name === "string" ? sender.first_name : "someone";
  const root = message.reply_to_message?.message_id ?? message.message_id;
  const taken = takeChannelMessage(store, trigger, { app: "telegram", conversation: chatId, ts: String(message.message_id), thread: String(root), text, who }, clock());
  if (taken.said !== null) reply(taken.said, taken.link);
  return true;
}

function triggerConfigOfOrNull(trigger: NonNullable<ReturnType<typeof watchedChannel>>): string | null {
  return triggerConfigOf(trigger)?.kind ?? null;
}

function applyMessage(context: Context, update: Update, effects: Effect[]): void {
  const { store, state, botId, transport, clock, report } = context;
  const message = update.message as NonNullable<Update["message"]>;
  const chat = message.chat, from = message.from;
  const pair = /^\/pair\s+([0-9a-f]{32})\s*$/.exec(message.text ?? "");
  if (pair === null && chat !== undefined && from !== undefined && (chat.type === "group" || chat.type === "supergroup") && typeof message.text === "string" && applyGroupInbox(context, message, effects)) return;
  if (pair === null && chat !== undefined && from !== undefined) {
    const isGroup = chat.type === "group" || chat.type === "supergroup";
    if ((isGroup || chat.type === "private") && typeof message.text === "string" &&
      message.forward_origin === undefined && message.forward_date === undefined && message.via_bot === undefined && message.sender_chat === undefined && message.caption === undefined) {
      const live = store.liveTelegramBindingFor(botId, String(from.id));
      const chatId = String(chat.id);
      const consumed = applyRoomInbound({
        store, backend: teamBackend(store, botId, clock), projects: context.projects, origin: (() => { try { return context.conversation?.phoneOrigin?.() ?? null; } catch { return null; } })(),
        channel: "telegram", chatId, isGroup, updateKey: String(update.update_id), text: message.text,
        sender: live === null || (!isGroup && live.chatId !== chatId) ? null : { approver: live.approver, generation: live.approverGeneration, binding: live.id },
        now: clock(), report, requireSlash: true, words: { noun: "group", pairFirst: PAIR_FIRST },
        say: (text, link) => effects.push(async () => {
          const button = tryOriginButton(context.conversation?.phoneOrigin, link);
          await transport("sendMessage", { chat_id: chatId, text, link_preview_options: { is_disabled: true }, reply_parameters: { message_id: message.message_id }, ...(button === null ? {} : { reply_markup: { inline_keyboard: [button] } }) });
        }),
      });
      if (consumed) return;
    }
    const yesSeat = message.reply_to_message === undefined && chat.type === "private" && typeof message.text === "string" && typedYes(message.text) &&
      context.conversation !== undefined && context.readProjects !== undefined ? store.liveTelegramBindingFor(botId, String(from.id)) : null;
    const answersStartCard = yesSeat !== null && String(chat.id) === yesSeat.chatId &&
      typedStartCard(store, { binding: yesSeat.id, chatId: yesSeat.chatId, approver: yesSeat.approver }, { id: String(message.message_id), replyTo: null }) !== null;
    if (message.reply_to_message === undefined && !answersStartCard && applyPhoneRead(context, update, effects)) return;
    const binding = store.liveTelegramBindingFor(botId, String(from.id));
    const questionPrompt = binding !== null && message.reply_to_message !== undefined && String(chat.id) === binding.chatId
      ? state.questionPrompt(binding.chatId, String(message.reply_to_message.message_id), clock()) : null;
    if (binding !== null && questionPrompt !== null) {
      const said = applyTelegramQuestionReply(store, binding, questionPrompt, message.text ?? "", clock());
      if (said !== null) effects.push(async () => { await transport("sendMessage", { chat_id: binding.chatId, text: said, link_preview_options: { is_disabled: true }, reply_parameters: { message_id: message.message_id } }); });
      return;
    }
    const flowPrompt = binding !== null && message.reply_to_message !== undefined && String(chat.id) === binding.chatId
      ? state.flowPrompt(binding.chatId, String(message.reply_to_message.message_id), clock()) : null;
    if (binding !== null && flowPrompt !== null) {
      const repos = context.projects === null ? null : telegramConversationRepos(store, binding.approver, context.projects);
      for (const effect of applyFlowReply(store, binding, flowPrompt, message.text ?? "", repos, clock())) {
        if (effect.kind === "say") effects.push(async () => { await transport("sendMessage", { chat_id: binding.chatId, text: effect.text, link_preview_options: { is_disabled: true }, reply_parameters: { message_id: message.message_id } }); });
        else effects.push(async () => {
          const sent = await deliverTelegramPart(transport, binding.chatId, effect.text, effect.keyboard);
          if (sent.ok && sent.messageId !== null) state.placeFlowActions(effect.tokens, sent.messageId);
        });
      }
      return;
    }
    const decidePrompt = binding !== null && chat.type === "private" && String(chat.id) === binding.chatId && typeof message.text === "string" && message.text.trim() !== "" && !message.text.startsWith("/")
      ? openPromptFor(store, { channel: "telegram", binding: binding.id, chat: binding.chatId }, clock()) : null;
    if (binding !== null && decidePrompt !== null && answersPrompt(decidePrompt, message.reply_to_message === undefined ? null : String(message.reply_to_message.message_id))) {
      const repos = context.projects === null ? [] : telegramConversationRepos(store, binding.approver, context.projects);
      const answer = applyDecideFeedback(store, decideSeat(binding), decidePrompt, message.text ?? "", repos, context.conversation?.evidenceRoot, clock());
      effects.push(async () => {
        const button = tryOriginButton(context.conversation?.phoneOrigin, answer.link);
        await transport("sendMessage", { chat_id: binding.chatId, text: answer.said, link_preview_options: { is_disabled: true }, reply_parameters: { message_id: message.message_id }, ...(button === null ? {} : { reply_markup: { inline_keyboard: [button] } }) });
      });
      return;
    }
    const repliedDecision = binding !== null && message.reply_to_message !== undefined
      ? state.decisionForMessage(binding.id, binding.chatId, String(message.reply_to_message.message_id)) : null;
    if (repliedDecision === null && context.conversation !== undefined && context.readProjects !== undefined) {
      applyConversation(context, update, effects);
      return;
    }
    applyNote(context, update, effects);
    return;
  }
  if (pair === null || chat === undefined || chat.type !== "private" || from === undefined) { report.ignored++; return; }
  const consumed = store.consumeTelegramPairing({ codeHash: hashPairingCode(pair[1] as string), botId, chatId: String(chat.id), userId: String(from.id), updateId: update.update_id }, clock());
  if (!consumed.ok) { report.ignored++; return; }
  report.paired++;
  const chatId = String(chat.id), approver = consumed.binding.approver;
  effects.push(async () => {
    await transport("sendMessage", { chat_id: chatId, text: `paired: this chat now answers as ${approver}\n\nSend /status to check recent work, /task <id> for one task, or /help for your options.`, link_preview_options: { is_disabled: true } });
    await nameTelegramBot(transport, "pairing");
  });
}

function applyConversation(context: Context, update: Update, effects: Effect[]): void {
  const { store, state, botId, transport, clock, report } = context;
  const message = update.message as NonNullable<Update["message"]>;
  const chat = message.chat, from = message.from;
  const binding = from === undefined ? null : store.liveTelegramBindingFor(botId, String(from.id));
  if (binding === null || store.accountOf(binding.approver)?.role !== "approver" || chat === undefined || chat.type !== "private" || String(chat.id) !== binding.chatId || from === undefined ||
    message.text === undefined || message.forward_origin !== undefined || message.forward_date !== undefined || message.via_bot !== undefined || message.sender_chat !== undefined || message.caption !== undefined) {
    report.ignored++; return;
  }
  const say = (text: string): void => {
    effects.push(async () => { await transport("sendMessage", { chat_id: binding.chatId, text, reply_parameters: { message_id: message.message_id }, link_preview_options: { is_disabled: true } }); });
  };
  const text = message.text.trim();
  if (text === "" || text.startsWith("/")) { report.ignored++; return; }
  if (text.length > LEAD_MESSAGE_MAX_CHARS) { say(tooLongText(text.length)); report.chatRefused = (report.chatRefused ?? 0) + 1; return; }
  let context_: string | null = null, taskId: string | null = null, sourceRun: number | null = null;
  const replyTo = message.reply_to_message === undefined ? null : String(message.reply_to_message.message_id);
  if (replyTo !== null) {
    const bindings = state.messageBindings(binding, replyTo).filter(one => one.taskId !== null);
    const tasks = [...new Set(bindings.map(one => one.taskId as string))];
    if (tasks.length > 1) { say(whichTaskText(tasks.map(id => store.getTask(id)?.title ?? id))); report.chatRefused = (report.chatRefused ?? 0) + 1; return; }
    if (tasks.length === 1) {
      taskId = tasks[0] as string;
      sourceRun = bindings.find(one => one.run !== null)?.run ?? null;
      context_ = replyContextFor(taskId, sourceRun, bindings.find(one => one.image !== undefined)?.image);
    }
  }
  if (taskId === null) {
    const focused = store.chatFocus("telegram", binding.id);
    if (focused !== null) { taskId = focused; context_ = focusContextFor(focused); }
  }
  if (state.messagesWaiting(binding.id) >= TELEGRAM_MAX_WAITING) {
    say(`${TELEGRAM_MAX_WAITING} messages are already waiting for the lead. Wait for a reply, then send this again.`);
    report.ignored++; return;
  }
  store.transact(() => {
    const typed = typedYes(text) ? typedStartCard(store, { binding: binding.id, chatId: binding.chatId, approver: binding.approver }, { id: String(message.message_id), replyTo }) : null;
    state.enqueueMessage({ binding, updateId: update.update_id, messageId: String(message.message_id), replyTo, request: telegramRequestId(botId, binding.id, update.update_id), text, context: context_, taskId, sourceRun }, clock());
    if (typed !== null) recordTypedStart(store, `m${update.update_id}`, typed, clock());
  });
  report.chatQueued = (report.chatQueued ?? 0) + 1;
  const gapMs = context.conversation?.liveTiming?.ackGapMs;
  effects.push(async () => {
    void telegramAck({
      store, botId, transport, clock, chatId: binding.chatId, messageId: String(message.message_id), on: true, ...(gapMs === undefined ? {} : { gapMs }),
      paired: () => { const live = store.liveTelegramBindingById(binding.id); return live !== null && live.approverGeneration === binding.approverGeneration && store.accountOf(live.approver)?.role === "approver"; },
    });
  });
}

function pickKeyboard(store: Store, choices: readonly PhoneTaskChoice[], focused: boolean): InlineButton[][] {
  const rows: InlineButton[][] = [];
  for (const one of choices) {
    const ref = store.lookupRef(one.id);
    if (ref !== null) rows.push([telegramButton(`${one.title} · ${one.label}`.slice(0, 60), `pick:${ref.id}`)]);
  }
  if (focused) rows.push([telegramButton("Back to the lead", "pick:lead")]);
  return rows;
}

function focusedTitle(store: Store, binding: TelegramBinding): { id: string; title: string } | null {
  const id = store.chatFocus("telegram", binding.id);
  return id === null ? null : { id, title: phoneText(store.getTask(id)?.title ?? id, 64) };
}

function applyPhoneRead(context: Context, update: Update, effects: Effect[]): boolean {
  const { store, state, botId, transport, clock, report } = context;
  const message = update.message!;
  const command = phoneCommand(message.text ?? "");
  if (command === null) return false;
  const binding = message.from === undefined ? null : store.liveTelegramBindingFor(botId, String(message.from.id));
  if (binding === null || store.accountOf(binding.approver)?.role !== "approver" || message.chat?.type !== "private" || String(message.chat.id) !== binding.chatId ||
    message.from === undefined || message.forward_origin !== undefined || message.forward_date !== undefined || message.via_bot !== undefined || message.sender_chat !== undefined || message.caption !== undefined) {
    report.ignored++; return true;
  }
  effects.push(async () => {
    const stillPaired = (): boolean => {
      const live = store.liveTelegramBindingById(binding.id);
      return live !== null && live.approverGeneration === binding.approverGeneration && store.accountOf(live.approver)?.role === "approver";
    };
    if (!stillPaired()) return;
    let response = PHONE_HELP, button: InlineButton[] | null = null, keyboard: InlineButton[][] | null = null, shown: { task: string; run: number | null } | null = null;
    if (command.kind === "lead") { store.setChatFocus("telegram", binding.id, null, clock()); response = PHONE_BACK_TO_LEAD; }
    else if (command.kind !== "help") {
      try {
        const registry = await context.readProjects?.() ?? [];
        if (!stillPaired()) return;
        const repos = telegramConversationRepos(store, binding.approver, registry);
        const focused = focusedTitle(store, binding);
        if (command.kind === "status") response = phoneStatus(store, repos, clock(), focused?.title ?? null, context.conversation?.evidenceRoot);
        else if (command.kind === "tasks") {
          const choices = phoneTaskChoices(store, repos, clock(), null, 8, context.conversation?.evidenceRoot);
          response = choices.length === 0 ? phoneTaskListText([], null) : `${focused === null ? "" : `Talking about: ${focused.title}\n\n`}Pick a task to talk about:`;
          if (choices.length > 0) keyboard = pickKeyboard(store, choices, focused !== null);
        } else {
          const pick = resolvePhoneTask(store, repos, clock(), command.id);
          if (pick.kind === "many") { response = "Several tasks match. Pick one:"; keyboard = pickKeyboard(store, pick.choices, false); }
          else if (pick.kind === "none") response = PHONE_NO_MATCH;
          else {
            store.setChatFocus("telegram", binding.id, pick.id, clock());
            const view = phoneTaskView(store, repos, pick.view, clock(), context.conversation?.evidenceRoot);
            shown = { task: pick.view, run: view.run };
            button = tryOriginButton(context.conversation?.phoneOrigin, view.link);
            response = phoneFocusText(button === null && view.link !== null ? `${view.text}\n\n${PHONE_CONSOLE_FOOTER}` : view.text);
          }
        }
      } catch {
        response = "I couldn't read the current project status. No tasks were changed. Try /status again; if it persists, check Toolroll on the computer.";
        report.problems.push("phone status could not read the current project records");
      }
    }
    if (!stillPaired()) return;
    if (response.length > PART_CAP) {
      response = "This status is too large for one phone message. Open the console for the full view, or send /task <id> for one task.";
      report.problems.push("phone status exceeded its message bound");
    }
    const sent = await transport("sendMessage", {
      chat_id: binding.chatId, text: response, reply_parameters: { message_id: message.message_id }, link_preview_options: { is_disabled: true },
      ...(keyboard !== null ? { reply_markup: { inline_keyboard: keyboard } } : button === null ? {} : { reply_markup: { inline_keyboard: [button] } }),
    });
    if (sent.ok) report.statusReplies = (report.statusReplies ?? 0) + 1;
    else report.problems.push(`phone status reply failed for update ${update.update_id}; send a new command to retry`);
    const sentId = sent.ok ? (sent.result as { message_id?: unknown } | undefined)?.message_id : undefined;
    if (shown !== null && typeof sentId === "number" && Number.isSafeInteger(sentId) && sentId > 0) {
      try { state.recordTaskMessage(binding, String(sentId), shown.task, shown.run, clock()); } catch { /* */ }
    }
  });
  return true;
}

function applyNote(context: Context, update: Update, effects: Effect[]): void {
  const { store, state, botId, transport, clock, report } = context;
  const message = update.message as NonNullable<Update["message"]>;
  const chat = message.chat, from = message.from;
  const binding = from === undefined ? null : store.liveTelegramBindingFor(botId, String(from.id));
  const say = (text: string): void => {
    effects.push(async () => { await transport("sendMessage", { chat_id: String(chat?.id ?? ""), text, reply_parameters: { message_id: message.message_id }, link_preview_options: { is_disabled: true } }); });
  };
  if (binding === null || chat === undefined || chat.type !== "private" || from === undefined || String(chat.id) !== binding.chatId ||
    message.reply_to_message === undefined || message.text === undefined || message.forward_origin !== undefined || message.forward_date !== undefined ||
    message.via_bot !== undefined || message.sender_chat !== undefined || message.caption !== undefined) {
    report.ignored++; return;
  }
  const decisionId = state.decisionForMessage(binding.id, binding.chatId, String(message.reply_to_message.message_id));
  const decision = decisionId === null ? null : store.getDecision(decisionId);
  if (decision === null) { report.ignored++; return; }
  if (decision.state === "answered") {
    say(`${decision.supersededReason !== null ? closedQuestionWords(decision.supersededReason) : `already answered: ${decision.choice ?? "?"}`} — this note did not travel`);
    report.ignored++; return;
  }
  const valid = validateNote(message.text);
  if (!valid.ok) { say(`that note cannot travel: ${valid.problem}`); report.ignored++; return; }
  if (!store.saveNoteDraft({ binding: binding.id, decision: decision.id, updateId: update.update_id, messageId: String(message.message_id), replyTo: String(message.reply_to_message.message_id), note: valid.note }, clock())) {
    report.ignored++; return;
  }
  state.consumeChallenges(decision.id, clock());
  report.noted = (report.noted ?? 0) + 1;
  say([`noted for ${taskOf(store, decision)}:`, ...valid.note.split("\n").map((line: string) => `| ${line}`), "", "Tap an option on the decision to answer WITH this note. It expires in 10 minutes; a new reply replaces it."].join("\n"));
}

function applyCallback(
  context: Context, update: Update, effects: Effect[], followUps: Array<ReturnType<typeof runChatAction>>,
): ChatDeliveryOptions | null {
  const { store, state, botId, transport, clock, report, owner } = context;
  const callback = update.callback_query as NonNullable<Update["callback_query"]>;
  const from = callback.from, message = callback.message, token = callback.data ?? "";
  const ack = (text?: string): void => { effects.push(async () => { await transport("answerCallbackQuery", { callback_query_id: callback.id, ...(text === undefined ? {} : { text }) }); }); };
  const editText = (text: string, keyboard?: InlineButton[][], entities?: TelegramEntity[]): void => {
    if (message?.chat === undefined) return;
    const chatId = String(message.chat.id), messageId = message.message_id;
    effects.push(async () => {
      await transport("editMessageText", {
        chat_id: chatId, message_id: messageId, text, ...(entities === undefined || entities.length === 0 ? {} : { entities }),
        link_preview_options: { is_disabled: true }, ...(keyboard === undefined ? {} : { reply_markup: { inline_keyboard: keyboard } }),
      });
    });
  };
  const binding = from === undefined ? null : store.liveTelegramBindingFor(botId, String(from.id));
  const tapChat = message?.chat === undefined ? null : String(message.chat.id);
  const followedGroup = tapChat !== null && binding !== null && tapChat !== binding.chatId && state.room(botId, tapChat)?.kind === "group";
  if (isDecideToken(store, token) && (binding === null || tapChat === null || tapChat !== binding.chatId)) {
    report.ignored++;
    ack(binding === null ? "These buttons work only for the person they were sent to. Nothing was done." : "These buttons work only in your own chat with the bot. Nothing was done.");
    return null;
  }
  if (binding === null || from === undefined || message === undefined || message.chat === undefined || (tapChat !== binding.chatId && !followedGroup)) {
    report.ignored++; return null;
  }
  const data = readTelegramButtonData(callback.data);
  if (!data.ok) { report.ignored++; ack(`That button couldn't be read (${data.issues.map(issue => issue.line).join("; ")}). Nothing was done.`.slice(0, 190)); return null; }
  const pick = pickOf(token);
  if (pick !== null) {
    if (tapChat !== binding.chatId) { report.ignored++; return null; }
    if (pick.ref === null) {
      store.setChatFocus("telegram", binding.id, null, clock());
      state.recordTaskMessage(binding, String(message.message_id), null, null, clock());
      ack("Back to the lead"); editText(PHONE_BACK_TO_LEAD); return null;
    }
    const taskId = store.externalIdFor(pick.ref);
    const repos = context.projects === null ? null : telegramConversationRepos(store, binding.approver, context.projects);
    if (taskId === null || repos === null || !taskInCeiling(store, taskId, repos)) { ack("That task isn't available here now."); return null; }
    const root = store.taskFamilyOf(taskId, repos, false)?.root ?? null;
    const id = root?.id ?? taskId, title = phoneText(root?.title ?? store.getTask(taskId)?.title ?? taskId, 64);
    store.setChatFocus("telegram", binding.id, id, clock());
    ack(`Talking about: ${title}`.slice(0, 190));
    const current = store.taskFamilyOf(taskId, repos, false)?.current.id ?? id;
    const view = phoneTaskView(store, repos, current, clock(), context.conversation?.evidenceRoot);
    state.recordTaskMessage(binding, String(message.message_id), current, view.run, clock());
    editText(phoneFocusText(view.text), [[telegramButton("Back to the lead", "pick:lead")]]);
    return null;
  }
  const askTap = askOf(token);
  if (askTap !== null) {
    if (tapChat !== binding.chatId || context.conversation === undefined) { report.ignored++; return null; }
    const found = store.getLeadTurn(askTap.turn)?.approver === binding.approver ? store.leadAskState(askTap.turn, clock()) : { state: "expired" as const };
    if (found.state !== "open") {
      const line = found.state === "answered" ? "That question was already answered." : "That question expired. Send your answer as a message.";
      ack(line); editText(`${message.text ?? ""}\n\n${line}`.trim().slice(0, 4000)); return null;
    }
    if (state.messageWaitingOn(binding.id, String(message.message_id))) { ack("Your answer is on its way."); return null; }
    if (askTap.option === "x") { ack("Type your answer as a message."); return null; }
    const option = found.ask.options[askTap.option];
    if (option === undefined) { ack("That option is no longer there."); return null; }
    const focused = store.chatFocus("telegram", binding.id);
    if (state.messagesWaiting(binding.id) >= TELEGRAM_MAX_WAITING) { ack(`${TELEGRAM_MAX_WAITING} messages are already waiting. Wait for a reply.`); return null; }
    state.enqueueMessage({
      binding, updateId: update.update_id, messageId: String(message.message_id), replyTo: null,
      request: telegramRequestId(botId, binding.id, update.update_id), text: option,
      context: focused === null ? null : focusContextFor(focused), taskId: focused, sourceRun: null,
    }, clock());
    report.chatQueued = (report.chatQueued ?? 0) + 1;
    ack(`Sent: ${option}`.slice(0, 190));
    editText(`${message.text ?? found.ask.question}\n\nYou chose: ${option}`.slice(0, 4000));
    return null;
  }
  const isFlowConfirm = flowConfirmOf(store, token) !== null;
  const isProposal = state.proposalAction(token) !== null && context.conversation !== undefined;
  if (
    isDecideToken(store, token) || isFlowConfirm || state.flowAction(token) !== null ||
    state.flowChoice(token) !== null || state.questionAction(token) !== null || isProposal
  ) {
    const repos = context.projects === null ? null : telegramConversationRepos(store, binding.approver, context.projects);
    const deliveryOpts: ChatDeliveryOptions = {
      state, store, owner, label: "Telegram", clock, current: () => true, maxProposal: 4000,
      identity: { installation: botId, app: "telegram", bot: botId, workspace: "" },
      evidenceRoot: context.conversation?.evidenceRoot ?? "",
      origin: context.conversation?.phoneOrigin ?? (() => null),
      ...(context.conversation?.merge === undefined ? {} : { merge: context.conversation.merge }),
      readProjects: context.readProjects ?? (async () => []), member: async () => true,
      confirmFlowApprove: true, allowUnpartedActions: true, requireLease: false, shownText: message.text ?? "",
      uploadTermsFile: async (target, file) =>
        (await transport("sendDocument", { chat_id: target.channel, caption: "Every term of this release, read again just now" }, undefined, termsUpload(file))).ok === true,
      onActionOutcome: outcome => {
        if (outcome.confirmed) report.chatConfirmed = (report.chatConfirmed ?? 0) + 1;
        if (outcome.ignored) report.ignored++;
      },
      onActionEffect: (effect: ChatActionEffect) => {
        if (effect.kind === "ack") ack(effect.text);
        else if (effect.kind === "edit") editText(effect.text, effect.keyboard, effect.listed ? keptEntities(message.entities, effect.text.length) : undefined);
        else if (effect.kind === "flow-edit") editText(effect.text, decideKeyboard(context.conversation?.phoneOrigin, effect.keyboard ?? []));
        else if (effect.kind === "flow-prompt") effects.push(async () => {
          const answer = await transport("sendMessage", { chat_id: binding.chatId, text: effect.text, link_preview_options: { is_disabled: true }, reply_parameters: { message_id: message.message_id }, reply_markup: { force_reply: true, input_field_placeholder: effect.placeholder } });
          const id = (answer.result as { message_id?: number } | undefined)?.message_id;
          if (answer.ok && Number.isSafeInteger(id)) state.recordFlowPrompt({ ...effect.prompt, messageId: String(id) }, clock());
        });
        else if (effect.kind === "question-prompt") effects.push(async () => {
          const answer = await transport("sendMessage", { chat_id: binding.chatId, text: effect.text, link_preview_options: { is_disabled: true }, reply_parameters: { message_id: message.message_id }, reply_markup: { force_reply: true, input_field_placeholder: effect.placeholder } });
          const id = (answer.result as { message_id?: number } | undefined)?.message_id;
          if (answer.ok && Number.isSafeInteger(id)) state.recordQuestionPrompt({ chatId: binding.chatId, messageId: String(id), binding: binding.id, question: effect.question }, clock());
        });
        else if (effect.kind === "decide-prompt") effects.push(async () => {
          const answer = await transport("sendMessage", { chat_id: binding.chatId, text: effect.text, link_preview_options: { is_disabled: true }, reply_parameters: { message_id: message.message_id }, reply_markup: { force_reply: true, input_field_placeholder: "What should change?" } });
          const id = (answer.result as { message_id?: number } | undefined)?.message_id;
          if (answer.ok && Number.isSafeInteger(id)) placeDecidePrompt(store, effect.id, String(id));
        });
      },
    };
    const event: ChatEvent = {
      id: String(update.update_id), installation: botId, binding: binding.id, kind: "action",
      channel: tapChat!, member: binding.userId, ts: String(message.message_id), thread: "",
      payload: JSON.stringify({ v: 1, token }), created: clock().toISOString(), session: null, state: "queued", next_at: null,
    };
    const chatBinding = state.bindingById(binding.id)!;
    followUps.push(runChatAction(deliveryOpts, event, chatBinding, repos));
    return deliveryOpts;
  }
  const action = state.decisionAction(token);
  if (action === null || action.binding !== binding.id || action.chatId !== binding.chatId || (action.messageId !== null && action.messageId !== String(message.message_id))) {
    ack("that button is stale — toolroll decide shows what still waits"); report.ignored++; return null;
  }
  const decision = store.getDecision(action.decision);
  if (decision === null) { ack("that decision no longer exists"); return null; }
  if (decision.state === "answered") {
    state.consumeDecisionAction(token, clock());
    ack(decision.supersededReason !== null ? closedQuestionWords(decision.supersededReason) : `already answered: ${decision.choice ?? "?"}`);
    editText(answeredText(store, decision), []); return null;
  }
  if (action.phase === "choose") {
    const option = decision.options.find(one => one.id === action.optionId);
    if (option === undefined) { ack("that option no longer exists"); return null; }
    if (expiredDraftGuard(state, binding, decision.id, clock())) { ack("your note expired — tap again to answer without it, or reply with a fresh note first"); return null; }
    if (!state.consumeDecisionAction(token, clock())) { ack("that button was already used"); return null; }
    if (!option.reversible) {
      const confirm = randomBytes(16).toString("hex"), cancel = randomBytes(16).toString("hex"), placedOn = String(message.message_id);
      const draft = state.liveNoteDraft(binding.id, decision.id, clock()), digest = draft === null ? undefined : noteDigestOf(draft.note);
      if (draft !== null) state.setNoteDraftState(draft.id, ["pending", "armed"], "armed");
      state.createDecisionAction({ token: confirm, binding: binding.id, decision: decision.id, optionId: option.id, phase: "confirm", chatId: binding.chatId, messageId: placedOn, ttlMs: CONFIRM_TTL_MS, ...(digest === undefined ? {} : { noteDigest: digest }) }, clock());
      state.createDecisionAction({ token: cancel, binding: binding.id, decision: decision.id, optionId: option.id, phase: "cancel", chatId: binding.chatId, messageId: placedOn, ttlMs: CONFIRM_TTL_MS }, clock());
      ack("irreversible — confirm it");
      editText(armedDecisionText(option, draft?.note ?? null), [[telegramButton(`⚠ Yes, ${option.label}`, confirm)], [telegramButton("Cancel", cancel)]]);
      return null;
    }
    answerDecision(context, decision, option.id, binding, ack, editText);
    return null;
  }
  if (action.phase === "confirm") {
    if (!state.consumeDecisionAction(token, clock())) { ack("that confirmation expired — start again from the option"); return null; }
    const option = decision.options.find(one => one.id === action.optionId);
    if (option === undefined) { ack("that option no longer exists"); return null; }
    const current = state.liveNoteDraft(binding.id, decision.id, clock()), currentDigest = current === null ? null : noteDigestOf(current.note);
    if ((action.noteDigest ?? null) !== currentDigest) { state.consumeChallenges(decision.id, clock()); ack("the note changed since this confirmation — read it again and re-arm"); return null; }
    answerDecision(context, decision, option.id, binding, ack, editText);
    return null;
  }
  state.consumeDecisionAction(token, clock());
  state.consumeChallenges(decision.id, clock());
  const draft = state.liveNoteDraft(binding.id, decision.id, clock());
  if (draft !== null) state.setNoteDraftState(draft.id, ["pending", "armed"], "discarded");
  const fresh = decision.options.map(option => ({ option, token: randomBytes(16).toString("hex") }));
  for (const { option, token: choose } of fresh) {
    state.createDecisionAction({ token: choose, binding: binding.id, decision: decision.id, optionId: option.id, phase: "choose", chatId: binding.chatId, messageId: String(message.message_id) }, clock());
  }
  ack("cancelled");
  const ask = decisionAsk(decision);
  editText(ask.length <= PART_CAP ? ask : `Decide: ${decision.question}`, fresh.map(({ option, token: choose }) => [telegramButton(`${option.label}${option.id === decision.recommendation ? " ✓" : ""}${option.reversible ? "" : " ⚠"}`, choose)]));
  return null;
}

function answerDecision(
  context: Context, decision: Decision, choice: string, binding: TelegramBinding,
  ack: (text?: string) => void, editText: (text: string, keyboard?: InlineButton[][]) => void,
): void {
  const { store, state, clock, report } = context;
  const draft = state.liveNoteDraft(binding.id, decision.id, clock());
  const answered = store.answerDecisionLocked({ id: decision.id, choice, by: binding.approver, via: "telegram", ...(draft === null ? {} : { note: draft.note }) }, clock());
  if (answered.ok) {
    if (draft !== null) state.setNoteDraftState(draft.id, ["pending", "armed"], "consumed");
    report.answered++;
    ack(`✓ ${choice}${draft === null ? "" : " — with your note"}`);
    editText(answeredText(store, answered.decision));
    return;
  }
  if (answered.reason === "already-answered" || answered.reason === "closed") {
    if (draft !== null) state.setNoteDraftState(draft.id, ["pending", "armed"], "discarded");
    const settled = store.getDecision(decision.id);
    ack(`${settled?.supersededReason != null ? closedQuestionWords(settled.supersededReason) : `already answered: ${settled?.choice ?? "?"}`}${draft === null ? "" : " — your note did NOT travel"}`);
    if (settled !== null) editText(answeredText(store, settled), []);
    return;
  }
  ack(`could not answer: ${answered.reason}`);
}
