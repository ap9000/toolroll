import type { Store } from "./store.js";
import type { Scope } from "./scope.js";
import { cleanTerminalLine } from "./terminal-text.js";
import { releaseApprovalSetting } from "./release-authority.js";
import { turboProject } from "./turbo.js";

// A pause, resume or scope edit can change updated_by. Only the original switch
// from off to on proves who opted in, even if someone submits "on" again.
export function releaseOptIn(store: Store, repo: string): { by: string; version: number } | { why: string } {
  const setting = releaseApprovalSetting(store, repo);
  if (!setting.auto || setting.setBy === null) return { why: "this project's releases aren't approved automatically" };
  const by = setting.setBy;
  try {
    const turbo = turboProject(store, repo);
    if (!turbo.enabled) return { why: "Turbo mode is off" };
    if (turbo.pausedBy !== null || turbo.pausedAt !== null) return { why: "Turbo mode is paused" };
    const rows = store.handle.prepare(`SELECT actor, outcome, detail FROM action_ledger INDEXED BY work_completion
      WHERE repo = ? AND task_id IS NULL AND action = 'Turbo mode' AND source = 'policy' ORDER BY id DESC`).all(repo);
    let version = turbo.version;
    let owner: string | null = null;
    for (const row of rows) {
      const entry = JSON.parse(String(row["detail"]));
      if (entry.version !== version || !Number.isSafeInteger(version) || version < 1) throw Error();
      version--;
      if (row["outcome"] === "off") { version = 0; break; }
      if (entry.enabled !== true) throw Error();
      owner = row["outcome"] === "on" ? String(row["actor"]) : null;
      if (version === 0) break;
    }
    if (version !== 0 || owner === null) throw Error();
    if (owner === by) return { by, version: turbo.version };
    return { why: "Different people turned on Turbo mode and automatic release approval" };
  } catch {
    return { why: "Toolroll couldn’t verify who turned on Turbo mode" };
  }
}

const ACTION = "release approval decision";

export function passkeyReason(store: Store, scope: Scope): string | null {
  const row = store.handle.prepare(`SELECT detail FROM action_ledger WHERE task_id = ? AND action = ?
    AND actor = 'toolroll' AND source = 'work' AND outcome = 'passkey' ORDER BY id DESC LIMIT 1`).get(scope.taskId, ACTION);
  if (!row) return null;
  try {
    const data = JSON.parse(String(row["detail"]));
    return data.candidate === scope.candidate && data.digest === scope.digest && typeof data.reason === "string" ? data.reason : null;
  } catch { return null; }
}

export function recordPasskey(store: Store, scope: Scope, repo: string, why: string, now: Date): void {
  const reason = cleanTerminalLine(why).replace(/[\p{Zl}\p{Zp}]/gu, " ").trim().slice(0, 260);
  if (passkeyReason(store, scope) === reason) return;
  // recordAction truncates JSON at 300 characters. Keep the exact binding even for a long reason.
  store.handle.prepare(`INSERT INTO action_ledger(at,actor,repo,task_id,run_id,action,outcome,source,detail)
    VALUES (?, 'toolroll', ?, ?, NULL, ?, 'passkey', 'work', ?)`)
    .run(now.toISOString(), repo, scope.taskId, ACTION, JSON.stringify({ candidate: scope.candidate, digest: scope.digest, reason }));
}
