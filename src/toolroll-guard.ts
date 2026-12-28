/** Paths supplied by the supervisor, before changing HOME or TOOLROLL_DB for a child.
 * Never take one from the command line, checkout metadata or child environment. */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { evalHidden } from "./eval-gate.js";
import { configBase, NAMES } from "./names.js";
import { guardedDatabase, heldInstalls, locateProgram, npmSettings, ownCache, ownProgram, personEnv, personPath, ROOT_FOLDERS, sound, within } from "./program-folders.js";
import { browserStorageNames } from "./protected-storage.js";
import { quietWorld, socketFilter, type QuietWorld } from "./quiet-world.js";
import { toolrollPackageRoot, trustRepair, type TrustRepair } from "./trust-repair.js";
import { namesOf, startupFiles, resolvedPath } from "./startup-files.js";
import { rootOwnedBinary } from "./trusted-path.js";

export const GUARD_REFUSAL = "Protection for Toolroll’s files is unavailable, so nothing started.";
export const RUN_FOLDER_PREFIXES = ["so-tools-", "so-codex-", "so-net-", "so-cmd-", "so-pi-"] as const;
export type GuardPaths = {
  runFolders?: { root: string; own: string | null; also?: string[]; alsoOwn?: string[] };
  keychain?: boolean;
  /** Where it starts, when this process may work in a folder it can't read. */
  start?: string;
  /** A launch that needs neither the internet nor the person's files: no network, no other programs' sockets, and of the
   * home folder only what the launch names and the tools a command runs from. */
  alone?: boolean;
  /** What it makes is Toolroll's own (a release, a grade), so its programs come from where Toolroll's do. */
  ownPrograms?: boolean;
  /** The agent starting, which may save its own sign-in. */
  agent?: string | null;
  /** A terminal the person opened: its agent uses their own sign-in, not a private copy. */
  personal?: boolean;
  /** Starts as the leader of a terminal's own session, and is ended by closing it. */
  terminal?: boolean;
  /** Starts as the leader of a session of its own with no terminal, and is ended by a signal to its group. */
  detached?: boolean;
  /** Primary checkout, including when its Git data must not be writable. */
  primary?: string | null;
  /** A private clone's separate Git folder. */
  cloneGit?: string;
  /** Object store verified by the thread supervisor, never the clone's alternates file. */
  objects?: string;
  cache?: string | null;
  /** Verified sibling checkout names for Git prune. Metadata only. */
  lookup?: readonly string[];
  /** Additional private material, e.g. the grader's reference answers. */
  hidden?: readonly string[];
  /** Startup settings held in a private clone or a launch folder. */
  settings?: readonly string[];
  home?: string;
  databaseFile: string;
  /** Toolroll's own launch, which may come before the database is made: it is guarded where it will be. */
  starting?: boolean;
  evidenceRoot?: string | null;
  checkout?: string | null;
  session?: readonly string[];
  inputs?: readonly string[];
  readOnly?: string | null;
  /** The project's Git data, from its trusted binding: a database kept beside a project must not hide it. */
  git?: string | null;
};

const fail = (): never => { throw new Error(GUARD_REFUSAL); };
const distinct = (paths: string[]) => [...new Set(paths)];
const parents = (path: string) => {
  const result: string[] = [];
  for (let part = dirname(path); part !== dirname(part); part = dirname(part)) result.unshift(part);
  return result;
};

/** A path under the home folder, by the folder's real name: some systems keep /home itself as a link. */
function settled(path: string): string {
  const named = resolve(homedir());
  return within(path, named) ? resolve(realpathSync.native(named) + path.slice(named.length)) : path;
}

// An absent optional name still needs a rule. Only ENOENT is absence. Validate every
// component, including a dangling symlink above an as-yet nonexistent leaf.
function checked(path: string, kind: "directory" | "file" | "input" | "reserved" | "fixed"): string {
  // Darwin gives TMPDIR to services with /var or /tmp. Accept only the
  // system's fixed aliases, never a link chosen below those roots.
  const prefix = process.platform === "darwin" && /^\/(?:var|tmp)(?=\/|$)/.exec(path)?.[0];
  if (prefix) {
    if (realpathSync.native(prefix) !== "/private" + prefix || lstatSync(prefix).uid !== 0) fail();
    path = "/private" + path;
  }
  path = settled(path);
  if (!isAbsolute(path) || path !== resolve(path) || path === dirname(path) || /[\x00-\x1f\x7f]/.test(path)) fail();
  for (const part of [...parents(path), path]) {
    let stat;
    try { stat = lstatSync(part); }
    catch (error) {
      if ((kind === "fixed" || kind === "reserved") && (error as NodeJS.ErrnoException).code === "ENOENT") return path;
      return fail();
    }
    if (stat.isSymbolicLink() || (part !== path && !stat.isDirectory())) fail();
    if (part === path && (kind === "file" || kind === "input" && !stat.isDirectory())) {
      if (!stat.isFile() || stat.nlink !== 1) fail();
    } else if (part === path && kind === "fixed" && stat.isFile()) {
      if (stat.nlink !== 1) fail();
    } else if (!stat.isDirectory()) fail();
  }
  if (realpathSync.native(path) !== path) fail();
  return path;
}

/** Where a `.git` file leads: a linked worktree's own part of the project's Git data, or a submodule's whole folder. */
function pointedAt(pointer: string): string {
  const to = /^gitdir: (.+?)\n?$/.exec(readFileSync(pointer, "utf8"))?.[1];
  return to === undefined ? fail() : checked(realpathSync.native(resolve(dirname(pointer), to)), "directory");
}
const linked = (entry: string) => basename(dirname(entry)) === "worktrees" && exists(join(entry, "commondir"));
const sharedGit = (pointer: string) => { const entry = pointedAt(pointer); return linked(entry) ? dirname(dirname(entry)) : entry; };
/** The part a linked checkout may change: its own. An earlier launch could have pointed it at another's, which still names
 * the checkout it belongs to. */
function ownEntry(dir: string): string | null {
  const pointer = join(dir, ".git");
  try {
    if (!lstatSync(pointer).isFile()) return null;
    const entry = pointedAt(pointer);
    return linked(entry) && realpathSync.native(resolve(entry, readFileSync(join(entry, "gitdir"), "utf8").trim())) === realpathSync.native(pointer) ? entry : null;
  } catch { return null; }
}

/** The project's own Git data, by its binding and as its checkout names it. */
function gitFolders(paths: GuardPaths): string[] {
  const own = paths.primary ? join(paths.primary, ".git") : null;
  const stat = own === null ? null : lstatSync(own, { throwIfNoEntry: false });
  const git = distinct([paths.git, own === null || !stat ? null : stat.isFile() ? sharedGit(own) : own].filter((p): p is string => !!p));
  return git.map(dir => checked(dir, "reserved")).filter(exists);
}

function persistence(home: string, config: string, paths: GuardPaths): string[] {
  // A project that is itself a linked worktree has a .git file. It is held, and paths.git names the data it leads to.
  const own = paths.primary ? join(paths.primary, ".git") : null;
  const pointer = own !== null && lstatSync(own, { throwIfNoEntry: false })?.isFile() ? own : null;
  const git = distinct([paths.git, pointer === null ? own : sharedGit(pointer), paths.cloneGit].filter((p): p is string => !!p));
  const targets = distinct([home, ...(paths.home ? [settled(paths.home)] : [])]).flatMap(root => startupFiles(root, config, paths.agent ?? null, paths.personal));
  targets.push(...[...(paths.settings ?? []), ...(pointer === null ? [] : [pointer])].map(path => checked(path, "fixed")));
  // A person's dotfiles are often links, so these keep both names. Git's own data is never one.
  if (targets.some(path => !isAbsolute(path) || path !== resolve(path) || /[\x00-\x1f\x7f]/.test(path))) fail();
  // Another name for the same file would be a way around its rule. No launch can make one.
  if (targets.some(path => { const stat = lstatSync(path, { throwIfNoEntry: false }); return stat?.isFile() && stat.nlink !== 1; })) fail();
  return distinct([...targets, ...git.flatMap(dir => ["config", "config.worktree", "commondir", "hooks", "modules", "info/attributes", "objects/info/alternates"].map(name => checked(join(dir, name), "fixed")))]);
}

const exists = (path: string) => !!lstatSync(path, { throwIfNoEntry: false });
const isFolder = (path: string) => { try { return statSync(path).isDirectory(); } catch { return false; } };
/** Whether `path` is a link or below one, wherever that leads. */
const leads = (path: string) => { try { return realpathSync.native(path) !== path; } catch { return true; } };

/** The tools a command runs from that live in the home folder: what is on the PATH, a Node install around it, and Rust's
 * toolchains and downloaded packages. Never a folder that also keeps sign-ins or settings. */
function homeTools(home: string): string[] {
  const tools = ["rustup/toolchains", "rustup/settings.toml", "cargo/registry", "cargo/git"].map(name => join(home, "." + name));
  for (const dir of [dirname(process.execPath), ...personPath().split(delimiter).filter(isAbsolute)]) {
    try {
      const bin = realpathSync.native(dir), root = dirname(bin);
      tools.push(basename(bin) === "bin" && root !== join(home, ".local") && exists(join(root, "lib/node_modules/npm")) ? root : bin);
    } catch { /* A folder that isn't there holds no tool. */ }
  }
  return distinct(tools).filter(path => path !== home && within(path, home) && exists(path)).flatMap(path => {
    try { return [checked(path, "reserved")]; } catch { return lstatSync(path).isFile() ? [checked(path, "file")] : []; }
  });
}
/** The person's login session, whose service manager would start a program outside the guard. Covered by the folder it
 * appears in: signing out removes the session's own, with any cover on it, and signing in again makes a new one. */
const LOGINS = "/run/user";

/** The `toolroll` command and app the person starts: another program under that name would run outside the guard. */
function commandNames(): string[] {
  const names = personPath().split(delimiter).filter(dir => isAbsolute(dir) && isFolder(dir)).flatMap(dir => NAMES.map(name => join(resolve(dir), name)));
  // A Mac can also hold a name that isn't there, so nothing takes its place earlier on the PATH.
  if (process.platform === "darwin") return [...names, "/Applications/Toolroll.app"];
  // Linux can't hold a link, which is how npm installs the command, nor a file that is replaced. It holds their folder.
  return names.filter(exists).flatMap(name => [name, resolvedPath(dirname(name))]);
}

function locations(paths: GuardPaths) {
  const database = checked(paths.databaseFile, paths.starting && !exists(paths.databaseFile) ? "fixed" : "file");
  const state = checked(dirname(database), "directory");
  const home = checked(resolve(homedir()), "directory");
  const config = settled(configBase(process.env, home));
  const homes = distinct([home, ...(paths.home ? [settled(paths.home)] : [])]);
  // People keep these folders as links. What a link leads to is hidden, and on a Mac the link itself is held. Linux
  // can't hold one, so a link on the way to Toolroll's own folders still stops the launch there.
  const links: string[] = namesOf(resolve(homedir())).slice(0, -1);
  const follow = (named: string) => {
    const path = settled(named);
    const through = namesOf(path).slice(0, -1);
    if (through.length && process.platform === "linux" && within(path, home)) fail();
    links.push(...through);
    return namesOf(path).at(-1)!;
  };
  const cached = process.env["XDG_CACHE_HOME"]?.trim();
  const caches = NAMES.map(name => follow(join(cached && isAbsolute(cached) ? cached : join(home, ".cache"), name)));
  const roots = [state, ...[...homes.flatMap(root => NAMES.flatMap(name => [join(root, "." + name), join(root, ".config", name)])), ...NAMES.map(name => join(config, name))].map(follow), ...caches];
  // Read once: a sign-in between two looks must not leave the folder neither covered nor left out.
  // One that works alone gets an empty /run (mounts), with no login folder in it to cover.
  const login = process.platform === "linux" && !paths.alone && exists(LOGINS) ? [LOGINS] : [];
  const freshRun = process.platform === "linux" && login.length === 0 && exists("/run/systemd/system");
  const services = process.platform === "darwin"
    ? [follow(join(home, "Library/LaunchAgents"))]
    : [...[join(home, ".config/systemd/user"), join(config, "systemd/user"), join(home, ".local/share/systemd/user")].map(follow), ...login];
  const evidenceRoot = paths.evidenceRoot == null ? null : follow(paths.evidenceRoot);
  const profiles = follow(join(home, ".local/share/toolroll/browser-profiles"));
  const reserved = [profiles, ...services, ...evalHidden(), ...(paths.hidden ?? []), ...(evidenceRoot === null ? [] : [evidenceRoot])];
  const hidden = distinct([...roots, ...reserved].map(p => checked(p, "reserved")));
  const pkg = checked(toolrollPackageRoot() ?? fail(), "directory");
  // A source checkout can also host the database. In that layout, protect
  // the program and dependencies without denying the checkout pool beside them.
  const program = within(state, pkg) ? checked(dirname(fileURLToPath(import.meta.url)), "directory") : pkg;
  if (program !== pkg) for (const name of ["src", "dist", "node_modules", ...(exists(join(pkg, "tui/target")) ? ["tui/target"] : [])]) hidden.push(checked(join(pkg, name), "reserved"));
  const immutable = [checked(realpathSync.native(process.execPath), "file")];

  if (program !== pkg) immutable.push(checked(join(pkg, "package.json"), "file"));
  const writable = [...(paths.session ?? []), ...(paths.checkout == null ? [] : [paths.checkout]), ...(paths.git == null ? [] : [paths.git])];
  const work = distinct(writable).map(p => checked(p, "directory"));
  const inputs = distinct([...(paths.inputs ?? [])]).map(p => checked(p, "input"));
  // Only a particular workspace or session *below* state may be given back.
  // A checkout that contains state must never reopen it.
  const exceptions = distinct([...work, ...inputs]).filter(p => hidden.some(root => within(p, root)));
  const privateRoots = ["backups", "run-hosts", "runner-processes", ".toolroll-run", "engine-ipc", "tokens", "bridge",
    ".toolroll-secrets", "staged-upgrades"].map(name => join(state, name));
  const evidence = [join(state, "evidence"), ...(evidenceRoot === null ? [] : [checked(evidenceRoot, "reserved")])];
  for (const path of exceptions) {
    const externalEvidence = inputs.includes(path) && evidence.some(root => path !== root && within(path, root))
      && !within(path, state) && lstatSync(path).isFile();
    // The Lead's empty folder and fixed instructions, which it reads.
    const lead = inputs.includes(path) && caches.some(root => dirname(path) === root && basename(path).startsWith("lead-"));
    if ((!within(path, state) && !externalEvidence && !lead) || (dirname(path) === state && inputs.includes(path)) || hidden.some(root => within(root, path)) || within(path, program) ||
        [...services, ...privateRoots].some(root => within(path, root)) || within(database, path) ||
        roots.some(root => root !== state && within(root, state) && within(path, root)) ||
        (work.includes(path) && evidence.some(p => within(path, p)))) fail();
  }
  if (paths.readOnly != null) {
    immutable.push(checked(paths.readOnly, "directory"));
    if (paths.primary) immutable.push(checked(paths.primary, "directory"));
    if (paths.git) immutable.push(checked(paths.git, "directory"));
  }
  const primary = paths.cloneGit && paths.primary ? checked(paths.primary, "directory") : null;
  if (primary) immutable.push(primary);
  const privateFolders = paths.runFolders;
  // Another program's socket in a shared temporary folder is a way out of a launch that has no network.
  const shared = process.platform === "darwin" ? ["/private/tmp"] : paths.alone ? ["/tmp", "/var/tmp"].filter(path => lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) : [];
  const runRoots = distinct([tmpdir(), ...shared,
    ...(privateFolders ? [privateFolders.root, ...privateFolders.also ?? []] : [])].map(p => checked(p, "directory")));
  const own = distinct([...(privateFolders?.own ? [privateFolders.own] : []), ...privateFolders?.alsoOwn ?? []])
    .map(path => checked(path, "directory")).filter(path => runRoots.includes(dirname(path)) && RUN_FOLDER_PREFIXES.some(prefix => basename(path).startsWith(prefix)));
  // One that leads in a circle holds no sign-in.
  const through = (named: string) => {
    const names = namesOf(named), path = names.pop()!;
    links.push(...names);
    return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ? [] : [checked(path, "reserved")];
  };
  // An agent given a private copy never reaches the person's own sign-in or sessions.
  if (!paths.personal) for (const root of homes) {
    if (paths.agent === "gemini") hidden.push(...through(join(root, ".gemini")));
    if (paths.agent === "codex" || paths.agent === "openrouter") hidden.push(...through(join(root, ".codex")));
  }
  // These masks have narrowly scoped exceptions of their own. Never let one
  // reopen another hidden root, including a database kept beside a project.
  const mask = (root: string, own?: string) => {
    if (own) {
      if (own === root || !within(own, root) || hidden.some(p => within(p, own) || within(own, p))) fail();
      exceptions.push(own);
    }
    hidden.push(root);
  };
  // Only a Flexible thread borrows a verified object store. Direct Chat can
  // read the primary project. Its separate write protection remains above.
  if (primary && paths.objects) {
    const objects = checked(paths.objects, "directory");
    mask(primary, objects);
    immutable.push(objects);
  }
  // Compare the same names even when HOME or the launch cache uses /var on macOS.
  // The folder all caches are in may be reached through a link. A checkout's own cache may not: it would lead to another's.
  const cache = paths.cache ? settled(paths.cache) : null;
  const builds = homes.map(dir => {
    const xdg = process.env["XDG_CACHE_HOME"];
    const base = process.platform === "darwin" ? join(dir, "Library/Caches") : xdg && isAbsolute(xdg) ? xdg : join(dir, ".cache");
    const named = settled(join(base, "toolroll-builds"));
    return { named, root: checked(follow(named), "reserved") };
  });
  for (const root of distinct(builds.map(one => one.root))) {
    const via = cache === null ? undefined : builds.find(one => one.root === root && [one.named, root].some(from => within(cache, from)));
    const own = cache === null || via === undefined ? undefined : checked(root + cache.slice((within(cache, via.named) ? via.named : root).length), "directory");
    if (own && !/^[a-f0-9]{16}\/checkouts\/[a-f0-9]{16}$/.test(own.slice(root.length + 1))) fail();
    mask(root, own);
  }
  if (paths.alone) {
    const tools = homes.flatMap(homeTools);
    immutable.push(...tools);
    exceptions.push(...[...work, ...inputs, ...own, ...tools].filter(path => homes.some(root => within(path, root)) && !exceptions.includes(path)));
    hidden.push(...homes);
  }
  if (work.some(path => within(path, program)) || within(state, program)) fail();
  // Linux can only cover a folder that is there.
  hidden.push(...homes.flatMap(root => browserStorageNames(root)).filter(path => !hidden.includes(path) && !work.some(root => within(root, path))
    && (process.platform === "darwin" || lstatSync(path, { throwIfNoEntry: false })?.isDirectory())));
  // What a link in the folders on a login PATH leads to: Claude's own installer keeps the program itself elsewhere.
  for (const dir of ["bin", ".local/bin"].map(name => join(home, name)).filter(isFolder)) {
    links.push(...readdirSync(dir, { withFileTypes: true }).filter(one => one.isSymbolicLink()).flatMap(one => namesOf(join(dir, one.name))));
  }
  // What Toolroll runs outside the guard, less what this launch works in.
  const mine = [...work, ...own];
  const installs = heldInstalls().filter(one => ![home, state, ...runRoots].some(root => within(root, one.path) && !one.open.some(open => within(root, open))))
    .map(one => ({ ...one, open: [...one.open, ...mine.filter(root => root !== one.path && within(root, one.path))] }));
  // On Linux a file that Git replaces is no longer held by itself, so a source checkout is held whole around the work in
  // it, unless it is itself the project.
  if (process.platform === "linux" && program !== pkg && ![...runRoots, ...gitFolders(paths)].some(path => within(path, pkg)) && !work.some(path => within(pkg, path))) {
    installs.push({ path: pkg, open: mine.filter(path => within(path, pkg)) });
  }
  const metadata = (paths.lookup ?? []).map(settled).filter(path => within(path, join(state, "worktrees")))
    .map(path => checked(path, "input"));
  const fixed = distinct([...persistence(home, config, paths), ...links, ...commandNames().flatMap(namesOf)
    // Never the folder this launch works in: that one stays writable, and only the command's own file is held.
    .filter(p => process.platform === "darwin" || ![...work, ...own, ...runRoots, home].some(q => within(q, p)))]);
  return { program, pkg, hidden, exceptions, work, fixed, installs, gits: gitFolders(paths),
    // A launch working in the project's own checkout writes its index and HEAD in the Git folder itself.
    inPlace: paths.checkout == null || paths.checkout === paths.primary,
    entry: paths.checkout && paths.readOnly == null ? ownEntry(paths.checkout) : null, own, runRoots, metadata, freshRun, keychain: paths.keychain === true && !paths.alone, alone: paths.alone === true, immutable: distinct([...immutable, ...inputs]) };
}

type Locations = Omit<ReturnType<typeof locations>, "program" | "pkg">;
const sandbox = "/usr/bin/sandbox-exec";
const bwrap = "/usr/bin/bwrap";

// Keep these denies last, including when an existing approval imposes additional
// restrictions. Never emit an allow here that could undo an earlier denial.
export const SEATBELT_NO_KEYCHAIN = '(deny mach-lookup (with no-report) (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc"))';

/** `text` in a Seatbelt pattern. Between #"…" a backslash is read as itself, and a bracketed character needs none. The few
 * that can't be bracketed match any one character, so an odd name holds more, never less. */
const plain = (text: string) => text.replace(/[\x00-\x1f\x7f"\\^\].*+?${}()|[]/g, one => /[.*+?${}()|[]/.test(one) ? "[" + one + "]" : ".");

/** The Mac services an ordinary command line program looks up. The rest could reach the network or another app for it. */
const QUIET_SERVICES = ["com.apple.system.logger", "com.apple.logd", "com.apple.system.notification_center", "com.apple.bsd.dirhelper",
  "com.apple.system.opendirectoryd.libinfo", "com.apple.system.opendirectoryd.membership", "com.apple.PowerManagement.control"];

function seatbelt({ hidden, exceptions, immutable, work, fixed, installs, gits, own, runRoots, metadata, keychain, alone }: Locations): string {
  const subpath = (path: string) => '(subpath ' + JSON.stringify(path) + ')';
  const rules = [
    // An app opened through LaunchServices starts outside this profile.
    "(deny job-creation appleevent-send lsopen)",
    "(deny signal process-info* (require-not (target same-sandbox)))",
    "(deny mach-priv-task-port (require-not (target same-sandbox)))",
    '(deny file-read-data file-write* (require-all (regex #"^/dev/ttys[0-9]+$") (require-not (extension "com.apple.sandbox.pty"))))',
    "(deny file-ioctl (ioctl-command 2147578994))",
    '(deny process-exec (literal "/bin/launchctl"))',
  ];
  for (const root of hidden) {
    const except = exceptions.filter(p => within(p, root)).map(p => '(require-not ' + subpath(p) + ')');
    const filter = except.length ? '(require-all ' + subpath(root) + ' ' + except.join(" ") + ')' : subpath(root);
    // Git looks up each folder above its checkout. Those names can be looked up, never listed, opened or changed.
    const above = distinct([...exceptions.flatMap(parents), ...metadata.flatMap(p => [...parents(p), p])]).filter(p => within(p, root));
    const lookup = above.length ? '(require-all ' + filter + ' ' + above.map(p => '(require-not (literal ' + JSON.stringify(p) + '))').join(" ") + ')' : filter;
    rules.push('(deny file-read-data file-read-xattr file-write* ' + filter + ')', '(deny file-read-metadata ' + lookup + ')', '(deny network-outbound ' + filter + ')');
  }
  for (const root of runRoots) {
    const except = own.filter(p => dirname(p) === root).map(p => '(require-not ' + subpath(p) + ')');
    if (/["\\^\]]/.test(root)) fail();
    const escaped = plain(root);
    for (const prefix of RUN_FOLDER_PREFIXES) {
      const regex = '(regex #"^' + escaped + '/' + prefix + '")';
      const filter = except.length ? '(require-all ' + regex + ' ' + except.join(" ") + ')' : regex;
      rules.push('(deny file-read* file-write* ' + filter + ')', '(deny network-outbound ' + filter + ')');
    }
  }
  for (const path of [...immutable, ...fixed]) rules.push('(deny file-write* ' + subpath(path) + ')');
  for (const { path, open } of installs) rules.push('(deny file-write* (require-all ' + [subpath(path), ...open.map(p => '(require-not ' + subpath(p) + ')')].join(" ") + '))');
  for (const path of distinct([...hidden, ...immutable, ...exceptions, ...work, ...fixed, ...installs.map(one => one.path), ...runRoots, ...own].flatMap(p => [...parents(p), p]))) {
    rules.push('(deny file-write-unlink file-write-create (literal ' + JSON.stringify(path) + '))');
  }
  // One rule for all of a project's worktrees: a rule for each made every start slower, by a third of a second at 200.
  // An agent may add a worktree. It can't change or replace one, whose `commondir` says which settings and hooks Git runs.
  for (const root of gits.map(dir => join(dir, "worktrees"))) {
    const each = "^" + plain(root) + "/[^/]+";
    rules.push('(deny file-write-data file-write-unlink file-link (regex #"' + each + '/commondir$"))', '(deny file-write* (regex #"' + each + '/config[.]worktree$"))');
    rules.push('(deny file-write-unlink (regex #"' + each + '$"))', '(deny file-write-unlink file-write-create (literal ' + JSON.stringify(root) + '))');
  }
  if (!keychain) rules.push(SEATBELT_NO_KEYCHAIN);
  if (alone) {
    // Its own programs may still talk to each other through a socket file in its own folders.
    const others = '(require-all ' + ['(require-not (literal "/"))', ...distinct([...own, ...work]).map(p => '(require-not ' + subpath(p) + ')')].join(" ") + ')';
    rules.push('(deny file-write* (require-all (require-not (subpath "/dev")) ' + others.slice("(require-all ".length) + ')');
    rules.push("(deny network-inbound (local ip))", "(deny network-bind (local ip))", "(deny network-outbound (remote ip))", '(deny network-outbound network-bind ' + others + ')');
    rules.push('(deny mach-lookup (require-all ' + QUIET_SERVICES.map(name => '(require-not (global-name ' + JSON.stringify(name) + '))').join(" ") + '))');
  }
  return rules.join("\n");
}

function mounts({ hidden, exceptions, immutable, fixed, installs, gits, inPlace, entry, runRoots, own, work, freshRun }: Locations, quiet: QuietWorld | null): string[] {
  const args: string[] = [], alone = quiet !== null;
  const roots = hidden.filter(p => !hidden.some(q => q !== p && within(p, q)));
  // All a launch that works alone sees is read-only from the start, but for what is its own or covered again.
  const again = quiet === null ? [] : [...work, ...own, ...roots, ...runRoots, ...quiet.left];
  const readOnly = (p: string): string[] => quiet === null ? ["--ro-bind", p, p] : again.some(root => within(p, root)) ? quiet.bring(p) : [];
  // A mount needs something real under it. A link's target is held, and a startup file that isn't there yet can't be:
  // its stand-in would be left in the person's home, and sealing the home folder would stop every agent.
  const held = [...installs.map(one => one.path), ...fixed.filter(p => !inPlace && gits.some(dir => within(p, dir)) ? false : exists(p) ? !leads(p)
    : [".git", ...gits.map(dir => basename(dir))].includes(basename(dirname(p))) && ["hooks", "modules"].includes(basename(p)) && exists(dirname(p))
      || basename(dirname(p)) === ".config" && basename(p) === "git")];
  const hold = (p: string) => {
    // A file or folder in the home folder may be gone again by the time it is mounted, and is then like one that never
    // was there. Anything else must be: the launch stops.
    const optional = !alone && fixed.includes(p) && !gits.some(dir => within(p, dir)) && !(basename(dirname(p)) === ".config" && basename(p) === "git") && !installs.some(one => one.path === p);
    args.push(...optional ? ["--ro-bind-try", p, p] : readOnly(p));
    if (!alone) for (const open of installs.find(one => one.path === p)?.open ?? []) if (lstatSync(open, { throwIfNoEntry: false })?.isDirectory()) args.push("--bind", open, open);
  };
  // Under systemd, a sign-in during the run would make /run/user, and the new mount would reach this one. Without the
  // folder to cover, give the launch its own /run holding what is there now. First, so private temporary folders below
  // /run stay on top.
  // Without a network, nothing reaches a service's socket there either (Docker's, say).
  if (alone) args.push("--unshare-net", "--tmpfs", "/run", "--remount-ro", "/run");
  else if (freshRun) {
    args.push("--tmpfs", "/run");
    for (const name of readdirSync("/run")) {
      const path = join("/run", name), stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat || name === "user") continue;
      if (stat.isSymbolicLink()) args.push("--symlink", readlinkSync(path), path);
      else args.push("--bind-try", path, path);
    }
    args.push("--remount-ro", "/run");
  }
  // A snapshot of the current private folders misses launches started later. Give each
  // temporary root a private view and bring back only known trees outside those names.
  for (const root of [...runRoots].sort((a, b) => a.length - b.length)) {
    if (roots.some(p => within(root, p))) fail();
    args.push("--tmpfs", root);
    const keep = new Set(own.filter(p => dirname(p) === root));
    for (const path of [...roots, ...immutable, ...held, ...work, ...runRoots]) {
      if (!within(path, root) || path === root) continue;
      const name = path.slice(root.length + 1).split("/")[0]!;
      if (RUN_FOLDER_PREFIXES.some(prefix => name.startsWith(prefix))) {
        if (!keep.has(join(root, name))) fail();
      } else if (exists(join(root, name))) keep.add(join(root, name));
    }
    for (const p of keep) {
      checked(p, "fixed");
      // A nested temporary folder keeps its parent here: only the launch's own folders are for writing.
      args.push(...alone && !own.includes(p) && !work.some(root => within(p, root)) ? readOnly(p) : ["--bind", p, p]);
    }
  }
  // Pin ancestors before any masks. A mount inside a read-only tree must never
  // re-open it, even when the checkout itself is an exception below state.
  const pins = distinct([...work, ...[...roots, ...immutable, ...held, ...work].flatMap(parents)]).sort((a, b) => a.length - b.length);
  for (const p of pins) {
    checked(p, "reserved");
    if (exists(p) && !((freshRun || alone) && p === "/run") && !runRoots.includes(p) && !runRoots.some(root => within(root, p))) if (!alone || [...work, ...own].some(root => within(p, root))) args.push("--bind", p, p);
  }
  // The folders above a held one were just mounted for writing, which for root may be the system's.
  if (!alone && process.getuid!() === 0) {
    const system = ROOT_FOLDERS.filter(path => isFolder(path) && !leads(path));
    for (const path of system) args.push("--ro-bind", path, path);
    for (const path of work) if (system.some(root => within(path, root))) args.push("--bind", path, path);
  }
  // A held folder that Toolroll's own data sits under goes below the masks, or it would uncover what they hide.
  const above = (p: string) => roots.some(root => within(root, p));
  for (const p of held) if (above(p) && exists(p)) hold(p);
  for (const p of immutable) {
    if (!roots.some(root => within(p, root))) args.push(...readOnly(p));
  }
  for (const root of roots) {
    // Nothing can be made over a read-only system, so a private folder that isn't there yet is made first.
    if (alone && !exists(root)) mkdirSync(root, { recursive: true, mode: 0o700 });
    args.push("--tmpfs", root);
    for (const path of exceptions.filter(p => within(p, root)).sort((a, b) => a.length - b.length)) {
      args.push(...immutable.some(p => within(path, p)) ? readOnly(path) : ["--bind", path, path]);
      // A folder given back can hold one that stays hidden: Toolroll's own program inside the Node install, say.
      for (const inner of hidden) if (inner !== path && within(inner, path) && exists(inner)) args.push("--tmpfs", inner, "--remount-ro", inner);
    }
    args.push("--remount-ro", root);
  }
  const masked = (path: string) => roots.some(root => within(path, root)) && !exceptions.some(p => within(path, p));
  // A commit writes objects, refs, logs and its own worktree's part. Everything else in the project's Git data is
  // read-only as one folder, so nothing can appear there either: a `commondir` would send Git to other settings and hooks.
  for (const git of inPlace ? gits.map(dir => join(dir, "worktrees")).filter(exists) : gits) {
    if (masked(git) || immutable.some(p => within(git, p))) continue;
    if (above(git)) fail();
    args.push("--ro-bind", git, git);
    if (inPlace) continue;
    for (const name of ["objects/info", "refs", "logs"]) mkdirSync(join(git, name), { recursive: true });
    for (const name of ["objects", "refs", "logs"]) args.push("--bind", checked(join(git, name), "directory"), join(git, name));
    args.push("--ro-bind", join(git, "objects/info"), join(git, "objects/info"));
    for (const p of work) if (p !== git && within(p, git)) args.push("--bind", p, p);
    if (entry === null || !within(entry, git)) continue;
    args.push("--bind", entry, entry);
    for (const name of ["commondir", "config.worktree"]) if (exists(join(entry, name))) args.push("--ro-bind", join(entry, name), join(entry, name));
  }
  for (const p of held) {
    if (masked(p) || immutable.some(root => within(p, root))) continue;
    if (above(p)) continue;
    if (exists(p)) hold(p);
    else args.push("--tmpfs", p, "--remount-ro", p);
  }
  if (alone) args.push("--remount-ro", "/");
  return args;
}

const namespace = ["--die-with-parent", "--unshare-user", "--disable-userns",
  "--unshare-pid", "--cap-drop", "ALL", "--bind", "/", "/", "--dev", "/dev", "--proc", "/proc"];
/** For root, who owns all of it, the system read-only and everything else given back. */
function openWorld(): string[] {
  if (process.getuid!() !== 0) return namespace;
  const given = readdirSync("/", { withFileTypes: true }).filter(one => one.isDirectory()).map(one => "/" + one.name).filter(path => !["/dev", "/proc", "/sys", ...ROOT_FOLDERS].includes(path));
  return spaceOf(["--ro-bind", "/", "/", ...given.flatMap(path => ["--bind", path, path])]);
}
/** `namespace`, with `world` in place of the whole computer. */
const spaceOf = (world: string[]): string[] => { const at = namespace.indexOf("--bind"); return [...namespace.slice(0, at), ...world, ...namespace.slice(at + 3)]; };

function backend() {
  if (process.platform === "darwin") return sandbox;
  if (process.platform !== "linux") return fail();
  const binary = rootOwnedBinary(bwrap);
  if (!binary.ok || binary.real !== bwrap) return fail();
  return bwrap;
}

// Start a session before exec on macOS. Keep a session leader's own PTY, but never
// inherit the console's controlling terminal. Linux uses bwrap --new-session, except in a session of its own.
const detach = ["-t", "-X", "-e",
  'syscall(147) != -1 or syscall(310, 0) == $$ or !open(my $t, "<", "/dev/tty") or die "toolroll: inherited terminal"; exec { $ARGV[0] } @ARGV; die "toolroll: guard unavailable";'];

/** How a launch on Linux ends when the guard couldn't start its program: by this signal, which nothing inside it can end
 * its first process with: a program that shares its group could send it there, so it ignores it until it means it. bubblewrap says what a program returned, so where it ended by itself and says nothing, none ran.
 * What it mounts can change under it (a file replaced, a disk that comes or goes), so it gets a second try. */
export const NEVER_STARTED = "SIGUSR2";
/** Only on Linux: on a Mac a program is the launch's own first process, and could end itself that way. */
export const saysNeverStarted = (signal: NodeJS.Signals | null | undefined): boolean => process.platform === "linux" && signal === NEVER_STARTED;
export const NEVER_STARTED_REASON = "Toolroll’s guard couldn’t start this program, so it never ran.";
/** The realtime signals, which Node has no names for: an ending by one must not read as a program's own. */
const REALTIME = Array.from({ length: 31 }, (_, at) => 34 + at);
type Signals = readonly (string | number)[];
/** `held` is what bwrap must outlast, for the program to have its moment. `$0` is the filter a quiet launch reads. The exit codes and signals of what did run are passed on as they were. */
const starting = (filter: boolean, held: Signals | null) => `${held ? `trap "" ${held.join(" ")}; ` : ""}for toolroll_try in 1 2; do toolroll_said=; toolroll_code=1
{ toolroll_said=$(exec "$@" 8>&1 >&7 7>&-); toolroll_code=$?; } 7>&1${filter ? ' 9<"$0"' : ""}
case $toolroll_said in *exit-code*) exit $toolroll_code;; esac
[ $toolroll_code -gt 128 ] && kill -$((toolroll_code - 128)) $$
[ $toolroll_code = 1 ] || exit $toolroll_code
done; echo "${NEVER_STARTED_REASON}" >&2; trap - USR2; kill -USR2 $$; exit 126`;

/** What starts a program with the signals back that its launch ignores. A shell can't: what it was started ignoring stays
 * ignored. One number that `env` doesn't know fails the whole call, so the realtime ones are left out then. An `env`
 * can also know none of it (coreutils before 8.31, uutils before 0.6): perl does it there. */
export function signalReset(env = "/usr/bin/env", perl = "/usr/bin/perl"): { held: Signals; by: string[] } | null {
  const named = ["HUP", "TERM", "USR2"], byEnv = (held: Signals) => ({ held, by: [env, `--default-signal=${held.join(",")}`] });
  const ways = [byEnv([...named, ...REALTIME]), byEnv(named), { held: named, by: [perl, "-e", `$SIG{$_} = "DEFAULT" for qw(${named.join(" ")}); exec { $ARGV[0] } @ARGV; exit 126`] }];
  return ways.find(({ by }) => spawnSync(by[0]!, [...by.slice(1), "/bin/sh", "-c", ":"], { env: {}, stdio: "ignore", timeout: 5_000 }).status === 0) ?? null;
}
let reset: ReturnType<typeof signalReset> | undefined;
const resetHere = () => {
  if (reset === undefined && (reset = signalReset()) === null) process.emitWarning("Neither env nor perl can restore signals here, so an agent that is stopped gets no time to save its work.");
  return reset;
};

// The first process of a launch that is given time to end. Everything in the launch ends with it, and bwrap only after
// that, so nothing of it is left once bwrap is gone. A signal to the group is for the program: this one waits for it. When
// a terminal closes it waits for the jobs its shell left too, as each has heard the close; what outlasts the grace is
// killed from outside. A program that ends on its own takes its jobs with it. How it ended is only in the exit code, not
// said by this shell where the program writes its errors.
const FIRST = 'trap "toolroll_closed=$0" HUP; trap : TERM; exec 9>&2 2>/dev/null; (exec "$@" 2>&9 9>&-); toolroll_code=$?; [ $toolroll_code = 129 ] && toolroll_closed=$0; while [ "$toolroll_closed" = terminal ] && set -- /proc/[0-9]* && [ $# -gt 1 ]; do sleep 0.05; done; exit $toolroll_code';

/** Whose sign-in each agent uses, by the name of its program. */
const AGENTS: Readonly<Record<string, string>> = { claude: "claude", codex: "codex", gemini: "gemini", agy: "gemini", pi: "pi", grok: "grok" };
export const agentNamed = (file: string): string | null => Object.hasOwn(AGENTS, basename(file)) ? AGENTS[basename(file)]! : null;

export function guardCommand(file: string, args: readonly string[], paths: GuardPaths) {
  try {
    const binary = backend();
    // Linux holds only a file that is there, and npm outside the guard reads this one.
    if (binary === bwrap && !paths.alone) try { writeFileSync(join(homedir(), ".npmrc"), "", { flag: "wx", mode: 0o600 }); } catch { /* it is there, or no launch could make it either */ }
    const layout = locations(paths);
    if (!layout.hidden.includes(layout.program)) layout.hidden.push(layout.program);
    if (!guardAvailable()) return fail();
    const quiet = binary === bwrap && layout.alone ? quietWorld(layout.hidden) : null;
    // The signal that ends it goes to its whole group. bwrap itself must not end first and take the program with it,
    // before the program has had its moment to save. Inside, the program hears the signal as usual, so it stays in the
    // session it was given: nothing reaches the console's terminal from there.
    const patient = binary === bwrap && !quiet && (paths.terminal === true || paths.detached === true) ? resetHere() : null;
    const ownSession = patient !== null || paths.terminal === true;
    const prefix = binary === sandbox ? ["-p", "(version 1)\n(allow default)\n" + seatbelt(layout)]
      : [...(quiet ? ["--seccomp", "9"] : []), ...(ownSession ? [] : ["--new-session"]), ...(patient ? ["--as-pid-1"] : []), ...quiet ? spaceOf(quiet.start) : openWorld(), ...mounts(layout, quiet), ...(paths.start === undefined ? [] : ["--chdir", paths.start]), "--"];
    const command = binary === sandbox ? ["/usr/bin/perl", ...(paths.start === undefined ? detach : [...detach.slice(0, -1), 'chdir shift @ARGV or die "toolroll: no folder to start in"; ' + detach.at(-1)!, paths.start]), binary]
      : ["/bin/sh", "-c", starting(quiet !== null, patient?.held ?? null), quiet ? keptFilter(paths.databaseFile) : "toolroll", binary, "--json-status-fd", "8"];
    return { file: command[0]!, args: [...command.slice(1), ...prefix, ...(patient ? [...patient.by, "/bin/sh", "-c", FIRST, paths.terminal ? "terminal" : "agent"] : []), file, ...args], env: {} as Record<string, string> };
  } catch { return fail(); }
}

/** The socket filter in a file, for bubblewrap to read, in Toolroll's own folder that every launch is kept out of. */
function keptFilter(databaseFile: string): string {
  const folder = join(dirname(databaseFile), "downloads"), file = join(folder, "quiet-sockets"), wanted = socketFilter();
  try { if (readFileSync(file).equals(wanted)) return file; } catch { /* made below */ }
  const next = join(folder, `next-${randomBytes(6).toString("hex")}`);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(next, wanted, { mode: 0o600 }); renameSync(next, file);
  return file;
}

export type OwnProgram = {
  agent?: string | null;
  /** The project a person's command is about, whose Git settings it leaves alone. */
  primary?: string;
  /** Toolroll's own folders it reads, and the private one it signs in from. */
  inputs?: readonly string[];
  folder?: string | undefined;
  terminal?: boolean;
};
type OwnStart = OwnProgram & { cwd?: string | undefined; env?: Readonly<Record<string, string | undefined>> | undefined };
/** A shared connection keeps its socket in `~/.ssh`, which nothing in the guard may write, and ssh gives up without it. */
const NO_SOCKET = ["-o", "ControlMaster=no"];
/** As git would start it: by the person's own setting, if they have one. */
const THEIR_SSH = `ssh_as_set() { eval "$(git config core.sshCommand || echo '"\${GIT_SSH:-ssh}"') ${NO_SOCKET.join(" ")} \\"\\$@\\""; }; ssh_as_set`;
/** Set only by a test's setup: most tests run where no guard can start, such as inside a build. */
const UNGUARDED = Symbol.for("toolroll.test.unguarded");
/**
 * How Toolroll starts, for itself, what is the person's: an agent asked for its version, its sign-in or an answer, their
 * login shell, a command they wrote. Always inside the guard, with their own sign-in, whichever folder it came from: what
 * it loads (settings, plugins, tool servers) is theirs, and so a build's, to write.
 */
export function ownCommand(file: string, args: readonly string[], options: OwnStart = {}): { file: string; args: string[]; env: Record<string, string> } {
  const env = Object.fromEntries(Object.entries(personEnv({ ...options.env ?? process.env })).filter((one): one is [string, string] => one[1] !== undefined));
  if (process.platform === "win32" || (globalThis as Record<symbol, unknown>)[UNGUARDED] === true) return { file, args: [...args], env };
  // These two act with the person's GitHub sign-in on what Toolroll says, so they are Toolroll's own.
  const github = ["git", "gh"].includes(file);
  if (github) env["GIT_SSH_COMMAND"] = env["GIT_SSH_COMMAND"] === undefined ? THEIR_SSH : [env["GIT_SSH_COMMAND"], ...NO_SOCKET].join(" ");
  const program = file.includes("/") ? resolve(options.cwd ?? process.cwd(), file) : github ? ownProgram(file) : locateProgram(file, env["PATH"]);
  // Not found, as a start says it, and nothing that appears there in the meantime runs.
  if (program === null || !exists(program)) return { file: join("/var/empty", basename(file)), args: [...args], env };
  const databaseFile = guardedDatabase();
  mkdirSync(dirname(databaseFile), { recursive: true, mode: 0o700 });
  const cwd = options.cwd === undefined ? null : resolvedPath(options.cwd), inputs = (options.inputs ?? []).map(resolvedPath), folder = options.folder === undefined ? null : resolvedPath(options.folder);
  return { ...guardCommand(program, args, { databaseFile, starting: true, agent: options.agent ?? agentNamed(file), personal: true, keychain: true, terminal: options.terminal === true, ...(cwd === null ? { start: homedir() } : {}), primary: options.primary ?? null,
    // Anywhere else it may write already.
    session: cwd !== null && !inputs.includes(cwd) && [tmpdir(), dirname(databaseFile)].map(resolvedPath).some(root => cwd !== root && within(cwd, root)) ? [cwd] : [],
    inputs, runFolders: { root: tmpdir(), own: folder } }), env };
}

const quoted = (word: string) => `'${word.replace(/'/g, "'\\''")}'`;
/** What ssh, and what it starts, gets of an environment that git may have filled with sign-ins. */
const SSH_ENV = ["HOME", "PATH", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL", "SSH_AUTH_SOCK"];
/**
 * The command by which git outside the guard starts ssh inside it. The person's ssh settings can include files and run
 * programs from anywhere in their home folder, so a build may have written those. Git takes a single command, and this
 * one is long, so it is kept in a file of Toolroll's. `plain` is used where nothing is guarded.
 */
export function guardedSsh(plain = "ssh"): string {
  const ssh = ownProgram("ssh") ?? "/usr/bin/ssh", made = ownCommand(ssh, NO_SOCKET);
  if (made.file === ssh) return plain;
  const env = SSH_ENV.flatMap(name => made.env[name] === undefined ? [] : [quoted(`${name}=${made.env[name]}`)]);
  // Git asks for its newer protocol by a variable.
  const text = `#!/bin/sh\nexec /usr/bin/env -i ${env.join(" ")} GIT_PROTOCOL="$GIT_PROTOCOL" ${[made.file, ...made.args].map(quoted).join(" ")} "$@"\n`;
  const folder = ownCache("ssh"), file = join(folder, "ssh"), next = join(folder, `next-${randomBytes(6).toString("hex")}`);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(next, text, { mode: 0o700 }); renameSync(next, file);
  return quoted(file);
}

/** How the person's npm installs an agent for everyone: Toolroll's own npm, when it is that one, writes where no guarded
 * program may. */
export function npmCommand(args: readonly string[], options: OwnStart = {}): ReturnType<typeof ownCommand> & { cwd?: string } {
  const made = ownCommand("npm", args, options), npm = locateProgram("npm", made.env["PATH"]);
  return npm === null || !sound(npm) ? made : { file: npm, args: [...args, ...npmSettings(npm)], env: { ...made.env, PATH: process.env["PATH"]!, npm_config_cache: ownCache("npm") }, cwd: "/" };
}

// During the transition, intersect the guard with the stricter terms already
// signed. Seatbelt cannot be nested. The Linux launcher already has a private
// process tree, /proc, a seccomp filter and its own mount builder.
export function guardRestrictions(paths: GuardPaths) {
  try {
    const layout = locations(paths);
    // The earlier wrappers still load their bundled helpers. On macOS only
    // these entries can be read. Linux also boots its seccomp helper here.
    if (process.platform === "darwin") {
      if (!layout.hidden.includes(layout.program)) layout.hidden.push(layout.program);
      for (const name of ["package.json", "dist/tool-launcher.js", "dist/pi-tools-extension.js",
        "dist/session-view-pty-bridge.js", "node_modules/@lydell"]) {
        const path = join(layout.pkg, name);
        if (!lstatSync(path, { throwIfNoEntry: false })) continue;
        layout.exceptions.push(checked(path, "input"));
        layout.immutable.push(path);
      }
    } else if (layout.program !== layout.pkg) {
      const dependencies = join(layout.pkg, "node_modules");
      layout.hidden = layout.hidden.filter(p => p !== dependencies);
      layout.immutable.push(dependencies);
    }
    layout.immutable.push(layout.program);
    return { ...layout, rules: seatbelt(layout) };
  } catch { return fail(); }
}

/** On Linux, how to make the files of this install its owner's alone to change, or null when they are. Another account
 * that can change them is inside every protection here, so nothing starts until then. A Mac's Homebrew folders belong to
 * its administrators. */
export function ownFilesRepair(): TrustRepair | null {
  if (process.platform !== "linux") return null;
  const file = fileURLToPath(import.meta.url), root = toolrollPackageRoot(), uid = process.geteuid!();
  const owner = lstatSync(root ?? file).uid;
  return trustRepair(file, { owners: [0, owner], stickyAbove: true, ownTree: owner === uid ? root : null });
}

let ready = false;
export const guardAvailable = (): boolean => guardCheck().ok;
/** Whether the guard can start here, and what the system said when it can't. */
export function guardCheck(): { ok: boolean; said: string } {
  try {
    if (ownFilesRepair() !== null) return { ok: false, said: "" };
    if (ready) return { ok: true, said: "" };
    const binary = backend();
    // Reading the hidden file ends with 3: that is a no at once, never one to try again.
    const check = ["/bin/sh", "-c", "/bin/cat /dev/null || exit 1; if /bin/cat /etc/hosts; then exit 3; fi"];
    const target = realpathSync.native("/etc/hosts");
    const args = binary === sandbox
      ? ["-p", "(version 1)(allow default)" + seatbelt({ hidden: [target], exceptions: [], immutable: [], work: [], fixed: [], installs: [], gits: [], inPlace: false, entry: null, own: [], runRoots: [], metadata: [], freshRun: false, keychain: false, alone: false }), ...check]
      : [...namespace, "--tmpfs", "/etc", "--", ...check];
    const start = () => spawnSync(binary, args, { env: {}, stdio: ["ignore", "ignore", "pipe"], encoding: "utf8", timeout: 750 });
    let ran = start();
    // One that ran out of time says nothing about the guard: a busy computer starts programs slowly. And a disk that
    // comes or goes meanwhile stops bubblewrap (NEVER_STARTED). Either way it has to start properly the second time.
    if (ran.status !== 3 && ((ran.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" || (binary === bwrap && ran.status === 1))) ran = start();
    return { ok: ready = ran.status === 0 && ran.error === undefined, said: ran.stderr ?? "" };
  } catch { return { ok: false, said: "" }; }
}
