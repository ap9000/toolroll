import { afterEach, beforeEach, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkoutPlan } from "./checkout-cleanup.js";
import { checkoutPlanOffLoop } from "./checkout-plan-off-loop.js";
import { openStore } from "./store.js";
import { WorktreePool } from "./worktree.js";

let root: string;
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), "plan-off-loop-"))); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("the console's checkout plan off its loop is the plan it makes on it", async () => {
  const databaseFile = join(root, "orders.db"), pool = join(root, "worktrees");
  mkdirSync(pool);
  const store = openStore(databaseFile);
  try {
    const now = new Date("2026-12-07T12:00:00.000Z");
    const here = await checkoutPlan(store, new WorktreePool(store, { root: pool }), now, { manual: true });
    const there = await checkoutPlanOffLoop(databaseFile, pool, now, { manual: true });
    expect(there).toEqual(here);
  } finally { store.close(); }
}, 60_000);
