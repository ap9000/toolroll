import { spawn } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** The native release folder is stable across versions, launcher aliases and
 * workspaces. Lock the directory itself without writing anything into it. */
export function nativeReleases(home: string, tool: "claude" | "codex") {
  return join(home, tool === "claude" ? ".local/share/claude/versions" : ".codex/packages/standalone");
}

async function sharedLease(path: string, directory: boolean, signal?: AbortSignal): Promise<number | null> {
  const s = lstatSync(path, { throwIfNoEntry: false });
  if (!s) return null;
  if (directory && (!s.isDirectory() || realpathSync(path) !== path)) return null;
  if (!directory && (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid?.() || realpathSync(path) !== path || (s.mode & 0o077))) {
    throw Error("Unsafe CLI maintenance lock.");
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn("/usr/bin/perl", ["-T", "-e", "flock(STDIN, 1) or exit 1"], {
        cwd: "/", env: {}, stdio: [fd, "ignore", "ignore"], signal,
      });
      child.once("error", reject);
      child.once("close", code => code === 0 ? resolve() : reject(Error("Couldn’t wait for CLI maintenance.")));
    });
    signal?.throwIfAborted();
    const opened = fstatSync(fd), current = lstatSync(path);
    if (opened.ino !== current.ino || opened.dev !== current.dev) throw Error("CLI installation changed. Try again.");
    return fd;
  } catch (error) { closeSync(fd); throw error; }
}

/** Take shared leases through process admission. Only a competing writer
 * makes this provider wait, without blocking the worker loop. */
export async function withCliLaunch<T>(file: string | null, provider: string, start: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const tool = provider.replace(/-subscription$/, "");
  if (!file || process.platform !== "darwin" || (tool !== "codex" && tool !== "claude")) return start();
  const path = join(dirname(file), "cli-maintenance", tool + ".lock");
  const releases = nativeReleases(homedir(), tool);
  if (!lstatSync(path, { throwIfNoEntry: false }) && !lstatSync(releases, { throwIfNoEntry: false })) return start();
  const local = await sharedLease(path, false, signal);
  let machine: number | null = null;
  try {
    machine = await sharedLease(releases, true, signal);
    return await start();
  } finally {
    if (machine !== null) closeSync(machine);
    if (local !== null) closeSync(local);
  }
}
