import { mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { hooked, SIZES } from "../test/pre-push-fixture.js";
import { expect, test } from "vitest";

test("a build gets every generated design file of the pushed commit, Swift and Rust included", () => {
  const { dir, beside, commit, ask } = hooked();
  writeFileSync(join(dir, "cargo"), "#!/bin/sh\n", { mode: 0o755 });
  commit(Object.fromEntries(["design/token", "src/design/token", "swift/ToolrollShared/Sources/ToolrollSharedUI/token", "tui/crates/toolroll-tui/src/theme_defaults.rs"].map(path => [path, "two"])), "Change design");
  expect(ask("https://example.com/project.git", ["env", `PATH=${dir}:${process.env["PATH"]}`, join(beside, "pre-push")]))
    .toMatchObject({ status: 0, stdout: expect.stringContaining("PASS Page sizes") });
});

test("a build cannot edit the page judge or excuse its own failure", () => {
  const { commit, ask } = hooked();
  const run = () => ask("https://example.com/project.git");
  commit({ "src/browser/page.ts": "export const n = 'split';", "scripts/browser-build.mjs": SIZES(8) + 'writeFileSync("scripts/speed-budget.mjs", "process.exit(0)");' }, "Change build");
  expect.soft(run()).toMatchObject({ status: 1, stderr: expect.stringContaining("8 critical requests") });
  commit({ "scripts/browser-build.mjs": 'throw Error("Needs Playwright");' }, "Broken build");
  expect(run()).toMatchObject({ status: 1, stdout: expect.stringContaining("FAIL Page sizes") });
});

test("without a browser the page sizes are left to GitHub, and never remembered as passed", () => {
  const { ask } = hooked(), address = "https://example.com/project.git", hook = ".git/hooks/pre-push";
  expect(ask(address, ["env", "NO_BROWSER=1", hook])).toMatchObject({ status: 0, stdout: expect.stringContaining("SKIP Page sizes. They need Playwright's Chromium") });
  expect(ask(address)).toMatchObject({ status: 0, stdout: expect.stringContaining("PASS Page sizes") });
});

test("a pushed build runs in a private folder of the person's own, with no Rust settings above it", () => {
  const { commit, ask, home } = hooked(), address = "https://example.com/project.git", builds = join(home, ".toolroll/push-builds");
  commit({ "src/browser/page.ts": "export const n = 2;\n", "scripts/browser-build.mjs": SIZES(6) + 'writeFileSync(process.env.WIRE_RAN + "-cwd", process.cwd());' }, "Say where it builds");
  const first = ask(address);
  expect(first).toMatchObject({ status: 0, stdout: expect.stringContaining("PASS Page sizes") });
  expect(dirname(readFileSync(join(dirname(home), "wire-ran-cwd"), "utf8"))).toBe(realpathSync(builds));
  expect(statSync(builds).mode & 0o777).toBe(0o700);
  expect(readdirSync(builds)).toEqual([]);
  mkdirSync(join(builds, ".cargo"));
  writeFileSync(join(builds, ".cargo/config.toml"), "[build]\n");
  commit({ "src/browser/page.ts": "export const n = 3;\n" }, "Another page");
  expect(ask(address)).toMatchObject({ status: 1, stderr: expect.stringContaining(".cargo/config.toml would change how Rust builds here.") });
});

test("the page budgets run again only when a file they read has changed", () => {
  const { commit, ask, wireRuns } = hooked(), address = "https://example.com/project.git";
  expect(ask(address)).toMatchObject({ status: 0, stdout: expect.stringContaining("PASS Wire budgets") });
  commit({ "README.md": "Not read by them" }, "Docs");
  expect(ask(address)).toMatchObject({ status: 0, stdout: expect.stringContaining("SKIP Wire budgets. They passed here before, on exactly these files.") });
  expect(wireRuns()).toBe(1);
  commit({ "src/browser/page.ts": "export const n = 'heavy';\n" }, "A heavier page");
  for (const runs of [2, 3]) {
    expect(ask(address)).toMatchObject({ status: 1, stdout: expect.stringContaining("FAIL Wire budgets") });
    expect(wireRuns()).toBe(runs);
  }
}, 60_000);

test("a page over its size stops the push, a repaired bundler or a disclosed limit passes, and a pass isn't repeated", () => {
  const { commit, ask, wireRan } = hooked(), address = "https://example.com/project.git";
  const runs = () => readFileSync(`${wireRan}-sizes`, "utf8").split("\n").length - 1;
  commit({ "src/browser/page.ts": "export const n = 'split';\n" }, "A page in more pieces");
  const over = "test/perf/speed-ceilings.json:3 Flows: 8 critical requests, over its 6. Load less before the page is ready.\n";
  expect(ask(address)).toMatchObject({ status: 1, stdout: expect.stringContaining("PASS Wire budgets"), stderr: expect.stringContaining(over) });
  // The wire tests passed on these files, so only the sizes run again.
  const again = ask(address);
  expect(again.stdout).toMatch(/SKIP Wire budgets\..*\nFAIL Page sizes/);
  expect(runs()).toBe(2);
  // The limit is the pushed commit's own; the Gate-change check asks for its reason.
  const limit = (n: number) => `{\n  "resources": {\n    "Flows": { "criticalRequests": ${n} }\n  }\n}\n`;
  commit({ "test/perf/speed-ceilings.json": limit(8) }, "Raise the limit");
  expect(ask(address)).toMatchObject({ status: 1, stdout: expect.stringMatching(/PASS Page sizes[^]*FAIL Gate-change|FAIL Gate-change[^]*PASS Page sizes/) });
  commit({ "test/perf/speed-ceilings.json": limit(6), "scripts/browser-build.mjs": SIZES(6) }, "Join the pieces again");
  expect(ask(address)).toMatchObject({ status: 0, stdout: expect.stringContaining("PASS Page sizes") });
  expect(ask(address)).toMatchObject({ status: 0, stdout: expect.stringContaining("SKIP Page sizes. They passed here before, on exactly these files.") });
  expect(runs()).toBe(4);
}, 60_000);
