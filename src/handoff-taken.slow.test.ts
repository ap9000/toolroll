/**
 * A worker dies after it took a build's handoff: right after the commit, in the builder's self-check, or in the project's
 * check. The next worker hands the attempt back with no strike, and the attempt after it finishes that same commit,
 * whichever way its agent says so, through the same check, review and publication as any other build.
 *
 * The first worker is stopped by never answering it again at that exact point, so everything after it is what a dead
 * worker leaves: real Git, the real lease, settlement and recovery, with only the agent's detached host stood in for.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, test, vi } from "vitest";
import { build, type Runner } from "./builder.js";
import { AttemptLost, attemptOpened } from "./busy-retry.js";
import { setProjectCheckLevel } from "./check-levels.js";
import { acquireIfReady, currentClaim, finalize, reap } from "./claim.js";
import { disposeBuildOutcome, type Disposition } from "./dispose.js";
import { readVerifiedArtifact } from "./evidence.js";
import * as engine from "./engine-launch.js";
import { run } from "./exec.js";
import { forgetClosedHandoffs, recordOwnCommit } from "./handoff-taken.js";
import { hostIdentityKey } from "./host-custody.js";
import * as gateway from "./invoke.js";
import * as observations from "./observations.js";
import { adoptStartupRunsForRepo } from "./operate.js";
import * as hosts from "./run-host.js";
import * as stores from "./store.js";
import * as evidenceFacts from "./verification-evidence.js";
import * as checkouts from "./worktree.js";
import { wholeChangeBaseOf } from "./task-base.js";
import { OK, T0, attemptFile, doneFrom, makeFixture, promptOf } from "../test/build-checkout.js";
import { childHosts } from "../test/child-host.js";
import { presented } from "../test/route-fixture.js";
import { onRetry } from "../test/sqlite-lock.js";

afterEach(() => { vi.restoreAllMocks(); });

const POINTS = ["after the commit", "in the self-check", "on its merge with main, before that's recorded", "in the self-check, on its merge with main",
  "after the self-check's fix is committed", "in the project check", "in the project check, after the self-check's fix"] as const;
type Point = typeof POINTS[number] | "before settling" | "before staging" | "before the commit" | "while its agent runs";

const ENDINGS = ["a timeout", "unfinished work saved on top", "a used-up plan", "handed back before it began", "an unreadable commit"] as const;
type Ending = typeof ENDINGS[number];

/** A build whose worker dies at `point`. `during` acts as the build's own code there. */
async function died(point: Point, during: (wt: string) => (sh: (...args: string[]) => string) => void = () => () => {}, onDisk = false) {
  const made = makeFixture("turn", { quickCommand: "quick-check", checkLevel: "full", onDisk });
  const { store, taskRef, runId, repo, wt, evidence, sh, moveMain } = made;
  store.setVerifyCommand({ repo, command: "full-check", timeoutMs: 30_000, approvedBy: "alex" }, T0);
  let now = T0;
  const request = { taskId: "turn", taskRef, worktree: wt, evidenceRoot: evidence, runner: "builder-1", branch: "feat/a", now: T0, clock: () => now, model: "sonnet" };
  if (point.includes("with main")) moveMain("other.ts", "export const other = 3;\n");
  const gone: (() => Promise<void>)[] = [];
  /** Not dead after all: the newest attempt that was left there goes on, and settles as its worker would. */
  let wake = async (): Promise<Disposition> => { throw Error("no attempt was left anywhere"); };
  /** One attempt whose worker is never answered again once it reaches `at`. Returns what recovery needs. */
  const dies = async (id: number, leaseId: string, at: Point, act: (args: readonly string[]) => void, during: (sh: typeof made.sh) => void) => {
    const dead = Promise.withResolvers<void>(), reached = Promise.withResolvers<void>();
    dead.promise.catch(() => {});
    const die = <T,>(answer: T) => { during(sh); reached.resolve(); return dead.promise.then(() => answer); };
    let settling = false, committed = 0, checks = 0;
    const fixes = at.includes("fix");
    // The stand-in hosts keep the agent's answer for a worker that settles it again. They can't launch the self-check's second turn.
    const hosts = fixes ? null : childHosts(store, id, evidence, now);
    const git: Runner = async (file, args, options) => {
      const commits = args.includes("--no-verify");
      if ((at === "before settling" && settling) || (at === "before staging" && args.includes("add")) || (at === "before the commit" && commits)) return die({ ...OK, code: 1 });
      const ran = await run(file, args, options);
      if (at.includes("before that's recorded") && args.includes("reset")) return die(ran);
      if (!commits || ran.code !== 0) return ran;
      committed++;
      return (at === "after the commit" && committed === 1) || (at.startsWith("after the self-check's fix") && committed === 2) ? die(ran) : ran;
    };
    const verify: Runner = async (_, args) => {
      const quick = args.join(" ").includes("quick-check");
      if (fixes && quick && ++checks === 1) return { ...OK, code: 1, stderr: "TypeError: broken" };
      return at.startsWith(quick ? "in the self-check" : "in the project check") ? die(OK) : OK;
    };
    const attempt = build(store, { ...request, runId: id, leaseId, git, verify, agent: async (_, args) => {
      if (at === "while its agent runs") return die(OK);
      act(args);
      if (at === "before settling") during(sh);
      settling = true;
      return { ...OK, stdout: JSON.stringify({ result: "Done", session_id: "saved-session" }) };
    } });
    attempt.catch(() => {});
    gone.push(async () => { dead.reject(Error("the dead worker's process is gone")); await attempt.catch(() => {}); });
    wake = async () => {
      dead.resolve();
      return disposeBuildOutcome({ ...request, store, runId: id, leaseId, policy: "tick", origin: "direct", provider: "claude", worktreePath: wt, repo }, await attempt);
    };
    await Promise.race([reached.promise, attempt.then(ended => { throw Error(`the build ended first: ${JSON.stringify(ended)}`); })]);
    const { args } = (hosts ?? childHosts(store, id, evidence, now)).install(id, at === "while its agent runs" ? "crashed" : "exited", false);
    return { ...args, clock: () => now };
  };
  const says = (status: "completed" | "no-change", conclusion: string) => (args: readonly string[]) => {
    writeFileSync(join(wt, doneFrom(promptOf(args))), JSON.stringify({ version: 2, status, conclusion }));
  };
  const args = await dies(runId, "lease-sc", point, argv => {
    writeFileSync(join(wt, "names.ts"), `export const name = '${argv.includes("saved-session") ? "fixed" : "new"}';\n`);
    says("completed", "Updated names.")(argv);
  }, during(wt));

  /** The attempt after a recovery, through its own claim: its agent finds the work there and changes nothing. */
  let leases = 1;
  const waits: number[] = [];
  const next = () => {
    vi.restoreAllMocks();
    const leaseId = `lease-${++leases}`;
    const claim = () => acquireIfReady(store, taskRef, "builder-1", { token: "tok-b1", now, ttlMs: 60 * 60_000, newLeaseId: () => leaseId });
    // Every try after the first waits, as after a failure.
    const until = store.handle.prepare("SELECT until FROM hold WHERE task_ref = ? AND owner_kind = 'backoff' AND until > ?").get(taskRef, now.toISOString())?.["until"];
    if (until !== undefined) {
      expect(claim()).toMatchObject({ ok: false });
      waits.push(Date.parse(String(until)) - now.getTime());
      now = new Date(String(until));
    }
    const lease = claim();
    if (!lease.ok) throw Error(lease.reason);
    store.saveWorktree({ ...store.getWorktree(wt)!, leasedAt: now.toISOString(), releasedAt: null, verified: true });
    const id = store.startRun({ taskRef, role: "builder", leaseId, runner: "builder-1", branch: "feat/a", worktree: wt, now, ...presented(store, taskRef, "builder") });
    return { id, leaseId };
  };
  const diesAgain = async (at: Point) => {
    const { id, leaseId } = next();
    return { id, args: await dies(id, leaseId, at, says("completed", "The name is there."), () => {}) };
  };
  const again = async (status: "completed" | "no-change", meanwhile: (args: readonly string[]) => Promise<unknown> = async () => {}) => {
    const { id, leaseId } = next();
    const checked: string[] = [];
    const result = await build(store, { ...request, runId: id, leaseId,
      verify: async (_, command) => { checked.push(`${command.join(" ").includes("quick-check") ? "quick" : "full"} ${sh("rev-parse", "HEAD")}`); return OK; },
      agent: async (_, argv) => {
        await meanwhile(argv);
        says(status, "The name is there.")(argv);
        return { ...OK, stdout: JSON.stringify({ result: "Done", session_id: argv.includes("saved-session") ? "saved-session" : "next-session" }) };
      } });
    disposeBuildOutcome({ ...request, store, runId: id, leaseId, policy: "tick", origin: "direct", provider: "claude", worktreePath: wt, repo }, result);
    return { result, run: store.getRun(id)!, checked };
  };
  /** The attempt after a recovery ends in a way that settles nothing. */
  const ends = async (how: Ending) => {
    const { id, leaseId } = next();
    if (how === "handed back before it began") {
      // claim-handback.ts, for a pass that met a busy database here.
      finalize(store, leaseId, { kind: "hand-back", runId: id, taskId: "turn", message: "", now });
      return store.getRun(id)!;
    }
    const git: Runner = async (file, args, options) => how === "an unreadable commit" && args.includes("cat-file") ? { ...OK, code: 128, stderr: "fatal: unreadable" } : run(file, args, options);
    const result = await build(store, { ...request, runId: id, leaseId, git, verify: async () => OK, agent: async () => {
      if (how === "unfinished work saved on top") {
        writeFileSync(join(wt, "more.ts"), "export const more = 1;\n");
        return { ...OK, stdout: JSON.stringify({ result: "Stopped early" }) };
      }
      return how === "a used-up plan" ? { ...OK, code: 1 } : { ...OK, code: 143, timedOut: true };
    } });
    if (how === "a used-up plan") store.handle.prepare("UPDATE run SET terminal_class = 'usage-exhausted' WHERE id = ?").run(id);
    disposeBuildOutcome({ ...request, store, runId: id, leaseId, policy: "tick", origin: "direct", provider: "claude", worktreePath: wt, repo }, result);
    return store.getRun(id)!;
  };
  /** Its lease runs out, and another process releases it before anyone recovers the attempt. */
  const reaped = () => {
    now = new Date(now.getTime() + 61 * 60_000);
    expect(reap(store, now)).toHaveLength(1);
  };
  const records = () => store.handle.prepare("SELECT key FROM housekeeping_cursor WHERE key GLOB 'handoff-taken:*'").all().map(row => row["key"]);
  const close = async () => { for (const end of gone) await end(); store.close(); };
  return { ...made, args, again, diesAgain, ends, reaped, records, waits, wakes: () => wake(), close };
}

/** Two workers start at once, as after a restart that overlaps: one of them recovers it. */
async function recover(store: Parameters<typeof adoptStartupRunsForRepo>[0], args: Parameters<typeof adoptStartupRunsForRepo>[1]) {
  const both = await Promise.all(["one", "two"].map(incarnation => adoptStartupRunsForRepo(store, { ...args, incarnation })));
  await Promise.all(both.flatMap(one => one.tasks));
}

describe("a worker dies after taking the build's handoff", () => {
  test.each(POINTS.flatMap(point => (["completed", "no-change"] as const).map(status => [point, status] as const)))("%s, then the agent says %s", async (point, status) => {
    const { store, taskRef, runId, args, sh, again, records, waits, close } = await died(point);
    try {
      const head = sh("rev-parse", "HEAD"), commits = sh("rev-list", "--count", "HEAD");
      await recover(store, args);
      expect(store.getRun(runId)).toMatchObject({ outcome: "failed", reason: "interrupted" });
      expect(store.getTask("turn")?.state).toBe("queued");
      expect(store.refForId(taskRef)).toMatchObject({ strikes: 0 });
      expect(store.handle.prepare("SELECT count(*) AS n FROM claim WHERE released_at IS NULL").get()).toEqual({ n: 0 });

      const { result, run: next, checked } = await again(status);
      expect(result).toEqual(expect.objectContaining({ ok: true, committed: true }));
      // "built", never "no-change": only a built result is reviewed and published (dispose.ts).
      expect(next).toMatchObject({ outcome: "built", headRevision: head });
      expect(checked).toEqual([`quick ${head}`, `full ${head}`]);
      expect(store.runCheckFor(next.id)).toMatchObject({ status: "passed" });
      expect([sh("rev-parse", "HEAD"), sh("rev-list", "--count", "HEAD")]).toEqual([head, commits]);
      expect(store.refForId(taskRef)).toMatchObject({ strikes: 0 });
      expect(waits).toEqual([60_000]);
      if (point.includes("with main")) expect(wholeChangeBaseOf(store, taskRef, "feat/a")).toBe(sh("rev-parse", "main"));
      expect(records()).toEqual([]);
    } finally { await close(); }
  });

  test("a check that stops the worker every time ends after three builds, with a person told, and their Retry finishes the same commit", async () => {
    const { store, taskRef, args, sh, again, diesAgain, waits, close } = await died("in the project check");
    try {
      const head = sh("rev-parse", "HEAD");
      await recover(store, args);
      for (const strikes of [0, 3]) {
        const next = await diesAgain("in the project check");
        await recover(store, next.args);
        expect(store.refForId(taskRef)).toMatchObject({ strikes });
      }
      expect(waits).toEqual([60_000, 120_000]);
      expect(store.getTask("turn")?.state).toBe("failed");
      expect(store.handle.prepare("SELECT kind, push_class FROM notification WHERE kind = 'attempts-exhausted'").all()).toEqual([{ kind: "attempts-exhausted", push_class: "attention" }]);

      expect(store.requeueTask("turn", "alex", T0)).toMatchObject({ ok: true });
      const { run: next } = await again("no-change");
      expect(next).toMatchObject({ outcome: "built", headRevision: head });
      expect(store.refForId(taskRef)).toMatchObject({ strikes: 0 });
    } finally { await close(); }
  });

  test("so does one whose lease another process released each time before it was recovered", async () => {
    const { store, taskRef, args, diesAgain, reaped, waits, close } = await died("in the project check");
    try {
      reaped();
      await recover(store, args);
      for (const strikes of [0, 3]) {
        const next = await diesAgain("in the project check");
        reaped();
        await recover(store, next.args);
        expect(store.refForId(taskRef)).toMatchObject({ strikes });
      }
      expect(waits).toEqual([60_000, 120_000]);
      expect(store.getTask("turn")?.state).toBe("failed");
      // Two workers recovered each one; only one of them ended it.
      expect(store.handle.prepare("SELECT kind FROM incident").all()).toEqual([{ kind: "attempts-exhausted" }]);
      expect(store.handle.prepare("SELECT push_class FROM notification WHERE kind = 'attempts-exhausted'").all()).toEqual([{ push_class: "attention" }]);
    } finally { await close(); }
  });

  test.each(ENDINGS.flatMap(ending => (["completed", "no-change"] as const).map(status => [ending, status] as const)))("after %s in between, the finished commit still ends as a build when the agent says %s", async (ending, status) => {
    const { store, taskRef, args, sh, ends, again, records, close } = await died("in the project check");
    try {
      const finished = sh("rev-parse", "HEAD");
      await recover(store, args);
      expect((await ends(ending)).outcome).toBe("failed");
      const head = sh("rev-parse", "HEAD");
      expect(sh("rev-parse", ending === "unfinished work saved on top" ? "HEAD^" : "HEAD")).toBe(finished);
      const { run: next, checked } = await again(status);
      expect(next).toMatchObject({ outcome: "built", headRevision: head });
      expect(checked).toEqual([`quick ${head}`, `full ${head}`]);
      expect(store.refForId(taskRef)).toMatchObject({ strikes: 0 });
      expect(records()).toEqual([]);
    } finally { await close(); }
  });

  test("the record goes when the task is closed, not when it has only failed", async () => {
    const { store, args, records, close } = await died("in the project check");
    try {
      await recover(store, args);
      for (const [state, kept] of [["queued", 1], ["failed", 1], ["cancelled", 0]] as const) {
        store.handle.prepare("UPDATE task SET state = ? WHERE id = 'turn'").run(state);
        forgetClosedHandoffs(store);
        expect(records()).toHaveLength(kept);
      }
    } finally { await close(); }
  });

  test.each(["during", "after"] as const)("the first worker was only slow, and goes on %s the next attempt", async when => {
    const { store, taskRef, runId, args, sh, again, records, wakes, close } = await died("after the commit");
    try {
      const head = sh("rev-parse", "HEAD");
      await recover(store, args);
      const { run: next } = await again("completed", when === "during" ? wakes : undefined);
      if (when === "after") expect(await wakes()).toMatchObject({ kind: expect.stringContaining("fenced") });
      expect(store.getRun(runId)).toMatchObject({ outcome: "failed", reason: "interrupted" });
      expect(next).toMatchObject({ outcome: "built", headRevision: head });
      expect(store.refForId(taskRef)).toMatchObject({ strikes: 0 });
      expect(records()).toEqual([]);
    } finally { await close(); }
  });

  test.each(["while its agent runs", "in the self-check", "in the project check"] as const)("the next worker dies too, %s, and the attempt after that finishes the same commit", async point => {
    const { store, taskRef, args, sh, again, diesAgain, records, close } = await died("after the commit");
    try {
      const head = sh("rev-parse", "HEAD");
      await recover(store, args);
      const second = await diesAgain(point);
      await recover(store, second.args);
      expect(store.getRun(second.id)).toMatchObject({ outcome: "failed", reason: "interrupted" });
      // One record for the task, however often it's interrupted.
      expect(records()).toEqual([`handoff-taken:${taskRef}`]);

      const { result, run: next, checked } = await again("no-change");
      expect(result).toEqual(expect.objectContaining({ ok: true, committed: true }));
      expect(next).toMatchObject({ outcome: "built", headRevision: head });
      expect(checked).toEqual([`quick ${head}`, `full ${head}`]);
      expect(store.refForId(taskRef)).toMatchObject({ strikes: 0 });
      expect(records()).toEqual([]);
    } finally { await close(); }
  });

  test("the proof saved with a recovered commit holds no key its agent wrote in it", async () => {
    const { store, wt, evidence, args, sh, again, close } = await died("after the commit");
    const key = ["AKIA", "Q7ZP2M".repeat(3).slice(0, 16)].join(""), half = "wJ4xQ7z/".repeat(5);
    try {
      const head = sh("rev-parse", "HEAD");
      await recover(store, args);
      const { run: next } = await again("completed", async argv => {
        writeFileSync(join(wt, attemptFile(promptOf(argv), "PROOF")!), JSON.stringify({ version: 1, criteria: "Every line.", first: key, second: half }, null, 2));
      });
      expect(next).toMatchObject({ outcome: "built", headRevision: head });
      const proof = store.artifactsFor(next.id).find(one => one.kind === "proof")!, saved = readVerifiedArtifact(evidence, proof);
      const text = saved.ok ? saved.content.toString("utf8") : "";
      expect(proof).toMatchObject({ redacted: true });
      expect(text).toContain("Every line.");
      for (const part of [key, half]) expect(text).not.toContain(part);
    } finally { await close(); }
  });

  test("a finished commit that holds a protected file is refused", async () => {
    const { store, runId, sh, args, again, close } = await died("after the commit");
    try {
      sh("update-index", "--add", "--cacheinfo", `100644,${sh("hash-object", "-w", "names.ts")},.envrc`);
      sh("commit", "-q", "--amend", "--no-edit");
      sh("checkout", "-q", "--", ".envrc");
      recordOwnCommit(store, runId, sh("rev-parse", "HEAD"), T0);
      await recover(store, args);
      const { result } = await again("completed");
      expect(result).toMatchObject({ ok: false, reason: "commit-failure", message: expect.stringContaining(".envrc") });
    } finally { await close(); }
  });

  test("nobody waits for the database while a recovery asks the engine what still runs", async () => {
    const { store, runId, args, close } = await died("in the project check");
    try {
      const original = engine.execEngineLivenessSync, locked: string[] = [];
      let probes = 0;
      vi.spyOn(engine, "execEngineLivenessSync").mockImplementation((command, timeout) => {
        probes++;
        if ((store.handle as unknown as { isTransaction: boolean }).isTransaction) locked.push(command.join(" "));
        return original(command, timeout);
      });
      await recover(store, args);
      expect(store.getRun(runId)).toMatchObject({ reason: "interrupted" });
      expect(probes).toBeGreaterThan(0);
      expect(locked).toEqual([]);
    } finally { await close(); }
  });

  test("a finished attempt whose hand-back fails is handed back by the next try", async () => {
    const { store, taskRef, runId, wt, args, close } = await died("in the project check");
    try {
      // Its ending was written, but nothing of it was released.
      store.finishRun(runId, { outcome: "failed", reason: "interrupted", now: T0 });
      store.handle.prepare("DELETE FROM service_cursor WHERE key = ?").run(`host-quiescent:${runId}`);
      store.handle.exec("CREATE TEMP TRIGGER full BEFORE UPDATE OF released_at ON worktree BEGIN SELECT RAISE(ABORT, 'the disk is full'); END");
      const held: string[] = [];
      const { tasks } = await adoptStartupRunsForRepo(store, { ...args, progress: line => {
        if (!line.includes("remains held")) return;
        held.push(line);
        store.handle.exec("DROP TRIGGER full");
      } });
      await Promise.all(tasks);
      expect(held).toEqual([expect.stringContaining("the disk is full")]);
      expect(currentClaim(store, taskRef, T0)).toBeNull();
      expect(store.getWorktree(wt)?.releasedAt).not.toBeNull();
    } finally { await close(); }
  });

  test("a recovery waiting for its next try when the watch's time runs out doesn't take it", async () => {
    const { store, taskRef, runId, args, close } = await died("in the project check");
    try {
      store.handle.exec("CREATE TEMP TRIGGER full BEFORE UPDATE OF released_at ON worktree BEGIN SELECT RAISE(ABORT, 'the disk is full'); END");
      const { tasks } = await adoptStartupRunsForRepo(store, { ...args, progress: line => {
        if (!line.includes("remains held")) return;
        // Once it has begun to wait.
        queueMicrotask(() => { store.windowEnded = true; store.handle.exec("DROP TRIGGER full"); });
      } });
      await Promise.all(tasks);
      expect(store.windowEnded).toBe(true);
      expect(store.getRun(runId)?.outcome).toBeNull();
      expect(currentClaim(store, taskRef, T0)).toMatchObject({ leaseId: "lease-sc" });
    } finally { await close(); }
  });

  test.each(["at once", "during its wait"])("nor does one whose claim couldn't be renewed yet, because the database was busy (time runs out %s)", async when => {
    const { store, taskRef, runId, args, close } = await died("while its agent runs");
    try {
      const renew = stores.rebindAdoptedRunClaim;
      let renewals = 0;
      vi.spyOn(stores, "rebindAdoptedRunClaim").mockImplementation((...given) => {
        // Startup renews it, then the recovery does.
        if (++renewals !== 2) return renew(...given);
        if (when === "at once") store.windowEnded = true;
        else queueMicrotask(() => { store.windowEnded = true; });
        throw Object.assign(Error("database is locked"), { errcode: 5 });
      });
      const { tasks } = await adoptStartupRunsForRepo(store, args);
      await Promise.all(tasks);
      expect(renewals).toBe(2);
      expect(store.getRun(runId)?.outcome).toBeNull();
      expect(currentClaim(store, taskRef, T0)).toMatchObject({ leaseId: "lease-sc" });
    } finally { await close(); }
  });

  test("a host that crashes under a watch and leaves something running doesn't hold up the watch's end", async () => {
    const { store, taskRef, runId, wt, args, close } = await died("while its agent runs");
    const left = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: wt, stdio: "ignore", detached: true });
    const patience = setTimeout(() => left.kill("SIGKILL"), 20_000); // guard: bound what a watch that never ends would wait for
    try {
      const { record } = await hosts.inspectRunHostAsync("", runId) as { record: hosts.RunHostRecord };
      vi.restoreAllMocks();
      store.recordRunProcess(runId, left.pid!, T0, true);
      const crashed = Promise.withResolvers<void>();
      vi.spyOn(hosts, "inspectRunHostAsync").mockResolvedValue({ status: "alive", record, spec: { ...record, file: process.execPath, args: [], env: {}, secretEnv: [], owner: "builder-1", transport: "plain" } });
      vi.spyOn(hosts, "superviseRunHost").mockImplementation(async () => {
        store.setServiceCursor(`host-sealed:${runId}:${hostIdentityKey(record)}`, 1, T0);
        crashed.resolve();
        return { kind: "crashed", reason: "host crashed", lastSeq: 1 };
      });
      const { tasks } = await adoptStartupRunsForRepo(store, { ...args, shouldStop: () => false });
      await crashed.promise;
      store.windowEnded = true;
      await Promise.all(tasks);
      expect([left.exitCode, left.signalCode]).toEqual([null, null]);
      expect(store.getRun(runId)?.outcome).toBeNull();
      expect(currentClaim(store, taskRef, T0)).toMatchObject({ leaseId: "lease-sc" });
    } finally { clearTimeout(patience); left.kill("SIGKILL"); await close(); }
  });

  test("a recovery that lost the attempt while it asked what still runs writes nothing about it", async () => {
    const { store, runId, args, close } = await died("in the project check");
    try {
      const ended = spawn(process.execPath, ["-e", ""], { stdio: "ignore", detached: true });
      const exited = once(ended, "exit");
      store.recordRunProcess(runId, ended.pid!, T0, true);
      await exited;
      const open = () => store.handle.prepare("SELECT COUNT(*) AS n FROM run_process WHERE run = ? AND exited_at IS NULL").get(runId)?.["n"];
      const ask = checkouts.worktreeProcessOccupancy, seen: unknown[] = [];
      vi.spyOn(checkouts, "worktreeProcessOccupancy").mockImplementation((...given) => {
        seen.push(open());
        store.handle.exec("UPDATE claim SET incarnation = 'another'");
        return ask(...given);
      });
      const { tasks } = await adoptStartupRunsForRepo(store, args);
      await Promise.all(tasks);
      expect([seen, open()]).toEqual([[1], 1]);
      expect(store.getRun(runId)?.outcome).toBeNull();
    } finally { await close(); }
  });

  test("the attempt stays held while its check still runs", async () => {
    const { store, runId, wt, args, close } = await died("in the project check");
    const check = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: wt, stdio: "ignore", detached: true });
    store.recordRunProcess(runId, check.pid!, T0, true);
    try {
      const held: string[] = [];
      await recover(store, { ...args, progress: line => {
        if (!line.includes("remains held")) return;
        held.push(`${store.getRun(runId)?.outcome}`);
        check.kill("SIGKILL");
      } });
      expect(held).toEqual(["null"]);
      expect(store.getRun(runId)).toMatchObject({ reason: "interrupted" });
    } finally { check.kill("SIGKILL"); await close(); }
  });

  // Toolroll refuses protected files as it commits. A commit the build's own code made never met that rule.
  const own = (sh: (...args: string[]) => string) => { sh("commit", "-q", "--allow-empty", "-m", "made by the build"); };
  /** On the same base as Toolroll's would be, before it was made. */
  const ownInstead = (wt: string) => (sh: (...args: string[]) => string) => {
    writeFileSync(join(wt, "extra.ts"), "export const extra = 1;\n");
    sh("add", "names.ts", "extra.ts");
    own(sh);
  };
  test.each(["before staging", "before the commit", "in the self-check", "in the project check"] as const)("a commit the build's own code made %s isn't taken for Toolroll's", async point => {
    for (const status of ["completed", "no-change"] as const) {
      const { store, args, again, close } = await died(point, point.startsWith("before") ? ownInstead : () => own);
      try {
        await recover(store, args);
        const { run: next } = await again(status);
        expect(next.outcome).toBe(status === "completed" ? "failed" : "no-change");
        expect(store.publicationForRun(next.id)).toBeNull();
      } finally { await close(); }
    }
  });

  test("a picked-up build whose database is locked as it settles waits, and is finished", async () => {
    const { store, taskRef, runId, repo, args, sh, close } = await died("before settling", undefined, true);
    setProjectCheckLevel(store, repo, "off", "alex", T0);
    stores.shortWriterWait(store);
    const agent = vi.mocked(gateway.invokeAgent), answer = agent.getMockImplementation()!;
    const other = new DatabaseSync(store.databaseFile()!);
    let locks = 0;
    agent.mockImplementation(async (...call) => {
      const said = await answer(...call);
      if (locks++ === 0) {
        other.exec("BEGIN IMMEDIATE");
        onRetry(store.raw(), () => other.exec("COMMIT"), 3);
      }
      return said;
    });
    try {
      await recover(store, args);
      expect(locks).toBeGreaterThan(0);
      expect(other.isTransaction).toBe(false);
      expect(store.runsFor(taskRef).filter(one => one.role === "builder")).toHaveLength(1);
      expect(store.getRun(runId)).toMatchObject({ outcome: "built", headRevision: sh("rev-parse", "HEAD") });
      expect(store.getTask("turn")?.state).toBe("done");
    } finally { if (other.isTransaction) other.exec("ROLLBACK"); other.close(); await close(); }
  });

  test.each(["project check", "project check after no change", "evidence collection", "project check of a prepared commit"] as const)("another worker that takes a build over during its %s keeps it: this one finishes, notes and deletes nothing of it", async during => {
    const { store, taskRef, runId, repo, wt, evidence, sh } = makeFixture("turn", { checkLevel: "full", prepared: during.includes("prepared") });
    try {
      store.setVerifyCommand({ repo, command: "npm test", timeoutMs: 30_000, approvedBy: "alex" }, T0);
      attemptOpened(store, runId, { runner: "builder-1", incarnation: null });
      if (during === "evidence collection") {
        const digest = "a".repeat(64), head = sh("rev-parse", "HEAD");
        vi.spyOn(observations, "observationBrief").mockReturnValue({ kind: "evidence-observation", sourceRun: runId, gateDigest: digest, head, originalBase: head, unresolved: [{ id: "c1" }] } as unknown as ReturnType<typeof observations.observationBrief>);
        vi.spyOn(evidenceFacts, "verificationEvidence").mockReturnValue({ ok: true, digest } as unknown as ReturnType<typeof evidenceFacts.verificationEvidence>);
      }
      const state = () => [readdirSync(wt).filter(name => name !== "names.ts").sort(), store.handle.prepare("SELECT note FROM run_note").all(), store.getRun(runId)];
      let left: unknown;
      const result = build(store, { taskId: "turn", taskRef, worktree: wt, evidenceRoot: evidence, runner: "builder-1", branch: "feat/a", now: T0, clock: () => T0, model: "sonnet", runId, leaseId: "lease-sc",
        verify: async () => { store.handle.exec("UPDATE claim SET incarnation = 'another worker'"); left = state(); return OK; },
        agent: async (_, args) => {
          const status = during === "project check" ? "completed" : "no-change";
          if (status === "completed") writeFileSync(join(wt, "names.ts"), "export const name = 'new';\n");
          if (during === "evidence collection") writeFileSync(join(wt, observations.OBSERVATION_MAILBOX), JSON.stringify({ version: 1, observations: [{ criterion: "c1", at: "head", testPath: "names.test.ts", testName: "names" }] }));
          writeFileSync(join(wt, doneFrom(promptOf(args))), JSON.stringify({ version: 2, status, conclusion: "Names." }));
          return { ...OK, stdout: JSON.stringify({ result: "Done" }) };
        } });
      await expect(result).rejects.toBeInstanceOf(AttemptLost);
      expect(left).toBeDefined();
      expect(state()).toEqual(left);
    } finally { store.close(); }
  });

  test("a commit the agent made is still refused when the worker died before reading its handoff", async () => {
    const { store, runId, args, close } = await died("before settling", () => sh => { sh("add", "names.ts"); own(sh); });
    try {
      await recover(store, args);
      expect(store.getRun(runId)).toMatchObject({ outcome: "failed" });
      expect(store.getRun(runId)?.handoff).toMatch(/moved|commit/);
      expect(store.getRun(runId)?.headRevision).toBeNull();
    } finally { await close(); }
  });
});
