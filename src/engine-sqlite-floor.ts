/**
 * SQLite WAL-reset corruption bug floor check for multi-process WAL coexistence (Slices 1–4).
 *
 * SQLite's documented WAL-reset corruption bug (https://sqlite.org/wal.html#the_wal_reset_bug)
 * affects 3.7.0–3.51.2 under concurrent writers + checkpoints and was fixed in 3.51.3
 * (backported to 3.50.7 and 3.44.6). Rust bundles SQLite >= 3.54.0 via libsqlite3-sys >= 0.39.0;
 * Node processes participating in multi-process WAL coexistence with toolroll-engine MUST also
 * bundle a patched SQLite version.
 */

import { spawnSync } from "node:child_process";
import { accessSync, constants, readdirSync, realpathSync, statSync } from "node:fs";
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

/** Which Node releases have a patched SQLite, in a person's words (checked against each line's bundled SQLite). */
export const PATCHED_NODE_WORDS = "Node 22.23 or newer, Node 24.21 or newer, or Node 26";

/** Guidance message when Node's bundled SQLite is unpatched for multi-process WAL coexistence. */
export function nodeSqliteCoexistenceProblem(
  sqliteVersion: string | null | undefined = (process.versions as { sqlite?: string }).sqlite,
  nodeVersion: string = process.versions.node,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (isPatchedNodeSqlite(sqliteVersion)) return null;
  const how = platform === "darwin" ? " (for example `nvm install 24` or `brew install node`)" : " (for example `nvm install 24`)";
  return `This Node (${nodeVersion}) bundles SQLite ${sqliteVersion ?? "of an unknown version"}, which has SQLite's WAL-reset bug (fixed in 3.51.3, and in 3.50.7 and 3.44.6): Toolroll's engine and its Node processes share the database, so it won't run them on it. ${PATCHED_NODE_WORDS} works${how}.`;
}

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

/** Where a Node is usually installed on this computer: nvm's versions, Homebrew's, and the common system places. */
export function nodeCandidates(home: string, read: (dir: string) => string[] = dir => { try { return readdirSync(dir); } catch { return []; } }): string[] {
  const out = [
    ...read(join(home, ".nvm", "versions", "node")).map(one => join(home, ".nvm", "versions", "node", one, "bin", "node")),
    ...read(join(home, ".local", "share", "fnm", "node-versions")).map(one => join(home, ".local", "share", "fnm", "node-versions", one, "installation", "bin", "node")),
    ...["/opt/homebrew/opt", "/usr/local/opt"].flatMap(root => read(root).filter(one => one === "node" || one.startsWith("node@")).map(one => join(root, one, "bin", "node"))),
    "/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node",
  ];
  return [...new Set(out)];
}

const versionKey = (v: string): number[] => v.split(".").map(part => Number.parseInt(part, 10) || 0);
const newerFirst = (a: NodeRuntime, b: NodeRuntime): number => {
  const [x, y] = [versionKey(a.version), versionKey(b.version)];
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0);
  return a.path.localeCompare(b.path);
};

/** Patched Nodes already installed here, for `arch`, newest first (one per real executable). */
export function patchedNodesNearby(home: string, arch: string = process.arch, read: (path: string) => NodeRuntime | { problem: string } = readNodeRuntime,
  candidates: readonly string[] = nodeCandidates(home)): NodeRuntime[] {
  const seen = new Set<string>();
  const found: NodeRuntime[] = [];
  for (const path of candidates) {
    let real = path;
    try { real = realpathSync(path); } catch { continue; }
    if (seen.has(real)) continue;
    seen.add(real);
    const one = read(path);
    if ("problem" in one || one.arch !== arch || !isPatchedNodeSqlite(one.sqlite)) continue;
    found.push(one);
  }
  return found.sort(newerFirst);
}

/** Why the Node `who` runs can't run this release, what works, and the one step that fixes it ("Nothing was changed."
 * is the caller's to add). `found`: patched Nodes already here (patchedNodesNearby). */
export function nodeFloorWords(who: string, runtime: NodeRuntime, found: readonly NodeRuntime[], fix: (node: string) => string): string {
  const head = `${who} runs Node ${runtime.version} (${runtime.path}), whose SQLite ${runtime.sqlite || "(unknown version)"} has the WAL-reset bug that can corrupt the database once Toolroll's engine shares it. ${PATCHED_NODE_WORDS} works (any Node whose SQLite is 3.51.3 or newer).`;
  const best = found[0];
  if (best !== undefined) {
    const others = found.slice(1, 3).map(one => `${one.path} (Node ${one.version})`);
    return `${head} A patched Node is already installed: ${best.path} (Node ${best.version}, SQLite ${best.sqlite}). To move to it, run: ${fix(best.path)}${others.length > 0 ? ` (also patched: ${others.join(", ")})` : ""}.`;
  }
  return `${head} Install one (for example \`nvm install 24\`${process.platform === "darwin" ? " or `brew install node`" : ""}), then run: ${fix("<path to its node>")}.`;
}

/** Throws if the running Node runtime bundles an unpatched SQLite version. */
export function assertPatchedNodeSqliteForCoexistence(
  sqliteVersion: string | undefined = (process.versions as { sqlite?: string }).sqlite,
  nodeVersion: string = process.versions.node,
  platform: NodeJS.Platform = process.platform,
): void {
  const problem = nodeSqliteCoexistenceProblem(sqliteVersion, nodeVersion, platform);
  if (problem !== null) throw new Error(problem);
}
