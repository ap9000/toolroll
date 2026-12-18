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
import type { BrowserMessage, BrowserThreadExtra } from "./browser-workspace.js";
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
export type ChatReadMark = { key: string; at: string };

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
      readMark?: ChatReadMark | null;
      older?: string | null;
      extras?: BrowserThreadExtra[];
    }
  | { kind: "chat-read"; threadId: number; readMark: ChatReadMark | null }
  | { kind: "noop" }
  | { kind: "resync" };

const TASK_STATES: ReadonlySet<string> = new Set(["queued", "running", "done", "failed", "cancelled"]);

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isNonEmpty = (v: unknown): v is string => isStr(v) && v.length > 0;
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);

/** Extract a positive safe integer sequence cursor from an SSE frame's JSON payload, or null when absent/invalid. */
export function readLiveCursor(data: Record<string, unknown>): number | null {
  const value = data["cursor"];
  return isInt(value) && value > 0 ? value : null;
}

function isTaskStateDeltaItem(v: unknown): v is TaskStateDeltaItem {
  if (!isRecord(v)) return false;
  return isNonEmpty(v["taskId"]) && isNonEmpty(v["rootId"])
    && isStr(v["state"]) && TASK_STATES.has(v["state"]) && isStr(v["updatedAt"])
    && (v["repo"] === null || isStr(v["repo"])) && (v["project"] === null || isStr(v["project"]))
    && (v["archived"] === undefined || v["archived"] === true)
    && (v["created"] === undefined || v["created"] === true)
    && (v["structural"] === undefined || v["structural"] === true);
}

function isRunActivity(v: unknown): v is RunActivity {
  return isRecord(v) && isStr(v["what"]) && isStr(v["at"]) && (v["worker"] === "online" || v["worker"] === "offline");
}

function isDeltaMessage(v: unknown): v is BrowserMessage {
  return isRecord(v) && isInt(v["id"])
    && (v["role"] === "operator" || v["role"] === "assistant")
    && isStr(v["text"]) && Array.isArray(v["blocks"]) && isStr(v["createdAt"])
    && (v["activity"] === null || isStr(v["activity"])) && Array.isArray(v["cards"]);
}

function isReadMark(v: unknown): v is ChatReadMark | null {
  return v === null || (isRecord(v) && isStr(v["key"]) && isStr(v["at"]));
}

const DECISION_KINDS: ReadonlySet<string> = new Set(["decision", "proposal", "lead_ask", "acp_request"]);
const DECISION_STATES: ReadonlySet<string> = new Set(["open", "answered", "dismissed", "overtaken"]);

function isThreadSender(v: unknown): boolean {
  if (!isRecord(v)) return false;
  switch (v["kind"]) {
    case "person":
      return isStr(v["name"]);
    case "lead":
      return (v["leadId"] === null || isStr(v["leadId"])) && isStr(v["name"]);
    case "agent":
      return isStr(v["provider"]) && (v["model"] === null || isStr(v["model"]));
    default:
      return false;
  }
}

/** Validate a non-message timeline item (`aside`, `pin`, `decision`) before accepting workspace or live delta data. */
export function isThreadExtra(v: unknown): v is BrowserThreadExtra {
  if (!isRecord(v) || !isStr(v["key"]) || !isStr(v["at"])) return false;
  switch (v["kind"]) {
    case "aside":
      return isThreadSender(v["sender"]) && isStr(v["text"]) && (v["replyTo"] === null || isStr(v["replyTo"]));
    case "pin":
      return (v["pinKind"] === "status" || v["pinKind"] === "digest")
        && isThreadSender(v["sender"]) && isStr(v["text"]) && isStr(v["editedAt"])
        && isInt(v["revision"]) && v["revision"] > 0;
    case "decision":
      return isInt(v["anchorId"])
        && isStr(v["decisionKind"]) && DECISION_KINDS.has(v["decisionKind"])
        && isStr(v["refId"])
        && (v["underMessageKey"] === null || isStr(v["underMessageKey"]))
        && isStr(v["question"])
        && Array.isArray(v["options"]) && v["options"].every(isStr)
        && isStr(v["state"]) && DECISION_STATES.has(v["state"])
        && (v["answeredBy"] === null || isStr(v["answeredBy"]))
        && (v["href"] === null || (isStr(v["href"]) && v["href"].startsWith("/")));
    default:
      return false;
  }
}

/** Strictly validate a `delta` field from an SSE `change` event before applying it to client state. */
export function isLiveDelta(v: unknown): v is LiveDelta {
  if (!isRecord(v) || !isStr(v["kind"])) return false;
  switch (v["kind"]) {
    case "noop":
    case "resync":
      return true;
    case "task-state":
      return Array.isArray(v["tasks"]) && v["tasks"].every(isTaskStateDeltaItem);
    case "task-now":
      return isNonEmpty(v["taskId"]) && isNonEmpty(v["rootId"]) && isInt(v["runId"]) && v["runId"] > 0 && isRunActivity(v["activity"]);
    case "chat-message":
      return isInt(v["sessionId"]) && isInt(v["threadId"])
        && Array.isArray(v["messages"]) && v["messages"].every(isDeltaMessage)
        && (v["messageIds"] === undefined || (Array.isArray(v["messageIds"]) && v["messageIds"].every(isInt)))
        && (v["pendingTurnId"] === null || isInt(v["pendingTurnId"]))
        && isStr(v["version"]) && (v["failure"] === null || isStr(v["failure"]))
        && (v["readMark"] === undefined || isReadMark(v["readMark"]))
        && (v["older"] === undefined || v["older"] === null || isStr(v["older"]))
        && (v["extras"] === undefined || (Array.isArray(v["extras"]) && v["extras"].every(isThreadExtra)));
    case "chat-read":
      return isInt(v["threadId"]) && isReadMark(v["readMark"]);
    default:
      return false;
  }
}
