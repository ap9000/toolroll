/**
 * A claim whose attempt never got going is handed back, whatever stopped it.
 *
 * The pass takes a task (acquireIfReady commits on its own), then writes more before its agent runs: the checkout's
 * row, the attempt's row, its first records. One of those meeting a database another process held used to throw past
 * the claim: the task page said an agent was working on it, nothing ran, and no pass could take the task again until
 * the claim's fifteen minutes ran out.
 *
 * Now what the claim holds and spent is written down as it's taken (Taken), and a pass that throws gives all of it back
 * in one transaction. A database busy before the agent ran is nobody's failure: no launch strike, no start of the day,
 * no sign-in or quota trial. Anything else is a failed launch and backs off like any other (launch-failures.ts), and so
 * is work that couldn't be saved once an agent had run, whatever the reason: each new try runs a paid agent again, so
 * those tries end with a person being asked. Only work that is saved ends that count (operate.ts). Every step is
 * tied to the exact claim, so a task someone else holds by now is never touched. The hand-back can meet the busy
 * database too: it waits off the event loop, and what it still owes is kept beside the connection, paid first by the
 * connection's next pass and tried again in between. A crash before then is covered by the claim's own end.
 */
import { SaveChanged } from "./asked-first.js";
import { attemptStopping, retryWriteOnBusy, STOPPING_HAND_BACK_MS } from "./busy-retry.js";
import { acquireIfReady, finalize, release, taking, type AcquireResult, type NotReady } from "./claim.js";
import { endedLaunches, endingLeases, hostedLeaseHeld, isEngineOwnedHost } from "./host-custody.js";
import { failLaunch } from "./launch-failures.js";
import type { SignInGate } from "./provider-auth.js";
import { isDatabaseBusy, type Store } from "./store.js";
import type { WorktreePool } from "./worktree.js";

/** One claim, and what goes back with it. `run` and `checkout` are filled in as each is opened. */
export type Taken = {
  readonly taskRef: number;
  readonly taskId: string;
  readonly lease: string;
  readonly runner: string;
  readonly incarnation: string | null;
  readonly settleTrial: SignInGate["settle"];
  /** Gives back what the claim spent, inside the transaction that hands it back. */
  readonly refund: (now: Date) => void;
  /** `disposable`: this attempt's alone (a scout's), so it goes too when no agent ran in it. */
  checkout: { path: string; epoch: string | null | undefined; pool: WorktreePool; disposable?: boolean } | null;
  run: number | null;
};

type ClaimOptions = Parameters<typeof acquireIfReady>[3];

/**
 * Reserve one of the day's starts and take the task, together: a claim that isn't granted, or a database that's busy at
 * either step, spends no start.
 */
export function takeTask(
  store: Store,
  task: { taskRef: number; taskId: string; repo: string; runner: string; trial: SignInGate | null },
  options: ClaimOptions,
): { railed: { rail: string; detail: string } } | { claimed: Exclude<AcquireResult | NotReady, { ok: true }> } | { taken: Taken } {
  const day = options.now.toISOString().slice(0, 10);
  const quotaKey = [task.runner, options.provider ?? "claude", options.model ?? "", options.authMode ?? "subscription"] as const;
  const startsToday = () => Number(store.handle.prepare("SELECT reserved_starts AS n FROM mode_rail WHERE repo = ? AND utc_day = ?").get(task.repo, day)?.["n"] ?? 0);
  return taking(store, task.taskRef, options.now, () => {
    const before = startsToday();
    const railed = store.reserveModeRail(task.repo, 1, options.now);
    if (!railed.ok) return { railed };
    const reserved = startsToday() > before;
    const giveStartBack = () => {
      if (reserved) store.handle.prepare("UPDATE mode_rail SET reserved_starts = reserved_starts - 1 WHERE repo = ? AND utc_day = ? AND reserved_starts > 0").run(task.repo, day);
    };
    const quota = store.readQuotaState(quotaKey[0], quotaKey[1], quotaKey[2], options.now, quotaKey[3]);
    const claimed = acquireIfReady(store, task.taskRef, task.runner, options);
    if (!claimed.ok) { giveStartBack(); return { claimed }; }
    // A half-open quota's one probe was used up by this claim (claim.ts): the exact row it wrote is opened again.
    const probe = quota?.state === "half-open" ? store.readQuotaState(quotaKey[0], quotaKey[1], quotaKey[2], options.now, quotaKey[3]) : null;
    const refund = (now: Date) => {
      giveStartBack();
      if (probe?.state === "exhausted") {
        store.handle.prepare("UPDATE quota SET state = 'half-open', reset_at = ? WHERE runner = ? AND provider = ? AND scope = ? AND auth_mode = ? AND credential_fp = '' AND state = 'exhausted' AND reset_at IS ?")
          .run(now.toISOString(), ...quotaKey, probe.resetAt);
      }
      if (!task.trial?.settle) task.trial?.giveBack();
    };
    return { taken: { taskRef: task.taskRef, taskId: task.taskId, lease: claimed.claim.leaseId,
      runner: claimed.claim.runner, incarnation: options.incarnation ?? null, settleTrial: task.trial?.settle ?? null, refund, checkout: null, run: null } };
  });
}

/** A binding outlives its host. Only the recorded proof permits skipping supervision. */
export function hostsQuiet(store: Store, ids: readonly number[]): boolean {
  return ids.every(id => !isEngineOwnedHost(store, id) || store.serviceCursor(`host-quiescent:${id}`) === 1);
}

/** Hand-backs a busy database put off, by claim, kept per connection. */
type Owed = { attempt: () => Promise<boolean>; trying: boolean };
const owed = new WeakMap<object, Map<string, Owed>>();
/** How long an owed hand-back waits before it's tried again without a pass. */
const OWED_RETRY_MS = 1_000;

/**
 * Give one claim back: its checkout, its attempt if one opened, what it spent, then the task. True once there's nothing
 * left to give back, which includes a claim that has ended or moved on; false when the database stayed busy.
 */
async function giveBack(store: Store, taken: Taken, error: unknown, clock: () => Date, budgetMs: number | undefined): Promise<boolean> {
  const ours = () => store.currentLiveLease(taken.taskRef, clock()) === taken.lease &&
    store.handle.prepare("SELECT 1 FROM claim WHERE lease_id=? AND runner=? AND incarnation IS ?")
      .get(taken.lease, taken.runner, taken.incarnation) !== undefined;
  try {
    if (!ours()) return true;
    const ids = taken.run === null ? [] : store.ownedRunsOf(taken.run);
    if (!hostsQuiet(store, ids)) return true;
    // Check occupancy without a writer lock. The transaction checks the exact launches and witnesses again.
    const ended = endedLaunches(store, taken.lease, ids, clock());
    const { checkout } = taken;
    // Looking at the tree takes Git and two more saves. A stopping worker has no time for them, and a host may have left more behind.
    const unseen = attemptStopping(store, taken.run) || ids.some(id => isEngineOwnedHost(store, id));
    if (!unseen && checkout !== null) {
      const row = store.getWorktree(checkout.path);
      if (row !== null && row.releasedAt === null && row.leaseEpoch === checkout.epoch) {
        // A checkout that can't be handed back for any other reason never keeps the task: the next lease inspects it.
        try { await checkout.pool.release(checkout.path, clock(), checkout.epoch, ours); } catch (problem) { if (isDatabaseBusy(problem) || problem instanceof SaveChanged) return false; }
      }
      if (checkout.disposable === true && (taken.run === null || store.getRun(taken.run)?.providerStartedAt === null)) {
        try { await checkout.pool.discard(checkout.path, clock()); } catch { /* storage cleanup removes it later */ }
      }
    }
    const save = (now: Date) => {
      if (!ours()) return;
      if (taken.run !== null) {
        const current = store.ownedRunsOf(taken.run);
        if (!hostsQuiet(store, current) || current.some(id => !ended.has(id))) return;
      }
      if (hostedLeaseHeld(store, taken.lease, now, ended)) return;
      // As in startup recovery, preserve the tree unverified. A separate pool release could outlive our claim.
      if (unseen && checkout !== null) {
        const tree = store.getWorktree(checkout.path);
        if (tree && tree.releasedAt === null) {
          if (tree.taskRef !== taken.taskRef || tree.runner !== taken.runner || tree.leaseEpoch !== checkout.epoch) return;
          const released = store.handle.prepare("UPDATE worktree SET released_at=?, verified=0 WHERE path=?").run(now.toISOString(), checkout.path);
          if (!released.changes) throw Error("The checkout could not be released");
        }
      }
      const run = taken.run === null ? null : store.getRun(taken.run);
      const busy = isDatabaseBusy(error);
      const why = error instanceof Error ? error.message : String(error);
      // What an agent used stays spent. A committee's plan has none of its own: its members' runs do.
      const agentRan = run !== null && store.ownedRunsOf(run.id).some(id => store.getRun(id)?.providerStartedAt != null);

      const back = () => {
        if (run !== null && run.outcome === null) finalize(store, taken.lease, { kind: "hand-back", runId: run.id, taskId: taken.taskId, message: "", now });
        else release(store, taken.lease, now);
      };
      // A person's stop ends the attempt as theirs: it's no failure of the task's.
      if (((busy || error instanceof SaveChanged) && !agentRan) || (run !== null && store.applicableStopFor(run.id) !== null)) back();
      else failLaunch(store, { taskRef: taken.taskRef, taskId: taken.taskId, reason: agentRan ? "unsaved" : "error", message: agentRan && busy ? "its database stayed busy" : why, lease: taken.lease }, back, now);
      if (!agentRan) {
        taken.refund(now);
        taken.settleTrial?.(taken.run, now);
      }
    };
    const finish = () => {
      const now = clock();
      return endingLeases(store, () => [taken.lease], now, () => store.settling(now, () => save(now), { ending: taken.run ?? undefined }));
    };
    // The save already used its stop allowance: only a short one is left.
    const budget = attemptStopping(store, taken.run) ? STOPPING_HAND_BACK_MS : budgetMs;
    const given = await retryWriteOnBusy(store, finish, budget === undefined ? {} : { budgetMs: budget });
    return given.ok;
  } catch (problem) {
    return !(problem instanceof SaveChanged || isDatabaseBusy(problem));
  }
}

/** Hand a claim back after its pass threw `error`. Until it's done it's owed: by this connection's next pass, or sooner. */
export async function handBack(store: Store, taken: Taken, error: unknown, clock: () => Date, options: { budgetMs?: number } = {}): Promise<void> {
  const attempt = () => giveBack(store, taken, error, clock, options.budgetMs);
  if (await attempt() || store.isClosed || attemptStopping(store, taken.run)) return;
  const db = store.raw() as { isOpen?: boolean };
  const mine = owed.get(db) ?? new Map<string, Owed>();
  owed.set(db, mine);
  mine.set(taken.lease, { attempt, trying: false });
  const again = (): void => {
    setTimeout(() => {
      if (!mine.has(taken.lease) || db.isOpen === false) return;
      void settleOwedHandBacks(store).finally(again);
    }, OWED_RETRY_MS).unref();
  };
  again();
}

/** Pay what earlier passes on this connection still owe, before anything new is taken. */
export async function settleOwedHandBacks(store: Store): Promise<void> {
  const mine = owed.get(store.raw() as object);
  if (mine === undefined) return;
  for (const [lease, one] of [...mine]) {
    // Two passes never hand the same claim back at once.
    if (one.trying) continue;
    one.trying = true;
    try { if (await one.attempt()) mine.delete(lease); } finally { one.trying = false; }
  }
}
