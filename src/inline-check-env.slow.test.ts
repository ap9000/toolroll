/**
 * Inline check environment harness: runs the real fenced ACP conformance suite (`src/acp-check.slow.test.ts`) through
 * `launchInlineCheck` (the exact helper `builder.ts runVerification` uses) with `checkAccess: "unsandboxed"`, local
 * mode off, and the real `run` command runner. Proves that the inline check's isolated TMPDIR doesn't cause inner
 * fenced launches to deny their own temp root (and that every slow test runs and passes, with none skipped).
 */
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { linuxFenceAvailable, macosFenceAvailable } from "./agent-fence.js";
import { launchInlineCheck, SETUP_ENV_DENYLIST, setupEnvAllowlistFor } from "./builder.js";
import { run, type RunOptions } from "./exec.js";
import { localModeOn } from "./local-owner.js";
import type { ExecutionProfile } from "./scope.js";
import { openStore, type Store } from "./store.js";

const FENCED = macosFenceAvailable() || linuxFenceAvailable();
const REPO_ROOT = resolve(import.meta.dirname, "..");

const UNSANDBOXED_PROFILE: ExecutionProfile = {
  provider: "claude",
  model: "claude-sonnet-4-6",
  permissionArgv: "auto",
  maxTurns: 1,
  repairMaxTurns: 1,
  timeoutSeconds: 300,
  repairTimeoutSeconds: 300,
  repairModel: "inherit",
  checkAccess: "unsandboxed",
  writes: "workspace",
};

type VitestJsonReport = {
  success: boolean;
  numTotalTests: number;
  numPassedTests: number;
  numFailedTests: number;
  numPendingTests: number;
};

let dir: string;
let store: Store;
let runId: number;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "so-inline-check-")));
  store = openStore(join(dir, "state.db"));
  const now = new Date();
  store.createTask({ id: "inline-check-env", title: "Inline check env harness" }, now);
  const ref = store.refFor("built-in", "inline-check-env").id;
  store.placeTask(ref, REPO_ROOT);
  runId = store.startRun({
    taskRef: ref,
    leaseId: "lease-inline-check-env",
    runner: "local",
    branch: "main",
    worktree: REPO_ROOT,
    route: { routeDigest: "legacy", phase: "build", provider: "claude", model: "claude-sonnet-4-6", chosen: "legacy" },
    now,
  });
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test("launchInlineCheck stamps unsandboxed access and passes the inline verification options", async () => {
  expect(localModeOn(store)).toBe(false);
  let seenOptions: RunOptions | undefined;
  const result = await launchInlineCheck({
    store,
    runId,
    profile: UNSANDBOXED_PROFILE,
    runner: async (_file, _args, options) => {
      seenOptions = options;
      return { code: 0, stdout: "ok", stderr: "", timedOut: false, notFound: false };
    },
    file: process.execPath,
    args: ["-v"],
    cwd: REPO_ROOT,
    timeoutMs: 30_000,
    taskBase: "HEAD",
  });
  expect(result.code).toBe(0);
  expect(store.runCheckAccess(runId)).toBe("unsandboxed");
  expect(seenOptions?.processGroup).toBe(true);
  expect(seenOptions?.envAllowlist).toEqual(setupEnvAllowlistFor(store));
  expect(seenOptions?.omitEnv).toEqual(SETUP_ENV_DENYLIST);
  expect(seenOptions?.env?.["TOOLROLL_TASK_BASE"]).toBe("HEAD");
  expect(seenOptions?.env?.["TOOLROLL_DB"]).toMatch(/orders\.db$/);
});

describe.skipIf(!FENCED)("inline check environment (real fence)", () => {
  test("an unsandboxed inline check's TMPDIR sits in a so-cmd- launch folder, which every other launch's fence denies", async () => {
    const result = await launchInlineCheck({
      store, runId, profile: UNSANDBOXED_PROFILE, runner: run,
      file: "/bin/sh", args: ["-c", "printf %s \"$TMPDIR\""], cwd: REPO_ROOT, timeoutMs: 30_000, taskBase: "HEAD",
    });
    expect(result.code, result.stderr).toBe(0);
    expect(basename(result.stdout)).toBe("tmp");
    expect(basename(dirname(result.stdout))).toMatch(/^so-cmd-/);
  });

  test("src/acp-check.slow.test.ts passes with zero skipped tests through the real inline-check launch", async () => {
    expect(localModeOn(store)).toBe(false);
    const jsonFile = join(dir, "vitest-report.json");
    // Put system /bin and /usr/bin first so the nested Vitest worker's approvedTools wraps /bin/bash directly rather
    // than chaining through this outer worker's wrapper script if this file itself was launched under an older check.
    const cleanPath = `/bin${delimiter}/usr/bin${delimiter}${process.env["PATH"] ?? ""}`;
    const result = await launchInlineCheck({
      store,
      runId,
      profile: UNSANDBOXED_PROFILE,
      runner: run,
      file: process.execPath,
      args: [
        join(REPO_ROOT, "node_modules", "vitest", "vitest.mjs"),
        "run",
        "src/acp-check.slow.test.ts",
        "--reporter=json",
        "--outputFile",
        jsonFile,
      ],
      cwd: REPO_ROOT,
      timeoutMs: 300_000,
      taskBase: "HEAD",
      env: { PATH: cleanPath },
    });
    // The nested run's own failures (names and first lines), read from its JSON report: the tail of its output alone
    // is only the "report written" line.
    let failures = "";
    try {
      const nested = JSON.parse(readFileSync(jsonFile, "utf8")) as { testResults?: { assertionResults?: { fullName?: string; status?: string; failureMessages?: string[] }[] }[] };
      failures = (nested.testResults ?? []).flatMap(file => file.assertionResults ?? []).filter(one => one.status === "failed")
        .map(one => `${one.fullName ?? "?"}: ${(one.failureMessages ?? []).join(" | ").slice(0, 1500)}`).join("\n");
    } catch { /* no report */ }
    const detail = `exit=${result.code}\nfailed:\n${failures}\nstdout:\n${result.stdout.slice(-2000)}\nstderr:\n${result.stderr.slice(-2000)}`;
    expect(result.code, detail).toBe(0);
    const report = JSON.parse(readFileSync(jsonFile, "utf8")) as VitestJsonReport;
    expect(report.success, JSON.stringify(report)).toBe(true);
    expect(report.numTotalTests, JSON.stringify(report)).toBeGreaterThanOrEqual(11);
    expect(report.numFailedTests, JSON.stringify(report)).toBe(0);
    expect(report.numPendingTests, JSON.stringify(report)).toBe(0);
    expect(report.numPassedTests, JSON.stringify(report)).toBe(report.numTotalTests);
  }, 360_000);
});
