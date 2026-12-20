/** A plan is a full replacement, including a reset. Never turn an unfinished checkbox into a current step. */
export type DirectStep = { state: "pending" | "in_progress" | "completed"; title: string };
export type DirectProgress = { at: string; plan: DirectStep[]; activity: string };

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
