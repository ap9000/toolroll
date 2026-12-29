export const LARGE_CHANGE = "The change exceeds the review limit. Split it into smaller tasks and submit them separately.";
export const CUT_DIFF = "The saved diff was cut at capture. Connect the project’s remote or submit a smaller change.";
export const LARGE_BRIEF = "The review instructions are too long. Shorten the task description or split the work into smaller tasks.";

export function reviewValue(value: string | null | undefined): string | null {
  const text = value?.trim();
  return !text || /^(?:none|null|undefined)$/i.test(text) ? null : text;
}

export function reviewSizeProblem(reason: string | null | undefined): string | null {
  const text = reviewValue(reason);
  if (!text) return null;
  if (/^the saved diff was cut at capture/i.test(text)) return CUT_DIFF;
  if (text === "reviewer-brief-too-large" || /^the review brief (?:leaves too little room|exceeded)/i.test(text)) return LARGE_BRIEF;
  if (text === "reviewer-too-large" || /^(?:candidate diff exceeds .*review limit|(?:sent back as (?:none|null|undefined) )?too large to review)/i.test(text)) return LARGE_CHANGE;
  if (text.startsWith(LARGE_CHANGE) || text.startsWith(LARGE_BRIEF)) return text;
  return null;
}

export function notReviewedWords(reason: string | null | undefined): string {
  const detail = reviewSizeProblem(reason) ?? reviewValue(reason);
  if (!detail) return "Not reviewed. Open the result and check the changes.";
  if (/^Final review blocked:/i.test(detail)) return detail;
  return `Not reviewed: ${detail}${/[.!?]$/.test(detail) ? "" : "."}`;
}
