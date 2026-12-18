/**
 * Client-side state patcher for `/live` SSE deltas (Work, Result/Task, and Chat).
 *
 * Patches local `BrowserWorkspace` state directly when a typed delta applies cleanly,
 * avoiding full-page JSON re-reads. Returns `{ patched: false }` whenever a delta
 * requests `resync` or touches structure that requires a fresh server projection.
 */
import type {
  BrowserCrewItem,
  BrowserTaskRow,
  BrowserTasksView,
  BrowserWorkspace,
  BrowserWorkView,
} from "../browser-workspace.js";
import { isLiveDelta, type LiveDelta, type TaskStateDeltaItem } from "../live-delta.js";

type DeltaPatchResult =
  | { patched: true; workspace: BrowserWorkspace; changed: boolean }
  | { patched: false };

/** Event dispatched by `useLiveTask` when a `task:<root>` room delivers a patchable delta. */
export const WORKSPACE_DELTA = "so:workspace-delta";

export type WorkspaceDeltaDetail = {
  room: string;
  delta: LiveDelta;
  at?: string;
};

/** Decode the family root id from a task room name (`task:<encoded>`), or null. */
function taskRoomRoot(room: string | undefined): string | null {
  if (room === undefined || !room.startsWith("task:")) return null;
  try { return decodeURIComponent(room.slice(5)); } catch { return null; }
}

function crewStatusFor(item: TaskStateDeltaItem): Pick<BrowserCrewItem, "state" | "label" | "tone"> {
  switch (item.state) {
    case "cancelled": return { state: "cancelled", label: "Cancelled", tone: "muted" };
    case "done": return { state: "complete", label: "Complete", tone: "done" };
    case "failed": return { state: "stalled", label: "Failed", tone: "problem" };
    case "running": return { state: "working", label: "Building", tone: "live" };
    case "queued": return { state: "working", label: "Queued", tone: "muted" };
  }
}

function patchCrewTasks(crew: BrowserWorkspace["crew"], tasks: readonly TaskStateDeltaItem[]): { crew: BrowserWorkspace["crew"]; changed: boolean } {
  if (crew.length === 0 || tasks.length === 0) return { crew, changed: false };
  const byId = new Map<string, TaskStateDeltaItem>();
  for (const task of tasks) {
    byId.set(task.rootId, task);
    byId.set(task.taskId, task);
  }
  let changed = false;
  const next: BrowserCrewItem[] = [];
  for (const item of crew) {
    const hit = byId.get(item.id);
    if (hit === undefined) { next.push(item); continue; }
    changed = true;
    if (hit.archived === true) continue;
    const status = crewStatusFor(hit);
    const updated: BrowserCrewItem = {
      ...item,
      ...status,
      updatedAt: hit.updatedAt || item.updatedAt,
      ...(hit.state === "cancelled" || hit.state === "done" ? { action: null } : {}),
    };
    if (hit.state === "cancelled") {
      delete updated.detail;
      delete updated.activity;
    } else if (hit.state !== "running") {
      delete updated.activity;
    }
    next.push(updated);
  }
  return changed ? { crew: next, changed: true } : { crew, changed: false };
}

function patchCrewNow(crew: BrowserWorkspace["crew"], delta: Extract<LiveDelta, { kind: "task-now" }>): { crew: BrowserWorkspace["crew"]; changed: boolean } {
  if (crew.length === 0) return { crew, changed: false };
  let changed = false;
  const next = crew.map(item => {
    if (item.id !== delta.rootId && item.id !== delta.taskId) return item;
    changed = true;
    return { ...item, activity: delta.activity, updatedAt: delta.activity.at || item.updatedAt };
  });
  return changed ? { crew: next, changed: true } : { crew, changed: false };
}

function patchRowForState(row: BrowserTaskRow, item: TaskStateDeltaItem): BrowserTaskRow {
  const updated: BrowserTaskRow = { ...row };
  switch (item.state) {
    case "cancelled":
      updated.status = { label: "Cancelled", tone: "muted", token: "cancelled" };
      updated.word = { word: "Cancelled", tone: "" };
      updated.ask = null;
      updated.chip = null;
      updated.group = "rest";
      updated.rank = 4;
      updated.action = null;
      updated.detail = null;
      delete updated.need;
      delete updated.blocked;
      return updated;
    case "done":
      updated.status = { label: "Complete", tone: "done", token: "done" };
      updated.word = { word: "Complete", tone: "done" };
      updated.ask = null;
      updated.chip = null;
      updated.group = "rest";
      updated.rank = 3;
      updated.action = null;
      delete updated.need;
      delete updated.blocked;
      return updated;
    case "failed":
      updated.status = { label: "Failed", tone: "problem", token: "failed" };
      updated.word = { word: "Failed", tone: "failed" };
      updated.ask = "unblock";
      updated.chip = "Failed";
      updated.group = "unblock";
      updated.rank = 0;
      delete updated.blocked;
      return updated;
    case "running":
      updated.status = { label: "Building", tone: "live", token: "running" };
      updated.word = { word: "Building", tone: "live" };
      updated.ask = null;
      updated.chip = null;
      updated.group = "building";
      updated.rank = 1;
      updated.action = null;
      delete updated.need;
      return updated;
    case "queued":
      updated.status = { label: "Queued", tone: "muted", token: "queued" };
      updated.word = { word: "Queued", tone: "" };
      updated.ask = null;
      updated.chip = null;
      updated.group = "rest";
      updated.rank = 2;
      updated.action = null;
      delete updated.need;
      delete updated.blocked;
      return updated;
  }
}

function rowTabKey(row: Pick<BrowserTaskRow, "ask" | "need" | "rank">): "needs-you" | "running" | "queued" | "completed" | null {
  if (row.ask !== null || row.need !== undefined || row.rank === 0) return "needs-you";
  if (row.rank === 1) return "running";
  if (row.rank === 2) return "queued";
  if (row.rank === 3) return "completed";
  return null;
}

function boardKeyForTab(tab: ReturnType<typeof rowTabKey>): "needs" | "queued" | "running" | "finished" | null {
  if (tab === "needs-you") return "needs";
  if (tab === "queued") return "queued";
  if (tab === "running") return "running";
  if (tab === "completed") return "finished";
  return null;
}

function activeStateFilterOf(list: BrowserTasksView): string | null {
  const active = list.states?.find(one => one.active);
  if (active === undefined) return null;
  const label = active.label.toLowerCase();
  return label === "any state" ? null : label;
}

function patchTasksList(
  list: BrowserTasksView,
  tasks: readonly TaskStateDeltaItem[],
): { list: BrowserTasksView; changed: boolean; needsDelta: number; groupDeltas: Map<string, number>; touchedRows: Set<string> } | null {
  const activeTab = list.tabs.find(tab => tab.active)?.key ?? "all";
  const stateFilter = activeStateFilterOf(list);
  const byId = new Map<string, TaskStateDeltaItem>();
  for (const item of tasks) {
    byId.set(item.rootId, item);
    byId.set(item.taskId, item);
  }
  // If a state filter is active and an off-page task just moved INTO that state, fall back to a fresh read so it appears.
  const listedIds = new Set(list.rows.map(row => row.id));
  if (list.board != null) for (const col of list.board) for (const row of col.rows) listedIds.add(row.id);
  for (const item of tasks) {
    const onPage = listedIds.has(item.rootId) || listedIds.has(item.taskId);
    if (item.archived !== true && item.state !== "cancelled" && (item.created === true || item.structural === true)) {
      return null;
    }
    if (!onPage && item.archived !== true && stateFilter !== null && item.state === stateFilter) {
      return null;
    }
    if (!onPage && item.archived !== true && (
      (activeTab === "running" && item.state === "running")
      || (activeTab === "queued" && item.state === "queued")
      || (activeTab === "completed" && item.state === "done")
      || (activeTab === "needs-you" && item.state === "failed")
    )) {
      return null;
    }
  }

  let changed = false;
  let needsDelta = 0;
  const tabDeltas = new Map<string, number>();
  const groupDeltas = new Map<string, number>();
  const touchedRows = new Set<string>();
  const bump = (map: Map<string, number>, key: string | null, delta: number) => {
    if (key === null || delta === 0) return;
    map.set(key, (map.get(key) ?? 0) + delta);
  };

  const nextRows: BrowserTaskRow[] = [];
  for (const row of list.rows) {
    const hit = byId.get(row.id);
    if (hit === undefined) { nextRows.push(row); continue; }
    changed = true;
    touchedRows.add(row.id);
    const oldTab = rowTabKey(row);
    const oldGroup = row.group;
    if (hit.archived === true) {
      bump(tabDeltas, "all", -1);
      bump(tabDeltas, oldTab, -1);
      bump(groupDeltas, oldGroup, -1);
      if (oldTab === "needs-you") needsDelta -= 1;
      continue;
    }
    const patched = patchRowForState(row, hit);
    const newTab = rowTabKey(patched);
    if (oldTab !== newTab) {
      bump(tabDeltas, oldTab, -1);
      bump(tabDeltas, newTab, 1);
      if (oldTab === "needs-you") needsDelta -= 1;
      if (newTab === "needs-you") needsDelta += 1;
    }
    if (oldGroup !== patched.group) {
      bump(groupDeltas, oldGroup, -1);
      bump(groupDeltas, patched.group, 1);
    }
    const keepInState = stateFilter === null || hit.state === stateFilter;
    const keepInTab = activeTab === "all" || (activeTab === "archived" ? false : newTab === activeTab);
    if (keepInState && keepInTab) nextRows.push(patched);
  }

  let nextBoard = list.board;
  if (list.board != null) {
    const moved = new Map<string, { row: BrowserTaskRow; toCol: "needs" | "queued" | "running" | "finished" | null }>();
    const colDeltas = new Map<string, number>();
    let boardChanged = false;
    const stripped = list.board.map(col => {
      const kept: BrowserTaskRow[] = [];
      for (const row of col.rows) {
        const hit = byId.get(row.id);
        if (hit === undefined) { kept.push(row); continue; }
        boardChanged = true;
        if (hit.archived === true) {
          bump(colDeltas, col.key, -1);
          continue;
        }
        const patched = patchRowForState(row, hit);
        const target = boardKeyForTab(rowTabKey(patched));
        if (target === col.key) {
          kept.push(patched);
        } else {
          bump(colDeltas, col.key, -1);
          bump(colDeltas, target, 1);
          if (target !== null) moved.set(row.id, { row: patched, toCol: target });
        }
      }
      return { ...col, rows: kept };
    });
    if (boardChanged) {
      changed = true;
      nextBoard = stripped.map(col => {
        const incoming = [...moved.values()].filter(one => one.toCol === col.key).map(one => one.row);
        return {
          ...col,
          count: Math.max(0, col.count + (colDeltas.get(col.key) ?? 0)),
          rows: incoming.length > 0 ? [...incoming, ...col.rows] : col.rows,
        };
      });
    }
  }

  if (!changed) return { list, changed: false, needsDelta: 0, groupDeltas, touchedRows };

  const nextTabs = list.tabs.map(tab => {
    const d = tab.key === undefined ? 0 : tabDeltas.get(tab.key) ?? 0;
    return d === 0 ? tab : { ...tab, count: Math.max(0, tab.count + d) };
  });
  const nextGroups = list.groups === null
    ? null
    : list.groups
      .map(group => {
        const d = groupDeltas.get(group.key) ?? 0;
        return d === 0 ? group : { ...group, count: Math.max(0, group.count + d) };
      })
      .filter(group => group.count > 0);

  return {
    list: {
      ...list,
      tabs: nextTabs,
      groups: nextGroups,
      needsYou: Math.max(0, list.needsYou + needsDelta),
      rows: nextRows,
      ...(nextBoard === undefined ? {} : { board: nextBoard }),
    },
    changed: true,
    needsDelta,
    groupDeltas,
    touchedRows,
  };
}

function patchWorkView(view: BrowserWorkView, tasks: readonly TaskStateDeltaItem[]): { view: BrowserWorkView; changed: boolean; needsDelta: number } | null {
  const relevant = view.project === null ? tasks : tasks.filter(item => item.repo === view.project);
  if (relevant.length === 0) return { view, changed: false, needsDelta: 0 };
  const listResult = patchTasksList(view.list, relevant);
  if (listResult === null) return null;

  const byId = new Map<string, TaskStateDeltaItem>();
  for (const item of relevant) {
    byId.set(item.rootId, item);
    byId.set(item.taskId, item);
  }
  let needsChanged = false;
  let extraNeedsDelta = 0;
  const nextNeeds = view.needs
    .map(group => {
      let extraRemovedHere = 0;
      const kept = group.rows.filter(row => {
        const hit = byId.get(row.id);
        if (hit === undefined) return true;
        if (hit.archived === true || hit.state === "cancelled" || hit.state === "done" || hit.state === "running" || hit.state === "queued") {
          needsChanged = true;
          if (!listResult.touchedRows.has(row.id)) {
            extraRemovedHere += 1;
            extraNeedsDelta -= 1;
          }
          return false;
        }
        return true;
      });
      const listGroupDelta = listResult.groupDeltas.get(group.key) ?? 0;
      const countDelta = listGroupDelta - extraRemovedHere;
      if (kept.length === group.rows.length && countDelta === 0) return group;
      needsChanged = true;
      return { ...group, count: Math.max(0, group.count + countDelta), rows: kept };
    })
    .filter(group => group.count > 0 || group.rows.length > 0);

  if (!listResult.changed && !needsChanged) return { view, changed: false, needsDelta: 0 };
  const totalNeedsDelta = listResult.needsDelta + extraNeedsDelta;
  return {
    view: {
      ...view,
      list: listResult.list,
      needs: nextNeeds,
      needsCount: Math.max(0, view.needsCount + totalNeedsDelta),
    },
    changed: true,
    needsDelta: totalNeedsDelta,
  };
}

function patchCatchUp(catchUp: BrowserWorkspace["catchUp"], tasks: readonly TaskStateDeltaItem[]): { catchUp: BrowserWorkspace["catchUp"]; changed: boolean } {
  if (catchUp == null || catchUp.brief === null || tasks.length === 0) return { catchUp, changed: false };
  const drop = new Set<string>();
  for (const item of tasks) {
    if (item.archived === true || item.state === "cancelled") {
      drop.add(item.rootId);
      drop.add(item.taskId);
    }
  }
  if (drop.size === 0) return { catchUp, changed: false };
  let changed = false;
  const groups = catchUp.brief.groups
    .map(group => {
      const entries = group.entries.filter(one => {
        if (drop.has(one.rootId)) { changed = true; return false; }
        return true;
      });
      return entries.length === group.entries.length ? group : { ...group, entries };
    })
    .filter(group => group.entries.length > 0);
  if (!changed) return { catchUp, changed: false };
  return { catchUp: { ...catchUp, brief: { ...catchUp.brief, groups } }, changed: true };
}

/**
 * Apply a compact, typed `/live` delta to the current `BrowserWorkspace`.
 * Returns `{ patched: false }` whenever the page should fall back to a full re-read.
 */
export function applyLiveDelta(
  workspace: BrowserWorkspace,
  delta: LiveDelta,
  meta: { room?: string; at?: string } = {},
): DeltaPatchResult {
  if (delta.kind === "resync") return { patched: false };
  if (delta.kind === "noop") return { patched: true, workspace, changed: false };

  if (delta.kind === "task-now") {
    const crewPatch = patchCrewNow(workspace.crew, delta);
    const view = workspace.view;
    if (view?.kind === "task") {
      const openRoot = taskRoomRoot(view.live?.room) ?? view.id;
      if (openRoot === delta.rootId || view.id === delta.taskId || view.id === delta.rootId) {
        const nextLive = view.live != null && meta.at !== undefined ? { ...view.live, at: meta.at } : view.live;
        const nextView = { ...view, activity: delta.activity, ...(nextLive === undefined ? {} : { live: nextLive }) };
        return {
          patched: true,
          workspace: { ...workspace, ...(crewPatch.changed ? { crew: crewPatch.crew } : {}), view: nextView },
          changed: true,
        };
      }
      return { patched: true, workspace: crewPatch.changed ? { ...workspace, crew: crewPatch.crew } : workspace, changed: crewPatch.changed };
    }
    if (view?.kind === "agents") return { patched: false };
    return { patched: true, workspace: crewPatch.changed ? { ...workspace, crew: crewPatch.crew } : workspace, changed: crewPatch.changed };
  }

  if (delta.kind === "chat-message") {
    const chat = workspace.conversation;
    if (chat === null || chat.past != null) return { patched: true, workspace, changed: false };
    if (chat.sessionId === 0 || chat.sessionId !== delta.sessionId) return { patched: false };
    const byId = new Map(chat.messages.map(one => [one.id, one] as const));
    for (const one of delta.messages) byId.set(one.id, one);
    let nextMessages = chat.messages;
    if (delta.messageIds !== undefined) {
      const ordered = [];
      for (const id of delta.messageIds) {
        const found = byId.get(id);
        if (found === undefined) return { patched: false };
        ordered.push(found);
      }
      nextMessages = ordered;
    } else {
      nextMessages = [...byId.values()].sort((a, b) => a.id - b.id);
    }
    const nextConversation = {
      ...chat,
      messages: nextMessages,
      pendingTurnId: delta.pendingTurnId,
      version: delta.version,
      failure: delta.failure,
    };
    return { patched: true, workspace: { ...workspace, conversation: nextConversation }, changed: true };
  }

  // delta.kind === "task-state"
  const crewPatch = patchCrewTasks(workspace.crew, delta.tasks);
  const catchUpPatch = patchCatchUp(workspace.catchUp, delta.tasks);
  const catchUpField = catchUpPatch.changed && catchUpPatch.catchUp !== undefined ? { catchUp: catchUpPatch.catchUp } : {};
  const view = workspace.view;

  if (view == null) {
    // Chat page: only re-read if the docked focus task itself changed.
    if (workspace.focus !== null && delta.tasks.some(t => t.rootId === workspace.focus!.id || t.taskId === workspace.focus!.executionId)) {
      return { patched: false };
    }
    const changed = crewPatch.changed || catchUpPatch.changed;
    return {
      patched: true,
      workspace: changed ? { ...workspace, crew: crewPatch.crew, ...catchUpField } : workspace,
      changed,
    };
  }

  if (view.kind === "task") {
    const openRoot = taskRoomRoot(view.live?.room) ?? view.id;
    if (delta.tasks.some(t => t.rootId === openRoot || t.taskId === view.id || t.rootId === view.id)) {
      return { patched: false };
    }
    const changed = crewPatch.changed || catchUpPatch.changed;
    return {
      patched: true,
      workspace: changed ? { ...workspace, crew: crewPatch.crew, ...catchUpField } : workspace,
      changed,
    };
  }

  if (view.kind === "work") {
    const patchedWork = patchWorkView(view, delta.tasks);
    if (patchedWork === null) return { patched: false };
    const changed = crewPatch.changed || catchUpPatch.changed || patchedWork.changed;
    const nextNeedsYou = workspace.needsYou != null
      && patchedWork.needsDelta !== 0
      && (workspace.needsYou.scope ?? null) === view.project
      ? { ...workspace.needsYou, count: Math.max(0, workspace.needsYou.count + patchedWork.needsDelta) }
      : workspace.needsYou;
    return {
      patched: true,
      workspace: changed
        ? { ...workspace, crew: crewPatch.crew, ...catchUpField, view: patchedWork.view, ...(nextNeedsYou === undefined ? {} : { needsYou: nextNeedsYou }) }
        : workspace,
      changed,
    };
  }

  if (view.kind === "tasks") {
    const scopedProject = view.projects?.find(one => one.active)?.key || null;
    const relevant = scopedProject === null ? delta.tasks : delta.tasks.filter(item => item.repo === scopedProject);
    if (relevant.length === 0) {
      const changed = crewPatch.changed || catchUpPatch.changed;
      return {
        patched: true,
        workspace: changed ? { ...workspace, crew: crewPatch.crew, ...catchUpField } : workspace,
        changed,
      };
    }
    const patchedList = patchTasksList(view, relevant);
    if (patchedList === null) return { patched: false };
    const changed = crewPatch.changed || catchUpPatch.changed || patchedList.changed;
    return {
      patched: true,
      workspace: changed ? { ...workspace, crew: crewPatch.crew, ...catchUpField, view: patchedList.list } : workspace,
      changed,
    };
  }

  return { patched: false };
}

/** Room name for a conversation's `chat` live room, matching `roomName("chat", ...)` exactly. */
export function chatRoomFor(chat: BrowserWorkspace["conversation"]): string | null {
  if (chat === null || chat.past != null) return null;
  const query = new URLSearchParams();
  if (chat.taskId) query.set("task", chat.taskId);
  else if (chat.project) query.set("project", chat.project);
  const tail = query.toString();
  return tail === "" ? "chat" : `chat?${tail}`;
}

type LiveDeltaApplyHost = {
  current: () => BrowserWorkspace;
  hasPendingDraft: () => boolean;
  commit: (next: BrowserWorkspace) => void;
  refresh: (force: boolean) => void;
};

/**
 * Coordinates workspace, task and chat room deltas for `useWorkspace`.
 * Keeps `workspace.js` minimal (shared via `chunk-core`) and deduplicates the
 * chat-turn completion read when a `chat-message` delta already settled the reply.
 */
export function createLiveDeltaController(host: LiveDeltaApplyHost) {
  let lastChatDoneAt = 0;
  let waitingFor: "idle" | "any" | "done" = "idle";
  let replyTimer: ReturnType<typeof setTimeout> | null = null;

  const clearReplyTimer = () => {
    if (replyTimer !== null) clearTimeout(replyTimer);
    replyTimer = null;
    waitingFor = "idle";
  };

  const apply = (delta: LiveDelta, room: string | undefined, at: string | undefined, force: boolean) => {
    const result = applyLiveDelta(host.current(), delta, {
      ...(room === undefined ? {} : { room }),
      ...(at === undefined ? {} : { at }),
    });
    if (!result.patched) {
      clearReplyTimer();
      host.refresh(force);
      return;
    }
    if (result.changed) host.commit(result.workspace);
    if (delta.kind === "chat-message") {
      if (delta.pendingTurnId === null) lastChatDoneAt = Date.now();
      if (waitingFor === "any" || (waitingFor === "done" && delta.pendingTurnId === null)) {
        clearReplyTimer();
      }
      if (host.hasPendingDraft()) host.refresh(false);
    }
  };

  return {
    onWorkspaceEvent(event: string, data: Record<string, unknown>) {
      if (event === "lost") { clearReplyTimer(); host.refresh(true); return; }
      if (event === "reload") { clearReplyTimer(); host.refresh(false); return; }
      if (event !== "change") return;
      if (data["anchor"] === true) return;
      if (isLiveDelta(data["delta"])) {
        apply(data["delta"], "workspace", typeof data["at"] === "string" ? data["at"] : undefined, false);
        return;
      }
      host.refresh(false);
    },
    onChatEvent(event: string, data: Record<string, unknown>) {
      if (event !== "change" || data["anchor"] === true) return;
      if (isLiveDelta(data["delta"])) {
        apply(data["delta"], typeof data["room"] === "string" ? data["room"] : "chat", typeof data["at"] === "string" ? data["at"] : undefined, false);
      }
    },
    onTaskDelta(detail: WorkspaceDeltaDetail) {
      apply(detail.delta, detail.room, detail.at, true);
    },
    onReplyDone() {
      if (host.hasPendingDraft()) { clearReplyTimer(); host.refresh(true); return; }
      const now = Date.now();
      if (now - lastChatDoneAt < 1_500) return;
      clearReplyTimer();
      waitingFor = host.current().conversation?.pendingTurnId != null ? "done" : "any";
      replyTimer = setTimeout(() => {
        replyTimer = null;
        waitingFor = "idle";
        host.refresh(true);
      }, 150);
    },
    reset() {
      clearReplyTimer();
      lastChatDoneAt = 0;
    },
  };
}
