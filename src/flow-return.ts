/**
 * Whether a card sent down a step's own path for a failure could come back to that step with nobody deciding. A step
 * that may have gone through takes that path only when it can't: otherwise the loop its author drew would send the same
 * thing again by itself (flow-steps.ts).
 *
 * Every way on counts, in this workflow and in any that starts a card when one arrives somewhere on the way. A step that
 * waits for a person ends the search, but for its time limit, which moves the card on alone.
 */
import { flowDefinitionOf } from "./flow-engine.js";
import { waysOn } from "./flow-reach.js";
import { startZone, triggerConfigOf } from "./flow-triggers.js";
import type { FlowDefinition, FlowStage } from "./flows.js";
import type { Store } from "./store.js";

/** The most workflows that follow others looked through; past it, the answer is that it can't be told. */
const FOLLOWERS = 1_000;

/** A step a card leaves only by a person's say, or its time limit. (A subagent may decide an approval by itself.) */
const waitsForPerson = (stage: FlowStage): boolean => stage.kind === "inbox" || stage.kind === "choose" || (stage.kind === "approval" && stage.subagent === undefined);

/** True as well when it can't be worked out: a drawing that can't be read, a way on to a step that isn't there. */
export function comesBackAlone(store: Store, flow: number, stage: FlowStage): boolean {
  if (stage.onFail === null) return false;
  const followers = store.flowFollowers(FOLLOWERS + 1).map(trigger => ({ flow: trigger.flow, config: triggerConfigOf(trigger) }));
  if (followers.length > FOLLOWERS || followers.some(one => one.config?.kind !== "flow")) return true;
  const drawings = new Map<number, FlowDefinition | null>();
  const drawingOf = (id: number): FlowDefinition | null => {
    if (!drawings.has(id)) { const row = store.getFlow(id); drawings.set(id, row === null ? null : flowDefinitionOf(row)); }
    return drawings.get(id)!;
  };
  const seen = new Set<string>(), next: { flow: number; step: string }[] = [{ flow, step: stage.onFail }];
  for (let at = next.pop(); at !== undefined; at = next.pop()) {
    const { flow: id, step } = at;
    if (id === flow && step === stage.id) return true;
    if (seen.has(`${id} ${step}`)) continue;
    seen.add(`${id} ${step}`);
    const here = drawingOf(id)?.stages.find(one => one.id === step);
    if (here === undefined) return true;
    for (const to of waitsForPerson(here) ? [here.limit?.to] : waysOn(here)) if (to != null) next.push({ flow: id, step: to });
    for (const { flow: other, config } of followers) {
      if (config?.kind !== "flow" || config.flow !== id || config.when !== step) continue;
      const drawing = drawingOf(other);
      if (drawing === null) return true;
      next.push({ flow: other, step: startZone(config, drawing) });
    }
  }
  return false;
}
