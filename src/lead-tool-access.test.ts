/**
 * Which tools a reply starts with is presentation: moving one behind find_tools must never change who may use it, what
 * it may do, or whether it can be reached. The table is the whole list as it was while 45 tools were always loaded.
 */
import { afterEach, beforeEach, expect, test } from "vitest";
import { CHAT_ACTION_PARITY } from "./chat-channel.js";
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

test("a request in a person's words finds each tool that moved, and tidying", () => {
  for (const [asked, name] of [
    ["put away old tasks", "tidy_preview"], ["put this at the top of the queue", "propose_next"], ["reserve this for codex", "propose_reserve"],
    ["let it go again", "propose_unhold"], ["cancel this task", "propose_cancel"], ["what is next in the queue", "queue"], ["rewrite the plan", "propose_scope"],
    ["use another model for this", "propose_agents"], ["which model builds this", "get_agents"], ["repair the lockfile", "propose_dependency_repair"],
    ["check the evidence", "get_acceptance_evidence"], ["open a settings page", "get_controls"],
    ["what questions are waiting", "list_decisions"], ["did it work", "get_action_status"], ["how long do tasks take", "get_project_activity"],
    ["catch me up on everything", "get_brief"],
  ] as const) expect(findLeadTools(asked).map(one => one.name), asked).toContain(name);
  // Names alone load exactly those, whatever is already loaded among them; "queue" in a sentence is only a word.
  expect(findLeadTools("queue, propose_next, get_task").map(one => one.name)).toEqual(["queue", "propose_next"]);
  expect(findLeadTools("put this at the top of the queue").length).toBeGreaterThan(1);
});
