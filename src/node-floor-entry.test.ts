/**
 * The Node SQLite floor at the door (node-floor-entry.ts) and in `up`/`watch` themselves: an old Node never opens the
 * database, and nothing switches or runs another Node by itself. The automatic restore fires only on the first start of
 * `up`/`watch` after an update switched this very release in, for this very database, claimed by one start. Every file
 * lives in a temporary folder; the restore is a stand-in.
 */
import { afterEach, expect, test } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimRestore, FRESH_SWITCH_MS, nodeFloorEntry, restoreMarkFile, type NodeFloorSeams, type SwitchedIn } from "./node-floor-entry.js";
import { runOperate, EXIT } from "./operate.js";
import { v203Schema } from "../test/schema-history.js";

const dirs: string[] = [];
afterEach(() => { for (const one of dirs.splice(0)) rmSync(one, { recursive: true, force: true }); });
const scratch = () => { const dir = realpathSync(mkdtempSync(join(tmpdir(), "tr-floor-entry-"))); dirs.push(dir); return dir; };

const OLD = { path: "/nodes/v22.22.0/bin/node", version: "22.22.0", arch: "arm64" };
const NOW = new Date("2026-12-08T12:00:00.000Z");

/** A state folder with a database, this release's dist, and the update that switched it in `minutesAgo`. */
function world(o: { minutesAgo?: number; over?: Partial<NodeFloorSeams>; journalDb?: string } = {}) {
  const dir = scratch();
  const db = join(dir, "orders.db");
  writeFileSync(db, "");
  const dist = join(dir, "staged-upgrades", "release-0.9.152-x", "runtime", "node_modules", "toolroll", "dist");
  mkdirSync(dist, { recursive: true });
  const backup = join(dir, "staged-upgrades", "release-0.9.152-x", "orders.backup.db");
  writeFileSync(backup, "");
  const last: SwitchedIn = { id: "11111111-2222-3333-4444-555555555555", kind: "update", from: "0.9.151", to: "0.9.152", toDist: dist,
    databaseFile: o.journalDb ?? db, finishedAt: new Date(NOW.getTime() - (o.minutesAgo ?? 1) * 60_000).toISOString(), backupPath: backup };
  const lines: string[] = [];
  const restores: string[] = [];
  const seams: NodeFloorSeams = {
    sqlite: "3.50.4", node: OLD, env: { PATH: "/usr/bin:/bin" }, home: dir, now: () => NOW, dist, version: "0.9.152",
    candidates: () => ["/nodes/v24.21.0/bin/node"],
    lastUpdate: () => last,
    restore: async r => { restores.push(r.updateId); return { ok: true, message: "Restoring Toolroll 0.9.151." }; },
    write: line => lines.push(line),
    ...o.over,
  };
  return { dir, db, dist, last, lines, restores, seams };
}

test("a patched Node goes on; the update, help and version answer on any Node", async () => {
  const w = world();
  expect(await nodeFloorEntry(["up", "--db", w.db], { ...w.seams, sqlite: "3.53.4" })).toBeNull();
  for (const argv of [["update", "--node", "/nodes/v24.21.0/bin/node"], ["help"], ["--version"]]) expect(await nodeFloorEntry(argv, w.seams)).toBeNull();
  expect(w.lines).toEqual([]);
  expect(w.restores).toEqual([]);
});

test("an old Node is refused in plain words, with the Node paths here listed (never run) and the exact command", async () => {
  const w = world({ over: { lastUpdate: () => null } });
  expect(await nodeFloorEntry(["task", "list", "--db", w.db], w.seams)).toBe(1);
  expect(w.lines).toEqual([expect.stringMatching(/^Toolroll can't run on this Node\. This computer runs Node 22\.22\.0 \(\/nodes\/v22\.22\.0\/bin\/node\), whose SQLite 3\.50\.4 has the WAL-reset bug.*Node 22\.23 or newer, Node 24\.21 or newer, or Node 26 from nodejs\.org works.*\/nodes\/v24\.21\.0\/bin\/node.*then run: toolroll update --node <path to that node> --yes\. Nothing was changed\.$/)]);
});

test("the first up or watch after an update switched this release in, for this database, starts the restore; one start claims it", async () => {
  const w = world();
  const starts = await Promise.all([nodeFloorEntry(["watch", "--db", w.db], w.seams), nodeFloorEntry(["up", "--db", w.db], w.seams), nodeFloorEntry(["watch", "--db", w.db], w.seams)]);
  expect(starts).toEqual([1, 1, 1]);
  expect(w.restores).toEqual([w.last.id]);
  expect(w.lines.filter(line => line.startsWith("Toolroll 0.9.152 can't start on this Node, so it is going back to 0.9.151, which the update replaced (Restoring Toolroll 0.9.151.)."))).toHaveLength(1);
  expect(w.lines.filter(line => line.startsWith("Toolroll can't run on this Node."))).toHaveLength(2);
  expect(existsSync(join(w.dir, restoreMarkFile(w.last.id)))).toBe(true);
  // A later start (the claim stands) refuses.
  expect(await nodeFloorEntry(["up", "--db", w.db], w.seams)).toBe(1);
  expect(w.restores).toHaveLength(1);
});

test("never on a normal restart, help, another command, another database, another runtime or an older update", async () => {
  const cases: [string, ReturnType<typeof world>, string[]][] = [];
  const stale = world({ minutesAgo: FRESH_SWITCH_MS / 60_000 + 1 });
  cases.push(["normal restart", stale, ["up", "--db", stale.db]]);
  const help = world();
  cases.push(["--help", help, ["up", "--help", "--db", help.db]]);
  const other = world();
  cases.push(["ordinary command", other, ["task", "list", "--db", other.db]]);
  const elsewhere = world();
  const second = join(elsewhere.dir, "other.db");
  writeFileSync(second, "");
  cases.push(["another database beside it", elsewhere, ["watch", "--db", second]]);
  const runtime = world();
  cases.push(["another runtime", runtime, ["up", "--db", runtime.db]]);
  runtime.seams.dist = runtime.dir;
  const older = world();
  older.last.to = "0.9.150";
  cases.push(["an update to another release", older, ["up", "--db", older.db]]);
  const noBackup = world();
  rmSync(noBackup.last.backupPath!);
  cases.push(["its backup gone", noBackup, ["up", "--db", noBackup.db]]);
  for (const [why, w, argv] of cases) {
    expect(await nodeFloorEntry(argv, w.seams), why).toBe(1);
    expect(w.restores, why).toEqual([]);
    expect(w.lines.at(-1), why).toMatch(/^Toolroll can't run on this Node\./);
  }
});

test("a restore that couldn't be launched lets the claim go, so the next start tries again", async () => {
  let attempt = 0;
  const w = world({ over: { restore: async () => (++attempt === 1 ? { ok: false, message: "launchctl refused" } : { ok: true, message: "Restoring Toolroll 0.9.151." }) } });
  expect(await nodeFloorEntry(["up", "--db", w.db], w.seams)).toBe(1);
  expect(w.lines[0]).toContain("it couldn't go back to 0.9.151 by itself (launchctl refused)");
  expect(existsSync(join(w.dir, restoreMarkFile(w.last.id)))).toBe(false);
  expect(await nodeFloorEntry(["up", "--db", w.db], w.seams)).toBe(1);
  expect(attempt).toBe(2);
  expect(claimRestore(w.dir, w.last.id, NOW)).toBeNull();
});

test("up and watch refuse an old Node before the migrating open: a v203 database stays at v203, untouched", async () => {
  for (const command of ["up", "watch"]) {
    const dir = scratch();
    const file = join(dir, "orders.db");
    const raw = new DatabaseSync(file);
    try {
      raw.exec(v203Schema());
      raw.prepare("INSERT INTO schema_version (version) VALUES (203)").run();
      raw.prepare("INSERT INTO workspace_identity (singleton, workspace_id, recovery_generation, created_at) VALUES (1, ?, ?, '2026-12-07T00:00:00.000Z')")
        .run(randomUUID(), randomBytes(16).toString("hex"));
    } finally { raw.close(); }
    const bytes = readFileSync(file);
    const lines: string[] = [];
    const code = await runOperate(command, ["--db", file, "--json", ...(command === "watch" ? ["--runner", "r", "--token", "t", "--repo", dir] : [])], line => lines.push(line), { nodeSqlite: "3.50.4" });
    expect(code, lines.join("\n")).toBe(EXIT.refused);
    expect(lines.join("\n")).toContain("has the WAL-reset bug");
    expect(readFileSync(file).equals(bytes)).toBe(true);
    expect(existsSync(`${file}-wal`) ? statSync(`${file}-wal`).size : 0).toBe(0);
    const after = new DatabaseSync(file, { readOnly: true });
    try { expect(after.prepare("SELECT version FROM schema_version").get()).toEqual({ version: 203 }); } finally { after.close(); }
  }
});

