import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { codexModelSchema, codexModelsCacheSchema } from "./contracts/model-catalog.js";
import { effortLevelSchema, type EffortLevel } from "./contracts/provider.js";

export type LeadEffort = EffortLevel | "persistent";
export const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const levels: LeadEffort[] = [...effortLevelSchema.options, "persistent"];
export const effortProblem = "This model doesn’t offer that effort. Choose Auto or another level.";

/** The Codex CLI's own list — account-specific, maintained by the CLI. */
function listedModels(home = homedir()) {
  try {
    const path = join(home, ".codex", "models_cache.json");
    if (lstatSync(path).size >= 2_000_000) return [];
    const data = codexModelsCacheSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    return (data.success ? data.data.models : []).flatMap(entry => {
      const one = codexModelSchema.safeParse(entry);
      return one.success ? [one.data] : [];
    }).slice(0, 30);
  } catch { return []; }
}

export function codexCatalog(home?: string) {
  return listedModels(home).map(one => ({ id: one.slug, name: typeof one.display_name === "string" ? one.display_name.slice(0, 80) : one.slug }));
}

export function leadEfforts(provider: string, model: string, catalog?: ReturnType<typeof listedModels>): readonly LeadEffort[] {
  if (model === "default") return [];
  if (provider === "claude-subscription") return CLAUDE_EFFORTS;
  if (provider !== "codex-subscription") return [];
  const raw = (catalog ?? listedModels()).find(one => one.slug === model)?.supported_reasoning_levels;
  if (!Array.isArray(raw)) return [];
  const offered = new Set(raw.map(one => typeof one === "string" ? one : one?.effort));
  return levels.filter(level => offered.has(level));
}

export function leadCatalog(home?: string) {
  const catalog = listedModels(home);
  return (provider: string, model: string) => leadEfforts(provider, model, catalog);
}

export function resolveLeadEffort(provider: string, model: string, requested: unknown) {
  if (requested == null) return { effort: null };
  const effort = leadEfforts(provider, model).find(one => one === requested);
  return effort ? { effort } : { effort: null, effortUnavailable: true };
}

export function savedLeadEffort(raw: unknown, provider: string, model: string) {
  if (typeof raw === "string") {
    try {
      const saved = JSON.parse(raw);
      if (saved?.provider === provider && saved.model === model) return resolveLeadEffort(provider, model, saved.effort);
    } catch { return { effort: null, effortUnavailable: true }; }
  }
  return { effort: null };
}
