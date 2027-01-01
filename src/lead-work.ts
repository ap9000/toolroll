/**
 * The work behind one lead answer, as every surface shows it: what the lead said as it went, each group of finished
 * steps folded into one sentence, and the one thing it is doing now. Computed here once, so web, iPhone and Mac read the
 * same words; saved with the finished message (lead_message.work, v234) so the rows stay when the live view ends.
 *
 * Display only. It holds fixed words, names a permitted read already returned, and the lead's own sentences after the
 * secret check; never arguments, results, error text or hidden reasoning.
 */
import { LEAD_STEP_TEXT_CAP_BYTES } from "./converse.js";
import { scanForSecrets } from "./evidence.js";
import { partialDisplay } from "./live-reply.js";
import type { LeadProgress } from "./lead-progress.js";
import { CARRIED_ON, readLeadWork, type LeadWork, type LeadWorkNow, type LeadWorkPart } from "./lead-work-read.js";
import { callWords, failedPhrase, phrase, type LeadCallWords } from "./lead-words.js";
import { shapeReply, type ShapeOptions } from "./reply-shape.js";

export * from "./lead-work-read.js";

const SAY_CHARS = 2_000, MAX_PARTS = 60, MAX_CALLS = 30;
const LEAD_WORK_BYTES = 128 * 1024;
/** A long group is cut to fit, but never a step that failed: the person must see that one. */
function fitting(calls: readonly Call[]): readonly Call[] {
  let room = Math.max(0, MAX_CALLS - calls.filter(call => call.state === "failed").length);
  return calls.length <= MAX_CALLS ? calls : calls.filter(call => call.state === "failed" || room-- > 0);
}

/** Clip text cleanly within a UTF-8 byte ceiling without splitting surrogate pairs. */
function clipUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let end = text.length;
  while (end > 0 && Buffer.byteLength(text.slice(0, end), "utf8") > maxBytes) {
    end = Math.floor(end * 0.9);
  }
  while (end < text.length && Buffer.byteLength(text.slice(0, end + 1), "utf8") <= maxBytes) end++;
  if (end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
  return text.slice(0, end).trimEnd();
}

/** Whether a work part is authoritative transcript content (finished answer or joined message), kept ahead of narration/work. */
const isTranscriptPart = (part: LeadWorkPart): boolean =>
  part.kind === "message" || (part.kind === "say" && part.answer === true);

function trimPartsToCount(parts: readonly LeadWorkPart[], maxParts: number): LeadWorkPart[] {
  if (parts.length <= maxParts) return [...parts];
  const kept = [...parts];
  while (kept.length > maxParts) {
    const disposable = kept.findIndex(part => !isTranscriptPart(part));
    if (disposable >= 0) kept.splice(disposable, 1);
    else kept.shift();
  }
  return kept;
}

function trimPartsToBytes(parts: readonly LeadWorkPart[], bytes: number): LeadWorkPart[] {
  const kept = [...parts];
  while (kept.length > 0 && Buffer.byteLength(JSON.stringify(kept), "utf8") > bytes) {
    const disposable = kept.findIndex(part => !isTranscriptPart(part));
    if (disposable >= 0) kept.splice(disposable, 1);
    else kept.shift();
  }
  return kept;
}

type Call = { id: string; label: string; words: LeadCallWords; state: "running" | "succeeded" | "failed"; reason?: string;
  /** It failed, then the same thing worked: the lead put it right itself, so the failure is no longer news. */
  putRight?: true };
/** A step tried again: the same tool, for a card or for nothing named. A refused read never says which thing it was about,
 * so a later read of another thing can't be told from a second try: its trouble stays. */
const sameStep = (failed: Call, worked: Call) => failed.label === worked.label && failedPhrase(failed.words) === failedPhrase(worked.words)
  && [failed.words, worked.words].every(one => (one.one === undefined || one.one === "card") && one.subject === undefined && one.thing === undefined);
const WEB_READS = new Set(["web page", "GitHub page", "answer"]);
type StepEntry = { kind: "step"; stepNo: number; raw: string; final: boolean; answer: boolean; calls: Call[]; reason?: "repair" | "shorten" };
type MessageEntry = { kind: "message"; id: string; message: number; text: string };
type Entry = StepEntry | MessageEntry;

/** Opaque carried work state for a quick-to-main handoff so prior finished answers, work, and joined messages stay intact. */
export type LeadWorkSeed = {
  readonly entries: readonly Entry[];
  readonly stepCount: number;
  readonly shape: ShapeOptions;
  readonly blocked: boolean;
};

function cloneEntries(entries: readonly Entry[]): Entry[] {
  return entries.map(entry => entry.kind === "message"
    ? { ...entry }
    : { ...entry, calls: entry.calls.map(call => ({ ...call, words: { ...call.words } })) });
}

export type LeadWorkLog = {
  push(event: LeadProgress): void;
  /** The running answer. The words still being written are its last `say`, with the id they keep once saved. */
  live(): LeadWorkNow;
  /** The finished answer's work, its final words left out (they are the message). */
  saved(ms: number): LeadWork;
  /** Everything finished or settled so far, including any in-progress reply text and excluding still-running tool calls (saved on Stop/failure). */
  checkpoint(ms: number): LeadWork;
  /** Snapshot of all entries before a discarded trailing escalating step, for quick-to-main handoff. */
  exportBeforeCurrentStep(): LeadWorkSeed;
};

export function createLeadWorkLog(shape: ShapeOptions = {}, seed?: LeadWorkSeed): LeadWorkLog {
  const entries: Entry[] = seed === undefined ? [] : cloneEntries(seed.entries);
  let stepCount = seed?.stepCount ?? 0;
  let currentShape: ShapeOptions = seed === undefined ? { ...shape } : { ...seed.shape };
  let blocked = seed?.blocked ?? false;
  let activeTurn: number | null = null;
  const currentStep = (): StepEntry => {
    const last = entries.at(-1);
    if (last?.kind === "step") return last;
    const next: StepEntry = { kind: "step", stepNo: ++stepCount, raw: "", final: false, answer: false, calls: [] };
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
  const sayOf = (step: StepEntry, trimToSayCap: boolean, rawAnswer = false): string => {
    const trimmedRaw = step.raw.trim();
    if (trimmedRaw === "") return "";
    if (rawAnswer) {
      if (scanForSecrets(trimmedRaw).length > 0) return "";
      return clipUtf8Bytes(trimmedRaw, LEAD_STEP_TEXT_CAP_BYTES);
    }
    if (blocked && !step.answer) return "";
    const shown = partialDisplay(step.raw, step.final || step.calls.length > 0, currentShape);
    const text = shown.kind === "shown" ? shown.text.trim() : "";
    // Only narration beside tool calls is shortened; finished answers are kept whole up to the normal reply limit.
    return trimToSayCap && text.length > SAY_CHARS ? `${text.slice(0, SAY_CHARS - 1).trimEnd()}…` : text;
  };
  /** `upTo`: how many entries; a group the live row still names is left for that row. */
  const partsOf = (upTo: number, options: { includeFinalSay?: boolean; finishedCallsOnly?: boolean; rawAnswers?: boolean } = {}): LeadWorkPart[] => {
    const { includeFinalSay = false, finishedCallsOnly = false, rawAnswers = false } = options;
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
      const visibleCalls = finishedCallsOnly ? entry.calls.filter(call => call.state !== "running" && !call.putRight) : entry.calls.filter(call => !call.putRight);
      const followedByMessage = next?.kind === "message";
      const isLast = idx === slice.length - 1;
      if (visibleCalls.length === 0) {
        if (entry.answer) {
          if (followedByMessage || includeFinalSay || !isLast) {
            const said = sayOf(entry, false, rawAnswers);
            if (said !== "") { fold(); parts.push({ kind: "say", id: `s${entry.stepNo}`, text: said, answer: true }); }
          }
          continue;
        }
        if (followedByMessage || entry.calls.some(call => call.putRight) || (includeFinalSay && (isLast || entry.calls.length > 0))) {
          const said = sayOf(entry, entry.calls.length > 0, false);
          if (said !== "") { fold(); parts.push({ kind: "say", id: `s${entry.stepNo}`, text: said }); }
        }
        continue;
      }
      const said = sayOf(entry, true, false);
      if (said !== "") { fold(); parts.push({ kind: "say", id: `s${entry.stepNo}`, text: said }); }
      group ??= { id: `w${entry.stepNo}`, calls: [] };
      group.calls.push(...visibleCalls);
    }
    fold();
    return parts;
  };
  const trimmed = (parts: LeadWorkPart[]): LeadWorkPart[] => {
    // A secret cut across two sentences (or across narration/answer and a joined message) is still a secret: check whole.
    const checked = parts.filter(part => part.kind !== "message" || scanForSecrets(part.text).length === 0);
    const says = checked.filter(part => part.kind === "say").map(part => part.text);
    const afterSay = scanForSecrets(says.join("")).length > 0 || scanForSecrets(says.join("\n")).length > 0
      ? checked.filter(part => part.kind !== "say")
      : checked;
    const texts = afterSay.filter(part => part.kind === "say" || part.kind === "message").map(part => part.text);
    const clean = scanForSecrets(texts.join("")).length > 0 || scanForSecrets(texts.join("\n")).length > 0
      ? afterSay.filter(part => part.kind !== "say" && part.kind !== "message")
      : afterSay;
    return trimPartsToCount(clean, MAX_PARTS);
  };
  const finalize = (ms: number, parts: LeadWorkPart[]): LeadWork => ({
    v: 1,
    ms: Math.max(0, Math.round(ms)),
    parts: trimPartsToBytes(parts, LEAD_WORK_BYTES),
  });
  return {
    push(event) {
      switch (event.kind) {
        case "started":
          // Quick-to-main handoff on a shared live work log: drop the discarded escalating step before main begins.
          if (activeTurn !== null && activeTurn !== event.turn) {
            const last = entries.at(-1);
            if (last?.kind === "step" && !last.answer && last.calls.length === 0) entries.pop();
          }
          activeTurn = event.turn;
          break;
        case "step":
          entries.push({ kind: "step", stepNo: ++stepCount, raw: "", final: false, answer: false, calls: [], ...(event.reason === undefined ? {} : { reason: event.reason }) });
          break;
        case "tool":
          currentStep().calls.push({ id: event.id, label: event.label, words: event.words ?? callWords(""), state: "running" });
          break;
        case "tool-result":
          for (const entry of entries) {
            if (entry.kind !== "step") continue;
            const call = entry.calls.find(one => one.id === event.id);
            if (call === undefined) continue;
            call.state = event.outcome.state;
            if (event.outcome.state === "failed") call.reason = event.outcome.reason;
            else {
              // One second try answers for one first try in each earlier step; two cards refused are still one short.
              for (const earlier of entries) {
                if (earlier.kind !== "step" || earlier === entry) continue;
                const first = earlier.calls.find(one => one.state === "failed" && !one.putRight && sameStep(one, call));
                if (first !== undefined) first.putRight = true;
              }
              // A page that wouldn't open (a site that blocks automated reads) is no news once another web read worked.
              if (WEB_READS.has(call.words.one ?? "")) {
                for (const any of entries) {
                  if (any.kind !== "step") continue;
                  for (const one of any.calls) if (one !== call && one.state === "failed" && one.words.one === "web page") one.putRight = true;
                }
              }
              if (event.words !== undefined) call.words = event.words;
            }
            break;
          }
          break;
        case "text": {
          const step = currentStep();
          step.raw = event.text;
          step.final = event.final === true;
          if (event.answer === true) step.answer = true;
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
        const parts = trimmed([...partsOf(entries.length), { kind: "say", id: `s${last.stepNo}`, text: writing, ...(last.answer ? { answer: true as const } : {}) }]);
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
      return finalize(ms, trimmed(partsOf(entries.length, { rawAnswers: true })));
    },
    checkpoint(ms) {
      return finalize(ms, trimmed(partsOf(entries.length, { includeFinalSay: true, finishedCallsOnly: true, rawAnswers: true })));
    },
    exportBeforeCurrentStep() {
      const last = entries.at(-1);
      const kept = last?.kind === "step" && !last.answer && last.calls.length === 0 ? entries.slice(0, -1) : entries;
      return {
        entries: cloneEntries(kept),
        stepCount,
        shape: { ...currentShape },
        blocked,
      };
    },
  };
}

/** The running answer's work as a live snapshot sends it beside `text`, the words being written. */
export function liveWork(log: LeadWorkLog, text: string, done: boolean): LeadWorkNow {
  const { parts, now } = log.live(), last = parts.at(-1);
  return { v: 1, now: done ? null : now, parts: now === null && last?.kind === "say" && text !== "" && last.text === text ? [...parts.slice(0, -1), { ...last, text: "" }] : parts };
}

/** Parts cut to fit: oldest narration/work go first so finished answers and joined messages stay. */
export function fitWork<T extends LeadWork | LeadWorkNow>(work: T, bytes: number): T {
  const parts = trimPartsToBytes(work.parts, bytes);
  return parts.length === work.parts.length ? work : { ...work, parts };
}

/** A saved message's work as a surface draws it. `open`: a card or a question stands with the message, so nothing about it
 * may fold away. When `shape` is supplied, full finished answers are shaped with the same voice rules as `message.text`. */
export function shownWork(saved: string | undefined, open: boolean, shape?: ShapeOptions): { work?: LeadWork } {
  const work = saved === undefined ? null : readLeadWork(saved);
  if (work === null) return {};
  if (open) delete work.fold;
  if (shape !== undefined) {
    work.parts = work.parts.map(part =>
      part.kind === "say" && part.answer === true
        ? { ...part, text: shapeReply(part.text, { ...shape, structured: true }) }
        : part);
  }
  return work.parts.length === 0 && work.fold === undefined && work.ms === 0 ? {} : { work };
}
