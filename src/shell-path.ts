/**
 * A worker started by the system (launchd, systemd) has a shorter list of program folders than the person's terminal,
 * while an agent's own shell reads their profile. So tests passed for the agent and then failed in the project's check
 * with "not found" (a Postgres.app `initdb`). At start the worker asks the person's login shell for its list and adds
 * the folders it lacks, after its own, so what already resolved still resolves to the same program.
 */
import { execFile } from "node:child_process";
import { statSync, type Stats } from "node:fs";
import { delimiter, isAbsolute } from "node:path";
import { addKegFolders } from "./missing-tools.js";
import { TELEGRAM_TOKEN_ENVS } from "./names.js";
import { ALL_CREDENTIAL_ENV } from "./provider.js";
import { ownCommand } from "./toolroll-guard.js";

const MARK = "__toolroll_path__";
const isFolder = (path: string): boolean => { let at: Stats | undefined; try { at = statSync(path); } catch { return false; } return at.isDirectory(); };

/** `current` with the folders of `shell` it lacks added after it: absolute, existing, never a project's own. */
export function withShellFolders(current: string, shell: string, exists: (path: string) => boolean = isFolder): string {
  const have = current.split(delimiter).filter(one => one !== "");
  const more = shell.split(delimiter).filter(one => isAbsolute(one) && !/[\u0000-\u001f]/.test(one) && !one.includes("/node_modules/") && exists(one));
  return [...new Set([...have, ...more])].join(delimiter);
}

/** The login shell's own PATH, or null when it can't say within `timeoutMs`. Its profile's other output is ignored. */
function shellPathOf(shell: string, env: NodeJS.ProcessEnv = process.env, timeoutMs = 8_000): Promise<string | null> {
  return new Promise(done => {
    // Their profile loads more than the guard holds, so it runs inside.
    const asked = ownCommand(shell, ["-ilc", `printf '%s%s%s' ${MARK} "$PATH" ${MARK}`], { env: { ...env, TERM: "dumb", DISABLE_AUTO_UPDATE: "true", ...Object.fromEntries([...ALL_CREDENTIAL_ENV, ...TELEGRAM_TOKEN_ENVS].map(name => [name, undefined])) } });
    const child = execFile(asked.file, asked.args, { timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 1 << 20,
      env: asked.env }, (_error, stdout) => done(stdout.split(MARK)[1] ?? null));
    child.stdin?.end();
    child.unref();
  });
}

/** Give this process, and all it starts from now on, the person's program folders. Never fails the start. */
export async function addShellPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, brews?: readonly string[]): Promise<void> {
  const shell = env["SHELL"] ?? (platform === "darwin" ? "/bin/zsh" : undefined);
  // TOOLROLL_PATH_AS_GIVEN: a throwaway test world (scripts/isolated-env.mjs) keeps exactly its own PATH, so programs
  // installed on the computer underneath never show through (#654).
  if (platform === "win32" || env["CI"] !== undefined || env["TOOLROLL_PATH_AS_GIVEN"] === "1" || shell === undefined || !/^\/[\w./-]+\/(?:zsh|bash)$/.test(shell)) return;
  const found = await shellPathOf(shell, env).catch(() => null);
  if (found !== null) env["PATH"] = withShellFolders(env["PATH"] ?? "", found);
  addKegFolders(env, brews);
}
