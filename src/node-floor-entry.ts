/**
 * The Node SQLite floor at the process door (engine-sqlite-floor.ts): before a command opens the database, a Node
 * whose SQLite has the WAL-reset bug never goes further. The floor is never weakened, and nothing here runs, trusts or
 * switches to another Node: that happens only when a person names one (`toolroll update --node <path>`).
 *
 * 1. `up` or `watch` started for the first time after an update switched THIS release in (an older updater has no Node
 *    preflight and can switch a service or its watches onto it on an old Node): the automatic restore to the release
 *    it replaced, claimed by exactly one start, and words saying why and how to fix it.
 * 2. Otherwise refused, in words: the Node and its SQLite, which Nodes work, the Node paths found here (listed, never
 *    run), and the exact command.
 *
 * `toolroll update` (the way out), help and the version answer on any Node.
 */
import { closeSync, openSync, realpathSync, rmSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isPatchedNodeSqlite, nodeCandidates, nodeFloorWords, type NodeRuntime } from "./engine-sqlite-floor.js";

/** Beside the database, per update: the claim on that update's automatic restore (one start makes it). */
export const restoreMarkFile = (updateId: string): string => `node-floor-restore.${updateId.replace(/[^A-Za-z0-9-]/g, "_")}.json`;
/** How soon after an update's switch a start still counts as its first: later, a restart is an ordinary one. */
export const FRESH_SWITCH_MS = 15 * 60_000;

/** Commands that answer on any Node: the update (how to move to a patched one) and what reads nothing. */
const ANY_NODE = new Set(["update", "help", "--help", "-h", "--version", "-v", "version"]);
/** Commands that start Toolroll's long-running service: the ones an updater switches in. */
const SERVICE = new Set(["up", "watch"]);

/** The completed update a restore would undo, as its journal says (toolroll-update.ts lastCompletedUpdate). */
export type SwitchedIn = { id: string; kind: string; from: string; to: string; toDist: string; databaseFile: string; finishedAt: string | null; backupPath: string | null };

export type NodeFloorSeams = {
  sqlite?: string | undefined;
  node?: { path: string; version: string; arch: string };
  env?: NodeJS.ProcessEnv;
  home?: string;
  now?: () => Date;
  /** This release's own dist folder (where this module runs from). */
  dist?: string;
  /** This release's version. */
  version?: string;
  candidates?: () => string[];
  lastUpdate?: (stateDir: string) => SwitchedIn | null;
  /** Start the automatic restore of `updateId`; its words, or why it couldn't. */
  restore?: (o: { stateDir: string; databaseFile: string; updateId: string }) => Promise<{ ok: boolean; message: string }>;
  write?: (line: string) => void;
};

/** Where the database is: `--db` when given, else as Toolroll finds it (store.ts databasePath). */
async function databaseOf(argv: readonly string[], env: NodeJS.ProcessEnv, home: string): Promise<string> {
  const at = argv.indexOf("--db");
  if (at >= 0 && argv[at + 1] !== undefined) return argv[at + 1]!;
  const db = argv.find(one => one.startsWith("--db="));
  if (db !== undefined) return db.slice("--db=".length);
  return (await import("./store.js")).databasePath(env, home);
}

const real = (path: string): string | null => { try { return realpathSync(path); } catch { return null; } };

/**
 * Whether this start is the first one after an update switched THIS release in, for THIS database: the update finished
 * within FRESH_SWITCH_MS, its `to` runtime is the one running now, its database is this one, and its backup is there.
 * A normal restart, another database beside it, or any older update never qualifies.
 */
export function restoreEligible(last: SwitchedIn | null, o: { version: string; dist: string; databaseFile: string; now: Date }): last is SwitchedIn {
  if (last === null || last.kind !== "update" || last.to !== o.version || last.finishedAt === null || last.backupPath === null) return false;
  const finished = Date.parse(last.finishedAt);
  if (!Number.isFinite(finished) || o.now.getTime() - finished > FRESH_SWITCH_MS || finished > o.now.getTime() + 60_000) return false;
  const toDist = real(last.toDist), journalDb = real(last.databaseFile);
  return toDist !== null && toDist === real(o.dist) && journalDb !== null && journalDb === real(o.databaseFile) && real(last.backupPath) !== null;
}

/** One start claims the restore: an exclusive create of the mark. Already there (another start, or an earlier claim):
 * not claimed. Returns what lets the claim go again (a restore that couldn't be launched). */
export function claimRestore(stateDir: string, updateId: string, now: Date): (() => void) | null {
  const mark = join(stateDir, restoreMarkFile(updateId));
  let fd: number;
  try { fd = openSync(mark, "wx", 0o600); } catch { return null; }
  try { writeSync(fd, `${JSON.stringify({ id: updateId, at: now.toISOString() })}\n`); } finally { closeSync(fd); }
  return () => { rmSync(mark, { force: true }); };
}

async function defaultLastUpdate(stateDir: string): Promise<SwitchedIn | null> {
  const update = await import("./toolroll-update.js");
  const last = update.lastCompletedUpdate(stateDir);
  return last === null ? null : { id: last.id, kind: last.kind, from: update.replacedRuntime(last).version, to: last.to.version, toDist: last.to.dist, databaseFile: last.databaseFile,
    finishedAt: last.finishedAt ?? null, backupPath: last.backupPath ?? null };
}

async function defaultRestore(o: { stateDir: string; databaseFile: string }): Promise<{ ok: boolean; message: string }> {
  const update = await import("./toolroll-update.js");
  const prepared = update.prepareRuntimeRollback({ stateDir: o.stateDir, databaseFile: o.databaseFile, actor: "toolroll", when: "now" }, new Date());
  if ("refused" in prepared) return { ok: false, message: prepared.refused };
  try { await update.launchRuntimeUpdate({ databaseFile: o.databaseFile, id: prepared.id }); }
  catch (error) {
    update.abandonRuntimeUpdate(o.stateDir, prepared.id, "The restore couldn't be started.", new Date());
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
  return { ok: true, message: `Restoring Toolroll ${prepared.to.version}.` };
}

/** Run before a process opens the database: null to go on, or the exit code when it started the restore or refused. */
export async function nodeFloorEntry(argv: readonly string[], seams: NodeFloorSeams = {}): Promise<number | null> {
  const sqlite = "sqlite" in seams ? seams.sqlite : process.versions.sqlite;
  if (isPatchedNodeSqlite(sqlite)) return null;
  const command = argv[0];
  if (command !== undefined && ANY_NODE.has(command)) return null;
  const env = seams.env ?? process.env;
  const home = seams.home ?? homedir();
  const write = seams.write ?? (line => { process.stderr.write(`${line}\n`); });
  const node = seams.node ?? { path: process.execPath, version: process.versions.node, arch: process.arch };
  const runtime: NodeRuntime = { ...node, sqlite: sqlite ?? "" };
  const words = nodeFloorWords("This computer", runtime, (seams.candidates ?? (() => nodeCandidates(home)))(), path => `toolroll update --node ${path} --yes`);

  const asksHelp = argv.some(one => one === "--help" || one === "-h" || one === "--version");
  if (command !== undefined && SERVICE.has(command) && !asksHelp) {
    const databaseFile = await databaseOf(argv, env, home);
    const stateDir = dirname(databaseFile);
    const last = await (seams.lastUpdate ?? defaultLastUpdate)(stateDir);
    const now = (seams.now ?? (() => new Date()))();
    const here = { version: seams.version ?? (await import("./version.js")).PACKAGE_VERSION, dist: seams.dist ?? dirname(fileURLToPath(import.meta.url)), databaseFile, now };
    const release = restoreEligible(last, here) ? claimRestore(stateDir, last.id, now) : null;
    if (last !== null && release !== null) {
      const restore = await (seams.restore ?? defaultRestore)({ stateDir, databaseFile, updateId: last.id });
      if (!restore.ok) release();
      write(`Toolroll ${last.to} can't start on this Node, so ${restore.ok ? `it is going back to ${last.from}, which the update replaced (${restore.message})` : `it couldn't go back to ${last.from} by itself (${restore.message})`}. ${words} After that, update again.`);
      return 1;
    }
  }
  write(`Toolroll can't run on this Node. ${words} Nothing was changed.`);
  return 1;
}
