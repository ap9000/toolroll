/**
 * How a run ended, asked one way.
 *
 * "Interrupted" is stored in two spellings. Every ending written today is the outcome `failed` with the reason
 * `interrupted`. Rows written between schema 25 and 114 carry the outcome `interrupted` itself (a held session cut
 * down mid-flight) and still read. A check that knows only one spelling treats the same event two ways, so every check
 * asks here.
 */
export function wasInterrupted(run: { outcome: string | null; reason?: string | null }): boolean {
  return run.outcome === "interrupted" || (run.outcome === "failed" && run.reason === "interrupted");
}

/** Ended from outside, with nothing said about its work: lost by Toolroll, or its plan ran out. Its draft is kept for the next attempt. */
export function cutOff(run: { outcome: unknown; reason?: unknown }): boolean {
  return endedInterrupted(run) || (run.outcome === "failed" && run.reason === "usage-exhausted");
}

/** Ended before its work could be handed in, though nothing went wrong with the work: the agent stopped without a result,
 * its sign-in expired, or something on this computer stopped it. Its changes stay in the checkout, and the next attempt continues from them. */
export function leftItsWork(run: { outcome: unknown; reason?: unknown }): boolean {
  return run.outcome === "failed" && (run.reason === "no-handoff" || run.reason === "environment-blocked" || run.reason === "auth-expired");
}

/**
 * The spelling written today, and only it. The roads that hand an interrupted attempt's draft to the next attempt
 * (salvage in the checkout, the recovery grant, the check a run never reached) ask this one: they were built for the
 * runs that write it, and reading the old spelling there would widen what they recover.
 */
export function endedInterrupted(run: { outcome: unknown; reason?: unknown }): boolean {
  return run.outcome === "failed" && run.reason === "interrupted";
}
