import { describe, expect, test } from "vitest";
import { spawnLook } from "./protected-storage.js";

/** The storage check every launch joins (prepareProtectedStorage → spawnLook) must settle even when "close" never comes. */
describe("the storage check's child", () => {
  test.skipIf(process.platform === "win32")("past its limit it settles as timed out within the backstop, even while something holds its output", async () => {
    const started = Date.now();
    // The child ignores its limit (sleeps 30 s); its background job holds stdout for 30 s too (and prints its pid first).
    const ran = await spawnLook("/bin/sh", ["-c", "sleep 30 & echo pid=$!; sleep 30"], 300);
    const holder = Number(/pid=(\d+)/.exec(ran.stdout)?.[1]);
    try {
      expect(ran.outcome).toBe("timed-out");
      // Limit 300 ms + the 2 s backstop, far short of the holder's 30 s.
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      if (Number.isSafeInteger(holder) && holder > 1) { try { process.kill(holder, "SIGKILL"); } catch { /* gone */ } }
    }
  });

  test.skipIf(process.platform === "win32")("a check that finishes in time is done, with everything it wrote", async () => {
    const ran = await spawnLook("/bin/sh", ["-c", "printf 'done\\t{}'"], 5_000);
    expect(ran.outcome).toBe("done");
    expect(ran.stdout).toBe("done\t{}");
  });
});
