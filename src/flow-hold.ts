/**
 * Work one worker holds while it runs — a workflow step, a schedule's script — so another takes it up only once that
 * worker stopped. The hold is a time written with the claim and moved on while the work runs, never an open transaction.
 */
import { scaledMs } from "./flow-clock.js";

/** How long work is its worker's own without a word from it; the worker says so again well within it. */
const HOLD_MS = 90_000;
const holdMs = (): number => Math.max(10_000, scaledMs(HOLD_MS));
export const heldUntil = (now: Date): Date => new Date(now.getTime() + holdMs());
/** A step that stopped Toolroll this many times in a row isn't tried again by itself: it may be what stops it. */
export const STOPPED_LIMIT = 4;

/** Say `hold` again and again while `work` runs, on a timer of its own: a script may take an hour. */
export async function whileHeld<T>(hold: () => unknown, work: () => Promise<T>): Promise<T> {
  // A database too busy to say so now is asked again at the next beat; the hold outlasts several.
  const beat = setInterval(() => { try { hold(); } catch { /* the next beat */ } }, holdMs() / 6);
  beat.unref?.();
  try { return await work(); } finally { clearInterval(beat); }
}
