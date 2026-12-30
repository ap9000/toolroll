/**
 * Reading a run's own live file for the Agents view's tiles (docs/plans/agents-view.md §2.3, N1): through the checked
 * opener, one bounded window per request, from a sealed cursor — or, with none, from the start of a small file or
 * the last 256 KiB of a large one. The run's own file has no checkpoints (its format is unchanged), so a read that
 * starts mid-file can't know whether it starts inside a key block: it reads as if inside one until an END marker or
 * 64 KiB of text pass, and a line that can't be read puts it back in that state. Every record is re-checked and
 * re-redacted (live-records.ts parseLiveRecord) and read under the run's own captured "Show commands" answer.
 */
import { createHash } from "node:crypto";
import { closeSync } from "node:fs";
import { LIVE_FILE_CAP, withholdCommands } from "./live.js";
import { CURSOR_CAP, openCursor, sealCursor, UNKNOWN_KEY_BYTES } from "./live-children-read.js";
import { bytesBefore, type LiveOpened, nextLineStart, openLiveTrusted, READ_WINDOW, readLinesBack, readLiveLines, SCAN_BUDGET } from "./live-open.js";
import { liveLineText, parseLiveRecord, validKeyTail, type KeyState, type LiveRecord } from "./live-records.js";

type MainState = { run: number; gen: string; mark: string; off: number; skipping: boolean; inKey: boolean; tail: string; unknown: number };

export type MainWindow =
  | { ok: true; records: LiveRecord[]; cursor: string; restarted: boolean; earlier: boolean; quarantined: number; skipped: number; more: boolean }
  | { ok: false; reason: "missing" | "unavailable" };

/** The state a cursor carries, while the file still is the one it was read from, up to there. */
function unseal(cursor: string, key: Buffer, run: number, { fd, gen, size }: LiveOpened): MainState | null {
  if (cursor.length > CURSOR_CAP) return null;
  const raw = openCursor(cursor, key);
  if (raw === null || raw["run"] !== run || raw["gen"] !== gen) return null;
  const { off, skipping, inKey, tail, unknown } = raw;
  if (!Number.isSafeInteger(off) || (off as number) < 0 || typeof skipping !== "boolean" || typeof inKey !== "boolean") return null;
  if (typeof tail !== "string" || !validKeyTail(tail) || !Number.isSafeInteger(unknown) || (unknown as number) < 0 || (unknown as number) > UNKNOWN_KEY_BYTES) return null;
  const mark = (off as number) > size ? "" : markAt(fd, gen, off as number);
  if (mark === "" || raw["mark"] !== mark) return null;
  return { run, gen, mark, off: off as number, skipping, inKey, tail, unknown: unknown as number };
}

/** The bytes of text a record line carries (its words or output, as written): what uncertainty runs down by. */
function rawText(line: string): number {
  try {
    const record = JSON.parse(line) as Record<string, unknown>;
    const lines = record["k"] === "say" || record["k"] === "reviewer" ? record["t"] : record["k"] === "done" ? record["out"] : undefined;
    return Array.isArray(lines) ? lines.reduce((sum: number, one) => sum + (typeof one === "string" ? Buffer.byteLength(one, "utf8") : 0), 0) : 0;
  } catch { return 0; }
}

/** One line under the reader's key state, which it moves on. Null: it can't be read, so what it did to a block is unknown. */
function take(state: MainState, text: string, commands: boolean): LiveRecord | null {
  const keys: KeyState = { inKey: state.inKey || state.unknown > 0, tail: state.tail };
  const parsed = parseLiveRecord(text, keys, commands);
  if (parsed === null) { state.unknown = UNKNOWN_KEY_BYTES; return null; }
  // `inKey` is a block actually seen open (only a valid END ends it); `unknown` is uncertainty, which also runs
  // down by the text the record actually carried.
  // With nothing uncertain the reading above started from that same state, so it is that answer already.
  let observed = keys;
  if (state.unknown > 0) {
    observed = { inKey: state.inKey, tail: state.tail };
    parseLiveRecord(text, observed, commands);
  }
  state.inKey = keys.inKey ? observed.inKey : false;
  state.unknown = keys.inKey ? Math.max(0, state.unknown - rawText(text)) : 0;
  state.tail = keys.tail ?? "";
  return parsed;
}

/** What tells a file as it was read up to `to` from another one, or from the same one cut or written over: which file it is,
 * how it begins (its first record says when it was opened), and its bytes just before there. */
const markAt = (fd: number, gen: string, to: number): string =>
  createHash("sha256").update(gen).update("\0").update(bytesBefore(fd, Math.min(to, 512), 512)).update("\0").update(bytesBefore(fd, to, 4_096)).digest("hex").slice(0, 16);

/** A run's own file at each of these offsets (null: its end), read from one opening: how far that is, and its mark there.
 * The mark is "" where the file no longer reaches. */
export function mainLogMarks(root: string, runId: number, offsets: readonly (number | null)[]): { to: number; mark: string }[] | "missing" | "unavailable" {
  const opened = openLiveTrusted(root, `${Math.trunc(runId)}.jsonl`);
  if (typeof opened === "string") return opened;
  try {
    if (opened.size > LIVE_FILE_CAP + READ_WINDOW) return "unavailable";
    return offsets.map(one => { const to = one ?? opened.size; return { to, mark: to > opened.size ? "" : markAt(opened.fd, opened.gen, to) }; });
  } catch { return "unavailable"; } finally { closeSync(opened.fd); }
}

/** Lets other work run between two windows of a long file. */
export const breathe = () => new Promise<void>(resolve => { setImmediate(resolve); });

/**
 * Where a read of about the last `reach` bytes before `to` can begin knowing whether it is inside a key block, without
 * reading what came before: a cursor for readMainWindow and its offset. It goes back over earlier lines until
 * UNKNOWN_KEY_BYTES of text have passed, the rule every read that starts mid-file follows, and runs only the lines that
 * carry text through the reader.
 *
 * `budget` is what the caller may still read, over all the files it asks about: that end of the file and going back before
 * it are both counted down here.
 * "far": it ran out first, as in a long log of steps without a word, or a line fills all of that end. Nothing about the
 * key state is guessed then: only a reading from the file's start knows it.
 */
export async function mainTailStart(root: string, runId: number, { to: end, reach }: { to: number; reach: number }, options: { key: Buffer; commands: boolean }, budget: { bytes: number }):
  Promise<{ ok: true; cursor: string; off: number } | { ok: false; reason: "missing" | "unavailable" | "far" }> {
  const opened = openLiveTrusted(root, `${Math.trunc(runId)}.jsonl`);
  if (opened === "missing" || opened === "unavailable") return { ok: false, reason: opened };
  try {
    // The same limit as a read from the start: a file past it isn't one the recorder left whole.
    if (opened.size > LIVE_FILE_CAP + READ_WINDOW || opened.size < end) return { ok: false, reason: "unavailable" };
    if (budget.bytes < reach) return { ok: false, reason: "far" };
    budget.bytes -= reach;
    const off = nextLineStart(opened.fd, end, Math.max(0, end - reach));
    if (off === null || off >= end) return { ok: false, reason: "far" };
    const texts: string[] = [];
    let weight = 0, to = off, readable = true;
    while (to > 0 && readable && weight < UNKNOWN_KEY_BYTES) {
      const cost = Math.min(to, READ_WINDOW);
      if (budget.bytes < cost) return { ok: false, reason: "far" };
      budget.bytes -= cost;
      const back = readLinesBack(opened.fd, to);
      readable = back.lines.length > 0;
      for (let index = back.lines.length - 1; index >= 0 && readable && weight < UNKNOWN_KEY_BYTES; index -= 1) {
        const line = liveLineText(back.lines[index]!);
        // Nothing before an unreadable line helps: from there on a reading of the whole file is as uncertain.
        if (line === null) { readable = false; break; }
        if (line.text > 0) { texts.push(back.lines[index]!); weight += line.text; }
      }
      to = back.start;
      await breathe();
    }
    const fromStart = to === 0 && readable && weight < UNKNOWN_KEY_BYTES;
    const state: MainState = { run: runId, gen: opened.gen, mark: markAt(opened.fd, opened.gen, off), off, skipping: false, inKey: false, tail: "", unknown: fromStart ? 0 : UNKNOWN_KEY_BYTES };
    for (const text of texts.reverse()) take(state, text, options.commands);
    return { ok: true, cursor: sealCursor(state, options.key), off };
  } catch {
    return { ok: false, reason: "unavailable" };
  } finally {
    closeSync(opened.fd);
  }
}

/** One window of a run's own live file. `commands` is the run's own captured answer (store.ts runLiveCommands). */
export function readMainWindow(root: string, runId: number, cursor: string | null, options: { key: Buffer; commands: boolean;
  /** Begin a first read at the file's start whatever its size (its key state is known there). */
  fromStart?: boolean;
  /** Read as if the file ended here. */
  until?: number;
  /** Each record as shown, with the offset just past its line: a place that stays the same as the file grows. */
  placed?: (record: LiveRecord, end: number) => void }): MainWindow {
  const opened = openLiveTrusted(root, `${Math.trunc(runId)}.jsonl`);
  if (opened === "missing" || opened === "unavailable") return { ok: false, reason: opened };
  try {
    if (options.fromStart && opened.size > LIVE_FILE_CAP + READ_WINDOW) return { ok: false, reason: "unavailable" };
    const size = Math.min(opened.size, options.until ?? opened.size);
    let state = cursor === null ? null : unseal(cursor, options.key, runId, opened);
    const restarted = cursor !== null && state === null;
    let earlier = false;
    if (state === null) {
      // A small file from its start (its state is known there); a large one from its last 256 KiB, key state unknown.
      earlier = !options.fromStart && size > SCAN_BUDGET;
      state = earlier
        ? { run: runId, gen: opened.gen, mark: "", off: size - SCAN_BUDGET, skipping: true, inKey: false, tail: "", unknown: UNKNOWN_KEY_BYTES }
        : { run: runId, gen: opened.gen, mark: "", off: 0, skipping: false, inKey: false, tail: "", unknown: 0 };
    }
    const from = state.off;
    const read = readLiveLines(opened.fd, size, state.off, state.skipping);
    if (read.skipped > 0) state.unknown = UNKNOWN_KEY_BYTES;
    const records: LiveRecord[] = [];
    let quarantined = 0;
    for (const line of read.lines) {
      const parsed = take(state, line.text, options.commands);
      if (parsed === null) { quarantined += 1; continue; }
      if ((parsed.k === "say" || parsed.k === "reviewer") && parsed.t.length === 0) continue; // all inside a key block
      const shown = withholdCommands([parsed], options.commands);
      records.push(...shown);
      for (const one of shown) options.placed?.(one, line.end);
    }
    state.off = read.next;
    state.mark = markAt(opened.fd, opened.gen, state.off);
    state.skipping = read.skipping;
    const more = read.next < size && read.next > from && (read.skipping || size - from > READ_WINDOW);
    return { ok: true, records, cursor: sealCursor(state, options.key), restarted, earlier, quarantined, skipped: read.skipped, more };
  } catch {
    return { ok: false, reason: "unavailable" };
  } finally {
    closeSync(opened.fd);
  }
}
