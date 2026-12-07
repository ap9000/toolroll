/** A workspace build's terms for the sandbox runtime (agent-fence.ts srtTermsOf): exactly its allowlist written (with the
 * runtime's own temp and log paths), its fence and read-only grants never; and a grant never made through a link. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { claudeProjectFolder, fenceFor, grantFolder, linuxFenceAvailable, macosFenceAvailable, NO_GRANTS, readOnlyAllowlist, runFolders, sandboxedSpawn, srtTermsOf, type FenceGrants } from "./agent-fence.js";

test("a workspace build writes its allowlist and the runtime's own paths; its fence and read-only grants are never written", () => {
  const grants: FenceGrants = { ...NO_GRANTS, readOnly: ["/work/repo/.git/objects/info"], writes: { subpaths: ["/work/task", "/work/repo/.git/objects"], prefixes: [{ path: "/work/repo/.git/packed-refs", suffix: "([.~][^/]*)?$" }] } };
  const terms = srtTermsOf(["/state"], grants);
  expect(terms.writeConfig.allowOnly).toEqual(expect.arrayContaining(["/work/task", "/work/repo/.git/objects", "/work/repo/.git/packed-refs*", "/tmp/claude"]));
  expect(terms.writeConfig.allowOnly).not.toContain("/");
  expect(terms.writeConfig.denyWithinAllow).toEqual(expect.arrayContaining(["/state", "/work/repo/.git/objects/info"]));
  expect(terms.readConfig.denyOnly).toContain("/state");
  // Writing anywhere (an approver's choice): everything but the denies.
  expect(srtTermsOf(["/state"], NO_GRANTS).writeConfig).toMatchObject({ allowOnly: ["/"], denyWithinAllow: ["/state"] });
});

test("a reviewer writes no file of its own: never its sealed folder or sealed files, only its CLI's scratch and Claude's transcript folder for it", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-review-")));
  try {
    const home = join(dir, "home");
    const folder = join(dir, "sealed");
    mkdirSync(folder);
    const patch = join(folder, "REVIEW-DIFF.patch");
    writeFileSync(patch, "diff\n");
    const claude = readOnlyAllowlist({ provider: "claude", home, folder, sealed: [patch] });
    const scratch = join(folder, "tmp");
    expect(claude.writes).toEqual({ subpaths: [scratch, claudeProjectFolder(home, folder).path].sort(), prefixes: [] });
    expect(claude.writes.subpaths).not.toContain(folder);
    expect(claude.readOnly).toEqual([patch]);
    expect(claude.deny).toEqual([join(home, ".claude", "sessions")]);
    expect(readOnlyAllowlist({ provider: "codex", home, folder, sealed: [patch] }).writes).toEqual({ subpaths: [scratch], prefixes: [] });
    const terms = srtTermsOf(["/state"], { ...NO_GRANTS, readOnly: claude.readOnly, writes: claude.writes });
    expect(terms.writeConfig.allowOnly).not.toContain("/");
    expect(terms.writeConfig.allowOnly).not.toContain(folder);
    expect(terms.writeConfig.allowOnly).toEqual(expect.arrayContaining([scratch, claudeProjectFolder(home, folder).path]));
    expect(terms.writeConfig.denyWithinAllow).toEqual(expect.arrayContaining(["/state", patch]));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a reviewer reads nothing of its home folder but its sealed folder, its CLI's own files and its install; nested denies stay", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-review-")));
  try {
    const home = join(dir, "home");
    const folder = join(dir, "sealed");
    mkdirSync(folder);
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude.json"), "{}");
    writeFileSync(join(home, ".claude", "settings.json"), "{}");
    writeFileSync(join(home, "notes.txt"), "private");
    // A home-installed CLI (npm under nvm): the found name links into its package; the install prefix comes back whole.
    const prefix = join(home, ".nvm", "versions", "node", "v22");
    const pkg = join(prefix, "lib", "node_modules", "@anthropic-ai", "claude-code");
    mkdirSync(pkg, { recursive: true });
    mkdirSync(join(prefix, "bin"));
    writeFileSync(join(pkg, "cli.js"), "#!/usr/bin/env node\n");
    symlinkSync(join(pkg, "cli.js"), join(prefix, "bin", "claude"));
    const claude = readOnlyAllowlist({ provider: "claude", home, folder, sealed: [], executable: join(prefix, "bin", "claude"), platform: "darwin" });
    const transcript = claudeProjectFolder(home, folder).path;
    expect(claude.reads.deny).toEqual([home]);
    expect(claude.reads.allow).toEqual([folder, join(home, ".claude", "settings.json"), join(home, ".claude.json"), transcript, prefix].sort());
    // Never the home folder or above it, whatever the executable: a CLI kept in the home folder itself is read alone.
    writeFileSync(join(home, "claude"), "");
    expect(readOnlyAllowlist({ provider: "codex", home, folder, sealed: [], executable: join(home, "claude") }).reads.allow).toEqual([folder, join(home, "claude")].sort());
    expect(readOnlyAllowlist({ provider: "codex", home, folder, sealed: [], executable: "/usr/local/bin/codex" }).reads.allow).toEqual([folder]);
    // In the runtime's terms: the home folder denied, only those read again, the fence's own denies (Toolroll's state,
    // Claude's live sessions) still denied inside it.
    const state = join(home, ".config", "standing-orders");
    const terms = srtTermsOf([state, join(home, ".claude", "sessions")], { ...NO_GRANTS, writes: claude.writes, readDenyOnly: claude.reads.deny, readBack: claude.reads.allow });
    expect(terms.readConfig.denyOnly).toEqual(expect.arrayContaining([home, state, join(home, ".claude", "sessions")]));
    expect(terms.readConfig.allowWithinDeny).toEqual(expect.arrayContaining(claude.reads.allow));
    expect(terms.readConfig.allowWithinDeny).not.toContain(home);
    expect(terms.readConfig.allowWithinDeny.some(path => path === join(home, ".claude") || path === join(home, ".config") || path.endsWith("notes.txt"))).toBe(false);
    // The runtime's convenience write folders under a read-denied home are dropped with it.
    expect(terms.writeConfig.allowOnly.filter(path => path.startsWith(`${home}/`) && path !== transcript)).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** A fake home with a native Claude install found through ~/.local/bin, a private script beside the launcher link. */
function nativeInstall(dir: string) {
  const home = join(dir, "home");
  const folder = join(dir, "sealed");
  mkdirSync(folder);
  const bin = join(home, ".local", "bin");
  const versions = join(home, ".local", "share", "claude", "versions");
  mkdirSync(bin, { recursive: true });
  mkdirSync(versions, { recursive: true });
  writeFileSync(join(versions, "2.1.0"), "#!/bin/sh\necho launcher-ran\n", { mode: 0o755 });
  const link = join(bin, "claude");
  symlinkSync(join(versions, "2.1.0"), link);
  const privateScript = join(bin, "private-script.sh");
  writeFileSync(privateScript, "#!/bin/sh\necho private-token\n", { mode: 0o755 });
  return { home, folder, bin, versions, link, privateScript, reads: readOnlyAllowlist({ provider: "claude", home, folder, sealed: [], executable: link, platform: "darwin" }).reads };
}

test("a reviewer's CLI found through a link in ~/.local/bin: the link and its versions folder are read, never the folder it was found in", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-review-")));
  try {
    const { bin, versions, link, privateScript, reads } = nativeInstall(dir);
    expect(reads.allow).toEqual(expect.arrayContaining([link, versions]));
    expect(reads.allow).not.toContain(bin);
    expect(reads.allow.some(path => path === privateScript || bin.startsWith(`${path}/`))).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("native: a reviewer runs its CLI through the ~/.local/bin link, but can't read the private script beside it", ctx => {
  ctx.skip(!(macosFenceAvailable() || linuxFenceAvailable()), "no sandbox here");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-review-")));
  try {
    const { home, link, privateScript, reads } = nativeInstall(dir);
    const probe = [
      `cat ${JSON.stringify(link)} >/dev/null 2>&1 && echo launcher-read || echo launcher-refused`,
      `${JSON.stringify(link)} 2>/dev/null || echo launcher-failed`,
      `cat ${JSON.stringify(privateScript)} 2>/dev/null || echo private-refused`,
    ].join("\n");
    const wrapped = sandboxedSpawn("/bin/sh", ["-c", probe], [join(dir, "fenced")], { ...NO_GRANTS, readDenyOnly: [home], readBack: reads.allow }, dir);
    const result = spawnSync(wrapped.file, wrapped.args, { encoding: "utf8", cwd: dir, env: { ...process.env, ...wrapped.env } });
    expect(result.stdout.trim().split("\n"), result.stderr).toEqual(["launcher-read", "launcher-ran", "private-refused"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a reviewer's launch (fenceFor with its reads): its home folder denied to read, only its reads given back, Toolroll's state denied inside", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "review-reads-")));
  try {
    const home = join(dir, "home");
    const state = join(home, ".config", "standing-orders");
    mkdirSync(state, { recursive: true });
    const folder = join(dir, "sealed");
    mkdirSync(folder);
    const patch = join(folder, "REVIEW-DIFF.patch");
    writeFileSync(patch, "diff\n");
    const allowed = readOnlyAllowlist({ provider: "codex", home, folder, sealed: [patch] });
    const launch = fenceFor("build", { databaseFile: join(state, "orders.db"), worktree: null, home, boundary: null, binding: null, runFolders: runFolders(folder), poolRoots: [], policy: 2,
      writes: { writes: allowed.writes, readOnly: allowed.readOnly }, reads: allowed.reads, extra: allowed.deny });
    expect(launch.fenceGrants.readDenyOnly).toEqual([home]);
    expect(launch.fenceGrants.readBack).toEqual(allowed.reads.allow);
    const terms = srtTermsOf(launch.fence, launch.fenceGrants);
    expect(terms.readConfig.denyOnly).toContain(home);
    expect(terms.readConfig.denyOnly.some(path => path === state || path.startsWith(`${state}/`))).toBe(true);
    expect(terms.readConfig.allowWithinDeny).toContain(folder);
    expect(terms.readConfig.allowWithinDeny.filter(path => path === home || path.startsWith(`${home}/`))).toEqual([]);
    expect(terms.writeConfig.allowOnly).not.toContain(folder);
    expect(terms.writeConfig.denyWithinAllow).toContain(patch);
    // The macOS sandbox profile is made from these terms (nothing is started here).
    if (process.platform === "darwin") {
      const spawn = sandboxedSpawn("/usr/bin/true", [], launch.fence, launch.fenceGrants, folder);
      expect(spawn.args.join(" ")).toContain(home);
    }
    // A build's launch is unchanged: no home read deny.
    const build = fenceFor("build", { databaseFile: join(state, "orders.db"), worktree: null, home, boundary: null, binding: null, runFolders: runFolders(null), poolRoots: [], policy: 2 });
    expect(build.fenceGrants.readDenyOnly).toBeUndefined();
    expect(srtTermsOf(build.fence, build.fenceGrants).readConfig.denyOnly).not.toContain(home);
  } finally { rmSync(dir, { recursive: true, force: true }); }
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

test.skipIf(!online)("on macOS a workspace build with an open network resolves a host name", () => {
  const work = realpathSync(mkdtempSync(join("/tmp", "so-dns-")));
  try {
    const script = "require('node:dns').lookup('github.com', error => process.stdout.write(error ? 'error ' + error.code : 'found'))";
    expect(lookup(sandboxedSpawn(process.execPath, ["-e", script], [join(work, "denied")], { ...NO_GRANTS, writes: { subpaths: [work], prefixes: [] } }, work))).toBe("found");
  } finally { rmSync(work, { recursive: true, force: true }); }
});

test("the handoff's protected names: the sandbox runtime's dangerous files and folders, and what it can't hold once a launch has started", async () => {
  const { protectedChanges } = await import("./agent-fence.js");
  const { DANGEROUS_FILES, getDangerousDirectories } = await import("@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-utils.js");
  // A superset of the runtime's own lists.
  for (const name of DANGEROUS_FILES) expect(protectedChanges([`pkg/${name}`]), name).toEqual([`pkg/${name}`]);
  for (const dir of getDangerousDirectories()) expect(protectedChanges([`pkg/${dir}/x`]), dir).toEqual([`pkg/${dir}/x`]);
  expect(protectedChanges(["src/a.ts", ".mcp.json", "packages/x/.vscode/tasks.json", "lib/.git/hooks/x", "a/.Envrc", "b/.npmrc", ".yarnrc.yml", ".claude/settings.local.json", "README.md"]))
    .toEqual([".mcp.json", "packages/x/.vscode/tasks.json", "lib/.git/hooks/x", "a/.Envrc", "b/.npmrc", ".yarnrc.yml", ".claude/settings.local.json"]);
  expect(protectedChanges(["docs/vscode.md", "src/mcp.json.ts"])).toEqual([]);
});

test("native: a build can't rewrite the code that fences it: Toolroll's install, the sandbox runtime, its launch helper, the Node running it", async ctx => {
  ctx.skip(!(macosFenceAvailable() || linuxFenceAvailable()), "no sandbox here");
  const { fenceFor, runFolders, toolrollInstall, sandboxLaunchHelperPath } = await import("./agent-fence.js").then(async m => ({ ...m, sandboxLaunchHelperPath: (await import("./sandbox-runtime.js")).sandboxLaunchHelper }));
  const { createRequire } = await import("node:module");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-install-")));
  try {
    const launch = fenceFor("command", { databaseFile: null, worktree: null, home: join(dir, "home"), boundary: null, binding: null, runFolders: runFolders(null), poolRoots: [] });
    const runtime = join(createRequire(import.meta.url).resolve("@anthropic-ai/sandbox-runtime"), "..", "..");
    const targets = [join(import.meta.dirname, "..", "package.json"), join(runtime, "package.json"), sandboxLaunchHelperPath(), process.execPath].map(path => realpathSync(path));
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
