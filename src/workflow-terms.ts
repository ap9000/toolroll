import type { SharedAction } from "./contracts/chat-actions.js";
import { hasDisguisedText } from "./decision.js";
import { flowDefinitionOf } from "./flow-engine.js";
import { describeStandingOrder } from "./flow-schedule.js";
import { describeTrigger, readTriggerConfig, takesDeliveries, triggerConfigOf, type TriggerConfig } from "./flow-triggers.js";
import { flowReviewDetails, flowReviewLabel, flowTerms, readFlowDefinition, scriptGets, type FlowDefinition, type FlowReviewRoute } from "./flows.js";
import type { VerifiedApprover } from "./principal.js";
import { projectName } from "./project.js";
import type { FlowRow, Store } from "./store.js";
import { unsafeOnPhone } from "./workflow-secrets.js";

// Preview-only output. Chat also hashes the complete return value of workflowDraftTerms.
// Older readers fall back to complete lines on an unfamiliar row kind.
export type WorkflowReviewRow = { kind: "fact" | "step" | "note"; label: string; text: string }
  | { kind: "branch"; label: string; text: string; routes: FlowReviewRoute[]; after: string };

export const manualStart = "When you start it";
export const changed = "This workflow changed.";
export const onMac = "This workflow needs a full review.";

export function checkWorkflowText(words: string[], phone: boolean) {
  if (words.some(hasDisguisedText)) throw Error(phone ? onMac : "Remove hidden characters before reviewing this workflow.");
}

/** Show the same starts for direct use and a Lead draft. Never include delivery credentials or polling cursors. */
export function workflowDrawing(store: Store, who: VerifiedApprover, repo: string, definition: FlowDefinition, phone: boolean,
  { flow, trigger, first = trigger?.zone ?? definition.start, pressed, clock }: {
    flow?: FlowRow | undefined; trigger?: TriggerConfig | undefined; first?: string | undefined; pressed?: number | undefined;
    /** The schedule this review changes, 0 for a first one. All of it is said there (prepareChange), as it will be, so what was true before isn't said here too. */
    clock?: number | undefined;
  }, rows?: WorkflowReviewRow[]) {
  const starts = flow ? store.flowTriggers(flow.id).map(row => {
    const config = row.id === pressed ? trigger : triggerConfigOf(row);
    if (!config) throw Error("A saved start can’t be read. Check the workflow settings.");
    return { id: row.id, state: row.state, config };
  }) : trigger ? [{ id: 0, state: "active", config: trigger }] : [];
  const lines: string[] = [];
  const watches: string[] = [];
  function stepTitle(id: string) {
    const stage = definition.stages.find(s => s.id === id);
    if (!stage) throw Error(changed);
    return flowReviewLabel(stage.title);
  }
  const scripts = definition.stages.flatMap(stage => stage.script ? [store.flowScript(repo, stage.script)] : []);
  let start = manualStart;
  const notes: string[] = [];
  for (const { id, state, config } of starts) {
    if (id === clock) {
      // Only a schedule that review says in full may be left to it.
      if (config.kind !== "schedule" || config.order || config.script || config.secrets?.length) throw Error(onMac);
      continue;
    }
    if (phone && (takesDeliveries(config) || config.kind === "schedule" && (config.order || config.script))) throw Error(onMac);
    let project = "";
    if (config.kind === "flow") {
      const source = store.getFlow(config.flow);
      if (!source || !who.repos.includes(source.repo) || !store.accountCanAccess(who.name, source.repo)) throw Error("A start needs another project.");
      project = " in " + flowReviewLabel(projectName(source.repo));
    }
    const source = flowReviewLabel(id === pressed && config.kind === "button" ? config.label : describeTrigger(config, store, who.name)) + project;
    const details = !flow || id === pressed ? notes : watches;
    if (!flow && config.kind !== "button") start = source;
    else if (!flow || id === pressed) details.push("Using · " + source);
    else details.push((state === "paused" ? "Paused" : "Also starts from") + " · " + source + " → " + stepTitle(config.zone ?? definition.start));
    if (config.kind === "schedule") {
      if (config.description) details.push(flowReviewDetails(config.description));
      if (config.script) scripts.push(store.flowScript(repo, config.script));
      details.push(...scriptGets(config));
      if (config.order) details.push(...describeStandingOrder(config.order, repo, config.schedule));
    }
  }
  const grants = flow ? store.handle.prepare(`SELECT 'browser' AS kind, id, digest FROM flow_browser_grant WHERE flow=? AND revoked_at IS NULL
    UNION ALL SELECT 'scheduled', id, digest FROM flow_unattended_grant WHERE flow=? AND revoked_at IS NULL`).all(flow.id, flow.id) : [];
  if (phone && (grants.length || definition.stages.some(stage => stage.browser || stage.secrets?.length || stage.request && Object.keys(stage.request.headers).length > 0)
    || scripts.some(s => !s || s.held || s.file))) throw Error(onMac);
  for (const step of definition.stages) {
    if (step.repo && (!who.repos.includes(step.repo) || !store.accountCanAccess(who.name, step.repo))) throw Error("A step needs another project.");
  }
  const steps: WorkflowReviewRow[] = [];
  const terms = flowTerms(definition, null, true, (label, text, routes, after) => steps.push(
    routes.length ? { kind: "branch", label, text, routes, after } : { kind: "step", label, text }));
  const startsIn = stepTitle(first);
  if (clock === undefined) {
    rows?.push({ kind: "fact", label: "Starts", text: start });
    lines.push("Starts · " + start);
  }
  // Count visible steps, including branches. Keep explicit button destinations in the plain review.
  if (steps.length > 1) {
    rows?.push({ kind: "fact", label: "First step", text: startsIn });
    lines.push(pressed && trigger?.zone ? "This run starts in " + startsIn : "First step · " + startsIn);
  } else if (first !== definition.stages[0]?.id) {
    // A run sent straight to the hidden end skips the only visible step.
    notes.push("This run starts in " + startsIn);
  }
  if (watches.length) rows?.push({ kind: "fact", label: "Watches", text: watches.join("\n") });
  lines.push(...watches);
  const beforeNotes = lines.length;
  lines.push(...notes);
  for (const grant of grants) lines.push(grant["kind"] === "browser"
    ? "This workflow has a saved approval for browser use." : "Approval for scheduled runs doesn’t cover starting a run here.");
  const beforeSteps = lines.length;
  rows?.push(...steps);
  lines.push(...terms);
  for (const script of scripts) {
    if (!script) lines.push("A script is missing. Add it before this step can run.");
    else lines.push("Script · " + script.name + " · version " + script.version + (script.held ? " · Awaiting approval" : ""));
  }
  // One legacy term per stage, followed by warnings. Preserve every grant, warning and script version.
  for (const text of [...lines.slice(beforeNotes, beforeSteps), ...lines.slice(beforeSteps + definition.stages.length)]) {
    rows?.push({ kind: "note", label: "", text });
  }
  return { lines, exact: { definition, first, starts, grants, scripts: scripts.map(s => s && [s.digest, s.version, s.held]) } };
}

/** Whether a phone may read what a card says a workflow change does: every step in the workflow's own project, and nothing
 * a review on a phone would hold back. */
export function changeReadableOnPhone(store: Store, who: VerifiedApprover, action: SharedAction, words: readonly string[]): boolean {
  const flow = store.getFlow(Number(action.state["flow"]));
  if (!flow || !who.repos.includes(flow.repo) || unsafeOnPhone(words)) return false;
  const drawn = action.request["definition"] === undefined ? { ok: true as const, value: flowDefinitionOf(flow) } : readFlowDefinition(action.request["definition"]);
  if (!drawn.ok || !drawn.value || drawn.value.stages.some(step => step.repo && step.repo !== flow.repo)) return false;
  try { return workflowDrawing(store, who, flow.repo, drawn.value, true, { flow }).lines.length > 0; } catch { return false; }
}

/** Team reviews use the same complete terms through the shared chat confirmation door. */
export function workflowDraftTerms(store: Store, who: VerifiedApprover, action: SharedAction, phone: boolean, rows?: WorkflowReviewRow[]) {
  const create = action.operation === "flow_create";
  if (create && action.state["compiled"]) {
    const title = flowReviewLabel(String(action.request["name"])), lines = action.terms;
    if (unsafeOnPhone([title, ...lines])) throw Error(changed);
    rows?.push(...lines.map(text => ({ kind: "step" as const, label: "", text })));
    return { title, button: String(action.state["chatButton"] ?? "Approve"), lines, exact: action.request };
  }
  const flow = create ? undefined : store.getFlow(Number(action.request["flow"]))!;
  const definition = flow ? flowDefinitionOf(flow) : action.request["definition"] as FlowDefinition;
  if (!definition) throw Error(changed);
  const trigger = action.request["trigger"] === undefined ? undefined : readTriggerConfig(action.request["trigger"]);
  if (trigger && !trigger.ok) throw Error(changed);
  const steps = workflowDrawing(store, who, action.repo, definition, phone,
    { flow, trigger: trigger?.value, first: create ? undefined : String(action.request["zone"]) }, rows);
  if (!create) {
    steps.lines.unshift(action.terms[0]!);
    rows?.push({ kind: "fact", label: "Your request", text: flowReviewLabel(String(action.request["title"])) });
    if (action.request["description"]) rows?.push({ kind: "fact", label: "Details", text: flowReviewDetails(String(action.request["description"])) });
  }
  const title = create ? String(action.request["name"]) : flow!.name;
  checkWorkflowText([title, projectName(action.repo), ...steps.lines], phone);
  return { ...steps, title: flowReviewLabel(title), button: create ? "Create workflow" : "Start" };
}
