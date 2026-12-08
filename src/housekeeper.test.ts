import { afterEach, beforeEach, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquire, acquireIfReady } from "./claim.js";
import { slimKeptCheckouts } from "./checkout-cleanup.js";
import { startDispatchWorker } from "./dispatch-worker.js";
import { OwnEngine } from "./engine-launch.js";
import { ownedCountsBuffer, readOwnedCounts, run } from "./exec.js";
import { checkLeadCommitments } from "./lead-commitments.js";
import { RequestBudget } from "./request-budget.js";
import { acquireWatchLeaseAuthed, register } from "./runner.js";
import { tidyFlexibleSignIns } from "./agent-thread/sign-in.js";
import { openStore } from "./store.js";
import { WorktreePool } from "./worktree.js";

let root: string;
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), "housekeeper-"))); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** The control loop's longest gap while `work` runs: a 10 ms timer's lateness. */
async function longestGap(work: () => Promise<unknown>): Promise<number> {
  let last = performance.now(), longest = 0;
  const timer = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last - 10); last = now; }, 10);
  try { await work(); } finally { clearInterval(timer); }
  return longest;
}

test("owned children shared counts move atomically with spawn and exit", async () => {
  const counts = readOwnedCounts(ownedCountsBuffer());
  expect(counts("lab-run-tag")).toBe(0);
  let atSpawn = -1;
  const running = run(process.execPath, ["-e", "setTimeout(() => {}, 300)"], { owner: "lab-run-tag", processGroup: true, timeoutMs: 10_000, onSpawn: () => { atSpawn = counts("lab-run-tag"); } });
  await running;
  expect(atSpawn).toBe(1);
  expect(counts("lab-run-tag")).toBe(0);
});

test("a spawn its transport rejects stays counted while it is reaped, and only then reads zero", async () => {
  const counts = readOwnedCounts(ownedCountsBuffer());
  let pid = 0;
  const running = run(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { owner: "lab-rejected-tag", processGroup: true, timeoutMs: 10_000,
    onSpawn: spawned => { pid = spawned; throw new Error("custody refused"); } });
  expect(pid).toBeGreaterThan(0);
  expect(counts("lab-rejected-tag")).toBe(1);
  await running;
  expect(counts("lab-rejected-tag")).toBe(0);
});

test("off-loop reconcilePass and Rust /v1/housekeeping/{gate,after} run without stalling the control loop", async () => {
  const repo = join(root, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "first"]);
  const databaseFile = join(root, "orders.db");
  openStore(databaseFile).close();
  const engine = await OwnEngine.start({ dbPath: databaseFile, stateDir: root, runner: "builder-1", repos: [repo] });
  const worker = startDispatchWorker({
    databaseFile,
    evidenceRoot: join(root, "evidence"),
    telegramTokenFile: join(root, "token"),
    engineActive: true,
    engine,
  });
  try {
    const gap = await longestGap(async () => {
      const pass = worker.reconcilePass({
        repo,
        flags: [["repo", repo], ["pool", join(root, "worktrees")], ["json", true]],
        json: true,
        service: false,
      });
      expect(await pass.gate).toEqual({ ok: true, lines: [] });
      expect(await pass.after).toEqual({ ok: true });
    });
    expect(gap).toBeLessThan(1_000);
  } finally {
    await worker.close();
    await engine.stop();
  }
}, 60_000);

test("off-loop housekeepingTick never runs ACP checks (they stay on the dispatch lane)", async () => {
  const repo = join(root, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "first"]);
  const databaseFile = join(root, "orders.db");
  const store = openStore(databaseFile);
  const now = new Date();
  register(store, { name: "builder-1", host: "h", capacity: 1, repos: [realpathSync(repo)], now, newToken: () => "tok-1" });
  expect(acquireWatchLeaseAuthed(store, { runner: "builder-1", token: "tok-1", repo: realpathSync(repo), owner: "watch-1", ttlMs: 60_000 }, now).ok).toBe(true);
  const check = store.requestAcpCheck({ provider: "opencode", runner: "builder-1", model: "fake/model", by: "alex" }, now);
  const worker = startDispatchWorker({
    databaseFile,
    evidenceRoot: join(root, "evidence"),
    telegramTokenFile: join(root, "token"),
    engineActive: false,
  });
  try {
    const tick = worker.housekeepingTick([
      ["runner", "builder-1"], ["token", "tok-1"], ["repo", realpathSync(repo)],
      ["incarnation", "watch-1"], ["housekeeping-only", "1"], ["json", true], ["pool", join(root, "worktrees")],
    ]);
    await tick.done;
    expect(store.acpCheck(check)?.state).toBe("pending");
  } finally {
    await worker.close();
    store.close();
  }
}, 60_000);

test("slimKeptCheckouts persists its scanned cursor in housekeeping_cursor across restarts", async () => {
  const repo = join(root, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  writeFileSync(join(repo, ".gitignore"), "dist/\n");
  execFileSync("git", ["-C", repo, "add", ".gitignore"]);
  execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"]);
  const databaseFile = join(root, "orders.db");
  const poolRoot = join(root, "worktrees");
  const store = openStore(databaseFile);
  const now = new Date("2026-12-08T12:00:00.000Z");
  try {
    register(store, { name: "builder-1", host: "h", capacity: 1, repos: [repo], now });
    store.createTask({ id: "t-slim", title: "Slim test" }, now);
    const ref = store.refFor("built-in", "t-slim").id;
    store.placeTask(ref, repo);
    const pool = new WorktreePool(store, { root: poolRoot });
    const leased = await pool.lease({ repo, branch: "toolroll/t-slim", base: "main", runner: "builder-1", taskRef: ref, now });
    if (!leased.ok) throw new Error(leased.message);
    const runId = store.startRun({ taskRef: ref, leaseId: "l-slim", runner: "builder-1", branch: "toolroll/t-slim", worktree: leased.worktree.path, route: { routeDigest: "legacy", phase: "build", provider: "claude", model: null, chosen: "legacy" }, now });
    store.finishRun(runId, { outcome: "built", now });
    store.setTaskState("t-slim", "done", now);
    await pool.release(leased.worktree.path, now);

    mkdirSync(join(leased.worktree.path, "dist"), { recursive: true });
    writeFileSync(join(leased.worktree.path, "dist", "out.js"), "x".repeat(4096));

    const first = await slimKeptCheckouts(store, pool, () => now, { actor: "worker", repo });
    expect(first.slimmed).toHaveLength(1);

    // Cursor is persisted in SQLite across a fresh Store instance (simulating worker restart).
    const cursorRow = store.handle.prepare("SELECT value FROM housekeeping_cursor WHERE key = ?").get(`slim-looked:${repo}`) as { value: string } | undefined;
    expect(cursorRow).toBeDefined();
    const parsed = JSON.parse(cursorRow!.value) as Record<string, string>;
    expect(parsed[leased.worktree.path]).toBe(now.toISOString());

    // Recreate dist/ without re-leasing: a restarted worker respects the persisted cursor and does not re-scan it.
    mkdirSync(join(leased.worktree.path, "dist"), { recursive: true });
    writeFileSync(join(leased.worktree.path, "dist", "out.js"), "y".repeat(4096));
    const freshStore = openStore(databaseFile);
    try {
      const second = await slimKeptCheckouts(freshStore, new WorktreePool(freshStore, { root: poolRoot }), () => now, { actor: "worker", repo });
      expect(second.slimmed).toEqual([]);
    } finally { freshStore.close(); }
  } finally { store.close(); }
}, 60_000);

test("durable SQLite landing_hold cursor blocks both acquire and acquireIfReady until cleared", () => {
  const databaseFile = join(root, "orders.db");
  const store = openStore(databaseFile);
  const now = new Date("2026-12-08T12:00:00.000Z");
  try {
    const reg = register(store, { name: "builder-1", host: "h", capacity: 1, repos: [root], now });
    store.createTask({ id: "t-hold", title: "Held branch" }, now);
    const ref = store.refFor("built-in", "t-hold").id;
    store.placeTask(ref, root);
    store.handle.prepare("INSERT INTO housekeeping_cursor (key, value, updated_at) VALUES (?, ?, ?)")
      .run(`landing_hold:${ref}`, JSON.stringify({ expiresMs: now.getTime() + 30_000 }), now.toISOString());

    expect(acquire(store, ref, "builder-1", { now, token: reg.token })).toMatchObject({ ok: false, reason: "held", by: "landed-work cleanup" });
    expect(acquireIfReady(store, ref, "builder-1", { now, token: reg.token })).toMatchObject({ ok: false, reason: "held", by: "landed-work cleanup" });

    store.handle.prepare("DELETE FROM housekeeping_cursor WHERE key = ?").run(`landing_hold:${ref}`);
    expect(acquire(store, ref, "builder-1", { now, token: reg.token })).toMatchObject({ ok: true });
  } finally { store.close(); }
});

test("console write relief: idle periodic sweeps issue zero SQLite writes (pass under PRAGMA query_only = ON)", async () => {
  const databaseFile = join(root, "orders.db");
  const store = openStore(databaseFile);
  const now = new Date("2026-12-08T12:00:00.000Z");
  try {
    const budget = new RequestBudget({ store, clock: () => now.getTime() });
    // Enforce read-only mode on the SQLite connection: any write attempt throws SQLITE_READONLY!
    store.handle.exec("PRAGMA query_only = ON");
    try {
      expect(() => budget.flush()).not.toThrow();
      expect(await tidyFlexibleSignIns(store, root, { now })).toEqual({ deleted: 0, left: 0 });
      expect(store.sweepStaleLeadTurns(now)).toBe(0);
      expect(store.sweepCoordinatorProposals(now)).toBe(0);
      expect(checkLeadCommitments(store, now)).toBe(0);
    } finally {
      store.handle.exec("PRAGMA query_only = OFF");
    }
  } finally { store.close(); }
});
