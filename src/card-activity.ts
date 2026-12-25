import type { CardActivity } from "./contracts/chat-card.js";
import { shortAge } from "./when.js";

/** Both web renderers and the text fallback use the same order and omit zero counts. */
export function activitySummary({ failed, running, queued }: Pick<CardActivity, "failed" | "running" | "queued">, headline = false) {
  const failure = failed ? `${failed} failed` : "";
  const rest = [!headline && running ? `${running} running` : "", queued ? `${queued} queued` : ""].filter(Boolean).join(", ");
  return { failure, detail: (failure && rest ? headline ? " · " : ", " : "") + rest };
}

/** What a computer is doing. One given no slots takes no new work. */
export function computerLoad({ online, running, capacity }: CardActivity["computers"][number]): string {
  if (!online) return "Offline";
  return capacity ? `${running} of ${capacity}` : running ? `${running} running` : "Paused";
}

export function activityAge(asOf: string, now: Date): string {
  return now.getTime() - Date.parse(asOf) > 5 * 60_000 ? `Updated ${shortAge(asOf, now)} ago` : "";
}
