import { assignmentOf, personCompletionRefusal } from "../assignment.js";
import { listActiveAccountPasskeys } from "../companion/store.js";
import type { PairedDevicePrincipal } from "../companion/daemon.js";
import type { CommandDescription } from "../contracts/commands.js";
import type { CommandTarget } from "../contracts/command-catalog.js";
import { deviceActors, type DeviceRuntime } from "../engine-service.js";
import { recoveryKey } from "../plan-approval.js";
import { planStoppedFor } from "../engine-reads.js";
import { localChecksRefusal } from "../local-checks.js";
import { landingOf, publishesThroughPullRequests } from "../local-landing.js";
import { planSourceOf, retryPinsOf } from "../local-owner-acts.js";
import { presenceSeedOf } from "../multiplayer-presence.js";
import { previewMoveToRoadmap } from "../move-to-roadmap.js";
import { releaseApprovalCard, releaseSheetHref, releaseTaskOf } from "../release-approval.js";
import { autoPublishHeld } from "../release-auto.js";
import { followUpsFor } from "../result-projection.js";
import { approvalOf, localWorkEligible } from "../scope.js";
import { evaluateRoutePolicy, holdsRole, routePrincipalOf } from "../server/route-policy.js";
import { ROUTES, type RouteDeclaration } from "../server/route-table.js";
import type { ServerRuntime } from "../server/runtime.js";
import type { Who } from "../server/session.js";
import { steerCapabilityOf } from "../steer-capabilities.js";
import { taskOptions } from "../server/task-view-data.js";
import { taskControlOf, type TaskControlView } from "../task-control.js";
import { taskLinkOf } from "../task-link.js";
import type { WorkIndexItem } from "../work-index.js";
import { CORE_COMMANDS, type CommandId, type Transport } from "./core.js";

const routes = new Map(ROUTES.map(route => [route.id, route]));
type Access = Pick<ServerRuntime, "store" | "visible" | "restricted" | "unscopedMode" | "localRouteAllowed">;

/** Only resolved resources enter here. The collection request has already proved its open project. */
export function admission(runtime: Access, who: Who, project: string | null, transport: Exclude<Transport, "ios">) {
  const principal = routePrincipalOf(who);
  const operator = runtime.store.isInstanceOperator(who.name);
  const limited = runtime.restricted();
  const demo = runtime.store.isDemo();
  const local = who.via === "cookie" && who.authority !== "full";
  const admitted = (row: RouteDeclaration, scope = row.scope) => {
    if (row.retired || (local && !runtime.localRouteAllowed(who, row))) return false;
    if (who.via === "cookie" && row.needsProject && !runtime.unscopedMode && project === null) return false;
    if (!holdsRole(row, who, () => operator)) return false;
    return evaluateRoutePolicy(row, principal, () => !limited || row.proof === "adapter" ||
      row.limited === "self" || row.limited === "unscoped" ||
      ((row.limited === "collection" || row.limited === "resource") && project !== null && runtime.visible(project)), scope).ok;
  };
  const commands = new Map<CommandId, CommandDescription>();
  for (const { id, adapters, minimum, owner, description } of CORE_COMMANDS) {
    const via = adapters[transport];
    if (via === "not-offered" || via === "socket") continue;
    if (typeof via === "object" && via.kind === "cli" && !runtime.store.databaseFile()) continue;
    const actual = typeof via === "object" && "minimum" in via ? via.minimum : minimum;
    const fallback = via === "open-in-browser";
    if (fallback) {
      if (minimum.kind === "route" && (minimum.scope === "act" || minimum.scope === "step-up") && principal.capability !== "act") continue;
      if (minimum.kind === "route" && minimum.role === "approver" && who.role !== "approver") continue;
      if (limited && minimum.kind === "route" && minimum.limited === "deny") continue;
      if (minimum.kind === "route" && minimum.role === "operator" && !operator) continue;
    } else if (actual.kind === "route") {
      const route = typeof via === "object" && "route" in via ? via.route :
        typeof via === "object" && via.kind === "cli" ? "edge.cli" : owner;
      if (!admitted(routes.get(route)!, actual.scope)) continue;
      if (actual.scope === "act" && !actual.viewer && who.role !== "approver") continue;
      if (demo && actual.scope !== "read" && !actual.viewer) continue;
    } else if (actual.scope === "act" && (who.role !== "approver" || principal.capability !== "act")) continue;
    if (local && id === "task.resume" && !runtime.store.accountOf(who.name)?.passwordSet) continue;
    commands.set(id, { ...description, minimum: actual, transports: [transport],
      availability: { state: fallback ? "open-in-browser" : "available" }, next: fallback ? "open" : description.next });
  }
  const teammates = commands.has("task.assign") && who.role === "approver" && !demo
    ? presenceSeedOf(runtime.store, who.name, null)?.accounts.filter(name => name !== who.name) ?? [] : [];
  return { commands, admitted, local, teammates };
}

type Offer = (id: CommandId, href: string, detail?: string) => void;

/** A task page and the phone both address the current attempt, even when a child is still running. */
function controls(store: ServerRuntime["store"], control: TaskControlView, now: Date, page: string, offer: Offer) {
  const href = page + "#task-control";
  if (control.kind === "paused") offer("task.resume", href, `Run #${control.run} · Confirm with your password`);
  if (control.kind !== "stop" && control.kind !== "stopping") return;
  const capability = steerCapabilityOf(store, control.run, now);
  const detail = `Run #${control.run}`;
  if (control.kind === "stop" && capability?.stop?.run === control.run) offer("task.stop", href, detail);
  if (control.kind === "stop" && capability?.pause && !store.livePauseOf(control.run)) offer("task.pause", href, detail);
  if (capability?.send) offer("task.steer", page + "#steering", detail);
}

/** The phone's read and write gates, without adding an RPC or accepting a device identity over HTTP. */
export function pairedControls(runtime: DeviceRuntime, phone: PairedDevicePrincipal, task: string, now: Date): CommandDescription[] {
  const gate = deviceActors(runtime, { sameWorkspace: true });
  if (!gate.stands(phone) || runtime.store.isDemo() || runtime.store.accountOf(phone.accountName)?.role !== "approver") return [];
  const actor = gate.approver(phone, "Only approvers can change a task.");
  const ref = runtime.store.lookupRef(task);
  if (!ref || !gate.canSee(phone, ref.repo) || ref.repo === null || !actor.repos.includes(ref.repo)) return [];
  const ids = new Set<CommandId>();
  controls(runtime.store, taskControlOf(runtime.store, ref.id, now), now, "", id => ids.add(id));
  if (!gate.stands(phone)) return [];
  return CORE_COMMANDS.flatMap(({ id, adapters, description }): CommandDescription[] => {
    const via = adapters.ios;
    if (!ids.has(id) || typeof via !== "object" || via.kind !== "rpc") return [];
    return [{ ...description, transports: ["ios"], minimum: via.minimum, availability: { state: "available" } }];
  });
}

export function taskTargets(runtime: ServerRuntime, who: Who, row: WorkIndexItem, now: Date, access: ReturnType<typeof admission>) {
  const { store, evidenceRoot } = runtime;
  const { activeTaskId: task, rootId, repo } = row;
  const { commands, local } = access;
  const targets: CommandTarget[] = [];
  const offer: Offer = (id, href, detail) => {
    if (commands.has(id)) targets.push({ id, href, ...(detail ? { detail } : {}) });
  };
  const ref = store.lookupRef(task);
  if (!ref || ref.repo !== repo || row.familyProblem || row.archived || row.movedToRoadmap) return targets;
  const page = taskLinkOf({ task });
  if (repo && access.teammates.some(name => store.accountCanAccess(name, repo))) {
    offer("task.assign", page + "#handoff-" + encodeURIComponent(task));
  }
  const run = row.resultRunId === null ? null : store.getRun(row.resultRunId);
  if (run && run.taskRef === ref.id && runtime.runVisible(run)) {
    const result = taskLinkOf({ task, run: run.id });
    const detail = `Run #${run.id}`;
    if (run.costUsd != null) offer("task.cost", result, detail);
    const artifacts = store.artifactsFor(run.id);
    if (artifacts.some(one => one.kind === "terminal-diff")) offer("task.diff", taskLinkOf({ task, run: run.id, section: "changes" }), detail);
    if (artifacts.some(one => one.kind === "check-log")) offer("task.log", taskLinkOf({ task, run: run.id, section: "checks" }), detail);
    if (row.assignmentState === "ready-to-check" && who.role === "approver") {
      const current = assignmentOf(store, task, now, runtime.workAccess(), evidenceRoot);
      if (current?.state === "ready-to-check" && current.receipt?.taskId === task && current.receipt.runId === run.id) {
        if (!personCompletionRefusal(store, task, run.id, who.name, evidenceRoot, local ? { rootId } : null)) offer("task.complete", result, detail);
        offer("task.send-back", result, detail);
      }
    }
    if (commands.has("task.run-checks") && (!local || !localChecksRefusal(store, who.name, task))) {
      const checks = followUpsFor(store, evidenceRoot, run, now);
      if (checks && !checks.checks.some(check => check.state === "waiting" || check.state === "running")) {
        if (checks.quick) offer("task.run-checks", result, detail);
        if (checks.full) offer("task.run-full-checks", result, detail);
      }
    }
  }
  if (row.assignmentState === "complete" && repo && !publishesThroughPullRequests(store, repo) &&
      !row.completion?.landed && (landingOf(store, rootId)?.undone ?? true)) offer("task.land", page + "#land");
  if (releaseTaskOf(store, task)) {
    const card = releaseApprovalCard(store, task, { evidenceRoot, now });
    if (card.ok) {
      const href = releaseSheetHref(task);
      offer("release.review", href);
      const approval = commands.get("release.approve");
      if (approval && !local && card.card.approved === null && card.card.refusal === null) {
        const identity = store.workspaceIdentity();
        if (who.via === "cookie" && !listActiveAccountPasskeys(store.handle, identity.id, who.name, identity.recoveryGeneration).length) {
          approval.availability = { state: "unavailable", reason: "Set up a passkey to approve releases." };
        }
        offer("release.approve", href);
      }
      if (autoPublishHeld(store, task) !== null) offer("release.continue", href);
    }
    return targets;
  }
  if (row.state === "cancelled" || who.role !== "approver" || store.isDemo()) return targets;
  if (row.state === "failed" && retryPinsOf(store, task) && (!local || localWorkEligible(store, who.name, task, { act: "retry" }).ok)) offer("task.retry", page);
  if (row.state === "done") return targets;
  const control = taskControlOf(store, ref.id, now);
  controls(store, control, now, page, offer);
  const held = store.activeHolds(ref.id, now).some(one => one.ownerKind === "operator");
  const scope = store.getScope(task);
  const approved = approvalOf(scope).approved;
  const options = page + "#task-diagnostics";
  if (held) offer("task.unhold", options);
  else if (commands.has("task.hold") && taskOptions({
    state: row.state, control, plan: ref.plan, approved,
    claimed: store.hasLiveClaim(ref.id, now), coordinated: store.coordinatorProvenanceOf(task) !== null,
    canPost: who.via === "cookie" ? who.session.csrf !== "" : commands.get("task.hold")?.availability.state === "available",
  }).showHold) offer("task.hold", options);
  offer("task.cancel", page + "#cancel-task");
  if (!approved && row.state === "queued" && !store.currentLiveLease(ref.id, now)) {
    if ((ref.plan === null || planStoppedFor(store, task) || recoveryKey(store, evidenceRoot, task)) && planSourceOf(store, task) &&
        (!local || (ref.planProvider === null && ref.planModel === null && localWorkEligible(store, who.name, task, { act: "plan" }).ok))) offer("task.plan", page + "#scope");
    if (scope && ref.plan !== "requested" && commands.has("task.approve")) {
      const view = runtime.taskViewData(task, who, null, { mintNonce: false, approvalOnly: true });
      if (view?.reviewable && view.approvalDigest && (!local || view.approvalLocal?.eligible)) {
        offer("task.approve", taskLinkOf({ task, decide: true }), local ? "Confirm on this computer" : view.approvalFresh ? "Password remembered" : "Confirm with your password");
      }
    }
  }
  if (commands.has("task.move-to-roadmap") && row.state !== "running") {
    const move = previewMoveToRoadmap(store, now, { taskIds: [rootId], access: runtime.workAccess() });
    if (move.ok && move.preview.eligible.length) offer("task.move-to-roadmap", page);
  }
  return targets;
}
