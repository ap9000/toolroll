/**
 * Reading GitHub the way the plane does, kept apart from the release tool (release-adapters.ts re-exports all of it):
 * a bounded child process, gh's allowlisted environment, and GitHub's REST API as GET-only JSON. A leaf on purpose —
 * GitHub's nightly (nightly-github.ts) builds its default reader from here without loading the release machinery.
 */
import { execFile } from "node:child_process";
import { withoutLeadTokenEnv } from "./names.js";
import { sleep } from "./sleep.js";
import { retryingExec, type ExecResult } from "./release-net.js";

export type Exec = (command: string, args: readonly string[], options?: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; input?: string }) =>
  Promise<{ code: number; stdout: string; stderr: string }>;

/** A child process, its output kept whole; a missing program or a time limit is exit 127 or 124, never a throw. */
export const exec: Exec = (command, args, options = {}) => new Promise(done => {
  const child = execFile(command, [...args], { cwd: options.cwd, env: withoutLeadTokenEnv(options.env ?? process.env), timeout: options.timeoutMs ?? 120_000, maxBuffer: 64 * 1024 * 1024, encoding: "utf8" },
    (error, stdout, stderr) => {
      const failure = error as (NodeJS.ErrnoException & { code?: number | string; killed?: boolean }) | null;
      const code = failure === null ? 0 : failure.code === "ENOENT" ? 127 : failure.killed === true ? 124 : typeof failure.code === "number" ? failure.code : 1;
      done({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  // `input`: written on the child's stdin, then closed (a secret that must never ride in argv).
  child.stdin?.on("error", () => { /* the child closed its stdin: its exit decides */ });
  if (options.input !== undefined) child.stdin?.end(options.input); else child.stdin?.end();
});

/** The environment every CI read runs gh with: no caller PATH, host, config folder or proxy override. */
export function ciEnv(): NodeJS.ProcessEnv {
  const kept = Object.fromEntries(["HOME", "LANG", "LC_ALL", "TMPDIR", "USER", "LOGNAME", "GH_TOKEN", "GITHUB_TOKEN"].flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]!]]));
  return { ...kept, PATH: "/usr/bin:/bin", GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" };
}

/**
 * GitHub's REST API as GitHub's nightly reads it (nightly-github.ts): GET only, github.com only, a repository path, the
 * plane's own gh with the allowlisted environment, each call bounded by its caller's deadline. A background read rides
 * out a short network failure (release-net.ts, within that call's own share of the deadline); a boundary's read is
 * plain exec. Never an answer that isn't GitHub's whole JSON.
 */
export function githubReads(run: Exec, gh: string, options: { retry?: boolean } = {}): (path: string, timeoutMs: number) => Promise<{ ok: true; body: unknown } | { ok: false; why: string }> {
  return async (path, timeoutMs) => {
    if (!/^repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_./?&=%-]+$/.test(path) || timeoutMs <= 0) return { ok: false, why: "not a read this makes" };
    const exec = options.retry === true ? retryingExec(run, { say: () => {}, sleep, budgetMs: timeoutMs }) : run;
    let result: ExecResult;
    try { result = await exec(gh, ["api", "--hostname", "github.com", "--method", "GET", path], { cwd: "/", env: ciEnv(), timeoutMs }); }
    catch (error) { return { ok: false, why: String((error as Error)?.message ?? error).slice(0, 200) }; }
    if (result.code !== 0) return { ok: false, why: result.code === 124 ? "GitHub didn't answer in time" : result.code === 127 ? "gh isn't installed" : (result.stderr || result.stdout).trim().split("\n").slice(-1)[0]!.slice(0, 200) || `gh exited ${result.code}` };
    try { return { ok: true, body: JSON.parse(result.stdout) as unknown }; } catch { return { ok: false, why: "GitHub's answer couldn't be read" }; }
  };
}
