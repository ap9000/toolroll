/**
 * The nightly full check on main (docs/plans/release-once.md, part 3): a safety net for accidental omissions, not a
 * deadline.
 *
 * - A scheduled flow (flow-schedule.ts) whose standing order names `check: main-full`. A person approves it once, with
 *   their password: the approval binds the release check grant (id and digest), the fenced check access and the
 *   check-only capability, for future main commits. Each firing files `nightly-<date>-<sha7>` at main's head — never a
 *   release branch — sealed with basis `schedule`; that task can't deploy, merge or complete.
 * - A failing nightly writes one `main_check_failure` row per failed item (each failed identity, each group or version,
 *   or the whole part for a part-level outcome) and sends one attention notification.
 * - A row clears only when a qualifying full pass covers that exact item: intended mode full and coverage full, on a
 *   commit that contains the failed main commit (verified ancestry), the item or its whole part ran and passed there.
 *   A composed result never clears anything; a pass that covers one item never clears another.
 * - Open rows refuse targeted planning and block the deploy and merge of a composed release (scope.ts liveReleaseOf).
 * - A missed, stalled or disabled nightly gives no signal but its flow's own health notice after 26 hours.
 */
import { ledgerPageEnd } from "./follow-up-beat.js";
import { projectTurn } from "./loop-yield.js";
import { createHash } from "node:crypto";
import { answerTo } from "./asked-first.js";
import { projectGitDir } from "./check-report.js";
import { readVerifiedCommit, verifiedFirstParentWalk } from "./commit-extract.js";
import { fileIdentity, groupIdentity, journeyIdentity, partIdentity, unitIdentity, versionIdentity, type CheckReport } from "./contracts/release-check.js";
import type { StandingOrder } from "./contracts/flow.js";
import { propose, authenticateApprover, liveReleaseOf, personProof } from "./scope.js";
import { failedIdentities, sealedRun } from "./release-recheck.js";
import { verificationEvidence } from "./verification-evidence.js";
import { BUILT_IN, TRUSTED_MAIN_ACTION, forgetTrustedMain, recordTrustedMain, trustedRemoteIdentity, type Store } from "./store.js";
import { teardownGit } from "./teardown-git.js";

/** Where the project's Git store keeps the objects of the remote main the plane read (they matter, the ref doesn't). */
const NIGHTLY_MAIN_REF = "refs/toolroll/remote-main";
import { RemoteMains } from "./remote-main.js";
import { run } from "./exec.js";
import type { Runner } from "./worktree.js";
import type { StandingFiring } from "./flow-schedule.js";

/** How long a nightly may be missing before its flow says so. */
const NIGHTLY_MISSED_MS = 26 * 60 * 60_000;
const NIGHTLY_STEM = "nightly";
type MainCheck = NonNullable<StandingOrder["check"]>;

/** What every nightly firing files: fixed here, never read from the trigger's settings. */
export const NIGHTLY_GOAL = "Run the full release check on main's head.";
const NIGHTLY_NOT = "Changing anything: this is a check only.";
const NIGHTLY_ACCEPTANCE = Object.freeze([{ id: "c1", statement: "The full release check passes on main", how: null, evidence: ["check" as const] }]);
/** The ledger act that records a person's approval of a nightly check, keyed by its trigger. */
const NIGHTLY_APPROVED = "nightly check approved";
/** The ledger act that records a person turning GitHub's nightly into release debt for a project (nightly-github.ts). */
export const GITHUB_NIGHTLY_ON = "github nightly debt on";

/** The digest a person's approval of the nightly signs: the trigger, the project, the schedule, the check-only terms
 * and the fixed words each firing files. */
function nightlyDigestOf(trigger: number, repo: string, schedule: string, check: MainCheck): string {
  return createHash("sha256").update(`nightly-check:${JSON.stringify({ trigger, repo, schedule, check, goal: NIGHTLY_GOAL, not: NIGHTLY_NOT, acceptance: NIGHTLY_ACCEPTANCE })}`).digest("hex").slice(0, 32);
}

/**
 * The approval of a nightly check as the plane recorded it when a person proved themselves (createNightlyCheckFlow):
 * the newest ledger row for this trigger. The trigger's own settings never stand in for it — anyone who can edit them
 * could write one.
 */
function nightlyApprovalOf(store: Store, trigger: number): { digest: string; by: string; proof: string; at: string } | null {
  for (const row of store.handle.prepare("SELECT outcome, detail FROM action_ledger WHERE action = ? ORDER BY id DESC LIMIT 20").all(NIGHTLY_APPROVED)) {
    try {
      const read = JSON.parse(String(row["detail"])) as Record<string, unknown>;
      if (read["v"] !== 1 || read["trigger"] !== trigger) continue;
      if (typeof read["digest"] !== "string" || typeof read["by"] !== "string" || typeof read["proof"] !== "string" || typeof read["at"] !== "string" || !personProof(read["proof"])) return null;
      return { digest: read["digest"], by: read["by"], proof: read["proof"], at: read["at"] };
    } catch { continue; }
  }
  return null;
}

/** How often the watch loop reads each recorded remote's main again, and how old a read may be when a nightly fires
 * or debt is cleared against it (review round 2: one window, two refreshes wide, for both decisions). */
const TRUSTED_MAIN_REFRESH_MS = 30 * 60_000;
const TRUSTED_MAIN_FIRE_MS = 60 * 60_000;
export const TRUSTED_MAIN_CLEAR_MS = TRUSTED_MAIN_FIRE_MS;

/**
 * Main's head as Toolroll's own process last read it from the project's RECORDED remote (remote-main.ts: the recorded
 * URL, a private plane-owned Git directory, objects that arrive only by fetch) — never a ref in the project's Git
 * directory, which a build shares and can move (review round 1). Null when there is no read young enough, when the
 * last read failed, or when the read was of another remote than the one recorded now (review round 2).
 */
export function trustedMainOf(store: Store, repo: string, now: Date, maxAgeMs: number): string | null {
  const row = store.handle.prepare("SELECT outcome, at, detail FROM action_ledger WHERE repo = ? AND action = ? ORDER BY id DESC LIMIT 1").get(repo, TRUSTED_MAIN_ACTION);
  if (row === undefined || now.getTime() - Date.parse(String(row["at"])) > maxAgeMs) return null;
  const sha = String(row["outcome"]);
  if (!/^[0-9a-f]{40}$/.test(sha)) return null;
  const identity = trustedRemoteIdentity(store, repo);
  try {
    const read = JSON.parse(String(row["detail"])) as { v?: unknown; sha?: unknown; url?: unknown; record?: unknown };
    if (read.v !== 2 || read.sha !== sha || identity === null || read.url !== identity.url || read.record !== identity.record) return null;
  } catch { return null; }
  return sha;
}

/** Incremental cursor over append-only action_ledger for nightly-opted-in repos so slow beats don't full-scan. */
type NightlyRepoIndex = { through: number; repos: Set<string> };
const nightlyRepoIndexes = new WeakMap<object, NightlyRepoIndex>();

async function nightlyLedgerRepos(store: Store): Promise<Set<string>> {
  const db = store.handle as { isTransaction?: boolean };
  const open = db.isTransaction !== false;
  const kept = open ? undefined : nightlyRepoIndexes.get(store);
  const index: NightlyRepoIndex = kept ?? { through: 0, repos: new Set() };
  const top = Number(store.handle.prepare("SELECT COALESCE(MAX(id), 0) AS top FROM action_ledger").get()?.["top"] ?? 0);
  if (top < index.through) { index.through = 0; index.repos.clear(); }
  if (!open) nightlyRepoIndexes.set(store, index);
  while (top > index.through) {
    const end = open ? top : ledgerPageEnd(store, index.through, top);
    for (const row of store.handle.prepare("SELECT DISTINCT repo FROM action_ledger WHERE id > ? AND id <= ? AND action IN (?, ?) AND repo IS NOT NULL")
      .all(index.through, end, NIGHTLY_APPROVED, GITHUB_NIGHTLY_ON)) {
      index.repos.add(String(row["repo"]));
    }
    index.through = end;
    if (end < top) await projectTurn();
  }
  return index.repos;
}

/** The watch loop's read of each project's recorded remote main that the nightly check, GitHub's nightly (its runs count
 * only at commits on main's history) or main's debt needs, at most
 * every 30 minutes. Each read is a fresh fetch into a private directory. A failed read forgets the last one. A good
 * one hands its verified objects to the project's Git store (hardened git, content-addressed: git checks every object
 * against its hash, and filing verifies the commit again), so the nightly can check a merge the checkout never pulled. */
export async function refreshTrustedMains(store: Store, root: string, now: Date, runner: Runner = run, building: (repos: string[]) => string[] = () => []): Promise<number> {
  const repos = new Set<string>([
    ...store.handle.prepare("SELECT DISTINCT repo FROM main_check_failure WHERE cleared_at IS NULL").all().map(row => String(row["repo"])),
    ...await nightlyLedgerRepos(store),
    // A build running in a project that publishes through pull requests (`building`, the caller's filter): its
    // self-check merges this fetched read of main (builder-self-check.ts trustedMainFor), never the project's local main.
    ...building(store.handle.prepare("SELECT DISTINCT task_ref.repo AS repo FROM run JOIN task_ref ON task_ref.id = run.task_ref WHERE run.outcome IS NULL AND run.role = 'builder' AND task_ref.repo IS NOT NULL").all()
      .map(row => String(row["repo"]))),
  ]);
  let read = 0;
  const remotes = new RemoteMains(store, runner, root);
  try {
    for (const repo of repos) {
      if (trustedMainOf(store, repo, now, TRUSTED_MAIN_REFRESH_MS) !== null) continue;
      const got = await remotes.read(repo);
      if (!got.ok) { forgetTrustedMain(store, repo, got.why, now); continue; }
      await teardownGit(runner)(repo, ["-c", "protocol.file.allow=always", "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--", got.remote.gitDir, `+refs/toolroll/remote-main:${NIGHTLY_MAIN_REF}`]);
      if (recordTrustedMain(store, repo, got.remote.main, got.remote.url, now)) read++;
    }
  } finally { await remotes.close(); }
  return read;
}

/**
 * Set up the nightly full check for a project, approved by a person proved now (their password or a re-check; never a
 * lead or remote token). Its schedule starts paused unless `start`; turning it on is the flow's own switch.
 */
export function createNightlyCheckFlow(store: Store, input: { repo: string; schedule: string; as: string; token: string; start: boolean }, now: Date): { ok: true; flow: number; trigger: number } | { ok: false; message: string } {
  const proved = authenticateApprover(store, input.as, input.token, input.repo);
  if (!proved.ok || !personProof(proved.method)) return { ok: false, message: "Only an approver of this project, proved as a person, sets up the nightly check." };
  const grant = store.liveVerifyCommand(input.repo);
  if (grant === null) return { ok: false, message: "The project has no approved release check to run." };
  if (store.projectCheckAccess(input.repo) !== "sandboxed") return { ok: false, message: "The project's checks run outside the sandbox; the nightly check runs only inside it." };
  const check: MainCheck = { kind: "main-full", grant: { id: grant.id, digest: grant.digest }, access: "sandboxed" };
  // The order carries no approval: the person's yes is the plane's own ledger row, written below.
  const order: StandingOrder = {
    stem: NIGHTLY_STEM, goal: NIGHTLY_GOAL, outOfScope: NIGHTLY_NOT, touches: [], requirements: [], acceptance: [...NIGHTLY_ACCEPTANCE], budgetPerRunMicrousd: null, costCeilingUsd: null,
    singleFlight: true, filedBy: input.as, routine: null, approval: null, check,
  };
  const definition = { version: 1, start: "build", stages: [
    { id: "build", title: "Check main", kind: "task", zone: { x: 0, y: 0, w: 260, h: 300, color: "blue" }, instructions: order.goal, planning: "skip", approver: null, message: null, close: null, script: null, sort: null, next: "done", onFail: null },
    { id: "done", title: "Done", kind: "done", zone: { x: 420, y: 0, w: 260, h: 300, color: "green" }, instructions: null, planning: null, approver: null, message: null, close: null, script: null, sort: null, next: null, onFail: null },
  ] };
  return store.transact(() => {
    const flow = store.createFlow({ repo: input.repo, name: "Nightly check of main", definitionJson: JSON.stringify(definition), by: input.as }, now);
    const trigger = store.addFlowTrigger({ flow, kind: "schedule", configJson: JSON.stringify({ kind: "schedule", schedule: input.schedule, title: "Nightly check of main", description: null, zone: "build", order }), hookHash: null, cursor: null, nextAt: null, by: input.as }, now);
    if (!input.start) store.updateFlowTrigger(trigger, { state: "paused" }, now);
    store.recordAction({ at: now.toISOString(), actor: input.as, repo: input.repo, taskId: null, runId: null, action: NIGHTLY_APPROVED, outcome: input.start ? "on" : "paused", source: "request",
      detail: JSON.stringify({ v: 1, trigger, flow, digest: nightlyDigestOf(trigger, input.repo, input.schedule, check), by: input.as, proof: proved.method, at: now.toISOString(), schedule: input.schedule, grant: grant.id }) });
    return { ok: true as const, flow, trigger };
  });
}

/** A nightly firing (fileStandingOrder routes here): the approval checked again, main's head read, one check-only task
 * filed and sealed by its standing order. */
export function fileNightlyCheck(store: Store, input: { flowId: number; repo: string; trigger: number; schedule: string; order: StandingOrder; title: string; slot: string }, now: Date): StandingFiring {
  const { order, repo } = input;
  const check = order.check!;
  // The approval is the plane's own record of the person's yes for this trigger; anything in the settings is ignored.
  const approval = nightlyApprovalOf(store, input.trigger);
  if (approval === null || approval.digest !== nightlyDigestOf(input.trigger, repo, input.schedule, check)) return { made: "skipped", note: "Skipped: the nightly check isn't approved as it stands. Set it up again." };
  const account = store.accountOf(approval.by);
  if (account === null || account.revokedAt !== null || account.role !== "approver" || !store.accountCanAccess(approval.by, repo)) return { made: "skipped", note: `Skipped: ${approval.by} can no longer approve in this project.` };
  const grant = store.liveVerifyCommand(repo);
  if (grant === null || grant.id !== check.grant.id || grant.digest !== check.grant.digest) return { made: "skipped", note: "Skipped: the release check changed since the nightly check was approved." };
  if (store.projectCheckAccess(repo) !== "sandboxed") return { made: "skipped", note: "Skipped: the project's checks run outside the sandbox." };
  const blocker = store.standingOrderBlocker(input.trigger, order.routine, now);
  if (blocker !== null) return { made: "skipped", note: `Skipped: the last one (${blocker.taskId}, ${blocker.state}) hasn't finished.` };
  // Main as the plane read it from the recorded remote, recently; never a ref in the shared Git directory.
  const trusted = trustedMainOf(store, repo, now, TRUSTED_MAIN_FIRE_MS);
  if (trusted === null) return { made: "skipped", note: "Skipped: main hasn't been read from the project's recorded remote lately." };
  const gitDir = projectGitDir(repo);
  if (gitDir === null || !readVerifiedCommit(gitDir, trusted).ok) return { made: "skipped", note: `Skipped: main's ${trusted.slice(0, 7)} isn't in the project's history yet.` };
  const head = { sha: trusted };
  const taskId = `${NIGHTLY_STEM}-${now.toISOString().slice(0, 10).replace(/-/g, "")}-${head.sha.slice(0, 7)}`;
  if (store.getTask(taskId) !== null) return { made: "skipped", note: `Skipped: ${head.sha.slice(0, 7)} was already checked today (${taskId}).` };
  store.createTask({ id: taskId, title: `Nightly check of main at ${head.sha.slice(0, 7)}`, filedBy: { name: null, kind: "automation" } }, now);
  const ref = store.refFor(BUILT_IN, taskId, "ours");
  store.placeTask(ref.id, repo, {}, now);
  store.recordAction({ at: now.toISOString(), actor: "toolroll", repo, taskId, runId: null, action: "task checks chosen", outcome: "full", source: "request", detail: "Checks for this task: Full" });
  // Fixed words, never the trigger's: what the person approved is what files.
  propose(store, { taskId, goal: NIGHTLY_GOAL, outOfScope: NIGHTLY_NOT, candidate: head.sha, acceptance: [...NIGHTLY_ACCEPTANCE], now });
  const sealed = store.sealScopeApproval(taskId, approval.by, now, {}, { kind: "schedule", modeDigest: approval.digest }, "automation");
  store.handle.prepare("INSERT INTO nightly_check (repo, sha, task, at) VALUES (?, ?, ?, ?)").run(repo, head.sha, taskId, now.toISOString());
  return sealed ? { made: "filed", taskId, approved: true, note: `Checking main at ${head.sha.slice(0, 7)}.` }
    : { made: "filed", taskId, approved: false, note: "Its approval can't stand on its own here, so this one waits for approval." };
}

/** Whether a task is a nightly check of main (check only: it never deploys, merges or completes). */
export const isNightlyTask = (store: Store, taskId: string): boolean => store.handle.prepare("SELECT 1 AS hit FROM nightly_check WHERE task = ?").get(taskId) !== undefined;

/** Every item a failed check failed: each failed identity, each failed group or version, and the whole part for a
 * part that couldn't say which items (it stopped, never reported, or crashed). No report: every part. */
function failedItems(report: CheckReport | null): string[] {
  if (report === null) return [partIdentity("all")];
  const items = new Set(failedIdentities(report));
  for (const part of report.parts) {
    if (!part.selected) continue;
    const attributed = part.part === "unit" ? report.units !== null && report.units.finished && report.units.runErrors === 0
      : part.part === "upgrade" ? report.upgrades !== null && report.upgrades.finished
      : part.part === "typecheck" || part.part === "build" ? false
      : report.journeys.some(one => (one.kind === "real" ? `${one.script}-real` : one.script) === part.part && one.finished && one.groups.every(group => group.state !== "not-run"));
    if ((!part.ran || part.code !== 0) && (!attributed || part.part === "typecheck" || part.part === "build")) items.add(partIdentity(part.part));
  }
  return [...items].sort();
}

/** The words of one failure notice: "2 unit files, app/pages". */
export function failureSummary(items: readonly string[]): string {
  const files = new Set(items.flatMap(one => /^unit:(.+?)::/.exec(one)?.[1] ?? /^file:(.+)$/.exec(one)?.[1] ?? []));
  const groups = new Set(items.flatMap(one => { const m = /^(?:group|journey):(app|flows):(?:scripted|real):([^:]+?)(?:::|$)/.exec(one); return m === null ? [] : [`${m[1]}/${m[2]}`]; }));
  const versions = items.flatMap(one => /^upgrade:(.+)$/.exec(one)?.[1] ?? []);
  const parts = items.flatMap(one => /^part:(.+)$/.exec(one)?.[1] ?? []);
  return [
    ...(files.size === 0 ? [] : [`${files.size} unit file${files.size === 1 ? "" : "s"}`]), ...groups,
    ...(versions.length === 0 ? [] : [`upgrade ${versions.join(", ")}`]), ...parts.map(one => one === "all" ? "the whole check" : `the ${one} part`),
  ].join(", ") || "the check";
}

/**
 * Whether a full run's report shows `item` itself ran and PASSED there (security review): a failed identity has to be
 * reported passed by name — missing, skipped, or a passing part around it never clears it. A part-level item clears
 * when that whole part ran and passed.
 */
function coversItem(report: CheckReport, item: string): boolean {
  const part = (name: string) => report.parts.find(one => one.part === name);
  const passedPart = (name: string) => { const one = part(name); return one !== undefined && one.ran && one.code === 0; };
  const unit = /^unit:(.+?)::(.+)$/s.exec(item);
  if (unit !== null) return report.units?.identities.some(one => one.file === unit[1] && one.name === unit[2] && one.state === "passed") === true;
  const file = /^file:(.+)$/.exec(item)?.[1];
  if (file !== undefined) return report.units?.files.some(one => one.file === file && one.state === "passed" && one.failed === 0) === true;
  const journey = /^journey:(app|flows):(scripted|real):([^:]+?)::(.+)$/s.exec(item);
  if (journey !== null) {
    const found = report.journeys.find(one => one.script === journey[1] && one.kind === journey[2])?.groups.find(one => one.group === journey[3]);
    return found?.journeys.some(one => one.name === journey[4] && one.state === "passed") === true;
  }
  const group = /^group:(app|flows):(scripted|real):(.+)$/.exec(item);
  if (group !== null) {
    const found = report.journeys.find(one => one.script === group[1] && one.kind === group[2])?.groups.find(one => one.group === group[3]);
    return found !== undefined && found.state === "passed" && !found.unattributed;
  }
  const version = /^upgrade:(.+)$/.exec(item)?.[1];
  if (version !== undefined) return report.upgrades?.versions.some(one => one.version === version && one.state === "passed") === true;
  const whole = /^part:(.+)$/.exec(item)?.[1];
  if (whole === "all") return report.parts.filter(one => one.selected).every(one => one.ran && one.code === 0) && report.exitCode === 0;
  return whole !== undefined && passedPart(whole);
}

/**
 * The plane's sweep (watch's follow-up checks): settle each finished nightly (failure rows and one attention notice),
 * then let each finished full release check clear the main failures it covers. Returns how many it settled.
 */
export function settleReleaseChecks(store: Store, root: string, now: Date): number {
  let settled = 0;
  for (const row of store.handle.prepare("SELECT * FROM nightly_check WHERE outcome IS NULL AND task IS NOT NULL ORDER BY id").all()) {
    const ref = store.lookupRef(String(row["task"]));
    if (ref === null) continue;
    const runs = store.runsFor(ref.id).filter(one => one.role === "builder" && one.finishedAt !== null).sort((a, b) => b.id - a.id);
    const run = runs[0];
    if (run === undefined) continue;
    const check = store.handle.prepare("SELECT status FROM run_check WHERE run = ?").get(run.id);
    const status = check === undefined ? (run.outcome === "built" ? null : "failed") : String(check["status"]);
    if (status === null || status === "running" || status === "pending") continue;
    const repo = String(row["repo"]), sha = String(row["sha"]);
    store.transact(() => {
      store.handle.prepare("UPDATE nightly_check SET run = ?, outcome = ? WHERE id = ?").run(run.id, status, Number(row["id"]));
      if (status !== "passed") {
        const items = failedItems(sealedRun(store, root, run.id)?.report ?? null);
        for (const item of items) store.handle.prepare("INSERT OR IGNORE INTO main_check_failure (repo, sha, run, item, opened_at) VALUES (?, ?, ?, ?, ?)").run(repo, sha, run.id, item, now.toISOString());
        store.enqueueNotification({ dedupeKey: `nightly-failed:${Number(row["id"])}`, kind: "nightly-failed", subject: "Nightly check failed on main",
          body: `Nightly full check failed on main at ${sha.slice(0, 7)}: ${failureSummary(items)}.`, pushClass: "attention", source: { taskRef: ref.id } }, now);
      }
    });
    settled++;
  }
  const attempts = "SELECT a.run, a.mode, r.task_ref, r.head_revision FROM release_check_attempt a JOIN run r ON r.id = a.run WHERE a.settled_at IS NULL AND r.finished_at IS NOT NULL";
  for (const pending of store.handle.prepare(attempts + " ORDER BY a.run").all()) {
    const runId = Number(pending["run"]);
    // Only immutable Git facts travel across the lock. The receipt, approval and open failures are read again.
    const covered = () => {
      const row = store.handle.prepare(attempts + " AND a.run = ?").get(runId);
      if (!row || row["mode"] !== "full" || row["head_revision"] == null) return;
      const repo = store.refById(Number(row["task_ref"]))?.repo ?? null;
      if (repo === null) return;
      const failures = store.handle.prepare("SELECT id, sha, item FROM main_check_failure WHERE repo = ? AND cleared_at IS NULL").all(repo);
      if (!failures.length) return;
      // Only a full pass with coverage full clears anything; a composed result never does.
      const gate = verificationEvidence(store, root, runId);
      if (!gate.ok || gate.bytes === null) return;
      // A SUCCESSFUL executed full check only (review round 1): its receipt says it ran and passed, its coverage is full,
      // and its own report exited 0. A failed full check clears nothing, whatever items it reports passed.
      let receipt: { coverage?: unknown; result?: { ran?: unknown; exitCode?: unknown } };
      try { receipt = JSON.parse(gate.bytes) as typeof receipt; } catch { return; }
      if (receipt.coverage !== "full" || receipt.result?.ran !== true || receipt.result.exitCode !== 0) return;
      const report = sealedRun(store, root, runId)?.report ?? null;
      if (report === null || report.exitCode !== 0) return;
      const gitDir = projectGitDir(repo);
      if (gitDir === null) return;
      const head = String(row["head_revision"]);
      // The pass has to be on main (its head an ancestor of, or main's head itself) or the exact candidate of a release
      // whose approval stands: a pass on a side branch clears nothing (security review).
      const task = store.refById(Number(row["task_ref"]))?.externalId ?? null;
      const main = trustedMainOf(store, repo, now, TRUSTED_MAIN_CLEAR_MS);
      const contains = (from: string, until: string, limit: number) => from === until || answerTo(
        () => ["release ancestor", runId, repo, gitDir, head, from, until, limit], () => verifiedFirstParentWalk(gitDir, from, until, limit).ok, ["release ancestor", runId, until, limit]);
      const onMain = main !== null && contains(main, head, 5000);
      const release = task === null ? null : liveReleaseOf(store, task, "dispatch", now);
      const candidate = task === null ? null : store.getScope(task)?.candidate ?? null;
      // The run must have checked that very candidate: its head is the candidate, or the commit a prepared build recorded
      // for it, holding exactly the candidate's verified tree.
      const sameTree = (a: string, b: string) => answerTo(() => ["release trees", runId, repo, gitDir, a, b], () => {
        const x = readVerifiedCommit(gitDir, a), y = readVerifiedCommit(gitDir, b);
        return x.ok && y.ok && x.value.tree === y.value.tree;
      }, ["release trees", runId]);
      const releaseTip = release !== null && release.applies && release.ok && candidate !== null && release.authority.tipSha === candidate
        && (head === candidate || sameTree(head, candidate));
      if (!onMain && !releaseTip) return;
      const checked = failures.filter(one => coversItem(report, String(one["item"])));
      const commits = [...new Set(checked.map(one => String(one["sha"])))];
      const coveredCommits = answerTo(() => ["checked ancestors", gitDir, head, commits],
        () => new Set(commits.filter(sha => contains(head, sha, 2000))), ["checked ancestors", runId]);
      return { repo, failures: checked.filter(one => coveredCommits.has(String(one["sha"]))) };
    };
    if (store.transact(() => {
      const result = covered();
      const update = store.handle.prepare("UPDATE release_check_attempt SET settled_at = ? WHERE run = ? AND settled_at IS NULL AND EXISTS (SELECT 1 FROM run WHERE id = ? AND finished_at IS NOT NULL)").run(now.toISOString(), runId, runId);
      if (!update.changes) return false;
      if (!result) return true;
      const { repo, failures } = result;
      for (const failure of failures) {
        const sha = String(failure["sha"]);
        store.handle.prepare("UPDATE main_check_failure SET cleared_by_run = ?, cleared_at = ? WHERE id = ? AND cleared_at IS NULL").run(runId, now.toISOString(), Number(failure["id"]));
        store.recordAction({ at: now.toISOString(), actor: "toolroll", repo, taskId: null, runId, action: "main failure cleared", outcome: "cleared", source: "work", detail: `${String(failure["item"])} at ${sha.slice(0, 7)} · by run ${runId}` });
      }
      return true;
    })) settled++;
  }
  return settled;
}

/** The nightly's flow health: "the nightly check hasn't run since …" after 26 hours without a firing. Null when it ran
 * recently, or the project has no nightly check. */
export function nightlyHealthWords(store: Store, repo: string, configuredAt: string, now: Date): string | null {
  const last = store.handle.prepare("SELECT at FROM nightly_check WHERE repo = ? ORDER BY id DESC LIMIT 1").get(repo);
  const since = last === undefined ? configuredAt : String(last["at"]);
  if (now.getTime() - Date.parse(since) < NIGHTLY_MISSED_MS) return null;
  return last === undefined ? `the nightly check hasn't run since it was set up (${since.slice(0, 16).replace("T", " ")})` : `the nightly check hasn't run since ${since.slice(0, 16).replace("T", " ")}`;
}

export { fileIdentity, groupIdentity, journeyIdentity, unitIdentity, versionIdentity };

