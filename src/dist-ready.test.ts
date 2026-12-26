import { chmodSync, cpSync, lstatSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { preparePrebuiltDist, REQUIRED_DIST_FILES } from "../scripts/dist-ready.mjs";
import { buildIsStale } from "../test/ensure-build.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dist-ready-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeCheckout(dir: string): void {
  const write = (rel: string, content = "x\n") => {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  };
  for (const input of [
    "package.json", "package-lock.json", "tsconfig.json", "tsconfig.build.json",
    "tsconfig.browser.json", "scripts/build-dist.mjs", "scripts/browser-build.mjs", "scripts/postbuild.mjs",
    "THIRD_PARTY_NOTICES.md",
  ]) write(input);
  write("src/cli.ts", "export {};\n");
  write("src/bin.ts", "export {};\n");
  write("src/foo.ts", "export const foo = 1;\n");
  write("src/foo.test.ts", "export {};\n");
  write("src/agent-thread/answers.ts", "export {};\n");
  write("src/agent-thread/_test-kit.ts", "export {};\n");
  write("src/contracts/chat.ts", "export {};\n");
  write("src/types.d.ts", "export type T = string;\n");
  write("src/design/tokens.css", ":root {}\n");
  write("src/design/kit.css", ".k {}\n");
  write("src/deploy-phase-data.json", "{}\n");
  write("src/browser/app.tsx", "export {};\n");
  for (const rel of REQUIRED_DIST_FILES) write(join("dist", rel));
  write("dist/foo.js", "export const foo = 1;\n");
  write("dist/agent-thread/answers.js", "export {};\n");
  write("dist/contracts/chat.js", "export {};\n");
  chmodSync(join(dir, "dist", "bin.js"), 0o644);
  chmodSync(join(dir, "dist", "cli.js"), 0o644);
}

describe("scripts/dist-ready.mjs", () => {
  test("refreshes prebuilt dist mtimes after alphabetical cpSync and restores CLI execute bits", () => {
    const ws = tempDir();
    const copy = tempDir();
    makeCheckout(ws);
    cpSync(ws, copy, { recursive: true, verbatimSymlinks: true });

    // Simulate alphabetical cpSync where dist/ is written before src/ and package.json.
    const older = new Date(Date.now() - 10_000);
    const newer = new Date(Date.now() - 2_000);
    for (const rel of [...REQUIRED_DIST_FILES, "foo.js"]) utimesSync(join(copy, "dist", rel), older, older);
    utimesSync(join(copy, "src", "foo.ts"), newer, newer);
    utimesSync(join(copy, "src", "browser", "app.tsx"), newer, newer);
    utimesSync(join(copy, "package.json"), newer, newer);

    expect(buildIsStale(copy)).toBe(true);
    const { touched } = preparePrebuiltDist(copy);
    expect(touched).toBeGreaterThanOrEqual(REQUIRED_DIST_FILES.length + 1);
    expect(buildIsStale(copy)).toBe(false);
    // Children load compiled modules from every folder: an edit in any of them must bring a build.
    for (const module of ["agent-thread/answers.js", "contracts/chat.js"]) {
      const { atime, mtime } = statSync(join(copy, "dist", module));
      utimesSync(join(copy, "dist", module), older, older);
      expect(buildIsStale(copy), module).toBe(true);
      utimesSync(join(copy, "dist", module), atime, mtime);
    }
    expect(buildIsStale(copy)).toBe(false);
    expect(lstatSync(join(copy, "dist", "bin.js")).mode & 0o777).toBe(0o755);
    expect(lstatSync(join(copy, "dist", "cli.js")).mode & 0o777).toBe(0o755);
  });

  test("fails closed when a required dist output is missing or dist contains a symlink", () => {
    const missing = tempDir();
    makeCheckout(missing);
    rmSync(join(missing, "dist", "browser", "manifest.json"));
    expect(() => preparePrebuiltDist(missing)).toThrow(/missing required prebuilt dist file: dist\/browser\/manifest\.json/);

    const missingMod = tempDir();
    makeCheckout(missingMod);
    rmSync(join(missingMod, "dist", "foo.js"));
    expect(() => preparePrebuiltDist(missingMod)).toThrow(/missing compiled module dist\/foo\.js/);

    const linked = tempDir();
    makeCheckout(linked);
    symlinkSync(join(linked, "package.json"), join(linked, "dist", "escape.js"));
    expect(() => preparePrebuiltDist(linked)).toThrow(/refusing symlink in prebuilt dist/);
  });
});
