import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { resolve } from "node:path";
import { closeStillRestarting, noteRestarted, noteStillRestarting, RESTARTED_NOTICE_EVERY_MS, STILL_RESTARTING_AFTER_MS } from "./builder-notice.js";
import { openStore, type Store } from "./store.js";

const REPO = resolve("builder-notice-project");
const T0 = new Date("2026-11-29T12:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);

describe("the outbox's word on a builder that restarts itself", () => {
  let store: Store;
  beforeEach(() => { store = openStore(":memory:"); });
  afterEach(() => store.close());
  const notices = () => store.raw().prepare("SELECT subject, push_class, project FROM notification WHERE kind = 'builder-restart' ORDER BY id").all()
    .map(row => ({ subject: String(row["subject"]), push: row["push_class"], project: row["project"] }));

  test("restarted automatically is said only once recovery succeeded, once an hour for a project, never as a ping", () => {
    // Back within a minute: not "still restarting", and one "restarted automatically" once it holds its lease.
    expect(noteStillRestarting(store, { repo: REPO, stoppedAt: T0, now: at(60_000) })).toBe(false);
    expect(noteRestarted(store, { repo: REPO, stoppedAt: T0, now: at(61_000) })).toBe(true);
    expect(notices()).toEqual([{ subject: expect.stringMatching(/^Builder for builder-notice-project stopped at .+; restarted automatically$/), push: null, project: REPO }]);
    // Another blip ten minutes later: not news.
    expect(noteRestarted(store, { repo: REPO, stoppedAt: at(600_000), now: at(610_000) })).toBe(false);
    // An hour after the last notice: said again.
    expect(noteRestarted(store, { repo: REPO, stoppedAt: at(RESTARTED_NOTICE_EVERY_MS + 61_000), now: at(RESTARTED_NOTICE_EVERY_MS + 62_000) })).toBe(true);
    expect(notices()).toHaveLength(2);
  });

  test("a builder not back after three minutes is said to be still restarting, once; its recovery always closes it", () => {
    noteRestarted(store, { repo: REPO, stoppedAt: at(-120_000), now: at(-60_000) });
    expect(noteStillRestarting(store, { repo: REPO, stoppedAt: T0, now: at(STILL_RESTARTING_AFTER_MS) })).toBe(true);
    expect(noteStillRestarting(store, { repo: REPO, stoppedAt: T0, now: at(STILL_RESTARTING_AFTER_MS + 60_000) })).toBe(false);
    // Within the hour's limit, and still said: this stop was said to be still restarting.
    expect(noteRestarted(store, { repo: REPO, stoppedAt: T0, now: at(STILL_RESTARTING_AFTER_MS + 120_000) })).toBe(true);
    expect(notices().map(one => one.subject.replace(/stopped at .+?;/, "stopped at T;"))).toEqual([
      "Builder for builder-notice-project stopped at T; restarted automatically",
      "Builder for builder-notice-project stopped at T; still restarting",
      "Builder for builder-notice-project stopped at T; restarted automatically",
    ]);
  });

  // Adversarial: never "restarted" for a builder that didn't come back, and nothing to close without an open stop.
  test("a stop that never recovers is never said to have restarted; a later start closes only an open one", () => {
    expect(noteStillRestarting(store, { repo: REPO, stoppedAt: T0, now: at(STILL_RESTARTING_AFTER_MS) })).toBe(true);
    expect(notices().map(one => one.subject)).toEqual([expect.stringMatching(/still restarting$/)]);
    // Another project's start closes nothing here.
    expect(closeStillRestarting(store, resolve("another-project"), at(600_000))).toBe(false);
    // The worker that was restarting it ended; the next one's start (its lease held) closes this project's stop.
    expect(closeStillRestarting(store, REPO, at(600_000))).toBe(true);
    expect(notices().map(one => one.subject)).toEqual([expect.stringMatching(/still restarting$/), expect.stringMatching(/restarted automatically$/)]);
    // Closed already: nothing more.
    expect(closeStillRestarting(store, REPO, at(700_000))).toBe(false);
    expect(notices()).toHaveLength(2);
  });
});
