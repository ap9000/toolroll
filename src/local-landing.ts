import { SaveChanged } from "./asked-first.js";
/**
 * Land accepted work on a local project's branch (everyday-8 #1, the Codex-refined build spec; owner defaults of
 * 2026-11-25): a separate act after Accept, for a project with no pull-request publishing. Fast-forward only, tasks
 * only, into a destination Toolroll records (the project's own repository and an exact branch ref), shown before the
 * person says yes.
 *
 * The rules, each enforced here and tried by local-landing.attack.test.ts:
 * - Only a completed task whose completion is today's exact receipt; checks passed on exactly the candidate commit,
 *   or the project has no check command at all (the screen then says "No check ran").
 * - The candidate is the result's recorded head commit, never anything a checkout says. It lands as ONE new commit
 *   (everyday-9 A1, "squash"): exactly the tree its checks passed on, its only parent the destination's current commit,
 *   so rejected attempts' commits never reach the branch. Only when the destination's commit is an ancestor of the
 *   candidate (the fast-forward condition), so nothing on the branch is ever dropped; when the branch moved past the
 *   work's start, nothing lands and the person is told to send it back (a revision starts with the branch's current
 *   commit merged in: revision-catch-up.ts), or, when that merge conflicted, to merge it themselves. The commit is deterministic
 *   (fixed identity, the completion's own time, the message shown): its id is computed at the look, before anything is
 *   written, and is part of what the person says yes to, with its tree, the tree the checks ran on, the candidate, the
 *   family's start and "squash". The yes writes exactly those bytes (`hash-object`, checked back to the same id and
 *   tree), keeps the commit at refs/toolroll/land/<task>, and records it before the branch moves.
 * - Every git call goes through the hardened helper (teardown-git.ts: no hooks, no config includes or commands, no
 *   global or system config), bound to the project's recorded main checkout. A repository whose config names a
 *   command, or whose files need Git filters (Git LFS, encodings) or hold submodules, is refused, never altered.
 * - Toolroll moves only an UNOCCUPIED branch, and never touches any checkout's index or files. A destination checked out
 *   in the project folder gets a handoff (everyday-9 A1): the yes makes the commit, keeps it at refs/toolroll/land/<task>
 *   (recorded pending, the ref created with a compare-and-swap, then settled) and shows the exact
 *   `git -C '<folder>' merge --ff-only <commit>`; once the branch contains it, an authorized reconcile records it as
 *   landed so Undo works (it never grants acceptance). Checked out in any other folder: refused, with no command to
 *   run there. Nothing is ever stashed, forced or reset. A symbolic destination (a ref that names another branch) is
 *   refused at the look, before the lock and right before the write.
 * - The promotion is `update-ref --no-deref` from the exact commit read (expected old), after a last check, in one
 *   transaction, that the authority, the pull-request policy, the exact receipt and the check bindings (command, quick
 *   command, setup and check access) are still the ones the person read. Every landing writes its intent first and its
 *   outcome after (the recovery record); an intent left unsettled by a crash is settled only from what the
 *   (non-symbolic) branch shows, never by touching files, and only for someone who may land in that project.
 * - Undo makes a new commit that reverts exactly the landed commit, on the branch as it is now, and lands it the same
 *   way: history is never rewritten.
 *
 * A Toolroll lock (one unsettled intent per project) keeps Toolroll's own writers apart; it can't keep an editor or
 * another git out, so the checkout is read again right before the swap, and the swap itself refuses a moved branch.
 */
import { cleanupTemporaryCheckout } from "./checkout-hold.js";
import { spawnSync } from "node:child_process";
import { processIdentity } from "./process-identity.js";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, linkSync, readSync, unlinkSync, lstatSync, openSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { Runner } from "./backend.js";
import { liveInstallOwner, ownerMode, ownerModeSetting } from "./owner-mode.js";
import { run as execRun } from "./exec.js";
import { hardenedGit, refusal } from "./teardown-git.js";
import type { Store } from "./store.js";
import { assignmentOf, resultSessionAllowed } from "./assignment.js";
import { projectCheckSet, quickVerifyKey } from "./check-levels.js";
import { recordActionWhole } from "./action-ledger.js";
import { reproveApprover, verifyApproverStanding, type VerifiedApprover } from "./principal.js";
import { asLocalOwner, localActNow, localBindingStands, localModeOn, LOCAL_OWNER_LAPSED } from "./local-owner.js";
import { publishingOf } from "./pull-request-flow.js";
import { readGit, wholeChangeBaseOf } from "./task-base.js";
import { lockCheckout } from "./git-views.js";
import { catchUpConflictOf } from "./revision-catch-up.js";
import { usesPasskeyLease, verifyBoundPhoneAction, verifyPasskeyLease, type PasskeyActionProof } from "./companion/passkey-gate.js";
import { passkeyProofDetail } from "./companion/webauthn.js";
import { deviceAccountStands, getPairedDevice } from "./companion/store.js";

export const LAND_DESTINATION = "land destination";
export const LAND_INTENT = "land intent";
export const LAND_PROVED_ACTION = "land proved";
export const LAND_SETTLED = "land settled";
/** A landing commit made for the person to bring in themselves (the destination was checked out): recorded pending,
 * then settled once its commit is kept at its ref. */
export const LAND_HANDOFF = "land handoff";
export const LAND_HANDOFF_SETTLED = "land handoff settled";
const LAND_WHEN_CLEAN_QUEUED = "land when clean queued";
const LAND_WHEN_CLEAN_CANCELLED = "land when clean cancelled";

/** Who lands: a person proved by password (or a browser session's approver), a paired phone's WebAuthn Passkey
 * (ADR 0005), or this computer's local owner acting as exactly `land-task` (the same authority as Accept on a solo install). */
export type LandAuthority =
  | { kind: "person"; who: VerifiedApprover }
  | { kind: "passkey"; who: VerifiedApprover; proof: PasskeyActionProof; /** Read right before the challenge is consumed (after the lock and the git work). */ clock: () => Date }
  | { kind: "local" };

export type LandingPlan = {
  kind: "land" | "undo";
  taskId: string; rootId: string; runId: number; receipt: string;
  /** land: the completion's digest: today's receipt, or (everyday-9 A2) the one the person accepted, for this same
   * result, before its checks were run again. Undo: the receipt field's value. */
  completion: string;
  repo: string; ref: string; branch: string;
  /** The branch's commit now (the expected old value of the swap). */
  old: string;
  /** land: the result's commit, whose exact tree lands. undo: null until the revert commit is made at the act. */
  candidate: string | null;
  /** land: the one commit it makes (everyday-9 A1): its exact id, its tree (the tree the checks ran on), its message
   * and time, the family's start the reviewed change ran from, and what it changes. Null for undo. */
  squash: Squash | null;
  /** ref: no checkout has the branch; only it moves. files: clean main checkout fast-forwards in place. handoff: legacy kept commit. */
  mode: "ref" | "files" | "handoff";
  /** handoff: the folder the command runs in. */
  handoff?: { folder: string };
  /** passed: checks passed on exactly the candidate; none: the project has no check command. Undo: none. */
  checks: "passed" | "none";
  /** The destination is Toolroll's record (true), or proposed now and recorded by the yes (false). */
  recorded: boolean;
  /** undo: the landing it reverts: `source` names it stably (`intent:<id>`, or `handoff:<id>` for a handed-off commit
   * the person brought in, before and after its reconcile). */
  reverts?: { source: string; old: string; landed: string };
  /** What the check eligibility rests on, read at the look: re-read in the transaction right before the write. */
  bindings: CheckBindings;
  /** A short pin of everything above: the yes names it, and a stale one refuses. */
  key: string;
};
export type Squash = { policy: "squash"; base: string | null; commit: string; tree: string; checkedTree: string; time: number; message: string; files: string[]; fileCount: number; added: number; removed: number };
type CheckBindings = { full: string | null; quick: string | null; setup: string | null; access: string };
/** The project's check command, quick command, setup and check access as they stand now. */
function checkBindingsOf(store: Store, repo: string): CheckBindings {
  return { full: store.liveVerifyCommand(repo)?.digest ?? null, quick: store.liveVerifyCommand(quickVerifyKey(repo))?.digest ?? null,
    setup: store.liveWorktreeSetup(repo)?.digest ?? null, access: String(store.projectCheckAccess(repo)) };
}
export type UnresolvedLanding = {
  kind: Intent["kind"];
  mode: Intent["mode"];
  intentId: number;
  taskId: string;
  runId: number;
  repo: string;
  ref: string;
  branch: string;
  old: string;
  commit: string;
  candidate: string;
  words: string;
  at: string;
};
export type LandingRead =
  | { ok: true; plan: LandingPlan }
  | { ok: true; landed: { at: string; ref: string; commit: string; mode: "files" | "ref" | "handoff";
      /** A later commit on the branch exactly reverted it (revertedOnBranch): said as the task page says it. Display only. */
      reverted?: boolean } }
  | { ok: false; reason: LandRefusal; message: string; dirtyFiles?: string[]; unresolved?: UnresolvedLanding };
type LandRefusal = "pull-requests" | "not-found" | "not-complete" | "checks" | "destination" | "moved" | "occupied" | "dirty" | "unsupported" | "git" | "busy" | "stale" | "authority" | "nothing" | "unresolved";
export type LandResult =
  | { ok: true; replayed: boolean; kind: "land" | "undo"; ref: string; branch: string; commit: string; old: string; mode: "files" | "ref" | "handoff"; warning: string | null;
      /** handoff: where the commit is kept and the exact command that brings it onto the branch (null when the folder's
       * name can't be written safely in a command; then the words say so). */
      handoff: { ref: string; command: string | null } | null }
  | { ok: false; reason: LandRefusal; message: string; dirtyFiles?: string[]; unresolved?: UnresolvedLanding };

type Options = { root: string; git?: Runner; scratch?: string };
const OID = /^[0-9a-f]{40}$/;
const refuse = (reason: LandRefusal, message: string) => ({ ok: false as const, reason, message });
const short = (oid: string) => oid.slice(0, 7);
const keyOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

/** A branch name as a destination may be: plain characters, no `..`, no part starting with a dot or `-`, never a
 * Toolroll work branch. */
export function landableBranch(name: string): boolean {
  if (name === "" || name === "HEAD" || name.startsWith("-") || name.length > 100 || !/^[A-Za-z0-9._/-]+$/.test(name)) return false;
  if (name.startsWith("toolroll/")) return false;
  return name.split("/").every(part => part !== "" && !part.startsWith(".") && !part.startsWith("-") && !part.endsWith(".lock") && !part.endsWith(".")) && !name.includes("..");
}

/** The project's main checkout's real `.git` folder, or null (a link, a pointer file, missing). */
function commonDirOf(repo: string): string | null {
  try {
    const dotgit = join(realpathSync(repo), ".git");
    const held = lstatSync(dotgit);
    return held.isDirectory() && !held.isSymbolicLink() ? realpathSync(dotgit) : null;
  } catch { return null; }
}

/** The git runner every landing call uses: hardened, bound to the project's recorded main checkout. */
function gitFor(repo: string, given?: Runner) {
  const git = hardenedGit(given ?? execRun, "build", { repo });
  return (args: readonly string[], cwd = repo, timeoutMs = 60_000) => git("git", args, { cwd, timeoutMs });
}
type Git = ReturnType<typeof gitFor>;

type LedgerRow = { id: number; at: string; actor: string; outcome: string; detail: Record<string, unknown> };
function rows(store: Store, where: string, args: (string | number)[]): LedgerRow[] {
  return store.handle.prepare(`SELECT id,at,actor,outcome,detail FROM action_ledger WHERE ${where} ORDER BY id DESC`).all(...args).flatMap(row => {
    try {
      const detail = JSON.parse(String(row["detail"] ?? "null")) as unknown;
      return detail !== null && typeof detail === "object" ? [{ id: Number(row["id"]), at: String(row["at"]), actor: String(row["actor"]), outcome: String(row["outcome"]), detail: detail as Record<string, unknown> }] : [];
    } catch { return []; }
  });
}
/** The destination Toolroll recorded for this project (its newest), or null. */
function recordedDestination(store: Store, repo: string): { ref: string; common: string } | null {
  const row = rows(store, "repo = ? AND action = ? AND source = 'request'", [repo, LAND_DESTINATION])[0];
  const ref = row?.detail["ref"], common = row?.detail["common"];
  return typeof ref === "string" && typeof common === "string" ? { ref, common } : null;
}
/** A landing's recovery record. `commit` is what the branch moves to (a squash landing's one commit, an undo's revert
 * commit, or an earlier version's fast-forwarded candidate); `candidate` the result's commit it carries (the commit itself
 * for an intent recorded before squash landing). */
type Intent = { id: number; at: string; repo: string; task: string; run: number; kind: "land" | "undo"; ref: string; old: string; commit: string; candidate: string; mode: "files" | "ref"; key: string;
  /** undo: the landing it reverts, by its stable name (`intent:<id>`, `handoff:<id>`), or an earlier version's intent id. */
  reverts: string | number | null;
  /** A handed-off commit the person brought in, recorded as landed by a reconcile: its handoff's id. */
  fromHandoff: number | null };
function intentOf(row: LedgerRow & { repo: string; task: string; run: number }): Intent | null {
  const d = row.detail;
  if (d["v"] !== 1 || typeof d["ref"] !== "string" || typeof d["old"] !== "string" || typeof d["commit"] !== "string" || !OID.test(d["old"]) || !OID.test(d["commit"])
    || (d["mode"] !== "files" && d["mode"] !== "ref") || typeof d["key"] !== "string" || (d["kind"] !== "land" && d["kind"] !== "undo")) return null;
  const candidate = typeof d["candidate"] === "string" && OID.test(d["candidate"]) ? d["candidate"] : d["commit"];
  return { id: row.id, at: row.at, repo: row.repo, task: row.task, run: row.run, kind: d["kind"], ref: d["ref"], old: d["old"], commit: d["commit"], candidate, mode: d["mode"], key: d["key"],
    reverts: typeof d["reverts"] === "number" || typeof d["reverts"] === "string" ? d["reverts"] : null, fromHandoff: typeof d["fromHandoff"] === "number" ? d["fromHandoff"] : null };
}
function intents(store: Store, where: string, args: (string | number)[]): Intent[] {
  return store.handle.prepare(`SELECT id,at,actor,outcome,detail,repo,task_id,run_id FROM action_ledger WHERE ${where} AND action = ? ORDER BY id DESC`).all(...args, LAND_INTENT).flatMap(row => {
    try {
      const detail = JSON.parse(String(row["detail"] ?? "null")) as Record<string, unknown>;
      const one = intentOf({ id: Number(row["id"]), at: String(row["at"]), actor: String(row["actor"]), outcome: String(row["outcome"]), detail,
        repo: String(row["repo"]), task: String(row["task_id"]), run: Number(row["run_id"]) });
      return one === null ? [] : [one];
    } catch { return []; }
  });
}
/** How an intent settled (its newest settle row), or null while unsettled. */
function settledOf(store: Store, intent: number): { outcome: string; at: string; detail: Record<string, unknown> } | null {
  const row = rows(store, "action = ? AND outcome LIKE ?", [LAND_SETTLED, `${intent}:%`])[0];
  return row === undefined ? null : { outcome: row.outcome.slice(String(intent).length + 1), at: row.at, detail: row.detail };
}
/** The landing a task's result has, settled as landed (newest), and whether it was undone since. */
export function landingOf(store: Store, rootId: string): { intent: Intent; at: string; undone: boolean } | null {
  const all = intents(store, "task_id = ?", [rootId]);
  const landed = all.find(one => one.kind === "land" && settledOf(store, one.id)?.outcome.startsWith("landed") === true);
  if (landed === undefined) return null;
  const name = landed.fromHandoff !== null ? `handoff:${landed.fromHandoff}` : `intent:${landed.id}`;
  const undone = all.some(one => one.kind === "undo" && (one.reverts === name || one.reverts === landed.id) && settledOf(store, one.id)?.outcome.startsWith("landed") === true);
  return { intent: landed, at: settledOf(store, landed.id)!.at, undone };
}

/** Whether a tree can land without a Git filter, a submodule or an encoding Toolroll won't run. */
async function treeProblem(git: Git, commit: string): Promise<string | null> {
  const listed = await git(["ls-tree", "-r", "-z", "--full-tree", commit]);
  if (listed.code !== 0) return "its files couldn't be read";
  for (const entry of listed.stdout.split("\0")) {
    if (entry === "") continue;
    const match = /^(\d{6}) (\w+) ([0-9a-f]{40})\t(.*)$/s.exec(entry);
    if (match === null) return "its files couldn't be read";
    const [, mode, , oid, path] = match;
    if (mode === "160000") return "it holds a submodule";
    if (path === ".gitattributes" || path!.endsWith("/.gitattributes")) {
      const blob = await git(["cat-file", "blob", oid!]);
      if (blob.code !== 0) return "its .gitattributes couldn't be read";
      if (/\b(filter|working-tree-encoding)\s*=/.test(blob.stdout) || /(^|\s)filter(\s|$)/m.test(blob.stdout)) return "its files use a Git filter (like Git LFS) or an encoding";
    }
    if (path === ".gitmodules") return "it holds a submodule";
  }
  return null;
}

/** The checkouts of this repository standing on `ref`, as real paths. */
async function checkoutsOn(git: Git, ref: string): Promise<string[] | null> {
  const listed = await git(["worktree", "list", "--porcelain", "-z"]);
  if (listed.code !== 0) return null;
  const found: string[] = [];
  let path: string | null = null;
  for (const line of listed.stdout.split("\0")) {
    if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
    else if (line === `branch ${ref}` && path !== null) { try { found.push(realpathSync(path)); } catch { found.push(path); } }
  }
  return found;
}

/** Uncommitted / untracked file paths in the main checkout, read through hardened git (`status --porcelain=v1 -z`). */
const IN_PROGRESS_GIT_OPS: readonly (readonly [string, string])[] = [
  ["MERGE_HEAD", "merge in progress"],
  ["REBASE_HEAD", "rebase in progress"],
  ["rebase-merge", "rebase in progress"],
  ["rebase-apply", "rebase in progress"],
  ["CHERRY_PICK_HEAD", "cherry-pick in progress"],
  ["REVERT_HEAD", "revert in progress"],
  ["BISECT_LOG", "bisect in progress"],
];

async function inProgressOpsOf(git: Git, repo: string): Promise<{ ok: true; ops: string[] } | { ok: false }> {
  const gitDir = await git(["rev-parse", "--git-dir"]);
  if (gitDir.code !== 0 || gitDir.stdout.trim() === "") return { ok: false };
  const resolvedGitDir = isAbsolute(gitDir.stdout.trim()) ? gitDir.stdout.trim() : join(repo, gitDir.stdout.trim());
  const ops: string[] = [];
  for (const [marker, label] of IN_PROGRESS_GIT_OPS) {
    if (existsSync(join(resolvedGitDir, marker)) && !ops.includes(label)) ops.push(label);
  }
  return { ok: true, ops };
}

async function dirtyFilesOf(git: Git, repo: string): Promise<{ ok: true; files: string[]; ops: string[] } | { ok: false }> {
  const status = await git(["status", "--porcelain=v1", "-z", "--untracked-files=normal"]);
  if (status.code !== 0) return { ok: false };
  const parts = status.stdout.split("\0");
  const files: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const entry = parts[i]!;
    if (entry === "") continue;
    if (entry.length < 4) continue;
    const x = entry[0]!, y = entry[1]!;
    const path = entry.slice(3);
    if (path !== "") files.push(path);
    if ((x === "R" || x === "C" || y === "R" || y === "C") && i + 1 < parts.length) i += 1;
  }
  const ops = await inProgressOpsOf(git, repo);
  if (!ops.ok) return { ok: false };
  for (const label of ops.ops) if (!files.includes(label)) files.push(label);
  return { ok: true, files, ops: ops.ops };
}

type InPlaceGitState = {
  refSymbolic: boolean;
  refReadable: boolean;
  refAt: string | null;
  headSym: string | null;
  headAt: string | null;
  checkouts: string[] | null;
  repoReal: string;
  indexMatchesOld: boolean;
  indexMatchesCommit: boolean;
  worktreeMatchesCommit: boolean;
  dirtyFiles: string[] | null;
  inProgressOps: string[] | null;
};

const gitBusy = { ok: false, reason: "busy", message: "Git is busy in this project folder. Try again in a moment." } as const;
const activeLocks = new Set<string>();

// Windows has no flock, and a small container may have no Perl. There, SQLite's lock keeps other processes out (locked),
// and HEAD.lock rests on git's own rules.
const PERL = "/usr/bin/perl";
const hasFlock = () => process.platform !== "win32" && existsSync(PERL);

// flock follows the open file description inherited by Perl. Node keeps it until close or process death,
// even when another process immediately takes the same PID. No checkout path or command goes to Perl.
function tryLock(fd: number): boolean {
  if (!hasFlock()) return true;
  return spawnSync(PERL, ["-T", "-e", "flock(STDIN, 6) or exit 1"], {
    cwd: "/", env: {}, stdio: [fd, "ignore", "ignore"],
  }).status === 0;
}

function headBusy(common: string): boolean {
  try { return lstatSync(join(common, "HEAD.lock"), { throwIfNoEntry: false }) !== undefined; }
  catch { return true; }
}

function sameFile(path: string, held: { dev: bigint; ino: bigint }): boolean {
  const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return file?.dev === held.dev && file.ino === held.ino;
}

function lockMark(fd: number): string {
  const bytes = Buffer.alloc(81);
  return bytes.toString("utf8", 0, readSync(fd, bytes, 0, bytes.length, 0));
}

// Publish an already marked and locked inode exclusively. A crash can never leave an empty HEAD.lock.
// Keep a second name as proof of ownership: a copied marker on a different file is not ours.
export async function withHeadLock<T>(gitDir: string, action: () => Promise<T>): Promise<T | null> {
  const path = join(gitDir, "HEAD.lock"), owner = randomUUID(), witness = join(gitDir, "toolroll-land-" + owner);
  let fd: number;
  try { fd = openSync(witness, "wx+", 0o600); } catch { return null; }
  const mark = "toolroll-land " + process.pid + " " + owner + "\n";
  activeLocks.add(owner);
  try {
    const held = fstatSync(fd, { bigint: true });
    try {
      if (!tryLock(fd)) return null;
      writeFileSync(fd, mark);
      try { linkSync(witness, path); } catch { return null; }
      if (!sameFile(path, held) || lockMark(fd) !== mark) return null;
      return await action();
    } finally {
      if (lockMark(fd) === mark && sameFile(path, held)) unlinkSync(path);
      if (sameFile(witness, held)) unlinkSync(witness);
    }
  } finally { activeLocks.delete(owner); closeSync(fd); }
}

/** Without flock: whether another live process may still hold this lock. A landing holds it for a few bounded git calls,
 * so one older than that is a leftover whose process number was taken again. */
function mayBeHeld(pid: number, since: bigint): boolean {
  if (hasFlock() || pid === process.pid) return false;
  if (Date.now() - Number(since / 1_000_000n) > 15 * 60_000) return false; // wall-clock: compared with the lock file's own time on the disk
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

export function releaseLeftoverHeadLock(gitDir: string): void {
  const path = join(gitDir, "HEAD.lock");
  let fd: number | undefined;
  try {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return;
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const held = fstatSync(fd, { bigint: true });
    if (!held.isFile() || held.size > 80n) return;
    const mark = lockMark(fd);
    const match = /^toolroll-land ([1-9]\d{0,9})(?: ([a-f0-9-]{36}))?\n$/.exec(mark);
    if (!match || Number(match[1]) > 2147483647) return;
    const owner = match[2], witness = owner && join(gitDir, "toolroll-land-" + owner);
    if (owner && witness) {
      if (activeLocks.has(owner) || mayBeHeld(Number(match[1]), held.mtimeNs) || !tryLock(fd) || !sameFile(witness, held)) return;
    } else {
      // Legacy markers predate flock. A newer process start proves reuse even if this PID is now privileged.
      const pid = Number(match[1]);
      let absent = false;
      try { process.kill(pid, 0); }
      catch (error) { absent = (error as NodeJS.ErrnoException).code === "ESRCH"; }
      if (!absent && (hasFlock() || mayBeHeld(pid, held.mtimeNs))) {
        const start = /^darwin:[0-9a-f-]{36}:(\d+):(\d+)$/.exec(processIdentity(pid) ?? "");
        if (!start || held.ctimeNs >= BigInt(start[1]!) * 1_000_000_000n + BigInt(start[2]!) * 1_000n) return;
      }
      if (!tryLock(fd)) return;
    }
    if (lockMark(fd) !== mark || !sameFile(path, held)) return;
    unlinkSync(path);
    if (witness && sameFile(witness, held)) unlinkSync(witness);
  } catch { /* An unreadable or replaced lock stays put. */ }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** Reconcile exact ref, HEAD, checkouts, index and working tree for in-place landing & crash recovery. */
async function inspectInPlaceState(git: Git, project: { repo: string; common: string }, ref: string, old: string, commit: string): Promise<InPlaceGitState> {
  const symbolic = await git(["symbolic-ref", "-q", ref]);
  const refSymbolic = symbolic.code === 0;
  const refReadable = symbolic.code === 1;
  const atRead = await git(["rev-parse", "--verify", "-q", `${ref}^{commit}`]);
  const refAt = atRead.code === 0 && OID.test(atRead.stdout.trim()) ? atRead.stdout.trim() : null;
  const headSymRead = await git(["symbolic-ref", "-q", "HEAD"]);
  const headSym = headSymRead.code === 0 ? headSymRead.stdout.trim() : null;
  const headAtRead = await git(["rev-parse", "--verify", "-q", "HEAD^{commit}"]);
  const headAt = headAtRead.code === 0 && OID.test(headAtRead.stdout.trim()) ? headAtRead.stdout.trim() : null;
  const checkouts = await checkoutsOn(git, ref);
  let repoReal = project.repo;
  try { repoReal = realpathSync(project.repo); } catch { /* compared as recorded */ }
  const indexMatchesOld = (await git(["diff-index", "--cached", "--quiet", old])).code === 0;
  const indexMatchesCommit = (await git(["diff-index", "--cached", "--quiet", commit])).code === 0;
  const worktreeMatchesCommit = (await git(["diff-index", "--quiet", commit])).code === 0;
  const dirty = await dirtyFilesOf(git, project.repo);
  const ops = dirty.ok ? dirty : await inProgressOpsOf(git, project.repo);
  return {
    refSymbolic,
    refReadable,
    refAt,
    headSym,
    headAt,
    checkouts,
    repoReal,
    indexMatchesOld,
    indexMatchesCommit,
    worktreeMatchesCommit,
    dirtyFiles: dirty.ok ? dirty.files : null,
    inProgressOps: ops.ok ? ops.ops : null,
  };
}

function isProvenInPlaceLanded(state: InPlaceGitState, ref: string, commit: string): boolean {
  return !state.refSymbolic
    && state.refReadable
    && state.refAt === commit
    && state.headSym === ref
    && state.headAt === commit
    && state.checkouts !== null
    && state.checkouts.length === 1
    && state.checkouts[0] === state.repoReal
    && state.indexMatchesCommit
    && state.worktreeMatchesCommit
    && state.inProgressOps !== null
    && state.inProgressOps.length === 0;
}

function stateSummaryOf(state: InPlaceGitState): Record<string, unknown> {
  return {
    refSymbolic: state.refSymbolic,
    refAt: state.refAt,
    headSym: state.headSym,
    headAt: state.headAt,
    indexMatchesOld: state.indexMatchesOld,
    indexMatchesCommit: state.indexMatchesCommit,
    worktreeMatchesCommit: state.worktreeMatchesCommit,
    dirtyCount: state.dirtyFiles?.length ?? null,
    inProgressOps: state.inProgressOps,
  };
}

function toUnresolved(intent: Intent, settled: { outcome: string; at: string; detail: Record<string, unknown> }): UnresolvedLanding {
  const words = typeof settled.detail["words"] === "string" && settled.detail["words"].trim() !== ""
    ? settled.detail["words"]
    : `An earlier landing on ${intent.ref.replace(/^refs\/heads\//, "")} stopped partway through. Choose how to resolve it below.`;
  return {
    intentId: intent.id,
    kind: intent.kind,
    mode: intent.mode,
    taskId: intent.task,
    runId: intent.run,
    repo: intent.repo,
    ref: intent.ref,
    branch: intent.ref.replace(/^refs\/heads\//, ""),
    old: intent.old,
    commit: intent.commit,
    candidate: intent.candidate,
    words,
    at: settled.at,
  };
}

/** The newest unresolved landing intent in `repo`, or null when every intent settled cleanly. */
function unresolvedLandingForRepo(store: Store, repo: string): UnresolvedLanding | null {
  for (const intent of intents(store, "repo = ?", [repo])) {
    const settled = settledOf(store, intent.id);
    if (settled?.outcome === "unresolved") return toUnresolved(intent, settled);
  }
  return null;
}

function unfinished(store: Store, repo: string, root?: string): boolean {
  // A later settled intent must not hide an earlier unfinished one. The repo and task ledgers are indexed.
  const row = store.handle.prepare(`SELECT 1 FROM action_ledger i
    WHERE i.repo = ? AND i.action = ? ${root === undefined ? "" : "AND i.task_id = ?"}
      AND COALESCE((SELECT s.outcome FROM action_ledger s
        WHERE s.task_id = i.task_id AND s.repo = i.repo AND s.action = ? AND s.id > i.id
          AND s.outcome LIKE i.id || ':%' ORDER BY s.id DESC LIMIT 1), '')
        ${root === undefined ? "= ''" : "IN ('', i.id || ':unresolved')"}
    LIMIT 1`).get(repo, LAND_INTENT, ...(root === undefined ? [] : [root]), LAND_SETTLED);
  return row !== undefined;
}

/** Whether a landing waits for its next look: this task's own (one a person must resolve counts too), or any in the project. */
export function needsLandingReview(store: Store, repo: string, root?: string): boolean {
  return unfinished(store, repo, root);
}

/** The newest unresolved landing intent for `rootId`, or null. */
export function unresolvedLandingOf(store: Store, rootId: string): UnresolvedLanding | null {
  for (const intent of intents(store, "task_id = ?", [rootId])) {
    const settled = settledOf(store, intent.id);
    if (settled?.outcome === "unresolved") return toUnresolved(intent, settled);
  }
  return null;
}

/** Files the update would write whose local edits status can't see (assume-unchanged, skip-worktree). A marked file it
 * doesn't touch is left alone, and so is one a sparse checkout keeps off the disk: git doesn't write that one. */
async function uncheckedFiles(git: Git, repo: string, from: string, to: string) {
  const failed = () => refuse("git", "Couldn’t check the files in your project folder.");
  const tracked = await git(["ls-files", "-v", "-z"]);
  if (tracked.code !== 0) return failed();
  const marked = tracked.stdout.split("\0").filter(row => /^[a-zS] /.test(row));
  if (marked.length === 0) return null;
  const changed = await git(["diff", "--name-only", "--no-renames", "-z", from, to]);
  // A name that isn't plain text can't be compared exactly, so nothing is written.
  if (changed.code !== 0 || changed.stdout.includes("\uFFFD")) return failed();
  const writes = new Set(changed.stdout.split("\0"));
  const sparse = (await git(["config", "--type=bool", "--get", "core.sparseCheckout"])).stdout.trim() === "true";
  const offDisk = (row: string) => {
    if (!sparse || row[0] !== "S") return false;
    try { return lstatSync(join(repo, row.slice(2)), { throwIfNoEntry: false }) === undefined; } catch { return false; }
  };
  const files = marked.filter(row => writes.has(row.slice(2)) && !offDisk(row)).map(row => row.slice(2));
  return files.length ? { ...refuse("dirty", "Git skips checking " + files.slice(0, 5).map(shownName).join(", ") + ". Check those files before trying again."), dirtyFiles: files } : null;
}

/** Files Git doesn't track where the update would write: Git replaces an ignored one without asking, so they are named
 * and nothing is written. A tracked file the update itself moves or removes is not in the way. */
export async function untrackedInTheWay(git: Git, repo: string, from: string, to: string) {
  const failed = () => refuse("git", "Couldn’t check the files in your project folder.");
  const read = await git(["diff", "--name-status", "--no-renames", "--diff-filter=AD", "-z", from, to]);
  // A name that isn't plain text can't be looked up exactly, so nothing is written.
  if (read.code !== 0 || read.stdout.includes("\uFFFD")) return failed();
  const added: string[] = [], removed: string[] = [], listed = read.stdout.split("\0");
  for (let at = 0; at + 1 < listed.length; at += 2) (listed[at] === "A" ? added : removed).push(listed[at + 1]!);
  const at = (path: string) => {
    try { return lstatSync(join(repo, path)); }
    catch (error) { const code = (error as NodeJS.ErrnoException).code; if (code === "ENOENT" || code === "ENOTDIR") return null; throw error; }
  };
  const fold = (path: string) => path.normalize("NFC").toLowerCase();
  const leaving = new Map<string, string[]>();
  for (const path of removed) leaving.set(fold(path), [...(leaving.get(fold(path)) ?? []), path]);
  // The same file by another spelling (a case-only rename) is still the tracked one.
  const isLeaving = (path: string, there: { dev: number; ino: number }) =>
    (leaving.get(fold(path)) ?? []).some(name => { const was = at(name); return was !== null && was.dev === there.dev && was.ino === there.ino; });
  /** The first file under a folder the update replaces that would go with it, read from the disk itself. */
  const lost = (folder: string): string | null => {
    for (const entry of readdirSync(join(repo, folder), { encoding: "utf8" })) {
      const path = `${folder}/${entry}`, there = at(path);
      if (there === null) return path;
      const inside = there.isDirectory() ? lost(path) : isLeaving(path, there) ? null : path;
      if (inside !== null) return inside;
    }
    return null;
  };
  const found = new Set<string>(), seen = new Set<string>();
  try {
    for (const path of added) {
      const parts = path.split("/");
      for (let depth = 1; depth <= parts.length; depth += 1) {
        const one = parts.slice(0, depth).join("/");
        if (seen.has(one)) continue;
        seen.add(one);
        const there = at(one);
        if (there === null) break;
        if (there.isDirectory()) {
          if (depth < parts.length) continue;
          const first = lost(one);
          if (first !== null) found.add(first);
          continue;
        }
        if (!isLeaving(one, there)) found.add(one);
      }
    }
  } catch { return failed(); }
  if (found.size === 0) return null;
  const files = [...found], more = files.length > 5 ? ` and ${files.length - 5} more` : "";
  return { ...refuse("dirty", `This work adds ${files.slice(0, 5).map(shownName).join(", ")}${more}, but your project folder already has that outside Git. Move or rename it, then try again.`), dirtyFiles: files };
}

function dirtyRefuse(branch: string, files: string[], phone = false): { ok: false; reason: "dirty"; message: string; dirtyFiles: string[] } {
  const shown = files.slice(0, 5).map(shownName).join(", ");
  const extra = files.length > 5 ? ` and ${files.length - 5} more` : "";
  return {
    ok: false,
    reason: "dirty",
    message: phone ? "Your project folder has changes in " + shown + extra + ". Try again when the folder is clean." : `${branch} is checked out with uncommitted changes in ${shown}${extra}. Choose "Land when clean" or "Open PR".`,
    dirtyFiles: files,
  };
}

/** Where the destination stands now. `old`, when given, is the commit it must be at. */
type Place =
  | { kind: "problem"; reason: LandRefusal; message: string }
  | { kind: "free" }
  | { kind: "folder"; dirty: string[] };

/** Where `ref` stands: symbolic, moved from `old`, unreadable, or checked out in any folder but the project's own is a
 * problem (the last refused with no command to run there: that checkout's git config and hooks are its own); else free
 * (checked out nowhere) or folder (checked out in the project folder, with its dirty file list). */
async function placeOf(git: Git, project: { repo: string; common: string }, ref: string, old: string | null): Promise<Place> {
  const branch = ref.slice("refs/heads/".length);
  const symbolic = await git(["symbolic-ref", "-q", ref]);
  if (symbolic.code === 0) return { kind: "problem", reason: "destination", message: `${branch} points at another branch (${symbolic.stdout.trim().replace(/^refs\/heads\//, "")}), so Toolroll won't move it. Land it with git yourself.` };
  if (symbolic.code !== 1) return { kind: "problem", reason: "git", message: `Toolroll couldn't read ${branch}.` };
  if (old !== null) {
    const read = await git(["rev-parse", "--verify", "-q", `${ref}^{commit}`]);
    if (read.code !== 0 || read.stdout.trim() !== old) return { kind: "problem", reason: "moved", message: `${branch} moved since you looked. Look again, then land it.` };
  }
  const on = await checkoutsOn(git, ref);
  if (on === null) return { kind: "problem", reason: "git", message: "Toolroll couldn't list this project's checkouts." };
  if (on.length === 0) return { kind: "free" };
  let repoReal = project.repo;
  try { repoReal = realpathSync(project.repo); } catch { /* compared as recorded */ }
  if (on.length !== 1 || on[0] !== repoReal) return { kind: "problem", reason: "occupied", message: `${branch} is checked out in another folder, so Toolroll won't move it or suggest a command to run there. Switch that folder to another branch, then land it.` };
  const dirty = await dirtyFilesOf(git, project.repo);
  if (!dirty.ok) return { kind: "problem", reason: "git", message: "Toolroll couldn't check whether your project folder has uncommitted changes." };
  return { kind: "folder", dirty: dirty.files };
}

/** Where a task's landing commit is kept: refs/toolroll/land/<task>/<commit>, the id made ref-safe. One ref per distinct
 * commit, so a later handoff (other words, another destination) never displaces an earlier kept one. */
function handoffRefOf(taskId: string, commit: string): string {
  const safe = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(taskId) && !taskId.includes("..") && !taskId.endsWith(".lock") && !taskId.endsWith(".") ? taskId
    : createHash("sha256").update(taskId).digest("hex").slice(0, 16);
  return `refs/toolroll/land/${safe}/${oidOrThrow(commit)}`;
}

/** The project's main checkout, as Toolroll recorded it, with its repository folder. */
function projectOf(store: Store, repo: string | null): { repo: string; common: string } | null {
  if (repo === null || !store.knownRepos().includes(repo)) return null;
  const common = commonDirOf(repo);
  return common === null ? null : { repo, common };
}

/** Whether this project's work goes through pull requests (any publication grant at all, read fail-closed): then local
 * landing would put work on its branch around that road and its checks, so it never lands or undoes here. */
export function publishesThroughPullRequests(store: Store, repo: string): boolean {
  try { return publishingOf(store, repo).on || store.publicationGrantFor(repo) !== null; } catch { return true; }
}
export const PULL_REQUESTS_INSTEAD = "This project publishes through pull requests; open one from the task instead.";

const ALREADY_MSG = (ref: string, commit: string) => `Already on ${ref.replace(/^refs\/heads\//, "")} (${short(commit)}).`;
/** Work behind its destination (stranger 17): a send back is the way on, because Toolroll merges the destination's
 * current commit into the revision before its agent starts (revision-catch-up.ts). */
const MOVED_MSG = (branch: string, old: string) => `${branch} moved on since this work started (it's at ${short(old)} now). `
  + `Send it back: Toolroll builds it again on the current ${branch} with this work merged in, and its checks run on both together.`;
/** Work whose last catch-up conflicted with exactly the destination's commit now: another send back would conflict
 * again, so the words say how to bring the two together by hand. */
const CONFLICT_MSG = (branch: string, old: string, files: readonly string[], candidate: string) => {
  const named = files.slice(0, 3).map(one => shownName(one)).join(", ");
  return `${branch} moved on since this work started (it's at ${short(old)} now), and its newer changes conflict with this work${named === "" ? "" : ` in ${named}${files.length > 3 ? ", …" : ""}`}. `
    + `Toolroll can't merge them by itself. To land it, merge ${short(candidate)} into ${branch} yourself and resolve the conflicts, or file a new task on the current ${branch}.`;
};

/** The branch a project's work lands on, as Land reads it with no --into and as a send back merges it in
 * (revision-catch-up.ts), for every surface that says how far behind it work is: its recorded destination when that is
 * this project's own repository, else `fallback` (the branch the project folder stands on). From Toolroll's records. */
export function landingBranchOf<T extends string | null>(store: Store, repo: string, fallback: T): string | T {
  const recorded = recordedDestination(store, repo);
  return recorded !== null && recorded.common === commonDirOf(repo) ? recorded.ref.slice("refs/heads/".length) : fallback;
}

/**
 * What landing this task's accepted result would do, read now; nothing is written. `into` names another branch than
 * the recorded (or proposed) one; the yes then records it.
 */
export async function readLanding(store: Store, taskId: string, access: { repos: readonly string[] | null }, now: Date, options: Options & { into?: string; undo?: boolean; phoneReview?: boolean }): Promise<LandingRead> {
  const assignment = assignmentOf(store, taskId, now, { principal: "operator", repos: access.repos, includeUnplaced: false }, options.root);
  if (assignment === null) return refuse("not-found", `No task \`${taskId}\` in your projects.`);
  if (assignment.repo !== null && publishesThroughPullRequests(store, assignment.repo)) return refuse("pull-requests", PULL_REQUESTS_INSTEAD);
  const project = projectOf(store, assignment.repo);
  if (project === null) return refuse("destination", "This task's project isn't a local Git folder Toolroll can land in.");
  if (headBusy(project.common)) return gitBusy;
  const preview = () => previewLanding(store, assignment, project, now, options);
  if (!unfinished(store, project.repo)) return preview();
  // A read cannot settle a crash. It can still preview the same untouched branch before an authorized retry.
  return locked(project.repo, async () => {
    const pending = intents(store, "repo = ?", [project.repo]).filter(one => settledOf(store, one.id) === null);
    if (!pending.length || pending.some(one => one.mode !== "ref" || one.task !== assignment.rootId)) return gitBusy;
    const read = await preview();
    if (!read.ok || !("plan" in read) || headBusy(project.common)) return gitBusy;
    return pending.every(one => one.ref === read.plan.ref && one.old === read.plan.old) ? read : gitBusy;
  });
}

async function previewLanding(store: Store, assignment: NonNullable<ReturnType<typeof assignmentOf>>,
  project: { repo: string; common: string }, now: Date, options: Options & { into?: string; undo?: boolean; phoneReview?: boolean }): Promise<LandingRead> {
  const unresolved = unresolvedLandingForRepo(store, project.repo);
  if (unresolved !== null) return { ok: false, reason: "unresolved", message: unresolved.words, unresolved };
  const git = gitFor(project.repo, options.git);
  if (options.undo === true) return readUndo(store, assignment.rootId, project, git, options);
  const receipt = assignment.receipt;
  if (assignment.state !== "complete" || assignment.completion === null || receipt === null) return refuse("not-complete", "Accept it first: only accepted work lands.");
  // A completion is history (everyday-9 A2): accepted, then its checks run again or their command changed, it stays
  // Complete under the digest the person accepted, for this same result (the same build, commit and scope). It lands
  // only on checks that pass on its exact commit now (below); a later failure blocks it, with the reason.
  const later = assignment.completion.digest !== receipt.digest;
  if (later && assignment.completion.historical !== true) return refuse("checks", "This result changed since you accepted it. Look at it again, then land it.");
  const candidate = receipt.head;
  if (candidate === null || !OID.test(candidate) || receipt.completionKind === "research-report") return refuse("nothing", "This result has no commit to land.");
  const landed = landingOf(store, assignment.rootId);
  if (landed !== null && !landed.undone && landed.intent.candidate === candidate) {
    const reverted = landedStanding(store, assignment.rootId, readGit)?.reverted === true;
    return { ok: true, landed: { at: landed.at, ref: landed.intent.ref, commit: landed.intent.commit, mode: landed.intent.mode, ...(reverted ? { reverted } : {}) } };
  }
  // Exactly checked: the sealed receipt's check passed on this commit (verification-evidence.ts binds it to the head), or
  // the project has no check command at all.
  const checks = receipt.checks.status === "passed" ? "passed" as const : !projectCheckSet(store, project.repo) && receipt.checks.status === "not-run" ? "none" as const : null;
  if (checks === null) {
    if (receipt.checks.status === "failed") return refuse("checks", later ? `Its checks failed when they ran again after you accepted it (${receipt.checks.detail.replace(/\.$/, "")}). It stays Complete; it can't land until they pass on its exact commit.`
      : "Its checks failed. Only work whose checks passed on its exact commit lands.");
    return refuse("checks", later ? "Its checks changed since you accepted it and haven't run on its exact commit since. Run checks (it stays Complete), then land it."
      : "Its checks haven't passed on its exact commit. Run checks, then land it.");
  }
  const destination = await destinationOf(store, project, git, options.into);
  if (!destination.ok) return destination;
  // The family's start the reviewed change ran from (task-base.ts), from Toolroll's run record: bound, for the record.
  const run = store.getRun(receipt.runId);
  const base = run === null || run.branch === null ? null : wholeChangeBaseOf(store, run.taskRef, run.branch) ?? run.baseRevision;
  const read = await planFor(git, project, destination, { kind: "land", taskId: receipt.taskId, rootId: assignment.rootId, runId: receipt.runId, receipt: receipt.digest, completion: assignment.completion.digest, candidate, checks,
    bindings: checkBindingsOf(store, project.repo) }, { base, message: squashMessage(store.getTask(receipt.taskId)?.title ?? null, receipt.taskId),
    // The commit's time is the completion's own (recorded, so the same inputs always make the same commit).
    time: Math.max(0, Math.floor(Date.parse(assignment.completion.at) / 1000) || 0),
    handedOff: handoffsOf(store, project.repo, assignment.rootId).filter(one => one.candidate === candidate).map(one => one.commit) }, options.phoneReview === true ? "phone" : ownerMode(store, now) === "fast");
  if (read.ok && "plan" in read && read.plan.mode === "files") {
    const problem = await uncheckedFiles(git, project.repo, read.plan.old, candidate);
    if (problem) return problem;
  }
  // Already there, and a later commit exactly reverted it: said as the task page says it (everyday-9 E1). Display only:
  // it stays a refusal, and recognising the revert never makes the work landable again.
  if (!read.ok && read.reason === "nothing") {
    const seen = recognisedOnBranch(store, project.repo, assignment.rootId, candidate, readGit);
    if (seen !== null && seen.reverted) return refuse("nothing", `${seen.words}.`);
  }
  // Behind its destination after a catch-up that conflicted with exactly the commit it's at now: said so, instead of
  // advising a send back that would conflict again. Display only: it stays the same refusal.
  if (!read.ok && read.reason === "moved") {
    const now = await git(["rev-parse", "--verify", "-q", `${destination.ref}^{commit}`]);
    const old = now.stdout.trim();
    const files = now.code === 0 && OID.test(old) ? catchUpConflictOf(store, receipt.taskId, old) : null;
    if (files !== null) return refuse("moved", CONFLICT_MSG(destination.ref.slice("refs/heads/".length), old, files, candidate));
  }
  return read;
}

/** A recorded landing's words for a refusal or a CLI line: "Landed on main (abc1234)", with the later exact revert when
 * one is proved ("· a later commit reverted it"), as the task page says it. */
export function landedLine(landed: { ref: string; commit: string; reverted?: boolean }): string {
  return `Landed on ${landed.ref.replace(/^refs\/heads\//, "")} (${short(landed.commit)})${landed.reverted === true ? " · a later commit reverted it" : ""}.`;
}

async function destinationOf(store: Store, project: { repo: string; common: string }, git: Git, into: string | undefined): Promise<{ ok: true; ref: string; recorded: boolean } | { ok: false; reason: LandRefusal; message: string }> {
  const recorded = recordedDestination(store, project.repo);
  if (into !== undefined) {
    if (!landableBranch(into)) return refuse("destination", `\`${into}\` isn't a branch Toolroll can land on.`);
    const ref = `refs/heads/${into}`;
    return { ok: true, ref, recorded: recorded?.ref === ref && recorded.common === project.common };
  }
  if (recorded !== null && recorded.common === project.common) return { ok: true, ref: recorded.ref, recorded: true };
  // Nothing recorded: propose the branch the project's folder stands on. It is only a proposal: the person sees it, and
  // their yes records exactly it.
  const head = await git(["symbolic-ref", "-q", "HEAD"]);
  // Git says "not on a branch" with a 1 and no words. Anything else is a read that failed, and says nothing of a branch.
  if (head.code !== 0 && (head.code !== 1 || head.timedOut || head.notFound)) {
    const why = refusal(head);
    return refuse("git", `Toolroll couldn't read which branch your project folder is on${why === null ? "" : `: ${why}`}.`);
  }
  const ref = head.stdout.trim();
  if (head.code !== 0 || !ref.startsWith("refs/heads/") || !landableBranch(ref.slice("refs/heads/".length))) {
    return refuse("destination", "Your project folder isn't on a branch Toolroll can land on. Name one: --into <branch>.");
  }
  return { ok: true, ref, recorded: false };
}

const UNSAFE_MESSAGE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]+/g;
/** The one landed commit's message: "<task title> (Toolroll task <id>)", one plain line. */
function squashMessage(title: string | null, taskId: string): string {
  // Every character that could restyle or reorder what a terminal shows (UNSAFE_SHOWN, the backslash aside) becomes a
  // space, so `git log` in the person's terminal is as safe as the yes.
  const plain = (text: string) => text.replace(UNSAFE_MESSAGE, " ").replace(/\s+/g, " ").trim();
  const line = plain(title ?? "").slice(0, 200), id = plain(taskId).slice(0, 100);
  return line === "" ? `Toolroll task ${id}` : `${line} (Toolroll task ${id})`;
}

/** What landing `candidate` on `old` changes, file by file: names, count and lines added and removed. */
async function changesOf(git: Git, old: string, candidate: string): Promise<Pick<Squash, "files" | "fileCount" | "added" | "removed"> | null> {
  const stat = await git(["diff", "--numstat", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", old, candidate]);
  if (stat.code !== 0) return null;
  const files: string[] = [];
  let added = 0, removed = 0;
  for (const entry of stat.stdout.split("\0")) {
    const match = /^(\d+|-)\t(\d+|-)\t(.+)$/s.exec(entry);
    if (match === null) continue;
    added += match[1] === "-" ? 0 : Number(match[1]);
    removed += match[2] === "-" ? 0 : Number(match[2]);
    files.push(match[3]!);
  }
  return { files: files.slice(0, 20), fileCount: files.length, added, removed };
}

async function planFor(git: Git, project: { repo: string; common: string }, destination: { ref: string; recorded: boolean },
  fixed: Pick<LandingPlan, "kind" | "taskId" | "rootId" | "runId" | "receipt" | "completion" | "candidate" | "checks" | "reverts" | "bindings">,
  squashing: { base: string | null; message: string; time: number; handedOff: readonly string[] } | null = null,
  inPlace: boolean | "phone" = false): Promise<LandingRead> {
  const { ref } = destination;
  const branch = ref.slice("refs/heads/".length);
  const read = await git(["rev-parse", "--verify", "-q", `${ref}^{commit}`]);
  const old = read.stdout.trim();
  if (read.code !== 0 || !OID.test(old)) return refuse("destination", `There's no branch \`${branch}\` in this project.`);
  if (fixed.candidate !== null) {
    if (old === fixed.candidate) return refuse("nothing", ALREADY_MSG(ref, old));
    const type = await git(["cat-file", "-t", fixed.candidate]);
    if (type.code !== 0 || type.stdout.trim() !== "commit") return refuse("git", `This result's commit ${short(fixed.candidate)} is no longer in the project.`);
    // Already there (everyday-9 A3): the person merged it themselves, or brought in the landing commit Toolroll handed
    // them. Nothing more lands.
    for (const landed of [fixed.candidate, ...(squashing?.handedOff ?? [])]) {
      if ((await git(["merge-base", "--is-ancestor", landed, old])).code === 0) return refuse("nothing", ALREADY_MSG(ref, landed));
    }
    const ancestor = await git(["merge-base", "--is-ancestor", old, fixed.candidate]);
    if (ancestor.code === 1) {
      return refuse("moved", MOVED_MSG(branch, old));
    }
    if (ancestor.code !== 0) return refuse("git", "Toolroll couldn't compare the commits.");
    const problem = await treeProblem(git, fixed.candidate) ?? await treeProblem(git, old);
    if (problem !== null) return refuse("unsupported", `This project can't be landed by Toolroll: ${problem}. Land it with git yourself.`);
  }
  let squash: Squash | null = null;
  if (fixed.candidate !== null) {
    const tree = await git(["rev-parse", "--verify", "-q", `${fixed.candidate}^{tree}`]);
    const changes = await changesOf(git, old, fixed.candidate);
    if (tree.code !== 0 || !OID.test(tree.stdout.trim()) || changes === null) return refuse("git", `Toolroll couldn't read what ${short(fixed.candidate)} changes.`);
    // The one commit, exactly: the tree the checks ran on, the branch's commit as its only parent, a fixed identity, the
    // completion's own time and the message shown. Its id is computed here, before anything is written, so the yes
    // names the exact commit that lands.
    const message = squashing?.message ?? `Toolroll task ${fixed.taskId}`, time = squashing?.time ?? 0, treeId = tree.stdout.trim();
    squash = { policy: "squash", base: squashing?.base ?? null, commit: commitIdOf(squashBody(treeId, old, time, message)), tree: treeId, checkedTree: treeId, time, message, ...changes };
  }
  const place = await placeOf(git, project, ref, old);
  if (place.kind === "problem") return refuse(place.reason, place.message);
  // An undo while the project folder has the branch checked out: the person reverts it there (Toolroll touches no
  // checkout).
  if (place.kind === "folder" && fixed.kind === "undo") {
    const command = gitCommand(project.repo, ["revert", "--no-edit", `${oidOrThrow(fixed.reverts!.old)}..${oidOrThrow(fixed.reverts!.landed)}`]);
    return refuse("occupied", `${branch} is checked out in your project folder, so Toolroll won't touch its files. ${command === null ? UNSAFE_FOLDER(`git revert --no-edit ${fixed.reverts!.old}..${fixed.reverts!.landed}`) : `To do it yourself there: ${command}`}`);
  }
  // A phone confirms this exact file update in its landing terms. Other secure-mode callers still get a handoff.
  if (place.kind === "folder" && fixed.kind === "land" && inPlace && place.dirty.length > 0) {
    return dirtyRefuse(branch, place.dirty, inPlace === "phone");
  }
  if (place.kind === "folder" && fixed.kind === "land" && inPlace && fixed.candidate !== null) {
    const inTheWay = await untrackedInTheWay(git, project.repo, old, fixed.candidate);
    if (inTheWay !== null) return inTheWay;
  }
  const mode = place.kind === "free" ? "ref" as const : inPlace ? "files" as const : "handoff" as const;
  const plan: Omit<LandingPlan, "key"> = { ...fixed, squash, repo: project.repo, ref, branch, old, mode, recorded: destination.recorded };
  return { ok: true, plan: { ...plan, key: keyOf({ v: 1, ...plan, common: project.common }) } };
}

async function readUndo(store: Store, rootId: string, project: { repo: string; common: string }, git: Git, options: Options): Promise<LandingRead> {
  void options;
  const landed = landingOf(store, rootId);
  if (landed !== null && landed.undone) return refuse("nothing", "This landing was already undone.");
  // A handed-off commit the person brought in (the branch contains it): undoable as a landing, read here, recorded as
  // one by the yes's reconcile (land below), under the same stable name.
  const brought = landed === null ? await broughtIn(store, git, project.repo, rootId) : null;
  const source = landed !== null ? { key: landed.intent.key, task: landed.intent.task, run: landed.intent.run, ref: landed.intent.ref, old: landed.intent.old, commit: landed.intent.commit,
    name: landed.intent.fromHandoff !== null ? `handoff:${landed.intent.fromHandoff}` : `intent:${landed.intent.id}` }
    : brought === null ? null : { key: brought.key, task: brought.task, run: brought.run, ref: brought.ref, old: brought.old, commit: brought.commit, name: `handoff:${brought.id}` };
  if (source === null) return refuse("nothing", "This task hasn't landed, so there's nothing to undo.");
  return planFor(git, project, { ref: source.ref, recorded: true }, { kind: "undo", taskId: source.task, rootId, runId: source.run, receipt: source.key, completion: source.key, candidate: null, checks: "none",
    reverts: { source: source.name, old: source.old, landed: source.commit }, bindings: checkBindingsOf(store, project.repo) });
}

/** The commits a task's landings already record as landed (an identical commit is never recorded twice). */
function landedCommits(store: Store, rootId: string): Set<string> {
  return new Set(intents(store, "task_id = ?", [rootId]).filter(one => one.kind === "land" && settledOf(store, one.id)?.outcome.startsWith("landed") === true).map(one => one.commit));
}

/** The newest kept handoff of this task whose commit its branch contains now and no landing records yet, or null. */
async function broughtIn(store: Store, git: Git, repo: string, rootId: string): Promise<Handoff | null> {
  const landed = landedCommits(store, rootId);
  for (const one of handoffsOf(store, repo, rootId)) {
    if (landed.has(one.commit)) continue;
    if ((await git(["merge-base", "--is-ancestor", one.commit, one.ref])).code === 0) return one;
  }
  return null;
}

/** The squash commit's exact bytes: deterministic, so the same tree, parent, time and message always make the same id. */
function squashBody(tree: string, parent: string, time: number, message: string): string {
  const who = `Toolroll <land@toolroll.invalid> ${time} +0000`;
  return `tree ${tree}\nparent ${parent}\nauthor ${who}\ncommitter ${who}\n\n${message}\n`;
}
/** A commit's id from its bytes, as git computes it (SHA-1 object format; a SHA-256 repository never gets this far). */
function commitIdOf(body: string): string {
  return createHash("sha1").update(`commit ${Buffer.byteLength(body, "utf8")}\0`).update(body, "utf8").digest("hex");
}

/** Characters that could restyle, reorder or rewrite what a person reads before saying yes (terminal escapes, C0/C1
 * controls, DEL, line and paragraph separators, bidi and zero-width marks). */
const UNSAFE_SHOWN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff\\]/g;
/** A file name or folder as the yes shows it: every such character (and the backslash) written as a visible escape, so
 * nothing in an agent-written name can spoof the screen. Display only: the key binds the raw names. */
export function shownName(name: string): string {
  return name.replace(UNSAFE_SHOWN, ch => ch === "\\" ? "\\\\" : `\\u{${ch.codePointAt(0)!.toString(16)}}`);
}

/** The lines a person reads before saying yes. */
export function landingWords(plan: LandingPlan): string[] {
  const how = plan.mode === "files"
    ? `your project folder has ${plan.branch} checked out and clean; Land fast-forwards it in place`
    : plan.mode === "handoff"
      ? `your project folder has ${plan.branch} checked out, so Toolroll won't touch its files: Land makes the commit and shows the one git command that brings it in`
      : `no folder has ${plan.branch} checked out; only the branch moves`;
  if (plan.kind === "undo") {
    return [`Undo the landing of ${short(plan.reverts!.landed)} on ${plan.branch} in ${shownName(plan.repo)} (${how}).`,
      "A new commit reverts exactly what it changed; nothing is rewritten. No check runs on the undo."];
  }
  const squash = plan.squash!;
  const names = squash.files.slice(0, 3).map(shownName).join(", ") + (squash.fileCount > 3 ? ` and ${squash.fileCount - 3} more` : "");
  return [`Lands 1 commit on ${plan.branch}: ${squash.fileCount === 0 ? "no file changes" : names} (+${squash.added} −${squash.removed}).`,
    `${short(squash.commit)} "${shownName(squash.message)}", on top of ${short(plan.old)} in ${shownName(plan.repo)} (${how}).`,
    plan.checks === "passed" ? `Checks ran on these exact files: they passed on ${short(plan.candidate!)}, and ${short(squash.commit)} carries the same tree.` : "No check ran: this project has no check command.",
    ...(plan.recorded ? [] : [`Toolroll remembers ${plan.branch} as where this project's work lands.`])];
}

/** Settle intents an earlier landing left unsettled (a crash between git and the record), from what the branch, index
 * and checkout show now: only recorded, never repaired here (no checkout's files are touched during passive recovery).
 * Proven completed landings recover as `landed:recovered`; anything partial or ambiguous records `unresolved` (plain
 * English, no terminal commands) so the console can resolve it explicitly. */
async function settleUnfinished(store: Store, repo: string, now: Date, options: Options): Promise<typeof gitBusy | null> {
  const project = projectOf(store, repo);
  if (project === null) return gitBusy;
  releaseLeftoverHeadLock(project.common);
  if (headBusy(project.common)) return gitBusy;
  const git = gitFor(repo, options.git);
  for (const intent of intents(store, "repo = ?", [repo]).filter(one => settledOf(store, one.id) === null)) {
    const branch = intent.ref.replace(/^refs\/heads\//, "");
    const state = await inspectInPlaceState(git, project, intent.ref, intent.old, intent.commit);
    if (headBusy(project.common)) return gitBusy;
    let outcome: string, words: string;
    let extra: Record<string, unknown> = {};
    if (!state.refReadable || state.refAt === null) {
      outcome = "unresolved";
      words = `${branch} now points at another branch or can't be read. Choose how to resolve this unfinished landing below.`;
      extra = { state: stateSummaryOf(state) };
    } else if (state.refAt === intent.old) {
      if (intent.mode === "files" && state.headSym === intent.ref && !state.indexMatchesOld) {
        outcome = "unresolved";
        words = `A previous landing on ${branch} stopped before moving the branch, but your checkout index doesn't match ${short(intent.old)}. Choose how to resolve it below.`;
        extra = { state: stateSummaryOf(state) };
      } else {
        outcome = "abandoned";
        words = "It stopped before the branch moved; nothing changed.";
      }
    } else if (state.refAt === intent.commit) {
      if (intent.mode === "files") {
        if (isProvenInPlaceLanded(state, intent.ref, intent.commit)) {
          outcome = "landed:recovered";
          words = "It had finished in place; recorded now.";
        } else {
          outcome = "unresolved";
          words = `${branch} moved to ${short(intent.commit)}, but your project folder's index or files don't match that commit yet. Choose how to resolve it below.`;
          extra = { state: stateSummaryOf(state) };
        }
      } else {
        outcome = "landed:recovered";
        words = "It had finished; recorded now.";
      }
    } else {
      outcome = "unresolved";
      words = `${branch} is at ${short(state.refAt)} now, neither before nor after the unfinished landing. Choose how to resolve it below.`;
      extra = { state: stateSummaryOf(state) };
    }
    recordActionWhole(store.handle, { at: now.toISOString(), actor: "toolroll", repo, taskId: intent.task, runId: intent.run, action: LAND_SETTLED, outcome: `${intent.id}:${outcome}`, source: "work" }, { v: 1, words, ...extra });
  }
  return headBusy(project.common) || unfinished(store, repo) ? gitBusy : null;
}

export type UnresolvedResolveAction = "complete" | "rollback" | "dismiss";
export function recoveryKeys(one: UnresolvedLanding) {
  const identity = keyOf({ intent: one.intentId, task: one.taskId, run: one.runId, repo: one.repo, ref: one.ref,
    old: one.old, commit: one.commit, candidate: one.candidate });
  return { complete: "complete-" + identity, rollback: "rollback-" + identity, dismiss: "dismiss-" + identity };
}

function confirmed(state: InPlaceGitState, one: UnresolvedLanding): boolean {
  return one.mode === "files" ? isProvenInPlaceLanded(state, one.ref, one.commit)
    : state.refReadable && !state.refSymbolic && state.refAt === one.commit;
}

function canFinishFiles(state: InPlaceGitState, one: UnresolvedLanding): boolean {
  return one.mode === "files" && !state.refSymbolic && state.refReadable && state.refAt === one.commit
    && state.headSym === one.ref && state.headAt === one.commit
    && state.checkouts?.length === 1 && state.checkouts[0] === state.repoReal
    && state.indexMatchesOld && state.inProgressOps?.length === 0;
}

// Only ask for a signature on an available action. Resolve checks again under the project lock.
export async function recoveryChoices(store: Store, one: UnresolvedLanding, runner?: Runner) {
  const project = projectOf(store, one.repo);
  if (!project || headBusy(project.common)) return gitBusy;
  const git = gitFor(one.repo, runner);
  const state = await inspectInPlaceState(git, project, one.ref, one.old, one.commit);
  const keys = recoveryKeys(one);
  const recovery: { complete?: string; rollback?: string; dismiss: string } = { dismiss: keys.dismiss };
  const done = confirmed(state, one);
  let reason: string | undefined;
  const safeFiles = async (from: string, to: string) => {
    const problem = await uncheckedFiles(git, one.repo, from, to) ?? await untrackedInTheWay(git, one.repo, from, to);
    if (problem) { reason = problem.message; return false; }
    if ((await git(["diff", "--quiet", "--ignore-submodules=all"])).code === 0) return true;
    reason = "Local changes prevent updating the project files.";
    return false;
  };
  if (done || (canFinishFiles(state, one) && await safeFiles(one.old, one.commit))) recovery.complete = keys.complete;
  if (!state.refSymbolic && state.refReadable) {
    if (state.refAt === one.old && (state.headSym !== one.ref || state.indexMatchesOld)) recovery.rollback = keys.rollback;
    if (state.refAt === one.commit) {
      const free = state.checkouts?.length === 0 && state.headSym !== one.ref;
      const here = one.mode === "files" && state.checkouts?.length === 1 && state.checkouts[0] === state.repoReal && state.headSym === one.ref;
      if (free || (here && (state.indexMatchesOld || (done && await safeFiles(one.commit, one.old))))) recovery.rollback = keys.rollback;
    }
  }
  if (headBusy(project.common) || unfinished(store, one.repo)) return gitBusy;
  const status = reason ?? (state.refReadable && state.refAt ? one.branch + " is at " + short(state.refAt) + "." : "Git can’t read " + one.branch + ".");
  return { ok: true as const, recovery, status };
}

export type ResolveUnresolvedResult =
  | { ok: true; outcome: "landed" | "rolled-back" | "dismissed" | "already-clear"; message: string }
  | { ok: false; reason: LandRefusal; message: string; unresolved?: UnresolvedLanding };

/**
 * Reconcile any unsettled landing intents for `repo` on behalf of an authorized caller (Codex finding 6).
 * Safe to invoke before a console Land preview: checks authority & project access first so an unauthorized caller
 * never triggers recovery, then runs `settleUnfinished` under the project lock.
 */
export async function reconcileUnfinishedLandings(
  store: Store,
  repo: string,
  authority: LandAuthority,
  access: { repos: readonly string[] | null },
  now: Date,
  options: Options,
): Promise<boolean | typeof gitBusy> {
  if (access.repos !== null && !access.repos.includes(repo)) return false;
  if (!standing(store, authority, repo).ok) return false;
  return (await locked(repo, () => settleUnfinished(store, repo, now, options))) ?? true;
}

/**
 * Resolve an explicit `unresolved` landing state from the console with no terminal commands (Codex finding 6):
 * - `complete`: confirm an already-finished in-place landing, or finish updating files via guarded `read-tree -m -u`
 *   when the ref is at `commit` and the checkout index is still cleanly at `old`;
 * - `rollback`: restore `ref` to `old` via conditional `update-ref` (and roll back clean files when at `commit`);
 * - `dismiss`: clear the unresolved blocker without claiming the task landed.
 */
export async function resolveUnresolvedLanding(
  store: Store,
  taskId: string,
  action: UnresolvedResolveAction,
  authority: LandAuthority,
  access: { repos: readonly string[] | null },
  now: Date,
  options: Options,
  /** The exact unresolved landing the person saw (intent id, landing commit, previous commit). Required: an action is
   * taken only on that landing, never on whatever is unresolved now in the same project. */
  shown: { intentId: number; commit: string; old: string } | null = null,
): Promise<ResolveUnresolvedResult> {
  const ref = store.lookupRef(taskId);
  const repo = ref?.repo ?? null;
  if (repo === null || (access.repos !== null && !access.repos.includes(repo))) return refuse("not-found", `No task \`${taskId}\` in your projects.`);
  const first = standing(store, authority, repo);
  if (!first.ok) return first;
  const project = projectOf(store, repo);
  if (project === null) return refuse("destination", "This task's project isn't a local Git folder Toolroll can land in.");
  const rootId = store.taskFamilyOf(taskId, null, true)?.root.id ?? taskId;
  return locked(repo, async (): Promise<ResolveUnresolvedResult> => {
    const busy = await settleUnfinished(store, repo, now, options);
    if (busy) return busy;
    const unresolved = unresolvedLandingOf(store, rootId) ?? unresolvedLandingForRepo(store, repo);
    if (unresolved === null) return { ok: true, outcome: "already-clear", message: "No unfinished landing needs attention." };
    if (shown === null || shown.intentId !== unresolved.intentId || shown.commit !== unresolved.commit || shown.old !== unresolved.old) {
      return { ok: false, reason: "unresolved", message: "This page showed a different unfinished landing than the one there now; nothing changed. Look again, then choose.", unresolved };
    }
    const git = gitFor(repo, options.git);
    let proved = false;
    const authorize = () => {
      const who = standing(store, authority, repo);
      if (!who.ok) return who;
      if (settledOf(store, unresolved.intentId)?.outcome !== "unresolved") return refuse("stale", "This landing changed. Review it again.");
      if (authority.kind !== "passkey" || proved) return who;
      if (unresolved.repo !== repo || unresolved.taskId !== rootId || !needsLandingReview(store, repo, rootId) || publishesThroughPullRequests(store, repo)) return refuse("stale", "Review the task again.");
      if (usesPasskeyLease(authority.proof) && !sessionMayLand(store, unresolved, options.root, now))
        return refuse("authority", "Confirm this change with your passkey.");
      const at = authority.clock(), planKey = recoveryKeys(unresolved)[action];
      const proof = verifyBoundPhoneAction(store, { accountName: authority.who.name, repo, verb: "land", now: at, proof: authority.proof,
        expectedBinding: { verb: "land", taskId, planKey, into: null, undo: false } });
      if (!proof.ok) return refuse("authority", proof.message);
      store.recordAction({ at: at.toISOString(), actor: authority.who.name, repo, taskId: rootId, runId: unresolved.runId,
        action: LAND_PROVED_ACTION, outcome: usesPasskeyLease(authority.proof) ? "passkey-fresh" : "passkey", source: "request",
        detail: passkeyProofDetail({ ...proof, at, generation: proof.accountGeneration, digest: planKey, verb: "land", pairedDeviceId: proof.deviceId }) });
      proved = true;
      return who;
    };
    const updateFiles = async (from: string, to: string) => {
      return await withHeadLock(project.common, async () => {
        const state = await inspectInPlaceState(git, project, unresolved.ref, from, unresolved.commit);
        if (state.refSymbolic || !state.refReadable || state.headSym !== unresolved.ref || state.headAt !== unresolved.commit ||
            state.refAt !== unresolved.commit || !state.indexMatchesOld || state.checkouts?.length !== 1 || state.checkouts[0] !== state.repoReal ||
            state.inProgressOps?.length !== 0 || (await git(["diff", "--quiet", "--ignore-submodules=all"])).code !== 0)
          return refuse("unresolved", "The branch or files changed. Check your project folder and try again.");
        const problem = await uncheckedFiles(git, repo, from, to) ?? await untrackedInTheWay(git, repo, from, to);
        if (problem) return { ...problem, reason: "unresolved" as const, unresolved };
        const auth = store.transact(authorize);
        if (!auth.ok) return auth;
        const result = await git(["read-tree", "-m", "-u", from, to]);
        return { ok: true as const, code: result.code };
      }) ?? gitBusy;
    };
    const settleNew = (outcome: string, words: string, extra: Record<string, unknown> = {}) => {
      if (headBusy(project.common)) return gitBusy;
      const check = store.transact(() => {
        const who = authorize();
        if (!who.ok) return who;
        recordActionWhole(store.handle, {
          at: now.toISOString(),
          actor: who.actor,
          repo,
          taskId: unresolved.taskId,
          runId: unresolved.runId,
          action: LAND_SETTLED,
          outcome: `${unresolved.intentId}:${outcome}`,
          source: "request",
        }, { v: 1, words, ...extra });
        return { ok: true as const };
      });
      return check;
    };
    if (action === "dismiss") {
      const wrote = settleNew("dismissed", "Cleared by operator; landing was not recorded as completed.");
      if (!wrote.ok) return wrote;
      return { ok: true, outcome: "dismissed", message: "Cleared the unfinished landing notice. The task is not marked as landed." };
    }
    const state = await inspectInPlaceState(git, project, unresolved.ref, unresolved.old, unresolved.commit);
    if (headBusy(project.common)) return gitBusy;
    if (action === "complete") {
      if (confirmed(state, unresolved)) {
        const wrote = settleNew("landed:recovered", "Confirmed completed landing in place.");
        if (!wrote.ok) return wrote;
        return { ok: true, outcome: "landed", message: `Confirmed landing on ${unresolved.branch} (${short(unresolved.commit)}).` };
      }
      if (canFinishFiles(state, unresolved)) {
        const updated = await updateFiles(unresolved.old, unresolved.commit);
        if (!updated.ok) return updated;
        const after = await inspectInPlaceState(git, project, unresolved.ref, unresolved.old, unresolved.commit);
        if (updated.code === 0 && isProvenInPlaceLanded(after, unresolved.ref, unresolved.commit)) {
          const wrote = settleNew("landed:recovered", "Finished updating files in place and recorded the landing.");
          if (!wrote.ok) return wrote;
          return { ok: true, outcome: "landed", message: `Finished landing on ${unresolved.branch} (${short(unresolved.commit)}).` };
        }
        return { ok: false, reason: "unresolved", message: "Your project folder has local changes that stop this landing from finishing automatically. Choose Restore branch or Clear notice.", unresolved };
      }
      return { ok: false, reason: "unresolved", message: "The branch or checkout state changed too far to finish this landing automatically. Choose Restore branch or Clear notice.", unresolved };
    }
    // action === "rollback"
    if (!state.refSymbolic && state.refReadable && state.refAt === unresolved.old
      && (state.headSym !== unresolved.ref || state.indexMatchesOld)) {
      const wrote = settleNew("abandoned", "Confirmed branch is back at its previous commit.");
      if (!wrote.ok) return wrote;
      return { ok: true, outcome: "rolled-back", message: `${unresolved.branch} is back at ${short(unresolved.old)}.` };
    }
    if (!state.refSymbolic && state.refReadable && state.refAt === unresolved.commit) {
      if ((unresolved.mode === "ref" && (state.checkouts?.length !== 0 || state.headSym === unresolved.ref)) ||
          !state.checkouts || state.checkouts.some(path => path !== state.repoReal))
        return refuse("occupied", "The branch may be open in another folder. Check it before restoring.");
      const checkBefore = standing(store, authority, repo);
      if (!checkBefore.ok) return checkBefore;
      if (state.headSym === unresolved.ref && state.indexMatchesCommit && state.worktreeMatchesCommit
        && state.inProgressOps !== null && state.inProgressOps.length === 0) {
        const restoredFiles = await updateFiles(unresolved.commit, unresolved.old);
        if (!restoredFiles.ok) return restoredFiles;
        if (restoredFiles.code !== 0) {
          return { ok: false, reason: "unresolved", message: "Couldn't restore the project folder's files cleanly. Choose Clear notice if you want to handle it manually.", unresolved };
        }
      } else if (state.headSym === unresolved.ref && !state.indexMatchesOld) {
        return { ok: false, reason: "unresolved", message: "Your project folder has staged or modified files, so Toolroll won't overwrite them during rollback. Choose Clear notice after checking them.", unresolved };
      }
      const auth = store.transact(authorize);
      if (!auth.ok) return auth;
      const rolled = await git(["update-ref", "--no-deref", "-m", `toolroll: rollback land ${unresolved.taskId}`, unresolved.ref, unresolved.old, unresolved.commit]);
      const after = await inspectInPlaceState(git, project, unresolved.ref, unresolved.old, unresolved.commit);
      if (rolled.code === 0 && after.refAt === unresolved.old && (after.headSym !== unresolved.ref || after.indexMatchesOld)) {
        const wrote = settleNew("abandoned", `Restored ${unresolved.branch} to ${short(unresolved.old)}.`);
        if (!wrote.ok) return wrote;
        return { ok: true, outcome: "rolled-back", message: `Restored ${unresolved.branch} to ${short(unresolved.old)}.` };
      }
    }
    return { ok: false, reason: "unresolved", message: `${unresolved.branch} moved past the unfinished landing, so Toolroll won't roll it back automatically. Choose Clear notice to clear this blocker.`, unresolved };
  });
}

/** Whether an unlocked phone session is enough for this landing, its undo or its recovery. In Secure mode, one that wrote
 * or would write the project folder's files needs a live passkey each time (phone-policy.ts names the other live acts). */
export function sessionMayLand(store: Store, one: LandingPlan | UnresolvedLanding, root: string, now: Date): boolean {
  if (!resultSessionAllowed(store, one.taskId, one.runId, root)) return false;
  if (ownerMode(store, now) === "fast") return true;
  if (one.mode === "files") return false;
  if (one.kind !== "undo") return true;
  const source = "intentId" in one ? intents(store, "id = ?", [one.intentId])[0]?.reverts : one.reverts?.source;
  if (String(source).startsWith("handoff:")) return true;
  const reverted = /^(?:intent:)?(\d+)$/.exec(String(source))?.[1];
  return reverted !== undefined && intents(store, "id = ?", [Number(reverted)])[0]?.mode === "ref";
}

/** Who stands behind the act right now (re-read at the moment of use), or why not. */
function standing(store: Store, authority: LandAuthority, repo: string): { ok: true; actor: string } | { ok: false; reason: LandRefusal; message: string } {
  if (authority.kind === "local") {
    const local = localActNow(store, "land-task");
    if (local === null) return refuse("authority", LOCAL_OWNER_LAPSED);
    const proved = verifyApproverStanding(store, local.account, local.accountGeneration, store.knownRepos().filter(one => store.accountCanAccess(local.account, one)));
    if (!proved.ok || !store.accountCanAccess(local.account, repo)) return refuse("authority", LOCAL_OWNER_LAPSED);
    return { ok: true, actor: `operator:${local.account}` };
  }
  const proved = reproveApprover(store, authority.who);
  if (!proved.ok || !authority.who.repos.includes(repo) || !store.accountCanAccess(authority.who.name, repo)) return refuse("authority", "Your access changed. Sign in again.");
  if (authority.kind === "passkey") {
    const dev = getPairedDevice(store.handle, authority.proof.deviceId);
    const identity = store.workspaceIdentity();
    if (dev === null || dev.revokedAt !== null || dev.activatedAt === null || dev.accountName !== authority.who.name
      || dev.recoveryGeneration !== identity.recoveryGeneration || !deviceAccountStands(dev, store.accountOf(authority.who.name))) {
      return refuse("authority", "This iPhone is no longer paired or your account changed.");
    }
  }
  return { ok: true, actor: `operator:${authority.who.name}` };
}

// Serialize the whole intent, including the windows before and after HEAD.lock when Git needs to take it itself.
const projectLocks = new Set<string>();
export async function locked<T>(repo: string, body: () => Promise<T>): Promise<T | typeof gitBusy> {
  const common = commonDirOf(repo);
  if (!common || projectLocks.has(common)) return gitBusy;
  projectLocks.add(common);
  let release: (() => void) | null = null;
  try {
    try { release = await lockProject(common); } catch { /* it can't be taken here: nothing is touched without it */ }
    return release === null ? gitBusy : await body();
  } finally { projectLocks.delete(common); release?.(); }
}

/** The system's own lock on a project, across processes and let go when its holder dies: flock on its git folder or,
 * without flock, SQLite's on a small file of Toolroll's own. Never waits: throws or answers null when it isn't free. */
async function lockProject(common: string): Promise<(() => void) | null> {
  if (!hasFlock()) return lockCheckout(realpathSync(homedir()), `landing:${common}`, 0);
  const fd = openSync(common, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  if (tryLock(fd)) return () => closeSync(fd);
  closeSync(fd);
  return null;
}

/**
 * The yes: land (or undo) exactly the plan whose `key` the person read. Everything is read again; a different key is
 * stale. The same key after it landed answers "already" and writes nothing.
 */
export async function land(store: Store, taskId: string, input: { key: string; into?: string; undo?: boolean; requireInPlace?: boolean }, authority: LandAuthority, access: { repos: readonly string[] | null },
  now: Date, options: Options): Promise<LandResult> {
  if (!/^[0-9a-f]{16}$/.test(input.key)) return refuse("stale", "That landing isn't the one on screen. Look again, then land it.");
  const ref = store.lookupRef(taskId);
  const repo = ref?.repo ?? null;
  if (repo === null || (access.repos !== null && !access.repos.includes(repo))) return refuse("not-found", `No task \`${taskId}\` in your projects.`);
  // Who may land here, before anything is read from git or settled: a person without this project never even triggers
  // another landing's recovery.
  const first = standing(store, authority, repo);
  if (!first.ok) return first;
  if (publishesThroughPullRequests(store, repo)) return refuse("pull-requests", PULL_REQUESTS_INSTEAD);
  if (projectOf(store, repo) === null) return refuse("destination", "This task's project isn't a local Git folder Toolroll can land in.");
  const named = input.into !== undefined && landableBranch(input.into) ? `refs/heads/${input.into}` : recordedDestination(store, repo)?.ref ?? null;
  if (named !== null) {
    const symbolic = await gitFor(repo, options.git)(["symbolic-ref", "-q", named]);
    if (symbolic.code === 0) return refuse("destination", `${named.replace(/^refs\/heads\//, "")} points at another branch, so Toolroll won't move it. Land it with git yourself.`);
  }
  return locked(repo, async (): Promise<LandResult> => {
    const busy = await settleUnfinished(store, repo, now, options);
    if (busy) return busy;
    // The same yes again: recognised from its record, re-proved, writing nothing.
    const done = intents(store, "repo = ? AND task_id IS NOT NULL", [repo]).find(one => one.key === input.key);
    if (done !== undefined) {
      const settled = settledOf(store, done.id);
      if (settled?.outcome.startsWith("landed") === true) {
        const who = standing(store, authority, repo);
        if (!who.ok) return who;
        return { ok: true, replayed: true, kind: done.kind, ref: done.ref, branch: done.ref.slice("refs/heads/".length), commit: done.commit, old: done.old, mode: done.mode, warning: null, handoff: null };
      }
    }
    // The same yes to a handoff: its commit kept again if its ref went missing (the object still there), the record
    // settled if a crash left it pending, and only then reported; a commit that is gone is said plainly.
    const handedOff = input.undo === true || input.requireInPlace === true ? undefined : handoffRows(store, repo).find(one => one.key === input.key);
    if (handedOff !== undefined) {
      const who = standing(store, authority, repo);
      if (!who.ok) return who;
      const git = gitFor(repo, options.git);
      const there = await git(["cat-file", "-t", handedOff.commit]);
      if (there.code !== 0 || there.stdout.trim() !== "commit") return refuse("git", "The landing commit Toolroll kept for this is gone. Look again, then land it.");
      if (!await keepAt(git, handedOff.keep, handedOff.commit, `toolroll: landing commit for ${taskId}`)) return refuse("git", "Toolroll couldn't keep the landing commit. Look again, then land it.");
      if (!handedOff.settled) recordActionWhole(store.handle, { at: now.toISOString(), actor: "toolroll", repo, taskId: handedOff.task, runId: handedOff.run, action: LAND_HANDOFF_SETTLED,
        outcome: `${handedOff.id}:kept`, source: "work" }, { v: 1, keep: handedOff.keep, commit: handedOff.commit });
      return { ok: true, replayed: handedOff.settled, kind: "land", ref: handedOff.ref, branch: handedOff.ref.slice("refs/heads/".length), commit: handedOff.commit, old: handedOff.old, mode: "handoff",
        warning: null, handoff: { ref: handedOff.keep, command: handoffCommand(repo, handedOff.commit) } };
    }
    const read = await readLanding(store, taskId, access, now, { ...options, phoneReview: authority.kind === "passkey", ...(input.into === undefined ? {} : { into: input.into }), ...(input.undo === true ? { undo: true } : {}) });
    if (!read.ok) return read;
    if (!("plan" in read)) return refuse("nothing", read.landed.reverted === true ? landedLine(read.landed) : ALREADY_MSG(read.landed.ref, read.landed.commit));
    const plan = read.plan;
    if (plan.key !== input.key) return refuse("stale", "Something changed since you looked (the branch, the checks or the result). Look again, then land it.");
    if (input.requireInPlace === true && (ownerMode(store, now) !== "fast" || plan.mode === "handoff")) {
      return refuse("stale", "In-place landing requires Fast mode; nothing landed.");
    }
    const project = projectOf(store, plan.repo)!;
    const git = gitFor(plan.repo, options.git);
    // An undo of a handed-off commit the person brought in: only now, the yes's key proved, exactly the handoff its
    // preview named becomes a landing record (it records where the branch already is and grants nothing), so the
    // undo reverts exactly that commit.
    const handoffSource = plan.kind === "undo" ? /^handoff:(\d+)$/.exec(plan.reverts?.source ?? "") : null;
    if (handoffSource !== null && !(await reconcileHandoff(store, git, plan.repo, plan.rootId, Number(handoffSource[1]), first.actor, now))) {
      return refuse("stale", "That landing changed since you looked. Look again.");
    }
    /** Everything the yes rests on, read again (inside the caller's transaction): the person's authority, the
     * pull-request policy, the exact receipt (or the landing an undo reverts) and the check bindings. */
    const stillStands = (): { ok: true; actor: string } | { ok: false; reason: LandRefusal; message: string } => {
      const who = standing(store, authority, plan.repo);
      if (!who.ok) return who;
      if (authority.kind === "passkey" && usesPasskeyLease(authority.proof) &&
          (!sessionMayLand(store, plan, options.root, now) ||
            !verifyPasskeyLease(store, { verb: "land", proof: authority.proof, accountName: authority.who.name, repo: plan.repo, now: authority.clock() }).ok))
        return refuse("authority", "Confirm this landing with your passkey.");
      if (publishesThroughPullRequests(store, plan.repo)) return refuse("pull-requests", PULL_REQUESTS_INSTEAD);
      if (plan.kind === "land") {
        const again = assignmentOf(store, taskId, now, { principal: "operator", repos: access.repos }, options.root);
        if (again?.state !== "complete" || again.receipt?.digest !== plan.receipt || again.completion?.digest !== plan.completion) return refuse("stale", "This result changed since you looked. Look again, then land it.");
      } else {
        const landed = landingOf(store, plan.rootId);
        const name = landed === null ? null : landed.intent.fromHandoff !== null ? `handoff:${landed.intent.fromHandoff}` : `intent:${landed.intent.id}`;
        if (landed === null || landed.undone || name !== plan.reverts?.source) return refuse("stale", "That landing changed since you looked. Look again.");
      }
      if (JSON.stringify(checkBindingsOf(store, plan.repo)) !== JSON.stringify(plan.bindings)) return refuse("stale", "The project's checks changed since you looked. Look again, then land it.");
      return who;
    };
    // The commit the branch moves to is written now, only for someone who may land here (proved again with the intent
    // below): a landing's one commit, exactly the bytes whose id the person read, or the undo's revert, made in a
    // temporary checkout of its own.
    const pre = standing(store, authority, plan.repo);
    if (!pre.ok) return pre;
    const landBinding = { verb: "land" as const, taskId, planKey: plan.key, into: input.into ?? null, undo: input.undo === true };
    // A phone's passkey: verified now, before the commit is made, and consumed with the intent below (a replay of a
    // landing or handoff above writes nothing, consumes nothing and grants nothing).
    if (authority.kind === "passkey") {
      const checked = verifyBoundPhoneAction(store, { accountName: authority.who.name, repo: plan.repo, verb: "land",
        expectedBinding: landBinding, proof: authority.proof, now: authority.clock(), preview: true });
      if (!checked.ok) return refuse("authority", checked.message);
      if (usesPasskeyLease(authority.proof) && !sessionMayLand(store, plan, options.root, now))
        return refuse("authority", "Confirm this landing with your passkey.");
    }
    const consumeLandPasskey = (): void => {
      if (authority.kind !== "passkey") return;
      // The clock read now, after the project lock and the git work: a challenge that expired meanwhile is refused.
      const at = authority.clock();
      const consumed = verifyBoundPhoneAction(store, { accountName: authority.who.name, repo: plan.repo, verb: "land",
        expectedBinding: landBinding, proof: authority.proof, now: at });
      if (!consumed.ok) throw new Refused(refuse("authority", consumed.message));
      store.recordAction({
        at: at.toISOString(),
        actor: authority.who.name,
        repo: plan.repo,
        taskId: plan.rootId,
        runId: plan.runId,
        action: LAND_PROVED_ACTION,
        outcome: usesPasskeyLease(authority.proof) ? "passkey-fresh" : "passkey",
        source: "request",
        detail: passkeyProofDetail({
          at,
          provedAtMs: consumed.provedAtMs, generation: consumed.accountGeneration,
          digest: plan.key,
          verb: "land",
          credentialId: consumed.credentialId,
          pairedDeviceId: consumed.deviceId,
          be: consumed.be,
          bs: consumed.bs,
        }),
      });
    };
    const made = plan.kind === "undo" ? await revertCommit(git, plan, options.scratch) : await squashCommit(git, plan, options.scratch);
    if (!made.ok) return made;
    const commit = made.commit;
    const keep = handoffRefOf(plan.rootId, commit);
    // The squash is kept at its ref before anything moves (so a person's gc can't take it), the ref moved only from what
    // it was read as (a compare-and-swap; created when absent).
    if (plan.kind === "land") {
      const kept = await keepAt(git, keep, commit, `toolroll: landing commit for ${plan.taskId}`);
      if (!kept) return refuse("git", "Toolroll made the landing commit but couldn't keep it. Nothing landed; look again, then land it.");
    }
    // The project folder has the branch checked out: no checkout is touched. The handoff is recorded pending, its commit
    // kept (above), then settled; the same yes again finds the same commit (it is deterministic) and settles the same.
    if (plan.mode === "handoff") {
      const place = await placeOf(git, project, plan.ref, plan.old);
      if (place.kind !== "folder") return refuse(place.kind === "problem" ? place.reason : "stale", place.kind === "problem" ? place.message : "Your project folder changed since you looked. Look again, then land it.");
      let handoffId: number, replayed = false;
      try {
        handoffId = store.transact(() => {
          replayed = false;
          const who = stillStands();
          if (!who.ok) throw new Refused(who);
          const earlier = handoffRows(store, plan.repo).find(one => one.key === plan.key && one.commit === commit);
          if (earlier !== undefined) { replayed = earlier.settled; return earlier.id; }
          consumeLandPasskey();
          if (!plan.recorded) recordActionWhole(store.handle, { at: now.toISOString(), actor: who.actor, repo: plan.repo, taskId: null, runId: null, action: LAND_DESTINATION, outcome: plan.ref, source: "request" },
            { v: 1, ref: plan.ref, common: project.common });
          return recordActionWhole(store.handle, { at: now.toISOString(), actor: who.actor, repo: plan.repo, taskId: plan.rootId, runId: plan.runId, action: LAND_HANDOFF, outcome: "pending", source: "request" },
            { v: 1, key: plan.key, ref: plan.ref, old: plan.old, commit, keep, folder: project.repo, policy: "squash", candidate: plan.candidate, base: plan.squash!.base, tree: plan.squash!.tree,
              checkedTree: plan.squash!.checkedTree, checks: plan.checks });
        });
      } catch (error) {
        if (error instanceof Refused) return error.result;
        throw error;
      }
      // Re-proved before it is reported: the ref names exactly this commit now.
      const at = await git(["rev-parse", "--verify", "-q", `${keep}^{commit}`]);
      if (at.code !== 0 || at.stdout.trim() !== commit) return refuse("git", "Toolroll couldn't keep the landing commit. Nothing landed; look again, then land it.");
      if (!replayed) recordActionWhole(store.handle, { at: now.toISOString(), actor: "toolroll", repo: plan.repo, taskId: plan.rootId, runId: plan.runId, action: LAND_HANDOFF_SETTLED,
        outcome: `${handoffId}:kept`, source: "work" }, { v: 1, keep, commit });
      return { ok: true, replayed, kind: "land", ref: plan.ref, branch: plan.branch, commit, old: plan.old, mode: "handoff", warning: null,
        handoff: { ref: keep, command: handoffCommand(project.repo, commit) } };
    }
    // The intent, with everything re-read in one transaction (the durable lock: one unsettled intent per project).
    let intentId: number;
    try {
      intentId = store.transact(() => {
        const who = stillStands();
        if (!who.ok) throw new Refused(who);
        if (intents(store, "repo = ?", [plan.repo]).some(one => settledOf(store, one.id) === null)) throw new Refused(refuse("busy", "Another landing in this project hasn't finished. Try again in a moment."));
        consumeLandPasskey();
        if (!plan.recorded) recordActionWhole(store.handle, { at: now.toISOString(), actor: who.actor, repo: plan.repo, taskId: null, runId: null, action: LAND_DESTINATION, outcome: plan.ref, source: "request" },
          { v: 1, ref: plan.ref, common: project.common });
        return recordActionWhole(store.handle, { at: now.toISOString(), actor: who.actor, repo: plan.repo, taskId: plan.rootId, runId: plan.runId, action: LAND_INTENT, outcome: "pending", source: "request" },
          { v: 1, kind: plan.kind, key: plan.key, ref: plan.ref, old: plan.old, commit, mode: plan.mode, ...(plan.reverts === undefined ? {} : { reverts: plan.reverts.source }),
            ...(plan.squash === null ? {} : { policy: "squash", candidate: plan.candidate, base: plan.squash.base, tree: plan.squash.tree, checkedTree: plan.squash.checkedTree, keep, checks: plan.checks }) });
      });
    } catch (error) {
      if (error instanceof Refused) return error.result;
      throw error;
    }
    const settle = (outcome: string, words: string, extra: Record<string, unknown> = {}) => recordActionWhole(store.handle, { at: now.toISOString(), actor: "toolroll", repo: plan.repo, taskId: plan.rootId, runId: plan.runId,
      action: LAND_SETTLED, outcome: `${intentId}:${outcome}`, source: "work" }, { v: 1, words, ...extra });
    const beforeSwap = () => {
      try { return store.transact(stillStands); }
      catch (error) {
        if (error instanceof SaveChanged) settle("refused", error.message);
        throw error;
      }
    };
    /** A swap git refused. The branch is read, not guessed: still where it was, the attempt is over and can be tried again
     * at once; at the new commit, or when it can't be read, the record stays open for the next look to settle; anywhere
     * else, it moved. */
    const notSwapped = async (): Promise<LandResult> => {
      const read = await git(["rev-parse", "--verify", "-q", `${plan.ref}^{commit}`]), at = read.stdout.trim();
      if (read.code !== 0 || at === "" || at === commit) return gitBusy;
      if (at === plan.old) { settle("refused", gitBusy.message); return gitBusy; }
      const words = `${plan.branch} moved while landing, so nothing changed. Look again, then land it.`;
      settle("refused", words);
      return refuse("moved", words);
    };
    // Right before the write: verify destination standing (unoccupied for `ref`, or clean checked-out main folder for `files`),
    // then re-prove authority, receipt and check bindings in one transaction.
    const place = await placeOf(git, project, plan.ref, plan.old);
    if (plan.mode === "files") {
      if (place.kind !== "folder") {
        const words = place.kind === "problem" ? place.message : `${plan.branch} is no longer checked out in your project folder. Look again, then land it.`;
        settle("refused", words);
        return refuse(place.kind === "problem" ? place.reason : "stale", words);
      }
      if (place.dirty.length > 0) {
        const dirty = dirtyRefuse(plan.branch, place.dirty, authority.kind === "passkey");
        settle("refused", dirty.message);
        return dirty;
      }
      if (authority.kind !== "passkey" && ownerMode(store, now) !== "fast") {
        const words = "Fast mode was turned off before landing in place; nothing landed. Look again, then land it.";
        settle("refused", words);
        return refuse("stale", words);
      }
      // Verify exact HEAD ref, HEAD commit, and index match `plan.old` right before the conditional ref CAS.
      const headSymBefore = await git(["symbolic-ref", "-q", "HEAD"]);
      const headAtBefore = await git(["rev-parse", "--verify", "-q", "HEAD^{commit}"]);
      const idxBefore = await git(["diff-index", "--cached", "--quiet", plan.old]);
      if (headSymBefore.code !== 0 || headSymBefore.stdout.trim() !== plan.ref || headAtBefore.code !== 0 || headAtBefore.stdout.trim() !== plan.old || idxBefore.code !== 0) {
        const words = `Your project folder's branch or index changed before landing; nothing landed. Look again, then land it.`;
        settle("refused", words);
        return refuse(idxBefore.code !== 0 ? "dirty" : "stale", words);
      }
      const last = beforeSwap();
      if (!last.ok) { settle("refused", last.message); return last; }
      // Conditional CAS on ONLY the exact destination ref from `plan.old` to `commit` (never touches another checked-out branch).
      const swapped = await git(["update-ref", "--no-deref", "-m", `toolroll: land ${plan.taskId}`, plan.ref, commit, plan.old]);
      if (swapped.code !== 0) return notSwapped();
      // From here to the file write, hold git's own HEAD.lock: no git checkout or switch can move HEAD to another branch
      // meanwhile, so the guarded read-tree below can only write the branch it re-checks. (The branch update above needs
      // HEAD.lock itself for HEAD's reflog, so the lock is taken after it and let go before any rollback.)
      const updated = await withHeadLock(project.common, async () => {
        // Re-verify HEAD still points at `plan.ref` and the index is still `plan.old` before touching index or worktree.
        const headSymMid = await git(["symbolic-ref", "-q", "HEAD"]);
        const idxMid = await git(["diff-index", "--cached", "--quiet", plan.old]);
        const headMid = await git(["rev-parse", "--verify", "-q", "HEAD^{commit}"]);
        const unchecked = await uncheckedFiles(git, project.repo, plan.old, commit);
        const workMid = await git(["diff", "--quiet", "--ignore-submodules=all"]);
        const untracked = await git(["ls-files", "--others", "--exclude-standard", "-z"]);
        const inTheWay = await untrackedInTheWay(git, project.repo, plan.old, commit);
        if (inTheWay !== null) return { problem: inTheWay };
        if (unchecked !== null) return { problem: unchecked };
        if (headSymMid.code !== 0 || headSymMid.stdout.trim() !== plan.ref || idxMid.code !== 0 ||
            headMid.code !== 0 || headMid.stdout.trim() !== commit || workMid.code !== 0 || untracked.code !== 0 || untracked.stdout !== "")
          return { problem: refuse("stale", "Your project folder changed while landing, so nothing landed. Look again, then land it.") };
        return await git(["read-tree", "-m", "-u", plan.old, commit]);
      });
      if (updated === null || "problem" in updated) {
        // No file was written, so the branch goes back; git waits a moment if another command has the branch locked.
        const problem = updated?.problem ?? gitBusy;
        const rolled = await git(["-c", "core.filesRefLockTimeout=2000", "update-ref", "--no-deref", "-m", `toolroll: rollback land ${plan.taskId}`, plan.ref, plan.old, commit]);
        const midState = await inspectInPlaceState(git, project, plan.ref, plan.old, commit);
        if (rolled.code === 0 && midState.refAt === plan.old) {
          settle("refused", problem.message);
          return problem;
        }
        // Still held: the record stays open, and the next look settles it from the folder (settleUnfinished).
        if (headBusy(project.common)) return gitBusy;
        const words = `Landing on ${plan.branch} stopped after updating the branch because your project folder switched branches or staged changes. Resolve it below.`;
        settle("unresolved", words, { state: stateSummaryOf(midState) });
        const unresolved = unresolvedLandingForRepo(store, plan.repo) ?? undefined;
        return { ok: false, reason: "unresolved", message: words, ...(unresolved === undefined ? {} : { unresolved }) };
      }
      if (updated.code !== 0) {
        const rolled = await git(["update-ref", "--no-deref", "-m", `toolroll: rollback land ${plan.taskId}`, plan.ref, plan.old, commit]);
        const failState = await inspectInPlaceState(git, project, plan.ref, plan.old, commit);
        if (rolled.code === 0 && failState.refAt === plan.old && (failState.headSym !== plan.ref || failState.indexMatchesOld)) {
          const words = `Your project folder changed while landing, so nothing landed. Look again, then land it.`;
          settle("refused", words);
          return refuse(failState.dirtyFiles !== null && failState.dirtyFiles.length > 0 ? "dirty" : "stale", words);
        }
        const words = `Landing on ${plan.branch} stopped partway through (${plan.branch} moved to ${short(commit)}, but your checkout files couldn't all be updated). Resolve it below.`;
        settle("unresolved", words, { state: stateSummaryOf(failState) });
        const unresolved = unresolvedLandingForRepo(store, plan.repo) ?? undefined;
        return { ok: false, reason: "unresolved", message: words, ...(unresolved === undefined ? {} : { unresolved }) };
      }
      // Post-verify ref, HEAD, checkout binding, index, and working tree. Never claim "nothing landed" if anything moved.
      const after = await inspectInPlaceState(git, project, plan.ref, plan.old, commit);
      if (isProvenInPlaceLanded(after, plan.ref, commit)) {
        settle("landed", "Landed in place.");
        return { ok: true, replayed: false, kind: plan.kind, ref: plan.ref, branch: plan.branch, commit, old: plan.old, mode: "files", warning: null, handoff: null };
      }
      const words = `Landing on ${plan.branch} wrote changes, but the final checkout state didn't match ${short(commit)} cleanly. Resolve it below.`;
      settle("unresolved", words, { state: stateSummaryOf(after) });
      const unresolved = unresolvedLandingForRepo(store, plan.repo) ?? undefined;
      return { ok: false, reason: "unresolved", message: words, ...(unresolved === undefined ? {} : { unresolved }) };
    }
    if (place.kind !== "free") {
      const words = place.kind === "problem" ? place.message : `${plan.branch} is checked out in your project folder now. Look again, then land it.`;
      settle("refused", words);
      return refuse(place.kind === "problem" ? place.reason : "occupied", words);
    }
    const last = beforeSwap();
    if (!last.ok) { settle("refused", last.message); return last; }
    const swapped = await git(["update-ref", "--no-deref", "-m", `toolroll: land ${plan.taskId}`, plan.ref, commit, plan.old]);
    if (swapped.code !== 0) return notSwapped();
    settle("landed", plan.kind === "undo" ? "Undone." : "Landed.");
    return { ok: true, replayed: false, kind: plan.kind, ref: plan.ref, branch: plan.branch, commit, old: plan.old, mode: "ref", warning: null, handoff: null };
  });
}

/** Keep `commit` at `ref` (Toolroll's own refs/toolroll/land/ namespace): created when absent, else moved from exactly
 * what it was read as, never following a symbolic ref; true once the ref names the commit. */
async function keepAt(git: Git, ref: string, commit: string, why: string): Promise<boolean> {
  const was = await git(["rev-parse", "--verify", "-q", ref]);
  const old = was.code === 0 ? was.stdout.trim() : "0".repeat(40);
  if (old === commit) return true;
  if (was.code === 0 && !OID.test(old)) return false;
  const moved = await git(["update-ref", "--no-deref", "-m", why, ref, commit, old]);
  return moved.code === 0;
}

/** Record kept handoff `id` of `rootId` as a landing, when its branch contains its commit now (settled landed in the same
 * transaction, so it never holds the project's landing lock), unless a landing of that task already records it (or
 * that same commit). True when it stands recorded. Only `land` calls it, after the caller's standing and the yes's key
 * are proved. It records where the branch already is; it grants nothing. */
async function reconcileHandoff(store: Store, git: Git, repo: string, rootId: string, id: number, actor: string, now: Date): Promise<boolean> {
  const one = handoffsOf(store, repo, rootId).find(row => row.id === id);
  if (one === undefined || (await git(["merge-base", "--is-ancestor", one.commit, one.ref])).code !== 0) return false;
  return store.transact(() => {
    const recorded = intents(store, "task_id = ?", [rootId]).find(intent => intent.fromHandoff === one.id);
    if (recorded !== undefined) return settledOf(store, recorded.id)?.outcome.startsWith("landed") === true;
    if (landedCommits(store, rootId).has(one.commit)) return false;
    const intent = recordActionWhole(store.handle, { at: now.toISOString(), actor, repo, taskId: rootId, runId: one.run, action: LAND_INTENT, outcome: "pending", source: "request" },
      { v: 1, kind: "land", key: one.key, ref: one.ref, old: one.old, commit: one.commit, mode: "ref", policy: "squash", candidate: one.candidate, fromHandoff: one.id });
    recordActionWhole(store.handle, { at: now.toISOString(), actor: "toolroll", repo, taskId: rootId, runId: one.run, action: LAND_SETTLED, outcome: `${intent}:landed:brought-in`, source: "work" },
      { v: 1, words: "The person brought in the landing commit Toolroll made; recorded as landed." });
    return true;
  });
}

/** A git command a person can copy and paste, run in the recorded project folder: the folder exactly as recorded,
 * POSIX single-quoted (`'` as `'\''`), every other argument fixed words or a validated commit id. Null when the folder's
 * name holds a control, bidi or zero-width character: no command could be both exact and safe to show. */
/** A full commit id, or a throw: only ever a 40-hex OID goes into a command a person copies. */
function oidOrThrow(oid: string): string {
  if (!OID.test(oid)) throw new Error("not a commit id");
  return oid;
}
// The one set of characters no copyable command may hold: C0 and C1 controls and DEL, line and paragraph separators,
// bidi marks, overrides and isolates, and zero-width and invisible characters. The workbench refuses exactly the same
// set (tui/crates/toolroll-api/src/client.rs hidden_or_control; test/attacks/local-landing.slow.test.ts holds the two
// together), so a command Toolroll writes is always one the workbench shows whole (everyday-9 C2).
const UNSAFE_IN_COMMAND = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/;
/** Whether `text` holds a character no command a person copies may hold (UNSAFE_IN_COMMAND). */
export const unsafeInCommand = (text: string): boolean => UNSAFE_IN_COMMAND.test(text);
export function gitCommand(folder: string, args: readonly string[]): string | null {
  if (UNSAFE_IN_COMMAND.test(folder)) return null;
  return ["git", "-C", `'${folder.replace(/'/g, "'\\''")}'`, ...args].join(" ");
}
/** What to say instead of a command when the folder's name can't be written safely in one (Save as branch says it too). */
export const UNSAFE_FOLDER = (what: string) => `Toolroll can't write a safe command for this folder's name; run ${what} in your project folder.`;
/** The exact command that brings a handed-off landing commit onto the branch the project folder has checked out. */
function handoffCommand(folder: string, commit: string): string | null {
  return gitCommand(folder, ["merge", "--ff-only", oidOrThrow(commit)]);
}
/** The words for a handoff's command, or what to run instead when no command can be written safely. */
export function handoffWords(handoff: { command: string | null }, commit: string): string {
  return handoff.command === null ? UNSAFE_FOLDER(`git merge --ff-only ${commit}`) : `To bring it in: ${handoff.command}`;
}

type Handoff = { id: number; task: string; run: number; key: string; ref: string; old: string; commit: string; keep: string; folder: string; candidate: string; settled: boolean };
/** Every recorded handoff of the project (pending or settled), newest first. */
function handoffRows(store: Store, repo: string, taskId?: string): Handoff[] {
  return store.handle.prepare(`SELECT id,detail,task_id,run_id FROM action_ledger WHERE repo = ? AND action = ?${taskId === undefined ? "" : " AND task_id = ?"} ORDER BY id DESC`)
    .all(...(taskId === undefined ? [repo, LAND_HANDOFF] : [repo, LAND_HANDOFF, taskId])).flatMap(row => {
      try {
        const d = JSON.parse(String(row["detail"] ?? "null")) as Record<string, unknown>;
        const ok = d["v"] === 1 && typeof d["key"] === "string" && typeof d["ref"] === "string" && typeof d["old"] === "string" && OID.test(d["old"]) && typeof d["commit"] === "string" && OID.test(d["commit"])
          && typeof d["keep"] === "string" && typeof d["folder"] === "string" && typeof d["candidate"] === "string" && OID.test(d["candidate"]);
        const id = Number(row["id"]);
        const settled = ok && store.handle.prepare("SELECT 1 AS hit FROM action_ledger WHERE action = ? AND outcome = ? LIMIT 1").get(LAND_HANDOFF_SETTLED, `${id}:kept`) !== undefined;
        return ok ? [{ id, task: String(row["task_id"]), run: Number(row["run_id"]), key: d["key"] as string, ref: d["ref"] as string, old: d["old"] as string, commit: d["commit"] as string,
          keep: d["keep"] as string, folder: d["folder"] as string, candidate: d["candidate"] as string, settled }] : [];
      } catch { return []; }
    });
}
/** The landing commits Toolroll made and kept for people to bring in themselves (settled handoffs), newest first. */
export function handoffsOf(store: Store, repo: string, taskId?: string): Handoff[] {
  return handoffRows(store, repo, taskId).filter(one => one.settled);
}
/** The newest landing commit Toolroll made and kept for this task's accepted result (`candidate`), for the person to
 * bring in themselves: the branch it is for and the exact command (handoffWords: the recorded folder, the kept commit),
 * or null. Display only: the task page reads it after a Land (redirect-after-POST); it lands and decides nothing. None
 * in Fast mode, which lands in the folder itself: a commit handed over before the switch would only hide Land. */
export function keptHandoffOf(store: Store, repo: string, rootId: string, candidate: string | null): { commit: string; branch: string; command: string | null; words: string } | null {
  if (candidate === null || !OID.test(candidate) || ownerMode(store) === "fast") return null;
  const one = handoffsOf(store, repo, rootId).find(row => row.candidate === candidate);
  if (one === undefined) return null;
  const command = handoffCommand(one.folder, one.commit);
  return { commit: one.commit, branch: one.ref.replace(/^refs\/heads\//, ""), command, words: handoffWords({ command }, one.commit) };
}

class Refused extends Error {
  constructor(readonly result: { ok: false; reason: LandRefusal; message: string }) { super(result.message); }
}

/** The landing's one commit: exactly the bytes whose id the person read (the tree the checks ran on, the branch's commit
 * as its only parent, the fixed identity and time, the message), written as an object only (`hash-object`: no checkout,
 * index or ref is touched) and checked back: the same id, that tree, that one parent. */
async function squashCommit(git: Git, plan: LandingPlan, scratch?: string): Promise<{ ok: true; commit: string } | { ok: false; reason: LandRefusal; message: string }> {
  const squash = plan.squash!;
  if (squash.tree !== squash.checkedTree) return refuse("checks", "The commit Toolroll would land doesn't carry the files its checks ran on. Nothing landed.");
  const verified = await git(["rev-parse", "--verify", "-q", `${plan.candidate!}^{tree}`]);
  if (verified.code !== 0 || verified.stdout.trim() !== squash.checkedTree) return refuse("checks", "The result's files aren't the ones its checks ran on any more. Nothing landed.");
  // The bytes go through a private temporary file Toolroll writes (outside every checkout), removed after.
  const folder = mkdtempSync(join(scratch ?? tmpdir(), "toolroll-land-"));
  let written: Awaited<ReturnType<Git>>;
  try {
    const file = join(folder, "commit");
    writeFileSync(file, squashBody(squash.tree, plan.old, squash.time, squash.message), { encoding: "utf8", mode: 0o600, flag: "wx" });
    written = await git(["hash-object", "-t", "commit", "-w", "--", file]);
  } finally { rmSync(folder, { recursive: true, force: true }); }
  const commit = written.stdout.trim();
  if (written.code !== 0 || commit !== squash.commit) return refuse("stale", "The commit Toolroll would land isn't the one you read. Nothing landed; look again.");
  const shown = await git(["cat-file", "commit", commit]);
  const header = shown.stdout.split("\n\n")[0] ?? "";
  const parents = header.split("\n").filter(line => line.startsWith("parent ")).map(line => line.slice("parent ".length));
  if (shown.code !== 0 || !header.startsWith(`tree ${squash.checkedTree}\n`) || parents.length !== 1 || parents[0] !== plan.old) return refuse("git", "Toolroll couldn't make the landing commit.");
  return { ok: true, commit };
}

/** A commit on the branch's current commit that reverts exactly the landed range, made in a temporary detached checkout
 * (no hooks, no signing) that is always removed. */
async function revertCommit(git: Git, plan: LandingPlan, scratch?: string): Promise<{ ok: true; commit: string } | { ok: false; reason: LandRefusal; message: string }> {
  const reverts = plan.reverts!;
  // A checkout made elsewhere names the repository on one line, so Toolroll never works from one made for a folder whose
  // name holds a line break. Git before 2.48 stops at making it and later ones at using it: said the same, before either.
  if (/[\r\n]/.test(commonDirOf(plan.repo) ?? plan.repo)) {
    return refuse("moved", `Toolroll can't undo it in a folder with a line break in its name. ${UNSAFE_FOLDER(`git revert ${oidOrThrow(reverts.old)}..${oidOrThrow(reverts.landed)}`)}`);
  }
  const folder = mkdtempSync(join(scratch ?? tmpdir(), "toolroll-undo-"));
  const checkout = join(folder, "checkout");
  let added = false;
  try {
    const add = await git(["worktree", "add", "--detach", checkout, plan.old]);
    added = add.code === 0;
    if (!added) return refuse("git", "Toolroll couldn't make a temporary checkout for the undo.");
    const identity = ["-c", "user.name=Toolroll", "-c", "user.email=undo@toolroll.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"];
    const reverted = await git([...identity, "revert", "--no-edit", "--no-commit", `${reverts.old}..${reverts.landed}`], checkout);
    if (reverted.code !== 0) {
      await git(["revert", "--abort"], checkout);
      const range = `${oidOrThrow(reverts.old)}..${oidOrThrow(reverts.landed)}`;
      const command = gitCommand(plan.repo, ["revert", range]);
      return refuse("moved", `Undoing it conflicts with later changes on ${plan.branch}. ${command === null ? UNSAFE_FOLDER(`git revert ${range}`) : `To undo it yourself: ${command}`}`);
    }
    const committed = await git([...identity, "commit", "--no-verify", "--allow-empty", "-m", `Undo landing of ${plan.taskId} (${short(reverts.old)}..${short(reverts.landed)})`], checkout);
    const head = await git(["rev-parse", "--verify", "-q", "HEAD^{commit}"], checkout);
    const commit = head.stdout.trim();
    if (committed.code !== 0 || head.code !== 0 || !OID.test(commit)) return refuse("git", "Toolroll couldn't make the undo commit.");
    return { ok: true, commit };
  } finally {
    // A repository-wide prune could also forget an unrelated held checkout.
    await cleanupTemporaryCheckout(checkout, folder, added ? () => git(["worktree", "remove", checkout]) : undefined);
  }
}

/** The page's bounded git read (task-base.ts readGit): its output, or null when git can't say. */
type GitLook = (cwd: string, args: readonly string[]) => string | null;

export function landedStanding(store: Store, rootId: string, read?: GitLook): { words: string; reverted: boolean } | null {
  const landed = landingOf(store, rootId);
  if (landed === null) return null;
  const where = `Landed on ${landed.intent.ref.replace(/^refs\/heads\//, "")} (${short(landed.intent.commit)})`;
  if (landed.undone) return { words: `${where}, then undone.`, reverted: false };
  const reverted = read !== undefined && revertedOnBranch(landed.intent.repo, landed.intent.ref, landed.intent, read);
  return { words: reverted ? `${where} · a later commit reverted it` : `${where}.`, reverted };
}

/**
 * Whether a later commit on `ref` exactly reverted a one-commit landing (`commit`, whose only parent is `old`), proved
 * from the commits themselves (everyday-9 #3): one commit on `ref` that descends from the landing (`--ancestry-path`:
 * a merged side branch that never saw the landing can't count, though it may hold the same change) changes exactly the
 * same files, each from the landing's after-state back to its before-state (the same modes and blob ids, swapped). Ancestry alone never says
 * this — an ordinary revert leaves the landing in the branch's history. Display only: it never undoes, lands or allows
 * anything. Anything git can't say (a timeout, too much output, more than 50 later commits to look at) claims nothing.
 */
export function revertedOnBranch(repo: string, ref: string, landing: { old: string; commit: string }, read: GitLook): boolean {
  if (!OID.test(landing.old) || !OID.test(landing.commit) || !ref.startsWith("refs/heads/")) return false;
  const parents = read(repo, ["rev-list", "--parents", "-n", "1", landing.commit])?.split(" ") ?? [];
  if (parents.length !== 2 || parents[0] !== landing.commit || parents[1] !== landing.old) return false;
  const changes = (raw: string): string[] | null => {
    const lines = raw.split("\n").filter(line => line.startsWith(":"));
    const keys: string[] = [];
    for (const line of lines) {
      const match = /^:(\d{6}) (\d{6}) ([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) [A-Z]\d*\t(.+)$/.exec(line);
      if (match === null) return null;
      keys.push(`${match[1]} ${match[2]} ${match[3]} ${match[4]}\t${match[5]}`);
    }
    return keys.sort();
  };
  const own = read(repo, ["diff-tree", "-r", "--no-renames", "--no-abbrev", "--no-commit-id", "--no-ext-diff", "--no-textconv", landing.commit]);
  const mine = own === null ? null : changes(own);
  if (mine === null || mine.length === 0) return false;
  // The exact inverse: every file back from the landing's after-state to its before-state.
  const inverse = mine.map(key => { const [modes, path] = key.split("\t"); const [m1, m2, s1, s2] = modes!.split(" "); return `${m2} ${m1} ${s2} ${s1}\t${path}`; }).sort().join("\n");
  const later = read(repo, ["log", "--no-show-signature", "--no-merges", "--ancestry-path", "-n", "50", "--format=%x01%H", "--raw", "--no-renames", "--no-abbrev", "--no-ext-diff", "--no-textconv", `${landing.commit}..${ref}`]);
  if (later === null) return false;
  return later.split("\u0001").slice(1).some(entry => changes(entry.slice(entry.indexOf("\n") + 1))?.join("\n") === inverse);
}

/**
 * Whether a completed task's work is already on its project's branch though Toolroll didn't land it (everyday-9 A3): the
 * branch contains the result's commit (the person merged it themselves) or a landing commit Toolroll handed them. For
 * display only ("Landed on main (abc1234)"): it never accepts, completes or lands anything, and nothing reads it for a decision. The
 * branch is the recorded destination, else the one the project folder stands on; `read` is the page's bounded git read
 * (null when git can't say: then nothing is claimed).
 */
export function recognisedOnBranch(store: Store, repo: string, rootId: string, candidate: string | null,
  read: GitLook): { words: string; reverted: boolean } | null {
  if (candidate === null || !OID.test(candidate)) return null;
  const recorded = recordedDestination(store, repo)?.ref ?? null;
  const ref = recorded ?? (() => { const head = read(repo, ["symbolic-ref", "-q", "HEAD"]); return head !== null && head.startsWith("refs/heads/") ? head : null; })();
  if (ref === null || !landableBranch(ref.slice("refs/heads/".length))) return null;
  // Its own commit merged by hand, or a landing commit Toolroll handed over and the person brought in. Said as history
  // ("Landed on main (abc1234)"), never as "its changes are on main now" (everyday-9 #3); a handed-over commit, which is
  // exactly one commit on the branch's old commit, also says when a later commit exactly reverted it.
  const handed = handoffsOf(store, repo, rootId).filter(one => one.candidate === candidate && one.ref === ref);
  const found = [{ commit: candidate, old: null as string | null }, ...handed.map(one => ({ commit: one.commit, old: one.old }))]
    .find(one => read(repo, ["merge-base", "--is-ancestor", one.commit, ref]) !== null);
  if (found === undefined) return null;
  const reverted = found.old !== null && revertedOnBranch(repo, ref, { old: found.old, commit: found.commit }, read);
  const where = `Landed on ${ref.slice("refs/heads/".length)} (${short(found.commit)})`;
  return { words: reverted ? `${where} · a later commit reverted it` : where, reverted };
}

/**
 * A task's landing history: the one answer the task page, its "Can I merge?" checklist, its result's review controls,
 * `task show` and the workbench read, kept apart from whether it could land now (everyday-9 E1). `landed`: its work is
 * on the branch as Toolroll recorded it, or as Toolroll recognises it there (merged by hand, or its handed-off commit
 * brought in: `recorded` false); `reverted`: a later commit exactly reverted it (revertedOnBranch). A landing undone
 * through Toolroll reads "…, then undone." with `landed` false. `candidate` is the accepted result's commit (null when
 * the task isn't complete): `landed` holds only for that exact result, so a later revision's work never reads as landed
 * because an earlier one did (its words still say the history). Display only: it never lands, undoes or allows anything.
 */
export type LandingHistory = { words: string; landed: boolean; reverted: boolean; recorded: boolean };
export function landingHistoryOf(store: Store, repo: string, rootId: string, candidate: string | null, read: GitLook): LandingHistory | null {
  const record = landingOf(store, rootId);
  if (record === null || record.undone) {
    const onBranch = recognisedOnBranch(store, repo, rootId, candidate, read);
    if (onBranch !== null) return { ...onBranch, landed: true, recorded: false };
  }
  const standing = landedStanding(store, rootId, read);
  return standing === null ? null : { ...standing, landed: record !== null && !record.undone && candidate !== null && record.intent.candidate === candidate, recorded: true };
}

/** Whether a landing commit Toolroll handed the person is on its branch now (they brought it in) with no landing record
 * yet: the page offers Undo, whose yes records it as landed first (reconcileHandoff). Display only. */
export function broughtInOnBranch(store: Store, repo: string, rootId: string, read: GitLook): boolean {
  const landed = landedCommits(store, rootId);
  return handoffsOf(store, repo, rootId).some(one => !landed.has(one.commit) && read(repo, ["merge-base", "--is-ancestor", one.commit, one.ref]) !== null);
}

// ---- Land when clean (plan-v2 §Slice B #5, v199 `pending_local_land` table) ----------------------------------------

export type PendingLocalLandRow = {
  taskId: string;
  repo: string;
  ref: string;
  candidate: string;
  receipt: string;
  completion: string;
  bindingsJson: string;
  requestedBy: string;
  requestedAt: string;
  accountGen: number;
  authorityKind: "person" | "local" | "passkey";
  localGen: number | null;
  lastError: string | null;
  lastTryAt: string | null;
};

function readPendingRow(raw: Record<string, unknown> | undefined): PendingLocalLandRow | null {
  if (raw === undefined) return null;
  const kind = raw["authority_kind"];
  if (kind !== "person" && kind !== "local" && kind !== "passkey") return null;
  return {
    taskId: String(raw["task_id"]),
    repo: String(raw["repo"]),
    ref: String(raw["ref"]),
    candidate: String(raw["candidate"]),
    receipt: String(raw["receipt"]),
    completion: String(raw["completion"]),
    bindingsJson: String(raw["bindings_json"]),
    requestedBy: String(raw["requested_by"]),
    requestedAt: String(raw["requested_at"]),
    accountGen: Number(raw["account_gen"]),
    authorityKind: kind,
    localGen: raw["local_gen"] == null ? null : Number(raw["local_gen"]),
    lastError: raw["last_error"] == null ? null : String(raw["last_error"]),
    lastTryAt: raw["last_try_at"] == null ? null : String(raw["last_try_at"]),
  };
}

export function pendingLocalLandOf(store: Store, taskId: string): PendingLocalLandRow | null {
  return readPendingRow(store.handle.prepare("SELECT * FROM pending_local_land WHERE task_id = ?").get(taskId));
}

/**
 * Queue an accepted, checked, fast-forwardable task to land automatically on the next tick once the project's
 * checked-out folder becomes clean (`pending_local_land`). Re-verifies standing, Fast mode, acceptance, checks,
 * authority kind, account generation, local generation (for local-owner requests), and FF ancestry.
 */
export async function queueLandWhenClean(
  store: Store,
  taskId: string,
  input: { into?: string },
  authority: LandAuthority,
  access: { repos: readonly string[] | null },
  now: Date,
  options: Options,
): Promise<{ ok: true; pending: PendingLocalLandRow; message: string } | { ok: false; reason: LandRefusal; message: string }> {
  if (authority.kind === "passkey") {
    return refuse("authority", "Land when clean isn't available for one-time passkey requests.");
  }
  if (ownerMode(store, now) !== "fast") {
    return refuse("stale", "Land when clean is only available in Fast mode.");
  }
  const assignment = assignmentOf(store, taskId, now, { principal: "operator", repos: access.repos, includeUnplaced: false }, options.root);
  if (assignment === null) return refuse("not-found", `No task \`${taskId}\` in your projects.`);
  const repo = assignment.repo;
  if (repo === null) return refuse("destination", "This task's project isn't a local Git folder Toolroll can land in.");
  const who = standing(store, authority, repo);
  if (!who.ok) return who;
  if (publishesThroughPullRequests(store, repo)) return refuse("pull-requests", PULL_REQUESTS_INSTEAD);
  const project = projectOf(store, repo);
  if (project === null) return refuse("destination", "This task's project isn't a local Git folder Toolroll can land in.");
  const receipt = assignment.receipt;
  if (assignment.state !== "complete" || assignment.completion === null || receipt === null) return refuse("not-complete", "Accept it first: only accepted work lands.");
  const candidate = receipt.head;
  if (candidate === null || !OID.test(candidate) || receipt.completionKind === "research-report") return refuse("nothing", "This result has no commit to land.");
  if (headBusy(project.common) || unfinished(store, repo)) return gitBusy;
  const checksOk = receipt.checks.status === "passed" || (!projectCheckSet(store, project.repo) && receipt.checks.status === "not-run");
  if (!checksOk) return refuse("checks", "Only work whose checks passed on its exact commit lands.");
  const git = gitFor(project.repo, options.git);
  const destination = await destinationOf(store, project, git, input.into);
  if (!destination.ok) return destination;
  const branch = destination.ref.slice("refs/heads/".length);
  const oldRead = await git(["rev-parse", "--verify", "-q", `${destination.ref}^{commit}`]);
  const old = oldRead.stdout.trim();
  if (oldRead.code !== 0 || !OID.test(old)) return refuse("destination", `There's no branch \`${branch}\` in this project.`);
  const ancestor = await git(["merge-base", "--is-ancestor", old, candidate]);
  if (ancestor.code === 1) return refuse("moved", MOVED_MSG(branch, old));
  if (ancestor.code !== 0) return refuse("git", "Toolroll couldn't compare the commits.");

  const bindingsJson = JSON.stringify(checkBindingsOf(store, project.repo));
  const stamp = now.toISOString();
  let pending: PendingLocalLandRow;
  try {
    pending = store.transact(() => {
      const modeNow = ownerModeSetting(store, now);
      if (modeNow.mode !== "fast" || modeNow.owner === null) throw new Refused(refuse("stale", "Land when clean is only available in Fast mode."));
      const again = standing(store, authority, repo);
      if (!again.ok) throw new Refused(again);
      const accountName = again.actor.replace(/^operator:/, "");
      if (modeNow.owner !== accountName) throw new Refused(refuse("authority", "Only the install owner can queue Land when clean."));
      const account = store.accountOf(accountName);
      if (account === null || account.revokedAt !== null || account.role !== "approver") {
        throw new Refused(refuse("authority", "Your access changed. Sign in again."));
      }
      let accountGen = account.generation;
      let localGen: number | null = null;
      if (authority.kind === "local") {
        const local = localActNow(store, "land-task");
        if (local === null || local.account !== accountName) throw new Refused(refuse("authority", LOCAL_OWNER_LAPSED));
        accountGen = local.accountGeneration;
        localGen = local.localGeneration;
      } else {
        accountGen = authority.who.generation;
      }
      store.handle.prepare(`
        INSERT INTO pending_local_land
          (task_id, repo, ref, candidate, receipt, completion, bindings_json, requested_by, requested_at, account_gen, authority_kind, local_gen, last_error, last_try_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)
        ON CONFLICT(task_id) DO UPDATE SET
          repo = excluded.repo,
          ref = excluded.ref,
          candidate = excluded.candidate,
          receipt = excluded.receipt,
          completion = excluded.completion,
          bindings_json = excluded.bindings_json,
          requested_by = excluded.requested_by,
          requested_at = excluded.requested_at,
          account_gen = excluded.account_gen,
          authority_kind = excluded.authority_kind,
          local_gen = excluded.local_gen,
          last_error = NULL,
          last_try_at = NULL
      `).run(taskId, project.repo, destination.ref, candidate, receipt.digest, assignment.completion!.digest, bindingsJson, accountName, stamp, accountGen, authority.kind, localGen);
      store.recordAction({
        at: stamp,
        actor: again.actor,
        repo: project.repo,
        taskId: assignment.rootId,
        runId: receipt.runId,
        action: LAND_WHEN_CLEAN_QUEUED,
        outcome: destination.ref,
        source: "work",
        detail: `${short(candidate)} queued to land on ${branch} once clean (${authority.kind})`,
      });
      return pendingLocalLandOf(store, taskId)!;
    });
  } catch (error) {
    if (error instanceof Refused) return error.result;
    throw error;
  }
  return { ok: true, pending, message: `Queued to land on ${branch} automatically once your project folder is clean.` };
}

function readLocalModeRow(store: Store): { owner: string; generation: number; enabled: boolean; initializedAt: string; changedAt: string } | null {
  const row = store.handle.prepare("SELECT owner, generation, enabled, initialized_at, changed_at FROM local_mode WHERE id = 1").get();
  if (row === undefined) return null;
  return {
    owner: String(row["owner"]),
    generation: Number(row["generation"]),
    enabled: Number(row["enabled"]) === 1,
    initializedAt: String(row["initialized_at"]),
    changedAt: String(row["changed_at"]),
  };
}

/**
 * Tick pass: try every queued "Land when clean" entry. Re-proves Fast mode, owner standing, persisted authority kind
 * (including local-mode generation for local-owner requests), receipt, checks and cleanliness before landing in place;
 * reconciles crashed in-place intents first; leaves dirty/unresolved entries waiting; cancels stale or unauthorized
 * entries cleanly and never counts a manual handoff as a completed landing.
 */
export async function runPendingLocalLands(
  store: Store,
  now: Date,
  options: Options,
): Promise<{ landed: string[]; waiting: string[]; cancelled: string[] }> {
  const pendingRows = store.handle.prepare("SELECT * FROM pending_local_land ORDER BY requested_at ASC").all().map(readPendingRow).filter((one): one is PendingLocalLandRow => one !== null);
  const landed: string[] = [];
  const waiting: string[] = [];
  const cancelled: string[] = [];
  const cancelRow = (row: PendingLocalLandRow, why: string) => {
    store.transact(() => {
      store.handle.prepare("DELETE FROM pending_local_land WHERE task_id = ?").run(row.taskId);
      store.recordAction({
        at: now.toISOString(),
        actor: "toolroll",
        repo: row.repo,
        taskId: row.taskId,
        runId: null,
        action: LAND_WHEN_CLEAN_CANCELLED,
        outcome: "cancelled",
        source: "work",
        detail: why.slice(0, 500),
      });
    });
    cancelled.push(row.taskId);
  };
  for (const row of pendingRows) {
    if (publishesThroughPullRequests(store, row.repo)) { cancelRow(row, PULL_REQUESTS_INSTEAD); continue; }
    // Require Fast mode and single live install owner matching the requester at retry time.
    const modeNow = ownerModeSetting(store, now);
    const live = liveInstallOwner(store, now);
    if (modeNow.mode !== "fast" || !live.ok || live.owner !== row.requestedBy) {
      cancelRow(row, "Fast mode is off or ownership changed since Land when clean was requested.");
      continue;
    }
    if (row.authorityKind !== "person" && row.authorityKind !== "local") {
      cancelRow(row, "Saved authority kind can't be retried automatically.");
      continue;
    }
    const verified = verifyApproverStanding(store, row.requestedBy, row.accountGen, [row.repo]);
    if (!verified.ok) { cancelRow(row, "Approver standing or account generation changed."); continue; }
    if (row.authorityKind === "local") {
      const localMode = readLocalModeRow(store);
      if (row.localGen === null || !localModeOn(store) || !localBindingStands(localMode, { account: row.requestedBy, localGeneration: row.localGen })) {
        cancelRow(row, LOCAL_OWNER_LAPSED);
        continue;
      }
    }
    // Reconcile any crashed unfinished landing before reading the plan (Codex finding 6): a proven completed in-place
    // landing recovers as landed instead of looking like a moved branch; partial states stay explicitly unresolved.
    const busy = await locked(row.repo, () => settleUnfinished(store, row.repo, now, options));
    const blocked = busy?.message ?? unresolvedLandingForRepo(store, row.repo)?.words;
    if (blocked) {
      store.handle.prepare("UPDATE pending_local_land SET last_error = ?, last_try_at = ? WHERE task_id = ?").run(blocked, now.toISOString(), row.taskId);
      waiting.push(row.taskId);
      continue;
    }
    const branch = row.ref.startsWith("refs/heads/") ? row.ref.slice("refs/heads/".length) : row.ref;
    const read = await readLanding(store, row.taskId, { repos: [row.repo] }, now, { ...options, into: branch });
    if (!read.ok) {
      if (read.reason === "busy" || read.reason === "dirty" || read.reason === "unresolved") {
        store.handle.prepare("UPDATE pending_local_land SET last_error = ?, last_try_at = ? WHERE task_id = ?").run(read.message, now.toISOString(), row.taskId);
        waiting.push(row.taskId);
        continue;
      }
      if (read.reason === "nothing") {
        store.handle.prepare("DELETE FROM pending_local_land WHERE task_id = ?").run(row.taskId);
        landed.push(row.taskId);
        continue;
      }
      cancelRow(row, read.message);
      continue;
    }
    if (!("plan" in read)) {
      store.handle.prepare("DELETE FROM pending_local_land WHERE task_id = ?").run(row.taskId);
      landed.push(row.taskId);
      continue;
    }
    const plan = read.plan;
    if (plan.mode === "handoff") {
      cancelRow(row, "In-place landing is no longer available (Fast mode is off).");
      continue;
    }
    if (plan.candidate !== row.candidate || plan.receipt !== row.receipt || plan.completion !== row.completion || plan.ref !== row.ref || JSON.stringify(plan.bindings) !== row.bindingsJson) {
      cancelRow(row, "The task result, destination, or project checks changed since Land when clean was requested.");
      continue;
    }
    const done = row.authorityKind === "local"
      ? await asLocalOwner(
        {
          account: row.requestedBy,
          localGeneration: row.localGen!,
          accountGeneration: row.accountGen,
          transport: "browser",
          act: "land-task",
          sessionHash: null,
          request: null,
        },
        () => land(store, row.taskId, { key: plan.key, into: branch, requireInPlace: true }, { kind: "local" }, { repos: [row.repo] }, now, options),
      )
      : await land(store, row.taskId, { key: plan.key, into: branch, requireInPlace: true }, { kind: "person", who: verified.who }, { repos: [row.repo] }, now, options);
    if (done.ok) {
      if (done.handoff !== null || done.mode === "handoff") {
        cancelRow(row, "Landing produced a manual handoff instead of completing in place.");
      } else {
        store.handle.prepare("DELETE FROM pending_local_land WHERE task_id = ?").run(row.taskId);
        landed.push(row.taskId);
      }
    } else if (done.reason === "busy" || done.reason === "dirty" || done.reason === "unresolved") {
      store.handle.prepare("UPDATE pending_local_land SET last_error = ?, last_try_at = ? WHERE task_id = ?").run(done.message, now.toISOString(), row.taskId);
      waiting.push(row.taskId);
    } else {
      cancelRow(row, done.message);
    }
  }
  return { landed, waiting, cancelled };
}
