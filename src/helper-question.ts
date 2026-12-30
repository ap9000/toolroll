import { heldKey, scanForSecrets } from "./secret-shapes.js";
import type { Store, SubagentQuestionRow } from "./store.js";

export const HIDDEN_QUESTION = "This question may contain a secret. Its contents are hidden.";

// Encoding a newline can hide the boundary before a key. Inspect the decoded fields, including names.
export function hiddenText(...parts: unknown[]): boolean {
  while (parts.length) {
    const part = parts.pop();
    if (typeof part === "string") {
      if (part.includes(HIDDEN_QUESTION) || part.includes("[redacted:") || heldKey(part) !== null || scanForSecrets(part).length) return true;
    } else if (part !== null && typeof part === "object") {
      for (const [key, value] of Object.entries(part)) parts.push(key, value);
    }
  }
  return false;
}

/** One name or value of a call. Anything that could pass for another part of the line is quoted, hidden characters spelled out. */
function part(value: unknown, plain: RegExp): string {
  if (typeof value === "string" && plain.test(value) && !value.includes("  ")) return value;
  return JSON.stringify(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, one => Array.from({ length: one.length }, (_, i) => `\\u${one.charCodeAt(i).toString(16).padStart(4, "0")}`).join(""));
}
const PLAIN_NAME = /^[\p{L}\p{N}_.-]+$/u, PLAIN_VALUE = /^[\p{L}\p{N}](?:[\p{L}\p{N} .,;:!?/@%+_'’()#$&=-]*[\p{L}\p{N}.!?%)])?$/u;

/** A call in a few words: "shop → refund_order · order 1044 · amount 400". */
export function callWords(tool: string, action: string, input: Record<string, unknown>, cap: number | null = 300): string {
  if (hiddenText(tool, action, input)) return HIDDEN_QUESTION;
  const parts = Object.entries(input).map(([key, value]) => `${part(key, PLAIN_NAME)} ${part(value, PLAIN_VALUE)}`);
  const line = `${tool} → ${action}${parts.length === 0 ? "" : ` · ${parts.join(" · ")}`}`;
  // A key can also be split between a name and its value, where the quotes above would part it: scanned without them.
  const bare = Object.entries(input).map(([key, value]) => `${key} ${typeof value === "string" ? value : JSON.stringify(value)}`).join(" · ");
  if (hiddenText(line, bare)) return HIDDEN_QUESTION;
  if (cap === null || line.length <= cap) return line;
  const shown = `${line.slice(0, cap - 1)}…`;
  return hiddenText(shown) ? HIDDEN_QUESTION : shown;
}

export const SHORTER_INPUT = "The call is too long to approve. Send a shorter input.";

export function approvalWords(tool: string, action: string, input: Record<string, unknown>): string | null {
  const words = callWords(tool, action, input, null);
  return words.length <= 480 ? words : null;
}

// The retry count lives in the result, even when its explanation must stay hidden.
export const FAILED_TRY_SUFFIX = / \(Try (\d) of \d didn't work\.\)$/;

export function safeHelperResult(result: string | null): string | null {
  return result !== null && hiddenText(result) ? HIDDEN_QUESTION + (FAILED_TRY_SUFFIX.exec(result)?.[0] ?? "") : result;
}

export function safeEvent(said: string, detail: Record<string, unknown> | null = null) {
  return hiddenText(said, detail)
    ? { said: HIDDEN_QUESTION, detail: { reason: HIDDEN_QUESTION } }
    : { said, detail };
}

export function safeNotice(kind: string, subject: string, body: string) {
  return kind === "flow-card" && hiddenText(subject, body)
    ? { subject: "Question hidden", body: HIDDEN_QUESTION }
    : { subject, body };
}

export function safeWaiting(text: string | null): string | null {
  return text !== null && hiddenText(text) ? HIDDEN_QUESTION : text;
}

export function flaggedQuestion(q: Pick<SubagentQuestionRow, "question" | "options">): boolean {
  return hiddenText(q.question, q.options);
}

export function safeQuestion(q: Pick<SubagentQuestionRow, "question" | "options">) {
  return flaggedQuestion(q) ? { question: HIDDEN_QUESTION, options: [] } : { question: q.question, options: q.options };
}

// Missing originals must fail closed, while unrelated notifications keep their own handling.
export function noticeQuestion(store: Store, dedupeKey: string) {
  const match = /^flow-card:[1-9][0-9]{0,14}:teammate-q:([1-9][0-9]{0,14}):/.exec(dedupeKey);
  if (!match) return undefined;
  const question = store.subagentQuestion(Number(match[1]));
  return question && !flaggedQuestion(question) ? question : null;
}
