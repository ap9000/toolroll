/**
 * Self-healing, item 3: which stopped project loops are started again, and when a relaunch must wait or give up.
 * The admission reads a real store: every "no" here is a case where recovery must NOT happen.
 */
import { describe, expect, test, beforeEach } from "vitest";
import { openStore, type Store } from "./store.js";
import { drainRunnerIfCurrent, register, registerRunnerIfIdle, removeRunnerRepoAuthed, retireRunnerIfCurrent } from "./runner.js";
import { installUpdateGate, removeUpdateGate } from "./update-gate.js";
import { recordBuilderWish } from "./builder-restart.js";
import { LOOP_RELAUNCH_MAX_MS, loopEndRecovery, relaunchAdmission, relaunchDelayMs, type LoopEnd } from "./loop-recovery.js";

const T0 = new Date("2026-11-29T05:00:00Z");
const REPO = "/repo/heal";

describe("which stopped loops are relaunched", () => {
  const cases: [string, LoopEnd, boolean, "relaunch" | "fatal" | "done"][] = [
    ["a loop that finished its bounded run", { ok: true }, false, "done"],
    ["a lease another owner took", { ok: false, reason: "lease-lost", lost: "taken" }, false, "relaunch"],
    ["a lease whose late renewal an update refused", { ok: false, reason: "lease-lost", lost: "paused" }, false, "relaunch"],
    ["a lease record that is gone (admission decides)", { ok: false, reason: "lease-lost", lost: "missing" }, false, "relaunch"],
    ["a rotated credential", { ok: false, reason: "lease-lost", lost: "bad-token" }, false, "fatal"],
    ["a retired runner", { ok: false, reason: "lease-lost", lost: "retired" }, false, "fatal"],
    ["an expired credential", { ok: false, reason: "lease-lost", lost: "expired" }, false, "fatal"],
    ["a renewal that failed some other way", { ok: false, reason: "lease-lost", lost: "error" }, false, "fatal"],
    ["a loop that failed on a busy database", { ok: false, reason: "loop-failed", busy: true }, false, "relaunch"],
    ["a loop that failed some other way (corruption, a bug)", { ok: false, reason: "loop-failed" }, false, "fatal"],
    ["reconciliation that failed on a busy database", { ok: false, reason: "reconciliation-failed", busy: true }, false, "relaunch"],
    ["reconciliation that failed some other way", { ok: false, reason: "reconciliation-failed" }, false, "fatal"],
    ["a start whose project another live watch holds", { ok: false, reason: "watch-busy" }, false, "fatal"],
    ["a relaunch whose project another live watch still holds: wait more, never take it", { ok: false, reason: "watch-busy" }, true, "relaunch"],
    ["a loop whose cleanup did not finish (its lanes may still run)", { ok: false, reason: "loop-failed", busy: true, cleanupIncomplete: true }, true, "fatal"],
    ["a loop whose shutdown final writes could not commit", { ok: false, reason: "shutdown-failed", busy: true }, false, "fatal"],
  ];
  test.each(cases)("%s", (_name, end, relaunching, expected) => {
    expect(loopEndRecovery(end, relaunching)).toBe(expected);
  });

  test("the backoff doubles from its first wait and never passes 30 s", () => {
    expect([0, 1, 2, 3, 4, 5, 6].map(attempt => relaunchDelayMs(attempt))).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
    expect(relaunchDelayMs(400)).toBe(LOOP_RELAUNCH_MAX_MS);
    expect(relaunchDelayMs(0, 50)).toBe(50);
  });
});

describe("relaunch admission, read fresh from the store", () => {
  let store: Store;
  let token: string;
  beforeEach(() => {
    store = openStore(":memory:");
    token = register(store, { name: "w-1", host: "here", repos: [REPO], now: T0 }).token;
  });

  test("an admitted project on a running builder goes", () => {
    expect(relaunchAdmission(store, "w-1", REPO, T0)).toBe("go");
  });

  test("an app update holding admission waits, and goes once it is lifted", () => {
    installUpdateGate(store.raw(), "00000000-0000-4000-8000-000000000002");
    expect(relaunchAdmission(store, "w-1", REPO, T0)).toBe("update");
    removeUpdateGate(store.raw(), "00000000-0000-4000-8000-000000000002");
    expect(relaunchAdmission(store, "w-1", REPO, T0)).toBe("go");
  });

  test("this worker's own drain waits", () => {
    expect(drainRunnerIfCurrent(store, "w-1", token, T0, new Date(T0.getTime() + 60_000))).toBe(true);
    expect(relaunchAdmission(store, "w-1", REPO, T0)).toBe("drain");
  });

  test("a person's recorded stop waits", () => {
    recordBuilderWish(store, "stopped", "alex", "0.0.0", T0);
    expect(relaunchAdmission(store, "w-1", REPO, T0)).toBe("stopped");
    recordBuilderWish(store, "running", "alex", "0.0.0", T0);
    expect(relaunchAdmission(store, "w-1", REPO, T0)).toBe("go");
  });

  test("a removed (unbound) project is gone", () => {
    expect(removeRunnerRepoAuthed(store, { name: "w-1", token, repo: REPO }, T0)).toMatchObject({ ok: true });
    expect(relaunchAdmission(store, "w-1", REPO, T0)).toBe("gone");
  });

  test("a retired or missing runner is an identity failure, never a relaunch", () => {
    expect(relaunchAdmission(store, "nobody", REPO, T0)).toBe("identity");
    expect(retireRunnerIfCurrent(store, "w-1", token, T0)).toEqual({ ok: true });
    expect(relaunchAdmission(store, "w-1", REPO, T0)).toBe("identity");
  });

  test("a deferred adoption repo bound on the runner is admitted for relaunch until unbound", () => {
    const deferredRepo = "/repo/offline-adoption";
    const reg = registerRunnerIfIdle(store, { name: "w-deferred", host: "here", repos: [], deferredRepos: [deferredRepo], now: T0 });
    expect(reg.ok).toBe(true);
    if (!reg.ok) return;
    expect(relaunchAdmission(store, "w-deferred", deferredRepo, T0)).toBe("go");
    expect(removeRunnerRepoAuthed(store, { name: "w-deferred", token: reg.token, repo: deferredRepo }, T0)).toMatchObject({ ok: true });
    expect(relaunchAdmission(store, "w-deferred", deferredRepo, T0)).toBe("gone");
  });
});
