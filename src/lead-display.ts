import { LEAD_FOLLOW_MESSAGE, type LeadMessage, type LeadProposal } from "./store.js";

export const automaticTitle = (count?: number) => count ? `Automatic update · ${count} ${count === 1 ? "task" : "tasks"}` : "Automatic update";

type DisplayMessage = LeadMessage & { automatic?: true; updateTitle?: string; earlierUpdate?: true; carried?: number[] };

/** Move only unresolved cards. The original proposal and its turn still
 * own the action. Never copy it onto both messages. */
export function proposalsFor(message: DisplayMessage, proposals: readonly LeadProposal[]) {
  return proposals.filter(one => one.state === "pending"
    ? (!message.earlierUpdate && one.turn === message.turn) || message.carried?.includes(one.turn)
    : one.turn === message.turn);
}

/** Only the display omits the internal request. Keep the original turn, reply,
 * cards and queue ids. A person who sent while an update was in flight still
 * sees their waiting question below that update. */
export function displayLeadMessages(rows: readonly LeadMessage[]): DisplayMessage[] {
  const result: DisplayMessage[] = [];
  const earlier = new Map<number, number>();
  const updates = new Map<number, number>();
  for (const row of rows) {
    if (row.turn !== null && row.role === "operator" && !row.pending &&
        (row.activity === "Automatic update" || (row.activity === null && row.text === LEAD_FOLLOW_MESSAGE))) {
      // An update only gets its anchor when it posts, after questions queued while it ran.
      let position = result.length;
      while (position && result[position - 1]!.createdAt > row.createdAt) position--;
      updates.set(row.turn, position);
      continue;
    }
    const position = row.turn === null ? undefined : updates.get(row.turn);
    // The answer may be the first item on a page, with its request off-page.
    const [title, ...lines] = row.activity?.split("\n") ?? [];
    const marked = title && /^Automatic update(?: · \d+ tasks?)?$/.test(title);
    if (row.role === "assistant" && (position !== undefined || marked)) {
      let carried: number[] = [];
      if (marked && /^earlier=\d+(,\d+)*$/.test(lines[0] ?? "")) {
        const [prior, ...turns] = lines.shift()!.slice(8).split(",").map(Number);
        earlier.set(row.id, prior!);
        carried = turns;
      }
      const activity = marked ? lines.join("\n") || null : row.activity;
      result.splice(position ?? result.length, 0, { ...row, activity, automatic: true, ...(carried.length ? { carried } : {}), ...(marked ? { updateTitle: title } : {}) });
    } else result.push(row);
  }
  const byId = new Map(result.map(row => [row.id, row]));
  for (const [current, prior] of earlier) {
    const older = byId.get(prior), newer = byId.get(current);
    if (!older?.automatic || !newer || older.thread !== newer.thread || prior >= current) continue;
    older.earlierUpdate = true;
    delete older.carried;
  }
  return result;
}
