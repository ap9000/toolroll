import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { withoutLeadTokenEnv } from "./names.js";

export type PreRunPhaseKind =
  | "claiming"
  | "preparing-worktree"
  | "worktree-blocked"
  | "running-setup"
  | "starting-agent";

export interface PreRunPhaseRecord {
  readonly phase: PreRunPhaseKind;
  readonly label: string;
  readonly detail: string | null;
  readonly at: string;
}

const PRE_RUN_TTL_MS = 10 * 60 * 1000;
const preRunPhases = new Map<string, PreRunPhaseRecord>();

export function recordPreRunPhase(
  taskId: string,
  phase: PreRunPhaseKind,
  label: string,
  detail: string | null = null,
  now: Date = new Date(),
): void {
  preRunPhases.set(taskId, { phase, label, detail, at: now.toISOString() });
}

export function clearPreRunPhase(taskId: string): void {
  preRunPhases.delete(taskId);
}

export function getPreRunPhase(taskId: string, now: Date = new Date()): PreRunPhaseRecord | null {
  const rec = preRunPhases.get(taskId);
  if (rec === undefined) return null;
  if (now.getTime() - Date.parse(rec.at) > PRE_RUN_TTL_MS) {
    preRunPhases.delete(taskId);
    return null;
  }
  return rec;
}

/**
 * Fast, non-hydrating macOS check for iCloud-evicted (APFS `dataless`) files inside `<repo>/.git/objects`.
 * Uses `find -flags +dataless` (lstat only — never triggers iCloud downloads), bounded to 500ms.
 * Returns count of evicted git object files (0 on non-macOS or healthy local repos).
 */
export function countIcloudDatalessGitObjects(repo: string): number {
  if (process.platform !== "darwin") return 0;
  const objectsDir = join(repo, ".git", "objects");
  if (!existsSync(objectsDir)) return 0;
  try {
    const out = execFileSync("find", [objectsDir, "-flags", "+dataless"], {
      encoding: "utf8",
      timeout: 500,
      maxBuffer: 256 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
      env: withoutLeadTokenEnv(process.env),
    });
    if (!out.trim()) return 0;
    return out.trim().split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
}
