import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { V223_SHAPE_SHA256, v223Schema } from "../test/schema-history.js";
import { adoptAppearance, appearanceShapeProblem } from "./appearance-schema.js";
import { BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { defaults, parseAppearance, savedAppearance } from "./appearance.js";
import type { Store } from "./store.js";

test("v223 gains one independent appearance per account without changing existing view settings", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(v223Schema());
    expect(schemaShape(db)).toBe(V223_SHAPE_SHA256);
    db.exec("INSERT INTO view_preference VALUES ('alex',1,'person',NULL)");
    adoptAppearance(db);
    adoptAppearance(db);
    expect(appearanceShapeProblem(db)).toBeNull();
    expect(schemaShape(db)).toBe(BASELINE_SHAPE_SHA256);
    expect(db.prepare("SELECT advanced FROM view_preference").get()?.["advanced"]).toBe(1);
    db.exec("INSERT INTO appearance_preference VALUES ('alex','retired','dark','classic','theme')");
    expect(savedAppearance({ handle: db } as unknown as Store, "alex")).toEqual({ ...defaults, scheme: "dark", interface: "classic" });
    expect(parseAppearance({ ...defaults, theme: "__proto__" })).toBeNull();
  } finally { db.close(); }
});
