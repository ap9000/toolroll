import { isProviderId, MONEY_CAPABILITIES } from "./provider.js";
import type { AuthMode } from "./keys.js";
import type { WorkflowDraft } from "./contracts/workflow-draft.js";
import { scaledMs } from "./flow-clock.js";
import { notifyPeople } from "./flow-people.js";
import { flowDigest, readFlowDefinition } from "./flows.js";
import type { FlowCardRow, Store } from "./store.js";

export function runTasks(store: Store, card: number) {
  return store.handle.prepare("SELECT task_id FROM flow_step_task WHERE card=? ORDER BY entry, task_id LIMIT 65")
    .all(card).map(row => String(row["task_id"]));
}

export function canCapSpend(provider: string) {
  return isProviderId(provider) && MONEY_CAPABILITIES[provider].nativeDollarCapFlag !== null;
}

type Decision = { tasks: string[]; allowances?: Record<number, { ceiling: number; cap: number }> };
function journal(store: Store, card: number) {
  return store.handle.prepare("SELECT stage,decision_json FROM flow_step_run WHERE card=? ORDER BY entry LIMIT 65")
    .all(card) as unknown as { stage: string; decision_json: string | null }[];
}

export function workflowAllowances(visits: { decision_json: string | null }[]) {
  const all: NonNullable<Decision["allowances"]> = {};
  for (const visit of visits) if (visit.decision_json) {
    const decision: Decision = JSON.parse(visit.decision_json);
    Object.assign(all, decision.allowances);
  }
  return all;
}

type CostRow = { paid: number | null; cost_unknown: number; billing: string | null; finished_at: string | null };

export function workflowCharge(row: CostRow, ceiling?: number) {
  // Unknown usage can already carry a synthetic dollar amount from the provider gateway.
  if (!row.cost_unknown && row.paid !== null) return { amount: row.paid, unknown: false };
  if (row.billing === "subscription") return { amount: 0, unknown: false };
  if (!row.finished_at) return { amount: row.paid, unknown: !!row.cost_unknown };
  return { amount: Math.max(ceiling ?? 0, row.paid ?? 0), unknown: true };
}

export function adoptedWorkflowCap(store: Store, taskRef: number, run: number) {
  const row = store.handle.prepare("SELECT filed_via FROM task_ref WHERE id=?").get(taskRef);
  const match = /^flow:(\d+):(\d+)$/.exec(String(row?.["filed_via"]));
  const card = match && store.getFlowCard(Number(match[2]));
  const cap = card && workflowAllowances(journal(store, card.id))[run]?.cap;
  return cap ? cap / 1e6 : undefined;
}

export const unknownCost = "A run’s cost is unknown.";

type SpendRow = CostRow & { task_id: string; ref: number | null; id: number | null; parent_run: number | null; lease_id: string;
  provider: string; provider_started_at: string | null };
/** Money held for one open run: what it and its helpers have paid, and what its open helpers may still pay. */
type Family = { ceiling: number; paid: number; known: boolean; helpers: number };

/** The outermost open run on this run's lease that holds money. A repair or a planner's helper spends from it. */
function lenderOf(byId: ReadonlyMap<number | null, SpendRow>, row: SpendRow, resume?: number) {
  let lender: SpendRow | undefined;
  for (let at = row; at.parent_run !== null;) {
    const parent = byId.get(at.parent_run);
    if (!parent || parent.id! >= at.id! || parent.lease_id !== row.lease_id) break;
    if (parent.id !== resume && parent.provider_started_at && !parent.finished_at && canCapSpend(parent.provider)) lender = parent;
    at = parent;
  }
  return lender;
}

export function workflowSpending(store: Store, card: FlowCardRow, caps: WorkflowDraft["caps"], resume?: number) {
  const visits = journal(store, card.id);
  const holds = workflowAllowances(visits);
  const acknowledged: number[] = JSON.parse(card.outputs["__unknownCosts"] ?? "[]");
  const unknown: number[] = [];
  const counted: number[] = [];
  const tasks = new Set<string>();
  const started = new Set<string>();
  let runs = 0, paid = 0, reserved = 0;
  // Stop at the approved history size even if a task has many attempts that never reached a provider.
  const rows = store.handle.prepare(`SELECT t.task_id,ref.id AS ref,r.id,r.parent_run,r.lease_id,r.cost_unknown,r.provider,r.provider_started_at,r.finished_at,
      coalesce(round(r.cost_usd * 1000000), s.microusd) AS paid,coalesce(s.billing,r.auth_mode) billing
    FROM (SELECT task_id FROM flow_step_task WHERE card=? ORDER BY entry,task_id LIMIT 65) t
    LEFT JOIN task_ref ref ON ref.backend='built-in' AND ref.external_id=t.task_id
    LEFT JOIN run r ON r.id IN (SELECT id FROM run WHERE task_ref=ref.id ORDER BY id DESC LIMIT 66)
    LEFT JOIN run_spend s ON s.run=r.id`).all(card.id) as unknown as SpendRow[];
  const byId = new Map(rows.map(row => [row.id, row]));
  const families = new Map<number, Family>();
  const history = new Map<string, number>();
  const familyOf = (id: number) => {
    let family = families.get(id);
    if (!family) families.set(id, family = { ceiling: holds[id]?.ceiling ?? caps.spendMicrousd, paid: 0, known: false, helpers: 0 });
    return family;
  };
  for (const row of rows) {
    const id = row.task_id;
    if (row.ref == null) return { reason: "A task is missing." };
    tasks.add(id);
    const attempts = (history.get(id) ?? 0) + 1;
    if (attempts >= 66) return { reason: "This task has too many attempts to verify its spending." };
    history.set(id, attempts);
    if (!row.provider_started_at || row.id === null) continue;
    started.add(id);
    if (row.id !== resume) runs++;
    const run = row.id;
    const hold = holds[run];
    const charge = workflowCharge(row, hold?.ceiling);
    if (charge.unknown && row.finished_at) {
      if (hold) counted.push(run);
      else if (!acknowledged.includes(run)) unknown.push(run);
    }
    const cost = charge.amount ?? 0;
    if (!Number.isSafeInteger(cost) || cost < 0) return { reason: "Check the reported cost before continuing." };
    paid += cost;
    const lender = lenderOf(byId, row, resume);
    if (lender) familyOf(lender.id!).paid += cost;
    // Only unfinished runs hold money. Recovery closes a crashed run with the same terminal stamp.
    if (!row.finished_at && row.id !== resume && canCapSpend(row.provider)) {
      const ceiling = hold?.ceiling ?? caps.spendMicrousd;
      if (!Number.isSafeInteger(ceiling) || ceiling <= 0) return { reason: "Check the spending limit before continuing." };
      if (lender) familyOf(lender.id!).helpers += Math.max(0, ceiling - cost);
      else {
        const family = familyOf(run);
        family.paid += cost;
        family.known = charge.amount !== null;
      }
    }
  }
  const free = (family: Family) => Math.max(0, family.ceiling - family.paid);
  for (const family of families.values()) reserved += free(family);
  const child = resume === undefined ? undefined : byId.get(resume);
  const lender = child && lenderOf(byId, child, resume);
  const family = lender && familyOf(lender.id!);
  // A parent whose own cost isn't in yet may still use all of its share, so it lends nothing.
  const allowance = family && (family.known ? free(family) - family.helpers + Math.min(0, caps.spendMicrousd - paid - reserved) : 0);
  const rounds = visits.filter(r => r.stage === card.stage).length;
  return { tasks, started, rounds, runs, paid, reserved, allowance, counted, unknown: unknown.sort((a, b) => a - b), acknowledged };
}

/** `wait`: only other runs are in the way, so nobody has to do anything. It clears when they finish. */
export function budget(store: Store, card: FlowCardRow, caps: WorkflowDraft["caps"], count: number, now: Date, dispatch?: string, resume?: number):
  { reason: string; wait?: true; perTask?: undefined } | { reason?: undefined; perTask: number } {
  const spending = workflowSpending(store, card, caps, resume);
  if (spending.reason !== undefined) return { reason: spending.reason };
  const { tasks, started, rounds, paid, reserved, unknown, allowance } = spending;
  let { runs } = spending;
  if (unknown.length) return { reason: unknownCost };
  if (dispatch && !tasks.has(dispatch)) return { reason: "This task is no longer in the workflow." };
  for (const id of tasks) if (id !== dispatch && !started.has(id)) runs++;
  if (card.entry > caps.steps) return { reason: `The workflow allows ${caps.steps} steps.` };
  if (rounds > caps.rounds) return { reason: `This step allows ${caps.rounds} rounds.` };
  if (now.getTime() >= Date.parse(card.createdAt) + scaledMs(caps.minutes * 60_000)) return { reason: `The ${caps.minutes}-minute limit was reached.` };
  if (count > caps.parallel) return { reason: `Only ${caps.parallel} tasks can start together.` };
  if (runs + count > caps.runs) return { reason: `Starting ${count} more would exceed ${caps.runs} agent runs.` };
  if (paid + count > caps.spendMicrousd) return { reason: `The spending limit is $${caps.spendMicrousd / 1e6}.` + (spending.counted.length ? " Unknown costs are counted at their limits." : "") };
  const remaining = allowance ?? caps.spendMicrousd - paid - reserved;
  if (remaining < count) return { reason: allowance === undefined ? "Other runs have reserved the remaining budget." : "This attempt has used its share of the budget.", wait: true };
  return { perTask: Math.floor(remaining / count) };
}

// Recheck under the same write as the provider start. Planning, retries and reviews spend runs too.
// `held`: a limit or a shortage stopped it, so a caller that has not claimed the task yet leaves it queued.
export function workflowLaunch(store: Store, taskRef: number, role: string, agent: string, model: string | null, now: Date,
  launch?: { run: number; requested?: number | undefined; authMode?: AuthMode }): { reason: string | null; held?: true; remainingMicrousd?: number; capUsd?: number } {
  const row = store.handle.prepare("SELECT external_id, filed_via, repo FROM task_ref WHERE id=?").get(taskRef);
  const match = /^flow:(\d+):(\d+)$/.exec(String(row?.["filed_via"]));
  if (!match || !row) return { reason: null };
  const flow = store.getFlow(Number(match[1])), card = store.getFlowCard(Number(match[2]));
  const read = flow && readFlowDefinition(JSON.parse(flow.definitionJson), { stored: true });
  const changed = { reason: "The approved workflow changed or stopped." };
  if (!flow || !card || flow.id !== card.flow || flow.repo !== row["repo"] || flow.state !== "active" || card.state !== "active" && !(role === "reviewer" && card.state === "done")
    || !read?.ok || !read.value.dynamic || card.outputs["__approved"] !== flowDigest(read.value)
    || flow.owner !== card.createdBy || !store.accountCanAccess(card.createdBy, flow.repo)) return changed;
  // A finished build's review runs after its card has moved on, under the step that filed the build.
  const entry = role !== "reviewer" ? card.entry
    : store.handle.prepare("SELECT entry FROM flow_step_task WHERE card=? AND task_id=? ORDER BY entry DESC LIMIT 1").get(card.id, row["external_id"]!)?.["entry"];
  const visit = entry === undefined ? null : store.flowStepRun(card.id, Number(entry));
  if (!visit?.decisionJson || role !== "reviewer" && visit.state !== "waiting") return changed;
  const decision: Decision = JSON.parse(visit.decisionJson);
  const index = decision.tasks.indexOf(String(row["external_id"]));
  const block = read.value.dynamic.steps.find(s => s.id === visit.stage);
  if (index < 0 || !block) return changed;
  const job = "jobs" in block ? block.jobs[index] : "job" in block ? block.job : "agent" in block ? block : null;
  if (!job || (role === "builder" || role === "scout") && (job.agent !== agent || job.model !== model)) return changed;
  if (card.waiting?.endsWith("Review the limits to continue.")) return { reason: card.waiting, held: true };
  const current = launch && store.getRun(launch.run);
  if (launch && (!current || current.taskRef !== taskRef || current.finishedAt || current.role !== role || current.provider !== agent)) return changed;
  const limit = budget(store, card, read.value.dynamic.caps, 1, now, String(row["external_id"]), launch?.run);
  if (limit.perTask !== undefined) {
    const remainingMicrousd = limit.perTask;
    // A crash can end a run before the normal terminal stamp records how it was billed.
    if (launch?.authMode && !current?.authMode)
      store.handle.prepare("UPDATE run SET auth_mode=? WHERE id=? AND auth_mode IS NULL").run(launch.authMode, launch.run);
    if (!launch || !canCapSpend(agent)) return { reason: null, remainingMicrousd };
    const requested = launch.requested === undefined ? remainingMicrousd : Math.floor(launch.requested * 1e6);
    const cap = Math.min(remainingMicrousd, requested, store.getScope(String(row["external_id"]))?.budgetMicrousd ?? remainingMicrousd);
    if (!Number.isSafeInteger(cap) || cap < 1) return { reason: "There is no spending allowance left." };
    decision.allowances ??= {};
    decision.allowances[launch.run] = { ceiling: Math.round((current?.costUsd ?? 0) * 1e6) + cap, cap };
    store.handle.prepare("UPDATE flow_step_run SET decision_json=? WHERE card=? AND entry=?")
      .run(JSON.stringify(decision), card.id, visit.entry);
    return { reason: null, remainingMicrousd, capUsd: cap / 1e6 };
  }
  if (limit.wait) return { reason: limit.reason, held: true };
  // Nobody can raise the limits of a workflow that is done, so nothing waits for that.
  if (card.state === "done") return { reason: limit.reason };
  const waiting = limit.reason + " Review the limits to continue.";
  store.updateFlowCard(card.id, { waiting }, now);
  notifyPeople(store, card, [card.createdBy], null, { key: `pause:${card.entry}:${flow.revision}`, subject: "Workflow limit reached", body: waiting, attention: true }, now);
  return { reason: waiting, held: true };
}
