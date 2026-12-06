/**
 * The one candidate rule (agentconfig.ts resolveRouteCandidates), over every configuration: each slot of {plan,
 * review, build} x {routine, strong, alternate} holds Claude, Codex, Gemini, Antigravity, an invalid row (unknown
 * provider or a bad model id) or nothing. Whenever a phase has a candidate that may run it (its own, or for review
 * one it may borrow from the planner), resolution never refuses, and the recommended leg is one the dispatcher admits
 * (resolvePhaseAgent with the leg as the task's pin: the dispatcher's own check). A plan or build with no such
 * candidate refuses, naming that phase.
 *
 * The store is a stub of the three configuration reads, so review `--also` rows (which the schema doesn't hold today)
 * count as configured, and the exhaustive runs take seconds.
 */
import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { INSTALLATION_SCOPE, resolvePhaseAgent, resolveRouteCandidates } from "./agentconfig.js";
import { legOf, phaseBar, recommendRoute, type RouteInput } from "./phase-routing.js";
import { isProviderId, validateSpec } from "./provider.js";
import type { Store } from "./store.js";
import { PROPERTY } from "../test/property.js";

const VALUES = ["claude", "codex", "gemini", "antigravity", "invalid", "unset"] as const;
type Value = (typeof VALUES)[number];
const SLOTS = ["routine", "strong", "alternate"] as const;
type Slot = (typeof SLOTS)[number];
type Phase3 = "plan" | "review" | "build";
type PhaseConfig = Record<Slot, Value>;
type Config = Record<Phase3, PhaseConfig> & { invalid: "provider" | "model" };

const MODEL: Record<Exclude<Value, "invalid" | "unset">, string> = { claude: "sonnet", codex: "gpt-5.6", gemini: "gemini-3-pro", antigravity: "claude-opus-5-5" };
type Row = { provider: string; model: string };
/** The row a slot stores. An invalid row names an unknown provider or a model id no agent can be given (a leading dash). */
function rowOf(value: Value, invalid: Config["invalid"]): Row | null {
  if (value === "unset") return null;
  if (value === "invalid") return invalid === "provider" ? { provider: "nonesuch", model: "m1" } : { provider: "claude", model: "-bad" };
  return { provider: value, model: MODEL[value] };
}

const STAMP = { updatedAt: "2026-12-05T00:00:00.000Z", updatedBy: "test" };
/** Only what resolveRouteCandidates reads: installation rows, nothing per project, nothing for repair. */
function stubStore(config: Config): Store {
  const row = (phase: string, slot: Slot) => (phase === "plan" || phase === "review" || phase === "build" ? rowOf(config[phase][slot], config.invalid) : null);
  return {
    phaseConfig: (scope: string, phase: string) => {
      const one = scope === INSTALLATION_SCOPE ? row(phase, "routine") : null;
      return one === null ? null : { ...one, ...STAMP };
    },
    phaseTierConfig: (scope: string, phase: string, tier: string) => {
      const one = scope === INSTALLATION_SCOPE && tier === "strong" ? row(phase, "strong") : null;
      return one === null ? null : { ...one, ...STAMP };
    },
    phaseTierAlternates: (scope: string, phase: string, tier: string) => {
      const one = scope === INSTALLATION_SCOPE && tier === "routine" ? row(phase, "alternate") : null;
      return one === null ? [] : [{ ...one, ...STAMP }];
    },
  } as unknown as Store;
}

/** The oracle, written from the rule's words and not from the resolver: a row that is valid and that phaseBar admits. */
const runs = (row: Row | null, phase: Phase3): boolean =>
  row !== null && isProviderId(row.provider) && validateSpec({ provider: row.provider, model: row.model }).ok && phaseBar(phase, row.provider) === null;
function eligibility(config: Config): Record<Phase3, boolean> {
  const at = (phase: Phase3, slot: Slot) => rowOf(config[phase][slot], config.invalid);
  const own = (phase: "plan" | "build") => SLOTS.some(slot => runs(at(phase, slot), phase));
  // An unset reviewer inherits the planner's row; an unset strong reviewer inherits the strong planner when it may review.
  const reviewRoutine = config.review.routine === "unset" ? at("plan", "routine") : at("review", "routine");
  const planStrong = at("plan", "strong");
  const reviewStrong = config.review.strong === "unset" ? (planStrong !== null && phaseBar("review", planStrong.provider) === null ? planStrong : null) : at("review", "strong");
  const reviewOwn = runs(reviewRoutine, "review") || runs(reviewStrong, "review") || runs(at("review", "alternate"), "review");
  const borrowable = SLOTS.some(slot => runs(at("plan", slot), "review"));
  return { plan: own("plan"), build: own("build"), review: reviewOwn || borrowable };
}

const DEMANDS: Partial<RouteInput>[] = [{}, { qualityMode: "strict", evidence: ["manual-review"] }, { size: { size: "small", risky: false, source: "person", reason: "" } }];

function check(config: Config, demand: Partial<RouteInput>): void {
  const store = stubStore(config);
  const eligible = eligibility(config);
  const resolved = resolveRouteCandidates(store, "/repo");
  if (!eligible.plan || !eligible.build) {
    expect(resolved).toMatchObject({ ok: false, phase: eligible.plan ? "build" : "plan" });
    return;
  }
  if (!resolved.ok) throw new Error(`refused with an eligible candidate (${JSON.stringify(config)}): ${resolved.problem}`);
  const route = recommendRoute({ qualityMode: "default", evidence: [], publication: "none", overrides: [], ...demand, candidates: resolved.candidates });
  for (const phase of ["plan", "build", "review"] as const) {
    if (!eligible[phase]) continue;
    const leg = legOf(route, phase);
    const where = `${phase} leg ${leg.provider} · ${leg.model} for ${JSON.stringify(config)} ${JSON.stringify(demand)}`;
    expect(leg.problem, where).toBeNull();
    expect(phaseBar(phase, leg.provider), where).toBeNull();
    const admitted = resolvePhaseAgent(store, phase, "/repo", {}, { agentProvider: leg.provider, agentModel: leg.model });
    expect(admitted.ok ? null : admitted.problem, where).toBeNull();
  }
}

const every = <T,>(values: readonly T[], size: number): T[][] => (size === 0 ? [[]] : every(values, size - 1).flatMap(rest => values.map(one => [one, ...rest])));
const asPhase = ([routine, strong, alternate]: Value[]): PhaseConfig => ({ routine: routine!, strong: strong!, alternate: alternate! });
const CLAUDE: PhaseConfig = { routine: "claude", strong: "unset", alternate: "unset" };

describe("route candidates: one rule for every configuration", () => {
  test("plan x review, exhaustively (borrowing couples them), both kinds of invalid row, each demand", () => {
    let cases = 0;
    for (const invalid of ["provider", "model"] as const) {
      for (const plan of every(VALUES, 3)) for (const review of every(VALUES, 3)) {
        check({ plan: asPhase(plan), review: asPhase(review), build: CLAUDE, invalid }, DEMANDS[cases % DEMANDS.length]!);
        cases++;
      }
    }
    expect(cases).toBe(2 * 6 ** 6);
  });

  test("build, exhaustively, both kinds of invalid row, each demand", () => {
    let cases = 0;
    for (const invalid of ["provider", "model"] as const) for (const build of every(VALUES, 3)) for (const demand of DEMANDS) {
      check({ plan: CLAUDE, review: CLAUDE, build: asPhase(build), invalid }, demand);
      cases++;
    }
    expect(cases).toBe(2 * 6 ** 3 * DEMANDS.length);
  });

  test("the full nine-slot product", () => {
    const value = fc.constantFrom(...VALUES);
    const phase = fc.record({ routine: value, strong: value, alternate: value });
    fc.assert(fc.property(
      fc.record({ plan: phase, review: phase, build: phase, invalid: fc.constantFrom("provider" as const, "model" as const) }),
      fc.constantFrom(...DEMANDS),
      (config, demand) => check(config, demand),
    ), PROPERTY);
  });
});
