import type { Store } from "./store.js";
import type { LeadContextBundle } from "./contracts/lead-context.js";
import { ASSIGNMENT_STATUS_ACTION, LEAD_WAKE_STATES, parseAssignmentStatusEvent } from "./assignment-status.js";

export type CrewFact = {
  id?: number; stream?: string; task: string; active: string; state: string; result: number | null; decision: number | null;
  checks: string | null; run: number | null; action: string | null;
};

function postedEvent(outcome: unknown, stream: string, facts: readonly unknown[]): number | null {
  try {
    const prior = JSON.parse(String(outcome)) as Record<string, unknown>;
    const id = prior["event"];
    if (prior["stream"] === stream && typeof id === "number" && Number.isSafeInteger(id) && id > 0
        && JSON.stringify(prior["facts"]) === JSON.stringify(facts)) return id;
  } catch { /* Unknown history needs a post. */ }
  return null;
}

// The delivery cursor advances even for silent turns. Only an actual post advances the
// comparison for that person's thread and task. Titles, ages and model prose are never facts.
export function crewChanges(store: Store, thread: number, person: string, repos: readonly string[],
  events: readonly CrewFact[] | undefined, data: LeadContextBundle, firstAct: number) {
  const observations: readonly CrewFact[] = events ?? [...data.needsYou, ...data.rest.tasks].map(row => ({
    task: row.id, active: row.currentExecution, state: row.state, result: null,
    decision: row.decisions[0]?.id ?? null, checks: row.checks, run: null, action: null,
  }));
  const action = "crew update posted:" + thread;
  const previous = store.handle.prepare("SELECT outcome FROM action_ledger WHERE task_id=? AND actor=? AND action=? AND source='work' ORDER BY id DESC LIMIT 1");
  // Bound the proof of continuity. An old record, a gap or too many changes means we post.
  const statuses = store.handle.prepare(`SELECT id, outcome FROM action_ledger
    WHERE task_id=? AND actor=? AND action=? AND source='work' AND id>=? AND id<=? ORDER BY id LIMIT 40`);
  const actedOn = store.handle.prepare("SELECT 1 FROM task_act WHERE task_ref=? AND id>? AND account=? AND lead=1 LIMIT 1");
  const changed = [];
  let acted = false;
  for (const fact of observations) {
    const ref = store.lookupRef(fact.active);
    if (!ref?.repo || !repos.includes(ref.repo)) continue;
    if (actedOn.get(ref.id, firstAct, person)) acted = true;
    const state = store.getTask(fact.active)?.state;
    const decision = fact.decision === null ? null : store.getDecision(fact.decision);
    if (decision && decision.state !== "open") continue;
    if (state !== "failed" && !LEAD_WAKE_STATES.some(state => state === fact.state)) continue;
    const facts = [ref.id, state, fact.state, fact.run, fact.result, fact.checks, fact.decision, fact.action];
    const outcome = JSON.stringify({ facts, event: fact.id, stream: fact.stream });
    const last = previous.get(fact.task, person, action);
    if (last && fact.stream && fact.id && (fact.decision === null || decision)) {
      // The observed event can predate the post by a whole turn. Work may already have resumed.
      const prior = postedEvent(last["outcome"], fact.stream, facts);
      if (prior !== null) {
        const rows = statuses.all(fact.task, fact.stream, ASSIGNMENT_STATUS_ACTION, prior, fact.id);
        if (rows[0]?.["id"] === prior && rows.at(-1)?.["id"] === fact.id && rows.every(row => {
          const seen = parseAssignmentStatusEvent(String(row["outcome"]))?.assignment;
          return seen?.rootId === fact.task && seen.activeTaskId === fact.active && seen.state === fact.state
            && (seen.primaryAction?.target.decisionId ?? null) === fact.decision;
        })) continue;
      }
    }
    changed.push({ actor: person, action, taskId: fact.task, repo: ref.repo, runId: fact.run, outcome });
  }
  return { acted, changed };
}
