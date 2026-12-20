/** The work behind a lead answer as it is saved and sent (lead-work.ts makes it), and reading it back. No imports: the page
 * reads it too. */
/** A message sent while an answer is still being written: it isn't lost, and it isn't part of that answer. */
export const WAITING_FOR_ANSWER = "Waiting for this answer to finish";

/** After "Had trouble reading a task.", when the step gave no plain reason of its own. */
export const CARRIED_ON = "Carried on without it.";

export type LeadWorkCall = { id: string; label: string; found?: string } & ({ state: "running" | "succeeded" } | { state: "failed"; reason: string });
export type LeadWorkPart =
  | { kind: "say"; id: string; text: string }
  /** `summary`: the group in one sentence ("" when nothing in it worked: its failed calls speak for themselves). */
  | { kind: "work"; id: string; summary: string; calls: LeadWorkCall[] }
  /** The person's message `message` joined the answer here, while it was being written. A surface that draws this leaves the
   * message's own row out; one that doesn't know it still shows that row. */
  | { kind: "message"; id: string; message: number; text: string };
/** Saved with the answer. `ms`: how long it took. */
export type LeadWork = { v: 1; ms: number; parts: LeadWorkPart[];
  /** A routine update Toolroll wrote without the lead: this one line stands for the message, whose words open under it. */
  fold?: string };
/** The running answer: the parts so far and the live row (null while its words are being written). On the wire those
 * words travel once, as the snapshot's own `text`: that last `say` then has an empty text (liveWork). */
export type LeadWorkNow = { v: 1; parts: LeadWorkPart[]; now: string | null };

/** Saved work read back: anything malformed is no work at all (the message still shows). */
export function readLeadWork(value: unknown): LeadWork | null {
  let body: unknown = value;
  if (typeof value === "string") { try { body = JSON.parse(value); } catch { return null; } }
  if (typeof body !== "object" || body === null) return null;
  const record = body as Record<string, unknown>;
  if (record["v"] !== 1 || typeof record["ms"] !== "number" || !Array.isArray(record["parts"])) return null;
  const text = (one: unknown): one is string => typeof one === "string";
  const parts = record["parts"].flatMap((part): LeadWorkPart[] => {
    if (typeof part !== "object" || part === null) return [];
    const one = part as Record<string, unknown>;
    if (one["kind"] === "say" && text(one["id"]) && text(one["text"])) return [{ kind: "say", id: one["id"], text: one["text"] }];
    if (one["kind"] === "message") return text(one["id"]) && Number.isSafeInteger(one["message"]) && text(one["text"]) ? [{ kind: "message", id: one["id"], message: one["message"] as number, text: one["text"] }] : [];
    if (one["kind"] !== "work" || !text(one["id"]) || !text(one["summary"]) || !Array.isArray(one["calls"])) return [];
    const calls = one["calls"].flatMap((call): LeadWorkCall[] => {
      const c = call as Record<string, unknown> | null;
      if (c === null || typeof c !== "object" || !text(c["id"]) || !text(c["label"])) return [];
      const found = text(c["found"]) ? { found: c["found"] } : {};
      return c["state"] === "failed" ? [{ id: c["id"], label: c["label"], state: "failed", reason: text(c["reason"]) ? c["reason"] : CARRIED_ON }]
        : [{ id: c["id"], label: c["label"], ...found, state: "succeeded" }];
    });
    return [{ kind: "work", id: one["id"], summary: one["summary"], calls }];
  });
  return { v: 1, ms: record["ms"], parts, ...(text(record["fold"]) && record["fold"] !== "" ? { fold: record["fold"] } : {}) };
}
