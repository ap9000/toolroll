/**
 * A workflow card as a paired iPhone reads and decides it (parity plan step 3, Codex review of 2026-12-13).
 *
 * The phone sees the card the flow page shows (flowView), scoped to an approver account's projects; what it may do is the
 * card's own wait for that person (flowCardWaitsOn). The digest covers the card as shown, its visit included, so a
 * passkey proof binds the exact card a person read: a card that moved, changed or was redrafted since refuses.
 *
 * Tool calls, rule changes and browser permission cannot use the ordinary reply path from the
 * phone: they read as "elsewhere" and every act refuses them.
 */
import { createHash } from "node:crypto";
import type { BrowserFlowCard } from "../browser-workspace.js";
import { HIDDEN_QUESTION, flaggedQuestion } from "../helper-question.js";
import { phoneChatText } from "./direct-chat.js";
import { flowDefinitionOf } from "../flow-engine.js";
import { seesFlow } from "../flow-visible.js";
import { runTasks } from "../workflow-budget.js";
import { flowCardWaitsOn, flowView } from "../flow-view-data.js";
import type { FlowCardRow, FlowRow, Store } from "../store.js";

type PhoneFlowAsk = "decide" | "choose" | "reply" | "elsewhere" | "none";

export type PhoneFlowCard = {
  workflow?: { entry: number; state: FlowCardRow["state"]; revision: number; tasks: string[]; caps: import("../contracts/workflow-draft.js").WorkflowDraft["caps"]; paused: boolean };
  flow: FlowRow;
  row: FlowCardRow;
  card: BrowserFlowCard;
  /** The flow page's own project words and link. */
  project: string;
  href: string;
  helper?: { id: number; options: string[] };
  ask: PhoneFlowAsk;
  /** Why the card's ask isn't decided here, when `ask` is "elsewhere". */
  said: string | null;
  digest: string;
};

const OUTPUT_CHARS = 4000;

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** A note or an edited draft as both sides bind it: trimmed, and empty means none. */
export function flowTextHash(text: string | null | undefined): string {
  return sha256(typeof text === "string" ? text.trim() : "");
}

/** The card as shown, hashed: every field a decision rests on and everything the phone shows of it (its outputs, the
 * choice's words), its project and visit included. */
export function flowCardDigest(flow: FlowRow, row: FlowCardRow, card: BrowserFlowCard): string {
  return sha256(JSON.stringify({
    v: 2,
    flow: flow.id,
    repo: flow.repo,
    revision: flow.revision,
    card: row.id,
    stage: row.stage,
    state: row.state,
    entry: row.entry,
    waiting: row.waiting,
    title: row.title,
    draft: card.draft === null ? null : { title: card.draft.title, text: card.draft.text },
    outputs: card.outputs.map(one => ({ stage: one.stage, title: one.title, text: one.text })),
    choose: card.choose === null || card.choose === undefined ? null
      : { entry: card.choose.entry, title: card.choose.title, summary: card.choose.summary, person: card.choose.person, reply: card.choose.reply,
        options: card.choose.options.map(one => ({ choice: one.choice, label: one.label })) },
    question: card.question?.id ?? null,
  }));
}

/**
 * The card for this approver, or null when it isn't there for them (missing, another flow's, or a project they can't
 * see: all answer alike). `repos` are the projects this device's account may see now.
 */
export function phoneFlowCard(store: Store, flowId: number, cardId: number, viewer: { name: string }, repos: readonly string[],
  /** The console's config folder, so the card's task words redact saved flow secrets as the flow page does. */
  configDir: string | null, questions = false): PhoneFlowCard | null {
  const flow = store.getFlow(flowId);
  if (flow === null || flow.state !== "active" || !repos.includes(flow.repo) || !store.accountCanAccess(viewer.name, flow.repo) || !seesFlow(flow, viewer.name)) return null;
  const row = store.getFlowCard(cardId);
  if (row === null || row.flow !== flow.id) return null;
  const dynamic = flowDefinitionOf(flow)?.dynamic;
  if (dynamic && row.createdBy !== viewer.name) return null;
  const view = flowView(store, flow, { name: viewer.name, approver: true }, cardId, { dir: configDir, repos });
  const card = view.cards.find(one => one.id === cardId);
  if (card === undefined) return null;
  // Waiting text can be a prefix cut before the sensitive part. Inspect the entire saved question first.
  const saved = store.openSubagentQuestionOn(row.id, row.entry);
  if (saved && flaggedQuestion(saved)) {
    const hidden = { ...card, progress: undefined, title: "Question hidden", question: null, waiting: null, draft: null, outputs: [], choose: null };
    return { flow, row, card: hidden, project: view.flow.project, href: view.flow.href,
      ask: saved.askedOf === viewer.name ? "elsewhere" : "none", said: HIDDEN_QUESTION, digest: flowCardDigest(flow, row, hidden) };
  }
  const waits = flowCardWaitsOn(store, flow, row, { name: viewer.name, approver: true });
  let ask: PhoneFlowAsk = "none";
  let said: string | null = null;
  if (waits.browser) {
    ask = "elsewhere";
    said = "This step needs browser use allowed for the workflow. Allow it on your Mac.";
  } else if (waits.answer) {
    const q = card.question;
    if (questions && q?.mine && saved?.id === q.id && saved.toolCall === null && saved.suggestion === null) {
      const helper = { id: q.id, options: q.options.map(o => o.id) };
      const shown = { ...card, waiting: null, choose: { entry: row.entry, title: card.title, summary: phoneChatText(q.question, 2000), links: [],
        person: viewer.name, mine: true, options: q.options.map(({ label }, choice) => ({ choice, label })), reply: true } };
      const digest = sha256(JSON.stringify(["helper-answer", flowCardDigest(flow, row, shown), helper, sha256(saved.question)]));
      return { flow, row, card: shown, project: view.flow.project, href: view.flow.href,
        helper, ask: q.options.length ? "choose" : "reply", said: null, digest };
    }
    ask = "elsewhere";
    said = "A subagent asked you a question that may approve a tool call. Answer it on your Mac.";
  } else if (waits.decide) {
    ask = "decide";
  } else if (waits.choose && card.choose?.mine === true) {
    // What the zone sent this person: its options to choose from, or (with none) a reply where replies go.
    ask = card.choose.options.length > 0 ? "choose" : card.choose.reply ? "reply" : "none";
  } else if (waits.skill) {
    ask = "elsewhere";
    said = "This step has questions for you. Update the app to answer them here.";
  } else if (waits.reply) {
    ask = "elsewhere";
    said = "This step waits for a reply. Reply on your Mac.";
  }
  return { ...(dynamic ? { workflow: { entry: row.entry, state: row.state, revision: flow.revision, tasks: runTasks(store, row.id), caps: dynamic.caps,
    paused: row.waiting?.endsWith("Review the limits to continue.") === true } } : {}),
    flow, row, card, project: view.flow.project, href: view.flow.href, ask, said, digest: flowCardDigest(flow, row, card) };
}

/** What `flow.card.read` answers: the card's words, never its internals. */
export function phoneFlowCardWire(read: PhoneFlowCard): Record<string, unknown> {
  const { flow, card } = read;
  const outputs = card.outputs.slice(-2).map(one => ({
    title: one.title,
    text: one.text.length > OUTPUT_CHARS ? `${one.text.slice(0, OUTPUT_CHARS)}…` : one.text,
  }));
  return {
    ...(read.workflow ? { workflow: read.workflow } : {}),
    flow: { id: flow.id, name: flow.name, project: read.project, href: read.href },
    card: {
      id: card.id,
      ...("progress" in card && card.progress !== undefined ? { progress: card.progress } : {}),
      title: card.title,
      waiting: card.waiting === null ? null : phoneChatText(card.waiting, 2000),
      stage: card.stage,
      draft: card.draft === null ? null : { title: card.draft.title, text: card.draft.text },
      choose: card.choose === null || card.choose === undefined || !card.choose.mine ? null : {
        entry: card.choose.entry, title: card.choose.title, summary: card.choose.summary,
        options: card.choose.options.map(one => ({ choice: one.choice, label: one.label })),
        reply: card.choose.reply === true,
      },
      outputs,
    },
    ask: read.ask,
    digest: read.digest,
    ...(read.said === null ? {} : { said: read.said }),
  };
}
