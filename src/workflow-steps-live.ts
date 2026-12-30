import { workflowAllowances, workflowCharge } from "./workflow-budget.js";
import { usesChat } from "./workflow-card-data.js";
import { createHash } from "node:crypto";
import { stepCursor, stepPin, type LiveStep, type LiveSteps, type StepAction } from "./contracts/workflow-steps.js";
import { reachableWithout, waysOn } from "./flow-reach.js";
import { flowDigest, readFlowDefinition } from "./flows.js";
import type { Store } from "./store.js";

type Attempt = {
  cost_unknown: number; entry: number; task: string; state: string; updated_at: string; digest: string; approved_digest: string | null;
  run: number | null; role: string; started_at: string; finished_at: string | null; provider_started_at: string | null;
  paid: number | null; billing: string | null; requested_at: string | null; resumed_at: string | null; settlement: string | null;
  publication: number | null; pr_number: number; published: string; remote_state: string; last_check_state: string;
  draft: number; github_repo: string; archived: number | null; held: number | null; child: number;
  merge_commit: string | null; merging: string | null;
};

export function stepProject(store: Store, actor: string, id: number) {
  const card = store.getFlowCard(id), flow = card && store.getFlow(card.flow);
  return card?.createdBy === actor && flow?.owner === actor && store.accountCanAccess(actor, flow.repo)
    ? { flow, card } : null;
}

function snapshot(store: Store, now: Date, actor: string, id: number) {
  const allowed = stepProject(store, actor, id);
  if (!allowed) return null;
  const { flow, card } = allowed;
  const read = readFlowDefinition(JSON.parse(flow.definitionJson), { stored: true });
  if (!read.ok || !read.value.dynamic || flowDigest(read.value) !== card.outputs["__approved"]) return null;
  const events = store.handle.prepare("SELECT id,to_stage,at,outcome FROM flow_event WHERE card=? ORDER BY id DESC LIMIT 67")
    .all(id) as unknown as { id: number; to_stage: string; at: string; outcome: string }[];
  const visits = store.handle.prepare("SELECT entry,stage,state,started_at,finished_at,decision_json,next_at FROM flow_step_run WHERE card=? ORDER BY entry DESC LIMIT 65")
    .all(id) as unknown as { entry: number; stage: string; state: string; started_at: string; finished_at: string | null; decision_json: string | null; next_at: string | null }[];
  // Both the task list and the indexed attempt history have a ceiling, even for a damaged journal.
  const attempts = store.handle.prepare(`SELECT s.entry,s.task_id task,t.state,t.updated_at,a.digest,a.approved_digest,
    r.id run,r.role,r.started_at,r.finished_at,r.provider_started_at,r.outcome,r.provider,r.model,r.cost_unknown,
    coalesce(round(r.cost_usd*1000000),sp.microusd) paid,coalesce(sp.billing,r.auth_mode) billing,st.requested_at,st.resumed_at,st.settlement,
    EXISTS(SELECT 1 FROM run parent WHERE parent.id=r.parent_run AND parent.lease_id=r.lease_id) child,ar.task_ref archived,cl.lease_generation held,p.draft,p.github_repo,p.id publication,p.pr_number,p.head_sha,p.state published,p.remote_state,p.last_check_state,p.base,f.merge_commit,m.at merging
    FROM (SELECT entry,task_id FROM flow_step_task WHERE card=? ORDER BY entry,task_id LIMIT 65) s
    CROSS JOIN task_ref tr ON tr.backend='built-in' AND tr.external_id=s.task_id AND tr.repo=? AND tr.filed_via=?
    CROSS JOIN task t ON t.id=s.task_id LEFT JOIN task_scope a ON a.task_id=t.id
    LEFT JOIN run r ON r.id IN (SELECT id FROM run WHERE task_ref=tr.id ORDER BY id DESC LIMIT 66)
    LEFT JOIN task_archive ar ON ar.task_ref=tr.id
    LEFT JOIN claim cl ON cl.lease_id=r.lease_id AND cl.task_ref=tr.id AND cl.released_at IS NULL AND cl.expires_at>?
      AND cl.lease_generation=(SELECT lease_generation FROM claim WHERE task_ref=tr.id ORDER BY lease_generation DESC LIMIT 1)
    LEFT JOIN run_spend sp ON sp.run=r.id LEFT JOIN run_stop st ON st.run=r.id
    LEFT JOIN publication p ON p.run=r.id LEFT JOIN pull_request_follow f ON f.publication=p.id
    LEFT JOIN merge_in_flight m ON m.publication=p.id ORDER BY s.entry,s.task_id,r.id DESC`)
    .all(id, flow.repo, "flow:" + flow.id + ":" + id, now.toISOString()) as unknown as Attempt[];
  const allowances = workflowAllowances(visits);
  let counted = false, unpriced = false;
  for (const attempt of attempts) {
    if (!attempt.run || !attempt.provider_started_at) continue;
    const charge = workflowCharge(attempt, allowances[attempt.run]?.ceiling);
    if (charge.unknown && attempt.finished_at) {
      if (allowances[attempt.run]) counted = true;
      else unpriced = true;
    }
    attempt.paid = charge.amount ?? null;
    attempt.cost_unknown = Number(charge.unknown);
  }
  const grant = attempts.some(a => a.publication) ? store.publicationGrantFor(flow.repo) : null;
  const linked = new Set(attempts.map(a => a.entry + ":" + a.task));
  for (const visit of visits) {
    if (!visit.decision_json) continue;
    const tasks = JSON.parse(visit.decision_json).tasks;
    if (!Array.isArray(tasks) || tasks.length > 32 || tasks.some(task => !linked.delete(visit.entry + ":" + task))) return null;
  }
  if (linked.size) return null;
  const version = createHash("sha256").update(JSON.stringify([flow.revision, flow.state, card, events, visits, attempts, grant])).digest("hex");
  const costNote = [counted && "Unknown costs for capped runs are counted at their limits.",
    unpriced && "The total excludes unknown costs for runs without a limit."].filter(Boolean).join(" ");
  return { flow, card, grant, version, events, visits, attempts, costNote, definition: read.value, draft: read.value.dynamic };
}

export const stepSignal = (store: Store, now: Date, actor: string, card: number) => snapshot(store, now, actor, card)?.version ?? null;

function stepsOf(data: NonNullable<ReturnType<typeof snapshot>>, merge: boolean) {
  const { card, flow, events, visits, attempts, definition: { stages }, draft } = data;
  const active = card.state === "active" && flow.state === "active";
  const reachable = reachableWithout(stages, card.stage, () => false);
  const steps: LiveStep[] = [];
  for (const stage of stages) {
    if (stage.kind === "done") continue;
    const block = draft.steps.find(s => s.id === stage.id);
    const current = card.stage === stage.id;
    const index = events.findIndex(e => e.to_stage === stage.id && e.outcome !== "cancelled");
    const visit = visits.find(v => v.stage === stage.id && (!current || v.entry === card.entry || card.state === "cancelled"));
    const entry = current && card.state !== "cancelled" ? card.entry : visit?.entry ?? (index < 0 ? null : card.entry - index);
    const gate = stage.kind === "approval" || stage.kind === "choose";
    const limited = current && !!card.waiting?.endsWith("Review the limits to continue.");
    const follows = stages.filter(s => waysOn(s).includes(stage.id)).map(s => s.id);
    const parent: LiveStep = {
      id: stage.id, title: stage.title, kind: block?.kind ?? stage.kind, entry, follows, group: null,
      state: current ? !active ? "stopped" : limited ? "limit" : gate ? "approval" : "waiting"
        : index >= 0 ? "done" : active && reachable.has(stage.id) ? "waiting" : "skipped",
      agent: null, model: null, output: null, spentMicrousd: 0, actions: [],
      startedAt: visit?.started_at ?? events[index]?.at ?? null, endedAt: current && active ? null : events[index - 1]?.at ?? null,
    };
    if (stage.options) parent.options = stage.options.map(({ label, to }) => ({ label, to }));
    if (parent.state === "approval") parent.actions.push(stage.kind === "approval"
      ? { method: "flow.card.decide", tier: "session", act: "flow.decide" } : { method: "flow.card.choose", tier: "session", act: "flow.choose" });
    steps.push(parent);
    if (!block || gate) continue;
    const jobs = "jobs" in block ? block.jobs : "job" in block ? [block.job] : "agent" in block ? [block] : [];
    const tasks: string[] = visit?.entry === entry && visit.decision_json ? JSON.parse(visit.decision_json).tasks : [];
    const fan = block.kind === "fan-out", grouped = fan || block.kind === "parallel";
    const items = fan ? card.outputs["__items." + block.from] : null;
    const total: number | null = fan ? items ? JSON.parse(items).length : null : jobs.length;
    const children: LiveStep[] = [];
    for (let i = 0; i < (fan ? tasks.length : jobs.length); i++) {
      const job = jobs[fan ? 0 : i]!, task = tasks[i];
      const history = attempts.filter(row => row.entry === entry && row.task === task);
      // Shown as running only while a stop would reach it (task-control.ts). An open run nobody holds is recovery's.
      const stoppable = (h: Attempt) => !!h.run && !h.finished_at && !h.child && (!!h.held || h.role === "reviewer");
      const last = history.find(h => stoppable(h) && h.role !== "reviewer") ?? history.find(stoppable) ?? history[0];
      const stopped = last?.requested_at && !last.resumed_at && last.settlement !== "finished";
      const state = !last ? parent.state : stopped || last.state === "cancelled" ? "stopped"
        : stoppable(last) ? "running"
        : last.state === "failed" ? "failed" : last.state === "done" ? "done" : "waiting";
      const actions: StepAction[] = [];
      // Cancelling a run stops none of its agents, so one still at work keeps its Stop.
      if (task && last && state === "running" && last.run && !last.publication && !last.archived)
        actions.push({ method: "task.stop", tier: "none", task, run: last.run });
      if (task && last && flow.state === "active" && card.state !== "cancelled" && !last.archived) {
        const build = history.find(h => (h.role === "builder" || h.role === "scout" && h === last) && h.finished_at);
        if (current && active && !limited && state === "failed" && !history.some(h => h.held || h.publication || h.run && !h.finished_at) && build?.run && last.digest && last.digest === last.approved_digest)
          actions.push({ method: "task.requeue", tier: "session", act: "retry", task, run: build.run, digest: last.digest });
        const pr = history.find(h => h.publication);
        if (merge && state === "done" && pr?.run && pr.github_repo === data.grant?.githubRepo && pr.published === "opened" && !pr.draft && pr.pr_number && !pr.remote_state
          && !pr.merge_commit && !pr.merging && pr.last_check_state === "passing")
          actions.push({ method: "task.ship", tier: "session", act: "ship", task, run: pr.run, pr: pr.pr_number });
      }
      const child: LiveStep = { ...parent, actions, state, agent: job.agent, model: job.model,
        startedAt: history.at(-1)?.started_at ?? null, endedAt: last && ["done", "failed", "stopped"].includes(state) ? last.finished_at ?? (stopped ? null : last.updated_at) : null,
        spentMicrousd: history.reduce((n, row) => n + Number(row.paid ?? 0), 0),
        output: task && last ? { task, run: history.find(h => h.role === "builder" || h.role === "scout")?.run ?? last.run } : null };
      if (grouped) children.push({ ...child, group: stage.id, id: stage.id + "." + (i + 1), kind: job.kind, title: stage.title + " " + (i + 1) });
      else {
        const entered = parent.startedAt, ended = parent.endedAt;
        Object.assign(parent, child);
        parent.startedAt ??= entered;
        parent.endedAt ??= ended;
        if (current && parent.state === "done" && (visit?.next_at || card.waiting?.startsWith("Waiting for a crew"))) parent.state = "waiting";
      }
    }
    if (grouped) {
      const count = (state: LiveStep["state"]) => children.filter(child => child.state === state).length;
      parent.progress = { total, done: count("done"), failed: count("failed") };
      parent.spentMicrousd = children.reduce((n, child) => n + child.spentMicrousd, 0);
      if (current && active) parent.state = count("failed") ? "failed" : count("running") ? "running" : count("stopped") ? "stopped" : "waiting";
      if (fan) { parent.agent = jobs[0]!.agent; parent.model = jobs[0]!.model; }
      steps.push(...children);
    }
    if (current && card.waiting?.startsWith("Checks failed for task")) {
      parent.state = "failed";
      for (const row of [parent, ...children]) row.actions = row.actions.filter(a => a.method !== "task.ship");
    }
    if (current && !active) parent.state = [parent, ...children].some(row => row.state === "running") ? "running" : "stopped";
    else if (limited) parent.state = "limit";
    else if (visit?.state === "failed") parent.state = "failed";
  }
  return steps;
}

export function liveSteps(store: Store, now: Date, actor: string, flow: number, card: number, cursor?: unknown, mergeUnavailable?: string): LiveSteps {
  const data = snapshot(store, now, actor, card);
  if (!data || data.flow.id !== flow) throw Error("This workflow is unavailable.");
  const { version, attempts } = data;
  const page = cursor == null ? null : stepCursor.parse(cursor);
  const all = stepsOf(data, !mergeUnavailable);
  if (page && (page.version !== version || page.offset >= all.length)) throw Error("The steps changed. Refresh the workflow.");
  const start = page?.offset ?? 0, steps = all.slice(start, start + 8);
  const offset = start + steps.length;
  const stalled = data.card.waiting?.endsWith("ask the Lead to replan.") && all.some(step => step.state === "failed") &&
    !all.some(step => step.output && ["running", "waiting", "stopped"].includes(step.state));
  return { flow, card, chat: { enabled: data.card.outputs["__chat"] === undefined ? usesChat(data.draft) : data.card.outputs["__chat"] === "on",
    revision: Number(data.card.outputs["__chatRevision"] ?? 0), canChange: data.card.state === "active" && data.flow.state === "active" }, caps: data.draft.caps, revision: data.flow.revision, ...(stalled && { replan: "Replan dynamic workflow #" + card }), version, signal: "steps:" + card, current: data.card.stage, waiting: data.card.waiting,
    spentMicrousd: attempts.reduce((n, row) => n + Number(row.paid ?? 0), 0), capMicrousd: data.draft.caps.spendMicrousd,
    costUnknown: attempts.some(row => row.cost_unknown),
    ...(data.costNote && { costNote: data.costNote }),
    costPending: attempts.some(row => row.provider_started_at && !row.finished_at && row.paid === null),
    ...(mergeUnavailable && { mergeUnavailable }), steps, ...(offset < all.length && { next: { version, offset } }) };
}

export function stepMatches(store: Store, now: Date, actor: string, raw: unknown, method: StepAction["method"],
  target: { flow?: number; card?: number; task?: string; run?: number; digest?: string }) {
  if (typeof raw === "string") { try { raw = JSON.parse(raw); } catch { return false; } }
  const pin = stepPin.safeParse(raw).data;
  if (!pin) return false;
  const data = snapshot(store, now, actor, pin.card);
  if (!data || data.flow.id !== pin.flow || data.version !== pin.version) return false;
  return stepsOf(data, true).some(s => s.id === pin.step && s.entry === pin.entry && s.actions.some(a =>
    a.method === method && ("run" in a ? a.task === target.task && a.run === target.run && (!("digest" in a) || a.digest === target.digest)
      : target.flow === pin.flow && target.card === pin.card)));
}
