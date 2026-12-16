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

export function toolActivity(name: string): string {
  switch (name) {
    case "Read": return "Reading a file";
    case "Edit": case "Write": case "MultiEdit": return "Editing files";
    case "Search": case "Grep": case "Glob": return "Searching";
    case "Run": case "Bash": return "Running a command";
    case "TodoWrite": return "Updating the plan";
    default: return "Using a tool";
  }
}
