/**
 * A saved project the worker can't reach is proved off the control loop (folder-look.ts child process). A temporary
 * outage backs off up to 5 min; a permission/privacy refusal (EPERM/EACCES or git "Operation not permitted") backs off
 * to 30 min, surfaces ONCE as needs-you on the project, and re-checks at once when a person acts (Try again).
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expect, test } from "vitest";
import { startLoopLag } from "./loop-lag.js";
import { childLook, lookSavedRepo, type FolderLookRunner } from "./folder-look.js";
import {
  clearDeferredProjectBlocked,
  consumeDeferredProjectRetry,
  deferredAccessMessage,
  listDeferredProjectBlocks,
  recordDeferredProjectBlocked,
  requestDeferredProjectRetry,
} from "./deferred-project-access.js";
import { DEFERRED_PERMISSION_RETRY_MS, probeSavedReposBounded, upDeferredRetry, upProveSavedDetailed } from "./operate.js";
import { openStore } from "./store.js";
import { blockedProjectAsks } from "./server/home-asks.js";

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

test("permission refusal (EPERM/EACCES or git 'Operation not permitted') backs off to 30 min, surfaces once as needs-you, and Try again re-checks at once", async () => {
  let now = 0;
  const asked: number[] = [];
  const deniedEvents: string[] = [];
  let blocked = true;
  const store = openStore(":memory:");
  try {
    const folder = "/Users/example/Documents/standing-orders";
    const retry = upDeferredRetry(
      [folder],
      async input => {
        asked.push(now);
        if (blocked) return { kind: "permission" as const, detail: "git: Operation not permitted" };
        return { kind: "ok" as const, value: { line: input, root: input } };
      },
      5_000,
      () => now,
      5 * 60_000,
      {
        permissionEveryMs: DEFERRED_PERMISSION_RETRY_MS,
        onPermissionDenied: (input, detail) => {
          const res = recordDeferredProjectBlocked(store, { path: input, detail, now: new Date(now), platform: "darwin" });
          if (res.surfaced) deniedEvents.push(res.message);
        },
      },
    );

    expect(DEFERRED_PERMISSION_RETRY_MS).toBe(30 * 60_000);
    // Tick across 35 minutes in 1-minute steps (plus initial 5 s mark): first probe at 5 s hits permission refusal ->
    // backs off straight to 30 min (not 5 min!), so only probed at 5 s and 30 min 5 s.
    now = 5_000;
    expect(await retry.retry(folder)).toBeNull();
    for (let m = 1; m <= 29; m++) {
      now = 5_000 + m * 60_000;
      expect(retry.isDue(folder)).toBe(false);
      expect(await retry.retry(folder)).toBeNull();
    }
    now = 5_000 + 30 * 60_000;
    expect(retry.isDue(folder)).toBe(true);
    expect(await retry.retry(folder)).toBeNull();
    expect(asked).toEqual([5_000, 5_000 + 30 * 60_000]);

    // Surfaced ONCE (even across two failed probes): exact plain-English macOS guidance and single outbox attention row.
    const expectedMessage = deferredAccessMessage(folder, "darwin");
    expect(expectedMessage).toContain("Toolroll can't read");
    expect(expectedMessage).toContain("macOS blocks it. Grant the service access to that folder in System Settings → Privacy & Security → Files and Folders/Full Disk Access, or remove the project");
    expect(deniedEvents).toEqual([expectedMessage]);
    const notices = store.handle.prepare("SELECT kind, subject, body, push_class FROM notification WHERE kind = 'project-unreadable'").all();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ kind: "project-unreadable", push_class: "attention", body: expectedMessage });
    expect(listDeferredProjectBlocks(store)).toHaveLength(1);
    expect(blockedProjectAsks(store, null, true)).toMatchObject([
      { id: `project-access:${folder}`, repo: folder, line: expectedMessage, action: { label: "Try again", href: "/projects" } },
    ]);
    expect(blockedProjectAsks(store, null, false)).toEqual([]);

    // Person grants access and taps Try again 10 seconds later (far before the next 30-min retry): re-checks AT ONCE.
    now += 10_000;
    expect(retry.isDue(folder)).toBe(false);
    expect(requestDeferredProjectRetry(store, folder, new Date(now))).toBe(true);
    expect(consumeDeferredProjectRetry(store, folder)).toBe(true);
    expect(consumeDeferredProjectRetry(store, folder)).toBe(false);
    retry.retryNow(folder);
    expect(retry.isDue(folder)).toBe(true);
    blocked = false;
    const connected = await retry.retry(folder);
    expect(connected).toEqual({ line: folder, root: folder });
    expect(asked).toEqual([5_000, 5_000 + 30 * 60_000, 5_000 + 30 * 60_000 + 10_000]);
    expect(clearDeferredProjectBlocked(store, folder)).toBe(true);
    expect(listDeferredProjectBlocks(store)).toEqual([]);
  } finally {
    store.close();
  }
});

test("upProveSavedDetailed classifies EPERM/EACCES errors and git 'Operation not permitted' stderr as permission", async () => {
  const epermErr = Object.assign(new Error("spawn EPERM"), { code: "EPERM" });
  expect(await upProveSavedDetailed(async () => { throw epermErr; }, "/protected")).toMatchObject({ kind: "permission" });
  expect(await upProveSavedDetailed(async () => ({ code: 128, stdout: "", stderr: "fatal: cannot change to '/x': Operation not permitted\n" }), "/protected"))
    .toMatchObject({ kind: "permission" });
  expect(await upProveSavedDetailed(async () => ({ code: 128, stdout: "", stderr: "fatal: not a git repository\n" }), "/plain"))
    .toMatchObject({ kind: "unavailable" });
});

test("slow EPERM deferred-project probe runs off the control loop with zero event-loop blocks and classifies unreadable folders", async () => {
  // 1. Reproduces a slow EPERM refusal (analogous to macOS TCC on ~/Documents taking 1-5s) through a real child
  //    process running a fake `git` that blocks until released after the parent event loop proves it ticked freely.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-deferred-probe-")));
  const repo = join(dir, "repo");
  const locked = join(dir, "locked");
  const fakeBin = join(dir, "fake-bin");
  const startedFlag = join(dir, "git-started");
  const releaseFlag = join(dir, "git-release");
  try {
    mkdirSync(repo, { recursive: true });
    mkdirSync(fakeBin, { recursive: true });
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "init", "-q", "-b", "main"], { cwd: repo });
    writeFileSync(join(repo, "README.md"), "hi\n");
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "add", "."], { cwd: repo });
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init"], { cwd: repo });

    // A fake `git` binary that signals startup, holds open until released, then fails with "Operation not permitted".
    const fakeGit = join(fakeBin, "git");
    writeFileSync(
      fakeGit,
      [
        `#!${process.execPath}`,
        "const fs = require('fs');",
        `fs.writeFileSync(${JSON.stringify(startedFlag)}, '1');`,
        `const wait = () => { if (fs.existsSync(${JSON.stringify(releaseFlag)})) { process.stderr.write('fatal: cannot change to repo: Operation not permitted\\n'); process.exit(128); } setTimeout(wait, 10); };`,
        "wait();",
      ].join("\n"),
      { mode: 0o755 },
    );

    const blocks: string[] = [];
    const lag = startLoopLag({ thresholdMs: 100, everyMs: 25, say: line => blocks.push(line) });
    const prevPath = process.env["PATH"] ?? "/usr/bin:/bin";
    const runnerWithFakeGit: FolderLookRunner = (request, deadlineMs) => {
      process.env["PATH"] = `${fakeBin}${delimiter}${prevPath}`;
      try { return childLook(request, deadlineMs); } finally { process.env["PATH"] = prevPath; }
    };
    try {
      const probePromise = lookSavedRepo(repo, { runner: runnerWithFakeGit, deadlineMs: 10_000 });
      // Wait for the child's slow `git` to actually start, then verify the parent's event loop ticks freely 15 times
      // (~300ms) while the child is blocked before releasing it.
      while (!existsSync(startedFlag)) await new Promise(r => setTimeout(r, 15)); // guard: bound poll interval; waiting on child startup marker
      let freeTicks = 0;
      await new Promise<void>(done => {
        const ticker = setInterval(() => {
          freeTicks++;
          if (freeTicks >= 15) {
            clearInterval(ticker);
            writeFileSync(releaseFlag, "go");
            done();
          }
        }, 20);
      });
      const probed = await probePromise;
      expect(freeTicks).toBeGreaterThanOrEqual(15);
      expect(probed.kind).toBe("permission");
      if (probed.kind === "permission") expect(probed.detail).toContain("Operation not permitted");
      expect(blocks).toEqual([]);
    } finally {
      lag.stop();
    }

    // 2. Real child process probe on an actual readable git checkout AND on a real chmod-000 unreadable directory.
    const okRes = await lookSavedRepo(repo, { deadlineMs: 10_000 });
    expect(okRes).toEqual({ kind: "ok", line: repo, root: repo });

    // Only enforce chmod 000 EACCES when not running as root (uid 0 bypasses POSIX mode bits).
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      mkdirSync(locked, { recursive: true });
      chmodSync(locked, 0o000);
      const deniedBlocks: string[] = [];
      const deniedLag = startLoopLag({ thresholdMs: 100, everyMs: 25, say: line => deniedBlocks.push(line) });
      try {
        const deniedRes = await lookSavedRepo(locked, { deadlineMs: 10_000 });
        expect(deniedRes.kind).toBe("permission");
        expect(deniedBlocks).toEqual([]);
      } finally {
        deniedLag.stop();
        chmodSync(locked, 0o700);
      }
    }
  } finally {
    try { chmodSync(locked, 0o700); } catch { /* absent */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("probeSavedReposBounded probes saved repos concurrently up to its limit and preserves input order", async () => {
  const inputs = ["/a", "/b", "/c", "/d", "/e", "/f"];
  let inFlight = 0;
  let peakInFlight = 0;
  const resolvers = new Map<string, () => void>();
  const started: string[] = [];

  const pending = probeSavedReposBounded(inputs, async input => {
    started.push(input);
    inFlight += 1;
    peakInFlight = Math.max(peakInFlight, inFlight);
    await new Promise<void>(resolve => { resolvers.set(input, resolve); });
    inFlight -= 1;
    return `probed:${input}`;
  }, 3);

  // First wave of 3 starts immediately in parallel, never exceeding concurrency 3.
  while (started.length < 3) await new Promise(r => setImmediate(r));
  expect(peakInFlight).toBe(3);
  expect(started).toEqual(["/a", "/b", "/c"]);

  // Resolve out of order (/c, /a, /b) to verify output still preserves exact input order.
  resolvers.get("/c")!();
  while (started.length < 4) await new Promise(r => setImmediate(r));
  resolvers.get("/a")!();
  resolvers.get("/b")!();
  while (started.length < 6) await new Promise(r => setImmediate(r));
  expect(peakInFlight).toBe(3);
  resolvers.get("/f")!();
  resolvers.get("/d")!();
  resolvers.get("/e")!();

  const results = await pending;
  expect(results).toEqual(inputs.map(one => `probed:${one}`));
});

test("probeSavedReposBounded keeps draining all items even when every worker hits a rejection", async () => {
  const inputs = Array.from({ length: 10 }, (_, i) => `/repo-${i + 1}`);
  const visited: string[] = [];
  const rejected = new Set(inputs.slice(0, 6));

  await expect(
    probeSavedReposBounded(
      inputs,
      async input => {
        visited.push(input);
        if (rejected.has(input)) throw new Error(`bind failed for ${input}`);
        return input;
      },
      6,
    ),
  ).rejects.toThrow("bind failed for /repo-1");

  // All 10 items must have been visited — failing 6 workers must never strand the last 4.
  expect(visited.sort()).toEqual([...inputs].sort());
});
