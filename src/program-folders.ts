/**
 * Toolroll runs some programs itself, outside the guard: git, gh, npm, ps. One a build had planted would have Toolroll's
 * own access, so Toolroll looks only in a short list of folders no build can change, whatever the person's PATH says:
 * the system's, a Homebrew and the running Node, the last two held read-only in every launch (toolroll-guard.ts).
 *
 * The person's whole PATH is kept beside it for what runs inside the guard. A program found only there, an agent's
 * most often, is started inside the guard too (toolroll-guard.ts ownCommand), or not at all.
 */
import { accessSync, closeSync, constants, lstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { namesOf, resolvedPath } from "./startup-files.js";

const PERSON_PATH = "TOOLROLL_PERSON_PATH";
/** The database this process works for, by which a launch that names none is guarded. */
const GUARD_DB = "TOOLROLL_GUARD_DB";
export const guardedDatabase = (): string | null => process.env[GUARD_DB] ?? null;
/** What a helper process of Toolroll's needs of this one's, when it isn't given the whole environment. */
export const programEnv = (): Record<string, string> =>
  Object.fromEntries([PERSON_PATH, GUARD_DB].flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]!]]));

export const within = (path: string, root: string) => path === root || path.startsWith(root === sep ? root : root + sep);
const seen = (path: string) => { try { return lstatSync(path, { throwIfNoEntry: false }); } catch { return undefined; } };
const parents = (path: string) => {
  const result: string[] = [];
  for (let part = dirname(path); part !== dirname(part); part = dirname(part)) result.unshift(part);
  return result;
};
const distinct = (paths: string[]) => [...new Set(paths)];
const real = (path: string) => { try { return realpathSync.native(path); } catch { return null; } };
const foldersOf = (path: string | undefined) => (path ?? "").split(delimiter).filter(one => isAbsolute(one));

/** `env`'s PATH as the person's: where it holds Toolroll's own list, theirs instead. */
export function personPath(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const own = process.env["PATH"], theirs = process.env[PERSON_PATH], path = env["PATH"] ?? "";
  if (theirs === undefined || !own || path !== own && !path.endsWith(delimiter + own)) return path;
  return path.slice(0, path.length - own.length) + theirs;
}
/** What the environment of a program that runs outside the guard takes over: Toolroll's own PATH, once it has one. */
export const ownPath = (): Record<string, string> => process.env[PERSON_PATH] === undefined ? {} : { PATH: process.env["PATH"] ?? "" };
/** The environment of a program inside the guard: with the person's PATH, so it finds every tool they have. */
export function personEnv<T extends Record<string, string | undefined>>(env: T): T {
  const { [PERSON_PATH]: _path, [GUARD_DB]: _database, ...rest } = env;
  return { ...rest, ...(env["PATH"] === undefined ? {} : { PATH: personPath(env) }) } as unknown as T;
}

/** Whether the person, and so a launch, can change what `path` is. */
function changeable(path: string): boolean {
  const me = process.getuid!();
  return [...parents(path), path].some(part => {
    const stat = seen(part);
    if (stat === undefined) return false;
    if (stat.uid === me) return true;
    try { if (!stat.isSymbolicLink()) { accessSync(part, constants.W_OK); return true; } } catch { /* not this one */ }
    return false;
  });
}

/** Folders held whole, but for the data in `open`. */
export type Install = { path: string; open: string[] };
const holds = (one: Install, path: string) => within(path, one.path) && !one.open.some(open => within(path, open));

/** Everything the programs in `bin` run from: their app, their Homebrew, the Node install around them, or the folder. */
function installOf(bin: string, home: string): Install[] {
  const up = [...parents(bin), bin], root = dirname(bin);
  const app = up.find(path => path.endsWith(".app"));
  if (app !== undefined) return [{ path: app, open: [] }];
  const brew = up.find(path => seen(join(path, "Cellar"))?.isDirectory() && seen(join(path, "bin/brew")));
  if (brew !== undefined) return [{ path: brew, open: [join(brew, "var")] }];
  // An administrator's own account can change all of the system's folder.
  if (within(bin, "/usr")) return [{ path: "/usr", open: [] }];
  if (basename(bin) !== "bin" || !seen(join(root, "lib/node_modules"))) return [{ path: bin, open: [] }];
  // A Node unpacked over a folder that holds other things: only its own parts of it.
  return within(home, root) || root === join(home, ".local") ? [bin, join(root, "lib/node_modules")].map(path => ({ path, open: [] })) : [{ path: root, open: [] }];
}

/** What every launch leaves as it is: whatever Toolroll's own PATH leads to that the person's account could change, and
 * the agents that install themselves as one program in a folder of their own. */
export function heldInstalls(): Install[] {
  const home = resolvedPath(homedir()), found: Install[] = [];
  const add = (one: Install) => { if (!found.some(held => holds(held, one.path))) found.push(one); };
  const folders = [dirname(process.execPath), ...foldersOf(process.env["PATH"]),
    // `git` on a Mac runs from the developer folder this link names.
    ...(process.platform === "darwin" ? ["/var/db/xcode_select_link"] : [])];
  for (const folder of distinct(folders.map(real).filter((path): path is string => path !== null))) {
    if (changeable(folder)) installOf(folder, home).forEach(add);
  }
  for (const agent of ["claude", "cursor-agent"]) {
    const versions = join(home, ".local/share", agent, "versions");
    if (real(versions) === versions && real(join(home, ".local/bin")) === join(home, ".local/bin")) [join(home, ".local/bin"), versions].forEach(path => add({ path, open: [] }));
  }
  return found;
}

const script = (path: string): boolean => {
  const file = openSync(path, "r");
  try { const head = Buffer.alloc(2); return readSync(file, head, 0, 2, 0) === 2 && head.toString("latin1") === "#!"; } finally { closeSync(file); }
};
/** Whether `path` is a program no build can have changed: every link on the way to it, and what it runs from. A version
 * manager's stand-in, which starts whatever its own folder names, never is. */
export function sound(path: string, installs: readonly Install[] = heldInstalls()): boolean {
  try {
    const names = namesOf(resolve(path)), program = names.at(-1)!, local = join(resolvedPath(homedir()), ".local") + sep;
    return statSync(program).isFile() && names.every(name => installs.some(one => holds(one, name)) || !changeable(name))
      && !/\/(?:Cellar|node_modules)\/(?:volta|asdf|mise|rustup|proto|corepack)\//.test(program)
      && !(program.startsWith(local) && !program.includes("/node_modules/") && script(program));
  } catch { return false; }
}

const SYSTEM = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
/** The programs Toolroll starts by name. A folder where one leads somewhere a build can write isn't used. */
const BY_NAME = ["git", "gh", "node", "npm", "tmux"];

/** Toolroll's own PATH: real folders that are there, each one held or not the person's to change. */
export function ownFolders(): string[] {
  const node = dirname(realpathSync.native(process.execPath)), home = resolvedPath(homedir());
  const brews = ["/opt/homebrew", "/usr/local", ...(process.platform === "darwin" ? [] : ["/home/linuxbrew/.linuxbrew"])].filter(root => seen(join(root, "bin/brew")) && seen(join(root, "Cellar")));
  const settled = [node, ...brews.map(root => join(root, "bin")),
    // An administrator's own additions.
    "/usr/local/bin", "/usr/local/sbin", "/opt/local/bin", "/snap/bin", "/run/current-system/sw/bin"].map(real).filter((path): path is string => path !== null)
    .filter(folder => {
      const installs = folder === node || brews.some(root => within(folder, real(root)!)) ? installOf(folder, home) : [];
      return (installs.length > 0 || !changeable(folder)) && BY_NAME.map(name => join(folder, name)).filter(seen).every(path => sound(path, installs));
    });
  return distinct([...settled, ...SYSTEM.map(real).filter((path): path is string => path !== null)]);
}

/** Where the person's PATH finds `name`: the first place no build can have changed, or else the first. */
export function locateProgram(name: string, path = personPath()): string | null {
  const found = foldersOf(path).map(folder => join(folder, name)).filter(file => { try { accessSync(file, constants.X_OK); return statSync(file).isFile(); } catch { return false; } });
  if (found.length < 2) return found[0] ?? null;
  const installs = heldInstalls();
  return found.find(file => sound(file, installs)) ?? found[0]!;
}

/** Why Toolroll says it doesn't have a program that the person does. */
export function whyNotRun(name: string): string | null {
  if (locateProgram(name, process.env["PATH"]) !== null) return null;
  const found = locateProgram(name);
  return found === null ? null : `Toolroll doesn’t run the ${name} at ${found}, where a build could change it. Install ${name} with Homebrew or your system’s package manager.`;
}

/** Once per process, before it runs anything. */
export async function startPrograms(argv: readonly string[]): Promise<void> {
  if (process.platform === "win32") return;
  const named = argv.findIndex(word => word === "--db" || word.startsWith("--db="));
  const flag = named < 0 ? undefined : argv[named] === "--db" ? argv[named + 1] : argv[named]!.slice("--db=".length);
  const verb = argv.find((word, at) => !word.startsWith("-") && argv[at - 1] !== "--db") ?? "up";
  process.env[GUARD_DB] = resolve(flag || process.env[GUARD_DB] || (await import("./store.js")).databasePath(process.env, homedir()));
  // A throwaway world's own stand-ins are all it may find (scripts/isolated-env.mjs).
  if (process.env["TOOLROLL_PATH_AS_GIVEN"] === "1") return;
  process.env[PERSON_PATH] ??= process.env["PATH"] ?? "";
  process.env["PATH"] = ownFolders().join(delimiter);
  if (!["watch", "serve", "up"].includes(verb)) return;
  const theirs = { ...process.env, PATH: process.env[PERSON_PATH] };
  void (await import("./shell-path.js")).addShellPath(theirs).then(() => { process.env[PERSON_PATH] = theirs.PATH; });
}
