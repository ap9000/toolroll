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
const SELF_CHECK_RESULTS = new Set(["passed", "failed", "not-run"]);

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
  if (/[\u0000-\u001f\u007f-\u009f]/.test(trimmed) || FORBIDDEN_INVISIBLES.test(trimmed)) return false;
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

function handoffList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((one): one is string => typeof one === "string" && one.trim() !== "" && !FORBIDDEN_MULTILINE.test(one))
    .slice(0, HANDOFF_LIST_CAP)
    .map(one => compactHandoffText(one, HANDOFF_ITEM_CAP));
}

function parseHandoffChanges(value: unknown): { display: string[]; typed: HandoffChange[] } {
  if (!Array.isArray(value)) return { display: [], typed: [] };
  const display: string[] = [];
  const typed: HandoffChange[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      if (item.trim() !== "" && !FORBIDDEN_MULTILINE.test(item) && display.length < HANDOFF_LIST_CAP) {
        display.push(compactHandoffText(item, HANDOFF_ITEM_CAP));
      }
      continue;
    }
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const path = typeof rec["path"] === "string" ? rec["path"].trim() : "";
    const summary = typeof rec["summary"] === "string" ? rec["summary"] : "";
    if (!isSafeHandoffPath(path) || summary.trim() === "" || hasDisguisedText(summary)) continue;
    const cleanSummary = compactHandoffText(summary, HANDOFF_ITEM_CAP);
    if (typed.length < 64) typed.push({ path, summary: cleanSummary });
    if (display.length < HANDOFF_LIST_CAP) display.push(compactHandoffText(`${path}: ${cleanSummary}`, HANDOFF_ITEM_CAP));
  }
  return { display, typed };
}

function parseHandoffVerification(value: unknown): { display: string[]; typed: HandoffVerification[] } {
  if (!Array.isArray(value)) return { display: [], typed: [] };
  const display: string[] = [];
  const typed: HandoffVerification[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      if (item.trim() !== "" && !FORBIDDEN_MULTILINE.test(item) && display.length < HANDOFF_LIST_CAP) {
        display.push(compactHandoffText(item, HANDOFF_ITEM_CAP));
      }
      continue;
    }
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const command = typeof rec["command"] === "string" ? rec["command"] : "";
    const status = rec["status"];
    const logRef = typeof rec["logRef"] === "string" ? rec["logRef"].trim() : "";
    if (command.trim() === "" || hasDisguisedText(command) || (status !== "passed" && status !== "failed")) continue;
    if (logRef !== "" && !isSafeHandoffPath(logRef)) continue;
    const cleanCommand = compactHandoffText(command, HANDOFF_ITEM_CAP);
    if (typed.length < 32) typed.push({ command: cleanCommand, status, logRef });
    if (display.length < HANDOFF_LIST_CAP) {
      display.push(compactHandoffText(`${cleanCommand}: ${status}${logRef ? ` (${logRef})` : ""}`, HANDOFF_ITEM_CAP));
    }
  }
  return { display, typed };
}

function parseHandoffArtifacts(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!isSafeHandoffPath(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= 32) break;
  }
  return out;
}

/** What a result file answers to findings, read by itself: an ending with no handoff (a question, a stop) still has them. */
export function findingRepliesIn(said: string | Answer): HandoffFindingReply[] {
  try {
    const body = parseAgentJson(said);
    return typeof body !== "object" || body === null ? [] : parseHandoffFindingReplies((body as Record<string, unknown>)["findingReplies"], []);
  } catch {
    return [];
  }
}

function parseHandoffFindingReplies(value: unknown, problems: Problem[]): HandoffFindingReply[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    problems.push({ reason: "bad-finding-replies", message: "findingReplies must be an array" });
    return [];
  }
  if (value.length > 64) {
    problems.push({ reason: "bad-finding-replies", message: "findingReplies may contain at most 64 items" });
    return [];
  }
  const out: HandoffFindingReply[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const entry = value[i];
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      problems.push({ reason: "bad-finding-replies", message: `findingReplies[${i}] must be an object` });
      continue;
    }
    const rec = entry as Record<string, unknown>;
    const allowed = new Set(["findingId", "reply", "sha", "reason", "file"]);
    const unknownKey = Object.keys(rec).find(k => !allowed.has(k));
    if (unknownKey !== undefined) {
      problems.push({ reason: "bad-finding-replies", message: `findingReplies[${i}] has unknown key "${unknownKey}"` });
      continue;
    }
    const findingId = rec["findingId"];
    const reply = rec["reply"];
    if (typeof findingId !== "number" || !Number.isSafeInteger(findingId) || findingId < 1) {
      problems.push({ reason: "bad-finding-replies", message: `findingReplies[${i}].findingId must be a positive integer` });
      continue;
    }
    if (reply !== "fixed" && reply !== "disagree" && reply !== "question") {
      problems.push({ reason: "bad-finding-replies", message: `findingReplies[${i}].reply must be "fixed", "disagree", or "question"` });
      continue;
    }
    const sha = rec["sha"];
    if (sha !== undefined && (typeof sha !== "string" || !SHA_HEX.test(sha.trim()))) {
      problems.push({ reason: "bad-finding-replies", message: `findingReplies[${i}].sha must be a git commit SHA` });
      continue;
    }
    const reason = rec["reason"];
    if (reason !== undefined && (typeof reason !== "string" || reason.trim() === "" || hasDisguisedText(reason))) {
      problems.push({ reason: "bad-finding-replies", message: `findingReplies[${i}].reason must be plain non-empty text` });
      continue;
    }
    const file = rec["file"];
    if (file !== undefined && (typeof file !== "string" || !isSafeHandoffPath(file))) {
      problems.push({ reason: "bad-finding-replies", message: `findingReplies[${i}].file must be a relative repository path` });
      continue;
    }
    out.push({
      findingId,
      reply,
      ...(sha === undefined ? {} : { sha: sha.trim() }),
      ...(reason === undefined ? {} : { reason: compactHandoffText(reason, 500) }),
      ...(file === undefined ? {} : { file: file.trim() }),
    });
  }
  return out;
}

/** One of the agent's report lists: shown to a person at the moment they decide, so an item with controls or
 * direction-override invisibles is dropped (it could read as something it isn't), and the list is capped. Anything
 * that isn't a list of strings is no list: the agent didn't report it. */
export function handoffReportList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((one): one is string => typeof one === "string" && one.trim() !== "" && !hasDisguisedText(one))
    .slice(0, HANDOFF_REPORT_CAP)
    .map(one => compactHandoffText(one, HANDOFF_ITEM_CAP));
}

/** The report lists a handoff artifact keeps: each one the agent reported, absent when it reported none. */
export function handoffReportOf(handoff: Pick<ParsedHandoff, (typeof HANDOFF_REPORT_FIELDS)[number]>): Partial<Record<(typeof HANDOFF_REPORT_FIELDS)[number], string[]>> {
  return Object.fromEntries(HANDOFF_REPORT_FIELDS.filter(field => handoff[field].length > 0).map(field => [field, [...handoff[field]]]));
}

/** One-line root cause from a handoff: dropped when empty or disguised with controls / direction overrides. */
function handoffRootCause(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value.trim() === "" || hasDisguisedText(value)) return null;
  return compactHandoffText(value, HANDOFF_ITEM_CAP);
}

/** Audited sibling callers, projections, or surfaces: one line each, capped, never disguised. */
function handoffSurfaces(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((one): one is string => typeof one === "string" && one.trim() !== "" && !hasDisguisedText(one))
    .slice(0, HANDOFF_LIST_CAP)
    .map(one => compactHandoffText(one, HANDOFF_ITEM_CAP));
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

type ParseHandoffOptions = {
  /** Require non-empty rootCause and at least one checkedSurfaces entry when status is "completed" or "no-change". */
  requireRootCause?: boolean;
};

/**
 * The handoff's optional `selfCheck` block: at most 8 tests (a one-line command and passed, failed or not-run) and at
 * most 5 one-line notes, compacted like the report lists. A malformed entry is dropped, never the handoff; a block
 * with nothing valid left is no block.
 */
function handoffSelfCheckOf(value: unknown): HandoffSelfCheck | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const body = value as Record<string, unknown>;
  const tests = (Array.isArray(body["tests"]) ? body["tests"] : [])
    .filter((one): one is { command: string; result: SelfCheckTest["result"] } => {
      if (typeof one !== "object" || one === null) return false;
      const { command, result } = one as Record<string, unknown>;
      return typeof command === "string" && command.trim() !== "" && !hasDisguisedText(command) && typeof result === "string" && SELF_CHECK_RESULTS.has(result);
    })
    .slice(0, SELF_CHECK_TEST_CAP)
    .map(one => ({ command: compactHandoffText(one.command, HANDOFF_ITEM_CAP), result: one.result }));
  const notes = handoffReportList(body["notes"]);
  return tests.length === 0 && notes.length === 0 ? undefined : { tests, notes };
}

export function parseHandoff(
  said: string | Answer,
  options?: ParseHandoffOptions,
): { ok: true; handoff: ParsedHandoff } | { ok: false; problems: Problem[] } {
  const { text: raw } = asAnswer(said);
  if (Buffer.byteLength(raw, "utf8") > HANDOFF_PAYLOAD_CAP) {
    return { ok: false, problems: [{ reason: "too-large", message: `the handoff is over ${HANDOFF_PAYLOAD_CAP} bytes` }] };
  }
  let parsed: unknown;
  try {
    parsed = parseAgentJson(said);
  } catch (error) {
    return {
      ok: false,
      problems: [{ reason: "not-json", message: `the handoff is not JSON: ${error instanceof Error ? error.message : String(error)}` }],
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, problems: [{ reason: "not-an-object", message: "the handoff must be one JSON object" }] };
  }
  const body = parsed as Record<string, unknown>;
  const problems: Problem[] = [];

  if (body["version"] !== 1 && body["version"] !== HANDOFF_VERSION) {
    problems.push({
      reason: "bad-version",
      message: `version must be 1 or ${HANDOFF_VERSION} (got ${describe(body["version"])})`,
    });
  }
  const blocked = body["status"] === "blocked";
  const status = blocked ? "failed" : body["status"];
  let harnessProblems = sanitizeHarnessProblems(body["harnessProblems"]);
  if (status !== "completed" && status !== "no-change" && status !== "failed") {
    problems.push({
      reason: "bad-status",
      message: `status must be "completed", "no-change", "failed", "blocked", "needs-decision" or "plan-revision" (got ${describe(status)})`,
    });
  }
  const rawOutcome = body["outcome"];
  if (rawOutcome !== undefined) {
    if (rawOutcome !== "succeeded" && rawOutcome !== "failed") {
      problems.push({
        reason: "bad-outcome",
        message: `outcome must be "succeeded" or "failed" (got ${describe(rawOutcome)})`,
      });
    } else if (status === "failed" && rawOutcome !== "failed") {
      problems.push({ reason: "outcome-mismatch", message: 'status "failed" disagrees with outcome "succeeded"' });
    } else if ((status === "completed" || status === "no-change") && rawOutcome !== "succeeded") {
      problems.push({ reason: "outcome-mismatch", message: `status "${status}" disagrees with outcome "failed"` });
    }
  }
  const rawConclusion = body["conclusion"];
  let conclusion: string | null = null;
  if (typeof rawConclusion !== "string" || rawConclusion.trim() === "") {
    problems.push({ reason: "missing-conclusion", message: "conclusion is required" });
  } else if (FORBIDDEN_MULTILINE.test(rawConclusion)) {
    problems.push({ reason: "conclusion-control-characters", message: "conclusion contains control characters — text only" });
  } else {
    const clean = rawConclusion.replace(/\s+/g, " ").trim();
    if (estimateHandoffTokens(clean) > HANDOFF_CONCLUSION_MAX_TOKENS) {
      problems.push({
        reason: "conclusion-too-long",
        message: `conclusion exceeds ${HANDOFF_CONCLUSION_MAX_TOKENS.toLocaleString("en-US")} tokens (${HANDOFF_CONCLUSION_CAP} characters)`,
      });
    } else {
      conclusion = clean;
    }
  }

  // Blocked without a usable problem beside it: its conclusion says what stopped it, and a person has to see that.
  if (blocked && harnessProblems.length === 0 && conclusion !== null) harnessProblems = sanitizeHarnessProblems([{ kind: "other", summary: conclusion }]);

  const findingReplies = parseHandoffFindingReplies(body["findingReplies"], problems);
  const rootCause = handoffRootCause(body["rootCause"]);
  const checkedSurfaces = handoffSurfaces(body["checkedSurfaces"]);
  if (options?.requireRootCause === true && (status === "completed" || status === "no-change") && (rootCause === null || checkedSurfaces.length === 0)) {
    const missing = [
      ...(rootCause === null ? ['non-empty "rootCause"'] : []),
      ...(checkedSurfaces.length === 0 ? ['at least one "checkedSurfaces" entry'] : []),
    ];
    problems.push({
      reason: "missing-root-cause",
      message: `a completed or no-change handoff requires ${missing.join(" and ")}`,
    });
  }
  if (problems.length > 0) return { ok: false, problems };

  const parsedChanges = parseHandoffChanges(body["changes"]);
  const parsedVerification = parseHandoffVerification(body["verification"]);
  const selfCheck = handoffSelfCheckOf(body["selfCheck"]);
  const resolvedStatus = status as ParsedHandoff["status"];
  return {
    ok: true,
    handoff: {
      status: resolvedStatus,
      outcome: resolvedStatus === "failed" ? "failed" : "succeeded",
      conclusion: conclusion as string,
      changes: parsedChanges.display,
      verification: parsedVerification.display,
      followUps: handoffList(body["followUps"]),
      typedChanges: parsedChanges.typed,
      typedVerification: parsedVerification.typed,
      artifacts: parseHandoffArtifacts(body["artifacts"]),
      findingReplies,
      harnessProblems,
      blocked,
      decisions: handoffReportList(body["decisions"]),
      assumptions: handoffReportList(body["assumptions"]),
      notDone: handoffReportList(body["notDone"]),
      risks: handoffReportList(body["risks"]),
      rootCause,
      checkedSurfaces,
      ...(selfCheck === undefined ? {} : { selfCheck }),
    },
  };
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
