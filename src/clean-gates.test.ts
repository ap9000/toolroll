/** Cleanliness gates runner (scripts/clean-gates.mjs): timeouts, env overrides, and child process-group cleanup. */
import { afterEach, expect, test, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type CleanGatesModule = {
  DEFAULT_TIMEOUT_MS: number;
  resolveTimeoutMs: (env?: NodeJS.ProcessEnv) => number;
  cleanGateWorkers: (memory?: number, cores?: number) => number;
  runGateBatches: <T, R>(commands: readonly T[], run: (command: T) => Promise<R>, workers: number) => Promise<R[]>;
  runGateTool: (
    bin: string,
    args: readonly string[],
    options?: { binDir?: string; cwd?: string; timeoutMs?: number; maxBuffer?: number; killGraceMs?: number; env?: NodeJS.ProcessEnv },
  ) => Promise<string>;
};

async function loadCleanGates(): Promise<CleanGatesModule> {
  const url = new URL("../scripts/clean-gates.mjs", import.meta.url).href;
  return await import(url) as CleanGatesModule;
}

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), "clean-gates-test-")); dirs.push(dir); return dir; };

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

test("defaults to 15 min and honors env overrides (rejecting invalid values)", async () => {
  const { DEFAULT_TIMEOUT_MS, resolveTimeoutMs } = await loadCleanGates();
  expect(DEFAULT_TIMEOUT_MS).toBe(15 * 60_000);
  expect(resolveTimeoutMs({})).toBe(15 * 60_000);
  expect(resolveTimeoutMs({ TOOLROLL_CLEAN_GATES_TIMEOUT_MS: "5000" })).toBe(5_000);
  expect(resolveTimeoutMs({ CLEAN_GATES_TIMEOUT_MS: "2500" })).toBe(2_500);
  expect(resolveTimeoutMs({ TOOLROLL_CLEAN_GATES_TIMEOUT_MIN: "3" })).toBe(180_000);
  expect(() => resolveTimeoutMs({ TOOLROLL_CLEAN_GATES_TIMEOUT_MS: "0" })).toThrow(/positive/);
  expect(() => resolveTimeoutMs({ TOOLROLL_CLEAN_GATES_TIMEOUT_MIN: "nope" })).toThrow(/positive/);
});

test("admits tools by available resources, keeps every result, and never starts later batches after failure", async () => {
  const { cleanGateWorkers, runGateBatches } = await loadCleanGates();
  const gib = 1024 ** 3;
  expect([cleanGateWorkers(7 * gib, 9), cleanGateWorkers(10 * gib, 9), cleanGateWorkers(16 * gib, 2), cleanGateWorkers(32 * gib, 12), cleanGateWorkers(0, 8)]).toEqual([1, 1, 1, 3, 1]);
  let active = 0, peak = 0;
  const results = await runGateBatches([1, 2, 3, 4, 5], async n => {
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return n * 2;
  }, 2);
  expect(results).toEqual([2, 4, 6, 8, 10]);
  expect(peak).toBe(2);
  const ran: number[] = [];
  await expect(runGateBatches([1, 2, 3], async n => { ran.push(n); if (n === 2) throw Error("tool failed"); return n; }, 2)).rejects.toThrow("tool failed");
  expect(ran).toEqual([1, 2]);
});

test("times out a hanging fake bin with a clear 'timed out after N min' error and kills its whole process group", async () => {
  const { runGateTool } = await loadCleanGates();
  const dir = scratch();
  const binDir = join(dir, "bin");
  const pidFile = join(dir, "pids.txt");
  const fakeBin = join(binDir, "hang-tool");
  mkdirSync(binDir, { recursive: true });
  // Fake bin spawns a background grandchild sleep in the same process group, writes both PIDs, then waits forever.
  writeFileSync(
    fakeBin,
    `#!/bin/sh
sleep 60 &
CHILD_PID=$!
printf '%s %s\\n' "$$" "$CHILD_PID" > "${pidFile}"
wait "$CHILD_PID"
`,
  );
  chmodSync(fakeBin, 0o755);

  let thrown: unknown = null;
  try {
    await runGateTool("hang-tool", [], { binDir, cwd: dir, timeoutMs: 300, killGraceMs: 100 });
  } catch (error) {
    thrown = error;
  }

  expect(thrown).toBeInstanceOf(Error);
  expect((thrown as Error).message).toMatch(/hang-tool: timed out after [\d.]+ min/);

  expect(existsSync(pidFile)).toBe(true);
  const [parentPid, grandchildPid] = readFileSync(pidFile, "utf8").trim().split(/\s+/).map(Number);
  expect(Number.isInteger(parentPid)).toBe(true);
  expect(Number.isInteger(grandchildPid)).toBe(true);
  await vi.waitFor(() => {
    expect(isAlive(parentPid!)).toBe(false);
    expect(isAlive(grandchildPid!)).toBe(false);
  }, { timeout: 2_000, interval: 25 });
});

test("returns stdout cleanly even when a linter tool exits with a non-zero status code", async () => {
  const { runGateTool } = await loadCleanGates();
  const dir = scratch();
  const binDir = join(dir, "bin");
  const fakeBin = join(binDir, "lint-tool");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(fakeBin, `#!/bin/sh\nprintf '{"diagnostics":[]}'\nexit 1\n`);
  chmodSync(fakeBin, 0o755);

  const out = await runGateTool("lint-tool", [], { binDir, cwd: dir, timeoutMs: 5_000 });
  expect(out).toBe('{"diagnostics":[]}');
});
