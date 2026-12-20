import { cleanLiveText, HIDDEN_TARGET, liveSecretHit } from "../live-records.js";

/** A plan is a full replacement, including a reset. Never turn an unfinished checkbox into a current step. */
export type DirectStep = { state: "pending" | "in_progress" | "completed"; title: string };
export type DirectProgress = { at: string; plan: DirectStep[]; activity: string };

const DCS_APC_SEQUENCES = /(?:\x1b[PX^_]|\u0090|\u0098|\u009e|\u009f)[^\x1b\u009c]*(?:\x1b\\|\u009c)?/g;
const LINE_SEPARATORS = /[\r\n\u2028\u2029]+/g;
const clipSafe = (text: string, max: number): string => text.slice(0, max).replace(/[\uD800-\uDBFF]$/, "").trimEnd();

/** Sanitizes an untrusted background task description to a single safe display line. */
export function sanitizeBackgroundDescription(raw: string, maxLen = 100): string {
  if (typeof raw !== "string" || raw.trim() === "") return "";
  const stripped = raw.replace(DCS_APC_SEQUENCES, "").replace(LINE_SEPARATORS, " ");
  const cleaned = cleanLiveText(stripped).replace(LINE_SEPARATORS, " ").replace(/\s+/g, " ").trim();
  if (cleaned === "") return "";
  if (liveSecretHit(raw) || liveSecretHit(cleaned)) return HIDDEN_TARGET;
  return clipSafe(cleaned, maxLen);
}

/** Single-line progress activity while Claude waits for background work to report back. */
export function backgroundWorkActivity(descriptions: readonly string[]): string {
  const clean = descriptions.map(d => sanitizeBackgroundDescription(d, 100)).filter(Boolean);
  if (clean.length === 0) return "Waiting for background work";
  const summary = clean.length === 1
    ? clean[0]!
    : clean.length === 2
      ? `${clean[0]!}, ${clean[1]!}`
      : `${clean[0]!}, ${clean[1]!} (+${clean.length - 2} more)`;
  return clipSafe(`Waiting for background work: ${summary}`, 140);
}

/** Single-line sanitized summary of ended background tasks for the next turn's prompt notice. */
export function endedBackgroundSummary(tasks: readonly { id: string; description: string }[]): string {
  const labels = tasks
    .map(t => sanitizeBackgroundDescription(t.description || t.id, 80).replace(/[\[\]]/g, "").trim())
    .filter(Boolean);
  if (labels.length === 0) return "pending background task";
  const shown = labels.slice(0, 8);
  const rest = labels.length - shown.length;
  return clipSafe(rest > 0 ? `${shown.join(", ")} (+${rest} more)` : shown.join(", "), 280);
}

// The agent's own words for a step, like its replies: whoever shows them filters them (companion/direct-chat.ts live).
export function directPlan(raw: unknown, checkboxes = false): DirectStep[] {
  if (!Array.isArray(raw) || raw.length > 32) return [];
  const plan: DirectStep[] = [];
  for (const step of raw) {
    if (!step || typeof step !== "object") return [];
    const state: unknown = checkboxes ? (step.completed === true ? "completed" : step.completed === false ? "pending" : null) : step.status;
    const text: unknown = checkboxes ? step.text : step.content;
    if ((state !== "pending" && state !== "in_progress" && state !== "completed") || typeof text !== "string" || !text.trim()) return [];
    plan.push({ state, title: text.replace(/\s+/g, " ").trim().slice(0, 1000) });
  }
  return plan;
}

/** Canonical Direct Chat tool label for every agent's own web search. */
export const WEB_SEARCH_TOOL_LABEL = "Web search";

/** Plain-English live/saved summary for a Direct Chat web search step. */
export function webSearchSummary(query?: string | null): string {
  const clean = typeof query === "string" ? query.replace(/\s+/g, " ").trim().slice(0, 100) : "";
  return clean === "" ? "Searched the web" : `Searched the web for ${clean}`;
}

export function toolActivity(name: string, detail?: string): string {
  switch (name) {
    case "Read": return "Reading a file";
    case "Edit": case "Write": case "MultiEdit": return "Editing files";
    case "Search": case "Grep": case "Glob": return "Searching";
    case WEB_SEARCH_TOOL_LABEL:
    case "WebSearch": case "web_search": case "google_web_search": case "search_web": {
      const clean = typeof detail === "string" ? detail.replace(/\s+/g, " ").trim() : "";
      return /^Searched the web\b/.test(clean) ? clean.slice(0, 140) : webSearchSummary(clean);
    }
    case "WebFetch": case "Fetch": case "web_fetch": return "Looking up a page";
    case "Run": case "Bash": return "Running a command";
    case "TodoWrite": return "Updating the plan";
    default: return "Using a tool";
  }
}
