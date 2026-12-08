/**
 * The follow-up pass runs once per process and database however many project loops beat (follow-up-beat.ts): 0.9.152
 * ran the whole-store pass once per project every 5 s, and the worker's loop blocked for a second at a time.
 */
import { expect, test } from "vitest";
import { followUpTurn, SLOW_EVERY_MS } from "./follow-up-beat.js";

test("eleven project loops beating together run one follow-up pass, and each moves its cards once it settled something", () => {
  let now = 1_000_000;
  const clock = () => now;
  const db = `/tmp/follow-up-beat-${Math.random()}/orders.db`;
  const turns = Array.from({ length: 11 }, () => followUpTurn(db, 5_000, clock));
  expect(turns.filter(one => one.lead)).toHaveLength(1);
  expect(turns[0]).toMatchObject({ lead: true, slow: true, settled: 0 });
  // While it runs, and within the beat once it is done, nobody else runs it.
  now += 2_000;
  expect(followUpTurn(db, 5_000, clock).lead).toBe(false);
  turns[0]!.done(3);
  expect(followUpTurn(db, 5_000, clock)).toMatchObject({ lead: false, settled: 3 });
  // The next beat leads again; the slow reads wait for their own minute.
  now += 3_000;
  const next = followUpTurn(db, 5_000, clock);
  expect(next).toMatchObject({ lead: true, slow: false });
  next.done(0);
  now += SLOW_EVERY_MS;
  const slow = followUpTurn(db, 5_000, clock);
  expect(slow).toMatchObject({ lead: true, slow: true, settled: 3 });
  slow.done(0);
  // Another database, and a test's in-memory one, have their own passes.
  expect(followUpTurn(`${db}-other`, 5_000, clock).lead).toBe(true);
  expect(followUpTurn(":memory:", 5_000, clock).lead).toBe(true);
  expect(followUpTurn(":memory:", 5_000, clock).lead).toBe(true);
});

test("a pass that failed lets the next beat run it", () => {
  let now = 5_000_000;
  const db = `/tmp/follow-up-beat-${Math.random()}/orders.db`;
  const first = followUpTurn(db, 5_000, () => now);
  // The watch loop calls done in a finally, whatever the pass threw.
  first.done(0);
  now += 5_000;
  expect(followUpTurn(db, 5_000, () => now).lead).toBe(true);
});
