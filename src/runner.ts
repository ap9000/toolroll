/**
 * A machine that may be given work.
 *
 * Auth is here from the first commit, and that is a deliberate ordering rather
 * than diligence for its own sake. A control plane that dispatches work to
 * unauthenticated runners for six months grows six months of code that assumes
 * the caller is whoever it says it is, and retrofitting identity into that is
 * how the retrofit gets a hole in it. It costs almost nothing to do now.
 *
 * **The token is never stored.** Registration mints one, prints it once, and
 * keeps only a hash. There is no command that recovers it, because a control
 * plane able to hand back a runner's credential is one whose database is worth
 * stealing — and because the same rule governs secrets everywhere else in this
 * design: the control plane holds metadata, the runner holds values.
 *
 * Liveness is separate from a lease expiring, and the distinction matters at
 * 3am. A lease expires because time passed; a runner is dead because it
 * stopped saying otherwise. Reaping on the first tells you a task is free
 * again. Reaping on the second tells you a *machine* is gone, and everything
 * it was holding — claims and worktrees alike — needs recovering together.
 */

import { mintSecret } from "./secret-mint.js";
import { isAcpProvider, type AcpProviderId } from "./acp-agents.js";
import { piSignIns } from "./pi-build.js";
import { verifyLaunch } from "./acp-attest.js";
import { lstatSync } from "node:fs";
import { runnerProcessFile } from "./runner-process.js";
import { answerTo, SaveChanged } from "./asked-first.js";
import { endingLeases } from "./host-custody.js";
import type { AcpAttestation } from "./store.js";
import { inspectionWords, resolveAcpAgentForRunner } from "./acp-inspect.js";
import { createHash, timingSafeEqual } from "node:crypto";
import { dirname, resolve } from "node:path";
import { canonicalProject } from "./project.js";
import { lifecycleOf, reportLifecycle, reviveWatchLease, watchLeaseRow, type Run, type Store, type Mutation } from "./store.js";
import { ALL_CREDENTIAL_ENV, PROVIDER_IDS, inspectionOf, type ProviderId } from "./provider.js";
import { attestationOf, unattestedWords, versionInRange } from "./attest.js";
import { IDENTITY_FAILED_PROBE, LOGIN_PROBE, PATH_PROBE, type ReadinessObservation } from "./phase-routing.js";
import { homedir, hostname } from "node:os";
import { readAuthMode, type AuthMode } from "./keys.js";
import { signInFacts } from "./provider-connection.js";
import { updateAdmissionPaused } from "./update-gate.js";

/** A runner's repo binding, in the same canonical form task filing uses —
 * the claim gate compares these by equality, so both sides must resolve
 * through one convention (MCP gateway spec v6, the runner tuple). */
export function canonicalRepos(repos: readonly string[]): string[] {
  return repos.map(repo => canonicalProject(repo) ?? resolve(repo));
}

export type Runner = {
  name: string;
  host: string;
  /** How many tasks it will hold at once. */
  capacity: number;
  repos: string[];
  /** Saved repos whose checkout has not been verified yet: adoption-only, never claim authority. */
  deferredRepos?: string[];
  agents: string[];
  registeredAt: string;
  heartbeatAt: string;
  retiredAt: string | null;
  /** The queue column's theme note (v19) — operator prose, display only. */
  queueNote?: string | null;
};

export type Registration = {
  runner: Runner;
  token: string;
  /** What the previous holder of this name was still holding, taken back. */
  reclaimed: Reclaim | null;
};

export type AuthResult =
  | { ok: true; runner: Runner }
  | { ok: false; reason: "unknown" | "bad-token" | "retired" | "expired" };

/** v101: a runner's token lasts a year from its registration; registering again (every start does) renews it. */
export const RUNNER_TOKEN_MS = 365 * 86_400_000;

/**
 * How long a runner may go quiet before it is presumed gone.
 *
 * Four heartbeats (RUNNER_HEARTBEAT_MS): one slow check-in never declares a busy
 * machine dead, and a machine that really is gone holds its name for a minute,
 * not three (docs/plans/actors-lessons.md). A clean stop doesn't wait even that
 * long: a draining or stopped holder never blocks the next start
 * (registerRunnerIfIdle).
 */
export const DEFAULT_LIVENESS_MS = 60_000;
/** How often a live runner says so: `up`'s runner heartbeat and every watch lease renewal. */
export const RUNNER_HEARTBEAT_MS = 15_000;
/** The longest a watch lease may be taken or renewed for (durable-actors' MAX_HOST_LEASE_DURATION_MS): a crashed
 * holder's projects are free within a minute. The store clamps every ttl to it. */
export { MAX_WATCH_LEASE_MS } from "./store.js";

export type RegisterOptions = {
  name: string;
  host: string;
  capacity?: number;
  repos?: readonly string[];
  agents?: readonly string[];
  now: Date;
  /** Injected so a test can assert on a token it chose. */
  newToken?: () => string;
  mutation?: Mutation;
};

export function register(store: Store, options: RegisterOptions): Registration {
  return registerWithDeferredRepos(store, options, []);
}

function registerWithDeferredRepos(store: Store, options: RegisterOptions, deferredRepos: readonly string[]): Registration {
  const {
    name,
    host,
    capacity = 1,
    repos = [],
    agents = [],
    now,
    newToken = mintToken,
    mutation = {},
  } = options;

  const token = newToken();

  /**
   * Anything the previous holder of this name still had is taken back first.
   *
   * Registering under a name is a new process saying it exists; whatever the
   * last one was holding, it is not holding now. Skipping this is worse than
   * it sounds: the fresh `heartbeat_at` makes the old identity look alive
   * again, so the reaper walks straight past its abandoned claims and
   * worktrees and they are stranded for good.
   */
  const previous = store.getRunner(name);
  const reclaimed: Reclaim | null =
    previous === null
      ? null
      : {
          runner: name,
          claims: store.releaseClaimsOf(name, now),
          worktrees: store.releaseWorktreesOf(name, now),
        };

  const verifiedRepos = [...new Set(canonicalRepos(repos))];
  const verifiedSet = new Set(verifiedRepos);
  const deferredOnly = [...new Set(deferredRepos.filter(repo => repo !== "" && !verifiedSet.has(repo)))];
  const proposed: Runner = {
    name,
    host,
    capacity,
    repos: verifiedRepos,
    ...(deferredOnly.length > 0 ? { deferredRepos: deferredOnly } : {}),
    agents: [...agents],
    registeredAt: now.toISOString(),
    heartbeatAt: now.toISOString(),
    retiredAt: null,
  };

  // The store assigns the incarnation while holding its write transaction.
  // Doing it from the `previous` snapshot above is racy: two registrars can
  // read the same predecessor and otherwise mint the same generation.
  const runner = store.saveRunner(proposed, hashToken(token), mutation);
  // v137: this registration is started; its lifecycle row is bound to it by registered_at, so an earlier holder's
  // drain or stop never describes it.
  reportLifecycle(store, workerComponent(name), "started", runner.registeredAt, now);
  return {
    runner,
    token,
    reclaimed:
      reclaimed !== null && (reclaimed.claims.length > 0 || reclaimed.worktrees.length > 0)
        ? reclaimed
        : null,
  };
}

/**
 * Whether this caller is who it says it is.
 *
 * Compared in constant time. The comparison is between hashes rather than
 * secrets, so the practical risk is slight — but a timing-variable equality on
 * a credential path is the kind of thing that gets copied into somewhere it
 * matters, and there is no reason to leave the example lying around.
 */
export function authenticate(store: Store, name: string, token: string): AuthResult {
  const found = store.getRunner(name);
  if (found === null) return { ok: false, reason: "unknown" };
  if (found.runner.retiredAt !== null) return { ok: false, reason: "retired" };
  if (Date.now() - Date.parse(found.runner.registeredAt) > RUNNER_TOKEN_MS) return { ok: false, reason: "expired" };

  return sameDigest(found.credentialHash, hashToken(token))
    ? { ok: true, runner: found.runner }
    : { ok: false, reason: "bad-token" };
}

/**
 * "I am still here." Authenticated AND ATOMIC (arc 2 findings 25/33): the
 * hash is verified and the heartbeat stamped in one write transaction, so
 * a takeover that rotates the credential between the check and the touch
 * cannot receive a stale incarnation's pulse — after rotation commits, the
 * very next heartbeat refuses, and the caller must treat that as fatal.
 */
export function heartbeat(store: Store, name: string, token: string, now: Date): AuthResult {
  return store.transact(() => {
    const auth = authenticate(store, name, token);
    if (!auth.ok) return auth;
    store.touchRunner(name, now);
    return { ok: true, runner: { ...auth.runner, heartbeatAt: now.toISOString() } };
  });
}

/**
 * Extend a live runner's project binding using that runner's own credential.
 *
 * `up` owns both the credential and the registry watcher, so a project the
 * operator admitted through its console can join without a second operator
 * ceremony or a restart. Authentication and the additive write share one
 * transaction: a replaced process cannot widen its successor's binding.
 */
export function addRunnerReposAuthed(
  store: Store,
  args: { name: string; token: string; repos: readonly string[] },
  now: Date,
): AuthResult {
  return store.transact(() => {
    const auth = authenticate(store, args.name, args.token);
    if (!auth.ok) return auth;
    const added = canonicalRepos(args.repos);
    const repos = [...new Set([...auth.runner.repos, ...added])].sort();
    const promoted = new Set([...repos, ...args.repos]);
    const nextDeferred = (auth.runner.deferredRepos ?? []).filter(one => !promoted.has(one));
    const bound = store.bindRunnerRepos(args.name, repos, now, nextDeferred);
    if (!bound.ok) return { ok: false as const, reason: bound.reason };
    store.touchRunner(args.name, now);
    const { deferredRepos: _oldDeferred, ...rest } = auth.runner;
    return {
      ok: true as const,
      runner: {
        ...rest,
        repos: bound.repos,
        ...(bound.deferredRepos.length > 0 ? { deferredRepos: bound.deferredRepos } : {}),
        heartbeatAt: now.toISOString(),
      },
    };
  });
}

/**
 * Narrow a live runner's binding when a project is removed, under the same
 * credential and transaction as addRunnerReposAuthed. `up` calls it only
 * after that project's watch has stopped admitting work.
 */
export function removeRunnerRepoAuthed(
  store: Store,
  args: { name: string; token: string; repo: string },
  now: Date,
): AuthResult {
  return store.transact(() => {
    const auth = authenticate(store, args.name, args.token);
    if (!auth.ok) return auth;
    const nextRepos = auth.runner.repos.filter(one => one !== args.repo);
    const nextDeferred = (auth.runner.deferredRepos ?? []).filter(one => one !== args.repo);
    const bound = store.bindRunnerRepos(args.name, nextRepos, now, nextDeferred);
    if (!bound.ok) return { ok: false as const, reason: bound.reason };
    const { deferredRepos: _oldDeferred, ...rest } = auth.runner;
    return {
      ok: true as const,
      runner: {
        ...rest,
        repos: bound.repos,
        ...(bound.deferredRepos.length > 0 ? { deferredRepos: bound.deferredRepos } : {}),
      },
    };
  });
}

/**
 * The one runner-name rule (arc 2 finding 13): nonempty, control-free, at
 * most 60 characters — the console form's rule, now shared by every door.
 */
export const RUNNER_NAME_MAX = 60;

/** The most tasks one worker may be set to run at once (the console's register form says the same). */
export const RUNNER_CAPACITY_MAX = 64;

/** A capacity as typed; changing an existing worker may use zero to drain it. */
export function parseRunnerCapacity(value: string, { allowZero = false } = {}): number | null {
  const capacity = Number(value.trim());
  return value.trim() !== "" && Number.isInteger(capacity) && capacity >= (allowZero ? 0 : 1) && capacity <= RUNNER_CAPACITY_MAX ? capacity : null;
}

export function validRunnerName(name: string): boolean {
  if (name === "" || name.length > RUNNER_NAME_MAX) return false;
  for (const char of name) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

/** A generated base name: lowercase [a-z0-9-], collapsed, trimmed. The
 * suffix budget (finding 24) is the CALLER's arithmetic — truncate the
 * base to `RUNNER_NAME_MAX - suffix.length` before appending. */
export function normalizeRunnerName(raw: string): string {
  const collapsed = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return (collapsed === "" ? "worker" : collapsed).slice(0, RUNNER_NAME_MAX);
}

/**
 * The atomic take-or-refuse door (arc 2 findings 1/15/16/26/31): ONE write
 * transaction that proves the name is free — absent, retired, or dead by
 * the same predicate recovery uses, with NO unexpired watch lease — then
 * finishes every open run the dead holder left (requeueing what no newer
 * live claim owns), reclaims, and rotates. Two racers serialize: one wins,
 * the other gets the typed refusal.
 */
export function registerRunnerIfIdle(
  store: Store,
  options: RegisterOptions & {
    /** Exact saved identities whose checkout is unavailable. Never resolve a redirected path into a new binding. */
    deferredRepos?: readonly string[];
    /**
     * Whether the name's current holder is proved gone (runner-process.ts): every process it handed its credential to
     * has exited, verified by identity. Asked only while the holder still blocks the name and checked at takeover,
     * a proof retires that holder and lapses its watch leases here, so a stale heartbeat never outlives its processes.
     */
    previousGone?: (holder: { runner: Runner; credentialHash: string }) => { gone: true; detail: string } | { gone: false; why: string };
  },
):
  | (Registration & { ok: true; recoveredRuns: number; signedOff: string | null })
  | { ok: false; reason: "runner-alive" | "watch-live" | "changed"; detail: string }
  | { ok: false; reason: "runner-draining"; detail: string; until: string } {
  const { name, now, previousGone: proveGone, deferredRepos = [], ...registration } = options;
  type Holder = NonNullable<ReturnType<Store["getRunner"]>>;
  // A watch can change without a new heartbeat. Refuse to retire it on the strength of an earlier process check.
  const custody = (holder: Holder): string => {
    const database = store.databaseFile();
    const file = database && runnerProcessFile(database, name);
    const record = file && [dirname(file), file].map(path => {
      const s = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      return s && [s.dev, s.ino, s.mode, s.uid, s.size, s.mtimeNs, s.ctimeNs].join(":");
    });
    const watches = store.handle.prepare("SELECT * FROM watch_lease WHERE runner = ? ORDER BY repo").all(name);
    return JSON.stringify([database, hostname(), file, record, watches, drainOf(store, holder.runner, now)]);
  };
  const proofFor = (holder: Holder, record: string) =>
    answerTo(() => ["runner gone", holder, record], () => proveGone!(holder), ["runner gone", name]);
  let checked: string | undefined;
  const blocks = (one: Holder): boolean => (one.runner.retiredAt === null && isAlive(one.runner, now)) || store.liveWatchLeaseOf(name, now) !== null;
  let recovering = false;
  const ask = (): string[] => {
    checked = undefined;
    recovering = false;
    const holder = store.getRunner(name);
    if (!holder) return [];
    if (blocks(holder)) {
      if (!proveGone) return [];
      checked = custody(holder);
      if (!proofFor(holder, checked).gone) return [];
    }
    recovering = true;
    return store.leasesHeld(name);
  };
  const save = () => endingLeases(store, ask, now, () => store.settling(now, () => {
    let existing = store.getRunner(name);
    // The protection against two live holders stands: only a holder whose every process is proved gone, or whose own
    // drain has ended (its stop bound passed, or it reported stopped), is signed off.
    let signedOff: string | null = null;
    const blocked = existing !== null && blocks(existing);
    const drain = existing === null ? null : drainOf(store, existing.runner, now);
    // A scheduled drain deadline is not proof that its timer ran or its children exited.
    if (blocked && existing !== null && proveGone && (!checked || checked === custody(existing))) {
      const proof = proofFor(existing, custody(existing));
      if (proof.gone) {
        store.retireRunner(name, now);
        store.expireWatchLeasesOf(name, now);
        store.recordAction({ at: now.toISOString(), actor: "toolroll up", repo: null, taskId: null, runId: null,
          action: "worker signed off", outcome: "processes proved gone", source: "policy", detail: proof.detail });
        signedOff = proof.detail;
        existing = store.getRunner(name);
      }
    }
    // A live draining holder remains exclusive even if its advertised deadline has passed.
    if (existing !== null && drain !== null && (isAlive(existing.runner, now) || store.liveWatchLeaseOf(name, now) !== null)) {
      return { ok: false as const, reason: "runner-draining" as const, until: drain.until, detail: `Toolroll is restarting (draining): ${name} is still stopping (scheduled by ${drain.until})` };
    }
    if (existing !== null && existing.runner.retiredAt === null && isAlive(existing.runner, now)) {
      return {
        ok: false as const,
        reason: "runner-alive" as const,
        detail: `${name} heartbeated ${existing.runner.heartbeatAt} — it looks alive`,
      };
    }
    const lease = store.liveWatchLeaseOf(name, now);
    if (lease !== null) {
      return {
        ok: false as const,
        reason: "watch-live" as const,
        detail: `${name} holds a live watch lease on ${lease.repo} until ${lease.until}`,
      };
    }
    // Recovery BEFORE reclaim (finding 16): the open-run evidence must be
    // read while it still exists; register()'s releaseClaimsOf would
    // otherwise hide it from every later recovery.
    const recoveredRuns = existing === null ? 0 : store.recoverRunnerWork(name, now).runs.length;
    // A restart keeps the capacity an operator set; only an explicit one changes it.
    const registered = registerWithDeferredRepos(store, { ...registration, name, now, capacity: options.capacity ?? existing?.runner.capacity ?? 1 }, deferredRepos);
    return { ok: true as const, ...registered, recoveredRuns, signedOff };
  }, { allStops: recovering, retries: () => recovering ? store.recoveryTasks(name, "both") : [] }));
  try { return save(); }
  catch (error) {
    if (error instanceof SaveChanged) return { ok: false, reason: "changed", detail: error.message };
    throw error;
  }
}

/**
 * The authenticated lease door (arc 2 findings 15/26): credential verified
 * and lease acquired/renewed in the SAME transaction — after a takeover
 * rotates the hash, a stale incarnation can neither acquire nor renew. A
 * takeover of an expired lease recovers the superseded incarnation INSIDE
 * this transaction, so no crash can separate "B owns the lease" from "A
 * was recovered".
 */
export function acquireWatchLeaseAuthed(
  store: Store,
  args: { runner: string; token: string; repo: string; owner: string; ttlMs: number; exactRepo?: boolean },
  now: Date,
):
  | { ok: true; generation: number; superseded: string | null; recovered: number }
  | { ok: false; reason: "unknown" | "bad-token" | "retired" | "expired" | "watch-busy" | "unauthorized-repo"; holder?: string; until?: string } {
  const prior = watchLeaseRow(store, args.runner, args.repo);
  const takeover = prior !== null && prior.owner !== args.owner && prior.expiresAt <= now.toISOString();
  return endingLeases(store, () => takeover ? store.leasesHeld(args.runner) : [], now, () => store.settling(now, () => {
    const auth = authenticate(store, args.runner, args.token);
    if (!auth.ok) return { ok: false as const, reason: auth.reason };
    // Watching a repo is a runner road like any other (MCP spec v6,
    // round-4 finding 1): membership is proven in the same transaction
    // as the lease, before any repo activity rides it.
    // Verified repos authorize ordinary watches; deferred (unverified) repos authorize exact-path adoption watches only.
    const authorized = args.exactRepo
      ? auth.runner.repos.includes(args.repo) || (auth.runner.deferredRepos ?? []).includes(args.repo)
      : auth.runner.repos.includes(canonicalProject(args.repo) ?? resolve(args.repo));
    if (!authorized) {
      return { ok: false as const, reason: "unauthorized-repo" as const };
    }
    const got = store.acquireWatchLease(args.runner, args.repo, args.owner, args.ttlMs, now);
    if (!got.ok) return { ok: false as const, reason: "watch-busy" as const, holder: got.holder, until: got.until };
    store.touchRunner(args.runner, now);
    const recovered = got.superseded === null ? 0 : store.recoverIncarnation(args.runner, got.superseded, now);
    return { ok: true as const, generation: got.generation, superseded: got.superseded, recovered };
  }, { allStops: takeover, retries: () => takeover ? store.recoveryTasks(args.runner, { incarnation: prior.owner }) : [] }));
}

/** The renewal, equally authenticated: a false answer is FATAL to the
 * caller — a loop that keeps admitting work after losing its lease or its
 * credential is the exact hole the doors exist to close. */
export function heartbeatWatchLeaseAuthed(
  store: Store,
  args: { runner: string; token: string; repo: string; owner: string; ttlMs: number },
  now: Date,
): boolean {
  return store.transact(() => {
    const auth = authenticate(store, args.runner, args.token);
    if (!auth.ok) return false;
    if (!boundTo(auth.runner, args.repo)) return false;
    const renewed = store.heartbeatWatchLease(args.runner, args.repo, args.owner, args.ttlMs, now);
    if (renewed) store.touchRunner(args.runner, now);
    return renewed;
  });
}

/**
 * Retirement fenced by THIS holder's credential (arc 2 finding 28): a
 * successor that already rotated makes the predecessor's cleanup a typed
 * no-op instead of retiring the winner.
 */
export function retireRunnerIfCurrent(
  store: Store,
  name: string,
  token: string,
  now: Date,
): { ok: true } | { ok: false; reason: "unknown" | "bad-token" | "retired" | "expired" } {
  return store.transact(() => {
    const auth = authenticate(store, name, token);
    if (!auth.ok) return { ok: false as const, reason: auth.reason };
    store.retireRunner(name, now);
    // Stopped is retired: its leases lapse now, so the next start or watch takes its projects over (recovering whatever
    // this incarnation left) without waiting for them to run out.
    store.expireWatchLeasesOf(name, now);
    reportLifecycle(store, workerComponent(name), "stopped", auth.runner.registeredAt, now);
    return { ok: true as const };
  });
}


export function isAlive(runner: Runner, now: Date, livenessMs = DEFAULT_LIVENESS_MS): boolean {
  if (runner.retiredAt !== null) return false;
  const last = Date.parse(runner.heartbeatAt);
  if (Number.isNaN(last)) return false;
  return now.getTime() - last < livenessMs;
}

// A lost heartbeat stops live reads, but only worker recovery can settle or adopt the run.
export function reviewerOffline(store: Store, run: Partial<Pick<Run, "role" | "finishedAt" | "runner">> | null, now: Date): boolean {
  if (run?.role !== "reviewer" || run.finishedAt !== null) return false;
  const worker = run.runner && store.getRunner(run.runner)?.runner;
  return !worker || !isAlive(worker, now);
}

/** Runners that have stopped saying they are there. */
export function deadRunners(store: Store, now: Date, livenessMs = DEFAULT_LIVENESS_MS): Runner[] {
  return store.listRunners().filter(runner => !isAlive(runner, now, livenessMs));
}

/** What a re-registration takes back from the previous holder of its name. */
export type Reclaim = {
  runner: string;
  /** Lease ids released because the machine holding them is gone. */
  claims: string[];
  /** Worktree paths handed back to the pool. */
  worktrees: string[];
};

/** What one reconcile pass took back from a proven-dead runner. */
export type Recovery = Reclaim & {
  /** Run ids finished as failed/interrupted because the machine that opened
   * them is gone — including runs whose claim a reaper or the runner itself
   * had already released (P0.1a). */
  runs: number[];
  /** Built-in task ids returned to the queue because no newer live lease
   * owned them once the dead runner's rows were settled. */
  requeued: string[];
};

/** Whether a pass found anything at all to take back. */
export function recoveredAnything(one: Recovery): boolean {
  return one.claims.length > 0 || one.worktrees.length > 0 || one.runs.length > 0 || one.requeued.length > 0;
}

/**
 * Take back everything a dead runner was holding.
 *
 * Claims, open runs, and worktrees together, in one pass, because they are
 * halves of the same fact: the machine is gone. Recovering one and not the
 * others leaves a task dispatchable with its working copy still checked out
 * to a process that no longer exists — which fails later, further away, and
 * looks like a git problem rather than a scheduling one — or a run record
 * that stays open forever after its lease was released and a successor
 * finished the work (P0.1a: the real run 1501).
 *
 * Runs settle through the same transactional walk the takeover door uses
 * (`recoverRunnerWork`), AFTER this runner's claims are released: the walk
 * finishes every open run recorded against the runner outside a live held
 * session as failed/interrupted, and requeues its task only when no newer
 * live lease owns it. A finished outcome is never rewritten; a successor's
 * claim, run, worktree, and task state are somebody else's rows and stay
 * exactly as they were.
 *
 * Worktrees are handed back **unverified**. Nobody watched what the dead
 * process was doing when it stopped, so the directory on disk is a claim about
 * the past rather than a description of the present, and something has to look
 * before it is reused.
 */
function recoverDeadRunners(store: Store, now: Date, livenessMs = DEFAULT_LIVENESS_MS): Recovery[] {
  const candidates = deadRunners(store, now, livenessMs);
  const recovered: Recovery[] = [];

  for (const candidate of candidates) {
    try {
      const recovery = endingLeases(store, () => store.leasesHeld(candidate.name), now, () =>
        store.askedBefore(now, () => recoverDead(store, now, livenessMs, candidate),
          { allStops: true, retries: () => store.recoveryTasks(candidate.name, "both") }));
      if (recovery !== null) recovered.push(recovery);
    } catch (error) {
      if (!(error instanceof SaveChanged)) throw error;
    }
  }
  return recovered;
}
export { recoverDeadRunners as recoverDead };

function recoverDead(store: Store, now: Date, livenessMs: number, candidate: Runner): Recovery | null {
  // Death is re-proved inside the transaction that acts on it. The snapshot
  // above is a survey of a moving world: a runner whose pulse lands between
  // the survey and the release is alive, and releasing its claims anyway
  // would take work from a machine that just said "still here" — the exact
  // loss the heartbeat exists to prevent.
  const recovery = store.transact(() => {
    const fresh = store.getRunner(candidate.name);
    if (fresh === null || isAlive(fresh.runner, now, livenessMs)) return null;
    // Claims and worktrees first, so the report names every path handed
    // back; the run walk's own per-task worktree release then finds
    // nothing left to do here.
    const requeued: string[] = [];
    const claims = store.releaseClaimsOf(candidate.name, now, requeued);
    const worktrees = store.releaseWorktreesOf(candidate.name, now);
    const settled = store.recoverRunnerWork(candidate.name, now);
    // Only what recovery left in the queue: a vanished build it stopped for a person isn't requeued (vanished-retry.ts).
    return { runner: candidate.name, claims, worktrees, runs: settled.runs, requeued: [...new Set([...requeued, ...settled.requeued])].filter(id => store.getTask(id)?.state === "queued") };
  });
  return recovery;
}

/** 32 bytes of randomness, urlsafe, so it survives being pasted anywhere. */
function mintToken(): string {
  return mintSecret(32);
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function sameDigest(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  // timingSafeEqual throws on a length mismatch, which is itself a leak of
  // sorts; equal-length hex digests make that unreachable in practice, and the
  // guard keeps it from throwing if one is ever malformed.
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---- provider readiness (v47, phase routing) ------------------------------

/**
 * What ONE machine can say about a provider without spending a token:
 * the binary answers `--version`; where a cheap identity probe exists
 * (codex, openrouter: `login status`) whether it is logged in; where a key
 * env var is required (openrouter) whether it is present; and, for an
 * attested provider (gemini), whether the installed version is inside the
 * range this build proved. An installed claude is UNKNOWN — stated, never
 * upgraded to ready — unless, on a subscription, its own login check says
 * plainly that it is not logged in: then it is unavailable.
 *
 * Every answer carries the probe's own words. The observation is the
 * runner's and is recorded under its name only through the authenticated
 * road below; a runner never reports for another machine.
 */
export type ReadinessProbe = (
  file: string,
  args: readonly string[],
  options?: { timeoutMs?: number; omitEnv?: readonly string[] },
) => Promise<{ code: number; stdout: string; stderr: string; notFound: boolean; timedOut: boolean }>;

const READINESS_PROBE_TIMEOUT_MS = 5_000;

export async function observeProviderReadiness(
  probe: ReadinessProbe,
  env: Record<string, string | undefined> = process.env,
  providers: readonly ProviderId[] = PROVIDER_IDS,
  /** An ACP agent's live check on this runner (store.acpAttestationFor), when the caller can read one. */
  acpChecked?: (provider: AcpProviderId) => AcpAttestation | null,
  /** How Claude Code signs in here (keys.ts readAuthMode); its login check is asked only on a subscription. */
  claudeMode: () => AuthMode = () => readAuthMode("claude", homedir()),
): Promise<Omit<ReadinessObservation, "runner" | "observedAt">[]> {
  return Promise.all(
    providers.map(async provider => {
      // An ACP agent is looked at, never run, outside the gateway (acp-inspect.ts). It is ready only once its
      // conformance check passed on this computer; until then it says so.
      if (isAcpProvider(provider)) {
        const checked = acpChecked?.(provider) ?? null;
        if (checked !== null) {
          // Ready only while every file its check bound is still the one that passed.
          const verified = verifyLaunch(checked.launch);
          return verified.ok
            ? { provider, state: "ready" as const, reason: `${checked.agent.name} ${checked.agent.version}, checked ${checked.recordedAt.slice(0, 10)}`, probe: "version" }
            : { provider, state: "unavailable" as const, reason: `${verified.problem}`, probe: "version" };
        }
        const seen = resolveAcpAgentForRunner(provider, { env });
        return seen.found
          ? { provider, state: "unavailable" as const, reason: `${inspectionWords(seen)}; not checked on this computer — run \`toolroll agents check ${provider}\``, probe: "version" }
          : { provider, state: "unavailable" as const, reason: inspectionWords(seen), probe: PATH_PROBE };
      }
      const facts = inspectionOf(provider);
      const version = await probe(facts.binary, ["--version"], { timeoutMs: READINESS_PROBE_TIMEOUT_MS, omitEnv: ALL_CREDENTIAL_ENV });
      if (version.notFound) {
        return { provider, state: "unavailable" as const, reason: `\`${facts.binary}\` is not installed on this runner's PATH`, probe: PATH_PROBE };
      }
      if (version.timedOut || version.code !== 0) {
        return { provider, state: "unavailable" as const, reason: `\`${facts.binary} --version\` ${version.timedOut ? "timed out" : `exited ${version.code}`}`, probe: "version" };
      }
      const installed = version.stdout.trim().split("\n")[0] ?? "";
      const range = attestationOf(provider);
      if (range !== null && !versionInRange(installed, range)) {
        return { provider, state: "unavailable" as const, reason: unattestedWords(facts.binary, installed, range), probe: "version" };
      }
      if (facts.requiresEnv !== null && (env[facts.requiresEnv] ?? "") === "") {
        return { provider, state: "unavailable" as const, reason: `${facts.requiresEnv} is absent from this runner's environment`, probe: "key" };
      }
      // A key-driven provider (openrouter rides the codex harness on an API
      // key) is ready on key PRESENCE — presence, never authorization — and
      // needs no harness login. A login-driven one asks the harness.
      if (facts.requiresEnv !== null) {
        return { provider, state: "ready" as const, reason: `installed (${installed}); ${facts.requiresEnv} present (presence, not authorization)`, probe: "key" };
      }
      // Pi: its sign-ins file, read, never run (pi-build.ts). A build signs in from there only, so none saved is none.
      if (provider === "pi") {
        const signIns = piSignIns(homedir());
        if (signIns === null) return { provider, state: "unavailable" as const, reason: "Pi's sign-ins file (~/.pi/agent/auth.json) can't be read", probe: "identity" };
        return signIns === 0
          ? { provider, state: "unavailable" as const, reason: "Pi isn't signed in to any model service — run `pi`, then /login", probe: "identity" }
          : { provider, state: "ready" as const, reason: `installed (${installed}); signed in to ${signIns === 1 ? "one model service" : `${signIns} model services`}`, probe: "identity" };
      }
      if (facts.identityProbe !== null) {
        const identity = await probe(facts.binary, [...facts.identityProbe], { timeoutMs: READINESS_PROBE_TIMEOUT_MS, omitEnv: ALL_CREDENTIAL_ENV });
        const asked = `\`${facts.binary} ${facts.identityProbe.join(" ")}\``;
        // A clear "not logged in" (exit 1 saying so) is a sign-out; a check that timed out or failed some other way is
        // recorded apart (IDENTITY_FAILED_PROBE): still unavailable, never read as signed out (dispatch.ts agentlessSignIn).
        if (!identity.timedOut && identity.code === 1 && /not logged in/i.test(`${identity.stdout}\n${identity.stderr}`)) {
          return { provider, state: "unavailable" as const, reason: `${asked} says not logged in`, probe: "identity" };
        }
        if (identity.code !== 0) {
          return { provider, state: "unavailable" as const, reason: `${asked} ${identity.timedOut ? "timed out" : `exited ${identity.code}`}`, probe: IDENTITY_FAILED_PROBE };
        }
        const who = identity.stdout.trim().split("\n")[0] ?? "";
        return { provider, state: "ready" as const, reason: `installed (${installed}); ${who === "" ? "logged in" : who}`, probe: "identity" };
      }
      // Claude Code on a subscription: its own login check (`claude auth status --json`, no model, the welcome's same
      // reading, provider-connection.ts signInFacts). Only a clear "not logged in" is unavailable, so a first run says
      // to sign in and nothing claims for a run that would fail; any other answer stays unknown — a real run is the proof.
      if (provider === "claude" && claudeMode() === "subscription") {
        const status = await probe(facts.binary, ["auth", "status", "--json"], { timeoutMs: READINESS_PROBE_TIMEOUT_MS, omitEnv: ALL_CREDENTIAL_ENV });
        if (signInFacts("claude", status).state === "signed-out") {
          // The subscription login only (LOGIN_PROBE): a run on an API key is not stopped by it (phase-routing.ts readinessRefuses).
          return { provider, state: "unavailable" as const, reason: "`claude auth status` says not logged in", probe: LOGIN_PROBE };
        }
      }
      return { provider, state: "unknown" as const, reason: `installed (${installed}); no non-spending login check exists — a real run is the proof`, probe: "version" };
    }),
  );
}

/**
 * Record a runner's observations under its OWN authenticated name: the
 * credential is verified and the rows written in one transaction, so a
 * replaced incarnation cannot report for its successor, and no caller can
 * report for a machine it does not hold the token of.
 */
export function reportProviderReadinessAuthed(
  store: Store,
  args: { name: string; token: string; observations: readonly Omit<ReadinessObservation, "runner" | "observedAt">[] },
  now: Date,
): AuthResult {
  return store.transact(() => {
    const auth = authenticate(store, args.name, args.token);
    if (!auth.ok) return auth;
    store.recordProviderReadiness(args.name, args.observations, now);
    return auth;
  });
}

// ---- v137 lifecycle (docs/plans/actors-lessons.md): last in the file, so the reviewed function positions stay ----

/** A worker's lifecycle row (service_lifecycle). */
export const workerComponent = (name: string): string => `worker:${name}`;

/**
 * The stop begins (durable-actors' draining report), fenced by this holder's credential: from now this runner takes
 * no new work (claim.ts acquire refuses). `until` is a schedule, never proof that the holder exited.
 */
export function drainRunnerIfCurrent(store: Store, name: string, token: string, now: Date, until: Date): boolean {
  return store.transact(() => {
    const auth = authenticate(store, name, token);
    if (!auth.ok) return false;
    return reportLifecycle(store, workerComponent(name), "draining", auth.runner.registeredAt, now, { drainUntil: until });
  });
}

/** A runner's drain as its own lifecycle row reports it (only the current registration's row counts): null when it
 * isn't draining; ended once its bound passed or it reported stopped. */
export function drainOf(store: Store, runner: Runner, now: Date): { until: string; ended: boolean } | null {
  const row = lifecycleOf(store, workerComponent(runner.name));
  if (row === null || row.holder !== runner.registeredAt) return null;
  if (row.state === "stopped") return { until: row.changedAt, ended: true };
  if (row.state !== "draining" || row.drainUntil === null) return null;
  return { until: row.drainUntil, ended: Date.parse(row.drainUntil) <= now.getTime() };
}

// ---- self-healing: the late renewal (appended: src/password-freshness.test.ts pins ordinals) -------------------

/** What one renewal proved. `lateMs` is how long the lease had lapsed when its own holder renewed it (0: on time). */
export type WatchRenewal =
  | { ok: true; lateMs: number }
  | { ok: false; reason: "unknown" | "bad-token" | "retired" | "expired" | "unbound" | "taken" | "missing" | "paused" };
/** Why a renewal was refused (WatchRenewal's refusals). */
export type WatchRenewalRefusal = Extract<WatchRenewal, { ok: false }>["reason"];

/**
 * The renewal that tells "late" from "taken" (self-healing, item 1), decided in ONE transaction with the credential:
 * - on time: extended, as heartbeatWatchLeaseAuthed;
 * - lapsed but still this holder's (the same owner and generation: every acquirer rewrites the owner or bumps the
 *   generation, so nobody acquired it in between): extended, and `lateMs` says by how much. Refused while an update or
 *   a drain is in effect (someone may have counted the lapsed lease as "no worker here"), and once the project is
 *   no longer bound to this runner;
 * - another owner holds it, live or lapsed (`taken`), the row is gone (`missing`), or the credential fails: the caller
 *   stops admitting work. A different owner always ends the old loop, even when both leases have lapsed.
 * A SQLITE_BUSY thrown from here proves nothing either way: the caller treats custody as unknown, never as held.
 * Task claims are never touched: a claim that lapsed or was recovered meanwhile stays released, and a spawn still needs
 * its own live claim (store.proveRunnerCustodyForSpawn).
 */
export function renewWatchLeaseAuthed(
  store: Store,
  args: { runner: string; token: string; repo: string; owner: string; ttlMs: number },
  now: Date,
): WatchRenewal {
  return store.transact(() => {
    const auth = authenticate(store, args.runner, args.token);
    if (!auth.ok) return { ok: false as const, reason: auth.reason };
    const row = watchLeaseRow(store, args.runner, args.repo);
    if (row === null) return { ok: false as const, reason: "missing" as const };
    if (row.owner !== args.owner) return { ok: false as const, reason: "taken" as const };
    if (!boundTo(auth.runner, args.repo)) return { ok: false as const, reason: "unbound" as const };
    if (store.heartbeatWatchLease(args.runner, args.repo, args.owner, args.ttlMs, now)) {
      store.touchRunner(args.runner, now);
      return { ok: true as const, lateMs: 0 };
    }
    if (updateAdmissionPaused(store.raw()) || drainOf(store, auth.runner, now) !== null) return { ok: false as const, reason: "paused" as const };
    if (!reviveWatchLease(store, args.runner, args.repo, args.owner, row.generation, args.ttlMs, now)) return { ok: false as const, reason: "taken" as const };
    store.touchRunner(args.runner, now);
    return { ok: true as const, lateMs: Math.max(0, now.getTime() - Date.parse(row.expiresAt)) };
  });
}

/** Whether `repo` is still one of the runner's bound projects: its exact spelling first (a worker's loops use the path
 * they bound, including exact-path adoption watches for deferred repos), else its canonical path for verified repos.
 * A folder that can't be looked at now proves nothing: not bound. */
function boundTo(runner: Runner, repo: string): boolean {
  if (runner.repos.includes(repo)) return true;
  if (runner.deferredRepos?.includes(repo)) return true;
  try {
    return runner.repos.includes(canonicalProject(repo) ?? resolve(repo));
  } catch {
    return false;
  }
}
