import { INSTALLATION_SCOPE, resolveRouteCandidates } from "../agentconfig.js";
import { setListPreference } from "../companion/list-actions.js";
import { sha256 } from "../engine-service.js";
import { modelOptions } from "../model-catalog.js";
import { rowProblem, STARTER_ROUTES } from "../model-choices.js";
import { suggestModelsOn } from "../route-rules.js";
import { proveRuleDoor, type RuleDoor } from "../route-store.js";
import type { Store } from "../store.js";
import type { ServerRuntime } from "./runtime.js";

// The same account preference as list.set on a paired phone, independent of project or provider.
const item = sha256("review-default");

export function dismissReviewSuggestion(store: Store, door: RuleDoor): boolean {
  return store.transact(() => {
    const proof = proveRuleDoor(store, door, "dismiss", INSTALLATION_SCOPE);
    if (!proof.ok || store.isDemo()) return false;
    setListPreference(store, proof.door.actor, item, "deleted");
    return true;
  });
}

/** Only the default reviewer changes. A separate strong reviewer and explicit project switches stay put. */
export function reviewSuggestion(runtime: ServerRuntime, account: string, repo: string | null, now: Date) {
  const { store, localAgents, providerHome } = runtime;
  if (!localAgents || store.isDemo() || !store.isInstanceOperator(account)) return;
  if (store.handle.prepare("SELECT 1 FROM list_preference WHERE account = ? AND item = ? AND state = 'deleted'").get(account, item)) return;
  const policy = repo === null ? null : store.reviewSwitch(repo, now);
  if (repo !== null && (!suggestModelsOn(store, repo) || (policy?.source === "project" && !policy.on))) return;

  // A retained sign-in after an inconclusive check is for display only.
  const agents = localAgents.agents.filter(agent => {
    if (agent.state !== "signed-in") return false;
    if (agent.id !== "claude" && agent.id !== "codex" && agent.id !== "openrouter") return true;
    const state = runtime.connectionKnown(agent.id)?.state;
    return state === "connected" || state === "key-works";
  });
  if (agents.length < 2) return;
  const route = resolveRouteCandidates(store, repo);
  if (!route.ok) return;
  const builder = agents.find(a => a.id === route.candidates.build.routine.provider);
  if (!builder) return;
  const explicit = (repo === null ? null : store.phaseConfig(repo, "review")) ?? store.phaseConfig(INSTALLATION_SCOPE, "review");
  const on = policy?.on ?? !!explicit;
  if ((explicit || on) && route.candidates.review.routine.provider !== builder.id) return;

  for (const { id: provider, name } of agents) {
    // Only an agent with a reviewer we picked is offered: OpenRouter's list has no best one, only an alphabet.
    if (provider === builder.id || (provider !== "claude" && provider !== "codex")) continue;
    const options = modelOptions(store, provider, now, providerHome);
    const starter = STARTER_ROUTES[provider].rows.review;
    const model = options.find(o => o.value === starter)?.value ?? options[0]?.value ?? starter;
    if (!model || rowProblem({ slot: { phase: "review", tier: "routine" }, to: { provider, model } }, true)) continue;
    const words = on ? `Have ${name} (${model}) review ${builder.name}’s work by default?`
      : `Turn on automatic review by ${name} (${model}) for ${builder.name}’s work?`;
    return { provider, model, words, action: on ? `Use ${name}` : "Turn on review" };
  }
}
