/**
 * An ACP agent through the one spawning gateway and the real runner (docs/plans/acp-adapter.md § Gateway, runner,
 * custody): a stand-in agent (test/fixtures/fake-acp-agent.mjs) admitted by an attestation of its exact files, run
 * inside the OS fence. Success is the prompt's end_turn answer and a clean exit; everything else fails closed, and an
 * agent that isn't checked, or whose files changed since, never starts.
 */
import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { launchOf } from "./acp-attest.js";
import { ACP_SHUTDOWN_MS, type AcpControl } from "./exec.js";
import { linuxFenceAvailable, macosFenceAvailable } from "./agent-fence.js";
import { acquire } from "./claim.js";
import { invokeAgent, type InvokeResult } from "./invoke.js";
import { register } from "./runner.js";
import { openStore, type Store } from "./store.js";

const T0 = new Date();
const TTL = 10 * 365 * 24 * 3600 * 1000;
const RUNNER = "builder-1";
const FENCED = macosFenceAvailable() || linuxFenceAvailable();
const FIXTURE = join(import.meta.dirname, "..", "test", "fixtures", "fake-acp-agent.mjs");
const SPEC = { provider: "opencode" as const, model: "fake/model" };
const ASK = { phase: "build" as const, brief: "Write done.txt.", maxTurns: 1, permissionMode: "bypassPermissions", skipPermissions: true, resumeSession: null };

let dir: string;
let store: Store;
let runId: number;
let worktree: string;
let agent: string;
let home: string;

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, stdio: "ignore" });
}

// The plane is set up once (a repository and its task worktree, the agent's copy, a registered runner holding the task's
// lease, and its started run), then copied aside with its store closed. Each test gets a byte-identical copy restored at
// the same path, so the absolute paths in the database and the worktree's link still hold, and no test sees another's
// files or rows.
let kept: string;
beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "so-acp-gw-")));
  home = join(dir, "home");
  mkdirSync(home);
  const repo = join(dir, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  // No background maintenance: the folder is copied file by file, and Git's lock can vanish mid-copy.
  git(repo, "config", "maintenance.auto", "false");
  writeFileSync(join(repo, "README.md"), "hi\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  // The plane's own checkout pool sits beside its database: the fence binds a checkout recorded there.
  mkdirSync(join(dir, "state", "worktrees"), { recursive: true });
  worktree = join(dir, "state", "worktrees", "wt");
  git(repo, "worktree", "add", "-q", "-b", "task", worktree);
  // The agent lives in its own folder, copied so a test can change it after its check.
  mkdirSync(join(dir, "agent"));
  agent = join(dir, "agent", "fake-acp");
  copyFileSync(FIXTURE, agent);
  execFileSync("chmod", ["+x", agent]);
  store = openStore(join(dir, "state", "state.db"));
  register(store, { name: RUNNER, host: "test", capacity: 9, repos: [repo], now: T0, newToken: () => `tok-${RUNNER}` });
  store.createTask({ id: "t-1", title: "w" }, T0);
  const ref = store.refFor("built-in", "t-1").id;
  store.placeTask(ref, repo);
  const took = acquire(store, ref, RUNNER, { now: T0, token: `tok-${RUNNER}`, newLeaseId: () => "lease-1", ttlMs: TTL });
  if (!took.ok) throw new Error(took.reason);
  store.saveWorktree({ path: worktree, repo, branch: "task", runner: RUNNER, taskRef: ref, createdAt: T0.toISOString(), leasedAt: T0.toISOString(), releasedAt: null, verified: true });
  runId = store.startRun({ taskRef: ref, leaseId: "lease-1", runner: RUNNER, branch: "task", worktree, route: { routeDigest: "legacy", phase: "build", provider: "opencode", model: "fake/model", chosen: "legacy" }, now: T0 });
  store.close();
  kept = `${dir}.kept`;
  cpSync(dir, kept, { recursive: true, verbatimSymlinks: true });
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  cpSync(kept, dir, { recursive: true, verbatimSymlinks: true });
  store = openStore(join(dir, "state", "state.db"));
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
afterAll(() => { rmSync(kept, { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true }); });

function check(): void {
  const launch = launchOf(realpathSync(agent), process.env["PATH"] ?? "");
  if ("problem" in launch) throw new Error(launch.problem);
  store.recordAcpAttestation({ provider: "opencode", runner: RUNNER, launch, agent: { name: "FakeCode", version: "1.0.0" }, cliVersion: "1.0.0", models: ["fake/model"], checks: ["test"], recordedBy: "test" }, T0);
}

/** The shutdown ladder's steps and the pipes' window after exit, shortened for tests: every step is still taken in turn
 * (session/close's answer, then EOF, then SIGTERM, then SIGKILL), each in seconds rather than the plane's own. */
const SHUTDOWN_MS = { close: 1_000, eof: 2_000, term: 1_000 };
const PIPES_AFTER_EXIT_MS = 1_000;
function run(mode: string, extra: { idleTimeoutMs?: number; timeoutMs?: number; onControl?: (control: AcpControl) => void; handshakeMs?: number; shutdownMs?: { close: number; eof: number; term: number } } = {}): Promise<InvokeResult> {
  const env = { FAKE_ACP: mode, FAKE_ACP_LOG: join(worktree, ".agent.log"), FAKE_ACP_RAN: join(worktree, ".ran") };
  return invokeAgent(store, runId, SPEC, ASK, {
    keyHome: home, env, idleTimeoutMs: extra.idleTimeoutMs ?? 20_000, timeoutMs: extra.timeoutMs ?? 60_000,
    acp: { prompt: "", model: "", expect: null, shutdownMs: extra.shutdownMs ?? SHUTDOWN_MS, pipesAfterExitMs: PIPES_AFTER_EXIT_MS, ...(extra.onControl === undefined ? {} : { onControl: extra.onControl }), ...(extra.handshakeMs === undefined ? {} : { handshakeMs: extra.handshakeMs }) },
  });
}
const ran = () => existsSync(join(worktree, ".ran"));
const agentLog = () => existsSync(join(worktree, ".agent.log")) ? readFileSync(join(worktree, ".agent.log"), "utf8").trim().split("\n") : [];

// Node uses duplex socket pairs for child pipes on macOS. Fill more than a socket buffer
// after stdout closes: only a holder still reading the stderr peer can drain it.
if (process.platform === "darwin") test("the detached holder waits for stderr after stdout closes", async () => {
  const child = spawn(process.execPath, [FIXTURE], { cwd: worktree, env: { FAKE_ACP: "escaped-pipe-holder" } });
  child.stdout.resume();
  child.stdin.write(JSON.stringify({ id: 1, method: "session/prompt", params: { prompt: [{ text: "check" }] } }) + "\n");
  const [code] = await once(child, "exit");
  expect(code).toBe(0);
  child.stdout.destroy();
  const stderr = child.stderr;
  if (!(stderr instanceof Socket)) throw new Error("Expected a duplex stderr socket");
  try {
    await new Promise<void>((resolve, reject) => {
      stderr.once("error", reject);
      stderr.write(Buffer.alloc(2 ** 21), error => error ? reject(error) : resolve());
    });
  } finally { stderr.destroy(); }
});

describe.skipIf(!FENCED)("an ACP agent through the gateway, inside the fence", () => {
  test("a checked agent builds: the handshake, the sealed model, the brief, end_turn, a clean close — and the run says so", async () => {
    check();
    const result = await run("ok");
    if (result.kind !== "ran") throw new Error(JSON.stringify(result));
    expect(result.outcome.code).toBe(0);
    expect(readFileSync(join(worktree, "done.txt"), "utf8")).toBe("ok\n");
    expect(agentLog()).toEqual(["initialize", "session/new", "session/set_config_option", "session/prompt", "prompt:Write done.txt.", "session/close", "eof"]);
    // What a conformance check reads: who it said it is, what it offered, and that it left on its own once stdin closed.
    expect(result.outcome.acp).toMatchObject({ agent: { name: "FakeCode", version: "1.0.0" }, offered: ["fake/default", "fake/model"], stop: "end_turn", exit: { how: "eof", leftover: false } });
    const row = store.getRun(runId)!;
    expect(row.sessionId).toBe("ses_fake_1");
    expect(row.providerVersion).toBe("1.0.0");
  });

  test("NODE_OPTIONS can't make the pinned interpreter run other code", async () => {
    check();
    const marker = join(dir, "injected");
    writeFileSync(join(dir, "inject.cjs"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");`);
    const result = await invokeAgent(store, runId, SPEC, ASK, {
      keyHome: home, idleTimeoutMs: 20_000, timeoutMs: 60_000,
      env: { FAKE_ACP: "ok", NODE_OPTIONS: `--require ${join(dir, "inject.cjs")}` },
    });
    expect(result.kind).toBe("ran");
    expect(existsSync(marker)).toBe(false);
  });

  test("a run admitted on the agent's declared plan settles at $0 as a plan, after the gateway is done with it", async () => {
    check();
    store.finishRun(runId, { outcome: "refused", reason: "test", now: T0 });
    store.declareAcpBilling({ provider: "opencode", runner: RUNNER, model: "fake/model", kind: "plan", by: "test" }, T0);
    const ref = store.getRun(runId)!.taskRef;
    const planned = store.startRun({ taskRef: ref, leaseId: "lease-1", runner: RUNNER, branch: "task", worktree, route: { routeDigest: "legacy", phase: "build", provider: "opencode", model: "fake/model", chosen: "legacy" }, now: T0 });
    const result = await invokeAgent(store, planned, SPEC, ASK, { keyHome: home, env: { FAKE_ACP: "ok" }, idleTimeoutMs: 20_000, timeoutMs: 60_000 });
    expect(result.kind).toBe("ran");
    store.settleRunSpend(planned, T0);
    expect(store.handle.prepare("SELECT microusd, billing FROM run_spend WHERE run = ?").get(planned)).toEqual({ microusd: 0, billing: "subscription" });
  });

  test("a hard monthly budget stops metered work at the spawn, whatever the declaration says by then", async () => {
    check();
    store.setBudget({ scope: "installation", key: "", limitMicrousd: 1_000_000, hardStop: true }, "test", T0);
    // Admitted metered (no declaration); a plan declared after admission doesn't change what the run bills.
    store.declareAcpBilling({ provider: "opencode", runner: RUNNER, model: "fake/model", kind: "plan", by: "test" }, T0);
    const result = await run("ok");
    expect(result).toMatchObject({ kind: "refused", reason: "provider-unattested", diagnostic: expect.stringContaining("(budget)") });
    expect(ran()).toBe(false);
  });

  test("an unchecked agent never starts", async () => {
    const result = await run("ok");
    expect(result).toMatchObject({ kind: "refused", reason: "provider-unattested", diagnostic: expect.stringContaining("toolroll agents check opencode") });
    expect(ran()).toBe(false);
  });

  test("an agent whose file changed since its check never starts", async () => {
    check();
    writeFileSync(agent, `${readFileSync(agent, "utf8")}\n// changed\n`);
    const result = await run("ok");
    expect(result).toMatchObject({ kind: "refused", reason: "provider-unattested", diagnostic: expect.stringContaining("changed since the check") });
    expect(ran()).toBe(false);
  });

  test("a model it didn't offer at its check, or a cap it can't hold, never starts", async () => {
    check();
    const other = await invokeAgent(store, runId, { provider: "opencode", model: "fake/other" }, ASK, { keyHome: home });
    expect(other).toMatchObject({ kind: "refused", reason: "provider-unattested", diagnostic: expect.stringContaining("didn't offer fake/other") });
    const capped = await invokeAgent(store, runId, SPEC, { ...ASK, maxBudgetUsd: 1 }, { keyHome: home });
    expect(capped).toMatchObject({ kind: "refused", diagnostic: expect.stringContaining("budget-unenforceable") });
    expect(ran()).toBe(false);
  });

  for (const [mode, why] of [["wrong-version", "an agent that isn't the checked one"], ["refuse-model", "an agent that doesn't make the sealed model current"], ["quiet-exit", "updates and a clean exit with no answer"]] as const) {
    test(`${why} is never a success`, async () => {
      check();
      const result = await run(mode);
      // Refused as a protocol failure, or a run that failed: never a clean success.
      expect(result.kind === "refused" || result.outcome.code !== 0).toBe(true);
      expect(existsSync(join(worktree, "done.txt"))).toBe(false);
    });
  }

  test("an agent that goes silent is stopped by its idle clock", async () => {
    check();
    // Its hard clock is out of this test's reach, so only the idle clock can end the run: one it misses never returns.
    const result = await run("stall", { idleTimeoutMs: 1_500, timeoutMs: 600_000 });
    expect(result.kind === "ran" ? result.outcome.timedOut : true).toBe(true);
  });

  test("what the agent started in its own group ends with it", async () => {
    check();
    const result = await run("descendant");
    if (result.kind !== "ran") throw new Error(JSON.stringify(result));
    // On Linux the sandbox runtime gives the agent a process view of its own (the pid it wrote is that view's), and
    // what is in it ends when the sandbox does: nothing of it outlives the run.
    if (process.platform === "linux") { expect(result.outcome.acp?.exit).toMatchObject({ how: "eof", timedOut: false }); return; }
    // The runner says something of the group was still alive at the reap — and the reap ended it.
    expect(result.outcome.acp?.exit).toEqual({ how: "eof", leftover: true, timedOut: false });
    const pid = Number(readFileSync(join(worktree, "descendant.pid"), "utf8"));
    let alive = true;
    for (let i = 0; i < 20 && alive; i += 1) {
      try { process.kill(pid, 0); await new Promise(resolve => setTimeout(resolve, 100)); } catch { alive = false; }
    }
    expect(alive).toBe(false);
  });

  test("a check revoked or replaced while the run was being set up starts nothing", async () => {
    check();
    const real = store.acpAttestationFor.bind(store);
    let reads = 0;
    vi.spyOn(store, "acpAttestationFor").mockImplementation((provider, runner) => (++reads === 1 ? real(provider, runner) : null));
    const result = await run("ok");
    expect(result).toMatchObject({ kind: "refused", reason: "provider-unattested", diagnostic: expect.stringContaining("revoked or replaced") });
    expect(ran()).toBe(false);
  });

  test("a second, conflicting answer — even one with no newline before the exit — is never a success", async () => {
    check();
    const result = await run("double-answer");
    expect(result.kind === "refused" || result.outcome.code !== 0).toBe(true);
  });

  for (const mode of ["pipe-holder", "escaped-pipe-holder"] as const) {
    test(`a stray holding the agent's pipes (${mode === "pipe-holder" ? "in its group" : "in a group of its own"}) doesn't hold the run open`, async () => {
      check();
      const result = await run(mode);
      if (result.kind !== "ran") throw new Error(JSON.stringify(result));
      // A held run never returns: this test's own limit catches it.
      expect(result.outcome.timedOut).toBe(false);
      // The group dies with the agent; the detached Mac holder exits on pipe closure.
      // Don't signal a possibly reused pid (on Linux it belongs to the sandbox's pid namespace).
      const pid = Number(readFileSync(join(worktree, "stray.pid"), "utf8"));
      expect(pid).toBeGreaterThan(0);
    });
  }

  test("an agent that ignores EOF and SIGTERM after answering is killed by the ladder — and the answered build still succeeds", async () => {
    check();
    const result = await run("ignore-term");
    if (result.kind !== "ran") throw new Error(JSON.stringify(result));
    expect(result.outcome.code).toBe(0);
    expect(result.outcome.acp?.exit?.how).toBe("kill");
  }, 30_000);

  test("an agent told to stop gets its moment to save, with the product's own times", async () => {
    check();
    const result = await run("save-on-term", { shutdownMs: ACP_SHUTDOWN_MS });
    if (result.kind !== "ran") throw new Error(JSON.stringify(result));
    expect(readFileSync(join(worktree, "saved.txt"), "utf8")).toBe("saved\n");
    expect(result.outcome).toMatchObject({ code: 0, acp: { exit: { how: "term" } } });
  }, 30_000);

  test("an agent that never answers initialize is stopped by the handshake deadline", async () => {
    check();
    const started = Date.now();
    const result = await run("silent-init", { handshakeMs: 1_000, idleTimeoutMs: 60_000 });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(result.kind === "refused" || result.outcome.code !== 0).toBe(true);
  });

  test("a cancel mid-prompt is answered cancelled, is not a success, and what was alive at the cancel is gone after", async () => {
    check();
    let witnessed: { pid: number; group: number }[] = [];
    const slowPid = join(worktree, "slow.pid");
    // (On Linux the pid the agent wrote is its sandbox's own process view's, not this host's.)
    const promptChild = (): number | null => process.platform === "linux" || !existsSync(slowPid) ? null : Number(readFileSync(slowPid, "utf8"));
    const result = await run("slow", { onControl: control => {
      // Cancel only mid-prompt, once the prompt's own child is running and the plane's own reading of the agent's tree
      // shows it. The agent writes slow.pid after it starts that child, while handling the prompt. Never before: in the
      // launch's first moments a reading can show the launch shell's own short-lived children (a process listing isn't
      // atomic: it takes ids and parents first and each command name after, so the root can read as the agent while its
      // rows are still the shell's), and a cancel before the prompt is in flight sends nothing at all.
      const poll = setInterval(() => {
        if (!existsSync(slowPid)) return;
        const live = control.liveDescendants();
        if (live === null || live.length === 0) return;
        const child = promptChild();
        if (child !== null && !live.some(one => one.pid === child)) return;
        witnessed = live; clearInterval(poll); control.cancel();
      }, 100);
      setTimeout(() => clearInterval(poll), 20_000).unref();
    } });
    expect(witnessed.length).toBeGreaterThan(0);
    const child = promptChild();
    if (child !== null) expect(witnessed.map(one => one.pid)).toContain(child);
    expect(agentLog()).toContain("session/cancel");
    if (result.kind !== "ran") throw new Error(JSON.stringify(result));
    expect(result.outcome.acp?.stop).toBe("cancelled");
    expect(result.outcome.code).not.toBe(0);
    // Every process alive at the cancel is gone, and nothing started in their groups since (a late child) is alive.
    for (const { pid } of witnessed) expect(() => process.kill(pid, 0)).toThrow();
    const groups = new Set(witnessed.map(one => one.group));
    const survivors = execFileSync("/bin/ps", ["-axo", "pid=,pgid=,stat="], { encoding: "utf8" }).split("\n").flatMap(line => {
      const parts = /^\s*(\d+)\s+(\d+)\s+(\S+)/.exec(line);
      return parts !== null && groups.has(Number(parts[2])) && !parts[3]!.startsWith("Z") ? [Number(parts[1])] : [];
    });
    expect(survivors).toEqual([]);
  });

  test("org model allowlist is enforced on effort-suffixed wire variants through the gateway", async () => {
    check();
    store.setOrgPolicy({ providers: null, models: ["fake/model"], tools: null, ceiling: "escalated" }, "test", T0);
    const env = { FAKE_ACP: "effort-variant", FAKE_ACP_LOG: join(worktree, ".agent.log"), FAKE_ACP_RAN: join(worktree, ".ran") };
    const blocked = await invokeAgent(store, runId, SPEC, { ...ASK, effort: "high" }, {
      keyHome: home, env, idleTimeoutMs: 20_000, timeoutMs: 60_000,
      acp: { prompt: "", model: "", expect: null, shutdownMs: SHUTDOWN_MS, pipesAfterExitMs: PIPES_AFTER_EXIT_MS },
    });
    expect(blocked.kind === "refused" || blocked.outcome.code !== 0).toBe(true);
    expect(existsSync(join(worktree, "done.txt"))).toBe(false);
    expect(agentLog()).not.toContain("session/set_config_option");
    expect(agentLog()).not.toContain("session/prompt");

    // A wildcard allowlist authorizing fake/model-high succeeds.
    store.finishRun(runId, { outcome: "refused", reason: "policy", now: T0 });
    store.setOrgPolicy({ providers: null, models: ["fake/model*"], tools: null, ceiling: "escalated" }, "test", T0);
    const ref = store.getRun(runId)!.taskRef;
    const secondRun = store.startRun({ taskRef: ref, leaseId: "lease-1", runner: RUNNER, branch: "task", worktree, route: { routeDigest: "legacy", phase: "build", provider: "opencode", model: "fake/model", chosen: "legacy" }, now: T0 });
    const allowed = await invokeAgent(store, secondRun, SPEC, { ...ASK, effort: "high" }, {
      keyHome: home, env, idleTimeoutMs: 20_000, timeoutMs: 60_000,
      acp: { prompt: "", model: "", expect: null, shutdownMs: SHUTDOWN_MS, pipesAfterExitMs: PIPES_AFTER_EXIT_MS },
    });
    if (allowed.kind !== "ran") throw new Error(JSON.stringify(allowed));
    expect(allowed.outcome.code).toBe(0);
    expect(readFileSync(join(worktree, "done.txt"), "utf8")).toBe("ok\n");
  }, 30_000);

  test("org model allowlist is enforced on unattested ACP conformance check runs, including effort-suffixed wire variants", async () => {
    // Deliberately NO attestation: this is a conformance check run admitted by its check request.
    expect(store.acpAttestationFor("opencode", RUNNER)).toBeNull();
    const launch = launchOf(realpathSync(agent), process.env["PATH"] ?? "");
    if ("problem" in launch) throw new Error(launch.problem);
    const ref = store.getRun(runId)!.taskRef;
    const repoPath = store.refById(ref)!.repo!;

    const admitCheckStep = (model: string, step: 1 | 2, stepRunId: number): number => {
      // acquireWatchLease caps ttlMs at MAX_WATCH_LEASE_MS (60 s), so anchor the watch lease and check timestamps to
      // the current wall clock rather than module-load T0 (earlier slow tests in this file can exceed 60 s on CI).
      const now = new Date();
      const watch = store.acquireWatchLease(RUNNER, repoPath, "watch-check-1", TTL, now);
      if (!watch.ok) throw new Error(watch.reason);
      const checkId = store.requestAcpCheck({ provider: "opencode", runner: RUNNER, model, repo: repoPath, by: "test" }, now);
      const claimed = store.claimAcpCheck(RUNNER, { repo: repoPath, owner: "watch-check-1" }, now);
      if (claimed === null || claimed.id !== checkId) throw new Error("claim check failed");
      if (!store.bindAcpCheck(checkId, { taskRef: ref, launchJson: JSON.stringify(launch), leaseId: "lease-1" }, now)) throw new Error("bind check failed");
      if (!store.consumeAcpCheckStep(checkId, step, stepRunId, now)) throw new Error("consume check step failed");
      return checkId;
    };

    // 1. Disallowed base model on a check run is refused pre-spawn before any prompt is sent.
    store.setOrgPolicy({ providers: null, models: ["other/model"], tools: null, ceiling: "escalated" }, "test", new Date());
    const disallowedId = admitCheckStep("fake/model", 1, runId);
    const envOk = { FAKE_ACP: "ok", FAKE_ACP_LOG: join(worktree, ".agent.log"), FAKE_ACP_RAN: join(worktree, ".ran") };
    const refusedBase = await invokeAgent(store, runId, SPEC, ASK, {
      keyHome: home, env: envOk, idleTimeoutMs: 20_000, timeoutMs: 60_000,
      acpCheck: { requestId: disallowedId, step: 1 },
      acp: { prompt: "", model: "", expect: null, shutdownMs: SHUTDOWN_MS, pipesAfterExitMs: PIPES_AFTER_EXIT_MS },
    });
    expect(refusedBase).toMatchObject({ kind: "refused", reason: "route-authority", diagnostic: expect.stringContaining("fake/model") });
    expect(ran()).toBe(false);
    expect(existsSync(join(worktree, "done.txt"))).toBe(false);
    expect(agentLog()).not.toContain("session/prompt");
    store.finishRun(runId, { outcome: "refused", reason: "policy", now: new Date() });
    store.failAcpCheck(disallowedId, "policy", new Date());

    // 2. Allowed base model whose resolved effort-suffixed wire variant (fake/model-high) is not in the allowlist
    //    must be refused during handshake before session/set_config_option or session/prompt is sent.
    store.setOrgPolicy({ providers: null, models: ["fake/model"], tools: null, ceiling: "escalated" }, "test", new Date());
    const variantRun = store.startRun({ taskRef: ref, leaseId: "lease-1", runner: RUNNER, branch: "task", worktree, route: { routeDigest: "legacy", phase: "build", provider: "opencode", model: "fake/model", chosen: "legacy" }, now: new Date() });
    const variantId = admitCheckStep("fake/model", 1, variantRun);
    const envVariant = { FAKE_ACP: "effort-variant", FAKE_ACP_LOG: join(worktree, ".agent.log"), FAKE_ACP_RAN: join(worktree, ".ran") };
    const blockedVariant = await invokeAgent(store, variantRun, SPEC, { ...ASK, effort: "high" }, {
      keyHome: home, env: envVariant, idleTimeoutMs: 20_000, timeoutMs: 60_000,
      acpCheck: { requestId: variantId, step: 1 },
      acp: { prompt: "", model: "", expect: null, shutdownMs: SHUTDOWN_MS, pipesAfterExitMs: PIPES_AFTER_EXIT_MS },
    });
    expect(blockedVariant.kind === "refused" || blockedVariant.outcome.code !== 0).toBe(true);
    expect(existsSync(join(worktree, "done.txt"))).toBe(false);
    expect(agentLog()).not.toContain("session/set_config_option");
    expect(agentLog()).not.toContain("session/prompt");
    store.finishRun(variantRun, { outcome: "refused", reason: "policy", now: new Date() });
    store.failAcpCheck(variantId, "policy", new Date());

    // 3. A wildcard allowlist authorizing fake/model-high permits the check run.
    store.setOrgPolicy({ providers: null, models: ["fake/model*"], tools: null, ceiling: "escalated" }, "test", new Date());
    const allowedRun = store.startRun({ taskRef: ref, leaseId: "lease-1", runner: RUNNER, branch: "task", worktree, route: { routeDigest: "legacy", phase: "build", provider: "opencode", model: "fake/model", chosen: "legacy" }, now: new Date() });
    const allowedId = admitCheckStep("fake/model", 1, allowedRun);
    const allowedVariant = await invokeAgent(store, allowedRun, SPEC, { ...ASK, effort: "high" }, {
      keyHome: home, env: envVariant, idleTimeoutMs: 20_000, timeoutMs: 60_000,
      acpCheck: { requestId: allowedId, step: 1 },
      acp: { prompt: "", model: "", expect: null, shutdownMs: SHUTDOWN_MS, pipesAfterExitMs: PIPES_AFTER_EXIT_MS },
    });
    if (allowedVariant.kind !== "ran") throw new Error(JSON.stringify(allowedVariant));
    expect(allowedVariant.outcome.code).toBe(0);
    expect(readFileSync(join(worktree, "done.txt"), "utf8")).toBe("ok\n");
  }, 30_000);
});

describe.skipIf(FENCED)("without an OS fence", () => {
  test("an ACP agent never starts", async () => {
    check();
    const result = await run("ok");
    expect(result).toMatchObject({ kind: "refused", reason: "containment", diagnostic: expect.stringContaining("fence-unavailable") });
    expect(ran()).toBe(false);
  });
});
