/**
 * Parallel builds on one project, from the service's own builder loop
 * (`watch`, which `up` runs once per project), against real git. Only the
 * agent is a stub: it stands where `claude` would, in the checkout it was
 * given, and answers in the CLI's output envelope.
 */
import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import * as gateway from "./invoke.js";
import * as hosts from "./run-host.js";
import * as custody from "./host-custody.js";
import * as loopYield from "./loop-yield.js";
import * as updates from "./update-primitives.js";
import type { EngineChannel } from "./engine-launch.js";
import { playsAnotherProcess } from "../test/no-programs-in-saves.js";
import { fakePid } from "../test/fake-pid.js";
import { watchBegins } from "../test/sqlite-lock.js";
import { bareLegacy } from "../test/route-fixture.js";
import { writeOrWait } from "./busy-retry.js";
import { acquire } from "./claim.js";
import { adoptStartupRunsForRepo, runOperate, EXIT } from "./operate.js";
import { run as exec, runClaudeStreamJsonl } from "./exec.js";
import { openStore, Store } from "./store.js";
import { register } from "./runner.js";
import type { Runner } from "./builder.js";
import { PROJECT_CONCURRENCY_DEFAULT, projectConcurrency, saveProjectConcurrency, savedProjectConcurrency } from "./project-concurrency.js";
import { buildReviewOf } from "./build-review.js";
import { setProjectCheckLevel } from "./check-levels.js";
import { termsArgs } from "../test/approval-terms.js";
import { initRepo } from "../test/git-identity.js";

const OK = { code: 0, stdout: "", stderr: "", timedOut: false, notFound: false };
const AGENT_SAID = JSON.stringify({ result: "Added the guard." });
const systemNow = performance.now.bind(performance);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** The agent's half of the terminal handoff protocol. */
const concludeDone = async (cwd: string, args: readonly string[]): Promise<void> => {
  const prompt = args[args.indexOf("-p") + 1] ?? "";
  const name = /STANDING-ORDERS-DONE-[0-9a-f]{16}\.json/.exec(prompt)?.[0];
  if (name !== undefined && cwd !== "") await writeFile(join(cwd, name), JSON.stringify({ version: 1, status: "completed", conclusion: "Added the guard." }));
};

describe("project concurrency settings", () => {
  test("the setting is saved per project, defaults to two, and a damaged file reads as the default", async () => {
    const dir = await mkdtemp(join(tmpdir(), "so-concurrency-"));
    try {
      const db = join(dir, "orders.db");
      expect(projectConcurrency(db, "/a")).toBe(PROJECT_CONCURRENCY_DEFAULT);
      expect(saveProjectConcurrency(db, "/a", 3)).toEqual({ before: 2, after: 3 });
      expect(projectConcurrency(db, "/a")).toBe(3);
      expect(projectConcurrency(db, "/b")).toBe(2);
      await writeFile(join(dir, "project-concurrency.json"), "{not json");
      expect(savedProjectConcurrency(db).size).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("parallel builds from the service's builder", () => {
  let base: string;
  let repo: string;
  let db: string;
  let pool: string;
  let lines: string[] = [];

  const git = (args: string[], cwd = repo) => exec("git", args, { cwd });
  const run = (argv: string[], agent: Runner, shouldStop?: () => boolean, extra: { reviewEveryMs?: number; gitRunner?: typeof exec } = {}) => {
    const [command = "", ...rest] = argv;
    lines = [];
    return runOperate(command, rest, line => lines.push(line), { databaseFile: db, agentRunner: agent, ...(shouldStop === undefined ? {} : { shouldStop }), ...extra });
  };
  const payload = () => {
    const opens = lines.map((line, index) => ({ line, index })).filter(one => one.line.startsWith("{"));
    return JSON.parse(lines.slice(opens[opens.length - 1]?.index ?? 0).join("\n"));
  };

  beforeEach(async () => {
    base = realpathSync(await mkdtemp(join(tmpdir(), "so-parallel-")));
    repo = join(base, "repo");
    db = join(base, "queue.db");
    pool = join(base, "pool");
    await initRepo(git, repo);
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  const idle: Runner = async () => ({ ...OK, stdout: AGENT_SAID });

  /** A worker of the given capacity bound to the repo, an approver, and approved tasks. */
  const setup = async (capacity: number, tasks: string[]) => {
    const store = openStore(db);
    const runnerToken = (() => {
      try {
        return register(store, { name: "builder-1", host: "test", capacity, repos: [repo], now: new Date() }).token;
      } finally {
        store.close();
      }
    })();
    await run(["approver", "add", "alex", "--json"], idle);
    const approverToken = payload().token as string;
    for (const phase of ["build", "plan", "review"]) {
      await run(["config", "set", phase, "--provider", "claude", "--model", "sonnet", "--as", "alex", "--token", approverToken, "--json"], idle);
    }
    for (const id of tasks) {
      await run(["task", "add", "the work", "--id", id, "--repo", repo], idle);
      await run(["task", "scope", id, "--goal", "add a guard on the payout path", "--acceptance", "It is fixed and verified.|manual-review"], idle);
      await run(["task", "approve", id, "--json"], idle);
      const digest = payload().scope.digest as string;
      await run(["task", "approve", id, "--yes", "--digest", digest, ...termsArgs(db, id), "--as", "alex", "--token", approverToken], idle);
    }
    return { runnerToken, approverToken };
  };

  /** The watch stops the moment every named task is done (or on its own signal): the
   * test waits for that event, and `--for` is only a safety cap a loaded machine never meets. */
  const watch = async (runnerToken: string, forMs: number, agent: Runner, done: string[] = []) => {
    let observer = null as ReturnType<typeof openStore> | null;
    const stop = done.length === 0 ? undefined : () => {
      observer ??= openStore(db);
      // Surface a launch refusal immediately instead of waiting for an impossible completion.
      if (done.length === 1 && observer.handle.prepare("SELECT 1 FROM run WHERE outcome = 'refused'").get()) return true;
      return done.every(id => observer!.getTask(id)?.state === "done");
    };
    try {
      return await run(["watch", "--runner", "builder-1", "--token", runnerToken, "--repo", repo, "--pool", pool,
        "--for", String(forMs), "--tick-every", "3600000", "--bridge-every", "3600000", "--reconcile-every", "3600000", "--json"], agent, stop);
    } finally {
      observer?.close();
    }
  };

  /** Holds each build open until `together` have started, or until no other build has
   * started for a short grace after the latest one (every lane the watch would open
   * starts in the same first pass), and records the most at once. A test that expects all
   * `together` to start passes a long grace: it ends the moment they have, so it costs nothing. */
  const overlapping = (together: number, holdMs: number, graceMs = 2_000) => {
    const seen = { active: 0, peak: 0, started: 0, checkouts: new Set<string>() };
    const agent: Runner = async (_file, args, options) => {
      const cwd = options?.cwd ?? "";
      seen.checkouts.add(cwd);
      seen.active++;
      seen.started++;
      seen.peak = Math.max(seen.peak, seen.active);
      let lastStarted = seen.started;
      let quietSince = Date.now();
      while (seen.started < together && Date.now() - quietSince < graceMs) {
        await sleep(20);
        if (seen.started !== lastStarted) { lastStarted = seen.started; quietSince = Date.now(); }
      }
      await sleep(holdMs);
      await writeFile(join(cwd, "guard.ts"), "export const guarded = true;\n");
      await concludeDone(cwd, args);
      seen.active--;
      return { ...OK, stdout: AGENT_SAID };
    };
    return { seen, agent };
  };

  const stateOf = async (id: string) => {
    await run(["task", "show", id, "--json"], idle);
    return payload().task.state as string;
  };

  test("two tasks of one project build at once, each in its own checkout, under the default setting", async () => {
    const { runnerToken } = await setup(3, ["t-1", "t-2"]);
    // A loaded release check can start the second build more than 2 s after the first.
    const { seen, agent } = overlapping(2, 300, 30_000);

    expect(await watch(runnerToken, 60_000, agent, ["t-1", "t-2"]), lines.join("\n")).toBe(EXIT.ok);

    expect(seen.peak).toBe(2);
    expect(seen.checkouts.size).toBe(2);
    expect(await stateOf("t-1")).toBe("done");
    expect(await stateOf("t-2")).toBe("done");
  });

  test("a review starts on its own beat while another lane is still blocked in a long build", async () => {
    const { runnerToken } = await setup(2, ["t-long", "t-short"]);
    const origin = join(base, "origin.git");
    const trustedUrl = "https://trusted.example/repo.git";
    await exec("git", ["init", "-q", "--bare", "-b", "main", origin], { cwd: base });
    await git(["push", "-q", origin, "main"]);
    const gitRunner: typeof exec = (file, args, options) => exec(
      file,
      args.includes(trustedUrl)
        ? args.map(arg => arg === trustedUrl ? origin : arg === "protocol.file.allow=never" ? "protocol.file.allow=always" : arg)
        : args,
      options,
    );
    const s = openStore(db);
    try {
      s.upsertProject(repo, "repo", new Date(), { remoteUrl: trustedUrl });
      setProjectCheckLevel(s, repo, "off", "alex", new Date());
      s.setReviewSwitch(repo, true, "alex", new Date());
    } finally {
      s.close();
    }

    let markLongStarted!: () => void;
    const longStarted = new Promise<void>(resolve => { markLongStarted = resolve; });
    let releaseLong!: () => void;
    const longGate = new Promise<void>(resolve => { releaseLong = resolve; });
    let longBlocked = false;
    let sawReviewerWhileLongBlocked = false;
    let reviewerRowWhileLongBlocked = false;
    let reviewCalls = 0;

    const safety = setTimeout(() => releaseLong(), 20_000); // guard: bound fail-safe ceiling if review never starts while lane 1 is blocked
    safety.unref?.();

    const agent: Runner = async (_file, args, options) => {
      const cwd = options?.cwd ?? "";
      const prompt = args[args.indexOf("-p") + 1] ?? "";
      const permMode = args.includes("--permission-mode") ? args[args.indexOf("--permission-mode") + 1] : null;
      if (permMode === "plan") {
        reviewCalls++;
        const check = openStore(db);
        try {
          const shortRef = check.lookupRef("t-short")!.id;
          const longRef = check.lookupRef("t-long")!.id;
          const shortReviewers = check.runsFor(shortRef).filter(one => one.role === "reviewer");
          const longOpenBuilder = check.runsFor(longRef).some(one => one.role === "builder" && one.outcome === null);
          if (longBlocked && longOpenBuilder && shortReviewers.length >= 1) {
            sawReviewerWhileLongBlocked = true;
            reviewerRowWhileLongBlocked = true;
            releaseLong();
          }
        } finally {
          check.close();
        }
        const requiredIds = [...prompt.matchAll(/^\| ([a-z][a-z0-9:_-]+) \[[^\]]+\]:/gm)].map(m => m[1]!);
        return {
          ...OK,
          stdout: JSON.stringify({
            structured_output: {
              version: 1,
              findings: [],
              invariants: requiredIds.map(id => ({ id, status: "satisfied", note: "Verified." })),
            },
            session_id: `rev-${reviewCalls}`,
          }),
        };
      }
      if (prompt.includes("t-long")) {
        longBlocked = true;
        markLongStarted();
        await longGate;
        longBlocked = false;
        await writeFile(join(cwd, "long.ts"), "export const long = true;\n");
        await concludeDone(cwd, args);
        return { ...OK, stdout: AGENT_SAID };
      }
      await longStarted;
      await writeFile(join(cwd, "short.ts"), "export const short = true;\n");
      await concludeDone(cwd, args);
      return { ...OK, stdout: AGENT_SAID };
    };

    let observer: ReturnType<typeof openStore> | null = null;
    const stopWhenBothReviewed = () => {
      observer ??= openStore(db);
      return ["t-long", "t-short"].every(id => {
        if (observer!.getTask(id)?.state !== "done") return false;
        const ref = observer!.lookupRef(id);
        if (ref === null) return false;
        const builtRun = observer!.runsFor(ref.id).find(one => one.role === "builder" && one.outcome === "built");
        return builtRun !== undefined && buildReviewOf(observer!, builtRun.id)?.state === "reviewed";
      });
    };

    try {
      const code = await run(
        ["watch", "--runner", "builder-1", "--token", runnerToken, "--repo", repo, "--pool", pool,
          "--for", "60000", "--tick-every", "3600000", "--bridge-every", "3600000", "--reconcile-every", "3600000", "--json"],
        agent,
        stopWhenBothReviewed,
        { reviewEveryMs: 200, gitRunner },
      );
      expect(code, lines.join("\n")).toBe(EXIT.ok);
    } finally {
      clearTimeout(safety);
      (observer as ReturnType<typeof openStore> | null)?.close();
    }

    expect(sawReviewerWhileLongBlocked).toBe(true);
    expect(reviewerRowWhileLongBlocked).toBe(true);
    expect(reviewCalls).toBe(2);
    expect(await stateOf("t-long")).toBe("done");
    expect(await stateOf("t-short")).toBe("done");
    const after = openStore(db);
    try {
      for (const id of ["t-long", "t-short"]) {
        const ref = after.lookupRef(id)!;
        const builtRun = after.runsFor(ref.id).find(one => one.role === "builder" && one.outcome === "built")!;
        expect(buildReviewOf(after, builtRun.id)).toMatchObject({ state: "reviewed" });
      }
    } finally {
      after.close();
    }
  }, 40_000);

  test("the worker's capacity still caps the total, whatever the project's number", async () => {
    const { runnerToken, approverToken } = await setup(2, ["t-1", "t-2", "t-3"]);
    expect(await run(["project", "concurrency", "3", "--repo", repo, "--as", "alex", "--token", approverToken, "--json"], idle)).toBe(EXIT.ok);
    expect(payload()).toMatchObject({ ok: true, before: 2, concurrency: 3, workerCapacity: 2 });
    // The change is the approver's, in the ledger as before → after.
    const store = openStore(db);
    try {
      expect(store.handle.prepare("SELECT actor, detail FROM action_ledger WHERE action = 'builds at once'").get()).toMatchObject({ actor: "alex", detail: "2 → 3" });
    } finally {
      store.close();
    }
    // Three would start together if anything let them; hold the first two long enough to see.
    const { seen, agent } = overlapping(3, 0);

    expect(await watch(runnerToken, 60_000, agent, ["t-1", "t-2", "t-3"]), lines.join("\n")).toBe(EXIT.ok);

    expect(seen.peak).toBe(2);
    expect(seen.started).toBe(3);
    for (const id of ["t-1", "t-2", "t-3"]) expect(await stateOf(id)).toBe("done");

    // Status shows the project's running builds against its limit.
    await run(["status", "--json"], idle);
    expect(payload().projects).toEqual([expect.objectContaining({ repo, running: 0, limit: 2 })]);
  });

  test("a project set to one builds one at a time", async () => {
    const { runnerToken, approverToken } = await setup(3, ["t-1", "t-2"]);
    expect(await run(["project", "concurrency", "1", "--repo", repo, "--as", "alex", "--token", approverToken, "--json"], idle)).toBe(EXIT.ok);
    const { seen, agent } = overlapping(2, 0);

    expect(await watch(runnerToken, 60_000, agent, ["t-1", "t-2"]), lines.join("\n")).toBe(EXIT.ok);

    expect(seen.peak).toBe(1);
    expect(await stateOf("t-1")).toBe("done");
    expect(await stateOf("t-2")).toBe("done");
  });

  test("changing the number is an approver's act", async () => {
    await setup(2, ["t-1"]);
    expect(await run(["project", "concurrency", "3", "--repo", repo, "--as", "alex", "--token", "wrong", "--json"], idle)).toBe(EXIT.refused);
    expect(payload()).toMatchObject({ ok: false, reason: "refused" });
    expect(await run(["project", "concurrency", "--repo", repo, "--json"], idle)).toBe(EXIT.ok);
    expect(payload()).toMatchObject({ concurrency: 2 });
    expect(await run(["project", "concurrency", "0", "--repo", repo, "--as", "alex", "--token", "x", "--json"], idle)).toBe(EXIT.usage);
  });

  // Use the real watch signal handlers, invocation, engine control loop and settlement.
  // Stand in for an already launched host and its engine replies. No provider runs.
  // "Locked": another process holds the database just as the stopped agent's answer is saved.
  const pressStop = (other: DatabaseSync, runId: number) => other.prepare(
    "INSERT INTO run_stop(run, task_ref, requested_by, requested_via, requested_at) SELECT id, task_ref, 'alex', 'cli', started_at FROM run WHERE id=?"
  ).run(runId);

  /** The steps that led here when the hand-back is one of them, however many there are. */
  const handBackStack = (): string | null => {
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 50;
    try {
      const stack = new Error().stack ?? "";
      return stack.includes("claim-handback") ? stack : null;
    } finally { Error.stackTraceLimit = limit; }
  };

  const quietWriteProbe = (store: Store, runId: number) => store.serviceCursor(`host-quiescent:${runId}`) === 1 &&
    store.raw().prepare("PRAGMA busy_timeout").get()?.["timeout"] === 0;

  async function adoptStoppedHost(store: Store, record: hosts.RunHostRecord, token: string, now: Date, onExit: () => void, held = false) {
    const { runId } = record;
    const runner = "builder-1";
    vi.spyOn(hosts, "inspectRunHostAsync").mockResolvedValue({ status: "alive", record,
      spec: { ...record, file: process.execPath, args: [], env: {}, secretEnv: [], owner: runner, transport: "plain" } });
    vi.spyOn(hosts, "superviseRunHost").mockImplementation(async () => {
      onExit();
      store.workerShutdown = { handoff: false };
      store.setServiceCursor(`host-sealed:${runId}:${custody.hostIdentityKey(record)}`, 1, now);
      return { kind: "exited", lastSeq: 0, exit: { ...OK, v: 1, runId, hostPid: record.pid, hostStarted: record.started,
        specDigest: record.specDigest, stopped: true, stoppedByPlane: true, sessionId: null, lastSeq: 0,
        egressCounts: null, finishedAt: now.toISOString(), error: null } };
    });
    let probes = 0;
    const adopted = await adoptStartupRunsForRepo(store, {
      runner, token, repo, pool, incarnation: "next", stateDir: base, evidenceRoot: join(base, "evidence"), agentRunner: idle,
      clock: () => now, shouldStop: () => !!store.workerShutdown, shouldHandoff: () => false, progress: line => lines.push(line),
      hostProbe: { exists: () => ++probes === 1 ? "present" : "absent", start: () => record.started },
    });
    await Promise.all(adopted.tasks);
    if (held) {
      expect(store.getRun(runId)?.outcome).toBeNull();
      expect(lines.filter(line => line.includes(`run #${runId} remains held`))).toHaveLength(1);
      return;
    }
    expect(store.getRun(runId)).toMatchObject({ outcome: "failed", reason: "interrupted" });
    expect(store.stopOf(runId)).toMatchObject({ requestedBy: "alex", settlement: "interrupted" });
  }

  test.each([
    ["grace"], ["grace", "locked"], ["second signal"], ["update"], ["person"], ["person", "locked"], ["no proof"], ["no proof", "held"], ["interrupted"],
    ["during", "locked"], ["freed", "locked"], ["held", "locked"], ["takeover", "locked"],
  ] as const)("host shutdown: %s %s", async (mode, busy?: "locked" | "held") => {
    const locked = busy === "locked";
    const { runnerToken } = await setup(1, ["hosted"]);
    const session = "70000000-0000-4000-8000-000000000002";
    const stops: string[] = [];
    const stopTimes: number[] = [];
    const settled: string[] = [];
    const before: (string | null)[] = [];
    const resumes: (string | null)[] = [];
    const invoke = gateway.invokeAgent;
    const supervise = hosts.superviseRunHost;
    let updating = false;
    let handoffs = 0;
    let finish = false;
    vi.spyOn(updates, "updateHostHandoffActive").mockImplementation(() => updating);
    const prolonged = mode === "freed" || mode === "held" || mode === "takeover";
    let launched: hosts.RunHostRecord | undefined;
    let saveError: unknown;
    const handbackWaits: unknown[] = [];
    // Every limit on a wait is read from this clock. It runs at a tenth of the real one, so a slow machine never uses a
    // limit up; a case that needs one to pass moves the clock itself.
    let elapsed = 0;
    const opened = systemNow();
    vi.spyOn(performance, "now").mockImplementation(() => opened + (systemNow() - opened) / 10 + elapsed);
    // The worker's lease proofs, which every other save lets go first.
    let proofs = 0;
    const prove = loopYield.withPriorityWriter;
    vi.spyOn(loopYield, "withPriorityWriter").mockImplementation(async (at, body) => {
      proofs++;
      try { return await prove(at, body); } finally { proofs--; }
    });
    // A faked clock starts at zero. A lock met before it would lie in the future, and count as just met until then, so
    // it goes on from the real one.
    let began = 0;
    const fakeClock = () => {
      began = performance.now();
      vi.useFakeTimers();
      const faked = performance.now.bind(performance);
      performance.now = () => began + faked();
    };
    vi.spyOn(gateway, "invokeAgent").mockImplementation(async (store, runId, spec, invocation, options) => {
      const run = store.getRun(runId)!;
      resumes.push(invocation.resumeSession);
      // A successor cannot prove exit before the process witness it inherited.
      const observedAt = new Date();
      const record: hosts.RunHostRecord = {
        v: 1, runId, pid: fakePid(runId), started: "fixture", specDigest: "a".repeat(64), lastSeq: 0,
        hostDir: base, runtimeDist: base, specPath: join(base, "spec.json"), taskId: "hosted", createdAt: observedAt.toISOString(),
        role: run.role, provider: run.provider, model: run.model, leaseId: run.leaseId, taskRef: run.taskRef,
        branch: run.branch, worktree: run.worktree, phase: invocation.phase,
      };
      launched = record;
      // Toolroll's engine writes to this database too, so these wait for their turn like any save of the app.
      await writeOrWait(store, () => {
        store.handle.prepare("INSERT OR REPLACE INTO housekeeping_cursor(key,value,updated_at) VALUES(?,?,?)")
          .run(`run_launch:${runId}`, JSON.stringify({ ...record, phase: "host-launch-started" }), run.startedAt);
        store.stampProviderStart(runId, observedAt);
        store.recordRunProcess(runId, record.pid, observedAt);
      });
      const draft = join(run.worktree!, "half.ts");
      if (finish) {
        expect(readFileSync(draft, "utf8")).toBe("export const half = true;\n");
        await concludeDone(run.worktree!, ["-p", invocation.brief]);
      } else await writeFile(draft, "export const half = true;\n");
      if (mode === "person") await writeOrWait(store, () => store.requestRunStop({ runId, taskRef: run.taskRef, by: "alex", via: "cli" }, new Date()));
      fakeClock();
      try {
        return await invoke(store, runId, spec, invocation, { ...options, adoptHost: { record, context: null } });
      } catch (error) {
        saveError = error;
        if (prolonged && other.isTransaction) {
          if (mode === "held") {
            // The lock survives display cleanup and the hand-back's short allowance. Let watch cleanup proceed afterwards.
            const restore = watchBegins(store.raw(), connection => {
              const stack = handBackStack();
              if (stack === null) return;
              handbackWaits.push(connection.prepare("PRAGMA busy_timeout").get()?.["timeout"]);
              elapsed += 250;
              if (!stack.includes("lastChance")) return;
              restore();
              other.exec("ROLLBACK");
            });
          } else {
            other.exec("COMMIT");
            if (mode === "takeover") {
              // Change owners after the first check, immediately before the hand-back takes the write lock.
              const restore = watchBegins(store.raw(), () => {}, () => {
                if (handBackStack() === null) return;
                restore();
                other.prepare("UPDATE claim SET incarnation='next' WHERE lease_id=?").run(run.leaseId);
              });
            }
          }
        }
        throw error;
      } finally { vi.useRealTimers(); }
    });
    vi.spyOn(hosts, "superviseRunHost").mockImplementation(async (stateDir, record, controls) => {
      const { runId } = record;
      controls!.onSessionId!(session);
      updating = mode === "update";
      const engine: EngineChannel = {
        onEvent: () => () => {},
        async request<T>(_method: string, path: string, body?: unknown) {
          if (path.endsWith("/stop")) {
            stops.push((body as { reason: string }).reason);
            stopTimes.push(performance.now() - began);
            return { status: mode === "no proof" ? 503 : 200, body: {} as T };
          }
          if (path.endsWith("/handoff")) {
            handoffs++;
            return { status: mode === "no proof" ? 503 : 200, body: { handedOff: [runId] } as T };
          }
          // The launch is registered even if replay has not answered yet. Exit proof can take over 5s.
          if (mode === "second signal" && performance.now() - began < 6_000) return { status: 503, body: {} as T };
          const exited = finish || (stops.length > 0 && mode !== "no proof");
          if (path.endsWith("/exit")) return { status: 200, body: {
            ...OK, v: 1, runId, hostPid: record.pid, hostStarted: record.started, specDigest: record.specDigest,
            lastSeq: 0, stopped: !finish, code: finish ? 0 : 137, egressCounts: null,
            stdout: [JSON.stringify({ type: "system", subtype: "init", session_id: session }),
              ...(finish ? [JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Added the guard.", session_id: session })] : [])].join("\n"),
          } as T };
          return { status: 200, body: { events: [], summary: { status: exited ? "exited" : "alive", lastSeq: 0 } } as T };
        },
      };
      before.push(controls!.shouldStopRun!());
      process.emit("SIGTERM");
      if (!finish && mode !== "grace") process.emit("SIGINT");
      const pending = supervise(stateDir, record, {
        ...controls, engine, sealExit: () => {},
        deadlineMs: 20_000,
      }).then(result => { settled.push(result.kind); return result; }).catch(error => error);
      if (!finish && mode === "grace") {
        await vi.advanceTimersByTimeAsync(999);
        expect(stops).toEqual([]);
      }
      if (mode === "no proof") {
        await vi.advanceTimersByTimeAsync(7_999);
        expect(settled).toEqual([]);
        expect(stopTimes.at(-1)).toBeGreaterThan(5_000);
        await vi.advanceTimersByTimeAsync(251);
      } else await vi.advanceTimersByTimeAsync(finish ? 500 : mode === "second signal" ? 7_999 : 3_000);
      const result = await Promise.race([pending, Promise.resolve(null)]);
      if (!result || result instanceof Error) throw Error("host supervision did not finish");
      // The saves after this can wait for the database, which nobody advances a faked clock for. A lease proof still
      // waiting would lose its timer with that clock and hold every save up for good. The real clock goes on from the faked one.
      await vi.waitFor(() => { expect(proofs).toBe(0); }, { interval: 10, timeout: 5_000 });
      const faked = performance.now();
      vi.useRealTimers();
      elapsed += Math.max(0, faked - performance.now());
      if (mode === "interrupted") throw Error(`Timed out supervising run host #${runId}\nprivate agent output`);
      if (result.kind === "exited") await writeOrWait(store, () => store.setServiceCursor(`host-sealed:${runId}:${custody.hostIdentityKey(record)}`, 1, new Date(record.createdAt)));
      if (locked && !finish) {
        const restore = watchBegins(store.raw(), () => {
          refused++;
          if (prolonged && refused === 1) return;
          restore();
          if (prolonged) elapsed += 1_001;
          else {
            if (mode === "during") pressStop(other, runId);
            other.exec("COMMIT");
          }
        }, () => {
          if (!other.isTransaction && quietWriteProbe(store, runId)) other.exec("BEGIN IMMEDIATE");
        });
      }
      return result;
    });
    const store = openStore(db);
    const other = playsAnotherProcess(new DatabaseSync(db));
    other.exec("PRAGMA busy_timeout = 5000");
    let refused = 0;
    vi.spyOn(store, "close").mockImplementation(() => {});
    const start = () => runOperate("watch", ["--runner", "builder-1", "--token", runnerToken, "--repo", repo,
      "--pool", pool, "--for", "10000", "--stop-grace", mode === "grace" && !finish ? "1000" : "30000"],
      line => lines.push(line), { databaseFile: db, agentRunner: idle, openDatabase: () => store });
    try {
      expect(await start(), lines.join("\n")).toBe(EXIT.ok);
      const ref = store.refFor("built-in", "hosted").id;
      const [first] = store.runsFor(ref);
      expect(settled, lines.join("\n")).toEqual([mode === "update" || mode === "no proof" ? "handed-off" : "exited"]);
      expect(before).toEqual([mode === "person" ? "stopped by alex" : null]);
      expect(refused).toBe(prolonged ? 2 : locked ? 1 : 0);
      expect(store.refForId(ref)?.strikes).toBe(0);
      if (prolonged || mode === "during") {
        expect(saveError).toMatchObject({ name: prolonged ? "WriterBusy" : "AttemptOver" });
        expect(store.serviceCursor(`host-quiescent:${first!.id}`)).toBe(1);
        const claim = store.handle.prepare("SELECT released_at, incarnation FROM claim WHERE lease_id=?").get(first!.leaseId)!;
        const checkout = store.getWorktree(first!.worktree!)!;
        if (mode === "held" || mode === "takeover") {
          if (mode === "held") expect([...new Set(handbackWaits)]).toEqual([0]);
          else expect(claim.incarnation).toBe("next");
          expect(first?.outcome).toBeNull();
          expect(claim.released_at).toBeNull();
          expect(checkout.releasedAt).toBeNull();
        } else {
          expect(first).toMatchObject({ outcome: "failed", reason: "interrupted" });
          expect(claim.released_at).toBeTruthy();
          expect(checkout.releasedAt).toBeTruthy();
          if (mode === "during") expect(store.stopOf(first!.id)).toMatchObject({ requestedBy: "alex", settlement: "interrupted" });
          else expect(store.stopOf(first!.id)).toBeNull();
        }
        return;
      }
      if (mode === "update") {
        expect(stops).toEqual([]);
        expect(handoffs).toBe(1);
      } else {
        expect(stops.length).toBeGreaterThan(0);
        expect(handoffs).toBe(0);
        if (mode === "second signal") expect(stopTimes[0]).toBeLessThan(1_000);
        if (mode === "person") expect(stops).toEqual(["stopped by alex"]);
      }
      if (mode === "interrupted") {
        expect(lines.filter(line => line.includes(`run #${first!.id} was interrupted`))).toEqual([expect.stringMatching(/timed out/i)]);
        expect(lines.join("\n")).not.toContain("private agent output");
      }
      if (mode === "update" || mode === "no proof" || mode === "interrupted") {
        expect(first?.outcome).toBeNull();
        expect(store.handle.prepare("SELECT released_at FROM claim WHERE lease_id=?").get(first!.leaseId)?.released_at).toBeNull();
        if (mode === "no proof") {
          // Only the successor can now prove exit. Its own shutdown races the save of that answer.
          vi.restoreAllMocks();
          const record = launched!;
          const now = new Date(record.createdAt);
          const { runId } = record;
          delete store.workerShutdown;
          await adoptStoppedHost(store, record, runnerToken, now, () => {
            const restore = watchBegins(store.raw(), () => {
              restore();
              refused++;
              pressStop(other, runId);
              // Something else of this attempt still runs: this test.
              if (busy === "held") other.prepare(`INSERT INTO run_process(run, pid, host, process_group, observed_at, boot_id, machine_id)
                SELECT run, ?, host, 0, observed_at, boot_id, machine_id FROM run_process WHERE run=? LIMIT 1`).run(process.pid, runId);
              other.exec("COMMIT");
            }, () => {
              if (quietWriteProbe(store, runId)) other.exec("BEGIN IMMEDIATE");
            });
          }, busy === "held");
          expect(refused).toBe(1);
          if (busy === "held") {
            expect(store.currentLiveLease(ref, now)).toBe(first!.leaseId);
            expect(store.getWorktree(first!.worktree!)?.releasedAt).toBeNull();
            return;
          }
          expect(store.currentLiveLease(ref, now)).toBeNull();
          expect(store.getWorktree(first!.worktree!)?.releasedAt).toBe(now.toISOString());
        }
      } else if (mode === "person") {
        expect(first?.outcome).not.toBeNull();
        expect(store.stopOf(first!.id)).toMatchObject({ requestedBy: "alex", settlement: "interrupted" });
      } else {
        expect(first).toMatchObject({ outcome: "failed", reason: "interrupted", sessionId: session });
        expect(readFileSync(join(base, "evidence", String(first!.id), "service-stop-work.patch"), "utf8")).toContain("half.ts");
        expect(store.stopOf(first!.id)).toBeNull();
        expect(store.getTask("hosted")?.state).toBe("queued");
        if (mode === "grace") {
          finish = true;
          expect(await start(), lines.join("\n")).toBe(EXIT.ok);
          expect(before).toEqual([null, null]);
          expect(resumes).toEqual([null, session]);
          expect(stops).toHaveLength(1);
          expect(settled).toEqual(["exited", "exited"]);
          expect(store.runsFor(ref).find(r => r.id !== first!.id)).toMatchObject({
            outcome: "failed", reason: "interrupted", headRevision: null,
          });
          expect(store.getTask("hosted")?.state, lines.join("\n")).toBe("queued");
          expect(readFileSync(join(first!.worktree!, "half.ts"), "utf8")).toContain("half");
        }
      }
    } finally { vi.restoreAllMocks(); store.close(); other.close(); }
  });

  test("host shutdown: an adopted scout waits for host exit and settles the person's Stop", async () => {
    const store = openStore(db);
    const now = new Date(), runner = "builder-1", taskId = "research", leaseId = "scout-lease";
    try {
      const { token } = register(store, { name: runner, host: "test", capacity: 1, repos: [repo], now });
      store.createTask({ id: taskId, title: "Trace a report" }, now);
      const taskRef = store.refFor("built-in", taskId).id;
      store.placeTask(taskRef, repo);
      expect(acquire(store, taskRef, runner, { token, now, newLeaseId: () => leaseId }).ok).toBe(true);
      const run = { runner, taskRef, leaseId, role: "scout", branch: "research", worktree: repo, provider: "claude", model: "sonnet" } as const;
      const runId = store.startRun({ ...run, now, ...bareLegacy("build", run.provider, run.model) });
      const record: hosts.RunHostRecord = { ...run, runId, taskId, v: 1, phase: "build", pid: fakePid(runId),
        started: "fixture", specDigest: "a".repeat(64), lastSeq: 0, hostDir: base, runtimeDist: base,
        specPath: join(base, "spec.json"), createdAt: now.toISOString() };
      store.handle.prepare("INSERT INTO housekeeping_cursor(key,value,updated_at) VALUES(?,?,?)")
        .run(`run_launch:${runId}`, JSON.stringify({ ...record, phase: "host-launch-started" }), now.toISOString());
      await adoptStoppedHost(store, record, token, now, () => {
        store.requestRunStop({ runId, taskRef, by: "alex", via: "cli" }, now);
      });
    } finally { vi.restoreAllMocks(); store.close(); }
  });

  test("stopping the service mid-run saves the work, hands the task back with no strike, and the next start resumes it", async () => {
    const { runnerToken } = await setup(2, ["t-stop"]);
    let first = true;
    const session = "70000000-0000-4000-8000-000000000001";
    const stoppedMidRun: Runner = async (_file, _args, options) => {
      const cwd = options?.cwd ?? "";
      // Half the work, then the service is told to stop (as Ctrl-C or a
      // service manager would), and the agent's process ends before handing off.
      await writeFile(join(cwd, "half.ts"), "export const half = true;\n");
      // Give recovery an actual process exit and an id from the stream, before any result.
      const child = await runClaudeStreamJsonl(process.execPath, ["-e",
        `console.log(JSON.stringify({type:"system",subtype:"init",session_id:"${session}"})); process.exitCode = 143;`], options);
      expect(child.code).toBe(143);
      first = false;
      process.emit("SIGINT");
      return child;
    };

    expect(await watch(runnerToken, 20_000, stoppedMidRun), lines.join("\n")).toBe(EXIT.ok);
    expect(first).toBe(false);

    const store = openStore(db);
    let worktree = "";
    try {
      const ref = store.refFor("built-in", "t-stop").id;
      const [attempt] = store.runsFor(ref);
      expect(attempt).toMatchObject({ outcome: "failed", reason: "interrupted" });
      expect(attempt?.sessionId).toBe(session);
      expect(store.stopQuiescenceProblem(attempt!.id)).toBeNull();
      worktree = attempt!.worktree ?? "";
      // Its work is still in its checkout, and saved as a patch beside its evidence.
      expect(readFileSync(join(worktree, "half.ts"), "utf8")).toContain("half");
      const patch = join(base, "evidence", String(attempt!.id), "service-stop-work.patch");
      expect(existsSync(patch)).toBe(true);
      expect(readFileSync(patch, "utf8")).toContain("half.ts");
      // It says so, in plain words.
      const said = store.handle.prepare("SELECT handoff FROM run WHERE id = ?").get(attempt!.id);
      expect(String(said?.["handoff"])).toMatch(/^Toolroll stopped while this task was building\. Its work is kept in .* and saved as .*; the task is back in the queue and continues from there\. Run `toolroll` again to continue\.$/);
      // Handed back, not failed: queued, no strike, no hold.
      expect(store.getTask("t-stop")?.state).toBe("queued");
      expect(store.handle.prepare("SELECT strikes FROM task_ref WHERE id = ?").get(ref)).toMatchObject({ strikes: 0 });
      expect(store.handle.prepare("SELECT COUNT(*) AS n FROM hold WHERE task_ref = ? AND (until IS NULL OR until > ?)").get(ref, new Date().toISOString())).toMatchObject({ n: 0 });
      expect(store.handle.prepare("SELECT COUNT(*) AS n FROM claim WHERE task_ref = ? AND released_at IS NULL").get(ref)).toMatchObject({ n: 0 });
    } finally {
      store.close();
    }

    // The service starts again: the task resumes in the same checkout, from the kept work.
    let resumedFrom: string | null = null;
    let resumedSession: string | undefined;
    const resumes: Runner = async (_file, args, options) => {
      const cwd = options?.cwd ?? "";
      resumedSession = args.includes("--resume") ? args[args.indexOf("--resume") + 1] : undefined;
      resumedFrom = existsSync(join(cwd, "half.ts")) ? cwd : null;
      await writeFile(join(cwd, "guard.ts"), "export const guarded = true;\n");
      await concludeDone(cwd, args);
      return { ...OK, stdout: JSON.stringify({ result: "Added the guard.", session_id: session }) };
    };
    expect(await watch(runnerToken, 60_000, resumes, ["t-stop"]), lines.join("\n")).toBe(EXIT.ok);
    const after = openStore(db);
    try {
      const ref = after.refFor("built-in", "t-stop").id;
      const runs = after.runsFor(ref).sort((a, b) => a.id - b.id);
      expect(runs[1]).toMatchObject({ sessionId: session, parentRun: runs[0]!.id, worktree });
      expect(resumedFrom, runs[1]?.reason ?? "").toBe(worktree);
      expect(resumedSession).toBe(session);
      expect(await stateOf("t-stop")).toBe("done");
      expect(runs.map(one => one.outcome)).toEqual(["failed", "built"]);
      const committed = await git(["show", "--stat", "--format=", `refs/heads/${runs[1]!.branch}`]);
      expect(committed.stdout).toContain("half.ts");
    } finally {
      after.close();
    }
  }, 40_000);

  test("a wake counter that cannot be read ends the watch at once, and the lease and the record of the watch still close", async () => {
    // Capacity 3 with the default of two builds a project: the loop and one extra build lane both doze on the shared poller.
    const { runnerToken } = await setup(3, []);
    const real = Store.prototype.wakeSeq;
    let reads = 0;
    // After a few beats both are dozing; from then on the counter cannot be read (a disk error, say).
    const spy = vi.spyOn(Store.prototype, "wakeSeq").mockImplementation(function (this: Store) {
      if (++reads > 12) throw new Error("the wake counter could not be read");
      return real.call(this);
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    const started = Date.now();
    try {
      expect(await watch(runnerToken, 60_000, idle), lines.join("\n")).toBe(EXIT.failed);
      await sleep(100);
    } finally {
      spy.mockRestore();
      process.removeListener("unhandledRejection", onUnhandled);
    }
    expect(Date.now() - started).toBeLessThan(30_000); // far short of --for: the lane saw the stop too
    expect(lines.join("\n")).toContain("the wake counter could not be read");
    expect(unhandled).toEqual([]);
    const store = openStore(db);
    try {
      const now = new Date().toISOString();
      expect(store.handle.prepare("SELECT COUNT(*) AS n FROM watch_lease WHERE expires_at > ?").get(now)).toMatchObject({ n: 0 });
      expect(store.handle.prepare("SELECT COUNT(*) AS n FROM watch_lease").get()).toMatchObject({ n: 1 });
      expect(store.handle.prepare("SELECT COUNT(*) AS n FROM watch_episode WHERE ended_at IS NULL").get()).toMatchObject({ n: 0 });
      expect(store.handle.prepare("SELECT COUNT(*) AS n FROM watch_episode").get()).toMatchObject({ n: 1 });
    } finally {
      store.close();
    }
  }, 40_000);
});
