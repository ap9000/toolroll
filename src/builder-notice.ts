/**
 * The outbox's word on a project builder that stopped and is restarted by itself (self-healing plan, item 8; Codex
 * round 1, finding 8: "restarted automatically" only after recovery actually succeeded, otherwise "still restarting").
 *
 * - `restarted`: said once the replacement holds its watch lease (the worker's onReady), never when a restart merely
 *   began: "Builder for X stopped at T; restarted automatically". One per project an hour; a quick blip after another
 *   is not news.
 * - `still restarting`: said once per stop when the builder hasn't recovered after STILL_RESTARTING_AFTER_MS:
 *   "Builder for X stopped at T; still restarting". A stop that was said to be still restarting is always followed by
 *   its "restarted automatically" when it recovers, whoever recovers it (a replacement worker included), so the outbox
 *   never ends on a stale "still restarting".
 *
 * Nothing here asks a person for anything: no ping (no push class), no instructions. Every write is advisory: the
 * worker calls these from timers and its loop's start, and a busy database skips a notice rather than failing anything.
 */
import { projectName } from "./project.js";
import type { Store } from "./store.js";
import { shortWhen, viewerZone } from "./when-html.js";

export const BUILDER_NOTICE_KIND = "builder-restart";
/** How long a stopped builder may take to come back before the outbox says it is still restarting. */
export const STILL_RESTARTING_AFTER_MS = 3 * 60_000;
/** At most one "restarted automatically" an hour for a project (unless it closes a "still restarting"). */
export const RESTARTED_NOTICE_EVERY_MS = 60 * 60_000;

const keyOf = (repo: string, stoppedAt: Date, what: "still" | "restarted") => `${BUILDER_NOTICE_KIND}:${repo}:${stoppedAt.toISOString()}:${what}`;
const when = (at: Date, now: Date) => shortWhen(at.toISOString(), now, viewerZone());

/** The newest builder notice for `repo`: its dedupe key and when it was made. */
function newest(store: Store, repo: string): { key: string; at: string } | null {
  const row = store.handle.prepare("SELECT dedupe_key, created_at FROM notification WHERE kind = ? AND project = ? ORDER BY id DESC LIMIT 1").get(BUILDER_NOTICE_KIND, repo);
  return row === undefined ? null : { key: String(row["dedupe_key"]), at: String(row["created_at"]) };
}

/** Say "still restarting" for this stop, once, when it has lasted STILL_RESTARTING_AFTER_MS. Answers whether it said it. */
export function noteStillRestarting(store: Store, input: { repo: string; stoppedAt: Date; now: Date }): boolean {
  if (input.now.getTime() - input.stoppedAt.getTime() < STILL_RESTARTING_AFTER_MS) return false;
  const name = projectName(input.repo);
  return store.enqueueNotification({
    dedupeKey: keyOf(input.repo, input.stoppedAt, "still"), kind: BUILDER_NOTICE_KIND, source: { project: input.repo }, link: "/",
    subject: `Builder for ${name} stopped at ${when(input.stoppedAt, input.now)}; still restarting`,
    body: `Toolroll keeps restarting the builder for ${name}; queued work there starts once it is back. Nothing needs you.`,
  }, input.now);
}

/**
 * Say "restarted automatically" for a stop that recovered (the replacement holds its lease now). Always when this stop
 * was said to be still restarting; otherwise at most once an hour for the project. Answers whether it said it.
 */
export function noteRestarted(store: Store, input: { repo: string; stoppedAt: Date; now: Date }): boolean {
  const still = store.handle.prepare("SELECT 1 AS hit FROM notification WHERE dedupe_key = ?").get(keyOf(input.repo, input.stoppedAt, "still")) !== undefined;
  if (!still) {
    const last = newest(store, input.repo);
    if (last !== null && input.now.getTime() - Date.parse(last.at) < RESTARTED_NOTICE_EVERY_MS) return false;
  }
  const name = projectName(input.repo);
  return store.enqueueNotification({
    dedupeKey: keyOf(input.repo, input.stoppedAt, "restarted"), kind: BUILDER_NOTICE_KIND, source: { project: input.repo }, link: "/",
    subject: `Builder for ${name} stopped at ${when(input.stoppedAt, input.now)}; restarted automatically`,
    body: `The builder for ${name} is running again; queued work there can start. Nothing needs you.`,
  }, input.now);
}

/**
 * A builder for `repo` holds its lease (any start): a stop the outbox last said was still restarting — by a worker that
 * since ended, say — is closed with its "restarted automatically". Answers whether it said it.
 */
export function closeStillRestarting(store: Store, repo: string, now: Date): boolean {
  const last = newest(store, repo), prefix = `${BUILDER_NOTICE_KIND}:${repo}:`;
  if (last === null || !last.key.startsWith(prefix) || !last.key.endsWith(":still")) return false;
  const stoppedAt = new Date(last.key.slice(prefix.length, -":still".length));
  if (Number.isNaN(stoppedAt.getTime())) return false;
  return noteRestarted(store, { repo, stoppedAt, now });
}
