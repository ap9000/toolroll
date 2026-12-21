import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { V234_SHAPE_SHA256, v234Schema } from "../test/schema-history.js";
import { BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { openStore, type Database } from "./store.js";

test("v235 upgrades a v234 database in place: saved sessions stay, and Gemini sessions can be recorded", () => {
  const dir = mkdtempSync(join(tmpdir(), "gemini-sessions-v235-"));
  try {
    const file = join(dir, "orders.db"), db = new DatabaseSync(file);
    db.exec(v234Schema());
    expect(schemaShape(db as unknown as Database)).toBe(V234_SHAPE_SHA256);
    db.exec("INSERT INTO schema_version VALUES (234)");
    db.prepare("INSERT INTO workspace_identity (singleton, workspace_id, recovery_generation, created_at) VALUES (1, ?, ?, ?)").run(randomUUID(), randomUUID().replaceAll("-", ""), "2026-12-21T00:00:00.000Z");
    db.prepare("INSERT INTO memory_session (id, repo, kind, source, seen_at, surface, trace_sha) VALUES ('claude:1', '/repo/a', 'claude', '/tmp/a.jsonl', '2026-12-21T00:00:00.000Z', 's1', 'sha')").run();
    expect(() => db.prepare("INSERT INTO memory_session (id, repo, kind, source, seen_at, surface, trace_sha) VALUES ('gemini:0', '/repo/a', 'gemini', '/tmp/g.jsonl', '2026-12-21T00:00:00.000Z', 's1', 'sha')").run()).toThrow();
    db.close();
    const store = openStore(file);
    try {
      expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
      expect(store.handle.prepare("SELECT id, kind FROM memory_session").all()).toEqual([{ id: "claude:1", kind: "claude" }]);
      store.handle.prepare("INSERT INTO memory_session (id, repo, kind, source, seen_at, surface, trace_sha) VALUES ('gemini:1', '/repo/a', 'gemini', '/tmp/g.jsonl', '2026-12-21T00:00:00.000Z', 's1', 'sha')").run();
      expect(store.handle.prepare("SELECT COUNT(*) AS n FROM memory_session").get()).toMatchObject({ n: 2 });
      expect(store.handle.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'index' AND name = 'memory_session_repo'").get()).toMatchObject({ hit: 1 });
    } finally { store.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
