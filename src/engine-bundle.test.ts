/**
 * Bundled `toolroll-engine` binaries (scripts/engine-build.mjs): release assembly
 * (.github/workflows/package-build.yml) builds, signs/static-links, hash-adopts, and
 * verifies all four platform binaries alongside `toolroll-tui` before `npm pack`.
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test, vi } from "vitest";
import {
  adoptEngine,
  enginePackProblems,
  engineReportMismatches,
  engineSelfCheckProblems,
  verifyEngine,
} from "../scripts/engine-build.mjs";
import { PLATFORMS } from "../scripts/tui-build.mjs";

const SHAPE = "a".repeat(64);
const EXPECTED = { schemaVersion: 205, baselineShapeSha256: SHAPE };

describe("toolroll-engine release bundle checks", () => {
  test("self-check requires exact schema version, baseline shape hash, and SQLite >= 3.54.0", () => {
    expect(engineSelfCheckProblems("darwin-arm64", `toolroll-engine 0.1.0 schema 205 shape ${SHAPE} sqlite 3.54.1\n`, EXPECTED)).toEqual([]);
    for (const bad of [
      `toolroll-engine 0.1.0 schema 204 shape ${SHAPE} sqlite 3.54.1`,
      `toolroll-engine 0.1.0 schema 205 shape ${"b".repeat(64)} sqlite 3.54.1`,
      `toolroll-engine 0.1.0 schema 205 shape ${SHAPE} sqlite 3.53.9`,
      `toolroll-engine 0.1.0 schema 205 shape ${SHAPE} sqlite 3.50.4`,
      "",
      null,
      "exit 2",
      `toolroll-engine 0.1.0 schema 205 shape ${SHAPE} sqlite 3.54.1 extra`,
    ]) {
      expect(engineSelfCheckProblems("linux-x64", bad, EXPECTED), String(bad)).not.toEqual([]);
    }
  });

  test("npm pack listing must carry exactly the requested dist/engine binaries at mode 0755", () => {
    const names = Object.keys(PLATFORMS as object);
    const files = names.map(name => ({ path: `dist/engine/${name}/toolroll-engine`, mode: 0o755 }));
    const other = [{ path: "dist/bin.js", mode: 0o755 }];
    expect(enginePackProblems([...files, ...other], names)).toEqual([]);
    expect(enginePackProblems([...files.slice(1), ...other], names)).toEqual([`the package doesn't hold dist/engine/${names[0]}/toolroll-engine`]);
    expect(enginePackProblems([{ ...files[0]!, mode: 0o644 }, ...files.slice(1)], names)).toEqual([`the package holds dist/engine/${names[0]}/toolroll-engine as mode 644, not 755`]);
    expect(enginePackProblems([...files, { path: "dist/engine/linux-x64.json", mode: 0o644 }], names)).toEqual(["the package holds an unexpected file dist/engine/linux-x64.json"]);
  });
});

describe("downloaded engine binaries are hash-verified before anything executes", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-engine-bundle-")));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const host = `${process.platform}-${process.arch}`;
  const marker = join(dir, "ran.txt");
  const standIn = `#!/bin/sh\necho ran > '${marker}'\necho "toolroll-engine 0.1.0 schema 205 shape ${SHAPE} sqlite 3.54.1"\n`;
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  const lay = (folder: string, names: string[], text: string) => {
    for (const name of names) {
      mkdirSync(join(folder, name), { recursive: true });
      writeFileSync(join(folder, name, "toolroll-engine"), text);
      chmodSync(join(folder, name, "toolroll-engine"), 0o755);
    }
  };
  const writeReport = (folder: string, name: string, digest: string) => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${name}.json`), JSON.stringify({
      platform: name,
      target: name,
      sha256: digest,
      selfCheck: `toolroll-engine 0.1.0 schema 205 shape ${SHAPE} sqlite 3.54.1`,
    }));
  };

  test.skipIf(!Object.hasOwn(PLATFORMS, host))("a sha256 mismatch refuses --adopt and --verify before running the binary", async () => {
    const from = join(dir, "from");
    const reports = join(dir, "reports");
    const into = join(dir, "pkg", "dist", "engine");
    lay(from, [host], standIn);
    writeReport(reports, host, sha("a different build"));

    expect(engineReportMismatches(from, reports, [host])).toEqual([expect.stringMatching(new RegExp(`^${host}: not the file its build reported`))]);
    expect(engineReportMismatches(from, join(dir, "no-reports"), [host])).toEqual([`${host}: no build report`]);
    expect(adoptEngine({ targets: [host], from, reports: null, into })).toBe(1);
    expect(adoptEngine({ targets: [host], from, reports, into })).toBe(1);
    expect(existsSync(into)).toBe(false);

    // Even when already placed in dist/engine, verifyEngine refuses by hash BEFORE executing anything.
    lay(into, [host], standIn);
    writeFileSync(join(dir, "pkg", "dist", "store-baseline.js"), `export const BASELINE_SCHEMA_VERSION = 205;\nexport const BASELINE_SHAPE_SHA256 = "${SHAPE}";\n`);
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const logged = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await verifyEngine({ targets: [host], reports, packageRoot: join(dir, "pkg") })).toBe(1);
      expect(said.mock.calls.map(c => String(c[0]))).toEqual([expect.stringMatching(new RegExp(`^REFUSED: ${host}: not the file its build reported`))]);
      expect(logged).not.toHaveBeenCalled();
    } finally {
      said.mockRestore();
      logged.mockRestore();
    }
    expect(existsSync(marker)).toBe(false);

    // With matching digest, adoptEngine copies it with mode 0755 and still executes nothing.
    rmSync(into, { recursive: true });
    writeReport(reports, host, sha(standIn));
    expect(adoptEngine({ targets: [host], from, reports, into })).toBe(0);
    expect(readdirSync(join(into, host))).toEqual(["toolroll-engine"]);
    expect(statSync(join(into, host, "toolroll-engine")).mode & 0o777).toBe(0o755);
    expect(existsSync(marker)).toBe(false);
  });
});
