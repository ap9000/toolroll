import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { parse } from "yaml";
import { runLogged } from "./check-part.mjs";
import { globMatches, parseGateList } from "./gate-changes.mjs";
import { baseGates, baseOf, changedSince, RUST_FILES, rustFormat } from "./gate-premerge.mjs";
import { reviewBaselinePath, reviewBaselineProblem } from "./guard-checks.mjs";
import { missingTrailers } from "./quick-check.mjs";
import { changelog, localPolicy, production, review, reviewInput } from "./review-lint.mjs";

const read = path => readFileSync(path, "utf8");
const workflow = ".github/workflows/wire-budgets.yml";
const servedData = /^src\/(?:chat-v2\/|(?:workspace-(?:ssr|projection)|browser-(?:crew|lazy-parts)|work-(?:reads|snapshots|summary)|live-delta|roadmap-reads|engine-reads|contracts\/engine-api)\.ts$)/;
const seconds = start => ((performance.now() - start) / 1000).toFixed(2) + "s";

export function plan(changed) {
  const paths = parse(read(new URL("../" + workflow, import.meta.url))).on.pull_request.paths;
  return {
    rust: changed.some(file => RUST_FILES.some(pattern => pattern.test(file))),
    wire: changed.some(file => paths.some(pattern => globMatches(pattern, file)) || servedData.test(file)),
    changelog: changed.includes("CHANGELOG.md") || changed.includes("scripts/review-lint.mjs"),
    review: changed.some(file => production(file) || reviewInput(file)),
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

async function external(dir, rust) {
  const log = join(dir, rust ? "rust.log" : "wire.log");
  const { file, args, cwd } = rust ? rustFormat : { file: "npm", args: ["run", "test:perf:wire"] };
  let failed;
  try { failed = await runLogged(log, file, args, cwd); }
  catch (error) {
    if (rust && error.code === "ENOENT" && error.path === file && existsSync(cwd)) return { errors: ["tui/Cargo.toml:1 Format check skipped. Install cargo and rustfmt, then retry."] };
    throw error;
  }
  if (!failed) return { errors: [] };
  const errors = (rust ? rustErrors : wireErrors)(read(log).replaceAll(/\x1b\[[0-9;]*m/g, ""));
  if (!errors.length) errors.push(`${log}:1 Fix the ${rust ? "cargo fmt" : "wire test"} failure in this log and rerun the check.`);
  return { errors };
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
  console.log(`${status} ${label} (${seconds(start)})`);
  for (const line of [...(result.errors ?? []), ...(result.notes ?? [])]) console.error(line.replace(/[\r\n]/g, "?"));
  return status !== "FAIL";
}

async function main() {
  const args = process.argv.slice(2);
  const base = baseOf(process.cwd(), args.includes("--base") ? args[args.indexOf("--base") + 1] ?? "" : null);
  const changed = changedSince(process.cwd(), base.sha);
  await runChecks(base.sha, changed, baseGates(process.cwd(), base.ref), localPolicy(base.ref));
}

export async function runChecks(from, changed, gates, policy) {
  const start = performance.now(), selected = plan(changed);
  console.log(`Pre-push against ${from.slice(0, 8)} (${changed.length} changed)`);
  if (!changed.length) return;
  delete process.env.WIRE_WRITE_CEILINGS;
  delete process.env.WIRE_TASKS;
  delete process.env.WIRE_OUT;
  delete process.env.TOOLROLL_TEST_LANE;
  const checks = [];
  let dir;
  if (selected.rust || selected.wire) {
    const evidence = policy.evidence ?? "evidence";
    mkdirSync(evidence, { recursive: true });
    dir = mkdtempSync(join(evidence, "pre-push-"));
    if (selected.wire) checks.push(part("Wire budgets", workflow, () => external(dir, false)));
    if (selected.rust) checks.push(part("Rust format", "tui/Cargo.toml", () => external(dir, true)));
  }
  const { before, messages } = policy;
  if (selected.review) checks.push(part("Review rules", reviewBaselinePath, () => reviewInParallel(changed, { before, messages })));
  else if (before) checks.push(part("Review baseline", reviewBaselinePath, () => {
    const issue = reviewBaselineProblem(before, read(reviewBaselinePath), messages);
    return { errors: issue ? [`${reviewBaselinePath}:1 ${issue}`] : [] };
  }));
  checks.push(part("Gate-change", "scripts/gate-files.json", () => ({ errors: trailers(gates, policy.gatePaths ?? changed, messages) })));
  if (selected.changelog) checks.push(part("Changelog", "CHANGELOG.md", () => ({ errors: changelog(read("CHANGELOG.md")) })));
  const ok = (await Promise.all(checks)).every(Boolean);
  if (dir && ok) rmSync(dir, { recursive: true });
  console.log(`Pre-push finished in ${seconds(start)}`);
  if (!ok) process.exitCode = 1;
}

if (!isMainThread && workerData?.reviewFiles) parentPort.postMessage(review(workerData.reviewFiles, workerData.policy));
else if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main(); }
  catch {
    console.error("scripts/pre-push.mjs:1 Check the comparison ref, workflow and working tree, then rerun check:pre-push.");
    process.exitCode = 1;
  }
}
