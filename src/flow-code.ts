import { promisedLimit, APPROVE_AGAIN } from "./launch-access.js";
/**
 * Code in flows (v90): the project's scripts — shell, Python or Node, written
 * in the library or a file already in the project — run with no AI.
 *
 * - The script gets the card: as JSON on stdin and in the file $FLOW_INPUT
 *   (its title, details, email, note, owner, where it came from, and what
 *   every earlier zone produced), with a few plain variables beside it.
 *   Card text reaches it only as data, never as part of a command.
 * - What it prints is the step's result: later zones use it as
 *   {{stage.<zone>}}. A last line "goto: <answer>" picks the zone the card
 *   goes to next, from the zone's answers.
 * - Secrets the zone names come from the flow's saved secrets as
 *   environment variables; their values never reach the output or the log.
 * - It runs inside the same fence as agents (Toolroll's own state and
 *   keys are out of reach), under a time limit, with the setup's plain
 *   environment rather than this process's.
 */
import { tempEnv } from "./temp-env.js";
import { launchStorage, storageRefusalOf } from "./protected-storage.js";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Runner } from "./backend.js";
import { buildCacheEnv, checkoutBuildCacheFolder, checkLaunchRoot, fenceFor, linuxFenceAvailable, macosFenceAvailable, runFolders, taskBoundary, trustedWorktreeBinding, writeAllowlist, type FencePolicy, type LaunchFence } from "./agent-fence.js";
import { seedCheckoutCache, sharedDepsRoot, sharedRepoCacheDir } from "./shared-deps.js";
import type { FlowScriptRow, Store } from "./store.js";
import { poolRootOf } from "./worktree.js";
import { GUARD_REFUSAL } from "./toolroll-guard.js";
import { SETUP_ENV_ALLOWLIST, SETUP_ENV_DENYLIST } from "./builder.js";
import { redactSecretLines, scanForSecrets } from "./evidence.js";
import { scrubSecrets } from "./flow-secrets.js";
import { projectFile } from "./project-file.js";


import { LANGUAGE_WORDS, type ScriptLanguage } from "./flows.js";
export { SCRIPT_LANGUAGES } from "./flows.js";
const EXTENSION: Record<ScriptLanguage, string> = { shell: "sh", python: "py", node: "mjs" };
const LOG_CHARS = 64_000;

/** How a file runs in each language: sh, Python 3, and the Node this app runs on. */
function runtimeOf(language: ScriptLanguage, file: string): { file: string; args: string[] } {
  return language === "python" ? { file: "python3", args: [file] } : language === "node" ? { file: process.execPath, args: [file] } : { file: "/bin/sh", args: [file] };
}

export type CodeRun = {
  script: FlowScriptRow;
  /** Asked right before every spawn attempt (retries too); false refuses it. A browser zone's approval rides here. */
  beforeSpawn?: () => boolean;
  /** Where it runs, and the project folder a file script is found in. */
  cwd: string; root: string;
  /** JSON on stdin and in $FLOW_INPUT. */
  input: unknown;
  env: Record<string, string>;
  secrets: Record<string, string>;
  scratch: string;
  shell: Runner;
  /** Where it runs from (flowLaunch): its fence, and the launch folder its input and an inline script are written to;
   * null only where there is nothing to fence (a store with no database file). */
  launch: FlowLaunch | null;
};
/** `printed`: everything it printed (secrets blanked), for a trigger to read items from; `output` is what a card keeps. */
/** `stopped`: Toolroll's own stop ended it, which says nothing about the script. */
export type CodeResult = { state: "passed" | "failed" | "stopped"; exitCode: number | null; output: string; printed: string; goTo: string | null; log: string; said: string;
  /** Its own time limit cut it off in the middle: nobody can tell what it had done by then. */
  outOfTime?: true };

/** What it printed, without key-shaped lines or saved secrets, and the goto line taken off the end. */
export function codeOutput(stdout: string, secrets: Record<string, string>): { output: string; goTo: string | null } {
  const clean = scrubSecrets(stdout.replace(/\r\n?/g, "\n"), secrets);
  const lines = clean.replace(/\s+$/, "").split("\n");
  const last = lines.at(-1) ?? "";
  const goto = /^goto:\s*(.{1,40})$/i.exec(last.trim());
  // Whole: the step passes it on whole up to CODE_OUTPUT_CHARS, and attaches longer to the card, linked (flow-steps settle).
  const body = (goto === null ? lines : lines.slice(0, -1)).join("\n").trim();
  return { output: redactSecretLines(body, scanForSecrets(body)), goTo: goto === null ? null : goto[1]!.trim() };
}

/** Run one script once, with the card as its input. */
export async function runCode(run: CodeRun): Promise<CodeResult> {
  const { script } = run;
  const language = script.language;
  const tag = randomBytes(6).toString("hex");
  mkdirSync(run.scratch, { recursive: true });
  // The input and an inline script live in the launch's own folder, the one place beside its working folder its fence
  // gives back (every other launch folder, and every other flow copy in the scratch pool, stay out of reach).
  const files = run.launch?.folder ?? run.scratch;
  const inputFile = join(files, `flow-input-${tag}.json`);
  let scriptFile: string | null = null;
  try {
    writeFileSync(inputFile, JSON.stringify(run.input), { mode: 0o600 });
    if (script.file !== null) {
      scriptFile = projectFile(run.root, script.file);
      if (scriptFile === null) return { state: "failed", exitCode: null, output: "", printed: "", goTo: null, log: "", said: `${script.name} runs ${script.file}, which isn't a file in the project.` };
    } else {
      const own = join(files, `flow-script-${tag}.${EXTENSION[language]}`);
      writeFileSync(own, `${script.body}\n`, { mode: 0o700 });
      chmodSync(own, 0o700);
      scriptFile = own;
    }
    const runtime = runtimeOf(language, scriptFile);
    // The card goes in on stdin from its file (never a pipe): a script that doesn't read it can finish
    // first without breaking anything. Only our own paths are in the command; the card is only data.
    const ran = await run.shell("/bin/sh", ["-c", 'exec "$@" < "$FLOW_INPUT"', "flow-script", runtime.file, ...runtime.args], {
      cwd: run.cwd, timeoutMs: script.timeoutMinutes * 60_000, envAllowlist: SETUP_ENV_ALLOWLIST, omitEnv: SETUP_ENV_DENYLIST, processGroup: true,
      env: { ...run.env, ...run.secrets, ...run.launch?.env, FLOW_INPUT: inputFile }, ...run.launch?.fence,
      ...(run.beforeSpawn === undefined ? {} : { beforeSpawn: run.beforeSpawn }),
    });
    const printed = codeOutput(ran.stdout, run.secrets);
    const all = scrubSecrets(ran.stdout.slice(0, 1_000_000), run.secrets);
    const both = scrubSecrets(`${ran.stdout}${ran.stderr === "" ? "" : `\n${ran.stderr}`}`, run.secrets);
    const log = `$ ${script.name} (${LANGUAGE_WORDS[language]}, version ${script.version}${script.file === null ? "" : `, ${script.file}`})\n${both.length <= LOG_CHARS ? both : both.slice(-LOG_CHARS)}`;
    if (ran.stoppedByPlane === true) return { state: "stopped", exitCode: null, output: "", printed: all, goTo: null, log, said: `Toolroll stopped while ${script.name} ran.` };
    if (ran.timedOut) return { state: "failed", outOfTime: true, exitCode: null, output: printed.output, printed: all, goTo: null, log, said: `${script.name} ran out of time after ${script.timeoutMinutes} minute${script.timeoutMinutes === 1 ? "" : "s"}.` };
    if (ran.notFound) return { state: "failed", exitCode: null, output: "", printed: all, goTo: null, log, said: `${script.name} couldn't start: no shell was found.` };
    // 127: the shell couldn't find the language's program.
    if (ran.code === 127 && language === "python" && /python3/.test(ran.stderr)) return { state: "failed", exitCode: 127, output: "", printed: all, goTo: null, log, said: "Python 3 isn't installed on this computer, so the script couldn't run." };
    if (ran.code !== 0) {
      const end = scrubSecrets([ran.stdout.trim(), ran.stderr.trim()].filter(one => one !== "").join("\n"), run.secrets).slice(-600);
      return { state: "failed", exitCode: ran.code, output: printed.output, printed: all, goTo: null, log,
        said: `${script.name} failed (exit ${ran.code}).${end === "" ? "" : `\n${scanForSecrets(end).length > 0 ? "(Its output held something that looked like a key, so it isn't shown.)" : end}`}` };
    }
    return { state: "passed", exitCode: 0, output: printed.output, printed: all, goTo: printed.goTo, log, said: `${script.name} ran.` };
  } finally {
    rmSync(inputFile, { force: true });
    if (script.file === null && scriptFile !== null && existsSync(scriptFile)) rmSync(scriptFile, { force: true });
  }
}

/** A clean folder to run in, made fresh for one run. */
export function cleanFolder(scratch: string, name: string): string {
  const path = join(scratch, `${name}-${randomBytes(4).toString("hex")}`);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return path;
}

/**
 * Cards from what a script printed (a Script trigger): a JSON list of
 * objects, JSON lines, or plain lines (each one a title). An object has a
 * title, and may have details, an email and its own key; otherwise the
 * words themselves are the key, so the same item never makes two cards.
 */
export function cardsFromOutput(stdout: string): { key: string; title: string; description: string | null }[] {
  const text = stdout.trim();
  if (text === "") return [];
  const asItem = (value: unknown): { key: string; title: string; description: string | null } | null => {
    if (typeof value === "string") return value.trim() === "" ? null : { key: `line:${value.trim()}`.slice(0, 200), title: value.trim(), description: null };
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    const row = value as Record<string, unknown>;
    const title = typeof row["title"] === "string" ? row["title"].trim() : "";
    if (title === "") return null;
    const details = [typeof row["description"] === "string" ? row["description"].trim() : "", typeof row["email"] === "string" ? row["email"].trim() : ""].filter(one => one !== "").join("\n\n");
    const key = typeof row["key"] === "string" || typeof row["key"] === "number" ? `key:${String(row["key"])}` : `item:${title}\n${details}`;
    return { key: key.slice(0, 200), title, description: details === "" ? null : details };
  };
  try {
    const whole = JSON.parse(text) as unknown;
    if (Array.isArray(whole)) return whole.map(asItem).filter((one): one is NonNullable<typeof one> => one !== null);
    const one = asItem(whole);
    if (one !== null) return [one];
  } catch { /* JSON lines or plain lines */ }
  return text.split("\n").map(line => {
    const trimmed = line.trim();
    if (trimmed.startsWith("{")) { try { return asItem(JSON.parse(trimmed)); } catch { return asItem(trimmed); } }
    return asItem(trimmed);
  }).filter((one): one is NonNullable<typeof one> => one !== null);
}

/**
 * Where one flow launch runs (docs/plans/sandbox-parity.md C1): the fence `fenceFor` makes for a flow's setup, script
 * or trigger, around `folder` (a copy of the card's work, bound to its project, or a clean folder), with a launch folder
 * of its own for its input, an inline script and its temp files; writes as the project's writes setting allows (its
 * folder, the copy's Git data, its project's caches); the scratch pool denied around its own folder; and its network
 * open, as flows' scripts have always had it (they reach the services their secrets are for; no approval seals a
 * network for them). `browser` (flow-browser.ts browserStanding, proved by the caller at launch) adds Chromium's one
 * service, as a project check has it. Only Windows keeps the operator's unconfined option.
 */
export type FlowLaunch = { folder: string; env: Record<string, string>; fence?: LaunchFence; dispose(): void };

export async function flowLaunch(store: Store, options: { repo: string; folder: string; scratch: string; copy: boolean; available?: () => boolean; policy?: FencePolicy | 3; home?: string; browser?: true }): Promise<FlowLaunch | null | { problem: string }> {
  const databaseFile = store.databaseFile();
  if (!databaseFile || databaseFile === ":memory:") return { problem: GUARD_REFUSAL };
  if (options.policy !== undefined && promisedLimit({ flow: options.policy })) return { problem: APPROVE_AGAIN };
  const available = options.available ?? (() => macosFenceAvailable() || linuxFenceAvailable());
  const fenced = available();
  if (!fenced && (process.platform !== "win32" || !store.unfencedAgentsAllowed())) return { problem: GUARD_REFUSAL };
  let own: string;
  try { own = realpathSync(mkdtempSync(join(fenced ? checkLaunchRoot() : tmpdir(), "so-cmd-"))); }
  catch (error) { return { problem: `The flow's launch folder couldn't be made, so nothing ran: ${error instanceof Error ? error.message : String(error)}` }; }
  const dispose = () => rmSync(own, { recursive: true, force: true });
  const temp = join(own, "tmp");
  mkdirSync(temp, { mode: 0o700 });
  const env: Record<string, string> = tempEnv(temp);
  if (!fenced) return { folder: own, env, dispose };
  try {
    const poolRoots = [join(dirname(databaseFile), "worktrees"), options.scratch, ...store.listWorktrees().map(record => poolRootOf(record.path, record.repo))];
    // Its scratch folder is a pool root (so another flow's copy is out of reach) and sealed: never read, at any policy.
    // A copy is held to its project by the plane's own record of the repository, never what the copy says.
    const binding = options.copy ? trustedWorktreeBinding(options.repo, options.folder, poolRoots) : null;
    // The policy its flow sealed; nothing sealed is v1 (the home configuration denied), never a wider one implicitly.
    const home = options.home ?? homedir();
    // The storage check, awaited off this thread (protected-storage.ts).
    const storage = await launchStorage(home, process.env, process.platform, undefined, undefined, {
      sandboxEnforced: true,
      databaseFile,
      store,
    });
    const boundary = taskBoundary({ worktree: options.folder, provider: "command", home, binding, policy: options.policy === 3 ? 2 : options.policy ?? 1, storage });
    const cache = checkoutBuildCacheFolder(options.repo, options.folder, home);
    const workspaceWrites = store.projectWrites(options.repo) === "workspace";
    if (workspaceWrites) {
      const depsRoot = databaseFile !== "" && databaseFile !== ":memory:" ? sharedDepsRoot(databaseFile) : null;
      seedCheckoutCache(depsRoot === null ? "" : sharedRepoCacheDir(depsRoot, options.repo), cache);
    }
    const allowed = !workspaceWrites ? null : writeAllowlist({ provider: "command", home, worktree: options.folder, binding, launchFolder: own, cache });
    // The project's read denies apply to flows as to builds (read live: a flow seals no list, and these only narrow).
    const fence = fenceFor("flow", { databaseFile, primary: options.repo, worktree: options.folder, home, boundary, storage, policy: options.policy === 3 ? 2 : options.policy ?? 1, scratchRoots: [options.scratch], binding, runFolders: runFolders(own), poolRoots, extra: allowed?.deny ?? [],
      writes: allowed === null ? null : { writes: allowed.writes, readOnly: allowed.readOnly }, network: { mode: "open" },
      // Chromium's one service, only for a script zone whose browser use a person approved, proved by the caller now.
      ...(options.browser === true ? { browser: true as const } : {}) });
    return { folder: own, env: { ...env, ...(allowed === null ? {} : buildCacheEnv(cache)) }, fence, dispose };
  } catch (error) {
    dispose();
    // The storage check's own words survive: what didn't finish, and which program macOS may need to allow.
    return { problem: storageRefusalOf(error)?.message ?? "The flow's copy couldn't be bound to its project, so nothing ran." };
  }
}
