/**
 * Tasks whose landed branch the worker's control loop is deleting right now (landed-cleanup.ts deleteBranchHere): a
 * claim of one of them is refused as held (claim.ts acquire, acquireForCheck) until the deletion's last looks and the
 * deletion itself are done. Set and cleared on the one thread that also takes claims, so no claim of this process lands
 * between the looks and the deletion. In memory only: it guards a step that takes milliseconds.
 */
const held = new Map<number, number>();

/** Hold these tasks for the deletion; the return value lets them go. */
export function holdLanding(refs: Iterable<number>): () => void {
  const taken = [...new Set(refs)];
  for (const ref of taken) held.set(ref, (held.get(ref) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const ref of taken) { const left = (held.get(ref) ?? 1) - 1; if (left <= 0) held.delete(ref); else held.set(ref, left); }
  };
}

/** Whether a deletion holds this task now. */
export function landingHeld(ref: number): boolean { return held.has(ref); }
