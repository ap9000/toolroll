/**
 * The plane resumes an authorized release whose coordinator died (Codex round 1, finding 6, second half: "specify who
 * resumes an authorized journal after the coordinator itself dies — the CLI loop alone does not survive that event").
 *
 * `toolroll release` supervises its own run (release-supervise.ts): a stop release-stops.ts allows is run again from the
 * journal within a budget the journal keeps. When the coordinating process itself is gone — its terminal closed, the
 * computer slept through a pause, the process was killed — the journal sits at an allowed stop and nothing continues
 * it. This sweep (in the worker's maintenance pass) starts the same command a person would type, `toolroll release`
 * on that journal, from this plane's own installed build, and only when every one of these holds:
 *
 * - the journal's last stop is allowed to run again by itself (release-stops.ts stopPolicy is not "person"), and the
 *   journal isn't being set aside (--new), waiting on a new approval, or done;
 * - the coordinator is proven gone: the release's run lock is free or held by a process of this machine proved dead
 *   (taken here, as the CLI takes it), and the release's lease isn't held by a live coordinator, nor a person's own
 *   deploy still running;
 * - the stop is at least RESUME_AFTER_MS old (past every pause the supervisor itself would have waited);
 * - the journal's budget (release-supervise.ts budgetFor/exhausted, bound to the journal and candidate) allows one more
 *   run for this reason; the run is counted in the journal before anything starts, unless the supervisor already
 *   counted this very stop before it died — never a fresh budget;
 * - a branch release's task is filed (its terms, `--no-carry` included, are sealed in the plane): nothing about the
 *   original command's options is guessed;
 * - this stop wasn't resumed already (a marker beside the journal names the stop it resumed).
 *
 * Nothing here adds authority: the command re-proves the approval, the scope, the lease and its epoch, every open
 * operation and the candidate before acting, exactly as when a person runs it. It is never `--new`. It runs detached
 * from the service (its own session), so a deploy that restarts the service never stops it, as with a person's own
 * terminal; its output goes to a log beside the journal.
 */
import { spawn } from "node:child_process";
import { closeSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ENV_PREFIX, withoutLeadTokenEnv } from "./names.js";
import { outstandingReleaseOperations, releaseAuthority } from "./release-authority.js";
import { readJournal, writeJournal, type ReleaseJournal } from "./release.js";
import { mainRunKey } from "./release-main.js";
import { releaseBranchName, STRICT_RELEASE_VERSION } from "./release-cli.js";
import { takeReleaseRun } from "./release-next.js";
import { stopPolicy } from "./release-stops.js";
import { budgetFor, exhausted } from "./release-supervise.js";
import { releaseIssuerGone, type Store } from "./store.js";

/** A stop younger than this is left alone: a live supervisor resumes it itself within its own pauses (at most 5 min). */
export const RESUME_AFTER_MS = 5 * 60_000;

export type ResumeWorld = {
  stateDir: string;
  now: () => Date;
  /** Who holds the release's lease or a deploy of it still running, in words; null when nobody live does. */
  leaseHolder: (authority: number, now: Date) => string | null;
  /** The project the plane recorded for the release's task (task_ref.repo), or null when it has none. */
  projectOf: (taskId: string) => string | null;
  /** Start `toolroll release <args>` detached from this plane's installed build, in `cwd`, output to `log`. */
  start: (plan: { args: string[]; cwd: string; log: string }) => void;
  /** The run lock's seams (tests). */
  runLock?: Parameters<typeof takeReleaseRun>[3];
};

export type ResumeOutcome = { file: string; resumed: boolean; why: string };

const markerOf = (file: string) => file.replace(/\.json$/, ".resumed");

/** Every release journal in the plane's state folder: branch releases and releases from main, none set aside. */
function journalFiles(stateDir: string): string[] {
  const folders = [join(stateDir, "releases"), join(stateDir, "releases", "from-main")];
  return folders.flatMap(folder => {
    try { return readdirSync(folder).filter(name => name.endsWith(".json") && !name.includes(".superseded-")).map(name => join(folder, name)); } catch { return []; }
  });
}

function read(file: string): ReleaseJournal | null {
  try { return readJournal(file); } catch { return null; }
}

/** Why this journal isn't resumed by itself, or null when its last stop may be (the coordinator's absence aside). */
function notResumable(journal: ReleaseJournal, file: string, now: Date): string | null {
  const stop = journal.stopped;
  if (stop === null) return "it isn't stopped";
  if (journal.step === "done") return "it is done";
  if (journal.superseding != null) return "it is being set aside";
  if (journal.needsApproval === true) return "it waits for a person's new approval";
  if (stopPolicy(stop.reason, stop.waited ?? null) === "person") return `its stop (${stop.reason}) is a person's`;
  if (journal.mode !== "main" && journal.task.scopeDigest === null) return "its task isn't filed yet";
  const age = now.getTime() - Date.parse(stop.at);
  if (!(age >= RESUME_AFTER_MS)) return "its stop is recent";
  try {
    const marker = JSON.parse(readFileSync(markerOf(file), "utf8")) as { stoppedAt?: unknown };
    if (marker.stoppedAt === stop.at) return "this stop was resumed already";
  } catch { /* no marker: never resumed */ }
  return null;
}

const realpath = (path: string): string | null => { try { return realpathSync(path); } catch { return null; } };

/**
 * Why the journal's fields can't be handed to the command as they are, or null. The argv is built from them, so each is
 * checked first and nothing is ever guessed: the branch by the release command's own rule (never an option, within git's
 * ref-name rules), the version strict, and the checkout an absolute folder whose real path is exactly the path recorded
 * (no link swapped in on the way) and is the project the plane itself recorded for the release's task.
 */
function argvProblem(journal: ReleaseJournal, projectOf: (taskId: string) => string | null): string | null {
  if (typeof journal.packageVersion !== "string" || !STRICT_RELEASE_VERSION.test(journal.packageVersion)) return "its version isn't a plain release version";
  if (journal.mode !== "main" && (typeof journal.branch !== "string" || !releaseBranchName(journal.branch))) return "its branch isn't a branch name the release command takes";
  const checkout = journal.checkout;
  if (typeof checkout !== "string" || !isAbsolute(checkout) || resolve(checkout) !== checkout) return "its checkout isn't an absolute path";
  let folder = false;
  try { folder = statSync(checkout).isDirectory(); } catch { /* gone */ }
  if (!folder) return "its checkout is gone";
  if (realpath(checkout) !== checkout) return "its checkout's real path isn't the one recorded";
  const project = projectOf(journal.task.id);
  if (project === null || realpath(project) !== checkout) return "its checkout isn't the project Toolroll recorded for its task";
  return null;
}

/** The command a person would type to continue this journal: never --new. */
export function resumeArgs(journal: ReleaseJournal): string[] {
  const args = ["release", ...(journal.mode === "main" ? [journal.packageVersion] : ["--branch", journal.branch]), "--repo", journal.checkout, ...(journal.full === true ? ["--full"] : [])];
  // Belt to argvProblem: no value may be read as one of the command's own options.
  if (args.slice(1).some((arg, at, all) => arg.startsWith("-") && !["--branch", "--repo", "--full"].includes(arg) && all[at - 1] !== "--branch" && all[at - 1] !== "--repo")) throw new Error("A resumed release's arguments include an option of their own.");
  return args;
}

/** One sweep: resume each journal whose coordinator is proven gone and whose last stop allows it. */
export async function resumeOrphanedReleases(world: ResumeWorld): Promise<ResumeOutcome[]> {
  const outcomes: ResumeOutcome[] = [];
  for (const file of journalFiles(world.stateDir)) {
    const first = read(file);
    if (first === null) continue;
    const early = notResumable(first, file, world.now());
    if (early !== null) { outcomes.push({ file, resumed: false, why: early }); continue; }
    const key = first.mode === "main" ? mainRunKey(first.packageVersion) : first.branch;
    // The coordinator is gone only if its run lock is free (or its holder proved dead on this machine): taken here.
    const taken = await takeReleaseRun(world.stateDir, key, () => {}, { ...world.runLock, waitMs: 0 });
    if (!taken.ok) { outcomes.push({ file, resumed: false, why: `its coordinator (process ${taken.holder.pid} on ${taken.holder.host}) is still running` }); continue; }
    let plan: { args: string[]; cwd: string; log: string } | null = null;
    try {
      // Under the lock, from disk again: nothing else can be changing it now.
      const journal = read(file);
      const now = world.now();
      const why = journal === null ? "its journal can't be read" : notResumable(journal, file, now);
      if (why !== null || journal === null) { outcomes.push({ file, resumed: false, why: why ?? "its journal can't be read" }); continue; }
      const holder = journal.authority ? world.leaseHolder(journal.authority.id, now) : null;
      if (holder !== null) { outcomes.push({ file, resumed: false, why: `its lease is held (${holder})` }); continue; }
      const unsafe = argvProblem(journal, world.projectOf);
      if (unsafe !== null) { outcomes.push({ file, resumed: false, why: unsafe }); continue; }
      const stop = journal.stopped!;
      const budget = budgetFor(journal, now);
      const spent = exhausted(budget, stop.reason, now);
      if (spent !== null) { outcomes.push({ file, resumed: false, why: `its budget is spent: ${spent}` }); continue; }
      // Counted before anything starts — unless the supervisor counted this very stop before it died.
      if (!(budget.last !== null && Date.parse(budget.last.at) >= Date.parse(stop.at))) {
        budget.counts = { ...budget.counts, [stop.reason]: (budget.counts[stop.reason] ?? 0) + 1 };
        budget.total += 1;
        budget.last = { reason: stop.reason, step: journal.step, at: now.toISOString() };
      }
      journal.heal = budget;
      writeJournal(file, journal);
      writeFileSync(markerOf(file), `${JSON.stringify({ stoppedAt: stop.at, at: now.toISOString(), reason: stop.reason, step: journal.step })}\n`, { mode: 0o600 });
      plan = { args: resumeArgs(journal), cwd: journal.checkout, log: file.replace(/\.json$/, ".resume.log") };
    } finally { taken.release(); }
    if (plan === null) continue;
    // Started once the lock is free again: the command takes it itself, as a person's would.
    world.start(plan);
    outcomes.push({ file, resumed: true, why: `its coordinator was gone at an allowed stop (${first.stopped?.reason ?? "?"})` });
  }
  return outcomes;
}

// ---- the plane's own world ---------------------------------------------------------------------------------------------

/** Who holds a release's lease (a live coordinator), or a person's own deploy of it still running; null when nobody. */
export function liveReleaseHolder(store: Store, authority: number, now: Date): string | null {
  const record = releaseAuthority(store, authority);
  if (record === null) return null;
  if (record.leaseOwner !== null && record.leaseExpires !== null && record.leaseExpires > now.toISOString()) return `a coordinator until ${record.leaseExpires}`;
  const direct = outstandingReleaseOperations(store, authority).find(op => op.direct && !releaseIssuerGone(op));
  return direct === undefined ? null : `a deploy still running (operation ${direct.id})`;
}

/**
 * Start `toolroll release` from this build's own CLI, detached: its own session (a deploy that stops the service never
 * signals it), no terminal, output appended to the log beside the journal. The database is this plane's own, named
 * explicitly so the command can't pick another.
 */
/**
 * The toolroll entry this very process runs from: cli.js beside this module in the running build (never a `toolroll`
 * found on PATH), a regular file whose real path stays in the same folder. Null when it isn't there.
 */
export function serviceCli(moduleFile: string = fileURLToPath(import.meta.url)): string | null {
  const folder = realpath(dirname(moduleFile));
  if (folder === null) return null;
  const cli = realpath(join(folder, "cli.js"));
  try { return cli !== null && dirname(cli) === folder && lstatSync(cli).isFile() ? cli : null; } catch { return null; }
}

function startDetached(plan: { args: string[]; cwd: string; log: string }, database: string, cli: string | null = serviceCli()): void {
  if (cli === null) throw new Error("This build's own toolroll entry (cli.js) isn't beside it; nothing was started.");
  const out = openSync(plan.log, "a", 0o600);
  try {
    const child = spawn(process.execPath, [cli, ...plan.args], { cwd: plan.cwd, env: withoutLeadTokenEnv({ ...process.env, [`${ENV_PREFIX}DB`]: database }), detached: true, stdio: ["ignore", out, out] });
    child.on("error", () => { /* the journal still says where it stopped; the next sweep looks again */ });
    child.unref();
  } finally { closeSync(out); }
}

let sweeping = false;
let lastSweep = 0;
/** How often the worker looks for releases whose coordinator died. */
const RESUME_SWEEP_MS = 60_000;

/** The worker's sweep: at most one at a time, at most every RESUME_SWEEP_MS. Answers the journals it resumed. */
export async function sweepOrphanedReleases(store: Store, database: string, stateDir: string, now: Date): Promise<ResumeOutcome[]> {
  if (sweeping || now.getTime() - lastSweep < RESUME_SWEEP_MS) return [];
  // Nothing is counted or marked unless this build's own entry is there to start.
  const cli = serviceCli();
  if (cli === null) return [];
  sweeping = true;
  lastSweep = now.getTime();
  try {
    return (await resumeOrphanedReleases({ stateDir, now: () => new Date(), leaseHolder: (authority, at) => liveReleaseHolder(store, authority, at),
      projectOf: taskId => store.lookupRef(taskId)?.repo ?? null, start: plan => startDetached(plan, database, cli) }))
      .filter(one => one.resumed);
  } catch { return []; } finally { sweeping = false; }
}
