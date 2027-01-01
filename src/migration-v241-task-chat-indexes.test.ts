/** v241: the indexes one task's chat reads by (task-conversation.test.ts holds its queries to them). An existing file gets
 * them, and keeps every row it had. */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, test } from "vitest";
import { v240Schema, V240_SHAPE_SHA256 } from "../test/schema-history.js";
import { V241_DDL } from "./query-index-schema.js";
import { BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { openStore, readSchemaVersion, SCHEMA_VERSION } from "./store.js";

const AT = "2026-12-29T10:00:00.000Z";
let dir: string, file: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "task-chat-indexes-")); file = join(dir, "orders.db"); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** A v240 file with a finished build: a note its agent got, an answered question and a note on its result. */
function v240File(): void {
  const db = new DatabaseSync(file);
  db.exec(v240Schema());
  expect(schemaShape(db)).toBe(V240_SHAPE_SHA256);
  db.exec("INSERT INTO schema_version VALUES (240)");
  db.prepare("INSERT INTO workspace_identity (singleton, workspace_id, recovery_generation, created_at) VALUES (1, ?, ?, ?)").run(randomUUID(), randomUUID().replaceAll("-", ""), AT);
  // Only these rows matter here, so what they point at is left out.
  db.exec("PRAGMA foreign_keys = OFF");
  db.prepare("INSERT INTO task_steer (task_ref, author, note, created_at, delivered_at, attached_at, attached_run, authorship_state) VALUES (1, 'ana', 'Keep the name.', ?, ?, ?, 1, 'verified')").run(AT, AT, AT);
  db.prepare(`INSERT INTO decision (run, urgency, recap, question, options, recommendation, created_at, state, choice, answered_at, answered_by, answered_via)
    VALUES (1, 'blocking', 'r', 'Which size?', '[{"id":"a","label":"60 points"}]', 'a', ?, 'answered', 'a', ?, 'ana', 'phone')`).run(AT, AT);
  db.prepare("INSERT INTO diff_comment (artifact, artifact_sha, run, path, line, note, author, created_at) VALUES (1, 'sha', 1, 'src/a.ts', 1, 'Make it clear.', 'ana', ?)").run(AT);
  db.close();
}
const rows = () => {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return ["task_steer", "decision", "diff_comment"].map(table => db.prepare(`SELECT * FROM ${table}`).all()); } finally { db.close(); }
};

test("a v240 file gets the indexes and keeps its notes, questions and comments", () => {
  v240File();
  const before = rows(), steps: string[] = [];
  expect(before.map(table => table.length)).toEqual([1, 1, 1]);
  const store = openStore(file, { migrationStep: step => steps.push(step) });
  try {
    expect(steps.slice(-2)).toEqual(["task-chat-indexes", "lead-profile"]);
    expect(readSchemaVersion(store.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
    expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
    const added = store.handle.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map(row => String(row["name"]));
    expect(added).toEqual(expect.arrayContaining(V241_DDL.map(ddl => ddl.split(" ")[2])));
  } finally { store.close(); }
  expect(rows()).toEqual(before);
  const again: string[] = [];
  openStore(file, { migrationStep: step => again.push(step) }).close();
  expect(again).toEqual([]);
});

test("an upgrade that stopped before the indexes goes on, and one that changed is refused", () => {
  v240File();
  expect(() => openStore(file, { migrationStep: step => { if (step === "task-chat-indexes") throw new Error("stopped here"); } })).toThrow("stopped here");
  openStore(file).close();
  const db = new DatabaseSync(file);
  expect(schemaShape(db)).toBe(BASELINE_SHAPE_SHA256);
  db.exec("DROP INDEX decision_run; CREATE INDEX decision_run ON decision(state)");
  db.close();
  expect(() => openStore(file)).toThrow("the index decision_run has an unknown shape");
});
