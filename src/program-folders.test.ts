import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { heldPrograms, notedFolders, settleProgramPath, startPrograms } from "./program-folders.js";
import { openStore } from "./store.js";

const posix = test.skipIf(process.platform === "win32");
let root: string, home: string, state: string;
const folder = (path: string) => { mkdirSync(path, { recursive: true }); return path; };
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "so-programs-")));
  home = folder(join(root, "home"));
  state = folder(join(root, "state"));
  vi.stubEnv("HOME", home);
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });
const settled = (path: string, projects: string[] = [], cwd?: string) => {
  const env: NodeJS.ProcessEnv = { PATH: path };
  settleProgramPath(env, { home, state, projects, ...(cwd === undefined ? {} : { cwd }) });
  return env["PATH"];
};

posix("a folder a build can write is dropped from the PATH, and the person's own tools stay, in order", () => {
  const project = folder(join(home, "work/shop")), linked = join(root, "linked");
  folder(join(project, ".git"));
  symlinkSync(folder(join(project, "bin")), linked);
  const named = join(root, "named");
  symlinkSync(folder(join(root, "tools")), named);
  expect(settled(named)).toBe(process.platform === "linux" ? join(root, "tools") : named);
  const kept = [join(home, ".nvm/versions/node/v24/bin"), join(home, ".config/yarn/global/node_modules/.bin"), join(home, "missing/bin"), "/usr/bin", "/bin"];
  const dropped = ["", ".", "node_modules/.bin", `${home}/x/../work`, home, root, "/", join(home, "work"), project, join(project, "bin"), linked,
    join(project, "sub/node_modules/.bin"), join(home, "node_modules/.bin"), state, tmpdir()];
  expect(settled([dropped[0], kept[0], ...dropped.slice(1, 8), kept[1], kept[2], ...dropped.slice(8), kept[3], kept[4]].join(delimiter), [project])).toBe(kept.join(delimiter));
  // Even before Toolroll knows the project: npx puts these first.
  expect(settled(`${join(root, "new/node_modules/.bin")}${delimiter}/bin`, [], folder(join(root, "new/app")))).toBe("/bin");
  // An empty PATH means the current folder.
  expect(settled(".")).toBe(`/usr/bin${delimiter}/bin`);
});

posix("a home folder kept in Git keeps its tools", () => {
  folder(join(home, ".git"));
  expect(settled(join(home, ".cargo/bin"), [home])).toBe(join(home, ".cargo/bin"));
});

posix("a started service writes down the folders it searches, and forgets one that is gone", async () => {
  const file = join(state, "orders.db"), project = folder(join(home, "shop")), store = openStore(file);
  store.upsertProject(project, "Shop", new Date());
  store.close();
  const tools = folder(join(home, "tools/bin")), old = folder(join(home, "old/bin")), more = folder(join(home, "more/bin"));
  vi.stubEnv("PATH", [join(project, "bin"), tools, old].join(delimiter));
  vi.stubEnv("TOOLROLL_PATH_AS_GIVEN", "1");
  await startPrograms(["status", "--db", file]);
  expect(process.env["PATH"]).toBe([tools, old].join(delimiter));
  expect(notedFolders(state)).toBeNull();
  await startPrograms(["up", `--db=${file}`]);
  expect(notedFolders(state)).toEqual([tools, old]);
  expect(statSync(join(state, "program-folders")).mode & 0o777).toBe(0o600);
  rmSync(old, { recursive: true });
  vi.stubEnv("PATH", more);
  await startPrograms(["watch", "--db", file]);
  expect(readFileSync(join(state, "program-folders"), "utf8")).toBe(`${tools}\n${more}\n`);
});

posix("every folder a launch must not change is found, and the ones it works in are left", () => {
  const bin = folder(join(home, "tools/bin")), agent = folder(join(home, "share/agent")), modules = folder(join(home, "packages/node_modules/cli"));
  writeFileSync(join(agent, "run"), ""); writeFileSync(join(modules, "cli.js"), "");
  symlinkSync(join(agent, "run"), join(bin, "agent"));
  symlinkSync(join(modules, "cli.js"), join(bin, "cli"));
  const pnpm = folder(join(home, "data/pnpm")), work = folder(join(home, "work"));
  const { programs } = heldPrograms([bin, pnpm, folder(join(work, "bin"))], home, path => path === home || path.startsWith(work));
  const at = (path: string) => programs.find(one => one.path === path);
  expect(at(bin)).toEqual({ path: bin, open: null });
  expect(at(join(agent, "run"))).toBeDefined();
  expect(at(join(home, "packages/node_modules"))).toBeDefined();
  // pnpm adds the packages an ordinary install downloads beside its commands.
  expect(at(pnpm)).toEqual({ path: pnpm, open: join(pnpm, "store") });
  expect(programs.some(one => one.path.startsWith(work))).toBe(false);
});
