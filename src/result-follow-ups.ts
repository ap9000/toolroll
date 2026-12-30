import { ledgerPageEnd } from "./follow-up-beat.js";
import { projectTurn } from "./loop-yield.js";
import { resultRowsOf } from "./sqlite-telemetry.js";
import { cleanupTemporaryCheckout } from "./checkout-hold.js";
import { wholeChangeBaseOf } from "./task-base.js";
/** Follow-ups on any result: "Run checks" and "Add tests".
 *
 * Run checks runs the project's quick or full check on the result's exact
 * commit, in a fresh checkout, after the build has finished. A person (or a
 * pull request opening) asks; the ask is a ledger entry; a worker runs it
 * once and seals its log and a receipt beside the result. A pass upgrades
 * what the result's Checks row says; a failure stays visible. Nothing here
 * rewrites the build's own check or reruns crew work.
 *
 * Add tests files a small task, unapproved like any other filing, to write
 * tests for that change. */
import { keepCheckScreenshots } from "./check-screenshots.js";
import { CHECK_RECOVERY_HELD, readCheckRecoveryHoldsForRun, type ReadCheckRecoveryHolds } from "./check-recovery-hold.js";
import type { CheckAccess } from "./check-access.js";
import { widerThan } from "./check-access.js";
import { localChecksStanding, LocalChecksLapsed } from "./local-checks.js";
import { recheckStanding } from "./check-only-standing.js";
import { actualCheckAccess, checkoutLaunchOf, checkoutRunner, ranAtLine, widestRan } from "./invoke.js";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Runner } from "./backend.js";
import type { Store, VerifyCommand } from "./store.js";
import { verifyCommandAt } from "./store.js";
import { refArchived } from "./task-archive.js";
import { belongsToRelease } from "./release-authority.js";
import type { ExecResult } from "./exec.js";
import { neverRan, run as execRun } from "./exec.js";
import { hardenedGit } from "./teardown-git.js";
import { approvedCommandShell, SETUP_ENV_DENYLIST, setupEnvAllowlistFor } from "./builder.js";
import { watchCheck } from "./check-display.js";
import { runWithIsolatedDatabase } from "./child-database.js";
import { boundStreamHeadTail, readVerifiedArtifact, redactSecretLines, scanForSecrets, storeEvidence } from "./evidence.js";
import { CHECK_LEVEL_WORDS, checkCommandFor, quickVerifyKey, repoClause, repoOfRun, runCheckLevel, type CheckLevel } from "./check-levels.js";
import { fileTaskProposal } from "./proposal.js";
import { waitOnParent } from "./follow-up-parent.js";

export const CHECKS_REQUESTED = "checks requested";
export const CHECKS_STARTED = "checks started";
export const CHECKS_FINISHED = "checks finished";
export const FOLLOW_UP_LOG = "follow-up check log v1";
export const FOLLOW_UP_RECEIPT = "follow-up check receipt v1";
export const ADD_TESTS_ACTION = "tests task filed";
/** A started check with no result after its time limit and this grace didn't finish. */
const ABANDONED_GRACE_MS = 10 * 60_000;

export type RunLevel = Exclude<CheckLevel, "off">;
/** How a batch check (batch-checks.ts) reached this result's outcome. `together`: one check on a temporary
 * merge of `members`; `split`: its batch failed, so it was checked on its own; `conflict`: it couldn't be merged
 * with the others, so it was checked on its own; `alone`: nothing joined it within the window. */
export type BatchFacts = { mode: "together" | "split" | "conflict" | "alone"; tested: string; base: string | null; members: { task: string; run: number; head: string }[] };
export type FollowUpCheck = {
  request: number; runId: number; level: RunLevel; head: string; actor: string; at: string; why: "person" | "pull-request" | "batch" | "recheck" | "local-owner";
  /** The approved command's digest when checks were asked for: only that exact command runs. */
  digest: string;
  state: "waiting" | "running" | "passed" | "failed" | "not-run"; exitCode: number | null; logArtifactId: number | null; note: string | null;
  /** A batch request: the project base it is merged onto. */
  base?: string | null;
  /** The commit the check actually ran on: the result's own, or a temporary batch commit. Null until it ran. */
  tested?: string | null;
  /** From the sealed receipt of a batch check. */
  batch?: BatchFacts | null;
  /** A failure under a check command approved again since (its digest is no longer the approved one): it still reads as a
   * failure everywhere a failure blocks, but what the result's checks say is out of date, not failed. */
  outdated?: true;
};
type Refusal = { ok: false; reason: string; message: string };
const refuse = (reason: string, message: string): Refusal => ({ ok: false, reason, message });

type LedgerRow = { id: number; actor: string; at: string; outcome: string; detail: string | null; action: string };
function ledgerFor(store: Store, runId: number): LedgerRow[] {
  const [where, params] = repoClause(repoOfRun(store, runId));
  const lines = resultRowsOf(store)?.ledger.get(runId);
  const rows = lines ? lines.filter(row => row["repo"] === (params[0] ?? null)
    && [CHECKS_REQUESTED, CHECKS_STARTED, CHECKS_FINISHED].includes(String(row["action"])))
    : store.handle.prepare(`SELECT id, actor, at, outcome, detail, action FROM action_ledger INDEXED BY action_ledger_run WHERE ${where} AND run_id = ? AND action IN (?, ?, ?) ORDER BY id`)
    .all(...params, runId, CHECKS_REQUESTED, CHECKS_STARTED, CHECKS_FINISHED);
  return rows.map(row => ({ id: Number(row["id"]), actor: String(row["actor"]), at: String(row["at"]), outcome: String(row["outcome"]),
      detail: row["detail"] === null ? null : String(row["detail"]), action: String(row["action"]) }));
}

/** Every follow-up check a result has had, oldest first, as the ledger and its sealed receipts say. */
// `asOf`: the follow-ups as they stood at that moment, under the commands approved then (a historical completion).
export function followUpChecksOf(store: Store, runId: number, now: Date = new Date(), root?: string, asOf?: Date): FollowUpCheck[] {
  const rows = asOf === undefined ? ledgerFor(store, runId) : ledgerFor(store, runId).filter(row => Date.parse(row.at) <= asOf.getTime());
  const receipts = new Map<number, { exitCode: number | null; ran: boolean; log: number | null; head: string | null; tested: string | null; batch: BatchFacts | null }>();
  if (root !== undefined) {
    for (const artifact of store.artifactsFor(runId).filter(one => one.kind === "structured-output" && one.capture === FOLLOW_UP_RECEIPT)) {
      const read = readVerifiedArtifact(root, artifact);
      if (!read.ok) continue;
      try {
        const body = JSON.parse(read.content.toString("utf8")) as { request?: unknown; head?: unknown; tested?: unknown; result?: { ran?: unknown; exitCode?: unknown }; log?: { artifactId?: unknown }; batch?: unknown };
        if (typeof body.request !== "number") continue;
        const head = typeof body.head === "string" ? body.head : null;
        receipts.set(body.request, { ran: body.result?.ran === true, exitCode: typeof body.result?.exitCode === "number" ? body.result.exitCode : null,
          log: typeof body.log?.artifactId === "number" ? body.log.artifactId : null, head,
          tested: typeof body.tested === "string" ? body.tested : head, batch: batchFactsOf(body.batch, runId, head) });
      } catch { /* an unreadable receipt upgrades nothing */ }
    }
  }
  // A pass stands only while its saved log still verifies and the command it ran is still the approved one, the same
  // bar the build's own check receipt meets (verification-evidence.ts): otherwise it can't be read as a pass now.
  const repo = root === undefined ? null : repoOfRun(store, runId);
  const logVerifies = (artifactId: number | null): boolean => {
    if (root === undefined || artifactId === null) return false;
    const artifact = store.getArtifact(artifactId);
    return artifact !== null && artifact.run === runId && artifact.kind === "structured-output" && artifact.capture === FOLLOW_UP_LOG && artifact.captureStatus !== "failed" && readVerifiedArtifact(root, artifact).ok;
  };
  const stillApproved = (level: RunLevel, digest: string): boolean => {
    if (repo === null) return false;
    try {
      if (asOf === undefined) return checkCommandFor(store, repo, level).command?.digest === digest;
      const then = (level === "quick" ? verifyCommandAt(store, quickVerifyKey(repo), asOf) : null) ?? verifyCommandAt(store, repo, asOf);
      return then?.digest === digest;
    } catch { return false; }
  };
  return rows.filter(row => row.action === CHECKS_REQUESTED && (row.outcome === "quick" || row.outcome === "full")).map(request => {
    const [head = "", why = "person", digest = "", recordedBase = ""] = (request.detail ?? "").split(" · ");
    const started = rows.find(row => row.action === CHECKS_STARTED && row.outcome === String(request.id)) ?? null;
    const finished = rows.find(row => row.action === CHECKS_FINISHED && row.outcome.startsWith(`${request.id}:`)) ?? null;
    const base = { request: request.id, runId, level: request.outcome as RunLevel, head, digest, actor: request.actor, at: request.at,
      why: why === "pull-request" ? "pull-request" as const : why === "batch" ? "batch" as const : why === "recheck" ? "recheck" as const : why === "local-owner" ? "local-owner" as const : "person" as const, exitCode: null, logArtifactId: null, note: null,
      ...(why === "batch" ? { base: /^[a-f0-9]{40}$/.test(recordedBase) ? recordedBase : null } : {}) };
    if (finished !== null) {
      const status = finished.outcome.slice(String(request.id).length + 1);
      const sealed = receipts.get(request.id) ?? null;
      // With the evidence at hand, only a sealed receipt can say passed: for this result's own commit, and,
      // for a batch, a batch that names this result.
      if (status === "passed" && root !== undefined && (sealed === null || !sealed.ran || sealed.exitCode !== 0 || (sealed.head !== null && sealed.head !== head)
        || (base.why === "batch" && sealed.batch === null) || !logVerifies(sealed.log) || !stillApproved(base.level, digest))) {
        return { ...base, state: "not-run" as const, note: "The saved check result could not be verified." };
      }
      const exit = /exit (\d+)/.exec(finished.detail ?? "");
      // Out of date only while a command stands that is approved again since (a command removed leaves the failure as it is).
      const outdated = status === "failed" && root !== undefined && asOf === undefined && repo !== null && !stillApproved(base.level, digest)
        && (() => { try { return checkCommandFor(store, repo, base.level).command !== null; } catch { return false; } })();
      return { ...base, ...(outdated ? { outdated: true as const } : {}), state: status === "passed" ? "passed" as const : status === "failed" ? "failed" as const : "not-run" as const,
        exitCode: exit === null ? sealed?.exitCode ?? null : Number(exit[1]), logArtifactId: sealed?.log ?? null, note: status === "not-run" ? finished.detail : null,
        ...(sealed === null ? {} : { tested: sealed.ran ? sealed.tested : null, batch: sealed.batch }) };
    }
    if (started !== null) {
      const limit = Number(/limit (\d+)/.exec(started.detail ?? "")?.[1] ?? 3_600_000);
      if (now.getTime() - Date.parse(started.at) > limit + ABANDONED_GRACE_MS) return { ...base, state: "not-run" as const, note: "The check didn't finish." };
      return { ...base, state: "running" as const };
    }
    return { ...base, state: "waiting" as const };
  });
}

/** A receipt's batch facts, only when they are whole and name this result at its own commit. */
function batchFactsOf(value: unknown, runId: number, head: string | null): BatchFacts | null {
  if (value === null || typeof value !== "object") return null;
  const raw = value as { mode?: unknown; tested?: unknown; base?: unknown; members?: unknown };
  const modes = ["together", "split", "conflict", "alone"] as const;
  const mode = modes.find(one => one === raw.mode);
  if (mode === undefined || typeof raw.tested !== "string" || !/^[a-f0-9]{40}$/.test(raw.tested) || !Array.isArray(raw.members)) return null;
  const members = raw.members.flatMap(one => {
    const m = one as { task?: unknown; run?: unknown; head?: unknown };
    return typeof m?.task === "string" && typeof m.run === "number" && typeof m.head === "string" ? [{ task: m.task, run: m.run, head: m.head }] : [];
  });
  if (members.length !== raw.members.length || !members.some(one => one.run === runId && one.head === head)) return null;
  // Checked on its own: the commit tested is the result's own.
  if (mode !== "together" && (members.length !== 1 || raw.tested !== head)) return null;
  return { mode, tested: raw.tested, base: typeof raw.base === "string" ? raw.base : null, members };
}

/** Whether a result can have checks run on it, and with which command. */
function checkTarget(store: Store, runId: number, level: RunLevel): { ok: true; repo: string; taskId: string; head: string; level: RunLevel; command: VerifyCommand; base: string | null } | Refusal {
  const run = store.getRun(runId);
  const ref = run === null ? null : store.refById(run.taskRef);
  if (run === null || ref === null) return refuse("unknown", "No such result.");
  if (run.finishedAt === null || run.headRevision === null || !/^[a-f0-9]{40}$/.test(run.headRevision)) return refuse("no-commit", "This result has no finished commit to check.");
  if (ref.repo === null) return refuse("unplaced", "This result isn't in a project, so there is no check to run.");
  // A put-away task (v145) runs no checks: asked for or already waiting, it is refused until restored.
  if (refArchived(store, ref.id)) return refuse("archived", "This task is put away. Restore it first.");
  const chosen = checkCommandFor(store, ref.repo, level);
  if (chosen.command === null) return refuse("no-check", `${ref.repo} has no approved ${level === "quick" ? "quick or full" : "full"} check. Set one in Settings → Projects → Checks.`);
  const base = (run.branch === null ? null : wholeChangeBaseOf(store, run.taskRef, run.branch)) ?? run.baseRevision;
  if (chosen.level === "quick" && base === null) return refuse("no-base", "This result has no saved task base. Restore it before running Quick checks.");
  return { ok: true, repo: ref.repo, taskId: ref.externalId, head: run.headRevision, level: chosen.level as RunLevel, command: chosen.command, base };
}

/** Ask for checks on a result's exact commit. Asking twice while one is waiting
 * or running returns the same request; a worker runs it once. */
export function requestFollowUpChecks(store: Store, input: { runId: number; level: RunLevel; actor: string; why?: "person" | "pull-request" | "recheck" | "local-owner" }, now: Date):
  { ok: true; request: number; level: RunLevel; existing: boolean } | Refusal {
  return store.transact(() => {
    const blocked = recoveryCheckBlock(store, input.runId);
    if (blocked !== null) return refuse("recovery-held", CHECK_RECOVERY_MESSAGE);
    const target = checkTarget(store, input.runId, input.level);
    if (!target.ok) return target;
    const open = followUpChecksOf(store, input.runId, now).find(one => one.level === target.level && one.head === target.head && (one.state === "waiting" || one.state === "running"));
    if (open !== undefined) return { ok: true as const, request: open.request, level: target.level, existing: true };
    const request = store.recordAction({ at: now.toISOString(), actor: input.actor, repo: target.repo, taskId: target.taskId, runId: input.runId,
      action: CHECKS_REQUESTED, outcome: target.level, source: "work", detail: `${target.head} · ${input.why ?? "person"} · ${target.command.digest}` });
    store.bumpWake();
    return { ok: true as const, request, level: target.level, existing: false };
  });
}

/** Requests nobody has started yet, oldest first. Batch requests wait for the batch pass (batch-checks.ts). */
export function waitingCheckRequests(store: Store, now: Date, only?: (repo: string | null) => boolean): FollowUpCheck[] {
  return waitingRequestsOfAnyKind(store, now, only).filter(one => one.why !== "batch");
}

/** Each connection's reading of the ledger's check requests, starts and recovery holds, through `through` (its highest id then). */
type RequestIndex = {
  through: number;
  unstarted: Map<string, { id: number; run: number }>;
  runRepo: Map<number, string>;
  hasRecoveryHeld: boolean;
};
const requestIndexes = new WeakMap<object, RequestIndex>();

/** Advance this connection's incremental action_ledger cursor for check requests/starts and recovery holds.
 * The ledger is append-only (triggers refuse UPDATE and DELETE) and has no index by action, so scanning only rows
 * added since `through` keeps every 5 s follow-up beat O(new rows) instead of scanning the whole ledger. Inside an
 * open transaction (rows that may yet roll back) it reads afresh and keeps nothing. */
function readRequestIndex(store: Store, pageTop?: number): RequestIndex {
  const db = store.handle as { isTransaction?: boolean };
  const open = db.isTransaction !== false;
  const kept = open ? undefined : requestIndexes.get(store);
  const index: RequestIndex = kept ?? { through: 0, unstarted: new Map(), runRepo: new Map(), hasRecoveryHeld: false };
  const top = pageTop ?? Number(store.handle.prepare("SELECT COALESCE(MAX(id), 0) AS top FROM action_ledger").get()?.["top"] ?? 0);
  // A ledger that went back (a restored database under the same connection): read it whole again.
  if (top < index.through) { index.through = 0; index.unstarted.clear(); index.runRepo.clear(); index.hasRecoveryHeld = false; }
  if (top > index.through) {
    const end = pageTop !== undefined && !open ? ledgerPageEnd(store, index.through, top) : top;
    for (const row of store.handle.prepare("SELECT id, action, run_id, outcome FROM action_ledger WHERE id > ? AND id <= ? AND action IN (?, ?, ?) ORDER BY id")
      .all(index.through, end, CHECKS_REQUESTED, CHECKS_STARTED, CHECK_RECOVERY_HELD)) {
      const action = String(row["action"]);
      if (action === CHECK_RECOVERY_HELD) { index.hasRecoveryHeld = true; continue; }
      if (row["run_id"] === null || row["run_id"] === undefined) continue;
      const run = Number(row["run_id"]);
      if (action === CHECKS_REQUESTED) {
        const id = Number(row["id"]);
        index.unstarted.set(`${run}:${id}`, { id, run });
      } else {
        index.unstarted.delete(`${run}:${String(row["outcome"])}`);
      }
    }
    index.through = end;
  }
  if (!open) requestIndexes.set(store, index);
  return index;
}

/** Warm the shared cursor a page at a time before the watch asks for waiting checks.
 * Synchronous readers still always catch up through the latest row before answering. */
export async function warmCheckRequests(store: Store): Promise<void> {
  if ((store.handle as { isTransaction?: boolean }).isTransaction !== false) return;
  const top = Number(store.handle.prepare("SELECT COALESCE(MAX(id), 0) AS top FROM action_ledger").get()?.["top"] ?? 0);
  while ((requestIndexes.get(store)?.through ?? 0) < top) {
    if (readRequestIndex(store, top).through >= top) break;
    await projectTurn();
  }
}

/** Whether any CHECK_RECOVERY_HELD row exists in action_ledger (tracked incrementally by id). */
export function hasCheckRecoveryHeld(store: Store): boolean {
  return readRequestIndex(store).hasRecoveryHeld;
}

/** The runs with a check request no start answers yet, oldest request first. */
function unstartedRequestRuns(store: Store): { runs: number[]; runRepo: Map<number, string> } {
  const index = readRequestIndex(store);
  const runs: number[] = [];
  const seen = new Set<number>();
  for (const one of index.unstarted.values()) {
    if (seen.has(one.run)) continue;
    seen.add(one.run);
    runs.push(one.run);
  }
  return { runs, runRepo: index.runRepo };
}

/** Every waiting request, or only those of results whose project `only` takes (each watch loop checks its own). */
export function waitingRequestsOfAnyKind(store: Store, now: Date, only?: (repo: string | null) => boolean): FollowUpCheck[] {
  const { runs, runRepo } = unstartedRequestRuns(store);
  if (runs.length === 0) return [];
  const filtered = only === undefined ? runs : runs.filter(runId => {
    const cached = runRepo.get(runId);
    if (cached !== undefined) return only(cached);
    const repo = repoOfRun(store, runId);
    if (repo !== null) runRepo.set(runId, repo);
    return only(repo);
  });
  return filtered.flatMap(runId => recoveryCheckBlock(store, runId) !== null ? [] : followUpChecksOf(store, runId, now).filter(one => one.state === "waiting"));
}

export type CheckRunDeps = { runner?: Runner; git?: Runner; now?: () => Date; scratch?: string };

/** Run one waiting request: claim it, check out its commit, run the approved
 * setup (when the project has one) and the check, seal the log and receipt. */
export async function runFollowUpCheck(store: Store, root: string, request: number, deps: CheckRunDeps = {}): Promise<FollowUpCheck | RecoveryHeldCheck | null> {
  const now = deps.now ?? (() => new Date());
  const runner = deps.runner ?? execRun;
  // The project's repository and a checkout of a build's commit, both agent-writable: the hardened git (teardown-git.ts).
  const cleanupGit = deps.git ?? hardenedGit(execRun);
  const asked = store.handle.prepare("SELECT run_id FROM action_ledger WHERE id = ? AND action = ?").get(request, CHECKS_REQUESTED);
  if (asked === undefined) return null;
  const runId = Number(asked["run_id"]);
  const wanted = followUpChecksOf(store, runId, now()).find(one => one.request === request);
  if (wanted === undefined) return null;
  const heldNow = (): RecoveryHeldCheck | null => {
    const evidence = recoveryCheckBlock(store, runId);
    return evidence === null ? null : { ...wanted, state: "recovery-held", priorState: wanted.state, note: CHECK_RECOVERY_MESSAGE, recovery: evidence, priorExecution: "unverified" };
  };
  const initiallyHeld = heldNow();
  if (initiallyHeld !== null) return initiallyHeld;
  if (wanted.state !== "waiting") return wanted;
  const target = checkTarget(store, runId, wanted.level);
  const finish = (status: "passed" | "failed" | "not-run", detail: string, stamp?: Date): RecoveryHeldCheck | null => store.transact(() => {
    const at = (stamp ?? now()).toISOString(), held = heldNow();
    if (held !== null) return held;
    store.recordAction({ at, actor: "system", repo: target.ok ? target.repo : null, taskId: target.ok ? target.taskId : null, runId,
      action: CHECKS_FINISHED, outcome: `${request}:${status}`, source: "work", detail });
    store.bumpWake();
    return null;
  });
  // The claim: one started entry per request, written only while none exists.
  const claimed = store.transact(() => {
    const at = now().toISOString(), held = heldNow();
    if (held !== null) return held;
    if (store.handle.prepare("SELECT 1 FROM action_ledger WHERE run_id = ? AND action = ? AND outcome = ?").get(runId, CHECKS_STARTED, String(request)) !== undefined) return false;
    store.recordAction({ at, actor: "system", repo: target.ok ? target.repo : null, taskId: target.ok ? target.taskId : null, runId,
      action: CHECKS_STARTED, outcome: String(request), source: "work", detail: `limit ${target.ok ? target.command.timeoutMs : 0}` });
    return true;
  });
  if (typeof claimed === "object") return claimed;
  if (!claimed) { const stamp = now(); return heldNow() ?? followUpChecksOf(store, runId, stamp, root).find(one => one.request === request) ?? null; }
  if (!target.ok) { const held = finish("not-run", target.message); return held ?? followUpChecksOf(store, runId, now(), root).find(one => one.request === request) ?? null; }
  // The commit asked about is the one checked, even if the result changed since.
  if (target.head !== wanted.head) { const held = finish("not-run", "The result's commit changed after checks were asked for."); return held ?? followUpChecksOf(store, runId, now(), root).find(one => one.request === request) ?? null; }
  // An automatic recheck runs only on its check-only authorization, read again now (check-only.ts): no record, no run.
  // A local owner's Run checks (local-checks.ts) runs under its own ceiling the same way, read again now.
  const authorized = wanted.why === "recheck" ? recheckStanding(store, { request, runId, head: target.head, digest: wanted.digest })
    : wanted.why === "local-owner" ? localChecksStanding(store, { by: wanted.actor, taskId: target.taskId }) : null;
  if ((wanted.why === "recheck" || wanted.why === "local-owner") && !authorized?.ok) { const held = finish("not-run", authorized?.problem ?? "Its authorization couldn't be read."); return held ?? followUpChecksOf(store, runId, now(), root).find(one => one.request === request) ?? null; }
  /** Every command of an automatic recheck, refused at the moment it would run wider than the build's own access. */
  const proveLaunch = (): void => {
    const held = heldNow(); if (held !== null) throw new CheckRecoveryBlocked(held);
    // A local owner's request: its standing read again at every launch (solo, local mode, the stored access level).
    if (wanted.why === "local-owner") { const standing = localChecksStanding(store, { by: wanted.actor, taskId: target.taskId }); if (!standing.ok) throw new LocalChecksLapsed(standing.problem); }
  };
  // Hardened Git may issue more than one inner command; reprove at each actual launch too.
  const git = deps.git ?? hardenedGit((file, args, options) => { proveLaunch(); return execRun(file, args, options); });
  const launched = (inner: Runner): Runner => (file, args, options) => {
    proveLaunch();
    if (!authorized?.ok) return inner(file, args, options);
    if (widerThan(actualCheckAccess(store, checkoutLaunchOf(store, target.repo, [runId]).access), authorized.access)) return Promise.resolve({ code: 126, stdout: "", stderr: "", notFound: true, timedOut: false });
    return inner(file, args, options);
  };

  const folder = realpathSync(mkdtempSync(join(deps.scratch ?? tmpdir(), "toolroll-checks-")));
  const checkout = join(folder, "checkout");
  const log: string[] = [];
  // How each command actually ran (check-access.ts): the widest is on the receipt and in the log.
  const ranAt: CheckAccess[] = [];
  const bound = (text: string) => { const hits = scanForSecrets(text); return boundStreamHeadTail(hits.length > 0 ? redactSecretLines(text, hits) : text, 24 * 1024); };
  const note = (label: string, command: string, result: ExecResult) =>
    log.push(`=== ${label} ===\n$ ${command}\n(exit ${result.code}${neverRan(result) ? ", could not start" : ""}${result.timedOut ? ", timed out" : ""})\n\n--- stdout ---\n${bound(result.stdout)}\n\n--- stderr ---\n${bound(result.stderr)}`);
  let result: { ran: true; exitCode: number } | { ran: false; failure: string };
  let heldControl: RecoveryHeldCheck | null = null, checkoutCreated = false;
  try {
    proveLaunch();
    const added = await git("git", ["-C", target.repo, "worktree", "add", "--detach", checkout, target.head], { timeoutMs: 120_000 });
    checkoutCreated = added.code === 0;
    note("Checkout", `git worktree add --detach <fresh folder> ${target.head}`, added);
    proveLaunch();
    if (added.code !== 0) {
      result = { ran: false, failure: "The commit couldn't be checked out. It may have been removed from this computer." };
    } else {
      const setup = store.liveWorktreeSetup(target.repo);
      // Worked out again right before each command (check-access.ts): a narrowing meanwhile applies to the next one.
      let ready = true;
      if (setup !== null) {
        const shell = approvedCommandShell(setup.command);
        // Pass `runner` (runCommand in production) directly to checkoutRunner so fencedCheckoutCommands applies the OS fence;
        // `proveLaunch` runs both before checkoutRunner (via `launched`) and right before spawn (via `beforeLaunch`).
        const prepared = await runWithIsolatedDatabase(launched(checkoutRunner(store, target.repo, checkout, runner, [runId], level => ranAt.push(level), undefined, root, proveLaunch)), shell.file, shell.args, { cwd: checkout, timeoutMs: setup.timeoutMs, processGroup: true, env: target.base === null ? {} : { TOOLROLL_TASK_BASE: target.base }, envAllowlist: setupEnvAllowlistFor(store), omitEnv: SETUP_ENV_DENYLIST });
        note("Approved project setup", setup.command, prepared);
        proveLaunch();
        if (prepared.code !== 0 || prepared.timedOut || prepared.notFound) { ready = false; result = { ran: false, failure: "The project's setup failed, so the check didn't run." }; }
      }
      if (ready) {
        // The approval is re-read right before the check starts: a revoked or changed command never runs.
        const live = store.liveVerifyCommand(target.command.repo);
        if (live === null || live.digest !== target.command.digest || live.digest !== wanted.digest) {
          result = { ran: false, failure: "The approved check changed before it started." };
        } else {
          const shell = approvedCommandShell(live.command);
          const execute = launched(checkoutRunner(store, target.repo, checkout, runner, [runId], level => ranAt.push(level), undefined, root, proveLaunch));
          const ran = await runWithIsolatedDatabase(watchCheck(store, runId, now, execute), shell.file, shell.args, { cwd: checkout, timeoutMs: live.timeoutMs, processGroup: true, env: target.base === null ? {} : { TOOLROLL_TASK_BASE: target.base }, envAllowlist: setupEnvAllowlistFor(store), omitEnv: SETUP_ENV_DENYLIST });
          note(`${CHECK_LEVEL_WORDS[target.level]} check`, live.command, ran);
          proveLaunch();
          // Its screenshots, while its checkout is still here: reviewer evidence of exactly this commit (check-screenshots.ts).
          if (!ran.timedOut && !neverRan(ran)) {
            const kept = keepCheckScreenshots(store, root, runId, checkout, target.head, now());
            if (kept.length > 0) log.push(`=== Screenshots ===\n${kept.join("\n")}`);
          }
          result = ran.timedOut ? { ran: false, failure: "The check ran out of time." } : neverRan(ran) ? { ran: false, failure: "The check couldn't start." } : { ran: true, exitCode: ran.code };
        }
      } else result ??= { ran: false, failure: "The project's setup failed, so the check didn't run." };
    }
  } catch (error) {
    if (error instanceof LocalChecksLapsed) result = { ran: false, failure: error.message };
    else {
      if (!(error instanceof CheckRecoveryBlocked)) throw error;
      heldControl = error.control;
    }
  } finally {
    // Exact already-owned scratch cleanup is allowed; never launch remove if add never succeeded.
    await cleanupTemporaryCheckout(checkout, folder, checkoutCreated ? () =>
      cleanupGit("git", ["-C", target.repo, "worktree", "remove", "--force", checkout], { timeoutMs: 120_000 }) : undefined);
  }
  const at = now();
  // Both the post-command read and final transaction can discover a hold. Preserve
  // observed output in either case without manufacturing an outcome or receipt.
  const saveHeldLog = (held: RecoveryHeldCheck): RecoveryHeldCheck => {
    const logArtifactId = log.length === 0 ? null : storeEvidence(store, root, runId, "structured-output", `follow-up-check-${request}-held.log`, Buffer.from(log.join("\n\n"), "utf8"), FOLLOW_UP_LOG, at, { captureStatus: "ok" });
    return { ...held, logArtifactId };
  };
  heldControl ??= heldNow();
  if (heldControl !== null) return saveHeldLog(heldControl);
  return store.transact(() => {
    const settledHeld = heldNow();
    if (settledHeld !== null) return saveHeldLog(settledHeld);
    const ranLine = ranAtLine(widestRan(ranAt));
    if (ranLine !== null) log.push(ranLine);
    const text = log.length === 0 ? "No command started." : log.join("\n\n");
    const logId = storeEvidence(store, root, runId, "structured-output", `follow-up-check-${request}.log`, Buffer.from(text, "utf8"), FOLLOW_UP_LOG, at, { captureStatus: "ok" });
    const logArtifact = store.getArtifact(logId)!;
    const receipt = JSON.stringify({ version: 1, request, run: runId, head: target.head, tested: target.head, level: target.level, checkAccess: widestRan(ranAt),
      command: { repo: target.command.repo, command: target.command.command, digest: target.command.digest, approvedBy: target.command.approvedBy },
      result, log: { artifactId: logArtifact.id, sha256: logArtifact.sha256, bytesStored: logArtifact.bytesStored, truncated: logArtifact.truncated } }, null, 1);
    storeEvidence(store, root, runId, "structured-output", `follow-up-check-${request}.json`, Buffer.from(receipt, "utf8"), FOLLOW_UP_RECEIPT, at, { captureStatus: "ok" });
    if (result!.ran) finish(result!.exitCode === 0 ? "passed" : "failed", `${CHECK_LEVEL_WORDS[target.level]} checks on ${target.head.slice(0, 7)} · exit ${result!.exitCode}`, at);
    else finish("not-run", result!.failure, at);
    return followUpChecksOf(store, runId, at, root).find(one => one.request === request) ?? null;
  });
}

/** The worker's pass: run every waiting request, one at a time. */
export async function runWaitingChecks(store: Store, root: string, deps: CheckRunDeps & { shouldStop?: () => boolean; only?: (repo: string | null) => boolean } = {}): Promise<number> {
  let ran = 0;
  for (const one of waitingCheckRequests(store, (deps.now ?? (() => new Date()))(), deps.only)) {
    if (deps.shouldStop?.() === true) break;
    const done = await runFollowUpCheck(store, root, one.request, deps);
    if (done !== null && done.state !== "waiting" && done.state !== "recovery-held") ran++;
  }
  return ran;
}

// ---- what a result's checks say, with its follow-ups ------------------------

export type CheckReading = { status: "passed" | "failed" | "not-run" | "unavailable"; level: CheckLevel | null; exitCode: number | null; head: string | null };
/** The build's own check, then each finished follow-up in order on the same
 * commit: a pass upgrades (a quick pass never replaces a full one), a failure
 * is shown as it is. A follow-up that couldn't run changes nothing. */
export function withFollowUps(original: CheckReading, followUps: readonly Pick<FollowUpCheck, "level" | "state" | "head" | "exitCode">[]): CheckReading & { running: RunLevel | null } {
  let reading: CheckReading = original;
  for (const one of followUps) {
    if (original.head !== null && one.head !== "" && one.head !== original.head) continue;
    if (one.state === "passed") {
      if (!(reading.status === "passed" && reading.level === "full" && one.level === "quick")) reading = { status: "passed", level: one.level, exitCode: 0, head: one.head };
    } else if (one.state === "failed") reading = { status: "failed", level: one.level, exitCode: one.exitCode, head: one.head };
  }
  const running = followUps.filter(one => one.state === "waiting" || one.state === "running").at(-1)?.level ?? null;
  return { ...reading, running };
}

/** The level a result's checks stand at now: the build's own level, raised by
 * a follow-up that passed on the same commit. null for results from before levels. */
export function resultCheckLevel(store: Store, runId: number, now: Date): CheckLevel | null {
  const level = runCheckLevel(store, runId);
  const run = store.getRun(runId);
  const follows = followUpChecksOf(store, runId, now);
  if (follows.length === 0) return level;
  const read = withFollowUps({ status: level === "off" ? "not-run" : "passed", level, exitCode: null, head: run?.headRevision ?? null }, follows);
  return read.level;
}

/** Before a Quick or Off result merges: the project's full check on its exact
 * commit. Clear when the build already ran the full check, when the project has
 * no full command (its CI covers it), or when a follow-up full check passed. */
export type FullCheckGate = { state: "clear" } | { state: "recovery-held"; message: string; recovery: ReadCheckRecoveryHolds; priorExecution: "unverified" } | { state: "not-requested" | "waiting" | "failed" | "not-run"; message: string };
export function fullCheckGate(store: Store, runId: number, now: Date): FullCheckGate {
  const held = recoveryCheckBlock(store, runId);
  if (held !== null) return { state: "recovery-held", message: CHECK_RECOVERY_MESSAGE, recovery: held, priorExecution: "unverified" };
  const level = runCheckLevel(store, runId);
  const repo = repoOfRun(store, runId);
  const run = store.getRun(runId);
  if (level === null || repo === null || run === null) return { state: "clear" };
  const fulls = followUpChecksOf(store, runId, now).filter(one => one.level === "full" && one.head === run.headRevision);
  // A Full build that waited for a batch check has had no check of its own: Merge waits for the batch, like Quick does.
  const batched = level === "full" && fulls.some(one => one.why === "batch");
  // A recorded Full level is not a pass (review round 1): the build's own check must have passed, and a release
  // check that re-ran only what failed is proved by its release alone, never cleared here.
  if (level === "full" && !batched) {
    const targeted = store.handle.prepare("SELECT 1 AS hit FROM release_check_attempt WHERE run = ? AND mode = 'targeted'").get(runId) !== undefined;
    if (targeted) return { state: "failed", message: "This result's check re-ran only what failed; it merges only through its release." };
    const own = store.handle.prepare("SELECT status FROM run_check WHERE run = ?").get(runId);
    if (own !== undefined && own["status"] === "passed") return { state: "clear" };
    // An ordinary task's own check didn't pass (or has no row): a Full check run again on this same commit decides
    // (review round 2). A release's task never: it merges only through its release.
    const taskId = store.refById(run.taskRef)?.externalId ?? null;
    const last = fulls.at(-1);
    if (last !== undefined && (taskId === null || !belongsToRelease(store, taskId))) {
      if (last.state === "passed") return { state: "clear" };
      if (last.state === "failed") return { state: "failed", message: `The full check failed on this commit${last.exitCode === null ? "" : ` (exit ${last.exitCode})`}. Fix it, or merge anyway.` };
      if (last.state === "not-run") return { state: "not-run", message: `The full check didn't finish on this commit${last.note === null ? "" : `: ${last.note}`} Run it again, or merge anyway.` };
      return { state: "waiting", message: "The full check is still running on this commit. Merge once it passes, or merge anyway." };
    }
    // No row is a check pending or never requested, never a pass (security review).
    if (own === undefined) return { state: "not-requested", message: "The full check hasn't run on this commit yet. Merge once it passes, or merge anyway." };
    if (own["status"] === "not-run") return { state: "not-run", message: "The full check couldn't run on this commit. Run it again, or merge anyway." };
    return { state: "failed", message: "The full check didn't pass on this commit. Fix it, or merge anyway." };
  }
  if (!batched && store.liveVerifyCommand(repo) === null) return { state: "clear" };
  const last = fulls.at(-1);
  if (last === undefined) return { state: "not-requested", message: "The full check hasn't run on this commit yet. Merge once it passes, or merge anyway." };
  if (last.state === "passed") return { state: "clear" };
  if (last.state === "failed") return { state: "failed", message: `The full check failed on this commit${last.exitCode === null ? "" : ` (exit ${last.exitCode})`}. Fix it, or merge anyway.` };
  if (last.state === "not-run") return { state: "not-run", message: `The full check didn't finish on this commit${last.note === null ? "" : `: ${last.note}`} Run it again, or merge anyway.` };
  return { state: "waiting", message: "The full check is still running on this commit. Merge once it passes, or merge anyway." };
}

// ---- Add tests --------------------------------------------------------------

/** File a small task to write tests for a result's change. It is filed like any
 * other task: nothing runs until a person approves it. */
export function fileAddTestsTask(store: Store, root: string | null, input: { runId: number; actor: string; filedVia: string; admittedRepos?: readonly string[] }, now: Date):
  { ok: true; id: string; existing: boolean } | Refusal {
  const run = store.getRun(input.runId);
  const ref = run === null ? null : store.refById(run.taskRef);
  if (run === null || ref === null) return refuse("unknown", "No such result.");
  if (ref.repo === null) return refuse("unplaced", "This result isn't in a project.");
  if (run.headRevision === null || !/^[a-f0-9]{40}$/.test(run.headRevision)) return refuse("no-commit", "This result has no commit to write tests for.");
  const earlier = store.handle.prepare("SELECT outcome FROM action_ledger WHERE run_id = ? AND action = ? ORDER BY id DESC LIMIT 1").get(input.runId, ADD_TESTS_ACTION);
  if (earlier !== undefined && store.getTask(String(earlier["outcome"])) !== null) return { ok: true, id: String(earlier["outcome"]), existing: true };
  const task = store.getTask(ref.externalId);
  const files = root === null ? [] : changedFilesOf(store, root, input.runId);
  const shown = files.slice(0, 12);
  const title = `Add tests for ${task?.title ?? ref.externalId}`.slice(0, 200);
  const goal = [
    `Write tests for the change made by ${ref.externalId} (commit ${run.headRevision.slice(0, 7)}).`,
    shown.length === 0 ? "" : `Changed files: ${shown.join(", ")}${files.length > shown.length ? `, and ${files.length - shown.length} more` : ""}.`,
    "Cover the changed behaviour, including its edge cases. Change product code only if a test shows a real bug, and say so.",
  ].filter(one => one !== "").join(" ");
  const filed = store.transact(() => {
    const made = fileTaskProposal(store, {
      title, repo: ref.repo!, goal, planning: "skip", filedVia: input.filedVia,
      acceptance: [{ id: "c1", statement: "New tests cover the changed behaviour and pass", evidence: ["check"], how: null }],
      ...(input.admittedRepos === undefined ? {} : { admittedRepos: input.admittedRepos }),
    }, now);
    if (!made.ok) return made;
    store.recordAction({ at: now.toISOString(), actor: input.actor, repo: ref.repo, taskId: ref.externalId, runId: input.runId, action: ADD_TESTS_ACTION, outcome: made.id, source: "request",
      detail: `Filed ${made.id}` });
    // It waits, with no question, until the result's work is on main (follow-up-parent.ts).
    waitOnParent(store, made.id, ref.externalId, now);
    return made;
  });
  if (!filed.ok) return refuse(filed.reason, filed.message);
  return { ok: true, id: filed.id, existing: false };
}

function changedFilesOf(store: Store, root: string, runId: number): string[] {
  const stat = store.artifactsFor(runId).find(one => one.kind === "diff-stat");
  if (stat === undefined) return [];
  const read = readVerifiedArtifact(root, stat);
  if (!read.ok) return [];
  try {
    const parsed = JSON.parse(read.content.toString("utf8")) as { files?: { path?: unknown }[] };
    return (parsed.files ?? []).map(one => one.path).filter((one): one is string => typeof one === "string" && one.length < 300);
  } catch { return []; }
}

// CH1a direct-road guard only; batch/check-only/merge/custody/projections remain separate unsupported slices.
const CHECK_RECOVERY_MESSAGE = "Checks are on hold after recovery. Earlier execution is unverified.";
export type RecoveryHeldCheck = Omit<FollowUpCheck, "state"> & { state: "recovery-held"; priorState: FollowUpCheck["state"]; recovery: ReadCheckRecoveryHolds; priorExecution: "unverified" };
class CheckRecoveryBlocked extends Error { constructor(readonly control: RecoveryHeldCheck) { super(CHECK_RECOVERY_MESSAGE); } }
function recoveryCheckBlock(store: Store, runId: number): ReadCheckRecoveryHolds | null {
  // No new event anywhere preserves the existing personal road, including legacy lineage.
  if (!hasCheckRecoveryHeld(store)) return null;
  const evidence = readCheckRecoveryHoldsForRun(store, runId);
  return evidence.kind === "no-evidence" ? null : evidence;
}
