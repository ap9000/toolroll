/**
 * Plan milestones from the build's live log. An agent used to overwrite a second file with every milestone's state each
 * time one changed; now it appends one line per change, and Toolroll puts the whole picture together here.
 *
 *   {"status":"milestone","id":"<the plan's exact id>","state":"current","note":"…"}
 *
 * The result is the same snapshot that file held, and the same parser judges it (plan.ts parseProgressSnapshot). A line
 * naming a milestone the plan doesn't have, or taking one back out of completed, is skipped by itself.
 */
import { readMailbox } from "./evidence.js";
import { safeProgress } from "./live-records.js";
import { MILESTONE_STATES, PROGRESS_LIMITS, isMilestoneRegression, type MilestoneState } from "./plan.js";

const LOG_CAP = 256 * 1024;
const LINE_CAP = 4 * 1024;

/** The snapshot the log's milestone lines add up to, as the progress file's bytes; null when it has none. */
export function milestoneSnapshot(path: string, revisionHash: string, knownIds: readonly string[]): Buffer | null {
  // Past the cap, the lines before it still count, as they do for the live view.
  const text = readMailbox(path, LOG_CAP).raw?.toString("utf8");
  if (text === undefined) return null;
  const states = new Map<string, { state: MilestoneState; note: string | null }>();
  // Only whole lines: the last one may still be on its way.
  for (const line of text.slice(0, text.lastIndexOf("\n") + 1).split("\n")) {
    if (!line.includes('"milestone"') || Buffer.byteLength(line, "utf8") > LINE_CAP) continue;
    let one: Record<string, unknown>;
    try { one = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    if (one === null || typeof one !== "object" || one["status"] !== "milestone") continue;
    const id = one["id"], state = one["state"] as MilestoneState, note = one["note"];
    if (typeof id !== "string" || !knownIds.includes(id) || !MILESTONE_STATES.includes(state)) continue;
    if (isMilestoneRegression(states.get(id)?.state, state)) continue;
    // One at a time: starting another puts the last one back to waiting. It is never taken to be finished.
    if (state === "current") for (const [other, held] of states) if (other !== id && held.state === "current") states.set(other, { ...held, state: "pending" });
    states.set(id, { state, note: safeProgress(note, false, PROGRESS_LIMITS.note) || null });
  }
  if (states.size === 0) return null;
  const milestones = knownIds.map(id => {
    const held = states.get(id);
    return { id, state: held?.state ?? "pending", ...(held?.note == null ? {} : { note: held.note }) };
  });
  return Buffer.from(JSON.stringify({ revisionHash, milestones }));
}
