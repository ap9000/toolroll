import { applyChatChange, chatSetting } from "./workflow-chat-change.js";
import { chatUpdate } from "./contracts/workflow-draft.js";
import { unknownCost, workflowSpending } from "./workflow-budget.js";
import { usesChat, withPlanChanges, workflowCardData } from "./workflow-card-data.js";
import { PhoneProofRequired, workflowNeedsLive } from "./companion/phone-policy.js";
/** A picker doesn't create a Lead thread. Reconstruct its selection under the caller's current project access on
 * every read and write. The only passkey target is a whole, server-built review, never a chat or Page string. */
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { workflowTargetsOf } from "./agent-handoff.js";
import { dynamicRequest, workflowCaps, workflowDraft, type WorkflowDraft } from "./contracts/workflow-draft.js";
import { draftTerms, prepareDynamic, pausedWorkflow, presetDraft } from "./workflow-draft.js";
import { flowChanged } from "./flow-changed.js";
import { NOT_DRAFTED } from "./flow-visible.js";
import { currentWorkflowDraft, prepareSharedAction, mintSharedActionReview } from "./chat-actions.js";
import { confirmLeadProposal } from "./lead-doors.js";
import { canonicalJson, sha256 } from "./companion/webauthn.js";
import type { PasskeyActionProof } from "./companion/passkey-gate.js";
import { changed, checkWorkflowText, manualStart, onMac, workflowDraftTerms, workflowDrawing, type WorkflowReviewRow } from "./workflow-terms.js";
import { hasDisguisedText } from "./decision.js";
import { scanForSecrets } from "./evidence.js";
import { crewSwitchNeedsLive, crewSwitchWouldNeedLive } from "./crew/passkey.js";
import { addCardToFlow, flowCardText, flowDefinitionOf } from "./flow-engine.js";
import { EVIDENCE_WORDS } from "./approval-summary.js";
import { describeSchedule, parseSchedule } from "./flow-schedule.js";
import { addFlowTriggerTo, prepareFlowButton, triggerConfigOf, triggerHeadline, validateTriggerConfig, type TriggerConfig } from "./flow-triggers.js";
import { flowDigest, FLOW_TEMPLATES, flowReviewDetails, flowReviewLabel } from "./flows.js";
import { historyIncludesProject, reproveApprover, type VerifiedApprover } from "./principal.js";
import { canonicalProject, projectName } from "./project.js";
import { createWorkflowPreview, findRecipe, launchWorkflow, resolveRecipe, starterRecipes } from "./recipes.js";
import type { Store } from "./store.js";
import { withWorkflowTap, type WorkflowBinding, type WorkflowTap } from "./workflow-tap.js";
import { powerSelection, prepareChange } from "./workflow-change.js";
import { editSelection, phoneReviewFits, prepareWorkflowEdit } from "./workflow-edit.js";
import { unsafeOnPhone } from "./workflow-secrets.js";

export { onMac };
export type { WorkflowEdit } from "./workflow-edit.js";

/** Only fixed guidance and the answer index cross the error boundary. Never echo an answer. */
export class WorkflowFieldError extends Error {
  constructor(readonly field: number, message: string) { super(message); }
  get feedback() { return { field: this.field, said: this.message }; }
}

const hash = (data: unknown) => sha256(canonicalJson(data)).toString("hex");
const selection = z.union([
  z.strictObject({ chat: chatUpdate }),
  editSelection,
  powerSelection,
  z.strictObject({ proposal: z.int().positive() }),
  z.strictObject({ proposal: z.int().positive(), stamp: z.string(), replace: z.union([workflowDraft, z.literal("preset")]) }),
  z.strictObject({ limits: z.int().positive(), revision: z.int().positive(), caps: workflowCaps }),
  z.strictObject({ project: z.string(), id: z.string(), revision: z.int().positive(), answers: z.array(z.string().max(4000)).max(8) }),
]);
export type WorkflowSelection = z.infer<typeof selection>;
export type WorkflowRow = { id: string; revision: number; name: string; summary: string; state: string; template: boolean;
  questions: string[]; defaults: string[]; detail?: string; href?: string };
export type WorkflowReview = { workflowDraft?: ReturnType<typeof withPlanChanges>; source?: string; stamp?: string; next?: { page: number; key: string }; title: string; project: string; lines: string[]; rows: WorkflowReviewRow[]; button: string; digest: string; nonce: string };
export type WorkflowResult = { said: string; href?: string; revision?: number };
export type WorkflowList = { projects: { id: string; name: string }[]; project: string; rows: WorkflowRow[]; offset?: number; more: boolean };

function projectsFor(store: Store, who: VerifiedApprover) {
  if (!reproveApprover(store, who).ok) throw Error("Sign in again.");
  return who.repos.filter(repo => store.accountCanAccess(who.name, repo));
}

const titleHint = "Keep the title under 200 characters. Put the rest in Details.";
const featureQuestion = "What feature should we build?";
const pageSize = 20;
const scheduleWords = (value: string) => describeSchedule(parseSchedule(value)!);

/** Page by selectable row, including each button. No histories or definitions in the response. */
export function workflowList(store: Store, who: VerifiedApprover, project?: string, offset = 0): WorkflowList {
  if (!Number.isSafeInteger(offset) || offset < 0) throw Error(changed);
  const repos = projectsFor(store, who);
  // With none chosen: the project whose workflow changed last, not the first by name.
  const latest = () => store.handle.prepare("SELECT repo FROM flow WHERE state='active' AND repo IN (SELECT value FROM json_each(?)) ORDER BY updated_at DESC, id DESC LIMIT 1")
    .get(JSON.stringify(repos.slice(0, 100)))?.["repo"];
  const repo = project ? repos.find(r => hash(r) === project || r === project) : latest() as string | undefined ?? repos[0];
  if (project && !repo) throw Error("Choose an available project.");
  const projects = repos.slice(0, 100).map(r => ({ id: hash(r), name: projectName(r).slice(0, 200) }));
  if (!repo) return { projects, project: "", rows: [], more: false };
  const rows: WorkflowRow[] = [];
  const saved = store.handle.prepare(`SELECT * FROM (
      SELECT 0 AS kind, f.id AS id, b.id AS button,
        max(f.updated_at, coalesce((SELECT max(created_at) FROM flow_card WHERE flow=f.id), '')) AS recent FROM flow f LEFT JOIN flow_trigger b
        ON b.flow=f.id AND b.kind='button' AND b.state='active' WHERE f.repo=? AND f.state='active' AND ${NOT_DRAFTED("f.definition_json")}
      UNION ALL SELECT 1, r.id, NULL, max(max(r.created_at), coalesce((SELECT max(p.created_at) FROM workflow_preview p
        WHERE p.repo=r.repo AND p.source IN (r.id, 'agent:' || r.id) AND (p.task_id IS NOT NULL OR p.routine_id IS NOT NULL OR p.flow_id IS NOT NULL)), ''))
        FROM workflow_recipe r WHERE r.repo=? GROUP BY r.id
    ) ORDER BY recent DESC, kind, id DESC, button LIMIT ? OFFSET ?`).all(repo, repo, pageSize + 1, offset);
  const templates = saved.length <= pageSize ? starterRecipes().map(item => ({ kind: 1, id: item.id, button: null })) : [];
  for (const row of [...saved.slice(0, pageSize), ...templates]) {
    if (row["kind"] === 1) {
      const item = findRecipe(store, who.name, repo, String(row["id"]));
      if (!item) continue;
      const doc = item.document, inputs = doc.version === 2 ? doc.inputs : [];
      const questions = item.id === "small-feature" ? [featureQuestion] : inputs.map(q => q.label);
      rows.push({ id: "w-" + item.id, revision: item.revision, name: doc.name, template: !item.repo, state: item.repo ? "Ready" : "Template",
        summary: doc.schedule ? "Starts paused · " + scheduleWords(doc.schedule) : manualStart,
        detail: doc.description, questions, defaults: inputs.map(q => q.defaultValue ?? "") });
      continue;
    }
    const flow = store.getFlow(Number(row["id"]))!;
    const definition = flowDefinitionOf(flow);
    const triggerId = row["button"] ?? store.handle.prepare("SELECT id FROM flow_trigger WHERE flow=? AND state <> 'removed' ORDER BY state, id LIMIT 1").get(flow.id)?.["id"];
    const trigger = triggerId ? store.getFlowTrigger(Number(triggerId)) : null;
    const config = trigger ? triggerConfigOf(trigger) : null;
    const start = row["button"] && config?.kind === "button" ? config : null;
    const run = store.handle.prepare("SELECT waiting FROM flow_card WHERE flow=? AND state='active' ORDER BY id DESC LIMIT 1").get(flow.id);
    const state = run ? run["waiting"] ? "Waiting" : "In progress" : trigger && trigger.failures ? "Needs attention" : trigger && trigger.state === "paused" ? "Starts paused" : "Ready";
    const questions = start?.questions ?? ["What needs doing?", "Details (optional)"];
    const summary = config && !start ? (trigger?.state === "paused" ? "Paused · " : "") + triggerHeadline(config, store, who.name).name : manualStart;
    rows.push({ id: String(flow.id) + (start ? "-" + row["button"] : ""), revision: flow.revision, href: "/flows/" + flow.id,
      name: flow.name + (start && start.label !== flow.name ? " · " + start.label : ""),
      detail: definition?.stages.map(s => s.title).join(" → ").slice(0, 500) ?? summary,
      summary, state, questions: [...questions], defaults: [], template: false });
  }
  if (saved.length <= pageSize) {
    for (const item of FLOW_TEMPLATES.filter(t => t.id !== "blank")) {
      const name = item.label.replace(/\bflow$/i, "workflow");
      rows.push({ id: "t-" + item.id, revision: 1, name, template: true, detail: item.about.replace(/\bflow\b/g, "workflow"),
        summary: item.trigger ? "Starts with labelled issues" : manualStart, state: "Template", questions: ["Workflow name"], defaults: [name] });
    }
  }
  return { projects, project: hash(repo), rows: rows.filter(row => !unsafeOnPhone(row)), offset: offset + pageSize, more: saved.length > pageSize };
}

type Draft = { workflowDraft?: ReturnType<typeof withPlanChanges>; dynamic?: WorkflowDraft; repo: string; operation: string; revision: number; title: string; lines: string[]; button: string; exact: unknown;
  /** The running job whose crew chat this turns on or off. */ chat?: { card: number; enabled: boolean; revision: number };
  proposal?: number; stamp?: string; run?: () => WorkflowResult };

function build(store: Store, who: VerifiedApprover, target: WorkflowSelection, now: Date, phone: boolean, rows?: WorkflowReviewRow[]): Draft {
  const repos = projectsFor(store, who);
  if ("chat" in target) {
    const { flow, button, detail, revision, card } = chatSetting(store, who.name, target.chat.card, target.chat.enabled);
    if (revision !== target.chat.revision || !repos.includes(flow.repo)) throw Error(changed);
    return { repo: flow.repo, revision: flow.revision, operation: "workflow-chat", title: flow.name, button,
      lines: [button + " crew chat", detail], exact: { chat: target.chat, digest: card.outputs["__approved"] }, chat: target.chat,
      run: () => applyChatChange(store, who.name, flow.repo, target.chat, now) };
  }
  if ("proposal" in target) {
    const action = currentWorkflowDraft(store, who, target.proposal, now);
    const proposal = store.getLeadProposal(target.proposal)!;
    const thread = store.getLeadThread(proposal.thread), turn = store.getLeadTurn(proposal.turn);
    const account = store.accountOf(who.name)!;
    if (thread?.approver !== who.name || thread.closedAt !== null || turn?.approver !== who.name || turn.thread !== thread.id
      || thread.scope.kind === "project" && thread.scope.key !== action.repo
      || thread.scope.kind === "task" && store.lookupRef(thread.scope.key)?.repo !== action.repo
      || !historyIncludesProject(thread.ceilingDigest, account, action.repo)
      || !repos.includes(action.repo)) throw Error("This draft is unavailable.");
    if ("replace" in target) {
      if (!action.state["compiled"] || action.state["chatButton"] || target.stamp !== action.stamp) throw Error(changed);
      const previous = dynamicRequest.parse(action.request["definition"]);
      const replacement = target.replace === "preset" ? presetDraft(previous.draft.preset, workflowTargetsOf(store, action.repo)[0]!) : target.replace;
      if (target.replace === "preset" && previous.setup?.communication === "crew") {
        for (const step of replacement.steps) if (step.kind === "task" || step.kind === "report") step.crew = { read: 5, post: true };
      }
      const definition = { draft: replacement, goal: previous.goal, ...(previous.sources && { sources: previous.sources }), ...(previous.imported && { imported: previous.imported }), ...(previous.signals && { signals: previous.signals }),
        setup: { ...previous.setup, planningBy: undefined,
          ...(target.replace === "preset" ? { communication: previous.setup?.communication ?? "auto" }
            : { communication: usesChat(replacement) ? "crew" as const : "isolated" as const, communicationBy: undefined }),
          planning: target.replace === "preset" ? "preset" as const : "dynamic" as const },
        ...(previous.replan && { replan: previous.replan }), generation: (previous.generation ?? 0) + 1 };
      const next = prepareSharedAction(store, who, "flow_create", { ...action.request, definition }, undefined, now);
      return { repo: action.repo, operation: "edit-draft", revision: definition.generation, proposal: target.proposal, stamp: action.stamp,
        title: flowReviewLabel(String(action.request["name"])), lines: next.terms, exact: next, workflowDraft: workflowCardData(definition), dynamic: replacement, button: "Save draft",
        run: () => {
          const saved = store.handle.prepare("UPDATE lead_proposal SET payload_json=? WHERE id=? AND state='pending' AND json_extract(payload_json,'$.stamp')=?")
            .run(JSON.stringify(next), target.proposal, action.stamp);
          if (!saved.changes) throw Error(changed);
          return { said: "Draft saved. Review it to start." };
        } };
    }
    const { title, button, lines, exact } = workflowDraftTerms(store, who, action, phone, rows);
    const request = action.state["compiled"] ? dynamicRequest.parse(action.request["definition"]) : null;
    const card = request && workflowCardData(request);
    return { repo: action.repo, operation: action.operation, revision: Number(action.state["revision"]), stamp: action.stamp,
      ...(request && card ? { workflowDraft: request.replan ? withPlanChanges(card, pausedWorkflow(store, who.name, request.replan).draft, request.draft) : card } : {}),
      ...(request && { dynamic: request.draft, ...(request.chatUpdate && { chat: request.chatUpdate }) }),
      title, button, proposal: target.proposal, lines, exact: { action, steps: exact } };
  }
  if ("limits" in target) {
    const card = store.getFlowCard(target.limits), flow = card && store.getFlow(card.flow);
    const old = flow && flowDefinitionOf(flow);
    if (!card || !flow || !old?.dynamic || !repos.includes(flow.repo) || flow.owner !== who.name || card.createdBy !== who.name
      || flow.revision !== target.revision || flow.state !== "active" || card.state !== "active" || !card.waiting?.endsWith("Review the limits to continue.")
      || card.outputs["__approved"] !== flowDigest(old)) throw Error(changed);
    const keys = Object.keys(target.caps) as (keyof WorkflowDraft["caps"])[];
    const before = old.dynamic.caps;
    const spending = workflowSpending(store, card, before);
    if (spending.reason !== undefined) throw Error(spending.reason);
    const { unknown, acknowledged, counted, paid, reserved } = spending;
    const raising = keys.some(k => target.caps[k] > before[k]);
    const costPause = card.waiting.startsWith(unknownCost);
    if (keys.some(k => target.caps[k] < before[k]) || !raising && !unknown.length && !costPause) throw Error(changed);
    const available = Math.max(0, target.caps.spendMicrousd - paid - reserved) / 1e6;
    const costs = [
      ...(!costPause ? [card.waiting] : []),
      ...(counted.length ? ["Unknown costs are counted at their limits for runs " + counted.join(", ") + "."] : []),
      ...(unknown.length ? ["Cost unknown for " + (unknown.length === 1 ? "run " : "runs ") + unknown.join(", ") + ".",
        "The total excludes unknown costs. You can spend up to $" + available + " more."]
        : costPause ? ["The cost is now available. $" + available + " remains for new work."] : []),
    ];
    const dynamic = { ...old.dynamic, caps: target.caps };
    const next = prepareDynamic(store, flow.repo, flow.name, { draft: dynamic, goal: card.description });
    const { definition } = next;
    if (flowDigest({ ...definition, dynamic: old.dynamic }) !== flowDigest(old)) throw Error(changed);
    return { repo: flow.repo, operation: "limits", revision: flow.revision, dynamic, title: flow.name, button: raising ? "Raise limits" : "Continue",
      lines: [...costs, ...(raising ? ["Previous limits", draftTerms(old.dynamic)[1]!, "Proposed workflow"] : []), ...next.terms],
      exact: { previous: old, next, entry: card.entry, card: card.id, unknown, counted, paid, reserved, acknowledged },
      run: () => {
        const changedFlow = flowChanged(store, { flow: flow.id }, who.name, now, () =>
          store.handle.prepare("UPDATE flow SET definition_json=?, revision=revision+1, updated_by=?, updated_at=? WHERE id=? AND revision=? AND state='active'")
            .run(JSON.stringify(definition), who.name, now.toISOString(), flow.id, flow.revision).changes === 1);
        if (!changedFlow) throw Error(changed);
        store.updateFlowCard(card.id, { outputs: { ...card.outputs, __approved: flowDigest(definition),
          ...(unknown.length && { __unknownCosts: JSON.stringify([...acknowledged, ...unknown]) }) }, waiting: null }, now);
        store.recordAction({ at: now.toISOString(), actor: who.name, repo: flow.repo, taskId: null, runId: null, source: "request",
          action: raising ? "workflow limits raised" : "workflow continued", outcome: "accepted", detail: JSON.stringify({ card: card.id, before, after: target.caps, unknown }) });
        return { said: "Workflow resumed.", revision: flow.revision + 1 };
      } };
  }
  if ("change" in target) return prepareChange(store, who, target, now, phone, rows);
  if ("edit" in target) return prepareWorkflowEdit(store, who, target, now, phone, rows);
  const repo = repos.find(r => hash(r) === target.project);
  if (!repo) throw Error("Choose an available project.");
  const { id, revision } = target;
  const answers = target.answers.map(a => a.trim());
  if (id.startsWith("w-")) {
    if (canonicalProject(repo) !== repo) throw Error("This project is unavailable.");
    const source = findRecipe(store, who.name, repo, id.slice(2));
    if (!source || source.revision !== revision) throw Error(changed);
    const inputs = source.document.version === 2 ? source.document.inputs : [];
    const feature = source.id === "small-feature";
    if (answers.length !== (feature ? 1 : inputs.length)) throw Error(changed);
    if (feature && !answers[0]) throw new WorkflowFieldError(0, "Describe the feature to build.");
    const doc = resolveRecipe(feature ? { ...source.document, goal: answers[0]! } : source.document, new Map(inputs.map((q, i) => [q.key, answers[i]!])));
    if (phone && (doc.schedule || doc.costCeilingUsd !== null)) throw Error(onMac);
    const start = doc.schedule ? "Paused · " + scheduleWords(doc.schedule) : manualStart;
    const lines = [
      "Starts · " + start, doc.goal,
      ...(doc.schedule ? [] : ["Runs once under the usual project approvals."]),
      ...(doc.outOfScope ? ["Outside this work · " + doc.outOfScope] : []), ...doc.touches.map(t => "May change · " + t),
      ...doc.acceptance.map(a => ["Check · " + a.statement, a.how, a.evidence.map(kind => EVIDENCE_WORDS[kind] ?? kind).join(", ")].filter(Boolean).join("\n")), doc.planning === "required" ? "Plans first." : doc.planning === "skip" ? "Starts without a plan." : "Plans if needed.",
      doc.deliverable === "report" ? "Writes a report." : "Makes changes on a new branch.",
      ...(doc.costCeilingUsd ? ["Cost limit · $" + doc.costCeilingUsd] : []),
    ];
    rows?.push({ kind: "fact", label: "Starts", text: start }, { kind: "fact", label: "Your request", text: doc.goal },
      { kind: "fact", label: "Details", text: lines.slice(2).join("\n") });
    return { repo, revision, operation: "launch", title: doc.name, button: doc.schedule ? "Create paused" : "Start", exact: { source, doc }, lines,
      run: () => {
        const preview = createWorkflowPreview(store, who.name, repo, doc, source.id, now);
        const made = launchWorkflow(store, who.name, repo, preview.token, now, false);
        return made.flowId ? { said: "Workflow saved with its schedule paused.", href: "/flows/" + made.flowId }
          : { said: "Workflow started.", href: "/t/" + made.taskId };
      } };
  }
  if (id.startsWith("t-")) {
    const item = FLOW_TEMPLATES.find(t => t.id === id.slice(2) && t.id !== "blank");
    if (!item || revision !== 1) throw Error(changed);
    const title = answers[0];
    if (answers.length !== 1) throw Error(changed);
    if (!title) throw new WorkflowFieldError(0, "Give the workflow a name.");
    if (title.length > 80) throw new WorkflowFieldError(0, "Keep the name under 80 characters.");
    let trigger: TriggerConfig | undefined;
    if (item.trigger) {
      try { trigger = validateTriggerConfig(item.trigger, { store, flow: { id: 0, repo }, definition: item.definition, actor: who.name }); }
      catch (error) {
        if (item.trigger.kind !== "github") throw error;
        throw Error("Choose a project with a saved GitHub repository.");
      }
    }
    const steps = workflowDrawing(store, who, repo, item.definition, phone, { trigger }, rows);
    return { repo, revision, title, operation: "template", button: "Create workflow", exact: steps.exact, lines: steps.lines,
      run: () => {
        const flow = store.createFlow({ repo, name: title, definitionJson: JSON.stringify(item.definition), by: who.name }, now);
        if (trigger) {
          const added = addFlowTriggerTo(store, store.getFlow(flow)!, trigger, who.name, now, null);
          if (!added.ok) throw Error(added.message);
        }
        return { said: "Workflow created.", href: "/flows/" + flow };
      } };
  }
  if (!/^[1-9]\d*(-[1-9]\d*)?$/.test(id)) throw Error(changed);
  const [flowId, buttonId] = id.split("-").map(Number);
  const flow = store.getFlow(flowId!);
  if (!flow || flow.state !== "active" || flow.repo !== repo || flow.revision !== revision) throw Error(changed);
  const definition = flowDefinitionOf(flow);
  if (!definition || definition.dynamic) throw Error(changed);
  const button = buttonId ? store.getFlowTrigger(buttonId) : null;
  if (buttonId ? !button || button.flow !== flow.id || button.state !== "active"
    : store.handle.prepare("SELECT 1 FROM flow_trigger WHERE flow=? AND kind='button' AND state='active' LIMIT 1").get(flow.id)) throw Error(changed);
  const prepared = button && prepareFlowButton(store, button, answers, who.name, now);
  if (prepared && !prepared.ok) throw Error(prepared.message);
  const config = prepared?.config;
  if (answers.length !== (config?.questions.length ?? 2) || !answers[0]) throw Error("Answer the first question.");
  const description = prepared?.description ?? answers[1]!;
  const text = flowCardText(prepared?.title ?? answers[0], description);
  if ("problem" in text || text.title !== answers[0] || (text.description ?? "") !== description) {
    if (answers[0].length > 200) throw new WorkflowFieldError(0, config ? "Keep this answer under 200 characters." : titleHint);
    if (/[\r\n\t]/.test(answers[0])) throw new WorkflowFieldError(0, "Keep the title on one line.");
    if (description.length > 4000) {
      const longest = answers.slice(1).reduce((a, b) => b.length > a.length ? b : a, "");
      throw new WorkflowFieldError(answers.indexOf(longest, 1), "Shorten this answer. Details can hold 4,000 characters including the questions.");
    }
    throw Error("Check the saved questions for sensitive text.");
  }
  const zone = config?.zone ?? definition.start;
  const steps = workflowDrawing(store, who, repo, definition, phone, { flow, trigger: config, first: zone, pressed: button?.id }, rows);
  const request = config ? flowReviewLabel(config.questions[0]!) + "\n" + flowReviewLabel(text.title) : flowReviewLabel(text.title);
  const details = description ? [flowReviewDetails(description)] : [];
  rows?.push({ kind: "fact", label: "Your request", text: request });
  if (details.length) rows?.push({ kind: "fact", label: "Details", text: details[0]! });
  return { repo, revision, title: flow.name, button: "Start", operation: button ? "button" : "manual",
    lines: [request, ...details, ...steps.lines],
    exact: { flow: flow.id, steps: steps.exact, button: button && [button.id, button.updatedAt, config], text },
    run: () => {
      const added = prepared ? prepared.press()
        : addCardToFlow(store, flow, { ...text, stage: zone, words: "own" }, who.name, now);
      if (!added.ok) throw Error(added.message);
      return { said: "Workflow started.", href: "/flows/" + flow.id + "?card=" + added.card };
    } };
}

function review(store: Store, who: VerifiedApprover, raw: unknown, now: Date, phone: boolean, rows?: WorkflowReviewRow[]) {
  const target = selection.parse(raw);
  if (phone && "answers" in target && target.answers.some(unsafeOnPhone)) throw Error(onMac);
  const draft = build(store, who, target, now, phone, rows);
  const { repo, title, lines, button, operation, revision, proposal = 0, stamp = "", exact } = draft;
  const display = { title: proposal ? title : flowReviewLabel(title), project: projectName(repo), lines, button };
  if (draft.dynamic && unsafeOnPhone({ display, exact })) throw Error(changed);
  if (!proposal && !draft.dynamic) checkWorkflowText([title, display.project, ...lines], phone);
  if (phone && !draft.dynamic && (unsafeOnPhone({ display, exact }) || !phoneReviewFits(display))) throw Error(onMac);
  const digest = hash({ target, operation, revision, repo, exact, display, actor: who.name, generation: who.generation, ceiling: who.ceilingDigest });
  const binding: WorkflowBinding = { verb: "flow", action: "workflow", stamp, operation, revision, proposal, project: hash(repo), sawDigest: digest, title: button + " · " + display.title };
  return { draft, binding, display: { ...display, digest } };
}

// Explain an already refused preview. Neither the selection nor the confirmation path uses these hints.
function explainRefusal(raw: unknown, phone: boolean, error: unknown): never {
  if (error instanceof WorkflowFieldError || !(error instanceof Error) || error.message === changed) throw error;
  if (raw && typeof raw === "object" && "answers" in raw && Array.isArray(raw.answers) && "id" in raw && typeof raw.id === "string") {
    const input = raw.id.startsWith("w-") && raw.id !== "w-small-feature";
    for (const [i, value] of raw.answers.entries()) {
      if (typeof value !== "string") throw error;
      const answer = value.trim();
      if (value.length > 4000) throw new WorkflowFieldError(i, !i && /^[1-9]\d*$/.test(raw.id) ? titleHint : "Keep this answer under 4,000 characters.");
      if ((!i || input) && !answer) throw new WorkflowFieldError(i, "Answer this question.");
      if (hasDisguisedText(phone ? value : answer)) throw new WorkflowFieldError(i, "Remove hidden characters from this answer.");
      if (phone ? unsafeOnPhone(answer) : scanForSecrets(answer).length > 0) throw new WorkflowFieldError(i, "Remove the secret from this answer.");
      if (input && answer.length > 500) throw new WorkflowFieldError(i, "Keep this answer under 500 characters.");
      if (input && /\{\{|\}\}/.test(answer)) throw new WorkflowFieldError(i, "Remove input placeholders from this answer.");
    }
  }
  throw error;
}

export function previewWorkflow(store: Store, who: VerifiedApprover, target: unknown, now: Date, phone: boolean): WorkflowReview {
  const rows: WorkflowReviewRow[] = [];
  let reviewed;
  const cursor = target && typeof target === "object" && "cursor" in target
    ? z.strictObject({ page: z.int().positive(), key: z.string() }).parse(target.cursor) : null;
  const raw = cursor ? Object.fromEntries(Object.entries(target as object).filter(([k]) => k !== "cursor")) : target;
  try { reviewed = review(store, who, raw, now, phone, rows); }
  catch (error) { return explainRefusal(target, phone, error); }
  const { draft, display } = reviewed;
  if (draft.dynamic) {
    const subject = phone ? "workflow-phone" : "workflow", id = draft.proposal ?? 0;
    const page = cursor?.page ?? 0;
    const groups: string[][] = [[]];
    const split = (value: string, size: number): string[] => {
      if (Buffer.byteLength(JSON.stringify(value)) <= size) return [value];
      const middle = Math.floor(value.length / 2);
      const end = middle + (/[\uDC00-\uDFFF]/.test(value[middle]!) ? 1 : 0);
      return [...split(value.slice(0, end), size), ...split(value.slice(end), size)];
    };
    for (const line of display.lines.flatMap(text => split(text, 6000))) {
      const last = groups.at(-1)!;
      if (last.length >= 40 || Buffer.byteLength(JSON.stringify([...last, line])) > 6000) groups.push([line]);
      else last.push(line);
    }
    const parts = split(JSON.stringify(draft.dynamic), 6500);
    while (groups.length < parts.length) {
      const index = groups.findIndex(group => group.length > 1);
      if (index < 0) break;
      groups.splice(index + 1, 0, groups[index]!.splice(Math.ceil(groups[index]!.length / 2)));
    }
    const lines = groups[page] ?? [], source = parts[page] ?? "";
    const more = page + 1 < Math.max(parts.length, groups.length);
    const reply = { ...display, ...(page === 0 && { workflowDraft: draft.workflowDraft }), lines, source, stamp: draft.stamp ?? "", rows: [], nonce: "" };
    if (!phoneReviewFits(reply)) throw Error(changed);
    if (store.isDemo()) return more ? { ...reply, next: { page: page + 1, key: "" } } : reply;
    return store.transact(() => {
      if (cursor && !store.consumeCeremonyNonce(hash(cursor.key), who.name, subject, id, hash([display.digest, page]), now)) throw Error(changed);
      const key = randomBytes(24).toString("hex");
      if (!store.mintCeremonyNonce({ hash: hash(key), approver: who.name, subject, subjectId: id,
        digest: more ? hash([display.digest, page + 1]) : display.digest, ttlMs: 600_000 }, now).ok) throw Error("Too many reviews are open. Try again later.");
      return more ? { ...reply, next: { page: page + 1, key } } : { ...reply, nonce: key };
    });
  }
  if (cursor) throw Error(changed);
  const order = { fact: 0, note: 1, step: 2, branch: 2 };
  rows.sort((a, b) => order[a.kind] - order[b.kind]);
  if (store.isDemo()) return { ...display, rows, nonce: "" };
  const nonce = randomBytes(24).toString("hex");
  if (!store.mintCeremonyNonce({ hash: hash(nonce), approver: who.name, subject: phone ? "workflow-phone" : "workflow",
    subjectId: draft.proposal ?? 0, digest: display.digest, ttlMs: 600_000 }, now).ok) throw Error("Too many reviews are open. Try again later.");
  return { ...display, rows, nonce };
}

const liveReview = (store: Store, draft: Draft) =>
  workflowNeedsLive(store, draft.repo, draft.exact, draft.operation);

export function workflowChallenge(store: Store, who: VerifiedApprover, params: Record<string, unknown>, now: Date, eligible?: (allowed: boolean) => void) {
  const { binding, draft } = review(store, who, params["workflow"], now, true);
  if (binding.sawDigest !== params["digest"] || typeof params["nonce"] !== "string" || store.isDemo()) throw Error(changed);
  const nonce = hash(params["nonce"]);
  if (!store.handle.prepare("SELECT 1 FROM ceremony_nonce WHERE hash=? AND approver=? AND subject='workflow-phone' AND subject_id=? AND digest=? AND consumed_at IS NULL AND expires_at >= ?")
    .get(nonce, who.name, binding.proposal, binding.sawDigest, now.toISOString())) throw Error(changed);
  const { chat } = draft;
  eligible?.(!liveReview(store, draft) && !(chat && crewSwitchWouldNeedLive(store, draft.repo, chat.card, () => applyChatChange(store, who.name, draft.repo, chat, now))));
  return { ...binding, review: nonce };
}

/** `phone` without a proof: only what an iPhone may do without a passkey, which is turning a running job's crew chat off
 * where no protected project or release is involved. */
export function confirmWorkflow(store: Store, who: VerifiedApprover, params: Record<string, unknown>, now: Date, root: string, proof?: PasskeyActionProof, phone = !!proof): WorkflowResult {
  return store.transact(() => {
    const { draft, binding, display } = review(store, who, params["workflow"], now, phone);
    if (phone && !proof && (draft.chat?.enabled !== false || !draft.run)) throw new PhoneProofRequired(false);
    if (proof?.kind === "lease" && liveReview(store, draft)) throw new PhoneProofRequired(true);
    if (store.isDemo() || display.digest !== params["digest"] || typeof params["nonce"] !== "string" ||
      !store.consumeCeremonyNonce(hash(params["nonce"]), who.name, phone ? "workflow-phone" : "workflow", binding.proposal, display.digest, now)) throw Error(changed);
    const execute = (workflowTap?: WorkflowTap) => {
      if (draft.run) return draft.run();
      const result = confirmLeadProposal(store, who, binding.proposal, now, { authority: "full", evidenceRoot: root,
        ...(workflowTap ? { via: "phone", workflowTap, deviceId: workflowTap.device } : { via: "web", person: true, confirm: true,
          actionReview: { nonce: mintSharedActionReview(store, who, binding.proposal, root, now).nonce, password: "" } }) });
      if (!result.ok) throw Error(result.said);
      return { said: draft.workflowDraft?.change ? result.said : !draft.dynamic && binding.operation === "flow_create" ? "Workflow created." : "Workflow started.", ...(result.href ? { href: result.href } : {}) };
    };
    const result = proof ? withWorkflowTap(store, who, draft.repo, { ...binding, review: hash(params["nonce"]) }, proof, now, execute) : execute();
    if (phone && (!proof || proof.kind === "lease") && draft.chat && crewSwitchNeedsLive(store, draft.repo, draft.chat)) throw new PhoneProofRequired(true);
    return result;
  });
}
