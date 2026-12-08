/**
 * The pool of working copies, and the leases over them.
 *
 * Thin TypeScript bridge over Toolroll's Rust checkout pool (`tui/crates/toolroll-engine/src/worktree_pool.rs`):
 * - Every lease, release, reservation (`openat`/`renameat`/`O_NOFOLLOW` on pinned dirfds),
 *   broken-checkout set-aside recovery, orphan survey, adoption, inspection, recreatability proof,
 *   clean removal, slimming, discard, and leftover patch runs in `toolroll-engine` (via live
 *   Executor IPC `/v1/worktrees/*` when attached, or async `toolroll-engine worktree <op>`).
 */

import { createHash } from "node:crypto";
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { currentBootId } from "./boot-identity.js";
import { execEngineLivenessSync, execEngineWorktreeAsync } from "./engine-launch.js";
import { INCIDENT_QUIET_MS, recentGitIncident } from "./git-incident.js";
import { loopSlicer } from "./loop-yield.js";
import { currentMachineId, thisMachine } from "./machine-identity.js";
import { storageSizes } from "./storage.js";
import { gitIncidentRecord, type Git } from "./teardown-git.js";
import { looksLikeProtocolFile } from "./evidence.js";
import type { ExecResult, RunOptions } from "./exec.js";
import type { Run, Store, WorktreeRow } from "./store.js";

export type Runner = (
  file: string,
  args: readonly string[],
  options?: RunOptions,
) => Promise<ExecResult>;

export type PoolOptions = {
  /** Where worktrees are created. Outside the repo, and outside any sync root. */
  root: string;
  runner?: Runner;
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
   * evidence and reset the tree for the next attempt.
   */
  reclaim?: { evidenceRoot: string };
  /** With `base`: a branch that already exists (its checkout removed by storage retention) is checked out as it
   * stands, as its kept checkout would have been reused. */
  reuseBranch?: boolean;
  /**
   * Start from current main (fresh base): a checkout still at its recorded base — no commits of its own — and with no
   * changes moves, with its branch, to `main` before the attempt.
   */
  freshBase?: { main: string; recordedBase: string | null };
  /**
   * Safe dirfd-pinned automatic recovery: when an existing released checkout owned by this task
   * fails inspection/reset (e.g. a nested repository under `evidence/`), verify it holds no
   * staged-only index changes, detached HEAD, worktree-local refs, or reflog-only commits,
   * atomically set aside BOTH the working tree and its git admin directory via pinned `renameat`
   * (never `git worktree prune`), and recreate a clean checkout of the same branch.
   */
  recover?: boolean;
};

/** Where a checkout stands against current main once its lease is granted (fresh base). */
export type BaseStanding = {
  head: string;
  main: string;
  behind: number;
  moved: { from: string; behind: number } | null;
  kept: "has commits" | "has changes" | "not on its branch" | null;
};

export type LeaseResult =
  | {
      ok: true;
      worktree: WorktreeRow;
      created: boolean;
      reclaimed?: string;
      resumedFromRun?: number;
      recoveryKind?: "completed" | "partial";
      base?: BaseStanding | null;
      /** Set when automatic broken-checkout recovery moved the broken copy + admin dir aside. */
      setAside?: string;
    }
  | { ok: false; reason: LeaseFailure; message: string };

export type LeaseFailure =
  | "held"
  | "dirty"
  | "git"
  | "unverified"
  | "unknown-runner"
  | "in-use"
  | "reservation";

/** Why storage retention left a checkout in place. */
export type KeptWhy = "has changes" | "has commits" | "not on its branch" | "unreadable" | "git refused";

/** The note a lease leaves in the checkout, naming the process holding it. */
export const MARKER = ".standing-orders-lease";

/** The reflog message of a branch Toolroll created, naming it. */
export const branchCreatedMessage = (branch: string): string => `Toolroll created branch ${branch}`;

/** Scouts' disposable branches: never landed work. */
export const SCOUT_PREFIX = "toolroll-scout/";

/** What a kept checkout drops once its run ends (only where .gitignore hides it): dependencies and build output. */
export const SLIM_NAMES: readonly string[] = [
  "node_modules", "dist", "build", "out", ".next", ".nuxt", ".svelte-kit", ".turbo", ".parcel-cache", "coverage", "target",
];

/** Creating a worktree copies a tree; it is local work but not instant. */
export const WORKTREE_TIMEOUT_MS = 60_000;

const READ_ONLY = ["--no-optional-locks"] as const;

/** A path for this repository and branch that is stable across runs. */
export function worktreePath(root: string, repo: string, branch: string): string {
  const digest = createHash("sha256")
    .update(`${normalisePath(repo)}\u0000${branch}`, "utf8")
    .digest("hex")
    .slice(0, 8);
  return join(root, safeSegment(basenameOf(repo)), `${safeSegment(branch)}-${digest}`);
}

/** The pool root a checkout at `path` of `repo` was made under (worktreePath's layout), or null for one it didn't make. */
export function poolRootOf(path: string, repo: string): string | null {
  const project = dirname(path);
  return basename(project) === safeSegment(basenameOf(repo)) && /-[0-9a-f]{8}$/.test(basename(path))
    ? dirname(project)
    : null;
}

function normalisePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "");
}

function basenameOf(repo: string): string {
  const parts = repo.replace(/\\/g, "/").replace(/\/+$/, "").split("/");
  return parts[parts.length - 1] ?? "repo";
}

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
  const bootId = currentBootId();
  writeFileSync(join(path, MARKER), `${pid} ${runner} group ${bootId ?? "unknown"} ${hostname()} ${currentMachineId() ?? "unknown"}\n`, "utf8");
}

/** Read-only occupancy witness shared with stop settlement (routed through Rust `toolroll-engine liveness`). */
export function worktreeProcessOccupancy(path: string): { held: true; by: number } | { held: false } {
  const machine = thisMachine();
  const bootId = currentBootId();
  const args = [
    "worktree-occupancy",
    "--worktree", path,
    "--self-pid", String(process.pid),
    ...(bootId === null ? ["--boot-unknown"] : ["--boot-id", bootId]),
    ...(machine.id === null ? [] : ["--machine-id", machine.id]),
    ...(machine.hosts.length === 0 ? [] : ["--hosts", machine.hosts.join(",")]),
  ];
  const res = execEngineLivenessSync<{ held: boolean; by?: number; unreadable?: string }>(args);
  if (res === null || res.unreadable !== undefined) {
    return { held: true, by: 0 };
  }
  return res.held ? { held: true, by: typeof res.by === "number" ? res.by : 0 } : { held: false };
}

/**
 * A checkout's uncommitted work as one patch — routed through Rust `toolroll-engine worktree save-patch`.
 */
export async function saveWorkPatch(
  _runner: Runner,
  path: string,
  file: string,
  header: string,
): Promise<{ ok: true; file: string } | { ok: false; message: string }> {
  const machine = thisMachine();
  try {
    const { result } = await execEngineWorktreeAsync<{ ok: true; file: string } | { ok: false; message: string }>(
      "save-patch",
      { root: dirname(dirname(path)), path, file, header },
      { dbPath: null, machineId: machine.id, hosts: machine.hosts },
    );
    return result;
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

type StatelessMutation =
  | { op: "saveWorktree"; row: WorktreeRow }
  | { op: "forgetWorktree"; path: string }
  | { op: "forgetWorktreeSetup"; path: string }
  | { op: "recordBranchBaseMove"; taskRef: number; branch: string; from: string; to: string; now: string };

function buildStatelessSnapshot(store: Store, runner?: string, paths: readonly string[] = []): Record<string, unknown> {
  const runners: string[] = [];
  if (runner !== undefined && store.getRunner(runner) !== null) runners.push(runner);
  const worktrees = store.listWorktrees();
  const runsMap = new Map<number, { id: number; role: string; outcome: string | null; reason: string | null; parentRun: number | null }>();
  const latestRunByPath: Record<string, number> = {};
  const latestRecoverableRunByPath: Record<string, number> = {};
  const collectRun = (id: number | null, depth = 0): void => {
    if (id === null || depth > 4 || runsMap.has(id)) return;
    const runRow: Run | null = store.getRun(id);
    if (runRow === null) return;
    runsMap.set(runRow.id, {
      id: runRow.id,
      role: runRow.role,
      outcome: runRow.outcome,
      reason: runRow.reason,
      parentRun: runRow.parentRun,
    });
    if (runRow.parentRun !== null) collectRun(runRow.parentRun, depth + 1);
  };
  for (const p of paths) {
    const last = store.latestRunInWorktree(p);
    if (last !== null) {
      latestRunByPath[p] = last;
      collectRun(last);
    }
    const rec = store.latestRecoverableRunInWorktree(p);
    if (rec !== null) {
      latestRecoverableRunByPath[p] = rec;
      collectRun(rec);
    }
  }
  const landingHolds: number[] = [];
  try {
    const rows = store.handle.prepare("SELECT key, value FROM housekeeping_cursor WHERE key LIKE 'landing_hold:%'").all() as { key?: unknown; value?: unknown }[];
    const nowMs = Date.now();
    for (const row of rows) {
      const k = String(row.key ?? "");
      const ref = Number(k.slice("landing_hold:".length));
      if (!Number.isInteger(ref)) continue;
      try {
        const parsed = JSON.parse(String(row.value ?? "{}")) as { expiresMs?: unknown };
        if (typeof parsed.expiresMs === "number" && parsed.expiresMs > nowMs) landingHolds.push(ref);
      } catch { /* ignore */ }
    }
  } catch { /* table absent on legacy memory fixture */ }
  return {
    runners,
    worktrees,
    runs: [...runsMap.values()],
    latestRunByPath,
    latestRecoverableRunByPath,
    landingHolds,
  };
}

function applyStatelessMutations(store: Store, mutations: readonly Record<string, unknown>[] | undefined): void {
  if (mutations === undefined || mutations.length === 0) return;
  store.transact(() => {
    for (const raw of mutations) {
      const m = raw as StatelessMutation;
      if (m.op === "saveWorktree") store.saveWorktree(m.row);
      else if (m.op === "forgetWorktree") store.forgetWorktree(m.path);
      else if (m.op === "forgetWorktreeSetup") store.forgetWorktreeSetup(m.path);
      else if (m.op === "recordBranchBaseMove") store.recordBranchBaseMove(m.taskRef, m.branch, m.from, m.to, new Date(m.now));
    }
  });
}

export class WorktreePool {
  get root(): string { return this.options.root; }

  constructor(
    private readonly store: Store,
    private readonly options: PoolOptions,
  ) {}

  inUse(path: string): { held: true; by: number } | { held: false } {
    return worktreeProcessOccupancy(path);
  }

  markProviderOccupancy(path: string, runner: string, providerPid: number, leaseEpoch?: string | null): boolean {
    if (!Number.isInteger(providerPid) || providerPid <= 0) return false;
    const leased = this.store.getWorktree(path);
    if (leased === null || leased.releasedAt !== null || leased.runner !== runner) return false;
    if (leaseEpoch !== undefined && leased.leaseEpoch !== leaseEpoch) return false;
    try { recordWorktreeProcess(this.store, path, runner, providerPid, leaseEpoch); return true; }
    catch { return false; }
  }

  recordProviderOccupancy(path: string, runner: string, providerPid: number, leaseEpoch?: string | null): void {
    if (!this.markProviderOccupancy(path, runner, providerPid, leaseEpoch)) {
      throw new Error(`${path}: the provider's worktree custody could not be recorded`);
    }
  }

  private async callEngine<T>(
    op: string,
    body: Record<string, unknown>,
    snapshotHint?: { runner?: string; paths?: readonly string[] },
  ): Promise<T> {
    const dbPath = this.store.databaseFile();
    const machine = thisMachine();
    const payload: Record<string, unknown> = { root: this.options.root, ...body };
    if (dbPath === null) {
      payload["snapshot"] = buildStatelessSnapshot(this.store, snapshotHint?.runner, snapshotHint?.paths);
    }
    const { result, mutations } = await execEngineWorktreeAsync<T>(op, payload, {
      dbPath,
      machineId: machine.id,
      hosts: machine.hosts,
    });
    if (dbPath === null) applyStatelessMutations(this.store, mutations);
    return result;
  }

  async lease(request: LeaseRequest): Promise<LeaseResult> {
    const target = worktreePath(this.options.root, request.repo, request.branch);
    const wire = {
      repo: request.repo,
      branch: request.branch,
      runner: request.runner,
      ...(request.taskRef === undefined ? {} : { taskRef: request.taskRef }),
      now: request.now.toISOString(),
      ...(request.base === undefined ? {} : { base: request.base }),
      ...(request.reclaim === undefined ? {} : { reclaim: request.reclaim }),
      reuseBranch: request.reuseBranch === true,
      ...(request.freshBase === undefined ? {} : { freshBase: request.freshBase }),
      recover: request.recover === true,
      holderPid: process.pid,
    };
    try {
      return await this.callEngine<LeaseResult>("lease", { request: wire }, { runner: request.runner, paths: [target] });
    } catch (error) {
      return { ok: false, reason: "git", message: error instanceof Error ? error.message : String(error) };
    }
  }

  async release(path: string, now: Date): Promise<LeaseResult> {
    try {
      return await this.callEngine<LeaseResult>("release", { path, now: now.toISOString() }, { paths: [path] });
    } catch (error) {
      return { ok: false, reason: "git", message: error instanceof Error ? error.message : String(error) };
    }
  }

  async discard(path: string, now: Date): Promise<{ ok: true } | { ok: false; message: string }> {
    try {
      return await this.callEngine<{ ok: true } | { ok: false; message: string }>("discard", { path, now: now.toISOString() }, { paths: [path] });
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }

  async discardChanges(path: string): Promise<{ ok: true; row: WorktreeRow } | { ok: false; message: string }> {
    try {
      return await this.callEngine<{ ok: true; row: WorktreeRow } | { ok: false; message: string }>(
        "discard-changes",
        { path },
        { paths: [path] },
      );
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }

  async orphans(repo: string): Promise<{ ok: true; untracked: string[]; missing: string[] } | { ok: false; message: string }> {
    try {
      return await this.callEngine<{ ok: true; untracked: string[]; missing: string[] } | { ok: false; message: string }>(
        "orphans",
        { repo },
      );
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }

  async adopt(repo: string, now: Date): Promise<{ ok: true; adopted: string[]; forgotten: string[] } | { ok: false; message: string }> {
    try {
      return await this.callEngine<{ ok: true; adopted: string[]; forgotten: string[] } | { ok: false; message: string }>(
        "adopt",
        { repo, now: now.toISOString() },
      );
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }

  async inspect(path: string, git?: Git): Promise<"clean" | KeptWhy> {
    if (git !== undefined) {
      if (quietAfterIncident(path)) return "unreadable";
      const status = await git(path, [...READ_ONLY, "status", "--porcelain", "--untracked-files=all", "--ignore-submodules=all"]);
      if (status.code !== 0) return "unreadable";
      const dirty = status.stdout.split("\n").filter(l => l.trim() !== "")
        .some(l => !l.trimEnd().endsWith(MARKER) && !(l.startsWith("?? ") && looksLikeProtocolFile(l.slice(3).trim())));
      if (dirty) return "has changes";
      const own = await git(path, [...READ_ONLY, "rev-list", "-1", "HEAD", "--not", "--branches", "--tags", "--remotes"]);
      if (own.code !== 0) return "unreadable";
      return own.stdout.trim() === "" ? "clean" : "has commits";
    }
    try {
      const res = await this.callEngine<{ result: "clean" | KeptWhy }>("inspect", { path });
      return res.result;
    } catch {
      return "unreadable";
    }
  }

  async proveRecreatable(row: WorktreeRow, heads: readonly string[]): Promise<"clean" | KeptWhy> {
    try {
      const res = await this.callEngine<{ result: "clean" | KeptWhy }>("prove-recreatable", { row, heads: [...heads] });
      return res.result;
    } catch {
      return "unreadable";
    }
  }

  async prune(
    rows: readonly WorktreeRow[],
    wanted: (row: WorktreeRow, fresh: boolean) => boolean | Promise<boolean>,
    max = Infinity,
    git?: Git,
    proof?: (row: WorktreeRow) => Promise<"clean" | KeptWhy>,
  ): Promise<{ removed: WorktreeRow[]; kept: { path: string; why: KeptWhy }[] }> {
    const removed: WorktreeRow[] = [];
    const kept: { path: string; why: KeptWhy }[] = [];
    const idle = (row: WorktreeRow | null, releasedAt: string) =>
      row !== null && row.runner === null && row.releasedAt === releasedAt && !this.inUse(row.path).held;
    const slice = loopSlicer();
    for (const row of rows) {
      if (removed.length >= max) break;
      await slice();
      if (row.releasedAt === null || row.runner !== null) continue;
      const selected = wanted(row, false);
      if (!(typeof selected === "boolean" ? selected : await selected)) continue;
      if (!existsSync(row.path) || !idle(row, row.releasedAt)) continue;
      const found = await this.inspect(row.path, git);
      if (found !== "clean") { kept.push({ path: row.path, why: found }); continue; }
      let reserved: { ok: true; token: string } | { ok: false };
      try {
        reserved = await this.callEngine<{ ok: true; token: string } | { ok: false }>("reserve", { path: row.path });
      } catch {
        continue;
      }
      if (!reserved.ok) continue;
      try {
        const now = this.store.getWorktree(row.path);
        if (!idle(now, row.releasedAt)) continue;
        const allowed = wanted(now as WorktreeRow, true);
        if (!(typeof allowed === "boolean" ? allowed : await allowed)) continue;
        const proven = proof === undefined ? "clean" : await proof(now as WorktreeRow);
        if (proven !== "clean") { kept.push({ path: row.path, why: proven }); continue; }
        const gone = await this.callEngine<{ status: "removed" | "kept" | "skipped"; why?: KeptWhy }>(
          "remove-clean",
          { row: now, reservationToken: reserved.token },
          { paths: [row.path] },
        );
        if (gone.status === "removed") removed.push(row);
        else if (gone.status === "kept" && gone.why !== undefined) kept.push({ path: row.path, why: gone.why });
      } finally {
        await this.callEngine("unreserve", { path: row.path, token: reserved.token }).catch(() => undefined);
      }
    }
    return { removed, kept };
  }

  async slim(
    row: WorktreeRow,
    wanted: (row: WorktreeRow) => boolean,
    deps = true,
  ): Promise<{ ok: true; dropped: string[]; bytes: number } | { ok: false; message: string }> {
    const now = this.store.getWorktree(row.path);
    if (now === null || now.runner !== null || now.releasedAt === null || now.releasedAt !== row.releasedAt || !wanted(now)) {
      return { ok: false, message: `${row.path} is in use` };
    }
    try {
      const res = await this.callEngine<{ ok: true; dropped: string[]; bytes: number } | { ok: false; message: string }>(
        "slim",
        { row: now, deps },
        { paths: [row.path] },
      );
      if (res.ok && res.dropped.length > 0) {
        storageSizes.forget(res.dropped.map(one => join(row.path, one)));
      }
      return res;
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }
}

function quietAfterIncident(path: string): boolean {
  let real: string;
  try { real = realpathSync(path); } catch { return false; }
  try { return recentGitIncident(gitIncidentRecord(), real, new Date(Date.now() - INCIDENT_QUIET_MS)); } catch { return false; }
}
