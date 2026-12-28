/**
 * Work that reads a project's own folder synchronously, run in a process of its own and killed at a deadline, so a
 * folder that doesn't answer (a disconnected drive, an iCloud folder macOS is holding) costs that one piece of work,
 * never the console's thread: learning recovery (learning-child.ts) and Chat's first-task suggestions
 * (first-tasks-child.ts).
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { type FirstTaskSuggestion } from "./first-run.js";
import { programEnv } from "./program-folders.js";

/** How long one project's recovery may take before it is stopped (the next pass tries again). */
const LEARNING_LOOK_MS = 60_000;
/** How long reading one project's first-task suggestions may take. */
const FIRST_TASKS_LOOK_MS = 20_000;
/** How long a killed one is waited for, as long as the console's close waits: what the disk holds can't even be killed. */
const EXIT_WAIT_MS = 5_000;

export type LearningOutcome = "done" | "failed" | "no-answer";
export type LearningRunner = (input: { databaseFile: string; evidenceRoot: string; repo: string; disableCheckpointer?: boolean }, deadlineMs: number, stop?: AbortSignal) => Promise<LearningOutcome>;

/** Only what git and gh need from the environment (no NODE_OPTIONS, no other secrets). */
const CHILD_ENV = ["PATH", "HOME", "TMPDIR", "LANG", "USER", "XDG_CONFIG_HOME", "GH_TOKEN", "GITHUB_TOKEN", "GH_HOST", "GH_CONFIG_DIR"];

/** One of this build's own child entries, given `input` as JSON, killed at the deadline or when `stop` says the console is
 * closing. Its stdout, bounded. The answer comes once it has ended, since it may have the database open, or EXIT_WAIT_MS
 * after the kill. It never keeps the console's own process alive. */
function ownChild(name: string, input: unknown, deadlineMs: number, stop?: AbortSignal): Promise<{ outcome: LearningOutcome; stdout: string }> {
  return new Promise(resolveOutcome => {
    if (stop?.aborted) { resolveOutcome({ outcome: "failed", stdout: "" }); return; }
    const source = import.meta.url.endsWith(".ts");
    const entry = fileURLToPath(new URL(source ? `./${name}.ts` : `./${name}.js`, import.meta.url));
    const env: NodeJS.ProcessEnv = { ...programEnv(), ELECTRON_RUN_AS_NODE: "1" };
    for (const one of CHILD_ENV) if (process.env[one] !== undefined) env[one] = process.env[one];
    const child = spawn(process.execPath, [...(source ? ["--import", import.meta.resolve("tsx")] : []), entry, JSON.stringify(input)], {
      stdio: ["ignore", "pipe", "ignore"], env, killSignal: "SIGKILL",
    });
    child.unref();
    let killed: LearningOutcome | null = null;
    const end = (outcome: LearningOutcome) => {
      if (killed !== null) return;
      killed = outcome;
      clearTimeout(timer);
      timer = setTimeout(() => {
        console.error(`Toolroll stopped waiting for its ${name} process (${child.pid ?? "no pid"}), which hasn't ended ${EXIT_WAIT_MS / 1000} seconds after it was killed.`);
        settle(outcome);
      }, EXIT_WAIT_MS);
      timer.unref();
      child.kill("SIGKILL");
    };
    const closing = () => end("failed");
    stop?.addEventListener("abort", closing, { once: true });
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const settle = (outcome: LearningOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stop?.removeEventListener("abort", closing);
      child.stdout.destroy();
      resolveOutcome({ outcome, stdout: Buffer.concat(chunks).toString("utf8") });
    };
    let timer = setTimeout(() => end("no-answer"), deadlineMs);
    timer.unref();
    child.stdout.on("data", (chunk: Buffer) => { size += chunk.length; if (size <= 1024 * 1024) chunks.push(chunk); });
    child.once("error", () => settle("failed"));
    // Killed, its exit is the end: something it started may still hold its output open.
    child.once("exit", () => { if (killed !== null) settle(killed); });
    child.once("close", code => settle(code === 0 ? "done" : "failed"));
  });
}

/** The production learning runner: learning-child in its own process. */
export const learningChild: LearningRunner = async (input, deadlineMs, stop) => (await ownChild("learning-child", input, deadlineMs, stop)).outcome;

/** Recover learning for each project in turn, each in its own bounded process. */
export async function recoverLearningOffThread(input: { databaseFile: string; evidenceRoot: string; repos: readonly string[]; disableCheckpointer?: boolean },
  options: { runner?: LearningRunner; deadlineMs?: number; stop?: AbortSignal } = {}): Promise<Map<string, LearningOutcome>> {
  const outcomes = new Map<string, LearningOutcome>();
  for (const repo of input.repos) {
    if (options.stop?.aborted) break;
    outcomes.set(repo, await (options.runner ?? learningChild)({ databaseFile: input.databaseFile, evidenceRoot: input.evidenceRoot, repo, ...(input.disableCheckpointer === true ? { disableCheckpointer: true } : {}) }, options.deadlineMs ?? LEARNING_LOOK_MS, options.stop));
  }
  return outcomes;
}

/** One project's first-task suggestions (first-run.ts findFirstTasks: its issues through gh, its TODOs through the
 * hardened git) read in a process of its own. Rejects when it failed or didn't answer: the caller keeps the generic ones. */
export async function firstTasksOffThread(repo: string, deadlineMs = FIRST_TASKS_LOOK_MS, stop?: AbortSignal): Promise<FirstTaskSuggestion[]> {
  const ran = await ownChild("first-tasks-child", { repo }, deadlineMs, stop);
  if (ran.outcome !== "done") throw new Error(`the first-task read ${ran.outcome === "no-answer" ? "didn't answer" : "failed"}`);
  const parsed = JSON.parse(ran.stdout) as unknown;
  if (!Array.isArray(parsed)) throw new Error("the first-task read answered something else");
  return parsed.flatMap((one: unknown) => {
    const row = one as { source?: unknown; label?: unknown; draft?: unknown } | null;
    return row !== null && typeof row === "object" && (row.source === "issue" || row.source === "todo" || row.source === "generic") && typeof row.label === "string" && typeof row.draft === "string"
      ? [{ source: row.source, label: row.label.slice(0, 500), draft: row.draft.slice(0, 4000) }] : [];
  });
}
