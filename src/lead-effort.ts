import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { codexHomeDir } from "./provider-home.js";
import { claudeEfforts, CLAUDE_EFFORTS } from "./claude-efforts.js";
import { codexModelSchema, codexModelsCacheSchema } from "./contracts/model-catalog.js";
import { effortLevelSchema, type EffortLevel } from "./contracts/provider.js";

export type LeadEffort = EffortLevel | "persistent";
const levels: LeadEffort[] = [...effortLevelSchema.options, "persistent"];
export const effortProblem = "This model doesn’t offer that effort. Choose Auto or another level.";

type Models = (typeof codexModelSchema._output)[];
let cached: { key: string; models: Models } | undefined;

/** The Codex CLI's own list — account-specific, maintained by the CLI. */
function listedModels(directory = codexHomeDir()): Models {
  try {
    const path = join(directory, "models_cache.json");
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size >= 2_000_000) return [];
    const key = JSON.stringify([path, stat.mtimeMs, stat.size, stat.ino]);
    if (cached?.key === key) return cached.models;
    const data = codexModelsCacheSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    const models = (data.success ? data.data.models : []).flatMap(entry => {
      const one = codexModelSchema.safeParse(entry);
      return one.success ? [one.data] : [];
    }).slice(0, 30);
    cached = { key, models };
    return models;
  } catch { cached = undefined; return []; }
}

function modelNames(models: Models) {
  return models.map(one => ({ id: one.slug, name: typeof one.display_name === "string" ? one.display_name.slice(0, 80) : one.slug }));
}

export function codexCatalog(home?: string) {
  return modelNames(listedModels(join(home ?? homedir(), ".codex")));
}

function leadEfforts(provider: string, model: string, source?: Models | string): readonly LeadEffort[] {
  if (model === "default") return [];
  if (provider === "claude-subscription") return claudeEfforts(model, CLAUDE_EFFORTS);
  if (provider !== "codex-subscription") return [];
  const models = Array.isArray(source) ? source : listedModels(source);
  const raw = models.find(one => one.slug === model)?.supported_reasoning_levels;
  if (!Array.isArray(raw)) return [];
  const offered = new Set(raw.map(one => typeof one === "string" ? one : one?.effort));
  return levels.filter(level => offered.has(level));
}

export function leadCatalog(home?: string) {
  const catalog = listedModels(join(home ?? homedir(), ".codex"));
  const effortsFor = (provider: string, model: string) => leadEfforts(provider, model, catalog);
  const display = (config: { provider: string; model: string; effort?: LeadEffort | null } | null) =>
    config && resolveLeadEffort(config.provider, config.model, config.effort, catalog);
  return { models: modelNames(catalog), effortsFor, display };
}

export function resolveLeadEffort(provider: string, model: string, requested: unknown, source?: Models | string) {
  if (requested == null) return { effort: null };
  const effort = leadEfforts(provider, model, source).find(one => one === requested);
  return effort ? { effort } : { effort: null, effortUnavailable: true };
}

export function savedLeadEffort(raw: unknown, provider: string, model: string) {
  if (typeof raw === "string") {
    try {
      const saved = JSON.parse(raw);
      if (saved?.provider === provider && saved.model === model) return { effort: levels.find(one => one === saved.effort) ?? null };
    } catch { return { effort: null }; }
  }
  return { effort: null };
}
