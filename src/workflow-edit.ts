import { z } from "zod";
import { canonicalJson, sha256 } from "./companion/webauthn.js";
import { MAX_FRAME_PAYLOAD_BYTES } from "./companion/framing.js";
import { stageReferenceProblems } from "./contracts/stage-output.js";
import { HEADERS_MAX, ROUTES_MAX, SECRETS_MAX, ZONE_ID } from "./contracts/flow.js";
import { hasDisguisedText } from "./decision.js";
import { scanForSecrets } from "./evidence.js";
import { crossProjectProblem, flowDefinitionOf } from "./flow-engine.js";
import { addFlowTriggerTo, describeTrigger, validateTriggerConfig, type TriggerConfig } from "./flow-triggers.js";
import { FLOW_KIND_WORDS, FLOW_STAGE_KINDS, FLOW_TEMPLATES, flowReviewLabel, readFlowDefinition, stepWords,
  type FlowDefinition, type FlowStageKind } from "./flows.js";
import { isRecord } from "./is-record.js";
import { reproveApprover, type VerifiedApprover } from "./principal.js";
import { projectName } from "./project.js";
import { projectToolsOf } from "./project-tools.js";
import type { FlowRow, Store } from "./store.js";
import { labelOf } from "./subagent-admin.js";
import { TEXT_LIMITS as limits } from "./text-limits.js";
import { changed, manualStart, onMac, workflowDrawing, type WorkflowReviewRow } from "./workflow-terms.js";

export const editSelection = z.strictObject({
  project: z.string(), id: z.string(), revision: z.int().positive(),
  edit: z.strictObject({ name: z.string(), owner: z.string(), start: z.string(), stages: z.array(z.unknown()) }),
});
type Selection = z.infer<typeof editSelection>;
type Patch = Record<string, unknown>;
type Choice = { label: string; set: Patch };
type WorkflowField = {
  path: string; label: string; hint?: string; empty?: string; min?: number; max?: number;
  input: "text" | "longText" | "choice" | "toggle" | "step" | "duration" | "limit" | "time" | "percent" | "list";
  options?: Choice[]; item?: WorkflowField[]; add?: string; when?: { path: string; is: unknown[] };
};
type StepSummary = Pick<FlowDefinition["stages"][number], "id" | "title" | "kind">;
type Kind = { kind: FlowStageKind; label: string; about: string; symbol: string; defaults: Patch; fields: WorkflowField[] };
export type WorkflowEdit = {
  project: string; projectName: string; id: string; revision: number; template: boolean; name: string; owner: string;
  owners: { value: string; label: string }[]; starts: string; button: string; readOnly: string | null;
  start: string; stages: (StepSummary & Partial<FlowDefinition["stages"][number]>)[]; kinds: Kind[];
};

const option = (label: string, set: Patch): Choice => ({ label, set });
const choice = (path: string, label: string, options: Choice[]): WorkflowField => ({ path, label, input: "choice", options });
const text = (path: string, label: string, max: number, long = false, hint?: string): WorkflowField =>
  ({ path, label, input: long ? "longText" : "text", max, ...(hint ? { hint } : {}) });
const list = (path: string, label: string, min: number, max: number, add: string, item: WorkflowField[]): WorkflowField =>
  ({ path, label, input: "list", min, max, add, item });
const to: WorkflowField = { path: "to", label: "Goes to", input: "step" };
const answer = text("answer", "Answer", limits.flowAnswer);
const routes = list("routes", "Answers (optional)", 0, ROUTES_MAX, "Add an answer", [answer, to]);
const fill = "Fill-ins include {{card.title}}, {{card.description}}, {{card.email}} and {{stage.<step id>}}.";
const instructions = text("instructions", "What the agent should do", limits.flowInstructions, true,
  "Use {{card.title}}, {{card.description}}, {{note}} for the latest send-back note, or {{stage.<step id>}} for an earlier report.");
const fails = { approval: "If sent back", sort: "If it isn't sure", subagent: "If it can't handle it", "pull-request": "If checks fail", choose: "If they reply",
  task: "If it fails", report: "If it fails", check: "If it fails", update: "If it fails", request: "If it fails", email: "If it fails", tool: "If it fails" };

function kindsFor(store: Store, repo: string, projects: readonly string[], owners: WorkflowEdit["owners"], phone: boolean): Kind[] {
  const mates = store.subagents([repo]);
  const scripts = store.flowScripts(repo).filter(s => !phone || (!s.held && !s.file));
  const tools = projectToolsOf(store, repo);
  const firstTool = tools[0];
  const firstFunction = (tool: typeof firstTool) => tool?.lastTest?.ok ? tool.lastTest.tools[0] ?? "" : "";
  const decider = (label: string, approver: string | null, toOwner: boolean, subagent: string | null = null) =>
    option(label, { approver, toOwner, subagent });
  const wait = (input: WorkflowField["input"], path: string, label: string, ...is: string[]): WorkflowField =>
    ({ path, label, input, when: { path: "wait.for", is } });
  const entries: Record<FlowStageKind, [string, Patch, ...WorkflowField[]]> = {
    inbox: ["tray", {}],
    task: ["hammer", { instructions: "{{card.title}}\n\n{{card.description}}", planning: "auto" }, instructions,
      ...(projects.length > 1 ? [choice("repo", "Builds in", [
        option(projectName(repo) + " (this workflow's project)", { repo: null }),
        ...projects.filter(path => path !== repo).map(path => option(projectName(path), { repo: path })),
      ])] : []),
      choice("planning", "Plan first?", [option("Let Toolroll decide", { planning: "auto" }), option("Always plan first", { planning: "required" }), option("Build directly", { planning: "skip" })])],
    report: ["magnifyingglass", { instructions: "{{card.title}}\n\n{{card.description}}" }, instructions],
    approval: ["person.badge.checkmark", { toOwner: true }, choice("approver", "Who decides", [
      ...mates.map(m => decider(labelOf(m) + " (subagent), handing hard ones to the workflow's owner", null, true, m.handle)),
      decider("The workflow's owner, in their chat app", null, true), decider("Anyone who can approve", null, false),
      ...owners.map(o => decider(o.label, o.value, false)),
    ])],
    check: ["terminal", { script: scripts[0]?.name ?? null, runIn: "folder" },
      choice("script", "Script", scripts.map(s => option(s.name, { script: s.name }))),
      choice("runIn", "Runs in", [option("An empty folder", { runIn: "folder" }), option("A copy of the project, at the card's work", { runIn: "copy" })]),
      { path: "browser", label: "Starts a browser", input: "toggle", hint: "Playwright's Chromium runs only once a person allows browser use for this workflow." },
      { ...routes, hint: "If its last line is “goto: answer”, the card goes where that answer leads." },
      list("secrets", "Secrets", 0, SECRETS_MAX, "Add a secret", [text("", "Secret name", 64)])],
    "pull-request": ["arrow.triangle.pull", {}, { ...choice("merge", "When checks pass", [
      option("Move on, a person merges", { merge: null }), option("Merge (squash)", { merge: "squash" }),
      option("Merge (merge commit)", { merge: "merge" }), option("Merge (rebase)", { merge: "rebase" })]),
      hint: "Merging needs a “Person decides” step before this one, and a person's approval of the card since it was built." }],
    update: ["arrowshape.turn.up.left", { close: true, message: "Done: {{card.title}}" },
      text("message", "Comment on the issue", limits.flowMessage, true, "Use {{card.title}}, {{note}} or {{stage.<step id>}}."),
      { path: "close", label: "Close the issue too (Linear: move it to done)", input: "toggle" }],
    notify: ["megaphone", { message: "{{card.title}}" }, text("message", "Message", limits.flowMessage)],
    sort: ["arrow.triangle.branch", { sort: { question: "What kind of card is this?", answers: [{ answer: "Yes", means: "Yes", to: "" }, { answer: "No", means: "No", to: "" }], sureAt: 0.8, notes: [] } },
      text("sort.question", "Question", limits.flowSortQuestion),
      list("sort.answers", "Answers", 2, 12, "Add an answer", [answer, text("means", "What it means", limits.flowSortMeans), to]),
      { path: "sort.sureAt", label: "Acts on its own when", input: "percent", min: 50, max: 99, hint: "Below this, the card takes the not-sure path." },
      list("sort.notes", "Also note", 0, 3, "Add a note", [
        choice("kind", "Kind", [option("A score", { kind: "score", levels: ["Low", "Medium", "High"] }), option("Yes or no", { kind: "yes-no", levels: null })]),
        text("question", "Question", limits.flowSortQuestion),
        { ...list("levels", "Levels, lowest first", 2, 10, "Add a level", [text("", "Level", limits.flowSortLevel)]), when: { path: "kind", is: ["score"] } },
      ])],
    draft: ["pencil", { instructions: "Write a short, friendly reply to the person who sent this card, in plain words." },
      text("instructions", "What Claude should write", limits.flowInstructions, true, "Claude reads the card and what earlier steps said. Put a “Person decides” step next to read and edit it first.")],
    request: ["globe", { request: { method: "POST", url: "https://", headers: {}, body: '{"title": "{{card.title}}", "details": "{{card.description}}"}' } },
      choice("request.method", "Method", ["GET", "POST", "PUT", "PATCH", "DELETE"].map(method => option(method, { "request.method": method }))),
      text("request.url", "Address", limits.flowUrl, false, "Write out the host. Fill-ins can go after it. " + fill),
      list("request.headers", "Headers", 0, HEADERS_MAX, "Add a header", [text("name", "Name", 64), text("value", "Value", limits.flowHeader)]),
      { ...text("request.body", "What it sends", limits.flowBody, true, "JSON is sent as JSON, with fill-ins inside its strings. Other text is sent as plain text."), when: { path: "request.method", is: ["POST", "PUT", "PATCH"] } }],
    email: ["envelope", { email: { to: "{{card.email}}", subject: "Re: {{card.title}}", body: "" } },
      text("email.to", "To", limits.flowEmailTo), text("email.subject", "Subject", limits.flowEmailSubject), text("email.body", "Email", limits.flowBody, true, fill)],
    tool: ["wrench", { tool: { server: firstTool?.name ?? "", name: firstFunction(firstTool), args: '{"text": "{{card.title}}"}' } },
      choice("tool.server", "Tool", tools.map(t => option(t.name, { "tool.server": t.name, "tool.name": firstFunction(t) }))),
      ...tools.map(t => ({ ...(t.lastTest?.ok && t.lastTest.tools.length
        ? choice("tool.name", "What it does", t.lastTest.tools.map(name => option(name, { "tool.name": name })))
        : text("tool.name", "What it does", limits.flowToolName)), when: { path: "tool.server", is: [t.name] } })),
      ...(tools.length ? [] : [text("tool.name", "What it does", limits.flowToolName)]),
      text("tool.args", "Arguments", limits.flowToolArgs, true, "JSON, with fill-ins inside its strings. " + fill)],
    wait: ["hourglass", { wait: { for: "reply", minutes: 4320 } },
      choice("wait.for", "Wait for", [option("A reply to the card's email", { "wait.for": "reply", "wait.minutes": 4320 }),
        option("A set time", { "wait.for": "time", "wait.minutes": 1440 }), option("Set hours, like overnight", { "wait.for": "hours", "wait.from": "22:00", "wait.to": "06:00", "wait.minutes": 0 })]),
      wait("time", "wait.from", "From", "hours"), wait("time", "wait.to", "Until", "hours"),
      wait("duration", "wait.minutes", "For up to", "reply"), wait("duration", "wait.minutes", "How long", "time"),
      { ...wait("step", "next", "When they reply", "reply"), empty: "Wait here" },
      { ...wait("step", "next", "Then", "hours", "time"), empty: "Wait here" },
      { ...wait("step", "onFail", "If no reply", "reply"), empty: "Stay here for a person" }],
    subagent: ["person", { subagent: mates[0]?.handle ?? null, instructions: "Read the card and decide what happens next." },
      choice("subagent", "Subagent", mates.map(m => option(labelOf(m) + (m.state === "active" ? "" : " (paused)"), { subagent: m.handle }))),
      text("instructions", "What to do here", limits.flowInstructions, true), { ...routes, hint: "It picks one, and writes what the next steps send. With none, it moves the card on to “Then”." },
      { path: "reply", label: "Answer whoever asked", input: "toggle", hint: "What it writes goes back to the person who added the card, in their chat app." }],
    send: ["paperplane", {}],
    choose: ["signpost.right", { next: null, options: [{ label: "Looks good", to: "end" }, { label: "Ignore", to: "end" }] },
      list("options", "Buttons", 2, 4, "Add a button", [text("label", "Button", limits.flowChoice), { ...to, empty: "Ignore the card" }])],
    done: ["flag", { next: null, onFail: null }],
  };
  return FLOW_STAGE_KINDS.map(kind => {
    const [symbol, defaults, ...fields] = entries[kind];
    if (!["done", "sort", "choose", "wait"].includes(kind)) fields.push({ path: "next", label: "Then", input: "step", empty: "Wait here" });
    if (kind in fails) fields.push({ path: "onFail", label: fails[kind as keyof typeof fails], input: "step",
      empty: kind === "approval" ? "Can't be sent back" : kind === "sort" ? "Wait here for a person" : kind === "choose" ? "Where the first option goes" : "Wait here",
      ...(kind === "choose" ? { hint: "Their reply is the note there ({{note}})." } : {}) });
    if (kind !== "done" && kind !== "wait") fields.push({ path: "limit", label: "Time limit", input: "limit" });
    const { label, about } = FLOW_KIND_WORDS[kind];
    return { kind, label, about: stepWords(about), symbol, defaults, fields };
  });
}

const staleWorkflow = "Someone else changed this workflow. Reload to see their changes, then make yours again.";
export class EditProblem extends Error {
  constructor(readonly path: string, said: string, readonly step = "") { super(said); }
  get feedback() { return { step: this.step, path: this.path, said: this.message }; }
}

export const workflowProject = (repo: string) => sha256(canonicalJson(repo)).toString("hex");
const unsafeWords = (words: string) => hasDisguisedText(words) || scanForSecrets(words).length > 0 ||
  /\{\{\s*secret\s*\.|\b(?:authorization|cookie|api[-_]key|password|access_token)\b\s*(?:["']\s*)?[:=]/i.test(words);
/** The words as written, and as they read with any layers of JSON escapes undone. Text still changing after a few is refused. */
export function unsafeWorkflowText(words: string): boolean {
  for (let i = 0; i < 6; i++) {
    if (unsafeWords(words)) return true;
    const plain = words.replace(/(?<!\\)\\+(?:u([0-9a-f]{4})|([nrt])|(["'/]))/gi, (_, code: string | undefined, space: string | undefined, mark: string) =>
      code ? String.fromCharCode(parseInt(code, 16)) : space ? "\n" : mark);
    if (plain === words) return false;
    words = plain;
  }
  return true;
}
/** Whether anything in a value is unsafe on a phone. Encoding a whole value escapes the text inside it, which hides that text
 * from a scan, so every key, every string and every key with its value is read by itself, then the whole as before.
 * A value too deep or too large to read is refused. */
export function unsafeWorkflowValue(value: unknown): boolean {
  let left = 50_000;
  const unsafe = (item: unknown, depth: number): boolean => {
    if (--left < 0 || depth > 40) return true;
    if (typeof item === "string") return (left -= item.length >> 6) < 0 || unsafeWorkflowText(item);
    if (item === null || typeof item !== "object") return false;
    if (Array.isArray(item)) return item.some(one => unsafe(one, depth + 1));
    return Object.entries(item).some(([key, one]) => unsafeWorkflowText(key)
      || unsafeWorkflowText(key + ": " + (one !== null && typeof one === "object" ? "" : String(one))) || unsafe(one, depth + 1));
  };
  return unsafe(value, 0) || unsafeWords(JSON.stringify(value) ?? "");
}

function sourceOf(store: Store, who: VerifiedApprover, project: string, id: string) {
  if (!reproveApprover(store, who).ok) throw Error("Sign in again.");
  const repo = who.repos.find(path => workflowProject(path) === project && store.accountCanAccess(who.name, path));
  if (!repo) throw Error("Choose an available project.");
  const template = FLOW_TEMPLATES.find(t => "t-" + t.id === id && t.id !== "blank");
  if (template) return { repo, template, flow: undefined, definition: template.definition, owner: who.name, revision: 1,
    name: template.label.replace(/\bflow$/i, "workflow") };
  const match = /^([1-9]\d*)(?:-([1-9]\d*))?$/.exec(id);
  const flow = match && Number.isSafeInteger(Number(match[1])) && store.getFlow(Number(match[1]));
  if (!flow || flow.repo !== repo || flow.state !== "active") throw Error(changed);
  if (match[2]) {
    const button = Number.isSafeInteger(Number(match[2])) && store.getFlowTrigger(Number(match[2]));
    if (!button || button.flow !== flow.id || button.kind !== "button" || button.state !== "active") throw Error(changed);
  }
  const definition = flowDefinitionOf(flow);
  if (!definition) throw Error(changed);
  return { repo, template: undefined, flow, definition, owner: flow.owner, revision: flow.revision, name: flow.name };
}
type Source = ReturnType<typeof sourceOf>;
function templateTrigger(store: Store, who: VerifiedApprover, source: Pick<Source, "template" | "repo">, definition: FlowDefinition): TriggerConfig | undefined {
  if (!source.template?.trigger) return undefined;
  try { return validateTriggerConfig(source.template.trigger, { store, flow: { id: 0, repo: source.repo }, definition, actor: who.name }); }
  catch { throw Error("Choose a project with a saved GitHub repository."); }
}

export function phoneReviewFits(display: { lines: string[]; title: string; project: string; button: string }) {
  return display.lines.length <= 40 && Buffer.byteLength(JSON.stringify(display)) <= 22 * 1024;
}

function checkPhoneSteps(stages: unknown[], repo: string) {
  // Check the submitted keys too. Changing kind must not launder restricted settings
  // through the drawing reader, which drops fields for other kinds.
  for (const stage of stages) {
    if (!isRecord(stage)) continue;
    const request = stage["request"];
    const headers = isRecord(request) ? request["headers"] : null;
    if (stage["repo"] && stage["repo"] !== repo || stage["browser"] ||
      stage["script"] && stage["kind"] !== "check" ||
      Array.isArray(stage["secrets"]) && stage["secrets"].length ||
      headers != null && (!isRecord(headers) || Object.keys(headers).length)) throw Error(onMac);
  }
}

function checkPhoneSource(drawing: ReturnType<typeof workflowDrawing>) {
  if (drawing.exact.starts.some(({ config }) => config.kind === "schedule" && config.secrets?.length)
    || unsafeWorkflowValue(drawing.exact)) throw Error(onMac);
}

function eligibleOwners(store: Store, repo: string) {
  return store.listApprovers().filter(one => store.accountCanAccess(one.name, repo)).map(({ name }) => ({ value: name, label: name }));
}

/** Only a summary crosses the phone boundary when the original contains restricted settings. */
export function workflowEdit(store: Store, who: VerifiedApprover, project: string, id: string, phone: boolean): WorkflowEdit {
  const source = sourceOf(store, who, project, id);
  const { repo, flow, owner, name, definition, revision } = source;
  const owners = eligibleOwners(store, repo);
  const projects = phone ? [repo] : who.repos.filter(path => store.accountCanAccess(who.name, path));
  const edit: WorkflowEdit = { id, project, projectName: projectName(repo), revision, template: !flow, name, owner, owners,
    starts: manualStart, button: flow ? "Save" : "Create workflow", readOnly: store.isDemo() ? "This demo doesn’t save workflows." : null,
    start: definition.start, stages: flow ? definition.stages : structuredClone(definition.stages), kinds: kindsFor(store, repo, projects, owners, phone) };
  const restricted = () => {
    if (unsafeWorkflowValue([name, owner, edit.projectName])) throw Error(onMac);
    return { ...edit, readOnly: onMac, starts: "See starts on your Mac", kinds: [], owners: [],
      stages: definition.stages.map(({ id, kind, title }) => ({ id, kind, title: unsafeWorkflowText(title) ? "Step" : title })) };
  };
  try {
    if (phone) checkPhoneSteps(definition.stages, repo);
    const trigger = templateTrigger(store, who, source, definition);
    const drawing = workflowDrawing(store, who, repo, definition, phone, { flow, trigger });
    if (phone) checkPhoneSource(drawing);
    const starts = drawing.exact.starts.map(s => (s.state === "paused" ? "Paused · " : "") + describeTrigger(s.config, store));
    edit.starts = starts.join("\n") || manualStart;
    if (phone && (unsafeWorkflowValue(edit) ||
      Buffer.byteLength(JSON.stringify({ ok: true, result: edit })) > MAX_FRAME_PAYLOAD_BYTES ||
      !phoneReviewFits({ title: flowReviewLabel(name), project: edit.projectName, lines: drawing.lines, button: edit.button }))) return restricted();
  } catch (error) {
    if (phone) return restricted();
    edit.readOnly = error instanceof Error && error.message !== changed ? error.message : "Check the workflow’s starts and project access.";
  }
  return edit;
}

/** A refusal in the words of the field a person sees: "Build · What the agent should do is required". */
function invalid(store: Store, repo: string, input: unknown, issue: { path: string; line: string }): never {
  const match = /^stages\[(\d+)\](?:\.(.*))?$/.exec(issue.path);
  const stage = match && isRecord(input) && Array.isArray(input["stages"]) ? input["stages"][Number(match[1])] : null;
  const id = isRecord(stage) && typeof stage["id"] === "string" && ZONE_ID.test(stage["id"]) ? stage["id"] : "";
  const path = match ? match[2] ?? "kind" : issue.path;
  const [, parent = path, row, child = ""] = /^(.+?)\[(\d+)\]\.?(.*)$/.exec(path) ?? [];
  const field = isRecord(stage) ? kindsFor(store, repo, [], [], false).find(k => k.kind === stage["kind"])?.fields.find(f => f.path === parent) : undefined;
  const item = field?.item?.find(f => f.path === child);
  const label = field ? field.label + (row ? " " + (Number(row) + 1) : "") + (item ? " · " + item.label : "")
    : path === "title" ? "Name" : path === "stages" ? "Steps" : path === "kind" ? "What happens here" : path;
  const title = isRecord(stage) && typeof stage["title"] === "string" ? flowReviewLabel(stage["title"].slice(0, 60)) : "";
  const said = stepWords(issue.line.slice(issue.path.length)).replace(/^: required$/, " is required");
  throw new EditProblem(path, (title ? title + " · " : "") + label + said, id);
}

/** Both editors and passkey confirmation validate and save the very same drawing. The caller holds the transaction.
 * A preview builds the closure but never runs it. */
function prepareSave(store: Store, who: VerifiedApprover, source: {
  repo: string; flow: FlowRow | undefined; owner: string; revision: number; template: Source["template"]; definition: FlowDefinition | null;
}, revision: number, name: string, owner: string, drawn: unknown, now: Date) {
  const { flow, repo } = source;
  if (source.revision !== revision) throw new EditProblem("revision", staleWorkflow);
  const read = readFlowDefinition(drawn);
  if (!read.ok) invalid(store, repo, drawn, read.issues[0]!);
  const definition = read.value;
  const [problem] = stageReferenceProblems(definition, flow ? source.definition : null);
  if (problem) invalid(store, repo, drawn, problem);
  if (owner !== source.owner && !eligibleOwners(store, repo).some(one => one.value === owner)) throw new EditProblem("owner", "Choose someone who can approve on this project.");
  const elsewhere = crossProjectProblem(store, definition, { repo, owner }, who.name);
  if (elsewhere) {
    const step = definition.stages.find(s => s.repo && s.repo !== repo && (!store.accountCanAccess(owner, s.repo) || !store.accountCanAccess(who.name, s.repo)));
    throw new EditProblem("repo", stepWords(elsewhere), step?.id);
  }
  const trigger = templateTrigger(store, who, source, definition);
  const run = () => {
    const change = { name, definitionJson: JSON.stringify(definition), by: who.name };
    const id = flow?.id ?? store.createFlow({ repo, ...change }, now);
    if (flow && !store.saveFlow(id, { ...change, sawRevision: revision }, now)) throw new EditProblem("revision", staleWorkflow);
    if (owner !== source.owner) store.setFlowOwner(id, owner, now);
    if (trigger) {
      const added = addFlowTriggerTo(store, store.getFlow(id)!, trigger, who.name, now, null);
      if (!added.ok) throw Error(added.message);
    }
    return { said: flow ? "Saved." : "Workflow created.", href: "/flows/" + id };
  };
  return { definition, trigger, run };
}

export function saveCanvas(store: Store, who: VerifiedApprover, flow: FlowRow, form: URLSearchParams, now: Date) {
  return store.transact(() => {
    const current = store.getFlow(flow.id);
    if (!current || current.repo !== flow.repo || current.state !== "active") throw new EditProblem("revision", staleWorkflow);
    if (!reproveApprover(store, who).ok || !who.repos.includes(current.repo) || !store.accountCanAccess(who.name, current.repo)) throw Error(changed);
    // The canvas can also repair an unreadable original. There are no grandfathered references then.
    const source = { repo: current.repo, flow: current, definition: flowDefinitionOf(current), owner: current.owner, revision: current.revision, template: undefined };
    const name = (form.get("name") ?? current.name).replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, limits.flowName) || current.name;
    return prepareSave(store, who, source, Number(form.get("revision")), name, form.get("owner")?.trim() || source.owner,
      JSON.parse(form.get("definition") ?? "null"), now).run();
  });
}

export function prepareWorkflowEdit(store: Store, who: VerifiedApprover, target: Selection, now: Date, phone: boolean, rows?: WorkflowReviewRow[]) {
  const { project, id, revision, edit } = target;
  const source = sourceOf(store, who, project, id);
  const { repo, flow, definition: before } = source;
  if (source.revision !== revision) throw new EditProblem("revision", staleWorkflow);
  if (store.isDemo()) throw Error("This demo doesn’t save workflows.");
  if (phone) {
    checkPhoneSteps(before.stages, repo);
    checkPhoneSteps(edit.stages, repo);
    const original = workflowDrawing(store, who, repo, before, true, { flow, trigger: templateTrigger(store, who, source, before) });
    checkPhoneSource(original);
    // Read what was sent before the drawing reader can strip controls.
    if (unsafeWorkflowValue([edit, source.name, source.owner])) throw Error(onMac);
  }
  const title = edit.name.trim(), owner = edit.owner.trim();
  if (!title || title.length > limits.flowName || /[\r\n\t]/.test(edit.name)) throw new EditProblem("name", "Give the workflow a name of up to 80 characters.");
  if (hasDisguisedText(edit.name)) throw new EditProblem("name", "Remove hidden characters from the name.");
  const { definition, trigger, run } = prepareSave(store, who, source, revision, title, owner, { version: 1, start: edit.start, stages: edit.stages }, now);
  if (definition.start !== edit.start) throw new EditProblem("start", "Choose the first step.");
  const lines: string[] = [];
  const change = (label: string, text: string) => {
    lines.push(label + " · " + text);
    rows?.push({ kind: "fact", label, text });
  };
  if (source.name !== title) change("Renamed", flowReviewLabel(source.name) + " → " + flowReviewLabel(title));
  if (source.owner !== owner) change("Owner", source.owner + " → " + owner);
  if (before.start !== definition.start) change("Starts in", flowReviewLabel(definition.stages.find(s => s.id === definition.start)!.title));
  for (const step of definition.stages) {
    const old = before.stages.find(s => s.id === step.id);
    if (!old || canonicalJson(old) !== canonicalJson(step)) change(old ? "Changed" : "Added", flowReviewLabel(step.title));
  }
  for (const old of before.stages) if (!definition.stages.some(s => s.id === old.id)) change("Removed", flowReviewLabel(old.title));
  const steps = workflowDrawing(store, who, repo, definition, phone, { flow, trigger }, rows);
  return { repo, revision, title, button: flow ? "Save" : "Create workflow", operation: flow ? "edit" : "template",
    lines: [...lines, ...steps.lines], exact: { owner, before, steps: steps.exact }, run };
}

export function saveWorkflowEdit(store: Store, who: VerifiedApprover, raw: unknown, now: Date) {
  return store.transact(() => prepareWorkflowEdit(store, who, editSelection.parse(raw), now, false).run());
}
