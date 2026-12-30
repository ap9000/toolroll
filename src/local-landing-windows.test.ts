/** Landing where the system has no flock (Windows, or a small Linux without Perl): git's own locks, and SQLite's across
 * processes. */
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, linkSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { crashLanding } from "../test/landing-crash.js";
import { gitIn, NOW, ownerOf, planOf, setupCompletedTask } from "../test/landing-world.js";
import { land, reconcileUnfinishedLandings, releaseLeftoverHeadLock, withHeadLock } from "./local-landing.js";
import { run as execRun } from "./exec.js";
import { resolveEngineBinary, setEngineBinaryForTests } from "./engine-launch.js";

// What Windows does here: no Perl to run, and a folder can't be opened as a file.
const windows = vi.hoisted(() => ({ on: false, noPerl: false }));
vi.mock("node:child_process", async original => {
  const real = await original<typeof import("node:child_process")>();
  return { ...real, spawnSync: ((file: string, ...rest: unknown[]) => windows.on && file === "/usr/bin/perl"
    ? { status: null, error: Object.assign(new Error("ENOENT"), { code: "ENOENT" }) } : (real.spawnSync as (...args: unknown[]) => unknown)(file, ...rest)) as typeof real.spawnSync };
});
vi.mock("node:fs", async original => {
  const real = await original<typeof import("node:fs")>();
  return { ...real, existsSync: (path: string) => !(windows.noPerl && path === "/usr/bin/perl") && real.existsSync(path), openSync: ((path: string, ...rest: [string | number, number?]) => {
    if (windows.on && real.statSync(path, { throwIfNoEntry: false })?.isDirectory()) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    return real.openSync(path, ...rest);
  }) as typeof real.openSync };
});
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
/** Git itself runs as it does here: only the calls inside it see this computer's own platform, however many run at once. */
const asHere = new AsyncLocalStorage<true>();
const onWindows = async <T>(act: () => Promise<T>): Promise<T> => {
  windows.on = true;
  Object.defineProperty(process, "platform", { configurable: true, enumerable: true, get: () => asHere.getStore() ? platform.value : "win32" });
  try { return await act(); } finally { windows.on = false; Object.defineProperty(process, "platform", platform); }
};
// Toolroll's own Git checks run this computer's engine; there is no Windows one here to find.
beforeAll(() => setEngineBinaryForTests(resolveEngineBinary()));
afterAll(() => setEngineBinaryForTests(null));
afterEach(() => { windows.on = windows.noPerl = false; Object.defineProperty(process, "platform", platform); });

test("without flock a landing works, one at a time, and an interrupted one is recovered", async () => {
  const world = setupCompletedTask("so-land-windows-");
  const { repo, store, taskId, evidenceRoot } = world, access = { repos: [repo] }, options = { root: evidenceRoot };
  const git: typeof execRun = (...call) => asHere.run(true, () => execRun(...call));
  try {
    const owner = ownerOf(world), { key } = await planOf(world);
    const act = () => land(store, taskId, { key }, owner, access, NOW, { ...options, git });
    const done = await onWindows(async () => {
      const both = await Promise.all([act(), act()]);
      expect(both.filter(one => !one.ok)).toMatchObject([{ reason: "busy" }]);
      return both.find(one => one.ok);
    });
    expect(done).toMatchObject({ ok: true, mode: "files" });
    expect(readFileSync(join(repo, "feature.txt"), "utf8")).toBe("hello world\n");
    expect(gitIn(repo, "status", "--porcelain")).toBe("");
    const lock = join(repo, ".git", "HEAD.lock");
    writeFileSync(lock, "toolroll-land 2147483647\n");
    expect(await onWindows(() => reconcileUnfinishedLandings(store, repo, owner, access, NOW, { ...options, git }))).toBe(true);
    expect(existsSync(lock)).toBe(false);
  } finally { store.close(); }
});

test("without flock a lock another live process took stays, until it is older than any landing", async () => {
  const world = setupCompletedTask("so-land-windows-lock-"), dir = join(world.repo, ".git"), lock = join(dir, "HEAD.lock");
  world.store.close();
  const release = (held: boolean) => { releaseLeftoverHeadLock(dir); expect(existsSync(lock)).toBe(held); };
  await onWindows(async () => {
    await withHeadLock(dir, async () => release(true));
    expect(existsSync(lock)).toBe(false);
    // As another live process (this one's parent) writes it, now and before each lock had its own name.
    const owner = "00000000-0000-4000-8000-000000000000", witness = join(dir, "toolroll-land-" + owner);
    for (const name of [` ${owner}`, ""]) {
      writeFileSync(lock, `toolroll-land ${process.ppid}${name}\n`);
      if (name !== "") linkSync(lock, witness);
      release(true);
      const old = new Date(Date.now() - 3_600_000);
      utimesSync(lock, old, old);
      release(false);
    }
    expect(existsSync(witness)).toBe(false);
  });
});

test("without flock another process's landing keeps this one out, and its death lets it in", async () => {
  const world = setupCompletedTask("so-land-no-flock-"), { repo, store, taskId, evidenceRoot, dir } = world;
  const access = { repos: [repo] }, options = { root: evidenceRoot };
  windows.noPerl = true;
  try {
    const owner = ownerOf(world), { key } = await planOf(world), before = gitIn(repo, "rev-parse", "main");
    const act = () => land(store, taskId, { key }, owner, access, NOW, options);
    const written = () => store.handle.prepare("SELECT count(*) n FROM action_ledger").get()!["n"];
    // The other one stands between two git commands, when it holds none of git's own locks.
    await crashLanding(dir, taskId, NOW, "locked", false, async () => {
      const was = written();
      expect(await act()).toMatchObject({ ok: false, reason: "busy" });
      expect(written()).toBe(was);
      expect(gitIn(repo, "rev-parse", "main")).toBe(before);
    }, true);
    await reconcileUnfinishedLandings(store, repo, owner, access, NOW, options);
    expect(await land(store, taskId, { key: (await planOf(world)).key }, owner, access, NOW, options)).toMatchObject({ ok: true, mode: "files" });
    expect(readFileSync(join(repo, "feature.txt"), "utf8")).toBe("hello world\n");
  } finally { store.close(); }
});
