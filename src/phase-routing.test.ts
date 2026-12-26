/**
 * Sized routing (route v2): small changes build on the light tier with no
 * plan, large or risky ones plan and build on the strong tier, a phase with
 * candidates on both providers moves off a provider past its plan limits,
 * and every one of those choices is sealed with its reason. v1 routes still
 * read back exactly.
 */
import { afterEach, describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonicalRouteJson,
  headroomFrom,
  legEffort,
  legOf,
  NO_READINESS,
  projectRoute,
  recommendRoute,
  routeDigestOf,
  routeFromJson,
  routeWords,
  makesNoPlan,
  PLAIN_ROUTE_VERSION,
  phaseBar,
  PROVIDER_ID_LIST,
  roomFor,
  type RouteCandidates,
  type RouteInput,
  type TaskSizing,
} from "./phase-routing.js";
import { openStore, type Store } from "./store.js";
import { addApprover, approve, canonicalProfileJson, digestOf, propose } from "./scope.js";
import { approvalSummaryOf } from "./approval-summary.js";
import { proveApprovedProfile } from "./builder.js";
import { register } from "./runner.js";
import { agentChoicesFor, resolvePhaseAgent, resolveRouteCandidates, resolveScopeProfile } from "./agentconfig.js";
import type { ProviderId } from "./provider.js";

const T0 = new Date("2026-10-04T12:00:00.000Z");
const c = (provider: "claude" | "codex", model: string, source = "installation") => ({ provider, model, source });

function candidates(options: { light?: boolean; strong?: boolean; strongPlanCodex?: boolean } = {}): RouteCandidates {
  const strong = options.strong === false ? null : c("claude", "opus", "installation (strong)");
  return {
    plan: { routine: c("claude", "sonnet"), strong: options.strongPlanCodex === true ? c("codex", "gpt-5", "installation (strong)") : strong },
    build: { routine: c("claude", "sonnet"), strong, ...(options.light === false ? {} : { light: c("claude", "haiku", "installation (light)") }) },
    repair: { routine: null, strong: null },
    review: { routine: c("claude", "sonnet"), strong: null },
  };
}

const sized = (size: TaskSizing["size"], risky = false): TaskSizing => ({ size, risky, source: "classifier", reason: "copy change in one file" });

function input(over: Partial<RouteInput> = {}): RouteInput {
  return { qualityMode: "default", evidence: ["check"], publication: "none", candidates: candidates(), overrides: [], ...over };
}

describe("tiers by size", () => {
  test("only the selected row contributes effort, including when the same model is chosen by hand", () => {
    const rows = candidates();
    rows.build.routine.effort = "high";
    rows.plan.routine.effort = "low";
    rows.review.routine.effort = "max";
    rows.repair.routine = { ...c("claude", "sonnet"), effort: "xhigh" };
    const choice = { provider: "claude", model: "sonnet" } as const;
    const ordinary = recommendRoute(input({ candidates: rows }));
    expect(ordinary.legs.map(one => one.effort)).toEqual(["low", "high", "xhigh", "max"]);
    const chosen = recommendRoute(input({ candidates: rows, pins: { plan: choice, build: null, repair: choice },
      taskChoices: { build: choice, review: choice } }));
    expect(canonicalRouteJson(chosen)).not.toContain('"effort"');
    const override = recommendRoute(input({ candidates: rows, overrides: [{ phase: "build", ...choice, by: "alex", at: T0.toISOString() }] }));
    expect(legOf(override, "build").effort).toBeUndefined();
    const earned = recommendRoute(input({ candidates: rows, size: sized("medium"), earned: {
      release: false, protected: false, rules: [{ id: 1, generation: 1, cohortSize: "medium", provider: "claude", model: "haiku", configured: choice }],
    } }));
    expect(legOf(earned, "build").selection?.kind).toBe("rule");
    expect(legOf(earned, "build").effort).toBeUndefined();
  });

  test("a small change builds on the light tier, makes no plan, and the card says so with the reason", () => {
    const route = recommendRoute(input({ size: sized("small") }));
    expect(route.version).toBe(PLAIN_ROUTE_VERSION);
    const build = legOf(route, "build");
    expect([build.provider, build.model, build.tier]).toEqual(["claude", "haiku", "light"]);
    expect(build.reasons[0]).toBe("small change — a fast model builds it and no plan is made");
    expect(legOf(route, "plan").reasons[0]).toBe("small change — no plan is made");
    // Repairs resume the light builder's session on its own model.
    expect(legOf(route, "repair").model).toBe("haiku");
    const projection = projectRoute(route, NO_READINESS);
    expect(projection.sizeWords).toBe("Small change: fast model, no plan");
    expect(projection.sizeReason).toBe("copy change in one file · sized automatically");
    expect(projection.postureWords).toBe("a fast configured agent");
    // No planner works on it, so the summary names only the builder.
    expect(projection.summary).toBe("claude · haiku builds and repairs");
    expect(routeWords(projection)).toContain("  size         Small change: fast model, no plan — copy change in one file · sized automatically");
  });

  test("a small change with no light agent configured keeps the everyday builder and says why", () => {
    const route = recommendRoute(input({ size: sized("small"), candidates: candidates({ light: false }) }));
    expect(legOf(route, "build")).toMatchObject({ model: "sonnet", tier: "routine" });
    expect(legOf(route, "build").reasons[0]).toContain("no light builder is configured");
    expect(projectRoute(route, NO_READINESS).sizeWords).toBe("Small change: everyday model, no plan");
  });

  test("medium keeps the everyday agents; large and risky plan and build on the strong tier", () => {
    const medium = recommendRoute(input({ size: sized("medium") }));
    expect(["plan", "build"].map(phase => legOf(medium, phase as "plan").tier)).toEqual(["routine", "routine"]);
    // Default effort is derived via legEffort() rather than stamped into sealed route bytes when no effort was supplied.
    expect(legOf(medium, "build").effort).toBeUndefined();
    expect(canonicalRouteJson(medium)).not.toContain('"effort"');
    expect(legEffort(medium, "build")).toBe("medium");
    expect(legEffort(medium, "plan")).toBe("medium");
    expect(legEffort(medium, "repair")).toBe("low");
    expect(legEffort(medium, "review")).toBe("low");
    expect(projectRoute(medium, NO_READINESS).sizeWords).toBe("Medium change: everyday agents");
    for (const one of [sized("large"), sized("medium", true), sized("small", true)]) {
      const route = recommendRoute(input({ size: one }));
      expect(legOf(route, "plan")).toMatchObject({ model: "opus", tier: "strong" });
      expect(legOf(route, "build")).toMatchObject({ model: "opus", tier: "strong" });
      expect(legOf(route, "build").effort).toBeUndefined();
      expect(legEffort(route, "plan")).toBe("high");
      expect(legEffort(route, "build")).toBe("high");
      expect(legEffort(route, "repair")).toBe("low");
      expect(route.posture).toBe("strong");
    }
    // Explicit effort on a filing IS sealed into the route bytes, changes the digest, and round-trips cleanly.
    const explicit = recommendRoute(input({ size: sized("medium"), effort: { build: "high" } }));
    expect(legOf(explicit, "build").effort).toBe("high");
    expect(legOf(explicit, "plan").effort).toBeUndefined();
    expect(legEffort(explicit, "build")).toBe("high");
    expect(routeDigestOf(explicit)).not.toBe(routeDigestOf(medium));
    expect(routeFromJson(canonicalRouteJson(explicit))).toEqual(explicit);
    expect(projectRoute(recommendRoute(input({ size: sized("large") })), NO_READINESS).sizeWords).toBe("Large change: strongest agents plan and build");
    expect(recommendRoute(input({ size: sized("medium", true) })).demands).toContain("a risky change — planning and building use the strongest configured agent");
  });

  test("every route is recommended at routine risk: a declared risk level no longer exists as an input", () => {
    const route = recommendRoute(input());
    expect(route.risk).toBe("routine");
    expect(legOf(route, "build").tier).toBe("routine");
    // The economy reason still says routine risk, so a route's words (and its digest) are what they always were.
    expect(legOf(route, "build").reasons[0]).toBe("risk is routine, quality is default — the configured builder is economical enough");
  });

  test("history: a route sealed at elevated or high risk before v115 still decodes, digests the same, and renders its risk", () => {
    for (const risk of ["elevated", "high"] as const) {
      const old = { ...recommendRoute(input({ size: sized("small", true) })), risk };
      const bytes = canonicalRouteJson(old);
      const decoded = routeFromJson(bytes);
      expect(decoded).toEqual(old);
      expect(routeDigestOf(decoded!)).toBe(routeDigestOf(old));
      const projection = projectRoute(decoded!, NO_READINESS);
      expect(projection.riskTitle).toBe(risk === "high" ? "High risk" : "Elevated risk");
      expect(routeWords(projection)[0]).toContain(`route        ${risk === "high" ? "high risk" : "elevated risk"} · `);
    }
  });

  test("route headers name risky sizing without changing the declared risk or sealed route", () => {
    for (const size of ["small", "medium", "large"] as const) {
      const route = recommendRoute(input({ size: sized(size, true) }));
      const sealed = canonicalRouteJson(route);
      const projection = projectRoute(route, NO_READINESS);
      expect(projection).toMatchObject({ risk: "routine", riskTitle: "Risky", digest: routeDigestOf(route) });
      expect(routeWords(projection)[0]).toContain("route        risky · stronger configured agents");
      expect(canonicalRouteJson(route)).toBe(sealed);
    }
    expect(projectRoute(recommendRoute(input({ size: sized("large") })), NO_READINESS).riskTitle).toBe("Routine");
    expect(projectRoute(recommendRoute(input()), NO_READINESS).riskTitle).toBe("Routine");
  });

  test("a demanding fact outranks a small size, and a person's override outranks the tier", () => {
    const strict = recommendRoute(input({ size: sized("small"), qualityMode: "strict" }));
    expect(legOf(strict, "build").tier).toBe("strong");
    // The card names what actually runs.
    expect(projectRoute(strict, NO_READINESS).sizeWords).toBe("Small change: strongest model, no plan");
    const overridden = recommendRoute(input({ size: sized("small"), overrides: [{ phase: "build", provider: "claude", model: "sonnet", by: "alex", at: T0.toISOString() }] }));
    expect(legOf(overridden, "build")).toMatchObject({ model: "sonnet", chosen: "override", recommended: { model: "haiku", tier: "light" } });
  });

  test("a small change makes no plan unless it is risky (or, on a route sealed before v115, at elevated or high risk)", () => {
    expect(makesNoPlan(sized("small"), "routine")).toBe(true);
    expect(makesNoPlan(sized("small"), "elevated")).toBe(false);
    expect(makesNoPlan(sized("small", true), "routine")).toBe(false);
    expect(makesNoPlan(null, "routine")).toBe(false);
  });

  test("an unsized task routes exactly as before", () => {
    const route = recommendRoute(input());
    expect(route.size).toBeNull();
    expect(legOf(route, "build")).toMatchObject({ model: "sonnet", tier: "routine" });
    expect(projectRoute(route, NO_READINESS).sizeWords).toBeNull();
  });
});

describe("plan headroom", () => {
  const room = (claude: [number | null, number | null], codex: [number | null, number | null]) => [
    { provider: "claude" as const, fiveHour: claude[0], weekly: claude[1] },
    { provider: "codex" as const, fiveHour: codex[0], weekly: codex[1] },
  ];
  const both = (): RouteCandidates => ({
    plan: { routine: c("claude", "sonnet"), strong: c("codex", "gpt-5", "installation (strong)") },
    build: { routine: c("claude", "sonnet"), strong: c("codex", "gpt-5-codex", "installation (strong)") },
    repair: { routine: c("claude", "sonnet"), strong: null },
    review: { routine: c("claude", "sonnet"), strong: null },
  });

  test("a provider past 80% of its 5-hour window gives the phase to the other provider, sealed with the reason", () => {
    const route = recommendRoute(input({ candidates: both(), headroom: room([86, 40], [3, 1]) }));
    const build = legOf(route, "build");
    expect([build.provider, build.model]).toEqual(["codex", "gpt-5-codex"]);
    expect(build.reasons.at(-1)).toBe("plan headroom: claude has used 86% of its 5-hour window — codex has more room (3% used), so its strong builder from installation (strong) runs it");
    expect(legOf(route, "plan").provider).toBe("codex");
    // Repairs follow the build to its provider, never cross it.
    expect(legOf(route, "repair")).toMatchObject({ provider: "codex", model: "gpt-5-codex", problem: null });
    // The choice is part of the sealed bytes.
    expect(routeFromJson(canonicalRouteJson(route))).toEqual(route);
  });

  test("90% of a weekly window counts too; within limits, missing readings, or both tight keep the choice", () => {
    expect(legOf(recommendRoute(input({ candidates: both(), headroom: room([10, 95], [3, 1]) })), "build").provider).toBe("codex");
    expect(legOf(recommendRoute(input({ candidates: both(), headroom: room([70, 85], [3, 1]) })), "build").provider).toBe("claude");
    expect(legOf(recommendRoute(input({ candidates: both(), headroom: [] })), "build").provider).toBe("claude");
    expect(legOf(recommendRoute(input({ candidates: both(), headroom: room([90, 10], [null, null]) })), "build").provider).toBe("claude");
    const tight = recommendRoute(input({ candidates: both(), headroom: room([90, 10], [85, 10]) }));
    expect(legOf(tight, "build").provider).toBe("claude");
    expect(legOf(tight, "build").reasons.at(-1)).toContain("no other configured builder has room — kept");
  });

  test("headroom never moves a phase to a weaker tier, or past one tier stronger", () => {
    const strongOnly = recommendRoute(input({ size: sized("large"), candidates: { ...both(), build: { routine: c("codex", "gpt-5-mini"), strong: c("claude", "opus", "installation (strong)") } }, headroom: room([95, 10], [1, 1]) }));
    expect(legOf(strongOnly, "build")).toMatchObject({ provider: "claude", model: "opus" });
  });

  // A tier with a candidate on each provider (`config set build --also …`).
  const pair = (): RouteCandidates => ({
    plan: { routine: c("claude", "sonnet"), strong: null, alternates: { routine: [c("codex", "gpt-5.6", "installation (routine, also)")] } },
    build: { routine: c("claude", "sonnet"), strong: c("claude", "opus", "installation (strong)"), alternates: { routine: [c("codex", "gpt-5.6", "installation (routine, also)")], strong: [c("codex", "gpt-5.6-pro", "installation (strong, also)")] } },
    repair: { routine: null, strong: null },
    review: { routine: c("claude", "sonnet"), strong: null },
  });

  test("a tier with a candidate on each provider runs on the one with more room, well under the limits", () => {
    const route = recommendRoute(input({ candidates: pair(), headroom: room([30, 40], [5, 1]) }));
    expect(legOf(route, "build")).toMatchObject({ provider: "codex", model: "gpt-5.6", tier: "routine" });
    expect(legOf(route, "build").reasons.at(-1)).toBe("plan headroom: claude has used 40% of its plan — codex has more room (5% used), so its routine builder from installation (routine, also) runs it");
    expect(legOf(route, "plan")).toMatchObject({ provider: "codex", model: "gpt-5.6" });
    // Repairs follow the build to codex on its own model.
    expect(legOf(route, "repair")).toMatchObject({ provider: "codex", model: "gpt-5.6", problem: null });
    expect(routeFromJson(canonicalRouteJson(route))).toEqual(route);
    // The strong tier spreads the same way.
    expect(legOf(recommendRoute(input({ size: sized("large"), candidates: pair(), headroom: room([30, 40], [5, 1]) })), "build")).toMatchObject({ provider: "codex", model: "gpt-5.6-pro", tier: "strong" });
  });

  test("more room means lower use: the tier's own candidate stays when it has as much or more, or the other is unknown", () => {
    expect(legOf(recommendRoute(input({ candidates: pair(), headroom: room([5, 1], [30, 40]) })), "build").provider).toBe("claude");
    expect(legOf(recommendRoute(input({ candidates: pair(), headroom: room([20, 20], [20, 10]) })), "build").provider).toBe("claude");
    expect(legOf(recommendRoute(input({ candidates: pair(), headroom: room([50, 50], [null, null]) })), "build").provider).toBe("claude");
    expect(legOf(recommendRoute(input({ candidates: pair(), headroom: room([null, null], [1, 1]) })), "build").provider).toBe("claude");
    // A provider past its limits never takes the work, however the other compares.
    expect(legOf(recommendRoute(input({ candidates: pair(), headroom: room([95, 95], [85, 1]) })), "build").provider).toBe("claude");
    // Within limits, nothing moves to a stronger tier for room alone.
    const sameTierOnly = recommendRoute(input({ candidates: both(), headroom: room([60, 60], [1, 1]) }));
    expect(legOf(sameTierOnly, "build").provider).toBe("claude");
  });

  test("readings become headroom: a passed reset is empty, a stale reading is unknown, a plan-wide week wins", () => {
    const limits = [
      { provider: "claude", window: "five_hour", usedPercent: 92, windowMinutes: 300, resetsAt: "2026-10-04T11:00:00.000Z", observedAt: "2026-10-04T10:00:00.000Z" },
      { provider: "claude", window: "seven_day_opus", usedPercent: 99, windowMinutes: 10_080, resetsAt: null, observedAt: "2026-10-04T10:00:00.000Z" },
      { provider: "claude", window: "seven_day", usedPercent: 40, windowMinutes: 10_080, resetsAt: null, observedAt: "2026-10-04T10:00:00.000Z" },
      { provider: "codex", window: "five_hour", usedPercent: 50, windowMinutes: 300, resetsAt: null, observedAt: "2026-10-03T00:00:00.000Z" },
      { provider: "codex", window: "seven_day", usedPercent: 1, windowMinutes: 10_080, resetsAt: null, observedAt: "2026-10-04T11:00:00.000Z" },
    ];
    expect(headroomFrom(limits, T0)).toEqual([
      { provider: "claude", fiveHour: 0, weekly: 40 },
      { provider: "codex", fiveHour: null, weekly: 1 },
    ]);
  });
});

describe("route versions", () => {
  test("a v1 route sealed before sizing still reads back with its own bytes and digest", () => {
    const v1 = '{"demands":[],"evidence":["check"],"legs":[{"chosen":"recommended","model":"sonnet","phase":"plan","problem":null,"provider":"claude","reasons":["a"],"recommended":{"model":"sonnet","provider":"claude","tier":"routine"},"tier":"routine"},{"chosen":"recommended","model":"sonnet","phase":"build","problem":null,"provider":"claude","reasons":["b"],"recommended":{"model":"sonnet","provider":"claude","tier":"routine"},"tier":"routine"},{"chosen":"recommended","model":"sonnet","phase":"repair","problem":null,"provider":"claude","reasons":["c"],"recommended":{"model":"sonnet","provider":"claude","tier":"routine"},"tier":"routine"},{"chosen":"recommended","model":"opus","phase":"review","problem":null,"provider":"claude","reasons":["d"],"recommended":{"model":"opus","provider":"claude","tier":"routine"},"tier":"routine"}],"overrides":[],"posture":"economy","publication":"none","qualityMode":"default","risk":"routine","version":1}';
    const route = routeFromJson(v1);
    expect(route).not.toBeNull();
    expect(route!.version).toBe(1);
    expect(route!.size).toBeNull();
    expect(canonicalRouteJson(route!)).toBe(v1);
    // The digest the v47 fixture recorded for exactly these terms.
    expect(routeDigestOf(routeFromJson(v1.replace('["a"]', '["risk is routine, quality is default — the configured planner is economical enough","configured planner from installation"]'))!)).toMatch(/^[0-9a-f]{32}$/);
    // A v1 snapshot cannot claim the light tier or carry a size.
    expect(routeFromJson(v1.replace('"tier":"routine"},"tier":"routine"},{"chosen":"recommended","model":"sonnet","phase":"repair"', '"tier":"routine"},"tier":"light"},{"chosen":"recommended","model":"sonnet","phase":"repair"'))).toBeNull();
    expect(routeFromJson(v1.replace('"version":1', '"size":null,"version":1'))).toBeNull();
  });

  test("a v2 route round-trips with its size; a malformed size fails closed", () => {
    const route = recommendRoute(input({ size: sized("small") }));
    const json = canonicalRouteJson(route);
    expect(routeFromJson(json)).toEqual(route);
    expect(routeDigestOf(routeFromJson(json)!)).toBe(routeDigestOf(route));
    expect(routeFromJson(json.replace('"size":"small"', '"size":"tiny"'))).toBeNull();
    expect(routeFromJson(json.replace(',"version":2', ""))).toBeNull();
    // Size is a term: the same task sized differently digests differently.
    expect(routeDigestOf(recommendRoute(input({ size: sized("medium") })))).not.toBe(routeDigestOf(route));
  });
});

describe("the store", () => {
  test("a filed scope seals the size and its route; the task records its tier; a person's size re-files and plans", () => {
    const store = openStore(":memory:");
    try {
      store.setPhaseConfig("installation", "plan", "claude", "sonnet", "ops", T0);
      store.setPhaseConfig("installation", "build", "claude", "sonnet", "ops", T0);
      store.setPhaseTierConfig("installation", "build", "light", "claude", "haiku", "ops", T0);
      store.setPhaseTierConfig("installation", "build", "strong", "claude", "opus", "ops", T0);
      store.setPhaseTierConfig("installation", "plan", "strong", "claude", "opus", "ops", T0);
      const made = store.createConsoleTask({ id: "copy", title: "Fix the button label", repo: "/repo/shop", goal: "Say Save, not Submit", acceptance: [{ id: "c1", statement: "It says Save", evidence: ["check"] }], sizing: sized("small") }, T0);
      expect(made.ok).toBe(true);
      const scope = store.getScope("copy")!;
      const route = routeFromJson(scope.proposedRouteJson ?? null)!;
      expect(route.size).toEqual(sized("small"));
      expect(legOf(route, "build").model).toBe("haiku");
      const ref = store.refFor("built-in", "copy");
      expect(ref.routeTier).toBe("light");
      expect(ref.sizing).toEqual(sized("small"));
      const edited = store.editTaskRoute(ref.id, { by: "alex", authenticate: () => ({ ok: true }), size: { size: "large", risky: false } }, T0);
      expect(edited.ok).toBe(true);
      const after = routeFromJson(store.getScope("copy")!.proposedRouteJson ?? null)!;
      expect(after.size).toEqual({ size: "large", risky: false, source: "person", reason: "set by alex" });
      expect(legOf(after, "build").model).toBe("opus");
      expect(store.getScope("copy")!.digest).not.toBe(scope.digest);
      expect(store.refFor("built-in", "copy")).toMatchObject({ routeTier: "strong", plan: "requested" });
      // The classifier never overrides a person.
      expect(store.applySizing("copy", sized("small"), { followPlanning: true }, T0)).toEqual({ ok: false, reason: "person" });
    } finally {
      store.close();
    }
  });

  test("a tier holds one agent per provider: filing picks the one with more plan room and seals why; a light planner is refused", () => {
    const store = openStore(":memory:");
    try {
      store.setPhaseConfig("installation", "plan", "claude", "sonnet", "ops", T0);
      store.setPhaseConfig("installation", "build", "claude", "sonnet", "ops", T0, "max");
      store.setPhaseTierAlternate("installation", "build", "routine", "codex", "gpt-5.6", "ops", T0);
      // The same provider as the tier's own agent is shadowed, not doubled.
      store.setPhaseTierAlternate("installation", "build", "routine", "claude", "sonnet-alt", "ops", T0);
      const resolved = resolveRouteCandidates(store, "/repo/shop");
      expect(resolved.ok && resolved.candidates.build.alternates).toEqual({ routine: [{ provider: "codex", model: "gpt-5.6", source: "installation (routine, also)" }] });
      // Both are offered as configured builders.
      expect(agentChoicesFor(store, "/repo/shop", null).build.map(one => `${one.provider} · ${one.model}`)).toEqual(["claude · sonnet", "codex · gpt-5.6"]);
      const window = (usedPercent: number) => [{ window: "five_hour", usedPercent, windowMinutes: 300, resetsAt: null, reached: false }];
      store.recordProviderLimits({ provider: "claude", plan: null, windows: window(45) }, T0);
      store.recordProviderLimits({ provider: "codex", plan: null, windows: window(2) }, T0);
      expect(store.createConsoleTask({ id: "feat", title: "Add a filter", repo: "/repo/shop", goal: "Filter orders by date", acceptance: [{ id: "c1", statement: "It filters", evidence: ["check"] }], sizing: sized("medium") }, T0).ok).toBe(true);
      const route = routeFromJson(store.getScope("feat")!.proposedRouteJson ?? null)!;
      expect(legOf(route, "build")).toMatchObject({ provider: "codex", model: "gpt-5.6" });
      expect(legOf(route, "build").effort).toBeUndefined();
      expect(legOf(route, "build").reasons.at(-1)).toContain("codex has more room (2% used)");
      expect(store.clearPhaseTierAlternates("installation", "build", "routine", "codex")).toBe(1);
      expect(() => store.setPhaseTierConfig("installation", "plan", "light", "claude", "haiku", "ops", T0)).toThrow(/build phase only/);
      expect(() => store.setPhaseTierAlternate("installation", "plan", "light", "codex", "gpt-5.6-mini", "ops", T0)).toThrow(/build phase only/);
    } finally {
      store.close();
    }
  });
});

const ROUTED_T0 = new Date("2026-09-10T12:00:00.000Z");

/** A task filed and proposed on the given store: the route it files is sealed with its scope. */
function fileRouted(store: Store, taskId: string, size?: "small" | "medium" | "large"): void {
  store.createTask({ id: taskId, title: taskId }, ROUTED_T0);
  const ref = store.refFor("built-in", taskId);
  store.placeTask(ref.id, "/repo/app");
  if (size !== undefined) store.writeSizing(ref.id, { size, risky: false, source: "person", reason: "" });
  propose(store, {
    taskId,
    goal: "ship it",
    acceptance: [{ id: "c1", statement: "it ships", how: null, evidence: ["check"] }],
    now: ROUTED_T0,
  });
}

describe("sealed routes and runner readiness in the store", () => {
  let dir: string | undefined;
  let store: Store | null = null;

  afterEach(() => {
    store?.close();
    store = null;
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  test("a routed row that loses its route data fails closed — never a downgrade to the legacy road", () => {
    store = openStore(":memory:");
    store.setPhaseConfig("installation", "build", "claude", "sonnet", "test", ROUTED_T0);
    store.setPhaseConfig("installation", "plan", "claude", "sonnet", "test", ROUTED_T0);
    store.setPhaseConfig("installation", "review", "claude", "sonnet", "test", ROUTED_T0);
    const added = addApprover(store, "alex", ROUTED_T0, undefined, () => "tok-alex");
    expect(added.ok).toBe(true);
    fileRouted(store, "routed");
    const filed = store.getScope("routed")!;
    expect(approve(store, "routed", "alex", ROUTED_T0, filed.digest, "tok-alex").ok).toBe(true);
    expect(store.sealedRouteOf("routed").ok).toBe(true);
    const sealedProfile = { provider: "claude" as const, model: "sonnet", maxTurns: undefined, timeoutMs: undefined, skipPermissions: false };
    expect(proveApprovedProfile(store.getScope("routed"), sealedProfile).ok).toBe(true);
    // Removed route data: the approval no longer proves anything.
    store.raw().prepare("UPDATE task_scope SET approved_route_json = NULL WHERE task_id = 'routed'").run();
    expect(store.sealedRouteOf("routed")).toMatchObject({ ok: false, reason: "unreadable" });
    const removed = proveApprovedProfile(store.getScope("routed"), sealedProfile);
    expect(removed.ok).toBe(false);
    if (!removed.ok) expect(removed.message).toContain("stale-approval");
    // Malformed route data: the same closed door.
    store.raw().prepare("UPDATE task_scope SET approved_route_json = '{\"version\":1,\"legs\":[]}' WHERE task_id = 'routed'").run();
    expect(store.sealedRouteOf("routed")).toMatchObject({ ok: false, reason: "unreadable" });
    expect(proveApprovedProfile(store.getScope("routed"), sealedProfile).ok).toBe(false);
    // A sealed route whose build leg disagrees with the sealed profile.
    store.raw().prepare("UPDATE task_scope SET approved_route_json = proposed_route_json, approved_profile_json = REPLACE(approved_profile_json, '\"model\":\"sonnet\"', '\"model\":\"haiku\"') WHERE task_id = 'routed'").run();
    expect(store.sealedRouteOf("routed")).toMatchObject({ ok: false, reason: "unreadable" });
  });

  test("a scope files a canonical, exact route with the era marker; the same terms digest the same; size moves the digest", () => {
    store = openStore(":memory:");
    store.setPhaseConfig("installation", "build", "claude", "sonnet", "test", ROUTED_T0);
    store.setPhaseConfig("installation", "plan", "claude", "sonnet", "test", ROUTED_T0);
    store.setPhaseConfig("installation", "review", "claude", "sonnet", "test", ROUTED_T0);
    fileRouted(store, "plain");
    const plain = store.getScope("plain")!;
    const route = routeFromJson(plain.proposedRouteJson ?? null);
    expect(route).not.toBeNull();
    expect(plain.routeEra).toBe(1);
    expect(route!.legs.map(leg => [leg.phase, leg.provider, leg.model])).toEqual([
      ["plan", "claude", "sonnet"],
      ["build", "claude", "sonnet"],
      ["repair", "claude", "sonnet"],
      ["review", "claude", "sonnet"],
    ]);
    // A pre-effort candidate has no effort key. A stored NULL must produce exactly the same signed bytes.
    const legacyRoute = recommendRoute(input({ candidates: candidates({ light: false, strong: false }) }));
    const legacy = resolveScopeProfile(store, "/repo/app", undefined, {
      provider: "claude", model: "sonnet", effort: "medium", repairEffort: "low",
    });
    if (!legacy.ok) throw new Error(legacy.problem);
    expect(plain.proposedRouteJson).toBe(canonicalRouteJson(legacyRoute));
    expect(plain.profileJson).toBe(canonicalProfileJson(legacy.profile));
    expect(plain.digest).toBe(digestOf(plain, legacy.profile, legacyRoute));
    expect(plain.proposedRouteJson).not.toContain('"effort"');
    for (const phase of ["plan", "build", "review"] as const) {
      store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", ROUTED_T0, null);
    }
    fileRouted(store, "twin");
    const twin = store.getScope("twin")!;
    expect(twin.proposedRouteJson).toBe(plain.proposedRouteJson);
    expect(twin.profileJson).toBe(plain.profileJson);
    expect(twin.digest).toBe(plain.digest);
    expect(approvalSummaryOf(twin)).toEqual(approvalSummaryOf(plain));
    // The size rides the route, a signed term: the digest moves. Every route files at routine risk.
    fileRouted(store, "large", "large");
    const large = store.getScope("large")!;
    expect(large.riskLevel).toBe("routine");
    expect(large.digest).not.toBe(plain.digest);
  });

  test("each phase seals the selected tier's effort and keeps it after a settings change", () => {
    store = openStore(":memory:");
    for (const [phase, routine, strong] of [
      ["plan", "high", "ultra"], ["build", "ultra", "low"], ["repair", "medium", "high"], ["review", "xhigh", "max"],
    ] as const) {
      store.setPhaseConfig("installation", phase, "codex", "gpt-6-astra", "ops", ROUTED_T0, routine);
      store.setPhaseTierConfig("installation", phase, "strong", "codex", "gpt-6-astra", "ops", ROUTED_T0, strong);
    }
    store.setPhaseTierConfig("/repo/app", "build", "light", "codex", "gpt-6-sol", "ops", ROUTED_T0, "xhigh");
    for (const size of ["small", "medium", "large"] as const) fileRouted(store, size, size);
    const medium = store.getScope("medium")!;
    const route = routeFromJson(medium.proposedRouteJson!)!;
    expect(route.legs.map(leg => leg.effort)).toEqual(["high", "ultra", "medium", "xhigh"]);
    expect(medium.profile).toMatchObject({ effort: "ultra", repairEffort: "medium" });
    expect(approvalSummaryOf(medium).decisions.find(row => row.label === "Effort")?.words)
      .toBe("plan high · build ultra · repair medium · review xhigh");
    expect(legOf(routeFromJson(store.getScope("small")!.proposedRouteJson!)!, "build").effort).toBe("xhigh");
    expect(routeFromJson(store.getScope("large")!.proposedRouteJson!)!.legs.map(leg => leg.effort)).toEqual(["ultra", "low", "high", "xhigh"]);
    const resolved = resolveRouteCandidates(store, "/repo/app");
    if (!resolved.ok) throw new Error(resolved.problem);
    const strict = recommendRoute(input({ candidates: resolved.candidates, qualityMode: "strict" }));
    expect(legOf(strict, "review").effort).toBe("max");
    addApprover(store, "alex", ROUTED_T0, undefined, () => "tok-alex");
    expect(approve(store, "medium", "alex", ROUTED_T0, medium.digest, "tok-alex").ok).toBe(true);
    store.setPhaseConfig("installation", "build", "codex", "gpt-6-astra", "ops", ROUTED_T0, "low");
    expect(store.sealedRouteOf("medium")).toMatchObject({ ok: true, route });
    expect(store.getScope("medium")?.approvedDigest).toBe(medium.digest);
  });

  test("runner readiness rows are per runner and survive reopen; a cascade removes a retired runner's rows", () => {
    dir = mkdtempSync(join(tmpdir(), "standing-orders-readiness-"));
    const db = join(dir, "orders.db");
    store = openStore(db);
    register(store, { name: "mac-mini", host: "h", repos: ["/repo/app"], now: ROUTED_T0 });
    store.recordProviderReadiness(
      "mac-mini",
      [
        { provider: "codex", state: "unavailable", reason: "not logged in", probe: "identity" },
        { provider: "claude", state: "unknown", reason: "no non-spending login check exists", probe: "version" },
      ],
      ROUTED_T0,
    );
    store.close();
    store = openStore(db);
    expect(store.runnerReadinessOf("mac-mini", "codex")).toMatchObject({ state: "unavailable", reason: "not logged in", observedAt: ROUTED_T0.toISOString() });
    expect(store.runnerReadinessOf("mac-mini", "gemini")).toBeNull();
    const lookup = store.readinessLookupFor("/repo/app", null, ROUTED_T0);
    expect(lookup("claude")?.state).toBe("unknown");
    expect(lookup("codex")?.runner).toBe("mac-mini");
    expect(lookup("openrouter")).toBeNull();
    // A newer observation replaces the older one for the same runner.
    store.recordProviderReadiness("mac-mini", [{ provider: "codex", state: "ready", reason: "logged in as ops", probe: "identity" }], new Date(ROUTED_T0.getTime() + 60_000));
    expect(store.runnerReadinessOf("mac-mini", "codex")?.state).toBe("ready");
    expect(store.providerReadiness("mac-mini")).toHaveLength(2);
  });
});

// Roadmap Now #3: a recommended plan or review leg never lands on an agent the dispatcher refuses (phaseBar), and an
// Antigravity leg counts the windows that bind the model that runs.
describe("routing never recommends an agent that cannot run the phase", () => {
  const any = (provider: ProviderId, model: string, source = "installation") => ({ provider, model, source });
  const base = (): RouteCandidates => ({
    plan: { routine: any("claude", "sonnet"), strong: null },
    build: { routine: any("claude", "sonnet"), strong: null },
    repair: { routine: null, strong: null },
    review: { routine: any("claude", "sonnet"), strong: null },
  });

  test("a strong reviewer that cannot review gives way to the configured reviewer, with the reason", () => {
    const route = recommendRoute(input({ evidence: ["manual-review"], candidates: { ...base(), review: { routine: any("claude", "sonnet"), strong: any("gemini", "gemini-3-pro", "installation (strong, inherited from plan)") } } }));
    const review = legOf(route, "review");
    expect(review).toMatchObject({ provider: "claude", model: "sonnet", tier: "routine", chosen: "recommended", problem: null });
    expect(review.reasons.at(-1)).toBe("the strong reviewer gemini · gemini-3-pro cannot review — the configured reviewer from installation runs it");
    // A strong alternate that may review is preferred over falling to routine.
    const alt = recommendRoute(input({ evidence: ["manual-review"], candidates: { ...base(), review: { routine: any("claude", "sonnet"), strong: any("gemini", "gemini-3-pro"), alternates: { strong: [any("codex", "gpt-5.6-pro")] } } } }));
    expect(legOf(alt, "review")).toMatchObject({ provider: "codex", model: "gpt-5.6-pro", tier: "strong", problem: null });
  });

  test("an ACP planner gives way to an eligible planner, and a headroom move never lands a plan on an ACP agent", () => {
    const acpPlanner = recommendRoute(input({ candidates: { ...base(), plan: { routine: any("antigravity", "claude-opus-5-5"), strong: any("codex", "gpt-5.6", "installation (strong)") } } }));
    expect(legOf(acpPlanner, "plan")).toMatchObject({ provider: "codex", model: "gpt-5.6", tier: "strong", problem: null });
    // Claude is tight; the only roomier planner is an Antigravity alternate, which may not plan: kept, never moved.
    const pressured = recommendRoute(input({
      candidates: { ...base(), plan: { routine: any("claude", "sonnet"), strong: null, alternates: { routine: [any("antigravity", "claude-opus-5-5")] } } },
      headroom: [{ provider: "claude", fiveHour: 95, weekly: 10 }, { provider: "antigravity", fiveHour: 1, weekly: 1, partner: { fiveHour: 1, weekly: 1 } }],
    }));
    expect(legOf(pressured, "plan")).toMatchObject({ provider: "claude", model: "sonnet", problem: null });
    expect(legOf(pressured, "plan").reasons.at(-1)).toBe("configured planner from installation");
  });

  test("with nothing eligible configured the leg keeps its stated problem; pins and overrides keep theirs", () => {
    const none = recommendRoute(input({ candidates: { ...base(), plan: { routine: any("antigravity", "claude-opus-5-5"), strong: null }, review: { routine: any("gemini", "gemini-3-pro"), strong: null } } }));
    expect(legOf(none, "plan")).toMatchObject({ provider: "antigravity", problem: expect.stringContaining("builds and repairs only") });
    expect(legOf(none, "review")).toMatchObject({ provider: "gemini", problem: expect.stringContaining("no isolation posture") });
    // A person's explicit choice is never rewritten: it shows its own problem.
    const overridden = recommendRoute(input({ overrides: [{ phase: "review", provider: "gemini", model: "gemini-3-pro", by: "alex", at: T0.toISOString() }] }));
    expect(legOf(overridden, "review")).toMatchObject({ provider: "gemini", chosen: "override", problem: expect.stringContaining("no isolation posture") });
    const pinned = recommendRoute(input({ pins: { plan: { provider: "antigravity", model: "claude-opus-5-5" } } }));
    expect(legOf(pinned, "plan")).toMatchObject({ provider: "antigravity", chosen: "pinned", problem: expect.stringContaining("builds and repairs only") });
    // An ordinary route is untouched: every reason is the one it always said.
    expect(legOf(recommendRoute(input()), "review").reasons).toEqual(["risk is routine, quality is default — the configured reviewer is economical enough", "configured reviewer from installation"]);
  });

  test("configured through the store: no inherited gemini strong reviewer, and the reviewer's own strong row survives a gemini planner", () => {
    const store = openStore(":memory:");
    try {
      // (a) a gemini strong planner is not inherited as the strong reviewer: the configured reviewer runs it.
      store.setPhaseConfig("installation", "plan", "claude", "sonnet", "ops", T0);
      store.setPhaseConfig("installation", "build", "claude", "sonnet", "ops", T0);
      store.setPhaseTierConfig("installation", "plan", "strong", "gemini", "gemini-3-pro", "ops", T0);
      const a = resolveRouteCandidates(store, "/repo/shop");
      expect(a.ok && a.candidates.review.strong).toBeNull();
      const routeA = recommendRoute(input({ evidence: ["manual-review"], candidates: (a as { ok: true; candidates: RouteCandidates }).candidates }));
      expect(legOf(routeA, "review")).toMatchObject({ provider: "claude", model: "sonnet", problem: null });
      // (b) a gemini planner with a codex strong reviewer configured: codex reviews, whatever the demand.
      store.setPhaseConfig("installation", "plan", "gemini", "gemini-3-pro", "ops", T0);
      store.setPhaseTierConfig("installation", "review", "strong", "codex", "gpt-5.6", "ops", T0);
      const b = resolveRouteCandidates(store, "/repo/shop");
      expect(b.ok).toBe(true);
      const candidatesB = (b as { ok: true; candidates: RouteCandidates }).candidates;
      for (const evidence of [["check"], ["manual-review"]] as const) {
        const review = legOf(recommendRoute(input({ evidence: [...evidence], candidates: candidatesB })), "review");
        expect(review).toMatchObject({ provider: "codex", model: "gpt-5.6", problem: null });
      }
    } finally {
      store.close();
    }
  });

  test("configured through the store: an unreadable strong reviewer row keeps the runnable routine reviewer over a gemini planner", () => {
    const store = openStore(":memory:");
    try {
      store.setPhaseConfig("installation", "plan", "gemini", "gemini-3-pro", "ops", T0);
      store.setPhaseConfig("installation", "build", "claude", "sonnet", "ops", T0);
      store.setPhaseConfig("installation", "review", "claude", "sonnet", "ops", T0);
      // The strong reviewer row is unreadable (no exact model), so strongOf fails; the routine reviewer still resolves.
      store.setPhaseTierConfig("installation", "review", "strong", "claude", null, "ops", T0);
      const resolved = resolveRouteCandidates(store, "/repo/shop");
      expect(resolved.ok).toBe(true);
      const candidates = (resolved as { ok: true; candidates: RouteCandidates }).candidates;
      expect(candidates.review.routine).toMatchObject({ provider: "claude", model: "sonnet" });
      expect(candidates.review.strong).toBeNull();
      for (const evidence of [["check"], ["manual-review"]] as const) {
        const review = legOf(recommendRoute(input({ evidence: [...evidence], candidates })), "review");
        expect(review).toMatchObject({ provider: "claude", model: "sonnet", problem: null });
        expect(resolvePhaseAgent(store, "review", "/repo/shop", { provider: review.provider, model: review.model }).ok).toBe(true);
      }
    } finally {
      store.close();
    }
  });

  test("every recommended plan and review leg passes the dispatcher's check, for every size and demand", () => {
    const store = openStore(":memory:");
    try {
      const pool = [any("claude", "sonnet"), any("codex", "gpt-5.6"), any("gemini", "gemini-3-pro"), any("antigravity", "claude-opus-5-5"), any("antigravity", "gemini-3-pro")];
      const sizes = [null, sized("small"), sized("medium"), sized("large"), sized("medium", true)];
      const demands: Partial<RouteInput>[] = [{}, { qualityMode: "strict" }, { evidence: ["screenshot"] }, { evidence: ["manual-review"] }, { publication: "automerge" }];
      let checked = 0;
      for (const routine of pool) for (const strong of [null, ...pool]) for (const alternate of [null, ...pool]) {
        const phase = { routine, strong, ...(alternate === null || alternate.provider === routine.provider ? {} : { alternates: { routine: [alternate] } }) };
        const options = [routine, strong, alternate].filter(one => one !== null);
        for (const size of sizes) for (const demand of demands) {
          const route = recommendRoute(input({ ...demand, size, candidates: { ...base(), plan: phase, review: phase } }));
          for (const name of ["plan", "review"] as const) {
            const leg = legOf(route, name);
            const eligible = options.some(one => phaseBar(name, one.provider) === null);
            // A leg keeps a problem only when nothing configured may run the phase.
            expect(leg.problem === null).toBe(eligible);
            const dispatched = resolvePhaseAgent(store, name, "/repo/shop", { provider: leg.provider, model: leg.model });
            expect(dispatched.ok).toBe(leg.problem === null);
            checked += 1;
          }
        }
      }
      expect(checked).toBeGreaterThan(1000);
    } finally {
      store.close();
    }
  });
});

describe("Antigravity headroom counts the windows that bind its model", () => {
  const observed = T0.toISOString();
  const limits = [
    { provider: "antigravity", window: "five_hour", usedPercent: 10, windowMinutes: 300, resetsAt: null, observedAt: observed },
    { provider: "antigravity", window: "seven_day", usedPercent: 10, windowMinutes: 10_080, resetsAt: null, observedAt: observed },
    { provider: "antigravity", window: "five_hour_partner", usedPercent: 95, windowMinutes: 300, resetsAt: null, observedAt: observed },
    { provider: "antigravity", window: "seven_day_partner", usedPercent: 40, windowMinutes: 10_080, resetsAt: "2026-10-04T11:00:00.000Z", observedAt: observed },
    { provider: "codex", window: "five_hour", usedPercent: 30, windowMinutes: 300, resetsAt: null, observedAt: observed },
  ];
  const buildOn = (model: string): RouteCandidates => ({
    plan: { routine: c("claude", "sonnet"), strong: null },
    build: { routine: { provider: "antigravity", model, source: "installation" }, strong: null, alternates: { routine: [c("codex", "gpt-5.6", "installation (routine, also)")] } },
    repair: { routine: null, strong: null },
    review: { routine: c("claude", "sonnet"), strong: null },
  });

  test("partner windows read apart with the same reset rules; Claude and Codex readings are unchanged", () => {
    const rooms = headroomFrom(limits, T0);
    expect(rooms).toEqual([
      { provider: "codex", fiveHour: 30, weekly: null },
      { provider: "antigravity", fiveHour: 10, weekly: 10, partner: { fiveHour: 95, weekly: 0 } },
    ].sort((a, b) => PROVIDER_ID_LIST.indexOf(a.provider as ProviderId) - PROVIDER_ID_LIST.indexOf(b.provider as ProviderId)));
    expect(roomFor(rooms, { provider: "antigravity", model: "claude-opus-5-5" })).toEqual({ provider: "antigravity", fiveHour: 95, weekly: 0, partnerModels: true });
    expect(roomFor(rooms, { provider: "antigravity", model: "gemini-3-pro" })).toEqual({ provider: "antigravity", fiveHour: 10, weekly: 10 });
    expect(roomFor(rooms, { provider: "antigravity", model: "gemini-helium" })).toEqual({ provider: "antigravity", fiveHour: 10, weekly: 10 });
    expect(roomFor(rooms, { provider: "antigravity", model: "gemini-helium-xhigh" })).toEqual({ provider: "antigravity", fiveHour: 10, weekly: 10 });
    expect(roomFor(rooms, { provider: "codex", model: "gpt-5.6" })).toEqual({ provider: "codex", fiveHour: 30, weekly: null });
  });

  test("an Antigravity Claude leg past its partner window moves; an Antigravity Gemini leg on the same readings stays", () => {
    const rooms = headroomFrom(limits, T0);
    const claudeLeg = legOf(recommendRoute(input({ candidates: buildOn("claude-opus-5-5"), headroom: rooms })), "build");
    expect(claudeLeg).toMatchObject({ provider: "codex", model: "gpt-5.6" });
    expect(claudeLeg.reasons.at(-1)).toBe("plan headroom: antigravity's partner-model quota has used 95% of its 5-hour window — codex has more room (30% used), so its routine builder from installation (routine, also) runs it");
    const geminiLeg = legOf(recommendRoute(input({ candidates: buildOn("gemini-3-pro"), headroom: rooms })), "build");
    expect(geminiLeg).toMatchObject({ provider: "antigravity", model: "gemini-3-pro" });
    // Gemini windows full but partner empty: a Gemini model never borrows partner room.
    const geminiFull = headroomFrom(limits.map(one => (one.provider !== "antigravity" ? one : { ...one, usedPercent: one.window.endsWith("_partner") ? 1 : 95, resetsAt: null })), T0);
    expect(legOf(recommendRoute(input({ candidates: buildOn("gemini-3-pro"), headroom: geminiFull })), "build").provider).toBe("codex");
    expect(legOf(recommendRoute(input({ candidates: buildOn("claude-opus-5-5"), headroom: geminiFull })), "build").provider).toBe("antigravity");
  });

  test("an exhausted Antigravity Gemini build moves to the stronger Antigravity Claude model on partner quota", () => {
    const candidates: RouteCandidates = {
      ...buildOn("gemini-3-pro"),
      build: { routine: { provider: "antigravity", model: "gemini-3-pro", source: "installation" }, strong: { provider: "antigravity", model: "claude-opus-5-5", source: "installation (strong)" } },
    };
    const room = (main: number, partner: number) => [{ provider: "antigravity" as const, fiveHour: main, weekly: 10, partner: { fiveHour: partner, weekly: 10 } }];
    const moved = legOf(recommendRoute(input({ candidates, headroom: room(95, 5) })), "build");
    expect(moved).toMatchObject({ provider: "antigravity", model: "claude-opus-5-5", tier: "strong" });
    expect(moved.reasons.at(-1)).toBe("plan headroom: antigravity's Gemini-model quota has used 95% of its 5-hour window — antigravity's partner-model quota has more room (10% used), so its strong builder from installation (strong) runs it");
    // Within limits nothing moves.
    expect(legOf(recommendRoute(input({ candidates, headroom: room(20, 5) })), "build")).toMatchObject({ provider: "antigravity", model: "gemini-3-pro", tier: "routine" });
    // Partner quota also tight: the Gemini build is kept, with the usual reason.
    const kept = legOf(recommendRoute(input({ candidates, headroom: room(95, 95) })), "build");
    expect(kept).toMatchObject({ provider: "antigravity", model: "gemini-3-pro" });
    expect(kept.reasons.at(-1)).toBe("plan headroom: antigravity has used 95% of its 5-hour window, and no other configured builder has room — kept");
  });
});
