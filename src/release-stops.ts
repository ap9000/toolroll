/**
 * Every way `toolroll release` stops (release.ts Stop), with what happens next (docs/plans/self-healing.md items 10–17):
 *
 * - `auto-resume`: a transient failure outside the release's own decisions (GitHub or the network not answering at a
 *   step boundary, Toolroll's own git still holding the checkout). The supervisor (release-supervise.ts) runs the
 *   release again from its journal after a short pause, within the budget the journal keeps.
 * - `auto-wait`: something that clears with time on its own (an earlier operation's process ending, CI still running,
 *   npm or Homebrew catching up, running work finishing). The supervisor runs it again after a longer pause, within the
 *   same budget.
 * - `person`: a decision, a security stop or an irreversible step whose outcome isn't proven. Never run again by
 *   itself: a person looks.
 *
 * Every re-run re-proves everything before acting (approval, scope, lease epoch, operations): nothing here adds
 * authority, it only saves a person typing the same command again. The type of Stop's reason is this table's keys, so
 * a new reason without a policy doesn't compile (release-stops.test.ts also reads release.ts for any that slip by).
 */

export type StopPolicy = "auto-resume" | "auto-wait" | "person";
/** The release's waiting limits (release.ts RELEASE_LIMITS): which one ran out decides what a timeout means. */
export type WaitLimit = "gate" | "approval" | "check" | "quiet" | "deploy" | "ci" | "publish" | "homebrew";

/** A timeout, by the limit that ran out: waiting on a machine fact goes on by itself; waiting on a person, on the
 * release check (six hours already covers its own reruns) or on a deployed service's health stops for a person. */
export const TIMEOUT_POLICY: Readonly<Record<WaitLimit, StopPolicy>> = {
  gate: "auto-wait",
  approval: "person",
  check: "person",
  quiet: "auto-wait",
  deploy: "person",
  ci: "auto-wait",
  publish: "auto-wait",
  homebrew: "auto-wait",
};

/** Each reason a release stops for, and its policy (`timeout` reads TIMEOUT_POLICY by the limit that ran out). */
export const STOP_POLICY = {
  // ---- transient: run again by itself ------------------------------------------------------------------------------
  /** GitHub or the network didn't answer a read at a step boundary (after release-net.ts's own ~3 minutes). */
  "network": "auto-resume",
  /** Toolroll's own git on the checkout still held its lock past the step's wait (git-views.ts CheckoutBusy). */
  "checkout-busy": "auto-resume",
  /** Main's branch protection couldn't be read (a read failure, never "doesn't hold"). */
  "github-unreadable": "auto-resume",
  // ---- clears with time: waited for, then run again ----------------------------------------------------------------
  /** An earlier deploy or merge's issuing process (another process) may still be running: its end is polled. */
  "operation-in-flight": "auto-wait",
  /** Pull request checks not finished within the gate's limit (pending, never failed). */
  "ci-missing": "auto-wait",
  /** The deployment refused before changing anything because work (a chat answering, say) was still running. */
  "deploy-busy": "auto-wait",
  /** The old task of a release started over (`--new`) hasn't stopped yet. */
  "superseding": "auto-wait",
  /** A waiting limit ran out: TIMEOUT_POLICY decides by which. */
  "timeout": "by-limit",
  // ---- a person decides -----------------------------------------------------------------------------------------------
  "approval": "person",
  "base": "person",
  "base-moved": "person",
  "base-unprotected": "person",
  "changelog": "person",
  "check-failed": "person",
  "check-level": "person",
  "checkout": "person",
  /** A required check failed (and wasn't fixed within the limit), or failed after the deploy. */
  "ci-failed": "person",
  "complete": "person",
  "conflict": "person",
  "deploy": "person",
  "deploy-recovery": "person",
  /** The check task's dispatch diagnosis is a recorded skip or person-fixable block (e.g. unchecked/uninstalled agent, signed out). */
  "dispatch-blocked": "person",
  "drift": "person",
  /** Anything this table can't name: never run again blindly. */
  "error": "person",
  "gate-held": "person",
  "github-auth": "person",
  "lease": "person",
  "link": "person",
  "merge-unknown": "person",
  "merging": "person",
  "mixed-runtime": "person",
  "nightly-debt": "person",
  "no-branch": "person",
  "no-pull-request": "person",
  "no-release-commit": "person",
  "not-merged": "person",
  "proof": "person",
  "publish-failed": "person",
  "release": "person",
  "scope-changed": "person",
  "tagging": "person",
  "tree-mismatch": "person",
  "usage": "person",
  "version": "person",
  "worktree": "person",
  /** A GitHub write (merge, tag, tap change) whose answer was lost, and GitHub's record didn't prove it happened: never
   * asked again by itself. */
  "write-unknown": "person",
} as const satisfies Record<string, StopPolicy | "by-limit">;

export type StopReason = keyof typeof STOP_POLICY;

/** The policy for one stop: its reason, and for a timeout the limit that ran out (unknown: a person). */
export function stopPolicy(reason: string, waited: WaitLimit | null = null): StopPolicy {
  if (!Object.hasOwn(STOP_POLICY, reason)) return "person";
  const policy = STOP_POLICY[reason as StopReason];
  if (policy !== "by-limit") return policy;
  return waited === null ? "person" : TIMEOUT_POLICY[waited];
}

/**
 * The supervisor's budget for running one release journal again by itself (release-supervise.ts), kept in that journal:
 * bound to its id and candidate, so a run in a new process (or after a restart) continues the same count and deadline,
 * and only a new journal or a new candidate starts a new one.
 */
export type HealBudget = {
  journal: string;
  candidate: string;
  /** When the first automatic run of this journal and candidate was counted. */
  since: string;
  /** No automatic run after this. */
  deadline: string;
  /** Automatic runs so far, by what they ran again for. */
  counts: Record<string, number>;
  total: number;
  last: { reason: string; step: string; at: string } | null;
};

/** npm doesn't serve the published version's tarball yet (a 404 just after publication): nothing was written, and the
 * Homebrew change waits for it (release.ts homebrewPass). */
export class NotYetPublished extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotYetPublished";
  }
}
