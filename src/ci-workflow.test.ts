/**
 * The CI contract, read from the workflow files themselves (docs/plans/test-matrix.md): which jobs (by the check name
 * GitHub shows) run, or report skipped, for a pull request, a release candidate, a push to main, the nightly schedule
 * and a release tag. `toolroll release` waits for REQUIRED_PR_CHECKS and RELEASE_TAG_CHECKS by exact name, and
 * publish.yml's release proof reads the same list, so a renamed, conditional or missing job fails here rather than at a
 * release. The documentation-only classifier (scripts/ci-scope.mjs) and the release proof (scripts/release-verify.mjs)
 * are held here too: each way to get around them is one row.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterAll, describe, expect, test } from "vitest";
import { parse } from "yaml";
import { areaLanes, diffEntries, docsPath, parseNameStatus, releaseFilesOnly } from "../scripts/ci-scope.mjs";
import { planWorkers } from "../scripts/ci-timings.mjs";
import { predict, replay } from "../scripts/ci-shadow.mjs";
import { measureAttempt, runMetrics, renderMetrics, typecheckSeconds } from "../scripts/ci-run-metrics.mjs";
import { CI_REUSE_CHECKS } from "../scripts/ci-reuse.mjs";
import { pullRequestPaths, swiftScope } from "../scripts/ci-swift-scope.mjs";
import { pullRequestChanges, upgradeScope } from "../scripts/ci-upgrade-scope.mjs";
import { shardsProblem } from "../scripts/ci-shards.mjs";
import { fillExpressions } from "../test/workflow-expression.js";
import { laneVerdict, NATIVE_JOBS, NATIVE_WORKFLOW, standingRun } from "../scripts/ci-native-wait.mjs";
import { parseRequired, PROOF_EVENTS, proofProblem } from "../scripts/release-verify.mjs";
import { binaryInputsChanged, KIND_SPECS } from "../scripts/package-reuse.mjs";
import { ADVISORY_PR_CHECKS, prChecksVerdict, RELEASE_FILE_SKIPS, RELEASE_TAG_CHECKS, REQUIRED_PR_CHECKS, REQUIRED_PR_CHECKS_WORKFLOW, type CheckRun } from "./release.js";
import { GIT_FLOOR_WORDS } from "./git-floor.js";

type Step = { uses?: string; with?: Record<string, unknown>; name?: string; run?: string; if?: unknown; env?: Record<string, unknown>; id?: string; "continue-on-error"?: unknown };
type Job = {
  name?: string; "runs-on"?: string; uses?: string; container?: unknown; env?: Record<string, unknown>; if?: unknown; needs?: string | string[]; "continue-on-error"?: unknown;
  permissions?: Record<string, string>; outputs?: Record<string, string>; strategy?: { matrix?: Record<string, unknown>; "fail-fast"?: boolean }; steps?: Step[];
};
type Workflow = { file: string; on: Record<string, unknown>; jobs: Record<string, Job>; permissions?: unknown };
/** An event, as the workflows see it: a pull request (its changed paths and branch), a push, the schedule, a dispatch. */
type Event = { kind: "pull_request"; paths: string[]; branch: string; fork?: boolean; macProven?: boolean } | { kind: "push"; branch?: string; tag?: string } | { kind: "schedule" } | { kind: "workflow_dispatch" };

const matrixValues = (values: unknown): unknown[] => {
  if (!Array.isArray(values)) throw new Error("a matrix this test can't read: " + String(values));
  return values;
};

const folder = join(import.meta.dirname, "..", ".github", "workflows");
const workflows: Workflow[] = readdirSync(folder).filter(file => /\.ya?ml$/.test(file)).map(file => {
  const raw = parse(readFileSync(join(folder, file), "utf8")) as { on: unknown; jobs: Record<string, Job>; permissions?: unknown };
  const on = typeof raw.on === "string" ? { [raw.on]: null } : Array.isArray(raw.on) ? Object.fromEntries(raw.on.map(one => [one, null])) : raw.on as Record<string, unknown>;
  return { file, on, jobs: raw.jobs, permissions: raw.permissions };
});
const workflow = (file: string) => workflows.find(one => one.file === file)!;
const CI = ".github/workflows/ci.yml", RC = ".github/workflows/release-candidate.yml", JOURNEYS = ".github/workflows/journeys.yml", JOURNEYS_APP = ".github/workflows/journeys-app.yml";

// GitHub applies inclusions and exclusions in order. The last match wins.
function matches(patterns: unknown, value: string): boolean {
  if (!Array.isArray(patterns)) return false;
  const last = [...patterns].reverse().find(pattern => new RegExp(`^${String(pattern).replace(/^!/, "").replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`).test(value));
  return typeof last === "string" && !last.startsWith("!");
}

function triggered(one: Workflow, event: Event): boolean {
  if (!(event.kind in one.on)) return false;
  const rules = (one.on[event.kind] ?? {}) as Record<string, unknown>;
  if (event.kind === "pull_request") return rules["paths"] === undefined || event.paths.some(path => matches(rules["paths"], path));
  if (event.kind === "push") return event.branch !== undefined ? matches(rules["branches"], event.branch) : matches(rules["tags"], event.tag ?? "");
  return true;
}

/**
 * The only job conditions these workflows may use, each with what it decides for an event. Any other `if:` fails the
 * "only the listed jobs carry a condition" test below.
 */
// Node 22 (release-candidate.yml) runs nightly and by hand, never on a pull request (Alex, 2026-12-07).
const NOT_PR = "github.event_name != 'pull_request'";
const DOCS_ONLY_LANE = "${{ always() && !(needs.scope.result == 'success' && needs.scope.outputs.areas == 'docs-only') }}";
const LANE = "${{ always() && !(needs.scope.result == 'success' && (needs.scope.outputs.areas == 'docs-only' || needs.scope.outputs.areas == 'web-only')) }}";
const LANE_CI = "${{ always() && !(needs.scope.result == 'success' && (needs.scope.outputs.areas == 'docs-only' || needs.scope.outputs.areas == 'web-only') && needs.scope.outputs.reuse != 'true') }}";
// ci.yml's macOS engine build and macOS shards: also left out on a pull request whose scope proved reuse (its join verifies
// reuse) or proved both the release files and the Mac check on the base. The join checks both again.
// A cancelled run starts none of them: GitHub gives five Macs at once. The join always runs, and fails without their success.
const MACOS_CI = "${{ !cancelled() && !(needs.scope.result == 'success' && (needs.scope.outputs.areas == 'docs-only' || needs.scope.outputs.areas == 'web-only') && needs.scope.outputs.reuse != 'true') && !(github.event_name == 'pull_request' && needs.scope.result == 'success' && (needs.scope.outputs.reuse == 'true' || needs.scope.outputs.release_files == 'true')) }}";
const REUSE_STEP = "${{ needs.scope.result == 'success' && needs.scope.outputs.reuse == 'true' }}";
const NOT_REUSE_STEP = "${{ !(needs.scope.result == 'success' && needs.scope.outputs.reuse == 'true') }}";
const NOT_REUSE_OR_RELEASE_FILES_STEP = "${{ !(needs.scope.result == 'success' && needs.scope.outputs.reuse == 'true') && !(needs.scope.result == 'success' && needs.scope.outputs.release_files == 'true') }}";
const RELEASE_FILES_STEP = "${{ !(needs.scope.result == 'success' && needs.scope.outputs.reuse == 'true') && needs.scope.result == 'success' && needs.scope.outputs.release_files == 'true' }}";
const REPORT_AFTER_FAILURE_STEP = "${{ !cancelled() && !(needs.scope.result == 'success' && needs.scope.outputs.reuse == 'true') }}";
const UPGRADE = "${{ always() && !(needs.scope.result == 'success' && needs.scope.outputs.upgrade == 'skip') }}";
const UNPROVEN = "${{ always() && !(needs.proof.result == 'success' && needs.proof.outputs.proven == 'true') }}";
/** install-smoke.yml, rust.yml and tui-bundle.yml: their advisory macOS smoke legs, left out of a release-* pull
 * request (GitHub runs at most 5 macOS jobs at once; its required macOS test shards waited behind them). */
const NOT_RELEASE_PR = "${{ !(github.event_name == 'pull_request' && startsWith(github.head_ref, 'release-')) }}";
/** The same, for a job that also lets the required Mac unit shards take the runners first (mac-priority.yml). */
const YIELDS_NOT_RELEASE_PR = NOT_RELEASE_PR.replace("${{ ", "${{ !cancelled() && ");
/** tui-bundle.yml's binaries job: runs on every non-release PR, schedule, dispatch, and on any release-* PR whose diff
 * touches a Rust/binary input (KIND_SPECS) so publish.yml reuses every binary on tag push. Fails closed to running. */
const TUI_BINARIES_IF = "${{ always() && !(needs.scope.result == 'success' && needs.scope.outputs.build_binaries == 'false') }}";
/** verify-install.yml: runs on manual dispatch or automatically after Publish succeeds on a v* tag push. */
const CI_METRICS_IF = "${{ github.event.workflow_run.event == 'pull_request' && github.event.workflow_run.repository.full_name == github.repository }}";
const VERIFY_INSTALL_IF = "${{ github.event_name == 'workflow_dispatch' || (github.event.workflow_run.conclusion == 'success' && github.event.workflow_run.event == 'push' && startsWith(github.event.workflow_run.head_branch, 'v')) }}";
const MAIN_ONLY = "${{ github.ref == 'refs/heads/main' }}";
const SCHEDULED_MAIN = "${{ github.event_name == 'schedule' && github.ref == 'refs/heads/main' }}";
const IOS_BUILD = "${{ !cancelled() && (needs.scope.outputs.app == 'skip' || !(github.event_name == 'pull_request' && startsWith(github.head_ref, 'release-') && github.event.pull_request.head.repo.full_name == github.repository)) }}";
/** ios.yml's builds: its steps for a change to the apps, but on this repository's release branches. */
const IOS_BUILD_STEP = "${{ needs.scope.outputs.app != 'skip' && !(github.event_name == 'pull_request' && startsWith(github.head_ref, 'release-') && github.event.pull_request.head.repo.full_name == github.repository) }}";
/** What ios.yml's scope decides for an event: only a pull request is ever spared. */
const swiftNeeds = (event: Event) => event.kind === "pull_request" ? swiftScope(event.paths) : swiftScope(null);
/** ios.yml's Mac jobs go to the self-hosted Mac mini when the IOS_RUNNER variable says so, for the maintainer's own runs. */
const MAC_MINI = "vars.IOS_RUNNER == 'mac-mini' && github.actor == 'ap9000' && github.triggering_actor == 'ap9000' && (github.event_name == 'workflow_dispatch' || github.event.pull_request.head.repo.full_name == github.repository) && 'toolroll-mac'";
/** ios.yml's Mac jobs run on Linux, and pass there, for a change that needs no Mac. These tests take IOS_RUNNER as unset. */
const RUNNERS: Record<string, (event: Event) => string> = Object.fromEntries((["tests", "app"] as const).map(need =>
  [`\${{ needs.scope.outputs.${need} == 'skip' && 'ubuntu-24.04' || ${MAC_MINI} || 'macos-latest' }}`, (event: Event) => swiftNeeds(event)[need] ? "macos-latest" : "ubuntu-24.04"]));
/** The macOS shards of ci.yml and release-candidate.yml: GitHub's Macs, unless nightly.yml names the Mac mini, which
 * never gets the sixth, the browser's file. */
const SHARD_RUNNER = "${{ matrix.shard == 6 && 'macos-latest' || inputs.mac_runner || 'macos-latest' }}";
RUNNERS[SHARD_RUNNER] = () => "macos-latest";
const MAC_RUNNER_INPUT = { type: "string", default: "" };
const CONDITIONS: Record<string, (event: Event) => boolean> = {
  "${{ always() }}": () => true,
  "${{ !cancelled() }}": () => true,
  [`\${{ ${NOT_PR} }}`]: event => event.kind !== "pull_request",
  [`\${{ always() && ${NOT_PR} }}`]: event => event.kind !== "pull_request",
  // ci-scope.mjs's own decision over the event's paths (as modifications); journeys skip only on docs-only, area/macOS lanes skip on docs-only or web-only.
  [DOCS_ONLY_LANE]: event => event.kind !== "pull_request" || areaLanes({ event: "pull_request", headRef: event.branch, entries: event.paths.map(path => ({ status: "M", paths: [path] })) }).areas !== "docs-only",
  [LANE]: event => event.kind !== "pull_request" || areaLanes({ event: "pull_request", headRef: event.branch, entries: event.paths.map(path => ({ status: "M", paths: [path] })) }).run,
  // ci.yml area lanes (static tests treat base proof as unproven, as UNPROVEN does for main-push.yml).
  [LANE_CI]: event => event.kind !== "pull_request" || areaLanes({ event: "pull_request", headRef: event.branch, entries: event.paths.map(path => ({ status: "M", paths: [path] })) }).run,
  [MACOS_CI]: event => event.kind !== "pull_request" || (areaLanes({ event: "pull_request", headRef: event.branch, entries: event.paths.map(path => ({ status: "M", paths: [path] })) }).run
    && !(event.macProven && releaseFilesOnly({ event: "pull_request", entries: event.paths.map(path => ({ status: "M", paths: [path] })), contents: VERSION_ONLY_CONTENTS }).only)),
  // upgrade-path.yml: the release check's own rule over the event's paths; it runs unless the rule said skip.
  [UPGRADE]: event => event.kind !== "pull_request" || upgradeScope(event.paths).run,
  // main-push.yml: the full CI whenever the merge commit isn't proven tested (these tests take it unproven).
  [UNPROVEN]: () => true,
  [IOS_BUILD]: event => !swiftNeeds(event).app || !(event.kind === "pull_request" && event.branch.toLowerCase().startsWith("release-") && !event.fork),
  [MAIN_ONLY]: event => event.kind === "schedule" || event.kind === "workflow_dispatch",
  [SCHEDULED_MAIN]: event => event.kind === "schedule",
  // GitHub's startsWith ignores case.
  [NOT_RELEASE_PR]: event => !(event.kind === "pull_request" && event.branch.toLowerCase().startsWith("release-")),
  [YIELDS_NOT_RELEASE_PR]: event => !(event.kind === "pull_request" && event.branch.toLowerCase().startsWith("release-")),
  // tui-bundle.yml: binaries run unless a release-* PR has zero KIND_SPECS binary input changes.
  [TUI_BINARIES_IF]: event => !(event.kind === "pull_request" && event.branch.toLowerCase().startsWith("release-") && !binaryInputsChanged(event.paths)),
  // verify-install.yml: runs on workflow_dispatch (and workflow_run after Publish succeeds).
  [VERIFY_INSTALL_IF]: event => event.kind === "workflow_dispatch",
  [CI_METRICS_IF]: () => false, // only a completed CI workflow run, not a PR or release gate
};

type Check = { name: string; runner: string; runs: boolean; workflow: string };
/** Each job's check names: its name with every matrix combination filled in, its runner, and whether it runs or reports
 * skipped for `event`. A job calling a workflow of this repository reports that workflow's checks under its name. */
function checks(job: Job, id: string, event: Event, file: string): Check[] {
  const runs = job.if === undefined || (CONDITIONS[String(job.if)]?.(event) ?? true);
  // GitHub doesn't expand a call its `if:` skips: it reports one check under the caller's name.
  if (job.uses !== undefined && !runs) return [{ name: job.name ?? id, runner: "", runs, workflow: `.github/workflows/${file}` }];
  if (job.uses !== undefined) {
    const called = workflow(job.uses.replace(/^\.\/\.github\/workflows\//, ""));
    return Object.entries(called.jobs).flatMap(([inner, one]) => checks(one, inner, event, called.file))
      .map(one => ({ ...one, name: `${job.name ?? id} / ${one.name}`, runs: runs && one.runs }));
  }
  // GitHub doesn't expand a matrix for a job its `if:` skips: it reports one check under the name as written.
  if (!runs && /\$\{\{\s*matrix\./.test(job.name ?? id)) return [{ name: job.name ?? id, runner: job["runs-on"] ?? "", runs, workflow: `.github/workflows/${file}` }];
  const matrix = { ...job.strategy?.matrix };
  if (file === "ci.yml" && id === "macos-shard") {
    const all = event.kind === "schedule" || event.kind === "workflow_dispatch";
    expect(matrix["shard"]).toBe(MAC_INDEX);
    expect(matrix["total"]).toEqual([MAC_COUNT]);
    matrix["shard"] = all ? [1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 5];
    matrix["total"] = [all ? 6 : 5];
  }
  let combos: Record<string, string>[] = [{}];
  // An `include`-only matrix: each entry is one combination (these workflows never mix `include` with other keys).
  if (Object.keys(matrix).join() === "include") combos = (matrix["include"] as Record<string, unknown>[]).map(one => Object.fromEntries(Object.entries(one).map(([key, value]) => [key, String(value)])));
  else for (const [key, values] of Object.entries(matrix)) combos = combos.flatMap(combo => matrixValues(values).map(value => ({ ...combo, [key]: String(value) })));
  const fill = (text: string, combo: Record<string, string>) => text.replace(/\$\{\{\s*matrix\.(\w+)\s*\}\}/g, (_, key: string) => combo[key] ?? "");
  // A matrix job whose name mentions no matrix value gets GitHub's suffix: "name (v1, v2)".
  const suffix = (combo: Record<string, string>) => Object.keys(matrix).length > 0 && !/\$\{\{\s*matrix\./.test(job.name ?? id) ? ` (${Object.values(combo).join(", ")})` : "";
  return combos.map(combo => ({ name: fill(job.name ?? id, combo) + suffix(combo), runner: fill(RUNNERS[job["runs-on"] ?? ""]?.(event) ?? job["runs-on"] ?? "", combo), runs, workflow: `.github/workflows/${file}` }));
}

const MAC_INDEX = "${{ fromJSON(inputs.macos_lane == 'all' && '[1,2,3,4,5,6]' || '[1,2,3,4,5]') }}";
const MAC_COUNT = "${{ inputs.macos_lane == 'all' && 6 || 5 }}";
/** The Mac's five parts leave this file to a sixth job: Chrome stops at launch on the Mac mini. */
const BROWSER_FILE = "src/scout-browser.test.ts";
const MAC_LANE = "${{ inputs.macos_lane || 'macos-pr' }}";
const SHARDS = { linux: 12, darwin: 6 } as const;
const macosShardNames = (node: string, count: number = node === "24" ? 5 : SHARDS.darwin) =>
  Array.from({ length: count }, (_, at) => `node ${node} · macos shard ${at + 1}/${count}`);
const shardNames = (node: string, macCount?: number) => [
  ...Array.from({ length: SHARDS.linux }, (_, at) => `node ${node} · shard ${at + 1}/${SHARDS.linux}`),
  ...macosShardNames(node, macCount),
];
const skippedMacosShardsName = "node ${{ matrix.node }} · macos shard ${{ matrix.shard }}/${{ matrix.total }}";
const reported = (event: Event) => workflows.filter(one => triggered(one, event)).flatMap(one => Object.entries(one.jobs).flatMap(([id, job]) => checks(job, id, event, one.file)));
const names = (event: Event) => reported(event).map(one => one.name).sort();
const executed = (event: Event) => reported(event).filter(one => one.runs).map(one => one.name).sort();
const pr = (paths: string[], branch = "toolroll/some-change"): Event => ({ kind: "pull_request", paths, branch });
const ENGINE_24 = ["engine · linux-x64", "engine · darwin-arm64", "build · dist"] as const;
const ENGINE_22 = ["node 22 · engine · linux-x64", "node 22 · engine · darwin-arm64", "node 22 · build · dist"] as const;
const AREA = ["linux native containment · delegated cgroup v2", "linux fence · sandbox-runtime", "Windows Job Object containment", "git 2.41 · debian trixie", "git 2.47 · debian trixie"];
const SCOPE = "area lanes · scope";
/** native-lanes.yml: the root lanes' own run. Never required names; ci.yml's jobs of those purposes wait for them. */
const NATIVE_SCOPE = "native lanes · scope";
const NATIVE_FENCE_SHARDS = ["native · linux fence shard 1/3", "native · linux fence shard 2/3", "native · linux fence shard 3/3"] as const;
const NATIVE = [...Object.values(NATIVE_JOBS) as string[], ...NATIVE_FENCE_SHARDS];
const REPEAT = "Windows Job Object containment · c2 repeat";
/** The newest Node's SQLite checks (ci.yml node-latest): an ordinary check on every pull request, never a required one. */
const TYPES = ["Typecheck · tsconfig.json", "Typecheck · tsconfig.browser.json"];
const LATEST = "node 26 · SQLite";
/** gate-changes.yml: a changed judge without a Gate-change trailer fails it, on every pull request; advisory. */
const GATE = "gate changes";
/** journeys.yml's required lanes (REQUIRED_PR_CHECKS): they run on every pull request, a documentation-only one too. */
const JOURNEY_CHECKS = ["journeys · core (scripted)", "journeys · flows (scripted)", "journeys · roadmap (scripted)"];
const JOURNEY_SCOPES = ["journeys · scope", "journeys app · scope"];
/** Additional pull request checks outside the required release set. */
const ADVISORY = ["journeys · app (scripted)", "upgrade path · scope", "upgrade path", GATE, "guard checks"];
/** ios.yml: on every pull request, since main requires `swift tests`. */
const SWIFT = ["swift tests", "swift tests · scope", "ios scheduling / Wait for Mac unit runners", "Core tests (swift test)", "App build (Simulator, unsigned)"];
/** install-smoke.yml: advisory too, but only on pull requests that change what gets packed or installed. */
const INSTALL_SMOKE_HOSTS = ["install smoke · ubuntu-24.04", "install smoke · macos-latest"];
/** Its container lanes (scripts/container-smoke.sh): the first terminal start on the Linux machines people have. */
const INSTALL_SMOKE_CONTAINERS = ["ubuntu umask 0002", "ubuntu umask 0002 · arm64", "no user namespaces", "alpine", "fedora", "debian 12", "debian 13", "node 26"].map(lane => `install smoke · ${lane}`);
const INSTALL_SMOKE = [...INSTALL_SMOKE_HOSTS, ...INSTALL_SMOKE_CONTAINERS];
/** wire-budgets.yml: advisory too, on pull requests that touch the server, the browser app, the work index or the store. */
const WIRE = ["wire budgets"];
/** rust.yml: advisory too, on pull requests that touch the terminal workbench or its contract. */
const RUST = ["rust · macos-latest", "rust · ubuntu-latest"];
/** The platforms the package carries a terminal workbench binary for (scripts/tui-build.mjs PLATFORMS). */
const TUI_PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"];
/** package-build.yml's runner for each: its own platform. */
const TUI_RUNNERS = { "darwin-arm64": "macos-latest", "darwin-x64": "macos-15-intel", "linux-x64": "ubuntu-24.04", "linux-arm64": "ubuntu-24.04-arm" } as Record<string, string>;
/** tui-bundle.yml's packed-install smokes. */
const TUI_BUNDLE_SMOKE = ["workbench bundle · macos-latest", "workbench bundle · ubuntu-24.04"];
const TUI_BUNDLE_SCOPE = "workbench bundle · scope";
/** tui-bundle.yml: advisory too, on pull requests that touch the workbench, its launcher, what gets packed, or the proof:
 * the scope check, the smokes, and the package build publish.yml runs (package-build.yml, called as "workbench bundle"). */
/** The waits that let the required Mac unit shards take the runners first (mac-priority.yml); no Mac, no evidence. */
const RUST_WAIT = "rust scheduling / Wait for Mac unit runners", TUI_BUNDLE_WAIT = "workbench bundle scheduling / Wait for Mac unit runners";
const TUI_BUNDLE_BUILD = [...TUI_PLATFORMS.map(platform => `workbench bundle / binary · ${platform}`), "workbench bundle / assemble"];
const TUI_BUNDLE = [TUI_BUNDLE_SCOPE, ...TUI_BUNDLE_SMOKE, ...TUI_BUNDLE_BUILD];
/** What a release-* pull request always leaves out of those three workflows: the macOS smoke legs. When a release-* PR
 * touches no binary inputs, tui-bundle.yml also skips its package build (reported once as "workbench bundle"). */
const RELEASE_PR_SKIPS = ["install smoke · macos-latest", "rust · macos-latest", "workbench bundle · macos-latest", ...TUI_BUNDLE_BUILD];
const SKIPPED_BUILD = "workbench bundle";
/** The jobs that carry NOT_RELEASE_PR, by workflow. */
const RELEASE_PR_SKIP_JOBS = ["install-smoke.yml: smoke-macos", "rust.yml: rust-macos", "tui-bundle.yml: bundle-macos"];
const release = (paths: string[]) => pr(paths, "release-0.9.80");
/** publish.yml's terminal workbench builds (package-build.yml, called as "package"), one per platform. */
const WORKBENCH_BINARIES = TUI_PLATFORMS.map(platform => `package / binary · ${platform}`);
const runsOf = (job: Job) => (job.steps ?? []).map(step => step.run ?? "");

describe("the CI workflows", () => {
  test("every job that runs on a machine has a time limit, so a stalled runner fails in minutes, not GitHub's 6 hours", () => {
    // 2026-11-01: two Linux shards hung 2.5 h in apt-get on a stalled Ubuntu mirror before any test ran.
    for (const file of ["ci.yml", "release-candidate.yml"]) {
      const one = workflow(file);
      for (const [id, job] of Object.entries(one.jobs)) {
        if ((job as { uses?: string }).uses !== undefined) continue;
        const limit = (job as { "timeout-minutes"?: unknown })["timeout-minutes"];
        expect(typeof limit === "number" && limit > 0 && limit <= 60, `${file}: ${id}`).toBe(true);
        for (const step of job.steps ?? []) {
          if ((step.run ?? "").includes("apt-get install")) expect((step as { "timeout-minutes"?: unknown })["timeout-minutes"], `${file}: ${id} apt step`).toBeLessThanOrEqual(10);
        }
      }
    }
  });

  test("the Linux tools step is one sturdy step everywhere: bounded retries, checked tools, inline as root", () => {
    // Oct–Nov 2026: 97 of 113 failed CI jobs were `apt-get update` failing to reach Ubuntu's mirrors, once for 3 hours.
    const steps = ["ci.yml", "release-candidate.yml", "native-lanes.yml", "journeys.yml", "journeys-app.yml"].flatMap(file =>
      Object.values(workflow(file).jobs).flatMap(job => (job.steps ?? []).filter(step => (step.run ?? "").includes("apt-get")).map(step => ({ file, step }))));
    expect(new Set(steps.map(one => one.file)).size).toBe(5);
    // One shape, differing only in the package and binary lists.
    const shape = (run: string) => run.replace(/^pkgs=".*"$/m, "pkgs=…").replace(/for b in [^;]+;/, "for b in …;");
    expect(new Set(steps.map(one => shape(one.step.run!))).size).toBe(1);
    for (const { file, step } of steps) {
      const run = step.run!;
      expect(step.uses, file).toBeUndefined();
      expect((step as { "timeout-minutes"?: unknown })["timeout-minutes"], file).toBeLessThanOrEqual(10);
      expect(run, file).toMatch(/for attempt in 1 2 3; do/);
      // The pinned packages: this repository's own ci-tools release, every file's SHA-256 checked before dpkg sees it,
      // and a failed pinned install falls through to Ubuntu's mirrors (never the end of the step).
      expect(run, file).toContain('pinned="https://github.com/ap9000/toolroll/releases/download/ci-tools-noble-1"');
      expect(run.match(/\b[0-9a-f]{64} [a-z0-9._~+-]+_amd64\.deb\b/g)?.length, file).toBe(3);
      expect(run, file).toMatch(/sha256sum --strict -c -\) && sudo dpkg -i "\$debs"\/\*\.deb; then/);
      expect(run.indexOf("sudo dpkg -i"), file).toBeLessThan(run.indexOf("for attempt in 1 2 3"));
      expect(run, file).toMatch(/timeout 60 curl -fsSL/);
      // Every network call is capped, so the whole step fits its limit (60 + 60 + 3 × (60 + 60 + 10) s = 8.5 min).
      expect(run.match(/\$apt (update|install)/g)?.length, file).toBe(3);
      expect(run.match(/timeout 60 \$apt (update|install)/g)?.length, file).toBe(3);
      expect(run, file).toContain("Acquire::Retries=3");
      // A missing tool fails here, by name, not later inside a test.
      expect(run, file).toMatch(/have \|\| \{ echo "::error::/);
      expect(run, file).toContain("bwrap --version");
      expect(run, file).not.toMatch(/\|\| true\s*$/);
    }
    // The browser download uses no apt lock. Check the libraries, a font and rendering before using apt.
    const browserJobs = [workflow("journeys.yml").jobs["journeys-core"]!, workflow("journeys-app.yml").jobs.journeys!, workflow("wire-budgets.yml").jobs.wire!];
    const depsSteps = browserJobs.map(job => {
      const steps = job.steps!;
      const browser = steps.find(step => step.id === "chromium")!;
      const pin = /playwright@([0-9.]+) install chromium/.exec(browser.run!)![1]!;
      expect(browser.run).toMatch(/for attempt in 1 2 3; do\n\s+timeout 140 npx -y playwright@[0-9.]+ install chromium && exit 0/);
      expect(browser.run!.trim().endsWith("exit 1")).toBe(true);
      const deps = steps.find(step => step.run?.includes("install-deps chromium"))!;
      expect(steps.indexOf(browser)).toBeLessThan(steps.indexOf(deps));
      expect(deps.run).toContain(`pw_version=${pin}`);
      return deps;
    });
    const deps = depsSteps[0]!;
    for (const step of depsSteps) expect(step).toEqual(deps);
    expect((deps as { "timeout-minutes"?: number })["timeout-minutes"]).toBe(9);
    const run = deps.run!;
    expect(run).toContain('for cli in "$HOME"/.npm/_npx/*/node_modules/playwright/cli.js; do');
    expect(run).toContain('"${cli%/*}/package.json") == "$pw_version" ]]');
    expect(run).toMatch(/\[\[ -n "\$pw_cli" \]\] \|\| \{ echo "::error::[^\n]+; exit 1; \}/);
    expect(run).toContain('timeout -k 5 20 "$node_bin" "$pw_cli" screenshot --browser chromium');
    // A runner-owned timeout cannot kill apt. TERM can also leave apt behind if the CLI exits first.
    const retry = run.slice(run.indexOf("for attempt in 1 2; do")).split("\n");
    expect(retry.slice(0, 7).map(line => line.trim())).toEqual([
      "for attempt in 1 2; do",
      'if ! sudo timeout -s KILL 195 "$node_bin" "$pw_cli" install-deps chromium; then',
      expect.stringMatching(/^echo "::warning::/),
      expect.stringMatching(/^sudo timeout -s KILL 25 env DEBIAN_FRONTEND=noninteractive dpkg --configure -a \|\| echo "::warning::/),
      "fi",
      "works && exit 0",
      "if (( attempt == 1 )); then",
    ]);
    expect(run).not.toMatch(/sudo .*\b(?:npm|npx)\b/);
    expect(run).toContain('libs=$(ldd "${shells[@]}") || return 1');
    expect(run).toMatch(/"not found".*return 1/);
    expect(run).toContain(`font=$(timeout -s KILL 5 fc-match -f '%{file}' sans-serif) || return 1`);
    expect(run).toContain('[[ -f "$font" && -r "$font" && -s "$font" ]] || return 1');
    expect(run).toContain('&& test -s "$RUNNER_TEMP/probe.png"');
    expect(run).toContain(String.raw`printf 'DPkg::Lock::Timeout "180";\nDpkg::Use-Pty "false";\nAcquire::Retries "3";\nAcquire::http::Timeout "20";\nAcquire::https::Timeout "20";\n' | sudo tee /etc/apt/apt.conf.d/99-toolroll-lock-timeout`);
    expect(run).toMatch(/works && exit 0\nprintf 'DPkg[\s\S]*for attempt in 1 2; do/);
    expect(run).toContain("/etc/apt/sources.list.d/*.{list,sources} /etc/apt/*mirror* /etc/apt/mirrors/*");
    expect(run).toContain("sudo sed -i 's/azure\\.archive\\.ubuntu\\.com/archive.ubuntu.com/g'");
    expect(run).not.toMatch(/\b(clean|autoclean|rm)\b/);
    expect(run.trim()).toMatch(/echo "::error::[^\n]+\nexit 1$/);
    for (const one of workflows) for (const job of Object.values(one.jobs)) {
      expect(runsOf(job).join("\n"), one.file).not.toMatch(/playwright[^\n]*install[^\n]*--with-deps/);
    }
  });

  test("every required check reports under its exact name on an ordinary pull request, run or skipped", () => {
    // 0.9.80: release-candidate.yml's skipped Node 22 jobs reported "node ${{ matrix.node }} · …", so main's protection
    // never saw "node 22 · ubuntu-latest" and blocked every pull request not from a release-* branch.
    for (const event of [pr(["src/release.ts"]), pr(["docs/plans/x.md"]), pr(["src/release.ts"], "release-9.9.9")]) {
      const all = names(event);
      expect(REQUIRED_PR_CHECKS.filter(name => !all.includes(name)), event.kind === "pull_request" ? event.branch : "").toEqual([]);
    }
  });

  test("Release candidate writes Node 22 out: no matrix carries it", () => {
    const rc = workflow("release-candidate.yml");
    for (const [id, job] of Object.entries(rc.jobs)) {
      expect(job.strategy?.matrix?.["node"], id).toBeUndefined();
      expect(job.name, id).toMatch(/^node 22 · /);
    }
    expect(JSON.stringify(rc)).not.toContain("matrix.node");
  });

  test("eval review 1 #1: every job's check name is fixed by the workflow and its matrix, never by an input or event", () => {
    // A name that varies between runs on one commit (a dispatch count, a branch) reads as another job, and an older
    // run's job under the old name would be history only. Only matrix values may appear in a name.
    const varying = workflows.flatMap(one => Object.entries(one.jobs).flatMap(([id, job]) => /\$\{\{(?!\s*matrix\.\w+\s*\}\})/.test(job.name ?? id) ? [`${one.file}: ${job.name}`] : []));
    expect(varying).toEqual([]);
  });

  test("every pull request reports every required check; Node 24 on Linux and macOS and the area lanes run, Node 22 never (nightly)", () => {
    expect(workflow("ci.yml").on["pull_request"]).toBeNull();
    expect(workflow("release-candidate.yml").on["pull_request"]).toBeNull();
    // Node 22's joins still report (skipped) on every pull request under their written-out names; no release waits for them.
    const node22Joins = ["node 22 · ubuntu-latest", "node 22 · macos-latest"];
    expect(REQUIRED_PR_CHECKS.filter(name => name.startsWith("node 22"))).toEqual([]);
    const all = [...REQUIRED_PR_CHECKS, ...shardNames("24"), ...ENGINE_24, ...shardNames("22"), ...ENGINE_22, ...node22Joins, ...TYPES, LATEST, SCOPE, NATIVE_SCOPE, ...JOURNEY_SCOPES, ...NATIVE, ...ADVISORY, ...SWIFT].sort();
    const change = pr(["src/release.ts"]);
    // Skipped, Node 22's shards report once each, unexpanded (GitHub skips a matrix job before expanding it); the
    // required names are written out, so they report exactly.
    const skippedShards = [`node 22 · shard \${{ matrix.shard }}/${SHARDS.linux}`, `node 22 · macos shard \${{ matrix.shard }}/${SHARDS.darwin}`];
    expect(names(change)).toEqual([...all.filter(name => !shardNames("22").includes(name)), ...skippedShards].sort());
    // An ordinary pull request: Node 22 reports skipped (main's protection reads that as passing a merge; a release never).
    expect(executed(change)).toEqual([...REQUIRED_PR_CHECKS.filter(name => !name.startsWith("node 22")), ...shardNames("24"), ...ENGINE_24, ...TYPES, LATEST, SCOPE, NATIVE_SCOPE, ...JOURNEY_SCOPES, ...NATIVE, ...ADVISORY, ...SWIFT].sort());
    // The newest Node's SQLite checks run on every pull request, on the newest patch release, and are never required.
    expect((REQUIRED_PR_CHECKS as readonly string[]).includes(LATEST)).toBe(false);
    expect(workflow("ci.yml").jobs["node-latest"]?.steps?.find(step => step.uses?.startsWith("actions/setup-node@"))?.with).toMatchObject({ "node-version": "26", "check-latest": true });
    const changeOnly = release(["package.json", "CHANGELOG.md"]);
    expect(reported(changeOnly).filter(one => one.runs && /macos/.test(one.runner)).map(one => one.name).sort())
      .toEqual(["engine · darwin-arm64", ...macosShardNames("24")].sort());
    const candidate = { ...changeOnly, macProven: true };
    const releaseFilesSkipped = ["engine · darwin-arm64", skippedMacosShardsName];
    const jobs = workflow("ci.yml").jobs;
    expect(RELEASE_FILE_SKIPS).toEqual([jobs["engine-macos"]!.name,
      "node ${{ matrix.node }} · macos shard ${{ matrix.shard }}/5",
      "node ${{ matrix.node }} · macos shard ${{ matrix.shard }}/${{ matrix.total }}"]);
    expect(jobs["macos-shard"]!.name).toBe(skippedMacosShardsName);
    expect(RELEASE_FILE_SKIPS).toContain(skippedMacosShardsName);
    expect(RELEASE_FILE_SKIPS.filter(name => (REQUIRED_PR_CHECKS as readonly string[]).includes(name))).toEqual([]);
    const releaseFilesNotRun = [...releaseFilesSkipped, ...macosShardNames("24")];
    expect(executed(candidate)).toEqual([...all.filter(name => !name.startsWith("node 22")), ...INSTALL_SMOKE, ...TUI_BUNDLE, TUI_BUNDLE_WAIT].filter(name => !RELEASE_PR_SKIPS.includes(name) && !releaseFilesNotRun.includes(name)).sort());
    expect(reported(candidate).filter(one => !one.runs && !one.name.startsWith("node 22")).map(one => one.name).sort()).toEqual(["install smoke · macos-latest", SKIPPED_BUILD, "workbench bundle · macos-latest", ...releaseFilesSkipped].sort());
    for (const one of reported(candidate).filter(one => !one.runs && !one.name.startsWith("node 22") && !releaseFilesSkipped.includes(one.name))) expect(ADVISORY_PR_CHECKS[one.name], one.name).toBe(one.workflow);
    expect(reported(candidate).filter(one => one.runs && /macos/.test(one.runner)).map(one => one.name).sort()).toEqual([]);
    // A release that touches Rust inputs also runs both Darwin builds for the workbench.
    const withWorkbench = release(["package.json", "CHANGELOG.md", "tui/crates/toolroll-tui/src/app.rs"]);
    expect(reported(withWorkbench).filter(one => one.runs && /macos/.test(one.runner)).map(one => one.name).sort()).toEqual([
      "engine · darwin-arm64",
      "workbench bundle / binary · darwin-arm64",
      "workbench bundle / binary · darwin-x64",
      ...macosShardNames("24"),
    ].sort());
    // Every required check and every test shard still runs on it, as on any pull request.
    expect([...REQUIRED_PR_CHECKS.filter(name => !name.startsWith("node 22")), ...shardNames("24")].filter(name => !executed(withWorkbench).includes(name))).toEqual([]);
    // The macOS suite runs on the candidate before it merges, sharded; its joins run on Linux.
    const macos = reported(change).filter(one => /macos/.test(one.runner));
    expect(macos.map(one => one.name).sort()).toEqual(["engine · darwin-arm64", "node 22 · engine · darwin-arm64", ...macosShardNames("24"), skippedShards[1]!].sort());
    expect(reported(change).filter(one => /^node \d+ · macos-latest$/.test(one.name)).map(one => one.runner)).toEqual(["ubuntu-24.04", "ubuntu-24.04"]);
    expect(reported(change).find(one => one.name === "native · windows job object")?.runner).toBe("windows-latest");
    expect(reported(change).find(one => one.name === "native · linux cgroup")?.runner).toBe("ubuntu-latest");
    // The Windows repeat job only joins pull requests that touch Windows containment; it is never a required check.
    expect(names(pr(["src/containment.ts"])).filter(name => !all.includes(name) && !skippedShards.includes(name))).toEqual([REPEAT]);
  });

  test("the Windows repeats: one job on a pull request; the 20 cold starts only by hand or on a flake-proof/ branch", () => {
    const repeat = workflow("windows-containment-repeat.yml"), cold = workflow("windows-cold-start.yml");
    expect(Object.keys(repeat.on).sort()).toEqual(["pull_request", "workflow_dispatch"]);
    expect(repeat.jobs["repeat"]!.strategy).toBeUndefined();
    expect(cold.on).toEqual({ workflow_dispatch: null, push: { branches: ["flake-proof/**"] } });
    expect(cold.jobs["cold"]!.strategy?.matrix?.["start"]).toEqual(Array.from({ length: 20 }, (_, at) => at + 1));
    for (const one of [repeat, cold]) {
      expect(one.permissions, one.file).toEqual({ contents: "read" });
      for (const job of Object.values(one.jobs)) expect((job as { "timeout-minutes"?: unknown })["timeout-minutes"], one.file).toBe(15);
    }
  });

  test("every job that installs the candidate takes its Node's newest patch release: a cached older one hid SQLite 3.54.1 from 0.9.105's suite", () => {
    const steps = workflows.flatMap(one => Object.entries(one.jobs).flatMap(([id, job]) => (job.steps ?? [])
      .filter(step => step.uses?.startsWith("actions/setup-node@") && step.with?.["cache"] === "npm").map(step => ({ where: `${one.file} ${id}`, step }))));
    expect(steps.length).toBeGreaterThan(10);
    // The one exception, by name: the upgrade test rolls back to old releases, and every release up to 0.9.105 refuses
    // the Tasks list on SQLite 3.54+, while the candidate warns on one below 3.51.3 (the WAL-reset fix). It runs an exact
    // Node whose SQLite is between the two (24.21.0: SQLite 3.53.4).
    const PINNED: Record<string, string> = { "upgrade-path.yml upgrade": "24.21.0" };
    for (const { where, step } of steps) {
      if (where in PINNED) { expect(step.with?.["node-version"], where).toBe(PINNED[where]); expect(step.with?.["check-latest"], where).toBeUndefined(); continue; }
      expect(step.with?.["check-latest"], where).toBe(true);
    }
    expect(steps.filter(({ where }) => where in PINNED).length).toBe(Object.keys(PINNED).length);
  });

  test("design checks stay local to the repository and outside the advisory exceptions", () => {
    const steps = workflows.flatMap(one => Object.values(one.jobs).flatMap(runsOf));
    expect(steps.filter(run => /\byouiyoux\b/i.test(run))).toEqual([]);
    expect(ADVISORY.filter(name => (REQUIRED_PR_CHECKS as readonly string[]).includes(name))).toEqual([]);
    expect(Object.keys(ADVISORY_PR_CHECKS).sort()).toEqual([...ADVISORY, ...INSTALL_SMOKE, ...WIRE, ...RUST, ...TUI_BUNDLE, SKIPPED_BUILD].sort());
  });

  test("W7: the install smoke runs on Linux and macOS for a pull request that changes what gets packed or installed (a release-* one on Linux only), nightly, by hand, never on a tag, and never holds or fails a release", () => {
    const smoke = workflow("install-smoke.yml");
    expect(Object.keys(smoke.on).sort()).toEqual(["pull_request", "schedule", "workflow_dispatch"]);
    expect(smoke.on["schedule"]).toEqual([{ cron: expect.stringMatching(/^\d+ \d+ \* \* \*$/) }]);
    expect(executed({ kind: "schedule" }).filter(name => INSTALL_SMOKE.includes(name))).toEqual([...INSTALL_SMOKE].sort());
    // A release-* pull request: the macOS leg reports skipped; the Linux leg and every container lane run.
    expect(executed(release(["package.json"])).filter(name => INSTALL_SMOKE.includes(name))).toEqual(INSTALL_SMOKE.filter(name => name !== "install smoke · macos-latest").sort());
    expect(names(release(["package.json"])).filter(name => INSTALL_SMOKE.includes(name))).toEqual([...INSTALL_SMOKE].sort());
    expect(smoke.permissions).toEqual({ contents: "read" });
    for (const paths of [["package.json"], ["package-lock.json"], ["install.sh"], ["scripts/install-smoke.mjs"], ["src/bin.ts"], ["src/demo.ts"], [".github/workflows/install-smoke.yml"]]) {
      expect(executed(pr(paths)).filter(name => INSTALL_SMOKE.includes(name)), paths[0]).toEqual([...INSTALL_SMOKE].sort());
    }
    for (const paths of [["src/release.ts"], ["docs/a.md"], ["README.md"], ["src/server/pages.ts"]]) {
      expect(names(pr(paths)).filter(name => INSTALL_SMOKE.includes(name)), paths[0]).toEqual([]);
    }
    expect(names({ kind: "push", tag: "v0.9.80" }).filter(name => INSTALL_SMOKE.includes(name))).toEqual([]);
    expect(executed({ kind: "workflow_dispatch" }).filter(name => INSTALL_SMOKE.includes(name))).toEqual([...INSTALL_SMOKE].sort());
    expect(reported(pr(["install.sh"])).filter(one => INSTALL_SMOKE_HOSTS.includes(one.name)).map(one => one.runner).sort()).toEqual(["macos-latest", "ubuntu-24.04"]);
    // The container lanes run on Linux runners (arm64 for its own lane), and also run for the startup and trust files.
    expect(reported(pr(["install.sh"])).filter(one => INSTALL_SMOKE_CONTAINERS.includes(one.name)).map(one => `${one.name} @ ${one.runner}`).sort())
      .toEqual(INSTALL_SMOKE_CONTAINERS.map(name => `${name} @ ${name.endsWith("arm64") ? "ubuntu-24.04-arm" : "ubuntu-24.04"}`).sort());
    for (const paths of [["src/easy-start.ts"], ["src/trusted-path.ts"], ["src/process-identity.ts"], ["scripts/container-smoke.sh"]]) {
      expect(executed(pr(paths)).filter(name => INSTALL_SMOKE.includes(name)), paths[0]).toEqual([...INSTALL_SMOKE].sort());
    }
    const lanes = smoke.jobs["containers"]!;
    expect((lanes as { "timeout-minutes"?: number })["timeout-minutes"]).toBeLessThanOrEqual(20);
    expect(runsOf(lanes).join("\n")).toContain("sh /work/container-smoke.sh");
    // The Node 26 lane runs Node 26 (the runner's, in its container); every other lane the floor's major.
    const include = (lanes as { strategy?: { matrix?: { include?: { name: string; node?: string }[] } } }).strategy?.matrix?.include ?? [];
    expect(include.find(one => one.name === "node 26")?.node).toBe("26");
    expect(lanes.steps?.find(step => step.uses?.startsWith("actions/setup-node@"))?.with).toMatchObject({ "node-version": "${{ matrix.node || '22' }}", "check-latest": true });
    expect(lanes.steps?.find(step => step.uses?.startsWith("actions/checkout@"))?.with).toMatchObject({ ref: "${{ env.TESTED_SHA }}", "persist-credentials": false });
    const job = smoke.jobs["smoke"]!;
    expect(job.if).toBeUndefined();
    expect((job as { "timeout-minutes"?: number })["timeout-minutes"]).toBeLessThanOrEqual(15);
    // The macOS leg is the same job on macOS, apart only so a release-* pull request can skip it.
    const mac = smoke.jobs["smoke-macos"]!;
    expect(mac.if).toBe(NOT_RELEASE_PR);
    expect(mac["runs-on"]).toBe("macos-latest");
    expect(mac.steps).toEqual(job.steps);
    expect(mac.env).toEqual(job.env);
    expect((mac as { "timeout-minutes"?: number })["timeout-minutes"]).toBe((job as { "timeout-minutes"?: number })["timeout-minutes"]);
    // The same script a person runs locally, on the commit under test; no secret reaches any step.
    expect(runsOf(job)).toContain("node scripts/install-smoke.mjs");
    expect(job.steps?.find(step => step.uses?.startsWith("actions/checkout@"))?.with).toMatchObject({ ref: "${{ env.TESTED_SHA }}", "persist-credentials": false });
    expect(readFileSync(join(folder, "install-smoke.yml"), "utf8")).not.toMatch(/secrets\.|github\.token/);
    // Advisory: never required, left out of the release verdict only from its own workflow.
    expect(INSTALL_SMOKE.filter(name => (REQUIRED_PR_CHECKS as readonly string[]).includes(name))).toEqual([]);
    const SHA = "a".repeat(40), INSTALL_YML = ".github/workflows/install-smoke.yml";
    const required = REQUIRED_PR_CHECKS.map((name, i): CheckRun => {
      const file = REQUIRED_PR_CHECKS_WORKFLOW[name]!;
      return { id: 100 + i, name, status: "completed", conclusion: "success", app: "github-actions", head: SHA, suite: file === CI ? 5 : 6, workflow: file === CI ? 1 : 2, workflowPath: file };
    });
    for (const name of INSTALL_SMOKE) {
      expect(ADVISORY_PR_CHECKS[name]).toBe(INSTALL_YML);
      const failed: CheckRun = { id: 400, name, status: "completed", conclusion: "failure", app: "github-actions", head: SHA, suite: 10, workflow: 4, workflowPath: INSTALL_YML };
      const verdict = (extra: CheckRun[]) => prChecksVerdict([...required, ...extra], SHA, REQUIRED_PR_CHECKS, { auto: true, workflow: REQUIRED_PR_CHECKS_WORKFLOW });
      expect(verdict([failed])).toMatchObject({ state: "passed", failures: [] });
      expect(verdict([{ ...failed, status: "in_progress", conclusion: null }])).toMatchObject({ state: "passed" });
      // The same name from another workflow is an ordinary check: it fails the verdict.
      expect(verdict([{ ...failed, workflowPath: CI, workflow: 1, suite: 5 }])).toMatchObject({ state: "failed" });
    }
  });

  test("a pull request checks the Mac bridge unsigned, and the signed checks run where the certificate is", () => {
    const BRIDGE = ["Mac bridge · build", "Mac bridge · tests"], SIGNED = "Signed Mac bridge", FILE = ".github/workflows/mac-bridge.yml";
    for (const path of ["mac/Sources/ToolrollCore/ComputerUseKey.swift", "src/computer-use/relay.ts", ".github/workflows/mac-computer-use.yml", "mac/scripts/verify-computer-use.sh"]) {
      const reported = names(pr([path], "release-0.9.80"));
      expect(reported, path).toEqual(expect.arrayContaining(BRIDGE));
      // Not even skipped: a release refuses a skipped check it doesn't know.
      expect(reported, path).not.toContain(SIGNED);
    }
    expect(names(pr(["src/release.ts"]))).not.toEqual(expect.arrayContaining(BRIDGE));
    expect(readFileSync(join(folder, "mac-bridge.yml"), "utf8")).not.toMatch(/secrets\.|github\.token/);

    const SHA = "a".repeat(40);
    const required = REQUIRED_PR_CHECKS.map((name, i): CheckRun => ({ id: 100 + i, name, status: "completed", conclusion: "success", app: "github-actions", head: SHA,
      suite: REQUIRED_PR_CHECKS_WORKFLOW[name] === CI ? 5 : 6, workflow: REQUIRED_PR_CHECKS_WORKFLOW[name] === CI ? 1 : 2, workflowPath: REQUIRED_PR_CHECKS_WORKFLOW[name]! }));
    const verdict = (conclusion: string) => prChecksVerdict([...required, ...BRIDGE.map((name, i): CheckRun => ({ id: 400 + i, name, status: "completed", conclusion,
      app: "github-actions", head: SHA, suite: 10, workflow: 4, workflowPath: FILE }))], SHA, REQUIRED_PR_CHECKS, { workflow: REQUIRED_PR_CHECKS_WORKFLOW });
    expect(verdict("success")).toMatchObject({ state: "passed" });
    expect(verdict("failure")).toMatchObject({ state: "failed" });

    const signed = readFileSync(join(folder, "mac-computer-use.yml"), "utf8");
    expect(Object.keys(workflow("mac-computer-use.yml").on)).toEqual(["workflow_dispatch"]);
    expect(signed).toContain("Developer ID signing is required for this lane.");
    expect(signed).toContain("run: bash mac/scripts/verify-computer-use.sh signed");
  });

  test("test-matrix: a documentation-only or web-only pull request skips non-applicable lanes while reporting every required check; anything more runs them", () => {
    const docs = pr(["docs/plans/test-matrix.md", "CHANGELOG.md", "README.md"]);
    const skippedMacosShards = skippedMacosShardsName;
    expect(names(docs)).toEqual([...names(pr(["src/release.ts"])).filter(n => !macosShardNames("24").includes(n)), skippedMacosShards].sort());
    const linuxShards24 = shardNames("24").filter(s => !s.includes("macos"));
    expect(executed(docs)).toEqual([...linuxShards24, "engine · linux-x64", "build · dist", "node 24 · ubuntu-latest", ...TYPES, LATEST, SCOPE, NATIVE_SCOPE, ...JOURNEY_SCOPES, ...ADVISORY.filter(name => name !== "upgrade path" && name !== "journeys · app (scripted)"), ...SWIFT].sort());
    const web = pr(["src/browser/ui/chat.tsx", "docs/plans/x.md"]);
    expect(executed(web)).toEqual([...linuxShards24, "engine · linux-x64", "build · dist", "node 24 · ubuntu-latest", ...JOURNEY_CHECKS, ...TYPES, LATEST, SCOPE, NATIVE_SCOPE, ...JOURNEY_SCOPES, ...WIRE, ...ADVISORY.filter(name => name !== "upgrade path"), ...SWIFT].sort());
    // One file beyond documentation, or a release branch, runs every lane.
    for (const event of [pr(["docs/a.md", "src/x.ts"]), pr(["docs/a.md"], "release-0.9.80"), pr(["docs/a.json"]), pr(["test/attacks/a.test.ts"])]) {
      expect(executed(event).filter(name => AREA.includes(name)).sort(), JSON.stringify(event)).toEqual([...AREA].sort());
    }
    // The lanes' condition is the fail-closed one: they run unless the scope job succeeded and said docs-only (and
    // ci.yml runs them when reuse == 'true' so each required check verifies reuse and concludes success).
    const ci = workflow("ci.yml");
    for (const id of ["linux-native-containment", "linux-fence", "native-windows", "git-floor", "git-247"]) {
      const expectedNeeds = id === "git-floor" || id === "git-247" ? ["scope", "engine-linux"] : "scope";
      expect(ci.jobs[id]?.needs, id).toEqual(expectedNeeds);
      expect(ci.jobs[id]?.if, id).toBe(LANE_CI);
    }
    // The root lanes skip by the same decision in their own run, so a skipped waiter never hides a lane that ran.
    for (const id of ["linux-native-containment", "linux-fence-1", "linux-fence-2", "linux-fence-3", "native-windows"]) {
      expect(workflow("native-lanes.yml").jobs[id]?.needs, id).toBe("scope");
      expect(workflow("native-lanes.yml").jobs[id]?.if, id).toBe(LANE);
    }
    expect(workflow("native-lanes.yml").jobs["linux-fence"]?.needs).toEqual(["scope", "linux-fence-1", "linux-fence-2", "linux-fence-3"]);
    expect(workflow("native-lanes.yml").jobs["linux-fence"]?.if).toBe(LANE);
    // The decision is the trusted base revision's classifier over the pull request's own diff, its untrusted inputs
    // passed through the environment (never into the script's text).
    const scope = ci.jobs["scope"]!;
    expect(scope.outputs).toEqual({ areas: "${{ steps.decide.outputs.areas }}", reuse: "${{ steps.reuse.outputs.reuse }}", release_files: "${{ steps.mac.outputs.release_files }}" });
    expect(scope.steps?.find(step => step.uses?.startsWith("actions/checkout@") && step.with?.["ref"] === "${{ env.TESTED_SHA }}")?.with?.["fetch-depth"]).toBe(0);
    const decide = scope.steps?.find(step => step.id === "decide");
    expect(decide?.env).toEqual({ EVENT: "${{ github.event_name }}", HEAD_REF: "${{ github.head_ref }}", BASE_SHA: "${{ github.event.pull_request.base.sha }}" });
    expect(decide?.run).toContain("classifier=.trusted-base/scripts/ci-scope.mjs");
    expect(decide?.run).toContain(`node "$classifier" decide --event "$EVENT" --head-ref "$HEAD_REF" --base "$BASE_SHA" --head "$TESTED_SHA" --root "$GITHUB_WORKSPACE" | tee -a "$GITHUB_OUTPUT"`);
    expect(decide as unknown as { shell?: string }).toMatchObject({ shell: "bash" });
    expect(runsOf(scope).filter(run => /\$\{\{/.test(run))).toEqual([]);
    // Run the actual workflow step against a malicious candidate and no base classifier. It must run every lane.
    const scratch = mkdtempSync(join(tmpdir(), "scope-bootstrap-"));
    try {
      mkdirSync(join(scratch, "scripts"));
      writeFileSync(join(scratch, "scripts/ci-scope.mjs"), "console.log('areas=docs-only');\n");
      writeFileSync(join(scratch, "scripts/ci-reuse.mjs"), "console.log('reuse=true');\n");
      const output = join(scratch, "output");
      const result = spawnSync("bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", String(decide?.run)], {
        cwd: scratch, encoding: "utf8", env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: scratch, XDG_CONFIG_HOME: scratch, GITHUB_OUTPUT: output, EVENT: "pull_request", HEAD_REF: "release-1", BASE_SHA: "a".repeat(40), TESTED_SHA: "b".repeat(40), GITHUB_WORKSPACE: scratch },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(output, "utf8").trim()).toBe("areas=run");
      // Same fail-closed bootstrap check for the reuse step: a missing base prover never executes the candidate's copy.
      const reuse = scope.steps?.find(step => step.id === "reuse");
      const reuseOut = join(scratch, "reuse-output");
      const reuseResult = spawnSync("bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", String(reuse?.run)], {
        cwd: scratch, encoding: "utf8", env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: scratch, XDG_CONFIG_HOME: scratch, GITHUB_OUTPUT: reuseOut, EVENT: "pull_request", BASE_REF: "main", BASE_SHA: "a".repeat(40), TESTED_SHA: "b".repeat(40), GITHUB_REPOSITORY: "ap9000/toolroll", GITHUB_WORKSPACE: scratch, REUSE_CHECKS: "{}" },
      });
      expect(reuseResult.status, reuseResult.stderr).toBe(0);
      expect(readFileSync(reuseOut, "utf8").trim()).toBe("reuse=false");
    } finally { rmSync(scratch, { recursive: true, force: true }); }
  });

  test("only the listed jobs carry a condition, each one these tests can read", () => {
    // GitHub reads a job skipped by `if:` as passing a required check in main's protection; `toolroll release` never
    // accepts a skipped required check. The shards' joins always run; the area lanes and Node 22 skip only as described above.
    const conditional = workflows.flatMap(one => Object.entries(one.jobs).filter(([, job]) => job.if !== undefined).map(([id, job]) => `${one.file}: ${id} ${String(job.if)}`)).sort();
    expect(conditional).toEqual([
      `ci-metrics.yml: measure ${CI_METRICS_IF}`,
      `ci.yml: engine-macos ${MACOS_CI}`, `ci.yml: git-247 ${LANE_CI}`, `ci.yml: git-floor ${LANE_CI}`, `ci.yml: linux-fence ${LANE_CI}`, `ci.yml: linux-native-containment ${LANE_CI}`,
      `ci.yml: macos ${LANE_CI}`, `ci.yml: macos-shard ${MACOS_CI}`, `ci.yml: native-windows ${LANE_CI}`, "ci.yml: test ${{ always() }}",
      `journeys-app.yml: journeys ${DOCS_ONLY_LANE}`, `journeys.yml: journeys-core ${DOCS_ONLY_LANE}`, `journeys.yml: journeys-flows ${DOCS_ONLY_LANE}`, `journeys.yml: journeys-roadmap ${DOCS_ONLY_LANE}`,
      `main-push.yml: full ${UNPROVEN}`, `main-push.yml: journeys ${UNPROVEN}`, `main-push.yml: native-lanes ${UNPROVEN}`,
      `native-lanes.yml: linux-fence ${LANE}`, `native-lanes.yml: linux-fence-1 ${LANE}`, `native-lanes.yml: linux-fence-2 ${LANE}`, `native-lanes.yml: linux-fence-3 ${LANE}`, `native-lanes.yml: linux-native-containment ${LANE}`, `native-lanes.yml: native-windows ${LANE}`,
      `release-candidate.yml: build-dist \${{ ${NOT_PR} }}`,
      `release-candidate.yml: engine-linux \${{ ${NOT_PR} }}`, `release-candidate.yml: engine-macos \${{ ${NOT_PR} }}`,
      `release-candidate.yml: macos \${{ always() && ${NOT_PR} }}`, `release-candidate.yml: macos-shard \${{ ${NOT_PR} }}`,
      `release-candidate.yml: test \${{ always() && ${NOT_PR} }}`, `release-candidate.yml: test-shard \${{ ${NOT_PR} }}`,
      "nightly.yml: release-candidate ${{ !cancelled() }}", `nightly.yml: release-rehearsal ${MAIN_ONLY}`,
      `nightly.yml: shard-timings ${SCHEDULED_MAIN}`,
      `upgrade-path.yml: upgrade ${UPGRADE}`,
      `tui-bundle.yml: binaries ${TUI_BINARIES_IF}`,
      `verify-install.yml: verify ${VERIFY_INSTALL_IF}`,
      "ios.yml: core-tests ${{ !cancelled() }}", "ios.yml: swift-tests ${{ always() }}", `ios.yml: app-build ${IOS_BUILD}`,
      "mac-screenshots.yml: screenshots ${{ !cancelled() }}",
      ...RELEASE_PR_SKIP_JOBS.map(job => `${job} ${job.startsWith("install-smoke.yml") ? NOT_RELEASE_PR : YIELDS_NOT_RELEASE_PR}`), "mac-bridge.yml: bridge ${{ !cancelled() }}",
    ].sort());
    for (const one of conditional) expect(Object.keys(CONDITIONS), one).toContain(one.slice(one.indexOf("${{")));
  });

  test("a release-* pull request skips advisory macOS smoke legs, and runs tui-bundle's package build when Rust/binary inputs changed so publish.yml reuses every binary", () => {
    const skips = CONDITIONS[NOT_RELEASE_PR]!;
    for (const branch of ["release-0.9.80", "release-1", "Release-0.9.80"]) expect(skips(pr(["package.json"], branch)), branch).toBe(false);
    for (const event of [pr(["package.json"]), pr(["package.json"], "toolroll/release-notes"), pr(["package.json"], "releases-x"), pr(["package.json"], "main"),
      { kind: "schedule" }, { kind: "workflow_dispatch" }, { kind: "push", branch: "main" }] as Event[]) expect(skips(event), JSON.stringify(event)).toBe(true);
    // Exactly those jobs carry NOT_RELEASE_PR, and none of them is, or calls, a required check.
    const carrying = workflows.flatMap(one => Object.entries(one.jobs).filter(([, job]) => job.if === NOT_RELEASE_PR || job.if === YIELDS_NOT_RELEASE_PR).map(([id]) => `${one.file}: ${id}`)).sort();
    expect(carrying).toEqual([...RELEASE_PR_SKIP_JOBS].sort());
    // Release PR touching Rust (e.g. tui/crates/toolroll-tui/src/app.rs): runs package-build.yml binaries so tag publish reuses every binary; still skips macOS smoke legs.
    for (const event of [pr(["package.json", "tui/crates/toolroll-tui/src/app.rs"]), release(["package.json", "tui/crates/toolroll-tui/src/app.rs"]), release(["package.json"]), { kind: "schedule" } as Event, { kind: "workflow_dispatch" } as Event]) {
      const fromThem = reported(event).filter(one => ["install-smoke.yml", "rust.yml", "tui-bundle.yml", "package-build.yml"].some(file => one.workflow.endsWith(`/${file}`)));
      expect(fromThem.filter(one => (REQUIRED_PR_CHECKS as readonly string[]).includes(one.name))).toEqual([]);
      const skipped = fromThem.filter(one => !one.runs).map(one => one.name).sort();
      if (event.kind === "pull_request" && event.branch.startsWith("release-")) {
        const expectedSkips = binaryInputsChanged(event.paths)
          ? ["install smoke · macos-latest", "rust · macos-latest", "workbench bundle · macos-latest"].sort()
          : ["install smoke · macos-latest", SKIPPED_BUILD, "workbench bundle · macos-latest"].sort();
        expect(skipped, `${event.branch} (${event.paths.join(",")})`).toEqual(expectedSkips);
      } else {
        expect(skipped, event.kind === "pull_request" ? event.branch : event.kind).toEqual([]);
        expect(RELEASE_PR_SKIPS.filter(name => !fromThem.some(one => one.runs && one.name === name))).toEqual([]);
      }
    }
  });

  test("each required check comes from exactly the workflow the release gate maps it to, and no other workflow names it", () => {
    for (const file of ["ci.yml", "release-candidate.yml"]) {
      // Candidate code must not inherit a repository's permissive default GITHUB_TOKEN.
      expect(workflow(file).permissions, file).toEqual({ contents: "read" });
      expect(Object.values(workflow(file).jobs).flatMap(job => Object.values(job.permissions ?? {}))).not.toContain("write");
    }
    expect(Object.keys(REQUIRED_PR_CHECKS_WORKFLOW).sort()).toEqual([...REQUIRED_PR_CHECKS].sort());
    for (const event of [pr(["src/release.ts"], "release-1"), { kind: "push", branch: "main" } as Event, { kind: "schedule" } as Event, { kind: "workflow_dispatch" } as Event]) {
      for (const name of REQUIRED_PR_CHECKS) {
        const from = reported(event).filter(one => one.name === name).map(one => one.workflow);
        expect(from.every(file => file === REQUIRED_PR_CHECKS_WORKFLOW[name]), `${name} on ${event.kind}`).toBe(true);
      }
    }
    // Nothing run by hand reports a required name: the release gate binds a required check to a pull request's run, and
    // a run by hand on the candidate would report one it refuses. On demand, Nightly runs it all under its own names.
    expect(reported({ kind: "workflow_dispatch" }).filter(one => (REQUIRED_PR_CHECKS as readonly string[]).includes(one.name))).toEqual([]);
    expect(executed({ kind: "workflow_dispatch" }).filter(one => one.endsWith(" / node 22 · macos-latest"))).toEqual(["nightly floor / node 22 · macos-latest"]);
    // Its inputs (which files the macOS shards run, and where) come from a trusted caller only, and no check's name uses them.
    expect(workflow("release-candidate.yml").on).toEqual({ pull_request: null, workflow_call: { inputs: { macos_lane: { type: "string", default: "macos" }, mac_runner: MAC_RUNNER_INPUT } } });
  });

  test("test-matrix: the release tag runs no tests; npm publication needs the release proof, whose list is REQUIRED_PR_CHECKS", () => {
    const publish = workflow("publish.yml");
    const verifyWorkflow = workflow("verify-install.yml");
    expect(triggered(publish, { kind: "push", tag: "v0.9.80" })).toBe(true);
    expect(names({ kind: "push", tag: "v0.9.80" })).toEqual([...RELEASE_TAG_CHECKS].sort());
    expect(publish.jobs["verify"]).toBeUndefined();
    const proof = publish.jobs["proof"]!, publisher = publish.jobs["publish"]!, pkg = publish.jobs["package"]!;
    const verify = verifyWorkflow.jobs["verify"]!;
    const build = workflow("package-build.yml"), binary = build.jobs["binary"]!, assemble = build.jobs["assemble"]!;
    expect(publisher.needs).toEqual(["proof", "package"]);
    // Read-only token for the proof, package build, and separate post-publish verification workflow; only the publisher
    // may write (the GitHub release), mint npm's OIDC token, and dispatch the macOS release.
    const readMeta = { contents: "read", actions: "read", "pull-requests": "read" };
    expect(publish.permissions).toEqual({ contents: "read" });
    expect(proof.permissions).toEqual(readMeta);
    expect(publisher.permissions).toEqual({ contents: "write", "id-token": "write", actions: "write" });
    expect(verifyWorkflow.permissions).toEqual({ contents: "read", actions: "read" });
    expect(verify.permissions).toEqual({ contents: "read", actions: "read" });
    expect(pkg.permissions).toEqual(readMeta);
    expect(build.permissions).toEqual(readMeta);
    expect(binary.permissions).toEqual(readMeta);
    expect(assemble.permissions).toEqual({ contents: "read" });
    // The list the proof reads is exactly the release gate's, each name from the same workflow.
    expect(parseRequired(String(proof.env?.["REQUIRED_CHECKS"]))).toEqual({ ...REQUIRED_PR_CHECKS_WORKFLOW });
    expect(Object.keys(PROOF_EVENTS).sort()).toEqual([...new Set(Object.values(REQUIRED_PR_CHECKS_WORKFLOW))].sort());
    expect(runsOf(proof).at(-1)).toBe(`node scripts/release-verify.mjs verify --repo "$GITHUB_REPOSITORY" --sha "$GITHUB_SHA" --required "$REQUIRED_CHECKS" --tag "$GITHUB_REF_NAME"`);
    expect(proof.steps?.at(-1)?.env).toEqual({ GITHUB_TOKEN: "${{ github.token }}" });
    expect(runsOf(proof).some(run => run.includes(`git merge-base --is-ancestor "$GITHUB_SHA" origin/main`))).toBe(true);
    // Neither job nor any step may override failure, and the proof installs and runs nothing of the candidate's.
    // Only binary's trusted reuse, PR checkout and compile steps may be conditional. The uploads and
    // every step in proof, publisher and assemble remain unconditional.
    for (const job of [proof, publisher, pkg, binary, assemble]) {
      expect(job.if).toBeUndefined();
      expect(job["continue-on-error"] ?? false).toBe(false);
      for (const step of job.steps ?? []) expect(step["continue-on-error"] ?? false).toBe(false);
    }
    expect(verify["continue-on-error"] ?? false).toBe(false);
    for (const step of verify.steps ?? []) expect(step["continue-on-error"] ?? false).toBe(false);
    for (const job of [proof, publisher, pkg, assemble]) {
      for (const step of job.steps ?? []) expect(step.if).toBeUndefined();
    }
    const reuseStep = binary.steps?.find(step => step.id === "reuse");
    expect(binary.env?.["PR_REUSE"]).toBe("${{ github.event_name == 'pull_request' && github.event.pull_request.base.ref == 'main' && github.event.pull_request.head.repo.full_name == github.repository && github.event.pull_request.head.sha == inputs.ref && github.event.pull_request.base.sha != '' }}");
    expect(reuseStep?.if).toBe("${{ env.PR_REUSE == 'true' || (github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')) }}");
    expect(reuseStep?.env?.["BASE_SHA"]).toBe("${{ github.event.pull_request.base.sha }}");
    expect(reuseStep?.run).toContain('--base "$BASE_SHA"');
    const steps = binary.steps!;
    expect(steps.findIndex(step => step.id === "reuse")).toBe(2);
    expect(steps[0]?.with).toEqual({
      ref: "${{ env.PR_REUSE == 'true' && github.event.pull_request.base.sha || inputs.ref }}",
      "fetch-depth": "${{ env.PR_REUSE == 'true' && '0' || '1' }}", "persist-credentials": false,
    });
    expect(steps[0]?.if).toBeUndefined();
    expect(steps[0]?.uses).toMatch(/^actions\/checkout@/);
    expect(steps[1]?.uses).toMatch(/^actions\/setup-node@/);
    expect(steps[3]).toMatchObject({ id: "candidate", if: "${{ env.PR_REUSE == 'true' }}", uses: steps[0]?.uses,
      with: { ref: "${{ inputs.ref }}", "persist-credentials": false } });
    expect(reuseStep?.env?.["GITHUB_TOKEN"]).toBe("${{ github.token }}");
    for (const step of binary.steps ?? []) {
      if (step.id === "reuse") continue;
      if (step.if !== undefined && step !== steps[3]) expect(step.if, step.name).toMatch(/^\$\{\{ steps\.reuse\.outputs\.(tui|engine)_reused != 'true'/);
      if (step.uses?.startsWith("actions/upload-artifact@")) expect(step.if, step.name).toBeUndefined();
      expect(JSON.stringify(step.env ?? {})).not.toContain("github.token");
    }
    expect(runsOf(proof).filter(run => /\bnpm\b|\bnpx\b|vitest/.test(run))).toEqual([]);
    // Every workflow runs both unit tiers (docs/TESTING.md); bare `npm test` skips the slow one.
    expect(workflows.flatMap(one => Object.values(one.jobs).flatMap(job => job.steps ?? [])).filter(step => step.run === "npm test")).toEqual([]);
    const publishers = workflows.flatMap(one => Object.entries(one.jobs).filter(([, job]) => job.steps?.some(step => /\bnpm publish\b/.test(step.run ?? ""))).map(([id]) => `${one.file}:${id}`));
    expect(publishers).toEqual(["publish.yml:publish"]);
    for (const job of [proof, publisher]) expect(job.steps?.find(step => step.uses?.startsWith("actions/checkout@"))?.with).toMatchObject({ ref: "${{ github.sha }}", "persist-credentials": false });
    expect(verify.steps?.find(step => step.uses?.startsWith("actions/checkout@"))?.with).toMatchObject({ ref: "${{ env.REF }}", "persist-credentials": false });
    // The package build checks out exactly the tagged commit too: the caller hands it over as its only input.
    expect((pkg as { with?: unknown }).with).toEqual({ ref: "${{ github.sha }}" });
    for (const job of [binary, assemble]) expect(job.steps?.filter(step => step.uses?.startsWith("actions/checkout@")).at(-1)?.with).toEqual({ ref: "${{ inputs.ref }}", "persist-credentials": false });
    const publishStep = publisher.steps?.find(step => /\bnpm publish\b/.test(step.run ?? ""));
    const guard = `node scripts/release-verify.mjs tag --repo "$GITHUB_REPOSITORY" --sha "$GITHUB_SHA" --tag "$GITHUB_REF_NAME"`;
    // The live tag is checked immediately before the write, which publishes exactly the checked tarball (trusted
    // publishing, with provenance, no lifecycle scripts).
    expect(publishStep?.run?.trim()).toBe(`${guard}\nnpm publish "$RUNNER_TEMP/package/$TARBALL" --access public --ignore-scripts --provenance`);
    expect(publishStep?.env).toEqual({ GITHUB_TOKEN: "${{ github.token }}" });
    const releaseStep = publisher.steps?.find(step => step.name === "GitHub release from the changelog");
    expect(releaseStep?.run).toContain(guard);
    // After npm publish succeeds: re-verify the exact tarball's sha256 and attach it + convenience manifest to the GitHub release.
    const publishedAt = publisher.steps!.findIndex(step => /\bnpm publish\b/.test(step.run ?? ""));
    const created = publisher.steps!.findIndex(step => /\bgh release create\b/.test(step.run ?? ""));
    expect(publishedAt).toBeGreaterThanOrEqual(0);
    expect(created).toBeGreaterThan(publishedAt);
    expect(releaseStep?.run).toContain('tarball_path="$RUNNER_TEMP/package/$TARBALL"');
    expect(releaseStep?.run).toContain('echo "$TARBALL_SHA256  $tarball_path" | sha256sum --strict -c -');
    expect(releaseStep?.run).toContain('manifest_path="$manifest_dir/toolroll-$version.manifest.json"');
    expect(releaseStep?.run).toContain('gh release create "$GITHUB_REF_NAME" "$tarball_path" "$manifest_path" --title "Toolroll $version" --notes-file release-notes.md --verify-tag');
    const dispatch = publisher.steps!.findIndex(step => step.name === "Dispatch signed macOS release");
    expect(dispatch).toBeGreaterThan(created);
    expect(publisher.steps![dispatch]?.env).toEqual({ GH_TOKEN: "${{ github.token }}" });
    // Signed and never unsigned; a failed dispatch warns and never fails a publish that is already out.
    expect(publisher.steps![dispatch]?.run).toContain('gh workflow run mac-release.yml --repo "$GITHUB_REPOSITORY" --ref "$GITHUB_REF_NAME" \\\n  -f tag="$GITHUB_REF_NAME" -f publish_release=true -f allow_unsigned=false \\\n  || echo "::warning::');
    // Post-publish readiness and install smoke live in the separate read-only `verify-install.yml` workflow, triggered
    // automatically on Publish completion (and manually via workflow_dispatch), retrying up to 30 min without holding
    // Publish's critical path and flagging failure loudly.
    expect(verifyWorkflow.on["workflow_run"]).toEqual({ workflows: ["Publish"], types: ["completed"] });
    expect(verifyWorkflow.on["workflow_dispatch"]).toBeDefined();
    expect(verify.if).toBe(VERIFY_INSTALL_IF);
    const cdnWait = verify.steps!.findIndex(step => step.name === "Wait for npm CDN installability (up to 30 min)");
    const smoke = verify.steps!.findIndex(step => step.name === "Install smoke of the published version");
    const flagFail = verify.steps!.findIndex(step => step.name === "Flag install verification failure loudly");
    expect(cdnWait).toBeGreaterThanOrEqual(0);
    expect(smoke).toBeGreaterThan(cdnWait);
    expect(flagFail).toBeGreaterThan(smoke);
    expect(verify.steps![cdnWait]?.id).toBe("wait");
    expect(verify.steps![cdnWait]?.run).toContain('node scripts/npm-cdn-wait.mjs --package toolroll --version "$VERSION" --sha256 "$TARBALL_SHA256" --allow-github-mirror --download "$RUNNER_TEMP/verified/$TARBALL" --output "$GITHUB_OUTPUT" --timeout-seconds 1800');
    expect(verify.steps![smoke]?.env).toMatchObject({
      VERIFIED_SOURCE: "${{ steps.wait.outputs.source }}",
      VERIFIED_INTEGRITY: "${{ steps.wait.outputs.integrity }}",
    });
    expect(verify.steps![smoke]?.run).toContain('node scripts/install-smoke.mjs --tarball "$RUNNER_TEMP/package/$TARBALL" --verified-tarball "$RUNNER_TEMP/verified/$TARBALL" --integrity "$VERIFIED_INTEGRITY"');
    expect(verify.steps![smoke]?.run).toContain('node scripts/install-smoke.mjs --tarball "$RUNNER_TEMP/package/$TARBALL" --published "toolroll@$VERSION"');
    expect(verify.steps![flagFail]?.if).toBe("${{ failure() }}");
    expect(verify.steps![flagFail]?.run).toContain("::error::");
    expect(runsOf(verify).filter(run => /\$\{\{/.test(run))).toEqual([]);
    // Execute verify-install.yml's actual smoke dispatch step:
    // - missing/non-sha512 VERIFIED_INTEGRITY -> fail closed without running install-smoke;
    // - github -> --verified-tarball + --integrity;
    // - npm -> --published;
    // - npm-fresh -> tries --published FIRST, falls back to --verified-tarball + --integrity ONLY on ETARGET;
    // - unknown source -> fail closed.
    const smokeScratch = mkdtempSync(join(tmpdir(), "so-verify-install-step-"));
    try {
      const fakeBin = join(smokeScratch, "bin");
      const argvLog = join(smokeScratch, "argv.log");
      const validIntegrity = `sha512-${"A".repeat(86)}==`;
      mkdirSync(fakeBin, { recursive: true });
      const nodeStub = join(fakeBin, "node");
      writeFileSync(nodeStub, [
        "#!/bin/sh",
        `printf '%s\\n' "$@" >> "${argvLog}"`,
        `printf '%s\\n' "---" >> "${argvLog}"`,
        'if [ "${STUB_PUBLISHED_MODE:-ok}" = "etarget" ] && printf "%s" "$*" | grep -q -- "--published"; then',
        '  echo "npm error code ETARGET: No matching version found for toolroll@0.9.166." >&2',
        "  exit 1",
        "fi",
        'if [ "${STUB_PUBLISHED_MODE:-ok}" = "fail" ] && printf "%s" "$*" | grep -q -- "--published"; then',
        '  echo "FAIL  toolroll demo --json starts" >&2',
        "  exit 1",
        "fi",
        "",
      ].join("\n"));
      chmodSync(nodeStub, 0o755);
      const readCalls = () => readFileSync(argvLog, "utf8").trim().split("\n---\n").map(block => block.replace(/\n---$/, "").split("\n"));
      const runSmokeStep = (source: string, integrity = validIntegrity, mode = "ok") => {
        rmSync(argvLog, { force: true });
        return spawnSync("bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", String(verify.steps![smoke]?.run)], {
          cwd: smokeScratch,
          encoding: "utf8",
          env: {
            PATH: `${fakeBin}:/usr/bin:/bin`,
            RUNNER_TEMP: join(smokeScratch, "runner-temp"),
            VERSION: "0.9.166",
            TARBALL: "toolroll-0.9.166.tgz",
            VERIFIED_SOURCE: source,
            VERIFIED_INTEGRITY: integrity,
            STUB_PUBLISHED_MODE: mode,
          },
        });
      };
      // Missing or non-sha512 VERIFIED_INTEGRITY fails closed before install-smoke ever runs.
      for (const badIntegrity of ["", "sha256-downgraded", "sha512-short=="]) {
        const missingIntRun = runSmokeStep("npm-fresh", badIntegrity);
        expect(missingIntRun.status, badIntegrity).toBe(1);
        expect(missingIntRun.stdout).toContain("::error::");
        expect(readdirSync(smokeScratch)).not.toContain("argv.log");
      }
      const ghRun = runSmokeStep("github");
      expect(ghRun.status, ghRun.stderr).toBe(0);
      expect(readCalls()).toEqual([[
        "scripts/install-smoke.mjs",
        "--tarball", join(smokeScratch, "runner-temp", "package", "toolroll-0.9.166.tgz"),
        "--verified-tarball", join(smokeScratch, "runner-temp", "verified", "toolroll-0.9.166.tgz"),
        "--integrity", validIntegrity,
      ]]);
      // npm-fresh MUST try --published first when registry install succeeds (not jump straight to local tarball).
      const npmFreshPublishedRun = runSmokeStep("npm-fresh", validIntegrity, "ok");
      expect(npmFreshPublishedRun.status, npmFreshPublishedRun.stderr).toBe(0);
      expect(readCalls()).toEqual([[
        "scripts/install-smoke.mjs",
        "--tarball", join(smokeScratch, "runner-temp", "package", "toolroll-0.9.166.tgz"),
        "--published", "toolroll@0.9.166",
      ]]);
      // npm-fresh falls back to --verified-tarball + --integrity ONLY on ETARGET.
      const npmFreshEtargetRun = runSmokeStep("npm-fresh", validIntegrity, "etarget");
      expect(npmFreshEtargetRun.status, npmFreshEtargetRun.stderr).toBe(0);
      expect(readCalls()).toEqual([
        [
          "scripts/install-smoke.mjs",
          "--tarball", join(smokeScratch, "runner-temp", "package", "toolroll-0.9.166.tgz"),
          "--published", "toolroll@0.9.166",
        ],
        [
          "scripts/install-smoke.mjs",
          "--tarball", join(smokeScratch, "runner-temp", "package", "toolroll-0.9.166.tgz"),
          "--verified-tarball", join(smokeScratch, "runner-temp", "verified", "toolroll-0.9.166.tgz"),
          "--integrity", validIntegrity,
        ],
      ]);
      // npm-fresh MUST NOT fall back to local tarball on non-ETARGET smoke failures.
      const npmFreshOtherFail = runSmokeStep("npm-fresh", validIntegrity, "fail");
      expect(npmFreshOtherFail.status).toBe(1);
      expect(readCalls()).toEqual([[
        "scripts/install-smoke.mjs",
        "--tarball", join(smokeScratch, "runner-temp", "package", "toolroll-0.9.166.tgz"),
        "--published", "toolroll@0.9.166",
      ]]);
      const npmRun = runSmokeStep("npm");
      expect(npmRun.status, npmRun.stderr).toBe(0);
      expect(readCalls()).toEqual([[
        "scripts/install-smoke.mjs",
        "--tarball", join(smokeScratch, "runner-temp", "package", "toolroll-0.9.166.tgz"),
        "--published", "toolroll@0.9.166",
      ]]);
      for (const badSource of ["", "other"]) {
        const badRun = runSmokeStep(badSource);
        expect(badRun.status, badSource).toBe(1);
        expect(badRun.stdout).toContain("::error::");
        expect(readdirSync(smokeScratch)).not.toContain("argv.log");
      }
    } finally { rmSync(smokeScratch, { recursive: true, force: true }); }
    expect(Object.entries(publish.jobs).filter(([, job]) => job.permissions?.["actions"] === "write").map(([id]) => id)).toEqual(["publish"]);
    // The tag runs no tests: its only macOS runners build the workbench's macOS binaries (signing needs a Mac).
    expect(reported({ kind: "push", tag: "v0.9.80" }).filter(one => /macos/.test(one.runner)).map(one => one.name).sort()).toEqual(["package / binary · darwin-arm64", "package / binary · darwin-x64"]);
    expect([...runsOf(binary), ...runsOf(assemble)].filter(run => /vitest|npm (test|run test)\b/.test(run))).toEqual([]);
  });

  test("the package is built with no publishing right, on each platform it ships for; the publish job only checks and publishes that exact tarball", () => {
    const publish = workflow("publish.yml");
    const pkg = publish.jobs["package"]!, publisher = publish.jobs["publish"]!;
    const build = workflow("package-build.yml"), binary = build.jobs["binary"]!, assemble = build.jobs["assemble"]!;
    const tag = reported({ kind: "push", tag: "v0.9.80" });
    // Each binary on its own platform's runner, so its self-check runs natively there (and macOS signs on a Mac).
    expect(Object.fromEntries(tag.filter(one => WORKBENCH_BINARIES.includes(one.name)).map(one => [one.name, one.runner])))
      .toEqual(Object.fromEntries(TUI_PLATFORMS.map(platform => [`package / binary · ${platform}`, TUI_RUNNERS[platform]])));
    // One definition (package-build.yml), called only: never triggered on its own, so a pull request proves what publishes.
    expect(pkg.uses).toBe("./.github/workflows/package-build.yml");
    expect(build.on).toEqual({ workflow_call: {
      inputs: { ref: { description: expect.any(String), type: "string", required: true } },
      outputs: { tarball: { description: expect.any(String), value: "${{ jobs.assemble.outputs.tarball }}" }, sha256: { description: expect.any(String), value: "${{ jobs.assemble.outputs.sha256 }}" } },
    } });
    expect(Object.keys(build.jobs)).toEqual(["binary", "assemble"]);
    expect(binary.needs).toBeUndefined();
    expect(assemble.needs).toBe("binary");
    // The release waits for every one by name (RELEASE_TAG_CHECKS): the matrix fills the names in only because neither
    // the caller nor the binary job can be skipped (no `if:`, no `needs:`); a skipped matrix job reports once, unexpanded.
    expect([...WORKBENCH_BINARIES, "package / assemble"].filter(name => !(RELEASE_TAG_CHECKS as readonly string[]).includes(name))).toEqual([]);
    expect(pkg.if).toBeUndefined();
    expect(pkg.needs).toBeUndefined();
    expect(binary.strategy?.["fail-fast"]).toBe(false);
    expect(runsOf(binary)).toContain(`node scripts/tui-build.mjs --bundle "$RUNNER_TEMP/workbench/bin" --reports "$RUNNER_TEMP/workbench/reports" --targets "$PLATFORM"`);
    expect(runsOf(binary)).toContain(`node scripts/engine-build.mjs --bundle "$RUNNER_TEMP/engine/bin" --reports "$RUNNER_TEMP/engine/reports" --targets "$PLATFORM"`);
    expect(binary.steps?.find(step => step.uses?.startsWith("actions/upload-artifact@"))?.with).toMatchObject({ name: "workbench-${{ matrix.platform }}", path: "${{ runner.temp }}/workbench", "if-no-files-found": "error" });
    expect(binary.steps?.some(step => step.uses?.startsWith("actions/upload-artifact@") && step.with?.["name"] === "engine-${{ matrix.platform }}" && step.with?.["path"] === "${{ runner.temp }}/engine" && step.with?.["if-no-files-found"] === "error")).toBe(true);
    const buildText = readFileSync(join(folder, "package-build.yml"), "utf8");
    expect(buildText).not.toMatch(/secrets\.|id-token/);
    // github.token appears only once, in the trusted reuse step before any PR code is checked out.
    expect(buildText.match(/github\.token/g)).toEqual(["github.token"]);
    // Rust is the exact toolchain tui/rust-toolchain.toml pins, installed by name.
    expect(readFileSync(join(import.meta.dirname, "..", "tui", "rust-toolchain.toml"), "utf8")).toMatch(/^channel = "\d+\.\d+\.\d+"$/m);
    for (const job of [binary, workflow("rust.yml").jobs["rust"]!]) expect(runsOf(job).find(run => run.includes("rustup toolchain install"))).toContain(`toolchain="$(sed -n 's/^channel = "\\(.*\\)"$/\\1/p' tui/rust-toolchain.toml)"`);
    // assemble: each binary matched to its report BEFORE anything runs, then the build, the check, and the pack.
    const steps = assemble.steps!;
    const at = (find: (step: Step) => boolean) => steps.findIndex(find);
    const download = at(step => step.uses?.startsWith("actions/download-artifact@") === true);
    const downloadEngine = at(step => step.uses?.startsWith("actions/download-artifact@") === true && step.with?.["pattern"] === "engine-*");
    const adopted = at(step => step.run === `node scripts/tui-build.mjs --adopt "$RUNNER_TEMP/workbench/bin" --reports "$RUNNER_TEMP/workbench/reports"`);
    const adoptedEngine = at(step => step.run === `node scripts/engine-build.mjs --adopt "$RUNNER_TEMP/engine/bin" --reports "$RUNNER_TEMP/engine/reports"`);
    const built = at(step => step.run === "npm run prepublishOnly");
    const verified = at(step => step.run === `node scripts/tui-build.mjs --verify --reports "$RUNNER_TEMP/workbench/reports"`);
    const verifiedEngine = at(step => step.run === `node scripts/engine-build.mjs --verify --reports "$RUNNER_TEMP/engine/reports"`);
    const packed = at(step => step.id === "pack");
    const uploaded = at(step => step.uses?.startsWith("actions/upload-artifact@") === true && step.with?.["name"] === "package");
    expect(steps[download]?.with).toMatchObject({ pattern: "workbench-*", path: "${{ runner.temp }}/workbench", "merge-multiple": true });
    expect(steps[downloadEngine]?.with).toMatchObject({ pattern: "engine-*", path: "${{ runner.temp }}/engine", "merge-multiple": true });
    expect([download, downloadEngine, adopted, adoptedEngine, built, verified, verifiedEngine, packed, uploaded].every((one, i, all) => one >= 0 && (i === 0 || all[i - 1]! < one))).toBe(true);
    expect(steps[packed]?.run).toContain(`npm pack --ignore-scripts --pack-destination "$out"`);
    expect(assemble.outputs).toEqual({ tarball: "${{ steps.pack.outputs.tarball }}", sha256: "${{ steps.pack.outputs.sha256 }}" });
    // publish: no build, no install, nothing of the package runs; the tarball's sha256 must be assemble's.
    const commands = runsOf(publisher).flatMap(run => run.split("\n").map(line => line.trim()));
    expect(commands.filter(line => /^(npm (ci|run|pack|exec|test)\b|npx\b|node (scripts\/tui-build|dist\/))/.test(line))).toEqual([]);
    expect(runsOf(publisher).filter(run => /\bnpm install\b/.test(run))).toEqual(["npm install -g npm@^11.5.1"]);
    expect(publisher.env).toEqual({ TARBALL: "${{ needs.package.outputs.tarball }}", TARBALL_SHA256: "${{ needs.package.outputs.sha256 }}" });
    const fetched = publisher.steps!.findIndex(step => step.uses?.startsWith("actions/download-artifact@") === true);
    const matched = publisher.steps!.findIndex(step => (step.run ?? "").includes(`echo "$TARBALL_SHA256  $RUNNER_TEMP/package/$TARBALL" | sha256sum --strict -c -`));
    const sent = publisher.steps!.findIndex(step => /\bnpm publish\b/.test(step.run ?? ""));
    expect(publisher.steps![fetched]?.with).toEqual({ name: "package", path: "${{ runner.temp }}/package" });
    expect(fetched >= 0 && fetched < matched && matched < sent).toBe(true);
    // The package itself has no install scripts.
    const scripts = (JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts;
    expect(Object.keys(scripts).filter(name => /^(pre|post)?install$|^prepare$/.test(name))).toEqual([]);
  });

  test("the release's actions are pinned to full commit SHAs, each with its version", () => {
    for (const file of ["publish.yml", "verify-install.yml", "mac-release.yml", "package-build.yml", "tui-bundle.yml", "gate-changes.yml", "guard-checks.yml"]) {
      const uses = Object.values(workflow(file).jobs).flatMap(job => (job.steps ?? []).map(step => step.uses).filter((one): one is string => one !== undefined));
      expect(uses.length, file).toBeGreaterThan(0);
      for (const one of uses) expect(one, `${file}: ${one}`).toMatch(/^actions\/[a-z-]+@[0-9a-f]{40}$/);
      const text = readFileSync(join(folder, file), "utf8");
      for (const line of text.split("\n").filter(line => /uses: actions\//.test(line))) expect(line, file).toMatch(/@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
    }
  });

  test("test-matrix: a push to main builds, and runs the full CI unless its merge commit is proven tested on its pull request", () => {
    expect(triggered(workflow("ci.yml"), { kind: "push", branch: "main" })).toBe(false);
    const main = workflow("main-push.yml");
    expect(main.on).toEqual({ push: { branches: ["main"] } });
    expect(names({ kind: "push", branch: "toolroll/simplify-release" })).toEqual([]);
    // Its own names: a "main · full CI / …" job never reads as a pull request's required check.
    expect(reported({ kind: "push", branch: "main" }).filter(one => !one.name.startsWith("main · ")).map(one => one.name)).toEqual([]);
    expect(executed({ kind: "push", branch: "main" })).toEqual(expect.arrayContaining(["main · full CI / node 24 · ubuntu-latest", "main · full CI / git 2.41 · debian trixie"]));
    expect(main.jobs["full"]?.uses).toBe("./.github/workflows/ci.yml");
    expect(main.jobs["full"]?.needs).toBe("proof");
    // An unproven merge runs the required journeys too, under their own names.
    expect(main.jobs["journeys"]?.uses).toBe("./.github/workflows/journeys.yml");
    expect(main.jobs["journeys"]?.needs).toBe("proof");
    expect(executed({ kind: "push", branch: "main" })).toEqual(expect.arrayContaining(JOURNEY_CHECKS.map(name => `main · journeys / ${name}`)));
    expect(runsOf(main.jobs["build"]!).filter(run => run !== "")).toEqual(["npm ci", "npm run typecheck", "npm run build"]);
    const proof = main.jobs["proof"]!;
    expect(proof.permissions).toEqual({ contents: "read", actions: "read", "pull-requests": "read" });
    // The release gate's whole list, ci.yml's and journeys.yml's checks.
    expect(parseRequired(String(proof.env?.["REQUIRED_CHECKS"]))).toEqual({ ...REQUIRED_PR_CHECKS_WORKFLOW });
    expect(runsOf(proof).at(-1)).toContain(`if node scripts/release-verify.mjs verify --repo "$GITHUB_REPOSITORY" --sha "$GITHUB_SHA" --required "$REQUIRED_CHECKS"; then`);
    expect(proof.outputs).toEqual({ proven: "${{ steps.prove.outputs.proven }}" });
  });

  test("test-matrix: the nightly runs everything on main: both Node versions on Linux and macOS and every area lane", () => {
    const nightly = workflow("nightly.yml");
    expect(nightly.on["schedule"]).toEqual([{ cron: expect.stringMatching(/^\d+ \d+ \* \* \*$/) }]);
    const ran = executed({ kind: "schedule" });
    const timings = nightly.jobs["shard-timings"]!;
    expect(timings).toMatchObject({ if: SCHEDULED_MAIN, needs: "release-candidate" });
    expect(timings.permissions ?? nightly.permissions).toEqual({ contents: "read" });
    expect(timings.steps?.find(step => step.uses?.startsWith("actions/download-artifact@"))?.with?.["pattern"]).toBe("*shard-22-*");
    const caches = workflows.flatMap(one => Object.entries(one.jobs).flatMap(([id, job]) =>
      (job.steps ?? []).filter(step => String(step.with?.["key"]).startsWith("shard-timings-")).map(step => {
        expect(step.with?.["path"]).toBe("${{ runner.temp }}/dist-out/test/timings.json");
        if (step.uses?.startsWith("actions/cache/restore@")) expect(step.if).toBe("${{ github.run_attempt == '1' }}");
        return `${one.file} ${id} ${step.uses?.split("@")[0]}`;
      })));
    expect(caches.sort()).toEqual(["ci.yml build-dist actions/cache/restore", "nightly.yml shard-timings actions/cache/save", "release-candidate.yml build-dist actions/cache/restore"]);
    const rehearsal = nightly.jobs["release-rehearsal"]!;
    expect(rehearsal).toMatchObject({ name: "nightly · release rehearsal", "runs-on": "macos-latest", "timeout-minutes": 15,
      permissions: { contents: "read" }, if: MAIN_ONLY });
    expect(rehearsal.permissions).toEqual({ contents: "read" });
    expect(rehearsal.steps?.[0]?.with).toMatchObject({ ref: "${{ github.sha }}", "persist-credentials": false });
    expect(JSON.stringify(rehearsal)).not.toMatch(/secrets\.|github\.token|continue-on-error/);
    expect(runsOf(rehearsal)).toContainEqual(expect.stringContaining("cargo build --locked -p toolroll-engine --profile ci"));
    expect(runsOf(rehearsal).at(-1)).toContain("node --import tsx test/nightly-release.ts");
    // Every required ci.yml check (the journeys are the release check's, on a Mac, not the nightly's).
    const ciRequired = REQUIRED_PR_CHECKS.filter(name => REQUIRED_PR_CHECKS_WORKFLOW[name] === CI);
    expect(ciRequired).toEqual(REQUIRED_PR_CHECKS.filter(name => !JOURNEY_CHECKS.includes(name)));
    for (const name of [...ciRequired, ...shardNames("24", SHARDS.darwin), ...shardNames("22")]) expect(ran.filter(one => one.endsWith(` / ${name}`)), name).toHaveLength(1);
    // The advisory workflows and the separate iPhone build and screenshot jobs.
    expect(ran.filter(one => !one.startsWith("nightly"))).toEqual([...INSTALL_SMOKE, ...RUST, RUST_WAIT, ...TUI_BUNDLE, TUI_BUNDLE_WAIT, "App build (Simulator, unsigned)", "iOS Simulator screenshots"].sort());
    for (const file of ["install-smoke.yml", "rust.yml", "tui-bundle.yml", "ios-nightly.yml"]) expect(workflow(file).on["schedule"], file).toEqual([{ cron: expect.stringMatching(/^\d+ \d+ \* \* \*$/) }]);
    expect(reported({ kind: "schedule" }).filter(one => one.name.startsWith("nightly") && /macos/.test(one.runner)).map(one => one.name.replace(/^.* \/ /, "")).sort())
      .toEqual(["nightly · release rehearsal", "engine · darwin-arm64", "node 22 · engine · darwin-arm64", ...macosShardNames("24", SHARDS.darwin), ...macosShardNames("22")].sort());
    expect(reported({ kind: "schedule" }).filter(one => !one.name.startsWith("nightly") && /macos/.test(one.runner)).map(one => one.name).sort())
      .toEqual([...RELEASE_PR_SKIPS.filter(name => !/linux|assemble/.test(name)), "App build (Simulator, unsigned)", "iOS Simulator screenshots"].sort());
    expect(workflows.map(one => one.file)).not.toContain("macos.yml");
  });

  test("native attacks run or fail on every hosted unit shard: TOOLROLL_REQUIRE_NATIVE, and the join's verifier, by platform", () => {
    for (const file of ["ci.yml", "release-candidate.yml"]) {
      const one = workflow(file);
      for (const [shard, join, platform] of [["test-shard", "test", "linux"], ["macos-shard", "macos", "darwin"]] as const) {
        const suite = (one.jobs[shard]?.steps ?? []).find(step => (step.run ?? "").includes("npm run test:all"));
        // macOS runs its lane (the nightly every file), and its join judges that lane.
        expect(suite?.run, `${file} ${shard}`).toContain(`--env CI=true --env TOOLROLL_REQUIRE_NATIVE=${platform}${platform === "darwin" ? ' --env TOOLROLL_TEST_LANE="$LANE"' : ""} --report`);
        expect(suite?.env, `${file} ${shard}`).toEqual(platform === "darwin" ? { LANE: file === "ci.yml" ? MAC_LANE : "${{ inputs.macos_lane || 'macos' }}" } : undefined);
        const shardsArg = file === "ci.yml" && platform === "darwin" ? '"\\$COUNT"' : String(SHARDS[platform]);
        expect(runsOf(one.jobs[join]!).at(-1)?.split("\n").find(line => line.startsWith('node "$verifier" verify'))?.trimEnd(), `${file} ${join}`).toMatch(new RegExp(`--shards ${shardsArg} --native ${platform}${platform === "darwin" ? ` --lane "\\$LANE" --linux-reports "\\$RUNNER_TEMP/linux-shards" --linux-shards ${SHARDS.linux}` : ""}$`));
      }
      expect(one.jobs["macos-shard"]?.["runs-on"]).toBe(SHARD_RUNNER);
    }
    for (const shard of [1, 2, 3] as const) {
      const job = workflow("native-lanes.yml").jobs[`linux-fence-${shard}`]!;
      expect(job.env?.["SHARD"], `linux-fence-${shard}`).toBe(String(shard));
      expect((job.steps ?? []).find(step => step.run === "npm run test:attacks -- --shard=$SHARD/3")?.env, `linux-fence-${shard}`).toEqual({ CI: "true", TOOLROLL_REQUIRE_NATIVE: "linux" });
    }
    const fenceJoin = workflow("native-lanes.yml").jobs["linux-fence"]!;
    expect(fenceJoin.needs).toEqual(["scope", "linux-fence-1", "linux-fence-2", "linux-fence-3"]);
    expect(runsOf(fenceJoin).join("\n")).toContain('test "$result" = success');
  });

  test("every pull-request job tests the candidate's head commit, not GitHub's merge commit, and proves it", () => {
    for (const file of ["ci.yml", "release-candidate.yml"]) {
      for (const [id, job] of Object.entries(workflow(file).jobs)) {
        expect(job.env?.["TESTED_SHA"], id).toBe("${{ github.event.pull_request.head.sha || github.sha }}");
        const steps = job.steps ?? [];
        const checkout = steps.findIndex(step => step.uses?.startsWith("actions/checkout@"));
        expect(steps[checkout]?.with?.["ref"], id).toBe("${{ env.TESTED_SHA }}");
        // The proof runs before any other command: nothing is built or tested from an unproven tree.
        const proof = steps.findIndex(step => step.name === "Tested commit");
        expect(proof, id).toBeGreaterThan(checkout);
        expect(steps[proof]?.run, id).toContain("git rev-parse HEAD");
        expect(steps[proof]?.run, id).toContain("$TESTED_SHA");
        expect(steps.slice(checkout + 1, proof).filter(step => step.uses !== undefined || /\bnpm\b|vitest|scripts\//.test(step.run ?? "")), id).toEqual([]);
        // A trusted copy is the pull request's base, main on a dispatch, or the called commit (main's own, or the nightly's).
        for (const step of steps.filter(one => one.with?.["path"] === ".trusted-base")) {
          expect(step.with, `${file} ${id}`).toMatchObject({ ref: "${{ github.event.pull_request.base.sha || (github.event_name == 'workflow_dispatch' && 'main') || github.sha }}", "persist-credentials": false });
        }
      }
      // The shards' migration tests read old releases from history.
      expect(workflow(file).jobs["test-shard"]?.steps?.find(step => step.uses?.startsWith("actions/checkout@"))?.with?.["fetch-depth"]).toBe(0);
    }
  });

  test("the git lanes run the git tests on the declared floor and on 2.47, unprivileged, and refuse a skip", () => {
    // Two jobs with written-out names (a skipped matrix job reports its name unexpanded), otherwise identical.
    const lanes = workflow("ci.yml").jobs;
    expect(lanes["git-floor"]?.name).toBe(`git ${GIT_FLOOR_WORDS} · debian trixie`);
    expect(lanes["git-247"]?.name).toBe("git 2.47 · debian trixie");
    expect(lanes["git-floor"]?.strategy).toBeUndefined();
    expect(lanes["git-247"]?.strategy).toBeUndefined();
    // The same job but for its version and the floor's partial-clone step.
    const as247 = JSON.stringify({ ...lanes["git-floor"], name: "", steps: lanes["git-floor"]?.steps?.filter(step => !(step.run ?? "").includes("checkout-git-partial-clone"))}).replaceAll(GIT_FLOOR_WORDS, "2.47");
    expect(JSON.stringify({ ...lanes["git-247"], name: "" })).toBe(as247);
    expect(JSON.stringify(lanes["git-247"])).not.toContain("checkout-git-partial-clone");
    const job = lanes["git-floor"]!;
    expect(job.container).toEqual({ image: "node:22-trixie", options: "--init" });
    const runs = runsOf(job);
    expect(runs).toContain(`.trusted-base/scripts/ci-git.sh ${GIT_FLOOR_WORDS}`);
    expect(runs.filter(run => /\bnpm (ci|run)\b|\bnpx\b/.test(run)).every(run => run.startsWith('"$RUNNER_TEMP/candidate" run '))).toBe(true);
    expect(runs.some(run => run.includes("npm run test:git"))).toBe(true);
    // Judged on the trusted side, by the base revision's script.
    expect(runs).toContain('node "$RUNNER_TEMP/harness/ci-no-skips.mjs" "$RUNNER_TEMP/git-lane.json"');
    expect(runs.find(run => run.includes(" prepare "))).toContain("--user node");
    // The floor's git has no --no-lazy-fetch: its lane proves, by name, that a partial clone is refused there.
    const floor = (job.steps ?? []).find(step => (step.run ?? "").includes("checkout-git-partial-clone.test.ts"));
    expect(floor?.if).toBe(NOT_REUSE_STEP);
    expect(floor?.run).toMatch(/^"\$RUNNER_TEMP\/candidate" run /);
  });

  test("pipeline-speed A: each required unit check joins every shard of its suite and fails unless all of them passed on the tested commit", () => {
    for (const [file, node] of [["ci.yml", "24"], ["release-candidate.yml", "22"]] as const) {
      const one = workflow(file);
      for (const [shardId, joinId, artifact, os] of [["test-shard", "test", "shard", "ubuntu"], ["macos-shard", "macos", "macos-shard", "macos"]] as const) {
        const shard = one.jobs[shardId]!, join = one.jobs[joinId]!;
        // ci.yml's Node comes from its matrix; Release candidate writes 22 out (a matrix value would be appended to the
        // join's required name, and a skipped matrix job reports its name unexpanded).
        const shardNodeRef = file === "ci.yml" ? "${{ matrix.node }}" : node;
        const nodeRef = file === "ci.yml" && os !== "macos" ? "${{ matrix.node }}" : node;
        // Every shard, never failing fast (a cancelled shard proves nothing), nothing tolerated.
        const count = SHARDS[os === "macos" ? "darwin" : "linux"];
        const dynamic = file === "ci.yml" && os === "macos";
        expect(shard.strategy?.matrix, file).toEqual(dynamic ? { node: [node], shard: MAC_INDEX, total: [MAC_COUNT] } : { ...(file === "ci.yml" ? { node: [node] } : {}), shard: Array.from({ length: count }, (_, at) => at + 1) });
        expect((shard.strategy as { "fail-fast"?: unknown })["fail-fast"]).toBe(false);
        expect(join.strategy?.matrix).toEqual(file === "ci.yml" && os !== "macos" ? { node: [node] } : undefined);
        // The macOS join reads the Linux shards' reports too: what Linux skipped must be in the macOS lane.
        const expectedNeeds = file === "ci.yml" ? (os === "macos" ? ["macos-shard", "test-shard", "scope"] : [shardId, "scope", "typecheck"]) : (os === "macos" ? ["macos-shard", "test-shard"] : shardId);
        expect(join.needs, `${file} ${joinId}`).toEqual(expectedNeeds);
        expect(checks(join, joinId, pr([]), file).map(check => check.name)).toEqual([`node ${node} · ${os}-latest`]);
        for (const job of [shard, join]) {
          expect(job["continue-on-error"] ?? false).toBe(false);
          for (const step of job.steps ?? []) {
            // Only the nightly Node 22 workflow still checks types on its first Linux shard.
            const typecheckOnce = (step.run ?? "").endsWith("npm run typecheck'") || (step.run ?? "").endsWith("npm run typecheck");
            if (file === "ci.yml") {
              const report = step.uses?.startsWith("actions/upload-artifact@") && step.with?.["path"] === "${{ runner.temp }}/shard-report.json";
              expect(report ? [REPORT_AFTER_FAILURE_STEP] : [undefined, REUSE_STEP, NOT_REUSE_STEP, NOT_REUSE_OR_RELEASE_FILES_STEP, RELEASE_FILES_STEP], `${file} ${job.name}`).toContain(step.if);
            }
            else expect(step.if).toBe(typecheckOnce ? "${{ matrix.shard == 1 }}" : undefined);
            expect(step["continue-on-error"] ?? false).toBe(false);
          }
        }
        // Each shard runs the whole suite's command on its slice and uploads Vitest's own report, written outside the
        // checkout: no candidate script summarizes it (Codex review round 1, finding 1).
        const suiteRun = runsOf(shard).find(run => run.includes("npm run test:all"));
        expect(suiteRun).toContain(`--report "$RUNNER_TEMP/shard-report.json" -- npm run test:all -- ${os === "macos" ? "${{ matrix.shard == 6 && " : `--shard=\${{ matrix.shard }}/${count}`}`);
        expect(runsOf(shard)).toEqual(expect.arrayContaining(['"$RUNNER_TEMP/candidate" run -- npm ci --ignore-scripts', '"$RUNNER_TEMP/candidate" run -- node scripts/dist-ready.mjs']));
        expect(shard.needs, `${file} ${shardId}`).toContain("build-dist");
        const buildDist = one.jobs["build-dist"]!;
        expect(runsOf(buildDist)).toEqual(expect.arrayContaining(['"$RUNNER_TEMP/candidate" run -- npm ci --ignore-scripts', '"$RUNNER_TEMP/candidate" run -- npm run build:dist']));
        expect(buildDist.steps?.find(step => step.uses?.startsWith("actions/upload-artifact@"))?.with).toMatchObject({ name: `dist-${node}-a\${{ github.run_attempt }}`, path: "${{ runner.temp }}/dist-out", "if-no-files-found": "error" });
        if (file === "ci.yml" && os === "ubuntu") {
          const types = one.jobs["typecheck"]!;
          // Expanding the local command must also expand the CI matrix and release evidence.
          const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
          expect(pkg.scripts.typecheck).toBe("tsc --noEmit && tsc -p tsconfig.browser.json");
          expect(types.needs).toBeUndefined();
          expect(types["continue-on-error"]).toBeUndefined();
          expect(types.steps?.some(step => step.if !== undefined || step["continue-on-error"] !== undefined)).toBe(false);
          expect(types.strategy).toEqual({ "fail-fast": false, matrix: { project: ["tsconfig.json", "tsconfig.browser.json"] } });
          expect(types.steps?.at(-1)).toEqual({ run: '"$RUNNER_TEMP/candidate" run -- node_modules/.bin/tsc --noEmit -p ${{ matrix.project }}' });
          expect(join.steps?.find(step => step.name === "Both typechecks passed")).toEqual({
            name: "Both typechecks passed", env: { TYPES: "${{ needs.typecheck.result }}" },
            run: 'test "$TYPES" = success || { echo "Typechecks ended $TYPES" >&2; exit 1; }',
          });
        }
        expect(runsOf(shard).filter(run => run.endsWith("npm run typecheck")).length, `${file} ${shardId}`).toBe(file === "release-candidate.yml" && os === "ubuntu" ? 1 : 0);
        expect(runsOf(shard).filter(run => run.includes("ci-shards"))).toEqual([]);
        expect(shard.steps?.find(step => step.uses?.startsWith("actions/upload-artifact@"))?.with).toMatchObject({ name: `${artifact}-${shardNodeRef}-\${{ matrix.shard }}-a\${{ github.run_attempt }}`, path: "${{ runner.temp }}/shard-report.json", "if-no-files-found": "error" });
        expect(shard.steps?.find(step => step.uses?.startsWith("actions/checkout@"))?.with?.["fetch-depth"]).toBe(0);
        // The join: the shards' own result first, then their reports against the include policy, by the trusted base
        // revision's verifier. It installs and runs nothing of the candidate's.
        const steps = join.steps ?? [];
        const result = steps.findIndex(step => step.name === "Every shard passed");
        expect(result).toBeGreaterThan(steps.findIndex(step => step.name === "Tested commit"));
        expect(steps[result]?.env?.["SHARDS"]).toBe(`\${{ needs.${shardId}.result }}`);
        expect(steps[result]?.run).toMatch(/^test "\$SHARDS" = success \|\|/);
        if (file === "ci.yml" && os === "macos") {
          expect(steps[result]?.env?.["LINUX_SHARDS"]).toBe("${{ needs.test-shard.result }}");
          expect(steps[result]?.run).toContain("Mac execution passed, cross-platform coverage blocked");
          expect(steps[result]?.run).toContain('if [ "$LINUX_SHARDS" != success ]; then');
          expect(steps[result]?.run).toContain("exit 1");
        }
        expect(runsOf(join).filter(run => /\bnpm\b|\bnpx\b|vitest/.test(run))).toEqual([]);
        expect(steps.find(step => step.uses?.startsWith("actions/setup-node@"))?.with?.["cache"]).toBeUndefined();
        expect(steps.find(step => step.uses?.startsWith("actions/download-artifact@"))?.with?.["pattern"]).toBe(`${artifact}-${nodeRef}-*`);
        const verify = runsOf(join).at(-1)!;
        expect(verify).toContain("verifier=.trusted-base/scripts/ci-shards.mjs");
        if (file === "ci.yml") {
          expect(verify).toContain("budget=.trusted-base/scripts/ci-budget.mjs");
          expect(verify.indexOf('node "$budget"')).toBeGreaterThan(verify.indexOf('node "$verifier" verify'));
          expect(verify).not.toContain("budget=scripts/ci-budget.mjs");
        }
        expect(verify).toContain(`node "$verifier" verify "$RUNNER_TEMP/shards" --root "$GITHUB_WORKSPACE" --base "$GITHUB_WORKSPACE/.trusted-base" --sha "$TESTED_SHA" --node ${nodeRef} --shards ${dynamic ? '"$COUNT"' : count} --native`);
      }
    }
  });

  test("the Mac's parts leave out exactly the browser's file and one job on GitHub's own Mac runs it; the join counts all six", () => {
    for (const [file, lanes] of [["ci.yml", ["all", "macos-pr"]], ["release-candidate.yml", ["all", "macos"]]] as const) for (const macos_lane of lanes) for (const mac_runner of ["", "toolroll-mac"]) {
      const { "macos-shard": shard, macos: joined } = workflow(file).jobs, inputs = { macos_lane, mac_runner };
      const fill = (text: string, matrix: object = {}) => fillExpressions(text, { inputs, matrix });
      const matrix = shard!.strategy!.matrix!, whole = macos_lane !== "macos-pr", parts = 5;
      const verify = joined!.steps!.at(-1)!, count = Number(file === "ci.yml" ? fill(String(verify.env!["COUNT"])) : /--node 22 --shards (\d+) /.exec(verify.run!)![1]);
      const listed = fill(String(matrix["shard"])).split(",").map(Number);
      const total = file === "ci.yml" ? Number(fill(String(matrix["total"]))) : SHARDS.darwin;
      expect([listed.length, total], `${file} ${macos_lane}`).toEqual([count, count]);
      const jobs = listed.map(at => ({
        runner: fill(shard!["runs-on"]!, { shard: at, total }),
        tests: fill(runsOf(shard!).find(run => run.includes("npm run test:all"))!.trim().replace(/^.* -- npm run test:all -- /, ""), { shard: at, total }),
      }));
      const mac = mac_runner || "macos-latest", skip = whole ? ` --exclude ${BROWSER_FILE}` : "";
      expect(jobs, `${file} ${macos_lane}`).toEqual([
        ...Array.from({ length: parts }, (_, at) => ({ runner: mac, tests: `--shard=${at + 1}/${parts}${skip}` })),
        ...(whole ? [{ runner: "macos-latest", tests: BROWSER_FILE }] : []),
      ]);
    }
    // The join's verifier, over reports as those six jobs leave them: the file in neither place, or its job missing, fails.
    const root = join(import.meta.dirname, ".."), listed = ["src/ci-workflow.test.ts", BROWSER_FILE];
    const report = (file: string) => ({ success: true, numFailedTests: 0, numFailedTestSuites: 0, numTotalTests: 1, numPassedTests: 1, testResults: [{ name: join(root, file), status: "passed", assertionResults: [{ status: "passed" }] }] });
    const problem = (...files: string[]) => shardsProblem(new Map(files.map((one, at) => [at + 1, report(one)])), listed, { shards: 2, root, base: root });
    expect(problem(...listed)).toBeNull();
    expect(problem(listed[0]!)).toBe("shard 2/2 gave no report");
    expect(problem(listed[0]!, "src/ci-shards.test.ts")).toBe(`1 test file ran in no shard (${BROWSER_FILE})`);
    expect(problem(listed[0]!, listed[0]!)).toContain("ran in shards 1 and 2");
  });

  test("the join reads both kinds of Mac's reports under its own checkout, and no other path", () => {
    for (const file of ["ci.yml", "release-candidate.yml"]) {
      const run = workflow(file).jobs["macos"]!.steps!.find(step => step.name === "The macOS shards' reports, under the verifier's names")!.run!;
      const lines = run.slice(run.indexOf('mac_root="')).replace(/^find .* sed -E -i /m, "sed -E ");
      const moved = (path: string) => execFileSync("bash", ["-c", lines], { input: `{"name":"${path}/src/a.test.ts"}`, encoding: "utf8", env: { PATH: "/usr/bin:/bin", GITHUB_REPOSITORY: "someone/toolroll", GITHUB_WORKSPACE: "/here" } }).trim();
      for (const from of ["/Users/runner/work/toolroll/toolroll", "/Users/someone/runner/_work/toolroll/toolroll"]) expect(moved(from), file).toBe('{"name":"/here/src/a.test.ts"}');
      for (const from of ["/Users/someone/work/toolroll/toolroll", "/Users/a/b/runner/_work/toolroll/toolroll", "/Users/runner/work/other/other"]) expect(moved(from), file).toBe(`{"name":"${from}/src/a.test.ts"}`);
    }
  });
});

describe("H1: the root lanes run in a workflow run of their own", () => {
  const native = () => workflow("native-lanes.yml");
  const waiters = ["linux-native-containment", "linux-fence", "native-windows"] as const;
  test("ci.yml keeps the required names, and those jobs run nothing of the candidate's: the deployed release tool binds each name to ci.yml", () => {
    // Moving a required name to another file would fail every release until a build that knows the new file is deployed
    // (release.ts prChecksVerdict: "from native-lanes.yml, not ci.yml").
    for (const name of Object.keys(NATIVE_JOBS)) expect((REQUIRED_PR_CHECKS_WORKFLOW as Record<string, string>)[name], name).toBe(CI);
    for (const id of waiters) {
      const job = workflow("ci.yml").jobs[id]!;
      expect(Object.keys(NATIVE_JOBS)).toContain(job.name);
      expect(job["runs-on"]).toBe("ubuntu-24.04");
      expect(job.permissions).toEqual({ contents: "read", actions: "read", "pull-requests": "read" });
      expect(runsOf(job).filter(run => /\bnpm\b|\bnpx\b|vitest|sudo/.test(run))).toEqual([]);
      expect(job.steps?.at(-1)?.env?.["CHECK"]).toBe(job.name);
      expect(job.steps?.at(-1)?.run).toContain("waiter=.trusted-base/scripts/ci-native-wait.mjs");
      for (const step of job.steps ?? []) if (step.uses?.startsWith("actions/checkout@")) expect(step.with?.["persist-credentials"]).toBe(false);
    }
  });
  test("the lanes are a workflow of their own event, not a reusable one, and neither name nor upload anything a release reads", () => {
    expect(native().on).toEqual({ pull_request: null, workflow_dispatch: null });
    expect(workflows.flatMap(one => Object.values(one.jobs).filter(job => job.uses !== undefined).map(job => job.uses))).not.toContain("./.github/workflows/native-lanes.yml");
    expect(native().permissions).toEqual({ contents: "read" });
    for (const [id, job] of Object.entries(native().jobs)) {
      expect((REQUIRED_PR_CHECKS as readonly string[]).includes(job.name ?? ""), id).toBe(false);
      expect(job.steps?.some(step => step.uses?.includes("artifact")), id).toBe(false);
    }
    expect(Object.keys(native().jobs).filter(id => id !== "scope").map(id => native().jobs[id]!.name).sort()).toEqual([...NATIVE].sort());
    expect(`.github/workflows/${native().file}`).toBe(NATIVE_WORKFLOW);
  });
  test("a called ci.yml keeps working: its caller starts the lanes and grants the read its waiters need", () => {
    for (const [file, id] of [["nightly.yml", "ci"], ["main-push.yml", "full"]] as const) {
      expect(workflow(file).jobs[id]?.permissions, file).toEqual({ contents: "read", actions: "read", "pull-requests": "read" });
      expect(workflow(file).jobs["native-lanes"]?.permissions, file).toEqual({ actions: "write", contents: "read" });
      expect(runsOf(workflow(file).jobs["native-lanes"]!).join(), file).toContain("gh workflow run native-lanes.yml");
    }
  });
  const run = (over: Record<string, unknown> = {}) => ({ id: 7, path: NATIVE_WORKFLOW, head_sha: "a".repeat(40), event: "pull_request", repository: { full_name: "o/r" }, created_at: "2026-11-06T00:00:00Z", ...over });
  const asked = { repo: "o/r", sha: "a".repeat(40), event: "pull_request" };
  test("the newest run of that workflow on that commit stands", () => {
    expect(standingRun([run({ id: 7 }), run({ id: 9 }), run({ id: 8 })], asked)?.id).toBe(9);
    expect(standingRun([run({ path: `${NATIVE_WORKFLOW}@refs/pull/1/merge` })], asked)?.id).toBe(7);
  });
  test.each([
    ["another workflow", { path: ".github/workflows/lookalike.yml" }],
    ["a ref naming another workflow", { path: `${NATIVE_WORKFLOW}@evil.yml` }],
    ["another commit", { head_sha: "b".repeat(40) }],
    ["another repository", { repository: { full_name: "x/y" } }],
    ["a dispatched run on a pull request", { event: "workflow_dispatch" }],
    ["no run id", { id: 0 }],
  ])("%s never stands", (_, over) => { expect(standingRun([run(over)], asked)).toBeUndefined(); });
  test("a call takes only a dispatch started for it, never last night's on the same commit", () => {
    const called = { ...asked, event: "schedule", since: "2026-11-06T12:00:00Z" };
    expect(standingRun([run({ event: "workflow_dispatch", created_at: "2026-11-06T12:00:01Z" })], called)?.id).toBe(7);
    expect(standingRun([run({ event: "workflow_dispatch", created_at: "2026-11-05T12:00:00Z" })], called)).toBeUndefined();
    expect(standingRun([run({ event: "pull_request", created_at: "2026-11-06T12:00:01Z" })], called)).toBeUndefined();
  });
  test.each([
    ["success", [{ name: "L", status: "completed", conclusion: "success" }], "passed"],
    ["still running", [{ name: "L", status: "in_progress", conclusion: null }], "pending"],
    ["not started", [{ name: "other", status: "completed", conclusion: "success" }], "pending"],
    ["failed", [{ name: "L", status: "completed", conclusion: "failure" }], "failed"],
    ["cancelled", [{ name: "L", status: "completed", conclusion: "cancelled" }], "failed"],
    ["skipped is no pass", [{ name: "L", status: "completed", conclusion: "skipped" }], "failed"],
    ["two of that name", [{ name: "L", status: "completed", conclusion: "success" }, { name: "L", status: "completed", conclusion: "success" }], "failed"],
  ])("a lane %s", (_, jobs, state) => { expect(laneVerdict(jobs, "L").state).toBe(state); });
});

describe("H1: every phase that loads a candidate's code runs as its own user", () => {
  const HARDENED = [["ci.yml", "typecheck"], ["ci.yml", "build-dist"], ["ci.yml", "test-shard"], ["ci.yml", "macos-shard"], ["ci.yml", "node-latest"], ["ci.yml", "git-floor"], ["ci.yml", "git-247"], ["release-candidate.yml", "build-dist"], ["release-candidate.yml", "test-shard"], ["release-candidate.yml", "macos-shard"]] as const;
  const LOADS_CANDIDATE = /\bnpm (ci|run|test|install)\b|\bnpx\b|\bvitest\b|\btsc\b|\bnode scripts\/|^scripts\//;
  test.each(HARDENED)("%s %s: nothing of the candidate's runs outside the harness, the canary runs inside the job, and no token is left to find", (file, id) => {
    const job = workflow(file).jobs[id]!;
    const runs = runsOf(job);
    expect(runs.filter(run => LOADS_CANDIDATE.test(run) && !run.startsWith('"$RUNNER_TEMP/candidate" run ')), id).toEqual([]);
    expect(runs.filter(run => /\bchown\b/.test(run)), id).toEqual([]);
    for (const step of job.steps ?? []) if (step.uses?.startsWith("actions/checkout@")) expect(step.with?.["persist-credentials"], id).toBe(false);
    // The harness is the base revision's; a base without one bootstraps on the change's own, and says so.
    const prepare = runs.find(run => run.includes(" prepare "))!;
    expect(prepare).toContain("harness=.trusted-base/scripts");
    if (file === "ci.yml" && id === "macos-shard") {
      expect(prepare.split(" prepare ")[0]).toContain('node .trusted-base/scripts/ci-timings.mjs plan-macos-pr "$GITHUB_WORKSPACE" "$GITHUB_WORKSPACE/.trusted-base"');
    }
    if (id === "typecheck") expect(prepare).not.toContain("harness=scripts");
    else expect(prepare).toContain("::warning::the base revision has no candidate harness yet");
    expect(job.steps?.findIndex(step => step.with?.["path"] === ".trusted-base")).toBeLessThan(runs.indexOf(prepare));
    // Install scripts off; the canary after the install it needs and before anything else loads the candidate's code.
    const install = runs.findIndex(run => run.includes("npm ci"));
    expect(runs[install]).toContain("--ignore-scripts");
    expect(runs.indexOf('"$RUNNER_TEMP/candidate" canary')).toBe(install + 1);
    // sudo only for the machine's own setup and to start the harness; never around a candidate's command.
    expect(runs.filter(run => /\bsudo\b/.test(run) && !/apt-get|sysctl|ci-candidate\.mjs" prepare/.test(run)), id).toEqual([]);
  });
  test("reports are attempt-named, and nothing overwrites one", () => {
    for (const file of ["ci.yml", "release-candidate.yml"]) {
      for (const [id, job] of Object.entries(workflow(file).jobs)) {
        for (const step of job.steps ?? []) {
          if (!step.uses?.startsWith("actions/upload-artifact@")) continue;
          expect(step.with?.["overwrite"], `${file} ${id}`).toBeUndefined();
          expect(String(step.with?.["name"]), `${file} ${id}`).toContain("${{ github.run_attempt }}");
        }
      }
    }
  });
  test("every join lays the newest attempts out by the base revision's harness before its verifier reads them", () => {
    for (const file of ["ci.yml", "release-candidate.yml"]) {
      for (const id of ["test", "macos"]) {
        const runs = runsOf(workflow(file).jobs[id]!);
        const lay = runs.findIndex(run => run.includes('" join --from '));
        expect(runs[lay], `${file} ${id}`).toContain("harness=.trusted-base/scripts/ci-candidate.mjs");
        expect(lay, `${file} ${id}`).toBeLessThan(runs.findIndex(run => run.includes("verifier=.trusted-base/scripts/ci-shards.mjs")));
      }
    }
  });
});

describe("ci-speed: superseded runs, the macOS lane and the scripted journeys", () => {
  type Concurrency = { group?: string; "cancel-in-progress"?: unknown };
  const concurrencyOf = (file: string) => (parse(readFileSync(join(folder, file), "utf8")) as { concurrency?: Concurrency }).concurrency;
  /** The group expression these workflows use, evaluated as GitHub would for an event: a non-release pull request's
   * number, else the run's own id (so nothing else shares it). */
  const groupFor = (prefix: string, event: Event, run: number, number = 7) =>
    `${prefix}-${event.kind === "pull_request" ? `pr-${number}` : run}`;

  test("item 5: a newer push cancels any pull request's older run (including release-*); never a main push's, a call's or the schedule's", () => {
    for (const [file, prefix] of [["ci.yml", "ci"], ["journeys.yml", "journeys"], ["journeys-app.yml", "journeys-app"], ["native-lanes.yml", "native"], ["windows-containment-repeat.yml", "windows-repeat"]] as const) {
      expect(concurrencyOf(file), file).toEqual({
        group: `${prefix}-\${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || github.run_id }}`,
        "cancel-in-progress": "${{ github.ref != 'refs/heads/main' }}",
      });
      // Two pushes to any pull request (including release-* branches) share a group so superseded runs cancel;
      // pushes to main, schedules, and manual dispatches get unique run_id groups and main never cancels.
      expect(groupFor(prefix, pr(["src/x.ts"]), 1)).toBe(groupFor(prefix, pr(["src/y.ts"]), 2));
      expect(groupFor(prefix, pr(["src/x.ts"], "release-0.9.88"), 1)).toBe(groupFor(prefix, pr(["src/y.ts"], "release-0.9.88"), 2));
      for (const event of [{ kind: "push", branch: "main" }, { kind: "schedule" }, { kind: "workflow_dispatch" }] as Event[]) expect(groupFor(prefix, event, 1)).not.toBe(groupFor(prefix, event, 2));
    }
    // ci.yml's group names itself apart from its callers' runs, and nothing that publishes, proves or runs a release
    // candidate's Node 22 lanes can be cancelled by a newer run.
    for (const file of ["release-candidate.yml", "main-push.yml", "nightly.yml"]) expect(concurrencyOf(file), file).toBeUndefined();
    // Publication queues one at a time and never cancels one in progress.
    expect(concurrencyOf("publish.yml")).toEqual({ group: "publish", "cancel-in-progress": false });
  });

  test("item 3: pull requests run the macOS lane on macOS, the nightly every file; Linux always runs every file", () => {
    for (const file of ["ci.yml", "release-candidate.yml"]) {
      const one = workflow(file);
      expect(JSON.stringify(one.jobs["test-shard"])).not.toContain("TOOLROLL_TEST_LANE");
      const join = one.jobs["macos"]!;
      const verify = join.steps?.at(-1);
      expect(verify?.env, file).toEqual(file === "ci.yml" ? { LANE: MAC_LANE, COUNT: MAC_COUNT } : { LANE: "${{ inputs.macos_lane || 'macos' }}" });
      // The lane's file list is the trusted base's verifier's; a base without one bootstraps on the candidate's, and says so.
      expect(verify?.run).toContain(`if ! grep -q "export function linuxSkipsProblem" "$verifier"; then echo "::warning::`);
      // The Linux shards' own reports, downloaded apart from the macOS ones.
      expect(join.steps?.filter(step => step.uses?.startsWith("actions/download-artifact@")).map(step => step.with?.["path"])).toEqual(["${{ runner.temp }}/macos-downloads", "${{ runner.temp }}/linux-downloads"]);
    }
    expect(planWorkers("macos-pr")).toEqual({ darwin: 3, linux: 3 });
    expect(planWorkers("all")).toEqual({ darwin: 2, linux: 3 });
    expect(readFileSync(join(folder, "../../vitest.config.ts"), "utf8")).toContain('readFileSync(join(import.meta.dirname, ".macos-pr.json")');
    expect(workflow("ci.yml").on["workflow_call"]).toEqual({ inputs: { macos_lane: { type: "string", default: "macos-pr" }, mac_runner: MAC_RUNNER_INPUT } });
    const nightly = workflow("nightly.yml");
    expect(Object.values(nightly.jobs).filter(job => job.uses !== undefined).map(job => (job as { with?: unknown }).with)).toMatchObject([{ macos_lane: "all" }, { macos_lane: "all" }]);
    expect((workflow("main-push.yml").jobs["full"] as { with?: unknown }).with).toBeUndefined();
  });

  test("every pull request gives the five required Mac unit shards priority, without gating the other Mac checks on success", () => {
    for (const file of ["ios.yml", "mac-screenshots.yml", "tui-bundle.yml", "rust.yml", "mac-bridge.yml"]) {
      const jobs = workflow(file).jobs;
      expect(jobs["priority"]).toMatchObject({ uses: "./.github/workflows/mac-priority.yml", permissions: { actions: "read" } });
      const macs = Object.entries(jobs).filter(([, job]) => job["runs-on"]?.includes("macos"));
      expect(macs).toHaveLength(file === "ios.yml" ? 2 : 1);
      for (const [id, job] of macs) {
        expect(job.needs).toEqual(file === "ios.yml" ? ["scope", "priority"] : "priority");
        expect(job.if).toBe(file === "ios.yml" && id === "app-build" ? IOS_BUILD : ["tui-bundle.yml", "rust.yml"].includes(file) ? YIELDS_NOT_RELEASE_PR : "${{ !cancelled() }}");
      }
    }
    // The iPhone jobs use the Mac mini, which the shards never do: only a release's wait, as before.
    expect((workflow("ios.yml").jobs["priority"] as { with?: unknown }).with).toEqual({ mac: "${{ startsWith(github.head_ref, 'release-') && needs.scope.outputs.tests || 'skip' }}" });
    // The package's four binaries and the shards' own engine never wait: something else needs them.
    for (const [file, id] of [["tui-bundle.yml", "binaries"], ["package-build.yml", "binary"], ["ci.yml", "engine-macos"], ["ci.yml", "macos-shard"]] as const) expect(JSON.stringify(workflow(file).jobs[id]!.needs ?? []), id).not.toContain("priority");
    const wait = workflow("mac-priority.yml").jobs["wait"]!;
    expect(wait["runs-on"]).toBe("ubuntu-24.04");
    expect(wait).toMatchObject({ "timeout-minutes": 10 });
    expect(wait.steps).toHaveLength(1);
    expect(wait.steps?.[0]?.["continue-on-error"]).toBe(true);
    const poll = runsOf(wait).join("\n");
    expect(poll).toContain("workflows/ci.yml/runs?event=pull_request&head_sha=");
    expect(poll).toContain("attempts/${run.run_attempt}/jobs");
    expect(poll).toContain("[1, 2, 3, 4, 5].every");
    expect(poll).toContain("node 24 · macos shard ${i}/5");
    expect(poll).toContain('["in_progress", "completed"].includes(j.status)');
    expect(poll).toMatch(/timeout --signal=KILL 240s node .*\|\| exit 0/);
    expect(poll).toContain("if (Date.now() + 10000 >= deadline) break;");
    expect(poll).toContain("Date.now() + 230000");
    expect(poll).toContain("while (Date.now() < deadline)");
    expect(poll).not.toContain("since");
    expect(poll).toContain("r.head_sha === HEAD_SHA");
    expect(poll).toContain("Date.parse(b.created_at) - Date.parse(a.created_at)");
    expect(wait.steps?.some(step => step.uses)).toBe(false);
    expect(wait.steps?.[0]?.env?.["HEAD_SHA"]).toBe("${{ github.event.pull_request.head.sha }}");
    expect(wait.steps?.[0]?.if).toBe("${{ inputs.mac != 'skip' && github.event_name == 'pull_request' }}");
    expect(workflow("mac-priority.yml").on).toEqual({ workflow_call: { inputs: { mac: { description: expect.any(String), type: "string", default: "run" } } } });
  });

  test("only this repository's release pull requests skip the iPhone app build, and no pull request reports screenshots", () => {
    const excluded = ["docs/review.md", "ios/README.md", "swift/README.md", "ios/scripts/capture-ci-screenshots.sh"];
    const TESTS = "Core tests (swift test)", APP = "App build (Simulator, unsigned)";
    const iphone = (event: Event) => Object.fromEntries(reported(event).filter(job => job.workflow === ".github/workflows/ios.yml").map(job => [job.name, job.runs ? job.runner : "skipped"]));
    const always = { "swift tests": "ubuntu-24.04", "swift tests · scope": "ubuntu-24.04" };
    // Nothing Swift: both still report, from Linux, on a release branch too. A release accepts no skip of the tests.
    for (const paths of [excluded, ["src/evidence.ts"], ["test/fixtures/workflow-edit.json"], ["mac/Sources/ToolrollCore/LeadWork.swift"]]) {
      for (const event of [pr(paths), release(paths)]) expect(iphone(event), JSON.stringify(event)).toMatchObject({ ...always, [TESTS]: "ubuntu-24.04", [APP]: "ubuntu-24.04" });
    }
    // A file only the tests read needs the tests, and no app.
    for (const event of [pr(["src/secret-shapes.ts"]), release(["src/secret-shapes.ts"])]) expect(iphone(event)).toMatchObject({ ...always, [TESTS]: "macos-latest", [APP]: "ubuntu-24.04" });
    for (const path of ["ios/App.swift", "ios/Assets.xcassets/Icon.png", "ios/scripts/check-release-hooks.sh", "swift/Shared.swift",
      "test/fixtures/companion-wire.json", "test/fixtures/companion-a/x.json", ".github/workflows/ios.yml"]) {
      const paths = [...excluded, path], fork: Event = { kind: "pull_request", paths, branch: "release-x", fork: true };
      for (const [event, build] of [[pr(paths), "macos-latest"], [release(paths), "skipped"], [fork, "macos-latest"]] as const) {
        expect(reported(event).map(job => job.name)).not.toContain("iOS Simulator screenshots");
        expect(iphone(event), path).toMatchObject({ ...always, [TESTS]: "macos-latest", [APP]: build });
      }
    }
  });

  test("only the maintainer's own iPhone jobs go to the Mac mini, and only while IOS_RUNNER says so", () => {
    const REPO = "ap9000/toolroll", ME = "ap9000";
    const own = { event_name: "pull_request", actor: ME, triggering_actor: ME, repository: REPO, event: { pull_request: { head: { repo: { full_name: REPO } } } } };
    const from = (full_name: string | undefined) => ({ pull_request: { head: { repo: full_name === undefined ? {} : { full_name } } } });
    const cases: [string, string | undefined, object, string][] = [
      ["own pull request", "mac-mini", own, "toolroll-mac"],
      ["dispatched by the maintainer", "mac-mini", { ...own, event_name: "workflow_dispatch", event: {} }, "toolroll-mac"],
      ["switch unset", undefined, own, "macos-latest"],
      ["switch set to something else", "github", own, "macos-latest"],
      ["fork", "mac-mini", { ...own, event: from("evil/toolroll") }, "macos-latest"],
      ["fork since deleted", "mac-mini", { ...own, event: from(undefined) }, "macos-latest"],
      ["someone else's run", "mac-mini", { ...own, actor: "evil" }, "macos-latest"],
      ["re-run by someone else", "mac-mini", { ...own, triggering_actor: "evil" }, "macos-latest"],
      ["dispatched by someone else", "mac-mini", { ...own, event_name: "workflow_dispatch", event: {}, actor: "evil" }, "macos-latest"],
    ];
    for (const [id, need] of [["core-tests", "tests"], ["app-build", "app"]] as const) {
      // GitHub's operators here mean the same in JavaScript, so this evaluates the workflow's own expression.
      const expression = workflow("ios.yml").jobs[id]!["runs-on"]!.replace(/^\$\{\{|\}\}$/g, "");
      const runner = (IOS_RUNNER: string | undefined, github: object, scope: string) =>
        runInNewContext(expression, { vars: { IOS_RUNNER }, github, needs: { scope: { outputs: { [need]: scope } } } }) as string;
      for (const [name, variable, github, expected] of cases) {
        expect(runner(variable, github, "run"), `${id}: ${name}`).toBe(expected);
        expect(runner(variable, github, "skip"), `${id}: ${name}, nothing to do`).toBe("ubuntu-24.04");
      }
    }
  });

  test("only the maintainer's Nightly sends its macOS shards to the Mac mini, one at a time, while IOS_RUNNER says so", () => {
    const own = { event_name: "schedule", actor: "ap9000", triggering_actor: "ap9000", repository: "ap9000/toolroll" };
    const evaluated = (expression: string, context: object) => runInNewContext(expression.replace(/^\$\{\{|\}\}$/g, ""), context) as unknown;
    const nightly = workflow("nightly.yml").jobs, calls = [nightly["ci"]!, nightly["release-candidate"]!];
    const cases: [string, string | undefined, object, string][] = [
      ["on schedule", "mac-mini", own, "toolroll-mac"], ["by hand", "mac-mini", { ...own, event_name: "workflow_dispatch" }, "toolroll-mac"],
      ["switch unset", undefined, own, ""], ["switch set to something else", "github", own, ""],
      ["a fork's own schedule", "mac-mini", { ...own, repository: "evil/toolroll" }, ""],
      ["someone else's run", "mac-mini", { ...own, actor: "evil" }, ""], ["re-run by someone else", "mac-mini", { ...own, triggering_actor: "evil" }, ""],
    ];
    for (const call of calls) for (const [name, IOS_RUNNER, github, expected] of cases)
      expect(evaluated((call as { with?: Record<string, string> }).with!["mac_runner"]!, { vars: { IOS_RUNNER }, github }), name).toBe(expected);
    // One call after the other, passed or not: the Mac mini's second runner stays free for the iPhone jobs.
    expect([calls[1]!.needs, calls[1]!.if]).toEqual(["ci", "${{ !cancelled() }}"]);
    for (const file of ["ci.yml", "release-candidate.yml"]) {
      const shard = workflow(file).jobs["macos-shard"]! as Job & { strategy?: { "max-parallel"?: string } };
      const where = (mac_runner: string) => [shard["runs-on"]!, shard.strategy!["max-parallel"]!].map(one => evaluated(one, { inputs: { mac_runner }, matrix: { shard: 1 } }));
      expect(where("toolroll-mac"), file).toEqual(["toolroll-mac", 1]);
      expect(where(""), file).toEqual(["macos-latest", 5]);
    }
    // A pull request, and a merge to main, name no runner.
    expect((workflow("main-push.yml").jobs["full"] as { with?: unknown }).with).toBeUndefined();
  });

  test("every pull request reports `swift tests`, which passes only when the Swift tests did or nothing needs them", () => {
    const ios = workflow("ios.yml"), join_ = ios.jobs["swift-tests"]!, scope = ios.jobs["scope"]!, core = ios.jobs["core-tests"]!;
    expect(ios.on).toEqual({ pull_request: null, workflow_dispatch: null });
    expect([join_.name, join_.if, join_.needs]).toEqual(["swift tests", "${{ always() }}", ["scope", "core-tests"]]);
    const step = join_.steps![0]!;
    expect(step.env).toEqual({ CORE: "${{ needs.core-tests.result }}", NEEDED: "${{ needs.scope.outputs.tests }}" });
    const verdict = (CORE: string, NEEDED: string) => spawnSync("bash", ["-e", "-c", step.run!], { env: { PATH: process.env["PATH"], CORE, NEEDED } as unknown as NodeJS.ProcessEnv }).status;
    // A scope that failed says nothing, and the tests ran on the Mac.
    for (const needed of ["run", "skip", ""]) {
      expect(verdict("success", needed)).toBe(0);
      for (const core of ["failure", "cancelled", "skipped", ""]) expect(verdict(core, needed), `${core} ${needed}`).toBe(1);
    }
    // Only the scope's own word takes the tests away.
    const TESTS_STEP = "${{ needs.scope.outputs.tests != 'skip' }}";
    expect(core.steps?.find(one => one.run === "swift test")?.if).toBe(TESTS_STEP);
    expect(core.steps?.filter(one => String(one.if).includes("== 'skip'")).map(one => one.run?.split(" ")[0])).toEqual(["echo"]);
    // The rule is the base revision's, and nothing of the candidate's runs beside it. Without one, everything runs.
    const decide = scope.steps!.find(one => one.id === "decide")!;
    expect(decide.run).toContain("script=.trusted-base/scripts/ci-swift-scope.mjs");
    expect(runsOf(scope).join("\n")).not.toMatch(/npm|\$\{\{/);
    const scratch = mkdtempSync(join(tmpdir(), "scope-bootstrap-"));
    try {
      const decided = (BASE_REF: string) => {
        const output = join(scratch, "output");
        rmSync(output, { force: true });
        const result = spawnSync("bash", ["-e", "-o", "pipefail", "-c", decide.run!], { cwd: scratch, encoding: "utf8", env: { PATH: process.env["PATH"], GITHUB_OUTPUT: output, BASE_REF, BASE: "a".repeat(40), TESTED_SHA: "b".repeat(40) } as unknown as NodeJS.ProcessEnv });
        expect(result.status, result.stderr).toBe(0);
        return readFileSync(output, "utf8");
      };
      expect(decided("main")).toBe("tests=run\napp=run\n");
      // With a rule that spares everything: not on a pull request into another branch, whose checks outlive a new base.
      mkdirSync(join(scratch, ".trusted-base/scripts"), { recursive: true });
      writeFileSync(join(scratch, ".trusted-base/scripts/ci-swift-scope.mjs"), "console.log('tests=skip\\napp=skip');\n");
      expect(decided("main")).toBe("tests=skip\napp=skip\n");
      for (const other of ["lane/first-of-two", ""]) expect(decided(other)).toBe("tests=run\napp=run\n");
      expect(decide.env).toMatchObject({ BASE_REF: "${{ github.base_ref }}" });
    } finally { rmSync(scratch, { recursive: true, force: true }); }
  });

  test("the Swift rule: a diff that can't be read runs everything, and it knows every file the Swift tests read", () => {
    for (const unread of [null, []]) expect(swiftScope(unread)).toMatchObject({ tests: true, app: true });
    const git = (diff: string) => (args: string[]) => args[0] === "merge-base" ? "c".repeat(40) + "\n" : diff;
    const [base, head] = ["a".repeat(40), "b".repeat(40)];
    expect(pullRequestPaths(git("src/a.ts\0ios/a b.swift\0"), base, head)).toEqual(["src/a.ts", "ios/a b.swift"]);
    expect(pullRequestPaths(git("src/a.ts\0ios/cut"), base, head)).toBeNull();
    expect(pullRequestPaths(git(""), undefined, head)).toBeNull();
    expect(pullRequestPaths(() => { throw new Error("no such commit"); }, base, head)).toBeNull();
    // 2026-12-26: src/evidence.ts lost the key list a Swift test reads, and the change merged red.
    const root = join(folder, "../.."), tests = join(root, "ios/Packages/ToolrollCompanionCore/Tests");
    const text = readdirSync(tests, { recursive: true, encoding: "utf8" }).filter(name => name.endsWith(".swift")).map(name => readFileSync(join(tests, name), "utf8")).join("\n");
    const read = [...[...text.matchAll(/repoFile\("([^"]+)"/g)].map(one => one[1]!), ...[...text.matchAll(/repoFixture\("([^"\\]+)/g)].map(one => `test/fixtures/${one[1]!}`),
      ...[...text.matchAll(/appendingPathComponent\("(\w+\/[^"\\]+)/g)].map(one => one[1]!).filter(path => path !== "test/fixtures/" && existsSync(join(root, path.split("/")[0]!)))];
    expect(read).toEqual(expect.arrayContaining(["src/secret-shapes.ts", "test/fixtures/companion-wire.json", "test/fixtures/engine-api/", "test/fixtures/companion-secrets.json"]));
    expect(read.filter(path => !swiftScope([path]).tests)).toEqual([]);
  });

  // 2026-12-29: only one of the Mac app's packages was kept, so every run cloned the rest without signing in, and GitHub refused.
  test("every pull request job that builds the Mac app keeps all of its locked Swift packages", () => {
    const keeping = ["ci.yml", "mac-screenshots.yml", "mac-bridge.yml", "mac-computer-use.yml"].map(file => {
      const jobs = Object.values(workflow(file).jobs).filter(job => runsOf(job).some(run => run.includes("mac/scripts/seed-ghostty.sh")));
      return jobs.map(job => job.steps!.find(step => step.uses?.startsWith("actions/cache") && JSON.stringify(step.with).includes("org.swift.swiftpm"))?.with);
    });
    const kept = {
      path: "~/Library/Caches/org.swift.swiftpm/artifacts\n~/Library/Caches/org.swift.swiftpm/repositories\n",
      key: "mac-swiftpm-v1-${{ hashFiles('mac/scripts/seed-ghostty.sh', 'mac/Package.resolved') }}",
    };
    expect(keeping).toEqual([[kept], [kept], [kept], [kept]]);
  });

  test("only main's nightly app job saves SwiftPM downloads under the exact Xcode and iPhone lock file key", () => {
    const ios = workflow("ios.yml").jobs, nightly = workflow("ios-nightly.yml").jobs;
    const writer = nightly["app-build"]!;
    const inputs = {
      path: "~/Library/Caches/org.swift.swiftpm/repositories\n~/Library/Caches/org.swift.swiftpm/artifacts\n",
      key: "ios-swiftpm-${{ steps.xcode.outputs.version }}-${{ hashFiles('ios/ToolrollCompanion.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved') }}",
    };
    for (const job of [ios["core-tests"]!, ios["app-build"]!, writer, nightly["screenshots"]!]) {
      const steps = job.steps!, caches = steps.filter(step => step.uses?.startsWith("actions/cache"));
      expect(caches.map(step => step.uses?.split("@")[0])).toEqual(job === writer ? ["actions/cache/restore", "actions/cache/save"] : ["actions/cache/restore"]);
      for (const cache of caches) expect(cache.with).toEqual(inputs);
      const xcode = steps.findIndex(step => step.id === "xcode");
      expect(steps[xcode]?.run).toContain("xcodebuild -version");
      expect(steps[xcode]?.run).toContain("GITHUB_OUTPUT");
      expect(xcode).toBeLessThan(steps.indexOf(caches[0]!));
      expect(steps.indexOf(caches[0]!)).toBeLessThan(steps.findIndex(step => step.run?.includes("build-ci.sh")));
    }
    expect(writer.steps?.find(step => step.uses?.startsWith("actions/cache/restore@"))?.id).toBe("packages");
    expect(writer.steps?.at(-1)?.if).toBe("${{ github.ref == 'refs/heads/main' && steps.packages.outputs.cache-hit != 'true' }}");
  });

  test("the two iPhone Macs split clean builds, keeping every device check on PRs and dispatch", () => {
    const ios = workflow("ios.yml").jobs;
    const nightly = workflow("ios-nightly.yml");
    expect(Object.keys(workflow("ios.yml").on).sort()).toEqual(["pull_request", "workflow_dispatch"]);
    expect(Object.keys(nightly.on).sort()).toEqual(["schedule", "workflow_dispatch"]);
    expect(Object.keys(nightly.jobs).sort()).toEqual(["app-build", "screenshots"]);
    const core = ios["core-tests"]!, app = ios["app-build"]!, full = nightly.jobs["app-build"]!, shots = nightly.jobs["screenshots"]!;
    expect(Object.keys(ios).sort()).toEqual(["app-build", "core-tests", "priority", "scope", "swift-tests"]);
    for (const job of [core, app, full, shots]) {
      expect(RUNNERS[job["runs-on"]!]?.({ kind: "workflow_dispatch" }) ?? job["runs-on"]).toBe("macos-latest");
      expect(job.strategy).toBeUndefined();
      expect(JSON.stringify(job)).not.toContain("continue-on-error");
    }
    expect(full.needs).toBeUndefined();
    expect(full.if).toBeUndefined();
    expect(shots.needs).toBeUndefined();
    expect(core.steps?.find(step => step.run === "swift test")).toMatchObject({ "working-directory": "ios/Packages/ToolrollCompanionCore" });
    const toolchain = core.steps!.find(step => step.id === "xcode")!.run;
    const command = (mode: string) => `bash ios/scripts/build-ci.sh ${mode} "$RUNNER_TEMP/dd"`;
    const note = (job: Job) => job.steps![0]!.run;
    expect(runsOf(core).filter(Boolean)).toEqual([note(core), toolchain, "swift test", command("debug"), command("device")]);
    expect(runsOf(app).filter(Boolean)).toEqual([note(app), toolchain, command("release")]);
    expect(runsOf(full).filter(Boolean)).toEqual([toolchain, command("debug"), command("release"), command("device")]);
    expect({ ...full.steps?.[0], if: undefined }).toEqual({ ...app.steps?.[1], if: undefined });
    // Without `!cancelled()`, so a step that fails still stops the ones after it.
    const needed = (need: string) => `\${{ needs.scope.outputs.${need} != 'skip' }}`;
    for (const step of core.steps!.slice(1)) expect(step.if).toBe(step.run?.includes("build-ci.sh") || step.uses?.startsWith("actions/cache/") ? IOS_BUILD_STEP : needed("tests"));
    for (const step of app.steps!.slice(1)) expect(step.if).toBe(needed("app"));
    for (const [job, need] of [[core, "tests"], [app, "app"]] as const) expect(job.steps![0]!.if).toBe(needed(need).replace("!=", "=="));
    expect(full.steps?.filter(step => step.if)).toEqual([expect.objectContaining({ uses: expect.stringMatching(/^actions\/cache\/save@/) })]);
    expect(JSON.stringify(ios)).not.toMatch(/screenshots|simctl/);
    const build = readFileSync(join(folder, "../../ios/scripts/build-ci.sh"), "utf8");
    expect(build.match(/build-for-testing/g)).toHaveLength(1);
    expect(build).not.toMatch(/ONLY_ACTIVE_ARCH=YES|-jobs 1/);
    expect(build).toContain("ONLY_ACTIVE_ARCH=NO");
    expect(build).toContain('build Release "iOS Simulator"');
    expect(build).toContain("build Debug iOS");
    expect(build).toContain('check-release-hooks.sh "$app"');
    expect(build).toContain("check-release-hooks.sh --device-debug");
    expect(build).toContain("-onlyUsePackageVersionsFromResolvedFile");
    expect(build).toContain("PrivacyInfo.xcprivacy");
    for (const kind of ["schedule", "workflow_dispatch"] as const) expect(executed({ kind })).toContain("iOS Simulator screenshots");
    expect(JSON.stringify(shots)).not.toContain("continue-on-error");
    expect(shots.steps?.every(step => !step.if)).toBe(true);
    expect(runsOf(shots).join("\n")).toContain("bash ios/scripts/build-ci.sh debug");
    expect(runsOf(shots).join("\n")).toContain("bash ios/scripts/capture-ci-screenshots.sh");
    expect(shots.steps?.at(-1)?.with).toMatchObject({ name: "ios-screenshots", "if-no-files-found": "error" });
    const capture = readFileSync(join(folder, "../../ios/scripts/capture-ci-screenshots.sh"), "utf8");
    expect(capture).toContain("xcodebuild test-without-building");
    expect(capture).toContain("ToolrollCompanionUITests/TurboModeJourneyUITests");
    expect(capture).toContain("status card details activity paused long hidden");
    expect(capture).toContain('verify "$out_dir"');
  });

  test("only a pull request's Simulator builds leave Intel out: nightly, manual and device builds keep every architecture", () => {
    const ios = workflow("ios.yml").jobs, nightly = workflow("ios-nightly.yml");
    const builds = (job: Job) => job.steps!.filter(step => step.run?.includes("build-ci.sh"));
    const asked = (job: Job, event_name: string) => builds(job).map(step => {
      const value = step.env?.["IOS_SIMULATOR_ARCHS"];
      return value === undefined ? "" : runInNewContext(String(value).replace(/^\$\{\{|\}\}$/g, ""), { github: { event_name } }) as string;
    });
    // Core tests builds Debug for the Simulator, then for a device; App build builds Release.
    expect([asked(ios["core-tests"]!, "pull_request"), asked(ios["app-build"]!, "pull_request")]).toEqual([["arm64", ""], ["arm64"]]);
    expect([asked(ios["core-tests"]!, "workflow_dispatch"), asked(ios["app-build"]!, "workflow_dispatch")]).toEqual([["", ""], [""]]);
    for (const file of ["ios.yml", "ios-nightly.yml"]) expect(workflow(file)).not.toHaveProperty("env");
    expect(JSON.stringify(nightly)).not.toContain("ARCHS");

    // The script itself, with a stand-in for Xcode that prints what it was asked to build.
    const bin = mkdtempSync(join(tmpdir(), "ios-archs-"));
    try {
      writeFileSync(join(bin, "xcodebuild"), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
      const build = (mode: string, archs?: string) => spawnSync("bash", [join(folder, "../../ios/scripts/build-ci.sh"), mode, join(bin, "dd")], {
        encoding: "utf8", env: { PATH: `${bin}:${process.env["PATH"]}`, ...(archs === undefined ? {} : { IOS_SIMULATOR_ARCHS: archs }) } as unknown as NodeJS.ProcessEnv });
      const words = (mode: string, archs?: string) => build(mode, archs).stdout.split("\n").filter(word => /ARCH/.test(word));
      for (const mode of ["debug", "release"]) {
        expect(words(mode, "arm64")).toEqual(["ONLY_ACTIVE_ARCH=NO", "ARCHS=arm64"]);
        for (const unset of [undefined, ""]) expect(words(mode, unset)).toEqual(["ONLY_ACTIVE_ARCH=NO"]);
      }
      expect(words("device", "arm64")).toEqual(["ONLY_ACTIVE_ARCH=NO"]);
      expect(build("debug", "x86_64")).toMatchObject({ status: 2, stdout: "" });
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  test("item 4: the scripted journeys run on every pull request, scripted only: the core lanes required, the app lane advisory", () => {
    const journeys = workflow("journeys.yml");
    expect(journeys.on).toEqual({ pull_request: null, workflow_call: null });
    expect(journeys.permissions).toEqual({ contents: "read" });
    let job = journeys.jobs["journeys-core"]!;
    expect(job.if).toBe(DOCS_ONLY_LANE);
    const names = ["journeys-core", "journeys-flows", "journeys-roadmap"].flatMap(id => checks(journeys.jobs[id]!, id, pr(["src/x.ts"]), "journeys.yml").map(one => one.name)).sort();
    expect(names).toEqual([...JOURNEY_CHECKS].sort());
    expect(Object.entries(ADVISORY_PR_CHECKS).filter(([, file]) => file === JOURNEYS)).toEqual([]);
    // The advisory app lane: a workflow of its own (publication waits for journeys.yml's whole run), the same steps.
    const appFile = workflow("journeys-app.yml");
    expect(appFile.on).toEqual({ pull_request: null });
    expect(appFile.permissions).toEqual({ contents: "read" });
    const appJob = appFile.jobs["journeys"]!;
    expect(Object.keys(appFile.jobs).sort()).toEqual(["journeys", "scope"]);
    expect(appJob.if).toBe(DOCS_ONLY_LANE);
    expect(checks(appJob, "journeys", pr(["src/x.ts"]), "journeys-app.yml").map(one => one.name)).toEqual(["journeys · app (scripted)"]);
    expect(Object.entries(ADVISORY_PR_CHECKS).filter(([, file]) => file === JOURNEYS_APP).map(([name]) => name)).toEqual(["journeys · app (scripted)"]);
    expect(Object.values(PROOF_EVENTS)).toHaveLength(2);
    expect(Object.keys(PROOF_EVENTS)).not.toContain(JOURNEYS_APP);
    // The core lane's own steps (the end-to-end contract suite) are journeys.yml's alone; every other step is shared.
    const coreOnly = (one: NonNullable<Job["steps"]>[number]) => String(one.if ?? "").includes("env.LANE == 'core'");
    const contract = (job.steps ?? []).filter(coreOnly);
    // One core-only step runs the core journeys beside the contract suite and the deck under one shell: each command's
    // own exit status comes from `wait` (never from a file), and the step fails unless all three passed.
    expect(contract.map(step => [step.name, step.if])).toEqual([
      ["Core lane, journeys beside the contract suite and decide deck", "${{ env.LANE == 'core' }}"],
    ]);
    const coreRun = contract[0]!.run!;
    expect(coreRun).toMatch(/npx vitest run --config test\/e2e\/vitest\.config\.ts > "\$side\/contracts\.log" 2>&1 & contracts=\$!/);
    expect(coreRun).toMatch(/node scripts\/decide-deck-e2e\.mjs --journeys scripted --skip-build --output "\$RUNNER_TEMP\/journeys\/decide-deck" > "\$side\/deck\.log" 2>&1 & deck=\$!/);
    expect(coreRun).toContain('node scripts/e2e-parallel.mjs scripts/app-e2e.mjs --skip-build --journeys scripted --at-once 3 --output "$RUNNER_TEMP/journeys" --run-groups "task,console,onboarding,easy-start,flows" --every-group || journeys_code=$?');
    expect(coreRun).toContain('contracts_code=0; wait "$contracts" || contracts_code=$?');
    expect(coreRun).toContain('deck_code=0; wait "$deck" || deck_code=$?');
    expect(coreRun).toContain('marker="$(openssl rand -hex 16)"');
    expect(coreRun.trim().split("\n").at(-1)).toBe('[ "$journeys_code" = 0 ] && [ "$contracts_code" = 0 ] && [ "$deck_code" = 0 ]');
    expect(coreRun).not.toMatch(/\.exit\b/);
    // The shared journeys step runs every other lane; the core lane's groups live in the core step alone.
    const shared = (job.steps ?? []).find(step => step.name === "Scripted journeys, groups side by side")!;
    expect(shared.if).toBe("${{ env.LANE != 'core' }}");
    expect(shared.run).not.toContain("core)");
    job = { ...job, steps: (job.steps ?? []).filter(step => !coreOnly(step)) };
    const stepNames = (one: Job) => (one.steps ?? []).map(step => step.name ?? step.uses ?? step.run);
    expect(stepNames(appJob)).toEqual(stepNames(job));
    const journeyStep = (one: Job) => (one.steps ?? []).find(step => step.name === "Scripted journeys, groups side by side")!;
    for (const [index, step] of (appJob.steps ?? []).entries()) {
      if (step === journeyStep(appJob)) continue;
      const same = (job.steps ?? [])[index]!;
      // The failure upload differs by its artifact's name alone.
      const artifact = (one: typeof step) => one.uses === "actions/upload-artifact@v4" ? { ...one, with: { ...(one.with as object), name: undefined } } : one;
      expect(artifact(step), `journeys-app.yml step ${index}`).toEqual(artifact(same));
      if (step.uses === "actions/upload-artifact@v4") expect((step.with as Record<string, unknown>)["name"]).toBe("journeys-app");
    }
    const { LANE: _lane, ...appEnv } = journeyStep(job).env ?? {};
    expect(journeyStep(appJob).env).toEqual(appEnv);
    expect({ ...appJob, steps: undefined }).toEqual({ ...job, name: "journeys · app (scripted)", env: { TESTED_SHA: (job.env as Record<string, string>)["TESTED_SHA"] }, strategy: undefined, steps: undefined });
    for (const name of JOURNEY_CHECKS) expect((REQUIRED_PR_CHECKS_WORKFLOW as Record<string, string>)[name], name).toBe(JOURNEYS);
    // The core and app lanes split app-e2e's scripted groups: every one in exactly one lane, so a new group never
    // runs nowhere, and the core lane is the required set (task, console, onboarding, easy start, flows).
    const lanes = runsOf(job).find(one => one.includes("case \"$LANE\""))!;
    const coreStep = runsOf(journeys.jobs["journeys-core"]!).find(one => one.includes("contracts=$!"))!;
    const core = (/--run-groups "([^"]+)" --every-group/.exec(coreStep)?.[1] ?? "").split(",").filter(Boolean);
    const appRun = runsOf(appJob).find(one => one.includes("e2e-parallel.mjs"))!;
    const app = (/groups="([^"]+)"/.exec(appRun)?.[1] ?? "").split(",").filter(Boolean);
    expect(core).toEqual(["task", "console", "onboarding", "easy-start", "flows"]);
    const listed = spawnSync(process.execPath, ["scripts/app-e2e.mjs", "--groups", "--json"], { encoding: "utf8" });
    const scripted = (JSON.parse(listed.stdout) as { name: string; ownScripted: number }[]).filter(one => one.ownScripted > 0).map(one => one.name);
    expect([...core, ...app].sort()).toEqual([...scripted].sort());
    expect(core.filter(one => app.includes(one))).toEqual([]);
    // Every lane runs every group it names, or at least one, or fails (scripts/e2e-parallel.mjs --every-group).
    expect(lanes).toContain('${groups:+--run-groups "$groups"} --every-group');
    expect(appRun).toContain('--run-groups "$groups" --every-group');
    expect(appRun).toContain("--journeys scripted");
    expect(JSON.stringify(appFile)).not.toMatch(/secrets\.|API_KEY|--journeys (real|all)/);
    const run = runsOf(job).find(one => one.includes("e2e-parallel.mjs"))!;
    expect(run).toContain("--journeys scripted");
    // No model calls: no secret, no provider key, and never another --journeys.
    expect(JSON.stringify(journeys)).not.toMatch(/secrets\.|API_KEY|--journeys (real|all)/);
    expect(job.env?.["TESTED_SHA"]).toBe("${{ github.event.pull_request.head.sha || github.sha }}");
  });
});

describe("the upgrade test on pull requests (.github/workflows/upgrade-path.yml)", () => {
  const upgrade = workflow("upgrade-path.yml");
  const job = upgrade.jobs["upgrade"]!, scope = upgrade.jobs["scope"]!;

  test("it is advisory, reads only, holds no secret, and the release check keeps its own step", () => {
    expect(upgrade.on).toEqual({ pull_request: null });
    expect(upgrade.permissions).toEqual({ contents: "read" });
    expect(JSON.stringify(upgrade)).not.toMatch(/secrets\.|API_KEY|NPM_TOKEN|GITHUB_TOKEN/);
    expect(Object.entries(ADVISORY_PR_CHECKS).filter(([, file]) => file === ".github/workflows/upgrade-path.yml").map(([name]) => name).sort()).toEqual(["upgrade path", "upgrade path · scope"]);
    expect(REQUIRED_PR_CHECKS.filter(name => name.startsWith("upgrade path"))).toEqual([]);
    expect(readFileSync(join(import.meta.dirname, "..", "scripts", "release-check.mjs"), "utf8")).toContain('"scripts/upgrade-path.mjs"');
  });

  test("the candidate's code runs only as the candidate's user, from the base revision's harness, with its canary", () => {
    const runs = runsOf(job).filter(one => one !== "");
    const loaders = runs.filter(one => /\b(npm (ci|run)|upgrade-path\.mjs|engine-build\.mjs|cargo)\b/.test(one) && !one.includes("config get cache") && !one.includes("cargo_src"));
    expect(loaders.length).toBeGreaterThanOrEqual(4);
    for (const one of loaders) expect(one, one).toMatch(/^"\$RUNNER_TEMP\/candidate" run /);
    expect(runs.some(one => one.includes('"$RUNNER_TEMP/candidate" canary'))).toBe(true);
    expect(runs.find(one => one.includes("prepare --workspace"))).toContain("harness=.trusted-base/scripts");
    for (const step of job.steps ?? []) if (step.uses?.startsWith("actions/checkout")) expect(step.with?.["persist-credentials"]).toBe(false);
    // Nothing the workflow hands the candidate is outside the harness's allowlist, so the base revision's copy takes it.
    expect(runs.find(one => one.includes("upgrade-path.mjs"))).toBe('"$RUNNER_TEMP/candidate" run --env CI=true -- node scripts/upgrade-path.mjs');
  });

  test("the scope job loads nothing of the candidate's: it runs the base revision's rule", () => {
    const decide = runsOf(scope).find(one => one.includes("decide"))!;
    expect(decide).toContain("script=.trusted-base/scripts/ci-upgrade-scope.mjs");
    expect(runsOf(scope).join("\n")).not.toMatch(/npm (ci|install|run)/);
  });
});

describe("release-from-main part B: CI reuse workflow contract (scripts/ci-reuse.mjs)", () => {
  test("scope in ci.yml and native-lanes.yml checks the exact CI_REUSE_CHECKS list from .trusted-base with read-only permissions", () => {
    for (const file of ["ci.yml", "native-lanes.yml"]) {
      const scope = workflow(file).jobs["scope"]!;
      expect(scope.permissions, file).toEqual({ contents: "read", actions: "read", "pull-requests": "read" });
      expect(scope.outputs, file).toEqual(file === "ci.yml" ? { areas: "${{ steps.decide.outputs.areas }}", reuse: "${{ steps.reuse.outputs.reuse }}", release_files: "${{ steps.mac.outputs.release_files }}" } : { areas: "${{ steps.decide.outputs.areas }}", reuse: "${{ steps.reuse.outputs.reuse }}" });
      const reuse = scope.steps?.find(step => step.id === "reuse");
      expect(reuse?.run, file).toContain("reuser=.trusted-base/scripts/ci-reuse.mjs");
      expect(reuse?.run, file).not.toContain("reuser=scripts/ci-reuse.mjs");
      expect(parseRequired(String(reuse?.env?.["REUSE_CHECKS"])), file).toEqual({ ...CI_REUSE_CHECKS });
    }
    // Every required ci.yml check is covered by CI_REUSE_CHECKS.
    const ciRequired = Object.entries(REQUIRED_PR_CHECKS_WORKFLOW).filter(([, file]) => file === CI).map(([name]) => name);
    for (const name of ciRequired) expect(CI_REUSE_CHECKS[name as keyof typeof CI_REUSE_CHECKS], name).toBe(CI);
  });

  test("every ci.yml check independently verifies reuse from .trusted-base with full history and never skips on reuse", () => {
    const ci = workflow("ci.yml");
    const checkedJobs: [string, string][] = [
      ["test", "node ${{ matrix.node }} · ubuntu-latest"],
      ["macos", "node 24 · macos-latest"],
      ["node-latest", "node 26 · SQLite"],
      ["linux-native-containment", "linux native containment · delegated cgroup v2"],
      ["linux-fence", "linux fence · sandbox-runtime"],
      ["native-windows", "Windows Job Object containment"],
      ["git-floor", "git 2.41 · debian trixie"],
      ["git-247", "git 2.47 · debian trixie"],
    ];
    for (const [id, checkName] of checkedJobs) {
      const job = ci.jobs[id]!;
      expect(job.permissions, id).toEqual({ contents: "read", actions: "read", "pull-requests": "read" });
      const checkout = job.steps?.find(step => step.uses?.startsWith("actions/checkout@") && step.with?.["ref"] === "${{ env.TESTED_SHA }}");
      expect(checkout?.with?.["fetch-depth"], id).toBe(0);
      expect(checkout?.with?.["persist-credentials"], id).toBe(false);
      const reuseStep = job.steps?.find(step => step.name === "Reuse proven check from base");
      expect(reuseStep?.if, id).toBe(REUSE_STEP);
      expect(reuseStep?.env?.["CHECK"], id).toBe(checkName);
      expect(reuseStep?.run, id).toBe('node .trusted-base/scripts/ci-reuse.mjs verify --event "$EVENT" --base-ref "$BASE_REF" --base "$BASE_SHA" --head "$TESTED_SHA" --repo "$GITHUB_REPOSITORY" --root "$GITHUB_WORKSPACE" --check "$CHECK" --workflow .github/workflows/ci.yml');
    }
    // The nightly Node 22 workflow never reuses CI.
    expect(JSON.stringify(workflow("release-candidate.yml"))).not.toContain("ci-reuse.mjs");
  });
});

describe("bare-scope scripts", () => {

  // That job installs nothing, so the rule must load from a bare checkout. An import of a package anywhere in what the
  // script loads fails the job, and a failed scope job runs the upgrade test on every pull request (it did: `yaml`).
  test.each(["ci-upgrade-scope.mjs", "ci-scope.mjs", "ci-reuse.mjs"])("%s loads with nothing installed: only Node's own modules and its own files", script => {
    const seen = new Set<string>();
    const load = (file: string): void => {
      if (seen.has(file)) return;
      seen.add(file);
      const source = readFileSync(join(import.meta.dirname, "..", "scripts", file), "utf8");
      for (const [, , from] of source.matchAll(/^\s*(import|export)\b[^"'\n]*?from\s+["']([^"']+)["']/gm)) {
        if (from!.startsWith("node:")) continue;
        expect(from, `${file} imports ${from}`).toMatch(/^\.\/[a-z0-9-]+\.mjs$/);
        load(from!.slice(2));
      }
      expect(source, `${file} loads something at run time`).not.toMatch(/\bimport\(|\brequire\(/);
    };
    load(script);
    expect(seen.size).toBeGreaterThan(1);
    // And it does: a copy of only those files runs, and answers.
    // The real path: each script runs only when it is the file Node was started on, and compares resolved paths.
    const bare = realpathSync(mkdtempSync(join(tmpdir(), "bare-scope-")));
    try {
      mkdirSync(join(bare, "scripts"));
      for (const file of seen) writeFileSync(join(bare, "scripts", file), readFileSync(join(import.meta.dirname, "..", "scripts", file)));
      const ran = spawnSync(process.execPath, [join(bare, "scripts", script), "nothing"], { cwd: bare, encoding: "utf8" });
      expect(ran.stderr).not.toContain("ERR_MODULE_NOT_FOUND");
      expect(ran.status).toBe(2);
    } finally { rmSync(bare, { recursive: true, force: true }); }
  });

  test.each([
    // [what, changed files, the test runs]
    ["the store", ["src/store.ts"], true],
    ["the updater", ["src/toolroll-update.ts"], true],
    ["a new runtime file", ["src/new-thing.ts"], true],
    ["a script it loads", ["scripts/provider-gate.mjs"], true],
    ["a diff that couldn't be read", null, true],
    ["docs", ["docs/plans/x.md", "CHANGELOG.md"], false],
    ["tests", ["src/store.test.ts", "test/helper.ts"], false],
    ["the browser's code and styles", ["src/browser/page.tsx", "src/design/kit.css"], false],
    ["a journey script", ["scripts/app-e2e.mjs"], false],
    ["docs beside the store", ["docs/a.md", "src/store.ts"], true],
  ] as [string, string[] | null, boolean][])("%s", (_what, changed, runs) => {
    expect(upgradeScope(changed).run).toBe(runs);
  });

  test("it reads the merge base to the head commit, and a diff it can't read runs the test", () => {
    const base = "a".repeat(40), head = "b".repeat(40), from = "c".repeat(40);
    const asked: string[][] = [];
    const git = (args: string[]) => { asked.push(args); return args[0] === "merge-base" ? `${from}\n` : "src/store.ts\0"; };
    expect(pullRequestChanges(git, base, head)).toEqual(["src/store.ts"]);
    expect(asked[1]).toEqual(["diff", "--no-renames", "--name-only", "-z", from, head, "--"]);
    expect(pullRequestChanges(() => { throw new Error("no such commit"); }, base, head)).toBeNull();
    expect(pullRequestChanges(git, "not-a-sha", head)).toBeNull();
  });
});

/** Contents standing for a version-only change, for checks that know only which paths changed. */
const VERSION_ONLY_CONTENTS = { "package.json": { before: "{}", after: "{}" }, "package-lock.json": { before: "{}", after: "{}" } };

describe("ci-scope.mjs: release_files identifies changes eligible for a Mac base check", () => {
  const m = (...paths: string[]) => paths.map(path => ({ status: "M", paths: [path] }));
  const contents = VERSION_ONLY_CONTENTS;
  test("only in-place modifications of package.json, package-lock.json and CHANGELOG.md count, on any pull request branch", () => {
    expect(releaseFilesOnly({ event: "pull_request", entries: m("package.json", "package-lock.json", "CHANGELOG.md"), contents }).only).toBe(true);
    expect(releaseFilesOnly({ event: "pull_request", entries: m("CHANGELOG.md") }).only).toBe(true);
    // Without contents, a modified package.json or package-lock.json can't be shown version-only, so it fails closed.
    expect(releaseFilesOnly({ event: "pull_request", entries: m("package.json", "package-lock.json", "CHANGELOG.md") }).only).toBe(false);
    expect(releaseFilesOnly({ event: "pull_request", entries: m("package.json", "src/release.ts") }).only).toBe(false);
    expect(releaseFilesOnly({ event: "pull_request", entries: [{ status: "A", paths: ["CHANGELOG.md"] }] }).only).toBe(false);
    expect(releaseFilesOnly({ event: "pull_request", entries: [{ status: "D", paths: ["package.json"] }] }).only).toBe(false);
    expect(releaseFilesOnly({ event: "pull_request", entries: [] }).only).toBe(false);
    expect(releaseFilesOnly({ event: "pull_request", entries: null }).only).toBe(false);
    expect(releaseFilesOnly({ event: "schedule", entries: m("package.json") }).only).toBe(false);
  });

  test("package.json and package-lock.json count only when nothing but their version fields changed", () => {
    const pkg = (version: string, script = "vitest run") => JSON.stringify({ name: "toolroll", version, scripts: { test: script } }, null, 2);
    const lock = (version: string, dep = "1.0.0") => JSON.stringify({ name: "toolroll", version, lockfileVersion: 3, packages: { "": { name: "toolroll", version }, "node_modules/x": { version: dep } } }, null, 2);
    const only = (paths: string[], files: Record<string, { before: string; after: string } | null>) =>
      releaseFilesOnly({ event: "pull_request", entries: m(...paths), contents: files }).only;
    const bumped = { "package.json": { before: pkg("0.9.1"), after: pkg("0.9.2") }, "package-lock.json": { before: lock("0.9.1"), after: lock("0.9.2") } };
    expect(only(["package.json", "package-lock.json", "CHANGELOG.md"], bumped)).toBe(true);
    expect(only(["package.json"], bumped)).toBe(true);
    // Key order and formatting aren't content.
    expect(only(["package.json"], { "package.json": { before: '{"name":"toolroll","version":"0.9.1"}', after: `{ "version": "0.9.2", "name": "toolroll" }` } })).toBe(true);
    // A script edit in package.json, even beside a version bump, runs macOS.
    expect(only(["package.json", "CHANGELOG.md"], { ...bumped, "package.json": { before: pkg("0.9.1"), after: pkg("0.9.1", "vitest run --shard") } })).toBe(false);
    expect(only(["package.json"], { ...bumped, "package.json": { before: pkg("0.9.1"), after: pkg("0.9.2", "vitest run --shard") } })).toBe(false);
    // A dependency change in the lock file runs macOS.
    expect(only(["package-lock.json"], { ...bumped, "package-lock.json": { before: lock("0.9.1"), after: lock("0.9.2", "1.0.1") } })).toBe(false);
    // Unreadable or unparsable contents fail closed.
    expect(only(["package.json"], { "package.json": null })).toBe(false);
    expect(only(["package.json"], { "package.json": { before: "not json", after: pkg("0.9.2") } })).toBe(false);
    expect(only(["package-lock.json"], {})).toBe(false);
  });

  test("the command reads the diff's contents: a version bump is release_files, a script edit in package.json is not", () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-scope-release-"));
    try {
      const git = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" }).stdout.trim();
      git("init", "-q", "-b", "main");
      const write = (name: string, text: string) => writeFileSync(join(dir, name), text);
      const pkg = (version: string, script = "vitest run") => JSON.stringify({ name: "toolroll", version, scripts: { test: script } }) + "\n";
      const lock = (version: string) => JSON.stringify({ name: "toolroll", version, lockfileVersion: 3, packages: { "": { name: "toolroll", version } } }) + "\n";
      write("package.json", pkg("0.9.1")); write("package-lock.json", lock("0.9.1")); write("CHANGELOG.md", "# Changelog\n");
      git("add", "."); git("commit", "-qm", "base");
      const base = git("rev-parse", "HEAD");
      const decide = (head: string) => spawnSync(process.execPath, [join(process.cwd(), "scripts/ci-scope.mjs"), "decide", "--event", "pull_request", "--head-ref", "release-1", "--base", base, "--head", head, "--root", dir], { encoding: "utf8" }).stdout.trim().split(String.fromCharCode(10));
      write("package.json", pkg("0.9.2")); write("package-lock.json", lock("0.9.2")); write("CHANGELOG.md", "# Changelog\n\n## 0.9.2\n");
      git("commit", "-qam", "bump");
      const head = git("rev-parse", "HEAD");
      expect(decide(head)).toContain("release_files=true");
      git("checkout", "-q", "-b", "script", base);
      write("package.json", pkg("0.9.1", "vitest run --shard"));
      git("commit", "-qam", "script");
      const other = git("rev-parse", "HEAD");
      expect(decide(other)).toContain("release_files=false");

      const jobs = workflow("ci.yml").jobs, steps = jobs["macos"]!.steps!;
      const decideStep = jobs["scope"]!.steps!.find(step => step.id === "decide")!;
      const mac = jobs["scope"]!.steps!.find(step => step.id === "mac")!;
      const again = steps.find(step => step.name === "Release files only, proven again")!;
      expect(mac.if).toBe("${{ steps.decide.outputs.release_files == 'true' && steps.reuse.outputs.reuse != 'true' }}");
      expect(again.if).toBe(RELEASE_FILES_STEP);
      for (const step of [mac, again]) {
        expect(step.env).toMatchObject({ EVENT: "${{ github.event_name }}", BASE_REF: "${{ github.event.pull_request.base.ref }}",
          BASE_SHA: "${{ github.event.pull_request.base.sha }}", GITHUB_TOKEN: "${{ github.token }}" });
        expect(step.run).toContain("node .trusted-base/scripts/ci-reuse.mjs verify-mac-base");
      }
      const shards = steps.find(step => step.name === "Every shard passed")!;
      expect(shards.if).toBe(NOT_REUSE_OR_RELEASE_FILES_STEP);
      expect(steps.at(-1)!.if).toBe(NOT_REUSE_OR_RELEASE_FILES_STEP);
      // Run the actual shell steps with a local Git history and only a main-push result available.
      const trusted = ".trusted-base/scripts";
      mkdirSync(join(dir, trusted), { recursive: true });
      for (const name of ["deploy-git", "release-verify", "upgrade-rule"]) {
        write(`${trusted}/${name}.mjs`, readFileSync(`scripts/${name}.mjs`, "utf8"));
      }
      write("fetch.mjs", `globalThis.fetch = async url => {
        const { BASE_SHA, RESULT, GITHUB_REPOSITORY: full_name } = process.env;
        const run = { id: 7, path: ".github/workflows/main-push.yml", event: "push", head_sha: BASE_SHA, head_branch: "main",
          status: "completed", run_attempt: 1, repository: { full_name }, head_repository: { full_name } };
        if (RESULT === "error") throw new Error("unavailable");
        if (url.includes("/actions/runs?head_sha=" + BASE_SHA)) return Response.json({ total_count: 1, workflow_runs: [run] });
        if (url.includes("/actions/runs/7/attempts/1/jobs?")) return Response.json({ total_count: 1, jobs: [
          { id: 8, run_id: 7, head_sha: BASE_SHA, status: "completed", conclusion: RESULT, name: "main · full CI / node 24 · macos-latest" }] });
        throw new Error("no PR proof");
      };`);
      const run = (step: Step, result: string, from = base, tested = head, linux = result) => {
        write("output", "");
        return spawnSync("bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", step.run!], { cwd: dir, encoding: "utf8",
          env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: dir, XDG_CONFIG_HOME: dir, GITHUB_WORKSPACE: dir, GITHUB_OUTPUT: "output",
            GITHUB_STEP_SUMMARY: "summary", EVENT: "pull_request", HEAD_REF: "release-1", BASE_REF: "main", BASE_SHA: from, TESTED_SHA: tested,
            GITHUB_REPOSITORY: "ap9000/toolroll", GITHUB_TOKEN: "synthetic", NODE_OPTIONS: "--import=./fetch.mjs", RESULT: result, SHARDS: result, LINUX_SHARDS: linux } });
      };
      const scope = (result: string, from = base) => {
        const ran = run(mac, result, from);
        expect(ran.status, ran.stderr).toBe(0);
        return readFileSync(join(dir, "output"), "utf8").trim();
      };
      write(`${trusted}/ci-scope.mjs`, "console.log('release_files=true'); process.exit(1);");
      expect(run(decideStep, "success").status).toBe(0);
      expect(readFileSync(join(dir, "output"), "utf8").trim()).toBe("areas=run\nrelease_files=false");
      write(`${trusted}/ci-scope.mjs`, readFileSync("scripts/ci-scope.mjs", "utf8"));
      write(`${trusted}/ci-reuse.mjs`, "process.exit(2);"); // A base without the command.
      expect(scope("success")).toBe("release_files=false");
      expect(run(jobs["scope"]!.steps!.find(step => step.id === "reuse")!, "error").status).toBe(0);
      expect(readFileSync(join(dir, "output"), "utf8").trim()).toBe("reuse=false");
      write(`${trusted}/ci-reuse.mjs`, readFileSync("scripts/ci-reuse.mjs", "utf8"));
      expect(scope("success")).toBe("release_files=true");
      expect(run(again, "success").status).toBe(0);
      expect(run(again, "success", base, other).status).toBe(1);
      expect(scope("success", other)).toBe("release_files=false");
      expect(run(again, "success", other).status).toBe(1);
      for (const result of ["skipped", "failure", "error"]) {
        expect(scope(result)).toBe("release_files=false");
        expect(run(again, result).status).toBe(1);
      }
      expect(run(shards, "skipped").status).toBe(1);
      expect(run(shards, "success").status).toBe(0);
      const blocked = run(shards, "success", base, head, "failure");
      expect(blocked.status).toBe(1);
      expect(blocked.stderr).toContain("Mac execution passed, cross-platform coverage blocked");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("the command prints release_files beside areas, and reads a release-* branch's diff too", () => {
    const run = (...args: string[]) => spawnSync(process.execPath, ["scripts/ci-scope.mjs", "decide", ...args], { encoding: "utf8" }).stdout.trim().split(String.fromCharCode(10));
    const base = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
    expect(run("--event", "pull_request", "--head-ref", "release-1", "--base", base, "--head", base)).toEqual(["areas=run", "release_files=false"]);
    expect(run("--event", "schedule", "--head-ref", "", "--base", base, "--head", base)).toEqual(["areas=run", "release_files=false"]);
  });
});

describe("test-matrix: the documentation-only classifier (scripts/ci-scope.mjs)", () => {
  const entry = (status: string, ...paths: string[]) => ({ status, paths });
  test.each([
    // [what, event, branch, entries, lanes run]
    ["docs under docs/, the changelog and the readme", "pull_request", "fix-x", [entry("M", "docs/TESTING.md"), entry("A", "docs/plans/new.md"), entry("M", "CHANGELOG.md"), entry("M", "README.md")], false],
    ["a source file beside docs", "pull_request", "fix-x", [entry("M", "docs/a.md"), entry("M", "src/release.ts")], true],
    ["a non-Markdown file under docs/", "pull_request", "fix-x", [entry("A", "docs/diagram.svg")], true],
    ["a Markdown file outside docs/", "pull_request", "fix-x", [entry("M", "AGENTS.md")], true],
    ["a nested readme", "pull_request", "fix-x", [entry("M", "test/README.md")], true],
    ["a workflow", "pull_request", "fix-x", [entry("M", ".github/workflows/ci.yml")], true],
    ["a deleted doc", "pull_request", "fix-x", [entry("D", "docs/old.md")], true],
    ["a renamed doc, both names docs", "pull_request", "fix-x", [entry("R", "docs/a.md", "docs/b.md")], true],
    ["a copied doc", "pull_request", "fix-x", [entry("C", "docs/a.md", "docs/b.md")], true],
    ["a doc that changed type (a link)", "pull_request", "fix-x", [entry("T", "docs/a.md")], true],
    ["an unmerged doc", "pull_request", "fix-x", [entry("U", "docs/a.md")], true],
    ["a diff that couldn't be read", "pull_request", "fix-x", null, true],
    ["an empty diff", "pull_request", "fix-x", [], true],
    ["a release candidate's branch, docs only", "pull_request", "release-0.9.80", [entry("M", "CHANGELOG.md")], true],
    ["no branch name", "pull_request", "", [entry("M", "CHANGELOG.md")], true],
    ["a push", "push", "main", [entry("M", "CHANGELOG.md")], true],
    ["a schedule", "schedule", "", [entry("M", "CHANGELOG.md")], true],
    ["a dispatch", "workflow_dispatch", "fix-x", [entry("M", "CHANGELOG.md")], true],
  ] as const)("%s: lanes run = %s", (_, event, headRef, entries, runs) => {
    expect(areaLanes({ event, headRef, entries: entries === null ? null : entries.map(one => ({ ...one, paths: [...one.paths] })) }).run).toBe(runs);
  });

  test("documentation paths are exactly docs/**.md, CHANGELOG.md and README.md, with no dot segments", () => {
    for (const path of ["docs/a.md", "docs/plans/deep/b.md", "CHANGELOG.md", "README.md"]) expect(docsPath(path), path).toBe(true);
    for (const path of ["docs/../src/a.md", "docs/./a.md", "docs//a.md", "/docs/a.md", "Docs/a.md", "docs/a.MD", "docs/a.md.ts", "docs", "docs.md", "changelog.md", "src/README.md", "", "CHANGELOG.md/x"]) expect(docsPath(path), path).toBe(false);
  });

  test("git's name-status output parses whole or not at all", () => {
    expect(parseNameStatus("M\0docs/a.md\0R087\0docs/a.md\0docs/b.md\0D\0x\0")).toEqual([{ status: "M", paths: ["docs/a.md"] }, { status: "R", paths: ["docs/a.md", "docs/b.md"] }, { status: "D", paths: ["x"] }]);
    expect(parseNameStatus("")).toEqual([]);
    for (const raw of ["M\0docs/a.md", "R087\0docs/a.md\0", "Q\0docs/a.md\0", "M\0\0", "M docs/a.md\n", undefined]) expect(parseNameStatus(raw), JSON.stringify(raw)).toBeNull();
  });

  const dir = mkdtempSync(join(tmpdir(), "ci-scope-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  test("against real git: a rename, a deletion and a base it can't find run every lane; a doc edit doesn't", () => {
    const env = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
    const git = (...args: string[]) => {
      const ran = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...args], { cwd: dir, encoding: "utf8", env });
      if (ran.status !== 0) throw new Error(ran.stderr);
      return ran.stdout.trim();
    };
    git("init", "-q");
    writeFileSync(join(dir, "README.md"), "readme\n");
    const log = Array.from({ length: 40 }, (_, at) => `change ${at}\n`).join("");
    writeFileSync(join(dir, "CHANGELOG.md"), log);
    git("add", "-A"); git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    const decide = (head: string) => areaLanes({ event: "pull_request", headRef: "fix-x", entries: diffEntries(dir, base, head) });
    writeFileSync(join(dir, "CHANGELOG.md"), `${log}one more\n`);
    git("commit", "-qam", "docs");
    expect(decide(git("rev-parse", "HEAD"))).toMatchObject({ run: false });
    git("mv", "CHANGELOG.md", "README2.md"); git("commit", "-qm", "rename");
    expect(decide(git("rev-parse", "HEAD"))).toMatchObject({ run: true, why: expect.stringContaining("renamed") });
    git("reset", "-q", "--hard", base);
    git("rm", "-q", "README.md"); git("commit", "-qm", "delete");
    expect(decide(git("rev-parse", "HEAD"))).toMatchObject({ run: true, why: expect.stringContaining("deleted") });
    expect(areaLanes({ event: "pull_request", headRef: "fix-x", entries: diffEntries(dir, "f".repeat(40), git("rev-parse", "HEAD")) })).toMatchObject({ run: true, why: "the diff couldn't be read whole" });
    expect(diffEntries(dir, "not-a-sha", base)).toBeNull();
    // A plain copy must be identified even when its source was not edited.
    git("reset", "-q", "--hard", base);
    mkdirSync(join(dir, "docs"));
    writeFileSync(join(dir, "docs/copied.md"), log);
    git("add", "-A"); git("commit", "-qm", "copy");
    expect.soft(decide(git("rev-parse", "HEAD"))).toMatchObject({ run: true, why: expect.stringContaining("copied") });
    // A real code edit cannot become docs-only through a replacement commit in the checkout's Git metadata.
    git("reset", "-q", "--hard", base);
    writeFileSync(join(dir, "code.js"), "export const changed = true;\n");
    git("add", "-A"); git("commit", "-qm", "code");
    const code = git("rev-parse", "HEAD");
    expect(decide(code)).toMatchObject({ run: true });
    git("reset", "-q", "--hard", base);
    writeFileSync(join(dir, "README.md"), "documentation only\n");
    git("commit", "-qam", "replacement");
    git("replace", code, git("rev-parse", "HEAD"));
    expect(decide(code)).toMatchObject({ run: true });
  });
});

describe("test-matrix: the release proof (scripts/release-verify.mjs)", () => {
  const REPO = "ap9000/toolroll", TAG = "a".repeat(40), HEAD = "b".repeat(40), TREE = "c".repeat(40), BRANCH = "release-0.9.80";
  const required = { ...REQUIRED_PR_CHECKS_WORKFLOW } as Record<string, string>;
  const binding = () => ({ number: 258, base: { ref: "main", repo: { url: `https://api.github.com/repos/${REPO}` } }, head: { sha: HEAD, ref: BRANCH, repo: { url: `https://api.github.com/repos/${REPO}` } } });
  type Run = { id: number; path: string; head_sha: string; head_branch: string; event: string; status: string; run_attempt: number; repository: { full_name: string }; head_repository: { full_name: string }; pull_requests: ReturnType<typeof binding>[] };
  const run = (id: number, path: string, extra: Partial<Run> = {}): Run => ({ id, path, head_sha: HEAD, head_branch: BRANCH, event: "pull_request", status: "completed", run_attempt: 1,
    repository: { full_name: REPO }, head_repository: { full_name: REPO }, pull_requests: [binding()], ...extra });
  type JobRecord = { name: string; run_id: number; head_sha: string; status: string; conclusion: string | null; completed_at?: string | null };
  const jobsFor = (id: number, path: string): JobRecord[] => Object.entries(required).filter(([, file]) => file === path).map(([name]) => ({ name, run_id: id, head_sha: HEAD, status: "completed", conclusion: "success", completed_at: "2026-10-29T23:59:00Z" }));
  const world = () => {
    // The advisory app lane's own run, still going: publication never waits for it (it isn't in PROOF_EVENTS).
    const runs = [run(10, CI), run(11, RC), run(12, JOURNEYS), run(13, JOURNEYS_APP, { status: "in_progress" })];
    return {
      repo: REPO, sha: TAG, required,
      commit: { sha: TAG, tree: { sha: TREE }, parents: [{ sha: "d".repeat(40) }] },
      pulls: [{ number: 258, merged_at: "2026-10-30T00:00:00Z" as string | null, merge_commit_sha: TAG, base: { ref: "main", repo: { full_name: REPO } }, head: { sha: HEAD, ref: BRANCH, repo: { full_name: REPO } } }],
      headCommit: { sha: HEAD, tree: { sha: TREE } },
      runs, runsTotal: runs.length,
      branchPulls: [{ number: 258, base: { ref: "main", repo: { full_name: REPO } }, head: { ref: BRANCH, repo: { full_name: REPO } } }],
      jobs: new Map<number, JobRecord[]>([[10, [...jobsFor(10, CI), { name: SCOPE, run_id: 10, head_sha: HEAD, status: "completed", conclusion: "success" }]], [11, jobsFor(11, RC)],
        [12, jobsFor(12, JOURNEYS)],
        [13, [{ name: "journeys · app (scripted)", run_id: 13, head_sha: HEAD, status: "in_progress", conclusion: null }]]]),
    };
  };
  type World = ReturnType<typeof world>;
  const setJob = (w: World, id: number, name: string, change: Partial<JobRecord>) => { w.jobs.set(id, w.jobs.get(id)!.map(job => job.name === name ? { ...job, ...change } : job)); };
  const addRun = (w: World, one: Run, jobs?: JobRecord[]) => { w.runs.push(one); w.runsTotal = w.runs.length; if (jobs !== undefined) w.jobs.set(one.id, jobs); };

  test("the tagged commit, squash-merged from a pull request whose head tree it is and on which every required check passed, is proven", () => {
    expect(proofProblem(world())).toBeNull();
    // Codex r1 H1: the advisory app lane finished failed, or a rerun of it alone is still going: still proven.
    for (const app of [{ status: "completed", conclusion: "failure" }, { status: "in_progress", conclusion: null }]) {
      const w = world();
      w.runs[3] = run(13, JOURNEYS_APP, { status: app.status, run_attempt: 2 });
      setJob(w, 13, "journeys · app (scripted)", app);
      expect(proofProblem(w), JSON.stringify(app)).toBeNull();
    }
  });

  test("Node 22 is nightly, not a release requirement: a release pull request with no Node 22 run at all is proven", () => {
    const w = world();
    w.runs = w.runs.filter(one => one.path !== RC);
    w.runsTotal = w.runs.length;
    expect(proofProblem(w)).toBeNull();
    expect(PROOF_EVENTS).toEqual({ [CI]: ["pull_request"], [JOURNEYS]: ["pull_request"] });
  });

  test("after the merge GitHub empties each run's PR binding; the branch's one PR into main still binds it", () => {
    const w = world();
    for (const one of w.runs) one.pull_requests = [];
    expect(proofProblem(w)).toBeNull();
  });

  test.each([
    ["a run belongs to another PR on the same head and branch", (w: World) => { w.runs[0]!.pull_requests[0]!.number = 259; }, /pull request binding/],
    ["a run has no PR binding and its branch had another PR", (w: World) => { w.runs[0]!.pull_requests = []; w.branchPulls.push({ ...w.branchPulls[0]!, number: 259 }); }, /pull request binding/],
    ["a run has no PR binding and its branch's only PR went elsewhere", (w: World) => { w.runs[0]!.pull_requests = []; w.branchPulls[0]!.base.ref = "attacker-base"; }, /pull request binding/],
    ["a run has no PR binding and its branch's only PR is another", (w: World) => { w.runs[0]!.pull_requests = []; w.branchPulls[0]!.number = 259; }, /pull request binding/],
    ["a run has no PR binding and the branch's PRs can't be read", (w: World) => { w.runs[0]!.pull_requests = []; (w as { branchPulls: unknown }).branchPulls = undefined; }, /pull request binding/],
    ["a run has no PR binding and the branch's PRs are none", (w: World) => { w.runs[0]!.pull_requests = []; w.branchPulls = []; }, /pull request binding/],
    ["a run binds two PRs", (w: World) => { w.runs[0]!.pull_requests.push(binding()); }, /pull request binding/],
    ["a run belongs to a PR into an untrusted base", (w: World) => { w.runs[0]!.pull_requests[0]!.base.ref = "attacker-base"; }, /pull request binding/],
    ["a run's PR binding names another repository", (w: World) => { w.runs[0]!.pull_requests[0]!.base.repo.url = "https://api.github.com/repos/evil/toolroll"; }, /pull request binding/],
    ["a run's PR binding names another head", (w: World) => { w.runs[0]!.pull_requests[0]!.head.sha = "9".repeat(40); }, /pull request binding/],
    ["newest run has an invalid PR binding; older green must not stand", (w: World) => { addRun(w, run(20, CI, { pull_requests: [{ ...binding(), number: 259 }] }), jobsFor(20, CI)); }, /pull request binding/],
    ["checks first passed after an unchecked merge", (w: World) => { setJob(w, 10, "node 24 · ubuntu-latest", { completed_at: "2026-10-30T00:00:01Z" }); }, /before.*merged/],
    ["GitHub omitted when a check passed", (w: World) => { setJob(w, 10, "node 24 · ubuntu-latest", { completed_at: null }); }, /before.*merged/],
    ["no valid merge time", (w: World) => { w.pulls[0]!.merged_at = "not a date"; }, /merge time/],
    // The required journeys prove from journeys.yml's own run, like the units from ci.yml's.
    ["no journeys.yml run at all", (w: World) => { w.runs = w.runs.filter(one => one.path !== JOURNEYS); w.runsTotal = w.runs.length; }, /no \.github\/workflows\/journeys\.yml run/],
    ["the core journeys failed", (w: World) => { setJob(w, 12, "journeys · core (scripted)", { conclusion: "failure" }); }, /journeys · core \(scripted\): failure/],
    ["the roadmap journeys were skipped", (w: World) => { setJob(w, 12, "journeys · roadmap (scripted)", { conclusion: "skipped" }); }, /a skipped job is not a tested one/],
    ["the flows journeys are still running", (w: World) => { w.runs[2]!.status = "in_progress"; }, /hasn't finished/],
    // The advisory app lane failing, or rerun alone, in its own run never touches the required journeys' proof.
    ["a journeys check reported only by the app lane's workflow", (w: World) => { w.runs = w.runs.filter(one => one.path !== JOURNEYS); w.runsTotal = w.runs.length; w.jobs.set(13, [...jobsFor(12, JOURNEYS).map(job => ({ ...job, run_id: 13 }))]); }, /no \.github\/workflows\/journeys\.yml run/],
    ["a journeys check from a lookalike workflow", (w: World) => { w.runs[2]!.path = ".github/workflows/journeys.yml@evil.yml"; }, /no \.github\/workflows\/journeys\.yml run/],
    ["an empty required map", (w: World) => { w.required = {}; }, /no list/],
    ["duplicate run ids hide an incomplete list", (w: World) => { w.runs.push({ ...w.runs[0]! }); w.runsTotal++; }, /can't be read whole/],
    ["a malformed newest workflow run", (w: World) => { addRun(w, run(Number.NaN, CI), jobsFor(20, CI)); }, /can't be read whole/],
    ["no latest attempt number", (w: World) => { w.runs[0]!.run_attempt = 0; }, /attempt/],
    ["the tag isn't a squash merge", (w: World) => { w.commit.parents.push({ sha: "e".repeat(40) }); }, /isn't a squash merge/],
    ["GitHub describes another commit", (w: World) => { w.commit.sha = HEAD; }, /doesn't describe/],
    ["no merged pull request made it", (w: World) => { w.pulls = []; }, /no merged pull request/],
    ["the pull request isn't merged", (w: World) => { w.pulls[0]!.merged_at = null; }, /no merged pull request/],
    ["the pull request merged into another branch", (w: World) => { w.pulls[0]!.base.ref = "next"; }, /no merged pull request/],
    ["the pull request merged in another repository", (w: World) => { w.pulls[0]!.base.repo.full_name = "evil/toolroll"; }, /no merged pull request/],
    ["another commit is its merge", (w: World) => { w.pulls[0]!.merge_commit_sha = "f".repeat(40); }, /no merged pull request/],
    ["two pull requests claim it", (w: World) => { w.pulls.push({ ...w.pulls[0]!, number: 259 }); }, /2 merged pull requests/],
    ["the head is from a fork", (w: World) => { w.pulls[0]!.head.repo.full_name = "fork/toolroll"; }, /no head commit/],
    ["the head tree differs", (w: World) => { w.headCommit.tree.sha = "9".repeat(40); }, /isn't pull request #258's head tree/],
    ["the run list is cut short", (w: World) => { w.runsTotal = 101; }, /can't be read whole/],
    ["no ci.yml run", (w: World) => { w.runs = w.runs.filter(one => one.path !== CI); w.runsTotal = w.runs.length; }, /no \.github\/workflows\/ci\.yml run/],
    ["a ci.yml run on another commit only", (w: World) => { w.runs[0]!.head_sha = "9".repeat(40); }, /can't be read whole/],
    ["a ci.yml run for another branch only", (w: World) => { w.runs[0]!.head_branch = "elsewhere"; }, /no \.github\/workflows\/ci\.yml run/],
    ["a ci.yml run from a push only", (w: World) => { w.runs[0]!.event = "push"; }, /no \.github\/workflows\/ci\.yml run/],
    ["a ci.yml run by hand", (w: World) => { w.runs[0]!.event = "workflow_dispatch"; }, /no \.github\/workflows\/ci\.yml run/],
    ["a lookalike workflow's run", (w: World) => { w.runs[0]!.path = ".github/workflows/ci-copy.yml"; }, /no \.github\/workflows\/ci\.yml run/],
    ["a run in another repository", (w: World) => { w.runs[0]!.repository = { full_name: "evil/toolroll" }; }, /no \.github\/workflows\/ci\.yml run/],
    ["the newest ci.yml run is still going", (w: World) => { addRun(w, run(20, CI, { status: "in_progress" })); }, /hasn't finished/],
    ["the newest ci.yml run's jobs can't be read", (w: World) => { addRun(w, run(20, CI)); }, /jobs can't be read/],
    ["a newer ci.yml run failed what an older one passed", (w: World) => { addRun(w, run(20, CI), jobsFor(20, CI).map(job => job.name === "git 2.41 · debian trixie" ? { ...job, conclusion: "failure" } : job)); }, /git 2\.41 · debian trixie: failure/],
    ["a required check skipped (documentation-only lanes)", (w: World) => { setJob(w, 10, "Windows Job Object containment", { conclusion: "skipped" }); }, /Windows Job Object containment: skipped .*not a tested one/],
    ["a required check failed", (w: World) => { setJob(w, 10, "node 24 · macos-latest", { conclusion: "failure" }); }, /node 24 · macos-latest: failure/],
    ["a required check cancelled", (w: World) => { setJob(w, 10, "node 24 · ubuntu-latest", { conclusion: "cancelled" }); }, /cancelled/],
    ["a required check still running", (w: World) => { setJob(w, 10, "node 24 · ubuntu-latest", { status: "in_progress", conclusion: null }); }, /in_progress/],
    ["a required check missing", (w: World) => { w.jobs.set(10, w.jobs.get(10)!.filter(job => job.name !== "linux fence · sandbox-runtime")); }, /linux fence · sandbox-runtime: no jobs/],
    ["a required check twice", (w: World) => { w.jobs.set(10, [...w.jobs.get(10)!, { ...w.jobs.get(10)![0]! }]); }, /2 jobs of that name/],
    ["a job filed under another commit", (w: World) => { setJob(w, 10, "node 24 · ubuntu-latest", { head_sha: "9".repeat(40) }); }, /isn't on/],
    ["a job from another run", (w: World) => { setJob(w, 10, "node 24 · ubuntu-latest", { run_id: 99 }); }, /isn't on/],
  ] as const)("%s: not proven", (_, change, problem) => {
    const w = world();
    change(w);
    expect(proofProblem(w)).toMatch(problem);
  });

  // Exercise the real CLI and HTTP adapter, without a token, network or the person's GitHub setup.
  const apiScratch = mkdtempSync(join(tmpdir(), "release-proof-api-"));
  afterAll(() => rmSync(apiScratch, { recursive: true, force: true }));
  type Reply = { body?: unknown; status?: number; error?: string };
  type Replies = Record<string, Reply[]>;
  const apiWorld = (): Replies => {
    const w = world();
    return {
      [`git/commits/${TAG}`]: [{ body: w.commit }],
      [`commits/${TAG}/pulls?page=1`]: [{ body: w.pulls }],
      [`git/commits/${HEAD}`]: [{ body: w.headCommit }],
      [`compare/${HEAD}...${TAG}`]: [{ body: { base_commit: { sha: HEAD }, merge_base_commit: { sha: w.commit.parents[0]!.sha }, ahead_by: 1, commits: [{ sha: TAG }] } }],
      ["issues/258/timeline?page=1"]: [{ body: [] }],
      ["pulls?page=1"]: [{ body: w.branchPulls }],
      [`actions/runs?page=1`]: [{ body: { total_count: w.runs.length, workflow_runs: w.runs } }],
      ...Object.fromEntries([...w.jobs].map(([id, jobs]) => [`actions/runs/${id}/attempts/1/jobs?page=1`, [{ body: { total_count: jobs.length, jobs: jobs.map((job, at) => ({ id: id * 100 + at, ...job })) } }]])),
    };
  };
  const cli = (replies: Replies, command = "verify", extra: string[] = []) => {
    const fixture = join(apiScratch, "replies.json"), loader = join(apiScratch, "fetch.mjs");
    writeFileSync(fixture, JSON.stringify(replies));
    writeFileSync(loader, `import { readFileSync } from 'node:fs';
const replies = JSON.parse(readFileSync(process.env.PROOF_FIXTURE, 'utf8'));
globalThis.fetch = async (url, options) => {
  const u = new URL(url);
  if (u.origin !== 'https://api.github.com' || options.redirect !== 'error') throw new Error('unsafe API request');
  let key = u.pathname.replace('/repos/ap9000/toolroll/', '');
  if (u.searchParams.has('per_page')) key += '?page=' + (u.searchParams.get('page') || '1');
  const queue = replies[key];
  if (!queue?.length) throw new Error('unexpected API request: ' + key);
  const reply = queue.length > 1 ? queue.shift() : queue[0];
  if (reply.error) throw new Error(reply.error);
  return new Response(JSON.stringify(reply.body), { status: reply.status || 200, headers: { 'content-type': 'application/json' } });
};`);
    return spawnSync(process.execPath, ["--import", loader, "scripts/release-verify.mjs", command, "--repo", REPO, "--sha", TAG, "--required", JSON.stringify(required), ...extra], {
      cwd: join(import.meta.dirname, ".."), encoding: "utf8", env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: apiScratch, XDG_CONFIG_HOME: apiScratch, PROOF_FIXTURE: fixture, GITHUB_TOKEN: "synthetic-token" },
    });
  };
  test.each([
    ["all required jobs on the newest attempt", (_: Replies) => {}, true],
    ["after the merge: runs unbound, the branch's one PR into main", (r: Replies) => {
      r["actions/runs?page=1"] = [{ body: { total_count: world().runs.length, workflow_runs: world().runs.map(one => ({ ...one, pull_requests: [] })) } }];
    }, true],
    ["after the merge: runs unbound, the branch had a second PR", (r: Replies) => {
      r["actions/runs?page=1"] = [{ body: { total_count: world().runs.length, workflow_runs: world().runs.map(one => ({ ...one, pull_requests: [] })) } }];
      r["pulls?page=1"] = [{ body: [...world().branchPulls, { ...world().branchPulls[0]!, number: 259 }] }];
    }, false],
    ["the branch's pull requests can't be read", (r: Replies) => { r["pulls?page=1"] = [{ status: 500 }]; }, false],
    ["a rebase introduced several commits on main, not one squash", (r: Replies) => {
      r[`compare/${HEAD}...${TAG}`] = [{ body: { base_commit: { sha: HEAD }, merge_base_commit: { sha: "d".repeat(40) }, ahead_by: 2, commits: [{ sha: TREE }, { sha: TAG }] } }];
    }, false],
    ["the tested head did not contain the merge's parent", (r: Replies) => {
      r[`compare/${HEAD}...${TAG}`] = [{ body: { base_commit: { sha: HEAD }, merge_base_commit: { sha: TREE }, ahead_by: 1, commits: [{ sha: TAG }] } }];
    }, false],
    ["the ancestry API errors", (r: Replies) => { r[`compare/${HEAD}...${TAG}`] = [{ status: 500 }]; }, false],
    ["a retargeted PR can expose a weaker base verifier", (r: Replies) => { r["issues/258/timeline?page=1"] = [{ body: [{ event: "base_ref_changed" }] }]; }, false],
    ["the PR timeline is unreadable", (r: Replies) => { r["issues/258/timeline?page=1"] = [{ status: 403 }]; }, false],
    ["the run list errors", (r: Replies) => { r["actions/runs?page=1"] = [{ status: 500 }]; }, false],
    ["jobs cannot be read", (r: Replies) => { r["actions/runs/10/attempts/1/jobs?page=1"] = [{ error: "network unavailable" }]; }, false],
    ["a retry starts while jobs are read", (r: Replies) => {
      r["actions/runs?page=1"]!.push({ body: { total_count: 4, workflow_runs: [run(10, CI, { run_attempt: 2, status: "in_progress" }), ...world().runs.slice(1)] } });
    }, false],
    ["a newer run starts while jobs are read", (r: Replies) => {
      r["actions/runs?page=1"]!.push({ body: { total_count: 5, workflow_runs: [...world().runs, run(14, CI, { status: "queued" })] } });
    }, false],
    ["an ambiguous merge hidden on page two", (r: Replies) => {
      const pull = world().pulls[0]!;
      r[`commits/${TAG}/pulls?page=1`] = [{ body: [pull, ...Array.from({ length: 99 }, (_, i) => ({ ...pull, number: 1000 + i, merge_commit_sha: HEAD }))] }];
      r[`commits/${TAG}/pulls?page=2`] = [{ body: [{ ...pull, number: 259 }] }];
    }, false],
    ["multiple pages of runs", (r: Replies) => {
      const runs = [...Array.from({ length: 99 }, (_, i) => run(1000 + i, ".github/workflows/other.yml")), ...world().runs];
      for (const page of [1, 2]) r[`actions/runs?page=${page}`] = [{ body: { total_count: runs.length, workflow_runs: runs.slice((page - 1) * 100, page * 100) } }];
    }, true],
    ["multiple pages of jobs", (r: Replies) => {
      const jobs = [...jobsFor(10, CI), ...Array.from({ length: 100 }, (_, i) => ({ ...jobsFor(10, CI)[0]!, name: `extra ${i}` }))].map((job, i) => ({ ...job, id: 1000 + i }));
      for (const page of [1, 2]) r[`actions/runs/10/attempts/1/jobs?page=${page}`] = [{ body: { total_count: jobs.length, jobs: jobs.slice((page - 1) * 100, page * 100) } }];
    }, true],
    ["a duplicate page cannot replace missing runs", (r: Replies) => {
      const runs = Array.from({ length: 100 }, (_, i) => run(1000 + i, CI));
      for (const page of [1, 2]) r[`actions/runs?page=${page}`] = [{ body: { total_count: 200, workflow_runs: runs } }];
    }, false],
  ] as const)("HTTP proof: %s", (_, change, passes) => {
    const replies = apiWorld(); change(replies);
    const result = cli(replies);
    expect(result.status === 0, result.stderr).toBe(passes);
  });

  test.each([
    ["lightweight tag", { type: "commit", sha: TAG }, {}, true],
    ["annotated tag", { type: "tag", sha: TREE }, { [`git/tags/${TREE}`]: [{ body: { sha: TREE, object: { type: "commit", sha: TAG } } }] }, true],
    ["moved tag, even to a commit with the same tree", { type: "commit", sha: HEAD }, {}, false],
    ["moved annotated tag", { type: "tag", sha: TREE }, { [`git/tags/${TREE}`]: [{ body: { sha: TREE, object: { type: "commit", sha: HEAD } } }] }, false],
    ["tag points at a tree", { type: "tree", sha: TAG }, {}, false],
    ["unreadable annotated tag", { type: "tag", sha: TREE }, { [`git/tags/${TREE}`]: [{ status: 403 }] }, false],
    ["tag cycle", { type: "tag", sha: TREE }, { [`git/tags/${TREE}`]: [{ body: { sha: TREE, object: { type: "tag", sha: TREE } } }] }, false],
  ] as const)("live tag: %s", (_, object, more, passes) => {
    const replies: Replies = { "git/ref/tags/v0.9.80": [{ body: { ref: "refs/tags/v0.9.80", object } }], ...more };
    const result = cli(replies, "tag", ["--tag", "v0.9.80"]);
    expect(result.status === 0, result.stderr).toBe(passes);
  });
  test.each([404, 403, 500])("a missing tag or API error (%s) refuses publication", status => {
    expect(cli({ "git/ref/tags/v0.9.80": [{ status }] }, "tag", ["--tag", "v0.9.80"]).status).not.toBe(0);
  });

  test("the required list must name only workflows the proof knows, and be whole", () => {
    expect(parseRequired(JSON.stringify(required))).toEqual(required);
    for (const text of ["", "[]", "{}", "null", JSON.stringify({ "node 24 · ubuntu-latest": ".github/workflows/other.yml" }), JSON.stringify({ " ": CI }), JSON.stringify({ x: 1 })]) expect(parseRequired(text), text).toBeNull();
    expect(proofProblem({ ...world(), required: null as unknown as Record<string, string> })).toMatch(/no list/);
    expect(proofProblem({ ...world(), sha: "nope" })).toMatch(/no repository or commit/);
  });

  test.each(["@evil.yml", "@evil.yaml", "@evil.yml@main", "@evil.yml@refs/pull/258/merge", "@"])("GitHub's workflow path may include its ref; reject ambiguous filename suffix %s", suffix => {
    const w = world();
    w.runs[0]!.path += "@refs/pull/258/merge";
    expect(proofProblem(w)).toBeNull();
    w.runs[0]!.path = `${CI}${suffix}`;
    expect(proofProblem(w)).not.toBeNull();
  });
});

describe("protect the judges (.github/workflows/gate-changes.yml)", () => {
  test("every pull request runs the base's gate-changes script over its own diff; written out, pinned, read-only, advisory", () => {
    const gates = workflow("gate-changes.yml");
    expect(Object.keys(gates.on)).toEqual(["pull_request"]);
    expect(gates.permissions).toEqual({ contents: "read" });
    for (const paths of [["docs/a.md"], ["src/release.ts"], ["test/destinations.json"], [".github/workflows/ci.yml"]]) expect(executed(pr(paths)), paths[0]).toContain(GATE);
    const job = gates.jobs["gates"]!;
    // Written out: no matrix, no condition (a skipped job would read as passing).
    expect(job.name).toBe(GATE);
    expect(job.strategy).toBeUndefined();
    expect(job.if).toBeUndefined();
    // Only the trusted base supplies the gate list and code. Keep history for all PR trailers.
    expect(job.steps?.filter(step => step.uses?.startsWith("actions/checkout@")).map(step => step.with)).toEqual([
      { ref: "${{ env.TESTED_SHA }}", path: "candidate", "fetch-depth": 0, filter: "blob:none", "sparse-checkout": "scripts", "persist-credentials": false },
      { ref: "${{ env.BASE_SHA }}", path: ".trusted-base", "sparse-checkout": "scripts", "persist-credentials": false },
    ]);
    expect(job.env).toMatchObject({ TESTED_SHA: "${{ github.event.pull_request.head.sha }}", BASE_SHA: "${{ github.event.pull_request.base.sha }}" });
    const run = runsOf(job).join("\n");
    expect(run).toContain("judge=.trusted-base/scripts/gate-changes.mjs");
    expect(run).not.toContain("judge=scripts/");
    expect(run).toContain('headOf(["-C", "candidate"], { PATH }) !== TESTED_SHA');
    expect(run).toContain('headOf(["-C", ".trusted-base"], { PATH }) !== BASE_SHA');
    expect(run).toContain('node "$judge" check --root "$GITHUB_WORKSPACE/candidate" --base "$BASE_SHA" --head "$TESTED_SHA"');
    // Nothing of the candidate's runs: no install, no build, no npm at all, and no secret.
    expect(run).not.toMatch(/\bnpm\b|\bnpx\b/);
    expect(readFileSync(join(folder, "gate-changes.yml"), "utf8")).not.toMatch(/\$\{\{\s*(?:secrets\.|github\.token)/);
    expect((REQUIRED_PR_CHECKS as readonly string[]).includes(GATE)).toBe(false);
    expect(ADVISORY_PR_CHECKS[GATE]).toBe(".github/workflows/gate-changes.yml");
  });
});

describe("the advisory guard checks (.github/workflows/guard-checks.yml)", () => {
  test("every PR runs only base-owned rules, with read-only permissions and no candidate bootstrap", () => {
    const guards = workflow("guard-checks.yml"), job = guards.jobs["guards"]!;
    expect(Object.keys(guards.on)).toEqual(["pull_request"]);
    expect(guards.permissions).toEqual({ contents: "read" });
    expect(job.name).toBe("guard checks");
    expect(job.if).toBeUndefined();
    expect(job.strategy).toBeUndefined();
    for (const paths of [["docs/a.md"], ["scripts/guard-checks.mjs"], ["src/example.ts"]]) expect(executed(pr(paths))).toContain("guard checks");
    const checkouts = job.steps!.filter(step => step.uses?.startsWith("actions/checkout@"));
    expect(checkouts.map(step => step.with)).toEqual([
      { ref: "${{ env.TESTED_SHA }}", path: "candidate", "fetch-depth": 0, filter: "blob:none", "persist-credentials": false },
      { ref: "${{ env.BASE_SHA }}", path: ".trusted-base", "persist-credentials": false },
      { ref: "${{ steps.ancestor.outputs.sha }}", path: "ancestor", "persist-credentials": false },
    ]);
    expect(job.env).toEqual({ TESTED_SHA: "${{ github.event.pull_request.head.sha }}", BASE_SHA: "${{ github.event.pull_request.base.sha }}" });
    const run = runsOf(job).join("\n");
    expect(run).toContain("judge=.trusted-base/scripts/guard-checks.mjs");
    expect(run).toContain('node "$judge" check --root "$GITHUB_WORKSPACE/candidate" --base "$BASE_SHA" --head "$TESTED_SHA"');
    expect(run).not.toContain("exit 0");
    expect(run).toContain('["merge-base", BASE_SHA, TESTED_SHA]');
    expect(run).toContain("cp -R --update=none ancestor/.git/objects/. candidate/.git/objects/");
    expect(run).not.toContain("judge=scripts/");
    expect(run).toContain('headOf(["-C", "candidate"], { PATH }) !== TESTED_SHA');
    expect(run).toContain('headOf(["-C", ".trusted-base"], { PATH }) !== BASE_SHA');
    expect(run).not.toMatch(/\bnpm\b|\bnpx\b/);
    expect(readFileSync(join(folder, "guard-checks.yml"), "utf8")).not.toMatch(/\$\{\{\s*(?:secrets\.|github\.token)/);
    expect(ADVISORY_PR_CHECKS["guard checks"]).toBe(".github/workflows/guard-checks.yml");
    expect((REQUIRED_PR_CHECKS as readonly string[]).includes("guard checks")).toBe(false);
    const sha = "a".repeat(40);
    const required = REQUIRED_PR_CHECKS.map((name, i): CheckRun => {
      const file = REQUIRED_PR_CHECKS_WORKFLOW[name]!;
      return { id: 100 + i, name, status: "completed", conclusion: "success", app: "github-actions", head: sha, suite: file === CI ? 5 : 6, workflow: file === CI ? 1 : 2, workflowPath: file };
    });
    const failed: CheckRun = { id: 400, name: "guard checks", status: "completed", conclusion: "failure", app: "github-actions", head: sha, suite: 10, workflow: 4, workflowPath: ".github/workflows/guard-checks.yml" };
    const verdict = (extra: CheckRun) => prChecksVerdict([...required, extra], sha, REQUIRED_PR_CHECKS, { auto: true, workflow: REQUIRED_PR_CHECKS_WORKFLOW });
    expect(verdict(failed)).toMatchObject({ state: "passed", failures: [] });
    expect(verdict({ ...failed, status: "in_progress", conclusion: null })).toMatchObject({ state: "passed" });
    expect(verdict({ ...failed, workflowPath: CI, workflow: 1, suite: 5 })).toMatchObject({ state: "failed" });
  });
});

describe("the terminal workbench's Rust checks (.github/workflows/rust.yml)", () => {
  test("they run fmt, clippy -D warnings and the tests on Linux and macOS for pull requests that touch tui/ or its contract (a release-* one on Linux only), nightly and by hand, and never hold a release", () => {
    const rust = workflow("rust.yml");
    for (const paths of [["tui/crates/toolroll-tui/src/app.rs"], ["test/fixtures/engine-api/schemas.json"], ["src/contracts/engine-api.ts"], [".github/workflows/rust.yml"]]) {
      expect(executed(pr(paths)).filter(name => RUST.includes(name)), paths[0]).toEqual(RUST);
      expect(executed(release(paths)).filter(name => RUST.includes(name)), paths[0]).toEqual(["rust · ubuntu-latest"]);
      expect(names(release(paths)).filter(name => RUST.includes(name)), paths[0]).toEqual(RUST);
    }
    for (const event of [{ kind: "schedule" }, { kind: "workflow_dispatch" }] as Event[]) expect(executed(event).filter(name => RUST.includes(name)), event.kind).toEqual(RUST);
    // The macOS leg is the same job on macOS, apart only so a release-* pull request can skip it.
    const linux = rust.jobs["rust"]!, mac = rust.jobs["rust-macos"]!;
    expect(Object.keys(rust.jobs)).toEqual(["rust", "priority", "rust-macos"]);
    expect(linux.if).toBeUndefined();
    expect(mac.if).toBe(YIELDS_NOT_RELEASE_PR);
    expect([linux["runs-on"], mac["runs-on"]]).toEqual(["ubuntu-latest", "macos-latest"]);
    expect(mac.steps).toEqual(linux.steps);
    expect(mac.env).toEqual(linux.env);
    for (const paths of [["src/release.ts"], ["docs/a.md"], ["package.json"]]) expect(names(pr(paths)).filter(name => RUST.includes(name)), paths[0]).toEqual([]);
    const targets = linux.steps!.filter(step => step.with?.["path"] === "tui/target");
    expect(targets.map(step => step.uses?.split("@")[0])).toEqual(["actions/cache/restore", "actions/cache/save"]);
    expect(targets[0]?.id).toBe("target");
    expect(targets[0]?.if).toBeUndefined();
    expect(targets[0]?.with?.["restore-keys"]).toContain("cargo-target-checks-");
    expect(targets[1]?.if).toBe("${{ github.ref == 'refs/heads/main' && steps.target.outputs.cache-hit != 'true' }}");
    expect(targets[1]?.with?.["key"]).toBe("${{ steps.target.outputs.cache-primary-key }}");
    const runs = runsOf(rust.jobs["rust"]!).join("\n");
    for (const command of ["cargo fmt --all --check", "cargo clippy --locked --workspace --all-targets -- -D warnings", "cargo test --locked --workspace"]) expect(runs).toContain(command);
    expect(RUST.filter(name => (REQUIRED_PR_CHECKS as readonly string[]).includes(name))).toEqual([]);
    for (const name of RUST) expect(ADVISORY_PR_CHECKS[name]).toBe(".github/workflows/rust.yml");
    expect(rust.permissions).toEqual({ contents: "read" });
    expect(readFileSync(join(folder, "rust.yml"), "utf8")).not.toMatch(/secrets\./);
  });
});

describe("the packed install's terminal workbench (.github/workflows/tui-bundle.yml)", () => {
  test("on Linux x64 and macOS arm64 it bundles this platform's binary, checks it as npm would pack it, and opens it from a packed install; advisory", () => {
    const lane = workflow("tui-bundle.yml");
    expect(Object.keys(lane.jobs).sort()).toEqual(["binaries", "bundle", "bundle-macos", "priority", "scope"]);
    for (const paths of [["tui/crates/toolroll-tui/src/app.rs"], ["src/lfs-allowlist.json"], ["src/tui-launch.ts"], ["src/trusted-path.ts"], ["package.json"], ["scripts/tui-build.mjs"], [".github/workflows/publish.yml"], [".github/workflows/package-build.yml"], ["tui/rust-toolchain.toml"]]) {
      expect(executed(pr(paths)).filter(name => TUI_BUNDLE.includes(name)), paths[0]).toEqual([...TUI_BUNDLE].sort());
      // A release-* pull request: runs package-build.yml binaries whenever a binary input changed so tag publish reuses
      // every binary; skips binaries when only non-Rust files changed (macOS smoke still skips).
      if (binaryInputsChanged(paths)) {
        expect(executed(release(paths)).filter(name => TUI_BUNDLE.includes(name)), paths[0]).toEqual([TUI_BUNDLE_SCOPE, "workbench bundle · ubuntu-24.04", ...TUI_BUNDLE_BUILD].sort());
        expect(names(release(paths)).filter(name => name.startsWith("workbench bundle")), paths[0]).toEqual([...TUI_BUNDLE, TUI_BUNDLE_WAIT].sort());
      } else {
        expect(executed(release(paths)).filter(name => TUI_BUNDLE.includes(name)), paths[0]).toEqual([TUI_BUNDLE_SCOPE, "workbench bundle · ubuntu-24.04"].sort());
        expect(names(release(paths)).filter(name => name.startsWith("workbench bundle")), paths[0]).toEqual([TUI_BUNDLE_SCOPE, SKIPPED_BUILD, ...TUI_BUNDLE_SMOKE, TUI_BUNDLE_WAIT].sort());
      }
    }
    for (const event of [{ kind: "schedule" }, { kind: "workflow_dispatch" }] as Event[]) expect(executed(event).filter(name => TUI_BUNDLE.includes(name)), event.kind).toEqual([...TUI_BUNDLE].sort());
    for (const paths of [["src/release.ts"], ["docs/a.md"], ["src/server/pages.ts"]]) expect(names(pr(paths)).filter(name => TUI_BUNDLE.includes(name)), paths[0]).toEqual([]);
    expect(names({ kind: "push", tag: "v0.9.80" }).filter(name => TUI_BUNDLE.includes(name))).toEqual([]);
    expect(reported(pr(["src/tui-launch.ts"])).filter(one => TUI_BUNDLE_SMOKE.includes(one.name)).map(one => one.runner).sort()).toEqual(["macos-latest", "ubuntu-24.04"]);
    const job = lane.jobs["bundle"]!;
    expect(job.if).toBeUndefined();
    // The macOS smoke is the same job on macOS arm64, apart only so a release-* pull request can skip it.
    const mac = lane.jobs["bundle-macos"]!;
    expect(mac.if).toBe(YIELDS_NOT_RELEASE_PR);
    expect(mac.steps).toEqual(job.steps);
    expect([job["runs-on"], job.env?.["PLATFORM"], job.env?.["TARGET"]]).toEqual(["ubuntu-24.04", "linux-x64", "x86_64-unknown-linux-musl"]);
    expect([mac["runs-on"], mac.env?.["PLATFORM"], mac.env?.["TARGET"]]).toEqual(["macos-latest", "darwin-arm64", "aarch64-apple-darwin"]);
    expect({ ...mac.env, PLATFORM: undefined, TARGET: undefined }).toEqual({ ...job.env, PLATFORM: undefined, TARGET: undefined });
    const runs = runsOf(job);
    // The publish job's own packaging script, then the packed install in a throwaway world (scripts/isolated-env.mjs).
    for (const command of [`node scripts/tui-build.mjs --bundle dist/tui --targets "$PLATFORM"`, `node scripts/tui-build.mjs --verify --targets "$PLATFORM"`, `node scripts/tui-bundle-smoke.mjs --out "$RUNNER_TEMP/tui-bundle"`]) expect(runs).toContain(command);
    expect(runs.indexOf("npm run build")).toBeLessThan(runs.findIndex(run => run.includes("--bundle dist/tui")));
    expect(job.steps?.find(step => step.uses?.startsWith("actions/checkout@"))?.with).toMatchObject({ ref: "${{ env.TESTED_SHA }}", "persist-credentials": false });
    expect(lane.permissions).toEqual({ contents: "read" });
    expect(readFileSync(join(folder, "tui-bundle.yml"), "utf8")).not.toMatch(/secrets\.|github\.token/);
    for (const name of TUI_BUNDLE) expect(ADVISORY_PR_CHECKS[name]).toBe(".github/workflows/tui-bundle.yml");
    expect(TUI_BUNDLE.filter(name => (REQUIRED_PR_CHECKS as readonly string[]).includes(name))).toEqual([]);
  });
});

describe("the release's package build, proved on the pull request (package-build.yml, called by publish.yml and tui-bundle.yml)", () => {
  test("a pull request runs the package build publish.yml runs, by the same definition on the same runners: four binaries, then assembled and checked", () => {
    const lane = workflow("tui-bundle.yml"), publish = workflow("publish.yml");
    const caller = lane.jobs["binaries"]!;
    // The same called workflow publish.yml uses, on the pull request's head commit.
    expect(caller.uses).toBe(publish.jobs["package"]!.uses);
    expect((caller as { with?: unknown }).with).toEqual({ ref: "${{ github.event.pull_request.head.sha || github.sha }}" });
    // Regular PRs, schedule, dispatch, and Rust-changing release-* PRs run the build; non-Rust release-* PRs skip it.
    expect(caller.if).toBe(TUI_BINARIES_IF);
    expect(caller.needs).toBe("scope");
    expect(publish.jobs["package"]!.if).toBeUndefined();
    expect(reported(release(["src/tui-launch.ts"])).filter(one => one.name.startsWith("workbench bundle /") || one.name === SKIPPED_BUILD).map(one => [one.name, one.runs])).toEqual([[SKIPPED_BUILD, false]]);
    expect(reported(release(["tui/crates/toolroll-api/src/models.rs"])).filter(one => one.name.startsWith("workbench bundle /") && one.runs).map(one => one.name).sort()).toEqual([...TUI_BUNDLE_BUILD].sort());
    expect(ADVISORY_PR_CHECKS[SKIPPED_BUILD]).toBe(".github/workflows/tui-bundle.yml");
    expect(executed({ kind: "schedule" }).filter(name => TUI_BUNDLE_BUILD.includes(name))).toEqual([...TUI_BUNDLE_BUILD].sort());
    expect(caller.permissions).toEqual({ contents: "read", actions: "read", "pull-requests": "read" });
    const pull = reported(pr(["src/tui-launch.ts"])).filter(one => one.name.startsWith("workbench bundle / "));
    expect(Object.fromEntries(pull.map(one => [one.name, one.runner]))).toEqual({
      ...Object.fromEntries(TUI_PLATFORMS.map(platform => [`workbench bundle / binary · ${platform}`, TUI_RUNNERS[platform]])),
      "workbench bundle / assemble": "ubuntu-latest",
    });
    // The tag's package build is the same jobs, on the same runners, under publish's own name.
    const tag = reported({ kind: "push", tag: "v0.9.80" }).filter(one => one.name.startsWith("package / "));
    expect(tag.map(one => [one.name.replace(/^package \/ /, ""), one.runner]).sort()).toEqual(pull.map(one => [one.name.replace(/^workbench bundle \/ /, ""), one.runner]).sort());
    // Advisory, all of it: none is required, and the release verdict leaves each out only from tui-bundle.yml.
    expect(TUI_BUNDLE.filter(name => (REQUIRED_PR_CHECKS as readonly string[]).includes(name))).toEqual([]);
    expect(executed(pr(["src/tui-launch.ts"])).filter(name => TUI_BUNDLE.includes(name))).toEqual([...TUI_BUNDLE].sort());
  });
});

describe("the wire budgets (.github/workflows/wire-budgets.yml)", () => {
  const wire = workflow("wire-budgets.yml");
  const job = wire.jobs["wire"]!;

  test("they run on pull requests that touch what the browser receives, and on every push to main, and never hold a release", () => {
    for (const paths of [["src/server/pages.ts"], ["src/browser/app.tsx"], ["src/work-index.ts"], ["src/store.ts"], ["test/perf/wire-ceilings.json"]]) {
      expect(executed(pr(paths)).filter(name => WIRE.includes(name)), paths[0]).toEqual(WIRE);
    }
    for (const paths of [["src/release.ts"], ["docs/a.md"], ["README.md"], ["package.json"]]) expect(names(pr(paths)).filter(name => WIRE.includes(name)), paths[0]).toEqual([]);
    // main keeps a report to compare against, under main's own name.
    expect(executed({ kind: "push", branch: "main" })).toContain("main · wire budgets / wire budgets");
    expect(job.if).toBeUndefined();
    expect(runsOf(job)).toContain("npm run test:perf:wire");
    // Advisory: never required, and left out of the release verdict only from its own workflow.
    expect(WIRE.filter(name => (REQUIRED_PR_CHECKS as readonly string[]).includes(name))).toEqual([]);
    expect(ADVISORY_PR_CHECKS["wire budgets"]).toBe(".github/workflows/wire-budgets.yml");
    // Reads only: no secret, and the token only reads main's report.
    expect(wire.permissions).toEqual({ contents: "read", actions: "read" });
    expect(readFileSync(join(folder, "wire-budgets.yml"), "utf8")).not.toMatch(/secrets\./);
    expect(job.steps?.find(step => step.uses?.startsWith("actions/checkout@"))?.with).toMatchObject({ ref: "${{ env.TESTED_SHA }}", "persist-credentials": false });
  });
});

describe("host engine and smoke binary caches prove every Cargo/rustup build input", () => {
  test("every toolroll-engine-host-* and toolroll-smoke-musl-* cache key is exact-match and hashes every KIND_SPECS build input including .cargo/** and tui/.cargo/**", () => {
    const expectedPatterns = (spec: { readonly files: readonly string[]; readonly prefixes: readonly string[] }) => [
      ...spec.files.filter(f => f !== ".github/workflows/package-build.yml"),
      ...spec.prefixes.map(p => `${p}**`),
    ];
    const enginePatterns = expectedPatterns(KIND_SPECS.engine);
    const smokePatterns = [...new Set([...expectedPatterns(KIND_SPECS.tui), ...enginePatterns])];
    let engineKeysChecked = 0;
    let smokeKeysChecked = 0;

    for (const wf of workflows) {
      for (const [jobId, job] of Object.entries(wf.jobs)) {
        for (const step of job.steps ?? []) {
          const uses = String(step.uses ?? "");
          if (!uses.startsWith("actions/cache")) continue;
          const key = String(step.with?.["key"] ?? "");
          const isEngineHost = key.startsWith("toolroll-engine-host-");
          const isSmokeMusl = key.startsWith("toolroll-smoke-musl-");
          if (!isEngineHost && !isSmokeMusl) continue;
          const label = `${wf.file}:${jobId}:${step.name ?? step.id ?? "cache"}`;
          expect(step.with?.["restore-keys"], `${label} must be exact-match only (no restore-keys)`).toBeUndefined();
          const required = isEngineHost ? enginePatterns : smokePatterns;
          for (const pat of required) {
            expect(key, `${label} missing ${pat} in cache key`).toContain(`'${pat}'`);
          }
          expect(key, `${label} must include .cargo/**`).toContain("'.cargo/**'");
          expect(key, `${label} must include tui/.cargo/**`).toContain("'tui/.cargo/**'");
          if (isEngineHost) engineKeysChecked += 1;
          if (isSmokeMusl) smokeKeysChecked += 1;
        }
      }
    }
    expect(engineKeysChecked).toBeGreaterThanOrEqual(10);
    expect(smokeKeysChecked).toBeGreaterThanOrEqual(1);
  });
});

describe("binary reuse on a tag fetches enough main history", () => {
  test("the shallow main fetch is deeper than package-reuse's first-parent ancestor walk", () => {
    const workflow = readFileSync(".github/workflows/package-build.yml", "utf8");
    const reuse = readFileSync("scripts/package-reuse.mjs", "utf8");
    const depth = Number(/--depth=(\d+) origin \+refs\/heads\/main/.exec(workflow)?.[1]);
    const limit = Number(/const ANCESTOR_LIMIT = (\d+);/.exec(reuse)?.[1]);
    expect(Number.isFinite(depth) && Number.isFinite(limit)).toBe(true);
    // The walk reads each commit's parent; at depth == limit it hit the shallow edge and every tag rebuilt cold.
    expect(depth).toBeGreaterThan(limit + 1);
  });
});


describe("completed CI measurements never judge a PR", () => {
  test("workflow is read-only and checks out the default workflow revision, not the completed PR head", () => {
    const metrics = workflow("ci-metrics.yml");
    expect(metrics.on).toMatchObject({ workflow_run: { workflows: ["CI"], types: ["completed"] } });
    expect(metrics.on.pull_request).toBeUndefined();
    expect(metrics.permissions).toEqual({ contents: "read", actions: "read" });
    const job = metrics.jobs.measure!;
    expect(job["runs-on"]).toBe("ubuntu-24.04");
    expect(job.steps?.find(step => step.uses?.startsWith("actions/checkout@"))?.with).toMatchObject({
      ref: "${{ github.sha }}", "persist-credentials": false,
    });
    expect(runsOf(job).filter(Boolean)).toEqual(['node scripts/ci-run-metrics.mjs "$GITHUB_REPOSITORY" "$CI_RUN" "$CI_ATTEMPT" "$RUNNER_TEMP/ci-metrics.json"']);
    expect(REQUIRED_PR_CHECKS).not.toContain(job.name);
  });

  const iso = (seconds: number) => new Date(Date.UTC(2026, 11, 25) + seconds * 1000).toISOString();
  const run = { id: 7, run_attempt: 1, path: ".github/workflows/ci.yml", repository: { full_name: "a/b" }, head_sha: "a".repeat(40),
    event: "pull_request", status: "completed", conclusion: "success", created_at: iso(0), run_started_at: iso(3), updated_at: iso(70) };
  test("shadow replay follows indirect imports and refuses incomplete evidence without changing a check", async () => {
    const base = "b".repeat(40);
    const event = { ...run, pull_requests: [{ base: { sha: base, ref: "main" }, head: { sha: run.head_sha, ref: "feature" } }] };
    const modified = (filename: string) => ({ filename, status: "modified" });
    const files = [modified("src/a.ts")];
    const dir = mkdtempSync(join(tmpdir(), "shadow-"));
    try {
      mkdirSync(join(dir, "src"));
      mkdirSync(join(dir, "test"));
      writeFileSync(join(dir, "src/a.ts"), 'import "./b.js"');
      writeFileSync(join(dir, "src/b.ts"), 'export * from "./a.js"');
      writeFileSync(join(dir, "src/indirect.test.ts"), 'import("./b.js")');
      writeFileSync(join(dir, "src/unrelated.test.ts"), "");
      expect(predict(files, dir)).toMatchObject({ mode: "subset", inventory: 2, first: ["src/indirect.test.ts"],
        candidates: [{ file: "src/indirect.test.ts", affectedBy: "src/a.ts", distance: 2 }] });
      for (const diff of [[], Array(300).fill(files[0]), [{ ...files[0], status: "removed" }],
        ...["package-lock.json", ".github/workflows/ci.yml", "src/store.ts", "src/unknown.ts"].map(path => [...files, modified(path)])]) {
        expect(predict(diff, dir).mode).toBe("full");
      }
      writeFileSync(join(dir, "test/timings.json"), JSON.stringify({ linux: { "src/unrelated.test.ts": 25 } }));
      expect(predict([...files, modified("src/unrelated.test.ts")], dir).mode).toBe("full");
      expect((await replay(event, base, async () => { throw new Error("503"); })).mode).toBe("unavailable");
      const drift = async () => ({ merge_base_commit: { sha: run.head_sha }, base_commit: { sha: base }, files });
      expect((await replay(event, base, drift)).mode).toBe("full");
      expect(await replay(event, run.head_sha, drift)).toMatchObject({ mode: "full", reason: expect.stringMatching(/stale/) });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  const jobs = [
    { run_id: 7, run_attempt: 1, name: "Mac shard", labels: ["macos-latest"], created_at: iso(10), started_at: iso(15), completed_at: iso(55), conclusion: "success",
      steps: [{ name: "Tests", started_at: iso(20), completed_at: iso(50), conclusion: "success" }] },
    { run_id: 7, run_attempt: 1, name: "macos-latest join", labels: ["ubuntu-24.04"], started_at: iso(55), completed_at: iso(60), conclusion: "success", steps: [] },
  ];
  test("reports job wait separately, counts Mac execution by label, and does not count reruns as first-pass green", () => {
    const previous = { ...run, id: 6, run_attempt: 2 };
    const metrics = runMetrics(run, jobs, [run, previous, { ...run, id: 5, conclusion: "cancelled" }], { repository: "a/b", runId: 7, attempt: 1 });
    expect(metrics).toMatchObject({ observedRunSeconds: 70, attemptExecutionSeconds: 67, macExecutionSeconds: 40, jobExecutionSeconds: 45,
      sample: { total: 2, greenWithoutRerun: 1, p50FirstPassSeconds: 70, p95FirstPassSeconds: 70 } });
    expect(metrics.jobs[0]).toMatchObject({ startDelaySeconds: 15, jobWaitSeconds: 5, executionSeconds: 40 });
    expect(metrics.jobs[1]?.jobWaitSeconds).toBeNull();
    expect(renderMetrics(metrics)).toContain("Tests (30 s)");
    const pair = TYPES.map((name, i) => ({ ...jobs[0], name, status: "completed", head_sha: run.head_sha, completed_at: iso(26 + i) }));
    expect(typecheckSeconds(run, pair)).toBe(27);
    for (const bad of [pair.slice(1), [...pair, pair[0]], [pair[0], { ...pair[1], conclusion: "skipped" }],
      [pair[0], { ...pair[1], head_sha: "b".repeat(40) }]]) expect(typecheckSeconds(run, bad)).toBeNull();
    expect(typecheckSeconds(previous, pair)).toBeNull();
    expect(() => runMetrics(run, jobs, [], { repository: "a/b", runId: 7, attempt: 2 })).toThrow(/attempt changed/);
    expect(() => runMetrics(run, [{ ...jobs[0], run_attempt: 2 }], [], { repository: "a/b", runId: 7, attempt: 1 })).toThrow(/another CI attempt/);
  });

  // GitHub's answers after someone reruns the failed jobs seconds after attempt 1 ends, before this workflow reads them.
  const rerunApi = (attempts: Record<number, object>) => {
    const asked: string[] = [];
    const base = { id: 7, workflow_id: 3, path: run.path, repository: run.repository, head_sha: run.head_sha, event: "pull_request" };
    const latest = { ...base, run_attempt: 2, status: "in_progress", conclusion: null, created_at: iso(0), run_started_at: iso(692), updated_at: iso(694) };
    const api = async (path: string): Promise<unknown> => {
      asked.push(path);
      if (path === "/actions/runs/7") return latest;
      const one = /^\/actions\/runs\/7\/attempts\/(\d+)(\/jobs\?per_page=100&page=1)?$/.exec(path);
      if (one?.[2]) return { total_count: 1, jobs: [{ ...jobs[0], run_attempt: Number(one[1]) }] };
      if (one) return { ...base, run_attempt: Number(one[1]), ...attempts[Number(one[1])] };
      if (path === "/actions/workflows/3/runs?event=pull_request&status=completed&per_page=100") return { workflow_runs: [] };
      throw new Error("unexpected request " + path);
    };
    return { api, asked };
  };
  test("a rerun that has already started doesn't hide the attempt that just finished", async () => {
    const { api } = rerunApi({ 1: { status: "completed", conclusion: "failure", created_at: iso(1), run_started_at: iso(1), updated_at: iso(684) } });
    await expect(measureAttempt({ repository: "a/b", runId: 7, attempt: 1 }, api)).resolves.toMatchObject({
      attempt: 1, conclusion: "failure", attemptExecutionSeconds: 683, observedRunSeconds: 684, macExecutionSeconds: 40 });
  });
  test("a later attempt still counts elapsed time from the run's first creation", async () => {
    const { api } = rerunApi({ 2: { status: "completed", conclusion: "success", created_at: iso(692), run_started_at: iso(690), updated_at: iso(1133) } });
    await expect(measureAttempt({ repository: "a/b", runId: 7, attempt: 2 }, api)).resolves.toMatchObject({
      attempt: 2, conclusion: "success", attemptExecutionSeconds: 443, observedRunSeconds: 1133 });
  });
  test("an attempt GitHub doesn't report as finished is refused, and asked for once", async () => {
    const { api, asked } = rerunApi({ 1: { status: "in_progress", conclusion: null, created_at: iso(1), run_started_at: iso(1), updated_at: iso(600) } });
    await expect(measureAttempt({ repository: "a/b", runId: 7, attempt: 1 }, api)).rejects.toThrow("CI run or attempt changed");
    expect(asked.filter(path => path === "/actions/runs/7/attempts/1")).toHaveLength(1);
  });
});
