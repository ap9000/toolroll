import { describe, expect, test } from "vitest";
import { runStreamJsonl } from "./exec.js";
import { cpuUnder, usedProcessor } from "./quiet-check.js";

describe("a quiet agent is stuck only when nothing it runs is working", () => {
  test("counts the agent, what it started and its group, and nothing else on the computer", () => {
    const table = [" 10 1 10 0:01.50", " 11 10 10 1:02.00", " 12 11 12 01:00:00", " 13 1 10 1-00:00:01", " 99 1 99 5:00.00", "junk"].join("\n");
    expect([...cpuUnder(table, 10)]).toEqual([[10, 1_500], [11, 62_000], [12, 3_600_000], [13, 86_401_000]]);
  });

  test("waiting for a provider isn't work; a test run is, also when its processes come and go", () => {
    const agent = (cpu: number, ...others: [number, number][]) => new Map([[10, cpu], ...others]);
    expect(usedProcessor([agent(60_000), agent(60_030), agent(60_070)], 60_000)).toBe(false);
    expect(usedProcessor([agent(60_000), agent(61_500), agent(63_000)], 60_000)).toBe(true);
    // A compiler seen once, gone by the last look, took its processor time with it.
    expect(usedProcessor([agent(60_000), agent(60_000, [12, 10]), agent(60_000)], 60_000)).toBe(true);
    expect(usedProcessor([agent(60_000, [11, 500_000]), agent(60_010)], 60_000)).toBe(true);
  });

  // Linux counts processor time in whole seconds, too coarse for a short test.
  test.runIf(process.platform === "darwin")("a silent busy process finishes; a silent idle one is stopped", async () => {
    const run = (script: string) => runStreamJsonl(process.execPath, ["-e", script], { idleTimeoutMs: 400, processGroup: true });
    const [busy, idle] = await Promise.all([run("const end = Date.now() + 2500; while (Date.now() < end);"), run("setInterval(() => {}, 1000)")]);
    expect({ code: busy.code, timedOut: busy.timedOut }).toEqual({ code: 0, timedOut: false });
    expect(idle.timedOut).toBe(true);
  }, 20_000);
});
