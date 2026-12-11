import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";
import { laneFiles } from "./scripts/ci-shards.mjs";
import TimedSequencer from "./test/shard-sequencer.js";

/** TOOLROLL_TEST_LANE=macos: only the macOS lane's files (scripts/ci-shards.mjs LANES; CI's macOS shards run it, Linux
 * runs everything). Unset or `all`: the whole suite. */
const lane = process.env["TOOLROLL_TEST_LANE"];

export default defineConfig({
  test: {
    provide: { custodySeed: process.env["TOOLROLL_CUSTODY_SEED"] ?? "" },
    // Review snapshots under output/ are artifacts, never runnable suites. The attack suite (test/attacks) runs with
    // everything else, and on its own through its config there.
    include: lane === undefined || lane === "" || lane === "all" ? ["src/**/*.test.ts", "test/attacks/**/*.test.ts"] : laneFiles(import.meta.dirname, lane),
    setupFiles: ["./test/setup-state.ts", "./test/file-hang-guard.ts"],
    // The run's own temp root first (every worker inherits it; the teardown removes it), then the build.
    globalSetup: ["./test/temp-root.ts", "./test/ensure-build.ts"],
    // These files launch real processes (git, bwrap, toolroll-engine, SQLite writers): leave one core free on both
    // local machines and CI runners (3 on 4-core ubuntu-24.04, 2 on 3-core macos-latest), capped at 2–8 workers.
    // VITEST_MAX_WORKERS sets it.
    maxWorkers: Number(process.env["VITEST_MAX_WORKERS"]) || Math.min(8, Math.max(2, availableParallelism() - 1)),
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
