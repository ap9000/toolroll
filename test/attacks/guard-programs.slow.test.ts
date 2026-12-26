/** Native only. A launch may run and change any program the person has, but none that Toolroll runs outside the guard. */
import { spawnSync } from "node:child_process";
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { reportedVersion } from "../../src/attest.js";
import { run } from "../../src/exec.js";
import { startPrograms } from "../../src/program-folders.js";
import { addShellPath } from "../../src/shell-path.js";
import { guardAvailable, guardCommand, ownCommand, type GuardPaths } from "../../src/toolroll-guard.js";
import { marker, q, useScratch, write } from "./harness.js";

const scratch = useScratch("programs");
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

test("an agent installed as one program is held at both ends of its link, and still runs", async () => {
  const { databaseFile, paths } = fixture();
  const home = realpathSync(homedir()), versions = join(home, ".local/share/claude/versions"), bin = join(home, ".local/bin");
  const real = join(versions, "2.0.0");
  folder(versions); folder(bin);
  copyFileSync(process.execPath, real, constants.COPYFILE_FICLONE); chmodSync(real, 0o755);
  symlinkSync(real, join(bin, "claude"));
  await person(databaseFile, bin);
  execute(paths, `
    if (require("node:child_process").execFileSync(${q(join(bin, "claude"))}, ["--version"], { encoding: "utf8" }).trim() !== process.version) throw Error("did not run");
    denied("remove", () => fs.unlinkSync(${q(join(bin, "claude"))}));
    denied("change", () => fs.writeFileSync(${q(join(bin, "claude"))}, "code"));
    denied("replace", () => { fs.unlinkSync(${q(real)}); fs.writeFileSync(${q(real)}, "code"); });
    denied("move what it leads to", () => fs.renameSync(${q(join(home, ".local/share/claude"))}, ${q(join(home, ".local/share/old"))}));
    for (const file of [${q(join(bin, "codex"))}, ${q(join(versions, "3.0.0"))}]) sealed(file);`);
  expect(await reportedVersion("claude")).toBe(process.version);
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
  const launch = ownCommand(process.execPath, ["-p", "process.cwd()"], { always: true });
  const ran = spawnSync(launch.file, launch.args, { cwd: dirname(databaseFile), env: { ...process.env, ...launch.env }, encoding: "utf8" });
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
