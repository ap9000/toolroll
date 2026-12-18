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

function revisionOfMeta(meta: { room?: string; at?: string; revision?: string }): string | null {
  if (parseLiveRevision(meta.revision) !== null) return meta.revision!;
  if (meta.room === "workspace" && parseLiveRevision(meta.at) !== null) return meta.at!;
  return null;
}

function withLiveRevision(workspace: BrowserWorkspace, revision: string | null): BrowserWorkspace {
  if (revision === null || workspace.liveRevision === revision) return workspace;
  return { ...workspace, liveRevision: revision };
}

/** Decode the family root id from a task room name (`task:<encoded>`), or null. */
function taskRoomRoot(room: string | undefined): string | null {
  if (room === undefined || !room.startsWith("task:")) return null;
  try { return decodeURIComponent(room.slice(5)); } catch { return null; }
}

/** Live run id currently displayed by a `BrowserTaskView`, or null when no live build is shown. */
function liveRunIdOf(view: BrowserTaskView): number | null {
  if (view.work?.live === true) return view.work.run;
  if (view.stop != null) return view.stop.run;
  if (view.pause != null) return view.pause.run;
  return null;
}

function patchCrewNow(
  crew: BrowserWorkspace["crew"],
  delta: Extract<LiveDelta, { kind: "task-now" }>,
): { crew: BrowserWorkspace["crew"]; changed: boolean } | null {
  if (crew.length === 0) return { crew, changed: false };
  let changed = false;
  const next = crew.slice();
  for (let i = 0; i < crew.length; i += 1) {
    const item = crew[i]!;
    if (item.id !== delta.rootId) continue;
    // Fail closed if the crew item was not already in a live working state.
    if (item.state !== "working") return null;
    next[i] = { ...item, activity: delta.activity };
    changed = true;
  }
  return changed ? { crew: next, changed: true } : { crew, changed: false };
}

function patchHomeAgentsNow(
  home: BrowserWorkspace["home"],
  delta: Extract<LiveDelta, { kind: "task-now" }>,
): { home: BrowserWorkspace["home"]; changed: boolean } | null {
  if (home == null) return { home, changed: false };
  let changed = false;
  const nextAgents = home.agents.slice();
  let matchedTaskDifferentRun = false;
  for (let i = 0; i < home.agents.length; i += 1) {
    const agent = home.agents[i]!;
    if (agent.runId === delta.runId && agent.taskId === delta.rootId) {
      nextAgents[i] = { ...agent, activity: delta.activity };
      changed = true;
    } else if (agent.taskId === delta.rootId) {
      matchedTaskDifferentRun = true;
    }
  }
  if (!changed && matchedTaskDifferentRun) return null;
  return changed ? { home: { ...home, agents: nextAgents }, changed: true } : { home, changed: false };
}

/**
 * Apply a compact, server-projected `/live` delta to the current `BrowserWorkspace`.
 * Returns `{ patched: false }` whenever the page should fall back to a full authorized re-read.
 */
export function applyLiveDelta(
  workspace: BrowserWorkspace,
  delta: LiveDelta,
  meta: { room?: string; at?: string; revision?: string } = {},
): DeltaPatchResult {
  const rev = revisionOfMeta(meta);
  if (delta.kind === "resync") return { patched: false };
  if (delta.kind === "noop") {
    return { patched: true, workspace: withLiveRevision(workspace, rev), changed: false };
  }

  if (delta.kind === "task-now") {
    const view = workspace.view;
    if (view?.kind === "agents") return { patched: false };
    if (meta.room === "workspace") {
      // `workspace` task-now uses `localLive = false` and carries a workspace revision: patch only `crew` and `home.agents`,
      // NEVER overwrite a task view's `activity` or `live.at` fingerprint (M2).
      const crewPatch = patchCrewNow(workspace.crew, delta);
      if (crewPatch === null) return { patched: false };
      const homePatch = patchHomeAgentsNow(workspace.home, delta);
      if (homePatch === null) return { patched: false };
      const changed = crewPatch.changed || homePatch.changed;
      const next = changed
        ? { ...workspace, ...(crewPatch.changed ? { crew: crewPatch.crew } : {}), ...(homePatch.changed && homePatch.home !== undefined ? { home: homePatch.home } : {}) }
        : workspace;
      return { patched: true, workspace: withLiveRevision(next, rev), changed };
    }
    // `task:<root>` room: require exact room match, current non-historical version, matching live `runId`, and non-null activity (M2).
    if (view?.kind !== "task" || view.live == null || meta.room !== view.live.room) return { patched: false };
    if (view.historical != null || view.version != null) return { patched: false };
    if (taskRoomRoot(view.live.room) !== delta.rootId) return { patched: false };
    if (liveRunIdOf(view) !== delta.runId) return { patched: false };
    if (view.result != null && !view.result.current) return { patched: false };
    if (view.activity === null) return { patched: false };
    const nextLive = meta.at !== undefined ? { ...view.live, at: meta.at } : view.live;
    const nextView: BrowserTaskView = { ...view, activity: delta.activity, live: nextLive };
    return {
      patched: true,
      workspace: withLiveRevision({ ...workspace, view: nextView }, rev),
      changed: true,
    };
  }

  if (delta.kind === "chat-message") {
    const chat = workspace.conversation;
    if (chat === null || chat.past != null) {
      return { patched: true, workspace: withLiveRevision(workspace, rev), changed: false };
    }
    if (chat.sessionId <= 0 || chat.sessionId !== delta.sessionId || delta.messageIds === undefined) {
      return { patched: false };
    }
    const byId = new Map(chat.messages.map(one => [one.id, one] as const));
    for (const one of delta.messages) byId.set(one.id, one);
    const ordered = [];
    for (const id of delta.messageIds) {
      const found = byId.get(id);
      if (found === undefined) return { patched: false };
      ordered.push(found);
    }
    const nextConversation = {
      ...chat,
      messages: ordered,
      pendingTurnId: delta.pendingTurnId,
      version: delta.version,
      failure: delta.failure,
    };
    return {
      patched: true,
      workspace: withLiveRevision({ ...workspace, conversation: nextConversation }, rev),
      changed: true,
    };
  }

  // delta.kind === "task-state": NEVER derive Complete/Ready/Failed/Queued/Building/Cancelled,
  // counts, ordering, groups, crew, or catchUp in the browser (H6).
  // Only treat as a 0-read no-op when every changed task is provably outside this page's view,
  // focus, crew, catchUp, and home counts.
  const ids = new Set<string>();
  for (const item of delta.tasks) {
    ids.add(item.rootId);
    ids.add(item.taskId);
  }
  if (workspace.crew.some(item => ids.has(item.id))) return { patched: false };
  if (workspace.catchUp?.brief?.groups.some(group => group.entries.some(entry => ids.has(entry.rootId)))) {
    return { patched: false };
  }
  if (workspace.focus !== null && (ids.has(workspace.focus.id) || ids.has(workspace.focus.executionId))) {
    return { patched: false };
  }
  const pureTerminalOnly = delta.tasks.every(
    item => item.archived === true || (item.state === "cancelled" && item.created !== true && item.structural !== true),
  );
  const view = workspace.view;

  if (view == null) {
    // Main Chat page carries `workspace.home` (global counts + catchUp); only docked/project chat without `home` can skip.
    if (workspace.home != null || !pureTerminalOnly) return { patched: false };
    return { patched: true, workspace: withLiveRevision(workspace, rev), changed: false };
  }

  if (view.kind === "task") {
    const openRoot = taskRoomRoot(view.live?.room) ?? view.id;
    if (ids.has(openRoot) || ids.has(view.id)) return { patched: false };
    if (!pureTerminalOnly) return { patched: false };
    return { patched: true, workspace: withLiveRevision(workspace, rev), changed: false };
  }

  if (view.kind === "work" || view.kind === "tasks") {
    const scopedProject = view.kind === "work" ? view.project : view.projects?.find(one => one.active)?.key || null;
    if (scopedProject !== null && delta.tasks.every(item => item.repo !== scopedProject)) {
      return { patched: true, workspace: withLiveRevision(workspace, rev), changed: false };
    }
    return { patched: false };
  }

  return { patched: false };
}

/** Enforce strict monotonic cursor sequencing on `/live` `change` and `turn` frames (M3). */
export function sequenceLiveEvent(
  cursors: Map<string, number>,
  event: string,
  room: string | null,
  data: Record<string, unknown>,
): Record<string, unknown> {
  if (event === "reload") {
    cursors.clear();
  } else if (event === "gone" && room !== null) {
    cursors.delete(room);
  } else if (event === "turn" && room !== null) {
    if (data["cursor"] !== undefined) {
      const cursor = readLiveCursor(data);
      if (cursor === null) {
        cursors.delete(room);
        return { ...data, anchor: true, cursorGap: true };
      }
      const prev = cursors.get(room);
      cursors.set(room, cursor);
      return prev === undefined || prev === cursor
        ? { ...data, anchor: true }
        : { ...data, anchor: true, cursorGap: true };
    }
  } else if (event === "change" && room !== null) {
    const hasDelta = data["delta"] !== undefined;
    if (hasDelta || data["cursor"] !== undefined) {
      const cursor = readLiveCursor(data);
      if (cursor === null) {
        cursors.delete(room);
        return { ...data, delta: { kind: "resync" }, cursorGap: true };
      }
      const prev = cursors.get(room);
      cursors.set(room, cursor);
      if (!hasDelta) {
        return prev === undefined || prev === cursor
          ? { ...data, anchor: true }
          : { ...data, delta: { kind: "resync" }, cursorGap: true };
      }
      if (!isLiveDelta(data["delta"])) {
        return { ...data, delta: { kind: "resync" } };
      }
      if (prev === undefined || cursor !== prev + 1) {
        return { ...data, delta: { kind: "resync" }, cursorGap: true };
      }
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

  const clearReplyTimer = () => {
    if (replyTimer !== null) clearTimeout(replyTimer);
    replyTimer = null;
    waitingFor = "idle";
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
    const result = applyLiveDelta(before, delta, {
      ...(room === undefined ? {} : { room }),
      ...(at === undefined ? {} : { at }),
      ...(revision === undefined ? {} : { revision }),
    });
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

  const receiveDelta = (
    delta: LiveDelta,
    room: string | undefined,
    at: string | undefined,
    revision: string | undefined,
    force: boolean,
  ) => {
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

    if (!needsRefresh) {
      for (const entry of pending) {
        if (entry.room !== undefined && entry.room.startsWith("task:") && ws.view?.kind === "task"
          && entry.at !== undefined && ws.view.live?.at === entry.at) {
          continue;
        }
        if (entry.delta.kind === "chat-message" && ws.conversation?.version === entry.delta.version) {
          continue;
        }
        const wsRev = parseLiveRevision(ws.liveRevision);
        const deltaRev = parseLiveRevision(entry.revision ?? (entry.room === "workspace" ? entry.at : undefined));
        if (wsRev === null || deltaRev === null) {
          // Cannot prove ordering relative to the returned HTTP snapshot -> fail closed.
          needsRefresh = true;
          break;
        }
        if (deltaRev <= wsRev) {
          // Already reflected in the HTTP snapshot.
          continue;
        }
        const applied = applyLiveDelta(ws, entry.delta, {
          ...(entry.room === undefined ? {} : { room: entry.room }),
          ...(entry.at === undefined ? {} : { at: entry.at }),
          ...(entry.revision === undefined ? {} : { revision: entry.revision }),
        });
        if (!applied.patched) {
          needsRefresh = true;
          break;
        }
        ws = applied.workspace;
        if (applied.changed) replayed = true;
        if (entry.delta.kind === "chat-message") {
          if (entry.delta.pendingTurnId === null) {
            lastChatDoneAt = Date.now();
            chatSettled = true;
          }
          if (host.hasPendingDraft()) needsRefresh = true;
        }
      }
    }

    if (chatSettled && (waitingFor === "any" || waitingFor === "done")) {
      clearReplyTimer();
    }
    return { workspace: ws, replayed, needsRefresh };
  };

  return {
    onReadStart() {
      inFlightRead = true;
      buffered = [];
      resyncWhileReading = false;
    },
    onReadSettled(input: ReadSettledInput): BrowserWorkspace | undefined {
      inFlightRead = false;
      if (input === null) {
        buffered = [];
        resyncWhileReading = false;
        return undefined;
      }
      if (input.kind === "unchanged") {
        const rev = parseLiveRevision(input.revision) !== null ? input.revision! : null;
        const settled = replayOnto(withLiveRevision(host.current(), rev));
        if (settled.workspace !== host.current()) host.commit(settled.workspace, settled.replayed);
        if (settled.needsRefresh) host.refresh(true);
        return undefined;
      }
      const settled = replayOnto(input.workspace);
      if (settled.needsRefresh) host.refresh(true);
      return settled.workspace;
    },
    onWorkspaceEvent(event: string, data: Record<string, unknown>) {
      if (event === "lost") { triggerRefresh(true); return; }
      if (event === "reload") { triggerRefresh(false); return; }
      if (event !== "change") return;
      const at = typeof data["at"] === "string" ? data["at"] : undefined;
      const revision = typeof data["revision"] === "string"
        ? data["revision"]
        : (parseLiveRevision(at) !== null ? at : undefined);
      if (data["anchor"] === true) {
        // H2: compare opening workspace anchor revision against the rendered snapshot's liveRevision.
        const currentRev = host.current().liveRevision;
        if (revision === undefined || parseLiveRevision(currentRev) === null || currentRev !== revision) {
          triggerRefresh(false);
        }
        return;
      }
      if (isLiveDelta(data["delta"])) {
        receiveDelta(data["delta"], "workspace", at, revision, false);
        return;
      }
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
          if (chat.sessionId === 0) {
            if (anchorSession !== 0 || (anchorVersion !== null && anchorVersion !== chat.version)) triggerRefresh(true);
            return;
          }
          if (typeof anchorVersion !== "string" || anchorVersion !== chat.version || anchorSession !== chat.sessionId) {
            triggerRefresh(true);
          }
        }
        return;
      }
      if (event !== "change") return;
      if (data["anchor"] === true) return;
      if (isLiveDelta(data["delta"])) {
        const room = typeof data["room"] === "string" ? data["room"] : "chat";
        const at = typeof data["at"] === "string" ? data["at"] : undefined;
        const revision = typeof data["revision"] === "string" ? data["revision"] : undefined;
        receiveDelta(data["delta"], room, at, revision, false);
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
    reset() {
      clearReplyTimer();
      inFlightRead = false;
      buffered = [];
      resyncWhileReading = false;
      lastChatDoneAt = 0;
    },
  };
}
