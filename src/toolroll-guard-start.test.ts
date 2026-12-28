/** The guard's first start on a busy computer: one that runs out of time is tried once more, and nothing starts until one works. */
import { beforeEach, expect, test, vi } from "vitest";

const slow = vi.hoisted(() => ({ left: 0, starts: 0, open: false }));
vi.mock("node:child_process", async original => {
  const real = await original<typeof import("node:child_process")>();
  // The guard's own check is the call that is given 750 ms.
  const spawnSync = (file: string, args: string[], options: { timeout?: number }) => {
    if (options?.timeout !== 750) return real.spawnSync(file, args, options);
    slow.starts++;
    if (slow.open) return real.spawnSync("/bin/sh", args.slice(args.lastIndexOf("/bin/sh") + 1), options); // the same check with no guard around it
    return slow.left-- > 0 ? real.spawnSync("/bin/sleep", ["30"], options) : real.spawnSync(file, args, options);
  };
  return { ...real, spawnSync, default: { ...real, spawnSync } };
});

beforeEach(() => { vi.resetModules(); slow.starts = 0; slow.left = 0; slow.open = false; });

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

test.skipIf(process.platform === "win32")("a check that could read the hidden file is a no at once", async () => {
  slow.open = true;
  expect((await import("./toolroll-guard.js")).guardCheck().ok).toBe(false);
  expect(slow.starts).toBe(1);
});
