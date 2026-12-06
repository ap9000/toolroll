/**
 * The recorded remote's main (remote-main.ts): which URLs Toolroll fetches from, and that every fetch runs in the
 * project's own private Git directory (kept between passes, checked before each use) with nothing inherited from the
 * system, the user or the shared repository.
 */
import { afterEach, beforeEach, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { openStore, type Store } from "./store.js";
import { run, type RunOptions } from "./exec.js";
import { REMOTE_MOVED, RemoteMains, forgetRecordedMains, parseRemoteUrl, remoteUrlProblem, sweepRemoteMainLeftovers } from "./remote-main.js";

let dir: string, store: Store;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "so-remote-main-")));
  store = openStore(join(dir, "orders.db"));
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

test("only credential-free https and ssh remotes are trusted; local and file URLs never are", () => {
  for (const url of ["https://github.com/sam/shop.git", "ssh://git@github.com/sam/shop.git", "git@github.com:sam/shop.git"]) {
    expect(parseRemoteUrl(url)).toMatchObject({ kind: "network" });
    expect(remoteUrlProblem(url)).toBeNull();
  }
  for (const url of ["C:/shop.git", "file:/srv/git/shop.git", "/srv/git/shop.git", "file:///srv/git/shop.git", "ext::sh -c id", "fd::3", "http://example.com/x.git", "git://example.com/x.git", "https://me:pw@example.com/x.git",
    "https://token@example.com/x.git", "https://example.com/x?token=secret", "../shop.git", "shop.git", "-uhelp", "https://example.com/x\n.git", "",
    // Loopback: this machine, where builds run.
    "https://localhost/shop.git", "https://LocalHost./shop.git", "ssh://git@localhost/shop.git", "git@localhost:shop.git", "git@LOCALHOST:shop.git", "https://git.localhost/x.git",
    "https://127.0.0.1/x.git", "https://127.255.255.254:8443/x.git", "ssh://git@127.0.0.1/x.git", "ssh://127.1/x.git", "git@127.0.0.1:x.git", "git@127.9.9.9:x.git",
    "https://0x7f.1/x.git", "ssh://2130706433/x.git", "git@0177.0.0.1:x.git", "https://0.0.0.0/x.git",
    "https://[::1]/x.git", "ssh://git@[::1]/x.git", "ssh://[0:0:0:0:0:0:0:1]:22/x.git", "https://[::ffff:127.0.0.1]/x.git"]) {
    expect(parseRemoteUrl(url)).toHaveProperty("why");
    expect(remoteUrlProblem(url)).not.toBeNull();
  }
});

test("addresses beside loopback stay trusted", () => {
  for (const url of ["https://126.255.255.255/x.git", "https://128.0.0.1/x.git", "ssh://git@[2001:db8::1]/x.git", "git@10.0.0.127:x.git", "https://localhost.example.com/x.git", "git@my-localhost:x.git"])
    expect(remoteUrlProblem(url), url).toBeNull();
});

test("production refuses file transport for the recorded remote; only a test fixture opts in, and only the local result fetch allows it", async () => {
  const sh = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
  const origin = join(dir, "origin.git"), repo = join(dir, "shop"), scratch = join(dir, "evidence");
  sh(dir, ["init", "-q", "--bare", "-b", "main", origin]);
  mkdirSync(repo);
  sh(repo, ["init", "-q", "-b", "main"]);
  writeFileSync(join(repo, "a"), "a\n");
  sh(repo, ["add", "."]);
  sh(repo, ["commit", "-qm", "a"]);
  sh(repo, ["push", "-q", origin, "main"]);
  store.upsertProject(repo, "shop", new Date(), { remoteUrl: "https://trusted.example/shop.git" });
  const calls: (readonly string[])[] = [];
  const fileAllowed = (args: readonly string[]) => args.filter(arg => arg.startsWith("protocol.file.allow="));
  // The URL alone maps to the local fixture: git sees a local path and production's settings refuse it.
  const mapped = new RemoteMains(store, (file, args, options) => { calls.push(args); return run(file, args.map(arg => arg === "https://trusted.example/shop.git" ? origin : arg), options); }, scratch, "");
  expect(await mapped.read(repo)).toEqual({ ok: false, why: "Toolroll couldn't read the project's remote main" });
  expect(fileAllowed(calls[1]!)).toEqual(["protocol.file.allow=never"]);
  expect(calls.filter(args => args.includes("fetch"))).toEqual([]);
  await mapped.close();
  // The fixture opts its one remote fetch in; the result's commit comes from the registered project path, never a relative one.
  calls.length = 0;
  const fixture = new RemoteMains(store, (file, args, options) => {
    calls.push(args);
    return run(file, args.includes("https://trusted.example/shop.git") ? args.map(arg => arg === "https://trusted.example/shop.git" ? origin : arg === "protocol.file.allow=never" ? "protocol.file.allow=always" : arg) : args, options);
  }, scratch, "");
  const read = await fixture.read(repo);
  if (!read.ok) throw new Error(read.why);
  sh(repo, ["commit", "-q", "--allow-empty", "-m", "b"]);
  const head = sh(repo, ["rev-parse", "HEAD"]);
  expect(await read.remote.bring("shop", head)).toBe(false);
  expect(await read.remote.bring(repo, head)).toBe(true);
  expect(calls.filter(args => args.includes("fetch")).map(args => [args[args.indexOf("--") + 1], fileAllowed(args)])).toEqual([
    ["https://trusted.example/shop.git", ["protocol.file.allow=never"]], [repo, ["protocol.file.allow=always"]]]);
  await fixture.close();
});

test("a fetch runs in a private directory with system, global and replace config off, and keeps only that directory", async () => {
  const sh = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
  const origin = join(dir, "origin.git"), repo = join(dir, "shop"), scratch = join(dir, "evidence");
  sh(dir, ["init", "-q", "--bare", "-b", "main", origin]);
  mkdirSync(repo);
  sh(repo, ["init", "-q", "-b", "main"]);
  writeFileSync(join(repo, "a"), "a\n");
  sh(repo, ["add", "."]);
  sh(repo, ["commit", "-qm", "a"]);
  sh(repo, ["push", "-q", origin, "main"]);
  store.upsertProject(repo, "shop", new Date(), { remoteUrl: "https://trusted.example/shop.git" });
  const calls: { args: readonly string[]; options: RunOptions | undefined }[] = [];
  const remotes = new RemoteMains(store, (file, args, options) => {
    calls.push({ args, options });
    return run(file, args.map(arg => arg === "https://trusted.example/shop.git" ? origin : arg === "protocol.file.allow=never" ? "protocol.file.allow=always" : arg), options);
  }, scratch, "");
  const read = await remotes.read(repo);
  expect(read.ok && read.remote.main).toBe(sh(repo, ["rev-parse", "main"]));
  for (const { options } of calls) {
    expect(options?.env).toMatchObject({ GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0" });
    expect(options?.envAllowlist).not.toContain("GIT_DIR");
  }
  expect(calls[0]!.args).toEqual(expect.arrayContaining(["init", "--bare", "--template="]));
  const peekCall = calls.find(c => c.args.includes("ls-remote"))!;
  const fetchCall = calls.find(c => c.args.includes("fetch"))!;
  expect(peekCall.args).toEqual(expect.arrayContaining(["protocol.ext.allow=never", "protocol.file.allow=never", "core.hooksPath=/dev/null", "credential.helper=", "ls-remote", "--", "https://trusted.example/shop.git", "refs/heads/main"]));
  expect(peekCall.args.filter(arg => arg.startsWith("credential.helper="))).toEqual(["credential.helper="]);
  expect(fetchCall.args).toEqual(expect.arrayContaining(["protocol.ext.allow=never", "protocol.file.allow=never", "core.hooksPath=/dev/null", "credential.helper=", "--", "https://trusted.example/shop.git", "+refs/heads/main:refs/toolroll/remote-main"]));
  expect(fetchCall.args.filter(arg => arg.startsWith("credential.helper="))).toEqual(["credential.helper="]);
  await remotes.close();
  expect(readdirSync(scratch)).toEqual([".remote-mains"]);
  if (!read.ok) throw new Error(read.why);
  const name = basename(read.remote.gitDir);
  expect(readdirSync(join(scratch, ".remote-mains")).sort()).toEqual([name, `${name}.main`]);
  expect(readFileSync(`${read.remote.gitDir}.main`, "utf8").trim()).toBe(read.remote.main);
  if (process.platform !== "win32") expect(statSync(`${read.remote.gitDir}.main`).mode & 0o777).toBe(0o600);
});

const sh = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
const TRUSTED = "https://trusted.example/shop.git";
/** A project whose recorded remote maps to a local bare origin, and a RemoteMains whose remote fetch opts into file. */
function fixture(files = 1): { origin: string; repo: string; scratch: string; remotes: () => RemoteMains; calls: (readonly string[])[] } {
  const origin = join(dir, "origin.git"), repo = join(dir, "shop"), scratch = join(dir, "evidence");
  sh(dir, ["init", "-q", "--bare", "-b", "main", origin]);
  mkdirSync(repo);
  sh(repo, ["init", "-q", "-b", "main"]);
  for (let at = 0; at < files; at++) writeFileSync(join(repo, `f${at}`), `${at}\n`);
  sh(repo, ["add", "."]);
  sh(repo, ["commit", "-qm", "a"]);
  sh(repo, ["push", "-q", origin, "main"]);
  store.upsertProject(repo, "shop", new Date(), { remoteUrl: TRUSTED });
  const calls: (readonly string[])[] = [];
  const remotes = () => new RemoteMains(store, (file, args, options) => {
    calls.push(args);
    return run(file, args.includes(TRUSTED) ? args.map(arg => arg === TRUSTED ? origin : arg === "protocol.file.allow=never" ? "protocol.file.allow=always" : arg) : args, options);
  }, scratch, "");
  return { origin, repo, scratch, remotes, calls };
}
const objects = (gitDir: string) => Object.fromEntries(sh(gitDir, ["--git-dir", gitDir, "count-objects", "-v"]).split("\n").map(line => line.split(": ")).map(([key, value]) => [key!, Number(value)]));

test("a second pass reuses the project's private directory and fetches only what changed; result refs go at close", async () => {
  const { origin, repo, remotes, calls } = fixture(120);
  // Over git's unpack limit: the first fetch keeps a pack, and a full refetch would keep another.
  const first = remotes();
  const one = await first.read(repo);
  if (!one.ok) throw new Error(one.why);
  const before = objects(one.remote.gitDir);
  expect(before["packs"]).toBe(1);
  sh(repo, ["commit", "-q", "--allow-empty", "-m", "local only"]);
  expect(await one.remote.bring(repo, sh(repo, ["rev-parse", "HEAD"]))).toBe(true);
  await first.close();
  expect(sh(dir, ["--git-dir", one.remote.gitDir, "for-each-ref", "--format=%(refname)"])).toBe("refs/toolroll/remote-main");
  writeFileSync(join(repo, "new"), "new\n");
  sh(repo, ["add", "."]);
  sh(repo, ["commit", "-qm", "b"]);
  sh(repo, ["push", "-q", origin, "HEAD:main"]);
  calls.length = 0;
  const second = remotes();
  const two = await second.read(repo);
  if (!two.ok) throw new Error(two.why);
  expect(two.remote.gitDir).toBe(one.remote.gitDir);
  expect(two.remote.main).toBe(sh(repo, ["rev-parse", "HEAD"]));
  // No init, one ls-remote, one fetch, and only the new objects: the first pack is untouched and no second one came.
  expect(calls.filter(args => args.includes("init"))).toEqual([]);
  expect(calls.filter(args => args.includes("ls-remote"))).toHaveLength(1);
  expect(calls.filter(args => args.includes("fetch"))).toHaveLength(1);
  const after = objects(two.remote.gitDir);
  expect([after["packs"], after["in-pack"]]).toEqual([before["packs"], before["in-pack"]]);
  expect(after["count"]! - before["count"]!).toBeLessThanOrEqual(4);
  // The fetch is hardened exactly as before.
  const fetch = calls.find(args => args.includes("fetch"))!;
  expect(fetch).toEqual(expect.arrayContaining(["core.hooksPath=/dev/null", "protocol.allow=never", "protocol.ext.allow=never", "protocol.file.allow=never", "credential.helper=", "gc.auto=0", "http.followRedirects=false",
    "--no-tags", "--no-write-fetch-head", "--", TRUSTED, "+refs/heads/main:refs/toolroll/remote-main"]));
  await second.close();
});

test("a kept directory that is a link, not bare, configured beyond core, or holding alternates, grafts or shallow state is made again", async () => {
  const { repo, scratch, remotes, calls } = fixture();
  const first = await remotes().read(repo);
  if (!first.ok) throw new Error(first.why);
  const kept = first.remote.gitDir;
  const elsewhere = join(dir, "elsewhere.git");
  sh(dir, ["init", "-q", "--bare", elsewhere]);
  const tampers: [string, () => void][] = [
    ["a link", () => { rmSync(kept, { recursive: true, force: true }); symlinkSync(elsewhere, kept); }],
    ["the parent a link", () => { const parent = join(scratch, ".remote-mains"); rmSync(parent, { recursive: true, force: true }); mkdirSync(join(dir, "other"), { recursive: true }); symlinkSync(join(dir, "other"), parent); }],
    ["not bare", () => sh(dir, ["--git-dir", kept, "config", "core.bare", "false"])],
    ["an include", () => appendFileSync(join(kept, "config"), `[include]\n\tpath = ${join(dir, "x")}\n`)],
    ["a remote", () => sh(dir, ["--git-dir", kept, "config", "remote.origin.url", "https://elsewhere.example/x.git"])],
    ["a core command", () => sh(dir, ["--git-dir", kept, "config", "core.sshCommand", "touch /tmp/owned"])],
    ["alternates", () => { mkdirSync(join(kept, "objects", "info"), { recursive: true }); writeFileSync(join(kept, "objects", "info", "alternates"), join(elsewhere, "objects")); }],
    ["grafts", () => { mkdirSync(join(kept, "info"), { recursive: true }); writeFileSync(join(kept, "info", "grafts"), ""); }],
    ["shallow", () => writeFileSync(join(kept, "shallow"), first.remote.main)],
    ["commondir", () => writeFileSync(join(kept, "commondir"), elsewhere)],
    ["unknown top-level entry", () => writeFileSync(join(kept, "packed-refs.lock"), "")],
    ["bad HEAD", () => writeFileSync(join(kept, "HEAD"), "not a ref\n")],
    ["symlinked info", () => { rmSync(join(kept, "info"), { recursive: true, force: true }); symlinkSync(elsewhere, join(kept, "info")); }],
  ];
  for (const [what, tamper] of tampers) {
    tamper();
    calls.length = 0;
    const remade = remotes();
    const read = await remade.read(repo);
    expect(read.ok, what).toBe(true);
    expect(calls.filter(args => args.includes("init")), what).toHaveLength(1);
    expect(statSync(kept).isDirectory() && !existsSync(join(kept, "shallow")) && !existsSync(join(kept, "objects", "info", "alternates")), what).toBe(true);
    expect(sh(dir, ["--git-dir", kept, "config", "--list", "--local"]).split("\n").every(line => line.startsWith("core.")), what).toBe(true);
    await remade.close();
  }
  // What the links pointed at is untouched.
  expect(existsSync(join(elsewhere, "HEAD"))).toBe(true);
});

test("leftover per-pass folders older than the worker's start go, a few a pass; links, newer folders and other names stay", async () => {
  const root = join(dir, "evidence");
  mkdirSync(root);
  const start = new Date("2026-12-05T15:47:00.000Z");
  const old = new Date(start.getTime() - 86_400_000);
  const target = join(dir, "target");
  mkdirSync(target);
  writeFileSync(join(target, "keep"), "keep");
  const make = (name: string, at: Date) => { mkdirSync(join(root, name)); writeFileSync(join(root, name, "HEAD"), "x"); utimesSync(join(root, name), at, at); };
  for (const name of [".remote-main-aaaaa1", ".remote-main-bbbbb2", ".remote-main-ccccc3"]) make(name, old);
  make(".remote-main-newer1", new Date(start.getTime() + 60_000));
  make(".remote-main-toolong7", old);
  make("42", old);
  make(".remote-mains", old);
  symlinkSync(target, join(root, ".remote-main-link01"));
  writeFileSync(join(root, ".remote-main-file01"), "x");
  utimesSync(join(root, ".remote-main-file01"), old, old);
  expect((await sweepRemoteMainLeftovers(root, start, 2)).map(path => path.slice(root.length + 1))).toEqual([".remote-main-aaaaa1", ".remote-main-bbbbb2"]);
  expect((await sweepRemoteMainLeftovers(root, start, 2)).map(path => path.slice(root.length + 1))).toEqual([".remote-main-ccccc3"]);
  expect(await sweepRemoteMainLeftovers(root, start, 2)).toEqual([]);
  expect(readdirSync(root).sort()).toEqual([".remote-main-file01", ".remote-main-link01", ".remote-main-newer1", ".remote-main-toolong7", ".remote-mains", "42"]);
  expect(readdirSync(target)).toEqual(["keep"]);
  expect(await sweepRemoteMainLeftovers(join(dir, "missing"), start, 2)).toEqual([]);
});

test("ls-remote skips fetch when main is unchanged, fetches when it moves, and fails closed without fetching on error, empty or redirect", async () => {
  const { origin, repo, scratch, remotes, calls } = fixture();
  const first = remotes();
  const one = await first.read(repo);
  if (!one.ok) throw new Error(one.why);
  await first.close();

  // Unchanged remote: exactly one git call (hardened ls-remote), no rev-parse and zero fetches.
  calls.length = 0;
  const unchanged = remotes();
  const two = await unchanged.read(repo);
  if (!two.ok) throw new Error(two.why);
  expect(two.remote.main).toBe(one.remote.main);
  expect(calls).toHaveLength(1);
  expect(calls.filter(args => args.includes("ls-remote"))).toHaveLength(1);
  expect(calls.filter(args => args.includes("rev-parse"))).toEqual([]);
  expect(calls.filter(args => args.includes("fetch"))).toEqual([]);
  const peek = calls.find(args => args.includes("ls-remote"))!;
  expect(peek).toEqual(expect.arrayContaining([
    "core.hooksPath=/dev/null", "protocol.allow=never", "protocol.ext.allow=never", "protocol.file.allow=never",
    "credential.helper=", "http.followRedirects=false", "ls-remote", "--", TRUSTED, "refs/heads/main",
  ]));
  await unchanged.close();

  // Changed remote: one ls-remote followed by one hardened fetch, updating the recorded sha and .main sidecar file.
  writeFileSync(join(repo, "moved"), "moved\n");
  sh(repo, ["add", "."]);
  sh(repo, ["commit", "-qm", "move main"]);
  sh(repo, ["push", "-q", origin, "HEAD:main"]);
  const nextHead = sh(repo, ["rev-parse", "HEAD"]);
  calls.length = 0;
  const changed = remotes();
  const three = await changed.read(repo);
  if (!three.ok) throw new Error(three.why);
  expect(three.remote.main).toBe(nextHead);
  expect(calls.filter(args => args.includes("ls-remote"))).toHaveLength(1);
  expect(calls.filter(args => args.includes("fetch"))).toHaveLength(1);
  expect(readFileSync(`${one.remote.gitDir}.main`, "utf8").trim()).toBe(nextHead);
  await changed.close();

  // Simulated worker restart (process map cleared): reads <dir>.main and costs exactly one ls-remote, no rev-parse, no fetch.
  forgetRecordedMains();
  calls.length = 0;
  const afterRestart = remotes();
  const four = await afterRestart.read(repo);
  if (!four.ok) throw new Error(four.why);
  expect(four.remote.main).toBe(nextHead);
  expect(calls).toHaveLength(1);
  expect(calls.filter(args => args.includes("ls-remote"))).toHaveLength(1);
  expect(calls.filter(args => args.includes("rev-parse"))).toEqual([]);
  expect(calls.filter(args => args.includes("fetch"))).toEqual([]);
  await afterRestart.close();

  // Corrupt, symlinked, or missing <dir>.main on a cold map falls back to rev-parse once without fetching, and heals the file.
  const coldScratch = join(dir, "evidence-cold");
  cpSync(join(scratch, ".remote-mains"), join(coldScratch, ".remote-mains"), { recursive: true });
  const coldDir = join(coldScratch, ".remote-mains", basename(one.remote.gitDir));
  const coldMain = `${coldDir}.main`;
  const fakeTarget = join(dir, "fake-main");
  writeFileSync(fakeTarget, `${nextHead}\n`);
  const coldCalls: (readonly string[])[] = [];
  const coldRemotes = () => new RemoteMains(store, (file, args, options) => {
    coldCalls.push(args);
    return run(file, args.includes(TRUSTED) ? args.map(arg => arg === TRUSTED ? origin : arg === "protocol.file.allow=never" ? "protocol.file.allow=always" : arg) : args, options);
  }, coldScratch, "");
  for (const [label, corrupt] of [
    ["corrupt text", () => writeFileSync(coldMain, "not-a-sha\n")],
    ["oversized", () => writeFileSync(coldMain, `${nextHead}\n${"x".repeat(80)}`)],
    ["symlink", () => { rmSync(coldMain, { force: true }); symlinkSync(fakeTarget, coldMain); }],
    ["missing", () => rmSync(coldMain, { force: true })],
  ] as const) {
    corrupt();
    forgetRecordedMains();
    coldCalls.length = 0;
    const cold = coldRemotes();
    const res = await cold.read(repo);
    if (!res.ok) throw new Error(`${label}: ${res.why}`);
    expect(res.remote.main, label).toBe(nextHead);
    expect(coldCalls.filter(args => args.includes("init")), label).toEqual([]);
    expect(coldCalls.filter(args => args.includes("ls-remote")), label).toHaveLength(1);
    expect(coldCalls.filter(args => args.includes("rev-parse")), label).toHaveLength(1);
    expect(coldCalls.filter(args => args.includes("fetch")), label).toEqual([]);
    expect(readFileSync(coldMain, "utf8").trim(), label).toBe(nextHead);
    await cold.close();
  }
  // After healing, another cold restart costs only one ls-remote.
  forgetRecordedMains();
  coldCalls.length = 0;
  const coldHealed = coldRemotes();
  const healed = await coldHealed.read(repo);
  if (!healed.ok) throw new Error(healed.why);
  expect(healed.remote.main).toBe(nextHead);
  expect(coldCalls).toHaveLength(1);
  expect(coldCalls.filter(args => args.includes("ls-remote"))).toHaveLength(1);
  await coldHealed.close();

  // A kept directory that is discarded removes its .main file before re-init/fetch; a failed fetch leaves no stale .main file.
  const mainPath = `${one.remote.gitDir}.main`;
  expect(existsSync(mainPath)).toBe(true);
  writeFileSync(join(one.remote.gitDir, "shallow"), nextHead);
  let sawMainDuringInit: boolean | null = null;
  const failingFetch = new RemoteMains(store, (file, args, options) => {
    if (args.includes("init")) sawMainDuringInit = existsSync(mainPath);
    if (args.includes("fetch")) return Promise.resolve({ code: 128, stdout: "", stderr: "fatal: offline", timedOut: false, notFound: false });
    return run(file, args.includes(TRUSTED) ? args.map(arg => arg === TRUSTED ? origin : arg === "protocol.file.allow=never" ? "protocol.file.allow=always" : arg) : args, options);
  }, scratch, "");
  expect(await failingFetch.read(repo)).toEqual({ ok: false, why: "Toolroll couldn't read the project's remote main" });
  expect(sawMainDuringInit).toBe(false);
  expect(existsSync(mainPath)).toBe(false);
  await failingFetch.close();

  // Recovery after discard: re-fetches and writes <dir>.main, so a subsequent cold restart costs one ls-remote.
  calls.length = 0;
  const remade = remotes();
  const five = await remade.read(repo);
  if (!five.ok) throw new Error(five.why);
  expect(five.remote.main).toBe(nextHead);
  expect(existsSync(mainPath)).toBe(true);
  expect(readFileSync(mainPath, "utf8").trim()).toBe(nextHead);
  await remade.close();
  forgetRecordedMains();
  calls.length = 0;
  const afterRemade = remotes();
  const six = await afterRemade.read(repo);
  if (!six.ok) throw new Error(six.why);
  expect(six.remote.main).toBe(nextHead);
  expect(calls).toHaveLength(1);
  expect(calls.filter(args => args.includes("ls-remote"))).toHaveLength(1);
  await afterRemade.close();

  // Failing, empty and redirected ls-remote all return not-proven / moved with zero fetches.
  const cases: { name: string; out: { code: number; stdout: string; stderr: string }; expected: { ok: false; why: string; reason?: "moved" } }[] = [
    { name: "failed", out: { code: 128, stdout: "", stderr: "fatal: unable to access" }, expected: { ok: false, why: "Toolroll couldn't read the project's remote main" } },
    { name: "empty", out: { code: 0, stdout: "", stderr: "" }, expected: { ok: false, why: "Toolroll couldn't read the project's remote main" } },
    { name: "redirect", out: { code: 128, stdout: "", stderr: "fatal: unable to access 'https://trusted.example/shop.git/': The requested URL returned error: 301" }, expected: { ok: false, why: REMOTE_MOVED, reason: "moved" } },
  ];
  for (const oneCase of cases) {
    const seen: (readonly string[])[] = [];
    const custom = new RemoteMains(store, (file, args, options) => {
      seen.push(args);
      if (args.includes("ls-remote")) return Promise.resolve({ ...oneCase.out, timedOut: false, notFound: false });
      return run(file, args, options);
    }, scratch, "");
    expect(await custom.read(repo), oneCase.name).toEqual(oneCase.expected);
    expect(seen.filter(args => args.includes("ls-remote")), oneCase.name).toHaveLength(1);
    expect(seen.filter(args => args.includes("fetch")), oneCase.name).toEqual([]);
    await custom.close();
  }
});
