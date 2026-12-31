import { isDeepStrictEqual } from "node:util";
import { resolvedSetup, type WorkflowDraft } from "./contracts/workflow-draft.js";
import { flowDigest, readFlowDefinition } from "./flows.js";
import type { FlowCardRow, Store } from "./store.js";
import { changeJobChat } from "./task-setup.js";
import { Crew } from "./crew/board.js";
import { saveCrewPick, type CrewPick } from "./crew/pick.js";
import { joinWorkflowCrew } from "./crew/workflow.js";
import { usesChat } from "./workflow-card-data.js";

const key = (card: number) => "workflow-suggestion:" + card;
export function replaceSuggestion(store: Store, actor: string, card: number, replacement: number | null, now: Date) {
  const active = store.getFlowCard(card);
  if (active?.state !== "active" || active.createdBy !== actor) {
    if (replacement) store.casLeadProposal(replacement, "pending", "expired", null, null, now);
    return;
  }
  const prior = Number(store.installationFact(key(card)));
  if (prior && prior !== replacement) store.casLeadProposal(prior, "pending", "expired", actor, { replacement }, now);
  if (replacement) store.handle.prepare("INSERT OR REPLACE INTO installation_fact(key,value,created_at) VALUES(?,?,?)")
    .run(key(card), String(replacement), now.toISOString());
  else store.handle.prepare("DELETE FROM installation_fact WHERE key=?").run(key(card));
}

export function chatSetting(store: Store, actor: string, id: number, enabled: boolean) {
  const card = store.getFlowCard(id), flow = card && store.getFlow(card.flow);
  const read = flow && readFlowDefinition(JSON.parse(flow.definitionJson), { stored: true });
  if (!flow || flow.owner !== actor || card?.createdBy !== actor || flow.state !== "active" || card.state !== "active"
    || !store.accountCanAccess(actor, flow.repo) || !read?.ok || !read.value.dynamic || flowDigest(read.value) !== card.outputs["__approved"])
    throw Error("Choose one of your running workflows.");
  const draft = read.value.dynamic;
  const from = card.outputs["__chat"] === undefined ? usesChat(draft) : card.outputs["__chat"] === "on";
  if (from === enabled) throw Error("The chat setting changed. Check the workflow.");
  const revision = Number(card.outputs["__chatRevision"] ?? 0);
  const button = enabled ? "Turn on" : "Turn off";
  const detail = enabled ? "Agents on this job can share results and read up to five recent messages on steps without chat settings."
    : "Stop sharing messages for this job and continue without waiting for replies.";
  return { card, flow, draft, definition: { ...read.value, dynamic: draft }, revision, button, detail, enabled };
}

export function checkChatChange(store: Store, actor: string, repo: string, request: { card: number; enabled: boolean; revision: number }, draft?: WorkflowDraft) {
  const setting = chatSetting(store, actor, request.card, request.enabled);
  if (setting.flow.repo !== repo || request.revision !== setting.revision || draft && !isDeepStrictEqual(setting.draft, draft))
    throw Error("The workflow changed. Review it again.");
  return setting;
}

export function applyChatChange(store: Store, actor: string, repo: string, request: { card: number; enabled: boolean; revision: number }, now: Date) {
  const { card, enabled, revision, draft } = checkChatChange(store, actor, repo, request);
  changeJobChat(store, { actor, repo, card: card.id, now, enabled });
  const board = store.handle.prepare("SELECT id FROM crew_board WHERE card=?").get(card.id);
  if (board) saveCrewPick(store, repo, Number(board["id"]), { by: "person", on: enabled }, now);
  saveChatChange(store, actor, repo, card, draft, enabled ? "on" : "off", now);
  return { said: enabled ? "Crew chat is on." : "Crew chat is off.", revision: revision + 1 };
}

/** The switch in the crew itself. A run keeps one setting, so its steps follow the crew. Turning chat back on restores
 * what was approved for each step and never adds chat to a step that had none. */
export function switchCrew(store: Store, board: number, actor: string, enabled: boolean, now: Date, pick: CrewPick = { by: "person", on: enabled }) {
  store.transact(() => {
    const crew = new Crew(store), row = crew.access(board, { kind: "person", name: actor });
    if (!row) throw Error("This job is unavailable.");
    crew.configure(board, enabled, now);
    saveCrewPick(store, String(row["repo"]), board, pick, now);
    const card = row["card"] === null ? null : store.getFlowCard(Number(row["card"])), flow = card && store.getFlow(card.flow);
    const read = flow && readFlowDefinition(JSON.parse(flow.definitionJson), { stored: true }), draft = read?.ok ? read.value.dynamic : undefined;
    if (!card || !flow || !draft || card.state !== "active" || (card.outputs["__chat"] === undefined ? usesChat(draft) : card.outputs["__chat"] === "on") === enabled) return;
    saveChatChange(store, actor, flow.repo, card, draft, !enabled ? "off" : usesChat(draft) ? null : "on", now, pick.by);
  });
}

/** `chat`: on also for steps without chat settings, off, or null for what was approved for each step. */
function saveChatChange(store: Store, actor: string, repo: string, card: FlowCardRow, draft: WorkflowDraft, chat: "on" | "off" | null, now: Date, by: CrewPick["by"] = "person") {
  const enabled = chat !== "off", outputs = { ...card.outputs };
  if (chat === null) delete outputs["__chat"];
  else outputs["__chat"] = chat;
  outputs["__chatRevision"] = String(Number(outputs["__chatRevision"] ?? 0) + 1);
  // The setup says what the person chose, so the Lead's own change leaves it alone.
  if (by === "person") {
    const previous = resolvedSetup.parse(JSON.parse(outputs["__setup"] ?? '{"planning":"auto","communication":"auto"}'));
    delete previous.communicationBy;
    outputs["__setup"] = JSON.stringify({ ...previous, communication: enabled ? "crew" : "isolated" });
  }
  const parked = !enabled && card.waiting?.startsWith("Waiting for a crew reply.");
  if (!enabled) delete outputs["__reply"];
  if (parked) store.handle.prepare("UPDATE flow_step_run SET decision_json=json_remove(decision_json,'$.reply'),next_at=NULL WHERE card=? AND entry=? AND state='waiting'")
    .run(card.id, card.entry);
  store.updateFlowCard(card.id, { outputs, ...(parked && { waiting: null }) }, now);
  replaceSuggestion(store, actor, card.id, null, now);
  store.recordAction({ at: now.toISOString(), actor, repo, taskId: null, runId: null, source: "request",
    action: "workflow chat", outcome: enabled ? "on" : "off", detail: String(card.id) });
  // What the step filed while chat was off joins now, by the rule a new task joins by.
  const step = draft.steps.find(s => s.id === card.stage), own = step && "crew" in step ? step.crew : undefined;
  if (enabled && (own ? own.read && own.post : chat === "on")) joinWorkflowCrew(store, card.id,
    store.handle.prepare("SELECT s.task_id FROM flow_step_task s JOIN task t ON t.id=s.task_id WHERE s.card=? AND s.entry=? AND t.state NOT IN ('done','failed','cancelled') ORDER BY s.task_id LIMIT 33")
      .all(card.id, card.entry).map(row => String(row["task_id"])), now);
}
