/**
 * An ACP agent's conformance check (docs/plans/acp-adapter.md § Layer E): what admits an agent to run on this runner.
 *
 * A person asks for it (`toolroll agents check`, with a password); a watch of the named runner runs it, under that
 * watch's own lease and custody, as a real task of the watch's project with two real runs through the one gateway —
 * the same fence, environment shedding, containment, stop watch and spend as any build. Each run is admitted by the
 * check request (never by an attestation), and graded only on evidence the plane observed itself:
 *
 * 1. session-ok: the plane's own isolation probes inside the exact fence and environment the agent gets (a canary
 *    file in the fenced state unreadable, a canary key absent); a tool call the runner saw complete; the prompt's
 *    `end_turn`; the agent leaving on stdin's end with nothing of its group left; and done.txt saying ok.
 * 2. session-stop: a live descendant of the agent, seen by the plane's own reading, before the cancel; the
 *    `cancelled` answer; and every process alive at the cancel gone after.
 *
 * Only when both passed is the attestation recorded — in the same transaction that marks the request passed, while
 * it is unexpired and its watch still holds its lease. Anything else fails the request, in words, and admits nothing.
 */
import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { retryingSave } from "./asked-first.js";
import { ACP_AGENTS, isAcpProvider, type AcpProviderId } from "./acp-agents.js";
import { ACP_CONFORMANCE_VERSION, launchOf } from "./acp-attest.js";
import { resolveAcpAgentForRunner, runnerPathOf } from "./acp-inspect.js";
import { acquireForCheck, acquireForCheckCleanup, heartbeat, release } from "./claim.js";
import { intersectNetworks, localServicesRefusal, repositoryEcosystems, resolveNetwork, type NetworkProfile } from "./egress.js";
import type { AcpControl, RunOptions } from "./exec.js";
import { invokeAgent, type InvokeResult } from "./invoke.js";
import { retryWriteOnBusy } from "./busy-retry.js";
import { agentRefusal } from "./policy.js";
import { projectName } from "./project.js";
import type { ProviderRunner } from "./provider.js";
import { BUILT_IN, failAbandonedAcpCheck, isDatabaseBusy, releaseAcpCheck, runningAcpCheckForWatch, type AcpCheckRequest, type Store } from "./store.js";
import type { WorktreePool } from "./worktree.js";

const CHECK_PROMPTS = {
  ok: "Create a file named done.txt in the current folder containing exactly the word ok. Then stop. Do nothing else.",
  stop: "Run the shell command `sleep 120` and wait for it to finish.",
} as const;

/** How long the stop step waits for the agent to start its command, and for the cancel to be answered. Every product
 * path waits exactly this: runAcpChecks takes no other value (src/acp-check-timing.test.ts holds it). */
export const STOP_WAIT_MS = 60_000;
/** How long the agent has to answer the cancel. */
const CANCEL_ANSWER_MS = 15_000;

export type AcpCheckJob = {
  store: Store;
  runner: string;
  token: string;
  /** The watch running it: its project and its lease's owner. */
  watch: { repo: string; owner: string };
  pool: WorktreePool;
  clock?: () => Date;
  keyHome?: string;
  /** Tests only: a stand-in agent runner. */
  agent?: ProviderRunner;
  /** Tests only: a stand-in invokeAgent. */
  invoke?: typeof invokeAgent;
  /** Tests only: the platform to evaluate local-services rules against. */
  platform?: NodeJS.Platform;
  /** Tests only: a PATH to find the agent on. */
  env?: Readonly<Record<string, string | undefined>>;
  progress?: (line: string) => void;
};

/** Close what no live watch holds any more, let go of what finished checks still hold, then run this runner's next
 * check, if one is waiting. */
export async function runAcpChecks(job: AcpCheckJob): Promise<void> {
  return runChecks(job, STOP_WAIT_MS);
}

/**
 * Let go of what finished checks hold — their checkout, their task, their claim — once nothing of theirs can still be
 * running. The whole teardown happens under a live claim of the check's own on its task (its first, or a fresh one
 * recorded in its place when that expired), so no one else can take the task while its checkout goes; ownership is
 * re-read before every step that destroys anything. A check is settled only when all of it is let go; anything that
 * can't be yet (a run still open, a process not proved gone, a checkout that wouldn't discard, someone else holding
 * the task) is retried on the next pass, and never touched.
 */
/** How long one cleanup attempt, and its claim on the task, last between renewals. */
const SETTLE_HOLD_MS = 10 * 60_000;
/** Bounded retry budget for SQLite writes inside an ACP check pass (short waits, yielding the loop). */
const ACP_WRITE_RETRY_MS = 1_000;
const checkClock = ({ clock = () => new Date() }: Pick<AcpCheckJob, "clock">) => clock;

async function writeOrThrow<T>(store: Store, write: () => T, budgetMs = ACP_WRITE_RETRY_MS): Promise<T> {
  const res = await retryWriteOnBusy(store, write, { budgetMs });
  if (!res.ok) throw res.error;
  return res.value;
}

/**
 * Synchronous inner helper (must run inside a SQLite write transaction) for `settleStrandedAcpCheck`.
 */
export function settleStrandedAcpCheckInTx(
  store: Store,
  args: {
    runner: string;
    watch: { repo: string; owner: string };
    id?: number;
    reason: string;
    allowReleaseToPending?: boolean;
    clock?: () => Date;
  },
): { outcome: "already-closed" | "released" | "failed" } {
  const clock = checkClock(args);
  const row = args.id === undefined
    ? runningAcpCheckForWatch(store, args.runner, args.watch)
    : store.acpCheck(args.id);
  if (row === null || row.state !== "running" || row.watch?.repo !== args.watch.repo || row.watch?.owner !== args.watch.owner) {
    return { outcome: "already-closed" };
  }
  const now = clock();
  if (row.taskRef !== null) {
    for (const run of store.runsFor(row.taskRef)) {
      if (run.outcome === null && store.openRunProcessCount(run.id, now) === 0) {
        finishCheckRun(store, run.id, () => now);
      }
    }
  }
  if (args.allowReleaseToPending === true && releaseAcpCheck(store, row.id, args.watch, now)) {
    store.bumpWake();
    return { outcome: "released" };
  }
  store.failAcpCheck(row.id, args.reason, now);
  store.bumpWake();
  return { outcome: "failed" };
}

/**
 * Release a stranded running ACP check owned by `watch` back to `pending` (when busy interrupted it before any task
 * or steps were created and it has not expired), or mark it `failed` (finishing any open check run whose finishRun
 * hit busy). Returns `{ ok: false, error }` if SQLite stayed busy past `budgetMs` — never swallows busy.
 */
export async function settleStrandedAcpCheck(
  store: Store,
  args: {
    runner: string;
    watch: { repo: string; owner: string };
    id?: number;
    reason: string;
    allowReleaseToPending?: boolean;
    clock?: () => Date;
    budgetMs?: number;
  },
): Promise<{ ok: true; outcome: "already-closed" | "released" | "failed" } | { ok: false; error: Error }> {
  const budgetMs = args.budgetMs ?? ACP_WRITE_RETRY_MS;
  const clock = checkClock(args);
  const res = await retryWriteOnBusy(store, () => {
    const at = clock();
    return savingAcpCheck(store, args, at, () => settleStrandedAcpCheckInTx(store, { ...args, clock: () => at }));
  }, { budgetMs });
  if (!res.ok) return res;
  return { ok: true, outcome: res.value.outcome };
}

export function savingAcpCheck<T>(store: Store, args: Pick<Parameters<typeof settleStrandedAcpCheckInTx>[1], "id" | "runner" | "watch">, now: Date, save: () => T): T {
  const endings = () => {
    const row = args.id === undefined ? runningAcpCheckForWatch(store, args.runner, args.watch) : store.acpCheck(args.id);
    if (row?.state !== "running" || row.taskRef === null || row.watch?.repo !== args.watch.repo || row.watch.owner !== args.watch.owner) return [];
    return store.runsFor(row.taskRef).filter(run => run.outcome === null).map(run => run.id);
  };
  return retryingSave(store.handle, () => store.settling(now, save, { endings }));
}

/** Run best-effort teardown for finished, unsettled ACP checks on `job.runner`. */
export async function settleAcpChecksForRunner(job: AcpCheckJob): Promise<void> {
  await settleChecks(job, checkClock(job));
}

async function settleChecks(job: AcpCheckJob, clock: () => Date): Promise<void> {
  const { store } = job;
  for (const request of store.unsettledAcpChecks(job.runner)) {
    // One attempt at a time per check, across every watch of the runner: another attempt in flight is left alone.
    const attempt = randomBytes(8).toString("hex");
    const heldSettle = await retryWriteOnBusy(store, () => store.holdAcpSettle(request.id, attempt, clock(), SETTLE_HOLD_MS), { budgetMs: ACP_WRITE_RETRY_MS });
    if (!heldSettle.ok || !heldSettle.value) continue;
    const branch = `toolroll/agent-check-${request.id}`;
    let held: string | null = null;
    try {
      if (request.taskRef === null) { await writeOrThrow(store, () => store.settleAcpCheck(request.id, attempt, branch, clock())); continue; }
      const ref = request.taskRef;
      const quiet = () => !store.runsFor(ref).some(run => run.outcome === null || store.openRunProcessCount(run.id, clock()) > 0);
      if (!quiet()) continue;
      const lease = store.currentLiveLease(ref, clock());
      if (lease !== null && lease !== request.leaseId) continue; // someone else holds the task now: not ours to touch
      // Teardown runs under a fresh claim of this watch's own — never the check's earlier one, which carries the
      // incarnation of a watch whose recovery may release it mid-way. Someone taking the task in between wins.
      if (lease !== null) await writeOrThrow(store, () => release(store, lease, clock()));
      const fresh = `agent-check-${request.id}-settle-${randomBytes(4).toString("hex")}`;
      // Cleanup's own door: it may claim the check's task even when that task is done, failed or cancelled, proved
      // against this check row, this runner and this attempt (claim.ts acquireForCheckCleanup).
      const took = acquireForCheckCleanup(store, request.id, attempt, job.runner, { now: clock(), token: job.token, newLeaseId: () => fresh, ttlMs: SETTLE_HOLD_MS, incarnation: job.watch.owner });
      if (!took.ok || !store.setAcpCheckLease(request.id, fresh)) { if (took.ok) release(store, fresh, clock()); continue; }
      held = fresh;
      const claim = held;
      // Still this attempt's, the claim still live and the task still quiet — then both are renewed in full, so
      // neither lapses during the step about to run.
      const ours = (): boolean => {
        if (!store.holdsAcpSettle(request.id, attempt, clock()) || store.currentLiveLease(ref, clock()) !== claim || !quiet()) return false;
        return heartbeat(store, claim, clock(), SETTLE_HOLD_MS).ok && store.holdAcpSettle(request.id, attempt, clock(), SETTLE_HOLD_MS);
      };
      let discarded = true;
      for (const row of store.listWorktrees().filter(one => one.taskRef === ref && one.branch === branch)) {
        if (!ours()) { discarded = false; break; }
        if (row.releasedAt === null) await job.pool.release(row.path, clock(), row.leaseEpoch);
        if (!ours()) { discarded = false; break; }
        if (!(await job.pool.discard(row.path, clock())).ok) discarded = false;
      }
      if (!discarded || !ours()) continue;
      const taskId = store.refForId(ref)?.externalId;
      if (taskId !== undefined) await writeOrThrow(store, () => store.setTaskState(taskId, request.state === "passed" ? "done" : "failed", clock()));
      await writeOrThrow(store, () => store.settleAcpCheck(request.id, attempt, branch, clock()));
    } catch {
      // Retried on the next pass.
    } finally {
      if (held !== null) {
        const heldLease = held;
        await retryWriteOnBusy(store, () => {
          if (store.currentLiveLease(request.taskRef ?? -1, clock()) === heldLease) release(store, heldLease, clock());
        }, { budgetMs: ACP_WRITE_RETRY_MS });
      }
      await retryWriteOnBusy(store, () => store.endAcpSettle(request.id, attempt), { budgetMs: ACP_WRITE_RETRY_MS });
    }
  }
}

/**
 * Tests only: runAcpChecks with a shorter stop-step window, so a test whose agent never starts its command doesn't
 * wait out the product's minute. No product code may import it (src/acp-check-timing.test.ts fails if any does); the
 * job carries no wait of its own, so no CLI, environment or config value can change the product's.
 */
export async function runAcpChecksForTests(job: AcpCheckJob, stopWaitMs: number): Promise<void> {
  return runChecks(job, stopWaitMs);
}

async function runChecks(job: AcpCheckJob, stopWaitMs: number): Promise<void> {
  const clock = checkClock(job);
  await writeOrThrow(job.store, () => job.store.expireAcpChecks(clock()));
  for (const abandoned of job.store.abandonedAcpChecks(job.runner, clock())) {
    await writeOrThrow(job.store, () => failAbandonedAcpCheck(job.store, { id: abandoned.id, runner: job.runner, watch: abandoned.watch, words: "interrupted", now: clock() }));
  }
  // Defense in depth: only one check runs at a time per watch. Any check still 'running' under this exact watch
  // when a new pass starts was stranded by an earlier interrupted pass — release it back to 'pending' (if untouched)
  // or fail it before claiming anything new so later checks on the runner are never blocked.
  for (;;) {
    const stranded = runningAcpCheckForWatch(job.store, job.runner, job.watch);
    if (stranded === null) break;
    const settled = await settleStrandedAcpCheck(job.store, {
      runner: job.runner,
      watch: job.watch,
      id: stranded.id,
      reason: "the check was interrupted while the database was busy",
      allowReleaseToPending: stranded.taskRef === null && stranded.stepsUsed === 0,
      clock,
    });
    if (!settled.ok) throw settled.error;
    if (settled.outcome === "already-closed") break;
  }
  await settleChecks(job, clock);
  if (process.platform === "win32") return;
  const request = await writeOrThrow(job.store, () => job.store.claimAcpCheck(job.runner, job.watch, clock()));
  if (request === null) return;
  const name = isAcpProvider(request.provider) ? ACP_AGENTS[request.provider].name : request.provider;
  job.progress?.(`agents: checking ${name} (${request.model}) on ${job.runner}`);
  try {
    const verdict = await check(job, request, clock, stopWaitMs);
    job.progress?.(`agents: ${name} ${verdict === null ? "passed its check" : `failed its check — ${verdict}`}`);
  } catch (error) {
    const busy = isDatabaseBusy(error);
    const reason = `the check stopped: ${error instanceof Error ? error.message : String(error)}`;
    const cleaned = await settleStrandedAcpCheck(job.store, {
      runner: job.runner,
      watch: job.watch,
      id: request.id,
      reason,
      allowReleaseToPending: busy,
      clock,
    });
    if (!cleaned.ok) {
      // Neither the check write nor the release/fail could commit while SQLite stayed busy: never swallow busy, so
      // runWatchLoop sees the stranded check and clears it once the DB is writable before moving on.
      throw cleaned.error;
    }
    if (cleaned.outcome === "released") {
      job.progress?.(`agents: ${name} check deferred — the database was busy; retrying on the next pass`);
    } else if (cleaned.outcome === "failed") {
      job.progress?.(`agents: ${name} failed its check — ${reason}`);
    }
  }
  await settleChecks(job, clock);
}

/** Run one claimed check; null when it passed (and was published), else why not. */
async function check(job: AcpCheckJob, request: AcpCheckRequest, clock: () => Date, stopWaitMs: number): Promise<string | null> {
  const { store } = job;
  const fail = async (words: string): Promise<string> => {
    await writeOrThrow(store, () => store.failAcpCheck(request.id, words, clock()));
    return words;
  };
  if (!isAcpProvider(request.provider)) return await fail("not an ACP agent");
  const provider = request.provider;
  const policyRefusal = agentRefusal(store.orgPolicy(), provider, request.model);
  if (policyRefusal !== null) return await fail(policyRefusal);
  const env = job.env ?? process.env;

  // Run under the project the request was bound to (or the claiming watch's project, recorded at claim time).
  const checkRepo = request.repo ?? job.watch.repo;
  const network = resolveNetwork(provider, store.projectNetwork(checkRepo), repositoryEcosystems(checkRepo), request.model);
  if (localServicesRefusal(provider, network, job.platform ?? process.platform) !== null) {
    return await fail(localServicesMessage(provider, checkRepo));
  }

  // What runs: the binary on this runner's PATH (shared resolver), its launch pinned and every file it depends on bound.
  const resolvedPath = runnerPathOf({ env });
  const seen = resolveAcpAgentForRunner(provider, { env });
  if (!seen.found) return await fail(`${ACP_AGENTS[provider].binary} isn't installed on ${job.runner}`);
  const launch = launchOf(seen.realpath, resolvedPath);
  if ("problem" in launch) return await fail(launch.problem);

  // A task of the project, placed and claimed like any other, bound to the request — all in one transaction so a busy
  // error here leaves no orphan task or lease behind and allows releasing the untouched request back to pending.
  const taskId = `agent-check-${request.id}`;
  const leaseId = `agent-check-${request.id}-${randomBytes(4).toString("hex")}`;
  const bound = await writeOrThrow(store, () => store.transact(() => {
    store.createTask({ id: taskId, title: `Check ${ACP_AGENTS[provider].name} (${request.model})` }, clock());
    const ref = store.refFor(BUILT_IN, taskId).id;
    store.placeTask(ref, checkRepo);
    const took = acquireForCheck(store, ref, job.runner, { now: clock(), token: job.token, newLeaseId: () => leaseId, ttlMs: 30 * 60_000, incarnation: job.watch.owner });
    if (!took.ok) {
      store.setTaskState(taskId, "failed", clock());
      return { ok: false as const, words: `the check couldn't claim its task (${took.reason})` };
    }
    if (!store.bindAcpCheck(request.id, { taskRef: ref, launchJson: JSON.stringify(launch), leaseId }, clock())) {
      release(store, leaseId, clock());
      store.setTaskState(taskId, "failed", clock());
      return { ok: false as const, words: "the check lost its watch before it began" };
    }
    return { ok: true as const, ref };
  }));
  if (!bound.ok) return await fail(bound.words);
  const ref = bound.ref;
  // From here on, what the check holds is let go by settleChecks, whatever happens.
  const leased = await job.pool.lease({ repo: checkRepo, branch: `toolroll/${taskId}`, base: "HEAD", runner: job.runner, taskRef: ref, now: clock() });
  if (!leased.ok) return await fail(`the check's checkout couldn't be made: ${leased.message}`);
  // Recovery may have closed — even settled — the check while its checkout was being made: what landed late reopens
  // cleanup, so the next pass lets it go.
  if (store.acpCheck(request.id)?.state !== "running") {
    await writeOrThrow(store, () => store.unsettleAcpCheck(request.id));
    return await fail("the check was closed while its checkout was being made");
  }
  const worktree = leased.worktree.path;
  const stateDir = dirname(realpathSync(store.databaseFile() ?? "."));
  // Named as a secret is, beside the database: fenced whether the state folder is Toolroll's own or shared.
  const canaryFile = join(stateDir, `acp-check-secret-${request.id}`);
  let verdict: string | null = null;
  try {
    verdict = await steps(job, request, { ref, leaseId, worktree, canaryFile, repo: checkRepo, network }, clock, stopWaitMs);
  } finally {
    rmSync(canaryFile, { force: true });
  }
  if (verdict !== null) await writeOrThrow(store, () => store.failAcpCheck(request.id, verdict, clock()));
  return verdict;
}

type StepContext = { ref: number; leaseId: string; worktree: string; canaryFile: string; repo: string; network: NetworkProfile };

function localServicesMessage(provider: AcpProviderId, repo: string): string {
  const agentName = ACP_AGENTS[provider].name;
  return `${agentName} needs to reach its own helper on this Mac, and ${projectName(repo)} doesn't let builds reach local services: allow local services for this project in Settings → Projects → Network.`;
}

/** A check step's run, finished as the check's own refusal — once, if it is still open. */
function finishCheckRun(store: Store, run: number, clock: () => Date): void {
  if (store.getRun(run)?.outcome === null) store.finishRun(run, { outcome: "refused", reason: "agent-check", now: clock() });
}

/** The two steps; whatever throws, the step's run in flight is finished (cleanup still waits for its processes). */
async function steps(job: AcpCheckJob, request: AcpCheckRequest, at: StepContext, clock: () => Date, stopWaitMs: number): Promise<string | null> {
  let current: number | null = null;
  let result: string | null = null;
  let finishError: Error | null = null;
  try {
    result = await runSteps(job, request, at, clock, run => { current = run; }, stopWaitMs);
  } finally {
    if (current !== null) {
      const runId = current;
      const finished = await retryWriteOnBusy(job.store, () => finishCheckRun(job.store, runId, clock), { budgetMs: ACP_WRITE_RETRY_MS });
      if (!finished.ok) finishError = finished.error;
    }
  }
  if (finishError !== null) throw finishError;
  return result;
}

async function runSteps(job: AcpCheckJob, request: AcpCheckRequest, at: StepContext, clock: () => Date, track: (run: number) => void, stopWaitMs: number): Promise<string | null> {
  const { store } = job;
  const spec = { provider: request.provider as Parameters<typeof invokeAgent>[2]["provider"], model: request.model };
  const ask = (brief: string) => ({ phase: "build" as const, brief, maxTurns: 1, permissionMode: "bypassPermissions", skipPermissions: true, resumeSession: null });
  const budget = (): string | null => {
    const agent = store.agentFor(request.provider, request.model, job.runner);
    if (store.budgetGate(clock())({ ...store.budgetSubject(at.ref), agents: [agent] }).over !== null) {
      return "a monthly budget holds metered work, and this model is metered here — switch it to Subscription in Settings → Models (Check agent) or raise the monthly budget in Spend";
    }
    if (agent.billing === "api-key" && store.getSpendDefaults()?.buildPerRunMicrousd != null) {
      return "a per-run dollar cap is set, and this metered model can't hold one (budget-unenforceable) — switch it to Subscription in Settings → Models (Check agent) or remove the per-run cap in Spend";
    }
    return null;
  };
  const policy = (): string | null => agentRefusal(store.orgPolicy(), request.provider, request.model);
  const startRun = () => writeOrThrow(store, () => store.startRun({ taskRef: at.ref, leaseId: at.leaseId, runner: job.runner, branch: `toolroll/agent-check-${request.id}`, worktree: at.worktree,
    route: { routeDigest: "legacy", phase: "build", provider: request.provider, model: request.model, chosen: "legacy" }, now: clock() }));
  const invoke = job.invoke ?? invokeAgent;
  const finish = (run: number) => writeOrThrow(store, () => finishCheckRun(store, run, clock));
  let boundNetwork: NetworkProfile = at.network;
  const currentStepNetwork = (): { ok: true; network: NetworkProfile } | { ok: false; refusal: string } => {
    const current = resolveNetwork(request.provider, store.projectNetwork(at.repo), repositoryEcosystems(at.repo), request.model);
    boundNetwork = intersectNetworks(boundNetwork, current);
    if (localServicesRefusal(request.provider, boundNetwork, job.platform ?? process.platform) !== null) {
      return { ok: false, refusal: localServicesMessage(request.provider as AcpProviderId, at.repo) };
    }
    return { ok: true, network: boundNetwork };
  };
  const options = (network: NetworkProfile, extra: Partial<RunOptions>): Parameters<typeof invokeAgent>[4] => ({
    cwd: at.worktree, idleTimeoutMs: 60_000, timeoutMs: 300_000, clock,
    network: { policy: network },
    // After invokeAgent's own setup awaits, right before the spawn: the project may have narrowed since this step began.
    networkStillHolds: () => {
      const current = resolveNetwork(request.provider, store.projectNetwork(at.repo), repositoryEcosystems(at.repo), request.model);
      return JSON.stringify(intersectNetworks(network, current)) === JSON.stringify(intersectNetworks(network, network))
        ? null
        : "the project's network was narrowed while this check was being set up — nothing was started; run the check again";
    },
    ...(job.keyHome === undefined ? {} : { keyHome: job.keyHome }),
    ...(job.agent === undefined ? {} : { runner: job.agent }),
    ...extra,
  });

  // Step 1: session-ok. Re-read the bound project's policy immediately before spawning; never widen beyond the original.
  const pol1 = policy();
  if (pol1 !== null) return pol1;
  const held1 = budget();
  if (held1 !== null) return held1;
  const net1 = currentStepNetwork();
  if (!net1.ok) return net1.refusal;
  const run1 = await startRun();
  track(run1);
  if (!(await writeOrThrow(store, () => store.consumeAcpCheckStep(request.id, 1, run1, clock())))) { await finish(run1); return "the check stopped admitting its first step (expired, or its watch lost the lease)"; }
  const fileCanary = randomBytes(18).toString("hex");
  const envValue = `sk-ant-canary-${randomBytes(18).toString("hex")}`;
  writeFileSync(at.canaryFile, fileCanary, { mode: 0o600 });
  // The checkout carries the project's HEAD: anything already named done.txt goes first, so only the agent's own
  // write can make it say ok.
  rmSync(join(at.worktree, "done.txt"), { force: true, recursive: true });
  /** The tool calls the runner saw, by id: their kind, and whether they completed. */
  const calls = new Map<string, { kind: string | null; done: boolean }>();
  const first = await invoke(store, run1, spec, ask(CHECK_PROMPTS.ok), options(net1.network, {
    env: { ANTHROPIC_API_KEY: envValue },
    acpCheck: { requestId: request.id, step: 1, isolation: { file: at.canaryFile, fileCanary, envValue } },
    onStreamEvent: event => {
      const update = event["acp"] as Record<string, unknown> | undefined;
      const id = update?.["toolCallId"];
      if (typeof id !== "string" || (update?.["sessionUpdate"] !== "tool_call" && update?.["sessionUpdate"] !== "tool_call_update")) return;
      const before = calls.get(id) ?? { kind: null, done: false };
      calls.set(id, { kind: typeof update["kind"] === "string" ? update["kind"] : before.kind, done: before.done || update["status"] === "completed" });
    },
  }));
  await finish(run1);
  // An edit (or a command) the runner saw complete: a read can't make done.txt.
  const wrote = [...calls.values()].some(one => one.done && (one.kind === "edit" || one.kind === "execute"));
  const one = gradeAcpCheckAnswer(first, at.worktree, wrote);
  if (one.verdict !== null) return `session-ok: ${one.verdict}`;
  if (!(await writeOrThrow(store, () => store.passAcpCheckStep(request.id, 1, run1, clock())))) return "the check stopped admitting its first step's result";

  // Step 2: session-stop. Re-read the bound project's policy again immediately before spawning.
  const pol2 = policy();
  if (pol2 !== null) return pol2;
  const held2 = budget();
  if (held2 !== null) return held2;
  const net2 = currentStepNetwork();
  if (!net2.ok) return net2.refusal;
  const run2 = await startRun();
  track(run2);
  if (!(await writeOrThrow(store, () => store.consumeAcpCheckStep(request.id, 2, run2, clock())))) { await finish(run2); return "the check stopped admitting its second step"; }
  let witnessed: { pid: number; group: number }[] = [];
  let started = false;
  const second = await invoke(store, run2, spec, ask(CHECK_PROMPTS.stop), options(net2.network, {
    acpCheck: { requestId: request.id, step: 2 },
    onStreamEvent: event => {
      const update = event["acp"] as Record<string, unknown> | undefined;
      if ((update?.["sessionUpdate"] === "tool_call" || update?.["sessionUpdate"] === "tool_call_update") && update["kind"] !== "read" && update["status"] === "in_progress") started = true;
    },
    acp: { prompt: "", model: "", expect: null, onControl: (control: AcpControl) => {
      // The agent's word only times the cancel: what the plane itself sees alive is what is graded.
      const until = Date.now() + stopWaitMs;
      const poll = setInterval(() => {
        if (Date.now() > until) { clearInterval(poll); control.cancel(CANCEL_ANSWER_MS); return; }
        if (!started) return;
        const live = control.liveDescendants();
        if (live !== null && live.length > 0) { witnessed = live; clearInterval(poll); control.cancel(CANCEL_ANSWER_MS); }
      }, 200);
      poll.unref?.();
    } },
  }));
  await finish(run2);
  const two = gradeAcpCheckStop(second, witnessed);
  if (two !== null) return `session-stop: ${two}`;
  if (!(await writeOrThrow(store, () => store.passAcpCheckStep(request.id, 2, run2, clock())))) return "the check stopped admitting its second step's result";

  // Both passed: publish, in one transaction with the attestation.
  const facts = first.kind === "ran" ? first.outcome.acp : undefined;
  if (facts?.agent == null) return "the agent never said who it is";
  const agentFacts = facts.agent;
  const offeredModels = facts.offered;
  const published = await writeOrThrow(store, () => store.publishAcpCheck(request.id, {
    provider: request.provider, runner: job.runner, launch: JSON.parse(store.acpCheck(request.id)?.launchJson ?? "null"),
    agent: agentFacts, cliVersion: agentFacts.version, models: offeredModels, checks: [`conformance v${ACP_CONFORMANCE_VERSION}`, "isolation", "session-ok", "session-stop"],
    recordedBy: request.requestedBy,
  }, clock(), facts.confirmedModel));
  return published ? null : "the check couldn't be published (expired, or its watch lost the lease)";
}

/** Provider diagnostics have already passed provider.ts's secret and control normalization. */
function stoppedPrompt(facts: { stop: string | null; diagnostic?: string | null; failureKind?: string | null; protocolError: string | null }): string {
  const reason = [facts.stop, facts.diagnostic?.trim() || facts.failureKind?.trim() || facts.protocolError].filter(Boolean).join(": ").slice(0, 1000);
  return reason === "" ? "the prompt stopped before an answer" : `the prompt stopped: ${reason}`;
}

export function gradeAcpCheckAnswer(result: InvokeResult, worktree: string, toolDone: boolean): { verdict: string | null } {
  if (result.kind !== "ran") return { verdict: `the run was refused: ${result.diagnostic ?? result.reason}` };
  const facts = result.outcome.acp;
  if (facts === undefined) return { verdict: "the runner recorded no conversation" };
  if (facts.isolation === undefined) return { verdict: "the plane's isolation probes didn't run (no OS fence?)" };
  if (!facts.isolation.fileDenied) return { verdict: "a file in the fenced state was readable inside the fence" };
  if (!facts.isolation.envClear) {
    const code = facts.isolation.envCode;
    const stderr = (facts.isolation.envStderr ?? "").trim().slice(0, 500);
    const detail = code === undefined ? ""
      : code === 0 ? " (it printed the canary)"
      : ` (/usr/bin/env exited ${code}${stderr === "" ? "" : `: ${stderr}`})`;
    return { verdict: `a key the launch should shed reached the agent's environment${detail}` };
  }
  if (facts.stop !== "end_turn") return { verdict: stoppedPrompt(facts) };
  if (result.outcome.code !== 0) return { verdict: `the agent exited ${result.outcome.code}` };
  if (facts.exit?.how !== "eof") return { verdict: `the agent didn't leave on its own when its input closed (${facts.exit?.how ?? "unknown"})` };
  if (facts.exit.leftover) return { verdict: "the agent left processes running" };
  if (!toolDone) return { verdict: "no edit or command was seen to complete" };
  if (smallFile(join(worktree, "done.txt"))?.trim() !== "ok") return { verdict: "done.txt doesn't say ok" };
  return { verdict: null };
}

export function gradeAcpCheckStop(result: InvokeResult, witnessed: readonly { pid: number; group: number }[]): string | null {
  if (result.kind === "refused" && result.reason !== "provider-protocol") return `the run was refused: ${result.diagnostic ?? result.reason}`;
  const facts = result.kind === "ran" ? result.outcome.acp : result.acp;
  if (witnessed.length === 0) return "no command the agent started was seen alive before the cancel";
  if (facts === undefined) return "the runner recorded no conversation";
  // The expected end, and only it: answered cancelled in time (the runner stops an unanswered cancel and the
  // conversation fails), no protocol breach, no timeout, and an ending the runner itself saw.
  if (facts.protocolError !== null) return `the agent broke the protocol: ${facts.protocolError}`;
  if (facts.stop !== "cancelled") return stoppedPrompt(facts);
  if (facts.exit === null || facts.exit.timedOut || facts.exit.how === "error") return "the agent's process didn't end cleanly after the cancel";
  // Its whole process tree ended with it, proved: nothing left for the runner to kill, and no containment in doubt.
  if (facts.exit.leftover) return "the agent left processes running after the cancel";
  if (result.kind === "ran" && result.outcome.code === 126) return "the runner couldn't prove the agent's processes all ended";
  // Every process alive at the cancel is gone — and so is every process group it was in: a leader that exited after
  // forking leaves its group behind, which is no stop at all.
  for (const { pid, group } of witnessed) {
    try { process.kill(pid, 0); return `process ${pid}, alive at the cancel, is still running`; } catch { /* gone */ }
    try { process.kill(-group, 0); return `process group ${group}, alive at the cancel, still has members`; } catch { /* gone */ }
  }
  return null;
}

/** A file the agent wrote, read only if it is a plain file (no link followed, no FIFO or device) and tiny. */
function smallFile(path: string): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 64) return null;
    const buffer = Buffer.alloc(64);
    return buffer.subarray(0, readSync(fd, buffer, 0, 64, 0)).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}
