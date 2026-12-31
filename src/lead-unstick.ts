/**
 * The lead's one more try at stuck work, before a person has to look. Only work that stopped after failing again and
 * again, or a plan that failed its checks, and once for each plan or planning round. It changes no plan, agent, hold,
 * limit or approval: the same work runs once more, and a person hears about it if that fails too.
 */

import { effectiveChatApproval } from "./chat-approval.js";
import { taskNeedsLive } from "./companion/phone-policy.js";
import { leadFor, waitsForPerson, workPaused } from "./lead-may.js";
import { MAX_PLAN_STRIKES, MAX_STRIKES } from "./claim.js";
import { LEAD_TRY_AGAIN_ACTION } from "./lead-try-again.js";
import type { VerifiedApprover } from "./principal.js";
import { planAgain, PLAN_AGAIN_ACTIONS, PLANNER_INCIDENT_KINDS, type Store } from "./store.js";

export function tryStuckWorkAgain(store: Store, who: VerifiedApprover, taskId: string, note: string | null, now: Date): { ok: true; said: string } | { ok: false; message: string } {
  const no = (message: string) => ({ ok: false as const, message });
  return store.transact(() => {
    const ref = store.lookupRef(taskId);
    if (store.isDemo() || ref === null || ref.repo === null || !who.repos.includes(ref.repo) || !store.accountCanAccess(who.name, ref.repo)) return no("That task is unavailable in your projects.");
    const incident = store.handle.prepare(`SELECT incident.id, incident.kind, run.id AS run, run.role, run.reason, t.filed_via
      FROM incident JOIN run ON run.id = incident.run JOIN task_ref t ON t.id=run.task_ref
      WHERE run.task_ref = ? AND incident.resolved_at IS NULL ORDER BY incident.id DESC LIMIT 1`).get(ref.id);
    if (/^flow:\d+:\d+$/.test(String(incident?.["filed_via"]))) return no("Ask the person to retry this step or review another workflow.");
    const planning = incident?.["role"] === "planner" && PLANNER_INCIDENT_KINDS.has(String(incident["kind"]));
    if (incident === undefined || (!planning && incident["kind"] !== "attempts-exhausted")) return no("Only work that stopped after failing several times can be tried again here. Tell the person what it needs.");
    // An agent that stopped with an error of its own is never run again without a person (claim.ts sealFailure).
    if (incident["reason"] === "agent-error") return no("The agent stopped with an error of its own, so a person decides. Say what it reported.");
    if (incident["reason"] === "tool-denied") return no("The agent's own settings blocked a tool it needed, so a person changes them or picks another agent. Say which tool.");
    if (incident["reason"] === "environment-blocked") return no("Something on this computer or in the project's setup stopped it, so a person fixes that first. Say what the agent reported.");
    if (store.applicableStopFor(Number(incident["run"])) !== null) return no("A person stopped this work, so a person resumes it.");
    if (taskNeedsLive(store, taskId, ref.repo) || !effectiveChatApproval(store, ref.repo, who.name).ok
      || workPaused(store, ref.id, now, Number(incident["id"])) || waitsForPerson(store, taskId, ref.id)) return no("This work is waiting for the person.");
    const scope = store.getScope(taskId);
    if (!planning && (scope === null || scope.approvedDigest !== scope.digest || !store.modeApprovalLive(ref.id, now))) return no("Its approval no longer stands, so a person approves it first.");
    const ended = store.getRun(Number(incident["run"]));
    if (ended === null || (planning ? ended.planningGeneration !== ref.planningGeneration : (ended.scopeDigest != null && ended.scopeDigest !== scope!.digest))) return no("The request changed after that stopped, so there is nothing to try again. Read the task again.");
    const round = planning ? `plan:${ended.planningGeneration}` : `build:${scope!.digest}`;
    if (store.handle.prepare("SELECT 1 FROM action_ledger WHERE task_id = ? AND action = ? AND outcome = ? LIMIT 1").get(taskId, LEAD_TRY_AGAIN_ACTION, round) !== undefined) {
      return no("You already tried this again once and it stopped again. Tell the person what is wrong and what you suggest.");
    }
    if (planning) {
      const again = planAgain(store, { taskId, incident: Number(incident["id"]), by: who.name, actor: `lead:${who.name}`, action: PLAN_AGAIN_ACTIONS.person, detail: { via: "lead" }, now });
      if (!again.ok) return no(again.message);
      for (let strike = 1; strike < MAX_PLAN_STRIKES; strike++) store.addPlanStrike(ref.id);
    } else {
      const again = store.requeueTask(taskId, who.name, now, undefined, undefined, { renewsFastStart: false });
      if (!again.ok) return no("This task changed. Read it again.");
      for (let strike = 1; strike < MAX_STRIKES; strike++) store.addStrike(ref.id);
    }
    store.recordAction({ at: now.toISOString(), actor: String(leadFor(who.name)), repo: ref.repo, taskId, runId: Number(incident["run"]), action: LEAD_TRY_AGAIN_ACTION, outcome: round, source: "work", ...(note === null || planning ? {} : { detail: note }) });
    store.addRunNote(Number(incident["run"]), "Toolroll", `The lead is trying this once more.${note === null || planning ? "" : ` Its suggestion: ${note}`} You'll hear about it if that fails too.`, now);
    return { ok: true as const, said: planning ? "Planning starts again, once." : "It's queued for one more try." };
  });
}
