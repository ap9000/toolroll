#!/usr/bin/env node
/**
 * Independent proof that a commit on main was tested before it merged (docs/plans/test-matrix.md): publish.yml runs it
 * on a release tag before npm publication, and main-push.yml on each push to main before it skips the full CI run.
 *
 *   node scripts/release-verify.mjs verify --repo <owner/name> --sha <commit> --required <JSON {check name: workflow file}>
 *
 * The commit stands only when, read from GitHub's API with the workflow's own read-only GITHUB_TOKEN:
 * - it is the squash merge (one parent) of exactly one merged pull request into main, by GitHub's merge_commit_sha;
 * - that pull request's head commit has the same tree;
 * - for each workflow named in `required`, the newest run GitHub Actions made on that head commit, for that pull
 *   request's branch in this repository, from its pull request (event pull_request), is complete, and in its latest
 *   attempt every check the list
 *   names for that workflow is exactly one job that concluded `success` (skipped is not success).
 * Anything missing, unreadable, ambiguous or different is no proof. The list in each workflow file must equal
 * src/release.ts REQUIRED_PR_CHECKS (src/ci-workflow.test.ts holds them equal). This proves what GitHub recorded; it
 * relies on main's branch protection requiring every one of those checks, which `toolroll release` refuses to merge
 * without.
 */

const SHA = /^[0-9a-f]{40}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** The events whose runs may prove each workflow's checks. */
export const PROOF_EVENTS = {
  ".github/workflows/ci.yml": ["pull_request"],
  ".github/workflows/journeys.yml": ["pull_request"],
};
const workflowIs = (path, file) => {
  if (typeof path !== "string") return false;
  if (path === file) return true;
  // Same rule as release.ts: ci.yml@evil.yml (also with @ref appended) is another workflow, not ci.yml's ref.
  const ref = path.startsWith(`${file}@`) ? path.slice(file.length + 1) : "";
  return /^[A-Za-z0-9._+/-]+$/.test(ref) && !/\.ya?ml$/i.test(ref);
};
const mergedPulls = (pulls, repo, sha) => (Array.isArray(pulls) ? pulls : []).filter(pr => pr?.merged_at != null && pr?.merge_commit_sha === sha && pr?.base?.ref === "main" && pr?.base?.repo?.full_name === repo);
/**
 * GitHub empties a run's pull_requests once its pull request has merged and the branch is gone, so an empty binding stands
 * only when the branch has had exactly one pull request in this repository, ever: `number`, into main. A pull_request run
 * on that branch, from this repository, can then only be that pull request's.
 */
const onlyPullFrom = (branchPulls, number, { repo, branch }) => Array.isArray(branchPulls) && branchPulls.length === 1
  && branchPulls[0]?.number === number && branchPulls[0]?.base?.ref === "main" && branchPulls[0]?.base?.repo?.full_name === repo
  && branchPulls[0]?.head?.ref === branch && branchPulls[0]?.head?.repo?.full_name === repo;
const timestamp = value => typeof value === "string" ? Date.parse(value) : NaN;

/** The `required` list, checked: a non-empty object of distinct check names, each mapped to a workflow PROOF_EVENTS knows. */
export function parseRequired(text) {
  let parsed;
  try { parsed = JSON.parse(text); } catch { return null; }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const entries = Object.entries(parsed);
  if (entries.length === 0 || entries.some(([name, file]) => name.trim() === "" || typeof file !== "string" || !Object.hasOwn(PROOF_EVENTS, file))) return null;
  return parsed;
}

/** The run that may prove `file`'s checks on `head`: the newest GitHub Actions made of that workflow, on that commit, for
 * that branch of this repository, from an event the workflow may prove with. Undefined when there is none. */
export function provingRun(runs, file, { repo, head, branch }) {
  const events = PROOF_EVENTS[file] ?? [];
  return (Array.isArray(runs) ? runs : []).filter(run => workflowIs(run?.path, file) && run?.head_sha === head && run?.head_branch === branch && events.includes(run?.event)
    && run?.repository?.full_name === repo && run?.head_repository?.full_name === repo && Number.isSafeInteger(run?.id) && run.id > 0)
    .sort((a, b) => b.id - a.id)[0];
}

/**
 * Why `sha` isn't proven, or null when it is. Every input is GitHub's own answer: `commit` and `headCommit` from
 * git/commits, `pulls` from commits/{sha}/pulls, `runs` from actions/runs?head_sha (with its total_count), `jobs` maps a
 * run id to its latest attempt's jobs, `branchPulls` from pulls?state=all&head={owner}:{branch}.
 */
export function proofProblem({ repo, sha, required, commit, pulls, headCommit, runs, runsTotal, jobs, branchPulls }) {
  if (!REPO.test(repo ?? "") || !SHA.test(sha ?? "")) return "no repository or commit to prove";
  if (parseRequired(JSON.stringify(required)) === null) return "no list of required checks";
  if (commit?.sha !== sha || !SHA.test(commit?.tree?.sha ?? "")) return `GitHub doesn't describe ${sha.slice(0, 7)}`;
  if (!Array.isArray(commit.parents) || commit.parents.length !== 1) return `${sha.slice(0, 7)} isn't a squash merge (it has ${Array.isArray(commit.parents) ? commit.parents.length : "no"} parents)`;
  const merged = mergedPulls(pulls, repo, sha);
  if (merged.length !== 1) return `${sha.slice(0, 7)} is the merge of ${merged.length === 0 ? "no" : merged.length} merged pull request${merged.length === 1 ? "" : "s"} into main`;
  const pr = merged[0], head = pr.head?.sha, branch = pr.head?.ref;
  const mergedAt = timestamp(pr.merged_at);
  if (!Number.isSafeInteger(pr.number) || pr.number < 1 || !Number.isFinite(mergedAt)) return "no pull request number or merge time";
  if (!SHA.test(head ?? "") || typeof branch !== "string" || branch === "" || pr.head?.repo?.full_name !== repo) return `pull request #${pr.number} has no head commit in ${repo}`;
  if (headCommit?.sha !== head || typeof headCommit?.tree?.sha !== "string") return `GitHub doesn't describe pull request #${pr.number}'s head ${head.slice(0, 7)}`;
  if (headCommit.tree.sha !== commit.tree.sha) return `${sha.slice(0, 7)}'s tree isn't pull request #${pr.number}'s head tree (${head.slice(0, 7)})`;
  if (!Array.isArray(runs) || !Number.isSafeInteger(runsTotal) || runsTotal !== runs.length
    || runs.some(run => !Number.isSafeInteger(run?.id) || run.id < 1 || run.head_sha !== head)
    || new Set(runs.map(run => run.id)).size !== runs.length) return `GitHub's workflow runs on ${head.slice(0, 7)} can't be read whole`;
  const byWorkflow = new Map();
  for (const [name, file] of Object.entries(required)) byWorkflow.set(file, [...(byWorkflow.get(file) ?? []), name]);
  for (const [file, names] of byWorkflow) {
    const events = PROOF_EVENTS[file];
    if (events === undefined) return `no proof rule for ${file}`;
    const newest = provingRun(runs, file, { repo, head, branch });
    if (newest === undefined) return `no ${file} run on pull request #${pr.number}'s head ${head.slice(0, 7)}`;
    // Select the newest run first: an invalid binding on it must not resurrect an older green run.
    const bound = newest.pull_requests;
    if (!Array.isArray(bound) || !(bound.length === 0 ? onlyPullFrom(branchPulls, pr.number, { repo, branch }) : bound.length === 1 && bound[0]?.number === pr.number
      && bound[0]?.base?.ref === "main" && bound[0]?.base?.repo?.url === `https://api.github.com/repos/${repo}`
      && bound[0]?.head?.sha === head && bound[0]?.head?.ref === branch && bound[0]?.head?.repo?.url === `https://api.github.com/repos/${repo}`)) return `${file} run ${newest.id}: invalid pull request binding`;
    if (!Number.isSafeInteger(newest.run_attempt) || newest.run_attempt < 1) return `${file} run ${newest.id}: no latest attempt`;
    if (newest.status !== "completed") return `${file} run ${newest.id} on ${head.slice(0, 7)} hasn't finished`;
    const ran = jobs?.get?.(newest.id);
    if (!Array.isArray(ran)) return `${file} run ${newest.id}'s jobs can't be read`;
    for (const name of names) {
      const named = ran.filter(job => job?.name === name);
      if (named.length !== 1) return `${name}: ${named.length === 0 ? "no" : named.length} job${named.length === 1 ? "" : "s"} of that name in ${file} run ${newest.id}`;
      const job = named[0];
      if (job.head_sha !== head || job.run_id !== newest.id) return `${name}: its job isn't on ${head.slice(0, 7)} in run ${newest.id}`;
      if (job.status !== "completed" || job.conclusion !== "success") return `${name}: ${job.status !== "completed" ? String(job.status) : String(job.conclusion)} in ${file} run ${newest.id}${job.conclusion === "skipped" ? " (a skipped job is not a tested one)" : ""}`;
      if (!Number.isFinite(timestamp(job.completed_at)) || timestamp(job.completed_at) > mergedAt) return `${name}: not proven passed before pull request #${pr.number} merged`;
    }
  }
  return null;
}

const flag = (args, name) => { const at = args.indexOf(`--${name}`); return at === -1 ? undefined : args[at + 1]; };

/** One GitHub API read, with the workflow's token sent to GitHub's API alone. */
export async function fetchGitHubApi(path) {
  const token = process.env.GITHUB_TOKEN;
  if (typeof token !== "string" || token === "") throw new Error("no GITHUB_TOKEN");
  const response = await fetch(`https://api.github.com/${path}`, {
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" }, redirect: "error",
  });
  if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${path.replace(/\?.*/, "")}`);
  return response.json();
}

/** Read every page, refusing truncation, duplicate rows and changing totals. Never follow a response-supplied URL. */
export async function fetchGitHubPages(api, path, key, identity, { maxPages = 100, limitMessage = "pagination limit; no complete proof" } = {}) {
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) throw new Error(`${path}: invalid pagination limit`);
  const all = [], seen = new Set();
  let total;
  for (let page = 1; page <= maxPages; page++) {
    const body = await api(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    const rows = key === undefined ? body : body?.[key];
    if (!Array.isArray(rows) || rows.length > 100) throw new Error(`${path}: unreadable page`);
    if (key !== undefined) {
      if (!Number.isSafeInteger(body.total_count) || body.total_count < 0 || (total !== undefined && total !== body.total_count)) throw new Error(`${path}: unreadable or changing total`);
      total = body.total_count;
    }
    for (const row of rows) {
      if (row === null || typeof row !== "object") throw new Error(`${path}: unreadable row`);
      if (identity !== undefined) {
        const id = row[identity];
        if (!Number.isSafeInteger(id) || id < 1 || seen.has(id)) throw new Error(`${path}: missing or duplicate ${identity}`);
        seen.add(id);
      }
      all.push(row);
    }
    if (total !== undefined && all.length > total) throw new Error(`${path}: too many rows`);
    if (rows.length < 100 || all.length === total) {
      if (total !== undefined && all.length !== total) throw new Error(`${path}: incomplete list`);
      return all;
    }
  }
  throw new Error(`${path}: ${limitMessage}`);
}

/** The current remote tag, peeled without trusting a checkout's cached refs (including annotated tags). */
export async function verifyTag(repo, sha, tag, api = fetchGitHubApi) {
  if (typeof tag !== "string" || !/^v[0-9A-Za-z][0-9A-Za-z.+_-]*$/.test(tag)) throw new Error("--tag must name a version tag");
  const ref = await api(`repos/${repo}/git/ref/tags/${encodeURIComponent(tag)}`);
  if (ref?.ref !== `refs/tags/${tag}`) throw new Error("GitHub didn't describe the exact tag");
  let object = ref.object;
  const seen = new Set();
  while (object?.type === "tag") {
    if (!SHA.test(object.sha ?? "") || seen.has(object.sha) || seen.size >= 8) throw new Error("unreadable tag chain");
    seen.add(object.sha);
    const peeled = await api(`repos/${repo}/git/tags/${object.sha}`);
    if (peeled?.sha !== object.sha) throw new Error("GitHub described another tag object");
    object = peeled.object;
  }
  if (object?.type !== "commit" || object.sha !== sha) throw new Error(`${tag} no longer names the proven commit ${sha}`);
}

/**
 * The whole proof, as publish.yml runs it: every read below, then proofProblem. `api(path)` is one GitHub API read that
 * answers parsed JSON or throws (publish.yml: fetch with the workflow's token; `toolroll release`: the plane's signed-in
 * gh, its own reader). Resolves `{ ok: true, pr, head, branch, tree }` or `{ ok: false, why }`; never trusts a checkout.
 */
export async function proveRelease({ repo, sha, required }, api = fetchGitHubApi) {
  try {
    if (!REPO.test(repo ?? "") || !SHA.test(sha ?? "")) throw new Error("--repo owner/name and --sha <40 hex> are required");
    if (parseRequired(JSON.stringify(required ?? null)) === null) throw new Error("--required must map each check name to a workflow this proof knows");
    const commit = await api(`repos/${repo}/git/commits/${sha}`);
    const pulls = await fetchGitHubPages(api, `repos/${repo}/commits/${sha}/pulls`, undefined, "number");
    const merged = mergedPulls(pulls, repo, sha);
    if (merged.length !== 1) throw new Error(`expected exactly one merged pull request into main, found ${merged.length}`);
    const pr = merged[0];
    const head = pr?.head?.sha;
    const headCommit = SHA.test(head ?? "") ? await api(`repos/${repo}/git/commits/${head}`) : null;
    if (!SHA.test(head ?? "") || !Number.isSafeInteger(pr.number) || pr.number < 1) throw new Error("no pull request head or number");
    // One parent alone also describes the last commit of a multi-commit rebase. A squash adds exactly one commit,
    // whose parent was already in the tested head's history (the release coordinator requires an up-to-date head).
    const comparison = await api(`repos/${repo}/compare/${head}...${sha}`);
    if (comparison?.base_commit?.sha !== head || comparison?.ahead_by !== 1
      || !SHA.test(commit?.parents?.[0]?.sha ?? "") || comparison?.merge_base_commit?.sha !== commit.parents[0].sha
      || !Array.isArray(comparison.commits) || comparison.commits.length !== 1 || comparison.commits[0]?.sha !== sha) throw new Error("not a single squash commit on the tested head's ancestry");
    const owner = repo.split("/")[0];
    const branchPulls = await fetchGitHubPages(api, `repos/${repo}/pulls?state=all&head=${encodeURIComponent(`${owner}:${pr?.head?.ref ?? ""}`)}`, undefined, "number");
    const runsPath = `repos/${repo}/actions/runs?head_sha=${head}`;
    const runs = await fetchGitHubPages(api, runsPath, "workflow_runs", "id");
    const jobs = new Map();
    for (const file of new Set(Object.values(required))) {
      const newest = provingRun(runs, file, { repo, head, branch: pr?.head?.ref });
      if (newest === undefined || !Number.isSafeInteger(newest.run_attempt) || newest.run_attempt < 1) continue;
      jobs.set(newest.id, await fetchGitHubPages(api, `repos/${repo}/actions/runs/${newest.id}/attempts/${newest.run_attempt}/jobs`, "jobs", "id"));
    }
    // GitHub's run PR metadata changes on retargeting. As in readCheckRuns, refuse a PR that ever changed base.
    const timeline = await fetchGitHubPages(api, `repos/${repo}/issues/${pr.number}/timeline`);
    if (timeline.some(event => typeof event.event !== "string" || event.event === "base_ref_changed")) throw new Error("pull request base changed or its timeline is unreadable");
    // The attempt may have changed while we paged through its jobs. Do not combine the old attempt with a new run.
    const fresh = await fetchGitHubPages(api, runsPath, "workflow_runs", "id");
    for (const file of new Set(Object.values(required))) {
      const before = provingRun(runs, file, { repo, head, branch: pr.head.ref });
      const after = provingRun(fresh, file, { repo, head, branch: pr.head.ref });
      if (before?.id !== after?.id || before?.run_attempt !== after?.run_attempt || before?.status !== after?.status) throw new Error(`${file}: newest run or attempt changed during proof`);
    }
    const problem = proofProblem({ repo, sha, required, commit, pulls, headCommit, runs: fresh, runsTotal: fresh.length, jobs, branchPulls });
    if (problem !== null) return { ok: false, why: problem };
    return { ok: true, pr: pr.number, head, branch: pr.head.ref, tree: commit.tree.sha };
  } catch (error) { return { ok: false, why: String(error?.message ?? error) }; }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (command !== "verify" && command !== "tag") { console.error("usage: release-verify.mjs verify|tag --repo <owner/name> --sha <commit> [--required <JSON>] [--tag <version>]"); process.exit(2); }
    const repo = flag(args, "repo") ?? "", sha = flag(args, "sha") ?? "", required = parseRequired(flag(args, "required") ?? "");
    if (!REPO.test(repo) || !SHA.test(sha)) throw new Error("--repo owner/name and --sha <40 hex> are required");
    if (command === "tag") {
      await verifyTag(repo, sha, flag(args, "tag"));
      console.log(`The remote tag still names ${sha}.`);
      process.exit(0);
    }
    if (required === null) throw new Error("--required must map each check name to a workflow this proof knows");
    const proven = await proveRelease({ repo, sha, required });
    if (!proven.ok) { console.error(`Not proven: ${proven.why}.`); process.exit(1); }
    if (args.includes("--tag")) await verifyTag(repo, sha, flag(args, "tag"));
    console.log(`${sha} is pull request #${proven.pr}'s head tree (${proven.head}), and every one of its ${Object.keys(required).length} required checks passed there.`);
  } catch (error) { console.error(`Not proven: ${String(error?.message ?? error)}.`); process.exit(1); }
}
