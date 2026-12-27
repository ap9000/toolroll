import { hasDisguisedText } from "./decision.js";
function shellQuote(words: readonly string[]): string {
  return words.map(word => /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`).join(" ");
}
import { liveQuickCommand } from "./check-levels.js";
import { suggestQuickChecks, type QuickSuggestion } from "./quick-checks.js";
import type { Admitted } from "./project-admission.js";
import type { Store } from "./store.js";

export async function addedQuickChecks(store: Store, project: Admitted): Promise<QuickSuggestion[]> {
  return project.added && !liveQuickCommand(store, project.repo) ? suggestQuickChecks(project.repo) : [];
}

// A copyable preview, never --yes. Reuse verify set for both a suggestion and a person's edits.
export function quickCheckLines(repo: string, choices: QuickSuggestion[], write: (line: string) => void): void {
  if (!choices.length || hasDisguisedText(repo) || /[\r\n\t]/.test(repo)) return;
  write("Quick check · copy or edit a line to review it, or skip for now.");
  for (const [index, { command, best }] of choices.entries()) {
    if (best) write("Best choice");
    else if (index === 1) write("Other options");
    write("  " + shellQuote(["toolroll", "verify", "set", "--repo", repo, "--quick", command]));
  }
  write("Review the project scripts before approving.");
}
