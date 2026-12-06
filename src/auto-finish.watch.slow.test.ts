/**
 * Finish green results automatically (auto-finish.ts), from the service's own builder loop (`watch`): the review beat
 * finishes a green Ready result in Fast mode with no person and no direct call to the pass. If the watch stops calling
 * finishGreenResults, this waits out its `--for` cap and fails. Real git for the project; the agent is idle.
 */
import { afterEach, beforeEach, expect, test } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT, runOperate } from "./operate.js";
import { run as exec } from "./exec.js";
import { register } from "./runner.js";
import type { Runner } from "./builder.js";
import { assignmentOf } from "./assignment.js";
import { AUTO_FINISH_ACTOR, COMPLETION_ACTION, COMPLETION_AUTOMATIC } from "./result-completion.js";
import { initRepo } from "../test/git-identity.js";
import { greenBuild, greenWorld, NOW, type GreenWorld } from "../test/green-result-world.js";

const idle: Runner = async () => ({ code: 0, stdout: JSON.stringify({ result: "Nothing to do." }), stderr: "", timedOut: false, notFound: false });

let base: string;
let repo: string;
let world: GreenWorld;

beforeEach(async () => {
  base = realpathSync(await mkdtemp(join(tmpdir(), "so-auto-finish-watch-")));
  repo = join(base, "repo");
  await initRepo(args => exec("git", args, { cwd: repo }), repo);
  world = greenWorld("so-auto-finish-watch-db-", repo);
});
afterEach(async () => {
  world.close();
  await rm(base, { recursive: true, force: true });
});

const completions = () => world.store.handle.prepare("SELECT task_id, actor, detail FROM action_ledger WHERE action = ? ORDER BY id").all(COMPLETION_ACTION)
  .map(row => ({ task: String(row["task_id"]), actor: String(row["actor"]), detail: row["detail"] }));

test("the watch loop finishes a green Ready result on its own", async () => {
  greenBuild(world, "t1");
  const runnerToken = register(world.store, { name: "builder-1", host: "test", capacity: 1, repos: [repo], now: NOW }).token;
  const access = { principal: "operator" as const, repos: [repo] };
  expect(assignmentOf(world.store, "t1", NOW, access, world.root)?.state).toBe("ready-to-check");

  const lines: string[] = [];
  // Stop on the fact waited for, the automatic completion; `--for` is only a safety cap. Without --json, progress lines
  // reach `lines`.
  const finished = () => completions().some(row => row.actor === AUTO_FINISH_ACTOR);
  const code = await runOperate("watch", ["--runner", "builder-1", "--token", runnerToken, "--repo", repo, "--pool", join(base, "pool"),
    "--for", "60000", "--tick-every", "3600000", "--bridge-every", "3600000", "--reconcile-every", "3600000"],
  line => lines.push(line), { databaseFile: world.db, agentRunner: idle, now: NOW, reviewEveryMs: 100, shouldStop: finished });

  expect(code, lines.join("\n")).toBe(EXIT.ok);
  expect(completions()).toEqual([{ task: "t1", actor: AUTO_FINISH_ACTOR, detail: COMPLETION_AUTOMATIC }]);
  expect(lines.some(line => line.includes("watch: finished automatically") && line.includes("t1")), lines.join("\n")).toBe(true);
  expect(assignmentOf(world.store, "t1", NOW, access, world.root)?.state).toBe("complete");
});
