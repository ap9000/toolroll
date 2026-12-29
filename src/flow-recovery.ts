/**
 * What happens to a step Toolroll stopped in the middle of. The step's own row (flow_step_run) is the journal: it is
 * claimed in a short write before anything runs, held while it runs, and settled together with the card's move
 * (flow-steps.ts). A row that still says it runs past its hold was left by a worker that stopped:
 *
 * - a step that can run twice without harm (a draft, a sort, a look-up) runs again, and the card says so;
 * - one that may have acted outside already (an email, a request that changes something, any script) never does: nobody
 *   can tell from here whether it did, so its person is asked to look, once, and the card waits there.
 *
 * Nothing here holds the database while something outside runs, and every time comes from the caller's clock.
 */
import { FAILED_TRY_SUFFIX } from "./helper-question.js";
import { STOPPED_LIMIT } from "./flow-hold.js";
import { flowDefinitionOf } from "./flow-engine.js";
import { notifyPeople } from "./flow-people.js";
import { flowPersonOf } from "./flow-send.js";
import type { FlowStage } from "./flows.js";
import type { FlowCardRow, FlowRow, FlowStepKind, FlowStepRunRow, Store } from "./store.js";
import { callName, MAY_HAVE_ACTED, onlyReads } from "./subagent-tools.js";

/** A step claimed before steps were held (an older Toolroll) counts as left once no time limit could still be running. */
const UNHELD_MS = 75 * 60_000;
/** How far back steps left by cards that moved on are looked for, and how many in one pass. */
const LEFT_SINCE_MS = 7 * 86_400_000, LEFT_LIMIT = 100;

/** What a run row keeps from the stop until it runs again, and what the card says while it does. */
const STOPPED = "Toolroll restarted.";
export const RUNNING_AGAIN = `${STOPPED} This step is running again.`;
/** The tries of a step that ended by themselves and are tried again, before its person hears. */
export const TRIES = 3;
/** What a run keeps between tries, in its own words: how many times in a row Toolroll stopped in the middle of it, and
 * how many tries failed. `attempts` tells neither: it counts every start, those after a question too. */
export const stopsOf = (run: FlowStepRunRow | null): number => run?.result?.startsWith(STOPPED) !== true ? 0 : Number(/It stopped (\d+) times/.exec(run.result)?.[1] ?? 1);
export const failedTries = (run: FlowStepRunRow | null): number => Number(FAILED_TRY_SUFFIX.exec(run?.result ?? "")?.[1] ?? 0);
export const withTries = (said: string, failed: number): string => failed === 0 ? said : `${said} (Try ${failed} of ${TRIES} didn't work.)`;
const stoppedWords = (times: number, failed: number): string => withTries(times === 1 ? STOPPED : `${STOPPED} It stopped ${times} times in a row in this step.`, failed);

/** The step a run is of, as far as it can still be told: `stage` is null when the drawing changed since the run began, and
 * then only what kind of step was running (`kind`) says what it may have done. */
export type StepRan = { kind: FlowStepKind; script: string | null; stage: FlowStage | null };
export const stepRan = (kind: FlowStepKind, stage: FlowStage): StepRan => ({ kind, script: stage.script, stage });
function ranOf(flow: FlowRow, run: FlowStepRunRow): StepRan & { title: string; decides: boolean } {
  const drawn = flowDefinitionOf(flow)?.stages.find(one => one.id === run.stage) ?? null;
  return { kind: run.kind, script: run.script, stage: flow.updatedAt <= run.startedAt ? drawn : null, title: drawn?.title ?? "a step", decides: drawn?.kind === "approval" };
}

/** Whether running a step again could do something outside a second time. Any script could: it reaches the network, and
 * the computer's own sign-ins, whether or not it names a secret. */
export function actsOutside(store: Store, repo: string, ran: StepRan, card: Pick<FlowCardRow, "source">): boolean {
  const { kind, stage } = ran, request = stage?.request;
  // Only a tool that says it only reads does: a name can't tell (get_or_create_customer).
  if (kind === "tool") return stage?.tool == null || !onlyReads(store, repo, stage.tool.server, stage.tool.name);
  // A step that names an idempotency key is safe to send again: the service answers the first one.
  if (kind === "request") return request == null || (request.method !== "GET" && !Object.keys(request.headers).some(one => one.toLowerCase() === "idempotency-key"));
  // An answer in a chat thread is queued once per visit by its own key (chat-inbox.ts replyInChannel).
  if (kind === "update") return card.source?.chat === undefined && (card.source?.kind === "github" || card.source?.kind === "linear");
  return kind === "check" || kind === "email";
}

/** What nobody can tell and where to look: after the words that say what went wrong. */
const unsureOf = (ran: StepRan): { did: string; may: string; look: string; again: string } => ran.kind === "email" ? { did: "the email went out", may: "the email may have gone out", look: "Check your sent mail", again: "send it again" }
  : ran.kind === "update" ? { did: "the comment was posted", may: "the comment may have been posted", look: "Look at the issue", again: "post it again" }
  : ran.kind === "check" ? { did: `${ran.script ?? "the script"} finished`, may: `${ran.script ?? "the script"} may have finished`, look: "Look at what it changes", again: "run it again" }
  : { did: "it went through", may: "it may have gone through", look: `Look in ${ran.kind === "tool" ? ran.stage?.tool?.server ?? "the tool it used" : ran.stage?.request == null ? "the place it calls" : new URL(ran.stage.request.url).host}`, again: "try again" };
const TO_MOVE = "then use Move on the card: to the next step if it did, or to another step and back to";
export function cantTell(ran: StepRan): string {
  const { did, look, again } = unsureOf(ran);
  return `Toolroll can't tell whether ${did}. ${look}, ${TO_MOVE} ${again}.`;
}
/** The same where the card is going on (the step's own path for a failure, a card moved since): nothing to do but look. */
export function mayHaveActed(ran: StepRan): string {
  const { may, look } = unsureOf(ran);
  return `No clear answer came, so ${may}. ${look}.`;
}

/** Leave a step to its person: it is over for this visit, the card waits where it is, and they hear once. False when it
 * isn't this try's to say any more. */
export function askWhetherItRan(store: Store, step: { card: number; entry: number; attempt: number; title: string; decides: boolean }, said: string, now: Date, kept: { log?: string | null; durationMs?: number } = {}): boolean {
  return store.transact(() => {
    if (!store.finishFlowStep(step.card, step.entry, { state: "failed", result: said, ...kept }, now, step.attempt)) return false;
    const card = store.getFlowCard(step.card), flow = card === null ? null : store.getFlow(card.flow);
    if (card === null || flow === null) return true;
    const here = card.state === "active" && card.entry === step.entry;
    // A subagent's decision goes to the zone's person anyway (flow-engine.ts asks them, with these words).
    if (here && step.decides) return true;
    if (here) store.updateFlowCard(card.id, { waiting: said }, now);
    notifyPeople(store, card, [flowPersonOf(card, flow)], null, { key: `cant-tell:${step.entry}`, subject: `Did ${step.title} finish for “${card.title}”?`, body: said, attention: true }, now);
    return true;
  });
}

const isLeft = (run: FlowStepRunRow, now: Date): boolean => run.state === "running"
  && (run.nextAt === null ? Date.parse(run.startedAt) + UNHELD_MS : Date.parse(run.nextAt)) <= now.getTime();

/** Take up a step whose worker stopped, by what was running then: it runs again (true), or it is over and its person was
 * asked, or told when the card has moved on. */
function takeUp(store: Store, run: FlowStepRunRow, now: Date): boolean {
  return store.transact(() => {
    // Read again under the write lock: its worker may have said it is still there, or another pass took it up.
    const still = store.flowStepRun(run.card, run.entry), card = store.getFlowCard(run.card), flow = card === null ? null : store.getFlow(card.flow);
    if (still === null || still.attempts !== run.attempts || !isLeft(still, now) || card === null || flow === null) return false;
    const ran = ranOf(flow, still), here = card.state === "active" && card.entry === still.entry && flow.state === "active";
    const step = { card: card.id, entry: still.entry, attempt: still.attempts, title: ran.title, decides: ran.decides };
    const tell = (what: string, unsure: string) => { askWhetherItRan(store, step, `Toolroll stopped ${what}${here ? "" : ", and the card has moved on since"}. ${unsure}`, now); return false; };
    // A subagent's own tool calls are kept one by one (subagent_call): one it was making when Toolroll stopped.
    const calls = still.kind === "subagent" ? store.subagentCallsOn(card.id, still.entry).filter(one => one.state === "running" && one.undoOf === null) : [];
    for (const call of calls) store.moveSubagentCall(call.id, ["running"], { state: "failed", result: `Toolroll stopped while making this call. ${MAY_HAVE_ACTED}` }, now);
    const acted = calls.find(one => !onlyReads(store, flow.repo, one.tool, one.action));
    if (acted !== undefined) {
      const look = `Look in ${acted.tool}`;
      return tell(`while ${callName(acted.tool, acted.action)} was being used`, here ? `Toolroll can't tell whether it went through. ${look}, ${TO_MOVE} try again.` : `No clear answer came, so it may have gone through. ${look}.`);
    }
    if (actsOutside(store, flow.repo, ran, card)) return tell("in the middle of this step", here ? cantTell(ran) : mayHaveActed(ran));
    if (!here) { store.finishFlowStep(card.id, still.entry, { state: "failed", result: "Toolroll stopped in the middle of this step, and the card has moved on since." }, now, still.attempts); return false; }
    const stops = stopsOf(still) + 1;
    if (stops >= STOPPED_LIMIT) {
      askWhetherItRan(store, step, `Toolroll stopped ${stops} times in a row in the middle of this step, so it isn't trying again. Look at the step, then use Move on the card: to another step and back.`, now);
      return false;
    }
    return store.finishFlowStep(card.id, still.entry, { state: "waiting", result: stoppedWords(stops, failedTries(still)), nextAt: now.toISOString() }, now, still.attempts);
  });
}

/** Whether this card's step may be claimed now. False while its worker still has it, and once it is over for this visit
 * (its person was asked, so the card's words stay as they are). */
export function takeUpStep(store: Store, card: FlowCardRow, now: Date): boolean {
  const run = store.flowStepRun(card.id, card.entry);
  if (run === null || run.state === "waiting") return true;
  return isLeft(run, now) && takeUp(store, run, now);
}

/** Close the steps left running by cards that moved on meanwhile: their tasks stop counting as busy. */
export function closeLeftSteps(store: Store, now: Date): void {
  for (const run of store.leftFlowSteps(new Date(now.getTime() - LEFT_SINCE_MS), LEFT_LIMIT)) if (isLeft(run, now)) takeUp(store, run, now);
}
