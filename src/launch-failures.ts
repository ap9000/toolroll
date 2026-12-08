/**
 * Launch failures never loop (roadmap: "launch failures never stop", "every stall shows once").
 *
 * A task that can't start (its checkout can't be read, the builder lost the task before its agent ran, another
 * process holds the checkout) used to go back to the queue and be tried again on the very next pass: the live 0.9.152
 * worker logged one task's `failed (git)` six thousand times, the task's page said "Building", and nobody was told.
 *
 * Now each failed launch is noted against its task, with its own words. The same failure again backs the task off
 * (30 s, doubling, at most 15 minutes) under a Toolroll-owned hold, and after a few identical failures the task stops
 * retrying and waits on a person, once, with the reason and the one way on (Try again). Contention that usually clears
 * (another lane holds the checkout this instant, the builder lost the task to a race) is retried at once a few times
 * before it backs off too, and only a long run of it asks a person. A launch that gets as far as the agent ends the
 * streak.
 *
 * The streak lives on the hold row itself (one per task, owner `launch:<task_ref>`): a hold whose time has passed no
 * longer holds the task, but its row still says how many times in a row, and why, so the count survives a restart.
 */
import type { Hold, Store } from "./store.js";

/** The hold owner, one per task. */
export const launchHoldOwner = (taskRef: number): string => `launch:${taskRef}`;
/** What a launch hold's reason starts with: `launch — <reason> ×<count>: <sentence>` (dispatch.ts and work-index.ts
 * read the sentence back). */
export const LAUNCH_HOLD_PREFIX = "launch — ";
const REASON_SHAPE = /^launch — (\S+) ×(\d+): ([\s\S]*)$/;

/** Failures that usually clear by themselves: someone else holds the checkout or the task this instant. */
const TRANSIENT = new Set(["in-use", "no-claim", "not-yours", "held", "runner-custody"]);
export type LaunchFailureKind = "transient" | "persistent";
export const launchFailureKind = (reason: string): LaunchFailureKind => TRANSIENT.has(reason) ? "transient" : "persistent";

/** The first wait after a failure that backs off, doubling each time. */
export const LAUNCH_BACKOFF_BASE_MS = 30_000;
/** The longest wait between two tries. */
export const LAUNCH_BACKOFF_CAP_MS = 15 * 60_000;
/** The same persistent failure this many times in a row stops the retries and asks a person. */
export const PERSISTENT_SURFACE_AT = 4;
/** Transient contention is retried at once this many times before it backs off. */
export const TRANSIENT_FREE_TRIES = 3;
/** The same transient failure this many times in a row is not contention any more: it asks a person. */
export const TRANSIENT_SURFACE_AT = 10;

export function launchBackoffMs(backedOff: number): number {
  return Math.min(LAUNCH_BACKOFF_CAP_MS, LAUNCH_BACKOFF_BASE_MS * 2 ** Math.max(0, backedOff - 1));
}

export type LaunchStreak = { reason: string; count: number; sentence: string; until: string | null };

/** The streak a hold row records, or null for none (or a row this module didn't write). */
export function parseLaunchHold(hold: Pick<Hold, "reason" | "until"> | null): LaunchStreak | null {
  if (hold === null) return null;
  const match = REASON_SHAPE.exec(hold.reason);
  if (match === null) return null;
  return { reason: match[1] as string, count: Number(match[2]), sentence: match[3] as string, until: hold.until };
}

/** The person's words for a hold's reason, without the streak bookkeeping. */
export function launchHoldSentence(reason: string): string {
  return REASON_SHAPE.exec(reason)?.[3] ?? reason;
}

export function launchStreakOf(store: Store, taskRef: number): LaunchStreak | null {
  return parseLaunchHold(store.ownedHold("backoff", launchHoldOwner(taskRef)));
}

/** What a failure is, in plain words: what went wrong and, where it helps, git's or the check's own reason. */
function sentenceFor(reason: string, message: string, setAside: string | null): string {
  const said = message.trim().replace(/\s+/g, " ").slice(0, 400);
  const aside = setAside === null ? "" : ` Toolroll already moved the old copy to ${setAside} (nothing in it was deleted) and made a fresh one, and that didn't start either.`;
  switch (reason) {
    case "git": return `Toolroll couldn't open the task's working copy: ${said}.${aside} Try again makes a fresh copy from the task's branch.`;
    case "dirty": return `The task's working copy has changes Toolroll didn't make: ${said}. Look at them, then try again.`;
    case "in-use": return "Another program is using the task's working copy, so it can't start. Close it, then try again.";
    case "held": return "Another builder is using the task's working copy, so it can't start here. Try again once it's done.";
    case "no-claim": case "not-yours": case "runner-custody":
      return "The builder lost the task each time just before its agent started. Try again.";
    case "unknown-runner": return "This task's builder isn't connected to Toolroll any more. Connect it, then try again.";
    default: return `Toolroll couldn't start the task (${reason})${said === "" ? "" : `: ${said}`}. Try again.`;
  }
}

export type LaunchVerdict =
  /** Not counted: transient contention while a persistent failure's streak runs (it neither adds nor resets). */
  | { kind: "ignored" }
  /** Retried at once (transient, still within its free tries). */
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

/**
 * Note one failed launch of a task. Writes (or rewrites) the task's launch hold: a hold whose `until` has already
 * passed for a retry at once, a timed hold for a backoff, and an open hold (no `until`) once it needs a person, with
 * one notification the first time. A person's Try again (store.unhold) deletes the row, and the streak starts over.
 */
export function noteLaunchFailure(store: Store, args: { taskRef: number; taskId: string; reason: string; message: string; setAside?: string | null }, now: Date): LaunchVerdict {
  const kind = launchFailureKind(args.reason);
  return store.transact(() => {
    const prior = launchStreakOf(store, args.taskRef);
    // Contention while a real failure's streak runs is a side effect of that failure (another lane racing for the
    // same checkout): it neither counts nor resets the streak.
    if (prior !== null && prior.reason !== args.reason && kind === "transient" && launchFailureKind(prior.reason) === "persistent") return { kind: "ignored" } as const;
    // Already waiting on a person for this: nothing new to say.
    if (prior !== null && prior.reason === args.reason && prior.until === null) return { kind: "needs-you", count: prior.count, paged: false } as const;
    const count = prior !== null && prior.reason === args.reason ? prior.count + 1 : 1;
    const sentence = sentenceFor(args.reason, args.message, args.setAside ?? null);
    const write = (until: Date | null) => store.holdOwned({ taskRef: args.taskRef, ownerKind: "backoff", ownerId: launchHoldOwner(args.taskRef), reason: `${LAUNCH_HOLD_PREFIX}${args.reason} ×${count}: ${sentence}`, until }, now);
    const surfaceAt = kind === "transient" ? TRANSIENT_SURFACE_AT : PERSISTENT_SURFACE_AT;
    if (count >= surfaceAt) {
      write(null);
      store.enqueueNotification(
        {
          source: { taskRef: args.taskRef },
          dedupeKey: `launch-blocked:${args.taskRef}:${now.toISOString()}`,
          kind: "launch-blocked",
          pushClass: "attention",
          link: `/t/${encodeURIComponent(args.taskId)}`,
          subject: `${args.taskId} can't start`,
          body: `${sentence}\nIt failed the same way ${count} times in a row, so Toolroll stopped retrying it.`,
        },
        now,
      );
      return { kind: "needs-you", count, paged: true } as const;
    }
    const backedOff = kind === "transient" ? count - TRANSIENT_FREE_TRIES : count;
    if (backedOff <= 0) {
      // Retried at once: the row only keeps the count (its time has already passed, so it holds nothing).
      write(now);
      return { kind: "retry", count } as const;
    }
    const until = new Date(now.getTime() + launchBackoffMs(backedOff));
    write(until);
    return { kind: "backoff", count, until } as const;
  });
}

/** A launch that got as far as its agent ends the streak. A hold still in force (a person's needs-you, or a backoff
 * another pass placed) is left alone; only a row whose time has passed is cleared. */
export function clearLaunchFailures(store: Store, taskRef: number, now: Date): void {
  const streak = launchStreakOf(store, taskRef);
  if (streak === null || streak.until === null || streak.until > now.toISOString()) return;
  store.releaseOwnedHold("backoff", launchHoldOwner(taskRef));
}
