/**
 * A task as one conversation: what was asked, what the agents said and did, the questions and answers, the notes, the
 * files and every revision, in one order (contracts/engine-api.ts taskConversationSchema). A projection over the rows and
 * live files that already hold these things: it writes nothing and keeps nothing of its own but a reading index.
 *
 * Order. The conversation is one merge of sources that each keep their own order: the rows of Toolroll's tables, by
 * (time, rank at equal times, number), and each run's live file, by its bytes. A file joins at the end of its run, or at
 * once while the run works. At most OPEN_LOGS are read side by side; the next waits until one is read to its beginning.
 * Going back, the merge takes the latest thing any source still has. A file is build-writable, so a record's own time only
 * places it among the others: it counts as no later than the record after it, and no earlier than its run's start. What
 * comes next therefore depends on nothing but how far each source was read.
 *
 * Pages. A page is a stretch of that merge, at most PAGE.items and PAGE.bytes, and its cursor is how far each source was
 * read: one place in the rows, and for each file being read an offset, the time it had got to and the steps whose endings
 * were passed. Each only moves back, and none is worked out from another. What is written after the newest page was read is
 * on no older one, whatever its time says (Known): it comes with the live window or the next newest page. The cursor is
 * sealed for the person it was made for. It holds what each file contained just before its offset, so one replaced, cut or
 * written over ends the older pages instead of joining two.
 *
 * Cost. Tables are asked for ROWS at a time through an index in the merge's order. Files are read in windows, backwards. A
 * window that starts mid-file can't know whether it starts inside a key block. The newest page reads a file's end by the
 * rule the live view follows too (live-main-read.ts mainTailStart), PAGE.reads bytes at most over all files; an older page
 * walks a file once from its start (LIVE_FILE_CAP bounds it), which knows, and one file at most. When that isn't enough
 * the page ends there, empty if need be, and the next one goes on.
 *
 * Limits. Of the runs working at once, OPEN_LOGS + WAITING are read; the logs of more would be left out. A cursor names the
 * newest UNSETTLED runs and questions, so that it fits however many versions there are: the end of an older one could join an
 * older page only under a time before that page's place. `decision` names no task, so its rows are found by the task's own
 * runs and sorted, and the newest page looks each run up once for an open one.
 *
 * Whose words. An account name proves neither who wrote a note nor who typed it, so each item says what Toolroll's own
 * records prove (CONVERSATION_WORDS). Text and paths from Toolroll's rows are screened here for keys and control characters; a
 * caller can only take more away (`clean`). Admission is the caller's, before and after: this module reads only the family and
 * the runs it is given a yes for, and `stillAllowed` asks again for everything a page used.
 */
import { LEAD_ANSWER_ACTION, LEAD_DIRECTION_ACTION, LEAD_PASSED_ON_ACTION } from "./lead-try-again.js";
import { draftedFor, noteWordsOf } from "./actor.js";
import { replyNoteText } from "./agent-board.js";
import { comparePositions, type TimelinePosition } from "./chat-v2/keys.js";
import { ENGINE_API_VERSION, type ConversationItem, type TaskConversation } from "./contracts/engine-api.js";
import { hiddenByAny } from "./evidence.js";
import { CURSOR_CAP, openCursor, sealCursor } from "./live-children-read.js";
import { breathe, mainLogMarks, mainTailStart, readMainWindow } from "./live-main-read.js";
import { READ_WINDOW } from "./live-open.js";
import type { LiveRecord } from "./live-records.js";
import { modelName } from "./model-names.js";
import { failedAttemptSentence } from "./needs-you.js";
import { providerName } from "./provider-auth.js";
import { terminalDiffView } from "./result-evidence-readers.js";
import { wasInterrupted } from "./run-ending.js";
import { reviewerOffline } from "./runner.js";
import { withoutKeys } from "./secret-shapes.js";
import { agentSaidOf, type Run, type Store, type TaskFamily } from "./store.js";
import { writtenBy } from "./task-source.js";
import { cleanTerminalLine, terminalText } from "./terminal-text.js";
import { readerOf, withWorkReads } from "./work-reads.js";

/** What one page may hold, read of its files, and pass over, shown or not: many hidden rows in a row end it early, with a
 * cursor. */
export const PAGE = { items: 40, bytes: 48 * 1024, reads: 1024 * 1024, passed: 400 };
/** Rows asked of one table at a time. */
const ROWS = PAGE.items + 1;
/** Files read side by side. When more runs overlap, one of these is read to its beginning before the next is opened. */
const OPEN_LOGS = 6;
/** Working runs whose files wait for one of those places, from the newest page on. */
const WAITING = 16;
/** Runs still working and questions still open that a cursor names, newest first, over all versions of the task. */
const UNSETTLED = OPEN_LOGS + WAITING;
/** Step endings a file carries while their steps are still to come. */
const ENDINGS = 16;
const TEXT = 6_000;
const NOTE_TEXT = 1_000;
const REVISION_NOTES = 20;
const REVISION_CHARS = 8_000;
const FILES = 12;
/** Runs whose windows are kept. */
const KEPT = 24;
/** A file, or what was added to one since it was walked, this small is read from what is known. */
const NEAR = 2 * READ_WINDOW;

/** At one instant: a run's own record, then what it asked and handed in, then what people did about it. One for each kind of
 * row, so a place in the rows is exact. `log` shows nothing: a finished run's file begins there. */
const RANK = { request: 0, revision: 1, started: 2, gone: 3, record: 4, log: 5, plan: 6, asked: 7, question: 8, handedIn: 9, files: 10, ended: 11, answer: 12, message: 13 } as const;
const LAST = "9999-12-31T23:59:59.999Z";

const keyset = (select: string, table: string, at: string, task = `${table}.task_ref`) =>
  `${select} WHERE ${task} = ? AND (${table}.${at}, ${table}.id) <= (?, ?) ORDER BY ${table}.${at} DESC, ${table}.id DESC LIMIT ${ROWS}`;
const RUN = "SELECT id, task_ref, role, provider, model, runner, outcome, started_at, finished_at, provider_started_at FROM run";
/** One version's newest rows before a place, for each table. A test holds each to an index in its own order. */
export const CONVERSATION_SQL = {
  started: keyset(RUN, "run", "started_at"),
  finished: keyset(RUN, "run", "finished_at"),
  plan: keyset("SELECT id, task_ref, revision, reason, kind, status, origin_run, created_at FROM plan_revision", "plan_revision", "created_at"),
  asked: keyset("SELECT id, run, question, closed_how, asked_at FROM agent_question", "agent_question", "asked_at"),
  message: keyset(`SELECT task_steer.id, task_steer.author, task_steer.note, task_steer.created_at, delivered_at, superseded_at, authorship_state, attached_run, typed.words AS typed
    FROM task_steer LEFT JOIN typed_by_person typed ON typed.steer = task_steer.id AND typed.author = task_steer.author`, "task_steer", "created_at"),
  // A decision names only its run, so these two sort the task's own.
  question: keyset("SELECT decision.id, decision.run, question, decision.answered_at, superseded_reason, closed_reason, decision.created_at FROM run CROSS JOIN decision ON decision.run = run.id", "decision", "created_at", "run.task_ref"),
  answer: keyset("SELECT decision.id, decision.run, choice, decision.note, answered_by, answered_via, superseded_reason, answered_at FROM run CROSS JOIN decision ON decision.run = run.id", "decision", "answered_at", "run.task_ref"),
} as const;
/** The tables whose last row is noted (Known.ids), in that order. */
const TABLES = ["run", "task_steer", "agent_question", "plan_revision", "decision", "task_ref"] as const;
// A single statement fixes all six cutoffs at the same instant, even if another connection writes.
const LAST_IDS = `SELECT ${TABLES.map(table => `(SELECT MAX(id) FROM ${table}) AS ${table}`).join(", ")}`;
/** A run has one open question at most. */
const UNDECIDED = `SELECT decision.id FROM run INDEXED BY lead_status_task_run CROSS JOIN decision ON decision.run = run.id AND decision.state IN ('open','expired') WHERE run.task_ref = ? ORDER BY run.id DESC LIMIT ${OPEN_LOGS + WAITING}`;

export type ConversationRead =
  | { ok: true; page: TaskConversation; stillAllowed: () => boolean }
  | { ok: false; reason: "cursor" };

export type ConversationAsk = {
  store: Store; evidenceRoot: string; family: TaskFamily; now: Date;
  viewer: string;
  /** A paired phone reads only its own person's notes and answers, and their Lead's recorded actions and confirmed notes. */
  ownNotesOnly: boolean;
  before: string | null;
  localRunner: string | undefined;
  runVisible: (run: Run) => boolean;
  /** The run's own captured "Show commands" answer for this reader (store.ts runLiveCommands). */
  commands: (run: number) => boolean;
  /** What this surface takes out of the rows' text besides what is always taken out. */
  clean?: (text: string) => string;
};

type Row = Record<string, unknown>;
type RunRow = { id: number; taskRef: number; role: string; provider: string; model: string | null; runner: string | null; startedAt: string; finishedAt: string | null; providerStarted: boolean };
/** One thing with its place. `opens`: a run whose file begins here, at its end or at a place kept for it. */
type Candidate = { position: TimelinePosition; run?: number; opens?: { run: RunRow; at?: LogLeft }; make: () => ConversationItem | null };
/** `head`: the latest thing it still has. Null and not `done`: not read yet, and at most `bound`. */
type Source = { head: Candidate | null; done: boolean; bound: TimelinePosition; load: () => "changed" | "far" | undefined | Promise<"changed" | "far" | undefined>; pop: () => void };
type Ending = { at: string; ok: boolean | null };
/** How far a run's file was read: what ends at or before `to` is still to come, no later than `latest`. `ended`: endings
 * whose steps are still to come. `echo`: only words it handed in again were passed so far. */
type LogPlace = { to: number; latest: string; echo: boolean; ended: ReadonlyMap<number, Ending> };
type LogLeft = LogPlace & { run: number; mark: string };
/** What was there when the newest page was read. A time can't say so: another row may be dated ahead, or the same. `ids`: the
 * last run, note, question, plan, decision and task. `working`, `undecided`: the runs and decisions that hadn't ended. */
type Known = { ids: number[]; working: number[]; undecided: number[] };
type Place = { rows: TimelinePosition; logs: LogLeft[]; waiting: LogLeft[]; known: Known };
/** What a page may still read of its files' ends, whether it reads by them, and the files it may walk from their start. */
type Spend = { bytes: number; tail: boolean; walks: number };

const isoOf = (value: unknown): string | null => {
  const at = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
};
const clip = (text: string, limit: number): { text: string; cut?: true } =>
  text.length <= limit ? { text } : { text: `${text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "")}…`, cut: true };

/** Text from a row: no key, no control character, whoever wrote it. Controls first, so none can hide in the middle of a key. */
const screened = (text: string): string => withoutKeys(hiddenByAny(terminalText(text)));

/** How a reply to an agent's question begins (agent-board.ts replyNoteText). */
const REPLY = replyNoteText("", "").split('"')[0]!;

/** Where a note stands with the agent, by the run that carried it. */
export function noteReceipt(run: Record<string, unknown> | undefined, reached: boolean): "sent" | "received" | "used" | "stopped" | "failed" {
  const outcome = run?.["outcome"];
  if (run && wasInterrupted({ outcome: outcome as string | null, reason: run["reason"] as string | null })) return "stopped";
  if (outcome === "built" || outcome === "no-change") return "used";
  if (outcome === "failed" || outcome === "refused") return "failed";
  return reached ? "received" : "sent";
}

// ---- A run's live file, read backwards ------------------------------------------------------------------------------

type Placed = { record: LiveRecord; end: number };
/** A stretch of a file: its records, where it starts, and the sealed state at its end. */
type Stretch = { start: number; records: Placed[]; cursor: string };

/** Reads runs' own live files backwards. It keeps the sealed states at the windows of files it walked: a console's own, lost
 * on a restart, as the cursors under its key are. */
export function conversationReader(sealing: Buffer) {
  type Window = { off: number; cursor: string | null };
  const kept = new Map<string, Window[]>();

  /** The windows from `from` to `to`. "changed": the file isn't the one `from` was read from. */
  async function forward(root: string, run: number, from: Window, to: number, commands: boolean) {
    const windows = [from], stretches: Placed[][] = [];
    for (;;) {
      const records: Placed[] = [], options = { key: sealing, commands, fromStart: true, until: to, placed: (record: LiveRecord, end: number) => { records.push({ record, end }); } };
      const got = readMainWindow(root, run, windows.at(-1)!.cursor, options);
      if (!got.ok || got.restarted) return "changed" as const;
      stretches.push(records);
      if (!got.more) return { windows, stretches, cursor: got.cursor };
      windows.push({ off: Number(openCursor(got.cursor, sealing)!["off"]), cursor: got.cursor });
      await breathe();
    }
  }

  /** The stretch that ends at `to`. "far": it takes more than `spend`. */
  async function before(root: string, run: number, to: number, commands: boolean, spend: Spend): Promise<Stretch | "changed" | "far"> {
    const name = `${run}:${commands ? 1 : 0}`, known = kept.get(name) ?? [{ off: 0, cursor: null }];
    const near = [...known].reverse().find(one => one.off < to) ?? known[0]!, gap = to - near.off;
    if (gap > NEAR) {
      if (spend.tail) {
        const read = { key: sealing, commands }, tail = await mainTailStart(root, run, { to, reach: READ_WINDOW }, read, spend);
        if (!tail.ok) return tail.reason === "far" ? "far" : "changed";
        const got = await forward(root, run, tail, to, commands);
        return got === "changed" ? got : { start: tail.off, records: got.stretches.flat(), cursor: got.cursor };
      }
      if ((spend.walks -= 1) < 0) return "far";
    } else if ((spend.bytes -= gap) < 0) return "far";
    const got = await forward(root, run, near, to, commands);
    kept.delete(name);
    // What was known may be of a file that is gone: what is there now is read from its start.
    if (got === "changed") return near.cursor === null ? got : before(root, run, to, commands, spend);
    kept.set(name, near === known.at(-1) ? [...known, ...got.windows.slice(1)] : known);
    if (kept.size > KEPT) kept.delete(kept.keys().next().value!);
    return { start: got.windows.at(-1)!.off, records: got.stretches.at(-1)!, cursor: got.cursor };
  }

  return { sealing, before };
}
export type ConversationReader = ReturnType<typeof conversationReader>;

const plain = (text: string) => text.replace(/\s+/g, " ").trim();

/** One run's file as a source. `echoes`: whether its last words are in what it handed in, which says them already. */
function logSource(run: RunRow, from: LogLeft, read: (to: number) => Promise<Stretch | "changed" | "far">, echoes: (text: string) => boolean, end?: (cursor: string) => void) {
  // Before `head`, while there is one: the place to go on from when the page ends there.
  let place: LogPlace = from, back: LogPlace = from, start = from.to, begun = false, records: Placed[] = [];

  /** Passes one record: null when it shows nothing. */
  function pass({ record, end: to }: Placed): Candidate | null {
    const own = "at" in record ? isoOf(record.at) : null;
    const at = own === null || own > place.latest ? place.latest : own < run.startedAt ? run.startedAt : own;
    const id = `r:${run.id}:${to}`, shown = (item: ConversationItem): Candidate => ({ position: { ts: at, rank: RANK.record, seq: to, key: id }, run: run.id, make: () => item });
    back = { ...place, to };
    place = { ...place, to: to - 1, latest: at };
    switch (record.k) {
      case "done": {
        const ended = new Map(place.ended);
        ended.set(Number(record.id.slice(1)), { at, ok: record.ok });
        if (ended.size > ENDINGS) ended.delete(ended.keys().next().value!);
        place.ended = ended;
        return null;
      }
      case "say": case "reviewer": {
        const text = record.t.join("\n");
        if (record.k === "say" && place.echo && echoes(text)) return null;
        place.echo = false;
        return shown({ kind: "agent", key: id, at, run: run.id, ...clip(text, TEXT) });
      }
      case "cap": return shown({ kind: "gone", key: id, at, run: run.id, reason: "limit" });
      case "step": {
        const number = Number(record.id.slice(1)), ending = record.once === true ? { at, ok: null } : place.ended.get(number) ?? null;
        if (place.ended.has(number)) { const ended = new Map(place.ended); ended.delete(number); place.ended = ended; }
        if (record.kind === "session" || record.kind === "message") return null;
        place.echo = false;
        return shown({ kind: "step", key: id, at, run: run.id, tool: record.kind, ...(record.target === undefined ? {} : { target: record.target }),
          ...(record.webSearch ? { webSearch: true as const } : {}), ...(record.why === undefined ? {} : { why: record.why }), endedAt: ending?.at ?? null, ok: ending?.ok ?? null,
          ...(ending === null && run.finishedAt === null ? { live: record.id } : {}) });
      }
      case "open": case "start": case "progress": case "cut": return null;
    }
  }

  const source: Source & { run: number; from: LogLeft; place: () => LogPlace } = {
    run: run.id, from, head: null, done: false, place: () => source.head === null ? place : back,
    get bound() { return { ts: place.latest, rank: RANK.record, seq: Number.MAX_SAFE_INTEGER, key: "" }; },
    pop() { source.head = null; },
    async load() {
      for (;;) {
        for (let next = records.pop(); next !== undefined; next = records.pop()) if ((source.head = pass(next)) !== null) return;
        if (begun && start === 0) { source.done = true; return; }
        const got = await read(start);
        if (typeof got === "string") return got;
        if (!begun) end?.(got.cursor);
        begun = true;
        ({ start, records } = got);
        // All of it is passed or waits in `records`.
        if (records.length === 0) place = { ...place, to: start };
      }
    },
  };
  return source;
}

// ---- One page -------------------------------------------------------------------------------------------------------

function sealPlace(root: string, ask: ConversationAsk, { rows, logs, waiting, known }: Place, sealing: Buffer): string {
  const seal = (endings: boolean): string => {
    const packed = ({ run, to, mark, latest, echo, ended }: LogLeft) => { const at = Date.parse(latest); return [run, to, mark, at, echo ? 1 : 0, ...(endings ? [...ended] : []).flatMap(([id, one]) => [id, Date.parse(one.at) - at, one.ok === null ? 2 : Number(one.ok)])]; };
    return sealCursor({ c: 3, root, viewer: ask.viewer, own: ask.ownNotesOnly, rows: [rows.ts, rows.rank, rows.seq], logs: logs.map(packed), waiting: waiting.map(packed), known: [known.ids, known.working, known.undecided] }, sealing);
  };
  const full = seal(true);
  // Only numbers no recorder writes get there. Those steps then show no ending.
  return full.length <= CURSOR_CAP ? full : seal(false);
}
function openPlace(root: string, ask: ConversationAsk, cursor: string, sealing: Buffer): Place | null {
  const raw = openCursor(cursor, sealing);
  if (raw === null || raw["c"] !== 3 || raw["root"] !== root || raw["viewer"] !== ask.viewer || raw["own"] !== ask.ownNotesOnly) return null;
  const [ts, rank, seq] = raw["rows"] as [string, number, number];
  const unpacked = (name: string) => (raw[name] as [number, number, string, number, number, ...number[]][]).map(([run, to, mark, at, echo, ...rest]): LogLeft => ({
    run, to, mark, latest: new Date(at).toISOString(), echo: echo === 1,
    ended: new Map(Array.from({ length: rest.length / 3 }, (_, i) => [rest[3 * i]!, { at: new Date(at + rest[3 * i + 1]!).toISOString(), ok: rest[3 * i + 2] === 2 ? null : rest[3 * i + 2] === 1 }])) }));
  const [ids, working, undecided] = raw["known"] as [number[], number[], number[]];
  return { rows: { ts, rank, seq, key: "" }, logs: unpacked("logs"), waiting: unpacked("waiting"), known: { ids, working, undecided } };
}

/** A page of a task's conversation, ending just before `before`, or at the newest item. */
export async function taskConversationOf(reader: ConversationReader, ask: ConversationAsk, size = PAGE): Promise<ConversationRead> {
  // A file replaced while its newest page was read has a newest page of its own. An older page has no place in it.
  for (let tries = ask.before === null ? 3 : 1; tries > 1; tries -= 1) {
    const read = await pageOf(reader, ask, size);
    if (read.ok) return read;
  }
  return pageOf(reader, ask, size);
}

async function pageOf(reader: ConversationReader, ask: ConversationAsk, size: typeof PAGE): Promise<ConversationRead> {
  const { store, family, evidenceRoot } = ask, db = store.handle;
  const further = ask.clean ?? (text => text), clean = (text: string) => further(screened(text));
  const now = ask.now.toISOString(), root = family.root.id;
  const from = ask.before === null ? null : openPlace(root, ask, ask.before, reader.sealing);
  if (ask.before !== null && from === null) return { ok: false, reason: "cursor" };

  // The runs this page may touch. One that isn't this person's to see gives nothing, not even its beginning.
  const refs = new Set(family.versions.map(one => one.refId)), admitted = new Map<number, boolean>();
  const allowed = (id: number): boolean => {
    let yes = admitted.get(id);
    if (yes === undefined) { const run = store.getRun(id); admitted.set(id, yes = run !== null && refs.has(run.taskRef) && ask.runVisible(run)); }
    return yes;
  };
  const here = (run: RunRow) => ask.localRunner !== undefined && run.runner === ask.localRunner;

  /** The "Show commands" answer each file was read under, and where each working run's live window goes on. */
  const shown = new Map<number, boolean>(), ends = new Map<number, string>();
  const spend: Spend = { bytes: size.reads, tail: from === null, walks: 1 };
  const logs: ReturnType<typeof logSource>[] = [];
  function open(run: RunRow, at: LogLeft): void {
    let handed: string | null = null;
    const commands = ask.commands(run.id);
    shown.set(run.id, commands);
    logs.push(logSource(run, at, to => reader.before(evidenceRoot, run.id, to, commands, spend), text => {
      const words = plain(clean(text));
      return words !== "" && (handed ??= plain(clean(handedIn(store, run.id) ?? ""))).includes(words);
    }, from === null && run.finishedAt === null ? cursor => { ends.set(run.id, cursor); } : undefined));
  }
  /** Where it ends, when it is here to be read. What becomes of a file that isn't: rowSources' `gone`. */
  function endOf(run: RunRow): LogLeft | null {
    const end = allowed(run.id) && here(run) ? mainLogMarks(evidenceRoot, run.id, [null]) : "missing";
    return typeof end === "string" ? null : { run: run.id, ...end[0]!, latest: run.finishedAt ?? now, echo: run.finishedAt !== null, ended: new Map() };
  }

  let rows: TimelinePosition = from?.rows ?? { ts: LAST, rank: 99, seq: 0, key: "" };
  // On the newest page all of this is read in one go. What is written from then on is newer than its end.
  const unfinished = from !== null ? [] : family.versions.flatMap(one => (db.prepare(`${RUN} WHERE task_ref = ? AND outcome IS NULL ORDER BY id DESC LIMIT ${OPEN_LOGS + WAITING}`).all(one.refId) as Row[]).map(runRow))
    .filter(run => run.finishedAt === null && allowed(run.id)).sort((a, b) => b.id - a.id);
  const last = from === null ? db.prepare(LAST_IDS).get() : null;
  const known = from?.known ?? {
    ids: TABLES.map(table => Number(last?.[table] ?? 0)), working: unfinished.slice(0, UNSETTLED).map(run => run.id),
    undecided: family.versions.flatMap(one => (db.prepare(UNDECIDED).all(one.refId) as Row[]).map(row => Number(row["id"]))).sort((a, b) => b - a).slice(0, UNSETTLED),
  };
  const tables = rowSources(ask, rows, known, clean, allowed, here);
  let working: RunRow | null = null, waiting: { run: RunRow; at: LogLeft }[] = [];
  if (from === null) {
    withWorkReads(() => { for (const table of tables) void table.load(); });
    rows = { ...rows, ts: tables.reduce((latest, { head }) => head !== null && head.position.ts > latest ? head.position.ts : latest, now) };
    working = unfinished.find(run => !reviewerOffline(store, run as Partial<Run>, ask.now)) ?? null;
    // All their ends are fixed now, the followed one's first. Those beyond the files read side by side wait.
    const begun = unfinished.sort((a, b) => Number(b === working) - Number(a === working)).flatMap(run => { const at = endOf(run); return at === null ? [] : [{ run, at }]; });
    for (const { run, at } of begun.slice(0, OPEN_LOGS)) open(run, at);
    waiting = begun.slice(OPEN_LOGS, OPEN_LOGS + WAITING);
  } else for (const at of [...from.logs, ...from.waiting]) {
    const marks = mainLogMarks(evidenceRoot, at.run, [at.to]);
    if (typeof marks === "string" || marks[0]!.mark !== at.mark) return { ok: false, reason: "cursor" };
    const row = db.prepare(`${RUN} WHERE id = ?`).get(at.run) as Row | undefined;
    if (row === undefined || !allowed(at.run) || !here(runRow(row))) continue;
    if (from.logs.includes(at)) open(runRow(row), at); else waiting.push({ run: runRow(row), at });
  }
  const queue = listed(waiting.map(one => ({ position: { ts: one.at.latest, rank: RANK.log, seq: one.run.id, key: "" }, opens: one, make: () => null })), rows, null);
  void queue.load();

  /** The source with the latest thing of all, reading each only while it could hold a later one. */
  async function latest(sources: readonly Source[]): Promise<Source | null | "changed" | "far"> {
    for (;;) {
      let best: Source | null = null;
      for (const one of sources) if (one.head !== null && (best === null || comparePositions(one.head.position, best.head!.position) > 0)) best = one;
      const unread = sources.find(one => one.head === null && !one.done && (best === null || comparePositions(one.bound, best.head!.position) > 0));
      if (unread === undefined) return best;
      const why = await unread.load();
      if (why !== undefined) return why;
    }
  }

  const items: ConversationItem[] = [];
  let bytes = 0, passed = 0, rest = false;
  // A working run's file is read first, so that the live window can go on from there.
  let stopped: "changed" | "far" | undefined;
  if (from === null) for (const log of logs) stopped ??= await log.load();
  while (stopped === undefined) {
    let next = await latest([...tables, queue, ...logs]);
    if (next !== null && typeof next !== "string" && next.head!.opens !== undefined && logs.filter(one => !one.done).length >= OPEN_LOGS) {
      // Whether one has anything left must not depend on where a page began, so each is looked into.
      for (const log of logs) if (log.head === null && !log.done) stopped ??= await log.load();
      if (stopped !== undefined) break;
      if (logs.filter(one => !one.done).length >= OPEN_LOGS) next = await latest(logs);
    }
    if (next === null) break;
    if (typeof next === "string") { stopped = next; break; }
    if (items.length === size.items || passed === size.passed) { rest = true; break; }
    const { position, run, opens, make } = next.head!, item = run !== undefined && !allowed(run) ? null : make();
    const weight = item === null ? 0 : Buffer.byteLength(JSON.stringify(item), "utf8");
    if (items.length > 0 && bytes + weight > size.bytes) { rest = true; break; }
    next.pop();
    passed += 1;
    if (tables.includes(next)) rows = { ...position, key: "" };
    if (opens !== undefined) {
      const at = opens.at ?? endOf(opens.run);
      if (at !== null) open(opens.run, at);
      waiting = waiting.filter(one => one !== opens);
    }
    if (item !== null) { bytes += weight; items.push(item); }
  }
  if (stopped === "changed") return { ok: false, reason: "cursor" };
  if (stopped === "far") rest = true;

  // Each file still is the one this page read, from where it began to where it got.
  const left: LogLeft[] = [];
  for (const log of logs) {
    const place = log.place(), marks = mainLogMarks(evidenceRoot, log.run, [log.from.to, place.to]);
    if (typeof marks === "string" || marks[0]!.mark !== log.from.mark) return { ok: false, reason: "cursor" };
    if (!log.done) left.push({ ...place, run: log.run, mark: marks[1]!.mark });
  }

  let newest: RunRow | null = null;
  for (const one of family.versions) {
    const row = db.prepare(`${RUN} WHERE task_ref = ? ORDER BY id DESC LIMIT 1`).get(one.refId) as Row | undefined;
    if (row !== undefined && Number(row["id"]) > (newest?.id ?? 0)) newest = runRow(row);
  }
  if (newest !== null && !allowed(newest.id)) newest = null;
  // Every run this page asked about, whether or not anything of it says so.
  const used = [...admitted].flatMap(([id, yes]) => yes ? [id] : []);
  return {
    ok: true,
    page: {
      version: ENGINE_API_VERSION, task: family.current.id, root, items: items.reverse(),
      older: rest ? sealPlace(root, ask, { rows, logs: left, waiting: waiting.map(one => one.at), known }, reader.sealing) : null,
      agent: newest === null ? null : { provider: newest.provider, name: providerName(newest.provider), model: newest.model === null ? null : modelName(newest.provider, newest.model) },
      live: working === null ? null : { run: working.id, cursor: ends.get(working.id) ?? null },
    },
    stillAllowed: () => used.every(id => { const run = store.getRun(id); return run !== null && ask.runVisible(run); })
      && [...shown].every(([id, commands]) => !commands || ask.commands(id)),
  };
}

/** A saved note, split into the words Toolroll saw its author type and what was filled in around them. */
function wordsTyped(note: string, typed: unknown): { typed: string | null; around: string } {
  const at = typeof typed === "string" && typed !== "" ? note.indexOf(typed) : -1;
  return at < 0 ? { typed: null, around: "" } : { typed: typed as string, around: `${note.slice(0, at)}${note.slice(at + (typed as string).length)}`.trim() };
}

const runRow = (row: Row): RunRow => ({ id: Number(row["id"]), taskRef: Number(row["task_ref"]), role: String(row["role"]), provider: String(row["provider"]),
  model: row["model"] == null ? null : String(row["model"]), runner: row["runner"] == null ? null : String(row["runner"]),
  startedAt: isoOf(row["started_at"]) ?? LAST, finishedAt: isoOf(row["finished_at"]), providerStarted: row["provider_started_at"] != null });

/** What a run handed in, or said on its way out. */
function handedIn(store: Store, run: number): string | undefined {
  const handoff = store.handle.prepare("SELECT handoff FROM run WHERE id = ?").get(run)?.["handoff"];
  return handoff == null || String(handoff).trim() === "" ? agentSaidOf(store, run)?.join("\n") : String(handoff);
}

/** Things in order, latest first, and what brings more of them. */
function listed(ready: Candidate[], bound: TimelinePosition, more: (() => Candidate[] | null) | null): Source {
  const source: Source = { head: null, done: false, bound, pop() { ready.shift(); source.head = ready[0] ?? null; },
    load() {
      for (;;) {
        if ((source.head = ready[0] ?? null) !== null) return;
        const next = more?.() ?? null;
        if (next === null) { source.done = true; return; }
        ready = next;
      }
    } };
  return source;
}

/** Everything Toolroll's own rows hold before a place: a source for each kind of row and version of the task. */
function rowSources(ask: ConversationAsk, before: TimelinePosition, known: Known, clean: (text: string) => string, allowed: (run: number) => boolean, here: (run: RunRow) => boolean): Source[] {
  const { store, family, viewer, evidenceRoot } = ask, db = store.handle, sources: Source[] = [];
  const last = Object.fromEntries(TABLES.map((name, i) => [name, known.ids[i]!])) as Record<typeof TABLES[number], number>, working = new Set(known.working), undecided = new Set(known.undecided);
  /** Whether a row, or what its time says of it, came after the newest page was read. */
  const later = (rank: number, id: number): boolean => {
    switch (rank) {
      case RANK.started: case RANK.gone: return id > last.run;
      case RANK.log: case RANK.handedIn: case RANK.files: case RANK.ended: return id > last.run || working.has(id);
      case RANK.question: return id > last.decision;
      case RANK.answer: return id > last.decision || undecided.has(id);
      case RANK.asked: return id > last.agent_question;
      case RANK.message: return id > last.task_steer;
      default: return id > last.plan_revision;
    }
  };
  const table = (rank: number, name: string, sql: string, at: string, ref: number, make: (row: Row, key: string, at: string) => { run?: number | undefined; opens?: Candidate["opens"]; make: () => ConversationItem | null } | null) => {
    // Starts and finishes each feed several ranks. Share only identical run windows, since the cursor can split a tie.
    const runs = sql === CONVERSATION_SQL.started || sql === CONVERSATION_SQL.finished;
    // At the place's own instant, only what the order puts before it.
    let ts = before.ts, id = before.rank > rank ? Number.MAX_SAFE_INTEGER : before.rank === rank ? before.seq - 1 : 0, over = false;
    const source = listed([], before, () => {
      if (over) return null;
      const rows = (runs ? readerOf(store).handle : db).prepare(sql).all(ref, ts, id) as Row[];
      over = rows.length < ROWS;
      if (rows.length > 0) { ts = String(rows.at(-1)![at]); id = Number(rows.at(-1)!["id"]) - 1; source.bound = { ts, rank, seq: id, key: "\uffff" }; }
      // A row that shows nothing is passed like any other, so the page's own limit ends it and not the table's last row.
      return rows.map((row): Candidate => {
        const seq = Number(row["id"]), key = `${name}:${seq}`, when = isoOf(row[at]) ?? before.ts, one = later(rank, seq) ? null : make(row, key, when);
        return { position: { ts: when, rank, seq, key }, make: one?.make ?? (() => null), ...(one?.run === undefined ? {} : { run: one.run }), ...(one?.opens === undefined ? {} : { opens: one.opens }) };
      });
    });
    sources.push(source);
  };
  const text = (value: unknown, limit = TEXT) => clip(clean(String(value ?? "")), limit);
  const path = (value: unknown) => clip(clean(cleanTerminalLine(String(value))), 400).text;
  const who = (value: unknown) => clip(clean(cleanTerminalLine(String(value))), 200).text;
  const mayRead = (run: unknown) => run == null || allowed(Number(run));
  const theirs = (author: unknown) => ask.ownNotesOnly && author !== viewer;

  for (const version of family.versions) {
    const ref = version.refId;
    table(RANK.started, "s", CONVERSATION_SQL.started, "started_at", ref, (row, key, at) => { const run = runRow(row); return { run: run.id, make: () => ({ kind: "started", key, at, run: run.id, role: run.role,
      provider: run.provider, agent: providerName(run.provider), model: run.model === null ? null : modelName(run.provider, run.model) }) }; });
    // Why a run's steps aren't here. Asked when its beginning is reached, whatever was read of it before.
    table(RANK.gone, "g", CONVERSATION_SQL.started, "started_at", ref, (row, key, at) => { const run = runRow(row); return { run: run.id, make: () => {
      if (!run.providerStarted && run.finishedAt !== null) return null;
      if (!here(run)) return { kind: "gone", key, at, run: run.id, reason: "elsewhere", ...(run.runner === null ? {} : { computer: run.runner }) };
      const file = mainLogMarks(evidenceRoot, run.id, []);
      return typeof file !== "string" || (file === "missing" && run.finishedAt === null) ? null : { kind: "gone", key, at, run: run.id, reason: file === "missing" ? "expired" : "unreadable" };
    } }; });
    table(RANK.log, "l", CONVERSATION_SQL.finished, "finished_at", ref, row => { const run = runRow(row); return run.providerStarted ? { run: run.id, opens: { run }, make: () => null } : null; });
    table(RANK.handedIn, "h", CONVERSATION_SQL.finished, "finished_at", ref, (row, key, at) => { const run = runRow(row); return { run: run.id, make: () => {
      const said = handedIn(store, run.id);
      return said === undefined ? null : { kind: "agent", key, at, run: run.id, ...text(said), handedIn: true };
    } }; });
    table(RANK.files, "f", CONVERSATION_SQL.finished, "finished_at", ref, (row, key, at) => { const run = runRow(row); return run.role !== "builder" && run.role !== "repair" ? null : { run: run.id, make: () => {
      const stat = terminalDiffView(store.artifactsFor(run.id).filter(one => one.kind === "diff-stat"), evidenceRoot)?.stat;
      if (stat == null || "problem" in stat || stat.fileCount === 0) return null;
      return { kind: "files", key, at, run: run.id, count: stat.fileCount, additions: stat.additions, deletions: stat.deletions,
        files: stat.files.slice(0, FILES).map(one => ({ path: path(one.path), additions: one.additions, deletions: one.deletions })) };
    } }; });
    table(RANK.ended, "e", CONVERSATION_SQL.finished, "finished_at", ref, (row, key, at) => { const run = runRow(row), outcome = row["outcome"] as "built" | null; return outcome === null ? null : { run: run.id, make: () => ({
      kind: "ended", key, at, run: run.id, role: run.role, outcome, text: !["failed", "refused", "interrupted"].includes(outcome) ? null
        : clean(failedAttemptSentence((db.prepare("SELECT reason FROM run WHERE id = ?").get(run.id)?.["reason"] ?? null) as string | null)) }) }; });

    // Questions a run asked while it kept working (agent-board.ts); a reply to one is a note below.
    table(RANK.asked, "a", CONVERSATION_SQL.asked, "asked_at", ref, (row, key, at) => ({ run: Number(row["run"]), make: () => ({ kind: "question", key, at, run: Number(row["run"]), ask: "reply", id: Number(row["id"]), ...text(row["question"]),
      state: row["closed_how"] === "answered" ? "answered" : row["closed_how"] === "ended" ? "closed" : "open" }) }));
    // Notes to the agent. Only a record made as someone typed says the words are theirs.
    table(RANK.message, "n", CONVERSATION_SQL.message, "created_at", ref, (row, key, at) => ({ make: () => {
      const { account: by, words, confirmed } = noteWordsOf(String(row["author"])), full = String(row["note"]);
      if (theirs(by)) return null;
      // A Lead token alone does not put a note on the phone. Match the action that actually sent it.
      if (ask.ownNotesOnly && words !== "own" && !confirmed) {
        if (words !== "lead" || row["authorship_state"] !== "verified") return null;
        const sent = db.prepare(`SELECT run_id FROM action_ledger INDEXED BY work_completion
          WHERE task_id=? AND action IN (?,?,?) AND source='work' AND actor=? AND at=? AND run_id IS NOT NULL
            AND CASE WHEN json_valid(detail) THEN json_extract(detail,'$.note') END=? LIMIT 1`)
          .get(version.id, LEAD_DIRECTION_ACTION, LEAD_PASSED_ON_ACTION, LEAD_ANSWER_ACTION, String(row["author"]), at, Number(row["id"]));
        if (!sent || !mayRead(sent["run_id"])) return null;
      }
      // The question it answers, among the last ones asked before it.
      const reply = !full.startsWith(REPLY) ? undefined : (db.prepare("SELECT id, run, key, answer_note FROM agent_question WHERE task_ref = ? AND asked_at <= ? ORDER BY asked_at DESC, id DESC LIMIT 64").all(ref, String(row["created_at"])) as Row[])
        .find(one => Number(one["answer_note"]) === Number(row["id"]));
      const prefix = reply === undefined ? "" : replyNoteText(String(reply["key"]), ""), note = prefix !== "" && full.startsWith(prefix) ? full.slice(prefix.length) : full;
      const { typed, around } = wordsTyped(note, row["authorship_state"] === "verified" ? row["typed"] : null);
      const carried = row["attached_run"] == null || !mayRead(row["attached_run"]) ? undefined : db.prepare("SELECT outcome, reason FROM run WHERE id = ?").get(Number(row["attached_run"]));
      return { kind: "message", key, at, ...text(typed ?? note), by: who(by), mine: by === viewer, from: words !== "own" ? words : typed === null ? "sent" : "person",
        ...(around === "" ? {} : { context: text(around, NOTE_TEXT).text }), ...(reply === undefined || !mayRead(reply["run"]) ? {} : { replyTo: `a:${Number(reply["id"])}` }),
        receipt: row["delivered_at"] != null ? noteReceipt(carried, true) : row["superseded_at"] != null || row["authorship_state"] !== "verified" ? "ended" : "sent" };
    } }));
    // Questions a run stopped for, and their answers as of when they were given.
    table(RANK.question, "d", CONVERSATION_SQL.question, "created_at", ref, (row, key, at) => ({ run: Number(row["run"]), make: () => ({ kind: "question", key, at, run: Number(row["run"]), ask: "decision", id: Number(row["id"]), ...text(row["question"]),
      state: row["superseded_reason"] != null || row["closed_reason"] != null ? "closed" : row["answered_at"] != null ? "answered" : "open" }) }));
    table(RANK.answer, "w", CONVERSATION_SQL.answer, "answered_at", ref, (row, key, at) => ({ run: Number(row["run"]), make: () => {
      if (row["choice"] == null || row["superseded_reason"] != null || row["answered_by"] == null || theirs(row["answered_by"])) return null;
      const id = Number(row["id"]), by = String(row["answered_by"]), label = store.getDecision(id)?.options.find(one => one.id === row["choice"])?.label ?? String(row["choice"]);
      const note = row["note"] == null || String(row["note"]).trim() === "" ? null : text(row["note"], NOTE_TEXT).text;
      // A paired phone signs its own answer, so a choice from one is its person's tap. Words sent with a choice have no
      // record of who typed them, and every other way in can be a program's or another service's.
      const tapped = row["answered_via"] === "phone" && note === null;
      return { kind: "answer", key, at, id, ...text(label, NOTE_TEXT), ...(note === null ? {} : { note }), by: who(by), mine: by === viewer, from: tapped ? "person" : "sent" };
    } }));
    table(RANK.plan, "p", CONVERSATION_SQL.plan, "created_at", ref, (row, key, at) => ({ run: row["origin_run"] == null ? undefined : Number(row["origin_run"]), make: () => ({ kind: "plan", key, at, task: version.id, version: Number(row["revision"]),
      change: row["kind"] as "initial", status: row["status"] as "applied", ...text(row["reason"], NOTE_TEXT) }) }));
  }

  // The request: the first version's goal. No record says who typed it: a form, a command, a token, a recipe and the
  // Lead all file one under the same sign-in. A planner writes its own goal over it, so then the title is what was asked.
  const root = family.root, filed = isoOf(root.createdAt) ?? root.createdAt;
  const beginnings: Candidate[] = [{ position: { ts: filed, rank: RANK.request, seq: root.refId, key: `q:${root.refId}` }, make: () => {
    const filer = store.taskFiler(root.id), wrote = withWorkReads(() => writtenBy(readerOf(store), root.id));
    const words = wrote === "external" ? "outside" as const : wrote !== "person" ? wrote : "sent" as const;
    const planned = db.prepare("SELECT 1 FROM run WHERE task_ref = ? AND outcome = 'built' AND role = 'planner' LIMIT 1").get(root.refId) !== undefined;
    const goal = (planned ? "" : store.getScope(root.id)?.goal.trim()) || root.title;
    return { kind: "request", key: `q:${root.refId}`, at: root.createdAt, ...text(goal), by: filer?.name == null ? null : who(filer.name), mine: filer?.name === viewer, from: words };
  } }];
  // Each revision is what someone sent back: the notes sealed into it.
  for (const version of family.versions) if (version.id !== root.id && version.refId <= last.task_ref) {
    const key = `v:${version.refId}`;
    beginnings.push({ position: { ts: isoOf(version.createdAt) ?? version.createdAt, rank: RANK.revision, seq: version.refId, key }, make: () => {
      const made = db.prepare("SELECT t.revision_origin AS origin, a.run FROM task_ref t LEFT JOIN artifact a ON a.id = t.revision_brief_artifact WHERE t.id = ?").get(version.refId), origin = made?.["origin"];
      // An account's name is on a note its sign-in filed; a reviewer's and a GitHub comment are nobody's here.
      const notes = db.prepare(`SELECT c.path, c.line, c.note, c.author, c.reviewer_run, c.source_key,
          COALESCE((SELECT t.words FROM typed_by_person t WHERE t.comment = c.id AND t.author = c.author),
            (SELECT t.words FROM diff_comment o CROSS JOIN typed_by_person t ON t.comment = o.id AND t.author = c.author WHERE o.run = c.run AND o.superseded_by = c.id AND o.note = c.note LIMIT 1)) AS typed
        FROM diff_comment c WHERE c.run = ? AND c.consumed_by = ? AND c.superseded_by IS NULL ${ask.ownNotesOnly ? "AND (c.author IN (?,?,?) OR c.reviewer_run IS NOT NULL OR c.source_key LIKE 'gh:%')" : ""}
        ORDER BY c.id LIMIT 200`).all(Number(made?.["run"] ?? 0), version.id, ...(ask.ownNotesOnly ? [viewer, draftedFor(viewer, "lead", false), draftedFor(viewer, "lead", true)] : [])) as Row[];
      const list: Extract<ConversationItem, { kind: "revision" }>["notes"] = [];
      let chars = 0;
      for (const note of notes) {
        if (!mayRead(made!["run"]) || !mayRead(note["reviewer_run"])) continue;
        const { account: by, words: author } = noteWordsOf(String(note["author"])), own = wordsTyped(String(note["note"]), note["typed"]);
        const words = String(note["source_key"] ?? "").startsWith("gh:") ? "outside" as const : note["reviewer_run"] != null ? "agent" as const
          : author !== "own" ? author : origin === "automatic-review" ? "agent" as const
          : own.typed !== null ? "person" as const : origin === "lead" ? "lead" as const : origin === "machine" ? "agent" as const : "sent" as const;
        const shown = text(words === "person" ? own.typed : note["note"], NOTE_TEXT), around = words === "person" && own.around !== "" ? text(own.around, NOTE_TEXT).text : null;
        if (list.length === REVISION_NOTES || chars + shown.text.length + (around?.length ?? 0) > REVISION_CHARS) break;
        chars += shown.text.length + (around?.length ?? 0);
        list.push({ ...shown, ...(around === null ? {} : { context: around }), path: note["path"] == null ? null : path(note["path"]), line: note["line"] == null ? null : Number(note["line"]), by: who(by), mine: by === viewer, from: words });
      }
      return { kind: "revision", key, at: version.createdAt, task: version.id, notes: list, more: notes.length - list.length };
    } });
  }
  sources.push(listed(beginnings.filter(one => comparePositions(one.position, before) < 0).sort((a, b) => comparePositions(b.position, a.position)), before, null));
  return sources;
}
