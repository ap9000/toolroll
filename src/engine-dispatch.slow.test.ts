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
import { afterEach, describe, expect, test } from "vitest";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "./store.js";
import { register } from "./runner.js";
import { runOperate, EXIT } from "./operate.js";
import { EngineRoleClient, OwnEngine, spawnEngine } from "./engine-launch.js";
import { DispatchCoordinator } from "./dispatch-worker.js";
import { setProjectCheckLevel } from "./check-levels.js";
import { termsArgs } from "../test/approval-terms.js";
import type { Runner } from "./builder.js";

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
      () => {},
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
    expect(agentSawTask).toBe(true);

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
        { id: 1, cleanup: 1, kind: "branch", repo, target: "toolroll/t-land-1", expect: "0".repeat(40), taskId: "t-land-1", runId: null, head: "0".repeat(40), reason: "landed", actor: "test", why: null, completed: true },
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
});
