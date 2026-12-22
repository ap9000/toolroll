import type { Store } from "../store.js";
import { acpChatModels } from "./acp-chat.js";
import { geminiChatAllowed, oneGeminiModels } from "./gemini-chat.js";
import { openRouterChatModelOptions } from "./openrouter-chat.js";
import { acpChatModelOptions, listDirectChatSubscriptionModels } from "./providers.js";

/** The same offline catalogue for Threads and Settings. Gemini appears once, under its chat id. */
export function chatModels(store: Store, repo: string | null = null) {
  const acp = acpChatModels(store);
  return oneGeminiModels([
    ...listDirectChatSubscriptionModels(store), ...openRouterChatModelOptions(store), ...acpChatModelOptions(acp),
  ], acp, geminiChatAllowed(store, repo));
}
