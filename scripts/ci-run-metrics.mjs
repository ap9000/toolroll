#!/usr/bin/env node
/** Read-only GitHub Actions measurement after CI finishes. This runs on
 * default-branch code, never the PR checkout or its artifacts. Job duration
 * measures execution, while job-start delay includes dependencies and queue.
 * GitHub does not expose the separate eligible-for-runner time here. */
import { appendFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { replay } from "./ci-shadow.mjs";
import { resolve } from "node:path";

const at = value => typeof value === "string" ? Date.parse(value) : NaN;
const diff = (a, b) => Number.isFinite(at(a)) && Number.isFinite(at(b)) && at(b) >= at(a) ? Math.round((at(b) - at(a)) / 1000) : null;
const id = value => Number.isSafeInteger(value) && value > 0;
const safe = value => String(value ?? "").replace(/[\r\n|<>`]/g, " ").slice(0, 150);
const sum = numbers => numbers.reduce((total, one) => total + (one ?? 0), 0);
const p = (sorted, fraction) => sorted.length ? sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)] : null;

// Measure the later finish, including runner wait and setup. An incomplete
// pair is never a quick success. Only first-pass green runs enter the trend.
export function typecheckSeconds(run, jobs) {
  if (run.run_attempt !== 1 || run.conclusion !== "success") return null;
  const finishes = [];
  for (const project of ["tsconfig.json", "tsconfig.browser.json"]) {
    const matches = jobs.filter(job => job.name === "Typecheck · " + project);
    const job = matches[0];
    if (matches.length !== 1 || job.run_id !== run.id || job.run_attempt !== 1 || job.head_sha !== run.head_sha
        || job.conclusion !== "success" || job.status !== "completed") return null;
    const seconds = diff(run.created_at, job.completed_at);
    if (seconds === null) return null;
    finishes.push(seconds);
  }
  return Math.max(...finishes);
}

/** Summarize only the requested CI run and exactly the requested attempt. */
export function runMetrics(run, jobs, history, { repository, runId, attempt }) {
  if (run?.id !== runId || run.run_attempt !== attempt || run.repository?.full_name !== repository
    || run.event !== "pull_request" || run.path !== ".github/workflows/ci.yml" || run.status !== "completed"
    || !Array.isArray(jobs) || !Array.isArray(history)) throw new Error("CI run or attempt changed");
  if (jobs.some(job => job.run_id !== runId || job.run_attempt !== attempt)) throw new Error("job belongs to another CI attempt");
  const rows = jobs.map(job => ({
    name: safe(job.name), conclusion: safe(job.conclusion), labels: Array.isArray(job.labels) ? job.labels.map(safe) : [],
    startDelaySeconds: diff(run.created_at, job.started_at),
    jobWaitSeconds: diff(job.created_at, job.started_at),
    executionSeconds: diff(job.started_at, job.completed_at),
    steps: (Array.isArray(job.steps) ? job.steps : []).map(step => ({
      name: safe(step.name), conclusion: safe(step.conclusion), seconds: diff(step.started_at, step.completed_at),
    })),
  })).sort((a, b) => (b.executionSeconds ?? -1) - (a.executionSeconds ?? -1));
  const sample = history.filter(one => one.path === run.path && one.repository?.full_name === repository
      && one.event === "pull_request" && one.status === "completed" && ["success", "failure", "timed_out"].includes(one.conclusion)
      && id(one.run_attempt)).sort((a, b) => b.id - a.id).slice(0, 30);
  const greenWithoutRerun = sample.filter(one => one.conclusion === "success" && one.run_attempt === 1);
  const duration = greenWithoutRerun.map(one => diff(one.created_at, one.updated_at)).filter(one => one !== null).sort((a, b) => a - b);
  return {
    typecheckSeconds: typecheckSeconds(run, jobs),
    runId, attempt, sha: run.head_sha, conclusion: run.conclusion,
    attemptExecutionSeconds: diff(run.run_started_at, run.updated_at),
    observedRunSeconds: diff(run.created_at, run.updated_at),
    jobExecutionSeconds: sum(rows.map(row => row.executionSeconds)),
    // A Mac join runs on Linux; classify compute from the actual runner label.
    macExecutionSeconds: sum(rows.filter(row => row.labels.some(label => /^macos(?:-|$)/i.test(label))).map(row => row.executionSeconds)),
    jobs: rows,
    sample: { total: sample.length, greenWithoutRerun: greenWithoutRerun.length,
      p50FirstPassSeconds: p(duration, 0.5), p95FirstPassSeconds: p(duration, 0.95) },
  };
}

export function renderMetrics(m) {
  const v = n => n === null ? "n/a" : String(n);
  return [
    "## CI run measurement", "",
    ...(m.shadow ? [m.shadow.mode === "subset"
      ? "Shadow replay · Linux unit tests only. " + m.shadow.first.length + "/" + m.shadow.inventory +
        " files first (" + m.shadow.candidates.length + " reachable), estimated " + m.shadow.estimatedWorkerWallSeconds + " s on three workers before setup. No checks changed. See ci-metrics.json."
      : m.shadow.mode === "unavailable" ? "⚠ Shadow replay unavailable. Check the comparison API and graph inputs."
      : "Shadow replay · full suite (" + m.shadow.reason + ").", ""] : []),
    "Commit: `" + safe(m.sha) + "`. Attempt " + m.attempt + ": " + safe(m.conclusion) + ".",
    "Elapsed from first creation: " + v(m.observedRunSeconds) + " s; current attempt execution: " + v(m.attemptExecutionSeconds) + " s.",
    "Both typechecks from run creation (first-pass green): " + v(m.typecheckSeconds) + " s.",
    ...(m.types ? ["Typechecks in recent first-pass green runs: " + m.types.count + "/" + m.types.eligible +
      " complete pairs, p50 " + v(m.types.p50) + " s (target <30), p95 " + v(m.types.p95) + " s (target <60)."] : []),
    "Summed job execution: " + m.jobExecutionSeconds + " s; labeled Mac execution: " + m.macExecutionSeconds + " s (this attempt only).",
    "Recent completed PR CI runs (mixed change types): " + m.sample.greenWithoutRerun + "/" + m.sample.total + " green without rerun; first-pass p50 " + v(m.sample.p50FirstPassSeconds) + " s, p95 " + v(m.sample.p95FirstPassSeconds) + " s.",
    "Start delay includes prerequisites and runner wait; it is not exclusively runner queue time. Job wait is reported only when GitHub supplies job creation time. Skipped jobs can have no timing. Run samples include only CI, not all other release workflows.", "",
    "| Job | Verdict | From run start (s) | Job wait (s) | Execution (s) | Slowest step |", "|---|---|---:|---:|---:|---|",
    ...m.jobs.map(row => {
      const slow = [...row.steps].sort((a, b) => (b.seconds ?? -1) - (a.seconds ?? -1))[0];
      return "| " + row.name + " | " + row.conclusion + " | " + v(row.startDelaySeconds) + " | " + v(row.jobWaitSeconds) + " | " + v(row.executionSeconds) + " | " + (slow ? slow.name + " (" + v(slow.seconds) + " s)" : "n/a") + " |";
    }), "",
  ].join("\n");
}

const github = (repository, token) => async path => {
  const response = await fetch("https://api.github.com/repos/" + repository + path, {
    headers: { authorization: "Bearer " + token, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
    redirect: "error", signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error("GitHub Actions API returned " + response.status);
  return response.json();
};

/** Read one finished attempt through `api` (a repository path in, its JSON out). */
export async function measureAttempt({ repository, runId, attempt }, api) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !id(runId) || !id(attempt)) throw new Error("invalid CI metrics request");
  // /runs/<id> always describes the latest attempt, so a rerun started right after this one ended replaces its verdict
  // and times there. Only the first creation time comes from it: the attempt's own record has the attempt's creation time.
  const latest = await api("/actions/runs/" + runId);
  const run = { ...await api("/actions/runs/" + runId + "/attempts/" + attempt), created_at: latest.created_at };
  if (!id(run.workflow_id)) throw new Error("missing CI workflow id");
  const jobs = [];
  for (let page = 1; page <= 10; page++) {
    const result = await api("/actions/runs/" + runId + "/attempts/" + attempt + "/jobs?per_page=100&page=" + page);
    if (!Array.isArray(result.jobs)) throw new Error("missing jobs");
    jobs.push(...result.jobs);
    if (jobs.length >= result.total_count) break;
    if (result.jobs.length === 0 || page === 10) throw new Error("incomplete job inventory");
  }
  const recent = await api("/actions/workflows/" + run.workflow_id + "/runs?event=pull_request&status=completed&per_page=100");
  const metrics = runMetrics(run, jobs, recent.workflow_runs, { repository, runId, attempt });
  const sample = recent.workflow_runs.filter(one => one.path === run.path && one.repository?.full_name === repository
    && one.event === "pull_request" && one.status === "completed" && one.conclusion === "success" && one.run_attempt === 1
    && id(one.id) && one.id <= runId).sort((a, b) => b.id - a.id).slice(0, 30);
  const durations = [];
  for (const one of sample) {
    const page = one.id === runId ? { jobs, total_count: jobs.length }
      : await api("/actions/runs/" + one.id + "/attempts/1/jobs?per_page=100&page=1");
    if (!Array.isArray(page.jobs) || page.jobs.length !== page.total_count) throw new Error("incomplete typecheck sample");
    const seconds = typecheckSeconds(one, page.jobs);
    if (seconds !== null) durations.push(seconds);
  }
  durations.sort((a, b) => a - b);
  const shadow = await replay(run, process.env.GITHUB_SHA, api);
  return { ...metrics, shadow, types: { count: durations.length, eligible: sample.length, p50: p(durations, 0.5), p95: p(durations, 0.95) } };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [repository, run, attempt, output] = process.argv.slice(2);
  try {
    if (!process.env.GITHUB_TOKEN) throw new Error("missing GitHub token");
    const metrics = await measureAttempt({ repository, runId: Number(run), attempt: Number(attempt) }, github(repository, process.env.GITHUB_TOKEN));
    const summary = renderMetrics(metrics);
    if (metrics.types.p50 >= 30 || metrics.types.p95 >= 60) {
      console.log("::warning::Typecheck feedback exceeded its 30s median or 60s p95 budget. See CI metrics.");
    }
    if (metrics.attempt === 1 && metrics.conclusion === "success" && metrics.typecheckSeconds === null) {
      console.log("::warning::Missing or ambiguous typecheck timing for this green run.");
    }
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
    else if (process.env.GITHUB_ACTIONS !== "true") process.stdout.write(summary + "\n");
    else throw new Error("missing GitHub step summary");
    if (output) writeFileSync(output, JSON.stringify(metrics, null, 2) + "\n");
  } catch (error) {
    console.error("CI metrics unavailable:", (error instanceof Error ? error.message : String(error)).replace(/[\r\n]/g, " "));
    process.exitCode = 1;
  }
}
