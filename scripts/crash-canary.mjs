#!/usr/bin/env node
/** Kill actual CLI workers at real process barriers; no clock injection or model calls.
 * Recovery retains the original work, then exposes Ready for explicit lead completion. */
import { isolatedEnvironment } from "./isolated-env.mjs";
import { checkedEnv, ownRoot } from "./e2e-kit.mjs";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, writeFileSync, mkdirSync, chmodSync, mkdtempSync, realpathSync, readdirSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createFixtureLead, completeFixtureAssignment } from "./canary-assertions.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fixtureSource = join(root, "scripts/fixtures/crash-process.mjs");
const bin = join(root, "dist/bin.js");
const stages = ["planning", "setup", "building", "repair", "after-commit", "verification"];
let selected = stages;
let rounds = 1;
let concurrency = 6;
let term = false;
let sigint = false;
let stopBeforeCrash = false;
let autoApprove = false;
let output = resolve("output/certification/crash.json");
for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i];
  if (arg === "--stage") selected = [process.argv[++i]];
  else if (arg === "--rounds") rounds = Number(process.argv[++i]);
  else if (arg === "--concurrency") concurrency = Number(process.argv[++i]);
  else if (arg === "--term") term = true;
  else if (arg === "--sigint") sigint = true;
  else if (arg === "--stop-before-crash") stopBeforeCrash = true;
  else if (arg === "--auto-approve") autoApprove = true;
  else if (arg === "--output") output = resolve(process.argv[++i]);
  else if (arg === "--help") { console.log("npm run certify:crash -- [--stage planning|setup|building|repair|after-commit|verification] [--auto-approve (planning only)] [--stop-before-crash | --term | --sigint (building only)] [--rounds 1] [--concurrency 6] [--output file]"); process.exit(0); }
  else throw new Error(`unknown argument ${arg}`);
}
assert(process.platform !== "win32", "SIGKILL fixture requires macOS or Linux; physical Windows remains a separate gate");
assert(selected.every(stage => stages.includes(stage)) && Number.isInteger(rounds) && rounds >= 1 && rounds <= 20, "invalid stages/rounds");
assert(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 20, "concurrency is 1..20");
assert(!(term && sigint), "choose either --term or --sigint");
const graceful = term || sigint;
assert(!graceful || (!stopBeforeCrash && selected.length === 1 && selected[0] === "building"), "--term and --sigint require --stage building");
assert(!stopBeforeCrash || selected.length === 1 && selected[0] === "building", "--stop-before-crash requires --stage building");
assert(!autoApprove || selected.length === 1 && selected[0] === "planning", "--auto-approve requires --stage planning");
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const base = realpathSync(mkdtempSync(join(tmpdir(), "standing-orders-crash-canary-")));
ownRoot(base);
// Copied into this run's own folder: a build's commands run in the agent guard, which hides Toolroll's package folder.
const fixture = join(base, "crash-process.mjs");
copyFileSync(fixtureSource, fixture);
const world = isolatedEnvironment({ root: base });
const gitBinary = realpathSync(join(world.tools, "git"));
const revision = execFileSync(gitBinary, ["rev-parse", "HEAD"], { cwd: root, env: checkedEnv(world.env), encoding: "utf8" }).trim();
const hash = () => {
  const h = createHash("sha256");
  const visit = path => { for (const name of readdirSync(path, { withFileTypes: true }).sort((a,b) => a.name.localeCompare(b.name))) {
    const p = join(path, name.name); if (name.isDirectory()) visit(p); else h.update(p.slice(root.length)).update(readFileSync(p));
  }};
  visit(join(root, "dist"));
  for (const file of ["scripts/crash-canary.mjs", "scripts/fixtures/crash-process.mjs", "scripts/canary-assertions.mjs", "package.json"]) h.update(file).update(readFileSync(join(root, file)));
  return h.digest("hex");
};
const runtime = hash();
const started = Date.now();
const cases = [];
const children = new Set();
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code !== "ESRCH") throw error; return false; } };
function start(args, options) {
  const child = spawn(process.execPath, [bin, ...args], { ...options, env: checkedEnv(options.env), stdio: ["ignore", "pipe", "pipe"] });
  children.add(child);
  let stdout = "", stderr = "";
  child.stdout.on("data", c => { stdout += c; }); child.stderr.on("data", c => { stderr += c; });
  const done = new Promise((resolvePromise, reject) => { child.on("error", reject); child.on("close", (code, signal) => { children.delete(child); resolvePromise({ code, signal, stdout, stderr }); }); });
  return { child, done };
}
async function until(predicate, ms, label) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const value = predicate(); if (value) return value; await sleep(25); }
  throw new Error(`timed out waiting for ${label}`);
}
async function workerExit(handle) {
  await until(() => !children.has(handle.child), 20_000, "worker exit after signal");
  return handle.done;
}
async function one(stage, round) {
  const dir = join(base, `${stage}-${round}`); mkdirSync(dir);
  const repo = join(dir, "repo"), control = join(dir, "control"), tools = join(dir, "bin"), home = join(dir, "home");
  for (const path of [repo, control, tools, home]) mkdirSync(path);
  mkdirSync(join(dir, "state"));
  const db = join(dir, "state", "orders.db"), pool = join(dir, "pool");
  const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
  // The approved commands are short wrappers in the control directory: a
  // proof's check ref is capped at 300 bytes, and the literal node + fixture
  // + control path exceeds that from a long checkout. `exec` keeps the
  // fixture's own pid as the checkpoint process.
  const wrapper = (name, kind) => {
    const path = join(tools, name);
    writeFileSync(path, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} ${kind} ${quote(control)} "$@"\n`);
    chmodSync(path, 0o700);
    return quote(path);
  };
  const check = wrapper("check", "check");
  const acceptance = [
    { id: "c1", statement: "The result file contains recovered and a newline.", evidence: ["changed-path"] },
    { id: "c2", statement: "The approved check passes.", evidence: ["check"] },
  ];
  writeFileSync(join(control, "config.json"), JSON.stringify({ stage, check, git: gitBinary, acceptance }));
  for (const kind of ["claude", "git"]) {
    const path = join(tools, kind);
    writeFileSync(path, `#!${process.execPath}\nprocess.env.SO_CRASH_CONTROL=${JSON.stringify(control)}; process.env.SO_CRASH_KIND=${JSON.stringify(kind)}; await import(${JSON.stringify(fixture)});\n`);
    chmodSync(path, 0o700);
  }
  const { env } = isolatedEnvironment({ root: dir, set: { NO_COLOR: "1" } });
  const opts = { cwd: repo, env };
  const git = args => execFileSync(gitBinary, args, { cwd: repo, env: checkedEnv(env), encoding: "utf8" }).trim();
  git(["init", "-q", "-b", "main"]); git(["config", "user.email", "fixture@example.invalid"]); git(["config", "user.name", "Crash Fixture"]);
  writeFileSync(join(repo, "README.md"), "Disposable crash fixture.\n"); git(["add", "."]); git(["commit", "-qm", "seed"]);
  const inspectGit = (cwd, args) => execFileSync(process.execPath, ["--input-type=module", "-e",
    'import { checkoutGitSync } from "./dist/teardown-git.js"; const [repo, cwd, ...args] = process.argv.slice(1); process.stdout.write(checkoutGitSync(cwd, args, { binding: { repo } }));',
    repo, cwd, ...args], { cwd: root, env: checkedEnv(env), encoding: "utf8" });
  const cli = async (args, accepted = [0]) => {
    const result = await start([...args, "--db", db, "--json"], opts).done;
    assert(accepted.includes(result.code), `${args.slice(0,2).join(" ")}: ${result.stdout} ${result.stderr}`);
    return JSON.parse(result.stdout);
  };
  const rows = sql => { const c = new DatabaseSync(db, { readOnly: true, timeout: 5_000 }); try { return c.prepare(sql).all(); } finally { c.close(); } };
  const readJournal = name => existsSync(join(control, name)) ? readFileSync(join(control, name), "utf8") : null;
  const events = () => (readJournal("events.jsonl") ?? "").split("\n").filter(Boolean).map(line => JSON.parse(line)).sort((a,b) => a.at - b.at);
  const owner = () => rows("SELECT r.id,r.session_id,c.incarnation,c.released_at FROM run r JOIN claim c ON c.lease_id=r.lease_id WHERE r.role='builder' ORDER BY r.id")[0];
  // The work is saved: its task is done or, where only a plan was asked for, the plan is.
  const saved = () => rows("SELECT 1 FROM run WHERE outcome IS NULL").length === 0 && rows(stage === "planning" && !autoApprove
    ? "SELECT 1 FROM run WHERE role='planner' AND outcome='built'" : "SELECT 1 FROM task WHERE id='work' AND state='done'").length > 0;
  const record = { stage, round, passed: false, checks: {}, retainedAt: dir };
  let worker, successor, checkpoint;
  try {
    await cli(["approver", "add", "fixture", "--password", "fixture-only-password"]);
    const auth = ["--as", "fixture", "--token", "fixture-only-password"];
    const registered = await cli(["runner", "register", "worker", "--repo", repo, ...auth]);
    writeFileSync(join(control,"token"), registered.token, { mode: 0o600 });
    for (const phase of ["plan", "build", "repair"]) await cli(["config", "set", phase, "--provider", "claude", "--model", "fixture", ...auth]);
    await cli(["verify", "set", "--repo", repo, "--command", check, "--timeout-seconds", "240", "--yes", ...auth]);
    if (stage === "setup") await cli(["setup", "set", "--repo", repo, "--command", wrapper("setup", "setup"), "--timeout-seconds", "240", "--yes", ...auth]);
    await cli(["task", "add", "Write result.txt containing recovered and a newline.", "--id", "work", "--repo", repo]);
    if (stage === "planning") {
      if (autoApprove) {
        await cli(["mode", "set", "--repo", repo, "--name", "standard", "--days", "1", "--auto-approve", "true", "--plan-auto", ...auth]);
        await cli(["task", "scope", "work", "--goal", "Write the result and verify it.", "--not", "No publication.", "--touches", "result.txt", "--acceptance", acceptance.map(c => `${c.statement}|${c.evidence.join(",")}`).join(";")]);
        const filed = await cli(["task", "show", "work"]);
        assert.equal(filed.scope.approvedAt, null);
        record.checks.filedScopeDigest = filed.scope.digest;
      }
      const requested = await cli(["task", "plan", "work", "--provider", "claude", "--model", "fixture", ...auth]);
      if (autoApprove) assert.equal(requested.autoPlan, true);
    } else {
      await cli(["task", "scope", "work", "--goal", "Write the result and verify it.", "--acceptance", acceptance.map(c => `${c.statement}|${c.evidence.join(",")}`).join(";")]);
      const preview = await cli(["task", "show", "work"]);
      await cli(["task", "approve", "work", "--yes", "--digest", preview.scope.digest, "--terms", preview.approvalTerms, ...auth]);
    }
    const workerArgs = ["watch", "--runner", "worker", "--token-file", join(control,"token"), "--repo", repo, "--pool", pool, "--tick-every", "200", "--reconcile-every", "500", "--bridge-every", "3600000", "--stop-grace", "1000", "--db", db, "--json"];
    worker = start([...workerArgs, "--for", "180000"], { ...opts, detached: sigint });
    worker.done.then(result => writeFileSync(join(control,"worker-result.json"), JSON.stringify(result)));
    checkpoint = await until(() => {
      const refused = rows("SELECT reason, handoff FROM run WHERE outcome IN ('refused','failed') LIMIT 1")[0];
      if (refused) throw Error(refused.handoff ?? `Launch failed (${refused.reason}). See control/worker-result.json.`);
      const checkpoint = readJournal("checkpoint.json");
      if (!checkpoint) return false;
      if (stage === "building") {
        const first = events().find(e => e.name === "provider-start" && e.phase === "build");
        const current = owner();
        if (!first || !current?.session_id) return false;
        assert.equal(first.resume, null);
        assert(current.incarnation && current.released_at === null);
        assert.equal(current.session_id, first.session);
        assert.equal(first.pid, JSON.parse(checkpoint).pid);
        record.checks.original = current;
      }
      return JSON.parse(checkpoint);
    }, 25000, `${stage} checkpoint and session`);
    record.checks.checkpoint = checkpoint;
    record.checks.preCrashRuns = rows("SELECT id,role,phase,outcome FROM run");
    if (stage === "repair") {
      const [parent, child] = rows("SELECT id,parent_run,lease_id,role,session_id,outcome FROM run ORDER BY id");
      assert.equal(parent.role, "builder");
      assert.equal(child.role, "repair");
      assert.equal(child.parent_run, parent.id);
      assert.equal(child.lease_id, parent.lease_id);
      assert.equal(parent.outcome, null);
      assert.equal(child.outcome, null);
      assert(parent.session_id && child.session_id === parent.session_id);
      record.checks.original = parent;
    }
    if (["after-commit", "verification"].includes(stage)) record.checks.committedBeforeCrash = inspectGit(checkpoint.cwd, ["rev-parse", "HEAD"]).trim();
    if (stopBeforeCrash) {
      // Freeze only the known worker handle: the independent provider keeps
      // writing, while the public CLI can save stop intent in SQLite. The
      // worker cannot observe or act on the stop before the deliberate crash.
      worker.child.kill("SIGSTOP");
      const target = record.checks.preCrashRuns.find(run => run.role === "builder" && run.outcome === null);
      assert(target, "no exact builder attempt at checkpoint");
      record.checks.stopTarget = target.id;
      await cli(["task", "stop", "work", "--run", String(target.id), ...auth]);
      assert.equal(rows("SELECT settled_at FROM run_stop")[0]?.settled_at, null, "an unobserved stop was already called settled");
    }
    const first = events().find(e => e.name === "provider-start" && e.phase === "build");
    if (sigint) {
      const group = worker.child.pid;
      assert(typeof group === "number" && group > 1 && children.has(worker.child) && worker.child.exitCode === null && worker.child.signalCode === null);
      process.kill(-group, "SIGINT");
    } else worker.child.kill(term ? "SIGTERM" : "SIGKILL");
    const killed = await workerExit(worker);
    if (graceful) assert.equal(killed.code, 0, killed.stderr);
    else assert.equal(killed.signal, "SIGKILL");
    record.checks.workerKilled = !graceful;
    record.checks.childSurvived = alive(checkpoint.pid);
    if (graceful) {
      assert(!record.checks.childSurvived, "agent survived the worker's graceful shutdown");
      const [ended] = rows("SELECT outcome,reason FROM run WHERE role='builder' ORDER BY id");
      assert.equal(ended.outcome, "failed");
      assert.equal(ended.reason, "interrupted");
      assert.equal(rows("SELECT 1 FROM run_stop").length, 0);
      assert.equal(rows("SELECT strikes FROM task_ref WHERE external_id='work'")[0].strikes, 0);
    } else assert(record.checks.childSurvived, "external checkpoint process did not survive the worker");
    if (stage === "after-commit") writeFileSync(join(control,"released"), "commit subprocess already finished its write\n");
    if (!graceful) {
      const lease = rows("SELECT expires_at FROM watch_lease")[0];
      const busy = await start([...workerArgs, "--for", "100"], opts).done;
      assert.equal(JSON.parse(busy.stdout).reason, "watch-busy");
      record.checks.beforeExpiry = "refused";
      console.log(`${stage}/${round}: worker killed; waiting for its real watch lease to expire`);
      while (Date.now() <= Date.parse(lease.expires_at) + 100) await sleep(Math.min(1000, Date.parse(lease.expires_at) + 110 - Date.now()));
    }
    if (stopBeforeCrash) {
      assert(alive(checkpoint.pid), "orphan must remain live while testing recovery");
      assert.equal(rows("SELECT settled_at FROM run_stop")[0]?.settled_at, null, "dead worker was mistaken for dead provider");
      const refused = await cli(["task", "resume", "work", "--run", String(record.checks.stopTarget), ...auth], [3]);
      assert.equal(refused.ok, false, "resume admitted work over the live orphan");
      record.checks.resumeWhileOrphanLives = refused.reason;
      assert.equal(rows("SELECT resumed_at FROM run_stop")[0]?.resumed_at, null);
    }
    // After SIGKILL the external process stays alive during takeover. Expiry must never
    // by itself grant a second writer access to that checkout.
    // Where the next worker must finish the build, it stays up until its commit and check are saved. Ending it part way
    // is a second, clean stop: the worker after it resumes that build, or its check is recorded as stopped.
    const finishBuild = graceful || ["repair", "after-commit"].includes(stage) || stage === "building" && !stopBeforeCrash;
    successor = start([...workerArgs, "--for", finishBuild ? "15000" : "800"], opts);
    const probeEnd = Date.now() + (finishBuild ? 20_000 : 6000);
    if (stage === "repair") {
      // Only takeover may stop the original repair. Releasing the fixture would mask a missed stop.
      await until(() => !alive(checkpoint.pid), probeEnd - Date.now(), "successor to stop the repair");
    }
    if (stage === "building" && !stopBeforeCrash) {
      const prior = record.checks.original;
      const observed = await until(() => {
        const current = owner();
        if (current.incarnation && current.incarnation !== prior.incarnation && !current.released_at) return current;
        return events().find(e => e.name === "provider-start" && e.phase === "build" && e.pid !== first.pid);
      }, probeEnd - Date.now(), "adoption or resumed builder");
      if (graceful) assert.notEqual(observed.id, prior.id, "expected a new attempt after shutdown");
      if (observed.id === prior.id) {
        assert(alive(first.pid), "original agent died before adoption");
        assert.equal(observed.session_id, first.session);
        record.checks.adopted = observed;
      }
      writeFileSync(join(control,"released"), "finish after takeover\n");
    }
    while (children.has(successor.child) && Date.now() < probeEnd && !(finishBuild && saved())) await sleep(25);
    successor.child.kill("SIGTERM");
    writeFileSync(join(control,"takeover-result.json"), JSON.stringify(await workerExit(successor)));
    record.checks.overlappingWriters = events().filter(e => e.name === "overlapping-writer");
    if (stopBeforeCrash) {
      // Takeover carries out the saved stop: it ends the orphan itself, and only then is the stop settled.
      await until(() => !alive(checkpoint.pid), 5000, "takeover to stop the orphan");
    }
    writeFileSync(join(control,"released"), "release fixture process\n");
    await until(() => !alive(checkpoint.pid), 5000, `${stage} external process exit`);
    const before = await cli(["task", "show", "work"]);
    record.checks.afterTakeover = { state: before.task.state, dispatch: before.dispatch, runs: before.runs.map(r => ({ id:r.id,role:r.role,outcome:r.outcome,reason:r.reason })) };
    if (stopBeforeCrash) {
      // A normal recovery pass settles the stop. Only the operator's
      // subsequent exact-attempt resume clears the stop hold.
      writeFileSync(join(control,"quiescent-recovery.json"), JSON.stringify(await start([...workerArgs, "--for", "800"], opts).done));
      assert.notEqual(rows("SELECT settled_at FROM run_stop")[0]?.settled_at, null, "the stop was not settled after its agent ended");
      await cli(["task", "resume", "work", "--run", String(record.checks.stopTarget), ...auth]);
      assert.notEqual(rows("SELECT resumed_at FROM run_stop")[0]?.resumed_at, null);
    }
    // A build lost after its handoff was taken waits like a failed one before it goes on (operate.ts endLostBuild).
    const waiting = () => rows("SELECT until FROM hold WHERE owner_kind='backoff'")[0]?.until ?? null;
    if (stage === "verification") {
      // Its check held the build until just now, so only this worker can hand it back.
      successor = start([...workerArgs, "--for", "15000"], opts);
      await until(() => !children.has(successor.child) || waiting(), 20_000, "the lost build's hand-back");
      successor.child.kill("SIGTERM");
      writeFileSync(join(control,"hand-back-result.json"), JSON.stringify(await workerExit(successor)));
    }
    const waits = waiting();
    record.checks.recoveryWait = waits;
    if (["after-commit", "verification"].includes(stage)) assert(waits, "the lost build goes on without a wait");
    if (waits) {
      assert(Date.parse(waits) - Date.now() <= 60_000, "a first recovery waits a minute at most");
      while (Date.now() <= Date.parse(waits)) await sleep(Math.min(1000, Date.parse(waits) + 10 - Date.now()));
    }
    // This one too stays up until the work is saved, and never past its own 15 seconds.
    successor = start([...workerArgs, "--for", "15000"], opts);
    await until(() => !children.has(successor.child) || saved(), 20_000, "recovery worker");
    successor.child.kill("SIGTERM");
    writeFileSync(join(control,"recovery-result.json"), JSON.stringify(await workerExit(successor)));
    const after = await cli(["task", "show", "work"]);
    const runsBeforeDuplicate = rows("SELECT id FROM run ORDER BY id");
    const duplicate = await cli(["tick", "--runner", "worker", "--token", registered.token, "--repo", repo, "--pool", pool], [3]);
    assert.equal(duplicate.reason, stage === "planning" && !autoApprove ? "nothing-dispatched" : "empty");
    assert.deepEqual(rows("SELECT id FROM run ORDER BY id"), runsBeforeDuplicate);
    record.checks.duplicateDispatch = stage === "planning" && !autoApprove ? "refused-unapproved" : "refused-empty";
    if (autoApprove) {
      assert.equal(after.scope.digest, record.checks.filedScopeDigest);
      assert.equal(after.scope.approvedDigest, record.checks.filedScopeDigest);
      assert.equal(after.scope.approvalBasis, "mode");
      assert.equal(after.task.state, "done");
      const approvals = rows("SELECT action,outcome FROM action_ledger WHERE action='plan auto-approval'");
      assert.deepEqual(approvals.map(row => row.outcome), ["approved"]);
      record.checks.autoApproval = { approvals, humanActionsAfterPlanningStarted: 0, criteria: after.proofMatrix };
    }
    record.checks.final = { state: after.task.state, scope: !!after.scope, proof: after.proofVerdict, dispatch: after.dispatch,
      runs: after.runs.map(r => ({ id:r.id, role:r.role, outcome:r.outcome, reason:r.reason, parent:r.parentRun, head:r.headRevision })) };
    record.checks.events = events();
    if (stage === "building" && !stopBeforeCrash) {
      const starts = events().filter(e => e.name === "provider-start" && e.phase === "build");
      assert.equal(starts.length, record.checks.adopted ? 1 : 2);
      if (!record.checks.adopted) {
        assert.equal(starts[1].resume, first.session);
        assert.equal(starts[1].previousGone, true);
        assert.equal(starts[1].cwd, first.cwd);
        assert.equal(starts[1].draft, "recovered\n");
      }
      assert(!events().some(e => e.name === "overlapping-writer"), "concurrent agents");
    }
    if (stage === "repair") {
      const starts = events().filter(e => e.name === "provider-start" && e.phase === "build");
      assert.equal(starts.length, 3, "expected builder, interrupted repair and one resumed attempt");
      assert.equal(starts[1].pid, checkpoint.pid);
      assert.equal(starts[1].resume, starts[0].session);
      assert.equal(starts[2].resume, starts[0].session);
      assert.equal(starts[2].previousGone, true);
      assert.equal(starts[2].cwd, starts[0].cwd);
      assert.equal(starts[2].draft, "recovered\n");
      const original = rows("SELECT reason FROM run ORDER BY id LIMIT 2");
      assert.deepEqual(original.map(r => r.reason), ["interrupted", "interrupted"]);
      assert.equal(rows("SELECT strikes FROM task_ref WHERE external_id='work'")[0].strikes, 0);
    }
    record.checks.openRuns = rows("SELECT id,role FROM run WHERE outcome IS NULL");
    const failures = [];
    if (record.checks.overlappingWriters.length) failures.push("a successor provider started while an earlier writer still lived");
    if (record.checks.openRuns.length) failures.push("interrupted runs remain open after restart");
    if (stage === "planning" && !after.scope) failures.push("the interrupted planning request did not resume");
    if (stage !== "planning" && after.task.state !== "done") failures.push("the preserved draft/commit did not finish");
    if (stage !== "planning" || autoApprove) {
      const finalHead = inspectGit(repo, ["rev-parse", "toolroll/work"]).trim();
      assert.equal(inspectGit(repo, ["show", `${finalHead}:result.txt`]), "recovered\n");
      assert.equal(events().filter(e => e.name === "commit").length, 1, "recovery must not create a duplicate commit");
      if (record.checks.committedBeforeCrash) assert.equal(finalHead, record.checks.committedBeforeCrash, "recovery must retain the original commit");
      record.checks.finalHead = finalHead;
      const build = after.runs.find(run => run.role === "builder" && run.headRevision === finalHead && run.outcome !== null);
      assert(build, "the retained candidate has no finished builder");
      // Only a built result is reviewed and published.
      if (record.checks.committedBeforeCrash) assert.equal(build.outcome, "built", "the recovered commit did not end as a build");
      assert.equal(rows("SELECT strikes FROM task_ref WHERE external_id='work'")[0].strikes, 0, "recovery charged a strike");
      const leadFile = await createFixtureLead(cli, { repo, auth, tokenFile: join(control, "lead.token") });
      record.checks.completion = await completeFixtureAssignment(cli, "work", leadFile, { head: finalHead, runId: build.id });
      assert.equal(after.runs.filter(run => run.role === "reviewer").length, 0, "recovery started a retired reviewer");
    }
    record.failures = failures;
    record.passed = failures.length === 0;
  } catch (error) { record.error = error.stack; }
  finally {
    writeFileSync(join(control,"released"), "fixture cleanup\n");
    for (const handle of [worker,successor]) if (handle && handle.child.exitCode === null && handle.child.signalCode === null) { handle.child.kill("SIGKILL"); await workerExit(handle); }

    writeFileSync(join(dir,"result.json"), JSON.stringify(record,null,2));
  }
  cases.push(record);
  console.log(`${stage}/${round}: ${record.passed ? "PASS" : "FAIL"} ${record.failures?.join("; ") ?? record.error?.split("\n")[0] ?? ""}`);
}
const pending = Array.from({ length: rounds }, (_, i) => selected.map(stage => ({ stage, round: i + 1 }))).flat();
await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, async () => {
  while (pending.length) { const next = pending.shift(); await one(next.stage, next.round); }
}));
const certificate = { version:1, passed: cases.every(c=>c.passed) && hash()===runtime, sourceCommit:revision, runtimeSha256:runtime, runtimeUnchanged:hash()===runtime,
  term, sigint, stopBeforeCrash, autoApprove,
  platform:process.platform, node:process.versions.node, durationSeconds:(Date.now()-started)/1000, cases, retainedAt:base,
  scope:sigint ? "SIGINT to the watch process group at the live builder checkpoint." : term ? "SIGTERM of a watch at the live builder checkpoint." : "Actual public-CLI watch processes killed with SIGKILL at deterministic planning, setup, build, repair, commit and verification checkpoints; normal 90-second lease expiry; real git, SQLite, subprocesses and successor watch. Ready work is explicitly inspected and marked Complete without another provider run or rewriting checks. Provider responses are fixtures, not model calls.",
  exclusions:["real-provider recovery", "Windows", "reboot", "detached descendants", "power-loss filesystem durability"] };
mkdirSync(dirname(output), { recursive:true }); writeFileSync(output, JSON.stringify(certificate,null,2)+"\n");
console.log(`Certificate: ${output}`);
if (!certificate.passed) process.exitCode=1;
