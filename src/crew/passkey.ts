/**
 * Whether a change to a crew made on an iPhone takes a fresh passkey: when it reaches work in a protected project, or work
 * that belongs to a release. One rule for a message, and for turning the chat on or off in the crew, on the Lead's card, on
 * the workflow's page and with a drafted workflow. Reading and Stop never ask.
 */
import { protectedProject, taskNeedsLive } from "../companion/phone-policy.js";
import type { Store } from "../store.js";
import { Crew } from "./board.js";

/** Any version of this work: a crew keeps the name of the first one. */
export function workNeedsLive(store: Store, task: string): boolean {
  if (taskNeedsLive(store, task)) return true;
  return store.handle.prepare(`WITH RECURSIVE version(id,depth) AS (SELECT ?,0 UNION SELECT r.external_id,v.depth+1 FROM version v JOIN task_ref r ON r.revision_of=v.id AND r.backend='built-in' WHERE v.depth<64)
    SELECT DISTINCT id FROM version`).all(store.revisionAncestryStatus(task).chain.at(-1) ?? task).some(row => taskNeedsLive(store, String(row["id"])));
}

/** `message`: who gets it, when that isn't the whole crew. */
export function crewNeedsLive(store: Store, board: number, message: Parameters<Crew["reached"]>[1] = {}): boolean {
  const crew = new Crew(store), row = crew.db.prepare("SELECT repo FROM crew_board WHERE id=?").get(board);
  return !!row && (protectedProject(store, String(row["repo"])) || crew.reached(board, message).some(task => workNeedsLive(store, task)));
}

/** Asked after the switch, in the same transaction, so that a missing passkey undoes it: turning the chat on adds the agents
 * a workflow's step filed meanwhile. A release task whose step starts later joins without asking: nobody acts from the
 * iPhone then. */
export function crewSwitchNeedsLive(store: Store, repo: string, job: { card: number } | { thread: number; job: string }): boolean {
  const row = "card" in job ? store.handle.prepare("SELECT id FROM crew_board WHERE card=?").get(job.card)
    : store.handle.prepare("SELECT id FROM crew_board WHERE lead_thread_id=? AND job=?").get(job.thread, job.job);
  return protectedProject(store, repo) || !!row && crewNeedsLive(store, Number(row["id"]));
}

/** The same answer before the switch: it is made, asked about and undone again, so nothing works out the crew twice. */
export function crewSwitchWouldNeedLive(store: Store, repo: string, card: number, change: () => void): boolean {
  const undo = new Error("undone");
  let live = false;
  store.transact(() => {
    try { store.savepoint(() => { change(); live = crewSwitchNeedsLive(store, repo, { card }); throw undo; }); }
    catch (error) { if (error !== undo) throw error; }
  });
  return live;
}
