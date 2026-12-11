import type { Store } from "./store.js";
import type { HandoffSelfCheckRecord } from "./contracts/handoff.js";
import { selfCheckLine } from "./self-check-words.js";

export interface BuildDebriefInput {
  readonly taskId: string;
  readonly title: string;
  readonly runId: number;
  readonly conclusion: string;
  readonly verification?: readonly string[];
  readonly notDone?: readonly string[];
  readonly risks?: readonly string[];
  /** The builder's self-check on current main (builder-self-check.ts), in the same words the result page uses. */
  readonly selfCheck?: HandoffSelfCheckRecord;
}

function cleanLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function trimSentence(text: string, max: number): string {
  const cleaned = cleanLine(text);
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, max - 1).trimEnd()}…`;
}

/**
 * Formats a concise, plain-English Lead debrief for a finished build.
 * Highlights what worked, explains any snags hit in everyday words, and names concrete next steps.
 */
export function formatBuildDebrief(input: BuildDebriefInput): string {
  const title = cleanLine(input.title) || "This task";
  const conclusion = trimSentence(input.conclusion, 260);
  const snags = (input.notDone ?? [])
    .map(one => trimSentence(one, 180))
    .filter(one => one.length > 0)
    .slice(0, 3);
  const verification = (input.verification ?? [])
    .map(one => trimSentence(one, 160))
    .find(one => one.length > 0);

  const checked = selfCheckLine(input.selfCheck);
  const lines: string[] = [];
  if (snags.length === 0) {
    lines.push(`${title} finished — ${conclusion || "the build is ready for your review."}`);
    if (checked !== null) lines.push(`Self-check: ${checked}`);
    if (verification && !conclusion.toLowerCase().includes("passed")) {
      lines.push(verification);
    }
    lines.push("Next steps: open Diff to look over the changes, press a to accept, or tell me what to tweak.");
    return lines.join("\n\n");
  }

  lines.push(`${title} finished its first pass, and hit ${snags.length === 1 ? "a snag" : `${snags.length} snags`} we should sort out together.`);
  if (conclusion) {
    lines.push(`What landed: ${conclusion}`);
  } else if (verification) {
    lines.push(`What landed: ${verification}`);
  }
  if (checked !== null) lines.push(`Self-check: ${checked}`);
  lines.push(
    `What got blocked:\n${snags.map((snag, idx) => `${idx + 1}. ${snag}`).join("\n")}`,
  );
  lines.push(
    "Next steps: open Diff to check the code changes, open Terminal if you want to preview or run checks yourself, or reply here with how you want to handle the blockers (for example, adding a missing API key or skipping screenshots) and I'll send it back for a follow-up pass.",
  );
  return lines.join("\n\n");
}

/**
 * Posts a single human-readable build debrief into any open task-scoped Lead thread for `taskId`.
 * Never creates new threads or throws; deduplicates per runId.
 */
export function postBuildDebriefToTaskLead(store: Store, input: BuildDebriefInput, now: Date): boolean {
  try {
    const threads = store.handle
      .prepare("SELECT id FROM lead_thread WHERE scope_kind = 'task' AND scope_key = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1")
      .all(input.taskId) as Array<{ id: number }>;
    const thread = threads[0];
    if (!thread) return false;

    const tag = `debrief:run:${input.runId}`;
    const existing = store.handle
      .prepare("SELECT id FROM lead_message WHERE thread = ? AND activity = ? LIMIT 1")
      .get(thread.id, tag);
    if (existing !== undefined) return false;

    const text = formatBuildDebrief(input);
    store.appendLeadMessage({ thread: thread.id, turn: null, role: "assistant", text, activity: tag }, now);
    return true;
  } catch {
    return false;
  }
}
