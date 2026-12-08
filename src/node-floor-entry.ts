/**
 * The Node SQLite floor at the process door (engine-sqlite-floor.ts): before a command opens the database, a Node
 * whose SQLite has the WAL-reset bug never goes further. It is never weakened; this only decides what happens instead.
 *
 * 1. A patched Node for this machine is already installed (nvm, fnm, Homebrew, /usr/local, /usr/bin): this process
 *    runs itself again under it, same arguments and environment (once: TOOLROLL_NODE_REEXEC stops a loop), and records
 *    it beside the database so the next update writes it into the service definitions (toolroll-update.ts).
 * 2. None is, and this release was just switched in by an update (an older updater has no Node preflight and can switch
 *    a service or its watches onto it on an old Node): `up` or `watch` starts the automatic restore to the release it
 *    replaced, once per update, and says why and how to fix it.
 * 3. Otherwise it refuses, in words: what runs, what works, and how to get there.
 *
 * `toolroll update` (the way out), help and the version answer on any Node.
 */
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isPatchedNodeSqlite, nodeFloorWords, patchedNodesNearby, readNodeRuntime, type NodeRuntime } from "./engine-sqlite-floor.js";

/** Set on the process this one runs again under a patched Node: it never runs itself again. */
export const REEXEC_ENV = "TOOLROLL_NODE_REEXEC";
/** Beside the database: the patched Node this installation last ran itself again under (readServiceNode). */
export const SERVICE_NODE_FILE = "service-node.json";
/** Beside the database: the update whose automatic restore an old Node already started (once per update). */
const RESTORE_MARK_FILE = "node-floor-restore.json";

/** Commands that answer on any Node: the update (how to move to a patched one) and what reads nothing. */
const ANY_NODE = new Set(["update", "help", "--help", "-h", "--version", "-v", "version"]);
/** Commands that start Toolroll's long-running service: the ones an updater switches in. */
const SERVICE = new Set(["up", "watch"]);

export type NodeFloorSeams = {
  sqlite?: string | undefined;
  node?: { path: string; version: string; arch: string };
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** The script this process runs (process.argv[1]): what a patched Node runs again. */
  script?: string;
  nearby?: (arch: string) => NodeRuntime[];
  reexec?: (node: string, args: readonly string[], env: NodeJS.ProcessEnv) => Promise<number>;
  /** Start the automatic restore of the update that switched this release in; its words, or why it couldn't. */
  restore?: (o: { stateDir: string; databaseFile: string; updateId: string }) => Promise<{ ok: boolean; message: string }>;
  /** The update that switched this release in, if it may still be restored (toolroll-update.ts lastCompletedUpdate). */
  justSwitched?: (stateDir: string) => { id: string; from: string; to: string } | null;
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

/** The patched Node this installation ran itself again under, if it still runs as one (null otherwise). */
export function readServiceNode(stateDir: string, read: (path: string) => NodeRuntime | { problem: string } = readNodeRuntime): NodeRuntime | null {
  let path: unknown;
  try { path = (JSON.parse(readFileSync(join(stateDir, SERVICE_NODE_FILE), "utf8")) as { node?: unknown }).node; } catch { return null; }
  if (typeof path !== "string") return null;
  const runtime = read(path);
  return "problem" in runtime || !isPatchedNodeSqlite(runtime.sqlite) ? null : runtime;
}

function recordServiceNode(stateDir: string, node: NodeRuntime, now: Date): void {
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(stateDir, SERVICE_NODE_FILE), `${JSON.stringify({ version: 1, node: node.path, nodeVersion: node.version, sqlite: node.sqlite, at: now.toISOString() })}\n`, { mode: 0o600 });
  } catch { /* a run without the record still runs on the patched Node */ }
}

/** Claims the restore for this update; false when another start already did (a service and its watches start together). */
function claimRestore(stateDir: string, updateId: string): boolean {
  try {
    if ((JSON.parse(readFileSync(join(stateDir, RESTORE_MARK_FILE), "utf8")) as { id?: unknown }).id === updateId) return false;
  } catch { /* none yet */ }
  try {
    writeFileSync(join(stateDir, RESTORE_MARK_FILE), `${JSON.stringify({ id: updateId, at: new Date().toISOString() })}\n`, { mode: 0o600, flag: "wx" });
    return true;
  } catch {
    // Written by another start just now, or a mark for an earlier update: replaced only when it names another one.
    try {
      if ((JSON.parse(readFileSync(join(stateDir, RESTORE_MARK_FILE), "utf8")) as { id?: unknown }).id === updateId) return false;
      writeFileSync(join(stateDir, RESTORE_MARK_FILE), `${JSON.stringify({ id: updateId, at: new Date().toISOString() })}\n`, { mode: 0o600 });
      return true;
    } catch { return false; }
  }
}

async function defaultReexec(node: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
  const child = spawn(node, [...process.execArgv, ...args], { stdio: "inherit", env });
  const forward = (signal: NodeJS.Signals) => () => { try { child.kill(signal); } catch { /* gone */ } };
  const handlers = (["SIGTERM", "SIGINT", "SIGHUP"] as const).map(signal => [signal, forward(signal)] as const);
  for (const [signal, handler] of handlers) process.on(signal, handler);
  try {
    return await new Promise<number>(done => {
      child.once("error", () => done(1));
      child.once("exit", (code, signal) => done(code ?? (signal === null ? 1 : 128 + (({ SIGTERM: 15, SIGINT: 2, SIGHUP: 1, SIGKILL: 9 } as Record<string, number>)[signal] ?? 1))));
    });
  } finally { for (const [signal, handler] of handlers) process.off(signal, handler); }
}

async function defaultJustSwitched(stateDir: string): Promise<{ id: string; from: string; to: string } | null> {
  const update = await import("./toolroll-update.js");
  const { PACKAGE_VERSION } = await import("./version.js");
  const last = update.lastCompletedUpdate(stateDir);
  if (last === null || last.kind !== "update" || last.to.version !== PACKAGE_VERSION || !update.distNeedsSqliteFloor(last.to.dist)) return null;
  return { id: last.id, from: last.from.version, to: last.to.version };
}

async function defaultRestore(o: { stateDir: string; databaseFile: string }): Promise<{ ok: boolean; message: string }> {
  const update = await import("./toolroll-update.js");
  const prepared = update.prepareRuntimeRollback({ stateDir: o.stateDir, databaseFile: o.databaseFile, actor: "toolroll", when: "now" }, new Date());
  if ("refused" in prepared) return { ok: false, message: prepared.refused };
  try { await update.launchRuntimeUpdate({ databaseFile: o.databaseFile, id: prepared.id }); }
  catch (error) { return { ok: false, message: error instanceof Error ? error.message : String(error) }; }
  return { ok: true, message: `Restoring Toolroll ${prepared.to.version}.` };
}

/**
 * Run before a process opens the database: null to go on, or the exit code when this process ran itself again under a
 * patched Node, started the automatic restore, or refused.
 */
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
  const databaseFile = await databaseOf(argv, env, home);
  const stateDir = dirname(databaseFile);

  // 1. A patched Node already here: run again under it (never twice).
  if (env[REEXEC_ENV] !== "1") {
    const found = (seams.nearby ?? (arch => patchedNodesNearby(home, arch)))(node.arch);
    const best = found[0];
    if (best !== undefined) {
      recordServiceNode(stateDir, best, new Date());
      const script = seams.script ?? process.argv[1] ?? "";
      const pathEnv = [dirname(best.path), ...String(env["PATH"] ?? "").split(":").filter(one => one !== "" && one !== dirname(best.path))].join(":");
      return (seams.reexec ?? defaultReexec)(best.path, [script, ...argv], { ...env, PATH: pathEnv, [REEXEC_ENV]: "1" });
    }
  }

  const fix = (path: string) => `toolroll update --node ${path} --yes`;
  // 2. Just switched in by an update, with no patched Node to run on: the service goes back to what it replaced.
  const service = command === undefined || SERVICE.has(command);
  if (service) {
    const switched = await (seams.justSwitched ?? defaultJustSwitched)(stateDir);
    if (switched !== null && claimRestore(stateDir, switched.id)) {
      const restore = await (seams.restore ?? defaultRestore)({ stateDir, databaseFile, updateId: switched.id });
      write(`Toolroll ${switched.to} can't start on this Node, so ${restore.ok ? `it is going back to ${switched.from}, which the update replaced (${restore.message})` : `it couldn't go back to ${switched.from} by itself (${restore.message})`}. ${nodeFloorWords("This computer", runtime, [], fix)} After that, update again.`);
      return 1;
    }
  }
  // 3. Refused, before anything opens the database.
  write(`Toolroll can't run on this Node. ${nodeFloorWords("This computer", runtime, [], fix)} Nothing was changed.`);
  return 1;
}
