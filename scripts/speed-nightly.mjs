#!/usr/bin/env node
/**
 * The nightly speed check: compare a branch against the latest release, but only on a quiet machine.
 *
 * node scripts/speed-nightly.mjs [--branch ios-polish] [--output <dir>] [--quiet-load 4] [--quiet-minutes 10]
 *   [--max-wait-hours 3] [--only …] [--profiles …] [--protocols …]
 *
 * Waits until the 1-minute load average has stayed under --quiet-load for --quiet-minutes (gives up after
 * --max-wait-hours and writes why), resolves the newest v* tag, builds it and origin/<branch> in two temporary
 * checkouts (node_modules linked from this checkout; dist only: build-dist + postbuild), runs speed-compare between
 * them, writes speed-compare.json and summary.txt to the output folder, and removes both checkouts whatever happens.
 * Exit 1 only for a measured regression.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const { values } = parseArgs({ options: {
  branch: { type: "string", default: "main" }, output: { type: "string" },
  "quiet-load": { type: "string", default: "4" }, "quiet-minutes": { type: "string", default: "10" }, "max-wait-hours": { type: "string", default: "3" },
  only: { type: "string" }, profiles: { type: "string" }, protocols: { type: "string" },
} });
const day = new Date().toISOString().slice(0, 10);
const out = values.output ?? join(repo, "evidence", "speed-nightly", day);
mkdirSync(out, { recursive: true });
const note = (text) => { writeFileSync(join(out, "summary.txt"), `${text}\n`); console.log(text); };
const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();

/** Resolves once the load has stayed under the limit for the whole window; null when the wait runs out. */
async function quietWindow(limit, minutes, maxHours, sampleMs = 30_000) {
  const deadline = Date.now() + maxHours * 3_600_000;
  let quietSince = null;
  while (Date.now() < deadline) {
    const load = loadavg()[0];
    quietSince = load < limit ? quietSince ?? Date.now() : null;
    if (quietSince !== null && Date.now() - quietSince >= minutes * 60_000) return load;
    await new Promise(resolve => setTimeout(resolve, sampleMs));
  }
  return null;
}

const limit = Number(values["quiet-load"]), minutes = Number(values["quiet-minutes"]), hours = Number(values["max-wait-hours"]);
console.log(`Waiting for ${minutes} quiet minutes (1-minute load under ${limit}), up to ${hours} h…`);
const settled = await quietWindow(limit, minutes, hours);
if (settled === null) {
  note(`Skipped ${day}: the machine never stayed under load ${limit} for ${minutes} minutes within ${hours} h (last load ${loadavg()[0].toFixed(1)}). No comparison was run.`);
  process.exit(0);
}

git("fetch", "-q", "--tags", "origin", values.branch);
const tag = git("tag", "-l", "v*", "--sort=-v:refname").split("\n")[0];
if (!tag) { note("No v* release tag to compare against."); process.exit(0); }
const root = mkdtempSync(join(tmpdir(), "speed-nightly-"));
const trees = { base: join(root, "base"), candidate: join(root, "candidate") };
let status = 0;
try {
  git("worktree", "add", "-q", "--detach", trees.base, tag);
  git("worktree", "add", "-q", "--detach", trees.candidate, `origin/${values.branch}`);
  for (const dir of Object.values(trees)) {
    if (!existsSync(join(dir, "node_modules"))) symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"));
    execFileSync(process.execPath, ["scripts/build-dist.mjs"], { cwd: dir, stdio: "ignore" });
    execFileSync(process.execPath, ["scripts/postbuild.mjs"], { cwd: dir, stdio: "ignore" });
  }
  const filters = ["only", "profiles", "protocols"].flatMap(key => values[key] ? [`--${key}`, values[key]] : []);
  try {
    execFileSync(process.execPath, [join(repo, "scripts/speed-compare.mjs"), "--base", trees.base, "--candidate", trees.candidate, "--output", out, ...filters],
      { cwd: repo, stdio: "inherit" });
  } catch (error) {
    status = typeof error?.status === "number" ? error.status : 2;
  }
  const result = JSON.parse(readFileSync(join(out, "speed-compare.json"), "utf8"));
  const slower = (result.rows ?? []).filter(row => row.verdict === "REGRESSION");
  const drift = result.calibration ? `${(100 * result.calibration.drift).toFixed(1)}% calibration drift` : "no calibration";
  const head = git("rev-parse", "--short", `origin/${values.branch}`);
  note(`${day}: ${values.branch} (${head}) against ${tag}: ${result.verdict}, ${drift}, load ${settled.toFixed(1)} at start.`
    + (slower.length ? ` Slower: ${slower.slice(0, 3).map(row => `${row.page} ${row.metric} ${row.profile}/${row.protocol} +${row.deltaMs.toFixed(0)} ms`).join("; ")}${slower.length > 3 ? ` and ${slower.length - 3} more` : ""}.` : "")
    + (result.error ? ` Error: ${result.error}` : ""));
} finally {
  for (const dir of Object.values(trees)) { try { git("worktree", "remove", "--force", dir); } catch { /* not created */ } }
  rmSync(root, { recursive: true, force: true });
  try { git("worktree", "prune"); } catch { /* nothing to prune */ }
}
process.exit(status === 1 ? 1 : 0);
