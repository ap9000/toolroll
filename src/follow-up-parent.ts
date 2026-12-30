/**
 * Follow-ups never loop on an unmerged or superseded parent.
 *
 * A follow-up task (the automatic review's `review-follow-up`, a person's Add tests) is about work that should be on
 * main. While its parent's work isn't there yet, the follow-up waits on it with no question asked: a hold owned
 * `backoff` / `parent:<follow-up ref>` with no end time, whose reason names the parent. Every readiness reader already
 * honours holds, so neither the planner nor a builder starts. `reconcileFollowUpParents` (each reconcile pass, after
 * landed work) lifts the wait once the parent lands (requiring trusted landing records), cancels the follow-up when its
 * parent was put away (waiting or not) or cancelled with nothing to replace it, and moves the wait (and the goal's
 * pointer) to the replacement when the parent was replaced. A person's Start now (store.unhold) lifts it too, and it is
 * never placed again on that task. No schema change.
 */
import { createHash } from "node:crypto";
import { loopSlicer } from "./loop-yield.js";
import { pullRequestMerge, COMPLETION_ACTION } from "./result-completion.js";
import { propose } from "./scope.js";
import { PARENT_WAIT_OVERRIDDEN_ACTION, type Store } from "./store.js";
import { refArchived } from "./task-archive.js";
import { carryTaskSource, PARENT_LANDED_ACTION, PARENT_MOVED_ACTION, PARENT_WAIT_ACTION } from "./task-source.js";

/** The hold reason's prefix; the rest is the parent's task id. */
export const PARENT_WAIT_PREFIX = "waiting for its parent to land on main — ";
/** The hold owner id's prefix; the rest is the follow-up's task_ref id. */
export const PARENT_WAIT_OWNER = "parent:";
/** The ledger rows: a wait was placed (outcome: the parent), moved to a parent's replacement (outcome: the replacement),
 * or its parent landed (outcome: the landed parent). */
export { PARENT_WAIT_ACTION };
const TRACKED_PARENT_ACTIONS = [PARENT_WAIT_ACTION, PARENT_MOVED_ACTION, PARENT_LANDED_ACTION] as const;
/** The ledger actions that file a follow-up of a result (outcome: the follow-up's id; task_id: its parent). */
const FOLLOW_UP_FILING_ACTIONS = ["review-follow-up", "tests task filed"] as const;

const ACTOR = "follow-up wait";
/** At most this many waiting follow-ups looked at in one pass. */
const PASS_LIMIT = 200;
/** Ledger rows the backfill reads forward in one pass, per-pass placement batch cap, and its cursor. */
const BACKFILL_WINDOW = 2_000;
const BACKFILL_BATCH = 50;
const BACKFILL_CURSOR = "follow-up-parent-backfill";
/** Where the settle pass resumes: the last waiting hold it looked at (one cursor per project filter). */
const SETTLE_CURSOR = "follow-up-parent-settle";
/** The ledger row a put-away family leaves (archiveTaskFamily). */
const ARCHIVED_ACTION = "task archived";
/** The longest replacement chain walked before the wait is left as it is. */
const REPLACEMENT_STEPS = 64;

/** The parent a waiting hold reason names, or null when it isn't one. */
export function parentOfWaitReason(reason: string): string | null {
  return reason.startsWith(PARENT_WAIT_PREFIX) && reason.length > PARENT_WAIT_PREFIX.length ? reason.slice(PARENT_WAIT_PREFIX.length) : null;
}

/** How every surface says the wait. */
export const parentWaitWords = (parent: string): string => `Waiting for ${parent} to land on main. It starts on its own when it does.`;

/** Redact a follow-up parent wait hold when its named parent is outside the viewer's admitted projects. */
export function redactParentWaitHold<T extends { ownerKind: string; reason: string }>(
  store: Pick<Store, "lookupRef">,
  hold: T,
  canSeeRepo: (repo: string | null) => boolean,
): T {
  if (hold.ownerKind !== "backoff") return hold;
  const parentId = parentOfWaitReason(hold.reason);
  if (parentId === null) return hold;
  const parentRef = store.lookupRef(parentId);
  if (parentRef !== null && canSeeRepo(parentRef.repo)) return hold;
  return { ...hold, reason: `${PARENT_WAIT_PREFIX}a task in another project` };
}

/** Label a parent task id for text stored in `followRepo`: never copy a task id from another project into broader text. */
function projectSafeParentLabel(store: Pick<Store, "lookupRef">, followRepo: string | null, taskId: string, capitalized = false): string {
  const ref = store.lookupRef(taskId);
  if (followRepo !== null && ref !== null && ref.repo === followRepo) return taskId;
  return capitalized ? "A task in another project" : "a task in another project";
}

/** The parent a follow-up waits on right now, or null when it isn't waiting. */
export function parentWaitOf(store: Pick<Store, "handle">, taskRef: number): string | null {
  const row = store.handle.prepare("SELECT reason FROM hold WHERE owner_kind = 'backoff' AND owner_id = ?").get(`${PARENT_WAIT_OWNER}${taskRef}`);
  return row === undefined ? null : parentOfWaitReason(String(row["reason"]));
}

/** Whether any active, non-terminal, unarchived follow-up holds a `parent:<ref>` wait on any task id in `versionIds`. */
export function hasFollowUpParentWaiter(store: Pick<Store, "handle">, versionIds: readonly string[], now: Date): boolean {
  if (versionIds.length === 0) return false;
  const reasons = versionIds.map(id => `${PARENT_WAIT_PREFIX}${id}`);
  return store.handle
    .prepare(`SELECT 1 FROM hold h
      JOIN task_ref r ON r.id = h.task_ref AND r.backend = 'built-in'
      JOIN task t ON t.id = r.external_id
      WHERE h.owner_kind = 'backoff'
        AND h.owner_id = '${PARENT_WAIT_OWNER}' || h.task_ref
        AND (h.until IS NULL OR h.until > ?)
        AND t.state NOT IN ('done', 'cancelled')
        AND NOT EXISTS (SELECT 1 FROM task_archive ta WHERE ta.task_ref = r.id)
        AND h.reason IN (${reasons.map(() => "?").join(",")})
      LIMIT 1`)
    .get(now.toISOString(), ...reasons) !== undefined;
}

/**
 * The parent's work is on main: one of its version's results (this version or a later revision of it) has a trusted
 * landed_cleanup record (landed-cleanup.ts), merged as a pull request at its own head, or ended as a no-change result
 * that was completed. SQL facts only; a version Toolroll can't read hasn't landed.
 */
function parentLanded(store: Store, parentId: string): boolean {
  const parent = store.lookupRef(parentId);
  if (parent === null) return false;
  const family = store.taskFamilyOf(parentId, null, true);
  // This version and the ones after it: an earlier version's merge is not this version's work.
  const refs = family === null || family.problem !== null ? [parent.id] : family.versions.map(one => one.refId).filter(ref => ref >= parent.id);
  const ids = JSON.stringify(refs);
  const landed = store.handle
    .prepare(`SELECT 1 FROM landed_cleanup lc JOIN run r ON r.id = lc.run_id WHERE r.task_ref IN (SELECT value FROM json_each(?)) AND lc.trusted = 1 LIMIT 1`)
    .get(ids);
  if (landed !== undefined) return true;
  const noChange = store.handle
    .prepare(`SELECT 1 FROM run r JOIN action_ledger a ON a.run_id = r.id AND a.action = ? AND a.source = 'work'
      WHERE r.task_ref IN (SELECT value FROM json_each(?)) AND r.role = 'builder' AND r.outcome = 'no-change' LIMIT 1`)
    .get(COMPLETION_ACTION, ids);
  if (noChange !== undefined) return true;
  const runs = store.handle
    .prepare(`SELECT id, head_revision FROM run WHERE task_ref IN (SELECT value FROM json_each(?)) AND role = 'builder' AND finished_at IS NOT NULL
      AND head_revision IS NOT NULL ORDER BY id DESC LIMIT 16`)
    .all(ids);
  return runs.some(row => {
    const merge = pullRequestMerge(store, Number(row["id"]));
    return merge !== null && merge.mergedAt !== null && merge.headSha === String(row["head_revision"]);
  });
}

/** Whether a person explicitly released this follow-up's parent wait (Start now / store.unhold). */
function parentWaitOverridden(store: Pick<Store, "handle">, followUpId: string): boolean {
  return store.handle
    .prepare("SELECT 1 FROM action_ledger WHERE task_id = ? AND action = ? LIMIT 1")
    .get(followUpId, PARENT_WAIT_OVERRIDDEN_ACTION) !== undefined;
}

/** The retained parent relationship of a follow-up (whether held or already lifted), or its explicit human override. */
function trackedFollowUpParent(
  store: Pick<Store, "handle">,
  followUpId: string,
  taskRef: number,
): { overridden: true } | { overridden: false; parent: string; held: boolean } | null {
  if (parentWaitOverridden(store, followUpId)) return { overridden: true };
  const held = parentWaitOf(store, taskRef);
  if (held !== null) return { overridden: false, parent: held, held: true };
  const row = store.handle
    .prepare(
      `SELECT outcome FROM action_ledger
       WHERE task_id = ? AND action IN (?, ?, ?) AND outcome <> ''
       ORDER BY id DESC LIMIT 1`,
    )
    .get(followUpId, ...TRACKED_PARENT_ACTIONS);
  return row === undefined ? null : { overridden: false, parent: String(row["outcome"]), held: false };
}

type ParentStanding =
  | { kind: "archived"; parent: string }
  | { kind: "cancelled"; parent: string }
  | { kind: "unresolved"; parent: string }
  | { kind: "landed"; parent: string; replacedFrom?: string }
  | { kind: "waiting"; parent: string; replacedFrom?: string };

/**
 * Current standing of a follow-up's parent, resolving archival and supersession BEFORE accepting landing.
 * Fails closed (`unresolved`) when a parent is missing or its replacement chain cycles or exceeds the bound.
 */
function resolveParentStanding(store: Store, parentId: string): ParentStanding {
  const seen = new Set<string>();
  let cursor = parentId;
  while (seen.size < REPLACEMENT_STEPS) {
    if (seen.has(cursor)) return { kind: "unresolved", parent: parentId };
    seen.add(cursor);
    const ref = store.lookupRef(cursor);
    const task = store.getTask(cursor);
    if (ref !== null && refArchived(store, ref.id)) return { kind: "archived", parent: cursor };
    if (ref === null || task === null) return { kind: "unresolved", parent: cursor };
    if (task.state === "cancelled") {
      const next = replacementOf(store, cursor);
      if (next === null) return { kind: "unresolved", parent: cursor };
      if ("gone" in next) return { kind: "cancelled", parent: cursor };
      cursor = next.live;
      continue;
    }
    const family = store.taskFamilyOf(cursor, null, true);
    if (family !== null && family.current.id !== cursor) {
      if (refArchived(store, family.current.refId)) return { kind: "archived", parent: family.current.id };
      if (family.current.state === "cancelled") {
        const next = replacementOf(store, family.current.id);
        if (next === null) return { kind: "unresolved", parent: family.current.id };
        if ("gone" in next) return { kind: "cancelled", parent: family.current.id };
        cursor = next.live;
        continue;
      }
    }
    const replaced = cursor !== parentId ? { replacedFrom: parentId } : {};
    return parentLanded(store, cursor)
      ? { kind: "landed", parent: cursor, ...replaced }
      : { kind: "waiting", parent: cursor, ...replaced };
  }
  return { kind: "unresolved", parent: parentId };
}

export type FollowUpParentBlocker = {
  code: "follow-up-parent";
  parentId: string;
  standing: "waiting" | "cancelled" | "archived" | "unresolved";
  message: string;
};

/**
 * Claim-admission recheck for a follow-up whose `parent:<ref>` hold is absent (lifted after the parent landed, or
 * filed on an already-landed parent): if the retained parent was later superseded, cancelled, or put away (and no
 * person explicitly overrode the wait with Start now), block dispatch immediately inside the claim transaction.
 */
export function followUpParentBlocker(store: Store, taskId: string, taskRef: number): FollowUpParentBlocker | null {
  const tracked = trackedFollowUpParent(store, taskId, taskRef);
  if (tracked === null || tracked.overridden || tracked.held) return null;
  const standing = resolveParentStanding(store, tracked.parent);
  if (standing.kind === "landed") return null;
  const message =
    standing.kind === "archived"
      ? putAwayWords(standing.parent)
      : standing.kind === "cancelled"
        ? `${standing.parent} was cancelled with nothing replacing it`
        : parentWaitWords(standing.parent);
  return { code: "follow-up-parent", parentId: standing.parent, standing: standing.kind, message };
}

/**
 * Makes `followUpId` wait on `parentId` while the parent's work isn't on main. Preserves any explicit human Start now
 * override, resolves supersession before accepting landing, and retains the parent relationship even when already
 * landed so later supersession is caught. It also keeps where the parent's work came from (task-source.ts). Call inside
 * the filing transaction. Returns whether it now waits.
 */
export function waitOnParent(store: Store, followUpId: string, parentId: string, now: Date): boolean {
  carryTaskSource(store, parentId, followUpId, now);
  return placeWait(store, followUpId, parentId, now, false) !== "none";
}

/** A task's open and expired questions (decisions on its runs). */
function openQuestions(store: Store, taskRef: number): number {
  return Number(store.handle.prepare("SELECT COUNT(*) AS n FROM decision d JOIN run r ON r.id = d.run WHERE r.task_ref = ? AND d.state IN ('open','expired')").get(taskRef)?.["n"] ?? 0);
}

/**
 * The wait itself: "placed" when it was placed just now, "waiting" when it already stood, "none" otherwise. With
 * `closeQuestions` (the backfill, for a follow-up filed before this wait existed) a fresh placement also closes the
 * follow-up's open and expired questions, typed 'scope-changed' and never answered: the wait settles "is the parent on
 * main?", so once the parent lands nothing is left for a person. A planning follow-up restarts its plan the same way.
 */
function placeWait(store: Store, followUpId: string, parentId: string, now: Date, closeQuestions: boolean): "placed" | "waiting" | "none" {
  return store.transact(() => {
    const ref = store.lookupRef(followUpId);
    if (ref === null || followUpId === parentId) return "none";
    if (parentWaitOverridden(store, followUpId)) return "none";
    if (parentWaitOf(store, ref.id) !== null) return "waiting";
    const standing = resolveParentStanding(store, parentId);
    if (standing.kind === "landed") {
      // Retain the parent relationship after landing (including follow-ups filed on already-landed parents) so a
      // later cancellation or replacement is caught at claim admission and reconcile.
      const tracked = trackedFollowUpParent(store, followUpId, ref.id);
      if (tracked === null || (!tracked.overridden && tracked.parent !== standing.parent)) {
        const shown = projectSafeParentLabel(store, ref.repo, standing.parent, true);
        store.recordAction({
          at: now.toISOString(),
          actor: ACTOR,
          repo: ref.repo,
          taskId: followUpId,
          runId: null,
          action: PARENT_LANDED_ACTION,
          outcome: standing.parent,
          source: "work",
          detail: `${shown} already landed on main`,
        });
      }
      return "none";
    }
    const targetParent = standing.kind === "waiting" ? standing.parent : parentId;
    if (targetParent === followUpId) return "none";
    store.holdOwned({ taskRef: ref.id, ownerKind: "backoff", ownerId: `${PARENT_WAIT_OWNER}${ref.id}`, reason: `${PARENT_WAIT_PREFIX}${targetParent}`, until: null }, now);
    let closed = closeQuestions ? openQuestions(store, ref.id) : 0;
    if (closed > 0 && !store.restartPlanning(ref.id, now)) closed = store.closeOpenQuestions(ref.id, "scope-changed", now).length;
    const shownTarget = projectSafeParentLabel(store, ref.repo, targetParent);
    store.recordAction({
      at: now.toISOString(),
      actor: ACTOR,
      repo: ref.repo,
      taskId: followUpId,
      runId: null,
      action: PARENT_WAIT_ACTION,
      outcome: targetParent,
      source: "work",
      detail: closed === 0
        ? `Waits for ${shownTarget} to land on main`
        : `Waits for ${shownTarget} to land on main; its ${closed} open question${closed === 1 ? "" : "s"} closed unanswered, because the wait settles whether ${shownTarget} is on main`,
    });
    store.bumpWake();
    return "placed";
  });
}

/**
 * Where a replaced parent's work went: the replacement chain walked to its end, bounded and cycle-safe. `live` is
 * the successor still carrying it; `gone` means the chain ended in a cancelled task nothing replaced; null when it
 * can't be resolved (a cycle, a missing task, too long), and then nothing changes.
 */
export function replacementOf(store: Store, parentId: string): { live: string } | { gone: true } | null {
  const seen = new Set<string>([parentId]);
  let cursor = parentId;
  for (let step = 0; step < REPLACEMENT_STEPS; step++) {
    const next = store.replacementOf(cursor);
    if (next === null) return store.getTask(cursor)?.state === "cancelled" ? { gone: true } : null;
    if (seen.has(next)) return null;
    seen.add(next);
    const task = store.getTask(next);
    if (task === null) return null;
    if (task.state !== "cancelled") return { live: next };
    cursor = next;
  }
  return null;
}

export type FollowUpParentChange = { followUp: string; parent: string; change: "lifted" | "cancelled" | "moved" | "waiting"; to?: string };

/** One follow-up's wait (held or already lifted), settled against its parent in one transaction that re-reads both. */
function settleOne(store: Store, taskRef: number, now: Date): FollowUpParentChange | null {
  return store.transact((): FollowUpParentChange | null => {
    const follow = store.refById(taskRef);
    if (follow === null) return null;
    const followUp = follow.externalId;
    const task = store.getTask(followUp);
    // Only a queued, unarchived, unclaimed follow-up is the pass's to touch.
    if (task === null || task.state !== "queued" || refArchived(store, taskRef) || store.hasLiveClaim(taskRef, now)) return null;
    const tracked = trackedFollowUpParent(store, followUp, taskRef);
    if (tracked === null || tracked.overridden) return null;
    const { parent, held } = tracked;
    const owner = `${PARENT_WAIT_OWNER}${taskRef}`;
    const at = now.toISOString();
    const note = (action: string, outcome: string, detail: string) =>
      store.recordAction({ at, actor: ACTOR, repo: follow.repo, taskId: followUp, runId: null, action, outcome, source: "work", detail });
    const cancel = (why: string): FollowUpParentChange =>
      ({ followUp, parent, change: closeWithParent(store, followUp, parent, why, now) ? "cancelled" : "waiting" });
    // Archival and cancellation/replacement always resolve BEFORE accepting landing.
    const standing = resolveParentStanding(store, parent);
    const shownParent = projectSafeParentLabel(store, follow.repo, parent);
    const shownParentCap = projectSafeParentLabel(store, follow.repo, parent, true);
    const shownTarget = projectSafeParentLabel(store, follow.repo, standing.parent);
    const shownTargetCap = projectSafeParentLabel(store, follow.repo, standing.parent, true);
    if (standing.kind === "archived") return cancel(putAwayWords(shownTargetCap));
    if (standing.kind === "cancelled") return cancel(`${shownTargetCap} was cancelled with nothing replacing it, so this follow-up closed by itself.`);
    if (standing.kind === "unresolved") {
      if (!held) {
        store.holdOwned({ taskRef, ownerKind: "backoff", ownerId: owner, reason: `${PARENT_WAIT_PREFIX}${parent}`, until: null }, now);
        store.bumpWake();
        return { followUp, parent, change: "waiting" };
      }
      return null;
    }
    if (standing.kind === "landed") {
      if (held) {
        store.releaseOwnedHold("backoff", owner);
        // A goal re-pointed while its replacement had no build yet names that build now.
        repointSafely(store, followUp, parent, standing.parent, now);
        note(
          PARENT_LANDED_ACTION,
          standing.parent,
          standing.parent === parent
            ? `${shownParentCap} landed on main; ${followUp} can start`
            : `${shownParentCap} was replaced by ${shownTarget}, which landed on main; ${followUp} can start`,
        );
        store.bumpWake();
        return standing.parent === parent
          ? { followUp, parent, change: "lifted" }
          : { followUp, parent, change: "lifted", to: standing.parent };
      }
      if (standing.parent !== parent) {
        repointSafely(store, followUp, parent, standing.parent, now);
        note(PARENT_LANDED_ACTION, standing.parent, `${shownParentCap} was replaced by ${shownTarget}, which landed on main; ${followUp} can start`);
        store.bumpWake();
        return { followUp, parent, change: "lifted", to: standing.parent };
      }
      return null;
    }
    // standing.kind === "waiting": either still waiting on the same parent, or moved/reinstated onto its replacement.
    if (standing.parent === parent) {
      if (held) return null;
      store.holdOwned({ taskRef, ownerKind: "backoff", ownerId: owner, reason: `${PARENT_WAIT_PREFIX}${parent}`, until: null }, now);
      note(PARENT_WAIT_ACTION, parent, `Waits for ${shownParent} to land on main`);
      store.bumpWake();
      return { followUp, parent, change: "waiting" };
    }
    store.holdOwned({ taskRef, ownerKind: "backoff", ownerId: owner, reason: `${PARENT_WAIT_PREFIX}${standing.parent}`, until: null }, now);
    repointSafely(store, followUp, parent, standing.parent, now);
    note(PARENT_MOVED_ACTION, standing.parent, `${shownParentCap} was replaced by ${shownTarget}; ${followUp} now waits for it`);
    store.bumpWake();
    return { followUp, parent, change: "moved", to: standing.parent };
  });
}

const putAwayWords = (parent: string): string => `${parent} was put away, so this follow-up closed by itself.`;

/**
 * Closes a follow-up because of its parent, the one way both the settle pass and the put-away sweep do it: only a
 * queued follow-up that isn't put away, has no live claim, and wasn't explicitly overridden by a person, its parent
 * wait (if any) released, with a ledger row. Returns whether it closed. Caller holds the transaction.
 */
function closeWithParent(store: Store, followUpId: string, parentId: string, why: string, now: Date): boolean {
  const ref = store.lookupRef(followUpId);
  const task = store.getTask(followUpId);
  if (ref === null || task === null || task.state !== "queued" || refArchived(store, ref.id) || store.hasLiveClaim(ref.id, now) || parentWaitOverridden(store, followUpId)) return false;
  if (!store.setTaskState(followUpId, "cancelled", now, {}, why).ok) return false;
  store.releaseOwnedHold("backoff", `${PARENT_WAIT_OWNER}${ref.id}`);
  store.recordAction({
    at: now.toISOString(),
    actor: ACTOR,
    repo: ref.repo,
    taskId: followUpId,
    runId: null,
    action: "follow-up closed with parent",
    outcome: parentId,
    source: "work",
    detail: why,
  });
  store.bumpWake();
  return true;
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Words for a replacement that has no finished build yet, filled in once it has one. */
const NO_BUILD = { build: "its latest build", commit: "its latest commit" } as const;

/**
 * Points a follow-up's goal at its parent's replacement (`from` → `to`): the parent's id with its build or commit
 * pointer (`from (build #N)`, `from (commit abc1234)`) becomes the replacement's latest finished build or its commit,
 * or "its latest build/commit" while it has none; other whole-token mentions of `from` change only on the goal's first
 * line, so quoted findings stay as they were. With `from === to` only a pending "its latest …" is filled in. A title
 * that embeds the old parent's title follows it. Saved through the normal scope road (propose), which re-files the
 * scope, so an earlier approval goes stale and a planning follow-up plans again. Returns whether anything changed.
 */
function repointFollowUp(store: Store, followUpId: string, from: string, to: string, now: Date): boolean {
  return store.transact(() => {
    const scope = store.getScope(followUpId);
    const followRef = store.lookupRef(followUpId);
    const toRef = store.lookupRef(to);
    if (scope === null || followRef === null || toRef === null) return false;
    // Never copy a replacement's id, build/commit pointer, or title across project boundaries (or unplaced tasks).
    if (followRef.repo === null || toRef.repo !== followRef.repo) return false;
    const run = store.handle.prepare("SELECT id, head_revision FROM run WHERE task_ref = ? AND role = 'builder' AND finished_at IS NOT NULL ORDER BY id DESC LIMIT 1").get(toRef.id);
    const head = run === undefined || run["head_revision"] === null ? null : String(run["head_revision"]);
    const pointer = (kind: "build" | "commit"): string =>
      run === undefined ? NO_BUILD[kind] : kind === "build" ? `build #${Number(run["id"])}` : head !== null && /^[0-9a-f]{7,}$/.test(head) ? `commit ${head.slice(0, 7)}` : NO_BUILD[kind];
    const id = (name: string) => `(?<![A-Za-z0-9_-])${escapeRegExp(name)}(?![A-Za-z0-9_-])`;
    const kindOf = (said: string): "build" | "commit" => said.startsWith("commit") || said === NO_BUILD.commit ? "commit" : "build";
    let goal = scope.goal;
    if (from === to) {
      goal = goal.replace(new RegExp(`${id(from)} \\((${NO_BUILD.build}|${NO_BUILD.commit})\\)`, "g"), (_all, said: string) => `${to} (${pointer(kindOf(said))})`);
    } else {
      goal = goal.replace(new RegExp(`${id(from)} \\((build #\\d+|commit [0-9a-f]{7,40}|${NO_BUILD.build}|${NO_BUILD.commit})\\)`, "g"), (_all, said: string) => `${to} (${pointer(kindOf(said))})`);
      const [first = "", ...rest] = goal.split("\n");
      goal = [first.replace(new RegExp(id(from), "g"), to), ...rest].join("\n");
    }
    const task = store.getTask(followUpId);
    const fromTitle = store.getTask(from)?.title ?? null;
    const toTitle = store.getTask(to)?.title ?? null;
    const title = task === null || fromTitle === null || toTitle === null || fromTitle === toTitle || fromTitle === "" || !task.title.includes(fromTitle) ? null
      : task.title.replace(fromTitle, toTitle).slice(0, 200);
    if (goal === scope.goal && title === null) return false;
    if (goal !== scope.goal) {
      propose(store, {
        taskId: followUpId,
        goal,
        outOfScope: scope.outOfScope,
        touches: scope.touches,
        budgetMicrousd: scope.budgetMicrousd,
        acceptance: scope.acceptance,
        ...(scope.qualityMode === undefined ? {} : { qualityMode: scope.qualityMode }),
        candidate: scope.candidate ?? null,
        proposedVia: scope.proposedVia ?? null,
        now,
      });
    }
    if (title !== null) store.handle.prepare("UPDATE task SET title = ? WHERE id = ?").run(title, followUpId);
    store.recordAction({
      at: now.toISOString(),
      actor: ACTOR,
      repo: toRef.repo,
      taskId: followUpId,
      runId: null,
      action: "follow-up goal re-pointed",
      outcome: to,
      source: "work",
      detail: from === to ? `Its goal now names ${to}'s build` : `Its goal now names ${to} in place of ${from}`,
    });
    return true;
  });
}

/** repointFollowUp that never fails the settle: a refused rewrite leaves the goal as it was and the wait still moves. */
function repointSafely(store: Store, followUpId: string, from: string, to: string, now: Date): void {
  try { store.savepoint(() => repointFollowUp(store, followUpId, from, to, now)); } catch { /* the goal stays as it was */ }
}

/** Filing rows whose parent was put away in the ledger window (from, last]. */
function archivedFilingsInWindow(store: Store, from: number, last: number): { parent: string; followUp: string }[] {
  const archived = store.handle.prepare("SELECT DISTINCT task_id FROM action_ledger WHERE id > ? AND id <= ? AND action = ? AND task_id IS NOT NULL").all(from, last, ARCHIVED_ACTION)
    .map(row => String(row["task_id"]));
  const pairs: { parent: string; followUp: string }[] = [];
  for (const taskId of archived) {
    const family = store.taskFamilyOf(taskId, null, true);
    const ids = family === null ? [taskId] : [...new Set([taskId, ...family.versions.map(one => one.id)])];
    const filings = store.handle.prepare(`SELECT task_id AS parent, outcome AS follow_up FROM action_ledger
        WHERE task_id IN (SELECT value FROM json_each(?)) AND action IN (SELECT value FROM json_each(?)) AND outcome IS NOT NULL ORDER BY id`)
      .all(JSON.stringify(ids), JSON.stringify(FOLLOW_UP_FILING_ACTIONS));
    for (const row of filings) pairs.push({ parent: String(row["parent"]), followUp: String(row["follow_up"]) });
  }
  return pairs;
}

function closeArchivedFiling(store: Store, parent: string, followUp: string, now: Date): FollowUpParentChange | null {
  const parentRef = store.lookupRef(parent);
  if (parentRef === null || !refArchived(store, parentRef.id)) return null;
  const followRef = store.lookupRef(followUp);
  const shownParent = projectSafeParentLabel(store, followRef?.repo ?? null, parent, true);
  try {
    return store.transact(() => closeWithParent(store, followUp, parent, putAwayWords(shownParent), now))
      ? { followUp, parent, change: "cancelled" }
      : null;
  } catch { return null; }
}

type BackfillWindow = { from: number; cursorEnd: number; rows: { parent: string; followUp: string }[] };

/**
 * Next bounded slice of older follow-up filings to backfill: scans at most `BACKFILL_WINDOW` ledger rows forward
 * from `BACKFILL_CURSOR` and yields at most `batchLimit` candidate filings per pass. When more filings remain inside
 * the window, `cursorEnd` stops at the last returned filing's ledger id so subsequent passes resume without skipping.
 */
function nextBackfillWindow(store: Store, batchLimit: number): BackfillWindow | null {
  const from = store.serviceCursor(BACKFILL_CURSOR);
  const last = store.handle.prepare("SELECT MAX(id) AS id FROM (SELECT id FROM action_ledger WHERE id > ? ORDER BY id LIMIT ?)").get(from, BACKFILL_WINDOW)?.["id"];
  if (last === null || last === undefined) return null;
  const cap = Math.max(1, batchLimit);
  const raw = store.handle.prepare(`SELECT a.id AS id, a.task_id AS parent, a.outcome AS follow_up FROM action_ledger a
      JOIN task t ON t.id = a.outcome AND t.state = 'queued'
      JOIN task_ref r ON r.backend = 'built-in' AND r.external_id = a.outcome
    WHERE a.id > ? AND a.id <= ? AND a.action IN (SELECT value FROM json_each(?)) AND a.task_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM task_archive ta WHERE ta.task_ref = r.id)
      AND NOT EXISTS (SELECT 1 FROM action_ledger p WHERE p.task_id = a.outcome AND p.action IN (?, ?, ?, ?))
    ORDER BY a.id LIMIT ?`).all(from, Number(last), JSON.stringify(FOLLOW_UP_FILING_ACTIONS), ...TRACKED_PARENT_ACTIONS, PARENT_WAIT_OVERRIDDEN_ACTION, cap + 1);
  const truncated = raw.length > cap;
  const slice = truncated ? raw.slice(0, cap) : raw;
  const cursorEnd = truncated ? Number(slice[slice.length - 1]!["id"]) : Number(last);
  return {
    from,
    cursorEnd,
    rows: slice.map(row => ({ parent: String(row["parent"]), followUp: String(row["follow_up"]) })),
  };
}

/**
 * Follow-ups filed before this wait existed: a queued follow-up a filing row names, that never waited and whose parent
 * hasn't landed, waits now (once), and the questions it already asked close unanswered (placeWait). The ledger is read
 * forward from a cursor in small bounded batches so each filing row is looked at once without blocking the loop.
 */
function backfill(store: Store, now: Date, batchLimit = BACKFILL_BATCH): FollowUpParentChange[] {
  const batch = nextBackfillWindow(store, batchLimit);
  if (batch === null) return [];
  for (const row of batch.rows) {
    try { placeWait(store, row.followUp, row.parent, now, true); } catch { /* left as it is */ }
  }
  const closed: FollowUpParentChange[] = [];
  try {
    for (const row of archivedFilingsInWindow(store, batch.from, batch.cursorEnd)) {
      const done = closeArchivedFiling(store, row.parent, row.followUp, now);
      if (done !== null) closed.push(done);
    }
  } catch { /* the waiting ones still close in the settle pass */ }
  store.setServiceCursor(BACKFILL_CURSOR, batch.cursorEnd, now);
  return closed;
}

async function backfillAsync(store: Store, now: Date, slice: () => Promise<void>, batchLimit = BACKFILL_BATCH): Promise<FollowUpParentChange[]> {
  const batch = nextBackfillWindow(store, batchLimit);
  if (batch === null) return [];
  for (const row of batch.rows) {
    await slice();
    try { placeWait(store, row.followUp, row.parent, now, true); } catch { /* left as it is */ }
  }
  const closed: FollowUpParentChange[] = [];
  try {
    for (const row of archivedFilingsInWindow(store, batch.from, batch.cursorEnd)) {
      await slice();
      const done = closeArchivedFiling(store, row.parent, row.followUp, now);
      if (done !== null) closed.push(done);
    }
  } catch { /* the waiting ones still close in the settle pass */ }
  store.setServiceCursor(BACKFILL_CURSOR, batch.cursorEnd, now);
  return closed;
}

/**
 * The waiting follow-ups this pass looks at: up to `limit` from just past the last one the previous pass looked at, in
 * hold order, wrapping to the start for the rest (never one twice), so every wait is reached within a bounded number of
 * passes however many older ones still wait. The cursor moves to the last one looked at.
 */
function settleRound(store: Store, repo: string | null, limit: number, now: Date): number[] {
  const key = repo === null ? SETTLE_CURSOR : `${SETTLE_CURSOR}:${createHash("sha256").update(repo).digest("hex").slice(0, 16)}`;
  const cursor = store.serviceCursor(key);
  const read = (after: boolean, count: number) => store.handle.prepare(`SELECT h.id AS id, h.task_ref AS ref FROM hold h JOIN task_ref r ON r.id = h.task_ref
    WHERE h.owner_kind = 'backoff' AND h.owner_id = '${PARENT_WAIT_OWNER}' || h.task_ref AND (? IS NULL OR r.repo = ?) AND (CASE WHEN ? THEN h.id > ? ELSE h.id <= ? END)
    ORDER BY h.id LIMIT ?`).all(repo, repo, after ? 1 : 0, cursor, cursor, count).map(row => ({ id: Number(row["id"]), ref: Number(row["ref"]) }));
  const ahead = read(true, limit);
  const round = ahead.length < limit && cursor > 0 ? [...ahead, ...read(false, limit - ahead.length)] : ahead;
  // Written only when it moves: an empty round on an idle project writes nothing, so a pass never waits on the
  // writer lock for a cursor that didn't change (#656).
  const next = round.length === 0 ? 0 : round[round.length - 1]!.id;
  if (next !== cursor) store.setServiceCursor(key, next, now);
  return round.map(one => one.ref);
}

/** Where the released-follow-up round resumes, per store and project: each pass continues after the last ref it read and
 * wraps to the start, so a project with more released follow-ups than one round holds visits every one of them. */
const releasedCursor = new WeakMap<Store, Map<string, number>>();

/** Queued follow-ups whose parent wait was lifted (or never needed because the parent had already landed), bounded. */
function settleReleasedRound(store: Store, repo: string | null, limit: number): number[] {
  const cursors = releasedCursor.get(store) ?? new Map<string, number>();
  releasedCursor.set(store, cursors);
  const key = repo ?? "";
  const read = (after: number): number[] => store.handle
    .prepare(
      `SELECT r.id AS ref
       FROM task t
       JOIN task_ref r ON r.backend = 'built-in' AND r.external_id = t.id
       WHERE t.state = 'queued'
         AND r.id > ?
         AND (? IS NULL OR r.repo = ?)
         AND NOT EXISTS (SELECT 1 FROM task_archive ta WHERE ta.task_ref = r.id)
         AND NOT EXISTS (SELECT 1 FROM hold h WHERE h.task_ref = r.id AND h.owner_kind = 'backoff' AND h.owner_id = '${PARENT_WAIT_OWNER}' || r.id)
         AND EXISTS (SELECT 1 FROM action_ledger a WHERE a.task_id = t.id AND a.action IN (?, ?, ?))
         AND NOT EXISTS (SELECT 1 FROM action_ledger o WHERE o.task_id = t.id AND o.action = ?)
       ORDER BY r.id LIMIT ?`,
    )
    .all(after, repo, repo, ...TRACKED_PARENT_ACTIONS, PARENT_WAIT_OVERRIDDEN_ACTION, limit)
    .map(row => Number(row["ref"]));
  const after = cursors.get(key) ?? 0;
  let refs = read(after);
  if (refs.length < limit && after > 0) refs = [...refs, ...read(0).filter(ref => ref <= after && !refs.includes(ref)).slice(0, limit - refs.length)];
  cursors.set(key, refs.length < limit || refs.length === 0 ? 0 : refs[refs.length - 1]!);
  return refs;
}

/**
 * Synchronous reconcile pass: backfill one bounded batch of older follow-ups and close those of put-away parents
 * (every project), then settle the next round of waiting and released queued follow-ups in `repo` (every project when
 * null) against their parents. Bounded; each change is its own transaction.
 */
export function reconcileFollowUpParents(store: Store, repo: string | null, now: Date, options: { limit?: number; batchLimit?: number } = {}): FollowUpParentChange[] {
  const closed = backfill(store, now, options.batchLimit);
  const limit = options.limit ?? PASS_LIMIT;
  const refs = [...new Set([...settleRound(store, repo, limit, now), ...settleReleasedRound(store, repo, limit)])];
  const changes: FollowUpParentChange[] = [...closed];
  for (const ref of refs) {
    try {
      const change = settleOne(store, ref, now);
      if (change !== null && change.change !== "waiting") changes.push(change);
    } catch { /* the next pass tries again */ }
  }
  return changes;
}

/**
 * Event-loop-friendly reconcile pass (operate.ts, after landed work): runs the same bounded backfill and settle
 * passes as `reconcileFollowUpParents`, yielding to timers and I/O via `loopSlicer` between units of work.
 */
export async function reconcileFollowUpParentsAsync(
  store: Store,
  repo: string | null,
  now: Date,
  options: { limit?: number; batchLimit?: number; sliceMs?: number } = {},
): Promise<FollowUpParentChange[]> {
  const slice = loopSlicer(options.sliceMs);
  const closed = await backfillAsync(store, now, slice, options.batchLimit);
  const limit = options.limit ?? PASS_LIMIT;
  const refs = [...new Set([...settleRound(store, repo, limit, now), ...settleReleasedRound(store, repo, limit)])];
  const changes: FollowUpParentChange[] = [...closed];
  for (const ref of refs) {
    await slice();
    try {
      const change = settleOne(store, ref, now);
      if (change !== null && change.change !== "waiting") changes.push(change);
    } catch { /* the next pass tries again */ }
  }
  return changes;
}

/** The automatic review's own filings (build-review.ts): its actor and action. */
const REVIEWER_ACTOR = "automatic review";
/** Ledger rows read around a follow-up's own first row when looking for the row that filed it. */
const FILING_WINDOW_BEFORE = 64;
const FILING_WINDOW_AFTER = 512;

/**
 * The result a follow-up was filed for (its filing row's task), or null when `taskId` isn't a follow-up. Every filing
 * action counts: the automatic review's, and a person's Add tests. The reviewer's filing reads through the ledger's
 * actor index; any other is looked for in a small primary-key window around the follow-up's own first ledger row
 * (task index), since a follow-up is filed in the transaction that creates it.
 */
export function followUpParentOf(store: Pick<Store, "handle">, taskId: string): string | null {
  const reviewed = store.handle.prepare("SELECT task_id FROM action_ledger WHERE actor = ? AND action = ? AND outcome = ? AND task_id IS NOT NULL ORDER BY id LIMIT 1")
    .get(REVIEWER_ACTOR, FOLLOW_UP_FILING_ACTIONS[0], taskId);
  if (reviewed !== undefined) return String(reviewed["task_id"]);
  const first = store.handle.prepare("SELECT MIN(id) AS id FROM action_ledger WHERE task_id = ?").get(taskId)?.["id"];
  if (first === null || first === undefined) return null;
  const row = store.handle.prepare(`SELECT task_id FROM action_ledger WHERE id BETWEEN ? AND ? AND outcome = ? AND task_id IS NOT NULL AND task_id <> ?
      AND action IN (SELECT value FROM json_each(?)) ORDER BY id LIMIT 1`)
    .get(Number(first) - FILING_WINDOW_BEFORE, Number(first) + FILING_WINDOW_AFTER, taskId, taskId, JSON.stringify(FOLLOW_UP_FILING_ACTIONS));
  return row === undefined ? null : String(row["task_id"]);
}
