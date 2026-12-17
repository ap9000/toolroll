/**
 * Compact, typed delta payloads carried on `/live` SSE `change` events.
 *
 * Pure types and lightweight guards (no Node built-ins, no zod) so both the
 * server (`server/live.ts`, `task-live.ts`) and the browser (`browser/live.ts`,
 * `browser/live-delta.ts`) share one wire contract without bloating bundles.
 *
 * Every delta is produced and filtered under the viewer's own live access
 * checks before it is written to a stream. A cursor gap or reconnect falls
 * back to a full workspace read.
 */
import type { RunActivity } from "./activity-line.js";
import type { BrowserMessage } from "./browser-workspace.js";
import type { TaskState } from "./store.js";

/** One task family whose stored state or membership moved. */
export type TaskStateDeltaItem = {
  /** The specific task row that changed (may be a revision). */
  taskId: string;
  /** The task family's root id (keyed by Work rows, Crew items, and Task views). */
  rootId: string;
  /** Stored task state after the write. */
  state: TaskState;
  /** When the task was updated (ISO). */
  updatedAt: string;
  /** Canonical repository path, or null when unplaced (delivered only when admitted to this viewer). */
  repo: string | null;
  /** Short project display name (basename), or null when unplaced. */
  project: string | null;
  /** True when the task was archived or removed from active work lists. */
  archived?: true;
  /** True when this task was newly created (not yet present in client lists). */
  created?: true;
  /** True when structural task state changed (scope, approval, decision, run) and Work needs a fresh projection if in scope. */
  structural?: true;
};

/** Compact, typed delta attached to `/live` SSE `change` events alongside a monotonic `cursor`. */
export type LiveDelta =
  | { kind: "task-state"; tasks: TaskStateDeltaItem[] }
  | { kind: "task-now"; taskId: string; rootId: string; runId: number; activity: RunActivity }
  | {
      kind: "chat-message";
      sessionId: number;
      threadId: number;
      /** Newly persisted or updated messages projected through the same pipeline as full `/chat` reads. */
      messages: BrowserMessage[];
      /** Full visible message id order for the current window (handles take-back and queue reordering). */
      messageIds?: number[];
      pendingTurnId: number | null;
      version: string;
      failure: string | null;
    }
  | { kind: "noop" }
  | { kind: "resync" };

const TASK_STATES: ReadonlySet<string> = new Set(["queued", "running", "done", "failed", "cancelled"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Extract a positive safe integer sequence cursor from an SSE frame's JSON payload, or null when absent/invalid. */
export function readLiveCursor(data: Record<string, unknown>): number | null {
  const value = data["cursor"];
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function isTaskStateDeltaItem(value: unknown): value is TaskStateDeltaItem {
  if (!isRecord(value)) return false;
  return typeof value["taskId"] === "string" && value["taskId"].length > 0
    && typeof value["rootId"] === "string" && value["rootId"].length > 0
    && typeof value["state"] === "string" && TASK_STATES.has(value["state"])
    && typeof value["updatedAt"] === "string"
    && (value["repo"] === null || typeof value["repo"] === "string")
    && (value["project"] === null || typeof value["project"] === "string")
    && (value["archived"] === undefined || value["archived"] === true)
    && (value["created"] === undefined || value["created"] === true)
    && (value["structural"] === undefined || value["structural"] === true);
}

function isRunActivity(value: unknown): value is RunActivity {
  if (!isRecord(value)) return false;
  return typeof value["what"] === "string"
    && typeof value["at"] === "string"
    && (value["worker"] === "online" || value["worker"] === "offline");
}

function isDeltaMessage(value: unknown): value is BrowserMessage {
  if (!isRecord(value)) return false;
  return typeof value["id"] === "number" && Number.isSafeInteger(value["id"])
    && (value["role"] === "operator" || value["role"] === "assistant")
    && typeof value["text"] === "string"
    && Array.isArray(value["blocks"])
    && typeof value["createdAt"] === "string"
    && (value["activity"] === null || typeof value["activity"] === "string")
    && Array.isArray(value["cards"]);
}

/** Strictly validate a `delta` field from an SSE `change` event before applying it to client state. */
export function isLiveDelta(value: unknown): value is LiveDelta {
  if (!isRecord(value) || typeof value["kind"] !== "string") return false;
  switch (value["kind"]) {
    case "noop":
    case "resync":
      return true;
    case "task-state":
      return Array.isArray(value["tasks"]) && value["tasks"].every(isTaskStateDeltaItem);
    case "task-now":
      return typeof value["taskId"] === "string" && value["taskId"].length > 0
        && typeof value["rootId"] === "string" && value["rootId"].length > 0
        && typeof value["runId"] === "number" && Number.isSafeInteger(value["runId"]) && value["runId"] > 0
        && isRunActivity(value["activity"]);
    case "chat-message":
      return typeof value["sessionId"] === "number" && Number.isSafeInteger(value["sessionId"])
        && typeof value["threadId"] === "number" && Number.isSafeInteger(value["threadId"])
        && Array.isArray(value["messages"]) && value["messages"].every(isDeltaMessage)
        && (value["messageIds"] === undefined || (Array.isArray(value["messageIds"]) && value["messageIds"].every(id => typeof id === "number" && Number.isSafeInteger(id))))
        && (value["pendingTurnId"] === null || (typeof value["pendingTurnId"] === "number" && Number.isSafeInteger(value["pendingTurnId"])))
        && typeof value["version"] === "string"
        && (value["failure"] === null || typeof value["failure"] === "string");
    default:
      return false;
  }
}
