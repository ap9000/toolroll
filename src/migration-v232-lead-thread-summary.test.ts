import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { v231Schema, V231_SHAPE_SHA256 } from "../test/schema-history.js";
import { BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { leadThreadSummaryShapeProblem } from "./lead-thread-summary-schema.js";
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
      const plan = store.handle.prepare(`EXPLAIN QUERY PLAN SELECT t.id, t.approver, t.ceiling_digest, t.opened_at, t.last_turn_at, t.closed_at, t.scope_kind, t.scope_key, t.message_count, t.last_message_at, t.last_message_text FROM lead_thread t WHERE t.approver = ? AND t.closed_at IS NULL AND t.message_count > 0
        AND NOT EXISTS (SELECT 1 FROM team_conversation tc WHERE tc.thread = t.id)
        ORDER BY t.last_message_at DESC, t.id DESC LIMIT ?`).all("alex", 16).map(row => String(row["detail"]));
      expect(plan.some(line => line.includes("USING INDEX lead_thread_active_order (approver=?)"))).toBe(true);
      expect(plan.some(line => /lead_message/i.test(line))).toBe(false);
      expect(plan.some(line => /USE TEMP B-TREE FOR ORDER BY/i.test(line))).toBe(false);

      // Verify MAX(created_at) recomputation uses covering index lead_message_thread_created (non-quadratic bulk delete).
      const maxCreatedPlan = store.handle.prepare("EXPLAIN QUERY PLAN SELECT MAX(m.created_at) FROM lead_message m WHERE m.thread = ?")
        .all(t1).map(row => String(row["detail"]));
      expect(maxCreatedPlan.some(line => line.includes("USING COVERING INDEX lead_message_thread_created (thread=?)"))).toBe(true);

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

test("v232 shape validation rejects wrong column defaults such as message_count DEFAULT 1", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(v231Schema());
    db.exec("ALTER TABLE lead_thread ADD COLUMN message_count INTEGER NOT NULL DEFAULT 1");
    db.exec("ALTER TABLE lead_thread ADD COLUMN last_message_id INTEGER");
    db.exec("ALTER TABLE lead_thread ADD COLUMN last_message_at TEXT");
    db.exec("ALTER TABLE lead_thread ADD COLUMN last_message_text TEXT");
    expect(leadThreadSummaryShapeProblem(db as unknown as Database)).toBe("lead_thread.message_count has an unknown shape");
  } finally {
    db.close();
  }
});

test("v232 update trigger maintains both affected thread summaries on thread or id changes", () => {
  const store = openStore(":memory:");
  try {
    const insThread = store.handle.prepare("INSERT INTO lead_thread (approver, ceiling_digest, opened_at, scope_kind, scope_key) VALUES (?, ?, ?, ?, ?)");
    const t1 = Number(insThread.run("alex", "c1", "2026-12-01T01:00:00.000Z", "project", "/repo/a").lastInsertRowid);
    const t2 = Number(insThread.run("alex", "c1", "2026-12-01T02:00:00.000Z", "project", "/repo/b").lastInsertRowid);
    const insMsg = store.handle.prepare("INSERT INTO lead_message (thread, turn, role, text, created_at) VALUES (?, NULL, ?, ?, ?)");
    const m1 = Number(insMsg.run(t1, "operator", "first in t1", "2026-12-01T03:00:00.000Z").lastInsertRowid);
    const m2 = Number(insMsg.run(t1, "assistant", "second in t1", "2026-12-01T05:00:00.000Z").lastInsertRowid);

    // Move m2 from t1 -> t2: both t1 and t2 summaries must update accurately.
    store.handle.prepare("UPDATE lead_message SET thread = ? WHERE id = ?").run(t2, m2);
    expect(store.handle.prepare("SELECT message_count, last_message_id, last_message_at, last_message_text FROM lead_thread WHERE id = ?").get(t1)).toEqual({
      message_count: 1, last_message_id: m1, last_message_at: "2026-12-01T03:00:00.000Z", last_message_text: "first in t1",
    });
    expect(store.handle.prepare("SELECT message_count, last_message_id, last_message_at, last_message_text FROM lead_thread WHERE id = ?").get(t2)).toEqual({
      message_count: 1, last_message_id: m2, last_message_at: "2026-12-01T05:00:00.000Z", last_message_text: "second in t1",
    });

    // Move m1 from t1 -> t2 as well (emptying t1) and re-ID m1 past m2 so it becomes the latest id in t2.
    store.handle.prepare("UPDATE lead_message SET thread = ? WHERE id = ?").run(t2, m1);
    expect(store.handle.prepare("SELECT message_count, last_message_id, last_message_at, last_message_text FROM lead_thread WHERE id = ?").get(t1)).toEqual({
      message_count: 0, last_message_id: null, last_message_at: null, last_message_text: null,
    });
    const newId = m2 + 100;
    store.handle.prepare("UPDATE lead_message SET id = ? WHERE id = ?").run(newId, m1);
    expect(store.handle.prepare("SELECT message_count, last_message_id, last_message_at, last_message_text FROM lead_thread WHERE id = ?").get(t2)).toEqual({
      message_count: 2, last_message_id: newId, last_message_at: "2026-12-01T05:00:00.000Z", last_message_text: "first in t1",
    });

    // L2: updating via SQLite's rowid alias (followed by a text edit) must also maintain summary columns,
    // while unrelated column updates (e.g. pending) leave the summary intact.
    const rowidNew = newId + 11;
    store.handle.prepare("UPDATE lead_message SET rowid = ? WHERE id = ?").run(rowidNew, newId);
    expect(store.handle.prepare("SELECT message_count, last_message_id, last_message_at, last_message_text FROM lead_thread WHERE id = ?").get(t2)).toEqual({
      message_count: 2, last_message_id: rowidNew, last_message_at: "2026-12-01T05:00:00.000Z", last_message_text: "first in t1",
    });
    store.handle.prepare("UPDATE lead_message SET text = ? WHERE id = ?").run("edited after rowid alias", rowidNew);
    expect(store.handle.prepare("SELECT message_count, last_message_id, last_message_at, last_message_text FROM lead_thread WHERE id = ?").get(t2)).toEqual({
      message_count: 2, last_message_id: rowidNew, last_message_at: "2026-12-01T05:00:00.000Z", last_message_text: "edited after rowid alias",
    });
    store.handle.prepare("UPDATE lead_message SET pending = 1 WHERE id = ?").run(rowidNew);
    expect(store.handle.prepare("SELECT message_count, last_message_id, last_message_at, last_message_text FROM lead_thread WHERE id = ?").get(t2)).toEqual({
      message_count: 2, last_message_id: rowidNew, last_message_at: "2026-12-01T05:00:00.000Z", last_message_text: "edited after rowid alias",
    });
  } finally {
    store.close();
  }
});

test("v232 bulk delete of 3,000 tied-timestamp messages stays linear and leaves summary zeroed", () => {
  const store = openStore(":memory:");
  try {
    const stamp = "2026-12-01T12:00:00.000Z";
    const tid = Number(store.handle.prepare("INSERT INTO lead_thread (approver, ceiling_digest, opened_at, scope_kind, scope_key) VALUES (?, ?, ?, ?, ?)")
      .run("alex", "c1", stamp, "lead", null).lastInsertRowid);
    const ins = store.handle.prepare("INSERT INTO lead_message (thread, turn, role, text, created_at) VALUES (?, NULL, ?, ?, ?)");
    store.transact(() => {
      for (let i = 0; i < 3_000; i++) ins.run(tid, "operator", `tied-${i}`, stamp);
    });
    store.handle.prepare("DELETE FROM lead_message WHERE thread = ?").run(tid);
    expect(store.handle.prepare("SELECT message_count, last_message_id, last_message_at, last_message_text FROM lead_thread WHERE id = ?").get(tid)).toEqual({
      message_count: 0, last_message_id: null, last_message_at: null, last_message_text: null,
    });
  } finally {
    store.close();
  }
});
