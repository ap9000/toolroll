import { isSubscriptionChatProvider } from "./converse.js";
import { effortProblem, resolveLeadEffort, type LeadEffort } from "./lead-effort.js";
import { validModelId } from "./provider.js";
import { carriedChatDailyTurns, type SubscriptionChatProviderId, type ChatConfig, type Store } from "./store.js";

// Only the routing choice belongs to the project. Credentials, the on/off switch and limits stay installation-wide.
export type LeadChoice = { provider: SubscriptionChatProviderId; model: string; effort?: LeadEffort | null };
export const projectLeadKey = (repo: string) => "project-lead.v1:" + repo;

export function projectLead(store: Store, repo: string | null): LeadChoice | null {
  if (repo === null) return null;
  const raw = store.installationFact(projectLeadKey(repo));
  if (raw === null) return null;
  const choice = JSON.parse(raw) as LeadChoice;
  if (!isSubscriptionChatProvider(choice.provider) || typeof choice.model !== "string" || !validModelId(choice.model)) {
    throw new Error("Invalid project Lead setting.");
  }
  return { provider: choice.provider, model: choice.model, effort: choice.effort ?? null };
}

function subscriptionConfig(current: ChatConfig | null, { provider, model, effort }: LeadChoice) {
  return { provider, model, ...(effort === undefined ? {} : { effort }), dailyTurns: carriedChatDailyTurns(provider, current),
    weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 };
}

export function leadConfigFor(store: Store, repo: string | null): ChatConfig | null {
  const current = store.getChatConfig();
  if (current === null) return null;
  const choice = projectLead(store, repo);
  return choice === null ? current : { ...current, ...subscriptionConfig(current, choice), effortUnavailable: false, ...resolveLeadEffort(choice.provider, choice.model, choice.effort) };
}

/** Called by the console and companion inside their write transaction. */
export function saveSubscriptionLead(store: Store, repo: string | null, choice: LeadChoice | null, by: string, now: Date): void {
  if (choice !== null && (!isSubscriptionChatProvider(choice.provider) || !validModelId(choice.model))) throw new Error("Invalid Lead choice.");
  if (repo === null) {
    if (choice === null) throw new Error("Choose a default Lead.");
    store.setChatConfig(subscriptionConfig(store.getChatConfig(), choice), by, now);
  } else if (choice === null) {
    store.handle.prepare("DELETE FROM installation_fact WHERE key = ?").run(projectLeadKey(repo));
  } else {
    if (choice.effort != null && !resolveLeadEffort(choice.provider, choice.model, choice.effort).effort) throw new Error(effortProblem);
    if (choice.effort === undefined) {
      const previous = projectLead(store, repo) ?? store.getChatConfig();
      if (previous?.provider === choice.provider && previous.model === choice.model) choice = { ...choice, effort: previous.effort ?? null };
    }
    store.handle.prepare("INSERT OR REPLACE INTO installation_fact (key, value, created_at) VALUES (?, ?, ?)")
      .run(projectLeadKey(repo), JSON.stringify(choice), now.toISOString());
  }
}
