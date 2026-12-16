/** A plan is a full replacement, including a reset. Never turn an unfinished checkbox into a current step. */
export type DirectStep = { state: "pending" | "in_progress" | "completed"; title: string | null };
export type DirectProgress = { at: string; plan: DirectStep[]; activity: string };

// Raw tool names, parameters and free-form plans are private. Only ordinary task words may label a step.
// Anything else keeps its position and state, with an ordinal on the phone.
const words = new Set(("a an and any at for from in into of on or the to up with " +
  "add adjust answer apply build change check clean compare count create diagnose document edit explain find fix get inspect investigate list make " +
  "prepare read remove review run save search test update validate verify write " +
  "cause changes code data difference differences export exports file files fix footer format issue message numbers output plan project " +
  "refund refunds regression result results rounding row rows sales source summary tests total totals unit work your").split(" "));

export function directPlan(raw: unknown, checkboxes = false): DirectStep[] {
  if (!Array.isArray(raw) || raw.length > 32) return [];
  const plan: DirectStep[] = [];
  for (const step of raw) {
    if (!step || typeof step !== "object") return [];
    const state: unknown = checkboxes ? (step.completed === true ? "completed" : step.completed === false ? "pending" : null) : step.status;
    const text: unknown = checkboxes ? step.text : step.content;
    if ((state !== "pending" && state !== "in_progress" && state !== "completed") || typeof text !== "string" || !text.trim()) return [];
    const title = text.length <= 80 && text.toLowerCase().split(" ").every(word => words.has(word)) ? text : null;
    plan.push({ state, title });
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
