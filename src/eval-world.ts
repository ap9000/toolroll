/**
 * One eval attempt's world (docs/plans/evals-nightly.md, part C, "Where it runs"): what `toolroll evals attempt` does
 * in its own child process of the installed binary. Everything is throwaway and the world's own — its database, its
 * repository made from the case's fixture, its worktrees, its approver and worker — driven through the installed CLI
 * exactly as a person's project is (the real-model pilot's choreography, scripts/pilot.mjs). The world never learns
 * the plane's database: every command names the world's own (`--db`). Setup's commands go through the CLI's own entry
 * (cli.ts main) in this process, which has it loaded already: a start each would spend most of setup loading the same
 * code again. The worker is a process of its own.
 *
 * Its builds run under the project's own fence, with the installed eval set (the hidden checks) and anything else the
 * runner names out of reach (TOOLROLL_EVAL_HIDDEN; `project sandbox --read-deny` on Windows), and every provider dispatch takes a slot of the runner's
 * gate (eval-gate.ts) through TOOLROLL_EVAL_GATE, which the runner set and this process never changes.
 *
 * The last line on stdout says how far it got: `world-start` (the world failed before the agent could start: the
 * runner records an error only if the world's database agrees nothing reached a provider), or `done`.
 */
import { closeSync, constants, existsSync, mkdirSync, openSync, realpathSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "./exec.js";
import { EVAL_HIDDEN_ENV } from "./eval-gate.js";
import { USE_TOOLROLL_GUARD } from "./launch-access.js";
import { startPrograms } from "./program-folders.js";
import { EVALS_ROOT, worldSecret, type EvalCase } from "./evals.js";

/** The installed CLI, as the world's commands run it (the sources under a test). */
export function evalCliEntry(): { file: string; args: string[] } {
  const source = import.meta.url.endsWith(".ts");
  const entry = fileURLToPath(new URL(source ? "./bin.ts" : "./bin.js", import.meta.url));
  return { file: process.execPath, args: [...(source ? ["--import", import.meta.resolve("tsx")] : []), entry] };
}

/** Git for the world's own fixture repository, before any agent exists: no system or global config, no hooks. */
const GIT_ENV = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
const GIT_ARGS = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];

function writeNew(path: string, body: string, mode = 0o644): void {
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  try { writeSync(fd, body); } finally { closeSync(fd); }
}

export type WorldReport = { evalStage: "world-start" | "done"; why: string | null };

/** Make the world and run its build to the end. Never throws: a failure is the report. */
export async function runEvalWorld(one: EvalCase, input: { worldDir: string; databaseFile: string; deny: readonly string[]; timeoutMs: number }): Promise<WorldReport> {
  const { worldDir, databaseFile } = input;
  const repo = join(worldDir, "repo"), pool = join(worldDir, "pool");
  const hidden = [EVALS_ROOT.replace(/\/$/, ""), ...input.deny].map(path => existsSync(path) ? realpathSync(path) : path);
  const cli = evalCliEntry();
  const say = async (argv: string[]): Promise<Record<string, unknown>> => {
    const { main } = await import("./cli.js");
    const said: string[] = [];
    const code = await main([...argv, "--db", databaseFile, "--json"], line => { said.push(line); });
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(said.join("\n")) as Record<string, unknown>; } catch { /* below */ }
    if (code !== 0 || body["ok"] === false) throw new Error(`${argv.slice(0, 2).join(" ")}: ${String(body["message"] ?? said.join(" ")).slice(0, 300)}`);
    return body;
  };
  try {
    // As every command's own start does, for a caller that isn't the CLI: programs come only from folders no build can
    // write, and the guard protects this world's database.
    await startPrograms(["evals", "--db", databaseFile]);
    mkdirSync(repo, { recursive: true });
    for (const [path, body] of Object.entries(one.fixture)) writeNew(join(repo, ...path.split("/")), body);
    // The worker later commits the agent's changes through checkoutGit. Keep the world's synthetic identity in its
    // repository, where that helper carries it, instead of supplying it only to this first fixture commit.
    for (const argv of [["init", "-q", "-b", "main"], ["config", "user.name", "Toolroll eval"], ["config", "user.email", "eval@toolroll.invalid"],
      ["config", "user.useConfigOnly", "true"], ["add", "-A"], ["commit", "-q", "-m", `Eval fixture ${one.id}`]]) {
      const git = await run("git", [...GIT_ARGS, ...argv], { cwd: repo, env: GIT_ENV, timeoutMs: 30_000 });
      if (git.code !== 0) throw new Error(`git ${argv[0]}: ${git.stderr.slice(0, 200)}`);
    }
    const password = worldSecret();
    const auth = ["--as", "eval", "--token", password];
    await say(["approver", "add", "eval", "--password", password]);
    const registered = await say(["runner", "register", "worker", "--repo", repo, ...auth]);
    if (typeof registered["token"] !== "string") throw new Error("the world's worker got no token");
    for (const phase of ["plan", "build", "repair"]) await say(["config", "set", phase, "--provider", one.pin.provider, "--model", one.pin.model, ...auth]);
    await say(["mode", "set", "--repo", repo, "--name", "standard", "--days", "1", ...auth]);
    await say(["task", "add", one.title, "--id", "work", "--repo", repo]);
    // The hidden checks and the plane's own state stay out of the agent's reach (on Windows, sealed into the scope).
    if (!USE_TOOLROLL_GUARD) await say(["project", "sandbox", "--repo", repo, "--read-deny", hidden.join(","), ...auth]);
    await say(["verify", "set", "--repo", repo, "--command", "node --test", "--timeout-seconds", "120", "--yes", ...auth]);
    await say(["task", "scope", "work", "--goal", one.goal, "--touches", one.touches.join(","), "--acceptance", `${one.goal.replace(/[|;]/g, ",").slice(0, 600)}|check`,
      "--not", "Changing package or dependency files, or anything the goal doesn't ask for."]);
    const shown = await say(["task", "show", "work"]);
    const digest = (shown["scope"] as Record<string, unknown> | undefined)?.["digest"];
    const terms = shown["approvalTerms"];
    if (typeof digest !== "string" || typeof terms !== "string") throw new Error("the world's task has no scope to approve");
    // The digest and the terms `task show` read: the yes names both, as a person's does.
    await say(["task", "approve", "work", "--yes", "--digest", digest, "--terms", terms, ...auth]);
    writeNew(join(dirname(databaseFile), "worker-token"), String(registered["token"]), 0o600);
  } catch (error) {
    return { evalStage: "world-start", why: error instanceof Error ? error.message : String(error) };
  }
  // The agent's part: the worker builds (or parks with its question) until there is nothing left to do. Its outcome is
  // read from the world's records by the runner, never from here.
  await run(cli.file, [...cli.args, "watch", "--runner", "worker", "--token-file", join(dirname(databaseFile), "worker-token"), "--repo", repo, "--pool", pool,
    "--for", "1000", "--tick-every", "200", "--reconcile-every", "1000", "--bridge-every", "3600000", "--db", databaseFile, "--json"],
  { cwd: worldDir, env: { [EVAL_HIDDEN_ENV]: JSON.stringify(hidden) }, timeoutMs: input.timeoutMs, maxBuffer: 4 * 1024 * 1024 });
  return { evalStage: "done", why: null };
}
