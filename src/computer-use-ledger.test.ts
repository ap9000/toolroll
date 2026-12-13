import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { active } from "../test/computer-use.js";
import { audit, type ComputerEvent } from "./computer-use/ledger.js";

test("cu.v1 is content-free, strict on replay and kept whole", () => {
  const { store, db, now, target } = active();
  const event: ComputerEvent = { v: "cu.v1", event: "operation", outcome: "ok", launchId: target.launchId,
    bundleId: target.bundleId, grantId: randomUUID(), op: "click", role: "AXButton" };
  for (const field of ["title","label","text","decision","role","outcome"]) {
    expect(() => audit(store, { ...event, [field]: "Private window" }, now, true)).toThrow();
  }
  audit(store, event, now, true);
  const rows = db.prepare("SELECT detail FROM action_ledger WHERE source='computer'").all();
  expect(rows).toHaveLength(1);
  expect(JSON.parse(String(rows[0]!.detail))).toEqual({ ...event, recorded_late: true });
});
