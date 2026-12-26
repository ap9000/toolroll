/**
 * Launch folders under every root (agent-fence.ts runRoots): the system temp folder, and on a Mac the short shared one
 * a check's launch folder is made in. Each fence form denies another launch's folder under both; the shared root is
 * never listed, and a link planted among a root's entries is never followed.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { agentFence, macosFenceAvailable, codexFenceArgv, NO_GRANTS, runFolders, type RunFolders } from "./agent-fence.js";
import { INSIDE_FENCE } from "../test/inside-fence.js";

let dir: string, root: string, shared: string, folders: RunFolders;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "so-roots-")));
  root = join(dir, "T");
  shared = join(dir, "shared");
  mkdirSync(root);
  mkdirSync(shared);
  mkdirSync(join(root, "so-cmd-own"));
  folders = { root, own: join(root, "so-cmd-own"), also: [shared] };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("every fence form denies another launch's folder under both roots", () => {
  const codex = codexFenceArgv([], false, { ...NO_GRANTS, runFolders: folders }).join(" ");
  for (const at of [root, shared]) expect(codex).toContain(join(at, "so-cmd-*"));
});

test("a link planted among a root's entries is never followed or listed; nothing of another launch's is in the fence itself", () => {
  mkdirSync(join(shared, "so-cmd-theirs"));
  mkdirSync(join(root, "so-cmd-real"));
  mkdirSync(join(dir, "elsewhere"));
  symlinkSync(join(dir, "elsewhere"), join(root, "so-cmd-planted"));
  // Read by pattern, written by the folders there right before the launch (only where it writes anywhere).
  const fence = agentFence({ databaseFile: null, worktree: null, home: join(dir, "home"), runFolders: folders });
  expect(fence.some(path => path.startsWith(root) || path.startsWith(shared))).toBe(false);
  // The system's own roots: on a Mac the short shared one comes with them; a root a caller names brings none.
  expect(runFolders(null, root).also).toBeUndefined();
  if (process.platform === "darwin") expect(runFolders(null).also).toEqual(["/private/tmp"]);
});

test.skipIf(INSIDE_FENCE || !macosFenceAvailable() || spawnSync("codex", ["--version"], { encoding: "utf8" }).error !== undefined)("the installed Codex sandbox: another launch's folder under the shared root is refused", () => {
  const theirs = realpathSync(mkdtempSync(join("/private/tmp", "so-cmd-")));
  writeFileSync(join(theirs, "secret"), "x");
  const home = realpathSync(mkdtempSync(join(tmpdir(), "so-codex-")));
  try {
    const result = spawnSync("codex", ["sandbox", ...codexFenceArgv([], false, { ...NO_GRANTS, runFolders: runFolders(home) }), "-P", "standing-orders", "--", "/bin/sh", "-c",
      `cat ${theirs}/secret >/dev/null 2>&1 && echo read || echo read-refused`], { encoding: "utf8", env: { ...process.env, CODEX_HOME: home }, cwd: dir });
    expect(result.stdout.trim(), result.stderr).toBe("read-refused");
  } finally { rmSync(theirs, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); }
});
