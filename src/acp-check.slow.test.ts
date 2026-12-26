/**
 * An ACP agent's conformance check, end to end (src/acp-check.ts): asked for, claimed by a watch, run as two real
 * runs through the gateway inside the fence, graded on plane evidence, and published with its attestation — or failed
 * in words, admitting nothing. The agent is the stand-in (test/fixtures/fake-acp-agent.mjs), found on PATH as opencode.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runAcpChecks, runAcpChecksForTests } from "./acp-check.js";
import { acquire, release } from "./claim.js";
import { linuxFenceAvailable, macosFenceAvailable } from "./agent-fence.js";
import { register } from "./runner.js";
import { openStore, type Store } from "./store.js";
import { WorktreePool } from "./worktree.js";

const FENCED = macosFenceAvailable() || linuxFenceAvailable();
const FIXTURE = join(import.meta.dirname, "..", "test", "fixtures", "fake-acp-agent.mjs");
const RUNNER = "mac";
let dir: string;
let repo: string;
let store: Store;
let pool: WorktreePool;
let env: Record<string, string | undefined>;
let home: string;
const saved = process.env["FAKE_ACP"];

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "so-acp-check-")));
  home = join(dir, "home");
  mkdirSync(home);
  repo = join(dir, "project");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: repo, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "hi\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  const bin = join(dir, "bin");
  mkdirSync(bin);
  copyFileSync(FIXTURE, join(bin, "opencode"));
  execFileSync("chmod", ["+x", join(bin, "opencode")]);
  env = { ...process.env, PATH: `${bin}${delimiter}${process.env["PATH"] ?? ""}` };
  store = openStore(join(dir, "state", "state.db"));
  register(store, { name: RUNNER, host: "test", capacity: 9, repos: [repo], now: new Date(), newToken: () => "tok" });
  const leased = store.acquireWatchLease(RUNNER, repo, "watch-1", 60 * 60_000, new Date());
  if (!leased.ok) throw new Error("watch");
  pool = new WorktreePool(store, { root: join(dir, "state", "worktrees") });
  // A fresh database and repository: well past the default 10 s hook limit when this file runs nested inside a fenced
  // inline check on a loaded CI Mac (inline-check-env.slow.test.ts).
}, 60_000);
afterEach(() => {
  if (saved === undefined) delete process.env["FAKE_ACP"]; else process.env["FAKE_ACP"] = saved;
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const job = () => ({ store, runner: RUNNER, token: "tok", watch: { repo, owner: "watch-1" }, pool, env, keyHome: home });

describe.skipIf(!FENCED)("an ACP agent's check", () => {
  test("an agent that does what it's asked passes, and only then is it admitted", async () => {
    const id = store.requestAcpCheck({ provider: "opencode", runner: RUNNER, model: "fake/model", by: "alex" }, new Date());
    expect(store.acpAttestationFor("opencode", RUNNER)).toBeNull();
    await runAcpChecks(job());
    const request = store.acpCheck(id)!;
    expect(request, request.result ?? "").toMatchObject({ state: "passed", step1Passed: true, step2Passed: true });
    expect(store.acpAttestationFor("opencode", RUNNER)).toMatchObject({ agent: { name: "FakeCode", version: "1.0.0" }, models: ["fake/default", "fake/model"] });
    // Its task is done; its checkout and branch are gone.
    expect(store.getTask(`agent-check-${id}`)?.state).toBe("done");
    expect(store.listWorktrees().filter(one => one.branch === `toolroll/agent-check-${id}`)).toEqual([]);
  }, 120_000);

  test("an agent that doesn't do the work fails its check, in words, and is never admitted", async () => {
    process.env["FAKE_ACP"] = "quiet-exit";
    const id = store.requestAcpCheck({ provider: "opencode", runner: RUNNER, model: "fake/model", by: "alex" }, new Date());
    await runAcpChecks(job());
    expect(store.acpCheck(id)).toMatchObject({ state: "failed", result: expect.stringContaining("session-ok") });
    expect(store.acpAttestationFor("opencode", RUNNER)).toBeNull();
    expect(store.getTask(`agent-check-${id}`)?.state).toBe("failed");
  }, 120_000);

  test("a cancel with nothing the plane saw alive is not a pass", async () => {
    // The stop step's agent claims a running command but starts none.
    process.env["FAKE_ACP"] = "slow-no-child";
    const id = store.requestAcpCheck({ provider: "opencode", runner: RUNNER, model: "fake/model", by: "alex" }, new Date());
    // Nothing ever starts, so the stop step waits out its whole window: a short one here (the product waits a minute).
    await runAcpChecksForTests(job(), 3_000);
    expect(store.acpCheck(id)).toMatchObject({ state: "failed" });
    expect(store.acpAttestationFor("opencode", RUNNER)).toBeNull();
  }, 180_000);

  test("a check for a model disallowed by organisation policy is refused without sending a prompt or admitting the agent", async () => {
    const ranFile = join(dir, "disallowed-check.ran");
    store.setOrgPolicy({ providers: null, models: ["other/model"], tools: null, ceiling: "escalated" }, "alex", new Date());
    const id = store.requestAcpCheck({ provider: "opencode", runner: RUNNER, model: "fake/model", by: "alex" }, new Date());
    await runAcpChecks({ ...job(), env: { ...env, FAKE_ACP_RAN: ranFile } });
    expect(store.acpCheck(id)).toMatchObject({ state: "failed", result: expect.stringContaining("organisation policy") });
    expect(store.acpAttestationFor("opencode", RUNNER)).toBeNull();
    expect(store.acpCheck(id)?.step1Run).toBeNull();
    expect(existsSync(ranFile)).toBe(false);
  }, 60_000);
});

describe("a check's claim and its recovery", () => {
  test("a check takes a runner slot like any build: with none free, it fails in words and its task fails", async () => {
    register(store, { name: RUNNER, host: "test", capacity: 1, repos: [repo], now: new Date(), newToken: () => "tok" });
    store.createTask({ id: "busy", title: "busy" }, new Date());
    const busy = store.refFor("built-in", "busy").id;
    store.placeTask(busy, repo);
    expect(acquire(store, busy, RUNNER, { now: new Date(), token: "tok", newLeaseId: () => "busy-lease", ttlMs: 3_600_000 }).ok).toBe(true);
    const id = store.requestAcpCheck({ provider: "opencode", runner: RUNNER, model: "fake/model", by: "alex" }, new Date());
    await runAcpChecks(job());
    expect(store.acpCheck(id)).toMatchObject({ state: "failed", result: expect.stringContaining("capacity") });
    expect(store.getTask(`agent-check-${id}`)?.state).toBe("failed");
    expect(store.acpAttestationFor("opencode", RUNNER)).toBeNull();
  });

  /** A check claimed by watch-1 and bound to its task under `leaseId`, whose watch then died; watch-2 takes over. */
  const abandoned = (leaseId: (id: number) => string) => {
    const id = store.requestAcpCheck({ provider: "opencode", runner: RUNNER, model: "fake/model", by: "alex" }, new Date());
    expect(store.claimAcpCheck(RUNNER, { repo, owner: "watch-1" }, new Date())).not.toBeNull();
    store.createTask({ id: `agent-check-${id}`, title: "Check" }, new Date());
    const ref = store.refFor("built-in", `agent-check-${id}`).id;
    store.placeTask(ref, repo);
    expect(acquire(store, ref, RUNNER, { now: new Date(), token: "tok", newLeaseId: () => leaseId(id), ttlMs: 3_600_000 }).ok).toBe(true);
    expect(store.bindAcpCheck(id, { taskRef: ref, launchJson: "{}", leaseId: leaseId(id) }, new Date())).toBe(true);
    store.handle.prepare("UPDATE watch_lease SET expires_at = ? WHERE runner = ?").run(new Date(Date.now() - 1000).toISOString(), RUNNER);
    const leased = store.acquireWatchLease(RUNNER, repo, "watch-2", 60 * 60_000, new Date());
    if (!leased.ok) throw new Error("watch");
    return { id, ref };
  };
  const takeover = () => ({ ...job(), watch: { repo, owner: "watch-2" } });

  test("a check whose watch died with nothing running is closed whole: its task fails and its claim is let go", async () => {
    const { id, ref } = abandoned(id => `agent-check-${id}-dead`);
    await runAcpChecks(takeover());
    expect(store.acpCheck(id)).toMatchObject({ state: "failed", result: "interrupted", settledAt: expect.any(String) });
    expect(store.getTask(`agent-check-${id}`)?.state).toBe("failed");
    expect(store.currentLiveLease(ref, new Date())).toBeNull();
  });

  test("recovery never touches what a successor holds: another claim on the task, or a run still open", async () => {
    const { id, ref } = abandoned(id => `agent-check-${id}-mine`);
    // Someone else now holds the task (even under a look-alike lease id), with a run open.
    release(store, `agent-check-${id}-mine`, new Date());
    expect(acquire(store, ref, RUNNER, { now: new Date(), token: "tok", newLeaseId: () => `agent-check-${id}-foreign`, ttlMs: 3_600_000 }).ok).toBe(true);
    await runAcpChecks(takeover());
    expect(store.acpCheck(id)).toMatchObject({ state: "failed", settledAt: null });
    expect(store.currentLiveLease(ref, new Date())).toBe(`agent-check-${id}-foreign`);
    expect(store.getTask(`agent-check-${id}`)?.state).not.toBe("failed");
  });

  test("a checkout that won't discard leaves the check unsettled, and the next pass tries again", async () => {
    const { id, ref } = abandoned(id => `agent-check-${id}-dead`);
    const leased = await pool.lease({ repo, branch: `toolroll/agent-check-${id}`, base: "HEAD", runner: RUNNER, taskRef: ref, now: new Date() });
    if (!leased.ok) throw new Error(leased.message);
    let refusals = 1;
    const real = pool.discard.bind(pool);
    let calls = 0;
    pool.discard = async (path, now) => { calls++; return refusals-- > 0 ? { ok: false, message: "busy" } : real(path, now); };
    await runAcpChecks(takeover());
    expect(store.acpCheck(id)).toMatchObject({ state: "failed", settledAt: null });
    await runAcpChecks(takeover());
    expect(calls).toBe(2);
    expect(store.acpCheck(id)?.settledAt).not.toBeNull();
    expect(store.listWorktrees().filter(one => one.branch === `toolroll/agent-check-${id}`)).toEqual([]);
    expect(store.getTask(`agent-check-${id}`)?.state).toBe("failed");
  });

  test("while cleanup tears a checkout down, it holds the task: no one else can claim it mid-way", async () => {
    const { id, ref } = abandoned(id => `agent-check-${id}-dead`);
    const leased = await pool.lease({ repo, branch: `toolroll/agent-check-${id}`, base: "HEAD", runner: RUNNER, taskRef: ref, now: new Date() });
    if (!leased.ok) throw new Error(leased.message);
    // The check's own claim lapses first, so cleanup must take a fresh one of its own.
    release(store, `agent-check-${id}-dead`, new Date());
    const real = pool.release.bind(pool);
    let successor: boolean | null = null;
    pool.release = async (path, now) => {
      successor = acquire(store, ref, RUNNER, { now: new Date(), token: "tok", newLeaseId: () => "successor", ttlMs: 3_600_000 }).ok;
      return real(path, now);
    };
    await runAcpChecks(takeover());
    expect(successor).toBe(false);
    expect(store.acpCheck(id)?.settledAt).not.toBeNull();
    expect(store.currentLiveLease(ref, new Date())).toBeNull();
  });

  test("a step that throws after its run began finishes that run, and the check settles", async () => {
    const id = store.requestAcpCheck({ provider: "opencode", runner: RUNNER, model: "fake/model", by: "alex" }, new Date());
    // The canary can't be written: a directory stands where it goes.
    mkdirSync(join(dir, "state", `acp-check-secret-${id}`));
    writeFileSync(join(dir, "state", `acp-check-secret-${id}`, "x"), "");
    await runAcpChecks(job());
    const request = store.acpCheck(id)!;
    expect(request).toMatchObject({ state: "failed", settledAt: expect.any(String) });
    expect(store.getRun(request.step1Run!)?.outcome).toBe("refused");
  });

  test("a checkout that lands after recovery settled the check reopens its cleanup", async () => {
    const id = store.requestAcpCheck({ provider: "opencode", runner: RUNNER, model: "fake/model", by: "alex" }, new Date());
    const real = pool.lease.bind(pool);
    pool.lease = async options => {
      // Meanwhile the watch is replaced and recovery closes — and settles — the check.
      store.handle.prepare("UPDATE watch_lease SET expires_at = ? WHERE runner = ?").run(new Date(Date.now() - 1000).toISOString(), RUNNER);
      if (!store.acquireWatchLease(RUNNER, repo, "watch-2", 60 * 60_000, new Date()).ok) throw new Error("watch");
      const claim = store.currentLiveLease(store.refFor("built-in", `agent-check-${id}`).id, new Date())!;
      release(store, claim, new Date());
      await runAcpChecks(takeover());
      expect(store.acpCheck(id)?.settledAt).not.toBeNull();
      return real(options);
    };
    await runAcpChecks(job());
    pool.lease = real;
    // The late checkout reopened cleanup. The superseded watch's own closing settle may not claim the task to tear it
    // down (claims are fenced by the active watch lease), so the checkout is still there, unsettled.
    expect(store.acpCheck(id)).toMatchObject({ state: "failed", settledAt: null });
    expect(store.listWorktrees().filter(one => one.branch === `toolroll/agent-check-${id}`)).not.toEqual([]);
    // The live watch's next pass lets it go.
    await runAcpChecks(takeover());
    expect(store.acpCheck(id)).toMatchObject({ state: "failed", settledAt: expect.any(String) });
    expect(store.listWorktrees().filter(one => one.branch === `toolroll/agent-check-${id}`)).toEqual([]);
  });

  test("a check that throws after its claim still lets go of everything", async () => {
    const id = store.requestAcpCheck({ provider: "opencode", runner: RUNNER, model: "fake/model", by: "alex" }, new Date());
    pool.lease = async () => { throw new Error("disk gone"); };
    await runAcpChecks(job());
    expect(store.acpCheck(id)).toMatchObject({ state: "failed", result: expect.stringContaining("disk gone"), settledAt: expect.any(String) });
    expect(store.getTask(`agent-check-${id}`)?.state).toBe("failed");
    expect(store.currentLiveLease(store.refFor("built-in", `agent-check-${id}`).id, new Date())).toBeNull();
  });
});
