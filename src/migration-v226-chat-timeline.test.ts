/**
 * Schema v226 migration test: the Chat v2 timeline tables (unified/chat-v2.md §2, slice V2-A1).
 */
import { randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { BASELINE_SCHEMA_VERSION, BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { openStore, readSchemaVersion, SCHEMA_VERSION, UPDATE_SAFE_MIGRATIONS, updateSafeSchema, type Database } from "./store.js";
import { CHAT_V2_TABLES, chatTimelineShapeProblem } from "./chat-timeline-schema.js";
import { v224Schema, V224_SHAPE_SHA256 } from "../test/schema-history.js";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (path: string) => Database };

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const T0 = "2026-12-13T09:00:00.000Z";

/** A v224 database as 0.9.177 wrote it, with a shared thread and its messages in place. */
function makeV224Db(): string {
  const dir = mkdtempSync(join(tmpdir(), "so-v226-mig-"));
  dirs.push(dir);
  const file = join(dir, "orders.db");
  const db = new DatabaseSync(file);
  db.exec(v224Schema());
  expect(schemaShape(db)).toBe(V224_SHAPE_SHA256);
  db.prepare("INSERT INTO schema_version (version) VALUES (224)").run();
  db.prepare("INSERT INTO workspace_identity (singleton, workspace_id, recovery_generation, created_at) VALUES (1, ?, ?, ?)")
    .run(randomUUID(), randomBytes(16).toString("hex"), T0);
  db.prepare("INSERT INTO approver (name, credential_hash, generation, added_at, role, projects_json) VALUES ('alex', 'h', 1, ?, 'approver', NULL)").run(T0);
  db.prepare("INSERT INTO lead_thread (id, approver, ceiling_digest, opened_at) VALUES (7, 'alex', 'd', ?)").run(T0);
  db.prepare("INSERT INTO lead_message (id, thread, turn, role, text, created_at) VALUES (40, 7, NULL, 'operator', 'Ship the totals fix', ?)").run(T0);
  db.prepare("INSERT INTO team_lead (id, name, instructions, status, created_by, created_at) VALUES ('lead-1', 'Payments lead', '', 'active', 'alex', ?)").run(T0);
  db.prepare("INSERT INTO team_conversation (id, lead, title, visibility, projects_json, thread, created_by, created_at) VALUES ('conv-1', 'lead-1', 'Totals', 'team', '[\"/srv/pay\"]', 7, 'alex', ?)").run(T0);
  db.prepare("INSERT INTO team_message (message, conversation, author, author_generation, lead_member_revision, participant_revision, request_id, payload_hash, status) VALUES (40, 'conv-1', 'alex', 1, 1, 1, 'r1', 'p', 'answered')").run();
  db.close();
  return file;
}

describe("schema v226 (Chat v2 timeline tables)", () => {
  test("upgrades v224 to v226 cleanly, matches the baseline shape, keeps every row, is idempotent and update-safe", () => {
    // v227 (flow-passkey-schema.ts) follows; this test reads v226's own step on the way.
    expect(SCHEMA_VERSION).toBe(243);
    expect(BASELINE_SCHEMA_VERSION).toBe(243);
    expect(UPDATE_SAFE_MIGRATIONS).toContain(225);
    expect(UPDATE_SAFE_MIGRATIONS).toContain(226);
    expect(updateSafeSchema(224)).toBe(true);

    const file = makeV224Db();
    const steps: string[] = [];
    const store = openStore(file, { migrationStep: step => steps.push(step) });
    try {
      expect(steps[0]).toBe("epoch");
      expect(steps.slice(-16)).toEqual(["chat-timeline", "passkey-flow-verb", "list-preference", "phone-terminal", "agent-now", "ledger-run-index", "lead-thread-summary", "web-login-passkeys", "lead-work", "phase-effort", "turbo", "lead-pages", "gemini-memory-sessions", "crew-chat", "task-chat-indexes", "lead-profile"]);
      expect(readSchemaVersion(store.handle)).toEqual({ ok: true, version: 243 });
      expect(chatTimelineShapeProblem(store.handle)).toBeNull();
      expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
      for (const table of CHAT_V2_TABLES) expect(store.handle.prepare(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
      // The shared thread and its message came through untouched.
      expect(store.handle.prepare("SELECT message, conversation, author, status FROM team_message").all()).toEqual([{ message: 40, conversation: "conv-1", author: "alex", status: "answered" }]);
      expect(store.handle.prepare("SELECT id, thread, text FROM lead_message").all()).toEqual([{ id: 40, thread: 7, text: "Ship the totals fix" }]);
      expect(store.handle.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
      expect(store.handle.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      store.close();
    }
    const again: string[] = [];
    openStore(file, { migrationStep: step => again.push(step) }).close();
    expect(again).toEqual([]);
  });

  test("the new tables hold their rules: one pin per lead per thread (a personal lead included), one anchor per decision, a dismissal names who, an aside's files go with it", () => {
    const store = openStore(makeV224Db());
    try {
      const db = store.handle;
      const pin = db.prepare("INSERT INTO thread_pin (thread_key, pin_kind, lead, text, created_at, refreshed_at) VALUES (?, 'status', ?, 'Working on the totals fix', ?, ?)");
      pin.run("team:conv-1", "lead-1", T0, T0);
      pin.run("lead:7", null, T0, T0);
      expect(() => pin.run("team:conv-1", "lead-1", T0, T0)).toThrow(/UNIQUE/);
      expect(() => pin.run("lead:7", null, T0, T0)).toThrow(/UNIQUE/);
      expect(() => db.prepare("INSERT INTO thread_pin (thread_key, pin_kind, lead, text, revision, created_at, refreshed_at) VALUES ('lead:8', 'digest', NULL, 'x', 0, ?, ?)").run(T0, T0)).toThrow(/CHECK/);

      const anchor = db.prepare("INSERT INTO decision_anchor (kind, ref, thread_key, under_message_key, created_at) VALUES (?, ?, 'team:conv-1', 'lm:40', ?)");
      anchor.run("proposal", "12", T0);
      expect(() => anchor.run("proposal", "12", T0)).toThrow(/UNIQUE/);
      expect(() => anchor.run("reaction", "1", T0)).toThrow(/CHECK/);
      expect(() => db.prepare("UPDATE decision_anchor SET dismissed_at = ? WHERE ref = '12'").run(T0)).toThrow(/CHECK/);
      db.prepare("UPDATE decision_anchor SET dismissed_at = ?, dismissed_by = 'alex' WHERE ref = '12'").run(T0);

      expect(() => db.prepare("INSERT INTO thread_aside (thread_key, account, text, origin, created_at) VALUES ('team:conv-1', 'alex', 'between us', 'email', ?)").run(T0)).toThrow(/CHECK/);
      const aside = Number(db.prepare("INSERT INTO thread_aside (thread_key, account, text, origin, created_at) VALUES ('team:conv-1', 'alex', 'between us', 'console', ?)").run(T0).lastInsertRowid);
      db.prepare("INSERT INTO aside_attachment (id, aside, mime, bytes, sha256, filename, created_at) VALUES ('att-1', ?, 'image/png', 10, 'a', 'shot.png', ?)").run(aside, T0);
      expect(() => db.prepare("INSERT INTO aside_attachment (id, aside, mime, bytes, sha256, filename, created_at) VALUES ('att-2', 999, 'image/png', 10, 'a', 'x.png', ?)").run(T0)).toThrow(/FOREIGN KEY/);
      db.prepare("DELETE FROM thread_aside WHERE id = ?").run(aside);
      expect(db.prepare("SELECT count(*) AS n FROM aside_attachment").get()).toEqual({ n: 0 });

      const ref = db.prepare("INSERT INTO chat_external_ref (provider, installation, channel, external_msg_id, thread_key, message_key, direction, created_at) VALUES ('slack', 'T1', 'C1', '171.1', 'team:conv-1', 'lm:40', 'out', ?)");
      ref.run(T0);
      expect(() => ref.run(T0)).toThrow(/UNIQUE|PRIMARY KEY/);
      expect(() => db.prepare("INSERT INTO thread_notify (thread_key, account, level, updated_at) VALUES ('team:conv-1', 'alex', 'loud', ?)").run(T0)).toThrow(/CHECK/);
      db.prepare("INSERT INTO thread_notify (thread_key, account, level, updated_at) VALUES ('team:conv-1', 'alex', 'mentions', ?)").run(T0);
      db.prepare("INSERT INTO thread_read (thread_key, account, last_read_key, last_read_at, updated_at) VALUES ('team:conv-1', 'alex', 'lm:40', ?, ?)").run(T0, T0);
      db.prepare("INSERT INTO tray_draft (account, need_id, payload_json, terms_digest, updated_at, expires_at) VALUES ('alex', 'ask:3', '{\"answer\":\"yes\"}', NULL, ?, ?)").run(T0, T0);
    } finally {
      store.close();
    }
  });
});
