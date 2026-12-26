/**
 * Bundled `toolroll-engine` binaries (scripts/engine-build.mjs): release assembly
 * (.github/workflows/package-build.yml) builds, signs/static-links, hash-adopts, and
 * verifies all four platform binaries alongside `toolroll-tui` before `npm pack`.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test, vi } from "vitest";
import {
  adoptEngine,
  enginePackProblems,
  engineReportMismatches,
  engineSelfCheckProblems,
  latestEngineSourceMtimeMs,
  verifyEngine,
  verifyHostEngine,
} from "../scripts/engine-build.mjs";
import { PLATFORMS } from "../scripts/tui-build.mjs";

const SHAPE = "a".repeat(64);
const EXPECTED = { schemaVersion: 205, baselineShapeSha256: SHAPE };

describe("toolroll-engine release bundle checks", () => {
  test("--ensure can skip missing Cargo locally but must use the deploy toolchain when named", () => {
    const root = mkdtempSync(join(tmpdir(), "engine-ensure-"));
    const contract = join(root, "tui/crates/toolroll-engine/src");
    mkdirSync(contract, { recursive: true });
    writeFileSync(join(contract, "schema-contract.json"), JSON.stringify(EXPECTED));
    mkdirSync(join(root, "scripts"));
    for (const script of ["engine-build.mjs", "tui-build.mjs"]) copyFileSync(join(import.meta.dirname, "../scripts", script), join(root, "scripts", script));
    const run = (extra: Record<string, string>, ...flags: string[]) => spawnSync(process.execPath, ["scripts/engine-build.mjs", "--ensure", "--profile", "ci", ...flags], {
      cwd: root, encoding: "utf8", env: { HOME: root, PATH: root, RUSTUP_HOME: join(root, "rustup"), RUSTUP_AUTO_INSTALL: "0", CARGO_NET_OFFLINE: "true", ...extra },
    });
    const optional = run({});
    expect(optional.status, optional.stderr).toBe(0);
    expect(optional.stdout).toContain("skipping host engine build");
    expect(run({}, "--require").status).toBe(1);
    // A different cargo on PATH must not satisfy the pinned probe.
    writeFileSync(join(root, "cargo"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const pinned = run({ TOOLROLL_DEPLOY_TOOLCHAIN: join(root, "missing") });
    expect(pinned.status).toBe(1);
    expect(pinned.stderr).toContain("REFUSED: engine-build: cargo not found");
  });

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

  test.skipIf(!Object.hasOwn(PLATFORMS, host))("--verify-host accepts a valid host binary matching schema-contract.json and refuses symlinks or contract mismatches", () => {
    const pkg = join(dir, "host-check-pkg");
    const contractDir = join(pkg, "tui", "crates", "toolroll-engine", "src");
    mkdirSync(contractDir, { recursive: true });
    writeFileSync(join(contractDir, "schema-contract.json"), JSON.stringify({ schemaVersion: 205, baselineShapeSha256: SHAPE }));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      // Missing binary is refused.
      expect(verifyHostEngine({ dir: join(dir, "host-missing"), packageRoot: pkg })).toBe(1);
      // Symlink is refused.
      const symRoot = join(dir, "host-sym");
      mkdirSync(join(symRoot, host), { recursive: true });
      const realBin = join(dir, "real-host-bin");
      writeFileSync(realBin, `#!/bin/sh\necho "toolroll-engine 0.1.0 schema 205 shape ${SHAPE} sqlite 3.54.1"\n`);
      chmodSync(realBin, 0o755);
      symlinkSync(realBin, join(symRoot, host, "toolroll-engine"));
      expect(verifyHostEngine({ dir: symRoot, packageRoot: pkg })).toBe(1);
      // Mismatched schema version is refused.
      const badRoot = join(dir, "host-bad");
      lay(badRoot, [host], `#!/bin/sh\necho "toolroll-engine 0.1.0 schema 204 shape ${SHAPE} sqlite 3.54.1"\n`);
      expect(verifyHostEngine({ dir: badRoot, packageRoot: pkg })).toBe(1);
      // Matching regular binary (on Linux directly; on macOS codesign rejects shell scripts so check non-darwin or real built binary).
      if (process.platform !== "darwin") {
        const goodRoot = join(dir, "host-good");
        lay(goodRoot, [host], `#!/bin/sh\necho "toolroll-engine 0.1.0 schema 205 shape ${SHAPE} sqlite 3.54.1"\n`);
        chmodSync(join(goodRoot, host, "toolroll-engine"), 0o644);
        expect(verifyHostEngine({ dir: goodRoot, packageRoot: pkg })).toBe(0);
        expect(statSync(join(goodRoot, host, "toolroll-engine")).mode & 0o777).toBe(0o755);
      } else if (existsSync(join(import.meta.dirname, "..", "dist", "engine", host, "toolroll-engine"))) {
        expect(verifyHostEngine({ dir: join(import.meta.dirname, "..", "dist", "engine") })).toBe(0);
      }
      } finally {
      errSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  test("latestEngineSourceMtimeMs tracks ancestor Cargo/rustup configs, build scripts, and non-src crate files", () => {
    const pkg = join(dir, "mtime-pkg");
    mkdirSync(join(pkg, "tui", "crates", "toolroll-engine", "src"), { recursive: true });
    mkdirSync(join(pkg, "src"), { recursive: true });
    mkdirSync(join(pkg, "scripts"), { recursive: true });
    writeFileSync(join(pkg, "tui", "Cargo.toml"), "[workspace]\n");
    writeFileSync(join(pkg, "tui", "Cargo.lock"), "");
    writeFileSync(join(pkg, "tui", "rust-toolchain.toml"), "channel = \"1.88.0\"\n");
    writeFileSync(join(pkg, "tui", "crates", "toolroll-engine", "Cargo.toml"), "[package]\n");
    writeFileSync(join(pkg, "tui", "crates", "toolroll-engine", "src", "lib.rs"), "");
    writeFileSync(join(pkg, "src", "lfs-allowlist.json"), "[]");
    const baseMtime = latestEngineSourceMtimeMs(pkg);
    expect(baseMtime).toBeGreaterThan(0);

    let futureSec = Math.floor(Date.now() / 1000) + 120;
    for (const rel of [
      ".cargo/config.toml",
      "tui/.cargo/config.toml",
      "rust-toolchain.toml",
      "rust-toolchain",
      "tui/rust-toolchain",
      "tui/crates/toolroll-engine/build.rs",
      "scripts/engine-build.mjs",
      "scripts/tui-build.mjs",
    ]) {
      const full = join(pkg, rel);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, "changed");
      const before = latestEngineSourceMtimeMs(pkg);
      futureSec += 60;
      const target = new Date(futureSec * 1000);
      // Set mtime strictly ahead of every prior file.
      utimesSync(full, target, target);
      const after = latestEngineSourceMtimeMs(pkg);
      expect(after, rel).toBeGreaterThan(before);
    }
  });
});
