import { afterEach, beforeEach, expect, test } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOperate } from "./operate.js";
import { openStore } from "./store.js";
let dir: string;
beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), "so-sandbox-optin-"))); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

test("the opt-in's authority is unchanged: no password refuses, local mode refuses, and diagnosing never turns it on", async () => {
  const file = join(dir, "orders.db");
  openStore(file).close();
  const lines: string[] = [];
  expect(await runOperate("config", ["unconfined-agents", "allow"], line => lines.push(line), { databaseFile: file })).toBe(3);
  expect(lines.join("\n")).toMatch(/instance operator changes this, with their password/);
  (await import("./toolroll-guard.js")).guardAvailable();
  const store = openStore(file);
  try { expect(store.unfencedAgentsAllowed()).toBe(false); } finally { store.close(); }
});
