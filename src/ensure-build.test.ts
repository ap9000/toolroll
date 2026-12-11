/**
 * Fresh-worktree build guard (test/ensure-build.ts, rm-164):
 * - Timeout resolution and invalid-env rejection.
 * - Bounded build kills hanging child process groups cleanly with a clear error message.
 * - Local engine binary reuse accepts only this worktree's own `tui/target/{ci,release}` binary
 *   or an explicit `TOOLROLL_ENGINE_CACHE_DIR`, rejecting stale, symlinked, redirected, or unverified binaries.
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  DIST_BUILD_TIMEOUT_MS,
  engineSourceFingerprint,
  FULL_BUILD_TIMEOUT_MS,
  hostEngineIsFresh,
  killBuildProcessTree,
  resolveBuildSpawn,
  resolveEnsureBuildTimeoutMs,
  runBoundedBuild,
  tryReuseLocalEngine,
} from "../test/ensure-build.js";

const dirs: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "so-ensure-build-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

function writeEngineCheckout(root: string, libSource = "pub fn main() {}\n"): void {
  const write = (rel: string, content: string) => {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  };
  write("tui/Cargo.toml", "[workspace]\n");
  write("tui/Cargo.lock", "version = 3\n");
  write("tui/rust-toolchain.toml", "channel = \"1.88.0\"\n");
  write("tui/crates/toolroll-engine/Cargo.toml", "[package]\nname = \"toolroll-engine\"\n");
  write("tui/crates/toolroll-engine/src/lib.rs", libSource);
  write("tui/crates/toolroll-engine/src/schema-contract.json", JSON.stringify({ schemaVersion: 221, baselineShapeSha256: "a".repeat(64) }));
  write("src/lfs-allowlist.json", "[]\n");
  write("scripts/engine-build.mjs", "// engine-build\n");
  write("scripts/tui-build.mjs", "// tui-build\n");
}

describe("test/ensure-build.ts timeout and bounded build execution", () => {
  test("resolves dist vs full timeouts and rejects invalid TOOLROLL_ENSURE_BUILD_TIMEOUT_MS", () => {
    expect(DIST_BUILD_TIMEOUT_MS).toBe(180_000);
    expect(FULL_BUILD_TIMEOUT_MS).toBe(600_000);
    expect(resolveEnsureBuildTimeoutMs(false, {})).toBe(DIST_BUILD_TIMEOUT_MS);
    expect(resolveEnsureBuildTimeoutMs(true, {})).toBe(FULL_BUILD_TIMEOUT_MS);
    expect(resolveEnsureBuildTimeoutMs(true, { TOOLROLL_ENSURE_BUILD_TIMEOUT_MS: "4500" })).toBe(4_500);
    expect(() => resolveEnsureBuildTimeoutMs(false, { TOOLROLL_ENSURE_BUILD_TIMEOUT_MS: "0" })).toThrow(/positive/);
    expect(() => resolveEnsureBuildTimeoutMs(false, { TOOLROLL_ENSURE_BUILD_TIMEOUT_MS: "abc" })).toThrow(/positive/);
  });

  test("launches npm.cmd through the shell on Windows and uses direct detached npm on POSIX", () => {
    expect(resolveBuildSpawn({}, "win32")).toEqual({
      command: "npm.cmd run build",
      args: [],
      shell: true,
      detached: false,
      display: "npm.cmd run build",
    });
    expect(resolveBuildSpawn({ command: "C:\\Program Files\\tool.cmd", args: ["--flag", "a b"] }, "win32")).toEqual({
      command: "\"C:\\Program Files\\tool.cmd\" --flag \"a b\"",
      args: [],
      shell: true,
      detached: false,
      display: "C:\\Program Files\\tool.cmd --flag a b",
    });
    expect(resolveBuildSpawn({ command: "node.exe", args: ["build.mjs"] }, "win32")).toEqual({
      command: "node.exe",
      args: ["build.mjs"],
      shell: false,
      detached: false,
      display: "node.exe build.mjs",
    });
    expect(resolveBuildSpawn({}, "darwin")).toEqual({
      command: "npm",
      args: ["run", "build"],
      shell: false,
      detached: true,
      display: "npm run build",
    });
    expect(resolveBuildSpawn({}, "linux")).toEqual({
      command: "npm",
      args: ["run", "build"],
      shell: false,
      detached: true,
      display: "npm run build",
    });
  });

  test("kills whole tree via taskkill /PID /T /F on Windows and keeps POSIX process-group kill unchanged", () => {
    const taskkillCalls: (readonly string[])[] = [];
    const killCalls: Array<[number, NodeJS.Signals]> = [];

    // Windows: exact PID tree kill succeeds without fallback.
    killBuildProcessTree(4242, "SIGTERM", {
      platform: "win32",
      runTaskkill: args => { taskkillCalls.push(args); return { status: 0 }; },
      kill: (pid, sig) => { killCalls.push([pid, sig]); },
    });
    expect(taskkillCalls).toEqual([["/PID", "4242", "/T", "/F"]]);
    expect(killCalls).toEqual([]);

    // Windows: falls back to direct PID kill if taskkill fails.
    killBuildProcessTree(4243, "SIGKILL", {
      platform: "win32",
      runTaskkill: args => { taskkillCalls.push(args); return { status: 1, error: new Error("ENOENT") }; },
      kill: (pid, sig) => { killCalls.push([pid, sig]); },
    });
    expect(taskkillCalls).toEqual([["/PID", "4242", "/T", "/F"], ["/PID", "4243", "/T", "/F"]]);
    expect(killCalls).toEqual([[4243, "SIGKILL"]]);

    // POSIX: signals negative process-group PID; never calls taskkill.
    taskkillCalls.length = 0;
    killCalls.length = 0;
    killBuildProcessTree(9001, "SIGTERM", {
      platform: "darwin",
      runTaskkill: args => { taskkillCalls.push(args); return { status: 0 }; },
      kill: (pid, sig) => { killCalls.push([pid, sig]); },
    });
    expect(taskkillCalls).toEqual([]);
    expect(killCalls).toEqual([[-9001, "SIGTERM"]]);

    // POSIX: EPERM falls back to direct PID, ESRCH does not.
    killCalls.length = 0;
    killBuildProcessTree(9002, "SIGKILL", {
      platform: "linux",
      kill: (pid, sig) => {
        killCalls.push([pid, sig]);
        if (pid < 0) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      },
    });
    expect(killCalls).toEqual([[-9002, "SIGKILL"], [9002, "SIGKILL"]]);

    killCalls.length = 0;
    killBuildProcessTree(9003, "SIGTERM", {
      platform: "linux",
      kill: (pid, sig) => {
        killCalls.push([pid, sig]);
        if (pid < 0) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      },
    });
    expect(killCalls).toEqual([[-9003, "SIGTERM"]]);

    // Invalid PIDs are ignored on all platforms.
    taskkillCalls.length = 0;
    killCalls.length = 0;
    for (const bad of [undefined, 0, -5, Number.NaN, 1.5]) {
      killBuildProcessTree(bad, "SIGKILL", {
        platform: "win32",
        runTaskkill: args => { taskkillCalls.push(args); return { status: 0 }; },
        kill: (pid, sig) => { killCalls.push([pid, sig]); },
      });
    }
    expect(taskkillCalls).toEqual([]);
    expect(killCalls).toEqual([]);
  });

  test("kills a hanging build's process tree when the timeout fires and reports a clear error", async () => {
    const dir = scratch();
    const pidFile = join(dir, "pids.txt");
    const script = join(dir, "hang-build.mjs");
    writeFileSync(
      script,
      `import { spawn } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60_000)"], { stdio: "ignore" });
const tmp = process.argv[2] + ".tmp";
writeFileSync(tmp, process.pid + " " + child.pid + "\\n");
renameSync(tmp, process.argv[2]);
setInterval(() => {}, 60_000);
`,
    );

    const logs: string[] = [];
    let thrown: unknown = null;
    try {
      await runBoundedBuild({
        command: process.execPath,
        args: [script, pidFile],
        cwd: dir,
        timeoutMs: 400,
        heartbeatMs: 150,
        killGraceMs: 100,
        label: "dist + Rust toolroll-engine",
        log: line => logs.push(line),
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain("build timed out after 400ms while building dist + Rust toolroll-engine");
    expect(logs.some(line => line.includes("Still building dist + Rust toolroll-engine"))).toBe(true);

    expect(existsSync(pidFile)).toBe(true);
    const [parentPid, grandchildPid] = readFileSync(pidFile, "utf8").trim().split(/\s+/).map(Number);
    await vi.waitFor(() => {
      expect(isAlive(parentPid!)).toBe(false);
      expect(isAlive(grandchildPid!)).toBe(false);
    }, { timeout: 2_000, interval: 25 });
  });
});

describe("test/ensure-build.ts verified local engine binary reuse", () => {
  const host = `${process.platform}-${process.arch}`;

  function placeBinary(path: string, content: string, ageOffsetMs: number): string {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    chmodSync(path, 0o755);
    const t = new Date(Date.now() + ageOffsetMs);
    utimesSync(path, t, t);
    return path;
  }

  test("reuses only this worktree's own tui/target/{ci,release} binary and rejects stale, symlinked, redirected, or unverified candidates", () => {
    const root = scratch();
    const cacheDir = join(scratch(), "engine-cache");
    writeEngineCheckout(root, "pub fn version() -> u32 { 1 }\n");
    const hash = engineSourceFingerprint(root);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hostEngineIsFresh(root)).toBe(false);

    // 1. CARGO_TARGET_DIR must NOT redirect reuse away from this worktree's own tui/target.
    const externalCargoDir = scratch();
    placeBinary(join(externalCargoDir, "ci", "toolroll-engine"), "external-cargo-bin", 60_000);
    const prevCargoTarget = process.env["CARGO_TARGET_DIR"];
    process.env["CARGO_TARGET_DIR"] = externalCargoDir;
    try {
      expect(tryReuseLocalEngine(root, { cacheDir, allowInCi: true, verify: () => true })).toEqual({ reused: false });
    } finally {
      if (prevCargoTarget === undefined) delete process.env["CARGO_TARGET_DIR"];
      else process.env["CARGO_TARGET_DIR"] = prevCargoTarget;
    }

    // 2. Stale binary in own tui/target/ci and symlinked binary in tui/target/release are rejected.
    placeBinary(join(root, "tui", "target", "ci", "toolroll-engine"), "stale-ci-bin", -60_000);
    const outsideTarget = placeBinary(join(scratch(), "outside-bin"), "outside-symlink-bin", 60_000);
    const releaseBin = join(root, "tui", "target", "release", "toolroll-engine");
    mkdirSync(dirname(releaseBin), { recursive: true });
    symlinkSync(outsideTarget, releaseBin);
    expect(tryReuseLocalEngine(root, { cacheDir, allowInCi: true, verify: () => true })).toEqual({ reused: false });

    // 3. Symlinked parent directory (`tui/target` pointing outside worktree) is rejected.
    const symRoot = scratch();
    writeEngineCheckout(symRoot, "pub fn version() -> u32 { 1 }\n");
    symlinkSync(externalCargoDir, join(symRoot, "tui", "target"));
    expect(tryReuseLocalEngine(symRoot, { cacheDir, allowInCi: true, verify: () => true })).toEqual({ reused: false });

    // 4. Fresh own tui/target/release binary whose verification fails leaves no stray binary in dist/engine.
    rmSync(releaseBin, { force: true });
    placeBinary(releaseBin, "own-release-bin", 60_000);
    expect(tryReuseLocalEngine(root, { cacheDir, allowInCi: true, verify: () => false })).toEqual({ reused: false });
    expect(existsSync(join(root, "dist", "engine", host, "toolroll-engine"))).toBe(false);

    // 5. Fresh own tui/target/release binary passing verification is adopted and cached when cacheDir is given.
    expect(tryReuseLocalEngine(root, { cacheDir, allowInCi: true, verify: () => true })).toEqual({
      reused: true,
      source: "tui/target/release",
      hash,
    });
    const placed = join(root, "dist", "engine", host, "toolroll-engine");
    expect(lstatSync(placed).isFile()).toBe(true);
    expect(lstatSync(placed).isSymbolicLink()).toBe(false);
    expect(readFileSync(placed, "utf8")).toBe("own-release-bin");

    // 6. Fresh own tui/target/ci takes precedence over tui/target/release.
    placeBinary(join(root, "tui", "target", "ci", "toolroll-engine"), "own-ci-bin", 60_000);
    expect(tryReuseLocalEngine(root, { cacheDir: null, allowInCi: true, verify: () => true })).toEqual({
      reused: true,
      source: "tui/target/ci",
      hash,
    });
    expect(readFileSync(placed, "utf8")).toBe("own-ci-bin");
  });

  test("reuses an explicit TOOLROLL_ENGINE_CACHE_DIR only on exact source fingerprint match and rejects symlinks/protected paths", () => {
    const producer = scratch();
    const sameWorktree = scratch();
    const diffWorktree = scratch();
    const cacheDir = join(scratch(), "engine-cache");

    writeEngineCheckout(producer, "pub fn version() -> u32 { 1 }\n");
    writeEngineCheckout(sameWorktree, "pub fn version() -> u32 { 1 }\n");
    writeEngineCheckout(diffWorktree, "pub fn version() -> u32 { 2 }\n");
    const hashA = engineSourceFingerprint(producer);
    const hashB = engineSourceFingerprint(diffWorktree);
    expect(hashA).toMatch(/^[0-9a-f]{64}$/);
    expect(hashB).not.toBe(hashA);

    // Populate explicit cache from producer's own tui/target/ci binary.
    placeBinary(join(producer, "tui", "target", "ci", "toolroll-engine"), "cached-engine-bytes", 60_000);
    expect(tryReuseLocalEngine(producer, { cacheDir, allowInCi: true, verify: () => true })).toEqual({
      reused: true,
      source: "tui/target/ci",
      hash: hashA,
    });

    // Different worktree with same source fingerprint hits explicit cache via TOOLROLL_ENGINE_CACHE_DIR.
    const prevCacheEnv = process.env["TOOLROLL_ENGINE_CACHE_DIR"];
    process.env["TOOLROLL_ENGINE_CACHE_DIR"] = cacheDir;
    try {
      expect(tryReuseLocalEngine(sameWorktree, { allowInCi: true, verify: () => true })).toEqual({
        reused: true,
        source: "local engine cache",
        hash: hashA,
      });
      expect(readFileSync(join(sameWorktree, "dist", "engine", host, "toolroll-engine"), "utf8")).toBe("cached-engine-bytes");

      // Different source fingerprint misses the cache cleanly.
      expect(tryReuseLocalEngine(diffWorktree, { allowInCi: true, verify: () => true })).toEqual({ reused: false });
    } finally {
      if (prevCacheEnv === undefined) delete process.env["TOOLROLL_ENGINE_CACHE_DIR"];
      else process.env["TOOLROLL_ENGINE_CACHE_DIR"] = prevCacheEnv;
    }

    // Protected standing-orders config path and symlinked cached binary are refused.
    const protectedCache = join(scratch(), ".config", "standing-orders", "engine-cache");
    placeBinary(join(protectedCache, host, hashA!, "toolroll-engine"), "protected-bin", 60_000);
    const freshWorktree = scratch();
    writeEngineCheckout(freshWorktree, "pub fn version() -> u32 { 1 }\n");
    expect(tryReuseLocalEngine(freshWorktree, { cacheDir: protectedCache, allowInCi: true, verify: () => true })).toEqual({ reused: false });

    const symCache = join(scratch(), "sym-cache");
    const outside = placeBinary(join(scratch(), "outside-cache-bin"), "outside", 60_000);
    const symEntry = join(symCache, host, hashA!, "toolroll-engine");
    mkdirSync(dirname(symEntry), { recursive: true });
    symlinkSync(outside, symEntry);
    expect(tryReuseLocalEngine(freshWorktree, { cacheDir: symCache, allowInCi: true, verify: () => true })).toEqual({ reused: false });
  });
});
