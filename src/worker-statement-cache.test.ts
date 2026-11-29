/** The read worker's statement cache (worker-statement-cache.ts): plain reads compile once; nothing else is kept, and no
 * caller's statement settings reach another caller. */
import { expect, test } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STATEMENT_CACHE_MAX, cacheStatements, cacheableRead } from "./worker-statement-cache.js";
import type { Database } from "./store.js";

function counted(): { db: Database; prepared: string[] } {
  const native = new DatabaseSync(":memory:");
  native.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t (v) VALUES ('a'), ('b')");
  const prepared: string[] = [];
  const db = new Proxy(native, { get(target, property) {
    if (property === "prepare") return (sql: string) => { prepared.push(sql); return target.prepare(sql); };
    const value = Reflect.get(target, property, target) as unknown;
    return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
  } }) as unknown as Database;
  return { db: cacheStatements(db), prepared };
}

test("only plain reads naming no temp table are kept", () => {
  for (const sql of ["SELECT 1", "  -- why\nWITH x AS (SELECT 1) SELECT * FROM x", "select v from t where id = ?"]) expect(cacheableRead(sql), sql).toBe(true);
  for (const sql of ["INSERT INTO t (v) VALUES ('c')", "WITH x AS (SELECT 1) INSERT INTO t (v) SELECT 'c'", "UPDATE t SET v = 'z'", "DELETE FROM t",
    "PRAGMA data_version", "CREATE TEMP TABLE x AS SELECT 1", "SELECT * FROM temp.\"so_work_ranked_0\"", "SELECT * FROM so_work_ranked_1", "BEGIN", "COMMIT"]) {
    expect(cacheableRead(sql), sql).toBe(false);
  }
});

test("a read compiles once and answers every caller; writes compile each time", () => {
  const { db, prepared } = counted();
  for (let i = 0; i < 3; i++) expect(db.prepare("SELECT v FROM t WHERE id = ?").get(2)?.["v"]).toBe("b");
  expect(prepared.filter(sql => sql.startsWith("SELECT v"))).toHaveLength(1);
  for (let i = 0; i < 2; i++) db.prepare("UPDATE t SET v = v WHERE id = 1").run();
  expect(prepared.filter(sql => sql.startsWith("UPDATE"))).toHaveLength(2);
  // A write is seen by the kept read.
  db.prepare("UPDATE t SET v = 'c' WHERE id = 2").run();
  expect(db.prepare("SELECT v FROM t WHERE id = ?").get(2)?.["v"]).toBe("c");
});

test("a caller that changes its statement's settings gets its own: the shared one is untouched", () => {
  const { db } = counted();
  const sql = "SELECT id FROM t WHERE id = 1";
  const mine = db.prepare(sql) as ReturnType<Database["prepare"]> & { setReadBigInts(on: boolean): void };
  mine.setReadBigInts(true);
  expect(mine.get()?.["id"]).toBe(1n);
  expect(db.prepare(sql).get()?.["id"]).toBe(1);
  // Iterating is the caller's own statement too, and a shared read during it still answers.
  const rows = (db.prepare("SELECT v FROM t ORDER BY id") as unknown as { iterate(): Iterable<Record<string, unknown>> }).iterate();
  const seen: unknown[] = [];
  for (const row of rows) { seen.push(row["v"]); expect(db.prepare("SELECT v FROM t ORDER BY id").all()).toHaveLength(2); }
  expect(seen).toEqual(["a", "b"]);
});

test("bounded: past the limit the oldest is compiled again", () => {
  const { db, prepared } = counted();
  for (let i = 0; i <= STATEMENT_CACHE_MAX; i++) db.prepare(`SELECT ${i} AS n`).get();
  db.prepare(`SELECT ${STATEMENT_CACHE_MAX} AS n`).get();
  expect(prepared.filter(sql => sql === `SELECT ${STATEMENT_CACHE_MAX} AS n`)).toHaveLength(1);
  db.prepare("SELECT 0 AS n").get();
  expect(prepared.filter(sql => sql === "SELECT 0 AS n")).toHaveLength(2);
});

test("a schema change by another connection is read at once: a kept SELECT * names the new column (Codex round 1, finding 3)", () => {
  const dir = mkdtempSync(join(tmpdir(), "so-worker-statements-"));
  try {
    const file = join(dir, "orders.db");
    const writer = new DatabaseSync(file);
    writer.exec("PRAGMA journal_mode=WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t (v) VALUES ('a')");
    const reader = cacheStatements(new DatabaseSync(file, { readOnly: true }) as unknown as Database);
    const held = reader.prepare("SELECT * FROM t");
    expect(Object.keys(held.all()[0]!)).toEqual(["id", "v"]);
    expect(Object.keys(reader.prepare("SELECT * FROM t").all()[0]!)).toEqual(["id", "v"]);
    writer.exec("ALTER TABLE t ADD COLUMN w TEXT DEFAULT 'x'");
    // A statement prepared now, and one a caller kept from before, both read the new shape.
    expect(reader.prepare("SELECT * FROM t").all()[0]).toEqual({ id: 1, v: "a", w: "x" });
    expect(held.all()[0]).toEqual({ id: 1, v: "a", w: "x" });
    reader.close(); writer.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
