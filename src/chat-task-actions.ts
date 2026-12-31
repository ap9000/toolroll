import { actorLabel, currentActor } from "./actor.js";
import { verifiedAuthor, type Store } from "./store.js";
import type { VerifiedApprover } from "./principal.js";
import { chatApproveMode, effectiveChatApproval } from "./chat-approval.js";
import { requestTaskStop, resumeTaskStop, taskControlOf, type StopRequest } from "./task-control.js";
import { authorizePlanUnderMode } from "./plan-auto.js";
import { fileAddTestsTask, requestFollowUpChecks } from "./result-follow-ups.js";
import { soloChatSeatRefusal } from "./install-mode.js";

export const CHAT_TASK_ACTIONS = {
  // Build #1604 feedback: one short consequence that still says saved work
  // remains, other tasks continue, and the pause waits for acknowledgement.
  stop: { label: "Stop task", detail: "Stops when the agent confirms. Its work is kept, and other tasks keep running." },
  resume: { label: "Resume task", detail: "Continues from its saved work, unless something else is holding it." },
  retry: { label: "Try again", detail: "Queues another attempt. Existing approvals and holds still apply." },
  plan: { label: "Plan first", detail: "Requests a plan. Building still requires approval." },
  wait_for: { label: "Add dependency", detail: "Waits for the selected task to finish." },
  stop_waiting: { label: "Remove dependency", detail: "Stops waiting for the selected task. Other requirements still apply." },
  // Follow-ups on a result (result-follow-ups.ts): the same actions as the result page.
  run_checks: { label: "Run checks", detail: "Runs the project's quick check on this result's exact commit. A pass upgrades its status; a failure stays visible." },
  run_full_checks: { label: "Run full checks", detail: "Runs the project's full check on this result's exact commit. A pass upgrades its status; a failure stays visible." },
  add_tests: { label: "Add tests", detail: "Files a small task to write tests for this change. Nothing runs until it is approved." },
} as const;
export type ChatTaskAction = keyof typeof CHAT_TASK_ACTIONS;
export function isChatTaskAction(value: unknown): value is keyof typeof CHAT_TASK_ACTIONS {
  return typeof value === "string" && Object.hasOwn(CHAT_TASK_ACTIONS, value);
}
/** Bind cards to a specific execution and its current state, not the family's moving pointer. */
export function chatTaskStamp(store: Store, who: VerifiedApprover, task: string): string | null {
  const ref = store.lookupRef(task), row = store.getTask(task);
  if (!ref?.repo || !who.repos.includes(ref.repo) || row === null) return null;
  const family = store.taskFamilyOf(task, who.repos, false);
  if (!family || family.problem || family.current.id !== task) return null;
  return JSON.stringify([task, row.state, row.updatedAt, store.getScope(task)?.digest ?? null,
    ref.plan, store.runsFor(ref.id)[0]?.id ?? null, store.blockers(task).sort()]);
}
/** Only current, eligible controls can become cards; retain the exact run the reader saw. */
export function chatTaskRun(store: Store, task: string, operation: "stop" | "resume", now: Date): number | null {
  const ref = store.lookupRef(task);
  if (ref === null) return null;
  const control = taskControlOf(store, ref.id, now);
  return (operation === "stop" && control.kind === "stop") || (operation === "resume" && control.kind === "paused") ? control.run : null;
}
export function applyChatTaskAction(store: Store, who: VerifiedApprover, payload: Record<string, unknown>, now: Date, web: boolean, controls: Pick<StopRequest, "deferSignal"> & { via?: StopRequest["via"]; evidenceRoot?: string; person?: boolean; /** The chat binding a chat road came from. */ binding?: number; /** The paired iPhone's device id (ADR 0006 Slice 3). */ deviceId?: string } = {}):
  { ok: true; taskId: string; said: string } | { ok: false; message: string } {
  // A chat app's or paired phone's act on a solo install stands only from the owner's own paired seat (read in the
  // caller's transaction); a road naming no seat refuses.
  if (controls.via !== undefined && controls.via !== "web" && controls.via !== "cli") {
    const solo = soloChatSeatRefusal(store, { provider: controls.via, binding: controls.binding, deviceId: controls.deviceId, approver: who.name });
    if (solo !== null) return { ok: false, message: solo };
  }
  const task = payload["task"], operation = payload["operation"];
  if (typeof task !== "string" || !isChatTaskAction(operation)) return { ok: false, message: "This task action is incomplete." };
  const stamp = chatTaskStamp(store, who, task);
  if (stamp === null || stamp !== payload["stamp"]) return { ok: false, message: "This task changed. Review it again before confirming." };
  const ref = store.lookupRef(task)!;
  if (operation === "stop" || operation === "resume") {
    if (store.isDemo()) return { ok: false, message: "The demo authorizes nothing." };
    const run = chatTaskRun(store, task, operation, now);
    if (run === null || run !== payload["run"]) return { ok: false, message: "This attempt changed. Review the current task before confirming." };
    // Resuming is an approval: a person's own tap or signed-in click lifts the stop; any other road only asks for it.
    if (operation === "resume") {
      if (controls.person !== true) return { ok: true, taskId: task, said: `Resume requested for ${task}. Finish it in your chat or on the task.` };
      // Resuming is an approval: a person's own off holds here as on every other one.
      const allowed = effectiveChatApproval(store, ref.repo!, who.name);
      if (!allowed.ok && controls.via !== "web") { const mode = controls.via === undefined || controls.via === "cli" || controls.via === "phone" ? allowed : chatApproveMode(store, ref.repo!, who.name, now, controls.via); if (!mode.ok) return { ok: false, message: mode.why }; }
      if (!allowed.ok && controls.via === "web") return { ok: false, message: allowed.why };
      const resumed = resumeTaskStop(store, { taskId: task, runId: run, by: verifiedAuthor(who.name), via: controls.via ?? "web" }, now);
      return resumed.ok ? { ok: true, taskId: task, said: `Stop lifted. ${resumed.gate ? "Something else still holds the next attempt." : "The next attempt may start."}` } : { ok: false, message: resumed.detail };
    }
    const { via, evidenceRoot: _root, ...rest } = controls;
    const actor = currentActor();
    const result = requestTaskStop(store, { taskId: task, runId: run, by: verifiedAuthor(actor?.lead && actor.account === who.name ? actorLabel(actor) : who.name), via: via ?? (web ? "web" : "cli"), ...rest }, now);
    return result.ok ? { ok: true, taskId: task, said: `Stop requested for ${task}, run #${run}.` }
      : { ok: false, message: result.detail };
  }
  if (operation === "retry") {
    // A paired iPhone's Retry is never a person's new act: it doesn't renew a fast start's window (Codex final #1; the
    // phone's own task.requeue route keeps the same rule).
    const result = store.requeueTask(task, who.name, now, undefined, undefined, { renewsFastStart: controls.via !== "phone" });
    return result.ok ? { ok: true, taskId: task, said: "Task queued again." } : { ok: false, message:
      result.reason === "claimed" ? "This task is already running." : result.reason === "not-stalled" ? "This task does not need another attempt." : "That task is no longer available." };
  }
  if (operation === "run_checks" || operation === "run_full_checks" || operation === "add_tests") {
    const result = store.runsFor(ref.id).find(one => one.role === "builder" && one.finishedAt !== null && one.headRevision !== null) ?? null;
    if (result === null) return { ok: false, message: "This task has no finished result yet." };
    if (operation === "add_tests") {
      const filed = fileAddTestsTask(store, controls.evidenceRoot ?? null, { runId: result.id, actor: who.name, filedVia: web ? "console" : "cli", admittedRepos: who.repos }, now);
      return filed.ok ? { ok: true, taskId: filed.id, said: filed.existing ? `Tests are already filed as ${filed.id}.` : `Filed ${filed.id} to add tests. Review and approve it to start.` }
        : { ok: false, message: filed.message };
    }
    const asked = requestFollowUpChecks(store, { runId: result.id, level: operation === "run_full_checks" ? "full" : "quick", actor: who.name }, now);
    return asked.ok ? { ok: true, taskId: task, said: `${asked.level === "full" ? "Full" : "Quick"} checks ${asked.existing ? "are already" : "are"} queued on this result's commit.` }
      : { ok: false, message: asked.message };
  }
  if (operation === "plan") {
    const result = store.requestPlan(ref.id, now);
    if (!result.ok) return { ok: false, message: `Could not request a plan: ${result.reason}.` };
    if (web) authorizePlanUnderMode(store, task, who.name, now);
    return { ok: true, taskId: task, said: "Plan requested. Building still requires approval." };
  }
  if (!mayChangeDependency(store, who.name, operation)) return { ok: false, message: operatorRequired };
  const other = payload["dependency"];
  const otherRef = typeof other === "string" ? store.lookupRef(other) : null;
  if (!otherRef?.repo || !who.repos.includes(otherRef.repo)) return { ok: false, message: "That dependency is not in your projects." };
  const result = operation === "wait_for" ? store.addEdge(task, other as string) : store.removeEdge(task, other as string);
  return result.ok ? { ok: true, taskId: task, said: operation === "wait_for" ? "Dependency added." : "Dependency removed." }
    : { ok: false, message: "The dependency could not be changed. Review the current task." };
}

export const operatorRequired = "Only an instance operator can remove a dependency.";

export function mayChangeDependency(store: Store, by: string, operation: unknown) {
  return (operation !== "stop_waiting" && operation !== "unlink" && operation !== "replace") || store.isInstanceOperator(by);
}

export function visibleProposal(store: Store, by: string, proposal: { state: string; kind: string; payload: Record<string, unknown> }) {
  return proposal.state !== "pending" || (proposal.kind !== "task_action" && proposal.kind !== "repair")
    || mayChangeDependency(store, by, proposal.payload["operation"]);
}
