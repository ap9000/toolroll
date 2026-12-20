/**
 * The work behind one lead answer, as every surface shows it: what the lead said as it went, each group of finished
 * steps folded into one sentence, and the one thing it is doing now. Computed here once, so web, iPhone and Mac read the
 * same words; saved with the finished message (lead_message.work, v234) so the rows stay when the live view ends.
 *
 * Display only. It holds fixed words, names a permitted read already returned, and the lead's own sentences after the
 * secret check; never arguments, results, error text or hidden reasoning.
 */
import { scanForSecrets } from "./evidence.js";
import { partialDisplay } from "./live-reply.js";
import type { LeadProgress } from "./lead-progress.js";
import { CARRIED_ON, readLeadWork, type LeadWork, type LeadWorkNow, type LeadWorkPart } from "./lead-work-read.js";
import { callWords, failedPhrase, phrase, type LeadCallWords } from "./lead-words.js";
import type { ShapeOptions } from "./reply-shape.js";

export * from "./lead-work-read.js";

const SAY_CHARS = 2_000, MAX_PARTS = 60, MAX_CALLS = 30;
const LEAD_WORK_BYTES = 48 * 1024;
/** A long group is cut to fit, but never a step that failed: the person must see that one. */
function fitting(calls: readonly Call[]): readonly Call[] {
  let room = Math.max(0, MAX_CALLS - calls.filter(call => call.state === "failed").length);
  return calls.length <= MAX_CALLS ? calls : calls.filter(call => call.state === "failed" || room-- > 0);
}

type Call = { id: string; words: LeadCallWords; state: "running" | "succeeded" | "failed"; reason?: string };
type Step = { raw: string; final: boolean; calls: Call[]; reason?: "repair" | "shorten" };

export type LeadWorkLog = {
  push(event: LeadProgress): void;
  /** The running answer. The words still being written are its last `say`, with the id they keep once saved. */
  live(): LeadWorkNow;
  /** The finished answer's work, its final words left out (they are the message). */
  saved(ms: number): LeadWork;
};

export function createLeadWorkLog(shape: ShapeOptions = {}): LeadWorkLog {
  const steps: Step[] = [];
  let blocked = false;
  const current = (): Step => steps.at(-1) ?? (steps.push({ raw: "", final: false, calls: [] }), steps.at(-1)!);
  const workPart = (id: string, calls: readonly Call[]): Extract<LeadWorkPart, { kind: "work" }> => ({
    kind: "work", id, summary: phrase(calls.filter(call => call.state === "succeeded").map(call => call.words), "did"),
    calls: fitting(calls).map(call => ({
      id: call.id, label: call.state === "failed" ? failedPhrase(call.words) : phrase([call.words], call.state === "running" ? "doing" : "did"),
      ...(call.words.found === undefined || call.state !== "succeeded" ? {} : { found: call.words.found }),
      ...(call.state === "failed" ? { state: "failed" as const, reason: call.reason === undefined || call.reason.startsWith("That step didn't work") ? CARRIED_ON : call.reason } : { state: call.state }),
    })),
  });
  const sayOf = (step: Step): string => {
    if (blocked || step.raw.trim() === "") return "";
    const shown = partialDisplay(step.raw, step.final || step.calls.length > 0, shape);
    const text = shown.kind === "shown" ? shown.text.trim() : "";
    // Only a sentence beside its tools is cut; the answer itself is shown whole.
    return step.calls.length > 0 && text.length > SAY_CHARS ? `${text.slice(0, SAY_CHARS - 1).trimEnd()}…` : text;
  };
  /** `upTo`: how many steps; a group the live row still names is left for that row. */
  const partsOf = (upTo: number): LeadWorkPart[] => {
    const parts: LeadWorkPart[] = [];
    let group: { id: string; calls: Call[] } | null = null;
    const fold = (): void => { if (group !== null) { parts.push(workPart(group.id, group.calls)); group = null; } };
    for (const [index, step] of steps.slice(0, upTo).entries()) {
      if (step.calls.length === 0) continue;
      const said = sayOf(step);
      if (said !== "") { fold(); parts.push({ kind: "say", id: `s${index + 1}`, text: said }); }
      group ??= { id: `w${index + 1}`, calls: [] };
      group.calls.push(...step.calls);
    }
    fold();
    return parts;
  };
  const trimmed = (parts: LeadWorkPart[]): LeadWorkPart[] => {
    // A secret cut across two sentences is still a secret: the whole narration is checked together, not only each part.
    const says = parts.filter(part => part.kind === "say").map(part => part.text);
    const clean = scanForSecrets(says.join("")).length > 0 || scanForSecrets(says.join("\n")).length > 0 ? parts.filter(part => part.kind !== "say") : parts;
    return clean.slice(-MAX_PARTS);
  };
  return {
    push(event) {
      switch (event.kind) {
        case "started": break;
        case "step": steps.push({ raw: "", final: false, calls: [], ...(event.reason === undefined ? {} : { reason: event.reason }) }); break;
        case "tool": current().calls.push({ id: event.id, words: event.words ?? callWords(""), state: "running" }); break;
        case "tool-result":
          for (const step of steps) {
            const call = step.calls.find(one => one.id === event.id);
            if (call === undefined) continue;
            call.state = event.outcome.state;
            if (event.outcome.state === "failed") call.reason = event.outcome.reason;
            else if (event.words !== undefined) call.words = event.words;
            break;
          }
          break;
        case "text": { const step = current(); step.raw = event.text; step.final = event.final === true; break; }
        case "blocked": blocked = true; break;
      }
    },
    live() {
      const last = steps.at(-1);
      // What the model is reading now: the last answered group, until the next step says or does something.
      const at = last === undefined ? 0 : last.calls.length > 0 ? steps.length : steps.length - 1;
      const step = steps[at - 1];
      const writing = last !== undefined && last.calls.length === 0 ? sayOf(last) : "";
      const named = step === undefined ? [] : step.calls.filter(call => call.state !== "failed");
      if (writing !== "") {
        const parts = trimmed([...partsOf(steps.length), { kind: "say", id: `s${steps.length}`, text: writing }]);
        return { v: 1, parts, now: null };
      }
      const now = last?.reason === "repair" ? "Checking the answer" : last?.reason === "shorten" ? "Shortening the answer"
        : named.length > 0 ? phrase(named.map(call => call.words), "doing") : "Thinking";
      // The live row names that group, so it isn't also a finished row yet; what failed in it shows at once.
      const held = step !== undefined && named.length > 0 && last?.reason === undefined ? step : null;
      if (held === null) return { v: 1, parts: trimmed(partsOf(steps.length)), now };
      const all = held.calls;
      held.calls = all.filter(call => call.state === "failed");
      let parts = partsOf(at);
      held.calls = all;
      const said = sayOf(held);
      if (said !== "" && !parts.some(part => part.kind === "say" && part.id === `s${at}`)) parts = [...parts, { kind: "say", id: `s${at}`, text: said }];
      return { v: 1, parts: trimmed(parts), now };
    },
    saved(ms) {
      const parts = trimmed(partsOf(steps.length));
      while (parts.length > 0 && Buffer.byteLength(JSON.stringify(parts), "utf8") > LEAD_WORK_BYTES) parts.shift();
      return { v: 1, ms: Math.max(0, Math.round(ms)), parts };
    },
  };
}

/** The running answer's work as a live snapshot sends it beside `text`, the words being written. */
export function liveWork(log: LeadWorkLog, text: string, done: boolean): LeadWorkNow {
  const { parts, now } = log.live(), last = parts.at(-1);
  return { v: 1, now: done ? null : now, parts: now === null && last?.kind === "say" && text !== "" && last.text === text ? [...parts.slice(0, -1), { ...last, text: "" }] : parts };
}

/** Parts cut to fit: the oldest go first, so what it is doing now always arrives. */
export function fitWork<T extends LeadWork | LeadWorkNow>(work: T, bytes: number): T {
  let parts = work.parts;
  while (parts.length > 0 && Buffer.byteLength(JSON.stringify(parts), "utf8") > bytes) parts = parts.slice(1);
  return parts === work.parts ? work : { ...work, parts };
}

/** A saved message's work as a surface draws it. `open`: a card or a question stands with the message, so nothing about it
 * may fold away. */
export function shownWork(saved: string | undefined, open: boolean): { work?: LeadWork } {
  const work = saved === undefined ? null : readLeadWork(saved);
  if (work === null) return {};
  if (open) delete work.fold;
  return work.parts.length === 0 && work.fold === undefined && work.ms === 0 ? {} : { work };
}
