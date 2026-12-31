import { expect } from "vitest";
import { processMayBeAlive } from "../src/process-liveness.js";
import type { Store } from "../src/store.js";

/** A live PID survives signal zero. Only a birth check can prove it belongs to a later process. */
export function liveWitness(store: Store, run: number, observed: Date, finish: Date): () => void {
  store.recordRunProcess(run, process.pid, observed, false);
  const held = processMayBeAlive(process.pid, false, { observedAt: observed.toISOString(), finishedAt: finish.toISOString() });
  return () => {
    const row = store.handle.prepare("SELECT exited_at FROM run_process WHERE run = ? AND pid = ?").get(run, process.pid);
    expect(row?.["exited_at"]).toBe(held ? null : finish.toISOString());
  };
}
