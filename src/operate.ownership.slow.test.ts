import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { geminiLaunch, prepareGeminiHome } from "./gemini-home.js";
import { noToolsArgs } from "./project-tools.js";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { saveAttempt } from "./busy-retry.js";
import { openStore, shortWriterWait } from "./store.js";
import { acquire, currentClaim } from "./claim.js";
import { register } from "./runner.js";
import { afterEach, expect, test, vi } from "vitest";
import { makeFixture, OK, T0 } from "../test/build-checkout.js";
import { childHosts, insertRepair } from "../test/child-host.js";
import { fakePid } from "../test/fake-pid.js";
import * as builders from "./builder.js";
import * as reviews from "./build-review.js";
import * as engine from "./engine-launch.js";
import * as hosts from "./run-host.js";
import * as updates from "./update-primitives.js";
import * as housekeeping from "./housekeeper.js";
import { adoptStartupRunsForRepo } from "./operate.js";
import { MARKER, WorktreePool } from "./worktree.js";

afterEach(() => vi.restoreAllMocks());

test("concurrent projects give the loop a turn while awaiting the startup host scan", async () => {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "host-scan-")));
  const store = openStore(join(stateDir, "orders.db"));
  try {
    let yielded = false;
    setImmediate(() => { yielded = true; });
    const starts = ["one", "two"].map(repo => adoptStartupRunsForRepo(store, {
      stateDir, repo: join(stateDir, repo), runner: "worker", token: "", incarnation: repo,
      pool: stateDir, evidenceRoot: stateDir, clock: () => T0, shouldStop: () => false,
      shouldHandoff: () => false, progress: () => {},
    }).then(() => yielded));
    expect(await Promise.all(starts)).toEqual([true, true]);
  } finally { store.close(); rmSync(stateDir, { recursive: true, force: true }); }
});

test.each([false, true])("startup cleanup needs a watch that still holds custody (second watch active: %s)", async active => {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "host-custody-")));
  const store = openStore(join(stateDir, "orders.db"));
  try {
    let now = T0, stopped = false;
    const { token } = register(store, { name: "next", host: "test", repos: [stateDir], now });
    store.createTask({ id: "work", title: "Check the worker" }, now);
    const ref = store.refFor("built-in", "work").id;
    store.placeTask(ref, stateDir);
    const take = () => {
      const result = acquire(store, ref, "next", { token, now });
      if (!result.ok) throw Error(result.reason);
      return result.claim;
    };
    if (active) take(); // The surviving watch should recover an existing processless claim.
    const census = Promise.withResolvers<unknown>();
    const scan = vi.spyOn(engine, "execEngineLivenessAsync").mockReturnValue(census.promise);
    const verify = vi.spyOn(engine, "execEngineLivenessSync").mockReturnValue({ status: "unknown" });
    const starts = ["one", "two"].map(repo => adoptStartupRunsForRepo(store, {
      stateDir, repo: join(stateDir, repo), runner: "old", token: "", incarnation: repo,
      pool: stateDir, evidenceRoot: stateDir, clock: () => now, shouldStop: () => stopped && (repo === "one" || !active),
      shouldHandoff: () => false, progress: () => {},
    }));
    expect(scan).toHaveBeenCalledOnce();
    stopped = true;
    now = new Date(+T0 + 1);
    const successor = active ? null : take();
    const lookup = vi.spyOn(store, "getRunner");
    census.resolve({ status: "ok", records: [{ pid: fakePid(1), started: "fixture" }], liveRuntimes: [], livePids: [], liveCount: 0 });
    await Promise.all(starts);
    expect(currentClaim(store, ref, now)).toEqual(successor);
    expect(verify).toHaveBeenCalledTimes(active ? 1 : 0);
    expect(lookup).toHaveBeenCalledTimes(active ? 1 : 0);
  } finally { store.close(); rmSync(stateDir, { recursive: true, force: true }); }
});

test.each(["claimed", "unclaimed", "reviewer"])("the losing worker leaves a live %s host to the winner", async kind => {
  const { store, runId, evidence, wt } = makeFixture("turn");
  try {
    if (kind !== "claimed") {
      store.handle.exec("DELETE FROM claim");
      store.handle.exec("UPDATE run SET watch_incarnation='old', lease_id='unclaimed'");
      if (kind === "reviewer") store.handle.exec("UPDATE run SET role='reviewer', lease_id='review:1', branch=NULL, worktree=NULL");
    }
    const live = childHosts(store, runId, evidence, T0);
    const { args } = live.install(runId, "alive");
    const inspect = hosts.inspectRunHostAsync;
    const note = vi.spyOn(store, "addRunNote");
    let winner = false;
    const settle = async (): Promise<never> => { winner = true; throw Error("winner shutting down"); };
    vi.spyOn(builders, "build").mockImplementation(settle);
    vi.spyOn(reviews, "adoptReviewHost").mockImplementation(settle);
    // Both workers read "old". B acquires custody before A's inspection returns.
    vi.mocked(hosts.inspectRunHostAsync).mockImplementationOnce(async (...params) => {
      const b = await adoptStartupRunsForRepo(store, { ...args, incarnation: "B", shouldStop: () => winner });
      await Promise.all(b.tasks);
      return inspect(...params);
    });
    const a = await adoptStartupRunsForRepo(store, { ...args, incarnation: "A" });
    await Promise.all(a.tasks);
    expect(winner).toBe(true);
    expect(live.stops).toEqual([]);
    expect(note).not.toHaveBeenCalled();
    expect(store.getRun(runId)?.outcome).toBeNull();
    expect(store.getWorktree(wt)?.releasedAt).toBeNull();
  } finally { store.close(); }
});

test("a picked-up review that meets a short lock waits as any other write does, and is settled", async () => {
  const { store, runId, evidence } = makeFixture("turn", { onDisk: true });
  try {
    store.handle.exec("DELETE FROM claim");
    store.handle.exec("UPDATE run SET role='reviewer', lease_id='review:1', branch=NULL, worktree=NULL, watch_incarnation='old'");
    shortWriterWait(store, 5_000);
    const { args } = childHosts(store, runId, evidence, T0).install(runId, "exited");
    let saved = 0;
    vi.spyOn(reviews, "adoptReviewHost").mockImplementation(async () => {
      const other = spawn(process.execPath, ["-e", `const db = new (require("node:sqlite").DatabaseSync)(process.argv[1]);
        db.exec("BEGIN IMMEDIATE"); console.log("locked"); setTimeout(() => db.exec("COMMIT"), 100);`, store.databaseFile()!], { stdio: ["ignore", "pipe", "inherit"] }); // wall-clock: another process holds SQLite's real write lock for a moment
      await once(other.stdout, "data");
      await saveAttempt(store, runId, "what its agent's answer brought", () => T0, () => { saved++; });
      store.finishRun(runId, { outcome: "no-change", reason: "done", now: T0 });
      return null as never;
    });
    await Promise.all((await adoptStartupRunsForRepo(store, args)).tasks);
    expect(saved).toBe(1);
    expect(store.getRun(runId)?.outcome).toBe("no-change");
  } finally { store.close(); }
});

test.each(["busy", "ignored", "successor"])("release precedes requeue and wake (%s)", async kind => {
  const { store, runId, evidence, wt } = makeFixture("turn");
  try {
    const child = insertRepair(store, runId);
    const { args } = childHosts(store, runId, evidence, T0).install(child, "alive");
    let retries = 0;
    if (kind !== "successor") {
      const failure = kind === "busy" ? "ABORT,'release busy'" : "IGNORE";
      store.handle.exec(`CREATE TEMP TRIGGER release_fault BEFORE UPDATE OF released_at ON worktree BEGIN SELECT RAISE(${failure}); END`);
      args.progress = line => {
        if (line.includes("remains held")) {
          retries++;
          store.handle.exec("DROP TRIGGER release_fault");
        }
      };
    }
    const wake = store.bumpWake.bind(store);
    const atWake: (string | null)[] = [];
    vi.spyOn(store, "bumpWake").mockImplementation(() => {
      if (store.getTask("turn")?.state === "queued") {
        atWake.push(store.getWorktree(wt)!.releasedAt);
        if (kind === "successor") store.handle.exec("UPDATE worktree SET lease_epoch='successor', released_at=NULL");
      }
      return wake();
    });
    await Promise.all((await adoptStartupRunsForRepo(store, args)).tasks);
    expect(atWake).toContain(T0.toISOString());
    expect(retries).toBe(kind === "successor" ? 0 : 1);
    expect(store.getWorktree(wt)?.releasedAt).toBe(kind === "successor" ? null : T0.toISOString());
  } finally { store.close(); }
});

test("startup settles a stopped repair after checking its checkout", async () => {
  const { store, runId, evidence, wt } = makeFixture("turn");
  try {
    writeFileSync(join(wt, MARKER), `${fakePid()} worker process\n`);
    const child = insertRepair(store, runId);
    await childHosts(store, runId, evidence, T0).restart(child, "stop");
  } finally { store.close(); }
});

test("a live repair renews its finished parent's claim and earns the update receipt", async () => {
  const { store, runId, evidence } = makeFixture("turn");
  try {
    const child = insertRepair(store, runId);
    store.finishRun(runId, { outcome: "failed", reason: "agent", now: T0 });
    store.handle.exec("UPDATE claim SET incarnation='old',expires_at=acquired_at");
    const { args, records } = childHosts(store, runId, evidence, T0).install(child, "alive");
    vi.spyOn(updates, "readActiveUpdateJournal").mockReturnValue({
      id: "update", custody: [{ runId: child, lease: "lease-sc", launch: "repair" }],
    } as NonNullable<ReturnType<typeof updates.readActiveUpdateJournal>>);
    vi.spyOn(engine, "activeEngineClient").mockReturnValue({
      async request<T>() { return { status: 200, body: { runs: [{ ...records.get(child), status: "alive" }] } as T }; },
      onEvent: () => () => {},
    });
    const supervise = vi.mocked(hosts.superviseRunHost).getMockImplementation()!;
    let claimed;
    vi.mocked(hosts.superviseRunHost).mockImplementationOnce((...params) => {
      claimed = store.handle.prepare("SELECT incarnation, expires_at FROM claim WHERE released_at IS NULL").get();
      return supervise(...params);
    });
    await Promise.all((await adoptStartupRunsForRepo(store, args)).tasks);
    expect(claimed).toEqual({ incarnation: "next", expires_at: new Date(+T0 + 300_000).toISOString() });
    const receipt = store.handle.prepare("SELECT value FROM housekeeping_cursor WHERE key='host-accepted:update:repair'").get();
    expect(JSON.parse(String(receipt?.value))).toMatchObject({ claimed: true, supervised: true });
  } finally { store.close(); }
});

test.each(["processless", "crashed"])("startup removes the private Gemini sign-in after settling a %s attempt", async kind => {
  const { store, runId, evidence, repo } = makeFixture("turn");
  const launch = geminiLaunch(noToolsArgs("gemini"));
  try {
    store.handle.prepare("UPDATE run SET provider='gemini' WHERE id=?").run(runId);
    const stateDir = dirname(evidence);
    const home = prepareGeminiHome(store, hosts.runHostsRoot(stateDir), runId, realpathSync(launch.privateDir!), null, false);
    writeFileSync(join(home.dir, ".gemini", "oauth_creds.json"), "fixture");
    const args = kind === "crashed" ? childHosts(store, runId, stateDir, T0).install(runId, "crashed").args : {
      stateDir, repo, runner: "builder-1", token: "tok-b1",
      incarnation: "next", pool: stateDir, evidenceRoot: evidence, clock: () => T0,
      shouldStop: () => false, shouldHandoff: () => false, progress: () => {},
    };
    await Promise.all((await adoptStartupRunsForRepo(store, args)).tasks);
    expect(store.getRun(runId)?.outcome).not.toBeNull();
    expect(existsSync(home.dir)).toBe(false);
    expect(existsSync(home.marker!)).toBe(false);
  } finally { launch.cleanup(); store.close(); }
});

test.each(["folder", "activation"])("the third crash still fails after waiting for %s during replay", async kind => {
  const { store, runId, evidence } = makeFixture("turn");
  try {
    store.handle.exec("UPDATE run SET crash_recoveries=2");
    const { args } = childHosts(store, runId, evidence, T0).install(runId, "crashed");
    vi.mocked(hosts.inspectRunHostAsync).mockResolvedValueOnce({ status: "storage-error", reason: "retry inspection" });
    let defer = false;
    const gate = () => { const waiting = defer; defer = false; return waiting; };
    if (kind === "folder") args.waitingForFolder = gate;
    else vi.spyOn(updates, "updateActivationGated").mockImplementation(gate);
    const supervise = vi.mocked(hosts.superviseRunHost).getMockImplementation()!;
    vi.mocked(hosts.superviseRunHost).mockImplementationOnce(async (...params) => {
      const result = await supervise(...params);
      defer = true;
      return result;
    });
    await Promise.all((await adoptStartupRunsForRepo(store, args)).tasks);
    expect(store.getRun(runId)?.reason).toBe("crash-recovery-limit");
    expect(hosts.superviseRunHost).toHaveBeenCalledOnce();
  } finally { store.close(); }
});

test.each(["shutdown", "reverse", "running", "fault", "removed"])("Git read during %s", async mode => {
  const { store, wt, evidence } = makeFixture("turn");
  try {
    const pool = new WorktreePool(store, { root: evidence, runner: async () => ({
      ...OK, code: 1, signal: mode === "fault" ? null : "SIGINT",
    }) });
    const result = await pool.adopt(store.getWorktree(wt)!.repo, T0);
    if (result.ok) throw Error("expected a failed read");
    let shutdown = mode === "shutdown" || mode === "fault";
    if (mode === "reverse") setImmediate(() => { shutdown = true; });
    const gate = structuredClone(result);
    expect(gate.signal ?? null).toBe(mode === "fault" ? null : "SIGINT");
    expect(await housekeeping.cancelledGitRead(gate.signal, () => shutdown)).toBe(mode === "shutdown" || mode === "reverse");
  } finally { store.close(); }
});
