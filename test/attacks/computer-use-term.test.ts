import { expect, test } from "vitest";
import { fixture, term } from "../computer-use.js";
import { mintLaunch } from "../../src/computer-use/service.js";
import { termDigest, termJson } from "../../src/computer-use/term.js";

test("CU16: adding a seal and preimage cannot turn ordinary approved bytes into computer use", () => {
  const { db, store, launch, digest, now } = fixture(null);
  expect(mintLaunch(store, launch, async () => "", now)).toEqual({ allow: false, reason: "term_missing" });
  db.prepare("INSERT INTO computer_use_term VALUES ('t',?,?)").run(digest, termJson(term));
  db.prepare("UPDATE tool_seal SET tools_json=?").run(JSON.stringify([{ name: "computer-use", digest: termDigest(term) }]));
  expect(mintLaunch(store, launch, async () => "", now)).toEqual({ allow: false, reason: "term_missing" });
  expect(db.prepare("SELECT 1 FROM computer_use_launch").get()).toBeUndefined();
});
