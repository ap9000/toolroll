import "./typescript.mjs";
import test from "node:test";
import assert from "node:assert/strict";

test("src/exhaustion.ts loads", async () => assert.ok(await import("../src/exhaustion.ts")));
