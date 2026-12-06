/**
 * Where new task checkouts start when the project has a recorded remote (fresh-base-2026):
 * reads the trusted remote main commit through Toolroll's own private Git directory
 * (remote-main.ts), brings its objects into the project repository under `refs/toolroll/remote-main`
 * via hardened git, and leases from that exact commit SHA when local main is its ancestor.
 *
 * The primary checkout and local `refs/heads/<localBranch>` are never written. Every decision uses
 * the SHA returned by Toolroll's private read — never `refs/toolroll/remote-main` in the shared
 * project repository, which a build can move. Any doubt falls back to `localBranch` with a reason.
 */
import { isAbsolute } from "node:path";
import type { RemoteMainRead, RemoteMains } from "./remote-main.js";
import { teardownGit } from "./teardown-git.js";
import type { Runner } from "./worktree.js";

/** Where the project's Git store keeps the fetched remote main objects (the ref is for reachability; never trusted). */
export const REMOTE_MAIN_REF = "refs/toolroll/remote-main";
const SHA = /^[0-9a-f]{40}$/;

export type StartCommit = {
  /** The trusted remote commit SHA (when `from === "remote"`), or `localBranch` (when `from === "local"`). */
  commit: string;
  from: "remote" | "local";
  /** Why Toolroll stayed on `localBranch`, or null when starting from the recorded remote's main. */
  why: string | null;
};

export type StartCommitOptions = {
  /** Maximum milliseconds to wait for `remotes.read(repo)` before falling back to `localBranch`. */
  waitMs?: number;
};

async function readWithBudget(read: Promise<RemoteMainRead>, waitMs: number | undefined): Promise<RemoteMainRead> {
  if (waitMs === undefined) return read;
  // Detach any late rejection when the timer wins so Node never emits an unhandled rejection.
  void read.then(() => undefined, () => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<RemoteMainRead>(resolve => {
        timer = setTimeout(() => resolve({ ok: false, why: "reading the remote main took too long" }), waitMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Resolve the start commit for new checkouts in `repo`.
 *
 * - Reads the recorded remote's `main` via `remotes.read(repo)` (which checks the private directory
 *   and returns the trusted SHA).
 * - Fetches its objects into `repo` under `refs/toolroll/remote-main` using hardened `teardownGit`.
 * - Verifies `<sha>^{commit}` exists in `repo` and that `refs/heads/<localBranch>` is its ancestor.
 * - Returns `{ commit: sha, from: "remote", why: null }` when local is at or behind remote main;
 *   otherwise falls back to `{ commit: localBranch, from: "local", why }`.
 */
export async function startCommitFor(
  remotes: RemoteMains,
  runner: Runner,
  repo: string,
  localBranch: string,
  options: StartCommitOptions = {},
): Promise<StartCommit> {
  const local = (why: string): StartCommit => ({ commit: localBranch, from: "local", why });
  let read: RemoteMainRead;
  try {
    read = await readWithBudget(remotes.read(repo), options.waitMs);
  } catch {
    return local("Toolroll couldn't read the project's remote main");
  }
  if (!read.ok) return local(read.why);

  const sha = read.remote.main;
  if (!SHA.test(sha) || !isAbsolute(read.remote.gitDir)) {
    return local("the remote's commit couldn't be brought in");
  }

  const git = teardownGit(runner, { repo });
  const fetched = await git(repo, [
    "-c", "protocol.allow=never",
    "-c", "protocol.file.allow=always",
    "fetch", "--quiet", "--no-tags", "--no-write-fetch-head",
    "--", read.remote.gitDir, `+refs/toolroll/remote-main:${REMOTE_MAIN_REF}`,
  ]);
  if (fetched.code !== 0) return local("the remote's commit couldn't be brought in");

  // Re-verify the exact trusted SHA exists as a commit in the project repo; never resolve REMOTE_MAIN_REF.
  const verified = await git(repo, ["-c", "protocol.allow=never", "rev-parse", "--verify", "--quiet", `${sha}^{commit}`]);
  if (verified.code !== 0 || verified.stdout.trim() !== sha) {
    return local("the remote's commit couldn't be brought in");
  }

  const localRev = await git(repo, ["-c", "protocol.allow=never", "rev-parse", "--verify", "--quiet", `refs/heads/${localBranch}^{commit}`]);
  const localSha = localRev.stdout.trim();
  if (localRev.code !== 0 || !SHA.test(localSha)) {
    return local(`couldn't read local ${localBranch}`);
  }
  if (localSha === sha) return { commit: sha, from: "remote", why: null };

  const behind = await git(repo, ["-c", "protocol.allow=never", "merge-base", "--is-ancestor", localSha, sha]);
  if (behind.code === 0) return { commit: sha, from: "remote", why: null };
  if (behind.code !== 1) return local(`couldn't compare local ${localBranch} with remote main`);

  const ahead = await git(repo, ["-c", "protocol.allow=never", "merge-base", "--is-ancestor", sha, localSha]);
  if (ahead.code === 0) return local(`local ${localBranch} has commits the remote doesn't`);
  if (ahead.code === 1) return local(`local ${localBranch} and remote main have diverged`);
  return local(`couldn't compare local ${localBranch} with remote main`);
}
