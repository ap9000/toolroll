/**
 * The lead's tools (docs/plans/zod-revamp.md, item 5): one input schema per tool, and one output schema for what each
 * returns when it succeeds. The input schema supplies the JSON Schema the lead is given (`toModelSchema`) and the
 * compatible reader used before any handler runs (mate-tools.ts), so a refusal names the paths it reads next step.
 * What JSON Schema can't say — a repo the operator may reach, plain text without secrets, an ISO time, a decision read
 * in an earlier step — is still checked in plain code after parsing, with its own words.
 *
 * Output schemas describe a result's top level. They are checked in tests and logged when a result disagrees; a call
 * that succeeds is never refused because of one (an output schema is a record of the contract, not a gate).
 */

import { consultationDraft, consultationReply } from "./lead-consultation.js";
import { alternativeCosts, setupSignals, workflowDraft } from "./workflow-draft.js";
import { PAGE_GENRES } from "./canvas-page.js";
import { CANVAS_OUTPUTS } from "./canvas.js";
import { z } from "zod";
import { setupEvidence } from "./task-setup.js";
import { int, list, LISTED_TASK_STATES, nullable, rows, str, taskRef, text } from "./task-fields.js";
import { CHAT_ACTIONS } from "../chat-actions.js";
import { RESULT_IMAGES_PER_TURN_CAP } from "../chat-evidence.js";
import { CARD_CATALOG, CARD_SOURCES, CARD_TASK_STATES } from "../card-catalog.js";
import { CHAT_CONTROLS } from "../chat-controls.js";
import { CARD_CHART_TYPES, CARD_LIMITS } from "./chat-card.js";
import { CHAT_TASK_ACTIONS } from "../chat-task-actions.js";
import { LIMITS } from "../decision.js";
import { CHECK_RESULTS, RUN_OUTCOMES, TASK_STATES } from "../lead-commitments.js";
import { PERSON_ID } from "../lead-people.js";
import { TASK_SIZES } from "../phase-routing.js";
import { ACCEPTANCE_LIMITS } from "../scope.js";
import { SUBAGENT_TEMPLATES } from "../subagents.js";
import { TEXT_LIMITS } from "../text-limits.js";
import { parseContract, type ContractOptions } from "./contract.js";
import { FLOW_ALIASES } from "./flow.js";
import { proposeFlowInputSchema } from "./flow-propose.js";
import { HARNESS_PROBLEM_KINDS } from "./harness-problem.js";
import { acceptanceCriterionSchema } from "./plan.js";

export { int, list, LISTED_TASK_STATES, rows, str, taskRef, text } from "./task-fields.js";

const enumOf = (values: readonly string[]) => z.enum(values as [string, ...string[]]);
const id = z.int().min(1);
const offset = z.int().min(0);
const planning = z.enum(["auto", "required", "skip"]);
const dcChatId = z.string().min(1).max(80);
const dcProvider = z.enum(["claude", "codex", "gemini"]);
const dcEffort = z.enum(["low", "medium", "high", "xhigh", "max", "ultra"]);
const handoffMode = z.enum(["investigate", "fix", "build", "refactor", "review"]);
const handoffBoundaries = z.strictObject({
  ownsPaths: z.array(z.string()).optional(),
  doNotTouch: z.array(z.string()).optional(),
});
const handoffBudget = z.strictObject({
  minutes: z.int().min(1).max(240).optional(),
  effort: z.enum(["low", "medium", "high"]).optional(),
});
const handoffIntentCommon = {
  constraints: z.array(z.string()).optional(),
  decisions: z.array(z.strictObject({ what: z.string(), why: z.string() })).optional(),
  rejected: z.array(z.strictObject({ approach: z.string(), why: z.string() })).optional(),
  relevantFiles: z.array(z.strictObject({ path: z.string(), why: z.string() })).optional(),
  currentState: z.string().optional(),
  boundaries: handoffBoundaries.optional(),
  budget: handoffBudget.optional(),
  refs: z.array(z.string()).optional(),
} as const;

/** Text a model is told is "refused with its length, not cut": the refusal says how long it was. */
function overBy(limit: number, input: unknown): string {
  const count = (n: number) => n.toLocaleString("en-US");
  return `over ${count(limit)} characters (it is ${typeof input === "string" ? count(input.length) : "longer"}): shorten it and call again`;
}

/** A project as list_repos names it (r1, r2). */
export const repoId = z.string().regex(/^r[0-9]{1,3}$/);
const pageWorkspace = z.string().regex(/^(?:r[0-9]{1,3}|personal)$/);
/** A task's goal or what it leaves out: the length a model is told before it writes, and refused (not cut) beyond. */
export const scopeText = z.string().max(TEXT_LIMITS.goal, { error: issue => overBy(TEXT_LIMITS.goal, issue.input) })
  .describe(`At most ${TEXT_LIMITS.goal.toLocaleString("en-US")} characters (UTF-16 code units) and ${TEXT_LIMITS.goalBytes.toLocaleString("en-US")} UTF-8 bytes; no control or disguised text. Longer text is refused with its length, not cut: shorten it and call again.`);
/** The same in the Lead's own tools, where the refusal says to shorten it. */
const leadText = scopeText.describe(scopeText.description!.replace("Longer text is refused with its length, not cut: shorten it and call again.", "Longer is refused with its length, not cut."));
/** The paths a task expects to touch. */
export const touches = z.array(text("taskTouch")).max(50);
const criterion = acceptanceCriterionSchema.shape;
/** Said once per tool that takes criteria, so it is kept short: a call over a limit is refused with its length. */
const bytes = (most: number) => `At most ${most.toLocaleString("en-US")} bytes; longer is refused, not cut.`;
/** The rubric a task is accepted against: the plan's own criterion schema; duplicate ids and byte limits are checked after. */
export const acceptance = z.array(acceptanceCriterionSchema.extend({
  id: criterion.id.describe(bytes(ACCEPTANCE_LIMITS.id)), statement: criterion.statement.describe(bytes(ACCEPTANCE_LIMITS.statement)),
  how: criterion.how.unwrap().unwrap().describe(bytes(ACCEPTANCE_LIMITS.how)).nullable().optional(),
})).min(1).max(ACCEPTANCE_LIMITS.criteria);
/** What each way of running the job would cost. One left out is unknown. */
const micro = z.int().min(0).max(1_000_000_000).optional();
const estimates = z.strictObject({ presetIsolated: micro, presetCrew: micro, dynamicIsolated: micro, dynamicCrew: micro })
  .describe("Millionths of a dollar, only if known").optional();
/** A note the operator's own words fill (revise feedback, steering, a flow card's note). */
const note = z.string().max(LIMITS.note, { error: issue => overBy(LIMITS.note, issue.input) }).describe(`At most ${LIMITS.note} characters; longer is refused with its length, not cut.`);
export const CODE_MAP_VIEWS = ["overview", "area", "file", "search"] as const;
/** A saved theme's name, as the workbench accepts it (view-tools.ts THEME_NAME). */
const VIEW_THEME_NAME = /^[a-z][a-z0-9-]{0,31}$/;
/** The workbench's theme roles (tui/crates/toolroll-tui/src/theme.rs Role), each to a #rrggbb colour. */
/** The roles an agent may colour: never a status's (needs-you, running, passed, failed and their -soft badges), whose
 * colours come from the themes only (view_cli.rs STATUS_ROLES refuses them too). */
const VIEW_ROLES = ["paper", "ink", "muted", "line", "selection", "selection-ink", "ground", "raised", "fill", "chat-bubble", "chat-bubble-ink"] as const;
const viewHex = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const viewColors = z.strictObject({
  paper: viewHex.optional(), ink: viewHex.optional(), muted: viewHex.optional(), line: viewHex.optional(), selection: viewHex.optional(),
  "selection-ink": viewHex.optional(), ground: viewHex.optional(), raised: viewHex.optional(), fill: viewHex.optional(),
  "chat-bubble": viewHex.optional(), "chat-bubble-ink": viewHex.optional(),
} satisfies Record<(typeof VIEW_ROLES)[number], z.ZodType>);

/** The shared actions the lead proposes with propose_action; flows, subagents, handoff, roadmap and workflow orchestration have their own tools. */
const ACTION_OPERATIONS = Object.keys(CHAT_ACTIONS).filter(one => !one.startsWith("flow_") && !one.startsWith("subagent_") && !one.startsWith("direct_chat_") && !one.startsWith("roadmap_") && one !== "task_start" && one !== "task_handoff" && one !== "workflow_orchestrate");

/** A card's spec as the lead sees it: one flat props object. Each element's own props are read strictly by card-catalog.ts. */
const cardProps = z.strictObject({
  source: z.enum(CARD_SOURCES).optional(), chart: z.enum(CARD_CHART_TYPES).optional(), columns: z.array(z.string().max(40)).max(CARD_LIMITS.columns).optional(), facts: z.array(z.string().max(40)).max(CARD_LIMITS.facts).optional(),
  repo: repoId.optional(), state: z.enum(CARD_TASK_STATES).optional(), includeOffline: z.boolean().optional(), limit: z.int().min(1).max(CARD_LIMITS.rows).optional(), flow: id.optional(), days: z.int().min(1).max(90).optional(),
  text: z.string().max(CARD_LIMITS.text).optional(), control: enumOf(Object.keys(CHAT_CONTROLS)).optional(), task: taskRef.optional(), run: id.optional(), proposal: id.optional(),
});
const cardSpec = z.strictObject({ root: z.string().max(40), elements: z.object({}).catchall(z.strictObject({ type: enumOf(Object.keys(CARD_CATALOG.data.components)), props: cardProps, children: z.array(z.string().max(40)).max(16) })) });

const pageDigest = z.string().regex(/^[0-9a-f]{64}$/);
export const LEAD_TOOL_INPUTS = {
  ask_advice: consultationDraft,
  list_advice: z.strictObject({}),
  read_advice: z.strictObject({ id: z.string().regex(/^[a-f0-9-]{36}$/) }),
  give_advice: consultationReply.extend({ id: z.string().regex(/^[a-f0-9-]{36}$/) }),
  get_brief: z.strictObject({ repo: repoId.optional(), morning: z.boolean().optional() }),
  get_project_activity: z.strictObject({ repo: repoId, offset: offset.optional() }),
  get_project_context: z.strictObject({ repo: repoId, query: text("contextQuery").min(1), mode: z.enum(["search", "impact"]).optional() }),
  canvas_list_screens: z.strictObject({ query: text("memorySearch").min(2).regex(/\S.*\S/).optional(), repo: repoId }),
  // The reader checks the full screen-ID pattern (canvas-reads.ts); the Lead's schema stays small.
  canvas_read_pins: z.strictObject({ repo: repoId, screen: z.string().min(4).max(250) }),
  get_code_map: z.strictObject({ repo: repoId, version: id.optional(), view: z.enum(CODE_MAP_VIEWS), id: text("projectPath").optional(), query: text("contextQuery").optional(), cursor: z.string().max(40).optional() }),
  refresh_code_map: z.strictObject({ repo: repoId }),
  get_action_status: z.strictObject({ proposal: id }),
  get_actions: z.strictObject({}),
  propose_action: z.strictObject({
    signals:setupEvidence.shape.signals, estimates, sweep:id.optional(), board:id.optional(),
    operation: enumOf(ACTION_OPERATIONS), repo: z.string().optional(), task: taskRef.optional(), version: z.string().optional(), restore: id.optional(),
    sample: text("actionSample").optional(), content: text("actionContent").optional(), instructions: text("flowInstructions").optional(),
    title: text("actionTitle").optional(), id: z.string().optional(), run: id.optional(), note: note.optional(), catalog: text("actionName").optional(),
    name: text("actionName").optional(), command: text("actionCommand").optional(), args: z.array(text("actionCommand")).max(40).optional(),
    url: text("actionUrl").optional(), secrets: z.array(text("actionSecret")).max(12).optional(), about: text("actionAbout").optional(), on: z.boolean().optional(),
    finding: id.optional(), summary: text("actionAbout").optional(), file: text("actionName").optional(), line: id.optional(), pointer: z.string().max(40).optional(),
    revision: id.optional(), incident: id.optional(), provider: z.string().max(40).optional(), runner: text("actionName").optional(), persona: note.optional(), proposal: id.optional(), decision: z.enum(["accept", "reject"]).optional(), reason: text("actionAbout").optional(),
  }),
  try_stuck_again: z.strictObject({ task: taskRef, note: z.string().max(1_000).optional().describe("Legacy. Ignored on retry.") }),
  propose_task_action: z.strictObject({ task: taskRef, operation: enumOf(Object.keys(CHAT_TASK_ACTIONS)), dependency: taskRef.optional(), run: id.optional() }),
  get_controls: z.strictObject({}),
  show_control: z.strictObject({ control: enumOf(Object.keys(CHAT_CONTROLS)), task: taskRef.optional(), repo: repoId.optional(), run: id.optional() }),
  show_card: z.strictObject({ spec: cardSpec }),
  get_findings: z.strictObject({ task: taskRef.optional(), repo: repoId.optional() }),
  offer_approval: z.strictObject({ task: taskRef.optional(), card: id.optional() }),
  get_result: z.strictObject({ task: taskRef, run: id.optional(), feedback_offset: offset.optional() }),
  get_diff: z.strictObject({ task: taskRef, run: id.optional(), file: text("diffPath").min(1).optional(), offset: offset.optional() }),
  get_check_log: z.strictObject({ task: taskRef, run: id.optional(), search: text("logSearch").min(2).optional(), offset: offset.optional() }),
  get_acceptance_evidence: z.strictObject({ task: taskRef, run: id.optional(), offset: offset.optional() }),
  get_result_images: z.strictObject({ task: taskRef, run: id.optional(), offset: offset.optional(), images: z.array(id).min(1).max(RESULT_IMAGES_PER_TURN_CAP).optional() }),
  propose_review: z.strictObject({
    run: id, operation: z.enum(["note", "revise"]), build_now: z.boolean().optional(),
    // A note, path or line left as null reads as left out, as it always has.
    note: z.string().max(LIMITS.note).nullable().optional(), path: text("diffPath").nullable().optional(),
    line: z.int().min(1).max(1_000_000).nullable().optional(),
    saved_notes: z.array(id).max(100).optional(),
    image: id.nullable().optional().describe("Screenshot artifact id from get_result_images; attaches the exact verified image to this feedback. null leaves off the screenshot a reply targets."),
  }),
  recap: z.strictObject({ since: text("recapSince").optional() }),
  list_repos: z.strictObject({ offset: offset.optional() }),
  find_tools: z.strictObject({ query: z.string().min(1).max(200).describe("Tool names (\"get_flows, propose_flow\"), or what you want to do in a few words (\"add a subagent\").") }),
  get_project_tools: z.strictObject({ repo: repoId }),
  get_flows: z.strictObject({ repo: repoId.optional(), flow: id.optional(), card: id.optional() }),
  // The flow contract's own schema (src/contracts/flow-propose.ts), never a second one here.
  propose_flow: proposeFlowInputSchema,
  get_subagents: z.strictObject({ repo: repoId.optional(), subagent: id.optional() }),
  propose_subagent: z.strictObject({
    operation: z.enum(["ask", "create", "edit_section", "edit_soul", "pause", "resume", "remove", "note", "answer", "use_tool", "stop_tool", "tool_rule", "forget", "edit_memory", "add_routine", "stop_routine", "undo"]),
    section: text("subagentSection").optional(), schedule: text("subagentSchedule").optional(), routine: id.optional(), memory: id.optional(),
    tool: text("subagentTool").optional(), action: text("subagentAction").optional(), undoWith: text("subagentAction").optional(), call: id.optional(),
    use: z.enum(["free", "ask", "never"]).optional(), limitField: text("subagentAction").optional(), limitOver: z.number().min(0).optional(),
    repo: repoId.optional(), subagent: id.optional(), template: enumOf(SUBAGENT_TEMPLATES.map(one => one.id)).optional(),
    name: text("subagentName").optional(), soul: text("subagentSoul").optional(), note: text("subagentNote").optional(),
    question: id.optional(), choice: text("subagentChoice").optional(), text: text("subagentText").optional(),
  }),
  get_flow_insights: z.strictObject({ repo: repoId.optional(), flow: id.optional(), days: z.int().min(1).max(90).optional(), card: id.optional(), entry: id.optional() }),
  get_skills: z.strictObject({ repo: repoId, version: z.string().regex(/^[a-f0-9]{20}$/).optional(), offset: offset.optional() }),
  get_project_knowledge: z.strictObject({ repo: repoId, reference: text("knowledgeReference").optional(), decision: id.optional() }),
  get_flaky_tests: z.strictObject({ repo: repoId, timingsOnly: z.boolean().optional(), row: text("knowledgeReference").optional() }),
  get_task_conversation: z.strictObject({ task: taskRef, limit: z.int().min(1).max(30).optional() }),
  commit_to: z.strictObject({
    what: text("promise").min(3), when: z.enum(["task", "run", "check", "time", "github-pr", "linear-issue"]),
    repo: repoId.optional(), number: id.optional(), event: z.enum(["merged", "closed", "review_comment"]).optional(),
    identifier: z.string().max(64).optional(), state: z.string().max(80).optional(), task: taskRef.optional(), run: id.optional(),
    states: z.array(enumOf(TASK_STATES)).min(1).max(6).optional(), outcome: z.enum(RUN_OUTCOMES).optional(),
    result: z.enum(CHECK_RESULTS).optional(), at: z.string().optional(), checkAfter: z.string().optional(),
  }),
  release_commitment: z.strictObject({ commitment: id, reason: text("promise").min(3) }),
  remember: z.strictObject({
    repo: repoId.optional(), kind: z.enum(["decision", "instruction", "about-you"]), text: text("rememberText").min(3), why: text("rememberWhy").optional(),
    source: text("rememberSource").optional(), revision: offset.optional(), replaces: z.int().min(1).max(20).optional(),
  }),
  manage_standing_directions: z.strictObject({
    action: z.enum(["list", "add", "toggle", "remove"]),
    scope: z.string().max(256).optional(),
    repo: repoId.optional(),
    text: z.string().max(500).optional(),
    id: z.string().max(64).optional(),
    enabled: z.boolean().optional(),
  }),
  get_person: z.strictObject({ id: z.string().regex(PERSON_ID).optional(), name: text("personName").min(1).optional() }),
  get_integrations: z.strictObject({}),
  get_capabilities: z.strictObject({ repo: repoId.optional() }),
  ask_owner: z.strictObject({ question: text("ownerQuestion").min(3), options: z.array(text("ownerOption").min(1)).min(2).max(4) }),
  search_project_memory: z.strictObject({ query: text("memorySearch").min(2), repo: repoId.optional() }),
  get_models: z.strictObject({}),
  list_tasks: z.strictObject({ offset: offset.optional(), repo: repoId.optional(), state: z.enum(LISTED_TASK_STATES).optional(), limit: z.int().min(1).max(50).optional(), search: text("taskSearch").optional() }),
  tidy_preview: z.strictObject({ days: z.int().min(1).max(365).optional() }),
  get_task: z.strictObject({ task: taskRef }),
  get_agents: z.strictObject({ task: taskRef }),
  list_decisions: z.strictObject({ offset: offset.optional() }),
  get_decision: z.strictObject({ decision: id }),
  queue: z.strictObject({ repo: repoId }),
  propose_task: z.strictObject({
    repo: repoId, title: text("taskTitle"), goal: leadText,
    // Exclusions left as null read as none, as they always have.
    not: leadText.nullable().optional(), touches: touches.optional(), acceptance,
    planning: planning.optional(), report: z.boolean().optional(), checks: text("checksWords").optional(),
    builder: z.string().max(120).optional(), reviewer: z.string().max(120).optional(),
    mode: handoffMode.optional(),
    ...handoffIntentCommon,
  }),
  // One-step start from chat (docs/plans/one-step-chat.md C3): one small change the person asked to be done now.
  propose_start: z.strictObject({ repo: repoId, title: text("taskTitle") }),
  // Lead fan-out (docs/plans/lead-fan-out.md): 2 to 20 independent items under one shared brief and one success test.
  propose_sweep: z.strictObject({
    ...setupEvidence.shape, estimates, communication:z.enum(["crew","isolated"]).optional(),
    repo: repoId, title: text("taskTitle"), brief: leadText,
    items: z.array(z.strictObject({ title: text("taskTitle"), item: leadText })).min(2).max(20),
    acceptance, max_parallel: z.number().int().min(1).max(8).optional(),
  }),
  get_sweep: z.strictObject({ sweep: id }),
  propose_sweep_cancel: z.strictObject({ sweep: id }),
  propose_next: z.strictObject({ task: taskRef }),
  propose_reserve: z.strictObject({ task: taskRef, worker: text("workerName").nullable() }),
  propose_hold: z.strictObject({ task: taskRef, reason: text("proposalReason") }),
  propose_unhold: z.strictObject({ task: taskRef }),
  // mode: a note (the default), Pause (stop a running Claude build's turn, keep the build), Pause and steer, or Resume
  // (a paused build goes on where it stopped, without a note).
  // question: a running agent's open question (Agents board); the note is its reply, sent as an ordinary note.
  propose_steer: z.strictObject({ task: taskRef, note: note.optional(), mode: z.enum(["note", "pause", "pause-and-steer", "resume"]).optional(),
    question: z.number().int().positive().optional().describe("get_task agentQuestions ID. The note answers and closes it."),
    why: text("agentWhy").optional().describe("Explain why now in one line.") }),
  propose_dependency_repair: z.strictObject({ task: taskRef, blocker: taskRef, operation: z.enum(["retry", "unlink", "replace"]), replacement: taskRef.optional() }),
  propose_scope: z.strictObject({ task: taskRef, goal: leadText, not: leadText.nullable().optional(), touches: touches.optional(), acceptance }),
  propose_agents: z.strictObject({
    task: taskRef,
    size: z.enum(TASK_SIZES as readonly string[] as ["small", "medium", "large"]).optional(), risky: z.boolean().optional(),
    role: z.enum(["planner", "builder", "repair", "reviewer"]).optional(),
    agent: z.strictObject({ provider: text("agentProvider"), model: text("agentModel") }).optional(),
    clear: z.boolean().optional(), why: text("agentWhy").optional(),
  }),
  propose_answer: z.strictObject({ decision: id, option: text("answerOption").min(1), rationale: text("answerRationale") }),
  propose_cancel: z.strictObject({ task: taskRef, reason: text("proposalReason") }),
  // The person's own workbench look (view-tools.ts): data only, checked again by the workbench's own writer.
  toolroll_view_read: z.strictObject({}),
  toolroll_view_set: z.strictObject({
    theme: z.string().regex(VIEW_THEME_NAME).optional().describe("A built-in theme (terminal, light, dark, high-contrast) or a saved theme's name."),
    save_theme: z.strictObject({
      name: z.string().regex(VIEW_THEME_NAME).describe("Lowercase letters, digits and dashes, at most 32; not a built-in theme's name."),
      base: z.enum(["terminal", "light", "dark", "high-contrast"]),
      colors: viewColors.optional(),
      use: z.boolean().optional().describe("true: switch to it now."),
    }).optional(),
    colors: viewColors.optional().describe("Role colours laid over the theme."),
    density: z.enum(["compact", "comfortable"]).optional(),
    glyphs: z.enum(["unicode", "ascii", "nerd"]).optional(),
    columns: z.array(z.enum(["agent", "step", "age", "cost", "project"])).max(5).optional(),
    list_side: z.enum(["left", "right"]).optional(),
    reduced_motion: z.boolean().optional(),
    key_bar: z.boolean().optional(),
    show_costs: z.boolean().optional(),
    notifications: z.strictObject({ asks: z.boolean().optional(), finished: z.boolean().optional(), failed: z.boolean().optional() }).optional(),
  }),
  list_direct_chats: z.strictObject({
    offset: offset.optional(),
    repo: repoId.optional(),
    include_archived: z.boolean().optional(),
    limit: z.int().min(1).max(40).optional(),
  }),
  get_direct_chat: z.strictObject({
    chat: dcChatId,
    limit: z.int().min(1).max(30).optional(),
  }),
  get_direct_chat_diff: z.strictObject({
    chat: dcChatId,
    max_patch_chars: z.int().min(200).max(20_000).optional(),
  }),
  manage_direct_chat: z.strictObject({
    chat: dcChatId,
    operation: z.enum(["stop", "archive", "unarchive", "set_model", "rename"]),
    provider: dcProvider.optional(),
    model: z.string().min(1).max(120).optional(),
    effort: dcEffort.nullable().optional(),
    title: z.string().min(1).max(160).optional(),
  }),
  get_update_status: z.strictObject({}),
  propose_update: z.strictObject({}),
  get_usage_limits: z.strictObject({}),
  get_recent_updates: z.strictObject({
    repo: repoId.optional(),
    since: text("recapSince").optional(),
    hours: z.int().min(1).max(168).optional(),
  }),
  // A file the operator attached to a message in this conversation, by the handle DATA names it with (`<message>.<n>`).
  get_attachment: z.strictObject({ file: z.string().regex(/^[0-9]{1,15}\.[0-9]{1,2}$/), offset: z.int().min(0).max(100_000_000).optional() }),
  propose_direct_chat: z.strictObject({
    operation: z.enum(["start", "reply", "promote", "ship"]),
    repo: repoId.optional(),
    chat: dcChatId.optional(),
    prompt: note.optional(),
    provider: dcProvider.optional(),
    model: z.string().min(1).max(120).optional(),
    effort: dcEffort.nullable().optional(),
    mode: z.enum(["ship", "keep-branch"]).optional(),
    title: text("taskTitle").optional(),
    goal: leadText.optional(),
    planning: planning.optional(),
  }),
  propose_report_followups: z.strictObject({
    task: taskRef,
    indices: z.array(z.int().min(1).max(20)).min(1).max(5).optional(),
    planning: planning.optional(),
  }),
  shared_browser: z.strictObject({
    action: z.enum(["status", "open", "screenshot", "request_human_takeover", "close"]),
    profile: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/).optional(),
    session: z.string().min(1).max(48).optional(),
    url: z.string().min(1).max(2_000).optional(),
    reason: z.string().min(1).max(120).optional(),
  }),
  handoff_task: z.strictObject({
    task: taskRef,
    toAgent: text("agentProvider"),
    toModel: text("agentModel").optional(),
    note: note.optional(),
    objective: leadText.optional(),
    mode: handoffMode.optional(),
    acceptance: z.array(z.string()).optional(),
    ...handoffIntentCommon,
  }),
  orchestrate_workflow: z.strictObject({
    repo: repoId,
    title: text("taskTitle"),
    mode: z.enum(["sequential", "parallel"]).optional(),
    goal: leadText,
    steps: z.array(z.strictObject({
      title: text("taskTitle"),
      agent: text("agentProvider"),
      model: text("agentModel").optional(),
      role: z.enum(["build", "review", "test", "research"]).optional(),
      mode: handoffMode.optional(),
      instructions: leadText,
      handoffFromPrevious: z.boolean().optional(),
      constraints: z.array(z.string()).optional(),
      boundaries: handoffBoundaries.optional(),
      refs: z.array(z.string()).optional(),
    })).min(2).max(8),
    acceptance: acceptance.optional(),
    ...handoffIntentCommon,
  }),
  page_list: z.strictObject({ query: text("memorySearch").min(2).regex(/\S.*\S/).optional(), offset: offset.optional(), repo: pageWorkspace.optional(), thread_id: z.string().regex(/^[a-f0-9]{32}$/).optional(), task_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/).optional(), }),
  page_read: z.strictObject({ repo: pageWorkspace.optional(), slug: z.string().min(1).max(80), sectionId: pageDigest.optional(), offset: offset.optional() }),
  page_create: z.strictObject({
    repo: pageWorkspace.optional(), slug: z.string().min(1).max(80), title: z.string().min(1).max(200).optional(),
    genre: z.enum(PAGE_GENRES).optional(),
    body: z.string().max(64_000).optional(), thread_id: z.string().regex(/^[a-f0-9]{32}$/).optional(), task_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/).optional(), rationale: z.string().min(1).max(500),
  }),
  page_edit: z.strictObject({
    repo: pageWorkspace.optional(), slug: z.string().min(1).max(80), expected_digest: pageDigest,
    sectionId: pageDigest, sectionDigest: pageDigest, operation: z.enum(["append", "replace", "toggle"]),
    value: z.string().max(64_000), rationale: z.string().min(1).max(500),
  }),
  page_write: z.strictObject({
    repo: pageWorkspace.optional(), slug: z.string().min(1).max(80), title: z.string().min(1).max(200).optional(),
    genre: z.enum(PAGE_GENRES).optional(),
    status: z.enum(["draft", "active", "decided", "archived"]).optional(), body: z.string().max(64_000).optional(),
    expected_digest: pageDigest, chosen_option: z.string().regex(/^[A-Z]$/).nullable().optional(),
    rationale: z.string().min(1).max(500),
  }),
  page_link: z.strictObject({ expected_digest: pageDigest, repo: repoId.optional(), slug: z.string().min(1).max(80), target: z.string().min(1).max(80), rationale: z.string().min(1).max(500) }),
  page_attach: z.strictObject({ expected_digest: pageDigest, repo: repoId.optional(), slug: z.string().min(1).max(80), thread_id: z.string().regex(/^[a-f0-9]{32}$/).optional(), task_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/).optional(),
    detach: z.boolean().optional(), rationale: z.string().min(1).max(500) }),
  roadmap_schema: z.strictObject({ board: z.string().max(80).optional() }),
  list_roadmap: z.strictObject({
    board: z.string().max(80).optional(), repo: repoId.optional(), column: z.string().max(64).optional(),
    priority: z.int().min(0).max(3).optional(), where: z.array(z.string().max(65)).max(8).optional(),
    q: z.string().max(120).optional(), schema: z.string().max(40).optional(), limit: z.int().min(1).max(20).optional(),
  }),
  roadmap_add: z.strictObject({
    repo: repoId.optional(), board: z.string().max(80).optional(), schema: z.string().max(40).optional(),
    title: z.string().min(1).max(200), body: z.string().max(8_000).optional(),
    priority: z.int().min(0).max(3).optional(), labels: z.array(z.string().max(65)).max(16).optional(),
    fields: z.object({}).catchall(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
    due: z.string().max(40).optional(), dedupe_key: z.string().max(120).optional(),
  }),
  roadmap_update: z.strictObject({
    item: z.string().regex(/^rm-[1-9][0-9]{0,9}$/), title: z.string().min(1).max(200).optional(),
    body: z.string().max(8_000).optional(), priority: z.int().min(0).max(3).optional(),
    labels_add: z.array(z.string().max(65)).max(16).optional(), labels_remove: z.array(z.string().max(65)).max(16).optional(),
    fields: z.object({}).catchall(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
    due: z.string().max(40).nullable().optional(),
  }),
  propose_roadmap_task: z.strictObject({
    item: z.string().regex(/^rm-[1-9][0-9]{0,9}$/), repo: repoId.optional(), title: z.string().max(200).optional(),
    goal: z.string().max(8_000).optional(), planning: planning.optional(), deliverable: z.enum(["branch", "report"]).optional(),
    checks: z.enum(["full", "quick", "off"]).optional(), builder: z.string().max(120).optional(),
    reviewer: z.string().max(120).optional(), allow_additional: z.boolean().optional(),
  }),
  propose_roadmap_reorder: z.strictObject({
    item: z.string().regex(/^rm-[1-9][0-9]{0,9}$/),
    to_column: z.string().max(64).optional(),
    position: z.number().finite().optional(),
    tier: z.enum(["now", "p0", "p1", "p2"]).optional(),
    approval: z.enum(["draft", "proposed", "approved", "deferred"]).optional(),
    rationale: z.string().min(1).max(500),
  }),
  propose_roadmap_batch: z.strictObject({
    board: z.string().max(80).optional(),
    items: z.array(z.string().regex(/^rm-[1-9][0-9]{0,9}$/)).min(1).max(20),
    release_branch: z.string().max(120).optional(),
    rationale: z.string().min(1).max(500),
  }),
  report_harness_problem: z.strictObject({
    kind: z.enum(HARNESS_PROBLEM_KINDS),
    summary: z.string().min(1).max(240),
    target: z.string().max(200).optional(),
    detail: z.string().max(500).optional(),
    task: z.string().max(64).optional(),
    repo: repoId.optional(),
  }),
  // Web
  search_web: z.strictObject({
    question: z.string().min(1).max(600),
  }),
  read_web_page: z.strictObject({
    url: z.string().min(8).max(2_000),
  }),
  read_github: z.strictObject({
    repo: z.string().min(3).max(201),
    what: z.enum(["commits", "releases", "pulls", "issues", "readme", "file", "search"]),
    query: z.string().min(1).max(256).optional(),
    path: z.string().min(1).max(500).optional(),
    ref: z.string().min(1).max(120).optional(),
    page: z.int().min(1).max(10).optional(),
  }),
  // Code
  list_files: z.strictObject({ repo: repoId, folder: z.string().max(512).optional(), page: z.int().min(1).max(10_000).optional() }),
  search_code: z.strictObject({ repo: repoId, text: z.string().min(1).max(200), folder: z.string().max(512).optional(), regex: z.boolean().optional(), page: z.int().min(1).max(10_000).optional() }),
  read_code: z.strictObject({ repo: repoId, path: z.string().min(1).max(512), from: z.int().min(1).max(1_000_000).optional(), lines: z.int().min(1).max(400).optional() }),
} as const;

export const dynamicOrchestration = z.strictObject({
  signals: setupSignals.optional(), alternatives: alternativeCosts.optional(),
  reason: z.string().min(1).max(160).regex(/^[^\r\n]+$/).optional(),
  repo: repoId, title: z.string().min(1).max(80), goal: z.string().min(1).max(2000), draft: workflowDraft,
});

export type LeadToolName = keyof typeof LEAD_TOOL_INPUTS;

/**
 * Read the same calls the 0.9.36 handlers accepted. Derive readers from the advertised contracts, leaving these
 * optional values to their existing clamp/fallback code. Unknown top-level keys are stripped by the tool registry,
 * except for flow proposals, whose strict contract predates item 5. The gateway also keeps its strict schemas.
 */
export const LEAD_TOOL_READ_INPUTS = {
  ...LEAD_TOOL_INPUTS,
  list_tasks: LEAD_TOOL_INPUTS.list_tasks.extend({ limit: z.unknown().optional() }),
  get_task_conversation: LEAD_TOOL_INPUTS.get_task_conversation.extend({ limit: z.unknown().optional() }),
  // 0.9.36 read a null repo as every project.
  get_flow_insights: LEAD_TOOL_INPUTS.get_flow_insights.extend({ repo: repoId.nullable().optional(), days: z.unknown().optional() }),
  get_person: LEAD_TOOL_INPUTS.get_person.extend({ id: z.unknown().optional(), name: z.unknown().optional() }),
  propose_agents: LEAD_TOOL_INPUTS.propose_agents.extend({ agent: LEAD_TOOL_INPUTS.propose_agents.shape.agent.unwrap().strip().optional() }),
} as const;

export type LeadToolInput<N extends LeadToolName> = z.infer<(typeof LEAD_TOOL_READ_INPUTS)[N]>;

/** How a tool's call names a key it doesn't know: propose_flow suggests the flow vocabulary's own words. */
export const LEAD_TOOL_OPTIONS: Partial<Record<LeadToolName, ContractOptions>> = { propose_flow: FLOW_ALIASES };

// ------------------------------------------------------------- outputs

/** A proposal drafted as a card the operator confirms (propose_action, propose_flow, propose_subagent). */
const cardDrafted = z.looseObject({ proposal: int, label: str, awaiting: str, executed: z.literal(false) });
/** A proposal row drafted by one of the queue, hold, scope and answer tools. */
const proposed = <K extends string>(kind: K, shape: z.ZodRawShape = {}) => z.looseObject({ proposal: int, kind: z.literal(kind), awaiting: str, ...shape });

/** One bounded answer from the shared code map reader (code-map-read.ts `MapAnswer`). */
export const codeMapOutput = z.looseObject({ v: z.literal(1), ok: z.boolean() });
/** A repository-context read (repository-context.ts `RepositoryContext`). */
export const repositoryContextOutput = z.looseObject({ version: z.literal(1), readOnly: z.boolean(), query: str, mode: z.enum(["search", "impact"]), asOf: str, excerpts: list });
/** The local catch-up (assignment-brief.ts `AssignmentCatchUp`). */
export const catchUpOutput = z.looseObject({ version: z.literal(1), asOf: str, readOnly: z.literal(true), assignments: list, projects: list, omissions: z.looseObject({}) });
/** How things stand per repository (mate-tools.ts `recapOver`), its repos labelled. */
export const recapOutput = z.looseObject({ since: nullable(str), repos: list, waitsOnYou: z.looseObject({ decisions: list, incidents: int, scopesAwaitingApproval: list }), running: list, truncated: z.boolean() });
/** Open decisions (`decisionsOver`). */
export const decisionsOutput = z.looseObject({ decisions: rows({ decision: int, task: str, question: str, options: list, ageHours: z.number() }), truncated: z.boolean() });
/** One decision in full (`decisionOver`), without the builder's recommendation. */
export const decisionOutput = z.looseObject({ repo: str, decision: int, task: str, state: str, question: str, options: rows({ id: str, label: str, reversible: z.boolean(), consequence: str }), ageHours: z.number() });
/** One repository's queue by column (`queueOver`). */
export const queueColumnsOutput = { columns: rows({ column: str, tasks: list }) };

export const LEAD_TOOL_OUTPUTS = {
  ask_advice: z.looseObject({ id: str, status: str, audienceNote: str }),
  list_advice: z.looseObject({ consultations: list }),
  read_advice: z.looseObject({ id: str, status: str }),
  give_advice: z.looseObject({ id: str, status: str }),
  get_brief: catchUpOutput,
  get_project_activity: z.looseObject({ asOf: str, since: str, days: int, limit: int, truncated: z.boolean(), ready: z.object({ count: int, oldestFinishedAgeMs: nullable(int), dated: int }), completed: z.looseObject({ count: int }), families: list, familiesTotal: int, familiesOffset: int, nextOffset: nullable(int), incompleteHistory: int }),
  get_project_context: repositoryContextOutput,
  ...CANVAS_OUTPUTS,
  get_code_map: codeMapOutput,
  refresh_code_map: z.looseObject({ request: z.enum(["queued", "already-queued"]) }),
  get_action_status: z.looseObject({ proposal: int, operation: str, state: str, outcome: z.unknown(), finishedAt: nullable(str) }),
  get_actions: z.looseObject({ actions: rows({ operation: str, label: str, secureReview: z.boolean(), inputs: z.array(str) }), notice: str }),
  propose_action: cardDrafted,
  try_stuck_again: z.looseObject({ done: str }),
  propose_task_action: z.looseObject({ proposal: int, action: str, awaiting: str }),
  get_controls: z.looseObject({ confirmedInChat: z.array(str), existingControls: rows({ id: str, label: str, needsTask: z.boolean(), needsProject: z.boolean() }), rule: str }),
  show_control: z.looseObject({ card: int, label: str, action: str }),
  show_card: z.looseObject({ card: int, title: str, shows: z.array(str) }),
  get_findings: z.looseObject({ findings: z.array(z.looseObject({ finding: int, task: str, state: str })), rule: str }),
  offer_approval: z.looseObject({ offered: z.boolean() }),
  get_result: z.looseObject({
    task: str, root: str, currentExecution: str, run: int, title: str, feedback: list, feedbackTotal: int, nextFeedbackOffset: nullable(int),
    changes: str, changesShortened: z.boolean(), verification: str, accepted: z.boolean(), evidenceTool: str, canRevise: z.boolean(),
  }),
  get_diff: z.looseObject({ task: str, run: int, files: rows({ path: str, added: int, removed: int }).optional(), file: str.optional(), diff: str.optional(), nextOffset: nullable(int).optional(), notice: nullable(str) }),
  get_check_log: z.looseObject({ task: str, run: int, log: str, notice: nullable(str) }),
  get_acceptance_evidence: z.looseObject({ task: str, run: int }),
  get_result_images: z.looseObject({
    task: str, run: int, imageCount: int, images: rows({ id: int, position: int, selected: z.boolean() }), selected: z.array(int), selectedCount: int,
    sendCount: int, nextImageOffset: nullable(int), nextImageIds: z.array(int), unavailable: list, delivery: str,
  }),
  propose_review: proposed("review", { operation: z.enum(["note", "revise"]) }),
  recap: recapOutput,
  list_repos: z.looseObject({ repos: rows({ repo: str }) }),
  find_tools: z.looseObject({ tools: rows({ name: str, summary: str }), next: str }),
  get_project_tools: z.looseObject({ rule: str, tools: rows({ name: str }), connectBySigningIn: list, commonTools: list, foundOnThisComputer: list, notice: str }),
  get_flows: z.union([
    z.looseObject({ flow: int, name: str, steps: rows({ id: str, title: str, kind: str }), cards: rows({ card: int, title: str }), scripts: list, triggers: list, rule: str }),
    z.looseObject({ flows: rows({ flow: int, name: str, cards: int, needYou: int, triggers: int }), templates: list, scripts: list, rule: str }),
  ]),
  propose_flow: cardDrafted,
  get_subagents: z.looseObject({ subagents: rows({ subagent: int, name: str, working: z.boolean(), soul: str }), templates: list, rule: str }),
  propose_subagent: cardDrafted,
  get_flow_insights: z.union([
    z.looseObject({ days: int, flows: rows({ flow: int, name: str }) }),
    z.looseObject({ card: int, entry: int, state: str, log: str }),
    z.looseObject({ runs: list, rule: str }),
  ]),
  get_skills: z.union([
    z.looseObject({ version: str, instructions: str, nextOffset: nullable(int), notice: str }),
    z.looseObject({ skills: list, nextOffset: nullable(int) }),
  ]),
  get_project_knowledge: z.looseObject({ revision: int }),
  get_flaky_tests: z.looseObject({ notice: z.string() }),
  get_task_conversation: z.looseObject({ task: str, messages: rows({ from: z.enum(["operator", "lead"]), text: str, at: str }), notice: nullable(str) }),
  commit_to: z.looseObject({ commitment: int, condition: str, expires: str, report: str }),
  release_commitment: z.looseObject({ commitment: int, state: z.literal("cancelled") }),
  remember: z.looseObject({ proposal: int, label: str, awaiting: str, executed: z.literal(false), next: str }),
  manage_standing_directions: z.union([
    z.looseObject({ action: z.literal("list"), directions: list }),
    z.looseObject({ action: z.literal("add"), direction: z.looseObject({ id: str, scope: str, text: str, enabled: z.boolean() }) }),
    z.looseObject({ action: z.literal("toggle"), direction: z.looseObject({ id: str, scope: str, text: str, enabled: z.boolean() }) }),
    z.looseObject({ action: z.literal("remove"), removed: z.literal(true), id: str }),
  ]),
  get_person: z.union([z.looseObject({ person: z.looseObject({}) }), z.looseObject({ several: list, next: str })]),
  get_integrations: z.looseObject({ integrations: rows({ name: str, kind: str, state: str }), settings: str }),
  get_capabilities: z.looseObject({ projects: rows({ repo: str }), workers: z.unknown(), integrations: z.unknown(), rule: str }),
  ask_owner: z.looseObject({ asked: str, options: z.array(str), shown: str }),
  search_project_memory: z.looseObject({ hits: list, notice: str }),
  get_models: z.looseObject({ roles: rows({ role: str }), tools: list, newModels: list, change: str }),
  list_tasks: z.looseObject({ tasks: rows({ repo: str, task: str, execution: str, title: str, state: str, fileOverlap: str.optional(), ageHours: z.number(), strikes: int }), truncated: z.boolean(), nextOffset: int.optional() }),
  tidy_preview: z.looseObject({ count: int, days: int, groups: rows({ label: str }), digest: str, apply: str }),
  get_task: z.looseObject({
    repo: str, task: str, root: str, currentExecution: str, title: str, state: str, fileOverlap: str.optional(), deliverable: str, scope: str,
    queue: nullable(z.looseObject({ position: int, of: int, column: str })), holds: list, attempts: int, decisionsOpen: int, dependencies: list,
  }),
  get_agents: z.looseObject({ repo: str, task: str, standing: str, agents: list, choices: z.looseObject({}), approval: str, organisationPolicy: z.looseObject({}) }),
  list_decisions: decisionsOutput,
  get_decision: decisionOutput,
  queue: z.looseObject({ repo: str, queueRevision: int, ...queueColumnsOutput }),
  propose_task: proposed("task", { repo: str, deliverable: z.enum(["branch", "report"]), planning: str }),
  propose_start: z.looseObject({ proposal: int, kind: z.enum(["action", "task"]), startsNow: z.boolean(), awaiting: str }),
  propose_sweep: cardDrafted,
  get_sweep: z.looseObject({ sweep: int, title: str, line: str, table: str, maxParallel: int, items: z.array(z.looseObject({ item: int, label: str, task: str, state: str })) }),
  propose_sweep_cancel: cardDrafted,
  propose_next: proposed("next", { task: str }),
  propose_reserve: proposed("reserve", { task: str, worker: nullable(str) }),
  propose_hold: proposed("hold", { task: str }),
  propose_unhold: proposed("unhold", { task: str }),
  propose_steer: proposed("steer", { task: str }),
  propose_dependency_repair: proposed("repair", { task: str, blocker: str, operation: z.enum(["retry", "unlink", "replace"]) }),
  propose_scope: proposed("scope", { task: str }),
  propose_agents: proposed("agents", { task: str }),
  propose_answer: proposed("answer", { decision: int, option: str }),
  propose_cancel: proposed("cancel", { task: str }),
  toolroll_view_read: z.looseObject({ settings: z.looseObject({}), allowed: z.looseObject({}), roles: list, themes: z.looseObject({}), guide: str }),
  toolroll_view_set: z.looseObject({ changed: z.array(str), said: str }),
  list_direct_chats: z.looseObject({ chats: rows({ chat: str, title: str, provider: str, model: str, running: z.boolean() }), total: int }),
  get_direct_chat: z.looseObject({ chat: str, title: str, provider: str, model: str, running: z.boolean(), turns: list }),
  get_direct_chat_diff: z.looseObject({ chat: str, title: str, branch: str, running: z.boolean(), changedFiles: z.array(str), dirty: z.boolean(), canShip: z.boolean(), canAutoMerge: z.boolean(), recommendedMode: str }),
  manage_direct_chat: z.looseObject({ chat: str, operation: str, said: str }),
  get_update_status: z.looseObject({ state: str, primary: str, current: str }),
  propose_update: z.looseObject({ card: int, label: str, action: str }),
  get_usage_limits: z.looseObject({ summary: nullable(str), windows: list, budgets: list }),
  get_recent_updates: z.looseObject({ since: str, headline: str, tasksReady: list, tasksCompleted: list, tasksFailed: list, directChatsUpdated: list, openDecisions: list }),
  get_attachment: z.looseObject({ file: str, name: str, type: str, offset: int, total: int, text: str, nextOffset: nullable(int), notice: str }),
  propose_direct_chat: cardDrafted,
  propose_report_followups: z.looseObject({ task: str, reportTitle: str, drafted: rows({ index: int, proposal: int, title: str }), awaiting: str }),
  shared_browser: z.looseObject({ action: z.enum(["status", "open", "screenshot", "request_human_takeover", "close"]) }),
  handoff_task: cardDrafted,
  orchestrate_workflow: cardDrafted,
  page_list: z.looseObject({ repo: str, pages: list }),
  page_read: z.looseObject({ sections: list, page: z.looseObject({}), links: list, backlinks: list }),
  page_create: z.looseObject({ page: z.looseObject({}), said: str }),
  page_edit: z.looseObject({ page: z.looseObject({}), said: str }),
  page_write: z.looseObject({ page: z.looseObject({}), said: str }),
  page_link: z.looseObject({ page: z.looseObject({}), added: z.boolean(), said: str }),
  page_attach: z.looseObject({ page: z.looseObject({}), changed: z.boolean(), returns: list, said: str }),
  roadmap_schema: z.looseObject({ board: z.looseObject({ id: str, name: str, agentInboxColumnId: str }), columns: list, schemas: list }),
  list_roadmap: z.looseObject({ boardId: str, columns: list, totalCount: int, notice: str }),
  roadmap_add: z.looseObject({ itemId: str, itemVersion: int, columnId: str, replayed: z.boolean() }),
  roadmap_update: z.union([
    z.looseObject({ executed: z.literal(true), itemId: str, itemVersion: int }),
    cardDrafted,
  ]),
  propose_roadmap_task: cardDrafted,
  propose_roadmap_reorder: z.looseObject({ itemId: str, rationale: str, awaiting: str }),
  propose_roadmap_batch: z.looseObject({ boardId: str, itemIds: list, unapprovedIds: list, rationale: str, awaiting: str }),
  report_harness_problem: z.looseObject({ recorded: z.boolean(), deduplicated: z.boolean(), hint: str, key: str }),
  // Web
  search_web: z.looseObject({ enabled: z.boolean(), notice: str }),
  read_web_page: z.looseObject({ enabled: z.boolean(), notice: str }),
  read_github: z.looseObject({ enabled: z.boolean(), notice: str }),
  // Code
  list_files: z.looseObject({ repo: str, commit: str, ref: str, folder: str, page: int, total: int, hasMore: z.boolean(), nextPage: nullable(int), files: rows({ path: str, kind: str, bytes: int }), omitted: int, untrusted: str }),
  search_code: z.looseObject({ repo: str, commit: str, ref: str, query: str, folder: str, regex: z.boolean(), page: int, total: int, hasMore: z.boolean(), nextPage: nullable(int), truncated: z.boolean(), redacted: z.boolean(), matches: rows({ path: str, line: int, text: str }), untrusted: str }),
  read_code: z.looseObject({ repo: str, commit: str, ref: str, path: str, kind: z.enum(["file", "binary", "symlink"]), binary: z.boolean(), untrusted: str }),
} as const satisfies Record<LeadToolName, z.ZodType>;

/**
 * Report a result that disagrees with its output schema without hiding the actual result, including under Vitest.
 * Contract tests assert output shapes directly; executing a tool always writes the diagnostic and returns its result.
 */
export function reportToolOutput(surface: "lead" | "gateway", tool: string, schema: z.ZodType, body: unknown): void {
  const read = parseContract(schema, body);
  if (read.ok) return;
  const line = `${surface} tool ${tool}: its result disagrees with its output schema — ${read.issues.map(one => one.line).join("; ")}`;
  process.stderr.write(`${line}\n`);
}
