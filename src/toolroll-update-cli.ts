/**
 * `toolroll update`: preview first, `--yes` to act (toolroll-update.ts does
 * the work). `--now` (the default) starts immediately and carries running
 * agents over; `--when-idle` waits until no run is live without pausing
 * admission; `--at HH:MM` waits for that time first. `--rollback` returns to
 * the previous runtime and its backup.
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
  cancelRuntimeUpdate, currentRuntime, driftFact, lastCompletedUpdate, machineSystem, serviceDrift, resumeRuntimeUpdate, retireUpdateJob,
  readRuntimeUpdate, replacedRuntime, requestRuntimeUpdateNow, runtimeUpdateEscalatable, startRuntimeRollback, startRuntimeUpdate, unitFormatForPath, unitNode, type RuntimeRef, type UpdateSystem, type When,
} from "./toolroll-update.js";
import { updateStatus, updateStatusLines } from "./update-status.js";
import { isPatchedNodeSqlite, nodeCandidates, nodeSqliteWarning, nodeSwitchRefusal, readNodeRuntime } from "./engine-sqlite-floor.js";
import { readFileSync } from "node:fs";

/** Loaded on first use (as backup.ts and store.ts do), so modules that only import this one (the console,
 * and tests that load it in a browser-like environment) never need `node:sqlite` itself. */
function sqlite(): typeof import("node:sqlite") {
  return createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
}


export const UPDATE_HELP = `toolroll update                 preview updating to the latest release
toolroll update --yes           update: verify, snapshot, switch, restart, adopt running work, health check
  --version X                   a specific release instead of the latest
  --now                         start immediately and carry running agents over (the default)
  --when-idle                   wait until no agent, chat turn or coding session is live (new work is not paused), then update
  --at HH:MM                    wait until then (e.g. --at 03:00)
  --allow-downgrade             with --version, go back to an older release
  --node PATH                   run the service on this Node from now on (it must have a patched SQLite: Node 22.23+, 24.21+ or 26)
toolroll update --now           while an update is scheduled or waiting for idle: update now; running agents continue
toolroll update --rollback [--yes]   return to the previous version and its database backup
toolroll update --status [--json]    the update's state in the console's words (--json: GET /engine/update's payload)
toolroll update --resume | --cancel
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
  const known = new Set(["--yes", "--now", "--when-idle", "--at", "--version", "--rollback", "--resume", "--cancel", "--status", "--json", "--by", "--db", "--id", "--allow-downgrade", "--node", "--help"]);
  const unknown = args.filter((arg, i) => arg.startsWith("--") && !known.has(arg) && !["--at", "--version", "--by", "--db", "--id", "--node"].includes(args[i - 1] ?? ""));
  if (has("help")) { write(UPDATE_HELP); return 0; }
  if (unknown.length > 0) { write(`Unknown option ${unknown[0]}.\n${UPDATE_HELP}`); return 2; }
  const modes = ["now", "when-idle", "at"].filter(has);
  if (modes.length > 1) { write("Choose one of --now, --when-idle or --at."); return 2; }
  const at = value("at");
  if (has("at") && !/^([01]\d|2[0-3]):[0-5]\d$/.test(at ?? "")) { write("--at takes a time like 03:00."); return 2; }
  const when: When = has("when-idle") ? "when-idle" : has("at") ? "at" : "now";
  const databaseFile = deps.databaseFile ?? value("db") ?? databasePath(process.env, homedir());
  const stateDir = dirname(databaseFile);
  const actor = value("by") ?? userInfo().username;
  const current = deps.current ?? currentRuntime(PACKAGE_VERSION);
  const system = () => deps.system ?? machineSystem(deps.home);

  if (has("status")) {
    // The same builder as GET /engine/update and toolroll status: one state, in the same words everywhere.
    const status = updateStatus({ stateDir, current: current.version, now: system().now() });
    if (has("json")) { write(JSON.stringify(status)); return 0; }
    for (const line of updateStatusLines(status)) write(line);
    return 0;
  }
  // --now while an update is scheduled or waiting for idle: it stops waiting and takes the same adopt-and-switch path.
  if (has("now") && !has("version") && !has("rollback")) {
    let waiting = null;
    try { waiting = readRuntimeUpdate(stateDir); } catch { waiting = null; }
    if (runtimeUpdateEscalatable(waiting)) {
      const asked = requestRuntimeUpdateNow(stateDir, system().now());
      write(asked.message); return asked.ok ? 0 : 1;
    }
  }
  if (has("cancel")) {
    const cancelled = await cancelRuntimeUpdate(stateDir, system(), { current, actor });
    write(cancelled.message);
    return cancelled.ok ? 0 : 1;
  }
  if (has("resume")) {
    // The console's job names its journal: it resumes that update or nothing, then removes its own definition.
    const id = value("id");
    if (has("id") && !/^[a-f0-9-]{36}$/.test(id ?? "")) { write("--id takes the update's id."); return 2; }
    try {
      const outcome = await resumeRuntimeUpdate(stateDir, system(), id);
      if (outcome.warning !== undefined) write(`Warning: ${outcome.warning}`);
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
    const back = replacedRuntime(last);
    const old = oldReleaseProblem(back.version, deps.sqlite ?? process.versions.sqlite);
    if (old !== null) { write(old); return 1; }
    if (!has("yes")) {
      write(`Roll back ${last.to.version} → ${back.version}, with the database as it was before the update (${last.finishedAt?.slice(0, 16).replace("T", " ") ?? "unknown"} UTC).`);
      const since = recordsSince(databaseFile, last.finishedAt ?? last.updatedAt);
      if (since > 0) write(`${since} ledger ${since === 1 ? "entry was" : "entries were"} recorded since then. They are set aside in a backup of the current database, not merged back.`);
      write("Running agents carry over when supported, or stop safely with their work kept. Add --yes to roll back.");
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
  const serviceUnit = system().serviceUnit(current, databaseFile);
  const drift = serviceDrift(serviceUnit, current);
  const driftLine = drift === null ? null : driftFact(drift.service, current);
  // The Node the service runs now, and the one it will run (`--node`):
  // - `--node <path>` is validated strictly (must run, match arch, and have a patched SQLite).
  // - Without `--node`, an unpatched service Node warns once (listing candidate Nodes without executing them) and proceeds.
  const readNode = deps.system?.nodeRuntime ?? readNodeRuntime;
  // The service, or on a watch-only install its watch daemons: the Node the first one that names one runs.
  const units = [serviceUnit, ...system().watchUnits(current)].filter((one): one is string => one !== null);
  let serviceNode: string | null = null;
  for (const unit of units) { try { serviceNode = unitNode(readFileSync(unit, "utf8"), unitFormatForPath(unit)); } catch { serviceNode = null; } if (serviceNode !== null) break; }
  const nodeAsked = value("node");
  let cliNodeWarning: string | null = null;
  if (has("node")) {
    if (nodeAsked === undefined || nodeAsked.startsWith("--")) { write("--node takes the path to a node executable."); return 2; }
    if (units.length === 0) { write("No background service or watch runs Toolroll here, so there is no service Node to change. The toolroll command runs on the node first on your PATH. Nothing was changed."); return 1; }
    const asked = readNode(nodeAsked);
    if ("problem" in asked) { write(`--node: ${asked.problem}. Nothing was changed.`); return 1; }
    const now = serviceNode === null ? null : readNode(serviceNode);
    const arch = now !== null && !("problem" in now) ? now.arch : process.arch;
    if (asked.arch !== arch) { write(`--node: ${nodeAsked} is built for ${asked.arch}, but the service runs on ${arch}. Choose a ${arch} Node. Nothing was changed.`); return 1; }
    if (!isPatchedNodeSqlite(asked.sqlite)) {
      const found = (deps.system?.nodeCandidates ?? (() => nodeCandidates(homedir())))().filter(one => one !== nodeAsked);
      write(`--node: ${nodeSwitchRefusal(asked, found, path => `toolroll update --node ${path} --yes`)} Nothing was changed.`);
      return 1;
    }
  } else if (serviceNode !== null && !isNewer(current.version, version)) {
    const now = readNode(serviceNode);
    if (!("problem" in now) && !isPatchedNodeSqlite(now.sqlite)) {
      const found = (deps.system?.nodeCandidates ?? (() => nodeCandidates(homedir())))();
      cliNodeWarning = nodeSqliteWarning(now, found, {
        subject: "The background service",
        fix: path => `toolroll update${has("version") ? ` --version ${version}` : ""} --node ${path} --yes`,
      });
      if (cliNodeWarning !== null) write(`Warning: ${cliNodeWarning}`);
    }
  }
  const node = nodeAsked !== undefined && nodeAsked !== serviceNode ? nodeAsked : undefined;
  if (version === current.version && drift === null && node === undefined) { write(`Toolroll ${version} is current.`); return 0; }
  if (version === current.version) {
    if (!has("yes")) {
      if (driftLine !== null) write(driftLine);
      if (node !== undefined) write(`The background service runs on ${serviceNode ?? "its own Node"}; this moves it to ${node}.`);
      write(`Add --yes to bring them together: Toolroll ${version} is downloaded again and verified as an update is, ${when === "when-idle" ? "waiting until no run is live without pausing admission" : when === "at" ? `waiting until ${at}` : "carrying running agents over without pausing work"}, the database is backed up and rehearsed, and the service and the toolroll command are pointed at it.`);
      return 0;
    }
    if (when === "at") write(`Waiting until ${at}. Keep this running.`);
    const outcome = await startRuntimeUpdate({ stateDir, databaseFile, current, actor, version, when, at: at ?? null, realign: true, ...(node === undefined ? {} : { node }) }, system());
    if (cliNodeWarning === null && outcome.warning !== undefined) write(`Warning: ${outcome.warning}`);
    write(outcome.message);
    return outcome.ok ? 0 : 1;
  }
  const downgrade = !isNewer(version, current.version);
  if (downgrade && !has("allow-downgrade")) { write(`Toolroll ${version} is older than ${current.version}. Add --allow-downgrade to go back to it.`); return 1; }
  const old = downgrade ? oldReleaseProblem(version, deps.sqlite ?? process.versions.sqlite) : null;
  if (old !== null) { write(old); return 1; }
  if (!has("yes")) {
    // Section A's preview: from → to, the chosen mode, the expected restart and how many agents carry over.
    const preview = updateStatus({ stateDir, current: current.version, now: system().now(), release: null });
    const agents = preview.carryingOver;
    write(`Update Toolroll ${current.version} → ${version}.`);
    if (driftLine !== null) write(`${driftLine} This update moves both to ${version}.`);
    if (node !== undefined) write(`The background service moves from ${serviceNode ?? "its own Node"} to ${node}.`);
    const mode = when === "when-idle" ? "Update when idle: waits until no agent is running; new work is not paused"
      : when === "at" ? `Scheduled for ${at}: work continues normally until then`
      : "Update now: downloads and verifies while work continues";
    const carry = agents > 0 ? ` ${agents} running ${agents === 1 ? "agent" : "agents"} will continue.` : "";
    write(`${mode}. Brief restart (~${preview.expectedRestartSeconds}s).${carry}`);
    // Whether an older release can adopt is known only once it is downloaded (distSupportsAdopt): said either way.
    if (downgrade) write("If that release can't carry agents over, running agents will stop at a safe point with work kept and resume after restart.");
    let stuck = null;
    try { stuck = readRuntimeUpdate(stateDir); } catch { stuck = null; }
    const runningVersion = drift?.service.version ?? current.version;
    if (stuck !== null && stuck.phase === "needs-attention" && isNewer(version, runningVersion) && isNewer(version, stuck.to.version) && (stuck.kind !== "rollback" || isNewer(version, stuck.from.version))) {
      write(`Clears the stuck ${stuck.to.version} update record (keeping its backup) once the running service checks out.`);
    }
    write(`Verifies the package came from ap9000/toolroll's publish workflow, backs up and rehearses the database, and keeps ${current.version} for toolroll update --rollback.`);
    write("Add --yes to update.");
    return 0;
  }
  if (when === "at") write(`Waiting until ${at}. Keep this running, or schedule it from Settings → Updates in the console.`);
  const outcome = await startRuntimeUpdate({ stateDir, databaseFile, current, actor, version, when, at: at ?? null, allowDowngrade: downgrade, ...(node === undefined ? {} : { node }) }, system());
  if (cliNodeWarning === null && outcome.warning !== undefined) write(`Warning: ${outcome.warning}`);
  write(outcome.message);
  return outcome.ok ? 0 : 1;
}

function recordsSince(databaseFile: string, since: string): number {
  try {
    const db = new (sqlite().DatabaseSync)(databaseFile, { readOnly: true });
    try { return Number(db.prepare("SELECT count(*) n FROM action_ledger WHERE at > ? AND action NOT LIKE 'toolroll %'").get(since)?.["n"] ?? 0); } finally { db.close(); }
  } catch { return 0; }
}
