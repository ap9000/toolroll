import { expect, test } from "vitest";
import { customAgents, fitsStep, initialEffort, matchesChoice, modelGroups } from "./model-options.js";
import type { StepModel } from "../../settings-data.js";

const base: StepModel = {
  provider: "openai", agent: "Codex", id: "gpt-main", label: "Flagship",
  steps: ["build", "plan", "review"], efforts: ["low", "medium", "high"], defaultEffort: "high",
};
const small: StepModel = { ...base, id: "gpt-small", label: "Mini", steps: ["build", "repair"] };
const other: StepModel = { ...base, provider: "claude", agent: "Claude", id: "opus", label: "Opus" };
const models = [small, other, base];

test("Single needs plan, build and review on one model, irrespective of repair", () => {
  expect(fitsStep(base, "single")).toBe(true);
  for (const step of base.steps) {
    const missing = { ...base, steps: base.steps.filter(key => key !== step) };
    expect(fitsStep(missing, "single")).toBe(false);
    expect(fitsStep(missing, step)).toBe(false);
  }
  expect(fitsStep(small, "repair")).toBe(true);
});

test("matching rows stay in provider order within each agent, unavailable groups last", () => {
  expect(modelGroups(models, "", "build")).toEqual([
    { agent: "Codex", disabled: false, models: [small, base] },
    { agent: "Claude", disabled: false, models: [other] },
  ]);
  expect(modelGroups(models, "", "single")).toEqual([
    { agent: "Claude", disabled: false, models: [other] },
    { agent: "Codex", disabled: false, models: [base] },
    { agent: "Codex", disabled: true, models: [small] },
  ]);
});

test("a Claude alias and its saved exact id share one position and keep the current selection", () => {
  const exact: StepModel = { ...other, id: "claude-opus-5-5", steps: ["repair"], efforts: ["high", "max"] };
  const next = { ...other, id: "sonnet", label: "Sonnet" };
  const list = [other, next, exact];
  const [merged, second] = modelGroups(list, "", "build")[0]!.models;
  expect(merged).toEqual({ ...other, id: exact.id, steps: [...other.steps, "repair"], efforts: [...other.efforts, "max"] });
  expect(second).toEqual(next);
  for (const item of [other, exact]) {
    const current = { provider: item.provider, label: item.label, model: item.id, effort: "max" };
    const groups = modelGroups(list, "", "repair", current);
    const selected = groups[0]!.models[0]!;
    expect(groups.flatMap(group => group.models)).toHaveLength(2);
    expect(matchesChoice(selected, current)).toBe(true);
    expect(initialEffort(selected, current)).toBe("max");
  }
});

test("distinct ids sharing a label stay selectable and searchable, including a merged Claude id", () => {
  const variants = ["low", "high", "xhigh"].map(level => ({
    ...base, provider: "antigravity", agent: "Gemini", label: "Gemini 4 Neon", id: `gemini-4-neon-${level}`, efforts: [],
  }));
  const exact = { ...other, id: "claude-opus-5-5" };
  const second = { ...exact, id: "claude-opus-custom" };
  const list = [...variants, other, exact, second];
  const selected = { provider: other.provider, label: other.label, model: other.id, effort: null };
  const ids = (query: string) => modelGroups(list, query, "build", selected)
    .flatMap(group => group.disabled ? [] : group.models.map(model => model.id));
  expect(ids("")).toEqual([...variants.map(model => model.id), other.id, second.id]);
  for (const model of [...variants, second]) expect(ids(model.id)).toEqual([model.id]);
  expect(ids(exact.id)).toEqual([other.id]);
});

test("Gemini appears once per id, available whenever either provider fits", () => {
  const cli: StepModel = { ...base, provider: "gemini", agent: "Gemini", steps: ["plan"] };
  const agy: StepModel = { ...cli, provider: "antigravity", steps: ["build", "repair"] };
  for (const step of ["plan", "build", "single"] as const) {
    expect(modelGroups([cli, agy], "", step)).toEqual([
      { agent: "Gemini", disabled: step === "single", models: [step === "build" ? agy : cli] },
    ]);
  }
});

test.each([
  ["  gPt-  ", [base, small]], ["FLAGSHIP", [base]], ["codex", [base, small]],
  ["OpenAI", [base, small]], ["small", [small]], ["custom/model", []],
] as const)("searches model ids, labels and agents for %s", (query, expected) => {
  expect(modelGroups(models, query, "single").flatMap(group => group.models)).toEqual(expected);
});

test("custom ids can only use agents available for this step, once per provider", () => {
  expect(customAgents(models, "repair")).toEqual([{ provider: "openai", agent: "Codex" }]);
  expect(customAgents([small, other], "single")).toEqual([{ provider: "claude", agent: "Claude" }]);
  expect(customAgents([small, base], "build")).toHaveLength(1);
});

test("only a valid effort saved for this exact model outranks the default and midpoint", () => {
  const saved = { provider: base.provider, model: base.id, label: base.label, effort: "low" };
  expect(initialEffort(base, saved)).toBe("low");
  expect(initialEffort(base, { ...saved, effort: null })).toBe("high");
  expect(initialEffort(base, { ...saved, model: small.id })).toBe("high");
  expect(initialEffort(base, { ...saved, provider: other.provider })).toBe("high");
  expect(initialEffort({ ...base, defaultEffort: "missing" }, { ...saved, effort: "old" })).toBe("medium");
});
