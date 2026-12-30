/**
 * The worker watches every project on one event loop; a reconcile pass that holds it for seconds starves every other
 * project's timers (lease renewals, run hosts, the supervisor's heartbeat). These run the passes' heavy parts on busy
 * fixtures with a canary timer and hold the longest gap between its ticks under a second: the walks teardown git does
 * before and after every command (a checkout with thousands of folders), the landed-work reconcile over thousands of
 * waiting teardown items, the gate's worktree adoption while another process holds the write lock, and writerFree.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { reconcileLanded, type Git } from "./landed-cleanup.js";
import { awaitWriter, loopSlicer, markWriterBusy, projectTurn, withPriorityWriter, writerFree, writerRecentlyBusy, WriterBusy } from "./loop-yield.js";
import type { RemoteMains } from "./remote-main.js";
import { openStore, type Store } from "./store.js";
import { allowProgramsInSaves } from "../test/no-programs-in-saves.js";
import { WorktreePool } from "./worktree.js";

/** The longest the event loop went without running a 5 ms timer while `work` ran. */
async function longestStall<T>(work: () => Promise<T>): Promise<{ result: T; stallMs: number }> {
  let last = performance.now();
  let stallMs = 0;
  const tick = () => { const now = performance.now(); stallMs = Math.max(stallMs, now - last); last = now; };
  const canary = setInterval(tick, 5);
  try {
    const result = await work();
    tick();
    return { result, stallMs };
  } finally { clearInterval(canary); }
}

const STALL_LIMIT_MS = 1_000;
const sh = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });

let base: string;
let store: Store | null = null;
beforeEach(() => { base = realpathSync(mkdtempSync(join(tmpdir(), "loop-yield-"))); });
afterEach(() => { store?.close(); store = null; rmSync(base, { recursive: true, force: true }); });

describe("the worker's reconcile passes never hold the event loop", () => {
  test("the landed-work reconcile goes over thousands of waiting teardown items, handing the loop turns", async () => {
    const repo = join(base, "project");
    mkdirSync(repo);
    store = openStore(join(base, "orders.db"));
    const items = 12_000;
    const at = new Date("2026-12-01T00:00:00Z").toISOString();
    store.transact(() => {
      const cleanup = store!.handle.prepare(`INSERT INTO landed_cleanup (repo, task_id, run_id, receipt, head, how, reason, completed, actor, created_at)
        VALUES (?, NULL, NULL, NULL, ?, 'in-main', 'its commits are in main', 0, 'operator', ?)`);
      const item = store!.handle.prepare("INSERT INTO landed_cleanup_item (cleanup, kind, repo, target, expect) VALUES (?, 'branch', ?, ?, ?)");
      for (let one = 0; one < items; one++) {
        const id = Number(cleanup.run(repo, "a".repeat(40), at).lastInsertRowid);
        item.run(id, repo, `toolroll/landed-${one}`, "a".repeat(40));
      }
    });
    // A git that answers at once and can't read a branch: every item waits, so the pass goes over all of them.
    const git: Git = async (_cwd, args) => ({ code: args.includes("--git-dir") ? 0 : 128, stdout: "", stderr: "", timedOut: false, notFound: false });
    const remotes = { read: async () => ({ ok: false as const, why: "no remote in this test" }), close: async () => {} } as unknown as RemoteMains;
    const pool = new WorktreePool(store, { root: join(base, "pool") });
    const { result, stallMs } = await longestStall(() => reconcileLanded(store!, pool, git, remotes, repo, base, () => new Date()));
    expect(result.steps).toHaveLength(items);
    expect(result.steps.every(step => step.outcome === "waits")).toBe(true);
    expect(stallMs).toBeLessThan(STALL_LIMIT_MS);
    // An item that still waits for the same reason is not written again (no wait at the write lock for nothing).
    const before = Number(store.handle.prepare("SELECT total_changes() AS n").get()?.["n"]);
    await reconcileLanded(store, pool, git, remotes, repo, base, () => new Date());
    expect(Number(store.handle.prepare("SELECT total_changes() AS n").get()?.["n"])).toBe(before);
  }, 180_000);

  test("a landed-work pass that stops on an error keeps the reasons it found before it", async () => {
    const repo = join(base, "project");
    mkdirSync(repo);
    store = openStore(join(base, "orders.db"));
    const at = new Date("2026-12-01T00:00:00Z").toISOString();
    for (const name of ["first", "second", "broken"]) {
      const id = Number(store.handle.prepare(`INSERT INTO landed_cleanup (repo, task_id, run_id, receipt, head, how, reason, completed, actor, created_at)
        VALUES (?, NULL, NULL, NULL, ?, 'in-main', 'its commits are in main', 0, 'operator', ?)`).run(repo, "a".repeat(40), at).lastInsertRowid);
      store.handle.prepare("INSERT INTO landed_cleanup_item (cleanup, kind, repo, target, expect) VALUES (?, 'branch', ?, ?, ?)").run(id, repo, `toolroll/${name}`, "a".repeat(40));
    }
    const git: Git = async (_cwd, args) => {
      if (args.some(arg => arg.includes("toolroll/broken"))) throw Error("git stopped");
      return { code: args.includes("--git-dir") ? 0 : 128, stdout: "", stderr: "", timedOut: false, notFound: false };
    };
    const remotes = { read: async () => ({ ok: false as const, why: "no remote in this test" }), close: async () => {} } as unknown as RemoteMains;
    const pool = new WorktreePool(store, { root: join(base, "pool") });
    await expect(reconcileLanded(store, pool, git, remotes, repo, base, () => new Date())).rejects.toThrow("git stopped");
    expect(store.handle.prepare("SELECT target, why FROM landed_cleanup_item ORDER BY id").all().map(row => row["why"]))
      .toEqual(["git couldn't read it", "git couldn't read it", null]);
  });

  test("the gate's worktree adoption, with nothing to adopt, needs no write lock another process holds", async () => {
    const repo = join(base, "repo");
    mkdirSync(repo);
    sh(repo, ["init", "-q", "-b", "main"]);
    sh(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "first"]);
    const file = join(base, "orders.db");
    store = openStore(file);
    const holder = new DatabaseSync(file);
    holder.exec("BEGIN IMMEDIATE");
    try {
      const pool = new WorktreePool(store, { root: join(base, "pool") });
      await allowProgramsInSaves("another connection holds the database for the whole test, to show that adopting doesn't need it", async () => {
        const { result, stallMs } = await longestStall(() => pool.adopt(repo, new Date()));
        expect(result).toEqual({ ok: true, adopted: [], forgotten: [] });
        expect(stallMs).toBeLessThan(STALL_LIMIT_MS);
      });
    } finally { holder.exec("ROLLBACK"); holder.close(); }
  }, 60_000);

  test("writerFree waits for another connection's write lock without holding the loop, and says when it is free", async () => {
    const file = join(base, "orders.db");
    store = openStore(file);
    const holder = new DatabaseSync(file);
    holder.exec("BEGIN IMMEDIATE");
    let released = false;
    try {
      const held = await longestStall(() => writerFree(store!, 300));
      expect(held.result).toBe(false);
      expect(held.stallMs).toBeLessThan(STALL_LIMIT_MS);
      // Let go while it waits: it says free once the holder has.
      const waiting = writerFree(store, 60_000);
      holder.exec("ROLLBACK");
      released = true;
      expect(await waiting).toBe(true);
      // Its own connection's wait is as it was.
      expect(Number(store.handle.prepare("PRAGMA busy_timeout").get()?.["timeout"])).toBe(15_000);
    } finally { if (!released) holder.exec("ROLLBACK"); holder.close(); }
  });

  test.each(["local", "external"])("a brief write another pass also met is waited out, never reported as a lock held for the whole wait (%s)", async source => {
    const file = join(base, "orders.db");
    store = openStore(file);
    const other = new DatabaseSync(file);
    const mine = store;
    other.exec("BEGIN IMMEDIATE");
    // Once the pass has met that write, the write ends. Another pass on this connection then meets a second brief one
    // just after the waiting one finds the lock free: its busy mark is cleared (any age), and it has handed the loop one
    // turn before going on.
    let ended = false;
    let met = false;
    const ever = Number.POSITIVE_INFINITY;
    const watch = (): void => {
      const busy = writerRecentlyBusy(mine, ever);
      if (busy && !ended) { ended = true; other.exec("ROLLBACK"); }
      if (ended && !busy) {
        met = true;
        if (source === "local") markWriterBusy(mine);
        else {
          // A second connection takes the lock during the handoff without updating our busy mark.
          other.exec("BEGIN IMMEDIATE");
          setImmediate(() => { if (other.isOpen) other.exec("ROLLBACK"); });
        }
        return;
      }
      setImmediate(watch);
    };
    setImmediate(watch);
    try {
      await awaitWriter(mine);
      expect(met).toBe(true);
      expect(other.isTransaction).toBe(false);
      expect(writerRecentlyBusy(mine, ever)).toBe(false);
      // A lock really held past the budget is still let go as busy.
      other.exec("BEGIN IMMEDIATE");
      await expect(awaitWriter(mine, 60)).rejects.toBeInstanceOf(WriterBusy);
    } finally { other.close(); }
  });

  test("loopSlicer gives the loop a turn once a slice of synchronous work has gone by", async () => {
    const slice = loopSlicer(5);
    let turns = 0;
    const canary = setInterval(() => turns++, 1);
    try {
      const until = performance.now() + 200;
      while (performance.now() < until) await slice();
    } finally { clearInterval(canary); }
    expect(turns).toBeGreaterThan(0);
  });

  test.each(["normal", "high", "resume"] as const)("a shared wake gives each project's %s write its own turn", async priority => {
    store = openStore(join(base, "orders.db"));
    const mine = store;
    // Count turns independently. A sentinel queued inside a write may run after the next project's immediate.
    let turn = 0;
    const count = () => { turn++; canary = setImmediate(count); };
    let canary = setImmediate(count);
    try {
      const turns = await Promise.all(Array.from({ length: 7 }, async () => {
        if (priority === "resume") await awaitWriter(mine, 0, { perProject: true });
        else expect(await writerFree(mine, 0, { priority, perProject: true })).toBe(true);
        return turn;
      }));
      expect(new Set(turns).size).toBe(7);
    } finally { clearImmediate(canary); }
  });

  test.each([
    { priority: "high", stopping: false },
    { priority: "high", stopping: true },
    { priority: "normal", stopping: true },
  ] as const)("leases and cancelled writers bypass queued turns ($priority, stopping $stopping)", async ({ priority, stopping }) => {
    store = openStore(join(base, "orders.db"));
    const mine = store;
    let stop = false;
    const order: string[] = [];
    const normal = Array.from({ length: 7 }, () => projectTurn().then(() => order.push("normal")));
    const renew = () => writerFree(mine, 0, { priority: "high", perProject: true });
    const earlier = stopping ? [renew(), renew(), renew()].map(turn => turn.then(() => order.push("earlier"))) : [];
    const writer = writerFree(mine, 0, { priority, perProject: true, shouldStop: () => stop })
      .then(free => { order.push("writer"); return free; });
    stop = stopping;
    await Promise.all([...normal, ...earlier, writer]);
    expect(await writer).toBe(!stopping);
    expect(order.indexOf("writer")).toBeLessThanOrEqual(stopping ? 1 : 0);
  });

  test("withPriorityWriter yields normal-priority writerFree callers while a high-priority lease proof waits", async () => {
    const file = join(base, "orders.db");
    store = openStore(file);
    const holder = new DatabaseSync(file);
    holder.exec("BEGIN IMMEDIATE");
    const order: string[] = [];
    let released = false;
    try {
      const high = withPriorityWriter(store, async () => {
        const ok = await writerFree(store!, 5_000, { priority: "high" });
        order.push(`high:${ok}`);
        // Stay inside priority section briefly on the same turn so any racing normal waiter must stay queued.
        await new Promise(r => setImmediate(r));
        return ok;
      });
      const normal = writerFree(store, 5_000).then(ok => {
        order.push(`normal:${ok}`);
        return ok;
      });
      // Give both waiters a poll cycle while locked, then release the external writer.
      await new Promise(r => setTimeout(r, 40)); // guard: bound settle wait so both waiters enter their poll loop before lock release
      holder.exec("ROLLBACK");
      released = true;
      expect(await high).toBe(true);
      expect(await normal).toBe(true);
      expect(order).toEqual(["high:true", "normal:true"]);
    } finally {
      if (!released) holder.exec("ROLLBACK");
      holder.close();
    }
  });
});
