/**
 * The follow-up beat (follow-up-beat.ts): the store-wide parts run once per process and database however many project
 * loops beat (0.9.152 ran the whole-store pass in every loop every 5 s, and the worker's loop blocked for a second at a
 * time), each part under its own claim, while each loop checks its own project's results without any claim, so one
 * project's long check or one slow part never holds the others.
 */
import { expect, test } from "vitest";
import { joinFollowUps, SLOW_EVERY_MS } from "./follow-up-beat.js";

test("eleven project loops run each store-wide part once per beat, and one part that waits never holds another", () => {
  let now = 1_000_000;
  const clock = () => now;
  const db = `/tmp/follow-up-beat-${Math.random()}/orders.db`;
  const loops = Array.from({ length: 11 }, (_, i) => joinFollowUps(db, [`/p/${i}`], clock));
  const core = loops.map(one => one.claimPart("core", 5_000));
  expect(core.filter(one => one !== null)).toHaveLength(1);
  // A loop holds "lands" (a long local land): another loop still runs "core" on the next beat, and "slow" on its own.
  const lands = loops[3]!.claimPart("lands", 5_000);
  expect(lands).not.toBeNull();
  core[0]!();
  now += 5_000;
  expect(loops[5]!.claimPart("lands", 5_000)).toBeNull();
  const next = loops[5]!.claimPart("core", 5_000);
  expect(next).not.toBeNull();
  next!();
  const slow = loops[7]!.claimPart("slow", SLOW_EVERY_MS);
  expect(slow).not.toBeNull();
  slow!();
  now += 5_000;
  expect(loops[8]!.claimPart("slow", SLOW_EVERY_MS)).toBeNull();
  // A part released after a failure is run again on the next beat.
  lands!();
  expect(loops[8]!.claimPart("lands", 5_000)).not.toBeNull();
});

test("each loop checks only its own project; a project no loop watches is checked by the orphans part", () => {
  const db = `/tmp/follow-up-beat-${Math.random()}/orders.db`;
  const a = joinFollowUps(db, ["/p/a", "/real/a"]), b = joinFollowUps(db, ["/p/b"]);
  expect([a.mine("/p/a"), a.mine("/real/a"), a.mine("/p/b"), a.mine(null)]).toEqual([true, true, false, false]);
  expect([a.orphan("/p/a"), a.orphan("/p/b"), a.orphan("/p/gone"), a.orphan(null)]).toEqual([false, false, true, true]);
  b.leave();
  expect(a.orphan("/p/b")).toBe(true);
  // A test's in-memory store is its own: its loop checks everything and runs every part itself.
  const memory = joinFollowUps(":memory:", ["/p/a"]);
  expect([memory.mine("/p/b"), memory.orphan("/p/b"), memory.claimPart("core", 5_000) !== null, memory.claimPart("core", 5_000) !== null]).toEqual([true, false, true, true]);
});
