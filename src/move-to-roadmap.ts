/**
 * Move tasks to Roadmap (v219): a person's act distinct from Archive.
 *
 * - Archive means done with a task (lives in the Archive place).
 * - Move to Roadmap means still wanted, now tracked on the Roadmap (`rm-N`).
 * - A non-running task becomes a new Roadmap Inbox item (carrying title, goal/notes,
 *   and a link back) or links to an existing Roadmap item (`relation = 'moved-from'`).
 * - The task leaves Needs you and every active list (and does NOT enter Archive),
 *   keeps its full history, and reads "Moved to Roadmap → rm-N" everywhere it's shown.
 * - Strictly a person's act: agents may propose via chat cards, never execute directly.
 * - Preview-first with deterministic SHA-256 digest binding for bulk moves.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { validateRoadmapText } from "./contracts/roadmap.js";
import { createRoadmapItem, type RoadmapWriteContext } from "./roadmap.js";
import { repoVisibleTo } from "./roadmap-reads.js";
import {
  formatRoadmapItemId,
  parseRoadmapItemId,
  ROADMAP_AGENT_CREATED_VIA,
  ROADMAP_GLOBAL_BOARD_ID,
  ROADMAP_LIMITS,
  type RoadmapCreatedVia,
} from "./roadmap-types.js";
import {
  archiveOf,
  liveFamilyAttempt,
  movedToRoadmapOf,
  refArchived,
  taskFamilyRefs,
  type Store,
} from "./store.js";
import { approverStandsNow, familyRepoOf } from "./tidy.js";
import type { WorkSummaryAccess } from "./work-summary.js";

export const MOVE_TO_ROADMAP_MAX_BULK = ROADMAP_LIMITS.maxBulkItems;

export type MoveToRoadmapActor = {
  person: string;
  agent: string | null;
  role: "approver" | "viewer";
  createdVia: RoadmapCreatedVia;
  repos: readonly string[] | null;
  includeUnscoped?: boolean | undefined;
  now: Date;
};

export type MoveToRoadmapTargetPreview =
  | { kind: "new"; boardId: string }
  | { kind: "existing"; itemId: string; itemVersion: number; itemTitle: string; boardId: string; repo: string | null };

export type MoveToRoadmapItemPreview = {
  taskId: string;
  rootId: string;
  title: string;
  repo: string | null;
  state: string;
  members: number[];
  versionsCount: number;
  goal: string | null;
};

export type MoveToRoadmapSkipped = {
  taskId: string;
  reason: string;
  message: string;
};

export type MoveToRoadmapPreview = {
  digest: string;
  target: MoveToRoadmapTargetPreview;
  reason: string;
  eligible: MoveToRoadmapItemPreview[];
  skipped: MoveToRoadmapSkipped[];
};

export type MoveToRoadmapPreviewResult =
  | { ok: true; preview: MoveToRoadmapPreview }
  | { ok: false; status: number; error: string; message: string };

export type MoveToRoadmapMoved = {
  taskId: string;
  rootId: string;
  title: string;
  itemId: string;
  created: boolean;
  versions: number;
};

export type MoveToRoadmapResult =
  | { ok: true; status: number; moved: MoveToRoadmapMoved[]; skipped: MoveToRoadmapSkipped[]; digest: string }
  | { ok: false; status: number; error: string; message: string; preview?: MoveToRoadmapPreview };

export type PromotedFromRoadmapInfo = {
  itemId: string;
  itemTitle: string | null;
  earlierTasks: { taskId: string; title: string }[];
};

function hashesEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function sanitizeLine(raw: string, maxChars: number): string {
  return raw.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim().slice(0, maxChars);
}

function sanitizeMultiline(raw: string, maxChars: number): string {
  return raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]+/g, " ").trim().slice(0, maxChars);
}

/** Deterministic 32-hex digest binding the exact eligible families, target item/version, and reason. */
export function moveToRoadmapDigest(input: {
  target: MoveToRoadmapTargetPreview;
  reason: string;
  eligible: readonly MoveToRoadmapItemPreview[];
}): string {
  const targetKey = input.target.kind === "new"
    ? { kind: "new", boardId: input.target.boardId }
    : { kind: "existing", itemId: input.target.itemId, itemVersion: input.target.itemVersion, boardId: input.target.boardId };
  const set = input.eligible
    .map(one => [one.taskId, one.rootId, [...one.members].sort((a, b) => a - b).join(","), one.repo ?? "", one.state])
    .sort((a, b) => a[0]!.localeCompare(b[0]!));
  return createHash("sha256").update(JSON.stringify({ target: targetKey, reason: input.reason, set }), "utf8").digest("hex").slice(0, 32);
}

/** "Moved to Roadmap → rm-N": the canonical phrase every surface shows. */
export function movedToRoadmapLabel(itemId: string): string {
  return `Moved to Roadmap → ${itemId}`;
}

/** One plain sentence describing who moved a task and why. */
export function movedToRoadmapWords(moved: { roadmapItemId: string; by: string; reason: string }): string {
  const base = `Moved to Roadmap (${moved.roadmapItemId}) by ${moved.by}`;
  return moved.reason && moved.reason !== "Moved to Roadmap" ? `${base}: ${moved.reason}` : base;
}

function includesUnplaced(access: WorkSummaryAccess): boolean {
  return access.principal === "operator" && access.includeUnplaced === true;
}

function repoAllowed(access: WorkSummaryAccess, repo: string | null): boolean {
  if (access.repos === null) return true;
  if (repo === null) return includesUnplaced(access);
  return access.repos.includes(repo);
}

/** Read-only preview of moving one or more tasks to Roadmap (new Inbox items or one existing item). */
export function previewMoveToRoadmap(
  store: Store,
  now: Date,
  input: {
    taskIds: readonly string[];
    itemId?: string | null;
    boardId?: string;
    reason?: string | null;
    access: WorkSummaryAccess;
  },
): MoveToRoadmapPreviewResult {
  const ids = [...new Set(input.taskIds.map(s => s.trim()).filter(Boolean))];
  if (ids.length === 0 || ids.length > MOVE_TO_ROADMAP_MAX_BULK) {
    return { ok: false, status: 400, error: "usage", message: `Choose between 1 and ${MOVE_TO_ROADMAP_MAX_BULK} tasks to move.` };
  }
  const reasonRaw = (input.reason ?? "").trim();
  if (reasonRaw !== "") {
    const prob = validateRoadmapText("Reason", reasonRaw, { maxChars: ROADMAP_LIMITS.archiveReason, multiline: false });
    if (prob !== null) return { ok: false, status: 400, error: prob.reason, message: prob.message };
  }

  let target: MoveToRoadmapTargetPreview;
  let existingCount = 0;
  let existingLinkedIds = new Set<string>();
  const boardId = input.boardId?.trim() || ROADMAP_GLOBAL_BOARD_ID;

  if (input.itemId != null && input.itemId.trim() !== "") {
    const parsedNum = parseRoadmapItemId(input.itemId);
    if (parsedNum === null) {
      return { ok: false, status: 400, error: "bad-id", message: "Roadmap item IDs look like rm-12." };
    }
    const row = store.handle.prepare(
      "SELECT id, version, board_id, repo, title, archived_at FROM roadmap_item WHERE id = ?",
    ).get(parsedNum) as Record<string, unknown> | undefined;
    const itemRepo = row?.["repo"] == null ? null : String(row["repo"]);
    const viewerAccess = { repos: input.access.repos, includeUnscoped: input.access.repos === null || includesUnplaced(input.access) };
    if (row === undefined || !repoVisibleTo(viewerAccess, itemRepo)) {
      return { ok: false, status: 404, error: "not-found", message: `Roadmap item ${input.itemId.trim()} was not found.` };
    }
    if (row["archived_at"] != null) {
      return { ok: false, status: 409, error: "item-archived", message: `Roadmap item ${formatRoadmapItemId(parsedNum)} is archived. Restore it before linking tasks.` };
    }
    const linked = store.handle.prepare("SELECT task_id FROM roadmap_item_task WHERE item_id = ?").all(parsedNum) as { task_id: string }[];
    existingCount = linked.length;
    existingLinkedIds = new Set(linked.map(r => String(r.task_id)));
    target = {
      kind: "existing",
      itemId: formatRoadmapItemId(parsedNum),
      itemVersion: Number(row["version"]),
      itemTitle: String(row["title"]),
      boardId: String(row["board_id"]),
      repo: itemRepo,
    };
  } else {
    target = { kind: "new", boardId };
  }

  const eligible: MoveToRoadmapItemPreview[] = [];
  const skipped: MoveToRoadmapSkipped[] = [];
  const seenRoots = new Set<string>();
  let newLinksAdded = 0;

  for (const taskId of ids) {
    const ref = store.lookupRef(taskId);
    const task = store.getTask(taskId);
    if (ref === null || task === null || !repoAllowed(input.access, ref.repo)) {
      skipped.push({ taskId, reason: "unknown-task", message: `No task ${taskId}.` });
      continue;
    }
    const family = store.taskFamilyOf(taskId, input.access.repos, includesUnplaced(input.access));
    const rootId = family !== null && family.problem === null ? family.root.id : taskId;
    const rootTitle = family !== null && family.problem === null ? family.root.title : task.title;
    const famRefs = taskFamilyRefs(store, taskId);
    const members = famRefs.length > 0 ? famRefs.map(one => one.id) : [ref.id];
    const famRepo = familyRepoOf(store, members) ?? ref.repo;

    if (!repoAllowed(input.access, famRepo)) {
      skipped.push({ taskId, reason: "unknown-task", message: `No task ${taskId}.` });
      continue;
    }
    if (seenRoots.has(rootId)) continue;
    seenRoots.add(rootId);

    const moved = movedToRoadmapOf(store, taskId) ?? movedToRoadmapOf(store, rootId);
    if (moved !== null) {
      skipped.push({ taskId, reason: "moved", message: `${taskId} was already moved to Roadmap (${moved.roadmapItemId}).` });
      continue;
    }
    const archived = archiveOf(store, taskId) ?? archiveOf(store, rootId);
    if (archived !== null) {
      skipped.push({ taskId, reason: "archived", message: `${taskId} is archived. Restore it first before moving to Roadmap.` });
      continue;
    }
    const live = liveFamilyAttempt(store, members, now);
    if (live !== null) {
      skipped.push({ taskId, reason: "live", message: `${taskId} is still running. Stop it or let it finish before moving to Roadmap.` });
      continue;
    }
    if (target.kind === "existing" && !existingLinkedIds.has(rootId)) {
      if (existingCount + newLinksAdded >= ROADMAP_LIMITS.maxTasksPerItem) {
        skipped.push({ taskId, reason: "too-many-links", message: `${target.itemId} already has the maximum of ${ROADMAP_LIMITS.maxTasksPerItem} linked tasks.` });
        continue;
      }
      newLinksAdded += 1;
    }
    const scope = store.getScope(family?.current.id ?? taskId) ?? store.getScope(rootId);
    eligible.push({
      taskId,
      rootId,
      title: rootTitle,
      repo: famRepo,
      state: family?.current.state ?? task.state,
      members: [...members].sort((a, b) => a - b),
      versionsCount: members.length,
      goal: scope?.goal ?? null,
    });
  }

  const digest = moveToRoadmapDigest({ target, reason: reasonRaw, eligible });
  return { ok: true, preview: { digest, target, reason: reasonRaw, eligible, skipped } };
}

function buildMovedItemBody(store: Store, item: MoveToRoadmapItemPreview, reason: string): string {
  const scope = store.getScope(item.taskId) ?? store.getScope(item.rootId);
  const parts: string[] = [];
  const goal = scope?.goal ? sanitizeMultiline(scope.goal, 4_000) : "";
  if (goal !== "") parts.push(goal);
  const outOfScope = scope?.outOfScope ? sanitizeMultiline(scope.outOfScope, 1_500) : "";
  if (outOfScope !== "") parts.push(`Out of scope: ${outOfScope}`);
  if (reason !== "") parts.push(`Move note: ${reason}`);
  parts.push(`Moved from task [${item.rootId}](/t/${encodeURIComponent(item.rootId)}).`);
  const joined = parts.join("\n\n");
  return joined.length <= ROADMAP_LIMITS.body ? joined : joined.slice(0, ROADMAP_LIMITS.body - 1) + "…";
}

function markFamilyMovedToRoadmap(
  store: Store,
  item: MoveToRoadmapItemPreview,
  itemIdNum: number,
  by: string,
  reason: string,
  now: Date,
): void {
  const at = now.toISOString();
  const familyRefs = taskFamilyRefs(store, item.taskId);
  const refs = familyRefs.length > 0 ? familyRefs.map(one => one.id) : item.members;
  const familyTaskIds = familyRefs.length > 0 ? familyRefs.map(one => one.taskId) : [item.taskId];
  const storedReason = sanitizeLine(reason, ROADMAP_LIMITS.archiveReason) || "Moved to Roadmap";
  const insert = store.handle.prepare(
    "INSERT INTO task_archive (task_ref, by, by_kind, rule, reason, at, roadmap_item_id) VALUES (?, ?, 'person', NULL, ?, ?, ?)",
  );
  for (const ref of refs) {
    if (!refArchived(store, ref)) insert.run(ref, by, storedReason, at, itemIdNum);
  }
  const refsJson = JSON.stringify(refs);
  const idsJson = JSON.stringify(familyTaskIds);
  store.handle.prepare("DELETE FROM pending_agent_change WHERE task_ref IN (SELECT value FROM json_each(?))").run(refsJson);
  store.handle.prepare("UPDATE notification SET resolved_at = ? WHERE resolved_at IS NULL AND task_ref IN (SELECT value FROM json_each(?))").run(at, refsJson);
  store.handle.prepare(
    `UPDATE notification SET resolved_at = ? WHERE resolved_at IS NULL AND EXISTS (
      SELECT 1 FROM flow_card c
      WHERE (c.task IN (SELECT value FROM json_each(?)) OR c.primary_task IN (SELECT value FROM json_each(?)))
        AND (notification.dedupe_key LIKE 'flow:' || c.id || ':%' OR notification.dedupe_key LIKE 'flow-card:' || c.id || ':%')
    )`,
  ).run(at, idsJson, idsJson);
  const formattedId = formatRoadmapItemId(itemIdNum);
  store.recordAction({
    at,
    actor: `operator:${by}`,
    repo: item.repo,
    taskId: item.rootId,
    runId: null,
    action: "task moved to roadmap",
    outcome: formattedId,
    source: "work",
    detail: `${storedReason} → ${formattedId}${refs.length > 1 ? ` (${refs.length} versions)` : ""}`,
  });
}

/**
 * Move one or more non-running tasks to Roadmap in a single write transaction.
 * Refuses any agent caller (strictly a person's act). Re-verifies standing, liveness,
 * and (when provided or required) exact preview digest binding inside the write lock.
 */
export function moveTasksToRoadmap(
  store: Store,
  ctx: MoveToRoadmapActor,
  input: {
    taskIds: readonly string[];
    itemId?: string | null;
    boardId?: string;
    reason?: string | null;
    digest?: string | null;
    requireDigest?: boolean;
  },
): MoveToRoadmapResult {
  if (ctx.agent !== null || ROADMAP_AGENT_CREATED_VIA.has(ctx.createdVia)) {
    return {
      ok: false,
      status: 403,
      error: "agent-forbidden",
      message: "Moving a task to Roadmap is a person's act; agents may propose it but cannot perform it.",
    };
  }
  if (ctx.role !== "approver") {
    return {
      ok: false,
      status: 403,
      error: "viewer-read-only",
      message: "Only an approver can move tasks to Roadmap.",
    };
  }

  const access: WorkSummaryAccess = {
    principal: "operator",
    repos: ctx.repos === null ? null : [...ctx.repos],
    includeUnplaced: ctx.repos === null || ctx.includeUnscoped === true,
  };

  let abortError: MoveToRoadmapResult | null = null;

  try {
    const result = store.transact<MoveToRoadmapResult>(() => {
      const fresh = previewMoveToRoadmap(store, ctx.now, {
        taskIds: input.taskIds,
        ...(input.itemId === undefined ? {} : { itemId: input.itemId }),
        ...(input.boardId === undefined ? {} : { boardId: input.boardId }),
        ...(input.reason === undefined ? {} : { reason: input.reason }),
        access,
      });
      if (!fresh.ok) return fresh;
      const preview = fresh.preview;

      if (input.requireDigest === true || (input.digest != null && input.digest !== "")) {
        if (!input.digest || !hashesEqual(input.digest, preview.digest)) {
          return {
            ok: false,
            status: 409,
            error: "changed",
            message: "The selection changed since you previewed it. Review the updated preview and try again.",
            preview,
          };
        }
      }

      if (preview.eligible.length === 0) {
        const first = preview.skipped[0];
        return {
          ok: false,
          status: first?.reason === "unknown-task" ? 404 : 409,
          error: first?.reason ?? "empty",
          message: first?.message ?? "No eligible tasks to move.",
          preview,
        };
      }

      // Check approver standing under the write lock for every target project and existing item.
      if (preview.target.kind === "existing") {
        const itemStanding = approverStandsNow(store, ctx.person, preview.target.repo);
        if (itemStanding !== null) {
          return { ok: false, status: 403, error: "blocked", message: itemStanding, preview };
        }
      }
      for (const item of preview.eligible) {
        const standing = approverStandsNow(store, ctx.person, item.repo);
        if (standing !== null) {
          return { ok: false, status: 403, error: "blocked", message: standing, preview };
        }
      }

      const writeCtx: RoadmapWriteContext = {
        actor: { person: ctx.person, agent: null },
        createdVia: ctx.createdVia,
        provenance: "person",
        repos: ctx.repos,
        includeUnscoped: ctx.includeUnscoped,
        role: "approver",
        now: ctx.now,
      };
      const iso = ctx.now.toISOString();
      const moved: MoveToRoadmapMoved[] = [];

      for (const item of preview.eligible) {
        // Re-check liveness right before mutation.
        if (liveFamilyAttempt(store, item.members, ctx.now) !== null) {
          abortError = { ok: false, status: 409, error: "live", message: `${item.taskId} started running before it could be moved.` };
          throw new Error("move-to-roadmap-abort");
        }
        let targetItemNum: number;
        let targetItemId: string;
        let created = false;

        if (preview.target.kind === "new") {
          const safeTitle = sanitizeLine(item.title, ROADMAP_LIMITS.title) || item.rootId;
          const body = buildMovedItemBody(store, item, preview.reason);
          const taskUrl = `/t/${encodeURIComponent(item.rootId)}`;
          const made = createRoadmapItem(store, writeCtx, {
            boardId: preview.target.boardId,
            repo: item.repo,
            title: safeTitle,
            body,
            links: [{ label: `Original task (${item.rootId})`, url: taskUrl }],
            sourceRef: `task:${item.rootId}`,
          });
          if (!made.ok || made.itemId === null) {
            abortError = { ok: false, status: made.ok ? 500 : made.status, error: made.ok ? "create-failed" : made.error, message: made.ok ? "Could not create Roadmap item." : made.message };
            throw new Error("move-to-roadmap-abort");
          }
          targetItemId = made.itemId;
          targetItemNum = parseRoadmapItemId(made.itemId)!;
          created = true;
        } else {
          targetItemId = preview.target.itemId;
          targetItemNum = parseRoadmapItemId(preview.target.itemId)!;
        }

        // Record the 'moved-from' relation between the Roadmap item and the task.
        store.handle.prepare(
          `INSERT INTO roadmap_item_task (item_id, task_id, relation, actor_person, actor_agent, created_at)
           VALUES (?, ?, 'moved-from', ?, NULL, ?)
           ON CONFLICT(item_id, task_id) DO UPDATE SET relation = 'moved-from', actor_person = excluded.actor_person, actor_agent = NULL, created_at = excluded.created_at`,
        ).run(targetItemNum, item.rootId, ctx.person, iso);

        if (!created) {
          store.handle.prepare("UPDATE roadmap_item SET version = version + 1, updated_at = ? WHERE id = ?").run(iso, targetItemNum);
          store.handle.prepare(
            `INSERT INTO roadmap_event (board_id, item_id, repo, kind, actor_person, actor_agent, detail_json, created_at)
             VALUES (?, ?, ?, 'linked', ?, NULL, ?, ?)`,
          ).run(
            preview.target.boardId,
            targetItemNum,
            preview.target.kind === "existing" ? preview.target.repo : item.repo,
            ctx.person,
            JSON.stringify({ action: "moved-from", taskId: item.rootId, ...(preview.reason ? { reason: preview.reason } : {}) }),
            iso,
          );
        }

        markFamilyMovedToRoadmap(store, item, targetItemNum, ctx.person, preview.reason, ctx.now);
        moved.push({
          taskId: item.taskId,
          rootId: item.rootId,
          title: item.title,
          itemId: targetItemId,
          created,
          versions: item.versionsCount,
        });
      }

      store.bumpWake();
      return { ok: true, status: 200, moved, skipped: preview.skipped, digest: preview.digest };
    });
    return result;
  } catch (err) {
    if (abortError !== null) return abortError;
    throw err;
  }
}

/**
 * If a task was promoted from a Roadmap item that was originally moved from an earlier task,
 * returns the Roadmap item and any visible earlier 'moved-from' tasks so the fresh task links back.
 */
export function promotedRoadmapLineageOf(
  store: Store,
  taskId: string,
  canSeeRepo: (repo: string | null) => boolean,
): PromotedFromRoadmapInfo | null {
  const promoted = store.handle.prepare(
    `SELECT lt.item_id, ri.title, ri.repo
     FROM roadmap_item_task lt
     JOIN roadmap_item ri ON ri.id = lt.item_id
     WHERE lt.task_id = ? AND lt.relation = 'promoted'
     ORDER BY lt.created_at DESC
     LIMIT 1`,
  ).get(taskId) as { item_id: number; title: string | null; repo: string | null } | undefined;
  if (promoted === undefined) return null;
  if (!canSeeRepo(promoted.repo == null ? null : String(promoted.repo))) return null;
  const itemNum = Number(promoted.item_id);
  const earlierRows = store.handle.prepare(
    `SELECT lt.task_id, t.title, tr.repo
     FROM roadmap_item_task lt
     JOIN task t ON t.id = lt.task_id
     LEFT JOIN task_ref tr ON tr.backend = 'built-in' AND tr.external_id = t.id
     WHERE lt.item_id = ? AND lt.relation = 'moved-from' AND lt.task_id <> ?
     ORDER BY lt.created_at DESC`,
  ).all(itemNum, taskId) as { task_id: string; title: string; repo: string | null }[];
  const earlierTasks = earlierRows
    .filter(r => canSeeRepo(r.repo == null ? null : String(r.repo)))
    .map(r => ({ taskId: String(r.task_id), title: String(r.title) }));
  return {
    itemId: formatRoadmapItemId(itemNum),
    itemTitle: promoted.title == null ? null : String(promoted.title),
    earlierTasks,
  };
}
