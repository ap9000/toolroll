/**
 * Settings → Models, the one write path (docs/plans/spend-dashboard.md, slice 3): which model each role uses at the
 * installation or one project, changed in one transaction, ledgered before → after per row (clears included), and
 * never touching sealed work. Presets (D5: "Sized by job", "Opus for everything") and "Switch to it" are changes like
 * any other: their exact diff is shown first and the apply carries its digest.
 *
 * Model choices apply to NEW filings only. Nothing here reads or writes a scope, its approved profile or digest, a run
 * route, an approval, a mode's terms, or a routine's or standing order's pin: those were sealed at filing.
 */
import { createHash } from "node:crypto";
import { buildsOnly } from "./acp-agents.js";
import { currentLocalOwner, localActNow, localModeOn, localOwnerInFlight, localOwnerStandsNow } from "./local-owner.js";
import { INSTALLATION_SCOPE, resolvePhaseAgent, resolveRouteCandidates } from "./agentconfig.js";
import { seenModels, type SeenModel } from "./model-catalog.js";
import { sessionStandsIn } from "./install-mode.js";
import { ownerMode } from "./owner-mode.js";
import { exactModelId, recommendRoute, routeProblems, type EarnedRule, type PhaseRoute, type RouteCandidates } from "./phase-routing.js";
import { liveEarnedRules } from "./route-store.js";
import { isProviderId, validateSpec } from "./provider.js";
import type { Store } from "./store.js";

export type SlotPhase = "plan" | "build" | "repair" | "review";
type SlotTier = "routine" | "light" | "strong";
export type Slot = { phase: SlotPhase; tier: SlotTier };
export type Pair = { provider: string; model: string | null };
/** One row to set (an exact pair) or clear (null). */
/** A model is null only on the command line's `config set <phase> --provider p` (its harness default). */
export type ModelChange = { slot: Slot; to: { provider: string; model: string | null } | null };

/** Every row the editor owns, in the order the page and the diff show them. Alternates (`--also`) and the strong
 * repair row stay CLI-only; presets clear the strong repair row so repairs follow the builder. */
export const SLOTS: readonly Slot[] = Object.freeze([
  { phase: "plan", tier: "routine" }, { phase: "plan", tier: "strong" },
  { phase: "build", tier: "light" }, { phase: "build", tier: "routine" }, { phase: "build", tier: "strong" },
  { phase: "repair", tier: "routine" }, { phase: "review", tier: "routine" }, { phase: "review", tier: "strong" },
]);

/** Every row the write path accepts: the editor's, plus the strong repair row the CLI also sets. */
export const ALL_SLOTS: readonly Slot[] = Object.freeze([
  ...SLOTS.slice(0, 6), { phase: "repair", tier: "strong" }, ...SLOTS.slice(6),
] as Slot[]);
const order = (slot: Slot): number => ALL_SLOTS.findIndex(one => one.phase === slot.phase && one.tier === slot.tier);

export const slotKey = (slot: Slot): string => slot.tier === "routine" ? slot.phase : `${slot.phase}-${slot.tier}`;

/** The role in plain words. */
export function slotWords(slot: Slot): string {
  if (slot.phase === "build") return slot.tier === "light" ? "Builder for small tasks" : slot.tier === "strong" ? "Builder for large or risky tasks" : "Builder for routine tasks";
  if (slot.phase === "plan") return slot.tier === "strong" ? "Planner for large or risky tasks" : "Planner";
  const role = slot.phase === "repair" ? "Repair" : "Reviewer";
  return slot.tier === "strong" ? `${role} for large or risky tasks` : role;
}

export function rowAt(store: Store, scope: string, slot: Slot): Pair | null {
  const row = slot.tier === "routine" ? store.phaseConfig(scope, slot.phase) : store.phaseTierConfig(scope, slot.phase, slot.tier);
  return row === null ? null : { provider: row.provider, model: row.model };
}

const samePair = (a: Pair | null, b: Pair | null): boolean => a === null || b === null ? a === b : a.provider === b.provider && a.model === b.model;
const sha = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Every value the editor shows for a scope: its own rows and, for a project, the installation rows it inherits, and
 * the alternates described in words. A change to any of them makes an open form stale. */
export function stateDigest(store: Store, scope: string): string {
  const rows = (one: string) => ({
    slots: ALL_SLOTS.map(slot => [slotKey(slot), rowAt(store, one, slot)]),
    also: store.listPhaseTierAlternates(one).map(row => [row.phase, row.tier, row.provider, row.model]),
  });
  return sha({ scope, installation: rows(INSTALLATION_SCOPE), project: scope === INSTALLATION_SCOPE ? null : rows(scope) });
}

export type DiffRow = { slot: Slot; before: Pair | null; after: Pair | null };
/** What a preview showed: the scope and every row's before → after. Bound into the apply, so a row that moved in
 * between, or a change the preview never showed, is refused. */
function diffDigest(scope: string, diff: readonly DiffRow[]): string {
  return sha({ scope, diff: diff.map(row => [slotKey(row.slot), row.before, row.after]) });
}
/** A preview read from ONE snapshot: the rows it moves, what a cleared project row would inherit, and both digests
 * the apply must match. */
export function previewModelChange(store: Store, scope: string, change: readonly ModelChange[]): { rows: (DiffRow & { inherited: Pair | null })[]; state: string; change: string } {
  return store.transact(() => {
    const diff = diffOf(store, scope, change);
    return {
      rows: diff.map(row => ({ ...row, inherited: scope === INSTALLATION_SCOPE ? null : rowAt(store, INSTALLATION_SCOPE, row.slot) })),
      state: stateDigest(store, scope), change: diffDigest(scope, diff),
    };
  });
}
/** The rows this change really moves (a set to the value already there is no change). */
function diffOf(store: Store, scope: string, change: readonly ModelChange[]): DiffRow[] {
  return ALL_SLOTS.flatMap(slot => {
    const wanted = change.find(one => slotKey(one.slot) === slotKey(slot));
    if (wanted === undefined) return [];
    const before = rowAt(store, scope, slot);
    const after = wanted.to === null ? null : { provider: wanted.to.provider, model: wanted.to.model };
    return samePair(before, after) ? [] : [{ slot, before, after }];
  });
}

// ---- presets (owner decision D5, 2026-10-31; plan-v2 §Slice B #7) -----------

export const OPUS = "claude-opus-5-5";
export const SONNET = "claude-sonnet-5-5";
export const HAIKU = "claude-haiku-5-5";
export const GEMINI_NEON = "gemini-4-neon";
/** Codex's exact ids for its presets: the frontier model plans, reviews and builds large or risky work, the workhorse
 * builds routine work, the small model builds small work (the ids Codex lists as of 2026-11). */
export const CODEX_FRONTIER = "gpt-6-astra";
export const CODEX_WORKHORSE = "gpt-6-sol";
export const CODEX_SMALL = "gpt-6-luna";
export type PresetName = "sized" | "opus" | "team";
export type PresetRow = { provider: string; model: string } | null;
const claudeRow = (model: string): { provider: string; model: string } => ({ provider: "claude", model });
export const PRESETS: Record<PresetName, { label: string; words: string; rows: Record<string, PresetRow> }> = {
  sized: {
    label: "Sized by job",
    words: "Small tasks build on Haiku 5.5, routine tasks on Sonnet 5.5, large or risky tasks on Opus 5.5. Planning and review always use Opus 5.5.",
    rows: {
      plan: claudeRow(OPUS), "plan-strong": claudeRow(OPUS),
      "build-light": claudeRow(HAIKU), build: claudeRow(SONNET), "build-strong": claudeRow(OPUS),
      repair: null, "repair-strong": null,
      review: claudeRow(OPUS), "review-strong": claudeRow(OPUS),
    },
  },
  opus: {
    label: "Opus for everything",
    words: "Every task plans, builds and is reviewed on Opus 5.5, whatever its size.",
    rows: {
      plan: claudeRow(OPUS), "plan-strong": claudeRow(OPUS),
      "build-light": claudeRow(OPUS), build: claudeRow(OPUS), "build-strong": claudeRow(OPUS),
      repair: null, "repair-strong": null,
      review: claudeRow(OPUS), "review-strong": claudeRow(OPUS),
    },
  },
  team: {
    label: "Team",
    words: "Opus plans → Gemini Neon builds → Codex reviews. Claude Opus 5.5 plans, Gemini 4 Neon builds every size, repairs follow each builder, and Codex reviews.",
    rows: {
      plan: claudeRow(OPUS), "plan-strong": claudeRow(OPUS),
      "build-light": { provider: "antigravity", model: GEMINI_NEON },
      build: { provider: "antigravity", model: GEMINI_NEON },
      "build-strong": { provider: "antigravity", model: GEMINI_NEON },
      repair: null, "repair-strong": null,
      review: { provider: "codex", model: CODEX_FRONTIER },
      "review-strong": { provider: "codex", model: CODEX_FRONTIER },
    },
  },
};
export const DEFAULT_PRESET: PresetName = "sized";
export const isPresetName = (value: string | null): value is PresetName => value === "sized" || value === "opus" || value === "team";

/** A preset as a change: every slot, exact ids, never an alias. Repair rows are cleared so repairs follow the builder
 * of each size; at a project scope, if the installation has an inherited repair row on another provider, this overrides
 * that project repair row with the preset's builder so the project stays valid in one transaction. */
export function presetChange(name: PresetName, context?: { store: Store; scope: string }): ModelChange[] {
  const rows = PRESETS[name].rows;
  return ALL_SLOTS.map(slot => {
    if (slot.phase === "repair") {
      if (context !== undefined && context.scope !== INSTALLATION_SCOPE) {
        const inherited = rowAt(context.store, INSTALLATION_SCOPE, slot);
        const builder = (slot.tier === "strong" ? rows["build-strong"] : rows["build"]) ?? rows["build"] ?? null;
        if (inherited !== null && builder !== null && inherited.provider !== builder.provider) {
          return { slot, to: { provider: builder.provider, model: builder.model } };
        }
      }
      return { slot, to: null };
    }
    const row = rows[slotKey(slot)] ?? null;
    return { slot, to: row === null ? null : { provider: row.provider, model: row.model } };
  });
}

/** The routes a task filed now would get at a scope, for every size and demand that picks a tier (inheritance,
 * review following the planner, and repair following each size's builder included), or the words for why none can. */
const ROUTE_CASES: readonly { label: string; size: "small" | "medium" | "large"; risky: boolean; strict: boolean }[] = Object.freeze([
  { label: "small", size: "small", risky: false, strict: false }, { label: "routine", size: "medium", risky: false, strict: false },
  { label: "large", size: "large", risky: false, strict: false }, { label: "risky", size: "small", risky: true, strict: false },
  { label: "strict", size: "medium", risky: false, strict: true },
]);
export function effectiveRoutes(store: Store, repo: string | null, options: { rules?: readonly EarnedRule[] | false } = {}): { ok: true; routes: { label: string; route: PhaseRoute }[] } | { ok: false; problem: string } {
  const candidates = resolveRouteCandidates(store, repo);
  if (!candidates.ok) return { ok: false, problem: candidates.problem };
  // A project's live earned rules route its eligible small and routine tasks (the one precedence order,
  // phase-routing.ts selectBuildLeg); `rules: false` asks for the configured rows alone.
  const rules = options.rules === false ? [] : options.rules ?? liveEarnedRules(store, repo);
  return { ok: true, routes: routesOf(candidates.candidates, rules) };
}
/** Every size's and demand's route over these candidates, with a project's earned rules where they apply. (A build
 * moved to another provider for plan headroom takes its repairs with it, so that move can't break a repair; a tier
 * whose only candidate is another provider's is its primary here, and checked.) */
function routesOf(candidates: RouteCandidates, rules: readonly EarnedRule[] = []): { label: string; route: PhaseRoute }[] {
  const routes = ROUTE_CASES.map(one => ({ label: one.label, route: recommendRoute({ qualityMode: one.strict ? "strict" : "default", evidence: [], publication: "none",
    candidates, overrides: [], size: { size: one.size, risky: one.risky, source: "heuristic", reason: "" },
    earned: rules.length === 0 ? null : { rules, release: false, protected: false } }) }));
  return routes;
}

/** Which preset a scope's EFFECTIVE configuration matches (what each size would really run, inherited rows
 * included), or null ("a custom set"). */
export function presetInUse(store: Store, scope: string): PresetName | null {
  // The configured rows, not a project's earned rules: a rule never edits the owner's Models rows.
  const effective = effectiveRoutes(store, scope === INSTALLATION_SCOPE ? null : scope, { rules: false });
  if (!effective.ok) return null;
  const legs = (label: string) => effective.routes.find(one => one.label === label)!.route.legs;
  const leg = (label: string, phase: string) => legs(label).find(one => one.phase === phase);
  const want = (rows: Record<string, PresetRow>, label: string, phase: "plan" | "build" | "review"): PresetRow => {
    if (phase === "build") {
      if (label === "small") return rows["build-light"] ?? rows["build"] ?? null;
      if (label === "routine") return rows["build"] ?? null;
      return rows["build-strong"] ?? rows["build"] ?? null;
    }
    if (label === "small" || label === "routine") return rows[phase] ?? null;
    return rows[`${phase}-strong`] ?? rows[phase] ?? null;
  };
  for (const name of ["sized", "opus", "team"] as const) {
    const rows = PRESETS[name].rows;
    const fits = ROUTE_CASES.every(one => {
      const build = leg(one.label, "build"), repair = leg(one.label, "repair"), plan = leg(one.label, "plan"), review = leg(one.label, "review");
      const wb = want(rows, one.label, "build"), wp = want(rows, one.label, "plan"), wr = want(rows, one.label, "review");
      return wb !== null && wp !== null && wr !== null
        && build?.provider === wb.provider && build.model === wb.model
        && repair?.provider === build.provider && repair.model === build.model
        && plan?.provider === wp.provider && plan.model === wp.model
        && review?.provider === wr.provider && review.model === wr.model;
    });
    if (fits) return name;
  }
  return null;
}

/** "Switch to it": every row at this scope that names `from` names `to` instead. */
export function switchChange(store: Store, scope: string, from: string, to: string): ModelChange[] {
  return SLOTS.flatMap(slot => {
    const row = rowAt(store, scope, slot);
    return row !== null && row.provider === "claude" && row.model === from ? [{ slot, to: { provider: "claude", model: to } }] : [];
  });
}

const FAMILY = /^claude-(opus|sonnet|haiku|fable)-/;
/** For each exact Claude id this scope uses, the newest model of its family the watch has seen, when that is newer. */
export function newerModels(store: Store, scope: string): { from: string; to: SeenModel; slots: Slot[] }[] {
  const seen = seenModels(store, "claude");
  const used = new Map<string, Slot[]>();
  for (const slot of SLOTS) {
    const row = rowAt(store, scope, slot);
    if (row?.provider === "claude" && row.model !== null && FAMILY.test(row.model)) used.set(row.model, [...used.get(row.model) ?? [], slot]);
  }
  return [...used].flatMap(([from, slots]) => {
    const family = FAMILY.exec(from)![1];
    const current = seen.find(one => one.id === from) ?? null;
    const newest = seen.filter(one => one.id.startsWith(`claude-${family}-`) && one.releasedAt !== null)
      .sort((a, b) => (b.releasedAt ?? "").localeCompare(a.releasedAt ?? ""))[0];
    if (newest === undefined || newest.id === from || !exactModelId(newest.id)) return [];
    if (current !== null && current.releasedAt !== null && newest.releasedAt! <= current.releasedAt) return [];
    return [{ from, to: newest, slots }];
  });
}

// ---- the one write path ------------------------------------------------------

/** Who is acting, proved by the caller's own step-up, and re-proved here inside the transaction: the same account,
 * still active, still an unrestricted instance operator, at the credential generation the proof was made under, on a
 * session (or local CLI login) that is still live. */
export type ModelAuthority = {
  actor: string;
  /** The credential generation the proof was checked against (read before the proof, never after). */
  generation: number;
  /** How the person proved it (scope.ts AuthMethod): a Passwordless session or remembered CLI login stands only while
   * Passwordless is still on, and is re-checked here. */
  method: string;
  live: () => boolean;
};
const PERSON_PROOFS = new Set(["password-now", "sso-now", "session", "cli-login"]);
export type ApplyInput = {
  scope: string;
  change: readonly ModelChange[];
  /** The state a page showed, and (for a preview) the exact change it showed; null on the command line, which shows
   * nothing before it writes. */
  expected: { state: string; change?: string } | null;
  /** The console: exact ids only. The CLI may also name a floating name, or a routine row with no model. The
   * resulting configuration is checked the same way for both. */
  strict: boolean;
  knownProject: (repo: string) => boolean;
  /** The command line's other rows, under the same proof, target and result checks: another provider's candidate on
   * a tier (`--also`), and removing a light planner left from before light became build-only. */
  extra?: readonly ExtraWrite[];
  /** When true, switching the routine or strong builder to provider X also moves routine repair (and repair-strong for
   * the strong tier, or when no strong builder is set) onto X in the same transaction, keeping a repair model only when
   * it already belongs to X. */
  followRepair?: boolean;
};
type RepairFollow = { slot: Slot; to: Pair | null; effective: Pair };
export type ExtraWrite =
  | { kind: "also-set"; phase: "plan" | "build"; tier: SlotTier; provider: string; model: string }
  | { kind: "also-clear"; phase: "plan" | "build"; tier: SlotTier; provider: string | null }
  | { kind: "legacy-light-clear"; phase: SlotPhase };
type ApplyRefusal = { ok: false; reason: "authority" | "unknown-project" | "stale" | "invalid"; problem: string };
export type ApplyResult = { ok: true; diff: DiffRow[]; unresolved: string | null; extra: number; repairFollowed?: RepairFollow[] } | ApplyRefusal;

class Refused extends Error { constructor(readonly refusal: ApplyRefusal) { super(refusal.problem); } }

/** Why one row can't be written as asked, or null. */
function rowProblem(change: ModelChange, strict: boolean): string | null {
  const { slot, to } = change;
  if (order(slot) < 0) return "Only the builder has a small-task model.";
  if (to === null) return null;
  if (!isProviderId(to.provider)) return `${slotWords(slot)}: choose a known provider.`;
  const valid = validateSpec({ provider: to.provider, model: to.model });
  if (!valid.ok) return `${slotWords(slot)}: ${valid.problem}`;
  if (to.model === null && (strict || slot.tier !== "routine")) return `${slotWords(slot)}: choose an exact model.`;
  if (to.model !== null && !exactModelId(to.model)) return `${slotWords(slot)}: choose an exact model.`;
  if ((slot.phase === "plan" || slot.phase === "review") && buildsOnly(to.provider)) return `${slotWords(slot)}: this agent builds and repairs only. Choose Claude or Codex.`;
  if (strict && slot.phase === "review" && to.provider === "gemini") return "Gemini cannot review yet. Choose Claude or Codex.";
  return null;
}

/** Projects with rows of their own: an installation change reaches them through inheritance. */
function projectsWithRows(store: Store): string[] {
  return (store.handle.prepare(`SELECT scope FROM phase_config WHERE scope != ? UNION SELECT scope FROM phase_tier_config WHERE scope != ?
    UNION SELECT scope FROM phase_tier_alternate WHERE scope != ? ORDER BY scope`).all(INSTALLATION_SCOPE, INSTALLATION_SCOPE, INSTALLATION_SCOPE) as { scope: string }[]).map(one => String(one.scope));
}

export type ScopeCheck = { kind: "ok" } | { kind: "incomplete" | "invalid"; problem: string };
/**
 * Whether tasks can be filed at a scope with its resulting configuration. INCOMPLETE: a role has no exact model yet
 * (setup in progress; saved, and said). INVALID: something set can't run: an unknown provider, an ineligible reviewer,
 * or a route of any size or demand (small, routine, large, risky, strict) whose repair can't resume its builder,
 * inherited rows included. An invalid result is never saved.
 */
export function checkScope(store: Store, repo: string | null, options: { rules?: readonly EarnedRule[] } = {}): ScopeCheck {
  const build = resolvePhaseAgent(store, "build", repo, {});
  if (!build.ok) return { kind: "invalid", problem: build.problem };
  const plan = resolvePhaseAgent(store, "plan", repo, {});
  if (!plan.ok) return { kind: "invalid", problem: plan.problem };
  // Every live earned rule's route is checked with the configured ones (results routing): a rule's builder must
  // share any configured repair row's provider, since repairs resume the builder's session. `rules` is the set to
  // check (an acceptance adds its candidate rule); by default the project's live rules.
  const rules = options.rules ?? liveEarnedRules(store, repo);
  const repairRow = (repo === null ? null : store.phaseConfig(repo, "repair")) ?? store.phaseConfig(INSTALLATION_SCOPE, "repair");
  for (const rule of rules) {
    if (repairRow !== null && repairRow.provider !== rule.provider) return { kind: "invalid", problem: `Repairs must use the builder's provider (${rule.provider}): an earned rule builds ${rule.cohortSize === "small" ? "small" : "routine"} tasks on it.` };
  }
  // The reviewer is not checked here: an unset reviewer follows the planner, and routing deliberately never lets a
  // reviewer setting stop a task from planning or building (agentconfig.ts resolveRouteCandidates; that leg never
  // runs). So a Gemini planner with no reviewer of its own stays a valid configuration. A reviewer row written here is
  // still refused when an ACP agent, and in the editor when Gemini (rowProblem).
  const repair = (repo === null ? null : store.phaseConfig(repo, "repair")) ?? store.phaseConfig(INSTALLATION_SCOPE, "repair");
  if (repair !== null && repair.provider !== build.spec.provider) return { kind: "invalid", problem: `Repairs must use the builder's provider (${build.spec.provider}).` };
  // What is configured is checked first, with a stand-in for any role that has no model yet, so a missing planner
  // never hides a repair that can't resume its builder: every size's and demand's route, inherited rows included.
  const standIn = (spec: { provider: string; model: string | null }) => isProviderId(spec.provider) ? { provider: spec.provider, model: spec.model ?? "not-chosen-yet" } : null;
  const configured = resolveRouteCandidates(store, repo, { plan: standIn(plan.spec), build: standIn(build.spec) });
  if (!configured.ok) return { kind: /has no exact model/.test(configured.problem) ? "incomplete" : "invalid", problem: configured.problem };
  for (const route of routesOf(configured.candidates, rules)) {
    const problems = routeProblems(route.route);
    if (problems.length > 0) return { kind: "invalid", problem: `${route.label} tasks: ${problems[0]}` };
  }
  const effective = effectiveRoutes(store, repo, { rules });
  if (!effective.ok) return { kind: /has no exact model/.test(effective.problem) ? "incomplete" : "invalid", problem: effective.problem };
  return { kind: "ok" };
}
/** A resolver's words for a browser: what is wrong, never a terminal command to fix it. */
export function browserWords(problem: string): string {
  const said = problem.split(" — ")[0]!.replace(/`[^`]*`/g, "").replace(/\s+([:;,.])/g, "$1").replace(/\s{2,}/g, " ").trim();
  return said.length === 0 ? "This choice can't run." : `${said.charAt(0).toUpperCase()}${said.slice(1)}${/[.!?]$/.test(said) ? "" : "."}`;
}

const pairWords = (pair: Pair | null): string => pair === null ? "not set" : `${pair.provider} · ${pair.model ?? "its default model"}`;
const ACTION_OF = (slot: Slot): string => slot.tier === "routine" ? `agent for ${slot.phase} changed` : `${slot.tier} agent for ${slot.phase} changed`;

/**
 * Apply one change in ONE transaction: re-prove the actor, check the target and that nothing moved since the person
 * looked, check every row, write every set and clear, check the resulting configuration (no scope it reaches, the
 * target or a project inheriting from it, may stop resolving), and ledger before → after for each row. Any refusal
 * rolls everything back: a preset that fails on its last row writes nothing.
 */
export function applyModelChoices(store: Store, input: ApplyInput, authority: ModelAuthority, now: Date): ApplyResult {
  try {
    return store.transact(() => {
      // A savepoint, so a refusal rolls back these writes even inside a caller's transaction (project setup).
      store.handle.exec("SAVEPOINT model_choices");
      try {
        const result = applyLocked(store, input, authority, now);
        store.handle.exec("RELEASE model_choices");
        return result;
      } catch (error) {
        store.handle.exec("ROLLBACK TO model_choices");
        store.handle.exec("RELEASE model_choices");
        throw error;
      }
    });
  } catch (error) {
    if (error instanceof Refused) return error.refusal;
    throw error;
  }
}

function withRepairFollowing(store: Store, scope: string, change: readonly ModelChange[]): { change: ModelChange[]; followed: RepairFollow[] } {
  const out = [...change];
  const followed: RepairFollow[] = [];
  const planned = (slot: Slot): Pair | null => {
    const idx = out.findIndex(one => slotKey(one.slot) === slotKey(slot));
    return idx >= 0 ? out[idx]!.to : rowAt(store, scope, slot);
  };
  const effectiveBefore = (slot: Slot): Pair | null => {
    const own = rowAt(store, scope, slot);
    if (own !== null) return own;
    return scope === INSTALLATION_SCOPE ? null : rowAt(store, INSTALLATION_SCOPE, slot);
  };
  const effective = (slot: Slot): Pair | null => {
    const own = planned(slot);
    if (own !== null) return own;
    return scope === INSTALLATION_SCOPE ? null : rowAt(store, INSTALLATION_SCOPE, slot);
  };
  const upsert = (slot: Slot, to: Pair | null, effectivePair: Pair) => {
    const idx = out.findIndex(one => slotKey(one.slot) === slotKey(slot));
    if (idx >= 0) out[idx] = { slot, to };
    else out.push({ slot, to });
    followed.push({ slot, to, effective: effectivePair });
  };

  const buildSlot: Slot = { phase: "build", tier: "routine" };
  const buildStrongSlot: Slot = { phase: "build", tier: "strong" };
  const repairSlot: Slot = { phase: "repair", tier: "routine" };
  const repairStrongSlot: Slot = { phase: "repair", tier: "strong" };

  const beforeRoutine = effectiveBefore(buildSlot);
  const beforeStrong = effectiveBefore(buildStrongSlot);
  const effBuildRoutine = effective(buildSlot);
  const effBuildStrong = effective(buildStrongSlot);

  const builderProviderChanged =
    (beforeRoutine?.provider ?? "claude") !== (effBuildRoutine?.provider ?? "claude")
    || (beforeStrong?.provider ?? null) !== (effBuildStrong?.provider ?? null);
  const repairExplicitlyChanged =
    !samePair(rowAt(store, scope, repairSlot), planned(repairSlot))
    || !samePair(rowAt(store, scope, repairStrongSlot), planned(repairStrongSlot));

  // If no builder moved providers and the caller explicitly edited a repair row, leave their choice for validation
  // rather than silently undoing an invalid cross-provider repair edit.
  if (!builderProviderChanged && repairExplicitlyChanged) {
    return { change: out, followed };
  }

  // 1. Reconcile routine repair against the effective resulting routine builder (including unchanged or inherited).
  const buildRoutine = effBuildRoutine ?? { provider: "claude", model: null };
  {
    const X = buildRoutine.provider;
    const effRepair = effective(repairSlot);
    if (effRepair !== null && effRepair.provider !== X) {
      const inheritedRepair = scope === INSTALLATION_SCOPE ? null : rowAt(store, INSTALLATION_SCOPE, repairSlot);
      const target: Pair | null = inheritedRepair !== null && inheritedRepair.provider !== X
        ? { provider: X, model: buildRoutine.model }
        : null;
      const effAfter: Pair = target ?? (inheritedRepair !== null && inheritedRepair.provider === X ? inheritedRepair : buildRoutine);
      upsert(repairSlot, target, effAfter);
    }
  }

  // 2. Reconcile repair-strong against the effective resulting strong builder (or routine builder when no strong
  //    builder is configured), even when that builder is unchanged or inherited from the installation.
  const strongBuilder = effBuildStrong ?? effBuildRoutine;
  if (strongBuilder !== null) {
    const Xs = strongBuilder.provider;
    const effRepairStrong = effective(repairStrongSlot);
    const effRepairRoutine = effective(repairSlot);
    const inheritedRepairStrong = scope === INSTALLATION_SCOPE ? null : rowAt(store, INSTALLATION_SCOPE, repairStrongSlot);
    if (effRepairStrong !== null && effRepairStrong.provider !== Xs) {
      const fallbackProvider = inheritedRepairStrong !== null ? inheritedRepairStrong.provider : effRepairRoutine?.provider ?? null;
      const needsExplicit = fallbackProvider !== null && fallbackProvider !== Xs;
      const target: Pair | null = needsExplicit && strongBuilder.model !== null
        ? { provider: Xs, model: strongBuilder.model }
        : null;
      const effAfter: Pair = target
        ?? (inheritedRepairStrong !== null && inheritedRepairStrong.provider === Xs ? inheritedRepairStrong
          : effRepairRoutine !== null && effRepairRoutine.provider === Xs ? effRepairRoutine
          : strongBuilder);
      upsert(repairStrongSlot, target, effAfter);
    } else if (effRepairStrong === null && effRepairRoutine !== null && effRepairRoutine.provider !== Xs && strongBuilder.model !== null) {
      // No strong repair row exists, so large/risky tasks would fall back to routine repair on another provider.
      // Write an explicit repair-strong row on the effective strong builder's provider.
      const target: Pair = { provider: Xs, model: strongBuilder.model };
      upsert(repairStrongSlot, target, target);
    }
  }

  return { change: out, followed };
}

/** Re-verify instance-operator authority inside the write transaction (used by model saves and Secure-mode re-routes). */
export function verifyModelAuthority(store: Store, authority: ModelAuthority, now: Date = new Date()): boolean {
  const account = store.accountOf(authority.actor);
  // A local owner (the terminal workbench's session) stands only on a solo install, acting now as exactly
  // `change-models`, re-read here inside this transaction (local-owner.ts localActNow): never any other act, never
  // a team install's local sign-in.
  const local = authority.method === "local-owner" ? localActNow(store, "change-models") : null;
  const standsNow = authority.method === "local-owner"
    ? local !== null && local.account === authority.actor && ownerMode(store, now) === "fast"
    : PERSON_PROOFS.has(authority.method) && ((authority.method !== "session" && authority.method !== "cli-login") || sessionStandsIn(store));
  return account !== null && account.revokedAt === null && account.generation === authority.generation && store.isInstanceOperator(authority.actor) && authority.live() && standsNow;
}

function applyLocked(store: Store, input: ApplyInput, authority: ModelAuthority, now: Date): { ok: true; diff: DiffRow[]; unresolved: string | null; extra: number; repairFollowed?: RepairFollow[] } {
  {
    {
      if (!verifyModelAuthority(store, authority, now)) {
        throw new Refused({ ok: false, reason: "authority", problem: "Only an instance operator, signed in now, can change models." });
      }
      const scope = input.scope;
      if (scope !== INSTALLATION_SCOPE && !input.knownProject(scope)) throw new Refused({ ok: false, reason: "unknown-project", problem: "That isn't a project here." });
      // A page's form or preview: refused when what it showed moved since. The command line shows nothing first
      // (`expected: null`): its change applies to the rows as they stand inside this transaction, and the result is
      // checked below against exactly those rows, so concurrent command-line writers serialize instead of refusing.
      if (input.expected !== null) {
        if (stateDigest(store, scope) !== input.expected.state) throw new Refused({ ok: false, reason: "stale", problem: "Models changed since this page loaded. Nothing was saved. Review the current choices and try again." });
        if (input.expected.change !== undefined && diffDigest(scope, diffOf(store, scope, input.change)) !== input.expected.change) throw new Refused({ ok: false, reason: "stale", problem: "This change is not the one you reviewed. Nothing was saved." });
      }
      const keys = input.change.map(one => slotKey(one.slot));
      if (new Set(keys).size !== keys.length) throw new Refused({ ok: false, reason: "invalid", problem: "Each role can change once per save." });
      for (const one of input.change) {
        const problem = rowProblem(one, input.strict);
        if (problem !== null) throw new Refused({ ok: false, reason: "invalid", problem });
      }
      const { change, followed } = input.followRepair ? withRepairFollowing(store, scope, input.change) : { change: input.change, followed: [] };
      for (const one of change) {
        const problem = rowProblem(one, input.strict);
        if (problem !== null) throw new Refused({ ok: false, reason: "invalid", problem });
      }
      const affected: (string | null)[] = scope === INSTALLATION_SCOPE ? [null, ...projectsWithRows(store)] : [scope];
      const before = new Map(affected.map(repo => [repo, checkScope(store, repo).kind]));
      const diff = diffOf(store, scope, change);
      const repo = scope === INSTALLATION_SCOPE ? null : scope;
      for (const row of diff) {
        const { slot, after } = row;
        if (slot.tier === "routine") {
          // setPhaseConfig keeps its own before → after entry.
          if (after !== null) { store.setPhaseConfig(scope, slot.phase, after.provider, after.model, authority.actor, now); continue; }
          store.clearPhaseConfig(scope, slot.phase);
        } else if (after !== null) {
          store.setPhaseTierConfig(scope, slot.phase, slot.tier, after.provider, after.model, authority.actor, now);
        } else {
          store.clearPhaseTierConfig(scope, slot.phase, slot.tier);
        }
        store.recordAction({ at: now.toISOString(), actor: authority.actor, repo, taskId: null, runId: null, action: ACTION_OF(slot), outcome: "changed", source: "policy", detail: `${pairWords(row.before)} → ${pairWords(after)}` });
      }
      let extra = 0;
      for (const op of input.extra ?? []) extra += extraWrite(store, scope, repo, op, authority.actor, now);
      // INVALID is never saved, for the target or any project inheriting from it. INCOMPLETE (a role with no exact
      // model yet) is saved and said for the target; another project that could file tasks before must still.
      let unresolved: string | null = null;
      for (const target of affected) {
        const checked = checkScope(store, target);
        if (checked.kind === "ok") continue;
        const where = target === repo ? "" : `${target} would stop working: `;
        if (checked.kind === "invalid" || (target !== repo && before.get(target) === "ok")) {
          throw new Refused({ ok: false, reason: "invalid", problem: `Nothing was saved: ${where}${checked.problem}` });
        }
        if (target === repo) unresolved = checked.problem;
      }
      return { ok: true as const, diff, unresolved, extra, ...(followed.length > 0 ? { repairFollowed: followed } : {}) };
    }
  }
}

// ---- what the page shows besides the editor ------------------------------------

export type RecentRun = { runId: number; taskId: string; role: string; chosen: string | null; ranOn: string | null; at: string };
/** The latest runs' floating or exact choice next to the model their provider reported: no verdict. */
export function recentRuns(store: Store, limit = 8): RecentRun[] {
  return (store.handle.prepare(`SELECT run.id, task_ref.external_id, run.role, run.model, run.model_reported, run.started_at FROM run
    JOIN task_ref ON task_ref.id = run.task_ref ORDER BY run.started_at DESC, run.id DESC LIMIT ?`).all(Math.max(1, Math.min(limit, 50))) as Record<string, unknown>[])
    .map(row => ({ runId: Number(row["id"]), taskId: String(row["external_id"]), role: String(row["role"]), chosen: row["model"] == null ? null : String(row["model"]),
      ranOn: row["model_reported"] == null ? null : String(row["model_reported"]), at: String(row["started_at"]) }));
}

/** One of the command line's other rows, ledgered; how many rows it changed. */
function extraWrite(store: Store, scope: string, repo: string | null, op: ExtraWrite, actor: string, now: Date): number {
  const ledger = (action: string, detail: string) => store.recordAction({ at: now.toISOString(), actor, repo, taskId: null, runId: null, action, outcome: "changed", source: "policy", detail });
  if (op.kind === "legacy-light-clear") {
    const before = store.phaseTierConfig(scope, op.phase, "light");
    if (before === null || !store.clearPhaseTierConfig(scope, op.phase, "light")) return 0;
    ledger(`light agent for ${op.phase} changed`, `${pairWords(before)} → not set`);
    return 1;
  }
  if (op.tier === "light" && op.phase !== "build") throw new Refused({ ok: false, reason: "invalid", problem: "Only the builder has a small-task model." });
  if (op.kind === "also-clear") {
    const before = store.phaseTierAlternates(scope, op.phase, op.tier).filter(row => op.provider === null || row.provider === op.provider);
    const removed = store.clearPhaseTierAlternates(scope, op.phase, op.tier, op.provider);
    for (const row of before) ledger(`other-provider ${op.tier} agent for ${op.phase} changed`, `${pairWords(row)} → not set`);
    return removed;
  }
  if (!isProviderId(op.provider)) throw new Refused({ ok: false, reason: "invalid", problem: "Choose a known provider." });
  const valid = validateSpec({ provider: op.provider, model: op.model });
  if (!valid.ok || !exactModelId(op.model)) throw new Refused({ ok: false, reason: "invalid", problem: valid.ok ? "Choose an exact model." : valid.problem });
  const before = store.phaseTierAlternates(scope, op.phase, op.tier).find(row => row.provider === op.provider) ?? null;
  if (before !== null && before.model === op.model) return 0;
  store.setPhaseTierAlternate(scope, op.phase, op.tier, op.provider, op.model, actor, now);
  ledger(`other-provider ${op.tier} agent for ${op.phase} changed`, `${pairWords(before)} → ${pairWords({ provider: op.provider, model: op.model })}`);
  return 1;
}

// ---- a first agent's default routing (easy start) -------------------------------

/** The agents a first choice can name ("Use this one", the lead chosen at a first start). */
export type DefaultAgent = "claude" | "codex";
/** Each agent's default preset: what a new installation runs on once that agent is chosen and nothing is set yet. */
export const AGENT_PRESETS: Readonly<Record<DefaultAgent, { label: string; words: string; rows: Record<string, string | null> }>> = Object.freeze({
  claude: {
    label: PRESETS[DEFAULT_PRESET].label,
    words: PRESETS[DEFAULT_PRESET].words,
    rows: { plan: OPUS, "plan-strong": OPUS, "build-light": HAIKU, build: SONNET, "build-strong": OPUS, repair: null, "repair-strong": null, review: OPUS, "review-strong": OPUS },
  },
  codex: {
    label: "Sized by job",
    words: `Small tasks build on ${CODEX_SMALL}, routine tasks on ${CODEX_WORKHORSE}, large or risky tasks on ${CODEX_FRONTIER}. Planning and review always use ${CODEX_FRONTIER}.`,
    rows: { plan: CODEX_FRONTIER, "plan-strong": CODEX_FRONTIER, "build-light": CODEX_SMALL, build: CODEX_WORKHORSE, "build-strong": CODEX_FRONTIER, repair: null, "repair-strong": null, review: CODEX_FRONTIER, "review-strong": CODEX_FRONTIER },
  },
});
/** An agent's default preset as a change: every slot, exact ids, repairs following each size's builder. */
export function agentPresetChange(agent: DefaultAgent): ModelChange[] {
  return ALL_SLOTS.map(slot => {
    const model = AGENT_PRESETS[agent].rows[slotKey(slot)];
    return { slot, to: model === null || model === undefined ? null : { provider: agent, model } };
  });
}
/** The agents the detected door fills for: every first-run CLI (first-run-detect.ts FIRST_RUN_TIER1_IDS). */
export type FillAgent = DefaultAgent | "gemini" | AcpFillAgent;
type AcpFillAgent = "grok" | "copilot" | "kiro" | "amp" | "droid";
const ACP_FILL_AGENTS: ReadonlySet<string> = new Set<AcpFillAgent>(["grok", "copilot", "kiro", "amp", "droid"]);
export const isFillAgent = (id: string): id is FillAgent => id === "claude" || id === "codex" || id === "gemini" || ACP_FILL_AGENTS.has(id);
/** The models each ACP agent offered at a passing conformance check here (welcome-facts.ts acpModelsHere); null when none stands. */
export type AcpOfferedModels = (provider: AcpFillAgent) => readonly string[] | null;
/**
 * A first-run agent's default routing as a change, and its words for the ledger; null when it can't be routed (an ACP
 * agent with no model offered at a passing check). Claude Code and Codex: their presets. Gemini CLI plans and builds on
 * Gemini 4 Neon (no review row: an unset reviewer follows the planner). An ACP agent builds only, on the first exact
 * model it offered when it passed its check; planning and review stay unset (an ACP agent builds and repairs only).
 */
function fillChangeOf(agent: FillAgent, acpModels: AcpOfferedModels | undefined): { change: ModelChange[]; label: string } | null {
  if (agent === "claude" || agent === "codex") return { change: agentPresetChange(agent), label: AGENT_PRESETS[agent].label };
  const rows: Partial<Record<string, { provider: string; model: string }>> = {};
  if (agent === "gemini") {
    for (const key of ["plan", "plan-strong", "build-light", "build", "build-strong"]) rows[key] = { provider: "gemini", model: GEMINI_NEON };
  } else {
    const model = (acpModels?.(agent) ?? []).find(one => exactModelId(one) && validateSpec({ provider: agent, model: one }).ok);
    if (model === undefined) return null;
    for (const key of ["build-light", "build", "build-strong"]) rows[key] = { provider: agent, model };
  }
  return { change: ALL_SLOTS.map(slot => ({ slot, to: rows[slotKey(slot)] ?? null })), label: agent === "gemini" ? "Gemini 4 Neon plans and builds" : "builds on the model it offered at its check" };
}
/** The chat provider a lead runs on, as the agent whose preset it brings; null for a direct API. */
export function defaultAgentOf(provider: string): DefaultAgent | null {
  return provider === "claude-subscription" ? "claude" : provider === "codex-subscription" ? "codex" : null;
}

/**
 * Who may fill: the local owner choosing its agent now (a browser's "Use this one", act `choose-default-agent`, still
 * standing, re-checked here), or a laptop install's own first start choosing the agent signed in on this computer
 * (local mode on). Nothing else: every other change of models is Settings → Models'
 * operator step-up (applyModelChoices).
 */
/** `detected`: the console's own sign-in check (agent-detect.ts) found this agent signed in and nothing was ever chosen
 * here, on any install, a password one too: the first task goes to the agent the person has (A0b instant start). */
export type DefaultRoutingDoor = { kind: "local-owner" } | { kind: "first-start" } | { kind: "detected" };
/** The agent the detected door filled the models for, recorded once (installation_fact). */
export const FIRST_TASK_AGENT_FACT = "first-task-agent";
export type DefaultRoutingResult = { filled: true; rows: number } | { filled: false; reason: "authority" | "already-set" | "invalid"; problem: string };

/**
 * A new installation's first routing: the chosen agent's default preset, written only while NOTHING is set — no role
 * row, tier row or other-provider candidate at the installation or any project — so it never overwrites a choice.
 * Checked and written in one transaction (the caller's, when it has one: the lead's own write rides with it), each row
 * ledgered, the result checked like any apply; a refusal writes nothing.
 */
export function fillDefaultRouting(store: Store, agent: FillAgent, actor: string, door: DefaultRoutingDoor, now: Date, options: { acpModels?: AcpOfferedModels } = {}): DefaultRoutingResult {
  const refused = (reason: "authority" | "already-set" | "invalid", problem: string): DefaultRoutingResult => ({ filled: false, reason, problem });
  return store.transact(() => {
    const local = currentLocalOwner();
    if (door.kind === "local-owner") {
      if (local === null || !localOwnerInFlight(local) || local.act !== "choose-default-agent" || local.account !== actor || !localOwnerStandsNow(store, local)) {
        return refused("authority", "Only this computer's owner, choosing an agent now, starts its models.");
      }
    } else if (door.kind === "first-start" && !localModeOn(store)) {
      // The first start's own choice (serve.ts leadByDefault): it may run inside whichever request asked this computer's
      // agents again, so it reads no principal; local mode on, and nothing set (below), is what admits it.
      return refused("authority", "Only a laptop install's first start chooses its models by itself.");
    }
    const anyRow = store.handle.prepare("SELECT 1 FROM phase_config UNION ALL SELECT 1 FROM phase_tier_config UNION ALL SELECT 1 FROM phase_tier_alternate LIMIT 1").get();
    if (anyRow !== undefined) return refused("already-set", "Models are already chosen here.");
    // Every automatic fill (the first-start door: the lead by default, a sign-in seen later) also needs models never
    // chosen here at all: no models generation, so models a person chose and then cleared stay cleared. Only the local
    // owner's own choice of an agent ("Use this one") may start them again.
    if (door.kind !== "local-owner" && store.handle.prepare("SELECT 1 FROM models_generation LIMIT 1").get() !== undefined) {
      return refused("already-set", "Models were chosen here before.");
    }
    // An ACP agent is routed only to a model it offered at a passing check; with none, nothing is written.
    const fill = fillChangeOf(agent, options.acpModels);
    if (fill === null) return refused("invalid", "This agent offered no model at a passing check here yet.");
    store.handle.exec("SAVEPOINT default_routing");
    try {
      let rows = 0;
      for (const { slot, to } of fill.change) {
        if (to === null) continue;
        if (slot.tier === "routine") store.setPhaseConfig(INSTALLATION_SCOPE, slot.phase, to.provider, to.model, actor, now);
        else store.setPhaseTierConfig(INSTALLATION_SCOPE, slot.phase, slot.tier, to.provider, to.model, actor, now);
        store.recordAction({ at: now.toISOString(), actor, repo: null, taskId: null, runId: null, action: ACTION_OF(slot), outcome: "changed", source: "policy",
          detail: `not set → ${pairWords(to)} (${fill.label}, ${door.kind === "detected" ? "the default for the agent found signed in on this computer" : "the default for the agent chosen"})` });
        rows++;
      }
      // Recorded once: which agent this install's first task went to, found by the sign-in check.
      if (door.kind === "detected") store.recordInstallationFact(FIRST_TASK_AGENT_FACT, agent, now);
      const checked = checkScope(store, null);
      // An ACP agent builds only, so its planner stays unchosen: incomplete (saved, like the editor saves it) is its
      // expected result; every other preset must resolve whole. Invalid never saves.
      const acceptable = checked.kind === "ok" || (checked.kind === "incomplete" && ACP_FILL_AGENTS.has(agent));
      if (!acceptable) {
        store.handle.exec("ROLLBACK TO default_routing");
        store.handle.exec("RELEASE default_routing");
        return refused("invalid", checked.problem);
      }
      store.handle.exec("RELEASE default_routing");
      return { filled: true as const, rows };
    } catch (error) {
      store.handle.exec("ROLLBACK TO default_routing");
      store.handle.exec("RELEASE default_routing");
      throw error;
    }
  });
}

// ---- an agent signed in after the first start (W1) --------------------------------------------------------------

/**
 * An agent signed in after the first start (no agent then, `claude auth login` later): the background check that sees
 * it fills the default routing with exactly the first start's policy — the agent signed in with an account (Claude
 * Code first, else Codex), its default preset, the first-start door (local mode on, nothing set at the installation
 * or any project, and models never chosen or cleared here — no models generation — all checked and written in one
 * transaction, each row ledgered), so a person's choice, clearing them included, is never overwritten or undone. It never touches the lead. Called only from the console's own sign-in check (serve.ts), never
 * from a page read.
 */
export function fillRoutingOnSignIn(store: Store, states: Readonly<Record<"claude" | "codex", string>> | null, now: Date): DefaultRoutingResult | null {
  const agent: DefaultAgent | null = states?.claude === "connected" ? "claude" : states?.codex === "connected" ? "codex" : null;
  if (agent === null) return null;
  // The first-start door checks local mode, nothing set and no models generation in its one transaction.
  return fillDefaultRouting(store, agent, "toolroll", { kind: "first-start" }, now);
}
