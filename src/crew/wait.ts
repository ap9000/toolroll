import { WakeHub } from "../wake-hub.js";
import type { Store } from "../store.js";

const listeners = new WeakMap<Store, Map<string, WakeHub>>();
export function notifyWaiters(store: Store, lane: string) {
  listeners.get(store)?.get(lane)?.poke();
}

// Use the durable, addressed sequence even across processes and across mailbox delivery.
export async function waitForPost(store: Store, board: number, lane: string, after: number, clock: () => Date, ms: number, resumed?: (seq: number) => void, active: () => boolean = () => true) {
  const read = () => Number(store.handle.prepare(`SELECT post_seq FROM crew_wake WHERE board_id=? AND lane_id=?
    AND reason IS NOT NULL ORDER BY post_seq DESC LIMIT 1`).get(board, lane)?.post_seq ?? 0);
  if (!active()) return false;
  let baseline = read();
  if (baseline > after) return true;
  const deadline = clock().getTime() + ms;
  const map = listeners.get(store) ?? new Map<string, WakeHub>();
  listeners.set(store, map);
  const hub = map.get(lane) ?? new WakeHub(read, { now: () => clock().getTime() });
  map.set(lane, hub);
  try {
    while (active()) {
      const why = await hub.changed({ baseline, deadline, until: () => !active() });
      if (!active()) break;
      baseline = read();
      if (baseline > after) {
        resumed?.(baseline);
        return true;
      }
      if (why === "deadline" || clock().getTime() >= deadline) break;
    }
    return false;
  } finally { if (!hub.waiting()) map.delete(lane); }
}
