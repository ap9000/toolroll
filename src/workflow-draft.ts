import { checkChatChange } from "./workflow-chat-change.js";
import { canCapSpend } from "./workflow-budget.js";
import { resolvedSetup } from "./contracts/workflow-draft.js";
import { startJobChat } from "./task-setup.js";
import { planChanges, usesChat, workflowCardData } from "./workflow-card-data.js";
import { jobOutside, outsideLines, outsideOf } from "./workflow-outside.js";
import { createHash } from "node:crypto";
import { workflowTargetsOf, type HandoffReadyAgent } from "./agent-handoff.js";
import { pathOf } from "./contracts/contract.js";
import { dynamicRequest, workflowDraft, type WorkflowBlock, type WorkflowDraft, type WorkflowJob } from "./contracts/workflow-draft.js";
import { reachableWithout, unreached } from "./flow-reach.js";
import { flowDigest, flowReviewDetails, flowReviewLabel, readFlowDefinition, type FlowDefinition } from "./flows.js";
import { isProviderId } from "./provider.js";
import type { Store } from "./store.js";
import { workflowPresetOf } from "./workflow-presets.js";
import { unsafeOnPhone } from "./workflow-secrets.js";

export function jobsOf(block: WorkflowBlock): WorkflowJob[] {
  if ("jobs" in block) return block.jobs;
  if ("job" in block) return [block.job];
  return "prompt" in block ? [block] : [];
}

export function configuredJob(targets: readonly HandoffReadyAgent[], job: WorkflowJob) {
  return targets.find(one => one.id === job.agent && isProviderId(one.id))?.models.includes(job.model) === true;
}

type Issue = { path: string; message: string };
export type CompiledWorkflow = FlowDefinition & { dynamic: WorkflowDraft };
export function compileWorkflowDraft(raw: unknown, targets: readonly HandoffReadyAgent[]):
  { ok: true; definition: CompiledWorkflow; digest: string } | { ok: false; errors: Issue[] } {
  const parsed = workflowDraft.safeParse(raw);
  if (!parsed.success) return { ok: false, errors: parsed.error.issues.flatMap(issue => {
    const message = issue.code === "too_big" ? `Use at most ${issue.maximum}.`
      : issue.code === "too_small" ? `Use at least ${issue.minimum}.` : "Choose a valid value for this field.";
    return issue.code === "unrecognized_keys" ? issue.keys.map(k => ({ path: pathOf([...issue.path, k]), message: "Remove this field." }))
      : [{ path: pathOf(issue.path), message }];
  }) };
  const draft = parsed.data, { caps, steps } = draft;
  const errors: Issue[] = [];
  const add = (path: string, message: string) => errors.push({ path, message });
  const preset = workflowPresetOf(draft.preset)!;
  if (steps.length > caps.steps) add("caps.steps", "Allow enough steps for this workflow.");
  const stages: unknown[] = steps.map((step, i) => {
    const at = `steps[${i}]`, { id, title } = step;
    if (["accept", "end", "done", "constructor"].includes(id) || steps.findIndex(s => s.id === id) !== i)
      add(at + ".id", "Give this step a unique name.");
    const forward = (to: string, field: string) => {
      if (to !== "accept" && !steps.slice(i + 1).some(s => s.id === to)) add(at + field, "Choose a later step or accept.");
      return to;
    };
    const next = step.kind === "choose" ? null : forward(step.goesTo ?? steps[i + 1]?.id ?? "accept", ".goesTo");
    if (step.kind === "fan-out" && !steps.slice(0, i).some(s => s.id === step.from && s.kind === "report"))
      add(at + ".from", "Choose an earlier report with a list of items.");
    if (step.kind === "repeat" && !steps.slice(0, i).some(s => s.id === step.from && jobsOf(s).length))
      add(at + ".from", "Choose an earlier work step to repeat.");
    if (step.kind === "parallel" && step.jobs.length > caps.parallel) add(at + ".jobs", "Use fewer simultaneous tasks.");
    if ("crew" in step && step.crew?.waitMinutes && !step.crew.post) add(at + ".crew.post", "Share a result before waiting for replies.");
    jobsOf(step).forEach((job, n) => {
      const path = at + (step.kind === "parallel" ? `.jobs[${n}]` : step.kind === "fan-out" ? ".job" : "");
      if (!isProviderId(job.agent) || !targets.some(t => t.id === job.agent)) add(path + ".agent", "Choose an agent set up for this project.");
      else if (!configuredJob(targets, job)) add(path + ".model", "Choose a model set up for this agent.");
      for (const ref of job.prompt.matchAll(/\{\{([^{}]*)\}\}/g)) {
        const key = ref[1]!.trim();
        if (!["note", "card.title", "card.description"].includes(key) && !steps.slice(0, i).some(s => jobsOf(s).length && key === "stage." + s.id))
          add(path + ".prompt", "Use only the request, feedback or an earlier result.");
      }
    });
    if (step.kind === "choose" || step.kind === "repeat") {
      const options = step.kind === "choose" ? step.options.map((o, n) => ({ label: o.label, to: forward(o.goesTo, `.options[${n}].goesTo`) }))
        : [{ label: step.until, to: next }, { label: "Repeat", to: step.from }];
      return { id, title, kind: "choose", options };
    }
    if (step.kind === "approval") return { id, title, kind: "approval", next, toOwner: true };
    return { id, title, kind: step.kind === "report" ? "report" : "task", next,
      planning: preset.definition.stages.find(s => s.kind === "task")?.planning, instructions: jobsOf(step)[0]!.prompt };
  });
  function scan(value: unknown, path: PropertyKey[]) {
    if (typeof value === "string" && unsafeOnPhone(value)) add(pathOf(path), "Remove secrets and hidden characters.");
    if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) scan(v, [...path, Array.isArray(value) ? Number(k) : k]);
  }
  scan(draft, []);
  stages.push({ id: "accept", kind: "approval", title: "Accept result", toOwner: true, next: "done" }, { id: "done", kind: "done", title: "Done" });
  const read = readFlowDefinition({ stages });
  if (!read.ok) {
    for (const issue of read.issues) {
      const path = issue.path.replace(/^stages/, "steps").replace(/\.(?:to|next)$/, ".goesTo").replace(/\.instructions$/, ".prompt");
      if (!errors.some(e => e.path === path)) add(path, "Check the value and use a distinct name.");
    }
    return { ok: false, errors };
  }
  const definition = { ...read.value, dynamic: draft };
  for (const s of unreached(definition.stages, [definition.start])) add(`steps[${definition.stages.indexOf(s)}]`, "Connect this step to the workflow.");
  steps.forEach((step, i) => {
    if ((step.kind === "repeat" || step.kind === "fan-out") && reachableWithout(definition.stages, definition.start, s => s.id === step.from).has(step.id))
      add(`steps[${i}].from`, "Run the earlier step on every path to this one.");
  });
  if (errors.length) return { ok: false, errors };
  const digest = createHash("sha256").update(JSON.stringify([preset.definition, definition])).digest("hex");
  return { ok: true, definition, digest };
}

export function presetDraft(preset: WorkflowDraft["preset"], builder: HandoffReadyAgent): WorkflowDraft {
  const { stages } = workflowPresetOf(preset)!.definition;
  const agent = { agent: builder.id, model: builder.model };
  return { preset, caps: { steps: 12, parallel: 1, items: 4, rounds: 2, runs: 6, spendMicrousd: 10_000_000, minutes: 120 },
    steps: stages.filter(s => s.kind !== "approval" && s.kind !== "done").map(s => ({
      id: s.id, title: s.title, kind: s.kind === "task" ? "task" : "report", ...agent,
      prompt: s.instructions!.replace(/\{\{stage\.([a-z0-9-]+)\.[^}]+\}\}/g, "{{stage.$1}}"),
    })) };
}

export function draftTerms({ preset, steps, caps: c }: WorkflowDraft): string[] {
  const lines = [`Based on ${workflowPresetOf(preset)!.name}. Project approvals still apply.`,
    `Up to ${c.steps} steps, ${c.parallel} tasks at once, ${c.items} items per list, ${c.rounds} rounds per step, ${c.runs} agent runs, $${c.spendMicrousd / 1e6} and ${c.minutes} minutes.`];
  for (const step of steps) {
    const what = step.kind === "choose" ? step.options.map(o => flowReviewLabel(o.label) + " → " + o.goesTo).join(" · ")
      : step.kind === "repeat" ? `Repeat from ${step.from} until you choose ${flowReviewLabel(step.until)}.`
      : step.kind === "approval" ? "Ask you to approve." : step.kind === "parallel" ? "Run together."
      : step.kind === "fan-out" ? `For each item from ${step.from}.` : "";
    lines.push([`${flowReviewLabel(step.title)} (${step.id})`, what, "goesTo" in step && step.goesTo ? "Then → " + step.goesTo : ""].filter(Boolean).join(" · "));
    for (const job of jobsOf(step)) lines.push(`${job.kind === "task" ? "Build" : "Report"} · ${job.agent} · ${job.model}${canCapSpend(job.agent) ? "" : " · We can’t limit what this agent spends."}\n${flowReviewDetails(job.prompt)}`);
    const crew = "crew" in step && step.crew;
    if (crew) lines.push([crew.read && `Read up to ${crew.read} crew messages`, crew.post && "Share results with the crew",
      crew.waitMinutes && `Wait up to ${crew.waitMinutes} minutes for a reply`, crew.read && crew.post && jobsOf(step).some(job => job.kind === "task") && "Agents on this step can message the crew"].filter(Boolean).join(" · "));
  }
  return [...lines, "Ask you to accept the result."];
}

export function pausedWorkflow(store: Store, actor: string, id: number) {
  const card = store.getFlowCard(id), flow = card && store.getFlow(card.flow);
  const read = flow && readFlowDefinition(JSON.parse(flow.definitionJson), { stored: true });
  if (!card || !flow || !read?.ok || !read.value.dynamic || flow.state !== "active" || card.state !== "active"
    || card.createdBy !== actor || flow.owner !== actor || !store.accountCanAccess(actor, flow.repo)
    || card.outputs["__approved"] !== flowDigest(read.value)) throw Error("Choose a paused workflow.");
  const visit = store.flowStepRun(id, card.entry);
  let stalled;
  if (card.waiting?.endsWith("ask the Lead to replan.") && visit?.state === "waiting") {
    stalled = store.handle.prepare(`SELECT s.task_id,t.state,t.updated_at,
        (SELECT id FROM run WHERE task_ref=r.id ORDER BY id DESC LIMIT 1) AS attempt
      FROM flow_step_task s JOIN task t ON t.id=s.task_id JOIN task_ref r ON r.backend='built-in' AND r.external_id=t.id
      WHERE s.card=? AND s.entry=? ORDER BY s.task_id LIMIT 33`).all(id, card.entry);
    if (!stalled.some(row => row["state"] === "failed") || stalled.some(row => row["state"] !== "failed" && row["state"] !== "done"))
      throw Error("Wait for the other tasks to finish.");
  } else if (!card.waiting?.endsWith("Review the limits to continue.") || card.task || visit)
    throw Error("Choose a workflow paused before starting its next step.");
  const stamp = createHash("sha256").update(JSON.stringify([flow.revision, card, ...(stalled ? [stalled] : [])])).digest("hex");
  const setup = card.outputs["__setup"] ? resolvedSetup.parse(JSON.parse(card.outputs["__setup"])) : undefined;
  return { flow, card, stamp, draft: read.value.dynamic, stalled, setup };
}

export function prepareDynamic(store: Store, repo: string, name: string, raw: unknown, actor?: string) {
  const request = dynamicRequest.parse(raw);
  if (request.chatUpdate) {
    if (!actor || request.replan || request.fallback || !request.reason || unsafeOnPhone(request)) throw Error("Review the chat change.");
    const change = checkChatChange(store, actor, repo, request.chatUpdate, request.draft);
    if (name !== change.flow.name) throw Error("Check the workflow name.");
    const cost = request.chatUpdate.estimateMicrousd;
    const terms = [...outsideLines(request.sources), request.reason, change.detail, cost === null ? "Estimated cost unknown." : "Estimated cost · $" + cost / 1e6];
    return { setup: request.setup, goal: request.goal, definition: change.definition,
      state: { revision: change.flow.revision, compiled: change.card.outputs["__approved"]!, chatButton: change.button },
      title: change.button + " crew chat for " + flowReviewLabel(name), terms, chatUpdate: request.chatUpdate };
  }
  const result = compileWorkflowDraft(request.draft, workflowTargetsOf(store, repo));
  if (!result.ok) throw Error(result.errors.map(e => e.path + " · " + e.message).join("\n"));
  const terms = [...(request.fallback ? ["The draft didn’t work. Review this preset instead."] : []), flowReviewDetails(request.goal), ...draftTerms(request.draft)];
  if (request.setup) {
    const info = workflowCardData(request);
    if (!info || request.setup.communication !== "auto" && (request.setup.communication === "crew") !== usesChat(request.draft))
      throw Error("The draft doesn’t match your chat choice. Review the steps.");
    terms.unshift((info.planning === "dynamic" ? "Dynamic" : "Preset") + (info.communication === "crew" ? " · Crew chat" : " · Isolated") + " · " + info.reason);
  }
  const old = request.replan && actor ? pausedWorkflow(store, actor, request.replan) : undefined;
  if (request.replan && old?.flow.repo !== repo) throw Error("Review the paused workflow in its project.");
  if (old) {
    const { changes, removed } = planChanges(old.draft, request.draft);
    terms.unshift(...request.draft.steps.flatMap(step => changes.has(step.id) ? [(changes.get(step.id) === "new" ? "New step · " : "Changed step · ") + flowReviewLabel(step.title)] : []),
      ...removed.map(title => "Removed step · " + flowReviewLabel(title)));
  }
  // A replan never loses the item the paused job came from, whatever the new draft says.
  const sources = outsideOf(old && jobOutside(store, old.card.id), request.sources);
  terms.unshift(...outsideLines(sources));
  terms.push("Automatic approvals don’t apply to this workflow’s tasks.");
  if (old) terms.unshift(`Stop ${flowReviewLabel(old.flow.name)} (#${old.card.id}) at ${old.card.stage}. Keep its tasks and start a new run with new limits.`);
  if (unsafeOnPhone({ name, request, terms })) throw Error("Remove secrets and hidden characters.");
  return { ...(sources[0] && { source: sources[0] }), ...(request.imported && { imported: true }), setup: request.setup, goal: request.goal, definition: result.definition, state: { revision: 1, compiled: result.digest, ...(old && { paused: old.stamp }) }, title: "Start " + flowReviewLabel(name), terms };
}

export function startDynamic(store: Store, repo: string, name: string, actor: string, review: ReturnType<typeof prepareDynamic>, now: Date, thread?: number) {
  if (review.chatUpdate) throw Error("Confirm the chat change on the running job.");
  const { definition, goal, source } = review;
  const flow = store.createFlow({ repo, name, definitionJson: JSON.stringify(definition), by: actor, words: "agent" }, now);
  const card = store.addFlowCard({ flow, title: name, description: goal, stage: definition.start, by: actor, byKind: "person",
    ...(source && { source: { kind: "import", label: source.label, url: source.external.url, verified: source.verified, external: source.external, ...(source.receipt && { receipt: source.receipt }) } }) }, now);
  if (definition.dynamic && usesChat(definition.dynamic)) startJobChat(store, { repo, actor, card, now, ...(thread !== undefined && { thread }) });
  store.updateFlowCard(card, { outputs: { __approved: flowDigest(definition), ...(review.imported && { __imported: "yes" }),
    ...(review.setup && { __setup: JSON.stringify(review.setup) }) } }, now);
  return { flow, card };
}
