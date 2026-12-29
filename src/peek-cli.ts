/**
 * `toolroll peek` — the terminal multiplexer over live agents.
 *
 * One pane per open run: its task, worker, role, stage word, elapsed
 * clock, and the tail of its live transcript (the same per-run file the
 * console's run page follows: what the agent said and each step it took —
 * a command's text only where its project shows commands, never file
 * contents, credential shapes redacted at write and again at read). Digits focus one pane, `a` shows all, `q`
 * leaves. No dependency: the screen is the alternate buffer and a
 * handful of escape sequences. `--tmux` opens a real tmux session with one
 * window per run for people who live there. Outside a TTY (or with
 * `--json`) it prints one snapshot and exits — the same data, an envelope.
 *
 * Read-only by construction: nothing here writes to the store or the
 * files; a peek is a look.
 */

import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { liveWindowLines, readLiveWindow } from "./live.js";
import { guardedDatabase, whyNotRun } from "./program-folders.js";
import { validKeyTail } from "./live-records.js";
import { runLiveCommands, type Store } from "./store.js";
import { withoutLeadTokenEnv } from "./names.js";
import { withSessionUsage, type SessionUsage } from "./session-usage.js";
import { sleep } from "./sleep.js";

export const PEEK_TAIL_LINES = 400;
const ESC = "\u001b";

export type PeekPane = Partial<SessionUsage> & {
  runId: number;
  taskId: string;
  title: string;
  repo: string | null;
  runner: string;
  role: string;
  provider: string;
  model: string | null;
  phase: string;
  startedAt: string;
  /** Tail of the live transcript, newest last. */
  lines: string[];
  /** Why the transcript is absent, when it is. */
  transcript: "live" | "not-yet" | "replaced" | "unreadable";
};

type Tail = { offset: number; lines: string[]; state: PeekPane["transcript"]; gen?: string; inKey?: boolean; keyTail?: string;
  /** The "Show commands" answer the cached lines were made under; absent is unknown (treated as on: never trusted). */
  commands?: boolean };

const REPLACED: Tail = { offset: 0, lines: ["[the live view was replaced — starting over]"], state: "replaced" };

/**
 * Advance one run's tail from its offset; `replaced` resets visibly. The
 * offset always moves by the bytes read, even when nothing in them shows
 * (a finished step, a skipped line), and an offset is only ever used
 * against the file it came from. `commands` is the run's own captured
 * "Show commands" answer (store.ts runLiveCommands), read now: lines cached
 * under any other answer (off, on, or unknown) are dropped and the file is
 * read again from its start under this one, on every path — nothing
 * projected with command detail outlives the answer turning off, and a
 * recovered answer shows the detail again.
 */
export function advanceTail(root: string, runId: number, previous: Tail, commands: boolean): Tail {
  const tail: Tail = previous.commands !== commands && (previous.lines.length > 0 || previous.offset > 0)
    ? { offset: 0, lines: [], state: "not-yet" }
    : previous;
  const read = readLiveWindow(root, runId, tail.offset);
  if (!read.ok) {
    if (read.reason === "replaced") return { ...REPLACED, commands };
    return { ...tail, commands, keyTail: validKeyTail(tail.keyTail ?? "") ? tail.keyTail ?? "" : "", state: read.reason === "missing" ? (tail.lines.length === 0 ? "not-yet" : tail.state) : "unreadable" };
  }
  if (tail.gen !== undefined && tail.gen !== read.gen) return { ...REPLACED, gen: read.gen, commands };
  const keys = { inKey: tail.inKey === true, tail: validKeyTail(tail.keyTail ?? "") ? tail.keyTail ?? "" : "" };
  const fresh = liveWindowLines(read, { commands }, keys);
  const lines = [...tail.lines, ...fresh].slice(-PEEK_TAIL_LINES);
  return { offset: read.nextOffset, lines, state: lines.length === 0 ? "not-yet" : "live", gen: read.gen, inKey: keys.inKey, keyTail: keys.tail, commands };
}

/** The stage word for a pane: the machine's own phase, or what precedes it. */
function stageWord(run: { phase: string | null; model: string | null; providerStartedAt: string | null }): string {
  if (run.phase !== null) return run.phase.replace(/-/g, " ");
  return run.providerStartedAt === null ? "preparing workspace" : "the agent is working";
}

export function elapsedWords(startedAt: string, now: Date): string {
  const ms = Math.max(0, now.getTime() - new Date(startedAt).getTime());
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.floor((ms % 60_000) / 1000);
  return minutes >= 60 ? `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m` : `${minutes}m${String(seconds).padStart(2, "0")}s`;
}

/** One snapshot of every live run — the envelope's body, and the TUI's first frame. */
export function snapshotLiveRuns(store: Store, root: string, now: Date, tails: Map<number, Tail> = new Map()): PeekPane[] {
  const panes: PeekPane[] = [];
  for (const run of store.liveRuns(now)) {
    const previous = tails.get(run.id) ?? { offset: 0, lines: [], state: "not-yet" as const };
    const tail = advanceTail(root, run.id, previous, runLiveCommands(store, run.id, now));
    tails.set(run.id, tail);
    panes.push({
      runId: run.id,
      taskId: run.taskId,
      title: run.title,
      repo: run.repo,
      runner: run.runner,
      role: run.role,
      provider: run.provider,
      model: run.model,
      phase: stageWord(run),
      startedAt: run.startedAt,
      lines: tail.lines,
      transcript: tail.state,
    });
  }
  for (const id of [...tails.keys()]) {
    if (!panes.some(one => one.runId === id)) tails.delete(id);
  }
  return panes;
}

// ---- the frame --------------------------------------------------------------

function fit(text: string, width: number): string {
  const chars = [...text];
  if (chars.length <= width) return text + " ".repeat(width - chars.length);
  return chars.slice(0, Math.max(0, width - 1)).join("") + "…";
}

export function peekUsage(pane: PeekPane): string {
  return pane.cpuPercent === undefined || pane.rssBytes === undefined ? "" : `  ${pane.cpuPercent.toFixed(1)}% CPU  ${Math.round(pane.rssBytes / 1_000_000)} MB`;
}

function header(pane: PeekPane, index: number, now: Date, width: number, focused: boolean): string {
  const left = `${index + 1} · #${pane.runId} ${pane.title}`;
  const details = `${pane.runner} · ${pane.role} · ${pane.phase} · ${elapsedWords(pane.startedAt, now)}`;
  const usage = peekUsage(pane);
  const right = usage && details.length + usage.length + 16 > width
    ? `${elapsedWords(pane.startedAt, now)}${usage}` : details + usage;
  const room = Math.max(0, width - [...right].length - 1);
  const line = `${fit(left, room)} ${right}`;
  return `${ESC}[7m${focused ? `${ESC}[1m` : ""}${fit(line, width)}${ESC}[0m`;
}

/**
 * Compose one frame: panes stacked, each with a header and as many tail
 * lines as its share of the rows allows; the focused pane takes the whole
 * screen. Pure — the loop paints what this returns.
 */
function composeFrame(panes: PeekPane[], size: { columns: number; rows: number }, focus: number | null, now: Date): string {
  const columns = Math.max(20, size.columns);
  const rows = Math.max(4, size.rows);
  const footer = `${ESC}[2m${fit(panes.length === 0 ? "no agent is working right now — q leaves" : `${panes.length} live · 1-${Math.min(9, panes.length)} focus · a all · q leaves`, columns)}${ESC}[0m`;
  const shown = focus !== null && panes[focus] !== undefined ? [panes[focus] as PeekPane] : panes;
  const out: string[] = [];
  if (shown.length === 0) {
    out.push(fit("", columns));
    out.push(fit("  nothing to peek at: no run is open.", columns));
    for (let i = out.length; i < rows - 1; i += 1) out.push(fit("", columns));
    out.push(footer);
    return out.join("\n");
  }
  const body = rows - 1;
  const share = Math.max(2, Math.floor(body / shown.length));
  for (const [i, pane] of shown.entries()) {
    const index = focus !== null && panes[focus] !== undefined ? focus : i;
    const height = i === shown.length - 1 ? body - share * (shown.length - 1) : share;
    out.push(header(pane, index, now, columns, focus !== null));
    const lines = pane.lines.length === 0
      ? [pane.transcript === "not-yet" ? "  (no transcript yet — the agent has not spoken)" : pane.transcript === "unreadable" ? "  (the live file could not be read)" : "  …"]
      : pane.lines.slice(-(height - 1)).map(one => `  ${one}`);
    for (let r = 0; r < height - 1; r += 1) out.push(fit(lines[r] ?? "", columns));
  }
  while (out.length < rows - 1) out.push(fit("", columns));
  out.push(footer);
  return out.slice(0, rows).join("\n");
}

// ---- the loop ---------------------------------------------------------------

export type PeekIo = {
  stdout: NodeJS.WriteStream & { columns?: number; rows?: number };
  stdin: NodeJS.ReadStream & { setRawMode?: (raw: boolean) => void; isRaw?: boolean };
};

/**
 * Follow live runs until `q` (or, watching one run, until it finishes).
 * Resolves with the exit code.
 */
export async function runPeek(
  store: Store,
  root: string,
  options: { runId?: number; io: PeekIo; clock?: () => Date; intervalMs?: number },
): Promise<number> {
  const { io } = options;
  const clock = options.clock ?? (() => new Date());
  const tails = new Map<number, Tail>();
  let focus: number | null = null;
  let stop = false;
  let finishedWord: string | null = null;

  let frame: PeekPane[] = [];
  const redraw = (): void => {
    const size = { columns: io.stdout.columns ?? 100, rows: io.stdout.rows ?? 30 };
    io.stdout.write(`${ESC}[H${composeFrame(frame, size, options.runId !== undefined ? null : focus, clock())}`);
  };
  const paint = async (): Promise<void> => {
    const now = clock();
    let panes = snapshotLiveRuns(store, root, now, tails);
    if (options.runId !== undefined) {
      panes = panes.filter(one => one.runId === options.runId);
      if (panes.length === 0 && finishedWord === null) {
        const run = store.getRun(options.runId);
        finishedWord = run === null ? "no such run" : `run #${options.runId} finished: ${run.outcome ?? "?"}${run.reason === null ? "" : ` (${run.reason})`}`;
        stop = true;
      }
    }
    frame = await withSessionUsage(store, panes);
    redraw();
  };

  const wasRaw = io.stdin.isRaw === true;
  io.stdout.write(`${ESC}[?1049h${ESC}[?25l${ESC}[2J`);
  io.stdin.setRawMode?.(true);
  io.stdin.resume();
  const onKey = (chunk: Buffer): void => {
    for (const ch of chunk.toString("utf8")) {
      if (ch === "q" || ch === "\u0003") stop = true;
      else if (ch === "a") focus = null;
      else if (ch >= "1" && ch <= "9") focus = Number(ch) - 1;
    }
  };
  io.stdin.on("data", onKey);
  io.stdout.on("resize", redraw);

  try {
    await paint();
    while (!stop) {
      await sleep(options.intervalMs ?? 500);
      await paint();
    }
  } finally {
    io.stdin.removeListener("data", onKey);
    io.stdout.removeListener("resize", redraw);
    io.stdin.setRawMode?.(wasRaw);
    io.stdin.pause();
    io.stdout.write(`${ESC}[?25h${ESC}[?1049l`);
    if (finishedWord !== null) io.stdout.write(`${finishedWord}\n`);
  }
  return 0;
}

// ---- tmux -------------------------------------------------------------------

/** Its own server, on a socket beside Toolroll's database: a build can write the person's tmux settings, and tell a
 * server it can reach to run anything. */
const ownTmux = (): string[] => ["-S", join(dirname(guardedDatabase()), "tmux.sock"), "-f", "/dev/null"];

/**
 * A real tmux session, one window per live run, each running `peek <run>`
 * — for people who like tmux. The plane never becomes tmux's
 * dependant: liveness stays in the store's leases, and this is a view.
 */
export async function openInTmux(
  panes: readonly PeekPane[],
  command: readonly string[],
  run: (file: string, args: readonly string[]) => Promise<{ code: number; stderr: string }>,
  session = "toolroll",
): Promise<{ ok: true; windows: number } | { ok: false; message: string }> {
  if (panes.length === 0) return { ok: false, message: "no run is open — nothing to open a window for" };
  const probe = await run("tmux", ["-V"]);
  if (probe.code !== 0) return { ok: false, message: whyNotRun("tmux") ?? "tmux is not installed (or not on PATH) — `toolroll peek` without --tmux needs nothing" };
  const shellWord = (part: string): string => `'${part.replace(/'/g, "'\\''")}'`;
  const commandFor = (runId: number): string => [...command, "peek", String(runId)].map(shellWord).join(" ");
  const [first, ...rest] = panes;
  const made = await run("tmux", [...ownTmux(), "new-session", "-d", "-s", session, "-n", (first as PeekPane).taskId, commandFor((first as PeekPane).runId)]);
  if (made.code !== 0) return { ok: false, message: `tmux new-session: ${made.stderr.trim() || "refused"} — a session named ${session} may already exist (\`tmux -S ${ownTmux()[1]} attach -t ${session}\`)` };
  for (const pane of rest) {
    await run("tmux", [...ownTmux(), "new-window", "-t", session, "-n", pane.taskId, commandFor(pane.runId)]);
  }
  return { ok: true, windows: panes.length };
}

/** Hand the terminal to tmux and wait for it to come back. */
export function attachTmux(session = "toolroll"): Promise<number> {
  return new Promise(resolve => {
    const child = spawn("tmux", [...ownTmux(), "attach", "-t", session], { stdio: "inherit", env: withoutLeadTokenEnv(process.env) });
    child.on("exit", code => resolve(code ?? 0));
    child.on("error", () => resolve(1));
  });
}
