import { requireAnswers } from "./asked-first.js";
/**
 * Checkout cleanup (Settings → Storage, `toolroll storage clean`): which task checkouts can go, and removing them.
 *
 * A finished task's clean checkout goes as the setting says: when its task is complete or cancelled (the default),
 * 2 days or a week after that, or never (only a clean-up by hand). A clean-up by hand doesn't wait for the setting.
 * Only the working copy goes: its branch, and so every commit, stays, and a later lease of the branch makes a new one.
 * Finished means its current result (newest finished build) is complete (a person's, a lead's or landed work's completion
 * of that result) or merged (its pull request merged at that exact head, on GitHub or through Toolroll), or the task is
 * cancelled or put away (archived, whatever its state). A rebuild after a completion or merge waits for review again.
 * An earlier version of a revised task is finished once the current version is: the completion is recorded against the current version's result, never the earlier ones.
 *
 * Kept until idle (below): one whose task isn't finished (on hold, failed, a revision under way) and a result still
 * waiting for review. Always kept: a checkout in use, one with changes (files Toolroll wrote itself aside), and one
 * with commits on no branch. A release check's checkout (a deploy installs from it) goes once its task is complete, with its dependency
 * install and journey output, except the one deployed now and the project's newest complete one still waiting for its
 * deploy (no deploy since it was complete; at most a week). A superseded or cancelled gate goes at once, whatever its
 * task's state (staged releases keep the rollback copy). A checkout no task names (adopted after a crash) goes only
 * in a clean-up by hand. Every removal is in the ledger.
 *
 * Idle checkouts go too (the idle limit, 14 days by default): one whose whole task family has been idle that long (no
 * run, no person's act, no open lease) goes even with its result waiting for review or its task unfinished, in the
 * storage sweep's child only, never in a clean-up by hand, and only when `WorktreePool.proveRecreatable` says nothing is lost.
 * Nothing needs that working copy: a result page, Accept, Send back and Run checks read saved evidence and the branch,
 * and a retry, revision or resume leases the branch, which makes a new one. Excluded, because that can't be proven: a
 * release gate (a deploy installs from its checkout), work from an external tracker, and a checkout no task names. A
 * checkout with uncommitted changes is never removed by this; it is listed for a person.
 *
 * A kept checkout waiting for review or with changes drops its dependencies and build output once its run ends
 * (`slimKeptCheckouts`); the next run's setup restores them.
 */
import { processesInStrict } from "./stop-proof.js";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { acquireDeploymentLock } from "./deploy-lock.js";
import { isDeployed } from "./deploy-phase.js";
import { loopSlicer } from "./loop-yield.js";
import { isPlanBranch, taskBranches } from "./names.js";
import { COMPLETION_ACTION, currentResults } from "./result-completion.js";
import { CLEANUP_CHOICES, IDLE_CHOICES, bytesWords, diskBytesAsync, diskBytesCached, storageSizes, type CachedInspectOutcome, type CheckoutCleanup, type CheckoutIdle, type StorageSizes } from "./storage.js";
import { checkoutIdle, type Store, type WorktreeRow } from "./store.js";
import { worktreePath, worktreeProcessOccupancy, type WorktreePool } from "./worktree.js";
import { evictWarmPool, heldCheckouts } from "./warm-pool.js";
import { quarantined } from "./warm-slot.js";

const DAY_MS = 86_400_000;
/** A release candidate's checkout holds the build a deploy installs: the newest complete one waits at most a week for it. */
const CANDIDATE_KEEP_MS = 7 * DAY_MS;
/** The worker's pass removes at most this many; a clean-up by hand has no cap. */
const AUTO_MAX = 20;
/** Wall-clock ceiling for checkout removals inside one storage sweep child pass (20 min total child timeout). */
export const SWEEP_CHECKOUT_BUDGET_MS = 8 * 60_000;
/** Cursor recording when the automatic sweep last processed the plan/superseded reclaim backlog. */
export const SWEEP_RECLAIM_CURSOR = "storage-sweep-reclaim";
/** Git inspections at once. */
const INSPECT_AT_ONCE = 8;

const headsKeyOf = (heads: readonly string[]): string => [...heads].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join(",");

export type KeepWhy =
  | "quarantined" | "in use" | "task not finished" | "waiting for review" | "release candidate"
  | "has changes" | "has commits" | "not on its branch" | "unreadable" | "git refused" | "not due yet" | "cleanup is off" | "no task"
  /** A clean-up by hand leaves it; the next sweep takes it. */
  | "idle";

export type CheckoutItem = {
  path: string; repo: string; branch: string; taskId: string | null; bytes: number; releasedAt: string | null;
  /** The transfer hold outlived the folder. */
  missing?: true;
  /** null: it goes. */
  why: KeepWhy | null;
  /** With "not due yet" or "release candidate": when it may go. */
  dueAt?: string;
  /** Past the idle limit: when its task last saw any activity. */
  idleSince?: string;
  /** It goes because its result merged: the run whose pull request merged. */
  mergedRun?: number;
};

export type CheckoutPlan = {
  at: string; cleanup: CheckoutCleanup; idle: CheckoutIdle; manual: boolean;
  go: CheckoutItem[]; stay: CheckoutItem[];
  /** Every checkout on disk and every hold without a checkout. */
  count: number; totalBytes: number; freeBytes: number;
  waitingReview: number; withChanges: number;
  /** What the next sweep's idle cleanup takes. */
  idleCount: number; idleBytes: number;
  /** True when a budgeted summary used cached/partial sizes or deferred git checks to a background scan. */
  scanning?: boolean;
};

/** `mergedRun`: finished by its current result's merge, that run (a merge counts only for the run and head it merged). */
type Status = { keep: KeepWhy | null; taskId: string; finishedAt: string | null; dueAt?: string; atOnce?: boolean; mergedRun?: number };

/** The release a deploy installed last (staged-upgrades/<stage>/deployment.json at phase "deployed"): its commit and
 * builder run. A deploy runs from the gate's checkout, so that checkout stays while it is what runs. */
export type Deployed = { head: string | null; run: number | null; at?: string | null };

export function deployedRelease(stateDir: string | null): Deployed | null {
  if (stateDir === null) return null;
  const root = join(stateDir, "staged-upgrades");
  let newest: { at: string; head: string | null; run: number | null } | null = null;
  let names: string[] = [];
  try { names = readdirSync(root); } catch { return null; }
  for (const name of names) {
    let journal: Record<string, unknown>;
    try { journal = JSON.parse(readFileSync(join(root, name, "deployment.json"), "utf8")) as Record<string, unknown>; } catch { continue; }
    if (!isDeployed(journal["phase"])) continue;
    const at = typeof journal["deployedAt"] === "string" ? journal["deployedAt"] : typeof journal["updatedAt"] === "string" ? journal["updatedAt"] : "";
    if (newest !== null && newest.at >= at) continue;
    newest = { at, head: typeof journal["candidate"] === "string" ? journal["candidate"] : null, run: Number.isSafeInteger(journal["builder"]) ? Number(journal["builder"]) : null };
  }
  return newest === null ? null : { head: newest.head, run: newest.run, at: newest.at === "" ? null : newest.at };
}

/** The folder beside the database (where staged releases live), or null for a database in memory. */
function stateDirOf(store: Store): string | null {
  const main = store.handle.prepare("PRAGMA database_list").all().find(row => row["name"] === "main");
  return typeof main?.["file"] === "string" && main["file"] !== "" ? dirname(main["file"]) : null;
}

/**
 * Which release a gate belongs to: a failed gate is re-filed as the same name plus a letter (`release-x`, then
 * `release-xb`, `release-xc` …), so a gate whose name is another gate's in the same project plus one letter is that
 * release's.
 */
export function releaseOf(id: string, gates: ReadonlySet<string>): string {
  return /[b-z]$/.test(id) && gates.has(id.slice(0, -1)) ? id.slice(0, -1) : id;
}
const STRENGTH: Record<string, number> = { "in use": 5, "task not finished": 4, "waiting for review": 3, "release candidate": 2 };
const strength = (one: Status | undefined) => one === undefined ? -1 : one.keep === null ? 0 : STRENGTH[one.keep] ?? 1;
const stronger = (a: Status | undefined, b: Status | undefined) =>
  strength(b) > strength(a) || (strength(b) === 0 && strength(a) === 0 && (b!.finishedAt ?? "") > (a!.finishedAt ?? "")) ? b : a;

/** Where every task stands for cleanup, by task_ref id and by each branch it or its runs used. */
export function taskStatuses(store: Store, now: Date, deployed?: Deployed | null): { byRef: Map<number, Status>; byBranch: Map<string, Status> } {
  const db = store.handle;
  const refs = db.prepare(`SELECT r.id AS ref, r.external_id AS id, r.revision_of AS revision_of, t.state AS state, t.created_at AS created_at, t.updated_at AS updated_at,
      EXISTS (SELECT 1 FROM hold h WHERE h.task_ref = r.id) AS held,
      (SELECT a.at FROM task_archive a WHERE a.task_ref = r.id) AS archived_at,
      EXISTS (SELECT 1 FROM run live WHERE live.task_ref = r.id AND live.finished_at IS NULL) AS live,
      (SELECT MAX(s.candidate) FROM task_scope s WHERE s.task_id = r.external_id) AS candidate, r.repo AS repo
    FROM task_ref r LEFT JOIN task t ON t.id = r.external_id AND r.backend = 'built-in'`).all();
  const runs = db.prepare("SELECT id, task_ref, branch FROM run").all();
  const refOfRun = new Map(runs.map(row => [Number(row["id"]), Number(row["task_ref"])]));
  // Release candidates: per project and release, the newest gate not cancelled; and the one deployed.
  const gates = refs.filter(row => row["candidate"] !== null);
  const gateIds = new Map<string, Set<string>>();
  for (const row of gates) { const repo = String(row["repo"]); gateIds.set(repo, (gateIds.get(repo) ?? new Set()).add(String(row["id"]))); }
  const releaseKey = (row: Record<string, unknown>) => `${String(row["repo"])}\u0000${releaseOf(String(row["id"]), gateIds.get(String(row["repo"]))!)}`;
  const newestGate = new Map<string, number>();
  for (const row of gates) {
    if (row["state"] === "cancelled") continue;
    const key = releaseKey(row);
    newestGate.set(key, Math.max(newestGate.get(key) ?? -1, Number(row["ref"])));
  }
  const live = deployed === undefined ? deployedRelease(stateDirOf(store)) : deployed;
  const deployedRef = live === null ? undefined : live.run !== null ? refOfRun.get(live.run) : undefined;
  const isDeployed = (row: Record<string, unknown>) => live !== null &&
    (Number(row["ref"]) === deployedRef || (live.head !== null && String(row["candidate"]) === live.head));
  // The completion names its family's root; its run names the result it completes. Only the current result counts: a
  // task rebuilt after a completion (or a merge) has a new result waiting for review, whatever the earlier one got.
  const current = currentResults(store);
  const completed = new Map<string, string>();
  const completedRun = new Map<number, string>();
  for (const row of db.prepare("SELECT task_id, run_id, at FROM action_ledger WHERE action = ?").all(COMPLETION_ACTION)) {
    const at = String(row["at"]);
    // A completion that names its run completes that result alone: an older run's, recorded after a rebuild, never
    // completes the newer result. Only a legacy completion with no run falls back to its task id and time.
    if (row["run_id"] !== null) { const run = Number(row["run_id"]); if ((completedRun.get(run) ?? "") < at) completedRun.set(run, at); }
    else if (row["task_id"] !== null) { const id = String(row["task_id"]); if ((completed.get(id) ?? "") < at) completed.set(id, at); }
  }
  /** When its current result was completed: a completion naming that result's run, or a legacy one (no run recorded)
   * by task id at or after that result finished. */
  const completedAtOf = (row: Record<string, unknown>) => {
    const result = current.get(Number(row["ref"]));
    const byId = completed.get(String(row["id"]));
    return [result === undefined || byId === undefined || byId >= result.finishedAt ? byId : undefined, result === undefined ? undefined : completedRun.get(result.run)]
      .filter((one): one is string => one !== undefined).sort().at(-1) ?? null;
  };
  // Per project, the newest complete gate (by when it was complete): the one a deploy may still be about to install.
  // Once the project deployed after it was complete, it waits for nothing.
  const deployedRepo = deployedRef === undefined ? (live?.head == null ? undefined : gates.find(row => String(row["candidate"]) === live.head)?.["repo"]) : refs.find(row => Number(row["ref"]) === deployedRef)?.["repo"];
  const newestDone = new Map<string, { ref: number; at: string }>();
  for (const row of gates) {
    if (row["state"] !== "done") continue;
    const at = completedAtOf(row) ?? (row["updated_at"] === null ? "" : String(row["updated_at"]));
    const seen = newestDone.get(String(row["repo"]));
    if (seen === undefined || at > seen.at || (at === seen.at && Number(row["ref"]) > seen.ref)) newestDone.set(String(row["repo"]), { ref: Number(row["ref"]), at });
  }
  const byRef = new Map<number, Status>();
  const byId = new Map<string, Status>();
  const parentOf = new Map<string, string>();
  for (const row of refs) {
    const ref = Number(row["ref"]);
    const id = String(row["id"]);
    const state = row["state"] === null ? null : String(row["state"]);
    const updated = row["updated_at"] === null ? null : String(row["updated_at"]);
    const gate = row["candidate"] !== null;
    let status: Status;
    if (Number(row["live"]) === 1) status = { keep: "in use", taskId: id, finishedAt: null };
    else if (gate && isDeployed(row)) status = { keep: "release candidate", taskId: id, finishedAt: updated };
    // A superseded or cancelled gate goes at once, whatever its task's state: a newer gate (or none) is the release.
    else if (gate && (state === "cancelled" || newestGate.get(releaseKey(row)) !== ref)) status = { keep: null, taskId: id, finishedAt: updated, atOnce: true };
    // Put away: nothing runs, approves or nudges it until a person restores it, and a restore leases its branch afresh.
    else if (!gate && row["archived_at"] !== null) status = { keep: null, taskId: id, finishedAt: String(row["archived_at"]) };
    else if (state === null || Number(row["held"]) === 1 || (state !== "done" && state !== "cancelled")) status = { keep: "task not finished", taskId: id, finishedAt: null };
    else if (state === "cancelled") status = { keep: null, taskId: id, finishedAt: updated };
    else {
      const completedAt = completedAtOf(row);
      if (gate) {
        const since = completedAt ?? updated ?? now.toISOString();
        const until = new Date(Date.parse(since) + CANDIDATE_KEEP_MS).toISOString();
        const deployedSince = live?.at != null && deployedRepo !== undefined && String(row["repo"]) === String(deployedRepo) && live.at >= since;
        const waiting = newestDone.get(String(row["repo"]))?.ref === ref && !deployedSince && until > now.toISOString();
        status = waiting ? { keep: "release candidate", taskId: id, finishedAt: since, dueAt: until } : { keep: null, taskId: id, finishedAt: since, atOnce: true };
      } else {
        // Its current result's pull request merged at that exact head, on GitHub or through Toolroll, and no work came
        // after it: accepted as surely as a completion. A merge of an earlier result, or of another head, settles nothing.
        const result = current.get(ref), mergedAt = result?.mergedAt ?? null;
        const doneAt = [completedAt, mergedAt].filter((one): one is string => one !== null).sort().at(-1) ?? null;
        status = doneAt === null ? { keep: "waiting for review", taskId: id, finishedAt: null }
          : { keep: null, taskId: id, finishedAt: doneAt, ...(mergedAt === null || completedAt !== null ? {} : { mergedRun: result!.run }) };
      }
    }
    byRef.set(ref, status);
    if (row["revision_of"] !== null) parentOf.set(id, String(row["revision_of"]));
  }
  // An earlier version of a revised task never gets a completion of its own: completion is recorded against the current
  // version's result. Once the current version is finished (complete, merged, cancelled or put away), every earlier
  // version is too, whatever its own state (left Ready, or failed before the revision). Without this a revised task's
  // earlier versions read "waiting for review" for ever and, sharing its branch, kept every checkout of the family.
  const rootOf = (id: string): string => {
    const seen = new Set([id]);
    let root = id;
    for (let parent = parentOf.get(root); parent !== undefined && !seen.has(parent); parent = parentOf.get(root)) { seen.add(parent); root = parent; }
    return root;
  };
  const newer = (a: Record<string, unknown>, b: Record<string, unknown>) =>
    String(a["created_at"] ?? "") > String(b["created_at"] ?? "") || (String(a["created_at"] ?? "") === String(b["created_at"] ?? "") && Number(a["ref"]) > Number(b["ref"]));
  const currentOf = new Map<string, Record<string, unknown>>();
  for (const row of refs) {
    const root = rootOf(String(row["id"])), seen = currentOf.get(root);
    if (seen === undefined || newer(row, seen)) currentOf.set(root, row);
  }
  for (const row of refs) {
    const ref = Number(row["ref"]), id = String(row["id"]);
    const current = currentOf.get(rootOf(id))!, settled = byRef.get(Number(current["ref"]))!;
    const own = byRef.get(ref)!;
    if (Number(current["ref"]) !== ref && row["candidate"] === null && settled.keep === null && settled.finishedAt !== null
      && (own.keep === "waiting for review" || own.keep === "task not finished")) {
      byRef.set(ref, { keep: null, taskId: id, finishedAt: settled.finishedAt });
    }
    byId.set(id, stronger(byId.get(id), byRef.get(ref)!)!);
  }
  // A revision under way keeps what its ancestors worked on: it builds on their branch.
  for (const [id, status] of byId) {
    if (status.keep === null || status.keep === "release candidate") continue;
    const seen = new Set([id]);
    for (let parent = parentOf.get(id); parent !== undefined && !seen.has(parent); parent = parentOf.get(parent)) {
      seen.add(parent);
      const lifted = { ...status, taskId: parent };
      byId.set(parent, stronger(byId.get(parent), lifted)!);
    }
  }
  for (const row of refs) byRef.set(Number(row["ref"]), stronger(byRef.get(Number(row["ref"])), { ...byId.get(String(row["id"]))!, taskId: String(row["id"]) })!);
  const byBranch = new Map<string, Status>();
  const note = (branch: string, status: Status) => byBranch.set(branch, stronger(byBranch.get(branch), status)!);
  for (const row of refs) for (const branch of taskBranches(String(row["id"]))) note(branch, byRef.get(Number(row["ref"]))!);
  for (const row of runs) {
    if (row["branch"] === null) continue;
    const status = byRef.get(Number(row["task_ref"]));
    if (status !== undefined) note(String(row["branch"]), status);
  }
  return { byRef, byBranch };
}

/** Where one checkout's task stands: by its task, its branch, or (branch unknown) the name a lease of a branch would give it. */
function statusOf(row: WorktreeRow, statuses: ReturnType<typeof taskStatuses>): Status | undefined {
  let found = stronger(row.taskRef === null ? undefined : statuses.byRef.get(row.taskRef), statuses.byBranch.get(row.branch));
  if (found === undefined) {
    const name = basename(row.path);
    for (const [branch, status] of statuses.byBranch) if (basename(worktreePath("/", row.repo, branch)) === name) found = stronger(found, status);
  }
  return found;
}

/** The let-go checkouts whose task is complete or cancelled, and when it finished. Not a release candidate's that
 * stays: a deploy runs from it. */
export function finishedCheckouts(store: Store, now: Date, repo?: string): { row: WorktreeRow; taskId: string | null; finishedAt: string }[] {
  const rows = store.listWorktrees().filter(row => row.releasedAt !== null && row.runner === null && (repo === undefined || row.repo === repo));
  if (!rows.length) return [];
  const statuses = taskStatuses(store, now);
  return rows.flatMap(row => {
    const status = statusOf(row, statuses);
    if (status === undefined || status.finishedAt === null || status.keep !== null) return [];
    return [{ row, taskId: status.taskId, finishedAt: status.finishedAt }];
  });
}

/** Toolroll's own bookkeeping about a task: none of it is anyone using the task. Every other ledger entry counts as activity. */
const NOT_ACTIVITY = ["assignment status baseline", "assignment status observed", "task archived", "checkout removed", "checkout slimmed", "checkout processes stopped",
  "run processes stopped", "orphan process stopped", "process observation failed", "process witness settled", "branch deleted", "landed work cleaned up"];

/** The newest activity of a task's whole family, and whether something rules idle cleanup out for it. */
type IdleFact = { activeAt: string; blocked: boolean };
type IdleFacts = { byRef: Map<number, IdleFact>; byBranch: Map<string, IdleFact> };

/**
 * When each task family last saw a run, a person's act or a lease, read in one pass. A revision builds on what it
 * revises, so a family is idle together. `blocked`: an open run, an unreleased claim, a release gate, or a task only an
 * external tracker knows, in the family.
 */
function idleFacts(store: Store): IdleFacts {
  const db = store.handle;
  const refs = db.prepare(`SELECT r.id AS ref, r.external_id AS id, r.revision_of AS revision_of, t.state AS state, t.created_at AS created_at, t.updated_at AS updated_at,
      (SELECT MAX(s.candidate) FROM task_scope s WHERE s.task_id = r.external_id) AS candidate
    FROM task_ref r LEFT JOIN task t ON t.id = r.external_id AND r.backend = 'built-in'`).all();
  const parentOf = new Map(refs.filter(row => row["revision_of"] !== null).map(row => [String(row["id"]), String(row["revision_of"])]));
  const rootOf = (id: string): string => {
    const seen = new Set([id]);
    let root = id;
    for (let parent = parentOf.get(root); parent !== undefined && !seen.has(parent); parent = parentOf.get(root)) { seen.add(parent); root = parent; }
    return root;
  };
  const families = new Map<string, IdleFact>();
  const rootByRef = new Map<number, string>();
  const rootsById = new Map<string, string>();
  const note = (root: string | undefined, at: unknown, blocked = false) => {
    if (root === undefined) return;
    const fact = families.get(root) ?? { activeAt: "", blocked: false };
    if (typeof at === "string" && at > fact.activeAt) fact.activeAt = at;
    if (blocked) fact.blocked = true;
    families.set(root, fact);
  };
  for (const row of refs) {
    const id = String(row["id"]), root = rootOf(id);
    rootByRef.set(Number(row["ref"]), root);
    rootsById.set(id, root);
    note(root, row["created_at"]);
    note(root, row["updated_at"], row["state"] === null || row["candidate"] !== null);
  }
  const byTaskRef = (at: unknown, ref: unknown, blocked = false) => note(rootByRef.get(Number(ref)), at, blocked);
  const runRoot = new Map<number, string | undefined>();
  const branches: [string, string][] = [];
  for (const row of db.prepare("SELECT id, task_ref, branch, started_at, finished_at FROM run").all()) {
    const root = rootByRef.get(Number(row["task_ref"]));
    runRoot.set(Number(row["id"]), root);
    note(root, row["started_at"], row["finished_at"] === null);
    note(root, row["finished_at"]);
    if (root !== undefined && row["branch"] !== null) branches.push([String(row["branch"]), root]);
  }
  for (const row of db.prepare("SELECT task_ref, acquired_at, heartbeat_at, released_at FROM claim").all()) {
    for (const at of [row["acquired_at"], row["heartbeat_at"], row["released_at"]]) byTaskRef(at, row["task_ref"]);
    byTaskRef(null, row["task_ref"], row["released_at"] === null);
  }
  for (const row of db.prepare("SELECT task_ref, held_at AS at FROM hold UNION ALL SELECT task_ref, created_at FROM task_steer UNION ALL SELECT task_ref, at FROM task_act").all()) byTaskRef(row["at"], row["task_ref"]);
  for (const row of db.prepare("SELECT run, created_at AS at FROM run_note UNION ALL SELECT run, created_at FROM diff_comment UNION ALL SELECT run, created_at FROM decision UNION ALL SELECT run, answered_at FROM decision").all()) {
    note(runRoot.get(Number(row["run"])), row["at"]);
  }
  for (const row of db.prepare(`SELECT task_id, run_id, MAX(at) AS at FROM action_ledger WHERE (task_id IS NOT NULL OR run_id IS NOT NULL)
    AND action NOT IN (SELECT value FROM json_each(?)) GROUP BY task_id, run_id`).all(JSON.stringify(NOT_ACTIVITY))) {
    if (row["task_id"] !== null) note(rootsById.get(String(row["task_id"])), row["at"]);
    if (row["run_id"] !== null) note(runRoot.get(Number(row["run_id"])), row["at"]);
  }
  const byRef = new Map<number, IdleFact>();
  for (const [ref, root] of rootByRef) byRef.set(ref, families.get(root)!);
  // A branch answers for every family that used it: the newest activity and any block among them.
  const byBranch = new Map<string, IdleFact>();
  const share = (branch: string, root: string) => {
    const one = families.get(root)!, seen = byBranch.get(branch);
    byBranch.set(branch, seen === undefined ? { ...one } : { activeAt: seen.activeAt > one.activeAt ? seen.activeAt : one.activeAt, blocked: seen.blocked || one.blocked });
  };
  for (const row of refs) for (const branch of taskBranches(String(row["id"]))) share(branch, rootOf(String(row["id"])));
  for (const [branch, root] of branches) share(branch, root);
  return { byRef, byBranch };
}

/** The idle limit in days as it stands: null when idle cleanup is off (the limit, or automatic cleanup altogether). */
function idleDays(store: Store): number | null {
  return store.checkoutCleanup() === "never" ? null : IDLE_CHOICES.find(one => one.value === checkoutIdle(store))!.days;
}

/** When this checkout's task last saw activity, when that is past the limit and only its task's standing keeps it; else null. */
function idleSince(pool: WorktreePool, row: WorktreeRow, statuses: ReturnType<typeof taskStatuses>, facts: IdleFacts, days: number | null, now: Date): string | null {
  if (days === null || row.taskRef === null || row.branch === "unknown" || row.releasedAt === null || row.runner !== null || pool.inUse(row.path).held) return null;
  const keep = statusOf(row, statuses)?.keep;
  if (keep !== "waiting for review" && keep !== "task not finished") return null;
  const own = facts.byRef.get(row.taskRef), shared = facts.byBranch.get(row.branch);
  if (own === undefined || own.blocked || shared?.blocked === true) return null;
  const since = [own.activeAt, shared?.activeAt, row.createdAt, row.leasedAt, row.releasedAt].filter((one): one is string => typeof one === "string").sort().at(-1)!;
  return Date.parse(since) + days * DAY_MS <= now.getTime() ? since : null;
}

/** Every commit a task's runs recorded on this checkout or its branch: what `proveRecreatable` must find on a branch. */
function recordedHeads(store: Store, row: WorktreeRow): string[] {
  return store.handle.prepare("SELECT DISTINCT head_revision AS head FROM run WHERE (branch = ? OR worktree = ?) AND head_revision IS NOT NULL").all(row.branch, row.path).map(one => String(one["head"]));
}

/** Per-task and per-family facts for the sweep's narrow strong-proof reclaim of (a) recorded or cancelled plan folders
 * and (b) superseded versions' clean folders. Never runs while the task family has a live claim, queued attempt,
 * open run, active plan request, release candidate, or external-tracker-only task. */
type SweepFamily = {
  blocked: boolean;
  queuedRefs: Set<number>;
  approvedQueuedRefs: Set<number>;
  changedAt: string;
};
type SweepReclaimFacts = {
  planRecorded: Set<number>;
  cancelledPlan: Set<number>;
  superseded: Set<number>;
  familyByRef: Map<number, SweepFamily>;
  branchFamilies: Map<string, Set<SweepFamily>>;
  activeBranches: Set<string>;
};

function sweepReclaimFacts(store: Store, statuses: ReturnType<typeof taskStatuses>): SweepReclaimFacts {
  const db = store.handle;
  const refs = db.prepare(`SELECT r.id AS ref, r.external_id AS id, r.revision_of AS revision_of, r.plan AS plan,
      t.state AS state, t.created_at AS created_at, t.updated_at AS updated_at,
      EXISTS (SELECT 1 FROM task_scope s WHERE s.task_id = r.external_id) AS has_scope,
      (SELECT MAX(s.proposed_at) FROM task_scope s WHERE s.task_id = r.external_id) AS scope_at,
      EXISTS (SELECT 1 FROM task_scope s WHERE s.task_id = r.external_id AND s.approved_at IS NOT NULL AND s.approved_digest = s.digest) AS approved,
      (SELECT x.successor FROM task_replacement x WHERE x.task_ref = r.id) AS replaced_by,
      (SELECT x.at FROM task_replacement x WHERE x.task_ref = r.id) AS replaced_at,
      (SELECT MAX(s.candidate) FROM task_scope s WHERE s.task_id = r.external_id) AS candidate
    FROM task_ref r LEFT JOIN task t ON t.id = r.external_id AND r.backend = 'built-in'`).all();

  // Disjoint-set connecting revision_of and task_replacement lineages into one family.
  const uf = new Map<string, string>();
  const find = (x: string): string => {
    let cur = x;
    while (uf.has(cur) && uf.get(cur)! !== cur) cur = uf.get(cur)!;
    let p = x;
    while (p !== cur) { const next = uf.get(p) ?? cur; uf.set(p, cur); p = next; }
    if (!uf.has(cur)) uf.set(cur, cur);
    return cur;
  };
  const unite = (a: string, b: string) => {
    const ra = find(a), rb = find(b);
    if (ra !== rb) uf.set(rb, ra);
  };
  const parentOf = new Map<string, string>();
  for (const row of refs) {
    const id = String(row["id"]);
    find(id);
    if (row["revision_of"] !== null) {
      const parent = String(row["revision_of"]);
      parentOf.set(id, parent);
      unite(id, parent);
    }
    if (row["replaced_by"] !== null) unite(id, String(row["replaced_by"]));
  }

  const families = new Map<string, SweepFamily>();
  const familyOf = (id: string): SweepFamily => {
    const root = find(id);
    let fam = families.get(root);
    if (fam === undefined) {
      fam = { blocked: false, queuedRefs: new Set(), approvedQueuedRefs: new Set(), changedAt: "" };
      families.set(root, fam);
    }
    return fam;
  };
  const noteChanged = (fam: SweepFamily, at: unknown) => {
    if (typeof at === "string" && at > fam.changedAt) fam.changedAt = at;
  };

  // Revision chain roots + current revision (matching taskStatuses).
  const revRootOf = (id: string): string => {
    const seen = new Set([id]);
    let root = id;
    for (let p = parentOf.get(root); p !== undefined && !seen.has(p); p = parentOf.get(root)) { seen.add(p); root = p; }
    return root;
  };
  const newer = (a: Record<string, unknown>, b: Record<string, unknown>) =>
    String(a["created_at"] ?? "") > String(b["created_at"] ?? "") || (String(a["created_at"] ?? "") === String(b["created_at"] ?? "") && Number(a["ref"]) > Number(b["ref"]));
  const currentRev = new Map<string, Record<string, unknown>>();
  for (const row of refs) {
    const root = revRootOf(String(row["id"])), seen = currentRev.get(root);
    if (seen === undefined || newer(row, seen)) currentRev.set(root, row);
  }

  const familyByRef = new Map<number, SweepFamily>();
  const planRecorded = new Set<number>();
  const cancelledPlan = new Set<number>();
  const superseded = new Set<number>();
  for (const row of refs) {
    const ref = Number(row["ref"]), id = String(row["id"]);
    const state = row["state"] === null ? null : String(row["state"]);
    const plan = row["plan"] === null ? null : String(row["plan"]);
    const fam = familyOf(id);
    familyByRef.set(ref, fam);
    noteChanged(fam, row["created_at"]);
    noteChanged(fam, row["updated_at"]);
    noteChanged(fam, row["scope_at"]);
    noteChanged(fam, row["replaced_at"]);
    // A cancelled (or already built) task can no longer run a planner, so stale plan='requested' must not poison its family.
    const activePlanRequest = plan === "requested" && state !== "cancelled" && state !== "done";
    if (state === null || row["candidate"] !== null || state === "running" || activePlanRequest) fam.blocked = true;
    if (state === "queued") {
      fam.queuedRefs.add(ref);
      if (Number(row["approved"]) === 1) fam.approvedQueuedRefs.add(ref);
    }
    if (Number(row["has_scope"]) === 1 && (plan === "drafted" || (plan === null && state === "done"))) planRecorded.add(ref);
    if (state === "cancelled" && row["candidate"] === null) cancelledPlan.add(ref);
    if (row["candidate"] === null) {
      if (row["replaced_by"] !== null) {
        superseded.add(ref);
      } else {
        const cur = currentRev.get(revRootOf(id))!;
        const curStatus = statuses.byRef.get(Number(cur["ref"]));
        if (Number(cur["ref"]) !== ref && curStatus?.keep === null && curStatus.finishedAt !== null) {
          superseded.add(ref);
        }
      }
    }
  }

  // Live claims and open runs block the entire family.
  for (const row of db.prepare("SELECT task_ref FROM claim WHERE released_at IS NULL").all()) {
    const fam = familyByRef.get(Number(row["task_ref"]));
    if (fam !== undefined) fam.blocked = true;
  }
  const branchFamilies = new Map<string, Set<SweepFamily>>();
  const activeBranches = new Set<string>();
  const noteBranch = (branch: string, ref: number) => {
    const fam = familyByRef.get(ref);
    if (fam === undefined) return;
    let set = branchFamilies.get(branch);
    if (set === undefined) { set = new Set(); branchFamilies.set(branch, set); }
    set.add(fam);
    if (!superseded.has(ref)) activeBranches.add(branch);
  };
  for (const row of refs) {
    const ref = Number(row["ref"]);
    for (const branch of taskBranches(String(row["id"]))) noteBranch(branch, ref);
  }
  for (const row of db.prepare("SELECT task_ref, branch, finished_at FROM run").all()) {
    const ref = Number(row["task_ref"]);
    const fam = familyByRef.get(ref);
    if (row["finished_at"] === null) {
      if (fam !== undefined) fam.blocked = true;
    } else if (fam !== undefined) {
      noteChanged(fam, row["finished_at"]);
    }
    if (row["branch"] !== null) noteBranch(String(row["branch"]), ref);
  }
  return { planRecorded, cancelledPlan, superseded, familyByRef, branchFamilies, activeBranches };
}

type SweepReclaimTag = "plan recorded" | "cancelled plan" | "superseded";

/** Whether `row` may be reclaimed by the sweep's narrow strong-proof path for (a) a recorded or cancelled plan folder
 * or (b) a superseded version's clean folder; returns the ledger tag or null. */
function sweepReclaimReason(inUse: (path: string) => boolean, row: WorktreeRow, facts: SweepReclaimFacts): SweepReclaimTag | null {
  if (row.taskRef === null || row.branch === "unknown" || row.releasedAt === null || row.runner !== null || inUse(row.path)) return null;
  const own = facts.familyByRef.get(row.taskRef);
  if (own === undefined || own.blocked) return null;
  const touching = new Set<SweepFamily>([own, ...(facts.branchFamilies.get(row.branch) ?? [])]);
  for (const fam of touching) if (fam.blocked) return null;
  if (isPlanBranch(row.branch)) {
    const recorded = facts.planRecorded.has(row.taskRef);
    const cancelled = facts.cancelledPlan.has(row.taskRef);
    if (!recorded && !cancelled) return null;
    // Block if any task in the family has an approved queued build or any other sibling/revision task is queued.
    for (const fam of touching) {
      if (fam.approvedQueuedRefs.size > 0) return null;
      for (const qRef of fam.queuedRefs) if (qRef !== row.taskRef) return null;
    }
    return recorded ? "plan recorded" : "cancelled plan";
  }
  if (!facts.superseded.has(row.taskRef)) return null;
  if (facts.activeBranches.has(row.branch)) return null;
  for (const fam of touching) if (fam.queuedRefs.size > 0) return null;
  return "superseded";
}

/**
 * Cheap SQLite + stat check for whether eligible plan or superseded checkouts are waiting for the automatic sweep.
 * Performs zero git spawns; used by `storage-sweep-schedule.ts` to schedule reclaim sweeps without waiting a full day.
 */
export function sweepReclaimBacklog(store: Store, now: Date): { count: number; newestAt: number } {
  if (store.checkoutCleanup() === "never") return { count: 0, newestAt: 0 };
  const rows = store.listWorktrees().filter(row => row.releasedAt !== null && row.runner === null && existsSync(row.path));
  if (rows.length === 0) return { count: 0, newestAt: 0 };
  const statuses = taskStatuses(store, now);
  const facts = sweepReclaimFacts(store, statuses);
  const held = (path: string) => { try { return worktreeProcessOccupancy(path).held; } catch { requireAnswers(); return true; } };
  let count = 0;
  let newestAt = 0;
  for (const row of rows) {
    if (!isPlanBranch(row.branch) && (row.taskRef === null || !facts.superseded.has(row.taskRef))) continue;
    if (sweepReclaimReason(held, row, facts) === null) continue;
    count++;
    const rel = Date.parse(row.releasedAt ?? "");
    const famAt = Date.parse(facts.familyByRef.get(row.taskRef!)?.changedAt ?? "");
    const at = Math.max(Number.isFinite(rel) ? rel : 0, Number.isFinite(famAt) ? famAt : 0);
    if (at > newestAt) newestAt = at;
  }
  return { count, newestAt };
}

/** Why a checkout stays before anyone looks at its files, or null: it may go (as far as its task and the setting say). */
function keptFor(pool: WorktreePool, row: WorktreeRow, statuses: ReturnType<typeof taskStatuses>, now: Date, cleanup: CheckoutCleanup | "manual"): { why: KeepWhy | null; dueAt?: string; taskId: string | null } {
  const status = statusOf(row, statuses);
  const taskId = status?.taskId ?? null;
  if (quarantined(row.path)) return { why: "quarantined", taskId };
  if (row.releasedAt === null || row.runner !== null || pool.inUse(row.path).held) return { why: "in use", taskId };
  if (status !== undefined && status.keep !== null) return { why: status.keep, taskId, ...(status.dueAt === undefined ? {} : { dueAt: status.dueAt }) };
  if (cleanup === "manual") return { why: null, taskId };
  // A checkout no task names (adopted after a crash, say) has no task to finish: only a clean-up by hand takes it.
  if (status === undefined) return { why: "no task", taskId };
  if (cleanup === "finished") return { why: null, taskId };
  if (cleanup === "never") return { why: "cleanup is off", taskId };
  if (status.atOnce === true) return { why: null, taskId };
  const days = CLEANUP_CHOICES.find(one => one.value === cleanup)!.days!;
  const since = [status.finishedAt, row.releasedAt].filter((one): one is string => one !== null).sort().at(-1)!;
  const dueAt = new Date(Date.parse(since) + days * DAY_MS).toISOString();
  return dueAt > now.toISOString() ? { why: "not due yet", taskId, dueAt } : { why: null, taskId };
}

/** Why a checkout stays as a clean-up by hand reads it (in use, or its task not done with it), before its files; null: it may go. */
export function checkoutKeepWhy(pool: WorktreePool, row: WorktreeRow, statuses: ReturnType<typeof taskStatuses>, now: Date): KeepWhy | null {
  return keptFor(pool, row, statuses, now, "manual").why;
}

async function eachAtMost<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const at = next++; out[at] = await work(items[at]!); }
  }));
  return out;
}

/**
 * What a clean-up would remove now, how much space it would free, and what stays and why. `manual` is a clean-up by
 * hand (it doesn't wait for the setting); otherwise it is the worker's pass under the setting. Reads only.
 */
export async function checkoutPlan(
  store: Store,
  pool: WorktreePool,
  now: Date,
  options: { manual: boolean; repo?: string; sizes?: StorageSizes; budgetMs?: number; cacheOnly?: boolean },
): Promise<CheckoutPlan> {
  const startedAt = Date.now();
  const cleanup = store.checkoutCleanup();
  const rows = store.listWorktrees().filter(row => existsSync(row.path) && (options.repo === undefined || row.repo === options.repo));
  const recorded = new Set(rows.map(row => row.path));
  const held = heldCheckouts(pool.root).filter(one =>
    !recorded.has(one.path) && (options.repo === undefined || one.repo === options.repo));
  const paths = [...rows, ...held.filter(one => !one.missing)].map(row => row.path);
  const budgeted = options.budgetMs !== undefined || options.cacheOnly === true;
  let scanning = false;
  let sizes: Map<string, number>;
  if (options.sizes !== undefined || budgeted) {
    const sizeBudget = options.budgetMs === undefined ? undefined : options.budgetMs <= 0 ? 0 : Math.max(100, Math.floor(options.budgetMs * 0.4));
    const measured = await diskBytesCached(paths, {
      ...(options.sizes === undefined ? {} : { cache: options.sizes }),
      ...(sizeBudget === undefined ? {} : { budgetMs: sizeBudget }),
      ...(options.cacheOnly === true ? { cacheOnly: true } : {}),
    });
    sizes = measured.sizes;
    scanning = measured.scanning;
  } else {
    sizes = await diskBytesAsync(paths);
  }
  const inspectDeadline = options.budgetMs === undefined ? null : startedAt + options.budgetMs;
  const statuses = taskStatuses(store, now);
  const days = idleDays(store);
  const facts = idleFacts(store);
  const reclaimFacts = sweepReclaimFacts(store, statuses);
  const inUse = (path: string) => pool.inUse(path).held;
  const toCachedOutcome = (value: "clean" | KeepWhy): CachedInspectOutcome | null =>
    value === "clean" || value === "has changes" || value === "has commits" || value === "not on its branch" || value === "unreadable" ? value : null;
  const inspectRow = async (row: WorktreeRow, needRecreatable: boolean): Promise<{ outcome: "clean" | KeepWhy; deferred: false } | { outcome: null; deferred: true }> => {
    const heads = needRecreatable ? recordedHeads(store, row) : [];
    const headsKey = needRecreatable ? headsKeyOf(heads) : undefined;
    if (budgeted) {
      const hit = options.sizes?.cachedInspectOf(row.path, row, headsKey) ?? null;
      if (hit !== null && (!needRecreatable || hit.inspect !== "clean" || hit.recreatable !== undefined)) {
        if (!hit.upToDate) scanning = true;
        return { outcome: needRecreatable && hit.inspect === "clean" ? hit.recreatable! : hit.inspect, deferred: false };
      }
      if (options.cacheOnly === true || (inspectDeadline !== null && Date.now() >= inspectDeadline)) {
        scanning = true;
        return { outcome: null, deferred: true };
      }
      const deadline = inspectDeadline ?? Date.now() + 2_000;
      const bounds = { lockTimeoutMs: Math.min(200, Math.max(0, deadline - Date.now())), deadlineMs: deadline };
      const found = await pool.inspectBounded(row, bounds);
      if (found === "timed-out") { scanning = true; return { outcome: null, deferred: true }; }
      const cachedFound = toCachedOutcome(found);
      if (!needRecreatable || found !== "clean") {
        if (cachedFound !== null) options.sizes?.recordInspect(row.path, { releasedAt: row.releasedAt, branch: row.branch, inspect: cachedFound });
        return { outcome: found, deferred: false };
      }
      const proven = await pool.proveRecreatableBounded(row, heads, { lockTimeoutMs: Math.min(200, Math.max(0, deadline - Date.now())), deadlineMs: deadline });
      if (proven === "timed-out") { scanning = true; return { outcome: null, deferred: true }; }
      const cachedProven = toCachedOutcome(proven);
      if (cachedProven !== null) {
        options.sizes?.recordInspect(row.path, { releasedAt: row.releasedAt, branch: row.branch, inspect: "clean", recreatable: cachedProven, ...(headsKey === undefined ? {} : { headsKey }) });
      }
      return { outcome: proven, deferred: false };
    }
    const found = await pool.inspect(row.path);
    const cachedFound = toCachedOutcome(found);
    if (!needRecreatable || found !== "clean") {
      if (cachedFound !== null) options.sizes?.recordInspect(row.path, { releasedAt: row.releasedAt, branch: row.branch, inspect: cachedFound });
      return { outcome: found, deferred: false };
    }
    const proven = await pool.proveRecreatable(row, heads);
    const cachedProven = toCachedOutcome(proven);
    if (cachedProven !== null) {
      options.sizes?.recordInspect(row.path, { releasedAt: row.releasedAt, branch: row.branch, inspect: "clean", recreatable: cachedProven, ...(headsKey === undefined ? {} : { headsKey }) });
    }
    return { outcome: proven, deferred: false };
  };
  const concurrency = budgeted ? 1 : INSPECT_AT_ONCE;
  const items = await eachAtMost(rows, concurrency, async (row): Promise<CheckoutItem> => {
    const kept = keptFor(pool, row, statuses, now, options.manual ? "manual" : cleanup);
    let why = kept.why;
    if (why === "quarantined") return { path: row.path, repo: row.repo, branch: row.branch, taskId: kept.taskId, bytes: sizes.get(row.path) ?? 0, releasedAt: row.releasedAt, why };
    const isGuardedPool = isPlanBranch(row.branch) || (row.taskRef !== null && reclaimFacts.superseded.has(row.taskRef));
    if (isGuardedPool) {
      if (cleanup === "never") {
        why = kept.why ?? "cleanup is off";
      } else {
        const reclaimReason = sweepReclaimReason(inUse, row, reclaimFacts);
        if (reclaimReason === null) {
          why = kept.why ?? "task not finished";
        } else {
          const checked = await inspectRow(row, true);
          why = checked.deferred ? (kept.why ?? "not due yet") : (checked.outcome === "clean" ? null : checked.outcome);
        }
      }
      return { path: row.path, repo: row.repo, branch: row.branch, taskId: kept.taskId, bytes: sizes.get(row.path) ?? 0, releasedAt: row.releasedAt, why,
        ...(kept.dueAt === undefined ? {} : { dueAt: kept.dueAt }) };
    }
    if (why === null) {
      const checked = await inspectRow(row, false);
      why = checked.deferred ? "not due yet" : (checked.outcome === "clean" ? null : checked.outcome);
    }
    const since = kept.why === null ? null : idleSince(pool, row, statuses, facts, days, now);
    if (since !== null) {
      const checked = await inspectRow(row, true);
      if (!checked.deferred) {
        why = checked.outcome !== "clean" ? checked.outcome : options.manual ? "idle" : null;
      }
    }
    const mergedRun = why === null && since === null ? statusOf(row, statuses)?.mergedRun : undefined;
    return { path: row.path, repo: row.repo, branch: row.branch, taskId: kept.taskId, bytes: sizes.get(row.path) ?? 0, releasedAt: row.releasedAt, why,
      ...(kept.dueAt === undefined ? {} : { dueAt: kept.dueAt }), ...(since === null ? {} : { idleSince: since }), ...(mergedRun === undefined ? {} : { mergedRun }) };
  });
  for (const one of held) {
    items.push({ ...one, taskId: null, bytes: sizes.get(one.path) ?? 0, releasedAt: null, why: "quarantined" });
  }
  const go = items.filter(one => one.why === null).sort((a, b) => b.bytes - a.bytes);
  const stay = items.filter(one => one.why !== null).sort((a, b) => (a.why ?? "").localeCompare(b.why ?? "") || b.bytes - a.bytes);
  const idle = items.filter(one => one.idleSince !== undefined && (one.why === null || one.why === "idle"));
  return {
    at: now.toISOString(), cleanup, idle: checkoutIdle(store), manual: options.manual, go, stay,
    count: items.length, totalBytes: items.reduce((sum, one) => sum + one.bytes, 0), freeBytes: go.reduce((sum, one) => sum + one.bytes, 0),
    waitingReview: stay.filter(one => one.why === "waiting for review").length, withChanges: stay.filter(one => one.why === "has changes").length,
    idleCount: idle.length, idleBytes: idle.reduce((sum, one) => sum + one.bytes, 0),
    ...(scanning ? { scanning: true } : {}),
  };
}

/**
 * Populate `cache` with read-only git inspection and recreatability results for every checkout that `toolroll storage`
 * would otherwise have to inspect inline. Run from the single-flight background `toolroll storage scan`.
 */
export async function populateCheckoutInspectCache(
  store: Store,
  pool: WorktreePool,
  now: Date,
  cache: StorageSizes,
  options: { concurrency?: number; save?: () => void } = {},
): Promise<number> {
  const cleanup = store.checkoutCleanup();
  const rows = store.listWorktrees().filter(row => existsSync(row.path));
  if (rows.length === 0) return 0;
  const statuses = taskStatuses(store, now);
  const days = idleDays(store);
  const facts = idleFacts(store);
  const reclaimFacts = sweepReclaimFacts(store, statuses);
  const inUse = (path: string) => pool.inUse(path).held;
  const targets: { row: WorktreeRow; needRecreatable: boolean; heads: string[]; headsKey?: string }[] = [];
  for (const row of rows) {
    const isGuardedPool = isPlanBranch(row.branch) || (row.taskRef !== null && reclaimFacts.superseded.has(row.taskRef));
    let needInspect = false;
    let needRecreatable = false;
    if (isGuardedPool) {
      if (cleanup !== "never" && sweepReclaimReason(inUse, row, reclaimFacts) !== null) {
        needInspect = true;
        needRecreatable = true;
      }
    } else {
      const kept = keptFor(pool, row, statuses, now, "manual");
      if (kept.why === null) {
        needInspect = true;
      } else if (idleSince(pool, row, statuses, facts, days, now) !== null) {
        needInspect = true;
        needRecreatable = true;
      }
    }
    if (!needInspect) continue;
    const heads = needRecreatable ? recordedHeads(store, row) : [];
    const headsKey = needRecreatable ? headsKeyOf(heads) : undefined;
    const hit = cache.cachedInspectOf(row.path, row, headsKey);
    if (hit !== null && hit.upToDate) continue;
    targets.push({ row, needRecreatable, heads, ...(headsKey === undefined ? {} : { headsKey }) });
  }
  if (targets.length === 0) return 0;
  let inspected = 0;
  const toCachedOutcome = (value: "clean" | KeepWhy): CachedInspectOutcome | null =>
    value === "clean" || value === "has changes" || value === "has commits" || value === "not on its branch" || value === "unreadable" ? value : null;
  await eachAtMost(targets, options.concurrency ?? 2, async target => {
    const found = await pool.inspect(target.row.path);
    const cachedFound = toCachedOutcome(found);
    if (cachedFound === null) return;
    if (!target.needRecreatable || found !== "clean") {
      cache.recordInspect(target.row.path, { releasedAt: target.row.releasedAt, branch: target.row.branch, inspect: cachedFound });
    } else {
      const proven = await pool.proveRecreatable(target.row, target.heads);
      const cachedProven = toCachedOutcome(proven);
      if (cachedProven === null) return;
      cache.recordInspect(target.row.path, {
        releasedAt: target.row.releasedAt,
        branch: target.row.branch,
        inspect: "clean",
        recreatable: cachedProven,
        ...(target.headsKey === undefined ? {} : { headsKey: target.headsKey }),
      });
    }
    inspected++;
    if (inspected % 20 === 0) options.save?.();
  });
  return inspected;
}

/** Names exactly what a preview would remove, so a confirmation removes that and nothing else. */
export function previewDigest(plan: Pick<CheckoutPlan, "go">): string {
  return createHash("sha256").update(plan.go.map(one => one.path).sort().join("\u0000"), "utf8").digest("hex").slice(0, 32);
}

/** An unreadable OS process list cannot prove a checkout is unoccupied. */
function checkoutOccupied(path: string): boolean {
  try { return processesInStrict([path]).size > 0; } catch { return true; }
}

export type CleanResult = { removed: CheckoutItem[]; kept: { path: string; why: KeepWhy }[]; freed: number;
  /** The worker's pass stopped at AUTO_MAX: more may be due, and the sweep comes back an hour later. */
  more?: boolean };

/**
 * Remove what may go: the worker's pass (`manual` false: under the setting, at most AUTO_MAX, one repository) or a
 * clean-up by hand (no cap, every repository). Each checkout is asked again right before it goes; each removal is in
 * the ledger. Idle checkouts go only with `idle`, the storage sweep's child (never the service's own pass, whose git
 * and du must not hold up its heartbeats): each is judged again from a fresh read of its task and its family's
 * activity, `spare` (live work), the OS's list of what runs in the folder, and `proveRecreatable`, inside its reservation.
 */
export async function cleanCheckouts(store: Store, pool: WorktreePool, now: () => Date, options: { manual: boolean; actor: string; repo?: string; only?: ReadonlySet<string>; spare?: (path: string) => boolean;
  /** The one-time pass (`cleanFinishedOnce`): every previewed checkout, not AUTO_MAX of them. */
  uncapped?: boolean;
  /** Wall-clock budget after which no new checkout removals start (sets `more: true`). */
  budgetMs?: number;
  /** The storage sweep's child only: idle checkouts go too. `occupied` asks the OS whether any process works in a folder. */
  idle?: { occupied: (path: string) => boolean };
  /** Storage sweep child only: when free disk space drops below `thresholdBytes`, remove eligible clean saved checkouts oldest-first until above threshold. */
  lowDisk?: { thresholdBytes: number; freeBytes: () => Promise<number | null> } }): Promise<CleanResult> {
  const cleanup = store.checkoutCleanup();
  if (!options.manual && cleanup === "never") return { removed: [], kept: [], freed: 0 };
  // `only`: the checkouts a person saw in the preview; nothing they didn't see goes.
  const rows = store.listWorktrees().filter(row => (options.repo === undefined || row.repo === options.repo) && (options.only === undefined || options.only.has(row.path)) && existsSync(row.path));
  if (!rows.length && options.lowDisk === undefined) return { removed: [], kept: [], freed: 0 };
  let statuses = taskStatuses(store, now());
  const days = options.idle === undefined ? null : idleDays(store);
  const lowDiskActive = !options.manual && options.lowDisk !== undefined && options.lowDisk.thresholdBytes > 0;
  let facts: IdleFacts = days === null && !lowDiskActive ? { byRef: new Map(), byBranch: new Map() } : idleFacts(store);
  const occupied = options.idle?.occupied ?? (options.manual || lowDiskActive ? checkoutOccupied : undefined);
  const allowSweepReclaim = occupied !== undefined && cleanup !== "never";
  let reclaimFacts = sweepReclaimFacts(store, statuses);
  const inUse = (path: string) => pool.inUse(path).held;
  const deadline = options.budgetMs === undefined ? null : Date.now() + options.budgetMs;
  let hitBudget = false;
  // Checkouts going through the strong-proof + OS-occupancy sweep path: idle, recorded/cancelled plan folders, and superseded versions.
  const idle = new Map<string, string>();
  const reclaim = new Map<string, SweepReclaimTag>();
  const mayGo = (row: WorktreeRow): boolean => {
    idle.delete(row.path);
    reclaim.delete(row.path);
    // Plan and superseded folders never use ordinary cleanup, even when its retention has elapsed.
    // A blocked family must not fall through to idle cleanup either.
    if (isPlanBranch(row.branch) || (row.taskRef !== null && reclaimFacts.superseded.has(row.taskRef))) {
      if (!allowSweepReclaim) return false;
      const reason = sweepReclaimReason(inUse, row, reclaimFacts);
      if (reason === null) return false;
      reclaim.set(row.path, reason);
      return options.spare?.(row.path) !== true;
    }
    if (keptFor(pool, row, statuses, now(), options.manual ? "manual" : cleanup).why === null) return options.spare?.(row.path) !== true;
    const since = idleSince(pool, row, statuses, facts, days, now());
    if (since === null) return false;
    idle.set(row.path, since);
    return options.spare?.(row.path) !== true;
  };
  const refresh = () => {
    statuses = taskStatuses(store, now());
    if (days !== null || lowDiskActive) facts = idleFacts(store);
    reclaimFacts = sweepReclaimFacts(store, statuses);
  };
  const sizes = new Map<string, number>();
  const wanted = (row: WorktreeRow, fresh: boolean): boolean => {
    // Right before a checkout goes, where its task stands is read afresh, and its cached size taken for the ledger
    // without awaiting a disk walk. `spare`: live work uses it (storage-sweep.ts), asked at both looks.
    if (fresh) {
      refresh();
    } else if (deadline !== null && Date.now() >= deadline) {
      if (mayGo(row)) hitBudget = true;
      return false;
    }
    const go = mayGo(row);
    if (go && fresh) {
      sizes.set(row.path, storageSizes.sizeOf(row.path) ?? 0);
      refresh();
      return mayGo(row) && !((idle.has(row.path) || reclaim.has(row.path)) && occupied?.(row.path) === true);
    }
    return go;
  };
  const proof = async (row: WorktreeRow) => (idle.has(row.path) || reclaim.has(row.path)) ? pool.proveRecreatable(row, recordedHeads(store, row)) : "clean" as const;
  // Final synchronous re-check AFTER all awaited proofs and Git inspections, immediately before removal, under the same reservation.
  const finalCheck = (latest: WorktreeRow): boolean => {
    refresh();
    return mayGo(latest) && !((idle.has(latest.path) || reclaim.has(latest.path)) && occupied?.(latest.path) === true);
  };
  const max = options.manual || options.uncapped === true ? Infinity : AUTO_MAX;
  const pruned = await pool.prune(rows, wanted, max, undefined, proof, finalCheck);
  const removed: CheckoutItem[] = [];
  for (const row of pruned.removed) {
    const taskId = row.taskRef === null ? null : store.externalIdFor(row.taskRef);
    const bytes = sizes.get(row.path) ?? 0;
    const since = idle.get(row.path);
    const reason = reclaim.get(row.path);
    storageSizes.forget([row.path]);
    removed.push({ path: row.path, repo: row.repo, branch: row.branch, taskId, bytes, releasedAt: row.releasedAt, why: null, ...(since === undefined ? {} : { idleSince: since }) });
    const whyTag = since !== undefined ? `idle since ${since.slice(0, 10)}, ` : reason !== undefined ? `${reason}, ` : "";
    store.recordAction({ at: now().toISOString(), actor: options.actor, repo: row.repo, taskId, runId: null, action: "checkout removed", outcome: "removed",
      source: options.manual ? "request" : "work", detail: `${basename(row.path)} (${whyTag}released ${row.releasedAt?.slice(0, 10) ?? "?"}, about ${bytesWords(bytes)}); branch ${row.branch} kept` });
  }
  const kept: { path: string; why: KeepWhy }[] = [...pruned.kept];
  if (lowDiskActive && options.lowDisk !== undefined) {
    const { thresholdBytes, freeBytes } = options.lowDisk;
    let free = await freeBytes();
    if (free !== null && free < thresholdBytes) {
      // Evict regenerable clean warm standby slots FIRST before touching any saved task checkouts.
      const warmEvicted = await evictWarmPool(pool, now(), {
        ...(options.repo === undefined ? {} : { repo: options.repo }),
        lowDisk: { thresholdBytes, freeBytes },
        ...(options.spare === undefined ? {} : { spare: options.spare }),
        ...(occupied === undefined ? {} : { occupied }),
      });
      if (warmEvicted.removed.length > 0) free = await freeBytes();
    }
    if (free !== null && free < thresholdBytes) {
      const lowDiskEligibleSince = (row: WorktreeRow): string | null => {
        if (row.taskRef === null || row.branch === "unknown" || row.releasedAt === null || row.runner !== null || inUse(row.path)) return null;
        if (isPlanBranch(row.branch) || reclaimFacts.superseded.has(row.taskRef)) {
          if (!allowSweepReclaim || sweepReclaimReason(inUse, row, reclaimFacts) === null) return null;
        } else {
          const keep = statusOf(row, statuses)?.keep;
          if (keep !== null && keep !== "waiting for review" && keep !== "task not finished") return null;
        }
        const own = facts.byRef.get(row.taskRef), shared = facts.byBranch.get(row.branch);
        if (own === undefined || own.blocked || shared?.blocked === true) return null;
        return [own.activeAt, shared?.activeAt, row.createdAt, row.leasedAt, row.releasedAt]
          .filter((one): one is string => typeof one === "string")
          .sort()
          .at(-1) ?? row.releasedAt;
      };
      const tried = new Set<string>([...removed.map(one => one.path), ...kept.map(one => one.path)]);
      refresh();
      const candidates = rows
        .filter(row => !tried.has(row.path) && existsSync(row.path))
        .map(row => ({ row, since: lowDiskEligibleSince(row) }))
        .filter((one): one is { row: WorktreeRow; since: string } => one.since !== null)
        .sort((a, b) => a.since.localeCompare(b.since) || (a.row.releasedAt ?? "").localeCompare(b.row.releasedAt ?? "") || a.row.path.localeCompare(b.row.path));
      for (const { row } of candidates) {
        if (free === null || free >= thresholdBytes) break;
        if (deadline !== null && Date.now() >= deadline) { hitBudget = true; break; }
        const lowDiskWanted = (r: WorktreeRow, recheck: boolean): boolean => {
          if (recheck) refresh();
          const ok = lowDiskEligibleSince(r) !== null && options.spare?.(r.path) !== true;
          if (!ok) return false;
          if (recheck) {
            sizes.set(r.path, storageSizes.sizeOf(r.path) ?? 0);
            refresh();
            return lowDiskEligibleSince(r) !== null && options.spare?.(r.path) !== true && occupied?.(r.path) !== true;
          }
          return true;
        };
        const lowDiskProof = async (r: WorktreeRow) => pool.proveRecreatable(r, recordedHeads(store, r));
        const lowDiskFinal = (latest: WorktreeRow): boolean => {
          refresh();
          return lowDiskEligibleSince(latest) !== null && options.spare?.(latest.path) !== true && occupied?.(latest.path) !== true;
        };
        const one = await pool.prune([row], lowDiskWanted, 1, undefined, lowDiskProof, lowDiskFinal);
        for (const k of one.kept) kept.push(k);
        for (const gone of one.removed) {
          const taskId = gone.taskRef === null ? null : store.externalIdFor(gone.taskRef);
          const bytes = sizes.get(gone.path) ?? 0;
          storageSizes.forget([gone.path]);
          removed.push({ path: gone.path, repo: gone.repo, branch: gone.branch, taskId, bytes, releasedAt: gone.releasedAt, why: null });
          store.recordAction({
            at: now().toISOString(), actor: options.actor, repo: gone.repo, taskId, runId: null,
            action: "checkout removed", outcome: "removed", source: "work",
            detail: `${basename(gone.path)} (low disk < ${bytesWords(thresholdBytes)}, released ${gone.releasedAt?.slice(0, 10) ?? "?"}, about ${bytesWords(bytes)}); branch ${gone.branch} kept`,
          });
        }
        if (one.removed.length > 0) free = await freeBytes();
      }
    }
  }
  return { removed, kept, freed: removed.reduce((sum, one) => sum + one.bytes, 0), ...(pruned.removed.length >= max || hitBudget ? { more: true } : {}) };
}

/** The once-marker: the ledger entry the one-time pass writes when it is done. */
export const ONCE_ACTION = "finished checkouts cleaned once";
/** Its inventory sits beside the database, named after it (`orders.db.checkout-cleanup-once.json`). */
const ONCE_SUFFIX = ".checkout-cleanup-once.json";
/** Passes in which git refused (or couldn't read) a previewed checkout; the last one finishes and keeps it, with why. */
export const ONCE_ATTEMPTS = 3;

export type OnceItem = { path: string; taskId: string | null; bytes: number; why?: KeepWhy; words?: string; mergedRun?: number };
/** The one-time pass's saved preview (`go`, `stay`), and once done, what it removed and kept and why. */
export type OnceInventory = { version: 1; previewAt: string; cleanup: CheckoutCleanup; go: OnceItem[]; stay: OnceItem[];
  /** The database it belongs to (its resolved path): an inventory naming another database is not this one's. */
  database?: string;
  /** Nothing was looked at, and why (automatic cleanup is off). The pass runs on a later sweep. */
  skipped?: string;
  /** Passes that ended with a previewed checkout git refused or couldn't read. Below ONCE_ATTEMPTS, a later pass retries. */
  attempts?: number;
  /** Before `doneAt`, `removed` is what earlier passes removed. */
  doneAt?: string; removed?: OnceItem[]; kept?: OnceItem[] };
export type OnceResult = { ran: boolean; skipped?: string;
  /** Another process holds the pass right now: nothing was looked at. */
  busy?: boolean;
  /** Git refused (or couldn't read) a previewed checkout: progress is saved, no marker, a later pass retries. */
  partial?: boolean;
  removed: OnceItem[]; kept: OnceItem[]; freed: number; failed: number; file: string | null };

/** A database file's resolved path (symlinks followed), whichever way it was named. */
export function onceDatabase(databaseFile: string): string {
  const full = resolve(databaseFile);
  try { return realpathSync(full); } catch { /* not created yet */ }
  try { return join(realpathSync(dirname(full)), basename(full)); } catch { return full; }
}

/** The one-time pass's inventory for this database: beside it and named after it, so each database in a folder has its own. */
export function onceFileFor(databaseFile: string): string {
  const database = onceDatabase(databaseFile);
  return join(dirname(database), `${basename(database)}${ONCE_SUFFIX}`);
}

/** The saved inventory at `file` for this database, or null when there is none, it can't be read, or it is another database's. */
export function readOnceInventory(file: string, databaseFile: string): OnceInventory | null {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as OnceInventory;
    return parsed?.version === 1 && Array.isArray(parsed.go) && Array.isArray(parsed.stay) && parsed.database === onceDatabase(databaseFile) ? parsed : null;
  } catch { return null; }
}

function writeOnceInventory(file: string, inventory: OnceInventory): void {
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(inventory, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, file);
}

/**
 * The one-time pass's lock for this inventory (`<file>.lock.sqlite`): the service's sweep and `storage clean --finished
 * --yes` never run the pass together. The OS lets it go when its process dies. Null while another process holds it.
 */
function onceLock(file: string): { release(): void } | null {
  try { return acquireDeploymentLock(file, 0); } catch (error) {
    const code = ((error as { cause?: { errcode?: unknown } }).cause)?.errcode;
    // SQLITE_BUSY or SQLITE_LOCKED (extended codes keep the low byte): someone else holds it.
    if (typeof code === "number" && ((code & 0xff) === 5 || (code & 0xff) === 6)) return null;
    throw new Error(`The one-time clean-up couldn't take its lock beside ${file}.`, { cause: error });
  }
}

/** Whether the one-time pass is done (its ledger entry). */
export function finishedOnceDone(store: Store): boolean {
  return store.handle.prepare("SELECT 1 AS hit FROM action_ledger WHERE action = ? LIMIT 1").get(ONCE_ACTION) !== undefined;
}

/** This store's database file, or null for a database in memory. */
function databaseOf(store: Store): string | null {
  const main = store.handle.prepare("PRAGMA database_list").all().find(row => row["name"] === "main");
  return typeof main?.["file"] === "string" && main["file"] !== "" ? main["file"] : null;
}

/** Its inventory beside this store's database, or null for a database in memory. */
function onceFileOf(store: Store): string | null {
  const database = databaseOf(store);
  return database === null ? null : onceFileFor(database);
}

/**
 * Whether the one-time pass is owed and nothing has started it: no ledger marker, automatic cleanup on, and no saved
 * preview (one saved as skipped while cleanup was off doesn't count). The service's first pass then starts the storage
 * sweep at once (storage-sweep-schedule.ts). Once a preview is saved (the sweep, or `toolroll storage clean
 * --finished`), a regular sweep carries it on, a pass that git refused part of too.
 */
export function finishedOnceOwed(store: Store, file: string | null = onceFileOf(store)): boolean {
  const database = databaseOf(store);
  if (file === null || database === null || finishedOnceDone(store) || store.checkoutCleanup() === "never") return false;
  const saved = readOnceInventory(file, database);
  return saved === null || (saved.skipped !== undefined && saved.doneAt === undefined);
}

const onceItem = (one: CheckoutItem): OnceItem => ({ path: one.path, taskId: one.taskId, bytes: one.bytes, ...(one.why === null ? {} : { why: one.why, words: whyWords(one) }),
  ...(one.mergedRun === undefined ? {} : { mergedRun: one.mergedRun }) });

/** The one-time pass's preview, worked out now and saved at `file`. */
async function savePreview(store: Store, pool: WorktreePool, now: Date, file: string, database: string): Promise<OnceInventory> {
  const plan = await checkoutPlan(store, pool, now, { manual: false });
  // Idle checkouts are the regular pass's, with its own proof: not this one's.
  const preview: OnceInventory = { version: 1, previewAt: plan.at, cleanup: store.checkoutCleanup(), database: onceDatabase(database),
    go: plan.go.filter(one => one.idleSince === undefined).map(onceItem), stay: plan.stay.filter(one => one.why !== "idle").map(onceItem) };
  writeOnceInventory(file, preview);
  return preview;
}

/** What the one-time pass would do (`toolroll storage clean --finished`), removing nothing. */
export type OncePreview =
  | { state: "done"; inventory: OnceInventory | null }
  | { state: "skipped"; skipped: string }
  | { state: "busy" }
  | { state: "preview"; inventory: OnceInventory; resumed: boolean };

/**
 * The one-time pass's preview, saved at `file` so its run removes exactly what it names: the preview saved already
 * (a pass that stopped part way, or an earlier preview; only what is still there) when there is one, else one worked
 * out now. Done, it is the saved inventory of what was removed and kept; with automatic cleanup off it looks at nothing.
 */
export async function previewFinishedOnce(store: Store, pool: WorktreePool, now: Date, file: string): Promise<OncePreview> {
  const database = databaseOf(store);
  if (database === null) return { state: "skipped", skipped: "the database is in memory" };
  const known = (): OncePreview | null => {
    const saved = readOnceInventory(file, database);
    if (finishedOnceDone(store) || saved?.doneAt !== undefined) return { state: "done", inventory: saved?.doneAt === undefined ? null : saved };
    if (store.checkoutCleanup() === "never") return { state: "skipped", skipped: whyWords({ why: "cleanup is off" }) };
    if (saved !== null && saved.skipped === undefined) return { state: "preview", inventory: { ...saved, go: saved.go.filter(one => existsSync(one.path)) }, resumed: true };
    return null;
  };
  const saved = known();
  if (saved !== null) return saved;
  const lock = onceLock(file);
  if (lock === null) return { state: "busy" };
  try { return known() ?? { state: "preview", inventory: await savePreview(store, pool, now, file, database), resumed: false }; } finally { lock.release(); }
}

/**
 * The one-time clean-up of the finished tasks' checkouts left behind before the rule counted archived, merged and
 * superseded results as finished (storage sweep's child, once). It saves its preview first (what goes, and what stays
 * and why) beside the database, then removes exactly the previewed checkouts through `cleanCheckouts`, with no AUTO_MAX
 * cap and still under the cleanup setting: each is asked again right before it goes, and one with changes, commits on
 * no branch or in use stays. Then it saves what was removed and what was kept, with why, and writes its ledger entry,
 * the marker that it never runs again. Interrupted after the preview, the next sweep carries on from the saved preview
 * and removes nothing else; a previewed checkout already gone counts as removed. When git refuses (or can't read) a
 * previewed checkout, it saves its progress without the marker and a later pass retries, up to ONCE_ATTEMPTS passes.
 * With automatic cleanup off it looks at nothing, says so in the file, and waits. One process at a time runs it for a
 * database (`onceLock`); another finds it busy and leaves it.
 */
export async function cleanFinishedOnce(store: Store, pool: WorktreePool, now: () => Date, options: { actor: string; file?: string; spare?: (path: string) => boolean; occupied?: (path: string) => boolean }): Promise<OnceResult> {
  const database = databaseOf(store);
  const file = options.file ?? (database === null ? null : onceFileFor(database));
  const nothing = (skipped?: string): OnceResult => ({ ran: false, ...(skipped === undefined ? {} : { skipped }), removed: [], kept: [], freed: 0, failed: 0, file });
  if (file === null || database === null) return nothing("the database is in memory");
  const lock = onceLock(file);
  if (lock === null) return { ...nothing(), busy: true };
  try {
    // Read under the lock: a pass that just finished elsewhere has written its marker and inventory.
    if (finishedOnceDone(store)) return nothing();
    const saved = readOnceInventory(file, database);
    const cleanup = store.checkoutCleanup();
    const record = (inventory: OnceInventory) => {
      const removed = inventory.removed ?? [], kept = inventory.kept ?? [];
      const bytes = removed.reduce((sum, one) => sum + one.bytes, 0);
      const changes = kept.filter(one => one.why === "has changes").length;
      store.recordAction({ at: inventory.doneAt ?? now().toISOString(), actor: options.actor, repo: null, taskId: null, runId: null, action: ONCE_ACTION,
        outcome: removed.length > 0 ? "removed" : "nothing due", source: "policy",
        detail: `Removed ${removed.length} finished task folder${removed.length === 1 ? "" : "s"}${bytes > 0 ? ` (about ${bytesWords(bytes)})` : ""}; kept ${kept.length}${changes > 0 ? ` (${changes} with changes)` : ""}; branches kept. The full list, with why each stayed: ${file}` });
    };
    // Done, but the ledger entry didn't make it: write it, remove nothing.
    if (saved?.doneAt !== undefined) { record(saved); return nothing(); }
    const resumed = saved !== null && saved.skipped === undefined ? saved : null;
    if (cleanup === "never") {
      if (resumed === null) writeOnceInventory(file, { version: 1, previewAt: now().toISOString(), cleanup, database: onceDatabase(database), go: [], stay: [], skipped: whyWords({ why: "cleanup is off" }) });
      return nothing(whyWords({ why: "cleanup is off" }));
    }
    const preview = resumed ?? await savePreview(store, pool, now(), file, database);
    const previewed = new Map(preview.go.map(one => [one.path, one]));
    const occupied = options.occupied ?? checkoutOccupied;
    const done = await cleanCheckouts(store, pool, now, { manual: false, actor: options.actor, idle: { occupied }, only: new Set(previewed.keys()), uncapped: true, ...(options.spare === undefined ? {} : { spare: options.spare }) });
    // What earlier passes removed (one git refused part of), then this pass's.
    const removed: OnceItem[] = [...(preview.removed ?? [])];
    for (const one of done.removed) {
      const merged = previewed.get(one.path)?.mergedRun;
      removed.push({ path: one.path, taskId: one.taskId, bytes: one.bytes, ...(merged === undefined ? {} : { mergedRun: merged }) });
    }
    const kept: OnceItem[] = done.kept.map(one => ({ path: one.path, taskId: previewed.get(one.path)?.taskId ?? null, bytes: previewed.get(one.path)?.bytes ?? 0, why: one.why, words: whyWords({ why: one.why }) }));
    const settled = new Set([...removed, ...kept].map(one => one.path));
    const statuses = taskStatuses(store, now());
    for (const one of preview.go) {
      if (settled.has(one.path)) continue;
      // Previewed and already gone (a pass stopped after removing it, before saving): it was removed, at its previewed size.
      if (!existsSync(one.path)) { removed.push({ path: one.path, taskId: one.taskId, bytes: one.bytes, ...(one.mergedRun === undefined ? {} : { mergedRun: one.mergedRun }) }); continue; }
      // Previewed, but neither removed nor refused for its files: where its task stands now says why (in use, a task back at work).
      const row = store.getWorktree(one.path);
      const kept1 = row === null ? null : keptFor(pool, row, statuses, now(), cleanup);
      const why: KeepWhy = kept1?.why ?? "in use";
      kept.push({ ...one, why, words: whyWords({ why, ...(kept1?.dueAt === undefined ? {} : { dueAt: kept1.dueAt }) }) });
    }
    const freed = removed.reduce((sum, one) => sum + one.bytes, 0);
    const retry = kept.filter(one => one.why === "git refused" || one.why === "unreadable").length;
    const attempts = (preview.attempts ?? 0) + (retry > 0 ? 1 : 0);
    const { doneAt: _doneAt, removed: _removed, kept: _kept, ...base } = preview;
    if (retry > 0 && attempts < ONCE_ATTEMPTS) {
      // Not done: progress saved, no marker. The next sweep (or --yes) retries what is still there.
      const progress: OnceInventory = { ...base, database: onceDatabase(database), attempts, removed, kept: [...kept, ...preview.stay] };
      writeOnceInventory(file, progress);
      return { ran: true, partial: true, removed, kept: progress.kept!, freed, failed: retry, file };
    }
    const inventory: OnceInventory = { ...base, database: onceDatabase(database), ...(attempts > 0 ? { attempts } : {}), doneAt: now().toISOString(), removed, kept: [...kept, ...preview.stay] };
    writeOnceInventory(file, inventory);
    record(inventory);
    return { ran: true, removed, kept: inventory.kept!, freed, failed: done.kept.filter(one => one.why === "git refused").length, file };
  } finally { lock.release(); }
}

export type SlimResult = { slimmed: { path: string; taskId: string | null; dropped: string[]; bytes: number }[] };

/** Checkouts this process already looked at since they were let go (path and release time): looked at once. */
const looked = new Set<string>();

/**
 * A kept checkout (its result waiting for review, or with changes) drops its dependencies and build output once its
 * run has ended; the next run's setup restores them (node_modules only goes where the project has a setup to restore
 * it). Never one in use or a release candidate (a deploy installs from it). Each in the ledger.
 */
export async function slimKeptCheckouts(store: Store, pool: WorktreePool, now: () => Date, options: { actor: string; repo?: string;
  /** Start no new checkout after this long: the ones not looked at yet are the next pass's (reconcile's bound). */
  budgetMs?: number }): Promise<SlimResult> {
  const rows = store.listWorktrees().filter(row => row.releasedAt !== null && row.runner === null && (options.repo === undefined || row.repo === options.repo)
    && !looked.has(`${row.path}\u0000${row.releasedAt}`) && existsSync(row.path));
  const slimmed: SlimResult["slimmed"] = [];
  if (rows.length === 0) return { slimmed };
  const keptAs = (row: WorktreeRow) => keptFor(pool, row, taskStatuses(store, now()), now(), "manual");
  const statuses = taskStatuses(store, now());
  const started = performance.now();
  // Hundreds of checkouts, each read with git: the loop gets a turn between them (loop-yield.ts).
  const slice = loopSlicer();
  for (const row of rows) {
    if (options.budgetMs !== undefined && performance.now() - started >= options.budgetMs) break;
    await slice();
    const kept = keptFor(pool, row, statuses, now(), "manual");
    if (kept.why === "in use") continue;
    looked.add(`${row.path}\u0000${row.releasedAt}`);
    if (kept.why === "release candidate") continue;
    if (kept.why !== "waiting for review" && await pool.inspect(row.path) !== "has changes") continue;
    const wanted = (fresh: WorktreeRow) => { const why = keptAs(fresh).why; return why !== "in use" && why !== "release candidate"; };
    const done = await pool.slim(row, wanted, store.liveWorktreeSetup(row.repo) !== null);
    if (!done.ok || done.dropped.length === 0) continue;
    const bytes = done.bytes;
    slimmed.push({ path: row.path, taskId: kept.taskId, dropped: done.dropped, bytes });
    store.recordAction({ at: now().toISOString(), actor: options.actor, repo: row.repo, taskId: kept.taskId, runId: null, action: "checkout slimmed", outcome: "removed", source: "work",
      detail: `${basename(row.path)}: dropped ${done.dropped.join(", ")}${bytes > 0 ? ` (about ${bytesWords(bytes)})` : ""}; the next run's setup restores them` });
  }
  return { slimmed };
}

/** Throw away a checkout kept for its changes, on purpose; its branch stays. In the ledger. */
export async function discardCheckout(store: Store, pool: WorktreePool, path: string, now: Date, actor: string): Promise<{ ok: true; bytes: number } | { ok: false; message: string }> {
  const bytes = existsSync(path) ? (await diskBytesAsync([path])).get(path) ?? 0 : 0;
  const done = await pool.discardChanges(path);
  if (!done.ok) return done;
  const taskId = done.row.taskRef === null ? null : store.externalIdFor(done.row.taskRef);
  store.recordAction({ at: now.toISOString(), actor, repo: done.row.repo, taskId, runId: null, action: "checkout discarded", outcome: "removed", source: "request",
    detail: `${basename(path)} and its uncommitted changes (about ${bytesWords(bytes)}); branch ${done.row.branch} kept` });
  return { ok: true, bytes };
}

/** "Waiting for review", "Has changes" … as a sentence fragment for a person. */
export function whyWords(item: Pick<CheckoutItem, "why" | "dueAt" | "idleSince" | "missing">): string {
  switch (item.why) {
    case null: return "goes";
    case "quarantined": return item.missing
      ? "folder missing. An incomplete transfer still blocks retries"
      : "checkout transfer incomplete. Inspect this folder before reuse";
    case "in use": return "in use";
    case "task not finished": return "its task isn't finished";
    case "waiting for review": return "its result is waiting for review";
    case "release candidate": return item.dueAt === undefined ? "the deployed release candidate" : `newest release candidate, kept for its deploy until ${item.dueAt.slice(0, 10)}`;
    case "has changes": return "has changes";
    case "has commits": return "has commits on no branch";
    case "not on its branch": return "isn't on its task's branch";
    case "idle": return `idle since ${item.idleSince?.slice(0, 10) ?? "a while"}; the next sweep removes it`;
    case "unreadable": return "git couldn't read it";
    case "git refused": return "git wouldn't remove it";
    case "not due yet": return `due ${item.dueAt?.slice(0, 10) ?? "later"}`;
    case "cleanup is off": return "automatic cleanup is off";
    case "no task": return "no task names it; only a clean-up by hand removes it";
  }
}
