import { afterEach, beforeEach, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkoutPlan, checkoutPlanForDatabase } from "./checkout-cleanup.js";
import { EngineRoleClient, spawnEngine } from "./engine-launch.js";
import { openStore } from "./store.js";
import { WorktreePool } from "./worktree.js";

let root: string;
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), "plan-off-loop-"))); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("the console's checkout plan off its loop via Rust CLI matches checkoutPlan", async () => {
  const databaseFile = join(root, "orders.db"), pool = join(root, "worktrees");
  mkdirSync(pool);
  const store = openStore(databaseFile);
  try {
    const now = new Date("2026-12-07T12:00:00.000Z");
    const here = await checkoutPlan(store, new WorktreePool(store, { root: pool }), now, { manual: true });
    const there = await checkoutPlanForDatabase(databaseFile, pool, now, { manual: true });
    expect(there).toEqual(here);
  } finally { store.close(); }
}, 60_000);

test("console role token can read /v1/checkout-plan but is forbidden (403) on mutating /v1/housekeeping/* routes", async () => {
  const databaseFile = join(root, "orders.db"), pool = join(root, "worktrees");
  mkdirSync(pool);
  openStore(databaseFile).close();
  const engine = await spawnEngine({ dbPath: databaseFile, stateDir: root, withConsole: true, ephemeral: true });
  const consoleClient = new EngineRoleClient(engine.consoleStream!, engine.consoleToken!);
  try {
    const now = "2026-12-07T12:00:00.000Z";
    const planRes = await consoleClient.request<{ at: string; manual: boolean; count: number }>(
      "POST",
      "/v1/checkout-plan",
      { poolRoot: pool, now, manual: true },
      15_000,
    );
    expect(planRes.status).toBe(200);
    expect(planRes.body).toMatchObject({ at: now, manual: true, count: 0 });

    const gateRes = await consoleClient.request<{ error: string }>(
      "POST",
      "/v1/housekeeping/gate",
      { now },
      15_000,
    );
    expect(gateRes.status).toBe(403);
    expect(gateRes.body.error).toContain("forbidden");
  } finally {
    consoleClient.close();
    await engine.stop();
  }
}, 30_000);
