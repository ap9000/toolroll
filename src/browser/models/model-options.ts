import type { CustomAgent, StepChoice, StepKey, StepModel } from "../../settings-data.js";

export type PickerStep = StepKey | "single";
export type ModelGroup = { agent: string; models: StepModel[]; disabled: boolean };

export function fitsStep(model: CustomAgent, step: PickerStep): boolean {
  return step === "single"
    ? model.steps.includes("plan") && model.steps.includes("build") && model.steps.includes("review")
    : model.steps.includes(step);
}

/** Keep catalogue order and defaults, but prefer the selected id, then an exact id over a Claude alias. */
export function pickerModels(models: StepModel[], value: StepChoice | null, needle = ""): StepModel[] {
  // Pair each alias at most once. Two exact ids are distinct even if their labels match.
  const pairs = new Map<StepModel, StepModel | null>();
  for (const alias of models) {
    if (alias.provider !== "claude" || !/^(opus|sonnet|haiku|fable)$/.test(alias.id)) continue;
    const exact = models.find(item => item.provider === "claude" && item.id.startsWith("claude-")
      && item.label === alias.label && !pairs.has(item));
    if (exact) {
      pairs.set(alias, exact);
      pairs.set(exact, alias);
    }
  }
  return models.flatMap(first => {
    const other = pairs.get(first);
    if (other === null) return [];
    const words = [first.label, first.id, first.agent, first.provider, other?.id ?? ""];
    if (other) pairs.set(other, null);
    if (needle && !words.some(word => word.toLowerCase().includes(needle))) return [];
    if (!other) return [first];
    const useOther = matchesChoice(other, value) || (!matchesChoice(first, value) && other.id.startsWith("claude-"));
    return [{
      ...first, id: useOther ? other.id : first.id,
      steps: [...new Set([...first.steps, ...other.steps])],
      efforts: [...new Set([...first.efforts, ...other.efforts])],
    }];
  });
}

export function modelGroups(models: StepModel[], query: string, step: PickerStep, value: StepChoice | null = null): ModelGroup[] {
  const needle = query.trim().toLowerCase();
  const available = new Map<string, ModelGroup>();
  const unavailable = new Map<string, ModelGroup>();
  const rows = pickerModels(models, value, needle);
  const idKey = (model: StepModel) => JSON.stringify([model.agent, model.id]);
  const seen = new Set(rows.filter(model => fitsStep(model, step)).map(idKey));
  for (const model of rows) {
    const disabled = !fitsStep(model, step);
    if (disabled && seen.has(idKey(model))) continue;
    if (disabled) seen.add(idKey(model));
    const groups = disabled ? unavailable : available;
    let group = groups.get(model.agent);
    if (!group) {
      group = { agent: model.agent, models: [], disabled };
      groups.set(model.agent, group);
    }
    group.models.push(model);
  }
  return [...available.values(), ...unavailable.values()];
}

/** Eligibility includes providers with no catalogue entries. */
export function customAgents(models: CustomAgent[], step: PickerStep) {
  const agents = new Map<string, string>();
  for (const model of models) {
    if (fitsStep(model, step)) agents.set(model.provider, model.agent);
  }
  return Array.from(agents, ([provider, agent]) => ({ provider, agent }));
}

export function matchesChoice(model: StepModel, value: StepChoice | null): boolean {
  return model.provider === value?.provider && model.id === value.model;
}

export function initialEffort(model: StepModel, value: StepChoice | null): string | null {
  if (matchesChoice(model, value) && value?.effort && model.efforts.includes(value.effort)) return value.effort;
  if (model.defaultEffort && model.efforts.includes(model.defaultEffort)) return model.defaultEffort;
  return model.efforts[Math.floor(model.efforts.length / 2)] ?? null;
}
