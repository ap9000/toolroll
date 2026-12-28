/**
 * Learning recovery runs in a process of its own (learning-look.ts), so a project folder that doesn't answer never
 * holds the console: it answers per project, and one that runs past its deadline is stopped and said.
 */
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ChildProcess, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { firstTasksOffThread, learningChild, recoverLearningOffThread } from "./learning-look.js";
import { openStore } from "./store.js";

let base: string;
beforeEach(() => { base = realpathSync(mkdtempSync(join(tmpdir(), "so-learning-look-"))); });
afterEach(() => rmSync(base, { recursive: true, force: true }));

test("each project is recovered in its own process: a real checkout is done, a missing one fails, one past its deadline is cut off", async () => {
  const databaseFile = join(base, "orders.db");
  openStore(databaseFile).close();
  const repo = join(base, "project");
  mkdirSync(repo);
  const git = (args: string[]) => execFileSync("git", args, { cwd: repo, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  git(["init", "-q"]); writeFileSync(join(repo, "README.md"), "hi\n"); git(["add", "."]); git(["commit", "-qm", "first"]);
  const outcomes = await recoverLearningOffThread({ databaseFile, evidenceRoot: join(base, "evidence"), repos: [repo, join(base, "missing")] });
  expect(Object.fromEntries(outcomes)).toEqual({ [repo]: "done", [join(base, "missing")]: "failed" });
  // Past its deadline the process is stopped, and the console hears "no answer" once it has ended.
  const at = Date.now();
  const kills = vi.spyOn(ChildProcess.prototype, "kill");
  expect(await learningChild({ databaseFile, evidenceRoot: join(base, "evidence"), repo }, 1)).toBe("no-answer");
  expect(Date.now() - at).toBeLessThan(1_000);
  const [killed] = kills.mock.contexts as ChildProcess[];
  expect(() => process.kill(killed!.pid!, 0)).toThrow("ESRCH");
  kills.mockRestore();
  // The console closes: the process under way ends unfinished, and no other starts.
  const closing = new AbortController(), under = recoverLearningOffThread({ databaseFile, evidenceRoot: join(base, "evidence"), repos: [repo, "next"] }, { stop: closing.signal });
  closing.abort();
  expect([...await under]).toEqual([[repo, "failed"]]);
  // Chat's first-task suggestions too: the project's TODOs, read in a process of its own.
  writeFileSync(join(repo, "todo.ts"), "// TODO: tidy the importer\n"); git(["add", "."]); git(["commit", "-qm", "todo"]);
  expect(await firstTasksOffThread(repo)).toEqual(expect.arrayContaining([expect.objectContaining({ source: "todo" })]));
  await expect(firstTasksOffThread(repo, 1)).rejects.toThrow("didn't answer");
}, 60_000);

// Stopped, a process stands in for one the disk holds: SIGKILL doesn't end that one either.
test.each(["its deadline", "the console closing"])("a process that can't be killed at %s is waited for only so long, then left behind and said", async at => {
  const left: ChildProcess[] = [], closing = new AbortController();
  const kills = vi.spyOn(ChildProcess.prototype, "kill").mockImplementation(function (this: ChildProcess) { left.push(this); process.kill(this.pid!, "SIGSTOP"); return true; });
  const said = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    let answer: string | undefined;
    void learningChild({ databaseFile: join(base, "orders.db"), evidenceRoot: base, repo: base }, 1_000, closing.signal).then(ended => { answer = ended; });
    if (at === "its deadline") await vi.advanceTimersByTimeAsync(1_000); else closing.abort();
    await vi.advanceTimersByTimeAsync(4_999);
    expect([left.length, answer]).toEqual([1, undefined]);
    await vi.advanceTimersByTimeAsync(1);
    expect(answer).toBe(at === "its deadline" ? "no-answer" : "failed");
    expect(said.mock.calls).toEqual([[expect.stringContaining(`learning-child process (${left[0]!.pid})`)]]);
    // Nothing of it keeps this process running.
    expect((left[0] as unknown as { _handle: { hasRef(): boolean } })._handle.hasRef()).toBe(false);
    expect(left[0]!.stdout!.destroyed).toBe(true);
  } finally {
    vi.useRealTimers(); kills.mockRestore(); said.mockRestore();
    for (const one of left) one.kill("SIGKILL");
  }
});
