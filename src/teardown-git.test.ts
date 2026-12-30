/**
 * Teardown's config scan: which settings in the repository's own config (local or worktree scope, includes off) make
 * teardown refuse to run git there, and that system or global settings never do.
 */
import { describe, expect, test } from "vitest";
import { commandSetting, refusal, REFUSED_CODE } from "./teardown-git.js";

const listing = (...entries: [scope: string, key: string, value: string][]) => entries.map(([scope, key, value]) => `${scope}\0${key}\n${value}\0`).join("");

describe("command-running settings refuse teardown", () => {
  test.each([
    ["core.fsmonitor", "/tmp/planted"], ["core.sshCommand", "touch /tmp/x"], ["core.gitProxy", "proxy"], ["core.askPass", "ask"],
    ["credential.helper", "store"], ["credential.https://example.com.helper", "x"], ["filter.lfs.smudge", "git-lfs smudge %f"],
    ["filter.x.process", "x"], ["diff.external", "x"], ["diff.x.textconv", "x"], ["merge.x.driver", "x"], ["core.pager", "less"],
    ["include.path", "/tmp/more"], ["includeIf.gitdir:/x/.path", "/tmp/more"], ["remote.origin.uploadpack", "x"], ["uploadpack.packObjectsHook", "x"],
  ])("%s in local config", (key, value) => {
    expect(commandSetting(listing(["local", "core.bare", "false"], ["local", key, value]))).toBe(key.toLowerCase());
    expect(commandSetting(listing(["worktree", key, value]))).toBe(key.toLowerCase());
  });

  test("ordinary settings, a boolean fsmonitor, a hooks path (overridden on every command) and other scopes don't", () => {
    expect(commandSetting(listing(["local", "core.bare", "false"], ["local", "core.hooksPath", ".husky"], ["local", "remote.origin.url", "git@x:y"],
      ["local", "core.fsmonitor", "true"], ["worktree", "core.fsmonitor", "false"], ["local", "filter.lfs.required", "true"],
      ["system", "credential.helper", "osxkeychain"], ["global", "core.pager", "less"], ["unknown", "credential.helper", "osxkeychain"], ["command", "core.fsmonitor", "/x"]))).toBeNull();
    expect(commandSetting("")).toBeNull();
  });

  test("a refusal reads as one, and an ordinary git failure doesn't", () => {
    expect(refusal({ code: REFUSED_CODE, stdout: "", stderr: "Toolroll won't run git here: it sets x\n", timedOut: false, notFound: false })).toBe("it sets x");
    expect(refusal({ code: REFUSED_CODE, stdout: "", stderr: "fatal: not a git repository\n", timedOut: false, notFound: false })).toBeNull();
  });
});

import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync, existsSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { run } from "./exec.js";
import { carriedSettings, checkoutGit, CONFIG_READ_BYTES, CONFIG_READ_MS, lazyFetchSupported, prepareWorkerGit, resolveGitExecutable, setActiveGitEngineClient, syncWriteArgv, teardownGit, TEARDOWN_FLAGS, viewedGitSync } from "./teardown-git.js";
import { setEngineBinaryForTests } from "./engine-launch.js";
import { onGitIncident, type GitIncident } from "./git-incident.js";
import { HANDOFF_HOLD } from "./warm-slot.js";
import { makeRepo, gitIn } from "../test/warm-pool.js";
import { WorktreePool } from "./worktree.js";
import { openStore } from "./store.js";

test.each(["GPG.SSH.defaultKeyCommand", "FiLtEr.X.ClEaN", "IncludeIf.gitdir:X.PATH", "submodule.x.update"])("refuses mixed-case %s", key => {
  expect(commandSetting(listing(["local", key, "!command"]))).toBe(key.toLowerCase());
});

test.each(["teardown", "build"])("a hold appearing during %s preflight stops a forced removal", async kind => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "teardown-hold-")));
  try {
    const repo = makeRepo(root), target = join(root, "target");
    gitIn(repo, "worktree", "add", "-q", "--detach", target);
    const runner: typeof run = async (file, args, options) => {
      if (args.includes("config")) writeFileSync(target + HANDOFF_HOLD, "");
      return run(file, args, options);
    };
    const args = ["worktree", "remove", "--force", target];
    const result = kind === "teardown" ? await teardownGit(runner)(repo, args) : await checkoutGit(runner, "build")("git", args, { cwd: repo });
    expect(existsSync(target + HANDOFF_HOLD)).toBe(true);
    expect(refusal(result)).not.toBeNull();
    expect(existsSync(target)).toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("removal scans the target config immediately and refuses its command", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "teardown-scan-")));
  const repo = join(root, "repo"), target = join(root, "target");
  try {
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "initial"], { cwd: repo });
    execFileSync("git", ["worktree", "add", "-q", "--detach", target], { cwd: repo });
    const calls: { cwd: string | undefined; args: readonly string[] }[] = [];
    const git = teardownGit(async (_file, args, options) => {
      calls.push({ cwd: options?.cwd, args });
      return { code: 0, stdout: options?.cwd === target ? listing(["worktree", "gpg.ssh.defaultKeyCommand", "planted"]) : "", stderr: "", timedOut: false, notFound: false };
    });
    expect(refusal(await git(repo, ["worktree", "remove", "--force", target]))).toContain("gpg.ssh.defaultkeycommand");
    expect(calls.map(call => call.cwd)).toEqual([repo, target]);
    expect(calls.every(call => call.args.includes("--no-includes"))).toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("status and removal refuse an initialized staged gitlink without executing its clean filter", async () => {
  const root = mkdtempSync(join(tmpdir(), "teardown-nested-"));
  const repo = join(root, "repo"), nested = join(repo, "nested"), marker = join(root, "ran");
  const sh = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
  try {
    mkdirSync(nested, { recursive: true });
    for (const cwd of [repo, nested]) { sh(cwd, "init", "-q"); sh(cwd, "commit", "--allow-empty", "-qm", "initial"); }
    writeFileSync(join(nested, ".gitattributes"), "payload filter=x\n");
    writeFileSync(join(nested, "payload"), "before\n");
    sh(nested, "add", "."); sh(nested, "commit", "-qm", "payload");
    sh(repo, "update-index", "--add", "--cacheinfo", `160000,${sh(nested, "rev-parse", "HEAD")},nested`);
    sh(nested, "config", "filter.x.clean", `echo ran > '${marker}'; cat`);
    writeFileSync(join(nested, "payload"), "after!\n");
    sh(repo, "status", "--porcelain");
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
    const store = openStore(":memory:");
    try { expect(await new WorktreePool(store, { root }).inspect(repo)).toBe("unreadable"); } finally { store.close(); }
    const git = teardownGit();
    expect(refusal(await git(repo, ["status", "--porcelain"]))).toContain("nested repository");
    expect(refusal(await git(repo, ["worktree", "remove", "--force", repo]))).toContain("nested repository");
    expect(existsSync(marker)).toBe(false);
    rmSync(nested, { recursive: true });
    expect(refusal(await git(repo, ["status", "--porcelain"]))).toContain("gitlink");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("inspection always has non-recursing flags and the hardened environment", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "teardown-flags-")));
  const repo = join(root, "repo");
  try {
    execFileSync("git", ["init", "-q", repo]);
    const cookie = ".watchman-cookie-test-1-42";
    writeFileSync(join(repo, ".git", cookie), "marker");
    const seen: (readonly string[])[] = [];
    const views: string[] = [];
    const git = teardownGit(async (_file, args, options) => {
      seen.push(args);
      if (args.includes("config")) {
        const view = options!.env!["GIT_COMMON_DIR"]!;
        views.push(view);
        expect(existsSync(join(view, cookie))).toBe(false);
        expect(realpathSync(join(view, "refs"))).toBe(join(repo, ".git", "refs"));
      }
      expect(options?.env).toMatchObject({ GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" });
      if (!args.includes("config")) expect(args.slice(0, TEARDOWN_FLAGS.length)).toEqual(TEARDOWN_FLAGS);
      if (args.includes("status") || args.includes("diff")) expect(args).toContain("--ignore-submodules=all");
      return { code: 0, stdout: "", stderr: "", timedOut: false, notFound: false };
    });
    await git(repo, ["status", "--porcelain"]);
    await git(repo, ["diff", "--", "file"]);
    // The stub ran: the inspection, the index preflight and the command, each time.
    expect(seen.filter(args => args.includes("status")).length).toBe(1);
    expect(seen.filter(args => args.includes("diff")).length).toBe(1);
    expect(seen.filter(args => args.includes("config")).length).toBe(2);
    expect(new Set(views).size).toBe(2);
    expect(views.some(view => existsSync(view))).toBe(false);
    expect(readFileSync(join(repo, ".git", cookie), "utf8")).toBe("marker");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("removal from the shared repository refuses the target worktree's fsmonitor command", async () => {
  const root = mkdtempSync(join(tmpdir(), "teardown-target-"));
  const target = join(root, "checkout"), repo = join(root, "repo"), marker = join(root, "ran");
  const sh = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
  try {
    mkdirSync(repo);
    sh(repo, "init", "-q"); sh(repo, "commit", "--allow-empty", "-qm", "initial");
    sh(repo, "worktree", "add", "-qb", "disposable", target);
    sh(repo, "config", "extensions.worktreeConfig", "true");
    const script = join(root, "monitor");
    writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    sh(target, "config", "--worktree", "core.fsmonitor", script);
    expect(refusal(await teardownGit()(repo, ["worktree", "remove", "--force", target]))).toContain("core.fsmonitor");
    expect(existsSync(target)).toBe(true);
    expect(existsSync(marker)).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

describe("the plane's git on a build's checkout (checkoutGit)", () => {
  const repo = () => {
    const dir = mkdtempSync(join(tmpdir(), "so-checkout-git-"));
    const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, env });
    writeFileSync(join(dir, "a.txt"), "a\n");
    return { dir, env };
  };

  test("a filter a build planted in the checkout's config never runs: the add is refused", async () => {
    const { dir, env } = repo();
    const marker = join(dir, "..", `${dir.split("/").pop()}-ran`);
    execFileSync("git", ["config", "filter.evil.clean", `touch ${marker}; cat`], { cwd: dir });
    writeFileSync(join(dir, ".gitattributes"), "* filter=evil\n");
    const added = await checkoutGit()("git", ["add", "-A"], { cwd: dir, env });
    expect(refusal(added)).toMatch(/filter\.evil\.clean/);
    expect(existsSync(marker)).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  test("a hook a build planted never runs, and an ordinary checkout commits", async () => {
    const { dir, env } = repo();
    const marker = join(dir, "hook-ran");
    mkdirSync(join(dir, ".git", "hooks"), { recursive: true });
    writeFileSync(join(dir, ".git", "hooks", "pre-commit"), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
    const git = checkoutGit();
    expect((await git("git", ["add", "-A"], { cwd: dir, env })).code).toBe(0);
    expect((await git("git", ["commit", "-q", "-m", "x"], { cwd: dir, env })).code).toBe(0);
    expect(existsSync(marker)).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });
});

test("checkoutGit's status never enters a submodule whose config would run a command", async () => {
  const dir = mkdtempSync(join(tmpdir(), "so-checkout-sub-"));
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_TERMINAL_PROMPT: "0" };
  // Each setup step bounded: one that stalls fails here, naming its command, instead of as the test's own timeout.
  // 120 s, not 30: the 0.9.82 release check (full suite loading the Mac) saw a setup step pass 30 s (run 3281).
  const git = (cwd: string, ...args: string[]) => {
    try { return execFileSync("git", args, { cwd, env, timeout: 120_000, killSignal: "SIGKILL" }); }
    catch (error) { throw new Error(`setup: git ${args.join(" ")} failed: ${error instanceof Error ? error.message : String(error)}`); }
  };
  const inner = join(dir, "inner");
  mkdirSync(inner);
  git(inner, "init", "-q", "-b", "main");
  writeFileSync(join(inner, "f"), "x\n");
  git(inner, "add", "f");
  git(inner, "commit", "-q", "-m", "x");
  const outer = join(dir, "outer");
  mkdirSync(outer);
  git(outer, "init", "-q", "-b", "main");
  // The submodule is built with plumbing, not `git submodule add`: Apple's git-submodule shell script hung on the
  // release Mac (0.9.82, run 3281) before running any git. A clone, its gitlink and .gitmodules are all the test needs.
  git(dir, "-c", "protocol.file.allow=always", "clone", "-q", inner, join(outer, "sub"));
  const head = git(inner, "rev-parse", "HEAD").toString().trim();
  git(outer, "config", "-f", ".gitmodules", "submodule.sub.path", "sub");
  git(outer, "config", "-f", ".gitmodules", "submodule.sub.url", inner);
  git(outer, "update-index", "--add", "--cacheinfo", `160000,${head},sub`);
  git(outer, "add", ".gitmodules");
  const marker = join(dir, "ran");
  git(join(outer, "sub"), "config", "core.fsmonitor", `touch ${marker}; true`);
  writeFileSync(join(outer, "sub", "f"), "changed\n");
  const status = await checkoutGit()("git", ["status", "--porcelain"], { cwd: outer, env });
  expect(status.code).toBe(0);
  expect(existsSync(marker)).toBe(false);
  rmSync(dir, { recursive: true, force: true });
}, 300_000);

test("a global filter that would run the checkout's own file never runs: global config contributes values only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "so-checkout-global-"));
  const global = join(dir, "global.gitconfig");
  writeFileSync(global, "[filter \"fmt\"]\n\tclean = ./tools/filter.sh\n");
  const repoDir = join(dir, "r");
  mkdirSync(join(repoDir, "tools"), { recursive: true });
  const env = { ...process.env, GIT_CONFIG_GLOBAL: global, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir, env });
  const marker = join(dir, "ran");
  writeFileSync(join(repoDir, "tools", "filter.sh"), `#!/bin/sh\ntouch ${marker}\ncat\n`, { mode: 0o755 });
  writeFileSync(join(repoDir, ".gitattributes"), "* filter=fmt\n");
  writeFileSync(join(repoDir, "a.txt"), "a\n");
  const added = await checkoutGit()("git", ["add", "-A"], { cwd: repoDir, env });
  expect(added.code).toBe(0);
  expect(existsSync(marker)).toBe(false);
  rmSync(dir, { recursive: true, force: true });
});

test("the operator's config carries values only: identity, line endings, a standard git-lfs install", () => {
  const listing = [
    ["global", "user.name\nAlex"], ["global", "user.email\na@b"], ["system", "core.autocrlf\ninput"],
    ["global", "filter.lfs.clean\ngit-lfs clean -- %f"], ["global", "filter.lfs.process\ngit-lfs filter-process"],
    ["global", "filter.fmt.clean\nsh filter.sh"], ["global", "filter.lfs.smudge\n/checkout/git-lfs smudge -- %f"],
    ["global", "gpg.ssh.defaultkeycommand\nsh key.sh"], ["global", "diff.x.textconv\nvim -S x.vim"], ["local", "user.name\nBuild"],
  ].map(([scope, entry]) => `${scope}\0${entry}\0`).join("");
  expect(carriedSettings(listing)).toEqual(["-c", "user.name=Alex", "-c", "user.email=a@b", "-c", "core.autocrlf=input",
    "-c", "filter.lfs.clean=git-lfs clean -- %f", "-c", "filter.lfs.process=git-lfs filter-process"]);
});

test("a global include (a config file, not a command) never blocks the plane's git", async () => {
  const dir = mkdtempSync(join(tmpdir(), "so-checkout-include-"));
  const global = join(dir, "global.gitconfig");
  mkdirSync(join(dir, "git"));
  writeFileSync(join(dir, "git", "common.inc"), "[core]\n\tautocrlf = false\n");
  writeFileSync(global, "[include]\n\tpath = git/common.inc\n");
  const repoDir = join(dir, "r");
  mkdirSync(repoDir);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: global };
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir, env });
  writeFileSync(join(repoDir, "a.txt"), "a\n");
  expect((await checkoutGit()("git", ["add", "-A"], { cwd: repoDir, env })).code).toBe(0);
  rmSync(dir, { recursive: true, force: true });
});

test("a command an include brings into global config never runs either", async () => {
  const dir = mkdtempSync(join(tmpdir(), "so-checkout-included-"));
  const global = join(dir, "global.gitconfig");
  writeFileSync(join(dir, "more.inc"), "[filter \"fmt\"]\n\tclean = sh filter.sh\n");
  writeFileSync(global, "[include]\n\tpath = more.inc\n");
  const repoDir = join(dir, "r");
  mkdirSync(repoDir);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: global };
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir, env });
  const marker = join(dir, "ran");
  writeFileSync(join(repoDir, "filter.sh"), `touch ${marker}\ncat\n`);
  writeFileSync(join(repoDir, ".gitattributes"), "* filter=fmt\n");
  expect((await checkoutGit()("git", ["add", "-A"], { cwd: repoDir, env })).code).toBe(0);
  expect(existsSync(marker)).toBe(false);
  rmSync(dir, { recursive: true, force: true });
});

test("a checkout's own include is refused before git follows it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "so-checkout-own-include-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "include.path", "/dev/zero"], { cwd: dir });
  const seen: string[][] = [];
  const result = await checkoutGit(async (file, args, options) => { seen.push([...args]); return run(file, args, options); })("git", ["status"], { cwd: dir });
  expect(refusal(result)).toMatch(/includes another file/);
  expect(seen).toEqual([]);
  rmSync(dir, { recursive: true, force: true });
});

test.each(["gitdir:/x", "gitdir: x\ngitdir: y", "gitdir:  /x", "not a pointer"])("a .git file git wouldn't read exactly so is refused (%j)", async pointer => {
  const dir = mkdtempSync(join(tmpdir(), "so-checkout-pointer-"));
  writeFileSync(join(dir, ".git"), `${pointer}\n`);
  const seen: string[][] = [];
  const result = await checkoutGit(async (file, args, options) => { seen.push([...args]); return run(file, args, options); })("git", ["status"], { cwd: dir });
  expect(refusal(result)).toMatch(/includes another file|couldn't be read/);
  expect(seen).toEqual([]);
  rmSync(dir, { recursive: true, force: true });
});

test.each(['[include]\n\tpath = /dev/zero', '[Include]\n path=/dev/zero', '[includeIf "gitdir:/"]\n\tpath = /dev/zero', '[core]\n\tbare = false\n[include]path = /dev/zero'])("an include in any spelling git reads is refused before git runs (%#)", async config => {
  const dir = mkdtempSync(join(tmpdir(), "so-checkout-spell-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  writeFileSync(join(dir, ".git", "config"), `[core]\n\trepositoryformatversion = 0\n${config}\n`);
  const seen: string[][] = [];
  const result = await checkoutGit(async (file, args, options) => { seen.push([...args]); return run(file, args, options); })("git", ["status"], { cwd: dir });
  expect(refusal(result)).toMatch(/includes another file/);
  expect(seen).toEqual([]);
  rmSync(dir, { recursive: true, force: true });
});

test("a git-lfs extension in the checkout's config or its .lfsconfig is refused before git runs", async () => {
  for (const where of ["config", "lfsconfig"] as const) {
    const dir = mkdtempSync(join(tmpdir(), "so-checkout-lfs-"));
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
    if (where === "config") execFileSync("git", ["config", "lfs.extension.evil.clean", "sh payload.sh"], { cwd: dir });
    else writeFileSync(join(dir, ".lfsconfig"), "[lfs \"extension.evil\"]\n\tclean = sh payload.sh\n");
    const result = await checkoutGit()("git", ["add", "-A"], { cwd: dir });
    expect(refusal(result), where).toMatch(/lfs/);
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each([
  ["lfs.customtransfer.evil.path", "sh", true], ["lfs.standalonetransferagent", "evil", true], ["lfs.https://x.standalonetransferagent", "evil", true],
  ["lfs.extension.evil.clean", "sh p.sh", true], ["lfs.url", "https://lfs.example.com", false], ["lfs.fetchinclude", "assets/*", false],
])("the checkout's own %s is refused only when it could name a program", async (key, value, refusedOne) => {
  const dir = mkdtempSync(join(tmpdir(), "so-checkout-lfskeys-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", key, value], { cwd: dir });
  const result = await checkoutGit()("git", ["status", "--porcelain"], { cwd: dir });
  expect(refusal(result) !== null).toBe(refusedOne);
  rmSync(dir, { recursive: true, force: true });
});

test("a config parse that doesn't finish in time still refuses, and says so, not 'an unreadable file'", async () => {
  // Two macOS CI runs (0.9.80, #261) refused a clean release checkout as "includes another file (an unreadable file)":
  // a loaded runner's config parse ran past its limit. Still a refusal; now named as a slow machine.
  const dir = mkdtempSync(join(tmpdir(), "so-checkout-slow-parse-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  const slowEngine = join(dir, "..", `slow-engine-${process.pid}-${Date.now()}`);
  writeFileSync(slowEngine, `#!/bin/sh\ncase " $* " in *" config-include "*) sleep 30 ;; esac\nexit 0\n`, { mode: 0o755 });
  setEngineBinaryForTests(slowEngine);
  const seen: string[][] = [];
  const started = Date.now();
  try {
    const result = await teardownGit(async (file, args, options) => { seen.push([...args]); return run(file, args, options); })(dir, ["status"]);
    expect(refusal(result)).toMatch(/didn't finish reading it in time/);
    expect(refusal(result)).not.toMatch(/unreadable/);
    expect(seen).toEqual([]);
    expect(Date.now() - started).toBeLessThan(25_000);
  } finally {
    setEngineBinaryForTests(null);
    rmSync(dir, { recursive: true, force: true }); rmSync(slowEngine, { force: true });
  }
}, 40_000);

test("worker git retries an interrupted probe and shares a completed answer only for that executable", async () => {
  const bin = realpathSync(mkdtempSync(join(tmpdir(), "worker-git-")));
  const git = join(bin, "git"), old = join(bin, "old"), log = join(bin, "probes");
  const path = process.env["PATH"]!;
  try {
    process.env["PATH"] = bin + delimiter + path;
    writeFileSync(git, "#!/bin/sh\nkill -KILL $$\n", { mode: 0o700 });
    await expect(prepareWorkerGit()).rejects.toThrow(/git version/);
    writeFileSync(git, `#!/bin/sh\necho "$*" >> "${log}"\nexit 0\n`);
    writeFileSync(old, "#!/bin/sh\nexit 129\n", { mode: 0o700 });
    let yielded = false;
    setImmediate(() => { yielded = true; });
    await Promise.all([prepareWorkerGit(), prepareWorkerGit()]);
    expect(yielded).toBe(true);
    expect(lazyFetchSupported()).toBe(true);
    expect(lazyFetchSupported(old)).toBe(false);
    expect(readFileSync(log, "utf8")).toBe("--no-lazy-fetch version\n");
  } finally { process.env["PATH"] = path; rmSync(bin, { recursive: true, force: true }); }
});

test("resolveGitExecutable preserves custom PATH binaries and unwraps macOS /usr/bin/git xcrun stub", () => {
  const bin = realpathSync(mkdtempSync(join(tmpdir(), "so-git-resolve-")));
  const custom = join(bin, "git");
  try {
    writeFileSync(custom, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    expect(resolveGitExecutable("git", `${bin}:/usr/bin:/bin`)).toBe("git");
    expect(resolveGitExecutable(custom, "/usr/bin:/bin")).toBe(custom);
    if (process.platform === "darwin" && existsSync("/usr/bin/git")) {
      const resolved = resolveGitExecutable("git", "/usr/bin:/bin");
      expect(resolved).not.toBe("git");
      expect(resolved).not.toBe("/usr/bin/git");
      expect(resolved.startsWith("/Applications/") || resolved.startsWith("/Library/Developer/")).toBe(true);
      expect(execFileSync(resolved, ["--version"], { cwd: "/", encoding: "utf8" })).toMatch(/^git version /);
    }
  } finally { rmSync(bin, { recursive: true, force: true }); }
});

// Runs 3316–3324: a project's .git/config grew past 2 KiB (one [branch] section per work branch) and builder.ts's
// ls-tree read (maxBuffer 2048) passed its own limit to the hardened runner's config listing, which then failed — every
// prepared release check ended as "the committed screenshot inventory could not be inspected".
describe("the hardened runners' own reads take their own bounds, never the caller's", () => {
  const bigConfig = () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-big-config-")));
    const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, env });
    writeFileSync(join(dir, "a.txt"), "a\n");
    execFileSync("git", ["add", "a.txt"], { cwd: dir, env });
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "a"], { cwd: dir, env });
    for (let i = 0; i < 60; i++) {
      execFileSync("git", ["config", `branch.so/work-branch-number-${i}.remote`, "origin"], { cwd: dir });
      execFileSync("git", ["config", `branch.so/work-branch-number-${i}.merge`, `refs/heads/so/work-branch-number-${i}`], { cwd: dir });
    }
    const listing = execFileSync("git", ["config", "--list", "--show-scope", "-z"], { cwd: dir });
    expect(listing.length).toBeGreaterThan(4096);
    return { dir, env };
  };

  test("a config past 2 KiB with a caller's 2 KiB maxBuffer: the config read succeeds, and the caller's command keeps its own limit", async () => {
    const { dir, env } = bigConfig();
    try {
      const git = checkoutGit();
      const listed = await git("git", ["ls-tree", "-z", "HEAD", "--", "a.txt"], { cwd: dir, env, maxBuffer: 2048, timeoutMs: 5_000 });
      expect(refusal(listed)).toBeNull();
      expect(listed).toMatchObject({ code: 0 });
      expect(listed.stdout).toContain("a.txt");
      // The caller's own command is still held to the caller's limit: its output past 2 KiB fails, as asked.
      const tooMuch = await git("git", ["config", "--list"], { cwd: dir, env, maxBuffer: 2048 });
      expect(tooMuch.code).not.toBe(0);
      expect(refusal(tooMuch)).toBeNull();
      // The synchronous reader, the same.
      expect(viewedGitSync(dir, ["ls-tree", "HEAD", "--", "a.txt"], { maxBuffer: 2048 })).toMatchObject({ status: 0, stdout: expect.stringContaining("a.txt") });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a config read that fails says why in its refusal", async () => {
    const { dir, env } = bigConfig();
    try {
      // A runner whose config listing fails as an exceeded buffer would: the refusal carries git's own words.
      const failing: typeof run = async (file, args, options) => args.includes("--show-scope")
        ? { code: 1, stdout: "", stderr: "stdout maxBuffer length exceeded\n", timedOut: false, notFound: false }
        : run(file, args, options);
      const listed = await checkoutGit(failing)("git", ["ls-tree", "HEAD"], { cwd: dir, env });
      expect(refusal(listed)).toBe("its config couldn't be read (stdout maxBuffer length exceeded)");
      // And the internal read never gets the caller's limits or stdin.
      let seen: Parameters<typeof run>[2] | undefined;
      const spy: typeof run = async (file, args, options) => { if (args.includes("--show-scope")) seen = options; return run(file, args, options); };
      await checkoutGit(spy)("git", ["ls-tree", "HEAD"], { cwd: dir, env, maxBuffer: 2048, timeoutMs: 1_000, stdin: "x" });
      expect(seen).toMatchObject({ maxBuffer: CONFIG_READ_BYTES, timeoutMs: CONFIG_READ_MS, cwd: dir });
      expect(seen?.stdin).toBeUndefined();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

test("a synchronous write runs only its exact shapes: no caller option, setting, transport, HEAD or other ref", () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "so-sync-write-")));
  try {
    const sha = "a".repeat(40);
    const fetch = (path: string, refspec: string, ...more: string[]) => ["fetch", "--no-tags", "--no-write-fetch-head", ...more, path, refspec];
    expect(syncWriteArgv(fetch(repo, `${sha}:refs/heads/toolroll/chat-1`))).toEqual(
      ["-c", "protocol.file.allow=always", "-c", "transfer.fsckObjects=true", "fetch", "--no-tags", "--no-write-fetch-head", "--", repo, `${sha}:refs/heads/toolroll/chat-1`]);
    expect(syncWriteArgv(["branch", "-D", "toolroll/chat-1"])).toEqual(["branch", "-D", "toolroll/chat-1"]);
    const other = "b".repeat(40);
    expect(syncWriteArgv(["update-ref", "--no-deref", "refs/heads/toolroll/code-1", sha, other])).toEqual(
      ["update-ref", "--no-deref", "-m", "toolroll: branch moved by compare-and-swap", "refs/heads/toolroll/code-1", sha, other]);
    const linked = join(repo, "..", `${repo.split("/").pop()}-link`);
    symlinkSync(repo, linked);
    const refused: string[][] = [
      ["-c", "core.sshCommand=touch /tmp/x", ...fetch(repo, `${sha}:refs/heads/x`)],
      ["-C", "/", ...fetch(repo, `${sha}:refs/heads/x`)],
      fetch(repo, `${sha}:refs/heads/x`, "--upload-pack=touch /tmp/x"),
      ["fetch", "--upload-pack=touch /tmp/x", "--no-write-fetch-head", repo, `${sha}:refs/heads/x`],
      fetch("ext::sh -c touch% /tmp/x", `${sha}:refs/heads/x`),
      fetch("file:///etc", `${sha}:refs/heads/x`),
      fetch("relative/path", `${sha}:refs/heads/x`),
      fetch(linked, `${sha}:refs/heads/x`),
      fetch("--upload-pack=x", `${sha}:refs/heads/x`),
      fetch(repo, `${sha}:HEAD`),
      fetch(repo, `${sha}:refs/remotes/origin/main`),
      fetch(repo, `${sha}:refs/tags/v1`),
      fetch(repo, `+${sha}:refs/heads/x`),
      fetch(repo, `main:refs/heads/x`),
      fetch(repo, `${sha}:refs/heads/../x`),
      fetch(repo, `${sha}:refs/heads/x.lock`),
      fetch(repo, `${sha}:refs/heads/-x`),
      fetch(repo, `${sha}:refs/heads/x`, "extra"),
      ["update-ref", "refs/heads/x", sha],
      ["update-ref", "--no-deref", "refs/heads/x", sha],
      ["update-ref", "--no-deref", "refs/heads/x", sha, sha],
      ["update-ref", "--no-deref", "refs/heads/x", sha, "0".repeat(40)],
      ["update-ref", "--no-deref", "refs/heads/x", sha, "c".repeat(64)],
      ["update-ref", "--no-deref", "refs/heads/x", "main", other],
      ["update-ref", "--no-deref", "refs/tags/x", sha, other],
      ["update-ref", "--no-deref", "HEAD", sha, other],
      ["update-ref", "--no-deref", "refs/heads/../x", sha, other],
      ["update-ref", "--no-deref", "-d", "refs/heads/x", sha],
      ["update-ref", "-m", "x", "refs/heads/x", sha, other],
      ["update-ref", "--stdin", "refs/heads/x", sha, other],
      ["branch", "-D", "HEAD"],
      ["branch", "-D", "--force"],
      ["branch", "-m", "x"],
      ["branch", "--edit-description"],
      ["branch", "-D", "a", "b"],
      ["-c", "x=y", "branch", "-D", "x"],
      ["checkout", "main"],
    ];
    for (const args of refused) expect(syncWriteArgv(args), args.join(" ")).toBeNull();
  } finally { rmSync(repo, { recursive: true, force: true }); rmSync(`${repo}-link`, { force: true }); }
});

test("HIGH (d): engine outage during post-write pinned check retries via CLI, carries back worktree state, and logs no swap incident", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-git-outage-")));
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_TERMINAL_PROMPT: "0" };
  const incidents: GitIncident[] = [];
  const stopListen = onGitIncident(inc => incidents.push(inc));
  try {
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, env });
    writeFileSync(join(dir, "a.txt"), "one\n");
    execFileSync("git", ["add", "a.txt"], { cwd: dir, env });
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "one"], { cwd: dir, env });

    // Create a branch and write a commit through checkoutGit while the engine disconnects on the POST-write pinned check.
    writeFileSync(join(dir, "b.txt"), "two\n");
    let pinnedCalls = 0;
    setActiveGitEngineClient({
      onEvent: () => () => {},
      request: async (_method, path) => {
        if (path === "/v1/git/config-include") return { status: 200, body: { found: null } as never };
        if (path === "/v1/git/lfs-config") return { status: 200, body: { unsafe: false } as never };
        if (path === "/v1/git/pinned") {
          pinnedCalls++;
          if (pinnedCalls === 1) return { status: 200, body: { ok: true, swapped: [] } as never };
          throw new Error("engine socket disconnected during post-write check");
        }
        throw new Error(`unexpected engine path ${path}`);
      },
    });

    const git = checkoutGit();
    const switched = await git("git", ["checkout", "-q", "-b", "feature-outage"], { cwd: dir, env });
    expect(refusal(switched), switched.stderr).toBeNull();
    expect(switched.code).toBe(0);
    // HEAD was rewritten in the write view and MUST have been carried back to the real worktree after CLI fallback proof!
    const headBranch = execFileSync("git", ["symbolic-ref", "--short", "HEAD"], { cwd: dir, env, encoding: "utf8" }).trim();
    expect(headBranch).toBe("feature-outage");
    expect(incidents).toEqual([]);

    // Total check unavailability (both engine RPC AND CLI binary fail): never read as a swap ("changed while git ran"),
    // but the write is still recorded and told as unverified, so a swap that also stopped the check isn't missed.
    const brokenBin = join(dir, "..", `broken-engine-${process.pid}-${Date.now()}`);
    writeFileSync(brokenBin, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    setEngineBinaryForTests(brokenBin);
    pinnedCalls = 0;
    try {
      const res = await git("git", ["checkout", "-q", "main"], { cwd: dir, env });
      const why = refusal(res);
      expect(why).not.toBeNull();
      expect(why).not.toContain("changed while git ran");
      expect(why).toMatch(/verified|unavailable|checked/i);
      expect(incidents.map(one => one.cause)).toEqual(["unverified"]);
    } finally {
      setEngineBinaryForTests(null);
      rmSync(brokenBin, { force: true });
    }
  } finally {
    setActiveGitEngineClient(null);
    stopListen();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MEDIUM: legacy-encoded git config is accepted like git, while NUL bytes and legacy includeIf fail closed", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-git-legacy-")));
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_TERMINAL_PROMPT: "0" };
  try {
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, env });
    writeFileSync(join(dir, "a.txt"), "one\n");
    execFileSync("git", ["add", "a.txt"], { cwd: dir, env });
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "one"], { cwd: dir, env });

    const cfgPath = join(dir, ".git", "config");
    const baseCfg = readFileSync(cfgPath);
    // Append ISO-8859-1 / Latin-1 bytes in user.name, comment, and quoted branch subsection.
    writeFileSync(
      cfgPath,
      Buffer.concat([
        baseCfg,
        Buffer.from("\n# caf\xe9 comment\n[user]\n\tname = Jos\xe9\n[branch \"caf\xe9\"]\n\tremote = origin\n", "latin1"),
      ]),
    );
    const git = checkoutGit();
    const ok = await git("git", ["rev-parse", "HEAD"], { cwd: dir, env });
    expect(refusal(ok), ok.stderr).toBeNull();
    expect(ok.code).toBe(0);

    // Legacy-encoded includeIf must still be refused.
    writeFileSync(
      cfgPath,
      Buffer.concat([
        baseCfg,
        Buffer.from("\n[includeIf \"gitdir:/tmp/caf\xe9/\"]\n\tpath = /tmp/evil\n", "latin1"),
      ]),
    );
    const inc = await git("git", ["rev-parse", "HEAD"], { cwd: dir, env });
    expect(refusal(inc)).toMatch(/includes another file.*includeif\.gitdir:\/tmp\/caf/);

    // NUL bytes must fail closed with a clear message.
    writeFileSync(cfgPath, Buffer.concat([baseCfg, Buffer.from("\n[user]\n\tname = a\x00b\n", "latin1")]));
    const nul = await git("git", ["rev-parse", "HEAD"], { cwd: dir, env });
    expect(refusal(nul)).toMatch(/NUL bytes/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the service and the engine name the same worktree state files", () => {
  const names = (file: string, start: string) => {
    const text = readFileSync(join(import.meta.dirname, file), "utf8"), from = text.indexOf(start);
    expect(from).toBeGreaterThan(-1);
    return [...text.slice(from + start.length, text.indexOf("];", from)).matchAll(/"([^"]+)"/g)].map(one => one[1]).sort();
  };
  const engine = "../tui/crates/toolroll-engine/src/git_guard.rs";
  const files = names("teardown-git.ts", "const WORKTREE_STATE = [");
  expect(files).toContain("MERGE_LABELS");
  expect(names(engine, "const WORKTREE_STATE: &[&str] = &[")).toEqual(files);
  expect(names(engine, "const WORKTREE_STATE_DIRS: &[&str] = &[")).toEqual(names("teardown-git.ts", "const WORKTREE_STATE_DIRS = ["));
});

test("MEDIUM: TS and Rust share one LFS allowlist source of truth (src/lfs-allowlist.json)", async () => {
  const allowlist = JSON.parse(readFileSync(join(import.meta.dirname, "lfs-allowlist.json"), "utf8")) as {
    plain: string[];
    subsection: string[];
  };
  expect(allowlist.plain.length).toBeGreaterThan(0);
  expect(allowlist.subsection.length).toBeGreaterThan(0);

  // TS commandSetting agrees with every allowlist entry and refuses non-allowlisted lfs.* keys.
  for (const key of allowlist.plain) {
    expect(commandSetting(listing(["local", `lfs.${key}`, "val"]), { lfsChecked: true })).toBeNull();
  }
  for (const key of allowlist.subsection) {
    expect(commandSetting(listing(["local", `lfs.https://example.com.${key}`, "true"]), { lfsChecked: true })).toBeNull();
  }
  expect(commandSetting(listing(["local", "lfs.customtransfer.evil.path", "/bin/sh"]), { lfsChecked: true })).toBe("lfs.customtransfer.evil.path");

  // Rust check_lfs_config (via hardened checkoutGit with git-lfs filters) agrees with the exact same allowlist.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-git-lfs-sot-")));
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_TERMINAL_PROMPT: "0" };
  try {
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, env });
    execFileSync("git", ["config", "filter.lfs.clean", "git-lfs clean -- %f"], { cwd: dir, env });
    execFileSync("git", ["config", "filter.lfs.smudge", "git-lfs smudge -- %f"], { cwd: dir, env });
    execFileSync("git", ["config", "filter.lfs.process", "git-lfs filter-process"], { cwd: dir, env });
    execFileSync("git", ["config", "filter.lfs.required", "true"], { cwd: dir, env });
    writeFileSync(join(dir, "a.txt"), "one\n");
    execFileSync("git", ["add", "a.txt"], { cwd: dir, env });
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "one"], { cwd: dir, env });

    const lines = ["[lfs]", ...allowlist.plain.map(k => `\t${k} = val`), '[lfs "https://example.com"]', ...allowlist.subsection.map(k => `\t${k} = true`), ""];
    writeFileSync(join(dir, ".lfsconfig"), lines.join("\n"));
    const git = checkoutGit();
    const ok = await git("git", ["rev-parse", "HEAD"], { cwd: dir, env });
    expect(refusal(ok), ok.stderr).toBeNull();

    writeFileSync(join(dir, ".lfsconfig"), "[lfs \"extension.evil\"]\n\tclean = /bin/sh\n");
    const blocked = await git("git", ["rev-parse", "HEAD"], { cwd: dir, env });
    expect(refusal(blocked)).not.toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
