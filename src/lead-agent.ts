import { directChatProviderLabel, isDirectChatProvider } from "./agent-thread/direct-host.js";
import { publicChatText } from "./chat-display.js";
import type { Store } from "./store.js";

/** What people call a task's agent, and its provider. */
export const agentOf = (store: Store, task: string) => {
  const ref = store.lookupRef(task), title = store.getTask(task)?.title ?? task;
  const provider = ref === null ? "" : String(store.handle.prepare("SELECT provider FROM run WHERE task_ref=? AND role='builder' ORDER BY id DESC LIMIT 1").get(ref.id)?.["provider"] ?? "");
  return { provider, name: publicChatText(isDirectChatProvider(provider) ? directChatProviderLabel(provider) : title, 200) };
};
