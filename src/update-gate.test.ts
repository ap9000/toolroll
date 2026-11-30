import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, test } from "vitest";
import { openStore, type Database } from "./store.js";
import { freezeUpdateGate, installUpdateGate, removeUpdateGate, UPDATE_PAUSED, updateAdmissionPaused } from "./update-gate.js";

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
});
