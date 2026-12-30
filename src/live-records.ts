/**
 * The live conversation's records (docs/plans/live-conversation.md): what a
 * running agent said and did, one JSON object per line of `live/<run>.jsonl`.
 *
 * The recorder turns provider stream events into records. It names a step's
 * target only from a closed list of argument fields, keeps a command's text
 * and output only when the project turned "Show commands in the live view"
 * on (the `commands` tier), and never writes a tool's own name — only our
 * fixed kind. Every string is redacted, then cleaned of controls, then cut.
 * The redaction is best effort; the opt-in is the real control.
 *
 * Readers trust nothing they read back: `parseLiveRecord` re-checks shape,
 * caps and redaction, since the machine running the agent could alter the
 * file. Display state, never evidence.
 */

import { isAbsolute, relative, resolve, sep } from "node:path";
import { normalizeStructuredJson } from "./structured-json.js";
import { INTENT_MS, liveWords, progressWords, shorten } from "./activity-line.js";
import { egressFetchRefusalNote, isEgressRefusalText } from "./egress.js";
import { privateValue } from "./outbound-privacy.js";
import { scanForSecrets } from "./evidence.js";
import { heldKey } from "./secret-shapes.js";
import { topLevelEvent } from "./stream-scope.js";
import { HIDDEN_KEY_BLOCK, HIDDEN_LINE, keyBodyShaped } from "./diff-keys.js";
export { HIDDEN_KEY_BLOCK, HIDDEN_LINE } from "./diff-keys.js";
import { cleanTerminalLine } from "./terminal-text.js";

/**
 * The fixed tool vocabulary: known harness tools map to OUR kinds; anything
 * unrecognized is "tool". The tool's own name never reaches the file.
 */
export type LiveActivityKind = "session" | "message" | "edit" | "command" | "read" | "search" | "lookup" | "plan" | "delegate" | "tool";
export const LIVE_ACTIVITY_KINDS: readonly LiveActivityKind[] = ["session", "message", "edit", "command", "read", "search", "lookup", "plan", "delegate", "tool"];

/** What a run's live file may hold: the base tier, or commands too (the project setting, read at open). */
type LiveDetail = "base" | "commands";

type LiveChecklistStatus = "done" | "active" | "todo";
export type LiveChecklistItem = { text: string; status: LiveChecklistStatus };

/** One record. `at` is when the recorder saw it (ISO). */
export type LiveRecord =
  /** The file's first record: what this run's project allowed when it started, kept with the run. */
  | { k: "open"; at: string; detail: LiveDetail }
  | { k: "start"; at: string }
  | { k: "progress"; at: string; t: string[] }
  | { k: "reviewer"; at: string; t: string[] }
  | { k: "say"; at: string; t: string[] }
  | { k: "step"; at: string; id: string; kind: LiveActivityKind; target?: string; webSearch?: true; once?: true; checklist?: LiveChecklistItem[]; why?: string; item?: number }
  | { k: "done"; at: string; id: string; ok: boolean | null; out?: string[] }
  | { k: "cut"; at: string }
  | { k: "cap"; at: string };

/** A record's serialized size limit: a longer one is replaced by `cut`. */
const LIVE_RECORD_CAP = 8 * 1024;
const LINE_CAP = 2 * 1024;
const COMMAND_CAP = 300;
const SHORT_CAP = 120;
const OUT_LINES = 20;
const OUT_BYTES = 4 * 1024;
const OPEN_STEPS_CAP = 64;
/** A `say` record is split before it grows past this many bytes or lines (the reader's own limits). */
const SAY_CHUNK = 6 * 1024;
const SAY_LINES = 400;

export const HIDDEN_TARGET = "[hidden]";
export const OUTSIDE_PROJECT = "a file outside the project";
export const SOME_FILE = "a file";

/* ---------- redaction and cleaning ---------- */

/**
 * The live view's own shapes, beside the evidence scanner's high-confidence
 * ones: generic `key = value` credentials, auth headers, and URLs carrying
 * credentials. Over-hiding is the accepted cost here — this is a display.
 */
const LIVE_SECRET_SHAPES: readonly RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{36,}/,
  /(?:^|[^A-Za-z0-9])[A-Za-z0-9_.-]*?(?:pass(?:word|wd)?|secret|token|api[_-]?key|authorization|auth|basic|bearer|\bkey|credentials?|private[_-]?key|session(?:[_-]?(?:id|key|token))?|cookie)["']?\s*[:=]\s*\S/i,
  /\bauthorization\s*:/i,
  /\beyJ[\w-]*\.[\w-]+\.[\w-]+/,
  /\bbearer\s+\S+|\bbasic\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@]+@/i,
  /[?&#](?:access_token|token|key|api_key|apikey|secret|sig|signature|password|pwd|auth|code)=[^&\s]+/i,
];

/** Whether a line is part of a private key: its BEGIN or END line, or a run of its body. */
export const keyBlockLine = (line: string): boolean => reduceForm(line).match(KEY_MARKERS) !== null || keyBodyShaped(line);

/** Whether a line looks like it carries a credential (best effort). */
export function liveSecretHit(line: string): boolean {
  if (scanForSecrets(line).length > 0) return true;
  return keyBlockLine(line) || LIVE_SECRET_SHAPES.some(shape => shape.test(line)) || heldKey(line) !== null;
}

/** Controls, ANSI escapes and bidi overrides out; tabs to spaces (terminal-text.ts, the one sanitizer). */
export function cleanLiveText(text: string): string {
  return cleanTerminalLine(text);
}

/** Letters, digits and dashes only, after folding look-alike letters and dashes. */
const reduceForm = (text: string): string =>
  text.normalize("NFKC").replace(/[\u2010-\u2015\u2212\u2E3A\u2E3B\uFE58\uFE63\uFF0D]/g, "-").toUpperCase().replace(/[^A-Z0-9-]/g, "");

/** An escape a line ended in the middle of, which the next line finishes: CSI, OSC, or a bare ESC. */
type EscapeCarry = "" | "C" | "O" | "E";
const CSI_ANY = /(?:\x1b\[|\u009b)[0-?]*[ -/]*[@-~]/g;
/** The part of a line that only finishes the escape the previous line began: never shown, never text. */
function finishEscape(line: string, carry: EscapeCarry): { rest: string; carry: EscapeCarry } {
  if (carry === "C") {
    const done = /^[0-?]*[ -/]*[@-~]/.exec(line);
    return done === null ? { rest: "", carry: /^[0-?]*[ -/]*$/.test(line) ? "C" : "" } : { rest: line.slice(done[0].length), carry: "" };
  }
  if (carry === "O") {
    const done = /^[^\x07\x1b\u009c]*(?:\x07|\x1b\\|\u009c)/.exec(line);
    return done === null ? { rest: "", carry: "O" } : { rest: line.slice(done[0].length), carry: "" };
  }
  if (carry === "E") return { rest: line.slice(1), carry: "" };
  return { rest: line, carry: "" };
}
/** Whether a line ends inside an escape the next line must finish. */
function escapeLeftOpen(line: string): EscapeCarry {
  if (/(?:\x1b\[|\u009b)[0-?]*[ -/]*$/.test(line)) return "C";
  if (/(?:\x1b\]|\u009d)[^\x07\x1b\u009c]*$/.test(line)) return "O";
  return line.endsWith("\x1B") ? "E" : "";
}

/**
 * Where, in `text`, the escape `carry` left open at the end of what came before is over — read exactly as
 * cleanLiveText reads escapes — or null while it is still open. Words written after it are words; words written
 * inside it are cleaned away with it.
 */
function escapeEnd(text: string, carry: EscapeCarry | "I"): number | null {
  if (carry === "C") {
    const done = /^[0-?]*[ -/]*[@-~]/.exec(text);
    if (done !== null) return done[0].length;
    return /^[0-?]*[ -/]*$/.test(text) ? null : 0;
  }
  if (carry === "O") {
    const stop = text.search(/[\x07\x1b\u009c]/);
    if (stop < 0) return null;
    if (text[stop] !== "\x1b") return stop + 1;
    if (stop + 1 === text.length) return null;
    return text[stop + 1] === "\\" ? stop + 2 : stop;
  }
  if (carry === "I") {
    // ESC and intermediate bytes so far: the rest is more of them, then one final byte.
    const done = /^[ -/]*[0-~]/.exec(text);
    if (done !== null) return done[0].length;
    return /^[ -/]*$/.test(text) ? null : 0;
  }
  if (carry === "E") {
    if (text === "") return null;
    if (text[0] === "[" || text[0] === "]") {
      const rest = escapeEnd(text.slice(1), text[0] === "[" ? "C" : "O");
      return rest === null ? null : rest + 1;
    }
    const done = /^[ -/]*[0-~]/.exec(text);
    if (done !== null) return done[0].length;
    return /^[ -/]*$/.test(text) ? null : 0;
  }
  return 0;
}

/** The escape `text` ends inside, read as cleanLiveText reads escapes: escapeLeftOpen's, or ESC with intermediate
 * bytes ("I") that a final byte still has to finish. */
function heldEscape(text: string): EscapeCarry | "I" {
  const open = escapeLeftOpen(text);
  if (open !== "") return open;
  return /\x1b[ -/]+$/.test(text) ? "I" : "";
}

/**
 * The ways one line can be read when judging where a key block begins or
 * ends: exactly as it will be shown (cleaned, with the escape the previous
 * line left open finished first), with only colour sequences removed, and
 * raw with every escape's payload kept. A block opens if ANY reading shows a
 * BEGIN, and closes only if EVERY reading agrees it has ended — so a marker
 * hidden in, split by, or faked inside an escape never lets a key body
 * through. Over-hiding is the accepted cost.
 */
const boundaryForms = (line: string, carry: EscapeCarry): string[] => {
  const finished = finishEscape(line, carry).rest;
  return [
    reduceForm(cleanLiveText(finished)),
    reduceForm(finished.replace(CSI_ANY, "")),
    reduceForm(line),
  ];
};
/**
 * Every BEGIN and END marker in a line, in order. BEGIN counts with any label (or none); END only as a whole END line
 * — its label and closing dashes — so a header's own trailing dashes never read as one.
 */
const KEY_MARKERS = /-{5}(BEGIN|END[A-Z0-9-]*?-{5})/g;

/** Cut to at most `cap` UTF-8 bytes on a character boundary, "…" when cut. */
export function capLive(text: string, cap: number): string {
  if (Buffer.byteLength(text, "utf8") <= cap) return text;
  let out = "";
  let bytes = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, "utf8");
    if (bytes + size > cap - 3) break;
    out += char;
    bytes += size;
  }
  return `${out}…`;
}

/** One line for the view: redacted whole when it hits, then cleaned and cut. */
export function liveLine(raw: string, cap = LINE_CAP): string {
  const clean = cleanLiveText(raw);
  if (liveSecretHit(raw) || liveSecretHit(clean)) return HIDDEN_LINE;
  return capLive(clean, cap);
}

/** A target: `[hidden]` when it hits, else cleaned and cut. Empty → null. */
function liveTarget(raw: string, cap: number): string | null {
  const clean = cleanLiveText(raw).trim();
  if (clean === "") return null;
  const safe = safeProgress(raw, true, cap);
  return safe ? capLive(safe, cap) : HIDDEN_TARGET;
}

/**
 * Lines redacted as a whole: each line on its own, and a key block hidden
 * from its BEGIN line to its END (or to the end) as one line. Used for the
 * agent's words, command output, and everything read back.
 */
/**
 * Whether reading is inside a key block: carried from line to line, record to
 * record and — through the reader's cursor — from one read to the next, so a
 * block split anywhere stays hidden.
 */
export type KeyState = {
  inKey: boolean;
  /** Per reading, how much of "-----BEGIN" the stream has ended on so far, then the escape the last line left open:
   * marker characters and one flag only, never content, so it may ride the cursor. Joined with "|" when carried. */
  tail?: string;
};

const BEGIN_WORD = "-----BEGIN";
/** The longest end of `text` that starts "-----BEGIN" without completing it — all a split opener needs carried. */
function beginPrefix(text: string): string {
  for (let size = Math.min(text.length, BEGIN_WORD.length - 1); size > 0; size -= 1) {
    const end = text.slice(-size);
    if (BEGIN_WORD.startsWith(end)) return end;
  }
  return "";
}

/** Whether a carried tail is one this code could have produced: three BEGIN prefixes and an escape flag, or nothing. */
export function validKeyTail(tail: string): boolean {
  if (tail === "") return true;
  const parts = tail.split("|");
  if (parts.length !== 4) return false;
  return parts.slice(0, 3).every(part => part.length < BEGIN_WORD.length && BEGIN_WORD.startsWith(part)) && ["", "C", "O", "E"].includes(parts[3]!);
}

export function redactLiveLines(lines: readonly string[], state: KeyState = { inKey: false }): string[] {
  const out: string[] = [];
  for (const line of lines) {
    // Each reading is one stream across line breaks (and reads): markers are found in order wherever they are split,
    // an END then a BEGIN on one line opens a block again, a block opens if ANY reading opens it and closes only if
    // EVERY reading closes it.
    const startedInKey = state.inKey;
    const carried = validKeyTail(state.tail ?? "") && (state.tail ?? "") !== "" ? state.tail!.split("|") : ["", "", "", ""];
    const escape = carried[3] as EscapeCarry;
    const nextTails: string[] = [];
    let opened = false, stillIn = false;
    boundaryForms(line, escape).forEach((form, reading) => {
      const prefix = carried[reading] ?? "";
      const stream = `${prefix}${form}`;
      let inKey = startedInKey;
      for (const marker of stream.matchAll(KEY_MARKERS)) {
        const end = marker.index! + marker[0].length;
        if (end <= prefix.length) continue;
        // A BEGIN may be split across lines; an END counts only within this line.
        if (marker[1] === "BEGIN") { inKey = true; opened = true; } else if (marker.index! >= prefix.length) inKey = false;
      }
      stillIn ||= inKey;
      nextTails.push(beginPrefix(stream));
    });
    const leftOpen = escape === "" ? escapeLeftOpen(line) : finishEscape(line, escape).carry || escapeLeftOpen(finishEscape(line, escape).rest);
    nextTails.push(leftOpen);
    state.tail = nextTails.join("|");
    state.inKey = stillIn;
    if (startedInKey) continue; // a line inside a block is never shown, whatever it holds
    if (line === HIDDEN_KEY_BLOCK || line === HIDDEN_LINE) {
      out.push(line);
      continue;
    }
    if (opened) {
      out.push(HIDDEN_KEY_BLOCK);
      continue;
    }
    out.push(liveLine(line));
  }
  return out;
}

/**
 * Output for a command step: every line redacted first (a key block hidden
 * from its BEGIN line to its END, or to the end), then the last 20 lines
 * within 4 KiB — truncation never comes before redaction.
 */
function liveOutput(raw: string, keys: KeyState = { inKey: false }): string[] {
  const redacted = redactLiveLines(raw.split(/\r?\n/), keys);
  while (redacted.length > 0 && redacted[redacted.length - 1]!.trim() === "") redacted.pop();
  const kept: string[] = [];
  let bytes = 0;
  for (let index = redacted.length - 1; index >= 0 && kept.length < OUT_LINES; index -= 1) {
    const one = redacted[index]!;
    const size = Buffer.byteLength(JSON.stringify(one), "utf8") - 2 + (kept.length ? 1 : 0);
    if (bytes + size > OUT_BYTES) break;
    kept.unshift(one);
    bytes += size;
  }
  return kept;
}

/**
 * A target under the key-block rule: hidden while a block is open. A target is one argument (a search pattern, a
 * path), never part of the conversation's text, so it neither opens nor closes a block — searching for "-----BEGIN"
 * is a search, not a key — and a target that itself looks like a marker or a secret is hidden.
 */
function keyedTarget(target: string | null, keys: KeyState): string | null {
  if (target === null || target === HIDDEN_TARGET) return target;
  if (keys.inKey) return HIDDEN_TARGET;
  const [shown] = redactLiveLines([target], { ...keys });
  return shown === HIDDEN_KEY_BLOCK || shown === HIDDEN_LINE ? HIDDEN_TARGET : target;
}

/* ---------- targets ---------- */

/**
 * A path as the view shows it: relative to the run's own checkout when it
 * lies inside it, judged lexically — nothing is opened or resolved on disk.
 */
function livePath(base: string | null, given: unknown): string | null {
  if (typeof given !== "string" || given.trim() === "") return null;
  if (base === null) return SOME_FILE;
  const full = resolve(base, given);
  const shown = relative(base, full);
  if (shown === "" || isAbsolute(shown) || shown === ".." || shown.startsWith(`..${sep}`)) return OUTSIDE_PROJECT;
  return liveTarget(shown.split(sep).join("/"), LINE_CAP);
}

/** `bash -lc '…'` and friends, unwrapped for display only. */
function unwrapShell(command: string): string {
  const wrapped = /^(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1\s*$/.exec(command.trim());
  return wrapped === null ? command : wrapped[2]!;
}

/** A command's first line, "…" when more followed or it was cut. */
function liveCommand(given: unknown): string | null {
  const text = Array.isArray(given) ? given.filter(one => typeof one === "string").join(" ") : given;
  if (typeof text !== "string") return null;
  const lines = unwrapShell(text).split(/\r?\n/).filter(one => one.trim() !== "");
  if (lines.length === 0) return null;
  if (liveSecretHit(text) || lines.some(one => liveSecretHit(one) || liveSecretHit(cleanLiveText(one)))) return HIDDEN_TARGET;
  const first = capLive(cleanLiveText(lines[0]!).trim(), COMMAND_CAP);
  return lines.length > 1 && !first.endsWith("…") ? `${first} …` : first;
}

/** A URL's host only: no scheme, userinfo, port, path or query. */
function liveHost(given: unknown): string | null {
  if (typeof given !== "string") return null;
  try {
    const host = new URL(given).hostname;
    return host === "" ? null : liveTarget(host, SHORT_CAP);
  } catch {
    return null;
  }
}

const short = (given: unknown): string | null => typeof given === "string" && given.trim()
  ? safeProgress(given, true) || HIDDEN_TARGET : null;

/** Look for shell syntax and invocations. English verbs also used as tools need an argument that fits the tool. */
function commandShaped(line: string): boolean {
  if (/`|\$[({A-Za-z_]|(?:^|\s)(?:[A-Za-z_]\w*=\S|--?[a-z]|\.{1,2}\/)|&&|\|/i.test(line)) return true;
  // Keep a prose arrow, a price comparison and title-case menu paths.
  const operators = line.replace(/ -> | < \$\d|^[A-Z][a-z]+ [A-Z][a-z]+ > [A-Z][a-z]+$/g, " ");
  if (/[<>]|^\w+[;&] \w+$/.test(operators)) return true;
  return line.split(/[;&:]/).some(part => {
    const call = part.trim().replace(/^(?:item )?\d+(?:\/| of )\d+ /i, "")
      .replace(/^(?:please )?(?:run(?:ning)?|try|using|searching for|reading|editing|looking up|asked a helper to|\$) /i, "");
    return /^\/[^/]/.test(call) || /^(?:bash|zsh|sh|sudo|echo|curl|wget|printf|rm|ls|grep|rg|sed|awk|npm|npx|yarn|pnpm|bun|python3?|cargo|vitest|pytest) \S/i.test(call)
      || /^git (?:add|bisect|branch|checkout|cherry-pick|clone|commit|diff|fetch|log|merge|pull|push|rebase|reset|restore|rev-parse|show|stash|status|switch|tag)\b/i.test(call)
      || /^(?:make (?:all|build|check|clean|deploy|install|test)(?:$| [./])|go (?:build|fmt|get|install|mod|run|test|vet)\b|swift (?:build|package|run|test)\b)/i.test(call)
      || /^(?:docker (?:build|compose|exec|images|logs|ps|pull|push|run|stop)|node (?:run|\S+\.[cm]?js)|(?:cat|find) (?:[./]\S*|\S+\.\w+|\S+$))(?=\s|$)/i.test(call);
  });
}

export function safeProgress(raw: unknown, commands = false, cap = SHORT_CAP): string {
  if (typeof raw !== "string" || !raw) return "";
  const unsafe = (text: string) => privateValue(text) || liveSecretHit(text);
  const hidden = (text: string) => !commands && commandShaped(text.trim().replace(/\s+/g, " "));
  if (unsafe(raw)) return "";
  for (const row of raw.split(/[\r\n]/)) {
    if (row !== raw && unsafe(row)) return "";
    for (const part of row.split("·")) {
      const clean = cleanLiveText(part);
      if ((part !== row && unsafe(part)) || (clean !== part && unsafe(clean)) || hidden(clean)) return "";
    }
  }
  const line = progressWords(cleanLiveText(raw.replace(/\s+/g, " ")).trim());
  if (!line || (line !== raw && (unsafe(line) || line.split("·").some(hidden)))) return "";
  if (/\[(?:hidden|a (?:line|key block) was hidden|a credential-shaped line was redacted|sensitive text hidden)\]/i.test(line)) return "";
  return shorten(line, cap);
}

export const CHECKLIST_CAP = 12;

function normalizeChecklistStatus(raw: unknown): LiveChecklistStatus {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (s === "completed" || s === "done" || s === "passed") return "done";
  if (s === "in_progress" || s === "in-progress" || s === "active" || s === "running") return "active";
  return "todo";
}

/** Extracts a sanitized, bounded checklist from Claude TodoWrite/TaskUpdate or Codex plan updates. */
export function extractChecklistItems(input: Record<string, unknown>, commands = false): LiveChecklistItem[] {
  const entries = [input["todos"], input["plan"], input["items"], input["steps"]].find(Array.isArray) ?? [input];
  const items: LiveChecklistItem[] = [];
  for (const entry of entries) {
    if (items.length >= CHECKLIST_CAP) break;
    const rec = object(entry);
    if (!rec) continue;
    const status = normalizeChecklistStatus(rec["completed"] === true ? "done" : rec["status"]);
    const text = status === "active" && typeof rec["activeForm"] === "string" && rec["activeForm"].trim()
      ? rec["activeForm"] : rec["content"] ?? rec["step"] ?? rec["title"] ?? rec["subject"] ?? rec["text"];
    if (typeof text === "string" && text.trim()) items.push({ text: safeProgress(text, commands) || "Plan item", status });
  }
  return items;
}

function checklistTarget(items: readonly LiveChecklistItem[]): string | null {
  if (items.length === 0) return null;
  const done = items.filter(one => one.status === "done").length;
  const active = items.find(one => one.status === "active") ?? items.find(one => one.status === "todo");
  if (active !== undefined) return liveTarget(`${done}/${items.length} · ${active.text}`, SHORT_CAP);
  return liveTarget(`${done}/${items.length} steps done`, SHORT_CAP);
}

/** Built-in web search tool names across Claude, Codex, Gemini CLI, and Antigravity. */
const WEB_SEARCH_TOOL_NAMES = new Set(["websearch", "web_search", "google_web_search", "search_web"]);
const WEB_FETCH_TOOL_NAMES = new Set(["webfetch", "web_fetch", "read_url_content"]);

export function isWebSearchToolName(name: unknown): boolean {
  return typeof name === "string" && WEB_SEARCH_TOOL_NAMES.has(name.trim().toLowerCase());
}

export function isWebFetchToolName(name: unknown): boolean {
  return typeof name === "string" && WEB_FETCH_TOOL_NAMES.has(name.trim().toLowerCase());
}

/** One plain-English phrase for a web search step, with its query when known. */
function formatWebSearchLabel(query?: string | null): string {
  const clean = typeof query === "string" ? query.replace(/\s+/g, " ").trim() : "";
  return clean === "" ? "Searched the web" : `Searched the web for ${clean}`;
}

/** Whether an ACP tool_call / tool_call_update represents a web search (Antigravity `search_web`, etc.). */
export function acpIsWebSearch(update: Record<string, unknown>): boolean {
  if (isWebSearchToolName(update["name"])) return true;
  const title = typeof update["title"] === "string" ? update["title"].trim() : "";
  if (title !== "" && /\b(?:search_web|web_search|google_web_search|web\s+search|search(?:ed|ing)?\s+the\s+web)\b/i.test(title)) return true;
  const rawInput = object(update["rawInput"]);
  if (update["kind"] === "fetch" && rawInput !== null) {
    const hasQuery = ["query", "Query", "search_query", "q"].some(k => typeof rawInput[k] === "string" && String(rawInput[k]).trim() !== "");
    const hasUrl = ["url", "Url"].some(k => typeof rawInput[k] === "string" && String(rawInput[k]).trim() !== "");
    if (hasQuery && !hasUrl) return true;
  }
  return false;
}

/** Extract the raw query string from an ACP web search update (caller must still redact/bound it). */
export function acpWebSearchQuery(update: Record<string, unknown>): string | null {
  const rawInput = object(update["rawInput"]);
  if (rawInput !== null) {
    for (const key of ["query", "Query", "search_query", "q"] as const) {
      const value = rawInput[key];
      if (typeof value === "string" && value.trim() !== "") return value;
    }
  }
  const title = typeof update["title"] === "string" ? update["title"].trim() : "";
  const match = /^(?:search(?:ed|ing)?\s+the\s+web\s+for|web\s*search\s*[:-]|(?:search_web|web_search|google_web_search)\s*[:-])\s*(.+)$/i.exec(title);
  return match !== null && match[1]!.trim() !== "" ? match[1]!.trim() : null;
}

function firstUrlIn(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = /https?:\/\/[^\s"'<>]+/i.exec(value);
  return match === null ? null : match[0]!;
}

/** Claude, Gemini and shared harness tools: our fixed kind. */
export const CLAUDE_KINDS: ReadonlyMap<string, LiveActivityKind> = new Map([
  ["Edit", "edit"], ["Write", "edit"], ["MultiEdit", "edit"], ["NotebookEdit", "edit"],
  ["Bash", "command"], ["Read", "read"], ["LS", "read"], ["Glob", "search"], ["Grep", "search"],
  ["WebFetch", "lookup"], ["WebSearch", "lookup"], ["TodoWrite", "plan"], ["TaskCreate", "plan"], ["TaskUpdate", "plan"], ["Task", "delegate"], ["Agent", "delegate"],
  ["web_search", "lookup"], ["web_fetch", "lookup"], ["google_web_search", "lookup"], ["search_web", "lookup"], ["read_url_content", "lookup"],
  ["read_file", "read"], ["list_directory", "read"], ["write_file", "edit"], ["replace", "edit"], ["edit_file", "edit"],
  ["run_shell_command", "command"], ["grep_search", "search"], ["glob", "search"],
]);

function claudeTarget(name: string, input: Record<string, unknown>, base: string | null, commands: boolean): string | null {
  switch (name) {
    case "Edit": case "Write": case "MultiEdit": case "Read":
      return livePath(base, input["file_path"]);
    case "NotebookEdit":
      return livePath(base, input["notebook_path"]);
    case "Grep": case "Glob":
      return short(input["pattern"]);
    case "WebFetch": case "web_fetch": case "read_url_content":
      return liveHost(input["url"] ?? input["Url"] ?? firstUrlIn(input["prompt"]));
    case "WebSearch": case "web_search": case "google_web_search": case "search_web":
      return short(input["query"] ?? input["Query"] ?? input["search_query"] ?? input["q"]);
    case "Task": case "Agent":
      return short(input["description"]);
    case "Bash": case "run_shell_command":
      return commands ? liveCommand(input["command"]) : null;
    case "read_file": case "write_file": case "replace": case "edit_file":
      return livePath(base, input["file_path"] ?? input["path"]);
    case "grep_search": case "glob":
      return short(input["pattern"] ?? input["query"]);
    default:
      return null;
  }
}

/* ---------- the recorder ---------- */

export type LiveRecorderOptions = {
  review?: boolean;
  sequenceStart?: number;
  tasks?: { items: LiveChecklistItem[]; ids: Map<string, LiveChecklistItem>; intent?: { text: string; at: number; item?: number } };
  /** The run's own checkout; null when it has none (every path is "a file"). */
  base: string | null;
  /** The project's "Show commands in the live view" setting, read at open. */
  commands: boolean;
  clock?: () => Date;
  /** The key-block state to carry (the caller's, so it can write it down in a checkpoint); a fresh one by default. */
  keyState?: KeyState;
  /** Told of each step as it is recorded: the provider's call id (null when it has none), our id, and the target as
   * written (redacted, under the key state). Observation only: it changes nothing recorded. */
  onStep?: (call: string | null, id: string, target: string | null) => void;
};

export type LiveRecorder = {
  /** The records one stream event adds. Never throws. */
  observe(event: Record<string, unknown>): LiveRecord[];
  /** The process ended: every step still open closes unknown. */
  end(): LiveRecord[];
};

const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
const providerId = (value: unknown): string | null => (typeof value === "string" && value !== "" && value.length <= 200 ? value : null);

/** A Claude tool_result's text, whatever its shape. */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map(part => object(part))
    .filter((part): part is Record<string, unknown> => part !== null && part["type"] === "text" && typeof part["text"] === "string")
    .map(part => String(part["text"]))
    .join("\n");
}

function taskId(input: Record<string, unknown>): string | null {
  const id = input["taskId"] ?? input["task_id"] ?? input["id"];
  if (typeof id === "number" && Number.isSafeInteger(id)) return String(id);
  return safeProgress(id, false, 200) === id ? providerId(id) : null;
}

function createdId(content: unknown): string | null {
  const text = resultText(content);
  let data = object(content);
  if (text.length <= LIVE_RECORD_CAP && text.trimStart().startsWith("{")) {
    try { data = object(JSON.parse(text)); } catch { return null; }
  }
  return data ? taskId(object(data["task"]) ?? data) : /\bTask #(\d+) created\b/i.exec(text)?.[1] ?? null;
}

export function createLiveRecorder(given: LiveRecorderOptions): LiveRecorder {
  // The settings are read once, here: nothing the caller (or a callback) changes later reaches the recording.
  const options: Readonly<LiveRecorderOptions> = Object.freeze({ base: given.base, commands: given.commands === true });
  const notifyStep = given.onStep;
  const clock = given.clock ?? (() => new Date());
  let sequence = given.sequenceStart ?? 0;
  /** A key block the agent began in one message stays hidden through the next, until it ends or a new session starts. */
  const keyState: KeyState = given.keyState ?? { inKey: false };
  /** Provider call id → our step, while it is open. */
  const open = new Map<string, { id: string; kind: LiveActivityKind; webSearch?: true; fetchHost?: string | null; created?: LiveChecklistItem }>();
  /** Codex web_search items that started before their query arrived: flushed on update/completion/end. */
  const pendingCodexSearch = new Set<string>();
  const plan = given.tasks?.items ?? [];
  const ids = given.tasks?.ids ?? new Map<string, LiveChecklistItem>();
  const updatePlan = (name: string, input: Record<string, unknown>, call: string | null) => {
    const items = extractChecklistItems(input, options.commands);
    const [item] = items;
    const id = taskId(input);
    if (name === "TodoWrite") {
      ids.clear();
      plan.splice(0, plan.length, ...items);
    } else if (name === "TaskCreate" && item && plan.length < CHECKLIST_CAP && !(id && ids.has(id))) {
      plan.push(item);
      if (id) ids.set(id, item);
      else if (call) {
        const step = open.get(call);
        if (step) step.created = item;
      }
    } else if (name === "TaskUpdate" && id) {
      const old = ids.get(id);
      if (!old) return;
      if (String(input["status"]).trim().toLowerCase() === "deleted") {
        for (const [key, item] of ids) if (item === old) ids.delete(key);
        const index = plan.indexOf(old);
        if (index >= 0) plan.splice(index, 1);
      } else {
        if (item) old.text = item.text;
        if (input["status"] !== undefined) old.status = normalizeChecklistStatus(input["status"]);
      }
    }
    return plan.map(one => ({ ...one }));
  };

  const stamp = (): string => clock().toISOString();
  const closeAll = (at: string): LiveRecord[] => {
    const flushed: LiveRecord[] = [];
    for (const call of pendingCodexSearch) {
      flushed.push(...openStep(at, null, "lookup", null, undefined, { webSearch: true }));
      void call;
    }
    pendingCodexSearch.clear();
    const closed: LiveRecord[] = [...open.values()].map(step => ({ k: "done" as const, at, id: step.id, ok: null }));
    open.clear();
    return [...flushed, ...closed];
  };
  const openStep = (
    at: string,
    call: string | null,
    kind: LiveActivityKind,
    target: string | null,
    checklist?: LiveChecklistItem[],
    meta?: { webSearch?: true; fetchHost?: string | null },
  ): LiveRecord[] => {
    if (call !== null && open.has(call)) return []; // a duplicate open is ignored
    const id = `s${++sequence}`;
    const webSearch = kind === "lookup" && meta?.webSearch === true;
    const keyed = keyedTarget(!options.commands && !webSearch && target && !safeProgress(target) ? HIDDEN_TARGET : target, keyState);
    if (checklist) { ids.clear(); plan.splice(0, plan.length, ...checklist); }
    const index = plan.findIndex(item => item.status === "active");
    const intent = given.tasks?.intent;
    const current = intent && Date.parse(at) - intent.at < INTENT_MS && (!intent.item || index < 0 || intent.item === index + 1) ? intent : null;
    const why = kind === "plan" || keyState.inKey ? "" : current?.text ?? plan[index]?.text;
    const step: LiveRecord = {
      k: "step",
      at,
      id,
      kind,
      ...(keyed === null ? {} : { target: keyed }),
      ...(webSearch ? { webSearch: true as const } : {}),
      ...(checklist ? { checklist } : {}),
      ...(why ? { why } : {}),
      ...(kind === "plan" ? {} : index >= 0 ? { item: index + 1 } : current?.item ? { item: current.item } : {}),
    };
    // Detached: called with no receiver, so it never sees (or changes) the settings above.
    try { if (notifyStep !== undefined) notifyStep(call, id, keyed); } catch { /* observation only */ }
    if (call === null) return [{ ...step, once: true } as LiveRecord];
    if (open.size >= OPEN_STEPS_CAP) return [{ ...step, once: true } as LiveRecord];
    open.set(call, { id, kind, ...(webSearch ? { webSearch: true as const } : {}), ...(meta?.fetchHost !== undefined ? { fetchHost: meta.fetchHost } : {}) });
    return [step];
  };
  const say = (at: string, text: string): LiveRecord[] => {
    // Some providers send the findings envelope as ordinary assistant text.
    if (given.review) {
      const candidate = /^\s*["`]/.test(text) ? normalizeStructuredJson(text).text : text;
      if (/\{\s*(?:\\?"|$)|"findings\\?"\s*:/i.test(candidate)) return [];
    }
    const k = given.review ? "reviewer" : "say";
    const records: LiveRecord[] = [];
    let chunk: string[] = [];
    let bytes = 0;
    for (const line of redactLiveLines(text.split(/\r?\n/).filter(raw => raw.trim() !== ""), keyState)) {
      const size = Buffer.byteLength(line, "utf8") + 4;
      if (chunk.length > 0 && (bytes + size > SAY_CHUNK || chunk.length >= SAY_LINES)) {
        records.push({ k, at, t: chunk });
        chunk = [];
        bytes = 0;
      }
      chunk.push(line);
      bytes += size;
    }
    if (chunk.length > 0) records.push({ k, at, t: chunk });
    return records;
  };

  const claude = (event: Record<string, unknown>, at: string): LiveRecord[] => {
    const type = event["type"];
    if (type === "system") return event["subtype"] === "init" ? (keyState.inKey = false, [...closeAll(at), { k: "start", at }]) : [];
    if (type === "result") return closeAll(at);
    const content = object(event["message"])?.["content"];
    if (!Array.isArray(content)) return [];
    const records: LiveRecord[] = [];
    for (const part of content) {
      const block = object(part);
      if (block === null) continue;
      if (type === "assistant" && block["type"] === "text" && typeof block["text"] === "string") {
        records.push(...say(at, block["text"]));
      } else if (type === "assistant" && (block["type"] === "tool_use" || block["type"] === "server_tool_use")) {
        const name = typeof block["name"] === "string" ? block["name"] : "";
        const kind = CLAUDE_KINDS.get(name) ?? "tool";
        const input = object(block["input"]) ?? {};
        const call = providerId(block["id"]);
        const webSearch = isWebSearchToolName(name) ? (true as const) : undefined;
        const target = claudeTarget(name, input, options.base, options.commands);
        const fetchHost = isWebFetchToolName(name) ? target : undefined;
        const steps = openStep(at, call, kind, target, undefined, { ...(webSearch ? { webSearch } : {}), ...(fetchHost !== undefined ? { fetchHost } : {}) });
        const first = steps[0];
        if (kind === "plan" && first?.k === "step") {
          const items = updatePlan(name, input, call);
          if (items) {
            first.checklist = items;
            const planTarget = keyedTarget(checklistTarget(items), keyState);
            if (planTarget) first.target = planTarget;
          }
        }
        records.push(...steps);
      } else if ((type === "assistant" || type === "user") && block["type"] === "web_search_tool_result") {
        const call = providerId(block["tool_use_id"]);
        const step = call === null ? undefined : open.get(call);
        if (step === undefined) continue;
        open.delete(call!);
        const ok = object(block["content"])?.["type"] !== "web_search_tool_result_error";
        records.push({ k: "done", at, id: step.id, ok });
      } else if (type === "user" && block["type"] === "tool_result") {
        const call = providerId(block["tool_use_id"]);
        const step = call === null ? undefined : open.get(call);
        if (step === undefined) continue; // a close for an unknown id is dropped
        open.delete(call!);
        if (step.created && plan.includes(step.created) && block["is_error"] !== true) {
          const id = createdId(event["tool_use_result"]) ?? createdId(block["content"]);
          if (id && !ids.has(id)) ids.set(id, step.created);
        }
        const rawText = resultText(block["content"]);
        const out = options.commands && step.kind === "command"
          ? liveOutput(rawText, keyState)
          : block["is_error"] === true && step.fetchHost !== undefined && isEgressRefusalText(rawText)
            ? [egressFetchRefusalNote(step.fetchHost)]
            : [];
        records.push({ k: "done", at, id: step.id, ok: block["is_error"] !== true, ...(out.length > 0 ? { out } : {}) });
      }
    }
    return records;
  };

  const codexKind = (type: unknown): LiveActivityKind | null =>
    type === "command_execution" ? "command" : type === "file_change" ? "edit" : type === "web_search" ? "lookup" : type === "mcp_tool_call" ? "tool" : (type === "todo_list" || type === "plan_update") ? "plan" : null;
  const codexTarget = (item: Record<string, unknown>): string | null => {
    switch (item["type"]) {
      case "command_execution":
        return options.commands ? liveCommand(item["command"]) : null;
      case "web_search":
        return short(item["query"] ?? object(item["action"])?.["query"]);
      case "todo_list":
      case "plan_update":
        return checklistTarget(extractChecklistItems(item, options.commands));
      case "file_change": {
        const changes = Array.isArray(item["changes"]) ? item["changes"].map(object).filter(one => one !== null) : [];
        const first = changes.length === 0 ? null : livePath(options.base, changes[0]!["path"]);
        if (first === null) return null;
        return changes.length > 1 ? `${first} and ${changes.length - 1} more` : first;
      }
      default:
        return null;
    }
  };
  const codexChecklist = (item: Record<string, unknown>): LiveChecklistItem[] | undefined =>
    (item["type"] === "todo_list" || item["type"] === "plan_update") && ["items", "steps", "plan", "todos"].some(key => Array.isArray(item[key]))
      ? extractChecklistItems(item, options.commands) : undefined;
  const codexOk = (item: Record<string, unknown>): boolean | null => {
    if (item["type"] === "command_execution") {
      const code = item["exit_code"];
      return typeof code === "number" ? code === 0 : null;
    }
    return item["status"] === "completed" ? true : item["status"] === "failed" ? false : null;
  };

  const codex = (event: Record<string, unknown>, at: string): LiveRecord[] => {
    const type = event["type"];
    if (type === "thread.started") return [...closeAll(at), { k: "start", at }];
    if (type === "turn.completed" || type === "turn.failed") return closeAll(at);
    const item = object(event["item"]);
    if (item === null) return [];
    if (type === "item.completed" && item["type"] === "agent_message") {
      return typeof item["text"] === "string" ? say(at, item["text"]) : [];
    }
    const kind = codexKind(item["type"]);
    if (kind === null) return [];
    const webSearch = item["type"] === "web_search" ? (true as const) : undefined;
    const meta = webSearch ? { webSearch } : undefined;
    const call = providerId(item["id"]);
    if (type === "item.started") {
      const target = codexTarget(item);
      if (webSearch && target === null && call !== null && pendingCodexSearch.size < OPEN_STEPS_CAP) {
        pendingCodexSearch.add(call);
        return [];
      }
      return openStep(at, call, kind, target, codexChecklist(item), meta);
    }
    if (webSearch && type === "item.updated" && call !== null && pendingCodexSearch.has(call)) {
      const target = codexTarget(item);
      if (target === null) return [];
      pendingCodexSearch.delete(call);
      return openStep(at, call, kind, target, undefined, meta);
    }
    if (kind === "plan" && (type === "item.updated" || (type === "item.completed" && call && open.has(call)))) {
      const changed = openStep(at, null, kind, codexTarget(item), codexChecklist(item));
      if (type === "item.completed" && call) {
        const started = open.get(call)!;
        open.delete(call);
        changed.push({ k: "done", at, id: started.id, ok: codexOk(item) });
      }
      return changed;
    }
    if (type !== "item.completed") return [];
    if (call !== null) pendingCodexSearch.delete(call);
    const records: LiveRecord[] = [];
    let step = call === null ? undefined : open.get(call);
    // An item that completes without having started (a file change, or a web_search whose query arrived at completion) opens and closes at once.
    if (step === undefined) {
      if (call === null || open.size >= OPEN_STEPS_CAP) return openStep(at, null, kind, codexTarget(item), codexChecklist(item), meta);
      records.push(...openStep(at, call, kind, codexTarget(item), codexChecklist(item), meta));
      step = open.get(call);
      if (step === undefined) return records;
    }
    open.delete(call!);
    const out = options.commands && kind === "command" && typeof item["aggregated_output"] === "string" ? liveOutput(item["aggregated_output"], keyState) : [];
    records.push({ k: "done", at, id: step.id, ok: codexOk(item), ...(out.length > 0 ? { out } : {}) });
    return records;
  };

  const toolDone = (at: string, call: string | null, ok: boolean | null, rawText: string): LiveRecord[] => {
    if (call === null) return [];
    const step = open.get(call);
    if (step === undefined) return [];
    open.delete(call);
    const out = options.commands && step.kind === "command"
      ? liveOutput(rawText, keyState)
      : ok === false && step.fetchHost !== undefined && isEgressRefusalText(rawText)
        ? [egressFetchRefusalNote(step.fetchHost)] : [];
    return [{ k: "done", at, id: step.id, ok, ...(out.length > 0 ? { out } : {}) }];
  };

  const pi = (event: Record<string, unknown>, at: string): LiveRecord[] => {
    const name = event["toolName"] ?? event["name"];
    const call = providerId(event["toolCallId"] ?? event["id"]);
    if (event["type"] === "tool_execution_start") {
      if (name !== "bash") return [];
      const input = object(event["args"]) ?? object(event["input"]);
      const target = options.commands ? liveCommand(input?.["command"]) : null;
      return openStep(at, call, "command", target);
    }
    if (name !== undefined && name !== "bash") return [];
    const result = event["result"];
    const ok = typeof event["isError"] === "boolean" ? !event["isError"] : null;
    return toolDone(at, call, ok, resultText(object(result)?.["content"] ?? result));
  };

  /** Gemini CLI stream-json: messages, tool calls (including google_web_search and web_fetch), and tool results. */
  const gemini = (event: Record<string, unknown>, at: string): LiveRecord[] | null => {
    const type = event["type"];
    if (type === "init") return [...closeAll(at), { k: "start", at }];
    if (type === "result") return closeAll(at);
    if (type === "message") {
      return event["role"] === "assistant" && event["delta"] !== true && typeof event["content"] === "string" ? say(at, event["content"]) : [];
    }
    if (type === "tool_call" || type === "tool_use") {
      const rawName = event["tool_name"] ?? event["name"] ?? object(event["tool"])?.["name"];
      const name = typeof rawName === "string" ? rawName : "";
      const kind = CLAUDE_KINDS.get(name) ?? (isWebSearchToolName(name) || isWebFetchToolName(name) ? "lookup" : "tool");
      const input = object(event["parameters"]) ?? object(event["args"]) ?? object(event["input"]) ?? object(object(event["tool"])?.["parameters"]) ?? {};
      const call = providerId(event["tool_id"] ?? event["id"]);
      const webSearch = isWebSearchToolName(name) ? (true as const) : undefined;
      const target = claudeTarget(name, input, options.base, options.commands);
      const fetchHost = isWebFetchToolName(name) ? target : undefined;
      return openStep(at, call, kind, target, undefined, { ...(webSearch ? { webSearch } : {}), ...(fetchHost !== undefined ? { fetchHost } : {}) });
    }
    if (type === "tool_result") {
      const call = providerId(event["tool_id"] ?? event["id"]);
      const status = typeof event["status"] === "string" ? event["status"].toLowerCase() : "";
      const ok = status === "success" ? true : status === "error" || event["is_error"] === true ? false : null;
      const rawText = [event["output"], object(event["error"])?.["message"], event["error"], event["content"]]
        .map(resultText).find(text => text.trim() !== "") ?? "";
      return toolDone(at, call, ok, rawText);
    }
    return null;
  };

  /**
   * ACP (acp-client.ts; the runner hands each session update over as `{acp: update}`). The record format is the one
   * every dialect writes: a tool call is held — bounded — until it has a target, starts running or ends, and is then
   * shown once (OpenCode names its command only in a later update); the words of a message, which arrive in chunks,
   * are shown when the message ends (a tool call, or the end of the run).
   */
  const ACP_KINDS: Readonly<Record<string, LiveActivityKind>> = { read: "read", edit: "edit", delete: "edit", move: "edit", search: "search", execute: "command", fetch: "lookup", think: "plan" };
  const ACP_HELD_CAP = 64;
  /** A message's words are shown in one piece when it ends — or, past this many characters, in pieces as they come:
   * every word passes the shared redaction in the order the agent wrote it, none is dropped unseen. */
  const ACP_WORDS_CAP = 16 * 1024;
  /** A line with no end in sight is flushed whole past this (it is cut to a line's length on the way out anyway). */
  const ACP_LINE_HARD_CAP = 256 * 1024;
  const held = new Map<string, { kind: LiveActivityKind; target: string | null; webSearch?: true; fetchHost?: string | null }>();
  /** The latest output an open command showed, already redacted when it arrived (a later update may carry none). */
  const outputs = new Map<string, string[]>();
  let acpWords = "";
  /** A step came between the held unfinished line and the words after it: they are joined with one space, so a token
   * keeps the word boundary a scanner needs ("credentials ghp_…") and `key= value` still reads as one. */
  let acpSeparated = false;
  /** The message the held words belong to, when the agent names it: a new id is a new message, and a word break. */
  let acpMessageId: string | null = null;
  /** A new message began (its id changed) and its break isn't written yet: owed until it is, whatever chunks come. */
  let acpNewMessage = false;
  /** Past the hard cap, the rest of that one line is not shown; each piece is still read for the key-block state, in
   * order — the state itself carries a split BEGIN across pieces, and an END split across two simply keeps the block
   * hidden (never the other way). Nothing is read twice. */
  let acpSkipping = false;
  const skipRead = (text: string): void => { redactLiveLines([text], keyState); };
  /** Before anything else is written, the message's complete lines are; a partial last line waits for its own end (a
   * `key=` and its value are never split by an update arriving between them), or for the end of the run. */
  /** A message's complete lines, said in order; its unfinished last line waits for its own end (or the run's): a line
   * is only ever judged — for secrets, for key blocks — whole, as the agent wrote it. */
  const flushLines = (at: string): LiveRecord[] => {
    const cut = acpWords.lastIndexOf("\n");
    if (cut < 0) return [];
    const whole = acpWords.slice(0, cut + 1);
    acpWords = acpWords.slice(cut + 1);
    return whole.trim() === "" ? [] : say(at, whole);
  };
  /** Everything left, at the end of the run. */
  const flushWords = (at: string): LiveRecord[] => {
    const words = acpWords;
    acpWords = "";
    return words.trim() === "" ? [] : say(at, words);
  };
  /** Whether the message's unfinished line opens a key block it hasn't finished saying: until that line is judged,
   * what comes between (a step's target) is hidden — never shown on the strength of a state not yet read. */
  const heldKeyOpen = (): boolean => {
    if (/BEGIN/i.test(cleanLiveText(acpWords).replace(/[^A-Za-z]/g, ""))) return true;
    // Read as redaction will read it — every reading, from the state carried so far — on a copy of that state: a block
    // it would open, or an opener it has begun and not finished, hides the target.
    const probe: KeyState = { inKey: keyState.inKey, ...(keyState.tail === undefined ? {} : { tail: keyState.tail }) };
    redactLiveLines(acpWords === "" ? [] : acpWords.split(/\r?\n/), probe);
    return probe.inKey || (probe.tail ?? "").split("|").slice(0, 3).some(prefix => prefix !== "");
  };
  const acpTarget = (kind: LiveActivityKind, update: Record<string, unknown>, before: string | null, webSearch = false): string | null => {
    if (webSearch) {
      const query = acpWebSearchQuery(update);
      return query !== null ? short(query) : before;
    }
    if (kind === "lookup") {
      const raw = object(update["rawInput"]);
      const host = liveHost(raw?.["url"] ?? raw?.["Url"]);
      return host ?? before;
    }
    if (kind === "command") {
      const command = object(update["rawInput"])?.["command"];
      return typeof command === "string" ? (options.commands ? liveCommand(command) : null) : before;
    }
    const first = Array.isArray(update["locations"]) ? object(update["locations"][0]) : null;
    return first !== null && typeof first["path"] === "string" ? livePath(options.base, first["path"]) : before;
  };
  const acpContentText = (update: Record<string, unknown>): string => {
    if (!Array.isArray(update["content"])) return "";
    return update["content"].map(object).filter(one => one !== null && one["type"] === "content")
      .map(one => object(one!["content"])).filter(block => block !== null && block["type"] === "text" && typeof block["text"] === "string")
      .map(block => block!["text"] as string).join("\n");
  };
  /** An update's command output, redacted now — in stream order, through the shared key state — or null when it has none. */
  const acpOutput = (update: Record<string, unknown>): string[] | null => {
    if (!options.commands || !Array.isArray(update["content"])) return null;
    const text = update["content"].map(object).filter(one => one !== null && one["type"] === "content")
      .map(one => object(one!["content"])).filter(block => block !== null && block["type"] === "text" && typeof block["text"] === "string")
      .map(block => block!["text"] as string).join("\n");
    // ACP sends a call's whole output again with each update — a snapshot, not a stream: each is judged on its own,
    // from a fresh key state, and never moves the message's (key bodies are hidden by their shape either way).
    return text === "" ? null : liveOutput(text, { inKey: false });
  };
  const acp = (update: Record<string, unknown>, at: string): LiveRecord[] => {
    const kind = update["sessionUpdate"];
    if (kind === "agent_message_chunk") {
      const content = object(update["content"]);
      if (content === null || content["type"] !== "text" || typeof content["text"] !== "string") return [];
      let text = content["text"];
      if (acpSkipping) {
        // The rest of a line too long to show: read for the key state, never written, until it ends.
        const end = text.indexOf("\n");
        skipRead(end < 0 ? text : text.slice(0, end));
        if (end < 0) return [];
        acpSkipping = false;
        text = text.slice(end + 1);
      }
      // A step between two messages is a word break, always written: whatever the next chunk starts with (a CR, a BOM,
      // an escape) may be cleaned away, and the break with it.
      const messageId = typeof update["messageId"] === "string" ? update["messageId"] : null;
      // The agent's own word on what is one message wins: a new id is a break, owed until written; the same id
      // cancels only the break a step implied (a tool's update arriving mid-sentence doesn't split `api_` from `key=`).
      // With no id, a step is a break.
      if (messageId !== null && acpMessageId !== null) {
        if (messageId !== acpMessageId) acpNewMessage = true;
        else acpSeparated = false;
      }
      if (messageId !== null) acpMessageId = messageId;
      if ((acpSeparated || acpNewMessage) && text !== "") {
        if (acpWords === "" || acpWords.endsWith("\n")) acpSeparated = acpNewMessage = false;
        else {
          // The break goes where cleaning can't take it: after any escape the held words left open, once it is over
          // (written inside it, it would be cleaned away with it). Still open, the break waits for the next chunk.
          const at = escapeEnd(text, heldEscape(acpWords));
          if (at !== null) {
            text = `${text.slice(0, at)} ${text.slice(at)}`;
            acpSeparated = acpNewMessage = false;
          }
        }
      }
      acpWords += text;
      if (acpWords.length <= ACP_WORDS_CAP) return [];
      // Flushed only at a line's end, so nothing the redaction reads (a key block's BEGIN, a `key=` and its value) is
      // ever split across two pieces; the partial last line waits for the rest of itself.
      const cut = acpWords.lastIndexOf("\n");
      if (cut >= 0) {
        const whole = acpWords.slice(0, cut + 1);
        acpWords = acpWords.slice(cut + 1);
        return whole.trim() === "" ? [] : say(at, whole);
      }
      if (acpWords.length <= ACP_LINE_HARD_CAP) return [];
      // One line with no end in sight: it is not shown — said once — and its rest is only read.
      acpSkipping = true;
      skipRead(acpWords);
      acpWords = "";
      return [{ k: "cut", at }];
    }
    // A tool call or a permission answer is where the agent's message ends: its words go first, whole. Any other
    // update (usage, a plan, a mode) is not: only the message's complete lines go before it, so a line in progress —
    // a `key=` and the value still to come — is never split by one.
    // Anything else comes after the message's complete lines; an unfinished line waits for its end, whatever arrives.
    const records: LiveRecord[] = flushLines(at);
    if (kind === "plan" && Array.isArray(update["entries"])) {
      const items = extractChecklistItems({ items: update["entries"] }, options.commands);
      return [...records, ...openStep(at, null, "plan", checklistTarget(items), items)];
    }
    if (kind === "tool_call" || kind === "tool_call_update" || kind === "permission") acpSeparated = true;
    if (kind === "permission") {
      // A request's title is free text (a command, a path anywhere): only the answer is shown.
      return [...records, ...openStep(at, null, "tool", update["granted"] === true ? "allowed once" : "refused")];
    }
    if (kind !== "tool_call" && kind !== "tool_call_update") return records;
    const call = providerId(update["toolCallId"]);
    if (call === null) return records;
    const status = update["status"];
    const ended = status === "completed" || status === "failed";
    const shown = open.get(call);
    const before = held.get(call);
    const webSearch = (shown?.webSearch === true || before?.webSearch === true || acpIsWebSearch(update)) ? (true as const) : undefined;
    const stepKind = webSearch ? "lookup" : (typeof update["kind"] === "string" ? ACP_KINDS[update["kind"]] ?? "tool" : shown?.kind ?? before?.kind ?? "tool");
    // Output is read (and so redacted, in order) whatever the call, but kept only for a call shown or held — bounded
    // by them — so an untracked or overflowing call leaves nothing behind.
    const output = stepKind === "command" ? acpOutput(update) : null;
    if (output !== null && (shown !== undefined || before !== undefined || kind === "tool_call")) outputs.set(call, output);
    const done = (step: { id: string; fetchHost?: string | null }): LiveRecord => {
      const out = outputs.get(call) ?? [];
      outputs.delete(call);
      const refusal = out.length === 0 && status === "failed" && step.fetchHost !== undefined && isEgressRefusalText(acpContentText(update))
        ? [egressFetchRefusalNote(step.fetchHost)]
        : out;
      return { k: "done", at, id: step.id, ok: status === "completed", ...(refusal.length > 0 ? { out: refusal } : {}) };
    };
    if (shown !== undefined) {
      if (!ended) return records;
      open.delete(call);
      return [...records, done(shown)];
    }
    if (before === undefined && kind === "tool_call_update") { outputs.delete(call); return records; }
    const named = acpTarget(stepKind, update, before?.target ?? null, webSearch === true);
    const target = named !== null && heldKeyOpen() ? HIDDEN_TARGET : named;
    const fetchHost = !webSearch && stepKind === "lookup" ? (target ?? before?.fetchHost ?? null) : undefined;
    const meta = { ...(webSearch ? { webSearch } : {}), ...(fetchHost !== undefined ? { fetchHost } : {}) };
    if (target === null && status !== "in_progress" && !ended) {
      if (before !== undefined || held.size < ACP_HELD_CAP) held.set(call, { kind: stepKind, target, ...meta });
      else { outputs.delete(call); records.push(...openStep(at, null, stepKind, null, undefined, meta)); }
      return records;
    }
    held.delete(call);
    const opened = openStep(at, call, stepKind, target, undefined, meta);
    // A step shown "once" (past the open-step cap) is never closed by id: nothing of it is kept.
    if (!open.has(call)) outputs.delete(call);
    if (!ended) return [...records, ...opened];
    // Shown and ended at once: a step and its result.
    const step = open.get(call);
    if (step === undefined) { outputs.delete(call); return [...records, ...opened]; }
    open.delete(call);
    return [...records, ...opened, done(step)];
  };
  const acpEnd = (at: string): LiveRecord[] => {
    const records = flushWords(at);
    for (const [, one] of held) records.push(...openStep(at, null, one.kind, one.target, undefined, { ...(one.webSearch ? { webSearch: true as const } : {}), ...(one.fetchHost !== undefined ? { fetchHost: one.fetchHost } : {}) }));
    held.clear();
    outputs.clear();
    acpSkipping = false;
    return records;
  };

  return {
    observe(event) {
      try {
        if (!topLevelEvent(event)) return [];
        const at = stamp();
        const acpUpdate = object(event["acp"]);
        if (acpUpdate !== null) return acp(acpUpdate, at);
        const type = event["type"];
        if (type === "system" || type === "assistant" || type === "user" || type === "result") return claude(event, at);
        if (typeof type === "string" && (type.startsWith("thread.") || type.startsWith("turn.") || type.startsWith("item."))) return codex(event, at);
        if (type === "tool_execution_start" || type === "tool_execution_end") return pi(event, at);
        if (type === "agent_end") return closeAll(at);
        return gemini(event, at) ?? [];
      } catch {
        return [];
      }
    },
    end() {
      try {
        const at = stamp();
        return [...acpEnd(at), ...closeAll(at)];
      } catch {
        return [];
      }
    },
  };
}

/** One record as its file line; an oversized one becomes `cut`. */
export function serializeLiveRecord(record: LiveRecord): string {
  const line = JSON.stringify(record);
  return Buffer.byteLength(line, "utf8") <= LIVE_RECORD_CAP ? line : JSON.stringify({ k: "cut", at: record.at });
}

/* ---------- reading back ---------- */

const KINDS = new Set<string>(LIVE_ACTIVITY_KINDS);
const STEP_ID = /^s[1-9][0-9]{0,8}$/;
const strings = (value: unknown, max: number): string[] | null =>
  Array.isArray(value) && value.length <= max && value.every(one => typeof one === "string") ? (value as string[]) : null;

/**
 * One file line back into a record, strictly: a known shape within its caps,
 * every string redacted and cleaned again. Anything else is null — skipped,
 * never shown raw.
 */
export function parseLiveRecord(line: string, keys: KeyState = { inKey: false }, commands = false): LiveRecord | null {
  if (line === "" || Buffer.byteLength(line, "utf8") > LIVE_RECORD_CAP) return null;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  const record = object(value);
  if (record === null) return null;
  const at = record["at"];
  if (typeof at !== "string" || at.length > 40 || (at !== "" && Number.isNaN(Date.parse(at)))) return null;
  switch (record["k"]) {
    case "start": case "cut": case "cap":
      return { k: record["k"], at };
    case "open":
      return record["detail"] === "base" || record["detail"] === "commands" ? { k: "open", at, detail: record["detail"] } : null;
    case "progress": {
      const t = strings(record["t"], 1);
      const line = t?.length === 1 && safeProgress(t[0]);
      return line ? { k: "progress", at, t: [line] } : null;
    }
    case "reviewer":
    case "say": {
      const t = strings(record["t"], SAY_LINES);
      if (t === null || t.length === 0) return null;
      return { k: record["k"], at, t: redactLiveLines(t, keys) };
    }
    case "step": {
      const id = record["id"], kind = record["kind"], target = record["target"];
      if (typeof id !== "string" || !STEP_ID.test(id) || typeof kind !== "string" || !KINDS.has(kind)) return null;
      if (target !== undefined && typeof target !== "string") return null;
      const webSearch = kind === "lookup" && record["webSearch"] === true;
      // A captured shell command belongs only to the opted-in local transcript. The board keeps the kind alone.
      const shown = target === undefined ? null : keyedTarget(kind === "command" ? liveLine(target, COMMAND_CAP + 4)
        : safeProgress(target, commands || webSearch, COMMAND_CAP + 4) || (kind === "plan" ? null : HIDDEN_TARGET), keys);
      const why = record["why"], item = record["item"];
      if (why !== undefined && (typeof why !== "string" || why.length > SHORT_CAP)) return null;
      if (item !== undefined && (typeof item !== "number" || !Number.isInteger(item) || item < 1 || item > CHECKLIST_CAP)) return null;
      const intent = typeof why === "string" ? safeProgress(keyedTarget(why, keys), commands) : "";
      let checklist: LiveChecklistItem[] | undefined;
      if (Array.isArray(record["checklist"])) {
        const items: LiveChecklistItem[] = [];
        for (const raw of record["checklist"]) {
          if (items.length >= CHECKLIST_CAP) break;
          const entry = object(raw);
          if (entry === null || typeof entry["text"] !== "string") continue;
          const cleaned = keyedTarget(entry["text"], keys);
          if (cleaned === null || cleaned === "") continue;
          items.push({ text: safeProgress(cleaned, commands) || "Plan item", status: normalizeChecklistStatus(entry["status"]) });
        }
        if (items.length > 0 || record["checklist"].length === 0) checklist = items;
      }
      return {
        k: "step",
        at,
        id,
        kind: kind as LiveActivityKind,
        ...(shown === null ? {} : { target: shown }),
        ...(webSearch ? { webSearch: true as const } : {}),
        ...(intent ? { why: intent } : {}),
        ...(typeof item === "number" ? { item } : {}),
        ...(record["once"] === true ? { once: true as const } : {}),
        ...(checklist ? { checklist } : {}),
      };
    }
    case "done": {
      const id = record["id"], ok = record["ok"];
      if (typeof id !== "string" || !STEP_ID.test(id) || !(ok === true || ok === false || ok === null)) return null;
      const out = record["out"] === undefined ? [] : strings(record["out"], OUT_LINES);
      if (out === null) return null;
      const shown = redactLiveLines(out, keys);
      return { k: "done", at, id, ok, ...(shown.length > 0 ? { out: shown } : {}) };
    }
    default:
      return null;
  }
}

/**
 * A file line's time and the bytes of text it carries, read without showing anything; null where parseLiveRecord would
 * give null. Only words and output count: a key block runs through nothing else (keyedTarget).
 */
export function liveLineText(line: string): { at: string; text: number } | null {
  if (line === "" || Buffer.byteLength(line, "utf8") > LIVE_RECORD_CAP) return null;
  let record: Record<string, unknown> | null;
  try { record = object(JSON.parse(line)); } catch { return null; }
  const at = record?.["at"];
  if (record === null || typeof at !== "string" || at.length > 40 || (at !== "" && Number.isNaN(Date.parse(at)))) return null;
  switch (record["k"]) {
    case "say": case "reviewer": case "done": {
      const ended = record["k"] === "done", { id, ok } = record;
      if (ended && (typeof id !== "string" || !STEP_ID.test(id) || !(ok === true || ok === false || ok === null))) return null;
      const lines = ended ? record["out"] === undefined ? [] : strings(record["out"], OUT_LINES) : strings(record["t"], SAY_LINES);
      if (lines === null || (!ended && lines.length === 0)) return null;
      return { at, text: lines.reduce((sum, one) => sum + Buffer.byteLength(one, "utf8"), 0) };
    }
    case "step": {
      const { id, kind, target, why, item } = record;
      const readable = typeof id === "string" && STEP_ID.test(id) && typeof kind === "string" && KINDS.has(kind) && (target === undefined || typeof target === "string")
        && (why === undefined || (typeof why === "string" && why.length <= SHORT_CAP))
        && (item === undefined || (typeof item === "number" && Number.isInteger(item) && item >= 1 && item <= CHECKLIST_CAP));
      return readable ? { at, text: 0 } : null;
    }
    default: return parseLiveRecord(line) === null ? null : { at, text: 0 };
  }
}

/** Complete file lines (a window's text) into records; bad lines are skipped. */
export function parseLiveRecords(text: string, keys: KeyState = { inKey: false }, commands = false): LiveRecord[] {
  const records: LiveRecord[] = [];
  for (const line of text.split("\n")) {
    const record = parseLiveRecord(line, keys, commands);
    if (record !== null) records.push(record);
  }
  return records;
}

/* ---------- the text projection ---------- */

const LIVE_CAP_WORDS = "[the live view stopped at its size cap — the run record continues]";
const LIVE_CUT_WORDS = "[a line was too long to show]";

const TARGET_WORDS: Readonly<Record<LiveActivityKind, string>> = {
  session: "the agent session started",
  message: "",
  edit: "→ editing",
  command: "→ running",
  read: "→ reading",
  search: "→ searching for",
  lookup: "→ looking up",
  plan: "→ organizing its plan",
  delegate: "→ delegating:",
  tool: "→ using a tool",
};
const LIVE_KIND_HEADLINES: Readonly<Record<LiveActivityKind, string>> = {
  session: "the agent session started",
  message: "",
  edit: "→ editing files",
  command: "→ running a command",
  read: "→ reading the code",
  search: "→ searching the code",
  lookup: "→ looking something up",
  plan: "→ organizing its plan",
  delegate: "→ delegating to a helper",
  tool: "→ using a tool",
};

/** A step's one line of words, with its target when it has one. */
function stepWords(step: { kind: LiveActivityKind; target?: string; webSearch?: true }): string {
  if (step.kind === "lookup" && step.webSearch === true) return `→ ${formatWebSearchLabel(step.target)}`;
  if (step.target === undefined || step.kind === "plan" || step.kind === "tool") return LIVE_KIND_HEADLINES[step.kind];
  return `${TARGET_WORDS[step.kind]} ${step.kind === "delegate" ? step.target : `\`${step.target}\``}`;
}

/** Records as the plain lines the run page and `toolroll peek` show. */
export function projectLiveText(records: readonly LiveRecord[]): string[] {
  const lines: string[] = [];
  for (const record of records) {
    switch (record.k) {
      case "open": break;
      case "start": lines.push("the agent session started"); break;
      case "progress": case "reviewer": case "say": lines.push(...(liveWords(record) ?? [])); break;
      case "step": lines.push(stepWords(record)); break;
      case "done":
        if (record.ok === false) {
          lines.push("  ✗ failed");
          const refusal = record.out?.find(line => line.startsWith("Blocked by this project's network settings"));
          if (refusal !== undefined) lines.push(`  ${refusal}`);
        }
        break;
      case "cut": lines.push(LIVE_CUT_WORDS); break;
      case "cap": lines.push(LIVE_CAP_WORDS); break;
    }
  }
  return lines;
}
