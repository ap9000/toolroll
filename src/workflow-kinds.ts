/** Every kind of step, described once: the group it is listed in, what it needs first, its defaults and its settings.
 * The web, the Mac and the iPhone draw their editors and "Add step" from this list. */
import { listAvailableSkills } from "./builtin-skills.js";
import { chatModels } from "./agent-thread/chat-models.js";
import { HEADERS_MAX, ROUTES_MAX, SECRETS_MAX } from "./contracts/flow.js";
import { sendingReady } from "./flow-actions.js";
import { FLOW_KIND_WORDS, stepWords, type FlowStageKind } from "./flows.js";
import { projectName } from "./project.js";
import { projectToolsOf } from "./project-tools.js";
import type { Store } from "./store.js";
import { labelOf } from "./subagent-admin.js";
import { TEXT_LIMITS as limits } from "./text-limits.js";

type Patch = Record<string, unknown>;
/** `say` is the choice inside a block's sentence, where its label is too long to read. */
type Choice = { label: string; set: Patch; say?: string };
type WorkflowField = {
  path: string; label: string; hint?: string; empty?: string; min?: number; max?: number;
  advanced?: boolean;
  input: "text" | "longText" | "choice" | "toggle" | "step" | "duration" | "limit" | "time" | "percent" | "list";
  options?: Choice[]; item?: WorkflowField[]; add?: string; when?: { path: string; is: unknown[] };
};

/** "Add step" lists the kinds in these groups, in this order, and each group's in the order below. Done is the end, so no group holds it. */
export const STEP_GROUPS = [
  { id: "agents", label: "Agents" }, { id: "people", label: "People" },
  { id: "decide", label: "Decide and wait" }, { id: "connect", label: "Connect" },
] as const;
const GROUP_OF: Record<Exclude<FlowStageKind, "done">, (typeof STEP_GROUPS)[number]["id"]> = {
  task: "agents", report: "agents", draft: "agents", subagent: "agents", skill: "agents",
  approval: "people", choose: "people", send: "people",
  sort: "decide", wait: "decide", inbox: "decide",
  "pull-request": "connect", update: "connect", notify: "connect", email: "connect", tool: "connect", request: "connect", check: "connect",
};
/** A live model option from the project's active model catalog (never hardcoded presets). */
export type StepModelOption = { value: string; label: string };
/** What this computer has set up already: the config folder, whether an OpenRouter key is saved, and live model options. */
export type StepSetup = { dir: string | null; sortReady: boolean; models?: readonly StepModelOption[] };
export type StepKind = { kind: FlowStageKind; label: string; about: string; symbol: string; group?: string; needs?: string; defaults: Patch; fields: WorkflowField[] };

/** Build live per-step model options dynamically from the project's available models (zero hardcoded model presets). */
export function liveStepModelOptions(store: Store, repo: string): StepModelOption[] {
  const seen = new Set<string>();
  const out: StepModelOption[] = [];
  for (const m of chatModels(store, repo)) {
    const value = `${m.provider}:${m.id}`;
    if (seen.has(value)) continue;
    seen.add(value);
    out.push({ value, label: m.label });
  }
  return out;
}

const option = (label: string, set: Patch, say?: string): Choice => ({ label, set, ...(say ? { say } : {}) });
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
  task: "If it fails", report: "If it fails", check: "If it fails", update: "If it fails", request: "If it fails", email: "If it fails", tool: "If it fails", skill: "If fixes are requested" };

export function stepKinds(store: Store, repo: string, { projects = [], owners = [], phone = false, setup }: {
  projects?: readonly string[]; owners?: readonly { value: string; label: string }[]; phone?: boolean; setup: StepSetup;
}): StepKind[] {
  const mates = store.subagents([repo]);
  const scripts = store.flowScripts(repo).filter(s => !phone || (!s.held && !s.file));
  const tools = projectToolsOf(store, repo);
  const skills = listAvailableSkills(store, repo);
  const liveModels = setup.models ?? (setup.dir !== null ? liveStepModelOptions(store, repo) : []);
  const modelField: WorkflowField | null = liveModels.length > 0
    ? choice("model", "Model", [
      option("Project default", { model: null }),
      ...liveModels.map(m => option(m.label, { model: m.value })),
    ])
    : null;
  const firstTool = tools[0];
  const firstFunction = (tool: typeof firstTool) => tool?.lastTest?.ok ? tool.lastTest.tools[0] ?? "" : "";
  const decider = (label: string, approver: string | null, toOwner: boolean, subagent: string | null = null, say?: string) =>
    option(label, { approver, toOwner, subagent }, say);
  const wait = (input: WorkflowField["input"], path: string, label: string, ...is: string[]): WorkflowField =>
    ({ path, label, input, when: { path: "wait.for", is } });
  // Missing setup is said on the row. The step can still be added first.
  const needs: Partial<Record<FlowStageKind, string>> = {
    ...(mates.length ? {} : { subagent: "Add a subagent in Settings first." }),
    ...(setup.sortReady ? {} : { sort: "Add an OpenRouter key in Settings first." }),
    ...(sendingReady(setup.dir) ? {} : { email: "Connect email in Settings first." }),
    ...(tools.length ? {} : { tool: "Add a tool to this project first." }),
    ...(scripts.length ? {} : { check: "Add a script to this project first." }),
  };
  const entries: Record<FlowStageKind, [string, Patch, ...WorkflowField[]]> = {
    inbox: ["tray", {}],
    task: ["hammer", { instructions: "{{card.title}}\n\n{{card.description}}", planning: "auto" }, instructions,
      ...(projects.length > 1 ? [choice("repo", "Builds in", [
        option(projectName(repo) + " (this workflow's project)", { repo: null }),
        ...projects.filter(path => path !== repo).map(path => option(projectName(path), { repo: path })),
      ])] : []),
      choice("planning", "Plan first?", [option("Let Toolroll decide", { planning: "auto" }), option("Always plan first", { planning: "required" }), option("Build directly", { planning: "skip" })]),
      ...(modelField ? [modelField] : [])],
    report: ["magnifyingglass", { instructions: "{{card.title}}\n\n{{card.description}}" }, instructions,
      ...(modelField ? [modelField] : [])],
    approval: ["person.crop.circle.badge.checkmark", { toOwner: true }, choice("approver", "Who decides", [
      ...mates.map(m => decider(labelOf(m) + " (subagent), handing hard ones to the workflow's owner", null, true, m.handle, labelOf(m))),
      decider("The workflow's owner, in their chat app", null, true, null, "the owner"), decider("Anyone who can approve", null, false, null, "anyone who can approve"),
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
    notify: ["megaphone", { message: "{{card.title}}" }, text("message", "Message", limits.flowMessage, true)],
    sort: ["arrow.triangle.branch", { next: null, sort: { question: "What kind of card is this?", answers: [{ answer: "Yes", means: "Yes", to: "" }, { answer: "No", means: "No", to: "" }], sureAt: 0.8, notes: [] } },
      text("sort.question", "Question", limits.flowSortQuestion),
      list("sort.answers", "Answers", 2, 12, "Add an answer", [answer, text("means", "What it means", limits.flowSortMeans), to]),
      { path: "sort.sureAt", label: "Acts on its own when", input: "percent", min: 50, max: 99, hint: "Below this, the card takes the not-sure path." },
      list("sort.notes", "Also note", 0, 3, "Add a note", [
        choice("kind", "Kind", [option("A score", { kind: "score", levels: ["Low", "Medium", "High"] }), option("Yes or no", { kind: "yes-no", levels: null })]),
        text("question", "Question", limits.flowSortQuestion),
        { ...list("levels", "Levels, lowest first", 2, 10, "Add a level", [text("", "Level", limits.flowSortLevel)]), when: { path: "kind", is: ["score"] } },
      ])],
    draft: ["pencil", { instructions: "Write a short, friendly reply to the person who sent this card, in plain words." },
      text("instructions", "What Claude should write", limits.flowInstructions, true, "Claude reads the card and what earlier steps said. Put a “Person decides” step next to read and edit it first."),
      ...(modelField ? [modelField] : [])],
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
    skill: ["sparkles", {
      skill: {
        name: skills[0]?.name ?? "grill-me",
        version: skills[0]?.version ?? null,
        primitives: skills[0]?.uiPrimitives ?? ["question-card", "live-spec"],
        outputs: skills[0]?.outputs ?? ["brief", "decisions"],
      },
      instructions: null,
    },
      choice("skill.name", "Skill", skills.map(s => option(
        s.label,
        {
          "skill.name": s.name,
          "skill.version": s.version,
          "skill.primitives": [...s.uiPrimitives],
          "skill.outputs": [...s.outputs],
        },
        s.label,
      ))),
      text("instructions", "Step guidance (optional)", limits.flowInstructions, true, "Additional plain-language context for this skill step."),
      ...(modelField ? [modelField] : [])],
    done: ["flag", { next: null, onFail: null }],
  };
  return [...Object.keys(GROUP_OF) as (keyof typeof GROUP_OF)[], "done" as const].map(kind => {
    const [symbol, defaults, ...fields] = entries[kind];
    if (!["done", "sort", "choose", "wait"].includes(kind)) fields.push({ path: "next", label: "Then", input: "step", empty: "Wait here" });
    if (kind in fails) fields.push({ path: "onFail", label: fails[kind as keyof typeof fails], input: "step",
      empty: kind === "approval" ? "Can't be sent back" : kind === "sort" ? "Wait here for a person" : kind === "choose" ? "Where the first option goes" : "Wait here",
      ...(kind === "choose" ? { hint: "Their reply is the note there ({{note}})." } : {}) });
    if (kind !== "done" && kind !== "wait") fields.push({ path: "limit", label: "Time limit", input: "limit" });
    const { label, about } = FLOW_KIND_WORDS[kind];
    return { kind, label, about: stepWords(about), symbol, ...(kind === "done" ? {} : { group: GROUP_OF[kind] }),
      ...(needs[kind] ? { needs: needs[kind] } : {}), defaults, fields };
  });
}
