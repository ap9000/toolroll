/**
 * Settings → Integrations and `toolroll integrations`: each integration is
 * Connected, Not set up or Broken, with its last success and last error and
 * one action, and never a secret. Telegram, GitHub and an MCP server are each
 * shown in every state; the page renders from saved checks without waiting.
 */
import { listenLocal } from "../test/test-world.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, test } from "vitest";
import { SettingsAreaPageView } from "./browser/views/settings-pages-view.js";
import { buildIntegrationsSections } from "./server/settings.js";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { openStore, type Store } from "./store.js";
import { addApprover } from "./scope.js";
import { createDecisionServer } from "./serve.js";
import { runOperate } from "./operate.js";
import type { ExecResult } from "./exec.js";
import { addToolTo, setToolSecrets, validateToolSpec } from "./project-tools.js";
import { agentsSignedOutLines, checkIntegrations, createIntegrationMonitor, integrationsBrokenLine, integrationsNow, renderIntegrations, scrubIntegrationText, type Integration, type IntegrationIo } from "./integrations.js";
import { UNANSWERED_WORDS } from "./tool-secret-store.js";
import { NO_OS_FENCE } from "../test/inside-fence.js";
import { runYouiyouxIntake } from "./youiyoux-intake.js";

const T0 = new Date("2026-09-30T09:00:00.000Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const BOT_TOKEN = `123456789:${"A".repeat(20)}bcdefghijklmnopq`;
const TOOL_KEY = ["sk", "live", "fixture", "0123456789abcdef"].join("_");
let root: string, dir: string, repo: string, store: Store, now: Date;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "so-integrations-")));
  // A tool can load its server from the project, outside the protected database folder.
  dir = join(root, "state");
  mkdirSync(dir);
  repo = join(root, "shop");
  mkdirSync(repo);
  store = openStore(join(dir, "orders.db"));
  now = T0;
  if (process.platform === "win32" && NO_OS_FENCE) store.setUnfencedAgentsAllowed(true, "alex", T0);
});
afterEach(() => { store.close(); rmSync(root, { recursive: true, force: true }); });

const result = (over: Partial<ExecResult>): ExecResult => ({ code: 0, stdout: "", stderr: "", timedOut: false, notFound: false, ...over });
type Gh = NonNullable<IntegrationIo["gh"]>;
const signedInGh = (permission: string): Gh => async (_file, args) =>
  args[0] === "api" ? result({ stdout: "octocat\n" }) : result({ stdout: JSON.stringify({ nameWithOwner: "acme/shop", viewerPermission: permission }) });
const noGh: Gh = async () => result({ code: 127, notFound: true });
const telegramFetch = (status: number, body: unknown): typeof fetch => (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;
const botOk = telegramFetch(200, { ok: true, result: { id: 123456789, is_bot: true, username: "shop_alerts_bot" } });

function io(over: Partial<IntegrationIo> = {}): IntegrationIo {
  return {
    store, dir, telegramTokenFile: join(dir, "telegram-token"), env: {}, repos: [repo],
    fetch: botOk, gh: noGh, toolHome: dir, clock: () => now,
    checkConnection: async provider => ({ state: provider === "claude" ? "connected" : "not-installed", mode: "subscription", email: "alex@example.com", checkedAt: now.toISOString() }),
    reach: async () => {},
    ...over,
  };
}
const one = (list: Integration[], key: string) => list.find(row => row.key === key)!;

function mcpServer(): string {
  const server = join(repo, "shop-mcp.mjs");
  writeFileSync(server, `import { createInterface } from "node:readline";
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line);
  if (!process.env.SHOP_KEY) process.exit(3);
  if (message.method === "initialize") reply(message.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "shop", version: "1" } });
  else if (message.method === "tools/list") reply(message.id, { tools: [{ name: "lookup_order", inputSchema: { type: "object" } }, { name: "list_orders", inputSchema: { type: "object" } }] });
});
`);
  return server;
}

test("Telegram: Not set up, then Connected as its bot, then Broken with a fix in plain words, keeping the last success", async () => {
  expect(one(integrationsNow(io()), "telegram")).toMatchObject({ state: "not-set-up", action: { kind: "setup", label: "Set up", href: "/settings/alerts#telegram-token" } });

  writeFileSync(join(dir, "telegram-token"), `${BOT_TOKEN}\n`, { mode: 0o600 });
  // Configured but not yet checked: the page can say so without waiting.
  expect(one(integrationsNow(io()), "telegram")).toMatchObject({ checked: false });
  const connected = one(await checkIntegrations(io()), "telegram");
  expect(connected).toMatchObject({ state: "connected", account: "@shop_alerts_bot", checked: true, lastSuccessAt: T0.toISOString(), lastError: null, action: { kind: "test", label: "Check connection" } });

  now = at(5);
  const broken = one(await checkIntegrations(io({ fetch: telegramFetch(401, { ok: false, description: `Unauthorized ${BOT_TOKEN}` }) })), "telegram");
  expect(broken).toMatchObject({ state: "broken", lastSuccessAt: T0.toISOString(), lastErrorAt: at(5).toISOString(), action: { kind: "fix", label: "Fix", href: "/settings/alerts#telegram-token" } });
  expect(broken.action.kind === "fix" && broken.action.words).toMatch(/doesn't accept the saved bot token/);

  // A failed delivery since the last good check also counts, from notification_delivery.
  now = at(10);
  one(await checkIntegrations(io()), "telegram");
  expect(one(integrationsNow(io()), "telegram").state).toBe("connected");
  expect(JSON.stringify(integrationsNow(io()))).not.toContain(BOT_TOKEN);
});

test("GitHub: Not set up without gh, Connected as the signed-in account with push rights, Broken without push or once a flow needs it", async () => {
  const absent = one(await checkIntegrations(io({ gh: noGh }), ["github"]), "github");
  expect(absent).toMatchObject({ state: "not-set-up", action: { kind: "setup", command: "gh auth login" } });

  const connected = one(await checkIntegrations(io({ gh: signedInGh("WRITE") }), ["github"]), "github");
  expect(connected).toMatchObject({ state: "connected", account: "octocat", detail: "Can push to acme/shop", action: { kind: "test" } });

  now = at(1);
  const readOnly = one(await checkIntegrations(io({ gh: signedInGh("READ") }), ["github"]), "github");
  expect(readOnly).toMatchObject({ state: "broken", account: "octocat", lastSuccessAt: T0.toISOString(), action: { kind: "fix", command: "gh auth login" } });
  expect(readOnly.action.kind === "fix" && readOnly.action.words).toContain("can't push to acme/shop");

  // Signed out while a flow watches GitHub: Broken, not merely Not set up.
  if (!addApprover(store, "alex", T0).ok) throw new Error("alex");
  const flow = store.createFlow({ repo, name: "Triage", by: "alex", definitionJson: JSON.stringify({ version: 1, start: "done", stages: [{ id: "done", title: "Done", kind: "done", zone: {}, instructions: null, next: null, onFail: null }] }) }, T0);
  store.handle.prepare("INSERT INTO flow_trigger (flow, kind, config_json, state, created_by, created_at, updated_at) VALUES (?, 'github', ?, 'active', 'alex', ?, ?)")
    .run(flow, JSON.stringify({ kind: "github", repo: "acme/shop", watch: "issues", label: null, branch: null, from: "team", delivery: "poll", zone: null }), T0.toISOString(), T0.toISOString());
  const signedOut: Gh = async () => result({ code: 4, stderr: "To get started with GitHub CLI, please run:  gh auth login" });
  const needed = one(await checkIntegrations(io({ gh: signedOut }), ["github"]), "github");
  expect(needed).toMatchObject({ state: "broken", usedBy: ["Pull requests", "Flow Triage"] });
});

test("an MCP server: Not set up with no tools, Connected when it starts and lists its tools, Broken when it can't start", async () => {
  expect(one(integrationsNow(io()), "mcp")).toMatchObject({ state: "not-set-up", name: "MCP tools", action: { kind: "setup", href: "/settings/tools" } });

  const server = mcpServer();
  expect(addToolTo(store, repo, validateToolSpec({ name: "shop", command: process.execPath, args: [server], secrets: [{ name: "SHOP_KEY", optional: false }], about: "The shop" }), "test", "alex", T0, { values: { SHOP_KEY: TOOL_KEY }, home: dir }).ok).toBe(true);
  const key = `mcp:${repo}:shop`;
  const connected = one(await checkIntegrations(io(), [key]), key);
  expect(connected).toMatchObject({ state: "connected", name: "shop", account: "shop", detail: "2 tools", usedBy: ["Tasks in shop"] });

  now = at(2);
  expect(addToolTo(store, repo, validateToolSpec({ name: "broken", command: join(repo, "no-such-server"), args: [], secrets: [], about: "Gone" }), "test", "alex", T0, { home: dir }).ok).toBe(true);
  const brokenKey = `mcp:${repo}:broken`;
  const broken = one(await checkIntegrations(io(), [brokenKey]), brokenKey);
  expect(broken).toMatchObject({ state: "broken", action: { kind: "fix", label: "Fix" } });
  expect(broken.lastErrorAt).toBe(at(2).toISOString());
  expect(JSON.stringify(integrationsNow(io()))).not.toContain(TOOL_KEY);
});

test("toolroll integrations --json lists every integration with its state, times and action, and no secrets; status adds one line", async () => {
  writeFileSync(join(dir, "telegram-token"), `${BOT_TOKEN}\n`, { mode: 0o600 });
  writeFileSync(join(dir, "linear-key"), `lin_api_${"x".repeat(30)}\n`, { mode: 0o600 });
  store.upsertProject(repo, "shop", T0);
  store.close();
  try {
    const lines: string[] = [];
    const linearRefuses = (async (url: string | URL) => String(url).includes("linear")
      ? new Response(JSON.stringify({ errors: [{ message: `bad key lin_api_${"x".repeat(30)}` }] }), { status: 401 })
      : new Response(JSON.stringify({ ok: true, result: { username: "shop_alerts_bot" } }), { status: 200 })) as typeof fetch;
    const options = { databaseFile: join(dir, "orders.db"), now: T0, integrationIo: { fetch: linearRefuses, gh: signedInGh("WRITE"), checkConnection: io().checkConnection!, reach: async () => {} } };
    expect(await runOperate("integrations", ["--json"], line => lines.push(line), options)).toBe(0);
    const wire = lines.join("\n");
    const body = JSON.parse(wire) as { ok: boolean; integrations: Integration[] };
    expect(body.ok).toBe(true);
    const keys = body.integrations.map(row => row.key);
    expect(keys).toEqual(expect.arrayContaining(["telegram", "slack", "discord", "teams", "github", "linear", "email", "mcp", "monitoring", "agent:claude", "agent:codex"]));
    for (const row of body.integrations) {
      expect(["connected", "not-set-up", "broken"]).toContain(row.state);
      expect(row).toHaveProperty("lastSuccessAt");
      expect(row).toHaveProperty("lastError");
      expect(["setup", "test", "fix"]).toContain(row.action.kind);
    }
    expect(body.integrations.find(row => row.key === "telegram")).toMatchObject({ state: "connected", account: "@shop_alerts_bot" });
    expect(body.integrations.find(row => row.key === "linear")).toMatchObject({ state: "broken" });
    expect(body.integrations.find(row => row.key === "agent:claude")).toMatchObject({ state: "connected", account: "alex@example.com" });
    expect(body.integrations.find(row => row.key === "agent:codex")).toMatchObject({ state: "not-set-up" });
    expect(wire).not.toContain(BOT_TOKEN);
    expect(wire).not.toContain("lin_api_");

    // The plain listing says the same, and `status` adds one line for what's Broken, from the saved checks.
    lines.length = 0;
    expect(await runOperate("integrations", ["--saved"], line => lines.push(line), options)).toBe(0);
    lines.length = 0;
    const neverCalled = (() => { throw new Error("status must not run a check"); }) as unknown as typeof fetch;
    await runOperate("status", [], line => lines.push(line), { ...options, integrationIo: { ...options.integrationIo, fetch: neverCalled }, releaseIo: { fetch: async () => { throw new Error("offline"); } } } as Parameters<typeof runOperate>[3]);
    expect(lines.join("\n").split("\n").filter(line => line.startsWith("Broken integration"))).toEqual(["Broken integration: Linear. See `toolroll integrations` or Settings → Integrations."]);
  } finally { store = openStore(join(dir, "orders.db")); }
});

test("an agent signed out is Not set up with its sign-in command, never Broken (eight stranger 2)", async () => {
  const list = await checkIntegrations(io({ checkConnection: async provider => ({ state: provider === "codex" ? "signed-out" : "connected", mode: "subscription", checkedAt: now.toISOString() }) }));
  expect(one(list, "agent:codex")).toMatchObject({ state: "not-set-up", detail: "signed out (run `codex login`)" });
  expect(agentsSignedOutLines(list)).toEqual(["Codex · signed out (run `codex login`)"]);
  expect(integrationsBrokenLine(list.filter(row => row.key.startsWith("agent:")))).toBeNull();
  // Not installed stays plainly Not set up, with no sign-in line.
  const absent = await checkIntegrations(io());
  expect(agentsSignedOutLines(absent)).toEqual([]);
});

test("a render never waits on an integration check: the page answers while every check hangs", async () => {
  const alex = addApprover(store, "alex", T0);
  if (!alex.ok) throw new Error("alex");
  writeFileSync(join(dir, "telegram-token"), `${BOT_TOKEN}\n`, { mode: 0o600 });
  let started = 0;
  const hang = (() => { started += 1; return new Promise<never>(() => {}); }) as unknown as typeof fetch;
  const hangGh: Gh = () => { started += 1; return new Promise<never>(() => {}); };
  // The background checks start the integration checks; the page only reads what they saved.
  const server = createDecisionServer({ store, evidenceRoot: join(dir, "evidence"), repo, configDir: dir, telegramTokenFile: join(dir, "telegram-token"), backgroundChecks: true,
    connectionProbe: async () => ({ code: 1, stdout: "", stderr: "", timedOut: false, notFound: true }),
    integrationIo: { fetch: hang, gh: hangGh, reach: () => new Promise<never>(() => {}), checkConnection: () => new Promise<never>(() => {}) } });
  const base = await listenLocal(server);
  try {
      const cookie = (await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ name: "alex", token: alex.token }), redirect: "manual" }))
        .headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
      // Every check hangs forever, so a page that waited on one would never
      // answer: the "Checking" page itself is the proof, not a wall-clock
      // window a loaded machine can miss. The abort only bounds a regression.
      const response = await fetch(`${base}/settings/integrations`, { headers: { cookie }, signal: AbortSignal.timeout(30_000) });
      expect(response.status).toBe(200);
      const page = await response.text();
      expect(started).toBeGreaterThan(0);
      expect(page).toContain("Telegram");
      expect(page).toContain("Checking");
      expect(page).toMatch(/Slack[\s\S]*?href="\/settings\/slack"[^>]*>(?:<span[^>]*>)?Set up</);
      expect(page).not.toContain(BOT_TOKEN);
      // A second render while the checks still hang starts nothing and still answers at once.
      const again = started;
      expect((await fetch(`${base}/settings/integrations`, { headers: { cookie }, signal: AbortSignal.timeout(3_000) })).status).toBe(200);
      expect(started).toBe(again);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  test("the monitor answers from saved checks; only the background pass refreshes, after its cache", async () => {
    writeFileSync(join(dir, "telegram-token"), `${BOT_TOKEN}\n`, { mode: 0o600 });
    let clock = 0, calls = 0;
    const counting = (async () => { calls += 1; return new Response(JSON.stringify({ ok: true, result: { username: "shop_alerts_bot" } })); }) as typeof fetch;
    const monitor = createIntegrationMonitor(() => io({ fetch: counting }), { cacheMs: 60_000, now: () => clock });
    expect(one(monitor.list(), "telegram").checked).toBe(false);
    await monitor.check(["telegram"]);
    expect(one(monitor.list(), "telegram")).toMatchObject({ checked: true, state: "connected" });
    const before = calls;
    monitor.list();
    expect(calls).toBe(before);
    clock = 61_000;
    // Reading the list never checks (a page visit only reads); the background pass does.
    monitor.list();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(calls).toBe(before);
    monitor.refreshIfDue();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(calls).toBeGreaterThan(before);
  });

  test("saving a check while the database is busy never stops the rest of Toolroll", async () => {
    writeFileSync(join(dir, "telegram-token"), `${BOT_TOKEN}\n`, { mode: 0o600 });
    const other = new DatabaseSync(join(dir, "orders.db"));
    other.exec("BEGIN IMMEDIATE");
    // The other writer lets go only once this process has gone on for 200 turns after the check answered: a save that held
    // the process while it waited would never see it let go.
    let turns = 0;
    const turn = () => { turns += 1; if (turns < 200) setImmediate(turn); else if (other.isOpen) other.exec("ROLLBACK"); };
    const answered = (async () => { setImmediate(turn); return new Response(JSON.stringify({ ok: true, result: { username: "shop_alerts_bot" } })); }) as typeof fetch;
    try {
      const list = await checkIntegrations(io({ fetch: answered }), ["telegram"]);
      expect(one(list, "telegram")).toMatchObject({ checked: true, state: "connected" });
      expect(turns).toBe(200);
    } finally { other.close(); }
  }, 30_000);

  test("scrubbing removes token shapes", () => {
    expect(scrubIntegrationText(`failed with ${BOT_TOKEN} and xoxb-1234567890-abcdef and https://user:pw@host/x`)).not.toMatch(/AAAA|xoxb-1|user:pw/);
  });

test("each MCP tool says how its runs get credentials, by name only; the CLI and page say plainly when secrets are file-protected only", async () => {
  const oauth = (name: string) => validateToolSpec({ name, transport: "http", url: `https://mcp.${name}.example/mcp`, bearer: "OAUTH_ACCESS_TOKEN", about: name,
    secrets: ["OAUTH_ACCESS_TOKEN", "OAUTH_REFRESH_TOKEN", "OAUTH_CLIENT_ID", "OAUTH_TOKEN_URL"].map(one => ({ name: one, optional: one !== "OAUTH_ACCESS_TOKEN" })) });
  const add = (spec: ReturnType<typeof validateToolSpec>, values: Record<string, string> = {}) => expect(addToolTo(store, repo, spec, "test", "alex", T0, { values, home: dir }).ok).toBe(true);
  add(validateToolSpec({ name: "shop", command: process.execPath, args: [mcpServer()], secrets: [{ name: "SHOP_KEY", optional: false }], about: "The shop" }), { SHOP_KEY: TOOL_KEY });
  add(validateToolSpec({ name: "docs", command: process.execPath, args: ["docs.mjs"], secrets: [], about: "Docs" }));
  add(oauth("linear"));
  setToolSecrets(repo, "linear", { OAUTH_ACCESS_TOKEN: "access-fixture-1", OAUTH_REFRESH_TOKEN: "refresh-fixture-1", OAUTH_CLIENT_ID: "client-1", OAUTH_TOKEN_URL: "https://linear.example/token" }, dir);
  add(oauth("notion"));
  setToolSecrets(repo, "notion", { OAUTH_ACCESS_TOKEN: "access-fixture-2" }, dir);
  add(validateToolSpec({ name: "sentry", command: process.execPath, args: ["sentry.mjs"], secrets: [{ name: "SENTRY_TOKEN", optional: false }], about: "Sentry" }));
  const list = integrationsNow(io());
  expect(Object.fromEntries(list.filter(row => row.group === "tools").map(row => [row.name, row.credentials ?? null]))).toEqual({
    shop: "Key held by Toolroll", docs: "No key needed", linear: "Short-lived token per run", notion: "Key held by Toolroll", sentry: null,
  });
  const files = { kind: "files" as const, words: "Secrets are protected by owner-only files on this computer.", filesOnly: true };
  const lines = renderIntegrations(list, files);
  expect(lines.at(-1)).toBe("Secrets are protected by owner-only files on this computer.");
  expect(renderIntegrations(list, { words: "Secrets are kept in the macOS Keychain.", filesOnly: false }).join("\n")).not.toContain("Secrets are");
  const page = renderToStaticMarkup(createElement(SettingsAreaPageView, {
    view: { kind: "settings-area", group: "system", title: "Integrations", said: null, problem: null, jump: [], askedSection: null, sections: buildIntegrationsSections(list, false, files) },
  }));
  expect(page.split("Secrets are protected by owner-only files on this computer.")).toHaveLength(2);
  // A keyring that is installed but doesn't answer is files too, and says why; a folder that can't be used says so instead, as a problem.
  const unanswered = { words: UNANSWERED_WORDS, filesOnly: true };
  expect(renderIntegrations(list, unanswered).at(-1)).toBe("Secrets are protected by owner-only files on this computer: its keyring isn't answering.");
  const refused = { words: "Secrets are kept in the macOS Keychain.", filesOnly: false, problem: "Secrets are switched off: /x/tool-secrets wasn't made by Toolroll. Remove it and restart Toolroll." };
  expect(renderIntegrations(list, refused).at(-1)).toBe(refused.problem);
  for (const secret of [TOOL_KEY, "access-fixture", "refresh-fixture", "client-1"]) {
    expect(page).not.toContain(secret);
    expect(JSON.stringify(list)).not.toContain(secret);
    expect(lines.join("\n")).not.toContain(secret);
  }
  store.upsertProject(repo, "Orchard", T0);
  for (const [name, connection] of [["linear", "sign-in"], ["notion", "unreachable"]] as const) {
    store.recordProjectToolTest(repo, name, JSON.stringify({ at: T0.toISOString(), ok: false, tools: [], connection, problem: "Check failed" }));
  }
  store.close();
  try {
    const out: string[] = [];
    expect(await runOperate("integrations", ["--json", "--saved"], line => out.push(line), { databaseFile: join(dir, "orders.db"), now: T0, integrationIo: { toolHome: dir } } as Parameters<typeof runOperate>[3])).toBe(0);
    const wire = JSON.parse(out.join("\n")) as { integrations: { key: string; state: string; connectionState?: string }[]; secrets: unknown };
    const states = (name: string) => wire.integrations.filter(row => row.key === `mcp:${repo}:${name}`).map(row => [row.state, row.connectionState]);
    expect(states("linear")).toEqual([["broken", "sign-in"]]);
    expect(states("notion")).toEqual([["broken", "unreachable"]]);
    expect(states("docs")).toEqual([["not-set-up", "unchecked"]]);
    out.length = 0;
    await runOperate("status", ["--json"], line => out.push(line), { databaseFile: join(dir, "orders.db"), now: T0, integrationIo: { toolHome: dir },
      releaseIo: { fetch: async () => { throw new Error("offline"); } } } as Parameters<typeof runOperate>[3]);
    const status = JSON.parse(out.join("\n")) as { integrations: { broken: { key: string }[] } };
    expect(status.integrations.broken.map(one => one.key)).toEqual(expect.arrayContaining([`mcp:${repo}:linear`, `mcp:${repo}:notion`]));
    expect(wire.secrets).toEqual({ kind: "files", words: "Secrets are protected by owner-only files on this computer." });
  } finally { store = openStore(join(dir, "orders.db")); }
});

test("youiyoux: Not set up until a project uses it, then Connected with its queue, Broken naming the bad file, and one switch per project that acts as the signed-in person", async () => {
  const alex = addApprover(store, "alex", T0);
  if (!alex.ok) throw new Error("alex");
  store.upsertProject(repo, "shop", T0);
  expect(one(integrationsNow(io()), "youiyoux")).toMatchObject({ state: "not-set-up", group: "code" });
  mkdirSync(join(repo, ".youi", "requests"), { recursive: true });
  const key = `youiyoux:${repo}`;
  // The page never reads the project's folder: the worker's pass finds youiyoux there.
  expect(integrationsNow(io()).some(row => row.key === key)).toBe(false);
  runYouiyouxIntake(store, repo, T0, { dir, env: {} });
  expect(one(integrationsNow(io()), key)).toMatchObject({ state: "connected", account: "shop", detail: "0 requests queued", action: { kind: "switch", label: "Turn off", repo, on: false } });
  expect(integrationsNow(io()).some(row => row.key === "youiyoux")).toBe(false);
  writeFileSync(join(repo, ".youi", "requests", "r-0123456789.json"), "{ not json");
  runYouiyouxIntake(store, repo, at(1), { dir, env: {} });
  const broken = one(integrationsNow(io()), key);
  expect(broken).toMatchObject({ state: "broken", action: { kind: "switch", label: "Turn off", words: expect.stringContaining("r-0123456789.json: it isn't JSON") } });
  expect(renderIntegrations([broken]).join("\n")).toContain("Fix: 1 request file couldn't be read");

  const server = createDecisionServer({ store, evidenceRoot: join(dir, "evidence"), repo, configDir: dir, integrationIo: { gh: noGh, fetch: botOk, reach: async () => {} } });
  const base = await listenLocal(server);
  try {
    const cookie = (await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ name: "alex", token: alex.token }), redirect: "manual" }))
      .headers.getSetCookie().map(row => row.split(";")[0]!).find(row => row.startsWith("standing-orders_session="))!;
    const page = await (await fetch(`${base}/settings/integrations`, { headers: { cookie } })).text();
    expect(page).toMatch(/youiyoux[\s\S]*Broken[\s\S]*action="\/settings\/integrations\/youiyoux"/);
    const csrf = /name="csrf" value="([^"]+)"/.exec(page)![1]!;
    const post = (form: Record<string, string>) => fetch(`${base}/settings/integrations/youiyoux`, { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, redirect: "manual", body: new URLSearchParams({ csrf, ...form }) });
    expect((await post({ repo: join(dir, "elsewhere"), on: "0" })).status).toBe(404);
    expect((await post({ repo, on: "0" })).status).toBe(303);
    expect(one(integrationsNow(io()), key)).toMatchObject({ state: "not-set-up", detail: "Turned off", action: { kind: "switch", label: "Turn on", on: true } });
    expect(store.handle.prepare("SELECT enabled, changed_by FROM youiyoux_intake WHERE repo = ?").get(repo)).toMatchObject({ enabled: 0, changed_by: "alex" });
    expect((await fetch(`${base}/settings/integrations/youiyoux`, { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, redirect: "manual",
      body: new URLSearchParams({ csrf: "stale", repo, on: "1" }) })).status).toBe(403);
    expect(one(integrationsNow(io()), key).state).toBe("not-set-up");
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
