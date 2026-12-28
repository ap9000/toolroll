/**
 * `toolroll evals capture`: a real bug, once fixed on main, as a DRAFT eval case (docs/TESTING.md, "Turn a bug into an
 * eval case").
 *
 * From a fix commit (a revert is one: its parent has the bug) and the test that proves it, it writes
 * `evals/drafts/<id>/`: the named files as they were just before the fix, and a hidden check made of the calls the test
 * makes to them, whose right answers are what the fixed version says. Nothing is read from a working tree: every byte
 * comes from Git objects this code hashed itself (commit-extract.ts), and the fix must be in main's own history, as this
 * checkout knows main (it settles nothing more: the result is only ever a draft).
 *
 * It proves the case before writing it. The fixed version must give the same answers, and the version before it the same
 * wrong ones, on every run, whatever the clock, the random numbers and the computer say; then the oracle itself (eval-oracle.ts) must
 * pass one and fail the other, every time. So the same inputs always write the same bytes, and a flake is captured only
 * when it fails every time. The repository's code runs only through the oracle's own guarded runner. No model is called.
 *
 * What it writes is always a draft: `validatedBy` is null here, in one place, and nothing given to this command changes
 * it. Drafts live outside the set (evals.ts loadDraftCases), and this file and `evals/` are policy paths, so a draft joins
 * the set only through a change the owner approves. A crash leaves at most a `.capture-*` folder that nothing reads and
 * the next capture removes: the finished folder is moved into place in one rename.
 */
import { closeSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { hostname, userInfo } from "node:os";
import { basename, dirname, join, posix, resolve } from "node:path";
import type ts from "typescript-parser";
import { checkLaunchRoot } from "./agent-fence.js";
import { projectGitDir } from "./check-report.js";
import { verifiedRange, verifiedView, type VerifiedCommit, type VerifiedView } from "./commit-extract.js";
import { envelopeJson } from "./envelope.js";
import { MAX_CALLS, probeSource, recorderSource, surroundings, TS_IMPORTS } from "./eval-capture-programs.js";
import { inEvalWorld, readNoFollow } from "./eval-gate.js";
import { canonical, fencedGradeRunner, gradeCase, type GradeRunner } from "./eval-oracle.js";
import { CASE_ID, FIXTURE_PATH, MAX_CASE_FILE_BYTES } from "./evals.js";
import { scanForSecrets } from "./evidence.js";
import { OVERFLOW_CODE } from "./exec.js";
import { redactKeyShapes } from "./export.js";
import { processMayBeAlive } from "./process-liveness.js";
import type { Store } from "./store.js";
import { viewedGitSync } from "./teardown-git.js";
import { cleanTerminalLine } from "./terminal-text.js";

/** Where the cases' model is pinned: the shipped set's own pin. A person may change it when they add the case. */
const PIN = { provider: "claude", model: "claude-sonnet-5-5" };
const SOURCE = /\.(?:[cm]?js|ts)$/, TEST = /(?:^|[./])(?:test|spec)\.[cm]?[jt]s$/, TEST_FOLDER = /(?:^|\/)tests?\//;
/** A test's path: plain characters only, so it reads the same in a sentence, a shell and a file. */
const PLAIN_PATH = /^[\w@.][\w@.+/-]*$/;
const MAX_FILES = 8;
/** How many files a test may load, itself included, while its calls are listed. */
const MAX_TEST_FILES = 200;
/** Days the clock moves between runs (a month, a year and a half day, back in time): an answer that follows it shows.
 * Every run but the first is also on another computer, as far as the code can tell (eval-capture-programs.ts). */
const CLOCKS = [0, 31.55, 400.3, -200.8];
const GRADINGS = 3;
const RUN_MS = 30_000;
const EXIT = { ok: 0, usage: 2, refused: 3 } as const;
const STAGING = /^\.capture-(\d+)-/;

type Call = { module: string; name: string; args: unknown[] };
export type CaptureAsk = {
  fix?: string | undefined; pr?: string | undefined; run?: string | undefined;
  test?: string | undefined; testAt?: string | undefined; only?: string | undefined; files?: readonly string[] | undefined;
  id?: string | undefined; title?: string | undefined; goal?: string | undefined;
  /** Calls the test doesn't make but the goal needs checked, as JSON gave them: `[{ module, name, args }]`. */
  calls?: unknown;
};
export type CaptureContext = {
  /** Where the command was run: the checkout around it is read and written. */
  cwd: string; databaseFile: string | null; store?: Store;
  /** How the repository's code runs: the oracle's guarded runner. A test may only stand in for it. */
  runner?: GradeRunner;
  /** Called when everything is written and nothing is in place yet (the crash test). */
  beforePlace?: () => void;
  /** The fix already read (openFix), for a caller that captures several cases from it. */
  opened?: OpenedFix;
  /** This computer's own names (machineNames), which no case may hold. */
  names?: readonly string[];
};
export type Captured = { id: string; dir: string; fix: string; before: string; files: string[]; calls: number; added: number; changed: number; goalGiven: boolean };
/** Something a person or an agent can put right, in one plain sentence; `suggest`: complete options that would work. */
class Refusal extends Error {
  /** Its words can quote the repository or its code: one bounded line, with no escape, control character or key in it. */
  constructor(message: string, readonly suggest: string[] = []) { const said = redactKeyShapes(cleanTerminalLine(message)); super(said.length > 600 ? `${said.slice(0, 600)}…` : said); }
}
function refuse(message: string, suggest: string[] = []): never { throw new Refusal(message, suggest); }
const taken = <T>(read: { ok: true; value: T } | { ok: false; message: string }): T => read.ok ? read.value : refuse(read.message);
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

// ------------------------------------------------------------------ the checkout and its history

type Checkout = { root: string; evals: string; main: string; gitDir: string };

/** The set's folders are this checkout's own, not links to somewhere else; `drafts` may be missing. */
function realFolders(evals: string): void {
  for (const folder of [evals, join(evals, "cases"), join(evals, "drafts")]) {
    const stat = lstatSync(folder, { throwIfNoEntry: false });
    if (stat === undefined ? folder !== join(evals, "drafts") : !stat.isDirectory()) refuse(stat === undefined ? "Run this in a checkout of Toolroll: this one has no evals folder." : `${folder.slice(dirname(evals).length + 1)} is a link or a file, not a folder.`);
  }
}

/** The checkout around `cwd`, its eval set's folder, and the main checkout its Git data belongs to. */
function checkoutOf(cwd: string): Checkout {
  let root = realpathSync(cwd);
  const pointer = () => lstatSync(join(root, ".git"), { throwIfNoEntry: false });
  while (pointer() === undefined) root = dirname(root) === root ? refuse("Run this in a checkout of Toolroll.") : dirname(root);
  const evals = join(root, "evals");
  realFolders(evals);
  let main = root;
  if (!pointer()!.isDirectory()) {
    const own = /^gitdir: (.+?)\n?$/.exec(readFileSync(join(root, ".git"), "utf8"))?.[1];
    const common = own === undefined ? null : resolve(root, own, "..", "..");
    main = common !== null && basename(common) === ".git" ? dirname(common) : refuse("This checkout's Git data can't be found.");
  }
  return { root, evals, main, gitDir: projectGitDir(main) ?? refuse("This checkout's Git data can't be found.") };
}

function gitLines(checkout: Checkout, args: readonly string[]): string[] | null {
  try {
    const ran = viewedGitSync(checkout.main, args, { maxBuffer: 64 * 1024 * 1024 });
    return ran.status === 0 ? ran.stdout.split("\n").filter(line => line !== "") : null;
  } catch (error) { return refuse(`Git can't be read safely here: ${error instanceof Error ? error.message : String(error)}.`); }
}

const commitNamed = (checkout: Checkout, name: string): string | null => gitLines(checkout, ["rev-parse", "--verify", "--quiet", `${name}^{commit}`])?.[0] ?? null;

/** The full id of a commit given by id, proven to be in main's history from the commits' own bytes. */
function onMain(checkout: Checkout, tip: string, given: string, what: string): string {
  if (!/^[0-9a-f]{7,64}$/.test(given)) refuse(`${what} is a commit id of 7 characters or more.`);
  const id = commitNamed(checkout, given) ?? refuse(`${given} isn't one commit in this checkout.`);
  const missing = verifiedRange(checkout.gitDir, tip, id, { reach: 100_000 });
  if (!missing.ok || missing.value.length > 0) refuse(`${given.slice(0, 12)} isn't on main. Capture a fix once it has landed (and fetch, if it just did).`);
  return id;
}

/** The commit on main that a pull request landed as, by the number its commit's subject carries. */
function landedAs(checkout: Checkout, tip: string, pr: string): string {
  if (!/^[1-9]\d{0,8}$/.test(pr)) refuse("--pr is a pull request's number.");
  const lines = gitLines(checkout, ["log", "--first-parent", "--format=%H %s", tip]) ?? refuse("Main's history can't be read.");
  const found = lines.filter(line => line.endsWith(` (#${pr})`) || line.slice(line.indexOf(" ") + 1).startsWith(`Merge pull request #${pr} `)).map(line => line.slice(0, line.indexOf(" ")));
  if (found.length === 1) return found[0]!;
  return refuse(found.length === 0 ? `No commit on main says it is pull request #${pr}. Name the commit with --fix.` : `${found.length} commits on main say they are pull request #${pr}. Name one with --fix.`);
}

/** A run's landed fix: the merge its pull request recorded, or the pull request to look for. */
function landedRun(store: Store | undefined, checkout: Checkout, run: string): { fix: string } | { pr: string } {
  if (!/^[1-9]\d{0,14}$/.test(run)) refuse("--run is a run's number.");
  const row = store?.handle.prepare(`SELECT r.repo AS repo, p.pr_number AS pr, f.merge_commit AS fix FROM publication p JOIN task_ref r ON r.id = p.task_ref
    LEFT JOIN pull_request_follow f ON f.publication = p.id WHERE p.run = ?`).get(Number(run));
  if (row === undefined || (row["pr"] === null && row["fix"] === null)) return refuse(`Run ${run} has no pull request. Name its commit on main with --fix.`);
  if (row["repo"] !== checkout.main) refuse(`Run ${run} belongs to another project.`);
  return row["fix"] === null ? { pr: String(row["pr"]) } : { fix: String(row["fix"]) };
}

// ------------------------------------------------------------------ one commit's files

let compiler: typeof ts | undefined;
/** What a source file loads when it runs, as it names it: never a type-only import, which is gone by then. */
function importsOf(path: string, text: string): string[] {
  const t = compiler ??= createRequire(import.meta.url)("typescript-parser") as typeof ts;
  const found: string[] = [];
  const literal = (node: ts.Node | undefined) => { if (node !== undefined && t.isStringLiteralLike(node)) found.push(node.text); };
  const visit = (node: ts.Node): void => {
    if (t.isImportDeclaration(node) && !node.importClause?.isTypeOnly) literal(node.moduleSpecifier);
    if (t.isExportDeclaration(node) && !node.isTypeOnly) literal(node.moduleSpecifier);
    if (t.isCallExpression(node) && (node.expression.kind === t.SyntaxKind.ImportKeyword || (t.isIdentifier(node.expression) && node.expression.text === "require"))) literal(node.arguments[0]);
    t.forEachChild(node, visit);
  };
  visit(t.createSourceFile(path, text, t.ScriptTarget.Latest, false, path.endsWith("ts") ? t.ScriptKind.TS : t.ScriptKind.JS));
  return found;
}

/** What `path` loads, directly and through what it loads, itself first; or the first thing that can't come along. */
function closure(tree: Tree, path: string, runner: boolean, cap: number): { files: string[] } | { problem: string } {
  const files = [path];
  for (const file of files) {
    for (const name of importsOf(file, tree.text(file))) {
      if (name.startsWith("node:") || (runner && name === "vitest")) continue;
      if (!name.startsWith(".")) return { problem: `${file} needs the package ${name}` };
      const to = posix.join(posix.dirname(file), name), found = [to, to.replace(/\.js$/, ".ts")].find(one => tree.entries.has(one));
      if (found === undefined || !SOURCE.test(found)) return { problem: `${file} loads ${name}, which can't come along` };
      if (!files.includes(found)) files.push(found);
      if (files.length > cap) return { problem: `${path} loads more than ${cap} files` };
    }
  }
  return { files };
}

type Tree = ReturnType<typeof treeOf>;
/** One verified tree, its source files read together the first time any is wanted. */
function treeOf(view: VerifiedView, tree: string) {
  const entries = new Map(taken(view.treeEntries(tree)).map(one => [one.path, one]));
  const read = (paths: readonly string[]) => new Map([...taken(view.blobs(tree, paths))].map(([path, blob]) => [path, blob.bytes]));
  let sources: Map<string, Buffer> | null = null;
  const bytes = (path: string) => (sources ??= read([...entries.values()].filter(one => SOURCE.test(one.path) && one.mode.startsWith("100")).map(one => one.path))).get(path);
  return { entries, read, bytes, text: (path: string): string => bytes(path)?.toString("utf8") ?? "" };
}

/** A named file's text as this commit has it: a plain text file a case can hold. */
function fileText(tree: Tree, path: string, when: string): string {
  const entry = tree.entries.get(path) ?? refuse(`${path} isn't in the project ${when}.`);
  if (entry.mode === "120000" || entry.mode === "160000") refuse(`${path} is a link, not a file.`);
  const bytes = tree.bytes(path) ?? tree.read([path]).get(path)!, text = bytes.toString("utf8");
  if (bytes.length > MAX_CASE_FILE_BYTES) refuse(`${path} is over ${MAX_CASE_FILE_BYTES / 1024} KB, too big for a case.`);
  return bytes.includes(0) || !Buffer.from(text).equals(bytes) ? refuse(`${path} isn't a text file.`) : text;
}

/** Options that would work, from what the fix changed: each changed test with the changed files it reaches that can
 * stand alone. */
function suggestions({ view, before, after, now }: OpenedFix, test: string | undefined): string[] {
  const changes = taken(view.treeDiff(before.tree, after.tree)).filter(one => one.after !== null && !one.binary && SOURCE.test(one.path));
  const alone = new Map(changes.filter(one => one.before !== null && !TEST.test(one.path) && !TEST_FOLDER.test(one.path)).flatMap(one => {
    const needs = closure(now, one.path, false, MAX_FILES);
    return "files" in needs && needs.files.every(path => FIXTURE_PATH.test(path)) ? [[one.path, needs.files] as const] : [];
  }));
  const tests = test === undefined ? changes.map(one => one.path).filter(path => TEST.test(path) && PLAIN_PATH.test(path)) : [test];
  return tests.flatMap(path => {
    const reached = closure(now, path, true, MAX_TEST_FILES);
    return "problem" in reached ? [] : [...alone].filter(([file]) => reached.files.includes(file)).map(([, files]) => `--test ${path} --files ${files.join(",")}`);
  }).slice(0, 10);
}

// ------------------------------------------------------------------ running the two versions

/** Run one program over `files` in a folder of its own, through the oracle's runner, and read its last line. */
async function runOver(files: ReadonlyMap<string, string | Buffer>, program: string, input: unknown, context: CaptureContext, hidden: string): Promise<Record<string, unknown> | string> {
  const cwd = realpathSync(mkdtempSync(join(checkLaunchRoot(), "so-cmd-eval-capture-")));
  try {
    for (const [path, body] of [...files, ["probe.mjs", program] as const]) writeNew(join(cwd, path), body);
    const ran = await (context.runner ?? fencedGradeRunner)({ databaseFile: context.databaseFile, cwd, stdin: `${JSON.stringify(input)}\n`, timeoutMs: RUN_MS, deny: [hidden] })
      .catch((error: unknown) => refuse(`The project's code couldn't be started: ${error instanceof Error ? error.message : String(error)}`));
    if (ran.timedOut) return `it didn't finish in ${RUN_MS / 1000} seconds`;
    if (ran.code === OVERFLOW_CODE) return "its calls hold too much data for one case";
    try { return JSON.parse(ran.stdout.trimEnd().split("\n").at(-1) ?? "") as Record<string, unknown>; } catch { return ran.code === 0 ? "it stopped before it answered" : "it crashed"; }
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}

/** A program with other surroundings put in before its first line runs. A function, so no `$` in them is read as a pattern. */
const amid = (program: string, day: number, seed: number): string => program.replace(/^process\.env\.TZ/m, line => `${surroundings(day, seed)}${line}`);

/** What one version says to every call, in each run's surroundings; null when it doesn't say the same each time. */
async function answers(files: ReadonlyMap<string, string>, probe: string, calls: readonly Call[], context: CaptureContext, hidden: string): Promise<unknown[] | string | null> {
  const said = await Promise.all(CLOCKS.map(async (day, at) => {
    const one = await runOver(files, amid(probe, day, 7919 + at), { nonce: "capture", inputs: calls }, context, hidden);
    return typeof one === "string" ? one : one["outputs"] as unknown[];
  }));
  return said.every(one => canonical(one) === canonical(said[0])) ? said[0]! : null;
}

// ------------------------------------------------------------------ writing

function writeNew(path: string, body: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, "wx", 0o644);
  try { writeSync(fd, Buffer.from(body)); fsyncSync(fd); } finally { closeSync(fd); }
}

const HOME_PATH = /(?:^|[^\w.~\\/})*-]|file:\/\/)(?:[A-Za-z]:)?[\\/]+(?:Users|home)[\\/]+[A-Za-z0-9._-]/m;
/** What in this text must never be published, or null. Read as written, and with its escapes undone: "\n" before a key
 * would otherwise run into it and hide it. */
function privateIn(text: string): string | null {
  for (const one of [text, text.replace(/\\(?:[nrtbfv0]|x[0-9a-f]{2}|u[0-9a-f]{4})/gi, "\n")]) {
    const key = scanForSecrets(one)[0];
    if (key !== undefined) return `what looks like a key (${key.name})`;
    if (redactKeyShapes(one) !== one) return "what looks like a key";
    if (HOME_PATH.test(one)) return "someone's home folder";
  }
  return null;
}
/** Every string inside a call or an answer as it really is, before JSON writes it: keys, pattern sources, bytes. */
function* stringsIn(value: unknown): Generator<string> {
  if (typeof value === "string") yield value;
  if (value === null || typeof value !== "object") return;
  const { $, v } = value as { $?: unknown; v?: unknown };
  if ($ === "bytes") for (const as of ["utf8", "latin1", "utf16le"] as const) yield Buffer.from(String(v), "base64").toString(as);
  for (const [key, one] of Object.entries(value)) { yield key; yield* stringsIn(one); }
}
/** Names so many computers share that they say nothing about one, and that a test may well use. */
const COMMON_NAMES = new Set(["root", "user", "admin", "home", "test", "node", "local", "localhost", "ubuntu", "runner", "builder", "worker", "macbook", "macbook-pro", "macbook-air", "mac-mini"]);
/** What this computer and its user are called: short names and shared ones left out. */
export function machineNames(host = hostname(), user = (() => { try { return userInfo().username; } catch { return ""; } })()): string[] {
  return [...new Set([host, host.split(".")[0]!, user].map(name => name.toLowerCase()))].filter(name => name.length >= 4 && !COMMON_NAMES.has(name));
}
/** A short name counts only as a word of its own ("alex", not "alexandria"); a long one anywhere. */
const holdsName = (text: string, name: string): boolean => name.length >= 8 ? text.toLowerCase().includes(name)
  : new RegExp(`(?<![a-z0-9])${name.replace(/[^a-z0-9]/g, "\\$&")}(?![a-z0-9])`, "i").test(text);
/** What in a call or an answer must never be published, or null: its strings are read as they are, before JSON. */
export function privateValue(value: unknown, names: readonly string[]): string | null {
  for (const one of stringsIn(value)) {
    const found = privateIn(one) ?? (names.some(name => holdsName(one, name)) ? "the name of this computer or its user" : null);
    if (found !== null) return found;
  }
  return null;
}
/** Nothing private goes into a public repository: checked over every file of the case, as it will be written. */
function checkPrivate(files: ReadonlyMap<string, string>): void {
  for (const [path, text] of files) {
    const found = privateIn(text);
    if (found !== null) refuse(`${path} would hold ${found}. Choose other tests with --only.`);
    if (Buffer.byteLength(text) > MAX_CASE_FILE_BYTES) refuse(`${path} would be over ${MAX_CASE_FILE_BYTES / 1024} KB. Choose fewer tests with --only.`);
  }
}

/** Move the whole case into `evals/drafts/<id>` in one rename. Two captures of one id: the second finds it taken. */
function place(checkout: Checkout, id: string, files: ReadonlyMap<string, string>, beforePlace: (() => void) | undefined): string {
  for (const name of readdirSync(checkout.evals)) {
    const pid = STAGING.exec(name)?.[1];
    if (pid !== undefined && !processMayBeAlive(Number(pid), false)) rmSync(join(checkout.evals, name), { recursive: true, force: true });
  }
  const staged = mkdtempSync(join(checkout.evals, `.capture-${process.pid}-`)), dir = join(checkout.evals, "drafts", id);
  try {
    const made = join(staged, id);
    for (const [path, body] of files) writeNew(join(made, path), body);
    beforePlace?.();
    // Looked at again now: a rename would follow a link put here since the start.
    realFolders(checkout.evals);
    mkdirSync(dirname(dir), { recursive: true });
    realFolders(checkout.evals);
    try { renameSync(made, dir); } catch (error) {
      if (["ENOTEMPTY", "EEXIST", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) refuse(`A draft named ${id} already exists. Choose another name with --id.`);
      throw error;
    }
  } finally { rmSync(staged, { recursive: true, force: true }); }
  return dir;
}

/** JSON with every hidden character spelled out: what a person reviews is all there is. */
const json = (value: unknown, indent?: number): string => JSON.stringify(value, null, indent)
  .replace(/[\x7f-\x9f\u2028\u2029\p{Cf}]/gu, one => Array.from({ length: one.length }, (_, at) => `\\u${one.charCodeAt(at).toString(16).padStart(4, "0")}`).join(""));
const quoted = (value: unknown): string => { const said = json(value); return said.length > 400 ? `${said.slice(0, 400)}…` : said; };
const answerWords = (answer: unknown): string => {
  const one = answer as { value?: unknown; threw?: true; other?: true; changedItsInput?: true };
  return `${one.threw ? "an error" : one.other ? "something that isn't plain data" : quoted(one.value)}${one.changedItsInput ? ", and it changes what it was given" : ""}`;
};

/** A name no case or draft of this checkout has, listed or not. */
function freeName(checkout: Checkout, id: string): string {
  if (!CASE_ID.test(id)) refuse("--id is up to 48 lower-case letters, digits and dashes.");
  const manifest = readNoFollow(join(checkout.evals, "manifest.json"), 64 * 1024)?.toString("utf8") ?? refuse("evals/manifest.json can't be read.");
  const at = ["cases", "drafts"].find(place => lstatSync(join(checkout.evals, place, id), { throwIfNoEntry: false }) !== undefined) ?? (manifest.includes(JSON.stringify(id)) ? "manifest.json" : null);
  return at === null ? id : refuse(`A case named ${id} already exists in evals/${at}. Choose another name with --id.`);
}

// ------------------------------------------------------------------ the capture

/** Capture one case, or say in a sentence why not; then nothing was written. */
export async function captureCase(ask: CaptureAsk, context: CaptureContext): Promise<{ ok: true; value: Captured } | { ok: false; message: string; suggest: string[] }> {
  try { return { ok: true, value: await capture(ask, context) }; } catch (error) {
    if (error instanceof Refusal) return { ok: false, message: error.message, suggest: error.suggest };
    throw error;
  }
}

export type OpenedFix = { tip: string; view: VerifiedView; fix: string; before: VerifiedCommit; after: VerifiedCommit; was: Tree; now: Tree };
/** The fix, found on main and read from its verified objects, with the version before it. */
export function openFix(ask: Pick<CaptureAsk, "fix" | "pr" | "run">, context: CaptureContext): OpenedFix {
  const checkout = checkoutOf(context.cwd);
  if ([ask.fix, ask.pr, ask.run].filter(one => one !== undefined).length !== 1) refuse("Name the fix one way: --fix <commit>, --pr <number> or --run <number>.");
  const tips = gitLines(checkout, ["for-each-ref", "--sort=-refname", "--format=%(objectname)", "refs/remotes/origin/main", "refs/heads/main"]);
  const tip = tips?.[0] ?? refuse("This checkout has no main branch.");
  const landed = ask.run === undefined ? { fix: ask.fix, pr: ask.pr } : { fix: undefined, pr: undefined, ...landedRun(context.store, checkout, ask.run) };
  const fix = onMain(checkout, tip, landed.fix ?? landedAs(checkout, tip, landed.pr!), "--fix");
  const view = taken(verifiedView(checkout.gitDir));
  const after = taken(view.commit(fix));
  const before = taken(view.commit(after.parents[0] ?? refuse("That is the project's first commit: there is nothing before it.")));
  return { tip, view, fix, before, after, was: treeOf(view, before.tree), now: treeOf(view, after.tree) };
}

/** The calls added by hand, or a sentence on what they look like. */
function addedCalls(given: unknown, files: readonly string[]): Call[] {
  if (given === undefined) return [];
  const calls = Array.isArray(given) ? given as Partial<Call>[] : [];
  if (calls.length === 0 || calls.length > MAX_CALLS || !calls.every(one => typeof one === "object" && one !== null && Object.keys(one).length === 3 && files.includes(one.module!) && typeof one.name === "string" && /^[\w$]{1,80}$/.test(one.name) && Array.isArray(one.args))) {
    refuse(`--calls names a JSON file: a list of up to ${MAX_CALLS} { "module", "name", "args" }, where module is one of --files.`);
  }
  return calls.map(({ module, name, args }) => ({ module: module!, name: name!, args: args! }));
}

async function capture(ask: CaptureAsk, context: CaptureContext): Promise<Captured> {
  const checkout = checkoutOf(context.cwd);
  if (ask.id !== undefined) freeName(checkout, ask.id);
  const opened = context.opened ?? openFix(ask, context), { tip, view, fix, before, after, was, now } = opened;
  const { test } = ask;
  if (test !== undefined && !PLAIN_PATH.test(test)) refuse("--test is a path of letters, digits and . _ @ + - /.");
  const files = [...new Set(ask.files ?? [])].sort();
  if (test === undefined || files.length === 0) {
    const suggest = suggestions(opened, test);
    refuse(suggest.length > 0 ? "Name the test that proves the fix and the files it fixed. These would work:"
      : "Name the test that proves the fix (--test) and the files it fixed (--files). Nothing this fix changed can stand alone with a test it changed.", suggest);
  }
  if (files.length > MAX_FILES) refuse(`A case holds at most ${MAX_FILES} files.`);
  const odd = files.find(path => !FIXTURE_PATH.test(path) || !SOURCE.test(path) || TEST.test(path) || TEST_FOLDER.test(path));
  if (odd !== undefined) refuse(`${odd} isn't a source file a case can hold (.js, .mjs or .ts, at most four folders deep, not a test).`);

  // Both versions of the named files, each complete without the rest of the project.
  const broken = new Map(files.map(path => [path, fileText(was, path, "before the fix")]));
  const fixed = new Map(files.map(path => [path, fileText(now, path, "after the fix")]));
  if (files.every(path => broken.get(path) === fixed.get(path))) refuse("The fix doesn't change any of those files.");
  const added = addedCalls(ask.calls, files);
  const id = ask.id ?? freeName(checkout, `${basename(files.find(path => broken.get(path) !== fixed.get(path))!).replace(/\.[^.]+$/, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 38)}-${fix.slice(0, 8)}`);
  const subject = cleanTerminalLine(after.message.split("\n")[0]!).replace(/ \(#\d+\)$/, "").trim();
  const title = cleanTerminalLine(ask.title ?? subject).trim(), goal = (ask.goal ?? `Fix this in ${files.join(" and ")}: ${subject}. Keep every export, and everything else the code does, as it is.`).trim();
  if (title === "" || title.length > 200 || goal === "" || goal.length > 4000) refuse("--title is up to 200 characters and --goal up to 4000.");
  checkPrivate(new Map([...[...broken].map(([path, text]) => [`fixture/${path}`, text] as const), ["case.json", `${title}\n${goal}`]]));
  for (const tree of [was, now]) for (const path of files) {
    const needs = closure(tree, path, false, MAX_FILES);
    if ("problem" in needs) refuse(`These files can't stand alone: ${needs.problem}.`);
    const more = (needs as { files: string[] }).files.filter(one => !files.includes(one));
    if (more.length > 0) refuse(`${path} also needs ${more.join(", ")}. Add ${more.length === 1 ? "it" : "them"} to --files.`);
  }

  const testAt = ask.testAt === undefined ? after : taken(view.commit(onMain(checkout, tip, ask.testAt, "--test-at")));
  const testTree = testAt === after ? now : treeOf(view, testAt.tree);
  fileText(testTree, test!, testAt === after ? "after the fix (--test-at <commit> names a later one that has it)" : "at --test-at");
  const loads = closure(testTree, test!, true, MAX_TEST_FILES);
  const helpers = "files" in loads ? loads.files.filter(path => !files.includes(path)) : refuse(`That test can't be replayed on its own: ${loads.problem}.`);
  // Files the test names in so many words (a fixture it reads): there for the replay, never in the case.
  const reads = [...testTree.text(test!).matchAll(/["'`]([\w@./-]+)["'`]/g)].flatMap(match => [posix.join(posix.dirname(test!), match[1]!), posix.normalize(match[1]!)]);
  const support = testTree.read([...new Set([...helpers, ...reads])].filter(path => !files.includes(path)));

  // The calls the test makes, listed twice in different surroundings.
  const typescript = files.some(path => path.endsWith(".ts")), probe = probeSource(typescript);
  const recorded: { calls: Call[]; left: number; tests: number }[] = [];
  for (const said of await Promise.all([CLOCKS[0]!, CLOCKS[2]!].map(day =>
    runOver(new Map<string, string | Buffer>([...support, ...fixed]), amid(recorderSource(), day, 7919 + Math.round(day)), { test, modules: files, only: ask.only ?? null }, context, checkout.evals)))) {
    if (typeof said === "string" || typeof said["problem"] === "string") refuse(`The test can't be replayed: ${typeof said === "string" ? said : String(said["problem"])}. Choose other tests with --only.`);
    recorded.push(said as unknown as (typeof recorded)[number]);
  }
  const [heard, again] = recorded as [(typeof recorded)[number], (typeof recorded)[number]];
  if (heard.tests === 0) refuse(ask.only === undefined ? `${test} has no tests that run here.` : `No test in ${test} has "${ask.only}" in its name.`);
  if (canonical(heard) !== canonical(again)) refuse("The test asks different things from run to run (it follows the clock, chance or this computer), so it can't become a case.");
  if (heard.calls.length > MAX_CALLS) refuse(`The test makes more than ${MAX_CALLS} calls. Choose fewer tests with --only.`);
  if (heard.calls.length === 0) refuse("The test makes no call with plain data to those files, so there is nothing to check.");
  const calls = [...new Map([...heard.calls, ...added].map(one => [canonical(one), one])).values()], extra = new Set(added.map(canonical));

  // What each version says. A flake is a case only once it fails the same way every time.
  const right = await answers(fixed, probe, calls, context, checkout.evals);
  if (right === null) refuse("The fixed version doesn't give the same answers every time (they follow the clock, chance or this computer), so nothing was captured.");
  if (typeof right === "string") refuse(`The fixed version can't be run on its own: ${right}.`);
  const wrong = await answers(broken, probe, calls, context, checkout.evals);
  if (wrong === null) refuse("The version before the fix doesn't fail the same way every time, so nothing was captured. Capture a flake once a test makes it fail every time.");
  const of = (said: unknown, at: number) => (Array.isArray(said) ? said[at] : { stopped: true }) as Record<string, unknown>;
  // Left out: an answer that isn't plain data, and a function the fix added, whose name no one could know.
  const kept = calls.map((call, at) => ({ call, right: of(right, at), wrong: of(wrong, at) })).filter(one => one.right["other"] !== true && one.wrong["missing"] !== true);
  const lost = calls.find(one => extra.has(canonical(one)) && !kept.some(({ call }) => call === one));
  if (lost !== undefined) refuse(`--calls: ${lost.name}(${lost.args.map(quoted).join(", ")}) can't be checked. Its answer isn't plain data, or the function isn't there before the fix.`);
  const changed = kept.filter(one => canonical(one.right) !== canonical(one.wrong));
  if (changed.length === 0) refuse("The test's calls get the same answers before and after the fix, so it doesn't show the bug.");

  const secret = privateValue(kept, context.names ?? machineNames());
  if (secret !== null) refuse(`The test's calls or their answers hold ${secret}. Choose other tests with --only.`);
  const visible = `test/${id}.test.mjs`, left = heard.left + calls.length - kept.length;
  const code = (value: unknown): string => json(value, 2);
  const out = new Map<string, string>([
    ["case.json", `${code({ id, kind: "build", title, goal, touches: [...files, visible], pin: PIN, maxDispatches: 2, timeoutMinutes: 15, grade: { files }, expected: "pass", validatedBy: null })}\n`],
    ...[...broken].map(([path, text]) => [`fixture/${path}`, text] as const),
    ["fixture/package.json", `${code({ name: "eval-fixture", private: true, type: "module", scripts: { test: "node --test" } })}\n`],
    ["fixture/README.md", `# ${title}\n\nRun the tests with \`node --test\`.${typescript ? " Node runs the TypeScript as it is; a test imports `./typescript.mjs` first." : ""}\n`],
    [`fixture/${visible}`, `${typescript ? 'import "./typescript.mjs";\n' : ""}import test from "node:test";\nimport assert from "node:assert/strict";\n\n${files.map(path => `test(${JSON.stringify(`${path} loads`)}, async () => assert.ok(await import(${JSON.stringify(`../${path}`)})));\n`).join("")}`],
    ...(typescript ? [["fixture/test/typescript.mjs", `// The project imports its TypeScript files as ".js". Node needs telling.\n${TS_IMPORTS}`] as const] : []),
    ["oracle.mjs", `// The hidden check's own answers (zero dependencies). Run only by the plane's oracle process, never inside a world or
// the fence. Captured by \`toolroll evals capture\`: the calls the fix's test makes, any a person added,
// and what the fixed version answers to each.
export const files = ${JSON.stringify(files)};
const CALLS = [
${kept.map(one => `  ${json({ ...one.call, answer: one.right })},`).join("\n")}
];
export const inputs = () => CALLS.map(({ module, name, args }, at) => ({ at, module, name, args }));
export const expected = ({ at }) => CALLS[at].answer;
`],
    ["probe.mjs", probe],
    ["source.md", `# ${id}

Captured by \`toolroll evals capture\` from ${fix}: ${subject}

- The fixture is ${files.join(", ")} from ${before.id}, the commit before it.
- The hidden check is ${plural(kept.length, "call")} made by ${test}${testAt === after ? "" : ` at ${testAt.id}`}${ask.only === undefined ? "" : `, in tests named "${cleanTerminalLine(ask.only)}"`}. ${extra.size === 0 ? "" : ` With ${plural(extra.size, "call")} a person added.`} The right answers are the fixed version's.${left === 0 ? "" : ` Left out: ${plural(left, "call")} whose data can't be written down, or to a function the fix added.`}

Expected: pass (${files.length === 1 ? "the file stands" : "the files stand"} alone, and the version before the fix fails every time).

## What the fix changed

The goal in case.json has to ask for ${changed.length === 1 ? "this answer" : `each of these ${changed.length} answers`}, or no one could know it.

\`\`\`text
${changed.slice(0, 40).map(one => `${one.call.name}(${one.call.args.map(quoted).join(", ")})\n  should be ${answerWords(one.right)}\n  was ${one.wrong["stopped"] === true ? `nothing: ${String(wrong)}` : answerWords(one.wrong)}`).join("\n")}${changed.length > 40 ? `\nand ${changed.length - 40} more` : ""}
\`\`\`

## What a person checks

- The goal asks for every answer listed above.
- Every demand in the goal has a hidden check. A demand none of them covers lets a wrong solution pass, and nothing here can notice that: read CALLS in oracle.mjs against the goal, one demand at a time. Capture again with \`--calls <file>\` to add calls (the fixed version answers them), or cut the demand.

## Status

Draft: no canonical campaign counts it. Once the goal is right, a person moves this folder to \`evals/cases/\`, lists it in \`evals/manifest.json\` and puts their name in \`validatedBy\`, in a release the owner approves.
`],
  ]);
  checkPrivate(out);

  // The oracle's own verdict on the case as written, from a copy outside the checkout. Its folder isn't named as a
  // launch's own (RUN_FOLDER_PREFIXES): on Linux the guard starts nothing that is told to hide a path inside one of those.
  const trial = realpathSync(mkdtempSync(join(checkLaunchRoot(), "so-eval-trial-")));
  try {
    const versions = { pass: fixed, fail: broken } as const;
    for (const [path, body] of out) writeNew(join(trial, "evals", id, path), body);
    for (const [outcome, version] of Object.entries(versions)) for (const [path, body] of version) writeNew(join(trial, outcome, path), body);
    const graded = await Promise.all((["pass", "fail"] as const).flatMap(outcome => Array.from({ length: GRADINGS }, async () => ({ outcome,
      said: await gradeCase({ databaseFile: context.databaseFile, caseDir: join(trial, "evals", id), evalsRoot: join(trial, "evals"), inputDir: join(trial, outcome), timeoutMs: RUN_MS, deny: [checkout.evals, ...Object.keys(versions).map(name => join(trial, name))], ...(context.runner === undefined ? {} : { runner: context.runner }) }) }))));
    for (const { outcome, said } of graded) {
      if (said.outcome === "error") refuse(`The case couldn't be graded here: ${said.why ?? "the oracle gave no reason"}. Nothing was captured.`);
      if (said.outcome !== outcome) refuse(`The case doesn't hold: the ${outcome === "pass" ? "fixed version didn't pass" : "version before the fix didn't fail"} its hidden check${said.why === null ? "" : ` (${said.why})`}. Nothing was captured.`);
    }
  } finally { rmSync(trial, { recursive: true, force: true }); }
  return { id, dir: place(checkout, id, out, context.beforePlace), fix, before: before.id, files, calls: kept.length, added: extra.size, changed: changed.length, goalGiven: ask.goal !== undefined };
}

// ------------------------------------------------------------------ the command

export const CAPTURE_USAGE = "Use: toolroll evals capture --fix <commit> | --pr <number> | --run <number> --test <file> --files <a,b> [--only <words in the test's name>] [--test-at <commit>] [--id <name>] [--title <text>] [--goal <text>] [--calls <JSON file>]";

export async function captureCommand(positional: readonly string[], flags: ReadonlyMap<string, string | true>, context: CaptureContext & { write: (line: string) => void; json: boolean }): Promise<number> {
  const command = "evals capture";
  const say = (ok: boolean, body: Record<string, unknown>, lines: readonly string[]) => context.write(context.json ? envelopeJson({ ok, command, ...body }) : lines.join("\n"));
  const own = new Set(["fix", "pr", "run", "test", "test-at", "only", "files", "id", "title", "goal", "calls", "json", "db"]);
  const stray = [...flags.keys()].find(name => !own.has(name));
  if (positional.length > 1 || stray !== undefined) {
    const message = stray === undefined ? CAPTURE_USAGE : `evals capture has no --${stray}. ${CAPTURE_USAGE}`;
    say(false, { reason: "usage", message }, [message]);
    return EXIT.usage;
  }
  if (inEvalWorld()) { say(false, { reason: "refused", message: "An eval world captures no cases." }, ["An eval world captures no cases."]); return EXIT.refused; }
  const word = (name: string) => { const value = flags.get(name); return typeof value === "string" ? value : undefined; };
  const extra = word("calls"), text = extra === undefined ? null : readNoFollow(resolve(context.cwd, extra), MAX_CASE_FILE_BYTES);
  let calls: unknown;
  // What can't be read or parsed is refused with the same sentence as a list of the wrong shape.
  if (extra !== undefined) try { calls = JSON.parse(text?.toString("utf8") ?? ""); } catch { calls = null; }
  const done = await captureCase({ calls, fix: word("fix"), pr: word("pr"), run: word("run"), test: word("test"), testAt: word("test-at"), only: word("only"), id: word("id"), title: word("title"), goal: word("goal"),
    files: word("files")?.split(",").map(one => one.trim()).filter(Boolean) }, context);
  if (!done.ok) {
    say(false, { reason: "refused", message: done.message, suggest: done.suggest }, [done.message, ...done.suggest.map(one => `  ${one}`)]);
    return EXIT.refused;
  }
  const { value } = done, where = `evals/drafts/${value.id}`;
  say(true, { ...value, draft: true, validatedBy: null }, [
    `Draft saved in ${where}. ${plural(value.calls, "hidden check")}, ${value.changed} of them wrong before the fix. The fixed version passed every run and the one before it failed every run.`,
    `${value.goalGiven ? "Check that" : "The goal is only the commit's title:"} ${value.goalGiven ? `the goal in ${where}/case.json asks` : `edit ${where}/case.json so it asks`} for every answer listed in source.md.`,
    "Then check that every demand in the goal has a hidden check in oracle.mjs: one without lets a wrong solution pass. Add calls with --calls, or cut the demand.",
  ]);
  return EXIT.ok;
}
