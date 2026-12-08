/**
 * Landed work (reconcile, and `toolroll storage clean --landed`): git proofs, remote-main
 * fetches, teardown execution, persisted resume cursor, and 3-layer serialized branch
 * deletion (`Scheduler` + OS `CheckoutLock` + durable `housekeeping_cursor('landing_hold:<ref>')`)
 * execute natively in `toolroll-engine` (`landed_cleanup.rs`).
 *
 * This module keeps the TS assignment/completion policy bridge (`completionProblem`,
 * `recordLandedIntent`) and thin async/sync bridges to Rust.
 */
import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { assignmentOf, owedAcceptance, type AssignmentSnapshot } from "./assignment.js";
import { noteAssignmentStatus } from "./assignment-status.js";
import { taskStatuses, whyWords, type KeepWhy } from "./checkout-cleanup.js";
import { databaseFileOf, execEngineHousekeepingAsync, execEngineHousekeepingSync } from "./engine-launch.js";
import { commitObserved, OBSERVE_ROUNDS } from "./sweep-gate.js";
import { WORKSPACE_REVISION_KEY } from "./workspace-revision.js";
import type { RemoteMainRead, RemoteMains } from "./remote-main.js";
import { COMPLETION_ACTION, LANDED_ACTOR, familyChangedFiles, pullRequestMerge } from "./result-completion.js";
import type { Store } from "./store.js";
import { teardownGit, type Git } from "./teardown-git.js";
import { SCOUT_PREFIX, branchCreatedMessage, type Runner, type WorktreePool } from "./worktree.js";

const DAY_MS = 86_400_000;
/** `storage clean --landed` takes only what has waited at least this long. */
export const BACKLOG_DAYS = 7;
/** The local branches the one-time pass looks at: Toolroll's build and plan branches, under either name. */
const BACKLOG_PREFIXES: readonly string[] = ["toolroll/", "toolroll-plan/", "standing-orders/"];
/** The ledger action that closes a teardown. */
export const LANDED_CLEANED_ACTION = "landed work cleaned up";
/** Reconcile looks at most this many results and finishes at most this many items a pass; the pass by hand has no cap. */
const AUTO_LOOKS = 20;
export const AUTO_ITEMS = 40;
/** Reconcile starts no new teardown item after this long in one pass (persisted resume cursor in Rust). */
const LANDED_PASS_MS = 60_000;
const SHA = /^[0-9a-f]{40}$/;

export type { Git };
/** Landed cleanup's git helper (hardened teardown git). */
export function gitOf(runner?: Runner): Git {
  return teardownGit(runner);
}

type LandedHow = "merged" | "in-main" | "content-in-main";
/** `trusted`: it may complete a task automatically (a recorded merge, or the recorded remote's main). */
export type LandedProof = { landed: true; how: LandedHow; reason: string; trusted: boolean } | { landed: false; why: string };
/** What Toolroll last saw of the result's pull request. */
export type PullRequestFact = { merged: boolean; headSha: string | null; number: number | null };

const notProven = (why: string): LandedProof => ({ landed: false, why });

const mergedProof = (head: string, pullRequest: PullRequestFact | null): LandedProof | null =>
  pullRequest !== null && pullRequest.merged && pullRequest.headSha === head
    ? { landed: true, how: "merged", reason: pullRequest.number === null ? "its pull request merged" : `pull request #${pullRequest.number} merged`, trusted: true }
    : null;

/** Local-main landing proof via Rust `toolroll-engine landed proof`. */
export async function landedProof(_git: Git, repo: string, head: string | null, pullRequest: PullRequestFact | null = null): Promise<LandedProof> {
  return execEngineHousekeepingAsync<LandedProof>(
    "landed",
    "proof",
    { repo, head, pullRequest },
    { dbPath: null },
  );
}

async function withinViaGit(git: Git, repo: string, older: string, newer: string): Promise<boolean | null> {
  if (older === newer) return true;
  const asked = await git(repo, ["merge-base", "--is-ancestor", older, newer]);
  return asked.code === 0 ? true : asked.code === 1 ? false : null;
}

async function treeViaGit(git: Git, repo: string, commit: string): Promise<Map<string, string> | null> {
  const listed = await git(repo, ["ls-tree", "-r", "-z", "--full-tree", commit]);
  if (listed.code !== 0) return null;
  const entries = new Map<string, string>();
  for (const line of listed.stdout.split("\0")) {
    if (line === "") continue;
    const tab = line.indexOf("\t");
    const [mode, , oid] = line.slice(0, tab).split(" ");
    if (tab < 0 || mode === undefined || oid === undefined) return null;
    entries.set(line.slice(tab + 1), `${mode} ${oid}`);
  }
  return entries;
}

/** Remote-main landing proof against a supplied `RemoteMainRead` thunk. */
export async function remoteLandedProof(remote: () => Promise<RemoteMainRead>, repo: string, head: string | null, pullRequest: PullRequestFact | null = null): Promise<LandedProof> {
  if (head === null || !SHA.test(head)) return notProven("it has no saved commit");
  const merged = mergedProof(head, pullRequest);
  if (merged !== null) return merged;
  const read = await remote();
  if (!read.ok) return notProven(read.why);
  if (!await read.remote.bring(repo, head)) return notProven("its commit couldn't be compared with the remote main");
  const rgit: Git = (_cwd, args) => read.remote.git(args);
  const reachable = await withinViaGit(rgit, "", head, read.remote.main);
  if (reachable === null) return notProven("git couldn't compare it with main");
  if (reachable) return { landed: true, how: "in-main", reason: "its commits are in main", trusted: true };
  const forked = await rgit("", ["merge-base", head, read.remote.main]);
  const base = forked.stdout.trim();
  if (forked.code !== 0 || !SHA.test(base)) return notProven(forked.code === 1 ? "it shares no history with main" : "git couldn't compare it with main");
  const changed = await rgit("", ["diff-tree", "-r", "-z", "--name-only", "--no-renames", "--no-commit-id", base, head]);
  if (changed.code !== 0) return notProven("git couldn't list its changes");
  const paths = [...new Set(changed.stdout.split("\0").filter(path => path !== ""))];
  if (paths.length === 0) return notProven("it changed nothing main lacks");
  const [ours, theirs] = await Promise.all([treeViaGit(rgit, "", head), treeViaGit(rgit, "", read.remote.main)]);
  if (ours === null || theirs === null) return notProven("git couldn't read its files");
  if (paths.some(path => ours.get(path) !== theirs.get(path))) return notProven("its changes aren't all in main");
  return { landed: true, how: "content-in-main", reason: "its changes are already in main", trusted: true };
}

// ---- finding landed results ------------------------------------------------

type LandedTarget = { kind: "checkout" | "branch"; target: string; expect: string };
export type LandedKeep = { repo: string; what: string; why: string };
export type LandedCandidate = {
  repo: string; taskId: string; rootId: string; runId: number; receipt: string; head: string; finishedAt: string;
  /** False when it is already complete: only its teardown is left. */
  completes: boolean;
  how: LandedHow; reason: string;
  /** Proven by a recorded merge or the recorded remote's main: only then may it complete. */
  trusted: boolean;
  targets: LandedTarget[];
  keeps: LandedKeep[];
};

/** Proven landed result returned by Rust `scan_landed_results_conn` before TS completion guards. */
export type RustProvenResult = {
  repo: string;
  taskId: string;
  runId: number;
  head: string;
  finishedAt: string;
  completed: boolean;
  how: LandedHow;
  reason: string;
  trusted: boolean;
  targets: LandedTarget[];
  keeps: LandedKeep[];
};

function pullRequestOf(store: Store, runId: number): PullRequestFact | null {
  const pr = pullRequestMerge(store, runId);
  return pr === null ? null : { merged: pr.mergedAt !== null, headSha: pr.headSha, number: pr.number };
}

function resultProblem(store: Store, runId: number, head: string | null): string | null {
  const run = store.getRun(runId);
  if (run === null || run.role !== "builder" || run.finishedAt === null || head === null || run.headRevision !== head) return "its result couldn't be read";
  return run.outcome === "no-change" || run.baseRevision === head ? "its result has no new work" : null;
}

/** Use the current manual completion guards. Only a recorded merge of this exact result can settle them. */
export function completionProblem(store: Store, assignment: AssignmentSnapshot, root: string): string | null {
  if (assignment.state !== "ready-to-check" && assignment.state !== "complete") return "it needs a decision first";
  if (assignment.state === "complete") return null;
  const receipt = assignment.receipt!;
  const pr = pullRequestOf(store, receipt.runId);
  if (pr?.merged === true && pr.headSha === receipt.head) return null;
  const blockers = assignment.readiness?.blockers ?? [];
  if (blockers.length > 0) return blockers.map(one => one.message).join(" ");
  if (owedAcceptance(receipt, blockers) !== null) return "a person still needs to accept its result";
  return store.protectedResultProblem(receipt.taskId, familyChangedFiles(store, receipt.taskId, receipt.runId, root), null);
}

const UNTRUSTED = "its work isn't in the project's recorded remote main";

function requireDbPath(store: Store, op: string): string {
  const dbPath = databaseFileOf(store.handle);
  if (dbPath === null) throw new Error(`landed ${op} requires a file-backed database`);
  return dbPath;
}

/** Filter Rust's proven-landed results through TS assignment & completion guards. */
export function evaluateProvenLanded(
  store: Store,
  proven: readonly RustProvenResult[],
  now: Date,
  root: string,
): { found: LandedCandidate[]; kept: LandedKeep[] } {
  const found: LandedCandidate[] = [];
  const kept: LandedKeep[] = [];
  for (const row of proven) {
    const assignment = assignmentOf(store, row.taskId, now, { principal: "operator", repos: null, includeUnplaced: true }, root);
    const receipt = assignment?.receipt ?? null;
    if (assignment === null || receipt === null || receipt.runId !== row.runId || receipt.head !== row.head) {
      kept.push({ repo: row.repo, what: row.taskId, why: "its result couldn't be read" });
      continue;
    }
    const completionHold = completionProblem(store, assignment, root);
    if (completionHold !== null) { kept.push({ repo: row.repo, what: row.taskId, why: completionHold }); continue; }
    if (assignment.state === "ready-to-check" && !row.trusted) { kept.push({ repo: row.repo, what: row.taskId, why: UNTRUSTED }); continue; }
    found.push({
      repo: row.repo, taskId: row.taskId, rootId: assignment.rootId, runId: row.runId, receipt: receipt.digest,
      head: row.head, finishedAt: row.finishedAt, completes: assignment.state === "ready-to-check",
      how: row.how, reason: row.reason, trusted: row.trusted, targets: row.targets, keeps: row.keeps,
    });
  }
  return { found, kept };
}

/**
 * Results in a project whose work landed, scanned off-loop by Rust `toolroll-engine landed scan`,
 * then checked against TS completion guards (`completionProblem`).
 */
export async function landedResults(
  store: Store,
  _git: Git,
  _remotes: RemoteMains,
  repo: string,
  root: string,
  now: Date,
  options: { limit?: number; before?: string; memo?: boolean } = {},
): Promise<{ found: LandedCandidate[]; kept: LandedKeep[] }> {
  const dbPath = requireDbPath(store, "scan");
  const scanned = await execEngineHousekeepingAsync<{ proven: RustProvenResult[]; kept: LandedKeep[] }>(
    "landed",
    "scan",
    {
      evidenceRoot: root,
      repo,
      ...(options.before === undefined ? {} : { before: options.before }),
      ...(options.limit === undefined ? {} : { limit: options.limit }),
    },
    { dbPath },
  );
  const checked = evaluateProvenLanded(store, scanned.proven, now, root);
  return { found: checked.found, kept: [...scanned.kept, ...checked.kept] };
}

// ---- the intent ------------------------------------------------------------

/**
 * Mark a landed result complete (unless it already is) and record its teardown, in one transaction, bound to the
 * exact result read: refused when the result changed since.
 */
export function recordLandedIntent(store: Store, candidate: LandedCandidate, now: Date, root: string, actor: string = LANDED_ACTOR): { ok: true; id: number; completed: boolean } | { ok: false; why: string } {
  const existing = (): number | null => { const row = store.handle.prepare("SELECT id FROM landed_cleanup WHERE run_id = ?").get(candidate.runId); return row === undefined ? null : Number(row["id"]); };
  for (let round = 0; round < OBSERVE_ROUNDS; round++) {
    const taken = existing();
    if (taken !== null) return { ok: true, id: taken, completed: false };
    const revision = store.serviceCursor(WORKSPACE_REVISION_KEY);
    const assignment = assignmentOf(store, candidate.taskId, now, { principal: "operator", repos: null, includeUnplaced: true }, root);
    if (assignment === null || assignment.receipt?.digest !== candidate.receipt || assignment.receipt.runId !== candidate.runId || assignment.receipt.head !== candidate.head || assignment.repo !== candidate.repo || assignment.activeTaskId !== candidate.taskId) {
      return { ok: false, why: "its result changed since it was read" };
    }
    const problem = resultProblem(store, candidate.runId, candidate.head) ?? completionProblem(store, assignment, root);
    if (problem !== null) return { ok: false, why: problem };
    const completes = assignment.state === "ready-to-check";
    if (completes && !candidate.trusted) return { ok: false, why: UNTRUSTED };
    const recorded = store.transact((): { ok: true; id: number; completed: boolean } | null => {
      const already = existing();
      if (already !== null) return { ok: true, id: already, completed: false };
      if (store.serviceCursor(WORKSPACE_REVISION_KEY) !== revision) return null;
      if (completes) {
        store.recordAction({ at: now.toISOString(), actor: LANDED_ACTOR, repo: candidate.repo, taskId: assignment.rootId, runId: candidate.runId,
          action: COMPLETION_ACTION, outcome: candidate.receipt, source: "work", detail: candidate.reason });
        const ref = store.lookupRef(assignment.rootId);
        if (ref !== null) store.noteTaskAct(ref.id, "completed", now, undefined, { account: LANDED_ACTOR, lead: false });
        store.bumpWake();
      }
      const id = Number(store.handle.prepare(`INSERT INTO landed_cleanup (repo, task_id, run_id, receipt, head, how, reason, completed, actor, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(candidate.repo, assignment.rootId, candidate.runId, candidate.receipt, candidate.head,
        candidate.how, candidate.reason, completes ? 1 : 0, actor, now.toISOString()).lastInsertRowid);
      addItems(store, id, candidate.repo, candidate.targets, now.toISOString());
      return { ok: true, id, completed: completes };
    });
    if (recorded === null) continue;
    if (recorded.completed) commitObserved(store, () => assignmentOf(store, assignment.rootId, now, { principal: "operator", repos: null, includeUnplaced: true }, root),
      completed => { noteAssignmentStatus(store, completed, now); });
    return recorded;
  }
  return { ok: false, why: "its result changed since it was read" };
}

function addItems(store: Store, cleanup: number, repo: string, targets: readonly LandedTarget[], at: string): void {
  const pending = store.handle.prepare("SELECT id, cleanup FROM landed_cleanup_item WHERE kind = ? AND repo = ? AND target = ? AND state = 'pending'");
  const handOver = store.handle.prepare("UPDATE landed_cleanup_item SET state = 'kept', why = ?, done_at = ? WHERE id = ?");
  const insert = store.handle.prepare("INSERT INTO landed_cleanup_item (cleanup, kind, repo, target, expect) VALUES (?, ?, ?, ?, ?)");
  const earlier = new Set<number>();
  for (const one of [...targets].sort((a, b) => (a.kind === "checkout" ? 0 : 1) - (b.kind === "checkout" ? 0 : 1))) {
    const held = pending.get(one.kind, repo, one.target);
    if (held !== undefined && Number(held["cleanup"]) === cleanup) continue;
    if (held !== undefined) {
      handOver.run("a later clean-up took it over", at, Number(held["id"]));
      earlier.add(Number(held["cleanup"]));
    }
    insert.run(cleanup, one.kind, repo, one.target, one.expect);
  }
  for (const one of [...earlier, cleanup]) settle(store, one, at);
}

function settle(store: Store, cleanup: number, at: string): void {
  const left = store.handle.prepare("SELECT state, COUNT(*) AS n FROM landed_cleanup_item WHERE cleanup = ? GROUP BY state").all(cleanup);
  const count = (state: string) => Number(left.find(row => row["state"] === state)?.["n"] ?? 0);
  if (count("pending") > 0) return;
  const row = store.handle.prepare("SELECT repo, task_id, actor, reason FROM landed_cleanup WHERE id = ? AND finished_at IS NULL").get(cleanup);
  if (row === undefined) return;
  store.handle.prepare("UPDATE landed_cleanup SET finished_at = ? WHERE id = ?").run(at, cleanup);
  store.recordAction({ at, actor: String(row["actor"]), repo: String(row["repo"]), taskId: row["task_id"] === null ? null : String(row["task_id"]), runId: null,
    action: LANDED_CLEANED_ACTION, outcome: count("kept") > 0 ? "partial" : "removed", source: String(row["actor"]) === LANDED_ACTOR ? "work" : "request",
    detail: `${String(row["reason"])}: ${count("done")} removed${count("kept") > 0 ? `, ${count("kept")} kept` : ""}` });
}

/** A landed branch no task names: its teardown, on its own. */
export type LandedBranch = { repo: string; branch: string; oid: string; how: LandedHow; reason: string; checkout: string | null };

/** Record a branch-only teardown intent via Rust `toolroll-engine landed record-branch`. */
export function recordBranchIntent(store: Store, branch: LandedBranch, now: Date, actor: string): number {
  const dbPath = requireDbPath(store, "record-branch");
  return execEngineHousekeepingSync<{ id: number }>(
    "landed",
    "record-branch",
    { branch, now: now.toISOString(), actor },
    { dbPath },
  ).id;
}

const TASK_PREFIXES: readonly string[] = ["toolroll/", "standing-orders/", "toolroll-plan/", "standing-orders-plan/"];

function branchUser(store: Store, statuses: ReturnType<typeof taskStatuses>, name: string): { taskId: string; keep: KeepWhy | null } | undefined {
  let found = statuses.byBranch.get(name);
  for (const prefix of TASK_PREFIXES) {
    if (!name.startsWith(prefix)) continue;
    const ref = store.lookupRef(name.slice(prefix.length));
    const status = ref === null ? undefined : statuses.byRef.get(ref.id);
    if (status !== undefined && (found === undefined || (found.keep === null && status.keep !== null))) found = status;
  }
  return found;
}

// ---- the teardown ----------------------------------------------------------

export type LandedStep = { kind: "checkout" | "branch"; repo: string; target: string; taskId: string | null; outcome: "removed" | "already gone" | "waits" | "kept"; why: string | null };
export type BranchDeletionResult = { outcome: "removed" | "already gone" | "kept" | "waits"; why: string | null };

export type LandedBranchDeletion = {
  id: number; cleanup: number; kind: "checkout" | "branch"; repo: string; target: string; expect: string;
  taskId: string | null; runId: number | null; head: string; reason: string; actor: string;
  why: string | null; completed: boolean;
};

/** Finish pending landed-work teardowns off-loop via Rust `toolroll-engine landed finish`. */
export async function finishLanded(
  store: Store,
  pool: WorktreePool,
  _git: Git,
  remotes: RemoteMains,
  now: () => Date,
  options: { repo?: string; limit?: number; only?: ReadonlySet<number>; budgetMs?: number; evidenceRoot?: string } = {},
): Promise<LandedStep[]> {
  const dbPath = requireDbPath(store, "finish");
  const evidenceRoot = options.evidenceRoot ?? remotes.evidenceRoot ?? join(dirname(dbPath), "evidence");
  return execEngineHousekeepingAsync<LandedStep[]>(
    "landed",
    "finish",
    {
      evidenceRoot,
      poolRoot: pool.root,
      now: now().toISOString(),
      ...(options.repo === undefined ? {} : { repo: options.repo }),
      ...(options.limit === undefined ? {} : { limit: options.limit }),
      ...(options.only === undefined ? {} : { only: [...options.only] }),
      ...(options.budgetMs === undefined ? {} : { budgetMs: options.budgetMs }),
    },
    { dbPath },
  );
}

/** The tasks that could take this branch: every task whose runs used it, and the one its name belongs to. */
export function branchTasks(store: Store, item: Pick<LandedBranchDeletion, "target">): number[] {
  const refs = new Set(store.handle.prepare("SELECT DISTINCT task_ref FROM run WHERE branch = ?").all(item.target).map(row => Number(row["task_ref"])));
  for (const prefix of TASK_PREFIXES) {
    if (!item.target.startsWith(prefix)) continue;
    const found = store.lookupRef(item.target.slice(prefix.length));
    if (found !== null) refs.add(found.id);
  }
  return [...refs];
}

// ---- reconcile -------------------------------------------------------------

/** Reconcile's landed-work pass: finish pending teardowns, scan landed results via Rust, apply TS completion guards, finish new teardowns. */
export async function reconcileLanded(store: Store, pool: WorktreePool, git: Git, remotes: RemoteMains, repo: string, root: string, now: () => Date): Promise<{ completed: string[]; steps: LandedStep[] }> {
  if (!hasLandedBacklog(store, repo)) return { completed: [], steps: [] };
  const steps = await finishLanded(store, pool, git, remotes, now, { repo, limit: AUTO_ITEMS, budgetMs: LANDED_PASS_MS, evidenceRoot: root });
  const { found } = await landedResults(store, git, remotes, repo, root, now(), { limit: AUTO_LOOKS, memo: true });
  const completed: string[] = [];
  const fresh = new Set<number>();
  for (const one of found) {
    const recorded = recordLandedIntent(store, one, now(), root);
    if (!recorded.ok) continue;
    fresh.add(recorded.id);
    if (recorded.completed) completed.push(one.taskId);
  }
  if (fresh.size > 0) steps.push(...await finishLanded(store, pool, git, remotes, now, { repo, limit: AUTO_ITEMS, only: fresh, evidenceRoot: root }));
  return { completed, steps };
}

// ---- Settings → Storage ----------------------------------------------------

export type LandedSummary = {
  completed: number; checkouts: number; branches: number;
  waiting: { target: string; why: string | null }[];
};

/** What landed-work teardowns did so far, and what they still wait on, via Rust `toolroll-engine landed summary`. */
export function landedSummary(store: Store): LandedSummary {
  const dbPath = requireDbPath(store, "summary");
  return execEngineHousekeepingSync<LandedSummary>("landed", "summary", {}, { dbPath });
}

// ---- the one-time pass -----------------------------------------------------

export type LandedPlan = {
  at: string; cutoff: string;
  results: LandedCandidate[];
  branches: LandedBranch[];
  kept: LandedKeep[];
  pending: number;
};

const real = (path: string): string => { try { return realpathSync(path); } catch { return path; } };

async function localBranches(git: Git, repo: string): Promise<Map<string, { oid: string }> | null> {
  const listed = await git(repo, ["for-each-ref", "--format=%(refname)%00%(objectname)", "refs/heads/"]);
  if (listed.code !== 0) return null;
  const out = new Map<string, { oid: string }>();
  for (const line of listed.stdout.split("\n")) {
    const [ref, oid] = line.split("\0");
    if (ref === undefined || oid === undefined || !ref.startsWith("refs/heads/") || !SHA.test(oid)) continue;
    out.set(ref.slice("refs/heads/".length), { oid });
  }
  return out;
}

async function checkedOut(git: Git, repo: string): Promise<Map<string, string> | null> {
  const listed = await git(repo, ["worktree", "list", "--porcelain"]);
  if (listed.code !== 0) return null;
  const out = new Map<string, string>();
  let path = "";
  for (const line of listed.stdout.split("\n")) {
    if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
    else if (line.startsWith("branch refs/heads/")) out.set(line.slice("branch refs/heads/".length), path);
  }
  return out;
}

async function branchBirth(git: Git, repo: string, name: string): Promise<{ at: number } | { why: string }> {
  if (name.startsWith(SCOUT_PREFIX)) return { why: "it is a scout's branch" };
  const log = await git(repo, ["reflog", "show", "--date=unix", "--format=%gd%x00%gs", `refs/heads/${name}`, "--"]);
  const [selector = "", message] = (log.stdout.trimEnd().split("\n").at(-1) ?? "").split("\0");
  const at = /@\{(\d+)\}$/.exec(selector);
  return log.code === 0 && at !== null && message === branchCreatedMessage(name) ? { at: Number(at[1]) * 1000 } : { why: "Toolroll has no record of creating it" };
}

/** What `storage clean --landed` would do now, across every project. */
export async function landedBacklog(store: Store, git: Git, remotes: RemoteMains, root: string, now: Date, options: { repos?: readonly string[] } = {}): Promise<LandedPlan> {
  const cutoff = new Date(now.getTime() - BACKLOG_DAYS * DAY_MS).toISOString();
  const plan: LandedPlan = { at: now.toISOString(), cutoff, results: [], branches: [], kept: [], pending: 0 };
  plan.pending = Number(store.handle.prepare("SELECT COUNT(*) AS n FROM landed_cleanup_item WHERE state = 'pending'").get()?.["n"] ?? 0);
  const statuses = taskStatuses(store, now);
  const pendingTargets = new Set(store.handle.prepare("SELECT repo, target FROM landed_cleanup_item WHERE state = 'pending'").all().map(row => `${String(row["repo"])}\u0000${String(row["target"])}`));
  for (const repo of (options.repos ?? store.knownRepos()).filter(one => existsSync(one))) {
    const results = await landedResults(store, git, remotes, repo, root, now, { before: cutoff });
    plan.results.push(...results.found);
    plan.kept.push(...results.kept, ...results.found.flatMap(one => one.keeps));
    const taken = new Set(results.found.flatMap(one => [...one.targets.map(target => target.target), ...one.keeps.map(keep => keep.what)]));
    const staying = new Set(results.kept.map(one => one.what));
    const [branches, out] = await Promise.all([localBranches(git, repo), checkedOut(git, repo)]);
    if (branches === null || out === null) { plan.kept.push({ repo, what: repo, why: "git couldn't read the project" }); continue; }
    const worktrees = store.listWorktrees().filter(row => row.repo === repo);
    for (const [name, tip] of branches) {
      if (!BACKLOG_PREFIXES.some(prefix => name.startsWith(prefix)) || taken.has(name) || pendingTargets.has(`${repo}\u0000${name}`)) continue;
      const status = branchUser(store, statuses, name);
      if (status !== undefined && staying.has(status.taskId)) continue;
      if (status !== undefined && status.keep !== null) { plan.kept.push({ repo, what: name, why: `${status.taskId} uses it (${whyWords({ why: status.keep })})` }); continue; }
      const birth = await branchBirth(git, repo, name);
      if ("why" in birth) { plan.kept.push({ repo, what: name, why: birth.why }); continue; }
      if (birth.at > Date.parse(cutoff)) { plan.kept.push({ repo, what: name, why: `it was created less than ${BACKLOG_DAYS} days ago` }); continue; }
      const checkout = worktrees.find(row => row.branch === name) ?? null;
      const elsewhere = out.get(name);
      if (elsewhere !== undefined && (checkout === null || real(checkout.path) !== real(elsewhere))) { plan.kept.push({ repo, what: name, why: `it is checked out at ${elsewhere}` }); continue; }
      const proof = await landedProof(git, repo, tip.oid);
      if (!proof.landed) { plan.kept.push({ repo, what: name, why: proof.why }); continue; }
      plan.branches.push({ repo, branch: name, oid: tip.oid, how: proof.how, reason: proof.reason, checkout: checkout?.path ?? null });
    }
  }
  return plan;
}

/** Act on a preview: record every teardown first, then carry them out via Rust `finishLanded`. */
export async function cleanLandedBacklog(store: Store, pool: WorktreePool, git: Git, remotes: RemoteMains, root: string, now: () => Date, plan: LandedPlan, actor: string): Promise<{ completed: string[]; steps: LandedStep[]; refused: LandedKeep[] }> {
  const ids = new Set<number>();
  const completed: string[] = [];
  const refused: LandedKeep[] = [];
  for (const one of plan.results) {
    const recorded = recordLandedIntent(store, one, now(), root, actor);
    if (!recorded.ok) { refused.push({ repo: one.repo, what: one.taskId, why: recorded.why }); continue; }
    ids.add(recorded.id);
    if (recorded.completed) completed.push(one.taskId);
  }
  for (const one of plan.branches) ids.add(recordBranchIntent(store, one, now(), actor));
  const earlier = store.handle.prepare("SELECT DISTINCT cleanup FROM landed_cleanup_item WHERE state = 'pending'").all().map(row => Number(row["cleanup"]));
  for (const id of earlier) ids.add(id);
  const steps = await finishLanded(store, pool, git, remotes, now, { only: ids, evidenceRoot: root });
  return { completed, steps, refused };
}

/** Whether a project has any pending landed teardown or settled result without a landed-cleanup record, via Rust. */
export function hasLandedBacklog(store: Store, repo: string): boolean {
  const dbPath = requireDbPath(store, "has-backlog");
  return execEngineHousekeepingSync<{ hasBacklog: boolean }>("landed", "has-backlog", { repo }, { dbPath }).hasBacklog;
}
