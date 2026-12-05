/** Measuring checkouts never holds the console's event loop: `du` is awaited, not run synchronously. */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { diskBytesAsync, treeBytes, treeBytesAsync } from "./storage.js";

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

test("the async walk never follows links, never enters remote-main copies, yields to the event loop and stops at its bound", async () => {
  const dir = mkdtempSync(join(tmpdir(), "so-walk-"));
  try {
    const tree = join(dir, "tree"), outside = join(dir, "outside");
    mkdirSync(join(tree, "a"), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(outside, "big"), "x".repeat(1_000_000));
    for (let at = 0; at < 600; at++) writeFileSync(join(tree, "a", String(at)), "x");
    // A link to a big folder, and the private copies of a remote's main: none of it is counted.
    symlinkSync(outside, join(tree, "link"));
    for (const name of [".remote-main-abc123", ".remote-mains"]) { mkdirSync(join(tree, name)); writeFileSync(join(tree, name, "pack"), "x".repeat(1_000_000)); }
    let turns = 0;
    const ticker = setInterval(() => { turns++; }, 0);
    const pending = treeBytesAsync(tree);
    let loopRan = false;
    setImmediate(() => { loopRan = true; });
    const bytes = await pending;
    clearInterval(ticker);
    expect(loopRan).toBe(true);
    expect(turns).toBeGreaterThan(0);
    // The synchronous walk (CLI only) does not follow links either, but it does enter the copies.
    expect(bytes).toBe(treeBytes(tree) - treeBytes(join(tree, ".remote-main-abc123")) - treeBytes(join(tree, ".remote-mains")));
    expect(bytes).toBeLessThan(treeBytes(join(tree, "a")) + 100_000);
    // A bound: past it, what was counted so far.
    const bounded = await treeBytesAsync(tree, { maxEntries: 10 });
    expect(bounded).toBeGreaterThan(0);
    expect(bounded).toBeLessThan(bytes);
    // du missed it: the fallback is the same async walk.
    const sizes = await diskBytesAsync([tree], async () => "");
    expect(sizes.get(tree)).toBe(bytes);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
