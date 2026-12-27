/**
 * The parts every bare `claude -p` call shares: a throwaway working folder, the flags that leave it with no tools,
 * no MCP servers and no saved session, and reading its one JSON reply. Each caller still builds its own argv around
 * these, in its own order.
 */
import { Buffer } from "node:buffer";
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { strictJsonParse } from "./converse.js";
import type { ExecResult, run } from "./exec.js";

export type CommandRunner = (file: string, args: readonly string[], options: Parameters<typeof run>[2]) => Promise<ExecResult>;

/** No tools, no permission prompts, no MCP servers, nothing kept: a `claude -p` call that can only answer. */
export const CLAUDE_NO_TOOLS_ARGS: readonly string[] = [
  "--safe-mode", "--no-session-persistence", "--tools", "", "--permission-mode", "dontAsk",
  "--permission-prompts", "none", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
];

/** One-shot helper env (docs/plans/token-efficiency.md #5): 5m TTL avoids paying 2x for 1h writes that are never read back. */
export const CLAUDE_ONE_SHOT_CACHE_ENV: Readonly<Record<string, string>> = Object.freeze({
  CLAUDE_CODE_PROMPT_CACHE_TTL: "5m",
});

/** `--model <model>`, or nothing for the CLI's own default. */
export const claudeModelArgs = (model: string): string[] => (model === "default" ? [] : ["--model", model]);

/** What a failed call's output says when this computer's Claude isn't signed in. */
export const CLAUDE_SIGNED_OUT = /not logged in|login|authenticat/i;

/** `claude -p --output-format json` stdout as its one object, or null. */
export function claudeJsonBody(stdout: string, cap: number): Record<string, unknown> | null {
  const parsed = strictJsonParse(Buffer.from(stdout, "utf8"), cap, 12);
  return parsed.ok && typeof parsed.value === "object" && parsed.value !== null && !Array.isArray(parsed.value) ? (parsed.value as Record<string, unknown>) : null;
}

/** Toolroll's cache root for deterministic prompt files and fixed empty lead cwd (honours XDG_CACHE_HOME in tests). */
function toolrollCacheRoot(): string {
  const xdg = process.env["XDG_CACHE_HOME"]?.trim();
  return xdg !== undefined && xdg !== "" ? join(xdg, "toolroll") : join(homedir(), ".cache", "toolroll");
}

/** Deterministic empty directory for `claude -p` calls so Claude Code sees a stable cwd across turns without touching any repo. */
export function ensureFixedEmptyDir(subdir: string): string {
  const dir = join(toolrollCacheRoot(), subdir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Writes `content` once to a sha256-keyed file under the cache root and returns its stable path for `--system-prompt-file`. */
export function ensureStaticPromptFile(content: string, subdir = "lead-prefix"): string {
  const dir = join(toolrollCacheRoot(), subdir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const digest = createHash("sha256").update(content, "utf8").digest("hex");
  const filePath = join(dir, `${digest}.txt`);
  // Named for what it should hold. A file that was changed since is written again, never followed.
  const holds = (): boolean => { try { return lstatSync(filePath).isFile() && readFileSync(filePath, "utf8") === content; } catch { return false; } };
  if (holds()) return filePath;
  const tmpPath = join(dir, `.${digest}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    writeFileSync(tmpPath, content, { mode: 0o600 });
    renameSync(tmpPath, filePath);
  } catch (error) {
    try { rmSync(tmpPath, { force: true }); } catch { /* ignore cleanup error */ }
    if (!holds()) throw error;
  }
  return filePath;
}

/** Runs `work` in a fresh temporary folder named `<prefix>…`, removed afterwards whatever happens. */
export async function inScratchDir<T>(prefix: string, work: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return await work(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
