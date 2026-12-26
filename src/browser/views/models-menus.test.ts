import { expect, test } from "vitest";
import { resolveRouteCandidates } from "../../agentconfig.js";
import { checkScope } from "../../model-choices.js";
import type { Store } from "../../store.js";
import { isEffortLevel } from "../../contracts/provider.js";
import { legOf, recommendRoute, routeProblems } from "../../phase-routing.js";
import type { StepChoice, StepKey, StepRow, StepSlot } from "../../settings-data.js";
import { editStep, isSingle, resolveSteps, sameAsBuild, sameSizes, singleSteps, sizeChoice, sizeName, stepFields } from "../../step-draft.js";

const choice = (model: string, effort: string | null = null): StepChoice => ({ provider: "claude", model, label: model, effort });
const plan = choice("main");
const keys: StepKey[] = ["plan", "build", "repair", "review"];
const empty = () => resolveSteps(keys.map(key => ({
  key, own: null, installation: null,
  slots: (key === "build" ? ["light", "strong"] : ["strong"]).map(size => ({ key: `${key}-${size}`, own: null, installation: null })),
})));

test("Single writes every step and effort, clears repair and sizes and retains no hidden draft ids", () => {
  expect(isSingle(empty())).toBe(true);
  const saved = singleSteps(empty(), plan);
  expect(isSingle(saved)).toBe(true);
  const custom = editStep(editStep(saved, "build", choice("custom/model", "high")), "repair", choice("exception"), "repair-strong");
  expect(isSingle(custom)).toBe(false);
  expect(stepFields(custom)).toMatchObject({ build: "claude|custom/model", "build-effort": "high", "repair-strong": "claude|exception" });
  const fields = stepFields(singleSteps(custom, choice("new", "low")));
  expect(Object.keys(fields)).toHaveLength(18);
  for (const row of saved) {
    expect(fields[row.key]).toBe(row.key === "repair" ? "clear" : "claude|new");
    expect(fields[`${row.key}-effort`]).toBe(row.key === "repair" ? "auto" : "low");
    for (const slot of row.slots) {
      expect(fields[slot.key]).toBe("clear");
      expect(fields[`${slot.key}-effort`]).toBe("auto");
    }
  }
  expect(isSingle(saved)).toBe(true);
});

test.each([false, true])("matching tiers travel with effort changes, distinct models remain visible (project %s)", project => {
  const source = singleSteps(empty(), plan);
  const build = source.find(row => row.key === "build")!;
  build.slots[0]![project ? "installation" : "own"] = choice("small");
  build.slots[1]![project ? "installation" : "own"] = plan;
  const draft = editStep(resolveSteps(source), "build", choice("main", "high"));
  expect(draft.find(row => row.key === "build")?.sizes.map(one => one.key)).toEqual(["build-light"]);
  expect(stepFields(draft)).toMatchObject({
    "build-strong": project ? "claude|main" : "clear", "build-strong-effort": project ? "high" : "auto",
    "build-light": project ? "clear" : "claude|small",
  });
  const cleared = sameSizes(draft, "build");
  expect(cleared.find(row => row.key === "build")?.sizes).toEqual([]);
  expect(stepFields(cleared)["build-light"]).toBe(project ? "claude|main" : "clear");
});

test("a size with its own effort survives an edit to the same routine model", () => {
  const saved = singleSteps(empty(), choice("main", "medium"));
  const sized = editStep(saved, "build", choice("main", "max"), "build-strong");
  const draft = editStep(sized, "build", choice("main", "low"));
  expect(stepFields(draft)).toMatchObject({ "build-strong": "claude|main", "build-strong-effort": "max" });
});

test("changing builder provider clears a conflicting large repair when it can follow Build", () => {
  const saved = editStep(singleSteps(empty(), plan), "repair", choice("other"), "repair-strong");
  const draft = editStep(saved, "build", { ...choice("sol"), provider: "codex" });
  expect(stepFields(draft)).toMatchObject({ repair: "clear", "repair-strong": "clear" });
});

test("a project masking installation repair shows the models used for small and large repairs", () => {
  const source = singleSteps(empty(), plan);
  const build = source.find(row => row.key === "build")!;
  build.slots[0]!.installation = choice("small");
  build.slots[1]!.installation = choice("large", "max");
  const repair = source.find(row => row.key === "repair")!;
  repair.installation = choice("other");
  repair.own = plan;
  const pinned = resolveSteps(source);
  expect(pinned.find(row => row.key === "repair")?.follows).toBeNull();
  const draft = sameAsBuild(pinned);
  const shown = draft.find(row => row.key === "repair")!;
  expect(shown).toMatchObject({ follows: null, effective: plan, sizes: [{ choice: choice("large") }] });
  const candidate = (item: StepChoice) => ({
    provider: "claude" as const, model: item.model, source: "project",
    ...(isEffortLevel(item.effort) ? { effort: item.effort } : {}),
  });
  const routine = candidate(plan);
  for (const size of ["small", "large"] as const) {
    const route = recommendRoute({ qualityMode: "default", evidence: [], publication: "none", overrides: [],
      size: { size, risky: false, source: "heuristic", reason: "" }, candidates: {
        plan: { routine, strong: null }, review: { routine, strong: null },
        build: { routine, light: candidate(build.slots[0]!.installation), strong: candidate(build.slots[1]!.installation) },
        repair: { routine: candidate(shown.own!), strong: candidate(shown.slots[0]!.own!) },
      } });
    const displayed = size === "large" ? shown.sizes[0]!.choice : shown.effective!;
    expect(legOf(route, "repair")).toMatchObject({ model: displayed.model, problem: null });
    expect(legOf(route, "repair").effort).toBeUndefined();
  }
});

test("clearing an equal review tier cannot put large tasks on a different strong planner", () => {
  const saved = singleSteps(empty(), plan);
  const withPlanner = editStep(saved, "plan", choice("other"), "plan-strong");
  expect(withPlanner.find(row => row.key === "review")?.sizes[0]?.choice.model).toBe("other");
  const unified = sameSizes(withPlanner, "review");
  expect(stepFields(unified)["review-strong"]).toBe("claude|main");
  const changed = editStep(unified, "review", choice("reviewer", "high"));
  expect(stepFields(changed)).toMatchObject({ "review-strong": "claude|reviewer", "review-strong-effort": "high" });
});

test("each step shows the routed model and effort at every size before and after edits", () => {
  const high = choice("main", "high"), other = choice("other"), codex = { ...choice("sol"), provider: "codex" };
  const values = [null, plan, high, other, codex];
  const sizes = ["medium", "small", "large", "strict"] as const;
  // Read the actual slots through the production resolver. No database, alternates or task overrides.
  function routes(rows: StepRow[]) {
    function read(scope: string, phase: string, tier?: string) {
      const row = rows.find(item => item.key === phase)!;
      const slot = tier ? row.slots.find(item => item.key === phase + "-" + tier)! : row;
      return scope === "project" ? slot.own : slot.installation;
    }
    const store = { phaseConfig: read, phaseTierConfig: read, phaseTierAlternates: () => [] } as unknown as Store;
    const result = resolveRouteCandidates(store, "project");
    if (!result.ok) {
      if (rows.find(row => row.key === result.phase)?.effective || !result.problem.includes("no exact model")) throw Error(result.problem);
      return [];
    }
    return sizes.map(size => recommendRoute({
      qualityMode: size === "strict" ? "strict" : "default", evidence: [], publication: "none", overrides: [],
      size: { size: size === "strict" ? "medium" : size, risky: false, source: "heuristic", reason: "" }, candidates: result.candidates,
    })).filter(route => {
      if (!routeProblems(route).length) return true;
      if (!legOf(route, "repair").problem || checkScope(store, "project", { rules: [] }).kind !== "invalid") {
        throw Error("Routed a problem the save accepts: " + routeProblems(route).join(", "));
      }
      return false;
    });
  }

  const id = (item: StepChoice | null) => item && [item.provider, item.model, item.effort].join("/");
  const cache = new Map<string, ReturnType<typeof routes>>();
  function check(rows: StepRow[], action: string) {
    // The same saved choices recur across scopes and edits. Always check the display, even on a cache hit.
    const slotId = (slot: StepSlot) => id(slot.own ?? slot.installation);
    const key = rows.map(row => [slotId(row), ...row.slots.map(slotId)].join(",")).join("|");
    const runs = cache.get(key) ?? routes(rows);
    cache.set(key, runs);
    for (const route of runs) {
      const size = route.qualityMode === "strict" ? "strict" : route.size!.size;
      const shown = (row: StepRow) => row.sizes.find(item => size === "small" ? item.key.endsWith("-light")
        : size === "strict" ? item.key.endsWith("-strong") : size === "large" && item.label === sizeName("build-strong"))?.choice;
      const build = rows.find(row => row.key === "build")!;
      const builder = shown(build) ?? build.effective;
      for (const row of rows) {
        const follows = row.follows === "build";
        const displayed = shown(row) ?? (follows && builder ? { ...builder, effort: null } : row.effective);
        if (size === "large" && row.key === "repair" && id(sizeChoice(row, "repair-strong", build)) !== id(displayed)) {
          throw Error("Repair picker disagrees with the large-task choice: " + key);
        }
        const leg = legOf(route, row.key);
        if (leg.problem || displayed?.model !== leg.model || displayed.provider !== leg.provider || displayed.effort !== (leg.effort ?? null)) {
          throw Error(`${action} ${key} ${size} ${row.key}: showed ${id(displayed)}, routed ${leg.provider}/${leg.model}/${leg.effort ?? ""} ${leg.problem ?? ""}`);
        }
      }
    }
  }

  for (const scope of ["own", "installation", "mixed"]) {
    for (let state = 0; state < values.length ** 5; state++) {
      const source = singleSteps(empty(), plan);
      if (scope === "mixed") {
        source[0]!.installation = plan;
        source[0]!.slots[0]!.installation = high;
      }
      const build = source[1]!, repair = source[2]!;
      [build, build.slots[1]!, build.slots[0]!, repair, repair.slots[0]!].forEach((slot, index) => {
        const value = values[Math.floor(state / values.length ** index) % values.length]!;
        slot.own = scope === "installation" ? null : value;
        slot.installation = scope === "installation" ? value : scope === "mixed" ? [other, high, plan, null, other][index]! : null;
      });
      const rows = resolveSteps(source);
      check(rows, scope);
      for (const value of values) {
        check(editStep(rows, "build", value), "build");
        const changed = editStep(rows, "build", value, "build-strong");
        check(changed, "build-strong");
        if (value && !repair.own && !repair.installation && !rows[2]!.sizes.length && changed[2]!.sizes.length) {
          throw Error("A hidden repair did not move with the strong builder");
        }
        check(editStep(rows, "build", value, "build-light"), "build-light");
        check(editStep(rows, "repair", value), "repair");
        check(editStep(rows, "repair", value, "repair-strong"), "repair-strong");
      }
      check(sameAsBuild(rows), "same as Build");
      check(sameSizes(rows, "build"), "same Build");
      const unified = sameSizes(rows, "repair");
      check(unified, "same Repair");
      if (rows[1]!.effective && !repair.own && !repair.installation && unified[2]!.sizes.length) throw Error("Repair stopped following Build");
      const single = singleSteps(rows, high);
      if (!isSingle(single)) throw Error("Single left a size exception");
      check(single, "Single");
      check(singleSteps(rows, null), "clear Single");
    }
  }
});
