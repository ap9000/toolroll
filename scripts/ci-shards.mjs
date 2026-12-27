#!/usr/bin/env node
/**
 * CI's unit suite in shards (docs/plans/pipeline-speed.md, part A). Each "node N · shard i/K" job runs
 * `vitest run --shard=i/K` and uploads Vitest's own JSON report, written by that step outside the checkout; the
 * required "node N · ubuntu-latest" job then fails unless every shard of its Node version passed and, together, they
 * ran every test file the include policy below finds in the tested commit: none missing, none run twice, none from
 * elsewhere, every report's counts consistent and tests actually executed.
 *
 *   node <trusted copy>/scripts/ci-shards.mjs verify <shards-folder> --root <candidate checkout> --base <trusted checkout>
 *     --sha <sha> --node <n> --shards <K> [--native linux|darwin] [--lane all|macos|macos-pr --linux-reports <folder> --linux-shards <K>]
 *
 * `--lane macos` (docs/plans/ci-speed.md): the macOS shards ran the macOS lane, not the whole suite (`--lane all`, as the
 * nightly runs it, is the whole suite) — every file
 * LANES.macos selects in the tested commit (laneFiles), which Linux also runs with everything else. The selection is
 * this trusted copy's policy over the candidate's tree, so a candidate can't shrink what its macOS shards owe. With a
 * lane, `--linux-reports` names the same run's Linux shard reports: every file Linux skipped any test of must be one the
 * macOS shards ran (linuxSkipsProblem), so a native test the lane's words miss fails the join instead of running nowhere.
 *
 * `--lane macos-pr` requires every surviving file selected in the candidate or the base. The trusted planner
 * writes this union for the isolated test runner. The join recomputes it and refuses to lose a surviving
 * base test on the next pull request, even if this run covered it through the base alone.
 *
 * `--native <platform>` (docs/plans/test-matrix.md): the shards ran with TOOLROLL_REQUIRE_NATIVE=<platform>, so that
 * platform's native fence attacks run or fail. The skip policy agrees: a file whose base copy can skip only through a
 * native probe of that platform (NATIVE_PROBES) may not report a skipped test at all.
 *
 * Trust (Codex review round 1, finding 1): the join never runs the candidate's code. It runs THIS file as the trusted
 * base revision has it (the pull request's base, or main itself on a push; ci.yml checks it out apart) and only reads
 * the candidate's files, Git renames and the shards' reports. The file inventory policy (INCLUDE) and the skip
 * policy live here, on the trusted side; the skip policy reads the base revision's copy of each test file. What stays
 * trusted is the candidate's test code and test configuration, which run in the shard jobs and could rewrite a report
 * before it is uploaded (AGENTS.md: coverage trusts test code; report provenance is not authenticated). A missing,
 * unreadable, malformed or inconsistent report is a failure, never a pass.
 */
import { appendFileSync, existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { parseNameStatus } from "./ci-scope.mjs";
import { headOf, readGit } from "./deploy-git.mjs";

const SHA = /^[0-9a-f]{40}$/;
/** The unit suite's test files: vitest.config.ts `include` (src/ci-shards.test.ts holds the two equal). Vitest's own
 * default exclusions (node_modules, .git) apply. */
export const INCLUDE = ["src/**/*.test.ts", "test/attacks/**/*.test.ts"];
/** A construct that can skip a test (or leave one to do): `.skip`, `.skipIf`, `.runIf`, `.todo`, `ctx.skip(…)`, a `skip:` option, and the
 * attack harness's `needs(ctx, probe)`. */
const SKIP_CONSTRUCT = /\.(skip|skipIf|runIf|todo)\b|\bskip\(|\bskip\s*:|\bneeds\(/;
/**
 * The attack harness's native probes each platform requires (test/attacks/harness.ts needs(): with
 * TOOLROLL_REQUIRE_NATIVE set, an unavailable probe of that platform fails the test instead of skipping it). On that
 * platform these calls give a file no permission to skip: Seatbelt and the OS fence on macOS, the OS fence (bubblewrap)
 * on Linux. Seatbelt on Linux is "not macOS", a skip it may still take. Hosted runners can run all of them (the macOS and
 * Linux shards' reports on 0.9.79 skip none), so no file is exempt; an exemption would be named here and reviewed.
 */
export const NATIVE_PROBES = {
  darwin: /\bneeds\(\s*ctx\s*,\s*(?:seatbelt|osFence)\(\)\s*\)/g,
  linux: /\bneeds\(\s*ctx\s*,\s*osFence\(\)\s*\)/g,
};
// The verifier runs before npm install. Scan without importing a parser from the candidate.
// Keep OS literals but ignore comments, prose and quoted source used as fixture data.
const trivia = /\/\/[^\n\r]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n\r])*"|'(?:\\.|[^'\\\n\r])*'|`(?:\\.|[^`\\])*`/g;
const host = String.raw`\b(?:process\s*\.\s*platform|(?:os\s*\.\s*)?platform\s*\(\s*\))`;
const system = '"(?:darwin|linux)"';
const comparison = String.raw`\s*[!=]==?\s*`;
const hostBranch = new RegExp(host + comparison + system + "|" + system + comparison + host);
// A context can have any name or be an expression. Selection grants no permission to skip.
const nativeAttack = /\bneeds\s*\([^;]*?,\s*(?:osFence|seatbelt)\s*\(\s*\)\s*\)/;
// liveUse probes working directories through the host process table.
const capability = /\bliveUse\s*\(|\b(?:\w+Available|caseInsensitive|caseSensitive)\s*\(\s*\)|\bneeds\s*\(\s*ctx\b|\b(?:NO_OS_FENCE|FENCED|INSIDE_FENCE)\b/;
// Exempt only these complete skip conditions. A compound condition might still skip Linux.
const conditional = /\b(?:test|it|describe)\s*\([^;()]*\{[^{}]*\bskip\s*:|\bskip\s*\(/;
const runIf = /\.\s*runIf\s*\((?!\s*process\.platform\s*!==\s*"win32"\s*\))/;
const skipIf = /\.\s*skipIf\s*\((?!\s*(?:process\.platform\s*===\s*"win32"|SOCKETS_TOO_DEEP|lan\s*===\s*undefined)\s*\))/;

function maskTrivia(token) {
  if (/^["'`](?:darwin|linux|win32)["'`]$/.test(token)) return '"' + token.slice(1, -1) + '"';
  // Interpolated expressions run on the host even when the rest of the template is fixture data.
  if (token.startsWith("`")) return token.match(/\$\{[^}]*\}/g)?.join(" ").replace(trivia, maskTrivia) ?? " ";
  return " ";
}

function macPrEvidence(source) {
  if (nativeAttack.test(source)) return true;
  const code = source.replace(trivia, maskTrivia);
  return hostBranch.test(code) || capability.test(code) || conditional.test(code) || runIf.test(code) || skipIf.test(code);
}

/**
 * The test lanes a shard set may run instead of the whole inventory (docs/plans/ci-speed.md, item 3). `macos`: what
 * can behave differently on a Mac — the fences and Seatbelt, launchd, TCC and the keychain, path handling, git on a Mac,
 * linking and installing, containment — plus a smoke set; Linux runs every file. A file is in when its path matches
 * `paths`, it is listed in `smoke`, its text names something platform-specific (`markers`), or it can skip or narrow a
 * test by what the machine has (`probes`): a new test that touches macOS-only code is in the lane without anyone
 * listing it. vitest.config.ts runs exactly laneFiles() under
 * TOOLROLL_TEST_LANE (src/ci-shards.test.ts holds the two equal and names the files that must stay in).
 */
export const LANES = {
  macos: {
    paths: [
      // The attack suite's fences, checkouts, pools, git views and flows (its release-policy attacks are platform-free).
      /^test\/attacks\/(?!release-|auto-approve-|nightly-)[^/]+\.test\.ts$/,
      /^src\/[^/]*(fence|sandbox|seatbelt|launchd|daemon|containment|keychain|desktop|install|link|worktree|teardown-git|git-floor|checkout|folder|home|paths|toolroll-update|update-safe)[^/]*\.test\.ts$/,
    ],
    markers: /darwin|process\.platform|seatbelt|sandbox-exec|launchctl|launchd|LaunchAgent|\bTCC\b|tccutil|needs\(\s*ctx\s*,\s*(?:seatbelt|osFence)\(\)|keychain|\/private\/(?:var|tmp)/i,
    // Anything that can skip or narrow a test by what the machine has (Codex review round 1, P1: macosFenceAvailable()
    // gated suites that neither platform ran): a conditional skip, a capability probe, the attack harness's needs(), the
    // platform asked any other way. Linux may skip these; the Mac must run them. The macOS join also checks this from
    // the Linux shards' own reports (linuxSkipsProblem), so a skip these words miss still fails.
    probes: /\.(?:skipIf|runIf)\(|\b\w+Available\(\)|\bneeds\(\s*ctx\b|\bos\.platform\(\)|\bplatform\(\)/,
    smoke: [
      "src/cli.test.ts", "src/cli-fast.test.ts", "src/contracts/cli.test.ts", "src/fake-pid.test.ts", "src/password-freshness.test.ts",
      "src/store.test.ts", "src/serve.console.slow.test.ts", "src/up-processes.test.ts", "src/up-split.slow.test.ts",
    ],
  },
  "macos-pr": {
    smoke: [
      "src/shared-deps-cow.test.ts", // APFS clones and isolation when seeding a cache succeeds
      "src/stop-proof.test.ts", // detached orphan through lsof and BSD ps
      "src/isolated-env.test.ts", // real zsh login and path_helper
      "src/folder-look.test.ts", // exclude mounted volumes from the root listing
      "src/shutdown-proof.test.ts", // surviving process group after shutdown
      "src/pipes-after-exit.test.ts", // background child holding a pipe
      "src/ci-candidate.test.ts", // parse this host's ps user and process listing
      "src/deploy-stop.test.ts", // find live supervisors and orphans with ps
      "src/agent-thread/coding-compat.slow.test.ts", // identify a live service tree during migration
      "src/agent-thread/session.test.ts", // native process start identity
      "src/agent-thread/session.slow.test.ts", // reclaim a detached agent group
      "src/agent-thread/providers.test.ts", // stop live provider groups by identity
      "src/evals.slow.test.ts", // detached group still writing after its leader exits
      "src/release-check-report.slow.test.ts", // ps and surviving groups after SIGKILL
      "src/e2e-scripts.slow.test.ts", // recover a detached console after abrupt exit
      "src/orphan-sweep.test.ts", // locate live working directories and signal detached sleepers
      "src/run-closeout.test.ts", // lsof identifies processes in a checkout
      "src/launch-settings.test.ts", // the private launch file on a Mac file system
      "src/protected-storage.test.ts", // browser and app folders resolved on a Mac file system
      "src/server/direct-chat-http.test.ts", // Direct Chat routes where a Mac serves them
      "src/run-host.test.ts", // native start identity during host adoption
      "src/protected-storage-spawn.test.ts", // inherited output pipe after timeout
      "src/subscription-chat.test.ts", // abort a shell and its descendants
      "src/shell-path.test.ts", // login shell lookup and platform path defaults
      "src/test-home-guard.test.ts", // host tools visible to test workers
      "src/evidence.test.ts", // refuse a real FIFO without blocking
      "src/grant.test.ts", // refuse a FIFO in git includes
      "src/checkout-idle.slow.test.ts", // checkout cleanup after splitting out live process checks
      "src/release-check.slow.test.ts", // release checks after splitting out Mac assertions
      "src/up-authority.slow.test.ts", // platform sign-in opener in test/up-harness.ts
      "src/server/console-folder-hang.test.ts", // console access to /Volumes
      "src/laptop-service.test.ts", // validate launchd argument quoting with macOS plutil
      "src/check-access.test.ts", // real temporary keychain
      "test/attacks/fence-apple-events.test.ts", // Apple Events and TCC under Seatbelt
      "src/run-roots.test.ts", // /private aliases for temporary paths
      "src/link.test.ts", // execute the installed CLI link
      "src/laptop-background.slow.test.ts", // real laptop start and service installation paths
      "src/engine-supervision.test.ts", // live engine, host death and restart
      "src/worktree.slow.test.ts", // checkout occupancy after the group leader exits
      "test/attacks/checkout-git-view-binding.test.ts", // real git checkout and redirected admin links
      "src/up-handoff.slow.test.ts", // real terminal start and platform sign-in opener
      "src/up-split.slow.test.ts", // ps and stopped worker recovery
      "src/up-signoff.slow.test.ts", // supervisor death and surviving children
      "src/watch-heal.slow.test.ts", // adopt a live host by process birth time
      "src/toolroll-update.slow.test.ts", // hand off detached process groups during install
      "src/toolroll-update.recovery.slow.test.ts", // recover live groups on rollback
      "src/restart-certification.test.ts", // recheck a live process across a simulated restart
      "test/attacks/local-owner-plan-retry.test.ts", // Darwin process reuse before retry
      "test/attacks/release-once-review.test.ts", // compare issuer birth time with real ps
      "src/evals.test.ts", // native process identity against ps
      "src/agent-thread/relay.test.ts", // bind the real process group to a relay
      "test/attacks/direct-chat-behavior.test.ts", // reap the provider and its background children
    ],
    evidence: macPrEvidence,
  },
};

/** The files of `lane` among `root`'s inventory, sorted. A file whose text can't be read as a regular file is in (fail
 * closed: the lane then owes it). */
export function laneFiles(root, lane, listed = inventory(root)) {
  const policy = Object.hasOwn(LANES, lane) ? LANES[lane] : null;
  if (policy === null) throw new Error(`no lane ${String(lane)}`);
  return selectFiles(root, policy, listed);
}

/** @param {string[]} listed */
function selectFiles(root, policy, listed) {
  return listed.filter(file => {
    if (policy.paths?.some(re => re.test(file)) || policy.smoke.includes(file)) return true;
    try {
      const at = join(root, file);
      if (!lstatSync(at).isFile()) return true;
      const text = readFileSync(at, "utf8");
      if (policy.evidence) return policy.evidence(text);
      return policy.markers.test(text) || policy.probes.test(text);
    } catch { return true; }
  });
}

// Compare the two checkouts directly, including when the base has advanced past the merge base.
function testRenames(root, base) {
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
  const from = headOf(["-C", base], env);
  const changes = parseNameStatus(readGit(["-C", root], ["diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all",
    "--find-renames", "--name-status", "-z", from, "HEAD", "--"], env));
  if (changes === null) throw new Error("could not read test renames");
  return new Map(changes.filter(change => change.status === "R").map(change => change.paths));
}

function macPrSelection(root, base) {
  if (!lstatSync(base).isDirectory()) throw new Error("missing base checkout");
  const current = inventory(root), present = new Set(current);
  const previous = laneFiles(base, "macos-pr");
  const renames = previous.some(file => !present.has(file)) ? testRenames(root, base) : new Map();
  const surviving = [], deleted = [];
  for (const file of previous) {
    const path = present.has(file) ? file : renames.get(file);
    if (path !== undefined) surviving.push(path);
    else deleted.push(file);
  }
  const policy = LANES["macos-pr"];
  const evidence = new Set(selectFiles(root, { ...policy, smoke: [] }, current));
  const required = new Set([...policy.smoke, ...evidence, ...surviving]);
  return { files: current.filter(file => required.has(file)), surviving, deleted, evidence };
}

export function macPrFiles(root, base) {
  return macPrSelection(root, base).files;
}

// A PR can pin a test in the same change that moves its probe. Read only literal smoke entries,
// never load candidate code or let its list narrow the trusted union due in this run.
function candidateSmoke(root) {
  const dir = join(root, "scripts"), path = join(dir, "ci-shards.mjs");
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() || !lstatSync(path, { throwIfNoEntry: false })?.isFile()) return new Set();
  const block = /^\s*"macos-pr":\s*\{\s*smoke:\s*\[([\s\S]*?)\],\s*evidence:/m.exec(readFileSync(path, "utf8"));
  if (block) {
    const entries = block[1].replace(trivia, token => token.startsWith("/") ? " " : token).replace(/,\s*$/, "");
    try { return new Set(JSON.parse(`[${entries}]`)); } catch { /* require literal paths */ }
  }
  throw new Error("cannot read the macos-pr smoke list in scripts/ci-shards.mjs");
}

function macRetentionProblem(root, { files, surviving, deleted, evidence }) {
  if (deleted.length && process.env.GITHUB_STEP_SUMMARY) {
    const paths = deleted.map(file => "    " + JSON.stringify(file)).join("\n");
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n### Mac tests removed or split without a detected rename\n\n${paths}\n`);
  }
  const smoke = candidateSmoke(root);
  const lost = surviving.filter(file => !files.includes(file) || (!evidence.has(file) && !smoke.has(file)));
  if (!lost.length) return null;
  const restore = lost.some(file => !files.includes(file)) ? " Restore paths outside the test suite as .test.ts files first." : "";
  return `Future Mac runs would miss ${lost.map(file => JSON.stringify(file)).join(", ")}.${restore} Add the test paths to the macos-pr smoke list in scripts/ci-shards.mjs. If main changed since this branch started, update the branch first.`;
}

/** Assertion states that mean a test didn't run. */
const NOT_RUN = new Set(["skipped", "pending", "todo", "disabled"]);

/** Every test file the include policy finds under `root`, relative and sorted. Never follows a symlinked folder. */
export function inventory(root) {
  const found = [];
  const walk = folder => {
    let entries;
    try { entries = readdirSync(join(root, folder), { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const path = `${folder}/${entry.name}`;
      if (entry.isDirectory()) { if (entry.name !== "node_modules" && entry.name !== ".git") walk(path); }
      else if (entry.name.endsWith(".test.ts")) found.push(path);
    }
  };
  for (const pattern of INCLUDE) walk(pattern.slice(0, pattern.indexOf("/**")));
  return found.sort();
}

/**
 * Whether a file may report tests that didn't run: only when the trusted base revision's copy of it can skip one, or
 * the file is new in the candidate (it takes no coverage the base had). A test the base always ran can't start
 * skipping unseen. With `native`, the platform's required native probes don't count as a way to skip.
 */
function skipPermitted(file, base, native) {
  const at = join(base, file);
  if (!existsSync(at)) return true;
  try {
    if (!lstatSync(at).isFile()) return false;
    let text = readFileSync(at, "utf8");
    if (native !== undefined) text = text.replace(NATIVE_PROBES[native], "");
    return SKIP_CONSTRUCT.test(text);
  } catch { return false; }
}

/**
 * One shard's Vitest JSON report, checked: it passed, its counts agree with its own test results, it executed tests,
 * and every file is under `root`. Returns the files it ran (relative) and its counts, or why it can't stand.
 * @param {unknown} report
 * @param {{ root: string, base: string, native?: string | undefined }} where
 */
export function readReport(report, { root, base, native }) {
  const no = problem => ({ ok: false, problem });
  if (report === null || typeof report !== "object" || !Array.isArray(report.testResults)) return no("isn't a Vitest JSON report");
  if (report.success !== true) return no("didn't pass");
  for (const key of ["numFailedTests", "numFailedTestSuites"]) if (report[key] !== 0) return no(`reports ${key} ${String(report[key])}`);
  if (report.numRuntimeErrorTestSuites !== undefined && report.numRuntimeErrorTestSuites !== 0) return no("reports a suite that errored");
  const counts = { total: 0, passed: 0, notRun: 0 };
  const files = [];
  for (const one of report.testResults) {
    const name = typeof one?.name === "string" ? one.name : "";
    const file = relative(root, name).split(sep).join("/");
    if (name === "" || !name.startsWith("/") || file === "" || file.startsWith("../") || file.startsWith("/")) return no(`ran a file outside the checkout (${name.slice(0, 120)})`);
    if (!Array.isArray(one.assertionResults) || one.assertionResults.length === 0) return no(`${file} reports no tests`);
    let passed = 0, notRun = 0;
    for (const test of one.assertionResults) {
      if (test?.status === "passed") passed++;
      else if (NOT_RUN.has(test?.status)) notRun++;
      else return no(`${file} has a test that ${String(test?.status)}`);
    }
    if (!(passed > 0 ? ["passed"] : ["passed", "skipped"]).includes(one.status)) return no(`${file} is ${String(one.status)}`);
    if (notRun > 0 && !skipPermitted(file, base, native)) {
      return no(`${file} skipped ${notRun} test${notRun === 1 ? "" : "s"}, and the base revision's copy of it never skips one${native === undefined ? "" : ` but through a native ${native} probe, which this lane requires`}`);
    }
    counts.total += one.assertionResults.length; counts.passed += passed; counts.notRun += notRun;
    files.push(file);
  }
  if (report.numTotalTests !== counts.total) return no(`says ${String(report.numTotalTests)} tests, its results hold ${counts.total}`);
  if (report.numPassedTests !== counts.passed) return no(`says ${String(report.numPassedTests)} passed, its results hold ${counts.passed}`);
  const said = (report.numPendingTests ?? 0) + (report.numTodoTests ?? 0);
  if (said !== counts.notRun) return no(`says ${String(said)} skipped, its results hold ${counts.notRun}`);
  if (counts.passed === 0) return no("executed no tests");
  return { ok: true, files: files.sort(), tests: counts };
}

/**
 * Why the shards of one Node version don't add up to a passing suite, or null when they do: exactly the shards 1..K,
 * each one report that stands (readReport), and the files they ran together exactly the inventory, each once.
 * `reports` maps a shard index to its parsed report (null when unreadable).
 * @param {Map<number, unknown>} reports
 * @param {string[]} listed
 * @param {{ shards: number, root: string, base: string, native?: string | undefined }} where
 */
export function shardsProblem(reports, listed, { shards, root, base, native }) {
  if (!Number.isSafeInteger(shards) || shards < 1) return "no shard count";
  if (native !== undefined && !Object.hasOwn(NATIVE_PROBES, native)) return `no native policy for ${String(native)}`;
  if (!Array.isArray(listed) || listed.length === 0) return "the include policy finds no test files";
  for (let at = 1; at <= shards; at++) if (!reports.has(at)) return `shard ${at}/${shards} gave no report`;
  for (const at of reports.keys()) if (!Number.isSafeInteger(at) || at < 1 || at > shards) return `a report for shard ${at} of ${shards}`;
  const ran = new Map();
  for (const [at, report] of [...reports.entries()].sort((a, b) => a[0] - b[0])) {
    if (report === null) return `shard ${at}'s report can't be read`;
    const read = readReport(report, { root, base, native });
    if (!read.ok) return `shard ${at}'s report ${read.problem}`;
    for (const file of read.files) {
      if (ran.has(file)) return `${file} ran in shards ${ran.get(file)} and ${at}`;
      ran.set(file, at);
    }
  }
  const want = new Set(listed);
  const missing = [...want].filter(file => !ran.has(file));
  if (missing.length > 0) return `${missing.length} test file${missing.length === 1 ? "" : "s"} ran in no shard (${missing.slice(0, 3).join(", ")}${missing.length > 3 ? ", …" : ""})`;
  const extra = [...ran.keys()].filter(file => !want.has(file));
  if (extra.length > 0) return `a shard ran ${extra[0]}, which the include policy doesn't find here`;
  return null;
}

/**
 * Why the macOS lane doesn't cover what Linux skipped, or null when it does (Codex review round 1, P1): every file a
 * Linux shard's own report shows with a test that didn't run — skipped for a platform or a capability Linux lacks —
 * must be among the files the macOS shards ran. Fail closed: Linux's shards 1..`shards` must each give a readable
 * report. `macRan` is the set of files (relative) the macOS shards' reports hold.
 */
export function linuxSkipsProblem(linuxReports, macRan, { shards, root }) {
  if (!Number.isSafeInteger(shards) || shards < 1) return "no Linux shard count";
  for (let at = 1; at <= shards; at++) if (!linuxReports.has(at) || linuxReports.get(at) === null) return `Linux shard ${at}/${shards} gave no readable report`;
  const missed = [];
  for (const report of linuxReports.values()) {
    if (!Array.isArray(report?.testResults)) return "a Linux shard's report isn't a Vitest JSON report";
    for (const one of report.testResults) {
      const name = typeof one?.name === "string" ? one.name : "";
      const file = relative(root, name).split(sep).join("/");
      const notRun = !Array.isArray(one?.assertionResults) || one.assertionResults.some(test => NOT_RUN.has(test?.status)) || one.status === "skipped";
      if (notRun && !macRan.has(file)) missed.push(file);
    }
  }
  if (missed.length === 0) return null;
  return `${missed.length} file${missed.length === 1 ? "" : "s"} Linux skipped part of ran in no macOS shard (${missed.slice(0, 3).join(", ")}${missed.length > 3 ? ", …" : ""}): the macOS lane must run them`;
}

const flag = (args, name) => { const at = args.indexOf(`--${name}`); return at === -1 ? undefined : args[at + 1]; };

/**
 * The shards' reports as download-artifact lays them out: exactly one folder per shard, `shard-<node>-<i>`, each holding
 * exactly one regular file, `shard-report.json`. Anything else in the folder is refused, never skipped.
 */
export function reportsIn(folder, node) {
  const reports = new Map();
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const match = /^shard-(\d+)-(\d+)$/.exec(entry.name);
    if (!entry.isDirectory() || match === null || match[1] !== String(node)) throw new Error(`unexpected ${entry.name} among the shards' reports`);
    const inside = readdirSync(join(folder, entry.name), { withFileTypes: true });
    if (inside.length !== 1 || inside[0].name !== "shard-report.json" || !inside[0].isFile()) throw new Error(`${entry.name} doesn't hold exactly one shard-report.json`);
    let report = null;
    try { report = JSON.parse(readFileSync(join(folder, entry.name, "shard-report.json"), "utf8")); } catch { report = null; }
    reports.set(Number(match[2]), report);
  }
  return reports;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const [command, folder, ...args] = process.argv.slice(2);
  try {
    if (command !== "verify") { console.error("usage: ci-shards.mjs verify <shards-folder> --root <checkout> --base <trusted checkout> --sha <sha> --node <n> --shards <K> [--native linux|darwin] [--lane all|macos|macos-pr --linux-reports <folder> --linux-shards <K>]"); process.exit(2); }
    const shards = Number(flag(args, "shards")), sha = flag(args, "sha"), node = flag(args, "node"), root = flag(args, "root"), base = flag(args, "base"), native = flag(args, "native"), lane = flag(args, "lane");
    if (!SHA.test(sha ?? "")) throw new Error("no tested commit");
    if (typeof root !== "string" || typeof base !== "string") throw new Error("--root and --base are required");
    if (args.includes("--lane") && lane !== "all" && !Object.hasOwn(LANES, lane ?? "")) throw new Error(`--lane takes all or ${Object.keys(LANES).join(" or ")}`);
    const mac = lane === "macos-pr" ? macPrSelection(root, base) : null;
    const listed = lane === undefined || lane === "all" ? inventory(root) : mac?.files ?? laneFiles(root, lane);
    const reports = reportsIn(folder, node);
    if (args.includes("--native") && !Object.hasOwn(NATIVE_PROBES, native ?? "")) throw new Error(`--native takes ${Object.keys(NATIVE_PROBES).join(" or ")}`);
    const problem = shardsProblem(reports, listed, { shards, root, base, native });
    const retention = mac && macRetentionProblem(root, mac);
    if (problem || retention) throw new Error(`node ${node}: ${[problem, retention].filter(Boolean).join("\n")}`);
    // A lane, not the suite: what Linux skipped must be in it (--linux-reports <folder> --linux-shards <K>).
    const linuxFolder = flag(args, "linux-reports");
    if (lane !== undefined && lane !== "all" && linuxFolder === undefined) throw new Error("a lane needs --linux-reports: what Linux skipped must be in it");
    if (linuxFolder !== undefined) {
      const ran = new Set([...reports.values()].flatMap(one => readReport(one, { root, base, native }).files ?? []));
      const skips = linuxSkipsProblem(reportsIn(linuxFolder, node), ran, { shards: Number(flag(args, "linux-shards")), root });
      if (skips !== null) { console.error(`node ${node}: ${skips}`); process.exit(1); }
    }
    const executed = [...reports.values()].reduce((n, one) => n + one.numPassedTests, 0);
    console.log(`node ${node}: ${shards} shards passed on ${sha}, ${listed.length} test files${lane === undefined || lane === "all" ? "" : ` (the ${lane} lane)`}, ${executed} tests executed`);
  } catch (error) { console.error(String(error?.message ?? error)); process.exit(1); }
}
