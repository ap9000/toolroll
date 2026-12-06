/** Measuring checkouts never holds the console's event loop: `du` is awaited, not run synchronously. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { STORAGE_SIZE_REFRESH_MS, StorageSizes, diskBytesAsync, duArgs, slimBytes, treeBytes, treeBytesAsync } from "./storage.js";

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

test("the async walk never follows links, skips node_modules and remote-main copies (root or nested), yields and stops at its bound", async () => {
  const dir = mkdtempSync(join(tmpdir(), "so-walk-"));
  try {
    const tree = join(dir, "tree"), outside = join(dir, "outside");
    mkdirSync(join(tree, "a", "node_modules"), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(outside, "big"), "x".repeat(1_000_000));
    writeFileSync(join(tree, "a", "node_modules", "dep"), "x".repeat(1_000_000));
    for (let at = 0; at < 600; at++) writeFileSync(join(tree, "a", String(at)), "x");
    // A link to a big folder, top-level and nested node_modules, and private remote-main copies: none is counted.
    symlinkSync(outside, join(tree, "link"));
    symlinkSync(outside, join(tree, "node_modules"));
    for (const name of [".remote-main-abc123", ".remote-mains"]) { mkdirSync(join(tree, name)); writeFileSync(join(tree, name, "pack"), "x".repeat(1_000_000)); }
    // Passing a skipped folder as the root itself returns 0 (Finding #67: retention passes top-level children directly).
    expect(await treeBytesAsync(join(tree, ".remote-mains"))).toBe(0);
    expect(await treeBytesAsync(join(tree, ".remote-main-abc123"))).toBe(0);
    expect(await treeBytesAsync(join(tree, "a", "node_modules"))).toBe(0);

    let turns = 0;
    const ticker = setInterval(() => { turns++; }, 0);
    const pending = treeBytesAsync(tree);
    let loopRan = false;
    setImmediate(() => { loopRan = true; });
    const bytes = await pending;
    clearInterval(ticker);
    expect(loopRan).toBe(true);
    expect(turns).toBeGreaterThan(0);
    const excluded = treeBytes(join(tree, ".remote-main-abc123"))
      + treeBytes(join(tree, ".remote-mains"))
      + treeBytes(join(tree, "node_modules"))
      + treeBytes(join(tree, "a", "node_modules"));
    expect(bytes).toBe(treeBytes(tree) - excluded);
    expect(bytes).toBeLessThan(treeBytes(join(tree, "a")) - treeBytes(join(tree, "a", "node_modules")) + 100_000);
    // A bound: past it, what was counted so far.
    const bounded = await treeBytesAsync(tree, { maxEntries: 10 });
    expect(bounded).toBeGreaterThan(0);
    expect(bounded).toBeLessThan(bytes);
    // du missed it: the fallback is the same async walk.
    const sizes = await diskBytesAsync([tree], async () => "");
    expect(sizes.get(tree)).toBe(bytes);
    // du args exclude node_modules and private remote-main folders on both darwin and linux.
    expect(duArgs(["/a"], "darwin")).toEqual(["-sk", "-I", "node_modules", "-I", ".remote-main-*", "-I", ".remote-mains", "/a"]);
    expect(duArgs(["/a"], "linux")).toEqual(["-sk", "--exclude=node_modules", "--exclude=.remote-main-*", "--exclude=.remote-mains", "/a"]);
    // Real du skips the same folders (3 MB of excluded files) and never follows links (1 MB outside).
    const real = await diskBytesAsync([tree]);
    expect(real.get(tree)).toBeGreaterThan(0);
    expect(real.get(tree)).toBeLessThanOrEqual(bytes + 100_000);
    expect(real.get(tree)).toBeLessThan(treeBytes(tree) - 2_000_000);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("StorageSizes caches synchronously, refreshes single-flight at most every 5 min, re-measures only changed mtimes, and drops gone paths", async () => {
  let clock = 1_000;
  const mtimes = new Map<string, number>([["/wt/a", 100], ["/wt/b", 200]]);
  const realBytes = new Map<string, number>([["/wt/a", 1024], ["/wt/b", 2048]]);
  const measured: string[] = [];
  let releaseFirst: () => void = () => {};
  let firstStarted: () => void = () => {};
  const started = new Promise<void>(done => { firstStarted = done; });
  let holdFirst = true;

  const cache = new StorageSizes({
    now: () => clock,
    stat: async path => {
      const mtimeMs = mtimes.get(path);
      if (mtimeMs === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return { mtimeMs };
    },
    measure: async path => {
      measured.push(path);
      if (holdFirst && path === "/wt/a") {
        holdFirst = false;
        await new Promise<void>(done => { releaseFirst = done; firstStarted(); });
      }
      return realBytes.get(path) ?? 0;
    },
  });

  // Unmeasured paths return null synchronously.
  cache.want(["/wt/a", "/wt/b"]);
  expect(cache.sizeOf("/wt/a")).toBeNull();
  expect(cache.sizeOf("/wt/b")).toBeNull();

  // Single-flight: concurrent refresh calls share one pass.
  const r1 = cache.refresh();
  const r2 = cache.refresh();
  expect(r2).toBe(r1);
  await started;
  // While refresh is in flight, sizeOf still answers synchronously without awaiting.
  expect(cache.sizeOf("/wt/a")).toBeNull();
  releaseFirst();
  await r1;
  expect(measured).toEqual(["/wt/a", "/wt/b"]);
  expect(cache.sizeOf("/wt/a")).toBe(1024);
  expect(cache.sizeOf("/wt/b")).toBe(2048);

  // Within 5 minutes: refresh is a no-op even if mtime changed.
  clock += STORAGE_SIZE_REFRESH_MS - 1;
  mtimes.set("/wt/a", 101);
  realBytes.set("/wt/a", 4096);
  measured.length = 0;
  await cache.refresh();
  expect(measured).toEqual([]);
  expect(cache.sizeOf("/wt/a")).toBe(1024);

  // At 5 minutes: only /wt/a (mtime changed) is re-measured; /wt/b (same mtime) is skipped.
  clock += 1;
  await cache.refresh();
  expect(measured).toEqual(["/wt/a"]);
  expect(cache.sizeOf("/wt/a")).toBe(4096);
  expect(cache.sizeOf("/wt/b")).toBe(2048);

  // A path that disappears is dropped from the cache.
  clock += STORAGE_SIZE_REFRESH_MS;
  mtimes.delete("/wt/b");
  measured.length = 0;
  await cache.refresh();
  expect(measured).toEqual([]);
  expect(cache.sizeOf("/wt/b")).toBeNull();
  expect(cache.sizeOf("/wt/a")).toBe(4096);

  // forget drops cached entries and removes them from the refresh list.
  cache.forget(["/wt/a"]);
  expect(cache.sizeOf("/wt/a")).toBeNull();
  clock += STORAGE_SIZE_REFRESH_MS;
  mtimes.set("/wt/a", 102);
  measured.length = 0;
  await cache.refresh();
  expect(measured).toEqual([]);
  expect(cache.sizeOf("/wt/a")).toBeNull();
});

test("slimBytes uses cached child sizes, measures uncached ones once, skips node_modules, and returns 0 on failed measure", async () => {
  const cache = new StorageSizes({
    now: () => 1_000,
    stat: async () => ({ mtimeMs: 100 }),
    measure: async path => (path === "/wt/a/dist" ? 8192 : 0),
  });
  cache.want(["/wt/a/dist"]);
  await cache.refresh();
  expect(cache.sizeOf("/wt/a/dist")).toBe(8192);

  const measured: string[] = [];
  const measure = async (path: string): Promise<number> => {
    measured.push(path);
    if (path === "/wt/a/build") return 4096;
    if (path === "/wt/a/broken") throw new Error("EACCES");
    return 1024;
  };

  // Cached child path is used without measuring.
  expect(await slimBytes(["/wt/a/dist"], cache, measure)).toBe(8192);
  expect(measured).toEqual([]);

  // Uncached child path is measured once through the injected measure.
  expect(await slimBytes(["/wt/a/build"], cache, measure)).toBe(4096);
  expect(measured).toEqual(["/wt/a/build"]);

  // node_modules (root or nested) reads 0 and is never measured.
  measured.length = 0;
  expect(await slimBytes(["/wt/a/node_modules", "/wt/a/packages/web/node_modules"], cache, measure)).toBe(0);
  expect(measured).toEqual([]);

  // Failed measure reads 0.
  expect(await slimBytes(["/wt/a/broken"], cache, measure)).toBe(0);
  expect(measured).toEqual(["/wt/a/broken"]);

  // Combined call sums cached + uncached and skips node_modules and failed measures.
  measured.length = 0;
  expect(await slimBytes(["/wt/a/dist", "/wt/a/build", "/wt/a/node_modules", "/wt/a/broken"], cache, measure)).toBe(8192 + 4096);
  expect(measured).toEqual(["/wt/a/build", "/wt/a/broken"]);
});

test("slimBytes default measure uses the bounded async walker: stops at maxEntries, never follows links, skips node_modules, never spawns du", async () => {
  const dir = mkdtempSync(join(tmpdir(), "so-slim-default-"));
  const savedPath = process.env.PATH;
  try {
    const dist = join(dir, "dist");
    const outside = join(dir, "outside");
    mkdirSync(join(dist, "node_modules"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "huge"), "x".repeat(2_000_000));
    writeFileSync(join(dist, "node_modules", "dep"), "x".repeat(2_000_000));
    for (let i = 0; i < 60; i++) writeFileSync(join(dist, `f${i}.js`), "a".repeat(8_192));
    symlinkSync(outside, join(dist, "linked-outside"));

    // Replace PATH with a trap `du` so spawning `du` would fail/record loudly.
    const bin = join(dir, "bin");
    const duRan = join(dir, "du-ran");
    mkdirSync(bin);
    writeFileSync(join(bin, "du"), `#!/bin/sh\necho ran > "${duRan}"\nexit 1\n`, { mode: 0o755 });
    process.env.PATH = `${bin}:${savedPath ?? ""}`;

    const emptyCache = new StorageSizes();
    const full = await slimBytes([dist, join(dist, "node_modules")], emptyCache);
    expect(full).toBe(await treeBytesAsync(dist));
    expect(full).toBeGreaterThan(0);
    // Neither the 2 MB symlink target nor the 2 MB node_modules file is counted.
    expect(full).toBeLessThan(1_500_000);

    // Small injected entry bound stops early, strictly below the full tree size.
    const bounded = await slimBytes([dist], emptyCache, undefined, { maxEntries: 10 });
    expect(bounded).toBeGreaterThan(0);
    expect(bounded).toBeLessThan(full);

    // Verify `du` was never invoked.
    expect(existsSync(duRan)).toBe(false);
  } finally {
    process.env.PATH = savedPath;
    rmSync(dir, { recursive: true, force: true });
  }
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
