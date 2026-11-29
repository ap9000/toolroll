/**
 * Self-healing, item 6: a stuck worker never ends while a build it started still runs, and `up`'s watchdog never
 * restarts one that is waiting for that proof. Real processes: a build whose descendant escaped its process tree (a
 * double fork) and still holds the build's output, so the build is not closed after the hard stop.
 */
import { afterEach, describe, expect, test } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { liveProviderCount, run, terminateLiveProviders } from "./exec.js";
import { endAfterExitProof, watchdogVerdict } from "./shutdown-proof.js";

const until = async (fact: () => boolean): Promise<void> => {
  while (!fact()) await new Promise(resolve => setTimeout(resolve, 20)); // guard: bound poll interval; the wait is on the fact, the test timeout is the ceiling
};
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

let dir: string | null = null;
let escaped: number | null = null;
afterEach(() => {
  // The test's own escaped process, if a failure left it: this test started it.
  if (escaped !== null && alive(escaped)) process.kill(escaped, "SIGKILL");
  escaped = null;
  if (dir !== null) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

describe("ending a stuck worker", () => {
  test.skipIf(process.platform === "win32")("a build whose process survives the hard stop keeps the worker from ending until it has exited", async () => {
    dir = mkdtempSync(join(tmpdir(), "so-exit-proof-"));
    const pidFile = join(dir, "escaped.pid");
    const ready = join(dir, "ready");
    // The build: a middle process starts a detached grandchild that inherits the build's stdout and records its pid,
    // then exits, so the grandchild is no longer in the build's tree. The build itself waits.
    const grandchild = `const g=require("child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{detached:true,stdio:["ignore","inherit","ignore"]});require("fs").writeFileSync(${JSON.stringify(pidFile)},String(g.pid));g.unref();process.exit(0)`;
    const build = `const m=require("child_process").spawn(process.execPath,["-e",${JSON.stringify(grandchild)}],{stdio:["ignore","inherit","ignore"]});m.on("exit",()=>{require("fs").writeFileSync(${JSON.stringify(ready)},"1");setInterval(()=>{},1000)})`;
    const before = liveProviderCount();
    const running = run(process.execPath, ["-e", build], { processGroup: true, timeoutMs: 120_000 });
    await until(() => existsSync(ready) && existsSync(pidFile));
    escaped = Number(readFileSync(pidFile, "utf8"));
    expect(liveProviderCount()).toBe(before + 1);

    const said: string[] = [];
    const exits: number[] = [];
    let ended: "exited" | "no-exit" | null = null;
    const ending = endAfterExitProof({ hardStop: terminateLiveProviders, liveBuilds: () => liveProviderCount() - before, say: line => said.push(line), exit: code => exits.push(code), code: 1, pollMs: 20 })
      .then(outcome => { ended = outcome; });
    // The hard stop ended the build's own process, but its output is still held: no exit proof, so no exit.
    await until(() => said.some(line => line.includes("waiting for 1 build to confirm it stopped")));
    expect(alive(escaped)).toBe(true);
    expect(exits).toEqual([]);
    expect(ended).toBeNull();
    // While it waits, the watchdog leaves it alone: it is answering, and a restart would leave that process running.
    expect(watchdogVerdict({ silentMs: 5_000, silenceMs: 60_000, stoppingForMs: 10 * 60_000, graceMs: 30_000, deadlineMs: 60_000, liveBuilds: liveProviderCount() - before, paused: false })).toBe("wait");

    // The surviving process exits (here: the test that started it ends it): the proof holds, and only then it ends.
    process.kill(escaped, "SIGKILL");
    await ending;
    expect(ended).toBe("exited");
    expect(exits).toEqual([1]);
    expect(liveProviderCount()).toBe(before);
    await running;
  }, 60_000);

  test("a worker sharing up's process never ends it, even with the proof", async () => {
    const said: string[] = [];
    expect(await endAfterExitProof({ hardStop: () => {}, liveBuilds: () => 0, say: line => said.push(line), exit: undefined, code: 1 })).toBe("no-exit");
    expect(said).toEqual([]);
  });
});

describe("the watchdog's verdict", () => {
  const base = { silentMs: 1_000, silenceMs: 60_000, stoppingForMs: null, graceMs: 30_000, deadlineMs: 60_000, liveBuilds: 0, paused: false };
  test.each([
    ["answering, not stopping", {}, "fine"],
    ["silent for the whole window (a blocked event loop)", { silentMs: 60_000 }, "restart"],
    ["silent while an update or drain holds it", { silentMs: 60_000, paused: true }, "leave"],
    ["its stop overran with nothing left to prove stopped", { stoppingForMs: 3 * 60_000 }, "restart"],
    ["its stop overran while it still waits for a build to stop", { stoppingForMs: 3 * 60_000, liveBuilds: 1 }, "wait"],
    ["its stop overran during an update", { stoppingForMs: 3 * 60_000, paused: true }, "leave"],
    ["stopping, inside its grace and deadline", { stoppingForMs: 60_000 }, "fine"],
  ] as const)("%s", (_name, change, expected) => {
    expect(watchdogVerdict({ ...base, ...change })).toBe(expected);
  });
});
