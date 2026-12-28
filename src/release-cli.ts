/**
 * `toolroll release <branch>` (release.ts): the command line around the release coordinator.
 *
 * `release <lease>` used to return a runner's lease; that is `toolroll worker release <lease>` now. The old form still
 * works for a value shaped like a lease id (a UUID), with a one-line warning, until the next minor version. A
 * UUID-shaped value given with release options is refused rather than guessed at.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";
// Loaded on first use, like the store: a static import prints Node's SQLite warning before the CLI can quiet it.
const sqlite = (): typeof import("node:sqlite") => createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
import { checkedEnvelopeJson } from "./contracts/cli.js";
import { readJournal, RELEASE_LIMITS, RELEASE_STEPS, runRelease, writeJournal, type ReleaseAdapters, type ReleaseOptions, type ReleaseOutcome } from "./release.js";
import { superviseRelease } from "./release-supervise.js";
import { exec, prepareRelease, processes, readMainVersion, recordedReleaseRepo, releaseAdapters } from "./release-adapters.js";
import { ownGh } from "./release-git.js";
import { mainRunKey, releaseBranchFor } from "./release-main.js";
import { journals, releaseGate, type GateReleaseWorld } from "./release-gate.js";
import { rescueDeployment, type RescueWorld } from "./deploy-rescue.js";
import { RELEASE_WAIT_MS, settleDeployment, takeReleaseRun, type RunLockSeams, type SettleWorld } from "./release-next.js";
import { databasePath, elapsedSeconds, latestReleaseStepTask, openStore, readSchemaVersion, releaseProgressFor, revokeRelease, SCHEMA_VERSION, type Database } from "./store.js";
import { dur, plural } from "./design/kit.js";
import { carryRefusalWords, proveCarry, setAskEveryReleaseCommit, setUnsandboxedCarry } from "./release-carry.js";
import { authenticateApprover, machineActing, personProof, proveCredential } from "./scope.js";
import { allowAutoPublish, setReleaseApproval } from "./release-auto.js";
import { createNightlyCheckFlow } from "./nightly-check.js";
import { aliasNightlyLane, optInGithubNightly, retireNightlyLane } from "./nightly-github.js";
import { parseSchedule } from "./flow-schedule.js";
import { grokRequestedFromArgv, readGrokTokenFile } from "./grok.js";

const RELEASE_HELP = `toolroll release [<version>] — release Toolroll from main: proves the version's release commit passed every
  required check on its pull request, asks you, runs the deploy check on this Mac, deploys here, tags, publishes.

  The release commit is main's squash merge of the release pull request from release-<version> (\`toolroll release
  prepare\`). It is proven with publication's own proof before anything is filed, again right before the deploy and
  again right before the tag; commits that land on main after it go in the next release. The deploy check builds it,
  upgrades a copy of your database and starts it against that copy (about 4 minutes), after your approval: it runs
  this commit's code with full access to this computer. With no version, main's own. Run the same command to go on
  after any stop.

  --full                 run the full release check on this Mac (about 40 minutes) instead of the deploy check

toolroll release prepare <version> [--notes <file>] — open the version pull request: a release-<version> branch from
  main with only the version changed in package.json and package-lock.json, and the CHANGELOG entry (--notes, unless
  CHANGELOG.md already has one). Merge it like any pull request once its checks pass, then run \`toolroll release
  <version>\`.

toolroll release <branch> — the earlier way: release from a pushed branch with an open pull request (kept until the
  releases it began are finished)

  First looks at the pull request's checks: a required check that failed stops before anything is filed or sent for
  approval, and checks not started or still running are named and waited for (stopping if they don't finish within
  the gate's limit). Then requires an active approver's scope approval (the only human step) and a passing Full check
  on the exact commit.
  Completes that result, drains, backs up, deploys and relinks both CLI names to that commit. After PR checks pass,
  squash-merges, deletes the matching remote branch, verifies the merged tree and tags. Both macOS legs gate npm
  publication; Homebrew waits for its checks to register and all pass before merging.

  A stop that clears on its own (GitHub not answering, Toolroll's own git busy on the checkout, CI, npm or Homebrew
  catching up, an earlier operation's process ending) doesn't end the release: it goes on by itself from its journal,
  within a budget the journal keeps. A failed CI job whose runner failed before the tests is run again once; any other red check waits for
  you to rerun it or push a fix. Run the same command to go on after any other stop. It reads where the release got to
  and does the one thing that's next: finishes a deployment forward, puts one back, lifts a pause left before a swap,
  follows another run of the release (naming its computer and process), or waits for your approval. It says what it
  did. A branch behind main is brought up to date for you; that new commit needs its own approval, CI and check.
  --new starts over for a new commit and sets the earlier release's task aside (stopped, put away, its approval
  withdrawn), refused once it began merging.

  A branch whose name is one of this command's own words (approve, status, nightly, carry…) is named with --branch <name>
  or after --: \`toolroll release --branch status\`.

toolroll release approve [<branch>] [--repo <path>] — approve the release waiting for you: shows the release, GitHub CI
  now, what approving does, what changed and every term, then asks for your password (or uses your remembered login
  where Passwordless allows it). Names the waiting releases when more than one could be meant. With --json it never
  prompts: --as <you> --token <password> --digest <card digest>

toolroll release status [<task>] — the steps of a release (the newest one recorded, or the release task named): each
  step's state and how long it took, and where it stopped

toolroll release carry <release> --to <commit> [--request <id>] — carry a person's release approval to a later commit

  Only tests, docs and the changelog may change after the approval, within the limits, with an identical production
  build. Anything else is refused, naming the commit, path and rule, and that commit needs a person's approval.

toolroll release revoke <release> — stop carrying later commits (before the merge starts)

toolroll release nightly --repo <path> --as <you> --token <password> [--schedule daily:03:00@<zone>] [--start]
  — the full release check of main's head every night, approved once with your password; it never deploys,
  merges or completes, and a failure tells you and holds composed releases until a full check passes

toolroll release nightly --github --repo <path> --as <you> --token <password> — read GitHub's Nightly runs on main
  for this project (its recorded GitHub remote): a lane that fails its tests holds every deploy of the project, a
  release's merge and its tag until a later nightly passes it, or the release's own CI re-ran it after the failure and
  passed. --lane-alias <lane-id> <new name> says a renamed job is the same lane; --lane-retire <lane-id> retires a
  lane no required check names any more (both with your password)

toolroll release ask-every-commit on|off --repo <path> [--as <you> --token <password>] — this project's releases ask
  for every later commit (on), or carry test-only commits again (off: your password, never the lead's token)

toolroll release auto-approve on|off --repo <path> [--as <you> --token <password>] — this project's release approval:
  on approves a release automatically once its pull request's CI and the release check pass on the exact commit
  (your password typed now, never the lead's token or a remembered login); off asks you again (no password).

toolroll release publish-ok <task> --as <you> --token <password> — let an automatically approved release that was held
  after its merge (its checks stopped passing) go on to its tag, publication and Homebrew (a person only)

toolroll release unsandboxed-carry on|off --repo <path> [--as <you> --token <password>] — carry release approvals
  when this project's checks aren't sandboxed (on: your password, never the lead's token). With it on, later
  test-only commits of a release run outside the sandbox without being shown to you first. Off by default; it counts
  only for releases approved while it is on.

Options
  --no-carry             every later commit of this release asks for approval again
  --to <commit>          with carry: the later commit
  --request <id>         with carry: the request's own id, so a retry is the same request
  --repo <path>          the gate checkout the release check runs in (default: this checkout)
  --new                  release a new commit on the branch, setting the earlier unfinished release aside
  --limit <step>=<min>   change one step's time limit (${Object.entries(RELEASE_LIMITS).map(([step, minutes]) => `${step} ${minutes}`).join(", ")})
  --tap <owner/name>     the Homebrew tap (default ap9000/homebrew-toolroll)
  --json                 answer with one machine envelope

A runner's lease is returned with \`toolroll worker release <lease>\`.`;

/** A runner lease id (claim.ts mints randomUUID()). */
const LEASE_SHAPED = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const LEASE_DEPRECATION = "`toolroll release <lease>` is now `toolroll worker release <lease>`; the old form goes in the next minor version.";

export type ReleaseCliDeps = {
  adapters?: ReleaseAdapters;
  stateDir?: string;
  cwd?: string;
  /** The deprecated lease form, handed to the worker command. */
  releaseLease?: (args: readonly string[]) => Promise<number>;
  warn?: (line: string) => void;
  /** What --release-gate reads and changes (release-gate.ts); the installation's own by default. */
  gateWorld?: GateReleaseWorld;
  /** What --recover-deploy reads and runs (deploy-rescue.ts); the installation's own by default. */
  rescueWorld?: RescueWorld;
  /** What a stopped deployment left, settled before the release goes on (release-next.ts). Tests that inject adapters skip it. */
  settle?: SettleWorld;
  runLock?: RunLockSeams;
  /** main's version (a release with none named); the recorded repository's, from GitHub, by default. */
  mainVersion?: () => Promise<string | null>;
  /** `release prepare` (release-adapters.ts prepareRelease) by default. */
  prepare?: (input: { version: string; notes: string | null }) => Promise<{ ok: true; pr: number; branch: string; commit: string } | { ok: false; why: string }>;
  /** The plane's database for the authority commands (default: this installation's). */
  database?: string;
  now?: () => Date;
};

const VALUE_FLAGS = new Set(["--repo", "--limit", "--tap", "--release-gate", "--to", "--request", "--as", "--token", "--schedule", "--stage", "--lane-retire", "--branch", "--notes", "--db"]);
const BARE_FLAGS = new Set(["--new", "--json", "--help", "--yes", "--no-carry", "--start", "--recover-deploy", "--github", "--full"]);
/** A version, as `toolroll release <version>` takes it: never a branch (a branch shaped so is named with --branch). */
const VERSION_ARG = /^\d+\.\d+\.\d+$/;
/** A strict release version (MAJOR.MINOR.PATCH, no leading zeros, nothing else): what the plane hands back to this command
 * when it continues a release by itself (release-resume.ts). Every one also passes VERSION_ARG. */
export const STRICT_RELEASE_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
/** A branch name this command takes: plain characters, never an option (a leading "-"), and within git's ref-name rules
 * (no "..", no empty, dot-led, ".lock" or dot-ended component, not HEAD), so it can't be read as anything but a branch. */
export function releaseBranchName(name: string): boolean {
  if (name === "" || name === "HEAD" || name.length > 255 || name.startsWith("-") || !/^[A-Za-z0-9._/-]+$/.test(name) || name.includes("..")) return false;
  return name.split("/").every(part => part !== "" && !part.startsWith(".") && !part.endsWith(".lock") && !part.endsWith("."));
}

export async function runReleaseCommand(args: readonly string[], write: (line: string) => void, deps: ReleaseCliDeps = {}): Promise<number> {
  // The flag, not a secret's value that happens to read "--json".
  // A secret is never exactly one of these names (the loop below refuses that as a missing value).
  const bare = new Set(args.filter(one => BARE_FLAGS.has(one)));
  const json = bare.has("--json");
  const refuse = (reason: string, message: string, code: number) => {
    write(json ? checkedEnvelopeJson({ ok: false, command: "release", reason, message }) : message);
    return code;
  };
  const positional: string[] = [];
  const limits: Record<string, number> = {};
  let stage: string | undefined, laneRetire: string | undefined, laneAlias: [string, string] | undefined;
  // `--branch <name>` (or `-- <name>`) names the branch outright, so a branch called "status", "nightly" or "carry" is
  // still a branch and never one of this command's own words.
  let branchFlag: string | undefined, literal = false, branchFlags = 0;
  // Only what follows `--` is literal: it never changes how the words before it read.
  const literalArgs: string[] = [];
  let repo: string | undefined, tap: string | undefined, gate: string | undefined, to: string | undefined, request: string | undefined, as: string | undefined, token: string | undefined, scheduleFlag: string | undefined, notes: string | undefined, dbFlag: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const raw = args[i]!;
    // After `--`, every argument is a branch name, never a flag or a subcommand.
    if (raw === "--" && !literal) { literal = true; continue; }
    if (literal) { literalArgs.push(raw); continue; }
    if (BARE_FLAGS.has(raw)) continue;
    // `--lane-alias <lane-id> <new name>`: two values, neither a flag of this command.
    if (raw === "--lane-alias") {
      const [id, name] = [args[i + 1], args[i + 2]];
      if (id === undefined || name === undefined || id.startsWith("--") || name.startsWith("--")) return refuse("usage", "--lane-alias takes <lane-id> <new name>.", 2);
      laneAlias = [id, name];
      i += 2;
      continue;
    }
    // `--flag=value` for every value flag; a secret (--token) is also the next argument even when it starts with "--".
    const equals = raw.startsWith("--") ? raw.indexOf("=") : -1;
    const arg = equals === -1 ? raw : raw.slice(0, equals);
    if (VALUE_FLAGS.has(arg)) {
      const value = equals === -1 ? args[i + 1] : raw.slice(equals + 1);
      // A secret may start with "--"; it is the value unless it is exactly one of this command's flags (never swallowed).
      const namesFlag = value !== undefined && (BARE_FLAGS.has(value) || VALUE_FLAGS.has(value.split("=")[0]!));
      if (value === undefined || (equals === -1 && value.startsWith("--") && (arg !== "--token" || namesFlag))) return refuse("usage", `${arg} takes a value.`, 2);
      if (equals === -1) i += 1;
      if (arg === "--repo") repo = value;
      else if (arg === "--to") to = value;
      else if (arg === "--request") request = value;
      else if (arg === "--as") as = value;
      else if (arg === "--token") token = value;
      else if (arg === "--schedule") scheduleFlag = value;
      else if (arg === "--tap") tap = value;
      else if (arg === "--release-gate") gate = value;
      else if (arg === "--stage") stage = value;
      else if (arg === "--lane-retire") laneRetire = value;
      else if (arg === "--branch") { branchFlag = value; branchFlags += 1; }
      else if (arg === "--notes") notes = value;
      else if (arg === "--db") dbFlag = value;
      else {
        const match = /^([a-z]+)=([0-9]+)$/.exec(value);
        if (match === null || !(match[1]! in RELEASE_LIMITS) || Number(match[2]) < 1) return refuse("usage", `--limit takes <step>=<minutes> for one of: ${Object.keys(RELEASE_LIMITS).join(", ")}.`, 2);
        limits[match[1]!] = Number(match[2]);
      }
      continue;
    }
    if (raw.startsWith("--")) return refuse("usage", `Unknown option ${arg}.\n${RELEASE_HELP}`, 2);
    positional.push(arg);
  }
  if (bare.has("--help")) { write(RELEASE_HELP); return 0; }
  const grokReq = grokRequestedFromArgv(args, process.env);
  if (grokReq.requested) {
    if (grokReq.conflict !== undefined) return refuse("grok-forbidden", grokReq.conflict, 3);
    if (token !== undefined) return refuse("grok-forbidden", "Grok Bot authenticates only from its private credential file; --token is not allowed.", 3);
    const isStatusOnly = branchFlag === undefined && literalArgs.length === 0 && positional[0] === "status" && positional.length <= 2
      && args.every(arg => {
        if (!arg.startsWith("--")) return true;
        const k = arg.split("=")[0]!;
        return k === "--json" || k === "--as" || k === "--db";
      });
    if (!isStatusOnly) {
      return refuse("grok-forbidden", "Grok Bot can only read `toolroll release status`. Starting, preparing, approving, or changing releases requires a person.", 3);
    }
    return runStatusCommand(positional[1], write, json, dbFlag === undefined ? deps : { ...deps, database: dbFlag }, true);
  }
  if (gate !== undefined) {
    if (positional.length > 0 || branchFlag !== undefined || literalArgs.length > 0 || args.some(arg => ["--repo", "--limit", "--tap", "--new"].includes(arg))) return refuse("usage", "--release-gate <id> takes no branch or release options.", 2);
    return runGateRelease(gate, bare.has("--yes"), write, json, deps.gateWorld ?? installedGateWorld());
  }
  if (bare.has("--recover-deploy")) {
    if (positional.length > 0 || branchFlag !== undefined || literalArgs.length > 0 || args.some(arg => ["--repo", "--limit", "--tap", "--new", "--release-gate"].includes(arg.split("=")[0]!))) return refuse("usage", "--recover-deploy takes only --stage <dir>, --yes and --json.", 2);
    return runRescue(stage, bare.has("--yes"), write, json, deps.rescueWorld ?? installedRescueWorld(deps.cwd ?? process.cwd()));
  }
  if (stage !== undefined) return refuse("usage", "--stage goes with --recover-deploy.", 2);
  if (bare.has("--yes")) return refuse("usage", "--yes goes with --release-gate <id> or --recover-deploy; a release needs no confirmation beyond the owner's approval.", 2);
  if (bare.has("--github") || laneAlias !== undefined || laneRetire !== undefined) {
    if (positional[0] !== "nightly" || positional.length !== 1) return refuse("usage", "--github, --lane-alias and --lane-retire go with `toolroll release nightly`.", 2);
    if ([bare.has("--github"), laneAlias !== undefined, laneRetire !== undefined].filter(Boolean).length !== 1 || scheduleFlag !== undefined || bare.has("--start")) return refuse("usage", "Use one of --github, --lane-alias or --lane-retire, without --schedule or --start.", 2);
    return runGithubNightlyCommand({ repo: repo === undefined ? undefined : resolve(deps.cwd ?? process.cwd(), repo), as, token, alias: laneAlias, retire: laneRetire }, write, json, deps);
  }
  const named = branchFlag !== undefined || literalArgs.length > 0;
  // One branch, named one way: never a guess between two.
  if (branchFlags > 1 || literalArgs.length > 1 || (branchFlag !== undefined && (positional.length > 0 || literalArgs.length > 0)) || (literalArgs.length > 0 && positional.length > 0)) {
    return refuse("usage", "Name the branch once: `toolroll release <branch>`, `--branch <name>` or `-- <name>`, never two of them.", 2);
  }
  if (branchFlag !== undefined && branchFlag === "") return refuse("usage", "--branch takes a branch name.", 2);
  // `release status [<task>]`: the steps recorded for a release. A branch named "status" is released with
  // `--branch status` (or `-- status`).
  if (!named && positional[0] === "status" && positional.length <= 2) {
    if (args.some(arg => { const k = arg.split("=")[0]!; return (VALUE_FLAGS.has(k) && k !== "--db") || ["--new", "--no-carry", "--start"].includes(arg); })) return refuse("usage", "`toolroll release status [<task>]` takes only --json.", 2);
    return runStatusCommand(positional[1], write, json, dbFlag === undefined ? deps : { ...deps, database: dbFlag });
  }
  // `release approve` is the toolroll command's own (cli.ts routes it to the operate commands); never a branch here.
  if (!named && positional[0] === "approve") return refuse("usage", "Run `toolroll release approve [<branch>]`. A branch named approve is released with `--branch approve`.", 2);
  if (!named && positional[0] === "nightly" && positional.length === 1) return runNightlyCommand({ repo: repo === undefined ? undefined : resolve(deps.cwd ?? process.cwd(), repo), as, token, schedule: scheduleFlag, start: bare.has("--start") }, write, json, deps);
  if (!named && ["carry", "revoke", "ask-every-commit", "unsandboxed-carry", "auto-approve", "publish-ok"].includes(positional[0] ?? "") && positional.length === 2) {
    return runAuthorityCommand(positional[0] as "carry" | "revoke" | "ask-every-commit" | "unsandboxed-carry" | "auto-approve" | "publish-ok", positional[1]!, { to, request, as, token, repo: repo === undefined ? undefined : resolve(deps.cwd ?? process.cwd(), repo) }, write, json, deps);
  }
  // A release from main (docs/plans/release-from-main.md): `prepare <version>`, `<version>`, or nothing (main's own).
  if (!named && positional[0] === "prepare") {
    if (positional.length !== 2 || !VERSION_ARG.test(positional[1]!)) return refuse("usage", "`toolroll release prepare <version>` takes one version (0.9.119, say).", 2);
    return runPrepareCommand(positional[1]!, { repo: resolve(deps.cwd ?? process.cwd(), repo ?? "."), notes: notes === undefined ? undefined : resolve(deps.cwd ?? process.cwd(), notes) }, write, json, deps);
  }
  if (notes !== undefined) return refuse("usage", "--notes goes with `toolroll release prepare <version>`.", 2);
  const fromMain = !named && (positional.length === 0 || (positional.length === 1 && VERSION_ARG.test(positional[0]!)));
  if (fromMain && bare.has("--no-carry")) return refuse("usage", "--no-carry doesn't apply to releases from main: nothing carries, the release commit never moves.", 2);
  if (!fromMain && bare.has("--full")) return refuse("usage", "--full goes with `toolroll release <version>`.", 2);
  if (!fromMain && !named && positional.length !== 1) return refuse("usage", `Which version? \`toolroll release <version>\`.\n${RELEASE_HELP}`, 2);
  // A release from main names its version (or main's own); its journal and lock are the version's, never a branch's.
  let version: string | undefined = fromMain ? positional[0] : undefined;
  const branch = fromMain ? "" : branchFlag ?? literalArgs[0] ?? positional[0]!;

  if (!fromMain && !named && LEASE_SHAPED.test(branch)) {
    const releaseOptions = args.filter(arg => VALUE_FLAGS.has(arg) || arg === "--new");
    if (releaseOptions.length > 0) return refuse("ambiguous", `${branch} looks like a lease id, but ${releaseOptions[0]} is a release option. Return a lease with \`toolroll worker release <lease>\`; a branch shaped like a lease id can't be released.`, 2);
    (deps.warn ?? (line => process.stderr.write(`${line}\n`)))(LEASE_DEPRECATION);
    if (deps.releaseLease === undefined) return refuse("usage", "This build can't return leases from here: use `toolroll worker release <lease>`.", 2);
    return deps.releaseLease(args);
  }
  if (!fromMain && !releaseBranchName(branch)) return refuse("usage", `${branch} is not a branch name this command takes.`, 2);

  const checkout = resolve(deps.cwd ?? process.cwd(), repo ?? ".");
  const stateDir = deps.stateDir ?? dirname(databasePath(process.env, homedir()));
  // The coordinator talks to this computer's database through its own build: one that isn't the database's own build
  // (a candidate's checkout run before its deploy, say) would migrate it under the running services. Refused first.
  if (fromMain && deps.adapters === undefined) {
    const problem = liveSchemaProblem(deps.database ?? databasePath(process.env, homedir()));
    if (problem !== null) return refuse("mixed-runtime", problem, 3);
  }
  const lines: string[] = [];
  const say = (line: string) => { if (json) lines.push(line); else write(line); };
  const adapters = deps.adapters === undefined
    ? releaseAdapters({ checkout, say, ...(tap === undefined ? {} : { tap }), ...(limits["deploy"] === undefined ? {} : { deployMinutes: limits["deploy"] }) })
    : { ...deps.adapters, say };
  if (fromMain && version === undefined) {
    const read = deps.mainVersion ?? (async () => readMainVersion(exec, ownGh(), await adapters.repo.github()));
    try { version = await read() ?? undefined; }
    catch (error) { return refuse("github", `Couldn't read main's version from GitHub: ${(error as Error).message}. Name it: \`toolroll release <version>\`.`, 3); }
    if (version === undefined) return refuse("usage", "Main's package.json names no version. Name it: `toolroll release <version>`.", 2);
  }
  const lockKey = version === undefined ? branch : mainRunKey(version);
  // One command: wait out another run of this release, settle what a stopped deployment left, then go on from the journal.
  const taken = await takeReleaseRun(stateDir, lockKey, say, deps.runLock);
  if (!taken.ok) return refuse("running", `The release of ${version ?? branch} is being run by ${taken.holder.host} (process ${taken.holder.pid}), which goes on by itself; this command followed it for ${Math.max(1, Math.round((deps.runLock?.waitMs ?? RELEASE_WAIT_MS) / 60_000))} min and changed nothing. \`toolroll release status\` shows where it is.`, 3);
  let next: string | null = null;
  try {
    const world = deps.settle ?? (deps.adapters === undefined ? { rescue: installedRescueWorld(checkout), gate: installedGateWorld() } : null);
    if (world !== null) {
      const settled = await settleDeployment(world, say);
      if (!settled.ok) return refuse("deployment", settled.message, 3);
    }
    // One lease owner for this command's runs in a row (release.ts leaseOwner): its own earlier run is never "another
    // coordinator", while two commands never share one.
    const base: ReleaseOptions = { branch: version === undefined ? branch : releaseBranchFor(version), checkout, stateDir, limits, noCarry: bare.has("--no-carry"), leaseOwner: randomUUID(),
      ...(version === undefined ? {} : { version, full: bare.has("--full") }) };
    // A stop release-stops.ts lets the release take again by itself is taken again from its journal, under this run
    // lock, within the budget the journal keeps (release-supervise.ts): `base` alone, never --new again.
    const outcome = await superviseRelease(await runRelease({ ...base, fresh: bare.has("--new") }, adapters), {
      again: () => runRelease(base, adapters), now: () => adapters.now(), sleep: ms => adapters.sleep(ms), say, read: readJournal, write: writeJournal,
      handOver: done => {
        if (deps.adapters === undefined) next = deployedBuildToContinue(done, deps.database ?? databasePath(process.env, homedir()));
        return next !== null;
      },
    });
    if (next === null) return report(outcome, write, json, lines);
  } finally { taken.release(); }
  // The run's lock is free again: the deployed build takes the release over from its journal, with the same words
  // (never --new: that would set the journal aside).
  const bin = next as string;
  if (!json) write(`  This build (database schema ${SCHEMA_VERSION}) can't open the database the deploy upgraded; the deployed build goes on: ${bin}`);
  return continueWith(bin, args.filter(arg => arg !== "--new"), deps.cwd ?? process.cwd());
}

function report(outcome: ReleaseOutcome, write: (line: string) => void, json: boolean, lines: readonly string[]): number {
  const release = outcome.journal === null ? null : {
    branch: outcome.journal.branch, candidate: outcome.journal.candidate.sha, tree: outcome.journal.candidate.tree, version: outcome.journal.packageVersion,
    tag: outcome.journal.tag, pullRequest: outcome.journal.pr, task: outcome.journal.task.id, step: outcome.journal.step,
    merge: outcome.journal.merge?.sha ?? null, runtime: outcome.journal.deploy?.runtime ?? null,
  };
  if (outcome.ok) {
    if (json) write(checkedEnvelopeJson({ ok: true, command: "release", release, journal: outcome.file, said: lines }));
    return 0;
  }
  if (json) {
    write(checkedEnvelopeJson({ ok: false, command: "release", reason: outcome.reason, message: outcome.message, step: outcome.step, release, journal: outcome.file, resume: outcome.resume, said: lines }));
  } else {
    write(`✗ Stopped at ${outcome.step}: ${outcome.message}`);
    write(`  Continue from there: ${outcome.resume}`);
  }
  // A usage slip or refusal before anything began is 2; a stop along the way is 3 ("no", not "broken"), as elsewhere.
  return outcome.reason === "usage" ? 2 : 3;
}

/** The installation's live database, LaunchAgents and processes, for --release-gate. */
function installedGateWorld(): GateReleaseWorld {
  const database = databasePath(process.env, homedir());
  const agents = join(homedir(), "Library", "LaunchAgents");
  return {
    database, stateDir: dirname(database), now: () => new Date(), processes,
    open: () => {
      const db = new (sqlite().DatabaseSync)(database) as unknown as Database;
      db.exec("PRAGMA busy_timeout=5000");
      return db;
    },
    // The laptop service too: two services on one database is a conflict the gate names, never one it skips.
    servicePlists: () => ["com.toolroll.browser", "com.standing-orders.browser", "com.toolroll.up"].map(label => join(agents, `${label}.plist`))
      .filter(path => existsSync(path)).map(path => ({ path, text: readFileSync(path, "utf8") })),
  };
}

/** The installation's deployments, its plane's records and the release's own recovery road, for --recover-deploy. */
function installedRescueWorld(cwd: string): RescueWorld {
  const database = databasePath(process.env, homedir());
  const stateDir = dirname(database);
  const adapters = releaseAdapters({ checkout: cwd, say: line => process.stderr.write(`${line}\n`) });
  return {
    database, stateDir,
    journals: () => journals(stateDir),
    runWorktree: run => {
      if (!existsSync(database)) return null;
      const db = new (sqlite().DatabaseSync)(database, { readOnly: true }) as unknown as Database;
      try {
        const row = db.prepare("SELECT worktree FROM run WHERE id = ?").get(run);
        return typeof row?.["worktree"] === "string" && row["worktree"] !== "" ? row["worktree"] : null;
      } catch { return null; } finally { db.close(); }
    },
    recover: async input => {
      const answer = await adapters.toolroll.recoverDeploy(input);
      return answer.ok ? { ok: true } : { ok: false, message: answer.message };
    },
  };
}

async function runRescue(stage: string | undefined, yes: boolean, write: (line: string) => void, json: boolean, world: RescueWorld): Promise<number> {
  let outcome: Awaited<ReturnType<typeof rescueDeployment>>;
  try { outcome = await rescueDeployment(stage, yes, world); }
  catch (error) { outcome = { ok: false, reason: "failed", message: `${(error as Error).message} Run \`toolroll release --recover-deploy --yes\` again once the cause is fixed.` }; }
  if (!outcome.ok) {
    write(json ? checkedEnvelopeJson({ ok: false, command: "release", reason: outcome.reason, message: outcome.message }) : `✗ ${outcome.message}`);
    return outcome.reason === "usage" ? 2 : 3;
  }
  if (json) { write(checkedEnvelopeJson({ ok: true, command: "release", recovery: { acted: outcome.acted, stage: outcome.stage, phase: outcome.phase, said: outcome.words } })); return 0; }
  for (const line of outcome.words) write(outcome.acted ? `✓ ${line}` : line);
  return 0;
}

function runGateRelease(id: string, yes: boolean, write: (line: string) => void, json: boolean, world: GateReleaseWorld): number {
  let outcome: ReturnType<typeof releaseGate>;
  try { outcome = releaseGate(id, world, yes); } catch (error) { outcome = { ok: false, reason: "error", message: `${(error as Error).message} The update pause was left as it is.` }; }
  if (!outcome.ok) {
    write(json ? checkedEnvelopeJson({ ok: false, command: "release", reason: outcome.reason, message: outcome.message }) : `✗ ${outcome.message}`);
    return outcome.reason === "usage" ? 2 : 3;
  }
  if (json) {
    write(checkedEnvelopeJson({ ok: true, command: "release", gate: { id: outcome.id, released: outcome.released, stage: outcome.stage, proof: outcome.proof } }));
    return 0;
  }
  write(outcome.released ? `✓ Lifted update pause ${outcome.id}: new work can start again.` : `Update pause ${outcome.id} was left before its deployment's swap:`);
  for (const line of outcome.proof) write(`  • ${line}`);
  if (!outcome.released) write(`Lift it: toolroll release --release-gate ${outcome.id} --yes`);
  return 0;
}

/**
 * The release's authority from the command line (release-once.md): ask for a carry (anyone may ask, the lead
 * included; only the rules decide), stop carrying (only ever stricter), or change the project's carry setting
 * (turning carrying back on is a person's own command, never the lead's or a remote token's).
 */
async function runAuthorityCommand(command: "carry" | "revoke" | "ask-every-commit" | "unsandboxed-carry" | "auto-approve" | "publish-ok", target: string, flags: { to: string | undefined; request: string | undefined; repo: string | undefined; as: string | undefined; token: string | undefined },
  write: (line: string) => void, json: boolean, deps: ReleaseCliDeps): Promise<number> {
  const name = `release ${command}`;
  const answer = (ok: boolean, fields: Record<string, unknown>, words: string, code: number) => {
    write(json ? checkedEnvelopeJson({ ok, command: name, ...fields } as never) : words);
    return code;
  };
  const database = deps.database ?? databasePath(process.env, homedir());
  if (!existsSync(database)) return answer(false, { reason: "no-plane", message: "This machine has no Toolroll database." }, "This machine has no Toolroll database.", 1);
  const store = openStore(database);
  const now = (deps.now ?? (() => new Date()))();
  try {
    if (command === "ask-every-commit") {
      if (target !== "on" && target !== "off") return answer(false, { reason: "usage", message: "ask-every-commit takes on or off." }, "ask-every-commit takes on or off.", 2);
      if (flags.repo === undefined) return answer(false, { reason: "usage", message: "Name the project with --repo <path>." }, "Name the project with --repo <path>.", 2);
      // Turning carrying back on relaxes a release's rules: a person's own ceremony, as an approval needs (a password
      // typed now, a re-check, or their own session), never a lead or remote token. Turning it off is only stricter.
      let actor = "cli";
      if (target === "off") {
        const refused = (message: string) => answer(false, { reason: "person-only", message }, message, 1);
        if (machineActing() || process.env["TOOLROLL_LEAD_TOKEN"] !== undefined || process.env["TOOLROLL_REMOTE_TOKEN"] !== undefined) return refused("Only a person turns carrying back on, never the lead or a remote token.");
        if (flags.as === undefined || flags.token === undefined) return refused("Turning carrying back on needs your password: add --as <you> --token <password>.");
        const proved = authenticateApprover(store, flags.as, flags.token, flags.repo);
        if (!proved.ok || !personProof(proved.method)) return refused("Only an approver of this project, proved as a person, turns carrying back on.");
        actor = flags.as;
      }
      setAskEveryReleaseCommit(store, flags.repo, target === "on", actor, now);
      const words = target === "on" ? "Every later release commit in this project asks for approval." : "Later test-only release commits ship under the release approval.";
      return answer(true, { repo: flags.repo, ask: target === "on" }, words, 0);
    }
    if (command === "publish-ok") {
      // A person's own decision to go on after an automatic release's checks stopped passing past its merge: never the
      // lead, a remote token or a mode.
      const refused = (message: string) => answer(false, { reason: "person-only", message }, message, 1);
      if (machineActing() || process.env["TOOLROLL_LEAD_TOKEN"] !== undefined || process.env["TOOLROLL_REMOTE_TOKEN"] !== undefined) return refused("Only a person lets a held release go on, never the lead or a remote token.");
      if (flags.as === undefined || flags.token === undefined || flags.token === "") return refused("Letting a held release go on needs your password: add --as <you> --token <password>.");
      const repo = store.lookupRef(target)?.repo ?? null;
      if (repo === null) return answer(false, { reason: "not-found", message: `No release task ${target}.` }, `No release task ${target}.`, 1);
      const proved = authenticateApprover(store, flags.as, flags.token, repo);
      if (!proved.ok || !personProof(proved.method)) return refused("Only an approver of this project, proved as a person, lets a held release go on.");
      const allowed = allowAutoPublish(store, { taskId: target, by: flags.as, now });
      return allowed.ok ? answer(true, { task: target }, `Release task ${target} may be tagged and published: rerun \`toolroll release\` to go on.`, 0) : answer(false, { reason: "refused", message: allowed.why }, allowed.why, 1);
    }
    if (command === "auto-approve") {
      if (target !== "on" && target !== "off") return answer(false, { reason: "usage", message: "auto-approve takes on or off." }, "auto-approve takes on or off.", 2);
      if (flags.repo === undefined) return answer(false, { reason: "usage", message: "Name the project with --repo <path>." }, "Name the project with --repo <path>.", 2);
      const repo = store.listProjects().map(one => one.path).find(path => path === flags.repo) ?? null;
      if (repo === null) return answer(false, { reason: "not-found", message: "That isn't a project Toolroll knows." }, "That isn't a project Toolroll knows.", 1);
      // Turning it on lets releases approve themselves: a credential act (docs/plans/passwordless.md), only a password
      // typed now by an approver of this project — never the lead's token, an API token, a remembered login or a session.
      // Turning it off only asks a person again, so it needs no password.
      let actor = flags.as ?? "cli";
      if (target === "on") {
        const refused = (message: string) => answer(false, { reason: "person-only", message }, message, 1);
        if (machineActing() || process.env["TOOLROLL_LEAD_TOKEN"] !== undefined || process.env["TOOLROLL_REMOTE_TOKEN"] !== undefined) return refused("Only a person turns on automatic release approval, never the lead or a remote token.");
        if (flags.as === undefined || flags.token === undefined || flags.token === "") return refused("Turning on automatic release approval needs your password: add --as <you> --token <password>.");
        const proved = proveCredential(store, flags.as, flags.token, repo);
        if (!proved.ok) return refused("Only an approver of this project, with their password typed now, turns on automatic release approval.");
        actor = flags.as;
      }
      const changed = setReleaseApproval(store, repo, target === "on", actor, now);
      const words = target === "on"
        ? "Releases in this project approve themselves once the pull request's CI and the release check pass on the exact commit. You're told when one does; anything red still asks you."
        : `Releases in this project ask you again.${changed.withdrawn.length === 0 ? "" : ` ${changed.withdrawn.length} automatic approval${changed.withdrawn.length === 1 ? " was" : "s were"} taken back.`}`;
      return answer(true, { repo, autoApprove: target === "on", changed: changed.changed, withdrawn: changed.withdrawn }, words, 0);
    }
    if (command === "unsandboxed-carry") {
      if (target !== "on" && target !== "off") return answer(false, { reason: "usage", message: "unsandboxed-carry takes on or off." }, "unsandboxed-carry takes on or off.", 2);
      if (flags.repo === undefined) return answer(false, { reason: "usage", message: "Name the project with --repo <path>." }, "Name the project with --repo <path>.", 2);
      // Turning it on relaxes a release's rules: a person's own ceremony, as an approval needs, never a lead or remote
      // token. Turning it off is only stricter.
      let actor = "cli";
      if (target === "on") {
        const refused = (message: string) => answer(false, { reason: "person-only", message }, message, 1);
        if (machineActing() || process.env["TOOLROLL_LEAD_TOKEN"] !== undefined || process.env["TOOLROLL_REMOTE_TOKEN"] !== undefined) return refused("Only a person turns this on, never the lead or a remote token.");
        if (flags.as === undefined || flags.token === undefined) return refused("Turning this on needs your password: add --as <you> --token <password>.");
        const proved = authenticateApprover(store, flags.as, flags.token, flags.repo);
        if (!proved.ok || !personProof(proved.method)) return refused("Only an approver of this project, proved as a person, turns this on.");
        actor = flags.as;
      }
      setUnsandboxedCarry(store, flags.repo, target === "on", actor, now);
      const words = target === "on"
        ? "Release approvals approved from now on carry when this project's checks aren't sandboxed: later test-only commits will run outside the sandbox without being shown to you first."
        : "Release approvals carry only when this project's checks are sandboxed.";
      return answer(true, { repo: flags.repo, unsandboxedCarry: target === "on" }, words, 0);
    }
    const id = Number(target);
    if (!Number.isSafeInteger(id) || id < 1) return answer(false, { reason: "usage", message: `${target} isn't a release id.` }, `${target} isn't a release id.`, 2);
    if (command === "revoke") {
      const done = revokeRelease(store, id, "cli", now);
      return done.ok ? answer(true, { release: id }, `Release ${id} no longer carries later commits.`, 0) : answer(false, { reason: "refused", message: done.why }, done.why, 1);
    }
    if (flags.to === undefined || !/^[0-9a-f]{40}$/.test(flags.to)) return answer(false, { reason: "usage", message: "carry takes --to <full commit id>." }, "carry takes --to <full commit id>.", 2);
    const result = await proveCarry(store, { authority: id, to: flags.to, ...(flags.request === undefined ? {} : { requestId: flags.request }), now });
    if (result.ok) return answer(true, { release: id, task: result.taskId, retried: result.retried, carry: { files: result.carry.files, lines: result.carry.changedLines } },
      `Carried release ${id} to ${flags.to.slice(0, 7)}: task ${result.taskId} (${plural(result.carry.files, "file", "files")}, ${plural(result.carry.changedLines, "line", "lines")}).`, 0);
    return answer(false, { reason: result.reason, message: result.message, ...(result.path === undefined ? {} : { path: result.path }) }, carryRefusalWords(result, flags.to), 1);
  } finally { store.close(); }
}

/** `toolroll release nightly`: the nightly full check on main, approved with a person's password (nightly-check.ts). */
async function runNightlyCommand(flags: { repo: string | undefined; as: string | undefined; token: string | undefined; schedule: string | undefined; start: boolean }, write: (line: string) => void, json: boolean, deps: ReleaseCliDeps): Promise<number> {
  const answer = (ok: boolean, fields: Record<string, unknown>, words: string, code: number) => { write(json ? checkedEnvelopeJson({ ok, command: "release nightly", ...fields } as never) : words); return code; };
  if (flags.repo === undefined) return answer(false, { reason: "usage", message: "Name the project with --repo <path>." }, "Name the project with --repo <path>.", 2);
  if (flags.as === undefined || flags.token === undefined) return answer(false, { reason: "usage", message: "The nightly check is approved with your password: add --as <you> --token <password>." }, "The nightly check is approved with your password: add --as <you> --token <password>.", 2);
  if (machineActing() || process.env["TOOLROLL_LEAD_TOKEN"] !== undefined || process.env["TOOLROLL_REMOTE_TOKEN"] !== undefined) return answer(false, { reason: "person-only", message: "Only a person sets up the nightly check." }, "Only a person sets up the nightly check.", 1);
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const schedule = flags.schedule ?? `daily:03:00${zone ? `@${zone}` : ""}`;
  if (parseSchedule(schedule) === null) return answer(false, { reason: "usage", message: `${schedule} isn't a schedule (daily:03:00@Europe/Paris, say).` }, `${schedule} isn't a schedule (daily:03:00@Europe/Paris, say).`, 2);
  const database = deps.database ?? databasePath(process.env, homedir());
  const store = openStore(database);
  try {
    const made = createNightlyCheckFlow(store, { repo: flags.repo, schedule, as: flags.as, token: flags.token, start: flags.start }, (deps.now ?? (() => new Date()))());
    if (!made.ok) return answer(false, { reason: "refused", message: made.message }, made.message, 1);
    return answer(true, { flow: made.flow, trigger: made.trigger, schedule }, `The nightly check of main runs ${schedule}${flags.start ? "" : " once you turn its schedule on"} (flow ${made.flow}).`, 0);
  } finally { store.close(); }
}

/** `toolroll release nightly --github | --lane-alias | --lane-retire`: GitHub's nightly as release debt
 * (nightly-github.ts), each a person's step proved with their password now. */
async function runGithubNightlyCommand(flags: { repo: string | undefined; as: string | undefined; token: string | undefined; alias: [string, string] | undefined; retire: string | undefined },
  write: (line: string) => void, json: boolean, deps: ReleaseCliDeps): Promise<number> {
  const answer = (ok: boolean, fields: Record<string, unknown>, words: string, code: number) => { write(json ? checkedEnvelopeJson({ ok, command: "release nightly", ...fields } as never) : words); return code; };
  if (flags.repo === undefined) return answer(false, { reason: "usage", message: "Name the project with --repo <path>." }, "Name the project with --repo <path>.", 2);
  if (flags.as === undefined || flags.token === undefined) return answer(false, { reason: "usage", message: "This needs your password: add --as <you> --token <password>." }, "This needs your password: add --as <you> --token <password>.", 2);
  if (machineActing() || process.env["TOOLROLL_LEAD_TOKEN"] !== undefined || process.env["TOOLROLL_REMOTE_TOKEN"] !== undefined) return answer(false, { reason: "person-only", message: "Only a person changes how GitHub's nightly holds releases." }, "Only a person changes how GitHub's nightly holds releases.", 1);
  const store = openStore(deps.database ?? databasePath(process.env, homedir()));
  const now = (deps.now ?? (() => new Date()))();
  try {
    if (flags.alias !== undefined) {
      const [laneId, name] = flags.alias;
      const done = aliasNightlyLane(store, { repo: flags.repo, laneId, name, as: flags.as, token: flags.token }, now);
      return done.ok ? answer(true, { lane: laneId, name }, `Jobs named "${name}" now count for lane ${laneId}.`, 0) : answer(false, { reason: "refused", message: done.message }, done.message, 1);
    }
    if (flags.retire !== undefined) {
      const done = retireNightlyLane(store, { repo: flags.repo, laneId: flags.retire, as: flags.as, token: flags.token }, now);
      return done.ok ? answer(true, { lane: flags.retire, closed: done.closed }, `Retired lane ${flags.retire}${done.closed > 0 ? `; ${done.closed} open failure${done.closed === 1 ? "" : "s"} closed` : ""}.`, 0)
        : answer(false, { reason: "refused", message: done.message }, done.message, 1);
    }
    const made = optInGithubNightly(store, { repo: flags.repo, as: flags.as, token: flags.token }, now);
    return made.ok ? answer(true, { github: made.slug, lanes: made.lanes }, `GitHub's nightly for ${made.slug} now holds this project's deploys, release merges and tags while a lane fails (${made.lanes} lanes).`, 0)
      : answer(false, { reason: "refused", message: made.message }, made.message, 1);
  } finally { store.close(); }
}

/** `toolroll release status [<task>]` (read-only): the release's recorded steps (store.ts release_step, v146). */
async function runStatusCommand(task: string | undefined, write: (line: string) => void, json: boolean, deps: ReleaseCliDeps, grokMode = false): Promise<number> {
  const command = "release status";
  const refuse = (reason: string, message: string, code: number) => { write(json ? checkedEnvelopeJson({ ok: false, command, reason, message }) : message); return code; };
  const database = deps.database ?? databasePath(process.env, homedir());
  if (!existsSync(database)) return refuse("no-plane", "This machine has no Toolroll database.", 1);
  let loadedGrokToken: string | null = null;
  if (grokMode) {
    const loaded = readGrokTokenFile(database);
    if (!loaded.ok) return refuse("unauthenticated", loaded.message, 3);
    loadedGrokToken = loaded.token;
  }
  const store = openStore(database);
  try {
    const now = (deps.now ?? (() => new Date()))();
    let grokOwner: string | null = null;
    if (grokMode) {
      const grok = store.grokFor(loadedGrokToken!);
      if (grok === null) return refuse("unauthenticated", "That Grok Bot credential is invalid, revoked, or its owner can no longer act. Run `toolroll grok connect` to reconnect.", 3);
      store.touchGrokCredential(grok.id, now);
      grokOwner = grok.owner;
    }
    const taskId = task ?? latestReleaseStepTask(store);
    if (taskId === null) return refuse("no-release", "No release has recorded its steps yet.", 1);
    if (grokOwner !== null) {
      const repo = store.lookupRef(taskId)?.repo ?? null;
      if (repo !== null && !store.accountCanAccess(grokOwner, repo)) {
        return refuse("no-release", "No release steps are recorded for your projects.", 1);
      }
    }
    const progress = releaseProgressFor(store, taskId);
    if (progress === null) return refuse("no-release", `No release steps are recorded for ${taskId}.`, 1);
    const steps = progress.steps.map(one => ({ ...one, seconds: elapsedSeconds(one.startedAt, one.endedAt, now) }));
    if (json) { write(checkedEnvelopeJson({ ok: true, command, task: taskId, release: { ...progress, steps } })); return 0; }
    const word = { running: "running", waiting: "waiting", done: "done", failed: "failed" } as const;
    write(`Release ${progress.version} (${progress.tag})${progress.pr === null ? "" : ` · pull request #${progress.pr}`} · task ${taskId}`);
    for (const one of steps) {
      // A failure the release has gone on from is history, as on the task page.
      const passed = one.state === "failed" && progress.stopped === null;
      write(`  ${one.step.padEnd(9)} ${(passed ? "went on" : word[one.state]).padEnd(8)} ${one.seconds === null ? "–" : dur(one.seconds)}${one.detail === null ? "" : `  ${one.detail}`}`);
    }
    if (progress.stopped !== null) write(`Stopped at ${progress.stopped.step}: ${progress.stopped.message}`);
    if (progress.building !== null) write(`Build #${progress.building.run} is running the check.`);
    return 0;
  } finally { store.close(); }
}

/**
 * Why this build mustn't coordinate a release against `database`, or null: its schema (read without opening it as a
 * store, so nothing migrates) isn't this build's. The installed build always matches; a newer candidate's own build,
 * run before it is deployed, doesn't — it would migrate the live database under the running services, which then
 * refuse it (release-from-main.md, Bootstrap).
 */
export function liveSchemaProblem(database: string): string | null {
  if (!existsSync(database)) return null;
  let version: number | null = null;
  try {
    const db = new (sqlite().DatabaseSync)(database, { readOnly: true }) as unknown as Database;
    try { const read = readSchemaVersion(db); version = read.ok ? read.version : null; } finally { db.close(); }
  } catch { return "This computer's Toolroll database can't be read, so no release starts. Check it, then run the installed `toolroll release` again."; }
  if (version === null || version === SCHEMA_VERSION) return null;
  return `This Toolroll build (database schema ${SCHEMA_VERSION}) isn't the one this computer's database belongs to (schema ${version}): coordinating a release with it would ${version < SCHEMA_VERSION ? "upgrade the live database under the running services" : "use a database written by a newer build"}. Nothing was changed. Run \`toolroll release\` with the build this database belongs to${version < SCHEMA_VERSION ? " (the installed one)" : " (the one a deploy already put in place)"}.`;
}

/** `toolroll release prepare <version>`: the version pull request (release-adapters.ts prepareRelease). */
async function runPrepareCommand(version: string, flags: { repo: string; notes: string | undefined }, write: (line: string) => void, json: boolean, deps: ReleaseCliDeps): Promise<number> {
  const command = "release prepare";
  const answer = (ok: boolean, fields: Record<string, unknown>, words: string, code: number) => { write(json ? checkedEnvelopeJson({ ok, command, ...fields } as never) : words); return code; };
  let notes: string | null = null;
  if (flags.notes !== undefined) {
    try { notes = readFileSync(flags.notes, "utf8"); } catch { return answer(false, { reason: "usage", message: `${flags.notes} can't be read.` }, `${flags.notes} can't be read.`, 2); }
  }
  const prepare = deps.prepare ?? (async (input: { version: string; notes: string | null }) => {
    const slug = recordedReleaseRepo(databasePath(process.env, homedir()), flags.repo).slug;
    return { ...(await prepareRelease(exec, ownGh(), { repo: slug, version: input.version, notes: input.notes, date: new Date().toISOString().slice(0, 10) })), repo: slug };
  });
  let made: Awaited<ReturnType<typeof prepare>>;
  try { made = await prepare({ version, notes }); }
  catch (error) { return answer(false, { reason: "refused", message: (error as Error).message }, (error as Error).message, 1); }
  if (!made.ok) return answer(false, { reason: "refused", message: `The release pull request for ${version} wasn't opened: ${made.why}.` }, `The release pull request for ${version} wasn't opened: ${made.why}.`, 1);
  return answer(true, { version, pullRequest: made.pr, branch: made.branch, commit: made.commit },
    `Opened pull request #${made.pr} (${made.branch}): the version and changelog for ${version}. Merge it like any pull request once its checks pass, then run \`toolroll release ${version}\`.`, 0);
}

// Last in the file on purpose: the password-freshness pins count this module's functions by position.
/**
 * The deployed build that goes on with a release, or null. A release run by the installed build deploys a newer one,
 * whose first start upgrades the database; after the CLI names move to it, this build can no longer open that
 * database for the steps that follow (merge, tag, publish). The deployed build — its bin.js, where `toolroll` now
 * points — picks the journal up where this one stopped. Only past the link step, only when the database is newer than
 * this build, only when that build is there.
 */
export function deployedBuildToContinue(outcome: ReleaseOutcome, database: string): string | null {
  const runtime = outcome.journal?.deploy?.runtime;
  if (outcome.ok || runtime === undefined || outcome.step === "preflight" || RELEASE_STEPS.indexOf(outcome.step) <= RELEASE_STEPS.indexOf("link")) return null;
  const bin = join(runtime, "bin.js");
  if (!existsSync(bin) || !existsSync(database)) return null;
  try {
    const db = new (sqlite().DatabaseSync)(database, { readOnly: true }) as unknown as Database;
    // Read raw: the store's own reader refuses a newer build's database outright, and "newer" is the answer wanted here.
    try {
      const rows = db.prepare("SELECT typeof(version) AS kind, version FROM schema_version").all() as { kind: unknown; version: unknown }[];
      return rows.length === 1 && rows[0]!.kind === "integer" && Math.abs(Number(rows[0]!.version)) > SCHEMA_VERSION ? bin : null;
    } finally { db.close(); }
  } catch { return null; }
}

/** The deployed build's `toolroll release`, in this terminal: its output is the release's, its exit code this one's. */
const continueWith = (bin: string, args: readonly string[], cwd: string): Promise<number> => new Promise(done => {
  const child = spawn(process.execPath, [bin, "release", ...args], { cwd, stdio: "inherit", env: process.env });
  child.on("error", () => done(3));
  child.on("exit", code => done(code ?? 3));
});
