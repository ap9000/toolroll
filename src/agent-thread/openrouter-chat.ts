/**
 * Direct Chat with an OpenRouter model (docs/every-agent-plan.md step 5): Codex pointed at OpenRouter with the builders'
 * own settings (provider.ts openRouterCodexArgs), on the one shared key (openrouter-key.ts).
 *
 * Its models are OpenRouter's catalogue as Toolroll last loaded it (model-catalog.ts, the list Settings → Models and the
 * lead read), kept to the models OpenRouter lists with tool use: a chat's agent runs commands and the project's tools,
 * so a model without tools can't do the job. Each is shown with its listed price, and a turn is priced from the same
 * row when it is admitted (chat-spend.ts directChatBillingOf).
 */
import { seenModels } from "../model-catalog.js";
import type { Store } from "../store.js";
import type { DirectChatModelOption } from "./providers.js";

const KEY_FIX = "Add an OpenRouter key first: run `toolroll keys set openrouter < key.txt`, or paste it in Settings → Agents.";

/** OpenRouter's models that take tool calls, as last loaded, with their listed prices (US dollars per million tokens). */
export function openRouterChatModels(store: Store): { id: string; name: string; inputUsd: number | null; outputUsd: number | null; context: number | null }[] {
  return seenModels(store, "openrouter").filter(one => one.tools).map(one => ({ id: one.id, name: one.name, inputUsd: one.inputUsd, outputUsd: one.outputUsd, context: one.context }));
}

const perMillion = (usd: number): string => `$${usd % 1 === 0 ? usd.toFixed(0) : usd < 0.1 ? usd.toFixed(3) : usd.toFixed(2)}`;

/** A model's label in a picker: its name and its listed price per million tokens in / out. */
function openRouterModelLabel(model: { name: string; inputUsd: number | null; outputUsd: number | null }): string {
  return model.inputUsd === null || model.outputUsd === null ? model.name : `${model.name} · ${perMillion(model.inputUsd)} / ${perMillion(model.outputUsd)} per million`;
}

/** The OpenRouter models a Direct Chat picker offers: no effort setting (each model reasons its own way). */
export function openRouterChatModelOptions(store: Store): DirectChatModelOption[] {
  return openRouterChatModels(store).map(one => ({ provider: "openrouter", id: one.id, label: openRouterModelLabel(one), efforts: [], defaultEffort: null, contextWindow: one.context }));
}

/** The model a new OpenRouter chat starts on when none was chosen: the first the list offers, or "". */
export function openRouterChatDefaultModel(store: Store): string {
  return openRouterChatModels(store)[0]?.id ?? "";
}

/**
 * Whether an OpenRouter chat may run `model` now, in plain words with the fix: the shared key is there, Toolroll has
 * OpenRouter's list, and the model is on it with tool use. Read at a chat's start and before each turn.
 */
export function admitOpenRouterChat(store: Store, model: string, key: string | null): { ok: true } | { ok: false; error: string } {
  if (key === null) return { ok: false, error: `OpenRouter chats run on your OpenRouter key, and none is saved. ${KEY_FIX}` };
  const listed = seenModels(store, "openrouter");
  if (listed.length === 0) return { ok: false, error: "Toolroll hasn't loaded OpenRouter's models yet. Open Settings → Models to load them, then start the chat again." };
  const found = listed.find(one => one.id === model);
  if (model === "" || found === undefined) return { ok: false, error: `OpenRouter doesn't list ${model === "" ? "that model" : model}. Choose a model from the list.` };
  if (!found.tools) return { ok: false, error: `${found.name} can't use tools on OpenRouter, and a chat needs them to run commands. Choose another model.` };
  return { ok: true };
}
