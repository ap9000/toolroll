import { expect, test } from "vitest";
import { existsSync, writeFileSync } from "node:fs";
import { cleanFinishedOnce, onceDatabase, onceFileFor, readOnceInventory } from "./checkout-cleanup.js";
import { executeSweep } from "./storage-sweep.js";
import { file, store, pool, T0, at, task, removals, onceRuns, sweepDeps } from "../test/checkout-cleanup-fixture.js";

test("the sweep's one-time part removes what the regular pass would take 20 at a time, and is saved with the sweep", async () => {
  const finished: string[] = [];
  for (let n = 0; n < 23; n++) finished.push(await task(`old-${n}`, "completed"));
  const swept = await executeSweep(store, sweepDeps(), () => at(1000));
  const once = swept.parts.find(one => one.kind === "finished checkouts")!;
  expect([once.count, once.items.length, once.failed]).toEqual([23, 20, 0]);
  expect(swept.parts.map(one => one.kind).indexOf("finished checkouts")).toBeLessThan(swept.parts.map(one => one.kind).indexOf("checkouts"));
  for (const path of finished) expect(existsSync(path)).toBe(false);
  expect(onceRuns()).toHaveLength(1);
});

test("interrupted after its preview, the one-time pass carries on from the saved preview and removes nothing else", async () => {
  const listed = await task("listed", "completed");
  const later = await task("finished-later", "completed");
  const onceFile = onceFileFor(file);
  // A pass that saved its preview, naming only `listed`, then stopped.
  writeFileSync(onceFile, JSON.stringify({ version: 1, previewAt: T0.toISOString(), cleanup: "finished", database: onceDatabase(file), go: [{ path: listed, taskId: "listed", bytes: 0 }], stay: [] }));
  const done = await cleanFinishedOnce(store, pool, () => at(1000), { actor: "worker", file: onceFile });
  expect(done.removed.map(one => one.path)).toEqual([listed]);
  expect(existsSync(later)).toBe(true);
  expect(readOnceInventory(onceFile, file)!.removed!.map(one => one.path)).toEqual([listed]);
  expect(onceRuns()).toHaveLength(1);
});

test("with automatic cleanup off the one-time pass removes nothing, says why, and runs once cleanup is back on", async () => {
  const finishedPath = await task("finished", "completed");
  store.setCheckoutCleanup("never", "alex", T0);
  const onceFile = onceFileFor(file);
  const off = await executeSweep(store, sweepDeps(), () => at(1000));
  expect(off.parts.map(one => one.kind)).not.toContain("finished checkouts");
  expect(existsSync(finishedPath)).toBe(true);
  expect(readOnceInventory(onceFile, file)!.skipped).toBe("automatic cleanup is off");
  expect(onceRuns()).toHaveLength(0);
  expect(removals()).toHaveLength(0);

  store.setCheckoutCleanup("finished", "alex", T0);
  const done = await cleanFinishedOnce(store, pool, () => at(2000), { actor: "worker", file: onceFile });
  expect(done.removed.map(one => one.path)).toEqual([finishedPath]);
  expect(onceRuns()).toHaveLength(1);
});
