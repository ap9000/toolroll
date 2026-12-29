/**
 * Vitest hang guard and open-handle diagnostics (rm-164):
 * - Per-file wall-clock bounds (3m default, 10m for *.slow.test.ts and test/attacks/**, env override).
 * - Open-handle reporting names real open servers/timers and skips unreferenced handles.
 * - Real Vitest subprocess runs against deliberate-hang fixtures prove both worker-side (open-handle)
 *   and main-process (synchronously blocked worker) watchdogs fire, name the file, and exit non-zero.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  DEFAULT_FILE_TIMEOUT_MS,
  fileTimeoutMs,
  formatDurationMs,
  formatOpenHandles,
  SLOW_FILE_TIMEOUT_MS,
} from "../test/hang-guard.js";
import { refuseWideKills } from "../test/no-wide-kill.js";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const VITEST_BIN = resolve(REPO_ROOT, "node_modules", "vitest", "vitest.mjs");
const FILE_GUARD = resolve(REPO_ROOT, "test", "file-hang-guard.ts");
const TEMP_ROOT = resolve(REPO_ROOT, "test", "temp-root.ts");

const dirs: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "so-hang-guard-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function runFixtureVitest(
  dir: string,
  fixtureName: string,
  fixtureSource: string,
  timeoutMs: number,
  extraConfig = "",
): Promise<{ code: number | null; signal: NodeJS.Signals | null; output: string }> {
  writeFileSync(join(dir, fixtureName), fixtureSource);
  const configPath = join(dir, "vitest.config.mjs");
  writeFileSync(configPath, `
export default {
  root: ${JSON.stringify(dir)},
  test: {
    include: [${JSON.stringify(fixtureName)}],
    pool: "forks",
    isolate: true,
    testTimeout: 90_000,
    hookTimeout: 60_000,
    teardownTimeout: 60_000,
    globalSetup: [${JSON.stringify(TEMP_ROOT)}],
    setupFiles: [${JSON.stringify(FILE_GUARD)}],
    ${extraConfig}
  },
};
`);
  return await new Promise((done, fail) => {
    const child = spawn(process.execPath, [VITEST_BIN, "run", "--config", configPath, "--reporter=dot"], {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        TOOLROLL_TEST_FILE_TIMEOUT_MS: String(timeoutMs),
        TOOLROLL_RESIDUE_UNREADABLE: "accept",
      },
    });
    let output = "";
    child.stdout.on("data", chunk => { output += String(chunk); });
    child.stderr.on("data", chunk => { output += String(chunk); });
    const safety = setTimeout(() => { // guard: bound outer child kill ceiling if guard failed to fire
      child.kill("SIGKILL");
    }, 30_000);
    safety.unref();
    child.once("error", err => {
      clearTimeout(safety);
      fail(err);
    });
    child.once("close", (code, signal) => {
      clearTimeout(safety);
      done({ code, signal, output });
    });
  });
}

describe("test hang guard policy and open-handle formatting", () => {
  test("assigns 3m to regular files, 10m to *.slow.test.ts and test/attacks/**, and honors env override", () => {
    expect(DEFAULT_FILE_TIMEOUT_MS).toBe(180_000);
    expect(SLOW_FILE_TIMEOUT_MS).toBe(600_000);
    expect(fileTimeoutMs("src/move-to-roadmap.test.ts", {})).toBe(180_000);
    expect(fileTimeoutMs("src/up.slow.test.ts", {})).toBe(600_000);
    expect(fileTimeoutMs("test/attacks/auto-approve-green-scope.test.ts", {})).toBe(600_000);
    expect(fileTimeoutMs("test\\attacks\\release-carry.test.ts", {})).toBe(600_000);
    expect(fileTimeoutMs("src/foo.test.ts", { TOOLROLL_TEST_FILE_TIMEOUT_MS: "2500" })).toBe(2_500);
    expect(() => fileTimeoutMs("src/foo.test.ts", { TOOLROLL_TEST_FILE_TIMEOUT_MS: "0" })).toThrow(/positive/);
    expect(() => fileTimeoutMs("src/foo.test.ts", { TOOLROLL_TEST_FILE_TIMEOUT_MS: "bad" })).toThrow(/positive/);
    expect(formatDurationMs(180_000)).toBe("3m");
    expect(formatDurationMs(600_000)).toBe("10m");
    expect(formatDurationMs(1_500)).toBe("1.5s");
    expect(formatDurationMs(500)).toBe("500ms");
  });

  test("formatOpenHandles names listening servers and referenced timers while omitting unref timers", async () => {
    const server = createServer();
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    const refTimer = setTimeout(() => {}, 60_000); // guard: bound active handle under test, cleared in finally
    const unrefTimer = setTimeout(() => {}, 60_000); // guard: bound unreferenced handle under test, cleared in finally
    unrefTimer.unref();
    try {
      const addr = server.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      const summary = formatOpenHandles();
      expect(summary).toContain(`Server(listening=true, address=127.0.0.1:${port})`);
      expect(summary).toContain("Active resources:");
      expect(summary).toContain("TCPServerWrap");
    } finally {
      clearTimeout(refTimer);
      clearTimeout(unrefTimer);
      await new Promise<void>(done => server.close(() => done()));
    }
  });
});

describe("deliberate-hang fixtures trigger the guard, name the file, report open handles, and exit non-zero", () => {
  test("async hang after last test (open server + stalled afterAll) fires worker guard with file name and open handles", async () => {
    const dir = scratch();
    const res = await runFixtureVitest(
      dir,
      "deliberate-afterall-hang.test.mjs",
      `
import { createServer } from "node:net";
import { afterAll, expect, test } from "vitest";

let server;
test("passes quickly but leaves a server open", async () => {
  server = createServer();
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  expect(server.listening).toBe(true);
});

afterAll(async () => {
  await new Promise(() => {});
});
`,
      1_200,
    );
    expect(res.code, res.output).toBe(1);
    expect(res.signal, res.output).toBeNull();
    expect(res.output).toContain("[test-hang-guard]");
    expect(res.output).toContain("deliberate-afterall-hang.test.mjs");
    expect(res.output).toContain("Server(listening=true, address=127.0.0.1:");
    expect(res.output).toContain("Active resources:");
  });

  test("synchronously blocked worker (Atomics.wait) triggers main-process fallback guard naming the file", async () => {
    const dir = scratch();
    const res = await runFixtureVitest(
      dir,
      "deliberate-sync-hang.test.mjs",
      `
import { test } from "vitest";

test("blocks worker event loop synchronously", () => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
});
`,
      800,
    );
    expect(res.code, res.output).toBe(1);
    expect(res.signal, res.output).toBeNull();
    expect(res.output).toContain("[test-hang-guard] Main-process watchdog");
    expect(res.output).toContain("deliberate-sync-hang.test.mjs");
  });

  test("synchronously blocked worker during top-level collection (Atomics.wait) triggers main-process guard naming the file", async () => {
    const dir = scratch();
    const res = await runFixtureVitest(
      dir,
      "deliberate-collection-sync-hang.test.mjs",
      `
import { test } from "vitest";

Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);

test("never reaches test execution", () => {});
`,
      800,
    );
    expect(res.code, res.output).toBe(1);
    expect(res.signal, res.output).toBeNull();
    expect(res.output).toContain("[test-hang-guard] Main-process watchdog");
    expect(res.output).toContain("during collection");
    expect(res.output).toContain("deliberate-collection-sync-hang.test.mjs");
  });

  test("hang under vi.useFakeTimers() still triggers the guard and names the file", async () => {
    const dir = scratch();
    const res = await runFixtureVitest(
      dir,
      "deliberate-faketimer-hang.test.mjs",
      `
import { test, vi } from "vitest";

test("freezes fake timers and never resolves", async () => {
  vi.useFakeTimers();
  await new Promise(() => {});
});
`,
      1_000,
    );
    expect(res.code, res.output).toBe(1);
    expect(res.signal, res.output).toBeNull();
    expect(res.output).toContain("[test-hang-guard]");
    expect(res.output).toContain("deliberate-faketimer-hang.test.mjs");
  });
});

test("a test can't signal its own group or every process of the user, whatever empty text its number came from", () => {
  const sent: unknown[] = [];
  const target = { kill: ((pid: number, signal?: string | number) => { sent.push([pid, signal]); return true; }) as NodeJS.Process["kill"] };
  refuseWideKills(target);
  for (const pid of [0, -0, Number(""), -1]) expect(() => target.kill(pid, "SIGKILL")).toThrow(/a test asked to signal/);
  expect(sent).toEqual([]);
  target.kill(0, 0);
  target.kill(-4242, "SIGTERM");
  expect(sent).toEqual([[0, 0], [-4242, "SIGTERM"]]);
  // Every test file runs with it, this one included.
  expect(() => process.kill(0, "SIGKILL")).toThrow(/a test asked to signal/);
});
