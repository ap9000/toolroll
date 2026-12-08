import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { resolve } from "node:path";
import { openStore, type Store } from "./store.js";
import { register } from "./runner.js";
import { diagnoseTaskDispatch } from "./dispatch.js";
import { workIndexPage } from "./work-index.js";
import { CODE_READING, NEEDS, hasInternalWords } from "./needs-you.js";
import {
  LAUNCH_BACKOFF_BASE_MS, LAUNCH_BACKOFF_CAP_MS, PERSISTENT_SURFACE_AT, TRANSIENT_FREE_TRIES, TRANSIENT_SURFACE_AT,
  clearLaunchFailures, launchBackoffMs, launchHoldOwner, launchStreakOf, noteLaunchFailure,
} from "./launch-failures.js";

// The live 0.9.152 worker: one task's launch failed "(git)" thousands of times, every pass, while its page said
// "Building" and nobody was told. A failed launch now backs off, says why, and asks a person once.
const T0 = new Date("2026-12-08T06:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const REPO = resolve("/repo/launch");
const NESTED = "/pool/standing-orders/toolroll-t-a-0123abcd could not be inspected (Toolroll won't run git here: the checkout contains a nested repository)";

describe("launch failures never loop", () => {
  let store: Store;
  let taskRef: number;
  const notes = () => store.handle.prepare("SELECT subject, body FROM notification WHERE kind = 'launch-blocked'").all();

  beforeEach(() => {
    store = openStore(":memory:");
    register(store, { name: "runner-a", host: "test", capacity: 2, repos: [REPO], now: T0, newToken: () => "tok" });
    store.createTask({ id: "t-a", title: "a task whose checkout git refuses" }, T0);
    taskRef = store.refFor("built-in", "t-a").id;
    store.placeTask(taskRef, REPO);
  });
  afterEach(() => store.close());

  test("the same persistent failure backs off, doubling, then waits on a person once, with its words and Try again", () => {
    let now = T0;
    for (let count = 1; count < PERSISTENT_SURFACE_AT; count++) {
      const verdict = noteLaunchFailure(store, { taskRef, taskId: "t-a", reason: "git", message: NESTED }, now);
      expect(verdict).toEqual({ kind: "backoff", count, until: new Date(now.getTime() + launchBackoffMs(count)) });
      // Held: nothing claims it until the wait is over.
      expect(store.activeHolds(taskRef, now)).toMatchObject([{ ownerKind: "backoff", ownerId: launchHoldOwner(taskRef) }]);
      const read = diagnoseTaskDispatch(store, "t-a", now);
      expect(read).toMatchObject({ code: "retry-scheduled", condition: "retrying" });
      expect(read?.detail).toContain("nested repository");
      now = new Date(now.getTime() + launchBackoffMs(count));
      expect(store.activeHolds(taskRef, now)).toEqual([]);
    }
    expect(notes()).toEqual([]);

    const stopped = noteLaunchFailure(store, { taskRef, taskId: "t-a", reason: "git", message: NESTED }, now);
    expect(stopped).toEqual({ kind: "needs-you", count: PERSISTENT_SURFACE_AT, paged: true });
    expect(store.activeHolds(taskRef, at(365 * 86_400_000))).toMatchObject([{ ownerId: launchHoldOwner(taskRef), until: null }]);
    // Said once: the message, the task page, and Needs you, each with git's own reason and the one way on.
    expect(notes()).toHaveLength(1);
    expect(String(notes()[0]?.["body"])).toContain("nested repository");
    const read = diagnoseTaskDispatch(store, "t-a", now);
    expect(read).toMatchObject({ code: "launch-blocked", condition: "waiting", action: "unhold", summary: "Can't start" });
    expect(read?.detail).toContain("nested repository");
    expect(CODE_READING["launch-blocked"]).toMatchObject({ stage: "needs-you", need: "launch", act: "unhold" });
    expect(NEEDS.launch.action).toEqual({ code: "unhold", label: "Try again" });
    const row = workIndexPage(store, now, { principal: "operator", repos: [REPO] }).items.find(one => one.rootId === "t-a")!;
    expect(row.status).toMatchObject({ label: "Needs you", views: expect.arrayContaining(["needs-you"]) });
    expect(row.status.detail).toContain("nested repository");
    expect(hasInternalWords(row.status.detail ?? "")).toBe(false);
    expect(row.primaryAction).toMatchObject({ code: "unhold", label: "Try again" });

    // A later report of the same failure (another lane) says nothing new.
    expect(noteLaunchFailure(store, { taskRef, taskId: "t-a", reason: "git", message: NESTED }, at(3_600_000))).toMatchObject({ kind: "needs-you", paged: false });
    expect(notes()).toHaveLength(1);

    // Try again: the hold goes, and the streak starts over (one more recovery, one more backoff ladder).
    expect(store.unhold(taskRef, {}, at(3_700_000))).toBe(true);
    expect(store.activeHolds(taskRef, at(3_700_000))).toEqual([]);
    expect(launchStreakOf(store, taskRef)).toBeNull();
    expect(noteLaunchFailure(store, { taskRef, taskId: "t-a", reason: "git", message: NESTED }, at(3_800_000))).toMatchObject({ kind: "backoff", count: 1 });
  });

  test("the wait doubles from its base and never passes its cap", () => {
    expect([1, 2, 3, 4].map(launchBackoffMs)).toEqual([1, 2, 4, 8].map(times => times * LAUNCH_BACKOFF_BASE_MS));
    expect(launchBackoffMs(40)).toBe(LAUNCH_BACKOFF_CAP_MS);
  });

  test("contention is retried at once a few times, then backs off, and only a long run of it asks a person", () => {
    let now = T0;
    for (let count = 1; count <= TRANSIENT_FREE_TRIES; count++) {
      expect(noteLaunchFailure(store, { taskRef, taskId: "t-a", reason: "in-use", message: "busy" }, now)).toEqual({ kind: "retry", count });
      expect(store.activeHolds(taskRef, now)).toEqual([]);
    }
    for (let count = TRANSIENT_FREE_TRIES + 1; count < TRANSIENT_SURFACE_AT; count++) {
      const verdict = noteLaunchFailure(store, { taskRef, taskId: "t-a", reason: "in-use", message: "busy" }, now);
      expect(verdict).toMatchObject({ kind: "backoff", count });
      if (verdict.kind === "backoff") now = verdict.until;
    }
    expect(noteLaunchFailure(store, { taskRef, taskId: "t-a", reason: "in-use", message: "busy" }, now)).toMatchObject({ kind: "needs-you", count: TRANSIENT_SURFACE_AT, paged: true });
  });

  test("contention while a real failure's streak runs neither counts nor resets it; a different real failure starts over", () => {
    noteLaunchFailure(store, { taskRef, taskId: "t-a", reason: "git", message: NESTED }, T0);
    noteLaunchFailure(store, { taskRef, taskId: "t-a", reason: "git", message: NESTED }, at(30_000));
    for (const reason of ["in-use", "no-claim", "not-yours", "runner-custody"]) {
      expect(noteLaunchFailure(store, { taskRef, taskId: "t-a", reason, message: "raced" }, at(40_000))).toEqual({ kind: "ignored" });
    }
    expect(launchStreakOf(store, taskRef)).toMatchObject({ reason: "git", count: 2 });
    expect(noteLaunchFailure(store, { taskRef, taskId: "t-a", reason: "dirty", message: "changes left" }, at(200_000))).toMatchObject({ kind: "backoff", count: 1 });
  });

  test("a launch that got as far as its agent ends the streak; a hold still in force is left alone", () => {
    noteLaunchFailure(store, { taskRef, taskId: "t-a", reason: "git", message: NESTED }, T0);
    clearLaunchFailures(store, taskRef, at(1_000));
    expect(store.activeHolds(taskRef, at(1_000))).toHaveLength(1);
    clearLaunchFailures(store, taskRef, at(60_000));
    expect(launchStreakOf(store, taskRef)).toBeNull();
    expect(noteLaunchFailure(store, { taskRef, taskId: "t-a", reason: "git", message: NESTED }, at(70_000))).toMatchObject({ kind: "backoff", count: 1 });
  });
});
