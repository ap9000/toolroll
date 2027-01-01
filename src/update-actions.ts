/**
 * The update's acts as every surface asks for them: start (now, when idle, at HH:MM), escalate a waiting update to now,
 * cancel, roll back and check. Settings → Updates' forms and the engine API's /engine/update routes call exactly these,
 * so a refusal or a started update reads the same everywhere. Each act records a journal and launches the one updater
 * job (toolroll update --resume --id); none pauses work.
 */
import { cachedRelease, isNewer, type Release } from "./releases.js";
import type { InstallMethod } from "./install-method.js";
import {
  abandonRuntimeUpdate, prepareRuntimeRollback, prepareRuntimeUpdate, readRuntimeUpdate, requestRuntimeUpdateCancel, requestRuntimeUpdateNow,
  runtimeUpdateEscalatable, runtimeUpdateTerminal, type RuntimeRef, type RuntimeUpdateJournal, type When,
} from "./toolroll-update.js";

const UPDATE_WHEN = ["now", "when-idle", "at"] as const;
export const DEFAULT_UPDATE_AT = "03:00";
const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;
const VERSION = /^\d+\.\d+\.\d+$/;

export type UpdateActDeps = {
  stateDir: string;
  databaseFile: string;
  current: RuntimeRef;
  method: InstallMethod;
  actor: string;
  now: Date;
  /** Starts the updater job for a prepared journal (launchRuntimeUpdate). */
  launch: (args: { databaseFile: string; id: string }) => Promise<void>;
  /** The release the daily check found (cachedRelease by default). */
  release?: Release | null;
};

/** What a surface asks for: when, and for `at` the local time. `escalate`: Update now for a waiting update.
 * `expectedAttemptId` / `expectedPriorId`: when provided (paired-device passkey acts), enforced under lock so an
 * approval for attempt N can never apply to attempt N+1. */
export type UpdateRequest = {
  when?: string | null;
  at?: string | null;
  version?: string | null;
  escalate?: boolean;
  expectedAttemptId?: string;
  expectedPriorId?: string | null;
};

export type UpdateActResult = {
  ok: boolean;
  /** One word a client can branch on when refused. */
  error: "method" | "request" | "version" | "busy" | "past-switch" | "nothing" | "launch" | "stale" | null;
  message: string;
  id: string | null;
};

const refused = (error: NonNullable<UpdateActResult["error"]>, message: string): UpdateActResult => ({ ok: false, error, message, id: null });
const readJournal = (stateDir: string): RuntimeUpdateJournal | null => { try { return readRuntimeUpdate(stateDir); } catch { return null; } };

/** Why this install can't take an update from here, or null. */
function methodRefusal(method: InstallMethod): string | null {
  if (method.kind === "npx") return "npx runs the latest release each time; there is nothing to update.";
  if (method.kind === "desktop") return "This Toolroll is the Toolroll app, which updates as a whole app. Update it from the Toolroll app.";
  if (method.kind === "source") return "This Toolroll runs from a source checkout. Update it with git.";
  return null;
}

async function launched(deps: UpdateActDeps, j: RuntimeUpdateJournal, done: string): Promise<UpdateActResult> {
  try { await deps.launch({ databaseFile: deps.databaseFile, id: j.id }); }
  catch (error) {
    const why = `The update could not start: ${(error as Error).message}`;
    abandonRuntimeUpdate(deps.stateDir, j.id, why, deps.now);
    return refused("launch", why);
  }
  return { ok: true, error: null, message: done, id: j.id };
}

/** Start an update (or, with `escalate` or a plain Update now while one waits, end that wait). Never pauses work. */
export async function requestUpdate(deps: UpdateActDeps, request: UpdateRequest): Promise<UpdateActResult> {
  const active = readJournal(deps.stateDir);
  const waiting = active !== null && !runtimeUpdateTerminal(active.phase);
  const freshBound = request.expectedPriorId !== undefined;
  // A fresh-start-bound request (e.g. paired-device approval with expectedPriorId) never silently escalates an
  // active attempt that appeared after authorization; explicit escalation must be bound to that attempt's id.
  const implicitEscalate = !freshBound && waiting && request.when === "now" && runtimeUpdateEscalatable(active);
  if (request.escalate === true || implicitEscalate) {
    if (request.escalate === true && freshBound && request.expectedAttemptId === undefined) {
      return refused("stale", "Escalating a waiting update requires its exact attempt id.");
    }
    const asked = requestRuntimeUpdateNow(deps.stateDir, deps.now, request.expectedAttemptId);
    if (asked.stale === true) return refused("stale", asked.message);
    return asked.ok ? { ok: true, error: null, message: asked.message, id: active?.id ?? null } : refused(waiting ? "past-switch" : "nothing", asked.message);
  }
  if (freshBound && waiting) {
    return refused("stale", "An update is already under way since you confirmed. Refresh and try again.");
  }
  const method = methodRefusal(deps.method);
  if (method !== null) return refused("method", method);
  const when = UPDATE_WHEN.find(one => one === (request.when ?? "now")) as When | undefined;
  if (when === undefined) return refused("request", "Choose when to update: now, when idle, or at a time.");
  const at = when === "at" ? (request.at ?? DEFAULT_UPDATE_AT) : null;
  if (at !== null && !HH_MM.test(at)) return refused("request", "Choose a time like 03:00.");
  const release = deps.release === undefined ? cachedRelease(deps.stateDir) : deps.release;
  const version = request.version ?? (release !== null && isNewer(release.version, deps.current.version) ? release.version : null);
  if (version === null) return refused("version", `Toolroll ${deps.current.version} is current. Check for updates first.`);
  if (!VERSION.test(version)) return refused("request", `${version} is not a release version (x.y.z).`);
  if (!isNewer(version, deps.current.version)) return refused("version", `Toolroll ${version} is not newer than ${deps.current.version}. To go back, roll back instead.`);
  if (waiting) return refused("busy", `An update to ${active.to.version} is already under way.`);
  const prepared = prepareRuntimeUpdate({
    stateDir: deps.stateDir, databaseFile: deps.databaseFile, current: deps.current, actor: deps.actor, version, when, at,
    ...(request.expectedPriorId === undefined ? {} : { expectedPriorId: request.expectedPriorId }),
  }, deps.now);
  if ("refused" in prepared) return refused(prepared.stale === true ? "stale" : "busy", prepared.refused);
  const done = when === "at" ? `Update to ${version} scheduled for ${at}. Work continues normally.`
    : when === "when-idle" ? `Update to ${version} will start when no agent is running. New work is not paused.`
    : `Updating to ${version}. Running agents will continue.`;
  return launched(deps, prepared, done);
}

/** Cancel an update that has not reached the switch. */
export function cancelUpdate(deps: Pick<UpdateActDeps, "stateDir" | "now">, opts?: { expectedAttemptId?: string }): UpdateActResult {
  const active = readJournal(deps.stateDir);
  if (active === null || runtimeUpdateTerminal(active.phase)) {
    return opts?.expectedAttemptId !== undefined
      ? refused("stale", "That update attempt is no longer active. Nothing was cancelled.")
      : refused("nothing", "No update is in progress.");
  }
  if (opts?.expectedAttemptId !== undefined && active.id !== opts.expectedAttemptId) {
    return refused("stale", "A different update is saved now. Nothing was cancelled.");
  }
  const message = requestRuntimeUpdateCancel(deps.stateDir, deps.now, opts?.expectedAttemptId === undefined ? {} : { expectedId: opts.expectedAttemptId });
  // requestRuntimeUpdateCancel says "Cancelled …" (it held the lock) or "Cancelling …" (the updater stops at its next wait).
  const cancelled = /^Cancell(ed|ing) /.test(message);
  if (cancelled) return { ok: true, error: null, message, id: active.id };
  if (message.startsWith("A different update was saved")) return refused("stale", message);
  return refused("past-switch", message);
}

/** Return to the version and database backup the last completed update replaced. */
export async function rollbackUpdate(deps: UpdateActDeps, opts?: { expectedAttemptId?: string; expectedVersion?: string }): Promise<UpdateActResult> {
  const method = methodRefusal(deps.method);
  if (method !== null) return refused("method", method);
  const prepared = prepareRuntimeRollback({
    stateDir: deps.stateDir, databaseFile: deps.databaseFile, actor: deps.actor, when: "now",
    ...(opts?.expectedAttemptId === undefined ? {} : { expectedAttemptId: opts.expectedAttemptId }),
    ...(opts?.expectedVersion === undefined ? {} : { expectedVersion: opts.expectedVersion, expectedCurrent: deps.current.version }),
  }, deps.now);
  if ("refused" in prepared) return refused(prepared.stale === true ? "stale" : /already/.test(prepared.refused) ? "busy" : "nothing", prepared.refused);
  return launched(deps, prepared, `Rolling back to ${prepared.to.version}. Running agents carry over when it supports it, or stop safely with their work kept.`);
}

/** Ask the release server now (the daily check's own read); never downloads anything. */
export async function checkForUpdate(current: string, check: () => Promise<Release | null>): Promise<UpdateActResult> {
  let release: Release | null;
  try { release = await check(); } catch (error) { return refused("nothing", `Couldn't check for updates: ${(error as Error).message}`); }
  if (release === null) return refused("nothing", "Couldn't reach the release server. Nothing was changed.");
  return { ok: true, error: null, message: isNewer(release.version, current) ? `Toolroll ${release.version} is available.` : `Toolroll ${current} is up to date.`, id: null };
}
