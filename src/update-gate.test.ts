import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, test } from "vitest";
import { openStore, type Database } from "./store.js";
import { freezeUpdateGate, installUpdateGate, isSqliteBusy, removeUpdateGate, retrySqliteBusy, UPDATE_PAUSED, updateAdmissionPaused } from "./update-gate.js";

describe("update-gate", () => {
  test("SQLite gate refuses racing admissions, lets an owned conversation finish, and freezes before swap", () => {
    const dir = mkdtempSync(join(tmpdir(), "so-update-gate-"));
    const dbFile = join(dir, "orders.db");
    openStore(dbFile).close();
    const db = new DatabaseSync(dbFile) as unknown as Database;
    const id = randomUUID();
    try {
      installUpdateGate(db, id);
      installUpdateGate(db, id);
      expect(updateAdmissionPaused(db)).toBe(true);
      expect(() => db.exec("INSERT INTO claim(lease_id) VALUES('new')")).toThrow(UPDATE_PAUSED);
      expect(() => db.exec("INSERT INTO mate_turn(id) VALUES(1)")).toThrow(UPDATE_PAUSED);
      expect(() => db.exec("INSERT INTO chat_turn(id) VALUES(1)")).toThrow(UPDATE_PAUSED);
      // A lead's follow-up step is permitted by the gate; ordinary NOT NULL
      // constraints still refuse this deliberately incomplete fixture row.
      expect(() => db.exec("INSERT INTO chat_turn(id,mate_turn) VALUES(1,1)")).not.toThrow(UPDATE_PAUSED);
      expect(() => removeUpdateGate(db, randomUUID())).toThrow(/does not own/);
      expect(freezeUpdateGate(db, id)).toBe(true);
      expect(() => db.exec("INSERT INTO chat_turn(id,mate_turn) VALUES(1,1)")).toThrow(UPDATE_PAUSED);
      expect(() => db.exec("INSERT INTO run(id,parent_run) VALUES(1,1)")).toThrow(UPDATE_PAUSED);
      removeUpdateGate(db, id);
      expect(updateAdmissionPaused(db)).toBe(false);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("transient SQLITE_BUSY during gate writes is retried with backoff instead of refused", () => {
    const dir = mkdtempSync(join(tmpdir(), "so-update-gate-busy-"));
    const dbFile = join(dir, "orders.db");
    openStore(dbFile).close();
    const real = new DatabaseSync(dbFile) as unknown as Database;
    const id = randomUUID();
    let busyLeft = 2;
    const busy = Object.assign(new Error("database is locked"), { errcode: 5 });
    expect(isSqliteBusy(busy)).toBe(true);
    const flaky = {
      exec: (sql: string) => {
        if (sql === "BEGIN IMMEDIATE" && busyLeft > 0) { busyLeft--; throw busy; }
        return real.exec(sql);
      },
      prepare: (sql: string) => real.prepare(sql),
      close: () => real.close(),
    } as unknown as Database;
    try {
      installUpdateGate(flaky, id);
      expect(busyLeft).toBe(0);
      expect(updateAdmissionPaused(real)).toBe(true);
      busyLeft = 2;
      expect(freezeUpdateGate(flaky, id)).toBe(true);
      expect(busyLeft).toBe(0);
      busyLeft = 2;
      removeUpdateGate(flaky, id);
      expect(busyLeft).toBe(0);
      expect(updateAdmissionPaused(real)).toBe(false);
      // Direct retry helper backs off and succeeds once contention clears.
      const waits: number[] = [];
      let tries = 0;
      const value = retrySqliteBusy(() => {
        tries++;
        if (tries < 3) throw busy;
        return "ok";
      }, { attempts: 4, baseMs: 10, sleepSync: ms => waits.push(ms) });
      expect(value).toBe("ok");
      expect(waits).toEqual([10, 20]);
    } finally {
      real.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
