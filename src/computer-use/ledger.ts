import { recordActionWhole } from "../action-ledger.js";
import type { Store } from "../store.js";
import { computerEvent, type ComputerEvent } from "./events.js";
export { causes, type Cause, type ComputerEvent } from "./events.js";

export function audit(store: Store, input: ComputerEvent, now: Date, late = false): void {
  const event = computerEvent.parse(late ? { ...input, recorded_late: true } : input);
  const row = store.handle.prepare("SELECT task,run_id,repo,person FROM computer_use_launch WHERE launch_id=?").get(event.launchId);
  if (!row) throw Error("Unknown computer use launch");
  recordActionWhole(store.handle, {
    source: "computer", actor: String(row["person"]), repo: String(row["repo"]), taskId: row["task"] as string | null,
    runId: row["run_id"] as number | null, at: now.toISOString(), action: event.event, outcome: event.outcome,
  }, event);
}
