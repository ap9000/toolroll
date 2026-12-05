/**
 * `toolroll update`: preview first, `--yes` to act (toolroll-update.ts does
 * the work). `--now` refuses while work runs; `--when-idle` (the default)
 * pauses new work and waits for running work; `--at HH:MM` waits for that
 * time first. `--rollback` returns to the previous runtime and its backup.
 */
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { installMethod } from "./install-method.js";
import { isNewer, latestVersionNow } from "./releases.js";
import { databasePath } from "./store.js";
import { neverAnswered, unreachableWhy } from "./unreachable.js";
import { PACKAGE_VERSION } from "./version.js";
import {
  currentRuntime, driftFact, lastCompletedUpdate, machineSystem, serviceDrift, requestRuntimeUpdateCancel, resumeRuntimeUpdate, retireUpdateJob,
  runtimeUpdateStatus, startRuntimeRollback, startRuntimeUpdate, type RuntimeRef, type UpdateSystem, type When,
} from "./toolroll-update.js";

/** Loaded on first use (as backup.ts and store.ts do), so modules that only import this one (the console,
 * and tests that load it in a browser-like environment) never need `node:sqlite` itself. */
function sqlite(): typeof import("node:sqlite") {
  return createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
}


export const UPDATE_HELP = `toolroll update                 preview updating to the latest release
toolroll update --yes           update: verify, let running work finish, back up, rehearse, switch, restart, check
  --version X                   a specific release instead of the latest
  --quick                       pause new work, stop running agents safely with work kept, and resume them after
  --when-idle                   pause new work and wait for running work (the default)
  --now                         refuse if any work is running
  --at HH:MM                    wait until then (e.g. --at 03:00)
  --allow-downgrade             with --version, go back to an older release
toolroll update --rollback [--yes]   return to the previous version and its database backup
toolroll update --status | --resume | --cancel
Releases 0.9.105 and earlier don't start on a Node whose SQLite is 3.54 or newer (Node 22.23, 24.22, 26.13 and later).`;

/** Releases up to 0.9.105 read the Tasks list in one statement SQLite 3.54 refuses ("VIEWs and/or subqueries nested too
 * deep"), so on a Node that bundles 3.54 or newer they can't start: going back to one is refused, with why. */
export function oldReleaseProblem(target: string, sqlite: string | undefined): string | null {
  const [major = 0, minor = 0] = (sqlite ?? "").split(".").map(part => Number.parseInt(part, 10) || 0);
  if ((major < 3 || (major === 3 && minor < 54)) || isNewer(target, "0.9.105")) return null;
  return `Toolroll ${target} can't start on this Node: its SQLite (${sqlite}) refuses that release's Tasks list ("VIEWs and/or subqueries nested too deep"). Releases 0.9.105 and earlier need a Node whose SQLite is older than 3.54, such as Node 22.22.0.`;
}

export type UpdateCliDeps = {
  system?: UpdateSystem;
  current?: RuntimeRef;
  method?: ReturnType<typeof installMethod>;
  latest?: () => Promise<{ version: string }>;
  databaseFile?: string;
  /** Where the console's one-off update job's definition lives (tests). */
  home?: string;
  /** The running Node's SQLite version (tests); it decides whether an old release can start here (oldReleaseProblem). */
  sqlite?: string;
};

export async function runUpdateCommand(args: readonly string[], write: (line: string) => void, deps: UpdateCliDeps = {}): Promise<number> {
  const has = (name: string) => args.includes(`--${name}`);
  const value = (name: string) => { const at = args.indexOf(`--${name}`); return at >= 0 ? args[at + 1] : undefined; };
  const known = new Set(["--yes", "--quick", "--now", "--when-idle", "--at", "--version", "--rollback", "--resume", "--cancel", "--status", "--by", "--db", "--id", "--allow-downgrade", "--help"]);
  const unknown = args.filter((arg, i) => arg.startsWith("--") && !known.has(arg) && !["--at", "--version", "--by", "--db", "--id"].includes(args[i - 1] ?? ""));
  if (has("help")) { write(UPDATE_HELP); return 0; }
  if (unknown.length > 0) { write(`Unknown option ${unknown[0]}.\n${UPDATE_HELP}`); return 2; }
  const modes = ["quick", "now", "when-idle", "at"].filter(has);
  if (modes.length > 1) { write("Choose one of --quick, --now, --when-idle or --at."); return 2; }
  const at = value("at");
  if (has("at") && !/^([01]\d|2[0-3]):[0-5]\d$/.test(at ?? "")) { write("--at takes a time like 03:00."); return 2; }
  const when: When = has("quick") ? "quick" : has("now") ? "now" : has("at") ? "at" : "when-idle";
  const databaseFile = deps.databaseFile ?? value("db") ?? databasePath(process.env, homedir());
  const stateDir = dirname(databaseFile);
  const actor = value("by") ?? userInfo().username;
  const current = deps.current ?? currentRuntime(PACKAGE_VERSION);
  const system = () => deps.system ?? machineSystem(deps.home);

  if (has("status")) {
    const status = runtimeUpdateStatus(stateDir, system().now());
    const j = status.journal;
    if (!j) { write("No update has run here."); return 0; }
    const estimate = status.drainEstimate ? ` ${status.drainEstimate.words}.` : "";
    write(`${j.kind === "update" ? "Update" : "Rollback"} ${j.from.version} → ${j.to.version}: ${j.phase}. ${j.detail}${estimate}`);
    return 0;
  }
  if (has("cancel")) { write(requestRuntimeUpdateCancel(stateDir)); return 0; }
  if (has("resume")) {
    // The console's job names its journal: it resumes that update or nothing, then removes its own definition.
    const id = value("id");
    if (has("id") && !/^[a-f0-9-]{36}$/.test(id ?? "")) { write("--id takes the update's id."); return 2; }
    try {
      const outcome = await resumeRuntimeUpdate(stateDir, system(), id);
      write(outcome.message); return outcome.ok ? 0 : 1;
    } finally { if (id !== undefined) retireUpdateJob(id, deps.home); }
  }

  const method = deps.method ?? installMethod(join(current.dist, "bin.js"));
  if (method.kind === "npx") { write("npx runs the latest Toolroll each time, so this one is current. Nothing to update."); return 0; }
  if (method.kind === "source") { write("This Toolroll runs from a source checkout. Update it with git; toolroll update replaces installed releases only."); return 1; }
  if (method.kind === "desktop") { write("This Toolroll is the Toolroll app, which updates as a whole app. Update it from the Toolroll app."); return 1; }

  if (has("rollback")) {
    const last = lastCompletedUpdate(stateDir);
    if (!last) { write("There is no completed update to roll back."); return 1; }
    const old = oldReleaseProblem(last.from.version, deps.sqlite ?? process.versions.sqlite);
    if (old !== null) { write(old); return 1; }
    if (!has("yes")) {
      write(`Roll back ${last.to.version} → ${last.from.version}, with the database as it was before the update (${last.finishedAt?.slice(0, 16).replace("T", " ") ?? "unknown"} UTC).`);
      const since = recordsSince(databaseFile, last.finishedAt ?? last.updatedAt);
      if (since > 0) write(`${since} ledger ${since === 1 ? "entry was" : "entries were"} recorded since then. They are set aside in a backup of the current database, not merged back.`);
      write("New work pauses and running work finishes first. Add --yes to roll back.");
      return 0;
    }
    const outcome = await startRuntimeRollback({ stateDir, databaseFile, current, actor, when }, system());
    write(outcome.message); return outcome.ok ? 0 : 1;
  }

  let version = value("version");
  if (version === undefined) {
    try { version = (await (deps.latest ?? latestVersionNow)()).version; }
    catch (error) {
      write(neverAnswered(error) ? `Couldn't reach the release server: ${unreachableWhy(error, 10)}. Nothing was changed.` : `Could not read the latest release: ${(error as Error).message}. Nothing was changed.`);
      return 1;
    }
  }
  // The service may run another build than this command (it drifted): the update brings it along, and a command that
  // is already current reinstalls its own release, verified, so both run one build.
  const drift = serviceDrift(system().serviceUnit(current, databaseFile), current);
  const driftLine = drift === null ? null : driftFact(drift.service, current);
  if (version === current.version && drift === null) { write(`Toolroll ${version} is current.`); return 0; }
  if (version === current.version) {
    if (!has("yes")) {
      write(driftLine!);
      write(`Add --yes to bring them together: Toolroll ${version} is downloaded again and verified as an update is, ${when === "now" ? "refusing if any work is running" : when === "quick" ? "stopping running agents with their work kept and resuming them after" : "running work finishes first"}, the database is backed up and rehearsed, and the service and the toolroll command are pointed at it.`);
      return 0;
    }
    if (when === "at") write(`Waiting until ${at}. Keep this running.`);
    const outcome = await startRuntimeUpdate({ stateDir, databaseFile, current, actor, version, when, at: at ?? null, realign: true }, system());
    write(outcome.message);
    return outcome.ok ? 0 : 1;
  }
  const downgrade = !isNewer(version, current.version);
  if (downgrade && !has("allow-downgrade")) { write(`Toolroll ${version} is older than ${current.version}. Add --allow-downgrade to go back to it.`); return 1; }
  const old = downgrade ? oldReleaseProblem(version, deps.sqlite ?? process.versions.sqlite) : null;
  if (old !== null) { write(old); return 1; }
  if (!has("yes")) {
    write(`Update Toolroll ${current.version} → ${version}.`);
    if (driftLine !== null) write(`${driftLine} This update moves both to ${version}.`);
    write(`${when === "now" ? "Refuses if any work is running" : when === "quick" ? "Pauses new work, stops running agents at a safe point with their work kept, and resumes them after the update" : when === "at" ? `Waits until ${at}, then pauses new work and lets running work finish` : "Pauses new work and lets running work finish"}; verifies the package came from ap9000/toolroll's publish workflow; backs up and rehearses the database; keeps ${current.version} for toolroll update --rollback.`);
    write("Add --yes to update.");
    return 0;
  }
  if (when === "at") write(`Waiting until ${at}. Keep this running, or schedule it from Settings → Updates in the console.`);
  const outcome = await startRuntimeUpdate({ stateDir, databaseFile, current, actor, version, when, at: at ?? null, allowDowngrade: downgrade }, system());
  write(outcome.message);
  return outcome.ok ? 0 : 1;
}

function recordsSince(databaseFile: string, since: string): number {
  try {
    const db = new (sqlite().DatabaseSync)(databaseFile, { readOnly: true });
    try { return Number(db.prepare("SELECT count(*) n FROM action_ledger WHERE at > ? AND action NOT LIKE 'toolroll %'").get(since)?.["n"] ?? 0); } finally { db.close(); }
  } catch { return 0; }
}
