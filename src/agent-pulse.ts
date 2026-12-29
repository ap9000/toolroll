/**
 * The Agents board on the build's existing minute pulse (agent-board.ts):
 * the agent's status file, the live transcript's size, the changed-file
 * count, shared files and the four-minute Stuck mark. No model and no tokens: files the
 * plane already owns, read with the same discipline as every protocol file.
 *
 * The status file is the agent's: one JSON object per line, appended.
 *   {"status":"working","note":"…"}
 *   {"status":"needs-decision","key":"short-key","question":"…"}
 *   {"status":"blocked","note":"…"}
 *   {"status":"done","note":"…"}
 * It is read forward from a saved offset, only through complete lines, never
 * past its caps, opened O_NOFOLLOW as a regular file; a line that is not one
 * of these shapes is skipped, and every word goes through the live view's
 * sanitizer (a credential-shaped line is replaced whole).
 */
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentNowForRun, attemptKeyOf, readNow, recordAgentTurn, ingestStatus, markStuck, noteDiff, noteTranscript, NOTE_MAX, pageQuestions, QUESTION_KEY, QUESTION_MAX, QUESTIONS_OPEN_MAX, QUESTIONS_PER_ATTEMPT, type StatusIngest, type StatusLine } from "./agent-board.js";
import { readVerifiedArtifact } from "./evidence.js";
import { ACTIVITY_WORDS, shorten, stepLine } from "./activity-line.js";
import { createLiveRecorder, type LiveRecorderOptions, type LiveRecord, CHECKLIST_CAP, safeProgress, validKeyTail, type KeyState, type LiveChecklistItem } from "./live-records.js";
import { LIVE_FILE_CAP, openLiveLog, type LiveLog, legacyLiveLogPath, liveLogPath, liveWindowRecords, readLiveWindow } from "./live.js";
import { noteBranchFiles } from "./file-overlap.js";
import { observeWorktree, parseBaseTreeSnapshot, PEEK_LIMITS, type BaseTreeEntry } from "./peek.js";
import { runLiveCommands, type Store } from "./store.js";

/** The whole file may grow this far; past it, nothing more is read. */
const STATUS_FILE_CAP = 256 * 1024;
/** At most this much is read per beat. */
const STATUS_WINDOW = 64 * 1024;
/** A line longer than this is skipped, never cut. */
const STATUS_LINE_CAP = 4 * 1024;

/** One status line, strictly: a known status and its fields, or null. */
export function parseStatusLine(line: string, commands = false): StatusLine | null {
  if (line.trim() === "" || Buffer.byteLength(line, "utf8") > STATUS_LINE_CAP) return null;
  let value: unknown;
  try { value = JSON.parse(line); } catch { return null; }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const status = record["status"];
  if (status === "needs-decision") {
    const key = typeof record["key"] === "string" ? record["key"].trim().toLowerCase() : "";
    const question = safeProgress(record["question"], false, QUESTION_MAX) || null;
    return QUESTION_KEY.test(key) && question !== null ? { status, key, question } : null;
  }
  const raw = record["note"];
  const note = safeProgress(raw, false, NOTE_MAX) || (typeof raw === "string" && raw.trim() ? "[a credential-shaped line was redacted]" : null);
  if (status === "working") {
    const intent = safeProgress(record["intent"], commands);
    const item = record["item"];
    return { status, note, ...(intent ? { intent } : {}),
      ...(typeof item === "number" && Number.isInteger(item) && item >= 1 && item <= CHECKLIST_CAP ? { item } : {}) };
  }
  if (status === "blocked") {
    const on = record["on"];
    return { status, note, ...(on === "human" || on === "credential" || on === "dependency" || on === "tool" || on === "other" ? { on } : {}) };
  }
  if (status === "done") return { status, note };
  return null;
}

export type StatusRead = { ok: true; read: StatusIngest } | { ok: false; reason: "missing" | "replaced" | "unreadable" | "full" };

/** The complete lines after `from`, and where the next read starts. */
export function readStatusFile(path: string, from: number, commands = false): StatusRead {
  if (!Number.isSafeInteger(from) || from < 0) return { ok: false, reason: "unreadable" };
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    return { ok: false, reason: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable" };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { ok: false, reason: "unreadable" };
    const size = Math.min(Number(stat.size), STATUS_FILE_CAP);
    if (Number(stat.size) < from) return { ok: false, reason: "replaced" };
    if (from >= STATUS_FILE_CAP) return { ok: false, reason: "full" };
    const want = Math.min(size - from, STATUS_WINDOW);
    if (want <= 0) return { ok: true, read: { lines: [], nextOffset: from } };
    const buffer = Buffer.alloc(want);
    let got = 0;
    while (got < want) {
      const read = readSync(fd, buffer, got, want - got, from + got);
      if (read <= 0) break;
      got += read;
    }
    const chunk = buffer.subarray(0, got);
    const lastLf = chunk.lastIndexOf(0x0a);
    if (lastLf === -1) {
      // One line longer than the whole window is never going to parse: step past it.
      return { ok: true, read: { lines: [], nextOffset: got >= STATUS_WINDOW ? from + got : from } };
    }
    const lines = chunk.subarray(0, lastLf).toString("utf8").split("\n").map(line => parseStatusLine(line, commands)).filter((one): one is StatusLine => one !== null);
    return { ok: true, read: { lines, nextOffset: from + lastLf + 1 } };
  } catch {
    return { ok: false, reason: "unreadable" };
  } finally {
    closeSync(fd);
  }
}

/** Create the attempt's empty status file (created here, never adopted); null when it cannot be. */
export function openStatusFile(worktree: string, name: string): string | null {
  const path = join(worktree, name);
  try {
    writeFileSync(path, "", { flag: "wx", mode: 0o600 });
    return path;
  } catch {
    return null;
  }
}

export function removeStatusFile(path: string | null): void {
  if (path === null) return;
  try { unlinkSync(path); } catch { /* already gone */ }
}

/** The brief's few lines: where to write, what each status means, and how a reply arrives. */
export function statusBrief(name: string, steerFolder: string | null, milestones = false): string {
  return [
    "",
    "While you work, a live log for the person watching:",
    `- Append one JSON object per line to ${name} in the worktree root. Never rewrite or delete it; it is never committed.`,
    "  It never ends your run, whatever its status says: only the result file does.",
    '  {"status":"working","note":"<what you are doing and why, at most 120 characters>","intent":"<optional: why>","item":<optional: checklist number>}',
    ...(milestones ? ['  {"status":"milestone","id":"<exact id>","state":"current" | "completed" | "blocked","note":"<optional>"} when a plan milestone above changes'] : []),
    '  {"status":"needs-decision","key":"<short-key>","question":"<one question a person must answer>"}',
    '  {"status":"blocked","note":"<what stops you>","on":"human" | "credential" | "dependency" | "tool" | "other"}',
    '  {"status":"done","note":"<one-line outcome>"}',
    "- Report blockers and decisions immediately. Never include commands or secrets, and skip command narration.",
    "- If you have a todo tool, list 3 to 8 checkable outcomes in it before editing, keep exactly one in progress, and mark done only when true. Without one, this log is enough; do not look for one or report it.",
    "- Add intent and item before a step over a minute or a change of direction. Announce silences over five minutes first.",
    "- Give each helper a one-line job and finish condition, then report its result or failure.",
    "- After three identical attempts, stop and report blocked with what you tried and suspect.",
    "- Use needs-decision only for a real judgement call inside the agreed scope; a key is lowercase letters, digits and",
    "  hyphens, at most 40 characters, and is asked once. Keep working on anything that does not depend on the answer.",
    `  At most ${QUESTIONS_OPEN_MAX} questions can be open at once, and ${QUESTIONS_PER_ATTEMPT} in all; any more reach no one.`,
    steerFolder === null
      ? "- A reply cannot reach this attempt while it runs; if the answer is required to finish, park instead."
      : `- A reply arrives as a note in ${steerFolder}/ that begins 'Reply to your question "<short-key>"'.`,
    "",
  ].join("\n");
}

type BaseEntries = readonly BaseTreeEntry[];

/** The run's verified base snapshot, as the live peek reads it; null when it was not captured cleanly. */
function baseEntriesOf(store: Store, root: string, run: number, expected?: { repo: string; base: string }): BaseEntries | null {
  const artifact = store.artifactsFor(run).find(one => one.kind === "base-tree");
  if (artifact === undefined || artifact.captureStatus !== "ok" || artifact.truncated) return null;
  const read = readVerifiedArtifact(root, artifact);
  if (!read.ok) return null;
  const snapshot = parseBaseTreeSnapshot(read.content.toString("utf8"));
  if (!snapshot || snapshot.run !== run || (expected && (snapshot.repo !== expected.repo || snapshot.base !== expected.base))) return null;
  return snapshot.entries;
}

/** What a look at the checkout found: changed, deleted and new files together; null when it could not look. */
async function changedFiles(worktree: string, base: BaseEntries) {
  const seen = await observeWorktree(worktree, base, { ...PEEK_LIMITS, deadlineMs: 1_500 });
  if (!seen.ok) return null;
  const tracked = seen.rows.filter(one => one.kind === "changed" || one.kind === "deleted");
  return { count: tracked.length + seen.newPaths.length,
    files: [...tracked.filter(one => one.detail !== "could not be read just now").map(one => one.path), ...seen.newPaths] };
}

export type AgentPulseState = {
  run: number; attemptKey: string; root: string; worktree: string;
  /** The status file, or null when this attempt has none. */
  status: string | null;
  base: BaseEntries | null | undefined;
  looking: boolean;
  earlierBase?: { task: string; repo: string; base: string };
  tasks?: LiveRecorderOptions["tasks"];
  flush?: () => void;
};

/** A resumed branch may already contain changes. Reuse its family's verified starting tree when available. */
export function startBranchWatch(store: Store, state: AgentPulseState, task: string, repo: string, base: string, head: string, now: Date): void {
  if (base !== head) state.earlierBase = { task, repo, base };
  try { noteBranchFiles(store, state.run, state.attemptKey, [], now); } catch { /* advisory, retry on the first pulse */ }
}

function earlierEntries(store: Store, state: AgentPulseState): BaseEntries | null {
  const earlier = state.earlierBase;
  if (!earlier) return null;
  const family = store.revisionAncestryStatus(earlier.task);
  if (family.problem) return null;
  const prior = store.handle.prepare(`SELECT r.id FROM task_ref t JOIN run r ON r.task_ref=t.id
    WHERE t.backend='built-in' AND t.repo=? AND t.external_id IN (SELECT value FROM json_each(?))
      AND r.role='builder' AND r.base_revision=? AND r.id<? ORDER BY r.id LIMIT 1`)
    .get(earlier.repo, JSON.stringify(family.chain), earlier.base, state.run);
  return prior ? baseEntriesOf(store, state.root, Number(prior["id"]), earlier) : null;
}

// The checkpoint survives adoption. Editing a different item must not restart the current step.
function stepClock(items: LiveChecklistItem[], started?: string, tasks?: LiveRecorderOptions["tasks"]) {
  const identity = (plan: LiveChecklistItem[]) => {
    const index = plan.findIndex(item => item.status === "active");
    const item = plan[index];
    if (!item) return null;
    // TaskUpdate edits the same bound object. A replacement list has only its item names.
    const bound = tasks?.items[index];
    if (bound && bound.text === item.text && bound.status === item.status && Array.from(tasks.ids.values()).includes(bound)) return bound;
    return plan.some((other, i) => i !== index && other.text === item.text) ? undefined : item.text;
  };
  let active = identity(items);
  return (next: LiveChecklistItem[], at: string) => {
    const current = identity(next);
    if (current == null || active === undefined) started = undefined;
    else if (current !== active) started = at;
    active = current;
    return started;
  };
}

type LiveCursor = { activeStepAt?: string | undefined; gen: string; keys: KeyState; ids?: [string, number][] };
type Step = Extract<LiveRecord, { k: "step" }>;

function cursorOf(raw: unknown): LiveCursor | null {
  try {
    const c = JSON.parse(String(raw));
    if (typeof c?.gen !== "string" || typeof c.keys?.inKey !== "boolean" ||
        (c.keys.tail !== undefined && (typeof c.keys.tail !== "string" || !validKeyTail(c.keys.tail)))) return null;
    if (c.ids && (!Array.isArray(c.ids) || c.ids.length > CHECKLIST_CAP || !c.ids.every((pair: unknown) =>
      Array.isArray(pair) && typeof pair[0] === "string" && pair[0].length > 0 && safeProgress(pair[0], false, 200) === pair[0] && Number.isInteger(pair[1]) && pair[1] >= 0 && pair[1] < CHECKLIST_CAP))) return null;
    return c;
  } catch { return null; }
}

function planJson(items: LiveChecklistItem[], commands: boolean): string {
  const bounded = items.map(item => ({ status: item.status, text: safeProgress(item.text, commands) || "Plan item" }));
  while (Buffer.byteLength(JSON.stringify(bounded)) > 2048) {
    for (const item of bounded) if (item.text.length > 4) item.text = shorten(item.text, Math.floor(item.text.length / 2));
  }
  return JSON.stringify(bounded);
}

function stepText(step: Step): string {
  const word = ACTIVITY_WORDS[step.kind]!;
  if (step.kind === "plan" || step.kind === "command" || !safeProgress(step.target)) return word;
  return safeProgress(stepLine(step)) || word;
}

function snapshot(store: Store, state: AgentPulseState, now?: Date) {
  const row = store.handle.prepare(`SELECT n.* FROM run r JOIN agent_now n
    ON n.task_ref=r.task_ref AND n.run=r.id AND n.attempt_key=r.attempt_key
    WHERE r.id=? AND r.attempt_key=?`).get(state.run, state.attemptKey);
  if (!row) return null;
  const cursor = cursorOf(row["live_cursor"]);
  const saved = readNow(row);
  return {
    saved, cursor, commands: runLiveCommands(store, state.run, now),
    offset: Number(row["live_offset"] ?? 0),
    damaged: row["live_cursor"] !== null && !cursor,
    save(offset: number, next: LiveCursor, items: LiveChecklistItem[], planAt: string | null, step: Step | undefined, reset = false) {
      const plan = planAt ? planJson(items, runLiveCommands(store, state.run, now)) : null;
      const token = JSON.stringify(next);
      const moved = store.handle.prepare(`UPDATE agent_now SET live_offset=?, live_cursor=?, plan_json=?, plan_at=?, step_text=?, step_at=?,
          transcript_at=max(transcript_at, coalesce(?, '')), stuck_at=CASE WHEN ? > transcript_at THEN NULL ELSE stuck_at END
        WHERE task_ref=? AND run=? AND attempt_key=? AND live_offset IS ? AND live_cursor IS ?`)
        .run(offset, token, plan, planAt, step ? stepText(step) : reset ? null : saved.stepText,
          step?.at ?? (reset ? null : saved.stepAt), step?.at ?? null, step?.at ?? null, saved.taskRef, state.run, state.attemptKey, row["live_offset"], row["live_cursor"]).changes > 0;
      if (moved) { row["live_offset"] = offset; row["live_cursor"] = token; }
      return moved;
    },
  };
}

/** Recovery and legacy writers only. A normal beat takes three windows. At handoff and exit the
 * 4 MiB writer cap fits in 128 windows even if the last line straddles each boundary. */
function foldLive(store: Store, state: AgentPulseState, drain: boolean, now?: Date): void {
  if (state.flush) return state.flush();
  const previous = snapshot(store, state, now);
  if (!previous || previous.damaged || previous.cursor?.gen.startsWith("adopted:")) return;
  let { offset, cursor } = previous;
  let { plan, planAt } = previous.saved;
  let stamp = stepClock(plan, previous.saved.activeStepAt);
  let step: Step | undefined, reset = false;
  for (let i = 0; i < (drain ? 128 : 3) && offset < LIVE_FILE_CAP; i++) {
    const win = readLiveWindow(state.root, state.run, offset, false, 128 * 1024);
    if (!win.ok && win.reason !== "replaced") return;
    if (!win.ok || (cursor && cursor.gen !== win.gen)) {
      if (i !== 0) return;
      reset = true;
      cursor = null;
      offset = 0;
      plan = [];
      planAt = null;
      stamp = stepClock([]);
      continue;
    }
    cursor ??= { gen: win.gen, keys: { inKey: false } };
    if (win.nextOffset === offset) break;
    for (const record of liveWindowRecords(win, previous.commands, cursor.keys)) {
      if (record.k !== "step") continue;
      step = record;
      if (record.checklist) {
        cursor.activeStepAt = stamp(record.checklist, record.at);
        plan = record.checklist;
        planAt = record.at;
        delete cursor.ids; // A file-only replacement cannot inherit another plan's bindings.
      }
    }
    offset = win.nextOffset;
    if (win.eof) break;
  }
  if (cursor && (reset || offset !== previous.offset)) previous.save(offset, cursor, plan, planAt, step, reset);
}

/** Only the recorder has the provider IDs. Checkpoint its complete plan at the byte position of
 * that same event, including result-only IDs. An adopter never reopens the earlier writer's file. */
export function builderLog(store: Store, state: AgentPulseState, options: LiveRecorderOptions, adopting: boolean): LiveLog | null {
  try {
    const claim = (at: Date) => recordAgentTurn(store, { run: state.run, attemptKey: state.attemptKey, state: "busy", at });
    if (adopting) {
      if (!agentNowForRun(store, state.run, state.attemptKey)) claim(options.clock?.() ?? new Date());
      foldLive(store, state, true, options.clock?.());
    }
    const initial = snapshot(store, state, options.clock?.());
    const saved = initial?.saved;
    const tasks: NonNullable<LiveRecorderOptions["tasks"]> = { items: saved?.plan ?? [], ids: new Map() };
    state.tasks = tasks;
    for (const [id, i] of initial?.cursor?.ids ?? []) if (tasks.items[i]) tasks.ids.set(id, tasks.items[i]);
    if (saved?.intentText && saved.intentAt) tasks.intent = { text: saved.intentText, at: Date.parse(saved.intentAt), ...(saved.intentItem ? { item: saved.intentItem } : {}) };
    let planAt = saved?.planAt ?? null;
    let activeStepAt = saved?.activeStepAt;
    const stamp = stepClock(tasks.items, activeStepAt, tasks);
    let previous = initial, retired = !adopting && !!initial?.cursor;
    let offset = initial?.offset ?? 0, gen = adopting ? "adopted:" + randomUUID() : "", step: Step | undefined;
    const keys = initial?.cursor?.keys ?? { inKey: false };
    let dirty = adopting, retry = 0, nextWrite = 0, bound = tasks.ids.size;
    const flush = () => {
      if (retired || !dirty || Date.now() < retry) return;
      try {
        if (!previous && step) {
          previous = snapshot(store, state, options.clock?.());
          if (!previous && claim(new Date(step.at))) previous = snapshot(store, state, options.clock?.());
          if (previous?.cursor) previous = null; // Another recorder got there first.
        }
        if (!previous) { retired = true; return; }
        const ids: [string, number][] = Array.from(tasks.ids, ([id, item]) => [id, tasks.items.indexOf(item)]);
        retired = !previous.save(offset, { gen, keys, ids, activeStepAt }, tasks.items, planAt, step);
        dirty = false;
        if (step) nextWrite = Date.parse(step.at) + 5000;
      } catch { retry = Date.now() + 5000; }
    };
    const observe = (records: LiveRecord[], written: number, generation: string, final = false) => {
      if (retired) return;
      let changed = bound !== tasks.ids.size, moved = changed;
      for (const record of records) if (record.k === "step") {
        step = record;
        moved = true;
        if (record.checklist) { activeStepAt = stamp(record.checklist, record.at); planAt = record.at; changed = true; }
      }
      if (moved) {
        dirty = true;
        offset = written;
        gen = generation;
        bound = tasks.ids.size;
        if (changed || (step && Date.parse(step.at) >= nextWrite)) flush();
      }
      if (final) flush();
    };
    const context = { ...options, tasks, keyState: keys };
    if (!adopting) {
      const log = openLiveLog(state.root, state.run, context, observe);
      if (log) state.flush = flush;
      return log;
    }
    state.flush = flush;
    flush();
    const recorder = createLiveRecorder(context);
    return {
      observe(event) { try { observe(recorder.observe(event), offset, gen); } catch { /* display only */ } },
      close() { try { observe(recorder.end(), offset, gen, true); } catch { /* display only */ } },
    };
  } catch { return null; }
}

export function taskLog(store: Store, root: string, run: number, options: LiveRecorderOptions, adopting: boolean) {
  try {
    const attemptKey = attemptKeyOf(store, run);
    if (attemptKey) return builderLog(store, { run, attemptKey, root, worktree: "", status: null, base: null, looking: true }, options, adopting);
  } catch { /* the log still works without a snapshot */ }
  return openLiveLog(root, run, options);
}

/**
 * One beat for the board. Each part is its own fail-soft step: a status file
 * that cannot be read, or a checkout that cannot be looked at, costs only
 * its own line on the board, never the build.
 */
export function pulseAgentBoard(store: Store, state: AgentPulseState, now: Date, drain = false): void {
  try {
    // The records file every run writes now, else a legacy text file.
    let bytes: number;
    try { bytes = statSync(liveLogPath(state.root, state.run)).size; } catch { bytes = statSync(legacyLiveLogPath(state.root, state.run)).size; }
    noteTranscript(store, state.run, state.attemptKey, bytes, now);
  } catch { /* no live log: the activity row still counts */ }
  try { foldLive(store, state, drain, now); } catch { /* retry the same cursor next beat */ }
  if (state.status !== null) {
    try {
      const from = store.handle.prepare("SELECT status_offset FROM agent_now WHERE run = ? AND attempt_key = ?").get(state.run, state.attemptKey);
      if (from !== undefined) {
        const read = readStatusFile(state.status, Number(from["status_offset"] ?? 0), runLiveCommands(store, state.run, now));
        if (read.ok) {
          const { moved } = ingestStatus(store, state.run, state.attemptKey, read.read, now);
          if (moved && state.tasks) for (const line of read.read.lines) {
            if (line.status === "working" && line.intent) state.tasks.intent = { text: line.intent, at: now.getTime(), ...(line.item ? { item: line.item } : {}) };
            else if (line.status === "blocked" || line.status === "done") delete state.tasks.intent;
          }
        }
      }
    } catch { /* the next beat reads from the same offset */ }
    // Questions asked inside the page window go out once it ends, with or without a new line.
    try { pageQuestions(store, state.run, state.attemptKey, now); } catch { /* the next beat */ }
  }
  try { markStuck(store, state.run, state.attemptKey, now); } catch { /* the next beat */ }
  if (state.looking) return;
  if (state.base === undefined) {
    try { state.base = earlierEntries(store, state) ?? baseEntriesOf(store, state.root, state.run); } catch { state.base = null; }
  }
  const base = state.base;
  state.looking = true;
  void (base === null ? Promise.resolve(null) : changedFiles(state.worktree, base))
    .then(result => {
      if (result) noteDiff(store, state.run, state.attemptKey, result.count, now);
      noteBranchFiles(store, state.run, state.attemptKey, result?.files ?? [], now);
    })
    .catch(() => { /* the next beat looks again */ })
    .finally(() => { state.looking = false; });
}
