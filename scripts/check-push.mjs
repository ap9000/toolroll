/** npm run check:push [-- --plan] [-- --base <ref>]. Compare the whole working tree with the fork. */
import { runLogged } from "./check-part.mjs";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { checkoutGitSync } from "../src/teardown-git.ts";
import { buildIsStale, hostEngineIsFresh } from "../test/ensure-build.ts";
import { inventory } from "./ci-shards.mjs";
import { affectedLines } from "./journey-words.mjs";
import { lex } from "./guard-checks.mjs";
import { typeArgs } from "./local-types.mjs";
import { quickPlan } from "./quick-check.mjs";
import { commitNote } from "./ready-commit.mjs";
import { proofNote } from "./ready-proof.mjs";

// Look for tree walkers and Git file listings, including scans in the attack suite.
// A directory read alone often just inspects a temporary fixture.
function scansRepo(text) {
  if (/\b(?:globSync|glob|inventory|laneFiles|readDirectory)\s*\(|["']ls-(?:files|tree)["']|git ls-files\b/.test(text)) return true;
  const tree = /["'`](?:\.\/)?(?:src|scripts|ios|mac|swift|dist|test|\.github|docs|tui|design)(?:\/|["'`])|import\.meta\.|process\.cwd\(\)|\b(?:REPO|ROOT|SRC)\b/;
  return /\b(?:readdir|opendir)(?:Sync)?\b/.test(text) && tree.test(text);
}

const words = /[a-zA-Z_$][\w$]*/g;
const syntax = /^(?:import|export|const|function|let|var|if|else|return|for|while|from|of|in|as|throw|new|true|false|null|undefined|async|await|class|type|interface|default|case|switch|break|continue|try|catch|finally|typeof|void|number|string|boolean)$/;

function sourceWords(text) {
  const { tokens } = lex(text);
  return tokens.flatMap(({ kind, value }, i) => {
    if (kind === "code" && syntax.test(value)) return [];
    // Regex patterns and module paths are neither identifiers nor status labels.
    if (kind === "string" && (value.startsWith("/") || tokens[i - 1]?.value === "from")) return [];
    return value.match(words) ?? [];
  });
}

// Trim unchanged words at both ends of each replacement. Count both spellings,
// including swaps that leave the frequency of each word unchanged.
function changedWords(patch) {
  const changed = new Set();
  for (const hunk of patch.split(/^@@ .*@@.*$/m).slice(1)) {
    const lines = hunk.split("\n");
    const side = sign => sourceWords(lines.filter(line => line.startsWith(sign) && !line.startsWith(sign.repeat(3) + " "))
      .map(line => line.slice(1)).join("\n"));
    const before = side("-"), after = side("+");
    let start = 0;
    while (start < before.length && before[start] === after[start]) start++;
    while (Math.min(before.length, after.length) > start && before.at(-1) === after.at(-1)) {
      before.pop();
      after.pop();
    }
    for (const list of [before, after]) for (const name of list.slice(start)) changed.add(name);
  }
  return changed;
}

const COMMON_WORD_TESTS = 15;

/** `git` can be replaced: the reader here needs a built engine, and `npm run ready` plans before it builds. */
export function pushPlan(root, ref = "", git = (...args) => checkoutGitSync(root, args, { maxBuffer: 64 * 1024 * 1024 })) {
  const target = ref || (git("for-each-ref", "--format=%(refname)", "refs/remotes/origin/main").trim() || "main");
  const commit = git("rev-parse", "--verify", "--end-of-options", target + "^{commit}").trim();
  const base = git("merge-base", commit, "HEAD").trim();
  const diff = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=all"];
  const paths = git(...diff, "--name-only", "-z", base, "--").split("\0").filter(Boolean);
  const untracked = git("ls-files", "-z", "--others", "--exclude-standard").split("\0").filter(Boolean);
  const source = file => /\.(?:[cm]?[jt]sx?|swift|rs)$/.test(file) && !/\.test\./.test(file);
  const tracked = paths.filter(source);
  const names = changedWords(tracked.length ? git("--literal-pathspecs", ...diff, "-U0", base, "--", ...tracked) : "");
  for (const file of untracked.filter(source)) {
    const path = join(root, file);
    if (!lstatSync(path).isFile()) throw Error(`Cannot inspect ${file}`);
    for (const name of sourceWords(readFileSync(path, "utf8"))) names.add(name);
  }
  const changed = [...paths, ...untracked];
  const named = new Set(quickPlan(changed, folder => readdirSync(join(root, folder))).tests);
  const files = inventory(root).map(file => {
    const text = readFileSync(join(root, file), "utf8");
    return { file, text, found: new Set((text.match(words) ?? []).filter(word => names.has(word))) };
  });
  // A word many tests use says nothing about which of them a change concerns.
  const uses = new Map();
  for (const { found } of files) for (const word of found) uses.set(word, (uses.get(word) ?? 0) + 1);
  const scans = files.filter(({ text }) => scansRepo(text)).map(({ file }) => file);
  const tests = files.filter(({ file, found }) => scans.includes(file) || named.has(file) || changed.includes(file)
    || [...found].some(word => uses.get(word) <= COMMON_WORD_TESTS)).map(({ file }) => file);
  return { base, scans, tests, ios: changed.some(file => /^(?:(?:ios|swift)\/|\.github\/workflows\/ios|THIRD_PARTY_NOTICES\.md$)/.test(file)) };
}

// Stream command output to separate logs. Wait for every exit, including launch failures.
export async function runParts(dir, parts, print = console.log) {
  const results = await Promise.all(parts.map(async ([label, command, ...args]) => {
    const log = join(dir, label + ".log");
    const start = performance.now();
    let failure;
    try { failure = await runLogged(log, command, args); }
    catch (error) { failure = error.message; }
    const seconds = ((performance.now() - start) / 1000).toFixed(1);
    print(`${failure ? "FAIL" : "PASS"} ${label} (${seconds}s)${failure ? ` ${failure} — ${log}` : ""}`);
    return !failure;
  }));
  return results.every(Boolean);
}

async function main(args) {
  const root = process.cwd(), planOnly = args.includes("--plan");
  const ref = args.includes("--base") ? args[args.indexOf("--base") + 1] : "";
  if (ref === undefined) throw Error("--base needs a ref");
  // An inherited CI lane must not filter the selection or turn a budget check into an update.
  delete process.env.TOOLROLL_TEST_LANE;
  delete process.env.WIRE_WRITE_CEILINGS;
  const dir = mkdtempSync(join(tmpdir(), "check-push-"));
  const checks = [
    ["types", "tsc", ...typeArgs("app")],
    ["browser", "tsc", ...typeArgs("browser")],
    ["test-types", "tsc", ...typeArgs("test")],
    ["clean", "npm", "run", "check:clean"],
  ];
  // Both Vitest configs share dist, and the Git reader needs the native engine.
  const independent = planOnly ? Promise.resolve(true) : runParts(dir, checks);
  if (!planOnly && (buildIsStale(root) || !hostEngineIsFresh(root))
    && !await runParts(dir, [["build", "npm", "run", "build"]])) {
    await independent;
    return false;
  }
  const { base, scans, tests, ios } = pushPlan(root, ref);
  const parts = [["wire", "npm", "run", "test:perf:wire"],
    ["speed", "node", "scripts/speed-budget.mjs", "--sizes-only", "--output", join(dir, "speed")]];
  if (tests.length) parts.push(["tests", "vitest", "run", "--maxWorkers=4", ...tests]);
  const builds = ios ? ["debug", "release", "device"].map(mode => [mode, "bash", "ios/scripts/build-ci.sh", mode, join(dir, "dd")]) : [];
  if (planOnly) {
    console.log(`Merge base ${base}\nRepository scans (${scans.length})\n${scans.join("\n")}`);
    for (const [label, ...command] of [...checks, ...parts, ...builds]) console.log(label, command.join(" "));
    rmSync(dir, { recursive: true });
    return true;
  }
  const parallel = runParts(dir, parts);
  let ok = true;
  for (const build of builds) if (!await runParts(dir, [build])) ok = false;
  rmSync(join(dir, "dd"), { recursive: true, force: true });
  if (ios) console.log(affectedLines(root, base).join("\n"));
  const [tested, checked] = await Promise.all([parallel, independent]);
  if (tested && checked && ok) rmSync(dir, { recursive: true });
  return tested && checked && ok;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (!await main(process.argv.slice(2))) process.exitCode = 1;
    // Said last so it isn't lost, and only as a warning: these checks pass or fail on their own.
    if (!process.argv.includes("--plan")) {
      console.log(proofNote(process.cwd()).join("\n"));
      // The proof is about the code. The commit's own message can still fail GitHub.
      const [first, ...more] = commitNote(process.cwd(), { sha: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim() });
      console.log([first, ...more].join("\n"));
      if (!first.startsWith("OK")) process.exitCode = 1;
    }
  }
  catch (error) { console.error("FAIL check:push", error.message); process.exitCode = 1; }
}
