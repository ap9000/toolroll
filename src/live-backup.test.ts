/** The continuous copy (docs/plans/actors-lessons.md). Isolated fixtures only: production databases are never opened. */
import { afterEach, expect, test } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { databaseTag } from "./backup.js";
import { defaultLiveFolder, lastFullCheckAt, liveBackupPass, liveCopies, liveFolderProblem, pruneLiveCopies } from "./live-backup.js";
import { markerOffThread, newLiveCopyMemory } from "./live-backup-change.js";
import { liveBackupState, openStore, SCHEMA_VERSION, setLiveBackupSettings, type Store } from "./store.js";
import { register } from "./runner.js";
import { liveCopyBackup } from "../scripts/deploy-phases.mjs";
import { existsSync } from "node:fs";

let dir: string, store: Store | undefined;
afterEach(() => { store?.close(); store = undefined; if (dir) rmSync(dir, { recursive: true, force: true }); });
const fresh = () => { dir = realpathSync(mkdtempSync(join(tmpdir(), "so-live-"))); return dir; };

test("a due pass copies off the worker's thread, checks and hashes the copy, and records it as the latest", async () => {
  const file = join(fresh(), "orders.db");
  store = openStore(file);
  store.createTask({ id: "t-1", title: "kept in the copy" }, new Date());
  const now = new Date("2026-10-29T12:00:00.000Z");
  const made = await liveBackupPass(store, file, "test-holder", () => [], () => now);
  expect(made).toMatchObject({ ok: true });
  if (made === null || !made.ok || made.unchanged) throw new Error("no copy");
  expect(made.copy.file.startsWith(join(dir, "backups", "live", `live-${databaseTag(file)}-2026-10-29-120000`))).toBe(true);
  expect(createHash("sha256").update(readFileSync(made.copy.file)).digest("hex")).toBe(made.copy.sha256);
  expect(made.copy.schemaVersion).toBe(SCHEMA_VERSION);
  const copy = new DatabaseSync(made.copy.file, { readOnly: true });
  try { expect(copy.prepare("SELECT title FROM task WHERE id = 't-1'").get()?.["title"]).toBe("kept in the copy"); } finally { copy.close(); }
  expect(liveBackupState(store).latest).toEqual({ ...made.copy, madeAt: now.toISOString() });
  // Not due again until the schedule says so; then due.
  expect(await liveBackupPass(store, file, "test-holder", () => [], () => new Date(now.getTime() + 4 * 60_000))).toBeNull();
  expect(await liveBackupPass(store, file, "test-holder", () => [], () => new Date(now.getTime() + 5 * 60_000))).toMatchObject({ ok: true });
});

test("the folder must be a plain, private folder of this user's, reached through no link, outside every project", async () => {
  const root = fresh();
  const real = join(root, "real");
  mkdirSync(real, { mode: 0o700 });
  expect(liveFolderProblem(real, [])).toBeNull();
  expect(liveFolderProblem(join(root, "not-yet"), [])).toBeNull();
  const link = join(root, "link");
  symlinkSync(real, link);
  expect(liveFolderProblem(link, [])).toMatch(/isn't a plain folder/);
  expect(liveFolderProblem(join(link, "inner"), [])).toBeNull(); // missing: made, then checked again before use
  mkdirSync(join(real, "inner"), { mode: 0o700 });
  expect(liveFolderProblem(join(link, "inner"), [])).toMatch(/goes through a link/);
  const open = join(root, "open");
  mkdirSync(open);
  chmodSync(open, 0o777);
  expect(liveFolderProblem(open, [])).toMatch(/Other users can write/);
  expect(liveFolderProblem(join(root, "project", "backups"), [join(root, "project")])).toMatch(/outside your projects/);
  writeFileSync(join(root, "a-file"), "");
  expect(liveFolderProblem(join(root, "a-file"), [])).toMatch(/isn't a plain folder/);

  // A refused folder is a recorded problem, and nothing is copied.
  const file = join(root, "orders.db");
  store = openStore(file);
  setLiveBackupSettings(store, { enabled: true, everyMinutes: 5, keep: 24, folder: link }, "alex", new Date());
  expect(await liveBackupPass(store, file, "test-holder", () => [])).toMatchObject({ ok: false, problem: expect.stringMatching(/protected backup folder/) });
  expect(liveBackupState(store)).toMatchObject({ latest: null, problem: expect.stringMatching(/protected backup folder/) });
});

test("retention keeps the newest K and the newest of each of the last seven days, and only this database's copies", () => {
  const folder = fresh();
  const tag = "0123abcd";
  const names: string[] = [];
  for (let day = 1; day <= 10; day++) for (const time of ["010000", "120000"]) names.push(`live-${tag}-2026-10-${String(day).padStart(2, "0")}-${time}.db`);
  for (const name of [...names, "live-ffffffff-2026-10-01-010000.db", "notes.txt"]) writeFileSync(join(folder, name), "");
  const removed = pruneLiveCopies(folder, tag, 3, new Date("2026-10-10T13:00:00.000Z"), join(folder, names[0]!));
  const left = liveCopies(folder, tag).map(one => one.name);
  // Newest 3 (10th noon, 10th 01:00, 9th noon), the newest of each day from the 4th, and the protected oldest.
  expect(left).toEqual([
    `live-${tag}-2026-10-10-120000.db`, `live-${tag}-2026-10-10-010000.db`, `live-${tag}-2026-10-09-120000.db`,
    ...[8, 7, 6, 5, 4].map(day => `live-${tag}-2026-10-0${day}-120000.db`), `live-${tag}-2026-10-01-010000.db`,
  ]);
  expect(removed).toBe(20 - left.length);
  expect(liveCopies(folder, "ffffffff")).toHaveLength(1);
});

test("a deploy uses the latest copy only when fresh, unchanged, on its schema and equal to the paused database", async () => {
  const file = join(fresh(), "orders.db");
  store = openStore(file);
  store.createTask({ id: "t-1", title: "before the copy" }, new Date());
  register(store, { name: "w-1", host: "here", now: new Date() });
  const made = await liveBackupPass(store, file, "test-holder", () => []);
  if (made === null || !made.ok || made.unchanged) throw new Error("no copy");
  const madeAt = Date.parse(made.copy.madeAt);
  // The update pause is triggers on the live database: the copy gets the same ones.
  store.handle.exec("CREATE TRIGGER so_test_pause BEFORE INSERT ON task BEGIN SELECT RAISE(ABORT, 'paused'); END");
  // A heartbeat since the copy is a liveness row: the copy still stands for the paused database.
  store.handle.prepare("UPDATE runner SET heartbeat_at = ? WHERE name = 'w-1'").run(new Date(madeAt + 30_000).toISOString());
  const attempt = (name: string, at: number, schema = SCHEMA_VERSION) => {
    const r: Record<string, unknown> = { backup: join(dir, `${name}.db`), schema };
    return { r, before: liveCopyBackup(file, r, () => {}, at) };
  };
  const used = attempt("used", madeAt + 60_000);
  expect(used.before).not.toBeNull();
  expect(used.r["liveCopy"]).toEqual({ file: made.copy.file, sha256: made.copy.sha256, madeAt: made.copy.madeAt });
  const copy = new DatabaseSync(String(used.r["backup"]), { readOnly: true });
  try { expect(copy.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'so_test_pause'").get()).toBeDefined(); } finally { copy.close(); }

  // Too old for its own schedule, another schema: not used, and nothing left behind.
  for (const refused of [attempt("stale", madeAt + 6 * 60_000), attempt("schema", madeAt + 60_000, SCHEMA_VERSION - 1)]) {
    expect(refused.before).toBeNull();
    expect(existsSync(String(refused.r["backup"]))).toBe(false);
  }
  // A row written since the copy (anything but liveness) means it isn't the paused database.
  store.handle.exec("DROP TRIGGER so_test_pause");
  store.createTask({ id: "t-2", title: "after the copy" }, new Date());
  const differs = attempt("differs", madeAt + 60_000);
  expect(differs.before).toBeNull();
  expect(existsSync(String(differs.r["backup"]))).toBe(false);
  // Bytes changed since they were verified: never used.
  store.handle.exec("DELETE FROM task WHERE id = 't-2'");
  writeFileSync(made.copy.file, Buffer.concat([readFileSync(made.copy.file), Buffer.from("x")]));
  expect(attempt("changed", madeAt + 60_000).before).toBeNull();
});

test("a custom copy folder outside the permanent build fence is refused", async () => {
  const root = fresh(), file = join(root, "orders.db"), folder = join(root, "agent-readable");
  mkdirSync(folder, { mode: 0o700 });
  store = openStore(file);
  setLiveBackupSettings(store, { enabled: true, everyMinutes: 5, keep: 24, folder }, "alex", new Date());
  expect(await liveBackupPass(store, file, "test-holder", () => [])).toMatchObject({ ok: false, problem: expect.stringMatching(/protected backup folder/) });
  expect(liveCopies(folder, databaseTag(file))).toEqual([]);
});

test("a database alias keeps its copies under the actual database's fenced namespace", () => {
  const root = fresh(), state = join(root, "actual");
  mkdirSync(state);
  const file = join(state, "orders.db"), alias = join(root, "alias.db");
  store = openStore(file); symlinkSync(file, alias);
  expect(defaultLiveFolder(alias)).toBe(defaultLiveFolder(file));
});

// Change-only copies (live-backup-change.ts): a loop copies only when the database changed since its own copy.
test("a loop copies only when something changed: heartbeats and its own record are not changes; quiet tables, raw writers and schema changes are", async () => {
  const file = join(fresh(), "orders.db");
  store = openStore(file);
  store.createTask({ id: "t-1", title: "first" }, new Date());
  register(store, { name: "w-1", host: "here", now: new Date() });
  const memory = newLiveCopyMemory();
  let at = Date.parse("2026-11-29T00:00:00.000Z");
  const pass = () => { at += 5 * 60_000; return liveBackupPass(store!, file, "test-holder", () => [], () => new Date(at), memory); };
  const folder = join(dir, "backups", "live"), tag = databaseTag(file);
  const row = () => JSON.stringify(store!.handle.prepare("SELECT * FROM live_backup").all());

  // The first pass of a loop copies, with the full check (none in the folder yet).
  const first = await pass();
  expect(first).toMatchObject({ ok: true, check: "integrity" });
  if (first === null || !first.ok || first.unchanged) throw new Error("no copy");
  expect(first.copy.file.endsWith(".quick.db")).toBe(false);
  // The marker saved is the copy's own, and the database's equals it while nothing changed.
  expect((await markerOffThread(first.copy.file))).toEqual({ ok: true, marker: memory.covered!.marker });
  expect((await markerOffThread(file))).toEqual({ ok: true, marker: memory.covered!.marker });

  // Nothing changed: no copy, and nothing written (the lease included).
  const recorded = row();
  expect(await pass()).toMatchObject({ ok: true, unchanged: true, file: first.copy.file });
  expect(row()).toBe(recorded);
  expect(liveCopies(folder, tag)).toHaveLength(1);
  // Not due again until the schedule: the look for a change counts.
  expect(await liveBackupPass(store, file, "test-holder", () => [], () => new Date(at + 60_000), memory)).toBeNull();

  // Heartbeats, a lifecycle beat and a latency timeline are bookkeeping, not changes.
  store.handle.prepare("UPDATE runner SET heartbeat_at = strftime('%Y-%m-%dT%H:%M:%fZ', heartbeat_at, '+1 seconds') WHERE name = 'w-1'").run();
  store.handle.prepare("INSERT INTO latency_timeline (kind, subject, started_at, total_ms, milestones_json) VALUES ('deploy', 'x', ?, 1, '[]')").run(new Date(at).toISOString());
  expect(await pass()).toMatchObject({ ok: true, unchanged: true });

  // A table the workspace revision never moves for (a delivery receipt) is a change: a quick-checked copy.
  const revision = () => store!.handle.prepare("SELECT value FROM service_cursor WHERE key = 'workspace-content:v1'").get()?.["value"];
  store.enqueueNotification({ dedupeKey: "n-1", kind: "note", subject: "s", body: "b" }, new Date(at));
  expect(await pass()).toMatchObject({ ok: true, check: "quick" });
  const id = Number(store.handle.prepare("SELECT id FROM notification WHERE dedupe_key = 'n-1'").get()!["id"]);
  store.handle.prepare("INSERT INTO notification_delivery (notification, destination) VALUES (?, 'telegram:1')").run(id);
  const before = revision();
  store.handle.prepare("UPDATE notification_delivery SET receipt = 'telegram:42' WHERE notification = ?").run(id);
  expect(revision()).toBe(before);
  const quick = await pass();
  expect(quick).toMatchObject({ ok: true, check: "quick" });
  if (quick === null || !quick.ok || quick.unchanged) throw new Error("no copy");
  expect(quick.copy.file.endsWith(".quick.db")).toBe(true);
  // The record older builds trust still names the fully checked copy; the quick one is found in the folder.
  expect(liveBackupState(store).latest?.file).toBe(first.copy.file);
  expect(liveCopies(folder, tag)[0]).toMatchObject({ path: quick.copy.file, check: "quick" });
  // Same length, in a quiet table: a poll cursor moving 41 → 42 is still a change.
  store.handle.prepare("INSERT INTO service_cursor (key, value, updated_at) VALUES ('test-cursor', 41, ?)").run(new Date(at).toISOString());
  expect(await pass()).toMatchObject({ ok: true, check: "quick" });
  store.handle.prepare("UPDATE service_cursor SET value = 42 WHERE key = 'test-cursor'").run();
  expect(await pass()).toMatchObject({ ok: true, check: "quick" });
  expect(await pass()).toMatchObject({ ok: true, unchanged: true });

  // A raw writer that bypasses the Store (no revision): a change.
  const raw = new DatabaseSync(file);
  try { raw.exec("PRAGMA busy_timeout = 5000"); raw.prepare("UPDATE task SET title = 'renamed by hand' WHERE id = 't-1'").run(); } finally { raw.close(); }
  expect(await pass()).toMatchObject({ ok: true, check: "quick" });
  // A schema change: a change.
  const ddl = new DatabaseSync(file);
  try { ddl.exec("PRAGMA busy_timeout = 5000; CREATE TABLE so_test_extra (id INTEGER PRIMARY KEY)"); } finally { ddl.close(); }
  expect(await pass()).toMatchObject({ ok: true, check: "quick" });
  expect(await pass()).toMatchObject({ ok: true, unchanged: true });

  // Codex review: raw writes the b-tree shape alone missed. A length-shifting rewrite (one value a byte longer, another
  // a byte shorter, same row) and a delete + insert under a new rowid are now seen through each column's total length
  // and the highest rowid.
  const rawly = (sql: string) => { const db = new DatabaseSync(file); try { db.exec("PRAGMA busy_timeout = 5000"); db.exec(sql); } finally { db.close(); } };
  rawly("CREATE TABLE so_test_raw (id INTEGER PRIMARY KEY, title TEXT, body TEXT); INSERT INTO so_test_raw VALUES (1, 'a', 'bbbb'), (2, 'cc', 'dd')");
  expect(await pass()).toMatchObject({ ok: true, check: "quick" });
  rawly("UPDATE so_test_raw SET title = 'aa', body = 'bbb' WHERE id = 1");
  expect(await pass()).toMatchObject({ ok: true, check: "quick" });
  rawly("DELETE FROM so_test_raw WHERE id = 1; INSERT INTO so_test_raw VALUES (3, 'aa', 'bbb')");
  expect(await pass()).toMatchObject({ ok: true, check: "quick" });
  // The stated limit: a raw rewrite to a value of the same length, in place, changes none of these. It waits for the
  // daily copy (the next test shows that copy is made whatever the marker says).
  rawly("UPDATE so_test_raw SET title = 'zz' WHERE id = 3");
  expect(await pass()).toMatchObject({ ok: true, unchanged: true });
});

test("the record older builds trust only ever names a fully checked copy", async () => {
  const file = join(fresh(), "orders.db");
  store = openStore(file);
  const memory = newLiveCopyMemory();
  const start = Date.parse("2026-11-29T00:00:00.000Z");
  const recorded = () => store!.handle.prepare("SELECT latest_file, tried_at FROM live_backup WHERE id = 1").get()!;
  const full = await liveBackupPass(store, file, "test-holder", () => [], () => new Date(start), memory);
  if (full === null || !full.ok || full.unchanged) throw new Error("no copy");
  for (let n = 1; n <= 30; n++) {
    store.createTask({ id: `t-${n}`, title: "a change" }, new Date(start));
    const made = await liveBackupPass(store, file, "test-holder", () => [], () => new Date(start + n * 5 * 60_000), memory);
    expect(made).toMatchObject({ ok: true, check: "quick" });
    // Never a quick copy in the record pre-1B deploys read (scripts/deploy-phases.mjs liveCopyBackup), but the schedule
    // still sees the try.
    expect(String(recorded()["latest_file"])).toBe(full.copy.file);
    expect(String(recorded()["latest_file"]).endsWith(".quick.db")).toBe(false);
    expect(recorded()["tried_at"]).toBe(new Date(start + n * 5 * 60_000).toISOString());
  }
  // Thirty quick copies later (more than the 24 kept), the recorded copy is still in the folder.
  expect(existsSync(full.copy.file)).toBe(true);
});

test("a restart starts conservative, the full check runs at least daily whatever the marker, and a missing copy is never taken as covering", async () => {
  const file = join(fresh(), "orders.db");
  store = openStore(file);
  const start = Date.parse("2026-11-29T00:00:00.000Z");
  const memory = newLiveCopyMemory();
  const at = (ms: number, mine = memory) => liveBackupPass(store!, file, "test-holder", () => [], () => new Date(start + ms), mine);
  expect(await at(0)).toMatchObject({ ok: true, check: "integrity" });
  expect(await at(5 * 60_000)).toMatchObject({ ok: true, unchanged: true });
  // A new loop (a restart, or another process) remembers no copy of its own: it copies, quick-checked.
  const restarted = newLiveCopyMemory();
  const copied = await at(10 * 60_000, restarted);
  expect(copied).toMatchObject({ ok: true, check: "quick" });
  expect(await at(15 * 60_000, restarted)).toMatchObject({ ok: true, unchanged: true });
  // The old loop's copy is no longer the latest: it copies too rather than trusting a copy it didn't make.
  expect(await at(20 * 60_000)).toMatchObject({ ok: true, check: "quick" });
  // A day after the last full check: a copy with the full integrity check, though nothing changed.
  expect(await at(25 * 60_000)).toMatchObject({ ok: true, unchanged: true });
  const daily = await at(24 * 3_600_000 + 60_000);
  expect(daily).toMatchObject({ ok: true, check: "integrity" });
  if (daily === null || !daily.ok || daily.unchanged) throw new Error("no copy");
  expect(daily.copy.file.endsWith(".quick.db")).toBe(false);
  expect(lastFullCheckAt(join(dir, "backups", "live"), databaseTag(file))).toBe(new Date(start + 24 * 3_600_000 + 60_000).toISOString().replace(/\.\d+Z$/, ".000Z"));
  // Its copy removed by hand: the next pass copies rather than skip (and, the newest full check gone with it, fully).
  rmSync(daily.copy.file);
  expect(await at(24 * 3_600_000 + 6 * 60_000)).toMatchObject({ ok: true, check: "integrity" });
});

test("a deploy runs the full integrity check on a quick-checked copy before reusing it", async () => {
  const file = join(fresh(), "orders.db");
  store = openStore(file);
  store.createTask({ id: "t-1", title: "kept" }, new Date());
  const memory = newLiveCopyMemory();
  const t0 = Date.now() - 60_000;
  expect(await liveBackupPass(store, file, "test-holder", () => [], () => new Date(t0), memory)).toMatchObject({ check: "integrity" });
  store.enqueueNotification({ dedupeKey: "n-1", kind: "note", subject: "s", body: "b" }, new Date());
  const quick = await liveBackupPass(store, file, "test-holder", () => [], () => new Date(t0 + 5 * 60_000), memory);
  if (quick === null || !quick.ok || quick.unchanged) throw new Error("no copy");
  expect(quick.check).toBe("quick");
  const attempt = (name: string) => {
    const r: Record<string, unknown> = { backup: join(dir, `${name}.db`), schema: SCHEMA_VERSION };
    return { r, before: liveCopyBackup(file, r, () => {}, t0 + 6 * 60_000) };
  };
  // No record names a quick copy now; should one (defense in depth), the deploy checks it fully first.
  const point = (copy: string) => store!.handle.prepare("UPDATE live_backup SET latest_file = ?, latest_sha256 = ?, latest_at = ?, latest_bytes = ? WHERE id = 1")
    .run(copy, createHash("sha256").update(readFileSync(copy)).digest("hex"), new Date(t0 + 5 * 60_000).toISOString(), readFileSync(copy).length);
  point(quick.copy.file);
  // A sound quick-checked copy is reused.
  expect(attempt("sound").before).not.toBeNull();

  // The same copy with an index whose entry doesn't match its row (in a table the deploy's comparison leaves out):
  // quick_check (which only counts entries) passes it, the full integrity check does not, so the deploy makes its own.
  const swapIndex = (from: string, to: string) => {
    const db = new DatabaseSync(quick.copy.file);
    try {
      const sql = String(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'latency_timeline_by_kind'").get()!["sql"]);
      expect(sql).toContain(from);
      (db as unknown as { enableDefensive?: (on: boolean) => void }).enableDefensive?.(false); // Node 24 opens defensive
      db.exec("PRAGMA writable_schema = ON");
      db.prepare("UPDATE sqlite_master SET sql = ? WHERE name = 'latency_timeline_by_kind'").run(sql.replace(from, to));
    } finally { db.close(); }
  };
  swapIndex("(kind, id)", "(subject, id)");
  const reopened = new DatabaseSync(quick.copy.file);
  try { reopened.prepare("INSERT INTO latency_timeline (kind, subject, started_at, total_ms, milestones_json) VALUES ('deploy', 'x', '2026-11-29T00:00:00.000Z', 1, '[]')").run(); } finally { reopened.close(); }
  swapIndex("(subject, id)", "(kind, id)");
  const damaged = new DatabaseSync(quick.copy.file, { readOnly: true });
  try {
    expect(damaged.prepare("PRAGMA quick_check").get()?.["quick_check"]).toBe("ok");
    expect(damaged.prepare("PRAGMA integrity_check").get()?.["integrity_check"]).not.toBe("ok");
  } finally { damaged.close(); }
  point(quick.copy.file);
  const refused = attempt("damaged");
  expect(refused.before).toBeNull();
  expect(existsSync(String(refused.r["backup"]))).toBe(false);
});
