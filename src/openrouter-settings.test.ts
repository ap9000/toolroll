import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { advancedOnForEveryone } from "../test/advanced-on.js";
import { readOpenRouterKey, saveOpenRouterKey } from "./openrouter-key.js";
import { addApprover } from "./scope.js";
import { createDecisionServer } from "./serve.js";
import { ROUTES } from "./server/route-table.js";
import { openStore, type Store } from "./store.js";

const NOW = new Date("2026-12-02T12:00:00.000Z");
const REPO = "/repo/shop";
let dir: string, store: Store, home: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "so-openrouter-settings-"));
  home = process.env["HOME"];
  process.env["HOME"] = dir;
  store = openStore(join(dir, "orders.db"));
});
afterEach(() => { store.close(); process.env["HOME"] = home; rmSync(dir, { recursive: true, force: true }); });

test("the route takes a browser sign-in and a step-up, an instance operator's, and is closed to the local-owner door", () => {
  for (const id of ["settings.openrouter-key-keep"]) {
    expect(ROUTES.find(row => row.id === id), id).toMatchObject({ method: "POST", callers: ["cookie"], scope: "step-up", role: "operator", roleBrowser: true, local: "deny", localAct: null });
  }
});

test("two different OpenRouter keys: Settings → Lead says so once and a person picks; the lead's old file never overwrites", async () => {
  const alex = addApprover(store, "alex", NOW);
  if (!alex.ok) throw new Error("alex");
  advancedOnForEveryone(store, NOW);
  const keyHome = join(dir, "home"), configDir = join(dir, "config");
  mkdirSync(configDir, { recursive: true });
  saveOpenRouterKey("sk-or-v1-builder-0000000000000000000000", keyHome);
  writeFileSync(join(configDir, "chat-key-openrouter-api"), "sk-or-v1-leadkey-1111111111111111111111\n", { mode: 0o600 });
  const server = createDecisionServer({ store, evidenceRoot: join(dir, "evidence"), repo: REPO, configDir, connectionHome: keyHome, chatEnv: {} });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address !== "object") throw new Error("listen");
  const base = `http://127.0.0.1:${address.port}`;
  try {
    // The console's start folded nothing: both keys are where they were, and the builders' is used.
    expect(readOpenRouterKey({ home: keyHome, env: {} })?.key).toBe("sk-or-v1-builder-0000000000000000000000");
    expect(existsSync(join(configDir, "chat-key-openrouter-api"))).toBe(true);
    const cookie = (await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ name: "alex", token: alex.token }), redirect: "manual" }))
      .headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
    const page = await (await fetch(`${base}/settings/lead`, { headers: { cookie } })).text();
    expect(page).toContain("Two different OpenRouter keys are saved.");
    expect(page).toContain('action="/settings/openrouter-key/keep"');
    const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(page)![1]!;
    const keep = (fields: Record<string, string>) => fetch(`${base}/settings/openrouter-key/keep`, { method: "POST", headers: { cookie, origin: base }, body: new URLSearchParams({ csrf, ...fields }), redirect: "manual" });
    expect((await keep({ keep: "lead", password: "wrong" })).headers.get("location")).toContain("problem=");
    expect(readOpenRouterKey({ home: keyHome, env: {} })?.key).toBe("sk-or-v1-builder-0000000000000000000000");
    expect((await keep({ keep: "lead", password: alex.token })).headers.get("location")).toContain("said=");
    expect(readOpenRouterKey({ home: keyHome, env: {} })?.key).toBe("sk-or-v1-leadkey-1111111111111111111111");
    expect(existsSync(join(configDir, "chat-key-openrouter-api"))).toBe(false);
    expect(await (await fetch(`${base}/settings/lead`, { headers: { cookie } })).text()).not.toContain("Two different OpenRouter keys are saved.");
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
