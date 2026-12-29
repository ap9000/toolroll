import { APPROVE_AGAIN, promisedLimit } from "./launch-access.js";
import { personEnv } from "./program-folders.js";
import { evalHidden } from "./eval-gate.js";
import { INSTANCE_DIR } from "./console-instance.js";
import { ACP_AGENTS, ACP_PROVIDER_IDS, PI_AGENT } from "./acp-agents.js";
import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { readMonitoring } from "./monitoring-settings.js";
import { configBase, existingFolders } from "./names.js";
import { ensureGitViewsRoot, gitViewsRoot } from "./git-views.js";
import { ensurePrivateStateFolder, ensureRunnerProcessFolder, RUNNER_PROCESS_DIR } from "./runner-process.js";

import { DEPS_FOLDER, linkedKey, readyCopy, sharedCopies } from "./shared-deps.js";
import type { LoopbackMode, NetworkProfile } from "./egress.js";
import type { ExecutionProfile } from "./scope.js";
import { HOME_PERSISTENCE, PROTECTED_DIRS, PROTECTED_FILES, namesOf, resolvedPath } from "./startup-files.js";
import { guardAvailable, GUARD_REFUSAL, guardCommand, RUN_FOLDER_PREFIXES, type GuardPaths } from "./toolroll-guard.js";
import { storagePath } from "./storage-path.js";
import { protectedStorageDenies, protectedStorageNames, type ProtectedStorage } from "./protected-storage.js";
import { ensureSecretsDir, legacyLoginFileOf, SECRETS_DIR, secretsDirOf } from "./login-secrets.js";

const ENGINE_IPC_DIR = "engine-ipc";
export const engineIpcDirOf = (stateDir: string): string => join(stateDir, ENGINE_IPC_DIR);
export const engineCliSocketOf = (stateDir: string): string => join(engineIpcDirOf(stateDir), "cli.sock");

function ensureEngineIpcDir(stateDir: string): string {
  const base = realpathSync(stateDir);
  const folder = join(base, ENGINE_IPC_DIR);
  try { mkdirSync(folder, { mode: 0o700 }); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = lstatSync(folder);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`${folder} is not a real directory`);
  return folder;
}

const SECRETS_AND_ENGINE_IPC = new Set([RUNNER_PROCESS_DIR, "backups", SECRETS_DIR, ENGINE_IPC_DIR]);

/** Beside the database: detached run hosts' folder (run-host.ts RUN_HOSTS_DIR), the update's staged runtimes and its
 * control files (toolroll-update.ts, update-primitives.ts). Named here so the fence needs neither module. */
const RUN_HOSTS_DIR = "run-hosts";
const UPDATE_STAGE_DIR = "staged-upgrades";
const UPDATE_CONTROL_FILES = Object.freeze(["toolroll-update.json", "toolroll-update.last.json", "worker-adoption.json"] as const);

/** Folders beside the database that hold files Toolroll writes for one launch, or runs' evidence: denied whatever the
 * state folder is called (agentFence), and made first. coding-context: coding sessions' skills (serve.ts);
 * code-map-delivery: builds' code maps (code-map-admission.ts deliveryRoot). An `evidence` folder there is denied too. */
const RESERVED_STATE_FOLDERS = ["coding-context", "code-map-delivery"] as const;

/** The folder beside the database that holds Flexible threads' own folders (flexible-thread.ts). */
export const FLEXIBLE_THREADS_DIR = "threads";

/** How a launch was fenced, as recorded on the run and said on the task. */
export type FenceMethod = "codex-profile" | "macos-sandbox" | "linux-bubblewrap" | "claude-rules" | "none";

/** Names that are secrets wherever the database lives (used when its folder is shared with other things). */
const SENSITIVE_NAME = /(^up-login\.txt$|token|secret|login|password|credential|vapid|keys?\b|\.pem$|\.key$|^backups$|^evidence$|^remote$|^sign-in\.json$|^monitoring\.json$)/i;

function real(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}

function inside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** Only the plane's recorded repository may supply an own-Git exemption. */
export type WorktreeBinding = { main: string; gitdir: string };
export class CheckoutBindingError extends Error {}
/** One small file read only as the regular file it is: never through a link, never blocking on a FIFO; null otherwise. */
function regularText(path: string): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const held = fstatSync(fd);
    return held.isFile() && held.size <= 64 * 1024 ? readFileSync(fd, "utf8") : null;
  } catch { return null; } finally { if (fd !== null) closeSync(fd); }
}
export const HARDENED_GIT_ARGS = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"] as const;
const GIT_ENV_NAMES = ["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "SystemRoot", "LANG", "LC_ALL", "CODEX_HOME"];
export function checkoutGitEnv(base: Readonly<NodeJS.ProcessEnv> = process.env): Record<string, string> {
  return Object.fromEntries(GIT_ENV_NAMES.flatMap(name => base[name] === undefined ? [] : [[name, base[name]!]]));
}

export function trustedWorktreeBinding(repository: string, worktree: string, poolRoots: readonly (string | null)[] = []): WorktreeBinding {
  const main = real(repository);
  const checkout = real(worktree);
  const fail = () => new CheckoutBindingError("The checkout's Git pointer was changed or its trusted binding could not be verified.");
  const registry = join(main, ".git", "worktrees");
  try {
    // The registry may legitimately contain the destination of an attacker link.
    // Check the recorded name before accepting that destination as this run's checkout.
    if (realpathSync(worktree) !== join(realpathSync(dirname(worktree)), basename(worktree))) throw fail();
    for (const root of poolRoots) {
      if (root === null) continue;
      const components: string[] = [];
      for (let component = resolve(worktree); component !== dirname(component); component = dirname(component)) {
        components.push(component);
        // Permit system aliases above the trusted pool (e.g. /var -> /private/var),
        // but no redirect at or below it, including older checkout names.
        if (real(component) !== real(root) && component !== resolve(root)) continue;
        for (const one of components) if (lstatSync(one).isSymbolicLink()) throw fail();
        break;
      }
    }
    if (!lstatSync(join(main, ".git")).isDirectory() || !lstatSync(registry).isDirectory()) throw fail();
    // The trusted checkout's own worktree registry, never the candidate's configurable Git pointer — read as files, with
    // no git at all (eval-harness review 2, finding 6): the repository's config is shared with every build, so an
    // include naming a FIFO could hold a git read (and dispatch) up; a FIFO or link planted as a registry file is never
    // opened as one (regularText).
    for (const entry of readdirSync(registry)) {
      const path = join(registry, entry);
      if (!lstatSync(path).isDirectory() || !inside(real(path), real(registry))) continue;
      const pointer = regularText(join(path, "gitdir"));
      if (pointer === null || real(pointer.trim()) !== join(checkout, ".git")) continue;
      const gitdir = real(path);
      const common = regularText(join(gitdir, "commondir"));
      if (common === null || worktreeGitDir(checkout) !== gitdir || real(join(gitdir, common.trim())) !== real(join(main, ".git"))) throw fail();
      return { main, gitdir };
    }
  } catch { throw fail(); }
  throw fail();
}

/** Recheck storage aliases at use, keeping every earlier deny. Never pass these names back to unrestricted
 * realpath or split a protected directory to make room for a grant. */
function storageDenySet(names: readonly string[] = [], home = homedir()): Set<string> {
  const paths = new Set(names);
  for (const name of names) paths.add(storagePath(name, home, process.platform).path);
  return paths;
}

function inStorage(path: string, storage: Iterable<string>): boolean {
  const absolute = resolve(path);
  for (const root of storage) if (absolute === root || absolute.startsWith(root.endsWith(sep) ? root : root + sep)) return true;
  return false;
}

/**
 * Every path an agent must not reach: the Toolroll state folder
 * beside the database (all of it, except the folder that holds this run's
 * own worktree), the database itself with its journal files, and
 * `~/.toolroll` or an older `~/.standing-orders` (provider keys and project tool secrets). When the
 * database sits anywhere else (a shared folder), only the database and
 * secret-looking entries there are fenced.
 */
export function agentFence(options: { databaseFile: string | null; worktree: string | null; home?: string; extra?: readonly string[]; boundary?: TaskBoundary | null; binding?: WorktreeBinding | null; runFolders?: RunFolders;
  /** Custom evidence folder (when not beside the database or in ~/.toolroll): denied by path for every launch. */
  evidenceRoot?: string | null;
  /** Protected storage as this launch resolved it (protected-storage.ts); resolved here when not given. */
  protectedStorage?: readonly string[] }): string[] {
  const fence = new Set<string>();
  /** The console's run folder: kept by its own pathname through canonicalization (and its target's too). */
  let runFolder: string | null = null;
  /** Kept by their own pathname alone, never by where a link there leads (the threads folder). */
  const literal = new Set<string>();
  /** Kept by their own pinned pathname and its target, named exactly (never by matching a basename anywhere). */
  const pinned = new Set<string>();
  const home = real(options.home ?? homedir());
  const worktree = options.worktree === null ? null : real(options.worktree);
  if (options.databaseFile !== null && options.databaseFile !== "" && options.databaseFile !== ":memory:") {
    const database = real(options.databaseFile);
    const state = dirname(database);
    // By name, there or not (a journal made later is denied too wherever a fence denies by name: Seatbelt and Codex).
    for (const suffix of ["", "-wal", "-shm", "-journal"]) fence.add(database + suffix);
    // The console's run folder (its discovery sockets, console-instance.ts) beside the database, wherever that is: no
    // build may add, rename or remove anything in it while a console listens there. It is made (owner-only) before any
    // build starts if it isn't there yet, so a build can never be the one to create it — and the fence always has a
    // Whatever is at that path is fenced, always — a folder, a file, a link (the path itself, never only where a link
    // points), a folder holding anything at all — so no build can replace it; when nothing is there it is made first.
    // If it can't be made, the path is fenced anyway: a sandbox that can't cover a missing path refuses to launch
    // rather than run unfenced. The name is Toolroll's own; nothing else belongs there.
    runFolder = join(state, INSTANCE_DIR);
    const present = (): boolean => { try { lstatSync(runFolder!); return true; } catch { return false; } };
    if (!present()) { try { mkdirSync(runFolder, { mode: 0o700 }); } catch { /* fenced below either way */ } }
    fence.add(runFolder);
    const runnerFolder = join(state, RUNNER_PROCESS_DIR);
    try { ensureRunnerProcessFolder(runnerFolder); } catch { /* both the name and its target stay denied */ }
    fence.add(runnerFolder);
    fence.add(real(runnerFolder));
    // Detached run hosts' specs, events and exit records (run-host.ts): made and proved like the runner process folder
    // (owner-only, a real folder at exactly this path), and denied by that pinned path and its target.
    const runHostsFolder = join(state, RUN_HOSTS_DIR);
    try { ensurePrivateStateFolder(runHostsFolder, "run host"); } catch { /* name and target remain denied */ }
    fence.add(runHostsFolder);
    fence.add(real(runHostsFolder));
    pinned.add(runHostsFolder);
    // The update's control paths (toolroll-update.ts): made before any launch (an empty file reads as no record) and
    // denied by name, so an agent that keeps running across an update can never write its journal, its staged
    // runtimes or the adoption record the health check reads, even ones first written after it started.
    const staged = join(state, UPDATE_STAGE_DIR);
    try { ensurePrivateStateFolder(staged, "staged runtimes"); } catch { /* name and target remain denied */ }
    fence.add(staged);
    fence.add(real(staged));
    pinned.add(staged);
    for (const name of UPDATE_CONTROL_FILES) {
      const path = join(state, name);
      try { writeFileSync(path, "", { flag: "wx", mode: 0o600 }); } catch { /* there already, or denied by name anyway */ }
      fence.add(path);
      pinned.add(path);
    }
    // A copy may first appear after launch. Fence its permanent namespace even when empty.
    const backups = join(state, "backups");
    try { mkdirSync(backups, { mode: 0o700 }); } catch { /* name and target remain denied */ }
    fence.add(backups);
    fence.add(real(backups));
    // Each task's kept Codex and Pi sessions (provider-home.ts, pi-build.ts): copied into a launch's own home and back
    // by Toolroll, never reached by any launch, so no run reads or writes another task's session.
    const codexSessions = join(state, CODEX_SESSIONS_DIR);
    try { mkdirSync(codexSessions, { mode: 0o700 }); } catch { /* name and target remain denied */ }
    fence.add(codexSessions);
    fence.add(real(codexSessions));
    const piSessions = join(state, PI_SESSIONS_DIR);
    try { mkdirSync(piSessions, { mode: 0o700 }); } catch { /* name and target remain denied */ }
    fence.add(piSessions);
    fence.add(real(piSessions));
    // Where Toolroll writes what it hands one launch to read (coding sessions' skills, builds' code maps): denied by
    // path, whatever the state folder is called, so no launch reaches another's files there (a launch's own files are
    // granted back one by one). Made first (owner-only), like the folders above, so a launch never creates them.
    for (const name of RESERVED_STATE_FOLDERS) {
      const path = join(state, name);
      try { mkdirSync(path, { mode: 0o700 }); } catch { /* name and target remain denied */ }
      fence.add(path);
      fence.add(real(path));
    }
    // An evidence root beside the database: denied by name, there or not, where the sandbox denies a missing path
    // without making it (Seatbelt; Codex's profile gets the same list); elsewhere when it is there.
    const evidence = join(state, "evidence");
    if (process.platform === "darwin" || existsSync(evidence)) { fence.add(evidence); fence.add(real(evidence)); }
    // Flexible threads' own folders (flexible-thread.ts): denied whole to every launch but a thread's own, whose fence
    // denies the other threads itself (as a checkout pool, its own folder given back). Made first (owner-only) when it
    // isn't there, so every backend denies a folder that exists and a thread made after this launch is inside it; if it
    // can't be made, its name is denied anyway.
    // Only a real folder is the threads folder: a link (or anything else) at that name is denied by its name alone, never
    // followed (its target is neither denied in its place nor taken as holding this launch's own thread), and said; a
    // thread launch refuses it outright (flexible-thread.ts ownFolder).
    const threads = join(state, FLEXIBLE_THREADS_DIR);
    try { mkdirSync(threads, { mode: 0o700 }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") process.stderr.write(`toolroll: fence: couldn't make ${threads} (${(error as Error).message}); it is denied by name, and no Flexible thread starts\n`);
    }
    let threadsFolder = false, threadsThere = false;
    try { const held = lstatSync(threads); threadsThere = true; threadsFolder = held.isDirectory() && !held.isSymbolicLink(); } catch { threadsThere = false; }
    if (threadsThere && !threadsFolder) process.stderr.write(`toolroll: fence: ${threads} isn't a folder (a link?); it is denied by name and never followed\n`);
    const ownThread = threadsFolder && worktree !== null && (worktree === threads || inside(worktree, threads));
    if (!ownThread) { fence.add(threads); literal.add(threads); }
    // Saved credentials (the remembered login, login-secrets.ts) live in a reserved owner-only folder, made here before
    // any launch and denied whole, so one first written after this launch is behind this fence too: a listing can't
    // name a file that isn't there yet, and bubblewrap can't deny one. If it can't be made or proven, its name is
    // denied anyway (and nothing is saved there).
    const secrets = secretsDirOf(state);
    try { ensureSecretsDir(state); } catch { /* name and target remain denied */ }
    fence.add(secrets);
    fence.add(real(secrets));
    // Rust engine CLI IPC socket folder (<stateDir>/engine-ipc/cli.sock): made owner-only before any launch and
    // denied whole (file read/write + Unix socket connect), unconditionally in dedicated and shared state folders.
    const engineIpc = engineIpcDirOf(state);
    try { ensureEngineIpcDir(state); } catch { /* name and target remain denied */ }
    fence.add(engineIpc);
    fence.add(real(engineIpc));
    // An older version's login beside the database: listed below when it is there; by name, there or not, where the
    // sandbox denies a missing path without making it (Seatbelt; Codex's profile gets the same list). On Linux a
    // missing path would be stubbed into being for the launch, and nothing writes that name any more.
    const legacyLogin = legacyLoginFileOf(state);
    if (process.platform === "darwin" || existsSync(legacyLogin)) fence.add(legacyLogin);
    const leadToken = join(state, "lead.token");
    if (process.platform === "darwin" || existsSync(leadToken)) fence.add(leadToken);
    // Only a folder that is Toolroll's own (~/.config/toolroll or an older name,
    // the desktop app's "Toolroll") is fenced whole: a database kept
    // in a shared folder (a projects folder, a test's temp folder) must not
    // fence its neighbours, the repositories agents build among them.
    const dedicated = state !== home && state !== sep && !existsSync(join(state, ".git")) && /standing[\s_-]?orders|toolroll|nightorders/i.test(basename(state));
    // The entries this run's worktree needs stay reachable: the one it lives
    // under, and the repository its git metadata belongs to.
    const keep = new Set<string>();
    for (const needed of [worktree, options.binding?.main ?? null]) {
      if (needed !== null && inside(needed, state)) keep.add(relative(state, needed).split(sep)[0]!);
    }
    let entries: string[] = [];
    try { entries = readdirSync(state); } catch { entries = []; }
    for (const entry of entries) {
      // A repository is work, never a secret.
      if (keep.has(entry) || existsSync(join(state, entry, ".git"))) continue;
      if (dedicated || SENSITIVE_NAME.test(entry)) fence.add(join(state, entry));
    }
  }
  // Protect the approval directory even before its first file is created, and
  // even if the surrounding config directory also contains project worktrees.
  const canvasSettings = join(home, ".config", "toolroll", "canvas");
  fence.add(canvasSettings);
  pinned.add(canvasSettings);
  // The plane's private views of repositories for its own git (git-views.ts): made first, so no build is the one to
  // create them, and denied by name whether or not that worked (a sandbox that can't cover the path refuses to launch).
  try { ensureGitViewsRoot(home); } catch { /* fenced by name below either way */ }
  fence.add(gitViewsRoot(home));
  for (const secrets of existingFolders(home, { dot: true })) fence.add(secrets);
  // Toolroll's config folders (~/.config/toolroll, ~/.config/standing-orders, ~/.config/nightorders, plus XDG_CONFIG_HOME
  // when using the real home) hold lead.token and legacy state even when the active database lives elsewhere.
  const stateDir = options.databaseFile !== null && options.databaseFile !== "" && options.databaseFile !== ":memory:" ? dirname(real(options.databaseFile)) : null;
  const configRoots = new Set<string>([join(home, ".config"), ...(options.home === undefined ? [configBase(process.env, home)] : [])]);
  for (const base of configRoots) {
    for (const folder of existingFolders(base)) {
      const target = real(folder);
      if (stateDir !== null && target === stateDir) continue;
      const holdsNeeded = [worktree, options.binding?.main ?? null].some(needed => needed !== null && (needed === target || inside(needed, target)));
      if (!holdsNeeded) { fence.add(folder); continue; }
      const keepConfig = new Set<string>();
      for (const needed of [worktree, options.binding?.main ?? null]) {
        if (needed !== null && inside(needed, target)) keepConfig.add(relative(target, needed).split(sep)[0]!);
      }
      const leadToken = join(target, "lead.token");
      if (process.platform === "darwin" || existsSync(leadToken)) fence.add(leadToken);
      let entries: string[] = [];
      try { entries = readdirSync(target); } catch { entries = []; }
      for (const entry of entries) {
        if (keepConfig.has(entry) || existsSync(join(target, entry, ".git"))) continue;
        fence.add(join(target, entry));
      }
    }
  }
  // The operator's own Codex home (its sessions, sign-in and history), under every policy version, by name whether or
  // not it is there: no launch reads or writes it. A Codex build signs in and keeps its sessions in a home of its own
  // (provider-home.ts isolatedCodexHome), a sign-ins check reads its sign-in file inside it by name and nothing else.
  for (const path of operatorCodexHomes(home, worktree)) fence.add(path);
  // v104: the folder the audit stream writes to holds the whole instance's history.
  if (options.databaseFile !== null && options.databaseFile !== "" && options.databaseFile !== ":memory:") {
    const stream = readMonitoring(dirname(real(options.databaseFile))).folder?.path;
    if (stream !== undefined) fence.add(real(stream));
  }
  for (const path of options.extra ?? []) fence.add(real(path));
  // Custom evidence folder: denied by both given path and canonical path for every launch, never exemptible.
  if (typeof options.evidenceRoot === "string" && options.evidenceRoot !== "") {
    fence.add(resolve(options.evidenceRoot));
    fence.add(real(options.evidenceRoot));
  }
  // Secret, state, database, explicit-extra and home-config denies are never exemptible.
  const storage = storageDenySet(options.protectedStorage ?? protectedStorageDenies(home), home);
  for (const path of options.boundary?.protectedShell ?? []) if (!storage.has(path)) fence.add(real(path));
  const protectedPaths = new Set([...fence].flatMap(path => literal.has(path) ? [path] : path === runFolder || pinned.has(path) || SECRETS_AND_ENGINE_IPC.has(basename(path)) ? [path, real(path)] : [real(path)]));
  // Protected storage (chat apps, browser profiles, password managers): every launch, every policy, never exemptible,
  // kept by the name it was resolved under as well as where it leads.
  for (const path of storage) protectedPaths.add(path);
  for (const path of options.boundary?.shell ?? []) fence.add(path);
  const binding = options.binding;
  const needed = binding === undefined || binding === null ? [] : [binding.gitdir, real(join(binding.main, ".git"))];
  return [...new Set([...[...fence].flatMap(path => literal.has(path) ? [path] : path === runFolder || pinned.has(path) || SECRETS_AND_ENGINE_IPC.has(basename(path)) ? [path, real(path)] : [real(path)]), ...storage])].filter(path => {
    if (protectedPaths.has(path) || !needed.some(target => target === path || inside(target, path))) return true;
    console.warn(`Dropped build fence entry covering this checkout's own Git data: ${path}`);
    return false;
  }).sort();
}

/**
 * Credentials and agent configuration in the home folder. A build is the
 * operator's own OS user, so without this it could read their SSH keys,
 * cloud logins or another agent's sign-in, or rewrite their own Claude or
 * Codex setup for the next interactive session.
 */
const HOME_CONFIGURATION = [
  ".claude", ".claude.json", ".codex", ".gemini", ".ssh", ".aws", ".gnupg", ".netrc", ".git-credentials", ".kube", join(".config", "gh"), join(".docker", "config.json"),
  // Every ACP agent's own configuration and sign-in (acp-agents.ts): fenced from every build but that agent's own.
  ...ACP_PROVIDER_IDS.flatMap(id => ACP_AGENTS[id].home),
  // Pi's configuration and sign-ins (~/.pi/agent): fenced from every build but Pi's own.
  ...PI_AGENT.home,
];
/** What a provider's own CLI reads to sign in and keep its sessions. Gemini, Codex and Pi use private launch folders. */
const PROVIDER_HOME: Record<string, readonly string[]> = {
  claude: [".claude", ".claude.json"], gemini: [], codex: [], openrouter: [], pi: [],
  // Each ACP agent keeps its own configuration and sign-in where its row says (acp-agents.ts).
  ...Object.fromEntries(ACP_PROVIDER_IDS.map(id => [id, ACP_AGENTS[id].home])),
};
/** What Claude's own file tools refuse inside its home: the CLI reads these itself, its model never needs to. */
const CLAUDE_FILE_TOOL_HOME = [".claude.json", join(".claude", ".credentials.json"), join(".claude", "settings.json"), join(".claude", "settings.local.json"), ".npmrc"];

/** The task's boundary: `shell` joins the OS fence; `fileTools` only Claude's file-tool deny rules; `readOnly` and
 * `lookup` are other tasks' git metadata and checkout roots (see FenceGrants). */
export type TaskBoundary = { protectedShell?: string[]; shell: string[]; fileTools: string[]; readOnly: string[]; lookup: string[];
  /** Every home configuration name the launch may not reach, by name, whether or not it exists now (macOS: Seatbelt
   * denies a path that isn't there yet, so a build can't create it, or later replace it with a link). */
  homeNames?: string[] };

/**
 * Everything outside a task's own folders that a build could otherwise
 * reach: the home configuration above, the other repositories beside its
 * project (and other tasks' worktrees beside its own), and the project's
 * primary checkout — all but its `.git`, which the worktree's git needs.
 * The task's worktree, the files Toolroll makes for the run (in the
 * system temp folder) and everything else stay as they are.
 */
export function taskBoundary(options: { worktree: string; provider: string; home?: string; binding?: WorktreeBinding | null; policy?: FencePolicy; storage?: ProtectedStorage }): TaskBoundary {
  const home = real(options.home ?? homedir());
  const worktree = real(options.worktree);
  const main = options.binding?.main ?? null;
  const gitdir = options.binding?.gitdir ?? null;
  const needed = [worktree, main, gitdir].filter((path): path is string => path !== null);
  const own = new Set(PROVIDER_HOME[options.provider] ?? []);
  const present = (names: readonly string[]) => names.map(name => join(home, name)).filter(path => existsSync(path)).map(real);
  // Policy v2 (docs/plans/sandbox-parity.md §1.2): the home folder, the repositories beside this one and the project's
  // primary checkout are read as Anthropic's sandbox runtime reads them; only writes to the primary checkout stay denied.
  // Protected storage by name, under both policies (protected-storage.ts): never part of the v1-only home configuration.
  const storage = options.storage?.names ?? protectedStorageNames(home);
  if ((options.policy ?? 1) === 2) return v2Boundary(worktree, main, gitdir, storage);
  const shell = new Set(present(HOME_CONFIGURATION.filter(name => !own.has(name))));
  const protectedShell = [...shell, ...storage];
  const repository = (path: string) => existsSync(join(path, ".git"));
  for (const parent of new Set([dirname(worktree), ...(main === null ? [] : [dirname(main)])])) {
    // Home contains toolchain clones such as .nvm and .oh-my-zsh. The
    // explicit configuration fence above owns home, not repository discovery.
    if (real(parent) === home) continue;
    let entries: string[] = [];
    try { entries = readdirSync(parent); } catch { entries = []; }
    for (const entry of entries) {
      if (entry.startsWith(".")) continue;
      const candidate = join(parent, entry);
      if (!repository(candidate)) continue;
      const path = real(candidate);
      if (needed.some(target => target === path || inside(target, path))) continue;
      shell.add(path);
    }
  }
  if (main !== null && main !== worktree) {
    let entries: string[] = [];
    try { entries = readdirSync(main); } catch { entries = []; }
    for (const entry of entries) {
      const path = join(main, entry);
      if (entry !== ".git" && path !== worktree && !inside(worktree, path)) shell.add(path);
    }
  }
  const { readOnly, lookup } = siblingGitData(main, gitdir);
  const fileTools = options.provider === "claude" ? present(CLAUDE_FILE_TOOL_HOME).filter(path => !shell.has(path)) : [];
  // By name too, present or not: a build started while ~/.codex is absent must never make it (and later swap it for a
  // link while a sign-ins check reads through it). The sandbox runtime takes them as read and write denies by name.
  const homeNames = HOME_CONFIGURATION.filter(name => !own.has(name)).map(name => join(home, name)).sort();
  return { protectedShell, shell: [...shell].sort(), fileTools: fileTools.sort(), readOnly: [...readOnly].sort(), lookup: [...lookup].sort(), homeNames };
}

/** A v2 boundary: nothing of the home folder, the repositories beside this one or the primary checkout is denied to
 * read; the primary checkout (all but its `.git`, which this worktree's Git needs) is never written; other tasks' Git
 * metadata is read, never written, as under v1. */
function v2Boundary(worktree: string, main: string | null, gitdir: string | null, storage: readonly string[]): TaskBoundary {
  const noWrite = new Set<string>();
  if (main !== null && main !== worktree) {
    let entries: string[] = [];
    try { entries = readdirSync(main); } catch { entries = []; }
    for (const entry of entries) {
      const path = join(main, entry);
      if (entry !== ".git" && path !== worktree && !inside(worktree, path)) noWrite.add(path);
    }
  }
  const { readOnly, lookup } = siblingGitData(main, gitdir);
  for (const path of noWrite) readOnly.add(path);
  return { protectedShell: [...storage], shell: [], fileTools: [], readOnly: [...readOnly].sort(), lookup: [...lookup].sort(), homeNames: [] };
}

/**
 * Git needs this worktree's metadata and the shared objects/refs, but must not prune or rewrite the metadata of another
 * task's checkout. It still reads that metadata (gc keeps what a sibling's HEAD and index reach) and looks up the
 * checkout it names: a checkout it can't see is one `git worktree prune` deletes the entry of.
 */
function siblingGitData(main: string | null, gitdir: string | null): { readOnly: Set<string>; lookup: Set<string> } {
  const readOnly = new Set<string>();
  const lookup = new Set<string>();
  if (gitdir !== null && main !== null) {
    const siblings = dirname(gitdir);
    let entries: string[] = [];
    try { entries = readdirSync(siblings); } catch { entries = []; }
    for (const entry of entries) {
      // Only a plain folder, by the name git gave it: a link a build planted here (to ~/.toolroll, say) is never
      // followed into a grant, which a sandbox that lets the more specific path win would honour over the fence.
      const path = join(siblings, entry);
      if (path === gitdir) continue;
      try { if (!lstatSync(path).isDirectory()) continue; } catch { continue; }
      readOnly.add(path);
      let pointer: string | undefined;
      try { pointer = readFileSync(join(path, "gitdir"), "utf8").trim(); } catch { pointer = undefined; }
      if (pointer === undefined || pointer === "" || !isAbsolute(pointer)) continue;
      const checkout = dirname(real(pointer));
      // The entry's pointer is build-writable: look up only a checkout whose own .git names this entry back, as git
      // links a real one, so a planted pointer can't lift a fenced path's metadata.
      if (worktreeGitDir(checkout) !== path) continue;
      lookup.add(checkout);
      lookup.add(join(checkout, ".git"));
    }
  }
  return { readOnly, lookup };
}

/** Where launches keep their private folders: `root` (the system temp folder) and, on a Mac, `also` the short shared one
 * a check's launch folder is made in (/private/tmp, so its unix sockets fit); `own` is this launch's. */
export type RunFolders = { root: string; own: string | null; also?: string[];
  /** This launch's other private folders, read and written like `own` (a Codex build's own home inside the OS fence). */
  alsoOwn?: string[] };
/** The prefixes of every launch's private folders: its tools' config and a Codex build's own home (and a check's). */
export { RUN_FOLDER_PREFIXES };
export { PROTECTED_DIRS, PROTECTED_FILES };

export function runFolders(own: string | null, root?: string): RunFolders {
  // The system's own roots (not one a caller names): on a Mac, checks' launch folders are under the short one too.
  const also = root === undefined && process.platform === "darwin" && existsSync(CHECK_LAUNCH_ROOT_MACOS) ? [CHECK_LAUNCH_ROOT_MACOS] : [];
  return { root: real(root ?? tmpdir()), own: own === null ? null : real(own), ...(also.length === 0 ? {} : { also }) };
}

/** Where a check's launch folder is made on a Mac: a short shared folder, so its TMPDIR leaves room for a unix socket
 * path (about 104 bytes). */
const CHECK_LAUNCH_ROOT_MACOS = "/private/tmp";
/** The folder a check's launch folder is made in: on a Mac the short one, elsewhere the system temp folder. */
export const checkLaunchRoot = (): string => process.platform === "darwin" && existsSync(CHECK_LAUNCH_ROOT_MACOS) ? CHECK_LAUNCH_ROOT_MACOS : tmpdir();

/** Every root launch folders are made under (the system temp folder, and on a Mac the short shared one). */
const runRoots = (folders: RunFolders): string[] => [folders.root, ...(folders.also ?? [])];

/**
 * What a fence gives back beside its denied paths. `readOnly` is read, never written (other tasks' git metadata, the
 * primary checkout under v2); `readable` is read inside a denied folder (the shared dependencies this checkout links);
 * `lookup` is kept for Codex (looked up, never listed); `runFolders` names this launch's own private folder and where
 * the others are; `pool` denies the plane's checkout pools around this build's own checkout (CheckoutPool).
 */
export type FenceGrants = { guard?: GuardPaths; readOnly: string[]; readable: string[]; lookup: string[]; runFolders?: RunFolders; pool?: CheckoutPool; network?: NetworkFence; writes?: WriteAllowlist;
  /** Which `readable` entries are one exact file: read with no listing of its folder, so a sibling stays denied. */
  exactFiles?: string[];
  /** The `exactFiles` that must be regular files (fenceFor's: a code map, skill files). Each is read by its own path
   * only while it is one; one that has become a folder or a link opens nothing, on any backend (exactFileReads). */
  exactRegular?: string[];
  /** Expected SHA-256 digest of each pinned regular `exactFiles` entry, re-checked right at spawn (exactFileReads). */
  exactDigests?: Record<string, string>;
  /** Canonical ancestor folders of pinned `exactFiles` that must stay real non-symlink directories right at spawn. */
  exactFolders?: string[];
  /** Policy v1: the home configuration names denied by name, present or not (TaskBoundary.homeNames). */
  homeNames?: string[];
  /** macOS: the project's sealed mach services beyond the runtime's baseline (its `allowMachLookup`). */
  machLookup?: string[];
  /** macOS: the keychain's services (securityd), denied to every launch without it (sandbox-runtime.ts
   * SEATBELT_NO_KEYCHAIN). Only fenceFor gives it, to a build's agent. Never a check's (one with sign-ins gets those in
   * its environment, invoke.ts keychainSignIns), never a tool server's (serverGrantsOf). */
  keychain?: true;
  /** macOS: a project check's launch, or a flow script zone's with approved browser use, whose Chromium may start
   * (sandbox-runtime.ts SEATBELT_CHROMIUM). fenceFor sets it: always for kind "check", for kind "flow" only when
   * its caller proved the approval (flow-browser.ts). A build's launch gets it in Fast mode only (ownToolsInFastMode). */
  browser?: true;
  /** macOS: a database server of the launch's own may start (sandbox-runtime.ts SEATBELT_LOCAL_DATABASE). Fast mode only
   * (ownToolsInFastMode). */
  localDatabase?: true;
  /** A `sign-ins` check's exact sign-in files, read again inside the home denies (check-access.ts, signInGrants). */
  signIns?: SignInGrants;
  /** Never written, wherever the launch writes (homeWriteDenies): what runs for the operator next or signs them in. */
  writeDenies?: string[];
  /** Protected storage (protected-storage.ts): denied to read and write by every backend, and no grant equal to or
   * inside one survives (a sandbox that lets the more specific path win can't reopen it). */
  protectedStorage?: string[];
  storageHome?: string;
  /** A Flexible thread's launch (flexible-thread.ts): none of the sandbox runtime's shared write folders (/tmp/claude),
   * which every other launch on this computer may also write; its temp is its own. */
  noSharedTemp?: true;
  /** Private-only write policy (reviews and review checks): allows ONLY explicit run-private paths and standard
   * character devices, excluding shared temp (/tmp/claude, /private/tmp/claude) and all home convenience directories
   * (~/.npm/_logs, ~/.claude/debug, etc.). */
  privateWritesOnly?: true;
  /** Denied to read, never to write (a Flexible thread's state folder: its own folder inside it is read back, and
   * written only where its write allowlist says, which a write deny around it would take away). */
  readDenyOnly?: string[];
  /** Read back inside the pool deny instead of the whole own folder (a Flexible thread's: its repository, temp, caches
   * and configuration home). On Linux the runtime binds a read-back path read-only after it binds the write paths, so a
   * read-back of a folder that holds write paths would leave them read-only; naming the parts keeps them writable. */
  ownReadBack?: string[] };

export { WRITES_DEFAULT, type WritesMode } from "./writes-mode.js";

/**
 * The only places a `workspace` build writes: `subpaths`, each a folder (or file) writable whole, and `prefixes`, a file
 * with the temporary names it is atomically replaced through, or a folder named by a pattern (a regex on macOS;
 * elsewhere the path alone, when it exists). Everything else is read-only to the build; its fence's denies and read-only grants still hold inside these.
 */
export type WriteAllowlist = { subpaths: string[]; prefixes: WritePrefix[] };
/** A file or folder named by `path` followed by what `suffix` (a regular expression, anchored at its end) allows. */
type WritePrefix = { path: string; suffix: string };

/** Claude's transcript folder for a working folder: its path with every character but a letter or digit made `-`
 * (Claude Code's own naming; a name over 200 characters gets a suffix, so it is granted by prefix). */
export function claudeProjectFolder(home: string, cwd: string): { path: string; byPrefix: boolean } {
  const slug = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  return slug.length > 200 ? { path: join(home, ".claude", "projects", slug.slice(0, 200)), byPrefix: true } : { path: join(home, ".claude", "projects", slug), byPrefix: false };
}

/**
 * A folder a write grant may name: made when absent, then only as the real folder it is — never a link, nor reached
 * through one (its real path is its parent's real path and its own name). A build can rewrite what it may write, so a
 * folder it was given could otherwise come back as a link to anywhere and be granted, followed, on its next launch.
 * Null when it isn't such a folder: nothing is granted, and the write it was for fails.
 */
export function grantFolder(path: string, create = true): string | null {
  if (create) { try { mkdirSync(path, { recursive: true, mode: 0o700 }); } catch { /* checked below */ } }
  try {
    const held = lstatSync(path);
    if (held.isSymbolicLink() || !held.isDirectory()) return null;
    // Nor through a link of this user's anywhere above it (a system alias, /var → /private/var, is root's and fine).
    const uid = process.getuid?.();
    for (let folder = dirname(resolve(path)); folder !== dirname(folder); folder = dirname(folder)) {
      const above = lstatSync(folder);
      if (above.isSymbolicLink() && (uid === undefined || above.uid === uid)) return null;
    }
    const at = realpathSync(path);
    return at === join(realpathSync(dirname(path)), basename(path)) ? at : null;
  } catch {
    return null;
  }
}

/**
 * The data folders an ACP agent writes besides a ~/.local/share|state root, per agent, only where known: Goose's
 * sessions and state; Qwen Code (a Gemini CLI fork) its history and temp, as Gemini measured. An agent not listed
 * (Cursor, Cline: their settings sit among their data) writes nothing of its own under a workspace build until its
 * layout is measured; a project using one chooses `anywhere`.
 */
const ACP_DATA: Readonly<Record<string, readonly string[]>> = {
  goose: [".local/share/goose", ".local/state/goose"],
  qwen: [".qwen/tmp", ".qwen/history"],
  antigravity: [".gemini/antigravity-cli", ".gemini/tmp", ".gemini/logs"],
  grok: [".grok/sessions"],
};

/** The suffix Claude Code gives a transcript folder whose name it shortened: `-` and a hash, nothing else. */
const CLAUDE_SHORTENED = "-[a-z0-9]+(/|$)";
/** A file and the temporary names it is replaced through (`name.tmp-1`, `name.json.12345`), never a folder below it. */
const ATOMIC_NAMES = "([.~][^/]*)?$";

/** The parts of a repository's shared Git data a commit in a worktree writes: objects, refs and their logs (and the
 * packed refs). Its config, hooks, info, other worktrees' data and submodules' are never among them. */
function commitGitData(common: string): { subpaths: string[]; prefixes: WritePrefix[]; readOnly: string[] } {
  const made = (path: string): string => { try { mkdirSync(path, { recursive: true }); } catch { /* granted as named */ } return real(path); };
  return {
    subpaths: ["objects", "refs", "logs"].map(name => grantFolder(join(common, name))).filter((path): path is string => path !== null),
    prefixes: [{ path: join(common, "packed-refs"), suffix: ATOMIC_NAMES }],
    // Alternates there would let objects come from anywhere.
    readOnly: [made(join(common, "objects", "info"))],
  };
}

/**
 * What a `workspace` build writes and what it loses (arc 2): its checkout, its checkout's Git data (less the shared
 * repository's config, hooks and info, which Git runs or reads as commands), its own launch folder (its temp is there),
 * its project's cache folder, the terminal devices, and only the provider state its CLI must write (measured: Claude's
 * transcript folder for this checkout; Gemini's history, temp and project list; an ACP agent's own folders). The
 * folders named here are made first, so the provider never has to make them where it can't. `deny` is what this
 * provider must not even read (Claude's live sessions' keys).
 */
export function writeAllowlist(options: {
  provider: string;
  home: string;
  worktree: string;
  binding: WorktreeBinding | null;
  launchFolder: string | null;
  cache: string | null;
  /** Narrow workspace access to read-only (investigate mode): checkout and git data stay write-denied. */
  readOnlyWorkspace?: boolean;
  /** A View launch has no writable Claude transcript folder. */
  privateSession?: boolean;
  /** Private-only write policy (reviews & review checks): excludes workspace, caches, and all provider home write dirs. */
  privateOnly?: boolean;
  /** Run-private folders outside the checkout that remain writable in read-only mode (e.g. handoff output dir). */
  extraWritable?: readonly string[];
}): { writes: WriteAllowlist; readOnly: string[]; deny: string[] } {
  const home = real(options.home);
  const worktree = real(options.worktree);
  const privateOnly = options.privateOnly === true;
  const readOnlyWorkspace = options.readOnlyWorkspace === true || privateOnly;
  const subpaths = new Set<string>(readOnlyWorkspace ? [] : [worktree]);
  const prefixes = new Map<string, WritePrefix>();
  const readOnly = new Set<string>(readOnlyWorkspace ? [worktree] : []);
  const deny = new Set<string>();
  const made = (path: string): string => { try { mkdirSync(path, { recursive: true, mode: 0o700 }); } catch { /* granted as named either way */ } return real(path); };
  const grant = (path: string, create = true) => { const at = grantFolder(path, create); if (at !== null) subpaths.add(at); };
  if (options.binding !== null) {
    const common = real(join(options.binding.main, ".git"));
    const gitdir = real(options.binding.gitdir);
    if (readOnlyWorkspace) {
      readOnly.add(gitdir);
      readOnly.add(common);
    } else {
      grant(gitdir, false);
      // The shared Git data a commit writes, and nothing Git reads as commands or settings: the shared config (filters,
      // hooks path, fsmonitor), hooks, info (attributes, excludes), other worktrees' data and submodules' stay as they are.
      const data = commitGitData(common);
      for (const path of data.subpaths) subpaths.add(path);
      for (const one of data.prefixes) prefixes.set(`${one.path}\0${one.suffix}`, one);
      for (const path of data.readOnly) readOnly.add(path);
      // This worktree's own settings file, present (empty) so it is held read-only everywhere, a bind included.
      const own = join(gitdir, "config.worktree");
      try { if (!existsSync(own)) writeFileSync(own, "", { mode: 0o644, flag: "wx" }); } catch { /* held read-only by name */ }
      readOnly.add(own);
    }
  }
  for (const path of options.extraWritable ?? []) grant(path, true);
  if (options.launchFolder !== null) grant(options.launchFolder, false);
  if (!readOnlyWorkspace && options.cache !== null) {
    // Never grant a repository-wide cache folder (or an ancestor of it) writable: only a checkout-specific subfolder may be granted.
    const repoCache = options.binding === null ? null : real(buildCacheFolder(options.binding.main, home));
    const requestedCache = real(options.cache);
    if (repoCache === null || (requestedCache !== repoCache && !inside(repoCache, requestedCache))) {
      grant(options.cache);
    }
  }
  if (options.provider === "claude") {
    if (!privateOnly && !options.privateSession) {
      const folder = claudeProjectFolder(home, worktree);
      if (folder.byPrefix) { made(dirname(folder.path)); prefixes.set(folder.path, { path: folder.path, suffix: CLAUDE_SHORTENED }); }
      else grant(folder.path);
    }
    deny.add(join(home, ".claude", "sessions"));
  } else if (options.provider === "pi") {
    // A Pi build signs in and works in a folder of its launch's own (pi-build.ts isolatedPiHome, a run folder): nothing
    // of the operator's Pi folder is written (its sign-ins file resolves `!command` keys, its settings, extensions,
    // skills and instructions load in their next session). Its MCP servers' own sign-ins are never read: a build loads
    // none of them (--no-mcp).
    deny.add(join(home, ".pi", "agent", "mcp-auth.json"));
  } else if (Object.hasOwn(ACP_AGENTS, options.provider)) {
    // An ACP agent's configuration stays read-only whole (its MCP servers, hooks, plugins, agents and commands could
    // otherwise be planted for the operator's next session of it); only its known data folders are written (ACP_DATA).
    if (!privateOnly) {
      for (const name of ACP_AGENTS[options.provider as keyof typeof ACP_AGENTS].home) if (/^\.local\/(share|state)\//.test(name)) grant(join(home, name));
      for (const name of ACP_DATA[options.provider] ?? []) grant(join(home, name));
    }
  }
  return { writes: { subpaths: [...subpaths].sort(), prefixes: [...prefixes.values()].sort((a, b) => a.path.localeCompare(b.path)) }, readOnly: [...readOnly].sort(), deny: [...deny].sort() };
}

/** Where a project's builds keep their package caches: parent namespace per project below the user's cache folder
 * (never granted writable as a whole — each checkout receives its own isolated subfolder via `checkoutBuildCacheFolder`),
 * never used by the plane's own tools. */
export function buildCacheFolder(repo: string, home: string = homedir(), platform: NodeJS.Platform = process.platform, env: Readonly<Record<string, string | undefined>> = process.env): string {
  const root = platform === "darwin" ? join(home, "Library", "Caches") : env["XDG_CACHE_HOME"] !== undefined && isAbsolute(env["XDG_CACHE_HOME"]) ? env["XDG_CACHE_HOME"] : join(home, ".cache");
  return join(root, "toolroll-builds", createHash("sha256").update(real(repo)).digest("hex").slice(0, 16));
}

/** Per-checkout writable package cache folder inside the project's cache namespace: parallel checkouts of the same
 * repository never share a writable cache directory (including Corepack, Cargo, npm, pnpm, yarn, pip, etc.). */
export function checkoutBuildCacheFolder(repo: string, worktree: string, home: string = homedir(), platform: NodeJS.Platform = process.platform, env: Readonly<Record<string, string | undefined>> = process.env): string {
  return join(buildCacheFolder(repo, home, platform, env), "checkouts", createHash("sha256").update(real(worktree)).digest("hex").slice(0, 16));
}

/** Best-effort removal of a removed checkout's private cache folder, refusing to follow symlinks. */
export function removeCheckoutBuildCache(repo: string, worktree: string, home: string = homedir(), platform: NodeJS.Platform = process.platform, env: Readonly<Record<string, string | undefined>> = process.env): void {
  const repoCache = buildCacheFolder(repo, home, platform, env);
  const checkoutsDir = join(repoCache, "checkouts");
  const target = checkoutBuildCacheFolder(repo, worktree, home, platform, env);
  try {
    if (lstatSync(repoCache).isSymbolicLink() || lstatSync(checkoutsDir).isSymbolicLink()) return;
    const st = lstatSync(target);
    if (st.isSymbolicLink()) {
      rmSync(target, { force: true });
      return;
    }
    if (!st.isDirectory()) return;
    if (dirname(realpathSync(target)) !== realpathSync(checkoutsDir)) return;
    rmSync(target, { recursive: true, force: true });
  } catch { /* absent or already cleaned */ }
}

/** The plain settings of Toolroll's own environment an agent it launches may start with (its path, locale, terminal,
 * time zone and who is signed in to this computer): never a token, key or provider variable. */
export const PLAIN_AGENT_ENV: readonly string[] = ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "LC_MESSAGES", "TERM", "TZ", "USER", "LOGNAME", "SHELL", "COLORTERM"];
export function plainAgentEnv(base: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const env = personEnv(base);
  return Object.fromEntries(PLAIN_AGENT_ENV.flatMap(name => env[name] === undefined ? [] : [[name, env[name]!]]));
}

/** The environment that points a build's package managers at its project's cache folder, not the user's own. */
export function buildCacheEnv(folder: string): Record<string, string> {
  const at = (name: string) => join(folder, name);
  return {
    npm_config_cache: at("npm"), npm_config_store_dir: at("pnpm"), YARN_CACHE_FOLDER: at("yarn"), BUN_INSTALL_CACHE_DIR: at("bun"),
    COREPACK_HOME: at("corepack"), npm_config_devdir: at("node-gyp"), PIP_CACHE_DIR: at("pip"), UV_CACHE_DIR: at("uv"),
    GOCACHE: at("go-build"), GOMODCACHE: at("go-mod"), CARGO_HOME: at("cargo"), GRADLE_USER_HOME: at("gradle"),
    DENO_DIR: at("deno"), XDG_CACHE_HOME: at("xdg"),
  };
}

/**
 * A launch's network confinement (egress.ts). `open`: the network as it always was. `allowlist`: nothing leaves the
 * machine but through the run's own proxy (`proxyPort`, which admits only this run's `token`); the run's tool broker
 * (`brokerPorts`, at most one) rides the sandbox runtime's second relay; this machine's other local services are
 * reachable only under `loopback: "any"`; unix sockets only under `socketRoots` (macOS).
 */
export type NetworkFence =
  | { mode: "open" }
  | { mode: "allowlist"; proxyPort: number; brokerPorts: number[]; loopback: LoopbackMode; socketRoots: string[]; token?: string; listenPort?: number };

/** A computer-use launch always occupies the single broker slot behind the proxy. */
export function computerNetwork(policy: Pick<NetworkProfile, "mode">, proxy: { port: number; secret: string }, broker: number, socketRoots: string[]): NetworkFence {
  if (policy.mode !== "allowlist" || ![proxy.port, broker].every(port => Number.isInteger(port) && port > 0 && port <= 65535) || proxy.port === broker || !proxy.secret) throw Error("Computer use requires a private network proxy.");
  return { mode: "allowlist", proxyPort: proxy.port, brokerPorts: [broker], loopback: "proxy-only", socketRoots, token: proxy.secret };
}

export const NO_GRANTS: FenceGrants = { readOnly: [], readable: [], lookup: [] };

/**
 * The plane's checkout pools, denied whole: every project's worktrees, and any made there after launch. `agentFence`
 * drops a path at or above the checkout, so the deny lives here and each sandbox gives back, right after it, only
 * `own` (this build's checkout, read and written) and `lookup` (the folders between, looked up, never listed).
 */
export type CheckoutPool = { deny: string[]; own: string | null; lookup: string[]; gitPaths?: string[];
  /** Policy v2 (owner Q-C): other tasks' checkouts are read, never written (agents can work together); v1 denies both. */
  readable?: true;
  /** Folders inside the pool that stay denied whole whatever the policy (flows' scratch folders hold their inputs and
   * outputs), this launch's own folder given back. */
  sealed?: string[] };

/**
 * The pool deny for one launch. `roots` come from the plane's own records (the pool beside the database, and the one
 * the recorded checkout was made in), never from the checkout. A root that holds this checkout's own Git data (the
 * binding's gitdir or the repository's .git) is never denied whole: it is split around that data instead, entry by
 * entry, so it is denied as far as it can be (fail closed by denying more, never by refusing). A root inside the
 * checkout, the home folder, a folder above it or / is left alone: the first is the build's own work, the others the
 * whole machine.
 */
export function checkoutPool(options: { roots: readonly (string | null)[]; worktree: string | null; binding?: WorktreeBinding | null; home?: string },
  list: (path: string) => string[] = path => readdirSync(path)): CheckoutPool {
  const own = options.worktree === null ? null : real(options.worktree);
  const home = real(options.home ?? homedir());
  const binding = options.binding ?? null;
  const needed = binding === null ? [] : [realpathSync(binding.gitdir), realpathSync(join(binding.main, ".git"))];
  const deny = new Set<string>();
  const visited = new Set<string>();
  const split = (input: string): void => {
    const path = realpathSync(input);
    if (visited.has(path)) return;
    visited.add(path);
    if (!needed.some(target => target === path || inside(target, path))) { deny.add(path); return; }
    if (needed.includes(path)) return;
    const entries = list(path); // An unreadable pool must refuse preparation, never silently widen access.
    for (const entry of entries) split(join(path, entry));
  };
  for (const root of options.roots) {
    if (root === null || !existsSync(root)) continue;
    const path = real(root);
    if (path === dirname(path) || path === home || inside(home, path) || (own !== null && (path === own || inside(path, own)))) continue;
    split(path);
  }
  const holding = own === null ? [] : [...deny].filter(path => inside(own, path));
  const lookup = new Set<string>([...visited].filter(path => needed.some(target => inside(target, path))));
  for (const path of holding) for (let folder = dirname(own!); folder === path || inside(folder, path); folder = dirname(folder)) lookup.add(folder);
  return { deny: [...deny].sort(), own: holding.length === 0 ? null : own, lookup: [...lookup].sort(), ...(needed.length === 0 ? {} : { gitPaths: needed }) };
}

/** The grants for one build: its task boundary's git rules, the shared dependencies its checkout links, and the
 * checkout pools (`poolRoots`, from the plane's records) denied around its own checkout. */
export function fenceGrants(options: { databaseFile: string | null; worktree: string | null; boundary?: TaskBoundary | null; runFolders?: RunFolders;
  linked?: { repo: string; setupDigest: string | null } | null; poolRoots?: readonly (string | null)[]; binding?: WorktreeBinding | null; home?: string }): FenceGrants {
  const readable: string[] = [];
  const lookup = [...options.boundary?.lookup ?? []];
  if (options.databaseFile !== null && options.databaseFile !== "" && options.databaseFile !== ":memory:" && options.worktree !== null && options.linked != null) {
    // The link note names the copy as the plane wrote it; the sandbox sees real paths. The note is in the build's own
    // checkout, so it is only a hint: the copy must be a ready one the plane made for this run's project under the
    // setup it stamped on this checkout, or nothing is granted.
    const written = join(dirname(options.databaseFile), DEPS_FOLDER);
    const deps = join(dirname(real(options.databaseFile)), DEPS_FOLDER);
    const key = linkedKey(options.worktree, written) ?? linkedKey(options.worktree, deps);
    const linked = options.linked;
    const copy = key === null || !/^[0-9a-f]{24}$/.test(key) ? undefined : sharedCopies(deps).find(one => one.key === key);
    const ours = copy !== undefined && !copy.retired && copy.repo === linked.repo && linked.setupDigest !== null && readySetup(deps, key!) === linked.setupDigest && readyCopy(deps, key!) !== null;
    if (ours && key !== null && existsSync(join(deps, key, "node_modules"))) {
      lookup.push(deps, join(deps, key));
      readable.push(join(deps, key, "node_modules"));
    }
  }
  const pool = options.poolRoots === undefined ? undefined : checkoutPool({ roots: options.poolRoots, worktree: options.worktree, binding: options.binding ?? null, ...(options.home === undefined ? {} : { home: options.home }) });
  return { readOnly: [...options.boundary?.readOnly ?? []], readable, lookup: [...new Set(lookup)].sort(), ...(options.runFolders === undefined ? {} : { runFolders: options.runFolders }),
    ...(options.boundary?.homeNames === undefined || options.boundary.homeNames.length === 0 ? {} : { homeNames: [...options.boundary.homeNames] }),
    ...(pool === undefined || pool.deny.length === 0 ? {} : { pool }) };
}

/** The setup a shared copy was installed by (its ready note), or null. */
function readySetup(deps: string, key: string): string | null {
  try { const setup = (JSON.parse(readFileSync(join(deps, key, "ready.json"), "utf8")) as { setup?: unknown }).setup; return typeof setup === "string" ? setup : null; } catch { return null; }
}

/**
 * Git settings every fenced build runs with (GIT_CONFIG_COUNT, after any the
 * caller already set): `git gc` never expires a reflog, so it never rewrites
 * another task's reflog, which the fence would refuse mid-collection.
 */
export function fencedGitEnv(base: Readonly<Record<string, string | undefined>> = process.env): Record<string, string> {
  const count = Number.parseInt(base["GIT_CONFIG_COUNT"] ?? "0", 10);
  const start = Number.isInteger(count) && count > 0 ? count : 0;
  const settings = [["gc.reflogExpire", "never"], ["gc.reflogExpireUnreachable", "never"]] as const;
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(start + settings.length) };
  settings.forEach(([key, value], index) => { env[`GIT_CONFIG_KEY_${start + index}`] = key; env[`GIT_CONFIG_VALUE_${start + index}`] = value; });
  return env;
}

/** The repository a git worktree belongs to (its `.git` file names the main repository's git folder). */
function worktreeGitDir(worktree: string): string | null {
  try {
    // The candidate's own pointer file: a FIFO or link there is never opened (review 2, finding 6).
    const text = regularText(join(worktree, ".git"));
    const pointer = text === null ? undefined : /^gitdir:\s*(.+)$/m.exec(text)?.[1]?.trim();
    return pointer === undefined ? null : real(isAbsolute(pointer) ? pointer : join(worktree, pointer));
  } catch {
    return null;
  }
}

/** Where the operator's own Codex keeps its state, as Toolroll's own process resolves it (its CODEX_HOME, else
 * ~/.codex), spelled and resolved: never the home folder or one above it, nor one holding the launch's checkout. */
function operatorCodexHomes(home: string, worktree: string | null = null, env: Readonly<Record<string, string | undefined>> = process.env): string[] {
  const named = env["CODEX_HOME"];
  const candidates = [join(home, ".codex"), ...(named !== undefined && isAbsolute(named) ? [named] : [])].flatMap(path => [path, resolvedPath(path)]);
  // On Linux a missing path would be stubbed into being for the launch: there, only one that is there.
  return [...new Set(candidates)].filter(path => path !== sep && path !== home && !inside(home, path) && !(worktree !== null && (worktree === path || inside(worktree, path)))
    && (process.platform !== "linux" || existsSync(path)));
}

/** Where each task's Codex sessions are kept between its launches, beside the database (agentFence denies the
 * folder to every launch). */
const CODEX_SESSIONS_DIR = "codex-sessions";
/** Where each task's Pi sessions are kept between its launches, beside the database (denied to every launch). */
export const PI_SESSIONS_DIR = "pi-sessions";
/** The kept-sessions folder's name for one task: its database's own workspace id (random, made with the database, so a
 * database recreated in the same folder never matches), its recovery generation (rotated by every restore, which can
 * bring back row ids handed out after the backup), and the task's row id (AUTOINCREMENT: never reused within one
 * generation of that database), domain-hashed. */
export function codexSessionsName(workspaceId: string, recoveryGeneration: string, taskRef: number): string {
  return createHash("sha256").update(`codex-sessions:${workspaceId}:${recoveryGeneration}:${taskRef}`, "utf8").digest("hex").slice(0, 32);
}
export function codexSessionsFolder(databaseFile: string | null, identity: { id: string; recoveryGeneration: string }, taskRef: number): string | null {
  if (databaseFile === null || databaseFile === "" || databaseFile === ":memory:" || identity.id === "" || identity.recoveryGeneration === "") return null;
  return join(dirname(real(databaseFile)), CODEX_SESSIONS_DIR, codexSessionsName(identity.id, identity.recoveryGeneration, taskRef));
}
export function piSessionsName(workspaceId: string, recoveryGeneration: string, taskRef: number): string {
  // v2 task-scoped namespace: guarantees legacy pre-0.9.159 family-keyed Pi cache folders (`pi-sessions:<id>:<gen>:<rootRef>`)
  // are never read and are automatically pruned on the first launch.
  return createHash("sha256").update(`pi-sessions:v2:task:${workspaceId}:${recoveryGeneration}:${taskRef}`, "utf8").digest("hex").slice(0, 32);
}
export function piSessionsFolder(databaseFile: string | null, identity: { id: string; recoveryGeneration: string }, taskRef: number): string | null {
  if (databaseFile === null || databaseFile === "" || databaseFile === ":memory:" || identity.id === "" || identity.recoveryGeneration === "") return null;
  return join(dirname(real(databaseFile)), PI_SESSIONS_DIR, piSessionsName(identity.id, identity.recoveryGeneration, taskRef));
}

const toml = (value: string) => `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/**
 * Codex's own sandbox, fenced. Auto: the `:workspace` profile Codex's
 * `--sandbox workspace-write` already gives (workspace and temp writes, no
 * network). Full access: the same profile widened to write anywhere with
 * network on, instead of no sandbox at all. Either way the fenced paths are
 * denied, which in Codex outranks any write or read grant. The checkout pools
 * are never `flattened` (which leaves what is made after launch readable): see
 * `codexPool`, which denies them around the build's own checkout, written back.
 */
export function codexFenceArgv(fence: readonly string[], fullAccess: boolean, grants: FenceGrants = NO_GRANTS): string[] {
  const access = codexFilesystem(fence, fullAccess, grants);
  const filesystem = [...access].map(([path, mode]) => `${toml(path)}=${toml(mode)}`);
  return [
    "-c", 'default_permissions="standing-orders"',
    "-c", `permissions.standing-orders.extends=${grants.writes === undefined ? '":workspace"' : '":read-only"'}`,
    "-c", `permissions.standing-orders.filesystem={${filesystem.join(",")}}`,
    // Codex's command sandbox can't route through a proxy: its commands reach the network only when the run's sealed
    // network is open (and Full access asked for it), and are offline otherwise.
    ...(codexNetworkOn(fullAccess, grants) ? ["-c", "permissions.standing-orders.network.enabled=true"] : []),
    ...(fullAccess ? ["-c", 'approval_policy="never"'] : []),
  ];
}

const codexNetworkOn = (fullAccess: boolean, grants: FenceGrants): boolean => fullAccess && (grants.network === undefined || grants.network.mode === "open");

/**
 * The same permission profile as codexFenceArgv, as the config overrides a Codex app-server thread takes
 * (`thread/start` and `thread/resume` `config`; checked against codex-cli 0.156: the thread reports
 * `activePermissionProfile` standing-orders, and its commands are refused the denied paths). Approval policy is the
 * caller's own (an interactive session asks).
 */
export function codexFenceConfig(fence: readonly string[], fullAccess: boolean, grants: FenceGrants = NO_GRANTS): Record<string, unknown> {
  return {
    default_permissions: "standing-orders",
    "permissions.standing-orders.extends": grants.writes === undefined ? ":workspace" : ":read-only",
    "permissions.standing-orders.filesystem": Object.fromEntries(codexFilesystem(fence, fullAccess, grants)),
    ...(codexNetworkOn(fullAccess, grants) ? { "permissions.standing-orders.network.enabled": true } : {}),
  };
}

/** Each path of a Codex permission profile and its access, the strongest last (a deny outranks a grant). */
function codexFilesystem(fence: readonly string[], fullAccess: boolean, grants: FenceGrants): Map<string, "write" | "read" | "deny"> {
  const storage = storageDenySet(grants.protectedStorage, grants.storageHome);
  const { deny, readOnly } = flattened(fence, grants);
  // Codex's harness reads its own launch files outside the command sandbox.
  // Deny the namespace, including folders created after this policy was built.
  if (grants.runFolders !== undefined) {
    for (const root of runRoots(grants.runFolders)) {
      for (const prefix of RUN_FOLDER_PREFIXES) deny.push(join(root, `${prefix}*`), join(root, `${prefix}*`, "**"));
    }
  }
  // Launch folders can already be in the base fence when invoke appends them.
  // TOML forbids duplicate keys, even with identical values. Normalize aliases
  // at this boundary and apply stronger access restrictions last.
  const access = new Map<string, "write" | "read" | "deny">();
  const pool = grants.pool;
  // Codex lets the more specific path win: no read grant inside a pool, but the build's own checkout.
  const pooled = (path: string) => pool !== undefined && pool.deny.some(one => path === one || inside(path, one))
    && !(pool.own !== null && (path === pool.own || inside(path, pool.own)));
  // Full access writes anywhere its fence allows, unless the build writes only its workspace (arc 2): then exactly its
  // allowlist, in either mode, beside the workspace Codex's own profile gives.
  // Codex's own workspace profile also writes the shared temp folders; a workspace build starts from its read-only
  // profile instead, with exactly the allowlist (its checkout among it) written back.
  if (grants.writes !== undefined) {
    for (const path of grants.writes.subpaths) {
      if (!inStorage(path, storage)) access.set(real(path), "write");
    }
  } else if (fullAccess) {
    access.set("/", "write");
  }
  const readOnlySet = new Set(readOnly.map(real));
  for (const path of readOnly) if (!pooled(real(path))) access.set(real(path), "read");
  if (pool !== undefined) {
    const held = codexPool(pool);
    for (const path of held.read) access.set(path, "read");
    for (const path of held.deny) access.set(path, pool.readable === true && !(pool.sealed ?? []).some(one => path === one || inside(path, one)) ? "read" : "deny");
    // A sealed folder (flows' scratch) is denied whole, but on the way to this launch's own folder (Codex can't deny an
    // ancestor and still reach inside it: its other entries are denied one by one, by codexPool, from the same split).
    for (const sealed of pool.sealed ?? []) if (!(pool.own !== null && (pool.own === sealed || inside(pool.own, sealed)))) access.set(sealed, "deny");
    for (const path of held.write) access.set(path, readOnlySet.has(real(path)) ? "read" : "write");
  }
  // What no launch writes (homeWriteDenies): read-only, where Codex writes at all (Full access, or an allowlist).
  // Never inside a denied path: Codex lets the more specific path win, so a read there would bring it back.
  const deniedPaths = deny.filter(one => !one.includes("*")).map(path => storage.has(path) ? path : real(path));
  for (const path of grants.writeDenies ?? []) {
    const leads = resolvedPath(path);
    const denied = (one: string) => access.get(one) === "deny" || deniedPaths.some(den => one === den || inside(one, den));
    // A name that leads into a denied path (a linked ~/.ssh into a read-denied folder) is denied by its own name too,
    // never read back.
    if (denied(leads)) { access.set(path, "deny"); continue; }
    if (denied(path)) continue;
    access.set(path, "read");
  }
  // Denies are keyed where they resolve; the console's run folder is also denied by its
  // own pathname, so a link there stays unreplaceable, not only its target.
  for (const path of deny) { access.set(storage.has(path) ? path : real(path), "deny"); if (basename(path) === INSTANCE_DIR) access.set(path, "deny"); }
  // Exact files: read by their own path inside whatever is denied around them, never written, nothing beside them read.
  // A read on a path covers what is under it: should the file become a folder after the profile is made, what it then
  // holds stays denied (a pattern outranks the read; checked against `codex sandbox`).
  for (const path of exactFileReads(grants)) { access.set(path, "read"); access.set(join(path, "**"), "deny"); }
  // Protected storage: denied by name and real path, and nothing granted inside it (Codex lets the more specific path
  // win, so a grant there would reopen it).
  if (storage.size > 0) {
    for (const [path, mode] of [...access]) if (mode !== "deny" && inStorage(path, storage)) access.delete(path);
    for (const path of storage) access.set(path, "deny");
  }
  return access;
}

/**
 * Codex cannot deny an ancestor and still traverse it to the own checkout. Deny existing
 * siblings individually, from the trusted pool roots and a fresh listing, never through
 * flattened or name patterns. A project added after launch is covered on the next launch;
 * Seatbelt and bubblewrap retain the stronger whole-pool rule for later-created projects.
 */
export function codexPool(pool: CheckoutPool, list: (path: string) => string[] = path => readdirSync(path)): { read: string[]; deny: string[]; write: string[] } {
  const own = pool.own;
  const needed = [...pool.gitPaths ?? [], ...(own === null ? [] : [own])].map(path => realpathSync(path));
  const split = splitAround(pool.deny, needed, list);
  return { read: [...new Set([...pool.lookup, ...split.read])].sort(), deny: split.deny, write: own === null ? [] : [own] };
}

/**
 * Each denied root split down to `needed` (real paths): an entry holding none of them is denied whole, one on the way
 * to one of them is kept (returned as `read`, for traversal) and split in turn, and one that is or lies inside a needed
 * path is left alone. Residual, where a caller grants the kept folders (codexPool): an entry made after launch in one
 * isn't denied until the next launch. containerReadBack grants only the `deny` entries, so it has no such residual.
 */
function splitAround(roots: readonly string[], needed: readonly string[], list: (path: string) => string[] = path => readdirSync(path)): { read: string[]; deny: string[] } {
  const deny = new Set<string>();
  const read = new Set<string>();
  const visited = new Set<string>();
  const split = (input: string): void => {
    let path: string;
    try { path = realpathSync(input); } catch { deny.add(resolve(input)); return; }
    if (visited.has(path)) return;
    visited.add(path);
    if (needed.some(target => path === target || inside(path, target))) return;
    if (!needed.some(target => inside(target, path))) { deny.add(path); return; }
    // Only ancestors needed for traversal stay readable, never writable in Full access.
    read.add(path);
    for (const entry of list(path)) split(join(path, entry));
  };
  for (const root of roots) split(root);
  return { read: [...read].sort(), deny: [...deny].sort() };
}

/** Secret-looking names denied by pattern inside a folder `flattened` makes read-only, so one written there after
 * launch is denied too (the database and its journals, tokens, login and other text files). */
const SPLIT_SECRET_PATTERNS = ["orders.db*", "*token*", "up-login*", "*.txt", "*secret*", "*password*", "*credential*", "*.pem", "*.key"] as const;

/**
 * A fence as plain denied and read-only paths, for a sandbox that can't
 * grant inside a denied folder (Codex: a deny outranks any grant): a denied
 * folder holding something readable becomes read-only, with each of its
 * entries not on the way to what is readable denied instead. Fails closed: a
 * folder that can't be listed stays denied whole and its grant is dropped.
 * Residual: an entry made after launch in a read-only folder is denied only
 * when its name matches SPLIT_SECRET_PATTERNS; any other new entry there is
 * readable (never writable) until the next launch. The macOS fence has no
 * such gap: it denies the folder and grants back only the readable path.
 */
export function flattened(fence: readonly string[], grants: FenceGrants = NO_GRANTS, list: (path: string) => string[] = path => readdirSync(path)): { deny: string[]; readOnly: string[] } {
  const deny: string[] = [];
  const readOnly = new Set(grants.readOnly);
  // An exact file never opens its folders: it is read by its own path inside them (exactFileReads), so nothing is split.
  // One meant as a regular file opens nothing even after it became a folder or a link (never a fall back to a split).
  const exact = new Set([...exactFileReads(grants), ...grants.exactRegular ?? []]);
  const split = (path: string): void => {
    if (inStorage(path, grants.protectedStorage ?? [])) { deny.push(path); return; }
    const within = grants.readable.filter(one => inside(one, path) && !exact.has(one));
    if (within.length === 0) { deny.push(path); return; }
    let entries: string[];
    try { entries = list(path); } catch (error) {
      deny.push(path);
      process.stderr.write(`toolroll: fence: couldn't list ${path} (${error instanceof Error ? error.message : String(error)}); it stays denied and the shared dependencies inside it aren't granted\n`);
      return;
    }
    readOnly.add(path);
    for (const pattern of SPLIT_SECRET_PATTERNS) deny.push(join(path, pattern));
    for (const entry of entries) {
      const child = join(path, entry);
      if (grants.readable.includes(child)) { if (!exact.has(child)) readOnly.add(child); }
      else split(child);
    }
  };
  for (const path of fence) split(path);
  // Fail closed: a grant equal to or inside a denied path is dropped, so no read grant can outrank a deny (Codex lets
  // the more specific path win). Patterns stay as Codex patterns; they can't contain a grant here.
  const denied = deny.filter(path => !path.includes("*"));
  return { deny, readOnly: [...readOnly].filter(path => !denied.some(one => path === one || inside(path, one))) };
}

/**
 * The exact files a Codex profile reads by their own path inside the denied folders around them: the `exactFiles` that
 * are regular files now (never a link, never a folder). Codex lets the more specific path win (checked against
 * `codex sandbox` on macOS, test/attacks/fence-skills.test.ts), so neither the folder's listing nor a sibling made
 * after launch is read. An exact folder (a direct chat's clone) is still split by `flattened`.
 */
function exactFileReads(grants: FenceGrants): string[] {
  return (grants.exactFiles ?? []).filter(path => grants.readable.includes(path) && !inStorage(path, grants.protectedStorage ?? []) && exactEntryValid(path, grants));
}

/** Regular file at this exact canonical path (not a link, not a folder, not through a linked folder): returns its
 * SHA-256 hex digest read via O_NOFOLLOW, or null if absent / not a regular file / canonical mismatch. */
function exactRegularDigest(path: string): string | null {
  let fd: number | null = null;
  try {
    const there = lstatSync(path);
    if (!there.isFile() || there.isSymbolicLink()) return null;
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const held = fstatSync(fd);
    if (!held.isFile() || realpathSync(path) !== path) return null;
    return createHash("sha256").update(readFileSync(fd)).digest("hex");
  } catch { return null; } finally { if (fd !== null) closeSync(fd); }
}

/** A real non-symlink directory at its exact canonical path. */
function realFolderAt(folder: string): boolean {
  try { const held = lstatSync(folder); return held.isDirectory() && !held.isSymbolicLink() && realpathSync(folder) === folder; } catch { return false; }
}

/** Re-check an exact regular file right at spawn: canonical regular file, every pinned ancestor folder still a real
 * directory, and (when pinned in `exactDigests`) identical SHA-256 bytes. */
function exactEntryValid(path: string, grants: FenceGrants): boolean {
  for (const folder of grants.exactFolders ?? []) {
    if ((path === folder || inside(path, folder)) && !realFolderAt(folder)) return false;
  }
  const digest = exactRegularDigest(path);
  if (digest === null) return false;
  const expected = grants.exactDigests?.[path];
  return expected === undefined || digest === expected;
}

/** Thrown by fenceFor when a file it was to grant exactly is there but is no longer the regular file it was. */
export class ExactFileChanged extends Error {}

/** Claude's own file tools refuse the fenced paths in every mode (its shell is fenced by the macOS sandbox), and
 * never edit a read-only one. */
export function claudeFenceSettings(fence: readonly string[], readOnly: readonly string[] = [], exactFiles: readonly string[] = []): string {
  // Claude denies override allows, and Read rules can't express holes. Only the exact file's own run folder and the
  // dedicated attachments root above it lose their Read deny (the OS fence still grants nothing there but the verified
  // exact files). Any broader denied ancestor keeps its deny, so a file under one simply stays unreadable.
  // Every Edit deny stays, including for each exact file.
  const near = (path: string) => exactFiles.some(file => dirname(file) === path || dirname(dirname(file)) === path);
  const rules = [...fence.flatMap(path => [...(near(path) ? [] : [`Read(/${path})`, `Read(/${path}/**)`]), `Edit(/${path})`, `Edit(/${path}/**)`]), ...[...readOnly, ...exactFiles].flatMap(path => [`Edit(/${path})`, `Edit(/${path}/**)`])];
  return JSON.stringify({ permissions: { deny: rules } });
}

/** The platform probes share the guard's own availability check. */
export function macosFenceAvailable(platform: NodeJS.Platform = process.platform, probe?: () => { status: number | null; stderr: string }): boolean {
  try { return platform === "darwin" && (probe ? probe().status === 0 : guardAvailable()); }
  catch { return false; }
}

export function linuxFenceAvailable(platform: NodeJS.Platform = process.platform, probe = guardAvailable): boolean {
  return platform === "linux" && probe();
}

function denyOnMac(launch: { args: string[] }, rules: string): void {
  const profile = launch.args.indexOf("/usr/bin/sandbox-exec") + 2;
  if (profile < 2 || launch.args[profile - 1] !== "-p" || !launch.args[profile]?.startsWith("(version 1)")) throw Error(GUARD_REFUSAL);
  launch.args[profile] += "\n" + rules;
}

/** A launch must name the supervisor's database. Recheck pinned files before passing them to the guard. */
export function sandboxedSpawn(file: string, args: readonly string[], _fence: readonly string[], grants: FenceGrants = NO_GRANTS) {
  if (promisedLimit({ grants })) throw Error(APPROVE_AGAIN);
  if (!grants.guard) throw Error(GUARD_REFUSAL);
  const valid = exactFileReads(grants);
  if (grants.exactRegular?.some(path => !valid.includes(path))) throw new ExactFileChanged("A file changed before launch.");
  const launch = guardCommand(file, args, {
    ...grants.guard,
    // Naming Claude for web search must not let it rewrite the person's account or tool-server settings.
    ...(grants.guard.agent === "claude" && !grants.guard.keychain && grants.guard.checkout == null ? { agent: null } : {}),
    lookup: grants.guard.lookup?.filter(p => grants.lookup.includes(p)) ?? [],
    ...(grants.runFolders ? { runFolders: grants.runFolders } : {}),
  });
  // Hide just the obsolete file. Claude still needs its project transcripts to resume a planning correction.
  if (process.platform === "darwin" && grants.guard.agent === "claude" && !grants.guard.keychain) {
    const dir = resolvedPath(join(grants.guard.home ?? homedir(), ".claude"));
    const names = namesOf(join(dir, ".credentials.json"));
    for (const [at, name] of names.entries()) {
      const file = lstatSync(name, { throwIfNoEntry: false });
      if (file && !file.isSymbolicLink() && (!file.isFile() || file.nlink !== 1)) throw Error(GUARD_REFUSAL);
      // A link on the way there may be a shared folder: keep it readable, but never repointed.
      const rules = at === 0 || at === names.length - 1 ? "file-read* file-write*" : "file-write*";
      denyOnMac(launch, "(deny " + rules + " (literal " + JSON.stringify(name) + "))");
    }
  }
  return launch;
}

/** What a `sign-ins` check reads and writes beyond its fence (check-access.ts): its exact sign-in files, its own Claude
 * transcript folder (macOS) and Codex's session and log folders. */
export type SignInGrants = { read: string[]; transcripts: string[]; writes: string[];
  /** macOS services the sign-ins need: certificate checking (trustd), without which gh (Go) can't verify GitHub's TLS
   * and calls its own token invalid. Measured with gh 2.x on macOS 26. */
  mach: string[] };

/** The sign-in files a `sign-ins` check reads, by fixed name under the person's home (never from the environment, so no
 * caller's CLAUDE_CONFIG_DIR or GH_CONFIG_DIR points a grant at .ssh): Claude's account and settings (and, on Linux,
 * its credentials file; on a Mac they are in the keychain), gh's hosts and config, and Codex's config and sign-in. */
const SIGN_IN_FILES = (platform: NodeJS.Platform): string[] => [
  ".claude.json", join(".claude", "settings.json"), ...(platform === "linux" ? [join(".claude", ".credentials.json")] : []),
  join(".config", "gh", "hosts.yml"), join(".config", "gh", "config.yml"), join(".codex", "config.toml"), join(".codex", "auth.json"),
];

/** The GitHub and git credential files a fast-mode check may read by exact name (never following a symlink). */
const GITHUB_SIGN_IN_FILES: readonly string[] = [
  join(".config", "gh", "hosts.yml"),
  join(".config", "gh", "config.yml"),
  ".gitconfig",
  ".git-credentials",
];

/**
 * Fast-mode GitHub sign-in grants for checks (owner decision 7): exact gh/git credential files verified not to be
 * symlinks, plus macOS trustd for Go TLS verification in `gh`. Never grants keychain access directly (the GitHub
 * keyring token is extracted outside the sandbox by `githubKeychainSignIns`).
 */
export function githubSignInGrants(home: string, platform: NodeJS.Platform = process.platform): SignInGrants {
  const base = real(home);
  const read = GITHUB_SIGN_IN_FILES.map(name => join(base, name)).filter(path => signInIsItself(base, path));
  return { read, transcripts: [], writes: [], mach: platform === "darwin" ? ["com.apple.trustd.agent"] : [] };
}

/**
 * A `sign-ins` check's grants (sandbox parity C10, srt-style): each sign-in file by its name, read by the check itself
 * through its sandbox. Nothing privileged reads or copies one: the sandbox resolves the name in its own view, so a link
 * planted there into Toolroll's state leads to a denied path (Seatbelt checks the resolved file; bubblewrap resolves
 * inside its mount namespace, where the state is masked). On a Mac, the checkout's own Claude transcript folder (made
 * when absent, only as the real folder it is), whose session files alone are written. Nothing of the operator's Codex
 * home is written (every launch is denied it).
 */
export function signInGrants(home: string, checkout: string, platform: NodeJS.Platform = process.platform): SignInGrants {
  const base = real(home);
  // Read by name, but only a name that is itself now: every folder from the home folder down a real one, the file a
  // regular file with one name (never a link, never a hard link to something else). The sandbox resolves it again.
  const read = SIGN_IN_FILES(platform).map(name => join(base, name)).filter(path => signInIsItself(base, path));
  const transcript = claudeProjectFolder(base, real(checkout));
  // A transcript folder Claude would name by prefix (a very long checkout path) isn't granted: never a prefix of others.
  const folder = transcript.byPrefix || !existsSync(join(base, ".claude")) ? null : grantFolder(transcript.path);
  // Nothing of the operator's Codex home is written: every launch is denied it (operatorCodexHomes), its sign-in read
  // by name above.
  return { read, transcripts: folder === null || platform !== "darwin" ? [] : [folder], writes: [], mach: platform === "darwin" ? ["com.apple.trustd.agent"] : [] };
}

/** Whether a sign-in file is itself, now: every folder from the (real) home folder down a real folder, the file a
 * regular file with one name (never a link, never a hard link to something else). Checked when granted and again right
 * before the launch (invoke.ts); the sandbox resolves the name a third time. */
export function signInIsItself(base: string, path: string): boolean {
  let at = base;
  const parts = relative(base, path).split(sep);
  if (parts.length === 0 || parts[0] === ".." || isAbsolute(relative(base, path))) return false;
  for (const [index, part] of parts.entries()) {
    at = join(at, part);
    try {
      const held = lstatSync(at);
      if (held.isSymbolicLink() || (index < parts.length - 1 ? !held.isDirectory() : !(held.isFile() && held.nlink === 1))) return false;
    } catch { return false; }
  }
  return true;
}

/**
 * Which fence policy a launch runs under (docs/plans/sandbox-parity.md §1.5). v1: the fence as approvals sealed before
 * 0.9.70 knew it (the home configuration, the repositories beside the project and its primary checkout denied to read).
 * v2: those reads open, as in Anthropic's sandbox runtime, less what the project's sealed `readDeny` names. A widening,
 * so only a scope sealed at v2 runs under it; every narrowing applies to both.
 */
export type FencePolicy = 1 | 2;
export const FENCE_POLICY_CURRENT: FencePolicy = 2;

/** Who a launch is (docs/plans/sandbox-parity.md §3): a build's agent, its setup and check commands, a saved result's
 * checks, a flow's setup, script or trigger, a tool server, or a dedicated read-only reviewer. Each gets its fence from
 * `fenceFor`, and only from it. */
export type FenceKind = "build" | "command" | "check" | "flow" | "tool-server" | "review";

/**
 * What `fenceFor` needs. The boundary and the trusted binding are required, as values or an explicit null (a launch
 * with no checkout), so no caller forgets one; every path comes from Toolroll's own records, never from the checkout.
 */
export type FenceContext = {
  readOnlyCheckout?: boolean;
  primary?: string;
  /** Thread launches reuse build preparation but never the build agent's Keychain access. */
  thread?: true;
  /** This launch's storage check, awaited before the fence is made (protected-storage.ts prepareProtectedStorage). Every
   * launch road passes it (an architecture test holds them to it); without one the check runs right here, which only a
   * test does. */
  storage?: ProtectedStorage;
  /** One exact file read back inside the fence (a build's code map), or null. */
  exactFile?: string | null;
  /** More exact files read back the same way (a launch's project skills, rechecked against their manifest first). */
  exactFiles?: readonly string[];
  /** Expected SHA-256 digests for `exactFiles` (pinned and re-checked at spawn so swapped files open nothing). */
  exactDigests?: Readonly<Record<string, string>>;
  /** Canonical ancestor folders for `exactFiles` (re-checked at spawn). */
  exactFolders?: readonly string[];
  /** Custom evidence folder for this launch (denied by path wherever it lives). */
  evidenceRoot?: string | null;
  databaseFile: string | null;
  worktree: string | null;
  boundary: TaskBoundary | null;
  binding: WorktreeBinding | null;
  runFolders: RunFolders;
  /** The checkout pools, from the plane's records (CheckoutPool). */
  poolRoots: readonly (string | null)[];
  home?: string;
  /** Denied beside the fence (a provider's live session keys, say). */
  extra?: readonly string[];
  /** The shared dependencies this checkout links, as the plane recorded them. */
  linked?: { repo: string; setupDigest: string | null } | null;
  /** A workspace launch's write allowlist and what it adds read-only (writeAllowlist); absent: writes anywhere its
   * fence allows. */
  writes?: { writes: WriteAllowlist; readOnly: string[] } | null;
  /** The launch's network, when it has one of its own (a flow's: decided by its caller, never left unsaid). */
  network?: NetworkFence;
  /** What it may not read beside the fence, as absolute paths (project-sandbox.ts readDenyPath): denied whole. */
  readDeny?: readonly string[];
  /** macOS services it may also reach (project-sandbox.ts). */
  machLookup?: readonly string[];
  /** The fence policy it runs under: v2 reads other tasks' checkouts (never writes them). */
  policy?: FencePolicy;
  /** The agent the launch runs, whose own sign-in files stay its to write (PROVIDER_HOME). */
  provider?: string;
  /** Scratch folders (a flow's) that stay denied whole inside the pool, whatever the policy. */
  scratchRoots?: readonly string[];
  /** A flow's script zone whose browser use a person approved, proved at launch (flow-browser.ts browserStanding):
   * Chromium's one service, as a check gets it. Read for kind "flow" only; every other kind ignores it. */
  browser?: true;
};

/** A launch's sealed sandbox terms (builder.ts launchSandboxOf): its policy version, read denies and mach services. A
 * launch with none sealed is v1 with none of them. */
export type LaunchSandbox = { policy: FencePolicy; readDeny: readonly string[]; machLookup: readonly string[] };
export const LEGACY_SANDBOX: LaunchSandbox = { policy: 1, readDeny: [], machLookup: [] };

/** A build's sandbox terms, exactly as its approval sealed them: an approval from before 0.9.70 is policy v1 (the home
 * configuration denied) with nothing listed. */
export function launchSandboxOf(profile: ExecutionProfile): LaunchSandbox {
  return { policy: profile.fencePolicy === undefined ? 1 : 2, readDeny: profile.readDeny ?? [], machLookup: profile.machLookup ?? [] };
}

/** A launch's whole fence: its denied paths, what it gives back, and that it runs inside the OS fence or not at all.
 * Spread into RunOptions as is. */
export type LaunchFence = { kind: FenceKind; fence: string[]; fenceGrants: FenceGrants; confinement: "required" };

/** The one place a launch's fence is made (docs/plans/sandbox-parity.md C1): its denies, its grants, and
 * `confinement: "required"`, so the spawn road refuses it where no OS fence applies rather than running it bare. */
export function fenceFor(kind: FenceKind, ctx: FenceContext): LaunchFence {
  const home = ctx.home === undefined ? {} : { home: ctx.home };
  // The project's read denies join the fence by name, there or not (the runtime denies a path that isn't there yet).
  // Protected storage, resolved once for this launch, from the plane's own environment (protected-storage.ts).
  const protectedPaths = process.platform === "win32" ? ctx.storage?.denies ?? protectedStorageDenies(ctx.home ?? homedir()) : [];
  // Gemini uses a private copy. Even policy 2 and read-back grants must leave the original unreachable.
  const storage = ctx.provider === "gemini" ? [...protectedPaths, join(real(ctx.home ?? homedir()), ".gemini")] : protectedPaths;
  const fence = agentFence({ databaseFile: ctx.databaseFile, worktree: ctx.worktree, ...home, boundary: ctx.boundary, binding: ctx.binding, runFolders: ctx.runFolders, extra: [...ctx.extra ?? [], ...ctx.readDeny ?? []], ...(ctx.evidenceRoot === undefined ? {} : { evidenceRoot: ctx.evidenceRoot }), protectedStorage: storage });
  const found = fenceGrants({ databaseFile: ctx.databaseFile, worktree: ctx.worktree, boundary: ctx.boundary, runFolders: ctx.runFolders, linked: ctx.linked ?? null, binding: ctx.binding, ...home, poolRoots: ctx.poolRoots });
  // Toolroll's own install, the sandbox runtime's package and the Node running them, never written by anything it
  // launches: rewriting the code that fences a build would switch the fence off.
  const made = installDenied(found, ctx.worktree, ctx.home ?? homedir(), ctx.binding?.main ?? null);
  const written = ctx.writes ?? null;
  // Each exact file is checked and digest-pinned as it is granted: one that is there but is no longer a regular file
  // at its own canonical path (or whose digest / ancestor folder changed) refuses the whole launch; one that is gone is
  // simply not granted.
  const exactFolders = [...ctx.exactFolders ?? []];
  const rawExact = [...new Set([...(ctx.exactFile == null ? [] : [ctx.exactFile]), ...ctx.exactFiles ?? []])];
  if (rawExact.length > 0 && exactFolders.some(folder => !realFolderAt(folder))) {
    throw new ExactFileChanged("A skill folder this launch was to read changed before it started, so nothing was started.");
  }
  const exactDigests: Record<string, string> = {};
  const exact = rawExact.filter(path => {
    const digest = exactRegularDigest(path);
    if (digest !== null) {
      const expected = ctx.exactDigests?.[path];
      if (expected !== undefined && digest !== expected) {
        throw new ExactFileChanged("A file this launch was to read changed before it started, so nothing was started.");
      }
      exactDigests[path] = digest;
      return true;
    }
    try { lstatSync(path); } catch { return false; }
    throw new ExactFileChanged("A file this launch was to read changed before it started, so nothing was started.");
  });
  const isReview = kind === "review";
  const readOnly = isReview || ctx.readOnlyCheckout === true;
  const keychain = kind === "build" && !ctx.thread && !readOnly || isReview && ctx.provider === "claude";
  const git = ctx.binding ? join(ctx.binding.main, ".git") : null;
  // Sealed into the launch: a run host starts it with an environment of its own.
  const hidden = evalHidden();
  const guard: GuardPaths | undefined = ctx.databaseFile ? {
    ...(hidden.length ? { hidden } : {}),
    databaseFile: ctx.databaseFile, checkout: ctx.worktree, evidenceRoot: ctx.evidenceRoot ?? null,
    git: readOnly ? null : git, primary: ctx.binding?.main ?? ctx.primary ?? null,
    keychain, runFolders: ctx.runFolders, agent: kind === "check" ? null : ctx.provider ?? null, ...home,
    // Only verified shared installs go up one level for bundlers. Exact inputs never grant parents.
    inputs: [...found.readable.map(path => dirname(path)), ...exact, ...(readOnly && git ? [git] : [])], readOnly: readOnly ? ctx.worktree : null,
  } : undefined;
  if (guard && !readOnly && ctx.binding && ctx.worktree) {
    const cache = checkoutBuildCacheFolder(ctx.binding.main, ctx.worktree, ctx.home);
    if (lstatSync(cache, { throwIfNoEntry: false })) guard.cache = cache;
  }
  // Retain the provider profile's Git and pool protections alongside the native guard.
  // Sibling Git records must stay readable for gc and prune, but cannot be changed.
  if (guard && ctx.binding && ctx.boundary?.readOnly.length) {
    const registry = join(ctx.binding.main, ".git", "worktrees") + sep;
    guard.lookup = ctx.boundary.lookup;
    guard.settings = ctx.boundary.readOnly.filter(path => path.startsWith(registry));
  }
  // The native guard enforces read-only checkouts itself. No retired write list reaches it.
  if (guard && process.platform !== "win32") {
    return { kind, fence, confinement: "required", fenceGrants: {
      guard, writeDenies: homeWriteDenies(ctx.home ?? homedir(), ctx.binding, ctx.provider ?? null),
      ...(made.pool ? { pool: { ...made.pool, sealed: sealedScratch(ctx.poolRoots, ctx.scratchRoots ?? []) } } : {}),
      ...(keychain ? { keychain: true } : {}), ...(ctx.network ? { network: ctx.network } : {}),
      ...(ctx.machLookup?.length ? { machLookup: [...ctx.machLookup] } : {}), readOnly: [...made.readOnly, ...exact, ...(readOnly ? [ctx.worktree, guard.primary].filter((p): p is string => !!p) : [])], lookup: found.lookup, readable: [...found.readable, ...exact],
      runFolders: ctx.runFolders, protectedStorage: storage,
      ...(exact.length ? { exactFiles: exact, exactRegular: exact, exactDigests, exactFolders } : {}),
    } };
  }
  const reviewReadOnly = isReview
    ? new Set<string>([
        ...made.readOnly,
        ...(written?.readOnly ?? []),
        ...made.readable,
        ...(ctx.worktree === null ? [] : [real(ctx.worktree)]),
        ...(ctx.binding === null ? [] : [real(ctx.binding.gitdir), real(join(ctx.binding.main, ".git")), real(ctx.binding.main)]),
      ].map(real))
    : null;
  const reviewForbiddenWrite = (path: string): boolean => {
    if (reviewReadOnly === null) return false;
    const canon = real(path);
    for (const ro of reviewReadOnly) if (canon === ro || inside(canon, ro)) return true;
    return false;
  };
  const reviewWrites: WriteAllowlist | null = isReview
    ? {
        subpaths: [...new Set([
          ...(ctx.runFolders.own === null ? [] : [ctx.runFolders.own]),
          ...(ctx.runFolders.alsoOwn ?? []),
        ].filter(path => !reviewForbiddenWrite(path)))].sort(),
        prefixes: [],
      }
    : null;
  const baseReadOnly = isReview
    ? [...reviewReadOnly!].sort()
    : written === null
      ? made.readOnly
      : [...new Set([...made.readOnly, ...written.readOnly])].sort();
  const grants: FenceGrants = {
    ...made,
    ...(guard ? { guard } : {}),
    ...(isReview
      ? { writes: reviewWrites!, readOnly: baseReadOnly, noSharedTemp: true as const, privateWritesOnly: true as const }
      : written === null
        ? {}
        : { writes: written.writes, readOnly: baseReadOnly }),
    // Exact files, granted as the shared dependencies are, and never written (Claude's Edit rules read `readOnly`).
    ...(exact.length === 0 ? {} : { readable: [...made.readable, ...exact], exactFiles: exact, exactRegular: exact, exactDigests, ...(exactFolders.length === 0 ? {} : { exactFolders }), readOnly: [...new Set([...baseReadOnly, ...exact])].sort() }),
    ...(ctx.network === undefined ? {} : { network: ctx.network }),
    ...(ctx.machLookup === undefined || ctx.machLookup.length === 0 ? {} : { machLookup: [...ctx.machLookup] }),
    // A project's checks may drive a browser (Playwright's Chromium), and so may a flow's script zone whose browser use
    // a person approved (the caller proves it at launch); builds, reviews, tool servers and every other flow launch don't get it.
    ...(kind === "check" || (kind === "flow" && ctx.browser === true) ? { browser: true as const } : {}),
    // A build's agent signs in from the keychain (Claude Code does), and a Claude reviewer uses the same login;
    // Codex/OpenRouter reviewers, review checks (`provider: "command"`), and every other launch never reach it.
    ...(kind === "build" || (kind === "review" && ctx.provider === "claude") ? { keychain: true as const } : {}),
    // Under a write allowlist these are out of reach already; where the launch writes anywhere, they are denied by name.
    writeDenies: homeWriteDenies(ctx.home ?? homedir(), ctx.binding, ctx.provider ?? null),
    protectedStorage: storage,
    storageHome: ctx.home ?? homedir(),
    ...(made.pool === undefined ? {} : { pool: { ...made.pool, ...(!isReview && ctx.policy === 2 ? { readable: true as const } : {}),
      // Flows' scratch folders in the pool (and any the caller names) stay denied whole, at every policy version.
      sealed: sealedScratch(ctx.poolRoots, ctx.scratchRoots ?? []) } }),
  };
  return { kind, fence, fenceGrants: grants, confinement: "required" };
}


/** The flows' scratch folders inside the checkout pools (`flow-checks` beside the checkouts) and any a caller names,
 * each denied by name whether or not it is there yet, and where it is a link, where it leads too. */
export function sealedScratch(poolRoots: readonly (string | null)[], named: readonly string[]): string[] {
  const out = new Set<string>();
  for (const path of [...poolRoots.filter((root): root is string => root !== null).map(root => join(real(root), "flow-checks")), ...named.map(one => join(real(dirname(one)), basename(one)))]) {
    out.add(path);
    try { if (lstatSync(path).isSymbolicLink()) out.add(realpathSync(path)); } catch { /* not there, or dangling: denied by name */ }
  }
  return [...out].sort();
}


/** `grants` with Toolroll's own install (toolrollInstall) write-denied, as every launch fenceFor makes has it: the one
 * place that adds them, so anything that builds a launch's grants another way adds them exactly the same. */
export function installDenied(grants: FenceGrants, worktree: string | null, home: string, repository: string | null = null): FenceGrants {
  return { ...grants, readOnly: [...new Set([...grants.readOnly, ...toolrollInstall(worktree, home, repository)])].sort() };
}

/**
 * Toolroll's own install as no launch may write it: this package's folder (its compiled code, the sandbox launch
 * helper among it), the sandbox runtime's package wherever it was installed and the folder its seccomp helper's
 * canonical target is in, and the Node running them with the
 * folder it lives in (its npm and global packages beside it), as the real folders they are. Never a folder that holds
 * the launch's own checkout or its repository (a build of Toolroll's own source, run from it: that repository's other
 * files are the primary checkout's, write-denied already), the home folder or one above it, and nothing the user
 * doesn't own (root's folders are out of a build's reach already).
 */
export function toolrollInstall(worktree: string | null, home: string, repository: string | null = null): string[] {
  const own = worktree === null ? null : real(worktree);
  const repo = repository === null ? null : real(repository);
  const uid = process.getuid?.();
  const ours = (path: string) => { try { return uid === undefined || statSync(path).uid === uid; } catch { return false; } };
  const candidates = [resolve(dirname(fileURLToPath(import.meta.url)), ".."), dirname(dirname(real(process.execPath))), real(process.execPath)].map(real);
  const homeReal = real(home);
  return [...new Set(candidates)].filter(path => path !== dirname(path) && path !== homeReal && !inside(homeReal, path)
    && !(own !== null && (own === path || inside(own, path))) && !(repo !== null && (repo === path || inside(repo, path))) && ours(path)).sort();
}

/**
 * The handoff's backstop (builder.ts commit): the changed paths (relative, from Git) that are protected names at any
 * depth, in any case. The sandbox runtime denies these when a launch starts; one made after it started (a new nested
 * folder's `.envrc`, say) gets through the sandbox, and a result that holds it is refused.
 */
export function protectedChanges(changed: readonly string[]): string[] {
  const files = PROTECTED_FILES.map(one => one.toLowerCase());
  return changed.filter(path => {
    const lower = `/${path.toLowerCase()}`;
    // A protected folder's own name too (a link committed as `pkg/.vscode`), not only what is in it.
    return files.some(name => lower.endsWith(`/${name}`)) || PROTECTED_DIRS.some(dir => lower.includes(`/${dir.toLowerCase()}/`) || lower.endsWith(`/${dir.toLowerCase()}`));
  });
}

/**
 * The handoff's backstop for links (builder.ts commit): a staged symbolic link (Git mode 120000) whose path is a
 * protected name or a folder on the way to one (`pkg/.claude`, `.vscode`, `lib/.git`), at any depth, in any case. A
 * link there would lead whoever opens the project to settings, hooks or commands kept anywhere.
 */
export function protectedLinks(links: readonly string[]): string[] {
  const entries = [...PROTECTED_FILES, ...PROTECTED_DIRS].map(one => one.toLowerCase().split("/"));
  return links.filter(path => {
    const parts = path.toLowerCase().split("/").filter(one => one !== "");
    return entries.some(entry => {
      // The link's last parts are the entry's first ones (the whole entry, or a folder on the way to it).
      for (let take = 1; take <= Math.min(entry.length, parts.length); take++) {
        if (parts.slice(parts.length - take).join("/") === entry.slice(0, take).join("/")) return true;
      }
      return false;
    });
  });
}

/** The sign-in folders and files at home no launch writes, but an agent its own exact sign-in files (OWN_SIGN_INS). */
const HOME_SIGN_INS: readonly string[] = [".codex", ".gemini", ".claude.json", ".claude/.credentials.json"];
/** The exact sign-in files an agent's own launch still writes (Claude's account and credentials). Codex's harness
 * refreshes its sign-in outside the sandbox, so its commands write none. Configuration and persistence names stay
 * denied for every agent. */
const OWN_SIGN_INS: Readonly<Record<string, readonly string[]>> = { claude: [".claude.json", ".claude/.credentials.json"] };

/**
 * What no launch writes, whatever its writes, as static write denies for the sandbox runtime (whose own protected names
 * are anchored at the launch's folder only) and Codex's profile: the home folder's protected names (shell profiles, Git
 * and tool configuration), its persistence points and sign-ins (but the launch's own agent's exact sign-in files), and
 * the bound repository's own Git config, hooks and submodules (a linked worktree reaches them through its `.git`
 * file). Each by its name and by where it leads now (a linked ~/.config or LaunchAgents is denied at both ends). On
 * Linux only those there at launch: the runtime holds an absent name with a stand-in nothing can read for the launch's
 * length, and the person's own git and shells then fail on their ~/.gitconfig and ~/.bashrc (measured). Under a write
 * allowlist an absent one is out of reach anyway; under `anywhere` it can be made (an accepted limit).
 */
export function homeWriteDenies(home: string, binding: WorktreeBinding | null, provider: string | null, platform: NodeJS.Platform = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env): string[] {
  const base = real(home);
  const own = new Set(OWN_SIGN_INS[provider ?? ""] ?? []);
  const names = [...new Set([...PROTECTED_FILES.filter(name => !name.startsWith(".git/")), ...PROTECTED_DIRS.filter(name => !name.startsWith(".git/")), ...HOME_PERSISTENCE, ...HOME_SIGN_INS,
    // Pi's whole folder, for every launch: its sign-ins resolve `!command` keys, its settings, extensions, skills and
    // sessions load in the operator's next Pi. A Pi build works in a folder of its own (pi-build.ts isolatedPiHome).
    ...PI_AGENT.home])]
    // Antigravity still uses its existing ACP data folders under .gemini (ACP_DATA).
    .filter(name => !own.has(name) && !(provider === "antigravity" && name === ".gemini"));
  const xdg = env["XDG_CONFIG_HOME"];
  const roots = (name: string): string[] => [join(base, name), ...(name.startsWith(".config/") && xdg !== undefined && isAbsolute(xdg) ? [join(xdg, name.slice(".config/".length))] : [])];
  const paths = names.flatMap(name => roots(name).filter(path => platform !== "linux" || existsSync(path)));
  const git = binding === null ? [] : ["config", "hooks", "modules"].map(name => join(real(join(binding.main, ".git")), name));
  return [...new Set([...paths, ...git].flatMap(path => [path, resolvedPath(path)]))].sort();
}

/** In Fast mode a builder, and the commands that check its work, can run what proves it: a browser to look at a page and
 * a database server of their own to try a change on. A Secure launch, a planner, a reviewer and a tool server never do. */
export const ownToolsInFastMode = (grants: FenceGrants): FenceGrants => ({ ...grants, browser: true, localDatabase: true });

/** A tool server's grants from its build's: never the agent's network or write allowlist (a server keeps its own state
 * where it always has), and never the build's own checkout or launch folder read back (nothing a build wrote loads in a
 * process that holds a tool's secrets). */
export function serverGrantsOf(grants: FenceGrants): FenceGrants {
  if (promisedLimit({ grants })) throw Error(APPROVE_AGAIN);
  // Never the agent's own Codex home either (its sign-in copy and sessions: runFolders.alsoOwn).
  // The server has no agent of its own, but the person's Codex folder stays out of its reach too.
  const codex = ["codex", "openrouter"].includes(grants.guard?.agent ?? "")
    ? [...new Set([homedir(), grants.guard?.home ?? homedir()])].map(home => resolvedPath(join(real(home), ".codex"))) : [];
  const { network: _agentOnly, writes: _agentWrites, keychain: _agentKeychain, browser: _checkOnly, localDatabase: _fastOnly, ...rest } = grants;
  return {
    ...rest,
    ...(rest.guard ? { guard: { ...rest.guard, hidden: [...(rest.guard.hidden ?? []), ...codex], keychain: false, agent: null, checkout: null, git: null, cache: null, lookup: [], inputs: [], session: [], runFolders: runFolders(null) } } : {}),
    ...(rest.pool === undefined ? {} : { pool: { ...rest.pool, own: null } }),
    ...(rest.runFolders === undefined ? {} : { runFolders: { root: rest.runFolders.root, own: null, ...(rest.runFolders.also === undefined ? {} : { also: rest.runFolders.also }) } }),
  };
}
