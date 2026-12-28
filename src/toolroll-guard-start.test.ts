/** The guard's first start on a busy computer: one that runs out of time is tried once more, and nothing starts until one works. */
import { beforeEach, expect, test, vi } from "vitest";

const slow = vi.hoisted(() => ({ left: 0, starts: 0 }));
vi.mock("node:child_process", async original => {
  const real = await original<typeof import("node:child_process")>();
  // The guard's own check is the call that is given 750 ms.
  const spawnSync = (file: string, args: string[], options: { timeout?: number }) => {
    if (options?.timeout !== 750) return real.spawnSync(file, args, options);
    slow.starts++;
    return slow.left-- > 0 ? real.spawnSync("/bin/sleep", ["30"], options) : real.spawnSync(file, args, options);
  };
  return { ...real, spawnSync, default: { ...real, spawnSync } };
});

beforeEach(() => { vi.resetModules(); slow.starts = 0; });

test.skipIf(process.platform === "win32")("a first start that runs out of time is tried once more", async () => {
  slow.left = 1;
  expect((await import("./toolroll-guard.js")).guardCheck().ok).toBe(true);
  expect(slow.starts).toBe(2);
});

test.skipIf(process.platform === "win32")("two that run out of time are a no, which isn't remembered", async () => {
  slow.left = 2;
  const { guardCheck } = await import("./toolroll-guard.js");
  expect(guardCheck().ok).toBe(false);
  expect(slow.starts).toBe(2);
  expect(guardCheck().ok).toBe(true);
});
