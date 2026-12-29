import type { Store } from "./store.js";
import type { LeadContextBundle } from "./contracts/lead-context.js";
import { ASSIGNMENT_STATUS_ACTION, LEAD_WAKE_STATES, parseAssignmentStatusEvent } from "./assignment-status.js";

export type CrewFact = {
  id?: number; stream?: string; task: string; active: string; state: string; result: number | null; decision: number | null;
  checks: string | null; run: number | null; action: string | null;
};

// The delivery cursor advances even for silent turns. Only an actual post advances the
// comparison for that person's thread and task. Titles, ages and model prose are never facts.
export function crewChanges(store: Store, thread: number, person: string, repos: readonly string[],
  events: readonly CrewFact[] | undefined, data: LeadContextBundle, firstAct: number) {
  const facts: readonly CrewFact[] = events ?? [...data.needsYou, ...data.rest.tasks].map(row => ({
    task: row.id, active: row.currentExecution, state: row.state, result: null,
    decision: row.decisions[0]?.id ?? null, checks: row.checks, run: null, action: null,
  }));
  const action = "crew update posted:" + thread;
  const previous = store.handle.prepare("SELECT id, outcome FROM action_ledger WHERE task_id=? AND actor=? AND action=? AND source='work' ORDER BY id DESC LIMIT 1");
  const priorState = store.handle.prepare("SELECT outcome FROM action_ledger WHERE task_id=? AND actor=? AND action=? AND id>? AND id<? ORDER BY id DESC LIMIT 1");
  const actedOn = store.handle.prepare("SELECT 1 FROM task_act WHERE task_ref=? AND id>? AND account=? AND lead=1 LIMIT 1");
  const changed = [];
  let acted = false;
  for (const fact of facts) {
    const ref = store.lookupRef(fact.active);
    if (!ref?.repo || !repos.includes(ref.repo)) continue;
    if (actedOn.get(ref.id, firstAct, person)) acted = true;
    const state = store.getTask(fact.active)?.state;
    if (fact.decision !== null && store.getDecision(fact.decision)?.state !== "open") continue;
    if (state !== "failed" && !LEAD_WAKE_STATES.some(state => state === fact.state)) continue;
    const outcome = JSON.stringify([ref.id, state, fact.state, fact.run, fact.result, fact.checks, fact.decision, fact.action]);
    const last = previous.get(fact.task, person, action);
    if (last?.["outcome"] === outcome) {
      // A return to the same need after work resumed is a new interruption.
      if (!fact.stream || !fact.id) continue;
      const before = priorState.get(fact.task, fact.stream, ASSIGNMENT_STATUS_ACTION, Number(last["id"]), fact.id);
      const prior = before && parseAssignmentStatusEvent(String(before["outcome"]));
      if (!prior || prior.assignment.state === fact.state) continue;
    }
    changed.push({ actor: person, action, taskId: fact.task, repo: ref.repo, runId: fact.run, outcome });
  }
  return { acted, changed };
}
