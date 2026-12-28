import "./typescript.mjs";
import test from "node:test";
import assert from "node:assert/strict";

test("src/agent-turns.ts loads", async () => assert.ok(await import("../src/agent-turns.ts")));
test("src/stream-scope.ts loads", async () => assert.ok(await import("../src/stream-scope.ts")));
