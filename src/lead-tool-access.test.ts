/**
 * Which tools a reply starts with is presentation: moving one behind find_tools must never change who may use it, what
 * it may do, or whether it can be reached. The table is the whole list as it was while 45 tools were always loaded.
 */
import { afterEach, beforeEach, expect, test } from "vitest";
import { CHAT_ACTION_PARITY } from "./chat-channel.js";
import { parseContract } from "./contracts/contract.js";
import { LEAD_TOOL_INPUTS } from "./contracts/lead-tools.js";
import { LEAD_TOOL_CALL_DEPTH, parseLeadProviderWrapper, unwrapLeadCall } from "./converse.js";
import { createLeadDispatcher } from "./lead-dispatch.js";
import { leadToolLabel } from "./lead-progress.js";
import { QUICK_READ_TOOLS } from "./lead-route.js";
import { findLeadTools, leadViewContextFor, LEAD_CORE_TOOLS, LEAD_TOOL_SCHEMAS } from "./lead-tools.js";
import { callWords } from "./lead-words.js";
import { verifyApproverByPassword, type VerifiedApprover } from "./principal.js";
import { addApprover } from "./scope.js";
import { openStore, type Store } from "./store.js";

const NOW = new Date("2026-12-27T09:00:00Z");

/** A read a quick reply may make (saved state, nothing drafted), or anything else. Loaded then, or found by find_tools. */
const BEFORE = {
  loaded: {
    read: "get_acceptance_evidence get_action_status get_actions get_agents get_brief get_capabilities get_check_log get_controls get_decision get_diff get_project_activity get_project_context get_result get_result_images get_task list_decisions list_repos list_tasks queue recap search_project_memory",
    act: "ask_owner commit_to find_tools list_files offer_approval propose_action propose_agents propose_answer propose_cancel propose_dependency_repair propose_hold propose_next propose_reserve propose_review propose_scope propose_start propose_steer propose_task propose_task_action propose_unhold read_code remember search_code show_control",
  },
  found: {
    read: "canvas_list_screens canvas_read_pins get_attachment get_code_map get_findings get_flaky_tests get_flow_insights get_flows get_integrations get_models get_person get_project_knowledge get_project_tools get_skills get_subagents get_sweep get_task_conversation",
    act: "get_direct_chat get_direct_chat_diff get_recent_updates get_usage_limits handoff_task list_direct_chats list_roadmap manage_direct_chat manage_standing_directions orchestrate_workflow page_attach page_create page_edit page_link page_list page_read page_write propose_direct_chat propose_flow propose_report_followups propose_roadmap_batch propose_roadmap_reorder propose_roadmap_task propose_subagent propose_sweep propose_sweep_cancel read_github read_web_page refresh_code_map release_commitment report_harness_problem roadmap_add roadmap_schema roadmap_update search_web shared_browser show_card tidy_preview toolroll_view_read toolroll_view_set try_stuck_again",
  },
};
const words = (text: string) => text.split(" ");
const ALL = LEAD_TOOL_SCHEMAS.map(one => one.name);

let store: Store, who: VerifiedApprover, drafts: string[];
beforeEach(() => {
  store = openStore(":memory:");
  const added = addApprover(store, "alex", NOW);
  if (!added.ok) throw new Error("fixture");
  store.upsertProject("/repo/alpha", "alpha", NOW);
  const proved = verifyApproverByPassword(store, "alex", added.token, ["/repo/alpha"]);
  if (!proved.ok) throw new Error(proved.reason);
  who = proved.who;
  drafts = [];
});
afterEach(() => store.close());

test("the list is the same 103 tools with the same access; only what a reply starts with is smaller", () => {
  expect([...ALL].sort()).toEqual(Object.values(BEFORE).flatMap(one => [...words(one.read), ...words(one.act)]).sort());
  expect(ALL).toHaveLength(103);
  expect([...QUICK_READ_TOOLS].sort()).toEqual([...words(BEFORE.loaded.read), ...words(BEFORE.found.read)].sort());
  // Nothing found before is loaded now, so the default set only shrank.
  const loadedBefore = [...words(BEFORE.loaded.read), ...words(BEFORE.loaded.act)];
  expect([...LEAD_CORE_TOOLS].filter(name => !loadedBefore.includes(name))).toEqual([]);
  expect(LEAD_CORE_TOOLS.size).toBe(30);
});

test.each(ALL)("%s is loaded or loads by its name, runs only once loaded, and has words on every surface", async name => {
  const findTools = { searches: 0, found: new Set<string>() };
  const dispatcher = createLeadDispatcher<string>({
    turn: 0, thread: 0, view: leadViewContextFor(store, who), clock: () => NOW, progress: () => undefined, watched: false, recheck: async () => null,
    context: { store, who, findTools, draft: kind => { drafts.push(kind); return null; } },
  });
  const ask = async (advertised: ReadonlySet<string>) => {
    const answered = await dispatcher.call({ name, args: {} }, { step: 1, index: 0, advertised });
    return "result" in answered ? answered.result : answered.ended;
  };
  const reads = dispatcher.reads();
  if (LEAD_CORE_TOOLS.has(name)) expect(findLeadTools(name).map(one => one.name)).not.toContain(name);
  else {
    expect(findLeadTools(name).map(one => one.name)).toEqual([name]);
    expect(await ask(LEAD_CORE_TOOLS)).toContain(`${name} isn't available in this step, so nothing ran.`);
    expect([drafts, dispatcher.reads(), [...findTools.found]]).toEqual([[], reads, [name]]);
  }
  expect(await ask(new Set([...LEAD_CORE_TOOLS, ...findTools.found]))).not.toContain("isn't available in this step");
  expect(leadToolLabel(name)).not.toBe(leadToolLabel("no_such_tool"));
  expect(callWords(name)).not.toEqual(callWords("no_such_tool"));
  expect(CHAT_ACTION_PARITY[name]).toBeDefined();
});

/** One provider answer holding this call, read by the real parser and unwrapped; or the parser's problem. */
function received(provider: "anthropic-api" | "openrouter-api", name: string, input: unknown) {
  const body = provider === "anthropic-api"
    ? { type: "message", stop_reason: "tool_use", content: [{ type: "tool_use", id: "c1", name, input }], usage: { input_tokens: 1, output_tokens: 1 } }
    : { choices: [{ message: { content: null, tool_calls: [{ id: "c1", type: "function", function: { name, arguments: JSON.stringify(input) } }] } }], usage: { prompt_tokens: 1, completion_tokens: 1 } };
  const read = parseLeadProviderWrapper(provider, Buffer.from(JSON.stringify(body)));
  if (!read.ok) return read.problem;
  const { name: tool, args } = unwrapLeadCall(read.answer.calls[0]!);
  return { tool, args };
}
const PROVIDERS = ["anthropic-api", "openrouter-api"] as const;
const card = (type: string, props: object) => ({ spec: { root: "a", elements: { a: { type, props, children: [] } } } });
const nested = (depth: number): unknown => depth === 0 ? 1 : { a: nested(depth - 1) };

test.each([
  ["show_card", card("Table", { source: "tasks", columns: ["title", "state"] })],
  ["show_card", card("Fields", { source: "tasks", facts: ["total"] })],
  ["propose_flow", { operation: "create", repo: "r1", name: "Triage", steps: [{ title: "Sort", kind: "sort", question: "How urgent?",
    answers: [{ answer: "Now", goesTo: "Done" }, { answer: "Later", goesTo: "Done" }], alsoNote: [{ question: "How angry?", kind: "score", levels: ["calm", "cross"] }] }] }],
] as const)("%s at its deepest reads the same through use_tool as called directly: %j", (tool, args) => {
  expect(parseContract(LEAD_TOOL_INPUTS[tool] as never, args)).toMatchObject({ ok: true });
  for (const provider of PROVIDERS) {
    expect(received(provider, tool, args)).toEqual({ tool, args });
    expect(received(provider, "use_tool", { name: tool, input: args })).toEqual({ tool, args });
  }
});

test("a call's own input keeps one depth limit, wrapped or not", () => {
  for (const provider of PROVIDERS) {
    expect(received(provider, "use_tool", { name: "show_card", input: nested(LEAD_TOOL_CALL_DEPTH) })).toEqual({ tool: "show_card", args: nested(LEAD_TOOL_CALL_DEPTH) });
    expect(received(provider, "show_card", nested(LEAD_TOOL_CALL_DEPTH + 1))).toBe("bad-tool-call");
    expect(received(provider, "use_tool", { name: "show_card", input: nested(LEAD_TOOL_CALL_DEPTH + 1) })).toBe("bad-tool-call");
  }
});

type Shape = { $ref?: string; $defs?: Record<string, Shape>; anyOf?: Shape[]; oneOf?: Shape[]; allOf?: Shape[]; type?: string; properties?: Record<string, Shape>; additionalProperties?: Shape | boolean; items?: Shape };
/** The deepest value a schema describes: every object and list it names, filled along its longest path. */
function deepest(shape: Shape, defs: Record<string, Shape>): unknown {
  const levels = (value: unknown): number => typeof value !== "object" || value === null ? 0 : 1 + Math.max(0, ...Object.values(value).map(levels));
  const of = (one: Shape) => deepest(one, defs);
  if (shape.$ref !== undefined) return of(defs[shape.$ref.split("/").at(-1)!]!);
  const found: unknown[] = [...(shape.anyOf ?? []), ...(shape.oneOf ?? []), ...(shape.allOf ?? [])].map(of);
  if (shape.type === "array") found.push([of(shape.items ?? {})]);
  if (shape.type === "object") found.push(Object.fromEntries([
    ...Object.entries(shape.properties ?? {}).map(([name, one]) => [name, of(one)]),
    ...(typeof shape.additionalProperties === "object" ? [["any", of(shape.additionalProperties)]] : []),
  ]));
  return found.sort((a, b) => levels(b) - levels(a))[0] ?? 1;
}

test.each(LEAD_TOOL_SCHEMAS.map(one => [one.name, one.inputSchema as Shape] as const))("%s: the deepest input its schema describes is readable however it is called", (name, schema) => {
  const args = deepest(schema, schema.$defs ?? {});
  for (const provider of PROVIDERS) {
    expect(received(provider, name, args)).toEqual({ tool: name, args });
    if (!LEAD_CORE_TOOLS.has(name)) expect(received(provider, "use_tool", { name, input: args })).toEqual({ tool: name, args });
  }
});

test("a request in a person's words finds each tool that moved, and tidying", () => {
  for (const [asked, name] of [
    ["put away old tasks", "tidy_preview"], ["put this at the top of the queue", "propose_next"], ["reserve this for codex", "propose_reserve"],
    ["let it go again", "propose_unhold"], ["cancel this task", "propose_cancel"], ["what is next in the queue", "queue"], ["rewrite the plan", "propose_scope"],
    ["use another model for this", "propose_agents"], ["which model builds this", "get_agents"], ["repair the lockfile", "propose_dependency_repair"],
    ["check the evidence", "get_acceptance_evidence"], ["open a settings page", "get_controls"],
    ["what questions are waiting", "list_decisions"], ["did it work", "get_action_status"], ["how long do tasks take", "get_project_activity"],
    ["catch me up on everything", "get_brief"], ["tighten this plan", "propose_scope"], ["reorder the queue", "propose_next"], ["put a task first in the queue", "propose_next"],
  ] as const) expect(findLeadTools(asked).map(one => one.name), asked).toContain(name);
  // Names alone load exactly those, whatever is already loaded among them; "queue" in a sentence is only a word.
  expect(findLeadTools("queue, propose_next, get_task").map(one => one.name)).toEqual(["queue", "propose_next"]);
  expect(findLeadTools("put this at the top of the queue").length).toBeGreaterThan(1);
});
