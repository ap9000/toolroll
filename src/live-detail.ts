import { createHash } from "node:crypto";
import { liveInstallOwner } from "./owner-mode.js";
import { captureRunLiveDetail, type Store } from "./store.js";

export const LIVE_VIEW_CONSENT = "live-view";
// Project paths are absolute, so the empty key cannot collide with a project.
const INSTALLATION = "";

// The first private capture since access was last shared. Ledger IDs order even simultaneous changes.
export const PRIVATE_COMMANDS = "live-commands:first-private";

export function canSetCommandDefault(store: Store, name: string, now?: Date): boolean {
  const owner = liveInstallOwner(store, now, "commands");
  return owner.ok && owner.owner === name && !store.isDemo();
}

const noticeKey = (name: string) => "command-notice:" + createHash("sha256").update(name).digest("hex");

function enabledBy(store: Store): string | null {
  const row = store.handle.prepare("SELECT updated_by FROM live_detail_setting WHERE repo = ? AND commands = 1").get(INSTALLATION);
  return row ? String(row["updated_by"]) : null;
}

export function commandDefaultOn(store: Store, now?: Date): boolean {
  const by = enabledBy(store);
  return by !== null && canSetCommandDefault(store, by, now);
}

// Run inside the access change, even if nobody opens Settings or starts a run before access ends.
export function stopSharedCommands(store: Store, now: Date): void {
  const by = enabledBy(store);
  const first = store.serviceCursor(PRIVATE_COMMANDS);
  const owner = by ?? (first ? store.handle.prepare("SELECT actor FROM action_ledger WHERE id = ?").get(first)?.["actor"] : null);
  if (typeof owner === "string" && canSetCommandDefault(store, owner, now)) return;
  if (first) store.setServiceCursor(PRIVATE_COMMANDS, 0, now);
  if (by === null) return;
  store.handle.prepare("UPDATE live_detail_setting SET commands = 0, updated_at = ? WHERE repo = ?").run(now.toISOString(), INSTALLATION);
  const id = store.recordAction({ at: now.toISOString(), actor: "Toolroll", repo: null, taskId: null, runId: null,
    action: "live view commands", outcome: "off", source: "access", detail: "The installation is no longer private." });
  store.setServiceCursor(noticeKey(by), id, now);
}

export function commandSettings(store: Store, name: string, now: Date) {
  if (store.isDemo() || !store.isInstanceOperator(name)) return null;
  const canEnable = canSetCommandDefault(store, name, now);
  const notice = store.serviceCursor(noticeKey(name));
  return { canEnable, on: canEnable && enabledBy(store) === name, notice: notice ? String(notice) : null };
}

export function dismissCommandNotice(store: Store, name: string, notice: string, now: Date): boolean {
  if (commandSettings(store, name, now)?.notice !== notice) return false;
  store.setServiceCursor(noticeKey(name), 0, now);
  return true;
}

export function liveViewConsentDigest(repo: string | null, inherit = false): string {
  return createHash("sha256").update(JSON.stringify(["live-view", repo, inherit ? "inherit-on" : "commands-on"])).digest("hex");
}

export function savedCommands(store: Store, repo: string | null): boolean | null {
  const row = store.handle.prepare("SELECT commands FROM live_detail_setting WHERE repo = ?").get(repo ?? INSTALLATION);
  return row === undefined ? null : Number(row["commands"]) === 1;
}

export function liveCommandsShown(store: Store, repo: string | null, now?: Date): boolean {
  if (!repo) return false;
  try {
    return savedCommands(store, repo) ?? commandDefaultOn(store, now);
  } catch {
    return false;
  }
}

type CommandChange = { repo: string | null; commands: boolean | null; by: string; via: string };

export function setLiveCommands(store: Store, change: CommandChange, now: Date): { said: string } {
  const { repo, commands, by } = change;
  if (repo === INSTALLATION || (repo === null && commands === null)) throw new Error("Invalid command setting.");
  store.transact(() => {
    if (repo === null) {
      if (store.isDemo() || !store.isInstanceOperator(by) || (commands && !canSetCommandDefault(store, by, now))) {
        throw new Error("You can’t change the command default.");
      }
      if (commands && store.serviceCursor(noticeKey(by))) store.setServiceCursor(noticeKey(by), 0, now);
    }
    if (commands === null) store.handle.prepare("DELETE FROM live_detail_setting WHERE repo = ?").run(repo);
    else store.handle
      .prepare(`INSERT INTO live_detail_setting (repo, commands, updated_by, updated_at) VALUES (?,?,?,?)
        ON CONFLICT (repo) DO UPDATE SET commands = excluded.commands, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
      .run(repo ?? INSTALLATION, commands ? 1 : 0, by, now.toISOString());
    store.recordAction({ at: now.toISOString(), actor: by, repo, taskId: null, runId: null,
      action: "live view commands", outcome: commands === null ? "default" : commands ? "on" : "off", source: "request", detail: `via ${change.via}` });
  });
  if (commands === null) return { said: "New runs use the default." };
  return { said: commands ? "Commands now show for new runs." : "Commands are hidden for new runs." };
}

/** A run's trusted context for its live file: its own checkout, and its project's setting, captured for the run now —
 * before the file opens. The writer uses the captured answer: a capture that fails writes no commands. */
export function liveLogContext(store: Store, runId: number, taskRef: number, worktree: string | null, now: Date): { base: string | null; commands: boolean } {
  let repo: string | null = null;
  try { repo = store.refForId(taskRef)?.repo ?? null; } catch { repo = null; }
  try {
    const commands = store.transact(() => {
      stopSharedCommands(store, now);
      const project = repo ? savedCommands(store, repo) : false;
      const owner = project === null ? enabledBy(store) : null;
      return captureRunLiveDetail(store, runId, project === true || owner !== null, now, owner);
    });
    return { base: worktree, commands };
  } catch {
    return { base: worktree, commands: false };
  }
}
