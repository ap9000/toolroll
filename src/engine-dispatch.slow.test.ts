/**
 * Slice 1 integration tests:
 * 1. Standalone `toolroll watch` spawns an ephemeral `toolroll-engine` over an anonymous socketpair FD
 *    and dispatches an approved task end-to-end through the Rust scheduler + TS single-task policy
 *    (fixes Codex Round-2 HIGH 5 & HIGH 4).
 * 2. `DispatchCoordinator.deleteBranch` holds BOTH Rust `/v1/landing-holds/{acquire,release}` AND
 *    same-boundary exclusion so a held task is never popped while landed-branch deletion is active
 *    (fixes Codex Round-1 HIGH 3).
 * 3. A worker's own engine (`OwnEngine`) restarts by itself after it dies, so a crashed engine never leaves the
 *    builder silently not building.
 */
import { pinGemini } from "../test/gemini-pin.js";
import { afterEach, describe, expect, test } from "vitest";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openStore } from "./store.js";
import { register } from "./runner.js";
import { addApprover, approve, propose } from "./scope.js";
import { runOperate, runUpRole, EXIT } from "./operate.js";
import { EngineRoleClient, OwnEngine, spawnEngine, type EngineChannel } from "./engine-launch.js";
import { DispatchCoordinator, startDispatchWorker } from "./dispatch-worker.js";
import { awaitWriter } from "./loop-yield.js";
import { setProjectCheckLevel } from "./check-levels.js";
import { termsArgs } from "../test/approval-terms.js";
import { observeDispatchRetry } from "../test/sqlite-lock.js";
import { outsideTempDir } from "../test/short-temp.js";
import type { Runner } from "./builder.js";
import { clearProviderKey, saveProviderKey } from "./keys.js";
import { modeDigestOf, modeTermsJson, presetTerms } from "./modes.js";
import { storeEvidence } from "./evidence.js";
import { sealVerificationReceipt } from "./verification-evidence.js";
import { maybeRequestAutoReview } from "./dispose.js";
import { buildReviewOf } from "./build-review.js";
import { buildIdentity, memoryChannel, type RoleToParent } from "./up-processes.js";
import { addRepos, updateRepos } from "./repos.js";
import { PACKAGE_VERSION } from "./version.js";

async function waitForFact(label: string, check: () => boolean, limitMs = 20_000): Promise<void> {
  const deadline = Date.now() + limitMs; // guard: bound fact poll wait
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 25)); // guard: bound fact poll interval
  }
}

function initGitRepo(repo: string): void {
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "init\n");
  execFileSync("git", ["add", "README.md"], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
}

const dirs: string[] = [];
function scratch(prefix: string): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("Slice 1: Rust engine dispatch, landing-hold exclusion & engine restart", () => {
  test("standalone `toolroll watch` dispatches an approved task end-to-end via ephemeral toolroll-engine", async () => {
    const dir = scratch("tr-watch-eng-");
    const dbFile = join(dir, "orders.db");
    const repo = join(dir, "repo");
    const pool = join(dir, "pool");
    initGitRepo(repo);

    const store = openStore(dbFile);
    let runnerToken = "";
    try {
      setProjectCheckLevel(store, repo, "off", "owner", new Date());
      const reg = register(store, { name: "watch-r1", host: "h", capacity: 1, repos: [repo], agents: ["claude"], now: new Date() });
      runnerToken = reg.token;
    } finally {
      store.close();
    }

    const runCli = async (cmd: string, args: string[], agentRunner?: Runner) => {
      const lines: string[] = [];
      const code = await runOperate(cmd, ["--db", dbFile, "--json", ...args], line => lines.push(line), {
        ...(agentRunner === undefined ? {} : { agentRunner }),
      });
      return { code, lines };
    };

    // Bootstrap approver + config + create + approve a build task
    const added = await runCli("approver", ["add", "alice"]);
    expect(added.code).toBe(EXIT.ok);
    const approverToken = String(JSON.parse(added.lines.at(-1)!).token);
    for (const phase of ["build", "plan", "review"]) {
      const cfg = await runCli("config", ["set", phase, "--provider", "claude", "--model", "sonnet", "--as", "alice", "--token", approverToken]);
      expect(cfg.code).toBe(EXIT.ok);
    }
    const created = await runCli("task", ["add", "Standalone watch engine dispatch", "--id", "t-watch-1", "--repo", repo]);
    expect(created.code).toBe(EXIT.ok);
    const taskId = "t-watch-1";
    const scoped = await runCli("task", ["scope", taskId, "--goal", "Add standalone watch proof file", "--acceptance", "Proof file written|manual-review"]);
    expect(scoped.code).toBe(EXIT.ok);
    const preview = await runCli("task", ["approve", taskId]);
    const digest = String(JSON.parse(preview.lines.at(-1)!).scope.digest);
    const approved = await runCli("task", [
      "approve", taskId,
      "--yes",
      "--digest", digest,
      ...termsArgs(dbFile, taskId),
      "--as", "alice",
      "--token", approverToken,
    ]);
    expect(approved.code).toBe(EXIT.ok);

    let agentSawTask = false;
    let builtDone = false;
    const said: string[] = [];
    const stubAgent: Runner = async (_file, args, options) => {
      const cwd = options?.cwd ?? "";
      const prompt = args[args.indexOf("-p") + 1] ?? "";
      const doneFile = /STANDING-ORDERS-DONE-[0-9a-f]{16}\.json/.exec(prompt)?.[0];
      if (cwd !== "") {
        writeFileSync(join(cwd, "proof.txt"), "dispatched via rust engine\n");
        if (doneFile !== undefined) {
          writeFileSync(join(cwd, doneFile), JSON.stringify({ version: 1, status: "completed", conclusion: "Wrote proof.txt" }));
        }
      }
      agentSawTask = true;
      return { code: 0, stdout: JSON.stringify({ result: "Wrote proof.txt" }), stderr: "", timedOut: false, notFound: false };
    };

    const watchCode = await runOperate(
      "watch",
      [
        "--db", dbFile,
        "--runner", "watch-r1",
        "--token", runnerToken,
        "--repo", repo,
        "--pool", pool,
        "--for", "15000",
        "--tick-every", "60000",
        "--reconcile-every", "60000",
        "--bridge-every", "60000",
      ],
      line => said.push(line),
      {
        agentRunner: stubAgent,
        shouldStop: () => {
          if (!agentSawTask) return false;
          const check = openStore(dbFile);
          try {
            builtDone = check.getTask(taskId)?.state === "done";
            return builtDone;
          } finally {
            check.close();
          }
        },
      },
    );

    expect(watchCode).toBe(EXIT.ok);
    expect(agentSawTask, `the agent never started; the watch said:\n${said.join("\n")}`).toBe(true);

    const verify = openStore(dbFile);
    try {
      const ref = verify.lookupRef(taskId)!;
      const runs = verify.handle.prepare("SELECT outcome FROM run WHERE task_ref = ?").all(ref.id) as { outcome: string | null }[];
      expect(runs.some(r => r.outcome === "built")).toBe(true);
      // Confirm Rust engine populated task_dispatch_state (proving standalone watch ran through Rust!)
      const proj = verify.handle.prepare("SELECT task_ref, state FROM task_dispatch_state WHERE task_ref = ?").get(ref.id) as { task_ref: number; state: string } | undefined;
      expect(proj).toBeDefined();
    } finally {
      verify.close();
    }
  }, 45_000);

  test("DispatchCoordinator.deleteBranch enforces Rust landing-hold exclusion before releasing", async () => {
    const dir = scratch("tr-land-hold-");
    const dbFile = join(dir, "orders.db");
    const repo = join(dir, "repo");
    initGitRepo(repo);

    const store = openStore(dbFile);
    let taskRefId = 0;
    try {
      const now = new Date();
      register(store, { name: "r-hold", host: "h", capacity: 2, repos: [repo], agents: ["claude"], now });
      store.createTask({ id: "t-land-1", title: "Landed branch task" }, now);
      const ref = store.refFor("built-in", "t-land-1");
      taskRefId = ref.id;
      store.handle.prepare("UPDATE task_ref SET repo = ?, plan = 'requested' WHERE id = ?").run(repo, ref.id);
    } finally {
      store.close();
    }

    const engine = await spawnEngine({
      dbPath: dbFile,
      stateDir: dir,
      withExecutor: true,
      ephemeral: true,
      runner: "r-hold",
      repos: [repo],
    });
    const client = new EngineRoleClient(engine.executorStream!, engine.executorToken!);
    const open = openStore(dbFile);
    const coordinator = new DispatchCoordinator({ runner: "r-hold", engine: client, store: open, worker: null });
    try {
      // Wait for engine projection init and verify task is poppable before hold
      const syncRes = await client.request("POST", "/v1/dispatch/poke", {});
      expect(syncRes.status).toBe(200);

      let insidePopCandidate: unknown = "unset";
      const delRes = await coordinator.deleteBranch(
        { poolRoot: join(dir, "worktrees"), id: 1, cleanup: 1, kind: "branch", repo, target: "toolroll/t-land-1", expect: "0".repeat(40), taskId: "t-land-1", runId: null, head: "0".repeat(40), reason: "landed", actor: "test", why: null, completed: true },
        async () => {
          // While deleteBranch holds the landing lock, Rust MUST NOT pop t-land-1!
          const popped = await client.request<{ candidate: unknown }>("POST", "/v1/dispatch/pop", {
            runner: "r-hold",
            repos: [repo],
          });
          insidePopCandidate = popped.body.candidate;
          return { outcome: "already gone", why: null };
        },
      );
      expect(delRes.outcome).toBe("already gone");
      expect(insidePopCandidate).toBeNull();

      // Immediately after deleteBranch completes, landing hold is released and Rust pops t-land-1!
      const afterPop = await client.request<{ candidate: { taskRef: number; taskId: string } | null }>("POST", "/v1/dispatch/pop", {
        runner: "r-hold",
        repos: [repo],
      });
      expect(afterPop.body.candidate?.taskRef).toBe(taskRefId);
      expect(afterPop.body.candidate?.taskId).toBe("t-land-1");
    } finally {
      await coordinator.close();
      open.close();
      client.close();
      await engine.stop();
    }
  }, 30_000);

  test.each([["on the dispatch thread", true], ["in process", false]] as const)("a start that met a busy database is tried again as soon as it frees, %s", async (_where, offLoop) => {
    const dir = scratch("tr-busy-start-");
    const dbFile = join(dir, "orders.db");
    const repo = join(dir, "repo");
    initGitRepo(repo);
    const store = openStore(dbFile);
    register(store, { name: "r-busy", host: "h", capacity: 1, repos: [repo], agents: ["claude"], now: new Date() });
    store.createTask({ id: "t-busy-1", title: "Starts during a busy moment" }, new Date());
    store.handle.prepare("UPDATE task_ref SET repo = ?, plan = 'requested' WHERE id = ?").run(repo, store.refFor("built-in", "t-busy-1").id);

    const engine = await spawnEngine({ dbPath: dbFile, stateDir: dir, withExecutor: true, ephemeral: true, runner: "r-busy", repos: [repo] });
    const client = new EngineRoleClient(engine.executorStream!, engine.executorToken!);
    const worker = offLoop
      ? startDispatchWorker({ databaseFile: dbFile, evidenceRoot: join(dir, "evidence"), telegramTokenFile: join(dir, "telegram"), engineActive: true, engine: client })
      : null;
    const coordinator = new DispatchCoordinator({ runner: "r-busy", engine: client, store, worker });
    const other = openStore(dbFile);
    try {
      expect((await client.request("POST", "/v1/dispatch/poke", {})).status).toBe(200);
      await worker?.acpChecks([]); // The thread has opened its own connection before the lock is taken.
      other.handle.exec("BEGIN IMMEDIATE");
      const tries: string[] = [];
      const tried = (lines: string[]) => {
        tries.push(lines.join("\n"));
        if (tries.length === 1) other.handle.exec("ROLLBACK");
      };
      coordinator.registerRepo({
        repo, canonicalRepo: repo, canAdmit: () => true,
        getFlags: () => [], // No runner login: the try that reaches the database is refused there, so no agent starts.
        onBuilt: () => tried(["built"]), onBroke: tried, onSkipped: tried,
        ...(offLoop ? {} : { inProcessDispatch: async () => { await awaitWriter(store, 50); return { code: EXIT.refused, lines: [] }; } }),
      });
      await waitForFact("the first try", () => tries.length > 0);
      expect(tries[0]).toContain("database is locked");
      // Well inside the 15 s a refused task waits: nothing refused this one.
      await waitForFact("a second try once the database is free", () => tries.length > 1, 10_000);
      expect(tries[1]).not.toContain("database is locked");
    } finally {
      await coordinator.close();
      await worker?.close();
      other.close();
      store.close();
      client.close();
      await engine.stop();
    }
  }, 45_000);

  test("a worker's own engine starts again on its own after it dies, and announces itself to dispatch", async () => {
    const dir = scratch("tr-own-engine-");
    const dbFile = join(dir, "orders.db");
    openStore(dbFile).close();
    const logs: string[] = [];
    const engine = await OwnEngine.start({ dbPath: dbFile, stateDir: dir, runner: "r-own", repos: [], onLog: line => logs.push(line) });
    try {
      let restarted: () => void = () => {};
      const announced = new Promise<void>(done => { restarted = done; });
      engine.onEvent(event => { if (event.event === "dispatch.ready" && (event.payload as { reason?: unknown } | null)?.reason === "restart") restarted(); });
      expect((await engine.request("POST", "/v1/dispatch/poke", {})).status).toBe(200);
      const first = (engine as unknown as { engine: { child: { pid: number } } }).engine.child.pid;
      process.kill(first, "SIGKILL");
      // The new engine's own announcement is the fact waited on (the test's timeout bounds it).
      await announced;
      expect(logs.some(line => line.includes("stopped on its own"))).toBe(true);
      expect((engine as unknown as { engine: { child: { pid: number } } }).engine.child.pid).not.toBe(first);
      expect((await engine.request("POST", "/v1/dispatch/poke", {})).status).toBe(200);
    } finally {
      await engine.stop();
    }
  }, 30_000);

  test("HIGH (a): tickCommand rechecks pause after awaiting attestation and before reserving daily start", async () => {
    const dir = scratch("tr-tick-attest-pause-");
    const dbFile = join(dir, "orders.db");
    const repo = join(dir, "repo");
    const pool = join(dir, "pool");
    const binDir = join(dir, "bin");
    const pausedFlag = join(dir, "paused.flag");
    initGitRepo(repo);
    mkdirSync(binDir, { recursive: true });

    // Stand-in gemini binary: valid attested version 0.57.0, flips the pause flag during attestation.
    const geminiBin = join(binDir, "gemini");
    writeFileSync(
      geminiBin,
      `#!/bin/sh\nif [ "$1" = "--version" ]; then\n  touch "${pausedFlag}"\n  echo "0.57.0"\n  exit 0\nfi\necho '{"result":"should not run"}'\n`,
    );
    chmodSync(geminiBin, 0o755);

    const savedPath = process.env["PATH"];
    process.env["PATH"] = `${binDir}:${savedPath ?? ""}`;
    saveProviderKey("gemini", "AIzaSyTestKeyForPauseCheck12345");
    try {
      const store = openStore(dbFile);
      let runnerToken = "";
      try {
        setProjectCheckLevel(store, repo, "off", "owner", new Date());
        const reg = register(store, { name: "r-pause-tick", host: "h", capacity: 1, repos: [repo], agents: ["gemini"], now: new Date() });
        runnerToken = reg.token;
      } finally {
        store.close();
      }

      const runCli = async (cmd: string, args: string[]) => {
        const lines: string[] = [];
        const code = await runOperate(cmd, ["--db", dbFile, "--json", ...args], line => lines.push(line));
        return { code, lines };
      };
      const added = await runCli("approver", ["add", "alice"]);
      expect(added.code).toBe(EXIT.ok);
      const approverToken = String(JSON.parse(added.lines.at(-1)!).token);
      for (const phase of ["build", "plan", "review"]) {
        const provider = phase === "build" ? "gemini" : "claude";
        const model = phase === "build" ? "gemini-2.5-pro" : "sonnet";
        expect((await runCli("config", ["set", phase, "--provider", provider, "--model", model, "--as", "alice", "--token", approverToken])).code).toBe(EXIT.ok);
      }
      // Sign an active operating mode with a daily start cap so reserveModeRail writes mode_rail if reached.
      const sMode = openStore(dbFile);
      try {
        const terms = { ...presetTerms("hands-off", new Date(Date.now() + 86_400_000).toISOString()), dailyRunCap: 5 };
        sMode.signMode({ repo, name: "hands-off", termsJson: modeTermsJson(terms), digest: modeDigestOf(terms), signedBy: "alice", absoluteExpiry: terms.absoluteExpiry, publication: terms.publication }, new Date());
      } finally {
        sMode.close();
      }
      expect((await runCli("task", ["add", "Attest pause check", "--id", "t-pause-1", "--repo", repo])).code).toBe(EXIT.ok);
      pinGemini(dbFile, "t-pause-1");
      expect((await runCli("task", ["scope", "t-pause-1", "--goal", "Test pause after attestation", "--acceptance", "Done|manual-review"])).code).toBe(EXIT.ok);
      const preview = await runCli("task", ["approve", "t-pause-1"]);
      const digest = String(JSON.parse(preview.lines.at(-1)!).scope.digest);
      expect((await runCli("task", ["approve", "t-pause-1", "--yes", "--digest", digest, ...termsArgs(dbFile, "t-pause-1"), "--as", "alice", "--token", approverToken])).code).toBe(EXIT.ok);

      let agentRan = false;
      const stubAgent: Runner = async () => {
        agentRan = true;
        return { code: 0, stdout: "{}", stderr: "", timedOut: false, notFound: false };
      };

      const lines: string[] = [];
      await runOperate(
        "tick",
        ["--db", dbFile, "--json", "--runner", "r-pause-tick", "--token", runnerToken, "--repo", repo, "--pool", pool, "--max", "1"],
        line => lines.push(line),
        {
          agentRunner: stubAgent,
          shouldPauseAdmission: () => existsSync(pausedFlag),
        },
      );

      expect(existsSync(pausedFlag)).toBe(true);
      expect(agentRan).toBe(false);
      const verify = openStore(dbFile);
      try {
        const reserved = Number((verify.handle.prepare("SELECT COALESCE(SUM(reserved_starts), 0) AS n FROM mode_rail").get() as { n: number }).n);
        const claims = Number((verify.handle.prepare("SELECT COUNT(*) AS n FROM claim").get() as { n: number }).n);
        expect(reserved).toBe(0);
        expect(claims).toBe(0);
      } finally {
        verify.close();
      }
    } finally {
      clearProviderKey("gemini");
      if (savedPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = savedPath;
    }
  }, 30_000);

  test("HIGH (a): coordinator pause and up first stop reach the dispatch worker before daily reservation or claim", async () => {
    const dir = scratch("tr-coord-pause-");
    const dbFile = join(dir, "orders.db");
    const repo = join(dir, "repo");
    const pool = join(dir, "pool");
    const binDir = join(dir, "bin");
    const attestStarted = join(dir, "attest-started.flag");
    const attestGo = join(dir, "attest-go.flag");
    initGitRepo(repo);
    mkdirSync(binDir, { recursive: true });

    const geminiBin = join(binDir, "gemini");
    writeFileSync(
      geminiBin,
      // The tests' own tools and home lie beside their database, where the guard lets no agent look.
      `#!/bin/sh\nPATH=/usr/bin:/bin\nif [ "$1" = "--version" ]; then\n  touch "${attestStarted}"\n  i=0\n  while [ ! -f "${attestGo}" ] && [ "$i" -lt 400 ]; do\n    sleep 0.05\n    i=$((i + 1))\n  done\n  echo "0.57.0"\n  exit 0\nfi\necho '{"result":"should not run"}'\nexit 1\n`,
    );
    chmodSync(geminiBin, 0o755);

    const savedPath = process.env["PATH"], savedHome = process.env["HOME"];
    process.env["HOME"] = join(dir, "home");
    mkdirSync(process.env["HOME"]);
    process.env["PATH"] = `${binDir}:${savedPath ?? ""}`;
    saveProviderKey("gemini", "AIzaSyTestKeyForCoordPause12345");
    try {
      const store = openStore(dbFile);
      let runnerToken = "";
      try {
        setProjectCheckLevel(store, repo, "off", "owner", new Date());
        const reg = register(store, { name: "r-coord-pause", host: "h", capacity: 1, repos: [repo], agents: ["gemini"], now: new Date() });
        runnerToken = reg.token;
      } finally {
        store.close();
      }

      const runCli = async (cmd: string, args: string[]) => {
        const lines: string[] = [];
        const code = await runOperate(cmd, ["--db", dbFile, "--json", ...args], line => lines.push(line));
        return { code, lines };
      };
      const added = await runCli("approver", ["add", "alice"]);
      const approverToken = String(JSON.parse(added.lines.at(-1)!).token);
      for (const phase of ["build", "plan", "review"]) {
        const provider = phase === "build" ? "gemini" : "claude";
        const model = phase === "build" ? "gemini-2.5-pro" : "sonnet";
        expect((await runCli("config", ["set", phase, "--provider", provider, "--model", model, "--as", "alice", "--token", approverToken])).code).toBe(EXIT.ok);
      }
      const sMode = openStore(dbFile);
      try {
        const terms = { ...presetTerms("hands-off", new Date(Date.now() + 86_400_000).toISOString()), dailyRunCap: 5 };
        sMode.signMode({ repo, name: "hands-off", termsJson: modeTermsJson(terms), digest: modeDigestOf(terms), signedBy: "alice", absoluteExpiry: terms.absoluteExpiry, publication: terms.publication }, new Date());
      } finally {
        sMode.close();
      }
      expect((await runCli("task", ["add", "Coord pause task", "--id", "t-coord-1", "--repo", repo])).code).toBe(EXIT.ok);
      pinGemini(dbFile, "t-coord-1");
      expect((await runCli("task", ["scope", "t-coord-1", "--goal", "Verify coordinator pause", "--acceptance", "Done|manual-review"])).code).toBe(EXIT.ok);
      const preview = await runCli("task", ["approve", "t-coord-1"]);
      const digest = String(JSON.parse(preview.lines.at(-1)!).scope.digest);
      expect((await runCli("task", ["approve", "t-coord-1", "--yes", "--digest", digest, ...termsArgs(dbFile, "t-coord-1"), "--as", "alice", "--token", approverToken])).code).toBe(EXIT.ok);

      const open = openStore(dbFile);
      const taskRef = open.lookupRef("t-coord-1")!.id;
      let popped = false;
      const fakeEngine: EngineChannel = {
        onEvent: () => () => {},
        request: async (_method, path) => {
          if (path === "/v1/dispatch/pop" && !popped) {
            popped = true;
            return {
              status: 200,
              body: {
                candidate: { taskRef, taskId: "t-coord-1", repo, dispatchRole: "builder", providerKey: "gemini:gemini-2.5-pro", authKey: "api-key" },
                nextWakeMs: 5_000,
                admissionOpen: true,
                updatePaused: false,
              } as never,
            };
          }
          return { status: 200, body: { candidate: null, nextWakeMs: 5_000, admissionOpen: true, updatePaused: false } as never };
        },
      };

      const worker = startDispatchWorker({ databaseFile: dbFile, evidenceRoot: join(dir, "evidence"), telegramTokenFile: join(dir, "tg"), engineActive: false });
      const coordinator = new DispatchCoordinator({ runner: "r-coord-pause", engine: fakeEngine, store: open, worker });
      let paused = false;
      try {
        coordinator.registerRepo({
          repo,
          canonicalRepo: repo,
          canAdmit: () => !paused,
          getFlags: () => [
            ["runner", "r-coord-pause"],
            ["token", runnerToken],
            ["repo", repo],
            ["pool", pool],
            ["json", true],
          ],
          onBuilt: () => {},
          onBroke: () => {},
        });
        await waitForFact("worker thread attestation start", () => existsSync(attestStarted));
        // Simulate watch custodyUnknown / reconciliation failure on the coordinator thread while attestation is in flight.
        paused = true;
        coordinator.syncAdmission(repo);
        writeFileSync(attestGo, "go\n");
        await coordinator.waitForInFlight();

        const reserved = Number((open.handle.prepare("SELECT COALESCE(SUM(reserved_starts), 0) AS n FROM mode_rail").get() as { n: number }).n);
        const claims = Number((open.handle.prepare("SELECT COUNT(*) AS n FROM claim").get() as { n: number }).n);
        expect(reserved).toBe(0);
        expect(claims).toBe(0);
      } finally {
        await coordinator.close();
        await worker.close();
        open.close();
      }

      // Now verify `up` worker role calls stopAdmission() on its FIRST stop before attestation finishes.
      rmSync(attestStarted, { force: true });
      rmSync(attestGo, { force: true });
      const regFile = join(dir, "repos.json");
      expect(await updateRepos(regFile, current => addRepos(current, [repo]))).toMatchObject({ ok: true });
      const channel = memoryChannel("worker");
      const said: RoleToParent[] = [];
      const upLogs: string[] = [];
      channel.parent.onMessage(message => {
        said.push(message);
        if (message.type === "log") upLogs.push(message.line);
      });
      const upDone = runUpRole(
        {
          type: "start",
          role: "worker",
          databaseFile: dbFile,
          containment: null,
          build: buildIdentity(PACKAGE_VERSION, fileURLToPath(new URL("./operate.ts", import.meta.url))),
          config: {
            runner: "r-coord-pause",
            token: runnerToken,
            repos: [repo],
            pinnedRepos: [repo],
            projectRoots: [],
            registryPath: regFile,
            pool,
            forMs: null,
            publicUrl: null,
            stopGraceMs: 5_000,
            verbose: false,
            terminal: false,
            leaseWaitMs: 0,
          },
        },
        channel.port,
      );
      try {
        await waitForFact(
          "up worker attestation start",
          () => existsSync(attestStarted) || said.some(m => m.type === "failed" || m.type === "fatal"),
        );
        expect(said.filter(m => m.type === "failed" || m.type === "fatal"), upLogs.join("\n")).toEqual([]);
        expect(existsSync(attestStarted), upLogs.join("\n")).toBe(true);
        // First stop on `up` must call stopAdmission() immediately.
        channel.parent.stop(false);
        writeFileSync(attestGo, "go\n");
        await upDone;
      } finally {
        writeFileSync(attestGo, "go\n");
        await upDone.catch(() => 0);
      }
      const verifyUp = openStore(dbFile);
      try {
        const reserved = Number((verifyUp.handle.prepare("SELECT COALESCE(SUM(reserved_starts), 0) AS n FROM mode_rail").get() as { n: number }).n);
        const claims = Number((verifyUp.handle.prepare("SELECT COUNT(*) AS n FROM claim").get() as { n: number }).n);
        expect(reserved).toBe(0);
        expect(claims).toBe(0);
      } finally {
        verifyUp.close();
      }
    } finally {
      clearProviderKey("gemini");
      if (savedPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = savedPath;
      process.env["HOME"] = savedHome;
    }
  }, 45_000);

  test.each([["its thread's wait is over", false], ["only its project is stopped", true]] as const)("a build on the dispatch thread stops waiting for a locked database when %s", async (_, stops) => {
    const dir = outsideTempDir(".so-build-lock-");
    dirs.push(dir);
    const dbFile = join(dir, "state", "orders.db"), repo = join(dir, "projects", "repo"), binDir = join(dir, "bin"), looking = join(dir, "looking"), locked = join(dir, "locked");
    const retried = join(dir, "retried");
    initGitRepo(repo);
    mkdirSync(join(dir, "state"));
    mkdirSync(binDir);
    writeFileSync(join(binDir, "claude"), `#!/bin/sh
if [ "$1" = "--version" ]; then echo "2.1.76 (Claude Code)"; exit 0; fi
printf '%s\\n' '{"type":"system","subtype":"init","session_id":"build-lock","model":"claude-sonnet"}'
echo built > built.txt
echo '{"version":1,"status":"completed","conclusion":"Built."}' > "$(printf '%s' "$*" | grep -o 'STANDING-ORDERS-DONE-[0-9a-f]*[.]json' | head -1)"
printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"Done.","session_id":"build-lock"}'
`, { mode: 0o755 });
    // The engine reports the agent's end through this database too, so the lock comes after that: once the build looks at what
    // its agent left, git waits for it.
    writeFileSync(join(binDir, "git"), `#!/bin/sh
for left in STANDING-ORDERS-DONE-*.json; do
  if [ -f "$left" ] && [ ! -f "${locked}" ]; then : > "${looking}"; while [ ! -f "${locked}" ]; do sleep 0.05; done; fi
done
exec "${execFileSync("which", ["git"], { encoding: "utf8" }).trim()}" "$@"
`, { mode: 0o755 });
    const savedPath = process.env["PATH"];
    process.env["PATH"] = `${binDir}:${savedPath ?? ""}`;
    const store = openStore(dbFile), other = openStore(dbFile), now = new Date();
    const worker = startDispatchWorker({ databaseFile: dbFile, evidenceRoot: join(dir, "state", "evidence"), telegramTokenFile: join(dir, "tg"), engineActive: false });
    try {
      const { token } = register(store, { name: "r-lock", host: "h", capacity: 1, repos: [repo], agents: ["claude"], now });
      setProjectCheckLevel(store, repo, "off", "alice", now);
      for (const phase of ["build", "plan", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "alice", now);
      store.createTask({ id: "t-lock", title: "Saves behind a lock" }, now);
      const ref = store.lookupRef("t-lock")!.id;
      store.placeTask(ref, repo);
      const approver = addApprover(store, "alice", now);
      if (!approver.ok) throw new Error("expected approver");
      propose(store, { taskId: "t-lock", goal: "Save behind a lock", acceptance: [{ id: "c1", statement: "Saved", how: null, evidence: ["manual-review"] }], now });
      expect(approve(store, "t-lock", "alice", now, store.getScope("t-lock")!.digest, approver.token).ok).toBe(true);

      const lane = observeDispatchRetry(retried, () => worker.dispatch({
        taskRef: ref, repo, flags: [["runner", "r-lock"], ["token", token], ["repo", repo], ["pool", join(dir, "projects", "pool")], ["json", true]],
      }));
      let result: { code: number; lines: string[] } | null = null;
      const done = lane.done.then(given => { result = given; });
      await waitForFact("the agent's end", () => {
        if (result !== null) throw new Error(result.lines.join("\n"));
        return existsSync(looking) && store.runsFor(ref)[0]?.terminalClass != null;
      });
      other.handle.exec("BEGIN IMMEDIATE");
      try {
        writeFileSync(locked, "");
        await waitForFact("the save to retry the locked database", () => {
          if (result !== null) throw new Error(result.lines.join("\n"));
          return existsSync(retried);
        });
        if (stops) lane.stop();
        await waitForFact("checkout release after the save", () => existsSync(`${retried}.handover`) || result !== null);
      } finally { other.handle.exec("ROLLBACK"); }
      await done;
      const message = result!.lines.join("\n");
      expect(message).toMatch(/another process held it for \d+ s while Toolroll saved/);
    } finally {
      await worker.close();
      other.close();
      store.close();
      process.env["PATH"] = savedPath;
    }
  }, 45_000);

  test("HIGH (e): graceful shutdown drains admitted reviews on the review thread before terminating it", async () => {
    const dir = outsideTempDir(".so-review-drain-");
    dirs.push(dir);
    // Separate Toolroll's fenced state folder from binDir/repo/signals (all outside TMPDIR so Linux bwrap's
    // fresh /tmp and macOS launch-folder denies never hide binDir/claude or reviewGo, while keeping stateDir denied).
    const stateDir = join(dir, "state");
    const dbFile = join(stateDir, "orders.db");
    const evidenceRoot = join(stateDir, "evidence");
    // Place repo in its own projects/ folder so taskBoundary's sibling-repo deny stays inside projects/
    // and does not deny binDir/claude or reviewGo (just like /usr/local/bin sits outside ~/Developer).
    const repo = join(dir, "projects", "repo");
    const origin = join(dir, "origin.git");
    const trustedUrl = "https://trusted.example/repo.git";
    const binDir = join(dir, "bin");
    const reviewGo = join(dir, "review-go.flag");
    initGitRepo(repo);
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    execFileSync("git", ["-C", repo, "push", "-q", origin, "main"]);
    const baseSha = execFileSync("git", ["-C", repo, "rev-parse", "main"], { encoding: "utf8" }).trim();
    execFileSync("git", ["-C", repo, "checkout", "-q", "-b", "toolroll/t-rev-1"]);
    writeFileSync(join(repo, "a.txt"), "new\n");
    execFileSync("git", ["-C", repo, "add", "a.txt"]);
    execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "change 1"]);
    const head1 = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    writeFileSync(join(repo, "a.txt"), "newer\n");
    execFileSync("git", ["-C", repo, "add", "a.txt"]);
    execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "change 2"]);
    const head2 = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    mkdirSync(binDir, { recursive: true });
    mkdirSync(evidenceRoot, { recursive: true });

    // Stand-in git wrapper maps the recorded trusted remote URL to the test's local bare origin (offline).
    writeFileSync(join(binDir, "package.json"), '{"type":"commonjs"}\n');
    const gitBin = join(binDir, "git");
    writeFileSync(
      gitBin,
      `#!${process.execPath}\nconst { spawnSync } = require("node:child_process");\nconst args = process.argv.slice(2);\nconst mapped = args.includes(${JSON.stringify(trustedUrl)}) ? args.map(a => a === ${JSON.stringify(trustedUrl)} ? ${JSON.stringify(origin)} : a === "protocol.file.allow=never" ? "protocol.file.allow=always" : a) : args;\nconst r = spawnSync(${JSON.stringify(realGit)}, mapped, { stdio: "inherit" });\nprocess.exit(r.status ?? 1);\n`,
    );
    chmodSync(gitBin, 0o755);

    // Stand-in claude binary for the review thread: runs inside the real private-only OS fence, waits for
    // readable reviewGo outside stateDir (never writes outside its private temp), and emits valid review output
    // including required derived invariant judgements.
    const claudeBin = join(binDir, "claude");
    writeFileSync(
      claudeBin,
      `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2.1.76 (Claude Code)"; exit 0; fi\nprintf '%s\\n' '{"type":"system","subtype":"init","session_id":"rev-shutdown-1","model":"claude-sonnet"}'\ni=0\nwhile [ ! -f "${reviewGo}" ] && [ "$i" -lt 400 ]; do\n  sleep 0.05\n  i=$((i + 1))\ndone\nprintf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"Clean review.","structured_output":{"version":1,"findings":[],"invariants":[{"id":"acc:c1","status":"satisfied","note":"Verified."},{"id":"check:verification","status":"satisfied","note":"Verified."}]},"session_id":"rev-shutdown-1"}'\n`,
    );
    chmodSync(claudeBin, 0o755);

    const activeReviewerRunId = (afterId = 0): number | null => {
      const check = openStore(dbFile);
      try {
        const ref = check.lookupRef("t-rev-1");
        if (ref === null) return null;
        const found = check.runsFor(ref.id).find(r => r.role === "reviewer" && r.id > afterId && r.outcome === null && r.providerStartedAt !== null);
        return found?.id ?? null;
      } finally {
        check.close();
      }
    };

    const savedPath = process.env["PATH"];
    process.env["PATH"] = `${binDir}:${savedPath ?? ""}`;
    try {
      const store = openStore(dbFile);
      let runnerToken = "";
      let buildRunId = 0;
      try {
        const now = new Date();
        store.upsertProject(repo, "repo", now, { remoteUrl: trustedUrl });
        const reg = register(store, { name: "r-rev-drain", host: "h", capacity: 1, repos: [repo], agents: ["claude"], now });
        runnerToken = reg.token;
        store.acquireWatchLease("r-rev-drain", repo, "inc-rev-drain", 60_000, now);
        store.setVerifyCommand({ repo, command: "true", timeoutMs: 60_000, approvedBy: "alice" }, now);
        store.setReviewSwitch(repo, true, "alice", now);
        store.createTask({ id: "t-rev-1", title: "Review drain test" }, now);
        const ref = store.lookupRef("t-rev-1")!;
        store.placeTask(ref.id, repo);
        const runCliScope = { taskId: "t-rev-1", goal: "Drain active review cleanly", acceptance: [{ id: "c1", statement: "Reviewed cleanly", how: null, evidence: ["check" as const] }], now };
        const added = addApprover(store, "alice", now);
        if (!added.ok) throw new Error("expected approver");
        for (const phase of ["build", "plan", "review"] as const) {
          store.setPhaseConfig("installation", phase, "claude", "sonnet", "alice", now);
        }
        propose(store, runCliScope);
        expect(approve(store, "t-rev-1", "alice", now, store.getScope("t-rev-1")!.digest, added.token).ok).toBe(true);
        const authority = store.routeAuthorityFor(ref.id, "builder");
        if (!authority?.ok) throw new Error("expected builder authority");
        const head = head1;
        const base = baseSha;
        buildRunId = store.startRun({ taskRef: ref.id, leaseId: "lease-rev-1", runner: "r-rev-drain", branch: "toolroll/t-rev-1", worktree: join(dir, "wt"), route: authority.stamp, now });
        store.stampRun(buildRunId, { scopeDigest: store.getScope("t-rev-1")!.digest, baseRevision: base });
        const patch = execFileSync("git", ["-C", repo, "--no-replace-objects", "diff", "--no-ext-diff", "--no-textconv", "--no-color", base, head, "--"]);
        storeEvidence(store, evidenceRoot, buildRunId, "terminal-diff", "terminal-diff.patch", patch, "git diff (exit 0)", now, { captureStatus: "ok" });
        storeEvidence(store, evidenceRoot, buildRunId, "check-log", "check.txt", Buffer.from("ok"), "true", now, { captureStatus: "ok" });
        store.recordOutcomeFacts(buildRunId, { headRevision: head, handoff: "Updated a.txt." });
        store.finishRun(buildRunId, { outcome: "built", committed: true, now });
        store.setTaskState("t-rev-1", "done", now);
        sealVerificationReceipt(store, evidenceRoot, buildRunId, head, store.liveVerifyCommand(repo)!, { configured: true, ran: true, exitCode: 0 }, now);
        maybeRequestAutoReview(store, repo, buildRunId, true, false, now, evidenceRoot);
        expect(store.openReviewRequests()).toHaveLength(1);
      } finally {
        store.close();
      }

      const worker = startDispatchWorker({ databaseFile: dbFile, evidenceRoot, telegramTokenFile: join(dir, "tg"), engineActive: false });
      try {
        // Path 1: per-repo watch cleanup calls drainReviews([repo], true) and waits for admitted reviews to settle.
        const beat = await worker.reviewBeat({ runner: "r-rev-drain", token: runnerToken, repos: [repo], watchIncarnation: "inc-rev-drain" });
        expect(beat.error).toBeUndefined();
        let firstReviewerRunId = 0;
        await waitForFact("admitted review start on review thread", () => {
          const id = activeReviewerRunId(0);
          if (id !== null) firstReviewerRunId = id;
          return id !== null;
        });
        let drained = false;
        const draining = worker.drainReviews([repo], true).then(() => { drained = true; });
        await new Promise(resolve => setTimeout(resolve, 100)); // guard: bound verify drain waits for active review
        expect(drained).toBe(false);
        writeFileSync(reviewGo, "go\n");
        await draining;
        expect(drained).toBe(true);

        const mid = openStore(dbFile);
        try {
          expect(buildReviewOf(mid, buildRunId)?.state).toBe("reviewed");
        } finally {
          mid.close();
        }

        // Path 2: worker.close() drains admitted reviews on graceful shutdown before terminating the review thread,
        // and a repo that previously drained during watch relaunch can still run new reviews.
        rmSync(reviewGo, { force: true });
        const s2 = openStore(dbFile);
        let buildRunId2 = 0;
        try {
          const now2 = new Date();
          const ref = s2.lookupRef("t-rev-1")!;
          const authority = s2.routeAuthorityFor(ref.id, "builder");
          if (!authority?.ok) throw new Error("expected builder authority");
          buildRunId2 = s2.startRun({ taskRef: ref.id, leaseId: "lease-rev-2", runner: "r-rev-drain", branch: "toolroll/t-rev-1", worktree: join(dir, "wt2"), route: authority.stamp, now: now2 });
          s2.stampRun(buildRunId2, { scopeDigest: s2.getScope("t-rev-1")!.digest, baseRevision: baseSha });
          const patch2 = execFileSync("git", ["-C", repo, "--no-replace-objects", "diff", "--no-ext-diff", "--no-textconv", "--no-color", baseSha, head2, "--"]);
          storeEvidence(s2, evidenceRoot, buildRunId2, "terminal-diff", "terminal-diff.patch", patch2, "git diff (exit 0)", now2, { captureStatus: "ok" });
          storeEvidence(s2, evidenceRoot, buildRunId2, "check-log", "check.txt", Buffer.from("ok"), "true", now2, { captureStatus: "ok" });
          s2.recordOutcomeFacts(buildRunId2, { headRevision: head2, handoff: "Updated a.txt again." });
          s2.finishRun(buildRunId2, { outcome: "built", committed: true, now: now2 });
          sealVerificationReceipt(s2, evidenceRoot, buildRunId2, head2, s2.liveVerifyCommand(repo)!, { configured: true, ran: true, exitCode: 0 }, now2);
          maybeRequestAutoReview(s2, repo, buildRunId2, true, false, now2, evidenceRoot);
        } finally {
          s2.close();
        }

        const beat2 = await worker.reviewBeat({ runner: "r-rev-drain", token: runnerToken, repos: [repo], watchIncarnation: "inc-rev-drain" });
        expect(beat2.error).toBeUndefined();
        await waitForFact("second admitted review start on review thread", () => activeReviewerRunId(firstReviewerRunId) !== null);
        const closing = worker.close();
        writeFileSync(reviewGo, "go\n");
        await closing;

        const verify = openStore(dbFile);
        try {
          expect(buildReviewOf(verify, buildRunId2)?.state).toBe("reviewed");
        } finally {
          verify.close();
        }
      } finally {
        writeFileSync(reviewGo, "go\n");
        await worker.close();
      }
    } finally {
      if (savedPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = savedPath;
    }
  }, 45_000);
});
