import { describe, expect, test } from "vitest";
import type { EvidencePair } from "../evidence-pair.js";
import type { Artifact } from "../store.js";
import { beforeAfterOf, type SavedShots } from "./before-after.js";

/** A build's saved screenshots, named by file: artifact 101 is build 1's first. */
const saved = (run: number, names: string[], unread = false): SavedShots => ({
  shots: names.map((name, index) => ({ caption: `evidence/${name}`, path: `evidence/${name}`, artifact: { id: run * 100 + index + 1, capture: "validated png)", bytesStored: 1 } as Artifact })),
  unread,
});
const side = (run: number, status: "passed" | "failed") => ({ run, head: String(run).repeat(40), status, via: "build" as const, screenshots: [] });
const pair = (reading: EvidencePair["reading"], after: number | null, latestRun: number): EvidencePair => ({
  id: 1, familyRoot: "t", before: side(1, "failed"), receiptDigest: "d", commandDigest: "c", savedBy: "sam", savedAt: "2026-12-27T00:00:00.000Z",
  after: after === null ? null : side(after, "passed"), latestHead: String(latestRun).repeat(40), latestRun, reading,
});
/** Each comparison as [build, file] on both sides and its reading: the exact pictures the phone shows. */
const shown = (run: number, pairs: EvidencePair[], builds: Record<number, SavedShots>) =>
  beforeAfterOf(run, builds[run]!, pairs, id => builds[id]!).map(one =>
    [one.before && [one.before.run, one.before.shot.path.slice(9)], one.after && [one.after.run, one.after.shot.path.slice(9)], one.reading, ...(one.unread ? ["unread"] : [])]);

describe("beforeAfterOf", () => {
  test("a picture named before is never the after side, with or without its other half", () => {
    const both = ["cart-before.png", "cart-fixed.png"];
    expect(shown(2, [pair("fixed", 2, 2)], { 1: saved(1, both), 2: saved(2, both) }))
      .toEqual([[[1, "cart-fixed.png"], [2, "cart-fixed.png"], "fixed"]]);
    // Nothing but a "before" in the newest build: it saved no picture of how it looks now.
    expect(shown(2, [pair("fixed", 2, 2)], { 1: saved(1, ["cart.png"]), 2: saved(2, ["cart-before.png"]) }))
      .toEqual([[[1, "cart.png"], null, "fixed"]]);
  });

  test("screens that don't match by file or name are never paired", () => {
    expect(shown(2, [pair("fixed", 2, 2)], { 1: saved(1, ["settings.png"]), 2: saved(2, ["checkout.png"]) })).toEqual([]);
    // One screen matches; the rest of either build stays out.
    expect(shown(2, [pair("fixed", 2, 2)], { 1: saved(1, ["settings.png", "cart-before.png"]), 2: saved(2, ["checkout.png", "cart-after.png"]) }))
      .toEqual([[[1, "cart-before.png"], [2, "cart-after.png"], "fixed"]]);
    // Bare "before" and "after" are the two sides of one screen; two names of nothing else in common aren't.
    expect(shown(2, [pair("fixed", 2, 2)], { 1: saved(1, ["before.png"]), 2: saved(2, ["after.png"]) }))
      .toEqual([[[1, "before.png"], [2, "after.png"], "fixed"]]);
  });

  test("a newer build that nobody checked shows its own picture, never the checked build's", () => {
    const outOfDate = pair("out-of-date", 2, 3), cart = ["cart.png"];
    expect(shown(3, [outOfDate], { 1: saved(1, cart), 2: saved(2, cart), 3: saved(3, cart) }))
      .toEqual([[[1, "cart.png"], [3, "cart.png"], "out-of-date"]]);
    expect(shown(3, [outOfDate], { 1: saved(1, cart), 2: saved(2, cart), 3: saved(3, ["menu.png"]) })).toEqual([]);
    expect(shown(3, [outOfDate], { 1: saved(1, cart), 2: saved(2, cart), 3: saved(3, []) }))
      .toEqual([[[1, "cart.png"], null, "out-of-date"]]);
    // The checked build's own page still compares its own picture.
    expect(shown(2, [outOfDate], { 1: saved(1, cart), 2: saved(2, cart), 3: saved(3, cart) }))
      .toEqual([[[1, "cart.png"], [2, "cart.png"], "out-of-date"]]);
    // A check that changed says the two can't be compared, so they aren't.
    expect(shown(2, [pair("check-changed", null, 2)], { 1: saved(1, cart), 2: saved(2, cart) })).toEqual([]);
  });

  test("a missing side says whether that build saved none or its pictures couldn't be read", () => {
    expect(shown(2, [pair("fixed", 2, 2)], { 1: saved(1, ["cart.png"]), 2: saved(2, [], true) }))
      .toEqual([[[1, "cart.png"], null, "fixed", "unread"]]);
    // The side that is there has more that couldn't be read: that isn't the missing one's reason.
    expect(shown(2, [pair("fixed", 2, 2)], { 1: saved(1, ["cart.png"], true), 2: saved(2, []) }))
      .toEqual([[[1, "cart.png"], null, "fixed"]]);
  });
});
