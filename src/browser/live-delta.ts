/**
 * Client-side state patcher and read-serialized delta controller for `/live` SSE rooms
 * (`workspace`, `task:<root>`, and `chat`).
 *
 * Correctness and access come before speed:
 * - Never derives Complete/Ready/Failed/Queued/Building/Cancelled status, counts,
 *   ordering, groups, or crew/catchUp membership in the browser (H6).
 * - Only applies 100% server-projected payloads (`task-now` RunActivity for the
 *   matching live run, `chat-message` projected messages in exact `messageIds` order,
 *   `noop`, or provably unaffected off-scope/off-crew terminal changes).
 * - Compares opening stream anchors against `workspace.liveRevision` and
 *   `conversation.version`/`sessionId` so writes between SSR and stream open never vanish (H2).
 * - Reads and updates ONE synchronously maintained authoritative snapshot (H3), and
 *   buffers deltas while an HTTP read is in flight, replaying only those strictly newer
 *   than the returned snapshot's revision (H4).
 */
import type {
  BrowserTaskView,
  BrowserWorkspace,
} from "../browser-workspace.js";
import { isLiveDelta, readLiveCursor, type LiveDelta } from "../live-delta.js";

export type DeltaPatchResult =
  | { patched: true; workspace: BrowserWorkspace; changed: boolean }
  | { patched: false };

/** Event dispatched by `useLiveTask` when a `task:<root>` room delivers a patchable delta. */
export const WORKSPACE_DELTA = "so:workspace-delta";

export type WorkspaceDeltaDetail = {
  room: string;
  delta: LiveDelta;
  at?: string;
  revision?: string;
};

/** Parse a `v1:<n>` server workspace revision counter, or null when absent/malformed. */
export function parseLiveRevision(revision: string | null | undefined): number | null {
  if (typeof revision !== "string") return null;
  const match = /^v1:(\d+)$/.exec(revision);
  if (match === null) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function revisionOfMeta(meta: { room?: string | undefined; at?: string | undefined; revision?: string | undefined }): string | null {
  if (parseLiveRevision(meta.revision) !== null) return meta.revision!;
  if (meta.room === "workspace" && parseLiveRevision(meta.at) !== null) return meta.at!;
  return null;
}

function withLiveRevision(workspace: BrowserWorkspace, revision: string | null): BrowserWorkspace {
  if (revision === null || workspace.liveRevision === revision) return workspace;
  const nextNum = parseLiveRevision(revision);
  const curNum = parseLiveRevision(workspace.liveRevision);
  if (nextNum === null || (curNum !== null && nextNum < curNum)) return workspace;
  return { ...workspace, liveRevision: revision };
}

/** Decode the family root id from a task room name (`task:<encoded>`), or null. */
function taskRoomRoot(room: string | undefined): string | null {
  if (room === undefined || !room.startsWith("task:")) return null;
  try { return decodeURIComponent(room.slice(5)); } catch { return null; }
}

/** Live run id currently displayed by a `BrowserTaskView`, or null when no live build is shown. */
function liveRunIdOf(view: BrowserTaskView): number | null {
  return view.work?.live === true ? view.work.run : view.stop?.run ?? view.pause?.run ?? null;
}

/**
 * Apply a compact, server-projected `/live` delta to the current `BrowserWorkspace`.
 * Returns `{ patched: false }` whenever the page should fall back to a full authorized re-read.
 */
export function applyLiveDelta(
  workspace: BrowserWorkspace,
  delta: LiveDelta,
  meta: { room?: string | undefined; at?: string | undefined; revision?: string | undefined } = {},
): DeltaPatchResult {
  const rev = revisionOfMeta(meta);
  const ok = (next: BrowserWorkspace, changed: boolean): DeltaPatchResult => ({ patched: true, workspace: withLiveRevision(next, rev), changed });
  const fail: DeltaPatchResult = { patched: false };
  if (delta.kind === "resync") return fail;
  if (delta.kind === "noop") return ok(workspace, false);

  if (delta.kind === "task-now") {
    const view = workspace.view;
    if (view?.kind === "agents") return fail;
    if (meta.room === "workspace") {
      // `workspace` task-now uses `localLive = false` and carries a workspace revision: patch only `crew` and `home.agents`,
      // NEVER overwrite a task view's `activity` or `live.at` fingerprint (M2).
      let crewChanged = false;
      const crew = workspace.crew.map(item => {
        if (item.id !== delta.rootId) return item;
        crewChanged = true;
        return item.state === "working" ? { ...item, activity: delta.activity } : null;
      });
      if (crew.some(item => item === null)) return fail;
      let homeChanged = false;
      let matchedOtherRun = false;
      const home = workspace.home == null ? workspace.home : {
        ...workspace.home,
        agents: workspace.home.agents.map(agent => {
          if (agent.runId === delta.runId && agent.taskId === delta.rootId) {
            homeChanged = true;
            return { ...agent, activity: delta.activity };
          }
          if (agent.taskId === delta.rootId) matchedOtherRun = true;
          return agent;
        }),
      };
      if (!homeChanged && matchedOtherRun) return fail;
      const changed = crewChanged || homeChanged;
      const next = changed
        ? { ...workspace, ...(crewChanged ? { crew: crew as BrowserWorkspace["crew"] } : {}), ...(homeChanged && home !== undefined ? { home } : {}) }
        : workspace;
      return ok(next, changed);
    }
    // `task:<root>` room: require exact room match, current non-historical version, matching live `runId`, and non-null activity (M2).
    if (view?.kind !== "task" || view.live == null || meta.room !== view.live.room) return fail;
    if (view.historical != null || view.version != null || taskRoomRoot(view.live.room) !== delta.rootId) return fail;
    if (liveRunIdOf(view) !== delta.runId || (view.result != null && !view.result.current) || view.activity === null) return fail;
    const nextLive = meta.at !== undefined ? { ...view.live, at: meta.at } : view.live;
    const nextView: BrowserTaskView = { ...view, activity: delta.activity, live: nextLive };
    return ok({ ...workspace, view: nextView }, true);
  }

  if (delta.kind === "chat-message") {
    const chat = workspace.conversation;
    if (chat === null || chat.past != null) return ok(workspace, false);
    if (chat.sessionId <= 0 || chat.sessionId !== delta.sessionId || delta.messageIds === undefined) return fail;
    const byId = new Map(chat.messages.map(one => [one.id, one] as const));
    for (const one of delta.messages) byId.set(one.id, one);
    const ordered = [];
    for (const id of delta.messageIds) {
      const found = byId.get(id);
      if (found === undefined) return fail;
      ordered.push(found);
    }
    const nextConversation = {
      ...chat,
      messages: ordered,
      pendingTurnId: delta.pendingTurnId,
      version: delta.version,
      failure: delta.failure,
      ...(delta.readMark === undefined ? {} : { readMark: delta.readMark }),
      ...(delta.older === undefined || chat.threadKey === undefined ? {} : { older: delta.older }),
      ...(delta.extras === undefined || chat.threadKey === undefined ? {} : { extras: delta.extras }),
    };
    return ok({ ...workspace, conversation: nextConversation }, true);
  }

  if (delta.kind === "chat-read") {
    // Stored, never drawn on its own: the tab that read keeps its own mark (lead-chat.tsx), and redrawing the
    // conversation for a receipt moved a reader who had scrolled up (the app journey's phone chat check, under load).
    // The stored page still equals a fresh read; the next drawn change carries the mark.
    const chat = workspace.conversation;
    if (chat === null || chat.past != null) return ok(workspace, false);
    if (chat.threadKey !== `lead:${delta.threadId}`) return fail;
    const same = chat.readMark?.key === delta.readMark?.key && chat.readMark?.at === delta.readMark?.at;
    return ok(same ? workspace : { ...workspace, conversation: { ...chat, readMark: delta.readMark } }, false);
  }

  // delta.kind === "task-state": NEVER derive Complete/Ready/Failed/Queued/Building/Cancelled,
  // counts, ordering, groups, crew, or catchUp in the browser (H6).
  // Only treat as a 0-read no-op when every changed task is provably outside this page's view,
  // focus, crew, catchUp, needsYou, and home counts (N6: truncated Crew can reorder on any cancel).
  const ids = new Set<string>();
  for (const item of delta.tasks) {
    ids.add(item.rootId);
    ids.add(item.taskId);
  }
  if (workspace.crew.some(item => ids.has(item.id))) return fail;
  if (workspace.catchUp?.brief?.groups.some(group => group.entries.some(entry => ids.has(entry.rootId)))) return fail;
  if (workspace.focus !== null && (ids.has(workspace.focus.id) || ids.has(workspace.focus.executionId))) return fail;
  const view = workspace.view;

  if (view?.kind === "work" || view?.kind === "tasks") {
    const scopedProject = view.kind === "work" ? view.project : view.projects?.find(one => one.active)?.key || null;
    const needsOk = workspace.needsYou == null || (scopedProject !== null && workspace.needsYou.scope === scopedProject);
    if (scopedProject !== null && needsOk && delta.tasks.every(item => item.repo !== null && item.repo !== scopedProject)) {
      return ok(workspace, false);
    }
    return fail;
  }

  // Non-project-scoped pages carry unscoped `crew`: only an already-archived task outside crew/catchUp/focus/needsYou
  // is provably unable to enter or reorder Crew (N6).
  if (workspace.crewTruncated || delta.tasks.some(item => item.repo === null || item.archived !== true)) return fail;
  if (workspace.needsYou != null && (workspace.needsYou.scope === null || delta.tasks.some(item => item.repo === workspace.needsYou!.scope))) {
    return fail;
  }
  if (view == null) return workspace.home != null ? fail : ok(workspace, false);
  if (view.kind === "task") {
    const openRoot = taskRoomRoot(view.live?.room) ?? view.id;
    return ids.has(openRoot) || ids.has(view.id) ? fail : ok(workspace, false);
  }
  return fail;
}

/** Enforce strict monotonic cursor sequencing on `/live` `change` and `turn` frames (M3). */
export function sequenceLiveEvent(
  cursors: Map<string, number>,
  event: string,
  room: string | null,
  data: Record<string, unknown>,
): Record<string, unknown> {
  if (event === "reload") { cursors.clear(); return data; }
  if (room === null) return data;
  if (event === "gone") { cursors.delete(room); return data; }
  const resync = (cursorGap: boolean) => ({ ...data, delta: { kind: "resync" }, ...(cursorGap ? { cursorGap: true } : {}) });
  if (event === "turn" && data["cursor"] !== undefined) {
    const cursor = readLiveCursor(data);
    if (cursor === null) { cursors.delete(room); return { ...data, anchor: true, cursorGap: true }; }
    const prev = cursors.get(room);
    cursors.set(room, cursor);
    return prev === undefined || prev === cursor ? { ...data, anchor: true } : { ...data, anchor: true, cursorGap: true };
  }
  if (event === "change") {
    const hasDelta = data["delta"] !== undefined;
    if (hasDelta || data["cursor"] !== undefined) {
      const cursor = readLiveCursor(data);
      if (cursor === null) { cursors.delete(room); return resync(true); }
      const prev = cursors.get(room);
      cursors.set(room, cursor);
      if (!hasDelta) return prev === undefined || prev === cursor ? { ...data, anchor: true } : resync(true);
      if (!isLiveDelta(data["delta"])) return resync(false);
      if (prev === undefined || cursor !== prev + 1) return resync(true);
    }
  }
  return data;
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

export type LiveDeltaApplyHost = {
  /** Synchronously reads the single authoritative workspace ref (`state.current.workspace`). */
  current: () => BrowserWorkspace;
  hasPendingDraft: () => boolean;
  /** Synchronously updates the authoritative workspace ref; schedules a React re-render when `render` is true. */
  commit: (next: BrowserWorkspace, render: boolean) => void;
  refresh: (force: boolean) => void;
};

export type ReadSettledInput =
  | { kind: "changed"; workspace: BrowserWorkspace }
  | { kind: "unchanged"; revision?: string | null }
  | null;

type BufferedDelta = {
  room: string | undefined;
  delta: LiveDelta;
  at: string | undefined;
  revision: string | undefined;
  force: boolean;
};

const MAX_BUFFERED_DELTAS = 64;

/**
 * Coordinates workspace, task and chat room deltas for `useWorkspace`:
 * - Enforces opening SSR-to-stream revision/version anchor continuity (H2).
 * - Applies consecutive frames against one synchronously updated snapshot (H3).
 * - Buffers deltas while an HTTP recovery/refresh read is in flight and replays only
 *   those strictly newer than the returned snapshot's revision (H4).
 */
export function createLiveDeltaController(host: LiveDeltaApplyHost) {
  let inFlightRead = false;
  let buffered: BufferedDelta[] = [];
  let resyncWhileReading = false;
  let lastChatDoneAt = 0;
  let waitingFor: "idle" | "any" | "done" = "idle";
  let replyTimer: ReturnType<typeof setTimeout> | null = null;
  // N3: monotonic highest observed workspace revision across in-place navigations.
  let maxObservedRev = parseLiveRevision(host.current().liveRevision);
  let staleAdoption = false;

  const noteRevision = (revision: string | null | undefined) => {
    const num = parseLiveRevision(revision);
    if (num !== null && (maxObservedRev === null || num > maxObservedRev)) maxObservedRev = num;
  };

  const clearReplyTimer = () => {
    if (replyTimer !== null) clearTimeout(replyTimer);
    replyTimer = null;
    waitingFor = "idle";
  };
  const clearState = () => {
    clearReplyTimer();
    inFlightRead = false;
    buffered = [];
    resyncWhileReading = false;
    staleAdoption = false;
    lastChatDoneAt = 0;
  };

  const triggerRefresh = (force: boolean) => {
    clearReplyTimer();
    if (inFlightRead) {
      resyncWhileReading = true;
      buffered = [];
      return;
    }
    host.refresh(force);
  };

  const applyImmediate = (
    delta: LiveDelta,
    room: string | undefined,
    at: string | undefined,
    revision: string | undefined,
    force: boolean,
  ) => {
    const before = host.current();
    const result = applyLiveDelta(before, delta, { room, at, revision });
    if (!result.patched) {
      clearReplyTimer();
      host.refresh(force);
      return;
    }
    if (result.workspace !== before) {
      host.commit(result.workspace, result.changed);
    }
    if (delta.kind === "chat-message") {
      if (delta.pendingTurnId === null) lastChatDoneAt = Date.now();
      if (waitingFor === "any" || (waitingFor === "done" && delta.pendingTurnId === null)) {
        clearReplyTimer();
      }
      if (host.hasPendingDraft()) host.refresh(false);
    }
  };

  const strField = (data: Record<string, unknown>, key: string): string | undefined =>
    typeof data[key] === "string" ? data[key] as string : undefined;

  const receiveDelta = (
    delta: LiveDelta,
    room: string | undefined,
    at: string | undefined,
    revision: string | undefined,
    force: boolean,
  ) => {
    noteRevision(revisionOfMeta({ room, at, revision }));
    if (staleAdoption) return;
    if (inFlightRead) {
      if (delta.kind === "resync" || buffered.length >= MAX_BUFFERED_DELTAS) {
        resyncWhileReading = true;
        buffered = [];
      } else {
        buffered.push({ room, delta, at, revision, force });
      }
      return;
    }
    applyImmediate(delta, room, at, revision, force);
  };

  const replayOnto = (base: BrowserWorkspace): { workspace: BrowserWorkspace; replayed: boolean; needsRefresh: boolean } => {
    const pending = buffered;
    buffered = [];
    let needsRefresh = resyncWhileReading;
    resyncWhileReading = false;
    let ws = base;
    let replayed = false;
    let chatSettled = false;
    // N2: compare every buffered delta against the immutable HTTP snapshot revision, not the progressively patched `ws`.
    const snapshotRev = parseLiveRevision(base.liveRevision);
    const roomRev = new Map<string, number>();

    if (!needsRefresh) {
      for (const entry of pending) {
        if (entry.room?.startsWith("task:") && ws.view?.kind === "task" && entry.at !== undefined && ws.view.live?.at === entry.at) continue;
        if (entry.delta.kind === "chat-message" && ws.conversation?.version === entry.delta.version) continue;
        const deltaRev = parseLiveRevision(revisionOfMeta(entry));
        if (snapshotRev === null || deltaRev === null) { needsRefresh = true; break; }
        if (deltaRev <= snapshotRev) continue;
        const roomKey = entry.room ?? "";
        const prevRoomRev = roomRev.get(roomKey);
        if (prevRoomRev !== undefined && deltaRev < prevRoomRev) { needsRefresh = true; break; }
        roomRev.set(roomKey, deltaRev);
        const applied = applyLiveDelta(ws, entry.delta, entry);
        if (!applied.patched) { needsRefresh = true; break; }
        ws = applied.workspace;
        if (applied.changed) replayed = true;
        if (entry.delta.kind === "chat-message") {
          if (entry.delta.pendingTurnId === null) { lastChatDoneAt = Date.now(); chatSettled = true; }
          if (host.hasPendingDraft()) needsRefresh = true;
        }
      }
    }

    if (chatSettled && (waitingFor === "any" || waitingFor === "done")) clearReplyTimer();
    noteRevision(ws.liveRevision);
    return { workspace: ws, replayed, needsRefresh };
  };

  return {
    onReadStart() {
      staleAdoption = false;
      inFlightRead = true;
      buffered = [];
      resyncWhileReading = false;
    },
    onReadSettled(input: ReadSettledInput): BrowserWorkspace | undefined {
      inFlightRead = false;
      if (input === null) { buffered = []; resyncWhileReading = false; return undefined; }
      if (input.kind === "unchanged") {
        noteRevision(input.revision);
        const settled = replayOnto(withLiveRevision(host.current(), input.revision ?? null));
        if (settled.workspace !== host.current()) host.commit(settled.workspace, settled.replayed);
        if (settled.needsRefresh) host.refresh(true);
        return undefined;
      }
      noteRevision(input.workspace.liveRevision);
      const settled = replayOnto(input.workspace);
      if (settled.needsRefresh) host.refresh(true);
      return settled.workspace;
    },
    onAdopt(prev: BrowserWorkspace, next: BrowserWorkspace, ahead: boolean): boolean {
      clearState();
      noteRevision(prev.liveRevision);
      const prevMax = maxObservedRev;
      const nextRev = parseLiveRevision(next.liveRevision);
      noteRevision(next.liveRevision);
      staleAdoption = !ahead && prevMax !== null && (nextRev === null || nextRev < prevMax);
      return staleAdoption;
    },
    onWorkspaceEvent(event: string, data: Record<string, unknown>) {
      if (event === "lost" || event === "reload") { triggerRefresh(event === "lost"); return; }
      if (event !== "change") return;
      const at = strField(data, "at");
      const revision = revisionOfMeta({ room: "workspace", at, revision: strField(data, "revision") }) ?? undefined;
      noteRevision(revision);
      if (data["anchor"] === true) {
        const currentRev = host.current().liveRevision;
        if (revision === undefined || parseLiveRevision(currentRev) === null || currentRev !== revision) triggerRefresh(false);
        return;
      }
      if (isLiveDelta(data["delta"])) { receiveDelta(data["delta"], "workspace", at, revision, false); return; }
      triggerRefresh(false);
    },
    onChatEvent(event: string, data: Record<string, unknown>) {
      if (event === "turn") {
        if (data["cursorGap"] === true) { triggerRefresh(true); return; }
        if (data["anchor"] === true) {
          const chat = host.current().conversation;
          if (chat === null || chat.past != null) return;
          const anchorVersion = data["version"];
          const anchorSession = data["sessionId"];
          if (chat.sessionId === 0
            ? (anchorSession !== 0 || (anchorVersion !== null && anchorVersion !== chat.version))
            : (typeof anchorVersion !== "string" || anchorVersion !== chat.version || anchorSession !== chat.sessionId)) {
            triggerRefresh(true);
          }
        }
        return;
      }
      if (event !== "change" || data["anchor"] === true) return;
      const revision = strField(data, "revision");
      noteRevision(revision);
      if (isLiveDelta(data["delta"])) {
        receiveDelta(data["delta"], strField(data, "room") ?? "chat", strField(data, "at"), revision, false);
        return;
      }
      triggerRefresh(true);
    },
    onTaskDelta(detail: WorkspaceDeltaDetail) {
      receiveDelta(detail.delta, detail.room, detail.at, detail.revision, true);
    },
    onReplyDone() {
      if (host.hasPendingDraft()) { triggerRefresh(true); return; }
      const now = Date.now();
      if (now - lastChatDoneAt < 1_500) return;
      clearReplyTimer();
      waitingFor = host.current().conversation?.pendingTurnId != null ? "done" : "any";
      replyTimer = setTimeout(() => {
        replyTimer = null;
        waitingFor = "idle";
        triggerRefresh(true);
      }, 150);
    },
    reset: clearState,
  };
}
