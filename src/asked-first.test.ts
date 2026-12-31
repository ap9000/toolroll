/**
 * What a save needs a program for is asked before it (asked-first.ts). test/no-programs-in-saves.ts fails any test here
 * in which one is started while the database is held, so each of these also proves that.
 */
import { writeEvidenceFile } from "./evidence.js";
import { changeCheckoutOnWrite } from "../test/ended-checkout.js";
import { InputsChanged } from "./prepared-reads.js";
import { asLocalOwner } from "./local-owner.js";
import { localOwnerChangeAgents, applyPendingAgentChanges } from "./local-owner-acts.js";
import { launchStreakOf } from "./launch-failures.js";
import { briefly, initLocalMode, recordTrustedMain, reserveRelease, takeReleaseLease } from "./store.js";
import { gitIsAncestor, releaseCoverageOf } from "./release-coverage.js";
import { settleReleaseChecks } from "./nightly-check.js";
import { releaseFixture, sealedCheck, reportOf, EVIDENCE, FIXTURE_REMOTE, RELEASE_NOW } from "../test/release-fixture.js";
import { liveWitness } from "../test/live-witness.js";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { takeProgramsInSaves } from "../test/no-programs-in-saves.js";
import { processMayBeAlive } from "./process-liveness.js";
import { answerTo, askingFirst, onRollback, SaveChanged } from "./asked-first.js";
import { acquire, finalize, interruptIfStopped, reap, release } from "./claim.js";
import { disposeBuildOutcome } from "./dispose.js";
import { handBack as returnClaim, takeTask } from "./claim-handback.js";
import { endingLeases, hostIdentityKey, reserveHostedLaunch } from "./host-custody.js";
import { launchWitnessedRunHost } from "./process-custody.js";
import { ledgerMarks } from "./ledger-marks.js";
import { currentBootId, injectBootIdentity } from "./boot-identity.js";
import { currentMachineId, injectMachineIdentity } from "./machine-identity.js";
import { createRunHostDir, pruneClosedRunHostRecords, RUN_HOST_PROTOCOL_VERSION, runHostPointerPath, runHostSpecPath, writeRunHostRecord, type RunHostRecord } from "./run-host.js";
import { runnerProcessFile } from "./runner-process.js";
import { acquireWatchLeaseAuthed, drainRunnerIfCurrent, heartbeat, recoverDead, register, registerRunnerIfIdle } from "./runner.js";
import { standingBranch } from "./teardown-git.js";
import { fakePid } from "../test/fake-pid.js";
import { bindHandBackResume, handBackRunForSwitch, retireCrashedRunHost, settleProcesslessClaims, STOP_PROOF_WORKSPACE_FREE, openStore, type Store } from "./store.js";
import { MARKER, WorktreePool, worktreeProcessOccupancy } from "./worktree.js";

vi.mock("node:fs", { spy: true });
vi.mock("node:child_process", { spy: true });
const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" }).stdout.trim();
const T0 = new Date("2026-12-20T08:00:00.000Z");
const later = (ms: number) => new Date(T0.getTime() + ms);
let dir: string, store: Store;
beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), "so-asked-first-"))); store = openStore(join(dir, "orders.db")); });
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

/** The number of a process that isn't there any more. */
const endedPid = (): number => fakePid();
const note = (path: string, pid: number): void => writeFileSync(join(path, MARKER), `${pid} worker process ${currentBootId() ?? "unknown"} ${hostname()} ${currentMachineId() ?? "unknown"}\n`);
const engineAsked = (kind: string): number => vi.mocked(spawnSync).mock.calls.filter(([, args]) => Array.isArray(args) && args[1] === kind).length;

/** A builder attempt in a checkout whose note names a process that has ended. */
function attempt(id: string): { taskRef: number; runId: number; leaseId: string; worktree: string } {
  const worktree = join(dir, id), leaseId = `lease-${id}`;
  mkdirSync(worktree);
  note(worktree, endedPid());
  store.createTask({ id, title: id }, T0);
  const taskRef = store.refFor("built-in", id).id;
  const run = store.handle.prepare(`INSERT INTO run (task_ref, lease_id, runner, role, provider, branch, worktree, started_at)
    VALUES (?, ?, 'worker', 'builder', 'claude', ?, ?, ?) RETURNING id`).get(taskRef, leaseId, `standing-orders/${id}`, worktree, T0.toISOString());
  return { taskRef, runId: Number(run!["id"]), leaseId, worktree };
}
const askToStop = (one: { taskRef: number; runId: number }): void => {
  store.handle.prepare("INSERT INTO run_stop (run, task_ref, requested_by, requested_via, requested_at) VALUES (?, ?, 'robin', 'web', ?)").run(one.runId, one.taskRef, later(1_000).toISOString());
};

describe("asked first", () => {
  test("an answer from before the save is given inside it, once, and forgotten after it", () => {
    let asked = 0;
    const branch = () => answerTo(() => ["branch"], () => `main ${++asked}`);
    expect(askingFirst(store.handle, branch, () => store.transact(() => [branch(), branch()]))).toEqual(["main 1", "main 1"]);
    expect(branch()).toBe("main 2");
  });

  test("a save asks outside the lock, rolls back caught misses and commits effects once", () => {
    const error = new Error("unreadable");
    const asked: string[] = [], committed: number[] = [];
    const read = (name: string) => answerTo(() => [name], () => {
      if ((store.handle as { isTransaction?: boolean }).isTransaction) throw new Error("locked");
      asked.push(name);
      if (name === "broken") throw error;
      return name + "!";
    });
    const save = () => store.transact(() => {
      store.setServiceCursor("count", store.serviceCursor("count") + 1, T0);
      store.afterCommit("once", () => committed.push(store.serviceCursor("count")));
      try {
        store.savepoint(() => {
          store.afterCommit("once", () => committed.push(-1));
          throw error;
        });
      } catch (caught) { expect(caught).toBe(error); }
      for (const name of ["a", "b"]) {
        try { store.transact(() => read(name)); } catch { /* a missed question must still abort this save */ }
      }
      try { read("broken"); } catch (caught) { expect(caught).toBe(error); }
      return read(read(read("a")));
    });
    expect(save()).toBe("a!!!");
    expect(asked).toEqual(["a", "b", "broken", "a!", "a!!"]);
    expect(committed).toEqual([1]);
    expect(save()).toBe("a!!!");
    expect(asked).toHaveLength(10);
    expect(committed).toEqual([1, 2]);
  });

  test("a replay shares the first lock wait budget", () => {
    const db = store.handle, exec = db.exec.bind(db);
    const waits: number[] = [];
    let elapsed = 0, wait = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    const spy = vi.spyOn(db, "exec").mockImplementation(sql => {
      if (sql.startsWith("PRAGMA busy_timeout = ")) wait = Number(sql.split(" = ")[1]);
      if (sql === "BEGIN IMMEDIATE") { waits.push(wait); elapsed += 6; }
      exec(sql);
    });
    try { briefly(store, () => store.transact(() => answerTo(() => ["late"], () => true)), 10); }
    finally { clock.mockRestore(); spy.mockRestore(); }
    expect(waits).toEqual([10, 4]);
  });

  test("two stores' saves keep their own answers and undo only themselves", () => {
    const other = openStore(":memory:");
    try {
      const undone: string[] = [];
      expect(() => store.transact(() => {
        onRollback(() => undone.push("outer"));
        other.transact(() => { onRollback(() => undone.push("inner")); other.setServiceCursor("other", 1, T0); });
        store.setServiceCursor("mine", 1, T0);
        throw new Error("No.");
      })).toThrow("No.");
      expect([undone, other.serviceCursor("other"), store.serviceCursor("mine")]).toEqual([["outer"], 1, 0]);

      // A question of the inner save is asked with neither lock held.
      const asked: unknown[] = [];
      const free = (one: Store) => (one.handle as { isTransaction?: boolean }).isTransaction === false;
      const answer = store.transact(() => {
        store.setServiceCursor("mine", 2, T0);
        return other.transact(() => answerTo(() => ["inner"], () => { asked.push([free(store), free(other)]); return "yes"; }));
      });
      expect([answer, asked, store.serviceCursor("mine")]).toEqual(["yes", [[true, true]], 2]);
    } finally { other.close(); }
  });

  test("a phone handler can report an exhausted save as changed", () => {
    expect(new SaveChanged()).toMatchObject({ code: "changed", message: expect.stringMatching(/try again/i) });
  });

  test("each new subject advances the save", () => {
    let asked = 0;
    const rows = store.transact(() => Array.from({ length: 60 }, (_, i) => answerTo(() => ["row", i], () => ++asked)));
    expect(rows.at(-1)).toBe(60);
    expect(asked).toBe(60);
  });

  test("a caught question stops subsequent writes, effects and questions", () => {
    const blocked: string[] = [];
    const write = store.handle.prepare("DELETE FROM service_cursor WHERE key = 'miss'");
    store.transact(() => {
      try { answerTo(() => ["first"], () => true); }
      catch (miss) {
        for (const act of [
          () => write.run(),
          () => store.setServiceCursor("miss", 1, T0),
          () => store.afterCommit("miss", () => {}),
          () => writeEvidenceFile(dir, 10, "unexpected", Buffer.from("no")),
          () => answerTo(() => ["later"], () => true),
        ]) {
          try { act(); } catch (error) { if (error === miss) blocked.push((error as Error).name); }
        }
      }
    });
    expect(blocked).toEqual(Array(5).fill("MissingAnswer"));
    expect(existsSync(join(dir, "10", "unexpected"))).toBe(false);
  });

  test("a plan brief created before a question can be sealed on replay", () => {
    store.transact(() => {
      writeEvidenceFile(dir, 42, "plan-brief.json", Buffer.from("{}"));
      answerTo(() => ["late"], () => true);
    });
    expect(existsSync(join(dir, "42", "plan-brief.json"))).toBe(true);
  });

  test("a replay reports files left by an abandoned attempt", () => {
    store.transact(() => {
      writeFileSync(join(dir, "effect"), "written");
      try { answerTo(() => ["probe"], () => true); } catch { /* translated by caller */ }
    });
    expect(takeProgramsInSaves().map(entry => entry.program)).toContain("writeFileSync");
  });

  test("cold identity caches never start programs inside an outer save", () => {
    const one = attempt("cold");
    injectBootIdentity(null);
    injectMachineIdentity(null);
    store.transact(() => {
      store.recordRunProcess(one.runId, fakePid(), T0, false);
      store.knowThisMachine();
    });
  });

  test("unprepared release coverage waits for an outside Git read", () => {
    git(dir, "init", "-q", "-b", "main");
    git(dir, "commit", "-qm", "one", "--allow-empty");
    const base = git(dir, "rev-parse", "HEAD");
    git(dir, "commit", "-qm", "two", "--allow-empty");
    const head = git(dir, "rev-parse", "HEAD");
    const read = () => gitIsAncestor(dir, base, head);
    expect(store.transact(read)).toBe(true);
    const render = () => releaseCoverageOf(store, dir, dir, base, { memo: new Map([[dir, [{ run: 1, head }]]]) });
    expect(render()).toEqual({ run: 1, head });
    expect(gitIsAncestor(dir, head, base)).toBe(false);
    vi.mocked(spawnSync).mockClear();
    expect(store.transact(render)).toEqual({ run: 1, head });
    expect(gitIsAncestor(dir, head, base)).toBe(false);
    expect(vi.mocked(spawnSync).mock.calls.filter(([name]) => name.endsWith("git"))).toHaveLength(0);
    const releases = Array.from({ length: 12 }, (_, index) => ({ run: 100 + index, head: String(index + 1).padStart(40, "0") }));
    releases.push({ run: 1, head });
    const memo = new Map([[dir, releases]]);
    expect(store.transact(() => releaseCoverageOf(store, dir, dir, base, { memo }))).toEqual({ run: 1, head });
  });

  test("repeated changes roll back each decision and a fresh attempt can succeed", () => {
    const one = attempt("churn");
    askToStop(one);
    store.finishRun(one.runId, { outcome: "failed", now: later(2_000) });
    const db = store.handle, exec = db.exec.bind(db);
    let changes = 0;
    const spy = vi.spyOn(db, "exec").mockImplementation(sql => {
      if (sql.startsWith("BEGIN IMMEDIATE")) note(one.worktree, fakePid(++changes));
      exec(sql);
    });
    const resume = () => store.resumeRunStop({ ...one, by: "robin", via: "web" }, later(3_000));
    try { expect(resume).toThrow(SaveChanged); }
    finally { spy.mockRestore(); }
    expect(changes).toBe(8);
    expect(store.stopOf(one.runId)?.resumedAt).toBeNull();
    expect(resume()).toMatchObject({ ok: true });
  });

  test("inside someone else's save nothing is asked ahead: the lock is held already", () => {
    const ask = vi.fn();
    expect(store.transact(() => askingFirst(store.handle, ask, () => "saved"))).toBe("saved");
    expect(ask).not.toHaveBeenCalled();
  });

  test.each([false, true])("a leased directory disappears or is replaced before the save (replacement %s)", replace => {
    const path = join(dir, "leased");
    mkdirSync(path);
    vi.mocked(spawnSync).mockClear();
    askingFirst(store.handle, () => worktreeProcessOccupancy(path, true), () => {
      rmSync(path, { recursive: true });
      if (replace) mkdirSync(path);
      const inspect = () => worktreeProcessOccupancy(path, true);
      if (replace) expect(inspect()).toEqual({ held: false });
      else expect(inspect).toThrow();
      expect(engineAsked("worktree-occupancy")).toBe(2);
    });
  });

  test("a marker rewritten with the same timestamp still needs a fresh answer", async () => {
    const { worktree } = attempt("coarse");
    const file = join(worktree, MARKER), original = lstatSync(file, { bigint: true });
    const inspect = vi.mocked(lstatSync), real = (await vi.importActual<typeof import("node:fs")>("node:fs")).lstatSync;
    inspect.mockImplementation((...args) => args[0] === file && typeof args[1] === "object" && args[1]?.bigint ? original : real(...args));
    try {
      vi.mocked(spawnSync).mockClear();
      askingFirst(store.handle, () => worktreeProcessOccupancy(worktree), () => {
        note(worktree, fakePid(1));
        worktreeProcessOccupancy(worktree);
      });
      expect(engineAsked("worktree-occupancy")).toBe(2);
    } finally { inspect.mockReset(); }
  });

  test("a checkout taken between the question and the save reads as taken", () => {
    const worktree = join(dir, "shared");
    mkdirSync(worktree);
    note(worktree, endedPid());
    const held = askingFirst(store.handle, () => {
      expect(worktreeProcessOccupancy(worktree)).toEqual({ held: false });
      note(worktree, process.ppid);
    }, () => worktreeProcessOccupancy(worktree));
    expect(held).toEqual({ held: true, by: process.ppid });
  });
});

describe("settling a stopped run asks about its folder before the save", () => {
  beforeEach(() => { vi.mocked(spawnSync).mockClear(); });

  test("a changing checkout defers a dead runner to the next recovery pass", () => {
    register(store, { name: "worker", host: "here", now: T0 });
    const one = attempt("recovery");
    askToStop(one);
    const restore = changeCheckoutOnWrite(store, one.runId, dir);
    const recover = () => recoverDead(store, later(61_000), 60_000);
    try { expect(recover()).toEqual([]); }
    finally { restore(); }
    expect(store.getRun(one.runId)?.outcome).toBeNull();
    expect(recover()).toMatchObject([{ runs: [one.runId] }]);
    expect(store.stopOf(one.runId)?.settledAt).not.toBeNull();
  });

  test("each dead runner asks afresh about a stop still pending", () => {
    for (const name of ["first", "second"]) register(store, { name, host: "here", now: T0 });
    const one = attempt("pending");
    askToStop(one);
    note(one.worktree, process.ppid);
    expect(recoverDead(store, later(61_000), 60_000)).toHaveLength(2);
    expect(engineAsked("worktree-occupancy")).toBe(2);
  });

  test("a second checkout reading after release counts the claim only once", async () => {
    register(store, { name: "worker", host: "here", now: T0 });
    const one = attempt("released");
    askToStop(one);
    store.handle.prepare("INSERT INTO claim (lease_id, task_ref, lease_generation, runner, acquired_at, expires_at, heartbeat_at) VALUES (?, ?, 1, 'worker', ?, ?, ?)")
      .run(one.leaseId, one.taskRef, T0.toISOString(), later(60_000).toISOString(), T0.toISOString());
    const file = join(one.worktree, MARKER), original = lstatSync(file, { bigint: true });
    const inspect = vi.mocked(lstatSync), real = (await vi.importActual<typeof import("node:fs")>("node:fs")).lstatSync;
    const released = store.handle.prepare("SELECT released_at FROM claim WHERE lease_id = ?");
    inspect.mockImplementation((...args) => {
      if (args[0] === file && typeof args[1] === "object" && args[1]?.bigint && released.get(one.leaseId)?.["released_at"]) {
        return Object.assign(Object.create(original), { ctimeNs: original.ctimeNs + 1n });
      }
      return real(...args);
    });
    try {
      expect(settleProcesslessClaims(store, later(2_000))).toEqual({ releasedClaims: 1, settledRuns: 1, settledStops: 1 });
      expect(engineAsked("worktree-occupancy")).toBe(2);
    } finally { inspect.mockReset(); }
  });

  test("reconciling pending stops asks once per checkout", () => {
    for (const id of ["a", "b", "c"]) askToStop(attempt(id));
    expect(settleProcesslessClaims(store, later(2_000)).settledStops).toBe(3);
    expect(engineAsked("worktree-occupancy")).toBe(3);
  });

  test("finishing a run and opening a watch leave other stops alone", () => {
    askToStop(attempt("other"));
    const one = attempt("mine");
    store.finishRun(one.runId, { outcome: "failed", now: later(2_000) });
    const { token } = register(store, { name: "watch", host: "here", repos: [dir], now: T0 });
    expect(acquireWatchLeaseAuthed(store, { runner: "watch", token, repo: dir, owner: "new", ttlMs: 60_000 }, later(500)).ok).toBe(true);
    expect(engineAsked("worktree-occupancy")).toBe(0);
  });

  test("a pidless witness needs no checkout inspection", () => {
    const one = attempt("witness");
    store.reserveRunProcess(one.runId, T0);
    store.handle.prepare("UPDATE run SET outcome = 'failed', finished_at = ? WHERE id = ?").run(later(1_000).toISOString(), one.runId);
    store.settleUnspawnedWitnesses(later(2_000));
    expect(engineAsked("worktree-occupancy")).toBe(0);
  });

  test("when the attempt ends", () => {
    const one = attempt("ends");
    askToStop(one);
    store.finishRun(one.runId, { outcome: "failed", reason: "interrupted", now: later(2_000), stopSettlement: "interrupted" });
    expect(store.stopOf(one.runId)?.settlement).toBe("interrupted");
    expect(engineAsked("worktree-occupancy")).toBe(1);
  });

  test("a changed witness is settled only if a fresh check proves the old process gone", () => {
    const one = attempt("changed");
    store.recordRunProcess(one.runId, process.pid, T0, false);
    const changed = justBeforeTheSave(() => {
      store.handle.prepare("UPDATE run_process SET observed_at = ? WHERE run = ?").run(later(500).toISOString(), one.runId);
    });
    store.finishRun(one.runId, { outcome: "failed", now: later(2_000) });
    expect(changed()).toBe(true);
    const finishedAt = later(2_000).toISOString();
    const alive = processMayBeAlive(process.pid, false, { observedAt: later(500).toISOString(), finishedAt });
    expect(store.handle.prepare("SELECT exited_at FROM run_process WHERE run = ?").get(one.runId)?.["exited_at"]).toBe(alive ? null : finishedAt);
  });

  test("when its worker's lease seals it", () => {
    const one = attempt("sealed");
    askToStop(one);
    interruptIfStopped(store, { leaseId: one.leaseId, runId: one.runId, taskId: "sealed", now: later(2_000) });
    expect(store.stopOf(one.runId)?.settlement).toBe("interrupted");
  });

  test("when a dead worker's runs are recovered", () => {
    const one = attempt("recovered");
    askToStop(one);
    expect(store.recoverRunnerWork("worker", later(2_000)).runs).toEqual([one.runId]);
    expect(store.stopOf(one.runId)?.settlement).toBe("recovered");
  });

  test("when it settles on a later look, and not while the folder is taken", () => {
    const one = attempt("later");
    store.finishRun(one.runId, { outcome: "failed", reason: "interrupted", now: later(2_000) });
    askToStop(one);
    note(one.worktree, process.ppid);
    expect(store.settleQuiescentStops(later(3_000))).toBe(0);
    expect(store.stopOf(one.runId)?.settledAt).toBeNull();
    note(one.worktree, endedPid());
    expect(store.settleQuiescentStops(later(4_000))).toBe(1);
  });

  test("a recorded workspace clearance stands when the checkout cannot be read", () => {
    const one = attempt("cleared");
    askToStop(one);
    store.finishRun(one.runId, { outcome: "failed", now: later(2_000) });
    const marker = join(one.worktree, MARKER);
    rmSync(marker);
    mkdirSync(marker);
    store.recordAction({ at: T0.toISOString(), actor: "system", repo: null, runId: one.runId, taskId: null,
      action: STOP_PROOF_WORKSPACE_FREE, outcome: one.worktree, source: "work", detail: "fixture" });
    expect(store.resumeRunStop({ ...one, by: "robin", via: "web" }, later(3_000)).ok).toBe(true);
  });

  test("a pending restart resumes through an ended checkout", () => {
    store.close();
    store = openStore(join(dir, "local.db"), { createdBy: "laptop" });
    expect(initLocalMode(store, { owner: "alex", fenceAvailable: true, now: T0 }).ok).toBe(true);
    for (const phase of ["plan", "build", "review"]) store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", T0);
    store.setPhaseTierConfig("installation", "build", "strong", "claude", "claude-opus-5-5", "test", T0);
    const taskId = "restart";
    store.createConsoleTask({ id: taskId, title: "Restart", repo: dir, goal: "Resume", acceptance: [{ id: "c1", statement: "Done.", evidence: ["manual-review"] }], filedVia: "cli" }, T0);
    expect(store.sealScopeApproval(taskId, "alex", T0)).toBeTruthy();
    register(store, { name: "worker", host: "test", repos: [dir], now: T0, newToken: () => "tok" });
    const taskRef = store.lookupRef(taskId)!.id;
    const taken = acquire(store, taskRef, "worker", { token: "tok", now: T0 });
    const route = store.routeAuthorityFor(taskRef, "builder");
    if (!taken.ok || !route?.ok) throw Error("claim");
    const leaseId = taken.claim.leaseId;
    const runId = store.startRun({ taskRef, leaseId, runner: "worker", branch: "test", worktree: dir, now: T0, route: route.stamp });
    const pick = { phase: "build" as const, provider: "claude", model: "claude-opus-5-5", sawDigest: store.getScope(taskId)!.digest };
    expect(asLocalOwner({ account: "alex", localGeneration: 1, accountGeneration: store.accountOf("alex")!.generation, transport: "terminal",
      act: "change-task-agents", sessionHash: null, request: null }, () => localOwnerChangeAgents(store, taskId, pick, "restart", T0))).toMatchObject({ ok: true });
    finalize(store, leaseId, { kind: "interrupted", runId, taskId, stopRun: runId, now: T0 });
    note(dir, endedPid());
    const restore = changeCheckoutOnWrite(store, runId, dir);
    try { expect(applyPendingAgentChanges(store, T0)).toBe(0); }
    finally { restore(); }
    expect(applyPendingAgentChanges(store, T0)).toBe(1);
    expect(store.stopOf(runId)?.resumedAt).toBe(T0.toISOString());
  });

  test("a resume asks again if the checkout changed while taking the lock", () => {
    const one = attempt("moved");
    askToStop(one);
    store.finishRun(one.runId, { outcome: "failed", now: later(2_000) });
    const changed = justBeforeTheSave(() => note(one.worktree, fakePid(1)));
    expect(store.resumeRunStop({ ...one, by: "robin", via: "web" }, later(3_000))).toMatchObject({ ok: true });
    expect(changed()).toBe(true);
  });

  test("when a stopped run is resumed, and when its conversation is", () => {
    const one = attempt("resumed");
    askToStop(one);
    store.finishRun(one.runId, { outcome: "failed", reason: "interrupted", now: later(2_000), stopSettlement: "interrupted" });
    vi.mocked(spawnSync).mockClear();
    store.resumeRunStop({ runId: one.runId, taskRef: one.taskRef, by: "robin", via: "web" }, later(3_000));
    expect(engineAsked("worktree-occupancy")).toBe(1);
    bindHandBackResume(store, one.runId + 1, one.runId, "session");
    expect(engineAsked("worktree-occupancy")).toBe(2);
  });
});

test("the branch a project stands on is read from its folder as git reads it", () => {
  const repo = join(dir, "repo"), linked = join(dir, "linked");
  mkdirSync(repo);
  expect(standingBranch(repo)).toBeNull();
  git(repo, "init", "-q", "-b", "main");
  expect(standingBranch(repo)).toBe("main");
  git(repo, "commit", "-q", "--allow-empty", "-m", "one");
  git(repo, "switch", "-q", "-c", "work/one.two");
  expect(standingBranch(repo)).toBe(git(repo, "symbolic-ref", "--short", "HEAD"));
  git(repo, "worktree", "add", "-q", "-b", "side", linked);
  expect([standingBranch(repo), standingBranch(linked)]).toEqual(["work/one.two", "side"]);
  git(repo, "switch", "-q", "--detach");
  expect(standingBranch(repo)).toBeNull();
  writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/.invalid\n");
  expect(standingBranch(repo)).toBeUndefined();
});

describe("one person's marks in the ledger", () => {
  const add = (outcome: string, actor = "robin", action = "retry") => store.recordAction({ at: T0.toISOString(), actor, repo: null, taskId: null, runId: null, action, outcome, source: "work" });
  const read = () => { const marks = ledgerMarks(store, "robin", "retry"); return [marks.last?.["outcome"], marks.has("a"), marks.has("b")]; };

  test("they are that person's and that action's, and go on from the last look", () => {
    expect(read()).toEqual([undefined, false, false]);
    add("a"); add("b", "sam"); add("b", "robin", "other");
    expect(read()).toEqual(["a", true, false]);
    const prepare = vi.spyOn(store.handle, "prepare");
    expect(read()).toEqual(["a", true, false]);
    expect(prepare).toHaveBeenCalledTimes(1); // nothing new: only the newest id was asked for
    prepare.mockRestore();
    const other = openStore(join(dir, "orders.db"));
    other.recordAction({ at: T0.toISOString(), actor: "robin", repo: null, taskId: null, runId: null, action: "retry", outcome: "b", source: "work" });
    other.close();
    expect(read()).toEqual(["b", true, true]);
  });

  test("a save sees its own, and one that failed leaves nothing behind", () => {
    add("a");
    expect(() => store.transact(() => { add("b"); expect(read()).toEqual(["b", true, true]); throw new Error("no"); })).toThrow("no");
    expect(read()).toEqual(["a", true, false]);
  });
});

/** Do `change` once, after everything was asked and just before the save takes the database. */
function justBeforeTheSave(change: () => void, target = store): () => boolean {
  const db = target.handle, exec = db.exec.bind(db);
  let done = false;
  const spy = vi.spyOn(db, "exec").mockImplementation(sql => {
    if (!done && sql.startsWith("BEGIN IMMEDIATE")) { done = true; spy.mockRestore(); change(); }
    exec(sql);
  });
  return () => done;
}

describe("a worker's name, taken from a holder that is gone", () => {
  const take = (previousGone: NonNullable<Parameters<typeof registerRunnerIfIdle>[1]["previousGone"]>) =>
    registerRunnerIfIdle(store, { name: "w-1", host: "here", now: later(2_000), previousGone });
  const gone = { gone: true as const, detail: "w-1 is gone" }, running = { gone: false as const, why: "still running" };

  test.each([
    ["a watch even at the same heartbeat", (token: string) => {
      expect(acquireWatchLeaseAuthed(store, { runner: "w-1", token, repo: dir, owner: "new", ttlMs: 60_000 }, T0).ok).toBe(true);
    }],
    ["a new process record", () => {
      const file = runnerProcessFile(store.databaseFile()!, "w-1");
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "{}");
    }],
    ["a drain", (token: string) => { expect(drainRunnerIfCurrent(store, "w-1", token, later(500), later(3_000))).toBe(true); }],
  ] as const)("%s invalidates a takeover proof", (_, change) => {
    const first = register(store, { name: "w-1", host: "here", repos: [dir], now: T0 });
    const changed = justBeforeTheSave(() => change(first.token));
    expect(take(() => gone).ok).toBe(false);
    expect(changed()).toBe(true);
    expect(store.getRunner("w-1")!.runner.retiredAt).toBeNull();
  });

  test("the process record's folder changes permissions during takeover", () => {
    register(store, { name: "w-1", host: "here", now: T0 });
    const file = runnerProcessFile(store.databaseFile()!, "w-1");
    mkdirSync(dirname(file), { mode: 0o700 });
    writeFileSync(file, "{}", { mode: 0o600 });
    const changed = justBeforeTheSave(() => chmodSync(dirname(file), 0o755));
    expect(take(() => gone).ok).toBe(false);
    expect(changed()).toBe(true);
  });

  test("registration can be retried after a stop changes throughout takeover", () => {
    const one = attempt("takeover");
    askToStop(one);
    register(store, { name: "w-1", host: "here", now: T0 });
    store.handle.prepare("UPDATE run SET outcome='failed',finished_at=? WHERE id=?").run(T0.toISOString(), one.runId);
    const restore = changeCheckoutOnWrite(store, one.runId, dir);
    try { expect(take(() => gone)).toMatchObject({ ok: false, reason: "changed" }); }
    finally { restore(); }
    expect(take(() => gone).ok).toBe(true);
  });

  test("a new holder arrives while taking the name", () => {
    justBeforeTheSave(() => register(store, { name: "w-1", host: "here", now: T0 }));
    const locks: boolean[] = [];
    expect(take(() => { locks.push((store.handle as { isTransaction?: boolean }).isTransaction === true); return running; }).ok).toBe(false);
    expect(locks).toEqual([false]);
  });

  test("a refusal leaves pending stops alone", () => {
    const one = attempt("still-working");
    askToStop(one);
    register(store, { name: "w-1", host: "here", now: T0 });
    vi.mocked(spawnSync).mockClear();
    expect(take(() => running).ok).toBe(false);
    expect(engineAsked("worktree-occupancy")).toBe(0);
  });

  test("taking a watch confirms the worker is alive", () => {
    const { token } = register(store, { name: "w-1", host: "here", repos: [dir], now: T0 });
    expect(acquireWatchLeaseAuthed(store, { runner: "w-1", token, repo: dir, owner: "new", ttlMs: 60_000 }, later(500)).ok).toBe(true);
    expect(store.getRunner("w-1")!.runner.heartbeatAt).toBe(later(500).toISOString());
  });

  test("another stopped run with an unreadable marker cannot prevent takeover", () => {
    register(store, { name: "w-1", host: "here", now: T0 });
    const one = attempt("other");
    askToStop(one);
    store.handle.prepare("UPDATE run SET outcome='failed',finished_at=? WHERE id=?").run(T0.toISOString(),one.runId);
    const marker = join(one.worktree, MARKER);
    rmSync(marker);
    mkdirSync(marker);
    expect(take(() => gone)).toMatchObject({ ok: true });
    expect(store.stopOf(one.runId)?.settledAt).toBeNull();
  });

  test("nothing changed: the proof from before the save counts, and is asked once", () => {
    register(store, { name: "w-1", host: "here", now: T0 });
    const inSave: boolean[] = [];
    expect(take(() => { inSave.push((store.handle as unknown as { isTransaction: boolean }).isTransaction); return gone; })).toMatchObject({ ok: true, signedOff: gone.detail });
    expect(inSave).toEqual([false]);
  });

  test.each([
    ["the holder shows a new pulse", (token: string) => { expect(heartbeat(store, "w-1", token, later(1_500))).toMatchObject({ ok: true }); }],
    ["another worker registers under the name", () => { register(store, { name: "w-1", host: "here", now: later(1_500) }); }],
  ] as const)("%s after the proof: that proof doesn't count, and the name stays taken", (_name, change) => {
    const first = register(store, { name: "w-1", host: "here", now: T0 });
    const changed = justBeforeTheSave(() => change(first.token));
    const holder = () => store.getRunner("w-1")!.runner;
    let asked = 0;
    const locks: boolean[] = [];
    expect(take(() => { locks.push((store.handle as { isTransaction?: boolean }).isTransaction === true); return asked++ === 0 ? gone : running; })).toMatchObject({ ok: false, reason: "runner-alive" });
    expect(locks).toEqual([false, false]);
    expect([changed(), asked, holder().retiredAt]).toEqual([true, 2, null]);
  });
});

describe("the record of an ended run's host", () => {
  function ended() {
    const one = attempt("hosted"), hostDir = createRunHostDir(dir, one.runId);
    const spec = JSON.stringify({ v: RUN_HOST_PROTOCOL_VERSION, runId: one.runId, runtimeDist: join(dir, "dist"), hostDir, transport: "plain", file: process.execPath, args: [], env: {}, secretEnv: [], owner: "test" });
    store.handle.prepare("UPDATE run SET outcome = 'built', finished_at = ? WHERE id = ?").run(later(1_000).toISOString(), one.runId);
    writeFileSync(runHostSpecPath(hostDir), spec, { mode: 0o600 });
    const record: RunHostRecord = { v: RUN_HOST_PROTOCOL_VERSION, runId: one.runId, hostDir, specPath: runHostSpecPath(hostDir), specDigest: createHash("sha256").update(spec).digest("hex"),
      runtimeDist: join(dir, "dist"), pid: endedPid(), started: T0.toISOString(), role: "builder", provider: "claude", model: null, taskRef: one.taskRef, taskId: "hosted",
      leaseId: one.leaseId, branch: "standing-orders/hosted", worktree: one.worktree, phase: "build", lastSeq: 1, createdAt: T0.toISOString() };
    writeRunHostRecord(dir, record);
    return { ...one, record, prune: () => pruneClosedRunHostRecords(dir, store, later(5_000)), kept: () => existsSync(runHostPointerPath(dir, one.runId)) };
  }

  test("pruning records an exit only in the save that verifies the run", () => {
    const one = ended();
    store.recordRunProcess(one.runId, endedPid(), T0, false);
    let exited: unknown;
    const changed = justBeforeTheSave(() => {
      exited = store.handle.prepare("SELECT exited_at FROM run_process WHERE run = ?").get(one.runId)?.["exited_at"];
      store.handle.prepare("UPDATE run SET outcome = NULL, finished_at = NULL WHERE id = ?").run(one.runId);
    });
    expect([one.prune(), changed(), exited]).toEqual([0, true, null]);
  });

  test("a run that closes while pruning is inspected outside the lock", () => {
    const one = ended();
    store.handle.prepare("UPDATE run SET outcome = NULL WHERE id = ?").run(one.runId);
    justBeforeTheSave(() => store.handle.prepare("UPDATE run SET outcome = 'built' WHERE id = ?").run(one.runId));
    one.prune();
    if (one.kept()) one.prune();
    expect(one.kept()).toBe(false);
  });

  test("goes when nothing changed", () => {
    const one = ended();
    expect([one.prune(), one.kept()]).toEqual([1, false]);
  });

  test.each([
    ["the run is open again", (one: ReturnType<typeof ended>) => { store.handle.prepare("UPDATE run SET outcome = NULL, finished_at = NULL WHERE id = ?").run(one.runId); }],
    ["the run has a new lease", (one: ReturnType<typeof ended>) => { store.handle.prepare("UPDATE run SET lease_id = 'newer' WHERE id = ?").run(one.runId); }],
    ["a launch was reserved for the run", (one: ReturnType<typeof ended>) => { store.setServiceCursor(`host-reserved:${one.runId}`, 1, later(2_000)); }],
    ["the record names another host", (one: ReturnType<typeof ended>) => { writeRunHostRecord(dir, { ...one.record, pid: fakePid(1) }); }],
  ] as const)("stays when %s by the time it would be removed", (_name, change) => {
    const one = ended(), changed = justBeforeTheSave(() => change(one));
    expect([one.prune(), one.kept(), changed()]).toEqual([0, true, true]);
  });
});

describe("a host that ended, before anyone saw that its folder is free", () => {
  /** A live claim whose run's host said it ended. The worker still has the checkout, so the engine has to look at it. */
  function endedHost(id: string) {
    register(store, { name: "worker", host: "here", repos: [dir], now: T0, newToken: () => "worker-token" });
    const one = attempt(id);
    store.placeTask(one.taskRef, dir, {}, T0);
    store.handle.prepare("INSERT INTO claim (lease_id, task_ref, lease_generation, runner, acquired_at, expires_at, heartbeat_at) VALUES (?, ?, 1, 'worker', ?, ?, ?)")
      .run(one.leaseId, one.taskRef, T0.toISOString(), later(60_000).toISOString(), T0.toISOString());
    store.handle.prepare("UPDATE task SET state = 'running' WHERE id = ?").run(id);
    store.saveWorktree({ path: one.worktree, repo: dir, branch: `standing-orders/${id}`, runner: "worker", taskRef: one.taskRef, createdAt: T0.toISOString(), leasedAt: T0.toISOString(), releasedAt: null, verified: true });
    const launch = { runId: one.runId, pid: endedPid(), started: "proc:00000000-0000-0000-0000-000000000000:21", specDigest: "b".repeat(64) };
    store.handle.prepare("INSERT INTO housekeeping_cursor (key, value, updated_at) VALUES (?, ?, ?)").run(`run_launch:${one.runId}`, JSON.stringify({ ...launch, phase: "host-launch-started" }), T0.toISOString());
    store.setServiceCursor(`host-reserved:${one.runId}`, 1, T0);
    store.setServiceCursor(`host-sealed:${one.runId}:${hostIdentityKey(launch)}`, 1, T0);
    vi.mocked(spawnSync).mockClear();
    return { ...one, id, released: () => store.handle.prepare("SELECT released_by FROM claim WHERE lease_id = ?").get(one.leaseId)?.["released_by"] ?? null };
  }
  type Ended = ReturnType<typeof endedHost>;
  const handBack = (one: Ended) => finalize(store, one.leaseId, { kind: "hand-back", runId: one.runId, taskId: one.id, message: "stopped", now: later(2_000) });
  const takeAgain = (one: Ended) => acquire(store, one.taskRef, "worker", { token: "worker-token", now: later(61_000), newLeaseId: () => "lease-next" });

  // test/no-programs-in-saves.ts fails each of these if the engine is asked while the save holds the database.
  test.each([
    ["its holder releases it", (one: Ended) => release(store, one.leaseId, later(2_000)), "released"],
    ["its attempt hands the task back", handBack, "interrupted"],
    ["its worker is recovered after the run was closed", (one: Ended) => {
      store.handle.prepare("UPDATE run SET outcome = 'built', finished_at = ? WHERE id = ?").run(later(1_000).toISOString(), one.runId);
      return store.releaseClaimsOf("worker", later(2_000));
    }, "recovered"],
    ["its claim has run out", () => reap(store, later(61_000)), "reaped"],
    ["an update hands it back", (one: Ended) => handBackRunForSwitch(store, one.runId, "update", later(2_000)), "interrupted"],
  ] as const)("the claim is released when %s, and the engine was asked before the save", (_name, end, as) => {
    const one = endedHost("ends");
    end(one);
    expect(one.released()).toBe(as);
    expect(engineAsked("worktree-occupancy")).toBeGreaterThan(0);
  });

  test("a hand-back ends the repair on the same lease, including its own witnesses", () => {
    const one = endedHost("repair");
    const child = attempt("child").runId;
    store.handle.prepare("UPDATE run SET role = 'repair', task_ref = ?, parent_run = ?, lease_id = ? WHERE id = ?")
      .run(one.taskRef, one.runId, one.leaseId, child);
    const check = liveWitness(store, child, T0, later(2_000));
    expect(handBack(one).ok).toBe(true);
    expect(store.getRun(child)?.reason).toBe("interrupted");
    check();
  });

  test("a host pointer appearing just before recovery preserves the claim", () => {
    const one = endedHost("adopt");
    store.handle.prepare("DELETE FROM housekeeping_cursor WHERE key = ?").run(`run_launch:${one.runId}`);
    store.handle.prepare("DELETE FROM service_cursor WHERE key = ?").run(`host-reserved:${one.runId}`);
    const changed = justBeforeTheSave(() => {
      const file = runHostPointerPath(dir, one.runId);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "{}");
    });
    expect(store.releaseClaimsOf("worker", later(2_000))).toEqual([]);
    expect(changed()).toBe(true);
    expect(one.released()).toBeNull();
  });

  test("standalone disposal checks the stopped run's saved lease", () => {
    const host = endedHost("standalone");
    const one = { ...host, runId: attempt("standalone-turn").runId };
    store.handle.prepare("UPDATE run SET lease_id = ?, task_ref = ? WHERE id = ?").run(host.leaseId, host.taskRef, one.runId);
    askToStop(one);
    const db = store.handle, exec = db.exec.bind(db);
    const counts: number[] = [];
    const spy = vi.spyOn(db, "exec").mockImplementation(sql => {
      if (sql.startsWith("BEGIN IMMEDIATE")) {
        counts.push(engineAsked("worktree-occupancy"));
        if (counts.length < 4) throw new InputsChanged();
        spy.mockRestore();
      }
      exec(sql);
    });
    const result = disposeBuildOutcome({ store, policy: "standalone", leaseId: undefined, runId: one.runId, taskRef: one.taskRef,
      taskId: one.id, runner: "worker", repo: dir, branch: "test", origin: "test", provider: "claude", model: null,
      worktreePath: one.worktree, evidenceRoot: dir, clock: () => later(2_000) }, { ok: false, reason: "agent", message: "ended" });
    expect(result.kind).toBe("stopped");
    expect(counts).toEqual([2, 4, 6, 8]);
  });

  test("crash retirement checks the checkout before saving", () => {
    const one = endedHost("crash");
    expect(retireCrashedRunHost(store, one.runId, "crash", later(2_000)).action).toBe("requeued");
  });

  test("an update holds a claim while a closed run still has an unsealed host", () => {
    const one = endedHost("closed-host");
    store.handle.prepare("UPDATE run SET outcome = 'failed', finished_at = ? WHERE id = ?").run(later(1_000).toISOString(), one.runId);
    store.handle.prepare("DELETE FROM housekeeping_cursor WHERE key = ?").run(`run_launch:${one.runId}`);
    expect(settleProcesslessClaims(store, later(61_000), { underHold: true }).releasedClaims).toBe(0);
    expect(one.released()).toBeNull();
  });

  test("a processless survey leaves a hosted run untouched", () => {
    const one = endedHost("engine");
    settleProcesslessClaims(store, later(61_000), { underHold: true });
    expect(store.serviceCursor(`host-quiescent:${one.runId}`)).toBe(0);
    expect(one.released()).toBeNull();
    expect(engineAsked("worktree-occupancy")).toBe(0);
  });

  test.each([true, false])("an update checks only this processless checkout once (claim %s)", claimed => {
    const one = endedHost("processless");
    store.handle.prepare("DELETE FROM housekeeping_cursor WHERE key = ?").run(`run_launch:${one.runId}`);
    store.handle.prepare("DELETE FROM service_cursor WHERE key = ?").run(`host-reserved:${one.runId}`);
    if (!claimed) store.handle.prepare("DELETE FROM claim WHERE lease_id = ?").run(one.leaseId);
    const prepared: boolean[] = [];
    const know = store.knowThisMachine.bind(store);
    vi.spyOn(store, "knowThisMachine").mockImplementation(() => {
      prepared.push((store.handle as unknown as { isTransaction: boolean }).isTransaction);
      know();
    });
    expect(settleProcesslessClaims(store, later(61_000), { underHold: true }).settledRuns).toBe(1);
    expect(engineAsked("worktree-occupancy")).toBe(1);
    expect(prepared).toEqual([false]);
  });

  test("dispatch takes an expired claim after inspecting its host", () => {
    const one = endedHost("dispatch");
    store.setTaskState(one.id, "queued", T0);
    expect(store.requestPlan(one.taskRef, later(61_000))).toEqual({ ok: true });
    const result = takeTask(store, { taskRef: one.taskRef, taskId: one.id, repo: dir, runner: "worker", trial: null },
      { token: "worker-token", now: later(61_000), dispatchRole: "planner", newLeaseId: () => "next" });
    expect(result).toMatchObject({ taken: { lease: "next" } });
  });

  test("an exhausted save hands the task back without a launch failure", async () => {
    const one = endedHost("retry-launch");
    store.handle.prepare("DELETE FROM housekeeping_cursor WHERE key = ?").run(`run_launch:${one.runId}`);
    store.handle.prepare("DELETE FROM service_cursor WHERE key = ?").run(`host-reserved:${one.runId}`);
    await returnClaim(store, { taskRef: one.taskRef, taskId: one.id, lease: one.leaseId, runner: "worker", incarnation: null, run: one.runId,
      checkout: null, refund: () => {}, settleTrial: null }, new SaveChanged(), () => later(2_000));
    expect(store.handle.prepare("SELECT state FROM task WHERE id=?").get(one.id)?.["state"]).toBe("queued");
    expect(one.released()).toBe("interrupted");
    expect(launchStreakOf(store, one.taskRef)).toBeNull();
  });

  test("a failed launch hands back a stopped attempt", async () => {
    const one = endedHost("failed-launch");
    store.handle.prepare("DELETE FROM housekeeping_cursor WHERE key = ?").run(`run_launch:${one.runId}`);
    store.handle.prepare("DELETE FROM service_cursor WHERE key = ?").run(`host-reserved:${one.runId}`);
    askToStop(one);
    await returnClaim(store, { taskRef: one.taskRef, taskId: one.id, lease: one.leaseId, runner: "worker", incarnation: null, run: one.runId,
      checkout: null, refund: () => {}, settleTrial: null }, new Error("launch failed"), () => later(2_000));
    expect(store.stopOf(one.runId)?.settledAt).not.toBeNull();
  });

  test("taking over a checkout also used by an ended host checks it before recovery", () => {
    const one = endedHost("shared");
    store.handle.prepare("UPDATE run SET outcome = 'built', finished_at = ? WHERE id = ?").run(later(1_000).toISOString(), one.runId);
    store.handle.prepare("INSERT INTO run (task_ref, lease_id, runner, role, provider, branch, worktree, started_at) VALUES (?, 'other', 'worker', 'builder', 'claude', 'same', ?, ?)").run(one.taskRef, one.worktree, T0.toISOString());
    expect(registerRunnerIfIdle(store, { name: "worker", host: "here", now: later(2_000), previousGone: () => ({ gone: true, detail: "ended" }) }).ok).toBe(true);
    expect(one.released()).toBe("recovered");
  });

  test("the task can be taken again, and the engine was asked before the save", () => {
    const one = endedHost("again");
    expect(takeAgain(one)).toMatchObject({ ok: true, claim: { leaseId: "lease-next" } });
    expect(engineAsked("worktree-occupancy")).toBeGreaterThan(0);
  });

  test("the run can be launched again, and the engine was asked before the save", async () => {
    const one = endedHost("relaunch");
    const clock = vi.fn(() => later(2_000));
    await expect(launchWitnessedRunHost(store, one.runId, clock, () => {
      expect(clock).toHaveBeenCalledTimes(1);
      throw new Error("got as far as the start"); }, () => {})).rejects.toThrow("got as far as the start");
    expect(engineAsked("worktree-occupancy")).toBeGreaterThan(0);
  });

  test("a second launch rechecks even a host previously marked quiet", async () => {
    const one = endedHost("quiet");
    store.setServiceCursor(`host-quiescent:${one.runId}`, 1, T0);
    await expect(launchWitnessedRunHost(store, one.runId, () => later(2_000), () => { throw new Error("reached launch"); }, () => {})).rejects.toThrow("reached launch");
    expect(engineAsked("worktree-occupancy")).toBe(1);
  });

  test("a pool release rechecks a sealed host before it gives the checkout back", async () => {
    const one = endedHost("returned");
    expect(spawnSync("git", ["init", "-q", "-b", "main"], { cwd: one.worktree }).status).toBe(0);
    const pool = new WorktreePool(store, { root: dir });
    expect(await pool.release(one.worktree, later(2_000))).toMatchObject({ ok: true });
    expect(store.getWorktree(one.worktree)?.releasedAt).toBe(later(2_000).toISOString());
    expect(engineAsked("worktree-occupancy")).toBeGreaterThan(0);
  });

  test.each(["save", "forget"])("a checkout %s records exits at the caller's time", action => {
    const one = endedHost("clock");
    store.recordRunProcess(one.runId, endedPid(), T0, false);
    const at = later(2_000);
    if (action === "save") store.saveWorktree(store.getWorktree(one.worktree)!, { at });
    else store.forgetWorktree(one.worktree, at);
    expect(store.handle.prepare("SELECT exited_at FROM run_process WHERE run = ?").get(one.runId)?.["exited_at"]).toBe(at.toISOString());
  });

  test("its checkout can be forgotten, and the engine was asked before the save", () => {
    const one = endedHost("forgotten");
    store.forgetWorktree(one.worktree, later(2_000));
    expect(store.getWorktree(one.worktree)).toBeNull();
    expect(engineAsked("worktree-occupancy")).toBeGreaterThan(0);
  });

  test("while something still uses the folder, nothing takes or releases the claim", () => {
    const one = endedHost("used");
    note(one.worktree, process.ppid);
    expect(() => handBack(one)).toThrow("custody is unresolved");
    expect(reap(store, later(61_000))).toEqual([]);
    expect(takeAgain(one)).toMatchObject({ ok: false, reason: "held" });
    expect(() => handBackRunForSwitch(store, one.runId, "update", later(2_000))).toThrow("unresolved host custody");
    expect(() => store.forgetWorktree(one.worktree, later(2_000))).toThrow("still holds this workspace");
    expect(one.released()).toBeNull();
  });

  test.each([
    ["the next launch is reserved", (one: Ended) => { reserveHostedLaunch(store, one.runId, later(1_000)); }],
    ["the launch on record is another one", (one: Ended) => { store.handle.prepare("UPDATE housekeeping_cursor SET value = replace(value, 'bbbb', 'cccc') WHERE key = ?").run(`run_launch:${one.runId}`); }],
  ] as const)("the claim stays held when %s between the question and the save", (_name, change) => {
    const one = endedHost("between");
    const reaped = endingLeases(store, () => [one.leaseId], later(61_000), () => {
      change(one);
      return reap(store, later(61_000));
    });
    expect(reaped).toEqual([]);
    expect(one.released()).toBeNull();
  });
});

test("a file goes with a save that was undone, and stays once its commit went through", () => {
  const exec = store.handle.exec.bind(store.handle);
  const failing = (committed: boolean) => {
    const spy = vi.spyOn(store.handle, "exec").mockImplementation(sql => {
      if (sql === "COMMIT") { if (committed) exec(sql); throw new Error("The log is full."); }
      exec(sql);
    });
    let key = "";
    expect(() => store.transact(() => {
      store.createTask({ id: `saved-${committed}`, title: "A task" }, T0);
      key = writeEvidenceFile(dir, 7, `${committed}.json`, Buffer.from("{}"));
    })).toThrow("The log is full.");
    spy.mockRestore();
    expect(store.getTask(`saved-${committed}`) !== null).toBe(committed);
    expect(existsSync(join(dir, key))).toBe(committed);
  };
  failing(false);
  failing(true);
});

test("release inputs change before the lease and the nightly settlement", () => {
  const f = releaseFixture();
  try {
    const id = f.authority().id;
    const main = f.commit({ "docs/new.md": "next" });
    sealedCheck(f, f.taskId, f.approved, (_, units) => reportOf(units.map(file => ({ file, passed: ["answer"] }))));
    f.store.handle.prepare("INSERT INTO main_check_failure (repo, sha, run, item, opened_at) VALUES (?, ?, 1, 'unit:src/index.test.ts::answer', ?)").run(f.repo, f.approved, RELEASE_NOW.toISOString());
    justBeforeTheSave(() => expect(recordTrustedMain(f.store, f.repo, main, FIXTURE_REMOTE, RELEASE_NOW)).toBe(true), f.store);
    settleReleaseChecks(f.store, EVIDENCE(f), RELEASE_NOW);
    expect(f.store.handle.prepare("SELECT cleared_at FROM main_check_failure").get()?.["cleared_at"]).toBe(RELEASE_NOW.toISOString());
    justBeforeTheSave(() => {
      expect(reserveRelease(f.store, { authority: id, kind: "deploy", taskId: f.taskId, candidate: f.approved, epoch: null, operationId: "direct", now: RELEASE_NOW }).ok).toBe(true);
    }, f.store);
    expect(takeReleaseLease(f.store, id, "other", RELEASE_NOW)).toMatchObject({ ok: false, why: expect.stringContaining("still running") });
  } finally { f.close(); }
});
