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
import { agentFence, codexFenceArgv, macosFenceAvailable, NO_GRANTS, RUN_FOLDER_PREFIXES, runFolders, sandboxedSpawn, srtTermsOf, type RunFolders } from "./agent-fence.js";
import { srtMacosCommand, srtWords } from "./sandbox-runtime.js";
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
  const sibling = join(shared, "so-cmd-theirs");
  // The sandbox runtime: unread by pattern under both roots, this launch's own folder read again.
  const terms = srtTermsOf([], { ...NO_GRANTS, runFolders: folders });
  for (const at of [root, shared]) for (const prefix of ["so-tools-", "so-codex-", "so-net-", "so-cmd-"]) expect(terms.readConfig.denyOnly).toContain(join(at, `${prefix}*`));
  expect(terms.readConfig.allowWithinDeny).toContain(join(root, "so-cmd-own"));
  const codex = codexFenceArgv([], false, { ...NO_GRANTS, runFolders: folders }).join(" ");
  for (const at of [root, shared]) expect(codex).toContain(join(at, "so-cmd-*"));
  // Writes: every other launch's folder there now, under either root (never this launch's own).
  mkdirSync(sibling);
  mkdirSync(join(root, "so-cmd-other"));
  const now = srtTermsOf([], { ...NO_GRANTS, runFolders: folders }).writeConfig.denyWithinAllow;
  expect(now).toEqual(expect.arrayContaining([sibling, join(root, "so-cmd-other")]));
  expect(now).not.toContain(join(root, "so-cmd-own"));
});

test("a link planted among a root's entries is never followed or listed; nothing of another launch's is in the fence itself", () => {
  mkdirSync(join(shared, "so-cmd-theirs"));
  mkdirSync(join(root, "so-cmd-real"));
  mkdirSync(join(dir, "elsewhere"));
  symlinkSync(join(dir, "elsewhere"), join(root, "so-cmd-planted"));
  // Read by pattern, written by the folders there right before the launch (only where it writes anywhere).
  const fence = agentFence({ databaseFile: null, worktree: null, home: join(dir, "home"), runFolders: folders });
  expect(fence.some(path => path.startsWith(root) || path.startsWith(shared))).toBe(false);
  const writes = srtTermsOf([], { ...NO_GRANTS, runFolders: folders }).writeConfig.denyWithinAllow;
  expect(writes).toEqual(expect.arrayContaining([join(root, "so-cmd-real"), join(shared, "so-cmd-theirs")]));
  expect(writes).not.toContain(join(root, "so-cmd-planted"));
  expect(writes).not.toContain(join(dir, "elsewhere"));
  expect(srtTermsOf([], { ...NO_GRANTS, runFolders: folders, writes: { subpaths: [dir], prefixes: [] } }).writeConfig.denyWithinAllow).not.toContain(join(root, "so-cmd-real"));
  // The system's own roots: on a Mac the short shared one comes with them; a root a caller names brings none.
  expect(runFolders(null, root).also).toBeUndefined();
  if (process.platform === "darwin") expect(runFolders(null).also).toEqual(["/private/tmp"]);
});

test("an unsandboxed check's so-cmd- launch folder is denied to a sibling fenced launch, read and (under anywhere-writes) write", () => {
  // fencedCommands / fencedCheckoutCommands make every check's folder, unsandboxed ones too, as `so-cmd-…` under the
  // shared launch root (inline-check-env.slow.test.ts reads it back from a real unsandboxed check's TMPDIR).
  const checkOwn = realpathSync(mkdtempSync(join(shared, "so-cmd-")));
  mkdirSync(join(checkOwn, "tmp"));
  writeFileSync(join(checkOwn, "tmp", "fixture"), "x");
  expect(RUN_FOLDER_PREFIXES.some(prefix => checkOwn.slice(shared.length + 1).startsWith(prefix))).toBe(true);
  const terms = srtTermsOf([], { ...NO_GRANTS, runFolders: folders });
  expect(terms.readConfig.denyOnly).toContain(checkOwn);
  expect(terms.readConfig.denyOnly).toContain(join(shared, "so-cmd-*"));
  expect(terms.readConfig.allowWithinDeny).not.toContain(checkOwn);
  expect(terms.writeConfig.denyWithinAllow).toContain(checkOwn);
});

test("when tmpdir lives inside an outer so-cmd-A folder, so-cmd-A is read back, wt1 stays readable, and sibling so-cmd-B, wt2 and secrets stay denied", () => {
  const outerOwn = join(shared, "so-cmd-A");
  const outerTmp = join(outerOwn, "tmp");
  const worktrees = join(outerTmp, "worktrees");
  const wt1 = join(worktrees, "wt1");
  const wt2 = join(worktrees, "wt2");
  const secret = join(outerTmp, "acp-check-secret-1");
  const siblingCmd = join(shared, "so-cmd-B");
  mkdirSync(wt1, { recursive: true });
  mkdirSync(wt2, { recursive: true });
  writeFileSync(secret, "canary");
  mkdirSync(siblingCmd);

  const inner: RunFolders = { root: outerTmp, own: null, also: [shared] };
  const terms = srtTermsOf([secret], {
    ...NO_GRANTS,
    runFolders: inner,
    pool: { deny: [worktrees], own: wt1, lookup: [worktrees] },
  });
  expect(terms.readConfig.denyOnly).not.toContain(outerOwn);
  expect(terms.readConfig.allowWithinDeny).toContain(outerOwn);
  expect(terms.readConfig.denyOnly).toContain(siblingCmd);
  expect(terms.readConfig.denyOnly).toContain(join(shared, "so-cmd-*"));
  expect(terms.readConfig.denyOnly).toContain(wt2);
  expect(terms.readConfig.denyOnly).toContain(secret);
  expect(terms.readConfig.allowWithinDeny).toContain(wt1);
  expect(terms.writeConfig.denyWithinAllow).not.toContain(outerOwn);
  expect(terms.writeConfig.denyWithinAllow).toContain(siblingCmd);
  expect(terms.writeConfig.denyWithinAllow).toContain(wt2);

  // Under a workspace write allowlist, reading back the outer container never widens writes to it.
  const wsTerms = srtTermsOf([secret], {
    ...NO_GRANTS,
    runFolders: inner,
    pool: { deny: [worktrees], own: wt1, lookup: [worktrees] },
    writes: { subpaths: [wt1], prefixes: [] },
  });
  expect(wsTerms.writeConfig.allowOnly).not.toContain(outerOwn);
  expect(wsTerms.writeConfig.allowOnly).toContain(wt1);

  if (process.platform === "darwin") {
    const cmd = srtMacosCommand("/usr/bin/env", [], terms, wt1);
    const words = srtWords(cmd)!;
    const exec = words.indexOf("/usr/bin/sandbox-exec");
    expect(words[exec + 3]).toBe("/bin/bash");
    const profile = words[exec + 2]!;
    const readSection = profile.slice(profile.indexOf("; File read"), profile.indexOf("; File write"));
    const allowAt = readSection.indexOf(`(subpath "${wt1}")`);
    expect(allowAt).toBeGreaterThan(-1);
    const afterAllow = readSection.slice(allowAt, readSection.indexOf("(allow file-read-metadata"));
    expect(afterAllow).not.toContain(`(subpath "${worktrees}")`);
    expect(afterAllow).toContain(`(subpath "${wt2}")`);
    expect(afterAllow).toContain(`(subpath "${secret}")`);
    expect(afterAllow).toContain(`(require-not (subpath "${outerOwn}"))`);
  }
});

test("a nested container launch reading back only parts of its checkout keeps the rest of the checkout denied", () => {
  const outerOwn = join(shared, "so-cmd-A");
  const outerTmp = join(outerOwn, "tmp");
  const worktrees = join(outerTmp, "worktrees");
  const wt1 = join(worktrees, "wt1");
  const wt2 = join(worktrees, "wt2");
  const repo = join(wt1, "repo");
  const cache = join(wt1, "cache");
  const outside = join(wt1, "notes.txt");
  const hidden = join(wt1, "private");
  mkdirSync(repo, { recursive: true });
  mkdirSync(cache, { recursive: true });
  mkdirSync(hidden, { recursive: true });
  mkdirSync(wt2, { recursive: true });
  writeFileSync(outside, "outside the grant");
  const inner: RunFolders = { root: outerTmp, own: null, also: [shared] };
  const pool = { deny: [worktrees], own: wt1, lookup: [worktrees] };
  const terms = srtTermsOf([], { ...NO_GRANTS, runFolders: inner, pool, ownReadBack: [repo, cache] });
  expect(terms.readConfig.allowWithinDeny).toContain(outerOwn);
  expect(terms.readConfig.allowWithinDeny).toEqual(expect.arrayContaining([repo, cache]));
  expect(terms.readConfig.allowWithinDeny).not.toContain(wt1);
  expect(terms.readConfig.denyOnly).toEqual(expect.arrayContaining([outside, hidden, wt2]));
  expect(terms.readConfig.denyOnly).not.toContain(repo);
  expect(terms.readConfig.denyOnly).not.toContain(cache);
  expect(terms.readConfig.denyOnly).not.toContain(worktrees);
  // Without ownReadBack the whole checkout is read back, as before.
  const whole = srtTermsOf([], { ...NO_GRANTS, runFolders: inner, pool });
  expect(whole.readConfig.denyOnly).not.toContain(outside);
  expect(whole.readConfig.denyOnly).toContain(wt2);
  // The same split for a sealed folder holding the checkout.
  const sealed = srtTermsOf([], { ...NO_GRANTS, runFolders: inner, pool: { deny: [], own: wt1, lookup: [], sealed: [worktrees] }, ownReadBack: [repo, cache] });
  expect(sealed.readConfig.denyOnly).toEqual(expect.arrayContaining([outside, hidden, wt2]));
  expect(sealed.readConfig.denyOnly).not.toContain(worktrees);

  if (process.platform === "darwin") {
    const words = srtWords(srtMacosCommand("/usr/bin/env", [], terms, repo))!;
    const profile = words[words.indexOf("-p") + 1]!;
    const readSection = profile.slice(profile.indexOf("; File read"), profile.indexOf("; File write"));
    const allowAt = readSection.indexOf(`(subpath "${repo}")`);
    expect(allowAt).toBeGreaterThan(-1);
    // Each deny inside the read-back container is re-emitted after the allows, so it outranks them.
    const afterAllow = readSection.slice(allowAt, readSection.indexOf("(allow file-read-metadata"));
    expect(afterAllow).toContain(`(subpath "${outside}")`);
    expect(afterAllow).toContain(`(subpath "${hidden}")`);
    expect(afterAllow).toContain(`(subpath "${wt2}")`);
    expect(afterAllow).not.toContain(`(subpath "${wt1}")`);
  }
});

test.skipIf(INSIDE_FENCE || !macosFenceAvailable())("the real sandbox: another launch's folder under the shared root is refused, read and write", () => {
  const theirs = realpathSync(mkdtempSync(join("/private/tmp", "so-cmd-")));
  writeFileSync(join(theirs, "secret"), "x");
  try {
    const own = realpathSync(mkdtempSync(join("/private/tmp", "so-cmd-")));
    const wrapped = sandboxedSpawn("/bin/sh", ["-c",
      `cat ${theirs}/secret >/dev/null 2>&1 && echo read || echo read-refused; echo y > ${theirs}/planted 2>/dev/null && echo wrote || echo write-refused; echo z > ${own}/mine && echo own-ok`], [], { ...NO_GRANTS, runFolders: { ...runFolders(own), own } });
    const result = spawnSync(wrapped.file, wrapped.args, { encoding: "utf8" });
    expect(result.stdout.trim().split("\n"), result.stderr).toEqual(["read-refused", "write-refused", "own-ok"]);
    rmSync(own, { recursive: true, force: true });
  } finally { rmSync(theirs, { recursive: true, force: true }); }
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
