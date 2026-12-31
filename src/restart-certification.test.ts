/**
 * Restart certification (plan acceptance 7): the baseline records boot,
 * runtime, service and custody without a secret; verification against the
 * same database reports the boot identity as the OS gives it, demands a
 * FRESH heartbeat over a merely loaded service, settles what a verified
 * previous boot left pending by the controller's own rules, refuses to
 * force what it cannot prove, and never reboots anything.
 */

import { afterAll, afterEach, describe, expect, test } from "vitest";
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { hostname } from "node:os";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openStore, SCHEMA_VERSION, type Store } from "./store.js";
import { acquireWatchLeaseAuthed, register } from "./runner.js";
import { acquire } from "./claim.js";
import { injectBootIdentity } from "./boot-identity.js";
import { installedServiceDefinition, planDaemon, type DaemonPlan } from "./daemon.js";
import { assertNoSecret, recordRestartBaseline as recordBaseline, RESTART_LIMITS, restartRuntimeDigest, verifyRestartRecovery as verifyRecovery, type BaselineInputs, type VerifyInputs } from "./restart-certification.js";
import { runOperate, EXIT } from "./operate.js";
// `tick` loads this whole graph before its first step: loaded here with the rest, never on one test's clock.
import "./operate-services.js";
import { run as exec } from "./exec.js";
import type { Runner } from "./builder.js";
import { diagnoseTaskDispatch } from "./dispatch.js";
import { workIndexTask } from "./work-index.js";
import { requestTaskStop } from "./task-control.js";
import { vanishedStopOf } from "./vanished-retry.js";
import { parseReport, REPORT_LIMITS } from "./scout-report.js";
import { routeDigestOf } from "./phase-routing.js";
import { cliApprover } from "../test/cli-world.js";
import { allowWhereUnfenced } from "../test/unfenced-test-support.js";
import { AGENT_SAID, concludeDone, OK as TICK_OK, registerRunner } from "../test/tick-kit.js";
import { termsArgs } from "../test/approval-terms.js";
import { fakePid } from "../test/fake-pid.js";
import { useOwnEngine } from "../test/own-engine.js";

const BOOT_A = "4cdea6bb-1ac8-4e7c-bfcf-646f89b8a8a7";
const BOOT_B = "9b1d0e2f-3a4b-4c5d-8e6f-a1b2c3d4e5f6";
const OK = { code: 0, stdout: "", stderr: "", timedOut: false, notFound: false };
const REPO = resolve("/repo");
// The witness is this live process: anchor its whole fixture timeline after
// the real process birth, including observation, finish and heartbeat times.
const T0 = new Date();
const host = hostname();
const servicePid = fakePid(1), restartedServicePid = fakePid(2);

function scripted(answers: Record<string, { code?: number; stdout?: string }>) {
  return async (file: string, args: readonly string[]) => {
    const key = `${file} ${args.join(" ")}`;
    const match = Object.entries(answers).find(([prefix]) => key.startsWith(prefix));
    return { ...OK, ...match?.[1] };
  };
}

describe("restart certification", () => {
  let store: Store;
  let dir: string;
  let token = "";

  // Exercise the real fresh-byte fingerprint without reopening the Node binary
  // and this entire source tree for every boot/custody assertion on Windows.
  const runtimeDigest = (): string => restartRuntimeDigest(join(dir, "node"), join(dir, "runtime"));
  const recordRestartBaseline = (inputs: BaselineInputs) => recordBaseline({ ...inputs, runtimeDigest });
  const verifyRestartRecovery = (inputs: VerifyInputs) => verifyRecovery({ ...inputs, runtimeDigest });

  afterEach(() => {
    injectBootIdentity(null);
    store?.close();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  });

  /** A runner, a running task with an open run under a live claim, and a stop pending on a witness of boot A. */
  function seed(): { runId: number; taskRef: number; plan: DaemonPlan } {
    dir = mkdtempSync(join(tmpdir(), "so-restart-cert-"));
    mkdirSync(join(dir, "runtime"));
    writeFileSync(join(dir, "node"), "fixture executable\n");
    writeFileSync(join(dir, "runtime", "controller.js"), "export const version = 1;\n");
    store = openStore(join(dir, "orders.db"));
    const registration = register(store, { name: "r", host, capacity: 1, repos: [REPO], now: T0 });
    token = registration.token;
    store.createTask({ id: "t", title: "t" }, T0);
    const taskRef = store.refFor("built-in", "t").id;
    store.placeTask(taskRef, REPO);
    const claimed = acquire(store, taskRef, "r", { token, now: T0, ttlMs: 3_600_000, newLeaseId: () => "lease" });
    if (!claimed.ok) throw new Error(claimed.reason);
    // The dispatcher moves a claimed task to running; a bare claim here does not.
    store.raw().prepare("UPDATE task SET state = 'running' WHERE id = 't'").run();
    const runId = store.startRun({ taskRef, leaseId: "lease", runner: "r", branch: "b", worktree: "/w", now: T0, route: { routeDigest: "legacy", phase: "build", provider: "claude", model: null, chosen: "legacy" } });
    const asked = store.requestRunStop({ runId, taskRef, by: "alex", via: "cli" }, T0);
    if (!asked.ok) throw new Error(asked.reason);
    store.raw().prepare("INSERT INTO run_process (run, pid, host, process_group, observed_at, boot_id) VALUES (?, ?, ?, 1, ?, ?)").run(runId, process.pid, host, T0.toISOString(), BOOT_A);
    const plan = planDaemon({ platform: "darwin", bin: process.execPath, binArgs: [], runner: "r", repo: REPO, configDir: dir, watchFlags: [], home: dir, pathEnv: "/usr/bin" });
    if ("error" in plan) throw new Error(plan.error);
    return { runId, taskRef, plan };
  }

  test("c6: the baseline records boot, runtime, service, containment and live custody — and never a credential", async () => {
    const { runId, plan } = seed();
    injectBootIdentity({ ok: true, id: BOOT_A, source: "injected" });
    const baseline = await recordRestartBaseline({ store, now: T0, packageVersion: "0.4.3", service: { definition: plan, run: scripted({ "launchctl print gui": { code: 0, stdout: `pid = ${servicePid}\n` } }) } });
    expect(baseline).toMatchObject({
      version: 2,
      host,
      boot: { id: BOOT_A, source: "injected", problem: null },
      runtime: { nodeVersion: process.version, execPath: process.execPath, packageVersion: "0.4.3" },
      containment: { policy: "observed", mode: "observed" },
      service: { label: plan.label, state: "running", pid: servicePid },
      database: { schemaVersion: SCHEMA_VERSION, runningTasks: ["t"], openRuns: [{ id: runId, role: "builder", runner: "r" }], pendingStops: [{ run: runId, problem: expect.stringContaining("still open") }], witnesses: [{ run: runId, pid: process.pid, bootId: BOOT_A }] },
      limits: RESTART_LIMITS,
    });
    expect(baseline.runtime.digest).toBe(createHash("sha256")
      .update("fixture executable\n").update("controller.js").update("export const version = 1;\n").digest("hex"));
    // Cover the production default once as well: no injected reader, real Node
    // and module files. The remaining cases use the bounded runtime fixture.
    const actualRuntime = (await recordBaseline({ store, now: T0 })).runtime;
    expect(actualRuntime).toMatchObject({ execPath: process.execPath, nodeVersion: process.version });
    expect(actualRuntime.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(actualRuntime.digest).not.toBe(baseline.runtime.digest);
    expect(baseline.limits.join(" ")).toContain("FileVault");
    expect(baseline.limits.join(" ")).toContain("enable-linger");
    expect(baseline.limits.join(" ")).toContain("logon trigger");
    expect(baseline.limits.join(" ")).toContain("never reboots");
    const json = JSON.stringify(baseline);
    expect(json).not.toContain(token);
    const hash = String(store.raw().prepare("SELECT credential_hash FROM runner WHERE name = 'r'").get()?.["credential_hash"]);
    expect(json).not.toContain(hash);
    expect(() => assertNoSecret(json, [token, hash])).not.toThrow();
    expect(() => assertNoSecret(`${json}${token}`, [token])).toThrow(/credential/);
    // An unknown boot is recorded as exactly that.
    injectBootIdentity({ ok: false, reason: "unsupported-platform", detail: "win32 exposes no per-boot identity" });
    expect((await recordRestartBaseline({ store, now: T0 })).boot).toEqual({ id: null, source: null, problem: "win32 exposes no per-boot identity" });
  });

  test("c6: after a VERIFIED boot change the old boot's custody settles by the controller's own rules, and a fresh heartbeat plus a running service pass", async () => {
    const { runId, plan } = seed();
    injectBootIdentity({ ok: true, id: BOOT_A, source: "injected" });
    const baseline = await recordRestartBaseline({ store, now: T0, service: { definition: plan, run: scripted({ "launchctl print gui": { code: 0, stdout: `pid = ${servicePid}\n` } }) } });

    // The run ends under the OLD boot with its witness still a live pid: the
    // stop stays pending, exactly as a crashed worker leaves it.
    const later = new Date(T0.getTime() + 5 * 60_000);
    store.releaseClaimsOf("r", later);
    store.finishRun(runId, { outcome: "failed", reason: "interrupted", now: later });
    expect(store.stopOf(runId)?.settledAt).toBeNull();
    // "Reboot": a new boot id; the watch that came back beats afresh.
    injectBootIdentity({ ok: true, id: BOOT_B, source: "injected" });
    store.touchRunner("r", later);

    const digest = /<key>STANDING_ORDERS_SERVICE_DIGEST<\/key>\s*<string>([a-f0-9]{64})/.exec(plan.unitContent)?.[1];
    const verified = await verifyRestartRecovery({ store, baseline, now: later, expect: "reboot", service: { definition: plan, run: scripted({ "launchctl print gui": { code: 0, stdout: `pid = ${restartedServicePid}\nSTANDING_ORDERS_SERVICE_DIGEST => ${digest}\n` } }) } });
    const byName = Object.fromEntries(verified.checks.map(check => [check.name, check]));
    expect(verified.bootChanged).toBe(true);
    expect(byName["boot-identity"]).toMatchObject({ ok: true, detail: expect.stringContaining(`${BOOT_A} → ${BOOT_B}`) });
    expect(byName["service"]).toMatchObject({ ok: true });
    expect(byName["heartbeat"]).toMatchObject({ ok: true, detail: expect.stringContaining("fresh live heartbeat") });
    expect(byName["pending-stops"]).toMatchObject({ ok: true, detail: expect.stringContaining("every pending stop settled") });
    expect(byName["open-runs"]).toMatchObject({ ok: true });
    expect(byName["old-boot-custody"]).toMatchObject({ ok: true, detail: expect.stringContaining("proven gone by boot identity") });
    expect(byName["tasks"]).toMatchObject({ ok: true });
    expect(verified.ok).toBe(true);
    expect(store.stopOf(runId)?.settledAt).not.toBeNull();
    expect(store.stopOf(runId)?.settlement).toBe("recovered");
    const oldLoaded = await verifyRestartRecovery({ store, baseline, now: later, expect: "reboot", service: { definition: plan, run: scripted({ "launchctl print gui": { code: 0, stdout: `pid = ${restartedServicePid}\n` } }) } });
    expect(oldLoaded.checks.find(check => check.name === "service")?.ok).toBe(false);
    expect(oldLoaded.ok).toBe(false);
  });

  test("c6: the same boot is reported as such — a reboot expectation fails honestly, a login expectation passes — and a live pid keeps the stop pending, unforced", async () => {
    const { runId, plan } = seed();
    injectBootIdentity({ ok: true, id: BOOT_A, source: "injected" });
    const baseline = await recordRestartBaseline({ store, now: T0, service: { definition: plan, run: scripted({ "launchctl print gui": { code: 0, stdout: `pid = ${servicePid}\n` } }) } });
    const later = new Date(T0.getTime() + 60_000);
    store.releaseClaimsOf("r", later);
    store.finishRun(runId, { outcome: "failed", reason: "interrupted", now: later });
    store.touchRunner("r", later);

    const reboot = await verifyRestartRecovery({ store, baseline, now: later, expect: "reboot", service: { definition: plan, run: scripted({ "launchctl print gui": { code: 0, stdout: `pid = ${servicePid}\n` } }) } });
    const rebootChecks = Object.fromEntries(reboot.checks.map(check => [check.name, check]));
    expect(reboot.bootChanged).toBe(false);
    expect(rebootChecks["boot-identity"]).toMatchObject({ ok: false, detail: expect.stringContaining("has NOT happened") });
    // The witness is THIS process's pid — alive under the same boot — so the
    // stop stays pending with its exact reason; nothing forces it.
    expect(rebootChecks["pending-stops"]).toMatchObject({ ok: false, detail: expect.stringContaining("may still be running") });
    expect(rebootChecks["old-boot-custody"]).toMatchObject({ ok: true, detail: expect.stringContaining("judged by their probes") });
    expect(reboot.ok).toBe(false);
    expect(store.stopOf(runId)?.settledAt).toBeNull();

    const login = await verifyRestartRecovery({ store, baseline, now: later, expect: "login", service: { definition: plan, run: scripted({ "launchctl print gui": { code: 0, stdout: `pid = ${servicePid}\n` } }) } });
    expect(Object.fromEntries(login.checks.map(check => [check.name, check.ok]))["boot-identity"]).toBe(true);
  });

  test("c6: a loaded-but-not-running service, a stale heartbeat, a missing runtime and an unknown boot are each named, never glossed", async () => {
    const { runId, plan } = seed();
    injectBootIdentity({ ok: true, id: BOOT_A, source: "injected" });
    const baseline = await recordRestartBaseline({ store, now: T0, service: { definition: plan, run: scripted({ "launchctl print gui": { code: 0, stdout: `pid = ${servicePid}\n` } }) } });
    injectBootIdentity({ ok: false, reason: "unreadable", detail: "sysctl failed" });
    const later = new Date(T0.getTime() + 60_000);
    store.finishRun(runId, { outcome: "failed", reason: "interrupted", now: later });
    const broken = { ...plan, bin: join(dir, "no-such-node") };
    const verified = await verifyRestartRecovery({ store, baseline, now: later, service: { definition: broken, run: scripted({ "launchctl print gui": { code: 0, stdout: "state = waiting\n" } }) } });
    const byName = Object.fromEntries(verified.checks.map(check => [check.name, check]));
    expect(verified.bootChanged).toBeNull();
    expect(byName["boot-identity"]).toMatchObject({ ok: false, detail: expect.stringContaining("no reboot is claimed") });
    expect(byName["service"]).toMatchObject({ ok: false, detail: expect.stringContaining("loaded, not currently running") });
    expect(byName["service"]?.detail).toContain("runtime");
    expect(byName["heartbeat"]).toMatchObject({ ok: false, detail: expect.stringContaining("a loaded service is not a working controller") });
    expect(verified.ok).toBe(false);
  });

  test("a different database, changed runtime, missing stop, and incomplete completion task each refuse certification", async () => {
    const { runId } = seed();
    injectBootIdentity({ ok: true, id: BOOT_A, source: "injected" });
    const baseline = await recordRestartBaseline({ store, now: T0, runnerName: "r", completionTasks: ["t"] });
    const later = new Date(T0.getTime() + 60_000);
    const other = openStore(join(dir, "other.db"));
    try {
      const wrong = await verifyRestartRecovery({ store: other, baseline, now: later });
      expect(wrong.checks.find(check => check.name === "database")?.ok).toBe(false);
      expect(wrong.checks.find(check => check.name === "pending-stops")?.ok).toBe(false);
      expect(wrong.ok).toBe(false);
    } finally { other.close(); }
    // The same path and byte length now contain a different runtime. A cached
    // digest would miss this; verification must actually read the changed bytes.
    writeFileSync(join(dir, "runtime", "controller.js"), "export const version = 2;\n");
    const result = await verifyRestartRecovery({ store, baseline, now: later, recover: false });
    expect(result.checks.find(check => check.name === "runtime")?.ok).toBe(false);
    expect(result.checks.find(check => check.name === "completion:t")?.ok).toBe(false);
    expect(store.stopOf(runId)?.settledAt).toBeNull();
    register(store, { name: "unrelated", host, capacity: 1, repos: [REPO], now: later });
    const unrelated = await verifyRestartRecovery({ store, baseline, now: later, recover: false });
    expect(unrelated.checks.find(check => check.name === "heartbeat")?.ok).toBe(false);
  });

  test("c6: the installed definition is read back from the unit on disk for the certificate's service view", () => {
    dir = mkdtempSync(join(tmpdir(), "so-restart-cert-unit-"));
    store = openStore(":memory:");
    expect(installedServiceDefinition({ label: "com.standing-orders.watch.x", platform: "darwin", home: dir })).toBeNull();
    const plan = planDaemon({ platform: "darwin", bin: "/opt/node/bin/node", binArgs: ["/opt/so/dist/bin.js"], runner: "r", repo: REPO, configDir: dir, watchFlags: [], home: dir, pathEnv: "/usr/bin" });
    if ("error" in plan) throw new Error(plan.error);
    mkdirSync(join(dir, "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(plan.unitPath, plan.unitContent);
    const installed = installedServiceDefinition({ label: plan.label, platform: "darwin", home: dir });
    expect(installed).toMatchObject({ label: plan.label, bin: process.execPath, entry: expect.stringContaining("controller-service.js"), logPath: plan.logPath, unitContent: plan.unitContent });
    const linux = planDaemon({ platform: "linux", bin: "/opt/node/bin/node", binArgs: ["/opt/so/dist/bin.js"], runner: "r", repo: REPO, configDir: dir, watchFlags: [], home: dir, pathEnv: "/usr/bin" });
    if ("error" in linux) throw new Error(linux.error);
    mkdirSync(join(dir, ".config", "systemd", "user"), { recursive: true });
    writeFileSync(linux.unitPath, linux.unitContent);
    expect(installedServiceDefinition({ label: linux.label, platform: "linux", home: dir })).toMatchObject({ bin: "/opt/node/bin/node", entry: "/opt/so/dist/bin.js", logPath: linux.logPath });
  });
});

describe("worker restart auto-resume on no-budget tasks", () => {
  const BASE_TIME = new Date("2026-12-06T08:00:00.000Z");
  let baseDir: string;
  let repo: string;
  let db: string;
  let pool: string;
  let lines: string[] = [];

  // A worker's own engine answers its git guards' checks.
  useOwnEngine();

  /** Every process started off this thread's loop while `work` ran, as its command line. */
  async function processesDuring(work: () => Promise<void>): Promise<string[]> {
    const started: ChildProcess[] = [];
    const note = (message: unknown): void => { started.push((message as { process: ChildProcess }).process); };
    subscribe("child_process", note);
    try { await work(); } finally { unsubscribe("child_process", note); }
    return started.map(child => (child.spawnargs ?? []).join(" "));
  }

  const runCli = (argv: string[], opts: { now?: Date; agentRunner?: Runner; shouldStop?: () => boolean } = {}) => {
    const [command = "", ...rest] = argv;
    lines = [];
    return runOperate(command, rest, line => lines.push(line), {
      databaseFile: db,
      now: opts.now ?? BASE_TIME,
      ...(opts.agentRunner === undefined ? {} : { agentRunner: opts.agentRunner }),
      ...(opts.shouldStop === undefined ? {} : { shouldStop: opts.shouldStop }),
    });
  };
  const payload = () => JSON.parse(lines.join("\n"));

  // The repository, the runner and the approver are the same for every test here: made once, then put back as they were
  // for each. Making them takes a fifth of a test's time, all of it small programs one after another.
  let made: { at: string; kept: string; runnerToken: string; approverToken: string } | null = null;
  afterAll(() => { if (made !== null) rmSync(made.kept, { recursive: true, force: true }); });

  async function initWorld(): Promise<{ runnerToken: string; approverToken: string }> {
    if (made !== null) {
      baseDir = made.at;
      repo = join(baseDir, "repo");
      db = join(baseDir, "queue.db");
      pool = join(baseDir, "pool");
      cpSync(made.kept, baseDir, { recursive: true, preserveTimestamps: true, errorOnExist: true, force: false });
      return made;
    }
    baseDir = realpathSync(mkdtempSync(join(tmpdir(), "so-restart-resume-")));
    repo = join(baseDir, "repo");
    db = join(baseDir, "queue.db");
    pool = join(baseDir, "pool");
    mkdirSync(repo, { recursive: true });
    await exec("git", ["init", "-q", "-b", "main"], { cwd: repo });
    await exec("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    await exec("git", ["config", "user.name", "Test"], { cwd: repo });
    writeFileSync(join(repo, "README.md"), "hello\n");
    await exec("git", ["add", "."], { cwd: repo });
    await exec("git", ["commit", "-qm", "first"], { cwd: repo });

    const runnerToken = registerRunner(db, "builder-1", repo, BASE_TIME);
    const s = openStore(db);
    try {
      allowWhereUnfenced(s);
    } finally {
      s.close();
    }
    const approverToken = await cliApprover(argv => runCli(argv), payload);
    const cfg = openStore(db);
    try {
      for (const phase of ["plan", "build", "review"] as const) {
        cfg.setPhaseConfig("installation", phase, "claude", "sonnet", "alex", BASE_TIME);
      }
    } finally {
      cfg.close();
    }
    const kept = realpathSync(mkdtempSync(join(tmpdir(), "so-restart-kept-")));
    cpSync(baseDir, kept, { recursive: true, preserveTimestamps: true });
    made = { at: baseDir, kept, runnerToken, approverToken };
    return made;
  }

  async function queueNoBudgetApproved(id: string, approverToken: string, deliverable: "branch" | "report" = "branch"): Promise<number> {
    const s = openStore(db);
    let ref: number;
    try {
      s.createTask({ id, title: `Work ${id}`, deliverable }, BASE_TIME);
      ref = s.refFor("built-in", id).id;
      s.placeTask(ref, repo, {}, BASE_TIME);
    } finally {
      s.close();
    }
    await runCli(["task", "scope", id, "--goal", `Complete ${id}`, "--acceptance", "Verified.|manual-review"]);
    await runCli(["task", "approve", id, "--json"]);
    const digest = payload().scope.digest as string;
    await runCli(["task", "approve", id, "--yes", "--digest", digest, ...termsArgs(db, id), "--as", "alex", "--token", approverToken]);
    const check = openStore(db);
    try {
      expect(check.getScope(id)?.budgetMicrousd).toBeNull();
    } finally {
      check.close();
    }
    return ref;
  }

  afterEach(() => {
    if (baseDir !== undefined) rmSync(baseDir, { recursive: true, force: true });
  });

  test("mid-plan worker restart on a no-budget task requeues with zero run_stop rows and finishes on the next tick", async () => {
    const { runnerToken } = await initWorld();
    await runCli(["task", "add", "Plan me", "--id", "t-plan", "--repo", repo]);
    const setupStore = openStore(db);
    const ref = setupStore.refFor("built-in", "t-plan").id;
    expect(setupStore.requestPlan(ref, BASE_TIME)).toEqual({ ok: true });
    setupStore.close();

    let stopping = false;
    const midPlanStop: Runner = async () => {
      stopping = true;
      return { ...TICK_OK, code: 143, stdout: JSON.stringify({ type: "system", subtype: "init" }) };
    };

    const first = await runCli(
      ["tick", "--runner", "builder-1", "--token", runnerToken, "--repo", repo, "--pool", pool, "--json"],
      { agentRunner: midPlanStop, shouldStop: () => stopping },
    );
    expect(first, lines.join("\n")).toBe(EXIT.refused);
    expect(payload().dispatched).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "t-plan", outcome: "stopped", reason: "service-stop" })]),
    );

    const mid = openStore(db);
    try {
      expect(mid.raw().prepare("SELECT COUNT(*) AS n FROM run_stop WHERE task_ref = ?").get(ref)?.["n"]).toBe(0);
      expect(mid.refForId(ref)).toMatchObject({ plan: "requested", planStrikes: 0, strikes: 0 });
      expect(mid.activeHolds(ref, new Date(BASE_TIME.getTime() + 5_000))).toHaveLength(0);
      expect(mid.getTask("t-plan")?.state).toBe("queued");
      expect(diagnoseTaskDispatch(mid, "t-plan", new Date(BASE_TIME.getTime() + 5_000))?.code).not.toBe("stopped");
      const row = workIndexTask(mid, "t-plan", new Date(BASE_TIME.getTime() + 5_000), { principal: "operator", repos: null, includeUnplaced: true });
      expect(row).not.toBeNull();
      expect(row?.status.label).not.toBe("Stopped");
      expect(row?.status.detail).not.toContain("Paused by a person");
    } finally {
      mid.close();
    }

    const finishingPlanner: Runner = async (_file, args, options) => {
      const prompt = args[args.indexOf("-p") + 1] ?? "";
      const planFile = /STANDING-ORDERS-PLAN-[0-9a-f]{16}\.json/.exec(prompt)?.[0];
      const planPayload = {
        version: 1,
        goal: "Plan me cleanly",
        outOfScope: null,
        touches: ["README.md"],
        acceptance: [{ id: "c1", statement: "README updated.", evidence: ["manual-review"], how: null }],
        plan: "## Approach\nEdit README.\n## Milestones\n1. Edit README.\n## Dependencies\n- None.\n## Risks\n- None.\n## Proof\n- c1 — manual review.",
        amendment: null,
      };
      if (planFile && options?.cwd) writeFileSync(join(options.cwd, planFile), JSON.stringify(planPayload));
      return { ...TICK_OK, stdout: JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Plan ready.", structured_output: planPayload, session_id: "plan-2" }) };
    };

    const second = await runCli(
      ["tick", "--runner", "builder-1", "--token", runnerToken, "--repo", repo, "--pool", pool, "--json"],
      { now: new Date(BASE_TIME.getTime() + 10_000), agentRunner: finishingPlanner, shouldStop: () => false },
    );
    expect(second, lines.join("\n")).toBe(EXIT.ok);
    expect(payload().dispatched).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "t-plan", outcome: "planned" })]),
    );
    const doneStore = openStore(db);
    try {
      expect(doneStore.refForId(ref)?.plan).toBe("drafted");
      expect(doneStore.raw().prepare("SELECT COUNT(*) AS n FROM run_stop WHERE task_ref = ?").get(ref)?.["n"]).toBe(0);
    } finally {
      doneStore.close();
    }
  }, 20_000);

  test("mid-build worker restart on a no-budget task requeues with zero run_stop rows and finishes on the next tick", async () => {
    const { runnerToken, approverToken } = await initWorld();
    const ref = await queueNoBudgetApproved("t-build", approverToken);

    let stopping = false;
    const midBuildStop: Runner = async (_file, _args, options) => {
      if (options?.cwd) writeFileSync(join(options.cwd, "wip.ts"), "export const wip = true;\n");
      stopping = true;
      return { ...TICK_OK, code: 143, stdout: JSON.stringify({ type: "system", subtype: "init" }) };
    };

    const first = await runCli(
      ["tick", "--runner", "builder-1", "--token", runnerToken, "--repo", repo, "--pool", pool, "--json"],
      { agentRunner: midBuildStop, shouldStop: () => stopping },
    );
    expect(first, lines.join("\n")).toBe(EXIT.refused);
    expect(payload().dispatched).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "t-build", outcome: "stopped", reason: "service-stop" })]),
    );

    const mid = openStore(db);
    try {
      expect(mid.raw().prepare("SELECT COUNT(*) AS n FROM run_stop WHERE task_ref = ?").get(ref)?.["n"]).toBe(0);
      expect(mid.refForId(ref)?.strikes).toBe(0);
      expect(mid.activeHolds(ref, new Date(BASE_TIME.getTime() + 5_000))).toHaveLength(0);
      expect(mid.getTask("t-build")?.state).toBe("queued");
      expect(diagnoseTaskDispatch(mid, "t-build", new Date(BASE_TIME.getTime() + 5_000))?.code).not.toBe("stopped");
      const row = workIndexTask(mid, "t-build", new Date(BASE_TIME.getTime() + 5_000), { principal: "operator", repos: null, includeUnplaced: true });
      expect(row).not.toBeNull();
      expect(row?.status.label).not.toBe("Stopped");
      expect(row?.status.detail).not.toContain("Paused by a person");
    } finally {
      mid.close();
    }

    const finishingBuilder: Runner = async (_file, args, options) => {
      const cwd = options?.cwd ?? "";
      writeFileSync(join(cwd, "done.ts"), "export const done = true;\n");
      await concludeDone(cwd, args);
      return { ...TICK_OK, stdout: AGENT_SAID };
    };

    const second = await runCli(
      ["tick", "--runner", "builder-1", "--token", runnerToken, "--repo", repo, "--pool", pool, "--json"],
      { now: new Date(BASE_TIME.getTime() + 10_000), agentRunner: finishingBuilder, shouldStop: () => false },
    );
    expect(second, lines.join("\n")).toBe(EXIT.ok);
    expect(payload().dispatched).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "t-build", outcome: "built" })]),
    );
    const doneStore = openStore(db);
    try {
      expect(doneStore.getTask("t-build")?.state).toBe("done");
      expect(doneStore.raw().prepare("SELECT COUNT(*) AS n FROM run_stop WHERE task_ref = ?").get(ref)?.["n"]).toBe(0);
    } finally {
      doneStore.close();
    }
  }, 20_000);

  test("hard kill followed by recoverIncarnation on a no-budget task requeues with zero run_stop rows and finishes", async () => {
    const { runnerToken, approverToken } = await initWorld();
    const ref = await queueNoBudgetApproved("t-kill", approverToken);

    const s = openStore(db);
    try {
      const watchLease = acquireWatchLeaseAuthed(s, { runner: "builder-1", token: runnerToken, repo, owner: "dead-inc", ttlMs: 60_000 }, BASE_TIME);
      expect(watchLease.ok).toBe(true);
      const claim = acquire(s, ref, "builder-1", { token: runnerToken, now: BASE_TIME, incarnation: "dead-inc", newLeaseId: () => "lease-dead" });
      expect(claim).toMatchObject({ ok: true });
      const sealed = s.sealedRouteOf("t-kill");
      if (!sealed.ok) throw new Error(sealed.reason);
      s.startRun({
        taskRef: ref,
        leaseId: "lease-dead",
        runner: "builder-1",
        branch: "toolroll/t-kill",
        worktree: repo,
        now: BASE_TIME,
        model: "sonnet",
        route: { routeDigest: routeDigestOf(sealed.route), phase: "build", provider: "claude", model: "sonnet", chosen: "recommended" },
      });

      const recovered = s.recoverIncarnation("builder-1", "dead-inc", new Date(BASE_TIME.getTime() + 5_000));
      expect(recovered).toBe(1);
      expect(s.getTask("t-kill")?.state).toBe("queued");
      expect(vanishedStopOf(s, ref)).toBeNull();
      expect(s.raw().prepare("SELECT COUNT(*) AS n FROM run_stop WHERE task_ref = ?").get(ref)?.["n"]).toBe(0);
      expect(s.activeHolds(ref, new Date(BASE_TIME.getTime() + 5_000))).toHaveLength(0);
    } finally {
      s.close();
    }

    const finishingBuilder: Runner = async (_file, args, options) => {
      const cwd = options?.cwd ?? "";
      writeFileSync(join(cwd, "after-kill.ts"), "export const recovered = true;\n");
      await concludeDone(cwd, args);
      return { ...TICK_OK, stdout: AGENT_SAID };
    };
    const next = await runCli(
      ["tick", "--runner", "builder-1", "--token", runnerToken, "--repo", repo, "--pool", pool, "--json"],
      { now: new Date(BASE_TIME.getTime() + 10_000), agentRunner: finishingBuilder },
    );
    expect(next, lines.join("\n")).toBe(EXIT.ok);
    expect(payload().dispatched).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "t-kill", outcome: "built" })]),
    );
    const doneStore = openStore(db);
    try {
      expect(doneStore.getTask("t-kill")?.state).toBe("done");
      expect(doneStore.raw().prepare("SELECT COUNT(*) AS n FROM run_stop WHERE task_ref = ?").get(ref)?.["n"]).toBe(0);
    } finally {
      doneStore.close();
    }
  }, 20_000);

  test("a build's git guards ask the worker's own engine, never a process for each check", async () => {
    const { runnerToken, approverToken } = await initWorld();
    await queueNoBudgetApproved("t-guards", approverToken);
    const builder: Runner = async (_file, args, options) => {
      const cwd = options?.cwd ?? "";
      writeFileSync(join(cwd, "done.ts"), "export const done = true;\n");
      await concludeDone(cwd, args);
      return { ...TICK_OK, stdout: AGENT_SAID };
    };
    const started = await processesDuring(async () => {
      expect(await runCli(
        ["tick", "--runner", "builder-1", "--token", runnerToken, "--repo", repo, "--pool", pool, "--json"],
        { agentRunner: builder },
      ), lines.join("\n")).toBe(EXIT.ok);
    });
    expect(payload().dispatched).toEqual([expect.objectContaining({ id: "t-guards", outcome: "built" })]);
    expect(started.some(line => line.includes("symbolic-ref"))).toBe(true);
    expect(started.filter(line => line.includes(" git-check "))).toEqual([]);
  }, 20_000);

  test("a person's stop still wins over a simultaneous restart and shows Paused by a person", async () => {
    const { runnerToken, approverToken } = await initWorld();
    const ref = await queueNoBudgetApproved("t-person", approverToken);

    let stopping = false;
    let stoppedRunId = 0;
    const personStoppedMidBuild: Runner = async () => {
      const mid = openStore(db);
      try {
        const openRun = mid.runsFor(ref).find(one => one.outcome === null);
        if (openRun === undefined) throw new Error("expected an open run");
        stoppedRunId = openRun.id;
        expect(requestTaskStop(mid, { taskId: "t-person", runId: openRun.id, by: "alex", via: "web" }, new Date(BASE_TIME.getTime() + 1_000)).ok).toBe(true);
      } finally {
        mid.close();
      }
      stopping = true;
      return { ...TICK_OK, code: 143, stdout: JSON.stringify({ type: "system", subtype: "init" }) };
    };

    const first = await runCli(
      ["tick", "--runner", "builder-1", "--token", runnerToken, "--repo", repo, "--pool", pool, "--json"],
      { agentRunner: personStoppedMidBuild, shouldStop: () => stopping },
    );
    expect(first, lines.join("\n")).toBe(EXIT.refused);
    expect(payload().dispatched).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "t-person", outcome: "stopped", reason: `stop:${stoppedRunId}` })]),
    );

    const after = openStore(db);
    try {
      const checkAt = new Date(BASE_TIME.getTime() + 5_000);
      // Scripted agentRunner emits no OS process witness; record the exited
      // summary so the stop settles just as a real exited provider does.
      after.raw().prepare("INSERT INTO run_process_summary (run, witnesses, process_groups, first_observed_at, last_observed_at, last_exited_at, settled_at) VALUES (?, 1, 1, ?, ?, ?, ?)").run(
        stoppedRunId, BASE_TIME.toISOString(), checkAt.toISOString(), checkAt.toISOString(), checkAt.toISOString(),
      );
      expect(after.settleRunStop(stoppedRunId, "interrupted", checkAt)).toBe(true);
      expect(after.stopOf(stoppedRunId)).toMatchObject({ settlement: "interrupted", requestedBy: "alex" });
      expect(after.activeHolds(ref, checkAt)).toEqual(
        expect.arrayContaining([expect.objectContaining({ ownerKind: "stop", ownerId: String(stoppedRunId) })]),
      );
      expect(diagnoseTaskDispatch(after, "t-person", checkAt)).toMatchObject({ code: "stopped", action: "resume-run" });
      const row = workIndexTask(after, "t-person", checkAt, { principal: "operator", repos: null, includeUnplaced: true });
      expect(row?.status).toMatchObject({
        label: "Stopped",
        detail: "Paused by a person. The work so far is kept.",
      });
    } finally {
      after.close();
    }

    // Without a person's resume, the next tick must NOT dispatch it.
    const next = await runCli(
      ["tick", "--runner", "builder-1", "--token", runnerToken, "--repo", repo, "--pool", pool, "--json"],
      { now: new Date(BASE_TIME.getTime() + 10_000), agentRunner: async () => { throw new Error("must not run while paused by person"); } },
    );
    expect(next).toBe(EXIT.refused);
    expect(payload()).toMatchObject({ ok: false, reason: "empty" });
  }, 20_000);

  test("scout service-stop on a no-budget report task hands back with zero strikes or run_stop rows and finishes on the next tick", async () => {
    const { runnerToken, approverToken } = await initWorld();
    const ref = await queueNoBudgetApproved("t-scout", approverToken, "report");

    let stopping = false;
    const midScoutStop: Runner = async () => {
      stopping = true;
      return { ...TICK_OK, code: 143, stdout: JSON.stringify({ type: "system", subtype: "init" }) };
    };

    const first = await runCli(
      ["tick", "--runner", "builder-1", "--token", runnerToken, "--repo", repo, "--pool", pool, "--json"],
      { agentRunner: midScoutStop, shouldStop: () => stopping },
    );
    expect(first, lines.join("\n")).toBe(EXIT.refused);
    expect(payload().dispatched).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "t-scout", outcome: "stopped", reason: "service-stop" })]),
    );

    const mid = openStore(db);
    try {
      expect(mid.raw().prepare("SELECT COUNT(*) AS n FROM run_stop WHERE task_ref = ?").get(ref)?.["n"]).toBe(0);
      expect(mid.refForId(ref)?.strikes).toBe(0);
      expect(mid.activeHolds(ref, new Date(BASE_TIME.getTime() + 5_000))).toHaveLength(0);
      expect(mid.getTask("t-scout")?.state).toBe("queued");
    } finally {
      mid.close();
    }

    const finishingScout: Runner = async () => ({
      ...TICK_OK,
      stdout: JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "Done.",
        structured_output: {
          kind: "report",
          report: {
            version: 1,
            title: "Research findings",
            summary: "Clear findings.",
            report: "## Findings\nEverything checked out.",
            followUps: [],
            items: [],
            images: [],
          },
        },
        session_id: "scout-2",
      }),
    });

    const second = await runCli(
      ["tick", "--runner", "builder-1", "--token", runnerToken, "--repo", repo, "--pool", pool, "--json"],
      { now: new Date(BASE_TIME.getTime() + 10_000), agentRunner: finishingScout, shouldStop: () => false },
    );
    expect(second, lines.join("\n")).toBe(EXIT.ok);
    expect(payload().dispatched).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "t-scout", outcome: "reported" })]),
    );
    const doneStore = openStore(db);
    try {
      expect(doneStore.getTask("t-scout")?.state).toBe("done");
      expect(doneStore.raw().prepare("SELECT COUNT(*) AS n FROM run_stop WHERE task_ref = ?").get(ref)?.["n"]).toBe(0);
    } finally {
      doneStore.close();
    }
  }, 20_000);

  test("scout service-stop during report shortening hands back with zero strikes or run_stop rows and finishes on the next tick", async () => {
    const { runnerToken, approverToken } = await initWorld();
    const ref = await queueNoBudgetApproved("t-scout-shorten", approverToken, "report");

    // Over-limit summary that also contains a blank line: live parseReport stops at
    // summary-too-long (so the shorten turn runs), while stored parseReport drops the
    // byte cap and refuses summary-paragraphs (so keeping the raw report whole fails).
    const overLimitUnstored = {
      version: 1,
      title: "Research findings",
      summary: `First paragraph.\n\n${"x".repeat(REPORT_LIMITS.summary)}`,
      report: "## Findings\nEverything checked out.",
      followUps: [],
      items: [],
      images: [],
    };
    const rawOverLimit = JSON.stringify(overLimitUnstored);
    const liveParsed = parseReport(rawOverLimit);
    expect(liveParsed.ok).toBe(false);
    expect(!liveParsed.ok && liveParsed.problems.length > 0 && liveParsed.problems.every(p => p.reason.endsWith("-too-long"))).toBe(true);
    expect(parseReport(rawOverLimit, { stored: true }).ok).toBe(false);

    let stopping = false;
    const calls: string[][] = [];
    const stopDuringShorten: Runner = async (_file, args) => {
      calls.push([...args]);
      if (calls.length === 1) {
        return {
          ...TICK_OK,
          stdout: JSON.stringify({
            type: "result",
            subtype: "success",
            is_error: false,
            result: "Done.",
            structured_output: { kind: "report", report: overLimitUnstored },
            session_id: "scout-shorten-1",
          }),
        };
      }
      stopping = true;
      return { ...TICK_OK, code: 143, stdout: JSON.stringify({ type: "system", subtype: "init" }) };
    };

    const first = await runCli(
      ["tick", "--runner", "builder-1", "--token", runnerToken, "--repo", repo, "--pool", pool, "--json"],
      { agentRunner: stopDuringShorten, shouldStop: () => stopping },
    );
    expect(first, lines.join("\n")).toBe(EXIT.refused);
    expect(calls).toHaveLength(2);
    expect(calls[1]![calls[1]!.indexOf("--resume") + 1]).toBe("scout-shorten-1");
    expect(payload().dispatched).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "t-scout-shorten", outcome: "stopped", reason: "service-stop" })]),
    );

    const mid = openStore(db);
    try {
      const checkAt = new Date(BASE_TIME.getTime() + 5_000);
      expect(mid.raw().prepare("SELECT COUNT(*) AS n FROM run_stop WHERE task_ref = ?").get(ref)?.["n"]).toBe(0);
      expect(mid.refForId(ref)?.strikes).toBe(0);
      expect(mid.activeHolds(ref, checkAt)).toHaveLength(0);
      expect(mid.getTask("t-scout-shorten")?.state).toBe("queued");
      expect(mid.openIncidents().some(one => one.kind === "malformed-report")).toBe(false);
      expect(diagnoseTaskDispatch(mid, "t-scout-shorten", checkAt)?.code).not.toBe("stopped");
      const row = workIndexTask(mid, "t-scout-shorten", checkAt, { principal: "operator", repos: null, includeUnplaced: true });
      expect(row).not.toBeNull();
      expect(row?.status.label).not.toBe("Stopped");
      expect(row?.status.detail).not.toContain("Paused by a person");
    } finally {
      mid.close();
    }

    const finishingScout: Runner = async () => ({
      ...TICK_OK,
      stdout: JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "Done.",
        structured_output: {
          kind: "report",
          report: {
            version: 1,
            title: "Research findings",
            summary: "Clear findings.",
            report: "## Findings\nEverything checked out.",
            followUps: [],
            items: [],
            images: [],
          },
        },
        session_id: "scout-shorten-2",
      }),
    });

    const second = await runCli(
      ["tick", "--runner", "builder-1", "--token", runnerToken, "--repo", repo, "--pool", pool, "--json"],
      { now: new Date(BASE_TIME.getTime() + 10_000), agentRunner: finishingScout, shouldStop: () => false },
    );
    expect(second, lines.join("\n")).toBe(EXIT.ok);
    expect(payload().dispatched).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "t-scout-shorten", outcome: "reported" })]),
    );
    const doneStore = openStore(db);
    try {
      expect(doneStore.getTask("t-scout-shorten")?.state).toBe("done");
      expect(doneStore.raw().prepare("SELECT COUNT(*) AS n FROM run_stop WHERE task_ref = ?").get(ref)?.["n"]).toBe(0);
    } finally {
      doneStore.close();
    }
  }, 20_000);

  test("a person's stop during scout report shortening still records a run_stop and shows Paused by a person", async () => {
    const { runnerToken, approverToken } = await initWorld();
    const ref = await queueNoBudgetApproved("t-scout-person", approverToken, "report");

    const overLimitUnstored = {
      version: 1,
      title: "Research findings",
      summary: `First paragraph.\n\n${"x".repeat(REPORT_LIMITS.summary)}`,
      report: "## Findings\nEverything checked out.",
      followUps: [],
      items: [],
      images: [],
    };
    expect(parseReport(JSON.stringify(overLimitUnstored), { stored: true }).ok).toBe(false);

    let stopping = false;
    let stoppedRunId = 0;
    const calls: string[][] = [];
    const personStoppedDuringShorten: Runner = async (_file, args) => {
      calls.push([...args]);
      if (calls.length === 1) {
        return {
          ...TICK_OK,
          stdout: JSON.stringify({
            type: "result",
            subtype: "success",
            is_error: false,
            result: "Done.",
            structured_output: { kind: "report", report: overLimitUnstored },
            session_id: "scout-shorten-person",
          }),
        };
      }
      const mid = openStore(db);
      try {
        const openRun = mid.runsFor(ref).find(one => one.outcome === null);
        if (openRun === undefined) throw new Error("expected an open run");
        stoppedRunId = openRun.id;
        expect(requestTaskStop(mid, { taskId: "t-scout-person", runId: openRun.id, by: "alex", via: "web" }, new Date(BASE_TIME.getTime() + 1_000)).ok).toBe(true);
      } finally {
        mid.close();
      }
      stopping = true;
      return { ...TICK_OK, code: 143, stdout: JSON.stringify({ type: "system", subtype: "init" }) };
    };

    const first = await runCli(
      ["tick", "--runner", "builder-1", "--token", runnerToken, "--repo", repo, "--pool", pool, "--json"],
      { agentRunner: personStoppedDuringShorten, shouldStop: () => stopping },
    );
    expect(first, lines.join("\n")).toBe(EXIT.refused);
    expect(calls).toHaveLength(2);
    expect(calls[1]![calls[1]!.indexOf("--resume") + 1]).toBe("scout-shorten-person");
    expect(payload().dispatched).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "t-scout-person", outcome: "stopped", reason: `stop:${stoppedRunId}` })]),
    );

    const after = openStore(db);
    try {
      const checkAt = new Date(BASE_TIME.getTime() + 5_000);
      after.raw().prepare("INSERT INTO run_process_summary (run, witnesses, process_groups, first_observed_at, last_observed_at, last_exited_at, settled_at) VALUES (?, 1, 1, ?, ?, ?, ?)").run(
        stoppedRunId, BASE_TIME.toISOString(), checkAt.toISOString(), checkAt.toISOString(), checkAt.toISOString(),
      );
      expect(after.settleRunStop(stoppedRunId, "interrupted", checkAt)).toBe(true);
      expect(after.stopOf(stoppedRunId)).toMatchObject({ settlement: "interrupted", requestedBy: "alex" });
      expect(after.refForId(ref)?.strikes).toBe(0);
      expect(after.openIncidents().some(one => one.kind === "malformed-report")).toBe(false);
      expect(after.activeHolds(ref, checkAt)).toEqual(
        expect.arrayContaining([expect.objectContaining({ ownerKind: "stop", ownerId: String(stoppedRunId) })]),
      );
      expect(diagnoseTaskDispatch(after, "t-scout-person", checkAt)).toMatchObject({ code: "stopped", action: "resume-run" });
      const row = workIndexTask(after, "t-scout-person", checkAt, { principal: "operator", repos: null, includeUnplaced: true });
      expect(row?.status).toMatchObject({
        label: "Stopped",
        detail: "Paused by a person. The work so far is kept.",
      });
    } finally {
      after.close();
    }

    const next = await runCli(
      ["tick", "--runner", "builder-1", "--token", runnerToken, "--repo", repo, "--pool", pool, "--json"],
      { now: new Date(BASE_TIME.getTime() + 10_000), agentRunner: async () => { throw new Error("must not run while paused by person"); } },
    );
    expect(next).toBe(EXIT.refused);
    expect(payload()).toMatchObject({ ok: false, reason: "empty" });
  }, 20_000);

  test("boot reconcile sweep requeues a pre-upgrade no-budget failed task with zero run_stop rows and the next tick finishes it", async () => {
    const { runnerToken, approverToken } = await initWorld();
    const ref = await queueNoBudgetApproved("t-legacy", approverToken);

    // Seed the exact state left by a pre-upgrade worker when a no-budget build vanished:
    // failed task, interrupted run with settled vanished_charge, retry_episode stopped='no-budget', zero run_stop rows.
    const seedStore = openStore(db);
    let legacyRun = 0;
    try {
      const claim = acquire(seedStore, ref, "builder-1", { token: runnerToken, now: BASE_TIME, newLeaseId: () => "lease-legacy" });
      expect(claim).toMatchObject({ ok: true });
      const sealed = seedStore.sealedRouteOf("t-legacy");
      if (!sealed.ok) throw new Error(sealed.reason);
      legacyRun = seedStore.startRun({
        taskRef: ref,
        leaseId: "lease-legacy",
        runner: "builder-1",
        branch: "toolroll/t-legacy",
        worktree: repo,
        now: BASE_TIME,
        model: "sonnet",
        route: { routeDigest: routeDigestOf(sealed.route), phase: "build", provider: "claude", model: "sonnet", chosen: "recommended" },
      });
      const vanishedAt = new Date(BASE_TIME.getTime() + 1_000);
      const stamp = vanishedAt.toISOString();
      seedStore.releaseClaimsOf("builder-1", vanishedAt);
      seedStore.finishRun(legacyRun, { outcome: "failed", reason: "interrupted", now: vanishedAt });
      seedStore.raw().prepare("UPDATE task_ref SET strikes = 1 WHERE id = ?").run(ref);
      seedStore.raw().prepare("INSERT INTO vanished_charge (run, task_ref, charged_at, settled_at) VALUES (?, ?, ?, ?)").run(legacyRun, ref, stamp, stamp);
      seedStore.raw().prepare(
        "INSERT INTO retry_episode (task_ref, retries, reserved_microusd, stopped, stopped_run, started_at, updated_at) VALUES (?, 0, 0, 'no-budget', ?, ?, ?)",
      ).run(ref, legacyRun, stamp, stamp);
      seedStore.setTaskState("t-legacy", "failed", vanishedAt);
      expect(seedStore.getTask("t-legacy")?.state).toBe("failed");
      expect(vanishedStopOf(seedStore, ref)).toEqual({ why: "no-budget", run: legacyRun });
    } finally {
      seedStore.close();
    }

    // Worker boot runs reconcile before admitting ticks; it must revive the pre-upgrade stop with zero run_stop rows.
    const bootSweep = await runCli(
      ["reconcile", "--repo", repo, "--pool", pool, "--json"],
      { now: new Date(BASE_TIME.getTime() + 5_000) },
    );
    expect(bootSweep, lines.join("\n")).toBe(EXIT.ok);

    const afterBoot = openStore(db);
    try {
      expect(afterBoot.getTask("t-legacy")?.state).toBe("queued");
      expect(vanishedStopOf(afterBoot, ref)).toBeNull();
      expect(afterBoot.raw().prepare("SELECT COUNT(*) AS n FROM run_stop WHERE task_ref = ?").get(ref)?.["n"]).toBe(0);
      expect(afterBoot.activeHolds(ref, new Date(BASE_TIME.getTime() + 5_000))).toHaveLength(0);
      expect(afterBoot.raw().prepare("SELECT retries, stopped FROM retry_episode WHERE task_ref = ?").get(ref)).toMatchObject({ retries: 1, stopped: null });
    } finally {
      afterBoot.close();
    }

    const finishingBuilder: Runner = async (_file, args, options) => {
      const cwd = options?.cwd ?? "";
      writeFileSync(join(cwd, "after-upgrade.ts"), "export const upgraded = true;\n");
      await concludeDone(cwd, args);
      return { ...TICK_OK, stdout: AGENT_SAID };
    };
    const next = await runCli(
      ["tick", "--runner", "builder-1", "--token", runnerToken, "--repo", repo, "--pool", pool, "--json"],
      { now: new Date(BASE_TIME.getTime() + 10_000), agentRunner: finishingBuilder },
    );
    expect(next, lines.join("\n")).toBe(EXIT.ok);
    expect(payload().dispatched).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "t-legacy", outcome: "built" })]),
    );
    const doneStore = openStore(db);
    try {
      expect(doneStore.getTask("t-legacy")?.state).toBe("done");
      expect(doneStore.raw().prepare("SELECT COUNT(*) AS n FROM run_stop WHERE task_ref = ?").get(ref)?.["n"]).toBe(0);
    } finally {
      doneStore.close();
    }
  }, 20_000);
});
