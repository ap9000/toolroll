/**
 * The desktop installation's configuration, database readiness and background-service verbs, apart from the shell's
 * entry point (desktop-host.ts, which re-exports them): the updater (desktop-update.ts) reads these without loading
 * the command layer the entry point starts.
 */
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";
import { openStoreNoMigrate, readSchemaVersion, SCHEMA_VERSION } from "./store.js";
import { daemonStatus, installLaunchdService, planDesktopService, stopLaunchdService, type ServiceDefinition, type SupervisorRunner } from "./daemon.js";
import { run as execRun } from "./exec.js";
import { containmentStatus, effectiveContainment, parseContainmentPolicy, probeContainmentCapability, type ContainmentPolicy } from "./containment.js";
import { validRunnerName } from "./runner.js";
import { updateAdmissionPaused, updateGateOwned, UPDATE_PAUSED } from "./desktop-update-gate.js";
import { envTwins, envValue } from "./names.js";


export type DesktopConfig = { version: 1; databaseFile: string; repos: string[]; port: number; identity: string; runnerName?: string; containment?: ContainmentPolicy; databaseInitialized?: boolean };
export function readDesktopConfig(stateDir: string): DesktopConfig {
  const config = JSON.parse(readFileSync(join(stateDir, "desktop.json"), "utf8")) as DesktopConfig;
  if (config.version !== 1 || typeof config.databaseFile !== "string" || !Array.isArray(config.repos) || config.repos.some(repo => typeof repo !== "string") || !Number.isInteger(config.port) || config.port < 1024 || config.port > 65535 || !/^[a-f0-9]{64}$/.test(config.identity)) throw new Error("Desktop configuration is invalid.");
  if (config.runnerName !== undefined && (typeof config.runnerName !== "string" || !validRunnerName(config.runnerName))) throw new Error("Desktop worker identity is invalid.");
  if (config.containment !== undefined && (typeof config.containment !== "string" || !parseContainmentPolicy(config.containment).ok)) throw new Error("Desktop containment policy is invalid.");
  if (config.databaseInitialized !== undefined && typeof config.databaseInitialized !== "boolean") throw new Error("Desktop database setup state is invalid.");
  config.repos = [...new Set(config.repos.map(repo => {
    try { return realpathSync(repo); }
    catch (error) {
      // An unplugged volume or moved checkout must never reset the account,
      // database selection, or service identity. Keep it visible for recovery.
      if (["ENOENT", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) return resolve(repo);
      throw error;
    }
  }))];
  return config;
}

/** Recovery controls must not depend on opening or migrating the task store. */
export function desktopDatabaseStatus(file: string): { ready: boolean; message: string; expectedSchema: number } {
  let db: DatabaseSync | undefined;
  const result = (ready: boolean, message: string) => ({ ready, message, expectedSchema: SCHEMA_VERSION });
  try {
    // Read-only open: a missing/unreadable file must never become a new queue.
    db = new (createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite")).DatabaseSync(file, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 1000");
    const schema = readSchemaVersion(db);
    if (!schema.ok) return result(false, `This app cannot use the saved task database: ${schema.problem}. Keep the database; use a compatible release or restore a verified backup separately.`);
    if (schema.version === SCHEMA_VERSION) return result(true, "The saved task database is compatible with this app.");
    if (schema.version === null) return result(false, "The task database has not been set up. Complete setup before starting work.");
    if (schema.version < 0) return result(false, "A database update did not finish. Keep the service stopped and complete the documented database upgrade before starting work.");
    return result(false, `The saved tasks need a database upgrade (version ${schema.version} → ${SCHEMA_VERSION}). Keep the service stopped, back up the database, then complete the documented upgrade. This check changes nothing.`);
  } catch {
    return result(false, "The saved task database cannot be read. Check that its disk is connected and accessible. If the file is damaged, keep it and restore a verified backup separately; do not create a replacement queue.");
  } finally { db?.close(); }
}

/** The desktop service definition the shell asks for: the shared launchd contract, labelled by the shell. */
export function desktopServiceDefinition(stateDir: string, args: { node: string; helper: string; label: string; home?: string; providerBin?: string; containment?: ContainmentPolicy; bundleId?: string; buildId?: string }): ServiceDefinition {
  const runtimeDir = dirname(args.node);
  const home = args.home ?? homedir();
  return planDesktopService({
    node: args.node,
    helper: args.helper,
    stateDir,
    label: args.label,
    associatedBundleId: args.bundleId ?? "com.standing-orders.desktop",
    home,
    environment: { ...envTwins("CONTAINMENT", args.containment ?? "observed"), ...(args.buildId ? envTwins("DESKTOP_BUILD", args.buildId) : {}) },
    pathEnv: [runtimeDir, ...(args.providerBin ? [args.providerBin] : []), join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
  });
}

export type DesktopLiveness = { alive: true; port: number } | { alive: false; port: number; problem: string };

/** The fresh-liveness check: the controller answers its identity challenge on the configured port. */
export async function verifyDesktopLiveness(config: DesktopConfig, fetchImpl: typeof fetch = fetch): Promise<DesktopLiveness> {
  const challenge = randomBytes(32).toString("hex");
  try {
    const response = await fetchImpl(`http://127.0.0.1:${config.port}/desktop/health?challenge=${challenge}`, { signal: AbortSignal.timeout(2_000) });
    if (response.status !== 200) return { alive: false, port: config.port, problem: `the controller answered ${response.status} on port ${config.port}` };
    const body = (await response.json()) as { proof?: unknown };
    const expected = createHmac("sha256", Buffer.from(config.identity, "hex")).update(challenge).digest("hex");
    if (body.proof !== expected) return { alive: false, port: config.port, problem: `something on port ${config.port} is not this installation's controller` };
    return { alive: true, port: config.port };
  } catch (error) {
    return { alive: false, port: config.port, problem: `no controller answered on port ${config.port} (${error instanceof Error ? error.message : String(error)})` };
  }
}

/** `service-start | service-stop | service-status --node <path> --helper <path> --label <label>`: the shell's service verbs, on the shared lifecycle. */
export async function desktopServiceCommand(verb: string, stateDir: string, config: DesktopConfig, argv: string[], supervise: SupervisorRunner = execRun): Promise<Record<string, unknown>> {
  const read = (name: string): string => {
    const at = argv.indexOf(`--${name}`);
    const value = at >= 0 ? argv[at + 1] : undefined;
    if (value === undefined || value.startsWith("--")) throw new Error(`${verb} needs --${name}.`);
    return value;
  };
  const parsed = parseContainmentPolicy(config.containment ?? envValue(process.env, "CONTAINMENT"));
  if (!parsed.ok) throw new Error(parsed.problem);
  const providerAt = argv.indexOf("--provider-bin");
  const bundleAt = argv.indexOf("--bundle-id");
  const buildAt = argv.indexOf("--build-id");
  const definition = desktopServiceDefinition(stateDir, { node: read("node"), helper: read("helper"), label: read("label"), containment: parsed.policy, ...(providerAt >= 0 ? { providerBin: read("provider-bin") } : {}), ...(bundleAt >= 0 ? { bundleId: read("bundle-id") } : {}), ...(buildAt >= 0 ? { buildId: read("build-id") } : {}) });
  if (verb === "service-start") {
    if (argv.includes("--update-id")) {
      const update = await import("./desktop-update.js");
      const journal = update.readUpdateJournal(stateDir);
      if (!journal || journal.id !== read("update-id") || update.updateStopRequested(journal)) throw new Error("This update is no longer allowed to start the background service.");
    }
    if (config.repos.length === 0) throw new Error("Choose a repository in the desktop app first.");
    // Fail before installing/reloading launchd. Stop and Status deliberately
    // skip this gate, including when an incompatible update was installed.
    const database = desktopDatabaseStatus(config.databaseFile);
    if (!database.ready) throw new Error(database.message);
    const opened = openStoreNoMigrate(config.databaseFile);
    if (!opened.ok) throw new Error(opened.message);
    try {
      const updateAt = argv.indexOf("--update-id");
      if (updateAdmissionPaused(opened.store.raw()) && (updateAt < 0 || !updateGateOwned(opened.store.raw(), read("update-id")))) throw new Error(UPDATE_PAUSED);
    } finally { opened.store.close(); }
    // The log stays private: the service writes into the state directory only.
    if (!existsSync(definition.logPath)) writeFileSync(definition.logPath, "", { mode: 0o600 });
    const started = await installLaunchdService(definition, supervise);
    if (!started.ok) throw new Error(started.message);
    return { ok: true, action: started.action, changed: started.changed, label: definition.label, unit: definition.unitPath };
  }
  if (verb === "service-stop") {
    if (!argv.includes("--update-id") && existsSync(join(stateDir, "desktop-update.json"))) {
      // An operator stop is durable and wins over later automatic recovery.
      // A broken update record must not take away the ordinary Stop control.
      try { await (await import("./desktop-update.js")).requestUpdateStop(stateDir); }
      catch {
        // If disk/receipt damage prevents a durable stop intent, disabling
        // the exact recovery job is the independent fail-closed boundary.
        const recoveryLabel = `${definition.label}.update`;
        const recoveryStopped = await stopLaunchdService({ ...definition, label: recoveryLabel, unitPath: join(dirname(definition.unitPath), `${recoveryLabel}.plist`) }, supervise);
        console.error(recoveryStopped.ok ? "The update stop request could not be recorded, so automatic update recovery was disabled. Preserve the update files and check Update status before restarting." : "The update stop request and recovery-service stop could not be confirmed. Check Update status and service logs before leaving this installation unattended.");
      }
    }
    const stopped = await stopLaunchdService(definition, supervise);
    if (!stopped.ok) throw new Error(stopped.message);
    return { ok: true, wasLoaded: stopped.wasLoaded, label: definition.label };
  }
  if (verb === "service-status") {
    const status = await daemonStatus(definition, supervise);
    const liveness = status.state === "running" ? await verifyDesktopLiveness(config) : null;
    return { ok: true, ...status, label: definition.label, liveness, database: desktopDatabaseStatus(config.databaseFile), containment: containmentStatus(effectiveContainment(parsed.policy, probeContainmentCapability())) };
  }
  throw new Error("Unknown desktop service operation.");
}
