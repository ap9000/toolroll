import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { openStore, type Database } from "./store.js";
import { schemaShape, BASELINE_SHAPE_SHA256 } from "./store-baseline.js";
import { v221Schema, V221_SHAPE_SHA256 } from "../test/schema-history.js";

test("Library upgrades the exact v221 baseline, rejects mixed scopes and maintains FTS through edits and deletion", () => {
  const dir = mkdtempSync(join(tmpdir(), "library-schema-"));
  try {
    const file = join(dir, "test.db");
    const db = new DatabaseSync(file);
    db.exec(v221Schema());
    expect(schemaShape(db as unknown as Database)).toBe(V221_SHAPE_SHA256);
    db.prepare("INSERT INTO workspace_identity VALUES (1,?,?,?)").run(randomUUID(), randomBytes(16).toString("hex"), new Date().toISOString());
    db.exec("INSERT INTO schema_version VALUES (221)");
    db.close();
    const store = openStore(file);
    try {
      const d = store.handle;
      expect(schemaShape(d)).toBe(BASELINE_SHAPE_SHA256);
      const insert = d.prepare(`INSERT INTO library_item(id,kind,scope,repo,owner,created_by_kind,title,created_at,updated_at)
        VALUES('a','page','general',?,'alex','person','Plan','t','t')`);
      expect(() => insert.run("/repo")).toThrow();
      insert.run(null);
      const matches = () => d.prepare("SELECT rowid FROM library_search_fts WHERE library_search_fts MATCH 'outline'").all();
      d.exec("INSERT INTO library_search_doc(item_id,object_ref,revision,policy_key,title,body) VALUES('a','a',1,'a','Plan','outline')");
      expect(matches()).toHaveLength(1);
      d.exec("UPDATE library_search_doc SET body='notes'");
      expect(matches()).toHaveLength(0);
      d.exec("UPDATE library_search_doc SET body='outline'; DELETE FROM library_item");
      expect(matches()).toHaveLength(0);
      d.exec("DROP TRIGGER library_search_insert");
    } finally { store.close(); }
    expect(() => openStore(file)).toThrow(/library_search_insert/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
