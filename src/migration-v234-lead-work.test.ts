import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { V233_SHAPE_SHA256, v233Schema } from "../test/schema-history.js";
import { BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { openStore, type Database } from "./store.js";

test("v234 upgrades a v233 database in place: old answers have no saved work, the live lead session is off", () => {
  const dir = mkdtempSync(join(tmpdir(), "lead-work-v234-"));
  try {
    const file = join(dir, "orders.db"), db = new DatabaseSync(file);
    db.exec(v233Schema());
    expect(schemaShape(db as unknown as Database)).toBe(V233_SHAPE_SHA256);
    db.exec("INSERT INTO schema_version VALUES (233)");
    db.prepare("INSERT INTO workspace_identity (singleton, workspace_id, recovery_generation, created_at) VALUES (1, ?, ?, ?)").run(randomUUID(), randomUUID().replaceAll("-", ""), "2026-12-19T00:00:00.000Z");
    const thread = Number(db.prepare("INSERT INTO lead_thread (approver, ceiling_digest, opened_at, scope_kind) VALUES ('alex', 'c', '2026-12-19T00:00:00.000Z', 'lead')").run().lastInsertRowid);
    db.prepare("INSERT INTO lead_message (thread, role, text, activity, created_at) VALUES (?, 'assistant', 'Hello', '2 reads', '2026-12-19T00:00:01.000Z')").run(thread);
    db.prepare("INSERT INTO lead_config (account, name, persona, updated_at) VALUES ('alex', 'Rosa', '', '2026-12-19T00:00:00.000Z')").run();
    db.close();
    const store = openStore(file);
    try {
      expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
      expect(store.listLeadMessages(thread, 5)).toEqual([expect.objectContaining({ text: "Hello", activity: "2 reads" })]);
      expect(store.listLeadMessages(thread, 5)[0]).not.toHaveProperty("work");
      expect(store.handle.prepare("SELECT name, live_session FROM lead_config").get()).toMatchObject({ name: "Rosa", live_session: 0 });
      store.appendLeadMessage({ thread, turn: null, role: "assistant", text: "Done", work: "{}" }, new Date("2026-12-19T00:00:02.000Z"));
      expect(store.listLeadMessages(thread, 5).at(-1)).toMatchObject({ text: "Done", work: "{}" });
    } finally { store.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
