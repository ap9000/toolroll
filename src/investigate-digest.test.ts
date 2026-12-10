/** Investigate-mode workspace digest (src/builder.ts): content-hashes ignored files under a fail-closed byte cap while skipping node_modules-scale dirs. */
import { afterEach, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureInvestigateSnapshot, INVESTIGATE_IGNORED_MAX_BYTES } from "./builder.js";
import { run } from "./exec.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function makeRepo(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "so-inv-digest-"));
  dirs.push(dir);
  await run("git", ["init", "-q", "-b", "main"], { cwd: dir });
  await run("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  await run("git", ["config", "user.name", "Test"], { cwd: dir });
  writeFileSync(join(dir, ".gitignore"), ".env\ncache.json\nnode_modules/\ntarget/\nbig.bin\nlinked-secret\n");
  writeFileSync(join(dir, "app.ts"), "export const x = 1;\n");
  await run("git", ["add", "."], { cwd: dir });
  await run("git", ["commit", "-qm", "init"], { cwd: dir });
  return dir;
}

test("detects in-place rewrites of existing ignored files (.env, caches) even with identical length and preserved mtime", async () => {
  const repo = await makeRepo();
  const envPath = join(repo, ".env");
  const cachePath = join(repo, "cache.json");
  writeFileSync(envPath, "TOKEN=111111\n");
  writeFileSync(cachePath, '{"v":1}\n');
  const beforeStat = statSync(envPath);

  const before = await captureInvestigateSnapshot(run, repo);
  expect(before.ok).toBe(true);
  if (!before.ok) return;

  // Same snapshot when nothing changed.
  const same = await captureInvestigateSnapshot(run, repo);
  expect(same).toEqual(before);

  // In-place rewrite of .env with identical byte count AND restored mtime.
  writeFileSync(envPath, "TOKEN=222222\n");
  utimesSync(envPath, beforeStat.atime, beforeStat.mtime);
  const afterEnv = await captureInvestigateSnapshot(run, repo);
  expect(afterEnv.ok).toBe(true);
  if (!afterEnv.ok) return;
  expect(afterEnv.snapshot.digest).not.toBe(before.snapshot.digest);

  // Restore .env and verify cache.json in-place rewrite is also detected.
  writeFileSync(envPath, "TOKEN=111111\n");
  const restored = await captureInvestigateSnapshot(run, repo);
  expect(restored).toEqual(before);

  writeFileSync(cachePath, '{"v":2}\n');
  const afterCache = await captureInvestigateSnapshot(run, repo);
  expect(afterCache.ok).toBe(true);
  if (!afterCache.ok) return;
  expect(afterCache.snapshot.digest).not.toBe(before.snapshot.digest);
});

test("fails closed with 'too large to verify' when ignored files exceed the byte cap, while skipping node_modules-scale dirs", async () => {
  expect(INVESTIGATE_IGNORED_MAX_BYTES).toBe(64 * 1024 * 1024);
  const repo = await makeRepo();
  // Large files inside node_modules/ and target/ are skipped and must not trip the cap.
  mkdirSync(join(repo, "node_modules", "pkg"), { recursive: true });
  mkdirSync(join(repo, "target", "debug"), { recursive: true });
  writeFileSync(join(repo, "node_modules", "pkg", "bundle.js"), "x".repeat(5_000));
  writeFileSync(join(repo, "target", "debug", "artifact.rlib"), "y".repeat(5_000));
  writeFileSync(join(repo, ".env"), "OK=1\n");

  const ok = await captureInvestigateSnapshot(run, repo, { maxIgnoredBytes: 1_024 });
  expect(ok.ok).toBe(true);

  // Adding an ignored file outside skipped dirs that pushes cumulative size over the cap fails closed.
  writeFileSync(join(repo, "big.bin"), "z".repeat(2_048));
  const tooLarge = await captureInvestigateSnapshot(run, repo, { maxIgnoredBytes: 1_024 });
  expect(tooLarge).toMatchObject({
    ok: false,
    reason: "too-large",
    message: expect.stringContaining("too large to verify"),
  });
});

test("detects repointed ignored symlinks", async () => {
  const repo = await makeRepo();
  const linkPath = join(repo, "linked-secret");
  symlinkSync("target-a", linkPath);
  const before = await captureInvestigateSnapshot(run, repo);
  expect(before.ok).toBe(true);
  if (!before.ok) return;

  rmSync(linkPath);
  symlinkSync("target-b", linkPath);
  const after = await captureInvestigateSnapshot(run, repo);
  expect(after.ok).toBe(true);
  if (!after.ok) return;
  expect(after.snapshot.digest).not.toBe(before.snapshot.digest);
});
