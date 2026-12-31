import { ChildProcess, exec, execFile, fork, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { afterEach, expect, test, vi } from "vitest";
import { allowProgramsInSaves, playsAnotherProcess, takeProgramsInSaves } from "../test/no-programs-in-saves.js";
import { loadPtySpawn } from "./pty-spawn.js";
import { openStore, type Store } from "./store.js";

const dirs: string[] = [], stores: Store[] = [];
const opened = (): Store => {
  const dir = mkdtempSync(join(tmpdir(), "so-no-programs-"));
  dirs.push(dir);
  const store = openStore(join(dir, "orders.db"));
  stores.push(store);
  return store;
};
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function startsAProgram(): void { spawnSync("/bin/echo", ["hello", "there"]); }
function savesSlowly(store: Store): void { store.transact(startsAProgram); }

test("a program started while a save holds the database is found, with the save and who asked", () => {
  savesSlowly(opened());
  expect(takeProgramsInSaves()).toEqual([{ program: "echo", ms: expect.any(Number),
    save: expect.stringMatching(/^savesSlowly \(src\/no-programs-in-saves\.test\.ts:/), caller: expect.stringMatching(/^startsAProgram \(src\/no-programs-in-saves\.test\.ts:/) }]);
});

const ended = async (child: ChildProcess): Promise<void> => { if (child.exitCode === null) await once(child, "exit"); };
test.each<[string, () => Promise<unknown>]>([
  ["spawn", () => ended(spawn("/bin/echo", ["hello"]))],
  ["execFile", () => ended(execFile("/bin/echo", ["hello"]))],
  ["exec", () => ended(exec("/bin/echo"))],
  ["fork", () => ended(fork("echo", [], { silent: true, execArgv: ["--version"] }))],
  ["promisified execFile", () => promisify(execFile)("/bin/echo", ["hello"])],
  ["promisified exec", () => promisify(exec)("/bin/echo")],
  ["ChildProcess.spawn", () => {
    const child = new ChildProcess();
    Reflect.apply(Reflect.get(child, "spawn"), child, [{ file: "/bin/echo", args: ["echo", "hello"], stdio: "ignore" }]);
    return ended(child);
  }],
  ["a terminal", () => new Promise(done => { loadPtySpawn()!("/bin/echo", ["hello"], { cwd: "/", env: {}, cols: 80, rows: 24 }).onExit(done); })],
])("%s in a save is found although nobody waits for it", async (name, start) => {
  const program = name.endsWith("exec") ? "sh" : name === "fork" ? basename(process.execPath) : "echo";
  let running: Promise<unknown> = Promise.resolve();
  opened().transact(() => { running = start(); });
  await running;
  expect(takeProgramsInSaves()).toMatchObject([{ program, caller: expect.stringContaining("no-programs-in-saves.test.ts") }]);
  await start();
  expect(takeProgramsInSaves()).toEqual([]);
});

test("before the save, after it, after one that failed, and in a read there is nothing to find", () => {
  const store = opened();
  startsAProgram();
  store.transact(() => {});
  startsAProgram();
  expect(() => store.transact(() => { throw new Error("no"); })).toThrow("no");
  startsAProgram();
  store.savepoint(startsAProgram);
  expect(takeProgramsInSaves()).toEqual([]);
});

test("rolling back to a savepoint keeps the database held", () => {
  const store = opened();
  store.transact(() => {
    try { store.savepoint(() => { throw new Error("no"); }); } catch { /* only the savepoint */ }
    startsAProgram();
  });
  expect(takeProgramsInSaves()).toHaveLength(1);
});

test("only a Store counts, including one in memory", () => {
  const dir = mkdtempSync(join(tmpdir(), "so-no-programs-"));
  dirs.push(dir);
  const lock = new DatabaseSync(join(dir, "checkout.db"));
  lock.exec("BEGIN IMMEDIATE");
  startsAProgram();
  lock.exec("COMMIT");
  lock.close();
  expect(takeProgramsInSaves()).toEqual([]);
  const memory = openStore(":memory:");
  savesSlowly(memory);
  memory.close();
  expect(takeProgramsInSaves()).toHaveLength(1);
});

test.each([
  ["commented", "-- note\n /* write */ BEGIN   IMMEDIATE", ""],
  ["prepared", "BEGIN EXCLUSIVE", ""],
  ["deferred", "BEGIN", "UPDATE task SET title = title"],
  ["savepoint", "SAVEPOINT outer", "UPDATE task SET title = title"],
  ["partial rollback", "BEGIN IMMEDIATE", "SAVEPOINT part"],
])("a %s write holds the database until the transaction ends", (kind, begin, next) => {
  const db = opened().handle;
  if (kind === "prepared") db.prepare(begin).run();
  else db.exec(begin);
  if (next) db.prepare(next).run();
  if (kind === "partial rollback") db.exec("ROLLBACK TRANSACTION TO SAVEPOINT part");
  startsAProgram();
  db.exec("ROLLBACK");
  startsAProgram();
  expect(takeProgramsInSaves()).toHaveLength(1);
});

test("reloading the tripwire keeps one observer", async () => {
  vi.resetModules();
  const again = await import("../test/no-programs-in-saves.js");
  savesSlowly(opened());
  expect(again.takeProgramsInSaves()).toHaveLength(1);
  expect(takeProgramsInSaves()).toEqual([]);
});

test("a test that means to do it says why, and only for itself", () => {
  expect(() => allowProgramsInSaves("because", startsAProgram)).toThrow("Say why");
  const store = opened();
  store.transact(() => allowProgramsInSaves("this test is about what the wait looks like", startsAProgram));
  expect(takeProgramsInSaves()).toEqual([]);
  allowProgramsInSaves("an exemption cannot cover a later save", () => savesSlowly(store));
  expect(takeProgramsInSaves()).toHaveLength(1);
  savesSlowly(store);
  expect(takeProgramsInSaves()).toHaveLength(1);
});

test("a lock another process holds isn't a save of ours, and our own saves are still watched", () => {
  const store = opened(), other = playsAnotherProcess(new DatabaseSync(join(dirs.at(-1)!, "orders.db")));
  other.exec("BEGIN IMMEDIATE");
  startsAProgram();
  expect(takeProgramsInSaves()).toEqual([]);
  other.exec("COMMIT");
  savesSlowly(store);
  expect(takeProgramsInSaves()).toHaveLength(1);
  other.close();
});

test.each(["read", "write"])("a temporary table made during a %s", kind => {
  const store = opened();
  store.handle.exec("BEGIN");
  store.handle.prepare('CREATE TEMP TABLE "ranked" (id INTEGER)').run();
  store.handle.prepare('INSERT INTO temp."ranked" VALUES (1)').run();
  if (kind === "write") store.handle.exec("CREATE TABLE kept (id INTEGER); INSERT INTO kept SELECT id FROM temp.ranked");
  startsAProgram();
  store.handle.exec("ROLLBACK");
  expect(takeProgramsInSaves()).toHaveLength(kind === "write" ? 1 : 0);
});

test("an exemption for an existing lock cannot hide a new save", () => {
  const other = opened(), store = opened();
  other.handle.exec("BEGIN IMMEDIATE");
  try {
    allowProgramsInSaves("the other connection is deliberately held", () => {
      startsAProgram();
      savesSlowly(store);
    });
  } finally { other.handle.exec("ROLLBACK"); }
  expect(takeProgramsInSaves()).toHaveLength(1);
});

test("the next test is watched again", () => {
  savesSlowly(opened());
  expect(takeProgramsInSaves()).toHaveLength(1);
});
