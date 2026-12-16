#!/usr/bin/env node
/**
 * The upgrade path, a release-check step. Normally the last five stable release
 * tags plus the baseline and 0.5.0; --full checks every published release from
 * 0.5.0 on. Separate CPU-bounded processes install each into a temporary home, give
 * it a realistic database made by that release's own code (completed tasks, a
 * finished run that left a process record with no pid, and a completed release
 * candidate), then move it to this candidate three ways:
 *
 *   - the deploy's facts check: the candidate's assignment code over the
 *     installed release's store and database, before any migration, exactly
 *     as scripts/deploy-browser.mjs proves a candidate;
 *   - `toolroll update`: the candidate's own updater resumes an update staged
 *     with the packed candidate (the registry's provenance check is the one
 *     step it cannot run: the candidate is not published), then the switched
 *     `toolroll` command opens the database;
 *   - `npm i -g`: the packed candidate installed over the release, then its
 *     `toolroll status` opens the database.
 *
 * A release with a coding workspace first opens its own coding catalog in a
 * process that is then killed, as launchd kills a service that outlasts its
 * exit window: the candidate's deploy check must release that stale owner
 * record before `toolroll update` (deploys over 0.9.11, Oct 2).
 *
 * The release whose schema is the baseline (0.5.0) also proves the baseline
 * itself: a new database it makes has exactly the shape the candidate's
 * BASELINE_SCHEMA creates.
 *
 * Each must succeed with no manual step. Afterwards every completed task is
 * still complete with the same digest, every table a fresh candidate database
 * has exists, and (after `toolroll update`) the leftover record is settled.
 *
 * The rollback leg (releases from ROLLBACK_FROM on): the candidate writes text
 * only its raised limits allow (an 8,000-character goal, a 4,000-character
 * steering note and a flow whose zone has 8,000 characters of instructions),
 * then the release's own code opens the database and reads the goal and note
 * back whole and loads the flow (it re-checks a zone's instructions against
 * 4,000 characters, so the candidate saves the rest beside them), and the
 * release's `toolroll status` opens it. That read runs only when both share a
 * schema: after a migration the release refuses the newer database by design.
 * Then `toolroll update --rollback` puts back the release and the database
 * backed up before the update; the release's `toolroll status` and `ledger
 * verify` pass over it, completed tasks keep their digests, and what the
 * candidate wrote since is gone from it, kept in the copy set aside (named in
 * the output): going back a version still works.
 *
 *   node scripts/upgrade-path.mjs [--full] [--candidate <checkout with dist>] [--versions 0.9.9,0.9.10,0.9.11] [--keep]
 *
 * Needs npm and the registry (reads only). A published release never changes, so
 * each is installed from npm once into a cache (TOOLROLL_UPGRADE_CACHE, or
 * toolroll-upgrade-path-cache in the run's temp folder) and copied into every home after. Exits 1
 * when any version fails, stopping other workers and queued versions.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash, timingSafeEqual } from "node:crypto";
import { availableParallelism, hostname, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { limiter } from "./provider-gate.mjs";
import { runSuite, removeOnExit, writeNow } from "./suite-lifecycle.mjs";
import { approvedTools, assertIsolated, BUILT_NAMES, isolatedEnvironment, JOURNEY_NAMES, PASS_NAMES } from "./isolated-env.mjs";
import { result } from "./check-results.mjs";

const SELF = fileURLToPath(import.meta.url);
const args = process.argv.slice(2);
const flag = name => { const at = args.indexOf(`--${name}`); return at >= 0 ? args[at + 1] : undefined; };
const load = (dist, name) => import(pathToFileURL(join(dist, name)).href);
/** How long one `toolroll update` may take before it counts as stuck. */
const UPDATE_LIMIT_MS = 6 * 60_000;
const NOW = () => new Date();

/** The newest `count` published versions (every one by default), oldest first; a prerelease is not one. */
export function lastPublished(versions, count = Infinity) {
  const release = versions.filter(v => /^\d+\.\d+\.\d+$/.test(v));
  const key = v => v.split(".").map(Number);
  release.sort((a, b) => { const [x, y] = [key(a), key(b)]; for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; });
  return release.slice(-count);
}

/** The oldest release the rollback leg runs on: the ones a person may go back to from raised text limits (Oct 4). */
export const ROLLBACK_FROM = "0.9.23";
/** The oldest release that records a person's proof for each approval (0.9.64). A plane older than that can't say who
 * approved, so the deploy refuses its candidate (docs/plans/approval-policy.md; the changelog says to update first). */
const PERSON_PROOF_FROM = "0.9.64";
/** The release whose schema (v190) is the candidate's floor (MIN_COMPAT_SCHEMA_VERSION): a database older than the floor
 * is refused by the candidate before anything changes, and updates through this release first (CHANGELOG 0.9.133). */
const BRIDGE = "0.9.131";
/** The deploy's refusal over a plane with no proof on record: the facts check must end in exactly this. */
const NO_PROOF_REFUSAL = "A person has to approve this candidate's scope: no record shows a person approved these exact words; approve it again.";
/** Whether `version` is at or after `from`. */
export function atLeast(version, from) {
  const [a, b] = [version, from].map(v => v.split(".").map(Number));
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
}
/** The texts the candidate writes for the rollback leg: as long as its limits allow. */
export const LONG_TEXT = Object.freeze({ goal: 8_000, note: 4_000, instructions: 8_000 });

/** The first npm release: schema v107, the baseline. Nothing older was ever published, and this build refuses it. */
export const FIRST_RELEASE = "0.5.0";

/** Every published release from the first on, oldest first. */
export function upgradeVersions(published) {
  return lastPublished(published).filter(version => atLeast(version, FIRST_RELEASE));
}

/** Recent release tags plus a release that creates the current baseline, and the first release. A baseline newer than
 * every release (the candidate rebased it) has no such release: the oldest release at the candidate's floor
 * (`floorVersion`, MIN_COMPAT_SCHEMA_VERSION) stands in, the first that upgrades in place, and the first release takes
 * the bridge road from below the floor.
 * @param {string[]} tags
 * @param {number} baselineVersion
 * @param {unknown} schemaAt
 * @param {{ full?: boolean, published?: string[] | null, floorVersion?: number | null }} [options]
 */
export function selectedVersions(tags, baselineVersion, schemaAt, { full = false, published = null, floorVersion = null } = {}) {
  // A tag whose release never reached npm (its publish stopped) is no version anyone can upgrade from.
  const versions = upgradeVersions(tags.map(tag => tag.replace(/^v/, "")).filter(version => published === null || published.includes(version)));
  if (full) return versions;
  const baseline = versions.find(version => schemaAt(`v${version}`) === baselineVersion)
    ?? (floorVersion === null ? undefined : versions.find(version => schemaAt(`v${version}`) === floorVersion));
  if (!baseline) throw Error(`No release tag has baseline schema v${baselineVersion}${floorVersion === null ? "" : ` or floor schema v${floorVersion}`}`);
  return lastPublished([...new Set([...versions.slice(-5), baseline, FIRST_RELEASE])]);
}

export function upgradeLanes(value = process.env.TOOLROLL_UPGRADE_WORKERS, cores = availableParallelism()) {
  const requested = value === undefined ? 4 : Number(value);
  if (!Number.isInteger(requested) || requested < 1) throw Error("TOOLROLL_UPGRADE_WORKERS must be a positive integer");
  return Math.min(requested, Math.max(1, cores - 1));
}

/** Historical stores exceed Git's default 1 MB child-process buffer (v0.5.0 is 1.47 MB). */
export function historicalSchema(candidate, tag) {
  const source = execFileSync("git", ["-C", candidate, "show", `${tag}:src/store.ts`], {
    encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
  });
  const version = /(?:export\s+)?const\s+SCHEMA_VERSION\s*=\s*(\d+)/.exec(source);
  if (!version) throw Error(`Unreadable schema version at ${tag}`);
  return Number(version[1]);
}

function versionsFor(candidate) {
  if (flag("versions") && !args.includes("--full")) return lastPublished([...new Set(flag("versions").split(",").filter(Boolean))]);
  if (!args.includes("--full")) {
    try {
      const git = (...argv) => execFileSync("git", ["-C", candidate, ...argv], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
      const baseline = Number(/BASELINE_SCHEMA_VERSION\s*=\s*(\d+)/.exec(readFileSync(join(candidate, "src/store-baseline.ts"), "utf8"))?.[1]);
      const floor = /MIN_COMPAT_SCHEMA_VERSION\s*=\s*(\d+)/.exec(readFileSync(join(candidate, "src/store.ts"), "utf8"))?.[1];
      const published = JSON.parse(must(sh("npm", ["view", "toolroll", "versions", "--json"], { parent: true }), "npm view toolroll versions"));
      return selectedVersions(git("tag", "--merged", "HEAD", "--list", "v*").trim().split("\n"), baseline,
        tag => historicalSchema(candidate, tag), { published, floorVersion: floor === undefined ? null : Number(floor) });
    } catch (error) { console.log(`Upgrade selection unreadable; checking every published release: ${error.message}`); }
  }
  return upgradeVersions(JSON.parse(must(sh("npm", ["view", "toolroll", "versions", "--json"], { parent: true }), "npm view toolroll versions")));
}

/** Tables a fresh database has that `actual` lacks. */
export function missingTables(fresh, actual) {
  const have = new Set(actual);
  return fresh.filter(name => !have.has(name));
}

/** What the completed tasks must still say after the update: each still complete, under the same digest. */
export function completionProblems(expected, after) {
  const problems = [];
  for (const one of expected) {
    const now = after[one.task];
    if (!now) problems.push(`${one.task} is gone`);
    else if (now.state !== "complete") problems.push(`${one.task} is ${now.state}, not complete${now.error ? ` (${now.error})` : ""}`);
    else if (now.digest !== one.digest) problems.push(`${one.task}'s completed result changed digest (${String(one.digest).slice(0, 12)} → ${String(now.digest).slice(0, 12)})`);
  }
  return problems;
}

/** The work folders whose release homes this run made (envFor): a child with an environment must live in one. */
const WORKS = new Set();
/**
 * Every launch of this script goes through here. A launch with an environment (a release's home, its npm, a child of
 * this script) is checked right before it starts: built by envFor, exact names only, inside its work folder
 * (assertIsolated). A launch without one is this script's own parent step (`parent: true`: reading the registry,
 * packing the candidate, a copy) in the environment the release check gave it; nothing else may omit it.
 */
const sh = (command, argv, { parent = false, ...options } = {}) => {
  if (options.env !== undefined) {
    const work = [...WORKS].find(one => options.env.HOME !== undefined && dirname(options.env.HOME) === one);
    if (work === undefined) throw Error(`refused to start ${command}: its environment isn't a release home of this run`);
    assertIsolated(options.env, { root: work, names: [...BUILT_NAMES, ...PASS_NAMES, ...JOURNEY_NAMES] });
  } else if (!parent) throw Error(`refused to start ${command} without an environment (parent: true marks this script's own steps)`);
  return spawnSync(command, argv, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options });
};
const tail = text => String(text ?? "").trim().split("\n").slice(-12).join("\n");
function must(result, what) {
  if (result.error || result.status !== 0) throw Error(`${what} failed (${result.error?.message ?? `exit ${result.status}${result.signal ? `, ${result.signal}` : ""}`}):\n${tail(result.stderr)}\n${tail(result.stdout)}`);
  return result.stdout;
}
/** A child of this script in one mode, under a home, returning its one JSON line. */
function child(mode, payload, env, what, timeout = 600_000) {
  const out = must(sh(process.execPath, ["--no-warnings", SELF, `--${mode}`, JSON.stringify(payload)], { env, timeout }), what);
  const line = out.trim().split("\n").filter(Boolean).at(-1);
  return JSON.parse(line ?? "null");
}

// ---- children: each runs one release's code, never two in one process -----

/** The installed release's own code makes the database a person would have. */
async function seed({ dist, stateDir, repo }) {
  const [{ openStore }, { register }, { addApprover, approve, propose }, { storeEvidence }, { sealVerificationReceipt }, { assignmentOf, checkAssignmentAsOperator }, { verifyApproverByPassword }] =
    await Promise.all(["store.js", "runner.js", "scope.js", "evidence.js", "verification-evidence.js", "assignment.js", "principal.js"].map(name => load(dist, name)));
  const git = (...argv) => execFileSync("git", argv, { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
  mkdirSync(repo, { recursive: true });
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "app.txt"), "v1\n");
  git("add", "."); git("commit", "-q", "-m", "first");
  const head = git("rev-parse", "HEAD");
  const databaseFile = join(stateDir, "orders.db"), root = join(stateDir, "evidence");
  const store = openStore(databaseFile);
  const at = minutes => new Date(Date.now() - minutes * 60_000);
  try {
    register(store, { name: "builder-1", host: hostname(), capacity: 2, repos: [repo], now: at(600), newToken: () => "tok-builder-1" });
    for (const phase of ["build", "plan", "review"]) store.setPhaseConfig("installation", phase, "claude", "sonnet", "upgrade path", at(600));
    const sam = addApprover(store, "sam", at(600));
    if (!sam.ok) throw Error("approver");
    store.setVerifyCommand({ repo, command: "test -f app.txt", timeoutMs: 60_000, approvedBy: "sam" }, at(600));
    const who = verifyApproverByPassword(store, "sam", sam.token, [repo]);
    if (!who.ok) throw Error("approver password");
    const built = (id, title, minutes, worktree) => {
      const when = at(minutes);
      store.createTask({ id, title }, when);
      const ref = store.refFor("built-in", id).id;
      store.placeTask(ref, repo, {}, when);
      const proposed = propose(store, { taskId: id, goal: title, touches: ["src/"], acceptance: [{ id: "c1", statement: title, how: null, evidence: ["manual-review"] }], now: when });
      const ok = approve(store, id, "sam", when, proposed.digest, sam.token);
      if (!ok.ok) throw Error(ok.reason);
      const authority = store.routeAuthorityFor(ref, "builder");
      if (!authority?.ok) throw Error("route");
      const run = store.startRun({ taskRef: ref, leaseId: `l-${id}`, runner: "builder-1", branch: `toolroll/${id}`, worktree, route: authority.stamp, now: when });
      store.stampRun(run, { scopeDigest: store.getScope(id).digest, baseRevision: head });
      store.recordOutcomeFacts(run, { headRevision: head, handoff: `${title}.` });
      store.finishRun(run, { outcome: "built", committed: true, now: when });
      store.setTaskState(id, "done", when);
      store.saveProofVerdict(run, "attested", [], when, [{ id: "c1", statement: title, requiredEvidence: ["manual-review"], state: "manual-review", detail: [], answered: [], review: null }], "attested");
      storeEvidence(store, root, run, "terminal-diff", "diff.patch", Buffer.from(`diff --git a/src/${id}.ts b/src/${id}.ts\n--- a/src/${id}.ts\n+++ b/src/${id}.ts\n@@ -1 +1 @@\n-a\n+b\n`), "git diff (exit 0)", when, { captureStatus: "ok" });
      storeEvidence(store, root, run, "diff-stat", "diff-stat.json", Buffer.from(JSON.stringify({ schema: 1, head, base: head, filesTruncated: false, fileCount: 1, files: [{ path: `src/${id}.ts` }] })), "git diff --numstat", when, { captureStatus: "ok" });
      const command = store.liveVerifyCommand(repo);
      storeEvidence(store, root, run, "check-log", "checks.txt", Buffer.from("41 passed\n"), command.command, when, { captureStatus: "ok" });
      sealVerificationReceipt(store, root, run, head, command, { configured: true, ran: true, exitCode: 0 }, when);
      store.recordRunCheck(run, { status: "passed", exitCode: 0, suites: [] }, when);
      return run;
    };
    const complete = id => {
      const before = assignmentOf(store, id, NOW(), { principal: "operator", repos: null, includeUnplaced: true }, root);
      if (before?.receipt == null) throw Error(`${id} has no result to complete (${before?.state})`);
      const done = checkAssignmentAsOperator(store, id, before.receipt.digest, who.who, NOW(), root);
      if (!done.ok) throw Error(`${id} could not be completed: ${JSON.stringify(done)}`);
      const after = assignmentOf(store, id, NOW(), { principal: "operator", repos: null, includeUnplaced: true }, root);
      if (after?.state !== "complete") throw Error(`${id} is ${after?.state} after completion`);
      return { task: id, digest: after.completion.digest };
    };
    const completed = [];
    built("ship-login", "Ship the login page", 300, join(repo, "..", "pool", "ship-login"));
    completed.push(complete("ship-login"));
    built("fix-totals", "Fix the cart totals", 240, join(repo, "..", "pool", "fix-totals"));
    completed.push(complete("fix-totals"));
    // The release candidate: built in the project checkout itself, checked, and marked complete.
    const candidateRun = built("release-candidate", "Release the next version", 120, repo);
    completed.push(complete("release-candidate"));
    // A finished release check whose agent ran and exited, then whose check spawn was refused (out of memory): a
    // process record with no pid. Raw rows, as that release's spawn left them.
    const checkRun = built("release-check", "Run the release check", 60, join(repo, "..", "pool", "release-check"));
    const exited = spawnSync("true").pid;
    const iso = at(59).toISOString();
    store.handle.prepare("INSERT INTO run_process (run,pid,host,process_group,observed_at,exited_at) VALUES (?,?,?,1,?,?)").run(checkRun, exited, hostname(), iso, at(58).toISOString());
    store.handle.prepare("INSERT INTO run_process (run,pid,host,process_group,observed_at) VALUES (?,NULL,?,1,?)").run(checkRun, hostname(), iso);
    return { databaseFile, evidenceRoot: root, repo, head, candidateRun, leftoverRun: checkRun, completed };
  } finally { store.close(); }
}

/** scripts/deploy-browser.mjs's facts(): the candidate's code over the installed release's store, before migration. */
async function facts({ installed, candidate, databaseFile, evidenceRoot, runId, head, refusalAllowed = false }) {
  const { DatabaseSync } = await import("node:sqlite");
  const oldStore = await load(installed, "store.js"), oldEvidence = await load(installed, "verification-evidence.js");
  const installedAssignment = await load(installed, "assignment.js");
  const installedScope = await load(installed, "scope.js");
  const loadOptional = async name => { try { return await load(installed, name); } catch { return null; } };
  const installedFindings = await loadOptional("findings.js");
  const installedTaskStatus = await loadOptional("task-status.js");
  const installedStanding = installedFindings && installedTaskStatus
    ? {
        candidateReviewStanding: installedFindings.candidateReviewStanding,
        reviewStandingBlockers: installedTaskStatus.reviewStandingBlockers,
      }
    : null;
  const { deploymentCandidate } = await import(pathToFileURL(join(candidate, "scripts", "deploy-candidate.mjs")).href);
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=5000");
    let result;
    try {
      result = deploymentCandidate(new oldStore.Store(db), { runId, head, evidenceRoot, now: NOW() }, {
        assignmentOf: installedAssignment.assignmentOf, verificationEvidence: oldEvidence.verificationEvidence, installedScope, installedStanding,
      });
    } catch (error) {
      // Only a plane older than PERSON_PROOF_FROM may end in a refusal, and only the caller decides it was the right one.
      if (!refusalAllowed) throw error;
      return { ok: false, why: String(error?.message ?? error) };
    }
    return { ok: true, completion: result.completion.digest };
  } finally { db.close(); }
}

/** A new database the release makes, and the schema it speaks. */
async function fresh({ dist, file }) {
  const { openStore, SCHEMA_VERSION } = await load(dist, "store.js");
  openStore(file).close();
  return { version: SCHEMA_VERSION };
}

/** Whether a database has exactly the shape the candidate's baseline (schema v107) creates. */
async function baseline({ candidateDist, file }) {
  const { DatabaseSync } = await import("node:sqlite");
  const { BASELINE_SCHEMA_VERSION, BASELINE_SHAPE_SHA256, schemaShape } = await load(candidateDist, "store-baseline.js");
  const db = new DatabaseSync(file, { readOnly: true });
  try { return { version: BASELINE_SCHEMA_VERSION, matches: schemaShape(db) === BASELINE_SHAPE_SHA256 }; } finally { db.close(); }
}

/** Record an update to the candidate as `toolroll update` would, with the packed candidate staged as its runtime. */
async function stage({ candidateDist, stateDir, databaseFile, from, version, tarball }) {
  const update = await load(candidateDist, "toolroll-update.js");
  const { durableJson } = await load(candidateDist, "update-primitives.js");
  // A candidate not yet bumped past the newest release still replaces that release's bytes: the same version is allowed.
  const j = update.prepareRuntimeUpdate({ stateDir, databaseFile, current: from, actor: "upgrade-path", version, when: "when-idle", at: null, allowDowngrade: from.version === version }, NOW());
  if ("refused" in j) throw Error(j.refused);
  const runtime = join(j.stageDir, "runtime");
  mkdirSync(runtime, { recursive: true, mode: 0o700 });
  writeFileSync(join(runtime, "package.json"), JSON.stringify({ name: "toolroll-runtime", private: true, dependencies: { toolroll: `file:${tarball}` } }));
  must(sh("npm", ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--no-color"], { cwd: runtime, parent: true }), "npm install of the packed candidate");
  j.to.dist = join(runtime, "node_modules", "toolroll", "dist");
  // Verified, as far as a candidate that is not on the registry can be: the next step is the updater's own.
  const at = NOW().toISOString();
  j.steps.push({ phase: "verifying", at });
  j.phase = "verifying"; j.detail = "The packed candidate is staged.";
  // Quick update has no drain: a verified, staged download waits for idle (resumed past verifying, the runtime kept).
  j.steps.push({ phase: "waiting-for-idle", at });
  j.phase = "waiting-for-idle"; j.updatedAt = at;
  durableJson(join(j.stageDir, "update.json"), j);
  durableJson(join(stateDir, "toolroll-update.json"), j);
  return { id: j.id, to: j.to.dist };
}

/** The installed release opens its own coding catalog and holds it until this process is killed. */
async function hold({ dist, databaseFile }) {
  const { CodingWorkspace } = await load(dist, "coding-workspace.js");
  new CodingWorkspace({ database: `${databaseFile}.coding.sqlite`, worktreeRoot: join(dirname(databaseFile), "coding-worktrees") });
  process.stdout.write(`\n${JSON.stringify({ held: process.pid })}\n`);
  setInterval(() => {}, 1 << 30);
  return new Promise(() => {});
}

/** The candidate's deploy check over the killed release's catalog: refused as it stands, released once the killed
 * process is proved gone, then the ordinary shutdown check passes. */
async function release({ candidate, candidateDist, databaseFile, pid }) {
  const { DatabaseSync } = await import("node:sqlite");
  const coding = await load(candidateDist, "coding-update.js");
  const { releaseStaleCodingDeployment } = await import(pathToFileURL(join(candidate, "scripts", "deploy-coding.mjs")).href);
  const db = new DatabaseSync(databaseFile);
  try {
    db.exec("PRAGMA busy_timeout=5000");
    let refused = false;
    try { coding.assertCodingUpdateStopped(db); } catch { refused = true; }
    if (!refused) throw Error("the killed release left no owner record behind, so there was nothing stale to release");
    const released = releaseStaleCodingDeployment(coding, databaseFile, db, [pid], {});
    if (released?.pid !== pid) throw Error(`the stale owner record was not released (${JSON.stringify(released)})`);
    coding.assertCodingUpdateStopped(db);
    return { released };
  } finally { db.close(); }
}

/** Start `hold` under the release, then kill it the way launchd does past its exit window, and wait for the exit. */
async function killedCodingOwner(payload, env) {
  const held = spawn(process.execPath, ["--no-warnings", SELF, "--hold", JSON.stringify(payload)], { env, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise(done => held.once("exit", done));
  let out = "", err = "";
  held.stderr.on("data", chunk => { err += chunk; });
  const pid = await new Promise((ready, failed) => {
    const timer = setTimeout(() => failed(Error("the release's coding workspace did not open within a minute")), 60_000);
    held.stdout.on("data", chunk => { out += chunk; const found = /\{"held":(\d+)\}/.exec(out); if (found) { clearTimeout(timer); ready(Number(found[1])); } });
    held.once("exit", code => { clearTimeout(timer); failed(Error(`the release's coding workspace did not open (exit ${code}):\n${tail(err)}`)); });
  }).catch(async error => { held.kill("SIGKILL"); await exited; throw error; });
  held.kill("SIGKILL");
  await exited;
  return pid;
}

/** Read the database the way the candidate shows it: completed tasks, tables, and the leftover record. */
async function inspect({ candidateDist, databaseFile, evidenceRoot, completed, leftoverRun }) {
  const { DatabaseSync } = await import("node:sqlite");
  const { openStore, openStoreReadOnly } = await load(candidateDist, "store.js");
  const { assignmentOf } = await load(candidateDist, "assignment.js");
  const fresh = join(mkdtempSync(join(tmpdir(), "upgrade-fresh-")), "fresh.db");
  openStore(fresh).close();
  const tables = file => { const db = new DatabaseSync(file, { readOnly: true }); try { return db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => String(row.name)); } finally { db.close(); } };
  const missing = missingTables(tables(fresh), tables(databaseFile));
  rmSync(dirname(fresh), { recursive: true, force: true });
  const store = openStoreReadOnly(databaseFile);
  try {
    const after = {};
    for (const one of completed) {
      try {
        const a = assignmentOf(store, one.task, NOW(), { principal: "operator", repos: null, includeUnplaced: true }, evidenceRoot);
        after[one.task] = { state: a?.state ?? "missing", digest: a?.completion?.digest ?? null };
      } catch (error) { after[one.task] = { state: "unreadable", digest: null, error: String(error?.message ?? error).slice(0, 200) }; }
    }
    const open = Number(store.handle.prepare("SELECT count(*) n FROM run_process WHERE run = ? AND exited_at IS NULL").get(leftoverRun).n);
    return { missing, after, leftoverOpen: open };
  } finally { store.close(); }
}

/** The candidate writes a task whose goal and steering note only its raised limits allow. */
async function longText({ candidateDist, databaseFile, repo }) {
  const [{ openStore }, { propose }, { validateTaskText }, { validateFlowDefinition }] = await Promise.all(["store.js", "scope.js", "task-text.js", "flows.js"].map(name => load(candidateDist, name)));
  const goal = `Keep every detail of this goal. ${"The checkout keeps each line item's rounding. ".repeat(400)}`.slice(0, LONG_TEXT.goal);
  const note = `Steer: ${"try the parser fix first, then the totals. ".repeat(200)}`.slice(0, LONG_TEXT.note).trim();
  const instructions = `Read the card. ${"Check every page, every form and every total. ".repeat(200)}`.slice(0, LONG_TEXT.instructions).trim();
  const definition = validateFlowDefinition({ version: 1, start: "inbox", stages: [
    { id: "inbox", title: "Inbox", kind: "inbox", next: "work" },
    { id: "work", title: "Work", kind: "task", instructions, next: "done" },
    { id: "done", title: "Done", kind: "done" },
  ] });
  const refused = validateTaskText({ title: "Long goal", goal });
  if (refused !== null) throw Error(`the candidate refused an ${LONG_TEXT.goal}-character goal: ${refused.message}`);
  const store = openStore(databaseFile);
  try {
    const id = "long-goal", now = NOW();
    store.createTask({ id, title: "Long goal" }, now);
    store.placeTask(store.refFor("built-in", id).id, repo, {}, now);
    propose(store, { taskId: id, goal, touches: [], acceptance: [{ id: "c1", statement: "Every detail is kept", how: null, evidence: ["manual-review"] }], now });
    const filed = store.fileSteerNote(id, "sam", note, now);
    if (!filed.ok) throw Error(`the candidate refused a ${note.length}-character steering note: ${filed.problem ?? filed.reason}`);
    const flow = store.createFlow({ repo, name: "Long instructions", definitionJson: JSON.stringify(definition), by: "sam" }, now);
    return { task: id, goal: goal.length, note: note.length, flow, instructions: instructions.length };
  } finally { store.close(); }
}

/** The release's own code reads what the candidate wrote, whole. */
async function rollback({ dist, databaseFile, task, flow }) {
  const [{ openStore }, { flowDefinitionOf }] = await Promise.all(["store.js", "flow-engine.js"].map(name => load(dist, name)));
  const store = openStore(databaseFile);
  try {
    const goal = store.getScope(task)?.goal ?? "";
    const ref = store.lookupRef(task);
    const notes = ref === null ? [] : store.listSteerNotes(ref.id);
    const row = store.getFlow(flow);
    const zone = row === null ? undefined : flowDefinitionOf(row)?.stages.find(one => one.id === "work");
    return { goal: goal.length, note: Math.max(0, ...notes.map(one => String(one.note ?? "").length)), flow: zone !== undefined && typeof zone.instructions === "string" };
  } finally { store.close(); }
}

/** Each build's own schema version, read in this child so the two never share a process. */
async function schemas({ releaseDist, candidateDist }) {
  const release = (await load(releaseDist, "store.js")).SCHEMA_VERSION;
  const candidate = spawnSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", `import(${JSON.stringify(pathToFileURL(join(candidateDist, "store.js")).href)}).then(m => process.stdout.write(m.SCHEMA_VERSION + " " + (m.MIN_COMPAT_SCHEMA_VERSION ?? 0)))`], { encoding: "utf8" });
  if (candidate.status !== 0) throw Error(`could not read the candidate's schema version: ${candidate.stderr}`);
  const [schema, floor] = candidate.stdout.split(" ").map(Number);
  return { release, candidate: schema, floor: Number.isFinite(floor) ? floor : 0 };
}

/** After `toolroll update --rollback`: the release reads its own database (completed tasks whole), what the candidate
 * wrote after the update is gone from it and is in the copy set aside. */
async function rolledBack({ dist, databaseFile, kept, evidenceRoot, completed, task, flow }) {
  const { DatabaseSync } = await import("node:sqlite");
  const { openStore } = await load(dist, "store.js");
  const { assignmentOf } = await load(dist, "assignment.js");
  const store = openStore(databaseFile);
  const after = {};
  let restoredHasTask;
  try {
    for (const one of completed) {
      try {
        const a = assignmentOf(store, one.task, NOW(), { principal: "operator", repos: null, includeUnplaced: true }, evidenceRoot);
        after[one.task] = { state: a?.state ?? "missing", digest: a?.completion?.digest ?? null };
      } catch (error) { after[one.task] = { state: "unreadable", digest: null, error: String(error?.message ?? error).slice(0, 200) }; }
    }
    restoredHasTask = store.lookupRef(task) !== null || store.getFlow(flow) !== null;
  } finally { store.close(); }
  // The copy set aside is the candidate's schema: only read here, by plain SQL.
  const copy = new DatabaseSync(kept, { readOnly: true });
  let keptHasTask, ledgerSince;
  try {
    keptHasTask = Number(copy.prepare("SELECT count(*) n FROM task_ref WHERE backend = 'built-in' AND external_id = ?").get(task).n) > 0;
    const restored = new DatabaseSync(databaseFile, { readOnly: true });
    let lastId;
    try { lastId = Number(restored.prepare("SELECT coalesce(max(id), 0) m FROM action_ledger WHERE action NOT LIKE 'toolroll %'").get().m); } finally { restored.close(); }
    ledgerSince = Number(copy.prepare("SELECT count(*) n FROM action_ledger WHERE id > ? AND action NOT LIKE 'toolroll %'").get(lastId).n);
  } finally { copy.close(); }
  return { after, restoredHasTask, keptHasTask, ledgerSince };
}

// ---- the parent: one temporary home per published release ------------------

/** Pack the candidate checkout's built package once. */
function pack(candidate, into) {
  const out = must(sh("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", into], { cwd: candidate, parent: true }), "npm pack of the candidate");
  return join(into, JSON.parse(out)[0].filename);
}

/** node and npm alone (approved tools, recorded by target), so the updater switches only the commands this home
 * installed (node's own folder may hold a `toolroll` of this machine's). */
function toolsDir(work) {
  return approvedTools(join(work, "tools"), { names: ["node", "npm"] }).dir;
}
/** A release's home as its own computer (isolated-env.mjs): built from nothing (no copy of this process's environment,
 * so no agent CLI, credential or browser of the person's), HOME the release's home, PATH its prefix, node and npm and
 * the approved tools. Its XDG folders and temp sit beside it in the work folder. */
function envFor(home, prefix) {
  const work = dirname(home);
  WORKS.add(work);
  const world = isolatedEnvironment({
    root: join(work, `env-${basename(home)}`), owner: work,
    outer: process.env,
    first: [join(prefix, "bin"), toolsDir(work)],
    set: { HOME: home, USERPROFILE: home, TOOLROLL_NO_UPDATE_CHECK: "1", npm_config_update_notifier: "false", npm_config_fund: "false", npm_config_audit: "false",
      ...(process.env.npm_config_registry ? { npm_config_registry: process.env.npm_config_registry } : {}) },
  });
  assertIsolated(world.env, { root: work, names: [...BUILT_NAMES, ...PASS_NAMES, ...JOURNEY_NAMES] });
  return world.env;
}

// Published releases' tarballs only, in this run's own temp storage (never the person's ~/.cache), named for this
// user: TOOLROLL_UPGRADE_CACHE names a longer-lived one on purpose. Either is used only as ownedCacheDir allows.
const CACHE = process.env.TOOLROLL_UPGRADE_CACHE ?? join(tmpdir(), `toolroll-upgrade-path-cache-${typeof process.getuid === "function" ? process.getuid() : "user"}`);

/** The cache folder, made 0700 when absent, and used only when it is a real folder (never a link) this user owns with
 * mode 0700: on a shared /tmp another user could otherwise plant or swap cached release code. Never chmods it. */
export function ownedCacheDir(path) {
  try { mkdirSync(dirname(path), { recursive: true }); mkdirSync(path, { mode: 0o700 }); } catch (error) { if (error?.code !== "EEXIST") throw error; }
  const info = lstatSync(path);
  if (info.isSymbolicLink() || !info.isDirectory()) throw Error(`the upgrade cache ${path} isn't a real folder (a link or a file): refused`);
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) throw Error(`the upgrade cache ${path} belongs to another user: refused`);
  if ((info.mode & 0o777) !== 0o700) throw Error(`the upgrade cache ${path} has mode ${(info.mode & 0o777).toString(8)}, not 700: refused (it is left as it is)`);
  return path;
}

/** Strict single-algorithm SHA-512 SRI integrity (`sha512-<86 base64 chars>==`). */
const STRICT_SHA512_SRI = /^sha512-[A-Za-z0-9+/]{86}==$/;
const isStrictSha512Integrity = value => typeof value === "string" && STRICT_SHA512_SRI.test(value);

/** Constant-time check that `bytes` match npm's `dist.integrity` (strict SHA-512 SRI). */
const sha512MatchesIntegrity = (bytes, expected) => {
  if (!isStrictSha512Integrity(expected)) return false;
  const want = Buffer.from(expected.slice("sha512-".length), "base64");
  if (want.length !== 64) return false;
  const actual = createHash("sha512").update(bytes).digest();
  return actual.length === want.length && timingSafeEqual(actual, want);
};

/** The registry's integrity for toolroll@version (npm view). */
function registryIntegrity(version, env) {
  return must(sh("npm", ["view", `toolroll@${version}`, "dist.integrity"], { env }), `npm view toolroll@${version}`).trim();
}

/**
 * Fallback download via GitHub release mirror when npm metadata (`npm view`) already lists `toolroll@version`
 * with a valid sha512 `dist.integrity` but npm's CDN hasn't served the tarball yet. Uses `scripts/npm-cdn-wait.mjs`
 * with `--allow-github-mirror --any-version` so the same strict URL, redirect, HTTP 200, Content-Length, and
 * npm-packument `dist.integrity` checks apply; `installPublished` also re-checks the returned bytes against `expected`.
 */
function downloadGithubReleaseTarball(version, into, env) {
  const target = join(into, `toolroll-${version}.tgz`);
  const argv = [
    join(dirname(SELF), "npm-cdn-wait.mjs"),
    "--package", "toolroll",
    "--version", version,
    "--allow-github-mirror",
    "--any-version",
    "--timeout-seconds", "0",
    "--interval-seconds", "1",
    "--download", target,
    ...(env?.npm_config_registry ? ["--registry", env.npm_config_registry] : []),
  ];
  must(sh(process.execPath, argv, { env, timeout: 60_000 }), `GitHub release tarball mirror for toolroll@${version}`);
  return target;
}

/**
 * `toolroll@version` installed globally under `prefix`, a fresh folder, every time. The cache keeps only the registry's
 * tarballs: each is read once into memory, checked against the registry's integrity, and that same verified copy is
 * written to a run-owned file beside `prefix` that npm installs from — so a cached tarball swapped after the check is
 * never what gets installed. A cached tarball that doesn't match is discarded and fetched again; when `npm pack` fails
 * (e.g. npm CDN lag right after publish) and npm's `dist.integrity` is a valid sha512 SRI, falls back to the GitHub
 * release tarball verified against that exact npm integrity. A fetched tarball that doesn't match is never installed.
 * Says whether the tarball came from the cache. `over` installs on top of the release already under `prefix`, as a
 * person's `npm i -g` does (the bridge release below the floor).
 */
export function installPublished(version, prefix, env, {
  cache = CACHE,
  integrity = v => registryIntegrity(v, env),
  fetch = into => { const out = must(sh("npm", ["pack", `toolroll@${version}`, "--json", "--pack-destination", into], { env }), `npm pack toolroll@${version}`); return join(into, JSON.parse(out)[0].filename); },
  fetchGithub = into => downloadGithubReleaseTarball(version, into, env),
  install = (into, tarball) => must(sh("npm", ["install", "--global", "--prefix", into, tarball, "--no-audit", "--no-fund", "--no-color"], { env }), `npm install -g toolroll@${version}`),
  over = false,
} = {}) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error(`${version} is not a release version.`);
  if (existsSync(prefix) && !over) throw Error(`${prefix} already exists.`);
  const root = ownedCacheDir(cache);
  const kept = join(root, `toolroll-${version}.tgz`);
  const expected = integrity(version);
  let bytes = null, cached = false;
  try { bytes = readFileSync(kept); } catch { /* not cached yet */ }
  if (bytes !== null && bytes.length > 0 && sha512MatchesIntegrity(bytes, expected)) cached = true;
  else {
    if (bytes !== null) rmSync(kept, { force: true });
    const part = mkdtempSync(join(root, `${version}.part-`));
    try {
      let fromGithub = false;
      try {
        bytes = readFileSync(fetch(part));
      } catch (npmError) {
        // Non-negotiable trust rule: never attempt GitHub fallback unless npm already lists a strict sha512 dist.integrity.
        if (!isStrictSha512Integrity(expected)) throw npmError;
        try {
          bytes = readFileSync(fetchGithub(part));
        } catch (ghError) {
          throw Error(`${npmError?.message ?? npmError}; GitHub release mirror fallback also failed (${ghError?.message ?? ghError})`);
        }
        fromGithub = true;
      }
      if (bytes.length === 0 || !sha512MatchesIntegrity(bytes, expected)) {
        throw Error(`toolroll@${version}'s${fromGithub ? " GitHub release" : ""} tarball doesn't match the registry's integrity: not installed`);
      }
      writeFileSync(join(part, "verified.tgz"), bytes, { mode: 0o600 });
      renameSync(join(part, "verified.tgz"), kept);
    } finally { rmSync(part, { recursive: true, force: true }); }
  }
  // The verified bytes themselves, in a run-owned file: what npm installs is exactly what was checked.
  mkdirSync(dirname(prefix), { recursive: true });
  const own = mkdtempSync(join(dirname(prefix), ".verified-"));
  try {
    const file = join(own, `toolroll-${version}.tgz`);
    writeFileSync(file, bytes, { mode: 0o600 });
    install(prefix, file);
  } finally { rmSync(own, { recursive: true, force: true }); }
  return cached ? "cached" : "installed";
}

async function onePath(version, { candidate, candidateDist, candidateVersion, tarball, work }) {
  const home = join(work, `home-${version}`);
  const prefix = join(home, "global"), stateDir = join(home, ".toolroll");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const env = envFor(home, prefix);
  const steps = [];
  const step = (name, fn) => { const at = Date.now(); try { const value = fn(); steps.push(`${name} (${Math.round((Date.now() - at) / 1000)} s)`); return value; } catch (error) { throw Object.assign(error, { step: name }); } };
  step("npm i -g", () => installPublished(version, prefix, env));
  const installed = realpathSync(join(prefix, "lib", "node_modules", "toolroll", "dist"));
  // The release that speaks the baseline's schema makes exactly the database the candidate's baseline creates.
  step("baseline shape", () => {
    const file = join(home, "fresh.db");
    const made = child("fresh", { dist: installed, file }, env, `${version}'s new database`);
    const shape = child("baseline", { candidateDist, file }, env, "comparing it with the candidate's baseline");
    if (made.version === shape.version && !shape.matches) throw Error(`a new ${version} database (schema v${made.version}) is not the shape the candidate's v${shape.version} baseline creates`);
    for (const one of [file, `${file}-wal`, `${file}-shm`]) rmSync(one, { force: true });
  });
  const seeded = step("database", () => child("seed", { dist: installed, stateDir, repo: join(home, "projects", "shop") }, env, `${version}'s database`));
  if (existsSync(join(installed, "coding-workspace.js"))) {
    const at = Date.now();
    try {
      const pid = await killedCodingOwner({ dist: installed, databaseFile: seeded.databaseFile }, env);
      child("release", { candidate, candidateDist, databaseFile: seeded.databaseFile, pid }, env, "releasing the killed release's coding owner record");
    } catch (error) { throw Object.assign(error, { step: "stale coding owner" }); }
    steps.push(`stale coding owner released (${Math.round((Date.now() - at) / 1000)} s)`);
  }
  // The same database and installation, kept apart for the npm route.
  const npmHome = join(work, `home-${version}-npm`), npmPrefix = join(npmHome, "global"), npmState = join(npmHome, ".toolroll");
  cpSync(home, npmHome, { recursive: true, verbatimSymlinks: true });
  // From PERSON_PROOF_FROM on, the candidate deploys; before it, the candidate's code reads the older store and refuses
  // for exactly the missing proof (anything else, a crash included, fails the path).
  step("facts check", () => {
    const proved = atLeast(version, PERSON_PROOF_FROM);
    const fact = child("facts", { installed, candidate, databaseFile: seeded.databaseFile, evidenceRoot: seeded.evidenceRoot, runId: seeded.candidateRun, head: seeded.head, refusalAllowed: !proved }, env, "the deploy's facts check (the candidate's code over the installed store)");
    if (proved ? fact?.ok !== true : fact?.ok !== false || fact.why !== NO_PROOF_REFUSAL) throw Error(`the deploy's facts check over ${version} ended ${JSON.stringify(fact)}`);
  });

  // Below the candidate's floor the candidate refuses the database by design: its updater stops before anything is
  // switched and names the bridge release; that release, opened once, carries the database to the floor, and the path
  // goes on from it. Both routes (toolroll update here, npm i -g below) take the same road.
  let from = version, fromDist = installed;
  const floor = step("floor", () => child("schemas", { releaseDist: installed, candidateDist }, env, "reading both schema versions"));
  const belowFloor = Math.abs(floor.release) < floor.floor;
  const bridge = (home, prefix, env, databaseFile) => {
    step(`npm i -g ${BRIDGE}`, () => installPublished(BRIDGE, prefix, env, { over: true }));
    step(`toolroll status (${BRIDGE})`, () => must(sh(join(prefix, "bin", "toolroll"), ["status", "--db", databaseFile], { env, timeout: 120_000 }), `${BRIDGE}'s toolroll status over ${version}'s database`));
    return realpathSync(join(prefix, "lib", "node_modules", "toolroll", "dist"));
  };
  if (belowFloor) {
    step("stage (below the floor)", () => child("stage", { candidateDist, stateDir, databaseFile: seeded.databaseFile, from: { version, dist: installed }, version: candidateVersion, tarball }, env, "staging the update"));
    step("toolroll update refused (below the floor)", () => {
      const result = sh(process.execPath, [join(candidateDist, "bin.js"), "update", "--resume", "--db", seeded.databaseFile], { env, timeout: UPDATE_LIMIT_MS });
      const said = `${result.stdout ?? ""}\n${result.stderr ?? ""}\n${readJournalDetail(stateDir)}`;
      if (result.status === 0 || !said.includes(`update through v${BRIDGE} first`)) throw Error(`toolroll update over ${version}'s v${floor.release} database (floor v${floor.floor}) ended ${result.status}, without naming ${BRIDGE}:\n${tail(said)}`);
      if (realpathSync(join(prefix, "bin", "toolroll")) !== realpathSync(join(installed, "bin.js"))) throw Error("the refused update switched toolroll anyway");
    });
    fromDist = bridge(home, prefix, env, seeded.databaseFile);
    from = BRIDGE;
  }

  // toolroll update, by the candidate's own updater, then the switched command opens the database.
  const staged = step("stage", () => child("stage", { candidateDist, stateDir, databaseFile: seeded.databaseFile, from: { version: from, dist: fromDist }, version: candidateVersion, tarball }, env, "staging the update"));
  step("toolroll update", () => {
    const result = sh(process.execPath, [join(candidateDist, "bin.js"), "update", "--resume", "--db", seeded.databaseFile], { env, timeout: UPDATE_LIMIT_MS });
    if (result.signal === "SIGTERM" || result.error?.code === "ETIMEDOUT") throw Error(`toolroll update was still waiting after ${UPDATE_LIMIT_MS / 60_000} minutes:\n${tail(result.stdout)}\n${tail(readJournalDetail(stateDir))}`);
    must(result, "toolroll update");
    const j = JSON.parse(readFileSync(join(stateDir, "toolroll-update.json"), "utf8"));
    if (j.id !== staged.id || j.phase !== "complete") throw Error(`toolroll update ended ${j.phase}: ${j.detail}`);
  });
  step("toolroll status (updated)", () => {
    const linked = realpathSync(join(prefix, "bin", "toolroll"));
    if (linked !== realpathSync(join(staged.to, "bin.js"))) throw Error(`toolroll still runs ${linked}`);
    must(sh(join(prefix, "bin", "toolroll"), ["status", "--db", seeded.databaseFile], { env, timeout: 120_000 }), "toolroll status after the update");
  });
  const updated = step("inspect (updated)", () => child("inspect", { candidateDist: staged.to, databaseFile: seeded.databaseFile, evidenceRoot: seeded.evidenceRoot, completed: seeded.completed, leftoverRun: seeded.leftoverRun }, env, "reading the updated database"));
  const problems = [...completionProblems(seeded.completed, updated.after), ...updated.missing.map(name => `table ${name} was not created`)];
  if (updated.leftoverOpen !== 0) problems.push(`run #${seeded.leftoverRun}'s leftover record was not settled`);
  if (problems.length > 0) throw Object.assign(Error(`after toolroll update: ${problems.join("; ")}`), { step: "inspect (updated)" });

  // Back a version: the candidate writes text only its raised limits allow, then the person goes back.
  if (atLeast(version, ROLLBACK_FROM)) {
    const wrote = step("long text (candidate)", () => child("longText", { candidateDist: staged.to, databaseFile: seeded.databaseFile, repo: seeded.repo }, env, "the candidate writing long text"));
    // Without a schema change the release can still open the candidate's database (a reinstall of the older
    // package does exactly that): it reads the long text back whole. After a migration it refuses a newer schema by
    // design, so the only way back is the rollback below.
    const schemas = step("schemas", () => child("schemas", { releaseDist: fromDist, candidateDist: staged.to }, env, "reading both schema versions"));
    if (schemas.release >= schemas.candidate) {
      const read = step("rollback read", () => child("rollback", { dist: fromDist, databaseFile: seeded.databaseFile, task: wrote.task, flow: wrote.flow }, env, `${from} reading the candidate's long text`));
      if (!read.flow) throw Object.assign(Error(`${from} couldn't load the flow whose zone has ${wrote.instructions} characters of instructions`), { step: "rollback read" });
      if (read.goal !== wrote.goal || read.note !== wrote.note) throw Object.assign(Error(`${from} read a ${read.goal}-character goal and a ${read.note}-character note; the candidate wrote ${wrote.goal} and ${wrote.note}`), { step: "rollback read" });
      step("toolroll status (rollback read)", () => must(sh(process.execPath, [join(fromDist, "bin.js"), "status", "--db", seeded.databaseFile], { env, timeout: 120_000 }), `${from}'s toolroll status over the candidate's database`));
    }
    if (candidateVersion === from) {
      // A change not yet bumped past the newest release has its version, so there is no earlier version to go back to.
      // The updater must say so and leave the installation as it is; the release's own bump runs the full rollback.
      step("rollback refused (same version)", () => {
        const before = readFileSync(join(stateDir, "toolroll-update.json"), "utf8"), linked = realpathSync(join(prefix, "bin", "toolroll"));
        const result = sh(join(prefix, "bin", "toolroll"), ["update", "--rollback", "--yes", "--now", "--db", seeded.databaseFile], { env, timeout: UPDATE_LIMIT_MS });
        const said = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
        if (result.status !== 1 || !said.includes("There is no completed update to roll back.")) throw Error(`rolling ${from} back to itself ended ${result.status}:\n${tail(said)}`);
        if (readFileSync(join(stateDir, "toolroll-update.json"), "utf8") !== before || realpathSync(join(prefix, "bin", "toolroll")) !== linked) throw Error("the refused rollback changed the installation");
      });
    } else {
      // What a person runs: `toolroll update --rollback` puts back the release and the database backed up before the update.
      const rolled = step("toolroll update --rollback", () => {
        const result = sh(join(prefix, "bin", "toolroll"), ["update", "--rollback", "--yes", "--now", "--db", seeded.databaseFile], { env, timeout: UPDATE_LIMIT_MS });
        if (result.signal === "SIGTERM" || result.error?.code === "ETIMEDOUT") throw Error(`toolroll update --rollback was still waiting after ${UPDATE_LIMIT_MS / 60_000} minutes:\n${tail(result.stdout)}\n${tail(readJournalDetail(stateDir))}`);
        must(result, "toolroll update --rollback");
        const j = JSON.parse(readFileSync(join(stateDir, "toolroll-update.json"), "utf8"));
        if (j.kind !== "rollback" || j.phase !== "complete" || j.to.version !== from || !j.backupPath) throw Error(`toolroll update --rollback ended ${j.kind} ${j.phase}: ${j.detail}`);
        const linked = realpathSync(join(prefix, "bin", "toolroll"));
        if (linked !== realpathSync(join(fromDist, "bin.js"))) throw Error(`toolroll runs ${linked} after the rollback, not ${from}`);
        return { kept: j.backupPath };
      });
      step("toolroll status (rolled back)", () => must(sh(join(prefix, "bin", "toolroll"), ["status", "--db", seeded.databaseFile], { env, timeout: 120_000 }), `${from}'s toolroll status after the rollback`));
      step("toolroll ledger verify (rolled back)", () => must(sh(join(prefix, "bin", "toolroll"), ["ledger", "verify", "--db", seeded.databaseFile], { env, timeout: 120_000 }), `${from}'s toolroll ledger verify after the rollback`));
      const back = step("inspect (rolled back)", () => child("rolledBack", { dist: fromDist, databaseFile: seeded.databaseFile, kept: rolled.kept, evidenceRoot: seeded.evidenceRoot, completed: seeded.completed, task: wrote.task, flow: wrote.flow }, env, `${from} reading its database after the rollback`));
      const backProblems = completionProblems(seeded.completed, back.after);
      if (back.restoredHasTask) backProblems.push(`the restored database still holds ${wrote.task}, written after the update`);
      if (!back.keptHasTask) backProblems.push(`the copy set aside does not hold ${wrote.task}, written after the update`);
      if (backProblems.length > 0) throw Object.assign(Error(`after toolroll update --rollback: ${backProblems.join("; ")}`), { step: "inspect (rolled back)" });
      steps.push(`rollback discarded what was written after the update (task ${wrote.task}, flow ${wrote.flow}, ${back.ledgerSince} ledger entries), kept in ${basename(rolled.kept)}`);
    }
  }

  // npm i -g over the same release and database, then its toolroll status opens the database.
  const npmDatabase = join(npmState, "orders.db");
  const npmEnv = envFor(npmHome, npmPrefix);
  if (belowFloor) bridge(npmHome, npmPrefix, npmEnv, npmDatabase);
  step("npm i -g candidate", () => must(sh("npm", ["install", "--global", "--prefix", npmPrefix, tarball, "--no-audit", "--no-fund", "--no-color"], { env: npmEnv }), "npm install -g of the candidate"));
  step("toolroll status (npm)", () => must(sh(join(npmPrefix, "bin", "toolroll"), ["status", "--db", npmDatabase], { env: npmEnv, timeout: 120_000 }), "toolroll status after npm i -g"));
  const npmDist = realpathSync(join(npmPrefix, "lib", "node_modules", "toolroll", "dist"));
  const viaNpm = step("inspect (npm)", () => child("inspect", { candidateDist: npmDist, databaseFile: npmDatabase, evidenceRoot: join(npmState, "evidence"), completed: seeded.completed, leftoverRun: seeded.leftoverRun }, npmEnv, "reading the database after npm i -g"));
  const npmProblems = [...completionProblems(seeded.completed, viaNpm.after), ...viaNpm.missing.map(name => `table ${name} was not created`)];
  if (npmProblems.length > 0) throw Object.assign(Error(`after npm i -g: ${npmProblems.join("; ")}`), { step: "inspect (npm)" });
  return steps;
}

/** A failed version's own log for stderr: its header, then its last `max` bytes (the end says what failed). */
function versionLog(version, why, text, max = 16 * 1024) {
  const bytes = Buffer.from(String(text), "utf8");
  const kept = bytes.length <= max ? bytes.toString("utf8") : `… (the last ${max} bytes of ${bytes.length})\n${bytes.subarray(bytes.length - max).toString("utf8")}`;
  return `== upgrade ${version} failed (${why}); its own log:\n${kept.trimEnd()}`;
}

function readJournalDetail(stateDir) {
  try { const j = JSON.parse(readFileSync(join(stateDir, "toolroll-update.json"), "utf8")); return `${j.phase}: ${j.detail}`; } catch { return ""; }
}

async function main() {
  const candidate = resolve(flag("candidate") ?? dirname(dirname(SELF)));
  const candidateDist = join(candidate, "dist");
  if (!existsSync(join(candidateDist, "bin.js"))) throw Error(`${candidate} has no built dist; build it first.`);
  const candidateVersion = JSON.parse(readFileSync(join(candidate, "package.json"), "utf8")).version;
  const versions = versionsFor(candidate);
  const work = realpathSync(mkdtempSync(join(tmpdir(), "upgrade-path-")));
  console.log(`Upgrade path: ${versions.join(", ")} → ${candidateVersion} (${candidate})`);
  removeOnExit(work, { keep: args.includes("--keep") });
  let failed = 0;
  // The release check's inventory of versions, before any runs (check-results.mjs: only to its own pipe).
  result({ kind: "upgrade-inventory", versions });
  // A release check keeps going past a failure (docs/plans/release-once.md: no fail-fast on release runs); run by hand,
  // the first failure still stops the rest.
  const keepGoing = process.env.TOOLROLL_CHECK_KEEP_GOING === "1";
  const finished = new Set();
  try {
    const tarball = pack(candidate, work);
    toolsDir(work); // Shared tools, made (and recorded) before workers can race to create them.
    const lanes = upgradeLanes();
    console.log(`Upgrade workers: ${lanes}`);
    const slot = limiter(lanes), abort = new AbortController();
    await Promise.all(versions.map(version => slot(async () => {
      if (abort.signal.aborted) return;
      // Each version's output as it comes, every line tagged with its version, and kept whole: a failing version's own
      // log goes out (synchronously, on stderr) the moment it fails, before stopping the others can discard it.
      const own = [];
      let pending = "";
      const show = lines => { if (lines.length > 0) process.stdout.write(lines.map(line => `[${version}] ${line}\n`).join("")); };
      const one = await runSuite({ command: process.execPath,
        args: [SELF, "--path", JSON.stringify({ version, candidate, candidateDist, candidateVersion, tarball, work, keep: args.includes("--keep") })],
        signal: abort.signal,
        onData: chunk => { own.push(chunk); const lines = (pending + String(chunk)).split("\n"); pending = lines.pop(); show(lines); },
        onExit: (code, facts) => {
          if (code === 0 || facts?.stopped === true) return;
          const why = facts?.signal ? `exit ${code}, ended by ${facts.signal}` : facts?.timedOut ? `exit ${code}, timed out` : `exit ${code}`;
          writeNow(2, `${versionLog(version, why, Buffer.concat(own).toString("utf8"))}\n`);
          console.error(`TOOLROLL_CHECK_FAILURE upgrade ${version}: ${why}`);
          if (!keepGoing) abort.abort();
        },
      });
      if (pending !== "") show([pending]);
      if (one.code !== 0) { failed++; console.log(`✗ ${version} → ${candidateVersion}: ${one.stopped ? "stopped (another version failed)" : `exit ${one.code}${one.signal ? `, ended by ${one.signal}` : ""}`}; ${Math.round(one.ms / 1000)} s`); }
      if (!one.cancelled) { finished.add(version); result({ kind: "upgrade-version", version, state: one.code === 0 ? "passed" : "failed" }); }
    })));
  } finally {
    for (const version of versions) if (!finished.has(version)) result({ kind: "upgrade-version", version, state: "not-run" });
    result({ kind: "upgrade-end" });
    if (args.includes("--keep")) console.log(`kept: ${work}`); else rmSync(work, { recursive: true, force: true });
  }
  console.log(failed === 0 ? `upgrade path: ${versions.length} of ${versions.length} versions updated with no manual step` : `upgrade path: ${failed} of ${versions.length} versions failed`);
  process.exitCode = failed === 0 ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === SELF) {
  const modes = { path: async ({ version, keep, ...options }) => {
    const at = Date.now();
    const steps = await onePath(version, options);
    console.log(`✓ ${version} → ${options.candidateVersion}: ${steps.join(", ")}; ${Math.round((Date.now() - at) / 1000)} s`);
    // A passed version's homes (two installs, and the bridge release below the floor) go now, not at the end: the full
    // path is 130-odd versions and keeping them all filled CI's disk. --keep keeps them; a failed one keeps its own.
    if (keep !== true) for (const home of [`home-${version}`, `home-${version}-npm`]) rmSync(join(options.work, home), { recursive: true, force: true });
    return { version };
  }, seed, fresh, baseline, facts, stage, inspect, hold, release, longText, rollback, schemas, rolledBack };
  const mode = Object.keys(modes).find(name => args[0] === `--${name}`);
  if (mode) {
    modes[mode](JSON.parse(args[1])).then(value => { process.stdout.write(`\n${JSON.stringify(value)}\n`); }, error => { process.stderr.write(`${error?.stack ?? error}\n`); process.exitCode = 1; });
  } else {
    main().catch(error => { console.error(error?.stack ?? error); process.exitCode = 1; });
  }
}
