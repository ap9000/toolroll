/**
 * The pool of working copies, and the leases over them.
 *
 * Semantics copied from treehouse rather than reinvented, including the two
 * rules that are easy to get wrong and expensive to get wrong quietly:
 *
 * **Untracked files count as dirty.** A repository whose `.gitignore` hides
 * build output is still a repository with somebody's work in it, and a pool
 * that recycles a directory because `git status` looked clean under the
 * operator's config will delete something they wanted. So the check is run
 * with ignored files excluded but untracked files included, which is the
 * conservative reading of "is anyone using this".
 *
 * **Reconstructed state is leased-until-verified.** A worktree found on disk
 * after a crash describes what a dead process was doing, not what is true now.
 * It comes back into the pool marked unverified, and something has to look at
 * it before it is handed to anybody.
 *
 * Where the pool lives is a decision, not a detail. Worktrees are created
 * outside the repository — never inside it, where they would appear as
 * untracked directories in the operator's own `git status`, and never inside a
 * synced folder like OneDrive or Dropbox, where a sync client racing an agent
 * over `.git` internals corrupts both.
 */

import { INCIDENT_QUIET_MS, recentGitIncident } from "./git-incident.js";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, existsSync, statSync, lstatSync, readFileSync, writeFileSync, rmSync, realpathSync, mkdirSync, readdirSync, renameSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { lockCheckout } from "./git-views.js";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { run, type ExecResult, type RunOptions } from "./exec.js";
import { currentBootId, provenDeadByBootChange } from "./boot-identity.js";
import { execEngineLivenessSync } from "./engine-launch.js";
import { requireAnswers, answerTo, askingFirst } from "./asked-first.js";
import { currentMachineId, isThisMachine, thisMachine } from "./machine-identity.js";
import { isDatabaseBusy } from "./db-tuning.js";
import type { Run, Store, WorktreeRow } from "./store.js";
import { HANDOFF_PREFIX, MAILBOX_SUFFIX, looksLikeProtocolFile, readMailbox } from "./evidence.js";
import { parseHandoff } from "./decision.js";
import { slimBytes, storageSizes } from "./storage.js";
import { loopSlicer } from "./loop-yield.js";
import { markNeverIndex } from "./never-index.js";
import { cutOff, leftItsWork } from "./run-ending.js";
import { removeCheckoutBuildCache } from "./agent-fence.js";
import { sharedDepsRoot } from "./shared-deps.js";
import { verifyWarmSetup } from "./warm-attach.js";
import { quarantined } from "./checkout-hold.js";
import { checkoutBusy, checkoutGit, gitIncidentRecord, teardownGit, type Git } from "./teardown-git.js";
import {
  applyWorktreeInclude,
  claimWarmSlot,
  forgetIncludedRecord,
  isUnmodifiedIncludedPath,
  isWarmPath,
  WORKTREE_INCLUDE_FILE,
} from "./warm-pool.js";
import {
  allocateCheckoutResources,
  checkoutReservationPath as reservationPath,
  readVerifiedCheckoutResources,
  releaseCheckoutResources,
  type CheckoutResources,
} from "./checkout-resources.js";

export type Runner = (
  file: string,
  args: readonly string[],
  options?: RunOptions,
) => Promise<ExecResult>;

export type PoolOptions = {
  /** Where worktrees are created. Outside the repo, and outside any sync root. */
  root: string;
  runner?: Runner;
  clock?: () => Date;
  /** Optional OS-process occupancy check for warm-slot claims (defaults to fail-closed `processesInStrict`). */
  warmOccupied?: (path: string) => boolean;
};

export type LeaseRequest = {
  repo: string;
  branch: string;
  runner: string;
  taskRef?: number;
  now: Date;
  /** Branch to create from, when the branch does not exist yet. */
  base?: string;
  /**
   * Reclaim this task's OWN leftover: when the checkout was released dirty
   * by a finished attempt of the same task (not a dead runner's, not
   * another task's), keep what it left as a patch under the last run's
   * evidence and reset the tree for the next attempt. Without this a
   * failed attempt's half-edit blocks every retry forever.
   */
  reclaim?: { evidenceRoot: string };
  /** With `base`: a branch that already exists (its checkout removed by storage retention) is checked out as it
   * stands, as its kept checkout would have been reused. Without it, `base` always starts a new branch (and an
   * existing one refuses). */
  reuseBranch?: boolean;
  /**
   * Start from current main (fresh base): a checkout still at its recorded base — no commits of its own — and with no
   * changes moves, with its branch, to `main` before the attempt. Anything else is never moved; the result says how
   * far behind main it is. Needs `taskRef`. `recordedBase` null means no attempt on the branch recorded one yet, and
   * then only a HEAD that main already contains counts as having no commits of its own.
   */
  freshBase?: { main: string; recordedBase: string | null };
};

/** Where a checkout stands against current main once its lease is granted (fresh base). */
export type BaseStanding = {
  /** HEAD as the attempt starts. */
  head: string;
  /** Current main's commit. */
  main: string;
  /** Commits on main that HEAD does not have. */
  behind: number;
  /** Set when this lease moved the checkout to main: where it was, and how far behind that was. */
  moved: { from: string; behind: number } | null;
  /** Why a checkout behind main stayed where it is. */
  kept: "has commits" | "has changes" | "not on its branch" | null;
};

export type LeaseResult =
  | {
      ok: true;
      worktree: WorktreeRow;
      created: boolean;
      /** True when this checkout was claimed from the warm standby pool via `git worktree move`. */
      warmClaimed?: boolean;
      /** Files copied from the project's `.worktreeinclude` into this newly created checkout. */
      includedFiles?: string[];
      /** Exclusive per-checkout port range and isolated database resources for this lease. */
      resources?: CheckoutResources;
      reclaimed?: string;
      resumedFromRun?: number;
      recoveryKind?: "completed" | "partial";
      /** With `freshBase`: where the checkout stands against main (null when main could not be read). */
      base?: BaseStanding | null;
    }
  | { ok: false; reason: LeaseFailure; message: string };

export type LeaseFailure = "held" | "dirty" | "git" | "unverified" | "unknown-runner" | "in-use" | "reservation";

/** Why storage retention left a checkout in place. */
export type KeptWhy = "has changes" | "has commits" | "not on its branch" | "unreadable" | "git refused";

/**
 * The note a lease leaves in the checkout, naming the process holding it.
 *
 * Deliberately inside the worktree rather than beside it: it travels with the
 * directory, and `git status` will show it as untracked, which is honest —
 * something is in there.
 */
export const MARKER = ".standing-orders-lease";

/**
 * The reflog message of a branch Toolroll created, naming it: its creation entry is the proof, later, that the branch
 * is Toolroll's and how old it is. A branch copied or renamed from it names the old branch, so it proves nothing.
 */
export const branchCreatedMessage = (branch: string): string => `Toolroll created branch ${branch}`;
/** Scouts' disposable branches: never landed work. */
export const SCOUT_PREFIX = "toolroll-scout/";

/** Checkouts this process is leasing, releasing, or removing right now: lease, release, and retention never overlap on one. */
const busy = new Map<string, "leasing" | "releasing" | "removing">();

// machineId (v150): this machine's stable id, so a hostname that moved with the network still reads as this machine.
type Reservation = { pid: number; host: string; bootId: string | null; token: string; machineId?: string | null };
function reservation(path: string): Reservation | null {
  try {
    const note = JSON.parse(readFileSync(reservationPath(path), "utf8")) as Reservation;
    if (Number.isSafeInteger(note.pid) && note.pid > 0 && typeof note.host === "string" && typeof note.token === "string"
      && (note.machineId === undefined || note.machineId === null || typeof note.machineId === "string")) return note;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; }
  // An unreadable reservation is occupied, never a reason to delete someone's checkout.
  return { pid: 0, host: "unknown", bootId: null, token: "unknown" };
}
function reservationAlive(note: Reservation): boolean {
  if (note.pid === 0 || !isThisMachine(note)) return true;
  if (note.bootId !== null && provenDeadByBootChange(note, { host: note.host, bootId: currentBootId() })) return false;
  try { process.kill(note.pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

/** How long a reservation waits for another reservation of the same checkout to finish its file step. */
const RESERVATION_LOCK_MS = 10_000;
/** How long letting a reservation go waits for that step (longer: a reservation left behind names this live process). */
const RESERVATION_RELEASE_LOCK_MS = 60_000;

/** Marker creation and recovery are arbitrated by the operating system's own lock for this checkout's reservation
 * (git-views.ts lockCheckout: dropped the moment its process dies), never by a SQLite write transaction: a stalled
 * filesystem then holds this checkout's reservation, never every other process's database writes. Never git, a scan or
 * deletion. Atomic rename publishes a complete owner; a crash cannot leave a half-written reservation. */
export async function reserveCheckout(path: string, cannotWrite?: (why: string) => void): Promise<(() => Promise<void>) | null> {
  const note: Reservation = { pid: process.pid, host: hostname(), bootId: currentBootId(), token: randomBytes(12).toString("hex"), machineId: currentMachineId() };
  const file = reservationPath(path), temp = `${file}.${note.token}`;
  const key = `reservation:${path}`;
  let unlock: () => void;
  try { unlock = await lockCheckout(realpathSync(homedir()), key, RESERVATION_LOCK_MS); } catch { return null; }
  let held = false;
  try {
    const prior = reservation(path);
    if (prior !== null && reservationAlive(prior)) return null;
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(temp, JSON.stringify(note), { flag: "wx", mode: 0o600 });
      renameSync(temp, file);
      held = true;
    } catch (error) {
      // Not someone else's checkout: this machine can't write the reservation (a read-only pool, a full disk). Said as
      // itself, never as "in use", so it is counted as the persistent failure it is (launch-failures.ts).
      cannotWrite?.(error instanceof Error ? error.message : String(error));
      return null;
    } finally {
      if (!held) {
        try { rmSync(temp, { force: true }); } catch { /* best-effort cleanup: never mask publish error */ }
      }
    }
  } finally { unlock(); }
  if (!held) return null;
  return async () => {
    let unlockRelease: () => void;
    try { unlockRelease = await lockCheckout(realpathSync(homedir()), key, RESERVATION_RELEASE_LOCK_MS); } catch { return; }
    try { if (reservation(path)?.token === note.token) rmSync(file, { force: true }); }
    catch { /* best-effort cleanup: never mask the lease outcome */ }
    finally { unlockRelease(); }
  };
}

/** What a kept checkout drops once its run ends (only where .gitignore hides it): dependencies and build output. */
export const SLIM_NAMES: readonly string[] = ["node_modules", "dist", "build", "out", ".next", ".nuxt", ".svelte-kit", ".turbo", ".parcel-cache", "coverage", "target"];

/**
 * Explicit allowlist of regenerable ignored directories, files, and suffixes.
 * Defined in one place and shared by finished, idle, and low-disk checkout cleanup: any ignored file outside
 * this allowlist (for example local notes, `.env.local`, or scratch drafts) keeps the checkout from automatic removal.
 */
export const REGENERABLE_IGNORED_DIRS: ReadonlySet<string> = new Set([
  ...SLIM_NAMES,
  ".cache",
  ".vite",
  ".vitest",
  ".eslintcache",
  ".stylelintcache",
  ".rollup.cache",
  ".webpack",
  ".angular",
  ".astro",
  ".docusaurus",
  ".expo",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  "__pycache__",
  ".tox",
  ".nox",
  ".venv",
  "venv",
  "Pods",
  "DerivedData",
  ".gradle",
  ".cargo",
  ".swiftpm",
  ".build",
  ".dart_tool",
]);

const REGENERABLE_IGNORED_FILES: ReadonlySet<string> = new Set([
  ".DS_Store",
  "Thumbs.db",
  ".eslintcache",
  ".stylelintcache",
]);

const REGENERABLE_IGNORED_SUFFIXES: readonly string[] = [
  ".tsbuildinfo",
  ".pyc",
  ".pyo",
];

/** True when an ignored relative path from `git ls-files` is strictly regenerable build/dependency/cache output. */
export function isRegenerableIgnoredPath(rawPath: string): boolean {
  const trimmed = rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
  if (trimmed === "" || trimmed === MARKER || looksLikeProtocolFile(trimmed)) return true;
  const segments = trimmed.split("/");
  if (segments.some(seg => REGENERABLE_IGNORED_DIRS.has(seg))) return true;
  const name = segments[segments.length - 1]!;
  if (REGENERABLE_IGNORED_FILES.has(name)) return true;
  return REGENERABLE_IGNORED_SUFFIXES.some(suffix => name.endsWith(suffix));
}

/** Creating a worktree copies a tree; it is local work but not instant. */
export const WORKTREE_TIMEOUT_MS = 60_000;
const GIT = "git";
const READ_ONLY = ["--no-optional-locks"] as const;

/**
 * A path for this repository and branch that is stable across runs.
 *
 * Stable so that a second attempt at the same task reuses the checkout it
 * already paid for, and flattened so a branch called `feat/a/b` cannot escape
 * the pool root through its own slashes.
 */
export function worktreePath(root: string, repo: string, branch: string): string {
  // The readable part is for a person reading `ls`; the digest is what makes
  // it correct. Flattening alone collides in two ways that both end with one
  // task's work landing in another's checkout: `feat/a` and `feat-a` reduce to
  // the same name, and `/x/api` and `/y/api` share a basename. The digest is
  // taken over the full repository path and the exact branch, so neither can.
  const digest = createHash("sha256")
    .update(`${normalisePath(repo)}\u0000${branch}`, "utf8")
    .digest("hex")
    .slice(0, 8);

  return join(root, safeSegment(basenameOf(repo)), `${safeSegment(branch)}-${digest}`);
}

/** The console and chat use this pool unless an explicit root was provided. */
export function defaultWorktreeRoot(store: Store): string | null {
  const file = store.databaseFile();
  if (!file || file === ":memory:") return null;
  try { return join(dirname(realpathSync(file)), "worktrees"); } catch { return null; }
}

/** A transfer hold can outlive both the checkout and its lease record. */
export function taskBranchHeld(store: Store, repo: string, branch: string, root = defaultWorktreeRoot(store)): boolean {
  return root === null || quarantined(worktreePath(root, repo, branch));
}

/** The pool root a checkout at `path` of `repo` was made under (worktreePath's layout), or null for one it didn't make. */
export function poolRootOf(path: string, repo: string): string | null {
  const project = dirname(path);
  return basename(project) === safeSegment(basenameOf(repo)) && /-[0-9a-f]{8}$/.test(basename(path)) ? dirname(project) : null;
}

/** Inspect names, not their destinations, before the plane writes into a pool. */
export function safePoolPath(root: string, target: string): boolean {
  const base = resolve(root);
  const rel = relative(base, resolve(target));
  if (rel.startsWith("..") || rel.startsWith(sep)) return false;
  let path = base;
  for (const component of ["", ...rel.split(sep)]) {
    path = join(path, component);
    try { if (!lstatSync(path).isDirectory()) return false; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false; }
  }
  return true;
}

/** The checkout itself, strictly inside the pool as real paths, reached by real folders only: never a link out of it. */
function insidePool(root: string, path: string): boolean {
  if (!safePoolPath(root, path)) return false;
  try {
    const real = realpathSync(path), base = realpathSync(root);
    return real !== base && real.startsWith(base + sep) && lstatSync(path).isDirectory();
  } catch { return false; }
}

function normalisePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "");
}

function basenameOf(repo: string): string {
  const parts = repo.replace(/\\/g, "/").replace(/\/+$/, "").split("/");
  return parts[parts.length - 1] ?? "repo";
}

/** Anything that is not a plain name becomes one; no separators survive. */
function safeSegment(text: string): string {
  const cleaned = text.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^[.-]+/, "");
  return cleaned === "" ? "x" : cleaned;
}

/** Record a potentially writing subprocess against the original checkout lease. */
export function recordWorktreeProcess(store: Store, path: string, runner: string, pid: number, leaseEpoch?: string | null): void {
  const leased = store.getWorktree(path);
  if (!Number.isInteger(pid) || pid <= 0 || leased === null || leased.releasedAt !== null || leased.runner !== runner ||
      (leaseEpoch !== undefined && leased.leaseEpoch !== leaseEpoch)) {
    throw new Error(`${path}: subprocess custody no longer matches its worktree lease`);
  }
  // The boot the holder was born under rides the note (v53): after a
  // verified boot change nothing of it survives, and the checkout is free
  // without a PID probe that a reused pid could answer wrongly.
  const bootId = currentBootId();
  writeFileSync(join(path, MARKER), `${pid} ${runner} group ${bootId ?? "unknown"} ${hostname()} ${currentMachineId() ?? "unknown"}\n`, "utf8");
}

/** Read-only occupancy witness shared with stop settlement (routed through Rust `toolroll-engine liveness`). */
export function worktreeProcessOccupancy(path: string, requireExisting = false): { held: true; by: number } | { held: false } {
  if (!requireExisting) {
    const absent = (file: string): boolean => {
      try { lstatSync(file); return false; }
      catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
    };
    if (absent(reservationPath(path)) && absent(join(path, MARKER))) return { held: false };
    // Releasing a lease in this save doesn't change the question for a directory that still exists.
    requireExisting = statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
  }
  const machine = thisMachine();
  const bootId = currentBootId();
  const args = [
    "worktree-occupancy",
    ...(requireExisting ? [] : ["--allow-uncreated"]),
    "--worktree", path,
    "--self-pid", String(process.pid),
    ...(bootId === null ? ["--boot-unknown"] : ["--boot-id", bootId]),
    ...(machine.id === null ? [] : ["--machine-id", machine.id]),
    ...(machine.hosts.length === 0 ? [] : ["--hosts", machine.hosts.join(",")]),
  ];
  // The engine opens both directories even when neither note exists. Follow directory links as open(O_DIRECTORY) does.
  const note = (file: string, inspect = lstatSync): string => {
    try { const s = inspect(file, { bigint: true }); return [s.dev, s.ino, s.mode, s.size, s.mtimeNs, s.ctimeNs].join(":"); }
    catch (error) { return String((error as NodeJS.ErrnoException).code); }
  };
  // A PID can change in place within one filesystem tick. Match the engine's regular-file and byte limits.
  const contents = (file: string, limit: number): string | null => {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isFile() || stat.size > limit) throw new Error("Unreadable workspace lease.");
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) throw new Error("Unreadable workspace lease.");
      const bytes = Buffer.alloc(stat.size + 1);
      if (readSync(fd, bytes) !== stat.size) throw new Error("Workspace lease changed.");
      return bytes.toString("base64", 0, stat.size);
    } finally { closeSync(fd); }
  };
  const marker = join(path, MARKER), reservation = reservationPath(path);
  const res = answerTo(() => [...args, note(dirname(path), statSync), note(path, statSync), note(reservation), note(marker),
    contents(reservation, 16 * 1024), contents(marker, 4 * 1024)],
    () => execEngineLivenessSync<{ held: boolean; by?: number; unreadable?: string }>(args), ["checkout", path]);
  if (res === null || res.unreadable !== undefined) {
    throw new Error(res?.unreadable ?? `${path}: workspace occupancy could not be verified`);
  }
  return res.held ? { held: true, by: typeof res.by === "number" ? res.by : 0 } : { held: false };
}

/**
 * A checkout's uncommitted work as one patch — tracked changes against HEAD,
 * then each untracked file against nothing (the lease note aside) — written
 * to `file`. Nothing in the checkout is touched. Every road that is about to
 * reset or clean a tree saves this first.
 */
export async function saveWorkPatch(runner: Runner, path: string, file: string, header: string): Promise<{ ok: true; file: string } | { ok: false; message: string }> {
  const git = teardownGit(runner);
  const status = await git(path, [...READ_ONLY, "status", "--porcelain", "--untracked-files=all", "--ignore-submodules=all"]);
  if (status.code !== 0) return { ok: false, message: `${path} could not be inspected before its work was saved` };
  const untracked = status.stdout
    .split("\n")
    .filter(line => line.startsWith("?? ") && !line.trimEnd().endsWith(MARKER))
    .map(line => line.slice(3).trim());
  const tracked = await git(path, [...READ_ONLY, "diff", "--binary", "--ignore-submodules=all", "HEAD"]);
  if (tracked.code !== 0) return { ok: false, message: `${path}: git diff failed while saving its work (${firstLine(tracked.stderr)})` };
  const parts = [tracked.stdout];
  for (const one of untracked) {
    // --no-index exits 1 when the sides differ; that is the expected answer.
    const diff = await git(path, [...READ_ONLY, "diff", "--binary", "--no-index", "--ignore-submodules=all", "--", "/dev/null", one]);
    if (diff.code > 1) return { ok: false, message: `${path}: ${one} could not be captured (${firstLine(diff.stderr)})` };
    parts.push(diff.stdout);
  }
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, header + parts.join(""), { mode: 0o600 });
  } catch (error) {
    return { ok: false, message: `${path}: its work could not be written to ${file} (${error instanceof Error ? error.message : String(error)})` };
  }
  return { ok: true, file };
}

/** The first nested repository (a folder holding its own `.git`) inside a checkout, relative to it, for a person to read:
 * a bounded walk by name only (no links followed, never into a `.git`). Words, never a decision: git's own refusal
 * (teardown-git.ts) is what keeps git out of such a checkout. */
export function nestedRepositoryIn(root: string, limit = 20_000): string | null {
  // Breadth first, dependency folders last: a scratch repository sits a few folders down, node_modules is huge.
  const queue: string[] = [""], later: string[] = [];
  let seen = 0;
  while ((queue.length > 0 || later.length > 0) && seen < limit) {
    const rel = (queue.length > 0 ? queue.shift() : later.shift()) as string;
    let names: string[];
    try { names = readdirSync(join(root, rel)); } catch { continue; }
    for (const name of names) {
      if (++seen > limit) break;
      if (name === ".git") { if (rel !== "") return rel.slice(0, 300); continue; }
      const child = rel === "" ? name : join(rel, name);
      try { if (lstatSync(join(root, child)).isDirectory()) (name === "node_modules" ? later : queue).push(child); } catch { /* gone: skip */ }
    }
  }
  return null;
}

export class WorktreePool {
  private readonly runner: Runner;
  private readonly clock: () => Date;
  /** The pool's own git in a project's repository and its checkouts (making, moving and reading them): hardened against
   * a frozen view of the repository's config and info (teardown-git.ts checkoutGit), which agents can write. An injected
   * runner (tests' stubbed git) is used as given. */
  private readonly hardened: (repo: string) => Runner;

  /** Carried to the independent storage sweep process. */
  get root(): string { return this.options.root; }

  /** Resolve standby package links from the pool's own state folder. */
  get depsRoot(): string | null {
    const file = this.store.databaseFile();
    return file !== null && file !== "" && file !== ":memory:" ? sharedDepsRoot(file) : null;
  }

  constructor(
    private readonly store: Store,
    private readonly options: PoolOptions,
  ) {
    this.runner = options.runner ?? run;
    this.clock = options.clock ?? (() => new Date());
    // Bound to the project's repository from the pool's own request or record (teardown-git.ts GitBinding).
    this.hardened = repo => this.runner === run ? checkoutGit(run, "build", { repo }) : this.runner;
  }

  /**
   * Take a working copy for this branch.
   *
   * Refused when somebody else holds it — losing is ordinary, and a caller
   * that is told who holds it can go and do something else rather than poll.
   */
  /**
   * Whether a live process is working in there, independently of what the
   * database believes.
   *
   * treehouse's rule, and it exists because the database is the thing most
   * likely to be wrong: a row saying "released" written by a process that then
   * kept running, or a stale row from a crash, are both cases where the
   * checkout is genuinely occupied and only the machine can say so. So each
   * lease drops a note naming the process holding it, and `process.kill(pid, 0)`
   * — which signals nothing and only asks whether the pid exists — is what
   * answers the question afterwards.
   *
   * A pid can be recycled by the operating system, so this can say "in use"
   * about a stranger. That is the safe direction: refusing a checkout somebody
   * may be in costs a retry, and taking one they are in costs their work.
   */
  inUse(path: string): { held: true; by: number } | { held: false } {
    try { return worktreeProcessOccupancy(path); }
    catch { requireAnswers(); return { held: true, by: 0 }; }
  }

  /**
   * Once a provider exists it, not the supervising console, is the process
   * whose liveness protects this checkout. Rewriting the occupancy marker at
   * spawn means a replacement control plane waits for an orphaned provider
   * to finish instead of starting a second writer in the same worktree.
   */
  markProviderOccupancy(path: string, runner: string, providerPid: number, leaseEpoch?: string | null): boolean {
    if (!Number.isInteger(providerPid) || providerPid <= 0) return false;
    const leased = this.store.getWorktree(path);
    if (leased === null || leased.releasedAt !== null || leased.runner !== runner) return false;
    if (leaseEpoch !== undefined && leased.leaseEpoch !== leaseEpoch) return false;
    try { recordWorktreeProcess(this.store, path, runner, providerPid, leaseEpoch); return true; }
    catch { return false; }
  }

  /** Spawn callbacks must fail if custody cannot be recorded. The transport
   * kills and reaps its child before returning that callback failure. */
  recordProviderOccupancy(path: string, runner: string, providerPid: number, leaseEpoch?: string | null): void {
    if (!this.markProviderOccupancy(path, runner, providerPid, leaseEpoch)) {
      throw new Error(`${path}: the provider's worktree custody could not be recorded`);
    }
  }

  async lease(request: LeaseRequest): Promise<LeaseResult> {
    const target = worktreePath(this.options.root, request.repo, request.branch);
    if (!safePoolPath(this.options.root, target)) return { ok: false, reason: "git", message: "The checkout pool contains a symlink or an unreadable folder." };
    if (busy.has(target)) return { ok: false, reason: "in-use", message: `${target} is busy; try again in a moment` };
    busy.set(target, "leasing");
    let release: (() => Promise<void>) | null = null;
    try {
      let unwritable: string | null = null;
      try {
        release = await reserveCheckout(target, why => { unwritable = why; });
      } catch (error) {
        const why = unwritable ?? (error instanceof Error ? error.message : String(error));
        return { ok: false, reason: "reservation", message: `${target} could not be reserved: ${why}` };
      }
      if (release === null) {
        return unwritable === null
          ? { ok: false, reason: "in-use", message: `${target} is busy; try again in a moment` }
          : { ok: false, reason: "reservation", message: `${target} could not be reserved: ${unwritable}` };
      }
      return await this.leaseNow(request);
    } finally {
      try { if (release !== null) await release(); } finally { busy.delete(target); }
    }
  }

  private async leaseNow(request: LeaseRequest): Promise<LeaseResult> {
    // A worktree leased to a runner nobody registered cannot be heartbeated
    // and cannot be recovered — it would be a checkout that never comes back.
    // The database enforces this too; catching it here is what turns a foreign
    // key error into a sentence somebody can act on.
    if (this.store.getRunner(request.runner) === null) {
      return {
        ok: false,
        reason: "unknown-runner",
        message: `no runner \`${request.runner}\` — register it before giving it work`,
      };
    }

    const path = worktreePath(this.options.root, request.repo, request.branch);
    const unsafe = (): LeaseResult => ({ ok: false, reason: "git", message: "The checkout pool contains a symlink or an unreadable folder." });
    if (!safePoolPath(this.options.root, path)) return unsafe();
    const held = (): LeaseResult => ({ ok: false, reason: "git", message: `${path} needs inspection after a failed checkout transfer.` });
    if (quarantined(path)) return held();
    const existing = this.store.getWorktree(path);

    // The machine outranks the database here. A row can say "released" while a
    // process that never got to write its own ending is still working in the
    // directory, and that is exactly when taking it away costs somebody a
    // night's work.
    const occupied = this.inUse(path);
    if (occupied.held) {
      return {
        ok: false,
        reason: "in-use",
        message: `${path} is being used by process ${occupied.by} — leaving it alone`,
      };
    }

    if (existing !== null && existing.releasedAt === null && existing.runner !== request.runner) {
      return {
        ok: false,
        reason: "held",
        message: `${path} is leased to ${existing.runner ?? "someone"}`,
      };
    }

    // Re-inspect every released checkout at the lease boundary. `verified`
    // says it was clean when released, not that no orphan/provider/person
    // wrote to it afterwards; trusting that old bit is how a restored safety
    // patch can be handed out without recovery lineage or silently reset.
    let reclaimed: string | undefined;
    let resumedFromRun: number | undefined;
    let recoveryKind: "completed" | "partial" | undefined;
    if (existing !== null && existing.releasedAt !== null) {
      const dirty = await this.dirtyOrWhy(path);
      if (typeof dirty === "string") {
        // Git's own words say why. A nested repository (an agent's scratch repository, often under the ignored
        // evidence/ folder) is named, so the person knows exactly what to remove (launch-failures.ts words it).
        const nested = nestedRepositoryIn(path);
        return { ok: false, reason: "git", message: nested === null ? `${path} could not be inspected (${dirty})` : `${path} has a nested repository at ${nested}, so git won't run there (${dirty})` };
      }
      if (dirty) {
        // The task's own leftover, from an attempt that finished and said
        // so: kept as evidence, then cleared, so the retry starts from the
        // branch and not from a half-edit. Anything else stays for a person.
        const own = request.reclaim !== undefined && request.taskRef !== undefined && existing.taskRef === request.taskRef;
        if (!own) {
          return {
            ok: false,
            reason: "dirty",
            message: `${path} has uncommitted or untracked work from a previous run — look before reusing it`,
          };
        }
        const previousRun = this.store.latestRunInWorktree(path);
        const recoveryRun = this.store.latestRecoverableRunInWorktree(path);
        const recovery = recoveryRun === null ? null : this.recoverableDraft(path, recoveryRun, previousRun);
        const kept = await this.keepLeftover(path, (request.reclaim as { evidenceRoot: string }).evidenceRoot, request.now);
        if (!kept.ok) return { ok: false, reason: "git", message: kept.message };
        reclaimed = kept.file;
        if (recovery !== null) {
          // The predecessor reached a structurally valid completed handoff
          // before its runner disappeared. Keep its draft in place under the
          // fresh lease so the successor reviews and verifies it. build()
          // quarantines the old nonce-bound handoff before the new provider
          // starts, so only the source draft crosses attempts — never the old
          // attempt's authority.
          resumedFromRun = recovery.runId;
          recoveryKind = recovery.kind;
        } else {
          const reset = await this.resetTree(path);
          if (!reset.ok) return { ok: false, reason: "git", message: reset.message };
        }
      }
    }

    // Reserve resources before creating any Git state. The reservation already made the
    // parent directory. Resolve it now so a missing leaf under /var or /tmp has the same
    // registry key before and after checkout creation.
    if (!safePoolPath(this.options.root, path)) return unsafe();
    const resourcePath = join(realpathSync(dirname(path)), basename(path));
    const leaseEpoch = randomBytes(12).toString("hex");
    const taskId = request.taskRef === undefined ? null : this.store.refForId(request.taskRef)?.externalId ?? null;
    const allocated = await allocateCheckoutResources({
      poolRoot: this.options.root,
      worktree: resourcePath,
      taskId,
      branch: request.branch,
      token: leaseEpoch,
      now: request.now,
      isOccupied: other => worktreeProcessOccupancy(other).held,
    });
    if (!allocated.ok) {
      return {
        ok: false,
        reason: "reservation",
        message: `${path} could not reserve isolated ports/database: ${allocated.message}`,
      };
    }

    let marked = false;
    let granted = false;
    try {
      const created = existing === null;
      let finishHandoff: (() => void) | undefined;
      let branchMade: string | null = null;
      let prelinkedKey: string | null = null;
      let includedFiles: string[] = [];
      if (created) {
        // A branch that already exists (its checkout removed by storage retention) is checked out as it stands, just
        // as its kept checkout would have been reused; `base` only starts a branch that doesn't exist yet.
        const branchExists = request.base !== undefined && request.reuseBranch === true &&
          (await this.git(request.repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${request.branch}`], READ_ONLY)).code === 0;
        const fromBase = request.base !== undefined && !branchExists;
        // Spotlight leaves the checkouts alone: the marker sits in the pool and the project's folder, never inside a
        // checkout, where a build's `git add -A` would commit it (never-index.ts).
        if (!safePoolPath(this.options.root, path)) return unsafe();
        try { mkdirSync(dirname(path), { recursive: true }); } catch { return unsafe(); }
        markNeverIndex(this.options.root);
        markNeverIndex(dirname(path));
        // A new branch is created first, on its own, so its reflog's first entry says Toolroll made it and when.
        if (fromBase) {
          const base = await this.git(request.repo, ["rev-parse", "--verify", "--quiet", `${request.base as string}^{commit}`], READ_ONLY);
          const oid = base.stdout.trim();
          if (base.code !== 0 || !/^[0-9a-f]{40,64}$/.test(oid)) return { ok: false, reason: "git", message: `git couldn't find ${request.base as string}` };
          const claimed = await claimWarmSlot({
            poolRoot: this.options.root,
            repo: request.repo,
            target: path,
            branch: request.branch,
            oid,
            runRepoGit: (repo, args, prefix) => this.runRepoGit(repo, args, prefix),
            runCheckoutGit: (repo, cwd, args, prefix) => this.runCheckoutGit(repo, cwd, args, prefix),
            teardown: this.teardown,
            inspect: slotPath => this.inspect(slotPath),
            depsRoot: this.depsRoot,
            ...(this.options.warmOccupied === undefined ? {} : { occupied: this.options.warmOccupied }),
          });
          if (claimed.ok) {
            finishHandoff = claimed.finishHandoff;
            prelinkedKey = claimed.prelinkedKey;
            branchMade = oid;
          } else if (claimed.reason === "checkout-kept") {
            return held();
          } else {
            const branch = await this.git(request.repo, ["update-ref", "--create-reflog", "-m", branchCreatedMessage(request.branch), `refs/heads/${request.branch}`, oid, "0".repeat(oid.length)]);
            if (branch.code !== 0) return { ok: false, reason: "git", message: firstLine(branch.stderr) };
            branchMade = oid;
          }
        }
        if (!finishHandoff) {
          if (!safePoolPath(this.options.root, path)) return unsafe();
          if (quarantined(path)) return held();
          const add = await this.git(request.repo, ["worktree", "add", path, request.branch]);
          if (add.code !== 0) {
            if (branchMade !== null) await this.teardown(request.repo, ["update-ref", "-d", `refs/heads/${request.branch}`, branchMade], () => !quarantined(path));
            return { ok: false, reason: "git", message: firstLine(add.stderr) };
          }
        }
        if (existsSync(join(request.repo, WORKTREE_INCLUDE_FILE))) {
          const included = await applyWorktreeInclude(request.repo, path, this.teardown);
          includedFiles = included.copied;
        }
      }

      // Fresh base, inside the same reservation as everything above: nothing else leases, prunes or slims this
      // checkout between the inspection and the move.
      let base: BaseStanding | null | undefined;
      if (request.freshBase !== undefined && request.taskRef !== undefined) {
        const fresh = await this.freshen(request.repo, path, request.branch, request.taskRef, request.freshBase, request.now);
        if (!fresh.ok) return { ok: false, reason: "git", message: fresh.message };
        base = fresh.standing;
      }

      const row: WorktreeRow = {
        path,
        repo: request.repo,
        branch: request.branch,
        runner: request.runner,
        taskRef: request.taskRef ?? null,
        createdAt: existing?.createdAt ?? request.now.toISOString(),
        leasedAt: request.now.toISOString(),
        releasedAt: null,
        // Freshly created, or inspected just above — either way, checked.
        verified: true,
        // The occupancy epoch (live-peek findings 16/28): fresh randomness,
        // written by the SAME row write that grants the lease — it can never
        // repeat and never lag the occupancy it names.
        leaseEpoch,
      };
      // The note goes down before the lease is granted. A checkout we cannot
      // mark is one whose next holder cannot tell it is occupied — the in-use
      // check would report it free while a process worked in it — so failing to
      // write the note fails the lease rather than quietly leaving the gap.
      marked = this.mark(path, request.runner);
      if (!marked) {
        return {
          ok: false,
          reason: "git",
          message: `${path} could not be marked as in use, so it is not safe to hand out`,
        };
      }

      // Includes and a fresh-base move can intervene after attachment. Check the final
      // inputs, shared manifest and local links together before saving any setup credit.
      const setup = prelinkedKey === null ? { digest: null } : verifyWarmSetup({
        store: this.store, repo: request.repo, target: path, depsRoot: this.depsRoot,
      }, prelinkedKey);
      if (setup === null) {
        return { ok: false, reason: "git", message: `Dependency links changed in ${path}. The checkout was kept for inspection.` };
      }
      if (finishHandoff === undefined && quarantined(path)) return held();
      try {
        this.store.savingWorkspaces([path], request.now, () => {
          this.store.saveWorktree(row, { at: request.now });
          if (finishHandoff !== undefined && setup.digest !== null) {
            this.store.stampWorktreeSetup(path, setup.digest);
          }
        });
        if (finishHandoff !== undefined && setup.digest !== null) row.setupDigest = setup.digest;
      } catch (error) {
        // A busy database (SQLITE_BUSY) saved nothing: the checkout made just now has no row, so the next lease would
        // find its folder in the way and the task would take a strike for it. It goes, with the branch made for it.
        if (created && isDatabaseBusy(error)) {
          try { await this.unmake(request, path, branchMade, finishHandoff); } catch { /* reconcile adopts what's left */ }
        }
        throw error;
      }
      if (finishHandoff !== undefined) {
        // A failed COMMIT must leave the hold intact. Still under the reservation,
        // withdraw only our own new lease if the hold cannot be cleared.
        try { finishHandoff(); }
        catch {
          this.store.savingWorkspaces([path], request.now, () => {
            if (this.store.getWorktree(path)?.leaseEpoch === leaseEpoch) this.store.forgetWorktree(path, request.now);
          });
          return held();
        }
      }
      granted = true;
      return {
        ok: true,
        worktree: row,
        created,
        ...(finishHandoff ? { warmClaimed: true } : {}),
        ...(includedFiles.length > 0 ? { includedFiles } : {}),
        resources: allocated.resources,
        ...(reclaimed === undefined ? {} : { reclaimed }),
        ...(resumedFromRun === undefined ? {} : { resumedFromRun }),
        ...(recoveryKind === undefined ? {} : { recoveryKind }),
        ...(base === undefined ? {} : { base }),
      };
    } finally {
      if (!granted) {
        await releaseCheckoutResources(this.options.root, resourcePath, allocated.resources.token);
        if (marked) {
          try { rmSync(join(path, MARKER), { force: true }); } catch { /* best-effort */ }
        }
      }
    }
  }

  /** Take away a checkout this lease made and couldn't record, still under its reservation: nobody has worked in it. */
  private async unmake(request: LeaseRequest, path: string, branchMade: string | null, finishHandoff: (() => void) | undefined): Promise<void> {
    if (this.store.getWorktree(path) !== null || this.inUse(path).held) return;
    // The transfer itself was complete; only its record is missing.
    finishHandoff?.();
    if (quarantined(path)) return;
    const removed = await this.teardown(request.repo, ["worktree", "remove", "--force", path], () => !quarantined(path));
    if (removed.code === 0 && branchMade !== null) await this.teardown(request.repo, ["update-ref", "-d", `refs/heads/${request.branch}`, branchMade]);
  }

  /**
   * Move an untouched checkout to current main, or say how far behind it is. Untouched means all three: on its own
   * branch, HEAD still the recorded base (or, with none recorded, a commit main already has), and nothing changed or
   * untracked. The move is `git reset --keep`, which refuses rather than overwrite anything; HEAD and the tree are read
   * again right before and after it, and any surprise fails the lease with the checkout left for a person.
   */
  private async freshen(repo: string, path: string, branch: string, taskRef: number, fresh: { main: string; recordedBase: string | null }, now: Date): Promise<{ ok: true; standing: BaseStanding | null } | { ok: false; message: string }> {
    const read = async (args: readonly string[]) => {
      const out = await this.hardened(repo)(GIT, [...READ_ONLY, ...args], { cwd: path, timeoutMs: WORKTREE_TIMEOUT_MS });
      return out.code === 0 ? out.stdout.trim() : null;
    };
    const main = await read(["rev-parse", "--verify", "--quiet", `${fresh.main}^{commit}`]);
    const head = await read(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    if (main === null || head === null) return { ok: true, standing: null };
    const count = await read(["rev-list", "--count", `${head}..${main}`]);
    const behind = count === null ? NaN : Number(count);
    if (!Number.isSafeInteger(behind)) return { ok: true, standing: null };
    const stay = (kept: BaseStanding["kept"]): { ok: true; standing: BaseStanding } => ({ ok: true, standing: { head, main, behind, moved: null, kept } });
    if (behind === 0) return stay(null);
    if (await read(["symbolic-ref", "-q", "HEAD"]) !== `refs/heads/${branch}`) return stay("not on its branch");
    if (fresh.recordedBase !== null && fresh.recordedBase !== head) return stay("has commits");
    const contained = await this.hardened(repo)(GIT, [...READ_ONLY, "merge-base", "--is-ancestor", head, main], { cwd: path, timeoutMs: WORKTREE_TIMEOUT_MS });
    if (contained.code !== 0) return stay("has commits");
    if (await this.isDirty(path) !== false) return stay("has changes");

    // Recorded before git moves it: a move that then fails leaves the next attempt's own base as the branch's origin.
    this.store.recordBranchBaseMove(taskRef, branch, head, main, now);
    const moved = await this.hardened(repo)(GIT, ["reset", "--keep", main], { cwd: path, timeoutMs: WORKTREE_TIMEOUT_MS });
    const after = await read(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    const branchNow = await read(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]);
    if (moved.code !== 0 || after !== main || branchNow !== main || await this.isDirty(path) !== false) {
      return { ok: false, message: `${path} could not be moved to current main (${firstLine(moved.stderr) || "it changed during the move"}) — leaving it for a person` };
    }
    return { ok: true, standing: { head: main, main, behind: 0, moved: { from: head, behind }, kept: null } };
  }

  /**
   * A crash can strand either a finished handoff or a partial source draft.
   * The expired lease can no longer authorize a commit, so this never ingests
   * the old result. It classifies the recovery context for the next freshly
   * fenced attempt, which must review and prove the inherited work itself.
   */
  private recoverableDraft(path: string, runId: number, latestRun: number | null): { runId: number; kind: "completed" | "partial" } | null {
    const prior = this.store.getRun(runId);
    if (prior === null) return null;
    // Once a fresh attempt has explicitly inherited a validated draft, keep
    // that lineage through an infrastructure/provider failure too. A warm
    // park resume also uses parentRun, but its parent is `parked`, never the
    // failed/interrupted source required here.
    // A later builder whose agent started owns its own conversation and draft, even if it inherited this checkout;
    // one cut off while still preparing added nothing, so the draft stays its parent's.
    if (prior.parentRun !== null && !(prior.role === "builder" && cutOff(prior) && prior.providerStartedAt !== null)) {
      const source = this.store.getRun(prior.parentRun);
      if (source !== null && cutOff(source)) {
        return { runId: source.id, kind: "partial" };
      }
    }
    // An attempt that stopped before its handoff (run 2085), or that this
    // computer stopped, left work it
    // never got to hand off: kept in place for the next attempt, never reset
    // — until a later attempt fails some other way. That failure may have
    // broken the tree, and the work is already saved (its own patch, and the
    // leftover patch the caller writes first), so the tree can be reset. A
    // crash or a sign-in that stopped working says nothing about the tree.
    // A resumed or repair turn is judged as part of the attempt it belongs to.
    const attemptOf = (one: Run | null): Run | null =>
      one !== null && one.role === "repair" && one.parentRun !== null ? this.store.getRun(one.parentRun) ?? one : one;
    const brokeTree = (one: Run | null): boolean =>
      one !== null && one.outcome === "failed" && !leftItsWork(one) && !cutOff(one) && one.reason !== "auth-expired" && one.reason !== "auth-refused";
    const attempt = attemptOf(prior)!;
    const later = latestRun !== null && latestRun > runId ? attemptOf(this.store.getRun(latestRun)) : null;
    // A sign-in refusal can predate any new work. Keep the original draft's lineage when one was inherited.
    const parent = attempt.parentRun === null ? null : this.store.getRun(attempt.parentRun);
    const unhanded = leftItsWork(attempt) && !(attempt.reason === "auth-expired" && parent && leftItsWork(parent))
      ? attempt : parent;
    if (unhanded !== null && leftItsWork(unhanded)) {
      return brokeTree(attempt) || brokeTree(later) ? null : { runId: unhanded.id, kind: "partial" };
    }
    if (prior.outcome !== null && !cutOff(prior)) return null;
    let names: string[];
    try {
      names = readdirSync(path).filter(name => name.startsWith(HANDOFF_PREFIX) && name.endsWith(MAILBOX_SUFFIX));
    } catch {
      return { runId, kind: "partial" };
    }
    if (names.length !== 1) return { runId, kind: "partial" };
    const read = readMailbox(join(path, names[0] as string));
    if (!read.ok) return { runId, kind: "partial" };
    const parsed = parseHandoff(read.raw.toString("utf8"));
    return {
      runId,
      kind: parsed.ok && parsed.handoff.status === "completed" ? "completed" : "partial",
    };
  }

  /**
   * Preserve a dirty tree's work as one patch — tracked changes against
   * HEAD, then each untracked file against nothing — under the evidence of
   * the last run that lived in this checkout (or a leftover folder when no
   * run is on record). Nothing is deleted here.
   */
  private async keepLeftover(path: string, evidenceRoot: string, now: Date): Promise<{ ok: true; file: string } | { ok: false; message: string }> {
    const lastRun = this.store.latestRunInWorktree(path);
    const dir = lastRun === null ? join(evidenceRoot, "leftover") : join(evidenceRoot, String(lastRun));
    const file = join(dir, lastRun === null ? `${now.toISOString().replace(/[:.]/g, "-")}.patch` : "leftover.patch");
    return saveWorkPatch(this.runner, path, file, `# leftover from ${path}\n# kept ${now.toISOString()} before the tree was reset for the next attempt\n`);
  }

  /** Back to HEAD, untracked gone, our lease note kept; proven clean after. */
  private async resetTree(path: string): Promise<{ ok: true } | { ok: false; message: string }> {
    const checkout = await this.teardown(path, ["checkout", "--", "."], () => !quarantined(path));
    if (checkout.code !== 0) return { ok: false, message: `${path}: git checkout failed while resetting (${firstLine(checkout.stderr)})` };
    const clean = await this.teardown(path, ["clean", "-fd", "-e", MARKER], () => !quarantined(path));
    if (clean.code !== 0) return { ok: false, message: `${path}: git clean failed while resetting (${firstLine(clean.stderr)})` };
    const dirty = await this.isDirty(path);
    if (dirty !== false) return { ok: false, message: `${path} is still not clean after the reset — leaving it for a person` };
    return { ok: true };
  }

  /** Leave a note naming the process holding this checkout. */
  private mark(path: string, runner: string, pid = process.pid): boolean {
    try {
      writeFileSync(join(path, MARKER), `${pid} ${runner} process ${currentBootId() ?? "unknown"} ${hostname()} ${currentMachineId() ?? "unknown"}\n`, "utf8");
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Hand a working copy back.
   *
   * The tree is inspected first, and dirt is reported rather than cleaned.
   * `git reset --hard` leaves untracked files behind and destroys work that
   * might have been repairable, which is why the failure taxonomy this project
   * borrows says to preserve a failed commit rather than blanket-reset.
   *
   * `leaseEpoch` is the lease the caller holds. A slow worker can wake after its attempt was recovered and the same
   * checkout leased again: that lease isn't its to end, so nothing changes. A worker that takes a running attempt over keeps
   * the lease as it is, so the caller also says whether the attempt is still its own (`stillOurs`).
   */
  async release(path: string, now: Date, leaseEpoch?: string | null, stillOurs: () => boolean = () => true): Promise<LeaseResult> {
    const initial = this.store.getWorktree(path);
    if (initial === null) {
      return { ok: false, reason: "git", message: `${path} is not a worktree we made` };
    }
    const moved: LeaseResult = { ok: false, reason: "held", message: `${path} has another lease now, so it was left alone` };
    if (leaseEpoch !== undefined && (initial.leaseEpoch ?? null) !== leaseEpoch) return moved;
    if (busy.has(path)) {
      return { ok: false, reason: "in-use", message: `${path} is busy; try again in a moment` };
    }
    busy.set(path, "releasing");
    let releaseReservation: (() => Promise<void>) | null = null;
    try {
      let unwritable: string | null = null;
      try {
        releaseReservation = await reserveCheckout(path, why => { unwritable = why; });
      } catch (error) {
        const why = unwritable ?? (error instanceof Error ? error.message : String(error));
        return { ok: false, reason: "reservation", message: `${path} could not be reserved: ${why}` };
      }
      if (releaseReservation === null) {
        return unwritable === null
          ? { ok: false, reason: "in-use", message: `${path} is busy; try again in a moment` }
          : { ok: false, reason: "reservation", message: `${path} could not be reserved: ${unwritable}` };
      }
      const existing = this.store.getWorktree(path);
      if (existing === null) {
        return { ok: false, reason: "git", message: `${path} is not a worktree we made` };
      }
      if (existing.leaseEpoch !== initial.leaseEpoch) return moved;

      const dirty = await this.isDirty(path);
      if (this.store.getWorktree(path)?.leaseEpoch !== existing.leaseEpoch || !stillOurs()) return moved;
      // Free ports/DB resources using this lease's exact allocation token BEFORE publishing the checkout
      // as released, while holding `busy` + `reserveCheckout(path)` so no replacement lease can interleave.
      const expectedToken = typeof existing.leaseEpoch === "string" && existing.leaseEpoch !== ""
        ? existing.leaseEpoch
        : null;
      if (expectedToken !== null) {
        await releaseCheckoutResources(this.options.root, path, expectedToken);
      }

      const row: WorktreeRow = {
        ...existing,
        runner: null,
        releasedAt: now.toISOString(),
        // Unknown counts as unverified. Saying "clean" about a tree we could not
        // read would hand the next runner a surprise.
        verified: dirty === false,
        // Occupancy ended: the epoch rotates HERE too, so a peek proved
        // against the tenancy that just ended can only discard (finding 28).
        leaseEpoch: randomBytes(12).toString("hex"),
      };
      this.store.savingWorkspaces([path], now, () => {
        if (this.store.getWorktree(path)?.leaseEpoch !== existing.leaseEpoch || !stillOurs()) throw Error("Workspace owner changed during release");
        this.store.saveWorktree(row, { at: now });
        rmSync(join(path, MARKER), { force: true });
      });

      if (dirty === null) {
        return { ok: false, reason: "git", message: `${path} could not be inspected on release` };
      }
      if (dirty) {
        return {
          ok: false,
          reason: "dirty",
          message: `${path} still has uncommitted or untracked work — it is kept, not cleaned`,
        };
      }
      return { ok: true, worktree: row, created: false };
    } finally {
      try { if (releaseReservation !== null) await releaseReservation(); } finally { busy.delete(path); }
    }
  }

  /**
   * Worktrees git knows about that this pool does not, and the reverse.
   *
   * The first is somebody else's business and is left alone. The second is
   * ours: a row for a directory that is no longer there, which happens when a
   * machine is reimaged or a pool root is deleted between runs.
   */
  /**
   * Remove a released checkout and its branch (v4 review, finding 3): the
   * read-only roles' workspaces are disposable, so the next attempt starts
   * from the requested base instead of whatever the last one saw. Refused
   * while a process holds the directory; a failure leaves the checkout
   * where `worktrees` can see it rather than pretending it is gone.
   */
  async discard(path: string, now: Date): Promise<{ ok: true } | { ok: false; message: string }> {
    const initial = this.store.getWorktree(path);
    if (initial === null) return { ok: false, message: `${path} is not a worktree we made` };
    if (initial.releasedAt === null) return { ok: false, message: `${path} is still leased — release it first` };
    if (busy.has(path)) return { ok: false, message: `${path} is in use — leaving it alone` };
    const occupied = this.inUse(path);
    if (occupied.held) return { ok: false, message: `${path} is being used by process ${occupied.by} — leaving it alone` };
    busy.set(path, "removing");
    const releaseReservation = await reserveCheckout(path);
    if (releaseReservation === null) { busy.delete(path); return { ok: false, message: `${path} is in use — leaving it alone` }; }
    try {
      const existing = this.store.getWorktree(path);
      if (existing === null) return { ok: false, message: `${path} is not a worktree we made` };
      if (existing.releasedAt === null || existing.runner !== null || existing.leaseEpoch !== initial.leaseEpoch) {
        return { ok: false, message: `${path} is still leased — release it first` };
      }
      const occupiedNow = this.inUse(path);
      if (occupiedNow.held) return { ok: false, message: `${path} is being used by process ${occupiedNow.by} — leaving it alone` };
      if (quarantined(path)) return { ok: false, message: `${path} needs inspection after a failed checkout transfer.` };
      const removed = await this.teardown(existing.repo, ["worktree", "remove", "--force", path]);
      if (removed.code !== 0) return { ok: false, message: `git worktree remove: ${removed.stderr.trim() || `exit ${removed.code}`}` };
      // The branch is disposable too; a failure here is bookkeeping, not custody.
      await this.teardown(existing.repo, ["branch", "-D", existing.branch], () =>
        !quarantined(path) && !taskBranchHeld(this.store, existing.repo, existing.branch, this.root));
      forgetIncludedRecord(path);
      removeCheckoutBuildCache(existing.repo, path);
      const leftover = readVerifiedCheckoutResources(path);
      if (leftover !== null) await releaseCheckoutResources(this.options.root, path, leftover.token);
      this.store.forgetWorktree(path, now);
      return { ok: true };
    } finally {
      try { await releaseReservation(); } finally { busy.delete(path); }
    }
  }

  async orphans(
    repo: string,
  ): Promise<{ ok: true; untracked: string[]; missing: string[] } | { ok: false; message: string; signal?: NodeJS.Signals }> {
    const listed = await this.teardown(repo, ["worktree", "list", "--porcelain"]);
    // A listing that failed is not a listing that came back empty. Treating
    // it as empty would report every stored row as missing — and anything
    // acting on that answer would erase real bookkeeping over a git hiccup.
    if (listed.code !== 0) {
      return {
        ok: false,
        ...(!listed.timedOut && listed.signal && { signal: listed.signal }),
        message: `git could not list ${repo}'s worktrees — ${listed.stderr.trim() || `exit ${listed.code}`}`,
      };
    }
    const onDisk = new Set(
      listed.stdout
        .split("\n")
        .filter(line => line.startsWith("worktree "))
        .map(line => line.slice("worktree ".length).trim()),
    );

    const ours = this.store.listWorktrees().filter(row => row.repo === repo);
    const known = new Set(ours.map(row => row.path));

    return {
      ok: true,
      untracked: [...onDisk].filter(path => !known.has(path) && path !== repo),
      missing: ours.filter(row => !onDisk.has(row.path)).map(row => row.path),
    };
  }

  /**
   * Take responsibility for worktrees that exist but nothing recorded.
   *
   * These turn up after a crash between `git worktree add` and the row that
   * should have followed it, or when a database is replaced while checkouts
   * survive on disk. Left alone they are invisible: git knows about them,
   * every pool query does not, and the same branch gets checked out again
   * beside them.
   *
   * Adopted **released and unverified**, never leased. Nobody watched them
   * being made, so they are a claim about the past — the same rule that
   * governs a dead runner's worktrees, for the same reason.
   *
   * Rows whose directory is gone are dropped: a lease over a path that does
   * not exist can only refuse work that could otherwise have run.
   */
  async adopt(
    repo: string,
    now: Date,
  ): Promise<{ ok: true; adopted: string[]; forgotten: string[] } | { ok: false; message: string; signal?: NodeJS.Signals }> {
    const found = await this.orphans(repo);
    // Fail closed, before anything is written or forgotten: an answer built
    // on a failed listing would adopt nothing and erase everything.
    if (!found.ok) return found;

    // Only what lives under this pool's root is ours to adopt. A worktree the
    // operator made by hand, wherever they made it, is somebody's business —
    // it is named by `orphans()` and left exactly where it is. Compared as
    // real paths, because git reports where a directory actually is while the
    // configured root may reach it through a symlink (macOS's /var, for one).
    const real = (path: string) => {
      try {
        return realpathSync(path);
      } catch {
        return path;
      }
    };
    const root = normalisePath(real(this.options.root)) + "/";
    const adoptable = found.untracked.filter(path => normalisePath(real(path)).startsWith(root) && !isWarmPath(this.options.root, path));
    // Nothing to adopt or forget: no write transaction (each pass of every project would otherwise wait at the lock).
    if (adoptable.length === 0 && found.missing.length === 0) return { ok: true, adopted: [], forgotten: [] };

    // Git's listing is a survey, not permission to overwrite custody. A
    // builder may create and record a worktree while the listing is in
    // flight. Recheck under the writer transaction, and never forget an
    // owned checkout or a directory that appeared after the listing.
    return askingFirst(this.store.handle, () => {
      for (const path of adoptable) this.inUse(path);
    }, () => this.store.savingWorkspaces([...adoptable, ...found.missing], now, () => {
      const adopted: string[] = [];
      const forgotten: string[] = [];
      for (const path of adoptable) {
        if (this.store.getWorktree(path) !== null || quarantined(path) || this.inUse(path).held) continue;
        this.store.saveWorktree({
          path,
          repo,
          // The branch is not knowable from the listing alone, and inventing one
          // would be worse than admitting it: whoever verifies this will look.
          branch: "unknown",
          runner: null,
          taskRef: null,
          createdAt: now.toISOString(),
          leasedAt: null,
          releasedAt: now.toISOString(),
          verified: false,
        });
        adopted.push(path);
      }
      for (const path of found.missing) {
        const current = this.store.getWorktree(path);
        if (current === null || current.repo !== repo || (current.runner !== null && current.releasedAt === null) || existsSync(path)) continue;
        this.store.forgetWorktree(path, now);
        forgotten.push(path);
      }
      return { ok: true as const, adopted, forgotten };
    }));
  }

  /**
   * Whether a let-go checkout could go without losing anything: clean (no tracked/untracked changes and no ignored
   * files outside the explicit regenerable allowlist `REGENERABLE_IGNORED_*`, Toolroll's own files aside), and
   * everything its HEAD reaches on a branch, tag or remote. Reads only, through `git` when given (teardown's hardened git).
   */
  async inspect(path: string, git: Git = this.teardown): Promise<"clean" | KeptWhy> {
    // A checkout that had a git incident lately is left alone (git-incident.ts): nothing re-runs git there each pass.
    if (quietAfterIncident(path)) return "unreadable";
    const dirty = await this.isDirty(path, true, git);
    if (dirty !== false) return dirty === null ? "unreadable" : "has changes";
    const keptIgnored = await this.hasNonRegenerableIgnored(path, git);
    if (keptIgnored !== false) return keptIgnored === null ? "unreadable" : "has changes";
    // Commits only this checkout's HEAD reaches (a detached HEAD moved on) exist nowhere else.
    const own = await git(path, [...READ_ONLY, "rev-list", "-1", "HEAD", "--not", "--branches", "--tags", "--remotes"]);
    if (own.code !== 0) return "unreadable";
    return own.stdout.trim() === "" ? "clean" : "has commits";
  }

  /**
   * Whether the checkout holds any ignored file outside `REGENERABLE_IGNORED_*`.
   * Returns `null` when git could not list ignored paths (fail closed: never assume clean).
   */
  private async hasNonRegenerableIgnored(path: string, git: Git = this.teardown): Promise<boolean | null> {
    const listed = await git(path, [...READ_ONLY, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]);
    if (listed.code !== 0) return null;
    for (const entry of listed.stdout.split("\0")) {
      if (entry === "") continue;
      if (!isRegenerableIgnoredPath(entry) && !isUnmodifiedIncludedPath(path, entry)) return true;
    }
    return false;
  }

  /**
   * Read-only bounded inspection for budgeted summaries (`toolroll storage`): never waits indefinitely on git-views
   * locks or subprocesses, and returns `"timed-out"` instead of `"unreadable"` when the deadline or lock budget fires.
   * Never used for deletion decisions.
   */
  async inspectBounded(row: WorktreeRow, bounds: { lockTimeoutMs?: number; deadlineMs?: number }): Promise<"clean" | KeptWhy | "timed-out"> {
    if (bounds.deadlineMs !== undefined && Date.now() >= bounds.deadlineMs) return "timed-out";
    let hitBudget = false;
    const raw = teardownGit(this.runner, { repo: row.repo }, bounds.lockTimeoutMs, "git", bounds.deadlineMs);
    const git: Git = async (cwd, args) => {
      const res = await raw(cwd, args);
      if (checkoutBusy(res) || res.timedOut || (bounds.deadlineMs !== undefined && Date.now() >= bounds.deadlineMs)) hitBudget = true;
      return res;
    };
    const found = await this.inspect(row.path, git);
    return found === "unreadable" && hitBudget ? "timed-out" : found;
  }

  /**
   * Whether a checkout a task may still come back to can go, beyond `inspect`: a later lease of its branch must make the
   * same checkout, and every commit its task recorded must outlive it (git's garbage collection counts a worktree's HEAD
   * and reflog; once they go only a branch holds a commit). So: the folder is the pool's own, the checkout belongs to its
   * project by the plane's record (`boundDirs`, not its `.git` file), its HEAD is its recorded branch, every recorded
   * `heads` commit is on a branch, and no ref lives only in this worktree. Reads only; anything unreadable keeps it.
   */
  async proveRecreatable(row: WorktreeRow, heads: readonly string[]): Promise<"clean" | KeptWhy> {
    return this.proveRecreatableWith(row, heads, teardownGit(this.runner, { repo: row.repo }));
  }

  /** Bounded variant of `proveRecreatable` for budgeted summaries (`toolroll storage`); never used for deletion. */
  async proveRecreatableBounded(row: WorktreeRow, heads: readonly string[], bounds: { lockTimeoutMs?: number; deadlineMs?: number }): Promise<"clean" | KeptWhy | "timed-out"> {
    if (bounds.deadlineMs !== undefined && Date.now() >= bounds.deadlineMs) return "timed-out";
    let hitBudget = false;
    const raw = teardownGit(this.runner, { repo: row.repo }, bounds.lockTimeoutMs, "git", bounds.deadlineMs);
    const git: Git = async (cwd, args) => {
      const res = await raw(cwd, args);
      if (checkoutBusy(res) || res.timedOut || (bounds.deadlineMs !== undefined && Date.now() >= bounds.deadlineMs)) hitBudget = true;
      return res;
    };
    const found = await this.proveRecreatableWith(row, heads, git);
    return found === "unreadable" && hitBudget ? "timed-out" : found;
  }

  private async proveRecreatableWith(row: WorktreeRow, heads: readonly string[], git: Git): Promise<"clean" | KeptWhy> {
    if (quietAfterIncident(row.path)) return "unreadable";
    if (row.branch === "unknown" || !insidePool(this.options.root, row.path) || heads.some(one => !/^[0-9a-f]{40,64}$/.test(one))) return "unreadable";
    const head = await git(row.path, [...READ_ONLY, "symbolic-ref", "-q", "HEAD"]);
    if (head.code === 1) return "not on its branch";
    if (head.code !== 0) return "unreadable";
    if (head.stdout.trim() !== `refs/heads/${row.branch}`) return "not on its branch";
    const branch = await git(row.repo, [...READ_ONLY, "rev-parse", "--verify", "--quiet", `refs/heads/${row.branch}^{commit}`]);
    if (branch.code !== 0) return "unreadable";
    if (heads.length > 0) {
      const unheld = await git(row.repo, [...READ_ONLY, "rev-list", "-1", ...heads, "--not", "--branches"]);
      if (unheld.code !== 0) return "unreadable";
      if (unheld.stdout.trim() !== "") return "has commits";
    }
    const own = await git(row.path, [...READ_ONLY, "for-each-ref", "--count=1", "refs/worktree", "refs/bisect", "refs/rewritten"]);
    if (own.code !== 0) return "unreadable";
    return own.stdout.trim() === "" ? "clean" : "has commits";
  }

  /**
   * Keep storage in check: remove the working copies nobody needs any more. Of `rows`, a checkout goes when it is
   * let go, nothing holds it, `wanted` says it may go (asked again right before it goes, so a task coming back or a
   * lease since keeps it) and `inspect` finds it clean, then clean still right before it goes (git refuses an edit
   * made after that). Only the working copy goes: its branch, and so every commit,
   * stays, and a later lease of the same branch makes a new one. At most `max` go per pass. Every git command goes
   * through `git` when given: landed cleanup passes its hardened teardown git (teardown-git.ts). `proof` is asked last,
   * inside the reservation, for what `inspect` doesn't cover (idle cleanup: `proveRecreatable`). `finalCheck`, when
   * provided, runs synchronously AFTER all awaited proofs and Git inspections, immediately before protocol-file cleanup
   * and `git worktree remove`, under the SAME reservation; returning `false` aborts removal cleanly.
   */
  async prune(rows: readonly WorktreeRow[], wanted: (row: WorktreeRow, fresh: boolean) => boolean | Promise<boolean>, max = Infinity, git: Git = this.teardown, proof?: (row: WorktreeRow) => Promise<"clean" | KeptWhy>, finalCheck?: (row: WorktreeRow) => boolean): Promise<{ removed: WorktreeRow[]; kept: { path: string; why: KeptWhy }[] }> {
    const removed: WorktreeRow[] = [];
    const kept: { path: string; why: KeptWhy }[] = [];
    const idle = (row: WorktreeRow | null, releasedAt: string) =>
      row !== null && row.runner === null && row.releasedAt === releasedAt && !quarantined(row.path) && !this.inUse(row.path).held;
    // Hundreds of rows, each judged and some read with git: the loop gets a turn between them (loop-yield.ts).
    const slice = loopSlicer();
    for (const row of rows) {
      if (removed.length >= max) break;
      await slice();
      if (row.releasedAt === null || row.runner !== null || busy.has(row.path)) continue;
      const selected = wanted(row, false);
      if (!(typeof selected === "boolean" ? selected : await selected)) continue;
      if (!existsSync(row.path) || !idle(row, row.releasedAt)) continue;
      const found = await this.inspect(row.path, git);
      if (found !== "clean") { kept.push({ path: row.path, why: found }); continue; }
      if (busy.has(row.path)) continue;
      busy.set(row.path, "removing");
      const release = await reserveCheckout(row.path);
      if (release === null) { busy.delete(row.path); continue; }
      try {
        // A lease, or a task coming back, since the listing wins: look again right before removing.
        const now = this.store.getWorktree(row.path);
        if (!idle(now, row.releasedAt)) continue;
        // Landed cleanup rechecks Git here; existing synchronous guards keep their synchronous path.
        const allowed = wanted(now as WorktreeRow, true);
        if (!(typeof allowed === "boolean" ? allowed : await allowed)) continue;
        const proven = proof === undefined ? "clean" : await proof(now as WorktreeRow);
        if (proven !== "clean") { kept.push({ path: row.path, why: proven }); continue; }
        const releasedAt = row.releasedAt;
        const stillAllowed = (): boolean => {
          const latest = this.store.getWorktree(row.path);
          if (!idle(latest, releasedAt)) return false;
          return finalCheck === undefined ? true : finalCheck(latest as WorktreeRow);
        };
        if (!stillAllowed()) continue;
        const gone = await this.removeCleanCopy(row, git, stillAllowed);
        if (gone === "aborted") continue;
        if (gone !== "removed") { kept.push({ path: row.path, why: gone }); continue; }
        removed.push(row);
      } finally { await release(); busy.delete(row.path); }
    }
    return { removed, kept };
  }

  /**
   * Drop a let-go, idle checkout's dependencies and build output: the folders .gitignore hides that are named like
   * them (SLIM_NAMES). Its work, tracked or untracked, is untouched. The setup stamp goes first, so the next lease
   * runs the project's setup again and restores them. `wanted` is asked again right before anything goes; `deps`
   * false keeps node_modules (no setup would restore it).
   */
  async slim(row: WorktreeRow, wanted: (row: WorktreeRow) => boolean, deps = true): Promise<{ ok: true; dropped: string[]; bytes: number } | { ok: false; message: string }> {
    const idle = (now: WorktreeRow | null) => now !== null && now.runner === null && now.releasedAt !== null && now.releasedAt === row.releasedAt && !quarantined(row.path) && !this.inUse(row.path).held;
    if (busy.has(row.path) || !existsSync(row.path) || !idle(this.store.getWorktree(row.path))) return { ok: false, message: `${row.path} is in use` };
    const listed = await this.teardown(row.path, [...READ_ONLY, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]);
    if (listed.code !== 0) return { ok: false, message: `git couldn't list ${row.path}` };
    const drop = listed.stdout.split("\0").filter(one => one.endsWith("/")).map(one => one.slice(0, -1))
      .filter(one => { const name = one.split("/").at(-1)!; return SLIM_NAMES.includes(name) && (deps || name !== "node_modules"); });
    if (drop.length === 0) return { ok: true, dropped: [], bytes: 0 };
    const targets = drop.map(one => join(row.path, one));
    // Measure uncached build-output folders asynchronously before holding the checkout so the hold stays short (node_modules counts 0).
    const bytes = await slimBytes(targets, storageSizes);
    if (busy.has(row.path)) return { ok: false, message: `${row.path} is in use` };
    busy.set(row.path, "removing");
    const release = await reserveCheckout(row.path);
    if (release === null) { busy.delete(row.path); return { ok: false, message: `${row.path} is in use` }; }
    const note = join(row.path, MARKER);
    let held = false;
    try {
      const now = this.store.getWorktree(row.path);
      if (!idle(now) || !wanted(now!)) return { ok: false, message: `${row.path} is in use` };
      // Held while it slims: another process's lease sees this process in it.
      try { writeFileSync(note, `${process.pid} storage-retention slimming ${currentBootId() ?? "unknown"} ${hostname()} ${currentMachineId() ?? "unknown"}\n`, "utf8"); held = true; } catch { return { ok: false, message: `${row.path} couldn't be held` }; }
      this.store.forgetWorktreeSetup(row.path);
      for (const one of targets) {
        if (quarantined(row.path)) return { ok: false, message: `${row.path} needs inspection after a failed checkout transfer.` };
        await rm(one, { recursive: true, force: true, maxRetries: 3 });
      }
      storageSizes.forget(targets);
      return { ok: true, dropped: drop, bytes };
    } finally {
      if (held) rmSync(note, { force: true });
      await release();
      busy.delete(row.path);
    }
  }

  /**
   * Throw away a let-go checkout kept for its changes, on purpose: the working copy and what is uncommitted in it
   * go; its branch, and every commit on it, stays. Refused while anything holds it.
   */
  async discardChanges(path: string): Promise<{ ok: true; row: WorktreeRow } | { ok: false; message: string }> {
    const row = this.store.getWorktree(path);
    if (row === null) return { ok: false, message: `${path} is not a checkout Toolroll made` };
    if (row.releasedAt === null || row.runner !== null || busy.has(path)) return { ok: false, message: `${path} is in use — it can't be discarded now` };
    const occupied = this.inUse(path);
    if (occupied.held) return { ok: false, message: `${path} is being used by process ${occupied.by} — it can't be discarded now` };
    busy.set(path, "removing");
    const release = await reserveCheckout(path);
    if (release === null) { busy.delete(path); return { ok: false, message: `${path} is in use` }; }
    try {
      if (quarantined(path)) return { ok: false, message: `${path} needs inspection after a failed checkout transfer.` };
      const fresh = this.store.getWorktree(path);
      if (fresh === null || fresh.runner !== null || fresh.releasedAt !== row.releasedAt || this.inUse(path).held) return { ok: false, message: `${path} is in use` };
      if (!existsSync(path)) {
        this.forgetIfIdle(row);
        return { ok: true, row };
      }
      return (await this.removeWorkingCopy(row)) ? { ok: true, row } : { ok: false, message: `git would not remove ${path}` };
    } finally { await release(); busy.delete(path); }
  }

  /** Throw away one idle checkout's working copy, changes and all (the caller holds it in `busy`), and forget its row.
   * Only `discardChanges`, where losing them is what a person asked for. */
  private async removeWorkingCopy(row: WorktreeRow): Promise<boolean> {
    // Held while it goes: another process's lease sees this process in it (the busy map is this process's only).
    const note = join(row.path, MARKER);
    try { writeFileSync(note, `${process.pid} storage-retention removing ${currentBootId() ?? "unknown"} ${hostname()} ${currentMachineId() ?? "unknown"}\n`, "utf8"); } catch { return false; }
    const gone = await this.teardown(row.repo, ["worktree", "remove", "--force", row.path]);
    if (gone.code !== 0) { rmSync(note, { force: true }); return false; }
    removeCheckoutBuildCache(row.repo, row.path);
    const leftover = readVerifiedCheckoutResources(row.path);
    if (leftover !== null) await releaseCheckoutResources(this.options.root, row.path, leftover.token);
    this.forgetRemoved(row);
    return true;
  }

  /**
   * Remove one idle checkout's working copy only while it is still clean (the caller holds it in `busy`, and its
   * reservation outside the checkout holds it for other processes): inspected once more right before it goes, then
   * removed without --force, so git itself refuses an edit made since. Only Toolroll's own files go first, because
   * git's check would count them.
   */
  private async removeCleanCopy(row: WorktreeRow, git: Git, beforeRemove?: () => boolean): Promise<"removed" | "aborted" | KeptWhy> {
    const found = await this.inspect(row.path, git);
    if (found !== "clean") return found;
    const status = await git(row.path, [...READ_ONLY, "status", "--porcelain", "--untracked-files=all", "--ignore-submodules=all"]);
    if (status.code !== 0) return "unreadable";
    // Check now, then again inside teardownGit after its awaited preflight, before touching any files.
    if (beforeRemove !== undefined && !beforeRemove()) return "aborted";
    let aborted = false;
    const gone = await git(row.repo, ["worktree", "remove", row.path], () => {
      if (beforeRemove !== undefined && !beforeRemove()) { aborted = true; return false; }
      for (const line of status.stdout.split("\n")) {
        const name = line.startsWith("?? ") ? line.slice(3).trim() : "";
        if (name === MARKER || (name !== "" && looksLikeProtocolFile(name))) rmSync(join(row.path, name), { recursive: true, force: true });
      }
      return true;
    });
    if (aborted) return "aborted";
    if (gone.code !== 0) return (await this.isDirty(row.path, false, git)) === false ? "git refused" : "has changes";
    removeCheckoutBuildCache(row.repo, row.path);
    const leftover = readVerifiedCheckoutResources(row.path);
    if (leftover !== null) await releaseCheckoutResources(this.options.root, row.path, leftover.token);
    this.forgetRemoved(row);
    return "removed";
  }

  private forgetRemoved(row: WorktreeRow): void {
    forgetIncludedRecord(row.path);
    this.forgetIfIdle(row);
  }

  private forgetIfIdle(row: WorktreeRow): void {
    const now = this.clock();
    this.store.savingWorkspaces([row.path], now, () => {
      const still = this.store.getWorktree(row.path);
      if (still !== null && still.runner === null && still.releasedAt === row.releasedAt) this.store.forgetWorktree(row.path, now);
    });
  }

  /** isDirty, but an inspection that failed says why: git's first line, or its exit code. */
  private async dirtyOrWhy(path: string): Promise<boolean | string> {
    const status = await this.teardown(path, [...READ_ONLY, "status", "--porcelain", "--untracked-files=all", "--ignore-submodules=all"]);
    if (status.code !== 0) return firstLine(status.stderr) || `git exited ${status.code}`;
    return status.stdout.split("\n").filter(line => line.trim() !== "").some(line => !line.trimEnd().endsWith(MARKER));
  }


  /**
   * Whether anybody's work is in there. null means we could not tell, which is
   * neither clean nor dirty and must not be rounded to either.
   *
   * `--untracked-files=all` and no `--ignored`: build output that .gitignore
   * hides is not work, but a file somebody dropped in and never staged is.
   */
  private async isDirty(path: string, ignoreOwnFiles = false, git: Git = this.teardown): Promise<boolean | null> {
    const status = await git(path, [...READ_ONLY, "status", "--porcelain", "--untracked-files=all", "--ignore-submodules=all"]);
    if (status.code !== 0) return null;

    // Our own lease note is not the operator's work. Without this the marker
    // makes every checkout permanently dirty, which would jam the pool shut on
    // the first lease — untracked files counting as dirty is the right rule,
    // and this is the one file it must not apply to.
    // Deciding whether a checkout can go, the files Toolroll wrote at its top (a progress note, a handoff, a
    // proof list) are not a person's work either; any other untracked or changed file still is.
    return status.stdout
      .split("\n")
      .filter(line => line.trim() !== "")
      .some(line => !line.trimEnd().endsWith(MARKER) && !(ignoreOwnFiles && line.startsWith("?? ") && looksLikeProtocolFile(line.slice(3).trim())));
  }

  /** All disposal and inspection paths share the hardened teardown boundary. */
  private readonly teardown: Git = (cwd, args, beforeRemove) => teardownGit(this.runner)(cwd, args, beforeRemove);

  /** Run hardened git in the main repository (shared by warm-pool housekeeping and claim). */
  runRepoGit(repo: string, args: readonly string[], prefix: readonly string[] = []): Promise<ExecResult> {
    return this.git(repo, args, prefix);
  }

  /** Run hardened git inside a linked checkout bound to `repo` (shared by warm-pool refresh and claim). */
  runCheckoutGit(repo: string, cwd: string, args: readonly string[], prefix: readonly string[] = []): Promise<ExecResult> {
    return this.hardened(repo)(GIT, [...prefix, ...args], { cwd, timeoutMs: WORKTREE_TIMEOUT_MS });
  }

  /** Remove one clean warm standby worktree without `--force`, so git itself refuses any concurrent edit. */
  async removeCleanWarmWorktree(repo: string, path: string, beforeRemove?: () => boolean): Promise<boolean> {
    const gone = await this.teardown(repo, ["worktree", "remove", path], () => !quarantined(path) && (beforeRemove?.() ?? true));
    return gone.code === 0;
  }

  private git(
    cwd: string,
    args: readonly string[],
    prefix: readonly string[] = [],
  ): Promise<ExecResult> {
    return this.hardened(cwd)(GIT, [...prefix, ...args], { cwd, timeoutMs: WORKTREE_TIMEOUT_MS });
  }
}

function firstLine(text: string): string {
  const [line = ""] = text.trim().split("\n");
  return line;
}

/** Whether a checkout had a git incident within INCIDENT_QUIET_MS (by its real path, as incidents record it). */
function quietAfterIncident(path: string): boolean {
  let real: string;
  try { real = realpathSync(path); } catch { return false; }
  try { return recentGitIncident(gitIncidentRecord(), real, new Date(Date.now() - INCIDENT_QUIET_MS)); } catch { return false; }
}
