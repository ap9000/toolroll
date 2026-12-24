/** A picker doesn't create a Lead thread. Reconstruct its selection under the caller's current project access on
 * every read and write. The only passkey target is a whole, server-built review, never a chat or Page string. */
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { currentWorkflowDraft, mintSharedActionReview } from "./chat-actions.js";
import { confirmLeadProposal } from "./lead-doors.js";
import { canonicalJson, sha256 } from "./companion/webauthn.js";
import type { PasskeyAssertionProof } from "./companion/passkey-gate.js";
import { changed, checkWorkflowText, onMac, workflowDraftTerms, workflowDrawing } from "./workflow-terms.js";
import { hasDisguisedText } from "./decision.js";
import { scanForSecrets } from "./evidence.js";
import { addCardToFlow, flowCardText, flowDefinitionOf } from "./flow-engine.js";
import { EVIDENCE_WORDS } from "./approval-summary.js";
import { describeSchedule, parseSchedule } from "./flow-schedule.js";
import { addFlowTriggerTo, prepareFlowButton, triggerConfigOf, triggerHeadline, validateTriggerConfig, type TriggerConfig } from "./flow-triggers.js";
import { FLOW_TEMPLATES, flowReviewLabel } from "./flows.js";
import { historyIncludesProject, reproveApprover, type VerifiedApprover } from "./principal.js";
import { canonicalProject, projectName } from "./project.js";
import { createWorkflowPreview, findRecipe, launchWorkflow, resolveRecipe, starterRecipes } from "./recipes.js";
import type { Store } from "./store.js";
import { withWorkflowTap, type WorkflowBinding, type WorkflowTap } from "./workflow-tap.js";

export { onMac };

const hash = (data: unknown) => sha256(canonicalJson(data)).toString("hex");
const unsafe = (words: string) => hasDisguisedText(words) || scanForSecrets(words).length > 0 || /\{\{\s*secret\s*\.|\b(?:authorization|cookie|api[-_]key|password|access_token)\b\s*["']?\s*[:=]/i.test(words);
const selection = z.union([
  z.strictObject({ proposal: z.int().positive() }),
  z.strictObject({ project: z.string(), id: z.string(), revision: z.int().positive(), answers: z.array(z.string().max(4000)).max(8) }),
]);
export type WorkflowSelection = z.infer<typeof selection>;
export type WorkflowRow = { id: string; revision: number; name: string; summary: string; state: string; template: boolean;
  questions: string[]; defaults: string[]; detail?: string; href?: string };
export type WorkflowReview = { title: string; project: string; lines: string[]; button: string; digest: string; nonce: string };
export type WorkflowResult = { said: string; href?: string };
export type WorkflowList = { projects: { id: string; name: string }[]; project: string; rows: WorkflowRow[]; offset?: number; more: boolean };

function projectsFor(store: Store, who: VerifiedApprover) {
  if (!reproveApprover(store, who).ok) throw Error("Sign in again.");
  return who.repos.filter(repo => store.accountCanAccess(who.name, repo));
}

const featureQuestion = "What feature should we build?";
const pageSize = 20;
const scheduleWords = (value: string) => describeSchedule(parseSchedule(value)!);

/** Page by selectable row, including each button. No histories or definitions in the response. */
export function workflowList(store: Store, who: VerifiedApprover, project?: string, offset = 0): WorkflowList {
  if (!Number.isSafeInteger(offset) || offset < 0) throw Error(changed);
  const repos = projectsFor(store, who);
  const repo = project ? repos.find(r => hash(r) === project || r === project) : repos[0];
  if (project && !repo) throw Error("Choose an available project.");
  const projects = repos.slice(0, 100).map(r => ({ id: hash(r), name: projectName(r).slice(0, 200) }));
  if (!repo) return { projects, project: "", rows: [], more: false };
  const rows: WorkflowRow[] = [];
  const saved = store.handle.prepare(`SELECT * FROM (
      SELECT 0 AS kind, f.id AS id, b.id AS button FROM flow f LEFT JOIN flow_trigger b
        ON b.flow=f.id AND b.kind='button' AND b.state='active' WHERE f.repo=? AND f.state='active'
      UNION ALL SELECT 1, id, NULL FROM workflow_recipe WHERE repo=? GROUP BY id
    ) ORDER BY kind, id DESC, button LIMIT ? OFFSET ?`).all(repo, repo, pageSize + 1, offset);
  const templates = saved.length <= pageSize ? starterRecipes().map(item => ({ kind: 1, id: item.id, button: null })) : [];
  for (const row of [...saved.slice(0, pageSize), ...templates]) {
    if (row["kind"] === 1) {
      const item = findRecipe(store, who.name, repo, String(row["id"]));
      if (!item) continue;
      const doc = item.document, inputs = doc.version === 2 ? doc.inputs : [];
      const questions = item.id === "small-feature" ? [featureQuestion] : inputs.map(q => q.label);
      rows.push({ id: "w-" + item.id, revision: item.revision, name: doc.name, template: !item.repo, state: item.repo ? "Ready" : "Template",
        summary: questions.length ? "Asks · " + questions[0] : doc.schedule ? "Starts paused · " + scheduleWords(doc.schedule) : "When you start it",
        detail: doc.description, questions, defaults: inputs.map(q => q.defaultValue ?? "") });
      continue;
    }
    const flow = store.getFlow(Number(row["id"]))!;
    const triggerId = row["button"] ?? store.handle.prepare("SELECT id FROM flow_trigger WHERE flow=? AND state <> 'removed' ORDER BY state, id LIMIT 1").get(flow.id)?.["id"];
    const trigger = triggerId ? store.getFlowTrigger(Number(triggerId)) : null;
    const config = trigger ? triggerConfigOf(trigger) : null;
    const start = row["button"] && config?.kind === "button" ? config : null;
    const run = store.handle.prepare("SELECT waiting FROM flow_card WHERE flow=? AND state='active' ORDER BY id DESC LIMIT 1").get(flow.id);
    const state = run ? run["waiting"] ? "Waiting" : "In progress" : trigger && trigger.failures ? "Needs attention" : trigger && trigger.state === "paused" ? "Starts paused" : "Ready";
    const questions = start?.questions ?? ["What needs doing?", "Details (optional)"];
    const summary = start ? "Asks · " + questions[0] : config ? "Starts · " + triggerHeadline(config, store).name : "When you start it";
    rows.push({ id: String(flow.id) + (start ? "-" + row["button"] : ""), revision: flow.revision, href: "/flows/" + flow.id,
      name: flow.name + (start && start.label !== flow.name ? " · " + start.label : ""),
      detail: flowDefinitionOf(flow)?.stages.map(s => s.title).join(" → ").slice(0, 500) ?? summary,
      summary, state, questions: [...questions], defaults: [], template: false });
  }
  if (saved.length <= pageSize) {
    for (const item of FLOW_TEMPLATES.filter(t => t.id !== "blank")) {
      const name = item.label.replace(/\bflow$/i, "workflow");
      rows.push({ id: "t-" + item.id, revision: 1, name, template: true, detail: item.about.replace(/\bflow\b/g, "workflow"),
        summary: item.trigger ? "Starts with labelled issues" : "When you start it", state: "Template", questions: ["Workflow name"], defaults: [name] });
    }
  }
  return { projects, project: hash(repo), rows: rows.filter(row => !unsafe(JSON.stringify(row))), offset: offset + pageSize, more: saved.length > pageSize };
}

type Draft = { repo: string; operation: string; revision: number; title: string; lines: string[]; button: string; exact: unknown;
  proposal?: number; stamp?: string; run?: () => WorkflowResult };

function build(store: Store, who: VerifiedApprover, target: WorkflowSelection, now: Date, phone: boolean): Draft {
  const repos = projectsFor(store, who);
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
    const { title, button, lines, exact } = workflowDraftTerms(store, who, action, phone);
    return { repo: action.repo, operation: action.operation, revision: Number(action.state["revision"]), stamp: action.stamp,
      title, button, proposal: target.proposal, lines, exact: { action, steps: exact } };
  }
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
    if (answers.length !== (feature ? 1 : inputs.length) || feature && !answers[0]) throw Error(changed);
    const doc = resolveRecipe(feature ? { ...source.document, goal: answers[0]! } : source.document, new Map(inputs.map((q, i) => [q.key, answers[i]!])));
    if (phone && (doc.schedule || doc.costCeilingUsd !== null)) throw Error(onMac);
    return { repo, revision, operation: "launch", title: doc.name, button: doc.schedule ? "Create paused" : "Start", exact: { source, doc },
      lines: [doc.schedule ? "Creates a paused schedule · " + scheduleWords(doc.schedule) : "Runs once under the usual project approvals.",
        doc.goal, ...(doc.outOfScope ? ["Outside this work · " + doc.outOfScope] : []), ...doc.touches.map(t => "May change · " + t),
        ...doc.acceptance.map(a => ["Check · " + a.statement, a.how, a.evidence.map(kind => EVIDENCE_WORDS[kind] ?? kind).join(", ")].filter(Boolean).join("\n")), doc.planning === "required" ? "Plans first." : doc.planning === "skip" ? "Starts without a plan." : "Plans if needed.",
        doc.deliverable === "report" ? "Writes a report." : "Makes changes on a new branch.",
        ...(doc.costCeilingUsd ? ["Cost limit · $" + doc.costCeilingUsd] : [])],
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
    if (!title || title.length > 80 || answers.length !== 1) throw Error("Give the workflow a name up to 80 characters.");
    let trigger: TriggerConfig | undefined;
    if (item.trigger) {
      try { trigger = validateTriggerConfig(item.trigger, { store, flow: { id: 0, repo }, definition: item.definition, actor: who.name }); }
      catch (error) {
        if (item.trigger.kind !== "github") throw error;
        throw Error("Choose a project with a saved GitHub repository.");
      }
    }
    const steps = workflowDrawing(store, who, repo, item.definition, phone, { trigger });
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
  if (!definition) throw Error(changed);
  const button = buttonId ? store.getFlowTrigger(buttonId) : null;
  if (buttonId ? !button || button.flow !== flow.id || button.state !== "active"
    : store.handle.prepare("SELECT 1 FROM flow_trigger WHERE flow=? AND kind='button' AND state='active' LIMIT 1").get(flow.id)) throw Error(changed);
  const prepared = button && prepareFlowButton(store, button, answers, who.name, now);
  if (prepared && !prepared.ok) throw Error(prepared.message);
  const config = prepared?.config;
  if (answers.length !== (config?.questions.length ?? 2) || !answers[0]) throw Error("Answer the first question.");
  const description = prepared?.description ?? answers[1]!;
  const text = flowCardText(prepared?.title ?? answers[0], description);
  if ("problem" in text || text.title !== answers[0] || (text.description ?? "") !== description) throw Error("Use a short title and plain text without secrets.");
  const zone = config?.zone ?? definition.start;
  const steps = workflowDrawing(store, who, repo, definition, phone, { flow, trigger: config, first: zone, pressed: button?.id });
  return { repo, revision, title: flow.name, button: "Start", operation: button ? "button" : "manual",
    lines: [config ? flowReviewLabel(config.questions[0]!) + "\n" + flowReviewLabel(text.title) : flowReviewLabel(text.title),
      ...(description ? [flowReviewLabel(description)] : []), ...steps.lines],
    exact: { flow: flow.id, steps: steps.exact, button: button && [button.id, button.updatedAt, config], text },
    run: () => {
      const added = prepared ? prepared.press()
        : addCardToFlow(store, flow, { ...text, stage: zone }, who.name, now);
      if (!added.ok) throw Error(added.message);
      return { said: "Workflow started.", href: "/flows/" + flow.id + "?card=" + added.card };
    } };
}

function review(store: Store, who: VerifiedApprover, raw: unknown, now: Date, phone: boolean) {
  const target = selection.parse(raw);
  if (phone && "answers" in target && target.answers.some(unsafe)) throw Error(onMac);
  const draft = build(store, who, target, now, phone);
  const { repo, title, lines, button, operation, revision, proposal = 0, stamp = "", exact } = draft;
  const display = { title: proposal ? title : flowReviewLabel(title), project: projectName(repo), lines, button };
  const words = JSON.stringify({ display, exact });
  if (!proposal) checkWorkflowText([title, display.project, ...lines], phone);
  if (phone && (unsafe(words) || lines.length > 40 || Buffer.byteLength(JSON.stringify(display)) > 22 * 1024)) throw Error(onMac);
  const digest = hash({ target, operation, revision, repo, exact, display, actor: who.name, generation: who.generation, ceiling: who.ceilingDigest });
  const binding: WorkflowBinding = { verb: "flow", action: "workflow", stamp, operation, revision, proposal, project: hash(repo), sawDigest: digest, title: button + " · " + display.title };
  return { draft, binding, display: { ...display, digest } };
}

export function previewWorkflow(store: Store, who: VerifiedApprover, target: unknown, now: Date, phone: boolean): WorkflowReview {
  const { draft, display } = review(store, who, target, now, phone);
  if (store.isDemo()) return { ...display, nonce: "" };
  const nonce = randomBytes(24).toString("hex");
  if (!store.mintCeremonyNonce({ hash: hash(nonce), approver: who.name, subject: phone ? "workflow-phone" : "workflow",
    subjectId: draft.proposal ?? 0, digest: display.digest, ttlMs: 600_000 }, now).ok) throw Error("Too many reviews are open. Try again later.");
  return { ...display, nonce };
}

export function workflowChallenge(store: Store, who: VerifiedApprover, params: Record<string, unknown>, now: Date) {
  const { binding } = review(store, who, params["workflow"], now, true);
  if (binding.sawDigest !== params["digest"] || typeof params["nonce"] !== "string" || store.isDemo()) throw Error(changed);
  return { ...binding, review: hash(params["nonce"]) };
}

export function confirmWorkflow(store: Store, who: VerifiedApprover, params: Record<string, unknown>, now: Date, root: string, proof?: PasskeyAssertionProof): WorkflowResult {
  return store.transact(() => {
    const { draft, binding, display } = review(store, who, params["workflow"], now, !!proof);
    if (store.isDemo() || display.digest !== params["digest"] || typeof params["nonce"] !== "string" ||
      !store.consumeCeremonyNonce(hash(params["nonce"]), who.name, proof ? "workflow-phone" : "workflow", binding.proposal, display.digest, now)) throw Error(changed);
    const execute = (workflowTap?: WorkflowTap) => {
      if (draft.run) return draft.run();
      const result = confirmLeadProposal(store, who, binding.proposal, now, { authority: "full", evidenceRoot: root,
        ...(workflowTap ? { via: "phone", workflowTap, deviceId: workflowTap.device } : { via: "web", person: true, confirm: true,
          actionReview: { nonce: mintSharedActionReview(store, who, binding.proposal, root, now).nonce, password: "" } }) });
      if (!result.ok) throw Error(result.said);
      return { said: binding.operation === "flow_create" ? "Workflow created." : "Workflow started.", ...(result.href ? { href: result.href } : {}) };
    };
    return proof ? withWorkflowTap(store, who, draft.repo, { ...binding, review: hash(params["nonce"]) }, proof, now, execute) : execute();
  });
}
