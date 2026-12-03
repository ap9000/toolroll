/** Accepting a Direct Chat charge whose cost wasn't seen (Spend → Chat charges to accept): only a person with authority,
 * signed in with a browser and proving it now, frees the held key. The lead's token, an agent's API token and the
 * shell's local-owner door can't reach it; a person who isn't an instance operator is refused; a wrong password changes
 * nothing. */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { advancedOnForEveryone } from "../test/advanced-on.js";
import { heldDirectChatCharges } from "./agent-thread/chat-spend.js";
import { mintApiToken } from "./api-tokens.js";
import { readOpenRouterKey, saveOpenRouterKey } from "./openrouter-key.js";
import { addApprover } from "./scope.js";
import { createDecisionServer } from "./serve.js";
import { ROUTES } from "./server/route-table.js";
import { openStore, type Store } from "./store.js";

const NOW = new Date("2026-12-02T12:00:00.000Z");
const REPO = "/repo/shop";
const TURN = "a".repeat(32);
let dir: string, store: Store, home: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "so-chat-charge-"));
  home = process.env["HOME"];
  process.env["HOME"] = dir;
  store = openStore(join(dir, "orders.db"));
  // A chat on the OpenRouter key that ended before its cost was seen: unknown spend, holding that key.
  store.handle.prepare(`INSERT INTO direct_chat_spend (turn_id, thread_id, person, repo, agent, source, trust, ledger_provider, model, price_basis, price_in_usd, price_out_usd,
    reserved_microusd, admitted_at, state, ended_at, end_detail) VALUES (?, ?, 'alex', ?, 'openrouter', 'openrouter', 'priced', 'openrouter', 'deepseek/deepseek-v4', 'catalog', 0.3, 1.2,
    2000000, ?, 'unknown', ?, 'Toolroll stopped before this chat''s usage was read.')`).run(TURN, "b".repeat(32), REPO, NOW.toISOString(), NOW.toISOString());
});
afterEach(() => { store.close(); process.env["HOME"] = home; rmSync(dir, { recursive: true, force: true }); });

test("the route takes a browser sign-in and a step-up, an instance operator's, and is closed to the local-owner door", () => {
  for (const id of ["spend.chat-charge", "settings.openrouter-key-keep"]) {
    expect(ROUTES.find(row => row.id === id), id).toMatchObject({ method: "POST", callers: ["cookie"], scope: "step-up", role: "operator", roleBrowser: true, local: "deny", localAct: null });
  }
});

test("a person proves it now and the key is free again; a token, a non-operator and a wrong password change nothing", async () => {
  const alex = addApprover(store, "alex", NOW);
  if (!alex.ok) throw new Error("alex");
  const sam = addApprover(store, "sam", NOW, { name: "alex", token: alex.token });
  if (!sam.ok) throw new Error("sam");
  expect(store.setAccountProjects("sam", [REPO], "alex", NOW)).toEqual({ ok: true });
  advancedOnForEveryone(store, NOW);
  const server = createDecisionServer({ store, evidenceRoot: join(dir, "evidence"), repo: REPO });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address !== "object") throw new Error("listen");
  const base = `http://127.0.0.1:${address.port}`;
  const held = () => heldDirectChatCharges(store).map(one => one.turnId);
  try {
    const signIn = async (name: string, token: string) => (await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ name, token }), redirect: "manual" }))
      .headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
    const cookie = await signIn("alex", alex.token);
    const page = await (await fetch(`${base}/spend`, { headers: { cookie } })).text();
    expect(page).toContain('action="/spend/chat-charge"');
    expect(page).toContain(`value="${TURN}"`);
    const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(page)![1]!;
    const post = (headers: Record<string, string>, fields: Record<string, string>) =>
      fetch(`${base}/spend/chat-charge`, { method: "POST", headers: { origin: base, "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(fields), redirect: "manual" });

    // An API token (what an agent or a script holds), with full act access: refused before any handler.
    const minted = mintApiToken();
    store.createApiToken({ id: minted.id, account: "alex", name: "agent", secretHash: minted.hash, access: "act", projects: null, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), by: "alex" }, new Date());
    expect((await post({ authorization: `Bearer ${minted.token}` }, { turn: TURN, password: alex.token })).status).toBe(403);
    expect(held()).toEqual([TURN]);
    // A person who isn't an instance operator.
    const samCookie = await signIn("sam", sam.token);
    const samPage = await (await fetch(`${base}/settings`, { headers: { cookie: samCookie } })).text();
    const samCsrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(samPage)?.[1] ?? csrf;
    expect((await post({ cookie: samCookie }, { csrf: samCsrf, turn: TURN, password: sam.token })).status).toBe(403);
    expect(held()).toEqual([TURN]);
    // The operator with a wrong password, then an unknown charge.
    expect((await post({ cookie }, { csrf, turn: TURN, password: "wrong" })).headers.get("location")).toContain("problem=");
    expect((await post({ cookie }, { csrf, turn: "c".repeat(32), password: alex.token })).headers.get("location")).toContain("problem=");
    expect(held()).toEqual([TURN]);
    // The operator, proving it now: accepted, counted at what it reserved, and never twice.
    expect((await post({ cookie }, { csrf, turn: TURN, password: alex.token })).headers.get("location")).toContain("said=");
    expect(held()).toEqual([]);
    expect(store.handle.prepare("SELECT acknowledged_by, settled_microusd FROM direct_chat_spend WHERE turn_id = ?").get(TURN)).toEqual({ acknowledged_by: "alex", settled_microusd: 2_000_000 });
    expect((await post({ cookie }, { csrf, turn: TURN, password: alex.token })).headers.get("location")).toContain("problem=");
    expect(await (await fetch(`${base}/spend`, { headers: { cookie } })).text()).not.toContain('action="/spend/chat-charge"');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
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
