import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { parse } from "yaml";
import { runLogged } from "./check-part.mjs";
import { globMatches, parseGateList } from "./gate-changes.mjs";
import { chanceLine, checkJourneyWords, goneLine, JOURNEYS, READS } from "./journey-words.mjs";
import { baseGates, baseOf, changedSince, RUST_FILES, rustFormat, rustWorkspace } from "./gate-premerge.mjs";
import { reviewBaselinePath, reviewBaselineProblem } from "./guard-checks.mjs";
import { missingTrailers } from "./quick-check.mjs";
import { changelog, localPolicy, production, review, reviewInput } from "./review-lint.mjs";

const read = path => readFileSync(path, "utf8");
const workflow = ".github/workflows/wire-budgets.yml";
const servedData = /^src\/(?:chat-v2\/|(?:workspace-(?:ssr|projection)|browser-(?:crew|lazy-parts)|work-(?:reads|snapshots|summary)|live-delta|roadmap-reads|engine-reads|contracts\/engine-api)\.ts$)/;
const seconds = start => ((performance.now() - start) / 1000).toFixed(2) + "s";

/** `source`: the page budgets' workflow, when it isn't the one beside this script. */
export function plan(changed, source = read(new URL("../" + workflow, import.meta.url))) {
  const paths = parse(source).on.pull_request.paths;
  return {
    rust: changed.some(file => file.startsWith("tui/") || file.startsWith("test/fixtures/engine-api/")
      || file === "src/contracts/engine-api.ts" || file === ".github/workflows/rust.yml"),
    wire: changed.some(file => file.startsWith("design/") || paths.some(pattern => globMatches(pattern, file)) || servedData.test(file)),
    changelog: changed.includes("CHANGELOG.md") || changed.includes("scripts/review-lint.mjs"),
    review: changed.some(file => production(file) || reviewInput(file)),
    journeys: changed.some(file => (READS.test(file) && !/\.test\.tsx?$/.test(file)) || file === "scripts/journey-words.mjs"),
  };
}

function trailers(source, changed, messages) {
  if (source === null) return [];
  const gates = parseGateList(source);
  if (!gates) return ["scripts/gate-files.json:1 Repair the base branch's gate list."];
  return missingTrailers(gates, changed, messages)
    .map(({ path }) => `${path}:1 Add “Gate-change: ${path} — <reason>” to a commit's last paragraph.`);
}

export function rustErrors(output) {
  const errors = [];
  for (const [, path, line] of output.matchAll(/^(?:Diff in |\s*--> )(.+?\.rs):(\d+)/gm)) {
    const file = relative(process.cwd(), path.startsWith("tui/") ? path : resolve("tui", path));
    errors.push(`${file}:${line} Run cargo fmt --all in tui/.`);
  }
  return errors;
}

export function wireErrors(output) {
  const errors = [];
  const budgets = ["wire", "thread-wire", "chat-timeline"].map(name => {
    const path = `test/perf/${name}-ceilings.json`;
    return { path, lines: read(path).split("\n") };
  });
  for (const [, id, problem] of output.matchAll(/^\s*\+\s+"(.+?): (\d+(?:\.\d+)? (?:over |is over |has no ceiling)[^"]*)"/gm)) {
    for (const { path, lines } of budgets) {
      const index = lines.findIndex(line => line.includes(JSON.stringify(id)));
      if (index >= 0 || problem.includes("has no ceiling")) {
        errors.push(`${path}:${index + 1 || 1} ${id} (${problem}). ${index < 0 ? "Declare the missing budget." : "Reduce the measured cost."}`);
        break;
      }
    }
  }
  for (const [, path, cause, line] of output.matchAll(/FAIL\s+(test\/perf\/[\w.-]+\.ts)[^\n]*\nError: ([^\n]+)(?:[^❯]*❯ [^:]+:(\d+))?/g)) {
    const fix = /listen EPERM/.test(cause) ? "Loopback access denied. Run the wire test where the fixture can listen locally."
      : /timed out/.test(cause) ? "Setup timed out. Check the fixture and retry." : "Check the fixture setup and rerun the wire test.";
    errors.push(`${path}:${line ?? 1} ${fix}`);
  }
  return errors;
}

/** What `--sizes-only` says is over (scripts/speed-budget.mjs), each at its page's limit. */
export function sizeErrors(output) {
  const path = "test/perf/speed-ceilings.json", lines = read(path).split("\n");
  return [...(output.split("\nOver budget:\n")[1] ?? "").matchAll(/^ {2}(.+?)((?: \(h\d\))?: (?:\d|no |the |a |today).*)$/gm)]
    .map(([, page, problem]) => `${path}:${lines.findIndex(line => line.includes(`"${page}": {`)) + 1 || 1} ${page}${problem}.${/: \d+ (?:bytes|critical)/.test(problem) ? " Load less before the page is ready." : ""}`);
}

/** The generated design files outside src/, which the build compares with design/ (scripts/design-tokens.mjs). */
export const designOutput = path => path.startsWith("swift/ToolrollShared/Sources/ToolrollSharedUI/") || path === "tui/crates/toolroll-tui/src/theme_defaults.rs";

async function buildPages(dir, build) {
  const log = join(dir, "build.log");
  if (await runLogged(log, "npm", ["run", "build:dist"], build)) return { errors: [`${log}:1 Fix the console build.`] };
  if (build) {
    const dist = join(build, "dist");
    if (!lstatSync(dist).isDirectory() || readdirSync(dist, { recursive: true, withFileTypes: true }).some(entry => !entry.isDirectory() && !entry.isFile())) {
      throw Error("The build must contain only files and folders.");
    }
    cpSync(dist, "dist", { recursive: true, preserveTimestamps: true });
  }
  return { errors: [] };
}

/** The pages' first visits, in Chromium, against the built console: GitHub's page-speed step without its timings. */
async function pageSizes(dir) {
  const log = join(dir, "sizes.log");
  if (!await runLogged(log, process.execPath, ["scripts/speed-budget.mjs", "--sizes-only"])) return { errors: [] };
  const output = read(log).replaceAll(/\x1b\[[0-9;]*m/g, "");
  // Main's own script says this before it opens a page, so nothing in the pushed commit can.
  if (/^(?:Error: )?Needs Playwright/m.test(output) && !/^\s*(?:FAIL|PASS)\b/m.test(output)) return { errors: [], skipped: "They need Playwright's Chromium, which isn't installed here. GitHub checks them." };
  const errors = sizeErrors(output);
  return { errors: errors.length ? errors : [`${log}:1 Fix the page size failure in this log and rerun the check.`] };
}

async function wireBudget(dir) {
  const log = join(dir, "wire.log");
  if (!await runLogged(log, "npm", ["run", "test:perf:wire"])) return { errors: [] };
  const errors = wireErrors(read(log).replaceAll(/\x1b\[[0-9;]*m/g, ""));
  if (!errors.length) errors.push(`${log}:1 Fix the wire test failure in this log and rerun the check.`);
  return { errors };
}

async function checkRust(dir, cargo, root = process.cwd()) {
  console.log(`Rust build folder: ${cargo}`);
  for (const step of rustWorkspace) {
    const { label, file, args } = step, cwd = join(root, step.cwd), log = join(dir, `cargo-${args[0]}.log`);
    const ok = await part(label, "tui/Cargo.toml", async () => {
      try {
        if (!await runLogged(log, file, args, cwd, { ...process.env, CARGO_TARGET_DIR: cargo })) return { errors: [] };
      } catch (error) {
        if (error.code === "ENOENT" && existsSync(cwd)) return { errors: ["tui/Cargo.toml:1 Install cargo with rustfmt and clippy, then retry."] };
        throw error;
      }
      const errors = step === rustFormat ? rustErrors(read(log)) : [];
      if (!errors.length) errors.push(`${log}:1 Fix the cargo ${args[0]} failure in this log and rerun the check.`);
      return { errors };
    });
    if (!ok) return false;
  }
  return true;
}

// Let cargo and Vitest report as they finish even during a full source scan.
function reviewInParallel(changed, policy) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { reviewFiles: changed, policy } });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", () => reject(Error("Review stopped without a result")));
  });
}

async function part(label, path, run) {
  const start = performance.now();
  let result;
  try {
    result = run();
    if (result instanceof Promise) result = await result;
  }
  catch {
    result = { errors: [`${path}:1 Check that the inputs and tools for ${label} are available.`] };
  }
  const status = result.errors.length ? "FAIL" : "PASS";
  console.log(result.skipped ? `SKIP ${label}. ${result.skipped}` : `${status} ${label} (${seconds(start)})`);
  for (const line of [...(result.errors ?? []), ...(result.notes ?? [])]) console.error(line.replace(/[\r\n]/g, "?"));
  return status !== "FAIL";
}

async function main() {
  const args = process.argv.slice(2);
  const base = baseOf(process.cwd(), args.includes("--base") ? args[args.indexOf("--base") + 1] ?? "" : null);
  const changed = changedSince(process.cwd(), base.sha);
  await runChecks(base.sha, changed, baseGates(process.cwd(), base.ref), localPolicy(base.ref));
}

/**
 * `policy.commit`: the pushed commit's files in memory and the workflow, for a push from inside Toolroll's guard. Any file
 * written there could be changed by another program in the guard, so then nothing is written, and nothing is started.
 */
export async function runChecks(from, changed, gates, policy) {
  const start = performance.now(), { commit } = policy, selected = plan(changed, commit?.workflow);
  const text = commit ? path => commit.text(path) ?? "" : read;
  console.log(`Pre-push against ${from.slice(0, 8)} (${changed.length} changed)`);
  delete process.env.WIRE_WRITE_CEILINGS;
  delete process.env.WIRE_TASKS;
  delete process.env.WIRE_OUT;
  delete process.env.TOOLROLL_TEST_LANE;
  const checks = [];
  let dir, wire = false, sizes = false;
  if (commit) {
    if (selected.wire) console.log("SKIP Wire budgets. They don't run inside Toolroll's guard. GitHub also runs the page budgets, but doesn't require them to merge.");
    if (selected.rust || changed.some(file => RUST_FILES.some(pattern => pattern.test(file)))) checks.push(part("Rust format", "tui/Cargo.toml", () => ({ errors: ["tui/Cargo.toml:1 The Rust format can't be checked inside Toolroll's guard. Push this commit from a terminal of your own."] })));
  } else if (selected.rust || selected.wire) {
    const evidence = policy.evidence ?? "evidence";
    mkdirSync(evidence, { recursive: true });
    dir = mkdtempSync(join(evidence, "pre-push-"));
    const earlier = { errors: [], skipped: "They passed here before, on exactly these files." };
    let building;
    const build = () => building ??= buildPages(dir, policy.build);
    if (selected.wire) checks.push(part("Wire budgets", workflow, async () => {
      if (policy.wirePassed) return earlier;
      const built = await build();
      if (built.errors.length) return built;
      const result = await wireBudget(dir);
      wire = result.errors.length === 0;
      return result;
    }).then(async passed => await part("Page sizes", "scripts/speed-budget.mjs", async () => {
      if (policy.sizesPassed) return earlier;
      const built = await build();
      if (built.errors.length) return built;
      const result = await pageSizes(dir);
      sizes = result.errors.length === 0 && !result.skipped;
      return result;
    }) && passed));
    if (selected.rust) checks.push(checkRust(dir, policy.cargo ?? resolve("tui/target"), policy.rust));
  }
  if (selected.journeys) {
    if (commit) console.log("SKIP iPhone journeys' words. They aren't read inside Toolroll's guard. GitHub's tests check them.");
    else checks.push(part("iPhone journeys' words", JOURNEYS, () => {
      const { gone, chance } = checkJourneyWords(policy.journeys ?? process.cwd());
      return { errors: [...gone.map(goneLine), ...chance.map(chanceLine)] };
    }));
  }
  const { before, messages } = policy;
  if (selected.review) checks.push(part("Review rules", reviewBaselinePath, () => commit ? review(changed, { before, messages }, commit) : reviewInParallel(changed, { before, messages })));
  else if (before) checks.push(part("Review baseline", reviewBaselinePath, () => {
    const issue = reviewBaselineProblem(before, text(reviewBaselinePath), messages);
    return { errors: issue ? [`${reviewBaselinePath}:1 ${issue}`] : [] };
  }));
  checks.push(part("Gate-change", "scripts/gate-files.json", () => ({ errors: trailers(gates, policy.gatePaths ?? changed, messages) })));
  if (selected.changelog) checks.push(part("Changelog", "CHANGELOG.md", () => ({ errors: changelog(text("CHANGELOG.md")) })));
  const ok = (await Promise.all(checks)).every(Boolean);
  if (dir && ok) rmSync(dir, { recursive: true });
  console.log(`Pre-push finished in ${seconds(start)}`);
  if (!ok) process.exitCode = 1;
  return { wire, sizes };
}

if (!isMainThread && workerData?.reviewFiles) parentPort.postMessage(review(workerData.reviewFiles, workerData.policy));
else if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main(); }
  catch {
    console.error("scripts/pre-push.mjs:1 Check the comparison ref, workflow and working tree, then rerun check:pre-push.");
    process.exitCode = 1;
  }
}
