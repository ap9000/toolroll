#!/usr/bin/env node
/**
 * The pre-merge gate (npm run gate:premerge): what GitHub CI runs on a pull request, run locally before proposing a
 * merge, so a local pass predicts GitHub. It refuses a dirty tree, then runs, stopping at the first failure:
 *   - the quick check against the merge base with origin/main (or main), not only the last commit, so every commit of
 *     the branch counts;
 *   - the gate-changes disclosure against that same base: a changed judge needs its Gate-change: trailer;
 *   - the build, once, shared by every lane after it;
 *   - journeys.yml's lanes: core (app groups task,console,onboarding,easy-start,flows, the contract suite and the
 *     decide deck), flows and roadmap;
 *   - journeys-app.yml's lead, maya, direct-chat and canvas groups;
 *   - wire-budgets.yml: the wire budgets and the phone speed budget;
 *   - rust.yml's cargo fmt --all --check, when a Rust file changed against the base.
 *
 *   node scripts/gate-premerge.mjs [--base <ref>] [--plan]
 *
 * --base names the branch to compare with (default: origin/main, else main, else HEAD~1). --plan prints the base, the
 * changed files and the commands, and runs nothing.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** journeys.yml's core lane groups (app-e2e.mjs). */
export const CORE_GROUPS = ["task", "console", "onboarding", "easy-start", "flows"];
/** journeys-app.yml's groups the gate adds: the ones whose GitHub failures a local pass had missed. */
export const APP_GROUPS = ["lead", "maya", "direct-chat", "canvas"];
/** Files rust.yml formats: tui/ and any Rust source. */
export const RUST_FILES = [/^tui\//, /\.rs$/, /^Cargo\.(?:toml|lock)$/];

export const rustFormat = { label: "Rust format", file: "cargo", args: ["fmt", "--all", "--check"], cwd: "tui" };

export const rustWorkspace = [
  rustFormat,
  { label: "Rust clippy", file: "cargo", args: ["clippy", "--locked", "--workspace", "--all-targets", "--", "-D", "warnings"], cwd: "tui" },
  { label: "Rust tests", file: "cargo", args: ["test", "--locked", "--workspace"], cwd: "tui" },
];

const git = (cwd, ...argv) => execFileSync("git", argv, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
const nul = text => text.split("\0").filter(Boolean);

function commitOf(cwd, ref) {
  try { return git(cwd, "rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`).trim() || null; } catch { return null; }
}

/**
 * The commit the gate compares with. `asked` (--base) wins. Else origin/main, else main; the comparison is the merge
 * base with HEAD, so commits that landed on main after the branch started don't count as this branch's changes. With
 * neither main, HEAD~1 (the last commit), as the quick check's own default.
 */
/** @param {string | null} asked */
export function baseOf(cwd, asked = null) {
  if (asked !== null) {
    const sha = commitOf(cwd, asked);
    if (sha === null) throw new Error(`--base ${asked} is not a commit`);
    return { ref: asked, sha: mergeBase(cwd, sha) ?? sha };
  }
  for (const ref of ["origin/main", "main"]) {
    const sha = commitOf(cwd, ref);
    if (sha !== null) return { ref, sha: mergeBase(cwd, sha) ?? sha };
  }
  return { ref: "HEAD~1", sha: commitOf(cwd, "HEAD~1") ?? git(cwd, "hash-object", "-t", "tree", "/dev/null").trim() };
}

function mergeBase(cwd, sha) {
  try { return git(cwd, "merge-base", sha, "HEAD").trim() || null; } catch { return null; }
}

export function baseGates(cwd, ref, path = "scripts/gate-files.json") {
  const base = commitOf(cwd, ref);
  if (!base) throw Error("Cannot read the base commit.");
  return git(cwd, "ls-tree", "-z", "--name-only", base, "--", path) ? git(cwd, "show", base + ":" + path) : null;
}

/** Paths changed from `sha` to the working tree, untracked ones included (the gate refuses a dirty tree anyway). */
export function changedSince(cwd, sha) {
  return [...new Set([
    ...nul(git(cwd, "diff", "--no-ext-diff", "--no-textconv", "--name-only", "-z", "--no-renames", sha, "--")),
    ...nul(git(cwd, "ls-files", "-z", "--others", "--exclude-standard")),
  ])].filter(file => file !== "node_modules").sort((a, b) => a.localeCompare(b));
}

const parallel = (script, groups) => ["node", ["scripts/e2e-parallel.mjs", script, "--skip-build", "--journeys", "scripted", "--at-once", "3", ...(groups === null ? [] : ["--run-groups", groups.join(",")]), "--every-group"]];

/**
 * The commands, in order, as { label, file, args, cwd? }. `rust`: a changed Rust file, or null. `cargo`: cargo runs.
 * `head` and `base`: full ids for the gate-changes check.
 */
export function premergePlan({ base, head, rust, cargo }) {
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const npx = process.platform === "win32" ? "npx.cmd" : "npx";
  /** @type {{ label: string, file: string, args: string[], cwd?: string, missing?: boolean }[]} */
  const steps = [
    { label: "Quick check against the base", file: process.execPath, args: ["scripts/quick-check.mjs", "--base", base] },
    { label: "Gate-change disclosure", file: process.execPath, args: ["scripts/gate-changes.mjs", "check", "--root", ".", "--base", base, "--head", head] },
    { label: "Build", file: npm, args: ["run", "build"] },
    { label: "Journeys · core", ...cmd(parallel("scripts/app-e2e.mjs", CORE_GROUPS)) },
    { label: "Contract suite (core lane)", file: npx, args: ["vitest", "run", "--config", "test/e2e/vitest.config.ts"] },
    { label: "Decide deck (core lane)", file: "node", args: ["scripts/decide-deck-e2e.mjs", "--journeys", "scripted", "--skip-build"] },
    { label: "Journeys · flows", ...cmd(parallel("scripts/flows-e2e.mjs", null)) },
    { label: "Journeys · roadmap", ...cmd(parallel("scripts/roadmap-e2e.mjs", null)) },
    { label: "Journeys · app (lead, maya, direct-chat)", ...cmd(parallel("scripts/app-e2e.mjs", APP_GROUPS)) },
    { label: "Wire budgets", file: npm, args: ["run", "test:perf:wire"] },
    { label: "Phone speed budget", file: process.execPath, args: ["scripts/speed-budget.mjs"] },
  ];
  if (rust !== null) steps.push({ ...rustFormat, missing: !cargo });
  return steps;
}
const cmd = ([file, args]) => ({ file, args });

/** Whether `git status --porcelain` shows changes. A node_modules symlink (dependencies shared from another
 * checkout) is not a change. */
export function dirtyTree(porcelain) {
  return porcelain.split("\n").some(line => line.trim() !== "" && line.slice(3) !== "node_modules");
}

function main() {
  const args = process.argv.slice(2);
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  process.chdir(root);
  const asked = args.includes("--base") ? args[args.indexOf("--base") + 1] ?? "" : null;
  const plan = args.includes("--plan");
  if (!plan) {
    // A node_modules symlink (dependencies shared from another checkout) is not a change.
    if (dirtyTree(git(root, "status", "--porcelain"))) {
      console.error("gate:premerge: commit or discard changes first");
      process.exit(1);
    }
  }
  let base;
  try { base = baseOf(root, asked); } catch (error) { console.error(`gate:premerge: ${error.message}`); process.exit(2); }
  const head = git(root, "rev-parse", "HEAD").trim();
  const changed = changedSince(root, base.sha);
  const rust = changed.find(file => RUST_FILES.some(pattern => pattern.test(file))) ?? null;
  const cargo = spawnSync("cargo", ["--version"], { stdio: "ignore" }).status === 0;
  const steps = premergePlan({ base: base.sha, head, rust, cargo });
  console.log(`gate:premerge against ${base.ref} (merge base ${base.sha.slice(0, 8)}), ${changed.length} changed file(s); ${steps.length} steps.`);
  if (plan) {
    for (const file of changed) console.log(`  changed: ${file}`);
    for (const step of steps) console.log(`  ${step.label}: ${[step.file === process.execPath ? "node" : step.file, ...step.args].join(" ")}${step.cwd ? ` (in ${step.cwd})` : ""}`);
    return;
  }
  const started = Date.now();
  for (const step of steps) {
    const shown = [step.file === process.execPath ? "node" : step.file, ...step.args].join(" ");
    if (step.missing) {
      console.error(`✗ ${step.label}: ${rust} changed, but cargo isn't installed, so rustfmt can't run here. Install Rust (tui/rust-toolchain.toml) or let CI's rust lane judge it.`);
      process.exit(1);
    }
    console.log(`\n▶ ${step.label}: ${shown}`);
    const at = Date.now();
    const ran = spawnSync(step.file, step.args, { stdio: "inherit", cwd: step.cwd === undefined ? root : join(root, step.cwd) });
    const seconds = ((Date.now() - at) / 1000).toFixed(1);
    if (ran.status !== 0) {
      console.error(`✗ ${step.label} failed (${ran.status ?? ran.signal}) after ${seconds}s`);
      process.exit(ran.status ?? 1);
    }
    console.log(`✓ ${step.label} passed in ${seconds}s`);
  }
  console.log(`\ngate:premerge passed in ${((Date.now() - started) / 1000).toFixed(1)}s`);
}

if (process.argv[1] !== undefined && existsSync(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
