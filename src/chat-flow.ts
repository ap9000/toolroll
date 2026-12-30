/**
 * Flow decisions in Slack, Discord and Teams (v88): the Approve / Edit /
 * Send back that Telegram has (telegram-flow.ts), on the notice itself.
 *
 * - The notice carries the draft (split over as many parts as it needs, so
 *   what is approved is what was read) and the buttons on its last part.
 * - Approve decides through the same door as the console (decideFlowCard),
 *   as the paired person, for exactly the visit the notice was about, then
 *   repaints the notice with what happened and no buttons.
 * - Edit and Send back open a prompt: the person's next message in their
 *   chat with Toolroll is the new draft (which comes back with fresh
 *   buttons) or the note. "cancel" leaves it, and a prompt lapses after
 *   30 minutes. Chat apps can't all name the message a reply answers, so
 *   the prompt says plainly what the next message does.
 *
 * Every button is one opaque token for one visit of one card, on the part it
 * rides: a tap on any other message, from anyone but the paired person, or
 * for a card that moved on, changes nothing.
 *
 * A "Send to me" visit (flow-send.ts) is one notice with its links; a "Person
 * chooses" visit is the same with the zone's own options as buttons. Instead
 * of a tap, a reply in the notice's thread is the note for where replies go;
 * the first other message in their chat is asked about once ("Use this as
 * your note?"), and everything else goes to the lead as usual. Choices are
 * made through chooseFlowCard, by that person alone, for exactly that visit,
 * and spend that visit's buttons in every chat app.
 */
import { randomBytes } from "node:crypto";
import { cardContent } from "./chat-card-part.js";
import type { ChatProvider } from "./contracts/chat-tables.js";
import { telegramButton, type TelegramCallbackButton } from "./contracts/telegram-callback.js";
import { LIMITS } from "./decision.js";
import { wholeDraft } from "./flow-draft.js";
import { decideFlowCard, draftFor, flowCardHref, flowDefinitionOf } from "./flow-engine.js";
import { chooseFlowCard, flowChoiceAt, flowPersonOf, flowSendPaths, flowSendTail, FLOW_CHOOSE_KEY, FLOW_SEND_KEY, readFlowSend, type FlowChoiceVisit, type FlowSendContent } from "./flow-send.js";
import { cleanFlowMessage, fitFlowMessage } from "./flow-items.js";
import { renderReply } from "./reply-shape.js";
import { deciderOf, FLOW_END, replyTarget, type FlowStage } from "./flows.js";
import { LEAD_MESSAGE_MAX_CHARS } from "./lead.js";
import { verifyApproverStanding } from "./principal.js";
import { chatHash, partContent, type ChatBinding, type ChatContent, type ChatEvent, type ChatState } from "./chat-delivery-state.js";
import { readHeldWords } from "./contracts/chat-content.js";
import { CONFIRM_TTL_MS, type FlowCardRow, type FlowRow, type Store, type TelegramBinding, type TelegramFlowAction, type TelegramFlowChoice, type TelegramFlowPrompt } from "./store.js";
import { phoneLinkButton, type InlineButton } from "./telegram-api.js";
import { phoneCommand } from "./telegram-status.js";

/** A flow decision's notice: one per visit, and again (`:ask:<ms>`) when the owner asks the lead to approve it. */
export const FLOW_DECIDE_KEY = /^flow-decide:([1-9][0-9]{0,14}):([1-9][0-9]{0,9})(?::ask:[0-9]{1,15})?$/;

type Waiting = { card: FlowCardRow; flow: FlowRow; stage: FlowStage; draft: FlowStage | null };

/** The card, if it is still at that visit, waiting at a decision. */
export function flowDecisionAt(store: Store, cardId: number, entry: number): Waiting | null {
  const card = store.getFlowCard(cardId);
  const flow = card === null ? null : store.getFlow(card.flow);
  const definition = flow === null ? null : flowDefinitionOf(flow);
  if (card === null || flow === null || definition === null || card.state !== "active" || card.entry !== entry) return null;
  const stage = definition.stages.find(one => one.id === card.stage);
  if (stage === undefined || stage.kind !== "approval") return null;
  return { card, flow, stage, draft: draftFor(definition, stage) };
}

export type ChatFlowAction = "approve" | "edit" | "send-back";
const CHAT_FLOW_LABELS: Record<ChatFlowAction, string> = { approve: "Approve", edit: "Edit", "send-back": "Send back" };
const PART_CHARS = 2800;
const PROMPT_MS = 30 * 60_000;
const DRAFT_LIMIT = 4000;

/** Words kept as written, line breaks and all; only control characters go. */
export function chatFlowText(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").replace(/\n{3,}/g, "\n\n").trim();
}

/** Split on line breaks where it can, so a draft reads as written. */
function pieces(text: string): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > PART_CHARS) {
    const cut = rest.lastIndexOf("\n", PART_CHARS);
    let at = cut > PART_CHARS / 2 ? cut : PART_CHARS;
    if (/[\uD800-\uDBFF]/.test(rest[at - 1]!)) at -= 1;
    out.push(rest.slice(0, at).trimEnd());
    rest = rest.slice(at).trimStart();
  }
  out.push(rest);
  return out;
}

/** The buttons a visit gets: Approve always, Edit when there is a draft, Send back when the zone sends back somewhere. */
function actionsFor(waiting: NonNullable<ReturnType<typeof flowDecisionAt>>): ChatFlowAction[] {
  return ["approve",
    ...(waiting.draft !== null && waiting.card.outputs[waiting.draft.id] !== undefined ? ["edit" as const] : []),
    ...(waiting.stage.onFail !== null ? ["send-back" as const] : [])];
}

function decisionParts(text: string, visit: { card: number; entry: number; actions: ChatFlowAction[] }, link: { label: string; path: string } | null): ChatContent[] {
  const all = pieces(chatFlowText(text));
  return all.map((piece, index): ChatContent => index < all.length - 1 ? { text: piece } : { text: piece, flow: visit, ...(link === null ? {} : { link }) });
}

/** A sent visit's links as a part's buttons: the first as its link, the rest beside it. */
function sendLinks(paths: { label: string; path: string }[]): Pick<ChatContent, "link" | "also"> {
  return { ...(paths[0] === undefined ? {} : { link: paths[0] }), ...(paths.length > 1 ? { also: paths.slice(1) } : {}) };
}

/** The most an item list's part carries here, as the app renders it — a Slack section (2,800), Discord's plain message
 * content (2,000), a Teams message as long as Telegram's — less room for the line a tap adds under it. */
const ITEMS_LIMIT: Record<ChatApp, number> = { slack: PART_CHARS - 300, discord: 2000 - 300, teams: 4096 - 300, telegram: 4096 - 300 };
type ChatApp = ChatProvider;

/** After research (flow-items.ts): the message with each item numbered under the summary, its words cleaned as every
 * other flow message's are, in as few parts as the app's limit allows (one, unless head, links and tail alone overflow). */
function itemsText(content: FlowSendContent, subject: string, app: ChatApp | undefined): string[] | null {
  if (app === undefined || content.items === undefined || content.items.length === 0) return null;
  const message = cleanFlowMessage({ head: subject, summary: content.summary, items: content.items, tail: flowSendTail(content) }, chatFlowText);
  return fitFlowMessage(message, ITEMS_LIMIT[app], shaped => renderReply(shaped, app).length);
}

/** A "Send to me" notice as chat parts: what was done, then its links; null when it isn't one. */
export function flowSendParts(store: Store, notification: { dedupeKey: string; subject: string; body: string }, app?: ChatApp): ChatContent[] | null {
  const visit = FLOW_SEND_KEY.exec(notification.dedupeKey);
  const kept = visit === null ? null : store.flowSend(Number(visit[1]), Number(visit[2]));
  const content = kept === null ? null : readFlowSend(kept.contentJson);
  if (content === null) return null;
  const card = content.card === undefined ? [] : [cardContent(content.card)];
  const voiced = itemsText(content, notification.subject, app);
  if (voiced !== null) return [...voiced.map((text, index): ChatContent => index < voiced.length - 1 ? { text, voice: true } : { text, voice: true, ...sendLinks(flowSendPaths(content)) }), ...card];
  const all = pieces(chatFlowText(`${notification.subject}\n\n${notification.body}`));
  return [...all.map((piece, index): ChatContent => index < all.length - 1 ? { text: piece } : { text: piece, ...sendLinks(flowSendPaths(content)) }), ...card];
}

/**
 * A "flow-decision" notice as chat parts, or null when it isn't one (or the
 * card has already moved on, and there is nothing left to decide).
 */
export function flowDecisionParts(store: Store, notification: { dedupeKey: string; subject: string; body: string; link: string | null }, app?: ChatApp): ChatContent[] | null {
  const choose = FLOW_CHOOSE_KEY.exec(notification.dedupeKey);
  if (choose !== null) {
    const visit = flowChoiceAt(store, Number(choose[1]), Number(choose[2]));
    const kept = visit === null ? null : store.flowSend(visit.card.id, visit.card.entry);
    const content = kept === null ? null : readFlowSend(kept.contentJson);
    if (visit === null || content === null) return null;
    const options = (content.options ?? []).filter(one => visit.stage.options?.[one.choice]?.label === one.label);
    const voiced = itemsText(content, notification.subject, app);
    if (voiced !== null) return voiced.map((text, index): ChatContent => index < voiced.length - 1 ? { text, voice: true }
      : { text, voice: true, choose: { card: visit.card.id, entry: visit.card.entry, options }, ...sendLinks(flowSendPaths(content)) });
    const all = pieces(chatFlowText(`${notification.subject}\n\n${notification.body}`));
    return all.map((piece, index): ChatContent => index < all.length - 1 ? { text: piece }
      : { text: piece, choose: { card: visit.card.id, entry: visit.card.entry, options }, ...sendLinks(flowSendPaths(content)) });
  }
  const visit = FLOW_DECIDE_KEY.exec(notification.dedupeKey);
  const waiting = visit === null ? null : flowDecisionAt(store, Number(visit[1]), Number(visit[2]));
  if (waiting === null) return null;
  return decisionParts(`${notification.subject}\n\n${notification.body}`, { card: waiting.card.id, entry: waiting.card.entry, actions: actionsFor(waiting) },
    notification.link === null ? null : { label: "Open", path: notification.link });
}

/** The live buttons on one part, in the order they were minted: a decision's, a choice's options in their order, or
 * "Use this as your note?" Yes / No. `key` is unique on the part (Slack names each button by it). */
export function chatFlowButtons(state: ChatState, part: number, now: Date): Array<{ token: string; action: ChatFlowAction | "choose" | "note"; label: string; key: string }> {
  const decide = (state.prepare("SELECT token,action FROM chat_flow_action WHERE provider=:provider AND part=? AND consumed IS NULL AND expires>? ORDER BY rowid").all(part, now.toISOString()) as Array<{ token: string; action: ChatFlowAction }>)
    .map(one => ({ token: String(one.token), action: one.action, label: CHAT_FLOW_LABELS[one.action], key: one.action.replace("-", "_") }));
  const choose = (state.prepare("SELECT token,choice,label FROM chat_flow_choice WHERE provider=:provider AND part=? AND consumed IS NULL AND expires>? ORDER BY choice").all(part, now.toISOString()) as Array<{ token: string; choice: number; label: string }>)
    .map(one => ({ token: String(one.token), action: "choose" as const, label: String(one.label), key: `choose_${Number(one.choice)}` }));
  const note = (state.prepare("SELECT token,answer FROM chat_flow_note WHERE provider=:provider AND part=? AND consumed IS NULL AND expires>? ORDER BY answer DESC").all(part, now.toISOString()) as Array<{ token: string; answer: "yes" | "no" }>)
    .map(one => ({ token: String(one.token), action: "note" as const, label: one.answer === "yes" ? "Yes" : "No", key: `note_${one.answer}` }));
  return [...decide, ...choose, ...note];
}

const retire = (state: ChatState, card: number, entry: number, now: Date): void => {
  state.prepare("UPDATE chat_flow_action SET consumed=? WHERE provider=:provider AND card=? AND entry=? AND consumed IS NULL").run(now.toISOString(), card, entry);
  state.prepare("UPDATE chat_flow_choice SET consumed=? WHERE provider=:provider AND card=? AND entry=? AND consumed IS NULL").run(now.toISOString(), card, entry);
  state.prepare("UPDATE chat_flow_prompt SET consumed=? WHERE provider=:provider AND card=? AND entry=? AND consumed IS NULL").run(now.toISOString(), card, entry);
};

/** Show the tapped notice again with what happened, and without its buttons. A notice that was dropped isn't brought
 * back: the line goes as a new message. */
function repaint(state: ChatState, part: number, event: ChatEvent, line: string, now: Date): void {
  const row = state.prepare("SELECT payload FROM chat_part WHERE provider=:provider AND id=?").get(part);
  const before = row === undefined ? { text: "" } : partContent(String(row["payload"]));
  // An item list (flow-items.ts) stays whole and keeps its bold titles and labelled links; only plain text is capped.
  const content: ChatContent = { text: before.voice === true ? `${before.text}\n\n${line}` : `${before.text}\n\n${line}`.slice(0, PART_CHARS + 400), edit: event.ts, ...(before.voice === true ? { voice: true as const } : {}),
    ...(before.link === undefined ? {} : { link: before.link }), ...(before.channel === undefined ? {} : { channel: before.channel }) };
  if (!state.repaint(part, content)) state.plan(event.id, [{ text: line }], now);
}

/**
 * A tapped flow button, inside the action's transaction. false when the
 * token isn't a flow button (the caller looks for a proposal's); otherwise
 * the event is finished and anything to say is planned on it.
 */
export function applyChatFlowTap(options: { store: Store; state: ChatState; label: string }, event: ChatEvent, binding: ChatBinding, token: string, repos: readonly string[], now: Date): boolean {
  const { store, state } = options;
  const action = state.prepare("SELECT a.token,a.part,a.card,a.entry,a.action,a.expires,a.consumed,p.message,e.binding AS owner,e.channel FROM chat_flow_action a JOIN chat_part p ON p.provider=a.provider AND p.id=a.part JOIN chat_event e ON e.provider=p.provider AND e.id=p.event WHERE a.provider=:provider AND a.token=?").get(token);
  if (action === undefined) return applyChatChoiceTap(options, event, binding, token, repos, now) || applyChatNoteTap(options, event, binding, token, repos, now);
  const say = (text: string) => state.plan(event.id, [{ text }], now);
  // Bound to the person, the chat and the exact message the button rode.
  if (Number(action["owner"]) !== binding.id || action["channel"] !== event.channel || action["message"] !== event.ts) { say("That button expired or was already used. Ask for the current state before trying again."); return true; }
  if (action["consumed"] !== null || String(action["expires"]) <= now.toISOString()) { say("That was already decided, or these buttons are too old."); return true; }
  const card = Number(action["card"]), entry = Number(action["entry"]), part = Number(action["part"]);
  const waiting = flowDecisionAt(store, card, entry);
  if (waiting === null) {
    retire(state, card, entry, now);
    repaint(state, part, event, "This card has moved on since; nothing was changed.", now);
    state.finish(event.id);
    return true;
  }
  const decider = deciderOf(waiting.stage, waiting.flow);
  if (decider !== null && decider !== binding.approver) { say(`Only ${decider} decides here.`); return true; }
  if (!verifyApproverStanding(store, binding.approver, binding.generation, repos).ok) { state.finish(event.id, true); return true; }
  const kind = String(action["action"]) as ChatFlowAction;
  if (kind === "approve") {
    const decided = decideFlowCard(store, { card, decision: "approve", note: null, actor: binding.approver, repos, entry, where: options.label }, now);
    if (!decided.ok) { say(decided.message); return true; }
    retire(state, card, entry, now);
    store.retireTelegramFlowVisit(card, entry, now);
    repaint(state, part, event, `✅ You approved it. ${decided.said}`, now);
    state.finish(event.id);
    return true;
  }
  // One open prompt per person: the newest question is the one the next message answers.
  state.prepare("UPDATE chat_flow_prompt SET consumed=? WHERE provider=:provider AND binding=? AND consumed IS NULL").run(now.toISOString(), binding.id);
  state.prepare("UPDATE chat_question_prompt SET consumed=? WHERE provider=:provider AND binding=? AND consumed IS NULL").run(now.toISOString(), binding.id);
  state.prepare("INSERT INTO chat_flow_prompt(provider,id,binding,card,entry,mode,created,expires) VALUES(:provider,(SELECT COALESCE(MAX(id),0)+1 FROM chat_flow_prompt WHERE provider=:provider),?,?,?,?,?,?)")
    .run(binding.id, card, entry, kind, now.toISOString(), new Date(now.getTime() + PROMPT_MS).toISOString());
  const back = waiting.stage.onFail === null ? "the zone before" : flowDefinitionOf(waiting.flow)?.stages.find(one => one.id === waiting.stage.onFail)?.title ?? waiting.stage.onFail;
  say(kind === "edit"
    ? `Send your version of the draft for “${waiting.card.title}” as your next message here. It replaces the draft and comes back here for you to approve. Send “cancel” to leave it as it is.`
    : `What should change on “${waiting.card.title}”? Your next message here is the note, and the card goes back to ${back} with it. Send “cancel” to leave it where it is.`);
  return true;
}

/** A tapped option of a "Person chooses" notice; false when the token isn't one. */
function applyChatChoiceTap(options: { store: Store; state: ChatState; label: string }, event: ChatEvent, binding: ChatBinding, token: string, repos: readonly string[], now: Date): boolean {
  const { store, state } = options;
  const tapped = state.prepare("SELECT c.token,c.part,c.card,c.entry,c.choice,c.label,c.expires,c.consumed,p.message,e.binding AS owner,e.channel FROM chat_flow_choice c JOIN chat_part p ON p.provider=c.provider AND p.id=c.part JOIN chat_event e ON e.provider=p.provider AND e.id=p.event WHERE c.provider=:provider AND c.token=?").get(token);
  if (tapped === undefined) return false;
  const say = (text: string) => state.plan(event.id, [{ text }], now);
  // Bound to the person, the chat and the exact message the button rode.
  if (Number(tapped["owner"]) !== binding.id || tapped["channel"] !== event.channel || tapped["message"] !== event.ts) { say("That button expired or was already used. Ask for the current state before trying again."); return true; }
  if (tapped["consumed"] !== null || String(tapped["expires"]) <= now.toISOString()) { say("That was already chosen, or these buttons are too old."); return true; }
  const card = Number(tapped["card"]), entry = Number(tapped["entry"]), part = Number(tapped["part"]);
  const visit = flowChoiceAt(store, card, entry);
  if (visit === null) {
    retire(state, card, entry, now);
    repaint(state, part, event, "This card has moved on since; nothing was changed.", now);
    state.finish(event.id);
    return true;
  }
  if (visit.person !== binding.approver) { say(`Only ${visit.person} chooses here.`); return true; }
  if (!verifyApproverStanding(store, binding.approver, binding.generation, repos).ok) { state.finish(event.id, true); return true; }
  const label = String(tapped["label"]);
  const chosen = chooseFlowCard(store, { card, entry, choice: Number(tapped["choice"]), label, note: null, actor: binding.approver, where: options.label, repos }, now);
  if (!chosen.ok) { say(chosen.message); return true; }
  retire(state, card, entry, now);
  store.retireFlowChoices(card, entry, now);
  repaint(state, part, event, `✅ You chose “${label}”. ${chosen.said}`, now);
  state.finish(event.id);
  return true;
}

/** A reply that is the note for where a choice's replies go; `say` answers on the message it came from. */
function replyAsNote(options: { store: Store; state: ChatState; label: string }, binding: ChatBinding, said: string, cutShort: boolean, visit: { card: number; entry: number }, repos: readonly string[], now: Date): { ok: true; said: string } | { ok: false; said: string } | null {
  const { store } = options;
  if (said === "") return { ok: false, said: "Say what you'd change." };
  if (cutShort || said.length > LIMITS.note) return { ok: false, said: `That's too long to take from here. Keep it to ${Math.min(LIMITS.note, LEAD_MESSAGE_MAX_CHARS).toLocaleString("en-US")} characters, or reply in Toolroll.` };
  if (!verifyApproverStanding(store, binding.approver, binding.generation, repos).ok) return null;
  const chosen = chooseFlowCard(store, { card: visit.card, entry: visit.entry, choice: null, note: said, words: "own", actor: binding.approver, where: options.label, repos }, now);
  return chosen.ok ? { ok: true, said: chosen.said } : { ok: false, said: chosen.message };
}

/** The choice a part's message carries, by the message any of its parts was posted as (a long notice is several). */
function choiceOnMessage(state: ChatState, binding: ChatBinding, channel: string, message: string): { card: number; entry: number; live: boolean } | null {
  const row = state.prepare(`SELECT c.card,c.entry,MAX(c.consumed IS NULL) AS live FROM chat_part p JOIN chat_event e ON e.provider=p.provider AND e.id=p.event
    JOIN chat_part q ON q.provider=p.provider AND q.event=p.event JOIN chat_flow_choice c ON c.provider=q.provider AND c.part=q.id
    WHERE p.provider=:provider AND e.binding=? AND e.channel=? AND p.message=? GROUP BY c.card,c.entry ORDER BY MAX(c.rowid) DESC LIMIT 1`)
    .get(binding.id, channel, message);
  return row === undefined ? null : { card: Number(row["card"]), entry: Number(row["entry"]), live: Number(row["live"]) === 1 };
}

/**
 * A message in the person's own chat while one of their choices waits. Only a reply in the Choose notice's thread (Slack,
 * Discord) is the note. Any other message there is the lead's, except the first one after a choice that takes replies:
 * that one is asked about, once — "Use this as your note?" — and only Yes makes it the note (No passes it on to the lead).
 * false when the message isn't about a choice at all.
 */
export function answerChoiceMessage(options: { store: Store; state: ChatState; label: string }, event: ChatEvent, binding: ChatBinding, input: { text: string; originalLength?: number; lead?: boolean }, now: Date, repos: readonly string[]): boolean {
  const { store, state } = options;
  if (event.kind !== "message" || event.channel !== binding.channel || input.lead === true) return false;
  const say = (text: string) => state.plan(event.id, [{ text }], now);
  const said = input.text.trim();
  return store.transact(() => {
    if (event.thread !== "" && event.thread !== event.ts) {
      const on = choiceOnMessage(state, binding, event.channel, event.thread);
      if (on === null) return false;
      const visit = flowChoiceAt(store, on.card, on.entry);
      if (visit === null || !on.live) { say("That choice was already made, or the card moved on; nothing was changed."); return true; }
      if (visit.person !== binding.approver) { say(`Only ${visit.person} chooses here.`); return true; }
      if (replyTarget(visit.stage) === null) { say("This step takes one of its options. Tap one above."); return true; }
      const done = replyAsNote(options, binding, said, (input.originalLength ?? 0) > input.text.length, on, repos, now);
      if (done === null) state.finish(event.id, true);
      else say(done.ok ? `↩️ ${done.said}` : done.said);
      return true;
    }
    if (said === "" || phoneCommand(said) !== null) return false;
    // The newest choice of theirs still open here that takes a reply and hasn't asked yet.
    const open = state.prepare(`SELECT DISTINCT c.card,c.entry FROM chat_flow_choice c JOIN chat_part p ON p.provider=c.provider AND p.id=c.part JOIN chat_event e ON e.provider=p.provider AND e.id=p.event
      WHERE c.provider=:provider AND e.binding=? AND c.consumed IS NULL AND c.expires>? AND NOT EXISTS (SELECT 1 FROM chat_flow_note n WHERE n.provider=c.provider AND n.card=c.card AND n.entry=c.entry) ORDER BY c.rowid DESC`)
      .all(binding.id, now.toISOString()) as Array<{ card: number; entry: number }>;
    for (const one of open) {
      const visit = flowChoiceAt(store, Number(one.card), Number(one.entry));
      const target = visit === null ? null : replyTarget(visit.stage);
      if (visit === null || target === null || visit.person !== binding.approver) continue;
      const to = visit.definition.stages.find(stage => stage.id === target)?.title ?? target;
      state.plan(event.id, [{ text: `Use this as your note on “${visit.card.title}”?\nYes sends it to ${to}. No passes it to the lead.`,
        note: { card: visit.card.id, entry: visit.card.entry, held: event.id } }], now);
      // What it said is kept beside its question until answered: the event's own copy is cleared once it is handled.
      state.prepare("UPDATE chat_flow_note SET words=? WHERE provider=:provider AND held=?").run(JSON.stringify({ text: input.text, ...(input.originalLength === undefined ? {} : { originalLength: input.originalLength }) }), event.id);
      return true;
    }
    return false;
  });
}

/** Yes or No to "Use this as your note?"; false when the token isn't one. */
function applyChatNoteTap(options: { store: Store; state: ChatState; label: string }, event: ChatEvent, binding: ChatBinding, token: string, repos: readonly string[], now: Date): boolean {
  const { store, state } = options;
  const tapped = state.prepare("SELECT n.token,n.part,n.card,n.entry,n.held,n.words,n.answer,n.expires,n.consumed,p.message,e.binding AS owner,e.channel FROM chat_flow_note n JOIN chat_part p ON p.provider=n.provider AND p.id=n.part JOIN chat_event e ON e.provider=p.provider AND e.id=p.event WHERE n.provider=:provider AND n.token=?").get(token);
  if (tapped === undefined) return false;
  const say = (text: string) => state.plan(event.id, [{ text }], now);
  if (Number(tapped["owner"]) !== binding.id || tapped["channel"] !== event.channel || tapped["message"] !== event.ts) { say("That button expired or was already used. Ask for the current state before trying again."); return true; }
  const part = Number(tapped["part"]), card = Number(tapped["card"]), entry = Number(tapped["entry"]);
  if (tapped["consumed"] !== null || String(tapped["expires"]) <= now.toISOString()) {
    repaint(state, part, event, "That choice was already made, or the card moved on; nothing was changed.", now);
    state.finish(event.id);
    return true;
  }
  state.prepare("UPDATE chat_flow_note SET consumed=?,words=NULL WHERE provider=:provider AND part=?").run(now.toISOString(), part);
  const held = state.event(String(tapped["held"]));
  const kept = typeof tapped["words"] === "string" ? readHeldWords(tapped["words"]) : null;
  const words = kept?.ok === true ? kept.value : null;
  if (held === null || words === null) { repaint(state, part, event, "That message is no longer kept; nothing was changed.", now); state.finish(event.id); return true; }
  if (tapped["answer"] === "no") {
    // Passed on as the message it was, to the lead, once.
    state.enqueue({ id: chatHash(`${held.id}:lead`), installation: held.installation, binding: held.binding, kind: "message", channel: held.channel, member: held.member,
      ts: held.ts, thread: held.thread, payload: { ...words, lead: true }, created: now.toISOString() });
    repaint(state, part, event, "Passed to the lead.", now);
    state.finish(event.id);
    return true;
  }
  if (flowChoiceAt(store, card, entry) === null) { repaint(state, part, event, "That choice was already made, or the card moved on; nothing was changed.", now); state.finish(event.id); return true; }
  const done = replyAsNote(options, binding, words.text.trim(), typeof words.originalLength === "number" && words.originalLength > words.text.length, { card, entry }, repos, now);
  if (done === null) { state.finish(event.id, true); return true; }
  repaint(state, part, event, done.ok ? `↩️ ${done.said}` : done.said, now);
  state.finish(event.id);
  return true;
}

/**
 * A message from the person while a prompt is open: the new draft or the
 * note. false when no prompt is open (the message goes on as usual).
 */
export function answerChatFlowPrompt(options: { store: Store; state: ChatState; label: string }, event: ChatEvent, binding: ChatBinding, input: { text: string; originalLength?: number }, repos: readonly string[], now: Date): boolean {
  const { store, state } = options;
  if (event.channel !== binding.channel) return false;
  return store.transact(() => {
    const prompt = state.prepare("SELECT * FROM chat_flow_prompt WHERE provider=:provider AND binding=? AND consumed IS NULL AND expires>? ORDER BY id DESC LIMIT 1").get(binding.id, now.toISOString());
    if (prompt === undefined) return false;
    const id = Number(prompt["id"]), card = Number(prompt["card"]), entry = Number(prompt["entry"]), mode = String(prompt["mode"]);
    const say = (text: string) => state.plan(event.id, [{ text }], now);
    const close = () => state.prepare("UPDATE chat_flow_prompt SET consumed=? WHERE provider=:provider AND id=?").run(now.toISOString(), id);
    const said = input.text.trim();
    if (/^cancel\.?$/i.test(said)) { close(); say(mode === "edit" ? "Left the draft as it is. The buttons on the notice still work." : "Left it where it is. The buttons on the notice still work."); return true; }
    const waiting = flowDecisionAt(store, card, entry);
    if (waiting === null) { retire(state, card, entry, now); say("That card has moved on since; nothing was changed."); return true; }
    if (said === "") { say(mode === "edit" ? "Send the text itself, or “cancel”." : "Say what should change, or send “cancel”."); return true; }
    // A long message arrives cut short (the chat keeps its first 2,000 characters): never take part of one as the draft.
    // An edit is a draft (DRAFT_LIMIT); a send-back is a note (LIMITS.note). Over it is refused with the limit, never cut.
    const cutShort = (input.originalLength ?? 0) > input.text.length;
    const most = mode === "edit" ? DRAFT_LIMIT : LIMITS.note;
    const limit = cutShort ? Math.min(LEAD_MESSAGE_MAX_CHARS, most) : most;
    if (cutShort || said.length > most) { say(`That's too long to take from here. Keep it to ${limit.toLocaleString("en-US")} characters, or ${mode === "edit" ? "change it" : "send it back"} in Toolroll.`); return true; }
    if (!verifyApproverStanding(store, binding.approver, binding.generation, repos).ok) { close(); state.finish(event.id, true); return true; }
    if (mode === "edit") {
      if (waiting.draft === null) { close(); say("This decision has no draft to edit."); return true; }
      const kept = wholeDraft(said);
      store.updateFlowCard(card, { outputs: { ...waiting.card.outputs, [waiting.draft.id]: kept }, words: "own" }, now);
      store.addFlowComment({ card, author: binding.approver, body: `Edited the draft in ${options.label}.`, mentions: [] }, now);
      retire(state, card, entry, now);
      store.retireTelegramFlowVisit(card, entry, now);
      const fresh = flowDecisionAt(store, card, entry)!;
      state.plan(event.id, decisionParts(`${waiting.flow.name}: your version of the draft for “${waiting.card.title}”\n\n${kept}\n\nApprove to send it as written.`,
        { card, entry, actions: actionsFor(fresh) }, { label: "Open", path: flowCardHref(waiting.flow.id, card) }), now);
      return true;
    }
    const decided = decideFlowCard(store, { card, decision: "send-back", note: said, words: "own", actor: binding.approver, repos, entry, where: options.label }, now);
    if (!decided.ok) { close(); say(decided.message); return true; }
    retire(state, card, entry, now);
    store.retireTelegramFlowVisit(card, entry, now);
    say(`↩️ ${decided.said}`);
    return true;
  });
}

// ---- Telegram-specific flow rendering & 2-tap confirmation (merged from telegram-flow.ts) -------------------------

const titleOf = (waiting: Waiting, id: string) => flowDefinitionOf(waiting.flow)?.stages.find(one => one.id === id)?.title ?? id;
const FLOW_QUESTION = /\n\nApprove “[^\n]*”\? [^\n]*$/;

function decisionTerms(waiting: Waiting): string {
  const approve = waiting.stage.next === null ? "Approve → done" : `Approve → ${titleOf(waiting, waiting.stage.next)}`;
  return [approve, ...(waiting.stage.onFail === null ? [] : [`Send back → ${titleOf(waiting, waiting.stage.onFail)}, with your note`])].join(" · ");
}

export function flowDecisionText(waiting: Waiting, said: string | null, head = `Approve “${waiting.card.title}”`): string {
  const at = said === null ? -1 : said.indexOf(`${waiting.stage.title}: approve`);
  const handoff = at > 0 ? said!.slice(0, at).trim() : "";
  const draft = waiting.draft === null ? undefined : waiting.card.outputs[waiting.draft.id]?.trim();
  return [
    head,
    decisionTerms(waiting),
    ...(handoff === "" ? [] : ["", handoff]),
    ...(draft === undefined || draft === "" ? [] : ["", "Draft:", draft]),
    "",
    `${waiting.flow.name} · ${waiting.stage.title}`,
  ].join("\n");
}

type FlowSeat = Pick<TelegramBinding, "id" | "approver" | "chatId">;

export function flowButtons(store: Store, binding: FlowSeat, waiting: Waiting, now: Date): { keyboard: InlineButton[][]; tokens: string[] } {
  const mint = (action: TelegramFlowAction["action"]) => ({ action, token: randomBytes(16).toString("hex") });
  const approve = mint("approve");
  const edit = waiting.draft !== null && waiting.card.outputs[waiting.draft.id] !== undefined ? mint("edit") : null;
  const back = waiting.stage.onFail !== null ? mint("send-back") : null;
  const all = [approve, edit, back].filter((one): one is NonNullable<typeof one> => one !== null);
  store.createTelegramFlowActions({ binding: binding.id, chatId: binding.chatId, card: waiting.card.id, entry: waiting.card.entry }, all, now);
  const second = [edit === null ? null : telegramButton("✏️ Edit", edit.token), back === null ? null : telegramButton("↩️ Send back", back.token)]
    .filter((one): one is TelegramCallbackButton => one !== null);
  return { keyboard: [[telegramButton("✅ Approve", approve.token)], ...(second.length === 0 ? [] : [second])], tokens: all.map(one => one.token) };
}

export function flowSentContent(store: Store, card: number, entry: number): FlowSendContent | null {
  const kept = store.flowSend(card, entry);
  return kept === null ? null : readFlowSend(kept.contentJson);
}

export function flowSendKeyboardRow(origin: string | null, content: FlowSendContent): InlineButton[] {
  const pages = origin === null ? [] : flowSendPaths(content).flatMap(one => phoneLinkButton(origin, one) ?? []);
  const pull = content.links.flatMap(one => "url" in one ? [{ text: one.label, url: one.url }] : []);
  return [...pages.slice(0, 1), ...pull, ...pages.slice(1)].slice(0, 3);
}

export function flowChoiceHead(visit: FlowChoiceVisit, content: FlowSendContent): string[] {
  const titleIn = (id: string) => visit.definition.stages.find(one => one.id === id)?.title ?? id;
  const options = (content.options ?? []).flatMap(one => {
    const option = visit.stage.options?.[one.choice];
    return option === undefined || option.label !== one.label ? [] : [`${one.label} → ${option.to === FLOW_END ? "closes the card" : titleIn(option.to)}`];
  });
  const reply = content.reply === true ? replyTarget(visit.stage) : null;
  return [`Choose what happens to “${visit.card.title}”`, [...options, ...(reply === null ? [] : [`or reply → ${titleIn(reply)}, with your note`])].join(" · ")];
}

export function flowChoiceButtons(store: Store, binding: FlowSeat, visit: FlowChoiceVisit, content: FlowSendContent, now: Date): { keyboard: InlineButton[][]; tokens: string[] } {
  const options = (content.options ?? []).filter(one => visit.stage.options?.[one.choice]?.label === one.label).map(one => ({ ...one, token: randomBytes(16).toString("hex") }));
  store.createTelegramFlowChoices({ binding: binding.id, chatId: binding.chatId, card: visit.card.id, entry: visit.card.entry }, options, now);
  return { keyboard: options.map(one => [telegramButton(one.label, one.token)]), tokens: options.map(one => one.token) };
}

export function applyFlowChoiceTap(store: Store, binding: FlowSeat, choice: TelegramFlowChoice, message: { text: string }, repos: readonly string[] | null, now: Date): FlowTapEffect[] {
  if (choice.consumedAt !== null || choice.expiresAt <= now.toISOString()) return [{ kind: "ack", text: "That was already chosen, or these buttons are too old." }];
  const visit = flowChoiceAt(store, choice.card, choice.entry);
  if (visit === null) {
    store.retireFlowChoices(choice.card, choice.entry, now);
    return [{ kind: "ack", text: "That card has moved on since; nothing was changed." }, { kind: "edit", text: `${message.text}\n\nThis card has moved on since; nothing was changed.`.slice(0, 4000) }];
  }
  if (visit.person !== binding.approver) return [{ kind: "ack", text: `Only ${visit.person} chooses here.` }];
  if (repos === null) return [{ kind: "ack", text: "Couldn't check your projects just now. Try again in a moment." }];
  const chosen = chooseFlowCard(store, { card: choice.card, entry: choice.entry, choice: choice.choice, label: choice.label, note: null, actor: binding.approver, where: "Telegram", repos }, now);
  if (!chosen.ok) return [{ kind: "ack", text: chosen.message.slice(0, 190) }];
  store.retireFlowChoices(choice.card, choice.entry, now);
  const said = chosen.said.startsWith(`${choice.label}.`) ? chosen.said : `You chose “${choice.label}”. ${chosen.said}`;
  return [{ kind: "ack", text: choice.label.slice(0, 190) }, { kind: "edit", text: `${message.text}\n\n✅ ${said}`.slice(0, 4000) }];
}

export type FlowTapEffect =
  | { kind: "ack"; text: string }
  | { kind: "edit"; text: string; keyboard?: FlowKeyboard; place?: string[] }
  | { kind: "prompt"; text: string; placeholder: string; prompt: Omit<TelegramFlowPrompt, "messageId"> };
export type FlowKeyboard = Array<Array<{ label: string; token: string } | { label: string; link: { label: string; path: string } }>>;

function freshButtons(store: Store, binding: FlowSeat, waiting: Waiting, now: Date): { keyboard: FlowKeyboard; place: string[] } {
  const minted = flowButtons(store, binding, waiting, now);
  return { keyboard: minted.keyboard.map(row => row.flatMap(one => "callback_data" in one && typeof one.callback_data === "string" ? [{ label: one.text, token: one.callback_data }] : [])), place: minted.tokens };
}

function flowWhereNow(store: Store, cardId: number, repos: readonly string[] | null): { said: string; keyboard: FlowKeyboard } {
  const card = store.getFlowCard(cardId);
  const flow = card === null ? null : store.getFlow(card.flow);
  if (card === null || flow === null || repos === null || !repos.includes(flow.repo)) return { said: "This card has moved on since.", keyboard: [] };
  if (card.state !== "active") return { said: card.state === "done" ? "This card is done." : "This card was closed.", keyboard: [] };
  const definition = flowDefinitionOf(flow);
  const stage = definition?.stages.find(one => one.id === card.stage);
  const where = stage?.title ?? card.stage;
  const open = { label: "Open it in Flows", path: flowCardHref(flow.id, card.id) };
  if (stage?.kind === "approval" || stage?.kind === "choose") {
    const person = stage.kind === "approval" ? deciderOf(stage, flow) ?? "an approver" : flowPersonOf(card, flow);
    return { said: `It's waiting for ${person} in ${where} (${flow.name}).`, keyboard: [[{ label: open.label, link: open }]] };
  }
  if (card.waiting !== null) return { said: `It's in ${where} now (${flow.name}): ${card.waiting.replace(/\.$/, "")}.`, keyboard: [[{ label: open.label, link: open }]] };
  return { said: `It moved on to ${where} (${flow.name}).`, keyboard: [] };
}

export function applyFlowTap(store: Store, binding: FlowSeat, action: TelegramFlowAction, message: { chatId: string; messageId: string; text: string }, repos: readonly string[] | null, now: Date, confirmApprove = true): FlowTapEffect[] {
  if (action.consumedAt !== null || action.expiresAt <= now.toISOString()) {
    const now_ = flowWhereNow(store, action.card, repos);
    return [{ kind: "ack", text: "These buttons were already used, or are too old." }, { kind: "edit", text: `${message.text.replace(FLOW_QUESTION, "")}\n\nThese buttons were already used, or are too old. ${now_.said}`.slice(0, 4000), keyboard: now_.keyboard }];
  }
  const waiting = flowDecisionAt(store, action.card, action.entry);
  if (waiting === null) {
    const now_ = flowWhereNow(store, action.card, repos);
    store.retireTelegramFlowVisit(action.card, action.entry, now);
    return [{ kind: "ack", text: "That card has moved on since; nothing was changed." }, { kind: "edit", text: `${message.text}\n\nNothing was changed. ${now_.said}`.slice(0, 4000), keyboard: now_.keyboard }];
  }
  const decider = deciderOf(waiting.stage, waiting.flow);
  if (decider !== null && decider !== binding.approver) return [{ kind: "ack", text: `Only ${decider} decides here.` }];
  if (action.action === "approve") {
    if (repos === null) return [{ kind: "ack", text: "Couldn't check your projects just now. Try again in a moment." }];
    if (!repos.includes(waiting.flow.repo)) return [{ kind: "ack", text: "That card isn't in one of your projects now." }];
    if (!confirmApprove) {
      const decided = decideFlowCard(store, { card: waiting.card.id, decision: "approve", note: null, actor: binding.approver, repos, entry: action.entry, where: "Telegram" }, now);
      if (!decided.ok) return [{ kind: "ack", text: decided.message.slice(0, 190) }];
      store.retireTelegramFlowVisit(action.card, action.entry, now);
      return [{ kind: "ack", text: "Approved" }, { kind: "edit", text: `${message.text}\n\n✅ ${decided.said}`.slice(0, 4000) }];
    }
    store.retireTelegramFlowVisit(action.card, action.entry, now);
    const mint = (phase: "yes" | "cancel") => {
      const token = randomBytes(16).toString("hex");
      store.telegramChat().prepare("INSERT INTO chat_flow_action (provider, token, binding, chat, message, card, entry, action, created, expires) VALUES (:provider,?,?,?,?,?,?,?,?,?)")
        .run(token, binding.id, binding.chatId, message.messageId, action.card, action.entry, phase, now.toISOString(), new Date(now.getTime() + CONFIRM_TTL_MS).toISOString());
      return token;
    };
    const where = waiting.stage.next === null ? "The card is then done." : `It moves to ${titleOf(waiting, waiting.stage.next)}.`;
    return [{ kind: "ack", text: "Confirm below." }, { kind: "edit", text: `${message.text}\n\nApprove “${waiting.card.title}”? ${where}`.slice(0, 4000),
      keyboard: [[{ label: "Yes", token: mint("yes") }, { label: "Cancel", token: mint("cancel") }]] }];
  }
  const prompt = { chatId: binding.chatId, binding: binding.id, card: action.card, entry: action.entry, mode: action.action };
  if (action.action === "edit") {
    return [{ kind: "ack", text: "Send your version" }, { kind: "prompt", prompt, placeholder: "Your version of the draft",
      text: `Send your version of the draft for “${waiting.card.title}” as a reply to this message. It replaces the draft, and comes back here for you to approve.` }];
  }
  const back = waiting.stage.onFail === null ? "the zone before" : titleOf(waiting, waiting.stage.onFail);
  return [{ kind: "ack", text: "What should change?" }, { kind: "prompt", prompt, placeholder: "What should change",
    text: `What should change on “${waiting.card.title}”? Reply to this message and it goes back to ${back} with your note.` }];
}

export type FlowConfirm = { token: string; binding: number; chatId: string; messageId: string; card: number; entry: number; phase: "yes" | "cancel"; expiresAt: string; consumedAt: string | null };

export function flowConfirmOf(store: Store, token: string): FlowConfirm | null {
  if (!/^[0-9a-f]{32}$/.test(token)) return null;
  const row = store.telegramChat().prepare("SELECT * FROM chat_flow_action WHERE provider = :provider AND token = ? AND action IN ('yes','cancel')").get(token);
  if (row === undefined) return null;
  return { token: String(row["token"]), binding: Number(row["binding"]), chatId: String(row["chat"]), messageId: String(row["message"]), card: Number(row["card"]), entry: Number(row["entry"]),
    phase: String(row["action"]) === "cancel" ? "cancel" : "yes", expiresAt: String(row["expires"]), consumedAt: row["consumed"] == null ? null : String(row["consumed"]) };
}

export function applyFlowConfirm(store: Store, binding: FlowSeat, confirm: FlowConfirm, message: { text: string }, repos: readonly string[] | null, now: Date): FlowTapEffect[] {
  const body = message.text.replace(FLOW_QUESTION, "");
  const spend = () => store.telegramChat().prepare("UPDATE chat_flow_action SET consumed = ? WHERE provider = :provider AND action IN ('yes','cancel') AND card = ? AND entry = ? AND message = ? AND consumed IS NULL").run(now.toISOString(), confirm.card, confirm.entry, confirm.messageId);
  if (confirm.consumedAt !== null || confirm.expiresAt <= now.toISOString()) {
    spend();
    const now_ = flowWhereNow(store, confirm.card, repos);
    const waiting = flowDecisionAt(store, confirm.card, confirm.entry);
    if (waiting !== null && repos !== null && repos.includes(waiting.flow.repo)) {
      return [{ kind: "ack", text: "That Yes expired. Nothing was done." }, { kind: "edit", text: body, ...freshButtons(store, binding, waiting, now) }];
    }
    return [{ kind: "ack", text: "That Yes expired. Nothing was done." }, { kind: "edit", text: `${body}\n\nNothing was done. ${now_.said}`.slice(0, 4000), keyboard: now_.keyboard }];
  }
  spend();
  const waiting = flowDecisionAt(store, confirm.card, confirm.entry);
  if (waiting === null || repos === null) {
    const now_ = flowWhereNow(store, confirm.card, repos);
    return [{ kind: "ack", text: repos === null ? "Couldn't check your projects just now. Try again in a moment." : "That card has moved on since; nothing was changed." },
      { kind: "edit", text: `${body}\n\nNothing was changed. ${now_.said}`.slice(0, 4000), keyboard: now_.keyboard }];
  }
  if (confirm.phase === "cancel") {
    return [{ kind: "ack", text: "Cancelled." }, { kind: "edit", text: body, ...freshButtons(store, binding, waiting, now) }];
  }
  const decided = decideFlowCard(store, { card: waiting.card.id, decision: "approve", note: null, actor: binding.approver, repos, entry: confirm.entry, where: "Telegram" }, now);
  if (!decided.ok) return [{ kind: "ack", text: "Not done." }, { kind: "edit", text: `${body}\n\n✗ Not done: ${decided.message}`.slice(0, 4000), keyboard: flowWhereNow(store, confirm.card, repos).keyboard }];
  store.retireTelegramFlowVisit(confirm.card, confirm.entry, now);
  return [{ kind: "ack", text: "Approved" }, { kind: "edit", text: `${body}\n\n✅ ${decided.said}`.slice(0, 4000) }];
}

export type FlowReplyEffect =
  | { kind: "say"; text: string }
  | { kind: "decide"; text: string; keyboard: InlineButton[][]; tokens: string[] };

export function applyFlowReply(store: Store, binding: TelegramBinding, prompt: TelegramFlowPrompt, text: string, repos: readonly string[] | null, now: Date): FlowReplyEffect[] {
  if (prompt.binding !== binding.id) return [];
  const choosing = flowChoiceAt(store, prompt.card, prompt.entry);
  if (choosing !== null) {
    if (choosing.person !== binding.approver) return [{ kind: "say", text: `Only ${choosing.person} chooses here.` }];
    if (text.trim() === "") return [{ kind: "say", text: "Say what you'd change." }];
    if (repos === null) return [{ kind: "say", text: "Couldn't check your projects just now. Reply again in a moment." }];
    const chosen = chooseFlowCard(store, { card: prompt.card, entry: prompt.entry, choice: null, note: text.trim(), words: "own", actor: binding.approver, where: "Telegram", repos }, now);
    if (!chosen.ok) return [{ kind: "say", text: chosen.message }];
    store.retireFlowChoices(prompt.card, prompt.entry, now);
    return [{ kind: "say", text: `↩️ ${chosen.said}` }];
  }
  const waiting = flowDecisionAt(store, prompt.card, prompt.entry);
  if (waiting === null) { store.retireTelegramFlowVisit(prompt.card, prompt.entry, now); return [{ kind: "say", text: "That card has moved on since; nothing was changed." }]; }
  const said = text.trim();
  if (said === "") return [{ kind: "say", text: prompt.mode === "edit" ? "Send the text itself as a reply." : "Say what should change." }];
  if (prompt.mode === "edit") {
    if (waiting.draft === null) return [{ kind: "say", text: "This decision has no draft to edit." }];
    if (said.length > DRAFT_LIMIT) return [{ kind: "say", text: `That's ${said.length.toLocaleString("en-US")} characters. Keep it to ${DRAFT_LIMIT.toLocaleString("en-US")}, or change it in Toolroll.` }];
    const kept = wholeDraft(said);
    store.updateFlowCard(waiting.card.id, { outputs: { ...waiting.card.outputs, [waiting.draft.id]: kept }, words: "own" }, now);
    store.addFlowComment({ card: waiting.card.id, author: binding.approver, body: "Edited the draft in Telegram.", mentions: [] }, now);
    store.retireTelegramFlowVisit(prompt.card, prompt.entry, now);
    const fresh = flowDecisionAt(store, prompt.card, prompt.entry)!;
    const buttons = flowButtons(store, binding, fresh, now);
    return [{ kind: "decide", keyboard: buttons.keyboard, tokens: buttons.tokens, text: flowDecisionText(fresh, null, `Approve your version of “${waiting.card.title}”`) }];
  }
  if (said.length > LIMITS.note) return [{ kind: "say", text: `That's ${said.length.toLocaleString("en-US")} characters. Keep the note to ${LIMITS.note.toLocaleString("en-US")}, or send it back in Toolroll.` }];
  if (repos === null) return [{ kind: "say", text: "Couldn't check your projects just now. Reply again in a moment." }];
  const decided = decideFlowCard(store, { card: waiting.card.id, decision: "send-back", note: said, words: "own", actor: binding.approver, repos, entry: prompt.entry, where: "Telegram" }, now);
  if (!decided.ok) return [{ kind: "say", text: decided.message }];
  store.retireTelegramFlowVisit(prompt.card, prompt.entry, now);
  return [{ kind: "say", text: `↩️ ${decided.said}` }];
}
