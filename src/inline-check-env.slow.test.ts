/** Inline verification uses a recorded linked checkout and its own temporary folder.
 * The guard hides Toolroll's installation, including its test runner. */
import { boundCheckout } from "../test/bound-checkout.js";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { linuxFenceAvailable, macosFenceAvailable } from "./agent-fence.js";
import { launchInlineCheck, SETUP_ENV_DENYLIST, setupEnvAllowlistFor } from "./builder.js";
import { run, type RunOptions } from "./exec.js";
import { localModeOn } from "./local-owner.js";
import type { ExecutionProfile } from "./scope.js";
import { openStore, type Store } from "./store.js";

const FENCED = macosFenceAvailable() || linuxFenceAvailable();
let checkout: string;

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
  fencePolicy: 3,
  writes: "anywhere",
  network: { version: 1, mode: "open", hosts: [], loopback: "any" },
};

let dir: string;
let store: Store;
let runId: number;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "so-inline-check-")));
  store = openStore(join(dir, "state", "orders.db"));
  const repo = join(dir, "repo");
  checkout = boundCheckout(store, repo, join(dir, "state", "worktrees", "repo", "inline-00000001"));
  const now = new Date();
  store.createTask({ id: "inline-check-env", title: "Inline check env harness" }, now);
  const ref = store.refFor("built-in", "inline-check-env").id;
  store.placeTask(ref, repo);
  runId = store.startRun({
    taskRef: ref,
    leaseId: "lease-inline-check-env",
    runner: "local",
    branch: "task",
    worktree: checkout,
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
    cwd: checkout,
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
  test("a check that passes without reading the handshake passes", async () => {
    const result = await launchInlineCheck({
      store, runId, profile: UNSANDBOXED_PROFILE, runner: run, stdin: "x".repeat(2_000_000),
      file: "/bin/sh", args: ["-c", "test -d ."], cwd: checkout, timeoutMs: 30_000, taskBase: "HEAD",
    });
    expect([result.code, result.stderr]).toEqual([0, ""]);
  });

  test("an unsandboxed inline check's TMPDIR sits in a so-cmd- launch folder, which every other launch's fence denies", async () => {
    const result = await launchInlineCheck({
      store, runId, profile: UNSANDBOXED_PROFILE, runner: run,
      file: "/bin/sh", args: ["-c", "printf %s \"$TMPDIR\""], cwd: checkout, timeoutMs: 30_000, taskBase: "HEAD",
    });
    expect(result.code, result.stderr).toBe(0);
    expect(basename(result.stdout)).toBe("tmp");
    expect(basename(dirname(result.stdout))).toMatch(/^so-cmd-/);
  });

  test("a self-contained project suite can use its own temp folder through the guarded inline launch with no skipped tests", async () => {
    expect(localModeOn(store)).toBe(false);
    // A nested ACP suite requires a second Seatbelt profile, which macOS cannot apply.
    // Exercise the child test process and its real filesystem access without importing Toolroll.
    const file = join(checkout, "inline.test.mjs");
    writeFileSync(file, `
      import { test } from "node:test";
      import assert from "node:assert/strict";
      import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
      import { tmpdir } from "node:os";
      import { basename, dirname, join } from "node:path";
      const env = process.env;
      test("task base", () => assert.equal(env.TOOLROLL_TASK_BASE, "HEAD"));
      test("recorded checkout", () => assert.equal(process.cwd(), ${JSON.stringify(checkout)}));
      test("checkout writes", () => writeFileSync("result", "ok"));
      test("private launch", () => assert.match(basename(dirname(tmpdir())), /^so-cmd-/));
      test("temp folder", () => assert.equal(basename(tmpdir()), "tmp"));
      test("TMP", () => assert.equal(env.TMP, tmpdir()));
      test("TEMP", () => assert.equal(env.TEMP, tmpdir()));
      test("shell temp prefix", () => assert.equal(env.TMPPREFIX, join(tmpdir(), "zsh")));
      test("child temp files", () => {
        const path = join(mkdtempSync(join(tmpdir(), "inner-")), "input");
        writeFileSync(path, "ok");
        assert.equal(readFileSync(path, "utf8"), "ok");
      });
      test("child database", () => assert.match(basename(dirname(env.TOOLROLL_DB)), /^toolroll-check-/));
      test("legacy database name", () => assert.equal(env.STANDING_ORDERS_DB, env.TOOLROLL_DB));
      test("supervisor database stays private", () => assert.throws(() => readFileSync(${JSON.stringify(store.databaseFile())})));
    `);
    const result = await launchInlineCheck({
      store, runId, profile: UNSANDBOXED_PROFILE, runner: run,
      file: process.execPath, args: ["--test", "--test-reporter=tap", file],
      cwd: checkout, timeoutMs: 300_000, taskBase: "HEAD",
    });
    const detail = `${result.stdout}\n${result.stderr}`;
    expect(result.code, detail).toBe(0);
    expect(result.stdout).toMatch(/^# tests 12$/m);
    expect(result.stdout).toMatch(/^# pass 12$/m);
    for (const key of ["fail", "cancelled", "skipped", "todo"]) {
      expect(result.stdout).toMatch(new RegExp(`^# ${key} 0$`, "m"));
    }
  }, 360_000);
});
