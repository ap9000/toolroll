/**
 * One step to approve a new route (docs/plans/plain-toolroll.md P2.5). There are no route classes: an approval stays
 * bound to its exact route, and dispatch runs on no other bytes. When the route a task would dispatch on differs from the
 * sealed one, Toolroll files the same words again on today's route (nothing is sealed) and keeps one "what changed" line,
 * bound to that route's digest, for the one Approve. A legacy row with no route gets the same.
 *
 * approve() reads routeChangeProblem: a line that doesn't describe the route being approved refuses "changed".
 */
import { providerName } from "./provider-auth.js";
import { isProtectedWork } from "./approval-policy.js";
import { exactPinOf, INSTALLATION_SCOPE, resolveRouteCandidates, taskAgentChoicesOf } from "./agentconfig.js";
import type { Phase } from "./provider.js";
import { legOf, recommendRoute, routeDigestOf, routeFromJson, routeProblems, type PhaseRoute, type RouteEvidenceKind } from "./phase-routing.js";
import { liveEarnedRules } from "./route-store.js";
import { deployGateScope, releaseCheckScope, type Scope } from "./scope.js";
import { BUILT_IN, type Store } from "./store.js";
import { FAST_PROJECT_NETWORK_DEFAULT, isOldDefaultProjectNetwork, PROJECT_NETWORK_DEFAULT, projectNetworkFromValue, repositoryEcosystems, resolveNetwork, type NetworkProfile } from "./egress.js";
import { ownerMode } from "./owner-mode.js";
import type { Slot } from "./model-choices.js";

const ROLE: Readonly<Record<"plan" | "build" | "repair" | "review", string>> = { plan: "planner", build: "builder", repair: "repair agent", review: "reviewer" };
type Pair = { provider: string; model: string | null; effort?: string | undefined };
const sameChoice = (a: Pair, b: Pair) => a.provider === b.provider && a.model === b.model && a.effort === b.effort;
const named = (one: Pair): string => `${providerName(one.provider)} ${one.model ?? "(its default model)"}${one.effort === undefined ? "" : ` (${one.effort} effort)`}`;
const billing = (mode: string | null | undefined): string | null => mode === "api-key" ? "API key" : mode === "subscription" ? "subscription" : null;

/** What changed in what builds may reach, sealed against proposed: one clause each, in plain words. */
export function networkChangeWords(was: NetworkProfile | null | undefined, now: NetworkProfile | null | undefined): string[] {
  if (was == null || now == null) return [];
  const out: string[] = [];
  if (was.mode !== now.mode) out.push(now.mode === "open" ? "builds may now reach any host" : "builds now reach only their allowed hosts");
  else if (now.mode === "allowlist") {
    const added = now.hosts.filter(one => !was.hosts.includes(one)), gone = was.hosts.filter(one => !now.hosts.includes(one));
    if (added.length > 0) out.push(`builds may now also reach ${added.join(", ")}`);
    if (gone.length > 0) out.push(`builds no longer reach ${gone.join(", ")}`);
  }
  if (was.loopback !== now.loopback) out.push(now.loopback === "any" ? "builds may now reach this Mac's local services" : "builds no longer reach this Mac's local services");
  return out;
}

const sentence = (clauses: readonly string[]): string => clauses.length === 0 ? "" : `${clauses[0]!.charAt(0).toUpperCase()}${clauses.join("; ").slice(1)}`;

/** The sentence for what changed between the seal and the proposal. */
export function routeChangeWords(sealed: { route: PhaseRoute | null; profile: Scope["approvedProfile"] | null | undefined; authMode?: string | null }, next: { route: PhaseRoute; authMode?: string | null }, network: readonly string[] = []): string {
  const changes: string[] = [];
  for (const phase of ["build", "plan", "repair", "review"] as const) {
    const now = legOf(next.route, phase);
    const was: Pair | null = sealed.route !== null ? legOf(sealed.route, phase) : phase === "build" && sealed.profile != null ? { provider: sealed.profile.provider, model: "model" in sealed.profile ? (sealed.profile.model ?? null) : null } : null;
    if (was === null) { if (phase === "build") changes.push(`The builder is ${named(now)}`); continue; }
    if (sameChoice(was, now)) continue;
    if (was.provider === now.provider && was.model === now.model) {
      changes.push(`${changes.length === 0 ? "The" : "the"} ${ROLE[phase]}'s effort changes from ${was.effort ?? "automatic"} to ${now.effort ?? "automatic"}`);
      continue;
    }
    const line = `changes from ${named(was)} to ${named(now)}`;
    // The repair agent is the builder's usual twin: one change is one sentence.
    if (changes.some(one => one.endsWith(line))) continue;
    changes.push(`${changes.length === 0 ? "The" : "the"} ${ROLE[phase]} ${line}`);
  }
  const from = billing(sealed.authMode), to = billing(next.authMode);
  const paid = from !== null && to !== null && from !== to ? ` (${from} → ${to})` : "";
  if (changes.length === 0 && network.length === 0) return "The agents' settings changed since you approved this. Approve to continue.";
  if (changes.length === 0) return `${sentence(network)}. Approve to continue.`;
  return `${changes.join("; ")}${paid}${network.length === 0 ? "" : `; ${network.join("; ")}`}. Approve to continue.`;
}

export type ProposeNewRouteOptions = {
  /** Task states eligible for re-routing (default `["queued", "failed"]`; model re-routing passes `["queued"]`). */
  states?: readonly ("queued" | "failed")[];
  /** When true, also refuse approved tasks that already started a builder run under their current approval. */
  onlyUnclaimed?: boolean;
  /** When given, commit only when at least one of these phases actually changed between the prior and new route. */
  changedPhases?: ReadonlySet<Phase>;
  /** When true (default), restart planning on a completed plan draft (`ref.plan === "drafted"`) if the planner changed. */
  replanIfPlannerChanged?: boolean;
};

export type ProposeNewRouteResult = {
  words: string;
  wasApproved: boolean;
  replanned: boolean;
  route: PhaseRoute;
};

function taskIsArchived(store: Store, taskRef: number): boolean {
  return store.handle.prepare("SELECT 1 AS hit FROM task_archive WHERE task_ref = ? LIMIT 1").get(taskRef) !== undefined;
}

function taskApprovedAndStarted(store: Store, taskRef: number, approvedDigest: string): boolean {
  return store.handle.prepare(
    "SELECT 1 AS hit FROM run WHERE task_ref = ? AND role = 'builder' AND scope_digest = ? LIMIT 1",
  ).get(taskRef, approvedDigest) !== undefined;
}

/** File the same words on today's route, and keep the line. Null: nothing to propose (ineligible, claimed, running,
 * finished, a release, nothing changed, or no route Toolroll can name), and the task stays untouched. It seals nothing. */
export function proposeNewRoute(
  store: Store,
  taskRef: number,
  taskId: string,
  now: Date,
  options: ProposeNewRouteOptions = {},
): ProposeNewRouteResult | null {
  return store.transact(() => {
    const task = store.getTask(taskId);
    const ref = store.refForId(taskRef);
    const allowedStates = options.states ?? ["queued", "failed"];
    if (task === null || ref === null || ref.externalId !== taskId) return null;
    if (!allowedStates.includes(task.state as "queued" | "failed")) return null;
    if (taskIsArchived(store, taskRef)) return null;
    if (taskHasActiveAttempt(store, taskRef, now.toISOString())) return null;

    const before = store.getScope(taskId);
    if (before === null || deployGateScope(before) || releaseCheckScope(before)) return null;
    const wasApproved = before.approvedDigest !== null && before.approvedDigest === before.digest;
    if (options.onlyUnclaimed === true && wasApproved && taskApprovedAndStarted(store, taskRef, before.approvedDigest!)) return null;

    const sealedRoute = routeFromJson(before.approvedRouteJson ?? null);
    const currentRoute = wasApproved
      ? (sealedRoute ?? routeFromJson(before.proposedRouteJson ?? null))
      : routeFromJson(before.proposedRouteJson ?? null);
    const wordsBaseRoute = sealedRoute ?? currentRoute;

    store.handle.exec("SAVEPOINT propose_new_route");
    const rollback = (): null => {
      store.handle.exec("ROLLBACK TO propose_new_route");
      store.handle.exec("RELEASE propose_new_route");
      return null;
    };
    try {
      const refiled = store.refileScope(taskId, now);
      if (refiled === null || refiled.profileState === "unresolved") return rollback();
      const route = routeFromJson(refiled.proposedRouteJson ?? null);
      if (route === null) return rollback();
      if (wasApproved && refiled.approvedDigest === refiled.digest) return rollback();
      if (currentRoute !== null && routeDigestOf(currentRoute) === routeDigestOf(route) && before.digest === refiled.digest) {
        return rollback();
      }
      if (options.changedPhases !== undefined) {
        if (currentRoute === null) return rollback();
        let touched = false;
        for (const phase of options.changedPhases) {
          const prevLeg = legOf(currentRoute, phase);
          const nextLeg = legOf(route, phase);
          if (nextLeg.chosen === "pinned" || nextLeg.chosen === "override") continue;
          if (!sameChoice(prevLeg, nextLeg)) {
            touched = true;
            break;
          }
        }
        if (!touched) return rollback();
      }
      // If an unapproved task moves back onto the route of an earlier invalidated approval (A -> B -> A),
      // clear the old approval stamp so refiling never silently resurrects an approval that was already dropped.
      if (!wasApproved && refiled.approvedDigest === refiled.digest) {
        store.handle.prepare("UPDATE task_scope SET approved_at = NULL, approved_by = NULL, approved_digest = NULL WHERE task_id = ?").run(taskId);
      }
      // How the last attempt billed, against how the new builder would: said when they differ.
      const lastBilled = store.runsFor(taskRef).find(one => one.role === "builder")?.authMode ?? null;
      const billed = store.agentsFor([legOf(route, "build").provider])[0]?.billing ?? null;
      const words = routeChangeWords({ route: wordsBaseRoute, profile: before.approvedProfile ?? null, authMode: lastBilled }, { route, authMode: billed },
        networkChangeWords(before.approvedProfile?.network, refiled.profile?.network));
      store.handle.prepare(`INSERT INTO route_change (task_ref, scope_digest, to_route_digest, words, created_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (task_ref) DO UPDATE SET scope_digest = excluded.scope_digest, to_route_digest = excluded.to_route_digest, words = excluded.words, created_at = excluded.created_at`)
        .run(taskRef, refiled.digest, routeDigestOf(route), words, now.toISOString());

      const plannerChanged = currentRoute !== null
        && !sameChoice(legOf(currentRoute, "plan"), legOf(route, "plan"));
      let replanned = false;
      if (options.replanIfPlannerChanged !== false && plannerChanged && ref.plan === "drafted") {
        replanned = store.restartPlanning(taskRef, now);
      }
      store.handle.exec("RELEASE propose_new_route");
      return { words, wasApproved, replanned, route };
    } catch (error) {
      store.handle.exec("ROLLBACK TO propose_new_route");
      store.handle.exec("RELEASE propose_new_route");
      throw error;
    }
  });
}

/** The line for this task's waiting plan, or null. Only while it describes exactly the plan up for approval. */
export function routeChangeOf(store: Store, taskId: string): string | null {
  const ref = store.lookupRef(taskId);
  if (ref === null) return null;
  const row = store.handle.prepare("SELECT scope_digest, to_route_digest, words FROM route_change WHERE task_ref = ?").get(ref.id);
  const scope = store.getScope(taskId);
  if (row === undefined || scope === null || scope.digest !== row["scope_digest"] || scope.approvedDigest === scope.digest) return null;
  const route = routeFromJson(scope.proposedRouteJson ?? null);
  return route !== null && routeDigestOf(route) === row["to_route_digest"] ? String(row["words"]) : null;
}

/** Each sweep: an unapproved row from before routing gets its route, and the same one Approve. A standing old approval
 * is left alone (the stale check reaches it if its route ever differs). */
export function routeLegacyPlans(store: Store, now: Date): number {
  const rows = store.handle.prepare(`SELECT r.id AS ref, r.external_id AS task FROM task_scope s JOIN task_ref r ON r.external_id = s.task_id AND r.backend = ? JOIN task t ON t.id = r.external_id
    WHERE s.route_era IS NULL AND t.state = 'queued' AND (s.approved_digest IS NULL OR s.approved_digest <> s.digest) LIMIT 20`).all(BUILT_IN);
  let routed = 0;
  for (const row of rows) if (proposeNewRoute(store, Number(row["ref"]), String(row["task"]), now) !== null) routed++;
  return routed;
}

/**
 * After a project's network setting changes (local services, hosts, open or not): each of its idle tasks whose approval
 * sealed a different network gets the same words filed on the new one and the one line saying what changed, and waits
 * for the same Approve. An approval never widens or narrows by itself; a running task keeps the network it started with.
 */
export function proposeNetworkChanges(store: Store, repo: string, now: Date): number {
  if (process.platform !== "win32") return 0;
  const rows = store.handle.prepare(`SELECT r.id AS ref, r.external_id AS task FROM task_scope s JOIN task_ref r ON r.external_id = s.task_id AND r.backend = ?
    JOIN task t ON t.id = r.external_id WHERE r.repo = ? AND t.state IN ('queued', 'failed') AND s.approved_digest = s.digest`).all(BUILT_IN, repo);
  if (rows.length === 0) return 0;
  const project = store.projectNetwork(repo);
  const ecosystems = repositoryEcosystems(repo);
  let proposed = 0;
  for (const row of rows) {
    const sealed = store.getScope(String(row["task"]))?.approvedProfile;
    if (sealed == null) continue;
    if (networkChangeWords(sealed.network, resolveNetwork(sealed.provider, project, ecosystems, sealed.model)).length === 0) continue;
    if (proposeNewRoute(store, Number(row["ref"]), String(row["task"]), now) !== null) proposed++;
  }
  return proposed;
}

export const FAST_NETWORK_MIGRATION_ACTION = "fast mode network migration";

export type FastNetworkMigrationReport = {
  ran: boolean;
  migrated: string[];
  rescopedApproved: number;
  rescopedUnapproved: number;
};

function taskHasActiveAttempt(store: Store, taskRef: number, nowIso: string): boolean {
  const claimed = store.handle.prepare(
    "SELECT 1 AS hit FROM claim WHERE task_ref = ? AND released_at IS NULL AND expires_at > ? LIMIT 1",
  ).get(taskRef, nowIso);
  if (claimed !== undefined) return true;
  const running = store.handle.prepare(
    "SELECT 1 AS hit FROM run WHERE task_ref = ? AND (finished_at IS NULL OR outcome IS NULL) LIMIT 1",
  ).get(taskRef);
  return running !== undefined;
}

const ALL_PHASES: readonly Phase[] = ["plan", "build", "repair", "review"];

/** The phases a set of changed model slots can affect (repair follows build; unset review follows plan). */
function affectedPhasesOf(slots?: readonly Slot[]): ReadonlySet<Phase> {
  if (slots === undefined) return new Set(ALL_PHASES);
  const out = new Set<Phase>();
  for (const slot of slots) {
    out.add(slot.phase);
    if (slot.phase === "build") out.add("repair");
    if (slot.phase === "plan") out.add("review");
  }
  return out;
}

export type EligibleModelTask = {
  taskRef: number;
  taskId: string;
  title: string;
  repo: string | null;
  wasApproved: boolean;
  wouldReplan: boolean;
  changedPhases: Phase[];
  nextRoute: PhaseRoute;
};

/**
 * Pure read-only selection of waiting tasks in `scope` (for `INSTALLATION_SCOPE`, every inheriting project too) that
 * are eligible to follow today's model configuration: queued, unarchived, unapproved OR approved-but-not-claimed with
 * no live lease or open run, preserving explicit pins and route overrides. Safe on GET pages (writes nothing).
 */
export function eligibleModelChangeTasks(
  store: Store,
  scope: string,
  now: Date,
  options: { changedSlots?: readonly Slot[] } = {},
): EligibleModelTask[] {
  const nowIso = now.toISOString();
  const phases = affectedPhasesOf(options.changedSlots);
  if (phases.size === 0) return [];
  const rows = scope === INSTALLATION_SCOPE
    ? store.handle.prepare(
        `SELECT r.id AS ref, r.external_id AS task, r.repo AS repo, t.title AS title
           FROM task_scope s
           JOIN task_ref r ON r.external_id = s.task_id AND r.backend = ?
           JOIN task t ON t.id = r.external_id
          WHERE t.state = 'queued'
            AND NOT EXISTS (SELECT 1 FROM task_archive a WHERE a.task_ref = r.id)
          ORDER BY r.id`,
      ).all(BUILT_IN)
    : store.handle.prepare(
        `SELECT r.id AS ref, r.external_id AS task, r.repo AS repo, t.title AS title
           FROM task_scope s
           JOIN task_ref r ON r.external_id = s.task_id AND r.backend = ?
           JOIN task t ON t.id = r.external_id
          WHERE r.repo = ? AND t.state = 'queued'
            AND NOT EXISTS (SELECT 1 FROM task_archive a WHERE a.task_ref = r.id)
          ORDER BY r.id`,
      ).all(BUILT_IN, scope);

  const headroom = store.planHeadroom(now);
  const out: EligibleModelTask[] = [];
  for (const row of rows) {
    const taskRef = Number(row["ref"]);
    const taskId = String(row["task"]);
    const title = String(row["title"]);
    const repo = row["repo"] == null ? null : String(row["repo"]);
    if (taskHasActiveAttempt(store, taskRef, nowIso)) continue;
    const taskScope = store.getScope(taskId);
    if (taskScope === null || deployGateScope(taskScope) || releaseCheckScope(taskScope)) continue;
    const wasApproved = taskScope.approvedDigest !== null && taskScope.approvedDigest === taskScope.digest;
    if (wasApproved && taskApprovedAndStarted(store, taskRef, taskScope.approvedDigest!)) continue;

    const currentRoute = wasApproved
      ? routeFromJson(taskScope.approvedRouteJson ?? taskScope.proposedRouteJson ?? null)
      : routeFromJson(taskScope.proposedRouteJson ?? null);
    if (currentRoute === null) continue;
    const ref = store.refForId(taskRef);
    if (ref === null) continue;
    const overrides = ref.routeOverrides ?? [];
    if (overrides === null) continue;
    const buildPin = exactPinOf(ref.agentProvider ?? null, ref.agentModel ?? null, "build");
    const planPin = exactPinOf(ref.planProvider ?? null, ref.planModel ?? null, "plan");
    const taskChoices = taskAgentChoicesOf(ref);
    if (!buildPin.ok || !planPin.ok || !taskChoices.ok) continue;
    const candidates = resolveRouteCandidates(store, repo, { plan: planPin.pin, build: buildPin.pin });
    if (!candidates.ok) continue;
    const rules = repo === null ? [] : liveEarnedRules(store, repo);
    const protectedWork = repo !== null && isProtectedWork(store.approvalRules(repo), taskScope.touches);
    const nextRoute = recommendRoute({
      qualityMode: taskScope.qualityMode ?? "default",
      evidence: [...new Set(taskScope.acceptance.flatMap(one => one.evidence))] as RouteEvidenceKind[],
      publication: store.publicationAuthorityOf(repo, now),
      candidates: candidates.candidates,
      overrides,
      pins: { plan: planPin.pin, build: buildPin.pin },
      taskChoices: taskChoices.choices,
      size: ref.sizing ?? null,
      headroom,
      earned: rules.length === 0 ? null : { rules, release: false, protected: protectedWork },
    });
    if (routeProblems(nextRoute).length > 0) continue;

    const changedPhases: Phase[] = [];
    for (const phase of phases) {
      const prevLeg = legOf(currentRoute, phase);
      const nextLeg = legOf(nextRoute, phase);
      if (nextLeg.chosen === "pinned" || nextLeg.chosen === "override") continue;
      if (!sameChoice(prevLeg, nextLeg)) {
        changedPhases.push(phase);
      }
    }
    if (changedPhases.length === 0) continue;
    const plannerChanged = changedPhases.includes("plan");
    out.push({
      taskRef,
      taskId,
      title,
      repo,
      wasApproved,
      wouldReplan: plannerChanged && ref.plan === "drafted",
      changedPhases,
      nextRoute,
    });
  }
  return out;
}

type ReroutedTask = {
  taskId: string;
  title: string;
  wasApproved: boolean;
  replanned: boolean;
  words: string;
  route: PhaseRoute;
};

export type RerouteResult = {
  moved: ReroutedTask[];
  replanned: number;
  agentLabel: string;
};

/** Summarize the destination agent label for a batch of re-routed tasks (preferring the changed build or plan leg). */
export function rerouteAgentLabel(items: readonly { changedPhases?: readonly Phase[]; route: PhaseRoute }[]): string {
  const targets = new Set<string>();
  for (const item of items) {
    const primary: Phase = item.changedPhases?.includes("build")
      ? "build"
      : item.changedPhases?.includes("plan")
        ? "plan"
        : item.changedPhases?.[0] ?? "build";
    const leg = legOf(item.route, primary);
    targets.add(named(leg));
  }
  return targets.size === 1 ? [...targets][0]! : "the updated agents";
}

/** Plain-English summary line for Fast-mode auto-reroute and Secure-mode explicit re-route replies. */
export function rerouteReplyWords(result: RerouteResult): string | null {
  const n = result.moved.length;
  if (n === 0) return null;
  const base = `${n} waiting task${n === 1 ? "" : "s"} moved to ${result.agentLabel}; ${n === 1 ? "it needs" : "they need"} your approval again.`;
  if (result.replanned === 0) return base;
  return `${base} ${result.replanned} completed plan draft${result.replanned === 1 ? "" : "s"} will be re-planned.`;
}

/**
 * Re-route eligible waiting tasks in `scope` (and inheriting projects when `scope === INSTALLATION_SCOPE`) in ONE
 * transaction, calling `proposeNewRoute` with its own in-transaction eligibility recheck.
 */
export function rerouteWaitingTasks(
  store: Store,
  scope: string,
  now: Date,
  options: { changedSlots?: readonly Slot[] } = {},
): RerouteResult {
  const phases = options.changedSlots === undefined ? undefined : affectedPhasesOf(options.changedSlots);
  return store.transact(() => {
    const candidates = eligibleModelChangeTasks(store, scope, now, options);
    const moved: ReroutedTask[] = [];
    const labelInputs: { changedPhases: Phase[]; route: PhaseRoute }[] = [];
    let replanned = 0;
    for (const candidate of candidates) {
      const res = proposeNewRoute(store, candidate.taskRef, candidate.taskId, now, {
        states: ["queued"],
        onlyUnclaimed: true,
        ...(phases === undefined ? {} : { changedPhases: phases }),
        replanIfPlannerChanged: true,
      });
      if (res === null) continue;
      if (res.replanned) replanned++;
      moved.push({
        taskId: candidate.taskId,
        title: candidate.title,
        wasApproved: res.wasApproved,
        replanned: res.replanned,
        words: res.words,
        route: res.route,
      });
      labelInputs.push({ changedPhases: candidate.changedPhases, route: res.route });
    }
    return { moved, replanned, agentLabel: rerouteAgentLabel(labelInputs) };
  });
}

/**
 * Re-file both eligible unapproved idle scopes AND eligible approved-unstarted idle scopes after a project's network
 * changes (plan-v2 §Slice B #6, Codex round-2 corrected). Running attempts (active claim or unfinished run) are never
 * touched and keep their sealed network.
 */
function refileEligibleNetworkScopes(
  store: Store,
  repo: string,
  now: Date,
): { rescopedApproved: number; rescopedUnapproved: number } {
  const nowIso = now.toISOString();
  const project = store.projectNetwork(repo);
  const ecosystems = repositoryEcosystems(repo);
  const rows = store.handle.prepare(
    `SELECT r.id AS ref, r.external_id AS task, s.digest AS digest, s.approved_digest AS approved_digest
       FROM task_scope s
       JOIN task_ref r ON r.external_id = s.task_id AND r.backend = ?
       JOIN task t ON t.id = r.external_id
      WHERE r.repo = ? AND t.state IN ('queued', 'failed')`,
  ).all(BUILT_IN, repo);

  let rescopedApproved = 0;
  let rescopedUnapproved = 0;

  for (const row of rows) {
    const taskRef = Number(row["ref"]);
    const taskId = String(row["task"]);
    if (taskHasActiveAttempt(store, taskRef, nowIso)) continue;
    const scope = store.getScope(taskId);
    if (scope === null || deployGateScope(scope) || releaseCheckScope(scope)) continue;

    const isApproved = row["approved_digest"] != null && String(row["approved_digest"]) === String(row["digest"]);
    if (isApproved) {
      const sealed = scope.approvedProfile;
      if (sealed == null) continue;
      if (networkChangeWords(sealed.network, resolveNetwork(sealed.provider, project, ecosystems, sealed.model)).length === 0) continue;
      if (proposeNewRoute(store, taskRef, taskId, now) !== null) rescopedApproved += 1;
    } else {
      const proposed = scope.profile;
      const changed = proposed == null
        || networkChangeWords(proposed.network, resolveNetwork(proposed.provider, project, ecosystems, proposed.model)).length > 0;
      if (!changed) continue;
      const refiled = store.refileScope(taskId, now);
      if (refiled !== null) rescopedUnapproved += 1;
    }
  }
  return { rescopedApproved, rescopedUnapproved };
}

/**
 * One-time, transactional, idempotent fast-mode network migration (plan-v2 §Slice B #6, Codex round-2 corrected):
 * - Runs only when `ownerMode(store, now) === "fast"`.
 * - Migrates each known project whose saved network equals the old default (`allowlist` + `proxy-only`, or no saved row)
 *   to `open` + `loopback: "any"`, keeping the previous JSON in `project_network.recovery_network_json` and writing a
 *   policy ledger row per project. Projects with custom saved networks are left alone.
 * - Explicitly re-files both eligible unapproved idle scopes and approved-unstarted idle scopes; running attempts keep
 *   their sealed network.
 */
export function migrateFastModeNetworks(
  store: Store,
  by = "system",
  now = new Date(),
): FastNetworkMigrationReport {
  return store.transact(() => {
    if (process.platform !== "win32" || ownerMode(store, now) !== "fast") {
      return { ran: false, migrated: [], rescopedApproved: 0, rescopedUnapproved: 0 };
    }
    const already = store.handle.prepare(
      "SELECT 1 AS hit FROM action_ledger WHERE repo IS NULL AND task_id IS NULL AND action = ? AND outcome = 'done' LIMIT 1",
    ).get(FAST_NETWORK_MIGRATION_ACTION);
    if (already !== undefined) {
      return { ran: false, migrated: [], rescopedApproved: 0, rescopedUnapproved: 0 };
    }

    const savedRows = store.handle.prepare("SELECT repo, network_json, recovery_network_json FROM project_network").all();
    const savedByRepo = new Map<string, { networkJson: string; recoveryJson: string | null }>();
    for (const r of savedRows) {
      savedByRepo.set(String(r["repo"]), {
        networkJson: String(r["network_json"]),
        recoveryJson: r["recovery_network_json"] == null ? null : String(r["recovery_network_json"]),
      });
    }
    const repos = [...new Set([...store.knownRepos(), ...savedByRepo.keys()])].sort();
    const fastJson = JSON.stringify(FAST_PROJECT_NETWORK_DEFAULT);
    const oldDefaultJson = JSON.stringify(PROJECT_NETWORK_DEFAULT);
    const stamp = now.toISOString();

    const migrated: string[] = [];
    let rescopedApproved = 0;
    let rescopedUnapproved = 0;

    for (const repo of repos) {
      const existing = savedByRepo.get(repo);
      let shouldMigrate = false;
      let recoveryJson = oldDefaultJson;
      if (existing === undefined) {
        shouldMigrate = true;
      } else {
        let parsed: unknown = null;
        try { parsed = JSON.parse(existing.networkJson); } catch { parsed = null; }
        const net = projectNetworkFromValue(parsed);
        if (net !== null && isOldDefaultProjectNetwork(net)) {
          shouldMigrate = true;
          recoveryJson = existing.networkJson;
        }
      }
      if (!shouldMigrate) continue;

      store.handle.prepare(
        `INSERT INTO project_network (repo, network_json, recovery_network_json, updated_at, updated_by)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (repo) DO UPDATE SET
           network_json = excluded.network_json,
           recovery_network_json = COALESCE(project_network.recovery_network_json, excluded.recovery_network_json),
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`,
      ).run(repo, fastJson, recoveryJson, stamp, by);
      store.recordAction({ at: stamp, actor: by, repo, taskId: null, runId: null, action: "policy changed", outcome: "network", source: "policy", detail: "allowlist no-local → open" });
      migrated.push(repo);

      const rescoped = refileEligibleNetworkScopes(store, repo, now);
      rescopedApproved += rescoped.rescopedApproved;
      rescopedUnapproved += rescoped.rescopedUnapproved;
    }

    store.recordAction({
      at: stamp,
      actor: by,
      repo: null,
      taskId: null,
      runId: null,
      action: FAST_NETWORK_MIGRATION_ACTION,
      outcome: "done",
      source: "policy",
      detail: JSON.stringify({ migrated, rescopedApproved, rescopedUnapproved }),
    });

    return { ran: true, migrated, rescopedApproved, rescopedUnapproved };
  });
}
