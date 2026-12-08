/**
 * The storage sweep: the plane cleans up after itself without anyone running a command.
 * All sweep scanning, process observation, quarantine, orphan stopping, one-time finished
 * checkout cleanup, runtime pruning, dependency pruning, and check-history retention run in
 * one Rust implementation (`tui/crates/toolroll-engine/src/storage_sweep.rs`) on a background-I/O
 * thread (`IOPOL_SCOPE_THREAD`) so disk walks never starve lease heartbeats or SQLite commits.
 *
 * This module owns the shared constants, saved-record readers/formatters (`toolroll storage` and
 * Settings → Storage), and the thin bridge into `toolroll-engine sweep run`.
 */
import { databaseFileOf, execEngineHousekeepingAsync } from "./engine-launch.js";
import { bytesWords } from "./storage.js";
import type { Store } from "./store.js";
import type { WorktreePool } from "./worktree.js";

export const SWEEP_CURSOR = "storage-sweep";
export const SWEEP_EVERY_MS = 86_400_000;
/** A sweep that failed somewhere, or left work for later, runs again this soon. */
export const RETRY_MS = 60 * 60_000;
/** Sweeps kept. */
const KEEP = 30;

type SweepKind = "test temp" | "orphans" | "finished checkouts" | "checkouts" | "runtimes" | "dependencies" | "check history";
export type SweepPart = { kind: SweepKind; count: number; bytes: number; failed: number; more?: boolean; problem?: string; items: string[] };
export type SweepRecord = { at: string; source: "automatic" | "manual"; actor: string; parts: SweepPart[] };

export type SweepDeps = {
  databaseFile: string;
  pool: WorktreePool | null;
  tempRoots: readonly string[];
  actor?: string;
  /** Parent lifecycle only; never sent across IPC. */
  owner?: object;
  /** Override home directory for runtime keep-list lookups (tests). */
  home?: string;
  /** Override in-use runtime paths (tests). */
  inUse?: () => string[];
  /** Override PATH used when scanning installed CLI links (tests). */
  pathEnv?: string;
  /** Grace window between SIGTERM and SIGKILL for orphan processes (ms). */
  graceMs?: number;
};

export function storageSweepOff(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env["TOOLROLL_STORAGE_SWEEP"] ?? "").trim().toLowerCase() === "off";
}

function sweepPayload(deps: SweepDeps, now: Date, save: boolean): Record<string, unknown> {
  return {
    poolRoot: deps.pool?.root ?? null,
    tempRoots: [...deps.tempRoots],
    actor: deps.actor ?? "worker",
    now: now.toISOString(),
    save,
    ...(deps.home !== undefined ? { home: deps.home } : {}),
    ...(deps.inUse !== undefined ? { inUse: deps.inUse() } : {}),
    ...(deps.pathEnv !== undefined ? { pathEnv: deps.pathEnv } : {}),
    ...(deps.graceMs !== undefined ? { graceMs: deps.graceMs } : {}),
  };
}

/** Run the Rust storage sweep and save what it did (and its ledger entry). */
export async function sweepStorage(store: Store, deps: SweepDeps, now: () => Date): Promise<SweepRecord> {
  const dbPath = deps.databaseFile || databaseFileOf(store.handle);
  return execEngineHousekeepingAsync<SweepRecord>(
    "sweep",
    "run",
    sweepPayload(deps, now(), true),
    { dbPath, timeoutMs: 20 * 60_000 },
  );
}

/** Run the Rust storage sweep without saving a `storage_sweep` row (focused test seam). */
export async function executeSweep(store: Store, deps: SweepDeps, now: () => Date): Promise<SweepRecord> {
  const dbPath = deps.databaseFile || databaseFileOf(store.handle);
  return execEngineHousekeepingAsync<SweepRecord>(
    "sweep",
    "run",
    sweepPayload(deps, now(), false),
    { dbPath, timeoutMs: 20 * 60_000 },
  );
}

/** Save what a sweep or a clean-up by hand did (the latest few are kept), with one ledger entry saying it. */
export function saveSweep(store: Store, record: SweepRecord): SweepRecord {
  store.transact(() => {
    store.handle.prepare("INSERT INTO storage_sweep (at, source, actor, result) VALUES (?, ?, ?, ?)").run(record.at, record.source, record.actor, JSON.stringify(record.parts));
    store.handle.prepare("DELETE FROM storage_sweep WHERE id NOT IN (SELECT id FROM storage_sweep ORDER BY id DESC LIMIT ?)").run(KEEP);
  });
  const did = record.parts.some(one => one.count > 0);
  const failed = record.parts.some(one => one.failed > 0 || one.problem !== undefined);
  store.recordAction({
    at: record.at,
    actor: record.actor,
    repo: null,
    taskId: null,
    runId: null,
    action: "storage sweep",
    outcome: failed ? "partial" : did ? "removed" : "nothing due",
    source: record.source === "automatic" ? "policy" : "request",
    detail: sweepWords(record.parts),
  });
  return record;
}

function parseParts(text: string): SweepPart[] {
  try {
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? parsed.filter((one): one is SweepPart => typeof one === "object" && one !== null && typeof (one as SweepPart).kind === "string") : [];
  } catch { return []; }
}

/** The latest sweep (of `source`, or either), or null when there has been none. */
export function lastSweep(store: Store, source?: SweepRecord["source"]): SweepRecord | null {
  const row = store.handle.prepare(`SELECT at, source, actor, result FROM storage_sweep${source === undefined ? "" : " WHERE source = ?"} ORDER BY id DESC LIMIT 1`)
    .get(...(source === undefined ? [] : [source]));
  if (row === undefined) return null;
  return { at: String(row["at"]), source: row["source"] === "manual" ? "manual" : "automatic", actor: String(row["actor"]), parts: parseParts(String(row["result"])) };
}

/** When the next automatic sweep is due, or null when it is off. */
export function nextSweepAt(store: Store): string | null {
  if (storageSweepOff()) return null;
  const last = store.serviceCursor(SWEEP_CURSOR);
  return last === 0 ? null : new Date(last + SWEEP_EVERY_MS).toISOString();
}

const NOUNS: Record<SweepKind, [string, string]> = {
  "test temp": ["test temp folder", "test temp folders"],
  orphans: ["leftover process", "leftover processes"],
  "finished checkouts": ["finished task folder (one-time clean-up)", "finished task folders (one-time clean-up)"],
  checkouts: ["task folder", "task folders"],
  runtimes: ["staged runtime", "staged runtimes"],
  dependencies: ["unused dependency install", "unused dependency installs"],
  "check history": ["old test result", "old test results"],
};

/** What a part looks at, for "Couldn't check …". */
const CHECKED: Record<SweepKind, string> = {
  "test temp": "test temp folders",
  orphans: "processes",
  "finished checkouts": "finished task folders",
  checkouts: "task folders",
  runtimes: "staged runtimes",
  dependencies: "dependency installs",
  "check history": "old test results",
};

function partWords(one: Pick<SweepPart, "kind" | "count">): string {
  return `${one.count.toLocaleString("en-US")} ${NOUNS[one.kind][one.count === 1 ? 0 : 1]}`;
}

function list(items: readonly string[]): string {
  return items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** "Removed 120 test temp folders and 2 task folders, about 1.2 GB. Stopped 1 leftover process. 3 couldn't be removed." */
export function sweepWords(parts: readonly SweepPart[]): string {
  const removed = parts.filter(one => one.kind !== "orphans" && one.count > 0);
  const stopped = parts.find(one => one.kind === "orphans" && one.count > 0);
  const bytes = removed.reduce((sum, one) => sum + one.bytes, 0);
  const failed = parts.reduce((sum, one) => sum + one.failed, 0);
  const problems = parts.filter(one => one.problem !== undefined).map(one => one.kind);
  const said = [
    ...(removed.length === 0 ? [] : [`Removed ${list(removed.map(partWords))}${bytes > 0 ? `, about ${bytesWords(bytes)}` : ""}.`]),
    ...(stopped === undefined ? [] : [`Stopped ${partWords(stopped)}.`]),
    ...(failed === 0 ? [] : [`${failed} couldn't be removed.`]),
    ...(problems.length === 0 ? [] : [`Couldn't check ${list(problems.map(kind => CHECKED[kind]))}.`]),
  ];
  return said.length === 0 ? "Nothing was due." : said.join(" ");
}

/** The details a disclosure shows: each part's paths, problems and what's left for later, one line each. */
export function sweepDetails(parts: readonly SweepPart[]): string[] {
  const lines: string[] = [];
  for (const one of parts) {
    if (one.problem !== undefined) lines.push(`${NOUNS[one.kind][1][0]!.toUpperCase()}${NOUNS[one.kind][1].slice(1)}: ${one.problem}`);
    if (one.more === true) lines.push(`More ${NOUNS[one.kind][1]} are left for the next sweep.`);
    for (const item of one.items) lines.push(item);
    if (one.items.length > 0 && one.count > one.items.length) lines.push(`… and ${(one.count - one.items.length).toLocaleString("en-US")} more ${NOUNS[one.kind][1]}`);
  }
  return lines;
}
