import type { DetectedAgent } from "../agent-detect.js";
import { INSTALLATION_SCOPE } from "../agentconfig.js";
import { acpChatModels } from "../agent-thread/acp-chat.js";
import { CLAUDE_EFFORTS, geminiAgyModels, prettyClaudeLabel, codexSubscriptionModels, PI_DEFAULT_EFFORTS } from "../agent-thread/providers.js";
import { providerPaths } from "../design/provider-paths.js";
import { resolveSteps } from "../step-draft.js";
import { chatModels } from "../agent-thread/chat-models.js";
import { geminiChatAllowed, oneGeminiModels } from "../agent-thread/gemini-chat.js";
import { directChatProviderLabel, isDirectChatProvider } from "../agent-thread/direct-host.js";
import { isEffortLevel, providerEffort } from "../contracts/provider.js";
import { modelWords, runtimeStates } from "../model-catalog.js";
import { ALL_SLOTS, rowAt, rowProblem, slotKey, type Pair } from "../model-choices.js";
import { isProviderId, PROVIDER_IDS } from "../provider.js";
import type { CustomAgent, StepChoice, StepKey, StepModel } from "../settings-data.js";
import type { Store } from "../store.js";

const steps: StepKey[] = ["plan", "build", "repair", "review"];

/** A provider need not have advertised a model to accept an exact id. Use the save's eligibility rule. */
export function customStepAgents(): CustomAgent[] {
  return PROVIDER_IDS.map(provider => ({
    provider, agent: provider === "gemini" ? "Gemini CLI" : directChatProviderLabel(provider),
    steps: steps.filter(phase => !rowProblem({ slot: { phase, tier: "routine" }, to: { provider, model: "provider/model" } }, true)),
  }));
}

function effortLevels(provider: string, id: string, advertised?: readonly string[], saved?: string | null): string[] {
  if (!isProviderId(provider)) return [];
  if (provider === "antigravity" && advertised?.length === 0) return [];
  const levels = provider === "claude" ? (/^((claude-)?haiku)(-|$)/.test(id) ? CLAUDE_EFFORTS.slice(0, 3) : CLAUDE_EFFORTS)
    : provider === "pi" ? PI_DEFAULT_EFFORTS : advertised ?? [];
  const efforts = levels.filter(level => isEffortLevel(level) && providerEffort(level, provider) === level);
  if (isEffortLevel(saved) && providerEffort(saved, provider) === saved && !efforts.includes(saved)) efforts.push(saved);
  return efforts;
}

function savedLabel(store: Store, provider: string, model: string): string {
  const label = modelWords(store, provider, model);
  return provider === "claude" && label === model ? prettyClaudeLabel(model) : label;
}

/** The picker reads only the same saved files and database facts as Threads. Detection runs elsewhere. */
export function stepModels(store: Store, scope: string = INSTALLATION_SCOPE, detected: readonly Pick<DetectedAgent, "id" | "state">[] | null = null): StepModel[] {
  const repo = scope === INSTALLATION_SCOPE ? null : scope;
  const present = (id: "gemini" | "antigravity") => {
    const agent = detected?.find(one => one.id === id);
    if (agent) return agent.state !== "not-installed";
    return id === "antigravity" ? acpChatModels(store)(id) !== null
      : runtimeStates(store).some(one => one.tool === id && one.installed !== null);
  };
  const agy = present("antigravity"), cli = present("gemini");
  const models = new Map<string, StepModel>();
  function add(provider: string, id: string, label: string, levels: readonly string[] | undefined, preferred: string | null, allowed: StepKey[], saved?: string | null) {
    if (!isProviderId(provider) || !isDirectChatProvider(provider)) return;
    const eligible = allowed.filter(phase => rowProblem({ slot: { phase, tier: "routine" }, to: { provider, model: id } }, true) === null);
    if (eligible.length === 0) return;
    const key = `${provider}|${id}`;
    const efforts = effortLevels(provider, id, levels, saved);
    const existing = models.get(key);
    if (existing) {
      for (const phase of eligible) if (!existing.steps.includes(phase)) existing.steps.push(phase);
      for (const level of efforts) if (!existing.efforts.includes(level)) existing.efforts.push(level);
      return;
    }
    const agent = provider === "antigravity" ? "Gemini" : directChatProviderLabel(provider);
    models.set(key, { provider, id, label, efforts, defaultEffort: preferred !== null && efforts.includes(preferred) ? preferred : null, agent, steps: eligible });
  }
  const catalogue = chatModels(store, repo);
  for (const { provider, id, label, efforts, defaultEffort } of catalogue) {
    if (provider !== "gemini") add(provider, id, label, efforts, defaultEffort, steps);
    else {
      if (cli) add("gemini", id, label, [], null, ["plan"]);
      add(agy ? "antigravity" : "gemini", id, label, efforts, defaultEffort, ["build", "repair"]);
    }
  }
  // Keep exact saved ids, including project overrides and inherited sizes no longer advertised.
  for (const source of repo === null ? [scope] : [scope, INSTALLATION_SCOPE]) {
    for (const slot of ALL_SLOTS) {
      const row = rowAt(store, source, slot);
      if (row?.model == null) continue;
      const levels = row.provider === "antigravity" ? catalogue.find(item => item.provider === "gemini" && item.id === row.model)?.efforts : undefined;
      add(row.provider, row.model, savedLabel(store, row.provider, row.model), levels, null,
        row.provider === "gemini" ? [slot.phase] : steps, row.effort);
    }
  }
  return [...models.values()];
}

/** Read only saved ids and their effort controls for first paint. The list stays behind /menus. */
export function stepRows(store: Store, scope: string) {
  const marks: Record<string, string> = {};
  const savedEfforts: Record<string, string[]> = {};
  const repo = scope === INSTALLATION_SCOPE ? null : scope;
  let codex: ReturnType<typeof codexSubscriptionModels> | undefined;
  let gemini: ReturnType<typeof geminiAgyModels> | undefined;
  function choice(pair: Pair | null): StepChoice | null {
    if (!pair) return null;
    const { provider, effort } = pair;
    const model = pair.model ?? "";
    let label = savedLabel(store, provider, model);
    const key = `${provider}|${model}`;
    const entry = provider === "codex" ? (codex ??= codexSubscriptionModels()).find(item => item.id === model)
      : provider === "antigravity" ? (gemini ??= oneGeminiModels(geminiAgyModels(store), acpChatModels(store), geminiChatAllowed(store, repo))).find(item => item.id === model) : null;
    const levels = effortLevels(provider, model, entry?.efforts, effort);
    savedEfforts[key] = [...new Set([...(savedEfforts[key] ?? []), ...levels])];
    marks[provider] = providerPaths[provider] ?? "";
    if (provider === "codex") label = entry?.label ?? label;
    return { provider, model, label, effort: effort ?? null };
  }
  const slots = ALL_SLOTS.map(slot => ({
    key: slotKey(slot), own: choice(rowAt(store, scope, slot)),
    installation: scope === INSTALLATION_SCOPE ? null : choice(rowAt(store, INSTALLATION_SCOPE, slot)),
  }));
  const rows = resolveSteps(steps.map(key => ({
    ...slots.find(slot => slot.key === key)!, key, slots: slots.filter(slot => slot.key.startsWith(key + "-")),
  })));
  return { steps: rows, marks, savedEfforts };
}
