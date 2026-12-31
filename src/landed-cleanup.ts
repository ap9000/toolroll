/**
 * Landed work (reconcile, and `toolroll storage clean --landed` for what piled up before): a finished result whose
 * work is already in main is marked complete by Toolroll, with a ledger entry saying why, and its clean checkout and
 * local build and plan branches go.
 *
 * Landed means, for the exact current result: its pull request merged for that commit, its commit is reachable from
 * main, or every path it changed since it left main has the same committed entry in main (both sides of a rename; a
 * file it deleted is deleted there too). Anything missing or ambiguous, and every git error, is "not proven", and
 * nothing happens. Remotes are never changed, and tags are never touched.
 *
 * Which main: a build shares the project's .git, so it can move the local main or repoint origin. Marking a task
 * complete therefore trusts only what Toolroll recorded (the merged pull request) or the main of the remote the
 * owner's project add recorded, fetched by this process into a private directory (remote-main.ts); the pre-teardown
 * re-check of a teardown that completed its task uses the same proof. A task a person already completed is torn
 * down on the local main's word, as before: nothing is completed by it.
 *
 * Teardown is crash-safe: the completion and the teardown intent (each checkout and branch, with the commit it must
 * still be at) are written in one transaction before anything is removed. Each removal is checked again right before
 * it happens and recorded right after; a crash in between leaves its item pending, the next reconcile finishes it, and
 * a resource already gone finishes its item.
 *
 * Never removed: a checkout with changes (untracked files count), one in use, or one whose HEAD moved past the landed
 * work; a branch Toolroll didn't create (its reflog's first entry says so), a scout's, or one that moved, is checked
 * out anywhere, or that an unfinished task uses.
 */
import { existsSync, realpathSync } from "node:fs";
import { basename } from "node:path";
import { assignmentOf, owedAcceptance, type AssignmentSnapshot } from "./assignment.js";
import { noteAssignmentStatus } from "./assignment-status.js";
import { checkoutKeepWhy, taskStatuses, whyWords, type KeepWhy } from "./checkout-cleanup.js";
import { taskBranches } from "./names.js";
import { loopSlicer, writerFree, WRITER_WAIT_MS } from "./loop-yield.js";
import { commitObserved, OBSERVE_ROUNDS } from "./sweep-gate.js";
import { WORKSPACE_REVISION_KEY } from "./workspace-revision.js";
import { CheckoutBusy, withCheckoutLock } from "./git-views.js";
import { holdLanding } from "./landing-holds.js";
import { landingOf } from "./local-landing.js";
import { wholeChangeBaseOf } from "./task-base.js";
import { hasFollowUpParentWaiter } from "./follow-up-parent.js";
import { homedir } from "node:os";
import type { RemoteMainRead, RemoteMains } from "./remote-main.js";
import { COMPLETION_ACTION, LANDED_ACTOR, familyChangedFiles, pullRequestMerge } from "./result-completion.js";
import { unmetEdgeSql, type Store, type WorktreeRow } from "./store.js";
import { refusal, teardownGit, type Git } from "./teardown-git.js";
import { SCOUT_PREFIX, branchCreatedMessage, taskBranchHeld, type Runner, type WorktreePool } from "./worktree.js";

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
/** Reconcile starts no new teardown item after this long in one pass; the next pass carries on after the last one it
 * tried (finishLanded `budgetMs`), so items that keep waiting never hold the rest of the reconcile pass. */
const LANDED_PASS_MS = 60_000;
const MAIN = "refs/heads/main";
const SHA = /^[0-9a-f]{40}$/;

export type { Git };
/** Landed cleanup's git, reads and teardown alike: always the hardened teardown helper (teardown-git.ts). */
export function gitOf(runner?: Runner): Git {
  return teardownGit(runner);
}

type LandedHow = "merged" | "in-main" | "content-in-main";
/** `trusted`: it may complete a task automatically (a recorded merge, or the recorded remote's main). */
export type LandedProof = { landed: true; how: LandedHow; reason: string; trusted: boolean } | { landed: false; why: string };
/** What Toolroll last saw of the result's pull request. */
export type PullRequestFact = { merged: boolean; headSha: string | null; number: number | null };

const notProven = (why: string): LandedProof => ({ landed: false, why });

/** The commit a ref names, null when it doesn't exist, or "error" when git couldn't say. */
async function commitOf(git: Git, repo: string, ref: string): Promise<string | null | "error"> {
  const found = await git(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (found.code === 1 && found.stdout.trim() === "") return null;
  const oid = found.stdout.trim();
  return found.code === 0 && SHA.test(oid) ? oid : "error";
}

/** Whether `older` is `newer` or one of its ancestors; null when git couldn't say. */
async function within(git: Git, repo: string, older: string, newer: string): Promise<boolean | null> {
  if (older === newer) return true;
  const asked = await git(repo, ["merge-base", "--is-ancestor", older, newer]);
  return asked.code === 0 ? true : asked.code === 1 ? false : null;
}

/** Every committed entry of a commit's tree, path → "mode oid"; null on a git error. */
async function treeOf(git: Git, repo: string, commit: string): Promise<Map<string, string> | null> {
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

/** Whether `head`'s work is in `main`, both read where `git` runs. */
async function workIn(git: Git, repo: string, head: string, main: string, trusted: boolean): Promise<LandedProof> {
  const reachable = await within(git, repo, head, main);
  if (reachable === null) return notProven("git couldn't compare it with main");
  if (reachable) return { landed: true, how: "in-main", reason: "its commits are in main", trusted };
  const forked = await git(repo, ["merge-base", head, main]);
  const base = forked.stdout.trim();
  if (forked.code !== 0 || !SHA.test(base)) return notProven(forked.code === 1 ? "it shares no history with main" : "git couldn't compare it with main");
  // Every path it changed since it left main, both sides of a rename (no rename detection: a rename is a delete and an add).
  const changed = await git(repo, ["diff-tree", "-r", "-z", "--name-only", "--no-renames", "--no-commit-id", base, head]);
  if (changed.code !== 0) return notProven("git couldn't list its changes");
  const paths = [...new Set(changed.stdout.split("\0").filter(path => path !== ""))];
  if (paths.length === 0) return notProven("it changed nothing main lacks");
  const [ours, theirs] = await Promise.all([treeOf(git, repo, head), treeOf(git, repo, main)]);
  if (ours === null || theirs === null) return notProven("git couldn't read its files");
  const differs = paths.find(path => ours.get(path) !== theirs.get(path));
  if (differs !== undefined) return notProven("its changes aren't all in main");
  return { landed: true, how: "content-in-main", reason: "its changes are already in main", trusted };
}

const mergedProof = (head: string, pullRequest: PullRequestFact | null): LandedProof | null =>
  pullRequest !== null && pullRequest.merged && pullRequest.headSha === head
    ? { landed: true, how: "merged", reason: pullRequest.number === null ? "its pull request merged" : `pull request #${pullRequest.number} merged`, trusted: true }
    : null;

/**
 * Whether this commit's work landed, read from what Toolroll recorded and the local repository. Fails closed: every
 * doubt is "not proven", with the reason in a few words. Only a recorded merge is trusted to complete a task: a build
 * can write the local main.
 */
export async function landedProof(git: Git, repo: string, head: string | null, pullRequest: PullRequestFact | null = null): Promise<LandedProof> {
  if (head === null || !SHA.test(head)) return notProven("it has no saved commit");
  const merged = mergedProof(head, pullRequest);
  if (merged !== null) return merged;
  const main = await commitOf(git, repo, MAIN);
  if (main === "error") return notProven("git couldn't read main");
  if (main === null) return notProven("the project has no local main branch");
  const exists = await git(repo, ["cat-file", "-e", `${head}^{commit}`]);
  if (exists.code !== 0) return notProven("its commit isn't in the repository");
  return workIn(git, repo, head, main, false);
}

/**
 * The proof automatic completion trusts: a recorded merge of this exact commit, or its work in the main of the
 * project's recorded remote, compared only in the private directory that main was fetched into. `remote` is read only
 * when no recorded merge settles it.
 */
export async function remoteLandedProof(remote: () => Promise<RemoteMainRead>, repo: string, head: string | null, pullRequest: PullRequestFact | null = null): Promise<LandedProof> {
  if (head === null || !SHA.test(head)) return notProven("it has no saved commit");
  const merged = mergedProof(head, pullRequest);
  if (merged !== null) return merged;
  const read = await remote();
  if (!read.ok) return notProven(read.why);
  if (!await read.remote.bring(repo, head)) return notProven("its commit couldn't be compared with the remote main");
  return workIn((_cwd, args) => read.remote.git(args), "", head, read.remote.main, true);
}

/** The commit a person's Land made of this exact result (local-landing.ts) and its branch: Toolroll's own record of a
 * landing it made, or of one handed over that the person then confirmed. No build can write it, so a kept commit that
 * merely turns up in the local branch is not one. Null when there is none, or it was undone. */
function landedHereAs(store: Store, taskRef: number, run: number, head: string | null): { ref: string; commit: string } | null {
  const task = store.refById(taskRef);
  const root = task === null ? null : store.taskFamilyOf(task.externalId, null, true)?.root.id ?? null;
  if (task === null || task.repo === null || root === null) return null;
  const landing = landingOf(store, root);
  return landing !== null && !landing.undone && landing.intent.run === run && landing.intent.candidate === head ? landing.intent : null;
}

/** That landing, once its commit is in its branch. Trusted like a merge, so what waits for it starts without a push. */
async function landedHere(store: Store, git: Git, repo: string, taskRef: number, run: number, head: string | null): Promise<LandedProof | null> {
  const landing = landedHereAs(store, taskRef, run, head);
  const branch = landing === null ? null : await commitOf(git, repo, landing.ref);
  return landing !== null && branch !== null && branch !== "error" && await within(git, repo, landing.commit, branch) === true
    ? { landed: true, how: "in-main", reason: "it was landed here", trusted: true } : null;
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

/** Every local branch: name → commit. */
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

/**
 * When Toolroll created a branch (ms), read from its reflog's first entry, which Toolroll writes naming the branch
 * (worktree.ts). Its last commit's date says nothing about that. A scout's branch, and a branch whose first entry is
 * anything else (made by hand, copied, renamed, or its reflog expired), is not Toolroll's to remove: why, instead.
 */
async function branchBirth(git: Git, repo: string, name: string): Promise<{ at: number } | { why: string }> {
  if (name.startsWith(SCOUT_PREFIX)) return { why: "it is a scout's branch" };
  const log = await git(repo, ["reflog", "show", "--date=unix", "--format=%gd%x00%gs", `refs/heads/${name}`, "--"]);
  const [selector = "", message] = (log.stdout.trimEnd().split("\n").at(-1) ?? "").split("\0");
  const at = /@\{(\d+)\}$/.exec(selector);
  return log.code === 0 && at !== null && message === branchCreatedMessage(name) ? { at: Number(at[1]) * 1000 } : { why: "Toolroll has no record of creating it" };
}

/** A path as the file system names it (git reports /private/var for /var on macOS). */
const real = (path: string): string => { try { return realpathSync(path); } catch { return path; } };

/** The branch each working tree of the repository has checked out: branch → path. */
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

/** Only the exact build and plan names owned by this family's versions. A run can record any branch. */
function familyBranches(versions: readonly { id: string }[]): Set<string> {
  const names = new Set<string>();
  for (const version of versions) {
    for (const name of [...taskBranches(version.id), `toolroll-plan/${version.id}`]) names.add(name);
  }
  return names;
}

type Row = { id: string; ref: number; run: number; head: string | null; finishedAt: string; completed: boolean; untrustedCleanup: boolean };

/** Finished results in a project whose family is settled on them (the current version, done), newest first, that have
 * no trusted teardown yet (untrusted teardowns remain visible in case an unmet until_landed waiter needs remote proof). */
function settledResults(store: Store, repo: string): Row[] {
  return store.handle.prepare(`SELECT r.external_id AS id, r.id AS ref, res.id AS run, res.head_revision AS head, res.finished_at AS finished_at,
      EXISTS (SELECT 1 FROM action_ledger a WHERE a.run_id = res.id AND a.action = ? AND a.source = 'work') AS completed,
      EXISTS (SELECT 1 FROM landed_cleanup lc WHERE lc.run_id = res.id AND lc.trusted = 0) AS untrusted_cleanup
    FROM task_ref r JOIN task t ON t.id = r.external_id AND r.backend = 'built-in'
    JOIN run res ON res.id = (SELECT MAX(x.id) FROM run x WHERE x.task_ref = r.id AND x.finished_at IS NOT NULL AND x.role IN ('builder','scout'))
    WHERE r.repo = ? AND t.state = 'done' AND res.role = 'builder'
      AND NOT EXISTS (SELECT 1 FROM task_ref c WHERE c.backend = r.backend AND c.revision_of = r.external_id AND c.repo IS r.repo)
      AND NOT EXISTS (SELECT 1 FROM landed_cleanup lc WHERE lc.run_id = res.id AND lc.trusted = 1)
    ORDER BY res.id DESC`).all(COMPLETION_ACTION, repo).map(row => ({
    id: String(row["id"]), ref: Number(row["ref"]), run: Number(row["run"]), head: row["head"] === null ? null : String(row["head"]),
    finishedAt: String(row["finished_at"]), completed: Number(row["completed"]) === 1,
    untrustedCleanup: Number(row["untrusted_cleanup"]) === 1,
  }));
}

/** Its pull request and whether it merged: the one merged test (result-completion.ts), shared with checkout cleanup. */
function pullRequestOf(store: Store, runId: number): PullRequestFact | null {
  const pr = pullRequestMerge(store, runId);
  return pr === null ? null : { merged: pr.mergedAt !== null, headSha: pr.headSha, number: pr.number };
}

/** A base commit is not work this run landed, even if it is already in main. */
function resultProblem(store: Store, runId: number, head: string | null): string | null {
  const run = store.getRun(runId);
  if (run === null || run.role !== "builder" || run.finishedAt === null || head === null || run.headRevision !== head) return "its result couldn't be read";
  // A result a person landed here had work in it, whatever its last attempt did.
  if (landedHereAs(store, run.taskRef, runId, head) !== null) return null;
  if (run.outcome === "no-change") return "its result has no new work";
  // The whole change, not the last attempt's own edits: an update that needed none still lands the work it carries.
  return ((run.branch === null ? null : wholeChangeBaseOf(store, run.taskRef, run.branch)) ?? run.baseRevision) === head ? "its result has no new work" : null;
}

/** Use the current manual completion guards. Only a recorded merge of this exact result can settle them. Also why a
 * youiyoux options task a person decided on in the hub stays for review (youiyoux-intake.ts). */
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

/** Why a result proven only by the local main stays for a person: a build can write that main. */
const UNTRUSTED = "its work isn't in the project's recorded remote main";

/** Results Reconcile found not landed, by what they were read against: read again only once something changed. */
const notLanded = new Map<string, string>();

/**
 * Results in a project whose work landed, with what their teardown would remove and what stays. Reads only.
 * `limit` caps how many results are read against git (reconcile's bound; results read before and unchanged since
 * don't count); `before` takes only results finished before it (the one-time pass's seven days).
 */
export async function landedResults(store: Store, git: Git, remotes: RemoteMains, repo: string, root: string, now: Date,
  options: { limit?: number; before?: string; memo?: boolean } = {}): Promise<{ found: LandedCandidate[]; kept: LandedKeep[] }> {
  const found: LandedCandidate[] = [], kept: LandedKeep[] = [];
  if (!existsSync(repo)) return { found, kept };
  const [branches, inUse, main] = await Promise.all([localBranches(git, repo), checkedOut(git, repo), commitOf(git, repo, MAIN)]);
  if (branches === null || inUse === null) return { found, kept: [{ repo, what: repo, why: "git couldn't read the project" }] };
  const worktrees = store.listWorktrees().filter(row => row.repo === repo);
  // The recorded remote's main, fetched once for this look and only when a result needs it.
  let remoteRead: Promise<RemoteMainRead> | null = null;
  const remote = () => remoteRead ??= remotes.read(repo);
  let looked = 0;
  // Hundreds of settled results are read row by row: the loop gets a turn between them (loop-yield.ts).
  const slice = loopSlicer();
  for (const row of settledResults(store, repo)) {
    await slice();
    if (options.before !== undefined && row.finishedAt >= options.before) { kept.push({ repo, what: row.id, why: `finished less than ${BACKLOG_DAYS} days ago` }); continue; }
    const problem = resultProblem(store, row.run, row.head);
    if (problem !== null) { kept.push({ repo, what: row.id, why: problem }); continue; }
    const family = store.taskFamilyOf(row.id, null, true);
    if (family === null || family.current.id !== row.id) continue;
    const names = familyBranches(family.versions);
    const checkouts = worktrees.filter(one => names.has(one.branch));
    const present = [...names].filter(name => branches.has(name));
    const versionIds = family.versions.map(v => v.id);
    const hasEdgeWaiter = versionIds.length > 0 && store.handle
      .prepare(`SELECT 1 FROM task_edge JOIN task AS blocker ON blocker.id = task_edge.blocker JOIN task AS blocked ON blocked.id = task_edge.blocked
        WHERE task_edge.until_landed = 1 AND blocked.state NOT IN ('done', 'cancelled')
          AND task_edge.blocker IN (${versionIds.map(() => "?").join(",")})
          AND ${unmetEdgeSql("task_edge", "blocker")} LIMIT 1`)
      .get(...versionIds) !== undefined;
    const hasWaiter = hasEdgeWaiter || hasFollowUpParentWaiter(store, versionIds, now);
    // Already torn down on local main: only re-check when an unmet until-landed or follow-up waiter still needs remote proof to promote it.
    if (row.untrustedCleanup && !hasWaiter) continue;
    // Complete and nothing left to remove (and no unmet until-landed or follow-up waiter): nothing to do.
    if (row.completed && present.length === 0 && checkouts.length === 0 && !hasWaiter) continue;
    const pullRequest = pullRequestOf(store, row.run);
    const merged = pullRequest?.merged === true && pullRequest.headSha === row.head;
    // A result to complete, or a family with an unmet until-landed or follow-up waiter, is read against the recorded remote's main;
    // a manually completed result with no waiter uses local main for teardown only.
    const here = await landedHere(store, git, repo, row.ref, row.run, row.head);
    const needsRemote = here === null && (!row.completed || hasWaiter);
    const read = !needsRemote || merged ? null : await remote();
    const against = read === null ? `local:${main}` : read.ok ? `remote:${read.remote.url}\u0000${read.remote.main}` : `none:${read.why}`;
    const key = `${repo}\u0000${row.run}`;
    const seen = `${row.head}:${against}:${pullRequest?.merged === true}:${pullRequest?.headSha}:${row.completed}:${needsRemote}:${here !== null}`;
    if (options.memo === true && notLanded.get(key) === seen) continue;
    if (options.limit !== undefined && looked >= options.limit) break;
    looked++;
    const proof = here ?? (needsRemote ? await remoteLandedProof(remote, repo, row.head, pullRequest) : await landedProof(git, repo, row.head, pullRequest));
    if (!proof.landed) {
      if (options.memo === true) notLanded.set(key, seen);
      kept.push({ repo, what: row.id, why: proof.why });
      continue;
    }
    notLanded.delete(key);
    const assignment = assignmentOf(store, row.id, now, { principal: "operator", repos: null, includeUnplaced: true }, root);
    const receipt = assignment?.receipt ?? null;
    if (assignment === null || receipt === null || receipt.runId !== row.run || receipt.head !== row.head) { kept.push({ repo, what: row.id, why: "its result couldn't be read" }); continue; }
    const completionHold = completionProblem(store, assignment, root);
    if (completionHold !== null) { kept.push({ repo, what: row.id, why: completionHold }); continue; }
    if (assignment.state === "ready-to-check" && !proof.trusted) { kept.push({ repo, what: row.id, why: UNTRUSTED }); continue; }
    const targets: LandedTarget[] = [], keeps: LandedKeep[] = [];
    for (const one of checkouts) targets.push({ kind: "checkout", target: one.path, expect: row.head! });
    for (const name of present) {
      const birth = await branchBirth(git, repo, name);
      if ("why" in birth) { keeps.push({ repo, what: name, why: birth.why }); continue; }
      const tip = branches.get(name)!.oid;
      const inside = await within(git, repo, tip, row.head!) || (main !== null && main !== "error" && await within(git, repo, tip, main));
      const elsewhere = inUse.get(name);
      if (!inside) keeps.push({ repo, what: name, why: "it has commits that didn't land" });
      else if (elsewhere !== undefined && !checkouts.some(one => real(one.path) === real(elsewhere))) keeps.push({ repo, what: name, why: `it is checked out at ${elsewhere}` });
      else targets.push({ kind: "branch", target: name, expect: tip });
    }
    found.push({ repo, taskId: row.id, rootId: assignment.rootId, runId: row.run, receipt: receipt.digest, head: row.head!, finishedAt: row.finishedAt,
      completes: assignment.state === "ready-to-check", how: proof.how, reason: proof.reason, trusted: proof.trusted, targets, keeps });
  }
  return { found, kept };
}

// ---- the intent ------------------------------------------------------------

/**
 * Mark a landed result complete (unless it already is) and record its teardown, in one transaction, bound to the
 * exact result read: refused when the result changed since. The completion's ledger entry says why. Returns the
 * teardown's id; a result already taken returns its existing teardown.
 */
export function recordLandedIntent(store: Store, candidate: LandedCandidate, now: Date, root: string, actor: string = LANDED_ACTOR): { ok: true; id: number; completed: boolean } | { ok: false; why: string } {
  const existing = (): { id: number; trusted: boolean; head: string } | null => {
    const row = store.handle.prepare("SELECT id, trusted, head FROM landed_cleanup WHERE run_id = ?").get(candidate.runId);
    return row === undefined ? null : { id: Number(row["id"]), trusted: Number(row["trusted"]) === 1, head: String(row["head"]) };
  };
  // The result is projected and its completion requirements (artifact checks included) are read before any write lock;
  // the transaction writes only while no meaningful commit landed since they were read (the workspace revision,
  // sweep-gate.ts), and otherwise they are read again outside it. Projecting inside the transaction held every other
  // writer (the control loop's included) behind artifact reads.
  for (let round = 0; round < OBSERVE_ROUNDS; round++) {
    const taken = existing();
    if (taken !== null && (taken.trusted || !candidate.trusted)) return { ok: true, id: taken.id, completed: false };
    const revision = store.serviceCursor(WORKSPACE_REVISION_KEY);
    const assignment = assignmentOf(store, candidate.taskId, now, { principal: "operator", repos: null, includeUnplaced: true }, root);
    if (assignment === null || assignment.receipt?.digest !== candidate.receipt || assignment.receipt.runId !== candidate.runId || assignment.receipt.head !== candidate.head || (taken !== null && taken.head !== candidate.head) || assignment.repo !== candidate.repo || assignment.activeTaskId !== candidate.taskId) {
      return { ok: false, why: "its result changed since it was read" };
    }
    const problem = resultProblem(store, candidate.runId, candidate.head) ?? completionProblem(store, assignment, root);
    if (problem !== null) return { ok: false, why: problem };
    const completes = assignment.state === "ready-to-check";
    if (completes && !candidate.trusted) return { ok: false, why: UNTRUSTED };
    const recorded = store.transact((): { ok: true; id: number; completed: boolean } | null => {
      const already = existing();
      if (already !== null) {
        if (already.trusted || !candidate.trusted) return { ok: true, id: already.id, completed: false };
        if (store.serviceCursor(WORKSPACE_REVISION_KEY) !== revision || already.head !== candidate.head) return null;
        if (completes) {
          store.recordAction({ at: now.toISOString(), actor: LANDED_ACTOR, repo: candidate.repo, taskId: assignment.rootId, runId: candidate.runId,
            action: COMPLETION_ACTION, outcome: candidate.receipt, source: "work", detail: candidate.reason });
          const ref = store.lookupRef(assignment.rootId);
          if (ref !== null) store.noteTaskAct(ref.id, "completed", now, undefined, { account: LANDED_ACTOR, lead: false });
        }
        store.handle.prepare("UPDATE landed_cleanup SET trusted = 1, completed = MAX(completed, ?), how = ?, reason = ? WHERE id = ? AND trusted = 0")
          .run(completes ? 1 : 0, candidate.how, candidate.reason, already.id);
        store.bumpWake();
        return { ok: true, id: already.id, completed: completes };
      }
      if (store.serviceCursor(WORKSPACE_REVISION_KEY) !== revision) return null;
      if (completes) {
        store.recordAction({ at: now.toISOString(), actor: LANDED_ACTOR, repo: candidate.repo, taskId: assignment.rootId, runId: candidate.runId,
          action: COMPLETION_ACTION, outcome: candidate.receipt, source: "work", detail: candidate.reason });
        const ref = store.lookupRef(assignment.rootId);
        if (ref !== null) store.noteTaskAct(ref.id, "completed", now, undefined, { account: LANDED_ACTOR, lead: false });
      }
      const id = Number(store.handle.prepare(`INSERT INTO landed_cleanup (repo, task_id, run_id, receipt, head, how, reason, completed, trusted, actor, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(candidate.repo, assignment.rootId, candidate.runId, candidate.receipt, candidate.head,
        candidate.how, candidate.reason, completes ? 1 : 0, candidate.trusted ? 1 : 0, actor, now.toISOString()).lastInsertRowid);
      // Wake the scheduler whenever a trusted landing is recorded (completes the task or unblocks until_landed waiters).
      if (completes || candidate.trusted) store.bumpWake();
      addItems(store, id, candidate.repo, candidate.targets, now.toISOString());
      return { ok: true, id, completed: completes };
    });
    if (recorded === null) continue;
    // The completed assignment's status, projected after the commit and written in a short transaction of its own (the
    // status sweep records it too, should this be cut short).
    if (recorded.completed) commitObserved(store, () => assignmentOf(store, assignment.rootId, now, { principal: "operator", repos: null, includeUnplaced: true }, root),
      completed => { noteAssignmentStatus(store, completed, now); });
    return recorded;
  }
  return { ok: false, why: "its result changed since it was read" };
}

/**
 * A teardown's items (in its intent's transaction). One pending item per target: an earlier teardown's pending item
 * for the same target is handed over, since this intent was read later; the earlier one keeps a record saying so and
 * finishes once nothing else of it is pending. A teardown with nothing to remove finishes at once.
 */
function addItems(store: Store, cleanup: number, repo: string, targets: readonly LandedTarget[], at: string): void {
  const pending = store.handle.prepare("SELECT id, cleanup FROM landed_cleanup_item WHERE kind = ? AND repo = ? AND target = ? AND state = 'pending'");
  const handOver = store.handle.prepare("UPDATE landed_cleanup_item SET state = 'kept', why = ?, done_at = ? WHERE id = ?");
  const insert = store.handle.prepare("INSERT INTO landed_cleanup_item (cleanup, kind, repo, target, expect) VALUES (?, ?, ?, ?, ?)");
  const earlier = new Set<number>();
  // Checkouts first: a branch goes only once nothing has it checked out.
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

/** A teardown with nothing pending is finished: one ledger entry says what it did. Within a transaction. */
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

export function recordBranchIntent(store: Store, branch: LandedBranch, now: Date, actor: string): number {
  return store.transact(() => {
    const id = Number(store.handle.prepare(`INSERT INTO landed_cleanup (repo, task_id, run_id, receipt, head, how, reason, completed, actor, created_at)
      VALUES (?, NULL, NULL, NULL, ?, ?, ?, 0, ?, ?)`).run(branch.repo, branch.oid, branch.how, branch.reason, actor, now.toISOString()).lastInsertRowid);
    addItems(store, id, branch.repo, [...(branch.checkout === null ? [] : [{ kind: "checkout" as const, target: branch.checkout, expect: branch.oid }]),
      { kind: "branch", target: branch.branch, expect: branch.oid }], now.toISOString());
    return id;
  });
}

/** Every name prefix a task's own build or plan branch may have. */
const TASK_PREFIXES: readonly string[] = ["toolroll/", "standing-orders/", "toolroll-plan/", "standing-orders-plan/"];

/** Who uses a branch, and how: what any task's runs recorded on it, or the task its name belongs to (a plan
 * branch is named after its task too). The strongest reason to keep it wins; undefined when no task names it. */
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

type Item = { poolRoot: string; id: number; cleanup: number; kind: "checkout" | "branch"; repo: string; target: string; expect: string;
  taskId: string | null; runId: number | null; head: string; reason: string; actor: string;
  /** Why it waits, as last recorded (null for a new item). */
  why: string | null;
  /** This teardown completed its task: its landing is re-proven against the recorded remote's main. */
  completed: boolean };

/** Validate persisted targets too: an older intent may name an arbitrary run branch. */
function allowedBranch(store: Store, item: Item, name: string): boolean {
  if (name === "main" || name === "master" || name.startsWith(SCOUT_PREFIX)) return false;
  if (item.taskId === null) return item.runId === null && BACKLOG_PREFIXES.some(prefix => name.startsWith(prefix));
  const family = store.taskFamilyOf(item.taskId, null, true);
  return item.runId !== null && family !== null && family.current.repo === item.repo && familyBranches(family.versions).has(name);
}

/** Same local default as the builder protects: origin HEAD, then the parent checkout's branch. */
async function isDefaultBranch(git: Git, repo: string, name: string): Promise<boolean | null> {
  if (name === "main" || name === "master") return true;
  const origin = await git(repo, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
  if (origin.code === 0) {
    const ref = origin.stdout.trim();
    return ref.startsWith("refs/remotes/origin/") ? name === ref.slice("refs/remotes/origin/".length) : null;
  }
  if (origin.code !== 1) return null;
  const parent = await git(repo, ["symbolic-ref", "--quiet", "HEAD"]);
  const ref = parent.stdout.trim();
  return parent.code === 0 && ref.startsWith("refs/heads/") ? name === ref.slice("refs/heads/".length) : null;
}

/** Whether a teardown's result is still its task's current result; null for a branch no task names. */
function stillCurrent(store: Store, item: Item): boolean {
  if (item.taskId === null || item.runId === null) return item.taskId === null && item.runId === null;
  const family = store.taskFamilyOf(item.taskId, null, true);
  if (family === null) return false;
  const latest = store.handle.prepare("SELECT MAX(id) AS id FROM run WHERE task_ref = ? AND finished_at IS NOT NULL AND role IN ('builder','scout')").get(family.current.refId);
  return family.current.state === "done" && Number(latest?.["id"]) === item.runId;
}

/** An intent is not a lasting landing proof: main and the recorded PR fact can both change. A teardown that completed
 * its task fetches the recorded remote's main again, right now. */
async function landingProblem(store: Store, git: Git, remotes: RemoteMains, item: Item): Promise<string | null> {
  if (!stillCurrent(store, item)) return "its task has newer work";
  if (item.runId !== null) {
    const problem = resultProblem(store, item.runId, item.head);
    if (problem !== null) return problem;
  }
  const pullRequest = item.runId === null ? null : pullRequestOf(store, item.runId);
  const proof = item.completed ? await remoteLandedProof(() => remotes.read(item.repo), item.repo, item.head, pullRequest)
    : await landedProof(git, item.repo, item.head, pullRequest);
  if (!proof.landed) return proof.why;
  // A family's older branch can carry commits beyond this result that were in main at preview time.
  const inside = await within(git, item.repo, item.expect, item.head);
  if (inside === null) return "git couldn't compare its commits";
  if (!inside) {
    const targetProof = await landedProof(git, item.repo, item.expect);
    if (!targetProof.landed) return targetProof.why;
  }
  return null;
}

/** Read immediately before ref deletion, after all asynchronous Git reads. A lease may precede its run or checkout. */
function branchUseProblem(store: Store, item: Item, now: Date): string | null {
  if (!stillCurrent(store, item)) return "its task has newer work";
  if (store.listWorktrees().some(row => row.repo === item.repo && row.branch === item.target)) return "a recorded checkout uses it";
  const refs = new Set(store.handle.prepare("SELECT DISTINCT task_ref FROM run WHERE branch = ?").all(item.target).map(row => Number(row["task_ref"])));
  for (const prefix of TASK_PREFIXES) {
    if (!item.target.startsWith(prefix)) continue;
    const ref = store.lookupRef(item.target.slice(prefix.length));
    if (ref !== null) refs.add(ref.id);
  }
  if ([...refs].some(ref => store.currentLiveLease(ref, now) !== null)) return "a live lease uses it";
  if (store.handle.prepare("SELECT 1 FROM run WHERE branch = ? AND finished_at IS NULL").get(item.target) !== undefined) return "an unfinished run uses it";
  const status = branchUser(store, taskStatuses(store, now), item.target);
  return status !== undefined && status.keep !== null ? `${status.taskId} uses it (${whyWords({ why: status.keep })})` : null;
}

/**
 * Finish what teardowns intended: pending items, oldest first (checkouts before branches). Each is checked again
 * right before it goes, and recorded right after. Doubt leaves it pending for the next pass; a branch that moved, or
 * a result that has newer work, is kept for good. `limit` caps the items settled (removed, already gone or kept), so
 * items left waiting never crowd out later ones. `only` limits it to these teardowns.
 */
export async function finishLanded(store: Store, pool: WorktreePool, git: Git, remotes: RemoteMains, now: () => Date,
  options: { repo?: string; limit?: number; only?: ReadonlySet<number>; budgetMs?: number } = {}): Promise<LandedStep[]> {
  const listed = store.handle.prepare(`SELECT i.id, i.cleanup, i.kind, i.repo, i.target, i.expect, i.why, c.task_id, c.run_id, c.head, c.reason, c.actor, c.completed
      FROM landed_cleanup_item i JOIN landed_cleanup c ON c.id = i.cleanup
      WHERE i.state = 'pending' AND (? IS NULL OR i.repo = ?) ORDER BY i.cleanup, i.kind = 'branch', i.id`).all(options.repo ?? null, options.repo ?? null)
    .map(row => ({ poolRoot: pool.root, id: Number(row["id"]), cleanup: Number(row["cleanup"]), kind: row["kind"] === "branch" ? "branch" as const : "checkout" as const,
      repo: String(row["repo"]), target: String(row["target"]), expect: String(row["expect"]), taskId: row["task_id"] === null ? null : String(row["task_id"]),
      runId: row["run_id"] === null ? null : Number(row["run_id"]), head: String(row["head"]), reason: String(row["reason"]), actor: String(row["actor"]),
      why: row["why"] === null ? null : String(row["why"]), completed: Number(row["completed"]) === 1 }))
    .filter(item => options.only === undefined || options.only.has(item.cleanup));
  // A pass with a budget carries on after the item the last one ran out on (resumeAt), in the same order.
  const cursorKey = `${options.repo ?? ""}\u0000${options.only === undefined ? "" : [...options.only].sort((a, b) => a - b).join(",")}`;
  const cursor = options.budgetMs === undefined ? undefined : resumeAt.get(cursorKey);
  const from = cursor === undefined ? -1 : listed.findIndex(item => itemOrder(item, cursor) > 0);
  const items = from <= 0 ? listed : [...listed.slice(from), ...listed.slice(0, from)];
  const started = performance.now();
  const steps: LandedStep[] = [];
  const touched = new Set<number>();
  // One commit for many notes: each commit waits for the disk, and thousands of them in a row are as many chances of a
  // slow one holding the loop.
  const notes: [why: string | null, id: number, was: string | null][] = [];
  const saveNotes = () => {
    if (notes.length === 0) return;
    const save = store.handle.prepare("UPDATE landed_cleanup_item SET why = ?, done_at = NULL WHERE id = ? AND state = 'pending' AND why IS ?");
    store.transact(() => { for (const note of notes) save.run(...note); });
    notes.length = 0;
  };
  const mark = (item: Item, state: "pending" | "done" | "kept", why: string | null) => {
    // An item that still waits for the same reason is already recorded so: no write (and no wait at SQLite's lock).
    if (state === "pending" && why === item.why) return;
    // Why an item waits is only a note, saved with others (saveNotes); what was removed or kept is recorded at once.
    if (state === "pending") { notes.push([why, item.id, item.why]); return; }
    store.handle.prepare("UPDATE landed_cleanup_item SET state = ?, why = ?, done_at = ? WHERE id = ? AND state = 'pending'")
      .run(state, why, now().toISOString(), item.id);
    // Only an item that left `pending` can finish its teardown (settle).
    touched.add(item.cleanup);
  };
  const source = (item: Item) => item.actor === LANDED_ACTOR ? "work" as const : "request" as const;
  let settled = 0;
  let ranOut = false;
  // Each item runs git and reads the database: the loop gets a turn between items (loop-yield.ts).
  const slice = loopSlicer();
  try {
    for (const item of items) {
      if (options.limit !== undefined && settled >= options.limit) break;
      if (options.budgetMs !== undefined && performance.now() - started >= options.budgetMs) { ranOut = true; break; }
      await slice();
      // Its checks and records are synchronous writes, and removing a checkout or branch is followed by one: taken only
      // while no other process holds the write lock. A lock held past the wait ends the pass before this item's git runs
      // (nothing removed, nothing half-recorded); the next pass resumes here (resumeAt).
      if (!(await writerFree(store, WRITER_WAIT_MS))) { ranOut = true; break; }
      if (notes.length >= NOTES_AT_ONCE) saveNotes();
      if (options.budgetMs !== undefined) resumeAt.set(cursorKey, item);
      const step = (outcome: LandedStep["outcome"], why: string | null) => {
        steps.push({ kind: item.kind, repo: item.repo, target: item.target, taskId: item.taskId, outcome, why });
        if (outcome !== "waits") settled++;
        mark(item, outcome === "waits" ? "pending" : outcome === "kept" ? "kept" : "done", why);
      };
      if (!stillCurrent(store, item)) { step("kept", "its task has newer work"); continue; }
      // A project whose config could run a command during teardown waits, saying why, with nothing removed.
      const refused = existsSync(item.repo) ? refusal(await git(item.repo, ["rev-parse", "--git-dir"])) : null;
      if (refused !== null) { step("waits", refused); continue; }
      if (item.kind === "checkout") {
        const outcome = await removeCheckout(store, pool, git, remotes, item, now);
        if (outcome.outcome === "removed") store.recordAction({ at: now().toISOString(), actor: item.actor, repo: item.repo, taskId: item.taskId, runId: null,
          action: "checkout removed", outcome: "removed", source: source(item), detail: `${basename(item.target)}: its work landed (${item.reason})` });
        step(outcome.outcome, outcome.why);
        continue;
      }
      if (!allowedBranch(store, item, item.target)) { step("kept", "it isn't a task build or plan branch"); continue; }
      const firstOut = store.handle.prepare("SELECT 1 FROM landed_cleanup_item WHERE cleanup = ? AND kind = 'checkout' AND state = 'pending'").get(item.cleanup);
      if (firstOut !== undefined) { step("waits", "its checkout goes first"); continue; }
      const outcome = await deleteBranch(store, git, remotes, item, now);
      if (outcome.outcome === "removed") store.recordAction({ at: now().toISOString(), actor: item.actor, repo: item.repo, taskId: item.taskId, runId: null,
        action: "branch deleted", outcome: "removed", source: source(item), detail: `${item.target} at ${item.expect.slice(0, 12)}: its work landed (${item.reason})` });
      step(outcome.outcome, outcome.why);
    }
    if (!ranOut) resumeAt.delete(cursorKey);
    for (const cleanup of touched) store.transact(() => settle(store, cleanup, now().toISOString()));
  } finally {
    // After the teardowns are finished, and also when an item threw. Notes only: left out while another process holds
    // the write lock, and never in the way of the pass's own outcome. A later pass finds the reason again.
    try { if (notes.length > 0 && await writerFree(store, WRITER_WAIT_MS)) saveNotes(); } catch { /* see above */ }
  }
  return steps;
}

/** How many "still waits" notes one commit saves. */
const NOTES_AT_ONCE = 200;

/** Where a budgeted finishLanded pass stopped (the last item it started), per project and teardown set: the next pass
 * starts after it. In this process only: a new process starts from the oldest, as before. */
const resumeAt = new Map<string, Pick<Item, "cleanup" | "kind" | "id">>();

/** finishLanded's order (teardown, checkouts before branches, then id): negative, zero or positive as `a` sorts before,
 * with or after `b`. */
function itemOrder(a: Pick<Item, "cleanup" | "kind" | "id">, b: Pick<Item, "cleanup" | "kind" | "id">): number {
  return a.cleanup - b.cleanup || (a.kind === "branch" ? 1 : 0) - (b.kind === "branch" ? 1 : 0) || a.id - b.id;
}

async function removeCheckout(store: Store, pool: WorktreePool, git: Git, remotes: RemoteMains, item: Item, now: () => Date): Promise<{ outcome: LandedStep["outcome"]; why: string | null }> {
  const row = store.getWorktree(item.target);
  if (row === null) return { outcome: "already gone", why: null };
  if (row.repo !== item.repo || !allowedBranch(store, item, row.branch)) return { outcome: "kept", why: "it isn't a task build or plan branch" };
  if (item.taskId === null) {
    const birth = await branchBirth(git, item.repo, row.branch);
    if ("why" in birth) return { outcome: "kept", why: birth.why };
  }
  const protectedBranch = await isDefaultBranch(git, item.repo, row.branch);
  if (protectedBranch === null) return { outcome: "waits", why: "git couldn't read the project's default branch" };
  if (protectedBranch) return { outcome: "kept", why: "it is the project's default branch" };
  if (row.releasedAt === null || row.runner !== null) return { outcome: "waits", why: "in use" };
  if (!existsSync(row.path)) {
    const at = now();
    store.savingWorkspaces([row.path], at, () => {
      const still = store.getWorktree(row.path);
      if (still !== null && still.runner === null && still.releasedAt === row.releasedAt) store.forgetWorktree(row.path, at);
    });
    return { outcome: "already gone", why: null };
  }
  const actual = await git(row.path, ["symbolic-ref", "--quiet", "HEAD"]);
  if (actual.code !== 0 || actual.stdout.trim() !== `refs/heads/${row.branch}`) return { outcome: "waits", why: "its checked-out branch changed" };
  // Its HEAD must still be the landed work (or behind it): anything newer didn't land.
  const head = await commitOf(git, row.path, "HEAD");
  if (head === null || head === "error") return { outcome: "waits", why: "git couldn't read it" };
  const inside = await within(git, item.repo, head, item.expect);
  if (inside === null) return { outcome: "waits", why: "git couldn't read it" };
  if (!inside) return { outcome: "kept", why: "it has commits that didn't land" };
  let landingHold: string | null = null;
  const wanted = async (fresh: WorktreeRow, again: boolean) => {
    if (!again) return true;
    // Prune calls this after inspecting the checkout, immediately before removal.
    landingHold = await landingProblem(store, git, remotes, item);
    const current = store.getWorktree(fresh.path);
    return landingHold === null && current !== null && current.repo === item.repo && current.branch === fresh.branch
      && current.releasedAt === fresh.releasedAt && allowedBranch(store, item, current.branch)
      && checkoutKeepWhy(pool, current, taskStatuses(store, now()), now()) === null;
  };
  const finalCheck = (current: WorktreeRow): boolean =>
    current.repo === item.repo && current.branch === row.branch && current.releasedAt === row.releasedAt
    && allowedBranch(store, item, current.branch) && checkoutKeepWhy(pool, current, taskStatuses(store, now()), now()) === null;
  const first = checkoutKeepWhy(pool, row, taskStatuses(store, now()), now());
  if (first !== null) return { outcome: "waits", why: whyWords({ why: first }) };
  const pruned = await pool.prune([row], wanted, 1, git, undefined, finalCheck);
  if (pruned.removed.length === 1) return { outcome: "removed", why: null };
  const kept = pruned.kept[0];
  return { outcome: "waits", why: landingHold ?? (kept === undefined ? "in use" : whyWords({ why: kept.why })) };
}

async function deleteBranch(store: Store, git: Git, remotes: RemoteMains, item: Item, now: () => Date): Promise<{ outcome: LandedStep["outcome"]; why: string | null }> {
  if (!allowedBranch(store, item, item.target)) return { outcome: "kept", why: "it isn't a task build or plan branch" };
  const ref = `refs/heads/${item.target}`;
  const tip = await commitOf(git, item.repo, ref);
  if (tip === null) return { outcome: "already gone", why: null };
  if (tip === "error") return { outcome: "waits", why: "git couldn't read it" };
  if (tip !== item.expect) return { outcome: "kept", why: "it moved since" };
  // Persisted intents are checked too: one recorded before Toolroll proved its branches may name any branch.
  const birth = await branchBirth(git, item.repo, item.target);
  if ("why" in birth) return { outcome: "kept", why: birth.why };
  const protectedBranch = await isDefaultBranch(git, item.repo, item.target);
  if (protectedBranch === null) return { outcome: "waits", why: "git couldn't read the project's default branch" };
  if (protectedBranch) return { outcome: "kept", why: "it is the project's default branch" };
  const firstOut = await checkedOut(git, item.repo);
  if (firstOut === null) return { outcome: "waits", why: "git couldn't read it" };
  if (firstOut.has(item.target)) return { outcome: "waits", why: `it is checked out at ${firstOut.get(item.target)}` };
  const landingHold = await landingProblem(store, git, remotes, item);
  if (landingHold !== null) return { outcome: "waits", why: landingHold };
  // The last looks and the deletion run on the worker's control loop, the thread that takes its claims (a housekeeping
  // thread hands them over: setBranchDeleter), one step with no claim of this process in between.
  return branchDeleter !== null ? branchDeleter(item) : deleteBranchHere(store, git, item, now);
}

/** What deletes a landed branch: on the housekeeping thread, a hand-over to the control loop (housekeeper.ts). */
let branchDeleter: ((item: Item) => Promise<{ outcome: LandedStep["outcome"]; why: string | null }>) | null = null;
/** The housekeeping thread's hand-over of each branch deletion to the control loop. */
export function setBranchDeleter(deleter: ((item: LandedBranchDeletion) => Promise<{ outcome: LandedStep["outcome"]; why: string | null }>) | null): void { branchDeleter = deleter; }
/** One landed branch to delete at its expected commit (an Item: plain data, sent between threads). */
export type LandedBranchDeletion = Item;

/**
 * The deletion's last looks and the deletion, on the thread that takes this process's claims: the task's claims are
 * held (landing-holds.ts, refused as held) from before the looks until the deletion is done, and the whole step runs
 * under the project's checkout lock, the one a build's `worktree add` takes. Nothing of this process claims the task or
 * checks the branch out in between, so the branch never goes while a build has it; nothing is ever put back.
 */
export async function deleteBranchHere(store: Store, git: Git, item: Item, now: () => Date): Promise<{ outcome: LandedStep["outcome"]; why: string | null }> {
  const ref = `refs/heads/${item.target}`;
  let key: string;
  try { key = realpathSync(item.repo); } catch { return { outcome: "waits", why: "the project couldn't be found" }; }
  try {
    return await withCheckoutLock(realpathSync(homedir()), key, async () => {
      const release = holdLanding(branchTasks(store, item));
      try {
        const out = await checkedOut(git, item.repo);
        if (out === null) return { outcome: "waits" as const, why: "git couldn't read it" };
        if (out.has(item.target)) return { outcome: "waits" as const, why: `it is checked out at ${out.get(item.target)}` };
        const use = branchUseProblem(store, item, now());
        if (use !== null) return { outcome: "waits" as const, why: use };
        // Deleted only while it still names the expected commit: git checks that and the deletion in one step.
        const available = () => !taskBranchHeld(store, item.repo, item.target, item.poolRoot);
        if (!available()) return { outcome: "waits" as const, why: "its checkout transfer didn't finish" };
        const gone = await git(item.repo, ["update-ref", "--no-deref", "-d", ref, item.expect], available);
        if (gone.code === 0) return { outcome: "removed" as const, why: null };
        return (await commitOf(git, item.repo, ref)) === null ? { outcome: "already gone" as const, why: null } : { outcome: "waits" as const, why: "git refused" };
      } finally { release(); }
    });
  } catch (error) {
    return { outcome: "waits", why: error instanceof CheckoutBusy ? "the project is busy" : "the project's lock couldn't be taken" };
  }
}

/** The tasks that could take this branch: every task whose runs used it, and the one its name belongs to. */
export function branchTasks(store: Store, item: Item): number[] {
  const refs = new Set(store.handle.prepare("SELECT DISTINCT task_ref FROM run WHERE branch = ?").all(item.target).map(row => Number(row["task_ref"])));
  for (const prefix of TASK_PREFIXES) {
    if (!item.target.startsWith(prefix)) continue;
    const found = store.lookupRef(item.target.slice(prefix.length));
    if (found !== null) refs.add(found.id);
  }
  return [...refs];
}

// ---- reconcile -------------------------------------------------------------

/**
 * Reconcile's part: finish teardowns a crash cut short, then find newly landed results (a bounded few), mark them
 * complete and tear them down.
 */
export async function reconcileLanded(store: Store, pool: WorktreePool, git: Git, remotes: RemoteMains, repo: string, root: string, now: () => Date): Promise<{ completed: string[]; steps: LandedStep[] }> {
  if (!hasLandedBacklog(store, repo)) return { completed: [], steps: [] };
  const steps = await finishLanded(store, pool, git, remotes, now, { repo, limit: AUTO_ITEMS, budgetMs: LANDED_PASS_MS });
  const { found } = await landedResults(store, git, remotes, repo, root, now(), { limit: AUTO_LOOKS, memo: true });
  const completed: string[] = [];
  const fresh = new Set<number>();
  for (const one of found) {
    const recorded = recordLandedIntent(store, one, now(), root);
    if (!recorded.ok) continue;
    fresh.add(recorded.id);
    if (recorded.completed) completed.push(one.taskId);
  }
  if (fresh.size > 0) steps.push(...await finishLanded(store, pool, git, remotes, now, { repo, limit: AUTO_ITEMS, only: fresh }));
  return { completed, steps };
}

// ---- Settings → Storage ----------------------------------------------------

export type LandedSummary = {
  completed: number; checkouts: number; branches: number;
  /** What a teardown still waits on, and why. */
  waiting: { target: string; why: string | null }[];
};

/** What landed-work teardowns did so far, and what they still wait on (Settings → Storage). Reads only. */
export function landedSummary(store: Store): LandedSummary {
  const count = (sql: string) => Number(store.handle.prepare(sql).get()?.["n"] ?? 0);
  return {
    completed: count("SELECT COUNT(*) AS n FROM landed_cleanup WHERE completed = 1"),
    checkouts: count("SELECT COUNT(*) AS n FROM landed_cleanup_item WHERE kind = 'checkout' AND state = 'done'"),
    branches: count("SELECT COUNT(*) AS n FROM landed_cleanup_item WHERE kind = 'branch' AND state = 'done'"),
    waiting: store.handle.prepare("SELECT target, why FROM landed_cleanup_item WHERE state = 'pending' ORDER BY id LIMIT 50").all()
      .map(row => ({ target: String(row["target"]), why: row["why"] === null ? null : String(row["why"]) })),
  };
}

// ---- the one-time pass -----------------------------------------------------

export type LandedPlan = {
  at: string; cutoff: string;
  results: LandedCandidate[];
  branches: LandedBranch[];
  kept: LandedKeep[];
  /** Items an earlier teardown still has to finish. */
  pending: number;
};

/**
 * What `storage clean --landed` would do now, across every project: landed results finished at least a week ago,
 * and branches Toolroll created (toolroll/, toolroll-plan/, standing-orders/) at least a week ago that no task uses
 * and that landed in main. Reads only.
 */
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
    // A result that stays already says why: its branches don't say it again.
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
      // No task names it, so nothing is completed: its teardown reads the local main, as before.
      const proof = await landedProof(git, repo, tip.oid);
      if (!proof.landed) { plan.kept.push({ repo, what: name, why: proof.why }); continue; }
      plan.branches.push({ repo, branch: name, oid: tip.oid, how: proof.how, reason: proof.reason, checkout: checkout?.path ?? null });
    }
  }
  return plan;
}

/** Act on a preview: record every teardown first, then carry them out. Refuses nothing it previewed silently: what
 * changed since is reported as kept. */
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
  // Earlier teardowns a crash cut short finish too.
  const earlier = store.handle.prepare("SELECT DISTINCT cleanup FROM landed_cleanup_item WHERE state = 'pending'").all().map(row => Number(row["cleanup"]));
  for (const id of earlier) ids.add(id);
  const steps = await finishLanded(store, pool, git, remotes, now, { only: ids });
  return { completed, steps, refused };
}

/** Whether a project has any pending landed teardown or any settled result without a landed-cleanup record (DB only). */
export function hasLandedBacklog(store: Store, repo: string): boolean {
  const pending = store.handle.prepare("SELECT 1 FROM landed_cleanup_item WHERE state = 'pending' AND repo = ? LIMIT 1").get(repo);
  if (pending !== undefined) return true;
  return settledResults(store, repo).length > 0;
}
