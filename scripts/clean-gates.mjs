#!/usr/bin/env node
/** The cleanliness ratchet (`npm run check:clean`): Oxlint findings by rule, Knip findings by kind, and the tests' type
 * errors and unused locals and parameters, each held to scripts/clean-baseline.json. A count above its baseline
 * fails; a count below it asks for the baseline to come down (`--update` writes the current counts), so the codebase
 * only ever gets cleaner. A rule or kind missing from the baseline has a baseline of zero.
 * node scripts/clean-gates.mjs [--update] */
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const baselinePath = join(root, "scripts", "clean-baseline.json");
const UNUSED_CODES = new Set(["6133", "6138", "6192", "6196", "6198", "6199", "6205"]);

/** A tool's stdout, whatever it exits with: a linter that finds something exits non-zero by design. */
const run = (bin, args) => new Promise((resolve, reject) => {
  execFile(join(root, "node_modules", ".bin", bin), args, { cwd: root, maxBuffer: 256 * 1024 * 1024 }, (error, stdout, stderr) => {
    if (error !== null && typeof error.code !== "number") reject(new Error(`${bin}: ${error.message}\n${stderr}`));
    else resolve(stdout);
  });
});
const tally = keys => {
  const counts = {};
  for (const key of keys) counts[key] = (counts[key] ?? 0) + 1;
  return counts;
};
/** Each `file(line,col): error TSnnnn:` line's file and code. */
const tscErrors = stdout => [...stdout.matchAll(/^(.+?)\(\d+,\d+\): error TS(\d+):/gm)].map(([, file, code]) => ({ file, code }));

async function measure() {
  const [oxlint, knip, tests, unusedTests, attacks] = await Promise.all([
    run("oxlint", ["--format", "json"]),
    run("knip", ["--reporter", "json", "--no-progress"]),
    run("tsc", ["-p", "tsconfig.test.json"]),
    run("tsc", ["-p", "tsconfig.test.json", "--noUnusedLocals", "--noUnusedParameters"]),
    run("tsc", ["-p", "tsconfig.attacks.json"]),
  ]);
  const lint = JSON.parse(oxlint).diagnostics.map(one => one.code ?? "unused-disable-directive");
  const dead = JSON.parse(knip).issues.flatMap(file => Object.entries(file)
    .filter(([kind]) => kind !== "file" && kind !== "owners")
    .flatMap(([kind, found]) => Array.from({ length: Array.isArray(found) ? found.length : Object.keys(found ?? {}).length }, () => kind)));
  // The code's own unused locals and parameters are tsconfig.json errors (npm run typecheck); the tests' are counted.
  // The attack program also reaches the helpers and code it imports; those errors are counted where they belong.
  const outsideAttacks = one => !one.file.startsWith("test/attacks/");
  return { oxlint: tally(lint), knip: tally(dead), tsc: {
    "type errors in tests": tscErrors(tests).length,
    "unused locals and parameters in tests": tscErrors(unusedTests).filter(one => UNUSED_CODES.has(one.code) && outsideAttacks(one)).length,
    "type errors in attack tests": tscErrors(attacks).filter(one => !outsideAttacks(one)).length,
  } };
}

const sorted = counts => Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0).sort(([a], [b]) => a.localeCompare(b)));
const now = await measure();
if (process.argv.includes("--update")) {
  writeFileSync(baselinePath, `${JSON.stringify(Object.fromEntries(Object.entries(now).map(([tool, counts]) => [tool, sorted(counts)])), null, 2)}\n`);
  console.log(`clean gates: wrote ${baselinePath}`);
  process.exit(0);
}
const baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
const rose = [], fell = [];
for (const [tool, counts] of Object.entries(now)) {
  const before = baseline[tool] ?? {};
  for (const key of new Set([...Object.keys(counts), ...Object.keys(before)])) {
    const was = before[key] ?? 0, is = counts[key] ?? 0;
    if (is > was) rose.push(`${tool} ${key}: ${was} -> ${is}`);
    else if (is < was) fell.push(`${tool} ${key}: ${was} -> ${is}`);
  }
}
for (const line of rose) console.error(`clean gates: rose  ${line}`);
for (const line of fell) console.log(`clean gates: fell  ${line}`);
if (fell.length > 0) console.log("clean gates: lower the baseline with `node scripts/clean-gates.mjs --update` and commit scripts/clean-baseline.json");
if (rose.length > 0) {
  console.error("clean gates: fix the new findings above (npx oxlint, npx knip, npm run typecheck); the baseline only comes down");
  process.exit(1);
}
console.log(`clean gates: ok (${rose.length + fell.length === 0 ? "at" : "below"} the baseline)`);
