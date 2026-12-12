import { lstatSync } from "node:fs";
import { detachShared, matchesSharedLinks, readyCopy, sharingFor } from "./shared-deps.js";
import type { Store } from "./store.js";
import { cleanSlot, holdHandoff, isSlotOccupied, slotIdentity, type SlotCheck } from "./warm-slot.js";
import { safePoolPath, type WorktreePool } from "./worktree.js";

export type WarmClaimResult =
  | {
      ok: true;
      slotPath: string;
      baseCommit: string;
      fastForwarded: boolean;
      prelinkedKey: string | null;
      finishHandoff: () => void;
    }
  | { ok: false; reason: string };

export type WarmTransfer = SlotCheck & {
  target: string;
  branch: string;
  oid: string;
  runRepoGit: WorktreePool["runRepoGit"];
};

/** A failed attachment can still have written HEAD. Detach only our unchanged new branch,
 * without rewriting the index or files. Restore by rename even if someone saved edits.
 * If either path or HEAD is in doubt, keep the checkout and its branch for inspection. */
async function restoreWarmSlot(args: WarmTransfer, slot: string, gitdir: string): Promise<boolean> {
  const { poolRoot, repo, target, oid, branch } = args;
  const available = () => safePoolPath(poolRoot, target) && safePoolPath(poolRoot, slot)
    && lstatSync(slot, { throwIfNoEntry: false }) === undefined && !isSlotOccupied(target, args.occupied);
  try {
    if (!available()) return false;
    const identity = slotIdentity(repo, target, poolRoot);
    if (identity?.gitdir !== gitdir) return false;
    if (identity.head === `ref: refs/heads/${branch}`) {
      const detached = await args.runCheckoutGit(repo, target, ["update-ref", "--no-deref", "HEAD", oid, oid]);
      if (detached.code !== 0 || !available()) return false;
    }
    const now = slotIdentity(repo, target, poolRoot);
    if (now?.gitdir !== gitdir || now.head !== oid) return false;
    const moved = await args.runRepoGit(repo, ["worktree", "move", target, slot]);
    const restored = slotIdentity(repo, slot, poolRoot);
    return moved.code === 0 && restored?.gitdir === gitdir && restored.head === oid;
  } catch { return false; }
}

/** The shared manifest and the checkout links are separate proofs. If only the source or
 * setup changed, discard the pool's own links and let the builder run setup as usual. */
export function verifyWarmSetup(
  args: { store: Store; repo: string; target: string; depsRoot: string | null }, key: string,
): { digest: string | null } | null {
  const { store, repo, target, depsRoot } = args;
  if (depsRoot === null || !matchesSharedLinks(target, depsRoot, key)) return null;
  const setup = store.liveWorktreeSetup(repo);
  const direct = setup === null ? null : sharingFor({ repo, worktree: target, setup });
  const matched = setup !== null && direct !== null && (direct.key === key
    ? readyCopy(depsRoot, key) !== null
    : sharingFor({ repo, worktree: target, setup, root: depsRoot })?.key === key);
  if (!matchesSharedLinks(target, depsRoot, key)) return null;
  if (matched && setup !== null) return { digest: setup.digest };
  return detachShared(target, depsRoot) ? { digest: null } : null;
}

/** Once the move starts, a failed Git result alone cannot tell us where the files are.
 * A checkout we cannot account for must block a cold add at the same destination. */
export async function transferWarmSlot(args: WarmTransfer, path: string, gitdir: string, depsKey: string | null, fastForwarded: boolean): Promise<WarmClaimResult> {
  const { repo, poolRoot, target, oid, branch } = args;
  let clearSlot: (() => void) | undefined;
  let clearTarget: (() => void) | undefined;
  try {
    // Branch creation may have outlasted the writer. Occupancy alone misses saved edits.
    if (isSlotOccupied(path, args.occupied) || !await cleanSlot(args, path, gitdir, oid, depsKey)
      || !safePoolPath(poolRoot, target) || lstatSync(target, { throwIfNoEntry: false }) !== undefined) {
      return { ok: false, reason: "slot-changed" };
    }
    // Both reservations are held. Publish the holds before the rename, including for
    // another process reconciling while we wait for Git or after a crash.
    clearSlot = holdHandoff(poolRoot, path, target, repo, branch);
    clearTarget = holdHandoff(poolRoot, target, path, repo, branch);
    const move = await args.runRepoGit(repo, ["worktree", "move", path, target]);
    if (move.code === 0 && await cleanSlot(args, target, gitdir, oid, depsKey) && !isSlotOccupied(target, args.occupied)) {
      const attach = await args.runCheckoutGit(repo, target, ["symbolic-ref", "HEAD", `refs/heads/${branch}`]);
      if (attach.code === 0 && await cleanSlot(args, target, gitdir, oid, depsKey, branch)) {
        clearSlot();
        return { ok: true, slotPath: path, baseCommit: oid, fastForwarded, prelinkedKey: depsKey, finishHandoff: clearTarget };
      }
    }
  } catch { /* Find the checkout before deciding whether it is safe to retry. */ }
  try {
    const original = slotIdentity(repo, path, poolRoot);
    const restored = (original?.gitdir === gitdir && original.head === oid)
      || (clearTarget !== undefined && await restoreWarmSlot(args, path, gitdir));
    if (restored && safePoolPath(poolRoot, target) && lstatSync(target, { throwIfNoEntry: false }) === undefined) {
      clearSlot?.();
      clearTarget?.();
      return { ok: false, reason: "attach-failed" };
    }
  } catch { /* An uncertain return or a hold we cannot clear blocks the retry. */ }
  return { ok: false, reason: "checkout-kept" };
}
