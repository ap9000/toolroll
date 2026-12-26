/**
 * Where Toolroll finds the programs it runs itself (git, gh, ps, tmux, npm…), outside the guard. A program a build
 * planted there would run with Toolroll's own access, so there are two rules:
 *  - a folder a launch can write (its checkout, the home folder, a relative name) is never searched by Toolroll;
 *  - every other folder is read-only inside every launch, with what its programs load (toolroll-guard.ts).
 */
import { accessSync, constants, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { namesOf, resolvedPath } from "./startup-files.js";

const within = (path: string, root: string) => path === root || path.startsWith(root === sep ? root : root + sep);
const seen = (path: string) => { try { return lstatSync(path, { throwIfNoEntry: false }); } catch { return undefined; } };
const parents = (path: string) => {
  const result: string[] = [];
  for (let part = dirname(path); part !== dirname(part); part = dirname(part)) result.unshift(part);
  return result;
};
const distinct = (paths: string[]) => [...new Set(paths)];

/** Places launches write, by their real paths. A PATH folder inside one of `projects`, or around any of them, is left out;
 * one inside `around` is not. */
export type Places = { home: string; state: string | null; projects: readonly string[]; around?: readonly string[]; cwd?: string };

/** Whether Toolroll may look for its own programs in this PATH entry. */
function searchable(entry: string, places: Places, shared: readonly string[]): boolean {
  if (!isAbsolute(entry) || entry.split(sep).includes("..") || /[\x00-\x1f\x7f]/.test(entry)) return false;
  let names: string[];
  try { names = namesOf(resolve(entry)); } catch { return false; }
  const { home, state, cwd } = places;
  // A project that is the home folder itself (kept in Git for its settings) holds the person's tools too.
  const projects = places.projects.filter(root => !within(home, root));
  const open = [home, ...shared, ...(state === null ? [] : [state]), ...projects, ...places.around ?? []];
  const checkedOut = (path: string, top: string) => [path, ...parents(path)].some(dir => dir !== top && !within(top, dir) && seen(join(dir, ".git")) !== undefined);
  return !names.some(name => {
    if (open.some(root => within(root, name)) || projects.some(root => within(name, root))) return true;
    if (state !== null && within(name, state) && checkedOut(name, state)) return true;
    // npm and npx put the current project's own commands first.
    if (!name.endsWith(`${sep}node_modules${sep}.bin`)) return false;
    const owner = dirname(dirname(name));
    return owner === home || cwd !== undefined && within(cwd, owner) || checkedOut(owner, home);
  });
}

/** Drop from `env`'s PATH what a launch can write, so nothing planted there is ever what Toolroll runs. Linux can't hold
 * a link still, so there a folder reached through one a launch could change goes by its real name. */
export function settleProgramPath(env: NodeJS.ProcessEnv, places: Places): void {
  const path = env["PATH"];
  if (path === undefined || process.platform === "win32") return;
  const shared = distinct([tmpdir(), "/tmp", "/var/tmp"].map(resolvedPath));
  const kept = path.split(delimiter).filter(entry => searchable(entry, places, shared)).map(entry => {
    const names = process.platform === "linux" ? namesOf(resolve(entry)) : [];
    return names.slice(0, -1).some(changeable) ? names.at(-1)! : entry;
  }).join(delimiter);
  // An empty PATH means the current folder.
  if (kept !== path) env["PATH"] = kept || ["/usr/bin", "/bin"].join(delimiter);
}

/** Places Toolroll and its Mac app also look, on the PATH or not. */
function usual(home: string): string[] {
  const mac = process.platform === "darwin";
  const list = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/local/sbin",
    // On a Mac /home is another system's, and asking it about a name takes a tenth of a second.
    ...(mac ? [] : ["/home/linuxbrew/.linuxbrew/bin"]),
    ...[".grok/bin", ".cargo/bin", ".npm-global/bin", ".volta/bin", ".bun/bin", ".asdf/shims", ".local/share/mise/shims", ".nvm/current/bin", ".nvm/versions/node",
      ...(mac ? ["Library/pnpm", "Library/Application Support/fnm/node-versions"] : [".local/share/fnm/node-versions"])].map(name => join(home, name)),
    // `git` on a Mac runs from the developer folder this link names.
    ...(mac ? ["/var/db/xcode_select_link"] : [])];
  return mac ? list : list.filter(path => seen(path) !== undefined);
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

/** A folder held whole, but for the data its services keep. */
export type Program = { path: string; open: string | null };

/** Everything a program in `folder` runs from: its app, its whole Homebrew, its whole Node install, or the folder itself. */
function whole(folder: string, home: string): Program {
  const up = parents(folder);
  const app = [...up, folder].find(path => path.endsWith(".app"));
  if (app !== undefined) return { path: app, open: null };
  const brew = up.find(path => !within(home, path) && seen(join(path, "Cellar"))?.isDirectory() && seen(join(path, "bin/brew")));
  if (brew !== undefined) return { path: brew, open: join(brew, "var") };
  const root = dirname(folder);
  if (basename(folder) === "bin" && root !== join(home, ".local") && !within(home, root) && seen(join(root, "lib/node_modules"))) return { path: root, open: join(root, "var") };
  // pnpm keeps downloaded packages beside its commands, and an ordinary install adds to them.
  return { path: folder, open: basename(folder) === "pnpm" ? join(folder, "store") : null };
}

const looked = new Map<string, { key: string; names: string[] }>();
/** The links in `folder` that lead out of the held folder around it. Homebrew has hundreds that don't, and what those
 * lead to is held already, so they are followed again only when the folder has changed. */
function leadingOut(folder: string, programs: readonly Program[]): string[] {
  const around = programs.find(one => within(folder, one.path)), stat = seen(folder);
  if (stat === undefined) return [];
  const key = [around?.path, stat.ino, stat.mtimeMs, stat.ctimeMs].join(":"), before = looked.get(folder);
  if (before?.key === key) return before.names;
  let names: string[] = [];
  try {
    names = readdirSync(folder, { withFileTypes: true }).filter(entry => entry.isSymbolicLink()).map(entry => join(folder, entry.name)).filter(name => {
      try { const real = realpathSync.native(name); return around === undefined || !within(real, around.path) || around.open !== null && within(real, around.open); } catch { return true; }
    });
  } catch { /* not a folder, or not ours to read */ }
  looked.set(folder, { key, names });
  return names;
}

/**
 * What no launch may change: each program folder by its real name, the links that lead there, and what the programs in
 * it that are links lead to. `free` says which paths must stay writable for this launch.
 */
export function heldPrograms(folders: readonly string[], home: string, free: (path: string) => boolean): { programs: Program[]; links: string[] } {
  const linux = process.platform === "linux";
  const programs: Program[] = [], links: string[] = [];
  const hold = (one: Program) => { if (!free(one.path) && !programs.some(p => p.path === one.path)) programs.push(one); };
  // Linux can't hold a link, so it holds the folder the link is in.
  const link = (path: string) => { links.push(path); if (linux) hold({ path: dirname(path), open: null }); };
  const reach = (named: string, own: (path: string) => Program) => {
    const names = namesOf(named), real = names.pop()!;
    names.filter(changeable).forEach(link);
    if (!changeable(real)) return null;
    const root = own(real);
    hold(free(root.path) ? { path: real, open: null } : root);
    return real;
  };
  const reals = distinct([dirname(process.execPath), ...folders, ...usual(home)]).flatMap(folder => {
    // Nothing can be mounted over a name that isn't there. If this can't make it, no launch can.
    if (linux) try { mkdirSync(namesOf(folder).at(-1)!, { recursive: true }); } catch { /* not ours to make */ }
    const real = reach(folder, path => whole(path, home));
    return real === null ? [] : [real];
  });
  if (seen(join(home, ".local/lib/node_modules"))) hold({ path: join(home, ".local/lib/node_modules"), open: null });
  for (const folder of distinct(reals)) {
    for (const name of leadingOut(folder, programs)) {
      reach(name, path => {
        const parts = path.split(sep), modules = parts.indexOf("node_modules"), app = parts.findIndex(part => part.endsWith(".app"));
        return { path: app > 0 ? parts.slice(0, app + 1).join(sep) : modules > 0 ? parts.slice(0, modules + 1).join(sep) : path, open: null };
      });
    }
  }
  const inside = (one: Program, other: Program) => one !== other && within(one.path, other.path) && (other.open === null || !within(one.path, other.open));
  return { programs: programs.filter(one => !programs.some(other => inside(one, other))), links };
}

// Each thread and helper process has a PATH of its own, and the started service adds the person's shell folders to one
// of them. The folders are written down beside the database, so a launch made by any of them holds them all.
const noted = (state: string) => join(state, "program-folders");
export function notedFolders(state: string): string[] | null {
  try { return readFileSync(noted(state), "utf8").split("\n").filter(isAbsolute); } catch { return null; }
}
function note(state: string, settle: (env: NodeJS.ProcessEnv) => void): void {
  if (!seen(state)?.isDirectory()) return;
  const before = notedFolders(state) ?? [], still = { PATH: before.filter(folder => seen(folder)).join(delimiter) };
  settle(still);
  const now = distinct([...before.length ? still.PATH.split(delimiter) : [], ...(process.env["PATH"] ?? "").split(delimiter)]).filter(isAbsolute);
  if (now.length === before.length && now.every(folder => before.includes(folder))) return;
  const draft = `${noted(state)}.${process.pid}`;
  writeFileSync(draft, now.join("\n") + "\n", { mode: 0o600 });
  renameSync(draft, noted(state));
}

async function knownProjects(databaseFile: string): Promise<string[]> {
  if (!seen(databaseFile)) return [];
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(databaseFile, { readOnly: true });
    try { return db.prepare("SELECT path FROM project UNION SELECT DISTINCT repo FROM task_ref WHERE repo IS NOT NULL").all().map(row => resolvedPath(String(row["path"]))); }
    finally { db.close(); }
  } catch { return []; }
}

/** Once per process, before it runs anything: settle its PATH, and let a service add the person's own folders. */
export async function startPrograms(argv: readonly string[]): Promise<void> {
  const named = argv.findIndex(word => word === "--db" || word.startsWith("--db="));
  const flag = named < 0 ? undefined : argv[named] === "--db" ? argv[named + 1] : argv[named]!.slice("--db=".length);
  const databaseFile = flag || (await import("./store.js")).databasePath(process.env, homedir());
  const state = resolvedPath(dirname(resolve(databaseFile))), projects = await knownProjects(databaseFile);
  let cwd: string | undefined;
  try { cwd = process.cwd(); } catch { /* removed */ }
  const settle = (env = process.env) => settleProgramPath(env, { home: resolvedPath(homedir()), state, projects, ...(cwd === undefined ? {} : { cwd }) });
  settle();
  if (!["watch", "serve", "up"].includes(argv[0] ?? "up")) return;
  const write = () => { try { note(state, settle); } catch { /* the launch still holds this process's own */ } };
  const first = notedFolders(state) === null;
  write();
  const { addShellPath } = await import("./shell-path.js");
  const added = addShellPath().then(() => { settle(); write(); });
  // Only an update's first start waits: until then no launch knew the shell's folders, and one may go on right away.
  if (first && seen(databaseFile)) await added;
  else void added;
}
