import { createRequire } from "node:module";
import { expect, test } from "vitest";
import { v228Schema, V228_SHAPE_SHA256 } from "../test/schema-history.js";
import { schemaShape, BASELINE_SHAPE_SHA256 } from "./store-baseline.js";
import { adoptTerminal, terminalShapeProblem } from "./terminal-schema.js";
import type { Database } from "./store.js";

test("v229 preserves pending proofs without granting any terminal access", () => {
  const db: Database = new (createRequire(import.meta.url)("node:sqlite").DatabaseSync)(":memory:");
  try {
    db.exec(v228Schema());
    expect(schemaShape(db)).toBe(V228_SHAPE_SHA256);
    db.exec("INSERT INTO passkey_challenges VALUES ('pending','flow','w','operator','device','g','{}','later',NULL)");
    adoptTerminal(db);
    adoptTerminal(db);
    expect(schemaShape(db)).toBe(BASELINE_SHAPE_SHA256);
    expect(db.prepare("SELECT challenge, consumed_at FROM passkey_challenges").all()).toEqual([{ challenge: "pending", consumed_at: null }]);
    expect(db.prepare("SELECT * FROM terminal_grant").all()).toEqual([]);
    db.exec("INSERT INTO passkey_challenges VALUES ('fresh','terminal','w','operator','device','g','{}','later',NULL)");
    db.exec("DROP TABLE terminal_grant");
    expect(terminalShapeProblem(db)).toMatch(/terminal_grant/);
  } finally { db.close(); }
});
