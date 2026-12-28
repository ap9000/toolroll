import { dirname } from "node:path";
import { updateActivationGated } from "./update-primitives.js";
import { createHash } from "node:crypto";
import { ownedProcessCount, runOwnerTag } from "./exec.js";
import { worktreeProcessOccupancy } from "./worktree.js";
import type { Store } from "./store.js";

export type HostIdentity = { runId: number; pid: number; started: string; specDigest: string };

export function hostIdentityKey(launch: HostIdentity): string {
  return createHash("sha256").update(`${launch.runId}:${launch.pid}:${launch.started}:${launch.specDigest}`).digest("hex").slice(0, 24);
}

/** Whether `runId` was launched under Rust engine supervision (has a durable launch binding or host reservation).
 * Hosts launched before Slice 2 have neither and remain supervised by the legacy path until exit. */
export function isEngineOwnedHost(store: Store, runId: number): boolean {
  const hasBinding = store.handle.prepare("SELECT 1 FROM housekeeping_cursor WHERE key = ?").get(`run_launch:${runId}`) !== undefined;
  return hasBinding || store.serviceCursor(`host-reserved:${runId}`) !== 0;
}

/** A completed parent still owns its follow-up turns. A fresh lease starts a new attempt. */
export function openRunAttempts(store: Store, ids: number[]): Map<number, number[]> {
  const attempts = new Map<number, number[]>();
  for (const id of ids) {
    let root = store.getRun(id)!;
    while (root.parentRun !== null) {
      const parent = store.getRun(root.parentRun);
      if (!parent || parent.leaseId !== root.leaseId) break;
      root = parent;
    }
    if (!attempts.has(root.id)) attempts.set(root.id, []);
    if (id !== root.id) attempts.get(root.id)!.push(id);
  }
  return attempts;
}

export function runOccupancyProblem(store: Store, runId: number, now: Date): string | null {
  const processes = store.openRunProcessCount(runId, now);
  if (processes) return `${processes} witnessed process(es) still unsettled`;
  if (ownedProcessCount(runOwnerTag(store, runId))) return "owned subprocess still active";
  const path = store.getRun(runId)?.worktree;
  if (path) {
    try {
      const wt = store.getWorktree(path);
      const requireExisting = wt !== null && wt.releasedAt === null;
      const occupancy = worktreeProcessOccupancy(path, requireExisting);
      if (occupancy.held) return `workspace still held by process ${occupancy.by}`;
    } catch { return "workspace occupancy could not be verified"; }
  }
  return null;
}

/** A run's launch as it is now. A later one for the same run always has another process row. */
const launchMark = (store: Store, id: number): string => JSON.stringify([
  store.handle.prepare("SELECT value FROM housekeeping_cursor WHERE key=?").get(`run_launch:${id}`)?.value ?? null,
  store.handle.prepare("SELECT MAX(id) AS id FROM run_process WHERE run=?").get(id)?.id ?? null]);

type SavedLaunch = { id: number; binding: unknown };

/** The runs of one lease whose launch isn't known to have ended, repair children and already-finished ones included. */
const unsettledLaunches = (store: Store, lease: string): SavedLaunch[] =>
  store.handle.prepare(`WITH RECURSIVE owned(id) AS (SELECT id FROM run WHERE lease_id=? UNION SELECT c.id FROM run c JOIN owned p ON c.parent_run=p.id)
    SELECT r.id, b.value AS binding
    FROM run r LEFT JOIN housekeeping_cursor b ON b.key = 'run_launch:' || r.id
    LEFT JOIN service_cursor q ON q.key = 'host-quiescent:' || r.id
    LEFT JOIN service_cursor h ON h.key = 'host-reserved:' || r.id
    WHERE q.key IS NULL AND r.id IN (SELECT id FROM owned) AND (h.value = 1 OR (r.outcome IS NULL AND b.key IS NOT NULL))`)
    .all(lease).map(row => ({ id: Number(row.id), binding: row.binding }));

function launchSealed(store: Store, { id, binding }: SavedLaunch): boolean {
  let launch;
  try { launch = JSON.parse(String(binding)); } catch { return false; }
  return launch?.phase === "host-launch-started" && store.serviceCursor(`host-sealed:${id}:${hostIdentityKey({ ...launch, runId: id })}`) !== 0;
}

/** Runs whose processes were all seen to have ended, each with its launch's mark. */
type EndedLaunches = ReadonlyMap<number, string>;

/** Asks the engine, with the database free, whether everything `ids` and their lease started has ended, and throws with
 * what hasn't. It settles nothing: `hostedLeaseHeld`, given the answer, does, in the transaction that ends the lease. */
export function endedLaunches(store: Store, lease: string, ids: readonly number[], now: Date): EndedLaunches {
  const launches = unsettledLaunches(store, lease);
  if (!launches.every(one => launchSealed(store, one))) throw Error("Waiting for proof that every host stopped");
  const ended = new Map<number, string>();
  for (const id of new Set([...ids, ...launches.map(one => one.id)])) {
    ended.set(id, launchMark(store, id));
    const problem = runOccupancyProblem(store, id, now);
    if (problem !== null) throw Error(`Run #${id}: ${problem}`);
  }
  return ended;
}

/** Call under the same write lock as the admission, release or transfer. It asks the engine what still runs, unless the
 * caller already did (`ended`): then only those launches ended, and only while no later one took their place. */
export function hostedLeaseHeld(store: Store, lease: string, now: Date, ended?: EndedLaunches): boolean {
  const same = (id: number, mark: string | undefined): boolean => mark === launchMark(store, id)
    && store.handle.prepare("SELECT 1 FROM run_process WHERE run=? AND exited_at IS NULL LIMIT 1").get(id) === undefined;
  if (ended !== undefined && ![...ended].every(([id, mark]) => same(id, mark))) return true;
  for (const launch of unsettledLaunches(store, lease)) {
    const { id } = launch, mark = ended === undefined ? launchMark(store, id) : ended.get(id);
    if (!launchSealed(store, launch) || (ended === undefined && runOccupancyProblem(store, id, now) !== null)) return true;
    const settled = store.transact(() => {
      if (!same(id, mark)) return false;
      store.setServiceCursor(`host-quiescent:${id}`, 1, now);
      return true;
    });
    if (!settled) return true;
  }
  return false;
}

export function reserveHostedLaunch(store: Store, runId: number, now: Date): number {
  return store.transact(() => {
    const database = store.databaseFile();
    if (database && updateActivationGated(dirname(database))) throw Error("Runtime update holds new host launches");
    const run = store.getRun(runId);
    if (!run || run.outcome !== null) throw Error("Host launch no longer owns this claim");
    const hasClaim = store.handle.prepare("SELECT 1 FROM claim WHERE lease_id = ?").get(run.leaseId) !== undefined;
    const isClaimlessReview = run.role === "reviewer" && run.leaseId.startsWith("review:") && !hasClaim;
    const isUnclaimedStandalone = run.leaseId === "unclaimed" && !hasClaim;
    if (!isClaimlessReview && !isUnclaimedStandalone) {
      const owner = store.handle.prepare(`SELECT c.lease_id FROM run r JOIN claim c ON c.lease_id = r.lease_id
        WHERE r.id = ? AND r.outcome IS NULL AND c.released_at IS NULL AND c.expires_at > ?
        AND NOT EXISTS (SELECT 1 FROM claim newer WHERE newer.task_ref = c.task_ref AND newer.lease_generation > c.lease_generation)`).get(runId, now.toISOString());
      if (!owner) throw Error("Host launch no longer owns this claim");
    }
    // The reservation and the check share this writer lock. Changing run ids
    // for a follow-up turn must not evade the prior launch's exit proof.
    if (!isUnclaimedStandalone && hostedLeaseHeld(store, run.leaseId, now)) {
      throw Error("Another host still holds this claim");
    }
    if (store.serviceCursor(`host-reserved:${runId}`) !== 0) {
      // Allow a sequential re-launch on the same runId (e.g. ACP resume-unsupported fallback) ONLY once
      // the prior bound launch is durably sealed and completely quiescent.
      const priorRow = store.handle.prepare("SELECT value FROM housekeeping_cursor WHERE key = ?").get(`run_launch:${runId}`);
      let priorSealed = false;
      if (priorRow !== undefined) {
        try {
          const prior = JSON.parse(String(priorRow.value)) as { phase?: unknown; pid?: unknown; started?: unknown; specDigest?: unknown };
          if (prior?.phase === "host-launch-started" && typeof prior.pid === "number" && typeof prior.started === "string" && typeof prior.specDigest === "string") {
            const digest = hostIdentityKey({ runId, pid: prior.pid, started: prior.started, specDigest: prior.specDigest });
            priorSealed = store.serviceCursor(`host-sealed:${runId}:${digest}`) > 0 && runOccupancyProblem(store, runId, now) === null;
          }
        } catch { priorSealed = false; }
      }
      if (!priorSealed) throw Error("Host launch no longer owns this claim");
      store.handle.prepare("DELETE FROM service_cursor WHERE key = ?").run(`host-quiescent:${runId}`);
    }
    store.setServiceCursor(`host-reserved:${runId}`, 1, now);
    return store.reserveRunProcess(runId, now, true);
  });
}
