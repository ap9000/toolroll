/**
 * Launch failures never loop (roadmap: "launch failures never stop", "every stall shows once").
 *
 * A task that can't start (its checkout can't be read, the builder lost the task before its agent ran, another
 * process holds the checkout) used to go back to the queue and be tried again on the very next pass: the live 0.9.152
 * worker logged one task's `failed (git)` six thousand times, the task's page said "Building", and nobody was told.
 *
 * Now each failed launch is noted against its task, with its own words, in the same transaction that hands the task
 * back (failLaunch): no other builder can take the task between the two. Failures of any persistent kind in a row
 * back the task off (30 s, doubling, at most 15 minutes) under a Toolroll-owned hold, and the fourth stops the
 * retries: the task waits on a person, who is told once, with the reason and the one way on (Try again). Contention
 * that usually clears (another lane holds the checkout this instant, the builder lost the task to a race) is counted
 * on its own: retried at once a few times, then backed off, and ten in a row ask a person too. Neither count resets
 * the other. An attempt whose ending is saved ends both; a task that finishes or is cancelled drops its hold. An agent
 * that ran but whose work couldn't be saved ("unsaved", claim-handback.ts) counts as a persistent failure: trying again
 * runs a paid agent again.
 *
 * The streak lives on the hold row itself (one per task, owner `launch:<task_ref>`): a hold whose time has passed no
 * longer holds the task, but its row still says how many times in a row, and why, so the counts survive a restart.
 * Only a person (Try again, store.unhold) lifts a hold with no end; Toolroll only ever deletes the exact lapsed row it
 * read (store.releaseLapsedHold).
 */
import type { Hold, Store } from "./store.js";

/** The hold owner, one per task. */
export const launchHoldOwner = (taskRef: number): string => `launch:${taskRef}`;
/** What a launch hold's reason starts with: `launch — <reason> p<n> c<n>: <sentence>` (dispatch.ts and work-index.ts
 * read the sentence back). */
export const LAUNCH_HOLD_PREFIX = "launch — ";
const REASON_SHAPE = /^launch — (\S+) p(\d+) c(\d+): ([\s\S]*)$/;

/** Failures that usually clear by themselves: someone else holds the checkout or the task this instant. */
const CONTENTION = new Set(["in-use", "no-claim", "not-yours", "held", "runner-custody"]);
const isContention = (reason: string): boolean => CONTENTION.has(reason);

/** The first wait after a failure that backs off, doubling each time. */
export const LAUNCH_BACKOFF_BASE_MS = 30_000;
/** The longest wait between two tries. */
export const LAUNCH_BACKOFF_CAP_MS = 15 * 60_000;
/** This many persistent failures in a row (of any kind) stop the retries and ask a person. */
export const PERSISTENT_SURFACE_AT = 4;
/** Contention is retried at once this many times in a row before it backs off. */
export const CONTENTION_FREE_TRIES = 3;
/** This much contention in a row is not contention any more: it asks a person. */
export const CONTENTION_SURFACE_AT = 10;

export function launchBackoffMs(backedOff: number): number {
  return Math.min(LAUNCH_BACKOFF_CAP_MS, LAUNCH_BACKOFF_BASE_MS * 2 ** Math.max(0, backedOff - 1));
}

/** `persistent` and `contention`: failures of each kind in a row; `reason` and `sentence`: what the person reads. */
type LaunchStreak = { reason: string; persistent: number; contention: number; sentence: string; hold: Hold };

function parseLaunchHold(hold: Hold | null): LaunchStreak | null {
  if (hold === null) return null;
  const match = REASON_SHAPE.exec(hold.reason);
  if (match === null) return null;
  return { reason: match[1] as string, persistent: Number(match[2]), contention: Number(match[3]), sentence: match[4] as string, hold };
}

/** The person's words for a hold's reason, without the streak bookkeeping. */
export function launchHoldSentence(reason: string): string {
  return REASON_SHAPE.exec(reason)?.[4] ?? reason;
}

export function launchStreakOf(store: Store, taskRef: number): LaunchStreak | null {
  return parseLaunchHold(store.ownedHold("backoff", launchHoldOwner(taskRef)));
}

/** What a failure is, in plain words: what went wrong and, where it helps, git's or the check's own reason. */
function sentenceFor(reason: string, message: string): string {
  const said = message.trim().replace(/\s+/g, " ").slice(0, 400);
  switch (reason) {
    case "git": return /has a nested repository at /.test(said)
      ? `The task's working copy can't be used: ${said}. Remove that folder (or the whole working copy, if nothing in it is needed), then try again.`
      : `Toolroll couldn't open the task's working copy: ${said}. Fix or remove it, then try again.`;
    case "dirty": return `The task's working copy has changes Toolroll didn't make: ${said}. Look at them, then try again.`;
    case "reservation": return `Toolroll can't mark the task's working copy as in use: ${said}. Fix the folder's permissions or free some disk space, then try again.`;
    case "in-use": return "Another program is using the task's working copy, so it can't start. Close it, then try again.";
    case "held": return "Another builder is using the task's working copy, so it can't start here. Try again once it's done.";
    case "no-claim": case "not-yours": case "runner-custody":
      return "The builder lost the task each time just before its agent started. Try again.";
    case "unsaved": return `The agent ran, but Toolroll couldn't save its work${said === "" ? "" : `: ${said}`}. Try again.`;
    case "unknown-runner": return "This task's builder isn't connected to Toolroll any more. Connect it, then try again.";
    default: return `Toolroll couldn't start the task (${reason})${said === "" ? "" : `: ${said}`}. Try again.`;
  }
}

export type LaunchVerdict =
  /** Nothing written: the task is no longer this builder's to say anything about (finished, or someone else has it). */
  | { kind: "ignored" }
  /** Retried at once (contention, still within its free tries). */
  | { kind: "retry"; count: number }
  /** Backed off: the task waits until `until`. */
  | { kind: "backoff"; count: number; until: Date }
  /** Stopped retrying: waits on a person; `paged` the first time only. */
  | { kind: "needs-you"; count: number; paged: boolean };

/** The verdict, in the few words the watch log adds after the failure's own message. */
export function launchVerdictWords(verdict: LaunchVerdict, now: Date): string {
  switch (verdict.kind) {
    case "ignored": return "";
    case "retry": return ` — ${verdict.count} in a row, retrying`;
    case "backoff": return ` — ${verdict.count} in a row, next try in ${Math.round((verdict.until.getTime() - now.getTime()) / 1000)} s`;
    case "needs-you": return ` — ${verdict.count} in a row, stopped retrying: needs you${verdict.paged ? "" : " (already said)"}`;
  }
}

type LaunchFailure = { taskRef: number; taskId: string; reason: string; message: string };

/**
 * Note one failed launch and hand the task back, in one transaction: the hold is written before the claim is
 * released, so no other builder can take the task in between. `lease` is the claim this builder held (null: none).
 * Nothing is written when the task is no longer this builder's to speak for: it finished or was cancelled, or another
 * builder holds it now (its own launch decides).
 */
export function failLaunch(store: Store, args: LaunchFailure & { lease: string | null }, release: () => void, now: Date): LaunchVerdict {
  return store.transact(() => {
    const state = store.getTask(args.taskId)?.state;
    const live = store.currentLiveLease(args.taskRef, now);
    const ours = (state === "queued" || state === "running") && (live === null || live === args.lease);
    const verdict = ours ? noteLaunchFailure(store, args, now) : { kind: "ignored" } as const;
    release();
    return verdict;
  });
}

/**
 * Write (or rewrite) the task's launch hold for one more failure: a row whose `until` has already passed for a retry
 * at once, a timed hold for a backoff, and a hold with no end once it needs a person, with one notification then.
 * Call it through failLaunch, which proves the task is still this builder's first.
 */
export function noteLaunchFailure(store: Store, args: LaunchFailure, now: Date): LaunchVerdict {
  return store.transact(() => {
    const prior = launchStreakOf(store, args.taskRef);
    // Already waiting on a person: only a person lifts that, and nothing new is said.
    if (prior !== null && prior.hold.until === null) return { kind: "needs-you", count: Math.max(prior.persistent, prior.contention), paged: false } as const;
    const contention = isContention(args.reason);
    const persistent = (prior?.persistent ?? 0) + (contention ? 0 : 1);
    const raced = (prior?.contention ?? 0) + (contention ? 1 : 0);
    // The person reads the real failure: contention never replaces a persistent failure's words while that streak runs.
    const keep = contention && prior !== null && prior.persistent > 0;
    const reason = keep ? prior.reason : args.reason;
    const sentence = keep ? prior.sentence : sentenceFor(args.reason, args.message);
    const count = contention ? raced : persistent;
    const write = (until: Date | null) => store.holdOwned({ taskRef: args.taskRef, ownerKind: "backoff", ownerId: launchHoldOwner(args.taskRef), reason: `${LAUNCH_HOLD_PREFIX}${reason} p${persistent} c${raced}: ${sentence}`, until }, now);
    if (persistent >= PERSISTENT_SURFACE_AT || raced >= CONTENTION_SURFACE_AT) {
      write(null);
      store.enqueueNotification(
        {
          source: { taskRef: args.taskRef },
          dedupeKey: `launch-blocked:${args.taskRef}:${now.toISOString()}`,
          kind: "launch-blocked",
          pushClass: "attention",
          link: `/t/${encodeURIComponent(args.taskId)}`,
          subject: reason === "unsaved" ? `${args.taskId}: its work couldn't be saved` : `${args.taskId} can't start`,
          body: `${sentence}\n${reason === "unsaved" ? "It failed" : "It couldn't start"} ${Math.max(persistent, raced)} times in a row, so Toolroll stopped retrying it.`,
        },
        now,
      );
      return { kind: "needs-you", count: Math.max(persistent, raced), paged: true } as const;
    }
    // Each kind waits by its own count; contention a few times in a row is retried at once.
    const wait = contention ? (raced > CONTENTION_FREE_TRIES ? launchBackoffMs(raced - CONTENTION_FREE_TRIES) : 0) : launchBackoffMs(persistent);
    // A hold already in force for longer (another lane's failure) is never shortened.
    const standing = prior !== null && prior.hold.until !== null && prior.hold.until > now.toISOString() ? new Date(prior.hold.until).getTime() : 0;
    const until = new Date(Math.max(now.getTime() + wait, standing));
    write(until);
    return until.getTime() <= now.getTime() ? { kind: "retry", count } as const : { kind: "backoff", count, until } as const;
  });
}

/** An attempt whose ending was saved ends the streak: the exact row read is deleted, and only once its time has
 * passed (store.releaseLapsedHold), so a hold written since (no end, a later time) stays. */
export function clearLaunchFailures(store: Store, taskRef: number, now: Date): void {
  const streak = launchStreakOf(store, taskRef);
  if (streak === null) return;
  store.releaseLapsedHold(streak.hold, now);
}
