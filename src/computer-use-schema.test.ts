import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { V224_SHAPE_SHA256, V225_SHAPE_SHA256, v224Schema } from "../test/schema-history.js";
import { adoptComputerUse, computerUseShapeProblem } from "./computer-use/schema.js";
import { schemaShape } from "./store-baseline.js";

test("v224 preserves the append-only ledger, adds no authority and requires one window", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(v224Schema());
    expect(schemaShape(db)).toBe(V224_SHAPE_SHA256);
    db.exec("INSERT INTO action_ledger(at, actor, action, outcome, source) VALUES ('then','alex','approved','ok','work')");
    adoptComputerUse(db);
    adoptComputerUse(db);
    expect(computerUseShapeProblem(db)).toBeNull();
    expect(schemaShape(db)).toBe(V225_SHAPE_SHA256); // v226 (chat timeline) and v227 follow
    expect(db.prepare("SELECT actor FROM action_ledger WHERE id=1").get()).toEqual({ actor: "alex" });
    expect(() => db.exec("DELETE FROM action_ledger")).toThrow();
    expect(db.prepare("SELECT * FROM computer_use_app").all()).toEqual([]);
    expect(db.prepare("SELECT [notnull] FROM pragma_table_info('computer_use_grant') WHERE name='window_id'").get()).toEqual({ notnull: 1 });
  } finally { db.close(); }
});
