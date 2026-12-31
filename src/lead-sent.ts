/**
 * What the Lead told, asked or stopped, as the card under its words: which agent, the words that agent got, and where
 * they stand. A state is said only when a record proves it. Anything else is "Not read yet".
 */
import { leadNoteFor } from "./actor.js";
import { directChatProviderLabel, isDirectChatProvider } from "./agent-thread/direct-host.js";
import { publicChatText } from "./chat-display.js";
import { agentOf } from "./lead-agent.js";
import { answerReaches, answerToSendBack, leadAnsweredOn, leadAnswerOf, type SourceKind } from "./lead-answer.js";
import { steerStandingOf } from "./steer-status.js";
import type { LeadProposal, SteerNote, Store, TaskFamily } from "./store.js";

export type LeadSent = {
  act: "told" | "asked" | "stopped" | "new";
  /** What people call the agent, and its provider for the logo. `new`: a task the Lead filed for that agent. */
  name: string; provider: string; task: string;
  text: string; status: string; alert?: true;
  by: string; readAt?: string; why?: string;
  /** The agent never picked the note up and still can: the same note may be handed to it once more. */
  again?: true;
  /** The Lead answered this agent's question from what the person had settled. `was`: the Lead's words, once the person's
   * replaced them. `change`: this reader may still replace them. `sendBack`: the agent had finished, so the new answer has
   * to go back with the result: what to put in that note. */
  answer?: { asked: string; from: string; was?: string; change?: true; sendBack?: string };
};

const sentBy = (outcome: Record<string, unknown>) => outcome["via"] === "lead" || outcome["instant"] === true ? "Lead" : "Lead, confirmed by you";

/** The run this note was handed to still works, or, before it was handed to one, some build of the task does. */
function working(store: Store, note: SteerNote): boolean {
  const run = note.mailedRun ?? note.attachedRun;
  if (run !== null) return store.getRun(run)?.finishedAt === null;
  return store.handle.prepare("SELECT 1 FROM run WHERE task_ref=? AND role='builder' AND finished_at IS NULL LIMIT 1").get(note.taskRef) !== undefined;
}

function standing(store: Store, note: SteerNote): Pick<LeadSent, "status" | "alert" | "readAt" | "again"> {
  switch (steerStandingOf(note, working(store, note))) {
    case "read": return { status: "Read", readAt: note.ackedAt ?? note.deliveredAt! };
    case "waiting": return { status: note.mailedAt === null && note.liveSentAt === null ? "Sending" : "Sent" };
    case "not-picked-up": return { status: "Not read", alert: true, again: true };
    case "ended": return { status: "Not read", alert: true };
    case "next-attempt":
    case "unverified": return { status: "Not read yet" };
  }
}

const FROM: Record<SourceKind, string> = { message: "Your message", plan: "The approved plan", instructions: "This project's instructions", decision: "An earlier decision" };
/** An answer the Lead gave, for its card in the chat and on the task. It never asks for anything, so it never alerts.
 * Only the person whose Lead it was may change it: `reader` is who looks, null when the card is history. */
function answerSentOf(store: Store, question: number, reader: string | null): { card: number; sent: LeadSent } | undefined {
  const one = leadAnswerOf(store, question);
  if (one === null) return undefined;
  const id = one.changed === null ? one.note : one.changed.note, note = id === null ? null : store.steerNote(id);
  const { status, readAt } = note === null ? { status: "Not sent", readAt: undefined } : standing(store, note);
  const proposal = reader === null ? null : store.getLeadProposal(one.card);
  const reaches = proposal !== null && store.getLeadThread(proposal.thread)?.approver === reader ? answerReaches(store, one.task) : null;
  return { card: one.card, sent: { act: "told", ...agentOf(store, one.task), task: one.task, text: publicChatText(one.changed?.words ?? one.words, 2_000), by: "Lead", status, ...(readAt && { readAt }),
    answer: { asked: publicChatText(one.asked, 600), from: FROM[one.kind], ...(one.changed && { was: publicChatText(one.words, 600) }),
      ...(one.changed === null && reaches !== null && { change: true as const }),
      ...(one.changed !== null && id === null && reaches === "result" && { sendBack: answerToSendBack(store, question) }) } } };
}

/** The Lead's answers on a task's versions, for the task's own page. */
export function leadAnswersOf(store: Store, family: TaskFamily, reader: string | null, ownOnly = false): { card: number; sent: LeadSent }[] {
  if (ownOnly && reader === null) return [];
  const tasks = [...new Set([family.root.id, ...family.versions.map(one => one.id)])];
  return leadAnsweredOn(store, tasks, ownOnly ? reader ?? undefined : undefined).flatMap(id => answerSentOf(store, id, reader) ?? []);
}

export function leadSentOf(store: Store, { kind, state, payload, outcome }: Pick<LeadProposal, "kind" | "state" | "payload" | "outcome">, past: boolean, reader: string | null = null): LeadSent | undefined {
  const task = outcome?.["taskId"];
  if (state !== "confirmed" || typeof task !== "string") return undefined;
  const by = sentBy(outcome!);
  if (kind === "task_action" && payload["operation"] === "stop") {
    const stop = store.stopOf(Number(payload["run"]));
    return stop === null ? undefined : { act: "stopped", ...agentOf(store, task), task, text: "", by, status: stop.resumedAt !== null ? "Started again" : stop.settledAt === null ? "Stopping" : "Stopped" };
  }
  if (kind !== "steer") return undefined;
  if (typeof outcome!["answered"] === "number") return answerSentOf(store, outcome!["answered"], past ? null : reader)?.sent;
  const why = typeof payload["why"] === "string" ? { why: publicChatText(payload["why"], 300) } : {};
  if (typeof outcome!["post"] === "number") {
    const post = store.handle.prepare("SELECT p.id,p.body,p.board_id,w.delivered_at FROM crew_post p LEFT JOIN crew_wake w ON w.board_id=p.board_id AND w.post_seq=p.seq AND w.lane_id=? WHERE p.id=?").get(task, outcome!["post"]);
    if (!post) return undefined;
    const answered = store.handle.prepare("SELECT 1 FROM crew_post WHERE board_id=? AND id>? AND author=? AND json_extract(claim_state,'$.answers')=? LIMIT 1")
      .get(post["board_id"]!, post["id"]!, JSON.stringify({ kind: "lane", lane: task }), post["id"]!);
    const read = post["delivered_at"];
    return { act: "asked", ...agentOf(store, task), task, text: publicChatText(String(post["body"]), 2_000), by, ...why,
      status: answered ? "Answered" : read ? "Read" : "Not read yet", ...(read ? { readAt: String(read) } : {}) };
  }
  const note = typeof outcome!["note"] === "number" ? store.steerNote(outcome!["note"]) : null;
  if (note === null) return undefined;
  const author = leadNoteFor(note.author);
  if (author === null) return undefined;
  const noteBy = !author.confirmed ? "Lead" : author.account === reader ? "Lead, confirmed by you" : "Lead, confirmed";
  const { again, ...stands } = standing(store, note);
  return { act: "told", ...agentOf(store, task), task, text: publicChatText(note.note, 2_000), by: noteBy, ...why, ...stands, ...(again && !past ? { again } : {}) };
}

/** A task the Lead filed for an agent it chose, with the task's own state. A task that needs the person keeps its usual card. */
export function newTaskSent({ kind, state, payload, outcome, taskHeadline, taskNeed, taskNeedTitle }: Pick<LeadProposal, "kind" | "state" | "payload" | "outcome"> &
  { [K in "taskHeadline" | "taskNeed" | "taskNeedTitle"]?: LeadProposal[K] | undefined }): LeadSent | undefined {
  const task = outcome?.["taskId"], provider = String((payload["builderAgent"] as { provider?: unknown } | null | undefined)?.provider ?? "");
  if (kind !== "task" || state !== "confirmed" || typeof task !== "string" || !taskHeadline || taskNeed || !isDirectChatProvider(provider)) return undefined;
  return { act: "new", name: directChatProviderLabel(provider), provider, task, text: taskNeedTitle ?? "", status: taskHeadline, by: sentBy(outcome!) };
}

/** Points the same running agent at the same note once more (steer-live.ts): a reminder that names the note's file, never
 * its words again, so an agent that did act on it isn't asked to do the work twice. False when it was read meanwhile, or that build has ended. */
export function handAgain(store: Store, noteId: number): boolean {
  const note = store.steerNote(noteId);
  return note !== null && steerStandingOf(note, working(store, note)) === "not-picked-up"
    && Number(store.handle.prepare("UPDATE task_steer SET live_missed_at=NULL, live_sends=1 WHERE id=? AND live_missed_at IS NOT NULL AND delivered_at IS NULL AND superseded_at IS NULL").run(noteId).changes) === 1;
}
