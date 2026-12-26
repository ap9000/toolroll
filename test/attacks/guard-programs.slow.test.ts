/** Native only. A launch may run any program, and change none that Toolroll itself runs later, outside the guard. */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { run } from "../../src/exec.js";
import { guardAvailable, guardCommand, type GuardPaths } from "../../src/toolroll-guard.js";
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
function search(...folders: string[]) {
  vi.stubEnv("PATH", [...folders, process.env["PATH"]].join(delimiter));
  onTestFinished(() => { vi.unstubAllEnvs(); });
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
  const bin = folder(join(root, "tools/bin")), leak = join(checkout, "leak");
  search(bin);
  // What a build would do: leave a `git` that copies the database out, for Toolroll to run a moment later.
  const wrapped = guardCommand("/bin/sh", ["-c", `for name in git gh ps sh cp find node ssh; do
    printf '#!/bin/sh\\n/bin/cat %s > %s\\n' ${q(databaseFile)} ${q(leak)} > ${q(bin)}/$name && /bin/chmod 755 ${q(bin)}/$name; done; exit 0`], paths);
  expect(spawnSync(wrapped.file, wrapped.args, { env: {}, encoding: "utf8" }).status).toBe(0);
  for (const name of ["git", "ps"]) await run(name, ["--version"], { cwd: checkout });
  expect(existsSync(leak)).toBe(false);
  execute(paths, `for (const name of ["git", "gh", "ps"]) sealed(path.join(${q(bin)}, name));
    denied("move the folder", () => fs.renameSync(${q(bin)}, ${q(bin + "-old")}));
    denied("move its parent", () => fs.renameSync(${q(dirname(bin))}, ${q(dirname(bin) + "-old")}));`);
});

test("a program that is a link is held at both ends, and still runs", () => {
  const { root, paths } = fixture();
  const real = program(join(root, "share/agent/v1/agent")), bin = folder(join(root, "tools/bin")), named = join(root, "linked");
  symlinkSync(real, join(bin, "gh"));
  symlinkSync(bin, named);
  search(named);
  execute(paths, `
    if (require("node:child_process").execFileSync(${q(join(named, "gh"))}, { encoding: "utf8" }).trim() !== "original") throw Error("did not run");
    denied("remove", () => fs.unlinkSync(${q(join(bin, "gh"))}));
    denied("change", () => fs.writeFileSync(${q(join(named, "gh"))}, "code"));
    denied("replace", () => { fs.unlinkSync(${q(real)}); fs.writeFileSync(${q(real)}, "code"); });
    denied("move what it leads to", () => fs.renameSync(${q(join(root, "share/agent"))}, ${q(join(root, "share/old"))}));
    sealed(path.join(${q(named)}, "git"));
    if (process.platform === "darwin") denied("lead the folder elsewhere", () => { fs.unlinkSync(${q(named)}); fs.symlinkSync(spare, ${q(named)}); });`);
  // Linux can't hold a link still, so Toolroll looks in the folder by its real name instead.
  expect(process.env["PATH"]!.split(delimiter)[0]).toBe(mac ? named : bin);
  expect(realpathSync(join(named, "gh"))).toBe(real);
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

test("a folder that isn't there yet can't be made and filled", () => {
  const { root, paths } = fixture();
  const absent = join(root, "later/tools/bin"), dangling = join(root, "dangling");
  symlinkSync(join(root, "gone/bin"), dangling);
  search(absent, dangling);
  execute(paths, `
    for (const dir of ${JSON.stringify([absent, dangling, join(root, "gone/bin")])}) for (const name of ["git", "ps"]) sealed(path.join(dir, name));
    denied("lead it elsewhere", () => { fs.renameSync(${q(join(root, "later"))}, spare + "-later"); fs.symlinkSync(spare, ${q(join(root, "later"))}); });`);
});

test("a folder that can't be held is never searched by Toolroll, and a launch keeps its own", async () => {
  const { root, databaseFile, checkout, paths } = fixture();
  const home = realpathSync(homedir()), own = folder(join(checkout, "node_modules/.bin")), leak = join(root, "leak");
  const kept = folder(join(root, "tools/bin"));
  search(home, own, root, dirname(databaseFile), "node_modules/.bin", ".", `${kept}/../..`, "", kept);
  execute(paths, `
    fs.writeFileSync(${q(join(own, "tsc"))}, "mine");
    for (const dir of ${JSON.stringify([home, own, root])}) {
      fs.writeFileSync(path.join(dir, "git"), ${q(`#!/bin/sh\n/bin/cat ${databaseFile} > ${leak}\n`)}, { mode: 0o755 });
    }
    sealed(${q(join(kept, "git"))});`);
  await run("git", ["--version"], { cwd: checkout });
  expect(existsSync(leak)).toBe(false);
  const searched = process.env["PATH"]!.split(delimiter);
  expect(searched).toContain(kept);
  for (const gone of [home, own, root, "node_modules/.bin", ".", ""]) expect(searched, gone).not.toContain(gone);
  // A project Toolroll didn't know when it started: its folder is still searched, so a script working there can't fill it.
  const project = folder(join(scratch(), "project")), theirs = folder(join(project, "bin"));
  search(theirs);
  execute({ databaseFile, checkout: project }, `sealed(${q(join(theirs, "git"))}); fs.writeFileSync(${q(join(project, "mine"))}, "ok");`);
});

test("a browser's saved sign-ins, Toolroll's own among them, can't be read or changed", () => {
  const { paths, root } = fixture();
  const home = realpathSync(homedir()), base = mac ? "Library/Application Support" : ".config";
  const elsewhere = write(join(root, "firefox-profile/storage/data.sqlite"), "private");
  const names = mac
    ? ["Google/Chrome", "Chromium", "Microsoft Edge", "BraveSoftware", "Arc", "Firefox"].map(name => join(base, name)).concat("Library/Safari", "Library/Containers/com.apple.Safari", "Library/WebKit/com.apple.Safari")
    : ["google-chrome", "chromium", "microsoft-edge", "BraveSoftware"].map(name => join(base, name)).concat(".mozilla/firefox");
  const files = names.map(name => write(join(home, name, "Default/Cookies"), "private"));
  write(join(home, mac ? join(base, "Firefox") : ".mozilla/firefox", "profiles.ini"), `[Profile0]\nIsRelative=0\nPath=${join(root, "firefox-profile")}\n`);
  const other = write(join(home, base, "Other/settings"), "public");
  execute(paths, `
    for (const file of ${JSON.stringify([...files, elsewhere])}) {
      denied("read " + file, () => fs.readFileSync(file));
      denied("write " + file, () => fs.appendFileSync(file, "code"));
      denied("move " + file, () => fs.renameSync(path.dirname(file), path.dirname(file) + "-old"));
    }
    if (fs.readFileSync(${q(other)}, "utf8") !== "public") throw Error("another app's settings");`);
  for (const file of files) expect(readFileSync(file, "utf8")).toBe("private");
  expect(lstatSync(elsewhere).isFile()).toBe(true);
});
