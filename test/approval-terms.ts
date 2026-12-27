/** The approval summary's key for a task as it reads now (approval-summary.ts): what a scripted `task approve` names
 * with `--terms`, as a person would copy it from `task approve <id>`. Opens its own read of the database. */
import { openStore, type Store } from "../src/store.js";
import { approvalSummaryFor } from "../src/approval-summary.js";

export function termsArgs(databaseFile: string, taskId: string): string[] {
  const store = openStore(databaseFile);
  try { return ["--terms", approvalSummaryFor(store, taskId, new Date())?.key ?? "none"]; } finally { store.close(); }
}

// Pin what a person sees independently of the card renderer.
export const computerAccess = "The agent can use this computer and the network. It can’t access Toolroll’s own data.";
export const accessLine = process.platform === "win32" ? "Network: the agent's provider" : `Access: ${computerAccess}`;
export const usualSettingsLine = process.platform === "win32"
  ? "Your usual project settings: checks Default · writes only its checkout, its caches and its temp folder · reads your home folder, as in Anthropic's sandbox runtime; never Toolroll's own folders; other tasks' work read, never written · time limit stops after 1000 turns or 20 min without progress · fixes on the same model, up to 4 turns and 5 min · effort medium · fixes: low · project checks sandboxed"
  : "Your usual project settings: checks Default · time limit stops after 1000 turns or 20 min without progress · fixes on the same model, up to 4 turns and 5 min · effort medium · fixes: low";

// The sizer's model name appears only in the summary, outside the task's own words.
export function privateSummary(store: Store, taskId: string, now: Date): void {
  const result = store.applySizing(taskId, { size: "medium", risky: false, source: "classifier", reason: "one change", by: "Local model ~/.ssh" }, { followPlanning: false }, now);
  if (!result.ok) throw new Error(result.reason);
}
