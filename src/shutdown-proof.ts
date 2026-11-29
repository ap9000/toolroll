/**
 * Self-healing, item 6: how a stuck worker ends, and when `up`'s watchdog may restart one. Both decisions keep one rule:
 * nothing a worker started is left running. A worker ends only after every build process it started has closed (the
 * exit proof, exec.ts liveProviderCount); and a worker that is still waiting for that proof is never restarted from
 * outside, because a restart would leave exactly those processes behind.
 */

/**
 * Stop this worker's builds, then end it once every one of them has closed: polled, with no deadline, because ending
 * earlier would leave a build running. Says once (and again when the count changes) how many it still waits for.
 * Resolves "exited" after `exit` was called, or "no-exit" when this worker has no process of its own to end (it shares
 * `up`'s), once the proof holds.
 */
export async function endAfterExitProof(args: {
  hardStop: () => void;
  liveBuilds: () => number;
  say: (line: string) => void;
  exit: ((code: number) => void) | undefined;
  code: number;
  /** Told right before `exit`, with the builds proved stopped. */
  before?: () => void;
  pollMs?: number;
}): Promise<"exited" | "no-exit"> {
  args.hardStop();
  let said = -1;
  for (;;) {
    const left = args.liveBuilds();
    if (left === 0) break;
    if (left !== said) args.say(`still stopping: waiting for ${left === 1 ? "1 build" : `${left} builds`} to confirm ${left === 1 ? "it" : "they"} stopped; this worker won't end while ${left === 1 ? "it runs" : "they run"}`);
    said = left;
    await new Promise(resolveLater => setTimeout(resolveLater, args.pollMs ?? 100)); // guard: bound poll interval; the wait is on the exit proof
  }
  if (args.exit === undefined) return "no-exit";
  args.before?.();
  args.exit(args.code);
  return "exited";
}

/**
 * The watchdog's verdict on a ready worker, from what it last heard: `restart` when it has been silent for `silenceMs`
 * (a blocked event loop can't run its own deadline), or its stop overran grace + deadline with no build left to prove
 * stopped; `wait` while it is still waiting for its own builds to stop (it ends by itself once they have); `leave`
 * when an update or drain is someone else's restart; `fine` otherwise.
 */
export function watchdogVerdict(facts: {
  silentMs: number;
  silenceMs: number;
  stoppingForMs: number | null;
  graceMs: number;
  deadlineMs: number;
  liveBuilds: number;
  paused: boolean;
}): "fine" | "restart" | "wait" | "leave" {
  const silent = facts.silentMs >= facts.silenceMs;
  const overran = facts.stoppingForMs !== null && facts.stoppingForMs > facts.graceMs + facts.deadlineMs + facts.silenceMs / 2;
  if (!silent && !overran) return "fine";
  if (facts.paused) return "leave";
  if (!silent && facts.liveBuilds > 0) return "wait";
  return "restart";
}
