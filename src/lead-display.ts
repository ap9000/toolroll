import { LEAD_FOLLOW_MESSAGE, type LeadMessage } from "./store.js";

/** Only the display omits the internal request. Keep the original turn, reply,
 * cards and queue ids. A person who sent while an update was in flight still
 * sees their waiting question below that update. */
export function displayLeadMessages(rows: readonly LeadMessage[]): (LeadMessage & { automatic?: true })[] {
  const result: (LeadMessage & { automatic?: true })[] = [];
  const updates = new Map<number, number>();
  for (const row of rows) {
    if (row.turn !== null && row.role === "operator" && !row.pending &&
        (row.activity === "Automatic update" || (row.activity === null && row.text === LEAD_FOLLOW_MESSAGE))) {
      updates.set(row.turn, result.length);
      continue;
    }
    const position = row.turn === null ? undefined : updates.get(row.turn);
    // The answer may be the first item on a page, with its request off-page.
    const marked = row.activity === "Automatic update" || row.activity?.startsWith("Automatic update\n");
    if (row.role === "assistant" && (position !== undefined || marked)) {
      const activity = marked ? row.activity!.split("\n").slice(1).join("\n") || null : row.activity;
      result.splice(position ?? result.length, 0, { ...row, activity, automatic: true });
    } else result.push(row);
  }
  return result;
}
