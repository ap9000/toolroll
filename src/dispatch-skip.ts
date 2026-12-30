/**
 * Dispatch skip recording and stall alerting (v217).
 *
 * Every skipped entry from `tickCommand` is upserted into `dispatch_skip`
 * keyed by open `(task_ref, reason)` (`ended_at IS NULL`) and closed atomically
 * inside `acquireLocked` on a successful claim by stamping `ended_at`, retaining
 * closed episode history. A stall episode starts at `max(MIN(first_seen), approved_at)`
 * and ends on claim. When an approved, queued, unclaimed task stays skipped past
 * STALL_THRESHOLD_MS while this runner has a free builder, `noteStalledDispatch`
 * pre-scans read-only and enters a write transaction only when alerts must be
 * resolved or enqueued, bumping wake so leads observe `"stalled"`.
 */
import { resolvePhaseAgent, routeOfTask } from "./agentconfig.js";
import { authorityStandsSql } from "./approval-authority.js";
import { buildersFor, DETACHED_PROJECT, scopeApprovedForDispatch, taskReadinessBlocker } from "./dispatch.js";
import { outOfQuota, peekDispatchEntryOf, sealedBaseAuthModeOf } from "./fallback.js";
import { readAuthModeStrict, type AuthMode } from "./keys.js";
import { legOf } from "./phase-routing.js";
import type { Store } from "./store.js";

/** How long an approved, queued, unclaimed task may stay skipped before stalling. */
const STALL_THRESHOLD_MS = 10 * 60_000;
export const DISPATCH_STALLED_KIND = "dispatch-stalled" as const;
/** Skip reasons already said elsewhere: a plan's quota (dispatch diagnosis), and a workflow's budget (its own card). */
const NON_STALL_SKIP_REASONS = ["provider-quota", "workflow-budget"] as const;

const dispatchStalledPrefix = (taskRef: number): string => `dispatch-stalled:${taskRef}`;
export const dispatchStalledKey = (taskRef: number, episodeStart: string): string => `dispatch-stalled:${taskRef}:${episodeStart}`;

export type DispatchSkipInput = {
  taskRef: number;
  taskId: string;
  reason: string;
  detail?: string | null;
};

export type NewDispatchSkip = {
  taskRef: number;
  taskId: string;
  reason: string;
  detail: string | null;
};

export type DispatchSkipRow = {
  taskRef: number;
  reason: string;
  detail: string | null;
  firstSeen: string;
  lastSeen: string;
  count: number;
};

export type OpenStalledNotification = {
  id: number;
  dedupeKey: string;
  subject: string;
  body: string;
  createdAt: string;
};

export type StalledDispatchTask = {
  taskRef: number;
  taskId: string;
  title: string;
  repo: string;
  episodeStart: string;
  firstSeen: string;
  lastSeen: string;
  count: number;
  reason: string;
  detail: string | null;
};

export type NoteStalledOptions = {
  repos?: readonly string[];
  thresholdMs?: number;
  /** Optional seam invoked after candidate selection and before per-task re-check/enqueue. */
  beforeEnqueue?: (candidates: readonly StalledDispatchTask[]) => void;
};

const clip = (value: string | null | undefined, max: number): string | null => {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  if (trimmed === "") return null;
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1)}…`;
};

/**
 * Upsert skipped entries in a single transaction, returning newly seen (task_ref, reason) pairs.
 * `observedSince` is when the pass began observing: an entry whose task holds a live lease, or was claimed at or after
 * that moment, is dropped so a delayed write never recreates rows a successful claim already cleared.
 * `firstSeenAt` (default `now`) stamps `first_seen` on insert only; `last_seen` is always `now` and an existing row
 * keeps its earlier `first_seen`. A tick passes the moment it read the ready set: the task was approved, queued and
 * unclaimed then, so its episode starts there even when the skip is written after another build in the same pass.
 * That can predate the moment the skip reason itself first applied; the stall sweep still bounds the episode below by
 * the task's approval, and a claim clears it.
 */
export function recordDispatchSkips(
  store: Store,
  entries: readonly DispatchSkipInput[],
  now: Date,
  options: { observedSince?: Date; firstSeenAt?: Date } = {},
): NewDispatchSkip[] {
  if (entries.length === 0) return [];
  const stamp = now.toISOString();
  const firstStamp = (options.firstSeenAt ?? now).toISOString();
  const since = (options.observedSince ?? now).toISOString();
  return store.transact(() => {
    const exists = store.handle.prepare("SELECT 1 AS hit FROM task_ref WHERE id = ?");
    const claimedSince = store.handle.prepare("SELECT 1 AS hit FROM claim WHERE task_ref = ? AND acquired_at >= ? LIMIT 1");
    const upsert = store.handle.prepare(
      `INSERT INTO dispatch_skip (task_ref, reason, detail, first_seen, last_seen, ended_at, count)
       VALUES (?, ?, ?, ?, ?, NULL, 1)
       ON CONFLICT(task_ref, reason) WHERE ended_at IS NULL DO UPDATE SET
         detail = excluded.detail,
         last_seen = excluded.last_seen,
         count = dispatch_skip.count + 1
       RETURNING count`,
    );
    const inserted: NewDispatchSkip[] = [];
    for (const entry of entries) {
      if (!Number.isSafeInteger(entry.taskRef) || entry.taskRef <= 0 || entry.reason === "") continue;
      if (exists.get(entry.taskRef) === undefined) continue;
      if (store.currentLiveLease(entry.taskRef, now) !== null || claimedSince.get(entry.taskRef, since) !== undefined) continue;
      const detail = clip(entry.detail, 1_000);
      const row = upsert.get(entry.taskRef, entry.reason, detail, firstStamp, stamp);
      if (row !== undefined && Number(row["count"]) === 1) {
        inserted.push({ taskRef: entry.taskRef, taskId: entry.taskId, reason: entry.reason, detail });
      }
    }
    return inserted;
  });
}

/** A single engine dispatch only looks up its own task. A CLI pass covers the runner's ready builders here. */
export function recordDetachedProject(store: Store, repo: string, runner: string, target: number | null, now: Date, observedSince: Date): void {
  const ready = target === null ? store.listReady(now, runner) : [store.refForId(target)];
  const entries: DispatchSkipInput[] = [];
  for (const ref of ready) {
    if (ref === null || ref.repo !== repo || ref.deliverable === "report") continue;
    if (target !== null && ((ref.assignedRunner !== null && ref.assignedRunner !== runner) || taskReadinessBlocker(store, ref.id, now) !== null)) continue;
    if (scopeApprovedForDispatch(store, ref.id, now)) {
      entries.push({ taskRef: ref.id, taskId: ref.externalId, reason: "project-detached", detail: DETACHED_PROJECT.detail });
    }
  }
  recordDispatchSkips(store, entries, now, { observedSince });
}

/** A usable base ends just this project's branch refusal, even if another check prevents a claim.
 * Probe the open index first so ordinary passes take no write lock. */
export function clearDetachedProject(store: Store, repo: string, observedSince: Date, now: Date): void {
  const open = `ended_at IS NULL AND reason = 'project-detached' AND last_seen <= ?
    AND EXISTS (SELECT 1 FROM task_ref r WHERE r.id = dispatch_skip.task_ref AND r.repo = ?)`;
  const since = observedSince.toISOString();
  if (store.handle.prepare(`SELECT 1 FROM dispatch_skip WHERE ${open} LIMIT 1`).get(since, repo)) {
    store.handle.prepare(`UPDATE dispatch_skip SET ended_at = ? WHERE ${open}`).run(now.toISOString(), since, repo);
  }
}

/** Close a task's active skip rows (retaining episode history with `ended_at`) and resolve any open stall alert. Runs inside `acquireLocked`'s transaction. */
export function clearDispatchSkips(store: Store, taskRef: number, now: Date): { cleared: number; resolved: number } {
  const cleared = Number(
    store.handle
      .prepare("UPDATE dispatch_skip SET ended_at = ? WHERE task_ref = ? AND ended_at IS NULL")
      .run(now.toISOString(), taskRef).changes,
  );
  const resolved = store.resolveEpisodes(dispatchStalledPrefix(taskRef), now);
  if (resolved > 0) store.bumpWake();
  return { cleared, resolved };
}

/** All currently open skip rows for one task reference, oldest first. */
export function dispatchSkipsFor(store: Store, taskRef: number): DispatchSkipRow[] {
  const rows = store.handle
    .prepare(
      "SELECT task_ref, reason, detail, first_seen, last_seen, count FROM dispatch_skip WHERE task_ref = ? AND ended_at IS NULL ORDER BY first_seen ASC, reason ASC",
    )
    .all(taskRef);
  return rows.map(row => ({
    taskRef: Number(row["task_ref"]),
    reason: String(row["reason"]),
    detail: row["detail"] == null ? null : String(row["detail"]),
    firstSeen: String(row["first_seen"]),
    lastSeen: String(row["last_seen"]),
    count: Number(row["count"]),
  }));
}

/** Start timestamp (`MIN(first_seen)`) of a task's active stall-eligible skip episode, or null when none. */
function stallSkipEpisodeStart(store: Store, taskRef: number): string | null {
  const row = store.handle
    .prepare("SELECT MIN(first_seen) AS first_seen FROM dispatch_skip WHERE task_ref = ? AND ended_at IS NULL AND reason NOT IN (?, ?)")
    .get(taskRef, ...NON_STALL_SKIP_REASONS);
  return row?.["first_seen"] == null ? null : String(row["first_seen"]);
}

function candidateRunners(
  store: Store,
  effectiveRepo: string,
  now: Date,
  assignedRunner: string | null,
  runner?: string,
): readonly string[] | undefined {
  if (runner !== undefined) return [runner];
  const { eligible, alive, watching } = buildersFor(store, effectiveRepo, now, assignedRunner);
  if (watching.length > 0) return watching.map(one => one.name);
  if (alive.length > 0) return alive.map(one => one.name);
  if (eligible.length > 0) return eligible.map(one => one.name);
  return assignedRunner === null ? undefined : [assignedRunner];
}

/**
 * Whether an approved build task is legitimately waiting on quota with no usable approved fallback ready to run it.
 * Mirrors the pre-claim fallback/quota check in `tickCommand` and `diagnoseTaskDispatch` without mutating SQLite.
 */
function waitingOnQuota(
  store: Store,
  taskRef: number,
  effectiveRepo: string,
  now: Date,
  runner?: string,
): boolean {
  const ref = store.refForId(taskRef);
  if (ref === null || ref.deliverable === "report") return false;
  const taskId = ref.externalId;
  const taskRoute = routeOfTask(store, taskId, ref, now);
  if (taskRoute !== null && taskRoute.kind === "unreadable") return false;
  const route = taskRoute !== null && taskRoute.kind === "route" ? taskRoute : null;
  const runners = candidateRunners(store, effectiveRepo, now, ref.assignedRunner, runner);
  const fallback = route !== null && route.source === "approved"
    ? peekDispatchEntryOf(store, taskRef, taskId, now, runners)
    : null;
  if (fallback !== null && "problem" in fallback) return false;

  const sealedBuildLeg = route !== null && route.source === "approved"
    ? fallback !== null
      ? { provider: fallback.entry.profile.provider, model: fallback.entry.profile.model }
      : legOf(route.route, "build")
    : null;
  const resolution = sealedBuildLeg !== null
    ? resolvePhaseAgent(store, "build", effectiveRepo, { provider: sealedBuildLeg.provider, model: sealedBuildLeg.model }, ref)
    : resolvePhaseAgent(store, "build", effectiveRepo, {}, ref);
  if (!resolution.ok) return false;
  const spec = resolution.spec;
  if (sealedBuildLeg !== null && (spec.provider !== sealedBuildLeg.provider || spec.model !== sealedBuildLeg.model)) return false;
  if (spec.model === null) return false;

  const authModeRead = readAuthModeStrict(spec.provider);
  if (!authModeRead.ok) return false;
  const baseAuthMode: AuthMode = (route !== null && route.source === "approved" ? sealedBaseAuthModeOf(store, taskId) : null) ?? authModeRead.mode;
  const effectiveAuthMode: AuthMode = fallback?.entry.authMode ?? baseAuthMode;
  return outOfQuota(
    store,
    { provider: spec.provider, model: spec.model, authMode: effectiveAuthMode },
    now,
    runners === undefined ? {} : { runners },
  ) !== null;
}

/** The active unresolved `dispatch-stalled` notification for a task, or null. */
export function openStalledNotification(store: Store, taskRef: number): OpenStalledNotification | null {
  const head = `${dispatchStalledPrefix(taskRef)}:`;
  const row = store.handle
    .prepare(
      `SELECT id, dedupe_key, subject, body, created_at
       FROM notification
       WHERE resolved_at IS NULL AND kind = ? AND task_ref = ? AND substr(dedupe_key, 1, ?) = ?
       ORDER BY id DESC LIMIT 1`,
    )
    .get(DISPATCH_STALLED_KIND, taskRef, head.length, head);
  if (row === undefined) return null;
  return {
    id: Number(row["id"]),
    dedupeKey: String(row["dedupe_key"]),
    subject: String(row["subject"]),
    body: String(row["body"]),
    createdAt: String(row["created_at"]),
  };
}

type StallScope = {
  runner: string | undefined;
  admittedRepos: ReadonlySet<string> | null;
  fallbackRepo: string | null;
  thresholdMs: number;
};

function resolveStallScope(
  store: Store,
  now: Date,
  options: { runner?: string; repos?: readonly string[]; thresholdMs?: number },
  requireCapacity = true,
): StallScope | null {
  const thresholdMs = options.thresholdMs ?? STALL_THRESHOLD_MS;
  let admittedRepos: ReadonlySet<string> | null = options.repos === undefined ? null : new Set(options.repos);
  if (options.runner !== undefined) {
    const found = store.getRunner(options.runner);
    if (found === null) return null;
    if (requireCapacity && found.runner.capacity <= 0) return null;
    if (requireCapacity && store.liveClaimCount(options.runner, now) >= found.runner.capacity) return null;
    const runnerRepos = new Set(found.runner.repos);
    admittedRepos = admittedRepos === null ? runnerRepos : new Set([...admittedRepos].filter(repo => runnerRepos.has(repo)));
  }
  if (admittedRepos !== null && admittedRepos.size === 0) return null;
  const fallbackRepo = admittedRepos !== null && admittedRepos.size === 1 ? [...admittedRepos][0]! : null;
  return { runner: options.runner, admittedRepos, fallbackRepo, thresholdMs };
}

function approvedAtForDispatch(store: Store, taskRef: number, effectiveRepo: string, now: Date): string | null {
  const row = store.handle
    .prepare(
      `SELECT task_scope.approved_at AS approved_at
       FROM task_scope
       JOIN task_ref ON task_ref.id = $taskRef AND task_ref.backend = 'built-in' AND task_scope.task_id = task_ref.external_id
       WHERE task_scope.approved_digest = task_scope.digest
         AND task_scope.approved_at IS NOT NULL
         AND ${authorityStandsSql("task_scope", "COALESCE(task_ref.repo, $repo)", "$now")}`,
    )
    .get({ $taskRef: taskRef, $repo: effectiveRepo, $now: now.toISOString() });
  return row?.["approved_at"] == null ? null : String(row["approved_at"]);
}

function laterTimestamp(firstSeen: string, approvedAt: string): { iso: string; ms: number } | null {
  const firstMs = Date.parse(firstSeen);
  const approvedMs = Date.parse(approvedAt);
  if (!Number.isFinite(firstMs) || !Number.isFinite(approvedMs)) return null;
  return approvedMs >= firstMs ? { iso: approvedAt, ms: approvedMs } : { iso: firstSeen, ms: firstMs };
}

/**
 * The dedupe key of a task's current stall episode, or null when the task no longer meets the stall rule: it must be
 * queued, unarchived, unclaimed, approved for dispatch now (NULL-repo mirrors judged against `fallbackRepo`) and still
 * skipped. Builder capacity and the threshold are not checked; an alert under this key is still the live one.
 */
function currentStallKey(store: Store, taskRef: number, now: Date, fallbackRepo: string | null): string | null {
  const row = store.handle
    .prepare(
      `SELECT r.repo AS repo, t.state AS state
       FROM task_ref r
       JOIN task t ON t.id = r.external_id AND r.backend = 'built-in'
       WHERE r.id = ? AND NOT EXISTS (SELECT 1 FROM task_archive a WHERE a.task_ref = r.id)`,
    )
    .get(taskRef);
  if (row === undefined || String(row["state"]) !== "queued") return null;
  if (store.currentLiveLease(taskRef, now) !== null) return null;
  if (taskReadinessBlocker(store, taskRef, now) !== null) return null;
  const effectiveRepo = row["repo"] == null ? fallbackRepo : String(row["repo"]);
  if (effectiveRepo === null) return null;
  const approvedAt = approvedAtForDispatch(store, taskRef, effectiveRepo, now);
  if (approvedAt === null) return null;
  const firstSeen = stallSkipEpisodeStart(store, taskRef);
  if (firstSeen === null) return null;
  if (waitingOnQuota(store, taskRef, effectiveRepo, now)) return null;
  const episode = laterTimestamp(firstSeen, approvedAt);
  return episode === null ? null : dispatchStalledKey(taskRef, episode.iso);
}

/**
 * The open `dispatch-stalled` notification only while the task still meets the stall rule for its current episode
 * (queued, no live lease, approved for dispatch, key matching `max(MIN(first_seen), approved_at)`); otherwise null.
 * `repo` stands in for a NULL-repo mirror's repository. Builder capacity is not checked.
 */
export function currentStallNotification(store: Store, taskRef: number, now: Date, repo?: string | null): OpenStalledNotification | null {
  const open = openStalledNotification(store, taskRef);
  if (open === null) return null;
  return currentStallKey(store, taskRef, now, repo ?? null) === open.dedupeKey ? open : null;
}

/** Find open stall alert dedupe keys in the admitted repos whose episode is no longer current (read-only). */
function findStaleStallAlertKeys(store: Store, now: Date, scope: StallScope): string[] {
  const rows = store.handle
    .prepare(
      `SELECT n.task_ref AS task_ref, n.dedupe_key AS dedupe_key, r.repo AS repo
       FROM notification n
       JOIN task_ref r ON r.id = n.task_ref
       WHERE n.resolved_at IS NULL AND n.kind = ? AND substr(n.dedupe_key, 1, 17) = 'dispatch-stalled:'
       ORDER BY n.task_ref ASC, n.id ASC`,
    )
    .all(DISPATCH_STALLED_KIND);
  const currentByTask = new Map<number, string | null>();
  const stale: string[] = [];
  for (const row of rows) {
    const taskRef = Number(row["task_ref"]);
    const key = String(row["dedupe_key"]);
    if (!key.startsWith(`${dispatchStalledPrefix(taskRef)}:`)) continue;
    const effectiveRepo = row["repo"] == null ? scope.fallbackRepo : String(row["repo"]);
    if (effectiveRepo === null) continue;
    if (scope.admittedRepos !== null && !scope.admittedRepos.has(effectiveRepo)) continue;
    if (!currentByTask.has(taskRef)) currentByTask.set(taskRef, currentStallKey(store, taskRef, now, scope.fallbackRepo));
    if (currentByTask.get(taskRef) === key) continue;
    stale.push(key);
  }
  return stale;
}

/** Resolve open stall alerts in the admitted repos whose episode is no longer current. Returns how many closed. */
function resolveStaleStallAlerts(store: Store, now: Date, scope: StallScope): number {
  const stale = findStaleStallAlertKeys(store, now, scope);
  for (const key of stale) store.resolveEpisode(key, now);
  return stale.length;
}

/** Resolve a task's open stall alerts other than `keep`, so only the current episode demands attention. */
function resolveOtherStallAlerts(store: Store, taskRef: number, keep: string, now: Date): number {
  const head = `${dispatchStalledPrefix(taskRef)}:`;
  const keys = store.handle
    .prepare(
      `SELECT dedupe_key FROM notification
       WHERE resolved_at IS NULL AND kind = ? AND task_ref = ? AND substr(dedupe_key, 1, ?) = ? AND dedupe_key <> ?`,
    )
    .all(DISPATCH_STALLED_KIND, taskRef, head.length, head, keep)
    .map(row => String(row["dedupe_key"]));
  for (const key of keys) store.resolveEpisode(key, now);
  return keys.length;
}

/** Shared per-task stall predicate used by both candidate selection and the in-transaction re-check. */
function evaluateStalledTask(
  store: Store,
  taskRef: number,
  now: Date,
  scope: StallScope,
): StalledDispatchTask | null {
  const row = store.handle
    .prepare(
      `SELECT
         s.task_ref,
         r.external_id AS task_id,
         t.title AS title,
         r.repo AS repo,
         r.assigned_runner AS assigned_runner,
         MIN(s.first_seen) AS first_seen,
         MAX(s.last_seen) AS last_seen,
         SUM(s.count) AS total_count
       FROM dispatch_skip s
       JOIN task_ref r ON r.id = s.task_ref
       JOIN task t ON t.id = r.external_id AND r.backend = 'built-in'
       WHERE s.task_ref = ?
         AND s.ended_at IS NULL
         AND s.reason NOT IN (?, ?)
         AND t.state = 'queued'
         AND NOT EXISTS (SELECT 1 FROM task_archive a WHERE a.task_ref = r.id)
       GROUP BY s.task_ref`,
    )
    .get(taskRef, ...NON_STALL_SKIP_REASONS);
  if (row === undefined) return null;
  const rawRepo = row["repo"] == null ? null : String(row["repo"]);
  const effectiveRepo = rawRepo ?? scope.fallbackRepo;
  if (effectiveRepo === null) return null;
  if (scope.admittedRepos !== null && !scope.admittedRepos.has(effectiveRepo)) return null;
  const assignedRunner = row["assigned_runner"] == null ? null : String(row["assigned_runner"]);
  if (scope.runner !== undefined && assignedRunner !== null && assignedRunner !== scope.runner) return null;
  if (store.currentLiveLease(taskRef, now) !== null) return null;
  if (taskReadinessBlocker(store, taskRef, now) !== null) return null;
  const approvedAt = approvedAtForDispatch(store, taskRef, effectiveRepo, now);
  if (approvedAt === null) return null;
  const firstSeen = String(row["first_seen"]);
  const episode = laterTimestamp(firstSeen, approvedAt);
  if (episode === null || now.getTime() - episode.ms <= scope.thresholdMs) return null;
  if (waitingOnQuota(store, taskRef, effectiveRepo, now, scope.runner)) return null;
  const latest = store.handle
    .prepare("SELECT reason, detail FROM dispatch_skip WHERE task_ref = ? AND ended_at IS NULL AND reason NOT IN (?, ?) ORDER BY last_seen DESC, reason ASC LIMIT 1")
    .get(taskRef, ...NON_STALL_SKIP_REASONS);
  return {
    taskRef,
    taskId: String(row["task_id"]),
    title: String(row["title"]),
    repo: effectiveRepo,
    episodeStart: episode.iso,
    firstSeen,
    lastSeen: String(row["last_seen"]),
    count: Number(row["total_count"]),
    reason: latest === undefined ? "skipped" : String(latest["reason"]),
    detail: latest?.["detail"] == null ? null : String(latest["detail"]),
  };
}

function selectStalledTasks(store: Store, now: Date, scope: StallScope): StalledDispatchTask[] {
  const cutoffMs = now.getTime() - scope.thresholdMs;
  const refs = Number.isFinite(cutoffMs)
    ? store.handle
        .prepare(
          `SELECT task_ref
           FROM dispatch_skip
           WHERE ended_at IS NULL AND reason NOT IN (?, ?)
           GROUP BY task_ref
           HAVING MIN(first_seen) < ?
           ORDER BY task_ref ASC`,
        )
        .all(...NON_STALL_SKIP_REASONS, new Date(cutoffMs).toISOString())
    : store.handle
        .prepare("SELECT DISTINCT task_ref FROM dispatch_skip WHERE ended_at IS NULL AND reason NOT IN (?, ?) ORDER BY task_ref ASC")
        .all(...NON_STALL_SKIP_REASONS);
  const stalled: StalledDispatchTask[] = [];
  for (const row of refs) {
    const evaluated = evaluateStalledTask(store, Number(row["task_ref"]), now, scope);
    if (evaluated !== null) stalled.push(evaluated);
  }
  stalled.sort((a, b) => Date.parse(a.episodeStart) - Date.parse(b.episodeStart) || a.taskRef - b.taskRef);
  return stalled;
}

/** Tasks currently approved, queued, unclaimed, and skipped longer than `thresholdMs` since approval with builder headroom. */
export function stalledDispatchTasks(
  store: Store,
  now: Date,
  options: { runner?: string; repos?: readonly string[]; thresholdMs?: number } = {},
): StalledDispatchTask[] {
  const scope = resolveStallScope(store, now, options);
  if (scope === null) return [];
  return selectStalledTasks(store, now, scope);
}

/** Whether a notification row already exists for `dedupeKey` (open or already resolved). */
function hasStallNotification(store: Store, dedupeKey: string): boolean {
  return store.handle.prepare("SELECT 1 FROM notification WHERE dedupe_key = ? LIMIT 1").get(dedupeKey) !== undefined;
}

/**
 * Model-free stall sweep for the follow-up beat: pre-scans stale alerts and overdue
 * open skip episodes read-only (taking no write transaction on no-op beats), then
 * opens one write transaction only when there is work to resolve or enqueue. Inside
 * that transaction each candidate is re-checked right before insert, enqueuing one
 * attention notification per episode (`dispatch-stalled:<task_ref>:<episode_start>`).
 * Wake is bumped once when anything was enqueued or resolved.
 */
export function noteStalledDispatch(
  store: Store,
  runner: string,
  now: Date,
  options: NoteStalledOptions = {},
): StalledDispatchTask[] {
  // Read-only pre-scan: avoid acquiring SQLite's write lock when nothing needs resolving or alerting.
  const preAdmitted = resolveStallScope(store, now, { runner, ...options }, false);
  const staleKeys = preAdmitted === null ? [] : findStaleStallAlertKeys(store, now, preAdmitted);
  const preScope = resolveStallScope(store, now, { runner, ...options });
  const preCandidates = preScope === null
    ? []
    : selectStalledTasks(store, now, preScope).filter(task => !hasStallNotification(store, dispatchStalledKey(task.taskRef, task.episodeStart)));
  if (staleKeys.length === 0 && preCandidates.length === 0) return [];
  if (preCandidates.length > 0) options.beforeEnqueue?.(preCandidates);

  return store.transact(() => {
    // Episode hygiene runs regardless of builder headroom: alerts for an older episode, or for a task that lost
    // approval, left the queue or was claimed, stop demanding attention.
    const admitted = resolveStallScope(store, now, { runner, ...options }, false);
    let resolved = admitted === null ? 0 : resolveStaleStallAlerts(store, now, admitted);
    const finish = (notified: StalledDispatchTask[]): StalledDispatchTask[] => {
      if (notified.length > 0 || resolved > 0) store.bumpWake();
      return notified;
    };
    if (preCandidates.length === 0) return finish([]);
    const notified: StalledDispatchTask[] = [];
    for (const task of preCandidates) {
      const currentScope = resolveStallScope(store, now, { runner, ...options });
      if (currentScope === null) break;
      const current = evaluateStalledTask(store, task.taskRef, now, currentScope);
      if (current === null || current.episodeStart !== task.episodeStart) continue;
      const minutes = Math.max(1, Math.floor((now.getTime() - Date.parse(current.episodeStart)) / 60_000));
      const title = clip(current.title, 120) ?? current.taskId;
      const detail = clip(current.detail, 240);
      const dedupeKey = dispatchStalledKey(current.taskRef, current.episodeStart);
      resolved += resolveOtherStallAlerts(store, current.taskRef, dedupeKey, now);
      const inserted = store.enqueueNotification(
        {
          source: { taskRef: current.taskRef },
          dedupeKey,
          kind: DISPATCH_STALLED_KIND,
          pushClass: "attention",
          link: `/t/${encodeURIComponent(current.taskId)}`,
          subject: `${current.taskId} stalled in queue`,
          body: `${current.taskId} (${title}) has stayed approved and unclaimed for ${minutes} min (${current.reason}${detail === null ? "" : `: ${detail}`}).`,
        },
        now,
      );
      if (inserted) notified.push(current);
    }
    return finish(notified);
  });
}

/** One watch progress line per newly recorded (task, reason) skip in a quiet tick's JSON envelope. */
export function newSkipLines(lines: readonly string[]): string[] {
  try {
    const envelope = JSON.parse(lines[lines.length - 1] ?? "") as {
      newSkips?: { taskId?: unknown; reason?: unknown; detail?: unknown }[];
    };
    const skips = Array.isArray(envelope.newSkips) ? envelope.newSkips : [];
    return skips.flatMap(one => {
      if (typeof one?.taskId !== "string" || typeof one?.reason !== "string") return [];
      const detail = typeof one.detail === "string" && one.detail.trim() !== "" ? `: ${clip(one.detail, 200)}` : "";
      return [`skipped ${one.taskId} (${one.reason}${detail})`];
    });
  } catch {
    return [];
  }
}
