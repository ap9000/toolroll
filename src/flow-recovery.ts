/**
 * What happens to a step Toolroll stopped in the middle of. The step's own row (flow_step_run) is the journal: it is
 * claimed in a short write before anything runs, held while it runs, and settled together with the card's move
 * (flow-steps.ts). A row that still says it runs past its hold was left by a worker that stopped:
 *
 * - a step that can run twice without harm (a draft, a sort, a test script) runs again, and the card says so;
 * - one that may have acted outside already (an email, a request that changes something, a script given a secret) never
 *   does: nobody can tell from here whether it did, so its person is asked to look, once, and the card waits there.
 *
 * Nothing here holds the database while something outside runs, and every time comes from the caller's clock.
 */
import { scaledMs } from "./flow-clock.js";
import { notifyPeople } from "./flow-people.js";
import { flowPersonOf } from "./flow-send.js";
import type { FlowStage } from "./flows.js";
import type { FlowCardRow, FlowRow, FlowStepRunRow, Store } from "./store.js";
import { callName, defaultRule } from "./subagent-tools.js";

/** How long a running step is its worker's own without a word from it; the worker says so again well within it. */
const HOLD_MS = 90_000;
const holdMs = (): number => Math.max(10_000, scaledMs(HOLD_MS));
export const heldUntil = (now: Date): Date => new Date(now.getTime() + holdMs());
/** A step claimed before steps were held (an older Toolroll) counts as left once no time limit could still be running. */
const UNHELD_MS = 75 * 60_000;
/** A step that stopped Toolroll this many times isn't tried again by itself: it may be what stops it. */
const STOPPED_LIMIT = 4;
/** How far back steps left by cards that moved on are looked for, and how many in one pass. */
const LEFT_SINCE_MS = 7 * 86_400_000, LEFT_LIMIT = 100;

/** What a run row keeps from the stop until it runs again, and what the card says while it does. */
const STOPPED = "Toolroll restarted.";
export const RUNNING_AGAIN = `${STOPPED} This step is running again.`;
export const stoppedBefore = (run: FlowStepRunRow | null): boolean => run?.state === "waiting" && run.result === STOPPED;

/** Keep a step held while `work` runs, on a timer of its own: a script may take an hour. */
export async function whileHeld<T>(store: Store, step: { card: number; entry: number; attempt: number }, clock: () => Date, work: () => Promise<T>): Promise<T> {
  // A database too busy to say so now is asked again at the next beat; the hold outlasts several.
  const beat = setInterval(() => { try { store.holdFlowStep(step.card, step.entry, step.attempt, heldUntil(clock())); } catch { /* the next beat */ } }, holdMs() / 6);
  beat.unref?.();
  try { return await work(); } finally { clearInterval(beat); }
}

/** Whether running a step again could do something outside a second time. A script counts as acting outside when it was
 * given something to act with (a saved secret, a browser); any other runs in a throwaway copy or an empty folder. */
function actsOutside(stage: FlowStage, card: Pick<FlowCardRow, "source">): boolean {
  const { kind, request } = stage;
  if (kind === "tool") return defaultRule({ name: stage.tool?.name ?? "", readOnly: false }).use !== "free";
  // A step that names an idempotency key is safe to send again: the service answers the first one.
  if (kind === "request") return request?.method !== "GET" && !Object.keys(request?.headers ?? {}).some(one => one.toLowerCase() === "idempotency-key");
  // An answer in a chat thread is queued once per visit by its own key (chat-inbox.ts replyInChannel).
  if (kind === "update") return card.source?.chat === undefined && (card.source?.kind === "github" || card.source?.kind === "linear");
  if (kind === "check") return (stage.secrets ?? []).length > 0 || stage.browser === true;
  return kind === "email";
}

/** What nobody can tell, where to look, and what to do then: after the words that say what went wrong. */
function cantTell(stage: FlowStage): string {
  const [did, look, again] = stage.kind === "email" ? ["the email went out", "Check your sent mail", "send it again"]
    : stage.kind === "update" ? ["the comment was posted", "Look at the issue", "post it again"]
    : stage.kind === "check" ? [`${stage.script} finished`, "Look at what it changes", "run it again"]
    : ["it went through", "Check there", "try again"];
  return `Toolroll can't tell whether ${did}. ${look}, then move the card on, or to another step and back to ${again}.`;
}

/** Leave a step to its person: it is over for this visit, the card waits where it is, and they hear once. False when it
 * isn't this try's to say any more. */
function askWhetherItRan(store: Store, flow: FlowRow, stage: FlowStage, step: { card: number; entry: number; attempt: number }, said: string, now: Date, kept: { log?: string | null; durationMs?: number } = {}): boolean {
  return store.transact(() => {
    if (!store.finishFlowStep(step.card, step.entry, { state: "failed", result: said, ...kept }, now, step.attempt)) return false;
    const card = store.getFlowCard(step.card);
    // A subagent's decision goes to the zone's person anyway (flow-engine.ts asks them, with these words).
    if (card === null || card.state !== "active" || card.entry !== step.entry || stage.kind === "approval") return true;
    store.updateFlowCard(card.id, { waiting: said }, now);
    notifyPeople(store, card, [flowPersonOf(card, flow)], null, { key: `cant-tell:${card.entry}`, subject: `Did ${stage.title} finish for “${card.title}”?`, body: said, attention: true }, now);
    return true;
  });
}

const isLeft = (run: FlowStepRunRow, now: Date): boolean => run.state === "running"
  && (run.nextAt === null ? Date.parse(run.startedAt) + UNHELD_MS : Date.parse(run.nextAt)) <= now.getTime();

/** Whether this card's step may be claimed now. False while its worker still has it, and once it is over for this visit
 * (its person was asked, so the card's words stay as they are). */
export function takeUpStep(store: Store, flow: FlowRow, stage: FlowStage, card: FlowCardRow, now: Date): boolean {
  const run = store.flowStepRun(card.id, card.entry);
  if (run === null || run.state === "waiting") return true;
  if (!isLeft(run, now)) return false;
  return store.transact(() => {
    // Read again under the write lock: its worker may have said it is still there, or another pass took it up.
    const still = store.flowStepRun(card.id, card.entry);
    if (still === null || still.attempts !== run.attempts || !isLeft(still, now)) return false;
    const step = { card: card.id, entry: card.entry, attempt: run.attempts };
    // A subagent's own tool calls are kept one by one (subagent_call): one it was making when Toolroll stopped.
    const calls = run.kind === "subagent" ? store.subagentCallsOn(card.id, card.entry).filter(one => one.state === "running") : [];
    for (const call of calls) store.moveSubagentCall(call.id, ["running"], { state: "failed", result: "Toolroll stopped while making this call, so nobody can tell whether it went through." }, now);
    const acted = calls.find(one => defaultRule({ name: one.action, readOnly: false }).use !== "free");
    if (acted !== undefined) { askWhetherItRan(store, flow, stage, step, `Toolroll stopped while ${callName(acted.tool, acted.action)} was being used. ${cantTell(stage)}`, now); return false; }
    if (actsOutside(stage, card)) { askWhetherItRan(store, flow, stage, step, `Toolroll stopped in the middle of this step. ${cantTell(stage)}`, now); return false; }
    if (run.attempts >= STOPPED_LIMIT) {
      askWhetherItRan(store, flow, stage, step, `Toolroll stopped ${run.attempts} times in the middle of this step, so it isn't trying again. Look at the step, then move the card to another step and back.`, now);
      return false;
    }
    return store.finishFlowStep(card.id, card.entry, { state: "waiting", result: STOPPED, nextAt: now.toISOString() }, now, run.attempts);
  });
}

/** Close the steps left running by cards that moved on meanwhile: their tasks stop counting as busy. */
export function closeLeftSteps(store: Store, now: Date): void {
  for (const run of store.leftFlowSteps(new Date(now.getTime() - LEFT_SINCE_MS), LEFT_LIMIT)) {
    if (isLeft(run, now)) store.finishFlowStep(run.card, run.entry, { state: "failed", result: "Toolroll stopped in the middle of this step, and the card has moved on since." }, now, run.attempts);
  }
}
