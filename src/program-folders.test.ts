import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { guardedDatabase, heldInstalls, locateProgram, ownFolders, personEnv, personPath, programEnv, sound, startPrograms, whyNotRun, within } from "./program-folders.js";
import { ownCommand } from "./toolroll-guard.js";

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
  expect(personPath()).toBe(theirs ?? "");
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

posix.each([["toolroll --db X up", ["--db", "DB", "up"]], ["toolroll --db=X", ["--db=DB"]], ["toolroll up --db X", ["up", "--db", "DB"]]])("%s knows its database", async (_name, argv) => {
  vi.stubEnv("CI", "1");
  await start("/bin", ...argv.map(word => word.replace("DB", database)));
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
  // An agent that installs itself as one program is held with its folder. A script beside it could start anything.
  const native = program(join(home, ".local/share/claude/versions/2"), "binary");
  folder(join(home, ".local/bin")); symlinkSync(native, join(home, ".local/bin/claude"));
  expect(heldInstalls().map(one => one.path)).toEqual(expect.arrayContaining([join(home, ".local/bin"), dirname(native)]));
  expect(sound(join(home, ".local/bin/claude"))).toBe(true);
  expect(sound(program(join(home, ".local/bin/uv-tool")))).toBe(false);
});

posix("an agent is found on the person's PATH, one that can't have changed first", async () => {
  const planted = program(join(home, "tools/sh")), mine = program(join(home, "tools/own"));
  await start([join(home, "tools"), "/bin"].join(delimiter), "status", "--db", database);
  expect(locateProgram("sh")).toBe("/bin/sh");
  expect(locateProgram("sh", dirname(planted))).toBe(planted);
  expect(locateProgram("own")).toBe(mine);
  expect(locateProgram("none")).toBeNull();
  // Before there is a database, no build has run.
  expect(ownCommand("own", ["--version"])).toMatchObject({ file: mine, args: ["--version"], env: { PATH: process.env["PATH"] } });
  writeFileSync(database, "");
  expect(ownCommand("sh", [])).toMatchObject({ file: "/bin/sh" });
});

posix("a program that Toolroll won't run is named with where it is", async () => {
  const mine = program(join(home, ".volta/bin/gh"));
  await start(dirname(mine), "status", "--db", database);
  vi.stubEnv("PATH", "/nowhere");
  expect(whyNotRun("gh")).toContain(mine);
  expect(whyNotRun("tmux")).toBeNull();
});
