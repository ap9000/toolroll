/**
 * Checkout retention "2d" idle choice and low-disk sweep cleanup:
 * - "2d" idle choice works across store, CLI, web settings, and sweep; default stays "14d".
 * - Low-disk sweep checks free space asynchronously via fs.statfs and removes eligible clean, saved checkouts
 *   oldest-first until above the configured floor (default 10 GB), never removing dirty, live, or unsaved work,
 *   and recording removals in the same action_ledger / storage_sweep place as idle cleanup.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanCheckouts } from "./checkout-cleanup.js";
import { run as exec } from "./exec.js";
import { runOperate } from "./operate.js";
import { register } from "./runner.js";
import { addApprover } from "./scope.js";
import { buildStorageSections } from "./server/settings.js";
import { GIB, IDLE_CHOICES, volumeFreeBytes } from "./storage.js";
import { executeSweep, saveSweep, SWEEP_CURSOR, SWEEP_EVERY_MS } from "./storage-sweep.js";
import { idleStorageSweep } from "./storage-sweep-schedule.js";
import { checkoutIdle, checkoutLowDiskGb, openStore, setCheckoutIdle, setCheckoutLowDiskGb, type Store } from "./store.js";
import { isRegenerableIgnoredPath, REGENERABLE_IGNORED_DIRS, WorktreePool } from "./worktree.js";

const DAY = 86_400_000;
// Near the real clock: a few store records stamp real time, and every test look is ahead of T0.
const T0 = new Date(Date.now() - 60_000);
const at = (days: number) => new Date(T0.getTime() + days * DAY);
const ROUTE = { routeDigest: "legacy", phase: "build", provider: "claude", model: null, chosen: "legacy" } as const;

let seedDir: string;
const seedRepo = () => join(seedDir, "repo");
beforeAll(async () => {
  seedDir = realpathSync(mkdtempSync(join(tmpdir(), "so-lowdisk-seed-")));
  const repo = seedRepo();
  mkdirSync(repo);
  const git = (args: string[]) => exec("git", args, { cwd: repo });
  await git(["init", "-q", "-b", "main"]);
  await git(["config", "user.email", "test@example.com"]);
  await git(["config", "user.name", "Test"]);
  // No background maintenance: the template is copied file by file, and Git's lock can vanish mid-copy.
  await git(["config", "maintenance.auto", "false"]);
  writeFileSync(join(repo, "README.md"), "hello\n");
  await git(["add", "."]);
  await git(["commit", "-qm", "first"]);
});
afterAll(() => { rmSync(seedDir, { recursive: true, force: true }); });

describe("2-day idle retention and low-disk checkout cleanup", () => {
  let dir: string, repo: string, file: string, store: Store, pool: WorktreePool;
  const git = (args: string[], cwd = repo) => exec("git", args, { cwd });

  const branchHead = (branch: string) => {
    try { return readFileSync(join(repo, ".git", "refs", "heads", ...branch.split("/")), "utf8").trim(); }
    catch {
      const line = readFileSync(join(repo, ".git", "packed-refs"), "utf8").split("\n").find(one => one.endsWith(` refs/heads/${branch}`));
      if (line === undefined) throw Error(`no ref for ${branch}`);
      return line.slice(0, line.indexOf(" "));
    }
  };

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "so-lowdisk-")));
    repo = join(dir, "repo");
    cpSync(seedRepo(), repo, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    file = join(dir, "orders.db");
    store = openStore(file);
    register(store, { name: "builder-1", host: "test", now: T0 });
    pool = new WorktreePool(store, { root: join(dir, "worktrees") });
  });
  afterEach(() => { try { store.close(); } catch { /* closed */ } rmSync(dir, { recursive: true, force: true }); });

  async function makeCheckout(id: string, when: Date, finish: "ready" | "queued" = "ready"): Promise<{ path: string; ref: number; run: number; head: string }> {
    store.createTask({ id, title: id }, when);
    const ref = store.refFor("built-in", id).id;
    store.placeTask(ref, repo);
    const branch = `toolroll/${id}`;
    const leased = await pool.lease({ repo, branch, base: "main", runner: "builder-1", taskRef: ref, now: when });
    if (!leased.ok) throw new Error(leased.message);
    const path = leased.worktree.path;
    const run = store.startRun({ taskRef: ref, leaseId: `l-${id}`, runner: "builder-1", branch, worktree: path, route: ROUTE, now: when });
    writeFileSync(join(path, `${id}.txt`), `${id}\n`);
    await git(["add", `${id}.txt`], path);
    await git(["-c", "user.email=t@e.com", "-c", "user.name=T", "commit", "-qm", id], path);
    const head = branchHead(branch);
    store.handle.prepare("UPDATE run SET head_revision = ? WHERE id = ?").run(head, run);
    store.finishRun(run, { outcome: "built", now: when });
    expect((await pool.release(path, when)).ok).toBe(true);
    if (finish === "ready") store.setTaskState(id, "done", when);
    return { path, ref, run, head };
  }

  test("2d idle choice removes clean idle checkouts after 2 days while 14d stays the default", async () => {
    expect(checkoutIdle(store)).toBe("14d");
    expect(IDLE_CHOICES.map(one => one.value)).toEqual(["2d", "7d", "14d", "30d", "never"]);

    const one = await makeCheckout("idle-2d", at(0));
    setCheckoutIdle(store, "2d", "alex", at(0));
    expect(checkoutIdle(store)).toBe("2d");

    expect((await cleanCheckouts(store, pool, () => at(1), { manual: false, actor: "worker", idle: { occupied: () => false } })).removed).toEqual([]);
    expect(existsSync(one.path)).toBe(true);

    const swept = await cleanCheckouts(store, pool, () => at(3), { manual: false, actor: "worker", idle: { occupied: () => false } });
    expect(swept.removed.map(row => row.path)).toEqual([one.path]);
    expect(existsSync(one.path)).toBe(false);
    expect((await git(["rev-parse", "toolroll/idle-2d"])).stdout.trim()).toBe(one.head);
  });

  test("low-disk sweep removes eligible clean checkouts oldest-first until above threshold, keeping newer, dirty, live and unsaved work", async () => {
    expect(checkoutLowDiskGb(store)).toBe(10);

    const oldest = await makeCheckout("old-clean", at(0));
    const dirty = await makeCheckout("old-dirty", at(0.1));
    writeFileSync(join(dirty.path, "unsaved.txt"), "keep me\n");
    const unsaved = await makeCheckout("old-detached", at(0.2));
    await git(["checkout", "-q", "--detach"], unsaved.path);
    await git(["-c", "user.email=t@e.com", "-c", "user.name=T", "commit", "-q", "--allow-empty", "-m", "orphan commit"], unsaved.path);
    const live = await makeCheckout("old-live", at(0.3), "queued");
    store.startRun({ taskRef: live.ref, leaseId: "l-open", runner: "builder-1", branch: "toolroll/old-live", worktree: live.path, route: ROUTE, now: at(0.3) });
    const middle = await makeCheckout("mid-clean", at(1));
    const newest = await makeCheckout("new-clean", at(2));

    // Free space starts at 8 GB (< 10 GB threshold); each removed checkout simulates freeing 1.5 GB.
    let currentFree = 8 * GIB;
    const removedBeforeCheck = new Set<string>();
    const freeBytes = async () => {
      for (const path of [oldest.path, middle.path, newest.path]) {
        if (!existsSync(path) && !removedBeforeCheck.has(path)) {
          removedBeforeCheck.add(path);
          currentFree += Math.round(1.5 * GIB);
        }
      }
      return currentFree;
    };

    const record = await executeSweep(store, {
      databaseFile: file,
      pool,
      tempRoots: [],
      actor: "worker",
      census: () => [],
      locate: () => new Map(),
      inUse: () => [],
      scripts: () => [],
      cwds: () => new Map(),
      freeBytes,
    }, () => at(3));

    const saved = saveSweep(store, record);
    const checkoutsPart = saved.parts.find(part => part.kind === "checkouts")!;
    // Removed oldest and middle (8 + 1.5 + 1.5 = 11 GB >= 10 GB), stopping before newest!
    expect(checkoutsPart.count).toBe(2);
    expect(checkoutsPart.items).toEqual([oldest.path, middle.path]);
    expect(existsSync(oldest.path)).toBe(false);
    expect(existsSync(middle.path)).toBe(false);
    expect(existsSync(newest.path)).toBe(true);
    expect(existsSync(dirty.path)).toBe(true);
    expect(existsSync(unsaved.path)).toBe(true);
    expect(existsSync(live.path)).toBe(true);

    // Recorded in the action ledger in the same place idle cleanup uses.
    const removals = store.actionLedger({ repos: null }).filter(row => row.action === "checkout removed");
    expect(removals.map(row => row.taskId)).toEqual(["mid-clean", "old-clean"]);
    expect(removals.every(row => row.detail?.includes("low disk") === true)).toBe(true);
    expect((await git(["rev-parse", "toolroll/old-clean"])).stdout.trim()).toBe(oldest.head);
  });

  test("low-disk cleanup does nothing when free space is above threshold, setting is off (0), or statfs fails closed", async () => {
    const clean = await makeCheckout("stay-clean", at(0));

    // Above threshold: untouched.
    const above = await executeSweep(store, {
      databaseFile: file, pool, tempRoots: [], actor: "worker",
      census: () => [], locate: () => new Map(), inUse: () => [], scripts: () => [], cwds: () => new Map(),
      freeBytes: async () => 25 * GIB,
    }, () => at(1));
    expect(above.parts.find(part => part.kind === "checkouts")?.count).toBe(0);
    expect(existsSync(clean.path)).toBe(true);

    // Unreadable statfs (null): fails closed, untouched.
    const unreadable = await executeSweep(store, {
      databaseFile: file, pool, tempRoots: [], actor: "worker",
      census: () => [], locate: () => new Map(), inUse: () => [], scripts: () => [], cwds: () => new Map(),
      freeBytes: async () => null,
    }, () => at(1));
    expect(unreadable.parts.find(part => part.kind === "checkouts")?.count).toBe(0);
    expect(existsSync(clean.path)).toBe(true);

    // Turned off (0 GB): untouched even with low free space.
    setCheckoutLowDiskGb(store, 0, "alex", at(1));
    const off = await executeSweep(store, {
      databaseFile: file, pool, tempRoots: [], actor: "worker",
      census: () => [], locate: () => new Map(), inUse: () => [], scripts: () => [], cwds: () => new Map(),
      freeBytes: async () => 1 * GIB,
    }, () => at(1));
    expect(off.parts.find(part => part.kind === "checkouts")?.count).toBe(0);
    expect(existsSync(clean.path)).toBe(true);
  });

  test("volumeFreeBytes reads real volume free space asynchronously via fs.statfs, walking up missing subdirectories", async () => {
    const existing = await volumeFreeBytes(dir);
    expect(existing).not.toBeNull();
    expect(existing!).toBeGreaterThan(0);

    const missingSubdir = join(dir, "not-yet-created", "worktrees");
    const walked = await volumeFreeBytes(missingSubdir);
    expect(walked).not.toBeNull();
    expect(walked!).toBeGreaterThan(0);
  });

  test("idleStorageSweep brings a recent sweep forward after RETRY_MS when lowDisk is true, without spinning immediately", () => {
    const last = at(0);
    store.setServiceCursor(SWEEP_CURSOR, last.getTime(), last);
    saveSweep(store, { at: last.toISOString(), source: "automatic", actor: "worker", parts: [{ kind: "checkouts", count: 0, bytes: 0, failed: 0, items: [] }] });
    // Also mark one-time cleanup done so owed doesn't mask the schedule.
    store.recordAction({ at: last.toISOString(), actor: "worker", repo: null, taskId: null, runId: null, action: "finished checkouts cleaned once", outcome: "nothing due", source: "policy", detail: "done" });

    let launches = 0;
    const supervisor = {
      running: false,
      start: () => { launches++; return true; },
      stop: () => {},
    };
    const owner = {};
    // 2 hours after last sweep (< 24h): without lowDisk it does not launch; with lowDisk it launches once!
    const prevSweepEnv = process.env["TOOLROLL_STORAGE_SWEEP"];
    delete process.env["TOOLROLL_STORAGE_SWEEP"];
    try {
      const twoHoursLater = new Date(last.getTime() + 2 * 3_600_000);
      idleStorageSweep(store, { databaseFile: file, pool, tempRoots: [], owner }, () => twoHoursLater, supervisor);
      expect(launches).toBe(0);

      idleStorageSweep(store, { databaseFile: file, pool, tempRoots: [], owner, lowDisk: true }, () => new Date(twoHoursLater.getTime() + 20 * 60_000), supervisor);
      expect(launches).toBe(1);

      // 10 minutes after that launch (< RETRY_MS): does not spin even while still lowDisk.
      idleStorageSweep(store, { databaseFile: file, pool, tempRoots: [], owner, lowDisk: true }, () => new Date(twoHoursLater.getTime() + 30 * 60_000), supervisor);
      expect(launches).toBe(1);
      expect(SWEEP_EVERY_MS).toBeGreaterThan(2 * 3_600_000);
    } finally {
      if (prevSweepEnv === undefined) delete process.env["TOOLROLL_STORAGE_SWEEP"];
      else process.env["TOOLROLL_STORAGE_SWEEP"] = prevSweepEnv;
    }
  });

  test("CLI storage cleanup and web Settings → Storage expose 2d idle and low-disk threshold", async () => {
    const alex = addApprover(store, "alex", T0);
    if (!alex.ok) throw new Error("approver");
    store.close();
    const runCli = async (argv: string[]) => {
      const out: string[] = [];
      const code = await runOperate("storage", argv, line => { out.push(line); }, { databaseFile: file, tempRoots: [] });
      return { code, out: out.join("\n") };
    };
    try {
      const idleRes = await runCli(["cleanup", "idle", "2d", "--as", "alex", "--token", alex.token, "--json"]);
      expect(idleRes.code).toBe(0);
      expect(JSON.parse(idleRes.out)).toMatchObject({ ok: true, idle: "2d" });

      const lowRes = await runCli(["cleanup", "low-disk", "15gb", "--as", "alex", "--token", alex.token, "--json"]);
      expect(lowRes.code).toBe(0);
      expect(JSON.parse(lowRes.out)).toMatchObject({ ok: true, lowDiskGb: 15 });

      const showRes = await runCli(["cleanup", "--json"]);
      expect(showRes.code).toBe(0);
      expect(JSON.parse(showRes.out)).toMatchObject({ ok: true, cleanup: "finished", idle: "2d", lowDiskGb: 15 });
    } finally { store = openStore(file); }

    const sections = buildStorageSections(
      { at: T0.toISOString(), cleanup: "finished", idle: "2d", lowDiskGb: 15, manual: true, go: [], stay: [], count: 0, totalBytes: 0, freeBytes: 0, waitingReview: 0, withChanges: 0, idleCount: 0, idleBytes: 0 },
      { last: null, off: false },
      { completed: 0, checkouts: 0, branches: 0, waiting: [] },
      "12:00 PM",
    );
    const autoSection = sections.find(s => s.id === "automatic-cleanup")!;
    const form = autoSection.items[0]!;
    if (form.type !== "form") throw new Error("expected form");
    const idleField = form.form.fields.find(f => f.kind === "select" && f.name === "idle");
    const lowDiskField = form.form.fields.find(f => f.kind === "select" && f.name === "low_disk_gb");
    expect(idleField?.kind === "select" ? idleField.items.map(([v]) => v) : []).toEqual(["2d", "7d", "14d", "30d", "never"]);
    expect(lowDiskField?.kind === "select" ? lowDiskField.current : "").toBe("15");
    expect(lowDiskField?.kind === "select" ? lowDiskField.items.map(([v]) => v) : []).toContain("15");
  });

  test("idle and low-disk cleanup retain checkouts with ignored user files (notes.local.md) while still removing regenerable build output", async () => {
    // Ignore both user notes and regenerable build output in the real git repository.
    writeFileSync(join(repo, ".gitignore"), "notes.local.md\ndist/\nnode_modules/\n");
    await git(["add", ".gitignore"]);
    await git(["-c", "user.email=t@e.com", "-c", "user.name=T", "commit", "-qm", "ignore notes and dist"]);

    expect(REGENERABLE_IGNORED_DIRS.has("node_modules")).toBe(true);
    expect(REGENERABLE_IGNORED_DIRS.has("dist")).toBe(true);
    expect(isRegenerableIgnoredPath("node_modules/")).toBe(true);
    expect(isRegenerableIgnoredPath("dist/index.js")).toBe(true);
    expect(isRegenerableIgnoredPath("notes.local.md")).toBe(false);
    expect(isRegenerableIgnoredPath("docs/notes.local.md")).toBe(false);

    const withNotes = await makeCheckout("ignored-notes", at(0));
    writeFileSync(join(withNotes.path, "notes.local.md"), "my unsaved local notes\n");

    const withDist = await makeCheckout("ignored-dist", at(0.1));
    mkdirSync(join(withDist.path, "dist"), { recursive: true });
    writeFileSync(join(withDist.path, "dist", "bundle.js"), "// generated\n");

    setCheckoutIdle(store, "2d", "alex", at(0));

    // 1. Low-disk cleanup (before idle window expires): keeps ignored-notes, removes ignored-dist.
    const lowDiskPass = await cleanCheckouts(store, pool, () => at(1), {
      manual: false,
      actor: "worker",
      idle: { occupied: () => false },
      lowDisk: { thresholdBytes: 10 * GIB, freeBytes: async () => 2 * GIB },
    });
    expect(lowDiskPass.removed.map(row => row.path)).toEqual([withDist.path]);
    expect(lowDiskPass.kept).toContainEqual({ path: withNotes.path, why: "has changes" });
    expect(existsSync(join(withNotes.path, "notes.local.md"))).toBe(true);
    expect(readFileSync(join(withNotes.path, "notes.local.md"), "utf8")).toBe("my unsaved local notes\n");
    expect(existsSync(withDist.path)).toBe(false);

    // 2. Idle cleanup (past 2d idle window): STILL keeps ignored-notes!
    const idlePass = await cleanCheckouts(store, pool, () => at(5), {
      manual: false,
      actor: "worker",
      idle: { occupied: () => false },
    });
    expect(idlePass.removed).toEqual([]);
    expect(idlePass.kept).toContainEqual({ path: withNotes.path, why: "has changes" });
    expect(existsSync(join(withNotes.path, "notes.local.md"))).toBe(true);
    expect(readFileSync(join(withNotes.path, "notes.local.md"), "utf8")).toBe("my unsaved local notes\n");
  });
});
