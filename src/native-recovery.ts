import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { agentChoicesFor, builderResolvesTask } from "./agentconfig.js";
import { projectName } from "./project.js";
import { checkoutReservationPath } from "./checkout-resources.js";
import type { StepCards } from "./contracts/engine-api.js";
import { scopeApprovedForDispatch, taskReadinessBlocker } from "./dispatch.js";
import { EngineError } from "./engine-error.js";
import { ownedProcessCount, runOwnerTag } from "./exec.js";
import { isEngineOwnedHost } from "./host-custody.js";
import { planSourceOf } from "./local-owner-acts.js";
import { authPauseOf, authWaitOf, liftAuthPause, providerName, signInReason } from "./provider-auth.js";
import { runHostPointerPath } from "./run-host.js";
import { approvalOf } from "./scope.js";
import { refArchived, type Run, type Store } from "./store.js";
import { settleVanished } from "./vanished-retry.js";
import { approverStandsNow } from "./tidy.js";
import { MARKER } from "./worktree.js";

type Offer = NonNullable<StepCards["recovery"]>;
export const changedRequest = "This request changed. Refresh the task and try again.";

function absent(path: string) {
  try { lstatSync(path); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
}

// An expired lease alone proves nothing. Leave hosted, started or witnessed attempts to worker recovery.
function abandoned(store: Store, run: Run) {
  const file = store.databaseFile();
  if (run.parentRun !== null || run.outcome !== null || run.finishedAt !== null || run.providerStartedAt !== null ||
      !["builder", "scout"].includes(run.role) || store.stopOf(run.id) || isEngineOwnedHost(store, run.id) ||
      ownedProcessCount(runOwnerTag(store, run.id)) || (file && !absent(runHostPointerPath(dirname(file), run.id)))) return false;
  const db = store.handle;
  if (db.prepare("SELECT 1 FROM claim WHERE task_ref=? AND released_at IS NULL LIMIT 1").get(run.taskRef) ||
      db.prepare(`SELECT 1 FROM run r WHERE r.task_ref=? AND r.id<>? AND (r.outcome IS NULL OR r.worktree IS NOT NULL
        OR r.provider_started_at IS NOT NULL OR EXISTS (SELECT 1 FROM run_process WHERE run=r.id)) LIMIT 1`).get(run.taskRef, run.id) ||
      db.prepare("SELECT 1 FROM run_process WHERE run=? LIMIT 1").get(run.id) ||
      db.prepare("SELECT 1 FROM run WHERE task_ref=? AND parent_run=? LIMIT 1").get(run.taskRef, run.id)) return false;
  return !run.worktree || (!store.getWorktree(run.worktree) && absent(checkoutReservationPath(run.worktree)) && absent(join(run.worktree, MARKER)));
}

export function recoveryOffer(store: Store, task: string, by: string, now: Date, kind: string,
  canSee: (repo: string | null) => boolean): Offer | undefined {
  const ref = store.lookupRef(task), current = store.getTask(task);
  if (!ref?.repo || !current || !canSee(ref.repo) || approverStandsNow(store, by, ref.repo) ||
      refArchived(store, ref.id) || store.hasLiveClaim(ref.id, now)) return;
  const family = store.taskFamilyOf(task, [ref.repo], false);
  if (!family || family.problem || family.current.id !== task) return;
  const scope = store.getScope(task);
  const last = store.handle.prepare("SELECT id FROM run WHERE task_ref=? ORDER BY id DESC LIMIT 1").get(ref.id);
  const run = last ? store.getRun(Number(last["id"])) : null;
  const bind = (offer: Offer, terms?: unknown): Offer => ({ ...offer, digest: createHash("sha256")
    .update(JSON.stringify([by, store.accountOf(by)?.generation, ref.id, ref.repo, current, ref.plan, scope?.digest,
      scope?.approvedAt, run?.id, offer, terms])).digest("hex") });
  if (kind === "retry" && current.state === "running" && run && scope && approvalOf(scope).approved &&
      run.scopeDigest === scope.digest && scopeApprovedForDispatch(store, ref.id, now) && abandoned(store, run)) {
    return bind({ kind, task, run: run.id, summary: `Build #${run.id} stopped before the agent started. Retry under the approved plan.` });
  }
  if (run && !run.outcome) return;
  if (kind === "recheck" && current.state === "done") {
    const result = store.handle.prepare("SELECT id FROM run WHERE task_ref=? AND role IN ('builder','scout') AND finished_at IS NOT NULL ORDER BY id DESC LIMIT 1").get(ref.id);
    const build = result ? store.getRun(Number(result["id"])) : null;
    if (build?.finishedAt && build.taskRef === ref.id) return bind({ kind, task, run: build.id,
      summary: `Toolroll couldn’t verify that build #${build.id} stopped. Close anything using its folder and check again.` }, build.headRevision);
  }
  if (current.state !== "queued") return;
  const wait = taskReadinessBlocker(store, ref.id, now);
  if (kind === "unlink" && store.isInstanceOperator(by) && wait?.code === "dependency" && ["failed", "cancelled"].includes(wait.blockerState)) {
    const other = store.lookupRef(wait.blockerId);
    if (!other?.repo || !canSee(other.repo) || approverStandsNow(store, by, other.repo)) return;
    const blocker = store.getTask(wait.blockerId);
    if (!blocker) return;
    return bind({ kind, task, target: blocker.id, summary: `“${blocker.title}” (${blocker.id}) ${blocker.state === "failed" ? "failed" : "was cancelled"}. This task can start without ${wait.untilLanded ? "its changes landing" : "it finishing"}.` },
      [other.id, other.repo, blocker, wait.untilLanded]);
  }
  if (wait) return;
  if (kind === "route" && scope?.profileState === "unresolved" && !approvalOf(scope).approved) {
    const choices = agentChoicesFor(store, ref.repo, null).build.filter(one => one.selectable && builderResolvesTask(store, ref, scope, one, by, now))
      .map(one => ({ id: one.provider + "|" + one.model, label: providerName(one.provider) + " · " + one.model }));
    return bind({ kind, task, source: scope.digest, choices, summary: choices.length
      ? "Choose a builder for this task. You’ll review the plan before it starts."
      : "Check the planner, builder and reviewer in Agents, then choose a builder." });
  }
  if (kind === "initial" && !run && !scope && ref.plan === null && !store.coordinatorProvenanceOf(task)) {
    const source = planSourceOf(store, task);
    if (source) return bind({ kind, task, source, summary: "Ask for a plan to review before work starts." });
  }
  if (kind === "resume" && store.isInstanceOperator(by)) {
    const provider = ref.plan === "requested" ? ref.planProvider : scope?.approvedProfile?.provider ?? scope?.profile?.provider;
    const pause = authWaitOf(store, ref.id) ?? (provider ? authPauseOf(store, provider) : null);
    if (pause) return bind({ kind, task, target: pause.provider,
      summary: `${signInReason(pause)}. Once it’s ready, resume all waiting ${providerName(pause.provider)} tasks across all projects.` }, [pause.id, pause.authMode, pause.openedAt]);
  }
}

export function applyRecovery(store: Store, task: string, by: string, now: Date, kind: string, digest: string,
  canSee: (repo: string | null) => boolean, target?: string) {
  return store.transact(() => {
    const offer = recoveryOffer(store, task, by, now, kind, canSee);
    if (!offer || offer.digest !== digest ||
        (offer.choices ? !offer.choices.some(choice => choice.id === target) : offer.target !== target)) return null;
    let problem: string | undefined;
    switch (offer.kind) {
      case "retry": {
        store.finishRun(offer.run!, { outcome: "failed", reason: "interrupted", now });
        const result = settleVanished(store, store.lookupRef(task)!.id, now);
        if (result === "none") throw new EngineError("stale_task", changedRequest);
        if (result === "waiting") problem = "Toolroll will retry once it confirms the build stopped.";
        if (result === "stopped") problem = "The retry limit was reached. Review the task before trying again.";
        store.bumpWake();
        break;
      }
      case "unlink":
        if (!store.removeEdge(task, offer.target!).ok) return null;
        break;
      case "resume":
        if (!liftAuthPause(store, offer.target!, "person", by, now)) return null;
        break;
      case "recheck": break;
      case "route": {
        const ref = store.lookupRef(task)!;
        const choice = agentChoicesFor(store, ref.repo, null).build.find(one => one.selectable && one.provider + "|" + one.model === target);
        if (!choice) return null;
        const edited = store.editTaskRoute(ref.id, {
          by, configured: true, expectDigest: offer.source!,
          override: { phase: "build", provider: choice.provider, model: choice.model },
          authenticate: () => approverStandsNow(store, by, ref.repo) ? { ok: false, reason: changedRequest } : { ok: true },
        }, now);
        if (!edited.ok) return null;
        if (!edited.scope || edited.scope.profileState === "unresolved") throw new EngineError("stale_task", changedRequest);
        store.recordScopeAuthor(task, edited.scope.digest, by, now);
        break;
      }
      case "initial":
        if (!store.requestPlan(store.lookupRef(task)!.id, now).ok) return null;
        break;
      case "archive": case "finding": case "place": case "plan": case "reply": case "scope": case "unhold":
        return null;
    }
    store.recordAction({ at: now.toISOString(), actor: by, repo: store.lookupRef(task)!.repo, taskId: task,
      runId: offer.run ?? null, action: "task recovery", outcome: kind, source: "request", detail: JSON.stringify({ digest, target }) });
    return { ...offer, problem };
  });
}

type ProjectAccess = { managedRepos: () => string[]; visible: (repo: string | null) => boolean };

function placementChoices(store: Store, by: string, access: ProjectAccess) {
  const paths = [...new Set(access.managedRepos())].filter(path => access.visible(path) && store.accountCanAccess(by, path))
    .filter(path => { try { return realpathSync(path) === path; } catch { return false; } }).slice(0, 200);
  const names = paths.map(projectName);
  const projects = paths.map((path, i) => ({ path, id: createHash("sha256").update(path).digest("hex"),
    label: names.indexOf(names[i]!) === names.lastIndexOf(names[i]!) ? names[i]! : names[i]! + " · " + projectName(dirname(path)) }));
  return projects.filter(one => projects.filter(other => one.label === other.label).length === 1);
}

export function placementOffer(store: Store, task: string, by: string, now: Date, access: ProjectAccess) {
  const ref = store.lookupRef(task), current = store.getTask(task);
  if (!ref || ref.repo !== null || refArchived(store, ref.id) || current?.state !== "queued" || !store.isInstanceOperator(by) || !access.visible(null) ||
      ref.plan !== null || store.getScope(task) || store.coordinatorProvenanceOf(task) || store.hasLiveClaim(ref.id, now) ||
      store.handle.prepare("SELECT 1 FROM run WHERE task_ref=? LIMIT 1").get(ref.id) || taskReadinessBlocker(store, ref.id, now)) return;
  const family = store.taskFamilyOf(task, null, true);
  if (!family || family.problem || family.versions.length !== 1) return;
  const projects = placementChoices(store, by, access);
  const choices = projects.map(({ id, label }) => ({ id, label }));
  const digest = createHash("sha256").update(JSON.stringify(["place", by, store.accountOf(by)?.generation, ref.id, current, choices])).digest("hex");
  const offer: Offer = { kind: "place", task, digest, choices, summary: choices.length
    ? "People with access to the project will see this task. You’ll still need to request a plan."
    : "Add a project before assigning this task." };
  return { offer, projects };
}

export function placeUnassigned(store: Store, task: string, by: string, now: Date, access: ProjectAccess,
  digest: string, target: string, authorize?: (repo: string) => void) {
  return store.transact(() => {
    const read = placementOffer(store, task, by, now, access);
    const repo = read?.projects.find(choice => choice.id === target)?.path;
    if (!repo || read?.offer.digest !== digest) return false;
    authorize?.(repo);
    if (store.placeTask(store.lookupRef(task)!.id, repo, {}, now) !== true) return false;
    store.recordAction({ at: now.toISOString(), actor: by, repo, taskId: task, runId: null, action: "task placed",
      outcome: "placed", source: "request", detail: digest });
    store.bumpWake();
    return true;
  });
}
