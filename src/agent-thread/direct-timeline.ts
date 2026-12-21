/**
 * Direct Chat per-turn timeline builder and bounded finished-turn cache.
 * Preserves intermediate assistant words between tool calls without storing tool output.
 */
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { rewriteClonePaths } from "./clone-paths.js";
import { parseDirectChatLine, sanitizeDisplay, type DirectChatProvider, type DirectChatStreamEvent } from "./providers.js";

export type DirectChatTimelineItem =
  | { kind: "text"; text: string }
  | { kind: "tool"; id: string };

const MAX_TIMELINE_ITEMS = 512;
const MAX_TIMELINE_TEXT_CHARS = 256_000;
const MAX_LOG_LINE_BYTES = 8 * 1024 * 1024;
const MAX_LOG_SCAN_BYTES = 32 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const DEFAULT_CACHE_MAX_COUNT = 64;
const DEFAULT_CACHE_MAX_BYTES = 4 * 1024 * 1024;

export type TimelineBuilder = {
  items: DirectChatTimelineItem[];
  seenToolIds: Set<string>;
  /** Index of the open text item for the current assistant message, if any. */
  currentMessageTextIdx: number | null;
  /** True after a tool has appeared inside the current message. */
  toolSeenInMessage: boolean;
  /** Accumulated text characters across all text items. */
  totalChars: number;
  /** When a Claude background sub-result ended on a text item, carry it as prefix if Answer 2 writes text before any tool. */
  bgMergeIdx: number | null;
  bgPrefix: string;
};

export function createTimelineBuilder(): TimelineBuilder {
  return { items: [], seenToolIds: new Set(), currentMessageTextIdx: null, toolSeenInMessage: false, totalChars: 0, bgMergeIdx: null, bgPrefix: "" };
}

/** Marks the boundary after a Claude sub-result that stays open waiting for background work. */
export function markTimelineSubResult(b: TimelineBuilder): void {
  const lastIdx = b.items.length - 1;
  const last = lastIdx >= 0 ? b.items[lastIdx] : undefined;
  if (last && last.kind === "text" && last.text !== "") {
    b.bgMergeIdx = lastIdx;
    b.bgPrefix = last.text;
  } else {
    b.bgMergeIdx = null;
    b.bgPrefix = "";
  }
  b.currentMessageTextIdx = null;
  b.toolSeenInMessage = false;
}

function capText(text: string, remaining: number): string {
  if (remaining <= 0) return "";
  return text.length <= remaining ? text : text.slice(0, remaining);
}

/** Applies one parsed stream event to an incremental timeline builder (never includes tool output). */
export function feedTimelineEvent(
  b: TimelineBuilder,
  ev: DirectChatStreamEvent,
  opts?: { stopRequested?: boolean },
): void {
  switch (ev.kind) {
    case "message_start":
      if (b.bgMergeIdx !== null && b.currentMessageTextIdx === b.bgMergeIdx) {
        // A second message inside Answer 2 after Answer 2 already wrote text: keep the earlier merged text item.
        b.bgMergeIdx = null;
        b.bgPrefix = "";
      }
      b.currentMessageTextIdx = null;
      b.toolSeenInMessage = false;
      return;
    case "text_delta": {
      if (b.currentMessageTextIdx !== null && !b.toolSeenInMessage) {
        const cur = b.items[b.currentMessageTextIdx];
        if (cur && cur.kind === "text") {
          const otherChars = b.totalChars - cur.text.length;
          const next = capText(sanitizeDisplay(cur.text + ev.delta), MAX_TIMELINE_TEXT_CHARS - otherChars);
          b.totalChars = otherChars + next.length;
          cur.text = next;
          return;
        }
      }
      if (b.bgMergeIdx !== null) {
        const target = b.items[b.bgMergeIdx];
        if (target && target.kind === "text") {
          const clean = sanitizeDisplay(ev.delta);
          if (clean === "") return;
          const otherChars = b.totalChars - target.text.length;
          const next = capText(`${b.bgPrefix}\n\n${clean}`, MAX_TIMELINE_TEXT_CHARS - otherChars);
          b.totalChars = otherChars + next.length;
          target.text = next;
          b.currentMessageTextIdx = b.bgMergeIdx;
          b.toolSeenInMessage = false;
          return;
        }
        b.bgMergeIdx = null;
        b.bgPrefix = "";
      }
      if (b.items.length >= MAX_TIMELINE_ITEMS) return;
      const next = capText(sanitizeDisplay(ev.delta), MAX_TIMELINE_TEXT_CHARS - b.totalChars);
      if (next === "") return;
      b.items.push({ kind: "text", text: next });
      b.totalChars += next.length;
      b.currentMessageTextIdx = b.items.length - 1;
      b.toolSeenInMessage = false;
      return;
    }
    case "text_replace": {
      if (opts?.stopRequested && ev.text.trim() === "") return;
      const clean = sanitizeDisplay(ev.text);
      if (clean === "") return;
      if (b.bgMergeIdx !== null && (b.currentMessageTextIdx === null || b.currentMessageTextIdx === b.bgMergeIdx)) {
        const target = b.items[b.bgMergeIdx];
        if (target && target.kind === "text") {
          const combined = `${b.bgPrefix}\n\n${clean}`;
          const otherChars = b.totalChars - target.text.length;
          const next = capText(combined, Math.max(MAX_TIMELINE_TEXT_CHARS - otherChars, ev.fromResult ? combined.length : 0));
          b.totalChars = otherChars + next.length;
          target.text = next;
          b.currentMessageTextIdx = b.bgMergeIdx;
          b.toolSeenInMessage = false;
          return;
        }
        b.bgMergeIdx = null;
        b.bgPrefix = "";
      }
      if (ev.fromResult === true) {
        const lastIdx = b.items.length - 1;
        const lastItem = lastIdx >= 0 ? b.items[lastIdx] : undefined;
        if (lastItem && lastItem.kind === "text") {
          const otherChars = b.totalChars - lastItem.text.length;
          const next = capText(clean, Math.max(MAX_TIMELINE_TEXT_CHARS - otherChars, clean.length));
          b.totalChars = otherChars + next.length;
          lastItem.text = next;
          b.currentMessageTextIdx = lastIdx;
          b.toolSeenInMessage = false;
          return;
        }
        if (b.items.length >= MAX_TIMELINE_ITEMS) return;
        b.items.push({ kind: "text", text: clean });
        b.totalChars += clean.length;
        b.currentMessageTextIdx = b.items.length - 1;
        b.toolSeenInMessage = false;
        return;
      }
      if (b.currentMessageTextIdx !== null) {
        const cur = b.items[b.currentMessageTextIdx];
        if (cur && cur.kind === "text") {
          const otherChars = b.totalChars - cur.text.length;
          const next = capText(clean, MAX_TIMELINE_TEXT_CHARS - otherChars);
          b.totalChars = otherChars + next.length;
          cur.text = next;
          return;
        }
      }
      if (b.items.length >= MAX_TIMELINE_ITEMS) return;
      const next = capText(clean, MAX_TIMELINE_TEXT_CHARS - b.totalChars);
      if (next === "") return;
      b.items.push({ kind: "text", text: next });
      b.totalChars += next.length;
      b.currentMessageTextIdx = b.items.length - 1;
      b.toolSeenInMessage = false;
      return;
    }
    case "tool": {
      b.bgMergeIdx = null;
      b.bgPrefix = "";
      if (!b.seenToolIds.has(ev.id) && b.items.length < MAX_TIMELINE_ITEMS) {
        b.seenToolIds.add(ev.id);
        b.items.push({ kind: "tool", id: ev.id });
        b.toolSeenInMessage = true;
      }
      if (ev.status !== "running") {
        b.currentMessageTextIdx = null;
        b.toolSeenInMessage = false;
      }
      return;
    }
    case "tool_status":
      b.bgMergeIdx = null;
      b.bgPrefix = "";
      b.currentMessageTextIdx = null;
      b.toolSeenInMessage = false;
      break;
    case "background_tasks": case "completed": case "failed": case "plan": case "session_id": case "started": case "usage":
      break;
  }
}

/** Finalizes a timeline snapshot for clients, rewriting clone paths and keeping final text consistent on completion. */
export function finalizeTimelineForClient(
  rawItems: readonly DirectChatTimelineItem[],
  opts?: { clonePath?: string; completedAssistantText?: string },
): DirectChatTimelineItem[] {
  const clonePath = opts?.clonePath ?? "";
  const out: DirectChatTimelineItem[] = [];
  for (const item of rawItems) {
    if (item.kind === "tool") {
      out.push({ kind: "tool", id: item.id });
    } else {
      const text = clonePath ? rewriteClonePaths(item.text, clonePath) : item.text;
      if (text.trim() !== "") out.push({ kind: "text", text });
    }
  }
  const finalText = opts?.completedAssistantText;
  if (finalText !== undefined && finalText !== "") {
    let lastTextIdx = -1;
    for (let i = out.length - 1; i >= 0; i--) {
      if (out[i]!.kind === "text") { lastTextIdx = i; break; }
    }
    if (lastTextIdx === -1) {
      out.push({ kind: "text", text: finalText });
    }
  }
  return out;
}

/** Reads UTF-8 lines from the first `maxBytes` of a JSONL log file, skipping lines over MAX_LOG_LINE_BYTES. */
export function scanLogLines(logPath: string, maxBytes: number, onLine: (line: string) => void): boolean {
  if (!logPath || !existsSync(logPath)) return false;
  let fileSize: number;
  try { fileSize = statSync(logPath).size; } catch { return false; }
  const limit = Math.min(fileSize, Math.max(0, maxBytes), MAX_LOG_SCAN_BYTES);
  if (limit === 0) return true;
  const fd = openSync(logPath, "r");
  try {
    const chunkBuf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let offset = 0;
    let carry = "";
    let skippingOversized = false;
    while (offset < limit) {
      const toRead = Math.min(READ_CHUNK_BYTES, limit - offset);
      const n = readSync(fd, chunkBuf, 0, toRead, offset);
      if (n <= 0) break;
      offset += n;
      const piece = chunkBuf.subarray(0, n).toString("utf8");
      let start = 0;
      for (;;) {
        const nl = piece.indexOf("\n", start);
        if (nl < 0) {
          const tail = piece.slice(start);
          if (!skippingOversized) {
            if (carry.length + tail.length > MAX_LOG_LINE_BYTES) { carry = ""; skippingOversized = true; }
            else carry += tail;
          }
          break;
        }
        const line = skippingOversized ? "" : carry + piece.slice(start, nl);
        carry = "";
        skippingOversized = false;
        if (line !== "" && Buffer.byteLength(line, "utf8") <= MAX_LOG_LINE_BYTES) onLine(line);
        start = nl + 1;
      }
    }
    if (!skippingOversized && carry !== "" && Buffer.byteLength(carry, "utf8") <= MAX_LOG_LINE_BYTES) onLine(carry);
    return true;
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
}

/** Derives a finished turn's timeline once from its saved JSONL log, or returns undefined if the log is gone. */
export function deriveTimelineFromLog(
  logPath: string,
  provider: DirectChatProvider,
): DirectChatTimelineItem[] | undefined {
  const b = createTimelineBuilder();
  let pendingBg = 0;
  const ok = scanLogLines(logPath, MAX_LOG_SCAN_BYTES, line => {
    if (line.trim() === "") return;
    for (const ev of parseDirectChatLine(line, provider)) {
      if (ev.kind === "background_tasks") pendingBg = ev.tasks.length;
      feedTimelineEvent(b, ev);
      if (ev.kind === "completed" && provider === "claude" && pendingBg > 0) {
        markTimelineSubResult(b);
      }
    }
  });
  if (!ok) return undefined;
  return b.items.filter(item => item.kind === "tool" || item.text.trim() !== "");
}

function estimateBytes(items: readonly DirectChatTimelineItem[]): number {
  let bytes = 64;
  for (const item of items) bytes += item.kind === "text" ? Buffer.byteLength(item.text, "utf8") + 24 : Buffer.byteLength(item.id, "utf8") + 24;
  return bytes;
}

/** Bounded LRU cache for finished turns' timelines (capped by entry count and total bytes). */
export class TimelineCache {
  private readonly entries = new Map<string, { items: DirectChatTimelineItem[]; bytes: number }>();
  private totalBytes = 0;
  constructor(
    private readonly maxCount = DEFAULT_CACHE_MAX_COUNT,
    private readonly maxBytes = DEFAULT_CACHE_MAX_BYTES,
  ) {}

  get(turnId: string): DirectChatTimelineItem[] | undefined {
    const hit = this.entries.get(turnId);
    if (hit === undefined) return undefined;
    // Refresh recency.
    this.entries.delete(turnId);
    this.entries.set(turnId, hit);
    return hit.items;
  }

  set(turnId: string, items: DirectChatTimelineItem[]): void {
    const existing = this.entries.get(turnId);
    if (existing !== undefined) {
      this.totalBytes -= existing.bytes;
      this.entries.delete(turnId);
    }
    const bytes = estimateBytes(items);
    if (bytes > this.maxBytes) return;
    this.entries.set(turnId, { items, bytes });
    this.totalBytes += bytes;
    while (this.entries.size > this.maxCount || this.totalBytes > this.maxBytes) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey)!;
      this.totalBytes -= oldest.bytes;
      this.entries.delete(oldestKey);
    }
  }

  delete(turnId: string): void {
    const existing = this.entries.get(turnId);
    if (existing !== undefined) {
      this.totalBytes -= existing.bytes;
      this.entries.delete(turnId);
    }
  }

  size(): number { return this.entries.size; }
  bytes(): number { return this.totalBytes; }
}
