/**
 * Native containment on Windows (plan acceptance 2): the Job Object helper
 * creates the target suspended, assigns it to a kill-on-close / no-breakaway
 * job, resumes it, and reports the job empty only after every member is
 * gone — so a detached grandchild dies with its root's natural exit and
 * with an exact-run stop, and the object's emptiness is the helper's word,
 * not a transport exit. Runs on win32 only; with
 * SO_EXPECT_NATIVE_CONTAINMENT=1 an unavailable backend fails instead of
 * skipping (the CI windows job sets it).
 */

import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { containerEmptiness } from "./container-state.js";
import { join, resolve } from "node:path";
import { effectiveContainment, pinContainment, probeContainmentCapability, resetContainmentForTests } from "./containment.js";
import { run, runStreamJsonl, terminateOwnedProcesses } from "./exec.js";

const capability = process.platform === "win32" ? probeContainmentCapability() : null;
const native = capability !== null && capability.available;
const expected = process.env["SO_EXPECT_NATIVE_CONTAINMENT"] === "1";
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function waitFor(predicate: () => boolean, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (predicate()) return true; await sleep(50); }
  return predicate();
}

/**
 * A root that spawns a detached grandchild writing a tick file forever, records both pids, then exits or lingers.
 * A tick that can't be written (a scanner briefly holding the file) is skipped: it must not end the grandchild,
 * or a sibling that should keep running stops on its own.
 */
const ESCAPING_ROOT = `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const dir = process.env.SO_DIR;
const child = spawn(process.execPath, ["-e", "setInterval(() => { try { require('node:fs').appendFileSync(process.env.SO_DIR + '/ticks.log', 'tick\\\\n'); } catch {} }, 20)"], { stdio: "ignore", detached: true, windowsHide: true, env: process.env });
child.unref();
writeFileSync(dir + "/pids.json", JSON.stringify({ root: process.pid, escaped: child.pid }));
if (process.env.SO_MODE === "exit") { setTimeout(() => process.exit(0), 300); }
else if (process.env.SO_MODE === "crash") { setTimeout(() => process.exit(0xC0000005 | 0), 300); }
else { setInterval(() => {}, 1000); }
`;

describe("native containment (Windows Job Object)", { timeout: 40_000 }, () => {
  test("the facility is reported truthfully — and expected where CI runs Windows", () => {
    if (capability === null) console.log(`native containment (job object): not win32 (${process.platform}) — skipped here`);
    else console.log(`native containment (job object): ${capability.available ? "available" : "unavailable"} — ${capability.detail}`);
    if (expected && process.platform === "win32") expect(native, capability?.detail ?? "").toBe(true);
  });

  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "so-native-win-"));
    writeFileSync(join(dir, "root.mjs"), ESCAPING_ROOT);
    if (native && capability !== null) pinContainment(effectiveContainment("required", capability));
  });
  afterEach(() => { resetContainmentForTests(); rmSync(dir, { recursive: true, force: true }); });

  /** Whether a running ticker writes again: the file's length, read through the file, grows within the deadline. */
  const grows = async (file: string, ms = 10_000): Promise<boolean> => {
    const length = (): number | null => { try { return readFileSync(file).length; } catch { return null; } };
    let before: number | null = null;
    return waitFor(() => { const now = length(); if (now === null) return false; if (before === null) { before = now; return false; } return now > before; }, ms);
  };

  const stableAfterSettlement = async (file: string): Promise<boolean> => {
    const before = existsSync(file) ? statSync(file).size : 0;
    await sleep(500);
    const after = existsSync(file) ? statSync(file).size : 0;
    return before === after;
  };

  test.skipIf(!native)("c2: a detached grandchild dies with the root's natural exit; the job is reported empty; no writes after settlement", async () => {
    let id = "";
    const pending = run(process.execPath, [join(dir, "root.mjs")], { processGroup: true, timeoutMs: 30_000, env: { SO_DIR: dir, SO_MODE: "exit" }, onContainer: info => { id = info.id; } });
    // Admission already has a 15-second deadline in the Job Object transport.
    // Race its actual result against target startup, so a refused helper is
    // reported (and reaped) instead of hidden by an unrelated file timeout.
    const pidsFile = join(dir, "pids.json");
    while (!existsSync(pidsFile)) {
      const outcome = await Promise.race([pending, sleep(50).then(() => null)]);
      if (outcome !== null) {
        expect(existsSync(pidsFile), `Target never started; helper result: ${JSON.stringify(outcome)}`).toBe(true);
        break;
      }
    }
    // Bound target-to-settlement separately from cold PowerShell/Add-Type.
    const targetStarted = Date.now();
    const result = await pending;
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(Date.now() - targetStarted).toBeLessThan(6_000);
    expect(result.containment).toEqual({ backend: "job-object", id, empty: true });
    const pids = JSON.parse(readFileSync(pidsFile, "utf8")) as { root: number; escaped: number };
    expect(await waitFor(() => !alive(pids.escaped), 5_000)).toBe(true);
    expect(await stableAfterSettlement(join(dir, "ticks.log"))).toBe(true);
  });

  test.skipIf(!native)("a program that crashes gives its exit code, and what it left behind is still ended and proven gone", async () => {
    const result = await run(process.execPath, [join(dir, "root.mjs")], { processGroup: true, timeoutMs: 30_000, env: { SO_DIR: dir, SO_MODE: "crash" } });
    // 0xC0000005, an access violation: past what a signed 32-bit number holds.
    expect(result.code).toBe(0xC0000005);
    expect(result.timedOut).toBe(false);
    expect(result.containment).toMatchObject({ backend: "job-object", empty: true });
    const pids = JSON.parse(readFileSync(join(dir, "pids.json"), "utf8")) as { root: number; escaped: number };
    expect(await waitFor(() => !alive(pids.escaped), 5_000)).toBe(true);
  });

  test.skipIf(!native)("c2: an exact-run stop terminates the whole job while an independent sibling keeps running", async () => {
    const { mkdirSync } = await import("node:fs");
    const a = join(dir, "a"); const b = join(dir, "b");
    mkdirSync(a); mkdirSync(b);
    const runA = run(process.execPath, [join(dir, "root.mjs")], { processGroup: true, owner: "run:A", timeoutMs: 30_000, env: { SO_DIR: a, SO_MODE: "linger" } });
    const runB = run(process.execPath, [join(dir, "root.mjs")], { processGroup: true, owner: "run:B", timeoutMs: 30_000, env: { SO_DIR: b, SO_MODE: "linger" } });
    expect(await waitFor(() => existsSync(join(a, "pids.json")) && existsSync(join(b, "pids.json")) && existsSync(join(a, "ticks.log")) && existsSync(join(b, "ticks.log")), 30_000)).toBe(true);
    const pidsA = JSON.parse(readFileSync(join(a, "pids.json"), "utf8")) as { root: number; escaped: number };
    const pidsB = JSON.parse(readFileSync(join(b, "pids.json"), "utf8")) as { root: number; escaped: number };
    expect(terminateOwnedProcesses("run:A")).toBe(1);
    const stopped = await runA;
    expect(stopped.timedOut).toBe(false);
    expect(stopped.containment).toMatchObject({ backend: "job-object", empty: true });
    expect(await waitFor(() => !alive(pidsA.root) && !alive(pidsA.escaped), 5_000)).toBe(true);
    expect(await stableAfterSettlement(join(a, "ticks.log"))).toBe(true);
    // The sibling still writes after A has settled: wait for its next tick, not a fixed window a loaded runner can miss.
    expect(await grows(join(b, "ticks.log"))).toBe(true);
    expect(alive(pidsB.root)).toBe(true);
    expect(alive(pidsB.escaped)).toBe(true);
    expect(terminateOwnedProcesses("run:B")).toBe(1);
    const stoppedB = await runB;
    expect(stoppedB.timedOut).toBe(false);
    expect(stoppedB.containment).toMatchObject({ empty: true });
    expect(await waitFor(() => !alive(pidsB.escaped), 5_000)).toBe(true);
  });

  test.skipIf(!native)("c1: argv, environment and cwd reach the target verbatim through the helper", async () => {
    const script = join(dir, "echo.mjs");
    writeFileSync(script, `import {writeFileSync} from "node:fs"; let input=""; process.stdin.setEncoding("utf8"); process.stdin.on("data",chunk=>input+=chunk); process.stdin.on("end",()=>{writeFileSync("echo.json",JSON.stringify({ argv: process.argv.slice(2), env: process.env.SO_PROBE, cwd: process.cwd(), input })); console.log(JSON.stringify({type:"thread.started",thread_id:"native-fixture"})); console.log(JSON.stringify({type:"turn.completed",usage:{input_tokens:0,output_tokens:0}}));});`);
    const args = ["--flag", "a value with spaces", 'quotes "inside"', "trailing\\", "", "%PATH%", "unicode ✓"];
    // This is the transport that supports prompt stdin; buffered run() has
    // always used ignored stdin and is covered by the lifecycle tests above.
    const result = await runStreamJsonl(process.execPath, [script, ...args], { processGroup: true, cwd: dir, timeoutMs: 30_000, stdin: "prompt\nsecond line\n", env: { SO_PROBE: "probe-value" } });
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, "echo.json"), "utf8"))).toEqual({ argv: args, env: "probe-value", cwd: dir, input: "prompt\nsecond line\n" });
  });
  test.skipIf(!native)("worker death closes its job and a new controller can prove it empty", async () => {
    const worker = join(dir, "worker.mjs"), note = join(dir, "object.json");
    writeFileSync(worker, `
      import {writeFileSync} from 'node:fs';
      const {pinContainment,effectiveContainment,probeContainmentCapability}=await import(${JSON.stringify(pathToFileURL(resolve("dist/containment.js")).href)});
      const {run}=await import(${JSON.stringify(pathToFileURL(resolve("dist/exec.js")).href)});
      pinContainment(effectiveContainment('required',probeContainmentCapability()));
      void run(process.execPath,[${JSON.stringify(join(dir, "root.mjs"))}],{processGroup:true,env:{SO_DIR:${JSON.stringify(dir)},SO_MODE:'linger'},onContainer:info=>writeFileSync(${JSON.stringify(note)},JSON.stringify(info))});
    `);
    const child = spawn(process.execPath, [worker], { stdio: "ignore" });
    try {
      expect(await waitFor(() => existsSync(join(dir, "pids.json")) && existsSync(join(dir, "ticks.log")), 15_000)).toBe(true);
      const info = JSON.parse(readFileSync(note, "utf8"));
      const pids = JSON.parse(readFileSync(join(dir, "pids.json"), "utf8"));
      expect(containerEmptiness(info.backend, info.id, process.platform, info.identity)).toBe("populated");
      const exited = new Promise(done => child.once("exit", done)); child.kill("SIGKILL"); await exited;
      expect(await waitFor(() => !alive(pids.root) && !alive(pids.escaped), 10_000)).toBe(true);
      expect(containerEmptiness(info.backend, info.id, process.platform, info.identity)).toBe("empty");
      expect(await stableAfterSettlement(join(dir, "ticks.log"))).toBe(true);
    } finally { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }
  });

});
