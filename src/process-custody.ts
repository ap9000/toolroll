import type { ObservedProcess, ProcessObservationFailure } from "./process-tree.js";
import type { Store } from "./store.js";
import type { ExecResult, RunOptions } from "./exec.js";

/** Existing append-only ledger; a diagnostic is not exit evidence. */
function recordProcessObservationFailure(store: Store, runId: number, now: Date, failure: ProcessObservationFailure): void {
  const run = store.getRun(runId);
  const ref = run === null ? null : store.refById(run.taskRef);
  store.recordAction({ at: now.toISOString(), actor: run?.runner ?? "system", repo: ref?.repo ?? null,
    taskId: ref?.externalId ?? null, runId, action: "process observation failed", source: "work",
    outcome: JSON.stringify(failure) });
}

/** Preserve observed IDs through the existing serialized write boundary. This
 * writes process facts only; it does not declare exit or replay observers. */
export function preserveObservedProcesses(store: Store, runId: number, now: Date, rows: readonly ObservedProcess[]): boolean {
  const first = rows[0];
  if (!first) return false;
  // Reserve BEFORE waiting for the batch transaction. A crash/rollback leaves
  // this new guard intact; no old unknown witness is reused or cleared.
  const witness = store.reserveRunProcess(runId, now, first.group);
  store.transact(() => {
    store.recordRunProcess(runId, first.pid, now, first.group, witness);
    for (const row of rows.slice(1)) store.recordRunProcess(runId, row.pid, now, row.group);
  });
  return true;
}

type Runner = (file: string, args: readonly string[], options?: RunOptions) => Promise<ExecResult>;

/** Reserve each spawn before the OS call. A crash before its PID is recorded
 * leaves an explicit unknown, even if earlier setup/check processes exited.
 * Only the returning transport can certify that its reserved spawn made no child.
 * Retained PIDs are read-only witnesses, never authority to signal a process.
 * A native OS object (v53) rides the same witness: named at the spawn, and
 * marked empty only when the OS proved it so — never on a transport exit. */
export function witnessedRunner(store: Store, runId: number, clock: () => Date, runner: Runner): Runner {
  return async (file, args, options = {}) => {
    const witnesses: number[] = [];
    let unknown = false;
    let native = false;
    const result = await runner(file, args, {
      ...options,
      onDescendant: (pid, group) => {
        store.recordRunProcess(runId, pid, clock(), group);
        options.onDescendant?.(pid, group);
      },
      // External custody callbacks retain the conservative failure path;
      // replaying them could repeat non-idempotent side effects.
      onDescendantWriteFailure: rows => options.onDescendant === undefined
        && preserveObservedProcesses(store, runId, clock(), rows),
      onDescendantExit: (pid, group) => {
        store.recordRunProcessExits(runId, clock(), { pid, group });
        options.onDescendantExit?.(pid, group);
      },
      onObservationFailure: failure => {
        recordProcessObservationFailure(store, runId, clock(), failure);
        options.onObservationFailure?.(failure);
      },
      onUnknown: () => {
        if (!native && !unknown) { store.reserveRunProcess(runId, clock(), true); unknown = true; }
        options.onUnknown?.();
      },
      beforeSpawn: () => {
        if (options.beforeSpawn?.() === false) return false;
        native = false;
        witnesses.push(store.reserveRunProcess(runId, clock(), options.processGroup === true));
        return true;
      },
      onSpawn: pid => {
        store.recordRunProcess(runId, pid, clock(), options.processGroup === true, witnesses.at(-1));
        options.onSpawn?.(pid);
      },
      // The spawn made no process (ENOENT, EAGAIN, a throw): its reservation
      // settles as never started now, not only if the transport returns.
      onSpawnFailed: () => {
        const witness = witnesses.at(-1);
        if (witness !== undefined) store.finishUnspawnedProcess(witness, clock());
        options.onSpawnFailed?.();
      },
      onContainer: info => {
        native = true;
        const witness = witnesses.at(-1);
        if (witness !== undefined) store.recordRunContainer(witness, info.backend, info.id, info.identity);
        options.onContainer?.(info);
      },
      onContainerEmpty: () => {
        const witness = witnesses.at(-1);
        if (witness !== undefined) store.markRunContainerEmpty(witness, clock());
        options.onContainerEmpty?.();
      },
    });
    for (const witness of witnesses) store.finishUnspawnedProcess(witness, clock());
    store.recordRunProcessExits(runId, clock());
    return result;
  };
}
