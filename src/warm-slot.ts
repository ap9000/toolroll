/** Standby checkouts have stricter requirements than checkouts being discarded. Even a
 * regenerable cache can change what a task runs. Only the pool's own links may travel. */
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { trustedWorktreeBinding } from "./agent-fence.js";
import { matchesSharedLinks } from "./shared-deps.js";
import { processesInStrict } from "./stop-proof.js";
import { safePoolPath, worktreeProcessOccupancy, type WorktreePool } from "./worktree.js";

export const HANDOFF_HOLD = ".warm-handoff";

/** Only absence permits reuse. A malformed hold, a symlink or a read error still blocks the path. */
export function quarantined(path: string): boolean {
  try { return lstatSync(path + HANDOFF_HOLD, { throwIfNoEntry: false }) !== undefined; }
  catch { return true; }
}

/** Publish beside the checkout, outside build write access. Only this transfer, while it
 * still holds the reservation, can release the file it created. A crash leaves it held. */
export function holdHandoff(root: string, path: string, other: string, repo: string, branch: string): () => void {
  if (!safePoolPath(root, path)) throw Error("Unsafe checkout path");
  const file = path + HANDOFF_HOLD;
  const fd = openSync(file, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify({ repo, branch, other }));
    const own = fstatSync(fd);
    return () => {
      if (!safePoolPath(root, path)) throw Error("Unsafe checkout path");
      const now = lstatSync(file);
      if (now.dev !== own.dev || now.ino !== own.ino) throw Error("Checkout hold changed");
      unlinkSync(file);
    };
  } finally { closeSync(fd); }
}

/** Read the actual HEAD in the recorded repository, independent of the private view Git just used. */
export function slotIdentity(repo: string, path: string, poolRoot: string): { gitdir: string; head: string } | null {
  let fd: number | null = null;
  try {
    const { gitdir } = trustedWorktreeBinding(repo, path, [poolRoot]);
    fd = openSync(join(gitdir, "HEAD"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > 1024) return null;
    return { gitdir, head: readFileSync(fd, "utf8").trim() };
  } catch { return null; }
  finally { if (fd !== null) closeSync(fd); }
}

export type SlotCheck = {
  repo: string;
  poolRoot: string;
  runCheckoutGit: WorktreePool["runCheckoutGit"];
  occupied?: (path: string) => boolean;
  depsRoot: string | null;
};

/** Verify the same Git registration, commit and HEAD mode at each boundary. An attached
 * HEAD is permitted only after attaching the task branch, never on a standby slot. */
export async function cleanSlot(
  check: SlotCheck, path: string, gitdir: string, oid: string, depsKey: string | null, branch?: string,
): Promise<boolean> {
  const res = await check.runCheckoutGit(check.repo, path, [
    "status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all", "--ignored=matching", "--ignore-submodules=all",
  ], ["--no-optional-locks"]);
  if (res.code !== 0) return false;
  const lines = res.stdout.split("\0");
  if (!lines.includes(`# branch.oid ${oid}`) || !lines.includes(`# branch.head ${branch ?? "(detached)"}`)) return false;
  for (const line of lines) {
    if (line === "" || line.startsWith("# ")) continue;
    if (line === "! node_modules/" && depsKey !== null) continue;
    return false;
  }
  const identity = slotIdentity(check.repo, path, check.poolRoot);
  if (identity?.gitdir !== gitdir || identity.head !== (branch === undefined ? oid : `ref: refs/heads/${branch}`)) return false;
  try {
    // Moving a checkout also moves its private config. A standby checkout needs none.
    if (lstatSync(join(gitdir, "config.worktree"), { throwIfNoEntry: false }) !== undefined) return false;
    if (depsKey === null) return lstatSync(join(path, "node_modules"), { throwIfNoEntry: false }) === undefined;
    return check.depsRoot !== null && matchesSharedLinks(path, check.depsRoot, depsKey);
  } catch { return false; }
}

/** Fail-closed OS-process occupancy check: true if any live process works inside `path` or the OS listing is unreadable. */
function defaultSlotOccupied(path: string): boolean {
  try { return processesInStrict([path]).size > 0; } catch { return true; }
}

/** Combined lease-marker and OS-process occupancy check; both fail closed on any read error. */
export function isSlotOccupied(path: string, occupied?: (path: string) => boolean): boolean {
  try { if (worktreeProcessOccupancy(path).held) return true; } catch { return true; }
  const check = occupied ?? defaultSlotOccupied;
  try { return check(path); } catch { return true; }
}

/** Refresh and claim use the same detached-only update. Inspect reachability before leaving
 * an old commit behind, then verify the exact HEAD and files again before touching it. */
export async function prepareSlot(
  check: SlotCheck & { inspect: (path: string) => ReturnType<WorktreePool["inspect"]> },
  path: string, depsKey: string | null, oid: string,
): Promise<{ gitdir: string; fastForwarded: boolean } | "attached" | null> {
  const { repo, poolRoot, occupied } = check;
  if (quarantined(path) || isSlotOccupied(path, occupied)) return null;
  const identity = slotIdentity(repo, path, poolRoot);
  if (identity === null) return null;
  const { gitdir, head } = identity;
  if (head.startsWith("ref: ")) return "attached";
  if (!/^[0-9a-f]{40,64}$/.test(head)) return null;
  const fastForwarded = head !== oid;
  if (fastForwarded && (await check.inspect(path) !== "clean" || isSlotOccupied(path, occupied))) return null;
  if (!await cleanSlot(check, path, gitdir, head, depsKey)) {
    return slotIdentity(repo, path, poolRoot)?.head.startsWith("ref: ") ? "attached" : null;
  }
  if (fastForwarded) {
    // Unlike reset, this cannot move a branch even if a switch races the final check.
    const moved = await check.runCheckoutGit(repo, path, ["checkout", "--detach", "--no-overwrite-ignore", oid]);
    if (moved.code !== 0 || !await cleanSlot(check, path, gitdir, oid, depsKey)) return null;
  }
  return { gitdir, fastForwarded };
}
