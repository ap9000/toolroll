/**
 * SQLite WAL-reset corruption bug check for multi-process WAL coexistence (Slices 1–4).
 *
 * SQLite's documented WAL-reset corruption bug (https://sqlite.org/wal.html#the_wal_reset_bug)
 * affects 3.7.0–3.51.2 under concurrent writers + checkpoints and was fixed in 3.51.3
 * (backported to 3.50.7 and 3.44.6). Rust bundles SQLite >= 3.54.0 via libsqlite3-sys >= 0.39.0.
 *
 * Owner decision (2026-12-08): an unpatched Node SQLite (e.g. distro Node linked to system SQLite
 * 3.49/3.50.x/3.51.0–3.51.2 on Alpine, Fedora, Ubuntu) WARNS once per start rather than refusing,
 * and lists candidate Nodes found on disk without executing any of them. `toolroll update --node <path>`
 * still validates that an explicitly chosen replacement Node has a patched SQLite.
 */

import { spawnSync } from "node:child_process";
import { accessSync, constants, lstatSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

type SqliteVersion = readonly [major: number, minor: number, patch: number];

function parseSqliteVersion(raw: string | undefined): SqliteVersion | null {
  if (typeof raw !== "string") return null;
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(raw.trim());
  if (match === null) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** True when `raw` is a SQLite version patched against the WAL-reset corruption bug (>= 3.51.3, 3.50.7+, or 3.44.6+). */
export function isPatchedNodeSqlite(raw: string | null | undefined): boolean {
  const parsed = parseSqliteVersion(raw ?? undefined);
  if (parsed === null) return false;
  const [major, minor, patch] = parsed;
  if (major > 3) return true;
  if (major < 3) return false;
  if (minor > 51) return true;
  if (minor === 51) return patch >= 3;
  if (minor === 50) return patch >= 7;
  if (minor === 44) return patch >= 6;
  return false;
}

/** Which Node releases bundle a patched SQLite, in a person's words. */
export const PATCHED_NODE_WORDS = "Node 22.23+, 24.21+ or 26";

/** A Node executable on this computer, as it answers for itself. */
export type NodeRuntime = { path: string; version: string; sqlite: string; arch: string };

type Spawn = (file: string, args: readonly string[], options: { encoding: "utf8"; timeout: number; env: NodeJS.ProcessEnv }) => { status: number | null; stdout: string };

/** Ask the Node at `path` for its version, bundled SQLite and architecture (it runs one expression, nothing of ours).
 * A path that isn't an absolute executable file, or doesn't answer, is a problem in words. */
export function readNodeRuntime(path: string, run: Spawn = spawnSync as unknown as Spawn): NodeRuntime | { problem: string } {
  if (!isAbsolute(path)) return { problem: `${path} is not an absolute path to a node executable` };
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return { problem: `${path} is not a file` };
    accessSync(path, constants.X_OK);
  } catch { return { problem: `${path} doesn't exist or can't be run` }; }
  const answered = run(path, ["-e", "process.stdout.write(JSON.stringify({ v: process.versions.node, s: process.versions.sqlite ?? '', a: process.arch }))"],
    { encoding: "utf8", timeout: 15_000, env: { PATH: "/usr/bin:/bin" } });
  if (answered.status !== 0) return { problem: `${path} didn't run as Node` };
  try {
    const got = JSON.parse(answered.stdout) as { v?: unknown; s?: unknown; a?: unknown };
    if (typeof got.v !== "string" || typeof got.s !== "string" || typeof got.a !== "string") return { problem: `${path} didn't answer as Node` };
    return { path, version: got.v, sqlite: got.s, arch: got.a };
  } catch { return { problem: `${path} didn't answer as Node` }; }
}

/** Where a Node is usually installed on this computer (nvm's versions, fnm's, Homebrew's and the common system
 * places): the paths that exist, listed only. Nothing found is run, trusted or chosen: these folders can be written by
 * anything running as this user, so a Node is switched to only when a person names it (`toolroll update --node`). */
export function nodeCandidates(home: string, read: (dir: string) => string[] = dir => { try { return readdirSync(dir); } catch { return []; } },
  exists: (path: string) => boolean = path => { try { return lstatSync(path).isFile() || lstatSync(path).isSymbolicLink(); } catch { return false; } }): string[] {
  const out = [
    ...read(join(home, ".nvm", "versions", "node")).map(one => join(home, ".nvm", "versions", "node", one, "bin", "node")),
    ...read(join(home, ".local", "share", "fnm", "node-versions")).map(one => join(home, ".local", "share", "fnm", "node-versions", one, "installation", "bin", "node")),
    ...["/opt/homebrew/opt", "/usr/local/opt"].flatMap(root => read(root).filter(one => one === "node" || one.startsWith("node@")).map(one => join(root, one, "bin", "node"))),
    "/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node",
  ];
  return [...new Set(out)].filter(exists);
}

function candidateTail(currentPath: string, candidates: readonly string[]): string {
  const others = candidates.filter(one => one !== currentPath).slice(0, 6);
  if (others.length === 0) return "";
  return ` Node executables on this computer (not checked; \`<path> --version\` says which): ${others.join(", ")}.`;
}

/**
 * Plain-English warning when a Node's SQLite lacks the WAL-reset fix, with installed candidate Node paths
 * listed without executing them. Returns null when the SQLite version is patched.
 */
export function nodeSqliteWarning(
  runtime: Pick<NodeRuntime, "path" | "sqlite"> & { version?: string },
  candidates: readonly string[] = [],
  options: { fix?: (node: string) => string; subject?: string } = {},
): string | null {
  if (isPatchedNodeSqlite(runtime.sqlite)) return null;
  const fix = options.fix ?? ((node: string) => `toolroll update --node ${node} --yes`);
  const sqliteLabel = runtime.sqlite.trim() !== "" ? runtime.sqlite.trim() : "(unknown version)";
  const prefix = options.subject !== undefined
    ? `${options.subject} runs Node ${runtime.version ?? process.versions.node} (${runtime.path}). `
    : "";
  const core = `${prefix}Your Node's SQLite ${sqliteLabel} has a known bug that can rarely corrupt the database when several Toolroll processes share it. Install ${PATCHED_NODE_WORDS} from nodejs.org/nvm/NodeSource — then run: ${fix("<path>")}.`;
  return `${core}${candidateTail(runtime.path, candidates)}`;
}

/** Guidance warning for the running Node's SQLite version (null when patched). */
export function nodeSqliteCoexistenceProblem(
  sqliteVersion: string | null | undefined = (process.versions as { sqlite?: string }).sqlite,
  nodePath: string = process.execPath,
  candidates: readonly string[] = [],
): string | null {
  return nodeSqliteWarning({ path: nodePath, sqlite: sqliteVersion ?? "" }, candidates);
}

/** Refusal wording when a person explicitly passes an unpatched Node to `toolroll update --node <path>`. */
export function nodeSwitchRefusal(
  runtime: NodeRuntime,
  candidates: readonly string[],
  fix: (node: string) => string,
): string {
  const sqliteLabel = runtime.sqlite.trim() !== "" ? runtime.sqlite.trim() : "(unknown version)";
  const tail = candidateTail(runtime.path, candidates);
  return `${runtime.path} runs Node ${runtime.version}, whose SQLite ${sqliteLabel} has the WAL-reset bug; --node requires a Node with a patched SQLite (3.51.3+, 3.50.7+ or 3.44.6+). Install ${PATCHED_NODE_WORDS} from nodejs.org/nvm/NodeSource — then run: ${fix("<path>")}.${tail}`;
}

let warnedThisProcess = false;

/**
 * Emit the unpatched Node SQLite warning at most once per process (unless `force` is set for tests).
 * Returns the warning text when emitted, or null when patched or already emitted in this process.
 */
export function warnUnpatchedNodeSqliteOnce(options: {
  sqlite?: string | null;
  nodePath?: string;
  home?: string;
  candidates?: () => readonly string[];
  write?: (line: string) => void;
  force?: boolean;
} = {}): string | null {
  const sqlite = "sqlite" in options ? options.sqlite : (process.versions as { sqlite?: string }).sqlite;
  if (isPatchedNodeSqlite(sqlite)) return null;
  if (options.force !== true && warnedThisProcess) return null;
  const nodePath = options.nodePath ?? process.execPath;
  const found = (options.candidates ?? (() => nodeCandidates(options.home ?? homedir())))();
  const message = nodeSqliteWarning({ path: nodePath, sqlite: sqlite ?? "" }, found);
  if (message === null) return null;
  if (options.force !== true) warnedThisProcess = true;
  const write = options.write ?? ((line: string) => { process.stderr.write(`${line}\n`); });
  write(`Warning: ${message}`);
  return message;
}

/** Reset the once-per-process warning state (tests only). */
export function resetNodeSqliteWarningForTests(): void {
  warnedThisProcess = false;
}
