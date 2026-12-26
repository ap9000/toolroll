import { afterAll, beforeAll } from "vitest";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Share only the initial commit, before Git has recorded any worktree paths.
 * Every case gets independent files, including the index, objects and refs. */
export function repoSeed(create: (dir: string) => void | Promise<void>) {
  let seed: string;
  beforeAll(async () => {
    seed = mkdtempSync(join(tmpdir(), "repo-seed-"));
    await create(seed);
  });
  afterAll(() => { if (seed) rmSync(seed, { recursive: true, force: true }); });
  return (to: string) => cpSync(seed, to, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
}
