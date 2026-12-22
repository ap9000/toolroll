import type { DirectChatDetail, DirectChatsList } from "../../contracts/engine-api.js";
import { keyed } from "../mutation-key.js";

export type Guardrails = NonNullable<DirectChatDetail["guardrails"]>;
export type RequestStep = Guardrails["pending"][number];

export const alwaysAsks = "Deleting work, sending anything off this computer, installs, secrets, and files outside this chat.";
export const alwaysAsksInline = "deleting work, sending anything off this computer, installs, and touching secrets or files outside this chat.";
export const displayName = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

export async function readChat<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch("/engine/direct-chats" + path, {
    cache: "no-store", headers: { accept: "application/json" }, signal: signal ?? null,
  });
  const data = await response.json();
  if (!response.ok) throw Error(data.error || "Couldn’t load the chat.");
  return data as T;
}

export async function chatThreads(repo?: string, signal?: AbortSignal) {
  const path = repo ? "?project=" + encodeURIComponent(repo) : "";
  const list = await readChat<DirectChatsList>(path, signal);
  return list.threads;
}

type Change = { action: "pause" | "resume" } | { step: RequestStep; decision: "allow" | "deny" };

export async function changeChat(thread: string, csrf: string, change: Change) {
  const path = "step" in change ? "steps/" + change.step.id : "turbo";
  const fields = "step" in change ? { decision: change.decision, digest: change.step.digest } : change;
  try {
    const response = await fetch(`/engine/direct-chats/${encodeURIComponent(thread)}/${path}`, {
      method: "POST", credentials: "same-origin", redirect: "error",
      headers: keyed({ accept: "application/json" }), body: new URLSearchParams({ csrf, ...fields }),
    });
    const data = await response.json();
    if (response.ok && data.ok === true) return null;
    return { conflict: response.status === 409, message: data.error || "Couldn’t save. Try again." };
  } catch {
    return { conflict: false, message: "Couldn’t confirm the change. Check your connection and try again." };
  }
}
