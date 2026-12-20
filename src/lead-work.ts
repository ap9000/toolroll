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
type StepEntry = { kind: "step"; stepNo: number; raw: string; final: boolean; calls: Call[]; reason?: "repair" | "shorten" };
type MessageEntry = { kind: "message"; id: string; message: number; text: string };
type Entry = StepEntry | MessageEntry;

export type LeadWorkLog = {
  push(event: LeadProgress): void;
  /** The running answer. The words still being written are its last `say`, with the id they keep once saved. */
  live(): LeadWorkNow;
  /** The finished answer's work, its final words left out (they are the message). */
  saved(ms: number): LeadWork;
  /** Everything finished or settled so far, including any in-progress reply text and excluding still-running tool calls (saved on Stop). */
  checkpoint(ms: number): LeadWork;
};

export function createLeadWorkLog(shape: ShapeOptions = {}): LeadWorkLog {
  const entries: Entry[] = [];
  let stepCount = 0;
  let currentShape: ShapeOptions = { ...shape };
  let blocked = false;
  const currentStep = (): StepEntry => {
    const last = entries.at(-1);
    if (last?.kind === "step") return last;
    const next: StepEntry = { kind: "step", stepNo: ++stepCount, raw: "", final: false, calls: [] };
    entries.push(next);
    return next;
  };
  const workPart = (id: string, calls: readonly Call[]): Extract<LeadWorkPart, { kind: "work" }> => ({
    kind: "work", id, summary: phrase(calls.filter(call => call.state === "succeeded").map(call => call.words), "did"),
    calls: fitting(calls).map(call => ({
      id: call.id, label: call.state === "failed" ? failedPhrase(call.words) : phrase([call.words], call.state === "running" ? "doing" : "did"),
      ...(call.words.found === undefined || call.state !== "succeeded" ? {} : { found: call.words.found }),
      ...(call.state === "failed" ? { state: "failed" as const, reason: call.reason === undefined || call.reason.startsWith("That step didn't work") ? CARRIED_ON : call.reason } : { state: call.state }),
    })),
  });
  const sayOf = (step: StepEntry, trimToSayCap: boolean): string => {
    if (blocked || step.raw.trim() === "") return "";
    const shown = partialDisplay(step.raw, step.final || step.calls.length > 0, currentShape);
    const text = shown.kind === "shown" ? shown.text.trim() : "";
    // Only a sentence beside its tools (or before a joined message) is cut; the answer itself is shown whole.
    return trimToSayCap && text.length > SAY_CHARS ? `${text.slice(0, SAY_CHARS - 1).trimEnd()}…` : text;
  };
  /** `upTo`: how many entries; a group the live row still names is left for that row. */
  const partsOf = (upTo: number, options: { includeFinalSay?: boolean; finishedCallsOnly?: boolean } = {}): LeadWorkPart[] => {
    const { includeFinalSay = false, finishedCallsOnly = false } = options;
    const parts: LeadWorkPart[] = [];
    let group: { id: string; calls: Call[] } | null = null;
    const fold = (): void => { if (group !== null) { parts.push(workPart(group.id, group.calls)); group = null; } };
    const slice = entries.slice(0, upTo);
    for (let idx = 0; idx < slice.length; idx++) {
      const entry = slice[idx]!;
      if (entry.kind === "message") {
        fold();
        parts.push({ kind: "message", id: entry.id, message: entry.message, text: entry.text });
        continue;
      }
      const next = slice[idx + 1];
      const visibleCalls = finishedCallsOnly ? entry.calls.filter(call => call.state !== "running") : entry.calls;
      const followedByMessage = next?.kind === "message";
      const isLast = idx === slice.length - 1;
      if (visibleCalls.length === 0) {
        if (followedByMessage || (includeFinalSay && (isLast || entry.calls.length > 0))) {
          const said = sayOf(entry, entry.calls.length > 0 || followedByMessage);
          if (said !== "") { fold(); parts.push({ kind: "say", id: `s${entry.stepNo}`, text: said }); }
        }
        continue;
      }
      const said = sayOf(entry, true);
      if (said !== "") { fold(); parts.push({ kind: "say", id: `s${entry.stepNo}`, text: said }); }
      group ??= { id: `w${entry.stepNo}`, calls: [] };
      group.calls.push(...visibleCalls);
    }
    fold();
    return parts;
  };
  const trimmed = (parts: LeadWorkPart[]): LeadWorkPart[] => {
    // A secret cut across two sentences (or across narration and a joined message) is still a secret: check whole.
    const checked = parts.filter(part => part.kind !== "message" || scanForSecrets(part.text).length === 0);
    const says = checked.filter(part => part.kind === "say").map(part => part.text);
    const afterSay = scanForSecrets(says.join("")).length > 0 || scanForSecrets(says.join("\n")).length > 0
      ? checked.filter(part => part.kind !== "say")
      : checked;
    const texts = afterSay.filter(part => part.kind === "say" || part.kind === "message").map(part => part.text);
    const clean = scanForSecrets(texts.join("")).length > 0 || scanForSecrets(texts.join("\n")).length > 0
      ? afterSay.filter(part => part.kind !== "say" && part.kind !== "message")
      : afterSay;
    return clean.slice(-MAX_PARTS);
  };
  const finalize = (ms: number, parts: LeadWorkPart[]): LeadWork => {
    const kept = [...parts];
    while (kept.length > 0 && Buffer.byteLength(JSON.stringify(kept), "utf8") > LEAD_WORK_BYTES) kept.shift();
    return { v: 1, ms: Math.max(0, Math.round(ms)), parts: kept };
  };
  return {
    push(event) {
      switch (event.kind) {
        case "started": break;
        case "step":
          entries.push({ kind: "step", stepNo: ++stepCount, raw: "", final: false, calls: [], ...(event.reason === undefined ? {} : { reason: event.reason }) });
          break;
        case "tool":
          currentStep().calls.push({ id: event.id, words: event.words ?? callWords(""), state: "running" });
          break;
        case "tool-result":
          for (const entry of entries) {
            if (entry.kind !== "step") continue;
            const call = entry.calls.find(one => one.id === event.id);
            if (call === undefined) continue;
            call.state = event.outcome.state;
            if (event.outcome.state === "failed") call.reason = event.outcome.reason;
            else if (event.words !== undefined) call.words = event.words;
            break;
          }
          break;
        case "text": {
          const step = currentStep();
          step.raw = event.text;
          step.final = event.final === true;
          break;
        }
        case "message": {
          if (!Number.isSafeInteger(event.message) || event.message <= 0) break;
          const text = event.text.trim();
          if (text === "" || scanForSecrets(text).length > 0) break;
          if (entries.some(one => one.kind === "message" && one.message === event.message)) break;
          entries.push({ kind: "message", id: `m${event.message}`, message: event.message, text });
          currentShape = { ...currentShape, asked: currentShape.asked ? `${currentShape.asked}\n${text}` : text };
          break;
        }
        case "blocked": blocked = true; break;
      }
    },
    live() {
      const last = entries.at(-1);
      if (last === undefined) return { v: 1, parts: [], now: "Thinking" };
      if (last.kind === "message") return { v: 1, parts: trimmed(partsOf(entries.length)), now: "Thinking" };
      const writing = last.calls.length === 0 ? sayOf(last, false) : "";
      if (writing !== "") {
        const parts = trimmed([...partsOf(entries.length), { kind: "say", id: `s${last.stepNo}`, text: writing }]);
        return { v: 1, parts, now: null };
      }
      // What the model is reading now: the last answered group, until a joined message or next step says/does something.
      const at = last.calls.length > 0 ? entries.length : entries.length - 1;
      const candidate = at > 0 ? entries[at - 1] : undefined;
      const step = candidate?.kind === "step" ? candidate : undefined;
      const named = step === undefined ? [] : step.calls.filter(call => call.state !== "failed");
      const now = last.reason === "repair" ? "Checking the answer" : last.reason === "shorten" ? "Shortening the answer"
        : named.length > 0 ? phrase(named.map(call => call.words), "doing") : "Thinking";
      // The live row names that group, so it isn't also a finished row yet; what failed in it shows at once.
      const held = step !== undefined && named.length > 0 && last.reason === undefined ? step : null;
      if (held === null) return { v: 1, parts: trimmed(partsOf(entries.length)), now };
      const all = held.calls;
      held.calls = all.filter(call => call.state === "failed");
      let parts = partsOf(at);
      held.calls = all;
      const said = sayOf(held, true);
      if (said !== "" && !parts.some(part => part.kind === "say" && part.id === `s${held.stepNo}`)) {
        parts = [...parts, { kind: "say", id: `s${held.stepNo}`, text: said }];
      }
      return { v: 1, parts: trimmed(parts), now };
    },
    saved(ms) {
      return finalize(ms, trimmed(partsOf(entries.length)));
    },
    checkpoint(ms) {
      return finalize(ms, trimmed(partsOf(entries.length, { includeFinalSay: true, finishedCallsOnly: true })));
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
