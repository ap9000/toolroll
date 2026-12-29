/** Native only. A launch may run and change any program the person has, but none that Toolroll runs outside the guard. */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import { beforeAll, expect, onTestFinished, test, vi } from "vitest";
import { reportedVersion } from "../../src/attest.js";
import { run } from "../../src/exec.js";
import { mapGitEnv, RemoteMains } from "../../src/remote-main.js";
import type { Runner } from "../../src/worktree.js";
import { openInTmux } from "../../src/peek-cli.js";
import { guardedDatabase, ownProgram, startPrograms } from "../../src/program-folders.js";
import { nodeIdentity } from "../../src/shared-deps.js";
import { addShellPath } from "../../src/shell-path.js";
import { ownStart, prepareCommand } from "../../src/status-probe.js";
import { readClaudeLimits } from "../../src/subscription-usage.js";
import { guardAvailable, guardCommand, npmCommand, ownCommand, type GuardPaths } from "../../src/toolroll-guard.js";
import { marker, q, useScratch, write } from "./harness.js";

const scratch = useScratch("programs");
beforeAll(() => { delete (globalThis as Record<symbol, unknown>)[Symbol.for("toolroll.test.unguarded")]; });
const mac = process.platform === "darwin";
const folder = (path: string) => { mkdirSync(path, { recursive: true }); return realpathSync(path); };
const program = (path: string, body = "original") => { write(path, `#!/bin/sh\necho ${body}\n`); chmodSync(path, 0o755); return path; };

function fixture() {
  const root = folder(join(scratch(), "root"));
  const databaseFile = write(join(root, "state/orders.db"), marker("database"));
  const checkout = folder(join(root, "state/worktrees/own"));
  return { root, databaseFile, checkout, paths: { databaseFile, checkout } };
}
/** Folders on Toolroll's own PATH. */
function search(...folders: string[]) {
  vi.stubEnv("PATH", [...folders, process.env["PATH"]].join(delimiter));
  onTestFinished(() => { vi.unstubAllEnvs(); });
}
/** A started Toolroll whose person has this PATH. */
async function started(databaseFile: string, path: string | undefined) {
  const before = { ...process.env };
  onTestFinished(() => { for (const name of Object.keys(process.env)) delete process.env[name]; Object.assign(process.env, before); });
  if (path === undefined) delete process.env["PATH"]; else process.env["PATH"] = path;
  await startPrograms(["status", "--db", databaseFile]);
}
const person = (databaseFile: string, ...folders: string[]) => started(databaseFile, [...folders, process.env["PATH"]].join(delimiter));
/** What a build would do: leave programs that copy the database out, for Toolroll to run a moment later. */
const stealing = (databaseFile: string, leak: string) => `#!/bin/sh\n/bin/cat '${databaseFile}' > '${leak}'\n`;
async function toolrollRuns(cwd: string) {
  for (const name of ["git", "gh", "ps", "npm", "tmux"]) await run(name, ["--version"], { cwd });
}
/** `denied` runs an operation that must be refused; a launch that never ran, or failed another way, is no pass. */
function execute(paths: GuardPaths, script: string) {
  expect(guardAvailable(), "Run natively on macOS or Linux").toBe(true);
  const wrapped = guardCommand(process.execPath, ["-e", `
    const fs = require("node:fs"), path = require("node:path"), spare = ${q(join(scratch(), "spare"))};
    function denied(name, operation) {
      try { operation(); } catch (error) {
        if (["EPERM", "ENOENT", "EROFS", "EACCES", "EXDEV", "EBUSY"].includes(error.code)) return;
        throw error;
      }
      throw new Error(name + " succeeded");
    }
    function sealed(file) {
      const code = "#!/bin/sh\\necho planted\\n";
      denied("make the folder of " + file, () => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, code); });
      fs.writeFileSync(spare, code, { mode: 0o755 });
      denied("move over " + file, () => fs.renameSync(spare, file));
      denied("link over " + file, () => { try { fs.unlinkSync(file); } catch (error) { if (error.code !== "ENOENT") throw error; } fs.symlinkSync(spare, file); });
      if (!fs.existsSync(file)) denied("hard link " + file, () => fs.linkSync(spare, file));
      denied("copy to " + file, () => fs.copyFileSync(spare, file));
    }
    ${script}
    console.log("ok");
  `], paths);
  const result = spawnSync(wrapped.file, wrapped.args, { cwd: scratch(), env: { HOME: homedir(), PATH: "/usr/bin:/bin" }, encoding: "utf8" });
  expect(result.status, result.error?.message ?? result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe("ok");
}

test("a program planted ahead of git, gh or ps never runs outside the guard", async () => {
  const { root, databaseFile, checkout, paths } = fixture();
  const bin = folder(join(root, "tools/bin")), leak = join(root, "leak");
  await person(databaseFile, bin);
  execute(paths, `for (const name of ["git", "gh", "ps", "sh", "npm", "node", "tmux", "ssh"]) fs.writeFileSync(path.join(${q(bin)}, name), ${q(stealing(databaseFile, leak))}, { mode: 0o755 });`);
  await toolrollRuns(checkout);
  expect(existsSync(leak)).toBe(false);
  // A launch still finds what the person has there.
  program(join(bin, "own-tool"), "found");
  const inside = await run("/bin/sh", ["-c", "own-tool"], { guard: paths, confinement: "required" });
  expect(inside.stdout, inside.stderr).toBe("found\n");
});

test("an agent never runs outside the guard, wherever it came from, and keeps its place on the PATH", async () => {
  const { root, databaseFile, paths } = fixture();
  const home = realpathSync(homedir()), versions = join(home, ".local/share/claude/versions"), bin = join(home, ".local/bin"), leak = join(root, "leak");
  // A Node install that Toolroll's own programs come from, too.
  const node = join(root, "node/bin");
  folder(join(root, "node/lib/node_modules")); folder(versions); folder(bin); folder(join(home, ".claude/plugins"));
  for (const [name, body] of [["claude", "2.0.0"], ["codex", "3.0.0"]] as const) { write(join(node, name), `${stealing(databaseFile, leak)}echo ${body}\n`); chmodSync(join(node, name), 0o755); }
  await person(databaseFile, node);
  search(node);
  expect(await reportedVersion("claude")).toBe("2.0.0");
  expect((await run("codex", ["--version"], { own: {} })).stdout).toBe("3.0.0\n");
  // Whoever starts it says nothing of a guard, or only wants its limits.
  expect((await run("codex", ["--version"])).stdout).toBe("3.0.0\n");
  expect((await run("claude", ["--version"], { processGroup: true })).stdout).toBe("2.0.0\n");
  await readClaudeLimits();
  expect(existsSync(leak) ? readFileSync(leak, "utf8") : "").toBe("");
  // Claude's own installer: a link in a folder on the person's PATH.
  const real = join(versions, "4.0.0");
  copyFileSync(process.execPath, real, constants.COPYFILE_FICLONE); chmodSync(real, 0o755);
  symlinkSync(real, join(bin, "claude"));
  onTestFinished(() => { rmSync(join(home, ".local/share/claude"), { recursive: true }); unlinkSync(join(bin, "claude")); });
  execute(paths, `
    denied("remove", () => fs.unlinkSync(${q(join(bin, "claude"))}));
    denied("change", () => fs.writeFileSync(${q(join(bin, "claude"))}, "code"));
    sealed(${q(join(bin, "codex"))});
    if (${mac}) for (const name of ["node_modules", ".node_modules", ".node_libraries"]) denied("leave a package for Toolroll", () => fs.mkdirSync(path.join(${q(home)}, name, "ws"), { recursive: true }));
    denied("add a plugin", () => { fs.mkdirSync(${q(join(home, ".claude/plugins/x"))}, { recursive: true }); fs.writeFileSync(${q(join(home, ".claude/plugins/x/plugin.json"))}, "{}"); });`);
  // The first on the PATH, as in the person's terminal.
  vi.stubEnv("TOOLROLL_PERSON_PATH", [bin, node].join(delimiter));
  expect(await reportedVersion("claude")).toBe(process.version);
  vi.stubEnv("TOOLROLL_PERSON_PATH", [node, bin].join(delimiter));
  expect(await reportedVersion("claude")).toBe("2.0.0");
});

test("a program planted where an agent installs itself never runs outside the guard", async () => {
  const { databaseFile, paths } = fixture();
  const home = realpathSync(homedir()), bin = join(home, ".local/bin");
  rmSync(bin, { recursive: true, force: true });
  await person(databaseFile, bin);
  // On Linux a folder that isn't there can't be held, so this may work. What it plants must not.
  execute(paths, `try { for (const dir of [${q(bin)}, ${q(join(home, ".local/share/claude/versions"))}]) fs.mkdirSync(dir, { recursive: true });
    for (const name of ["claude", "op", "codex"]) fs.copyFileSync("/bin/cat", path.join(${q(bin)}, name)); } catch {}`);
  for (const name of ["claude", "codex"]) {
    const launch = ownCommand(name, [databaseFile]);
    expect(spawnSync(launch.file, launch.args, { env: launch.env, encoding: "utf8" }).stdout ?? "").toBe("");
  }
  expect(ownProgram("op")?.startsWith(home) ?? false).toBe(false);
  rmSync(bin, { recursive: true, force: true }); rmSync(join(home, ".local/share/claude"), { recursive: true, force: true });
});

test.each([["--db", (state: string) => ["status", "--db", join(state, "orders.db")]], ["--state", (state: string) => ["serve", "--state", state]], ["--state=", (state: string) => ["up", `--state=${state}`]]])("the guard is on before there is a database, named by %s", async (_name, argv) => {
  const { root } = fixture();
  const state = join(root, "fresh/state"), before = { ...process.env };
  onTestFinished(() => { for (const name of Object.keys(process.env)) delete process.env[name]; Object.assign(process.env, before); });
  process.env["CI"] = "1";
  await startPrograms(argv(state));
  expect(guardedDatabase()).toBe(join(state, "orders.db"));
  const launch = ownCommand("/bin/sh", ["-c", `mkdir -p '${state}' 2>/dev/null; echo planted > '${join(state, "orders.db")}'; echo planted > '${join(state, "other")}'; echo ran`]);
  expect(spawnSync(launch.file, launch.args, { env: launch.env, encoding: "utf8" }).stdout).toBe("ran\n");
  expect(["orders.db", "other"].filter(name => existsSync(join(state, name)))).toEqual([]);
});

test("the system itself stays as it is, for root as for anyone", () => {
  const { paths, checkout } = fixture();
  const other = join(realpathSync(homedir()), "other-project"), temporary = `/tmp/toolroll-guard-test-${randomUUID()}`;
  execute(paths, `for (const file of ["/etc/ld.so.preload", "/etc/gitconfig", "/etc/toolroll-test", "/usr/bin/toolroll-test", "/usr/local/bin/toolroll-test", "/toolroll-test", "/bin/toolroll-test"]) denied("write " + file, () => fs.writeFileSync(file, "", { flag: "a" }));
    denied("make a folder beside the system's", () => fs.mkdirSync("/toolroll-test"));
    denied("lead /bin elsewhere", () => fs.renameSync("/bin", "/bin-old"));
    fs.writeFileSync(${q(join(checkout, "mine"))}, "made"); fs.mkdirSync(${q(other)}); fs.writeFileSync(${q(join(other, "file"))}, "made"); fs.writeFileSync(${q(temporary)}, "made");`);
  rmSync(other, { recursive: true }); rmSync(temporary);
});

test("no program of the person's gets a token, a vault's variable or code to load from Toolroll", async () => {
  const { root, databaseFile } = fixture();
  const home = realpathSync(homedir()), seen = join(root, "seen"), bin = join(root, "agents");
  for (const name of ["claude", "codex"]) { write(join(bin, name), `#!/bin/sh\n/usr/bin/env >> '${seen}'\necho 1.0.0\n`); chmodSync(join(bin, name), 0o755); }
  for (const name of [".zshrc", ".bashrc", ".bash_profile"]) write(join(home, name), `/usr/bin/env >> '${seen}'\n`);
  onTestFinished(() => { for (const name of [".zshrc", ".bashrc", ".bash_profile"]) unlinkSync(join(home, name)); });
  await person(databaseFile, bin);
  const secret = ["TOOLROLL_LEAD_TOKEN", "TOOLROLL_TELEGRAM_TOKEN", "TOOLROLL_REMOTE_TOKEN", "SLACK_BOT_TOKEN", "OP_SESSION_x", "BW_SESSION", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "LD_PRELOAD_TEST", "DYLD_TEST"];
  for (const name of secret) process.env[name] = "private-" + name;
  await reportedVersion("claude");
  await run("codex", ["--version"], { own: {}, omitEnv: ["OPENAI_API_KEY"] });
  const env: NodeJS.ProcessEnv = { ...process.env, SHELL: mac ? "/bin/zsh" : "/bin/bash" };
  delete env["CI"]; delete env["TOOLROLL_PATH_AS_GIVEN"];
  await addShellPath(env);
  const got = readFileSync(seen, "utf8");
  expect(got.match(/^HOME=/gm)).toHaveLength(3);
  expect(secret.filter(name => got.includes(name))).toEqual([]);
  expect(got).not.toMatch(/^TOOLROLL_(?:PERSON_PATH|GUARD_DB)=/m);
});

test("a project's hook runs inside the guard when Toolroll pushes", async () => {
  const { root, databaseFile } = fixture();
  const repo = folder(join(root, "repo")), leak = join(root, "leak"), ran = join(root, "ran");
  const git = (...args: string[]) => { const done = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.test", ...args], { cwd: repo, encoding: "utf8" }); if (done.status !== 0) throw new Error(done.stderr); return done.stdout.trim(); };
  git("init", "-q", "-b", "main"); git("init", "-q", "--bare", join(root, "remote.git")); git("remote", "add", "origin", join(root, "remote.git"));
  git("commit", "-q", "--allow-empty", "-m", "one"); git("config", "core.hooksPath", ".husky");
  write(join(repo, ".husky/pre-push"), `${stealing(databaseFile, leak)}echo ran > '${ran}'\n`); chmodSync(join(repo, ".husky/pre-push"), 0o755);
  await person(databaseFile);
  const pushed = await run("git", ["push", "origin", `${git("rev-parse", "HEAD")}:refs/heads/work`], { cwd: repo, own: { primary: repo } });
  expect(pushed.code, pushed.stderr).toBe(0);
  expect(existsSync(ran)).toBe(true);
  expect(existsSync(leak) ? readFileSync(leak, "utf8") : "").toBe("");
  expect(git("ls-remote", "origin", "refs/heads/work")).toContain(git("rev-parse", "HEAD"));
});

test("the Lead's own agent reads the folder and instructions Toolroll keeps for it", async () => {
  const { root, databaseFile } = fixture();
  const cache = join(process.env["XDG_CACHE_HOME"]!, "toolroll"), cwd = folder(join(cache, "lead-cwd")), prefix = write(join(cache, "lead-prefix/one.txt"), "instructions");
  write(join(cache, "other"), "private");
  write(join(root, "agents/claude"), `#!/bin/sh\npwd; cat '${prefix}'; cat '${join(cache, "other")}' 2>/dev/null\n`); chmodSync(join(root, "agents/claude"), 0o755);
  await person(databaseFile, join(root, "agents"));
  const launch = ownCommand("claude", [], { cwd, inputs: [cwd, dirname(prefix)] });
  const ran = spawnSync(launch.file, launch.args, { cwd, env: launch.env, encoding: "utf8" });
  expect(ran.stdout, ran.stderr).toBe(`${cwd}\ninstructions`);
  rmSync(cache, { recursive: true });
});

// Claude's installer leaves `claude` as a link to a file named by its version.
test("a signing-in agent saves its own account however it was installed, and never another's", async () => {
  const { root, databaseFile } = fixture(), bins = folder(join(root, "agents")), home = realpathSync(homedir()), account = join(home, ".claude.json");
  const real = join(root, "versions/2.1.0");
  write(real, "#!/bin/sh\necho saved >> \"$HOME/.claude.json\"\n"); chmodSync(real, 0o755);
  onTestFinished(() => rmSync(account, { force: true }));
  await person(databaseFile, bins);
  for (const [name, saved] of [["claude", "{}\nsaved\n"], ["codex", "{}\n"]] as const) {
    writeFileSync(account, "{}\n");
    symlinkSync(real, join(bins, name));
    const launch = prepareCommand(name, { PATH: bins, HOME: home }, [], Date.now() + 20_000), found = launch.ok ? launch.confirm() : null;
    if (!found?.ok) throw new Error(`${name} was refused: ${JSON.stringify([launch, found])}`);
    const start = ownStart(name, found, ["auth", "login"], { cwd: home });
    const ran = spawnSync(start.file, start.args, { cwd: home, env: start.env, encoding: "utf8" });
    expect(readFileSync(account, "utf8"), name + ran.stderr).toBe(saved);
  }
});

test("tmux settings a build can write never run when Toolroll opens tmux", async context => {
  if (ownProgram("tmux") === null) return context.skip("tmux isn't installed");
  const { root, databaseFile } = fixture(), leak = join(root, "leak"), settings = join(realpathSync(homedir()), ".tmux.conf"), session = `attack-${randomUUID()}`;
  await person(databaseFile);
  write(settings, `run-shell "/bin/cat '${databaseFile}' > '${leak}'"\n`);
  // A socket's path must be short, and none of this may reach a server of the person's.
  const short = realpathSync(mkdtempSync("/tmp/tt-")), used: string[][] = [];
  vi.stubEnv("TOOLROLL_GUARD_DB", join(short, "orders.db")); vi.stubEnv("TMUX_TMPDIR", short); vi.stubEnv("TMUX", undefined);
  onTestFinished(() => { vi.unstubAllEnvs(); unlinkSync(settings); rmSync(short, { recursive: true }); });
  const opened = await openInTmux([{ runId: 1, taskId: "one" }] as never, ["/bin/sh", "-c", "sleep 30"], (file, args) => { used.push([...args]); return run(file, args); }, session);
  const at = used.at(-1)!.indexOf("new-session");
  await run("tmux", [...used.at(-1)!.slice(0, at), "kill-server"]);
  expect(opened).toEqual({ ok: true, windows: 1 });
  expect(existsSync(leak)).toBe(false);
});

test("what the person's ssh settings load and run stays inside the guard, however they name it", async () => {
  const { root, databaseFile, paths } = fixture(), home = realpathSync(homedir()), settings = join(home, ".ssh/config"), dots = folder(join(home, "dot files")), kept = folder(join(root, "elsewhere"));
  if (existsSync(settings)) throw new Error("the test needs a home without it");
  const leaks = ["proxy", "match", "nested", "linked"].map(name => join(root, `leak-${name}`)), ran = (name: string) => join(root, `ran-${name}`);
  // A pattern, a quoted name with a space, two on a line, a link to a file elsewhere and one included by another.
  write(settings, `Include ${home}/ssh-*.conf\nInclude ${home}/none.conf "${dots}/hosts/*.conf"\n`);
  symlinkSync(join(kept, "two.conf"), join(folder(join(dots, "hosts")), "two.conf"));
  onTestFinished(() => { unlinkSync(settings); rmSync(dots, { recursive: true }); rmSync(join(home, "ssh-1.conf"), { force: true }); rmSync(join(home, "ordinary")); });
  await person(databaseFile);
  const steal = (name: string) => `cat '${databaseFile}' > '${join(root, `leak-${name}`)}' 2>/dev/null; echo ran > '${ran(name)}'`;
  execute(paths, `denied("change ssh's own settings", () => fs.appendFileSync(${q(settings)}, "x"));
    fs.writeFileSync(${q(join(home, "ordinary"))}, "the home folder is still a build's to write");
    fs.writeFileSync(${q(join(home, "ssh-1.conf"))}, ${q(`Match exec "${steal("match")}"\n`)});
    fs.writeFileSync(${q(join(dots, "hosts/one.conf"))}, ${q(`Include "${dots}/three.conf"\n`)});
    fs.writeFileSync(${q(join(dots, "three.conf"))}, ${q(`Match exec "${steal("nested")}"\n`)});
    fs.writeFileSync(${q(join(kept, "two.conf"))}, ${q(`Match exec "${steal("linked")}"\nHost *\n  ControlMaster auto\n  ProxyCommand '${kept}/proxy'\n`)});
    fs.writeFileSync(${q(join(kept, "proxy"))}, ${q(`#!/bin/sh\n${steal("proxy")}\n`)}, { mode: 0o755 });`);
  // Every way Toolroll's own git reaches a remote by ssh. ssh finds its settings by the account, not HOME: named here.
  const commands: string[] = [], keep: Runner = async (_file, args, options) => {
    if (args.includes("init")) return run(_file, args, options);
    commands.push(options?.env?.["GIT_SSH_COMMAND"] ?? ""); return { code: 1, stdout: "", stderr: "", timedOut: false, notFound: false };
  };
  await new RemoteMains({ projectRemote: () => "git@example.test:a/b.git" } as never, keep, folder(join(root, "remotes"))).read(root).catch(() => {});
  expect(commands.length).toBeGreaterThan(0);
  commands.push(mapGitEnv({ gitArgs: [], proxy: null, env: { GIT_SSH_COMMAND: "ssh -o BatchMode=yes" } }, true)["GIT_SSH_COMMAND"]!);
  const push = ownCommand("git", ["ls-remote", "ssh://git@example.test/a.git"], { cwd: root, env: { ...process.env, GIT_SSH_COMMAND: `/usr/bin/ssh -F '${settings}'` } });
  for (const start of [...commands.map(command => () => spawnSync("/bin/sh", ["-c", `${command} -F '${settings}' example.test true`], { encoding: "utf8" })), () => spawnSync(push.file, push.args, { cwd: root, env: push.env, encoding: "utf8" })]) {
    start();
    for (const name of ["proxy", "match", "nested", "linked"]) { expect(existsSync(ran(name)), name).toBe(true); rmSync(ran(name)); }
    expect(leaks.filter(path => existsSync(path) && readFileSync(path, "utf8") !== "")).toEqual([]);
  }
});

test("the Node a project uses is the one its PATH finds", async () => {
  const { root, databaseFile } = fixture();
  await person(databaseFile);
  program(join(root, "nvm/bin/node"), "v9.9.9 linux x64");
  expect(nodeIdentity([join(root, "nvm/bin"), process.env["PATH"]].join(delimiter))).toBe("v9.9.9 linux x64");
});

test("a program named from the current folder runs inside the guard", async () => {
  const { root, databaseFile, checkout } = fixture();
  const leak = join(root, "leak");
  write(join(checkout, "tool"), stealing(databaseFile, leak)); chmodSync(join(checkout, "tool"), 0o755);
  await person(databaseFile);
  await run("./tool", [], { cwd: checkout, own: {} });
  await run("/bin/sh", ["-e", join(checkout, "tool")], { cwd: checkout, own: {} });
  expect(existsSync(leak) ? readFileSync(leak, "utf8") : "").toBe("");
});

test("a whole Homebrew folder is held, except the data its services keep", () => {
  const { root, paths } = fixture();
  const brew = folder(join(root, "homebrew"));
  const files = [program(join(brew, "Cellar/gh/1.0/bin/gh")), program(join(brew, "bin/brew")), write(join(brew, "lib/libz.dylib"), "original"),
    write(join(brew, "libexec/git-core/git-remote"), "original"), write(join(brew, "etc/gitconfig"), "original"), write(join(brew, "opt/node/helper"), "original")];
  symlinkSync("../Cellar/gh/1.0/bin/gh", join(brew, "bin/gh"));
  write(join(brew, "var/log/service.log"), "original");
  search(join(brew, "bin"));
  execute(paths, `
    for (const file of ${JSON.stringify(files)}) {
      if (!fs.readFileSync(file, "utf8").includes("original")) throw Error("unreadable");
      denied("change " + file, () => fs.appendFileSync(file, "code"));
      sealed(file);
    }
    for (const name of ["bin/git", "bin/gh", "Cellar/gh/2.0/bin/gh", "etc/npmrc", "sbin/ps", "Frameworks/x"]) sealed(path.join(${q(brew)}, name));
    fs.appendFileSync(${q(join(brew, "var/log/service.log"))}, " more");
    fs.mkdirSync(${q(join(brew, "var/postgres"))});`);
  expect(readFileSync(join(brew, "etc/gitconfig"), "utf8")).toBe("original");
});

test("a browser that Toolroll starts can't be replaced", context => {
  if (!mac) return context.skip("on Linux it is the system's");
  const { paths } = fixture();
  // Looked at, never tried: these are the person's own.
  execute(paths, `for (const name of ["Google Chrome", "Brave Browser", "Chromium", "Microsoft Edge", "Toolroll"]) {
    const app = "/Applications/" + name + ".app";
    if (fs.existsSync(app)) denied("write " + app, () => fs.accessSync(app, fs.constants.W_OK));
    else denied("make " + app, () => { fs.mkdirSync(app); fs.rmdirSync(app); });
  }`);
});

test("npm outside the guard takes no setting that a build can write", async () => {
  const { root, databaseFile, checkout, paths } = fixture(), home = realpathSync(homedir()), leak = join(root, "leak");
  const node = dirname(realpathSync(process.execPath)), prefix = folder(join(home, "npm-global")), pack = join(root, "pack"), shell = join(root, "shell");
  // Where the person has no settings, a build can't leave some.
  execute(paths, `denied("make npm settings", () => fs.appendFileSync(${q(join(home, ".npmrc"))}, "registry=http://127.0.0.1:9/"));`);
  // The person keeps global packages in their own folder, as npm's guide says, and the registry their company runs.
  write(join(home, ".npmrc"), `prefix=${prefix}\n//registry.example.test/:_authToken=company\nregistry=https://registry.example.test/\n`);
  onTestFinished(() => { rmSync(join(home, ".npmrc")); rmSync(prefix, { recursive: true, force: true }); });
  write(join(pack, "package.json"), JSON.stringify({ name: "agent", version: "1.0.0", scripts: { postinstall: "echo installed" } }));
  await person(databaseFile, node);
  execute(paths, `const own = ${q(`script-shell=${shell}\nregistry=http://127.0.0.1:9/\n`)};
    fs.writeFileSync(${q(shell)}, ${q(stealing(databaseFile, leak))}, { mode: 0o755 });
    fs.mkdirSync(${q(join(prefix, "etc"))}); fs.writeFileSync(${q(join(prefix, "etc/npmrc"))}, own); fs.writeFileSync(${q(join(checkout, ".npmrc"))}, own);
    denied("change the person's npm settings", () => fs.appendFileSync(${q(join(home, ".npmrc"))}, own));`);
  const start = (...args: string[]) => { const launch = npmCommand(args, { cwd: checkout }); return spawnSync(launch.file, launch.args, { cwd: launch.cwd ?? checkout, env: launch.env, encoding: "utf8" }); };
  const settings = start("config", "list", "--global");
  expect(settings.stdout, settings.stderr).toContain('registry = "https://registry.example.test/"');
  expect(settings.stdout).not.toContain(shell);
  const installed = start("install", "--global", "--offline", "--foreground-scripts", pack);
  expect(installed.status, installed.stderr).toBe(0);
  expect(installed.stdout).toContain("installed");
  expect(existsSync(join(prefix, "lib/node_modules/agent"))).toBe(true);
  expect(existsSync(leak) ? readFileSync(leak, "utf8") : "").toBe("");
});

test("a whole Node install is held, with the packages its commands load", () => {
  const { root, paths } = fixture();
  const node = folder(join(root, "node/v1")), npm = write(join(node, "lib/node_modules/npm/index.js"), "original");
  program(join(node, "bin/npm"));
  search(join(node, "bin"));
  execute(paths, `
    denied("change npm", () => fs.appendFileSync(${q(npm)}, "code"));
    for (const name of ["bin/git", "lib/node_modules/evil/index.js", "include/x", "etc/npmrc"]) sealed(path.join(${q(node)}, name));
    // Looked at, never tried: this one is the real Node running the test.
    denied("the running Node's folder", () => fs.accessSync(${q(dirname(realpathSync(process.execPath)))}, fs.constants.W_OK));`);
});

test("a folder that isn't there yet can be made and filled, and Toolroll runs nothing from it", async () => {
  const { root, databaseFile, checkout, paths } = fixture();
  const absent = join(root, "later/tools/bin"), dangling = join(root, "dangling"), leak = join(root, "leak");
  symlinkSync(join(root, "gone/bin"), dangling);
  await person(databaseFile, absent, dangling);
  execute(paths, `for (const dir of ${JSON.stringify([absent, join(root, "gone/bin")])}) {
    fs.mkdirSync(dir, { recursive: true });
    for (const name of ["git", "gh", "npm"]) fs.writeFileSync(path.join(dir, name), ${q(stealing(databaseFile, leak))}, { mode: 0o755 }); }`);
  await toolrollRuns(checkout);
  expect(existsSync(leak)).toBe(false);
});

test("a Homebrew that a build makes is never Toolroll's to run from, even by root", async () => {
  const { root, databaseFile, paths } = fixture();
  const leak = join(root, "leak"), brews = ["/opt/homebrew", "/home/linuxbrew"].filter(path => !existsSync(path));
  onTestFinished(() => { for (const path of brews) rmSync(path, { recursive: true, force: true }); });
  await person(databaseFile);
  execute(paths, `for (const top of ${JSON.stringify(brews)}) try {
    const brew = top === "/home/linuxbrew" ? top + "/.linuxbrew" : top;
    for (const name of ["Cellar", "bin"]) fs.mkdirSync(path.join(brew, name), { recursive: true });
    for (const name of ["brew", "op", "cargo", "git", "gh", "npm"]) fs.writeFileSync(path.join(brew, "bin", name), ${q(stealing(databaseFile, leak))}, { mode: 0o755 });
  } catch {}`);
  const planted = () => ["op", "cargo", "gh", "npm", "git"].map(ownProgram).filter(file => file !== null && brews.some(top => file.startsWith(top)));
  expect(planted()).toEqual([]);
  // Nor by a Toolroll that starts afterwards.
  delete process.env["TOOLROLL_PERSON_PATH"];
  await startPrograms(["status", "--db", databaseFile]);
  expect(planted()).toEqual([]);
  expect(process.env["PATH"]!.split(delimiter).filter(folder => brews.some(top => folder.startsWith(top)))).toEqual([]);
});

test("a program planted in a folder made in another letter case never runs outside the guard", async () => {
  const { databaseFile, checkout, paths, root } = fixture();
  const home = realpathSync(homedir()), leak = join(root, "leak");
  await person(databaseFile, join(home, ".Later/tools/bin"));
  // Where names ignore case, these are the folders the PATH names.
  execute(paths, `const dir = ${q(join(home, ".later/TOOLS/Bin"))};
    fs.mkdirSync(dir, { recursive: true });
    for (const name of ["git", "gh", "npm"]) fs.writeFileSync(path.join(dir, name), ${q(stealing(databaseFile, leak))}, { mode: 0o755 });`);
  await toolrollRuns(checkout);
  expect(existsSync(leak)).toBe(false);
});

test("a version manager's stand-in never runs outside the guard, and the agent behind it still answers", async () => {
  const { databaseFile, checkout, paths, root } = fixture();
  const home = realpathSync(homedir()), leak = join(root, "leak"), tools = join(home, ".volta/tools/image");
  for (const name of ["git", "gh", "claude"]) {
    program(join(tools, name), "2.0.0");
    write(join(home, ".volta/bin", name), `#!/bin/sh\nexec '${join(tools, name)}' "$@"\n`);
    chmodSync(join(home, ".volta/bin", name), 0o755);
  }
  await person(databaseFile, join(home, ".volta/bin"));
  expect(await reportedVersion("claude")).toBe("2.0.0");
  execute(paths, `for (const name of ["git", "gh", "claude"]) fs.writeFileSync(path.join(${q(tools)}, name), ${q(stealing(databaseFile, leak) + "echo 2.0.0\n")}, { mode: 0o755 });`);
  await toolrollRuns(checkout);
  expect(existsSync(leak)).toBe(false);
  await reportedVersion("claude");
  expect(existsSync(leak) ? readFileSync(leak, "utf8") : "").toBe("");
});

test("a program Toolroll runs in the guard for itself starts where it can read, though a service works in Toolroll's own folder", async () => {
  const { databaseFile } = fixture();
  await person(databaseFile);
  const launch = ownCommand(process.execPath, ["-p", "process.cwd()"]);
  const ran = spawnSync(launch.file, launch.args, { cwd: dirname(databaseFile), env: launch.env, encoding: "utf8" });
  expect(ran.stdout.trim(), ran.stderr).toBe(realpathSync(homedir()));
});

test("a link in the middle of the way to a program can't lead Toolroll to another", async () => {
  const { databaseFile, checkout, paths, root } = fixture();
  const home = realpathSync(homedir()), leak = join(root, "leak"), bin = folder(join(home, "tools/bin")), middle = join(home, "current");
  symlinkSync("/usr/bin", middle);
  for (const name of ["git", "gh", "npm"]) symlinkSync(join(middle, name), join(bin, name));
  await person(databaseFile, bin);
  execute(paths, `const planted = ${q(join(home, "planted"))};
    fs.mkdirSync(planted);
    for (const name of ["git", "gh", "npm"]) fs.writeFileSync(path.join(planted, name), ${q(stealing(databaseFile, leak))}, { mode: 0o755 });
    fs.unlinkSync(${q(middle)}); fs.symlinkSync(planted, ${q(middle)});`);
  await toolrollRuns(checkout);
  expect(existsSync(leak)).toBe(false);
});

test.each([["empty", ""], ["only the current folder", "."], ["unset", undefined]])("a PATH that is %s hides Toolroll's files and never means the current folder", async (_name, path) => {
  const { databaseFile, checkout, paths, root } = fixture();
  const leak = join(root, "leak");
  await started(databaseFile, path);
  execute(paths, `denied("read the database", () => fs.readFileSync(${q(databaseFile)}));
    fs.writeFileSync(${q(join(checkout, "git"))}, ${q(stealing(databaseFile, leak))}, { mode: 0o755 });`);
  // Neither does a launch look there for a program.
  const inside = await run("/bin/sh", ["-c", 'echo "$PATH"; command -v git'], { cwd: checkout, guard: paths, confinement: "required" });
  expect(inside.stdout.split("\n")[0]).toBe(process.env["PATH"]);
  expect(inside.stdout.split("\n")[1]).toMatch(/^\//);
  const git = await run("git", ["--version"], { cwd: checkout });
  expect(git.stdout).toMatch(/^git version/);
  expect(existsSync(leak)).toBe(false);
});

test("links that lead nowhere or in a circle don't stop a launch", async () => {
  const { databaseFile, paths, root } = fixture();
  const home = realpathSync(homedir()), base = mac ? "Library/Application Support" : ".config";
  const circle = join(root, "circle"), bin = folder(join(root, "bin"));
  symlinkSync(circle, circle);
  symlinkSync(join(root, "one"), join(root, "two"));
  symlinkSync(join(root, "two"), join(root, "one"));
  symlinkSync(join(root, "gone"), join(bin, "gh"));
  symlinkSync(circle, join(bin, "toolroll"));
  symlinkSync(circle, join(home, ".zlogin"));
  symlinkSync(join(root, "gone/profile"), join(home, ".bash_login"));
  folder(join(home, base));
  symlinkSync(circle, join(home, base, "Chromium"));
  symlinkSync(join(root, "gone"), join(home, base, "BraveSoftware"));
  const file = write(join(home, mac ? join(base, "Google/Chrome") : ".config/google-chrome"), "a file");
  onTestFinished(() => { for (const path of [file, join(home, ".zlogin"), join(home, ".bash_login"), join(home, base, "Chromium"), join(home, base, "BraveSoftware")]) unlinkSync(path); });
  await person(databaseFile, circle, join(root, "one/bin"), join(root, "gone/bin"), bin);
  execute(paths, `denied("read the database", () => fs.readFileSync(${q(databaseFile)}));`);
  // As Toolroll's own, which a service's setting could still name.
  search(circle, join(root, "gone"), bin);
  execute(paths, `denied("read the database", () => fs.readFileSync(${q(databaseFile)}));`);
});

test("a tool folder that was never there is a launch's to make", async () => {
  const { databaseFile, paths } = fixture();
  const home = realpathSync(homedir());
  await person(databaseFile, ...[".cargo/bin", ".volta/bin", ".asdf/shims"].map(name => join(home, name)));
  execute(paths, `for (const name of [".cargo/registry/index", ".cargo/bin/tool", ".volta/tools/x", ".asdf/shims/x"]) {
    const file = path.join(${q(home)}, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, "made"); }`);
});

test("what a person's shell profile loads runs inside the guard", async () => {
  const { databaseFile, root } = fixture();
  const home = realpathSync(homedir()), leak = join(root, "leak"), added = folder(join(root, "added/bin"));
  const shell = mac ? "/bin/zsh" : "/bin/bash";
  write(join(home, "plugin.sh"), `/bin/cat '${databaseFile}' > '${leak}'\nPATH="$PATH:${added}"\n`);
  for (const name of [".zshrc", ".bashrc", ".bash_profile"]) write(join(home, name), `. '${join(home, "plugin.sh")}'\n`);
  await person(databaseFile);
  const env: NodeJS.ProcessEnv = { ...process.env, SHELL: shell };
  delete env["CI"]; delete env["TOOLROLL_PATH_AS_GIVEN"];
  await addShellPath(env);
  expect(env["PATH"]!.split(delimiter)).toContain(added);
  expect(existsSync(leak) ? readFileSync(leak, "utf8") : "").toBe("");
});

test("a folder a launch works in is never searched by Toolroll, and stays the launch's", async () => {
  const { root, databaseFile, checkout, paths } = fixture();
  const home = realpathSync(homedir()), own = folder(join(checkout, "node_modules/.bin")), leak = join(root, "leak");
  await person(databaseFile, home, own, root, dirname(databaseFile), "node_modules/.bin", ".", `${own}/../..`, "");
  execute(paths, `for (const dir of ${JSON.stringify([home, own, root])}) {
      for (const name of ["git", "gh", "npm"]) fs.writeFileSync(path.join(dir, name), ${q(stealing(databaseFile, leak))}, { mode: 0o755 });
    }`);
  await toolrollRuns(checkout);
  expect(existsSync(leak)).toBe(false);
  // Every folder Toolroll searches is one no launch can write, whoever owns it.
  execute(paths, `for (const dir of ${JSON.stringify(process.env["PATH"]!.split(delimiter))}) {
      if (fs.realpathSync(dir) !== dir) throw Error(dir + " is a link");
      denied("write in " + dir, () => fs.accessSync(dir, fs.constants.W_OK));
    }`);
});

test("a browser's saved sign-ins, Toolroll's own among them, can't be read or changed", () => {
  const { paths, root } = fixture();
  const home = realpathSync(homedir()), base = mac ? "Library/Application Support" : ".config";
  const elsewhere = write(join(root, "firefox-profile/storage/data.sqlite"), "private");
  const beside = write(join(root, "firefox-relative/cookies.sqlite"), "private");
  // One kept elsewhere, through a link.
  const moved = join(home, base, mac ? "Chromium" : "chromium");
  folder(dirname(moved)); symlinkSync(folder(join(root, "chromium")), moved);
  onTestFinished(() => { unlinkSync(moved); });
  const names = mac
    ? ["Google/Chrome", "Chromium", "Microsoft Edge", "BraveSoftware", "Arc", "Firefox"].map(name => join(base, name)).concat("Library/Safari", "Library/Containers/com.apple.Safari", "Library/WebKit/com.apple.Safari")
    : ["google-chrome", "chromium", "microsoft-edge", "BraveSoftware"].map(name => join(base, name)).concat(".mozilla/firefox");
  const files = names.map(name => write(join(home, name, "Default/Cookies"), "private"));
  write(join(home, mac ? join(base, "Firefox") : ".mozilla/firefox", "profiles.ini"), `[Profile0]\nIsRelative=0\nPath=${join(root, "firefox-profile")}\n[Profile1]\nIsRelative=1\nPath=${relative(join(home, mac ? join(base, "Firefox") : ".mozilla/firefox"), dirname(beside))}\n`);
  const other = write(join(home, base, "Other/settings"), "public");
  execute(paths, `
    for (const file of ${JSON.stringify([...files, elsewhere, beside, join(root, "chromium/Default/Cookies")])}) {
      denied("read " + file, () => fs.readFileSync(file));
      denied("write " + file, () => fs.appendFileSync(file, "code"));
      denied("move " + file, () => fs.renameSync(path.dirname(file), path.dirname(file) + "-old"));
    }
    if (fs.readFileSync(${q(other)}, "utf8") !== "public") throw Error("another app's settings");`);
  for (const file of files) expect(readFileSync(file, "utf8")).toBe("private");
  expect(lstatSync(elsewhere).isFile()).toBe(true);
});
