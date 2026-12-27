import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { guardedDatabase, heldInstalls, locateProgram, ownFolders, ownProgram, personEnv, personPath, programEnv, sound, startPrograms, whyNotRun, within } from "./program-folders.js";

const posix = test.skipIf(process.platform === "win32");
let root: string, home: string, database: string, before: NodeJS.ProcessEnv;
const folder = (path: string) => { mkdirSync(path, { recursive: true }); return path; };
const program = (path: string, text = "#!/bin/sh\n") => { folder(dirname(path)); writeFileSync(path, text); chmodSync(path, 0o755); return path; };
beforeEach(() => {
  before = { ...process.env };
  root = realpathSync(mkdtempSync(join(tmpdir(), "so-programs-")));
  home = folder(join(root, "home"));
  database = join(root, "orders.db");
  vi.stubEnv("HOME", home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const name of Object.keys(process.env)) delete process.env[name];
  Object.assign(process.env, before);
  rmSync(root, { recursive: true, force: true });
});
const start = async (path: string | undefined, ...argv: string[]) => {
  if (path === undefined) delete process.env["PATH"]; else process.env["PATH"] = path;
  await startPrograms(argv);
};

posix.each([["the person's folders", "HOME/bin:HOME/.volta/bin:.:"], ["nothing", ""], ["no PATH at all", undefined]])("Toolroll's own PATH is the same short list, given %s", async (_name, path) => {
  const theirs = path?.replaceAll("HOME", folder(home));
  await start(theirs, "status", "--db", database);
  const own = process.env["PATH"]!.split(delimiter);
  expect(own).toEqual(ownFolders());
  expect(own).toContain(dirname(realpathSync(process.execPath)));
  expect(own).toContain(realpathSync("/usr/bin"));
  for (const one of own) expect(realpathSync(one)).toBe(one);
  expect(own.some(one => within(one, root))).toBe(false);
  // An empty entry would mean the current folder, so nobody's launches get an empty PATH.
  expect(personPath()).toBe(theirs === undefined || theirs === "" ? process.env["PATH"] : theirs);
});

posix("what runs inside the guard has the person's PATH, and Toolroll's own names nowhere", async () => {
  const theirs = join(home, "tools/bin");
  await start(theirs, "status", `--db=${database}`);
  const own = process.env["PATH"]!;
  expect(personEnv({ ...process.env })).toMatchObject({ PATH: theirs });
  // What a caller put ahead of it stays there, and a PATH of its own is left as it is.
  expect(personEnv({ PATH: `/first${delimiter}${own}`, ...programEnv() })).toEqual({ PATH: `/first${delimiter}${theirs}` });
  expect(personPath({ PATH: "/only" })).toBe("/only");
  expect(personEnv({ HOME: home })).toEqual({ HOME: home });
});

posix.each([["toolroll --db X up", ["--db", "DB", "up"]], ["toolroll --db=X", ["--db=DB"]], ["toolroll up --db X", ["up", "--db", "DB"]], ["toolroll serve --state X", ["serve", "--state", "FOLDER"]]])("%s knows its database", async (_name, argv) => {
  vi.stubEnv("CI", "1");
  await start("/bin", ...argv.map(word => word.replace("DB", database).replace("FOLDER", root)));
  expect(guardedDatabase()).toBe(database);
  // Its helper processes are told, and one that names none keeps it.
  await startPrograms(["run-host"]);
  expect(guardedDatabase()).toBe(database);
  expect(personPath()).toBe("/bin");
});

posix("a throwaway test world keeps its PATH", async () => {
  vi.stubEnv("TOOLROLL_PATH_AS_GIVEN", "1");
  await start("/bin", "status", "--db", database);
  expect(process.env["PATH"]).toBe("/bin");
  expect(personPath()).toBe("/bin");
});

posix("a program is sound only where no build can change it or anything on the way to it", async () => {
  await start("", "status", "--db", database);
  expect(sound("/bin/sh")).toBe(true);
  expect(sound(realpathSync(process.execPath))).toBe(true);
  expect(sound(program(join(home, "tools/tool")))).toBe(false);
  // Its own link can be made to lead elsewhere, and so can one in the middle.
  symlinkSync("/bin/sh", join(home, "tools/sh")); symlinkSync("/bin", join(home, "middle"));
  expect(sound(join(home, "tools/sh"))).toBe(false);
  expect(sound(join(home, "middle/sh"))).toBe(false);
  symlinkSync(join(home, "round"), join(home, "round"));
  for (const gone of ["round", "round/sh", "none"]) expect(sound(join(home, gone))).toBe(false);
  // Whatever a build could have put there first: nothing in the person's own folders is Toolroll's to run.
  symlinkSync(program(join(home, ".local/share/claude/versions/2"), "binary"), join(folder(join(home, ".local/bin")), "claude"));
  expect(heldInstalls().filter(one => within(one.path, home))).toEqual([]);
  expect(sound(join(home, ".local/bin/claude"))).toBe(false);
});

posix("a program is found where the person's PATH finds it", async () => {
  const planted = program(join(home, "tools/sh")), mine = program(join(home, "tools/own"));
  await start([join(home, "tools"), "/bin"].join(delimiter), "status", "--db", database);
  expect(locateProgram("sh")).toBe(planted);
  expect(locateProgram("sh", ["/bin", dirname(planted)].join(delimiter))).toBe("/bin/sh");
  expect(locateProgram("own")).toBe(mine);
  expect(locateProgram("none")).toBeNull();
});

posix("a link that leads nowhere among Homebrew's programs doesn't cost the rest of them", async () => {
  await start("", "status", "--db", database);
  const brew = join(root, "brew"), bin = join(brew, "bin");
  folder(join(brew, "Cellar/git/1/bin")); program(join(bin, "brew")); program(join(brew, "Cellar/gh/1/bin/gh"));
  symlinkSync("../Cellar/gh/1/bin/gh", join(bin, "gh")); symlinkSync("../Cellar/git/0/bin/git", join(bin, "git"));
  expect(ownFolders([brew])).toContain(bin);
  // One that leads out of what is held could be made to lead to a program.
  unlinkSync(join(bin, "git")); symlinkSync(join(home, "gone/git"), join(bin, "git"));
  expect(ownFolders([brew])).not.toContain(bin);
  // Held from the start, or a build could put one there.
  expect(heldInstalls([folder(join(root, "later"))]).map(one => one.path)).toContain(join(root, "later"));
});

posix.each(["cargo", "npm"])("a version manager that Homebrew installed as %s isn't Toolroll's to run", async name => {
  const brew = join(root, "brew"), bin = join(brew, "bin"), manager = name === "cargo" ? "rustup" : "volta";
  program(join(bin, "brew")); program(join(brew, `Cellar/${name}/1/bin/${name}`)); program(join(brew, `Cellar/${manager}/1/bin/${manager}`));
  symlinkSync(`../Cellar/${name}/1/bin/${name}`, join(bin, name));
  vi.stubEnv("PATH", bin);
  expect(sound(join(bin, name))).toBe(true);
  // By its own link, and by one that leads through another.
  unlinkSync(join(bin, name)); symlinkSync(`../Cellar/${manager}/1/bin/${manager}`, join(bin, name));
  expect(sound(join(bin, name))).toBe(false);
  symlinkSync(`Cellar/${manager}`, join(brew, "opt")); unlinkSync(join(bin, name)); symlinkSync(`../opt/1/bin/${manager}`, join(bin, name));
  expect(sound(join(bin, name))).toBe(false);
  if (name === "npm") expect(ownFolders([brew])).not.toContain(bin);
});

posix("Toolroll's own folders are decided once, when it starts", async () => {
  const brew = join(root, "brew"), bin = join(brew, "bin"), theirs = join(home, "tools");
  // Nothing on the person's PATH counts: it isn't held once Toolroll has its own.
  program(join(bin, "brew")); folder(join(brew, "Cellar")); program(join(theirs, "gh")); symlinkSync(join(theirs, "gh"), join(bin, "gh"));
  vi.stubEnv("PATH", theirs);
  expect(ownFolders([brew])).not.toContain(bin);
  await start(bin, "status", "--db", database);
  const own = process.env["PATH"]!;
  expect(own.split(delimiter)).not.toContain(bin);
  expect(ownProgram("sh")).toBe(join(realpathSync("/bin"), "sh"));
  // As though every folder but one had appeared since.
  process.env["PATH"] = folder(join(root, "empty"));
  expect(ownProgram("sh")).toBeNull();
  expect(whyNotRun("sh")).toMatch(/^Toolroll found sh at \/.+Restart Toolroll/);
  // Nor does a helper process find one that the process starting it hadn't.
  const first = own.split(delimiter)[0]!;
  process.env["PATH"] = first;
  await startPrograms(["run-host"]);
  expect(process.env["PATH"]!.split(delimiter)).toEqual([...new Set([first, ...["/usr/bin", "/bin", "/usr/sbin", "/sbin"].map(path => realpathSync(path))])]);
});

test("only a test's setup can start a person's program without the guard", () => {
  const files = readdirSync("src", { recursive: true, encoding: "utf8" }).filter(name => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name));
  expect(files.filter(name => readFileSync(join("src", name), "utf8").includes("toolroll.test.unguarded"))).toEqual(["toolroll-guard.ts"]);
  expect(readFileSync("src/toolroll-guard.ts", "utf8").match(/UNGUARDED/g)).toHaveLength(2);
});

posix("a program that Toolroll won't run is named with where it is", async () => {
  const mine = program(join(home, ".volta/bin/their-tool"));
  await start(dirname(mine), "status", "--db", database);
  expect(whyNotRun("their-tool")).toContain(mine);
  expect(whyNotRun("no-such-tool")).toBeNull();
});
