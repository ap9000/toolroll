import { openStore } from "./store.js";
import { APPROVE_AGAIN, promisedLimit } from "./launch-access.js";
import { writeFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { fenceFor, grantFolder, linuxFenceAvailable, macosFenceAvailable, NO_GRANTS, runFolders, sandboxedSpawn, taskBoundary, writeAllowlist, type FenceGrants } from "./agent-fence.js";

test.each([1, 2] as const)("Gemini uses only its private home under policy %i", policy => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "so-home-")));
  try {
    const folder = join(home, ".gemini"), worktree = join(home, "work"), launchFolder = join(home, "launch");
    for (const path of [folder, worktree, launchFolder]) mkdirSync(path);
    const ctx = { provider: "gemini", home, worktree, policy, binding: null };
    const boundary = taskBoundary(ctx);
    const allowed = writeAllowlist({ ...ctx, launchFolder, cache: null });
    expect.soft(allowed.writes.subpaths).toEqual([launchFolder, worktree]);
    expect.soft(allowed.writes.prefixes).toEqual([]);
    for (const writes of [allowed, null]) {
      const launch = fenceFor("build", { ...ctx, boundary, databaseFile: null, writes, extra: allowed.deny, runFolders: runFolders(launchFolder), poolRoots: [] });
      expect.soft(launch.fenceGrants.writeDenies?.includes(folder)).toBe(true);
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("a grant is never made through a link of this user's, at the folder or anywhere above it", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-grant-")));
  try {
    const target = join(dir, "LaunchAgents");
    mkdirSync(target);
    symlinkSync(target, join(dir, "linked"));
    expect(grantFolder(join(dir, "linked"))).toBeNull();
    expect(grantFolder(join(dir, "linked", "cache"))).toBeNull();
    expect(grantFolder(join(dir, "real", "cache"))).toBe(join(dir, "real", "cache"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** A name only the system's resolver answers (localhost comes from the hosts file without it); null when offline. */
const lookup = (wrap?: { file: string; args: string[]; env: Record<string, string> }) => {
  const script = "require('node:dns').lookup('github.com', error => process.stdout.write(error ? 'error ' + error.code : 'found'))";
  return wrap === undefined ? spawnSync(process.execPath, ["-e", script], { encoding: "utf8", timeout: 30_000 }).stdout
    : spawnSync(wrap.file, wrap.args, { encoding: "utf8", timeout: 30_000, env: { ...process.env, ...wrap.env } }).stdout;
};
const online = macosFenceAvailable() && lookup() === "found";

test.skipIf(!online)("on macOS a guarded build with an open network resolves a host name", () => {
  const work = realpathSync(mkdtempSync(join("/tmp", "so-dns-")));
  try {
    const databaseFile = join(work, "state", "orders.db");
    openStore(databaseFile).close();
    const script = "require('node:dns').lookup('github.com', error => process.stdout.write(error ? 'error ' + error.code : 'found'))";
    expect(lookup(sandboxedSpawn(process.execPath, ["-e", script], [databaseFile], { ...NO_GRANTS, guard: { databaseFile }, network: { mode: "open" } }, work))).toBe("found");
  } finally { rmSync(work, { recursive: true, force: true }); }
});

test("the handoff's protected names: the sandbox runtime's dangerous files and folders, and what it can't hold once a launch has started", async () => {
  const { protectedChanges } = await import("./agent-fence.js");
  expect(protectedChanges(["src/a.ts", ".mcp.json", "packages/x/.vscode/tasks.json", "lib/.git/hooks/x", "a/.Envrc", "b/.npmrc", ".yarnrc.yml", ".claude/settings.local.json", "README.md"]))
    .toEqual([".mcp.json", "packages/x/.vscode/tasks.json", "lib/.git/hooks/x", "a/.Envrc", "b/.npmrc", ".yarnrc.yml", ".claude/settings.local.json"]);
  expect(protectedChanges(["docs/vscode.md", "src/mcp.json.ts"])).toEqual([]);
});

test("native: a build can't rewrite the code that fences it: Toolroll's install, the sandbox runtime, its launch helper, the Node running it", async ctx => {
  ctx.skip(!(macosFenceAvailable() || linuxFenceAvailable()), "no sandbox here");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-install-")));
  try {
    const { toolrollInstall } = await import("./agent-fence.js");
    const databaseFile = join(dir, "orders.db");
    writeFileSync(databaseFile, "");
    const targets = [realpathSync(join(import.meta.dirname, "..", "package.json")), realpathSync(process.execPath)];
    const launch = fenceFor("command", { databaseFile, worktree: null, home: join(dir, "home"), boundary: null, binding: null, runFolders: runFolders(null), poolRoots: [] });
    // Each is held read-only (one the user doesn't own, a system Node, is out of a build's reach already).
    const { statSync } = await import("node:fs");
    for (const path of targets) if (statSync(path).uid === process.getuid?.()) expect(launch.fenceGrants.readOnly.some(one => path === one || path.startsWith(`${one}/`)), path).toBe(true);
    expect(toolrollInstall(null, join(dir, "home")).length).toBeGreaterThan(0);
    const probe = targets.map(path => `(: >> ${JSON.stringify(path)}) 2>/dev/null && echo written || echo denied`).join("\n");
    const wrapped = sandboxedSpawn("/bin/sh", ["-c", probe], [join(dir, "fenced")], launch.fenceGrants, dir);
    const result = spawnSync(wrapped.file, wrapped.args, { encoding: "utf8", cwd: dir, env: { ...process.env, ...wrapped.env } });
    expect(result.stdout.trim().split("\n"), result.stderr).toEqual(targets.map(() => "denied"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a build of Toolroll's own source, run from it, can still commit: the install that is its repository isn't held", async () => {
  const { toolrollInstall } = await import("./agent-fence.js");
  const install = realpathSync(join(import.meta.dirname, ".."));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "so-home-")));
  try {
    expect(toolrollInstall(null, outside)).toContain(install);
    expect(toolrollInstall(null, outside, install)).not.toContain(install);
  } finally { rmSync(outside, { recursive: true, force: true }); }
});

test.each([
  ["network", { network: { mode: "allowlist", proxyPort: 1, loopback: "proxy-only", brokerPorts: [], socketRoots: [] } }],
  ["write locations", { writes: { subpaths: [], prefixes: [] } }],
  ["system services", { machLookup: ["com.example.service"] }],
] satisfies [string, Partial<FenceGrants>][])("a sealed limit on %s is refused before the guard is built", (_, limits) => {
  const grants = { ...NO_GRANTS, ...limits };
  expect(promisedLimit({ grants })).toBe(process.platform !== "win32");
  if (process.platform !== "win32") expect(() => sandboxedSpawn("/bin/sh", [], [], grants)).toThrow(APPROVE_AGAIN);
});

test.each([
  ["existing Direct Chat", { open: true, loopback: "any" }, false],
  ["old Direct Chat handoff", { open: false, loopback: "proxy-only" }, true],
  ["old Flexible thread", { flexible: 1, network: "open" }, true],
  ["current Flexible thread", { flexible: 2, network: "open" }, false],
] as const)("%s checks the terms saved for that conversation", (_, terms, old) => {
  expect(promisedLimit(terms)).toBe(process.platform !== "win32" && old);
});
