/**
 * What a running agent did last, recorded and read (live tasks).
 *
 * The recorder sits beside the live log on the agent's stream and keeps one
 * row per run: a fixed kind from live.ts's vocabulary and when. No text, no
 * tool names, no arguments are ever kept, so nothing here can leak a secret.
 * The reader picks the newer of that row and the run's latest progress
 * checkpoint, and asks the runner's heartbeat whether the worker still
 * answers. Neither side reads or stats a live-log file.
 */
import { ACTIVITY_WORDS, nowLineOf, phaseOf, shorten, type NowCard, type NowFacts, type RunActivity } from "./activity-line.js";
import { REVIEW_OFFLINE } from "./needs-you.js";
import { reviewPartOf } from "./review-switch.js";
import { liveActivityKind, type LiveActivityKind } from "./live.js";
import { fileOverlapOf } from "./file-overlap.js";
import { isAlive } from "./runner.js";
import { safeProgress } from "./live-records.js";
import { wasInterrupted } from "./run-ending.js";
import type { Run, Store, Task } from "./store.js";

/** At most one write per run this often while the kind stays the same: the age is in seconds, not milliseconds. */
const SAME_KIND_EVERY_MS = 5_000;

type Observer = { observe(event: Record<string, unknown>): void; close(): void };

/** Watch a run's stream for what the agent does, alongside its live log (which may be null). Fail-soft: a write
 * that fails never touches the run. */
export function withRunActivity(liveLog: Observer | null, store: Pick<Store, "recordRunActivity">, run: number, clock: () => Date): Observer {
  let last: { kind: LiveActivityKind; at: number } | null = null;
  return {
    observe(event) {
      // Timestamp the kind first so it cannot hide a more specific step from the same event.
      try {
        const kind = liveActivityKind(event);
        if (kind === null) return;
        const now = clock();
        if (last !== null && last.kind === kind && now.getTime() - last.at < SAME_KIND_EVERY_MS) return;
        store.recordRunActivity(run, kind, now);
        last = { kind, at: now.getTime() };
      } catch { /* display state: the next event tries again */ }
      finally { liveLog?.observe(event); }
    },
    close() { liveLog?.close(); },
  };
}

/** Read the display snapshot with the existing activity query. No task page reads a live file. */
export function runActivityOf(store: Store, run: Pick<Run, "id" | "runner" | "startedAt"> & Partial<Run>, now: Date, localLive = false): RunActivity {
  const recorded = store.runActivity(run.id, now);
  let what = ACTIVITY_WORDS["started"]!, at = run.startedAt;
  if (recorded.kind !== null && recorded.at !== null && recorded.at >= at) { what = ACTIVITY_WORDS[recorded.kind] ?? ACTIVITY_WORDS["tool"]!; at = recorded.at; }
  if (recorded.progressAt !== null && recorded.progressAt > at) { what = ACTIVITY_WORDS["progress"]!; at = recorded.progressAt; }
  const worker = run.finishedAt ? undefined : store.getRunner(run.runner)?.runner;
  const online = worker === undefined ? (run.role ?? recorded.role) !== "reviewer" || !!run.finishedAt : isAlive(worker, now);
  const activity: RunActivity = { what, at, worker: online ? "online" : "offline" };
  // Earlier writers could leave a note without a status. Old fleet clients read that field verbatim.
  if (recorded.snapshot?.said == null && recorded.snapshot?.saidNote) {
    const note = safeProgress(recorded.snapshot.saidNote);
    if (note) activity.legacyNote = note;
  }
  const overlap = run.finishedAt ? undefined : fileOverlapOf(store, run.id).fileOverlap;
  if (run.role || recorded.snapshot || overlap) activity.now = projectNow(run, recorded, activity, now, localLive);
  if (activity.now?.reason.code === "reviewing") {
    const part = reviewPartOf(store, run.id);
    if (part) activity.now.text = `Reviewing, ${part}`;
  }
  if (activity.now && overlap) activity.now.fileOverlap = overlap;
  return activity;
}

function projectNow(run: Pick<Run, "startedAt"> & Partial<Run>, saved: ReturnType<Store["runActivity"]>, activity: RunActivity, clock: Date, localLive: boolean): NowCard {
  const board = saved.snapshot;
  const prose = (raw?: string | null) => safeProgress(raw, localLive && saved.commands);
  const items = board?.plan.map(item => ({
    status: run.finishedAt && item.status === "active" ? "todo" as const : item.status,
    text: prose(item.text) || "Plan item",
  })) ?? [];
  const index = items.findIndex(item => item.status === "active");
  const plan = items.length ? { done: items.filter(item => item.status === "done").length, total: items.length, items,
    ...(index < 0 ? {} : { active: items[index]!.text, index: index + 1 }) } : null;
  const phase = phaseOf(saved.phase);
  const role = saved.role;
  let lastSignalAt = [activity.at, board?.stateAt, board?.transcriptAt, board?.saidAt, board?.toolAt, board?.stepAt]
    .filter((at): at is string => !!at && Number.isFinite(Date.parse(at)) && Date.parse(at) <= clock.getTime()).sort().at(-1) ?? run.startedAt;
  const step = board?.stepText && board.stepAt && board.stepAt >= activity.at ? prose(board.stepText) || activity.what
    : activity.what === ACTIVITY_WORDS["started"] ? "" : activity.what;
  const intent = board?.intentItem && plan?.index && board.intentItem !== plan.index ? "" : prose(board?.intentText);
  const make = (state: NowFacts["state"], code: string, text: string, since = lastSignalAt): NowCard => {
    const reason = { code, text: shorten(text, 120), since, ...(code === "agent-blocked" && board?.blockedOn ? { on: board.blockedOn } : {}) };
    const line = nowLineOf({ state, reason, lastSignalAt, now: clock.getTime(), step,
      ...(plan ? { plan } : {}), ...(intent && board?.intentAt ? { intent: { text: intent, at: board.intentAt } } : {}) });
    return { ...line, state, reason, lastSignalAt, ...(index >= 0 && board?.activeStepAt ? { activeStepAt: board.activeStepAt } : {}), helpers: { active: null }, ...(board?.diffFiles != null ? { changedFiles: board.diffFiles } : {}), ...(step ? { step } : {}) };
  };
  if (run.finishedAt) {
    lastSignalAt = run.finishedAt;
    if (run.outcome === "parked") return make("waiting-you", "question", "Waiting for an answer");
    if (run.outcome === "built" || run.outcome === "no-change") return make("done", run.outcome,
      prose(run.handoff) || (run.outcome === "built" ? "Saved the result for review" : "No changes needed"));
    if (wasInterrupted({ outcome: run.outcome ?? null, reason: run.reason ?? null })) return make("stopped", "interrupted", saved.stopping ? "Stopped by request" : "The run was interrupted");
    return make("failed", "failed", "Failed: " + (prose(run.reason) || "The agent could not finish"));
  }
  if (saved.question) return make("waiting-you", "question", prose(saved.question) || "Waiting for an answer");
  if (saved.paused) return make("paused", "paused-by-you", "Paused by request", saved.paused);
  if (saved.stopping) return make("stopping", "stop-requested", "Waiting for the agent to stop", saved.stopping);
  if (activity.worker === "offline") return make("blocked", "worker-offline", role === "reviewer" ? REVIEW_OFFLINE : "Worker offline" + (step ? " · " + step : ""));
  if (role === "reviewer") {
    const action = saved.kind === "command" ? "Running a check" : saved.kind === "message" ? "Writing findings"
      : saved.kind === "search" ? "Searching the code" : "Reading the changes";
    return make("running", "reviewing", action);
  }
  if (phase && saved.phase !== "agent-running") return make("running", "phase:" + saved.phase, phase.live);
  if (board?.said === "blocked") return make("blocked", "agent-blocked", "Blocked: " + (prose(board.saidNote) || "the agent needs help"), board.saidAt ?? lastSignalAt);
  if (board?.stuckAt) return make("blocked", "quiet", "Quiet · " + (step || "No steps yet"), board.stuckAt);
  if (board?.toolAt && clock.getTime() - Date.parse(board.toolAt) >= 60_000)
    return make("running", "tool-open", board.toolKind === "command" ? "Running a command" : "Waiting on a tool", board.toolAt);
  const start = role === "planner" ? "Drafting the plan" : role === "reviewer" ? "Reviewing the result" : role === "scout" ? "Investigating the task" : "No steps yet";
  return make("running", "phase:agent-running", step || activity.legacyNote || start);
}

export function taskRunsOf(runs: Run[]) {
  const liveRun = runs.find(one => one.finishedAt === null) ?? null;
  const finishedBuild = runs.find(one => one.finishedAt !== null && (one.role === "builder" || one.role === "scout")) ?? null;
  return { liveRun, finishedBuild };
}

/** A queued revision must not inherit its previous attempt's line. Use the caller's existing dispatch diagnosis. */
export function taskNowOf(store: Store, task: Task, run: Run | null, now: Date,
  status?: { token: string; detail: string; label: string },
  preparing?: { phase: string; label: string; startedAt: string | null } | null, localLive = false): NowCard {
  if (run && (!run.finishedAt || (task.state !== "queued" && task.state !== "cancelled"))) return runActivityOf(store, run, now, localLive).now!;
  const code = preparing?.phase ?? status?.token ?? task.state;
  const state = preparing ? "starting" : task.state === "cancelled" ? "stopped" :
    ["waiting-decision", "needs-approval", "needs-scope"].includes(code) ? "waiting-you" : task.state;
  const lastSignalAt = preparing?.startedAt ?? task.updatedAt;
  const text = safeProgress(preparing?.label ?? status?.detail) || safeProgress(status?.label) ||
    (state === "queued" ? "Waiting for a worker" : state === "stopped" ? "Task cancelled" :
      state === "done" ? "Task complete" : state === "failed" ? "Task failed" : "Preparing the task");
  const reason = { code, text, since: lastSignalAt };
  return { ...nowLineOf({ state, reason, lastSignalAt, now: now.getTime() }), state, reason, lastSignalAt, helpers: { active: null } };
}
