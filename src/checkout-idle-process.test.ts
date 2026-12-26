import { describe, expect, test } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { executeSweep, liveUse } from "./storage-sweep.js";
import { GIB } from "./storage.js";
import { at, idleCases, dir, store, pool, task, sweep, reopen } from "../test/checkout-idle-fixture.js";

describe("what goes and what stays", () => {
  idleCases();

  test("the live-work guard is asked at the moment of removal: a process in the folder keeps it", async () => {
    const one = await task("used", "ready");
    reopen();
    // Held by a process that isn't this one.
    writeFileSync(join(one.path, ".standing-orders-lease"), `${process.ppid} other process unknown ${(await import("node:os")).hostname()}\n`);
    const spare = liveUse(store, { databaseFile: join(dir, "orders.db"), pool, tempRoots: [], census: () => [], locate: () => new Map() }, () => at(15));
    expect(spare(one.path)).toBe(true);
    expect((await sweep(15, spare)).removed).toEqual([]);
    expect(existsSync(one.path)).toBe(true);
  });

  test("a process working in the folder keeps it, however idle its task: the sweep asks the OS, and a look it can't make keeps it too", async () => {
    const one = await task("shell", "ready");
    const other = await task("unreadable", "ready");
    const shell = spawn("sleep", ["60"], { cwd: one.path, stdio: "ignore" });
    try {
      const deps = (cwds?: (paths: readonly string[]) => Map<string, number[]>) => ({ databaseFile: join(dir, "orders.db"), pool, tempRoots: [], freeBytes: async () => 25 * GIB, census: () => [], locate: () => new Map(), inUse: () => [], scripts: () => [], ...(cwds === undefined ? {} : { cwds }) });
      const blind = await executeSweep(store, deps(() => { throw new Error("no process list"); }), () => at(15));
      expect(blind.parts.find(part => part.kind === "checkouts")).toMatchObject({ count: 0 });
      const looked = await executeSweep(store, deps(), () => at(15));
      expect(looked.parts.find(part => part.kind === "checkouts")).toMatchObject({ count: 1, items: [other.path] });
      expect(existsSync(one.path)).toBe(true);
    } finally { shell.kill("SIGKILL"); }
  });
});
