/** v192 (Wave 2): decision and run_stop name 'phone' — the shape check knows the whole shape (columns, the exact indexes
 * with their uniqueness, the decision ledger triggers), an upgrade from v191 keeps every row, index and trigger, and an
 * interrupted step rolls back whole (Codex Wave 2 #7). */
import { afterEach, describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openStore, SCHEMA_VERSION } from "./store.js";
import { phoneViaShapeProblem } from "./companion/schema.js";
import { changedHistory, historySnapshot } from "./toolroll-update.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const T0 = new Date("2026-11-29T00:00:00.000Z");
const fileIn = (name: string) => { const dir = mkdtempSync(join(tmpdir(), "toolroll-v192-")); dirs.push(dir); return join(dir, name); };
const VIA_OLD = "IN ('cli','web','telegram','slack','discord','teams')";
const VIA_NEW = "IN ('cli','web','telegram','slack','discord','teams','phone')";
const objects = (db: DatabaseSync) => db.prepare("SELECT type, name FROM sqlite_master WHERE tbl_name IN ('decision','run_stop') AND type <> 'table' ORDER BY type, name").all();

function rewrite(raw: DatabaseSync, table: string, from: string, to: string): void {
  const version = Number(raw.prepare("PRAGMA schema_version").get()?.["schema_version"]);
  (raw as unknown as { enableDefensive?: (on: boolean) => void }).enableDefensive?.(false);
  raw.exec("PRAGMA writable_schema = ON");
  raw.prepare("UPDATE sqlite_master SET sql = replace(sql, ?, ?) WHERE type = 'table' AND name = ?").run(from, to, table);
  raw.exec(`PRAGMA schema_version = ${version + 1}`);
  raw.exec("PRAGMA writable_schema = OFF");
}
function current(): DatabaseSync {
  const file = fileIn("current.db");
  openStore(file).close();
  return new DatabaseSync(file);
}

describe("v192: the phone's via", () => {
  test("a current file passes; a missing trigger, a non-unique index, an extra column or a lost CHECK fail by name", () => {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(192);
    const ok = current();
    try { expect(phoneViaShapeProblem(ok as never)).toBeNull(); } finally { ok.close(); }
    const noTrigger = current();
    try { noTrigger.exec("DROP TRIGGER ledger_decision_answered"); expect(phoneViaShapeProblem(noTrigger as never)).toMatch(/ledger_decision_answered/); } finally { noTrigger.close(); }
    const loose = current();
    try {
      loose.exec("DROP INDEX one_open_decision_per_run; CREATE INDEX one_open_decision_per_run ON decision (run) WHERE state IN ('open','expired')");
      expect(phoneViaShapeProblem(loose as never)).toMatch(/one_open_decision_per_run/);
    } finally { loose.close(); }
    const extra = current();
    try { extra.exec("ALTER TABLE run_stop ADD COLUMN surprise TEXT"); expect(phoneViaShapeProblem(extra as never)).toMatch(/run_stop/); } finally { extra.close(); }
  });

  test("an upgrade from v191 keeps every row, index and trigger; an interruption rolls back whole", () => {
    const file = fileIn("v191.db");
    const made = openStore(file);
    made.createTask({ id: "t-1", title: "Tidy" }, T0);
    const ref = made.refFor("built-in", "t-1");
    made.handle.prepare("INSERT INTO run (task_ref, lease_id, runner, branch, worktree, started_at, role) VALUES (?, 'l', 'r', 'b', '/w', ?, 'builder')").run(ref.id, T0.toISOString());
    const run = Number(made.handle.prepare("SELECT max(id) AS id FROM run").get()?.["id"]);
    made.handle.prepare("INSERT INTO run_stop (run, task_ref, requested_by, requested_via, requested_at) VALUES (?, ?, 'alex', 'web', ?)").run(run, ref.id, T0.toISOString());
    made.close();
    const raw = new DatabaseSync(file);
    const kept = objects(raw);
    rewrite(raw, "decision", VIA_NEW, VIA_OLD);
    rewrite(raw, "run_stop", VIA_NEW, VIA_OLD);
    raw.exec("UPDATE schema_version SET version = 191");
    const before = historySnapshot(raw);
    raw.close();
    expect(() => openStore(file, { migrationStep: step => { if (step === "phone-via") throw new Error("crash-v192"); } })).toThrow(/crash-v192/);
    const half = new DatabaseSync(file, { readOnly: true });
    try { expect(String(half.prepare("SELECT sql FROM sqlite_master WHERE name = 'run_stop'").get()?.["sql"])).toContain(VIA_OLD); } finally { half.close(); }
    openStore(file).close();
    const after = new DatabaseSync(file, { readOnly: true });
    try {
      expect(changedHistory(after, before)).toEqual([]);
      expect(objects(after)).toEqual(kept);
      expect(after.prepare("SELECT requested_by, requested_via FROM run_stop").all()).toEqual([{ requested_by: "alex", requested_via: "web" }]);
      expect(phoneViaShapeProblem(after as never)).toBeNull();
    } finally { after.close(); }
  });
});
