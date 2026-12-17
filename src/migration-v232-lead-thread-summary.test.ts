import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { v231Schema, V231_SHAPE_SHA256 } from "../test/schema-history.js";
import { BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { openStore, type Database } from "./store.js";

test("v232 upgrades from v231, backfills lead_thread summaries, removes correlated lead_message subqueries, and maintains counts via triggers", () => {
  const dir = mkdtempSync(join(tmpdir(), "lead-thread-summary-v232-"));
  try {
    const file = join(dir, "orders.db");
    const db = new DatabaseSync(file);
    db.exec(v231Schema());
    expect(schemaShape(db as unknown as Database)).toBe(V231_SHAPE_SHA256);
    db.exec("INSERT INTO schema_version VALUES (231)");
    db.prepare("INSERT INTO workspace_identity (singleton, workspace_id, recovery_generation, created_at) VALUES (1, ?, ?, ?)")
      .run(randomUUID(), randomUUID().replaceAll("-", ""), "2026-12-01T00:00:00.000Z");

    // Seed v231 threads: empty active thread, two populated active threads (one with out-of-order timestamps),
    // and one closed past thread.
    const insThread = db.prepare("INSERT INTO lead_thread (approver, ceiling_digest, opened_at, closed_at, scope_kind, scope_key) VALUES (?, ?, ?, ?, ?, ?)");
    const emptyId = Number(insThread.run("alex", "c1", "2026-12-01T00:00:00.000Z", null, "lead", null).lastInsertRowid);
    const t1 = Number(insThread.run("alex", "c1", "2026-12-01T01:00:00.000Z", null, "project", "/repo/a").lastInsertRowid);
    const t2 = Number(insThread.run("alex", "c1", "2026-12-01T02:00:00.000Z", null, "project", "/repo/b").lastInsertRowid);
    const pastId = Number(insThread.run("alex", "c1", "2026-12-01T00:30:00.000Z", "2026-12-01T00:45:00.000Z", "lead", null).lastInsertRowid);

    const insMsg = db.prepare("INSERT INTO lead_message (thread, turn, role, text, created_at) VALUES (?, NULL, ?, ?, ?)");
    // t1: two messages, later id has earlier created_at (verify MAX(created_at) vs ORDER BY id DESC semantics).
    insMsg.run(t1, "operator", "first in t1", "2026-12-01T05:00:00.000Z");
    insMsg.run(t1, "assistant", "latest id in t1", "2026-12-01T04:00:00.000Z");
    // t2: one message at 03:00 (older than t1's 05:00 MAX created_at).
    insMsg.run(t2, "operator", "only in t2", "2026-12-01T03:00:00.000Z");
    // pastId: closed thread with 2 messages.
    insMsg.run(pastId, "operator", "past question", "2026-12-01T00:31:00.000Z");
    insMsg.run(pastId, "assistant", "past reply", "2026-12-01T00:35:00.000Z");
    db.close();

    const store = openStore(file);
    try {
      expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);

      // Verify backfilled active threads match exact legacy semantics and ordering.
      const listed = store.listLeadThreads("alex", 10);
      expect(listed.map(one => ({ id: one.id, lastMessageAt: one.lastMessageAt, lastMessage: one.lastMessage, messages: one.messages }))).toEqual([
        { id: t1, lastMessageAt: "2026-12-01T05:00:00.000Z", lastMessage: "latest id in t1", messages: 2 },
        { id: t2, lastMessageAt: "2026-12-01T03:00:00.000Z", lastMessage: "only in t2", messages: 1 },
      ]);
      expect(listed.some(one => one.id === emptyId)).toBe(false);

      // Verify backfilled past thread summary.
      const past = store.pastLeadThreads("alex", 10);
      expect(past.map(one => ({ id: one.id, title: one.title, lastMessageAt: one.lastMessageAt }))).toEqual([
        { id: pastId, title: "past question", lastMessageAt: "2026-12-01T00:35:00.000Z" },
      ]);

      // Verify EXPLAIN QUERY PLAN: single ordered index scan on lead_thread_active_order, zero lead_message scans, no temp sort.
      const plan = store.handle.prepare(`EXPLAIN QUERY PLAN SELECT t.* FROM lead_thread t WHERE t.approver = ? AND t.closed_at IS NULL AND t.message_count > 0
        AND NOT EXISTS (SELECT 1 FROM team_conversation tc WHERE tc.thread = t.id)
        ORDER BY t.last_message_at DESC, t.id DESC LIMIT ?`).all("alex", 16).map(row => String(row["detail"]));
      expect(plan.some(line => line.includes("USING INDEX lead_thread_active_order (approver=?)"))).toBe(true);
      expect(plan.some(line => /lead_message/i.test(line))).toBe(false);
      expect(plan.some(line => /USE TEMP B-TREE FOR ORDER BY/i.test(line))).toBe(false);

      // Trigger maintenance on INSERT: adding a message to t2 at 06:00 promotes t2 to the top.
      const msg3 = store.appendLeadMessage({ thread: t2, turn: null, role: "assistant", text: "fresh reply in t2", pending: true }, new Date("2026-12-01T06:00:00.000Z"));
      expect(store.listLeadThreads("alex", 10).map(one => ({ id: one.id, lastMessageAt: one.lastMessageAt, lastMessage: one.lastMessage, messages: one.messages }))).toEqual([
        { id: t2, lastMessageAt: "2026-12-01T06:00:00.000Z", lastMessage: "fresh reply in t2", messages: 2 },
        { id: t1, lastMessageAt: "2026-12-01T05:00:00.000Z", lastMessage: "latest id in t1", messages: 2 },
      ]);

      // Trigger maintenance on UPDATE OF text (take-back blanking a pending latest message).
      store.handle.prepare("UPDATE lead_message SET text = '' WHERE id = ? AND pending = 1").run(msg3);
      expect(store.listLeadThreads("alex", 10)[0]?.lastMessage).toBe("");

      // Trigger maintenance on DELETE of the latest message: restores previous latest message, timestamp, and count.
      store.handle.prepare("DELETE FROM lead_message WHERE id = ?").run(msg3);
      expect(store.listLeadThreads("alex", 10).map(one => ({ id: one.id, lastMessageAt: one.lastMessageAt, lastMessage: one.lastMessage, messages: one.messages }))).toEqual([
        { id: t1, lastMessageAt: "2026-12-01T05:00:00.000Z", lastMessage: "latest id in t1", messages: 2 },
        { id: t2, lastMessageAt: "2026-12-01T03:00:00.000Z", lastMessage: "only in t2", messages: 1 },
      ]);

      // Trigger maintenance on closeLeadThreadsFor (DELETE all messages in thread): zeroes summary columns cleanly.
      store.closeLeadThreadsFor("alex", new Date("2026-12-01T07:00:00.000Z"));
      expect(store.listLeadThreads("alex", 10)).toEqual([]);
      expect(store.handle.prepare("SELECT message_count, last_message_id, last_message_at, last_message_text FROM lead_thread WHERE id = ?").get(t1)).toEqual({
        message_count: 0, last_message_id: null, last_message_at: null, last_message_text: null,
      });
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
