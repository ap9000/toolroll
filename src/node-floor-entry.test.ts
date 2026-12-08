/**
 * The Node SQLite floor at the door (node-floor-entry.ts) and in `up`/`watch` themselves: an old Node never opens the
 * database. It runs itself again under a patched Node already here, or (just switched in by an update, none here) starts
 * the restore once, or refuses; a database at an older schema stays exactly as it was. Nodes are stand-in answers;
 * every file lives in a temporary folder.
 */
import { afterEach, expect, test } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeFloorEntry, readServiceNode, REEXEC_ENV, SERVICE_NODE_FILE, type NodeFloorSeams } from "./node-floor-entry.js";
import { runOperate, EXIT } from "./operate.js";
import { v203Schema } from "../test/schema-history.js";
import type { NodeRuntime } from "./engine-sqlite-floor.js";

const dirs: string[] = [];
afterEach(() => { for (const one of dirs.splice(0)) rmSync(one, { recursive: true, force: true }); });
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), "tr-floor-entry-")); dirs.push(dir); return dir; };

const OLD = { path: "/nodes/v22.22.0/bin/node", version: "22.22.0", arch: "arm64" };
const PATCHED: NodeRuntime = { path: "/nodes/v24.21.0/bin/node", version: "24.21.0", sqlite: "3.53.4", arch: "arm64" };

function world(over: Partial<NodeFloorSeams> = {}) {
  const dir = scratch();
  const db = join(dir, "orders.db");
  const lines: string[] = [];
  const reexecs: { node: string; args: readonly string[]; env: NodeJS.ProcessEnv }[] = [];
  const restores: string[] = [];
  const seams: NodeFloorSeams = {
    sqlite: "3.50.4", node: OLD, env: { PATH: "/usr/bin:/bin", TOOLROLL_DB: db }, home: dir, script: "/rt/dist/bin.js",
    nearby: () => [],
    reexec: async (node, args, env) => { reexecs.push({ node, args, env }); return 7; },
    justSwitched: () => null,
    restore: async o => { restores.push(o.updateId); return { ok: true, message: "Restoring Toolroll 0.9.151." }; },
    write: line => lines.push(line),
    ...over,
  };
  return { dir, db, lines, reexecs, restores, seams };
}

test("a patched Node goes on; the update, help and version answer on any Node", async () => {
  const w = world();
  expect(await nodeFloorEntry(["up"], { ...w.seams, sqlite: "3.53.4" })).toBeNull();
  for (const argv of [["update", "--node", PATCHED.path], ["help"], ["--version"]]) expect(await nodeFloorEntry(argv, w.seams)).toBeNull();
  expect(w.lines).toEqual([]);
});

test("an old Node runs itself again under the patched Node already here, once, and records it for the next update", async () => {
  const w = world({ nearby: arch => arch === "arm64" ? [PATCHED] : [] });
  expect(await nodeFloorEntry(["watch", "--repo", "/r", "--db", w.db], w.seams)).toBe(7);
  expect(w.reexecs).toEqual([{ node: PATCHED.path, args: ["/rt/dist/bin.js", "watch", "--repo", "/r", "--db", w.db],
    env: { PATH: "/nodes/v24.21.0/bin:/usr/bin:/bin", TOOLROLL_DB: w.db, [REEXEC_ENV]: "1" } }]);
  expect(JSON.parse(readFileSync(join(w.dir, SERVICE_NODE_FILE), "utf8"))).toMatchObject({ node: PATCHED.path, nodeVersion: "24.21.0", sqlite: "3.53.4" });
  expect(readServiceNode(w.dir, path => path === PATCHED.path ? PATCHED : { problem: "gone" })).toEqual(PATCHED);
  // Already run again (and somehow still old): never a loop; refused in words instead.
  const again = await nodeFloorEntry(["task", "list"], { ...w.seams, env: { ...w.seams.env, [REEXEC_ENV]: "1" } });
  expect(again).toBe(1);
  expect(w.reexecs).toHaveLength(1);
  expect(w.lines.at(-1)).toMatch(/^Toolroll can't run on this Node\. This computer runs Node 22\.22\.0 .* SQLite 3\.50\.4 has the WAL-reset bug.* Nothing was changed\.$/);
});

test("just switched in by an update with no patched Node: up and watch start the restore once, then refuse", async () => {
  const w = world({ justSwitched: () => ({ id: "u-1", from: "0.9.151", to: "0.9.152" }) });
  expect(await nodeFloorEntry(["watch", "--db", w.db], w.seams)).toBe(1);
  expect(w.restores).toEqual(["u-1"]);
  expect(w.lines[0]).toMatch(/^Toolroll 0\.9\.152 can't start on this Node, so it is going back to 0\.9\.151, which the update replaced \(Restoring Toolroll 0\.9\.151\.\)\. .*Install one .*After that, update again\.$/);
  // The service and its watches start together: only the first starts the restore.
  expect(await nodeFloorEntry(["up", "--db", w.db], w.seams)).toBe(1);
  expect(w.restores).toEqual(["u-1"]);
  expect(w.lines[1]).toMatch(/^Toolroll can't run on this Node\./);
  // An ordinary command never restores anything.
  const other = world({ justSwitched: () => ({ id: "u-2", from: "0.9.151", to: "0.9.152" }) });
  expect(await nodeFloorEntry(["task", "list"], other.seams)).toBe(1);
  expect(other.restores).toEqual([]);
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

test("a recorded Node that no longer runs as a patched Node is not offered to the next update", () => {
  const dir = scratch();
  writeFileSync(join(dir, SERVICE_NODE_FILE), JSON.stringify({ version: 1, node: PATCHED.path }));
  expect(readServiceNode(dir, () => ({ ...PATCHED, sqlite: "3.50.4" }))).toBeNull();
  expect(readServiceNode(dir, () => ({ problem: "gone" }))).toBeNull();
  expect(readServiceNode(join(dir, "none"))).toBeNull();
});
