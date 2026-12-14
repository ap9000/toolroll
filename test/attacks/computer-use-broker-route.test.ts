import { expect, test } from "vitest";
import { createHash } from "node:crypto";
import { active, instanceSecret } from "../computer-use.js";
import { computerCall, mintLaunch } from "../../src/computer-use/service.js";

test("CU2: only the broker knows the credential and replay after completion is refused", () => {
  const { store, db, now, header, minted, launch } = active();
  for (const value of [undefined, "Bearer invalid", "Bearer " + "a".repeat(64)]) expect(computerCall(store, value, now, instanceSecret).status).toBe(401);
  expect(computerCall(store, header, now, "b".repeat(64)).status).toBe(401);
  const saved = db.prepare("SELECT * FROM computer_use_launch").get()!;
  expect(saved.credential_hash).toBe(createHash("sha256").update(header.slice(7)).digest("hex"));
  expect(JSON.stringify([saved,minted])).not.toContain(header.slice(7));
  expect(computerCall(store, header, now, instanceSecret).error).toBe("not connected");
  expect(mintLaunch(store, launch, async () => "", now).allow).toBe(false);
  store.finishRun(launch.runId, { outcome: "failed", now });
  expect(db.prepare("SELECT state FROM computer_use_launch").get()).toEqual({ state: "completed" });
  minted.close();
  expect(computerCall(store, header, now, instanceSecret)).toEqual({ status: 403, error: "launch_ended" });
});
