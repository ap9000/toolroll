/**
 * Phase-agent resolution: which provider and model a phase runs on, layer
 * by layer, with the layers written down (Codex provider review, Q8).
 *
 *   pinned task agent  — stamped by a fire transaction; NOTHING overrides it
 *   explicit flags     — this pass's operator, per field
 *   project override   — phase_config row scoped to the canonical repo
 *   installation       — phase_config row scoped 'installation'
 *   review inheritance — when review is unset, the planner's complete pair
 *   default            — claude, harness default model
 *
 * Config rows are COMPLETE pairs (provider required, model optional), so a
 * partial override cannot marry a codex model to an inherited claude
 * provider. Flags are per-field with one stated rule: `--model` alone
 * rides whatever provider resolves; `--provider` alone runs that
 * provider's default model — a lower layer's model never crosses onto a
 * flag-chosen provider it was not written for.
 *
 * The resolved pair is validated before anything is claimed or spent, and
 * the caller snapshots it into the run row.
 */

import { PROJECT_NETWORK_DEFAULT, repositoryEcosystems, resolveNetwork } from "./egress.js";
import { WRITES_DEFAULT } from "./writes-mode.js";
import { checkAccessHere, type CheckAccess } from "./check-access.js";
import { PROJECT_SANDBOX_DEFAULT } from "./legacy-access.js";
import { defaultEffortFor, isProviderId, providerEffort, validateSpec, type AgentSpec, type EffortLevel, type Phase, type ProviderId } from "./provider.js";
import type { Store, TaskRef } from "./store.js";
import { ACP_LIMITS, CLAUDE_LIMITS, CODEX_SHAPED_LIMITS, GEMINI_LIMITS, PI_LIMITS, type ExecutionProfile, type Scope, type UnattendedPermissionMode } from "./scope.js";
import { buildsOnly, isAcpProvider, ownSignInOf } from "./acp-agents.js";
import { exactModelId, legEffort, legOf, phaseBar, PHASES, recommendRoute, routeFromJson, routeProblems, sameSpec, type CandidateTier, type ExactSpec, type PhaseRoute, type RouteCandidate, type RouteCandidates, type RouteEvidenceKind } from "./phase-routing.js";
import { readAuthModeStrict } from "./keys.js";
import { sessionCeilingRefusal, underCeiling } from "./policy.js";
import { providerName } from "./provider-auth.js";
import { fallbackBuilderEligibility } from "./fallback.js";
import type { AcceptanceCriterion } from "./scope.js";

export const INSTALLATION_SCOPE = "installation";

export type PhaseFlags = { provider?: string | undefined; model?: string | undefined };

export type Resolution =
  | { ok: true; spec: AgentSpec; effort?: EffortLevel; source: "pinned" | "flag" | "task" | "project" | "installation" | "default" }
  | { ok: false; problem: string };

/**
 * Fail-closed (not a fallback to claude — a refusal): gemini's own
 * `.gemini/` config loads hooks and MCP servers unconditionally
 * (provider.ts's geminiArgv), a leak claude and codex both now close for
 * review with a dedicated isolation argv. Until gemini earns the same, it
 * is not eligible to run the reviewer phase at all — however it got
 * resolved: pinned, flagged, or configured.
 */
function reviewEligible(phase: Phase, spec: AgentSpec): string | null {
  // One rule with the router (phase-routing.ts phaseBar), so a recommended leg is never one refused here.
  const bar = phaseBar(phase, spec.provider);
  if (bar === "builds-only" && buildsOnly(spec.provider)) {
    return `${ownSignInOf(spec.provider).name} builds and repairs only — pin ${phase === "review" ? "review" : "planning"} to claude or codex`;
  }
  return bar === "no-review-isolation"
    ? "gemini has no isolation posture for the review phase yet (its own config can load hooks and MCP servers) — pin review to claude or codex"
    : null;
}

export function resolvePhaseAgent(
  store: Store,
  phase: Phase,
  repo: string | null,
  flags: PhaseFlags,
  /** The task being dispatched, when one is — its pin is authoritative, and its CLI choice precedes phase_config. */
  ref?: Pick<TaskRef, "agentProvider" | "agentModel"> & Partial<Pick<TaskRef, "builderProvider" | "builderModel" | "reviewerProvider" | "reviewerModel">>,
): Resolution {
  // The pin: a firing resolved under approved terms must not be re-routed
  // by anything later, flags included (Codex provider review, critical 1).
  if (ref !== undefined && ref.agentProvider !== null) {
    if (!isProviderId(ref.agentProvider)) {
      return { ok: false, problem: `the task is pinned to unknown provider \`${ref.agentProvider}\`` };
    }
    const spec: AgentSpec = { provider: ref.agentProvider, model: ref.agentModel };
    const ineligible = reviewEligible(phase, spec);
    if (ineligible !== null) return { ok: false, problem: ineligible };
    const valid = validateSpec(spec);
    return valid.ok ? { ok: true, spec, source: "pinned" } : { ok: false, problem: valid.problem };
  }

  if (flags.provider !== undefined) {
    if (!isProviderId(flags.provider)) {
      return { ok: false, problem: `unknown provider \`${flags.provider}\`` };
    }
    const spec: AgentSpec = { provider: flags.provider, model: flags.model ?? null };
    const ineligible = reviewEligible(phase, spec);
    if (ineligible !== null) return { ok: false, problem: ineligible };
    const valid = validateSpec(spec);
    return valid.ok ? { ok: true, spec, source: "flag" } : { ok: false, problem: valid.problem };
  }

  const taskProvider = phase === "review" ? (ref?.reviewerProvider ?? null) : phase === "build" ? (ref?.builderProvider ?? null) : null;
  const taskModel = phase === "review" ? (ref?.reviewerModel ?? null) : phase === "build" ? (ref?.builderModel ?? null) : null;
  if (taskProvider !== null) {
    if (!isProviderId(taskProvider)) {
      return { ok: false, problem: `the task's ${phase} choice names unknown provider \`${taskProvider}\`` };
    }
    const spec: AgentSpec = { provider: taskProvider, model: flags.model ?? taskModel };
    const ineligible = reviewEligible(phase, spec);
    if (ineligible !== null) return { ok: false, problem: ineligible };
    const valid = validateSpec(spec);
    return valid.ok ? { ok: true, spec, source: flags.model !== undefined ? "flag" : "task" } : { ok: false, problem: valid.problem };
  }

  const directProject = repo === null ? null : store.phaseConfig(repo, phase);
  const directInstallation = store.phaseConfig(INSTALLATION_SCOPE, phase);
  // Planning and review benefit from the same high-judgment model, while
  // execution can use a different provider. An explicit review row always
  // wins; only an unset review inherits the planner's complete pair.
  const inheritedProject = phase === "review" && directProject === null && directInstallation === null && repo !== null
    ? store.phaseConfig(repo, "plan")
    : null;
  const inheritedInstallation = phase === "review" && directProject === null && directInstallation === null
    ? store.phaseConfig(INSTALLATION_SCOPE, "plan")
    : null;
  const project = directProject ?? inheritedProject;
  const installation = directInstallation ?? inheritedInstallation;
  const row = project ?? installation;
  const source = project !== null ? ("project" as const) : installation !== null ? ("installation" as const) : ("default" as const);

  // A misconfigured row REFUSES instead of silently rerouting to claude
  // (foundations finding 3c): the operator wrote a provider; running a
  // different one is not a fallback, it is a substitution.
  if (row !== null && !isProviderId(row.provider)) {
    return { ok: false, problem: `the ${source} configuration names unknown provider \`${row.provider}\` — fix it with \`config set\`` };
  }
  const provider: ProviderId =
    row !== null && isProviderId(row.provider) ? row.provider : "claude";
  // --model alone rides the resolved provider; otherwise the pair comes
  // whole from the row that named the provider.
  const model = flags.model ?? (row !== null ? row.model : null);
  const spec: AgentSpec = { provider, model };
  const ineligible = reviewEligible(phase, spec);
  if (ineligible !== null) return { ok: false, problem: ineligible };
  const valid = validateSpec(spec);
  return valid.ok ? { ok: true, spec, ...(flags.model === undefined && row?.effort != null ? { effort: row.effort } : {}), source: flags.model !== undefined ? "flag" : source } : { ok: false, problem: valid.problem };
}

/**
 * The FILING resolver (foundations findings 13/15/19): the execution
 * profile a scope stores, resolved once, exactly, at filing. The model is
 * the exact string the argv will carry — the harness-default road refuses
 * here rather than floating (ruling 10). Repair precedence: the
 * --repair-model flag, else the repair phase-config row's MODEL (its
 * provider must equal the build provider — cross-provider repair does not
 * exist), else the literal "inherit". Callers that file scopes SAVE an
 * unresolved state on refusal (finding 19) — this function only says why.
 */
export type ProfileResolution =
  | { ok: true; profile: ExecutionProfile; provenance: { resolvedFrom: string; repairFrom: string } }
  | { ok: false; reason: "unknown-provider" | "no-model" | "repair-provider-mismatch"; problem: string };

export function resolveScopeProfile(
  store: Store,
  repo: string | null,
  ref: (Pick<TaskRef, "agentProvider" | "agentModel"> & Partial<Pick<TaskRef, "builderProvider" | "builderModel" | "reviewerProvider" | "reviewerModel">>) | undefined,
  flags: PhaseFlags & { repairModel?: string | undefined; permissionMode?: UnattendedPermissionMode | undefined; effort?: EffortLevel | undefined; repairEffort?: EffortLevel | undefined; alwaysThinking?: boolean | undefined },
  platform: NodeJS.Platform = process.platform,
  /** `walk: false` names no registries from the checkout (no folder walk): for a reading of the project's usual
   * settings (approval-summary.ts), never for a profile that is sealed. */
  options: { walk?: boolean } = {},
): ProfileResolution {
  const build = resolvePhaseAgent(store, "build", repo, flags, ref);
  if (!build.ok) return { ok: false, reason: "unknown-provider", problem: build.problem };
  const { provider, model } = build.spec;
  if (model === null || model === "") {
    return {
      ok: false,
      reason: "no-model",
      problem:
        "approvals bind exact routing — name --model on the scope, or set a default once with `config set build --provider " +
        provider +
        " --model <model>`",
    };
  }

  let repairModel = "inherit";
  let repairFrom = "inherit";
  let configuredRepairEffort: EffortLevel | null = null;
  if (flags.repairModel !== undefined && flags.repairModel !== "") {
    repairModel = flags.repairModel;
    repairFrom = "flag";
  } else {
    const repairRow = (repo === null ? null : store.phaseConfig(repo, "repair")) ?? store.phaseConfig(INSTALLATION_SCOPE, "repair");
    if (repairRow !== null) {
      if (repairRow.provider !== provider) {
        return {
          ok: false,
          reason: "repair-provider-mismatch",
          problem: `the repair configuration names provider \`${repairRow.provider}\` but the build runs \`${provider}\` — cross-provider repair does not exist; fix the repair row or name --repair-model`,
        };
      }
      if (repairRow.model !== null && repairRow.model !== "") {
        repairModel = repairRow.model;
        repairFrom = "config";
        configuredRepairEffort = repairRow.effort;
      }
    }
  }

  const permissionMode = flags.permissionMode ?? store.permissionDefault().mode;
  const profile: ExecutionProfile =
    provider === "claude"
      ? {
          provider,
          model,
          // Auto mode is designed for headless work: routine repository
          // commands and edits proceed, while risky acts still stop at the
          // provider's permission classifier. Full access is an explicit
          // installation or task choice and is sealed into this profile.
          permissionArgv: permissionMode,
          maxTurns: CLAUDE_LIMITS.maxTurns,
          repairMaxTurns: CLAUDE_LIMITS.repairMaxTurns,
          timeoutSeconds: CLAUDE_LIMITS.timeoutSeconds,
          timeoutKind: "idle",
          repairTimeoutSeconds: CLAUDE_LIMITS.repairTimeoutSeconds,
          repairModel,
        }
      : provider === "gemini"
        ? {
            provider,
            model,
            // The cross-provider choice resolves to Gemini's own real argv:
            // auto_edit for Auto, yolo for Full access.
            approvalArgv: permissionMode === "bypassPermissions" ? "yolo" : "auto_edit",
            maxTurns: "unsupported",
            repairMaxTurns: "unsupported",
            timeoutSeconds: GEMINI_LIMITS.timeoutSeconds,
            timeoutKind: "idle",
            repairTimeoutSeconds: GEMINI_LIMITS.repairTimeoutSeconds,
            repairModel,
          }
        : provider === "pi"
          ? {
              provider,
              model,
              // Pi asks nothing before it acts: full access inside the OS fence is its only posture (scope.ts PiProfile).
              permission: "full",
              maxTurns: "unsupported",
              repairMaxTurns: "unsupported",
              timeoutSeconds: PI_LIMITS.timeoutSeconds,
              timeoutKind: "idle",
              repairTimeoutSeconds: PI_LIMITS.repairTimeoutSeconds,
              repairModel,
            }
        : isAcpProvider(provider)
          ? {
              provider,
              model,
              // Full access inside the OS fence is the only posture an ACP agent has (scope.ts AcpProfile).
              permission: "full",
              maxTurns: "unsupported",
              repairMaxTurns: "unsupported",
              timeoutSeconds: ACP_LIMITS.timeoutSeconds,
              idleTimeoutSeconds: ACP_LIMITS.idleTimeoutSeconds,
              repairTimeoutSeconds: ACP_LIMITS.repairTimeoutSeconds,
              repairIdleTimeoutSeconds: ACP_LIMITS.repairIdleTimeoutSeconds,
              repairModel,
            }
        : {
            provider,
            model,
            sandboxMode: permissionMode === "bypassPermissions" ? "danger-full-access" : "workspace-write",
            maxTurns: "unsupported",
            repairMaxTurns: "unsupported",
            timeoutSeconds: CODEX_SHAPED_LIMITS.timeoutSeconds,
            timeoutKind: "idle",
            repairTimeoutSeconds: CODEX_SHAPED_LIMITS.repairTimeoutSeconds,
            repairModel,
          };
  // What the build may reach (egress.ts): resolved now, from the project's setting, the provider's own hosts and the
  // registries the repository's own HEAD names, and sealed with the rest of the profile.
  const network = platform === "win32" ? resolveNetwork(provider, repo === null ? PROJECT_NETWORK_DEFAULT : store.projectNetwork(repo), repo === null || options.walk === false ? [] : repositoryEcosystems(repo), model) : { version: 1 as const, mode: "open" as const, hosts: [], loopback: "any" as const };
  // Where the build may write (writes-mode.ts): the project's setting, sealed likewise.
  const writes = platform !== "win32" ? "anywhere" : repo === null ? WRITES_DEFAULT : store.projectWrites(repo);
  // How far its checks reach (check-access.ts): the project's setting as checks can get it (sign-ins, off for now,
  // seal as sandboxed: an approval never claims what its checks won't get), sealed only when wider than sandboxed.
  const checkAccess: CheckAccess = repo === null ? "sandboxed" : checkAccessHere(store.projectCheckAccess(repo), platform);
  // Only Windows still uses the older profile shape.
  const sandbox = platform !== "win32" || repo === null ? PROJECT_SANDBOX_DEFAULT : store.projectSandbox(repo);
  // Sealed native reasoning/thinking effort: reproducible across replays and bound into the profile digest.
  const sealedEffort = providerEffort(flags.effort ?? build.effort ?? defaultEffortFor("build", "routine"), provider);
  const sealedRepairEffort = providerEffort(flags.repairEffort ?? configuredRepairEffort ?? defaultEffortFor("repair", "routine"), provider);
  const withEffort = {
    ...(sealedEffort === null ? {} : { effort: sealedEffort }),
    ...(sealedRepairEffort === null ? {} : { repairEffort: sealedRepairEffort }),
    ...(provider === "claude" && flags.alwaysThinking !== undefined ? { alwaysThinking: flags.alwaysThinking } : {}),
  };
  return { ok: true, profile: { ...profile, ...withEffort, network, writes, ...(checkAccess === "sandboxed" ? {} : { checkAccess }), fencePolicy: platform === "win32" ? 2 : 3,
    ...(sandbox.readDeny.length === 0 ? {} : { readDeny: [...sandbox.readDeny] }), ...(sandbox.machLookup.length === 0 ? {} : { machLookup: [...sandbox.machLookup] }) }, provenance: { resolvedFrom: build.source, repairFrom } };
}

// ---- route candidates (v47, phase routing) --------------------------------

/**
 * The two candidate tiers the routing policy chooses between, per phase,
 * read from configuration ONLY — never inferred from a model's name:
 *
 *   routine — the ordinary resolution above (project > installation,
 *             review inheriting the planner's pair), i.e. exactly the
 *             agent every pre-v47 scope resolved to — but EXACT: a phase
 *             whose resolution has no model id cannot be a candidate,
 *             because an approval binds exact routing. Repair is the one
 *             phase with no routine candidate of its own when nothing is
 *             configured: it inherits the build leg (repairs resume the
 *             builder's session), and the policy says so.
 *   strong  — the operator's named strong row (`config set <phase> --tier
 *             strong …`), project over installation, review inheriting the
 *             plan's strong row when it has none of its own; null when
 *             nothing is configured, and the route then SAYS so.
 *
 * A misconfigured plan, build or review row — unknown provider, missing
 * model, argv-unsafe model — never takes a valid candidate of the same
 * phase down with it; the phase REFUSES with the words to fix it only when
 * no candidate it has may run it (the one rule in the loop below), and the
 * caller files the scope unresolved with them. Repair rows still refuse
 * outright. Nothing is guessed.
 */
export type CandidatesResolution =
  | { ok: true; candidates: RouteCandidates }
  | { ok: false; phase: Phase; problem: string };

const PHASE_NOUN: Record<Phase, string> = { plan: "planner", build: "builder", repair: "repair", review: "reviewer" };

export function resolveRouteCandidates(
  store: Store,
  repo: string | null,
  pins: { plan?: ExactSpec | null; build?: ExactSpec | null } = {},
): CandidatesResolution {
  const configuredEffort = (row: { effort?: EffortLevel | null }) => row.effort == null ? {} : { effort: row.effort };
  // The LIGHT tier (v2): the operator's named fast builder, project over
  // installation, never inherited and never inferred. Only the build phase
  // has one: a small change makes no plan, and repairs resume the builder.
  const lightOf = (phase: "build"): { ok: true; light: RouteCandidate | null } | { ok: false; problem: string } => {
    const project = repo === null ? null : store.phaseTierConfig(repo, phase, "light");
    const row = project ?? store.phaseTierConfig(INSTALLATION_SCOPE, phase, "light");
    if (row === null) return { ok: true, light: null };
    const source = project !== null ? "project (light)" : "installation (light)";
    if (!isProviderId(row.provider) || row.model === null || row.model === "") {
      return { ok: false, problem: `the ${source} ${PHASE_NOUN[phase]} names ${row.provider}${row.model === null || row.model === "" ? " with no model" : ` · ${row.model}`} — a light agent is an exact pair: \`config set ${phase} --tier light --provider … --model …\`, or \`--clear\` it` };
    }
    const valid = validateSpec({ provider: row.provider, model: row.model });
    if (!valid.ok) return { ok: false, problem: `the ${source} ${PHASE_NOUN[phase]}: ${valid.problem}` };
    return { ok: true, light: { provider: row.provider, model: row.model, ...configuredEffort(row), source } };
  };
  // Alternates (v2): one more candidate per provider on a tier, project over installation. Each row is read on its own:
  // a misconfigured row is set aside with the words to fix it, and never takes a valid row on the same tier with it.
  const alternatesOf = (phase: "plan" | "build" | "review", tier: CandidateTier): { alternates: RouteCandidate[]; problems: string[] } => {
    const project = repo === null ? [] : store.phaseTierAlternates(repo, phase, tier);
    const rows = project.length > 0 ? project : store.phaseTierAlternates(INSTALLATION_SCOPE, phase, tier);
    const source = `${project.length > 0 ? "project" : "installation"} (${tier}, also)`;
    const alternates: RouteCandidate[] = [];
    const problems: string[] = [];
    for (const row of rows) {
      if (!isProviderId(row.provider)) {
        problems.push(`the ${source} ${PHASE_NOUN[phase]} names unknown provider ${row.provider} — \`config clear ${phase} --also --provider ${row.provider}\``);
        continue;
      }
      const valid = validateSpec({ provider: row.provider, model: row.model });
      if (!valid.ok) {
        problems.push(`the ${source} ${PHASE_NOUN[phase]}: ${valid.problem}`);
        continue;
      }
      alternates.push({ provider: row.provider, model: row.model, source });
    }
    return { alternates, problems };
  };
  const strongOf = (phase: Phase): { ok: true; strong: RouteCandidate | null } | { ok: false; problem: string } => {
    const strongProject = repo === null ? null : store.phaseTierConfig(repo, phase, "strong");
    const strongInstallation = store.phaseTierConfig(INSTALLATION_SCOPE, phase, "strong");
    // The reviewer inherits the strong planner only when that agent may review (phaseBar): an inherited gemini or ACP
    // planner is no strong reviewer, so the configured reviewer runs instead of a leg the dispatcher would refuse.
    const reviewable = <T extends { provider: string }>(row: T | null): T | null => (row !== null && phaseBar("review", row.provider) === null ? row : null);
    const inheritedProject = phase === "review" && strongProject === null && strongInstallation === null && repo !== null ? reviewable(store.phaseTierConfig(repo, "plan", "strong")) : null;
    const inheritedInstallation = phase === "review" && strongProject === null && strongInstallation === null ? reviewable(store.phaseTierConfig(INSTALLATION_SCOPE, "plan", "strong")) : null;
    const row = strongProject ?? inheritedProject ?? strongInstallation ?? inheritedInstallation;
    const source =
      strongProject !== null ? "project (strong)" : inheritedProject !== null ? "project (strong, inherited from plan)" : strongInstallation !== null ? "installation (strong)" : inheritedInstallation !== null ? "installation (strong, inherited from plan)" : null;
    if (row === null || source === null) return { ok: true, strong: null };
    if (!isProviderId(row.provider) || row.model === null || row.model === "") {
      return { ok: false, problem: `the ${source} ${PHASE_NOUN[phase]} names ${row.provider}${row.model === null || row.model === "" ? " with no model" : ` · ${row.model}`} — a strong agent is an exact pair: \`config set ${phase} --tier strong --provider … --model …\`, or \`--clear\` it` };
    }
    const valid = validateSpec({ provider: row.provider, model: row.model });
    if (!valid.ok) return { ok: false, problem: `the ${source} ${PHASE_NOUN[phase]}: ${valid.problem}` };
    return { ok: true, strong: { provider: row.provider, model: row.model, ...configuredEffort(row), source } };
  };

  const exact = (phase: "plan" | "build" | "review"): { ok: true; routine: RouteCandidate } | { ok: false; problem: string } => {
    const routine = resolvePhaseAgent(store, phase, repo, {});
    if (!routine.ok) return { ok: false, problem: routine.problem };
    if (routine.spec.model === null || routine.spec.model === "") {
      // A PINNED exact pair (an approved standing order's frozen profile, a plan
      // request's pin) is the phase's agent whatever the configuration
      // says — it stands in as the candidate when nothing exact is
      // configured, so a firing never depends on today's config.
      const pin = phase === "plan" ? pins.plan ?? null : phase === "build" ? pins.build ?? null : null;
      if (pin !== null) return { ok: true, routine: { provider: pin.provider, model: pin.model, source: "the pinned agent" } };
      return {
        ok: false,
        problem: `approvals bind exact routing — the ${PHASE_NOUN[phase]} (${routine.spec.provider}) has no exact model: set one once with \`config set ${phase} --provider ${routine.spec.provider} --model <model>\``,
      };
    }
    return { ok: true, routine: { provider: routine.spec.provider, model: routine.spec.model, ...configuredEffort(routine), source: routine.source === "default" ? "the built-in default" : routine.source } };
  };

  const out: Partial<RouteCandidates> = {};
  // The configured routine row when its ONLY fault is that the agent may not run the phase (phaseBar): known provider,
  // a model, otherwise valid. Read with resolvePhaseAgent's precedence (project, then installation; an unset reviewer
  // inherits the planner's row) and its source words.
  const barredRoutine = (phase: "plan" | "build" | "review"): RouteCandidate | null => {
    const directProject = repo === null ? null : store.phaseConfig(repo, phase);
    const directInstallation = store.phaseConfig(INSTALLATION_SCOPE, phase);
    const inherits = phase === "review" && directProject === null && directInstallation === null;
    const project = inherits ? (repo === null ? null : store.phaseConfig(repo, "plan")) : directProject;
    const row = project ?? (inherits ? store.phaseConfig(INSTALLATION_SCOPE, "plan") : directInstallation);
    if (row === null || !isProviderId(row.provider) || row.model === null || row.model === "") return null;
    if (phaseBar(phase, row.provider) === null) return null;
    if (!validateSpec({ provider: row.provider, model: row.model }).ok) return null;
    return { provider: row.provider, model: row.model, source: project !== null ? "project" : "installation" };
  };

  // ONE RULE for every phase's candidates (plan, build, review). Every configured slot is read on its own — routine,
  // strong, light (build), and each tier's `--also` alternates — as valid and eligible (phaseBar admits it), valid but
  // barred, or invalid. Then:
  //   (a) a valid alternate is never discarded because another slot is misconfigured;
  //   (b) review borrows the planner's candidates, only those that may review, and only when it has no eligible
  //       candidate of its own;
  //   (c) the resolution refuses, with the first problem's words, only when the phase has no eligible candidate;
  //   (d) an invalid routine slot gives way to the first eligible candidate (same tier first), which keeps its own
  //       source. A valid-but-barred routine stays: the route (phase-routing.ts eligibleFor) moves the leg and says why.
  // The historical review leg never blocks planning or building: with nothing it may run, it keeps its encoding and
  // the leg states its problem.
  for (const phase of ["plan", "build", "review"] as const) {
    const may = (one: RouteCandidate | null): one is RouteCandidate => one !== null && phaseBar(phase, one.provider) === null;
    const routineRead = exact(phase);
    const strongRead = strongOf(phase);
    const lightRead = phase === "build" ? lightOf(phase) : { ok: true as const, light: null };
    const tiers: CandidateTier[] = phase === "build" ? ["light", "routine", "strong"] : ["routine", "strong"];
    const alternateReads = Object.fromEntries(tiers.map(tier => [tier, alternatesOf(phase, tier)])) as Partial<Record<CandidateTier, { alternates: RouteCandidate[]; problems: string[] }>>;
    const alternatesFor = (tier: CandidateTier): RouteCandidate[] => alternateReads[tier]?.alternates ?? [];
    const problems = [
      ...(routineRead.ok ? [] : [routineRead.problem]),
      ...(strongRead.ok ? [] : [strongRead.problem]),
      ...(lightRead.ok ? [] : [lightRead.problem]),
      ...tiers.flatMap(tier => alternateReads[tier]?.problems ?? []),
    ];
    const barred = routineRead.ok ? null : barredRoutine(phase);
    const strong = strongRead.ok ? strongRead.strong : null;
    const light = lightRead.ok ? lightRead.light : null;
    // Same tier first, then stronger, then lighter: the order a missing routine is replaced in.
    const others: (RouteCandidate | null)[] = [...alternatesFor("routine"), strong, ...alternatesFor("strong"), light, ...alternatesFor("light")];
    const ownRoutine = routineRead.ok ? routineRead.routine : barred;
    const eligible = may(ownRoutine) || others.some(may);

    if (phase === "review" && !eligible) {
      // (b): the planner's candidates, kept only where they may review, by tier.
      const plan = out.plan!;
      const reviewable = (tier: "routine" | "strong"): RouteCandidate[] =>
        [tier === "routine" ? plan.routine : plan.strong, ...(plan.alternates?.[tier] ?? [])].filter(may);
      const borrowedRoutine = reviewable("routine")[0] ?? reviewable("strong")[0] ?? null;
      if (borrowedRoutine !== null) {
        const borrowedStrong = reviewable("strong")[0] ?? null;
        const alternates: Partial<Record<CandidateTier, RouteCandidate[]>> = {};
        for (const [tier, own] of [["routine", borrowedRoutine], ["strong", borrowedStrong]] as const) {
          const list = reviewable(tier).filter(one => own === null || one.provider !== own.provider);
          if (list.length > 0) alternates[tier] = list;
        }
        out.review = { routine: borrowedRoutine, strong: borrowedStrong, ...(Object.keys(alternates).length === 0 ? {} : { alternates }) };
      } else {
        // Nothing configured may review: the historical encoding, and the review leg states its problem.
        out.review = { routine: ownRoutine ?? plan.routine, strong };
      }
      continue;
    }
    // (c)
    if (!eligible) return { ok: false, phase, problem: problems[0] ?? `no ${PHASE_NOUN[phase]} is configured` };
    // (d)
    const routine = ownRoutine ?? others.find(may)!;

    // A tier's candidates on other providers (`--also`), one per provider.
    const alternates: Partial<Record<CandidateTier, RouteCandidate[]>> = {};
    let primary: { light: RouteCandidate | null; strong: RouteCandidate | null } = { light, strong };
    for (const tier of tiers) {
      const read = alternatesFor(tier);
      const own = tier === "routine" ? routine : primary[tier];
      // With no candidate of its own, a tier's first alternate stands as it.
      const list = own === null ? read.slice(1) : read.filter(one => one.provider !== own.provider);
      if (own === null && read[0] !== undefined) primary = { ...primary, [tier]: read[0] };
      if (list.length > 0) alternates[tier] = list;
    }
    out[phase] = {
      routine,
      strong: primary.strong,
      ...(primary.light === null ? {} : { light: primary.light }),
      ...(Object.keys(alternates).length === 0 ? {} : { alternates }),
    };
  }
  // Repair: the configured row is optional (inherit is the law when none
  // exists), but a row that EXISTS must be exact — a provider the policy
  // can hold against the build's, and a model id.
  const repairProject = repo === null ? null : store.phaseConfig(repo, "repair");
  const repairRow = repairProject ?? store.phaseConfig(INSTALLATION_SCOPE, "repair");
  const repairSource = repairProject !== null ? "project" : "installation";
  let repairRoutine: RouteCandidate | null = null;
  if (repairRow !== null) {
    if (!isProviderId(repairRow.provider) || repairRow.model === null || repairRow.model === "") {
      return { ok: false, phase: "repair", problem: `the ${repairSource} repair configuration names ${repairRow.provider}${repairRow.model === null || repairRow.model === "" ? " with no model" : ` · ${repairRow.model}`} — approvals bind exact routing: \`config set repair --provider … --model …\` names an exact pair, or clear it so repairs inherit the build agent` };
    }
    const valid = validateSpec({ provider: repairRow.provider, model: repairRow.model });
    if (!valid.ok) return { ok: false, phase: "repair", problem: `the ${repairSource} repair configuration: ${valid.problem}` };
    repairRoutine = { provider: repairRow.provider, model: repairRow.model, ...configuredEffort(repairRow), source: repairSource };
  }
  const repairStrong = strongOf("repair");
  if (!repairStrong.ok) return { ok: false, phase: "repair", problem: repairStrong.problem };
  out.repair = { routine: repairRoutine, strong: repairStrong.strong };
  return { ok: true, candidates: out as RouteCandidates };
}

/** A model itself can include slashes and a :free suffix. */
function parseTaskAgentSpec(raw: string, flag: "--builder" | "--reviewer"): { ok: true; spec: ExactSpec } | { ok: false; problem: string } {
  const trimmed = raw.trim();
  const sep = trimmed.search(/[:/]/);
  const provider = sep > 0 ? trimmed.slice(0, sep).trim() : "";
  const model = sep > 0 ? trimmed.slice(sep + 1).trim() : "";
  if (provider === "" || model === "") {
    return { ok: false, problem: `${flag} expects <provider>:<model> (for example, codex:gpt-6.3-astra or antigravity:gemini-4-neon-xhigh)` };
  }
  if (!isProviderId(provider)) {
    return { ok: false, problem: `${flag}: unknown provider \`${provider}\`` };
  }
  if (!exactModelId(model)) {
    return { ok: false, problem: `${flag}: \`${model}\` is not an exact model id` };
  }
  const valid = validateSpec({ provider, model });
  if (!valid.ok) return { ok: false, problem: `${flag}: ${valid.problem}` };
  return { ok: true, spec: { provider, model } };
}

/** Exact agent specs the project's (or installation's) configuration allows for `phase`
 * (routine `phase_config`, `phase_tier_config` light/strong, and `--also` alternates; for `review`,
 * matching `resolveRouteCandidates`'s inheritance from `plan`). */
export function configuredSpecsForPhase(store: Store, repo: string | null, phase: "build" | "review"): ExactSpec[] {
  const pushValid = (found: ExactSpec[], provider: string | null | undefined, model: string | null | undefined, filterPhase: "build" | "review") => {
    if (provider == null || model == null || model === "" || !isProviderId(provider) || !exactModelId(model)) return;
    if (phaseBar(filterPhase, provider) !== null) return;
    if (!validateSpec({ provider, model }).ok) return;
    const spec: ExactSpec = { provider, model };
    if (!found.some(one => sameSpec(one, spec))) found.push(spec);
  };
  const collect = (target: "plan" | "build" | "review", filterPhase: "build" | "review"): ExactSpec[] => {
    const found: ExactSpec[] = [];
    const directProject = repo === null ? null : store.phaseConfig(repo, target);
    const directInstallation = store.phaseConfig(INSTALLATION_SCOPE, target);
    const routineRow = directProject ?? directInstallation;
    if (routineRow !== null) pushValid(found, routineRow.provider, routineRow.model, filterPhase);
    const tiers: CandidateTier[] = target === "build" ? ["light", "routine", "strong"] : ["routine", "strong"];
    for (const tier of tiers) {
      if (tier !== "routine") {
        const tierRow = (repo === null ? null : store.phaseTierConfig(repo, target, tier)) ?? store.phaseTierConfig(INSTALLATION_SCOPE, target, tier);
        if (tierRow !== null) pushValid(found, tierRow.provider, tierRow.model, filterPhase);
      }
      const projAlts = repo === null ? [] : store.phaseTierAlternates(repo, target, tier);
      const alts = projAlts.length > 0 ? projAlts : store.phaseTierAlternates(INSTALLATION_SCOPE, target, tier);
      for (const alt of alts) pushValid(found, alt.provider, alt.model, filterPhase);
    }
    return found;
  };
  const direct = collect(phase, phase);
  if (phase === "review") {
    const directRoutine = (repo === null ? null : store.phaseConfig(repo, "review")) ?? store.phaseConfig(INSTALLATION_SCOPE, "review");
    if (directRoutine === null) {
      const inheritedRoutine = (repo === null ? null : store.phaseConfig(repo, "plan")) ?? store.phaseConfig(INSTALLATION_SCOPE, "plan");
      if (inheritedRoutine !== null) pushValid(direct, inheritedRoutine.provider, inheritedRoutine.model, "review");
    }
    const directStrong = (repo === null ? null : store.phaseTierConfig(repo, "review", "strong")) ?? store.phaseTierConfig(INSTALLATION_SCOPE, "review", "strong");
    if (directStrong === null) {
      const inheritedStrong = (repo === null ? null : store.phaseTierConfig(repo, "plan", "strong")) ?? store.phaseTierConfig(INSTALLATION_SCOPE, "plan", "strong");
      if (inheritedStrong !== null) pushValid(direct, inheritedStrong.provider, inheritedStrong.model, "review");
    }
    if (direct.length === 0) return collect("plan", "review");
  }
  return direct;
}

export type IndependentFinalReviewer = {
  provider: ProviderId;
  model: string;
  tier: CandidateTier;
  source: string;
};

/**
 * Choose a review-eligible configured model DIFFERENT from `primarySpec` for an independent final review pass
 * (plan-v2 §2.4, rm-86). Preference order:
 *   1. Different review-eligible provider configured on `review` (`strong`, alternates, `routine`).
 *   2. Different review-eligible provider configured on `plan` (`strong`, alternates, `routine`).
 *   3. Different review-eligible model on the same provider configured on `review` (`strong`, alternates, `routine`).
 * Returns null when no distinct configured review-eligible model exists.
 */
export function selectIndependentFinalReviewer(
  store: Store,
  repo: string | null,
  primarySpec: { provider: string; model: string | null },
): IndependentFinalReviewer | null {
  const candidatesRes = resolveRouteCandidates(store, repo);
  if (!candidatesRes.ok) return null;
  const { review, plan } = candidatesRes.candidates;
  const eligible = (one: RouteCandidate | null | undefined): one is RouteCandidate =>
    one != null && phaseBar("review", one.provider) === null && exactModelId(one.model) && validateSpec({ provider: one.provider, model: one.model }).ok;
  const isDifferent = (one: RouteCandidate): boolean =>
    one.provider !== primarySpec.provider || one.model !== primarySpec.model;

  type Tagged = { spec: RouteCandidate; tier: CandidateTier };
  const fromPhase = (pc: typeof review): Tagged[] => [
    ...(pc.strong !== null ? [{ spec: pc.strong, tier: "strong" as const }] : []),
    ...(pc.alternates?.strong ?? []).map(spec => ({ spec, tier: "strong" as const })),
    ...(pc.alternates?.routine ?? []).map(spec => ({ spec, tier: "routine" as const })),
    { spec: pc.routine, tier: "routine" as const },
  ].filter(item => eligible(item.spec) && isDifferent(item.spec));

  const reviewPool = fromPhase(review);
  const planPool = fromPhase(plan);
  const diffProviderReview = reviewPool.find(item => item.spec.provider !== primarySpec.provider);
  if (diffProviderReview !== undefined) {
    return { provider: diffProviderReview.spec.provider, model: diffProviderReview.spec.model, tier: diffProviderReview.tier, source: diffProviderReview.spec.source };
  }
  const diffProviderPlan = planPool.find(item => item.spec.provider !== primarySpec.provider);
  if (diffProviderPlan !== undefined) {
    return { provider: diffProviderPlan.spec.provider, model: diffProviderPlan.spec.model, tier: diffProviderPlan.tier, source: diffProviderPlan.spec.source };
  }
  const diffModelReview = reviewPool.find(item => item.spec.model !== primarySpec.model);
  if (diffModelReview !== undefined) {
    return { provider: diffModelReview.spec.provider, model: diffModelReview.spec.model, tier: diffModelReview.tier, source: diffModelReview.spec.source };
  }
  return null;
}

const FINAL_REVIEW_BLOCKED_PREFIX = "Final review blocked:";

/** Plain-English reason and configuration instructions when a required or requested final review lacks a second model. */
export function missingIndependentReviewerReason(primarySpec: { provider: string; model: string | null } | null): string {
  const primary = primarySpec === null
    ? ""
    : ` (primary reviewer was ${primarySpec.provider}${primarySpec.model ? ` · ${primarySpec.model}` : ""})`;
  return `${FINAL_REVIEW_BLOCKED_PREFIX} no independent second review model is configured${primary}. Configure a different review model with \`toolroll config set review --tier strong --provider <provider> --model <model>\` or in Settings → Models, then retry the final review.`;
}

/** Whether `(candidate.provider, candidate.model)` is authorized to execute an independent `final` review pass.
 * Never permits the rounds' primary reviewer model — automatic and operator-requested final passes both require
 * a distinct configured review-eligible model. */
export function isAllowedFinalReviewSpec(
  store: Store,
  repo: string | null,
  primarySpec: { provider: string; model: string | null },
  candidate: { provider: string; model: string | null },
): boolean {
  if (!isProviderId(candidate.provider) || candidate.model === null || !exactModelId(candidate.model)) return false;
  if (phaseBar("review", candidate.provider) !== null) return false;
  if (!validateSpec({ provider: candidate.provider, model: candidate.model }).ok) return false;
  if (candidate.provider === primarySpec.provider && candidate.model === primarySpec.model) return false;
  const independent = selectIndependentFinalReviewer(store, repo, primarySpec);
  return independent !== null && candidate.provider === independent.provider && candidate.model === independent.model;
}

/** Validate a per-task `--builder` or `--reviewer` choice against the project's allowed candidates
 * (`phase_config`, tiers, alternates, and for builders `fallback_setting` under the same paid grant rules),
 * plus phaseBar, organisation policy, permission ceiling and auth-mode rules. */
export function validateTaskAgentChoice(
  store: Store,
  repo: string | null,
  role: "builder" | "reviewer",
  raw: string,
): { ok: true; spec: ExactSpec } | { ok: false; reason: "usage" | "refused"; problem: string } {
  const flag = role === "builder" ? "--builder" : "--reviewer";
  const parsed = parseTaskAgentSpec(raw, flag);
  if (!parsed.ok) return { ok: false, reason: "usage", problem: parsed.problem };
  const { spec } = parsed;
  const phase: "build" | "review" = role === "builder" ? "build" : "review";
  const ineligible = reviewEligible(phase, spec);
  if (ineligible !== null) return { ok: false, reason: "refused", problem: ineligible };
  const policyRefused = store.agentPolicyRefusal(spec.provider, spec.model);
  if (policyRefused !== null) return { ok: false, reason: "refused", problem: policyRefused };
  const orgPolicy = store.orgPolicy();
  if (role === "builder") {
    const resolved = resolveScopeProfile(store, repo, undefined, { provider: spec.provider, model: spec.model, repairModel: "inherit" }, process.platform, { walk: false });
    if (!resolved.ok) return { ok: false, reason: "refused", problem: resolved.problem };
    const ceiling = underCeiling(orgPolicy, resolved.profile);
    if (!ceiling.ok) return { ok: false, reason: "refused", problem: ceiling.message };
  } else {
    const ceiling = sessionCeilingRefusal(orgPolicy, spec.provider, "reviews");
    if (ceiling !== null) return { ok: false, reason: "refused", problem: ceiling };
  }
  const authMode = readAuthModeStrict(spec.provider);
  if (!authMode.ok) return { ok: false, reason: "refused", problem: authMode.problem };
  const configured = configuredSpecsForPhase(store, repo, phase);
  if (!configured.some(one => sameSpec(one, spec))) {
    if (role === "builder") {
      const fb = fallbackBuilderEligibility(store, repo, spec, authMode.mode);
      if (fb.ok) return { ok: true, spec };
      if (fb.reason !== "not-in-fallback") return { ok: false, reason: "refused", problem: fb.problem };
    }
    const where = repo === null ? "this installation's" : "this project's";
    return {
      ok: false,
      reason: "refused",
      problem: `${flag}: \`${spec.provider}:${spec.model}\` is not in ${where} configured ${phase} agents${role === "builder" ? " or fallback agents" : ""} — choose an allowed agent or configure it with \`toolroll config set ${phase}\``,
    };
  }
  return { ok: true, spec };
}

/** A task's stored `--builder` and `--reviewer` preferences as exact specs (or the words why one cannot route). */
export function taskAgentChoicesOf(
  ref: Pick<TaskRef, "builderProvider" | "builderModel" | "reviewerProvider" | "reviewerModel"> | null | undefined,
): { ok: true; choices: { build: ExactSpec | null; review: ExactSpec | null } } | { ok: false; problem: string } {
  const check = (provider: string | null | undefined, model: string | null | undefined, role: "builder" | "reviewer"): { ok: true; spec: ExactSpec | null } | { ok: false; problem: string } => {
    if (provider == null) return { ok: true, spec: null };
    if (!isProviderId(provider)) return { ok: false, problem: `the task's ${role} choice names unknown provider \`${provider}\`` };
    if (model == null || model === "" || !exactModelId(model)) {
      return { ok: false, problem: `the task's ${role} choice names ${provider} without an exact model id` };
    }
    const valid = validateSpec({ provider, model });
    if (!valid.ok) return { ok: false, problem: `the task's ${role} choice: ${valid.problem}` };
    return { ok: true, spec: { provider, model } };
  };
  const build = check(ref?.builderProvider, ref?.builderModel, "builder");
  if (!build.ok) return build;
  const review = check(ref?.reviewerProvider, ref?.reviewerModel, "reviewer");
  if (!review.ok) return review;
  return { ok: true, choices: { build: build.spec, review: review.spec } };
}

/** A task's pinned pair as an EXACT spec, or the words for why it cannot
 * route: a pin with no model id binds nothing exact. */
export function exactPinOf(provider: string | null, model: string | null, phase: "plan" | "build"): { ok: true; pin: ExactSpec | null } | { ok: false; problem: string } {
  if (provider === null) return { ok: true, pin: null };
  if (!isProviderId(provider)) return { ok: false, problem: `the task's ${phase} pin names unknown provider \`${provider}\`` };
  if (model === null || model === "") {
    return { ok: false, problem: phase === "plan" ? `the plan pin names ${provider} with no exact model — \`task plan <id> --provider ${provider} --model <model>\` names one` : `the task's build pin names ${provider} with no exact model — approvals bind exact routing` };
  }
  // An exact pin is an exact ID: a stored model that is not argv-safe (a
  // leading dash, whitespace, a control byte) files the scope unresolved
  // in words rather than riding into a route or a spawn.
  if (!exactModelId(model)) {
    return { ok: false, problem: `the task's ${phase} pin names ${provider} with a model that is not an exact id — re-pin it with an exact model id` };
  }
  return { ok: true, pin: { provider, model } };
}

/**
 * THE ROUTE A TASK RUNS UNDER, for dispatch and every surface:
 *
 *   approved   — the sealed route when the approval stands (authoritative;
 *                mutable configuration never rewrites it);
 *   proposed   — the WORKING proposed route the next approval would seal;
 *   live       — no scope yet (a plan request): a live recommendation from
 *                the task's own risk, overrides, and pins over today's
 *                configuration;
 *   legacy     — a row PROVEN to predate v47 (no route era): its sealed
 *                profile alone governs the build; plan and review resolve
 *                from configuration at run time, and the surfaces say so;
 *   unreadable — a routed row whose route data is missing, malformed, or
 *                does not verify against its approval, or a task whose
 *                configuration cannot make an exact route: FAIL CLOSED,
 *                with the words. Nothing dispatches on it.
 *
 * `source` says which, so a surface never presents a live recommendation
 * as a sealed term and a runner never runs a legacy road on a routed row.
 */
export type TaskRoute =
  | { kind: "route"; route: PhaseRoute; source: "approved" | "proposed" | "live" }
  | { kind: "legacy"; profile: ExecutionProfile; approved: boolean }
  | { kind: "unreadable"; problem: string };

export function routeOfTask(store: Store, taskId: string, ref: TaskRef | null, now: Date): TaskRoute | null {
  const sealed = store.sealedRouteOf(taskId);
  if (sealed.ok) return { kind: "route", route: sealed.route, source: "approved" };
  const scope = store.getScope(taskId);
  if (scope !== null) {
    if (scope.routeEra == null) {
      const profile = scope.approvedProfile ?? scope.profile ?? null;
      return profile === null ? null : { kind: "legacy", profile, approved: sealed.reason !== "unapproved" && scope.approvedAt !== null && scope.approvedDigest === scope.digest };
    }
    if (sealed.reason === "unreadable") return { kind: "unreadable", problem: sealed.detail };
    const proposed = routeFromJson(scope.proposedRouteJson ?? null);
    if (proposed !== null) return { kind: "route", route: proposed, source: "proposed" };
    return { kind: "unreadable", problem: scope.unresolvedReason ?? "the filed route cannot be read — re-file the scope" };
  }
  const repo = ref?.repo ?? null;
  const overrides = ref === null || ref.routeOverrides === undefined ? [] : ref.routeOverrides;
  if (overrides === null) return { kind: "unreadable", problem: "the task's recorded route overrides cannot be read — clear or re-record them with `task route`" };
  const planPin = exactPinOf(ref?.planProvider ?? null, ref?.planModel ?? null, "plan");
  if (!planPin.ok) return { kind: "unreadable", problem: planPin.problem };
  const buildPin = exactPinOf(ref?.agentProvider ?? null, ref?.agentModel ?? null, "build");
  if (!buildPin.ok) return { kind: "unreadable", problem: buildPin.problem };
  const taskChoices = taskAgentChoicesOf(ref);
  if (!taskChoices.ok) return { kind: "unreadable", problem: taskChoices.problem };
  const candidates = resolveRouteCandidates(store, repo, { plan: planPin.pin, build: buildPin.pin });
  if (!candidates.ok) return { kind: "unreadable", problem: candidates.problem };
  const route = recommendRoute({
    qualityMode: ref?.qualityMode ?? store.qualityDefault().mode,
    evidence: [],
    publication: store.publicationAuthorityOf(repo, now),
    candidates: candidates.candidates,
    overrides,
    pins: { plan: planPin.pin, build: buildPin.pin },
    taskChoices: taskChoices.choices,
    size: ref?.sizing ?? null,
    headroom: store.planHeadroom(now),
  });
  return { kind: "route", route, source: "live" };
}

// ---- exact agent authority (v48) -----------------------------------------

/**
 * THE EXACT AUTHORITY a project's configuration names today: the four-role
 * route work would run under, and the execution profile that restates its
 * build and repair legs exactly. The rubric's evidence needs, the
 * installation's quality default, and the repository's publication
 * authority are the other inputs. A configuration that cannot make an
 * exact, runnable route answers with the words (the recipes preview shows
 * them before any work is created).
 */
export type AgentAuthority =
  | { ok: true; route: PhaseRoute; profile: ExecutionProfile }
  | { ok: false; problem: string };

export function resolveAgentAuthority(store: Store, repo: string, acceptance: readonly AcceptanceCriterion[], now: Date): AgentAuthority {
  const candidates = resolveRouteCandidates(store, repo);
  if (!candidates.ok) return { ok: false, problem: candidates.problem };
  const route = recommendRoute({
    qualityMode: store.qualityDefault().mode,
    evidence: [...new Set(acceptance.flatMap(one => one.evidence))] as RouteEvidenceKind[],
    publication: store.publicationAuthorityOf(repo, now),
    candidates: candidates.candidates,
    overrides: [],
  });
  return authorityForRoute(store, repo, route, candidates.candidates);
}

export function builderResolvesTask(store: Store, ref: TaskRef, scope: Scope, builder: ExactSpec, by: string, now: Date) {
  if (!ref.repo || ref.routeOverrides === null) return false;
  const plan = exactPinOf(ref.planProvider ?? null, ref.planModel ?? null, "plan");
  const build = exactPinOf(ref.agentProvider ?? null, ref.agentModel ?? null, "build");
  const choices = taskAgentChoicesOf(ref);
  if (!plan.ok || !build.ok || !choices.ok) return false;
  const pins = { plan: plan.pin, build: build.pin };
  const candidates = resolveRouteCandidates(store, ref.repo, pins);
  if (!candidates.ok) return false;
  const route = recommendRoute({
    qualityMode: scope.qualityMode ?? "default",
    evidence: [...new Set(scope.acceptance.flatMap(one => one.evidence))] as RouteEvidenceKind[],
    publication: store.publicationAuthorityOf(ref.repo, now),
    candidates: candidates.candidates, pins, taskChoices: choices.choices, size: ref.sizing ?? null, headroom: store.planHeadroom(now),
    overrides: [...(ref.routeOverrides ?? []).filter(one => one.phase !== "build"),
      { phase: "build", provider: builder.provider, model: builder.model, by, at: now.toISOString() }],
  });
  return sameSpec(builder, legOf(route, "build")) && authorityForRoute(store, ref.repo, route, candidates.candidates, ref).ok;
}

function authorityForRoute(store: Store, repo: string, route: PhaseRoute, candidates: RouteCandidates, ref?: TaskRef): AgentAuthority {
  const problems = routeProblems(route);
  if (problems.length > 0) return { ok: false, problem: problems.join("; ") };
  const build = legOf(route, "build");
  const repair = legOf(route, "repair");
  // The repair model rides as a flag only when the leg says more than
  // "the build's own model" — an inheriting repair stays the stable
  // literal "inherit" (= the exact build model), as saveScope files it.
  const inheriting = candidates.repair.routine === null && repair.chosen === "recommended" && repair.tier === "routine" && repair.model === build.model;
  const buildEffort = legEffort(route, "build");
  const repairEffort = legEffort(route, "repair");
  const resolved = resolveScopeProfile(store, repo, ref && { agentProvider: ref.agentProvider, agentModel: ref.agentModel }, {
    ...(ref && { permissionMode: store.orgPolicy().ceiling === "escalated" ? ref.permissionMode ?? store.permissionDefault().mode : "auto" }),
    provider: build.provider,
    model: build.model,
    ...(inheriting ? {} : { repairModel: repair.model }),
    ...(buildEffort === null ? {} : { effort: buildEffort }),
    ...(repairEffort === null ? {} : { repairEffort }),
  });
  if (!resolved.ok) return { ok: false, problem: resolved.problem };
  const repairModel = resolved.profile.repairModel === "inherit" ? resolved.profile.model : resolved.profile.repairModel;
  if (!sameSpec(resolved.profile, build) || repairModel !== repair.model) {
    return { ok: false, problem: `the agent profile (${resolved.profile.provider} · ${resolved.profile.model}, repair ${repairModel}) does not match the route (${build.provider} · ${build.model}, repair ${repair.model})` };
  }
  return { ok: true, route, profile: resolved.profile };
}

// ---- the operator's agent choices (v48) -----------------------------------

/** One agent a surface shows for one role: an exact pair, where it comes
 * from, whether it is the role's current leg, and whether it can be
 * CHOSEN — only a pair the active configuration names for this role is
 * selectable; a current leg the configuration no longer names is shown
 * for what runs today and nothing more. */
export type AgentChoice = ExactSpec & { source: string; current: boolean; selectable: boolean };

/**
 * THE ROLE'S CONFIGURED CHOICES (v48), simple and role-specific: for each
 * role, exactly the exact pairs the active configuration names FOR THAT
 * ROLE — its everyday agent and its strong agent — and nothing borrowed
 * from another role. Repair runs only the build leg's provider (repairs
 * resume the builder's session): its choices are the configured repair
 * rows on that provider plus the build role's own configured agents on
 * it, so an operator can keep repairs on the builder without naming a
 * repair row. Gemini never reviews. Nothing is typed free-hand and
 * nothing unconfigured is selectable: an approval binds an exact agent
 * the operator named once, in configuration.
 *
 * The role's CURRENT leg rides along marked `current`; when the
 * configuration no longer names it (a stale override, a routine's pin)
 * it is display-only — `selectable: false` — so a surface can say what
 * runs today without offering to re-pick it. Empty when the
 * configuration cannot make exact candidates at all; the surface then
 * says so instead of guessing.
 */
export function agentChoicesFor(store: Store, repo: string | null, route: PhaseRoute | null, includeReviewer = false): Record<Phase, AgentChoice[]> {
  const empty: Record<Phase, AgentChoice[]> = { plan: [], build: [], repair: [], review: [] };
  const candidates = resolveRouteCandidates(store, repo);
  if (!candidates.ok) return empty;
  const buildProvider = route === null ? candidates.candidates.build.routine.provider : legOf(route, "build").provider;
  const configuredFor = (phase: Phase): RouteCandidate[] => {
    const tiers = candidates.candidates[phase];
    const everyOf = (one: RouteCandidates["build"]): (RouteCandidate | null)[] => [
      one.light ?? null,
      one.routine,
      one.strong,
      ...Object.values(one.alternates ?? {}).flatMap(list => [...(list ?? [])]),
    ];
    const own: (RouteCandidate | null)[] = phase === "repair"
      ? [tiers.routine, tiers.strong, ...everyOf(candidates.candidates.build)]
      : everyOf(candidates.candidates[phase]);
    const out: RouteCandidate[] = [];
    for (const one of own) {
      if (one === null || out.some(seen => sameSpec(seen, one))) continue;
      // One rule with the dispatcher (phaseBar): a gemini reviewer or a builds-only planner is never offered.
      if (phaseBar(phase, one.provider) !== null) continue;
      if (phase === "repair" && one.provider !== buildProvider) continue;
      if (phase === "review" && !validateTaskAgentChoice(store, repo, "reviewer", `${one.provider}:${one.model}`).ok) continue;
      if (!validateSpec({ provider: one.provider, model: one.model }).ok) continue;
      out.push(one);
    }
    return out;
  };
  const out: Record<Phase, AgentChoice[]> = { plan: [], build: [], repair: [], review: [] };
  for (const phase of PHASES) {
    if (phase === "review" && !includeReviewer) continue;
    const current = route === null ? null : legOf(route, phase);
    const offered = configuredFor(phase).map(one => ({ provider: one.provider, model: one.model, source: one.source, current: current !== null && sameSpec(current, one), selectable: true }));
    if (current !== null && !offered.some(one => sameSpec(one, current))) {
      offered.push({ provider: current.provider, model: current.model, source: "this task's current agent — not in today's configuration", current: true, selectable: false });
    }
    out[phase] = offered;
  }
  return out;
}

/** Display name of the agent that will run (or is running) a task's automatic review (e.g. "Codex", "Claude"), matching
 * build-review.ts's exact resolution order: live reviewer run, sealed review leg, then review phase config. Returns null
 * when no valid reviewer resolves so callers fall back to "the automatic review". */
export function reviewAgentName(store: Store, taskId: string, repo: string | null, reviewerRunId?: number | null): string | null {
  try {
    if (reviewerRunId != null) {
      const run = store.getRun(reviewerRunId);
      if (run !== null) return providerName(run.provider);
    }
    const sealed = store.sealedRouteOf(taskId);
    if (sealed.ok) {
      const leg = legOf(sealed.route, "review");
      if (leg.problem === null) return providerName(leg.provider);
    }
    const ref = store.lookupRef(taskId);
    const reviewRef = ref === null ? undefined : { agentProvider: null, agentModel: null, reviewerProvider: ref.reviewerProvider ?? null, reviewerModel: ref.reviewerModel ?? null };
    const resolved = resolvePhaseAgent(store, "review", repo, {}, reviewRef);
    return resolved.ok ? providerName(resolved.spec.provider) : null;
  } catch {
    return null;
  }
}
