import { lstatSync, rmSync } from "node:fs";
import { resolve } from "node:path";

export const HANDOFF_HOLD = ".warm-handoff";

/** Only absence permits reuse. A malformed hold, a symlink or a read error still blocks the path. */
export function quarantined(path: string): boolean {
  try { return lstatSync(resolve(path) + HANDOFF_HOLD, { throwIfNoEntry: false }) !== undefined; }
  catch { return true; }
}

/** Only for disposable copies. The containing scratch folder can hold the
 * marker itself, so check again after Git, including when Git refused. */
export async function cleanupTemporaryCheckout(path: string, folder: string, unregister?: () => Promise<unknown>): Promise<void> {
  if (quarantined(path)) return;
  if (unregister !== undefined) {
    try { await unregister(); } catch { /* still clean up an unheld scratch folder */ }
  }
  if (!quarantined(path)) rmSync(folder, { recursive: true, force: true });
}
