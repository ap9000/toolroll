/**
 * What runs after a yes is what the yes was about: a "Person decides" or "Person chooses" visit keeps the build result it
 * asked about (`flow_send`), every step after it uses exactly that one, and a card whose result changed goes back and
 * asks again.
 */
import { currentActor } from "./actor.js";
import { flowAskedForStore, readFlowAsked, type AskedResult } from "./contracts/flow-send.js";
import type { FlowDefinition, FlowStage } from "./flows.js";
import { remoteWords } from "./remote-run.js";
import type { FlowCardRow, Store } from "./store.js";

/** Who is answering, from trusted context (approval policy §1.7). */
export const decidingAuthority = () => currentActor()?.lead === true || currentActor()?.grok === true ? "lead" as const : remoteWords() ? "remote" as const : "person" as const;

/** For a card, a note or a step's words: a person's own only when the caller knows a person wrote them, and nothing else is acting. */
export const ownWords = (person: boolean): { words?: "own" } => person && decidingAuthority() === "person" ? { words: "own" } : {};

/** The runner a build made from code handed in from someone's computer is recorded under (candidate-materialize.ts). */
export const PROMOTED_BY = "candidate-promotion";
/** What a card says while a newer version of its result can still finish. */
export const NEWER_COMING = "A newer version of this result is still being made.";
const OLDER_STANDS = "The newest attempt made no result, so this is about the one before it.";
const CHANGED = "The result changed";
const same = (one: AskedResult | null, other: AskedResult | null) => one?.run === other?.run && one?.head === other?.head;
const asks = (stage: FlowStage | undefined) => stage?.kind === "approval" || stage?.kind === "choose";

/** The versions of a card's build, newest first; none for a card nothing was built for. */
function versionsOf(store: Store, card: FlowCardRow) {
  const repo = card.primaryTask === null ? null : store.lookupRef(card.primaryTask)?.repo ?? null;
  return repo === null ? [] : [...store.taskFamilyOf(card.primaryTask!, [repo], false)?.versions ?? []].reverse();
}

/** A card's build as it stands: the newest commit it made (null: none), whether a newer one can still finish, and whether
 * a newer attempt ended without one. */
export type CardBuild = { result: AskedResult | null; coming: boolean; older: boolean };
export function cardBuild(store: Store, card: FlowCardRow): CardBuild {
  const versions = versionsOf(store, card), newest = versions[0];
  const attempts = versions.flatMap(one => store.runsFor(one.refId).filter(run => run.role === "builder" && run.finishedAt !== null));
  const made = attempts.find(run => (run.outcome === "built" || run.outcome === "no-change") && run.headRevision !== null);
  return { result: made === undefined ? null : { run: made.id, head: made.headRevision! }, coming: newest?.state === "queued" || newest?.state === "running",
    older: made !== undefined && (made !== attempts[0] || (made.taskRef !== newest!.refId && newest!.state !== "done")) };
}

/** The result a visit asked about, as it was kept; undefined when it kept none. */
function askedOf(store: Store, card: number, entry: number, stage: string): AskedResult | null | undefined {
  const kept = store.flowSend(card, entry);
  return kept === null || kept.stage !== stage ? undefined : readFlowAsked(kept.contentJson);
}

/**
 * A visit that asks a person, looked at before it asks and again as they answer: `ask` when the result is the one it is
 * about (kept the first time), `coming` while a newer version can still finish, `changed` when it asks about another.
 */
export function visitStands(store: Store, card: FlowCardRow, stage: FlowStage, person: string, now: Date): "ask" | "coming" | "changed" {
  const { result, coming } = cardBuild(store, card), asked = askedOf(store, card.id, card.entry, stage.id);
  if (coming) return "coming";
  if (asked !== undefined) return same(asked, result) ? "ask" : "changed";
  // Not kept yet: whoever opened the card since it came here saw this result only if it was finished by then.
  const finished = result === null ? null : store.getRun(result.run)?.finishedAt ?? null, came = store.flowCardEnteredAt(card.id);
  if (finished !== null && came !== null && finished > came) return "changed";
  if (stage.kind === "approval") store.recordFlowSend({ card: card.id, entry: card.entry, stage: stage.id, person, contentJson: flowAskedForStore(result) }, now);
  return "ask";
}

/** The refusal for an answer to a visit that no longer stands. */
export const staleAnswer = (stands: "coming" | "changed") => stands === "coming" ? NEWER_COMING : `${CHANGED} while this was waiting for you. Look again.`;

/** Ask again on a fresh visit, saying why. */
export function askAgain(store: Store, card: FlowCardRow, to: string, by: string | null, now: Date): boolean {
  return store.moveFlowCard(card.id, { to, outcome: "moved", actor: "flow", historyNote: `${CHANGED} ${by === null ? "while it waited" : `after ${by} approved it`}. Look again.`, expectEntry: card.entry }, now);
}

/** Whether this visit asks again because the result changed. */
export function asksAgain(store: Store, card: FlowCardRow): boolean {
  const last = store.flowEvents(card.id).at(-1);
  return last !== undefined && last.actor === "flow" && last.note?.startsWith(CHANGED) === true;
}
/** What a person should know about the result before they answer: why it's asked again, and that a newer attempt made
 * none. Empty on an ordinary first ask. */
export function askedAbout(store: Store, card: FlowCardRow, person: string | null): string {
  const note = asksAgain(store, card) ? store.flowEvents(card.id).at(-1)!.note! : null;
  return [...(note === null ? [] : [person === null ? note : toPerson(note, person)]), ...(cardBuild(store, card).older ? [OLDER_STANDS] : [])].join(" ");
}
/** The same words, read by the one who approved it. */
export const toPerson = (said: string, person: string): string => said.replace(`${CHANGED} after ${person} approved`, `${CHANGED} after you approved`);

type Yes = { stage: string; by: string; person: boolean; entry: number };
/** The yeses the card stands behind, newest first: every one since it was last built or sent back. */
function yesesOf(store: Store, definition: FlowDefinition, card: FlowCardRow): Yes[] {
  const kindOf = (id: string | null) => definition.stages.find(one => one.id === id)?.kind ?? null;
  const events = store.flowEvents(card.id), found: Yes[] = [];
  // Every move is one event and one visit: the event at `entry` is the one that left visit `entry`.
  for (let entry = events.length - 1; entry > 0; entry--) {
    const event = events[entry]!;
    if (kindOf(event.fromStage) === "task" || event.outcome === "sent-back") break;
    if (event.outcome === "approved" || (event.outcome === "moved" && event.actor !== "flow" && kindOf(event.fromStage) === "choose")) {
      found.push({ stage: event.fromStage!, by: event.actor, person: event.authority === "person", entry });
    }
  }
  return found;
}

/** What a step may use: the card's result, and whether a person said yes to exactly it. `back` when the yes was about
 * another one; without it, a newer version can still finish and the step waits for that. */
export type StepResult = { ok: true; build: CardBuild; person: boolean } | { ok: false; back: Yes | null };
export function resultForStep(store: Store, definition: FlowDefinition, card: FlowCardRow): StepResult {
  const yeses = yesesOf(store, definition, card), yes = yeses[0], build = cardBuild(store, card);
  // A build that is under way was filed on that yes already; what it makes is the next result.
  const building = card.task !== null && definition.stages.find(one => one.id === card.stage)?.kind === "task";
  if (yes === undefined || yes.stage === card.stage || building) return { ok: true, build, person: false };
  if (build.coming) return { ok: false, back: null };
  const askedAt = (one: Yes) => askedOf(store, card.id, one.entry, one.stage), asked = askedAt(yes);
  const isResult = (one: AskedResult | null | undefined) => one !== undefined && same(one, build.result);
  // A yes from before results were kept is asked for again, when there is a result to look at.
  if (asked === undefined ? build.result !== null : !isResult(asked)) return { ok: false, back: yes };
  return { ok: true, build, person: yeses.some(one => one.person && isResult(askedAt(one))) };
}

/** Send a card whose result changed back to where it was approved. Without that step in the drawing, or while a newer
 * version can still finish, it waits, saying so. */
export function sendToLook(store: Store, definition: FlowDefinition, card: FlowCardRow, back: Yes | null, now: Date): boolean {
  if (back === null) { if (card.waiting !== NEWER_COMING) store.updateFlowCard(card.id, { waiting: NEWER_COMING }, now); return false; }
  if (asks(definition.stages.find(one => one.id === back.stage))) return askAgain(store, card, back.stage, back.by, now);
  const waiting = `${CHANGED} after ${back.by} approved it. Move the card to a step that asks for approval.`;
  if (card.waiting !== waiting) store.updateFlowCard(card.id, { waiting }, now);
  return false;
}

/** What holds a step with a saved secret from code someone handed in from their own computer: a person looks at it first.
 * Null when nobody did hand any in. */
export function handedInHold(store: Store, definition: FlowDefinition, card: FlowCardRow, stage: FlowStage): string | null {
  if (!versionsOf(store, card).some(one => store.runsFor(one.refId).some(run => run.runner === PROMOTED_BY))) return null;
  return `Someone handed in code for this result, and ${stage.title} uses a saved secret. ${definition.stages.some(asks) ? "Move the card to a step that asks for approval." : "Add an approval step before it, then move the card there."}`;
}
