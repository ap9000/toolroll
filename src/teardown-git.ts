/**
 * Git for teardown (landed-cleanup.ts and the checkout removal it drives in worktree.ts), run by Toolroll's own
 * process inside the shared repository a build can write to. A build can plant hooks in .git/hooks and settings in
 * .git/config (or a worktree's config.worktree), so every teardown command runs hardened: an allowlisted environment
 * with no system or global config (remote-main.ts's), no hooks, no fsmonitor, no ext transport, no prompts and no
 * automatic maintenance.
 *
 * Settings that name a command, and includes (which could bring them in from a file nobody looked at), are not
 * overridden but refused: before each command the repository's own config is read with includes off, and if it sets
 * any of them the command never runs. The refusal is a failed git result, so every caller's existing doubt applies and
 * nothing is removed.
 */
import { execFile, spawnSync } from "node:child_process";
import { accessSync, closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { quarantined } from "./checkout-hold.js";
import { CheckoutBusy, ensureGitViewsRoot, withCheckoutLock } from "./git-views.js";
import { gitIncident, type GitIncident } from "./git-incident.js";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { run, type ExecResult, type RunOptions } from "./exec.js";
import { ENV, ENV_ALLOWLIST } from "./remote-main.js";
import { WORKTREE_TIMEOUT_MS, type Runner } from "./worktree.js";
import { FOLDER_DIDNT_ANSWER, folderAnswers } from "./folder-gate.js";
import { ENGINE_CHECK_ENV, resolveEngineBinary, type EngineChannel } from "./engine-launch.js";

let activeGitEngineClient: EngineChannel | null = null;

/** Attach the process's live `toolroll-engine` role client so async git guards run over its FD blocking pool. */
export function setActiveGitEngineClient(client: EngineChannel | null): void {
  activeGitEngineClient = client;
}

function engineBinary(): string {
  const bin = resolveEngineBinary();
  if (bin === null) throw new Error("toolroll-engine binary is unavailable");
  return bin;
}

function execEngineGitCheck(args: readonly string[], timeoutMs: number, signal?: AbortSignal): Promise<{ ok: true; stdout: string } | { ok: false; timedOut: boolean }> {
  let bin: string;
  try { bin = engineBinary(); } catch { return Promise.resolve({ ok: false, timedOut: false }); }
  return new Promise(resolveCall => {
    execFile(bin, ["git-check", ...args], { cwd: "/", env: ENGINE_CHECK_ENV, encoding: "utf8", timeout: timeoutMs, signal, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err !== null) {
        const timedOut = Boolean((err as { killed?: boolean; code?: string }).killed || (err as NodeJS.ErrnoException).code === "ETIMEDOUT");
        resolveCall({ ok: false, timedOut });
        return;
      }
      resolveCall({ ok: true, stdout });
    });
  });
}

/** beforeRemove runs synchronously after preflight, immediately before destructive execution. */
export type Git = (cwd: string, args: readonly string[], beforeRemove?: () => boolean) => Promise<ExecResult>;

/** Fixed on every teardown command, ahead of its own arguments. */
export const TEARDOWN_FLAGS: readonly string[] = [
  "--no-optional-locks", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "protocol.ext.allow=never",
  "-c", "core.untrackedCache=false", "-c", "status.showUntrackedFiles=normal",
  "-c", "core.trustctime=true", "-c", "core.checkStat=default",
  // The operator's ignore file at git's default place, never the checkout's value. Their own global or system
  // value (carriedSettings, later in argv) still wins.
  "-c", "core.excludesFile=" + join(process.env["XDG_CONFIG_HOME"] || join(homedir(), ".config"), "git", "ignore"),
  "-c", "credential.helper=", "-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "submodule.recurse=false",
];

/** Exit code of a refused command (git's own fatal code, so no caller reads it as "not found" or "no"). */
export const REFUSED_CODE = 128;
const REFUSED_PREFIX = "Toolroll won't run git here: ";

/**
 * Which repository config the plane's git accepts: deny by default (security scans of the round-2 fixes). A key is
 * `section[.subsection].variable`: the section is before the first dot, the variable after the last, and the
 * subsection — any bytes at all, empty included — between them; section and variable compare case-insensitively, as
 * git reads them, and every rule holds whatever the subsection is (Codex review of e48e9d8d: `filter..clean`).
 *
 * A section must be known (KNOWN_SECTIONS). A known section is wholly inert ("any"), inert but for named variables
 * (`deny`), or inert only for named variables (`allow`: any other variable in it, known or not, is refused). Unknown
 * sections are refused, whatever git version runs: the audit covers git 2.50.1's git-config(1) (and the keys our own
 * product and git-lfs set), and a newer git's new keys land in a section this list doesn't know, or a variable an
 * `allow` list doesn't name, and are refused until audited. test/attacks/checkout-git-config-audit.test.ts holds the
 * table (aliases, URL rewrites, protocol policy, hooks by config, trace targets, tar filters, every program key).
 */
type SectionRule = "any" | { deny: readonly string[] } | { allow: readonly string[] };
const KNOWN_SECTIONS: ReadonlyMap<string, SectionRule> = new Map<string, SectionRule>(Object.entries({
  core: { allow: ["repositoryformatversion", "filemode", "bare", "logallrefupdates", "ignorecase", "precomposeunicode", "autocrlf", "eol", "safecrlf",
    "symlinks", "hookspath", "fsmonitor", "excludesfile", "attributesfile", "quotepath", "longpaths", "untrackedcache", "sharedrepository", "compression",
    "loosecompression", "bigfilethreshold", "preloadindex", "checkstat", "trustctime", "abbrev", "commentchar", "commentstring", "whitespace", "fscache",
    "packedgitlimit", "packedgitwindowsize", "deltabasecachelimit", "multipackindex", "commitgraph", "splitindex", "warnambiguousrefs", "notesref",
    "sparsecheckout", "sparsecheckoutcone", "filesreflocktimeout", "packedrefstimeout", "usereplacerefs", "fsync", "fsyncmethod", "fsyncobjectfiles",
    "checkroundtripencoding", "protecthfs", "protectntfs", "logallrefupdates", "restrictinheritedhandles", "maxtreedepth", "createobject"] },
  // A remote: never its helper programs; its URLs are checked apart (helperUrl).
  remote: { allow: ["url", "pushurl", "fetch", "push", "mirror", "tagopt", "prune", "prunetags", "promisor", "partialclonefilter", "skipdefaultupdate",
    "skipfetchall", "followremotehead", "serveroption", "proxy", "proxyauthmethod"] },
  branch: "any", user: "any", init: "any", pull: "any", push: "any", fetch: "any", status: "any", color: "any", advice: "any", extensions: "any",
  worktree: "any", index: "any", pack: "any", feature: "any", rerere: "any", tag: "any", log: "any", format: "any", i18n: "any", safe: "any",
  blame: "any", column: "any", grep: "any", apply: "any", rebase: "any", help: "any", versionsort: "any", checkout: "any", clean: "any",
  notes: "any", splitindex: "any", transfer: "any", fsck: "any", receive: "any", repack: "any", maintenance: "any", mailmap: "any", am: "any",
  reset: "any", stash: "any", commit: "any", http: "any",
  merge: { allow: ["conflictstyle", "ff", "log", "renormalize", "stat", "autostash", "defaulttoupstream", "renamelimit", "renames", "directoryrenames",
    "verifysignatures", "tool", "guitool", "branchdesc", "suppressdest", "name", "recursive"] },
  diff: { allow: ["algorithm", "renames", "renamelimit", "noprefix", "mnemonicprefix", "context", "interhunkcontext", "colormoved", "colormovedws",
    "indentheuristic", "statgraphwidth", "statnamewidth", "submodule", "ignoresubmodules", "orderfile", "tool", "guitool", "wserrorhighlight", "relative",
    "dirstat", "suppressblankempty", "autorefreshindex", "srcprefix", "dstprefix", "xfuncname", "funcname", "binary", "cachetextconv", "wordregex"] },
  submodule: { deny: ["update"] },
  gc: { deny: ["recentobjectshook"] },
  uploadpack: { deny: ["packobjectshook"] },
  // git-lfs's own: lfsCommand decides (inert keys only); filter: git-lfs's exact values only (runsCommand).
  lfs: "any",
  ssh: { allow: ["variant"] },
}));
/** A remote URL git hands to a remote helper: `<helper>::…`, or a scheme git has no transport of its own for (it runs
 * git-remote-<scheme>). scp-like `host:path`, `user@host:path` and plain paths are git's own. */
const OWN_SCHEMES = new Set(["https", "http", "ssh", "git", "file", "git+ssh", "ssh+git"]);
function helperUrl(value: string): boolean {
  const url = value.trim();
  if (url.includes("::")) return true;
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(url);
  return scheme !== null && !OWN_SCHEMES.has(scheme[1]!.toLowerCase());
}

/** A config key's parts as git names them: section and variable lowercased, the subsection as it is (or null). */
function keyParts(key: string): { section: string; subsection: string | null; variable: string } {
  const first = key.indexOf(".");
  const last = key.lastIndexOf(".");
  if (first < 0) return { section: key.toLowerCase(), subsection: null, variable: "" };
  return { section: key.slice(0, first).toLowerCase(), subsection: first === last ? null : key.slice(first + 1, last), variable: key.slice(last + 1).toLowerCase() };
}

/** git-lfs settings that name no program (where it fetches, what, whether it checks locks, how it signs in); any other
 * `lfs.*` key in a checkout's own config could (extensions, custom and standalone transfer agents), so it's refused.
 * Shared single source of truth with Rust `git_guard.rs` (`src/lfs-allowlist.json`). */
const LFS_ALLOWLIST = JSON.parse(readFileSync(join(import.meta.dirname, "lfs-allowlist.json"), "utf8")) as {
  plain: readonly string[];
  subsection: readonly string[];
};
const INERT_LFS_PLAIN = new Set<string>(LFS_ALLOWLIST.plain);
const INERT_LFS_SUBSECTION = new Set<string>(LFS_ALLOWLIST.subsection);
const lfsCommand = (key: string): boolean => {
  const { section, subsection, variable } = keyParts(key);
  if (section !== "lfs") return false;
  return subsection === null ? !INERT_LFS_PLAIN.has(variable) : !INERT_LFS_SUBSECTION.has(variable);
};

/** core.fsmonitor as a boolean is git's own daemon; anything else is a command to run. */
const BOOLEAN = /^(|true|false|yes|no|on|off|-?\d+)$/i;

/** Whether one setting can run a command (or bring in config nobody read), whatever scope it came from. git-lfs's own
 * filters, exactly as `git lfs install` writes them (LFS_FILTER), are the one filter allowed, and only where the caller
 * has also refused a `.lfsconfig` naming a git-lfs extension (`lfsChecked`): git-lfs reads that file as it runs. */
function runsCommand(key: string, value: string, lfsChecked: boolean): boolean {
  const { section, subsection, variable } = keyParts(key);
  if (section === "core" && variable === "fsmonitor") return !BOOLEAN.test(value.trim());
  // A filter: whether it is required names no program; its commands only git-lfs's own, exactly, beside a checked
  // .lfsconfig.
  if (section === "filter") return !((variable === "required" && BOOLEAN.test(value.trim())) || (lfsChecked && subsection === "lfs" && LFS_FILTER.get(`filter.lfs.${variable}`) === value));
  if (section === "lfs") return lfsCommand(key);
  if (section === "remote" && (variable === "url" || variable === "pushurl") && helperUrl(value)) return true;
  const rule = KNOWN_SECTIONS.get(section);
  if (rule === undefined) return true;
  if (rule === "any") return false;
  if ("deny" in rule) return rule.deny.includes(variable);
  return !rule.allow.includes(variable);
}

/** The command-running setting a `git config --list --show-scope -z` listing sets, or null. Only local and worktree
 * scope count: teardown commands never read system or global config. `lfsChecked`: the caller refuses a checkout whose
 * `.lfsconfig` names a git-lfs extension (lfsExtensionIn), so git-lfs's own exact filters may stand (runsCommand).
 * Fails closed: a listing that can't be classified names a setting. */
export function commandSetting(listing: string, options: { lfsChecked?: boolean } = {}): string | null {
  try {
    const fields = listing.split("\0");
    for (let at = 0; at + 1 < fields.length; at += 2) {
      const scope = fields[at]!;
      const entry = fields[at + 1]!;
      if (scope !== "local" && scope !== "worktree") continue;
      const newline = entry.indexOf("\n");
      const key = newline < 0 ? entry : entry.slice(0, newline);
      const value = newline < 0 ? "" : entry.slice(newline + 1);
      if (runsCommand(key, value, options.lfsChecked === true)) return key.toLowerCase();
    }
    return null;
  } catch { return "a setting that couldn't be read"; }
}


/**
 * What the plane's git on a build's checkout keeps of the operator's own (global and system) configuration: values,
 * never commands — identity, line endings, ignore and case settings — and git-lfs's filters only as git-lfs itself
 * installs them, exactly. Everything else there (filters, diff drivers, fsmonitor, signing and its key commands,
 * whatever an include brings in) is left out, so nothing in it can run a file of the checkout's.
 */
const CARRIED_VALUES = new Set(["user.name", "user.email", "core.autocrlf", "core.eol", "core.safecrlf", "core.excludesfile", "core.ignorecase",
  "core.precomposeunicode", "core.quotepath", "core.filemode", "core.symlinks", "core.longpaths"]);
const LFS_FILTER: ReadonlyMap<string, string> = new Map(Object.entries({
  "filter.lfs.clean": "git-lfs clean -- %f", "filter.lfs.smudge": "git-lfs smudge -- %f", "filter.lfs.process": "git-lfs filter-process", "filter.lfs.required": "true",
}));

/** The `-c` settings that carry the operator's own values (CARRIED_VALUES, LFS_FILTER) from a global/system listing. */
export function carriedSettings(listing: string): string[] {
  const fields = listing.split("\0");
  const carried = new Map<string, string>();
  for (let at = 0; at + 1 < fields.length; at += 2) {
    if (fields[at] !== "global" && fields[at] !== "system") continue;
    const entry = fields[at + 1]!;
    const newline = entry.indexOf("\n");
    if (newline < 0) continue;
    const key = entry.slice(0, newline).toLowerCase();
    const value = entry.slice(newline + 1);
    if (CARRIED_VALUES.has(key) || LFS_FILTER.get(key) === value) carried.set(key, value);
  }
  return [...carried].flatMap(([key, value]) => ["-c", `${key}=${value}`]);
}

/** Why a teardown command was refused, or null when `result` isn't a refusal. */
export function refusal(result: ExecResult): string | null {
  return result.code === REFUSED_CODE && result.stderr.startsWith(REFUSED_PREFIX) ? result.stderr.slice(REFUSED_PREFIX.length).trim() : null;
}

const refused = (why: string): ExecResult => ({ code: REFUSED_CODE, stdout: "", stderr: `${REFUSED_PREFIX}${why}\n`, timedOut: false, notFound: false });

/** Status and the plane's index/worktree comparisons can silently omit tracked edits. Two-commit
 * diffs (evidence and ancestry) don't consult the checkout. */
function checksCheckout(args: readonly string[]): boolean {
  // Global flags on these calls are switches or -c key=value pairs.
  const command = args.findIndex((arg, i) => !arg.startsWith("-") && args[i - 1] !== "-c");
  if (args[command] === "status") return true;
  if (!args.includes("--quiet") && !args.includes("--raw")) return false;
  if (args[command] === "diff-index") return true;
  if (args[command] !== "diff") return false;
  const end = args.indexOf("--", command + 1);
  return args.slice(command + 1, end < 0 ? undefined : end).filter(arg => !arg.startsWith("-")).length < 2;
}

/** Read the stored bits even when Git would clear them for materialized files. */
const INDEX_TAGS = ["-c", "core.sparseCheckout=false", "ls-files", "-v", "-z", "--full-name"];
type IndexContext = { dirs: BoundDirs; binding: GitBinding | undefined; git: string; limit: Limit | undefined };
const hiddenEdit = (path: string, flag = "skip-worktree") =>
  `Git can hide edits to ${JSON.stringify(path)} (${flag}). Clear the flag before continuing.`;

/** Only the recorded project can exempt a path. Ask Git once for all included paths, using the
 * project's frozen config and patterns (including its cone mode), never the linked admin files.
 * No binding, unreadable rules or a Git without check-rules all leave the marks refused. */
function indexProblem(listing: string, context?: IndexContext, staged = false): string | null {
  if (listing !== "" && !listing.endsWith("\0")) return "the checkout's index listing was cut short";
  const marks = /(?:^|\0)([a-zS]) ([^\0]*)/g;
  let marked = marks.exec(listing);
  if (!marked) return null;
  const skipped: string[] = [];
  do {
    const path = staged ? marked[2]!.slice(marked[2]!.indexOf("\t") + 1) : marked[2]!;
    // -v lowercases any assume-unchanged tag, even a simultaneous skip-worktree.
    if (marked[1] !== "S") return hiddenEdit(path, "assume-unchanged");
    if (!context || path.includes("\ufffd") || /(?:^|\/)\.{0,2}(?:\/|$)/.test(path)) return hiddenEdit(path);
    skipped.push(path);
  } while ((marked = marks.exec(listing)) !== null);

  const { dirs, binding, git, limit } = context;
  const first = skipped[0]!;
  try {
    const repo = binding?.repo ?? binding?.sparseRepo?.();
    if (!repo || binding?.fullCheckout || recordedCommonDir(repo) !== dirs.common) return hiddenEdit(first);
    // regularFileBytes refuses a linked file. Its parent must not redirect into the build either.
    if (!lstatSync(join(dirs.common, "info")).isDirectory()) return hiddenEdit(first);
    const rules = viewedGitSync(repo, ["sparse-checkout", "check-rules", "-z"], {
      binding: { repo }, git, buffer: true, input: Buffer.from(skipped.join("\0") + "\0"),
      maxBuffer: CONFIG_READ_BYTES, timeoutMs: CONFIG_READ_MS,
      ...(limit ? { deadline: Date.now() + limit() } : {}),
    });
    if (rules.status !== 0) return hiddenEdit(first);
    if (rules.stdout.length) return hiddenEdit(rules.stdout.toString("utf8").split("\0", 1)[0]!);
  } catch { return hiddenEdit(first); }

  // Stop at the first missing component. Never follow a link (including a dangling one)
  // or mistake an unreadable path for a missing file.
  for (const path of skipped) {
    try {
      const parts = path.split("/");
      let at = dirs.checkout;
      for (const [i, part] of parts.entries()) {
        at = join(at, part);
        const entry = lstatSync(at, { throwIfNoEntry: false });
        if (entry === undefined) break;
        if (!entry.isDirectory() || i === parts.length - 1) return hiddenEdit(path);
      }
    } catch { return hiddenEdit(path); }
  }
  return null;
}

/** Use the same index and hardened environment as the command that needs a clean checkout.
 * Direct Chat's isolated clones never inherit a project's sparse settings. */
export function checkCheckoutIndexSync(args: readonly string[], read: (args: string[]) => string, context?: IndexContext): void {
  if (!checksCheckout(args)) return;
  const problem = indexProblem(read([...INDEX_TAGS, "--", ":/"]), context);
  if (problem !== null) throw new Error(problem);
}

/** Refuse nested repositories via Rust `git_guard::has_nested_repo` (engine FD blocking pool or `git-check nested`). */
async function nestedRepository(path: string, limit?: Limit): Promise<boolean> {
  const timeout = limit === undefined ? 15_000 : Math.min(15_000, limit());
  if (timeout <= 0) throw new Error("the read's deadline passed");
  if (activeGitEngineClient !== null) {
    try {
      const res = await activeGitEngineClient.request<{ nested?: boolean }>("POST", "/v1/git/nested", { path }, Math.max(1, timeout));
      if (res.status === 200 && typeof res.body?.nested === "boolean") return res.body.nested;
    } catch { /* fall through to standalone hardened CLI check */ }
  }
  const left = limit === undefined ? 15_000 : Math.min(15_000, limit());
  if (left <= 0) throw new Error("the read's deadline passed");
  const ran = await execEngineGitCheck(["nested", "--path", path], Math.max(1, left));
  if (!ran.ok) throw new Error("nested repository check failed");
  const parsed = JSON.parse(ran.stdout) as { nested?: unknown };
  if (typeof parsed.nested !== "boolean") throw new Error("nested repository check returned invalid response");
  return parsed.nested;
}

/**
 * Runs `work` with a write view of `cwd`'s repository (gitView): the view, and how to restore git's output. From a
 * folder inside a checkout, the view is of the checkout git would find (checkoutRootOf); with none, git's own "not a
 * git repository", nothing run. One whose `.git` or config can't be read as git reads it, or isn't bound to one
 * repository (boundDirs; `binding.repo` when the caller has the project's), is refused; so is a command whose
 * repository changed under it while git ran.
 */
async function inView(cwd: string, binding: GitBinding, work: (view: GitView, restore: (result: ExecResult, args: readonly string[]) => ExecResult) => Promise<ExecResult>, after = true, lockTimeoutMs?: number, doing?: string, gitFile = "git", limit?: Limit): Promise<ExecResult> {
  if (limit !== undefined && limit() <= 0) return busyRefusal("the read's deadline passed");
  const root = checkoutRootOf(cwd);
  if (root === null) return NOT_A_REPOSITORY;
  // One plane git command at a time on a checkout (git-views.ts withCheckoutLock: re-entrant along one call chain).
  let key: string;
  try { key = realpathSync(root); } catch { return refused("the checkout couldn't be found"); }
  const effectiveLockTimeout = limit === undefined
    ? lockTimeoutMs
    : Math.max(0, lockTimeoutMs === undefined ? limit() : Math.min(lockTimeoutMs, limit()));
  try {
    return await withCheckoutLock(realpathSync(homedir()), key, async () => {
      if (limit !== undefined && limit() <= 0) return busyRefusal("the read's deadline passed");
      let view: GitView;
      try { view = await gitViewAsync(root, "write", binding, gitFile, limit, doing); } catch (error) {
        if (limit !== undefined && limit() <= 0) return busyRefusal("the read's deadline passed");
        return refused(error instanceof Error ? error.message : "the checkout couldn't be read");
      }
      try {
        const result = await work(view, (result, args) => ({ ...result, stdout: view.restore(result.stdout, args), stderr: view.restore(result.stderr, args) }));
        if (!after) return result;
        if (limit !== undefined && limit() <= 0) return busyRefusal("the read's deadline passed");
        const why = await view.settleAsync();
        if (why !== null && limit !== undefined && limit() <= 0) return busyRefusal("the read's deadline passed");
        return why === null ? result : refused(why);
      } finally { view.dispose(); }
    }, effectiveLockTimeout);
  } catch (error) {
    // Toolroll's own lock on this checkout outlasted the wait: still a refusal to every caller, marked as only that.
    if (error instanceof CheckoutBusy) return busyRefusal(error.message);
    if (limit !== undefined && limit() <= 0) return busyRefusal("the read's deadline passed");
    return refused(error instanceof Error ? error.message : "the checkout is busy");
  }
}

/** The one way teardown runs git, including the target checkout immediately before removal. Every command runs
 * against a write view of its repository (gitView), whose config is the one inspected and whose info is a copy, so a
 * setting or attributes file an agent adds after the inspection is never read (a build's process can outlive its turn:
 * on macOS containment is observational, src/containment.ts, and a sibling build shares the repository). A removal's
 * target is bound to the same repository as the folder it is removed from. A removal without --force runs under the
 * target's own view (its own config.worktree folded in), so git's last check of whether it is clean reads it as the
 * target itself would. `binding.repo`: the project's main checkout, from the plane's records, when the caller has it. */
export function teardownGit(runner: Runner = run, binding: GitBinding = {}, lockTimeoutMs?: number, gitFile = "git", deadlineMs?: number): Git {
  const limit: Limit | undefined = deadlineMs === undefined ? undefined : () => deadlineMs - Date.now();
  const gitCmd = () => runner === run ? resolveGitExecutable(gitFile) : "git";
  const options = (cwd: string, env: Record<string, string>) => {
    const timeoutMs = limit === undefined ? WORKTREE_TIMEOUT_MS : Math.max(1, Math.min(WORKTREE_TIMEOUT_MS, limit()));
    return { cwd, envAllowlist: ENV_ALLOWLIST, env: { ...ENV, ...env }, timeoutMs, maxBuffer: 512 * 1024 * 1024 };
  };
  const configProblem = async (cwd: string, env: Record<string, string>): Promise<ExecResult | null> => {
    if (limit !== undefined && limit() <= 0) return busyRefusal("the read's deadline passed");
    // git-lfs's own filters may stand only beside a .lfsconfig that names no extension (commandSetting's lfsChecked).
    if (await lfsExtensionInAsync(env["GIT_WORK_TREE"] ?? cwd, limit)) return limit !== undefined && limit() <= 0 ? busyRefusal("the read's deadline passed") : refused("the checkout's .lfsconfig sets a git-lfs key that can run a command");
    if (limit !== undefined && limit() <= 0) return busyRefusal("the read's deadline passed");
    const config = await runner(gitCmd(), ["--no-optional-locks", "config", "--list", "--no-includes", "--show-scope", "-z"], options(cwd, env));
    if (config.code !== 0) return config.timedOut || (limit !== undefined && limit() <= 0) ? busyRefusal("the read's deadline passed") : { ...refused("its config couldn't be read"), signal: config.signal ?? null };
    const key = commandSetting(config.stdout, { lfsChecked: true });
    return key === null ? null : refused(`the project's git config sets ${key}, which can run a command`);
  };
  return (cwd, args, beforeRemove) => inView(cwd, binding, async (view, restore) => {
    const problem = await configProblem(cwd, view.env);
    if (problem !== null) return problem;
    const removal = args[0] === "worktree" && args[1] === "remove";
    const forced = removal && args.includes("--force");
    const inspection = args.includes("status") || args.includes("diff");
    const target = removal ? resolve(cwd, args.at(-1)!) : cwd;
    const doing = teardownDoing(args);
    const safeArgs = [...args];
    if (inspection && !safeArgs.includes("--ignore-submodules=all")) {
      const command = safeArgs.findIndex(arg => arg === "status" || arg === "diff");
      safeArgs.splice(command + 1, 0, "--ignore-submodules=all");
    }
    const ran = async (env: Record<string, string>) => {
      if (limit !== undefined && limit() <= 0) return busyRefusal("the read's deadline passed");
      const runOptions = options(cwd, env);
      if (removal && quarantined(target)) return refused("the checkout transfer is incomplete");
      if (beforeRemove !== undefined && !beforeRemove()) return refused("the checkout is no longer available for removal");
      return restore(await runner(gitCmd(), [...TEARDOWN_FLAGS, ...WRITE_VIEW_FLAGS, ...safeArgs], runOptions), args);
    };
    if (!(removal || inspection || checksCheckout(args) || args.includes("checkout") || args.includes("clean"))) return ran(view.env);
    // The checkout the command acts on, in its own view (bound to the same repository), checked first.
    return inView(target, { repo: binding.repo ?? dirname(view.dirs.common) }, async targetView => {
      if (removal) {
        const targetProblem = await configProblem(target, targetView.env);
        if (targetProblem !== null) return targetProblem;
      }
      try {
        if (existsSync(target) && await nestedRepository(target, limit)) return refused("the checkout contains a nested repository");
      } catch {
        return limit !== undefined && limit() <= 0 ? busyRefusal("the read's deadline passed") : refused("the checkout couldn't be inspected for nested repositories");
      }
      if (limit !== undefined && limit() <= 0) return busyRefusal("the read's deadline passed");
      // ls-files reads index entries only; it cannot run submodule filters. Even an uninitialized
      // gitlink is kept, so worktree remove's internal status can never traverse it.
      const index = await runner(gitCmd(), [...TEARDOWN_FLAGS, ...WRITE_VIEW_FLAGS, ...INDEX_TAGS, "--stage", "--", ":/"], options(target, targetView.env));
      if (index.code !== 0 || index.heldOutput || index.timedOut || index.notFound) return index.timedOut || (limit !== undefined && limit() <= 0) ? busyRefusal("the read's deadline passed") : { ...refused("the checkout's index couldn't be read"), signal: index.signal ?? null };
      // A removal called from the main checkout names the project independently of the target.
      const project = removal && !view.dirs.linked && targetView.dirs.linked ? { repo: cwd } : binding;
      const hidden = indexProblem(index.stdout, { dirs: targetView.dirs, binding: project, git: gitFile, limit }, true);
      if (hidden !== null) return refused(hidden);
      if (/(?:^|\0). 160000 /.test(index.stdout)) return refused("the checkout contains a gitlink");
      // git's own clean check in a removal (a `status` it runs in the target) reads the config GIT_COMMON_DIR names:
      // the target's view, inspected above, so it judges the target by the target's own settings.
      return ran(removal && !forced ? { ...view.env, GIT_COMMON_DIR: targetView.env["GIT_COMMON_DIR"]! } : view.env);
      // A removed target has no git directory left to prove: the folder it was removed from is proven instead.
    }, !removal, lockTimeoutMs, doing, gitFile, limit);
  }, true, lockTimeoutMs, teardownDoing(args), gitFile, limit);
}

/** What teardown git is doing, for an incident's notice: removing a checkout, or looking one over to tidy it. */
function teardownDoing(args: readonly string[]): string {
  return args.includes("worktree") && args.includes("remove") ? "removing an old checkout" : "tidying an old checkout";
}

/** What a build's git is doing, for an incident's notice. */
function checkoutDoing(args: readonly string[]): string {
  if (args.includes("worktree")) return args.includes("remove") ? "removing a checkout" : args.includes("move") ? "moving a checkout" : args.includes("add") ? "making a checkout" : "listing checkouts";
  if (args.some(arg => arg === "commit" || arg === "add" || arg === "merge" || arg === "rebase" || arg === "reset" || arg === "checkout" || arg === "switch")) return "saving a build's work";
  if (args.some(arg => arg === "fetch" || arg === "push")) return "updating a repository";
  return "reading a build's checkout";
}

/**
 * Git on a build's checkout, as the plane runs it outside every fence (staging, committing and inspecting the build's
 * work): the same fixed hardening as teardown (no hooks, fsmonitor, ext transport, credential helpers or automatic
 * maintenance, no submodule recursion, no signing), refused outright when the checkout's own config includes a file
 * or names a command — a filter, an external diff, a textconv, a pager — which a build could have planted. It reads no
 * global or system config: only their values (identity, line endings, a standard git-lfs install) are carried over.
 * It never enters a submodule or nested repository (whose config it never read).
 */
/**
 * Whether a checkout's own git config (its repository's config and its worktree's config.worktree) includes another
 * file, read without git: every git command follows includes as it starts, so an include of the build's could point
 * git at any file, a pipe that never ends among them. Each file is read only as the regular file it is, bounded; one
 * that can't be read so counts as including.
 */
/** What is left of a caller's deadline, in ms (viewedGitSync's `deadline`): absent, no deadline. */
type Limit = (() => number) & { signal?: AbortSignal };
/** A setup call's time limit: its own five seconds, or less when a caller's deadline leaves less (never below 1 ms;
 * a caller checks the deadline itself before calling). */
const setupTimeout = (limit?: Limit): number => limit === undefined ? 5_000 : Math.max(1, Math.min(5_000, limit()));

export function checkoutIncludes(checkout: string, gitFile = "git", limit?: Limit): boolean {
  return checkoutIncludeReason(checkout, gitFile, limit) !== null;
}

async function checkoutIncludeReasonAsync(checkout: string, limit?: Limit): Promise<string | null> {
  const dirs = gitDirsOf(checkout);
  if (dirs === null) return "its .git isn't one repository's own folder";
  for (const path of [join(dirs.common, "config"), join(dirs.gitdir, "config.worktree")]) {
    if (!existsSync(path) && path.endsWith("config.worktree")) continue;
    const found = await includeInAsync(path, limit);
    if (found !== null) return `${basename(path)}: ${found}`;
  }
  return null;
}

/** Why a checkout's git config can't be trusted as read (an include it names, a file that isn't a plain readable one,
 * an expired deadline, or a `.git` that isn't one repository's own), or null when it can. */
function checkoutIncludeReason(checkout: string, gitFile = "git", limit?: Limit): string | null {
  const dirs = gitDirsOf(checkout);
  if (dirs === null) return "its .git isn't one repository's own folder";
  for (const path of [join(dirs.common, "config"), join(dirs.gitdir, "config.worktree")]) {
    if (!existsSync(path) && path.endsWith("config.worktree")) continue;
    if (limit !== undefined && limit() <= 0) return INCLUDE_PARSE_TIMED_OUT;
    const found = includeIn(path, gitFile, limit);
    if (found !== null) return `${basename(path)}: ${found}`;
  }
  return null;
}

/** One config file, read only as the regular file it is (bounded), preserving raw bytes, or null. */
function regularFileBytes(path: string): Buffer | null {
  // Opened without following a link and without blocking, then judged by what was opened: a FIFO swapped in after a
  // look never hangs the read (eval-harness review 1, finding 7).
  let fd: number | null = null;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const held = fstatSync(fd);
    if (!held.isFile() || held.size > 1024 * 1024) return null;
    return readFileSync(fd);
  } catch { return null; } finally { if (fd !== null) closeSync(fd); }
}

/** One config file, read only as the regular file it is (bounded) as UTF-8, or null. */
function regularFile(path: string): string | null {
  return regularFileBytes(path)?.toString("utf8") ?? null;
}

/** A checkout's git directory and common directory, as git finds them from its `.git` (a folder, or a one-line
 * `gitdir: ` file); null when the pointer isn't one git would read the same way. */
function gitDirsOf(checkout: string, vouched: ReadonlySet<string> = NO_VOUCHED): { gitdir: string; common: string } | null {
  let gitdir = join(checkout, ".git");
  try {
    if (!lstatSync(gitdir).isDirectory()) {
      // As git reads a .git file: "gitdir: " then the path, one line; anything else (more lines, stray space) refused.
      const text = (regularFile(gitdir) ?? "").replace(/\r?\n$/, "");
      if (!text.startsWith("gitdir: ") || /[\r\n]/.test(text)) return null;
      const pointer = text.slice("gitdir: ".length);
      if (pointer === "" || pointer !== pointer.trim()) return null;
      gitdir = resolve(checkout, pointer);
    }
  } catch { return null; }
  // Where the checkout's own files point (a build can write both): read, in the console, only while that folder
  // answered a look lately, and never vouched for by the checkout pool's spelling (folder-gate.ts). Held back: not one
  // git would read the same way, so every caller refuses.
  // `vouched`: the very folders this view was made from, read again after git ran (settle). They answered moments ago
  // and git just ran in them; the gate's staleness is no evidence about them. Anything they now point elsewhere is
  // gated as ever, so a re-pointed `.git` or `commondir` is never read on the console's thread on its say.
  if (gitdir !== join(checkout, ".git") && !vouched.has(gitdir) && !folderAnswers(gitdir, true)) return null;
  const named = regularFile(join(gitdir, "commondir"))?.trim();
  const common = named === undefined || named === "" ? gitdir : resolve(gitdir, named);
  if (common !== gitdir && !vouched.has(common) && !folderAnswers(common, true)) return null;
  return { gitdir, common };
}


/** What includeIn answers when Git didn't finish parsing the file in time: still a refusal, named as what it is. */
const INCLUDE_PARSE_TIMED_OUT = "Git didn't finish reading it in time";
/** The include parse's own limit: a loaded machine (a CI runner's parallel test files) can take seconds to start git, and
 * a refusal that names a slow machine an "unreadable file" sent two releases chasing a config that was fine. */
const INCLUDE_PARSE_MS = 15_000;

function parseIncludeOutput(stdout: string): string | null {
  try {
    const out = JSON.parse(stdout) as { found?: unknown };
    return out.found === null ? null : typeof out.found === "string" ? out.found : "an unreadable file";
  } catch { return "an unreadable file"; }
}

/** The include key one config file sets via Rust `git_guard::check_config_include` (synchronous callers). */
function includeIn(path: string, _gitFile = "git", limit?: Limit): string | null {
  if (limit !== undefined && limit() <= 0) return INCLUDE_PARSE_TIMED_OUT;
  let bin: string;
  try { bin = engineBinary(); } catch { return "an unreadable file"; }
  const parsed = spawnSync(bin, ["git-check", "config-include", "--file", path], {
    cwd: "/",
    env: ENGINE_CHECK_ENV,
    encoding: "utf8",
    timeout: limit === undefined ? INCLUDE_PARSE_MS : Math.max(1, Math.min(INCLUDE_PARSE_MS, limit())),
    killSignal: "SIGKILL",
  });
  if (parsed.status === null && (parsed.signal === "SIGKILL" || (parsed.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT")) return INCLUDE_PARSE_TIMED_OUT;
  return parsed.status === 0 ? parseIncludeOutput(parsed.stdout) : "an unreadable file";
}

/** Async include check via active engine FD blocking pool (or `toolroll-engine git-check config-include`). */
async function includeInAsync(path: string, limit?: Limit): Promise<string | null> {
  const timeout = limit === undefined ? INCLUDE_PARSE_MS : Math.min(INCLUDE_PARSE_MS, limit());
  if (timeout <= 0) return INCLUDE_PARSE_TIMED_OUT;
  if (activeGitEngineClient !== null) {
    try {
      const res = await activeGitEngineClient.request<{ found?: unknown }>("POST", "/v1/git/config-include", { file: path }, Math.max(1, timeout));
      if (res.status === 200 && (res.body?.found === null || typeof res.body?.found === "string")) {
        return res.body.found;
      }
    } catch { /* fall through to standalone hardened CLI check on engine outage */ }
  }
  const left = limit === undefined ? INCLUDE_PARSE_MS : Math.min(INCLUDE_PARSE_MS, limit());
  if (left <= 0) return INCLUDE_PARSE_TIMED_OUT;
  const ran = await execEngineGitCheck(["config-include", "--file", path], Math.max(1, left), limit?.signal);
  if (!ran.ok) return ran.timedOut ? INCLUDE_PARSE_TIMED_OUT : "an unreadable file";
  return parseIncludeOutput(ran.stdout);
}

/**
 * A checkout's git directories, bound (Codex review of e48e9d8d): read once from its `.git`, as real paths, and proven
 * to be one repository's own, so no pointer, `commondir` file or link the agent can still change decides where the
 * plane's git writes. A main checkout's `.git` is a real folder (not a link) holding no `commondir`; a linked one's is a
 * one-line `gitdir: ` file naming `<common>/worktrees/<id>`, a real folder whose `commondir` resolves to that common
 * folder and whose `gitdir` names this checkout's `.git` back, and whose common folder is the `.git` folder of a main
 * checkout. With `repo` (the project's main checkout, from the plane's own records) the common folder must be the real
 * path of its `.git` folder, a real one holding no `commondir`. Throws with the reason otherwise.
 */
type BoundDirs = { checkout: string; gitdir: string; common: string; linked: boolean;
  /** The folders as the checkout's pointers spell them (before real paths), for settle's own re-read (gitDirsOf). */
  spelled: readonly string[] };
const NO_VOUCHED: ReadonlySet<string> = new Set();
export type GitBinding = {
  repo?: string | null;
  /** For otherwise unbound reads, consult the project record only if the index has skipped files. */
  sparseRepo?: () => string | null;
  /** An independent copy's own config cannot authorize omissions. */
  fullCheckout?: boolean;
};
type CheckoutBinding = GitBinding & { beforeRemove?: (() => boolean) | undefined; readLimit?: Limit };
function boundDirs(checkout: string, binding: GitBinding = {}, vouched: ReadonlySet<string> = NO_VOUCHED): BoundDirs {
  const fail = (why: string): never => { throw new Error(`the checkout's .git ${why}`); };
  let top: string;
  try { top = realpathSync(checkout); } catch { return fail("couldn't be found"); }
  const dotgit = join(top, ".git");
  let held: import("node:fs").Stats;
  try { held = lstatSync(dotgit); } catch { return fail("couldn't be read"); }
  let dirs: BoundDirs;
  if (held.isDirectory()) {
    if (existsSync(join(dotgit, "commondir"))) fail("names another repository (commondir)");
    dirs = { checkout: top, gitdir: dotgit, common: dotgit, linked: false, spelled: [dotgit] };
  } else {
    if (!held.isFile()) fail("is a link");
    const named = gitDirsOf(top, vouched);
    if (named === null) return fail("couldn't be read as git reads it");
    let gitdir: string;
    try { gitdir = realpathSync(named.gitdir); } catch { return fail("names a git directory that isn't there"); }
    const admin = lstatSync(gitdir);
    if (!admin.isDirectory()) fail("names something other than a git directory");
    const common = dirname(dirname(gitdir));
    if (basename(dirname(gitdir)) !== "worktrees") fail("names a folder that isn't one of its repository's worktrees");
    const commondir = regularFile(join(gitdir, "commondir"))?.trim();
    let named_: string | null = null;
    try { named_ = commondir === undefined || commondir === "" ? null : realpathSync(resolve(gitdir, commondir)); } catch { named_ = null; }
    if (named_ !== common) fail("belongs to a git directory whose commondir names another repository");
    const back = regularFile(join(gitdir, "gitdir"))?.trim();
    let backReal: string | null = null;
    try { backReal = back === undefined || back === "" ? null : realpathSync(resolve(gitdir, back)); } catch { backReal = null; }
    if (backReal !== dotgit) fail("belongs to a git directory that names another checkout");
    dirs = { checkout: top, gitdir, common, linked: true, spelled: [named.gitdir, named.common, gitdir, common] };
  }
  // The common folder is a main checkout's own `.git` folder, a real one.
  if (basename(dirs.common) !== ".git") fail("belongs to a repository that isn't a checkout's");
  try { if (!lstatSync(dirs.common).isDirectory()) fail("belongs to a repository that is a link"); } catch { fail("belongs to a repository that isn't there"); }
  if (binding.repo != null) {
    // The anchor is the plane's own record, never a pointer file: the recorded project's main checkout, whose `.git`
    // must be a real folder (not a link, holding no `commondir`); its real path is the only common folder accepted. A
    // record that isn't such a checkout (a linked worktree, as agent-fence.ts trustedWorktreeBinding also refuses) or
    // can't be read is refused, never taken as unbound.
    let recorded: string | null = null;
    try {
      const dotgit = join(realpathSync(binding.repo), ".git");
      const held = lstatSync(dotgit);
      recorded = held.isDirectory() && !held.isSymbolicLink() && !existsSync(join(dotgit, "commondir")) ? realpathSync(dotgit) : null;
    } catch { recorded = null; }
    if (recorded === null) fail("can't be checked against the project's record: its main checkout's .git isn't a real folder");
    if (recorded !== dirs.common) fail("belongs to another repository than the project's");
  }
  return dirs;
}

/** The shared git folder of a recorded project, read from disk and proven as boundDirs proves it: the project's own
 * real `.git` folder, holding no `commondir`. No pointer file or `commondir` an agent can write decides it, and no git
 * runs (a page visit reads this). Throws with the reason otherwise. */
export function recordedCommonDir(repo: string): string {
  return boundDirs(repo, { repo }).common;
}

/**
 * A private view of a checkout's repository for one git command on a checkout an agent writes (security review of
 * 0.9.75, its follow-up for the plane's writes, and the Codex review of e48e9d8d): git reads the repository's config
 * and `info/attributes` from its common directory as it starts, whatever --attr-source says, so an agent that adds a
 * filter to both after the config was inspected would have git run it. The view is a fresh folder of the plane's own,
 * in a folder every fence denies to builds (git-views.ts), given to git as GIT_COMMON_DIR: a copy of the config as it
 * was read once (with a linked worktree's config.worktree folded in), an `info` holding only copies (`exclude` and
 * `sparse-checkout`; a write also `attributes`, frozen, so staging and checkout keep the operator's line-ending and
 * git-lfs rules), and links to the real paths of Git's shared files. GIT_DIR is the worktree's own folder as a real path
 * (git won't take HEAD as a link, so it can't be a view); git's ref store reads its `commondir`, so the binding
 * (boundDirs) is proven just before git runs and again after (`intact`), and a command whose repository changed under
 * it counts as refused. Its config is inspected, never the checkout's again. Throws when it can't be made.
 *
 * A write through the view lands in the repository itself (git 2.50.1, established by test/attacks/
 * checkout-git-write-toctou.test.ts and checkout-git-view-binding.test.ts): objects, loose refs and reflogs are written
 * inside the linked folders; packed-refs is rewritten through git's lockfile, which follows a link to the real file (and
 * takes its lock beside it). Names git may create are linked even before they exist (a dangling link git writes
 * through), and `worktrees` is made in the repository first (git can't create a folder under a dangling link). The one thing a command can't change through it is the config: the view's is a
 * copy, so a config write (a branch's section dropped by `branch -D`) stays in the view and is lost.
 */
type GitView = { env: Record<string, string>; restore: (output: string, args: readonly string[]) => string; dispose: () => void; dirs: BoundDirs;
  /** After git ran: its worktree-own writes carried back, and null, or why the run can't stand (an incident). */
  settle: () => string | null;
  /** settle, its walk of the repository handing the event loop turns (pinnedAsync). */
  settleAsync: () => Promise<string | null> };
/** What git keeps only per worktree and the plane never links: HEAD (git won't take it as a link) and the pointers. */
/** What the plane links of a worktree's own git folder (git writes them in place through the link: the index and its
 * logs by lockfile, per-worktree refs and logs inside the folders), whether or not they exist yet; a rebase's,
 * cherry-pick's or sequencer's state folder only when one is already there. */
const ADMIN_LINKED = ["index", "logs", "refs", "reftable"];
/** What git keeps in a common directory (its path.c common_list, and reftable), linked whether or not it exists yet. */
const COMMON_NAMES = ["branches", "gc.pid", "logs", "lost-found", "modules", "objects", "packed-refs", "reftable", "refs", "remotes", "rr-cache", "shallow", "svn", "worktrees"];
/** Where git incidents are recorded: beside the fenced views folder (git-incident.ts). */
export function gitIncidentRecord(): string {
  return join(dirname(ensureGitViewsRoot(realpathSync(homedir()))), "git-incidents.jsonl");
}

/** `doing`: what the plane was doing, in a person's words ("tidying an old checkout"), for an incident's notice. */
function gitView(checkout: string, kind: "read" | "write", binding: GitBinding = {}, gitFile = "git", limit?: Limit, doing?: string, pin: "now" | "caller" = "now"): GitView {
  const dirs = boundDirs(checkout, binding);
  const root = ensureGitViewsRoot(realpathSync(homedir()));
  const view = realpathSync(mkdtempSync(join(root, `${kind}-`)));
  const admin = realpathSync(mkdtempSync(join(root, `${kind}-gitdir-`)));
  const dispose = () => { rmSync(view, { recursive: true, force: true }); rmSync(admin, { recursive: true, force: true }); };
  const initial = new Map<string, string | null>();
  // Each checkout's gitdir is snapshotted only for a `worktree move` (the one write that rewrites an existing entry);
  // other writes keep just the names (undefined), so a git write doesn't open every checkout's gitdir file.
  const priorWorktrees = new Map<string, string | null | undefined>();
  const trackMoves = doing === "moving a checkout";
  try {
    let config = regularFileBytes(join(dirs.common, "config"));
    if (config === null) throw new Error("the checkout's git config couldn't be read as a plain file");
    const configPath = join(view, "config");
    writeFileSync(configPath, config, { mode: 0o600 });
    const base = { cwd: "/", encoding: "utf8" as const, killSignal: "SIGKILL" as const, env: { PATH: process.env["PATH"] ?? "", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", HOME: "/nonexistent" } };
    // Each call's limit is worked out as it starts, from what is left of a caller's deadline.
    const plainNow = () => {
      if (limit !== undefined && limit() <= 0) throw new Error("the read's deadline passed");
      return { ...base, timeout: setupTimeout(limit) };
    };
    if (/worktreeconfig/i.test(config.toString("latin1"))) {
      const resolvedGit = resolveGitExecutable(gitFile);
      const flag = spawnSync(resolvedGit, ["config", "--file", configPath, "--no-includes", "--type=bool", "--get", "extensions.worktreeConfig"], plainNow());
      if (flag.status !== 0 && flag.status !== 1) throw new Error("the checkout's git config couldn't be read");
      if (flag.stdout.trim() === "true") {
        // Git would also read the worktree's config.worktree, which the agent can still change: folded in as it is now.
        const worktree = join(dirs.gitdir, "config.worktree");
        const own = existsSync(worktree) ? regularFileBytes(worktree) : Buffer.alloc(0);
        if (own === null) throw new Error("the checkout's config.worktree couldn't be read as a plain file");
        config = Buffer.concat([config, Buffer.from("\n"), own]);
        writeFileSync(configPath, config, { mode: 0o600 });
      }
      const unset = spawnSync(resolvedGit, ["config", "--file", configPath, "--unset-all", "extensions.worktreeConfig"], plainNow());
      if (unset.status !== 0 && unset.status !== 5) throw new Error("the checkout's git config couldn't be read");
    }
    if (pin === "now") {
      const include = includeIn(configPath, gitFile, limit);
      if (include === INCLUDE_PARSE_TIMED_OUT) throw new Error(`the checkout's git config couldn't be checked: ${INCLUDE_PARSE_TIMED_OUT}; try again`);
      if (include !== null) throw new Error(`the checkout's git config includes another file (${include})`);
    }
    mkdirSync(join(view, "info"));
    // A main checkout's sparse-checkout patterns are in its own (common) info folder; a linked one's in its admin's.
    for (const name of kind === "write" ? ["exclude", "attributes", "sparse-checkout"] : ["exclude", "sparse-checkout"]) {
      if (name === "sparse-checkout" && dirs.linked) continue;
      const path = join(dirs.common, "info", name);
      if (!existsSync(path)) continue;
      const text = name === "sparse-checkout" ? regularFileBytes(path) : regularFile(path);
      // A write that dropped the operator's exclude or attributes could stage what they keep out: refused instead.
      if (text === null && kind === "write") throw new Error(`the checkout's info/${name} couldn't be read as a plain file`);
      if (text !== null) writeFileSync(join(view, "info", name), text, { mode: 0o600 });
    }
    if (kind === "write") {
      const folder = join(dirs.common, "worktrees");
      if (!existsSync(folder)) { try { mkdirSync(folder); } catch { /* git reports it if it needs the folder */ } }
      try {
        for (const id of readdirSync(folder)) {
          priorWorktrees.set(id, trackMoves ? regularFile(join(folder, id, "gitdir"))?.trim() ?? null : undefined);
        }
      } catch { /* none yet */ }
    }
    // Watchman's synchronization markers aren't Git state. A checkout can have tens of thousands of stale cookies.
    // Leave them in place and out of the temporary view. The repository pin checks still walk the real paths.
    const shared = readdirSync(dirs.common).filter(name => !name.startsWith(".watchman-cookie-"));
    for (const name of new Set([...shared, ...COMMON_NAMES])) {
      if (name === "config" || name === "info" || name === "hooks" || name === "commondir") continue;
      symlinkSync(join(dirs.common, name), join(view, name));
    }
    // GIT_DIR is the plane's too (git's ref store reads `commondir` from GIT_DIR as it goes, empirically on 2.50.1):
    // its `commondir` names the view and its `gitdir` this checkout, both the plane's; HEAD is a copy (git won't take
    // it as a link) carried back after the run; the worktree's other files are linked (the index and logs even before
    // they exist), so git's lockfiles write them in place.
    // (A folder under a dangling link can't be made by git: the worktree's `logs` is made first, as git would.)
    if (kind === "write" && !existsSync(join(dirs.gitdir, "logs"))) { try { mkdirSync(join(dirs.gitdir, "logs")); } catch { /* git reports it */ } }
    // Only what git needs of the worktree's own folder is linked (ADMIN_LINKED, and a split index's shared files), each
    // checked to be a real entry directly in it, never a link (Codex review of a0fa135d).
    const linked = [...ADMIN_LINKED, ...readdirSync(dirs.gitdir).filter(name => name.startsWith("sharedindex."))];
    for (const name of new Set(linked)) {
      const path = join(dirs.gitdir, name);
      let held: import("node:fs").Stats | null = null;
      try { held = lstatSync(path); } catch { held = null; }
      if (held !== null && (held.isSymbolicLink() || dirname(realpathSync(path)) !== dirs.gitdir)) throw new Error(`the checkout's git directory has ${name} as a link`);
      symlinkSync(path, join(admin, name));
      initial.set(name, null);
    }
    const head = regularFile(join(dirs.gitdir, "HEAD"));
    if (head === null) throw new Error("the checkout's HEAD couldn't be read as a plain file");
    // The worktree's own state files (WORKTREE_STATE: HEAD, a merge's, cherry-pick's, rebase's or bisect's pseudo-refs
    // and messages) are copies (git won't take them as links), carried back after the run; its state folders, when
    // there, are linked.
    for (const name of WORKTREE_STATE) {
      const path = join(dirs.gitdir, name);
      if (!existsSync(path) && name !== "HEAD") continue;
      const text = name === "HEAD" ? head : regularFile(path);
      if (text === null) throw new Error(`the checkout's ${name} couldn't be read as a plain file`);
      writeFileSync(join(admin, name), text, { mode: 0o600 });
      initial.set(name, text);
    }
    for (const name of WORKTREE_STATE_DIRS) {
      const path = join(dirs.gitdir, name);
      let held: import("node:fs").Stats | null = null;
      try { held = lstatSync(path); } catch { continue; }
      if (held.isSymbolicLink() || !held.isDirectory()) throw new Error(`the checkout's git directory has ${name} as a link`);
      symlinkSync(path, join(admin, name));
      initial.set(name, null);
    }
    writeFileSync(join(admin, "commondir"), `${view}\n`, { mode: 0o600 });
    writeFileSync(join(admin, "gitdir"), `${join(dirs.checkout, ".git")}\n`, { mode: 0o600 });
    // A main checkout's own info (its sparse-checkout) is the view's frozen one; a linked one's is its own.
    symlinkSync(dirs.linked ? join(dirs.gitdir, "info") : join(view, "info"), join(admin, "info"));
    // "caller": gitViewAsync walks the repository itself, handing the loop turns, before any git runs.
    if (pin === "now") {
      const proof = pinned(dirs);
      if (proof.status === "swapped") throw new Error(PINNED_REFUSAL);
      if (proof.status === "unavailable") throw new Error(`the checkout's repository couldn't be verified (${proof.detail})`);
    }
  } catch (error) { dispose(); throw error; }
  // The folders down to the worktree's own, as they are now: carry-back writes only while each is still the same one.
  let anchor: Anchor;
  try { anchor = anchorOf(dirs.gitdir); } catch { dispose(); throw new Error("the checkout's repository has a folder that is a link"); }
  // Where git names a view (rev-parse --git-dir, --git-common-dir), the caller is told the repository's own folder;
  // where `worktree list` names the common view as the main worktree, that worktree (git's rule: the common dir less
  // `/.git`).
  const mainWorktree = dirname(dirs.common);
  const restore = (output: string, args: readonly string[]) => {
    if (!output.includes(view) && !output.includes(admin)) return output;
    const asWorktree = args.includes("worktree");
    return output.split(admin).join(dirs.gitdir).split(`${view}/`).join(`${dirs.common}/`).split(view).join(asWorktree ? mainWorktree : dirs.common);
  };
  const settleWith = (now: Pinned): string | null => {
    let bound = false;
    // The same proof as before git ran, of the same folders: re-read past the console's folder gate only where they are
    // the very ones this view was made from (vouched), so a gate whose answer went stale mid-run is never read as a swap.
    try { const again = boundDirs(checkout, binding, new Set(dirs.spelled)); bound = again.gitdir === dirs.gitdir && again.common === dirs.common; } catch { bound = false; }
    if (!bound) {
      if (kind === "write") {
        gitIncident({ checkout: dirs.checkout, repository: dirs.common, swapped: [{ path: join(dirs.checkout, ".git"), leadsTo: null }],
          cause: "rebound", ...(doing === undefined ? {} : { doing }), record: gitIncidentRecord() });
      }
      return "the checkout's repository changed while git ran";
    }
    if (now.status === "unavailable") {
      // Not read as a swap (Codex HIGH d) and nothing unverified is carried back; a write is still recorded and told as
      // unverified, since a swap that also stopped the check would otherwise go unseen.
      if (kind === "write") {
        gitIncident({ checkout: dirs.checkout, repository: dirs.common, swapped: [{ path: join(dirs.checkout, ".git"), leadsTo: null }],
          cause: "unverified", ...(doing === undefined ? {} : { doing }), record: gitIncidentRecord() });
      }
      return `the checkout's repository couldn't be verified after git ran (${now.detail})`;
    }
    if (now.status === "swapped") {
      // Too late to prevent: recorded and told (git-incident.ts), never rolled back where the swap leads.
      if (kind === "write") {
        gitIncident({ checkout: dirs.checkout, repository: dirs.common, swapped: now.swapped.length > 0 ? now.swapped.map(({ path, leadsTo }) => ({ path, leadsTo })) : [{ path: join(dirs.checkout, ".git"), leadsTo: null }],
          cause: "swapped", ...(doing === undefined ? {} : { doing }), record: gitIncidentRecord() });
      }
      return "the checkout's repository changed while git ran";
    }
    if (kind === "write") {
      // The worktree's own state git rewrote in the plane's GIT_DIR goes back to it, and what it removed is removed
      // there; anything else git left there the plane can't keep, and says so.
      const left = readdirSync(admin).filter(name => !initial.has(name) && !WORKTREE_STATE.includes(name) && !["commondir", "gitdir", "info"].includes(name));
      try { carryBack(admin, dirs.gitdir, initial, anchor); } catch (error) {
        if (!(error instanceof AnchorMoved)) return "the checkout's git state couldn't be carried back after git ran";
        gitIncident({ checkout: dirs.checkout, repository: dirs.common, swapped: [{ path: error.message, leadsTo: null }], cause: "moved", ...(doing === undefined ? {} : { doing }), record: gitIncidentRecord() });
        return "the checkout's repository changed while git ran";
      }
      if (left.length > 0) return `git left state Toolroll can't keep in the checkout (${left.slice(0, 5).join(", ")})`;
      const relinked = relinkAdded(view, dirs.common, priorWorktrees);
      if (relinked !== null) return relinked;
    }
    return null;
  };
  return { env: { GIT_DIR: admin, GIT_COMMON_DIR: view, GIT_WORK_TREE: dirs.checkout }, restore, dispose, dirs,
    settle: () => settleWith(pinned(dirs)), settleAsync: async () => settleWith(await pinnedAsync(dirs, limit)) };
}

const PINNED_REFUSAL = "the checkout's repository has a folder that is a link";

/** gitView for the plane's async callers: the same view and the same proof that no path git may write through is a
 * link, the proof's walk handing the event loop turns (pinnedAsync) instead of holding it for the whole walk. */
async function gitViewAsync(checkout: string, kind: "read" | "write", binding: GitBinding = {}, gitFile = "git", limit?: Limit, doing?: string): Promise<GitView> {
  const view = gitView(checkout, kind, binding, gitFile, limit, doing, "caller");
  let proof: Pinned;
  try {
    const include = await includeInAsync(join(view.env["GIT_COMMON_DIR"]!, "config"), limit);
    if (include === INCLUDE_PARSE_TIMED_OUT) throw new Error(`the checkout's git config couldn't be checked: ${INCLUDE_PARSE_TIMED_OUT}; try again`);
    if (include !== null) throw new Error(`the checkout's git config includes another file (${include})`);
    proof = await pinnedAsync(view.dirs, limit);
  } catch (error) { view.dispose(); throw error; }
  if (proof.status === "swapped") { view.dispose(); throw new Error(PINNED_REFUSAL); }
  if (proof.status === "unavailable") { view.dispose(); throw new Error(`the checkout's repository couldn't be verified (${proof.detail})`); }
  return view;
}

/** A worktree's own state files git may write (git's per-worktree names: HEAD and the pseudo-refs and messages of a
 * merge, cherry-pick, revert, rebase or bisect), and its state folders. */
const WORKTREE_STATE = ["HEAD", "ORIG_HEAD", "MERGE_HEAD", "MERGE_MSG", "MERGE_MODE", "MERGE_RR", "AUTO_MERGE", "FETCH_HEAD", "COMMIT_EDITMSG",
  "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD", "SQUASH_MSG", "TAG_EDITMSG", "BISECT_LOG", "BISECT_START", "BISECT_TERMS", "BISECT_EXPECTED_REV",
  "BISECT_ANCESTORS_OK", "BISECT_NAMES", "BISECT_RUN", "BISECT_HEAD"];
const WORKTREE_STATE_DIRS = ["sequencer", "rebase-merge", "rebase-apply"];

/**
 * Whether every path git may write through a view is still the repository's own (Codex review of a0fa135d: git
 * writes deeper than the top-level folders, through a link at `refs/heads/x`, `logs/…` or `objects/xx` as well). The
 * walk, by lstat, never following a link: every name of the common folder git may write (COMMON_NAMES: refs, logs,
 * reftable, packed-refs, worktrees with each worktree's own folder, rr-cache, modules, …) all the way down, HEAD and
 * the index; the worktree's own state (WORKTREE_STATE: its HEAD, index, refs, logs, a merge's, rebase's or bisect's
 * state, a split index's shared files); and the object store (the common `objects`, and a submodule git directory's
 * own under modules/): its fan-out folders' entries for links, `info` and `pack` all the way down, but not each loose
 * object (a big repository has very many, and hard-linked objects are legitimate). Any link is refused, so is a folder
 * that can't be listed, and so is any file walked deep with a second hard link (git appends to a log in place), but for
 * another checkout's index (siblingIndexes: still never a link). The exemptions are by place only: an `objects` anywhere else (under refs/, logs/, worktrees/) is walked like the rest. For each one found, where it leads (for an incident's record).
 *
 * Checked when the view is made and again after git ran; between the two, a process that outlived the agent's turn
 * can still swap one of these for a link and have git write through it mid-command. That window is an accepted
 * residual: git takes paths, not handles. Seen after the run, it is an incident (git-incident.ts).
 */
type Pinned =
  | { status: "ok" }
  | { status: "swapped"; swapped: GitIncident["swapped"] }
  | { status: "unavailable"; detail: string };

function parsePinnedResponse(value: unknown): Pinned {
  if (typeof value !== "object" || value === null) return { status: "unavailable", detail: "invalid pinned-check response" };
  const obj = value as { ok?: unknown; swapped?: unknown };
  if (typeof obj.ok !== "boolean" || !Array.isArray(obj.swapped)) {
    return { status: "unavailable", detail: "malformed pinned-check response" };
  }
  const swapped: GitIncident["swapped"] = [];
  for (const item of obj.swapped) {
    if (typeof item === "object" && item !== null && typeof (item as { path?: unknown }).path === "string") {
      const lt = (item as { leadsTo?: unknown }).leadsTo;
      swapped.push({ path: (item as { path: string }).path, leadsTo: typeof lt === "string" ? lt : null });
    }
  }
  return obj.ok && swapped.length === 0 ? { status: "ok" } : { status: "swapped", swapped };
}

/** Synchronous pinned proof via Rust `toolroll-engine git-check pinned` (used by `viewedGitSync`/`checkoutGitSync`). */
function pinned(dirs: BoundDirs): Pinned {
  let bin: string;
  try { bin = engineBinary(); } catch (err) { return { status: "unavailable", detail: err instanceof Error ? err.message : "engine binary unavailable" }; }
  const args = ["git-check", "pinned", "--common", dirs.common, "--gitdir", dirs.gitdir, ...(dirs.linked ? ["--linked"] : [])];
  let lastDetail = "pinned check failed";
  for (let attempt = 0; attempt < 2; attempt++) {
    const ran = spawnSync(bin, args, { cwd: "/", env: ENGINE_CHECK_ENV, encoding: "utf8", timeout: 15_000, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024 });
    if (ran.status === 0) {
      try {
        const parsed = parsePinnedResponse(JSON.parse(ran.stdout));
        if (parsed.status !== "unavailable") return parsed;
        lastDetail = parsed.detail;
      } catch { lastDetail = "invalid JSON from pinned check"; }
    } else {
      lastDetail = ran.signal ? `pinned check killed (${ran.signal})` : `pinned check exited ${ran.status ?? "error"}`;
    }
  }
  return { status: "unavailable", detail: lastDetail };
}

/** Async pinned proof via Rust `git_guard::pinned_walk` on the engine blocking pool, retrying via standalone
 * `toolroll-engine git-check pinned` on any engine outage/timeout before reporting unavailability (Codex HIGH d). */
async function pinnedAsync(dirs: BoundDirs, limit?: Limit): Promise<Pinned> {
  let lastDetail = "engine unavailable";
  const initialTimeout = limit === undefined ? 15_000 : Math.min(15_000, limit());
  if (initialTimeout <= 0) return { status: "unavailable", detail: "pinned check timed out" };
  if (activeGitEngineClient !== null) {
    try {
      const res = await activeGitEngineClient.request("POST", "/v1/git/pinned", {
        common: dirs.common,
        gitdir: dirs.gitdir,
        linked: dirs.linked,
      }, Math.max(1, initialTimeout));
      if (res.status === 200) {
        const parsed = parsePinnedResponse(res.body);
        if (parsed.status !== "unavailable") return parsed;
        lastDetail = parsed.detail;
      } else {
        lastDetail = `engine returned HTTP ${res.status}`;
      }
    } catch (err) {
      lastDetail = err instanceof Error ? err.message : "engine request failed";
    }
  }
  const args = ["pinned", "--common", dirs.common, "--gitdir", dirs.gitdir, ...(dirs.linked ? ["--linked"] : [])];
  const attempts = limit === undefined ? 2 : 1;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const left = limit === undefined ? 15_000 : Math.min(15_000, limit());
    if (left <= 0) return { status: "unavailable", detail: "pinned check timed out" };
    const ran = await execEngineGitCheck(args, Math.max(1, left), limit?.signal);
    if (ran.ok) {
      try {
        const parsed = parsePinnedResponse(JSON.parse(ran.stdout));
        if (parsed.status !== "unavailable") return parsed;
        lastDetail = parsed.detail;
      } catch { lastDetail = "invalid JSON from pinned check"; }
    } else {
      lastDetail = ran.timedOut ? "pinned check timed out" : "pinned check process unavailable";
    }
  }
  return { status: "unavailable", detail: lastDetail };
}

/** Every folder from the root down to `path`, with its device and inode as they are now (none may be a link). */
type Anchor = { path: string; dev: number; ino: number }[];
function anchorOf(path: string): Anchor {
  const anchor: Anchor = [];
  for (let at = path; ; at = dirname(at)) {
    const held = lstatSync(at);
    if (held.isSymbolicLink() || !held.isDirectory()) throw new AnchorMoved(at);
    anchor.unshift({ path: at, dev: held.dev, ino: held.ino });
    if (dirname(at) === at) return anchor;
  }
}
class AnchorMoved extends Error {}
/** Throws AnchorMoved unless every folder of `anchor` is still the one it was (Node has no openat, so each component
 * is looked at again right before each rename or unlink). */
function holdAnchor(anchor: Anchor): void {
  for (const one of anchor) {
    let held: import("node:fs").Stats;
    try { held = lstatSync(one.path); } catch { throw new AnchorMoved(one.path); }
    if (held.isSymbolicLink() || !held.isDirectory() || held.dev !== one.dev || held.ino !== one.ino) throw new AnchorMoved(one.path);
  }
}

/** Carry the WORKTREE_STATE files git rewrote or removed in the plane's GIT_DIR back to the worktree's own folder: a
 * new file of a random name, created exclusively (never through a link), then renamed into place; before each rename
 * or unlink, every folder down to the worktree's own is proven the same one it was when the view was made. */
function carryBack(admin: string, gitdir: string, initial: ReadonlyMap<string, string | null>, anchor: Anchor): void {
  for (const name of WORKTREE_STATE) {
    const here = join(admin, name);
    let held: import("node:fs").Stats | null = null;
    try { held = lstatSync(here); } catch { held = null; }
    const was = initial.get(name);
    if (held === null) {
      // Removed by git: removed in the worktree's own folder too (a merge's state once it concluded).
      if (initial.get(name) != null) { holdAnchor(anchor); rmSync(join(gitdir, name), { force: true }); }
      continue;
    }
    if (held.isSymbolicLink() || !held.isFile()) continue;
    const text = readFileSync(here);
    if (was !== undefined && was !== null && text.toString("utf8") === was) continue;
    holdAnchor(anchor);
    const temporary = join(gitdir, `.toolroll-${randomBytes(16).toString("hex")}`);
    const fd = openSync(temporary, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
    try { writeSync(fd, text); } finally { closeSync(fd); }
    try { holdAnchor(anchor); renameSync(temporary, join(gitdir, name)); } catch (error) { rmSync(temporary, { force: true }); throw error; }
  }
}

/**
 * A worktree `worktree add` made through a view, pointed at its repository instead of the view. Before git 2.48 the new
 * checkout's `.git` file names the common directory as given (the view, removed right after the run: every later
 * command in that checkout would find no repository); later versions name its real path, and this finds nothing to do.
 * Only a worktree folder this run made (not there when the view was made) whose checkout's `.git` is a plain file
 * reading exactly `gitdir: <view>/worktrees/<id>` (a name private to this run, in a folder every fence denies) is
 * rewritten: a new file created exclusively (never through a link) and renamed into place, then bound to the repository
 * (boundDirs) as any checkout is. Before it writes, the repository's own record of the worktree must name this very
 * checkout and repository, and every folder down to the checkout is anchored (anchorOf) and proven the same one before
 * the open, the re-read and the rename, as carryBack does. A failure after the rename isn't undone (the old content
 * names a view that no longer exists, so the checkout is unusable either way); it refuses. Null when every such
 * checkout is bound, or why one isn't.
 */
function relinkAdded(view: string, common: string, prior: ReadonlyMap<string, string | null | undefined>): string | null {
  let ids: string[];
  try { ids = readdirSync(join(common, "worktrees")); } catch { return null; }
  for (const id of ids) {
    if (prior.has(id) && prior.get(id) === undefined) continue;
    const named = regularFile(join(common, "worktrees", id, "gitdir"))?.trim();
    if (prior.has(id) && prior.get(id) === (named ?? null)) continue;
    if (named === undefined || !named.startsWith("/") || basename(named) !== ".git") continue;
    const stale = `gitdir: ${join(view, "worktrees", id)}`;
    let folder: string;
    try { folder = realpathSync(dirname(named)); } catch { continue; }
    const dotgit = join(folder, ".git");
    const read = (): string | null => { try { return lstatSync(dotgit).isFile() ? regularFile(dotgit) : null; } catch { return null; } };
    if (read()?.trim() !== stale) continue;
    // The repository's record of this worktree names this checkout and this repository, before anything is written.
    const admin = join(common, "worktrees", id);
    let recorded: boolean;
    try {
      const commondir = regularFile(join(admin, "commondir"))?.trim();
      recorded = lstatSync(admin).isDirectory() && commondir !== undefined && commondir !== ""
        && realpathSync(resolve(admin, commondir)) === realpathSync(common) && realpathSync(named) === dotgit;
    } catch { recorded = false; }
    if (!recorded) return "the new checkout's record in its repository doesn't name it";
    let anchor: Anchor;
    try { anchor = anchorOf(folder); } catch { return "the new checkout's folder changed before it could be pointed at its repository"; }
    const temporary = join(folder, `.toolroll-${randomBytes(16).toString("hex")}`);
    try {
      holdAnchor(anchor);
      const fd = openSync(temporary, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o644);
      try { writeSync(fd, `gitdir: ${admin}\n`); } finally { closeSync(fd); }
      // Checked again at the moment of use: the same folders, and still the plain file git wrote.
      holdAnchor(anchor);
      if (read()?.trim() !== stale) { rmSync(temporary, { force: true }); return "the new checkout's .git changed before it could be pointed at its repository"; }
      holdAnchor(anchor);
      renameSync(temporary, dotgit);
    } catch { rmSync(temporary, { force: true }); return "the new checkout's .git couldn't be pointed at its repository"; }
    try { boundDirs(folder, { repo: dirname(common) }); } catch (error) { return error instanceof Error ? error.message : "the new checkout isn't bound to its repository"; }
  }
  return null;
}

/** The checkout git would find from `cwd`: the nearest folder, `cwd` or above, with a `.git`; null when there is
 * none (git's own "not a git repository"). A `.git` that can't even be looked at counts as found (the view refuses it). */
function checkoutRootOf(cwd: string): string | null {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    try { lstatSync(join(dir, ".git")); return dir; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT" && (error as NodeJS.ErrnoException).code !== "ENOTDIR") return dir; }
    if (dirname(dir) === dir) return null;
  }
}
const NOT_A_REPOSITORY: ExecResult = { code: 128, stdout: "", stderr: "fatal: not a git repository (or any of the parent directories): .git\n", timedOut: false, notFound: false };

/** Settings fixed on every write through a view: `worktree add` records absolute paths (relative ones would need a
 * config write, which a view keeps); no transport at all (a caller that fetches allows its one protocol by name, as the
 * nightly check's local fetch does with protocol.file.allow); and no split index (its shared index files would be
 * written in the plane's GIT_DIR). */
export const WRITE_VIEW_FLAGS: readonly string[] = ["-c", "worktree.useRelativePaths=false", "-c", "protocol.allow=never", "-c", "core.splitIndex=false"];

function parseLfsOutput(stdout: string): boolean {
  try {
    const out = JSON.parse(stdout) as { unsafe?: unknown };
    return out.unsafe !== false;
  } catch { return true; }
}

/** Whether the checkout's `.lfsconfig` sets any command-capable git-lfs key, via Rust `git_guard::check_lfs_config`. */
function lfsExtensionIn(checkout: string, _gitFile = "git", limit?: Limit): boolean {
  const path = join(checkout, ".lfsconfig");
  try { if (!lstatSync(path).isFile()) return true; } catch { return false; }
  if (limit !== undefined && limit() <= 0) return true;
  let bin: string;
  try { bin = engineBinary(); } catch { return true; }
  const parsed = spawnSync(bin, ["git-check", "lfs-config", "--checkout", checkout], {
    cwd: "/",
    env: ENGINE_CHECK_ENV,
    encoding: "utf8",
    timeout: setupTimeout(limit),
    killSignal: "SIGKILL",
  });
  return parsed.status === 0 ? parseLfsOutput(parsed.stdout) : true;
}

async function lfsExtensionInAsync(checkout: string, limit?: Limit): Promise<boolean> {
  const path = join(checkout, ".lfsconfig");
  try { if (!lstatSync(path).isFile()) return true; } catch { return false; }
  const timeout = limit === undefined ? 5_000 : Math.min(5_000, limit());
  if (timeout <= 0) return true;
  if (activeGitEngineClient !== null) {
    try {
      const res = await activeGitEngineClient.request<{ unsafe?: unknown }>("POST", "/v1/git/lfs-config", { checkout }, Math.max(1, timeout));
      if (res.status === 200 && typeof res.body?.unsafe === "boolean") return res.body.unsafe;
    } catch { /* fall through to standalone hardened CLI check on engine outage */ }
  }
  const left = limit === undefined ? 5_000 : Math.min(5_000, limit());
  if (left <= 0) return true;
  const ran = await execEngineGitCheck(["lfs-config", "--checkout", checkout], Math.max(1, left), limit?.signal);
  return ran.ok ? parseLfsOutput(ran.stdout) : true;
}

/** The hardened runners' own reads before the caller's command (the checkout's config listing): their own bounds, never
 * the caller's. A caller's small `maxBuffer` is for its own command's output (builder.ts reads one ls-tree line with
 * 2 KiB): inherited, it failed the config listing once a project's .git/config grew past 2 KiB (one [branch] section per
 * work branch), and every prepared release check then failed as "its config couldn't be read" (runs 3316–3324). */
export const CONFIG_READ_BYTES = 16 * 1024 * 1024;
export const CONFIG_READ_MS = 30_000;

/** What of a caller's options an internal read keeps: where it runs and with what environment and containment —
 * never its time limit, output limit, stdin or output callbacks. */
function internalOptions(options: RunOptions | undefined, env: Record<string, string>): RunOptions {
  const { cwd, envAllowlist, omitEnv, fence, fenceGrants, confinement, processGroup, owner, signal } = options ?? {};
  return { ...(cwd === undefined ? {} : { cwd }), ...(envAllowlist === undefined ? {} : { envAllowlist }), ...(omitEnv === undefined ? {} : { omitEnv }),
    ...(fence === undefined ? {} : { fence }), ...(fenceGrants === undefined ? {} : { fenceGrants }), ...(confinement === undefined ? {} : { confinement }),
    ...(processGroup === undefined ? {} : { processGroup }), ...(owner === undefined ? {} : { owner }), ...(signal === undefined ? {} : { signal }),
    env, timeoutMs: CONFIG_READ_MS, maxBuffer: CONFIG_READ_BYTES };
}

/** Why the checkout's config listing failed, in words, for the refusal: git's own first line, or what stopped it. */
function listingFailure(result: ExecResult): string {
  if (result.timedOut) return `its config couldn't be read (the read ran past ${CONFIG_READ_MS / 1000} s)`;
  const said = `${result.stderr}`.split("\n").map(line => line.trim()).find(line => line !== "");
  return `its config couldn't be read${said === undefined ? ` (git exited ${result.code})` : ` (${said.slice(0, 300)})`}`;
}

/** Every command runs against a view of the checkout's repository (gitView) whose config and info are copies the
 * plane made, inspected there, so neither can change between the inspection and the run. `mode` "read" is for reading
 * a checkout an agent may still be writing (the code page): every command also takes readFlags(), and the view holds
 * no info/attributes. "build" is the plane's staging and committing of a build's work, which writes the repository
 * through the view (gitView). */
export function checkoutGit(inner: Runner = run, mode: "build" | "read" = "build", binding: CheckoutBinding = {}): Runner {
  // Only an explicit read budget covers setup and settlement. A command timeout alone never limits either.
  const limit = mode === "read" ? binding.readLimit : undefined;
  const execute: Runner = !limit ? inner : (file, args, options) => {
    const left = limit();
    if (left <= 0) return Promise.resolve(refused("the read's deadline passed"));
    return inner(file, args, { ...options, timeoutMs: Math.min(options?.timeoutMs ?? left, left) });
  };
  return async (file, args, options) => {
    if (file !== "git") return inner(file, args, options);
    const cwd = options?.cwd;
    // In the console, a checkout whose folder hasn't answered a look lately is not read on its thread (folder-gate.ts).
    if (cwd !== undefined && !folderAnswers(cwd)) return refused(FOLDER_DIDNT_ANSWER);
    if (cwd === undefined) return refused("the checkout's git config includes another file, or couldn't be read as a plain file (no checkout was named)");
    const pathEnv = options?.omitEnv?.includes("PATH")
      ? undefined
      : (options?.env?.["PATH"] ?? (options?.envAllowlist === undefined || options.envAllowlist.includes("PATH") ? process.env["PATH"] : undefined));
    if (limit && limit() <= 0) return refused("the read's deadline passed");
    const resolvedGit = resolveGitExecutable("git", pathEnv, limit);
    // Every await of a write happens under its checkout lock, the include and .lfsconfig checks too: the lock is taken
    // in call order, so concurrent writes on one checkout run in the order they were asked for (a check that answered
    // sooner for a later call must not let it overtake an earlier one), and the checks are made at the moment of use.
    const once = async (): Promise<ExecResult> => {
    const untrusted = await checkoutIncludeReasonAsync(cwd, limit);
    if (untrusted !== null) return refused(`the checkout's git config includes another file, or couldn't be read as a plain file (${untrusted})`);
    // git-lfs also reads .lfsconfig from the checkout: one that names an extension (a command it would run) is refused.
    if (await lfsExtensionInAsync(cwd, limit)) return refused("the checkout's .lfsconfig sets a git-lfs key that can run a command");
    if (limit && limit() <= 0) return refused("the read's deadline passed");
    const gitCmd = inner === run ? resolvedGit : "git";
    let view: GitView;
    try { view = await gitViewAsync(cwd, mode === "read" ? "read" : "write", binding, resolvedGit, limit, checkoutDoing(args)); } catch (error) { return refused(error instanceof Error ? error.message : "the checkout couldn't be read"); }
    try {
      const viewed = { ...options, env: { ...options?.env, ...view.env } };
      // The checkout's own config may name no command. Read with this runner's own bounds (internalOptions).
      const own = await execute(gitCmd, ["--no-optional-locks", "config", "--list", "--show-scope", "-z"], internalOptions(options, viewed.env));
      if (own.code !== 0) return refused(listingFailure(own));
      const key = commandSetting(own.stdout, { lfsChecked: true });
      if (key !== null) return refused(`the checkout's git config sets ${key}, which can run a command`);
      // A git without --no-lazy-fetch: a repository that could fetch lazily is refused, from the view's frozen config.
      if (limit && limit() <= 0) return refused("the read's deadline passed");
      if (!lazyFetchSupported(gitCmd, limit) && lazyFetchSetting(own.stdout) !== null) return refused(PARTIAL_CLONE_REFUSAL);
      // The operator's own config contributes values only (carriedSettings); git then reads no global or system config.
      // A read carries no filter: it reads attributes from the empty tree anyway.
      const carried = mode === "read" ? withoutFilters(carriedSettings(own.stdout)) : carriedSettings(own.stdout);
      const env = { ...viewed.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
      // Never into a submodule or nested repository, whose own config this never read: status and diff skip them.
      const safeArgs = withoutUnsupportedFlags(args, gitCmd);
      const command = safeArgs.findIndex(arg => arg === "status" || arg === "diff");
      if (command >= 0 && !safeArgs.includes("--ignore-submodules=all")) safeArgs.splice(command + 1, 0, "--ignore-submodules=all");
      const flags = mode === "read" ? readFlags(gitCmd) : WRITE_VIEW_FLAGS;
      if (checksCheckout(args)) {
        const index = await execute(gitCmd, [...TEARDOWN_FLAGS, ...flags, ...INDEX_TAGS, "--", ":/"], internalOptions(options, env));
        if (index.code !== 0 || index.heldOutput || index.timedOut || index.notFound) return refused("the checkout's index couldn't be read");
        const hidden = indexProblem(index.stdout, { dirs: view.dirs, binding, git: resolvedGit, limit });
        if (hidden !== null) return refused(hidden);
      }
      if (args[0] === "worktree" && args[1] === "remove" && quarantined(resolve(cwd, args.at(-1)!))) return refused("the checkout transfer is incomplete");
      if (binding.beforeRemove !== undefined && !binding.beforeRemove()) return refused("the checkout is no longer available for removal");
      const ran = await execute(gitCmd, [...TEARDOWN_FLAGS, ...flags, "-c", "diff.ignoreSubmodules=all", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...carried, ...safeArgs], { ...options, env });
      const why = await view.settleAsync();
      if (why !== null) return refused(why);
      if (limit && limit() <= 0) return refused("the read's deadline passed");
      return { ...ran, stdout: view.restore(ran.stdout, args), stderr: view.restore(ran.stderr, args) };
    } finally { view.dispose(); }
    };
    if (mode !== "build") return once();
    // A write, one at a time on a checkout (git-views.ts withCheckoutLock: re-entrant along one call chain).
    try { return await withCheckoutLock(realpathSync(homedir()), realpathSync(cwd), once); }
    catch (error) { return refused(error instanceof Error ? error.message : "the checkout is busy"); }
  };
}

const withoutFilters = (carried: readonly string[]): string[] =>
  carried.filter((one, at, all) => !(one.startsWith("filter.") || (one === "-c" && all[at + 1]?.startsWith("filter."))));

/**
 * Flags for reading a checkout an agent writes while a page waits (docs/plans/get-side-effects.md). Command-line
 * settings win over anything the checkout's config says, even one changed after it was inspected: no fsmonitor, hooks,
 * pager or credential helper; no network (lazy fetch off, every protocol refused); and attributes read from the empty
 * tree, so no filter or textconv a .gitattributes names can run. A diff also takes --no-ext-diff --no-textconv.
 */
const PAGE_READ_FLAGS: readonly string[] = [
  "--no-lazy-fetch", "--attr-source=4b825dc642cb6eb9a060e54bf8d69288fbee4904",
  "-c", "protocol.allow=never", "-c", "core.pager=cat", "-c", "core.alternateRefsCommand=", "-c", "core.attributesFile=/dev/null",
];
/** The read flags, for every read of an agent-written checkout, whatever the HTTP method (security review of
 * 01bf3114): the worktree's attributes come from the empty tree. Git still reads the repository's info/attributes and
 * its config as it starts, so the flags alone don't stop a filter planted in both after the inspection: every read
 * also runs against a view of the checkout's repository (gitView; checkoutGitSync, checkoutGit "read"), whose config and info are the plane's. The cost is cosmetic: a checkout's line-ending or encoding rules are not applied, so
 * a file they would normalize can read as changed (fail closed: shipping then asks for a clean commit). */
export function readFlags(gitFile = "git"): readonly string[] {
  return lazyFetchSupported(gitFile) ? PAGE_READ_FLAGS : PAGE_READ_FLAGS.filter(flag => flag !== "--no-lazy-fetch");
}

/**
 * checkoutGit, synchronously, for reads a page shows from a checkout an agent writes (docs/plans/get-side-effects.md):
 * the same refusals (an include, an .lfsconfig extension, a config key that can run a command), no system or global
 * config, the operator's own values carried, PAGE_READ_FLAGS and a view of the checkout's repository (gitView: they hold even if its config
 * or info/attributes change after they were read), submodules skipped, bounded. A refusal throws.
 */
export function checkoutGitSync(cwd: string, args: readonly string[], options: { timeoutMs?: number; maxBuffer?: number; binding?: GitBinding } = {}): string {
  const ran = viewedGitSync(cwd, args, options);
  if (ran.status !== 0) throw new Error(`git ${args[0] ?? ""} failed`);
  return ran.stdout;
}

/**
 * checkoutGitSync's run, answering git's exit status instead of throwing on a non-zero one (a refusal, or a repository
 * that changed while git ran, still throws): for reads whose "no" is an exit code (`merge-base --is-ancestor`), and,
 * with `buffer`, for blobs read as bytes (their output is never rewritten).
 */
export function viewedGitSync(cwd: string, args: readonly string[], options: { timeoutMs?: number; deadline?: number; maxBuffer?: number; binding?: GitBinding; write?: true }): { status: number | null; stdout: string; stderr: string };
export function viewedGitSync(cwd: string, args: readonly string[], options: { timeoutMs?: number; deadline?: number; maxBuffer?: number; binding?: GitBinding; buffer: true; input?: Buffer; git?: string }): { status: number | null; stdout: Buffer };
export function viewedGitSync(cwd: string, args: readonly string[], options: { timeoutMs?: number; deadline?: number; maxBuffer?: number; binding?: GitBinding; buffer?: true; input?: Buffer; git?: string; write?: true } = {}): { status: number | null; stdout: string | Buffer; stderr?: string } {
  const gitFile = resolveGitExecutable(options.git ?? "git");
  // `write`: a command that writes only objects and refs (SYNC_WRITE_COMMANDS), through a write view (gitView "write",
  // settled after: its worktree state carried back) and the write flags. It takes no checkout lock (that lock is
  // async): such a command changes no HEAD or index another plane command's carry-back could undo.
  const write = options.write === true;
  const writeArgv = write && options.buffer !== true ? syncWriteArgv(args) : null;
  if (write && writeArgv === null) throw new Error(`git ${args[0] ?? ""} can't run as a synchronous write in that form`);
  // `deadline` (absolute, wall-clock ms): every subprocess here, setup included, gets only what is left of it, and an
  // expired deadline throws before the next one starts or after the last one ran.
  const deadline = options.deadline;
  const limit: Limit | undefined = deadline === undefined ? undefined : () => deadline - Date.now();
  const expire = () => { if (limit !== undefined && limit() <= 0) throw new Error("the read's deadline passed"); };
  expire();
  // In the console, a checkout whose folder hasn't answered a look lately is not read on its thread (folder-gate.ts).
  if (!folderAnswers(cwd)) throw new Error(FOLDER_DIDNT_ANSWER);
  if (checkoutIncludes(cwd, gitFile, limit)) throw new Error("the checkout's git config includes another file, or couldn't be read as a plain file");
  expire();
  if (lfsExtensionIn(cwd, gitFile, limit)) throw new Error("the checkout's .lfsconfig sets a git-lfs key that can run a command");
  expire();
  // Its config and info/attributes as read once, in a folder of the plane's own: neither can change before git runs.
  const view = gitView(cwd, write ? "write" : "read", options.binding, gitFile, limit, write ? "updating a repository" : undefined);
  try {
    const env: NodeJS.ProcessEnv = { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", LANG: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", ...view.env };
    const timeoutNow = () => { expire(); return limit === undefined ? options.timeoutMs ?? 60_000 : Math.max(1, Math.min(options.timeoutMs ?? 60_000, limit())); };
    const fixed = { cwd, env, encoding: "utf8" as const, killSignal: "SIGKILL" as const, maxBuffer: options.maxBuffer ?? 1_048_576, stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"] };
    // Its own bounds, never the caller's output limit (CONFIG_READ_BYTES); a caller's deadline still holds.
    const own = spawnSync(gitFile, ["--no-optional-locks", "config", "--list", "--show-scope", "-z"], { ...fixed, maxBuffer: CONFIG_READ_BYTES,
      timeout: limit === undefined ? CONFIG_READ_MS : Math.max(1, Math.min(CONFIG_READ_MS, limit())) });
    if (own.status !== 0) throw new Error(own.error !== undefined ? `its config couldn't be read (${own.error.message.slice(0, 300)})` : "its config couldn't be read");
    const key = commandSetting(own.stdout, { lfsChecked: true });
    if (key !== null) throw new Error(`the checkout's git config sets ${key}, which can run a command`);
    // A git without --no-lazy-fetch: a repository that could fetch lazily is refused, from the view's frozen config.
    if (!lazyFetchSupported(gitFile) && lazyFetchSetting(own.stdout) !== null) throw new Error(PARTIAL_CLONE_REFUSAL);
    const safeArgs = writeArgv ?? withoutUnsupportedFlags(args, gitFile);
    const command = safeArgs.findIndex(arg => arg === "status" || arg === "diff");
    if (command >= 0 && !safeArgs.includes("--ignore-submodules=all")) safeArgs.splice(command + 1, 0, "--ignore-submodules=all");
    // An external diff program is named by config, which may change after it was read: never used here.
    if (command >= 0 && safeArgs[command] === "diff") safeArgs.splice(command + 1, 0, "--no-ext-diff", "--no-textconv");
    // The operator's own values, but no filter: PAGE_READ_FLAGS reads attributes from the empty tree anyway.
    const carried = withoutFilters(carriedSettings(own.stdout));
    const flags = write ? [...WRITE_VIEW_FLAGS, ...(lazyFetchSupported(gitFile) ? ["--no-lazy-fetch"] : [])] : readFlags(gitFile);
    checkCheckoutIndexSync(args, indexArgs => {
      const index = spawnSync(gitFile, [...TEARDOWN_FLAGS, ...flags, ...indexArgs], { ...fixed, maxBuffer: CONFIG_READ_BYTES, timeout: timeoutNow() });
      if (index.status !== 0 || index.error) throw new Error("the checkout's index couldn't be read");
      return index.stdout;
    }, { dirs: view.dirs, binding: options.binding, git: gitFile, limit });
    const argv = [...TEARDOWN_FLAGS, ...flags, "-c", "diff.ignoreSubmodules=all", ...carried, ...safeArgs];
    // check-rules alone can read stale rules after sparse checkout was disabled. Check the
    // effective switch and the presence of the rules in the same private main-checkout view.
    const checkingRules = args[0] === "sparse-checkout" && args[1] === "check-rules";
    if (checkingRules) {
      const enabled = spawnSync(gitFile, [...TEARDOWN_FLAGS, ...flags, "config", "--no-includes", "--bool", "--get", "core.sparseCheckout"], { ...fixed, timeout: timeoutNow() });
      if (view.dirs.linked || enabled.status !== 0 || enabled.stdout !== "true\n" || !existsSync(join(view.env["GIT_COMMON_DIR"]!, "info", "sparse-checkout"))) {
        throw new Error("The project's sparse checkout settings couldn't be confirmed.");
      }
    }
    if (options.buffer === true) {
      // stdin is the caller's own bytes when given (cat-file --batch), else closed.
      const ran = spawnSync(gitFile, argv, { ...fixed, timeout: timeoutNow(), encoding: "buffer", ...(options.input === undefined ? {} : { input: options.input, stdio: ["pipe", "pipe", "pipe"] as ["pipe", "pipe", "pipe"] }) });
      const why = view.settle();
      if (why !== null) throw new Error(why);
      expire();
      if (checkingRules && ran.stderr.length > 0) throw new Error("Git reported a problem reading sparse checkout rules.");
      return { status: ran.error === undefined ? ran.status : null, stdout: ran.stdout };
    }
    const ran = spawnSync(gitFile, argv, { ...fixed, timeout: timeoutNow() });
    const why = view.settle();
    if (why !== null) throw new Error(why);
    expire();
    return { status: ran.error === undefined ? ran.status : null, stdout: view.restore(ran.stdout ?? "", args), stderr: view.restore(ran.stderr ?? "", args) };
  } finally { view.dispose(); }
}

/** A branch name as a synchronous write may name it: plain characters only, never HEAD, an option, `..`, `@{`, a
 * `.lock` or a dot-led component (stricter than git's check-ref-format, never looser). */
function plainBranch(name: string): boolean {
  if (name === "" || name === "HEAD" || name.startsWith("-") || name.length > 200 || !/^[A-Za-z0-9._/-]+$/.test(name)) return false;
  return name.split("/").every(part => part !== "" && !part.startsWith(".") && !part.endsWith(".lock") && !part.endsWith(".")) && !name.includes("..");
}

/**
 * The exact argv viewedGitSync runs for a synchronous write, or null: only these shapes, with no option or global
 * setting of the caller's (each setting below is Toolroll's own).
 * - `fetch --no-tags --no-write-fetch-head <path> <sha>:refs/heads/<branch>`: a fetch of one commit from a local
 *   repository, `<path>` an absolute real folder (no link on the way, no transport prefix), into a new branch. File
 *   transport is allowed for that one fetch; every other protocol stays refused (WRITE_VIEW_FLAGS protocol.allow=never).
 * - `branch -D <branch>`.
 * - `update-ref --no-deref refs/heads/<branch> <new> <old>`: one branch moved by compare-and-swap from exactly `<old>`
 *   (both full commit ids of one length, never equal), with a reflog message of Toolroll's own. Never a delete, a
 *   create from nothing, HEAD, a symbolic ref or any other namespace.
 */
export function syncWriteArgv(args: readonly string[]): string[] | null {
  if (args.length === 3 && args[0] === "branch" && args[1] === "-D" && plainBranch(args[2]!)) return ["branch", "-D", args[2]!];
  if (args.length === 5 && args[0] === "update-ref" && args[1] === "--no-deref" && args[2]!.startsWith("refs/heads/") && plainBranch(args[2]!.slice("refs/heads/".length))) {
    const [ref, next, old] = [args[2]!, args[3]!, args[4]!];
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(next) || next.length !== old.length || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(old) || next === old || /^0+$/.test(old) || /^0+$/.test(next)) return null;
    return ["update-ref", "--no-deref", "-m", "toolroll: branch moved by compare-and-swap", ref, next, old];
  }
  if (args.length !== 5 || args[0] !== "fetch" || args[1] !== "--no-tags" || args[2] !== "--no-write-fetch-head") return null;
  const path = args[3]!, refspec = args[4]!;
  if (!path.startsWith("/") || path.includes("::") || /[\0\n\r]/.test(path)) return null;
  try { if (realpathSync(path) !== path || !lstatSync(path).isDirectory()) return null; } catch { return null; }
  const spec = /^([0-9a-f]{40}|[0-9a-f]{64}):refs\/heads\/(.+)$/.exec(refspec);
  if (spec === null || !plainBranch(spec[2]!)) return null;
  return ["-c", "protocol.file.allow=always", "-c", "transfer.fsckObjects=true", "fetch", "--no-tags", "--no-write-fetch-head", "--", path, refspec];
}

/**
 * checkoutGit ("build": the repository written through its view) for callers that name the repository with a leading
 * `git -C <dir>` instead of a cwd: worktree add and remove in a project's repository, a merge in a checkout of it.
 * The project's repository is shared with every build, which can write its config, info and hooks; nothing here runs
 * what they name. Anything but git goes to `inner` as given.
 */
export function hardenedGit(inner: Runner = run, mode: "build" | "read" = "build", binding: CheckoutBinding = {}): Runner {
  const hardened = checkoutGit(inner, mode, binding);
  return (file, args, options) => {
    if (file !== "git") return inner(file, args, options);
    let cwd = options?.cwd;
    let rest = [...args];
    while (rest[0] === "-C" && rest.length > 1) { cwd = resolve(cwd ?? process.cwd(), rest[1]!); rest = rest.slice(2); }
    return hardened("git", rest, { ...options, ...(cwd === undefined ? {} : { cwd }) });
  };
}

/**
 * Git older than 2.45 has no `--no-lazy-fetch` (and no GIT_NO_LAZY_FETCH): there, every hardened read leaves the flag
 * out and instead refuses a repository whose config makes lazy fetching possible (lazyFetchSetting), while
 * `protocol.allow=never` stays on every read and write, so a lazy fetch that slipped past would still find no
 * transport. Asked once per process, as the plane's other plain git probes run: no system or global config.
 */
const lazyFetchByGit = new Map<string, boolean>();
let lazyFetchOverride: boolean | undefined;
/** The macOS developer-dir git behind Apple's `/usr/bin/git` xcrun stub, resolved once via `xcode-select -p` (a few ms,
 * avoiding xcrun's cold `xcodebuild` invocations which can take >15 s for a fresh user under load). Null when
 * unavailable or not a regular non-world-writable binary inside `/Applications/` or `/Library/Developer/`. */
let darwinSystemGit: string | null | undefined;
const developerEnv = { PATH: "/usr/bin:/bin", HOME: "/nonexistent" };
function developerGit(devDir: string): string | null {
  try {
    if (!isAbsolute(devDir)) return null;
    const devReal = realpathSync(devDir);
    if (!devReal.startsWith("/Applications/") && !devReal.startsWith("/Library/Developer/")) return null;
    const direct = realpathSync(join(devReal, "usr", "bin", "git"));
    if (!direct.startsWith(`${devReal}/`) || direct === "/usr/bin/git") return null;
    const held = lstatSync(direct);
    if (!held.isFile() || (held.mode & 0o002) !== 0) return null;
    accessSync(direct, fsConstants.X_OK);
    return direct;
  } catch {
    return null;
  }
}
function resolveDarwinSystemGit(limit?: Limit): string | null {
  if (darwinSystemGit !== undefined) return darwinSystemGit;
  const probed = spawnSync("/usr/bin/xcode-select", ["-p"], {
    cwd: "/", encoding: "utf8", timeout: setupTimeout(limit), killSignal: "SIGKILL", stdio: ["ignore", "pipe", "ignore"], env: developerEnv,
  });
  if (probed.status === null) return null; // Never cache a timeout.
  return darwinSystemGit = developerGit(probed.status === 0 ? probed.stdout.trim() : "");
}
/** The git executable `file` names, as the real path it runs (a bare name looked up on `pathEnv`), or `file` itself. */
function gitExecutablePath(file: string, pathEnv: string | undefined = process.env["PATH"]): string {
  const candidates = file.includes("/") ? [file] : (pathEnv ?? "").split(delimiter).filter(dir => isAbsolute(dir)).map(dir => join(dir, file));
  for (const candidate of candidates) { try { accessSync(candidate, fsConstants.X_OK); return realpathSync(candidate); } catch { /* next */ } }
  return file;
}
/** `file` as Toolroll should execute it: unchanged unless on macOS it resolves to Apple's `/usr/bin/git` xcrun shim,
 * in which case it returns the active developer directory's direct `git` binary instead of going through xcrun. */
export function resolveGitExecutable(file = "git", pathEnv: string | undefined = process.env["PATH"], limit?: Limit): string {
  if (process.platform !== "darwin") return file;
  const resolved = gitExecutablePath(file, pathEnv);
  return resolved === "/usr/bin/git" ? (resolveDarwinSystemGit(limit) ?? file) : file;
}
const versionArgs = ["--no-lazy-fetch", "version"];
const versionEnv = () => ({ PATH: process.env["PATH"] ?? "", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", HOME: "/nonexistent" });

/** A normal nonzero exit can mean an older git. A missing answer must never become a cached capability. */
function workerProbe(file: string, args: string[], env: Record<string, string>, signal?: AbortSignal): Promise<string | null> {
  return new Promise((done, reject) => {
    signal?.throwIfAborted();
    execFile(file, args, { cwd: "/", encoding: "utf8", timeout: setupTimeout(), killSignal: "SIGKILL", env, signal }, (error, stdout) => {
      if (!error) done(stdout.trim());
      else if (typeof error.code === "number" && !error.killed && !error.signal) done(null);
      else reject(new Error("the git version couldn't be checked"));
    });
  });
}

// Share probes only across watches with the same cancellation lifetime.
const preparingGit = new Map<string, { signal: AbortSignal | undefined; check: Promise<void> }>();
export function prepareWorkerGit(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  const file = gitExecutablePath("git");
  if (!isAbsolute(file)) return Promise.reject(new Error("the git version couldn't be checked"));
  const pending = preparingGit.get(file);
  if (pending && pending.signal === signal) return pending.check;
  const check = (async () => {
    let executable = file;
    if (process.platform === "darwin" && file === "/usr/bin/git") {
      if (darwinSystemGit === undefined) darwinSystemGit = developerGit(await workerProbe("/usr/bin/xcode-select", ["-p"], developerEnv, signal) ?? "");
      executable = darwinSystemGit ?? file;
    }
    if (lazyFetchOverride === undefined && !lazyFetchByGit.has(executable)) {
      const answer = await workerProbe(executable, versionArgs, versionEnv(), signal);
      lazyFetchByGit.set(executable, answer !== null);
    }
  })().finally(() => {
    if (preparingGit.get(file)?.check === check) preparingGit.delete(file);
  });
  preparingGit.set(file, { signal, check });
  return check;
}

/** Asked once per git executable (eval-harness review 2, follow-up): a fixed git given to viewedGitSync is probed
 * itself, never answered for by the one PATH names. */
export function lazyFetchSupported(gitFile = "git", limit?: Limit): boolean {
  if (lazyFetchOverride !== undefined) return lazyFetchOverride;
  const executable = gitExecutablePath(resolveGitExecutable(gitFile, undefined, limit));
  let known = lazyFetchByGit.get(executable);
  if (known === undefined) {
    const probe = spawnSync(executable, versionArgs, { cwd: "/", encoding: "utf8", timeout: setupTimeout(limit), killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe"], env: versionEnv() });
    if (probe.status === null) {
      if (limit) throw new Error("the git version couldn't be checked");
      return false; // No answer: a partial clone is refused this time, and git is asked again next time.
    }
    known = probe.status === 0;
    lazyFetchByGit.set(executable, known);
  }
  return known;
}
/** For tests: forget the probes' answers, or set one for every executable (null forgets). */
export function setLazyFetchSupportedForTest(value: boolean | null): void { lazyFetchOverride = value ?? undefined; lazyFetchByGit.clear(); }

/** The words for a partial clone refused on a git without `--no-lazy-fetch`. */
export const PARTIAL_CLONE_REFUSAL = "this project is a partial clone; protected reads need git 2.45 or newer";

/** `--no-lazy-fetch` where the installed git has it, else nothing (and lazyFetchSetting refuses partial clones). */
export function noLazyFetch(): readonly string[] { return lazyFetchSupported() ? ["--no-lazy-fetch"] : []; }

/** A caller's own arguments with `--no-lazy-fetch` taken out when the installed git doesn't know it. */
function withoutUnsupportedFlags(args: readonly string[], gitFile = "git"): string[] {
  return lazyFetchSupported(gitFile) ? [...args] : args.filter(arg => arg !== "--no-lazy-fetch");
}

/**
 * The repository setting (local or worktree scope of a `git config --list --show-scope -z` listing) that makes lazy
 * fetching possible, or null: `extensions.partialClone` set at all, any `remote.<name>.promisor` not plainly false, or
 * any `remote.<name>.partialCloneFilter` set (git makes that remote a promisor). Fails closed: a listing that can't be
 * read names a setting. `remote.<name>.vcs` (a foreign-VCS helper) is named too, though the classifier already refuses
 * it (commandSetting: not in the remote allowlist), as it does every `protocol.*` key and every include.
 */
export function lazyFetchSetting(listing: string): string | null {
  try {
    const fields = listing.split("\0");
    for (let at = 0; at + 1 < fields.length; at += 2) {
      const scope = fields[at]!;
      if (scope !== "local" && scope !== "worktree") continue;
      const entry = fields[at + 1]!;
      const newline = entry.indexOf("\n");
      const key = newline < 0 ? entry : entry.slice(0, newline);
      const value = newline < 0 ? null : entry.slice(newline + 1);
      const { section, subsection, variable } = keyParts(key);
      if (section === "extensions" && variable === "partialclone") return key.toLowerCase();
      if (section === "remote" && subsection !== null && (variable === "partialclonefilter" || variable === "vcs")) return key.toLowerCase();
      if (section === "remote" && subsection !== null && variable === "promisor" && !/^(false|no|off|0)$/i.test((value ?? "true").trim())) return key.toLowerCase();
    }
    return null;
  } catch { return "a setting that couldn't be read"; }
}

/**
 * For the reads that run git directly on a repository rather than through a view: with `--no-lazy-fetch` they run as
 * they always have (the flag stops any fetch). Without it, they must not check a repository's config and then run git
 * on it (the config could change in between, or an include could set what the check never saw): `inner`, wrapped so
 * every git command runs through a frozen read view (checkoutGit "read"), whose own config listing (includes refused,
 * command and protocol settings refused, a partial clone refused) is the config git then runs with.
 */
export function lazyFetchSafeGit(inner: Runner = run): Runner {
  // On every git version (eval-harness review 1, finding 7): with --no-lazy-fetch the direct read still took the
  // repository's config and its includes as git found them, and an include naming a FIFO could hang the plane.
  return checkoutGit(inner, "read");
}

/**
 * The checkout a folder sits in, for choosing a folder (easy-start): the nearest parent holding a `.git`, then read
 * through checkoutGitSync, so a config that includes another file (a FIFO), or sets a command, is refused and the read
 * is bounded. Null when there is no checkout or it can't be read that way.
 */
export function checkoutTop(dir: string, timeoutMs = 10_000): string | null {
  let at: string;
  try { at = realpathSync(dir); } catch { return null; }
  for (;;) {
    if (existsSync(join(at, ".git"))) {
      try { return checkoutGitSync(at, ["rev-parse", "--show-toplevel"], { timeoutMs }).trim() || null; } catch { return null; }
    }
    const up = dirname(at);
    if (up === at) return null;
    at = up;
  }
}

/** A refusal that is only Toolroll's own checkout lock still held (git-views.ts CheckoutBusy): refusal() reads it as any
 * other refusal, so every caller still fails closed; checkoutBusy() tells it apart. */
function busyRefusal(why: string): ExecResult {
  const result: ExecResult & { checkoutBusy: true } = { ...refused(why), checkoutBusy: true };
  return result;
}

/** Whether a refused teardown command was refused only because another of Toolroll's git commands still held the
 * checkout's lock (never a config, view or repository refusal). */
export function checkoutBusy(result: ExecResult): boolean {
  return (result as ExecResult & { checkoutBusy?: unknown }).checkoutBusy === true && refusal(result) !== null;
}
