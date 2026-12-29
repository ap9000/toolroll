import { type Answer, asAnswer, parseAgentJson } from "./structured-json.js";
/**
 * The decision payload, validated (§7).
 *
 * The convention agents drift from in prose is a schema here, and the schema
 * is fail-closed: a payload missing anything a person would need on a phone
 * screen at 7am is not a decision, it is a malformed one — and the caller's
 * next move is bounded repair, not a guess at what the agent meant.
 *
 * Everything in the payload is written by an agent, which means everything in
 * it is untrusted twice over: it will be rendered into a web page, printed
 * into terminals, and — after the operator answers — quoted back into another
 * agent's brief. The caps and the control-character rejection here are the
 * first line of that defence; the escaping at each sink is the second. The
 * caps also keep one screen one screen: an option list that needs scrolling
 * has already failed the milestone sentence.
 */

import type { ContractIssue } from "./contracts/contract.js";
import { readDecisionPayload, type DecisionPayload } from "./contracts/decision.js";
import { HANDOFF_RESULT_CONCLUSION_MAX_CHARS, HANDOFF_RESULT_MAX_TOKENS, type HandoffChange, type HandoffFindingReply, type HandoffVerification } from "./contracts/handoff.js";
import { sanitizeHarnessProblems, type HarnessProblem } from "./contracts/harness-problem.js";
import { TEXT_LIMITS } from "./text-limits.js";

/** A decision as read: the payload's fields, its text trimmed, and the optional ones present or null. */
export type ParsedDecision = Omit<DecisionPayload, "assignee" | "deadline"> & {
  assignee: string | null;
  /** Normalized to toISOString(), like every timestamp in the store. */
  deadline: string | null;
};

export type Problem = { reason: string; message: string };

export type ParseResult =
  | { ok: true; decision: ParsedDecision }
  | { ok: false; problems: Problem[] };

/** One screen's worth, enforced rather than hoped for. The payload's fields are bounded by its schema (src/contracts/decision.ts, from TEXT_LIMITS). */
export const LIMITS = {
  /** Bytes, before parsing. Applied by the reader too; this is the backstop. */
  payload: 64 * 1024,
  /** UTF-16 code units (TEXT_LIMITS.note: revise feedback, steering and decision notes); the byte backstop lives in validateNote. */
  note: TEXT_LIMITS.note,
} as const;

/** Bytes an operator's note may occupy — the UTF-8 backstop under LIMITS.note. */
export const NOTE_BYTE_CAP = TEXT_LIMITS.noteBytes;

/** Why a question closed without an answer (v119), in plain words. */
export function closedQuestionReason(reason: "scope-changed" | "cancelled"): string {
  return reason === "scope-changed" ? "The scope changed, so planning started again." : "The task was cancelled.";
}

/** The same, said once on one line wherever its answer would show. */
export function closedQuestionWords(reason: "scope-changed" | "cancelled"): string {
  return `Closed without an answer. ${closedQuestionReason(reason)}`;
}

/**
 * Unicode that reorders or breaks lines invisibly: bidi controls and the
 * line/paragraph separators. A note carrying these can spoof what a
 * reviewer SEES agreeing to — rejected outright, never stripped
 * (Codex free-text review, prescribed caps).
 */
const FORBIDDEN_INVISIBLES = /[\u2028\u2029\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;

/**
 * The one validator every note passes — before a draft persists AND inside
 * the answer CAS, which stays the final gate. Trims, then refuses empty,
 * oversized (units or bytes), control-carrying, or invisibly-reordering
 * text. Ordinary Unicode with internal newlines and tabs passes untouched.
 */
export function validateNote(raw: string): { ok: true; note: string } | { ok: false; problem: string } {
  const note = raw.trim();
  if (note === "") return { ok: false, problem: "an empty note says nothing" };
  if (note.length > LIMITS.note) return { ok: false, problem: `a note is at most ${LIMITS.note} characters` };
  if (Buffer.byteLength(note, "utf8") > NOTE_BYTE_CAP) {
    return { ok: false, problem: `a note is at most ${NOTE_BYTE_CAP} bytes` };
  }
  if (hasForbiddenControls(note) || FORBIDDEN_INVISIBLES.test(note)) {
    return { ok: false, problem: "control and direction-override characters do not travel" };
  }
  return { ok: true, note };
}

/**
 * Multi-line prose may contain newlines and tabs; nothing anywhere in a
 * decision may contain the rest of C0/C1 — those are how text stops being
 * text and starts being terminal escape sequences.
 */
const FORBIDDEN_MULTILINE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/;
const FORBIDDEN_SINGLE_LINE = /[\u0000-\u001F\u007F-\u009F]/;

/** Whether text carries controls that could become escapes at a sink. Newlines and tabs pass. */
export function hasForbiddenControls(text: string): boolean {
  return FORBIDDEN_MULTILINE.test(text);
}

/**
 * Controls OR direction-override invisibles — the full disguise kit. For
 * text that becomes standing authority or a task identity (setup commands,
 * imported issue titles): a title reading "fix docs" while spelled
 * backwards is not a title, it is a costume.
 */
export function hasDisguisedText(text: string): boolean {
  return FORBIDDEN_MULTILINE.test(text) || FORBIDDEN_INVISIBLES.test(text);
}

/**
 * A parked decision, read against its contract (src/contracts/decision.ts): fail closed, every problem at once, each
 * naming its path (`options[1].reversible: required`) under the reason code the repair turn, incidents and tests have
 * always used (`missing-reversible`). A decision written without `version` reads as it always did.
 */
export function parseDecision(said: string | Answer): ParseResult {
  const { text: raw } = asAnswer(said);
  if (Buffer.byteLength(raw, "utf8") > LIMITS.payload) {
    return refuse("too-large", `payload: over ${LIMITS.payload} bytes — one screen does not need that`);
  }

  let parsed: unknown;
  try {
    parsed = parseAgentJson(said);
  } catch (error) {
    return refuse("not-json", `the payload is not JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return refuse("not-an-object", "payload: must be one JSON object");
  }

  const read = readDecisionPayload(parsed);
  const contract = read.ok ? [] : read.issues.map(decisionProblemOf);
  const body = parsed as Record<string, unknown>;
  const problems = [...contract, ...decisionRuleProblems(body, contract)];
  if (!read.ok || problems.length > 0) return { ok: false, problems };

  const payload = read.value;
  return {
    ok: true,
    decision: {
      urgency: payload.urgency,
      recap: payload.recap.trim(),
      question: payload.question.trim(),
      options: payload.options.map(option => ({ id: option.id, label: option.label.trim(), consequence: option.consequence.trim(), reversible: option.reversible })),
      recommendation: recommendedId(payload.recommendation),
      assignee: payload.assignee === undefined || payload.assignee === null ? null : payload.assignee.trim(),
      // Normalized so the store's lexicographic-comparison invariant holds.
      deadline: payload.deadline === undefined || payload.deadline === null ? null : new Date(Date.parse(payload.deadline)).toISOString(),
    },
  };
}

/** The reason code a contract issue has always had: `missing-recap`, `too-few-options`, `bad-option-id`. */
function decisionReasonOf(issue: ContractIssue): string {
  const at = issue.path;
  const text = (field: string) => (issue.kind === "too-long" ? `${field}-too-long` : `missing-${field}`);
  switch (at) {
    case "urgency": return "bad-urgency";
    case "options": return issue.kind === "too-few" ? "too-few-options" : issue.kind === "too-many" ? "too-many-options" : "no-options";
    case "recommendation": return issue.kind === "too-long" ? "bad-recommendation" : "missing-recommendation";
    case "deadline": return "bad-deadline";
  }
  const option = /^options\[(\d+)\](?:\.(\w+))?$/.exec(at);
  if (option !== null) {
    const [, index, field] = option;
    if (field === undefined) return "bad-option";
    if (field === "id") return "bad-option-id";
    if (field === "reversible") return "missing-reversible";
    return text(`option-${index}-${field}`);
  }
  return text(at);
}

const decisionProblemOf = (issue: ContractIssue): Problem => ({ reason: decisionReasonOf(issue), message: issue.line });

/** True when `problems` name `field` or anything under it. */
const touched = (problems: readonly Problem[], field: string) =>
  problems.some(problem => problem.message.startsWith(`${field}:`) || problem.message.startsWith(`${field}[`) || problem.message.startsWith(`${field}.`));

/**
 * The rules JSON Schema cannot state, in plain code with named errors: text not blank once trimmed and free of control
 * characters (a label or assignee on one line), unique option ids, a recommendation naming one of them, and a deadline
 * that is a timestamp. Fields the contract already refused are skipped, so every problem is reported once and all at
 * once.
 */
function decisionRuleProblems(body: Record<string, unknown>, contract: readonly Problem[]): Problem[] {
  const problems: Problem[] = [];
  const text = (value: unknown, path: string, slug: string, oneLine: boolean) => {
    if (typeof value !== "string" || touched(contract, path)) return;
    if (value.trim() === "") problems.push({ reason: `missing-${slug}`, message: `${path}: must not be blank` });
    else if ((oneLine ? FORBIDDEN_SINGLE_LINE : FORBIDDEN_MULTILINE).test(value)) {
      problems.push({ reason: `${slug}-control-characters`, message: `${path}: ${oneLine ? "must be one line with no control characters" : "contains control characters — text only"}` });
    }
  };
  text(body["recap"], "recap", "recap", false);
  text(body["question"], "question", "question", false);
  const options = Array.isArray(body["options"]) ? (body["options"] as unknown[]) : [];
  const seen = new Set<string>();
  options.forEach((entry, index) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return;
    const option = entry as Record<string, unknown>;
    const id = option["id"];
    if (typeof id === "string" && !touched(contract, `options[${index}].id`)) {
      if (seen.has(id)) problems.push({ reason: "duplicate-option-id", message: `options[${index}].id: "${id}" appears twice` });
      seen.add(id);
    }
    text(option["label"], `options[${index}].label`, `option-${index}-label`, true);
    text(option["consequence"], `options[${index}].consequence`, `option-${index}-consequence`, false);
  });
  const recommendation = body["recommendation"];
  if (typeof recommendation === "string" && !touched(contract, "recommendation") && !touched(contract, "options") && !options.some(option => typeof option === "object" && option !== null && (option as Record<string, unknown>)["id"] === recommendedId(recommendation))) {
    problems.push({ reason: "bad-recommendation", message: `recommendation: "${truncate(recommendation, 60)}" does not match any option id` });
  }
  if (body["assignee"] !== null) text(body["assignee"], "assignee", "assignee", true);
  const deadline = body["deadline"];
  if (typeof deadline === "string" && !touched(contract, "deadline") && Number.isNaN(Date.parse(deadline))) {
    problems.push({ reason: "bad-deadline", message: `deadline: must be an ISO 8601 timestamp (got ${describe(deadline)})` });
  }
  return problems;
}

/** The option id a recommendation names: a bare id, or the id before the first ":" in "<id>: why". */
function recommendedId(recommendation: string): string {
  const colon = recommendation.indexOf(":");
  return (colon === -1 ? recommendation : recommendation.slice(0, colon)).trim();
}

function refuse(reason: string, message: string): ParseResult {
  return { ok: false, problems: [{ reason, message }] };
}

function describe(value: unknown): string {
  if (value === undefined) return "nothing";
  if (typeof value === "string") return `"${truncate(value, 40)}"`;
  return typeof value;
}

function truncate(text: string, at: number): string {
  return text.length <= at ? text : `${text.slice(0, at)}…`;
}

/**
 * The terminal handoff: how every non-parking attempt says how it ended.
 *
 * gnhf's lesson, typed: "the agent seemed to finish" is not an outcome. A
 * clean tree is a success only when the agent SAID no-change; changes are
 * committed only when it said completed; and a missing, malformed, or
 * contradictory handoff is a protocol failure that earns a strike rather
 * than a guess that earns a commit.
 */
export type ParsedHandoff = {
  status: "completed" | "no-change" | "failed";
  /** Typed HandoffResult outcome: "succeeded" for completed/no-change, "failed" for failed. */
  outcome: "succeeded" | "failed";
  conclusion: string;
  /** Compact, display-formatted lists (derived from typedChanges/typedVerification or legacy strings). */
  changes: string[];
  verification: string[];
  followUps: string[];
  /** Typed HandoffResult structured changes and verification entries (never fabricated from prose). */
  typedChanges: HandoffChange[];
  typedVerification: HandoffVerification[];
  /** Paths or artifact ids in the shared store, never inlined contents. */
  artifacts: string[];
  /** Structured replies to open findings for the review loop; untrusted for the gate, never closes a finding. */
  findingReplies: HandoffFindingReply[];
  replyNotes: string[];
  omitted: string[];
  /** Optional harness-level problems reported by the agent (rm-157); advisory only, never blocks or fails a run. */
  harnessProblems: HarnessProblem[];
  /** The agent said `blocked`: one of those problems stopped the work, so another try would meet it too. Reads as failed. */
  blocked: boolean;
  /** The agent's own account of its judgement calls (one-workspace S5): what it decided, what it assumed, what it left
   * undone and the risks it sees. Optional: an agent that reports none (and every handoff before these existed) has
   * empty lists, which a page says as "didn't report", never as "none". Display text, never a check. */
  decisions: string[];
  assumptions: string[];
  notDone: string[];
  risks: string[];
  /** Root-cause-first audit: one-line root cause and audited sibling callers/projections/surfaces (agent declaration, never verification). */
  rootCause: string | null;
  checkedSurfaces: string[];
  /** The builder's own self-check notes (builder-self-check.ts): agent-reported display text, never a check. */
  selfCheck?: HandoffSelfCheck;
};

/** One test the builder says it ran in its self-check, and how it says it went. */
type SelfCheckTest = { command: string; result: "passed" | "failed" | "not-run" };
export type HandoffSelfCheck = { tests: SelfCheckTest[]; notes: string[] };
/** At most this many self-check tests, each command one line. */
export const SELF_CHECK_TEST_CAP = 8;

export const HANDOFF_VERSION = 2;
export const HANDOFF_CONCLUSION_MAX_TOKENS = HANDOFF_RESULT_MAX_TOKENS;
export const HANDOFF_CONCLUSION_CAP = HANDOFF_RESULT_CONCLUSION_MAX_CHARS;
/** The handoff's whole-file and list caps, exported so the brief states
 * exactly what the parser holds it to (raw authority repair). */
export const HANDOFF_PAYLOAD_CAP = 16 * 1024;
export const HANDOFF_LIST_CAP = 8;
export const HANDOFF_ITEM_CAP = 240;
/** The agent's report lists (decisions, assumptions, notDone, risks): fewer items than the other lists, each one line. */
export const HANDOFF_REPORT_CAP = 5;
export const HANDOFF_REPORT_FIELDS = ["decisions", "assumptions", "notDone", "risks"] as const;

/** Conservative token estimate (~4 chars/token) used to enforce the 2,000-token HandoffResult conclusion limit. */
export function estimateHandoffTokens(text: string): number {
  const clean = text.trim();
  return clean === "" ? 0 : Math.ceil(clean.length / 4);
}

/** Whether a string is a safe relative path or artifact ref (no traversal, leading slash/dash, controls, or pasted content). */
export function isSafeHandoffPath(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.length > 300) return false;
  if (trimmed.startsWith("/") || trimmed.startsWith("-") || trimmed.includes("\\")) return false;
  if (FORBIDDEN_SINGLE_LINE.test(raw) || FORBIDDEN_INVISIBLES.test(raw)) return false;
  if (trimmed.split("/").some(seg => seg === "" || seg === ".." || seg === ".")) return false;
  return true;
}

const SHA_HEX = /^[0-9a-f]{7,64}$/i;

/** Agent prose is display material, not authority. Once the structural
 * outcome is valid, excess verbosity is compacted deterministically rather
 * than throwing away completed code and paying for a whole new attempt. */
function compactHandoffText(value: string, cap: number): string {
  const clean = value.replace(/\s+/g, " ").trim();
  if (clean.length <= cap) return clean;
  const room = Math.max(1, cap - 1);
  const candidate = clean.slice(0, room);
  const sentence = Math.max(candidate.lastIndexOf(". "), candidate.lastIndexOf("! "), candidate.lastIndexOf("? "));
  const word = candidate.lastIndexOf(" ");
  const cut = sentence >= Math.floor(room * 0.55) ? sentence + 1 : word >= Math.floor(room * 0.55) ? word : room;
  return `${candidate.slice(0, cut).trimEnd()}…`;
}

type Omissions = Set<string>;

function absent(value: unknown): boolean {
  return value == null || (typeof value === "string" && value.trim() === "") ||
    (typeof value === "object" && Object.keys(value).length === 0);
}

function plainLine(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" && !hasDisguisedText(value)
    ? compactHandoffText(value, HANDOFF_ITEM_CAP) : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function optionalList<T>(
  value: unknown, field: string, cap: number, omitted: Omissions, read: (item: unknown) => T | null,
): T[] {
  const out: T[] = [];
  if (absent(value)) return out;
  if (!Array.isArray(value)) {
    omitted.add(field);
    return out;
  }
  for (const item of value) {
    if (out.length === cap) break;
    const parsed = read(item);
    if (parsed === null) omitted.add(field);
    else out.push(parsed);
  }
  return out;
}

function changeOf(item: unknown): HandoffChange | null {
  const rec = record(item);
  const path = rec?.["path"];
  const summary = plainLine(rec?.["summary"]);
  return typeof path === "string" && isSafeHandoffPath(path) && summary !== null ? { path: path.trim(), summary } : null;
}

function verificationOf(item: unknown): HandoffVerification | null {
  const rec = record(item);
  const command = plainLine(rec?.["command"]);
  const status = rec?.["status"];
  const logRef = rec?.["logRef"];
  if (command === null || (status !== "passed" && status !== "failed")) return null;
  if (logRef != null && (typeof logRef !== "string" || (logRef.trim() !== "" && !isSafeHandoffPath(logRef)))) return null;
  return { command, status, logRef: logRef?.trim() ?? "" };
}

function artifactPaths(value: unknown, omitted: Omissions): string[] {
  const paths = new Set<string>();
  if (Array.isArray(value)) {
    for (const path of value) {
      if (typeof path !== "string" || !isSafeHandoffPath(path)) omitted.add("artifacts");
      else paths.add(path.trim());
      if (paths.size === 32) break;
    }
  } else if (!absent(value)) omitted.add("artifacts");
  return [...paths];
}

// The display list can fill up with prose while the typed result still has room for structured entries.
function handoffDetails<T>(
  value: unknown, field: string, cap: number, omitted: Omissions, read: (item: unknown) => T | null, show: (item: T) => string,
): { display: string[]; typed: T[] } {
  const typed: T[] = [];
  const display: string[] = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string") {
        const line = plainLine(item);
        if (line === null) omitted.add(field);
        else if (display.length < HANDOFF_LIST_CAP) display.push(line);
        continue;
      }
      if (typed.length === cap) break;
      const entry = read(item);
      if (entry === null) {
        omitted.add(field);
        continue;
      }
      typed.push(entry);
      if (display.length < HANDOFF_LIST_CAP) display.push(compactHandoffText(show(entry), HANDOFF_ITEM_CAP));
    }
  } else if (!absent(value)) omitted.add(field);
  return { display, typed };
}

const FINDING_NUMBER_KEYS = ["findingId", "id", "finding"];
const REPLY_KEYS = new Set([...FINDING_NUMBER_KEYS, "reply", "sha", "reason", "file"]);
const REPLY_CAP = 64;

function findingNumber(rec: Record<string, unknown>): number | null {
  let number: number | null = null;
  for (const key of FINDING_NUMBER_KEYS) {
    const raw = rec[key];
    if (raw === undefined) continue;
    const id = typeof raw === "string" && /^#?[0-9]+$/.test(raw.trim()) && !hasDisguisedText(raw)
      ? Number(raw.trim().replace(/^#/, "")) : raw;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 || (number !== null && number !== id)) return null;
    number = id;
  }
  return number;
}

function optionalText(value: unknown): unknown {
  return value === null || (typeof value === "string" && !hasDisguisedText(value) && value.trim() === "") ? undefined : value;
}

function findingReplyOf(item: unknown): HandoffFindingReply | null {
  const rec = record(item);
  if (rec === null || Object.keys(rec).some(key => !REPLY_KEYS.has(key))) return null;
  const findingId = findingNumber(rec);
  const reply = rec["reply"];
  const sha = optionalText(rec["sha"]);
  const reason = optionalText(rec["reason"]);
  const file = optionalText(rec["file"]);
  if (findingId === null || (reply !== "fixed" && reply !== "disagree" && reply !== "question")) return null;
  if (sha !== undefined && (typeof sha !== "string" || hasDisguisedText(sha) || !SHA_HEX.test(sha.trim()))) return null;
  if (reason !== undefined && (typeof reason !== "string" || hasDisguisedText(reason))) return null;
  if (file !== undefined && (typeof file !== "string" || !isSafeHandoffPath(file))) return null;
  return {
    findingId,
    reply,
    ...(sha === undefined ? {} : { sha: sha.trim() }),
    ...(reason === undefined ? {} : { reason: compactHandoffText(reason, 500) }),
    ...(file === undefined ? {} : { file: file.trim() }),
  };
}

function parseHandoffFindingReplies(value: unknown, omitted: Omissions) {
  const words: string[] = [];
  const replies = new Map<number, HandoffFindingReply | null>();
  if (Array.isArray(value) && value.length > REPLY_CAP) {
    omitted.add("finding replies");
    return { words, replies: [] };
  }
  const entries = optionalList(typeof value === "string" && !absent(value) ? [value] : value, "finding replies", REPLY_CAP, omitted,
    item => typeof item === "string" ? plainLine(item) : findingReplyOf(item));
  for (const entry of entries) {
    if (typeof entry === "string") {
      words.push(entry);
      continue;
    }
    // Neither file order nor a second name for the same number can decide between conflicting answers.
    const previous = replies.get(entry.findingId);
    if (previous === undefined) replies.set(entry.findingId, entry);
    else if (JSON.stringify(previous) !== JSON.stringify(entry)) {
      replies.set(entry.findingId, null);
      omitted.add("finding replies");
    }
  }
  return { words, replies: [...replies.values()].filter(one => one !== null) };
}

/** An ending with no handoff (a question, a stop) can still have replies. */
export function findingRepliesIn(said: string | Answer): HandoffFindingReply[] {
  try {
    const body = record(parseAgentJson(said));
    return parseHandoffFindingReplies(body?.["findingReplies"], new Set()).replies;
  } catch {
    return [];
  }
}

export function handoffReportList(value: unknown, field = "report", omitted: Omissions = new Set()): string[] {
  return optionalList(value, field, HANDOFF_REPORT_CAP, omitted, plainLine);
}

export type HandoffRunNotes = Pick<ParsedHandoff, "replyNotes" | "omitted">;

type ReportField = (typeof HANDOFF_REPORT_FIELDS)[number];

export function handoffReportOf(
  handoff: Pick<ParsedHandoff, ReportField> & HandoffRunNotes,
): Partial<Record<ReportField, string[]>> & { runNotes?: HandoffRunNotes } {
  const { replyNotes, omitted } = handoff;
  return {
    ...Object.fromEntries(HANDOFF_REPORT_FIELDS.filter(field => handoff[field].length > 0).map(field => [field, [...handoff[field]]])),
    ...(replyNotes.length || omitted.length ? { runNotes: { replyNotes, omitted } } : {}),
  };
}

/** The root-cause audit fields a handoff artifact or typed HandoffResult keeps: present only when reported. */
export function handoffRootCauseOf(
  handoff: Pick<ParsedHandoff, "rootCause" | "checkedSurfaces">,
): { rootCause?: string; checkedSurfaces?: string[] } {
  return {
    ...(handoff.rootCause === null ? {} : { rootCause: handoff.rootCause }),
    ...(handoff.checkedSurfaces.length === 0 ? {} : { checkedSurfaces: [...handoff.checkedSurfaces] }),
  };
}

export function missingAuditFields(audit: { rootCause: string | null; checkedSurfaces: readonly string[] } | null): string[] {
  const missing: string[] = [];
  if (!audit?.rootCause?.trim()) missing.push("rootCause");
  if (!audit?.checkedSurfaces.some(surface => surface.trim() !== "")) missing.push("checkedSurfaces");
  return missing;
}

type ParseHandoffOptions = {
  requireRootCause?: boolean;
};

/**
 * The handoff's optional `selfCheck` block: at most 8 tests (a one-line command and passed, failed or not-run) and at
 * most 5 one-line notes, compacted like the report lists. A malformed entry is dropped, never the handoff; a block
 * with nothing valid left is no block.
 */
function handoffSelfCheckOf(value: unknown, omitted: Omissions): HandoffSelfCheck | undefined {
  if (absent(value)) return undefined;
  const body = record(value);
  const tests = optionalList<SelfCheckTest>(body?.["tests"], "self-check", SELF_CHECK_TEST_CAP, omitted, item => {
    const test = record(item);
    const command = plainLine(test?.["command"]);
    const result = test?.["result"];
    if (command === null || (result !== "passed" && result !== "failed" && result !== "not-run")) return null;
    return { command, result };
  });
  const notes = optionalList(body?.["notes"], "self-check", HANDOFF_REPORT_CAP, omitted, plainLine);
  if (tests.length === 0 && notes.length === 0) {
    if (body === null || (body["tests"] === undefined && body["notes"] === undefined)) omitted.add("self-check");
    return undefined;
  }
  return { tests, notes };
}

function example(status: ParsedHandoff["status"] | "blocked", requireRootCause: boolean, problems: Problem[] = []): string {
  const failed = status === "failed" || status === "blocked";
  const conclusion = failed ? "The compiler is missing." : status === "no-change" ? "Already fixed." : "Fixed the label.";
  return JSON.stringify({
    version: HANDOFF_VERSION, status, conclusion,
    ...(problems.some(one => one.reason.startsWith("outcome-")) ? { outcome: failed ? "failed" : "succeeded" } : {}),
    ...(requireRootCause && !failed ? { rootCause: "The label used a stale name.", checkedSurfaces: ["Preview"] } : {}),
  });
}

function handoffExtras(
  body: Record<string, unknown>,
  blocked: boolean,
  conclusion: string,
) {
  const omitted: Omissions = new Set();
  const outcome = body["outcome"];
  if (!absent(outcome) && typeof outcome !== "string" && typeof outcome !== "boolean") omitted.add("outcome");
  const changes = handoffDetails(body["changes"], "changes", 64, omitted, changeOf, one => `${one.path}: ${one.summary}`);
  const verification = handoffDetails(body["verification"], "verification", 32, omitted, verificationOf,
    one => `${one.command}: ${one.status}${one.logRef ? ` (${one.logRef})` : ""}`);
  const artifacts = artifactPaths(body["artifacts"], omitted);
  const { replies, words } = parseHandoffFindingReplies(body["findingReplies"], omitted);
  const rootCause = plainLine(body["rootCause"]);
  const checkedSurfaces = optionalList(body["checkedSurfaces"], "checked surfaces", HANDOFF_LIST_CAP, omitted, plainLine);
  if (rootCause === null && !absent(body["rootCause"])) omitted.add("root cause");

  const reported = body["harnessProblems"];
  if (!absent(reported) && !Array.isArray(reported)) omitted.add("setup problems");
  let harnessProblems = sanitizeHarnessProblems(reported, () => omitted.add("setup problems"));
  if (blocked && harnessProblems.length === 0) harnessProblems = sanitizeHarnessProblems([{ kind: "other", summary: conclusion }]);
  const selfCheck = handoffSelfCheckOf(body["selfCheck"], omitted);
  const decisions = handoffReportList(body["decisions"], "decisions", omitted);
  const assumptions = handoffReportList(body["assumptions"], "assumptions", omitted);
  const notDone = handoffReportList(body["notDone"], "unfinished work", omitted);
  const risks = handoffReportList(body["risks"], "risks", omitted);

  const followUps = optionalList(body["followUps"], "follow-ups", HANDOFF_LIST_CAP, omitted, plainLine);
  return {
    changes: changes.display, typedChanges: changes.typed,
    verification: verification.display, typedVerification: verification.typed,
    artifacts, findingReplies: replies, followUps, harnessProblems,
    replyNotes: words.slice(0, HANDOFF_LIST_CAP), omitted: [...omitted],
    decisions, assumptions, notDone, risks, rootCause, checkedSurfaces,
    ...(selfCheck === undefined ? {} : { selfCheck }),
  };
}

function contradicts(outcome: ParsedHandoff["outcome"], value: unknown): boolean {
  if (typeof value === "boolean") return value !== (outcome === "succeeded");
  if (typeof value !== "string") return false;
  const word = value.trimStart();
  return outcome === "succeeded"
    ? /^(?:fail|failed|failure|blocked|error)(?![\p{L}\p{M}\p{N}])/iu.test(word)
    : /^(?:succeeded|success|completed|no-change)(?![\p{L}\p{M}\p{N}])/iu.test(word);
}

export function parseHandoff(
  said: string | Answer,
  options?: ParseHandoffOptions,
): { ok: true; handoff: ParsedHandoff } | { ok: false; problems: Problem[] } {
  const raw = typeof said === "string" ? said : said.text;
  const requireRootCause = options?.requireRootCause === true;
  if (Buffer.byteLength(raw, "utf8") > HANDOFF_PAYLOAD_CAP) return { ok: false, problems: [{
    reason: "too-large", message: `The handoff is over ${HANDOFF_PAYLOAD_CAP} bytes. Write one smaller JSON object, for example ${example("completed", requireRootCause)}`,
  }] };
  let body: Record<string, unknown> | null;
  try {
    body = record(parseAgentJson(said));
  } catch {
    return { ok: false, problems: [{
      reason: "not-json", message: `Write one valid JSON object without secrets, for example ${example("completed", requireRootCause)}`,
    }] };
  }
  if (body === null) {
    return { ok: false, problems: [{ reason: "not-an-object", message: `Write one JSON object, for example ${example("completed", requireRootCause)}` }] };
  }

  const problems: Problem[] = [];
  if (body["version"] !== 1 && body["version"] !== HANDOFF_VERSION) {
    problems.push({ reason: "bad-version", message: `version must be 1 or ${HANDOFF_VERSION}` });
  }
  const blocked = body["status"] === "blocked";
  const status = blocked ? "failed" : body["status"];
  const validStatus = status === "completed" || status === "no-change" || status === "failed";
  if (!validStatus) {
    problems.push({
      reason: "bad-status",
      message: 'status must be "completed", "no-change", "failed", "blocked", "needs-decision" or "plan-revision"',
    });
  }

  const outcome: ParsedHandoff["outcome"] = status === "failed" ? "failed" : "succeeded";
  const rawOutcome = body["outcome"];
  if (typeof rawOutcome === "string" && /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u.test(rawOutcome)) {
    problems.push({ reason: "outcome-control-characters", message: "Omit outcome or write it without hidden or control characters" });
  } else if (validStatus && contradicts(outcome, rawOutcome)) {
    problems.push({
      reason: "outcome-mismatch",
      message: `status and outcome must agree. For "${blocked ? "blocked" : status}", omit outcome or use "${outcome}"`,
    });
  }

  const rawConclusion = body["conclusion"];
  const conclusion = typeof rawConclusion === "string" ? rawConclusion.replace(/\s+/g, " ").trim() : "";
  if (typeof rawConclusion !== "string" || conclusion === "") {
    problems.push({ reason: "missing-conclusion", message: "conclusion must be non-empty text" });
  } else if (hasDisguisedText(rawConclusion)) {
    problems.push({ reason: "conclusion-control-characters", message: "conclusion must be plain text without control or direction characters" });
  } else if (estimateHandoffTokens(conclusion) > HANDOFF_CONCLUSION_MAX_TOKENS) {
    problems.push({
      reason: "conclusion-too-long",
      message: `conclusion must fit in ${HANDOFF_CONCLUSION_MAX_TOKENS} tokens (${HANDOFF_CONCLUSION_CAP} characters)`,
    });
  }
  const extras = handoffExtras(body, blocked, conclusion);
  if (requireRootCause && (status === "completed" || status === "no-change")) {
    const missing = missingAuditFields(extras);
    if (missing.length > 0) problems.push({
      reason: "missing-root-cause",
      message: `Missing ${missing.join(" and ")}. Give the root cause in one line and list at least one surface you checked`,
    });
  }
  if (!validStatus || problems.length > 0) {
    const sampleStatus = blocked ? "blocked" : validStatus ? status : "completed";
    const last = problems[problems.length - 1]!;
    last.message += `. For example, ${example(sampleStatus, requireRootCause, problems)}`;
    return { ok: false, problems };
  }
  return { ok: true, handoff: { status, outcome, blocked, conclusion, ...extras } };
}

/**
 * The compact error a repair turn is resumed with: every problem by name,
 * then the one instruction. Written for an agent that already holds the
 * context — it needs the list of what failed, not the theory of why.
 */
/**
 * Every unattended agent runs headless (run 2085): its turn ending IS the
 * process exiting, so a command left in the background, a wakeup or a loop
 * never gets a second turn — the attempt just ends without its handoff.
 */
export const HEADLESS_RULE: readonly string[] = [
  "- You run headless: run every command in the foreground and wait for it,",
  "  however long it takes. Never background a command to wait on it, and",
  "  never schedule a wakeup, cron job, monitor or loop. Your turn ending",
  "  ends the run, so write the handoff before you stop.",
];

export function repairPrompt(problems: readonly Problem[], mailbox: string): string {
  return [
    `Your parked decision in ${mailbox} failed validation:`,
    ...problems.map(problem => `- ${problem.message} (${problem.reason})`),
    "",
    `Rewrite ${mailbox} only — change no other file, run no commands, and do not`,
    "reconsider the decision itself. Re-emit the same judgement call as valid",
    "JSON: { urgency: \"blocking\", recap, question, options: [{ id, label,",
    "consequence, reversible }], recommendation } — at least two options, every",
    "option's reversible stated explicitly, recommendation naming an option id.",
    ...HEADLESS_RULE,
  ].join("\n");
}
