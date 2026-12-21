/**
 * A failed run the agent's own settings stopped (run failure reason "tool-denied", src/needs-you.ts). The stored reason
 * decides when the server sends it; older stored results carry only the sentence, so the whole canonical sentence is
 * matched, anchored: the generic one (needs-you.ts) and the named one softDenial says (provider.ts). Never a substring.
 */
const GENERIC = /^the agent's own settings blocked a tool it needed\.?$/i;
const NAMED = /^The agent's own settings blocked ("[^"\n]{1,200}"(, "[^"\n]{1,200}"){0,3}|a tool it needed), so the build failed before the work was done\. Allow that in the agent's settings, or give the task to an agent that can use it, then retry\.$/;
export function isToolDenied(failure: { reason?: string | null; line?: string | null } | null | undefined): boolean {
  if (failure == null) return false;
  if (failure.reason != null) return failure.reason === "tool-denied";
  const line = (failure.line ?? "").trim();
  return GENERIC.test(line) || NAMED.test(line);
}
