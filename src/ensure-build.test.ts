/**
 * Fresh-worktree build guard (test/ensure-build.ts, rm-164):
 * - Timeout resolution and invalid-env rejection.
 * - Bounded build kills hanging child process groups cleanly with a clear error message.
 * - Local engine binary reuse requires exact KIND_SPECS.engine source fingerprint, freshness,
 *   regular file (no symlinks), and passes native verification; refuses stale/mismatched/symlinked binaries.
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

  test("kills a hanging build's process group when the timeout fires and reports a clear error", async () => {
    const dir = scratch();
    const pidFile = join(dir, "pids.txt");
    const script = join(dir, "hang-build.sh");
    writeFileSync(
      script,
      `#!/bin/sh
sleep 60 &
CHILD_PID=$!
printf '%s %s\\n' "$$" "$CHILD_PID" > "${pidFile}"
wait "$CHILD_PID"
`,
    );
    chmodSync(script, 0o755);

    const logs: string[] = [];
    let thrown: unknown = null;
    try {
      await runBoundedBuild({
        command: script,
        args: [],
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

  test("reuses a matching sibling worktree engine binary, populates the cache, and rejects stale/mismatched/symlinked candidates", () => {
    const root = scratch();
    const freshSibling = scratch();
    const staleSibling = scratch();
    const diffSibling = scratch();
    const symSibling = scratch();
    const cacheDir = join(scratch(), "engine-cache");

    writeEngineCheckout(root, "pub fn version() -> u32 { 1 }\n");
    writeEngineCheckout(freshSibling, "pub fn version() -> u32 { 1 }\n");
    writeEngineCheckout(staleSibling, "pub fn version() -> u32 { 1 }\n");
    writeEngineCheckout(diffSibling, "pub fn version() -> u32 { 2 }\n");
    writeEngineCheckout(symSibling, "pub fn version() -> u32 { 1 }\n");

    const hashA = engineSourceFingerprint(root);
    const hashB = engineSourceFingerprint(diffSibling);
    expect(hashA).toMatch(/^[0-9a-f]{64}$/);
    expect(hashB).not.toBe(hashA);
    expect(hostEngineIsFresh(root)).toBe(false);

    const placeBin = (wt: string, content: string, ageOffsetMs: number) => {
      const bin = join(wt, "dist", "engine", host, "toolroll-engine");
      mkdirSync(dirname(bin), { recursive: true });
      writeFileSync(bin, content);
      chmodSync(bin, 0o755);
      const t = new Date(Date.now() + ageOffsetMs);
      utimesSync(bin, t, t);
      return bin;
    };

    // Stale binary (older than sources), different-source binary, and symlinked binary must all be rejected.
    placeBin(staleSibling, "stale-binary", -60_000);
    placeBin(diffSibling, "diff-binary", 60_000);
    const realTarget = join(scratch(), "outside-bin");
    writeFileSync(realTarget, "symlinked-binary");
    chmodSync(realTarget, 0o755);
    const symBin = join(symSibling, "dist", "engine", host, "toolroll-engine");
    mkdirSync(dirname(symBin), { recursive: true });
    symlinkSync(realTarget, symBin);

    const rejected = tryReuseLocalEngine(root, {
      cacheDir,
      siblingRoots: [staleSibling, diffSibling, symSibling],
      allowInCi: true,
      verify: () => true,
    });
    expect(rejected).toEqual({ reused: false });

    // Matching fresh sibling whose verification fails leaves no stray binary in dist/engine.
    placeBin(freshSibling, "good-binary-bytes", 60_000);
    const failedVerify = tryReuseLocalEngine(root, {
      cacheDir,
      siblingRoots: [freshSibling],
      allowInCi: true,
      verify: () => false,
    });
    expect(failedVerify).toEqual({ reused: false });
    expect(existsSync(join(root, "dist", "engine", host, "toolroll-engine"))).toBe(false);

    // Matching fresh sibling passing verification is copied cleanly and cached for the next worktree.
    const adopted = tryReuseLocalEngine(root, {
      cacheDir,
      siblingRoots: [staleSibling, diffSibling, symSibling, freshSibling],
      allowInCi: true,
      verify: () => true,
    });
    expect(adopted).toEqual({ reused: true, source: freshSibling, hash: hashA });
    const placed = join(root, "dist", "engine", host, "toolroll-engine");
    expect(lstatSync(placed).isFile()).toBe(true);
    expect(lstatSync(placed).isSymbolicLink()).toBe(false);
    expect(readFileSync(placed, "utf8")).toBe("good-binary-bytes");

    // A second fresh worktree hits the local engine cache directly without scanning siblings.
    const nextWorktree = scratch();
    writeEngineCheckout(nextWorktree, "pub fn version() -> u32 { 1 }\n");
    const fromCache = tryReuseLocalEngine(nextWorktree, {
      cacheDir,
      siblingRoots: [],
      allowInCi: true,
      verify: () => true,
    });
    expect(fromCache).toEqual({ reused: true, source: "local engine cache", hash: hashA });
    expect(readFileSync(join(nextWorktree, "dist", "engine", host, "toolroll-engine"), "utf8")).toBe("good-binary-bytes");
  });
});
