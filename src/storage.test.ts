/** Measuring checkouts never holds the console's event loop: `du` is awaited, not run synchronously. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { diskBytesAsync } from "./storage.js";

test("pages keep answering while du runs; its sizes are read, and what it missed is walked", async () => {
  const dir = mkdtempSync(join(tmpdir(), "so-disk-"));
  try {
    writeFileSync(join(dir, "missed"), "x".repeat(10_000));
    let finish: (out: string) => void = () => {};
    const pending = diskBytesAsync(["/measured", join(dir, "missed")], () => new Promise(done => { finish = done; }));
    let loopRan = false;
    await new Promise<void>(done => setImmediate(() => { loopRan = true; done(); }));
    expect(loopRan).toBe(true);
    finish("12\t/measured\n");
    const sizes = await pending;
    expect(sizes.get("/measured")).toBe(12 * 1024);
    expect(sizes.get(join(dir, "missed"))).toBeGreaterThan(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the worker's cleanup paths never measure with the synchronous du (it froze the worker past its supervisor's 60 s heartbeat)", () => {
  // 2026-12-06: cleanCheckouts and slimKeptCheckouts ran a spawnSync du per checkout on the worker's
  // event loop; with 222 checkouts (40 GB) the worker stopped answering and was SIGKILLed three times in a row.
  // The storage sweep runs in its own child process (storage-sweep-process), so its du never holds the worker.
  for (const file of ["src/worktree.ts", "src/checkout-cleanup.ts"]) {
    const text = readFileSync(file, "utf8");
    expect(/\bdiskBytes\(/.test(text), `${file} calls the synchronous diskBytes`).toBe(false);
  }
});
