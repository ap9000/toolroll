/**
 * A failed run the agent's own settings stopped (run failure reason "tool-denied", src/needs-you.ts). The server's failure
 * carries no reason code yet, so this reads `reason` when it arrives and otherwise the fixed words the server says it in.
 */
export function isToolDenied(failure: { reason?: string | null; line?: string | null } | null | undefined): boolean {
  if (failure == null) return false;
  return failure.reason === "tool-denied" || /settings blocked a tool/i.test(failure.line ?? "");
}
