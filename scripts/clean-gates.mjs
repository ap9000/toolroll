#!/usr/bin/env node
/** The cleanliness ratchet (`npm run check:clean`): Oxlint findings by rule, Knip findings by kind, and the tests' type
 * errors and unused locals and parameters, each held to scripts/clean-baseline.json. A count above its baseline
 * fails; a count below it asks for the baseline to come down (`--update` writes the current counts), so the codebase
 * only ever gets cleaner. A rule or kind missing from the baseline has a baseline of zero.
 * node scripts/clean-gates.mjs [--update] */
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const baselinePath = join(root, "scripts", "clean-baseline.json");
const UNUSED_CODES = new Set(["6133", "6138", "6192", "6196", "6198", "6199", "6205"]);
const MAX_BUFFER = 256 * 1024 * 1024;
const KILL_GRACE_MS = 500;

export const DEFAULT_TIMEOUT_MS = 15 * 60_000;

/** @param {NodeJS.ProcessEnv} [env] */
export function resolveTimeoutMs(env = process.env) {
  const rawMs = env.TOOLROLL_CLEAN_GATES_TIMEOUT_MS ?? env.CLEAN_GATES_TIMEOUT_MS;
  if (rawMs !== undefined && rawMs !== "") {
    const parsed = Number(rawMs);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new Error(`TOOLROLL_CLEAN_GATES_TIMEOUT_MS must be a positive number of milliseconds (got ${JSON.stringify(rawMs)})`);
    }
    return parsed;
  }
  const rawMin = env.TOOLROLL_CLEAN_GATES_TIMEOUT_MIN ?? env.CLEAN_GATES_TIMEOUT_MIN;
  if (rawMin !== undefined && rawMin !== "") {
    const parsed = Number(rawMin);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new Error(`TOOLROLL_CLEAN_GATES_TIMEOUT_MIN must be a positive number of minutes (got ${JSON.stringify(rawMin)})`);
    }
    return Math.round(parsed * 60_000);
  }
  return DEFAULT_TIMEOUT_MS;
}

/** @param {number} timeoutMs */
function formatTimeoutMinutes(timeoutMs) {
  const mins = timeoutMs / 60_000;
  if (Number.isInteger(mins)) return String(mins);
  if (mins >= 1) return String(Number(mins.toFixed(2)));
  return String(Number(mins.toFixed(4)));
}

/** @param {number | undefined} pid @param {NodeJS.Signals} signal */
function killProcessGroup(pid, signal) {
  if (pid === undefined || pid <= 0) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === "ESRCH") return;
    }
  }
  try {
    process.kill(pid, signal);
  } catch { /* already gone */ }
}

/** @type {Set<number>} */
const activePids = new Set();

/**
 * Run one cleanliness tool in its own process group with a wall-clock timeout.
 * A tool's stdout is returned even on non-zero numeric exit codes (linters exit non-zero by design when findings exist).
 * On timeout, the entire child process group is killed and the promise rejects with `timed out after N min`.
 * @param {string} bin
 * @param {readonly string[]} args
 * @param {{ binDir?: string; cwd?: string; timeoutMs?: number; maxBuffer?: number; killGraceMs?: number; env?: NodeJS.ProcessEnv }} [options]
 * @returns {Promise<string>}
 */
export function runGateTool(bin, args, options = {}) {
  const binDir = options.binDir ?? join(root, "node_modules", ".bin");
  const cwd = options.cwd ?? root;
  const timeoutMs = options.timeoutMs ?? resolveTimeoutMs(options.env);
  const maxBuffer = options.maxBuffer ?? MAX_BUFFER;
  const killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
  const env = options.env ?? process.env;

  return new Promise((resolve, reject) => {
    const child = spawn(join(binDir, bin), [...args], {
      cwd,
      env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const pid = child.pid;
    if (pid !== undefined) activePids.add(pid);

    /** @type {Buffer[]} */
    const stdoutChunks = [];
    /** @type {Buffer[]} */
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let maxBufferExceeded = false;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let graceTimer;

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      if (pid !== undefined) activePids.delete(pid);
    };

    const terminateGroup = () => {
      killProcessGroup(pid, "SIGTERM");
      graceTimer = setTimeout(() => {
        killProcessGroup(pid, "SIGKILL");
      }, killGraceMs);
      graceTimer.unref?.();
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminateGroup();
    }, timeoutMs);
    timeoutTimer.unref?.();

    child.stdout.on("data", chunk => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxBuffer) {
        if (!maxBufferExceeded) {
          maxBufferExceeded = true;
          terminateGroup();
        }
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on("data", chunk => {
      stderrBytes += chunk.length;
      if (stderrBytes > maxBuffer) {
        if (!maxBufferExceeded) {
          maxBufferExceeded = true;
          terminateGroup();
        }
        return;
      }
      stderrChunks.push(chunk);
    });

    child.once("error", error => {
      if (settled) return;
      settled = true;
      cleanup();
      killProcessGroup(pid, "SIGKILL");
      reject(new Error(`${bin}: ${error.message}`));
    });

    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (timedOut) {
        // Ensure no grandchild survived after the direct child exited.
        killProcessGroup(pid, "SIGKILL");
        const tail = stderr.trim();
        reject(new Error(`${bin}: timed out after ${formatTimeoutMinutes(timeoutMs)} min${tail === "" ? "" : `\n${tail}`}`));
        return;
      }
      if (maxBufferExceeded) {
        killProcessGroup(pid, "SIGKILL");
        reject(new Error(`${bin}: stdout/stderr maxBuffer (${maxBuffer} bytes) exceeded`));
        return;
      }
      if (typeof code !== "number") {
        reject(new Error(`${bin}: terminated by signal ${signal ?? "unknown"}\n${stderr}`));
        return;
      }
      resolve(stdout);
    });
  });
}

/** @param {readonly string[]} keys */
const tally = keys => {
  /** @type {Record<string, number>} */
  const counts = {};
  for (const key of keys) counts[key] = (counts[key] ?? 0) + 1;
  return counts;
};
/** Each `file(line,col): error TSnnnn:` line's file and code.
 * @param {string} stdout */
const tscErrors = stdout => [...stdout.matchAll(/^(.+?)\(\d+,\d+\): error TS(\d+):/gm)].map(([, file, code]) => ({ file, code }));

/** A full TypeScript graph and Knip can each occupy gigabytes. Bound concurrent tools on both
 * hosted and local machines; never drop a command or change its timeout.
 * @param {number} [memory] @param {number} [cores] */
export function cleanGateWorkers(memory = process.availableMemory(), cores = availableParallelism()) {
  const fits = Number.isFinite(memory) && memory > 0 ? Math.floor(memory / (8 * 1024 ** 3)) : 1;
  return Math.max(1, Math.min(3, fits, Math.max(1, cores - 1)));
}

/** Preserve the command/result order and stop admitting later batches after a failure.
 * @template T, R
 * @param {readonly T[]} commands @param {(command: T) => Promise<R>} run @param {number} workers */
export async function runGateBatches(commands, run, workers) {
  if (!Number.isSafeInteger(workers) || workers < 1) throw Error("invalid clean gate worker count");
  /** @type {R[]} */
  const results = [];
  for (let at = 0; at < commands.length; at += workers) {
    results.push(...await Promise.all(commands.slice(at, at + workers).map(run)));
  }
  return results;
}

async function measure() {
  const { designFindings } = await import("./design-lint.mjs");
  const timeoutMs = resolveTimeoutMs();
  const run = (/** @type {string} */ bin, /** @type {readonly string[]} */ args) => runGateTool(bin, args, { timeoutMs });
  let results;
  try {
    /** @type {readonly [string, readonly string[]][]} */
    const commands = [
      ["oxlint", ["--format", "json"]],
      ["knip", ["--reporter", "json", "--no-progress"]],
      ["tsc", ["-p", "tsconfig.test.json"]],
      ["tsc", ["-p", "tsconfig.test.json", "--noUnusedLocals", "--noUnusedParameters"]],
      ["tsc", ["-p", "tsconfig.attacks.json"]],
    ];
    const workers = cleanGateWorkers();
    console.log("clean gates: " + workers + " concurrent tools (available memory and CPU)");
    results = await runGateBatches(commands, async ([bin, args]) => {
      const start = performance.now();
      try { return await run(bin, args); }
      finally { console.log("clean gates: " + [bin, ...args].join(" ") + " (" + ((performance.now() - start) / 1000).toFixed(1) + "s)"); }
    }, workers);
  } catch (error) {
    for (const pid of [...activePids]) killProcessGroup(pid, "SIGKILL");
    throw error;
  }
  const [oxlint, knip, tests, unusedTests, attacks] = results;
  const lint = JSON.parse(oxlint).diagnostics.map((/** @type {{ code?: string }} */ one) => one.code ?? "unused-disable-directive");
  const dead = JSON.parse(knip).issues.flatMap((/** @type {Record<string, unknown>} */ file) => Object.entries(file)
    .filter(([kind]) => kind !== "file" && kind !== "owners")
    .flatMap(([kind, found]) => Array.from({ length: Array.isArray(found) ? found.length : Object.keys(found ?? {}).length }, () => kind)));
  // The code's own unused locals and parameters are tsconfig.json errors (npm run typecheck); the tests' are counted.
  // The attack program also reaches the helpers and code it imports; those errors are counted where they belong.
  const outsideAttacks = (/** @type {{ file: string }} */ one) => !one.file.startsWith("test/attacks/");
  return { design: tally(designFindings().map(issue => issue.rule)), oxlint: tally(lint), knip: tally(dead), tsc: {
    "type errors in tests": tscErrors(tests).length,
    "unused locals and parameters in tests": tscErrors(unusedTests).filter(one => UNUSED_CODES.has(one.code) && outsideAttacks(one)).length,
    "type errors in attack tests": tscErrors(attacks).filter(one => !outsideAttacks(one)).length,
  } };
}

/** @param {Record<string, number>} counts */
const sorted = counts => Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0).sort(([a], [b]) => a.localeCompare(b)));

/** @param {Record<string, number>} counts @param {Record<string, number>} before */
export function countChanges(counts, before) {
  const changes = [];
  for (const key of new Set([...Object.keys(counts), ...Object.keys(before)])) {
    const was = before[key] ?? 0, is = counts[key] ?? 0;
    if (was !== is) changes.push({ key, was, is });
  }
  return changes;
}

const isMain = process.argv[1] !== undefined && resolvePath(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const now = await measure();
  const baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
  if (process.argv.includes("--update")) {
    for (const [rule, count] of Object.entries(now.design)) {
      if (count > (baseline.design?.[rule] ?? 0)) throw new Error("Fix new design findings before updating: " + rule);
    }
    writeFileSync(baselinePath, `${JSON.stringify(Object.fromEntries(Object.entries(now).map(([tool, counts]) => [tool, sorted(counts)])), null, 2)}\n`);
    console.log(`clean gates: wrote ${baselinePath}`);
    process.exit(0);
  }
  const rose = [], fell = [];
  for (const [tool, counts] of Object.entries(now)) {
    const before = baseline[tool] ?? {};
    for (const { key, was, is } of countChanges(counts, before)) {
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
}
