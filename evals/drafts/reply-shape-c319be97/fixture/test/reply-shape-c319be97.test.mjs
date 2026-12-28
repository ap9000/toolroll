import "./typescript.mjs";
import test from "node:test";
import assert from "node:assert/strict";

test("src/html.ts loads", async () => assert.ok(await import("../src/html.ts")));
test("src/reply-shape.ts loads", async () => assert.ok(await import("../src/reply-shape.ts")));
