import { askingFirst } from "./asked-first.js";
import { watchCheck } from "./check-display.js";
import { createHash } from "node:crypto";
import { retryWriteOnBusy, saveAttempt } from "./busy-retry.js";
import { canonicalJson } from "./canonical-json.js";
import { endingLeases, hostIdentityKey, isEngineOwnedHost, reserveHostedLaunch } from "./host-custody.js";
import { askAboutRunOccupancy } from "./run-host.js";
import type { RunHostEvent, RunHostRecord } from "./run-host.js";
import type { ObservedProcess, ProcessObservationFailure } from "./process-tree.js";
import { isDatabaseBusy, type Store } from "./store.js";
import type { ExecResult, RunOptions } from "./exec.js";
import { readActiveUpdateJournal, WORKER_ADOPTION_BOOT } from "./update-primitives.js";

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
    const execute = options.onStdout && options.onStderr && options.env?.["TOOLROLL_TASK_BASE"] !== undefined
      ? watchCheck(store, runId, clock, runner) : runner;
    const result = await execute(file, args, {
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
    await saveAttempt(store, runId, "how a process of it ended", clock, gone => {
      for (const witness of witnesses) store.finishUnspawnedProcess(witness, clock());
      store.saveRunProcessExits(runId, gone, clock());
    }, () => store.goneRunProcesses(runId, clock()));
    return result;
  };
}

/** Only raised after a gated child exited and its custody cleanup committed. */
export class AbortedHostLaunch extends Error {
  constructor(readonly runId: number, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

export type HostWitnessLaunch<T extends { pid: number; started: string; releaseGate: () => void; abortGate: () => void | Promise<boolean> }> = {
  witness: number;
  spawned: T;
};

/**
 * Reserve a run_process witness, launch a detached run-host behind its start gate, record the host's pid and
 * run-host metadata durably, and ONLY THEN open the gate so the host starts the agent. Mirrors runner-process.ts:
 * identity is recorded before any token or work starts, and any failure before release aborts the gate and settles
 * the unspawned witness.
 *
 * `stampStart` writes the run's start in the reservation's own transaction, so a run is never stamped as started by a
 * launch that got no further than the lock: a busy database then costs one try, not "the agent ran".
 */
export async function launchWitnessedRunHost<T extends { pid: number; started: string; releaseGate: () => void; abortGate: () => void | Promise<boolean> }>(
  store: Store,
  runId: number,
  clock: () => Date,
  spawnHost: () => T,
  beforeRelease: (spawned: T) => void | Promise<void>,
  afterAbortedExit?: () => void,
  stampStart?: () => void,
): Promise<HostWitnessLaunch<T>> {
  store.knowThisMachine();
  // An earlier launch of this run or lease has to be done with; what still uses its folder is asked before the save.
  const now = clock();
  const { previousReserved, unstamped, witness } = endingLeases(store, () => {
    const run = store.getRun(runId);
    // A quiet launch is no longer in the lease survey, but a restart still checks its folder.
    if (store.serviceCursor(`host-reserved:${runId}`) !== 0) askAboutRunOccupancy(store, runId, now);
    return run === null ? [] : [run.leaseId];
  }, now, () => store.transact(() => {
    const before = { previousReserved: store.serviceCursor(`host-reserved:${runId}`), unstamped: store.getRun(runId)?.providerStartedAt === null };
    stampStart?.();
    return { ...before, witness: reserveHostedLaunch(store, runId, clock()) };
  }));
  let spawned: T | null = null;
  let releasing = false;
  try {
    spawned = spawnHost();
    store.recordRunProcess(runId, spawned.pid, clock(), true, witness);
    await beforeRelease(spawned);
    releasing = true;
    spawned.releaseGate();
    return { witness, spawned };
  } catch (error) {
    if (spawned !== null) {
      if (await spawned.abortGate() === true && await settled(store, gone => {
        afterAbortedExit?.();
        store.setServiceCursor(`host-reserved:${runId}`, 0, clock());
        // A child whose pid was never recorded has a witness no process look can settle. It has exited, so it's settled here.
        store.finishUnspawnedProcess(witness, clock());
        store.saveRunProcessExits(runId, gone, clock());
      }, () => store.goneRunProcesses(runId, clock())) && !releasing) throw new AbortedHostLaunch(runId, error);
    } else {
      const gatedAbort = (error as { abortGate?: () => Promise<boolean> } | null)?.abortGate;
      const release = () => {
        store.setServiceCursor(`host-reserved:${runId}`, previousReserved, clock());
        store.finishUnspawnedProcess(witness, clock());
        // Nothing of this launch ran: the start it stamped goes too.
        if (unstamped && stampStart !== undefined) store.withdrawProviderStart(runId);
      };
      if (typeof gatedAbort === "function") {
        // The gated child started, but identity probing failed before the gate opened. Wait for the
        // unreaped child to exit via waitpid before releasing the reservation so no live host escapes.
        if (await gatedAbort() === true && await settled(store, release, () => undefined)) throw new AbortedHostLaunch(runId, error);
      } else if (!(error as { hostSpawnAttempted?: boolean } | null)?.hostSpawnAttempted) {
        await settled(store, release, () => undefined);
      }
    }
    throw error;
  }
}

/** Save that a launch is over, once nothing of it is alive. Another process's lock is waited for, off the event loop,
 * unless Toolroll is stopping. `ask` looks at its processes before each try, never under the lock. False: it couldn't be
 * saved, so the reservation stays for recovery, and the caller's own error is the one that's told. */
async function settled<A>(store: Store, write: (asked: A) => void, ask: () => A): Promise<boolean> {
  const save = () => {
    const asked = ask();
    store.transact(() => write(asked));
  };
  try { save(); return true; } catch (error) { if (!isDatabaseBusy(error)) return false; }
  return retryWriteOnBusy(store, save, { shouldStop: () => store.workerShutdown !== undefined }).then(one => one.ok, () => false);
}

export type CustodyLaunchIdentity = {
  runId: number;
  pid: number;
  started: string;
  specDigest: string;
};

/** Stable per-launch cursor key for custody replay deduplication in `service_cursor`. */
function runHostCustodyLaunchKey(launch: CustodyLaunchIdentity): string {
  const digest = hostIdentityKey(launch);
  return `run-host-custody:${launch.runId}:${digest}`;
}

/** The event cursor and its effects must still commit together. The first machine lookup, like exit evidence, can start a program. */
function saveHostEvent(store: Store, runId: number, event: RunHostEvent, clock: () => Date, through: () => number, save: () => void): void {
  askingFirst(store.handle, () => {
    switch (event.kind) {
      case "spawn-reserved": case "agent-spawned": case "descendant": case "container": case "unknown-process":
        if (event.seq > through()) store.knowThisMachine();
        break;
      case "descendant-exit":
        if (event.seq > through()) store.goneRunProcesses(runId, clock(), { pid: event.pid, group: event.group });
        break;
    }
  }, () => store.transact(save));
}

/** Wire engine-owned run-host events idempotently into the store's process-custody ledger (`run_process`), keyed by launch and event sequence. */
export function runHostCustodyCallbacks(
  store: Store,
  runId: number,
  clock: () => Date,
  launch?: CustodyLaunchIdentity,
) {
  const launchKey = launch === undefined ? undefined : runHostCustodyLaunchKey(launch);
  const replayOf = (seq?: number) =>
    launchKey !== undefined && typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 1
      ? { launchKey, eventSeq: seq }
      : undefined;
  const prefixKey = launch === undefined ? null : `host-prefix:${runId}:${hostIdentityKey(launch)}`;
  const verifyBinding = () => {
    if (!launch) throw Error("Missing custody launch identity");
    const row = store.handle.prepare("SELECT value FROM housekeeping_cursor WHERE key=?").get(`run_launch:${runId}`);
    if (!row) throw Error("Custody launch binding missing for engine-owned launch");
    type SavedBinding = { phase?: unknown; pid?: unknown; started?: unknown; specDigest?: unknown };
    let bound: SavedBinding | null = null;
    try { bound = JSON.parse(String(row.value)) as SavedBinding; } catch { bound = null; }
    if (bound?.phase !== "host-launch-started" || bound.pid !== launch.pid
        || bound.started !== launch.started || bound.specDigest !== launch.specDigest)
      throw Error("Custody launch binding changed");
  };
  const sealTerminal = (last: number, kind: "run_host.exited" | "run_host.crashed") => store.transact(() => {
    if (!launch || !prefixKey || last < 1 || store.serviceCursor(prefixKey) !== last)
      throw Error("Incomplete custody prefix or missing exit event");
    if (kind === "run_host.exited" && store.serviceCursor(`${prefixKey}:exit`) !== last)
      throw Error("Incomplete custody prefix or missing exit event");
    verifyBinding();
    const digest = hostIdentityKey(launch);
    const cursor = store.handle.prepare("SELECT value FROM housekeeping_cursor WHERE key = ?").get(`run_host_cursor:${runId}:${digest}`);
    if (!cursor) throw Error("Host exit has no complete terminal seal");
    const seal = JSON.parse(String(cursor.value ?? null));
    if (!seal?.terminal || seal.hostSeq !== last || !store.handle.prepare("SELECT 1 FROM engine_event WHERE seq = ? AND run_id = ? AND kind = ?").get(seal.engineEventSeq ?? -1, runId, kind) || seal.eventGap != null)
      throw Error("Host exit has no complete terminal seal");
    store.setServiceCursor(`host-sealed:${runId}:${digest}`, last, clock());
  });
  const appliedThrough = () => prefixKey === null ? 0 : store.serviceCursor(prefixKey);
  return {
    appliedThrough,
    applyEvent: (event: RunHostEvent, apply: () => void) => saveHostEvent(store, runId, event, clock, appliedThrough, () => {
      if (prefixKey === null) throw Error("Missing custody launch identity");
      verifyBinding();
      const prefix = store.serviceCursor(prefixKey);
      const key = `${prefixKey}:${event.seq}`;
      const digest = createHash("sha256").update(canonicalJson(event)).digest("hex");
      if (event.seq <= prefix) {
        if (store.handle.prepare("SELECT value FROM housekeeping_cursor WHERE key = ?").get(key)?.value !== digest)
          throw Error("Conflicting custody event");
        return;
      }
      if (event.seq !== prefix + 1) throw Error("Incomplete custody prefix");
      if (store.serviceCursor(`${prefixKey}:exit`)) throw Error("Event follows the host exit");
      if (event.kind === "exited") store.setServiceCursor(`${prefixKey}:exit`, event.seq, clock());
      apply();
      saveReplayedSession(store, runId, event);
      store.handle.prepare("INSERT INTO housekeeping_cursor(key,value,updated_at) VALUES(?,?,?)").run(key, digest, clock().toISOString());
      store.setServiceCursor(prefixKey, event.seq, clock());
    }),
    sealExit: (last: number) => sealTerminal(last, "run_host.exited"),
    sealCrash: (last: number) => sealTerminal(last, "run_host.crashed"),
    onSpawnReserved: (group: boolean, seq?: number) => {
      store.reserveRunHostSpawnIfAbsent(runId, clock(), group, replayOf(seq));
    },
    onSpawnFailed: (seq?: number) => {
      store.finishUnspawnedRunHostSpawnIfUnapplied(runId, clock(), replayOf(seq));
    },
    onAgentSpawn: (pid: number, group: boolean, seq?: number) => {
      store.recordRunHostAgentSpawnIfAbsent(runId, pid, clock(), group, replayOf(seq));
    },
    onDescendant: (pid: number, group: boolean, seq?: number) => {
      store.recordRunProcessIfAbsent(runId, pid, clock(), group, replayOf(seq));
    },
    onDescendantExit: (pid: number, group: boolean, seq?: number) => {
      store.recordRunProcessExitIfUnapplied(runId, pid, clock(), group, replayOf(seq));
    },
    onContainer: (info: { backend: string; id: string; identity: string | null }, seq?: number) => {
      store.recordRunContainerIfAbsent(runId, info.backend, info.id, info.identity ?? undefined, clock(), replayOf(seq));
    },
    onContainerEmpty: (info: { backend: string; id: string; identity: string | null }, seq?: number) => {
      store.markRunContainerEmptyForEvent(runId, info, clock(), replayOf(seq));
    },
    onUnknown: (seq?: number) => {
      store.reserveUnknownRunProcessIfAbsent(runId, clock(), replayOf(seq));
    },
  };
}

/** Legacy (pre-engine) run-host custody callbacks: advances a per-launch legacy seq cursor atomically with each
 * unseen event above `record.lastSeq`, without ever replaying pre-Slice-2 events or touching engine tables. */
export function legacyRunHostCustodyCallbacks(
  store: Store,
  runId: number,
  clock: () => Date,
  launch: CustodyLaunchIdentity,
  initialCursor: number,
) {
  const cursorKey = `legacy-host-seq:${runId}:${hostIdentityKey(launch)}`;
  const appliedThrough = () => Math.max(initialCursor, store.serviceCursor(cursorKey));
  return {
    appliedThrough,
    applyLegacyEvent: (event: RunHostEvent, apply: () => void) => saveHostEvent(store, runId, event, clock, appliedThrough, () => {
      const current = appliedThrough();
      if (event.seq <= current) return;
      apply();
      saveReplayedSession(store, runId, event);
      store.setServiceCursor(cursorKey, event.seq, clock());
    }),
    onAgentSpawn: (pid: number, group: boolean) => {
      store.recordRunProcess(runId, pid, clock(), group);
    },
    onDescendant: (pid: number, group: boolean) => {
      store.recordRunProcess(runId, pid, clock(), group);
    },
    onDescendantExit: (pid: number, group: boolean) => {
      store.recordRunProcessExits(runId, clock(), { pid, group });
    },
    onContainer: (info: { backend: string; id: string; identity: string | null }) => {
      const witness = store.reserveRunProcess(runId, clock(), true);
      store.recordRunContainer(witness, info.backend, info.id, info.identity ?? undefined);
    },
    onContainerEmpty: (info?: { backend: string; id: string; identity: string | null }) => {
      store.markRunContainerEmptyForEvent(runId, info, clock());
    },
    onUnknown: () => {
      store.reserveRunProcess(runId, clock(), true);
    },
  };
}

/**
 * Confirm durable custody handoff for a pre-engine legacy run host before detaching `tailLegacyRunHost`.
 * Never detaches on `shouldHandoff` alone: requires an open non-engine run matching `record.leaseId` and an
 * active update journal with `handoff: true` where either:
 *   1) a successor worker has already recorded `host-accepted:<journal>:<launch>` with `claimed: true`,
 *      `supervised: true`, matching `lease`, and a different adoption boot; OR
 *   2) the updater is stopping the worker for switch/rollback (`backing-up`, `switching`, or `rolling-back`)
 *      with this exact legacy launch recorded in `journal.custody` and matching this database's
 *      `workspace_identity`, in which case we atomically advance `legacy-host-seq` and persist
 *      `legacy-host-handoff:<runId>:<launch>` before detaching.
 */
export function confirmLegacyHandoff(
  store: Store,
  stateDir: string,
  record: Pick<RunHostRecord, "runId" | "pid" | "started" | "specDigest" | "leaseId">,
  lastSeq: number,
  now: Date,
): boolean {
  const journal = readActiveUpdateJournal(stateDir);
  if (journal === null || journal.handoff !== true) return false;
  const launch = hostIdentityKey(record);
  const cursorKey = `legacy-host-seq:${record.runId}:${launch}`;
  const handoffKey = `legacy-host-handoff:${record.runId}:${launch}`;
  const receiptKey = `host-accepted:${journal.id}:${launch}`;
  return store.transact(() => {
    const run = store.handle.prepare("SELECT outcome, lease_id FROM run WHERE id = ?").get(record.runId) as { outcome: string | null; lease_id: string } | undefined;
    if (!run || run.outcome !== null || run.lease_id !== record.leaseId) return false;
    if (isEngineOwnedHost(store, record.runId)) return false;

    const currentCursor = store.serviceCursor(cursorKey);
    const nextSeq = Math.max(currentCursor, lastSeq);

    // 1) Successor has already accepted custody (claimed + actively supervised) from another boot.
    const receipt = store.handle.prepare("SELECT value FROM housekeeping_cursor WHERE key = ?").get(receiptKey) as { value?: unknown } | undefined;
    if (receipt !== undefined && typeof receipt.value === "string") {
      try {
        const parsed = JSON.parse(receipt.value) as {
          lease?: unknown;
          boot?: unknown;
          claimed?: unknown;
          supervised?: unknown;
        };
        if (parsed.lease === record.leaseId
            && parsed.claimed === true
            && parsed.supervised === true
            && typeof parsed.boot === "string"
            && parsed.boot !== ""
            && parsed.boot !== WORKER_ADOPTION_BOOT) {
          if (nextSeq > currentCursor) store.setServiceCursor(cursorKey, nextSeq, now);
          return true;
        }
      } catch { /* ignore malformed receipt */ }
    }

    // 2) Stop-before-start updater handoff: the updater has already durably captured this exact legacy launch
    //    in `journal.custody` for this database before stopping the old worker.
    if (journal.phase !== "backing-up" && journal.phase !== "switching" && journal.phase !== "rolling-back") {
      return false;
    }
    const obligation = journal.custody?.find(o =>
      o.legacy === true && o.runId === record.runId && o.launch === launch && o.lease === record.leaseId);
    if (!obligation) return false;
    const identity = store.handle.prepare("SELECT workspace_id, recovery_generation FROM workspace_identity WHERE singleton = 1")
      .get() as { workspace_id?: unknown; recovery_generation?: unknown } | undefined;
    if (!identity || identity.workspace_id !== obligation.workspace || identity.recovery_generation !== obligation.databaseGeneration) {
      return false;
    }
    if (nextSeq > currentCursor) store.setServiceCursor(cursorKey, nextSeq, now);
    store.handle.prepare(
      "INSERT INTO housekeeping_cursor(key, value, updated_at) VALUES(?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    ).run(
      handoffKey,
      JSON.stringify({ journalId: journal.id, lease: record.leaseId, lastSeq: nextSeq, boot: WORKER_ADOPTION_BOOT }),
      now.toISOString(),
    );
    return true;
  });
}

/** Crash and update replay can consume the session event without an invocation listener.
 * Never advance either cursor past the first identity without saving it in that same transaction. */
function saveReplayedSession(store: Store, runId: number, event: RunHostEvent): void {
  if (event.kind !== "session" || typeof event.sessionId !== "string" || !event.sessionId.trim()) return;
  const run = store.getRun(runId);
  if (run && run.sessionId === null && (run.role === "builder" || run.role === "planner")) {
    store.stampRun(runId, { sessionId: event.sessionId.trim() });
  }
}
