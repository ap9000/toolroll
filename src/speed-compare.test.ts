import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { compare, filterOf, runComparison } from "../scripts/speed-compare.mjs";
import { judgeTimings } from "../scripts/speed-stats.mjs";

const sequence = (start: number, step = 1) => Array.from({ length: 10 }, (_, i) => start + step * i);

test("a 26 ms shift survives all 180 comparisons, but neither magnitude boundary flags", () => {
  const base = sequence(400);
  const same = { base, candidate: base };
  const { verdict, rows } = judgeTimings([
    { base, candidate: sequence(426) },
    { base, candidate: sequence(374) },
    { base, candidate: sequence(425) },
    { base: sequence(800, 0), candidate: sequence(840, 0) },
    ...Array(176).fill(same),
  ], true);
  expect(verdict).toBe("REGRESSION");
  expect(rows[0]).toMatchObject({ baseMs: 404.5, candidateMs: 430.5, deltaMs: 26, ci95Ms: [26, 26],
    p: 2 / 184756, holmP: 180 * (2 / 184756), verdict: "REGRESSION" });
  expect(rows[0].deltaPercent).toBeCloseTo(2600 / 404.5);
  expect(rows[1]).toMatchObject({ deltaMs: -26, verdict: "IMPROVED" });
  expect(rows.slice(2).every((row: { verdict: string }) => row.verdict === "SAME")).toBe(true);
});

test("noisy repeat paints stay SAME despite a large median gap", () => {
  const base = [180, 192, 200, 280, 210, 360, 188, 400, 300, 208];
  const candidate = [248, 192, 184, 216, 404, 196, 320, 240, 280, 370];
  const { rows: [row], verdict } = judgeTimings([{ base, candidate }], true);
  expect(row.deltaMs).toBe(35);
  expect(row.p).toBeGreaterThan(0.01);
  expect(row.ci95Ms[0]).toBeLessThan(0);
  expect(row.ci95Ms[1]).toBeGreaterThan(0);
  expect(verdict).toBe("SAME");
});

test("exact tied ranks and Holm step-down retain the strongest result and suppress a nominal hit", () => {
  // Counts checked by enumerating all C(20,10) assignments, including tied observations.
  const base = sequence(200, 10);
  const weak = { base, candidate: sequence(250, 10) };
  const strong = { base: sequence(260, 10), candidate: base };
  const flat = { base, candidate: base };
  const { verdict, rows } = judgeTimings([weak, flat, strong, flat, flat], true);
  expect(rows[0]).toMatchObject({ p: 580 / 184756, holmP: 4 * (580 / 184756), verdict: "SAME" });
  expect(rows[2]).toMatchObject({ p: 128 / 184756, holmP: 5 * (128 / 184756), verdict: "IMPROVED" });
  expect(verdict).toBe("IMPROVED");
  expect(() => judgeTimings([{ base: base.slice(1), candidate: base.slice(1) }], true)).toThrow(/ten/);
});

async function simulate(after: { browserBenchMs: number; nodeBenchMs: number }, filter: Record<string, string[]> = {}) {
  const events: string[] = [];
  const before = { browserBenchMs: 100, nodeBenchMs: 100 };
  const result = await compare({
    filter,
    tolerance: 0.2,
    calibrate: () => {
      const point = events.length ? after : before;
      events.push("calibrate");
      return point;
    },
    load: () => [events.length, 2, 3],
    open: (build: string, profile: string, protocol: string) => ({
      pages: new Map([["Task", `/t/${build}`], ["Work", "/"]]),
      newContext: () => ({ visits: 0, close() { expect(this.visits).toBe(2); } }),
      visit: (context: { visits: number }, page: string, path: string) => {
        expect(path).toBe(page === "Work" ? "/" : `/t/${build}`);
        if (context.visits++ === 0) events.push([profile, protocol, page, build].join(" "));
        const shift = build === "candidate" ? 30 : 0;
        return { http: protocol === "h1" ? "http/1.1" : "h2", paintMs: context.visits === 1 ? 400 : 200 + shift, interactiveMs: 500 - shift };
      },
    }),
  });
  return { result, events };
}

test("visits alternate within each page and use cold and repeat timings from separate builds", async () => {
  const { result, events } = await simulate({ browserBenchMs: 120, nodeBenchMs: 100 });
  const expected = ["calibrate"];
  for (const profile of ["slow", "recent"]) for (const protocol of ["h1", "h2"]) for (const page of ["Task", "Work"]) {
    for (let i = 0; i < 5; i++) for (const build of ["base", "candidate", "candidate", "base"]) {
      expected.push([profile, protocol, page, build].join(" "));
    }
  }
  expect(events).toEqual([...expected, "calibrate"]);
  expect(result.rows).toHaveLength(24);
  expect(result.rows.slice(0, 3)).toMatchObject([
    { metric: "firstPaint", deltaMs: 0, verdict: "SAME" },
    { metric: "firstInteractive", deltaMs: -30, verdict: "IMPROVED" },
    { metric: "repeatPaint", samples: { base: sequence(200, 0), candidate: sequence(230, 0) }, verdict: "REGRESSION" },
  ]);
  expect(result.verdict).toBe("REGRESSION");
});

test("a filtered run measures only the pages, profiles and protocols asked for, and says so", async () => {
  const { result, events } = await simulate({ browserBenchMs: 100, nodeBenchMs: 100 }, filterOf({ only: "Work", profiles: "slow", protocols: "h1" }));
  const visited = events.filter(one => one !== "calibrate");
  expect(new Set(visited.map(one => one.split(" ").slice(0, 3).join(" ")))).toEqual(new Set(["slow h1 Work"]));
  expect(result.rows).toHaveLength(3);
  expect(result.filter).toEqual({ only: ["Work"], profiles: ["slow"], protocols: ["h1"] });
  const whole = await simulate({ browserBenchMs: 100, nodeBenchMs: 100 });
  expect(whole.result.filter).toBeUndefined();
  expect(whole.result.rows).toHaveLength(24);
});

test("an unknown page, profile or protocol is refused rather than silently measuring nothing", async () => {
  await expect(simulate({ browserBenchMs: 100, nodeBenchMs: 100 }, filterOf({ only: "Nope" }))).rejects.toThrow(/No such page: Nope/);
  expect(() => filterOf({ profiles: "fast" })).toThrow(/Unknown profiles: fast/);
  expect(() => filterOf({ protocols: "h3" })).toThrow(/Unknown protocols: h3/);
  expect(filterOf({})).toEqual({});
});

test.each([[80, 100], [100, 125]])("browser or Node drift invalidates even clear changes (%i, %i)", async (browserBenchMs, nodeBenchMs) => {
  const { result } = await simulate({ browserBenchMs, nodeBenchMs });
  expect(result.calibration).toMatchObject({ drift: 0.25, stable: false, before: { loadAverage: [1, 2, 3] }, after: { loadAverage: [162, 2, 3] } });
  expect(result.verdict).toBe("INCONCLUSIVE");
  expect(result.rows.every((row: { verdict: string }) => row.verdict === "INCONCLUSIVE")).toBe(true);
});

test("a failed comparison replaces prior evidence and only a regression exits non-zero", async () => {
  const output = mkdtempSync(join(tmpdir(), "speed-report-"));
  const options = { base: ".", candidate: ".", output };
  const read = () => JSON.parse(readFileSync(join(output, "speed-compare.json"), "utf8"));
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const { result } = await simulate({ browserBenchMs: 100, nodeBenchMs: 100 });
    expect(await runComparison(options, async () => result)).toBe(1);
    expect(read()).toMatchObject(result);
    expect(await runComparison(options, async () => { throw new Error("visit failed"); })).toBe(0);
    expect(read()).toMatchObject({ verdict: "INCONCLUSIVE", rows: [], error: "visit failed" });
  } finally {
    log.mockRestore();
    error.mockRestore();
    rmSync(output, { recursive: true, force: true });
  }
});
