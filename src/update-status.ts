/**
 * The one update status every surface renders (docs/update-experience.md section A): the state, its primary and
 * secondary lines in the canonical wording, and the facts behind them. `toolroll update --status [--json]`,
 * `toolroll status` and `GET /engine/update` (with its SSE `update.changed`) all read this builder, so they agree.
 *
 * Read-only: it reads the update journal, the cached release check (never the network) and the database's open runs.
 */
import { join } from "node:path";
import { cachedRelease, isNewer, type Release } from "./releases.js";
import {
  countOpenAgents, estimateRestartSeconds, lastCompletedUpdate, replacedRuntime, readRuntimeUpdate, runtimeUpdateEscalatable, runtimeUpdateTerminal,
  STEP_WORDS, UPDATE_STEPS, type RuntimeUpdateJournal, type When,
} from "./toolroll-update.js";
import { lockHeld } from "./update-primitives.js";

const UPDATE_STATES = ["idle", "available", "scheduled", "downloading", "waiting-for-idle", "restarting", "done", "failed", "rolled-back", "needs-attention", "cancelled"] as const;
type UpdateState = typeof UPDATE_STATES[number];

type UpdateStepView = { step: string; label: string; status: "done" | "current" | "pending" };

export type UpdateStatus = {
  version: 1;
  state: UpdateState;
  /** The update's id while one is recorded (active or just finished). */
  id: string | null;
  kind: "update" | "rollback" | null;
  /** The version running now (or, mid-update, the one it is leaving). */
  from: string;
  /** The version offered or being installed; null when nothing is newer. */
  to: string | null;
  security: boolean;
  when: When | null;
  /** When a scheduled update starts (ISO), else null. */
  at: string | null;
  expectedRestartSeconds: number;
  /** Live open agents when idle or available; the carried count for an active or just-finished update. */
  carryingOver: number;
  /** Task ids a waiting-for-idle update waits on. */
  waitingOn: string[];
  steps: UpdateStepView[];
  error: string | null;
  keptAside: string | null;
  notesUrl: string | null;
  rollbackTo: string | null;
  /** Exact completed update journal id that `--rollback` would return from; omitted when rollback is unavailable. */
  rollbackAttemptId?: string | null | undefined;
  cancellable: boolean;
  canEscalateNow: boolean;
  /** The canonical primary and secondary lines (section A), the same words on every surface. */
  primary: string;
  secondary: string;
  /** The one command that acts on this state from a terminal, or null. */
  next: string | null;
  /** Whether an updater holds the update now. */
  running: boolean;
  updatedAt: string | null;
};

/** How long a finished update (failed, cancelled, rolled back, done and not dismissed) is still said before the
 * status returns to available or idle. Needs attention is said until it is resolved. */
const FINISHED_SHOWN_MS = 24 * 60 * 60 * 1000;
const CANCELLABLE = new Set(["scheduled", "verifying", "waiting-for-idle"]);
const RESTARTING = new Set(["backing-up", "rehearsing", "switching", "restarting", "health", "rolling-back"]);
const RELEASES_PAGE = "https://github.com/ap9000/toolroll/releases/tag/";

export type UpdateStatusInput = {
  stateDir: string;
  /** The version this process runs. */
  current: string;
  now: Date;
  /** The release the daily check found (cachedRelease by default); null when none is known. */
  release?: Release | null;
  /** Live open agents (countOpenAgents on the journal's or the state folder's database by default). */
  liveAgents?: () => number;
};

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const firstSentence = (text: string): string => {
  const trimmed = text.trim();
  const at = trimmed.search(/[.!?](\s|$)/);
  return (at >= 0 ? trimmed.slice(0, at) : trimmed).trim();
};
const localTime = (iso: string): string => {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? iso : `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
};

/** The journal's phase as a section A state, or null when the journal says nothing any more (finished long ago). */
function stateOf(j: RuntimeUpdateJournal, now: Date): UpdateState | null {
  const finished = Date.parse(j.finishedAt ?? j.updatedAt);
  const stale = Number.isFinite(finished) && now.getTime() - finished > FINISHED_SHOWN_MS;
  switch (j.phase) {
    case "scheduled": return j.when === "at" && j.at !== null && Date.parse(j.at) > now.getTime() ? "scheduled" : "downloading";
    case "verifying": return "downloading";
    case "waiting-for-idle": return "waiting-for-idle";
    case "needs-attention": return "needs-attention";
    case "complete": return stale || j.seen === true ? null : "done";
    case "refused": return stale ? null : "failed";
    case "restored": return stale ? null : "rolled-back";
    case "cancelled": return stale ? null : "cancelled";
    default: return RESTARTING.has(j.phase) ? "restarting" : null;
  }
}

function stepsOf(j: RuntimeUpdateJournal | null): UpdateStepView[] {
  return UPDATE_STEPS.map(step => {
    if (j === null) return { step, label: STEP_WORDS[step], status: "pending" as const };
    const reached = j.steps.some(one => one.phase === step);
    const status = j.phase === step ? "current" as const : reached || j.phase === "complete" ? "done" as const : "pending" as const;
    return { step, label: STEP_WORDS[step], status };
  });
}

/** The canonical lines for a state (section A's table). */
function updateLines(s: Omit<UpdateStatus, "primary" | "secondary" | "next">, detail = ""): { primary: string; secondary: string; next: string | null } {
  const to = s.to ?? s.from, noun = s.kind === "rollback" ? "Rollback" : "Update", N = s.expectedRestartSeconds, M = s.carryingOver;
  const reason = firstSentence(s.error ?? detail) || "It stopped";
  switch (s.state) {
    case "idle": return { primary: `Toolroll ${s.from} is up to date`, secondary: "", next: null };
    case "available": return {
      primary: `Toolroll ${to} is available${s.security ? " · security fix" : ""}`,
      secondary: M > 0 ? `Brief restart (~${N}s). ${plural(M, "running agent", "running agents")} will continue.` : `Brief restart (~${N}s).`,
      next: "toolroll update --yes",
    };
    case "scheduled": return { primary: `${noun} to ${to} scheduled for ${s.at === null ? "later" : localTime(s.at)}`, secondary: "Work continues normally. Running agents will continue at switch.", next: "toolroll update --now, or toolroll update --cancel" };
    case "downloading": return { primary: s.kind === "rollback" ? `Preparing rollback to ${to}…` : `Downloading and verifying ${to}…`, secondary: `Work continues normally. Expected restart: ~${N}s.`, next: "toolroll update --cancel" };
    case "waiting-for-idle": {
      const shown = s.waitingOn.slice(0, 5).join(", ") + (s.waitingOn.length > 5 ? "…" : "");
      const secondary = s.waitingOn.length > 0
        ? `Waiting on ${plural(s.waitingOn.length, "running agent", "running agents")} (${shown}). New work is not paused.`
        : "Waiting on chat or coding work to finish. New work is not paused.";
      return { primary: `Waiting for idle to update to ${to}`, secondary, next: "toolroll update --now, or toolroll update --cancel" };
    }
    case "restarting": return {
      primary: M > 0 ? `Restarting to ${to} — ${plural(M, "agent", "agents")} will continue` : `Restarting to ${to}`,
      secondary: `Expected restart: ~${N}s. Reconnecting automatically.`, next: null,
    };
    case "done": return {
      primary: s.kind === "rollback" ? `Rolled back to ${to}` : `Updated to ${to}`,
      secondary: M > 0 ? `${plural(M, "agent", "agents")} continued.` : "",
      next: s.rollbackTo === null ? null : "toolroll update --rollback",
    };
    case "failed": return { primary: `${noun} to ${to} did not start`, secondary: `${reason}. Still on ${s.from}; running work was untouched.`, next: "toolroll update --yes" };
    case "rolled-back": return {
      primary: `${noun} to ${to} failed — restored ${s.from}`,
      secondary: `${reason}. ${plural(M, "agent", "agents")} continued on ${s.from}.${s.keptAside === null ? "" : ` Data from the attempt was saved to ${s.keptAside}.`}`,
      next: "toolroll update --yes",
    };
    case "needs-attention": return { primary: `${noun} to ${to} needs attention`, secondary: `${reason}. Run toolroll update --resume, or toolroll update --cancel to clear it${s.keptAside === null ? "" : ` (backup kept at ${s.keptAside})`}.`, next: "toolroll update --resume, or toolroll update --cancel" };
    case "cancelled": return { primary: `${noun} to ${to} cancelled`, secondary: `Still on ${s.from}. Nothing changed.`, next: "toolroll update --yes" };
  }
}

/** The status payload for this installation now. */
export function updateStatus(input: UpdateStatusInput): UpdateStatus {
  let j: RuntimeUpdateJournal | null = null;
  try { j = readRuntimeUpdate(input.stateDir); } catch { j = null; }
  let last: RuntimeUpdateJournal | null = null;
  try { last = lastCompletedUpdate(input.stateDir); } catch { last = null; }
  const release = input.release === undefined ? cachedRelease(input.stateDir) : input.release;
  const newer = release !== null && isNewer(release.version, input.current) ? release : null;
  const live = input.liveAgents ?? (() => countOpenAgents(j?.databaseFile ?? join(input.stateDir, "orders.db")));
  const expectedRestartSeconds = estimateRestartSeconds(input.stateDir);
  const rollbackTo = last !== null && last.to.version === input.current ? replacedRuntime(last).version : null;
  const rollbackAttemptId = rollbackTo !== null && last !== null ? last.id : null;
  const journalState = j === null ? null : stateOf(j, input.now);
  const active = j !== null && !runtimeUpdateTerminal(j.phase);
  const running = j !== null && active ? lockHeld(join(j.stageDir, "worker.sqlite")) : false;

  let base: Omit<UpdateStatus, "primary" | "secondary" | "next">;
  if (j === null || journalState === null) {
    base = {
      version: 1, state: newer === null ? "idle" : "available", id: null, kind: null, from: input.current, to: newer?.version ?? null,
      security: newer?.security ?? false, when: null, at: null, expectedRestartSeconds, carryingOver: live(), waitingOn: [], steps: stepsOf(null),
      error: null, keptAside: null, notesUrl: newer?.url ?? null, rollbackTo, ...(rollbackAttemptId === null ? {} : { rollbackAttemptId }), cancellable: false, canEscalateNow: false, running: false, updatedAt: null,
    };
  } else {
    // The carried count belongs to this update only once it has carried runs over; before that, what is live now.
    const carriedCount = j.carried === undefined ? null : j.carried.adopted + j.carried.closedOut;
    const carryingOver = carriedCount !== null && (journalState === "done" || journalState === "rolled-back" || journalState === "restarting") ? carriedCount : live();
    base = {
      version: 1, state: journalState, id: j.id, kind: j.kind === "rollback" ? "rollback" : "update", from: j.from.version, to: j.to.version,
      security: newer !== null && newer.version === j.to.version ? newer.security : false,
      when: j.when, at: j.at, expectedRestartSeconds, carryingOver,
      waitingOn: journalState === "waiting-for-idle" ? [...(j.waitingOn ?? [])] : [], steps: stepsOf(j),
      error: journalState === "failed" || journalState === "rolled-back" || journalState === "needs-attention" ? (j.error ?? null) : null,
      keptAside: j.keptAside ?? j.backupPath ?? null,
      notesUrl: j.kind === "update" ? `${RELEASES_PAGE}v${j.to.version}` : null,
      rollbackTo, ...(rollbackAttemptId === null ? {} : { rollbackAttemptId }), cancellable: active && CANCELLABLE.has(j.phase), canEscalateNow: runtimeUpdateEscalatable(j), running, updatedAt: j.updatedAt,
    };
    if (journalState === "needs-attention") base.keptAside = j.backupPath ?? j.keptAside ?? null;
    if (journalState === "rolled-back") base.keptAside = j.keptAside ?? null;
  }
  const detail = j === null ? "" : j.detail;
  return { ...base, ...updateLines(base, detail) };
}

/** `toolroll status`'s one update line, for the states worth a line there; null otherwise. */
export function updateSummaryLine(s: UpdateStatus, updateCommand = "toolroll update --yes"): string | null {
  if (s.state === "idle" || s.state === "done" || s.state === "cancelled") return null;
  // needs-attention's secondary line already names toolroll update --resume.
  const next = s.state === "available" ? ` Run ${updateCommand}.${s.notesUrl === null ? "" : ` What's new: ${s.notesUrl}`}` : "";
  return `Update: ${s.primary}${s.primary.endsWith("…") ? "" : "."}${s.secondary === "" ? "" : ` ${s.secondary}`}${next}`;
}

/** `toolroll update --status`'s lines: primary, secondary, then the steps, waiting-on ids, notes and next command. */
export function updateStatusLines(s: UpdateStatus): string[] {
  const lines = [s.primary];
  if (s.secondary !== "") lines.push(s.secondary);
  if (s.state === "downloading" || s.state === "restarting" || s.state === "waiting-for-idle") {
    lines.push(`Steps: ${s.steps.map(one => `${one.status === "done" ? "✓" : one.status === "current" ? "→" : "·"} ${one.label}`).join("  ")}`);
  }
  if (s.state === "done" && s.notesUrl !== null) lines.push(`What's new: ${s.notesUrl}`);
  if (s.next !== null) lines.push(`Next: ${s.next}`);
  return lines;
}

/** What makes an update status change worth notifying or pushing: the parts a person sees (never the clock alone). */
export function updateChangeKey(status: UpdateStatus): string {
  return JSON.stringify([status.state, status.id, status.to, status.rollbackTo, status.rollbackAttemptId, status.primary, status.secondary, status.steps.map(one => one.status), status.waitingOn, status.carryingOver, status.cancellable, status.canEscalateNow]);
}
