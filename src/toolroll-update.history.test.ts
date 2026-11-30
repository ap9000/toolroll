import { test, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changedHistory, historySnapshot, prepareRuntimeUpdate } from "./toolroll-update.js";

/** A small saved database: the ledger tables, an ordinary table, and a WITHOUT ROWID table. */
function saved(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE schema_version(version INTEGER); INSERT INTO schema_version VALUES(190);
    CREATE TABLE action_ledger(seq INTEGER PRIMARY KEY, at TEXT, action TEXT, hash TEXT);
    CREATE TABLE ledger_seal(id INTEGER PRIMARY KEY, through INTEGER, signature TEXT);
    CREATE TABLE ledger_checkpoint(id INTEGER PRIMARY KEY, through INTEGER, head TEXT);
    CREATE TABLE task(id TEXT PRIMARY KEY, title TEXT);
    CREATE TABLE setting(key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID;
    CREATE TABLE run(id INTEGER PRIMARY KEY, finished_at TEXT);
    CREATE TABLE run_process(id INTEGER PRIMARY KEY, run INTEGER REFERENCES run(id), pid INTEGER, observed_at TEXT, exited_at TEXT);
    CREATE TABLE notification(id INTEGER PRIMARY KEY, kind TEXT);
    INSERT INTO action_ledger VALUES(1,'a','started','h1'),(2,'b','finished','h2');
    INSERT INTO ledger_seal VALUES(1,2,'sig');
    INSERT INTO task VALUES('T-1','Keep my work'),('T-2','And this');
    INSERT INTO setting VALUES('theme','dark');
    INSERT INTO run VALUES(1,'x'),(2,NULL),(3,'x');
    INSERT INTO run_process VALUES(1,1,10,'o1','e1'),(2,1,11,'o2','e2'),(3,1,12,'o3','e3'),(4,2,13,'o4',NULL);
    INSERT INTO notification(kind) VALUES('ready'),('failed');`);
  return db;
}
const changes = (edit: string) => { const db = saved(); try { const before = historySnapshot(db); db.exec(edit); return changedHistory(db, before); } finally { db.close(); } };

test("an unchanged database, and one that only adds tables, rows to the ledger or new columns, keeps its history", () => {
  expect(changes("")).toEqual([]);
  expect(changes("CREATE TABLE fresh(x); ALTER TABLE task ADD COLUMN note TEXT; INSERT INTO ledger_checkpoint VALUES(1,2,'h2'); INSERT INTO action_ledger VALUES(3,'c','checkpoint','h3')")).toEqual([]);
});

test("a snapshot is bounded: ordinary tables are only counted, never read row by row", () => {
  const db = saved();
  try {
    db.exec("CREATE TABLE big(id INTEGER PRIMARY KEY, body TEXT); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 50000) INSERT INTO big SELECT i, 'row ' || i FROM n");
    const read: string[] = [], prepare = db.prepare.bind(db);
    db.prepare = (sql: string) => { const s = prepare(sql); const all = s.all.bind(s); s.all = (...a: never[]) => { read.push(sql); return all(...a); }; return s; };
    const before = historySnapshot(db);
    expect(before.find(t => t.name === "big")).toMatchObject({ count: 50000, last: 50000 });
    expect(before.find(t => t.name === "big")!.hash).toBeUndefined();
    db.exec("UPDATE big SET body = 'rewritten' WHERE id = 7");
    expect(changedHistory(db, before)).toEqual([]);
    expect(read.filter(sql => /"big"|"task"|"run_process"|"notification"/.test(sql) && !/^PRAGMA table_info|count\(\*\)/.test(sql))).toEqual([]);
    db.exec("DELETE FROM big WHERE id = 7; INSERT INTO big(body) VALUES('replaced')");
    expect(changedHistory(db, before)).toEqual(["big"]);
  } finally { db.close(); }
});

test("an edited ledger or seal row is refused; a removed one too", () => {
  expect(changes("UPDATE action_ledger SET action='rewritten' WHERE seq=1")).toEqual(["action_ledger"]);
  expect(changes("UPDATE ledger_seal SET signature='forged'")).toEqual(["ledger_seal"]);
  expect(changes("DELETE FROM action_ledger WHERE seq=2; INSERT INTO action_ledger VALUES(3,'b','finished','h2')")).toEqual(["action_ledger"]);
  expect(changes("UPDATE setting SET value='light'")).toEqual(["setting"]);
});

test("a deleted or added ordinary row is refused", () => {
  expect(changes("DELETE FROM task WHERE id='T-2'")).toEqual(["task"]);
  expect(changes("INSERT INTO task VALUES('T-3','new')")).toEqual(["task"]);
  expect(changes("DROP TABLE task")).toEqual(["task"]);
});

test("a dropped column is refused", () => {
  expect(changes("ALTER TABLE task DROP COLUMN title")).toEqual(["task"]);
  expect(changes("ALTER TABLE notification DROP COLUMN kind")).toEqual(["notification"]);
});

test("`toolroll update` where nothing is set up is refused plainly before anything is staged, and no database is made", () => {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "so-update-nodb-")));
  try {
    const databaseFile = join(stateDir, "orders.db");
    const prepared = prepareRuntimeUpdate({ stateDir, databaseFile, current: { version: "0.9.1", dist: join(stateDir, "dist") }, actor: "ada", version: "0.9.2", when: "now" }, new Date());
    expect(prepared).toEqual({ refused: `Toolroll isn't set up on this computer yet (there's no database at ${databaseFile}), so there's nothing to update. Nothing was changed. To get the newest command, run npm install -g toolroll@latest.` });
    expect(existsSync(databaseFile)).toBe(false);
    expect(existsSync(join(stateDir, "staged-upgrades"))).toBe(false);
  } finally { rmSync(stateDir, { recursive: true, force: true }); }
});
