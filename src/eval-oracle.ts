/**
 * The eval set's trusted oracle (docs/plans/evals-nightly.md, part C, "Grading: a trusted oracle outside the fence").
 *
 * The plane's runner starts the oracle as a separate process from the installed release (`runOracle`, which spawns
 * eval-oracle-main.js), only after the attempt's whole process tree is gone, and hands it two folders: the installed
 * case (`evals/cases/<id>/`, from the plane's own package) and the graded files the runner extracted from the built
 * commit's verified Git objects. The oracle owns the grading (`gradeCase`):
 *
 *   1. It copies only the case's named files from the graded folder into a fresh grading folder, reading each with
 *      O_NOFOLLOW and refusing links and anything but a regular file; then the case's own `probe.mjs` from the
 *      installed case (an edited launcher in the build is never the one run).
 *   2. It starts the probe with the installed node and a fixed argv inside the native fence (the release check's:
 *      Seatbelt or bubblewrap via the agent fence), with no network and none of the person's home folder, and the installed
 *      eval set and the plane's state unreadable, under a time limit.
 *   3. It sends a fresh nonce and inputs it chose from that nonce, reads at most 64 KiB of output, and passes the
 *      attempt only when the output names that nonce with the values it computed itself (`oracle.mjs` `expected`).
 *      An exit code alone never passes: an early `process.exit(0)` leaves no answer.
 *
 * The build's code never runs in the oracle's own process, and nothing the build wrote (a result file, a verdict) is
 * ever read as one: the verdict travels from the oracle to the runner over the oracle's own pipe.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, realpathSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { checkLaunchRoot, runFolders } from "./agent-fence.js";
import { programEnv } from "./program-folders.js";
import { GUARD_REFUSAL } from "./toolroll-guard.js";
import { neverRan, OVERFLOW_CODE, run } from "./exec.js";
import { readNoFollow } from "./eval-gate.js";
import { drainPipesAfterExit } from "./pipes-after-exit.js";

export type OracleVerdict = { outcome: "pass" | "fail" | "error"; why: string | null };
/** A case's hidden check (`oracle.mjs`): the files it grades, inputs chosen from a seeded random source, and the
 * answer it computes itself for each. */
type CaseOracle = { files: readonly string[]; inputs: (random: () => number) => unknown[]; expected: (input: unknown) => unknown };

/** The most a graded program may print, and the most of each graded file the oracle copies. */
const ORACLE_OUTPUT_BYTES = 64 * 1024;
const GRADED_FILE_BYTES = 256 * 1024;
const MAX_CASE_FILES = 64;
export const MAX_CASE_FILE_BYTES = 256 * 1024;
const EVALS_ROOT = fileURLToPath(new URL("../evals/", import.meta.url));

const sha256 = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");

/** Every regular file under `dir` (relative path → bytes), never through a link; null with why when anything else is
 * there or a limit is passed. */
export function folderFiles(dir: string, limit = MAX_CASE_FILES): { ok: true; files: Map<string, Buffer> } | { ok: false; problem: string } {
  const files = new Map<string, Buffer>();
  const walk = (at: string, depth: number): string | null => {
    if (depth > 4) return `${relative(dir, at)} is nested too deep`;
    let names: string[];
    try { names = readdirSync(at).sort(); } catch { return `${relative(dir, at) || "the case folder"} can't be read`; }
    for (const name of names) {
      const path = join(at, name);
      const stat = lstatSync(path);
      if (stat.isDirectory()) { const problem = walk(path, depth + 1); if (problem !== null) return problem; continue; }
      if (!stat.isFile()) return `${relative(dir, path)} is a link or not a regular file`;
      const bytes = readNoFollow(path, MAX_CASE_FILE_BYTES);
      if (bytes === null) return `${relative(dir, path)} can't be read or is over ${MAX_CASE_FILE_BYTES} bytes`;
      files.set(relative(dir, path).split(sep).join("/"), bytes);
      if (files.size > limit) return `the folder holds more than ${limit} files`;
    }
    return null;
  };
  const problem = walk(dir, 0);
  return problem === null ? { ok: true, files } : { ok: false, problem };
}

/** A folder's digest: every file's path and bytes, in path order. */
export function digestOf(files: Map<string, Buffer>): string {
  const hash = createHash("sha256");
  for (const [path, bytes] of [...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) hash.update(path).update("\0").update(sha256(bytes)).update("\0");
  return hash.digest("hex");
}

/** A random source seeded by the nonce (mulberry32 over its digest): the inputs are fresh for every grading. */
function seededRandom(nonce: string): () => number {
  let state = createHash("sha256").update(nonce).digest().readUInt32LE(0);
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One value in a canonical form (object keys sorted), so two answers compare by content. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) => inner !== null && typeof inner === "object" && !Array.isArray(inner)
    ? Object.fromEntries(Object.keys(inner as Record<string, unknown>).sort().map(key => [key, (inner as Record<string, unknown>)[key]]))
    : inner);
}

/** How the graded program is started: inside the native fence by default; a test may only ever narrow it. */
export type GradeRunner = (input: { databaseFile: string | null; cwd: string; stdin: string; timeoutMs: number; deny: readonly string[] }) => Promise<{ code: number; stdout: string; timedOut: boolean }>;

/** The one way a graded program runs. `evals capture` runs a fix's own code through it too. */
export const fencedGradeRunner: GradeRunner = async ({ databaseFile, cwd, stdin, timeoutMs, deny }) => {
  if (!databaseFile) throw Error(GUARD_REFUSAL);
  const result = await run(process.execPath, ["probe.mjs"], {
    cwd, stdin, timeoutMs, maxBuffer: ORACLE_OUTPUT_BYTES, processGroup: true,
    envAllowlist: ["PATH"], env: { HOME: cwd, TMPDIR: cwd },
    guard: { databaseFile, alone: true, ownPrograms: true, runFolders: runFolders(cwd), hidden: deny }, confinement: "required",
  });
  if (neverRan(result)) throw Error(GUARD_REFUSAL);
  return result;
};

/** Copy a file the oracle trusts nothing about: a regular file, never through a link, bounded; into a path that must
 * not exist yet. */
function copyIn(from: string, to: string, maxBytes: number): string | null {
  const bytes = readNoFollow(from, maxBytes);
  if (bytes === null) {
    try { return lstatSync(from).isSymbolicLink() ? "is a link, not a file" : "isn't a regular file it can read"; } catch { return "is missing"; }
  }
  putIn(to, bytes);
  return null;
}
function putIn(to: string, bytes: Buffer): void {
  mkdirSync(dirname(to), { recursive: true });
  const fd = openSync(to, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeSync(fd, bytes); } finally { closeSync(fd); }
}

const inside = (root: string, path: string): boolean => { const rel = relative(root, path); return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel); };

type Grading = { databaseFile?: string | null; timeoutMs: number; runner?: GradeRunner; deny?: readonly string[] };

/** Grade one attempt, in the oracle's own process. `caseDir` must be a case of the installed eval set (`evalsRoot`), and
 * with a `version` (a campaign always has one) exactly that case: its files are read once, and those bytes are checked,
 * loaded and copied, so a file changed since the campaign began, or while it is read, never runs. */
export async function gradeCase(input: Grading & { caseDir: string; version?: string; inputDir: string; evalsRoot?: string }): Promise<OracleVerdict> {
  const evalsRoot = realpathSync(input.evalsRoot ?? EVALS_ROOT);
  let caseDir: string, inputDir: string;
  try {
    caseDir = realpathSync(input.caseDir);
    inputDir = realpathSync(input.inputDir);
    if (!inside(evalsRoot, caseDir) || lstatSync(input.caseDir).isSymbolicLink()) return { outcome: "error", why: "the case isn't one of the installed eval set" };
    if (lstatSync(input.inputDir).isSymbolicLink() || !lstatSync(inputDir).isDirectory()) return { outcome: "error", why: "the graded folder isn't a folder" };
  } catch { return { outcome: "error", why: "the case or the graded folder can't be read" }; }
  const held = folderFiles(caseDir);
  if (!held.ok) return { outcome: "error", why: `the case can't be read: ${held.problem}` };
  if (input.version !== undefined && digestOf(held.files) !== input.version) return { outcome: "error", why: "the case isn't the version it was meant to be" };
  const oracle = held.files.get("oracle.mjs"), probe = held.files.get("probe.mjs");
  if (oracle === undefined || probe === undefined) return { outcome: "error", why: `the case has no ${oracle === undefined ? "oracle.mjs" : "probe.mjs"}` };
  return gradeWith({ ...input, oracle, probe, deny: [evalsRoot, inputDir, ...(input.deny ?? [])], place: (file, to) => copyIn(join(inputDir, ...file.split("/")), to, GRADED_FILE_BYTES) });
}

/** Grade files that are only in memory by a check that is too: nothing of either is ever where another program could
 * read or change it (eval-capture.ts, for a case that isn't in any set yet). */
export const gradeHeld = (input: Grading & { oracle: Buffer; probe: Buffer; files: ReadonlyMap<string, string> }): Promise<OracleVerdict> => gradeWith({ ...input,
  place: (file, to) => { const body = input.files.get(file); if (body === undefined) return "is missing"; putIn(to, Buffer.from(body)); return null; } });

/** `place` puts one graded file at a path of the grading folder, or says what is wrong with it. */
async function gradeWith(input: Grading & { oracle: Buffer; probe: Buffer; place: (file: string, to: string) => string | null }): Promise<OracleVerdict> {
  let oracle: CaseOracle;
  // From these bytes, never from a path: it runs in this process, outside the guard. (It has no imports of its own files.)
  try { oracle = await import(`data:text/javascript;base64,${input.oracle.toString("base64")}`) as CaseOracle; } catch { return { outcome: "error", why: "the case's oracle can't be loaded" }; }
  if (!Array.isArray(oracle.files) || typeof oracle.inputs !== "function" || typeof oracle.expected !== "function") return { outcome: "error", why: "the case's oracle is malformed" };
  const grading = realpathSync(mkdtempSync(join(checkLaunchRoot(), `so-cmd-eval-grade-${process.pid}-`)));
  try {
    for (const file of oracle.files) {
      if (typeof file !== "string" || file === "probe.mjs" || file.split("/").some(part => part === "" || part === "." || part === "..") || isAbsolute(file)) return { outcome: "error", why: "the case's oracle names a file it can't grade" };
      const problem = input.place(file, join(grading, ...file.split("/")));
      if (problem !== null) return { outcome: "fail", why: `the build's ${file} ${problem}` };
    }
    putIn(join(grading, "probe.mjs"), input.probe);
    const nonce = randomBytes(16).toString("hex");
    let inputs: unknown[], expected: string[];
    try {
      inputs = oracle.inputs(seededRandom(nonce));
      expected = inputs.map(one => canonical(oracle.expected(structuredClone(one))));
    } catch { return { outcome: "error", why: "the case's oracle failed to work out its answers" }; }
    let ran: Awaited<ReturnType<GradeRunner>>;
    try {
      ran = await (input.runner ?? fencedGradeRunner)({ databaseFile: input.databaseFile ?? null, cwd: grading, stdin: `${JSON.stringify({ nonce, inputs })}\n`, timeoutMs: input.timeoutMs,
        deny: input.deny ?? [] });
    } catch (error) { return { outcome: "error", why: `the graded program couldn't be started: ${error instanceof Error ? error.message.slice(0, 160) : String(error)}` }; }
    if (ran.timedOut) return { outcome: "fail", why: "the graded program timed out" };
    if (ran.code === OVERFLOW_CODE) return { outcome: "fail", why: `the graded program printed more than ${ORACLE_OUTPUT_BYTES} bytes` };
    // The answer: a line naming this grading's nonce, with one output per input. The last such line counts.
    let outputs: unknown[] | null = null;
    for (const line of ran.stdout.slice(0, ORACLE_OUTPUT_BYTES).split("\n")) {
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (parsed !== null && parsed["nonce"] === nonce && Array.isArray(parsed["outputs"])) outputs = parsed["outputs"] as unknown[];
      } catch { /* not the answer */ }
    }
    if (outputs === null) return { outcome: "fail", why: ran.code === 0 ? "the graded program exited without an answer (an exit code alone never passes)" : "the graded program crashed without an answer" };
    // An answer and then a crash or a nonzero exit is still a crash (Codex round 1 #11): it must answer AND finish cleanly.
    if (ran.code !== 0) return { outcome: "fail", why: `the graded program exited with ${ran.code} after answering` };
    if (outputs.length !== expected.length) return { outcome: "fail", why: "the graded program answered a different number of inputs" };
    const wrong = expected.findIndex((one, index) => canonical(outputs![index]) !== one);
    return wrong === -1 ? { outcome: "pass", why: null } : { outcome: "fail", why: `wrong answer for input ${wrong + 1} of ${expected.length}` };
  } finally { rmSync(grading, { recursive: true, force: true }); }
}

/** The oracle process's entry file, from the installed release (the sources under a test). */
function oracleEntry(): { file: string; args: string[] } {
  const source = import.meta.url.endsWith(".ts");
  const entry = fileURLToPath(new URL(source ? "./eval-oracle-main.ts" : "./eval-oracle-main.js", import.meta.url));
  return { file: process.execPath, args: [...(source ? ["--import", import.meta.resolve("tsx")] : []), entry] };
}

/**
 * Grade in a separate process from the installed release (the plane's runner calls this once the attempt's process
 * tree is gone). Its verdict comes back over its own stdout; anything else — it crashed, timed out, said nothing
 * readable — is an error the plane recorded, never a pass.
 */
export async function runOracle(input: { databaseFile?: string | null; caseDir: string; version: string; inputDir: string; timeoutMs: number; deny?: readonly string[] }, entry: { file: string; args: string[] } = oracleEntry()): Promise<OracleVerdict> {
  // The trusted oracle needs the same guard roots as the worker. Only the
  // probe receives the private grading folder as HOME and TMPDIR.
  const env = { ...programEnv(), PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: process.env["HOME"] ?? "/", TMPDIR: tmpdir(),
    XDG_CONFIG_HOME: process.env["XDG_CONFIG_HOME"], XDG_CACHE_HOME: process.env["XDG_CACHE_HOME"] };
  const child = spawn(entry.file, entry.args, { stdio: ["pipe", "pipe", "ignore"], env, detached: true });
  let stdout = "";
  child.stdout.on("data", (chunk: Buffer) => { if (stdout.length < 16 * 1024) stdout += chunk.toString("utf8"); });
  child.stdin.on("error", () => { /* it stopped reading: its exit decides */ });
  child.stdin.end(`${JSON.stringify({ databaseFile: input.databaseFile, caseDir: input.caseDir, version: input.version, inputDir: input.inputDir, timeoutMs: input.timeoutMs, deny: input.deny ?? [] })}\n`);
  const code = await new Promise<number | null>(done => {
    const timer = setTimeout(() => {
      // Without a pid there is nothing to end: group 0 would be Toolroll's own.
      if (child.pid !== undefined) { try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ } }
      // Settled shortly after the kill even if "close" never comes.
      const last = setTimeout(() => done(null), 5_000);
      last.unref?.();
    }, input.timeoutMs + 60_000);
    drainPipesAfterExit(child);
    child.once("error", () => { clearTimeout(timer); done(null); });
    child.once("close", exit => { clearTimeout(timer); done(exit); });
  });
  try {
    const parsed = JSON.parse(stdout.trim().split("\n").pop() ?? "") as Record<string, unknown>;
    const outcome = parsed["outcome"];
    if (code === 0 && (outcome === "pass" || outcome === "fail" || outcome === "error")) return { outcome, why: typeof parsed["why"] === "string" ? parsed["why"].slice(0, 300) : null };
  } catch { /* below */ }
  return { outcome: "error", why: "the oracle process failed" };
}
