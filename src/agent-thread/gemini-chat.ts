/**
 * One Gemini in Direct Chat. A person picks Gemini; Toolroll picks how it runs. Both ways run the Antigravity CLI:
 *
 * - `antigravity` (`agy acp`, acp-chat.ts): inside Toolroll's sandbox, with the project's tools, once its one-time check
 *   passed on this computer with models it offered;
 * - `gemini` (`agy -p`, providers.ts): the CLI's own sandbox (Toolroll's can't wrap it: macOS refuses a sandbox inside a
 *   sandbox) and no project tools (chat-tools.ts).
 *
 * A new Gemini chat, and a chat switched or handed to Gemini, take the first when its check stands here and the second
 * otherwise, and the models a picker offers for Gemini are that way's. An existing chat with project tools can
 * move to the checked model on its next turn. Both ids are shown as Gemini. Builders are untouched:
 * `gemini` (Gemini CLI) and `antigravity` stay distinct build ids.
 */
import type { AcpProviderId } from "../acp-agents.js";
import { localServicesRefusal } from "../egress.js";
import { agentRefusal, toolRefusal } from "../policy.js";
import type { Store } from "../store.js";
import { acpChatModels } from "./acp-chat.js";
import { defaultModelForProvider, geminiAgyModels, resolveAgyModelForEffort, sanitizeLine, type DirectChatEffort, type DirectChatModelOption, type DirectChatProvider } from "./providers.js";

type AcpModels = (provider: AcpProviderId) => readonly string[] | null;


/** How a new Gemini chat runs: inside Toolroll's sandbox (`antigravity`) when its check here offered models, else `gemini`. */
const geminiChatRouteOf = (models: AcpModels, allowed = true): "antigravity" | "gemini" => allowed && (models("antigravity")?.length ?? 0) > 0 ? "antigravity" : "gemini";

/** The picker entry a chat sits under: a Gemini chat's is Gemini's whichever way it runs. */
export const directChatPickerProvider = (p: DirectChatProvider): DirectChatProvider => p === "antigravity" ? "gemini" : p;

/** agy -p's model ids carry the effort at the end (gemini-4-neon-high); the catalogue lists the base id. */
const baseOf = (id: string): string => /^(.+)-(low|medium|high|xhigh|max)$/.exec(id)?.[1] ?? id;

function checkedModel(offered: readonly string[], asked: string): string | null {
  return offered.includes(asked) ? asked : offered.includes(baseOf(asked)) ? baseOf(asked) : null;
}

// Keep the resumable session unless the project has tools and the check covers this same model.
export function geminiToolModel(store: Store, repo: string, model: string, effort: DirectChatEffort | null = null): string | null {
  if (!geminiChatAllowed(store, repo)) return null;
  const offered = acpChatModels(store)("antigravity") ?? [];
  if (offered.length === 0) return null;
  // ACP takes only a model id. A base id alone cannot preserve an explicit effort.
  const chosen = effort === null ? checkedModel(offered, model) : resolveAgyModelForEffort(model, effort, store);
  if (!chosen || !offered.includes(chosen) || (effort !== null && !chosen.endsWith("-" + effort))) return null;
  const policy = store.orgPolicy();
  if (agentRefusal(policy, "antigravity", chosen) !== null) return null;
  const allowed = policy.tools === null ? null : JSON.stringify(policy.tools);
  const tool = store.handle.prepare(`SELECT name FROM project_tool WHERE repo = ? AND state = 'active'
    AND (? IS NULL OR name IN (SELECT value FROM json_each(?))) LIMIT 1`).get(repo, allowed, allowed);
  return tool && toolRefusal(policy, String(tool["name"])) === null ? chosen : null;
}

/** A picker's models with one Gemini: Gemini's are the way a new chat runs (its check's, labelled as agy names them, or
 * agy's own list), and none are listed under `antigravity`. */
export function oneGeminiModels(list: readonly DirectChatModelOption[], models: AcpModels, allowed = true): DirectChatModelOption[] {
  const cached = list.filter(m => m.provider === "gemini");
  const gemini = cached.length ? cached : geminiAgyModels();
  const others = list.filter(m => m.provider !== "gemini" && m.provider !== "antigravity");
  if (geminiChatRouteOf(models, allowed) === "gemini") return [...others, ...gemini];
  const labels = new Map(gemini.map(m => [m.id, m.label]));
  return [...others, ...(models("antigravity") ?? []).map(id => ({ provider: "gemini" as const, id, label: labels.get(id) ?? labels.get(baseOf(id)) ?? id, efforts: [], defaultEffort: null, contextWindow: null }))];
}

export type DirectChatTarget = { ok: true; provider: DirectChatProvider; modelId: string } | { ok: false; error: string };

/** A refusal's list of models: the first few, in a sentence. */
function choices(ids: readonly string[]): string {
  const shown = ids.slice(0, 6);
  return `${shown.join(", ")}${ids.length > shown.length ? ", …" : ""}`;
}

/**
 * Where a chat asked for `provider` and `modelId` runs (a start, a switch, a handoff, the lead's set_model). Only Gemini's
 * two ids are decided here; every other agent passes through as asked and is admitted where it runs.
 *
 * - `gemini` runs inside Toolroll's sandbox (`antigravity`) when its check stands here, on a model that check recorded
 *   (none chosen: its first; an agy id with its effort, `gemini-4-neon-high`, is its base when the check offered that);
 *   otherwise on `agy -p`, on a model agy lists (none chosen: Gemini's default).
 * - `antigravity`, asked by its id (an older client), stays so where local services are allowed; a model its check didn't record is refused here when the
 *   check stands, and without one the start or turn refuses with the check to run.
 * - A chat already on `agy -p` (`current`) keeps it for a model agy lists: its stored way keeps working, even for a
 *   change of model or effort only; a model only the check offered moves it inside Toolroll's sandbox.
 *
 * A model from the other way's list is refused in a plain sentence naming the ones that work, never sent to the CLI.
 */
export function directChatTargetOf(store: Store, provider: DirectChatProvider, modelId: string, current: DirectChatProvider | null = null, allowed = true): DirectChatTarget {
  if (provider !== "gemini" && provider !== "antigravity") return { ok: true, provider, modelId };
  const asked = modelId.trim(), models = acpChatModels(store), offered = models("antigravity") ?? [];
  const said = sanitizeLine(asked).slice(0, 80), known = geminiAgyModels(store).map(m => m.id);
  const agyKnows = (id: string) => known.includes(id) || known.includes(baseOf(id));
  const keepAgy = provider === "gemini" && current === "gemini" && (asked === "" || agyKnows(asked));
  if (!keepAgy && allowed && (provider === "antigravity" || geminiChatRouteOf(models, allowed) === "antigravity")) {
    if (offered.length === 0) return { ok: true, provider: "antigravity", modelId: asked };
    const chosen = asked === "" ? offered[0]! : checkedModel(offered, asked);
    if (chosen === null) return { ok: false, error: `Gemini doesn't offer ${said} in this chat. Choose one of its models: ${choices(offered)}.` };
    return { ok: true, provider: "antigravity", modelId: chosen };
  }
  const preferred = defaultModelForProvider("gemini");
  const chosen = asked || (agyKnows(preferred) ? preferred : known[0]!);
  if (!agyKnows(chosen)) return { ok: false, error: `Gemini doesn't offer ${said} in this chat. Choose one of its models: ${choices(known)}.` };
  return { ok: true, provider: "gemini", modelId: chosen };
}

/** The project's existing policy decides whether Gemini can use its local helper; never widen it for a chat. */
export function geminiChatAllowed(store: Pick<Store, "projectNetwork">, repo: string | null, platform: NodeJS.Platform = process.platform): boolean {
  // A picker without a project cannot decide its policy; the start path checks the actual repository.
  return repo === null || localServicesRefusal("antigravity", store.projectNetwork(repo), platform) === null;
}
