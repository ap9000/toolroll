/**
 * The Node SQLite check at the process door (engine-sqlite-floor.ts): when this Node's SQLite lacks
 * the WAL-reset fix, emit one plain warning per start (listing candidate Nodes on this computer
 * without executing any of them) and let the command proceed normally.
 *
 * Commands that don't use the database (`help`, `--version`) or that report the same warning in
 * their own output (`update`, `doctor`, `status`) stay quiet here so the warning is said once.
 */
import { homedir } from "node:os";
import { isPatchedNodeSqlite, warnUnpatchedNodeSqliteOnce } from "./engine-sqlite-floor.js";

/** Commands that either don't touch the database or emit the SQLite warning in their own output. */
const QUIET_COMMANDS = new Set(["update", "doctor", "status", "help", "--help", "-h", "--version", "-v", "version"]);

export type NodeFloorSeams = {
  sqlite?: string | undefined;
  node?: { path: string; version: string; arch: string };
  home?: string;
  candidates?: () => string[];
  write?: (line: string) => void;
  /** Tests: emit even if this process already warned earlier. */
  force?: boolean;
};

/**
 * Run at CLI entry before a command executes: warns once per start when this Node's SQLite is
 * unpatched, never blocks startup. Returns the warning text when emitted, or null otherwise.
 */
export function nodeFloorEntry(argv: readonly string[], seams: NodeFloorSeams = {}): string | null {
  const sqlite = "sqlite" in seams ? seams.sqlite : process.versions.sqlite;
  if (isPatchedNodeSqlite(sqlite)) return null;
  const command = argv[0];
  if (command !== undefined && QUIET_COMMANDS.has(command)) return null;
  if (argv.some(one => one === "--help" || one === "-h" || one === "--version")) return null;
  return warnUnpatchedNodeSqliteOnce({
    sqlite: sqlite ?? null,
    ...(seams.node === undefined ? {} : { nodePath: seams.node.path }),
    home: seams.home ?? homedir(),
    ...(seams.candidates === undefined ? {} : { candidates: seams.candidates }),
    ...(seams.write === undefined ? {} : { write: seams.write }),
    ...(seams.force === undefined ? {} : { force: seams.force }),
  });
}
