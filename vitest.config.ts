import { readFileSync } from "node:fs";
import { availableParallelism, freemem, loadavg } from "node:os";
import { join } from "node:path";
import { planWorkers } from "./scripts/ci-timings.mjs";
import { defineConfig } from "vitest/config";
import { laneFiles } from "./scripts/ci-shards.mjs";
import TimedSequencer from "./test/shard-sequencer.js";

// The isolated CI runner has no base checkout. Its trusted harness supplies both trees' selection.
const lane = process.env["TOOLROLL_TEST_LANE"];
const macPr = lane === "macos-pr" && process.env["CI"] === "true";

function defaultWorkers(): number {
  if (macPr) return planWorkers(lane).darwin;
  const cores = availableParallelism();
  if (process.env["CI"] || process.env["GITHUB_ACTIONS"] || process.env["TOOLROLL_RELEASE_BUILD"] || lane) {
    return Math.min(8, Math.max(2, cores - 1));
  }
  // Budget for six concurrent local checks, allowing a GiB per fork for imports and child processes.
  const free = Math.min(cores - (loadavg()[0] ?? 0), freemem() / 2 ** 30);
  return Math.max(2, Math.min(8, Math.floor(free / 6)));
}

export default defineConfig({
  test: {
    provide: { custodySeed: process.env["TOOLROLL_CUSTODY_SEED"] ?? "" },
    // Review snapshots under output/ are artifacts, never runnable suites. The attack suite (test/attacks) runs with
    // everything else, and on its own through its config there.
    include: lane === undefined || lane === "" || lane === "all" ? ["src/**/*.test.ts", "test/attacks/**/*.test.ts"]
      : macPr ? JSON.parse(readFileSync(join(import.meta.dirname, ".macos-pr.json"), "utf8")) as string[]
      : laneFiles(import.meta.dirname, lane),
    setupFiles: ["./test/setup-state.ts", "./test/file-hang-guard.ts", "./test/no-wide-kill.ts", "./test/no-programs-in-saves.ts"],
    // The run's own temp root first (every worker inherits it; the teardown removes it), then the build.
    globalSetup: ["./test/temp-root.ts", "./test/ensure-build.ts"],
    maxWorkers: Number(process.env["VITEST_MAX_WORKERS"]) || defaultWorkers(),
    // Forks with per-file isolation stay: setup-state.ts points each file's
    // process.env at its own database, and modules keep per-process caches
    // (attestations, prepared statements) that must not leak between files.
    pool: "forks",
    isolate: true,
    // The suite exercises real SQLite files, git repositories, and child
    // processes. Shared CI runners, and every core busy when the files run
    // in parallel, can legitimately take more than Vitest's five-second
    // unit-test default without the underlying operation hanging.
    testTimeout: 90_000,
    // Bound beforeAll/afterAll/beforeEach/afterEach hooks and pool/process teardown so a leaked handle or stuck hook
    // fails loudly instead of hanging a test run indefinitely (rm-164).
    hookTimeout: 60_000,
    teardownTimeout: 60_000,
    // Timing-balanced shards and longest files first (test/shard-sequencer.ts, test/timings.json).
    sequence: { sequencer: TimedSequencer },
  },
});
