/** The work behind a lead answer as it is saved and sent (lead-work.ts makes it), and reading it back. No imports: the page
 * reads it too. */
/** A message sent while an answer is still being written: it isn't lost, and it isn't part of that answer. */
export const WAITING_FOR_ANSWER = "Waiting for this answer to finish";

/** After "Had trouble reading a task.", when the step gave no plain reason of its own. */
export const CARRIED_ON = "Carried on without it.";

export type LeadWorkCall = { id: string; label: string; found?: string } & ({ state: "running" | "succeeded" } | { state: "failed"; reason: string });
export type LeadWorkPart =
  /** `answer`: a finished reply segment before a joined message (or before a later step failed/stopped), saved whole. */
  | { kind: "say"; id: string; text: string; answer?: true }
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
    if (one["kind"] === "say" && text(one["id"]) && text(one["text"])) {
      return [{ kind: "say", id: one["id"], text: one["text"], ...(one["answer"] === true ? { answer: true as const } : {}) }];
    }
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

/** Which messages in a failed/stopped turn already received a finished answer before the later step ended. */
export function answeredMessagesInWork(work: LeadWork | null): { openingAnswered: boolean; answeredJoined: Set<number> } {
  const answeredJoined = new Set<number>();
  if (work === null || work.parts.length === 0) return { openingAnswered: false, answeredJoined };
  let lastAnswerIdx = -1;
  for (let i = 0; i < work.parts.length; i++) {
    const part = work.parts[i]!;
    if (part.kind === "say" && part.answer === true) lastAnswerIdx = i;
  }
  if (lastAnswerIdx < 0) return { openingAnswered: false, answeredJoined };
  for (let i = 0; i < lastAnswerIdx; i++) {
    const part = work.parts[i]!;
    if (part.kind === "message") answeredJoined.add(part.message);
  }
  return { openingAnswered: true, answeredJoined };
}

/** Whether `candidate` covers every saved part in `saved` without losing any answer, message, text, or tool call,
 * and adds strictly more progress. Used so a screen's presentation checkpoint never overwrites a fuller engine record. */
export function isStrictlyFullerWork(candidate: LeadWork, saved: LeadWork | null): boolean {
  if (candidate.parts.length === 0) return false;
  if (saved === null || saved.parts.length === 0) return true;
  let added = candidate.parts.length > saved.parts.length;
  for (const sp of saved.parts) {
    const cp = candidate.parts.find(one => one.kind === sp.kind && one.id === sp.id);
    if (cp === undefined) return false;
    if (sp.kind === "say" && cp.kind === "say") {
      if (sp.answer === true && cp.answer !== true) return false;
      if (cp.text.length < sp.text.length) return false;
      if (cp.text.length > sp.text.length || (cp.answer === true && sp.answer !== true)) added = true;
    } else if (sp.kind === "message" && cp.kind === "message") {
      if (cp.message !== sp.message || cp.text !== sp.text) return false;
    } else if (sp.kind === "work" && cp.kind === "work") {
      if (cp.calls.length < sp.calls.length) return false;
      if (cp.calls.length > sp.calls.length) added = true;
    }
  }
  return added;
}
