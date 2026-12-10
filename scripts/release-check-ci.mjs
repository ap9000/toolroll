/** Reuse only completed CI for the exact, clean candidate. Unknown always means run locally. */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

const SHA = /^[a-f0-9]{40}$/;
/** Events that test the exact commit SHA (`ci.yml`, `journeys.yml`, and `upgrade-path.yml` all check out `head.sha`). */
const ALLOWED_EVENTS = new Set(["push", "pull_request"]);
const EMPTY_COVERAGE = Object.freeze({ typecheck: false, build: false, units: false, macos: false });

const workflowIs = (path, file) => {
  if (typeof path !== "string") return false;
  if (path === file) return true;
  const ref = path.startsWith(`${file}@`) ? path.slice(file.length + 1) : "";
  return /^[A-Za-z0-9._+/-]+$/.test(ref) && !/\.ya?ml$/i.test(ref);
};

const sameRepo = run => {
  const base = run?.repository?.full_name;
  const head = run?.head_repository?.full_name;
  return base === undefined || head === undefined || base === head;
};

/** Expand this workflow's job names, refusing constructs we cannot prove complete. */
export function ciJobNames(workflow) {
  const jobs = parse(workflow)?.jobs;
  if (!jobs || Object.keys(jobs).length === 0) throw Error("No CI jobs");
  return Object.entries(jobs).flatMap(([id, job]) => {
    let rows = [{}];
    for (const [axis, values] of Object.entries(job.strategy?.matrix ?? {})) {
      if (["include", "exclude"].includes(axis) || !Array.isArray(values) || values.some(v => !["string", "number", "boolean"].includes(typeof v))) throw Error("Unknown CI matrix");
      rows = rows.flatMap(row => values.map(value => ({ ...row, [axis]: value })));
    }
    return rows.map(row => {
      const name = (job.name ?? id).replace(/\$\{\{\s*matrix\.(\w+)\s*\}\}/g, (_, key) => {
        if (!(key in row)) throw Error("Unknown CI matrix name");
        return String(row[key]);
      });
      if (name.includes("${{") || (Object.keys(row).length > 0 && !job.name)) throw Error("Unknown CI job name");
      return name;
    });
  });
}

/** What parts of the release check a parsed `ci.yml` proves when every one of its jobs succeeds. */
export function ciCoverage(workflow, platform = process.platform) {
  const parsed = parse(workflow);
  const jobs = parsed?.jobs;
  if (!jobs || typeof jobs !== "object") return { ...EMPTY_COVERAGE };
  const names = ciJobNames(workflow);
  const steps = Object.values(jobs).flatMap(job => Array.isArray(job?.steps) ? job.steps : []);
  const runsCmd = pattern => steps.some(step => typeof step?.run === "string" && pattern.test(step.run));
  const typecheck = runsCmd(/\bnpm run typecheck\b/);
  const hasHostEngine = platform === "darwin" ? names.includes("engine · darwin-arm64")
    : platform === "linux" ? names.includes("engine · linux-x64")
    : true;
  const build = (names.includes("build · dist") && hasHostEngine) || runsCmd(/\bnpm run build\b/);
  const macos = names.some(name => /\bmacos-latest\b/i.test(name));
  return { typecheck, build, units: names.length > 0, macos };
}

export function ciSucceeded(sha, run, jobs, expected, workflowPath = ".github/workflows/ci.yml") {
  return SHA.test(sha) && run?.head_sha === sha && workflowIs(run.path, workflowPath)
    && ALLOWED_EVENTS.has(run.event) && sameRepo(run) && run.status === "completed" && run.conclusion === "success"
    && expected.length > 0 && new Set(expected).size === expected.length && jobs.length === expected.length
    && expected.every(name => jobs.filter(job => job.name === name && job.head_sha === sha
      && (job.run_id === undefined || run.id === undefined || job.run_id === run.id)
      && job.status === "completed" && job.conclusion === "success").length === 1);
}

export function macUnitFiles(root = "src") {
  return readdirSync(root, { withFileTypes: true }).flatMap(entry => {
    const path = join(root, entry.name);
    if (entry.isDirectory()) return macUnitFiles(path);
    return entry.name.endsWith(".test.ts") && /darwin|macos|macOS|sandbox-exec|launchctl/.test(readFileSync(path, "utf8")) ? [path] : [];
  }).sort();
}

/** Unit and attack test files that exercise the local `codex sandbox` (skipped on GitHub runners, which do not install `codex`). */
export function codexUnitFiles(roots = ["src", "test/attacks"]) {
  const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (entry.name === "node_modules" || entry.name === ".git") return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return walk(path);
    return entry.name.endsWith(".test.ts") && /\bcodexSandbox\s*\(|\bconst codexSandbox\b/.test(readFileSync(path, "utf8")) ? [path] : [];
  });
  return [...new Set(roots.filter(existsSync).flatMap(walk))].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
}

/** Whether the local machine can run `codex sandbox` tests that CI runners skip. */
export function codexAvailable(exec = execFileSync, env = process.env) {
  const explicit = env.TOOLROLL_TEST_CODEX_SANDBOX;
  if (typeof explicit === "string" && explicit !== "" && existsSync(explicit)) return true;
  try {
    exec("codex", ["--version"], { stdio: "ignore", timeout: 5_000, env });
    return true;
  } catch {
    return false;
  }
}

function checkWorkflowOnSha({ sha, workflowFile, workflowPath, exec, workflowText }) {
  const expected = ciJobNames(workflowText);
  const api = path => JSON.parse(exec("gh", ["api", "--paginate", "--slurp", path], {
    encoding: "utf8", timeout: 15_000, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
  }));
  const runs = api(`repos/{owner}/{repo}/actions/workflows/${workflowFile}/runs?head_sha=${sha}&per_page=100`).flatMap(page => page.workflow_runs ?? []);
  const run = runs
    .filter(one => one.head_sha === sha && ALLOWED_EVENTS.has(one.event) && sameRepo(one) && workflowIs(one.path, workflowPath))
    .sort((a, b) => b.id - a.id)[0];
  if (!run || run.status !== "completed" || run.conclusion !== "success" || !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1) {
    throw Error(`latest ${workflowFile} run is missing or not successful`);
  }
  const jobs = api(`repos/{owner}/{repo}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`).flatMap(page => page.jobs ?? []);
  if (!ciSucceeded(sha, run, jobs, expected, workflowPath)) {
    throw Error(`not every ${workflowFile} job passed on the candidate`);
  }
  return { passed: true, runId: run.id, why: `${workflowFile} run ${run.id} passed every job on ${sha}` };
}

/**
 * @param {{ full?: boolean, git: (...args: string[]) => string, exec?: (file: string, args: string[], options?: object) => string | Buffer, workflow?: () => string, platform?: NodeJS.Platform }} options
 */
export function passedCandidateCI({ full = false, git, exec = execFileSync, workflow = () => readFileSync(".github/workflows/ci.yml", "utf8"), platform = process.platform } = {}) {
  if (full) return { passed: false, why: "--full runs units locally", covers: { ...EMPTY_COVERAGE } };
  try {
    const sha = git("rev-parse", "HEAD");
    if (!SHA.test(sha ?? "") || git("status", "--porcelain", "--untracked-files=normal") !== "") throw Error("candidate is not a clean commit");
    const workflowText = workflow();
    const res = checkWorkflowOnSha({ sha, workflowFile: "ci.yml", workflowPath: ".github/workflows/ci.yml", exec, workflowText });
    return { ...res, covers: ciCoverage(workflowText, platform) };
  } catch (error) {
    return { passed: false, why: `CI unknown or incomplete: ${error.message}`, covers: { ...EMPTY_COVERAGE } };
  }
}

/**
 * Verify exact-commit green CI across `ci.yml` (typecheck, build, Linux + macOS units), `journeys.yml` (scripted flows
 * and app journeys), and `upgrade-path.yml` (default upgrade sample, never `--full` and never skipped). Every workflow
 * fails closed independently: anything missing, skipped, red, dirty, or unreadable runs locally.
 *
 * @param {{ full?: boolean, git: (...args: string[]) => string, exec?: (file: string, args: string[], options?: object) => string | Buffer, workflows?: { ci?: () => string, journeys?: () => string, upgrade?: () => string }, want?: { ci?: boolean, journeys?: boolean, upgrade?: boolean }, platform?: NodeJS.Platform }} options
 */
export function passedCandidateProofs({
  full = false,
  git,
  exec = execFileSync,
  workflows = {},
  want = { ci: true, journeys: false, upgrade: false },
  platform = process.platform,
} = {}) {
  const no = why => ({ passed: false, why });
  if (full) {
    const why = "--full runs every check locally";
    return { sha: null, ci: { ...no(why), covers: { ...EMPTY_COVERAGE } }, journeys: no(why), upgrade: no(why) };
  }
  let sha = null;
  try {
    sha = git("rev-parse", "HEAD");
    if (!SHA.test(sha ?? "") || git("status", "--porcelain", "--untracked-files=normal") !== "") throw Error("candidate is not a clean commit");
  } catch (error) {
    const why = `CI unknown or incomplete: ${error.message}`;
    return { sha: null, ci: { ...no(why), covers: { ...EMPTY_COVERAGE } }, journeys: no(why), upgrade: no(why) };
  }
  const readCi = workflows.ci ?? (() => readFileSync(".github/workflows/ci.yml", "utf8"));
  const readJourneys = workflows.journeys ?? (() => readFileSync(".github/workflows/journeys.yml", "utf8"));
  const readUpgrade = workflows.upgrade ?? (() => readFileSync(".github/workflows/upgrade-path.yml", "utf8"));

  let ci = { ...no("not requested"), covers: { ...EMPTY_COVERAGE } };
  if (want.ci) {
    try {
      const workflowText = readCi();
      const res = checkWorkflowOnSha({ sha, workflowFile: "ci.yml", workflowPath: ".github/workflows/ci.yml", exec, workflowText });
      ci = { ...res, covers: ciCoverage(workflowText, platform) };
    } catch (error) {
      ci = { passed: false, why: `CI unknown or incomplete: ${error.message}`, covers: { ...EMPTY_COVERAGE } };
    }
  }

  let journeys = no("not requested");
  if (want.journeys) {
    try {
      const workflowText = readJourneys();
      journeys = checkWorkflowOnSha({ sha, workflowFile: "journeys.yml", workflowPath: ".github/workflows/journeys.yml", exec, workflowText });
    } catch (error) {
      journeys = no(`Journeys CI unknown or incomplete: ${error.message}`);
    }
  }

  let upgrade = no("not requested");
  if (want.upgrade) {
    try {
      const workflowText = readUpgrade();
      upgrade = checkWorkflowOnSha({ sha, workflowFile: "upgrade-path.yml", workflowPath: ".github/workflows/upgrade-path.yml", exec, workflowText });
    } catch (error) {
      upgrade = no(`Upgrade-path CI unknown or incomplete: ${error.message}`);
    }
  }

  return { sha, ci, journeys, upgrade };
}
