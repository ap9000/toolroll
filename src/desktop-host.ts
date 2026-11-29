/** Entry point for the macOS shell. No account credential enters argv or logs. */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir, hostname } from "node:os";
import { fileURLToPath } from "node:url";
import { openStore, openStoreNoMigrate, databasePath } from "./store.js";
import { authenticateApprover, hashPassword } from "./scope.js";
import { runOperate, writeLoginFileDurably } from "./operate.js";
import { ensureSecretsDir, migrateLegacyLogin, savedLoginFile } from "./login-secrets.js";
import type { SupervisorRunner } from "./daemon.js";
import { run as execRun } from "./exec.js";
import { parseContainmentPolicy } from "./containment.js";
import { updateRepos, addRepos } from "./repos.js";
import { projectSelection } from "./project.js";
import type { Store } from "./store.js";
import { superviseController } from "./controller-supervisor.js";
import { normalizeRunnerName } from "./runner.js";
import { checkDesktopProjects, currentDesktopAccess, type DesktopAccessReport } from "./desktop-access.js";
import { envValue } from "./names.js";
import { readDesktopConfig, desktopDatabaseStatus, verifyDesktopLiveness, desktopServiceCommand, type DesktopConfig } from "./desktop-config.js";
export { readDesktopConfig, desktopDatabaseStatus, desktopServiceDefinition, verifyDesktopLiveness, desktopServiceCommand, type DesktopConfig, type DesktopLiveness } from "./desktop-config.js";

export function writeDesktopConfig(stateDir: string, config: DesktopConfig): void {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const path = join(stateDir, "desktop.json");
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(config, null, 2), { mode: 0o600 });
  renameSync(temp, path);
}

export async function addDesktopProjects(stateDir: string, store: Store, paths: string[], exact = false): Promise<DesktopConfig> {
  const repos = await projectSelection(paths);
  if (exact && JSON.stringify(repos) !== JSON.stringify(paths)) throw new Error("A selected project moved. Review the selection again.");
  const current = readDesktopConfig(stateDir);
  const enrolled = await updateRepos(join(dirname(current.databaseFile), "repos.json"), existing => addRepos(existing, repos));
  if (!enrolled.ok) throw new Error(enrolled.message);
  // Native helpers and the browser share this database lock. Read/merge/write
  // synchronously under it so simultaneous selections cannot lose a project.
  return store.transact(() => {
    const latest = readDesktopConfig(stateDir);
    latest.repos = [...new Set([...latest.repos, ...repos])];
    writeDesktopConfig(stateDir, latest);
    return latest;
  });
}
export function loadOrCreateDesktopConfig(stateDir: string, isolated = false): DesktopConfig {
  if (existsSync(join(stateDir, "desktop.json"))) return readDesktopConfig(stateDir);
  const config: DesktopConfig = { version: 1, databaseFile: isolated ? join(stateDir, "orders.db") : databasePath(process.env, homedir()), repos: [], port: 4187, identity: randomBytes(32).toString("hex"), runnerName: normalizeRunnerName(hostname()), databaseInitialized: false };
  writeDesktopConfig(stateDir, config);
  return config;
}
export function openDesktopStore(file: string): Store {
  if (!existsSync(file)) return openStore(file);
  const opened = openStoreNoMigrate(file);
  if (!opened.ok) throw new Error(`${opened.message} Stop and upgrade the existing controller before opening this desktop build.`);
  return opened.store;
}

export function openConfiguredDesktopStore(stateDir: string): Store {
  const config = readDesktopConfig(stateDir);
  // Only a recorded first-time setup may create a queue. An established or
  // legacy installation whose database disappeared must fail closed.
  let store: Store;
  if (config.databaseInitialized === false) store = openDesktopStore(config.databaseFile);
  else {
    const opened = openStoreNoMigrate(config.databaseFile);
    if (!opened.ok) throw new Error(desktopDatabaseStatus(config.databaseFile).message);
    store = opened.store;
  }
  try {
    if (config.databaseInitialized !== true) store.transact(() => {
      const latest = readDesktopConfig(stateDir);
      if (latest.databaseFile !== config.databaseFile) throw new Error("The selected database changed during setup. Open the app again.");
      latest.databaseInitialized = true; writeDesktopConfig(stateDir, latest);
    });
    return store;
  } catch (error) { store.close(); throw error; }
}

async function readInput(): Promise<{ name: string; password: string }> {
  let input = "";
  for await (const part of process.stdin) {
    input += String(part);
    if (input.length > 8192) throw new Error("Credential input too large.");
  }
  const value: unknown = JSON.parse(input);
  if (typeof value !== "object" || value === null || !("name" in value) || !("password" in value) || typeof value.name !== "string" || typeof value.password !== "string") throw new Error("A username and password are required.");
  return { name: value.name, password: value.password };
}
function legacyLogin(file: string): { name: string; password: string } | null {
  try {
    const input = readFileSync(file, "utf8").trim();
    const index = input.indexOf(" ");
    return index < 1 ? null : { name: input.slice(0, index), password: input.slice(index + 1) };
  } catch { return null; }
}

/** Share `up`'s existing durable credential, without replacing another login. */
export function pairDesktopLogin(store: Store, file: string, login: { name: string; password: string }): void {
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(login.name) || login.password.length < 8 || login.password.trim() !== login.password || /[\r\n\u0000]/.test(login.password)) throw new Error("Use a valid username and a password of at least eight characters without surrounding whitespace or line breaks.");
  const first = store.listApprovers().length === 0;
  if (!first && !authenticateApprover(store, login.name, login.password).ok) throw new Error("This username and password do not match an active operator.");
  const remembered = legacyLogin(file);
  if (remembered === null) {
    // File before row, as in `up`: a crashed bootstrap can adopt the same intent.
    writeLoginFileDurably(file, login.name, login.password);
  } else if (!(first && remembered.name === login.name && remembered.password === login.password) && !authenticateApprover(store, remembered.name, remembered.password).ok) {
    throw new Error("The saved login (up-login.txt) is stale. Restore its valid login before starting the desktop service.");
  }
  if (first) store.bootstrapApproverIfNone(login.name, hashPassword(login.password), new Date());
  if (!authenticateApprover(store, login.name, login.password).ok) throw new Error("Another operator was created during setup. Sign in again.");
}


export async function desktopMain(argv: string[], supervise: SupervisorRunner = execRun): Promise<void> {
  const stateArg = argv.indexOf("--state");
  if (stateArg >= 0 && !argv[stateArg + 1]) throw new Error("--state needs a directory.");
  const defaultState = join(homedir(), "Library", "Application Support", "Standing Orders");
  const stateDir = resolve(stateArg >= 0 ? argv[stateArg + 1]! : defaultState);
  if (argv[0]?.startsWith("update-")) {
    const update = await import("./desktop-update.js");
    const required = (name: string): string => { const at = argv.indexOf(`--${name}`); const value = at < 0 ? undefined : argv[at + 1]; if (!value || value.startsWith("--")) throw Error(`--${name} needs a value.`); return value; };
    if (argv[0] === "update-preview") console.log(JSON.stringify(await update.previewDesktopUpdate(stateDir, required("installed"), required("candidate"), required("label"))));
    else if (argv[0] === "update-start") {
      await update.prepareDesktopUpdate(stateDir, required("installed"), required("candidate"), required("label"), required("digest"));
      await update.launchDesktopUpdate(stateDir); console.log(JSON.stringify(update.desktopUpdateStatus(stateDir)));
    } else if (argv[0] === "update-status") console.log(JSON.stringify(update.desktopUpdateStatus(stateDir)));
    else if (argv[0] === "update-resume" || argv[0] === "update-cancel") {
      if (argv[0] === "update-cancel") update.requestUpdateRestore(stateDir);
      await update.launchDesktopUpdate(stateDir, true); console.log(JSON.stringify(update.desktopUpdateStatus(stateDir)));
    } else if (argv[0] === "update-run") {
      const idAt = argv.indexOf("--update-id");
      if (idAt >= 0 && update.readUpdateJournal(stateDir)?.id !== required("update-id")) return;
      await update.runDesktopUpdate(stateDir); console.log(JSON.stringify(update.desktopUpdateStatus(stateDir)));
    } else if (argv[0] === "update-supervise") {
      const stopping = new AbortController(); const stop = () => stopping.abort();
      process.once("SIGTERM", stop); process.once("SIGINT", stop);
      try { await (await import("./desktop-update-recovery.js")).superviseDesktopUpdate(stateDir, required("update-id"), stopping.signal); }
      finally { process.off("SIGTERM", stop); process.off("SIGINT", stop); }
    }
    else throw Error("Unknown update operation.");
    return;
  }
  if (argv[0] === "database-status") {
    // Candidate-build preflight: no setup, login, supervisor, or project probe.
    console.log(JSON.stringify(desktopDatabaseStatus(readDesktopConfig(stateDir).databaseFile)));
    return;
  }
  let config = loadOrCreateDesktopConfig(stateDir, stateDir !== defaultState);
  if (argv[0] === "service-start" || argv[0] === "service-stop" || argv[0] === "service-status") {
    console.log(JSON.stringify(await desktopServiceCommand(argv[0], stateDir, config, argv.slice(1), supervise)));
    return;
  }
  if (argv[0] === "serve") {
    const stopping = new AbortController();
    const stop = (): void => stopping.abort();
    process.on("SIGTERM", stop); process.on("SIGINT", stop);
    // An app update's automatic recovery that stopped running is started again by itself, keeping its progress
    // (desktop-update-recovery.ts healUpdateRecovery): never a competing supervisor, only its own door.
    const heal = (): void => { void import("./desktop-update-recovery.js").then(one => one.healUpdateRecovery(stateDir)).catch(() => { /* Update status still says what is wrong */ }); };
    heal();
    const healTimer = setInterval(heal, 30_000);
    healTimer.unref();
    stopping.signal.addEventListener("abort", () => clearInterval(healTimer), { once: true });
    try {
      await superviseController({ file: process.execPath, argv: [fileURLToPath(import.meta.url), "serve-controller", "--state", stateDir], signal: stopping.signal,
        onState: state => {
          const path = join(stateDir, "controller-supervisor.json");
          const temp = `${path}.${process.pid}.tmp`;
          writeFileSync(temp, JSON.stringify({ version: 1, supervisorPid: process.pid, buildId: envValue(process.env, "DESKTOP_BUILD") ?? null, updatedAt: new Date().toISOString(), ...state }), { mode: 0o600 });
          renameSync(temp, path);
          if (state.phase === "backoff") console.error(`Controller exited (${state.exit?.signal ?? state.exit?.code ?? "unknown"}); restart in ${state.retryMs} ms.`);
        },
      });
    } finally { process.off("SIGTERM", stop); process.off("SIGINT", stop); }
    return;
  }
  // Inspection and launch must never migrate another running controller.
  const store = openConfiguredDesktopStore(stateDir);
  // The saved login: in the reserved folder every agent fence denies (login-secrets.ts), else where older versions kept it.
  const legacyFile = savedLoginFile(dirname(config.databaseFile));
  if (argv[0] !== "serve-controller") {
    try {
      if (argv[0] === "inspect") {
        const legacy = legacyLogin(legacyFile);
        console.log(JSON.stringify({ ...config, names: store.listApprovers().map(one => one.name), importable: legacy !== null && authenticateApprover(store, legacy.name, legacy.password).ok }));
      } else if (argv[0] === "import-login") {
        // Only the native helper's private stdout pipe receives this value.
        const legacy = legacyLogin(legacyFile);
        if (legacy === null || !authenticateApprover(store, legacy.name, legacy.password).ok) throw new Error("No valid remembered login is available.");
        console.log(JSON.stringify(legacy));
      } else if (argv[0] === "pair") {
        const login = await readInput();
        // A login saved here goes into the reserved folder, made and proven first; an older one moves in.
        migrateLegacyLogin(dirname(config.databaseFile));
        ensureSecretsDir(dirname(config.databaseFile));
        pairDesktopLogin(store, savedLoginFile(dirname(config.databaseFile)), login);
        console.log(JSON.stringify({ ok: true }));
      } else if (argv[0] === "add-repo" || argv[0] === "add-repos") {
        config = await addDesktopProjects(stateDir, store, argv.slice(1, stateArg < 0 ? undefined : stateArg));
        console.log(JSON.stringify({ ok: true, repos: config.repos }));
      } else if (argv[0] === "containment") {
        const parsed = parseContainmentPolicy(argv[1]);
        if (!argv[1] || !parsed.ok) throw new Error("containment needs observed, preferred, or required.");
        store.transact(() => { const latest = readDesktopConfig(stateDir); latest.containment = parsed.policy; writeDesktopConfig(stateDir, latest); });
        console.log(JSON.stringify({ ok: true, containment: parsed.policy, restartRequired: true }));
      } else if (argv[0] === "access-recheck") {
        writeFileSync(join(stateDir, "project-access-request"), randomBytes(16).toString("hex"), { mode: 0o600 });
        console.log(JSON.stringify({ ok: true }));
      } else if (argv[0] === "access-status") {
        const read = (name: string): any => { try { return JSON.parse(readFileSync(join(stateDir, name), "utf8")); } catch { return null; } };
        const report = currentDesktopAccess(read("project-access.json"), read("controller-supervisor.json"), config.repos, accessRequest(stateDir));
        const now = new Date().toISOString();
        const watching = config.repos.filter(repo => store.raw().prepare("SELECT 1 FROM watch_lease WHERE repo=? AND runner=? AND expires_at>?").get(repo, config.runnerName ?? "", now));
        const connected = report.verified && (await verifyDesktopLiveness(config)).alive;
        console.log(JSON.stringify({ ...report, watching: watching.length, total: config.repos.length, ready: connected && watching.length === config.repos.length }));
      } else throw new Error("Unknown desktop operation.");
    } finally { store.close(); }
    return;
  }

  if (config.repos.length === 0) { store.close(); throw new Error("Choose a repository in the desktop app first."); }
  // Persist the legacy default once, under the same lock as project edits.
  // Explicit identity makes a restart await its predecessor's real liveness
  // fences instead of creating hostname-2 and stranding the old worker's work.
  if (config.runnerName === undefined || config.containment === undefined) {
    config = store.transact(() => {
      const latest = readDesktopConfig(stateDir);
      if (latest.runnerName === undefined) latest.runnerName = normalizeRunnerName(hostname());
      if (latest.containment === undefined) {
        const parsed = parseContainmentPolicy(envValue(process.env, "CONTAINMENT"));
        if (!parsed.ok) throw new Error(parsed.problem);
        latest.containment = parsed.policy;
      }
      writeDesktopConfig(stateDir, latest);
      return latest;
    });
  }
  store.close();
  // Only the real controller writes these receipts. A foreground helper's
  // successful read would not establish launchd/TCC access for the worker.
  let checking = false, lastSelection = "", lastRequest = "";
  const checkAccess = async (): Promise<void> => {
    if (checking) return;
    const repos = readDesktopConfig(stateDir).repos, request = accessRequest(stateDir), selection = JSON.stringify(repos);
    if (selection === lastSelection && request === lastRequest) return;
    checking = true;
    try {
      const projects = await checkDesktopProjects(repos);
      const report: DesktopAccessReport = { version: 1, controllerPid: process.pid, checkedAt: new Date().toISOString(), request, projects };
      const file = join(stateDir, "project-access.json"), temp = `${file}.${process.pid}.tmp`;
      writeFileSync(temp, JSON.stringify(report), { mode: 0o600 }); renameSync(temp, file);
      lastSelection = selection; lastRequest = request;
    } finally { checking = false; }
  };
  await checkAccess();
  const accessTimer = setInterval(() => { void checkAccess().catch(() => {}); }, 2000);
  accessTimer.unref();
  // Reuse the same registry supervisor, worker, custody, and recovery paths as
  // the CLI. The service parent owns this controller; closing the web view
  // owns nothing here. `serve-controller` is its child entry, never a new engine.
  const remembered = legacyLogin(legacyFile);
  let exit: number;
  try { exit = await runOperate("up", ["--db", config.databaseFile, ...(remembered === null ? [] : ["--as", remembered.name]),
    "--runner", config.runnerName!, "--containment", config.containment!, "--host", "127.0.0.1", "--port", String(config.port), "--no-open", "--json"], line => console.log(line), {
      desktopIdentity: config.identity, inferProjectFromCwd: false, openDatabase: file => {
        if (file !== config.databaseFile || readDesktopConfig(stateDir).databaseFile !== file) throw new Error("The selected database changed. Restart the desktop service before continuing.");
        return openConfiguredDesktopStore(stateDir);
      },
      additionalProjectRepos: () => readDesktopConfig(stateDir).repos,
    }); } finally { clearInterval(accessTimer); }
  if (exit !== 0) throw new Error("The local controller could not start. Review the service log.");

}

function accessRequest(stateDir: string): string { try { return readFileSync(join(stateDir, "project-access-request"), "utf8"); } catch { return ""; } }

if (process.argv[1] !== undefined && realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  desktopMain(process.argv.slice(2)).catch(error => { console.error(error instanceof Error ? error.message : "Desktop service failed."); process.exitCode = 1; });
}
