/**
 * The worker watches every project on one event loop; a reconcile pass that holds it for seconds starves every other
 * project's timers (lease renewals, run hosts, the supervisor's heartbeat). These run the passes' heavy parts on busy
 * fixtures with a canary timer and hold the longest gap between its ticks under a second: the walks teardown git does
 * before and after every command (a checkout with thousands of folders), the landed-work reconcile over thousands of
 * waiting teardown items, the gate's worktree adoption while another process holds the write lock, and writerFree.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { reconcileLanded, type Git } from "./landed-cleanup.js";
import { loopSlicer, writerFree } from "./loop-yield.js";
import type { RemoteMains } from "./remote-main.js";
import { openStore, type Store } from "./store.js";
import { teardownGit } from "./teardown-git.js";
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
  test("teardown git walks a checkout with thousands of folders, and its repository, handing the loop turns", async () => {
    const repo = join(base, "repo"), checkout = join(base, "checkout");
    mkdirSync(repo);
    sh(repo, ["init", "-q", "-b", "main"]);
    sh(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "first"]);
    sh(repo, ["worktree", "add", "-q", "-b", "toolroll/heavy", checkout]);
    // Build output nobody tracks: 40 × 40 × 40 folders the nested-repository check walks before every status.
    writeFileSync(join(repo, ".git", "info", "exclude"), "build/\n");
    for (let a = 0; a < 40; a++) for (let b = 0; b < 40; b++) for (let c = 0; c < 40; c++) mkdirSync(join(checkout, "build", `a${a}`, `b${b}`, `c${c}`), { recursive: true });
    // And a repository whose logs git may write hold thousands of entries the link check walks twice a command.
    for (let a = 0; a < 40; a++) {
      const folder = join(repo, ".git", "logs", "refs", "heads", "many", `a${a}`);
      mkdirSync(folder, { recursive: true });
      for (let b = 0; b < 100; b++) writeFileSync(join(folder, `b${b}`), "");
    }
    const git = teardownGit();
    const { result, stallMs } = await longestStall(() => git(checkout, ["status", "--porcelain", "--untracked-files=no"]));
    expect(result.code, result.stderr).toBe(0);
    expect(stallMs).toBeLessThan(STALL_LIMIT_MS);
  }, 180_000);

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
      const { result, stallMs } = await longestStall(() => pool.adopt(repo, new Date()));
      expect(result).toEqual({ ok: true, adopted: [], forgotten: [] });
      expect(stallMs).toBeLessThan(STALL_LIMIT_MS);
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
});
