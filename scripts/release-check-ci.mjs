/** Reuse only completed CI for the exact, clean candidate. Unknown always means run locally. */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

const SHA = /^[a-f0-9]{40}$/;
/** Events that test the exact commit SHA (`ci.yml`, `journeys.yml`, and `upgrade-path.yml` all check out `head.sha`). */
const ALLOWED_EVENTS = new Set(["push", "pull_request"]);
const EMPTY_COVERAGE = Object.freeze({ typecheck: false, build: false, units: false, macos: false });

const LINUX_SHARDS = Array.from({ length: 12 }, (_, i) => i + 1);
const MACOS_SHARDS = [1, 2, 3, 4, 5];

/**
 * Explicit execution-evidence contract for CI substitution: each releasable part names the exact workflow jobs that
 * must conclude `success` AND the exact step(s) inside each job that must conclude `success` (never `skipped`,
 * `cancelled`, missing, or inferred from workflow text alone). An array step entry means any one of those exact steps
 * must have succeeded (used for cache-verified vs freshly built host engine binaries).
 */
export const CI_PART_EVIDENCE = Object.freeze({
  typecheck: Object.freeze(["tsconfig.json", "tsconfig.browser.json"].map(project => Object.freeze({
    job: `Typecheck · ${project}`,
    steps: Object.freeze(["Tested commit", `Run "$RUNNER_TEMP/candidate" run -- node_modules/.bin/tsc --noEmit -p ${project}`]),
  }))),
  build: Object.freeze({
    darwin: Object.freeze([
      Object.freeze({
        job: "build · dist",
        steps: Object.freeze([
          "Tested commit",
          'Run "$RUNNER_TEMP/candidate" run -- npm run build:dist',
          "Collect symlink-free dist artifact on the trusted side",
        ]),
      }),
      Object.freeze({
        job: "engine · darwin-arm64",
        steps: Object.freeze([
          "Tested commit",
          Object.freeze(["Verify cached host engine binary", "Build, sign and self-check host engine binary"]),
        ]),
      }),
    ]),
    linux: Object.freeze([
      Object.freeze({
        job: "build · dist",
        steps: Object.freeze([
          "Tested commit",
          'Run "$RUNNER_TEMP/candidate" run -- npm run build:dist',
          "Collect symlink-free dist artifact on the trusted side",
        ]),
      }),
      Object.freeze({
        job: "engine · linux-x64",
        steps: Object.freeze([
          "Tested commit",
          Object.freeze(["Verify cached host engine binary", "Build and self-check host engine binary"]),
        ]),
      }),
    ]),
  }),
  units: Object.freeze([
    ...LINUX_SHARDS.map(shard => Object.freeze({
      job: `node 24 · shard ${shard}/12`,
      steps: Object.freeze([
        "Tested commit",
        `Run "$RUNNER_TEMP/candidate" run --env CI=true --env TOOLROLL_REQUIRE_NATIVE=linux --report "$RUNNER_TEMP/shard-report.json" -- npm run test:all -- --shard=${shard}/12`,
      ]),
    })),
    Object.freeze({
      job: "node 24 · ubuntu-latest",
      steps: Object.freeze(["Tested commit", "Every shard passed", "Every shard ran the whole suite"]),
    }),
  ]),
  macos: Object.freeze([
    ...MACOS_SHARDS.map(shard => Object.freeze({
      job: `node 24 · macos shard ${shard}/${MACOS_SHARDS.length}`,
      steps: Object.freeze([
        "Tested commit",
        `Run "$RUNNER_TEMP/candidate" run --env CI=true --env TOOLROLL_REQUIRE_NATIVE=darwin --env TOOLROLL_TEST_LANE="$LANE" --report "$RUNNER_TEMP/shard-report.json" -- npm run test:all -- --shard=${shard}/${MACOS_SHARDS.length}`,
      ]),
    })),
    Object.freeze({
      job: "node 24 · macos-latest",
      steps: Object.freeze(["Tested commit", "Every shard passed", "Every shard ran the whole lane"]),
    }),
  ]),
  journeys: Object.freeze(
    ["core", "flows", "roadmap"].map(lane => Object.freeze({
      job: `journeys · ${lane} (scripted)`,
      steps: Object.freeze(["Tested commit", "Scripted journeys, groups side by side"]),
    })),
  ),
  // journeys-app.yml: app-e2e's other groups, advisory on a pull request, but the release check runs every group, so it
  // stands in for them only when this run passed too.
  journeysApp: Object.freeze([
    Object.freeze({ job: "journeys · app (scripted)", steps: Object.freeze(["Tested commit", "Scripted journeys, groups side by side"]) }),
  ]),
  upgrade: Object.freeze([
    Object.freeze({
      job: "upgrade path",
      steps: Object.freeze([
        "Tested commit",
        'Run "$RUNNER_TEMP/candidate" run --env CI=true -- node scripts/upgrade-path.mjs',
      ]),
    }),
  ]),
});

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
    for (const [axis, raw] of Object.entries(job.strategy?.matrix ?? {})) {
      // Only the exact CI expressions have a known expansion for pull requests and pushes.
      // Nightly calls the workflow with "all" and cannot supply release evidence.
      let values = raw;
      if (id === "macos-shard" && axis === "shard" && raw === "${{ fromJSON(inputs.macos_lane == 'all' && '[1,2,3,4,5,6]' || '[1,2,3,4,5]') }}") values = MACOS_SHARDS;
      if (id === "macos-shard" && axis === "total" && Array.isArray(raw) && raw.length === 1 && raw[0] === "${{ inputs.macos_lane == 'all' && 6 || 5 }}") values = [MACOS_SHARDS.length];
      if (["include", "exclude"].includes(axis) || !Array.isArray(values) || values.some(v => !["string", "number", "boolean"].includes(typeof v) || String(v).includes("${{"))) throw Error("Unknown CI matrix");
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

function stepSucceeded(steps, name) {
  const matches = steps.filter(step => step && step.name === name);
  return matches.length === 1 && matches[0].status === "completed" && matches[0].conclusion === "success";
}

/** Whether a single job's steps prove every required step actually executed and concluded `success` (never skipped). */
function jobStepsExecuted(job, requiredSteps) {
  if (!Array.isArray(job?.steps) || !Array.isArray(requiredSteps) || requiredSteps.length === 0) return false;
  return requiredSteps.every(req => (Array.isArray(req)
    ? req.some(name => stepSucceeded(job.steps, name))
    : stepSucceeded(job.steps, req)));
}

/** Whether every required job for a part exists in the workflow, succeeded uniquely on the commit, and executed its required steps. */
function partEvidenceSatisfied(requirements, expectedJobNames, jobs, { sha, runId } = {}) {
  if (!Array.isArray(requirements) || requirements.length === 0 || !Array.isArray(expectedJobNames) || !Array.isArray(jobs)) return false;
  const expectedSet = new Set(expectedJobNames);
  return requirements.every(({ job: name, steps }) => {
    if (!expectedSet.has(name)) return false;
    const matched = jobs.filter(job => job && job.name === name
      && (sha === undefined || job.head_sha === sha)
      && (runId === undefined || job.run_id === undefined || job.run_id === runId)
      && job.status === "completed" && job.conclusion === "success");
    return matched.length === 1 && jobStepsExecuted(matched[0], steps);
  });
}

/** What parts of the release check actual `ci.yml` job+step execution evidence proves. Missing/skipped/unknown always stays false. */
export function ciCoverage(workflow, jobs, platform = process.platform, { sha, runId } = {}) {
  if (!Array.isArray(jobs)) return { ...EMPTY_COVERAGE };
  let expected;
  try { expected = ciJobNames(workflow); } catch { return { ...EMPTY_COVERAGE }; }
  const buildReqs = platform === "darwin" ? CI_PART_EVIDENCE.build.darwin
    : platform === "linux" ? CI_PART_EVIDENCE.build.linux
    : null;
  return {
    typecheck: partEvidenceSatisfied(CI_PART_EVIDENCE.typecheck, expected, jobs, { sha, runId }),
    build: buildReqs !== null && partEvidenceSatisfied(buildReqs, expected, jobs, { sha, runId }),
    units: partEvidenceSatisfied(CI_PART_EVIDENCE.units, expected, jobs, { sha, runId }),
    macos: partEvidenceSatisfied(CI_PART_EVIDENCE.macos, expected, jobs, { sha, runId }),
  };
}

export function ciSucceeded(sha, run, jobs, expected, workflowPath = ".github/workflows/ci.yml", requiredEvidence = null) {
  const jobsOk = SHA.test(sha) && run?.head_sha === sha && workflowIs(run.path, workflowPath)
    && ALLOWED_EVENTS.has(run.event) && sameRepo(run) && run.status === "completed" && run.conclusion === "success"
    && expected.length > 0 && new Set(expected).size === expected.length && Array.isArray(jobs) && jobs.length === expected.length
    && expected.every(name => jobs.filter(job => job.name === name && job.head_sha === sha
      && (job.run_id === undefined || run.id === undefined || job.run_id === run.id)
      && job.status === "completed" && job.conclusion === "success").length === 1);
  if (!jobsOk) return false;
  if (requiredEvidence !== null) return partEvidenceSatisfied(requiredEvidence, expected, jobs, { sha, runId: run.id });
  return true;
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

function checkWorkflowOnSha({ sha, workflowFile, workflowPath, exec, workflowText, requiredEvidence = null }) {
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
  if (requiredEvidence !== null && !partEvidenceSatisfied(requiredEvidence, expected, jobs, { sha, runId: run.id })) {
    throw Error(`${workflowFile} run ${run.id} lacks required execution steps on ${sha}`);
  }
  return { passed: true, runId: run.id, jobs, why: `${workflowFile} run ${run.id} passed every job on ${sha}` };
}

/**
 * Verify exact-commit green CI across `ci.yml` (typecheck, build, Linux + macOS units), `journeys.yml` and `journeys-app.yml` (scripted flows,
 * app, and roadmap journeys), and `upgrade-path.yml` (default upgrade sample, never `--full` and never skipped). Every
 * workflow and part fails closed independently on actual job+step execution evidence: anything unknown, missing,
 * skipped, cancelled, red, dirty, or unreadable runs locally.
 *
 * @param {{ full?: boolean, git: (...args: string[]) => string, exec?: (file: string, args: string[], options?: object) => string | Buffer, workflows?: { ci?: () => string, journeys?: () => string, journeysApp?: () => string, upgrade?: () => string }, want?: { ci?: boolean, journeys?: boolean, upgrade?: boolean }, platform?: NodeJS.Platform }} options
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
  const readJourneysApp = workflows.journeysApp ?? (() => readFileSync(".github/workflows/journeys-app.yml", "utf8"));
  const readUpgrade = workflows.upgrade ?? (() => readFileSync(".github/workflows/upgrade-path.yml", "utf8"));

  let ci = { ...no("not requested"), covers: { ...EMPTY_COVERAGE } };
  if (want.ci) {
    try {
      const workflowText = readCi();
      const res = checkWorkflowOnSha({ sha, workflowFile: "ci.yml", workflowPath: ".github/workflows/ci.yml", exec, workflowText });
      const covers = ciCoverage(workflowText, res.jobs, platform, { sha, runId: res.runId });
      if (!Object.values(covers).some(Boolean)) {
        throw Error(`ci.yml run ${res.runId} lacks required execution steps on ${sha}`);
      }
      ci = { passed: true, runId: res.runId, why: res.why, covers };
    } catch (error) {
      ci = { passed: false, why: `CI unknown or incomplete: ${error.message}`, covers: { ...EMPTY_COVERAGE } };
    }
  }

  let journeys = no("not requested");
  if (want.journeys) {
    try {
      const workflowText = readJourneys();
      const res = checkWorkflowOnSha({
        sha,
        workflowFile: "journeys.yml",
        workflowPath: ".github/workflows/journeys.yml",
        exec,
        workflowText,
        requiredEvidence: CI_PART_EVIDENCE.journeys,
      });
      const app = checkWorkflowOnSha({
        sha,
        workflowFile: "journeys-app.yml",
        workflowPath: ".github/workflows/journeys-app.yml",
        exec,
        workflowText: readJourneysApp(),
        requiredEvidence: CI_PART_EVIDENCE.journeysApp,
      });
      journeys = { passed: true, runId: res.runId, why: `${res.why}; ${app.why}` };
    } catch (error) {
      journeys = no(`Journeys CI unknown or incomplete: ${error.message}`);
    }
  }

  let upgrade = no("not requested");
  if (want.upgrade) {
    try {
      const workflowText = readUpgrade();
      const res = checkWorkflowOnSha({
        sha,
        workflowFile: "upgrade-path.yml",
        workflowPath: ".github/workflows/upgrade-path.yml",
        exec,
        workflowText,
        requiredEvidence: CI_PART_EVIDENCE.upgrade,
      });
      upgrade = { passed: true, runId: res.runId, why: res.why };
    } catch (error) {
      upgrade = no(`Upgrade-path CI unknown or incomplete: ${error.message}`);
    }
  }

  return { sha, ci, journeys, upgrade };
}
