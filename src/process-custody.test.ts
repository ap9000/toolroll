/**
 * Whether a process is gone can take a program to answer (toolroll-engine on a Mac, PowerShell on Windows), and everyone
 * waits for the database while one runs under the lock. So it's asked before the save. test/no-programs-in-saves.ts fails
 * a test in which a program really is started and waited for during one; `probes` says the same on a system whose answer
 * takes no program.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import "../test/no-programs-in-saves.js";
import { onRetry } from "../test/sqlite-lock.js";
import { fakePid } from "../test/fake-pid.js";
import { AttemptLost, attemptOpened, saveAttempt } from "./busy-retry.js";
import type { ExecResult } from "./exec.js";
import { AbortedHostLaunch, launchWitnessedRunHost, witnessedRunner } from "./process-custody.js";
import { openStore, shortWriterWait, type Store } from "./store.js";

// Later than this test's own process was born, so that process can't be taken for a newer one with the same number.
const NOW = new Date("2099-01-01T12:00:00.000Z"), at = NOW.toISOString();
const MINE = { runner: "local", incarnation: "me" };
const FINE: ExecResult = { code: 0, stdout: "", stderr: "", timedOut: false, notFound: false };
let dir: string, store: Store, run: number, probes: boolean[], looked: () => void;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "so-process-custody-"));
  store = openStore(join(dir, "orders.db"));
  shortWriterWait(store, 1);
  store.createTask({ id: "custody", title: "Custody" }, NOW);
  const task = store.refFor("built-in", "custody").id;
  store.handle.prepare("INSERT INTO claim (lease_id, task_ref, lease_generation, runner, incarnation, acquired_at, expires_at, heartbeat_at) VALUES ('lease-1', ?, 1, 'local', 'me', ?, ?, ?)")
    .run(task, at, new Date(NOW.getTime() + 60_000).toISOString(), at);
  run = store.startRun({ taskRef: task, leaseId: "lease-1", runner: "local", branch: "task", worktree: dir, now: NOW,
    route: { routeDigest: "legacy", phase: "build", provider: "claude", model: "claude-sonnet-4-6", chosen: "legacy" } });
  probes = [];
  looked = () => {};
  const kill = process.kill.bind(process);
  vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (signal === 0) { probes.push((store.raw() as unknown as { isTransaction: boolean }).isTransaction); looked(); }
    return kill(pid, signal);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The run has an end, and this test's own process stands in for one of it that is still there: only then does a Mac need
 * a program to tell whether the number has been given to another process since. */
const ended = () => store.handle.prepare("UPDATE run SET outcome = 'failed', finished_at = ? WHERE id = ?").run(at, run);
const open = () => store.handle.prepare("SELECT pid FROM run_process WHERE run = ? AND exited_at IS NULL").all(run).map(row => row["pid"]);

const command = () => witnessedRunner(store, run, () => NOW, async (_file, _args, options = {}) => {
  options.beforeSpawn?.();
  options.onSpawn?.(process.pid);
  options.beforeSpawn?.();
  options.onSpawn?.(fakePid(1));
  ended();
  return FINE;
})("tool", []);

test.each(["one this worker opened", "one nobody registered"])("how a command ended is saved without looking at its processes under the lock (%s)", async whose => {
  if (whose === "one this worker opened") attemptOpened(store, run, MINE);
  expect(await command()).toEqual(FINE);
  expect(probes).not.toEqual([]);
  expect(probes).not.toContain(true);
  expect(open(), "the process that's gone is saved as ended, the one still there isn't").toEqual([process.pid]);
});

test("a save that meets another process's lock after its look looks again before the next try, and still not under the lock", async () => {
  attemptOpened(store, run, MINE);
  const other = new DatabaseSync(join(dir, "orders.db"));
  let restore = () => {};
  // The other process takes the lock between the first look and the save it was for.
  looked = () => {
    looked = () => {};
    other.exec("BEGIN IMMEDIATE");
    restore = onRetry(store.raw(), () => other.exec("COMMIT"), 1);
  };
  try {
    expect(await witnessedRunner(store, run, () => NOW, async (_file, _args, options = {}) => {
      options.beforeSpawn?.();
      options.onSpawn?.(process.pid);
      return FINE;
    })("tool", [])).toEqual(FINE);
  } finally { restore(); other.close(); }
  expect(probes).toEqual([false, false]);
  expect(open()).toEqual([process.pid]);
});

test("an attempt another worker took over is lost before anyone looks at its processes, and also when the look itself fails", async () => {
  attemptOpened(store, run, MINE);
  const taken = () => store.handle.prepare("UPDATE claim SET incarnation = 'next'").run();
  const look = vi.fn(() => { taken(); throw new Error("no such program"); });
  await expect(saveAttempt(store, run, "a test", () => NOW, () => {}, look)).rejects.toBeInstanceOf(AttemptLost);
  await expect(saveAttempt(store, run, "a test", () => NOW, () => {}, look)).rejects.toBeInstanceOf(AttemptLost);
  expect(look).toHaveBeenCalledTimes(1);
});

test("the clean-up of a launch that got nowhere is saved without looking at its processes under the lock", async () => {
  const error = await launchWitnessedRunHost(store, run, () => NOW, () => ({
    pid: process.pid, started: "proc:00000000-0000-0000-0000-000000000000:13", releaseGate: () => {}, abortGate: async () => true,
  }), () => { ended(); throw new Error("refused"); }).then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(AbortedHostLaunch);
  expect(probes).not.toEqual([]);
  expect(probes).not.toContain(true);
});
