/**
 * `toolroll release <branch>` (D10): the whole release of Toolroll itself as one resumable command. The owner's
 * approval of the release scope is the only human step; everything else runs headless, each waiting step with a time
 * limit:
 *
 *   gate → approval → check → complete → quiet → deploy → link → ci → merge → tree → tag → publish → homebrew → done
 *
 * gate, before filing a task for that commit, looks at the pull request's required checks on it: one that failed stops
 * the release before anything is filed or sent for approval; it waits, naming them, for checks not started or still
 * running, and stops if they don't finish within its limit (a task already filed is not looked at again; ci checks
 * once more before merging). It then files a prepared-candidate task pinned to the branch's exact commit, with the full
 * release check. approval
 * waits for an active approver's yes to that exact scope (never a mode's, an AI's or the lead's). check requires a Full
 * result of that commit: a failed check stops the release and stays visible, nothing reruns it. complete marks that
 * exact result Complete through the task's own authorization. quiet waits until nothing builds. deploy runs the
 * candidate's own deploy (scripts/deploy-browser.mjs: drain, backup, rehearsal, swap, health) and keeps the runtime its
 * final JSON names; an interrupted one is recovered from its saved stage (--phase recover) before anything else. link
 * points both CLI names at that runtime's bin.js, putting them back if either doesn't answer, and goes on only when
 * the console, worker and both names run the gated commit. ci waits for every
 * reported pull-request check on that same commit to pass or have an allowed skip. Every required check must pass. merge
 * squash-merges with the head pinned to the gated commit, tree proves main's new commit has exactly the gated tree,
 * and only then tag pushes the version tag, whose macOS matrix must pass before npm publication (publish.yml). publish
 * waits for npm, the GitHub release and the macOS checks; homebrew updates the tap's formula and merges it (after its checks, when the tap runs any).
 *
 * A private journal (mode 0600, written whole then renamed) records what each step is about to do before it does
 * anything outside this machine, and what it saw after. A stop — a time limit, a failure, a crash, Ctrl-C — leaves the
 * journal at its step; running the same command again finds what already happened (the task, the completion, the
 * merge, the tag, the package, the tap change) instead of doing it twice, and continues from the first unfinished
 * step. A branch, pull request or tag that no longer matches what was gated stops the release rather than guess.
 *
 * Everything outside this module is an adapter (release-adapters.ts), so the state machine is tested without git,
 * GitHub, npm or a running Toolroll.
 */

import { cleanTerminalLine } from "./terminal-text.js";
import { isNewer } from "./releases.js";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { personProof } from "./person-proof.js";
import { RELEASE_CI_RUNNING_WORDS as CI_RUNNING_WORDS } from "./release-ci-hold.js";
import { transientFailure } from "./release-net.js";
import { CheckoutBusy } from "./git-views.js";
import { NotYetPublished, type HealBudget, type StopReason, type WaitLimit } from "./release-stops.js";
import { changelogHas, harnessChanges, mainJournalFile, mainResumeCommand, releaseBranchFor, sameRelease, usedReleaseBranch, VERSION_PATTERN, type MainProof, type MainPull } from "./release-main.js";

/** The pull-request checks a release waits for, by exact job name (docs/plans/test-matrix.md). Every one must have
 * concluded `success` — executed, never skipped — on the gated commit; src/ci-workflow.test.ts holds the workflows to
 * this list, and publish.yml's release proof to the same list. */
export const REQUIRED_PR_CHECKS = [
  // The unit suite on Node 24 (ci.yml "test-shard" and "test"), on every pull request.
  "node 24 · ubuntu-latest",
  // The area lanes (ci.yml), on every pull request except a documentation-only one (scripts/ci-scope.mjs), where they
  // are skipped; a release's pull request runs them.
  "linux native containment · delegated cgroup v2",
  "linux fence · sandbox-runtime",
  "Windows Job Object containment",
  // The git lanes (ci.yml job "git"): the declared floor (git-floor.ts) and Debian trixie's 2.47.
  "git 2.41 · debian trixie",
  "git 2.47 · debian trixie",
  // The unit suite on macOS (ci.yml jobs "macos-shard" and "macos"; pipeline-speed.md, item 3a), Node 24.
  "node 24 · macos-latest",
  // The core scripted journeys (journeys.yml): a task end to end, the console, onboarding, the easy start and flows,
  // then flows-e2e and roadmap-e2e whole. The other app groups stay advisory (`journeys · app (scripted)`, journeys-app.yml).
  "journeys · core (scripted)",
  "journeys · flows (scripted)",
  "journeys · roadmap (scripted)",
  // Node 22, the engines floor, runs nightly (release-candidate.yml called by nightly.yml), not on pull requests.
] as const;
/** The workflow file each REQUIRED_PR_CHECKS job belongs to: a job of that name from any other workflow (a lookalike
 * added beside it) never stands for it (Codex review round 1, inherited CI limitation). */
export const REQUIRED_PR_CHECKS_WORKFLOW: Readonly<Record<typeof REQUIRED_PR_CHECKS[number], string>> = {
  "node 24 · ubuntu-latest": ".github/workflows/ci.yml",
  "linux native containment · delegated cgroup v2": ".github/workflows/ci.yml",
  "linux fence · sandbox-runtime": ".github/workflows/ci.yml",
  "Windows Job Object containment": ".github/workflows/ci.yml",
  "git 2.41 · debian trixie": ".github/workflows/ci.yml",
  "git 2.47 · debian trixie": ".github/workflows/ci.yml",
  "node 24 · macos-latest": ".github/workflows/ci.yml",
  "journeys · core (scripted)": ".github/workflows/journeys.yml",
  "journeys · flows (scripted)": ".github/workflows/journeys.yml",
  "journeys · roadmap (scripted)": ".github/workflows/journeys.yml",
};
/** GitHub keeps the literal matrix name when the job is skipped before expansion. */
export const RELEASE_FILE_SKIPS: readonly string[] = Object.freeze([
  "engine · darwin-arm64",
  "node ${{ matrix.node }} · macos shard ${{ matrix.shard }}/5",
  "node ${{ matrix.node }} · macos shard ${{ matrix.shard }}/${{ matrix.total }}",
]);
const MAC_JOIN = "node 24 · macos-latest";
const CI_WORKFLOW = ".github/workflows/ci.yml";
const IOS_APP_BUILD = "App build (Simulator, unsigned)";

export type ReleaseFilesProof = { only: true; pr: number; base: string; head: string } | { only: false; why: string };
/** The workflow whose jobs run nightly only and skip on every pull request (Node 22, the engines floor). */
export const NIGHTLY_ONLY_WORKFLOW = ".github/workflows/release-candidate.yml";
/**
 * The nightly tracks required CI checks, Node 22 and the release rehearsal. A nightly-only
 * failure holds releases without adding a required pull-request check.
 */
export const NIGHTLY_LANE_CHECKS: Readonly<Record<string, string>> = {
  // The nightly runs ci.yml whole, not the journeys (the release check runs those on a Mac).
  ...Object.fromEntries(Object.entries(REQUIRED_PR_CHECKS_WORKFLOW).filter(([, file]) => file === ".github/workflows/ci.yml")),
  "node 22 · ubuntu-latest": ".github/workflows/release-candidate.yml",
  "node 22 · macos-latest": ".github/workflows/release-candidate.yml",
  "nightly · release rehearsal": ".github/workflows/nightly.yml",
};
/**
 * The pull-request checks main's GitHub protection is not yet required to name (eval-harness review 2, finding 1).
 * Empty since the test matrix (docs/plans/test-matrix.md): publication's release proof trusts what main's protection
 * required at the merge, so main's protection must name every REQUIRED_PR_CHECKS check, and a release refuses to merge
 * (and so to publish) until it does.
 */
export const PROTECTION_REPORT_ONLY_CHECKS: readonly string[] = [];
/** The checks main's protection must require at minimum: every required check that isn't report-only. */
export const PROTECTION_MINIMUM_CHECKS: readonly string[] = REQUIRED_PR_CHECKS.filter(name => !PROTECTION_REPORT_ONLY_CHECKS.includes(name));
/**
 * Only listed GitHub Actions jobs from their own workflow are advisory. A required check always counts.
 */
export const ADVISORY_PR_CHECKS: Readonly<Record<string, string>> = {
  "journeys · app (scripted)": ".github/workflows/journeys-app.yml",
  "upgrade path · scope": ".github/workflows/upgrade-path.yml",
  "upgrade path": ".github/workflows/upgrade-path.yml",
  // The install smoke (scripts/install-smoke.mjs): advisory until it has a run of green pull requests behind it.
  "install smoke · ubuntu-24.04": ".github/workflows/install-smoke.yml",
  "install smoke · macos-latest": ".github/workflows/install-smoke.yml",
  // Its container lanes: the first terminal start on the Linux machines people have (scripts/container-smoke.sh).
  "install smoke · ubuntu umask 0002": ".github/workflows/install-smoke.yml",
  "install smoke · ubuntu umask 0002 · arm64": ".github/workflows/install-smoke.yml",
  "install smoke · no user namespaces": ".github/workflows/install-smoke.yml",
  "install smoke · alpine": ".github/workflows/install-smoke.yml",
  "install smoke · fedora": ".github/workflows/install-smoke.yml",
  "install smoke · debian 12": ".github/workflows/install-smoke.yml",
  "install smoke · debian 13": ".github/workflows/install-smoke.yml",
  "install smoke · node 26": ".github/workflows/install-smoke.yml",
  // The wire budgets (test/perf/wire.wire.test.ts): bytes and queries per page, measured; never a release's question.
  "wire budgets": ".github/workflows/wire-budgets.yml",
  // The terminal workbench's Rust checks (tui/): advisory until the workbench ships in the package.
  "rust · ubuntu-latest": ".github/workflows/rust.yml",
  "rust · macos-latest": ".github/workflows/rust.yml",
  // A packed install opens the terminal workbench it carries (scripts/tui-bundle-smoke.mjs): advisory, like the install
  // smoke; publish.yml's own check of the bundled binaries is what refuses a release.
  "workbench bundle · scope": ".github/workflows/tui-bundle.yml",
  "workbench bundle · ubuntu-24.04": ".github/workflows/tui-bundle.yml",
  "workbench bundle · macos-latest": ".github/workflows/tui-bundle.yml",
  // The same package build publish.yml runs (package-build.yml: four binaries, then assembled and checked), on the pull
  // request, so a release is never its first run and publish.yml can reuse binaries when a release-* PR touches Rust.
  // A non-Rust release-* pull request skips that build, reporting the skipped call once under the caller's own name.
  "workbench bundle": ".github/workflows/tui-bundle.yml",
  "workbench bundle / binary · darwin-arm64": ".github/workflows/tui-bundle.yml",
  "workbench bundle / binary · darwin-x64": ".github/workflows/tui-bundle.yml",
  "workbench bundle / binary · linux-x64": ".github/workflows/tui-bundle.yml",
  "workbench bundle / binary · linux-arm64": ".github/workflows/tui-bundle.yml",
  "workbench bundle / assemble": ".github/workflows/tui-bundle.yml",
  // Protect the judges (scripts/gate-changes.mjs): a pull request that changes a gate file without disclosing it in a
  // Gate-change trailer fails it; the person deciding the release reads it, the release doesn't wait for it.
  "gate changes": ".github/workflows/gate-changes.yml",
  "guard checks": ".github/workflows/guard-checks.yml",
};

/**
 * Main's protection as the plane's gh reads it (release-adapters.ts readMainProtection): `effective` only when one layer
 * (classic protection or one active ruleset) requires up-to-date branches, binds every PROTECTION_MINIMUM_CHECKS check to GitHub Actions,
 * and nobody merging as this gh can bypass it. `missing` names each absent property; `notYetRequired` the report-only
 * checks the effective layer doesn't name.
 */
export type MainProtection = { effective: boolean; missing: string[]; notYetRequired: string[] };
/** The checks a release's publication waits for on its tag (.github/workflows/publish.yml, docs/plans/test-matrix.md):
 * the release proof (the tagged tree passed every REQUIRED_PR_CHECKS check on its pull request, read from GitHub), the
 * package build with no publishing right (package-build.yml: the terminal workbench's binary built on each platform the
 * package carries, then the package assembled, checked and packed), and the publish job that publishes exactly that
 * tarball. Post-publish CDN readiness and fresh install smoke run in the separate follow-on verify-install.yml workflow
 * triggered on Publish success so CDN wait time does not hold Publish's critical path. The tag runs no tests again. */
export const RELEASE_TAG_CHECKS = ["release proof", "package / binary · darwin-arm64", "package / binary · darwin-x64", "package / binary · linux-x64", "package / binary · linux-arm64", "package / assemble", "publish"] as const;
const RELEASE_TAG_WORKFLOW = ".github/workflows/publish.yml";

export const RELEASE_STEPS = ["gate", "approval", "check", "complete", "quiet", "deploy", "link", "ci", "merge", "tree", "tag", "publish", "homebrew", "done"] as const;
type ReleaseStep = typeof RELEASE_STEPS[number];
type WaitingStep = WaitLimit;
/** How long each waiting step may take, in minutes, before the release stops there (rerunning continues from it). The
 * check's covers the first attempt and the two same-commit reruns the plane may give it, each of which a busy machine
 * may stretch to two hours (check-load.ts). */
export const RELEASE_LIMITS: Readonly<Record<WaitingStep, number>> = { gate: 60, approval: 24 * 60, check: 360, quiet: 60, deploy: 30, ci: 60, publish: 45, homebrew: 45 };
const POLL_MS = 15_000;
/** How often a waiting step prints elapsed progress while still waiting. */
export const PROGRESS_MS = 10 * 60_000;
/** How many times the link step tries to move the CLI names, and the pause before the next try (times the try). */
const RELINK_TRIES = 3;
const RELINK_PAUSE_MS = 15_000;

/** One check attempt; `app` is the GitHub App that made it (github-actions for a workflow), when known; `id` its check
 * run id, `suite` its check suite (one workflow run: its re-runs stay in it) and `head` the commit GitHub filed it
 * under, when known. */
export type CheckRun = { name: string; status: string; conclusion: string | null; app?: string | null; id?: number | null; suite?: number | null; head?: string | null;
  /** The workflow (its id, from GitHub's workflow-run API) that this check's suite is a run of, when known. */
  workflow?: number | null;
  /** That workflow's file in the repository (GitHub's workflow-run `path`), when known. */
  workflowPath?: string | null;
  /** The workflow run (GitHub Actions' run id) this check's suite is, when known: what a whole-workflow rerun names. */
  workflowRun?: number | null;
  /** GitHub's own job record (its steps, read by the plane's gh) shows this unsuccessful attempt ended before any of the
   * workflow's own steps ran: the runner failed, not the tests. Absent or false: nothing shows that. */
  beforeTests?: boolean | null };

/**
 * Failure classes replace a flat flake allowance (docs/plans/eval-harness.md; check-failure.ts says the classes): only a
 * failure the plane itself confirmed as infrastructure is ever run again under the same approval — at most once per
 * incident and twice per candidate — for a release check and for a GitHub CI job alike. A failing test, a typecheck, an
 * attack test, a migration: none tolerated. An unexplained failure blocks, and a person decides.
 */
export const INFRA_RERUNS_PER_INCIDENT = 1;
export const INFRA_RERUNS_PER_CANDIDATE = 2;
/** An earlier failed attempt, even if the latest run dropped that job. */
export type CheckFailure = { id: number; name: string; conclusion: string | null };

export type PullRequest = { number: number; state: "open" | "closed" | "merged"; head: string; base: string; mergeCommit: string | null };
/** The task id was taken between the gate read and task add. This is a refusal, not a lost answer. */
export class GateTaskOccupied extends Error {}

/** The release task as Toolroll records it (`task show --json`). */
export type GateState = {
  exists: boolean;
  candidate: string | null;
  scopeDigest: string | null;
  /** The current approval of the scope: by whom, of which digest, and how (`password` or `chat` is a person's yes). */
  approval: { by: string; at: string; digest: string; basis: string | null; role: string | null; active: boolean;
    /** The plane's own answer to "did a person give this approval, with a person's proof recorded?" (approval policy
     * §1.5). Absent from a plane too old to say, which is no person's approval. */
    person?: { ok: true; method: string } | { ok: false; why: string } } | null;
  /** The newest finished build of the task: its sealed result and check. */
  result: { run: number; head: string | null; check: string; level: string | null; receipt: string; worktree: string | null;
    /** What the check covered, from its sealed receipt (full, composed, deploy…); absent from a plane too old to say. */
    coverage?: string | null } | null;
  /** A finished build that left no result to complete (it failed before the check), in words. */
  failed: string | null;
  /** A newer attempt is queued or running (`task regate` after a failed check): the result shown is the one before it.
   * Absent from a plane too old to say. */
  pending?: boolean;
  /** The plane's dispatch diagnosis (`task show --json` `dispatch`): why the task isn't running yet, or null/absent on older planes. */
  dispatch?: { code: string; summary: string; detail: string; since: string | null; nextAt?: string | null } | null;
  completion: { actor: string; at: string; digest: string } | null;
};
/** `versions`: the Toolroll version each runtime folder holds, where its package.json says (absent from older adapters). */
export type Installed = { services: string[]; clis: { name: string; runtime: string | null }[]; versions?: Record<string, string | null> };

/** A CLI name's link on PATH and where it pointed before the release moved it (release-links.ts). */
type SavedLink = { name: string; path: string; before: string | null; foreign?: true };
/** A deployment that stopped and couldn't recover. `gate`: the update pause it left, when its journal is before the swap. */
export type DeployStop = { ok: false; message: string; gate?: { id: string; phase: string } };
/** The tap's formula for a version: current, a proposal open, missing — or `newer`: the tap's default branch already
 * names a later version, which an older release must never overwrite. */
export type HomebrewState = { kind: "current" } | { kind: "proposed"; pr: number; head: string } | { kind: "missing" } | { kind: "newer"; version: string };
/** Homebrew after publication (pipeline-speed.md, P1): its own durable state, finished by `toolroll release <branch>`.
 * `pending`: a change proposed or its checks still running; `failed`: its checks failed (a later run reads them again);
 * `current`: merged, or already on the tap; `superseded`: the tap already names a newer version, so nothing was changed. */
type HomebrewProgress = "pending" | "failed" | "current" | "superseded";

/** One commit that landed after the approval, with its files and line counts (release_carry). */
type LandedCommit = { sha: string; files: { path: string; added: number; deleted: number }[] };
/** A release's authority record as the coordinator reads it (store.ts release_authority). */
type AuthorityView = { id: number; generation: number; state: string; tipSha: string; tipTask: string; version: string; pr: number; landed: LandedCommit[] };
type ReleaseAction = "dispatch" | "deploy" | "merge" | "complete";
/** The plane's answer after a failed release check: rerun (confirmed infrastructure), already rerunning, or stop. */
export type FailureClassName = "deterministic" | "infrastructure" | "unknown" | "agent-behaviour";
type RecheckView = { action: "rerun"; why: string } | { action: "pending" } | { action: "stop"; class: FailureClassName | null; why: string };

type OperationView = { id: string; kind: "deploy" | "merge"; state: "reserved" | "running" | "succeeded" | "failed" | "unknown"; candidate: string; externalRef: string | null; reservedAt: string;
  /** Reserved by a person's own deploy run (deploy-browser.mjs), not a coordinator. */
  direct: boolean;
  /** Whether the process that issued it is proven gone (store.ts releaseIssuerGone): read when the view is made. */
  issuerGone: boolean;
  /** Issued by this very process (and not proven gone): its call already ended here, so waiting for it would never end. */
  issuedHere?: boolean;
  /** A direct deploy's staging folder. */
  stage: string | null };
/** The release's authority record, through the plane's store (release-once.md). Absent: a plane too old to carry, and
 * every commit asks for a person as before. */
type ReleaseAuthorityAdapter = {
  authority(taskId: string): Promise<AuthorityView | null>;
  live(taskId: string, action: ReleaseAction): Promise<{ applies: boolean; ok: boolean; why: string | null }>;
  lease(authority: number, owner: string): Promise<{ ok: true; epoch: number } | { ok: false; why: string }>;
  renew(authority: number, owner: string, epoch: number): Promise<boolean>;
  carry(authority: number, to: string, requestId: string, epoch: number): Promise<{ ok: true; taskId: string } | { ok: false; message: string }>;
  /** `secret`: proves a deploy run is this reservation's (handed to deploy-browser on stdin). */
  reserve(input: { authority: number; kind: "deploy" | "merge"; taskId: string; candidate: string; epoch: number }): Promise<{ ok: true; operation: string; secret?: string } | { ok: false; why: string }>;
  start(operation: string, epoch: number): Promise<boolean>;
  /** Settle an operation at the epoch this coordinator holds; false: it no longer holds the release. */
  finish(operation: string, outcome: "succeeded" | "failed" | "unknown", facts: { detail?: string | null; externalRef?: string | null }, epoch: number): Promise<boolean>;
  /** A CI failure after the deploy (Alex's decision): the release stops and needs a person's fresh approval. False when
   * the authority could not be stopped (a stale epoch, a merge already reserved): the coordinator fails closed. */
  needsApproval(authority: number, reason: string, epoch: number): Promise<boolean>;
  operations(authority: number): Promise<OperationView[]>;
  /** The latest finished release check still awaits settlement and has no recorded failure. */
  settling?(taskId: string, digest: string, shownRun: number | null): Promise<boolean>;
  /** After a failed release check (check-failure.ts): the plane classifies it from its own records and, only for
   * confirmed infrastructure within its limits, runs the check again on the same candidate under the same approval.
   * Absent on an older plane: a failed check stops as before. */
  recheck?(taskId: string): Promise<RecheckView>;
  /** Whether a passing check stands given every earlier attempt on the same commit (an earlier failure that wasn't
   * confirmed infrastructure isn't erased by a pass), and what passed only on a retry. */
  standing?(taskId: string, run: number): Promise<{ ok: true; retried: string[] | null } | { ok: false; why: string; retried: string[] | null }>;
  /** Releases that approve themselves when green (docs/plans/auto-approve-green.md): the plane's own seals, each proven
   * again inside the plane. Absent: a plane that can't, and every release asks a person as before. */
  auto?: AutoReleaseAdapter;
  /** GitHub's nightly lane debt (nightly-github.ts, docs/plans/evals-nightly.md part A) right before a deploy, the merge
   * and the tag: one bounded read of GitHub (20 s), this candidate's exemptions read again, then the plane's stored
   * debt. A warning never holds; a hold stops the release. Absent: a plane that can't read it. */
  nightly?(input: { taskId: string; candidate: string; pr: number; phase: "deploy" | "merge" | "tag" }): Promise<{ ok: true; warning: string | null } | { ok: false; why: string; warning: string | null }>;
  /** Whether a sandboxed Full check's skipped cases are covered (fenced-check-coverage.ts, H3). Run `run`'s stamped level
   * decides: an unsandboxed check answers at once. Absent: a plane that can't say, as for every older one. */
  fencedCoverage?(taskId: string, run: number, candidate: string): Promise<{ ok: true; covered: number } | { ok: false; why: string }>;
  /** One-tap release approval (docs/plans/trusted-release-reports.md, slice A): what the plane tells a person and
   * keeps for the approval sheet. Best effort: a failure here never changes the release. Absent on an older plane. */
  ready?: ReleaseReadyAdapter;
  /** A release from main (release-from-main.md): the coordinator proved `proof.sha` with publish.yml's own proof just
   * now, for this task. The plane keeps it (its action ledger), and its deploy gates accept a deploy check's coverage
   * only for a main release whose approved commit has such a record. Absent on an older plane: nothing deploys. */
  proved?(input: { taskId: string; version: string; proof: MainProof }): Promise<void>;
  /** A re-proof failed: the plane keeps that, and no earlier proof of the task deploys anything any more. */
  proofFailed?(input: { taskId: string; version: string; why: string }): Promise<void>;
  /** `--new`: the next steps of setting the earlier release task aside (release-supersede.ts), as far as is safe now.
   * Absent on an older plane: the earlier task is left as it is. */
  supersede?(input: { taskId: string; scopeDigest: string | null; authority: { id: number; generation: number } | null; by: string }): Promise<{ state: "done"; steps: string[] } | { state: "stopping"; steps: string[]; why: string } | { state: "refused"; why: string; merging: boolean }>;
};

/** What the coordinator tells the plane for a person's release (release-approval.ts). Ids and its own readings only. */
type ReleaseReadyAdapter = {
  /** The approval step was entered (a fresh filing or a resumed one): one notification per task and scope digest. */
  asked(taskId: string): Promise<void>;
  /** The pull request's required checks on the candidate, as this coordinator just read them. */
  ci(input: { taskId: string; candidate: string; history?: string; state: "passed" | "running" | "failed"; failed: readonly string[]; runs: readonly CheckRun[] }): Promise<void>;
  /** A person's release stopped: one attention notification per task, step and reason. */
  stopped(input: { taskId: string; step: string; reason: string; message: string }): Promise<void>;
  /** Main's merge commit was proved to hold the approved tree: the plane checks it again and keeps the release's record. */
  verified(input: { taskId: string; merge: string }): Promise<void>;
};

/** The plane's automatic release approval, as the coordinator asks it. Every answer is the plane's own: the coordinator
 * hands it ids, never evidence (the plane reads GitHub CI itself for `approve`). */
type AutoReleaseAdapter = {
  /** The project's "Approve automatically when checks pass", read now (off when unreadable). */
  setting(taskId: string): Promise<boolean>;
  /** Seal `auto-check` so the release check runs before anyone approves. */
  authorizeCheck(input: { taskId: string; digest: string; candidate: string }): Promise<{ ok: true } | { ok: false; why: string }>;
  /** Whether the `auto-check` seal still stands (the setting on, its evidence, the digest). */
  checking(taskId: string): Promise<{ ok: true } | { ok: false; why: string }>;
  /** Observe CI on the candidate and, when everything passed, seal `auto-green` (opening the release's authority). */
  approve(input: { taskId: string; digest: string; candidate: string; run: number; receipt: string }): Promise<{ ok: true; by: string; at: string; ci: { id: number; name: string }[] } | { ok: false; why: string }>;
  /** The automatic road ended without a release: the task asks a person, and the owner is told why. */
  giveUp(taskId: string, why: string): Promise<void>;
  /** The task is filed while CI still runs on `candidate` (recorded in the plane before the task is filed): its approval
   * card says so until the plane reads CI passing. It holds nothing (Alex, 2026-10-29: a person may approve during CI). */
  ciRunning?(taskId: string, candidate: string): Promise<void>;
  /** The plane reads CI on `candidate` itself and, when every required check passed, ends the "CI still running" note
   * (and lifts a hold an older coordinator placed); `ask` tells the owner of a held release it needs them now. */
  ciPassed?(taskId: string, candidate: string, ask: boolean): Promise<{ ok: true } | { ok: false; why: string }>;
  /** The release check failed while checking automatically: the owner is told; the commit may be checked again (a
   * regate of the same commit and digest, within the plane's cap on failed runs). */
  checkFailed(taskId: string, why: string): Promise<void>;
  /** "Released 0.9.x automatically". */
  released(taskId: string, tag: string): Promise<void>;
  /** CI stopped passing after the merge of an automatic release: hold its tag, publication and Homebrew until a person
   * lets it go on (`toolroll release publish-ok`). Durable, in the plane. */
  holdPublish(taskId: string, why: string): Promise<void>;
  /** Why the release's publication waits for a person, or null. Read from the plane, whatever the journal says. */
  publishHeld(taskId: string): Promise<string | null>;
};

export type ReleaseAdapters = {
  /** One approval per release (release-once.md); absent on a plane that can't carry. */
  release?: ReleaseAuthorityAdapter;
  /** Where each step's start, end and outcome are recorded (store.ts release_step, v146) for the Release view and
   * `toolroll release status`. Best effort: a failure here never stops or changes the release. */
  progress?: (entry: { taskId: string; tag: string; version: string; pr: number | null; step: ReleaseStep; state: "running" | "done" | "failed" | "waiting"; at: Date; detail?: string | null }) => void;
  now(): Date;
  sleep(ms: number): Promise<void>;
  say(line: string): void;
  repo: {
    /** owner/name of the gate checkout's origin. */
    github(): Promise<string>;
    /** Fetch the branch and main into the gate checkout (main fast-forwarded), so the gate diffs from today's main. */
    sync(branch: string): Promise<void>;
    remoteHead(branch: string): Promise<string | null>;
    /** Delete only this exact branch head, with a lease; an already absent branch is finished. */
    deleteBranch(branch: string, head: string): Promise<void>;
    tree(sha: string): Promise<string>;
    fileAt(sha: string, path: string): Promise<string | null>;
  };
  toolroll: {
    /** Which runtime each launchd service and each CLI name (`toolroll`, `standing-orders`) runs from. */
    installed(): Promise<Installed>;
    /** The exact commit recorded in the deployment's runtime/package.json. */
    runtimeCommit(runtime: string): Promise<string | null>;
    /** `bin`: the build that reads it. After the deploy that is the deployed one: this build may no longer open the
     * database its first start upgraded. */
    gate(taskId: string, bin?: string): Promise<GateState>;
    fileGate(input: { taskId: string; title: string; checkout: string; candidate: string; goal: string; acceptance: string;
      /** Release terms to file with the scope (task scope --release): the version, pull request and branch. */
      release?: { version: string; pr: number; branch: string; noCarry: boolean;
        /** A release from main (release-from-main.md): its scope is sealed as one, with the check it runs. */
        main?: { full: boolean } } }): Promise<{ scopeDigest: string }>;
    /** `reason` "stopping": Toolroll is still proving the check's build stopped (stop-proof.ts); it clears on its own. */
    complete(taskId: string, receipt: string): Promise<{ ok: true } | { ok: false; message: string; reason?: string }>;
    busy(): Promise<{ running: number; tasks: string[] }>;
    /** scripts/deploy-browser.mjs --run --stage --yes from the builder's checkout; runtime is its final JSON's `runtime`. */
    deploy(input: { run: number; worktree: string; stage: string; operation?: { id: string; secret: string } }): Promise<{ ok: true; runtime: string } | DeployStop>;
    /** scripts/deploy-browser.mjs --stage --phase recover for a stage that was launched; a stage never prepared is ok. */
    recoverDeploy(input: { run: number; worktree: string; stage: string }): Promise<{ ok: true } | DeployStop>;
    /** Whether no deployment is at work or half done: no deploy-browser process, no update pause held, and `stage`'s
     * journal (when given) unlocked and at a phase that changed nothing or finished. Null stage: unknown, so false. */
    deploymentIdle(stage: string | null): Promise<boolean>;
    /** Where both CLI names are on PATH now. */
    cliLinks(): Promise<SavedLink[]>;
    /** Point every saved link at `bin` and check each answers `version`; on any failure every link goes back to its
     * saved `before` and this throws. */
    switchLinks(links: readonly SavedLink[], bin: string, version: string): Promise<void>;
  };
  github: {
    authenticated(): Promise<boolean>;
    pullRequest(repo: string, branch: string): Promise<PullRequest | null>;
    /** `tag`: a release tag's push binds its workflow file too (only that exact tag's push). */
    checks(repo: string, sha: string, options?: { tag?: string }): Promise<CheckRun[]>;
    /** Prove the version change and the Mac check on the merge base. After a squash, use its parent. */
    releaseFiles?(repo: string, pr: number, head: string, merge: string | null): Promise<ReleaseFilesProof>;
    /** Whether GitHub's check history of this commit can be read whole (fewer check suites than the check-runs
     * endpoint's ceiling). Absent or false: an automatic release fails closed; a person's is unaffected. */
    complete?(repo: string, sha: string): Promise<boolean>;
    merge(repo: string, pr: number, head: string, message?: string): Promise<string>;
    /** main's head as GitHub's API answers now (never a local ref a build could move). */
    mainHead(repo: string): Promise<string>;
    /** Whether `sha` already holds `ancestor`, by GitHub's own comparison. */
    contains(repo: string, sha: string, ancestor: string): Promise<boolean>;
    /** Run a whole workflow run again (GitHub's `rerun`, never `rerun-failed-jobs`: that drops the passing required
     * jobs from the new attempt). A write, never asked again by itself. Absent: nothing is rerun automatically. */
    rerun?(repo: string, run: number): Promise<{ ok: true } | { ok: false; why: string }>;
    /** Bring a pull request's branch up to main, only while its head is `expectedHead` (GitHub's own compare-and-swap: a
     * push that got there first refuses). Absent: a behind branch stops, for a person to update. */
    updateBranch?(repo: string, pr: number, expectedHead: string): Promise<{ ok: true } | { ok: false; why: string }>;
    /** Whether GitHub refuses to merge a branch that is behind main ("Require branches to be up to date before
     * merging"); null when it can't be read. Read only. */
    upToDateRequired(repo: string): Promise<MainProtection | null>;
    tag(repo: string, tag: string): Promise<string | null>;
    createTag(repo: string, tag: string, sha: string): Promise<void>;
    release(repo: string, tag: string): Promise<boolean>;
    /** Releases from main (release-from-main.md). Absent: this coordinator can't release from main. */
    main?: MainAdapter;
  };
  registry: { published(name: string, version: string): Promise<boolean> };
  homebrew: {
    repo: string;
    /** Whether any of the tap's workflows, at the change or its base, runs on a change; if none does, no checks are owed. */
    checked(head: string): Promise<boolean>;
    /** The change's commit statuses, as check runs oldest first. */
    statuses(head: string): Promise<CheckRun[]>;
    state(version: string): Promise<HomebrewState>;
    propose(version: string): Promise<{ pr: number; head: string }>;
    /** Right before the merge: the change is the tap's own open pull request at exactly `head`, and its formula is
     * exactly the tap's formula with npm's published tarball for `version` and that tarball's own sha256. */
    verified(pr: number, head: string, version: string): Promise<{ ok: true } | { ok: false; why: string }>;
    merge(pr: number, head: string): Promise<void>;
  };
};

/** GitHub, as a release from main reads it: every answer is GitHub's own, never a checkout's refs. */
export type MainAdapter = {
  /** The sole pull request into main, or whether this version's branch is unused or already taken. */
  pull(repo: string, version: string): Promise<MainPull>;
  /** publish.yml's proof (scripts/release-proof.mjs proveRelease), read through the plane's own gh. */
  prove(repo: string, sha: string): Promise<({ ok: true } & MainProof) | { ok: false; why: string }>;
  /** Whether `sha` is on main's first-parent history now (from main's head as GitHub's API answers), and what came after
   * it, newest first. */
  firstParent(repo: string, sha: string): Promise<{ ok: true; after: string[] } | { ok: false; why: string }>;
  /** The files that changed from `tag` to `sha`, by GitHub's comparison; null when it can't say. */
  changedSince?(repo: string, tag: string, sha: string): Promise<string[] | null>;
};

export type ReleaseJournal = {
  version: 1;
  id: string;
  github: string;
  checkout: string;
  branch: string;
  candidate: { sha: string; tree: string };
  packageName: string;
  packageVersion: string;
  tag: string;
  pr: number;
  step: ReleaseStep;
  task: { id: string; scopeDigest: string | null };
  approval: { by: string; at: string } | null;
  /** The passing result: its run, receipt and checkout, and the commit it built (`head`), which a prepared candidate
   * records as a commit of its own with exactly the candidate's tree (absent in a journal from before that was known). */
  check: { run: number; receipt: string; worktree: string; head?: string } | null;
  completion: { actor: string; at: string } | null;
  deploy: { runtime: string; at: string } | null;
  /** Saved before launching deploy, so a killed coordinator can recover that exact attempt first. */
  deployAttempt?: { stage: string } | null;
  /** Where both CLI names pointed before link moved them: saved first, so a resumed or failed relink can put them back. */
  links?: SavedLink[] | null;
  ci: { checks: string[]; at: string } | null;
  merge: { sha: string; tree: string | null } | null;
  tagged: { sha: string } | null;
  published: { at: string } | null;
  homebrew: { pr: number | null; head: string | null; merged: boolean;
    /** Absent in a journal from before Homebrew was finished apart: read from `merged`. */
    state?: HomebrewProgress; why?: string | null } | null;
  /** The release's authority record (release-once.md), once a person approved terms: the id and generation. */
  authority?: { id: number; generation: number } | null;
  /** Commits that landed after the approval, carried under it: each with its files and line counts. */
  landed?: LandedCommit[];
  /** The deploy and merge operations this coordinator reserved (store.ts release_operation). */
  operations?: { deploy?: string; merge?: string };
  /** A pull request check failed after the deploy: nothing continues until a person approves again (--new). */
  needsApproval?: boolean;
  /** This journal picked an unused task id for a fresh approval. */
  freshTask?: boolean;
  /** The automatic road (auto-approve-green.md): `checking` once the plane sealed `auto-check`, `approved` once it sealed
   * `auto-green`, `refused` (and why) when it wouldn't — then a person approves, as before. */
  auto?: { state: "checking" | "approved" | "refused"; why?: string; ci?: number[] } | null;
  /** The gate filed the task while the pull request's checks still ran (pipeline-speed.md, D2 and "Decision: a person's
   * release asks during CI"): the release check runs beside CI. A person may approve meanwhile; the plane's automatic
   * approval waits for every check to pass, and nothing deploys, merges, tags or publishes before they do. */
  ciAhead?: boolean;
  /** Set with ciAhead and never cleared for this commit: a person's release reads CI again, fresh, right before the
   * deploy, whatever was seen while asking (a green CI may have a newer attempt failing since). */
  ciBeforeDeploy?: boolean;
  /** A release from main (release-from-main.md): the release commit is `candidate` (also `merge`: it is main's own
   * squash commit), proven before filing, before the deploy and before the tag. Absent: a branch release, read exactly
   * as before. */
  mode?: "main";
  /** `--full`: the full release check on this Mac instead of the deploy check. */
  full?: boolean;
  /** GitHub's record of the release commit this journal is bound to: every proof must name the same. */
  main?: { head: string; branch: string; previousTag: string | null; harness: string[] | null; after: string[];
    /** Earlier failures on the tested PR head, separate from a branch release's post-deploy CI. */
    failures?: CheckFailure[]; complete?: boolean; history?: string };
  /** When each step was about to change something outside this machine: what a resume must look for before acting. */
  intents: Partial<Record<ReleaseStep, string>>;
  stopped: { step: ReleaseStep; reason: string; message: string; at: string;
    /** For a timeout: the waiting limit that ran out (release-stops.ts TIMEOUT_POLICY). */
    waited?: WaitLimit | null } | null;
  /** The supervisor's budget for running this journal again by itself (release-supervise.ts): bound to this journal and
   * candidate, kept across runs and restarts. */
  heal?: HealBudget | null;
  /** The one automatic rerun of a workflow whose required job GitHub showed failing before its steps ran (self-healing
   * item 14): which commit, which workflow runs, when. Never a second for the same commit. */
  ciRerun?: { sha: string; runs: number[]; at: string } | null;
  /** `--new` is setting this release aside (release-supersede.ts): recorded before its first step, so a crash between
   * steps finishes it on the next run. Kept in the set-aside journal as the record of what was done. */
  superseding?: { at: string; task: string;
    /** The task as this journal bound it: every step proves it unchanged before it writes. */
    scopeDigest: string | null; authority: { id: number; generation: number } | null;
    /** Whether its task is set aside (the new release won't use it again); null until its branch's head was read. */
    apart: boolean | null; steps: string[]; done: string | null } | null;
  createdAt: string;
  updatedAt: string;
};

export type ReleaseOutcome =
  | { ok: true; journal: ReleaseJournal; file: string }
  | { ok: false; reason: string; message: string; step: ReleaseStep | "preflight"; journal: ReleaseJournal | null; file: string; resume: string;
    /** For a timeout: the waiting limit that ran out. */
    waited?: WaitLimit | null };

export type ReleaseOptions = {
  branch: string;
  /** Release this version from main (release-from-main.md) instead of a branch: `branch` is then ignored. */
  version?: string;
  /** With `version`: the full release check on this Mac before the deploy, instead of the deploy check. */
  full?: boolean;
  /** The gate checkout: a clone of the repository the release check runs in. */
  checkout: string;
  /** Where journals live (the installation's state folder). */
  stateDir: string;
  limits?: Partial<Record<WaitingStep, number>>;
  /** Start over for a new commit on the branch, keeping the old journal aside. Refused once merging began. */
  fresh?: boolean;
  pollMs?: number;
  /** File the release without carrying later commits: each one asks again. */
  noCarry?: boolean;
  /** The release lease's owner token for this coordinator (release-supervise.ts): one per command, kept across the runs
   * it makes in a row under its run lock, so its own earlier run never reads as another coordinator. Default: a new one
   * for each run. */
  leaseOwner?: string;
};

/** A stop the release reports: the step it stopped at and why, in words. */
class Stop extends Error {
  /** `build`: the release build itself failed before its check (not a failed check). `waited`: for a timeout, the limit
   * that ran out. `reason` is one release-stops.ts gives a policy. */
  constructor(readonly reason: StopReason, message: string, readonly build = false, readonly waited: WaitingStep | null = null) { super(message); }
}
/** The tap change's checks failed: Homebrew's own state, never a stop of a published release. */
class HomebrewFailed extends Error {}
/** The branch moved before the deploy reservation: carry the approval to the new head, or file it for a person. */
class Restart extends Error {
  /** `updated`: Toolroll itself brought the branch up to main; the new commit is a new candidate and nothing carries. */
  constructor(readonly head: string, readonly updated = false) { super(`restart at ${head}`); }
}

/** Every commit that landed after the approval, in words: the summary and the merge message list them all. */
function landedWords(landed: readonly LandedCommit[]): string[] {
  if (landed.length === 0) return [];
  return [`Landed after the approval (${landed.length} commit${landed.length === 1 ? "" : "s"}):`,
    ...landed.map(one => `- ${one.sha.slice(0, 7)}: ${one.files.map(file => `${file.path} (+${file.added} −${file.deleted})`).join(", ")}`)];
}

const branchFile = (branch: string) => branch.replace(/[^A-Za-z0-9._-]+/g, "_");
export const journalFile = (stateDir: string, branch: string) => join(stateDir, "releases", `${branchFile(branch)}.json`);
export const resumeCommand = (branch: string, checkout: string) => `toolroll release ${releaseBranchArg(branch)} --repo ${checkout}`;

/** Whole or not at all: a private temp file, synced, renamed into place, its folder synced. */
export function writeJournal(file: string, journal: ReleaseJournal): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  const fd = openSync(temp, "wx", 0o600);
  try { writeFileSync(fd, `${JSON.stringify(journal, null, 2)}\n`); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temp, file);
  if (process.platform !== "win32") {
    const folder = openSync(dirname(file), "r");
    try { fsyncSync(folder); } finally { closeSync(folder); }
  }
}

export function readJournal(file: string): ReleaseJournal | null {
  if (!existsSync(file)) return null;
  const parsed = JSON.parse(readFileSync(file, "utf8")) as ReleaseJournal;
  if (parsed.version !== 1 || !RELEASE_STEPS.includes(parsed.step)) throw new Error(`${file} is not a release journal this version reads`);
  return parsed;
}

/** The release task's id: one per exact commit, so a rerun finds the task it filed instead of filing another. */
export const gateTaskId = (version: string, sha: string) => `release-${version.replace(/[^0-9A-Za-z.-]/g, "-")}-${sha.slice(0, 7)}`;

/** Whether the scope's approval is the owner's own yes to these exact bytes: a person through the password (or
 * identity) ceremony or a chat confirmation — never a mode's coverage, an AI teammate, a routine or the lead. */
export function ownerApproval(gate: GateState, digest: string | null): { ok: true; by: string; at: string } | { ok: false; why: string } {
  const approval = gate.approval;
  if (approval === null) return { ok: false, why: "not approved yet" };
  if (digest === null || approval.digest !== digest) return { ok: false, why: "the approval is for different scope text" };
  if (approval.basis === "lead") return { ok: false, why: "approved by the lead, not by a person" };
  if (approval.basis !== "password" && approval.basis !== "chat") return { ok: false, why: `approved by ${approval.basis ?? "an unknown road"}, not by a person` };
  if (approval.by.endsWith(" (AI)") || approval.by.startsWith("mode ") || /^lead\b/.test(approval.by) || approval.by === "routine") return { ok: false, why: `approved as ${approval.by}, not by a person` };
  if (approval.role !== "approver" || !approval.active) return { ok: false, why: `approved by ${approval.by}, who is not an active approver` };
  // A person's proof, recorded for these exact bytes (approval policy §1.5): a lead token or a remote API token sealed
  // through the person's road before the fix said `password` too. A plane that can't say is not a yes.
  if (approval.person === undefined) return { ok: false, why: "the plane can't show a person gave this approval; update it first" };
  if (!approval.person.ok) return { ok: false, why: approval.person.why };
  if (!personProof(approval.person.method)) return { ok: false, why: "approved with a machine credential, not by a person" };
  return { ok: true, by: approval.by, at: approval.at };
}

/** Every required check present, and every reported check's newest attempt completed successfully. */
export function checksVerdict(runs: readonly CheckRun[], required: readonly string[]): { state: "passed" } | { state: "pending"; waiting: string[] } | { state: "failed"; failed: string[] } {
  const failed: string[] = [], waiting: string[] = [];
  // The adapter orders attempts oldest first, so the last attempt for each name is authoritative.
  const latest = new Map(runs.map(run => [run.name, run]));
  for (const name of new Set([...required, ...latest.keys()])) {
    const run = latest.get(name);
    if (run === undefined || run.status !== "completed") { waiting.push(run === undefined ? `${name} (not started)` : `${name} (${run.status})`); continue; }
    if (run.conclusion !== "success") failed.push(`${name} (${run.conclusion ?? "no conclusion"})`);
  }
  if (failed.length > 0) return { state: "failed", failed };
  return waiting.length > 0 ? { state: "pending", waiting } : { state: "passed" };
}

/**
 * Publication's verdict on the tag commit (test-matrix.md): only RELEASE_TAG_CHECKS, from GitHub Actions runs of
 * publish.yml bound to the tag's push, each by its newest attempt. Every other check on the merge commit — main's own
 * push run — is not waited for: the candidate's checks already passed on its exact head before the merge, the merged
 * tree was proved equal to it, and publish.yml's release proof checks both again from GitHub's record.
 */
export function tagChecksVerdict(runs: readonly CheckRun[]): ReturnType<typeof checksVerdict> {
  const names: readonly string[] = RELEASE_TAG_CHECKS;
  // Only GitHub Actions runs of publish.yml bound to the tag's own push (release-adapters.ts readCheckRuns): a check of
  // the same name from another workflow, an unbound run or another app is never counted (security scan).
  return checksVerdict(runs.filter(run => names.includes(run.name) && run.app === "github-actions" && workflowIs(run.workflowPath, RELEASE_TAG_WORKFLOW)), RELEASE_TAG_CHECKS);
}

/** Run the release from wherever its journal stopped. */
export async function runRelease(options: ReleaseOptions, adapters: ReleaseAdapters): Promise<ReleaseOutcome> {
  const fromMain = options.version !== undefined;
  const file = fromMain ? mainJournalFile(options.stateDir, options.version!) : journalFile(options.stateDir, options.branch);
  let resume = fromMain ? mainResumeCommand(options.version!, options.checkout) : resumeCommand(options.branch, options.checkout);
  const limits = { ...RELEASE_LIMITS, ...options.limits };
  const pollMs = options.pollMs ?? POLL_MS;
  const say = adapters.say;
  let reportedIosHead: string | undefined;
  const noteIosBuild = (head: string) => {
    if (reportedIosHead === head) return;
    say("  GitHub skipped the iPhone build. npm run check:push was meant to build it on this Mac before the push.");
    reportedIosHead = head;
  };
  let journal: ReleaseJournal | null = null;
  let step: ReleaseStep | "preflight" = "preflight";
  let freshApproval = false;
  let supersededTask: string | null = null;
  /** A new journal for this same commit needs an unused id. The earlier filing intent belongs to its own journal. */
  let freshTaskFor: string | null = null;

  const save = () => { journal!.updatedAt = adapters.now().toISOString(); writeJournal(file, journal!); };
  let markSeq = 0;
  /** Tell the progress record about a step (v146). Never throws and never waits: the release goes on whatever it says. */
  const mark = (at: ReleaseStep, state: "running" | "done" | "failed" | "waiting", detail: string | null = null) => {
    markSeq++;
    const j = journal;
    if (j === null || adapters.progress === undefined || at === "done") return;
    try { adapters.progress({ taskId: j.task.id, tag: j.tag, version: j.packageVersion, pr: j.pr, step: at, state, at: adapters.now(), detail }); } catch { /* best effort */ }
  };
  const advance = (next: ReleaseStep) => { const was = journal!.step; journal!.step = next; journal!.stopped = null; save(); if (was !== next) mark(was, "done"); };
  const intend = (at: ReleaseStep) => { journal!.intents[at] = adapters.now().toISOString(); save(); };
  const recoverDeploy = async () => {
    const j = journal!;
    if (j.step !== "deploy" || j.intents.deploy === undefined) return;
    if (!j.deployAttempt) throw new Stop("deploy-recovery", "The interrupted deployment has no saved staging path. Recover it with the deployment journal before starting another release.");
    const recovered = await adapters.toolroll.recoverDeploy({ ...j.check!, stage: j.deployAttempt.stage });
    if (!recovered.ok) throw deployStop("deploy-recovery", `Deployment recovery stopped: ${recovered.message}`, recovered);
    j.deployAttempt = null;
    delete j.intents.deploy;
    save();
  };
  /** Ask `probe` until it answers, within this step's limit. A short network failure on the way to GitHub (git or gh
   * timing out) is no answer yet, never the release's end: the next poll asks again, until the step's own limit. So is
   * Toolroll's own git still holding the checkout (git-views.ts CheckoutBusy: a check's build, say): the release waits
   * for it, it is never told to anyone as a config problem. `atLimit`: what to stop with instead of a plain timeout when
   * the limit runs out (a check that failed and nobody fixed, say). */
  const waitFor = async <T>(at: WaitingStep, what: string, probe: (wakeBy: (time: number) => void) => Promise<T | null>, atLimit?: () => Stop | null): Promise<T> => {
    const started = adapters.now().getTime();
    const deadline = started + limits[at] * 60_000;
    let said = false, nextProgress = started + PROGRESS_MS, unreachable: string | null = null, busy = false;
    for (;;) {
      const markedBefore = markSeq;
      let wakeAt = Infinity;
      let answer: T | null;
      try {
        answer = await probe(time => { wakeAt = time; });
        unreachable = null;
        busy = false;
      } catch (error) {
        if (error instanceof CheckoutBusy) {
          if (!busy) say("  waiting for Toolroll's own git on this checkout (another of its git commands is still running)");
          busy = true;
          answer = null;
        } else {
          if (!transientNetworkError(error)) throw error;
          if (unreachable === null) say(`  GitHub didn't answer in time (${networkWords(error)}); asking again`);
          unreachable = networkWords(error);
          answer = null;
        }
      }
      if (answer !== null) { if (said && journal !== null) mark(journal.step, "running"); return answer; }
      const now = adapters.now().getTime();
      if (now >= deadline) {
        const instead = atLimit?.() ?? null;
        if (instead !== null) throw instead;
        throw new Stop("timeout", `Still waiting for ${what} after ${limits[at]} minutes${unreachable === null ? busy ? " (Toolroll's own git on this checkout was still busy)" : "" : ` (GitHub last didn't answer: ${unreachable})`}.`, false, at);
      }
      if (!said) {
        if (wakeAt === Infinity) say(`  waiting for ${what} (up to ${limits[at]} min)`);
        said = true;
        if (journal !== null && markSeq === markedBefore) mark(journal.step, "waiting", `waiting for ${what}`);
      } else if (now >= nextProgress) {
        const elapsed = Math.floor((now - started) / 60_000);
        say(`  still waiting for ${what} (${elapsed} of ${limits[at]} min)`);
        while (nextProgress <= now) nextProgress += PROGRESS_MS;
      }
      await adapters.sleep(Math.min(pollMs, Math.max(0, wakeAt - now)));
    }
  };

  /**
   * A GitHub write whose answer was lost (self-healing item 10): GitHub's record is read, within the ci limit (a read
   * that GitHub doesn't answer is asked again), and only what it proves counts. Null: it doesn't prove the write landed.
   */
  const writeTruth = async <T>(what: string, read: () => Promise<T | null>): Promise<T | null> => {
    say(`  GitHub's answer to ${what} was lost: reading GitHub's record of it`);
    let looks = 0;
    try { return await waitFor("ci", `GitHub's record of ${what}`, async () => { const seen = await read(); return seen !== null ? { seen } : ++looks >= 2 ? { seen: null } : null; }).then(found => found.seen); }
    catch (error) { if (error instanceof Stop && error.reason === "timeout") return null; throw error; }
  };
  /**
   * `--new` sets the earlier release aside (release-supersede.ts) before starting over: the new release never uses the
   * task this journal filed. A task it didn't file is someone else's, and is left alone. The intent is written to the
   * earlier journal first; each step is then the plane's, re-read and safe to repeat, until the task is stopped,
   * cancelled, put away and holds no approval or release.
   */
  const filedByUs = (old: ReleaseJournal) => old.needsApproval === true || old.intents.gate !== undefined || old.stopped?.reason === "check-failed";
  const supersede = async (old: ReleaseJournal): Promise<void> => {
    const plane = adapters.release;
    if (plane?.supersede === undefined || !filedByUs(old)) return;
    const keep = () => { old.updatedAt = adapters.now().toISOString(); writeJournal(file, old); };
    // The intent first, with what is already known (a failed check, a CI failure after the deploy): a stop or crash from
    // here on finishes it on the next run, --new or not.
    if (old.superseding == null) {
      old.superseding = { at: adapters.now().toISOString(), task: old.task.id, scopeDigest: old.task.scopeDigest, authority: old.authority ?? null,
        apart: true, steps: [], done: null };
      keep();
    }
    const record = old.superseding;
    // Recorded by an older coordinator, which kept the task for the same commit: this one won't, so it is put away.
    if (record.apart !== true) { record.apart = true; record.done = null; keep(); }
    if (record.done !== null) return;
    let why = "";
    const answer = await waitFor("quiet", `the earlier release task ${record.task} to stop`, async () => {
      const step = await plane.supersede!({ taskId: record.task, scopeDigest: record.scopeDigest, authority: record.authority, by: "toolroll release --new" });
      if (step.state !== "refused" && step.steps.length > 0) { record.steps = [...new Set([...record.steps, ...step.steps])]; keep(); }
      if (step.state === "stopping") { why = step.why; return null; }
      return step;
    }, () => new Stop("superseding", `The earlier release task ${record.task} hasn't stopped after ${limits.quiet} minutes (${why}). Nothing new was started.`));
    if (answer.state === "refused") {
      // Refused (it began merging, say): the intent is dropped, so the earlier release can be finished as it is.
      old.superseding = null;
      keep();
      const words = `The earlier release (task ${record.task}) can't be set aside: ${answer.why}. Nothing new was started; finish it with \`${resume}\`.`;
      throw answer.merging ? new Stop("merging", words) : new Stop("release", words);
    }
    record.done = adapters.now().toISOString();
    keep();
    say(`Set aside the earlier release task ${record.task}${record.steps.length === 0 ? "" : ` (${record.steps.join(", ")})`}.`);
  };
  /** A write GitHub's record didn't prove: never asked again by itself (release-stops.ts `write-unknown`). */
  const writeUnknown = (what: string, error: unknown) => new Stop("write-unknown", `GitHub didn't answer ${what} (${networkWords(error)}), and GitHub's record doesn't show it happened. It wasn't asked again: check it on GitHub, then run \`${resume}\`.`);

  try {
    journal = readJournal(file);
    // A start over the journal recorded but didn't finish (a crash between its steps) is finished first, whatever this
    // command asked: the person asked for it when it was recorded.
    const startOver = options.fresh === true;
    if (journal !== null && (startOver || journal.superseding != null) && journal.step !== "done") {
      // This journal must be this command's own release before anything is recovered or set aside (Codex final review,
      // finding 2): journals are named by branch or version alone, so another checkout's release of the same name is
      // never touched. The checkout, the mode, the release's own name and the recorded repository, read first.
      // Another release's journal is left exactly as it is: not even this stop is written into it.
      const theirs = journal;
      const foreign = (stop: Stop): Stop => { journal = null; return stop; };
      if (theirs.checkout !== options.checkout) throw foreign(new Stop("checkout", `This release runs in ${theirs.checkout}; nothing was set aside. Rerun with --repo ${theirs.checkout}.`));
      if ((theirs.mode === "main") !== fromMain) throw foreign(new Stop("usage", `This journal is ${theirs.mode === "main" ? `the release of ${theirs.packageVersion} from main` : "a branch release"}; nothing was set aside.`));
      if (fromMain ? theirs.packageVersion !== options.version : theirs.branch !== options.branch) throw foreign(new Stop("drift", `This journal is the release of ${fromMain ? theirs.packageVersion : theirs.branch}, not ${fromMain ? options.version : options.branch}; nothing was set aside.`));
      if (await adapters.repo.github() !== theirs.github) throw foreign(new Stop("drift", `This journal's release is in ${theirs.github}, not this checkout's repository; nothing was set aside.`));
      // A release from main is past its point of no return once it began tagging: it finishes, never starts over.
      if (journal.mode === "main" && (journal.intents.tag !== undefined || journal.tagged !== null)) throw new Stop("tagging", `The release of ${journal.candidate.sha.slice(0, 7)} already began tagging ${journal.tag}; finish it with \`${resume}\` instead of starting over.`);
      if (journal.intents.merge !== undefined) throw new Stop("merging", `The release of ${journal.candidate.sha.slice(0, 7)} already began merging; finish it with \`${resume}\` instead of starting over.`);
      await recoverDeploy();
      await supersede(journal);
      const aside = file.replace(/\.json$/, `.superseded-${adapters.now().toISOString().replace(/[:.]/g, "-")}.json`);
      renameSync(file, aside);
      say(`Kept the earlier release journal at ${aside}.`);
      freshApproval = journal.needsApproval === true;
      supersededTask = journal.task.id;
      if (filedByUs(journal)) freshTaskFor = journal.candidate.sha;
      journal = null;
    }
    if (journal?.step === "done") {
      say(`Released ${journal.tag} (${journal.candidate.sha.slice(0, 7)}) — nothing left to do.`);
      return { ok: true, journal, file };
    }
    // Published, with Homebrew still to finish: this run finishes it, waiting for the tap's checks within its limit.
    const finishingHomebrew = journal !== null && journal.step === "homebrew" && journal.published !== null && options.fresh !== true;

    if (!await adapters.github.authenticated()) throw new Stop("github-auth", "GitHub CLI is not signed in: run `gh auth login`, then rerun.");
    /** A release from main proven by its first run moments ago: its gate doesn't prove it a second time. */
    let provenNow = false;
    if (journal === null) {
      journal = fromMain ? await beginMain(options, adapters, adapters.now(), noteIosBuild) : await begin(options, adapters, adapters.now());
      provenNow = fromMain;
      // The earlier attempt needs a person's fresh approval (a CI failure after its deploy): this one files a task of its
      // own for the same commit, so the old approval can't carry it.
      // A check that stopped this same commit is the same: its task keeps that failure, so reusing it would only stop again
      // (a passing run on it, run 3333, can't erase it). A new task reruns the check and asks a person, never the plane.
      // Only an id that has never existed, numbered after the superseded one: never a task whose approval still stands.
      // An id someone else's task holds is never this release's either.
      if (freshApproval || journal.candidate.sha === freshTaskFor || (startOver && (await adapters.toolroll.gate(journal.task.id)).exists)) {
        const base = journal.task.id;
        const suffix = supersededTask === null ? null : supersededTask === base ? 1 : supersededTask.startsWith(`${base}-`) ? Number(supersededTask.slice(base.length + 1)) : null;
        let picked: string | null = null;
        for (let n = suffix !== null && Number.isInteger(suffix) && suffix > 0 ? suffix + 1 : 2; n < 1000; n++) {
          const id = `${base}-${n}`;
          if (!(await adapters.toolroll.gate(id)).exists) { picked = id; break; }
        }
        if (picked === null) throw new Stop("approval", `No unused task id is left for a fresh approval of ${base}.`);
        journal.task = { id: picked, scopeDigest: null };
        journal.freshTask = true;
      }
    }
    else say(`Resuming the release of ${journal.tag} (${journal.candidate.sha.slice(0, 7)}) at ${journal.step}.`);
    const j = journal;
    // A journal is read as what it is: a release from main never by a branch command, nor a branch's by a version.
    if ((j.mode === "main") !== fromMain) throw new Stop("usage", j.mode === "main" ? `This journal is the release of ${j.packageVersion} from main: run \`${mainResumeCommand(j.packageVersion, j.checkout)}\`.` : `This journal is a branch release; run \`${resumeCommand(j.branch, j.checkout)}\`.`);
    const checkPullRequest = async (head: string, merge: string | null, checks?: ReleaseCheckOptions) => {
      const verdict = await releaseChecks(adapters.github, j.github, j.pr, head, merge, checks);
      if (verdict.state === "passed" && verdict.iosBuildSkipped) noteIosBuild(head);
      return verdict;
    };
    const isMain = j.mode === "main";
    if (isMain && j.full !== true && options.full === true) throw new Stop("usage", `The release of ${j.packageVersion} was filed with the deploy check; to run the full check instead, start it again with \`toolroll release ${j.packageVersion} --full --new\`.`);
    // A journal an older coordinator filed ahead of CI: its deploy reads CI fresh too.
    if (j.ciAhead === true && j.ciBeforeDeploy !== true) j.ciBeforeDeploy = true;
    if (j.checkout !== options.checkout) throw new Stop("checkout", `This release runs in ${j.checkout}; rerun with --repo ${j.checkout}.`);
    save();

    // Before anything merges, the branch and its pull request must still be the gated commit.
    const pinned = async () => {
      const head = await adapters.repo.remoteHead(j.branch);
      if (head !== j.candidate.sha) throw new Stop("drift", `${j.branch} moved from ${j.candidate.sha.slice(0, 7)} to ${head?.slice(0, 7) ?? "nothing"} after it was gated. Run \`toolroll release ${j.branch} --repo ${j.checkout} --new\` to release the new commit.`);
      const pr = await adapters.github.pullRequest(j.github, j.branch);
      if (pr === null || pr.number !== j.pr || (pr.state === "open" && pr.head !== j.candidate.sha)) throw new Stop("drift", `Pull request #${j.pr} no longer has ${j.candidate.sha.slice(0, 7)} at its head.`);
      return pr;
    };
    // ---- Homebrew, finished apart from publication (pipeline-speed.md, P1) ------------------------------------------
    let homebrewLeft: { state: "pending" | "failed"; why: string | null } | null = null;
    /**
     * One look at the tap: propose the formula change when it's missing, judge its checks (once, or within the Homebrew
     * limit when `wait`), and merge exactly the proposed head once every check passed. A tap that already names a newer
     * version is never overwritten, checked again right before the merge. Checksums come from npm's own tarball
     * (release-adapters.ts propose), unchanged.
     */
    const homebrewPass = async (wait: boolean): Promise<{ state: HomebrewProgress; why: string | null }> => {
      const brew = adapters.homebrew;
      let state = await brew.state(j.packageVersion);
      if (state.kind === "newer") return { state: "superseded", why: `the tap already names ${state.version}` };
      if (state.kind === "current") return { state: "current", why: null };
      // A change this release already proposed is the only one it ever merges (security scan): another pull request for
      // the same version, a moved head or a closed change is failed, never adopted or merged.
      const journaled = j.homebrew?.pr != null && j.homebrew.head != null ? { pr: j.homebrew.pr, head: j.homebrew.head } : null;
      if (journaled !== null && state.kind === "missing") return { state: "failed", why: `${brew.repo} #${journaled.pr} was closed before it merged` };
      if (journaled !== null && state.kind === "proposed" && (state.pr !== journaled.pr || state.head !== journaled.head)) {
        return { state: "failed", why: `${brew.repo}'s change for ${j.packageVersion} is now #${state.pr} at ${state.head.slice(0, 7)}, not the #${journaled.pr} at ${journaled.head.slice(0, 7)} this release proposed` };
      }
      if (state.kind === "missing") {
        intend("homebrew");
        let proposed: { pr: number; head: string };
        try { proposed = await brew.propose(j.packageVersion); }
        catch (error) {
          // npm lists a version before its CDN serves the tarball: nothing was written, and the change waits for it.
          if (error instanceof NotYetPublished) return { state: "pending", why: error.message };
          if (transientNetworkError(error)) throw writeUnknown(`proposing ${brew.repo}'s change for ${j.packageVersion}`, error);
          throw error;
        }
        state = { kind: "proposed", ...proposed };
      }
      const proposed = state;
      j.homebrew = { pr: proposed.pr, head: proposed.head, merged: false, state: "pending", why: null };
      save();
      // Whatever checks do register are always judged; an empty set passes only for a tap whose workflows never run
      // on a change, and only when it's still empty a poll later.
      const checked = await brew.checked(proposed.head);
      let emptyLooks = 0;
      const probe = async (): Promise<true | null> => {
        // Check runs and commit statuses are judged apart, so neither stands in for the other or hides its failure.
        // Two apps may name a check alike; each app's attempts stand for themselves.
        const runs = (await adapters.github.checks(brew.repo, proposed.head)).map(run => ({ ...run, name: `${run.app ?? "unknown app"}: ${run.name}` }));
        const statuses = await brew.statuses(proposed.head);
        const verdicts = [runs, statuses].filter(one => one.length > 0).map(one => checksVerdict(one, [...new Set(one.map(run => run.name))]));
        const failed = verdicts.flatMap(one => one.state === "failed" ? one.failed : []);
        if (failed.length > 0) throw new HomebrewFailed(`the tap change's checks failed: ${failed.join(", ")}`);
        if (verdicts.some(one => one.state === "pending")) return null;
        // GitHub registers checks asynchronously; an empty set says nothing about success.
        // A workflow is owed: only its own run counts, not another app's green check.
        if (checked && !runs.some(run => run.app === "github-actions")) return null;
        if (runs.length === 0 && statuses.length === 0) return ++emptyLooks >= 2 ? true : null;
        return true;
      };
      try {
        const passed = wait ? await waitFor("homebrew", `the Homebrew change's checks (${brew.repo} #${proposed.pr})`, probe) : await probe();
        if (passed === null) return { state: "pending", why: `${brew.repo} #${proposed.pr}'s checks are still running` };
      } catch (error) {
        if (error instanceof HomebrewFailed) return { state: "failed", why: `${brew.repo} #${proposed.pr}: ${error.message}` };
        // Waiting ran out: still pending, never a stop of a published release.
        if (error instanceof Stop && error.reason === "timeout") return { state: "pending", why: error.message };
        throw error;
      }
      // Ordering, once more right before the merge: a newer formula landed meanwhile is never overwritten.
      const now = await brew.state(j.packageVersion);
      if (now.kind === "newer") return { state: "superseded", why: `the tap already names ${now.version}` };
      if (now.kind === "missing") return { state: "failed", why: `${brew.repo} #${proposed.pr} was closed before it merged` };
      if (now.kind === "proposed" && now.head !== proposed.head) return { state: "failed", why: `${brew.repo} #${proposed.pr} moved to ${now.head.slice(0, 7)} after its checks were read` };
      if (now.kind === "current") return { state: "current", why: null };
      const verified = await brew.verified(proposed.pr, proposed.head, j.packageVersion);
      if (!verified.ok) return { state: "failed", why: verified.why };
      try { await brew.merge(proposed.pr, proposed.head); }
      catch (error) {
        if (!transientNetworkError(error)) throw error;
        // A lost answer: the tap as GitHub has it decides, never a second merge.
        if (await writeTruth("the Homebrew merge", async () => (await brew.state(j.packageVersion)).kind === "current" ? true : null) === null) throw writeUnknown(`merging ${brew.repo} #${proposed.pr}`, error);
      }
      return { state: "current", why: null };
    };
    // ---- one approval per release (release-once.md) -------------------------------------------------------------
    const rel = adapters.release;
    /** One-tap release approval: tell the plane, never stopping or changing the release whatever it answers. */
    const tell = async (act: (ready: ReleaseReadyAdapter) => Promise<void>) => { if (rel?.ready === undefined) return; try { await act(rel.ready); } catch { /* best effort */ } };
    /** The last pull request checks this run read on the candidate (the gate reads them before the task exists). */
    let lastCi: { candidate: string; state: "passed" | "running" | "failed"; failed: readonly string[]; runs: readonly CheckRun[] } | null = null;
    /** The last red reading of the required checks on the candidate while waiting, in words (null once it isn't red):
     * what a stop at the step's limit says. */
    let red: string | null = null;
    const noteCi = async (runs: readonly CheckRun[], verdict: { state: "passed" | "pending" | "failed"; failed?: readonly string[] }) => {
      if (verdict.state !== "failed") red = null;
      lastCi = { candidate: j.candidate.sha, state: verdict.state === "pending" ? "running" : verdict.state, failed: verdict.failed ?? [], runs: runs.filter(run => (REQUIRED_PR_CHECKS as readonly string[]).includes(run.name)) };
      const seen = lastCi;
      await tell(ready => ready.ci({ taskId: j.task.id, ...seen }));
    };
    const currentCi = () => lastCi;
    /**
     * A required check failed while the release waits (self-healing item 14): it keeps waiting within the step's limit
     * instead of stopping. Once per commit, when GitHub's own job record shows every failed job ending before any of its
     * workflow's steps ran (`beforeTests`: the runner failed, not the tests) and those workflow runs have finished,
     * Toolroll runs them again whole (never only the failed jobs: that drops the passing required jobs from the new
     * attempt). Anything else waits for a person to rerun the job on GitHub or push a fix (a push restarts the release
     * for the new commit). Nothing deploys before every required check passed on the exact commit, whatever this does.
     */
    const ciRed = async (runs: readonly CheckRun[], verdict: { failed: string[]; attempts?: CheckRun[] }): Promise<void> => {
      const short = j.candidate.sha.slice(0, 7), words = verdict.failed.join(", ");
      const attempts = verdict.attempts ?? [];
      const runner = attempts.length > 0 && attempts.every(one => one.beforeTests === true && one.app === "github-actions" && typeof one.workflowRun === "number" && Number.isSafeInteger(one.workflowRun) && one.workflowRun > 0);
      const suites = new Set(attempts.map(one => one.suite));
      // A rerun runs every job of the workflow again (Codex final review, finding 4): every job in it, required or not,
      // every attempt, must have finished, and every one that didn't pass must be GitHub's own record of the runner
      // failing before its steps ran. A test failure beside the runner's, or a record that can't be read, reruns nothing.
      const inRerun = runs.filter(one => suites.has(one.suite));
      const finished = runner && inRerun.length > 0 && inRerun.every(one => one.status === "completed");
      const onlyRunner = finished && inRerun.every(one => one.conclusion === "success" || one.conclusion === "skipped" || one.conclusion === "neutral"
        || (one.beforeTests === true && one.app === "github-actions" && one.workflowRun === attempts.find(a => a.suite === one.suite)!.workflowRun));
      const whole = onlyRunner && adapters.github.complete !== undefined && await adapters.github.complete(j.github, j.candidate.sha);
      const already = j.ciRerun?.sha === j.candidate.sha;
      if (runner && whole && !already && adapters.github.rerun !== undefined) {
        const ids = [...new Set(attempts.map(one => one.workflowRun!))];
        // Recorded before it is asked: a crash or a lost answer never asks a second time for this commit.
        j.ciRerun = { sha: j.candidate.sha, runs: ids, at: adapters.now().toISOString() }; save();
        for (const id of ids) {
          let asked: { ok: true } | { ok: false; why: string };
          try { asked = await adapters.github.rerun(j.github, id); } catch (error) { asked = { ok: false, why: String((error as Error)?.message ?? error).slice(0, 200) }; }
          say(asked.ok ? `  GitHub's runner failed before the tests ran (${words}): Toolroll ran workflow run ${id} again, once, on ${short}`
            : `  GitHub didn't run workflow run ${id} again (${asked.why}). Rerun the failed job on GitHub or push a fix; Toolroll waits for it.`);
        }
        red = `GitHub's checks failed on ${short}: ${words}.`;
        return;
      }
      const now = `GitHub's checks failed on ${short}: ${words}.`;
      if (red !== now) say(`  ${now} ${runner && already ? "Toolroll already ran it again once. " : ""}Rerun the failed job on GitHub or push a fix; Toolroll waits for it.`);
      red = now;
    };
    /** What a wait stops with when its limit runs out while the required checks read red. */
    const redAtLimit = (nothing: string) => () => red === null ? null : new Stop("ci-failed", `${red} ${nothing}. ${j.approval === null ? "" : `The approval covers ${j.candidate.sha.slice(0, 7)} only. `}Rerun the failed job on GitHub or push a fix, then run \`${resume}\`.`);
    let epoch: number | null = null;
    // This invocation's own lease owner (review round 1): two runs of the same journal never share an epoch.
    const owner = `${j.id}:${options.leaseOwner ?? randomUUID()}`;
    /** Take the release's lease (a takeover raises its epoch), then settle every operation still open before any new work. */
    const hold = async () => {
      if (rel === undefined || !j.authority) return;
      const lease = await rel.lease(j.authority.id, owner);
      if (!lease.ok) throw new Stop("lease", lease.why);
      epoch = lease.epoch;
      await reconcile();
    };
    const reconcile = async () => {
      if (rel === undefined || !j.authority) return;
      for (let op of (await rel.operations(j.authority.id)).filter(one => one.state === "reserved" || one.state === "running" || one.state === "unknown")) {
        // A started call whose issuer may still be alive may still land (review round 2): nothing is settled for it on
        // elapsed time. Its process's end is waited for (proved by the plane, never vouched for by a person), within the
        // quiet limit; one this very process issued already ended here, and stays as it is for a person.
        const inFlight = (why = "was started by a process that may still be running") => new Stop("operation-in-flight", `An earlier ${op.kind} (operation ${op.id}) ${why}. Nothing was settled.`);
        if (op.state !== "reserved" && !op.issuerGone && op.issuedHere !== true && !(op.kind === "deploy" && await served(adapters, builtHead()) !== null)) {
          const authority = j.authority.id;
          const waited = await waitFor("quiet", `the process that started the earlier ${op.kind} (operation ${op.id}) to end`, async () => {
            if (epoch !== null && !await rel.renew(authority, owner, epoch)) throw new Stop("lease", "Another release coordinator took over this release.");
            const now = (await rel.operations(authority)).find(one => one.id === op.id);
            if (now === undefined || now.state === "succeeded" || now.state === "failed") return { settled: true as const };
            if (now.issuerGone) return { settled: false as const, op: now };
            if (now.issuedHere === true) throw inFlight("was started by this process, and its answer was lost");
            return null;
          }, () => inFlight(`was started by a process still running after ${limits.quiet} minutes`));
          if (waited.settled) continue;
          op = waited.op;
        }
        if (op.kind === "deploy") {
          // Reserved and never started: nothing to undo (a start after this takeover is refused: its epoch moved).
          if (op.state === "reserved") { await rel.finish(op.id, "failed", { detail: "the call never started" }, epoch!); continue; }
          if (await served(adapters, builtHead()) !== null) { await rel.finish(op.id, "succeeded", { detail: "reconciled: the services run the candidate" }, epoch!); continue; }
          if (!op.issuerGone) throw inFlight(op.issuedHere === true ? "was started by this process, and its answer was lost" : undefined);
          if (op.direct) {
            // A person's own deploy: its process is gone; its lock, update pause and journal must say nothing is half done.
            if (!await adapters.toolroll.deploymentIdle(op.stage)) throw new Stop("deploy-recovery", `A person's deploy of this release (operation ${op.id}) ended without finishing${op.stage === null ? "" : `; its journal is in ${op.stage}`}. Recover it, then rerun.`);
            await rel.finish(op.id, "failed", { detail: "reconciled: the deploy's process ended, and nothing is deployed or half done" }, epoch!);
            continue;
          }
          await recoverDeploy();
          await rel.finish(op.id, "failed", { detail: "reconciled: recovered the previous build" }, epoch!);
        } else {
          // The pull request decides an unknown merge: merged from the gated head is a success, whoever issued it.
          const pr = await adapters.github.pullRequest(j.github, j.branch);
          if (pr?.state === "merged" && pr.number === j.pr && pr.head === op.candidate && pr.mergeCommit !== null) await rel.finish(op.id, "succeeded", { externalRef: pr.mergeCommit, detail: "reconciled: the pull request is merged from the gated head" }, epoch!);
          else if (op.state === "reserved") await rel.finish(op.id, "failed", { detail: "reconciled: the merge never started" }, epoch!);
          else if (!op.issuerGone) throw inFlight(op.issuedHere === true ? "was started by this process, and its answer was lost" : undefined);
          else if (pr?.state === "open" && pr.number === j.pr && pr.head === op.candidate) await rel.finish(op.id, "failed", { detail: "reconciled: the merge's process ended and the pull request is still open at the gated head" }, epoch!);
          else throw new Stop("merge-unknown", `The merge of pull request #${j.pr} can't be reconciled: it is ${pr?.state ?? "gone"}. Check it on GitHub before rerunning.`);
        }
      }
    };
    /**
     * Who and what the release is, read again: the repository, the pull request (open, its number, base main) and its
     * head, and the live-release predicate for the coming action. Before the deploy reservation a moved head restarts
     * the release for the new commit; after it, it stops, and the new commit needs a person.
     */
    const identity = async (action: ReleaseAction, beforeReservation: boolean) => {
      if (rel === undefined) { await pinned(); return; }
      if (await adapters.repo.github() !== j.github) throw new Stop("drift", `The release's repository is no longer ${j.github}.`);
      const head = await adapters.repo.remoteHead(j.branch);
      const pr = await adapters.github.pullRequest(j.github, j.branch);
      if (pr === null || pr.number !== j.pr || pr.state !== "open") throw new Stop("drift", `Pull request #${j.pr} is no longer the open pull request of ${j.branch}; the release stops.`);
      if (pr.base !== "main") throw new Stop("drift", `Pull request #${j.pr} now merges into ${pr.base}, not main; the release stops.`);
      if (head !== j.candidate.sha || pr.head !== j.candidate.sha) {
        if (beforeReservation && head !== null && pr.head === head) throw new Restart(head);
        throw new Stop("drift", `${j.branch} moved from ${j.candidate.sha.slice(0, 7)} to ${head?.slice(0, 7) ?? "nothing"} after the deploy began. The new commit needs a person's approval: run \`toolroll release ${j.branch} --repo ${j.checkout} --new\`.`);
      }
      if (j.authority) {
        const live = await rel.live(j.task.id, action);
        // Fail closed: once the release has an authority, its task must be one the predicate applies to AND accepts.
        if (!live.applies || !live.ok) throw new Stop("release", `Task ${j.task.id} can't ${action === "dispatch" ? "go on" : action}: ${live.applies ? live.why ?? "its release approval doesn't stand" : "it belongs to no release approval this plane can find"}.`);
        if (epoch !== null && !await rel.renew(j.authority.id, owner, epoch)) throw new Stop("lease", "Another release coordinator took over this release.");
      }
    };
    /** The head moved before the deploy reservation: carry the approval to it, or file it for a person. Nothing kept from
     * the old step is used afterwards: the journal is rewritten and the state machine runs again. */
    /**
     * A pull request check failed after the deploy reservation (Alex, 2026-10-25): the candidate froze at deploy, so the
     * release needs a person's fresh approval, even for the same commit. It is persisted (the authority stops; the
     * journal says so) before the release stops; `--new` files the commit for a person again.
     */
    const ciFailedAfterDeploy = async (what: string, deploy: "before" | "after" = "after"): Promise<never> => {
      j.needsApproval = true; save();
      // An automatic approval never outlives a CI failure: the owner is told, and a person approves again.
      if (j.auto?.state === "approved") await rel?.auto?.giveUp(j.task.id, deploy === "after" ? `${what}, after the deploy` : what);
      // Fail closed: the authority must have stopped; otherwise its approval could still carry the commit.
      if (rel !== undefined && j.authority && (epoch === null || !await rel.needsApproval(j.authority.id, deploy === "after" ? "a pull request check failed after the deploy" : "a pull request check failed before the deploy", epoch))) {
        throw new Stop("lease", `${what}. Nothing was merged, but this release's approval couldn't be stopped (another coordinator holds it, or a merge is reserved). Check it with \`toolroll release ${j.branch} --repo ${j.checkout}\` before going on.`);
      }
      throw new Stop("ci-failed", deploy === "after"
        ? `${what}. Nothing was merged. The deploy had already started, so this commit needs a person's approval again: run \`toolroll release ${j.branch} --repo ${j.checkout} --new\`.`
        : `${what}. Nothing was deployed or merged. This commit needs a person's approval: run \`toolroll release ${j.branch} --repo ${j.checkout} --new\`.`);
    };
    /** An automatic approval's CI allowance: only attempts GitHub shows failing before the tests ran, at most
     * INFRA_RERUNS_PER_CANDIDATE on the commit; a person's approval judges each job by its latest attempt. */
    const autoCap = (): { auto?: true } => (j.auto?.state === "approved" ? { auto: true } : {});
    /**
     * An automatically approved release stands only while its CI does (auto-approve-green.md): the complete, current
     * checks on the exact commit are read again right before each step that can't be taken back — the deploy, the CLI
     * relink, the merge and the tag. Anything but green (failed, a job re-run and pending, an earlier failure GitHub
     * doesn't show as the runner's own) stops the
     * release, revokes its approval and tells the owner; the commit then needs a person.
     */
    const autoCiHolds = async (before: string) => {
      if (j.auto?.state !== "approved") return;
      const read = await adapters.github.checks(j.github, j.candidate.sha);
      const whole = adapters.github.complete === undefined ? false : await adapters.github.complete(j.github, j.candidate.sha);
      const verdict = whole ? await checkPullRequest(j.candidate.sha, j.merge?.sha ?? null, { runs: read, auto: true }) : { state: "failed" as const, failed: ["GitHub's check history of this commit can't be read whole"] };
      if (verdict.state === "passed") { await liftCiHold(false, `The release cannot continue before ${before}`); return; }
      if (before === "the tag") {
        // Already merged: nothing to revoke. It isn't tagged or published, and a person decides — durably, in the plane.
        const why = `Pull request checks on ${j.candidate.sha.slice(0, 7)} stopped passing after the merge`;
        await rel?.auto?.holdPublish(j.task.id, why);
        await rel?.auto?.giveUp(j.task.id, why);
        throw new Stop("ci-failed", `Pull request checks on ${j.candidate.sha.slice(0, 7)} are no longer all passing: ${(verdict.state === "failed" ? verdict.failed : verdict.waiting).join(", ")}. It was merged, but nothing was tagged or published; a person decides how to go on.`);
      }
      await ciFailedAfterDeploy(`Pull request checks on ${j.candidate.sha.slice(0, 7)} are no longer all passing before ${before}: ${(verdict.state === "failed" ? verdict.failed : verdict.waiting).join(", ")}`,
        before === "the deploy" && j.deploy === null ? "before" : "after");
    };
    /** A publication held for a person (the plane's record) stops the tag, the publication and Homebrew. */
    const publishHold = async () => {
      const held = rel?.auto === undefined ? null : await rel.auto.publishHeld(j.task.id);
      if (held !== null) throw new Stop("approval", `${held}. It was merged; nothing more is tagged, published or sent to Homebrew until a person lets it go on: \`toolroll release publish-ok ${j.task.id} --as <you> --token <password>\`, then rerun.`);
    };
    /** GitHub's nightly lane debt before a deploy, the merge or the tag (evals-nightly.md, part A2). */
    const nightlyHolds = async (phase: "deploy" | "merge" | "tag") => {
      if (rel?.nightly === undefined) return;
      const answer = await rel.nightly({ taskId: j.task.id, candidate: j.candidate.sha, pr: j.pr, phase });
      if (answer.warning !== null) say(`  ${answer.warning}`);
      if (!answer.ok) throw new Stop("nightly-debt", `${answer.why} Nothing was ${phase === "deploy" ? "deployed" : phase === "merge" ? "merged" : "tagged or published"}; rerun the release once it passes.`);
    };
    /** identity(), on a plane that keeps release authority; a legacy plane keeps the old rules. A release from main has
     * no branch or open pull request to watch: its repository is read again, and its proof at each step that acts. */
    const watch = async (action: ReleaseAction) => {
      if (isMain) { if (await adapters.repo.github() !== j.github) throw new Stop("drift", `The release's repository is no longer ${j.github}.`); return; }
      if (rel !== undefined) await identity(action, true);
    };
    /**
     * A release from main, proven again now (release-from-main.md, Codex review finding 5): publish.yml's complete proof of
     * the journal's commit (squash ancestry, retarget history, attempt races, every required job on the tested head),
     * the same commit, tree, pull request and head this journal was bound to, still on main's first-parent history
     * (commits after it are harmless; a rewrite or removal stops), and every other check reported on the tested head
     * passing. The plane keeps the proof for this task, so its deploy gates can require it. `nothing` says what hasn't
     * happened when it fails.
     */
    const mainProof = async (nothing: string): Promise<string[]> => {
      try { return await proveMain(nothing); }
      catch (error) {
        // A failed re-proof makes the plane's earlier proofs of this task unusable (Codex review, finding 3): a direct
        // deployment can't stand on them. Failing to record that stops the release too.
        if (j.task.scopeDigest !== null && rel?.proofFailed !== undefined) {
          const why = error instanceof Error ? error.message : String(error);
          await rel.proofFailed({ taskId: j.task.id, version: j.packageVersion, why: why.slice(0, 280) });
        }
        throw error;
      }
    };
    const proveMain = async (nothing: string): Promise<string[]> => {
      const main = adapters.github.main;
      if (main === undefined) throw new Stop("usage", "This build of Toolroll can't release from main.");
      const short = j.candidate.sha.slice(0, 7);
      const proven = await main.prove(j.github, j.candidate.sha);
      if (!proven.ok) throw new Stop("proof", mainProofWords(j.packageVersion, short, proven.why, nothing));
      const drift = sameRelease({ sha: j.candidate.sha, tree: j.candidate.tree, pr: j.pr, head: j.main!.head, branch: j.main!.branch }, proven);
      if (drift !== null) throw new Stop("drift", `${drift}. ${nothing}; this release stays bound to what it was approved for. Start it again with \`toolroll release ${j.packageVersion} --new\`.`);
      const placed = await main.firstParent(j.github, j.candidate.sha);
      if (!placed.ok) throw new Stop("drift", `${short} is no longer on main's history (${placed.why}): main was rewritten or the commit removed. ${nothing}.`);
      // Every other check GitHub reported on the tested head (node 26 · SQLite, say), judged as a person's release
      // judges them: the required ones from their own workflows, advisory ones left out, anything else must pass.
      const runs = await adapters.github.checks(j.github, proven.head);
      const verdict = await checkPullRequest(proven.head, proven.sha, { runs });
      if (verdict.state !== "passed") throw new Stop("ci-failed", mainProofWords(j.packageVersion, short, `the checks on pull request #${j.pr}'s head ${j.main!.head.slice(0, 7)} aren't all passing: ${(verdict.state === "failed" ? verdict.failed : verdict.waiting).join(", ")}`, nothing));
      if (j.step === "gate") {
        const history = await mainHistory(adapters.github, j.github, proven.head, runs, verdict.failures, j.main!.failures);
        j.main = { ...j.main!, ...history };
      } else if (j.task.scopeDigest !== null) await rel?.proved?.({ taskId: j.task.id, version: j.packageVersion, proof: { sha: j.candidate.sha, tree: j.candidate.tree, pr: j.pr, head: j.main!.head, branch: j.main!.branch } });
      if (placed.after.join() !== j.main!.after.join()) { j.main = { ...j.main!, after: placed.after }; save(); }
      if (placed.after.length > 0) say(`  ${placed.after.length} later commit${placed.after.length === 1 ? "" : "s"} on main go${placed.after.length === 1 ? "es" : ""} in the next release`);
      return placed.after;
    };
    /**
     * Behind main (plain-toolroll.md P2.6): update the branch under this release's lease and the head it was gated on.
     * A concurrent push aborts it. The approval stops first, so nothing can ride it across the update; the updated head
     * is a new candidate with a new approval, fresh CI and a fresh check, and there is no carry.
     */
    const updateFromMain = async (): Promise<string | null> => {
      const update = adapters.github.updateBranch;
      if (update === undefined) return null;
      if (rel !== undefined && j.authority) {
        if (epoch === null || !await rel.renew(j.authority.id, owner, epoch)) throw new Stop("lease", "Another release coordinator took over this release.");
      }
      const pr = await adapters.github.pullRequest(j.github, j.branch);
      if (pr === null || pr.number !== j.pr || pr.state !== "open" || pr.head !== j.candidate.sha) throw new Stop("drift", `${j.branch} moved while it was being brought up to main. Nothing was changed; rerun \`${resume}\`.`);
      if (rel !== undefined && j.authority && !await rel.needsApproval(j.authority.id, "the branch was brought up to main, so its new commit needs a fresh approval", epoch!)) {
        throw new Stop("lease", "The release's approval couldn't be stopped before the update, so the branch wasn't updated.");
      }
      say(`  ${j.branch} is behind main: bringing it up to date`);
      const moved = await update(j.github, j.pr, j.candidate.sha);
      if (!moved.ok) throw new Stop("drift", `${j.branch} couldn't be brought up to main: ${moved.why}. Rerun \`${resume}\`.`);
      return waitFor("ci", `${j.branch} to move past ${j.candidate.sha.slice(0, 7)}`, async () => {
        const head = await adapters.repo.remoteHead(j.branch);
        return head !== null && head !== j.candidate.sha ? head : null;
      });
    };
    /**
     * Move the release back to an earlier step: write the fields the caller names (and only those), drop the named steps'
     * intents, set the step, and save the journal. Every step-back goes through here.
     */
    const rewindTo = (step: ReleaseStep, fields: Partial<ReleaseJournal>, dropIntents: readonly ReleaseStep[] = []): void => {
      Object.assign(j, fields);
      for (const one of dropIntents) delete j.intents[one];
      j.step = step;
      save();
    };
    const restart = async (head: string, updated = false) => {
      // The step this commit was at ends here: the release goes on with the new commit (and, filed again, a new task).
      mark(j.step, "failed", `${j.branch} moved to ${head.slice(0, 7)}`);
      const tree = await adapters.repo.tree(head);
      if (updated) say(`  ${j.branch} is at ${head.slice(0, 7)}: a new commit, so it needs its own approval, CI and check`);
      else if (rel !== undefined && j.authority && epoch !== null) {
        say(`  ${j.branch} moved to ${head.slice(0, 7)}: checking whether the approval carries`);
        const carried = await rel.carry(j.authority.id, head, randomUUID(), epoch);
        if (carried.ok) {
          const view = await rel.authority(carried.taskId);
          // The candidate is written before the gate is read, as it always was: a gate that fails leaves it moved.
          j.candidate = { sha: head, tree };
          const task = { id: carried.taskId, scopeDigest: (await adapters.toolroll.gate(carried.taskId)).scopeDigest };
          rewindTo("check", { task, check: null, completion: null, landed: view?.landed ?? j.landed ?? [], stopped: null }, ["check", "complete"]);
          say(`  carried the approval to ${head.slice(0, 7)} (task ${carried.taskId})`);
          return;
        }
        say(`  ${head.slice(0, 7)} needs a person's approval: ${carried.message}`);
      } else say(`  ${j.branch} moved to ${head.slice(0, 7)}: filing it for approval`);
      epoch = null;
      rewindTo("gate", { candidate: { sha: head, tree }, task: { id: gateTaskId(j.packageVersion, head), scopeDigest: null },
        approval: null, check: null, completion: null, authority: null, auto: null, stopped: null }, ["gate", "check", "complete"]);
    };

    /**
     * The automatic road ended without an approval: the plane takes its `auto-check` back (the task asks a person, its
     * passing check kept) and tells the owner; the release waits at approval for a person, as without the setting.
     */
    const autoRefused = async (why: string): Promise<never> => {
      rewindTo("approval", { auto: { state: "refused", why }, check: null });
      await rel?.auto?.giveUp(j.task.id, why);
      throw new Stop("approval", `Not approved automatically: ${why}. A person approves task ${j.task.id} (\`toolroll task approve ${j.task.id} --digest ${j.task.scopeDigest}\`, or the console), then rerun \`${resume}\`.`);
    };
    /**
     * CI passed on the candidate as the coordinator read it: the plane reads it itself and lifts the approval hold it
     * placed when the task was filed ahead of CI (round 1, finding 4). A refusal stops here; nobody was asked.
     */
    const liftCiHold = async (ask: boolean, nothing: string): Promise<void> => {
      const lift = rel?.auto?.ciPassed;
      if (lift === undefined) return;
      const lifted = await lift(j.task.id, j.candidate.sha, ask);
      if (!lifted.ok) throw new Stop("ci-failed", `The plane didn't confirm CI passed on ${j.candidate.sha.slice(0, 7)}: ${lifted.why}. ${nothing}. Rerun \`${resume}\` once every pull request check passes.`);
    };
    /**
     * One look at the pull request's required checks on the exact commit while CI may still run: a failed check stops
     * (`nothing` says what hasn't happened), passed ends the plane's "CI still running" note, pending (or GitHub not
     * answering) answers false. Judged as the ci step judges a person's release (prChecksVerdict, ci.yml, exact head).
     */
    const ciWhileRunning = async (nothing: string, ask: boolean): Promise<boolean> => {
      let runs: CheckRun[];
      try { runs = await adapters.github.checks(j.github, j.candidate.sha); }
      catch (error) { if (transientNetworkError(error)) return false; throw error; }
      const verdict = await checkPullRequest(j.candidate.sha, null, { runs });
      await noteCi(runs, verdict);
      // Red: waited for within the step's limit (a rerun, once, for the runner's own failure); never a stop by itself.
      if (verdict.state === "failed") { await ciRed(runs, verdict); return false; }
      red = null;
      if (verdict.state !== "passed") return false;
      // The plane's note can survive a crash before the journal saved ciAhead. Clear it on the plane's own reading,
      // even on an older/resumed journal whose flags say nothing about CI.
      await liftCiHold(ask, nothing);
      if (j.ciAhead === true) { j.ciAhead = false; save(); }
      return true;
    };
    /** Every person's release reads exact-head CI at deployment, even if it was green at the gate or an older
     * journal has no ciBeforeDeploy flag. An approval and the release check can outlive that earlier green reading. */
    const personCiBeforeDeploy = async () => {
      if (j.auto?.state === "approved") return;
      let said = false;
      await waitFor("ci", `the pull request checks on ${j.candidate.sha.slice(0, 7)} before the deploy`, async () => {
        await watch("deploy");
        if (await ciWhileRunning("Nothing was deployed, merged, tagged or published", false)) return true;
        if (!said && red === null) { say(`  ${CI_RUNNING_WORDS}`); said = true; }
        return null;
      }, redAtLimit("Nothing was deployed, merged, tagged or published"));
    };
    /**
     * The task is approved for `action`: a release task (a carried commit, or any task once the release has an
     * authority) only when the live-release predicate applies to it AND accepts it — fail closed, whatever its own seal
     * says. Anything else needs the owner's own approval of these exact words (which a carried seal never is).
     */
    const approved = async (gate: GateState, action: ReleaseAction = "dispatch") => {
      if (gate.candidate !== j.candidate.sha || gate.scopeDigest !== j.task.scopeDigest) throw new Stop("scope-changed", `Task ${j.task.id}'s candidate or scope changed after approval.`);
      // Checking automatically: the plane's `auto-check` seal must still stand (the setting on, its evidence, this digest).
      if (j.auto?.state === "checking" && !j.authority) {
        const standing = rel?.auto === undefined ? { ok: false as const, why: "this plane can't approve releases automatically" } : await rel.auto.checking(j.task.id);
        if (standing.ok) return;
        return await autoRefused(standing.why);
      }
      if (rel !== undefined && (j.authority || gate.approval?.basis === "carried")) {
        const live = await rel.live(j.task.id, action);
        if (live.applies && live.ok) return;
        throw new Stop("release", `Task ${j.task.id} can't ${action === "dispatch" ? "go on" : action}: ${live.applies ? live.why ?? "its release approval doesn't stand" : "it belongs to no release approval this plane can find"}.`);
      }
      const owner = ownerApproval(gate, j.task.scopeDigest);
      if (!owner.ok) throw new Stop("approval", `Task ${j.task.id}: ${owner.why}. An active approver must approve the release scope.`);
    };
    const mainApproval = async () => {
      const stopped = "The new version may already be running on this Mac. Toolroll stopped before tagging or publishing.";
      const gate = await adapters.toolroll.gate(j.task.id, join(j.deploy!.runtime, "bin.js")).catch(() => null);
      if (!gate?.exists) throw new Stop("approval", `Can't verify approval for ${j.task.id}. ${stopped}`);
      if (gate.candidate !== j.candidate.sha || gate.scopeDigest !== j.task.scopeDigest)
        throw new Stop("scope-changed", `The release commit or scope changed after approval. ${stopped}`);
      const owner = ownerApproval(gate, j.task.scopeDigest);
      if (!owner.ok || owner.by !== j.approval?.by || owner.at !== j.approval?.at)
        throw new Stop("approval", `Toolroll could not confirm the original approval (${owner.ok ? "the approval changed" : owner.why}). ${stopped}`);
    };
    /** A failed check, in the words of the release it stops: a branch's (checkFailedWords) or a release from main's. */
    const checkFailed = (input: { run: number; class: FailureClassName | null; why: string }) => isMain
      ? `The ${j.full === true ? "full release check" : "deploy check"} of ${j.candidate.sha.slice(0, 7)} failed (run ${input.run}): ${input.why}. Nothing was deployed, tagged or published; Toolroll here is unchanged. Fix it on main, merge a release pull request for ${j.packageVersion} again, then run \`toolroll release ${j.packageVersion} --new\`.`
      : checkFailedWords({ sha: j.candidate.sha, ...input, branch: j.branch, checkout: j.checkout, taskId: j.task.id });
    const fullCheck = (gate: GateState) => {
      if (gate.result?.level !== "full") throw new Stop("check-level", `A Full check is required for this release (run ${gate.result?.run ?? "unknown"}: ${gate.result?.level ?? "unknown"}). Quick and Off checks cannot release a build.`);
      if (gate.result.check !== "passed") throw new Stop("check-failed", checkFailed({ run: gate.result.run, class: null, why: `its check reads ${gate.result.check}` }));
      // A release from main deploys on the deploy check its scope was sealed with (or the full check, with --full), never
      // on a result whose coverage this plane can't name: a deploy check's coverage is never a branch release's.
      if (isMain) {
        const coverage = gate.result.coverage ?? null;
        const wanted = j.full === true ? ["full"] : ["deploy", "full"];
        if (coverage === null || !wanted.includes(coverage)) throw new Stop("check-level", `Run ${gate.result.run}'s check of ${j.candidate.sha.slice(0, 7)} covered ${coverage ?? "something this Toolroll doesn't name"}, not the ${j.full === true ? "full release check" : "deploy check"} this release was approved for. Update Toolroll here, then run \`toolroll release ${j.packageVersion} --new\`.`);
      } else if (gate.result.coverage === "deploy") throw new Stop("check-level", `Run ${gate.result.run} ran only the deploy check, which releases from main alone may use.`);
    };
    /** The commit the passing build recorded: what the deployed runtime is stamped with. */
    const builtHead = () => j.check?.head ?? j.candidate.sha;
    const checked = async (gate: GateState, action: ReleaseAction = "dispatch") => {
      await approved(gate, action);
      if (gate.result?.head !== builtHead() || gate.result?.receipt !== j.check?.receipt) throw new Stop("drift", `Task ${j.task.id}'s result changed since its check passed.`);
      fullCheck(gate);
    };

    if (j.needsApproval === true) throw new Stop("ci-failed", `A pull request check failed after the deploy, so ${j.candidate.sha.slice(0, 7)} needs a person's approval again: run \`toolroll release ${j.branch} --repo ${j.checkout} --new\`.`);
    // A resumed release that already has an authority takes its lease and settles every open operation first.
    await hold();
    while (j.step !== "done" && homebrewLeft === null) {
      step = j.step;
      say(`• ${j.step}`);
      mark(j.step, "running");
      try {
      switch (j.step) {
        case "gate": {
          // A release from main: proven before anything is filed or anyone is asked (release-from-main.md).
          if (isMain) { if (!provenNow) await mainProof("Nothing was checked, deployed, tagged or published"); }
          else await pinned();
          // The same commit's earlier gate belongs to a release that no longer stands (a CI failure after its deploy, a
          // revoke): a fresh task asks a person again, and their yes opens a new generation.
          if (rel !== undefined && j.freshTask !== true && j.intents.gate === undefined) {
            const base = gateTaskId(j.packageVersion, j.candidate.sha);
            for (let n = 1; n < 50; n++) {
              const id = n === 1 ? base : `${base}-${n}`;
              const live = await rel.live(id, "dispatch");
              if (!live.applies || live.ok) { if (j.task.id !== id) { j.task = { id, scopeDigest: null }; save(); } break; }
            }
          }
          // The tree CI tested (the pull request's head, not GitHub's merge commit) is the tree that merges only when the
          // branch already contains main's head: refused here, before anything is filed, and again right before merging.
          if (!isMain) {
            try { await containsMain(adapters, j, "Nothing was filed or sent for approval"); }
            catch (error) {
              if (!(error instanceof Stop) || error.reason !== "base-moved") throw error;
              const head = await updateFromMain();
              if (head === null) throw error;
              throw new Restart(head, true);
            }
            if (j.intents.gate === undefined) await mainProtection(adapters, j, false, "Nothing was filed or sent for approval");
          }
          const occupied = (): never => {
            delete j.intents.gate;
            resume += `${j.full ? " --full" : ""}${!isMain && options.noCarry ? " --no-carry" : ""} --new`;
            throw new Stop("conflict", `Task ${j.task.id} is already in use. Give this release its own task with \`${resume}\`.`);
          };
          const existing = await adapters.toolroll.gate(j.task.id);
          if (existing.exists) {
            // The CLI filer isn't unique to the coordinator. Only this journal's intent for this id can
            // recover a lost filing answer. Never replace a digest the journal already knows.
            if (!j.intents.gate || existing.candidate !== j.candidate.sha || !existing.scopeDigest
              || (j.task.scopeDigest !== null && j.task.scopeDigest !== existing.scopeDigest)) occupied();
            j.task.scopeDigest = existing.scopeDigest;
          } else {
            // The gate only stops on a check that already failed: the task is filed and a person asked while CI runs, and
            // the release check runs beside it (pipeline-speed.md, D2 and "Decision: a person's release asks during
            // CI"). The automatic approval waits for CI (the check step); nothing deploys before it passes (the deploy).
            // A release from main was proven just now: every required check passed on its pull request's tested head.
            const settled = isMain ? true : await earlyChecks(adapters, j, (what, probe) => waitFor("gate", what, probe), { pendingIsEnough: true, seen: (runs, verdict) => noteCi(runs, verdict), red: ciRed });
            // Recorded before the task exists, so its approval card says CI still runs from the first moment.
            if (!settled) await rel?.auto?.ciRunning?.(j.task.id, j.candidate.sha);
            j.ciAhead = !settled;
            if (!settled) j.ciBeforeDeploy = true;
            save();
            if (!settled) { say(`  Pull request checks on ${j.candidate.sha.slice(0, 7)} are still running: the release check runs beside them, and nothing deploys before they pass`); }
            await adapters.repo.sync(j.branch);
            intend("gate");
            const filed = await adapters.toolroll.fileGate(isMain ? {
              taskId: j.task.id, title: `Release ${j.packageVersion}`, checkout: j.checkout, candidate: j.candidate.sha,
              goal: mainGoalWords(j),
              acceptance: `The ${j.full === true ? "full release check" : "deploy check"} passes on the release commit|check`,
              release: { version: j.packageVersion, pr: j.pr, branch: j.branch, noCarry: true, main: { full: j.full === true } },
            } : {
              taskId: j.task.id, title: `Release ${j.packageVersion}`, checkout: j.checkout, candidate: j.candidate.sha,
              goal: `Verify ${j.packageName} ${j.packageVersion} (${j.branch} at ${j.candidate.sha}) passes the approved release check before it is deployed, merged, tagged and published.`,
              acceptance: "The approved release check passes on the candidate commit|check",
              ...(rel === undefined ? {} : { release: { version: j.packageVersion, pr: j.pr, branch: j.branch, noCarry: options.noCarry === true } }),
            }).catch(error => {
              if (error instanceof GateTaskOccupied) occupied();
              throw error;
            });
            j.task.scopeDigest = filed.scopeDigest;
            save();
            // The checks the gate read before the task existed, kept for its approval sheet now that it does.
            const seen = currentCi();
            if (seen !== null) await tell(ready => ready.ci({ taskId: j.task.id, ...seen }));
          }
          // A lost answer can leave the task filed but its proof missing.
          if (isMain) await rel?.proved?.({ taskId: j.task.id, version: j.packageVersion, proof: { sha: j.candidate.sha, tree: j.candidate.tree, pr: j.pr, head: j.main!.head, branch: j.main!.branch } });
          advance("approval");
          break;
        }
        case "approval": {
          // Approve automatically when checks pass (auto-approve-green.md): with the project's setting on, the plane seals
          // `auto-check` so the release check runs first; the approval itself is sealed after it passed. A fresh task
          // after a CI failure after the deploy, or an automatic refusal, always asks a person.
          const auto = rel?.auto;
          // A release from main always asks a person (its deploy check runs the candidate's code on this computer).
          if (!isMain && auto !== undefined && j.freshTask !== true && j.auto?.state !== "refused" && j.task.scopeDigest !== null && await auto.setting(j.task.id)) {
            await watch("dispatch");
            const gate = await adapters.toolroll.gate(j.task.id);
            if (gate.scopeDigest !== j.task.scopeDigest) throw new Stop("scope-changed", `The scope of ${j.task.id} changed after it was filed; the release only runs on the scope it filed.`);
            if (!ownerApproval(gate, j.task.scopeDigest).ok) {
              const authorized = await auto.authorizeCheck({ taskId: j.task.id, digest: j.task.scopeDigest, candidate: j.candidate.sha });
              if (authorized.ok) {
                j.auto = { state: "checking" };
                say(`  Approving automatically once CI and the release check pass on ${j.candidate.sha.slice(0, 7)} (this project's release approval setting)`);
                advance("check");
                break;
              }
              j.auto = { state: "refused", why: authorized.why }; save();
              await auto.giveUp(j.task.id, authorized.why);
              say(`  Not approved automatically: ${authorized.why}. A person approves it.`);
            }
          }
          // Filed while CI still runs: the person is asked now (Alex, 2026-10-29), and told nothing deploys until CI passes.
          // A check that already failed asks nobody (as at the gate): it waits, within the approval's limit, for a rerun
          // or a fix (a push restarts the release for the new commit).
          if (j.ciAhead === true && !await ciWhileRunning("Nothing was deployed or merged", true) && red !== null) {
            await waitFor("approval", `a rerun or a fix of the failed checks on ${j.candidate.sha.slice(0, 7)}`, async () => {
              await watch("dispatch");
              await ciWhileRunning("Nothing was deployed or merged", true);
              return red === null ? true : null;
            }, redAtLimit("Nothing was deployed or merged"));
          }
          // One push, on every entry to this step (a fresh filing or a resumed one): the plane files it once per task and
          // scope digest, so a crash between filing and here is healed by the next run.
          if (isMain) {
            const history = j.main!.history ?? "GitHub check history is incomplete.";
            say(`  ${history}`);
            // Only the PR head was tested. Bind its summary to the release commit the sheet approves.
            await tell(ready => ready.ci({ taskId: j.task.id, candidate: j.candidate.sha, state: "passed", history, failed: [], runs: [] }));
          }
          await tell(ready => ready.asked(j.task.id));
          say(`  The release scope needs your approval: \`toolroll task approve ${j.task.id} --digest ${j.task.scopeDigest}\`, or open the task in the console.`);
          say(`  Or approve it from here: \`toolroll release approve ${isMain ? j.packageVersion : releaseBranchArg(j.branch)}\`.`);
          if (j.ciAhead === true) say(`  ${CI_RUNNING_WORDS}`);
          const approved = await waitFor("approval", `a person to approve task ${j.task.id}`, async () => {
            await watch("dispatch");
            // While asking: a check that failed stops here (nobody approves a red commit), and CI passing ends the card's
            // "still running" note (and lifts a hold an older coordinator placed).
            if (j.ciAhead === true) await ciWhileRunning("Nothing was deployed or merged", true);
            const gate = await adapters.toolroll.gate(j.task.id);
            if (gate.scopeDigest !== j.task.scopeDigest) throw new Stop("scope-changed", `The scope of ${j.task.id} changed after it was filed; the release only runs on the scope it filed.`);
            const owner = ownerApproval(gate, j.task.scopeDigest);
            if (!owner.ok && gate.approval !== null && owner.why !== "the approval is for different scope text") throw new Stop("approval", `Task ${j.task.id} was ${owner.why}; the release needs a person to approve it.`);
            return owner.ok ? owner : null;
          }, redAtLimit("Nothing was deployed or merged"));
          j.approval = { by: approved.by, at: approved.at };
          say(`  approved by ${approved.by}`);
          // The person's yes to release terms opened the release's authority: hold its lease from here on.
          if (rel !== undefined) {
            const view = await rel.authority(j.task.id);
            if (view !== null) { j.authority = { id: view.id, generation: view.generation }; j.landed = view.landed; save(); await hold(); say(`  later test-only commits on #${j.pr} carry this approval (release ${view.id})`); }
          }
          advance("check");
          break;
        }
        case "check": {
          let lastDispatch: string | null = null;
          let settleUntil: number | null = null;
          const checkProbe = async (wakeBy: (time: number) => void) => {
            // Before acting on an old candidate's failure: a moved head restarts the release first.
            await watch("dispatch");
            const gate = await adapters.toolroll.gate(j.task.id);
            await approved(gate);
            const dispatch = gate.dispatch ?? null;
            // task show can read the assignment before the builder finishes and dispatch after.
            // Settlement doesn't change the proof. Read the Full check again before acting.
            const settling = dispatch?.code === "needs-verification" && gate.failed === null && gate.scopeDigest !== null
              && await rel?.settling?.(j.task.id, gate.scopeDigest, gate.result?.run ?? null);
            if (settling) {
              const now = adapters.now().getTime();
              if (settleUntil === null) {
                settleUntil = now + 2 * 60_000;
                const reason = `waiting for the worker to finish saving the release check for ${j.task.id}`;
                say(`  ${reason}`);
                mark("check", "waiting", reason);
              }
              if (now < settleUntil) {
                wakeBy(settleUntil);
                return null;
              }
            }
            const resultRunning = gate.result !== null && (gate.result.check === "running" || gate.result.check === "pending");
            const waitingForRun = settling || (gate.pending === true && gate.result?.check !== "passed") || (gate.failed === null && gate.result === null);
            // A move to running is said once and lifts a waiting mark, whichever signal shows it first: the dispatch
            // code or a running result from task show (a plane that says no dispatch at all stays quiet, as before).
            // A running result is never stopped by dispatch.
            if ((resultRunning && (dispatch !== null || lastDispatch !== null)) || (waitingForRun && dispatch?.code === "running")) {
              if (lastDispatch !== "running") {
                say(`  ${dispatch?.code === "running" ? dispatchReason(dispatch) : `run ${gate.result?.run ?? "?"} is checking ${j.candidate.sha.slice(0, 7)}`}`);
                if (lastDispatch !== null) mark("check", "running");
                lastDispatch = "running";
              }
            } else if (waitingForRun && dispatch !== null) {
              const reason = dispatchReason(dispatch);
              if (dispatchBlocks(dispatch)) {
                if (lastDispatch !== dispatch.code) { say(`  ${reason}`); lastDispatch = dispatch.code; }
                mark("check", "waiting", reason);
                throw new Stop("dispatch-blocked", dispatchBlockedWords({ sha: j.candidate.sha, taskId: j.task.id, dispatch, reason, resume }));
              } else if (lastDispatch !== dispatch.code) {
                say(`  ${reason}`);
                lastDispatch = dispatch.code;
                mark("check", "waiting", reason);
              }
            }
            // A rerun of the same approved commit is on its way: the failure before it is not this release's answer.
            if (gate.pending === true && gate.result?.check !== "passed") return null;
            // A failed Full check: the plane says why (its own records only) and reruns it under the same approval only
            // for confirmed infrastructure; every attempt stays in the evidence. Anything else stops, saying its class.
            if (gate.failed === null && gate.result !== null && gate.result.level === "full" && gate.result.check === "failed" && rel?.recheck !== undefined) {
              const answer = await rel.recheck(j.task.id);
              if (answer.action === "pending") return null;
              if (answer.action === "rerun") {
                say(`  run ${gate.result.run} failed: ${answer.why}. Toolroll confirmed it as its own infrastructure, so the check runs again on ${j.candidate.sha.slice(0, 7)} under the same approval`);
                return null;
              }
              throw new Stop("check-failed", checkFailed({ run: gate.result.run, class: answer.class, why: answer.why }));
            }
            if (gate.failed !== null) throw new Stop("check-failed", isMain ? checkFailed({ run: gate.result?.run ?? 0, class: null, why: `its build failed: ${gate.failed}` }) : `The release build of ${j.task.id} failed: ${gate.failed}. Fix it and release the new commit with --new.`, true);
            if (gate.result === null || gate.result.check === "running" || gate.result.check === "pending") return null;
            // The build records a prepared candidate as a commit of its own (its message names the task): it must hold
            // exactly the candidate's tree, or it isn't the release.
            const head = gate.result.head;
            if (head === null || (head !== j.candidate.sha && await adapters.repo.tree(head) !== await adapters.repo.tree(j.candidate.sha))) {
              throw new Stop("drift", `The release result is for ${head?.slice(0, 7) ?? "no commit"}, which doesn't hold exactly ${j.candidate.sha.slice(0, 7)}'s files.`);
            }
            fullCheck(gate);
            if (gate.result.worktree === null) throw new Stop("worktree", `Run ${gate.result.run} names no checkout to deploy from.`);
            // A pass stands only when no earlier attempt on this commit failed for a reason other than confirmed
            // infrastructure the release reran; what passed only on a retry is said (and an automatic approval refuses it).
            if (rel?.standing !== undefined) {
              const standing = await rel.standing(j.task.id, gate.result.run);
              if (!standing.ok) throw new Stop("check-failed", isMain ? `Run ${gate.result.run} passed on ${j.candidate.sha.slice(0, 7)}, but ${standing.why}. Nothing was deployed, tagged or published: run \`toolroll release ${j.packageVersion} --new\` to check it again.` : `Run ${gate.result.run} passed on ${j.candidate.sha.slice(0, 7)}, but ${standing.why}: approve this commit again with \`toolroll release ${j.branch} --repo ${j.checkout} --new\`, or fix the branch and release the new commit the same way.`);
              if (standing.retried === null) say(`  run ${gate.result.run} passed, but its report can't be read, so whether anything passed only on a retry is unknown`);
              else if (standing.retried.length > 0) say(`  run ${gate.result.run} passed, but only on a retry: ${standing.retried.join(", ")}`);
            }
            // A sandboxed Full check must show that what it skipped passed elsewhere (trusted-release-reports.md H3). The plane
            // answers at once for a check that ran unsandboxed, as Toolroll's own do: nothing there skips for this reason.
            if (rel?.fencedCoverage !== undefined) {
              const covered = await rel.fencedCoverage(j.task.id, gate.result.run, j.candidate.sha);
              if (!covered.ok) throw new Stop("check-failed", `Run ${gate.result.run} passed on ${j.candidate.sha.slice(0, 7)}, but ${covered.why}.`);
              if (covered.covered > 0) say(`  ${covered.covered} cases skipped inside the sandbox passed in this commit's macOS CI`);
            }
            return { run: gate.result.run, receipt: gate.result.receipt, worktree: gate.result.worktree, head };
          };
          const result = await waitFor("check", `the release check of ${j.candidate.sha.slice(0, 7)}`, async wakeBy => {
            try { return await checkProbe(wakeBy); }
            catch (error) {
              // A failed check (or a changed candidate) ends the automatic road: the owner is told, and a person decides.
              // A failed check is told, and stays checkable again on the same commit (a flake); anything else ends the road.
              if (error instanceof Stop && j.auto?.state === "checking" && error.reason === "check-failed" && !error.build) await rel?.auto?.checkFailed(j.task.id, error.message.replace(/\.$/, ""));
              else if (error instanceof Stop && j.auto?.state === "checking" && error.reason !== "approval") await rel?.auto?.giveUp(j.task.id, error.message.replace(/\.$/, ""));
              throw error;
            }
          });
          j.check = result;
          say(`  run ${result.run} passed on ${j.candidate.sha.slice(0, 7)}`);
          if (j.auto?.state === "checking" && !j.authority) {
            // The check ran beside CI (the gate didn't wait): it waits for every pull request check now. A failure ends the
            // automatic road, and the person's road refuses it too (the approval step waits for CI first).
            if (j.ciAhead === true) {
              try { await earlyChecks(adapters, j, (what, probe) => waitFor("gate", what, probe), { nothing: "Nothing was approved", red: ciRed }); await liftCiHold(false, "Nothing was approved"); }
              catch (error) {
                if (error instanceof Stop && error.reason === "ci-failed") { rewindTo("approval", { auto: { state: "refused", why: error.message }, check: null }); await rel?.auto?.giveUp(j.task.id, error.message.replace(/\.$/, "")); }
                throw error;
              }
              j.ciAhead = false; save();
            }
            // The release approval, sealed only now: the plane reads CI on the exact commit itself and proves the check.
            const sealed = rel?.auto === undefined ? { ok: false as const, why: "this plane can't approve releases automatically" }
              : await rel.auto.approve({ taskId: j.task.id, digest: j.task.scopeDigest!, candidate: j.candidate.sha, run: result.run, receipt: result.receipt });
            if (!sealed.ok) await autoRefused(sealed.why);
            else {
              j.auto = { state: "approved", ci: sealed.ci.map(one => one.id) };
              j.approval = { by: `${sealed.by} (automatic)`, at: sealed.at };
              const view = await rel!.authority(j.task.id);
              if (view === null) throw new Stop("release", `The automatic approval of ${j.task.id} opened no release record; a person approves it.`);
              j.authority = { id: view.id, generation: view.generation }; j.landed = view.landed; save();
              await hold();
              say(`  Approved automatically: CI and the release check passed on ${j.candidate.sha.slice(0, 7)}`);
            }
          }
          advance("complete");
          break;
        }
        case "complete": {
          await watch("complete");
          const check = j.check!;
          const gate = await adapters.toolroll.gate(j.task.id);
          await checked(gate, "complete");
          if (gate.completion?.digest !== check.receipt) {
            intend("complete");
            // Toolroll proves the check's build stopped by itself (stop-proof.ts) a short while after it finished: the
            // release waits for that, never for a person to confirm it.
            const done = await waitFor("quiet", "Toolroll to make sure the release check stopped", async () => {
              const tried = await adapters.toolroll.complete(j.task.id, check.receipt);
              return !tried.ok && tried.reason === "stopping" ? null : tried;
            });
            if (!done.ok) throw new Stop("complete", `Couldn't mark task ${j.task.id} complete: ${done.message} Mark that exact result complete in the console, then rerun.`);
          }
          const after = await adapters.toolroll.gate(j.task.id);
          if (after.completion?.digest !== check.receipt) throw new Stop("complete", `Task ${j.task.id} is not marked complete for result ${check.receipt.slice(0, 12)}.`);
          j.completion = { actor: after.completion.actor, at: after.completion.at };
          advance("quiet");
          break;
        }
        case "quiet": {
          await waitFor("quiet", "running work to finish", async () => {
            await watch("complete");
            const busy = await adapters.toolroll.busy();
            return busy.running === 0 ? true : null;
          });
          advance("deploy");
          break;
        }
        case "deploy": {
          const check = j.check!;
          // A release from main resuming an interrupted deploy proves its commit again first: the recovery that finishes
          // it forward is proven by the plane's deploy gate, which takes only a fresh proof.
          if (isMain && j.intents.deploy !== undefined) await mainProof("The interrupted deploy wasn't finished; nothing was tagged or published");
          await recoverDeploy();
          await checked(await adapters.toolroll.gate(j.task.id), "deploy");
          // A deployment that finished but whose answer was lost: the services already run a runtime of this commit.
          let runtime = await served(adapters, builtHead());
          // Already running this candidate (a new generation after a CI failure, or a lost answer): the release still
          // reserves its deploy, so its merge has a deploy to stand on.
          if (runtime !== null && rel !== undefined && j.authority && epoch !== null) {
            const authority = await rel.authority(j.task.id);
            if (authority !== null && authority.state === "open") {
              await personCiBeforeDeploy();
              await watch("deploy");
              // Every deploy reservation, whatever the journal saved: CI must still be green on the exact commit.
              await autoCiHolds("the deploy");
              await nightlyHolds("deploy");
              const reserved = await rel.reserve({ authority: j.authority.id, kind: "deploy", taskId: j.task.id, candidate: j.candidate.sha, epoch });
              if (!reserved.ok) throw new Stop("release", `The deploy couldn't be reserved: ${reserved.why}`);
              if (!await rel.start(reserved.operation, epoch)) throw new Stop("lease", "Another release coordinator took over this release.");
              await rel.finish(reserved.operation, "succeeded", { detail: "the services already run this candidate" }, epoch);
            }
          }
          if (runtime === null) {
            if (isMain) {
              // A release from main: its complete proof, immediately before the deploy (a newer attempt may have failed
              // while the approval waited), recorded for the plane's deploy gates.
              await watch("deploy");
              await mainProof("Nothing was deployed, tagged or published");
            } else {
              // The last moment a moved head restarts; then the deploy reservation freezes the candidate in the store.
              // A person's release: every required check passed on the exact commit, read now (the approval may have
              // come while CI ran). A check that failed stops here, before anything is deployed.
              await personCiBeforeDeploy();
              await watch("deploy");
              await pinned();
              // Every deploy issued, whatever the journal saved (a retry after a rollback included): CI still green.
              await autoCiHolds("the deploy");
            }
            await nightlyHolds("deploy");
            let operation: string | undefined, secret = "";
            if (rel !== undefined && j.authority && epoch !== null) {
              const reserved = await rel.reserve({ authority: j.authority.id, kind: "deploy", taskId: j.task.id, candidate: j.candidate.sha, epoch });
              if (!reserved.ok) throw new Stop("release", `The deploy couldn't be reserved: ${reserved.why}`);
              operation = reserved.operation;
              secret = reserved.secret ?? "";
              j.operations = { ...j.operations, deploy: operation };
              save();
            }
            j.deployAttempt = { stage: join(options.stateDir, "staged-upgrades", `browser-${j.candidate.sha.slice(0, 7)}-${randomUUID()}`) };
            intend("deploy");
            // The issuing fence, immediately before the deploy is spawned (review round 2): lease, epoch and the live
            // release again, in one transaction that marks the operation as issued by this process.
            if (operation !== undefined && !await rel!.start(operation, epoch!)) throw new Stop("lease", "Another release coordinator took over this release; the deploy didn't start.");
            const result = await adapters.toolroll.deploy({ run: check.run, worktree: check.worktree, stage: j.deployAttempt.stage, ...(operation === undefined ? {} : { operation: { id: operation, secret } }) });
            if (operation !== undefined) await rel!.finish(operation, result.ok ? "succeeded" : "failed", { detail: result.ok ? result.runtime : result.message.slice(0, 500) }, epoch!);
            // Work (a chat still answering, say) started after the quiet step: the deployment refused before changing
            // anything, which the plane proves (no deployment running, no pause held, the stage never past a phase that
            // changed nothing). It is waited out and tried again, never told to a person.
            if (!result.ok && result.gate === undefined && result.message.includes("Current work must finish first") && await adapters.toolroll.deploymentIdle(j.deployAttempt.stage)) {
              throw new Stop("deploy-busy", `The deployment of run ${check.run} waited: ${result.message.replace(/\s*The deployment checks once[\s\S]*$/, "")} Nothing was changed.`);
            }
            if (!result.ok) throw deployStop("deploy", `The deployment of run ${check.run} stopped: ${result.message}`, result);
            if (!/[\\/]dist$/.test(result.runtime)) throw new Stop("deploy", `The deployment named ${result.runtime} as its runtime, which is not a dist folder.`);
            runtime = result.runtime;
            // Saved at once: everything after this (relinking, a rerun) uses the runtime the deployer named.
            j.deploy = { runtime, at: adapters.now().toISOString() };
            save();
          }
          const want = runtime;
          await waitFor("deploy", `the console and worker to run the gated commit from ${want}`, async () => (await served(adapters, builtHead())) === want ? true : null);
          j.deploy = { runtime: want, at: j.deploy?.runtime === want ? j.deploy.at : adapters.now().toISOString() };
          j.deployAttempt = null;
          delete j.intents.deploy;
          say(`  the service runs ${j.packageVersion} from ${want}`);
          advance("link");
          break;
        }
        case "link": {
          const runtime = j.deploy!.runtime;
          await autoCiHolds("the CLI names move");
          if (await served(adapters, builtHead()) !== runtime) throw new Stop("drift", `The console and worker no longer run ${runtime}; the CLI names were not moved.`);
          if (j.links === undefined || j.links === null) {
            j.links = await adapters.toolroll.cliLinks();
            intend("link");
          }
          // A relink that fails puts every name back (switchLinks): it is tried again a bounded number of times, each try
          // only while the console and worker still run this runtime, and it counts only once all of them answer it.
          for (let attempt = 1; ; attempt++) {
            if (isMain) await mainApproval();
            try { await adapters.toolroll.switchLinks(j.links, join(runtime, "bin.js"), j.packageVersion); break; }
            catch (error) {
              if (attempt >= RELINK_TRIES) throw new Stop("link", `The CLI names were not moved to ${runtime} after ${RELINK_TRIES} tries (they point where they did): ${(error as Error).message}. The service already runs the new build; nothing else changed.`);
              say(`  the CLI names didn't move to ${runtime} (${(error as Error).message}); they point where they did, and Toolroll tries again`);
              await adapters.sleep(RELINK_PAUSE_MS * attempt);
              if (await served(adapters, builtHead()) !== runtime) throw new Stop("drift", `The console and worker no longer run ${runtime}; the CLI names were not moved.`);
            }
          }
          const everywhere = await deployed(adapters, builtHead());
          if (everywhere !== runtime) throw new Stop("mixed-runtime", `After relinking, the console, worker and both CLI names don't all run ${runtime} at ${j.candidate.sha.slice(0, 7)}.`);
          say(`  toolroll and standing-orders run ${join(runtime, "bin.js")}`);
          if (isMain) {
            // No ci, merge or tree: the release commit is already main's own, its tree in the proof. The release's
            // verified record (trusted-release-reports.md A1): the next release's change list starts here.
            await tell(ready => ready.verified({ taskId: j.task.id, merge: j.candidate.sha }));
            advance("tag");
          } else advance("ci");
          break;
        }
        case "ci": {
          await waitFor("ci", `the pull request checks on ${j.candidate.sha.slice(0, 7)}`, async () => {
            await pinned();
            const verdict = await checkPullRequest(j.candidate.sha, null, autoCap());
            if (verdict.state === "failed") await ciFailedAfterDeploy(`Pull request checks failed on ${j.candidate.sha.slice(0, 7)}: ${verdict.failed.join(", ")}`);
            return verdict.state === "passed" ? true : null;
          });
          j.ci = { checks: [...REQUIRED_PR_CHECKS], at: adapters.now().toISOString() };
          advance("merge");
          break;
        }
        case "merge": {
          const pr = await adapters.github.pullRequest(j.github, j.branch);
          if (pr?.state === "merged" && pr.number === j.pr && pr.mergeCommit !== null) {
            if (pr.head !== j.candidate.sha || pr.base !== "main") throw new Stop("drift", `Merged pull request #${j.pr} does not match the gated commit and base.`);
            if (j.intents.merge === undefined) intend("merge");
            j.merge = { sha: pr.mergeCommit, tree: null };
          } else {
            // After the deploy reservation a moved head, a changed pull request or a stopped release stops it here.
            if (rel !== undefined && j.authority) await identity("merge", false);
            await pinned();
            // A squash merge only reproduces the gated (and CI-tested) tree when main hasn't moved past the branch's base.
            let main: string;
            try { main = await containsMain(adapters, j, "Nothing was merged"); }
            catch (error) {
              if (!(error instanceof Stop) || error.reason !== "base-moved") throw error;
              // Past the deploy: the updated commit isn't what's running, so it starts over, with a person.
              const head = await updateFromMain();
              if (head === null) throw error;
              j.needsApproval = true; save();
              throw new Stop("approval", `${j.branch} was behind main, so it's now at ${head.slice(0, 7)}. Nothing was merged. The new commit needs a person's approval: run \`toolroll release ${j.branch} --repo ${j.checkout} --new\`.`);
            }
            await checkReleaseBranch(adapters.github.main, j.github, j.branch);
            // Every release merges only where GitHub itself refuses a branch behind main.
            await mainProtection(adapters, j, j.auto?.state === "approved", "Nothing was merged");
            // The checks again, at the moment of merging: a rerun that failed since must not merge.
            const verdict = await checkPullRequest(j.candidate.sha, null, autoCap());
            if (verdict.state !== "passed") await ciFailedAfterDeploy(`Pull request checks are no longer all passing on ${j.candidate.sha.slice(0, 7)}: ${(verdict.state === "failed" ? verdict.failed : verdict.waiting).join(", ")}`);
            // GitHub's nightly lane debt (a bounded read), before main's last read so it doesn't widen that window; the
            // reservation below checks the stored debt again in its own transaction.
            await nightlyHolds("merge");
            // Main once more, from GitHub, the last thing before the merge is reserved: moved since the comparison, it
            // stops here (finding 4). GitHub's own up-to-date rule refuses the rest of the window.
            const now = await adapters.github.mainHead(j.github);
            if (now !== main) throw new Stop("base-moved", `The branch is behind main; update it and push. Main moved to ${now.slice(0, 7)} while ${j.branch} was being merged, so what merges wouldn't be the tree CI tested. Nothing was merged: release the updated commit with \`toolroll release ${j.branch} --repo ${j.checkout} --new\`.`);
            let operation: string | undefined;
            if (rel !== undefined && j.authority && epoch !== null) {
              const reserved = await rel.reserve({ authority: j.authority.id, kind: "merge", taskId: j.task.id, candidate: j.candidate.sha, epoch });
              if (!reserved.ok) throw new Stop("release", `The merge couldn't be reserved: ${reserved.why}`);
              operation = reserved.operation;
              j.operations = { ...j.operations, merge: operation };
              save();
            }
            intend("merge");
            const message = landedWords(j.landed ?? []).join("\n");
            // The issuing fence, immediately before gh is spawned (review round 2).
            if (operation !== undefined && !await rel!.start(operation, epoch!)) throw new Stop("lease", "Another release coordinator took over this release; the merge didn't start.");
            let merged: string;
            try { merged = await adapters.github.merge(j.github, j.pr, j.candidate.sha, ...(message === "" ? [] : [message])); }
            catch (error) {
              if (operation !== undefined) await rel!.finish(operation, "unknown", { detail: String((error as Error)?.message ?? error).slice(0, 500) }, epoch!);
              if (!transientNetworkError(error)) throw error;
              // The answer was lost: GitHub's own record decides, never a second merge. Merged from the gated head is the
              // merge; anything else stays unknown for a person (an open pull request doesn't prove the call never lands).
              const truth = await writeTruth("the merge", async () => {
                const pr = await adapters.github.pullRequest(j.github, j.branch);
                return pr?.state === "merged" && pr.number === j.pr && pr.head === j.candidate.sha && pr.base === "main" && pr.mergeCommit !== null ? pr.mergeCommit : null;
              });
              if (truth === null) throw writeUnknown(`merging pull request #${j.pr}`, error);
              if (operation !== undefined) await rel!.finish(operation, "succeeded", { externalRef: truth, detail: "reconciled: GitHub shows it merged from the gated head" }, epoch!);
              merged = truth;
            }
            if (operation !== undefined) await rel!.finish(operation, "succeeded", { externalRef: merged }, epoch!);
            j.merge = { sha: merged, tree: null };
          }
          save();
          // This also runs after discovering a merge whose response was lost. Never delete a reused branch.
          await adapters.repo.deleteBranch(j.branch, j.candidate.sha);
          advance("tree");
          break;
        }
        case "tree": {
          const merge = j.merge!;
          await adapters.repo.sync(j.branch);
          const tree = await adapters.repo.tree(merge.sha);
          merge.tree = tree;
          if (tree !== j.candidate.tree) throw new Stop("tree-mismatch", `Main's merge commit ${merge.sha.slice(0, 7)} has tree ${tree.slice(0, 12)}, not the gated ${j.candidate.tree.slice(0, 12)}: main changed what was checked. Nothing was tagged; the deployed build stays as it is.`);
          // The release's verified record (trusted-release-reports.md A1): the next release's change list starts here.
          await tell(ready => ready.verified({ taskId: j.task.id, merge: merge.sha }));
          advance("tag");
          break;
        }
        case "tag": {
          const merge = j.merge!;
          await publishHold();
          const at = await adapters.github.tag(j.github, j.tag);
          if (at !== null && at !== merge.sha) throw new Stop("conflict", `${j.tag} already points at ${at.slice(0, 7)}, not the merge ${merge.sha.slice(0, 7)}.`);
          if (at === null) {
            // A release from main: its complete proof again, immediately before the tag (publish.yml proves it once more).
            if (isMain) await mainProof("It runs here; nothing was tagged or published");
            else await autoCiHolds("the tag");
            await nightlyHolds("tag");
            if (isMain) await mainApproval();
            intend("tag");
            try { await adapters.github.createTag(j.github, j.tag, merge.sha); }
            catch (error) {
              if (!transientNetworkError(error)) throw error;
              // A lost answer: the tag as GitHub has it decides, never a second tag push.
              if (await writeTruth("the tag", async () => (await adapters.github.tag(j.github, j.tag)) === merge.sha ? true : null) === null) throw writeUnknown(`creating ${j.tag}`, error);
            }
          }
          j.tagged = { sha: merge.sha };
          advance("publish");
          break;
        }
        case "publish": {
          await publishHold();
          if (j.intents.publish === undefined) intend("publish");
          await waitFor("publish", `npm, the GitHub release and the tag's checks for ${j.tag}`, async () => {
            if (await adapters.github.tag(j.github, j.tag) !== j.tagged!.sha) throw new Stop("conflict", `${j.tag} no longer points at the verified merge commit. Homebrew was not updated.`);
            const verdict = tagChecksVerdict(await adapters.github.checks(j.github, j.tagged!.sha, { tag: j.tag }));
            if (verdict.state === "failed") throw new Stop("publish-failed", `The release tag's checks failed: ${verdict.failed.join(", ")}. Homebrew was not updated.`);
            if (verdict.state === "pending") return null;
            return await adapters.registry.published(j.packageName, j.packageVersion) && await adapters.github.release(j.github, j.tag) ? true : null;
          });
          j.published = { at: adapters.now().toISOString() };
          advance("homebrew");
          break;
        }
        case "homebrew": {
          await publishHold();
          // Homebrew is finished apart from publication (pipeline-speed.md, P1): npm and the GitHub release are verified,
          // so the release is published. This run proposes the tap's change and reads its checks once; only a run that
          // resumes to finish Homebrew waits for them. Pending or failed, the state is kept and the run ends published.
          const progress = await homebrewPass(finishingHomebrew);
          j.homebrew = { pr: j.homebrew?.pr ?? null, head: j.homebrew?.head ?? null, merged: progress.state === "current" && j.homebrew?.head != null ? true : j.homebrew?.merged ?? false, state: progress.state, why: progress.why };
          save();
          if (progress.state === "pending" || progress.state === "failed") { homebrewLeft = { state: progress.state, why: progress.why }; mark("homebrew", progress.state === "failed" ? "failed" : "waiting", progress.why); break; }
          advance("done");
          break;
        }
      }
      } catch (error) {
        if (!(error instanceof Restart)) throw error;
        await restart(error.head, error.updated);
      }
    }
    const left = homebrewLeft as { state: "pending" | "failed"; why: string | null } | null;
    if (left === null && isMain) say(`Released ${j.tag} from main at ${j.candidate.sha.slice(0, 7)}: deployed here, tagged, published and ${j.homebrew?.state === "superseded" ? `left Homebrew as it is (${j.homebrew.why ?? "the tap names a newer version"})` : "on Homebrew"}.`);
    else if (left === null) say(`Released ${j.tag}: deployed, merged as ${j.merge!.sha.slice(0, 7)}, tagged, published and ${j.homebrew?.state === "superseded" ? `left Homebrew as it is (${j.homebrew.why ?? "the tap names a newer version"})` : "on Homebrew"}.`);
    else say(`Published ${j.tag} (deployed, merged as ${j.merge!.sha.slice(0, 7)}, tagged, on npm and GitHub); Homebrew ${left.state}${left.why === null ? "" : `: ${left.why}`}. Finish it with \`${resume}\`.`);
    // The automatic road's note, once: when this run published (a run that only finishes Homebrew already said it).
    if (j.auto?.state === "approved" && !finishingHomebrew) { try { await rel?.auto?.released(j.task.id, j.tag); } catch { /* the release is done; the note is best effort */ } }
    for (const line of landedWords(j.landed ?? [])) say(line);
    return { ok: true, journal: j, file };
  } catch (error) {
    // Typed, so the supervisor knows what it may run again (release-stops.ts): Toolroll's own git still holding the
    // checkout, and GitHub not answering a read at a step boundary. A write's lost answer was turned into its own stop
    // where it happened (writeUnknown); anything else unnamed is a person's.
    const stop = error instanceof Stop ? error
      : error instanceof CheckoutBusy ? new Stop("checkout-busy", `Toolroll's own git on ${options.checkout} was still busy (another of its git commands is still running). Nothing was changed.`)
      : transientNetworkError(error) ? new Stop("network", `GitHub didn't answer a read (${networkWords(error)}).`)
      : new Stop("error", String((error as Error)?.message ?? error));
    if (journal !== null) {
      journal.stopped = { step: journal.step, reason: stop.reason, message: stop.message, at: adapters.now().toISOString(), ...(stop.waited === null ? {} : { waited: stop.waited }) };
      try { save(); } catch { /* the stop is still reported */ }
      if (stop.reason !== "dispatch-blocked") mark(journal.step, "failed", stop.message);
      // A person's release that stops tells them (trusted-release-reports.md A5); the automatic road keeps its own notices.
      const ready = adapters.release?.ready;
      if (ready !== undefined && journal.auto?.state !== "checking" && journal.auto?.state !== "approved") {
        try { await ready.stopped({ taskId: journal.task.id, step: journal.step, reason: stop.reason, message: stop.message }); } catch { /* best effort */ }
      }
    }
    return { ok: false, reason: stop.reason, message: stop.message, step: journal?.step ?? step, journal, file, resume, ...(stop.waited === null ? {} : { waited: stop.waited }) };
  }
}

/** Every Toolroll service and CLI on this computer runs one runtime, or nothing is released. */
async function oneRuntime(adapters: ReleaseAdapters): Promise<void> {
  const installed = await adapters.toolroll.installed();
  const runtimes = new Set([...installed.services, ...installed.clis.map(one => one.runtime ?? "(not linked)")]);
  if (installed.services.length === 0 || runtimes.size !== 1) throw new Stop("mixed-runtime", mixedRuntimeWords(installed));
}

/** The branch command can merge a version PR itself. Check its history before filing and again before merging. */
async function checkReleaseBranch(main: MainAdapter | undefined, repo: string, branch: string): Promise<void> {
  const version = /^release-(\d+\.\d+\.\d+)$/.exec(branch)?.[1];
  if (main !== undefined && version !== undefined && (await main.pull(repo, version)).kind === "used") throw new Stop("version", usedReleaseBranch(version));
}

/** The first run: everything checked before anything changes. */
async function begin(options: ReleaseOptions, adapters: ReleaseAdapters, now: Date): Promise<ReleaseJournal> {
  const { branch, checkout } = options;
  if (["main", "master"].includes(branch)) throw new Stop("usage", "Release a branch with an open pull request, not main.");
  await oneRuntime(adapters);
  const github = await adapters.repo.github();
  // The checkout's own Git settings are judged first (sync refuses a poisoned one); only then is anything asked for it.
  await adapters.repo.sync(branch);
  await checkReleaseBranch(adapters.github.main, github, branch);
  const sha = await adapters.repo.remoteHead(branch);
  if (sha === null) throw new Stop("no-branch", `${branch} is not on ${github}: push it first.`);
  const pr = await adapters.github.pullRequest(github, branch);
  if (pr === null || pr.state !== "open") throw new Stop("no-pull-request", `${branch} has no open pull request: open one first.`);
  if (pr.head !== sha) throw new Stop("drift", `Pull request #${pr.number} is at ${pr.head.slice(0, 7)}, the branch at ${sha.slice(0, 7)}.`);
  if (pr.base !== "main") throw new Stop("base", `Pull request #${pr.number} merges into ${pr.base}, not main.`);
  const manifest = await adapters.repo.fileAt(sha, "package.json");
  const pkg = manifest === null ? null : JSON.parse(manifest) as { name?: unknown; version?: unknown };
  if (typeof pkg?.name !== "string" || typeof pkg.version !== "string") throw new Stop("version", `package.json at ${sha.slice(0, 7)} names no package version.`);
  const tag = `v${pkg.version}`;
  if (!changelogHas(await adapters.repo.fileAt(sha, "CHANGELOG.md") ?? "", pkg.version)) throw new Stop("changelog", `CHANGELOG.md at ${sha.slice(0, 7)} has no "## ${pkg.version}" entry; the lead writes it before the release.`);
  if (await adapters.github.tag(github, tag) !== null) throw new Stop("version", `${tag} already exists: bump the version first.`);
  if (await adapters.registry.published(pkg.name, pkg.version)) throw new Stop("version", `${pkg.name}@${pkg.version} is already on npm: bump the version first.`);
  const tree = await adapters.repo.tree(sha);
  const at = now.toISOString();
  adapters.say(`Releasing ${pkg.name} ${pkg.version}: ${branch} at ${sha.slice(0, 7)}, pull request #${pr.number}.`);
  return {
    version: 1, id: randomUUID(), github, checkout, branch, candidate: { sha, tree }, packageName: pkg.name, packageVersion: pkg.version, tag, pr: pr.number,
    step: "gate", task: { id: gateTaskId(pkg.version, sha), scopeDigest: null }, approval: null, check: null, completion: null, deploy: null, ci: null,
    merge: null, tagged: null, published: null, homebrew: null, intents: {}, stopped: null, createdAt: at, updatedAt: at,
  };
}

/** Why a version can't be released from a commit, what hasn't happened, and the one way on (release-from-main.md). */
function mainProofWords(version: string, short: string, why: string, nothing: string): string {
  return `${version} can't be released from ${short}: ${why.replace(/\.$/, "")}. ${nothing}. Merge a release pull request for ${version} (\`toolroll release prepare ${version}\`), then run \`toolroll release ${version}\`.`;
}

/** The release task's goal for a release from main: what a person approves (release-from-main.md, Words). */
function mainGoalWords(j: Pick<ReleaseJournal, "packageName" | "packageVersion" | "candidate" | "pr" | "tag" | "full" | "main">): string {
  const check = j.full === true
    ? "runs the full release check on this Mac (about 40 minutes)"
    : "runs the deploy check on this Mac: it builds it, upgrades a copy of your database and starts it against that copy (about 4 minutes)";
  return `Release ${j.packageName} ${j.packageVersion} from main at ${j.candidate.sha} (pull request #${j.pr}). GitHub tested this tree at ${j.main?.head ?? "unknown"}. ${j.main?.history ?? "GitHub check history is incomplete."} After your approval Toolroll ${check}, then deploys it here, tags ${j.tag} and publishes to npm and Homebrew. ${j.full === true ? "The check runs this commit's code with full access to this computer." : "The deploy check's own scripts run this commit's code with this project's check access (for Toolroll, full access to this computer); its build, the upgraded copy and the console run fenced: no network but their own loopback port, nothing written outside a throwaway folder."}`;
}

/** A person's pass can include earlier failures. Keep every failure in the journal and fit the
 * summary in the CI ledger's 300 characters, including its JSON envelope (request-writer.ts). */
async function mainHistory(github: ReleaseAdapters["github"], repo: string, head: string, runs: readonly CheckRun[],
  observed: CheckFailure[], previous: CheckFailure[] = []) {
  // A partial read on resume cannot erase a failure this journal has already seen.
  const ids = new Set(observed.map(one => one.id));
  const failures = [...observed, ...previous.filter(one => !ids.has(one.id))];
  let complete = false;
  try { complete = failures.length === observed.length && await github.complete?.(repo, head) === true && runs.every(run => run.status === "completed"); }
  catch { /* An unreadable history is disclosed, never a reason to refuse a person's release. */ }
  const current = [...standingChecks(runs)];
  const counts = new Map<string, { first: number; count: number }>();
  for (const failure of failures) {
    const group = counts.get(failure.name);
    if (group) group.count++;
    else counts.set(failure.name, { first: failure.id, count: 1 });
  }
  const status = `GitHub checks passed on ${head.slice(0, 7)}.`;
  let history = complete ? status : `Check history is incomplete. ${status}`;
  let remaining = failures.length;
  for (const [job, { first, count }] of counts) {
    // A newer workflow may have dropped or renamed this job.
    const earlier = runs.find(run => run.id === first);
    const passed = earlier !== undefined && current.some(run => run.name === job && run.app === earlier.app
      && run.suite === earlier.suite && run.conclusion === "success" && run.id! > first);
    const name = cleanTerminalLine(job).replace(/\s+/gu, " ").trim() || "A check";
    const line = `${name} failed ${count === 1 ? "once" : count + " times"}${passed ? ", then passed on a re-run" : ""}.`;
    const next = `${history} ${line}`;
    // Reserve space for the count of any attempts that don't fit. Count JSON escapes too.
    if (JSON.stringify(next).length > 145) break;
    history = next;
    remaining -= count;
  }
  if (remaining) history += ` ${remaining}${remaining === failures.length ? " earlier" : " more"} failed attempt${remaining === 1 ? "" : "s"}.`;
  return { failures, complete, history };
}

/** The first run of a release from main: the release commit found and proven before anything changes. */
async function beginMain(options: ReleaseOptions, adapters: ReleaseAdapters, now: Date, noteIosBuild: (head: string) => void): Promise<ReleaseJournal> {
  const version = options.version!;
  const { checkout } = options;
  if (!VERSION_PATTERN.test(version)) throw new Stop("usage", `${version} isn't a version: \`toolroll release <major.minor.patch>\`.`);
  const main = adapters.github.main;
  if (main === undefined) throw new Stop("usage", "This build of Toolroll can't release from main.");
  await oneRuntime(adapters);
  const github = await adapters.repo.github();
  const nothing = "Nothing was checked, deployed, tagged or published";
  const pull = await main.pull(github, version);
  if (pull.kind === "used") throw new Stop("version", usedReleaseBranch(version));
  if (pull.kind === "none") throw new Stop("no-release-commit", mainProofWords(version, "main", `no pull request from ${releaseBranchFor(version)} has merged into main`, nothing));
  if (pull.kind === "open") throw new Stop("not-merged", `Releases now go from main. Merge #${pull.pr} like any pull request once its checks pass, then run \`toolroll release ${version}\`.`);
  const short = pull.sha.slice(0, 7);
  const proven = await main.prove(github, pull.sha);
  if (!proven.ok) throw new Stop("proof", mainProofWords(version, short, proven.why, nothing));
  if (proven.sha !== pull.sha || proven.pr !== pull.pr) throw new Stop("proof", mainProofWords(version, short, `the proof names pull request #${proven.pr} at ${proven.sha.slice(0, 7)}`, nothing));
  if (proven.branch !== releaseBranchFor(version)) throw new Stop("proof", mainProofWords(version, short, `pull request #${proven.pr} came from ${proven.branch}, not ${releaseBranchFor(version)}`, nothing));
  const placed = await main.firstParent(github, pull.sha);
  if (!placed.ok) throw new Stop("proof", mainProofWords(version, short, `it isn't on main's history (${placed.why})`, nothing));
  // Every other check GitHub reported on the tested head (node 26 · SQLite, say) passing too, judged as a person's
  // release judges them.
  const runs = await adapters.github.checks(github, proven.head);
  const verdict = await releaseChecks(adapters.github, github, proven.pr, proven.head, proven.sha, { runs });
  if (verdict.state !== "passed") throw new Stop("ci-failed", mainProofWords(version, short, `the checks on pull request #${proven.pr}'s head ${proven.head.slice(0, 7)} aren't all passing: ${(verdict.state === "failed" ? verdict.failed : verdict.waiting).join(", ")}`, nothing));
  // The checkout reads the release commit's own files (fetched from the recorded remote, read through hardened Git).
  await adapters.repo.sync(releaseBranchFor(version));
  if (await adapters.repo.tree(pull.sha) !== proven.tree) throw new Stop("proof", mainProofWords(version, short, "this checkout's copy of it doesn't have the tree GitHub proved", nothing));
  const manifest = await adapters.repo.fileAt(pull.sha, "package.json");
  let pkg: { name?: unknown; version?: unknown } | null = null;
  try { pkg = manifest === null ? null : JSON.parse(manifest) as { name?: unknown; version?: unknown }; } catch { pkg = null; }
  if (typeof pkg?.name !== "string" || pkg.version !== version) throw new Stop("version", mainProofWords(version, short, `its package.json names ${typeof pkg?.version === "string" ? pkg.version : "no version"}`, nothing));
  if (!changelogHas(await adapters.repo.fileAt(pull.sha, "CHANGELOG.md") ?? "", version)) throw new Stop("changelog", mainProofWords(version, short, `its CHANGELOG.md has no "## ${version}" entry`, nothing));
  const tag = `v${version}`;
  if (await adapters.github.tag(github, tag) !== null) throw new Stop("version", `${tag} already exists. ${nothing}.`);
  if (await adapters.registry.published(pkg.name, version)) throw new Stop("version", `${pkg.name}@${version} is already on npm. ${nothing}.`);
  // What changed in CI's own rules, the build or the test harness since the previous release (shown, never forcing).
  const previous = previousVersion(version);
  const changed = previous === null || main.changedSince === undefined ? null : await main.changedSince(github, `v${previous}`, pull.sha);
  const harness = changed === null ? null : harnessChanges(changed.filter(path => path !== "package.json" && path !== "package-lock.json" && path !== "CHANGELOG.md"));
  const at = now.toISOString();
  adapters.say(`Releasing ${pkg.name} ${version} from main at ${short} (pull request #${proven.pr}).`);
  if (verdict.iosBuildSkipped) noteIosBuild(proven.head);
  if (harness !== null && harness.length > 0 && options.full !== true) {
    adapters.say(`  CI's own rules, the build or the test harness changed since ${previous} (${harness.slice(0, 5).join(", ")}${harness.length > 5 ? `, and ${harness.length - 5} more` : ""}). \`toolroll release ${version} --full --new\` runs the full check on this Mac first, about 40 minutes.`);
  }
  if (placed.after.length > 0) adapters.say(`  ${placed.after.length} later commit${placed.after.length === 1 ? "" : "s"} on main go${placed.after.length === 1 ? "es" : ""} in the next release.`);
  return {
    version: 1, id: randomUUID(), github, checkout, branch: proven.branch, candidate: { sha: pull.sha, tree: proven.tree }, packageName: pkg.name, packageVersion: version, tag, pr: proven.pr,
    step: "gate", task: { id: gateTaskId(version, pull.sha), scopeDigest: null }, approval: null, check: null, completion: null, deploy: null, ci: null,
    // The release commit is main's own squash commit: what tag and publication name.
    merge: { sha: pull.sha, tree: proven.tree }, tagged: null, published: null, homebrew: null, intents: {}, stopped: null, createdAt: at, updatedAt: at,
    mode: "main", ...(options.full === true ? { full: true } : {}),
    main: { head: proven.head, branch: proven.branch, previousTag: previous === null ? null : `v${previous}`, harness, after: placed.after,
      ...await mainHistory(adapters.github, github, proven.head, runs, verdict.failures) },
  };
}

/** The release before `version` by number (0.9.118 → 0.9.117), or null for a .0 (its predecessor isn't derivable). */
function previousVersion(version: string): string | null {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (match === null || Number(match[3]) === 0) return null;
  return `${match[1]}.${match[2]}.${Number(match[3]) - 1}`;
}

/** A deployment stop; when it left an update pause before the swap, the guided way to lift it. */
function deployStop(reason: StopReason, message: string, stop: DeployStop): Stop {
  if (stop.gate === undefined) return new Stop(reason, message);
  return new Stop("gate-held", `${message} New work is still paused by update ${stop.gate.id} (its journal stopped at ${stop.gate.phase}, before the swap). Check and lift that pause with \`toolroll release --release-gate ${stop.gate.id}\`, then rerun.`);
}

/** The one runtime the launchd services run, when it records the gated commit; otherwise null. */
async function served(adapters: ReleaseAdapters, candidate: string): Promise<string | null> {
  const installed = await adapters.toolroll.installed();
  const runtimes = new Set(installed.services);
  if (runtimes.size !== 1) return null;
  const [runtime] = runtimes;
  return runtime !== undefined && await adapters.toolroll.runtimeCommit(runtime) === candidate ? runtime : null;
}

/** The one runtime the services and both CLI names run, when it records the gated commit; otherwise null. */
async function deployed(adapters: ReleaseAdapters, candidate: string): Promise<string | null> {
  const installed = await adapters.toolroll.installed();
  const runtimes = new Set([...installed.services, ...installed.clis.map(one => one.runtime ?? "")]);
  if (installed.services.length === 0 || installed.clis.length < 2 || runtimes.size !== 1) return null;
  const [runtime] = runtimes;
  return runtime !== undefined && runtime !== "" && await adapters.toolroll.runtimeCommit(runtime) === candidate ? runtime : null;
}

/**
 * The gate's look at the pull request's required checks on the exact commit, before anything is filed or anyone is
 * asked to approve (#237): a required check that failed or was cancelled stops here; checks not started or still
 * running are named, and the gate waits for them; ones that never finish within the gate's limit stop here too. GitHub
 * not answering is waited out the same way, never taken for a pass. The ci step still checks again before merging.
 */
/**
 * The branch must contain main's head as GitHub's API answers now: CI tests the pull request's head commit,
 * so only a branch that already holds main merges into exactly the tested tree. Refused in plain words otherwise.
 */
async function containsMain(adapters: ReleaseAdapters, j: ReleaseJournal, nothing: string): Promise<string> {
  // GitHub's own answers (eval-harness review 1, finding 4): main's head and the comparison are read from its API by
  // this coordinator, never from refs/remotes/origin/main in a checkout a build can write. The checkout is still synced
  // for what the gate reads from it later.
  await adapters.repo.sync(j.branch);
  const main = await adapters.github.mainHead(j.github);
  if (!/^[0-9a-f]{40}$/.test(main)) throw new Stop("base-moved", `GitHub named no commit for main. ${nothing}.`);
  if (await adapters.github.contains(j.github, j.candidate.sha, main)) return main;
  throw new Stop("base-moved", `The branch is behind main; update it and push. ${j.branch} at ${j.candidate.sha.slice(0, 7)} doesn't contain main's head ${main.slice(0, 7)}, so what merges wouldn't be the tree CI tested. ${nothing}: release the updated commit with \`toolroll release ${j.branch} --repo ${j.checkout} --new\`.`);
}

/**
 * GitHub must refuse a branch behind main for every release (eval-harness review 1, finding 4). A person's approval
 * cannot make the final main read and merge atomic, so absent or unreadable protection stops that release too.
 */
async function mainProtection(adapters: ReleaseAdapters, j: ReleaseJournal, auto: boolean, nothing: string): Promise<void> {
  let protection: MainProtection | null, unread: string | null = null;
  // Couldn't read (after the adapter's network retries) is its own stop, never "doesn't hold" and never "holds".
  try { protection = await adapters.github.upToDateRequired(j.github); } catch (error) { protection = null; unread = String((error as Error)?.message ?? error).slice(0, 400); }
  // The git lanes main's protection doesn't name yet are said, never refused (PROTECTION_REPORT_ONLY_CHECKS).
  if (protection !== null && protection.notYetRequired.length > 0) adapters.say(`  Note: main's protection doesn't require ${protection.notYetRequired.join(", ")} yet; add ${protection.notYetRequired.length === 1 ? "it" : "them"} to its required checks.`);
  if (protection?.effective === true) return;
  if (protection === null) {
    throw new Stop("github-unreadable", `Couldn't read GitHub's branch protection for main${unread === null ? "" : ` (${unread.replace(/^couldn't read GitHub's branch protection for main: /, "")})`}, so this release can't merge${auto ? " automatically" : ""}. ${nothing}. Run the release again once GitHub answers.`);
  }
  throw new Stop("base-unprotected", `main's protection doesn't hold: ${protection.missing.join("; ")}, so this release can't merge${auto ? " automatically" : ""}. ${nothing}. Restore effective main protection and try again.`);
}

/**
 * Wait for every required pull request check on the candidate to pass; stop on one that failed. `pendingIsEnough` (the
 * automatic road's gate, pipeline-speed.md D2): checks still running are no reason to wait — returns false then, true
 * once they all passed. `nothing` says what hasn't happened yet when a check failed.
 */
async function earlyChecks(adapters: ReleaseAdapters, j: ReleaseJournal, wait: <T>(what: string, probe: () => Promise<T | null>) => Promise<T>,
  options: { pendingIsEnough?: boolean; nothing?: string; seen?: (runs: readonly CheckRun[], verdict: { state: "passed" | "pending" | "failed"; failed?: readonly string[] }) => Promise<void>;
    /** A required check failed: the release keeps waiting within the limit, and this decides what to do meanwhile
     * (runRelease's ciRed). Absent: a failed check stops at once, as before. */
    red?: (runs: readonly CheckRun[], verdict: { failed: string[]; attempts?: CheckRun[] }) => Promise<void> } = {}): Promise<boolean> {
  const nothing = options.nothing ?? "Nothing was filed or sent for approval";
  const sha = j.candidate.sha.slice(0, 7);
  const required: readonly string[] = REQUIRED_PR_CHECKS;
  let named = "", unread = false, failing: string[] | null = null;
  try {
    return await wait(`the pull request checks on ${sha}`, async () => {
      let runs: CheckRun[];
      try { runs = await adapters.github.checks(j.github, j.candidate.sha); }
      catch (error) {
        if (!unread) adapters.say(`  Couldn't read the pull request checks on ${sha} (${(error as Error)?.message ?? error}); trying again.`);
        unread = true;
        return null;
      }
      // Required checks only here. None can use the Mac skip exception.
      const verdict = prChecksVerdict(runs.filter(run => required.includes(run.name)), j.candidate.sha, required, { workflow: REQUIRED_PR_CHECKS_WORKFLOW });
      await options.seen?.(runs, verdict);
      failing = verdict.state === "failed" ? verdict.failed : null;
      if (verdict.state === "failed" && options.red !== undefined) { await options.red(runs, verdict); return null; }
      if (verdict.state === "failed") {
        throw new Stop("ci-failed", `Pull request checks already failed on ${sha}: ${verdict.failed.join(", ")}. ${nothing}. Fix the branch, then release the new commit with \`toolroll release ${j.branch} --repo ${j.checkout} --new\` (or rerun the failed job on GitHub and run this command again).`);
      }
      if (verdict.state === "passed") return true;
      if (options.pendingIsEnough === true) return false;
      const now = verdict.waiting.join(", ");
      if (now !== named) { adapters.say(`  Pull request checks on ${sha} not finished yet: ${now}.`); named = now; }
      return null;
    });
  } catch (error) {
    if (!(error instanceof Stop) || error.reason !== "timeout") throw error;
    // Still red at the limit: a person reruns the job on GitHub or pushes a fix; never run again by itself.
    const stillRed = failing as string[] | null;
    if (stillRed !== null) throw new Stop("ci-failed", `Pull request checks failed on ${sha}: ${stillRed.join(", ")}. ${nothing}. Rerun the failed job on GitHub or push a fix, then run this command again.`);
    throw new Stop("ci-missing", `Pull request checks on ${sha} didn't all finish in time${named === "" ? (unread ? " (GitHub didn't answer)" : "") : `: ${named}`}. ${nothing}. Start or rerun them on GitHub, then run this command again.`);
  }
}

/** A probe's failure that is only the network to GitHub failing for now (release-net.ts transientFailure: a timeout, a
 * connection or name failure, a 5xx, an answer cut short, a secondary rate limit), never a decision (a Stop), a
 * definitive answer or another error. */
export function transientNetworkError(error: unknown): boolean {
  if (error instanceof Stop || error instanceof Restart) return false;
  return transientFailure(String((error as Error)?.message ?? error)) !== null;
}

/** The part of a network failure worth saying: its matching phrase. */
function networkWords(error: unknown): string {
  return transientFailure(String((error as Error)?.message ?? error))?.words ?? "a network failure";
}

function standingChecks(valid: readonly CheckRun[]): Set<CheckRun> {
  // Supersession by trusted workflow identity (GitHub's workflow-run API, read by the adapter): a newer run of the same
  // workflow on this commit replaces the older ones — its jobs are the current ones. A suite whose workflow isn't known
  // is its own workflow (nothing supersedes it), and another app's suites stand on their own.
  const workflowOf = (run: CheckRun): string => run.app === "github-actions" && typeof run.workflow === "number" ? `w:${run.workflow}` : `s:${run.app ?? ""}:${run.suite ?? ""}`;
  const current = new Map<string, number | null>();
  for (const run of valid) { const key = workflowOf(run), suite = run.suite ?? null; const was = current.get(key); if (was === undefined || (suite !== null && (was === null || suite > was))) current.set(key, suite); }
  // Jobs: a workflow and a name, every attempt in every suite of it; judged by the latest attempt in the current suite.
  const groups = new Map<string, CheckRun[]>();
  for (const run of valid) { const key = JSON.stringify([workflowOf(run), run.name]); groups.set(key, [...(groups.get(key) ?? []), run]); }
  // The attempt each current job stands on (its latest in the current run); every other attempt on the commit is
  // history, whatever its job is called now.
  const standing = new Set<CheckRun>();
  for (const attempts of groups.values()) {
    const ordered = [...attempts].sort((a, b) => a.id! - b.id!);
    const now = current.get(workflowOf(ordered[0]!)) ?? null;
    const live = ordered.filter(one => (one.suite ?? null) === now);
    // A job only an older run had (the newer run no longer has it, or calls it something else) doesn't stand for a
    // required check; its failures are still history below.
    if (live.length === 0) continue;
    standing.add(live.at(-1)!);
  }
  return standing;
}

function macSkip(run: CheckRun): boolean {
  return run.status === "completed" && run.conclusion === "skipped" && RELEASE_FILE_SKIPS.includes(run.name)
    && run.app === "github-actions" && workflowIs(run.workflowPath, CI_WORKFLOW)
    && Number.isSafeInteger(run.suite) && (run.suite ?? 0) > 0 && Number.isSafeInteger(run.workflow) && (run.workflow ?? 0) > 0;
}

function sameMacRun(skip: CheckRun, join: CheckRun): boolean {
  return join.app === "github-actions" && workflowIs(join.workflowPath, CI_WORKFLOW)
    && join.suite === skip.suite && join.workflow === skip.workflow && join.head === skip.head;
}

/** Only read the diff for a current skip after its own join passes. */
export function needsReleaseFiles(runs: readonly CheckRun[]): boolean {
  if (!runs.some(macSkip)) return false;
  const standing = [...standingChecks(runs)];
  const joins = standing.filter(run => run.name === MAC_JOIN);
  const join = joins[0];
  return joins.length === 1 && join?.status === "completed" && join.conclusion === "success"
    && standing.some(run => macSkip(run) && sameMacRun(run, join));
}

type ReleaseCheckOptions = { auto?: true; runs?: readonly CheckRun[] };

/** All full PR verdicts use the same proof, read afresh at this boundary. No proof survives in a journal. */
async function releaseChecks(github: ReleaseAdapters["github"], repo: string, pr: number, head: string, merge: string | null,
  options: ReleaseCheckOptions = {}) {
  const runs = options.runs ?? await github.checks(repo, head);
  let releaseFiles: ReleaseFilesProof | undefined;
  if (needsReleaseFiles(runs) && github.releaseFiles !== undefined) {
    try {
      releaseFiles = await github.releaseFiles(repo, pr, head, merge);
      if (releaseFiles.only && releaseFiles.pr !== pr) releaseFiles = { only: false, why: `Check the base and head of pull request #${pr}` };
    } catch {
      releaseFiles = { only: false, why: `Couldn't read pull request #${pr}'s changes. Check GitHub access and retry` };
    }
  }
  return prChecksVerdict(runs, head, REQUIRED_PR_CHECKS, { ...(options.auto ? { auto: true } : {}), workflow: REQUIRED_PR_CHECKS_WORKFLOW, releaseFiles });
}

/**
 * The pull request's checks on exactly `head`, every attempt (the adapter asks GitHub for all of them, filter=all):
 * each reported attempt must be filed under `head` with a check-run id; a required check counts only from GitHub
 * Actions (an app that names a check alike can't stand in for it); attempts are grouped by the job they belong to — the
 * app, its check suite (a workflow run, whose re-runs stay in it) and the name — and every group is judged by its
 * latest attempt; every required check needs a group. With `auto` (an automatic approval), every other failed attempt on
 * the commit — an earlier attempt, or a job a newer run renamed or dropped — must be one GitHub's own job record shows ending before any workflow step ran (`beforeTests`: confirmed
 * infrastructure), and at most INFRA_RERUNS_PER_CANDIDATE of them on the commit; any other earlier failure — a test,
 * a typecheck, or one nothing explains — fails the verdict, so a person decides. The failures it tolerated are returned.
 */
export function prChecksVerdict(runs: readonly CheckRun[], head: string, required: readonly string[], options: { auto?: true; releaseFiles?: ReleaseFilesProof | undefined; workflow?: string | Readonly<Record<string, string>> } = {}):
  { state: "passed"; failures: CheckFailure[]; iosBuildSkipped?: true } | { state: "pending"; waiting: string[] } | { state: "failed"; failed: string[];
    /** Every failure, when each is a current job's latest attempt that concluded unsuccessfully (that attempt, so a
     * caller can read GitHub's job record of it); absent when any failure is something else (a binding, a workflow, a
     * skip, a history rule), which no rerun answers. */
    attempts?: CheckRun[] } {
  const failed: string[] = [], waiting: string[] = [], failures: CheckFailure[] = [];
  const failedAttempts: CheckRun[] = [];
  const valid: CheckRun[] = [];
  for (const run of runs) {
    const advisory = Object.hasOwn(ADVISORY_PR_CHECKS, run.name) ? ADVISORY_PR_CHECKS[run.name] : undefined;
    if (advisory !== undefined && !required.includes(run.name) && run.app === "github-actions" && workflowIs(run.workflowPath, advisory)) continue;
    if (run.head !== head) { failed.push(`${run.name} (reported for ${run.head == null ? "no commit" : run.head.slice(0, 7)}, not ${head.slice(0, 7)})`); continue; }
    if (typeof run.id !== "number" || !Number.isSafeInteger(run.id) || run.id <= 0) { failed.push(`${run.name} (no check run id)`); continue; }
    if (required.includes(run.name) && run.app !== "github-actions") { failed.push(`${run.name} (reported by ${run.app ?? "an unknown app"}, not GitHub Actions)`); continue; }
    // A required name counts only from the workflow that defines it: a job of the same name in another workflow (or
    // one whose workflow GitHub doesn't name) fails the verdict rather than stand in for it.
    if (options.workflow !== undefined && required.includes(run.name)) {
      const want = typeof options.workflow === "string" ? options.workflow : options.workflow[run.name];
      if (want === undefined || !workflowIs(run.workflowPath, want)) {
        failed.push(`${run.name} (from ${run.workflowPath ?? "a workflow GitHub doesn't name"}, not ${want ?? "a workflow this release knows for it"})`); continue;
      }
    }
    if (run.app === "github-actions" && (typeof run.suite !== "number" || !Number.isSafeInteger(run.suite))) { failed.push(`${run.name} (no workflow run)`); continue; }
    valid.push(run);
  }
  let iosBuildSkipped = false;
  const standing = standingChecks(valid);
  const current = [...standing];
  const judged = new Set(current.map(run => run.name));
  // A skip needs the join that actually stands, regardless of API order or earlier successful attempts.
  const joins = current.filter(run => run.name === MAC_JOIN);
  const macJoin = required.includes(MAC_JOIN) && joins.length === 1 ? joins[0] : undefined;
  const ciMissing = REQUIRED_PR_CHECKS.some(name => name !== MAC_JOIN && REQUIRED_PR_CHECKS_WORKFLOW[name] === CI_WORKFLOW
    && required.includes(name) && !judged.has(name));
  for (const latest of standing) {
    const name = latest.name;
    if (latest.status !== "completed") { waiting.push(`${name} (${latest.status})`); continue; }
    if (latest.conclusion === "skipped") {
      const optional = !required.includes(name) && latest.app === "github-actions";
      const skipped = `${name} (skipped: a release needs it run on this exact commit)`;
      // Our release branches build the app on this Mac before push. A skip proves nothing, so it never hides an attempt on this commit that failed or didn't finish.
      if (name === IOS_APP_BUILD) {
        // Core tests also build Debug, except in a run that skipped the app build. There they are swift test alone.
        const swiftOnly = new Set(valid.filter(run => run.name === IOS_APP_BUILD && run.conclusion === "skipped").map(run => run.suite));
        const unproven = valid.some(run => (run.name === IOS_APP_BUILD || (run.name === "Core tests (swift test)" && !swiftOnly.has(run.suite)))
          && !standing.has(run) && run.conclusion !== "skipped"
          && (run.status !== "completed" || run.conclusion !== "success"));
        if (optional && !unproven && workflowIs(latest.workflowPath, ".github/workflows/ios.yml")) iosBuildSkipped = true;
        else failed.push(skipped);
        continue;
      }
      if (optional && macSkip(latest)) {
        // Let the normal waiting list report the join while this suite is still starting or running.
        if (required.includes(MAC_JOIN) && joins.length === 0
          && (ciMissing || current.some(run => run.suite === latest.suite && run.status !== "completed"))) continue;
        const matching = macJoin && sameMacRun(latest, macJoin) ? macJoin : undefined;
        if (matching && matching.status !== "completed") continue;
        if (matching?.conclusion !== "success") {
          failed.push(`${skipped}. Check ${MAC_JOIN} in the same CI run. It must finish successfully`);
          continue;
        }
        const proof = options.releaseFiles;
        if (proof?.only !== true || proof.head !== head || !/^[0-9a-f]{40}$/.test(head)
          || !/^[0-9a-f]{40}$/.test(proof.base) || proof.base === head || !Number.isSafeInteger(proof.pr) || proof.pr < 1) {
          failed.push(`${skipped}. ${proof?.only === false ? proof.why : "Check the pull request's base and head and retry the version-only comparison"}`);
        }
        continue;
      }
      // Nightly-only Node 22 jobs skip every PR. Neither Mac job above belongs to that workflow.
      if (optional && !RELEASE_FILE_SKIPS.includes(name) && workflowIs(latest.workflowPath, NIGHTLY_ONLY_WORKFLOW)) continue;
      failed.push(skipped);
      continue;
    }
    if (latest.conclusion !== "success") { failed.push(`${name} (${latest.conclusion ?? "no conclusion"})`); failedAttempts.push(latest); continue; }
  }
  // Every failed attempt on the commit that no current job stands on — an earlier attempt of a job, a job a newer run
  // renamed, dropped, or never ran again — is classified before anything is superseded (eval-harness review 1, finding
  // 1): a renamed or vanished job never erases a failure. An automatic approval tolerates only confirmed
  // infrastructure (GitHub's job record shows the runner failing before any workflow step ran), and waits out any
  // earlier attempt still running.
  const history = valid.filter(one => !standing.has(one));
  if (options.auto === true) {
    for (const one of history) if (one.status !== "completed") waiting.push(`${one.name} (an earlier attempt still running)`);
  }
  const flaked = history.filter(one => one.status === "completed" && one.conclusion !== "success" && one.conclusion !== "skipped");
  if (options.auto === true) {
    const unexplained = new Map<string, number>();
    for (const one of flaked) if (one.beforeTests !== true) unexplained.set(one.name, (unexplained.get(one.name) ?? 0) + 1);
    for (const [name, count] of unexplained) failed.push(`${name} (failed ${count === 1 ? "once" : `${count} times`} on this commit, and GitHub doesn't show its runner failing before the tests ran)`);
  }
  const infrastructure = flaked.filter(one => one.beforeTests === true).length;
  failures.push(...flaked.map(one => ({ id: one.id!, name: one.name, conclusion: one.conclusion })));
  if (options.auto === true && infrastructure > INFRA_RERUNS_PER_CANDIDATE) failed.push(`GitHub's runners failed ${infrastructure} times on this commit before the tests ran (at most ${INFRA_RERUNS_PER_CANDIDATE} are rerun)`);
  for (const name of required) if (!judged.has(name)) waiting.push(`${name} (not started)`);
  if (failed.length > 0) return failedAttempts.length === failed.length ? { state: "failed", failed, attempts: failedAttempts } : { state: "failed", failed };
  return waiting.length > 0 ? { state: "pending", waiting } : { state: "passed", failures, ...(iosBuildSkipped ? { iosBuildSkipped: true } : {}) };
}

/**
 * What a failed release check means and what happens next, by its class (check-failure.ts), in words. Only confirmed
 * infrastructure reruns on its own; nothing else is rerun to pass.
 */
function checkFailedWords(input: { sha: string; run: number; class: FailureClassName | null; why: string; branch: string; checkout: string; taskId: string }): string {
  const short = input.sha.slice(0, 7), again = `\`toolroll release ${input.branch} --repo ${input.checkout} --new\``;
  switch (input.class) {
    case "deterministic":
      return `The Full release check of ${short} failed (run ${input.run}): ${input.why}. That is a failure in the code or its tests, so it isn't run again: fix the branch, then release the new commit with ${again}.`;
    case "agent-behaviour":
      return `The Full release check of ${short} failed (run ${input.run}): ${input.why}. Real-model journeys are counted, never rerun until they pass, so a person decides: fix the branch and release the new commit with ${again}, or approve this commit again with ${again}.`;
    case "infrastructure":
      return `The Full release check of ${short} failed (run ${input.run}): ${input.why}. It was already run again as often as a commit is (${INFRA_RERUNS_PER_CANDIDATE} times), so a person decides: approve this commit again with ${again}.`;
    case "unknown":
      return `The Full release check of ${short} failed (run ${input.run}) with no failure Toolroll could explain: ${input.why}. It isn't rerun to pass. To look into it, \`toolroll task regate ${input.taskId}\` runs it again on the same commit, but a pass then doesn't erase this failure: a person decides, and approves this commit again with ${again}, or fixes the branch and releases the new commit the same way.`;
    default:
      return `The Full release check of ${short} did not pass (run ${input.run}): ${input.why}. Fix the branch and release the new commit with ${again}.`;
  }
}

/** Whether GitHub's workflow-run `path` names exactly `file` (it may carry the ref it ran from, after an `@`). */
export function workflowIs(path: string | null | undefined, file: string): boolean {
  if (typeof path !== "string") return false;
  if (path === file) return true;
  // GitHub may append @ref, but ci.yml@evil.yml is also a valid *different* workflow filename. Multiple @ signs
  // likewise cannot distinguish that filename from a ref. Refuse ambiguous suffixes instead of granting its checks.
  const ref = path.startsWith(`${file}@`) ? path.slice(file.length + 1) : "";
  return /^[A-Za-z0-9._+/-]+$/.test(ref) && !/\.ya?ml$/i.test(ref);
}

/** The words `toolroll release` reads as its own (release-cli.ts), never as a branch: such a branch is named with --branch. */
const RELEASE_WORDS = new Set(["status", "nightly", "carry", "revoke", "ask-every-commit", "unsandboxed-carry", "auto-approve", "publish-ok", "approve"]);
/** How a person names this branch to `toolroll release` again. */
function releaseBranchArg(branch: string): string { return RELEASE_WORDS.has(branch) ? `--branch ${branch}` : branch; }

// Last in the file on purpose: the password-freshness pins count this module's functions by position.
/** The preflight's stop when the service and the CLI names don't run one build: which runs what, which is newer, and
 * the one command that brings them together. */
export function mixedRuntimeWords(installed: Installed): string {
  const version = (dist: string | null) => dist === null ? null : installed.versions?.[dist] ?? null;
  const named = (label: string, dist: string | null) => `${label} ${dist ?? "not linked"}${version(dist) === null ? "" : ` (${version(dist)})`}`;
  const list = [...installed.services.map(one => named("service", one)), ...installed.clis.map(one => named(one.name, one.runtime))].join("; ");
  const service = installed.services.map(version).find(one => one !== null) ?? null;
  const cli = installed.clis.map(one => version(one.runtime)).find(one => one !== null) ?? null;
  const newer = service !== null && cli !== null && isNewer(cli, service) ? ` \`toolroll\` is ${cli}, newer than the ${service} your service runs.` : "";
  const fix = installed.services.length === 0 ? " Update them to one verified build first." : " Run `toolroll update --yes` to bring them to one verified build, then release again.";
  return `The console, worker and CLI names don't run one build (${list}).${newer}${fix}`;
}

/** Dispatch codes that clear by themselves without a person acting; anything else (a recorded skip or a person-fixable
 * block) stops the release early. provider-quota is the plane's `retrying` condition (dispatch.ts) and counts as queued,
 * not a person's to fix, whether or not it names a reset time: the release keeps polling until its limit. */
const SELF_CLEARING_DISPATCH: ReadonlySet<string> = new Set([
  "running",
  "ready",
  "retry-scheduled",
  "plan-retry",
  "getting-code",
  "planning-ready",
  "scouting-ready",
  "worker-at-capacity",
  "release-check-quiet",
  "watch-stalled",
  "no-worker-online",
  "updating",
  "provider-quota",
]);

/** Whether a check task's dispatch diagnosis is a recorded skip or a person-fixable block rather than a transient wait
 * that clears on its own: fails safe by stopping on every code outside SELF_CLEARING_DISPATCH. */
function dispatchBlocks(dispatch: NonNullable<GateState["dispatch"]>): boolean {
  return !SELF_CLEARING_DISPATCH.has(dispatch.code);
}

/** One plain line for a dispatch diagnosis: summary and detail without repeating a summary the detail already leads with. */
function dispatchReason(dispatch: NonNullable<GateState["dispatch"]>): string {
  const summary = dispatch.summary.trim(), detail = dispatch.detail.trim();
  if (summary === "") return detail || dispatch.code;
  if (detail === "") return summary;
  return detail.toLowerCase().startsWith(summary.toLowerCase()) ? detail : `${summary}: ${detail}`;
}

/** Stop words for a dispatch block (recorded skip or person-fixable): summary, detail, fix command (first backticked
 * `toolroll ...` in detail, else `toolroll task show <id>`) and resume command. */
function dispatchBlockedWords(input: { sha: string; taskId: string; dispatch: NonNullable<GateState["dispatch"]>; reason: string; resume: string }): string {
  const short = input.sha.slice(0, 7);
  const fixCommand = /`(toolroll\s+[^`]+)`/.exec(input.dispatch.detail)?.[1] ?? null;
  const why = input.reason.replace(/\.$/, "");
  return fixCommand !== null
    ? `The release check of ${short} (task ${input.taskId}) cannot start: ${why}. Once fixed, rerun \`${input.resume}\`.`
    : `The release check of ${short} (task ${input.taskId}) cannot start: ${why}. Check it with \`toolroll task show ${input.taskId}\`, then rerun \`${input.resume}\`.`;
}
