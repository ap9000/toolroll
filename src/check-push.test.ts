import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { gitIn, repoWith } from "../test/release-check-fixture.js";
import { pushPlan, runParts } from "../scripts/check-push.mjs";

test("push checks find scans and both sides of renamed identifiers and statuses since the fork", () => {
  const root = mkdtempSync(join(tmpdir(), "push-plan-"));
  try {
    const base = repoWith(root, {
      "src/a.ts": 'export const oldLabel = "Building";',
      "src/labels.ts": 'const labels = ["Waiting", "Paused"];',
      "src/order.test.ts": 'expect(label).toBe("Paused")',
      "src/tree.test.ts": 'readdirSync("src", { recursive: true })',
      "src/tracked.test.ts": 'execFileSync("git", ["ls-files"])',
      "src/assets.test.ts": 'const assets = "ios/App/Assets"; readdirSync(assets).map(readFileSync)',
      "src/temp.test.ts": 'const temp = mkdtempSync(dir); readdirSync(temp, { recursive: true })',
      "src/glob.test.ts": 'globSync("src/**/*.ts")',
      "src/old.test.ts": "oldLabel()",
      "src/new.test.ts": "newLabel()",
      "src/was.test.ts": 'expect(label).toBe("Building")',
      "test/attacks/now.test.ts": 'expect(label).toBe("Checking")',
      "src/other.test.ts": "oldLabelExtra()",
    }, { "src/a.ts": 'export const newLabel = "Building";' });
    gitIn(root, "branch", "target", base);
    writeFileSync(join(root, "src/labels.ts"), 'const labels = ["Paused", "Waiting"];');
    writeFileSync(join(root, "src/a.ts"), 'export const newLabel = "Checking";');
    const plan = pushPlan(root, "target");
    expect(plan.base).toBe(base);
    expect(plan.scans).toEqual(["src/assets.test.ts", "src/glob.test.ts", "src/tracked.test.ts", "src/tree.test.ts"]);
    expect(plan.tests).toEqual([...plan.scans, "src/new.test.ts", "src/old.test.ts", "src/order.test.ts", "src/was.test.ts", "test/attacks/now.test.ts"].sort((a, b) => a.localeCompare(b)));
    expect(plan.ios).toBe(false);
    mkdirSync(join(root, "swift"));
    writeFileSync(join(root, "swift/UI.swift"), "");
    expect(pushPlan(root, "target").ios).toBe(true);
    const script = join(import.meta.dirname, "../scripts/check-push.mjs");
    const output = execFileSync(process.execPath, ["--import", import.meta.resolve("tsx"), script, "--plan", "--base", "target"], { cwd: root, encoding: "utf8" });
    const builds = output.split("\n").filter(line => line.includes("bash ios/scripts/build-ci.sh"));
    const dd = builds[0]?.split(" ").slice(4).join(" ");
    expect(dd).toMatch(/[\\/]dd$/);
    expect(builds).toEqual(["debug", "release", "device"].map(mode => `${mode} bash ios/scripts/build-ci.sh ${mode} ${dd}`));
    expect(() => pushPlan(root, "absent")).toThrow();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("push checks report all parts and return failure even when a later check passes", async () => {
  const lines: string[] = [];
  const root = mkdtempSync(join(tmpdir(), "push-parts-"));
  try {
    const ok = await runParts(root, [
      ["first", process.execPath, "-e", "process.exit(7)"],
      ["second", process.execPath, "-e", "console.log('output')"],
    ], (line: string) => lines.push(line));
    expect(ok).toBe(false);
    expect(lines.sort((a, b) => a.localeCompare(b))).toEqual([expect.stringMatching(/FAIL.*first/), expect.stringMatching(/PASS.*second/)]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
