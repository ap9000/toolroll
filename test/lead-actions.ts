import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSteps } from "../src/lead-step.js";
import { storeEvidence } from "../src/evidence.js";
import { expect, test } from "vitest";
import { CHAT_ACTIONS, prepareSharedAction } from "../src/chat-actions.js";
import { CHAT_TASK_ACTIONS } from "../src/chat-task-actions.js";
import { PROPOSAL_LOCAL_ACTS } from "../src/local-owner.js";
import { leadRoute } from "../src/lead-policy.js";
import type { LeadProposalKind } from "../src/store.js";
import { anchorRelease, stepScript, type Call } from "./crew.js";
import { leadBench, repo, T0 } from "./lead-bench.js";

const shared = `plugin_install skill_import skill_enable skill_disable skill_restore skill_test knowledge_instructions knowledge_save knowledge_remove
knowledge_restore tool_add tool_remove flow_create flow_starter crew_enable sweep_file sweep_cancel_rest flow_edit flow_card_add
flow_card_move flow_card_approve flow_card_send_back flow_card_choose flow_card_cancel flow_card_comment flow_card_assign flow_card_watch
flow_script_save flow_trigger_add flow_trigger_pause flow_trigger_resume flow_trigger_remove flow_browser flow_browser_off subagent_create
subagent_soul subagent_state subagent_note subagent_ask subagent_answer subagent_tools subagent_memory subagent_routine subagent_undo
kit_setup decision_record decision_retire suggestion_not_now trial_stop code_map_switch mode_revoke flow_unattended_off flow_archive
provider_resume worker_note lead_identity task_archive task_restore task_move_to_roadmap incident_resolve memory_decide lesson_decide finding_send
finding_resend task_reopen revision_accept revision_reject flow_unattended lead_about_you scope_approve result_accept task_cancel
task_resume task_start direct_chat_start direct_chat_reply direct_chat_promote direct_chat_ship task_handoff workflow_orchestrate
release_start roadmap_update roadmap_promote`.split(/\s+/);
const taskActions = "stop resume retry plan wait_for stop_waiting run_checks run_full_checks add_tests".split(" ");
const kinds = {
  task: ["Create mac"], hold: ["Hold mac"], unhold: ["Unhold mac"], next: ["Prioritize mac"], reserve: ["Reserve mac for local"],
  control: ["Show mac"], cancel: ["Cancel mac"], scope: ["Change mac"], agents: ["Assign mac"], repair: ["Repair mac"], answer: ["Answer mac"],
  steer: ["Claude, make the header smaller", "Pause mac", "Carry on with mac", "Pause mac and send a note"],
  review: ["Send mac back, the hero is too big", "Save a note on mac"], task_action: taskActions, action: shared,
} satisfies Record<LeadProposalKind, string[]>;

export function actionTable(asked: boolean) {
  test.each(["ordinary", "protected", "release", "held", "paused", "stopped", "waiting"])("the Lead's actions on %s work", state => {
    expect(Object.keys(PROPOSAL_LOCAL_ACTS).sort()).toEqual(Object.keys(kinds).sort());
    expect(Object.keys(CHAT_ACTIONS).sort()).toEqual([...shared].sort());
    expect(Object.keys(CHAT_TASK_ACTIONS).sort()).toEqual([...taskActions].sort());
    const { store, runs, who } = leadBench(), task = "mac", ref = store.lookupRef(task)!.id, run = runs[task]!;
    try {
      const archive = prepareSharedAction(store, who, "task_archive", { task }, undefined, T0);
      if (state === "protected") store.setApprovalRules(repo, { notRequester: false, protectProject: true, protectedPaths: [] }, "alex", T0);
      if (state === "release") anchorRelease(store, repo, task, T0);
      if (state === "held") store.hold(ref, "Wait for copy", null, T0);
      if (state === "paused") store.handle.prepare("INSERT INTO run_pause(run,task_ref,request_id,requested_by,requested_via,requested_at,paused_at) VALUES(?,?,'pause','alex','web',?,?)").run(run, ref, T0.toISOString(), T0.toISOString());
      if (state === "stopped") store.handle.prepare("INSERT INTO run_stop(run,task_ref,requested_by,requested_via,requested_at) VALUES(?,?,'alex','web',?)").run(run, ref, T0.toISOString());
      if (state === "waiting") store.handle.prepare("INSERT INTO decision(run,urgency,state,recap,question,options,recommendation,created_at) VALUES(?,'blocking','open','r','Choose','[\"a\",\"b\"]','a',?)").run(run, T0.toISOString());
      for (const read of [false, true]) {
        const allowed: string[] = [];
        for (const kind of Object.keys(kinds) as LeadProposalKind[]) for (const [index, label] of kinds[kind].entries()) {
          const operation = kind === "review" ? ["revise", "note"][index] : label;
          const payload = kind === "action" ? { ...archive, operation } : { task, run, operation, worker: "local", dependency: "ios", note: "Make the header smaller.",
            ...(kind === "steer" && index > 0 && { mode: ["note", "pause", "resume", "pause-and-steer"][index] }) };
          const request = kind === "task_action" || kind === "action" ? label.replace(/^task_/, "").replaceAll("_", " ") + " mac" : label;
          const words = asked ? request : "How is mac doing?";
          const route = leadRoute(store, who, kind, payload, { read, words, local: true }, T0);
          if (route.path !== "card") allowed.push([kind, label, route.path].join("/"));
          if (state !== "ordinary") expect(route.path, label).toBe("card");
        }
        const via = read ? "step" : "now";
        expect(allowed, String(read)).toEqual(state !== "ordinary" ? [] : !asked ? [
          "steer/Claude, make the header smaller/step", "steer/Pause mac/step", "steer/Carry on with mac/step",
          "review/Send mac back, the hero is too big/step", "task_action/stop/step", "task_action/retry/step",
        ] : [
          ...read ? [] : ["hold/Hold mac/now", "next/Prioritize mac/now", "reserve/Reserve mac for local/now"],
          "steer/Claude, make the header smaller/" + via, "steer/Pause mac/" + via, "steer/Carry on with mac/" + via,
          "review/Send mac back, the hero is too big/step",
          "task_action/stop/" + via, "task_action/retry/step",
          ...read ? [] : ["task_action/run_checks/now", "task_action/run_full_checks/now", "action/task_archive/now", "action/task_restore/now"],
        ]);
        for (const payload of [{ ...archive, repo: "/elsewhere" }, { ...archive, request: {} }, { ...archive, request: { task: "missing" } }])
          expect(leadRoute(store, who, "action", payload, { read, words: "Archive mac", local: true }, T0).path).toBe("card");
      }
    } finally { store.close(); }
  });
}

const casesByAction = {
  tell_agent: ["Have Claude run the unit tests", "Tell the mac builder to use the shared parser", "Fix the header on mac", "Please check the layout on mac"],
  try_again: ["Can you get mac going again?", "Try mac once more", "Please give mac another try", "Could you restart the mac task?", "Get mac moving"],
  stop: ["Stop mac please, it's going the wrong way", "Can you stop the mac one?", "Please halt mac now", "I'd like you to stop work on mac"],
  pause: ["Pause the mac one for now", "Can you pause mac?", "Put mac on pause", "Please pause work on mac for a bit"],
  resume: ["Let mac carry on", "Can you resume mac?", "Continue the mac one for me", "Please unpause mac now", "Pick mac back up"],
  send_back: ["Send mac back. The hero is too big.", "Send mac back: fix the hero", "Send back mac, fix the hero", "Can you send mac back?", "Revise mac, fix the hero", "Request changes on mac"],
};

export function requestTable() {
  for (const [tool, messages] of Object.entries(casesByAction)) {
    const outcomes = ["no", "failed", "refused", "limit"].map((outcome, i) => [messages[i]!, outcome]);
    test.each([...messages.map(words => [words, "yes"]), ...outcomes])(tool + " for %s (%s)", (words, outcome) => decide(tool, words!, outcome!));
  }
}

export async function decide(tool: string, words: string, outcome: string, task = "mac") {
  const root = mkdtempSync(join(tmpdir(), "lead-request-"));
  const b = leadBench(), { store } = b, run = b.runs[task]!;
  try {
    const calls: Call[] = [];
    if (tool === "send_back") {
      storeEvidence(store, root, run, "terminal-diff", "terminal-diff.patch", Buffer.from("diff --git a/x b/x\n"), "git diff (exit 0)", T0, { captureStatus: "ok" });
      store.handle.prepare("UPDATE run SET outcome='built', finished_at=?, head_revision=?, scope_digest=? WHERE id=?").run(T0.toISOString(), "a".repeat(40), store.getScope(task)!.digest, run);
      store.recordRunCheck(run, { status: "passed", exitCode: 0, suites: [] }, T0);
      store.handle.prepare("DELETE FROM claim WHERE lease_id=?").run("lease-" + task);
      store.setTaskState(task, "done", T0);
      calls.push(["find_tools", { query: "get_result, propose_review" }], ["get_result", { task, run }], ["propose_review", { operation: "revise", run, note: "Original feedback." }]);
    } else if (tool === "try_again") {
      store.finishRun(run, { outcome: "failed", reason: "unknown", now: T0 });
      store.handle.prepare("DELETE FROM claim WHERE lease_id=?").run("lease-" + task);
      store.setTaskState(task, "failed", T0);
      store.createIncident({ run, kind: "attempts-exhausted" }, T0);
      calls.push(["find_tools", { query: "try_stuck_again" }], ["try_stuck_again", { task }]);
    } else if (tool === "stop") calls.push(["propose_task_action", { operation: "stop", task, run }]);
    else {
      store.setRunPhase(run, "agent-running", T0);
      store.markSteerFolderOpened(run, T0);
      store.markLiveInputOpened(run, T0);
      if (tool === "resume") {
        store.handle.prepare("INSERT INTO run_pause(run,task_ref,request_id,requested_by,requested_via,requested_at,paused_at) VALUES(?,?,'pause','lead for alex','chat',?,?)").run(run, store.lookupRef(task)!.id, T0.toISOString(), T0.toISOString());
      }
      calls.push(["propose_steer", tool === "tell_agent" ? { task, note: "Original direction.", why: "Layout." } : { task, mode: tool }]);
    }
    await b.fromMac(words, calls, { instantLocal: { authority: "full", evidenceRoot: root }, evidenceRoot: root });
    const [step] = openSteps(store);
    if (step?.from !== "message") throw Error(words);
    const { look, ...original } = store.getLeadProposal(step.draft)!.payload;
    expect(look).toBe(1);
    const before = () => [b.notes(task), store.stopOf(run), store.pauseStateOf(run), store.handle.prepare("SELECT requested_by FROM run_resume WHERE run=?").get(run), store.getTask(task)?.state, store.allDiffComments(run)];
    const initial = before(), turns: unknown[] = [];
    const script = stepScript(outcome === "no" ? [] : [[tool, {}]]);
    await b.look([], { evidenceRoot: root, ...(outcome === "limit" && { runTurn: async () => ({ ok: false as const, refused: "daily-cap" as const, message: "Later." }) }),
      subscriptionRunner: async input => {
        turns.push([input.tools.map(one => one.name), JSON.parse(input.dataDocument), input.stepBudget]);
        if (outcome === "failed") throw Error("Unavailable");
        if (outcome === "refused") store.hold(store.lookupRef(task)!.id, "Waiting", null, T0);
        return script(input);
      } });
    expect(turns, words).toEqual(outcome === "limit" ? [] : [[[tool], { person: words, task: { id: task, here: false, agent: task === "mac" ? "Claude" : "Codex",
      only: task === "mac" && tool !== "send_back" && tool !== "try_again" } }, undefined]]);
    expect(openSteps(store)).toEqual([]);
    if (outcome !== "yes") {
      expect(before()).toEqual(initial);
      expect(store.getLeadProposal(step.draft)?.state, words).toBe("pending");
      expect(store.getLeadProposal(step.draft)?.payload).toEqual(original);
    } else if (tool === "try_again") expect(store.getTask(task)?.state).toBe("queued");
    else {
      expect(b.cards().map(card => card.state)).toEqual(["confirmed"]);
      if (tool === "stop") expect(store.stopOf(run)?.requestedBy).toBe("lead for alex");
      if (tool === "pause") expect(store.unsentPauses(run)).toMatchObject([{ requestedBy: "lead for alex" }]);
      if (tool === "resume") expect(store.handle.prepare("SELECT requested_by FROM run_resume WHERE run=?").all(run)).toEqual([{ requested_by: "lead for alex" }]);
      if (tool === "tell_agent") expect(b.notes(task)).toEqual([["lead for alex", words]]);
      if (tool === "send_back") expect(store.allDiffComments(run).map(one => one.note)).toEqual([words]);
    }
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
}
