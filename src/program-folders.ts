/**
 * Toolroll runs some programs itself, outside the guard: git, gh, npm, ps. One a build had planted would have Toolroll's
 * own access, so Toolroll looks only in a short list of folders no build can change, whatever the person's PATH says:
 * the system's, a Homebrew and the running Node, the last two held read-only in every launch (toolroll-guard.ts).
 *
 * The person's whole PATH is kept beside it for what runs inside the guard. An agent always does, even when Toolroll
 * starts it for itself (toolroll-guard.ts ownCommand): its settings and tools are a build's to write.
 */
import { accessSync, constants, lstatSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { databasePath, TELEGRAM_TOKEN_ENVS } from "./names.js";
import { withoutProtectedEnv } from "./protected-storage.js";
import { namesOf, resolvedPath } from "./startup-files.js";

const PERSON_PATH = "TOOLROLL_PERSON_PATH";
/** The database this process works for, by which a launch that names none is guarded. */
const GUARD_DB = "TOOLROLL_GUARD_DB";
export const guardedDatabase = (): string => process.env[GUARD_DB] ?? databasePath(process.env, homedir());
/** A folder for what Toolroll downloads for itself: a build can change what lies in npm's and cargo's own. */
export const ownCache = (name: string): string => join(dirname(guardedDatabase()), "downloads", name);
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

/** `env`'s PATH as the person's: where it holds Toolroll's own list, theirs instead. An empty one would mean the current
 * folder, so whoever has none gets Toolroll's. */
export function personPath(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const own = process.env["PATH"], theirs = process.env[PERSON_PATH], path = env["PATH"] ?? "";
  if (theirs === undefined || !own || path !== own && !path.endsWith(delimiter + own)) return path;
  return path.slice(0, path.length - own.length) + (foldersOf(theirs).length === 0 ? own : theirs);
}
const OWN_SECRET = /^TOOLROLL_(?:REMOTE_TOKEN|SESSION_SECRET)$/;
const AGY_FILE_STORAGE_OVERRIDE = /^AGY_(?:CLI|ACP)_FORCE_FILE(?:_TOKEN)?_STORAGE$/;
/** The environment of every program inside the guard, whoever starts it: with the person's PATH, so it finds each tool
 * they have, and without a token of Toolroll's, a chat or vault variable, or what makes a program load other code. */
export function personEnv<T extends Record<string, string | undefined>>(env: T): T {
  const kept = Object.entries(withoutProtectedEnv(env)).filter(([name]) => name !== PERSON_PATH && name !== GUARD_DB && !TELEGRAM_TOKEN_ENVS.includes(name) && !OWN_SECRET.test(name) && !AGY_FILE_STORAGE_OVERRIDE.test(name) && !/^(?:LD_|DYLD_|BASH_FUNC_|SHELLOPTS$)/.test(name));
  return { ...Object.fromEntries(kept), ...(env["PATH"] === undefined ? {} : { PATH: personPath(env) }) } as unknown as T;
}

/** What root may write and every launch of root's leaves alone: the system itself, which anyone else can't write. */
export const ROOT_FOLDERS: readonly string[] = process.platform === "darwin" ? ["/private/etc", "/Library"]
  : ["/etc", "/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32", "/boot", "/nix", "/snap", "/var/spool"];
const isRoot = () => process.getuid!() === 0;

/** Whether the person, and so a launch, can change what `path` is. */
function changeable(path: string): boolean {
  const me = process.getuid!();
  if (isRoot() && ROOT_FOLDERS.some(root => within(path, root))) return false;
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

/** Where a Homebrew is. Root in a Linux container could make one appear, which only root would then have made. */
const BREWS: readonly string[] = process.platform === "darwin" ? ["/opt/homebrew", "/usr/local"] : ["/usr/local", ...(process.getuid?.() === 0 ? [] : ["/home/linuxbrew/.linuxbrew"])];

/** The Mac browsers Toolroll starts outside the guard. The person's account can replace such an app, so no launch may. */
export const BROWSER_APPS: readonly string[] = ["Google Chrome", "Brave Browser", "Chromium", "Microsoft Edge"].map(name => `/Applications/${name}.app`);

/** What every launch leaves as it is: whatever Toolroll's own PATH leads to that the person's account could change. */
export function heldInstalls(brews = BREWS, path = process.env["PATH"]): Install[] {
  const home = resolvedPath(homedir()), found: Install[] = process.platform === "darwin" ? BROWSER_APPS.map(path => ({ path, open: [] })) : [];
  const add = (one: Install) => { if (!found.some(held => holds(held, one.path))) found.push(one); };
  // Under /usr/local only the folders Homebrew made are the person's.
  for (const root of brews.map(real)) if (root !== null && [root, join(root, "bin")].some(changeable)) add({ path: root, open: [join(root, "var")] });
  for (const folder of distinct([dirname(process.execPath), ...foldersOf(path), ...developer()].map(real).filter((path): path is string => path !== null))) {
    if (changeable(folder)) installOf(folder, home).forEach(add);
  }
  // A Mac can keep a folder from appearing, too.
  if (isRoot() && process.platform === "darwin") [...ROOT_FOLDERS, ...brews].forEach(path => add({ path, open: [join(path, "var")] }));
  return found;
}

/** A version manager, wherever it is installed from: run as git or npm, it starts what its folder in the home folder says. */
const STAND_IN = /\/(?:Cellar|node_modules)\/(?:volta|asdf|mise|rustup|proto|corepack)\//;
/** Whether nothing a build can write is on the way to `path`, whether or not it is there. */
function settled(path: string, installs: readonly Install[]): boolean {
  return namesOf(resolve(path)).every(name => !STAND_IN.test(name) && (installs.some(one => holds(one, name)) || !changeable(name)));
}
/** Whether `path` is a program no build can have changed: every link on the way to it, and what it runs from. */
export const sound = (path: string): boolean => {
  try { return statSync(path).isFile() && settled(path, heldInstalls()); } catch { return false; }
};

/** On a Mac, /usr/bin/git and its like only look up the real one, by a list kept in the temporary folder builds share. */
const developer = (): string[] => process.platform !== "darwin" ? []
  : ["/var/db/xcode_select_link", "/Applications/Xcode.app/Contents/Developer", "/Library/Developer/CommandLineTools"].map(root => join(root, "usr/bin")).filter(path => seen(join(path, "git"))).slice(0, 1);
const SYSTEM = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
/** The programs Toolroll starts by name. A folder where one leads somewhere a build can write isn't used. */
const BY_NAME = ["git", "gh", "node", "npm", "tmux"];

/** Toolroll's own PATH: real folders that are there, each one held or not the person's to change. */
export function ownFolders(brews = BREWS): string[] {
  // The person's PATH may still be in place, and nothing there is held once Toolroll has its own.
  const installs = heldInstalls(brews, "");
  const found = [dirname(process.execPath), ...brews.filter(root => seen(join(root, "bin/brew")) && seen(join(root, "Cellar"))).map(root => join(root, "bin")),
    // An administrator's own additions.
    "/usr/local/bin", "/usr/local/sbin", "/opt/local/bin", "/snap/bin", "/run/current-system/sw/bin", ...developer()].map(real)
    .filter((path): path is string => path !== null && settled(path, installs) && BY_NAME.map(name => join(path, name)).filter(seen).every(program => settled(program, installs)));
  return distinct([...found, ...SYSTEM.map(real).filter((path): path is string => path !== null)]);
}

/** Where a PATH finds `name`. */
export function locateProgram(name: string, path = personPath()): string | null {
  return foldersOf(path).map(folder => join(folder, name)).find(file => { try { accessSync(file, constants.X_OK); return statSync(file).isFile(); } catch { return false; } }) ?? null;
}
/** `name` from Toolroll's own folders, where no build can have put it: those it had when it started, if it has. */
export const ownProgram = (name: string): string | null =>
  (process.env[PERSON_PATH] === undefined ? ownFolders() : foldersOf(process.env["PATH"])).map(folder => join(folder, name)).find(sound) ?? null;

/**
 * What npm is told when Toolroll runs it outside the guard, with a folder of its own for downloads and to start in. It
 * still reads the person's `~/.npmrc`, which no launch can write: their company's registry, sign-in and proxy. Not the
 * settings of a prefix that they moved into their home folder, nor a program or code to load that any of them names.
 */
export function npmSettings(npm: string): string[] {
  const own = join(dirname(dirname(npm)), "etc/npmrc"), system = "/etc/npmrc";
  return [`--globalconfig=${!seen(own) && seen(system) ? system : own}`, "--script-shell=/bin/sh", "--node-options=", "--git=git"];
}

/** Why Toolroll says it doesn't have a program that the person does. */
export function whyNotRun(name: string): string | null {
  if (locateProgram(name, process.env["PATH"]) !== null) return null;
  const since = ownFolders().map(folder => join(folder, name)).find(sound);
  if (since !== undefined) return `Toolroll found ${name} at ${since}, installed since it started. Restart Toolroll to use it.`;
  const found = locateProgram(name);
  return found === null ? null : `Toolroll doesn’t run the ${name} at ${found}, where a build could change it. Install ${name} with Homebrew or your system’s package manager.`;
}

/** Once per process, before it runs anything. */
export async function startPrograms(argv: readonly string[]): Promise<void> {
  if (process.platform === "win32") return;
  const valueOf = (flag: string) => { const at = argv.findIndex(word => word === flag || word.startsWith(flag + "=")); return at < 0 ? undefined : argv[at] === flag ? argv[at + 1] : argv[at]!.slice(flag.length + 1); };
  const verb = argv.find((word, at) => !word.startsWith("-") && !["--db", "--state"].includes(argv[at - 1] ?? "")) ?? "up";
  const service = ["watch", "serve", "up"].includes(verb), state = service ? valueOf("--state") : undefined;
  process.env[GUARD_DB] = resolve(valueOf("--db") || (state ? join(state, "orders.db") : guardedDatabase()));
  // A throwaway world's own stand-ins are all it may find (scripts/isolated-env.mjs).
  if (process.env["TOOLROLL_PATH_AS_GIVEN"] === "1") return;
  // A helper process has no folder that the one starting it hadn't.
  const given = process.env[PERSON_PATH] === undefined ? null : [...foldersOf(process.env["PATH"]), dirname(process.execPath), ...SYSTEM].map(real);
  process.env[PERSON_PATH] ??= process.env["PATH"] ?? "";
  process.env["PATH"] = ownFolders().filter(folder => given === null || given.includes(folder)).join(delimiter);
  if (!service) return;
  const theirs = { ...process.env, PATH: process.env[PERSON_PATH] };
  void (await import("./shell-path.js")).addShellPath(theirs).then(() => { process.env[PERSON_PATH] = theirs.PATH; });
}

/** PATH resolution to ONE absolute realpath — the path the probe runs and
 * the path the gateway spawns (v3 B3: no second resolution). `path`: the
 * PATH searched (agent-detect.ts passes its own; the process's by default). */
export function resolveExecutable(binary: string, path: string = personPath()): string | null {
  const file = binary.includes("/") ? binary : locateProgram(binary, path);
  if (file === null) return null;
  try { accessSync(file, constants.X_OK); return realpathSync(file); } catch { return null; }
}
