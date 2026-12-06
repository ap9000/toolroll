/**
 * The "Finish green results automatically" setting (auto-finish.ts), read on its own so assignment.ts can re-check it
 * inside the completion's own transaction without importing auto-finish.ts (which imports assignment.ts).
 */
import { ownerMode } from "./owner-mode.js";
import type { Store } from "./store.js";

/** The setting's ledger action (task_id NULL, repo the project, outcome "on" or "off"). */
export const AUTO_FINISH_ACTION = "auto-finish setting";
const SETTING_INDEX = "INDEXED BY work_completion";

export type AutoFinishSetting = { on: boolean; explicit: boolean; setBy: string | null; at: string | null };

/** Read live at every use. No row is on (the default); an unreadable row is off. */
export function autoFinishSetting(store: Pick<Store, "handle">, repo: string): AutoFinishSetting {
  let row: Record<string, unknown> | undefined;
  try {
    row = store.handle.prepare(`SELECT actor, at, outcome FROM action_ledger ${SETTING_INDEX} WHERE task_id IS NULL AND action = ? AND repo = ? ORDER BY id DESC LIMIT 1`)
      .get(AUTO_FINISH_ACTION, repo);
  } catch { return { on: false, explicit: false, setBy: null, at: null }; }
  if (row === undefined) return { on: true, explicit: false, setBy: null, at: null };
  if (row["outcome"] !== "on" && row["outcome"] !== "off") return { on: false, explicit: true, setBy: null, at: null };
  return { on: row["outcome"] === "on", explicit: true, setBy: String(row["actor"]), at: String(row["at"]) };
}

/** Whether results of this project finish automatically now: Fast mode and the setting on. Anything unreadable is no. */
export function autoFinishApplies(store: Pick<Store, "handle">, repo: string, now = new Date()): boolean {
  try { return ownerMode(store, now) === "fast" && autoFinishSetting(store, repo).on; } catch { return false; }
}
