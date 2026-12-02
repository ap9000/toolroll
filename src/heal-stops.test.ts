import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { codeOf, HEAL_STOP_FILES, HEAL_STOPS, MANUAL_STEP } from "./heal-stops.js";
import { stopPolicy } from "./release-stops.js";

const root = join(import.meta.dirname, "..");
const code = (file: string): string[] => readFileSync(join(root, file), "utf8").split("\n").map(codeOf).filter((line): line is string => line !== null);

describe("every manual-step sentence in the supervision and deployment files has a recovery policy", () => {
  test("each one is listed, and every listed one still exists", () => {
    const unlisted: string[] = [];
    for (const file of HEAL_STOP_FILES) {
      for (const line of code(file)) {
        if ([...line.matchAll(MANUAL_STEP)].length === 0) continue;
        if (!HEAL_STOPS.some(one => one.file === file && line.includes(one.words))) unlisted.push(`${file}: ${line.trim().slice(0, 160)}`);
      }
    }
    expect(unlisted).toEqual([]);
    const stale = HEAL_STOPS.filter(one => !code(one.file).some(line => line.includes(one.words))).map(one => `${one.file}: ${one.words}`);
    expect(stale).toEqual([]);
    for (const one of HEAL_STOPS) {
      expect(HEAL_STOP_FILES, one.file).toContain(one.file);
      expect(one.why.length, one.words).toBeGreaterThan(20);
    }
  });

  test("what says the release waits is a stop the release really takes again by itself", () => {
    // The refusal of running work reaches the release as its deploy-busy stop (release.ts), which runs again by itself.
    expect(readFileSync(join(root, "src/release.ts"), "utf8")).toContain('result.message.includes("Current work must finish first")');
    expect(stopPolicy("deploy-busy")).toBe("auto-wait");
    expect(readFileSync(join(root, "scripts/deploy-phases.mjs"), "utf8")).toContain("export function activeWorkRefusal");
  });

  test("the scan sees through neither comments nor a URL's slashes", () => {
    expect(codeOf("  // then rerun")).toBeNull();
    expect(codeOf(" * Rerun it")).toBeNull();
    expect(codeOf('const a = "https://x.test"; // then rerun')).toBe('const a = "https://x.test";');
  });
});
