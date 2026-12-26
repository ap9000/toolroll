/**
 * Whether a Linux sandbox that failed to set up is set up again (sandbox-launch.ts). Pure, and in a file of its own: the
 * launch helper runs on load, always, so an exit of 0 from it can only be the launch's own.
 */
/** The helper's status when nothing was started. */
export const REFUSED = 126;
/** The status a launch stopped before it ran ends with (128 + SIGTERM). */
export const STOPPED = 143;
export const SETUP_MS = 10_000;

type Attempt = { ran: boolean; stopping: boolean; status: number; stderr: string };
export type Retry = { attempt: number; stderr: string; repeats: number; delayMs: number };

// Keep the line fenceBlocksGit recognizes first, even when the caller bounds stderr.
export const setupFailure = (stderr: string) => `toolroll sandbox: nothing was started\n${stderr}`;

/** Only a changing mount failure gets longer than the usual three tries. The start descriptor, never the
 * exit status or a diagnostic the command itself could print, decides whether another try is possible. */
export function launchDecision(result: Attempt, previous: Retry | undefined, elapsedMs: number): Retry | { code: number; stderr: string } {
  const { ran, stopping, status, stderr } = result;
  if (ran) return { code: status, stderr: "" };
  if (stopping) return { code: STOPPED, stderr: "" };
  const attempt = (previous?.attempt ?? 0) + 1;
  const repeats = previous?.stderr === stderr ? previous.repeats + 1 : 1;
  // Another launch's folder went away between the runtime's look and the mount. bubblewrap says it several ways ("Can't
  // create file", "Can't find source path", "Destination is not a file"), each naming the path; a denied namespace names none.
  const mountRace = /^bwrap: (?!setting up )[^\r\n]*\/[^\r\n]+\n?$/.test(stderr);
  const delayMs = Math.min(50 * attempt, 500);
  if (attempt >= 20 || repeats >= 3 || (attempt >= 3 && !mountRace) || elapsedMs + delayMs >= SETUP_MS) {
    return { code: REFUSED, stderr: setupFailure(stderr) };
  }
  return { attempt, stderr, repeats, delayMs };
}
