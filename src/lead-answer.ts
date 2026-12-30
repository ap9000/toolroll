/**
 * An agent's question the person has settled already: the Lead picks where, Toolroll sends those words. A source is a line of
 * the plan the person approved, of the project's instructions, or a decision the person made in that project. Nothing the
 * Lead or an agent wrote is one, nor anything about work whose words came from outside. The answer quotes the source and adds
 * nothing, so it can't approve, allow or widen anything. What isn't settled, or was never the Lead's to settle, stays the
 * person's question. The person can change an answer: the agent gets their words as a correction.
 */
import { recordActionWhole } from "./action-ledger.js";
import { agentQuestion, answerAgentQuestion, type AgentQuestion } from "./agent-board.js";
import { agentName, leadFor, type LeadMay, type Told } from "./lead-may.js";
import { LEAD_ANSWER_ACTION } from "./lead-try-again.js";
import { personalInstructions } from "./project-knowledge.js";
import { verifiedMemoryDecision } from "./project-memory.js";
import { scanForSecrets } from "./secret-shapes.js";
import type { Store } from "./store.js";
import { writtenBy } from "./task-source.js";

export type SourceKind = "plan" | "instructions" | "decision" | "message";
/** `proof`: what must still be true of its record when the answer goes out. */
export type Source = { kind: Exclude<SourceKind, "message">; ref: string; words: string; proof: string };
export const SOURCE_WORDS: Record<SourceKind, string> = { message: "your message", plan: "the plan the person approved", instructions: "this project's instructions", decision: "a decision the person made for this project" };

const WORDS_MAX = 600, SOURCES_MAX = 60;
/** The person's, whatever a source says: permission and approval, secrets, money and limits, what the work covers, taking or
 * publishing a result, and anything that can't be taken back. Whole question, so one that mixes both is theirs too. */
const THE_PERSONS = /approv|permi|allow|authori[sz]|consent|sign[ -]?off|\bmay i\b|\bok(?:ay)?\b.*\bto\b|merg|releas|deploy|publish|\bship|\bpush\b|secret|password|passkey|token|credential|\bkeys?\b|\bpay|\bcosts?\b|budget|\bspend|\bpric|[$€£]|\blimits?\b|\bquota|delet|\bdrop\b|\bremov|overwrit|\breset\b|\binstall|\brun\b.*\bcommand|\baccept\b|\bscope\b|\bskip\b|\bdisabl|\bturn(?:ing)? off\b/iu;
const PERSONS_CHOICE = /\b(?:designs?|product|features?|ui|ux|layout|colou?rs?|fonts?|typography|branding|wording|reasoning effort|effort level)\b/iu;
const PERSONAL_ACTION = /\b(?:paid|billing|charg\w*|invoic\w*|fees?|usd|eur|dollars?|subscriptions?|upgrad\w*|credits?|caps?|ceilings?|access|grants?|network|sudo|chmod|prod(?:uction)?|bypass|waiv\w*|api ?keys?|auth ?tokens?|pr|pull requests?|commit\w*|migrat\w*|emails?|webhooks?|tags?|env|can i)\b|(?:^|[?.!;]\s*|\band )should i\b/iu;
export function isThePersons(question: string, key = ""): boolean {
  return [question, key].some(value => {
    const words = value.normalize("NFKC").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_\s-]+/g, " ").trim();
    return THE_PERSONS.test(words) || PERSONS_CHOICE.test(words) || PERSONAL_ACTION.test(words);
  });
}

const passages = (text: string | null | undefined) => text?.trim() ? [text.trim()] : [];

/** What the person has settled for this task, newest decision first. */
export function sourcesOf(store: Store, person: string, may: LeadMay & { ok: true }, task: string): Source[] {
  // The Lead's own task counts once the person approved its plan. A task from outside, or an agent's, never does.
  if (!["person", "lead"].includes(writtenBy(store, task))) return [];
  const found: Source[] = [], scope = store.getScope(task)!;
  if (scope.approvedBy === person && (scope.approvalBasis === "password" || scope.approvalBasis === "chat")) {
    for (const words of [...passages(scope.goal), ...scope.acceptance.map(one => one.statement)]) found.push({ kind: "plan", ref: task, words, proof: scope.digest });
  }
  for (const row of store.handle.prepare("SELECT * FROM project_decision WHERE repo=? AND status='active' AND decided_by=? AND recorded_by=? AND source_kind IN ('manual','conversation') ORDER BY id DESC LIMIT 40").all(may.repo, person, person)) {
    const one = verifiedMemoryDecision(row);
    if (one) found.push({ kind: "decision", ref: String(one.id), words: one.claim, proof: String(row["sha"]) });
  }
  const saved = store.handle.prepare("SELECT sha FROM project_knowledge WHERE repo=?").get(may.repo);
  if (saved) {
    for (const words of passages(personalInstructions(store, may.repo, person))) found.push({ kind: "instructions", ref: may.repo, words, proof: String(saved["sha"]) });
  }
  return found.filter(one => one.words.length <= WORDS_MAX && scanForSecrets(one.words).length === 0).slice(0, SOURCES_MAX);
}

/** Read again where the answer is saved: withdrawn, replaced or changed since, it settles nothing. */
function stillSettled(store: Store, person: string, may: LeadMay & { ok: true }, task: string, source: Source): boolean {
  return sourcesOf(store, person, may, task).some(one => one.kind === source.kind && one.ref === source.ref
    && one.proof === source.proof && one.words === source.words);
}

/** Answers one open question with a source's own words, in the caller's transaction, once `leadMay` said yes there. */
export function answerFromSource(store: Store, person: string, may: LeadMay & { ok: true }, at: { task: string; turn: number; draft: number; question: AgentQuestion; source: Source }, now: Date): Told {
  if (!stillSettled(store, person, may, at.task, at.source)) return { ok: false, message: "That source changed or was withdrawn, so it settles nothing. The question stays with the person." };
  return sendAnswer(store, person, may, at, now);
}

type Answer = { task: string; turn: number; draft: number; question: AgentQuestion; source: Source | { kind: "message"; ref: string; words: string } };
export function answerFromMessage(store: Store, person: string, may: LeadMay & { ok: true }, at: Omit<Answer, "source"> & { message: number; words: string }, now: Date): Told {
  return sendAnswer(store, person, may, { ...at, source: { kind: "message", ref: String(at.message), words: at.words } }, now);
}

function sendAnswer(store: Store, person: string, may: LeadMay & { ok: true }, at: Answer, now: Date): Told {
  const { task, question, source } = at, by = leadFor(person);
  if (!may.questions.some(one => one.id === question.id)) return { ok: false, message: "That question is closed." };
  if (isThePersons(question.question, question.key)) return { ok: false, message: "That question is the person's to answer." };
  const sent = answerAgentQuestion(store, { question: question.id, answer: source.kind === "message" ? source.words : `Settled already in ${SOURCE_WORDS[source.kind]}: "${source.words}" That is all it says. It approves or allows nothing else.`, author: by, at: now,
    file: (id, text) => store.fileSteerNote(id, by, text, now) });
  if (!sent.ok) return { ok: false, message: sent.reason === "closed" ? "The person answered it already." : "The agent no longer waits for this." };
  const { note } = sent;
  const said = `Answered ${agentName(store, task)} from ${source.kind === "message" ? "your message" : source.kind === "plan" ? "your plan" : source.kind === "instructions" ? "your project's instructions" : "your earlier decision"}: ${source.words}`;
  recordActionWhole(store.handle, { at: now.toISOString(), actor: String(by), repo: may.repo, taskId: task, runId: question.run, action: LEAD_ANSWER_ACTION, outcome: String(question.id), source: "work" },
    { kind: source.kind, ref: source.ref, words: source.words, note, turn: at.turn, card: at.draft });
  store.casLeadProposal(at.draft, "drafting", "confirmed", String(by), { ok: true, said, taskId: task, via: "lead", note, answered: question.id }, now);
  return { ok: true, said };
}

export type LeadAnswer = { question: number; task: string; asked: string; words: string; kind: SourceKind; at: string; by: string; note: number; card: number;
  /** What the person put in its place. `note`: null when the agent had finished, so it has to go back with the result. */
  changed: { words: string; at: string; note: number | null } | null };
const CHANGED = "lead answer changed";

/** The Lead's answer to this question, with where it came from and what the person changed it to. */
export function leadAnswerOf(store: Store, id: number): LeadAnswer | null {
  const question = agentQuestion(store, id), task = question === null ? null : store.externalIdFor(question.taskRef);
  if (question === null || task === null) return null;
  const row = (action: string) => store.handle.prepare("SELECT at, actor, detail FROM action_ledger WHERE task_id=? AND action=? AND outcome=? AND source='work' ORDER BY id DESC LIMIT 1").get(task, action, String(id));
  const saved = row(LEAD_ANSWER_ACTION), changed = row(CHANGED);
  if (!saved) return null;
  const { kind, words, note, card } = JSON.parse(String(saved["detail"])) as Pick<LeadAnswer, "kind" | "words" | "note" | "card">;
  const instead = changed && JSON.parse(String(changed["detail"])) as { words: string; note: number | null };
  return { question: id, task, asked: question.question, words, kind, at: String(saved["at"]), by: String(saved["actor"]), note, card,
    changed: instead ? { words: instead.words, note: instead.note, at: String(changed!["at"]) } : null };
}

/** The questions the Lead answered on these versions of one task, newest first. */
export const leadAnsweredOn = (store: Store, tasks: readonly string[], person?: string): number[] =>
  store.handle.prepare("SELECT outcome FROM action_ledger WHERE task_id IN (SELECT value FROM json_each(?)) AND action=? AND source='work' AND (? IS NULL OR actor=?) ORDER BY id DESC LIMIT 10")
    .all(JSON.stringify(tasks), LEAD_ANSWER_ACTION, person ?? null, person === undefined ? null : leadFor(person)).map(row => Number(row["outcome"]));

/** Where a new answer can go: to the agent, back with the result that still waits for the person, or nowhere any more. */
export function answerReaches(store: Store, task: string): "agent" | "result" | null {
  const state = store.getTask(task)?.state, ref = store.lookupRef(task);
  if (!state || !ref || state === "cancelled") return null;
  if (state !== "done") return "agent";
  return store.settledBy(ref.id) === null && store.handle.prepare("SELECT 1 FROM task_ref WHERE backend='built-in' AND revision_of=? LIMIT 1").get(task) === undefined ? "result" : null;
}
/** What goes back with the result: the person's words, after Toolroll's own name for the question. */
export const answerToSendBack = (store: Store, question: number): string =>
  `New answer to your question "${agentQuestion(store, question)?.key ?? ""}": ${leadAnswerOf(store, question)?.changed?.words ?? ""}`;

/** The person's own words in place of the Lead's answer, once. A working agent gets them as a correction. When it has
 * finished they are only saved here (`finished`), and the person sends the result back with them. */
export function correctLeadAnswer(store: Store, change: { question: number; words: string; person: string; at: Date; file: (task: string, note: string) => ReturnType<Store["fileSteerNote"]> }): { ok: true; task: string; finished: boolean } | { ok: false; message: string } {
  return store.transact(() => {
    const given = leadAnswerOf(store, change.question), words = change.words.trim();
    if (given === null) return { ok: false as const, message: "The Lead didn't answer that question." };
    if (given.changed) return { ok: false as const, message: "That answer was changed already." };
    if (words === "" || words.length > 1_500) return { ok: false as const, message: "Write an answer of up to 1500 characters." };
    if (scanForSecrets(words).length > 0) return { ok: false as const, message: "Your answer looks like it holds a key or a password. Leave it out." };
    const question = agentQuestion(store, change.question)!, reaches = answerReaches(store, given.task);
    if (reaches === null) return { ok: false as const, message: "This work is finished, so a new answer reaches nobody. Ask for the change as a new task." };
    let note: number | null = null;
    if (reaches === "agent") {
      const filed = change.file(given.task, `Correction to the answer you got to your question "${question.key}". The person decided: ${words}`);
      if (!filed.ok) return { ok: false as const, message: filed.problem ?? "Your answer couldn't be saved." };
      note = filed.id;
    }
    recordActionWhole(store.handle, { at: change.at.toISOString(), actor: change.person, repo: store.lookupRef(given.task)?.repo ?? null, taskId: given.task, runId: question.run, action: CHANGED, outcome: String(change.question), source: "work" }, { words, note });
    return { ok: true as const, task: given.task, finished: note === null };
  });
}
