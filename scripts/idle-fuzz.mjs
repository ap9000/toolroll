// Manual only, macOS. node scripts/idle-fuzz.mjs [--seconds 900] [--seed N [--case N]]
// Waiting counts toward the deadline. A replay waits for the same conditions.
import { execFile } from "node:child_process";
import { randomInt } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync, writeFileSync } from "node:fs";
import { setPriority } from "node:os";
import { join } from "node:path";
import { parseArgs, promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { assertIsolated } from "./isolated-env.mjs";

const execute = promisify(execFile);
export function eligible(hid, power) {
  const rows = hid.split("\n").filter(line => line.includes('"HIDIdleTime"'));
  const ns = rows.length === 1 && /^[|\s]*"HIDIdleTime"\s*=\s*(\d{1,19})\s*$/.exec(rows[0]);
  return Boolean(ns && BigInt(ns[1]) >= 300_000_000_000n && power.split("\n")[0].trim() === "Now drawing from 'AC Power'");
}

async function probeMac(checkedEnv, signal) {
  const read = async (bin, args) => {
    const { stdout } = await execute(bin, args, { env: checkedEnv(), signal, timeout: 200, killSignal: "SIGKILL" });
    return stdout;
  };
  return eligible(...await Promise.all([
    read("/usr/sbin/ioreg", ["-r", "-c", "IOHIDSystem", "-d", "1", "-l", "-w", "0"]),
    read("/usr/bin/pmset", ["-g", "batt"]),
  ]));
}

// Fixed slots across all runs, including concurrent ones. Exclusive creation
// never follows a link, overwrites an earlier finding or needs a cleanup pass.
export function saveCase(dir, finding) {
  if (realpathSync(dir) !== dir) throw new Error("Refusing a linked case directory");
  const data = JSON.stringify(finding) + "\n";
  if (Buffer.byteLength(data) > 4096) throw new Error("Case exceeds the 4 KiB budget");
  for (let i = 0; i < 16; i++) {
    const path = join(dir, `case-${i}.json`);
    try {
      writeFileSync(path, data, { flag: "wx", mode: 0o600 });
      return path;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
  throw new Error("64 KiB case budget full. Move saved cases out of evidence/idle-fuzz to continue.");
}

function directory(parent, name) {
  const path = join(parent, name);
  try { mkdirSync(path, { mode: 0o700 }); } catch (error) { if (error.code !== "EEXIST") throw error; }
  if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) throw new Error(`Expected a local directory at ${path}`);
  return path;
}

export async function run({ dir, seed, index, seconds, signal }, sample) {
  const home = mkdtempSync(join(dir, "empty-"));
  // No tools on PATH. The two read-only system probes use absolute paths.
  const env = { HOME: home, PATH: home, TMPDIR: home, XDG_CONFIG_HOME: home, LC_ALL: "C" };
  const checkedEnv = () => { assertIsolated(env, { root: home }); return env; };
  const controller = new AbortController();
  const progress = new Uint32Array(new SharedArrayBuffer(8));
  const count = () => Atomics.load(progress, 0);
  let worker, poll, deadline, interrupt, stopped = false, failures = 0;
  try {
    return await new Promise((resolve, reject) => {
      const stop = reason => resolve({ reason, count: count(), failures });
      interrupt = () => stop("interrupted");
      signal?.addEventListener("abort", interrupt, { once: true });
      if (signal?.aborted) return interrupt();
      deadline = setTimeout(() => stop("budget"), seconds * 1000);
      async function check() {
        const start = performance.now();
        const ready = sample ? await sample(count()) : await probeMac(checkedEnv, controller.signal);
        if (stopped) return;
        if (ready) {
          // A stale reading must expire even if the monitor stalls.
          Atomics.store(progress, 1, Math.floor(start + 700));
          if (!worker) {
            worker = new Worker(new URL("./idle-fuzz-cases.mjs", import.meta.url), {
              env: checkedEnv(), execArgv: ["--experimental-vm-modules", "--disable-warning=ExperimentalWarning"],
              workerData: { seed, index, progress },
            });
            worker.on("message", finding => {
              if (stopped) return;
              failures++;
              const replay = `node scripts/idle-fuzz.mjs --seed ${seed} --case ${finding.index}`;
              try {
                const file = saveCase(dir, { seed, ...finding, replay });
                console.error(`${finding.target} failed. Saved ${file}\n${replay}`);
              } catch (error) {
                reject(new Error(`${error.message}\n${replay}`));
              }
            });
            worker.once("error", reject);
            worker.once("exit", code => {
              if (code !== 0) reject(new Error(`Fuzz worker exited with code ${code}`));
              else if (index !== undefined && count() === 1) stop("replay");
              else if (failures > 0) stop("failures");
              else reject(new Error("Idle reading expired. Run again when the Mac is idle."));
            });
          }
        } else if (worker) return stop("activity");
        poll = setTimeout(monitor, worker ? 200 : 3000);
      }
      function monitor() { check().catch(reject); }
      monitor();
    });
  } finally {
    stopped = true;
    signal?.removeEventListener("abort", interrupt);
    clearTimeout(poll);
    clearTimeout(deadline);
    controller.abort();
    if (worker) await worker.terminate();
    rmdirSync(home);
  }
}

function number(text, max) {
  if (!/^\d+$/.test(text) || Number(text) > max) throw new Error(`Expected a whole number from 0 to ${max}`);
  return Number(text);
}

async function main() {
  const { values } = parseArgs({ options: {
    seed: { type: "string" }, case: { type: "string" }, seconds: { type: "string", default: "900" }, help: { type: "boolean" },
  } });
  if (values.help) return console.log("node scripts/idle-fuzz.mjs [--seconds 900] [--seed N [--case N]]\nWait for AC power and five idle minutes. Save up to 64 KiB in evidence/idle-fuzz.");
  if (process.platform !== "darwin") throw new Error("Idle fuzzing requires macOS.");
  const seconds = number(values.seconds, 86400);
  if (seconds === 0) throw new Error("Use at least one second.");
  const seed = values.seed === undefined ? randomInt(2 ** 32) : number(values.seed, 0xffffffff);
  const index = values.case === undefined ? undefined : number(values.case, 0xffffffff);
  if (index !== undefined && values.seed === undefined) throw new Error("Replay needs --seed and --case.");
  try { setPriority(19); } catch (error) {
    throw new Error(`Cannot lower CPU priority (${error.code}). No cases ran.`);
  }
  const dir = directory(directory(realpathSync(new URL("../", import.meta.url)), "evidence"), "idle-fuzz");
  console.log(`Seed ${seed}. Waiting for AC power and five idle minutes. Limit ${seconds}s.`);
  const controller = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, () => controller.abort());
  const { reason, count, failures } = await run({ dir, seconds, seed, index, signal: controller.signal });
  const outcome = { activity: "Idle or AC power no longer confirmed", budget: "Time limit reached", replay: "Replay finished", failures: "Stopped after failures", interrupted: "Interrupted" };
  console.log(`${outcome[reason]}. Ran ${count} cases with ${failures} failures.`);
  if (failures || (index !== undefined && count === 0)) process.exitCode = 1;
}

if (import.meta.main) main().catch(error => { console.error(error.message); process.exitCode = 1; });
