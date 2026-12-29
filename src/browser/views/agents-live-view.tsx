/** The Agents view's Live grid (docs/plans/agents-view.md §1): every running agent as an actionable tile with its live
 * lines, its repairs and helpers nested under it, quick Pause/Resume/Stop controls, and a slide-over Unified
 * Inspector drawer (Live + inline Steer, Live Worktree Diff, Terminal). One scheduler reads each run's live windows
 * (four reads at most, one per file, a deadline each, backoff on failure, all stopped when the page goes), and hears
 * its own room. Tiles keep their order; nothing leaves while the grid is being looked at (pointer over it or focus in
 * it) — changes wait, and the header says so. */
import type { AgentLiveTile } from "../../agents-live.js";
import { FileOverlap } from "./file-overlap.js";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { Badge, cn } from "../ui/index.js";
import { useLiveRoom } from "../live.js";
import { liveWords, stepLine, fleetLine, type NowCard } from "../../activity-line.js";
import { LivePlan, useNow } from "../live-task.js";
import { elapsedWords } from "./elapsed-words.js";
import { applyWindow as applyWorkWindow, emptyConversation, KButton, KTabs, KWorkRecords, type Conversation, type ConversationNote, type WindowAnswer } from "../ui/kit/index.js";
import { Excerpt } from "./result-view.js";
import { FormToken } from "../ui/post-form.js";
import { keyed } from "../mutation-key.js";
import { useBrowserState } from "../render-env.js";
import { SharedBrowserDrawer } from "./shared-browser-panel.js";

type Tile = { runId: number; role: string; taskId: string; title: string; project: string | null; agent: string; model: string | null; modelChange?: string; startedAt: string; endedAt: string | null;
  state: AgentLiveTile["state"]; why: "quiet" | "question" | null; quietSince: string | null; local: boolean; parentRun: number | null;
  taskHref: string | null;
  /** Optional peek summary metadata emitted by the live fleet endpoint (graceful fallback when omitted). */
  now?: string | null;
  current?: NowCard;
  paused?: boolean;
  pauseState?: "paused" | "pausing" | null;
  cpuPercent?: number;
  rssBytes?: number;
  subagentCount?: number;
  changedFiles?: number;
  insertions?: number;
  deletions?: number;
  /** The viewer's own lead chat that filed this task (docs/plans/lead-dispatched-tiles.md): it nests under that lead. */
  filedBy?: { thread: number; chat: "lead" | "project" | "task" } | null };
function withoutUsage({ cpuPercent: _cpu, rssBytes: _rss, ...tile }: Tile): Tile {
  return tile;
}

type Wire = { k: string; at?: string; s?: number; t?: string[]; id?: string; kind?: string; target?: string; once?: boolean; ok?: boolean | null; out?: string[]; parent?: string | null; via?: number; desc?: string };
type FileState = "loading" | "ready" | "off" | "unavailable" | "error";
/** One stream's lines, open steps (by id, in order), and edited file paths observed in-flight. */
type Feed = { lines: string[]; open: [string, string][]; editedFiles: string[] };
type Child = Feed & { s: number; via?: number; desc: string; startedAt: number; endedAt: number | null; ok: boolean | null; expired: boolean };
export type Stream = { main: Feed; children: Map<number, Child>; mainState: FileState; subState: FileState; earlier: boolean; restarted: boolean;
  /** The helpers' file started over (its earlier helpers are gone from view), or more started than it keeps. */
  subRestarted: boolean; over: boolean };
export type Answer = { records?: Wire[]; error?: string; earlier?: boolean; restarted?: boolean };

/** Live worktree diff wire contract (GET /agents/live/run/<id>/diff[?file=<n>]). */
export type LiveDiffFileSummary = { index?: number; path: string; status?: string; added: number; removed: number; binary?: boolean };
export type LiveDiffLine = { kind: string; oldLine?: number | null; newLine?: number | null; text: string };
export type LiveDiffHunk = { header: string; lines: LiveDiffLine[] };
export type LiveDiffResponse = {
  version: number;
  live?: boolean;
  files: LiveDiffFileSummary[];
  totals?: { files: number; added: number; removed: number };
  file?: { path: string; hunks: LiveDiffHunk[] };
};

type RunActionState = {
  paused?: boolean;
  busy?: "pause" | "resume" | "stop" | null;
  message?: string | null;
};

/** A tile keeps its last 200 lines; the agent open full screen keeps 2,000. */
export const FULL_LINES = 2_000;
export const KEEP_LINES = 200, STREAMED = 24, MAX_READS = 4, READ_DEADLINE_MS = 10_000, CHILD_DONE_MS = 30_000, MAX_BACKOFF_MS = 30_000;
const LIVE_DIFF_POLL_MS = 5_000;
const STATE_WORDS: Record<Tile["state"], string> = { working: "Working", paused: "Paused", "needs-you": "Needs you", done: "Done", failed: "Failed", stopped: "Stopped", parked: "Parked" };
const emptyFeed = (): Feed => ({ lines: [], open: [], editedFiles: [] });
/** One stream's record, folded into its feed: words, steps (a one-off step opens nothing), closes by id, output. */
function fold(feed: Feed, one: Wire, keep: number): Feed {
  const lines = [...feed.lines];
  let open = feed.open;
  let editedFiles = feed.editedFiles;
  const text = liveWords(one);
  if (text) lines.push(...text);
  else if (one.k === "step") {
    const words = stepLine(one);
    lines.push(`→ ${words}`);
    if (one.once !== true && one.id !== undefined) open = [...open.filter(([id]) => id !== one.id), [one.id, words]];
    if (one.kind === "edit" && one.target && !editedFiles.includes(one.target)) editedFiles = [...editedFiles, one.target];
  } else if (one.k === "done") { open = open.filter(([id]) => id !== one.id); lines.push(...(one.out ?? []).map(line => `  ${line}`)); if (one.ok === false) lines.push("✗ failed"); }
  else if (one.k === "start") lines.push("The agent session started.");
  else if (one.k === "cut") lines.push("A line was too long to show.");
  else if (one.k === "cap") lines.push("Output stopped at its size limit.");
  return { lines: lines.slice(-keep), open, editedFiles };
}
const stepNow = (feed: Feed): string | null => feed.open.at(-1)?.[1] ?? null;

export const EMPTY: Stream = { main: emptyFeed(), children: new Map(), mainState: "loading", subState: "loading", earlier: false, restarted: false, subRestarted: false, over: false };
const stampOf = (at: string | undefined) => at !== undefined && Number.isFinite(Date.parse(at)) ? Date.parse(at) : Date.now();

/** A window's records into a run's stream: the run's own (main) or its helpers' (sub). A restart starts that file over. */
export function applyWindow(stream: Stream, file: "main" | "sub", answer: Answer, keep = KEEP_LINES): Stream {
  if (answer.error !== undefined) {
    // "missing": nothing written yet (no helpers, or not started) — not a problem; "retry": the reader is trying again.
    if (answer.error === "missing") return file === "main" ? { ...stream, mainState: "ready" } : { ...stream, subState: "ready" };
    const state: FileState = answer.error === "off" ? "off" : answer.error === "gone" || answer.error === "unavailable" ? "unavailable" : "error";
    return file === "main" ? { ...stream, mainState: state } : { ...stream, subState: state };
  }
  const restarted = answer.restarted === true;
  let main = file === "main" && restarted ? { lines: ["Output restarted."], open: [], editedFiles: [] } : stream.main;
  const children = file === "sub" && restarted ? new Map<number, Child>() : new Map(stream.children);
  let over = stream.over && !(file === "sub" && restarted);
  for (const one of answer.records ?? []) {
    if (file === "main") { if (one.s === undefined) main = fold(main, one, keep); continue; }
    if (one.k === "over") { over = true; continue; }
    if (one.s === undefined) continue;
    if (one.k === "child") {
      children.set(one.s, { ...emptyFeed(), s: one.s, ...(one.via === undefined ? {} : { via: one.via }), desc: one.desc ?? "Helper", startedAt: stampOf(one.at), endedAt: null, ok: null, expired: false });
      continue;
    }
    const child = children.get(one.s);
    if (child === undefined) continue;
    // An end with no time (read from a checkpoint) is long past: it never shows as just finished.
    if (one.k === "end") children.set(one.s, { ...child, open: [], endedAt: one.at === undefined ? 0 : Math.max(stampOf(one.at), child.startedAt), ok: one.ok ?? null });
    else children.set(one.s, { ...child, ...fold(child, one, keep) });
  }
  return { ...stream, main, children, over, earlier: stream.earlier || answer.earlier === true, restarted: stream.restarted || restarted,
    subRestarted: file === "sub" ? stream.subRestarted || restarted : stream.subRestarted,
    ...(file === "main" ? { mainState: "ready" as const } : { subState: "ready" as const }) };
}

export type Scheduler = { want(keys: string[]): void; keep(keys: Set<string>): void; dispose(): void };
/** One reader for the whole page: at most MAX_READS at once and one per file; a nudge marks a file pending, and a
 * read that ends with more written (or a nudge meanwhile) goes again; each read has a deadline; a failure backs off
 * (doubling up to 30 s, or as long as the server asks); the page going aborts every read and drops the rest. */
export function createScheduler(onRead: (key: string, answer: Answer) => void, fetcher: typeof fetch = (...args) => fetch(...args)): Scheduler {
  const cursors = new Map<string, string>(), pending = new Set<string>(), running = new Map<string, AbortController>();
  const retryAt = new Map<string, number>(), delay = new Map<string, number>();
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const later = () => {
    if (disposed || timer !== null || pending.size === 0) return;
    const next = Math.min(...[...pending].map(key => retryAt.get(key) ?? Date.now()));
    timer = setTimeout(() => { timer = null; pump(); }, Math.max(50, next - Date.now()));
  };
  const fail = (key: string, waitMs?: number) => {
    // Our own backoff doubles up to 30 s; a server that asks for longer is given what it asks.
    const step = Math.min(MAX_BACKOFF_MS, (delay.get(key) ?? 500) * 2);
    delay.set(key, step);
    retryAt.set(key, Date.now() + Math.max(step, waitMs ?? 0));
    pending.add(key);
    onRead(key, { error: "retry" });
  };
  const askedWait = (value: string | null): number | undefined => {
    if (value === null) return undefined;
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
    const at = Date.parse(value);
    return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
  };
  const pump = (): void => {
    if (disposed) return;
    for (const key of [...pending]) {
      if (running.size >= MAX_READS) break;
      if (running.has(key) || (retryAt.get(key) ?? 0) > Date.now()) continue;
      pending.delete(key);
      const controller = new AbortController();
      running.set(key, controller);
      const [run, file] = key.split(":") as [string, string];
      const cursor = cursors.get(key);
      const deadline = setTimeout(() => controller.abort(), READ_DEADLINE_MS);
      fetcher(`/agents/live/${run}?file=${file}${cursor === undefined ? "" : `&cursor=${encodeURIComponent(cursor)}`}`, { signal: controller.signal, credentials: "same-origin" })
        .then(async response => {
          if (disposed) return;
          if (response.status === 404) { onRead(key, { error: "gone" }); return; }
          if (!response.ok) { fail(key, askedWait(response.headers.get("retry-after"))); return; }
          const answer = await response.json() as Answer & { cursor?: string; more?: boolean };
          if (disposed) return;
          if (answer.cursor !== undefined) cursors.set(key, answer.cursor);
          delay.delete(key); retryAt.delete(key);
          if (answer.more === true) pending.add(key);
          onRead(key, answer);
        })
        .catch(() => { if (!disposed) fail(key); })
        .finally(() => { clearTimeout(deadline); running.delete(key); if (!disposed) pump(); });
    }
    later();
  };
  return {
    want(keys) { if (disposed) return; for (const key of keys) pending.add(key); pump(); },
    /** Only these files are read from now on: any other is aborted, dropped and forgotten (its cursor and backoff). */
    keep(keys) {
      for (const key of [...pending, ...running.keys(), ...cursors.keys(), ...retryAt.keys()]) {
        if (keys.has(key)) continue;
        running.get(key)?.abort(); running.delete(key); pending.delete(key); cursors.delete(key); retryAt.delete(key); delay.delete(key);
      }
    },
    dispose() { disposed = true; if (timer !== null) clearTimeout(timer); for (const controller of running.values()) controller.abort(); running.clear(); pending.clear(); },
  };
}

/** A status chip: the shared Badge chip (components/ui/badge.tsx): 20px, the 6px radius, a soft fill,
 * ink words and the tone in the dot. "Needs you" (DESIGN.md, waits on you) is solid ink with paper words; the
 * tile that waits takes the thin full ink outline, never a fill or a stripe. */
type ChipTone = "info" | "success" | "danger" | "neutral" | "needs";
const TONE: Record<Tile["state"], ChipTone> = { working: "info", paused: "neutral", "needs-you": "needs", done: "success", failed: "danger", stopped: "neutral", parked: "neutral" };
const NEEDS_TILE = "border-wait";

function Chip({ tone, children }: { tone: ChipTone; children: string }) {
  return <Badge size="chip" dot tone={tone} data-live-chip>{children}</Badge>;
}

/** The log as a sunken well: mono 12px, as tall as its lines up to a cap, scrollable through what is kept; it follows the
 * newest line until the person scrolls up, then waits, with "Jump to latest". The top fades only when lines are hidden. */
function Lines({ lines, short, tall = false }: { lines: string[]; short: boolean; tall?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const [following, setFollowing] = useState(true);
  const [hiddenAbove, setHiddenAbove] = useState(false);
  useLayoutEffect(() => {
    const node = box.current;
    if (node === null) return;
    if (following) node.scrollTop = node.scrollHeight;
    setHiddenAbove(node.scrollTop > 1);
  });
  if (lines.length === 0) return <p className="text-[12px] text-muted-foreground">No output yet.</p>;
  return <div className="relative">
    <div ref={box} tabIndex={0} role="log" aria-label="Output" onScroll={event => {
      const node = event.currentTarget;
      setFollowing(node.scrollHeight - node.scrollTop - node.clientHeight < 4);
      setHiddenAbove(node.scrollTop > 1);
    }} className={cn("overflow-y-auto overscroll-contain rounded-md border border-border bg-code-bg px-2.5 py-2",
      tall ? "max-h-[60vh]" : short ? "max-h-[calc(4*1.5*12px+1rem)]" : "max-h-[calc(12*1.5*12px+1rem)] phone:max-h-[calc(4*1.5*12px+1rem)]")}>
      <pre className="whitespace-pre-wrap break-words font-mono text-[12px] leading-[1.5] text-foreground" data-live-lines>{lines.join("\n")}</pre>
    </div>
    {hiddenAbove && <span aria-hidden="true" className="pointer-events-none absolute inset-x-px top-px h-6 rounded-t-md bg-[linear-gradient(to_bottom,var(--tr-code-bg)_30%,transparent)]" />}
    {!following && <button type="button" onClick={() => setFollowing(true)} className="absolute bottom-2 right-2 rounded-sm border border-border bg-card px-2 py-0.5 text-[11.5px] text-foreground shadow-pill phone:min-h-11">Jump to latest</button>}
  </div>;
}

/** A nested tile's hairline elbow from its parent's spine; the spine runs on only to the next one. */
const elbow = (last: boolean) => cn("relative pl-5", !last && "pb-2",
  "before:absolute before:left-0 before:top-0 before:h-[22px] before:w-3.5 before:rounded-bl-sm before:border-b before:border-l before:border-border before:content-['']",
  !last && "after:absolute after:bottom-0 after:left-0 after:top-[22px] after:border-l after:border-border after:content-['']");

/** A helper's tile: its description, what it is doing, how long, its lines; its own helpers nested under it. */
function ChildTile({ child, all, now, last }: { child: Child; all: Child[]; now: number; last: boolean }) {
  const words = child.endedAt === null ? null : child.ok === false ? "Ended with an error" : child.ok === true ? "Done" : "Ended";
  const key = child.endedAt === null ? "working" : child.ok === false ? "failed" : child.ok === true ? "done" : "stopped";
  const nested = all.filter(one => one.via === child.s);
  // A hairline elbow from the parent's spine to this tile; the spine runs on only to the next subagent.
  return <li className={elbow(last)} data-live-child={child.s}>
    <article className="flex flex-col gap-2 rounded-card border border-border bg-card p-3">
      <header className="flex items-start gap-2">
        <h3 className="line-clamp-2 min-w-0 flex-1 text-[13px] font-semibold leading-[1.35]" title={child.desc}>{child.desc}</h3>
        {words && <Chip tone={TONE[key]}>{words}</Chip>}
      </header>
      <p className="flex gap-2 text-[12px] text-muted-foreground"><span className="min-w-0 flex-1 truncate">{child.endedAt === null ? stepNow(child) ?? "" : ""}</span>
        <span className="shrink-0 tabular-nums">{elapsedWords(new Date(child.startedAt).toISOString(), child.endedAt ?? now)}</span></p>
      <Lines lines={child.lines} short />
    </article>
    {nested.length > 0 && <ul aria-label={`Helpers of ${child.desc}`} className="ml-4 mt-2 flex flex-col">
      {nested.map((one, index) => <ChildTile key={one.s} child={one} all={all} now={now} last={index === nested.length - 1} />)}</ul>}
  </li>;
}

function Output({ tile, stream, streamed, showLive, tall = false, lost = false }: { tile: Tile; stream: Stream; streamed: boolean; showLive: () => void; tall?: boolean; lost?: boolean }) {
  const quiet = "text-[12px] text-muted-foreground", note = "text-[11.5px] text-muted-foreground";
  const main = !tile.local || stream.mainState === "off" ? <p className={quiet}>Output is on another computer.</p>
    : !streamed ? <p className={cn(quiet, "flex items-center gap-2")}>Not shown live.
      <button type="button" onClick={showLive} className="rounded-sm border border-border bg-card px-2 py-0.5 text-[11.5px] text-foreground phone:min-h-11">Show live</button></p>
    : stream.mainState === "unavailable" ? <p className={quiet}>Output unavailable.</p>
    : <>
      {stream.earlier && <p className={note}>Earlier output isn't shown.</p>}
      {stream.mainState === "error" && <p className={note}>Couldn't read the latest output. Retrying.</p>}
      {stream.mainState === "loading" ? <p className={quiet}>Loading output…</p> : <Lines lines={stream.main.lines} short={false} tall={tall} />}
    </>;
  // The connection and the helpers' file speak for themselves, whatever the run's own output says.
  return <>
    {lost && <p className={note}>Reconnecting… these lines may not be the latest.</p>}
    {main}
    {stream.subState === "unavailable" && <p className={note}>Helpers' output unavailable.</p>}
    {stream.subState === "error" && <p className={note}>Couldn't read the helpers' output. Retrying.</p>}
    {stream.subRestarted && <p className={note}>Helpers' output restarted.</p>}
    {stream.over && <p className={note}>More helpers started than are shown.</p>}
  </>;
}

function actionNonce(prefix: string): string {
  const rand = typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID().replace(/-/g, "").slice(0, 16)
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}-${rand}`;
}

const ACT_BTN = "inline-flex h-7 items-center justify-center rounded-md bg-[var(--tr-surface-raised)] px-2.5 text-[12px] font-medium text-foreground transition-colors hover:bg-[var(--tr-surface-field)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--tr-tint-action)] disabled:opacity-50 phone:min-h-11 phone:px-3";
const ACT_BTN_DANGER = "inline-flex h-7 items-center justify-center rounded-md bg-[var(--tr-danger-soft)] px-2.5 text-[12px] font-medium text-[var(--tr-danger)] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--tr-danger)] disabled:opacity-50 phone:min-h-11 phone:px-3";
const ACT_BTN_PRIMARY = "inline-flex h-7 items-center justify-center rounded-md bg-[var(--tr-tint-action)] px-2.5 text-[12px] font-medium text-[var(--tr-tint-on-action)] transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--tr-tint-action)] disabled:opacity-50 phone:min-h-11 phone:px-3";

function RunCounts({ tile, stream, childrenCount }: { tile: Tile; stream: Stream; childrenCount: number }) {
  const helpers = Math.max(tile.subagentCount ?? 0, childrenCount);
  const touched = tile.changedFiles ?? stream.main.editedFiles.length;
  const usage = tile.endedAt === null && tile.cpuPercent !== undefined && tile.rssBytes !== undefined
    ? `${tile.cpuPercent.toFixed(1)}% CPU  ${Math.round(tile.rssBytes / 1_000_000)} MB` : null;
  if (helpers <= 0 && touched <= 0 && !usage) return null;
  return <div className="flex flex-wrap gap-3 text-body tabular-nums text-muted-foreground">
    {usage && <span data-live-usage className="whitespace-pre-wrap">{usage}</span>}
    {helpers > 0 && <span data-live-helpers={helpers}>
      {helpers} {helpers === 1 ? "helper" : "helpers"}
    </span>}
    {touched > 0 && <span data-live-files={touched}>
      +{touched} {touched === 1 ? "file" : "files"}
    </span>}
  </div>;
}

function RunActionButtons({
  tile,
  actionState,
  onAction,
  onInspect,
}: {
  tile: Tile;
  actionState: RunActionState | undefined;
  onAction: (tile: Tile, kind: "pause" | "resume" | "stop") => void;
  onInspect?: () => void;
}) {
  if (tile.endedAt !== null || tile.taskId === "") {
    if (onInspect === undefined) return null;
    return <div className="agents-live-tile-acts flex flex-wrap items-center gap-2 border-t border-border pt-2.5" data-live-actions={tile.runId}>
      <button type="button" className={ACT_BTN} data-live-inspect={tile.runId} onClick={onInspect}>Inspect</button>
    </div>;
  }
  const paused = actionState?.paused ?? (tile.state === "paused" || tile.paused === true || tile.pauseState === "paused");
  const busy = actionState?.busy ?? null;
  return <div className="agents-live-tile-acts flex flex-wrap items-center gap-2 border-t border-border pt-2.5" data-live-actions={tile.runId}>
    {onInspect !== undefined && <button type="button" className={ACT_BTN_PRIMARY} data-live-inspect={tile.runId}
      onClick={onInspect}>Inspect</button>}
    <div className="flex flex-wrap items-center gap-2 ml-auto">
      {paused
        ? <button type="button" className={cn("agents-live-act-btn", ACT_BTN)} data-live-action="resume" disabled={busy !== null}
            onClick={() => onAction(tile, "resume")}>{busy === "resume" ? "Resuming…" : "Resume"}</button>
        : <button type="button" className={cn("agents-live-act-btn", ACT_BTN)} data-live-action="pause" disabled={busy !== null}
            onClick={() => onAction(tile, "pause")}>{busy === "pause" ? "Pausing…" : "Pause"}</button>}
      <button type="button" className={cn("agents-live-act-btn agents-live-act-btn--danger", ACT_BTN_DANGER)} data-live-action="stop" disabled={busy !== null}
        onClick={() => onAction(tile, "stop")}>{busy === "stop" ? "Stopping…" : "Stop"}</button>
    </div>
    {actionState?.message && <p className="agents-live-act-msg w-full text-[11.5px] text-muted-foreground" role="status" data-live-action-status>{actionState.message}</p>}
  </div>;
}

function LiveTile({ tile, stream, streamed, now, repairs, streams, streamedIds, showLive, openRun, actionStates, onAction, nested }: {
  tile: Tile; stream: Stream; streamed: boolean; now: number;
  repairs: Tile[]; streams: Map<number, Stream>; streamedIds: Set<number>;
  showLive: (run: number) => void; openRun: (run: number) => void;
  actionStates: ReadonlyMap<number, RunActionState>;
  onAction: (tile: Tile, kind: "pause" | "resume" | "stop") => void;
  /** Nested under the lead that filed it: its place among its siblings, for the connector. */
  nested?: { last: boolean };
}) {
  const needsYou = tile.state === "needs-you";
  const line = fleetLine(tile, now);
  const children = [...stream.children.values()].filter(child => !child.expired).sort((a, b) => a.s - b.s);
  const top = children.filter(child => child.via === undefined || !children.some(one => one.s === child.via));
  const meta = [tile.project?.split("/").pop(), tile.role, tile.agent, tile.modelChange ?? tile.model].filter(Boolean).join(" · ");
  return <li className={cn("flex min-w-0 flex-col gap-2", nested !== undefined && elbow(nested.last))} data-live-tile={tile.runId} data-live-state={tile.state}>
    <article className={cn("flex min-w-0 flex-col gap-2.5 rounded-card border bg-card p-3.5", needsYou ? NEEDS_TILE : "border-border")}>
      <header className="flex flex-col gap-1">
        <div className="flex items-start gap-2">
          <h2 className="line-clamp-2 min-w-0 flex-1 text-[15px] font-semibold leading-[1.3]" title={tile.title}>
            <button type="button" data-live-open={tile.runId} onClick={() => openRun(tile.runId)} className="text-left hover:underline hover:underline-offset-4 phone:min-h-11">{tile.title}</button>
          </h2>
          {tile.state !== "working" && <Chip tone={TONE[tile.state]}>{STATE_WORDS[tile.state]}</Chip>}
        </div>
        <p className="font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">{meta}</p>
      </header>
      <p className="flex gap-2 text-[13px]"><span className="min-w-0 flex-1 select-text break-words" data-live-now>{line}</span>
        <span className="shrink-0 text-[12px] tabular-nums text-muted-foreground">{elapsedWords(tile.startedAt, tile.endedAt === null ? now : Date.parse(tile.endedAt))}</span></p>
      <FileOverlap line={tile.current?.fileOverlap} />
      <LivePlan now={tile.current} />
      <RunCounts tile={tile} stream={stream} childrenCount={children.length} />
      <Output tile={tile} stream={stream} streamed={streamed} showLive={() => showLive(tile.runId)} />
      <RunActionButtons tile={tile} actionState={actionStates.get(tile.runId)} onAction={onAction} onInspect={() => openRun(tile.runId)} />
    </article>
    {repairs.length > 0 && <ul aria-label={`Repairs of ${tile.title}`} className="ml-4 flex flex-col gap-2">
      {repairs.map(repair => <LiveTile key={repair.runId} tile={repair} stream={streams.get(repair.runId) ?? EMPTY} streamed={streamedIds.has(repair.runId)} now={now} repairs={[]} streams={streams} streamedIds={streamedIds} showLive={showLive} openRun={openRun} actionStates={actionStates} onAction={onAction} />)}</ul>}
    {top.length > 0 && <ul aria-label={`Helpers of ${tile.title}`} className="ml-4 flex flex-col">
      {top.map((child, index) => <ChildTile key={child.s} child={child} all={children} now={now} last={index === top.length - 1} />)}</ul>}
  </li>;
}

/** Expandable unified hunks for a single changed file inside the Live Diff tab. */
function LiveDiffFileHunks({ runId, fileIndex, initialHunks }: { runId: number; fileIndex: number; initialHunks: LiveDiffHunk[] | null }) {
  const [hunks, setHunks] = useState<LiveDiffHunk[] | null | "error">(initialHunks);
  useEffect(() => {
    if (initialHunks !== null) { setHunks(initialHunks); return; }
    let current = true;
    fetch(`/agents/live/run/${runId}/diff?file=${fileIndex}`, { credentials: "same-origin" })
      .then(response => response.ok ? response.json() : null)
      .then((answer: LiveDiffResponse | null) => {
        if (!current) return;
        setHunks(Array.isArray(answer?.file?.hunks) ? answer.file.hunks : "error");
      })
      .catch(() => { if (current) setHunks("error"); });
    return () => { current = false; };
  }, [runId, fileIndex, initialHunks]);
  if (hunks === null) return <p className="px-3 py-2 text-[12px] text-muted-foreground">Reading hunks…</p>;
  if (hunks === "error") return <p className="px-3 py-2 text-[12px] text-muted-foreground">This file's diff couldn't be read.</p>;
  if (hunks.length === 0) return <p className="px-3 py-2 text-[12px] text-muted-foreground">No hunks for this file.</p>;
  return <div data-live-diff-hunks={fileIndex}>
    {hunks.map((hunk, hunkIdx) => <div key={hunkIdx} className="agents-diff-hunk">
      <div className="agents-diff-hunk-head">{hunk.header}</div>
      <ol className="agents-diff-lines">
        {hunk.lines.map((line, lineIdx) => {
          const isAdd = line.kind === "addition" || line.kind === "add" || line.kind === "+";
          const isDel = line.kind === "deletion" || line.kind === "del" || line.kind === "-";
          return <li key={lineIdx} className={cn("agents-diff-line", isAdd && "agents-diff-line--addition", isDel && "agents-diff-line--deletion")} data-diff-line-kind={line.kind}>
            <span className="agents-diff-ln">{line.oldLine ?? ""}</span>
            <span className="agents-diff-ln">{line.newLine ?? ""}</span>
            <span aria-hidden="true" className="agents-diff-sigil">{isAdd ? "+" : isDel ? "−" : " "}</span>
            <span className="agents-diff-code">{line.text}</span>
          </li>;
        })}
      </ol>
    </div>)}
  </div>;
}

/** Diff tab inside the Slide-Over Unified Inspector Drawer: fetches GET /agents/live/run/<id>/diff with gentle
 * auto-refresh while running, renders changed files & expandable unified hunks, and falls back gracefully. */
function LiveDiffPane({ runId, running, active }: { runId: number; running: boolean; active: boolean }) {
  const [state, setState] = useState<{ status: "loading" } | { status: "empty" } | { status: "ready"; data: LiveDiffResponse }>({ status: "loading" });
  const [expanded, setExpanded] = useState<number | null>(null);
  useEffect(() => {
    if (!active) return;
    let stopped = false;
    let timer = 0;
    const read = async () => {
      try {
        const response = await fetch(`/agents/live/run/${runId}/diff`, { cache: "no-store", credentials: "same-origin" });
        if (stopped) return;
        if (response.status === 404 || !response.ok) {
          setState(previous => previous.status === "ready" ? previous : { status: "empty" });
        } else {
          const data = await response.json() as Partial<LiveDiffResponse> | null;
          if (stopped) return;
          const files = Array.isArray(data?.files) ? data.files : [];
          if (files.length === 0) setState({ status: "empty" });
          else setState({
            status: "ready",
            data: {
              version: data?.version ?? 1,
              files,
              ...(data?.live === undefined ? {} : { live: data.live }),
              ...(data?.totals === undefined ? {} : { totals: data.totals }),
              ...(data?.file === undefined ? {} : { file: data.file }),
            },
          });
        }
      } catch {
        if (!stopped) setState(previous => previous.status === "ready" ? previous : { status: "empty" });
      }
      if (!stopped && running) timer = window.setTimeout(() => void read(), LIVE_DIFF_POLL_MS);
    };
    void read();
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [runId, running, active]);

  if (state.status === "loading") return <p className="text-[12.5px] text-muted-foreground" data-live-diff-loading>Reading worktree diff…</p>;
  if (state.status === "empty") return <div className="flex flex-col gap-2" data-live-diff-empty>
    {running && <div className="agents-diff-head"><span className="agents-diff-badge agents-diff-badge--live" data-live-diff-badge>Live worktree</span></div>}
    <p className="text-[12.5px] text-muted-foreground">No changes yet</p>
  </div>;
  const { data } = state;
  const isLiveWorktree = data.live !== false && running;
  const totalFiles = data.totals?.files ?? data.files.length;
  const totalAdded = data.totals?.added ?? data.files.reduce((sum, one) => sum + one.added, 0);
  const totalRemoved = data.totals?.removed ?? data.files.reduce((sum, one) => sum + one.removed, 0);
  return <div className="flex flex-col gap-3" data-live-diff>
    <div className="agents-diff-head">
      <span className={cn("agents-diff-badge inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11.5px] font-medium", isLiveWorktree ? "agents-diff-badge--live border-[var(--tr-tint-action)]/40 bg-[var(--tr-tint-soft)] text-[var(--tr-tint-action)]" : "border-[var(--tr-separator)] bg-[var(--tr-surface-raised)] text-foreground")} data-live-diff-badge>
        {isLiveWorktree ? "Live worktree" : "Diff snapshot"}
      </span>
      <span className="agents-diff-totals">
        {totalFiles} {totalFiles === 1 ? "file" : "files"} · <span className="agents-add">+{totalAdded}</span> <span className="agents-del">−{totalRemoved}</span>
      </span>
    </div>
    <ul className="agents-diff-list" data-live-diff-files>
      {data.files.map((file, idx) => {
        const fileIndex = file.index ?? idx;
        const isOpen = expanded === fileIndex;
        const inlineHunks = data.file?.path === file.path && Array.isArray(data.file.hunks) ? data.file.hunks : null;
        return <li key={`${fileIndex}:${file.path}`} className="agents-diff-file" data-live-diff-file={file.path}>
          <div className="agents-diff-file-row">
            <span className="agents-diff-file-path" title={file.path}>{file.path}</span>
            <span className="agents-diff-file-stat">
              {file.binary ? <span className="text-muted-foreground">binary</span>
                : <><span className="agents-add">+{file.added}</span><span className="agents-del">−{file.removed}</span></>}
            </span>
            {!file.binary && <button type="button" className={cn("agents-live-act-btn", ACT_BTN)} aria-expanded={isOpen} data-live-diff-toggle={fileIndex}
              onClick={() => setExpanded(isOpen ? null : fileIndex)}>{isOpen ? "Hide" : "Show"}</button>}
          </div>
          {isOpen && <LiveDiffFileHunks runId={runId} fileIndex={fileIndex} initialHunks={inlineHunks} />}
        </li>;
      })}
    </ul>
  </div>;
}

/** Inline steer composer inside the Unified Inspector Drawer (POST /t/<taskId>/steer). */
function InlineSteerComposer({ tile, csrf, onSent }: { tile: Tile; csrf: string; onSent: () => void }) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  if (tile.endedAt !== null || tile.taskId === "") return null;
  const submit = async () => {
    const trimmed = note.trim();
    if (busy || trimmed === "") return;
    setBusy(true);
    setStatus(null);
    try {
      const response = await fetch(`/t/${encodeURIComponent(tile.taskId)}/steer`, {
        method: "POST",
        credentials: "same-origin",
        redirect: "manual",
        headers: keyed({ accept: "application/json" }),
        body: new URLSearchParams({ csrf, run: String(tile.runId), key: actionNonce("live"), note: trimmed, return: "agents" }),
      });
      if (response.ok && (await response.json()).ok === true) {
        setNote("");
        setStatus({ ok: true, text: "Note saved. The agent can read it when it next checks for notes." });
        onSent();
      } else {
        setStatus({ ok: false, text: "Couldn't send note. Try again." });
      }
    } catch {
      setStatus({ ok: false, text: "Couldn't reach Toolroll. Your note is kept." });
    } finally {
      setBusy(false);
    }
  };
  return <div className="agents-inspector-steer" data-inspector-steer>
    <div className="agents-inspector-steer-row">
      <textarea
        className="agents-inspector-steer-input min-h-[38px] max-h-[120px] min-w-0 flex-1 resize-y rounded-md border border-[var(--tr-input-line)] bg-[var(--tr-surface-raised)] px-2.5 py-2 text-[13px] leading-[1.45] text-foreground placeholder:text-muted-foreground focus-visible:border-[var(--tr-tint-action)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--tr-tint-action)]"
        aria-label="Steer this agent"
        placeholder="Steer this agent…"
        rows={2}
        maxLength={4000}
        value={note}
        disabled={busy}
        onChange={event => { setNote(event.target.value); if (status !== null) setStatus(null); }}
        onKeyDown={event => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            void submit();
          }
        }}
      />
      <button type="button" className="agents-inspector-steer-send inline-flex h-[38px] shrink-0 items-center justify-center rounded-md border border-[var(--tr-tint-action)] bg-[var(--tr-tint-action)] px-3.5 text-[12.5px] font-medium text-[var(--tr-tint-on-action)] transition-opacity hover:opacity-90 disabled:opacity-45" data-inspector-steer-send disabled={busy || note.trim() === ""}
        onClick={() => { void submit(); }}>{busy ? "Sending…" : "Steer"}</button>
    </div>
    {status !== null && <p className={cn("text-[12px]", status.ok ? "text-muted-foreground" : "text-destructive")} role="status" data-inspector-steer-status>{status.text}</p>}
  </div>;
}

type InspectorTab = "live" | "diff" | "terminal";

/** Slide-Over Unified Inspector Drawer (replaces read-only FullScreen modal): keyboard-accessible with Escape to close,
 * focus starts on Close and returns to the tile opener. Tabs: Live (main + sub + Steer + Pause/Resume/Stop),
 * Diff (live worktree hunks), Terminal (link to /term?task=<id>&run=<runId>). */
function InspectorDrawer({ runId, tile, stream, streamed, now, lost, csrf, actionState, onAction, onSent, onClose, showLive }: {
  runId: number; tile: Tile | null; stream: Stream; streamed: boolean; now: number; lost: boolean; csrf: string;
  actionState: RunActionState | undefined;
  onAction: (tile: Tile, kind: "pause" | "resume" | "stop") => void;
  onSent: () => void;
  onClose: () => void;
  showLive: () => void;
}) {
  const close = useRef<HTMLButtonElement>(null);
  const [tab, setTab] = useState<InspectorTab>("live");
  const children = [...stream.children.values()].sort((a, b) => a.s - b.s);
  const top = children.filter(child => child.via === undefined || !children.some(one => one.s === child.via));
  const termHref = tile !== null && tile.taskId !== ""
    ? `/term?task=${encodeURIComponent(tile.taskId)}&run=${tile.runId}`
    : `/term?run=${runId}`;
  return <DialogPrimitive.Root open onOpenChange={open => { if (!open) onClose(); }}>
    {/* Inside the view, so its styles (and its scoped reset) apply. */}
    <DialogPrimitive.Portal container={typeof document === "undefined" ? undefined : document.querySelector<HTMLElement>("[data-view]") ?? undefined}>
      <DialogPrimitive.Overlay className="ui-dialog-overlay" />
      <DialogPrimitive.Content data-live-full data-live-inspector={runId} aria-describedby={undefined}
        onOpenAutoFocus={event => { event.preventDefault(); close.current?.focus(); }}
        onCloseAutoFocus={event => {
          event.preventDefault();
          const opener = document.querySelector(`[data-live-open="${runId}"]`) as HTMLElement | null;
          (opener ?? document.querySelector("[data-live-grid]") as HTMLElement | null)?.focus();
        }}
        className="ui-dialog-content agents-inspector-drawer">
        <header className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <DialogPrimitive.Title className="text-[18px] font-semibold leading-[1.3]" data-live-full-title>{tile?.title ?? "This agent isn't on the grid anymore"}</DialogPrimitive.Title>
            {tile !== null && <p className="font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">{[tile.project?.split("/").pop(), tile.role, tile.agent, tile.modelChange ?? tile.model].filter(Boolean).join(" · ")}</p>}
          </div>
          {tile !== null && tile.state !== "working" && <Chip tone={TONE[tile.state]}>{STATE_WORDS[tile.state]}</Chip>}
          <DialogPrimitive.Close ref={close} className={cn("shrink-0", ACT_BTN)}>Close</DialogPrimitive.Close>
        </header>
        <KTabs
          label="Inspector"
          current={tab}
          onChange={key => setTab(key === "diff" || key === "terminal" ? key : "live")}
          items={[
            { key: "live", label: "Live" },
            { key: "diff", label: "Diff" },
            { key: "terminal", label: "Terminal" },
          ]}
        />
        <div className="agents-inspector-body">
          {tab === "live" && <div role="tabpanel" aria-label="Live" data-inspector-panel="live" className="flex flex-col gap-3">
            {tile !== null && <>
              <p className="flex items-center gap-3 text-[13px]">
                <span className="min-w-0 flex-1 select-text break-words">{fleetLine(tile, now)}</span>
                <span className="shrink-0 text-[12px] tabular-nums text-muted-foreground">{elapsedWords(tile.startedAt, tile.endedAt === null ? now : Date.parse(tile.endedAt))}</span>
                {tile.taskHref !== null && <a href={tile.taskHref} className="shrink-0 text-[12.5px] underline decoration-border underline-offset-4 hover:decoration-current phone:inline-flex phone:min-h-11 phone:items-center">Open task</a>}
              </p>
              <FileOverlap line={tile.current?.fileOverlap} />
              <LivePlan now={tile.current} />
              <RunCounts tile={tile} stream={stream} childrenCount={children.length} />
              <RunActionButtons tile={tile} actionState={actionState} onAction={onAction} />
              <Output tile={tile} stream={stream} streamed={streamed} showLive={showLive} tall lost={lost} />
              {top.length > 0 && <section aria-label="Helpers" className="flex flex-col gap-2">
                <h3 className="text-[13px] font-semibold">Helpers <span className="font-normal tabular-nums text-muted-foreground">{children.length}</span></h3>
                <ul className="flex flex-col">{top.map((child, index) => <ChildTile key={child.s} child={child} all={children} now={now} last={index === top.length - 1} />)}</ul>
              </section>}
              <InlineSteerComposer tile={tile} csrf={csrf} onSent={onSent} />
            </>}
          </div>}
          {tab === "diff" && <div role="tabpanel" aria-label="Diff" data-inspector-panel="diff" className="flex flex-col gap-3">
            <LiveDiffPane runId={runId} running={tile !== null && tile.endedAt === null} active={tab === "diff"} />
          </div>}
          {tab === "terminal" && <div role="tabpanel" aria-label="Terminal" data-inspector-panel="terminal" className="flex flex-col gap-3">
            <div className="agents-term-card">
              <p className="text-[13px] text-foreground">Attach to this run's live PTY session in the interactive terminal.</p>
              {tile !== null && <p className="font-mono text-[11.5px] text-muted-foreground">Run #{tile.runId} · {tile.taskId}</p>}
              <a href={termHref} className="agents-term-link" data-inspector-terminal-link>Open interactive terminal ↗</a>
            </div>
          </div>}
        </div>
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  </DialogPrimitive.Root>;
}

/** A lead chat turn of the viewer's own (agents-live-lead.ts): its words already redacted on the server, kept there. */
type Lead = { thread: number; turn: number | null; scope: "lead" | "project" | "task"; title: string; project: string | null; state: "working" | "done" | "failed";
  startedAt: string; endedAt: string | null; stepAt: string[]; doing: string | null; lines: string[]; earlier: boolean; chatHref: string; taskHref: string | null };
const leadMeta = (lead: Lead) => ["lead chat", lead.project?.split("/").pop(), lead.stepAt.length > 1 ? `step ${lead.stepAt.length}` : null].filter(Boolean).join(" · ");

const CHAT_WORDS: Record<NonNullable<Tile["filedBy"]>["chat"], string> = { lead: "lead chat", project: "project chat", task: "task chat" };
/** The runs a lead filed, nested under it (its tile, or its quiet header once its tile has gone), each with its connector. */
function Filed({ thread, runs, label, render }: { thread: number; runs: Tile[]; label: string; render: (tile: Tile, last: boolean) => ReactElement }) {
  return runs.length === 0 ? null : <ul aria-label={label} className="ml-4 flex flex-col" data-live-filed={thread}>{runs.map((tile, index) => render(tile, index === runs.length - 1))}</ul>;
}

/** A lead's own tile: what it is doing, how long, its lines. Watching only; the title opens it full screen. */
function LeadArticle({ lead, now, openLead }: { lead: Lead; now: number; openLead: (thread: number) => void }) {
  return <article className="flex min-w-0 flex-col gap-2.5 rounded-card border border-border bg-card p-3.5">
    <header className="flex flex-col gap-1">
      <div className="flex items-start gap-2">
        <h2 className="line-clamp-2 min-w-0 flex-1 text-[15px] font-semibold leading-[1.3]" title={lead.title}>
          <button type="button" data-live-open-lead={lead.thread} onClick={() => openLead(lead.thread)} className="text-left hover:underline hover:underline-offset-4 phone:min-h-11">{lead.title}</button>
        </h2>
        <Chip tone={TONE[lead.state]}>{STATE_WORDS[lead.state]}</Chip>
      </div>
      <p className="truncate font-mono text-[11px] text-muted-foreground">{leadMeta(lead)}</p>
    </header>
    <p className="flex gap-2 text-[13px]"><span className="min-w-0 flex-1 truncate">{lead.doing ?? ""}</span>
      <span className="shrink-0 text-[12px] tabular-nums text-muted-foreground">{elapsedWords(lead.startedAt, lead.endedAt === null ? now : Date.parse(lead.endedAt))}</span></p>
    {lead.earlier && <p className="text-[11.5px] text-muted-foreground">Earlier lines aren't shown.</p>}
    <Lines lines={lead.lines} short={false} />
  </article>;
}

/** A lead and the runs it filed, as one grid item: its tile while that is shown, else a quiet header (no chip, no lines),
 * there while any of its runs is. One component and one key either way, so the runs under it are never rebuilt (their
 * scroll and follow state stay) when the lead's tile comes or goes: only the heading changes. */
function LeadGroup({ thread, lead, runs, now, openLead, render }: { thread: number; lead: Lead | null; runs: Tile[]; now: number; openLead: (thread: number) => void;
  render: (tile: Tile, last: boolean) => ReactElement }) {
  const projects = [...new Set(runs.map(tile => tile.project?.split("/").pop()).filter(Boolean))].join(", ");
  const words = runs.length === 0 ? "" : `Filed by ${CHAT_WORDS[runs[0]!.filedBy!.chat]}${projects === "" ? "" : ` · ${projects}`}`;
  return <li className="flex min-w-0 flex-col gap-2" {...(lead !== null ? { "data-live-lead": thread, "data-live-state": lead.state } : { "data-live-filed-group": thread })}>
    {lead !== null ? <LeadArticle lead={lead} now={now} openLead={openLead} /> : <p className="truncate text-[12px] text-muted-foreground" title={words}>{words}</p>}
    <Filed thread={thread} runs={runs} label={lead !== null ? `Filed by ${lead.title}` : words} render={render} />
  </li>;
}

/** A lead turn full screen: the same dialog as an agent's, with its chat (and its task, for a task's chat) a link away. */
function LeadFull({ thread, lead, now, lost, onClose, filed }: { thread: number; lead: Lead | null; now: number; lost: boolean; onClose: () => void; filed: Tile[] }) {
  const close = useRef<HTMLButtonElement>(null);
  const link = "shrink-0 text-[12.5px] underline decoration-border underline-offset-4 hover:decoration-current phone:inline-flex phone:min-h-11 phone:items-center";
  return <DialogPrimitive.Root open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogPrimitive.Portal container={typeof document === "undefined" ? undefined : document.querySelector<HTMLElement>("[data-view]") ?? undefined}>
      <DialogPrimitive.Overlay className="ui-dialog-overlay" />
      <DialogPrimitive.Content data-live-full aria-describedby={undefined}
        onOpenAutoFocus={event => { event.preventDefault(); close.current?.focus(); }}
        onCloseAutoFocus={event => {
          event.preventDefault();
          const opener = document.querySelector(`[data-live-open-lead="${thread}"]`) as HTMLElement | null;
          (opener ?? document.querySelector("[data-live-grid]") as HTMLElement | null)?.focus();
        }}
        className="ui-dialog-content flex !w-[min(1100px,calc(100vw-48px))] flex-col gap-3 !p-5 phone:!bottom-0 phone:!left-0 phone:!top-auto phone:!max-h-[calc(100dvh-2rem)] phone:!w-full phone:!rounded-b-none phone:!p-4 phone:!pb-[max(1rem,env(safe-area-inset-bottom))] phone:![transform:none]">
        <header className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <DialogPrimitive.Title className="text-[18px] font-semibold leading-[1.3]" data-live-full-title>{lead?.title ?? "This reply isn't on the grid anymore"}</DialogPrimitive.Title>
            {lead !== null && <p className="truncate font-mono text-[11px] text-muted-foreground">{leadMeta(lead)}</p>}
          </div>
          {lead !== null && <Chip tone={TONE[lead.state]}>{STATE_WORDS[lead.state]}</Chip>}
          <DialogPrimitive.Close ref={close} className={cn("shrink-0", ACT_BTN)}>Close</DialogPrimitive.Close>
        </header>
        {lead !== null && <>
          <p className="flex items-center gap-3 text-[13px]">
            <span className="min-w-0 flex-1 truncate">{lead.doing ?? ""}</span>
            <span className="shrink-0 text-[12px] tabular-nums text-muted-foreground">{elapsedWords(lead.startedAt, lead.endedAt === null ? now : Date.parse(lead.endedAt))}</span>
            <a href={lead.chatHref} className={link}>Open chat</a>
            {lead.taskHref !== null && <a href={lead.taskHref} className={link}>Open task</a>}
          </p>
          {lead.earlier && <p className="text-[11.5px] text-muted-foreground">Earlier lines aren't shown.</p>}
          <Lines lines={lead.lines} short={false} tall />
        </>}
        {/* Said whatever is shown: the turn's lines or, once it has left, the runs it filed (Codex filed r2 #1). */}
        {lost && (lead !== null || filed.length > 0) && <p className="text-[11.5px] text-muted-foreground">Reconnecting… these lines may not be the latest.</p>}
        {/* The runs it filed stay listed after its turn has left the grid: they are still there, under its header. */}
        {filed.length > 0 && <section aria-label="Tasks it filed" className="flex flex-col gap-2" data-live-full-filed>
            <h3 className="text-[13px] font-semibold">Tasks it filed <span className="font-normal tabular-nums text-muted-foreground">{filed.length}</span></h3>
            <ul className="flex flex-col gap-1.5">{filed.map(tile => <li key={tile.runId} className="flex items-center gap-2 text-[13px]">
              <span className="min-w-0 flex-1"><span className="block truncate" title={tile.title}>{tile.title}</span><FileOverlap line={tile.current?.fileOverlap} /></span>
              {(tile.state === "working" || tile.state === "paused") && <span className="min-w-0 flex-1 break-words text-muted-foreground">{fleetLine(tile, now)}</span>}
              {tile.state !== "working" && <Chip tone={TONE[tile.state]}>{STATE_WORDS[tile.state]}</Chip>}
              {tile.taskHref !== null && <a href={tile.taskHref} className={link}>Open task</a>}
            </li>)}</ul>
          </section>}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  </DialogPrimitive.Root>;
}

/** The headline: one sentence that carries the counts. */
function Headline({ working, needsYou, shownLive, local }: { working: number; needsYou: number; shownLive: number; local: number }) {
  const n = (value: number) => <span className="font-semibold tabular-nums text-foreground">{value}</span>;
  return <p className="text-[13px] text-muted-foreground" data-live-headline>
    {n(working)} {working === 1 ? "agent" : "agents"} working{needsYou > 0 && <> · {n(needsYou)} {needsYou === 1 ? "needs" : "need"} you</>}
    {local > shownLive && <> · {n(shownLive)} of {n(local)} shown live</>}
  </p>;
}

/** One of the viewer's own threads, as GET /agents/live/threads lists it (the engine contract's liveThreads row). */
export type ThreadRow = { id: string; title: string; project: string | null; live: boolean; waiting: number; turn: string | null; ended: boolean; stopPending: boolean; ship: string | null;
  turnSeq?: number | null };

/** A thread's one word and its tone, as the terminal places it (thread.rs thread_place): a question waiting, ended,
 * working, shipping, else ready for you. */
export function threadWord(row: ThreadRow): { word: string; tone: ChipTone } {
  if (row.waiting > 0) return { word: "Question", tone: "needs" };
  if (row.ended) return { word: "Ended", tone: "neutral" };
  if (row.turn === "admitted" || row.turn === "running") return { word: "Working", tone: "info" };
  if (row.ship !== null && ["approved", "imported", "armed", "completed", "merging"].includes(row.ship)) return { word: "Shipping", tone: "info" };
  // The latest turn's own end comes first (an older Ship never hides why the newest turn stopped).
  if (row.turn === "unknown") return { word: "Outcome unknown", tone: "neutral" };
  if (row.turn === "interrupted") return { word: "Stopped", tone: "neutral" };
  if (row.ship === "cancelled") return { word: "Ship stopped", tone: "neutral" };
  if (row.ship === "refused" || row.ship === "failed") return { word: "Ship refused", tone: "danger" };
  return { word: "Ready", tone: "neutral" };
}

/** A thread's Ship outcome, kept apart from the thread's own state: the ones its word doesn't already say (the
 * terminal's ship_outcome and the CLI's say the same). */
export function shipOutcome(ship: string | null): string | null {
  return ship === "merged" ? "Ship: Merged" : ship === "sent-back" ? "Ship: sent back" : null;
}

type ThreadRecord = { k: string; at?: string; t?: string[]; id?: string; kind?: string; target?: string; once?: true; ok?: boolean | null; out?: string[]; s?: number };
type ThreadDiffFile = { file: number; path: string; additions: number; deletions: number; binary: boolean };
type ThreadDiffLine = { kind: "context" | "addition" | "deletion" | "meta"; text: string; oldLine: number | null; newLine: number | null };

/** A thread's records as one conversation: the agent's words and steps as a build's, what the person said as their own
 * notes (marked You), each in the order it happened. Text only: nothing read becomes markup. */
export function threadConversation(records: readonly ThreadRecord[], live: boolean): Conversation {
  const wire = records.filter(one => one.s === undefined && one.k !== "you") as NonNullable<WindowAnswer["records"]>;
  const conversation = applyWorkWindow(emptyConversation("thread"), { records: wire, final: !live });
  // A message sorts just before what answered it (the same moment reads as earlier).
  const notes: ConversationNote[] = records.flatMap((one, at) => one.k !== "you" || !Array.isArray(one.t) ? [] : [{
    id: at + 1, author: "You", mine: true, text: one.t.join("\n"), standing: "Sent", readAt: null,
    at: Number.isFinite(Date.parse(one.at ?? "")) ? new Date(Date.parse(one.at!) - 1).toISOString() : "" }]);
  return { ...conversation, notes };
}

/** One file of a thread's changes, read when it is opened: its hunks as a result's changed lines are shown. */
function ThreadDiffFileView({ thread, file }: { thread: string; file: ThreadDiffFile }) {
  const [lines, setLines] = useState<ThreadDiffLine[] | null | "error">(null);
  useEffect(() => {
    let current = true;
    fetch(`/agents/live/thread/${thread}/diff?file=${file.file}`, { credentials: "same-origin" }).then(response => response.ok ? response.json() : null)
      .then((answer: { file?: { hunks?: { lines?: ThreadDiffLine[] }[] } } | null) => {
        if (current) setLines(Array.isArray(answer?.file?.hunks) ? answer.file.hunks.flatMap(hunk => Array.isArray(hunk.lines) ? hunk.lines : []) : "error");
      }).catch(() => { if (current) setLines("error"); });
    return () => { current = false; };
  }, [thread, file.file]);
  if (lines === null) return <p className="text-caption text-muted-foreground">Reading…</p>;
  if (lines === "error") return <p className="text-caption text-muted-foreground">This file's changes couldn't be read.</p>;
  return <Excerpt excerpt={{ path: file.path, cited: true, more: 0,
    lines: lines.map(line => ({ kind: line.kind === "meta" ? "context" : line.kind, line: line.newLine ?? line.oldLine, text: line.text })) }} changesHref={null} />;
}

/** Save as branch (everyday 9, B1): the thread's committed work into the project's repository as toolroll/code-<id>,
 * and the console's words (the git merge to run, or why not). */
function SaveBranch({ id }: { id: string }) {
  const csrf = useContext(FormToken);
  const [said, setSaid] = useState<{ ok: boolean; words: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const save = () => {
    if (busy || csrf === "") return;
    setBusy(true);
    fetch(`/agents/live/thread/${id}/save`, { method: "POST", credentials: "same-origin", headers: keyed({ accept: "application/json" }), body: new URLSearchParams({ csrf }) })
      .then(async response => { const answer = await response.json().catch(() => null) as { outcome?: string; words?: string } | null;
        setSaid({ ok: answer?.outcome === "done", words: typeof answer?.words === "string" ? answer.words : "That didn't go through." }); })
      .catch(() => setSaid({ ok: false, words: "That didn't go through. Check your connection and try again." }))
      .finally(() => setBusy(false));
  };
  return <div className="flex flex-col gap-1" data-live-thread-save>
    <span><KButton sm label={busy ? "Saving…" : "Save as branch"} disabled={busy} onClick={save} /></span>
    {said !== null && <p className={`text-caption ${said.ok ? "text-foreground" : "text-destructive"}`} role="status">{said.words}</p>}
  </div>;
}

/** A thread opened from the list: what was said (yours marked You), and what it changed since it started (its committed
 * work, file by file), with Save as branch. Replies, Ship and End are the terminal's. */
function ThreadDetail({ id }: { id: string }) {
  const [records, setRecords] = useState<ThreadRecord[] | null>(null);
  const [live, setLive] = useState(false);
  const [diff, setDiff] = useState<{ files: ThreadDiffFile[]; problem: string | null; patchTruncated: boolean } | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  useEffect(() => {
    let current = true;
    fetch(`/agents/live/thread/${id}?file=main`, { credentials: "same-origin" }).then(response => response.ok ? response.json() : null)
      .then((answer: { live?: boolean; window?: { ok?: boolean; records?: ThreadRecord[] } } | null) => {
        if (!current) return;
        setLive(answer?.live === true);
        setRecords(answer?.window?.ok === true && Array.isArray(answer.window.records) ? answer.window.records : []);
      }).catch(() => { if (current) setRecords([]); });
    fetch(`/agents/live/thread/${id}/diff`, { credentials: "same-origin" }).then(response => response.ok ? response.json() : null)
      .then((answer: { files?: ThreadDiffFile[]; problem?: string | null; patchTruncated?: boolean } | null) => {
        if (current) setDiff({ files: Array.isArray(answer?.files) ? answer.files : [], problem: answer === null ? "The changes couldn't be read." : answer.problem ?? null, patchTruncated: answer?.patchTruncated === true });
      }).catch(() => { if (current) setDiff({ files: [], problem: "The changes couldn't be read.", patchTruncated: false }); });
    return () => { current = false; };
  }, [id]);
  return <div className="flex flex-col gap-3 pb-2 pl-1" data-live-thread-detail={id}>
    {records === null ? <p className="text-caption text-muted-foreground">Reading…</p>
      : records.length === 0 ? <p className="text-caption text-muted-foreground">Nothing to show here yet.</p>
      : <KWorkRecords conversation={threadConversation(records, live)} live={live} />}
    <section aria-label="Changes" className="flex flex-col gap-2" data-live-thread-diff>
      <h3 className="text-label font-semibold text-foreground">Changes since the thread started</h3>
      {diff === null ? <p className="text-caption text-muted-foreground">Reading…</p>
        : diff.problem !== null ? <p className="text-caption text-muted-foreground">{diff.problem}</p>
        : <ul className="flex flex-col gap-1">{diff.files.map(file => <li key={file.file} className="flex flex-col gap-1">
            <span className="flex min-w-0 items-center gap-2 text-body">
              <span className="min-w-0 truncate font-mono text-foreground">{file.path}</span>
              <span className="shrink-0 tabular-nums text-muted-foreground">{file.binary ? "binary" : `+${file.additions} −${file.deletions}`}</span>
              <span className="ml-auto shrink-0"><KButton variant="ghost" sm label={open === file.file ? "Hide" : "Show"} aria-expanded={open === file.file}
                onClick={() => setOpen(open === file.file ? null : file.file)} /></span>
            </span>
            {open === file.file && <ThreadDiffFileView thread={id} file={file} />}
          </li>)}</ul>}
      {diff?.patchTruncated === true && <p className="text-caption text-muted-foreground">Some files are left out: the change is too large to show here.</p>}
    </section>
    {diff !== null && diff.problem === null && diff.files.length > 0 && <SaveBranch id={id} />}
  </div>;
}

/** The viewer's own interactive agent threads (the owner's D6): where each stands, what was said and what it changed;
 * where to go on with it. */
function Threads({ refreshKey }: { refreshKey: number }) {
  const [rows, setRows] = useState<ThreadRow[]>([]);
  const [opened, setOpened] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    fetch("/agents/live/threads", { credentials: "same-origin" }).then(response => response.ok ? response.json() : null)
      .then((answer: { threads?: ThreadRow[] } | null) => { if (current) setRows(Array.isArray(answer?.threads) ? answer.threads : []); }).catch(() => {});
    return () => { current = false; };
  }, [refreshKey]);
  if (rows.length === 0) return null;
  return <section aria-label="Your threads" className="flex flex-col gap-2 border-t border-border pt-3" data-live-threads>
    <h2 className="text-label font-semibold text-foreground">Your threads</h2>
    <ul className="flex flex-col gap-1">
      {rows.map(row => { const { word, tone } = threadWord(row); return <li key={row.id} className="flex min-w-0 flex-col gap-1" data-live-thread>
        <span className="flex min-w-0 items-center gap-2 text-body">
          <span className="min-w-0 truncate text-foreground">{row.title}</span>
          {row.project !== null && <span className="shrink-0 text-muted-foreground">{row.project}</span>}
          {shipOutcome(row.ship) !== null && <span className="shrink-0 text-muted-foreground">{shipOutcome(row.ship)}</span>}
          <span className="ml-auto shrink-0"><Chip tone={tone}>{word}</Chip></span>
          <KButton variant="ghost" sm label={opened === row.id ? "Close" : "Open"} aria-expanded={opened === row.id} data-live-thread-open={row.id}
            onClick={() => setOpened(opened === row.id ? null : row.id)} />
        </span>
        {opened === row.id && <ThreadDetail id={row.id} />}
      </li>; })}
    </ul>
    <p className="text-caption text-muted-foreground">Reply, ship or end a thread in the terminal: run <code>toolroll</code>, then pick it.</p>
  </section>;
}

export function LiveGrid() {
  const csrf = useContext(FormToken);
  const [tiles, setTiles] = useState<Tile[]>([]);
  const [leads, setLeads] = useState<Lead[]>([]);
  const [shown, setShown] = useState<Tile[]>([]);
  const [streams, setStreams] = useState<Map<number, Stream>>(new Map());
  const [actionStates, setActionStates] = useState<Map<number, RunActionState>>(() => new Map());
  const [loaded, setLoaded] = useState<"loading" | "ready" | "error">("loading");
  const [lost, setLost] = useState(false);
  const [terminals, setTerminals] = useState(0);
  const [browserOpen, setBrowserOpen] = useState(false);
  const pointerIn = useRef(false), focusIn = useRef(false);
  const [holding, setHolding] = useState(false);
  const now = useNow(1_000);
  const scheduler = useRef<Scheduler | null>(null);
  // The agent open full screen (?view=live&run=…, so back and reload work).
  const runOf = () => { const run = Number(new URLSearchParams(location.search).get("run")); return Number.isSafeInteger(run) && run > 0 ? run : null; };
  const [openRunId, setOpenRunId] = useBrowserState<number | null>(() => null, runOf);
  const openRef = useRef<number | null>(openRunId);
  openRef.current = openRunId;
  const streamedIdsRef = useRef<Set<number>>(new Set());
  const grid = useRef<HTMLUListElement>(null);
  const generation = useRef(0);
  useEffect(() => {
    const created = createScheduler((key, answer) => {
      const [run, file] = key.split(":") as [string, "main" | "sub"];
      setStreams(previous => new Map(previous).set(Number(run), applyWindow(previous.get(Number(run)) ?? EMPTY, file, answer, Number(run) === openRef.current ? FULL_LINES : KEEP_LINES)));
    });
    scheduler.current = created;
    return () => { created.dispose(); scheduler.current = null; };
  }, []);
  // The streamed set, one for reading and showing: runs the person asked to show live first, then the newest local runs,
  // up to STREAMED. A tile held on screen while looked at keeps its place in it.
  const [pinned, setPinned] = useState<number[]>([]);
  const candidates = [...tiles, ...shown.filter(old => !tiles.some(tile => tile.runId === old.runId))].filter(tile => tile.local);
  // The agent open full screen comes first, whenever it is one this page may read.
  const streamedIds = new Set([...new Set([...(openRunId !== null && candidates.some(tile => tile.runId === openRunId) ? [openRunId] : []),
    ...pinned.filter(run => candidates.some(tile => tile.runId === run)), ...candidates.map(tile => tile.runId)])].slice(0, STREAMED));
  const streamedKey = [...streamedIds].sort((a, b) => a - b).join(",");
  useEffect(() => {
    const keys = streamedKey === "" ? [] : streamedKey.split(",").flatMap(run => [`${run}:main`, `${run}:sub`]);
    scheduler.current?.keep(new Set(keys));
    scheduler.current?.want(keys);
  }, [streamedKey]);
  streamedIdsRef.current = streamedIds;
  useEffect(() => {
    const moved = () => setOpenRunId(runOf());
    window.addEventListener("popstate", moved);
    return () => window.removeEventListener("popstate", moved);
  }, []);
  const openRun = (run: number) => {
    if (openRef.current === run) return; // already open: one history entry per opening
    openRef.current = run;
    history.pushState({ liveRun: run }, "", `/agents?view=live&run=${run}`);
    setOpenRunId(run);
  };
  const closeRun = () => {
    const run = openRef.current;
    if (run === null) return;
    openRef.current = null;
    if ((history.state as { liveRun?: number } | null)?.liveRun === run) history.back();
    else history.replaceState(null, "", "/agents?view=live");
    setOpenRunId(null);
  };
  // Closing (or switching) gives the run back its tile's retention: what the open view kept beyond 200 lines goes.
  const previousOpen = useRef<number | null>(openRunId);
  useEffect(() => {
    const before = previousOpen.current;
    previousOpen.current = openRunId;
    if (before === null || before === openRunId) return;
    setStreams(previous => {
      const stream = previous.get(before);
      if (stream === undefined) return previous;
      const children = new Map([...stream.children].map(([s, child]) => [s, { ...child, lines: child.lines.slice(-KEEP_LINES) }]));
      return new Map(previous).set(before, { ...stream, main: { ...stream.main, lines: stream.main.lines.slice(-KEEP_LINES) }, children });
    });
  }, [openRunId]);
  // A lead turn open full screen (?view=live&lead=…), the same way.
  const leadOf = () => { if (runOf() !== null) return null; const thread = Number(new URLSearchParams(location.search).get("lead")); return Number.isSafeInteger(thread) && thread > 0 ? thread : null; };
  const [openLeadId, setOpenLeadId] = useBrowserState<number | null>(() => null, leadOf);
  const leadRef = useRef<number | null>(openLeadId);
  leadRef.current = openLeadId;
  useEffect(() => {
    const moved = () => setOpenLeadId(leadOf());
    window.addEventListener("popstate", moved);
    return () => window.removeEventListener("popstate", moved);
  }, []);
  const openLead = (thread: number) => {
    if (leadRef.current === thread) return;
    leadRef.current = thread;
    history.pushState({ liveLead: thread }, "", `/agents?view=live&lead=${thread}`);
    setOpenLeadId(thread);
  };
  const closeLead = () => {
    const thread = leadRef.current;
    if (thread === null) return;
    leadRef.current = null;
    if ((history.state as { liveLead?: number } | null)?.liveLead === thread) history.back();
    else history.replaceState(null, "", "/agents?view=live");
    setOpenLeadId(null);
  };
  const showLive = (run: number) => setPinned(previous => [run, ...previous.filter(one => one !== run)].slice(0, STREAMED));
  const reading = useRef(false);
  const refresh = useCallback((usageOnly = false) => {
    if (document.hidden || (usageOnly && reading.current)) return;
    reading.current = true;
    const mine = ++generation.current;
    const unavailable = () => {
      if (mine !== generation.current) return;
      setTiles(previous => previous.map(withoutUsage));
      setLoaded(previous => previous === "ready" ? "ready" : "error");
    };
    fetch("/agents/live?usage=1", { credentials: "same-origin" }).then(response => response.ok ? response.json() : null).then((answer: { tiles: Tile[]; leads?: Lead[] } | null) => {
      if (mine !== generation.current) return; // a newer read already answered
      if (answer === null) return unavailable();
      setTiles(answer.tiles.map(tile => tile.state === "needs-you" && tile.why === "quiet" ? { ...tile, state: "working" } : tile));
      setLeads(answer.leads ?? []);
      setLoaded("ready");
      if (usageOnly) return;
      // A nudge: every file being shown is read again from its cursor (the selection itself is kept by the effect).
      scheduler.current?.want([...streamedIdsRef.current].flatMap(run => [`${run}:main`, `${run}:sub`]));
    }).catch(unavailable).finally(() => { if (mine === generation.current) reading.current = false; });
  }, []);
  useEffect(() => {
    const resume = () => refresh();
    resume();
    document.addEventListener("visibilitychange", resume);
    return () => document.removeEventListener("visibilitychange", resume);
  }, [refresh]);
  const watching = tiles.some(tile => tile.local && tile.endedAt === null);
  useEffect(() => {
    if (!watching) return;
    const timer = setInterval(() => refresh(true), 5_000);
    return () => clearInterval(timer);
  }, [watching, refresh]);
  useLiveRoom("agents-live", event => {
    if (event === "lost" || event === "retrying") { setLost(true); return; }
    if (event === "change" || event === "reload") { setLost(false); refresh(); }
  });
  useEffect(() => {
    fetch("/term/state", { credentials: "same-origin" }).then(response => response.ok ? response.json() : null)
      .then((state: { sessions?: { endedAt: string | null }[] } | null) => setTerminals((state?.sessions ?? []).filter(one => one.endedAt === null).length)).catch(() => {});
  }, []);
  // Stable order: a tile keeps its place; a new one joins at the end; one that left goes only while nobody is looking.
  const settle = useCallback((hold: boolean) => setShown(previous => {
    const kept = previous.flatMap(old => { const now = tiles.find(tile => tile.runId === old.runId); return now !== undefined ? [now] : hold ? [withoutUsage(old)] : []; });
    return [...kept, ...tiles.filter(tile => !previous.some(old => old.runId === tile.runId)).sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))];
  }), [tiles]);
  useEffect(() => { settle(pointerIn.current || focusIn.current); }, [settle]);
  // Focus can leave without a blur (its element went away): look again each second, and let go when it is gone.
  useEffect(() => {
    if (focusIn.current && grid.current !== null && !grid.current.contains(document.activeElement)) hold(null, false);
  });
  // A finished subagent leaves 30 s after it ended — not while the grid is being looked at, and never back again.
  useEffect(() => {
    if (holding) return;
    setStreams(previous => {
      let changed = false;
      const next = new Map(previous);
      for (const [run, stream] of previous) {
        const due = [...stream.children.values()].filter(child => !child.expired && child.endedAt !== null && now - child.endedAt >= CHILD_DONE_MS);
        if (due.length === 0) continue;
        const children = new Map(stream.children);
        for (const child of due) children.set(child.s, { ...child, expired: true });
        next.set(run, { ...stream, children });
        changed = true;
      }
      return changed ? next : previous;
    });
  }, [now, holding, streams]);
  const hold = (pointer: boolean | null, focus: boolean | null) => {
    if (pointer !== null) pointerIn.current = pointer;
    if (focus !== null) focusIn.current = focus;
    const on = pointerIn.current || focusIn.current;
    setHolding(on);
    if (!on) settle(false);
  };
  const onAction = useCallback((tile: Tile, kind: "pause" | "resume" | "stop") => {
    if (tile.taskId === "") return;
    setActionStates(previous => {
      const next = new Map(previous);
      next.set(tile.runId, { ...previous.get(tile.runId), busy: kind, message: null });
      return next;
    });
    const base = `/t/${encodeURIComponent(tile.taskId)}`;
    const url = kind === "stop" ? `${base}/stop` : `${base}/pause`;
    const body = new URLSearchParams({ csrf, run: String(tile.runId), return: "agents" });
    if (kind === "pause") body.set("request", actionNonce("live"));
    else if (kind === "resume") { body.set("request", actionNonce("live")); body.set("mode", "resume"); }
    void fetch(url, { method: "POST", credentials: "same-origin", redirect: "manual", headers: keyed({ accept: "application/json" }), body })
      .then(response => {
        const ok = response.type === "opaqueredirect" || response.ok;
        setActionStates(previous => {
          const next = new Map(previous);
          const current = previous.get(tile.runId);
          if (ok) {
            next.set(tile.runId, {
              ...current,
              busy: null,
              ...(kind === "pause" ? { paused: true, message: "Paused." }
                : kind === "resume" ? { paused: false, message: "Resuming…" }
                : { message: "Stopping…" }),
            });
          } else {
            next.set(tile.runId, { ...current, busy: null, message: `Couldn't ${kind}. Try again.` });
          }
          return next;
        });
        if (ok) refresh();
      })
      .catch(() => {
        setActionStates(previous => {
          const next = new Map(previous);
          next.set(tile.runId, { ...previous.get(tile.runId), busy: null, message: `Couldn't ${kind}. Check your connection.` });
          return next;
        });
      });
  }, [csrf, refresh]);
  const ids = new Set(shown.map(tile => tile.runId));
  const repairsOf = (runId: number) => shown.filter(tile => tile.role === "repair" && tile.parentRun === runId);
  const parents = shown.filter(tile => !(tile.role === "repair" && tile.parentRun !== null && ids.has(tile.parentRun)));
  // Runs the viewer's own lead filed nest under it: under its tile while that is shown, else under a quiet header; either
  // stands where the first of them stands in the grid's stable order. A run is shown once: nested, never also on its own.
  const filedOf = (thread: number) => parents.filter(tile => tile.filedBy?.thread === thread);
  const renderRun = (tile: Tile, last: boolean) => <LiveTile key={tile.runId} tile={tile} stream={streams.get(tile.runId) ?? EMPTY} streamed={streamedIds.has(tile.runId)} now={now}
    repairs={repairsOf(tile.runId)} streams={streams} streamedIds={streamedIds} showLive={showLive} openRun={openRun} actionStates={actionStates} onAction={onAction} nested={{ last }} />;
  const working = shown.filter(tile => tile.endedAt === null && tile.state !== "paused").length + leads.filter(lead => lead.endedAt === null).length;
  const needsYou = shown.filter(tile => tile.state === "needs-you").length;
  const waiting = tiles.length !== shown.length || tiles.some(tile => !ids.has(tile.runId));
  return <section className="flex w-full flex-col gap-4 outline-none" data-live-grid aria-label="Live" tabIndex={-1}>
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 phone:sticky phone:top-0 phone:z-10 phone:bg-card phone:py-2">
      <Headline working={working} needsYou={needsYou} shownLive={streamedIds.size} local={tiles.filter(tile => tile.local).length} />
      {waiting && holding && <p className="text-[12px] text-muted-foreground">Changes wait while you look.</p>}
      {lost && <p className="text-[12px] text-muted-foreground" role="status">Reconnecting…</p>}
      <div className="ml-auto flex items-center gap-2">
        <button
          type="button"
          data-open-shared-browser=""
          onClick={() => setBrowserOpen(true)}
          className="inline-flex h-7 items-center gap-1.5 rounded-md !border !border-[var(--tr-input-line)] !bg-[var(--tr-surface-raised)] px-2.5 text-[12px] font-medium text-foreground transition-colors hover:!border-[var(--tr-field-line)] hover:!bg-[var(--tr-surface-field)]"
        >
          Shared browser
        </button>
      </div>
    </div>
    {loaded === "error" ? <p className="text-[13px] text-muted-foreground" role="status">Couldn't load the agents. Retrying.</p>
      : loaded === "ready" && parents.length === 0 && leads.length === 0 ? <p className="text-[13px] text-muted-foreground">No agents running.</p>
      : <ul ref={grid} className="grid items-start gap-4 [grid-template-columns:repeat(auto-fill,minmax(min(100%,340px),1fr))]"
          onPointerEnter={() => hold(true, null)} onPointerLeave={() => hold(false, null)}
          onFocus={() => hold(null, true)} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) hold(null, false); }}>
        {leads.filter(lead => filedOf(lead.thread).length === 0).map(lead => <LeadGroup key={`lead-${lead.thread}`} thread={lead.thread} lead={lead} runs={[]} now={now} openLead={openLead} render={renderRun} />)}
        {parents.map(tile => {
          const thread = tile.filedBy?.thread;
          if (thread === undefined) return <LiveTile key={tile.runId} tile={tile} stream={streams.get(tile.runId) ?? EMPTY} streamed={streamedIds.has(tile.runId)} now={now}
            repairs={repairsOf(tile.runId)} streams={streams} streamedIds={streamedIds} showLive={showLive} openRun={openRun} actionStates={actionStates} onAction={onAction} />;
          // The group stands where the first of its runs stands: its lead's tile while that is shown, else its header.
          const group = filedOf(thread), lead = leads.find(one => one.thread === thread);
          return group[0] !== tile ? null : <LeadGroup key={`group-${thread}`} thread={thread} lead={lead ?? null} runs={group} now={now} openLead={openLead} render={renderRun} />;
        })}
      </ul>}
    {openRunId !== null && <InspectorDrawer key={openRunId} runId={openRunId} tile={[...tiles, ...shown].find(tile => tile.runId === openRunId) ?? null} stream={streams.get(openRunId) ?? EMPTY}
      streamed={streamedIds.has(openRunId)} now={now} lost={lost} csrf={csrf} actionState={actionStates.get(openRunId)} onAction={onAction} onSent={refresh} onClose={closeRun} showLive={() => showLive(openRunId)} />}
    {openLeadId !== null && <LeadFull key={`lead-${openLeadId}`} thread={openLeadId} lead={leads.find(lead => lead.thread === openLeadId) ?? null} now={now} lost={lost} onClose={closeLead} filed={shown.filter(tile => tile.filedBy?.thread === openLeadId)} />}
    <SharedBrowserDrawer open={browserOpen} onOpenChange={setBrowserOpen} />
    <Threads refreshKey={tiles.length + leads.length} />
    {terminals > 0 && <p className="border-t border-border pt-3 text-[12px] text-muted-foreground">
      <a href="/term" className="inline-block underline decoration-border underline-offset-4 hover:text-foreground hover:decoration-current phone:min-h-11 phone:py-3"><span className="tabular-nums">{terminals}</span> {terminals === 1 ? "terminal" : "terminals"} you're driving</a></p>}
  </section>;
}
