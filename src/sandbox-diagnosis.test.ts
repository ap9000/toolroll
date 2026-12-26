import { afterEach, beforeEach, expect, test } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOperate } from "./operate.js";
import { openStore } from "./store.js";
let dir: string;
beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), "so-sandbox-optin-"))); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

test("only Windows offers the opt-in, requires a password, and diagnosis never turns it on", async () => {
  const file = join(dir, "orders.db");
  openStore(file).close();
  for (const platform of ["darwin", "linux", "win32"] as const) {
    const lines: string[] = [];
    expect(await runOperate("config", ["unconfined-agents", "allow"], line => lines.push(line), { databaseFile: file, platform })).toBe(3);
    expect(lines).toEqual([platform === "win32"
      ? "An instance operator changes this, with their password: pass --as and --token."
      : "This setting is only available on Windows."]);
  }
  (await import("./toolroll-guard.js")).guardAvailable();
  const store = openStore(file);
  try { expect(store.unfencedAgentsAllowed()).toBe(false); } finally { store.close(); }
});
