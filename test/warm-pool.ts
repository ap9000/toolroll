import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import { register } from "../src/runner.js";
import { openStore } from "../src/store.js";
import { refreshWarmPool } from "../src/warm-pool.js";
import { WorktreePool, worktreePath } from "../src/worktree.js";

export function gitIn(dir: string, ...args: string[]): string {
  // No background maintenance: its lock can vanish while a test copies the folder.
  return execFileSync("git", ["-C", dir, "-c", "maintenance.auto=false", ...args], {
    encoding: "utf8",
    env: {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      HOME: dir,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

export function makeRepo(root: string, name = "app"): string {
  const repo = join(root, name);
  mkdirSync(repo, { recursive: true });
  gitIn(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, ".gitignore"), "node_modules/\ndist/\n.cache/\n.env\n.env.local\nconfig/*.local.json\n");
  writeFileSync(join(repo, "README.md"), "# app\n");
  writeFileSync(join(repo, "package.json"), '{"name":"app","version":"1.0.0","dependencies":{"left-pad":"1.3.0"}}\n');
  writeFileSync(
    join(repo, "package-lock.json"),
    '{"name":"app","version":"1.0.0","lockfileVersion":3,"packages":{"":{"version":"1.0.0"},"node_modules/left-pad":{"version":"1.3.0"}}}\n',
  );
  gitIn(repo, "add", ".");
  gitIn(repo, "commit", "-q", "-m", "initial");
  return realpathSync(repo);
}

/** One real, detached worktree. Occupancy is deterministic so edits can be injected at exact Git boundaries. */
export async function standby() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "so-standby-")));
  const repo = makeRepo(root);
  const store = openStore(join(root, "orders.db"));
  onTestFinished(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const now = new Date("2026-12-10T10:00:00Z");
  const runner = "builder";
  register(store, { name: runner, host: "test", now });
  const pool = new WorktreePool(store, { root: join(root, "worktrees"), warmOccupied: () => false });
  const options = { targetPerRepo: 1, occupied: () => false, freeBytes: async () => 50 * 2 ** 30 };
  const [slot] = (await refreshWarmPool(store, pool, repo, () => now, options)).created;
  if (!slot) throw new Error("warm slot missing");
  const request = { repo, runner, branch: "toolroll/fresh", base: "main", now };
  return { repo, slot, pool, store, request, options, target: worktreePath(pool.root, repo, request.branch) };
}
