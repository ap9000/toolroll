/** Whether a reply has read anything decides whether it may change a crew, so every tool is sorted by hand. */
import { expect, test } from "vitest";
import { OWN_RESULTS } from "./lead-heard.js";
import { LEAD_TOOL_SCHEMAS } from "./lead-tools.js";

/** Results that may hold words an agent, a file, a page or another person wrote. When unsure, a tool belongs here. */
const MAY_QUOTE = `ask_advice give_advice list_advice read_advice ask_owner canvas_list_screens canvas_read_pins commit_to get_acceptance_evidence get_action_status get_actions get_agents get_attachment get_brief
  get_capabilities get_check_log get_code_map get_controls get_decision get_diff get_direct_chat get_direct_chat_diff get_findings get_flaky_tests
  get_flow_insights get_flows get_integrations get_models get_person get_project_activity get_project_context get_project_knowledge get_project_tools
  get_recent_updates get_result get_result_images get_skills get_subagents get_sweep get_task get_task_conversation get_update_status get_usage_limits handoff_task
  list_repos list_decisions list_direct_chats list_files list_roadmap list_tasks manage_direct_chat manage_standing_directions offer_approval orchestrate_workflow
  page_attach page_create page_edit page_link page_list page_read page_write propose_action propose_agents propose_answer propose_cancel
  propose_dependency_repair propose_direct_chat propose_flow propose_hold propose_next propose_report_followups propose_reserve propose_review
  propose_roadmap_batch propose_roadmap_reorder propose_roadmap_task propose_scope propose_start propose_subagent propose_sweep propose_sweep_cancel propose_update
  propose_task propose_unhold queue read_code read_github read_web_page recap refresh_code_map release_commitment remember report_harness_problem
  roadmap_add roadmap_schema roadmap_update search_code search_project_memory search_web shared_browser show_card show_control tidy_preview
  toolroll_view_read toolroll_view_set try_stuck_again`.split(/\s+/);

test("each tool's result is either Toolroll's own or may quote others", () => {
  expect([...OWN_RESULTS, ...MAY_QUOTE].sort(), "A new tool goes in MAY_QUOTE unless its result can never hold text from outside Toolroll.").toEqual(LEAD_TOOL_SCHEMAS.map(tool => tool.name).sort());
  expect([...OWN_RESULTS]).toEqual(["find_tools", "propose_steer", "propose_task_action"]);
});
