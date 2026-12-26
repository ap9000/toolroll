#!/usr/bin/env node
/**
 * The Quick check: typecheck, the tests named after the changed files, the attack suite (test/attacks) whenever a
 * security-critical file changed, and local-parity CI checks:
 *   - Rust changes (tui/**, Cargo.toml/lock, *.rs): cargo fmt --all --check, then cargo clippy --locked --workspace --all-targets -- -D warnings
 *   - Web/bundle changes (src/browser/**, scripts/browser-build.mjs, ceilings): build:browser + speed-budget --assets-only + workspace.js gzip ceiling check
 *   - Linux fence/containment changes: Linux native fence check (TOOLROLL_REQUIRE_NATIVE=linux when on Linux with bwrap)
 *   - Fresh check: `npm run check:clean` (the cleanliness ratchet CI's node 26 · SQLite job runs), and, when a file that
 *     judges other changes (scripts/gate-files.json, read from the base) changed against the base, including
 *     uncommitted and untracked files, the gate-changes disclosure: each such file needs a `Gate-change:` trailer in a
 *     commit of this branch.
 *
 * node scripts/quick-check.mjs [--base <ref>] [--plan] [--feedback]
 *
 * Changed files are those between --base (default HEAD~1, the build's own commit) and the working tree, plus untracked
 * ones. --feedback defaults to the branch merge base, uses local incremental type info for iteration only,
 * and defers the exhaustive cleanliness ratchet. --plan prints what would run and runs nothing. Missing local toolchains (e.g. cargo, bwrap, or non-Linux OS)
 * warn clearly and skip while CI enforces the lane.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { baseOf, RUST_FILES } from "./gate-premerge.mjs";
import { judge, parseGateList } from "./gate-changes.mjs";

/** The guards a build's attacks go after: a change to one runs the whole attack suite. teardown-git.ts is the one
 * helper every teardown's Git goes through (landed-cleanup, worktree, checkout-cleanup). */
export const SECURITY_CRITICAL = [
  "src/agent-fence.ts", "src/tool-broker.ts", "src/provider-home.ts", "src/invoke.ts", "src/project-tools.ts",
  "src/landed-cleanup.ts", "src/worktree.ts", "src/checkout-cleanup.ts", "src/flow-unattended.ts", "src/teardown-git.ts",
  "src/sandbox-runtime.ts", "src/login-secrets.ts",
];
export const ATTACK_SUITE = ["vitest", "run", "--config", "test/attacks/vitest.config.ts"];
export { RUST_FILES };
export const WEB_BUNDLE_FILES = [/^src\/browser\//, /^scripts\/browser-build\.mjs$/, /^test\/perf\/(?:wire|speed)-ceilings\.json$/];
export const LINUX_FENCE_FILES = [
  /^src\/(?:agent-fence|brief-fence|containment|container-state|fenced-|project-sandbox|sandbox-|process-identity|spawn-env)/,
  /^test\/attacks\//,
  /^scripts\/container-smoke\.sh$/,
];
const TEST = /\.test\.tsx?$/;
const firstMatch = (changed, patterns) => changed.find(file => patterns.some(pattern => pattern.test(file))) ?? null;

/**
 * What the Quick check runs for these changed paths (repository-relative, `/`-separated). `list(folder)` names a
 * folder's files (the real one reads the checkout). `attacks` says why the attack suite runs, or null.
 */
export function quickPlan(changed, list) {
  const tests = new Set();
  const listed = folder => { try { return list(folder); } catch { return []; } };
  const named = (folder, stem) => {
    for (const file of listed(folder)) if (file === `${stem}.test.ts` || (file.startsWith(`${stem}.`) && TEST.test(file))) tests.add(`${folder}/${file}`);
  };
  for (const file of changed) {
    if (file.startsWith("test/attacks/")) continue;
    if (TEST.test(file) && file.startsWith("src/")) {
      if (listed(dirname(file)).includes(basename(file))) tests.add(file);
    } else if (/^src\/.+\.tsx?$/.test(file)) {
      named(dirname(file), basename(file).replace(/\.tsx?$/, ""));
    } else if (/^scripts\/[^/]+\.mjs$/.test(file)) {
      named("src", basename(file, ".mjs"));
    }
  }
  const guard = changed.find(file => SECURITY_CRITICAL.includes(file));
  const suite = changed.find(file => file.startsWith("test/attacks/"));
  const attacks = guard !== undefined ? `${guard} is security-critical` : suite !== undefined ? `${suite} is part of the attack suite` : null;
  return {
    tests: [...tests].sort(),
    attacks,
    rust: firstMatch(changed, RUST_FILES),
    webBundle: firstMatch(changed, WEB_BUNDLE_FILES),
    linuxFence: firstMatch(changed, LINUX_FENCE_FILES),
  };
}

const git = (...argv) => execFileSync("git", argv, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
const nul = text => text.split("\0").filter(Boolean);

/** Changed and untracked paths since `base`; a base that can't be read (a first commit) compares with the empty tree. */
export function changedSince(base) {
  let diff;
  try { diff = git("diff", "--name-only", "-z", "--no-renames", base, "--"); }
  catch { diff = git("diff", "--name-only", "-z", "--no-renames", git("hash-object", "-t", "tree", "/dev/null").trim(), "--"); }
  return [...new Set([...nul(diff), ...nul(git("ls-files", "-z", "--others", "--exclude-standard"))])].sort();
}

function hasTool(cmd, args = ["--version"]) {
  const res = spawnSync(cmd, args, { stdio: "ignore" });
  return !res.error && res.status === 0;
}

function step(label, file, args, env = process.env, cwd = process.cwd()) {
  const started = Date.now();
  console.log(`\n▶ ${label}: ${[file, ...args].join(" ")}`);
  const result = spawnSync(file, args, { stdio: "inherit", env, cwd });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  if (result.status !== 0) {
    console.error(`✗ ${label} failed in ${seconds}s`);
    process.exit(result.status ?? 1);
  }
  console.log(`✓ ${label} passed in ${seconds}s`);
}

/**
 * The gate-changes disclosure, checked locally before a push: every file changed against the merge base with `base`
 * (committed, uncommitted or untracked) that the base's scripts/gate-files.json names as a judge must be disclosed by a
 * `Gate-change:` trailer in one of this branch's commits, exactly as .github/workflows/gate-changes.yml judges it.
 * Uncommitted work can't carry a trailer yet, so a gate file changed but not yet committed is named as needing one in
 * the commit that lands it. Returns null when it passes or doesn't apply, else the failure text.
 */
function gateDisclosure(base) {
  let baseSha, mergeBase;
  try {
    baseSha = git("rev-parse", "--verify", `${base}^{commit}`).trim();
    mergeBase = git("merge-base", baseSha, "HEAD").trim();
  } catch {
    return null;
  }
  let gatesText;
  try { gatesText = git("show", `${baseSha}:scripts/gate-files.json`); } catch { return null; }
  const gates = parseGateList(gatesText);
  if (gates === null) return `the base's scripts/gate-files.json doesn't read`;
  const names = (...args) => git(...args).split("\0").filter(Boolean);
  const changed = [...new Set([
    ...names("diff", "--name-only", "-z", "--no-renames", mergeBase, "--"),
    ...names("ls-files", "-z", "--others", "--exclude-standard"),
  ])];
  const log = git("log", "-z", "--no-merges", "--no-notes", "--format=%B", `${mergeBase}..HEAD`);
  const messages = log === "" ? [] : log.replace(/\0$/, "").split("\0");
  const verdict = judge({ gates, changes: changed.map(path => ({ status: "M", path })), messages });
  const missing = verdict.required.filter(one => !one.covered);
  if (missing.length === 0) return null;
  const uncommitted = new Set([
    ...names("diff", "--name-only", "-z", "--no-renames", "HEAD", "--"),
    ...names("ls-files", "-z", "--others", "--exclude-standard"),
  ]);
  return [
    ...missing.map(one => `${one.path} (${one.why}) judges other changes; no Gate-change trailer discloses it${uncommitted.has(one.path) ? " (changed but not committed yet)" : ""}`),
    "Add `Gate-change: <file or glob> — <reason>` to the trailer block (the last paragraph) of a commit on this branch for each file above.",
  ].join("\n");
}

function checkWorkspaceBundleCeiling(root) {
  const ceilingsFile = join(root, "test", "perf", "wire-ceilings.json");
  const manifestFile = join(root, "dist", "browser", "manifest.json");
  if (!existsSync(ceilingsFile) || !existsSync(manifestFile)) return;
  const ceiling = JSON.parse(readFileSync(ceilingsFile, "utf8")).ceilings?.["Browser bundle · workspace.js | gzip bytes"];
  if (typeof ceiling !== "number") return;
  const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
  const file = manifest.assets?.["workspace.js"]?.file;
  if (!file) return;
  const gz = gzipSync(readFileSync(join(root, "dist", "browser", file)), { level: 9 }).length;
  if (gz > ceiling) {
    console.error(`✗ Browser bundle · workspace.js | gzip bytes: ${gz} is over its ceiling ${ceiling} (+${gz - ceiling} bytes)`);
    process.exit(1);
  }
  console.log(`✓ Browser bundle · workspace.js gzip bytes: ${gz} / ${ceiling} (${ceiling - gz} bytes headroom)`);
}

/** Per-checkout compiler cache used only by the explicitly local feedback path. */
function feedbackTypeArgs(args, name) {
  const dir = join(process.cwd(), "node_modules", ".cache", "toolroll-feedback");
  mkdirSync(dir, { recursive: true });
  return [...args, "--incremental", "--tsBuildInfoFile", join(dir, name + ".tsbuildinfo")];
}

function main() {
  const args = process.argv.slice(2);
  const feedback = args.includes("--feedback");
  delete process.env.TOOLROLL_TEST_LANE;
  delete process.env.WIRE_WRITE_CEILINGS;
  if (feedback && process.env.CI) throw Error("--feedback is for local iteration only, not CI");
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  process.chdir(root);
  const asked = args.includes("--base") ? args[args.indexOf("--base") + 1] : process.env.TOOLROLL_TASK_BASE;
  if (args.includes("--base") && !asked) throw Error("--base needs a ref");
  const base = asked ?? (feedback ? baseOf(root).sha : "HEAD~1");
  const changed = changedSince(base);
  const plan = quickPlan(changed, folder => readdirSync(join(root, folder)));
  console.log(
    `Quick check against ${base} (${changed.length} changed): typecheck; ` +
    `${plan.tests.length === 0 ? "no tests named after the changes" : `${plan.tests.length} test file(s) named after the changes`}; ` +
    `${plan.attacks === null ? "no attack suite (no security-critical file changed)" : `the attack suite (${plan.attacks})`}; ` +
    `${plan.rust === null ? "no rust clippy" : `cargo clippy (${plan.rust})`}; ` +
    `${plan.webBundle === null ? "no web bundle budget" : `speed-budget --assets-only (${plan.webBundle})`}; ` +
    `${plan.linuxFence === null ? "no linux native fence" : `linux native fence (${plan.linuxFence})`}.`,
  );
  if (args.includes("--plan")) {
    if (feedback) console.log("  local incremental compiler feedback; exhaustive lint/dead code/test inventory deferred to fresh check");
    for (const file of plan.tests) console.log(`  ${file}`);
    if (plan.rust !== null) console.log(`  rust: ${plan.rust}`);
    if (plan.webBundle !== null) console.log(`  webBundle: ${plan.webBundle}`);
    if (plan.linuxFence !== null) console.log(`  linuxFence: ${plan.linuxFence}`);
    return;
  }
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const npx = process.platform === "win32" ? "npx.cmd" : "npx";
  const undisclosed = gateDisclosure(base);
  if (undisclosed !== null) {
    console.error(`✗ Gate-change disclosure failed\n${undisclosed}`);
    process.exit(1);
  }
  console.log("✓ Gate-change disclosure: every changed gate file is disclosed (or none changed)");

  const rustReady = plan.rust !== null && hasTool("cargo");
  if (rustReady) step("Rust format", "cargo", ["fmt", "--all", "--check"], process.env, join(root, "tui"));
  if (feedback) {
    console.log("Local feedback: incremental typecheck, focused tests and relevant lanes only. Full Oxlint/Knip, design and test-type/unused/attack-type ratchets run in fresh check:quick, not here. Not final candidate evidence.");
    step("Diff whitespace check", "git", ["diff", "--check", base, "--"]);
    step("Typecheck (incremental)", npx, ["--no-install", "tsc", ...feedbackTypeArgs(["--noEmit"], "source")]);
    step("Browser typecheck (incremental)", npx, ["--no-install", "tsc", ...feedbackTypeArgs(["-p", "tsconfig.browser.json"], "browser")]);
    if (plan.tests.length) step("Test typecheck (incremental)", npx, ["--no-install", "tsc", ...feedbackTypeArgs(["-p", "tsconfig.test.json"], "tests")]);
  } else step("Typecheck", npm, ["run", "typecheck"]);
  if (plan.tests.length > 0) step("Tests named after the changes", npx, ["vitest", "run", ...plan.tests]);

  const linuxFenceReady = plan.linuxFence !== null && process.platform === "linux" && hasTool("bwrap");
  if (plan.linuxFence !== null && !linuxFenceReady) {
    const why = process.platform !== "linux"
      ? `running on ${process.platform}, not Linux`
      : "bwrap (bubblewrap) is not installed";
    console.log(`! Linux fence files changed (${plan.linuxFence}) — skipping Linux native fence check (${why}; CI will run it).`);
  }

  if (plan.attacks !== null) {
    const folder = mkdtempSync(join(tmpdir(), "toolroll-attack-skips-"));
    const skips = join(folder, "skipped.txt");
    try {
      const env = {
        ...process.env,
        TOOLROLL_ATTACK_SKIPS: skips,
        ...(linuxFenceReady ? { TOOLROLL_REQUIRE_NATIVE: "linux" } : {}),
      };
      step("Attack suite", npx, ATTACK_SUITE, env);
      const skipped = existsSync(skips) ? readFileSync(skips, "utf8").split("\n").filter(Boolean) : [];
      if (skipped.length > 0) {
        console.log(`! ${skipped.length} native attack check(s) skipped, so their sandbox half is unproven here:`);
        for (const line of skipped) console.log(`  ${line}`);
      }
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  } else if (linuxFenceReady) {
    step("Linux native fence", npx, ["vitest", "run", "src/containment-native.test.ts"], {
      ...process.env,
      TOOLROLL_REQUIRE_NATIVE: "linux",
    });
  }

  if (plan.webBundle !== null) {
    step("Browser bundle build", npm, ["run", "build:browser"]);
    step("Speed budget (assets only)", process.execPath, ["scripts/speed-budget.mjs", "--assets-only"]);
    checkWorkspaceBundleCeiling(root);
  }

  // Local parity with CI's cheap-to-miss judges: the cleanliness ratchet (knip/oxlint/test types) and the
  // gate-changes disclosure, which the focused tests and typecheck above never look at.
  if (!feedback && process.env.CI) step("Cleanliness ratchet", npm, ["run", "check:clean"]);
  else if (!feedback) {
    step("Cleanliness ratchet", process.execPath, ["scripts/clean-gates.mjs", "--local-quick"]);
    step("Swift comment lint", process.execPath, ["scripts/lint-comments.mjs", "mac/Sources", "mac/Tests"]);
  } else if (changed.some(file => file.startsWith("mac/") && file.endsWith(".swift"))) {
    step("Swift comment lint", process.execPath, ["scripts/lint-comments.mjs", "mac/Sources", "mac/Tests"]);
  }

  if (plan.rust !== null) {
    if (!rustReady) {
      console.log(`! Rust files changed (${plan.rust}) — cargo is not installed; skipping cargo clippy (CI will run it).`);
    } else {
      step("Rust clippy", "cargo", ["clippy", "--locked", "--workspace", "--all-targets", "--", "-D", "warnings"], process.env, join(root, "tui"));
    }
  }
}

if (process.argv[1] !== undefined && existsSync(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
