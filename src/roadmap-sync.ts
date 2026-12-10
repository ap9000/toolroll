/**
 * Opt-in Roadmap status sync reconciler (plan §4 & §7 Slice 1B).
 *
 * - Runs ONLY on boards with `config_json.statusSync === true` (opt-in, off by default).
 * - Evaluates linked `promoted` / `related` tasks (never `follow-up` back-links) through canonical
 *   `completionStands` and `taskWorkSummaryOf` (`src/work-summary.ts`), following each task family's
 *   current revision so a `Send back` revision immediately detects reopened work.
 * - Moves items whose synced tasks all stand completed to `Done` (recording `completed_at`), and
 *   reopens `Done` (or previously synced) items to `In progress` when a revision or active task opens.
 * - Respects `sync_override_at` (set when a person manually moves an item across columns): pauses sync
 *   until a newer task transition occurs after `sync_override_at`.
 * - Appends `roadmap_event` (`kind = 'synced'`) carrying plain column names (`fromColumnName`, `toColumnName`).
 * - Processes bounded batches and yields via `setImmediate` so the worker never freezes.
 */
import { COMPLETION_ACTION } from "./result-completion.js";
import { parseBoardConfig } from "./roadmap-reads.js";
import { formatRoadmapItemId, type RoadmapColumnRole, type RoadmapColumnSummary } from "./roadmap-types.js";
import type { Store } from "./store.js";
import { completionStands, taskWorkSummaryOf } from "./work-summary.js";

const DEFAULT_MAX_BATCH = 50;

export type RoadmapSyncOptions = {
  now: Date;
  repos?: readonly string[];
  maxBatch?: number;
  shouldStop?: () => boolean;
};

export type RoadmapSyncResult = {
  checked: number;
  moved: number;
  paused: number;
};

function yieldTurn(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

type LinkedEval = {
  isComplete: boolean;
  isCancelled: boolean;
  isRunning: boolean;
  latestTransitionAt: string;
};

function evaluateLinkedTask(store: Store, taskId: string, linkCreatedAt: string, now: Date): LinkedEval | null {
  const family = store.taskFamilyOf(taskId, null, true);
  const currentId = family !== null && family.problem === null ? family.current.id : taskId;
  const currentTask = store.getTask(currentId);
  if (currentTask === null) return null;

  const isComplete = completionStands(store, currentId, now);
  const summary = taskWorkSummaryOf(store, currentId, now, { principal: "operator", repos: null });
  const isCancelled = currentTask.state === "cancelled" || summary?.status.token === "cancelled";
  const isRunning = currentTask.state === "running" || (summary?.status.views.includes("running") ?? false);

  // Latest transition timestamp across this task family (creation, updates, runs, completion ledger, or link creation).
  const timestamps: string[] = [linkCreatedAt, currentTask.createdAt, currentTask.updatedAt];
  const currentRef = store.lookupRef(currentId);
  if (currentRef !== null) {
    const runRow = store.handle.prepare(
      "SELECT MAX(COALESCE(finished_at, started_at)) AS ts FROM run WHERE task_ref = ?",
    ).get(currentRef.id) as { ts?: string | null } | undefined;
    if (typeof runRow?.ts === "string" && runRow.ts !== "") timestamps.push(runRow.ts);
  }
  const rootId = family !== null && family.problem === null ? family.root.id : taskId;
  const doneRow = store.handle.prepare(
    "SELECT MAX(at) AS ts FROM action_ledger WHERE task_id = ? AND action = ? AND source = 'work'",
  ).get(rootId, COMPLETION_ACTION) as { ts?: string | null } | undefined;
  if (typeof doneRow?.ts === "string" && doneRow.ts !== "") timestamps.push(doneRow.ts);

  timestamps.sort();
  const latestTransitionAt = timestamps[timestamps.length - 1] ?? linkCreatedAt;
  return { isComplete, isCancelled, isRunning, latestTransitionAt };
}

function loadSyncBoards(store: Store): Map<string, { columns: RoadmapColumnSummary[]; doneCol: RoadmapColumnSummary | null; inProgressCol: RoadmapColumnSummary | null }> {
  const result = new Map<string, { columns: RoadmapColumnSummary[]; doneCol: RoadmapColumnSummary | null; inProgressCol: RoadmapColumnSummary | null }>();
  const boards = store.handle.prepare("SELECT id, config_json FROM roadmap_board").all() as { id: string; config_json: string }[];
  for (const b of boards) {
    const colRows = store.handle.prepare(
      "SELECT id, name, role, wip_limit, position FROM roadmap_column WHERE board_id = ? AND archived_at IS NULL ORDER BY position ASC, id ASC",
    ).all(b.id) as Record<string, unknown>[];
    const columns: RoadmapColumnSummary[] = colRows.map(c => ({
      id: String(c["id"]),
      name: String(c["name"]),
      role: String(c["role"]) as RoadmapColumnRole,
      wipLimit: c["wip_limit"] == null ? null : Number(c["wip_limit"]),
      position: Number(c["position"]),
    }));
    const cfg = parseBoardConfig(b.config_json, columns);
    if (!cfg.statusSync) continue;
    const doneCol = columns.find(c => c.role === "done") ?? null;
    const inProgressCol = columns.find(c => c.role === "in_progress") ?? null;
    result.set(b.id, { columns, doneCol, inProgressCol });
  }
  return result;
}

/**
 * Synchronously reconcile one Roadmap item if its board has `statusSync === true`.
 * Used both by `reconcileRoadmapSync` and by direct link/unlink hooks.
 */
export function reconcileRoadmapItemSyncSync(
  store: Store,
  itemIdNum: number,
  now: Date,
  cachedBoards?: Map<string, { columns: RoadmapColumnSummary[]; doneCol: RoadmapColumnSummary | null; inProgressCol: RoadmapColumnSummary | null }>,
): { moved: boolean; paused: boolean; toColumnName?: string } {
  const row = store.handle.prepare(
    `SELECT id, version, board_id, column_id, repo, actor_person, last_synced_state, sync_override_at, archived_at
     FROM roadmap_item WHERE id = ?`,
  ).get(itemIdNum) as Record<string, unknown> | undefined;
  if (row === undefined || row["archived_at"] != null) return { moved: false, paused: false };

  const boardId = String(row["board_id"]);
  const boards = cachedBoards ?? loadSyncBoards(store);
  const boardInfo = boards.get(boardId);
  if (boardInfo === undefined) return { moved: false, paused: false };

  const links = store.handle.prepare(
    "SELECT task_id, created_at FROM roadmap_item_task WHERE item_id = ? AND relation IN ('promoted', 'related')",
  ).all(itemIdNum) as { task_id: string; created_at: string }[];
  if (links.length === 0) return { moved: false, paused: false };

  const evaluated: LinkedEval[] = [];
  for (const link of links) {
    const ev = evaluateLinkedTask(store, String(link.task_id), String(link.created_at), now);
    if (ev !== null) evaluated.push(ev);
  }
  const active = evaluated.filter(e => !e.isCancelled);
  if (active.length === 0) return { moved: false, paused: false };

  const latestTransitionAt = active.map(a => a.latestTransitionAt).sort().at(-1) ?? "";
  const allComplete = active.every(a => a.isComplete);
  const anyRunning = active.some(a => a.isRunning);
  const desired: "done" | "in_progress" = allComplete ? "done" : "in_progress";
  const targetCol = desired === "done" ? boardInfo.doneCol : boardInfo.inProgressCol;
  if (targetCol === null) return { moved: false, paused: false };

  const fromColumnId = String(row["column_id"]);
  const fromCol = boardInfo.columns.find(c => c.id === fromColumnId) ?? null;
  const lastSynced = row["last_synced_state"] == null ? null : String(row["last_synced_state"]);
  const syncOverrideAt = row["sync_override_at"] == null ? null : String(row["sync_override_at"]);

  // Respect manual column override until a newer task transition occurs after `sync_override_at`.
  if (syncOverrideAt !== null && latestTransitionAt <= syncOverrideAt) {
    return { moved: false, paused: true };
  }

  // Already in target column: keep `last_synced_state` fresh and exit cleanly.
  if (fromColumnId === targetCol.id) {
    if (lastSynced !== desired) {
      store.handle.prepare("UPDATE roadmap_item SET last_synced_state = ? WHERE id = ?").run(desired, itemIdNum);
    }
    return { moved: false, paused: false };
  }

  // Move to `In progress` only when reopening from `Done`, resuming after a previously synced state on a newer
  // transition, or when a linked task is actively running (don't yank brand-new unapproved items out of Next up/Inbox).
  if (desired === "in_progress") {
    const reopening = fromCol?.role === "done" || lastSynced === "done";
    if (!reopening && !anyRunning) {
      return { moved: false, paused: false };
    }
  }

  const iso = now.toISOString();
  const repo = row["repo"] == null ? null : String(row["repo"]);
  const actorPerson = String(row["actor_person"] ?? "system");
  const fromColumnName = fromCol?.name ?? fromColumnId;
  const toColumnName = targetCol.name;

  store.transact(() => {
    const maxRow = store.handle.prepare(
      "SELECT MAX(position) AS m FROM roadmap_item WHERE board_id = ? AND column_id = ? AND archived_at IS NULL",
    ).get(boardId, targetCol.id) as { m?: number | null } | undefined;
    const nextPos = typeof maxRow?.m === "number" ? maxRow.m + 1000 : 1000;
    const completedAt = desired === "done" ? iso : null;

    store.handle.prepare(
      `UPDATE roadmap_item
       SET version = version + 1,
           column_id = ?,
           position = ?,
           last_synced_state = ?,
           completed_at = ?,
           sync_override_at = NULL,
           updated_at = ?
       WHERE id = ?`,
    ).run(targetCol.id, nextPos, desired, completedAt, iso, itemIdNum);

    store.handle.prepare(
      `INSERT INTO roadmap_event (board_id, item_id, repo, kind, actor_person, actor_agent, detail_json, created_at)
       VALUES (?, ?, ?, 'synced', ?, 'status-sync', ?, ?)`,
    ).run(
      boardId,
      itemIdNum,
      repo,
      actorPerson,
      JSON.stringify({ fromColumnId, fromColumnName, toColumnId: targetCol.id, toColumnName, desiredState: desired }),
      iso,
    );

    store.recordAction({
      at: iso,
      actor: `status-sync via ${actorPerson}`,
      repo,
      taskId: null,
      runId: null,
      action: `roadmap synced to ${toColumnName}`,
      outcome: "ok",
      source: "work",
      detail: formatRoadmapItemId(itemIdNum),
    });
  });
  store.bumpWake();
  return { moved: true, paused: false, toColumnName };
}

/**
 * Reconcile opt-in `statusSync` boards in bounded batches, yielding cleanly between chunks so the worker stays responsive.
 */
export async function reconcileRoadmapSync(
  store: Store,
  options: RoadmapSyncOptions,
): Promise<RoadmapSyncResult> {
  const result: RoadmapSyncResult = { checked: 0, moved: 0, paused: 0 };
  if (options.shouldStop?.()) return result;

  const syncBoards = loadSyncBoards(store);
  if (syncBoards.size === 0) return result;

  const boardIds = [...syncBoards.keys()];
  const bPlaceholders = boardIds.map(() => "?").join(", ");
  const maxBatch = Math.max(1, Math.min(options.maxBatch ?? DEFAULT_MAX_BATCH, 200));

  const params: (string | number)[] = [...boardIds];
  let repoClause = "";
  if (options.repos !== undefined && options.repos.length > 0) {
    const rPlaceholders = options.repos.map(() => "?").join(", ");
    repoClause = `AND (i.repo IS NULL OR i.repo IN (${rPlaceholders}))`;
    params.push(...options.repos);
  }
  params.push(maxBatch);

  const candidates = store.handle.prepare(
    `SELECT DISTINCT i.id
     FROM roadmap_item i
     JOIN roadmap_item_task lt ON lt.item_id = i.id AND lt.relation IN ('promoted', 'related')
     WHERE i.archived_at IS NULL
       AND i.board_id IN (${bPlaceholders})
       ${repoClause}
     ORDER BY i.updated_at DESC
     LIMIT ?`,
  ).all(...params) as { id: number }[];

  for (let idx = 0; idx < candidates.length; idx += 1) {
    if (options.shouldStop?.()) break;
    result.checked += 1;
    const outcome = reconcileRoadmapItemSyncSync(store, Number(candidates[idx]!.id), options.now, syncBoards);
    if (outcome.moved) result.moved += 1;
    if (outcome.paused) result.paused += 1;
    if ((idx + 1) % 10 === 0) await yieldTurn();
  }

  return result;
}
