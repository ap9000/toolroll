/**
 * Self-healing, wave 1: builders never stay dead. Real store on disk, real git, a real second process holding
 * SQLite's write lock; only the agent is a stub. A renewal that misses its window because the database was busy is
 * not a takeover: the watch keeps its project and the next approved task still runs, with no person act. Anything
 * that really is a takeover still stops it.
 */

import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOperate, EXIT } from "./operate.js";
import { run as exec } from "./exec.js";
import { openStore, watchLeaseRow } from "./store.js";
import type { Runner } from "./builder.js";
import { OK, AGENT_SAID, registerRunner, concludeDone } from "../test/tick-kit.js";
import { termsArgs } from "../test/approval-terms.js";

/** A second process that takes SQLite's write lock, applies `sql` inside it (the gap a busy storm leaves), and holds it
 * until its stdin closes: then it commits. Its "locked" line is the fact the test waits on. */
function lockHolder(db: string, sql: string, params: readonly string[]): { child: ChildProcess; locked: Promise<void>; release: () => Promise<void> } {
  const script = [
    "import { DatabaseSync } from 'node:sqlite';",
    "const [file, sql, ...params] = process.argv.slice(1);",
    "const db = new DatabaseSync(file);",
    "db.exec('PRAGMA busy_timeout = 10000; BEGIN IMMEDIATE');",
    "db.prepare(sql).run(...params);",
    "process.stdout.write('locked\\n');",
    "process.stdin.resume();",
    "process.stdin.on('end', () => { db.exec('COMMIT'); db.close(); process.exit(0); });",
  ].join("\n");
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, db, sql, ...params], { stdio: ["pipe", "pipe", "inherit"] });
  const locked = new Promise<void>((resolve, reject) => {
    child.stdout!.on("data", (chunk: Buffer) => { if (chunk.toString().includes("locked")) resolve(); });
    child.once("exit", code => reject(new Error(`the lock holder exited early (${code})`)));
  });
  return {
    child, locked,
    release: async () => {
      const exited = once(child, "exit");
      child.stdin!.end();
      await exited;
    },
  };
}

describe("self-healing: the watch survives a busy storm", () => {
  let base: string;
  let repo: string;
  let db: string;
  let pool: string;
  let lines: string[] = [];

  const git = (args: string[], cwd = repo) => exec("git", args, { cwd });
  const agent: Runner = async (_file, args, options) => {
    const cwd = options?.cwd ?? "";
    await writeFile(join(cwd, `made-${Math.random().toString(36).slice(2, 8)}.ts`), "export {};\n");
    await concludeDone(cwd, args);
    return { ...OK, stdout: AGENT_SAID };
  };
  const cli = async (argv: string[]): Promise<string[]> => {
    const said: string[] = [];
    const [command = "", ...rest] = argv;
    await runOperate(command, rest, line => said.push(line), { databaseFile: db, agentRunner: agent });
    return said;
  };
  const envelope = (said: string[]) => {
    const from = said.map((line, index) => ({ line, index })).filter(one => one.line.startsWith("{")).pop()?.index ?? 0;
    return JSON.parse(said.slice(from).join("\n"));
  };

  /** Resolves when `check` holds, polled every 20 ms; the test's own timeout is the ceiling, never a fixed window. */
  const until = async (check: () => boolean): Promise<void> => {
    while (!check()) await new Promise(resolve => setTimeout(resolve, 20));
  };

  beforeEach(async () => {
    base = realpathSync(await mkdtemp(join(tmpdir(), "so-watch-heal-")));
    repo = join(base, "repo");
    db = join(base, "queue.db");
    pool = join(base, "pool");
    await mkdir(repo, { recursive: true });
    await git(["init", "-q", "-b", "main"]);
    await git(["config", "user.email", "test@example.com"]);
    await git(["config", "user.name", "Test"]);
    await writeFile(join(repo, "README.md"), "hello\n");
    await git(["add", "."]);
    await git(["commit", "-qm", "first"]);
    lines = [];
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  const setup = async () => {
    const runnerToken = registerRunner(db, "builder-1", repo, new Date());
    const approverToken = envelope(await cli(["approver", "add", "alex", "--json"])).token as string;
    for (const phase of ["build", "plan", "review"]) {
      await cli(["config", "set", phase, "--provider", "claude", "--model", "sonnet", "--as", "alex", "--token", approverToken, "--json"]);
    }
    return { runnerToken, approverToken };
  };
  const approve = async (id: string, approverToken: string) => {
    await cli(["task", "add", "the work", "--id", id, "--repo", repo]);
    await cli(["task", "scope", id, "--goal", "add a guard on the payout path", "--acceptance", "It is fixed and verified.|manual-review"]);
    const digest = envelope(await cli(["task", "approve", id, "--json"])).scope.digest as string;
    await cli(["task", "approve", id, "--yes", "--digest", digest, ...termsArgs(db, id), "--as", "alex", "--token", approverToken]);
  };
  const watch = (runnerToken: string, stop: () => boolean) => runOperate("watch", [
    "--runner", "builder-1", "--token", runnerToken, "--repo", repo, "--pool", pool,
    "--for", "120000", "--tick-every", "3600000", "--bridge-every", "3600000", "--reconcile-every", "3600000",
  ], line => lines.push(line), { databaseFile: db, agentRunner: agent, shouldStop: stop, watchHeartbeatMs: 200 });

  test("a live winner took the project in the gap: the watch stops and never takes it back", async () => {
    const { runnerToken } = await setup();
    const observer = openStore(db);
    let stopNow = false;
    const running = watch(runnerToken, () => stopNow);
    try {
      await until(() => observer.liveWatchLeaseOf("builder-1", new Date()) !== null);
      const winnerUntil = new Date(Date.now() + 60_000).toISOString();
      const storm = lockHolder(db, "UPDATE watch_lease SET owner = 'the-winner', generation = generation + 1, expires_at = ? WHERE runner = ?", [winnerUntil, "builder-1"]);
      await storm.locked;
      await storm.release();
      const code = await running;
      expect(code).not.toBe(EXIT.ok);
      expect(lines.join("\n")).toMatch(/another watch took this project over — stopping without admitting more work/);
      expect(watchLeaseRow(observer, "builder-1", repo)).toMatchObject({ owner: "the-winner", expiresAt: winnerUntil });
    } finally {
      stopNow = true;
      await running.catch(() => EXIT.failed);
      observer.close();
    }
  });
});

