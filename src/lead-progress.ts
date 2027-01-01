/** Live progress of one lead turn (chat streaming): what the lead is doing
 * and the reply as it is written. Nothing here is durable or authoritative —
 * the finished turn's saved message and cards remain the record. */

import { topLevelEvent } from "./stream-scope.js";
import type { LeadCallWords } from "./lead-words.js";

export type LeadProgress =
  | { kind: "started"; turn: number }
  /** `reason`: the step re-asks the model about its own reply (a repair of a claim it can't back, or a shorten). */
  | { kind: "step"; turn: number; step: number; reason?: "repair" | "shorten" }
  /** `words`: what the call says about itself, before and once it answered (lead-words.ts); never the tool's own name. */
  | { kind: "tool"; turn: number; step: number; id: string; label: string; words?: LeadCallWords }
  | { kind: "tool-result"; turn: number; step: number; id: string; label?: string; words?: LeadCallWords; outcome: LeadToolOutcome }
  /** `final`: the provider's finished answer for this step, sent once and secret-checked whole.
   * `answer`: this step completed a full reply segment (no tool calls) before a joined message or turn end. */
  | { kind: "text"; turn: number; step: number; text: string; final?: true; answer?: true }
  /** A waiting operator message from the same person and thread joined the running turn at this step boundary. */
  | { kind: "message"; turn: number; message: number; text: string }
  /** Text was held back because it looked like a password or key (mid-stream, or the finished reply refused): every
   * live preview of this turn closes and clears at once (docs/plans/responsive-chat.md §2.1). */
  | { kind: "blocked"; turn: number };

export type LeadToolOutcome = { state: "succeeded" } | { state: "failed"; reason: string };
export type LeadLiveTool = { id: string; label: string } & ({ state: "running" } | LeadToolOutcome);
/** Keep tools as labels for older clients; toolCalls adds per-call outcomes. */
export type LeadLiveStep = { tools: string[]; toolCalls: LeadLiveTool[]; text: string };

/** Plain words for each tool the lead uses, as the person watching reads them. */
const TOOL_LABELS: Record<string, string> = {
  get_brief: "Catching up on your work",
  get_project_context: "Reading the project",
  canvas_list_screens: "Listing Canvas screens",
  canvas_read_pins: "Reading Canvas feedback",
  get_code_map: "Reading the code map",
  refresh_code_map: "Asking for a check of main",
  get_action_status: "Checking an action",
  get_actions: "Checking available actions",
  get_controls: "Checking the controls",
  get_result: "Reading the result",
  get_diff: "Reading the changes",
  get_check_log: "Reading the check log",
  get_acceptance_evidence: "Checking the evidence",
  get_result_images: "Looking at the screenshots",
  recap: "Recapping",
  list_repos: "Listing projects",
  get_skills: "Checking skills",
  get_project_tools: "Checking the project's tools",
  get_flows: "Reading the flows",
  get_flow_insights: "Looking at how the flows are doing",
  get_project_knowledge: "Reading project knowledge",
  get_flaky_tests: "Reading the flaky tests list",
  search_project_memory: "Searching project memory",
  get_integrations: "Checking integrations",
  get_capabilities: "Checking what can run",
  ask_owner: "Preparing a question",
  get_models: "Checking the models",
  list_tasks: "Listing tasks",
  get_task: "Reading the task",
  get_task_conversation: "Reading the task's conversation",
  get_attachment: "Reading the attached file",
  get_agents: "Checking the agents",
  list_decisions: "Reading decisions",
  get_decision: "Reading a decision",
  queue: "Checking the queue",
  show_control: "Finding the right control",
  show_card: "Putting a card together",
  get_findings: "Reading the findings",
  commit_to: "Noting what I promised",
  release_commitment: "Updating what I promised",
  remember: "Preparing a card for you to confirm",
  get_person: "Looking them up",
  find_tools: "Finding the right tool",
  try_stuck_again: "Trying stuck work again",
  toolroll_view_read: "Checking Toolroll's appearance",
  toolroll_view_set: "Updating Toolroll's appearance",
  list_direct_chats: "Listing Direct Chats",
  get_direct_chat: "Reading Direct Chat",
  manage_direct_chat: "Updating Direct Chat",
  get_update_status: "Checking Toolroll’s version",
  propose_update: "Preparing update review",
  get_usage_limits: "Checking subscription usage and budgets",
  get_recent_updates: "Catching up on what changed while you were away",
  propose_direct_chat: "Preparing Direct Chat card",
  propose_report_followups: "Drafting tasks from Scout Report follow-ups",
  shared_browser: "Checking the shared browser",
  get_direct_chat_diff: "Reading the Direct Chat's changes",
  get_project_activity: "Reading project activity",
  propose_consultation: "Preparing a request",
  list_consultations: "Checking requests",
  read_consultation: "Reading a request",
  answer_consultation: "Sending a reply",
  get_subagents: "Checking the subagents",
  get_sweep: "Reading the sweep",
  offer_approval: "Preparing the approval",
  handoff_task: "Handing off the task",
  orchestrate_workflow: "Setting up the workflow",
  manage_standing_directions: "Checking your standing directions",
  tidy_preview: "Checking what can be tidied",
  report_harness_problem: "Reporting a problem",
  roadmap_schema: "Checking the roadmap",
  list_roadmap: "Reading the roadmap",
  roadmap_add: "Adding to the roadmap",
  roadmap_update: "Updating the roadmap",
  page_list: "Listing pages",
  page_read: "Reading a page",
  page_create: "Creating a page",
  page_edit: "Editing a page",
  page_write: "Editing a page",
  page_link: "Linking pages",
  page_attach: "Attaching a page",
  search_web: "Searching the web",
  read_web_page: "Reading a web page",
  read_github: "Reading GitHub",
  // Code
  list_files: "Listing files",
  search_code: "Searching code",
  read_code: "Reading code",
};

export function leadToolLabel(name: string): string {
  if (Object.hasOwn(TOOL_LABELS, name)) return TOOL_LABELS[name]!;
  return name.startsWith("propose_") ? "Preparing a card for you to confirm" : "Working on it";
}

export const LEAD_FOLDER_UNAVAILABLE = "This project's folder didn't answer. Try again in a moment.";

/** Tool errors instruct the model how to retry. Only known, fixed copy belongs
 * in the live UI; never echo arguments, redaction placeholders or exceptions. */
const TOOL_FAILURE_REASONS = new Map<string, string>([
  [LEAD_FOLDER_UNAVAILABLE, LEAD_FOLDER_UNAVAILABLE],
  ["Choose a project from list_repos.", "That project isn't available."],
  ["Choose an available project from list_repos.", "That project isn't available."],
  ["repo must be one of the ids from list_repos", "That project isn't available."],
  ["not-found: no such task in your projects", "That task isn't available in your projects."],
  ["That task is not in your projects.", "That task isn't available in your projects."],
  ["not-found: no such decision in your projects", "That decision isn't available in your projects."],
  ["that decision is no longer open", "That decision is already closed."],
  ["No such flow in your projects.", "No such flow in your projects."],
  ["That action is outside your access.", "You don't have access to that action."],
  ["Read the current task version before proposing this action.", "The task needs to be checked again before this action."],
  ["That file is not in these changes. Call get_diff without file for the list.", "That file isn't in the saved changes."],
  ["The saved changes could not be verified.", "The saved changes could not be verified."],
  ["The saved check log could not be verified.", "The saved check log could not be verified."],
  ["Saved results are unavailable here.", "Saved results are unavailable here."],
  ["There is no finished result for that version yet.", "There is no finished result for that version yet."],
  ["Task text cannot contain credentials.", "The task text contains a password or secret key."],
  ["that tool refused — the plane could not answer it right now", "Toolroll couldn't finish that step right now."],
  // Code
  ["File not found.", "That file wasn't found on saved main."],
  ["Folder not found.", "That folder wasn't found on saved main."],
  ["Refused: files that usually hold secrets cannot be read.", "Files that usually hold secrets can't be read."],
  ["Refused: folders that usually hold secrets cannot be read.", "Folders that usually hold secrets can't be read."],
  ["Refused: folders that usually hold secrets cannot be searched.", "Folders that usually hold secrets can't be searched."],
  ["Search timed out. Try a simpler pattern or narrow it to a folder.", "That code search timed out."],
  ["That read timed out.", "That code read timed out."],
  ["This project has no saved main version yet.", "This project has no saved main version yet."],
]);

export function leadToolFailureReason(name: string, message: string): string {
  return TOOL_FAILURE_REASONS.get(message) ?? `That step didn't work (${leadToolLabel(name)}).`;
}

/** The `text` of a structured answer still being written, when the answer
 * opens with it (`{"text": "…`); null until then. Escapes are decoded, and
 * an escape cut off at the end is left for the next chunk. */
function partialAnswerText(partial: string): string | null {
  const opening = /^\s*\{\s*"text"\s*:\s*"/.exec(partial);
  if (opening === null) return null;
  const simple: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
  let out = "";
  for (let i = opening[0].length; i < partial.length; i++) {
    const char = partial[i]!;
    if (char === '"') return out;
    if (char !== "\\") { out += char; continue; }
    const next = partial[i + 1];
    if (next === undefined) return out;
    if (next in simple) { out += simple[next]; i++; continue; }
    if (next !== "u") return out;
    const hex = partial.slice(i + 2, i + 6);
    if (!/^[0-9a-fA-F]{4}$/.test(hex)) return out;
    out += String.fromCharCode(parseInt(hex, 16));
    i += 5;
  }
  return out;
}

/** A reader for `claude -p --output-format stream-json --include-partial-messages`:
 * follows the structured-output block and reports its text as it grows. */
export function claudeStreamReader(onText: (text: string) => void, capBytes = 1_048_576): (chunk: string) => void {
  let pending = "";
  let json = "";
  let structured = false;
  let last = "";
  const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
  return chunk => {
    pending += chunk;
    if (pending.length > capBytes) { pending = ""; return; }
    for (let newline = pending.indexOf("\n"); newline >= 0; newline = pending.indexOf("\n")) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      let event: unknown;
      try { event = JSON.parse(line); } catch { continue; }
      // A subagent's frames (parent_tool_use_id set) are not the lead's reply: they never start, feed or end it.
      if (!record(event) || !topLevelEvent(event) || event["type"] !== "stream_event" || !record(event["event"])) continue;
      const inner = event["event"];
      if (inner["type"] === "content_block_start") {
        const block = inner["content_block"];
        structured = record(block) && block["type"] === "tool_use" && block["name"] === "StructuredOutput";
        if (structured) json = "";
        continue;
      }
      const delta = inner["delta"];
      if (inner["type"] !== "content_block_delta" || !structured || !record(delta) || delta["type"] !== "input_json_delta" || typeof delta["partial_json"] !== "string") continue;
      json += delta["partial_json"];
      if (json.length > capBytes) continue;
      const text = partialAnswerText(json);
      if (text !== null && text !== last) { last = text; onText(text); }
    }
  };
}

/** agy emits assistant response steps and a separate authoritative result.
 * Gemini CLI instead closes its assistant deltas with a success receipt. */
export function geminiStreamReader(cli: "agy" | "gemini", onText: (text: string) => void, cap: number): (chunk: string) => void {
  let pending = "", answer = "", last = "", closed = false;
  let index: number | undefined;
  return chunk => {
    if (closed) return;
    pending += chunk;
    if (pending.length > cap) { closed = true; return; }
    const lines = pending.split("\n");
    pending = lines.pop()!;
    for (const line of lines) {
      let event: Record<string, unknown>;
      try { event = JSON.parse(line); } catch { continue; }
      if (!event || typeof event !== "object" || !topLevelEvent(event)) continue;
      if (event["event"] === "result" || event["type"] === "result") { closed = true; return; }
      let delta: unknown;
      if (cli === "agy") {
        const step = event["step_update"] as Record<string, unknown> | undefined;
        if (event["event"] !== "step_update" || step?.["step_type"] !== "agent_response" ||
            event["parent_trajectory_id"] || step["parent_trajectory_id"] || step["error_message"]) continue;
        if (typeof step["step_index"] === "number" && step["step_index"] !== index) {
          index = step["step_index"];
          answer = last = "";
        }
        delta = step["text_delta"];
      } else if (event["type"] === "message" && event["role"] === "assistant" && event["delta"] === true) {
        delta = event["content"];
      }
      if (typeof delta !== "string") continue;
      answer += delta;
      if (answer.length > cap) { closed = true; return; }
      const text = partialAnswerText(answer.replace(/^\s*```(?:json)?\s*/i, ""));
      if (text !== null && text !== last) { last = text; onText(text); }
    }
  };
}

/** Group only adjacent calls with the same public outcome, including across
 * model steps. Never infer success for a running or failed call. */
export function groupedCalls(steps: LeadLiveTool[][]): LeadLiveTool[][] {
  const result = steps.map((): LeadLiveTool[] => []);
  let previous: LeadLiveTool | undefined, count = 0, previousIndex = 0;
  for (const [index, calls] of steps.entries()) {
    for (const call of calls) {
      if (previous && previous.label === call.label && previous.state === call.state &&
          (call.state !== "failed" || (previous.state === "failed" && previous.reason === call.reason))) {
        count++;
        result[previousIndex]!.pop();
      } else count = 1;
      previous = call;
      previousIndex = index;
      result[index]!.push(count === 1 ? call : { ...call, label: `${call.label} ×${count}` });
    }
  }
  return result;
}
