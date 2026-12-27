/**
 * What runs after a yes is what the yes was about: a "Person decides" or "Person chooses" visit keeps the build result it
 * asked about (`flow_send`), every step after it uses exactly that one, and a card whose result changed goes back and
 * asks again.
 */
import { currentActor } from "./actor.js";
import { flowAskedForStore, readFlowAsked, type AskedResult } from "./contracts/flow-send.js";
import type { FlowDefinition, FlowStage } from "./flows.js";
import { activeRemote } from "./remote-run.js";
import type { FlowCardRow, Store } from "./store.js";
import { taskWorkSummaryOf } from "./work-summary.js";

/** Who is answering, from trusted context (approval policy §1.7). */
export const decidingAuthority = () => currentActor()?.lead === true ? "lead" as const : activeRemote() !== null ? "remote" as const : "person" as const;

/** The runner a build made from code handed in from someone's computer is recorded under (candidate-materialize.ts). */
export const PROMOTED_BY = "candidate-promotion";
/** What a card says while a newer version of its result isn't finished. */
export const NEWER_COMING = "A newer version of this result isn't finished. You're asked when it is.";
const CHANGED = "The result changed";
const same = (one: AskedResult | null | undefined, other: AskedResult | null | undefined) => (one?.run ?? null) === (other?.run ?? null) && (one?.head ?? null) === (other?.head ?? null);
const asks = (stage: FlowStage | undefined) => stage?.kind === "approval" || stage?.kind === "choose";

/** The card's build as it stands now, in its newest version: null while that isn't finished, undefined for a card with no
 * build to look at (none was filed, or a person marked its task done). */
export function cardResult(store: Store, card: FlowCardRow, now: Date): AskedResult | null | undefined {
  const repo = card.primaryTask === null ? null : store.lookupRef(card.primaryTask)?.repo ?? null;
  const family = repo === null ? null : store.taskFamilyOf(card.primaryTask!, [repo], false);
  if (family === null) return undefined;
  const run = taskWorkSummaryOf(store, family.current.id, now, { principal: "operator", repos: [repo!] })?.resultRunId ?? null;
  return run === null ? (family.current.state === "done" ? undefined : null) : { run, head: store.getRun(run)?.headRevision ?? null };
}

/** The result a visit asked about, as it was kept; undefined when it kept none. */
function askedOf(store: Store, card: number, entry: number, stage: string): AskedResult | null | undefined {
  const kept = store.flowSend(card, entry);
  return kept === null || kept.stage !== stage ? undefined : readFlowAsked(kept.contentJson);
}

/**
 * A visit that asks a person, looked at before it asks and again as they answer: `ask` when the result is the one it is
 * about (kept the first time), `coming` while a newer version isn't finished, `changed` when it asks about another.
 */
export function visitStands(store: Store, card: FlowCardRow, stage: FlowStage, person: string, now: Date): "ask" | "coming" | "changed" {
  const result = cardResult(store, card, now), asked = askedOf(store, card.id, card.entry, stage.id);
  if (result === null) return "coming";
  if (asked !== undefined) return same(asked, result) ? "ask" : "changed";
  // Not kept yet: whoever opened the card since it came here saw this result only if it was finished by then.
  const finished = result === undefined ? null : store.getRun(result.run)?.finishedAt ?? null, came = store.flowCardEnteredAt(card.id);
  if (finished !== null && came !== null && finished > came) return "changed";
  if (stage.kind === "approval") store.recordFlowSend({ card: card.id, entry: card.entry, stage: stage.id, person, contentJson: flowAskedForStore(result ?? null) }, now);
  return "ask";
}

/** The refusal for an answer to a visit that no longer stands. */
export const staleAnswer = (stands: "coming" | "changed") => stands === "coming" ? NEWER_COMING : `${CHANGED} while this was waiting for you. Look again.`;

/** Ask again on a fresh visit, saying why. */
export function askAgain(store: Store, card: FlowCardRow, to: string, by: string | null, now: Date): boolean {
  return store.moveFlowCard(card.id, { to, outcome: "moved", actor: "flow", historyNote: `${CHANGED} ${by === null ? "while it waited" : `after ${by} approved it`}. Look again.`, expectEntry: card.entry }, now);
}

/** Why this visit asks again, to its person; null on a first ask. */
export function askedAgain(store: Store, card: FlowCardRow, person: string | null): string | null {
  const last = store.flowEvents(card.id).at(-1);
  if (last === undefined || last.actor !== "flow" || last.note?.startsWith(CHANGED) !== true) return null;
  return person === null ? last.note : toPerson(last.note, person);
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

/** What a step may use: the card's result, and whether a person said yes to exactly it. `back` when the yes was about another one. */
export type StepResult = { ok: true; result: AskedResult | null | undefined; person: boolean } | { ok: false; back: Yes };
export function resultForStep(store: Store, definition: FlowDefinition, card: FlowCardRow, now: Date): StepResult {
  const yeses = yesesOf(store, definition, card), yes = yeses[0], result = cardResult(store, card, now);
  // A build that is under way was filed on that yes already; what it makes is the next result.
  const building = card.task !== null && definition.stages.find(one => one.id === card.stage)?.kind === "task";
  if (yes === undefined || yes.stage === card.stage || building) return { ok: true, result, person: false };
  const askedAt = (one: Yes) => askedOf(store, card.id, one.entry, one.stage), asked = askedAt(yes);
  // A yes from before results were kept is asked for again, when there is a result to look at.
  if (asked === undefined ? result !== undefined : result === null || !same(asked, result)) return { ok: false, back: yes };
  return { ok: true, result, person: yeses.some(one => one.person && same(askedAt(one), result)) };
}

/** Send a card whose result changed back to where it was approved. Without that step in the drawing it waits, saying so. */
export function sendToLook(store: Store, definition: FlowDefinition, card: FlowCardRow, back: Yes, now: Date): boolean {
  if (asks(definition.stages.find(one => one.id === back.stage))) return askAgain(store, card, back.stage, back.by, now);
  const waiting = `${CHANGED} after ${back.by} approved it. Move the card to a step that asks for approval.`;
  if (card.waiting !== waiting) store.updateFlowCard(card.id, { waiting }, now);
  return false;
}

/** Whether the card's work holds code someone handed in from their own computer. */
export function handedIn(store: Store, card: FlowCardRow): boolean {
  const repo = card.primaryTask === null ? null : store.lookupRef(card.primaryTask)?.repo ?? null;
  const family = repo === null ? null : store.taskFamilyOf(card.primaryTask!, [repo], false);
  return family !== null && [family.root, family.current, ...family.versions].some(one => store.runsFor(one.refId).some(run => run.runner === PROMOTED_BY));
}
