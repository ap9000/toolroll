/**
 * A saved project the worker can't reach is proved again by a git process started on the worker's one thread. On
 * 0.9.152 a folder in ~/Documents the service can't read was proved every 5 s for good, and starting each git there
 * stopped the worker's loop for up to 1.9 s. One that keeps not answering is asked half as often each time.
 */
import { expect, test } from "vitest";
import { upDeferredRetry } from "./operate.js";

test("a saved project that keeps not answering is proved half as often each time, and one that answers is asked no more", async () => {
  let now = 0;
  const asked: number[] = [];
  let answers = false;
  const retry = upDeferredRetry(["/away", "/back"], async input => { asked.push(now); return input === "/back" && answers ? input : null; }, 5_000, () => now, 60_000);
  const tick = async (to: number) => { now = to; await retry.retry("/away"); };
  for (let at = 0; at <= 200_000; at += 500) await tick(at);
  // 5 s, then 10, 20, 40, and at most every 60 s: not every 5 s (41 proofs).
  expect(asked).toEqual([5_000, 15_000, 35_000, 75_000, 135_000, 195_000]);
  asked.length = 0;
  answers = true;
  now = 5_000;
  expect(await retry.retry("/back")).toBe("/back");
  // Removed from the saved list: never asked again.
  expect(retry.keepOnly(["/back"])).toBe(true);
  now = 1_000_000;
  expect(await retry.retry("/away")).toBeNull();
  expect(asked).toEqual([5_000]);
});
