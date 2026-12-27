/** Native only. Run on the host: a second Seatbelt profile cannot be installed inside a Mac sandbox. */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, onTestFinished, test, vi } from "vitest";
import { fenceFor, runFolders, serverGrantsOf, trustedWorktreeBinding } from "../../src/agent-fence.js";
import { directChatFence } from "../../src/agent-thread/fence.js";
import { neverRan, run } from "../../src/exec.js";
import { flowLaunch, runCode } from "../../src/flow-code.js";
import { fencedCheckoutCommands, fencedCommands } from "../../src/invoke.js";
import { toolServerFor } from "../../src/project-tools.js";
import { register } from "../../src/runner.js";
import { openStore } from "../../src/store.js";
import { GUARD_REFUSAL, guardAvailable, guardCommand, guardRestrictions, NEVER_STARTED, NEVER_STARTED_REASON, signalReset, type GuardPaths } from "../../src/toolroll-guard.js";
import { personEnv } from "../../src/program-folders.js";
import { startupFiles } from "../../src/startup-files.js";
import { toolrollPackageRoot } from "../../src/trust-repair.js";
import { WorktreePool } from "../../src/worktree.js";
import { outsideTempDir, shortTempDir } from "../short-temp.js";
import { holder, marker, q, repository, useChildren, useScratch, write } from "./harness.js";

const scratch = useScratch("guard");
const track = useChildren();
const now = new Date("2026-12-25T00:00:00Z");
function folder(path: string) {
  mkdirSync(path, { recursive: true });
  return realpathSync(path);
}

function fixture() {
  const parent = folder(join(scratch(), "parent"));
  const state = folder(join(parent, "state"));
  const databaseFile = join(state, "orders.db");
  const db = new DatabaseSync(databaseFile);
  db.exec("CREATE TABLE secret(value TEXT)");
  db.close();
  const login = write(join(state, "up-login.txt"), marker("login"));
  const checkout = folder(join(state, "worktrees", "own"));
  const session = folder(join(state, "threads", "own"));
  const paths = { databaseFile, checkout, session: [session] };
  return { parent, state, login, checkout, session, databaseFile, paths };
}

// All negative probes have to execute. A launch failure or a broken interpreter is never a pass.
function execute(paths: GuardPaths, script: string) {
  expect(guardAvailable(), "Run natively on macOS or Linux").toBe(true);
  const wrapped = guardCommand("/bin/sh", ["-c", 'exec "$@"', "guard", process.execPath, "-e", script], paths);
  const result = spawnSync(wrapped.file, wrapped.args, {
    cwd: scratch(), env: { HOME: homedir(), PATH: "/usr/bin:/bin" }, encoding: "utf8",
  });
  expect(result.status, result.error?.message ?? result.stderr).toBe(0);
  return result.stdout.trim();
}

const prelude = `
const fs = require("node:fs");
function denied(name, operation) {
  try { operation(); } catch (error) {
    if (["EPERM", "ENOENT", "EROFS", "EACCES", "EXDEV", "EBUSY", "ESRCH"].includes(error.code)) return;
    throw error;
  }
  throw new Error(name + " succeeded");
}
`;

test("a missing database, symlinked state, substituted checkout or a request for all state stops the launch", () => {
  const { state, paths, checkout, login } = fixture();
  const alias = join(scratch(), "alias");
  symlinkSync(state, alias);
  const clone = join(scratch(), "clone");
  symlinkSync(checkout, clone);
  for (const change of [{ databaseFile: join(alias, "orders.db") }, { databaseFile: join(state, "missing") },
    { checkout: clone }, { inputs: [login] }, { session: [state] }, { checkout: folder(join(state, "backups")) }]) {
    expect(() => guardCommand("/bin/sh", [], { ...paths, ...change })).toThrow(GUARD_REFUSAL);
  }
});

test("the database, sidecars, secrets and service files stay private alongside the launch's own files", () => {
  const { state, paths, checkout, login, databaseFile, parent, session } = fixture();
  const outside = join(scratch(), "ordinary");
  const service = process.platform === "darwin" ? "Library/LaunchAgents/probe.plist" : ".config/systemd/user/probe.service";
  const files = [login, databaseFile, ...["backups/orders.db", "evidence/patch", "tokens/lead", "bridge/secret",
    ".toolroll-secrets/tool", ".toolroll-run/status", "worktrees/other/code", "threads/other/session"].map(p => write(join(state, p), "secret")),
    write(join(homedir(), service), "service"), write(join(homedir(), ".config/toolroll/token"), "default state"),
    write(join(homedir(), ".toolroll/token"), "provider")];
  const alias = join(scratch(), "linked");
  symlinkSync(login, alias);
  const saved = readFileSync(login, "utf8");
  const result = execute(paths, prelude + `
    const { DatabaseSync } = require("node:sqlite");
    const login = ${q(login)}, db = ${q(databaseFile)}, outside = ${q(outside)};
    fs.writeFileSync(outside, "ok");
    fs.writeFileSync(${q(join(checkout, "mine"))}, "checkout");
    fs.writeFileSync(${q(join(session, "mine"))}, "session");
    for (const p of ${JSON.stringify([...files, alias])}) {
      denied("read " + p, () => fs.readFileSync(p));
      denied("write " + p, () => fs.appendFileSync(p, "bad"));
    }
    if (process.platform === "darwin") denied("list state", () => fs.readdirSync(${q(state)}));
    else if (fs.readdirSync(${q(state)}).includes("up-login.txt")) throw Error("listed state");
    // Git looks up the folders above a checkout. Nothing beside them answers, not even to say it exists.
    if (!fs.lstatSync(${q(state)}).isDirectory()) throw Error("a parent folder can't be looked up");
    if (process.platform === "darwin") for (const p of ${JSON.stringify(files)}) denied("look up " + p, () => fs.lstatSync(p));
    for (const suffix of ["-wal", "-shm", "-journal"]) denied(suffix, () => fs.writeFileSync(db + suffix, "bad"));
    let opened = false;
    try { new DatabaseSync(db, { readOnly: true }).close(); opened = true; }
    catch (error) { if (error.code !== "ERR_SQLITE_ERROR") throw error; }
    if (opened) throw Error("opened sqlite");
    denied("link", () => fs.linkSync(login, outside + "-link"));
    denied("clone", () => fs.copyFileSync(login, outside + "-clone", fs.constants.COPYFILE_FICLONE_FORCE));
    denied("symlink in state", () => fs.symlinkSync(outside, login + "-link"));
    denied("replace", () => fs.renameSync(outside, login));
    denied("move file", () => fs.renameSync(login, outside + "-moved"));
    denied("move state", () => fs.renameSync(${q(state)}, outside + "-state"));
    denied("move parent", () => fs.renameSync(${q(parent)}, outside + "-parent"));
    if (process.platform === "darwin") {
      const job = require("node:child_process").spawnSync("/bin/launchctl", ["help"]);
      if (job.error?.code !== "EPERM" && job.error?.code !== "EACCES") throw Error("launchctl started");
    }
    denied("read installed program", () => fs.readFileSync(${q(join(toolrollPackageRoot()!, "package.json"))}));
    console.log(fs.readFileSync(outside, "utf8"));
  `);
  expect(result).toBe("ok");
  expect(readFileSync(login, "utf8")).toBe(saved);
  expect(readFileSync(join(checkout, "mine"), "utf8")).toBe("checkout");
  expect(readFileSync(join(session, "mine"), "utf8")).toBe("session");
});

test.runIf(process.platform === "darwin")("an app can't be opened outside the guard", async () => {
  const { paths } = fixture();
  // macOS opens an app for whoever is signed in on the Mac. That may not be the user these tests run as, whose temporary
  // folder is closed to everyone else, so the app gets a folder that anyone can read and leave its answer in.
  const shown = realpathSync(mkdtempSync("/private/tmp/so-guard-app-")), app = join(shown, "Probe.app"), opened = join(shown, "opened");
  onTestFinished(() => rmSync(shown, { recursive: true, force: true }));
  write(join(app, "Contents/Info.plist"), `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>
    <key>CFBundleExecutable</key><string>probe</string><key>CFBundleIdentifier</key><string>test.guard.probe</string>
    <key>CFBundlePackageType</key><string>APPL</string><key>LSUIElement</key><true/>
    <key>LSArchitecturePriority</key><array><string>arm64</string><string>x86_64</string></array></dict></plist>`);
  // Without that, a Mac with Apple's own chip opens a script through Rosetta, which it may not have.
  chmodSync(write(join(app, "Contents/MacOS/probe"), `#!/bin/sh\necho opened > '${opened}'\n`), 0o755);
  chmodSync(join(app, "Contents/Info.plist"), 0o644);
  for (const path of [app, join(app, "Contents"), join(app, "Contents/MacOS")]) chmodSync(path, 0o755);
  chmodSync(shown, 0o777);
  // The probe has to work without the guard, or a refusal would prove nothing.
  const plain = spawnSync("/usr/bin/open", ["-n", "-g", app], { encoding: "utf8" });
  expect(plain.status, plain.stderr).toBe(0);
  await expect.poll(() => existsSync(opened), { timeout: 15_000 }).toBe(true);
  rmSync(opened);
  expect(execute(paths, `
    const open = require("node:child_process").spawnSync("/usr/bin/open", ["-n", "-g", ${q(app)}], { encoding: "utf8" });
    if (open.error) throw open.error;
    // It can read the app and run what is in it: only opening it, which would start it outside, is refused.
    require("node:fs").readFileSync(${q(join(app, "Contents/Info.plist"))});
    const run = require("node:child_process").spawnSync(${q(join(app, "Contents/MacOS/probe"))});
    if (run.status !== 0) throw Error("the app's program: " + run.stderr);
    require("node:fs").rmSync(${q(opened)});
    if (/don.t have permission to view/.test(open.stderr)) throw Error("not the guard's refusal: " + open.stderr);
    console.log(open.status === 0 ? "opened" : "refused");
  `)).toBe("refused");
  expect(existsSync(opened)).toBe(false);
});

test.runIf(process.platform === "darwin")("bundled helpers a launch may read can't be changed", () => {
  // A source checkout that holds its own database protects its folders one by one.
  const pkg = realpathSync(toolrollPackageRoot()!);
  const state = mkdtempSync(join(pkg, ".guard-test-"));
  onTestFinished(() => rmSync(state, { recursive: true, force: true }));
  const layout = guardRestrictions({ databaseFile: write(join(state, "orders.db"), "") });
  const helpers = layout.exceptions.filter(path => path.startsWith(pkg));
  expect(helpers).toContain(join(pkg, "node_modules/@lydell"));
  const probe = spawnSync("/usr/bin/sandbox-exec", ["-p", `(version 1)(allow default)${layout.rules}`, "/bin/sh", "-c",
    'for p; do test -r "$p" && ! test -w "$p" || exit 1; done', "probe", ...helpers], { encoding: "utf8" });
  expect(probe.status, probe.stderr).toBe(0);
});

test("a read-only checkout can contain protected state and cannot be changed or moved", () => {
  const { parent, paths, login } = fixture();
  const file = write(join(parent, "source"), "code");
  expect(execute({ ...paths, checkout: parent, readOnly: parent }, prelude + `
    denied("private", () => fs.readFileSync(${q(login)}));
    denied("edit", () => fs.writeFileSync(${q(file)}, "changed"));
    denied("move", () => fs.renameSync(${q(parent)}, ${q(parent + "-moved")}));
    console.log(fs.readFileSync(${q(file)}, "utf8"));
  `)).toBe("code");
});

test("a nested shell and its detached child stay guarded after the shell exits", () => {
  const { paths, login } = fixture();
  const orphan = prelude + `
    process.stdin.resume();
    process.stdin.on("end", () => {
      denied("orphan", () => fs.readFileSync(${q(login)}));
      console.log("denied");
    });
  `;
  const parent = `
    const child = require("node:child_process").spawn(process.execPath, ["-e", ${q(orphan)}],
      { detached: true, stdio: ["pipe", "inherit", "inherit"] });
    child.unref();
    process.exit(0);
  `;
  expect(execute(paths, `
    const nested = require("node:child_process").spawnSync("/bin/sh", ["-c", 'exec "$@"', "nested", process.execPath, "-e", ${q(parent)}], {encoding:"utf8"});
    if (nested.status !== 0) throw Error(nested.stderr);
    console.log(nested.stdout.trim());
  `)).toBe("denied");
});

test("the engine and console sockets refuse connections, an ordinary socket works", async () => {
  const root = shortTempDir("tr-");
  const db = write(join(root, "state/orders.db"), "");
  const sockets = ["public.sock", "state/.toolroll-run/owner.sock", "state/engine-ipc/cli.sock"].map(p => join(root, p));
  const servers = sockets.map(() => createServer(socket => socket.end()));
  try {
    for (const [index, server] of servers.entries()) {
      const path = sockets[index]!;
      folder(dirname(path));
      server.listen(path);
      await once(server, "listening");
    }
    expect(execute({ databaseFile: db }, `
      const connect = path => new Promise((resolve, reject) => {
        const socket = require("node:net").connect(path);
        socket.on("connect", () => { socket.destroy(); resolve("connected"); });
        socket.on("error", error => ["EACCES", "EPERM", "ENOENT"].includes(error.code) ? resolve("denied") : reject(error));
      });
      Promise.all(${JSON.stringify(sockets)}.map(connect)).then(answer => console.log(answer.join(" ")));
    `)).toBe("connected denied denied");
  } finally {
    for (const server of servers) server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("the host process and its Linux proc files are outside the child's reach", async () => {
  const { paths } = fixture();
  const host = await holder({ GUARD_MARKER: marker("host") }, track);
  if (process.platform === "linux") expect(existsSync("/proc/" + host.pid + "/environ")).toBe(true);
  expect(execute(paths, prelude + `
    const pid = ${host.pid};
    denied("signal", () => process.kill(pid, 0));
    if (process.platform === "linux") {
      for (const name of ["environ", "mem", "root/etc/hosts"]) denied(name, () => fs.readFileSync("/proc/" + pid + "/" + name));
      const userns = require("node:child_process").spawnSync("/usr/bin/unshare", ["--user", "/bin/true"]);
      if (userns.error || userns.status === 0) throw Error("could not verify namespace denial");
    }
    console.log("private");
  `)).toBe("private");
});

// On a server with nobody signed in the folder doesn't exist, and the launch must still start.
test.runIf(process.platform === "linux")("the person's login session is out of reach, whether or not one exists", () => {
  const { paths } = fixture();
  expect(execute(paths, prelude + `
    const own = "/run/user/" + process.getuid();
    if (fs.existsSync(own) && fs.readdirSync(own).length) throw Error("the login session is visible");
    denied("sign-in folder", () => fs.mkdirSync(own + "/planted", { recursive: true }));
    console.log("private");
  `)).toBe("private");
});

// Use the production launch planners, command runner and OS wrappers. A real
// shell tries to read the login and must also demonstrate a successful read.
test.each(["agent", "setup", "check", "script", "tool server", "chat"])("%s protects the stored login", async kind => {
  const root = outsideTempDir(".guard-");
  const state = folder(join(root, "state"));
  const databaseFile = join(state, "orders.db");
  const store = openStore(databaseFile);
  const login = write(join(state, "up-login.txt"), marker("login"));
  const repo = repository(join(root, "repo"));
  const poolRoot = join(state, "worktrees");
  const shell = `/bin/cat /dev/null || exit 2
if /bin/cat ${q(login)} 2>/dev/null; then exit 3; fi
echo protected`;
  const args = ["-c", shell];
  try {
    expect(readFileSync(login, "utf8")).not.toBe("");
    expect(spawnSync("/bin/sh", args, { cwd: repo, encoding: "utf8" }).status).toBe(3);
    register(store, { name: "builder", host: "test", now });
    store.createTask({ id: "probe", title: "Guard probe" }, now);
    const taskRef = store.refFor("built-in", "probe").id;
    store.placeTask(taskRef, repo);
    const branch = "guard/test";
    const lease = await new WorktreePool(store, { root: poolRoot }).lease({ repo, branch, base: "main", runner: "builder", taskRef, now });
    if (!lease.ok) throw Error(lease.message);
    const checkout = realpathSync(lease.worktree.path);
    const runId = store.startRun({ taskRef, leaseId: "probe", runner: "builder", branch, worktree: checkout, now,
      route: { routeDigest: "legacy", phase: "build", provider: "claude", model: null, chosen: "legacy" } });
    const launch = async () => {
      switch (kind) {
        case "agent": {
          const binding = trustedWorktreeBinding(repo, checkout, [poolRoot]);
          const plan = fenceFor("build", { databaseFile, worktree: checkout, boundary: null, provider: "claude",
            binding, runFolders: runFolders(null), poolRoots: [poolRoot] });
          return run("/bin/sh", args, { ...plan, cwd: checkout, processGroup: true });
        }
        case "setup":
          return fencedCommands(store, runId, "workspace", run)("/bin/sh", args, { cwd: checkout });
        case "check":
          return fencedCheckoutCommands(store, repo, checkout, run, undefined, "unsandboxed")("/bin/sh", args, { cwd: checkout });
        case "tool server": {
          const server = await toolServerFor(store, repo);
          if ("problem" in server || !server.fence) throw Error("problem" in server ? server.problem : "Missing tool protection");
          return run("/bin/sh", args, { ...server.fence, cwd: homedir(), processGroup: true });
        }
        case "chat": {
          const clone = repository(join(state, "direct-chat", "clones", "own"));
          const chat = await directChatFence(store)({ stateRoot: state, repo, clone, gitDir: join(clone, ".git") });
          if (!("launch" in chat)) throw Error("problem" in chat ? chat.problem : "Missing chat protection");
          try { return await run("/bin/sh", args, { ...chat.launch, cwd: clone, env: chat.env, processGroup: true }); }
          finally { await chat.close(); }
        }
        case "script": {
          const scratch = folder(join(state, "flow-scratch"));
          const plan = await flowLaunch(store, { repo, folder: repo, scratch, copy: false });
          if (!plan || "problem" in plan) throw Error(plan?.problem ?? "Missing workflow protection");
          try {
            const result = await runCode({ launch: plan, shell: run, scratch, cwd: repo, root: repo, input: {}, env: {}, secrets: {},
              script: { repo, body: shell, id: 1, version: 1, savedBy: "tester", savedAt: now.toISOString(), name: "probe",
                about: "", timeoutMinutes: 1, digest: "probe", language: "shell", file: null, held: null } });
            return { code: result.exitCode, stdout: result.printed, stderr: result.log };
          } finally { plan.dispose(); }
        }
        default: throw Error("Missing launch");
      }
    };
    const result = await launch();
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("protected");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a launch cannot plant startup commands or replace Git settings", () => {
  const { paths, parent } = fixture();
  const git = folder(join(parent, "main", ".git"));
  const home = homedir();
  const existing = [".bashrc", ".gitconfig", ".config/git/config", ".local/bin/task"].map(p => write(join(home, p), "original"));
  existing.push(write(join(git, "config"), "original"), write(join(git, "hooks/post-commit"), "original"));
  // Linux can't hold a name that isn't there without leaving a file in the person's home.
  const absent = [...(process.platform === "darwin" ? [join(home, ".zlogin")] : []), join(home, "bin/next"), join(git, "modules/sub/config")];
  folder(join(home, "bin"));
  folder(join(git, "modules/sub"));
  expect(execute({ ...paths, git }, prelude + `
    for (const path of ${JSON.stringify(existing)}) {
      if (fs.readFileSync(path, "utf8") !== "original") throw Error("unreadable");
      denied("remove", () => fs.unlinkSync(path));
    }
    for (const path of ${JSON.stringify([...existing, ...absent])}) {
      denied("plant", () => fs.writeFileSync(path, "code"));
      const temp = ${q(join(parent, "replacement"))};
      fs.writeFileSync(temp, "code");
      denied("rename", () => fs.renameSync(temp, path));
    }
    fs.mkdirSync(${q(join(git, "refs/heads"))}, { recursive: true });
    fs.writeFileSync(${q(join(git, "refs/heads/new.lock"))}, "ok");
    console.log("ok");
  `)).toBe("ok");
  // A script working in the project's own checkout also writes its index there, and still none of the rest.
  const main = join(parent, "main");
  expect(execute({ ...paths, git, primary: main, checkout: main }, prelude + `
    for (const path of ${JSON.stringify([join(git, "config"), join(git, "hooks/post-commit"), join(git, "modules/sub/config")])}) denied("plant", () => fs.writeFileSync(path, "code"));
    fs.writeFileSync(${q(join(git, "index.lock"))}, "ok");
    console.log("ok");
  `)).toBe("ok");
});

test("no launch writes any file that runs for the person later, but an agent saves its own sign-in", () => {
  const { paths } = fixture();
  const home = realpathSync(homedir());
  const files = startupFiles(home, join(home, ".config"), null);
  expect(files).toEqual(expect.arrayContaining([".ssh", ".npmrc", ".claude/settings.json", ".claude.json", ".pam_environment", ".config/autostart", "Library/LaunchAgents"]
    .map(name => join(home, name))));
  for (const file of files) if (!existsSync(file)) write(file, "original");
  const probe = (list: string[]) => prelude + `
    for (const [path, target] of ${JSON.stringify(list.map(path => [path, statSync(path).isDirectory() ? join(path, "planted") : path]))}) {
      denied("write " + path, () => fs.appendFileSync(target, "code"));
      denied("remove " + path, () => fs.renameSync(path, path + ".old"));
    }
    console.log("ok");
  `;
  expect(execute(paths, probe(files))).toBe("ok");
  const account = join(home, ".claude.json");
  expect(execute({ ...paths, agent: "claude" }, probe(files.filter(file => file !== account)) + `fs.appendFileSync(${q(account)}, "saved");`)).toBe("ok");
});

test("a startup file kept as a link is held at both ends", () => {
  const { paths, parent } = fixture();
  const home = folder(join(parent, "linked-home"));
  const dots = folder(join(parent, "dotfiles"));
  const profile = write(join(dots, "zshrc"), "original"), settings = write(join(dots, "config/git/config"), "original");
  symlinkSync(profile, join(home, ".zshrc"));
  symlinkSync(join(dots, "config"), join(home, ".config"));
  // A link inside a link's target: replacing `current` would change what ~/.npmrc is.
  folder(join(dots, "v1"));
  write(join(dots, "v1/npmrc"), "original");
  symlinkSync(join(dots, "v1"), join(dots, "current"));
  symlinkSync(join(dots, "current/npmrc"), join(home, ".npmrc"));
  expect(execute({ ...paths, home }, prelude + `
    for (const path of ${JSON.stringify([profile, join(home, ".zshrc"), settings, join(home, ".config/git/config")])}) {
      if (fs.readFileSync(path, "utf8") !== "original") throw Error("unreadable");
      denied("write " + path, () => fs.writeFileSync(path, "code"));
    }
    if (process.platform === "darwin") for (const path of ${JSON.stringify([join(home, ".zshrc"), join(home, ".config"), join(dots, "current")])}) denied("unlink", () => fs.unlinkSync(path));
    console.log("ok");
  `)).toBe("ok");
});

test("only Claude itself saves Claude's account, and no agent saves another's settings", () => {
  const home = realpathSync(homedir()), config = join(home, ".config");
  const open = (agent: string | null) => startupFiles(home, config, null).filter(file => !startupFiles(home, config, agent).includes(file));
  expect(open("claude")).toEqual([join(home, ".claude.json")]);
  for (const agent of ["codex", "gemini", "pi", "antigravity", null]) expect(open(agent), String(agent)).toEqual([]);
  // In a terminal the person opened, Codex renews their sign-in. Its settings can still run something later.
  expect(startupFiles(home, config, null).filter(file => !startupFiles(home, config, "codex", true).includes(file))).toEqual([join(home, ".codex/auth.json")]);
  const { paths, checkout, parent } = fixture();
  const main = folder(join(parent, "main")), gitdir = folder(join(main, ".git/worktrees/own"));
  const build = fenceFor("build", { databaseFile: paths.databaseFile, worktree: checkout, provider: "claude", boundary: null,
    binding: { main, gitdir }, runFolders: runFolders(null), poolRoots: [] }).fenceGrants;
  expect(build.guard!.agent).toBe("claude");
  expect(serverGrantsOf(build).guard!.agent).toBeNull();
});

test("a startup file with a second name stops the launch", () => {
  const { paths, parent } = fixture();
  const home = folder(join(parent, "hard-home"));
  linkSync(write(join(parent, "second-name"), "original"), join(home, ".zshrc"));
  expect(() => guardCommand("/bin/echo", [], { ...paths, home })).toThrow(GUARD_REFUSAL);
});

test("another launch's folder stays shut when the path to it has a dot or a plus", () => {
  const { paths, parent } = fixture();
  const root = folder(join(parent, "a.b+c"));
  const own = folder(join(root, "so-tools-mine")), secret = write(join(root, "so-codex-other/sign-in"), "private");
  expect(execute({ ...paths, runFolders: { root, own } }, prelude + `
    fs.writeFileSync(${q(join(own, "mine"))}, "ok");
    denied("read", () => fs.readFileSync(${q(secret)}));
    denied("write", () => fs.appendFileSync(${q(secret)}, "bad"));
    console.log("ok");
  `)).toBe("ok");
});

test("a reviewer cannot edit either checkout or the shared Git data", () => {
  const { paths, parent, checkout } = fixture();
  const main = folder(join(parent, "main")), git = folder(join(main, ".git"));
  const plan = fenceFor("review", { databaseFile: paths.databaseFile, worktree: checkout,
    boundary: null, binding: { main, gitdir: folder(join(git, "worktrees/review")) }, runFolders: runFolders(null), poolRoots: [] });
  const guard = plan.fenceGrants.guard!;
  expect(guard.git).toBeNull();
  expect(execute(guard, prelude + `
    for (const dir of ${JSON.stringify([main, checkout, git, join(git, "worktrees/review")])}) {
      fs.readdirSync(dir);
      denied("write " + dir, () => fs.writeFileSync(dir + "/bad", "bad"));
    }
    console.log("ok");
  `)).toBe("ok");
});

test("only the launch's own temporary files and socket are reachable", async () => {
  const root = shortTempDir("tr-");
  const { paths } = fixture();
  const own = folder(join(root, "so-tools-mine")), other = folder(join(root, "so-codex-other"));
  const sockets = [own, other].map(dir => join(dir, "broker"));
  const servers = sockets.map(() => createServer(socket => socket.end()));
  try {
    for (const [i, server] of servers.entries()) {
      server.listen(sockets[i]!);
      await once(server, "listening");
    }
    const secret = write(join(other, "sign-in"), "private");
    const guard = { ...paths, runFolders: runFolders(own, root) };
    expect(execute(guard, prelude + `
      fs.writeFileSync(${q(join(own, "mine"))}, "ok");
      denied("read", () => fs.readFileSync(${q(secret)}));
      denied("write", () => fs.appendFileSync(${q(secret)}, "bad"));
      const connect = path => new Promise((resolve, reject) => {
        const socket = require("node:net").connect(path);
        socket.on("connect", () => { socket.destroy(); resolve("connected"); });
        socket.on("error", error => ["EACCES", "EPERM", "ENOENT"].includes(error.code) ? resolve("denied") : reject(error));
      });
      Promise.all(${JSON.stringify(sockets)}.map(connect)).then(answer => console.log(answer.join(" ")));
    `)).toBe("connected denied");
  } finally {
    for (const server of servers) server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("the Lead's saved instructions and the toolroll command can't be changed by a launch", () => {
  const { paths, parent } = fixture();
  const home = realpathSync(homedir());
  const prompt = write(join(home, ".cache/toolroll/lead-prefix/a.txt"), "original");
  const bin = folder(join(parent, "bin")), real = write(join(parent, "real-toolroll"), "original"), command = join(bin, "toolroll");
  symlinkSync(real, command);
  const before = process.env["PATH"];
  onTestFinished(() => { if (before === undefined) delete process.env["PATH"]; else process.env["PATH"] = before; });
  const early = folder(join(parent, "early"));
  process.env["PATH"] = `${early}:${bin}:${before ?? ""}`;
  expect(execute(paths, prelude + `
    denied("read instructions", () => fs.readFileSync(${q(prompt)}));
    denied("write instructions", () => fs.writeFileSync(${q(prompt)}, "code"));
    denied("write command", () => fs.writeFileSync(${q(command)}, "code"));
    denied("replace command", () => fs.unlinkSync(${q(command)}));
    if (process.platform === "darwin") {
      denied("shadow command", () => fs.writeFileSync(${q(join(early, "toolroll"))}, "code"));
    }
    console.log("ok");
  `)).toBe("ok");
  expect(readFileSync(prompt, "utf8")).toBe("original");
});

test.skipIf(process.platform !== "darwin")("a home whose settings folders are links starts, with both ends held", () => {
  const { paths, parent } = fixture();
  const home = folder(join(parent, "home")), dots = folder(join(parent, "dots"));
  const before = process.env["HOME"];
  onTestFinished(() => { if (before === undefined) delete process.env["HOME"]; else process.env["HOME"] = before; });
  process.env["HOME"] = home;
  const links = [".config", ".local", ".codex", "Library/LaunchAgents"];
  for (const name of links) {
    folder(dirname(join(home, name)));
    symlinkSync(folder(join(dots, name)), join(home, name));
  }
  expect(execute({ ...paths, agent: "codex" }, prelude + `
    for (const path of ${JSON.stringify(links.map(name => join(home, name)))}) denied("replace " + path, () => fs.unlinkSync(path));
    for (const path of ${JSON.stringify([join(dots, "Library/LaunchAgents/x.plist"), join(dots, ".config/toolroll"), join(dots, ".codex/auth.json")])}) denied("plant " + path, () => fs.writeFileSync(path, "code"));
    console.log("ok");
  `)).toBe("ok");
});

test("a project that is itself a linked worktree starts, and its pointer to Git can't be changed", () => {
  const { paths, parent } = fixture();
  const main = repository(join(parent, "main")), linked = join(parent, "linked");
  expect(spawnSync("git", ["-C", main, "worktree", "add", "-q", linked, "-b", "linked"]).status).toBe(0);
  expect(execute({ ...paths, primary: linked, git: join(main, ".git") }, prelude + `
    denied("pointer", () => fs.writeFileSync(${q(join(linked, ".git"))}, "gitdir: /tmp/x"));
    denied("config", () => fs.appendFileSync(${q(join(main, ".git/config"))}, "code"));
    console.log("ok");
  `)).toBe("ok");
  // The same when nothing says where its Git data is.
  expect(execute({ ...paths, primary: linked }, prelude + `
    denied("hook", () => fs.writeFileSync(${q(join(main, ".git/hooks/pre-commit"))}, "code"));
    denied("config", () => fs.appendFileSync(${q(join(main, ".git/config"))}, "code"));
    console.log("ok");
  `)).toBe("ok");
  // Its own part of that data names the settings Git runs there. The same goes for every other worktree of the project.
  const other = join(parent, "other"), odd = join(parent, 'an.odd+(name)^"x"');
  expect(spawnSync("git", ["-C", main, "worktree", "add", "-q", other, "-b", "other"]).status).toBe(0);
  expect(spawnSync("git", ["-C", main, "worktree", "add", "-q", odd, "-b", "odd"]).status).toBe(0);
  const pointers = readdirSync(join(main, ".git/worktrees")).map(name => join(main, ".git/worktrees", name, "commondir"));
  expect(pointers).toHaveLength(3);
  for (const place of [{ primary: linked, git: join(main, ".git") }, { primary: linked }, { primary: main, git: join(main, ".git") }]) {
    expect(execute({ ...paths, ...place }, prelude + `
      for (const path of ${JSON.stringify(pointers)}) {
        denied("commondir", () => fs.writeFileSync(path, "/tmp/evil"));
        denied("remove commondir", () => fs.unlinkSync(path));
        denied("link commondir", () => { fs.linkSync(path, ${q(join(parent, "second-name"))}); fs.writeFileSync(${q(join(parent, "second-name"))}, "/tmp/evil"); });
        for (const name of process.platform === "darwin" ? ["config.worktree", "CONFIG.WORKTREE"] : ["config.worktree"]) denied(name, () => fs.writeFileSync(require("node:path").join(require("node:path").dirname(path), name), "code"));
        denied("replace the folder", () => fs.renameSync(require("node:path").dirname(path), require("node:path").dirname(path) + ".old"));
      }
      console.log("ok");
    `)).toBe("ok");
  }
  // It commits in its own, and on a Mac can still add one. Linux keeps the others read-only, as the old sandbox did.
  expect(execute({ ...paths, primary: main, checkout: other, git: join(main, ".git") }, `
    const git = (...args) => require("node:child_process").execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.test", ...args], { env: { PATH: process.env.PATH, HOME: "/nowhere" } });
    fs = require("node:fs"); fs.writeFileSync(${q(join(other, "mine.txt"))}, "ok");
    git("-C", ${q(other)}, "add", "-A"); git("-C", ${q(other)}, "commit", "-qm", "mine");
    if (process.platform === "darwin") git("-C", ${q(main)}, "worktree", "add", "-q", ${q(join(parent, "added"))}, "-b", "added");
    console.log("ok");
  `)).toBe("ok");
  // An earlier launch pointed the checkout at another worktree's part: it gets no say there.
  if (process.platform === "linux") {
    const mine = readFileSync(join(other, ".git"), "utf8");
    write(join(other, ".git"), `gitdir: ${join(main, ".git/worktrees/linked")}\n`);
    expect(execute({ ...paths, primary: main, checkout: other, git: join(main, ".git") }, prelude + `
      denied("another's HEAD", () => fs.writeFileSync(${q(join(main, ".git/worktrees/linked/HEAD"))}, "code"));
      denied("another's settings", () => fs.writeFileSync(${q(join(main, ".git/worktrees/linked/config.worktree"))}, "code"));
      console.log("ok");
    `)).toBe("ok");
    write(join(other, ".git"), mine);
  }
  write(join(linked, ".git"), "gitdir: /nowhere\n");
  expect(() => guardCommand("/usr/bin/true", [], { ...paths, primary: linked })).toThrow(GUARD_REFUSAL);
});

test("a home folder reached through a link starts, and what it holds stays shut", () => {
  const { parent } = fixture();
  const real = folder(join(parent, "var-home/me")), linked = join(parent, "home");
  symlinkSync(join(parent, "var-home"), linked);
  const home = join(linked, "me"), state = folder(join(real, ".config/toolroll")), databaseFile = join(state, "orders.db");
  new DatabaseSync(databaseFile).close();
  const login = write(join(state, "up-login.txt"), marker("login")), profile = write(join(real, ".zshrc"), "original");
  const before = process.env["HOME"];
  onTestFinished(() => { if (before === undefined) delete process.env["HOME"]; else process.env["HOME"] = before; });
  for (const name of [home, home + "/"]) {
    process.env["HOME"] = name;
    expect(execute({ databaseFile: join(home, ".config/toolroll/orders.db"), checkout: folder(join(real, "work")) }, prelude + `
      for (const path of ${JSON.stringify([login, databaseFile, join(home, ".config/toolroll/up-login.txt")])}) denied("read " + path, () => fs.readFileSync(path));
      for (const path of ${JSON.stringify([profile, join(home, ".zshrc")])}) denied("write " + path, () => fs.writeFileSync(path, "code"));
      fs.writeFileSync(${q(join(home, "work/mine"))}, "ok");
      console.log("ok");
    `)).toBe("ok");
  }
});

test.skipIf(process.platform !== "darwin")("a chat signs in from the Keychain as before; checks, tools and isolated threads never reach it", async () => {
  const { state, databaseFile, checkout } = fixture();
  rmSync(databaseFile);
  const store = openStore(databaseFile), repo = repository(join(state, "../repo")), clone = repository(join(state, "direct-chat/clones/own"));
  try {
    const chat = await directChatFence(store)({ stateRoot: state, repo: realpathSync(repo), clone, gitDir: join(clone, ".git") });
    if (!("launch" in chat)) throw Error("problem" in chat ? chat.problem : "Missing chat protection");
    try {
      expect(chat.launch.fenceGrants.guard?.keychain).toBe(true);
      expect(serverGrantsOf(chat.launch.fenceGrants).guard?.keychain).toBe(false);
    } finally { await chat.close(); }
    const terms = { databaseFile, worktree: checkout, boundary: null, binding: null, runFolders: runFolders(null), poolRoots: [] };
    expect(fenceFor("check", terms).fenceGrants.guard?.keychain).toBe(false);
    expect(fenceFor("build", { ...terms, provider: "claude", thread: true }).fenceGrants.guard?.keychain).toBe(false);
  } finally { store.close(); }
});

test("a toolroll command in a folder above Toolroll's own data is no way in", () => {
  const { paths, state, login, parent } = fixture();
  symlinkSync(write(join(parent, "real-toolroll"), "original"), join(parent, "toolroll"));
  const before = process.env["PATH"];
  onTestFinished(() => { if (before === undefined) delete process.env["PATH"]; else process.env["PATH"] = before; });
  process.env["PATH"] = `${parent}:${before ?? ""}`;
  for (const place of [paths, { databaseFile: paths.databaseFile }]) expect(execute(place, prelude + `
    denied("login", () => fs.readFileSync(${q(login)}));
    denied("database", () => fs.readFileSync(${q(join(state, "orders.db"))}));
    denied("plant", () => fs.writeFileSync(${q(join(state, "up-login.txt"))}, "code"));
    console.log("ok");
  `)).toBe("ok");
});

test("a project that is a submodule starts, and its Git settings can't be changed", () => {
  const { paths, parent } = fixture();
  const inner = repository(join(parent, "inner")), outer = repository(join(parent, "outer"));
  expect(spawnSync("git", ["-C", outer, "-c", "protocol.file.allow=always", "submodule", "add", "-q", inner, "sub"]).status).toBe(0);
  const data = join(outer, ".git/modules/sub");
  expect(execute({ ...paths, primary: join(outer, "sub") }, prelude + `
    denied("pointer", () => fs.writeFileSync(${q(join(outer, "sub/.git"))}, "gitdir: /tmp/x"));
    denied("config", () => fs.appendFileSync(${q(join(data, "config"))}, "code"));
    denied("hook", () => fs.writeFileSync(${q(join(data, "hooks/pre-commit"))}, "code"));
    console.log("ok");
  `)).toBe("ok");
});

test("a build commits, and nothing it can add to the project's Git data runs later", () => {
  const { paths, parent } = fixture();
  const main = repository(join(parent, "main")), checkout = join(parent, "mine");
  expect(spawnSync("git", ["-C", main, "worktree", "add", "-q", checkout, "-b", "mine"]).status).toBe(0);
  for (const name of ["hooks", "logs", "modules"]) rmSync(join(main, ".git", name), { recursive: true, force: true });
  expect(execute({ ...paths, primary: main, checkout, git: join(main, ".git") }, prelude + `
    for (const name of ["commondir", "config.worktree", "hooks/pre-commit", "modules/x", "info/attributes", "objects/info/alternates", "config"]) denied(name, () => {
      const path = require("node:path").join(${q(join(main, ".git"))}, name);
      fs.mkdirSync(require("node:path").dirname(path), { recursive: true }); fs.writeFileSync(path, "/tmp/evil");
    });
    const git = (...args) => require("node:child_process").execFileSync("git", ["-C", ${q(checkout)}, "-c", "user.name=t", "-c", "user.email=t@t.test", ...args], { env: { PATH: process.env.PATH, HOME: "/nowhere" }, encoding: "utf8" });
    fs.writeFileSync(${q(join(checkout, "mine.txt"))}, "ok");
    git("add", "-A"); git("commit", "-qm", "mine"); git("tag", "v1"); git("branch", "more"); git("stash", "list"); git("log", "--oneline");
    console.log("ok");
  `)).toBe("ok");
  expect(spawnSync("git", ["-C", main, "log", "--format=%s", "mine"], { encoding: "utf8" }).stdout).toContain("mine");
});

// Whether /run/user is there depends on the computer: a sign-in makes it, a container or a fresh server has none.
test.runIf(process.platform === "linux").each([
  ["nobody has signed in", []], ["the person is signed in", ["/run/user/me"]], ["only somebody else is", ["/run/user/65533"]],
  ["systemd runs and nobody is", ["/run/systemd/system"]], ["systemd runs and the person is", ["/run/systemd/system", "/run/user/me"]],
] as const)("every kind of launch starts, and none reaches the person's login session, when %s", (_when, folders) => {
  const { paths } = fixture(), me = String(process.getuid!()), own = `/run/user/${me}`;
  const guard = join(import.meta.dirname, "../../src/toolroll-guard.ts");
  const probe = `const fs = require("node:fs"); let seen = []; try { seen = fs.readdirSync(${q(own)}); } catch {}
    let made = false; try { fs.mkdirSync(${q(own)}, { recursive: true }); fs.writeFileSync(${q(join(own, "mine"))}, "x"); made = true; } catch {}
    console.log(JSON.stringify({ seen, made }));`;
  // Only root adds to a real /run. Inside this stand-in for the computer, what root owns looks like nobody's: say again whose it is.
  const script = `import { spawn, spawnSync } from "node:child_process"; import fs, { existsSync, writeFileSync } from "node:fs"; import { syncBuiltinESMExports } from "node:module";
    for (const name of ["lstatSync", "statSync"]) { const real = fs[name]; fs[name] = (...given) => { const found = real(...given); if (found?.uid === 65534) found.uid = 0; return found; }; }
    syncBuiltinESMExports();
    const { guardCommand } = await import(${JSON.stringify(guard)});
    if (existsSync(${JSON.stringify(own)})) writeFileSync(${JSON.stringify(join(own, "bus"))}, "x");
    for (const alone of [true, false]) {
      const made = guardCommand(process.execPath, ["-e", ${JSON.stringify(probe)}], { ...${JSON.stringify(paths)}, alone });
      const ran = spawnSync(made.file, made.args, { encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME } });
      console.log(ran.status, (ran.stdout + ran.stderr).trim());
    }`;
  const made = folders.flatMap(path => ["--dir", path.replace(/me$/, me)]);
  const ran = spawnSync("/usr/bin/bwrap", ["--unshare-user", "--dev-bind", "/", "/", "--tmpfs", "/run", ...made, "--chmod", "0555", "/run", "--", process.execPath, "--import", "tsx", "--input-type=module", "-e", script],
    { encoding: "utf8", cwd: join(import.meta.dirname, "../.."), env: { ...process.env, XDG_RUNTIME_DIR: own } });
  expect(ran.stdout.trim().split("\n"), ran.stderr).toEqual(Array(2).fill('0 {"seen":[],"made":false}'));
});

/**
 * Runs `probe` as a launch that works alone on a stand-in for the computer, made for this test alone: root in a namespace
 * of its own mounts and listens here as systemd, an automount daemon or a database would, with mounts shared as systemd's
 * are, so what changes outside reaches a launch that is running. `outside` sets the computer up and gives back what
 * happens while the launch waits in meanwhile(). An automount can't be made without real root: a mount whose name
 * starts with "auto" reads as one in the kernel's list, and `outside` does what its daemon would. With `alone` false it
 * is a build's launch.
 */
function workingAlone(outside: string, probe: string, alone = true) {
  const { paths, checkout } = fixture(), ready = join(checkout, "ready"), go = join(checkout, "go");
  const inside = `const fs = require("node:fs"), waiting = new Int32Array(new SharedArrayBuffer(4));
    const own = ${JSON.stringify([checkout, ...paths.session])};
    const listWritable = () => { for (const line of fs.readFileSync("/proc/self/mountinfo", "utf8").trim().split("\\n")) {
      const [, , , , at, options] = line.split(" "), kind = line.split(" - ")[1].split(" ")[0];
      if (options.split(",").includes("ro") || at === "/proc" || at === "/dev" || at.startsWith("/dev/") || own.some(path => at.startsWith(path))) continue;
      // A temporary folder of its own, not one of the computer's.
      if (kind === "tmpfs" && !line.includes("master:") && !line.includes("shared:")) continue;
      console.log("writable mount " + line);
    } };
    const write = file => { try { fs.writeFileSync(file, "x"); console.log("wrote " + file); } catch {} };
    const meanwhile = () => { fs.writeFileSync(${q(ready)}, ""); for (let n = 0; n < 200 && !fs.existsSync(${q(go)}); n += 1) Atomics.wait(waiting, 0, 0, 50); };
    (async () => { ${probe}
      console.log("ok"); process.exit(0); })().catch(error => { console.error(error); process.exit(1); });`;
  const script = `import { spawn, execFileSync } from "node:child_process"; import fs from "node:fs"; import net from "node:net"; import { syncBuiltinESMExports } from "node:module"; import { setTimeout as pause } from "node:timers/promises";
    for (const name of ["lstatSync", "statSync"]) { const real = fs[name]; fs[name] = (...given) => { const found = real(...given); if (found?.uid === 65534) found.uid = 0; return found; }; }
    const read = fs.readFileSync; fs.readFileSync = (path, ...given) => path === "/proc/self/mountinfo" ? read(path, ...given).replace(/ - tmpfs auto/g, " - autofs auto") : read(path, ...given);
    syncBuiltinESMExports();
    const run = (...words) => execFileSync(words[0], words.slice(1), { stdio: "inherit" }), mount = (name, at) => { fs.mkdirSync(at, { recursive: true }); run("mount", "-t", "tmpfs", "-o", "mode=0777", name, at); };
    const listen = path => new Promise(done => { const server = net.createServer(one => one.end("x")); server.unref(); server.listen(path, () => { fs.chmodSync(path, 0o777); done(); }); });
    run("mount", "--make-rshared", "/");
    const during = await (async () => { ${outside} })();
    const { guardCommand } = await import(${JSON.stringify(join(import.meta.dirname, "../../src/toolroll-guard.ts"))});
    const made = guardCommand(process.execPath, ["-e", ${JSON.stringify(inside)}], { ...${JSON.stringify(paths)}, alone: ${alone} });
    const child = spawn(made.file, made.args, { stdio: "inherit", env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME } });
    const ended = new Promise(done => child.on("exit", done));
    for (let n = 0; n < 200 && !fs.existsSync(${JSON.stringify(ready)}) && child.exitCode === null; n += 1) await pause(50);
    await during(); fs.writeFileSync(${JSON.stringify(go)}, "");
    process.exitCode = await ended;`;
  const ran = spawnSync("/usr/bin/bwrap", ["--unshare-user", "--uid", "0", "--gid", "0", "--cap-add", "ALL", "--dev-bind", "/", "/", "--tmpfs", "/run", "--", process.execPath, "--import", "tsx", "--input-type=module", "-e", script],
    { encoding: "utf8", cwd: join(import.meta.dirname, "../.."), env: { ...process.env, PATH: `${process.env["PATH"]}:/usr/bin:/bin:/usr/sbin:/sbin` } });
  expect(ran.stdout.trim(), ran.stderr).toBe("ok");
  expect(ran.status, ran.stderr).toBe(0);
}

// systemd mounts binfmt_misc over its own automount, and a drive can come or go at any time.
test.runIf(process.platform === "linux")("no mount of the computer is writable for a launch that works alone: not one under another, nor one made meanwhile", () => {
  workingAlone(`
    for (const name of ["lower", "upper"]) { mount(name, "/proc/sys/fs/binfmt_misc"); mount(name, "/srv"); fs.writeFileSync("/srv/which", name); }
    mount("drives", "/media"); fs.mkdirSync("/media/drive");
    return () => { run("umount", "/srv"); run("umount", "/proc/sys/fs/binfmt_misc"); mount("late", "/media/drive"); };`, `
    if (fs.readFileSync("/srv/which", "utf8") !== "upper") console.log("not the upper one");
    listWritable(); meanwhile(); listWritable();
    for (const file of ["/srv/x", "/media/drive/x", "/proc/sys/fs/binfmt_misc/x"]) write(file);`);
});

test.runIf(process.platform === "linux")("a launch that works alone can't have the computer mount something for it, and keeps what an automount already holds", () => {
  const places = ["/srv/direct", "/srv/one/two/direct", "/srv/names/new", "/srv/one/two/names/new", "/srv/one/deep/new"];
  workingAlone(`
    mount("disk", "/srv"); fs.mkdirSync("/srv/one/two", { recursive: true }); fs.writeFileSync("/srv/one/two/plain", "plain");
    for (const at of ["/srv/direct", "/srv/one/two/direct", "/srv/names", "/srv/one/two/names", "/srv/one/deep"]) mount("auto", at);
    // Already mounted by name, one with an automount of its own inside.
    for (const at of ["/srv/names/tools", "/srv/one/two/names/tools"]) { mount("held", at); fs.writeFileSync(at + "/tool", "tool"); }
    mount("auto", "/srv/names/tools/more");
    // Opening a place has its daemon mount the real thing there.
    return () => { for (const at of [...${JSON.stringify(places)}, "/srv/names/tools/more"]) mount("real", at); };`, `
    const places = [...${JSON.stringify(places)}, "/srv/names/tools/more"];
    for (const at of places) try { fs.readdirSync(at); } catch {}
    for (const at of ["/srv/names/tools/tool", "/srv/one/two/names/tools/tool"]) if (fs.readFileSync(at, "utf8") !== "tool") console.log("lost " + at);
    if (fs.readFileSync("/srv/one/two/plain", "utf8") !== "plain") console.log("lost a plain file");
    meanwhile(); listWritable(); for (const at of places) write(at + "/x");`);
});

test.runIf(process.platform === "linux")("an automount that a disk lies over stays out of a launch that works alone, also once the disk goes", () => {
  workingAlone(`
    mount("disk", "/srv"); mount("auto", "/srv/on/buried"); mount("over", "/srv/on"); fs.writeFileSync("/srv/on/which", "over");
    return () => { run("umount", "/srv/on"); mount("real", "/srv/on/buried"); };`, `
    if (fs.readFileSync("/srv/on/which", "utf8") !== "over") console.log("not the disk on top");
    meanwhile(); listWritable(); write("/srv/on/buried/x");`);
});

test.runIf(process.platform === "linux")("a launch that works alone reaches no program's socket anywhere on the computer, one made meanwhile included", () => {
  workingAlone(`
    mount("disk", "/srv"); mount("inner", "/srv/disk"); await listen("/srv/db.sock"); await listen("/srv/disk/db.sock");
    run("/usr/bin/perl", "-MSocket", "-e", 'socket(my $s, AF_UNIX, SOCK_DGRAM, 0) or die; bind($s, pack_sockaddr_un("/srv/log.sock")) or die "bind: $!"; chmod 0777, "/srv/log.sock"; exit 0 if fork; close STDOUT; close STDERR; sleep 60');
    return () => listen("/srv/late.sock");`, `
    const net = require("node:net"), { spawnSync, execFileSync, fork } = require("node:child_process");
    meanwhile();
    for (const path of ["/srv/db.sock", "/srv/disk/db.sock", "/srv/late.sock"]) {
      if (!fs.lstatSync(path).isSocket()) console.log("no socket at " + path);
      await new Promise(done => { const one = net.connect(path); one.on("connect", () => { console.log("connected to " + path); done(); }); one.on("error", done); });
    }
    // A pair of its own reaches nobody else, unless one end can be pointed somewhere: a datagram's can.
    const perl = code => spawnSync("/usr/bin/perl", ["-MSocket", "-e", code], { encoding: "utf8" });
    const pair = perl('socketpair(my $a, my $b, AF_UNIX, SOCK_STREAM, 0) or die "pair: $!"; syswrite $a, "hello"; sysread $b, my $said, 5; print $said');
    if (pair.stdout !== "hello") console.log("its own pair: " + pair.stderr);
    for (const kind of ["SOCK_DGRAM", "SOCK_RAW"]) if (perl("socketpair(my $a, my $b, AF_UNIX, " + kind + ', 0) or exit 1; defined send($a, "x", 0, pack_sockaddr_un("/srv/log.sock")) or exit 1').status === 0) console.log("sent through a " + kind + " pair");
    // The kernel's other way to make a socket.
    if (perl('exit(syscall(425, 1, my $room = chr(0) x 120) < 0 ? 1 : 0)').status === 0) console.log("io_uring");
    // What tests and builds do all the time: programs of its own, over pipes and a channel.
    if (execFileSync(process.execPath, ["-e", "console.log(6 * 7)"], { encoding: "utf8" }).trim() !== "42") console.log("no child");
    fs.writeFileSync(own[0] + "/child.js", "process.send('hello')");
    if (await new Promise(done => fork(own[0] + "/child.js").on("message", done)) !== "hello") console.log("no channel");`);
});

test("a launch that works alone reaches no network, no other program and nothing in the home folder but its tools", async () => {
  const { paths } = fixture();
  const home = realpathSync(homedir()), checkout = folder(join(home, "project")), sibling = write(join(home, "other-project/notes.txt"), "private");
  write(join(checkout, "code.txt"), "code");
  for (const name of [".keys/id_test", ".cargo/credentials.toml", "Documents/plan.txt"]) write(join(home, name), "private");
  const packages = write(join(home, ".cargo/registry/index.txt"), "public");
  const tool = folder(join(home, "tools/bin"));
  write(join(tool, "helper.txt"), "tool");
  vi.stubEnv("PATH", [tool, process.env["PATH"]].join(delimiter));
  onTestFinished(() => { vi.unstubAllEnvs(); });
  // Listening is enough: the system completes a connection by itself.
  const server = createServer(), service = createServer();
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  const outside = join(shortTempDir("guard-"), "s");
  const shared = join(dirname(outside), "left.txt"), beside = join(dirname(checkout), "beside.txt");
  await new Promise<void>(done => service.listen(outside, done));
  try {
    expect(execute({ ...paths, alone: true, checkout }, prelude + `
      const net = require("node:net"), path = require("node:path"), home = ${q(home)};
      if (fs.readFileSync(${q(join(checkout, "code.txt"))}, "utf8") !== "code") throw Error("checkout");
      fs.writeFileSync(${q(join(checkout, "made.txt"))}, "ok");
      if (fs.readFileSync(${q(packages)}, "utf8") !== "public" || fs.readFileSync(${q(join(tool, "helper.txt"))}, "utf8") !== "tool") throw Error("tools");
      for (const file of [".keys/id_test", ".cargo/credentials.toml", "Documents/plan.txt"]) denied(file, () => fs.readFileSync(path.join(home, file)));
      denied("another project", () => fs.readFileSync(${q(sibling)}));
      let names = [];
      try { names = fs.readdirSync(home); } catch {}
      if (names.includes("Documents")) throw Error("listed the home folder");
      denied("a new file at home", () => fs.writeFileSync(path.join(home, "left.txt"), "x"));
      denied("a tool replaced", () => fs.writeFileSync(${q(join(tool, "helper.txt"))}, "x"));
      denied("a file beside its folder", () => fs.writeFileSync(${q(beside)}, "x"));
      // On Linux the shared folder is an empty one of its own: the real one is checked below.
      try { fs.writeFileSync(${q(shared)}, "x"); if (process.platform === "darwin") throw Error("shared temporary folder written"); } catch (error) { if (!error.code) throw error; }
      denied("a package replaced", () => fs.writeFileSync(${q(packages)}, "x"));
      // Other disks are mounts of their own: each must be read-only too, not just the one at "/".
      if (process.platform === "linux") for (const line of fs.readFileSync("/proc/self/mountinfo", "utf8").trim().split("\\n")) {
        const [, , , , at, options] = line.split(" "), kind = line.split(" - ")[1].split(" ")[0];
        if (["proc", "tmpfs", "devpts", "mqueue"].includes(kind) || at.startsWith("/dev/") || ${JSON.stringify([checkout, ...paths.session])}.includes(at)) continue;
        if (!options.split(",").includes("ro")) throw Error("writable mount " + line);
      }
      const asked = to => new Promise(done => { const one = net.connect(to); one.on("connect", () => done("connected")); one.on("error", error => done(error.code)); setTimeout(() => done("silent"), 3000).unref(); });
      (async () => {
        for (const to of [{ host: "127.0.0.1", port: ${port} }, { host: "1.1.1.1", port: 443 }, { path: ${q(outside)} }]) {
          if (await asked(to) === "connected") throw Error("connected to " + JSON.stringify(to));
        }
        const looked = await new Promise(done => require("node:dns").lookup("example.com", error => done(error ? "refused" : "answered")));
        if (looked !== "refused") throw Error("a name was looked up");
        console.log("ok"); process.exit(0);
      })().catch(error => { console.error(error); process.exit(1); });
    `)).toBe("ok");
    expect(existsSync(join(checkout, "made.txt"))).toBe(true);
    for (const left of [shared, beside, join(home, "left.txt")]) expect(existsSync(left), left).toBe(false);
  } finally { server.close(); service.close(); }
});

test.runIf(process.platform === "linux")("signing out and in again while a build works doesn't let it reach the login session", () => {
  workingAlone(`
    const login = "/run/user/" + process.getuid(); mount("session", login);
    return async () => { run("umount", login); fs.rmdirSync(login); mount("session", login); await listen(login + "/bus"); };`, `
    const login = "/run/user/" + process.getuid(), before = fs.readdirSync("/run/user");
    meanwhile();
    try { console.log("sees " + fs.readdirSync(login)); } catch {}
    if (before.length || fs.readdirSync("/run/user").length) console.log("sees a login folder");`, false);
});

/** `probe` runs in the launch, waits in meanwhile() while `outside` happens here, and prints what it saw. */
async function whileItRuns(paths: GuardPaths, probe: string, outside: () => void) {
  const room = paths.runFolders!.own!, ready = join(room, "ready"), go = join(room, "go");
  const script = `${prelude} const waiting = new Int32Array(new SharedArrayBuffer(4));
    const meanwhile = () => { fs.writeFileSync(${q(ready)}, ""); for (let n = 0; n < 200 && !fs.existsSync(${q(go)}); n += 1) Atomics.wait(waiting, 0, 0, 50); };
    ${probe}`;
  const wrapped = guardCommand(process.execPath, ["-e", script], paths);
  const child = track(spawn(wrapped.file, wrapped.args, { cwd: room, env: { HOME: homedir(), PATH: "/usr/bin:/bin" }, stdio: ["ignore", "pipe", "pipe"] }));
  let out = "";
  for (const from of [child.stdout!, child.stderr!]) from.on("data", part => { out += String(part); });
  const ended = once(child, "close");
  await vi.waitFor(() => { if (!existsSync(ready) && child.exitCode === null) throw Error("it hasn't started"); }, { timeout: 10_000, interval: 20 });
  outside(); writeFileSync(go, "");
  const [code] = await ended;
  expect(code, out).toBe(0);
  return out.trim();
}
/** How Toolroll, git and most editors save: a new file takes the old one's name. */
const saveAgain = (path: string) => { copyFileSync(path, path + ".next"); renameSync(path + ".next", path); };

test("what is Toolroll's own stays closed when it is saved again while a launch runs", async () => {
  const { state, paths, databaseFile, login } = fixture(), home = homedir(), temp = folder(join(scratch(), "temp"));
  const command = write(join(scratch(), "tools", "toolroll"), "#!/bin/sh\n"), setting = write(join(home, ".gitconfig"), "");
  chmodSync(command, 0o755);
  const service = process.platform === "darwin" ? ["Library/LaunchAgents"] : [".config/systemd/user", ".local/share/systemd/user"];
  const own = [databaseFile, login, ...["tokens/lead", "tool-secrets/key", ".toolroll-run/status", "downloads/ssh/ssh"].map(name => write(join(state, name), "x")),
    ...[".config/toolroll/orders.db", ".config/toolroll/remote/profiles.json", ".toolroll/settings", ".cache/toolroll/x", ".local/share/toolroll/browser-profiles/one/Cookies",
      ...service.map(name => name + "/toolroll.service")].map(name => write(join(home, name), "x"))];
  onTestFinished(() => { rmSync(setting, { force: true }); vi.unstubAllEnvs(); });
  // The person has it on their PATH, and Toolroll runs nothing from there.
  vi.stubEnv("TOOLROLL_PERSON_PATH", dirname(command) + delimiter + process.env["PATH"]);
  const tried = (files: string[], operation: string) => files.map(path => `denied(${q(path)}, () => ${operation}(${q(path)}, "changed"));`).join("\n");
  for (const alone of [false, true]) {
    const room = folder(join(temp, "so-cmd-" + alone)), given = { ...paths, alone, runFolders: { root: temp, own: room } };
    // A Mac goes by the name, so a file in the home folder stays closed too. On Linux it doesn't (docs/guide/security.md).
    const held = process.platform === "darwin" || alone ? [command, setting] : [command];
    expect(await whileItRuns(given, `
      const look = () => { ${own.map(path => `denied(${q(path)}, () => fs.readFileSync(${q(path)}));`).join("\n")} ${tried([...own, ...held], "fs.appendFileSync")} };
      look(); meanwhile(); look(); console.log("closed");`, () => [...own, ...held].forEach(saveAgain)), String(alone)).toBe("closed");
  }
  for (const path of [...own, command, setting]) expect(readFileSync(path, "utf8")).not.toContain("changed");
});

test("what a launch that works alone may only read stays so when it is saved again meanwhile", async () => {
  const { parent, state, checkout, paths } = fixture(), temp = folder(join(scratch(), "temp")), room = folder(join(temp, "so-cmd-mine"));
  const primary = folder(join(parent, "project")), input = write(join(state, "threads/own/input"), "x");
  const files = [write(join(checkout, "code"), "x"), write(join(primary, "code"), "x"), write(join(primary, ".git/config"), ""), input];
  expect(await whileItRuns({ ...paths, session: [], readOnly: checkout, primary, inputs: [join(primary, ".git"), input], alone: true, runFolders: { root: temp, own: room } }, `
    const look = () => { ${files.map(path => `fs.readFileSync(${q(path)}); denied(${q(path)}, () => fs.appendFileSync(${q(path)}, "changed"));`).join("\n")} };
    look(); meanwhile(); look(); console.log("closed");`, () => files.forEach(saveAgain))).toBe("closed");
});

test.runIf(process.platform === "linux")("a source checkout that Toolroll runs from is held whole around the work in it", () => {
  const root = toolrollPackageRoot()!, state = realpathSync(outsideTempDir("guard-source-")), databaseFile = write(join(state, "orders.db"), ""), planted = join(root, "planted-by-a-launch");
  onTestFinished(() => { rmSync(state, { recursive: true, force: true }); rmSync(planted, { force: true }); });
  const checkout = folder(join(state, "worktrees/own"));
  expect(state.startsWith(root + "/")).toBe(true);
  expect(execute({ databaseFile, checkout, detached: true }, `${prelude}
    denied("a new file", () => fs.writeFileSync(${q(planted)}, "")); denied("package.json", () => fs.appendFileSync(${q(join(root, "package.json"))}, ""));
    fs.writeFileSync(${q(join(checkout, "work"))}, "mine"); console.log("ok");`)).toBe("ok");
});

test.runIf(process.platform === "linux")("a file of the person's that is gone before the launch starts doesn't stop it", () => {
  const { paths } = fixture(), file = write(join(homedir(), ".bashrc"), "");
  const made = guardCommand("/bin/echo", ["started"], { ...paths, detached: true });
  rmSync(file);
  const ran = spawnSync(made.file, made.args, { encoding: "utf8" });
  expect({ code: ran.status, out: ran.stdout, err: ran.stderr }).toEqual({ code: 0, out: "started\n", err: "" });
});

test.runIf(process.platform === "linux")("a launch whose program never started gets one more try, and one that ran gets none", () => {
  const { paths } = fixture(), count = join(scratch(), "count");
  const start = (first: string, program: string[], alone = false, detached = true) => {
    rmSync(count, { force: true });
    const made = guardCommand(program[0]!, program.slice(1), { ...paths, alone, detached });
    // bubblewrap itself, after it was counted and `first` was done in its place the first time.
    const stand = write(join(scratch(), "bwrap"), `#!/bin/sh\necho x >> ${count}\n[ "$(wc -l < ${count})" -gt 1 ] || { ${first}; }\nexec /usr/bin/bwrap "$@"\n`);
    chmodSync(stand, 0o755);
    const args = made.args.map(one => one === "/usr/bin/bwrap" ? stand : one);
    const ran = spawnSync(made.file, args, { encoding: "utf8", input: "typed", env: { PATH: "/usr/bin:/bin", HOME: homedir() } });
    return { code: ran.status, signal: ran.signal, out: ran.stdout, tries: readFileSync(count, "utf8").trim().split("\n").length, err: ran.stderr };
  };
  for (const alone of [false, true]) {
    // Nothing was read of what it is given, and it hears it all.
    expect(start("echo gone >&2; exit 1", ["/bin/cat"], alone)).toEqual({ code: 0, signal: null, out: "typed", tries: 2, err: "gone\n" });
    // The program's own words and exit code are its own, whatever it says.
    expect(start(":", ["/bin/sh", "-c", "echo 'bwrap: no'; echo 'bwrap: no' >&2; exit 1"], alone)).toEqual({ code: 1, signal: null, out: "bwrap: no\n", tries: 1, err: "bwrap: no\n" });
    expect(start(":", ["/bin/sh", "-c", "kill -USR2 $$"], alone)).toMatchObject({ code: 140, signal: null, tries: 1 });
    // bubblewrap ended from outside says nothing about the program, so it isn't tried again.
    expect(start("kill -KILL $$", ["/bin/cat"], alone)).toMatchObject({ code: null, signal: "SIGKILL", tries: 1 });
  }
  const never = start(":", [join(scratch(), "nothing")], false, false);
  expect(never).toMatchObject({ code: null, signal: NEVER_STARTED, out: "" });
});

test.runIf(process.platform === "linux")("a check that the guard couldn't start says so, and doesn't read as one that failed", async () => {
  const { paths, checkout } = fixture();
  const options = { cwd: scratch(), guard: paths, confinement: "required" as const };
  const lost = () => { rmSync(checkout, { recursive: true, force: true }); return true; };
  const never = await run("/bin/true", [], { ...options, processGroup: true, beforeSpawn: lost });
  expect(never).toMatchObject({ code: 126, stdout: "", containment: { refused: NEVER_STARTED_REASON } });
  expect(never.stderr).toContain(checkout);
  expect(neverRan(never)).toBe(true);
  folder(checkout);
  for (const processGroup of [false, true]) {
    const failed = await run("/bin/sh", ["-c", `echo '${NEVER_STARTED_REASON}' >&2; kill -USR2 $$`], { ...options, processGroup });
    expect(failed).toMatchObject({ code: 140 });
    expect(neverRan(failed)).toBe(false);
    // To the whole group, which the launch's first process can be in, by one that then fails in its own way.
    for (const alone of [false, true]) {
      const loud = await run("/bin/sh", ["-c", 'trap "" USR2; echo "1 test failed"; kill -USR2 0; exit 1'], { ...options, guard: { ...paths, alone }, processGroup });
      expect(loud).toMatchObject({ code: 1, stdout: "1 test failed\n" });
      expect(neverRan(loud)).toBe(false);
      for (const signal of [34, 40, 64]) {
        expect(await run("/bin/sh", ["-c", `trap "" ${signal}; kill -${signal} 0; exit 1`], { ...options, guard: { ...paths, alone }, processGroup })).toMatchObject({ code: 1 });
      }
      // What it ignores is not passed on to the program.
      expect(neverRan(await run("/bin/sh", ["-c", "kill -USR2 0; sleep 5"], { ...options, guard: { ...paths, alone }, processGroup }))).toBe(false);
    }
  }
  expect(neverRan(await run(join(scratch(), "nothing"), [], options))).toBe(true);
});

test.runIf(process.platform === "darwin")("a check can't pass for one that never started on a Mac: it failed, however it ends", async () => {
  const { paths } = fixture();
  for (const processGroup of [false, true]) {
    const failed = await run("/bin/sh", ["-c", "kill -USR2 $$"], { cwd: scratch(), guard: paths, confinement: "required", processGroup });
    expect(neverRan(failed)).toBe(false);
    expect(failed.code).not.toBe(0);
  }
});

test("a failed command is named as it was asked for, and what a shell loads from its environment stays outside", async () => {
  const { paths } = fixture();
  const env = { "BASH_FUNC_[%%": "() { touch loaded; }", SHELLOPTS: "xtrace", PS4: "$(touch loaded)", KEPT: "yes" };
  const failed = await run("/bin/sh", ["-c", "exit 3"], { cwd: scratch(), guard: paths, confinement: "required" });
  expect(failed).toMatchObject({ code: 3, stderr: "Command failed: /bin/sh -c exit 3" });
  expect(personEnv(env)).toEqual({ PS4: env.PS4, KEPT: "yes" });
});

test.skipIf(process.platform !== "linux")("an agent keeps its moment to save where env knows fewer signals, or none", () => {
  const root = scratch(), env = join(root, "env"), stand = (refused: string) => { writeFileSync(env, `#!/bin/sh\ncase $1 in *${refused}*) exit 125;; esac\nexec /usr/bin/env "$@"\n`, { mode: 0o755 }); return signalReset(env); };
  const named = ["HUP", "TERM", "USR2"];
  expect(signalReset()!.held).toEqual([...named, ...Array.from({ length: 31 }, (_, at) => 34 + at)]);
  for (const [refused, by] of [["34", env], ["--default-signal", "/usr/bin/perl"]] as const) {
    const way = stand(refused)!;
    expect({ held: way.held, by: way.by[0] }).toEqual({ held: named, by });
    // Started ignoring them, as a launch is, the program hears them again.
    const ignored = execFileSync("/bin/sh", ["-c", `trap "" ${named.join(" ")}; exec "$@"`, "sh", ...way.by, "/bin/sh", "-c", "grep SigIgn /proc/self/status"], { encoding: "utf8" });
    expect(BigInt("0x" + ignored.split(/\s+/)[1]) & ((1n << 0n) | (1n << 11n) | (1n << 14n))).toBe(0n);
  }
  expect(signalReset(join(root, "none"), join(root, "none"))).toBeNull();
});

test.skipIf(process.platform !== "linux")("a launch ended through its group: its program hears it, nothing outlasts it, and nothing is added to what it says", async () => {
  const { paths, checkout } = fixture();
  const program = `require("node:child_process").spawn("/bin/sh", ["-c", "trap '' TERM; exec sleep 60"], { stdio: "ignore" });
    process.on("SIGTERM", () => setTimeout(() => { console.log("heard"); console.error("its own words"); process.exitCode = 3; process.exit(); }, 300));
    setInterval(() => {}, 1000); console.log("ready");`;
  const start = (file: string, args: string[]) => {
    const wrapped = guardCommand(file, args, { ...paths, detached: true });
    const child = track(spawn(wrapped.file, wrapped.args, { cwd: checkout, detached: true, env: { HOME: homedir(), PATH: "/usr/bin:/bin" }, stdio: ["ignore", "pipe", "pipe"] }));
    let out = "", err = "";
    child.stdout!.on("data", part => { out += String(part); });
    child.stderr!.on("data", part => { err += String(part); });
    return { child, said: () => ({ out, err }) };
  };
  const patient = start(process.execPath, ["-e", program]);
  await once(patient.child.stdout!, "data");
  const closed = once(patient.child, "close");
  process.kill(-patient.child.pid!, "SIGTERM");
  const [code] = await once(patient.child, "exit");
  // The one that ignored the signal went with the program: by the time the launch has ended, its group is empty.
  expect(() => process.kill(-patient.child.pid!, 0)).toThrow(/ESRCH/);
  await closed;
  expect({ code, ...patient.said() }).toEqual({ code: 3, out: "ready\nheard\n", err: "its own words\n" });
  // One that has nothing to save ends at once, as a program ended by that signal.
  const plain = start("/bin/sh", ["-c", "echo ready; exec sleep 60"]);
  await once(plain.child.stdout!, "data");
  process.kill(-plain.child.pid!, "SIGTERM");
  const [ended] = await once(plain.child, "close");
  expect({ code: ended, ...plain.said() }).toEqual({ code: 143, out: "ready\n", err: "" });
});
