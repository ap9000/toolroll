/**
 * The live window (arc 1): what the running agent is saying, on disk, for
 * the run page to poll — and NOTHING else.
 *
 * This file is display state, not evidence. No artifact row points at it,
 * no digest binds it, and the page that renders it says so: the machine
 * running the agent could alter it. It exists so a person can watch work
 * happen without a terminal, and every byte in it went through the same
 * sanitize discipline as the peek: controls stripped, credential-shaped
 * lines replaced whole, tool activity described in OUR fixed vocabulary —
 * event metadata is never echoed.
 *
 * Fail-soft everywhere: a live view that cannot be written must never
 * break, slow, or reclassify a build.
 */

import { randomBytes } from "node:crypto";
import { type BigIntStats, closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { scanForSecrets } from "./evidence.js";
import { acpIsWebSearch, CLAUDE_KINDS, HIDDEN_TARGET, isWebFetchToolName, isWebSearchToolName, safeProgress, createLiveRecorder, parseLiveRecords, redactLiveLines, projectLiveText, serializeLiveRecord, type KeyState, type LiveActivityKind, type LiveRecord, type LiveRecorderOptions } from "./live-records.js";
import { childLogWriter, createChildRecorder } from "./live-children.js";
import { openLiveTrusted } from "./live-open.js";
import { topLevelEvent } from "./stream-scope.js";

const LIVE_LINE_CAP = 2 * 1024;
export const LIVE_FILE_CAP = 4 * 1024 * 1024;

// Linux can reuse an inode immediately. Include the birth time to distinguish a replacement.
const generationOf = (stat: BigIntStats, format: LiveFormat) => `${format}:${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
const LIVE_REDACTED_LINE = "[a credential-shaped line was redacted]";
/** Finalized runs keep their live file this long for the final drain. */
export const LIVE_RETAIN_MS = 24 * 60 * 60 * 1000;
/** The bounded sweep: at most this many FINALIZED runs' files survive a pass (a run's records and its subagents' file
 * count as one). */
export const LIVE_FILE_BOUND = 500;
/** A run's subagent file (docs/plans/agents-view.md §2.3) is never larger than this; its writer stops there. */
export const LIVE_SUB_FILE_CAP = 16 * 1024 * 1024;
/** All finished and orphan live files together stay under this; the oldest runs go first past it. */
export const LIVE_TOTAL_BYTES = 1024 * 1024 * 1024;

export function liveDir(root: string): string {
  return join(root, "live");
}

/** The exact filename, from the numeric id and nothing else — no user
 * input is ever parsed into this path. Records (`.jsonl`) are what every
 * run writes now; the name is the format. */
export function liveLogPath(root: string, runId: number): string {
  return join(liveDir(root), `${Math.trunc(runId)}.jsonl`);
}

/** A run's subagents' records (docs/plans/agents-view.md §2.3): the run's file, swept with it. */
export function liveSubLogPath(root: string, runId: number): string {
  return join(liveDir(root), `${Math.trunc(runId)}.sub.jsonl`);
}

/** The plain-text file runs wrote before the live conversation; read until it ages out. */
export function legacyLiveLogPath(root: string, runId: number): string {
  return join(liveDir(root), `${Math.trunc(runId)}.log`);
}

export { LIVE_ACTIVITY_KINDS, type LiveActivityKind } from "./live-records.js";

const toolKind = (name: unknown): LiveActivityKind =>
  CLAUDE_KINDS.get(typeof name === "string" ? name : "") ?? (isWebSearchToolName(name) || isWebFetchToolName(name) ? "lookup" : "tool");

/**
 * What one stream event says the agent just did, as one fixed kind: the
 * last-activity line's only input. Never text, names or arguments; an
 * event that says nothing (results, deltas, subagent chatter) is null.
 */
export function liveActivityKind(event: Record<string, unknown>): LiveActivityKind | null {
  try {
    // A subagent's events, of every type, are not this run's activity (stream-scope.ts).
    if (!topLevelEvent(event)) return null;
    const acp = event["acp"];
    if (acp !== null && typeof acp === "object" && !Array.isArray(acp)) {
      const update = acp as Record<string, unknown>;
      if (update["sessionUpdate"] === "tool_call" || update["sessionUpdate"] === "tool_call_update") {
        if (acpIsWebSearch(update)) return "lookup";
        const kind = update["kind"];
        if (kind === "read") return "read";
        if (kind === "edit" || kind === "delete" || kind === "move") return "edit";
        if (kind === "search") return "search";
        if (kind === "execute") return "command";
        if (kind === "fetch") return "lookup";
        if (kind === "think") return "plan";
        return update["sessionUpdate"] === "tool_call" ? "tool" : null;
      }
      if (update["sessionUpdate"] === "plan") return "plan";
      return null;
    }
    const type = String(event["type"] ?? "");
    if ((type === "system" && String(event["subtype"] ?? "") === "init") || type === "thread.started" || type === "init") return "session";
    if (type === "item.started" && (event["item"] as Record<string, unknown> | undefined)?.["type"] === "command_execution") return "command";
    if (type === "item.completed") {
      const item = event["item"] as Record<string, unknown> | undefined;
      const kind = item === undefined || item === null ? "" : String(item["type"] ?? "");
      return kind === "agent_message" ? "message" : kind === "command_execution" ? "command" : kind === "file_change" ? "edit" : kind === "web_search" ? "lookup" : null;
    }
    if (type === "message") return String(event["role"] ?? "") === "assistant" && event["delta"] !== true ? "message" : null;
    if (type === "tool_call" || type === "tool_use") return toolKind(event["tool_name"] ?? event["name"] ?? (event["tool"] as Record<string, unknown> | undefined)?.["name"]);
    if (type !== "assistant") return null;
    const content = (event["message"] as Record<string, unknown> | undefined)?.["content"];
    if (!Array.isArray(content)) return null;
    let last: LiveActivityKind | null = null;
    for (const block of content as Record<string, unknown>[]) {
      if (block === null || typeof block !== "object") continue;
      if (block["type"] === "tool_use" || block["type"] === "server_tool_use") last = toolKind(block["name"]);
      else if (block["type"] === "text" && typeof block["text"] === "string" && block["text"].trim() !== "") last = "message";
    }
    return last;
  } catch {
    return null;
  }
}

/** Strip ANSI escapes and every control character; tabs become spaces. */
function stripControls(text: string): string {
  return text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\t/g, " ")
    .replace(/[\x00-\x1f\x7f-\x9f]/g, "");
}

/** Cut a string to at most `cap` UTF-8 bytes without splitting a character. */
function capBytes(text: string, cap: number): string {
  if (Buffer.byteLength(text, "utf8") <= cap) return text;
  const bytes = Buffer.from(text, "utf8").subarray(0, cap);
  const decoded = bytes.toString("utf8");
  // A cut mid-character decodes with a trailing replacement char — drop it.
  return decoded.endsWith("�") ? decoded.slice(0, -1) : decoded;
}

/** Bidirectional overrides and isolates (U+202A–U+202E, U+2066–U+2069): they can make shown text read differently from what was written. */
const BIDI_CONTROLS = /[\u202a-\u202e\u2066-\u2069]/g;

/** Sanitize one display line: strip controls and bidi overrides, redact whole on any secret hit, cap. */
export function sanitizeTranscriptLine(line: string): string {
  const stripped = stripControls(line).replace(BIDI_CONTROLS, "");
  if (scanForSecrets(stripped).length > 0) return LIVE_REDACTED_LINE;
  return capBytes(stripped, LIVE_LINE_CAP);
}

export type LiveLog = {
  note?(words: string): void;
  observe(event: Record<string, unknown>): void;
  close(): void;
};

/**
 * Open the run's live file for appending records. The directory is 0700,
 * the file 0600 and created here (O_EXCL). Only an adopted reviewer may
 * append to its own pinned generation, so an unrelated file can never
 * collect a transcript. The descriptor stays open for the run. `options` is
 * the run's trusted context: its checkout, and whether its project shows
 * commands (read once, here). Returns null on any failure: no live view is
 * ever worth a build.
 */
export function openLiveLog(root: string, runId: number, options: Partial<LiveRecorderOptions> = {},
  observed?: (records: LiveRecord[], offset: number, generation: string, final?: boolean) => void,
  review?: { adopting: boolean; cursor(gen: string): number; remember(gen: string, cursor: number): void }): LiveLog | null {
  let fd: number | undefined;
  let written = 0;
  try {
    const prior = review?.adopting ? openLiveTrusted(root, String(runId) + ".jsonl") : "missing";
    if (prior === "unavailable") return null;
    if (prior === "missing") {
      if (review?.adopting && options.keyState) {
        options.keyState.inKey = false;
        delete options.keyState.tail;
      }
      mkdirSync(liveDir(root), { recursive: true, mode: 0o700 });
      fd = openSync(liveLogPath(root, runId),
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
    } else {
      try {
        const cursor = review!.cursor(prior.gen);
        if (!cursor || prior.size <= 0 || prior.size >= LIVE_FILE_CAP) return null;
        const tail = Buffer.alloc(Math.min(128, prior.size));
        if (readSync(prior.fd, tail, 0, tail.length, prior.size - tail.length) !== tail.length ||
            tail.at(-1) !== 10 || tail.includes('"k":"cap"')) return null;
        fd = openSync(liveLogPath(root, runId), constants.O_WRONLY | constants.O_APPEND | constants.O_NONBLOCK | constants.O_NOFOLLOW);
        const file = fstatSync(fd, { bigint: true });
        if (generationOf(file, "records") !== "records:" + prior.gen || file.nlink !== 1n || Number(file.size) !== prior.size) {
          closeSync(fd);
          return null;
        }
        written = prior.size;
        // A clean handoff can resume prose. After a crash, assume the missing prefix opened a private key.
        if (options.keyState) options.keyState.inKey = cursor !== written + 1;
      } finally { closeSync(prior.fd); }
    }
  } catch {
    if (fd !== undefined) try { closeSync(fd); } catch { /* already gone */ }
    return null;
  }
  const recorderOptions = { review: !!review, base: options.base ?? null, commands: options.commands === true, ...(options.clock === undefined ? {} : { clock: options.clock }) };
  // The run's subagents go to their own file (live-children.ts), under the same captured answer; this file is unchanged
  // (the recorder only tells the subagents' side which step it wrote for each delegation).
  const children = createChildRecorder(recorderOptions);
  let generation: string;
  try { generation = generationOf(fstatSync(fd, { bigint: true }), "records"); }
  catch { try { closeSync(fd); } catch { /* already gone */ } return null; }
  const recorder = createLiveRecorder({ ...recorderOptions, sequenceStart: written,
    ...(options.keyState ? { keyState: options.keyState } : {}), ...(options.tasks ? { tasks: options.tasks } : {}),
    onStep: (...args) => children.parentStep(...args) });
  const childLog = childLogWriter(root, runId);
  let capped = false;
  let closed = false;

  const append = (record: LiveRecord): void => {
    if (closed || capped) return;
    const payload = Buffer.from(`${serializeLiveRecord(record)}\n`, "utf8");
    // The cap record is RESERVED inside the cap: whatever remains must still fit it.
    const capLine = `${serializeLiveRecord({ k: "cap", at: record.at })}\n`;
    if (written + payload.length + Buffer.byteLength(capLine, "utf8") > LIVE_FILE_CAP) {
      capped = true;
      if (written + Buffer.byteLength(capLine, "utf8") > LIVE_FILE_CAP) return;
      try {
        written += writeSync(fd, capLine);
      } catch {
        // Nothing to do: the file simply ends early.
      }
      return;
    }
    try {
      written += writeSync(fd, payload);
    } catch {
      closed = true; // a broken descriptor never breaks the run
      try {
        closeSync(fd);
      } catch {
        // already gone
      }
    }
  };

  if (!written && review) {
    try { review.remember(generation.slice("records:".length), 1); } catch { /* adoption will withhold the log */ }
  }
  if (!written) append({ k: "open", at: (options.clock ?? (() => new Date()))().toISOString(), detail: options.commands === true ? "commands" : "base" });
  return {
    note(words) {
      try {
        const line = safeProgress(words);
        if (line && options.clock) append({ k: "progress", at: options.clock().toISOString(), t: [line] });
      } catch { /* display only */ }
    },
    observe(event: Record<string, unknown>): void {
      try {
        const mine = recorder.observe(event);
        for (const record of mine) append(record);
        observed?.(mine, written, generation);
        if (!closed) { const before = childLog.due() ? children.checkpoint() : null; childLog.append(children.observe(event), before); }
      } catch {
        // Recording is observational; a malformed event records nothing.
      }
    },
    close(): void {
      if (closed) return;
      try {
        const final = recorder.end();
        for (const record of final) append(record);
        observed?.(final, written, generation, true);
      } catch {
        // the steps simply stay open in the file
      }
      try { const before = childLog.due() ? children.checkpoint() : null; childLog.append(children.end(), before); } catch { /* the subagents' steps stay open in theirs */ }
      childLog.close();
      const keys = options.keyState;
      if (review && !capped && !closed && keys && !keys.inKey && !keys.tail?.replaceAll("|", "")) {
        try { review.remember(generation.slice("records:".length), written + 1); } catch { /* resume conservatively */ }
      }
      closed = true;
      try {
        closeSync(fd);
      } catch {
        // already gone
      }
    },
  };
}

export type LiveFormat = "records" | "text";

export type LiveWindowRead =
  | {
      ok: true;
      /** Complete lines read from `from`: records (JSON lines) or legacy text. */
      text: string;
      nextOffset: number;
      eof: boolean;
      format: LiveFormat;
      /** Which file this offset belongs to: a client holding another resets. */
      gen: string;
    }
  | { ok: false; reason: "missing" | "replaced" | "unreadable" };

const READ_WINDOW = 64 * 1024;
const READ_LOOKAHEAD = 2 * 1024;
/** How far past an over-long line one read looks for its end; past it, the line is skipped up to there. */
const SKIP_SCAN = 64 * 1024 * 1024;

/** The live directory itself: a real directory, never a link to one. */
function liveDirIsReal(root: string): boolean {
  try {
    const stat = lstatSync(liveDir(root));
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function openForRead(path: string): { fd: number } | { missing: true } | { unreadable: true } {
  try {
    return { fd: openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { missing: true } : { unreadable: true };
  }
}

/** The line that stands in for one too long to read, in the file's own format. */
function cutLine(format: LiveFormat): string {
  return format === "records" ? `${serializeLiveRecord({ k: "cut", at: "" })}\n` : "[a line was too long to show]\n";
}

/**
 * Read the live file from a byte offset, returning only COMPLETE lines
 * (through the last LF in the window). The records file is read when it
 * exists, else the legacy text file. The descriptor is the authority:
 * opened O_NOFOLLOW | O_NONBLOCK inside a real live directory, proved a
 * regular file, measured and read through itself. A file smaller than the
 * offset was replaced — the caller resets, visibly, and `gen` names the file
 * so an offset is never reused against another one. A line longer than the
 * whole window is skipped through its end, so a reader never stalls.
 * `allowTail` (the final drain) returns the unterminated tail after
 * finalization. Legacy text is cleaned again on the way out.
 */
export function readLiveWindow(root: string, runId: number, from: number, allowTail = false, skipScan = SKIP_SCAN): LiveWindowRead {
  if (!Number.isSafeInteger(from) || from < 0) return { ok: false, reason: "unreadable" };
  if (!liveDirIsReal(root)) return { ok: false, reason: "missing" };
  let format: LiveFormat = "records";
  let opened = openForRead(liveLogPath(root, runId));
  if ("missing" in opened) {
    format = "text";
    opened = openForRead(legacyLiveLogPath(root, runId));
  }
  if ("missing" in opened) return { ok: false, reason: "missing" };
  if ("unreadable" in opened) return { ok: false, reason: "unreadable" };
  const fd = opened.fd;
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile()) return { ok: false, reason: "unreadable" };
    const gen = generationOf(stat, format);
    const size = Number(stat.size);
    if (size < from) return { ok: false, reason: "replaced" };
    const want = Math.min(size - from, READ_WINDOW + READ_LOOKAHEAD);
    const buffer = Buffer.alloc(want);
    let offset = 0;
    while (offset < want) {
      const read = readSync(fd, buffer, offset, want - offset, from + offset);
      if (read <= 0) break;
      offset += read;
    }
    const chunk = buffer.subarray(0, offset);
    const lastLf = chunk.lastIndexOf(0x0a);
    const eofReached = from + offset >= size;
    const out = (text: string, next: number, eof: boolean): LiveWindowRead => ({
      ok: true,
      // Raw: every reader cleans and redacts through liveWindowLines / liveWindowRecords, carrying the key state.
      text,
      nextOffset: next,
      eof,
      format,
      gen,
    });
    if (lastLf === -1) {
      if (allowTail && eofReached && offset > 0) return out(chunk.toString("utf8"), from + offset, true);
      // A whole window without an end of line: skip through its end (bounded), never stall on it.
      if (offset === READ_WINDOW + READ_LOOKAHEAD) {
        const scan = Buffer.alloc(64 * 1024);
        const limit = Math.min(size, from + skipScan);
        let at = from + offset;
        while (at < limit) {
          const read = readSync(fd, scan, 0, Math.min(scan.length, limit - at), at);
          if (read <= 0) break;
          const lf = scan.subarray(0, read).indexOf(0x0a);
          if (lf !== -1) return { ok: true, text: cutLine(format), nextOffset: at + lf + 1, eof: at + lf + 1 >= size, format, gen };
          at += read;
        }
        // No end within reach. A finished run's drain, or a line longer than any read looks, is cut where the
        // look stopped, so reading always moves on; a live run's line may still be being written, so it waits.
        if (allowTail || at >= from + skipScan) return { ok: true, text: cutLine(format), nextOffset: at, eof: at >= size, format, gen };
        return { ok: true, text: "", nextOffset: from, eof: false, format, gen };
      }
      return out("", from, eofReached && offset === 0);
    }
    if (allowTail && eofReached && lastLf + 1 < offset) return out(chunk.toString("utf8"), from + offset, true);
    const complete = chunk.subarray(0, lastLf + 1);
    return out(complete.toString("utf8"), from + lastLf + 1, from + lastLf + 1 >= size);
  } catch {
    return { ok: false, reason: "unreadable" };
  } finally {
    closeSync(fd);
  }
}

// A legacy caller (including repair handoff) can request detail with a boolean but has no viewer's permission.
export function liveWindowLines(read: { text: string; format: LiveFormat }, viewer: boolean | { commands: boolean }, keys: KeyState = { inKey: false }): string[] {
  if (read.format === "records") return projectLiveText(liveWindowRecords(read, typeof viewer === "object" && viewer.commands, keys));
  return cleanLegacy(read.text, keys).split("\n").filter(one => one !== "");
}

/** A window as records, whatever its format: an older plain file's lines become the agent's words. Command text and
 * output show only when the run's own captured answer (`commands`) is on. */
export function liveWindowRecords(read: { text: string; format: LiveFormat }, commands: boolean, keys: KeyState = { inKey: false }): LiveRecord[] {
  if (read.format === "records") return withholdCommands(parseLiveRecords(read.text, keys, commands), commands);
  return cleanLegacy(read.text, keys).split("\n").filter(one => one !== "").map(line => ({ k: "say" as const, at: "", t: [line] }));
}

/**
 * Enforce a run's captured "Show commands" answer on read: the file is build-writable, so an `open` record, a command
 * step's text or a step's output may say anything. With the answer off, every `open` reads the base tier, command steps
 * lose their text and steps lose their output. (The older plain-text format predates command detail and is unchanged.)
 */
export function withholdCommands(records: LiveRecord[], commands: boolean): LiveRecord[] {
  if (commands) return records;
  return records.map(record => {
    if (record.k === "open") return record.detail === "base" ? record : { ...record, detail: "base" as const };
    if (record.k === "step" && record.target !== undefined && (record.kind === "command" || (record.target !== HIDDEN_TARGET && !safeProgress(record.target)))) { const { target: _target, ...rest } = record; return rest; }
    if (record.k === "done" && record.out !== undefined) { const { out: _out, ...rest } = record; return rest; }
    return record;
  });
}

/** Legacy text lines, cleaned again on read: the file may have been altered after it was written. */
function cleanLegacy(text: string, keys: KeyState): string {
  const lines = text.split("\n");
  const ended = lines.length > 0 && lines[lines.length - 1] === "";
  if (ended) lines.pop();
  const shown = redactLiveLines(lines, keys);
  return ended ? `${shown.join("\n")}\n` : shown.join("\n");
}

type LiveSweepVerdict = {
  /** run id, or null when the name is not a run's file. */
  runId: number | null;
  fileName: string;
  /** The most a file of this name is ever written to (records, subagents, older text); null for a name we never write. */
  cap: number | null;
};

/**
 * Enumerate the live directory for the reconcile sweep: names only. Pure listing — the CALLER settles which runs are
 * finalized before it measures anything; this module only refuses to guess. Non-run names are reported with runId
 * null (orphans from nothing this plane wrote; aged on mtime like everything else).
 */
function listLiveFiles(root: string): LiveSweepVerdict[] {
  let names: string[];
  try {
    names = readdirSync(liveDir(root));
  } catch {
    return [];
  }
  // A sweep's private claim (QUARANTINE_PREFIX) is never listed: it is the sweep's own, and one it couldn't restore
  // stays for a person to look at rather than be aged out under a name nobody chose.
  return names.filter(name => !name.startsWith(QUARANTINE_PREFIX)).map(name => {
    const match = /^(\d{1,15})\.(jsonl|log|sub\.jsonl)$/.exec(name);
    // The writer stops at its cap and adds one last record; anything far past it is no file this plane wrote.
    const cap = match === null ? null : (match[2] === "sub.jsonl" ? LIVE_SUB_FILE_CAP : LIVE_FILE_CAP) + 64 * 1024;
    return { runId: match === null ? null : Number(match[1]), fileName: name, cap };
  });
}

/** Remove one live file, silently: a sweep never throws over display state. True when it is gone now. */
function removeLiveFile(root: string, fileName: string, unlink: (path: string) => void = unlinkSync): boolean {
  // The name comes from listLiveFiles' own readdir, never from user input.
  if (fileName.includes("/") || fileName.includes("\\") || fileName.includes("..")) return false;
  try {
    unlink(join(liveDir(root), fileName));
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

type SweepRun = { outcome: string | null; finishedAt: string | null };
/** The prefix of a sweep's private claim on a file it is about to remove (never a name a writer uses). */
const QUARANTINE_PREFIX = ".sweep-claim-";
/** What the sweep reads of the store: a run's state, and (production) the write lock run admission also takes. */
export type LiveSweepStore = { getRun(id: number): SweepRun | null; transact?<T>(body: () => T): T };
/** A file as measured once its run was settled finished (or it has no run): the identity a removal re-proves. */
type Measured = { fileName: string; runId: number | null; dev: number; ino: number; size: number; mtimeMs: number; bytes: number;
  /** A removal of it already failed this pass: it stays, counted, and is not tried again. */
  failed?: true };

/**
 * The reconcile sweep (arc 1 §2): ACTIVE runs are exempt ABSOLUTELY — the
 * transport's no-truncation assumption depends on it — and a run's files
 * (its records, its subagents' file, an older text file) go together, as one.
 * A run is settled finished (or absent) BEFORE its files are measured.
 * Finalized runs age from finished_at; orphans (no run row, or a name this
 * plane never writes) age from mtime. Among the finalized-or-orphan: a file
 * far past its own cap goes at once, then the day's retention, then the
 * 500-run bound, then the total byte limit, oldest first, until each limit is
 * really met or nothing eligible is left. Each removal re-proves, under the
 * store's write lock (the one run admission takes), that the run is still
 * not active and the file is the very one measured; otherwise it is kept. A
 * file that can't be removed stays counted and never stops the rest.
 */
export function sweepLiveLogs(
  store: LiveSweepStore,
  root: string,
  now: Date,
  io: {
    unlink?: (path: string) => void;
    lstat?: (path: string) => import("node:fs").Stats;
    /** Test seams: before a removal starts, and right after its run-state check (before the claim). */
    beforeRemove?: (fileName: string) => void;
    afterCheck?: (fileName: string) => void;
  } = {},
): { removed: string[] } {
  const removed: string[] = [];
  const settled = (runId: number | null): SweepRun | null | "active" | "unknown" => {
    if (runId === null) return null;
    try { const run = store.getRun(runId); return run !== null && run.outcome === null ? "active" : run; } catch { return "unknown"; }
  };
  const at = (name: string) => join(liveDir(root), name);
  const lstat = io.lstat ?? ((path: string) => lstatSync(path));
  /** A file as it is now: measured, confirmed gone (ENOENT only), or unknown (any other failure: never taken as gone). */
  const measure = (fileName: string, runId: number | null, path = at(fileName)): Measured | "gone" | "unknown" => {
    try {
      const stat = lstat(path);
      return { fileName, runId, dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, bytes: stat.isFile() ? stat.size : 0 };
    } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "gone" : "unknown"; }
  };
  const same = (a: Measured, b: Measured) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;
  /** The run is still not active, proved under the store's write lock (the one run admission takes) — and only that. */
  const stillSweepable = (runId: number | null): boolean => {
    const check = () => { const state = settled(runId); return state !== "active" && state !== "unknown"; };
    try { return store.transact === undefined ? check() : store.transact(check); } catch { return false; }
  };
  /** Put a claimed file back under its name without overwriting whatever may be there now. */
  const restore = (claim: string, fileName: string): void => {
    try { linkSync(at(claim), at(fileName)); unlinkSync(at(claim)); } catch { /* the name is taken: the claim stays, unlisted */ }
  };
  /**
   * Remove one measured file: its run still not active, then the name atomically claimed under a private name in the
   * live directory, then the claim proved to be the very file measured (dev, inode, size, mtime) and the run still not
   * active — and only then is the private claim deleted. A mismatch is put back without overwriting anything. The
   * store's lock covers the run-state checks only; the filesystem work runs outside it.
   */
  const remove = (file: Measured): boolean => {
    if (file.failed === true) return false;
    const done = (gone: boolean): boolean => { if (gone) removed.push(file.fileName); else file.failed = true; return gone; };
    io.beforeRemove?.(file.fileName);
    if (file.fileName.includes("/") || file.fileName.includes("..") || !stillSweepable(file.runId)) return done(false);
    io.afterCheck?.(file.fileName);
    const claim = `${QUARANTINE_PREFIX}${randomBytes(12).toString("hex")}`;
    try { renameSync(at(file.fileName), at(claim)); }
    catch (error) { return done((error as NodeJS.ErrnoException).code === "ENOENT"); }
    const claimed = measure(file.fileName, file.runId, at(claim));
    if (claimed === "gone") return done(true);
    if (claimed === "unknown" || !same(claimed, file) || !stillSweepable(file.runId)) { restore(claim, file.fileName); return done(false); }
    if (removeLiveFile(root, claim, io.unlink)) return done(true);
    restore(claim, file.fileName);
    return done(false);
  };
  // One group per finished run (keyed by id) or per orphan file, aged from the run's end or the file's mtime.
  const groups = new Map<string, { files: Measured[]; ageAnchorMs: number }>();
  // Settle every listed run first, then list again and measure: a file a run wrote (or grew) before it finished is
  // seen at its final size, and one its run created after the first listing is counted with it.
  const states = new Map<number, ReturnType<typeof settled>>();
  for (const entry of listLiveFiles(root)) if (entry.runId !== null && !states.has(entry.runId)) states.set(entry.runId, settled(entry.runId));
  for (const entry of listLiveFiles(root)) {
    // A run first seen in this listing waits for the next pass: it was never settled before its files were listed.
    if (entry.runId !== null && !states.has(entry.runId)) continue;
    const state = entry.runId === null ? null : states.get(entry.runId)!;
    if (state === "active" || state === "unknown") continue; // live, or unknown this pass: kept, never guessed
    // Measured only now, after the run is settled finished: its writer is done.
    const file = measure(entry.fileName, entry.runId);
    if (file === "gone" || file === "unknown") continue;
    if (entry.cap !== null && file.bytes > entry.cap && remove(file)) continue;
    const finished = state === null || state.finishedAt === null ? null : Date.parse(state.finishedAt);
    const anchor = finished === null || Number.isNaN(finished) ? file.mtimeMs : finished;
    const key = entry.runId === null ? `file:${entry.fileName}` : `run:${entry.runId}`;
    const group = groups.get(key) ?? { files: [], ageAnchorMs: anchor };
    group.files.push(file);
    group.ageAnchorMs = Math.min(group.ageAnchorMs, anchor);
    groups.set(key, group);
  }
  /** Remove a group's files; what can't be removed stays in it (and in every count after). True when it's empty. */
  const removeGroup = (group: { files: Measured[] }): boolean => {
    group.files = group.files.filter(file => !remove(file));
    return group.files.length === 0;
  };
  const cutoff = now.getTime() - LIVE_RETAIN_MS;
  let kept = [...groups.values()].sort((a, b) => a.ageAnchorMs - b.ageAnchorMs).filter(group => group.ageAnchorMs > cutoff || !removeGroup(group));
  // Oldest-first beyond the bound, continuing past any that can't go — still never touching an active run.
  let excess = kept.length - LIVE_FILE_BOUND;
  kept = kept.filter(group => excess <= 0 || !removeGroup(group) || (excess -= 1, false));
  // Then the total, oldest first, counting only what is really still there.
  const bytesOf = (group: { files: Measured[] }) => group.files.reduce((sum, file) => sum + file.bytes, 0);
  let total = kept.reduce((sum, group) => sum + bytesOf(group), 0);
  for (const group of kept) {
    if (total <= LIVE_TOTAL_BYTES) break;
    const before = bytesOf(group);
    removeGroup(group);
    total -= before - bytesOf(group);
  }
  return { removed };
}
