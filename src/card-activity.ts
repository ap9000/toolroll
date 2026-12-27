import type { CardActivity } from "./contracts/chat-card.js";
import { shortAge } from "./when.js";

/** Both web renderers and the text fallback use the same order and omit zero counts. */
export function activitySummary({ failed, running, queued, ready, unblock }: Pick<CardActivity, "failed" | "running" | "queued" | "ready" | "unblock">, headline = false) {
  const some = (count: number, word: string) => count ? `${count} ${word}` : "";
  const failure = some(failed, "failed");
  // Work that can't start is waiting, never queued. The headline leaves that to the line that says what for.
  const rest = [headline ? "" : some(running, "running"), ready === undefined ? some(queued, "queued") : some(ready, "ready to start"),
    headline && unblock ? "" : some(queued - (ready ?? queued), "waiting")].filter(Boolean).join(", ");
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
