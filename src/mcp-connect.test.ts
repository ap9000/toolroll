/**
 * One-click connections: Connect finds a service's sign-in, registers
 * this console, and sends the person there with PKCE; the code comes back as
 * tokens in the tool's secrets file (never the database); a tool of the same
 * name set up another way is never overwritten; and the worker renews a
 * sign-in before it runs out, trying a revoked one only now and then.
 */
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type Store } from "./store.js";
import { addApprover } from "./scope.js";
import { addToolTo, catalogTool, prepareRunTools, projectToolsOf, readToolSecrets, removeToolFrom, secretToolRefusal, testTool, testToolOf, toolStanding, setToolSecrets, setToolSecretsAsync } from "./project-tools.js";
import { CONNECT_CALLBACK, ONE_CLICK, connectedSpec, connectionsOf, discoverSignIn, finishConnect, grantOf, oneClickServices, readOnlyGrant, refreshConnections, readsOnly, researchToolsOf, scopeList, startConnect } from "./mcp-connect.js";
import { chooseSecretStore } from "./tool-secret-store.js";
import { memoryKeychain } from "../test/memory-keychain.js";
import { scoutProxyEnv } from "./scout.js";

const T0 = new Date("2026-09-26T23:00:00.000Z");
/** A Claude build behind the macOS sandbox: the one containment where a tool with secrets starts. */
const FENCED = { platform: "darwin", fence: "macos-sandbox" } as const;
let dir: string, repo: string, store: Store, password: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "so-connect-")));
  repo = join(dir, "shop");
  store = openStore(join(dir, "orders.db"));
  const account = addApprover(store, "alex", T0);
  if (!account.ok) throw new Error("bootstrap");
  password = account.token;
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

/** Stripe's sign-in as its servers answer it, and every request that reaches it. */
function stripe(tokens: () => Record<string, unknown> = () => ({ access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600 })) {
  const seen: { url: string; method: string; body: string }[] = [];
  const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input), method = init?.method ?? "GET", body = typeof init?.body === "string" ? init.body : init?.body instanceof URLSearchParams ? init.body.toString() : "";
    seen.push({ url, method, body });
    if (url === "https://mcp.stripe.com/" && method === "POST") return reply(401, { error: "unauthorized" }, { "www-authenticate": 'Bearer resource_metadata="https://mcp.stripe.com/.well-known/oauth-protected-resource"' });
    if (url === "https://mcp.stripe.com/.well-known/oauth-protected-resource") return reply(200, { resource: "https://mcp.stripe.com", authorization_servers: ["https://access.stripe.com/mcp"] });
    if (url === "https://access.stripe.com/.well-known/oauth-authorization-server/mcp") return reply(200, { authorization_endpoint: "https://access.stripe.com/mcp/oauth2/authorize", token_endpoint: "https://access.stripe.com/mcp/oauth2/token",
      registration_endpoint: "https://access.stripe.com/mcp/oauth2/register", code_challenge_methods_supported: ["S256"] });
    if (url === "https://access.stripe.com/mcp/oauth2/register") return reply(201, { client_id: "client-7" });
    if (url === "https://access.stripe.com/mcp/oauth2/token") return reply(200, tokens());
    return reply(404, {});
  }) as typeof fetch;
  return { fetcher, seen };
}

test("Connect registers this console and sends the person to sign in with PKCE, for the resource the server names", async () => {
  const { fetcher, seen } = stripe();
  const started = await startConnect({ service: "stripe", repo, by: "alex", origin: "http://127.0.0.1:4180", kit: "support-desk" }, fetcher, T0.getTime());
  if (!started.ok) throw new Error(started.said);
  const go = new URL(started.go);
  expect(go.origin + go.pathname).toBe("https://access.stripe.com/mcp/oauth2/authorize");
  expect(Object.fromEntries(go.searchParams)).toMatchObject({ response_type: "code", client_id: "client-7", redirect_uri: `http://127.0.0.1:4180${CONNECT_CALLBACK}`, code_challenge_method: "S256", state: started.state, resource: "https://mcp.stripe.com" });
  expect(go.searchParams.get("code_challenge")).toBe(createHash("sha256").update(started.visit.verifier).digest("base64url"));
  expect(JSON.parse(seen.find(one => one.url.endsWith("/register"))!.body)).toMatchObject({ redirect_uris: [`http://127.0.0.1:4180${CONNECT_CALLBACK}`], token_endpoint_auth_method: "none" });
  expect(started.visit).toMatchObject({ service: "stripe", repo, by: "alex", kit: "support-desk", resource: "https://mcp.stripe.com", expires: T0.getTime() + 15 * 60_000 });
});

test("the code becomes tokens in the tool's secrets file, never the database, and the tool joins the project", async () => {
  const { fetcher, seen } = stripe();
  const started = await startConnect({ service: "stripe", repo, by: "alex", origin: "http://127.0.0.1:4180" }, fetcher, T0.getTime());
  if (!started.ok) throw new Error(started.said);
  expect(await finishConnect(store, started.visit, "code-1", T0, { fetcher, home: dir, test: false })).toEqual({ ok: true, said: "Stripe is signed in for shop. Not checked yet." });
  expect(new URLSearchParams(seen.at(-1)!.body).get("code_verifier")).toBe(started.visit.verifier);
  expect(Object.fromEntries(new URLSearchParams(seen.at(-1)!.body))).toMatchObject({ grant_type: "authorization_code", code: "code-1", client_id: "client-7", resource: "https://mcp.stripe.com" });
  const [tool] = projectToolsOf(store, repo);
  expect(tool!.spec).toMatchObject({ name: "stripe", transport: "http", url: "https://mcp.stripe.com/", bearer: "OAUTH_ACCESS_TOKEN" });
  expect(readToolSecrets(repo, "stripe", dir)).toMatchObject({ OAUTH_ACCESS_TOKEN: "access-1", OAUTH_REFRESH_TOKEN: "refresh-1", OAUTH_CLIENT_ID: "client-7", OAUTH_EXPIRES_AT: "2026-09-27T00:00:00.000Z" });
  store.close();
  for (const file of ["orders.db", "orders.db-wal"].map(one => join(dir, one)).filter(existsSync)) expect(readFileSync(file).includes("refresh-1")).toBe(false);
  store = openStore(join(dir, "orders.db"));
  expect(connectionsOf(store, repo, dir).find(one => one.id === "stripe")?.state).toBe("unchecked");
  // Signing in again keeps the one tool and replaces its tokens.
  const again = await startConnect({ service: "stripe", repo, by: "alex", origin: "http://127.0.0.1:4180" }, stripe(() => ({ access_token: "access-2" })).fetcher, T0.getTime());
  if (!again.ok) throw new Error(again.said);
  expect(await finishConnect(store, again.visit, "code-2", T0, { fetcher: stripe(() => ({ access_token: "access-2" })).fetcher, home: dir, test: false })).toMatchObject({ ok: true });
  expect(projectToolsOf(store, repo)).toHaveLength(1);
  expect(readToolSecrets(repo, "stripe", dir)["OAUTH_ACCESS_TOKEN"]).toBe("access-2");
});

test("a tool of the same name set up another way is never overwritten", async () => {
  const { label: _label, ...sentry } = catalogTool("sentry")!;
  expect(addToolTo(store, repo, sentry, "the common tools list", "alex", T0, { home: dir })).toMatchObject({ ok: true });
  expect(connectionsOf(store, repo).find(one => one.id === "sentry")?.state).toBe("taken");
  const visit = { service: "sentry", repo, by: "alex", kit: null, template: null, verifier: "v", clientId: "c", clientSecret: null, token: "https://mcp.sentry.dev/oauth/token", resource: "https://mcp.sentry.dev/mcp", redirect: "http://127.0.0.1:4180/x", expires: T0.getTime() + 60_000 };
  let asked = 0;
  const said = await finishConnect(store, visit, "code", T0, { fetcher: (async () => { asked++; return new Response("{}"); }) as typeof fetch, home: dir, test: false });
  expect(said).toEqual({ ok: false, said: "This project already has a tool called sentry, set up another way. Remove it on this page to connect Sentry by signing in." });
  expect(asked).toBe(0);
  expect(projectToolsOf(store, repo)[0]!.spec.transport).toBe("stdio");
});

test("a check between worker passes renews before using an expired sign-in and shares rotation with the worker", async () => {
  addToolTo(store, repo, connectedSpec("stripe")!, "fixture", "alex", T0, { home: dir });
  setToolSecrets(repo, "stripe", { OAUTH_ACCESS_TOKEN: "old", OAUTH_REFRESH_TOKEN: "refresh-0", OAUTH_CLIENT_ID: "client",
    OAUTH_TOKEN_URL: "https://orchard.invalid/renew", OAUTH_EXPIRES_AT: T0.toISOString() }, dir);
  let renewals = 0, stale = 0, reused = 0;
  const spent = new Set<string>();
  const reached = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const service: typeof fetch = async (url, init) => {
    if (String(url).endsWith("/renew")) {
      if (!(init?.body instanceof URLSearchParams)) throw Error("Expected a renewal form");
      const token = init.body.get("refresh_token") ?? "";
      if (spent.has(token) || token !== `refresh-${renewals}`) reused++;
      spent.add(token);
      const n = ++renewals;
      if (n === 2) { reached.resolve(); await release.promise; }
      return Response.json({ access_token: `access-${n}`, refresh_token: `refresh-${n}`, expires_in: 3600 });
    }
    if (!renewals || new Headers(init?.headers).get("authorization") !== `Bearer access-${renewals}`) {
      stale++;
      return new Response(null, { status: 401 });
    }
    return Response.json({ result: { tools: [{ name: "list_pears" }] } });
  };
  const check = () => testToolOf(store, repo, "stripe", T0, { home: dir, fetcher: service });
  const first = await check();
  expect({ stale, renewals, ok: first?.ok }).toEqual({ stale: 0, renewals: 1, ok: true });
  setToolSecrets(repo, "stripe", { OAUTH_EXPIRES_AT: T0.toISOString() }, dir);
  const checking = check();
  await reached.promise;
  const together = Promise.all([checking, check(), refreshConnections(store, [repo], T0, { home: dir, fetcher: service })]);
  release.resolve();
  const [a, b] = await together;
  expect(a?.ok && b?.ok).toBe(true);
  expect(readToolSecrets(repo, "stripe", dir)["OAUTH_REFRESH_TOKEN"] === "refresh-2").toBe(true);
  expect({ stale, renewals, reused }).toEqual({ stale: 0, renewals: 2, reused: 0 });
  expect(toolStanding(projectToolsOf(store, repo)[0]!, ["OAUTH_ACCESS_TOKEN"]).words).toBe("Connected");
});

test.each([1, 2])("a check still answers when %i renewals land while it runs, and saves only what the current sign-in showed", async renewals => {
  addToolTo(store, repo, connectedSpec("stripe")!, "fixture", "alex", T0, { home: dir });
  setToolSecrets(repo, "stripe", { OAUTH_ACCESS_TOKEN: "access-0", OAUTH_REFRESH_TOKEN: "refresh", OAUTH_CLIENT_ID: "client",
    OAUTH_TOKEN_URL: "https://orchard.invalid/renew", OAUTH_EXPIRES_AT: new Date(T0.getTime() + 120_000).toISOString() }, dir);
  let landed = 0, checks = 0;
  const service: typeof fetch = async (_url, init) => {
    if (!String(init?.body).includes("tools/list")) return Response.json({ result: {} });
    checks++;
    if (landed < renewals) setToolSecrets(repo, "stripe", { OAUTH_ACCESS_TOKEN: `access-${++landed}` }, dir);
    return Response.json({ result: { tools: [{ name: "list_pears" }] } });
  };
  expect(await testToolOf(store, repo, "stripe", T0, { home: dir, fetcher: service })).toMatchObject({ ok: true, tools: ["list_pears"] });
  expect(checks).toBe(2);
  expect(projectToolsOf(store, repo)[0]!.lastTest?.ok === true).toBe(renewals === 1);
});

test("signed-in tool checks agree across HTTP, the Lead and saved state, with one alert until every project recovers", async () => {
  const { serverRequest } = await import("../test/server-request.js");
  const { createDecisionServer } = await import("./serve.js");
  const { checkIntegrations, integrationsNow, integrationJson, integrationsBrokenLine, recordIntegrationCheck } = await import("./integrations.js");
  const { capabilitiesOf } = await import("./lead-capabilities.js");
  const { recordHarnessProblems } = await import("./harness-problems.js");
  const { agentDiagnosticsSchema, agentsReadSchema } = await import("./contracts/engine-api.js");
  const other = join(dir, "orchard");
  const repos = [repo, other];
  for (const path of repos) {
    store.upsertProject(path, path === repo ? "Shop" : "Orchard", T0);
    addToolTo(store, path, connectedSpec("stripe")!, "fixture", "alex", T0, { home: dir });
    setToolSecrets(path, "stripe", { OAUTH_ACCESS_TOKEN: "fixture", OAUTH_CLIENT_ID: "client", OAUTH_REFRESH_TOKEN: "first",
      OAUTH_TOKEN_URL: "https://orchard.invalid/renew" }, dir);
  }
  let status = 200, renewal = 400, attempts = 0, now = T0;
  const service: typeof fetch = async url => {
    if (String(url).endsWith("/renew")) {
      attempts++;
      return Response.json({ error: "invalid_grant" }, { status: renewal });
    }
    if (status === 0) throw new Error("offline");
    return Response.json({ result: { tools: [{ name: "list_pears" }] } }, { status });
  };
  const io = { store, dir, env: {}, telegramTokenFile: null, repos, toolHome: dir, fetch: service, clock: () => now };
  const check = (path: string) => testToolOf(store, path, "stripe", now, { home: dir, fetcher: service });
  const notices = () => store.listNotifications("all").filter(one => one.kind === "tool-sign-in");
  const key = `mcp:${repo}:stripe`;
  const integration = () => integrationsNow(io).find(one => one.key === key)!;
  expect(integration().state).toBe("unchecked");
  expect(integrationJson(integration())).toMatchObject({ state: "not-set-up", connectionState: "unchecked" });
  store.recordProjectToolTest(repo, "stripe", JSON.stringify({ at: T0.toISOString(), ok: false, tools: [],
    problem: "It refused the sign-in. Check the secret's value." }));
  expect(integration().state).toBe("sign-in");
  expect(integration().lastError?.includes("secret")).toBe(false);
  await check(repo);
  const newer = new Date(T0.getTime() + 500);
  recordIntegrationCheck(store, key, { outcome: "failed", problem: "Keychain unavailable" }, newer);
  expect(integration()).toMatchObject({ state: "unreachable", checkedAt: newer.toISOString(), lastError: "Keychain unavailable" });
  expect(connectionsOf(store, repo, dir).find(one => one.id === "stripe")?.state).toBe("unreachable");
  expect(integrationsBrokenLine([integration()])).toContain("Can't reach");
  setToolSecrets(repo, "stripe", { OAUTH_ACCESS_TOKEN: "" }, dir);
  expect(integration().state).toBe("not-connected");
  setToolSecrets(repo, "stripe", { OAUTH_ACCESS_TOKEN: "fixture" }, dir);
  for (status of [0, 503]) {
    now = new Date(T0.getTime() + 1_000);
    await check(repo);
    expect(integration()).toMatchObject({ state: "unreachable", lastSuccessAt: T0.toISOString(), action: { kind: "test" } });
  }
  expect(notices()).toHaveLength(0);
  status = 401;
  const typed = { ...connectedSpec("stripe")!, bearer: "PEAR_KEY", secrets: [{ name: "PEAR_KEY", optional: false }] };
  const refused = await testTool(typed, { PEAR_KEY: "fixture" }, { server: { fence: null }, fetcher: service });
  expect(!refused.ok && refused.problem.includes("Check the secret's value")).toBe(true);
  renewal = 503;
  await check(repo);
  expect(integration().state).toBe("unreachable");
  expect(notices()).toHaveLength(0);
  renewal = 400;
  await checkIntegrations(io, [key]);
  await Promise.all(repos.map(check));
  expect(attempts).toBe(3);
  expect(notices()).toHaveLength(1);
  expect(notices()[0]?.recipient).toBe("alex");
  expect(integrationJson(integration())).toMatchObject({ state: "broken", connectionState: "sign-in" });
  expect(integrationsBrokenLine([integration()])).toContain("Sign in again");
  expect(connectionsOf(store, repo, dir)[0]).toMatchObject({ id: "stripe", state: "sign-in" });
  expect(integration()).toMatchObject({ state: "sign-in", action: { label: "Sign in again", reconnect: { service: "stripe", repo } } });
  const capabilities = () => capabilitiesOf(store, { repos, toolHome: dir, admitted: repos, actor: "alex", integrations: [integration()], now });
  const lead = capabilities();
  for (const entry of [lead.projects[0]!.tools[0], lead.integrations[0]]) {
    expect(entry).toMatchObject({ state: "Sign in again", next: "Sign in again on the Integrations page", ok: false });
  }
  expect(JSON.stringify(lead).includes("secret's value")).toBe(false);
  const report = recordHarnessProblems(store, { source: { project: repo }, agentRole: "lead", turnId: 18, now,
    problems: [{ kind: "tool-failure", target: "mcp:stripe", summary: "Service refused the sign-in" }] });
  expect(report.hints).toEqual(["Sign in again on the Integrations page."]);
  recordHarnessProblems(store, { source: { project: repo }, agentRole: "lead", turnId: 18, now,
    problems: [{ kind: "tool-failure", target: "get_task", summary: "Read refused", detail: "Task unavailable" }] });
  const server = createDecisionServer({ store, repos, configDir: dir, toolHome: dir, evidenceRoot: join(dir, "evidence"),
    clock: io.clock, connectFetch: stripe().fetcher, integrationIo: io, readWorkers: 0 });
  const host = "127.0.0.1:59481";
  server.address = () => ({ address: "127.0.0.1", family: "IPv4", port: 59481 });
  try {
    const login = await serverRequest(server, "/login", { host, "content-type": "application/x-www-form-urlencoded" }, { method: "POST", body: new URLSearchParams({ name: "alex", token: password }).toString() });
    expect(login.status).toBe(303);
    const cookie = login.headers.getSetCookie().map(line => line.split(";")[0]!).find(line => line.startsWith("standing-orders_session="))!;
    const headers = { host, cookie };
    const read = async (url: string) => {
      const result = await serverRequest(server, url, headers);
      expect(result.status).toBe(200);
      return result.body;
    };
    const regular = JSON.parse(await read("/engine/agents"));
    expect(agentsReadSchema.safeParse(regular).success).toBe(true);
    expect(Object.hasOwn(regular, "toolDiagnostics")).toBe(false);
    const scoped = await serverRequest(server, "/engine/agents", { ...headers, "x-toolroll-diagnostics": "1" });
    const agents = agentDiagnosticsSchema.parse(JSON.parse(scoped.body));
    expect(agents.toolDiagnostics?.[0]).toMatchObject({ tool: "get_task", source: expect.stringContaining("turn #18"), error: expect.stringContaining("Task unavailable") });
    for (const url of ["/settings/integrations", "/settings/tools?repo=" + encodeURIComponent(repo)]) {
      const html = await read(url);
      expect(html.includes("Sign in again")).toBe(true);
      expect(html.includes("Check the secret")).toBe(false);
      const form = html.match(/<form[^>]*action="\/settings\/tools\/connect"[^>]*>[\s\S]*?<\/form>/)?.[0] ?? "";
      const fields = Object.fromEntries([...form.matchAll(/<input[^>]*type="hidden"[^>]*name="([^"]+)"[^>]*value="([^"]*)"/g)].map(m => [m[1]!, m[2]!]));
      expect(fields["repo"] === repo && fields["shown"] === repo && fields["service"] === "stripe").toBe(true);
      const post = (proof: string) => serverRequest(server, "/settings/tools/connect",
        { ...headers, origin: "http://" + host, "content-type": "application/x-www-form-urlencoded" },
        { method: "POST", body: new URLSearchParams({ ...fields, password: proof }).toString() });
      expect((await post("incorrect")).headers.has("set-cookie")).toBe(false);
      const start = await post(password);
      expect(start.status).toBe(200);
      expect(start.body.includes("access.stripe.com")).toBe(true);
    }
    status = 200;
    await check(repo);
    expect(integration()).toMatchObject({ state: "connected", lastError: null });
    expect(capabilities().projects[0]!.tools[0]?.state).toBe("Connected");
    expect(connectionsOf(store, repo, dir).find(one => one.id === "stripe")?.state).toBe("connected");
    expect(notices()[0]?.resolvedAt).toBeNull();
    const signIn = stripe();
    const started = await startConnect({ service: "stripe", repo: other, by: "alex", origin: "http://" + host }, signIn.fetcher, now.getTime());
    if (!started.ok) throw Error("start");
    expect((await finishConnect(store, started.visit, "fixture", now, { home: dir, fetcher: signIn.fetcher, test: false })).ok).toBe(true);
    expect(connectionsOf(store, other, dir).find(one => one.id === "stripe")?.state).toBe("unchecked");
    expect(notices()[0]?.resolvedAt).toBe(now.toISOString());
    status = 401;
    await check(repo);
    expect(notices()).toHaveLength(2);
  } finally { server.close(); }
});

test("a worker recovery verifies the new sign-in and an incidental check never saves a failure", async () => {
  addToolTo(store, repo, connectedSpec("stripe")!, "fixture", "alex", T0, { home: dir });
  const expire = () => setToolSecrets(repo, "stripe", { OAUTH_EXPIRES_AT: T0.toISOString() }, dir);
  setToolSecrets(repo, "stripe", { OAUTH_ACCESS_TOKEN: "old", OAUTH_REFRESH_TOKEN: "first", OAUTH_CLIENT_ID: "client",
    OAUTH_TOKEN_URL: "https://orchard.invalid/renew" }, dir);
  expire();
  let status = 400, checks = 0;
  const fetcher: typeof fetch = async url => {
    if (String(url).endsWith("/renew")) return status === 200 ? Response.json({ access_token: "new", expires_in: 3600 })
      : Response.json({ error: "invalid_grant" }, { status });
    checks++;
    return Response.json({ result: { tools: [] } });
  };
  const current = () => projectToolsOf(store, repo)[0]!.lastTest;
  const notices = () => store.listNotifications("all").filter(one => one.kind === "tool-sign-in" && !one.resolvedAt);
  const options = { home: dir, fetcher };
  expect((await testToolOf(store, repo, "stripe", T0, { ...options, inPassing: true }))?.ok).toBe(false);
  expect(current()).toBeNull();
  expect(notices()).toHaveLength(0);
  let now = T0;
  for (const failure of [400, 503]) {
    expire();
    status = failure;
    await refreshConnections(store, [repo], now, options);
    expect(current()?.connection).toBe(failure === 400 ? "sign-in" : "unreachable");
    expect(notices()).toHaveLength(failure === 400 ? 1 : 0);
    now = new Date(now.getTime() + 360_000);
    status = 200;
    const before = checks;
    await refreshConnections(store, [repo], now, options);
    expect(checks).toBeGreaterThan(before);
    expect(current()?.ok).toBe(true);
    expect(notices()).toHaveLength(0);
  }
  let elapsed = 0;
  const slow: typeof fetch = async () => { elapsed += 100; return Response.json({ result: { tools: [] } }); };
  expect((await testToolOf(store, repo, "stripe", now, { home: dir, fetcher: slow, monotonic: () => elapsed, timeoutMs: 200 }))?.ok).toBe(false);
  expect(current()?.connection).toBe("unreachable");
});

test("disconnect during the keychain write removes the grant and revokes both credentials", async () => {
  const keychain = memoryKeychain(), reached = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  keychain.setAsync = async (item, value, options) => {
    reached.resolve();
    await release.promise;
    return keychain.set(item, value, options);
  };
  chooseSecretStore(keychain);
  try {
    const { fetcher } = stripe();
    const started = await startConnect({ service: "stripe", repo, by: "alex", origin: "http://127.0.0.1:59481" }, fetcher, T0.getTime());
    if (!started.ok) throw Error("start");
    const revoke = "https://orchard.invalid/revoke", revoked: string[] = [];
    const service: typeof fetch = async (url, init) => {
      if (String(url) !== revoke) return fetcher(url, init);
      if (!(init?.body instanceof URLSearchParams)) throw Error("Expected a revocation form");
      revoked.push(init.body.get("token_type_hint") ?? "");
      return new Response(null);
    };
    const saving = finishConnect(store, { ...started.visit, revoke }, "fixture", T0, { home: dir, fetcher: service, test: false });
    await reached.promise;
    const removed = removeToolFrom(store, repo, "stripe", "alex", T0, dir);
    release.resolve();
    expect(removed).toBe(true);
    expect((await saving).ok).toBe(false);
    expect(Object.keys(readToolSecrets(repo, "stripe", dir))).toHaveLength(0);
    expect(revoked.sort()).toEqual(["access_token", "refresh_token"]);
  } finally { release.resolve(); chooseSecretStore(null); }
});

test.each([false, true])("losing access during a new sign-in's save keeps the sign-in that already worked, unless disconnected too (%s)", async disconnected => {
  const keychain = memoryKeychain();
  chooseSecretStore(keychain);
  try {
    const first = stripe(() => ({ access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600 }));
    const one = await startConnect({ service: "stripe", repo, by: "alex", origin: "http://127.0.0.1:59481" }, first.fetcher, T0.getTime());
    if (!one.ok) throw Error("start");
    expect((await finishConnect(store, one.visit, "fixture", T0, { home: dir, fetcher: first.fetcher, test: false })).ok).toBe(true);
    const before = readToolSecrets(repo, "stripe", dir);
    let standing = true;
    keychain.setAsync = async (item, value, options) => {
      const done = keychain.set(item, value, options);
      if (!standing && disconnected) removeToolFrom(store, repo, "stripe", "alex", T0, dir);
      standing = false;
      return done;
    };
    const next = stripe(() => ({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 }));
    const two = await startConnect({ service: "stripe", repo, by: "alex", origin: "http://127.0.0.1:59481" }, next.fetcher, T0.getTime());
    if (!two.ok) throw Error("start");
    const again = await finishConnect(store, two.visit, "fixture", T0, { home: dir, fetcher: next.fetcher, test: false, stillStanding: () => standing });
    expect(standing).toBe(false);
    expect(again.ok).toBe(false);
    expect(readToolSecrets(repo, "stripe", dir)).toEqual(disconnected ? {} : before);
    expect(before).toMatchObject({ OAUTH_ACCESS_TOKEN: "access-1", OAUTH_REFRESH_TOKEN: "refresh-1" });
  } finally { chooseSecretStore(null); }
});

test("the worker renews a sign-in that runs out within ten minutes, and tries a revoked one only every five", async () => {
  const { fetcher } = stripe(() => ({ access_token: "access-1", refresh_token: "refresh-1", expires_in: 300 }));
  const started = await startConnect({ service: "stripe", repo, by: "alex", origin: "http://127.0.0.1:4180" }, fetcher, T0.getTime());
  if (!started.ok) throw new Error(started.said);
  await finishConnect(store, started.visit, "code-1", T0, { fetcher, home: dir, test: false });
  // Five minutes left: renewed, with its refresh token, for the same resource.
  const renewing = stripe(() => ({ access_token: "access-2", expires_in: 3600 }));
  expect(await refreshConnections(store, [repo], T0, { fetcher: renewing.fetcher, home: dir })).toEqual({ refreshed: 1, problems: [] });
  expect(Object.fromEntries(new URLSearchParams(renewing.seen[0]!.body))).toMatchObject({ grant_type: "refresh_token", refresh_token: "refresh-1", client_id: "client-7", resource: "https://mcp.stripe.com" });
  expect(readToolSecrets(repo, "stripe", dir)).toMatchObject({ OAUTH_ACCESS_TOKEN: "access-2", OAUTH_REFRESH_TOKEN: "refresh-1", OAUTH_EXPIRES_AT: "2026-09-27T00:00:00.000Z" });
  // An hour left: nothing to do.
  const idle = stripe();
  expect(await refreshConnections(store, [repo], T0, { fetcher: idle.fetcher, home: dir })).toEqual({ refreshed: 0, problems: [] });
  expect(idle.seen).toHaveLength(0);
  // Revoked: said once, then left alone for five minutes.
  const late = new Date(T0.getTime() + 55 * 60_000);
  const revoked = (async () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 })) as typeof fetch;
  expect(await refreshConnections(store, [repo], late, { fetcher: revoked, home: dir })).toEqual({ refreshed: 0, problems: ["stripe: its sign-in ran out; connect it again on the Tools page"] });
  expect(await refreshConnections(store, [repo], new Date(late.getTime() + 60_000), { fetcher: revoked, home: dir })).toEqual({ refreshed: 0, problems: [] });
  expect((await refreshConnections(store, [repo], new Date(late.getTime() + 6 * 60_000), { fetcher: revoked, home: dir })).problems).toHaveLength(1);
});

test("a stand-in takes a service's place only at a loopback address", () => {
  expect(oneClickServices({ STANDING_ORDERS_TEST_CONNECT: "stripe|Stripe|http://127.0.0.1:5123/mcp" }).find(one => one.id === "stripe")?.url).toBe("http://127.0.0.1:5123/mcp");
  expect(oneClickServices({ STANDING_ORDERS_TEST_CONNECT: "stripe|Stripe|http://evil.example/mcp" }).find(one => one.id === "stripe")?.url).toBe("https://mcp.stripe.com/");
  expect(oneClickServices({ STANDING_ORDERS_TEST_CONNECT: "stripe|Stripe|https://127.0.0.1/mcp" }).find(one => one.id === "stripe")?.url).toBe("https://mcp.stripe.com/");
});

/**
 * Registration answers as recorded (no live calls): the dry check before a
 * service is listed. Every listed service must have one that accepts; one
 * that refuses (Figma: 403 for any app it hasn't approved) can't be listed.
 */
const REGISTRATION: Readonly<Record<string, number>> = {
  ...Object.fromEntries(ONE_CLICK.map(one => [one.id, 201])),
  figma: 403,
};

/** A service's sign-in replayed at a stand-in address on this computer: discovery, then its recorded registration answer. */
function replayed(id: string) {
  const origin = "http://127.0.0.1:5123", reply = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === `${origin}/mcp` && init?.method === "POST") return reply(401, {}, { "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` });
    if (url === `${origin}/.well-known/oauth-protected-resource`) return reply(200, { resource: `${origin}/mcp`, authorization_servers: [origin] });
    if (url === `${origin}/.well-known/oauth-authorization-server`) return reply(200, { authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, registration_endpoint: `${origin}/register` });
    if (url === `${origin}/register`) return REGISTRATION[id]! < 300 ? reply(REGISTRATION[id]!, { client_id: `${id}-client` }) : new Response("Forbidden", { status: REGISTRATION[id]! });
    return reply(404, {});
  }) as typeof fetch;
}

test("a one-click service is listed only when its recorded registration accepts Toolroll; a refusal says so plainly, with the alternative", async () => {
  for (const service of ONE_CLICK) expect(REGISTRATION[service.id], `${service.id} has no recorded registration answer`).toBe(201);
  for (const [id, status] of Object.entries(REGISTRATION)) if (status >= 400) expect(ONE_CLICK.map(one => one.id)).not.toContain(id);
  for (const id of Object.keys(REGISTRATION)) {
    vi.stubEnv("STANDING_ORDERS_TEST_CONNECT", `${id}|${ONE_CLICK.find(one => one.id === id)?.label ?? "Figma"}|http://127.0.0.1:5123/mcp`);
    try {
      const started = await startConnect({ service: id, repo, by: "alex", origin: "http://127.0.0.1:4180" }, replayed(id), T0.getTime());
      if (id === "figma") expect(started).toEqual({ ok: false, said: "Figma doesn't let other apps sign in this way yet. Connect Figma (desktop app) instead." });
      else expect(started, id).toMatchObject({ ok: true, visit: { clientId: `${id}-client` } });
    } finally {
      vi.unstubAllEnvs();
    }
  }
  // 401 reads the same; a service with no alternative just says it.
  vi.stubEnv("STANDING_ORDERS_TEST_CONNECT", "zapier|Zapier|http://127.0.0.1:5123/mcp");
  try {
    const refusing = (async (input: string | URL | Request, init?: RequestInit) => String(input).endsWith("/register") ? new Response("", { status: 401 }) : replayed("zapier")(input, init)) as typeof fetch;
    expect(await startConnect({ service: "zapier", repo, by: "alex", origin: "http://127.0.0.1:4180" }, refusing, T0.getTime())).toEqual({ ok: false, said: "Zapier doesn't let other apps sign in this way yet." });
  } finally {
    vi.unstubAllEnvs();
  }
});

test("a sign-in on another origin is found through the server's resource metadata (Mobbin's Supabase auth)", async () => {
  const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const asked: string[] = [];
  const auth = "https://abcd.supabase.co/auth/v1";
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    asked.push(url);
    if (url === "https://api.mobbin.com/mcp" && init?.method === "POST") return reply(401, {}, { "www-authenticate": 'Bearer resource_metadata="https://api.mobbin.com/.well-known/oauth-protected-resource/mcp"' });
    if (url === "https://api.mobbin.com/.well-known/oauth-protected-resource/mcp") return reply(200, { resource: "https://api.mobbin.com/mcp", authorization_servers: [auth], scopes_supported: ["openid", "email"] });
    if (url === "https://abcd.supabase.co/.well-known/oauth-authorization-server/auth/v1") return reply(200, { issuer: auth, authorization_endpoint: `${auth}/oauth/authorize`, token_endpoint: `${auth}/oauth/token`,
      registration_endpoint: `${auth}/oauth/clients/register`, code_challenge_methods_supported: ["S256"] });
    return reply(404, {});
  }) as typeof fetch;
  expect(await discoverSignIn("https://api.mobbin.com/mcp", fetcher)).toEqual({ authorize: `${auth}/oauth/authorize`, token: `${auth}/oauth/token`, register: `${auth}/oauth/clients/register`,
    scopes: ["openid", "email"], resource: "https://api.mobbin.com/mcp", revoke: null });
  expect(asked.some(one => one.startsWith("https://api.mobbin.com/.well-known/oauth-authorization-server"))).toBe(false);
  // An auth server that only answers OpenID's form under its own path is found too.
  const oidc = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === "https://abcd.supabase.co/.well-known/oauth-authorization-server/auth/v1") return reply(404, {});
    if (url === `${auth}/.well-known/openid-configuration`) return reply(200, { authorization_endpoint: `${auth}/oauth/authorize`, token_endpoint: `${auth}/oauth/token`, registration_endpoint: `${auth}/oauth/clients/register` });
    return fetcher(input, init);
  }) as typeof fetch;
  expect((await discoverSignIn("https://api.mobbin.com/mcp", oidc))?.register).toBe(`${auth}/oauth/clients/register`);
  // Connect sends the person to that other origin, for Mobbin's resource.
  const started = await startConnect({ service: "mobbin", repo, by: "alex", origin: "http://127.0.0.1:4180" }, (async (input: string | URL | Request, init?: RequestInit) =>
    String(input) === `${auth}/oauth/clients/register` ? reply(201, { client_id: "mobbin-client" }) : fetcher(input, init)) as typeof fetch, T0.getTime());
  if (!started.ok) throw new Error(started.said);
  expect(new URL(started.go).origin).toBe("https://abcd.supabase.co");
  expect(started.visit).toMatchObject({ clientId: "mobbin-client", token: `${auth}/oauth/token`, resource: "https://api.mobbin.com/mcp" });
});

test("research gets only the read-only actions of services signed in, and nothing of the rest", () => {
  const connect = (id: string, tools: string[]) => {
    expect(addToolTo(store, repo, connectedSpec(id)!, "connected by signing in", "alex", T0, { home: dir })).toMatchObject({ ok: true });
    store.recordProjectToolTest(repo, id, JSON.stringify({ at: T0.toISOString(), ok: true, tools, problem: null }));
  };
  expect(researchToolsOf(projectToolsOf(store, repo))).toEqual({ services: [], allowed: [], reads: {}, local: [] });
  connect("mobbin", ["search_screens", "search_flows", "save_to_collection", "searchApps", "search_and_save_screens"]);
  // Figma's desktop app: added with no key, read-only by what its last test listed.
  const { label: _figma, ...figma } = catalogTool("figma-desktop")!;
  addToolTo(store, repo, figma, "Figma (desktop app), connected on this computer", "alex", T0, { home: dir });
  store.recordProjectToolTest(repo, "figma-desktop", JSON.stringify({ at: T0.toISOString(), ok: true, problem: null,
    tools: ["get_code", "get_image", "get_variable_defs", "get_metadata", "get_screenshot", "get_code_connect_map", "create_design_system_rules", "add_code_connect_map", "generate_figma_design"] }));
  connect("posthog", ["query-run", "insights-get-all", "insight-get", "insight-create-from-query", "insight-update", "insight-delete", "event-definitions-list", "feature-flag-get-all", "create-feature-flag", "switch-project"]);
  connect("betterstack", ["uptime_list_monitors", "uptime_get_incident", "uptime_acknowledge_incident", "uptime_resolve_incident", "uptime_create_monitor", "uptime_pause_monitor", "telemetry_query"]);
  // Stripe is connected too, but names no reads: research never gets it.
  connect("stripe", ["list_customers", "create_refund"]);
  const { label: _label, ...sentry } = catalogTool("sentry")!;
  addToolTo(store, repo, sentry, "the common tools list", "alex", T0, { home: dir });
  const research = researchToolsOf(projectToolsOf(store, repo));
  expect(research.services.map(one => one.id)).toEqual(["mobbin", "posthog", "betterstack", "figma-desktop"]);
  expect(research.allowed).toEqual([
    "mcp__mobbin__search_screens", "mcp__mobbin__search_flows", "mcp__mobbin__searchApps",
    "mcp__posthog__query-run", "mcp__posthog__insights-get-all", "mcp__posthog__insight-get", "mcp__posthog__event-definitions-list",
    "mcp__betterstack__uptime_list_monitors", "mcp__betterstack__uptime_get_incident",
    "mcp__figma-desktop__get_code", "mcp__figma-desktop__get_image", "mcp__figma-desktop__get_variable_defs", "mcp__figma-desktop__get_metadata", "mcp__figma-desktop__get_screenshot", "mcp__figma-desktop__get_code_connect_map",
  ]);
  expect(research.reads).toEqual({
    mobbin: ["search_screens", "search_flows", "searchApps"],
    posthog: ["query-run", "insights-get-all", "insight-get", "event-definitions-list"],
    betterstack: ["uptime_list_monitors", "uptime_get_incident"],
    "figma-desktop": ["get_code", "get_image", "get_variable_defs", "get_metadata", "get_screenshot", "get_code_connect_map"],
  });
  // Its one loopback address is the only one research reaches directly, past its proxy.
  expect(research.local).toEqual(["127.0.0.1:3845"]);
  expect(scoutProxyEnv("http://127.0.0.1:7000", "http://127.0.0.1:7001/mcp", research.local)).toMatchObject({ NO_PROXY: "127.0.0.1:7001,127.0.0.1:3845", no_proxy: "127.0.0.1:7001,127.0.0.1:3845" });
  expect(scoutProxyEnv("http://127.0.0.1:7000")).not.toHaveProperty("NO_PROXY");
  // Left out of this run (not launched), a service gives nothing.
  expect(researchToolsOf(projectToolsOf(store, repo), new Set(["figma-desktop"])).allowed.every(one => one.startsWith("mcp__figma-desktop__"))).toBe(true);
  expect(researchToolsOf(projectToolsOf(store, repo), new Set(["mobbin"])).local).toEqual([]);
  // A failed test lists nothing to read.
  store.recordProjectToolTest(repo, "mobbin", JSON.stringify({ at: T0.toISOString(), ok: false, tools: [], problem: "signed out" }));
  expect(researchToolsOf(projectToolsOf(store, repo)).services.map(one => one.id)).not.toContain("mobbin");
  // A tool named figma-desktop at another address isn't the desktop app: research reads nothing of it.
  removeToolFrom(store, repo, "figma-desktop", "alex", T0, dir);
  addToolTo(store, repo, { ...figma, url: "http://127.0.0.1:9999/mcp" }, "added by hand", "alex", T0, { home: dir });
  store.recordProjectToolTest(repo, "figma-desktop", JSON.stringify({ at: T0.toISOString(), ok: true, tools: ["get_code"], problem: null }));
  expect(researchToolsOf(projectToolsOf(store, repo)).services.map(one => one.id)).not.toContain("figma-desktop");
});

test("read-only is an allow-list of reading verbs: any word nobody listed withholds the action", () => {
  const frames = ["frame", "image", "file"];
  for (const action of ["get_frame", "listFiles", "search-images", "find_frame_by_id", "read_file", "query_frames", "describe_image", "fetch_file", "view_frame", "export_image", "frames-export-images"]) {
    expect(readsOnly(action, frames), action).toBe(true);
  }
  for (const action of ["frame", "export_frame", "get_frame_and_rename", "sync_frames", "run_file", "get_frame_comments", "frame_get_then_post", "get frame", ""]) {
    expect(readsOnly(action, frames), action).toBe(false);
  }
  // A reading verb inside another action's name never makes it a read.
  expect(readsOnly("insight-create-from-query", ["insight"])).toBe(false);
});

test("a research launch gets only connected services' read-only actions: Codex enables just those per server, and the rest are left out", async () => {
  const ids = ["mobbin", "posthog", "stripe"];
  for (const id of ids) {
    expect(addToolTo(store, repo, connectedSpec(id)!, "connected by signing in", "alex", T0, { home: dir })).toMatchObject({ ok: true });
    setToolSecrets(repo, id, { OAUTH_ACCESS_TOKEN: "access" }, dir);
  }
  let recorded = "";
  const runs = {
    projectTools: (one: string) => store.projectTools(one), orgPolicy: () => store.orgPolicy(),
    getRun: () => ({ taskRef: 1 }), refById: () => ({ repo, externalId: "research" }), getScope: () => null, toolSealFor: () => null,
    recordRunTools: (_run: number, json: string) => { recorded = json; },
  } as unknown as Parameters<typeof prepareRunTools>[0];
  const readOnly = { mobbin: ["search_screens", "search_flows"], posthog: [] };
  const launched = await prepareRunTools(runs, 7, "codex", { home: dir, now: T0, containment: FENCED, readOnly });
  try {
    const argv = launched.argv.join(" ");
    expect(argv).toContain('mcp_servers.mobbin.enabled_tools=["search_screens","search_flows"]');
    expect(argv).not.toContain("mcp_servers.posthog.");
    expect(argv).not.toContain("mcp_servers.stripe.");
    expect(JSON.parse(recorded)).toMatchObject({ tools: [{ name: "mobbin" }], skipped: [
      { name: "posthog", reason: "research reads only connected services' read-only actions" },
      { name: "stripe", reason: "research reads only connected services' read-only actions" },
    ] });
  } finally {
    launched.cleanup();
  }
  // Nothing readable: no project server at all.
  const none = await prepareRunTools(runs, 7, "codex", { home: dir, now: T0, containment: FENCED, readOnly: {} });
  expect(none.argv.join(" ")).not.toContain("mcp_servers.");
  none.cleanup();
  // A build is not limited: every server, every action.
  const build = await prepareRunTools(runs, 7, "codex", { home: dir, now: T0, containment: FENCED });
  try {
    expect(ids.every(id => build.argv.join(" ").includes(`mcp_servers.${id}.command`))).toBe(true);
    expect(build.argv.join(" ")).not.toContain("enabled_tools");
  } finally {
    build.cleanup();
  }
});

test("the gallery's research tools read only: Sentry, Cloudflare, Vercel, Intercom and Linear keep their reads and withhold every write", () => {
  // Action names as each service's MCP server lists them.
  const services: Record<string, { reads: string[]; writes: string[] }> = {
    sentry: { reads: ["find_organizations", "find_projects", "find_issues", "get_issue_details", "search_events", "search_issues", "get_trace_details", "find_releases", "get_event_attachment"],
      writes: ["update_issue", "create_project", "create_team", "create_dsn", "update_project", "analyze_issue_with_seer", "find_dsns"] },
    cloudflare: { reads: ["accounts_list", "workers_list", "workers_get_worker", "query_worker_observability", "search"],
      writes: ["execute", "set_active_account", "workers_get_worker_code_and_deploy", "kv_namespace_create", "d1_database_query"] },
    vercel: { reads: ["list_teams", "list_projects", "get_project", "list_deployments", "get_deployment", "get_deployment_build_logs", "search_vercel_documentation"],
      writes: ["deploy_to_vercel", "get_access_to_vercel_url", "web_fetch_vercel_url", "buy_domain", "check_domain_availability_and_price"] },
    intercom: { reads: ["search", "fetch", "search_conversations", "get_conversation", "search_contacts", "get_contact"],
      writes: ["reply_to_conversation", "close_conversation", "create_contact", "update_contact", "assign_conversation"] },
    linear: { reads: ["list_issues", "get_issue", "list_comments", "list_teams", "list_issue_statuses", "get_user", "list_cycles", "list_projects"],
      writes: ["create_comment", "create_issue", "update_issue", "create_project", "update_project", "create_issue_label"] },
  };
  for (const [id, { reads, writes }] of Object.entries(services)) {
    const subjects = ONE_CLICK.find(one => one.id === id)!.reads!;
    for (const action of reads) expect(readsOnly(action, subjects), `${id} ${action}`).toBe(true);
    for (const action of writes) expect(readsOnly(action, subjects), `${id} ${action}`).toBe(false);
    expect(addToolTo(store, repo, connectedSpec(id)!, "connected by signing in", "alex", T0, { home: dir })).toMatchObject({ ok: true });
    store.recordProjectToolTest(repo, id, JSON.stringify({ at: T0.toISOString(), ok: true, tools: [...reads, ...writes], problem: null }));
  }
  // A research launch gets exactly the reads, by server.
  expect(researchToolsOf(projectToolsOf(store, repo)).reads).toEqual(Object.fromEntries(Object.entries(services).map(([id, one]) => [id, one.reads])));
});

test("a sign-in asks for every scope the server lists, so a server that needs one late in its list (PostHog's user:read) accepts the token", async () => {
  const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const listed = [...Array.from({ length: 139 }, (_, at) => `area${at}:read`), "user:read", ...Array.from({ length: 15 }, (_, at) => `late${at}:write`)];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === "https://mcp.posthog.test/mcp" && init?.method === "POST") return reply(401, {}, { "www-authenticate": 'Bearer resource_metadata="https://mcp.posthog.test/.well-known/oauth-protected-resource/mcp"' });
    if (url === "https://mcp.posthog.test/.well-known/oauth-protected-resource/mcp") return reply(200, { resource: "https://mcp.posthog.test/mcp", authorization_servers: ["https://oauth.posthog.test"], scopes_supported: [...listed, "bad scope", "x\"y"] });
    if (url === "https://oauth.posthog.test/.well-known/oauth-authorization-server") return reply(200, { authorization_endpoint: "https://oauth.posthog.test/authorize", token_endpoint: "https://oauth.posthog.test/token", registration_endpoint: "https://oauth.posthog.test/register", code_challenge_methods_supported: ["S256"] });
    return reply(404, {});
  }) as typeof fetch;
  const found = await discoverSignIn("https://mcp.posthog.test/mcp", fetcher);
  expect(found?.scopes).toHaveLength(155);
  expect(found?.scopes).toContain("user:read");
  expect(found?.scopes).not.toContain("bad scope");
  expect(found!.scopes.join(" ").length).toBeLessThanOrEqual(6_000);
});

test("PostHog's sign-in names no scope, so PostHog applies its own MCP preset instead of a 75-group permission grid", async () => {
  const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === "https://mcp.posthog.com/mcp" && init?.method === "POST") return reply(401, {}, { "www-authenticate": 'Bearer resource_metadata="https://mcp.posthog.com/.well-known/oauth-protected-resource/mcp"' });
    if (url === "https://mcp.posthog.com/.well-known/oauth-protected-resource/mcp") return reply(200, { resource: "https://mcp.posthog.com/mcp", authorization_servers: ["https://oauth.posthog.com"], scopes_supported: ["openid", "user:read", "insight:read"] });
    if (url === "https://oauth.posthog.com/.well-known/oauth-authorization-server") return reply(200, { authorization_endpoint: "https://oauth.posthog.com/authorize", token_endpoint: "https://oauth.posthog.com/token", registration_endpoint: "https://oauth.posthog.com/register", code_challenge_methods_supported: ["S256"] });
    if (url === "https://oauth.posthog.com/register") return reply(201, { client_id: "posthog-client" });
    return reply(404, {});
  }) as typeof fetch;
  const started = await startConnect({ service: "posthog", repo, by: "alex", origin: "http://127.0.0.1:4180" }, fetcher, T0.getTime());
  expect(started.ok).toBe(true);
  if (!started.ok) return;
  const go = new URL(started.go);
  expect(go.searchParams.has("scope")).toBe(false);
  expect(go.searchParams.get("resource")).toBe("https://mcp.posthog.com/mcp");
});

/** PostHog's sign-in as its servers answer it (Oct 2026: 224 scopes, reads and writes), with the token answer given. */
function posthog(tokens: () => Record<string, unknown> = () => ({ access_token: "ph-access-1", refresh_token: "ph-refresh-1", expires_in: 3600 })) {
  const seen: { url: string; body: string }[] = [];
  const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input), body = init?.body instanceof URLSearchParams ? init.body.toString() : typeof init?.body === "string" ? init.body : "";
    seen.push({ url, body });
    if (url === "https://mcp.posthog.com/mcp" && init?.method === "POST") return reply(401, {}, { "www-authenticate": 'Bearer resource_metadata="https://mcp.posthog.com/.well-known/oauth-protected-resource/mcp"' });
    if (url === "https://mcp.posthog.com/.well-known/oauth-protected-resource/mcp") return reply(200, { resource: "https://mcp.posthog.com/mcp", authorization_servers: ["https://oauth.posthog.com"],
      scopes_supported: ["openid", "profile", "email", "introspection", "action:read", "action:write", "error_tracking:read", "error_tracking:write", "insight:read", "insight:write", "query:read", "user:read", "user:write"] });
    if (url === "https://oauth.posthog.com/.well-known/oauth-authorization-server") return reply(200, { authorization_endpoint: "https://oauth.posthog.com/oauth/authorize/", token_endpoint: "https://oauth.posthog.com/oauth/token/", registration_endpoint: "https://oauth.posthog.com/oauth/register/", code_challenge_methods_supported: ["S256"] });
    if (url === "https://oauth.posthog.com/oauth/register/") return reply(201, { client_id: "posthog-client" });
    if (url === "https://oauth.posthog.com/oauth/token/") return reply(200, tokens());
    return reply(404, {});
  }) as typeof fetch;
  return { fetcher, seen };
}
const WRITE_REASON = "PostHog is connected with write access, so research runs can't use it; reconnect read-only";
const UNKNOWN_REASON = "PostHog didn't say what access it granted, so research runs can't use it; reconnect read-only";

test("a granted scope is read-only only by an allow-list: reads and identity, nothing else, and never unknown", () => {
  expect(scopeList("user:read  openid insight:read user:read")).toEqual(["insight:read", "openid", "user:read"]);
  for (const bad of [undefined, null, "", "   ", 7, 'insight:read bad"scope']) expect(scopeList(bad)).toBeNull();
  expect(readOnlyGrant(["openid", "profile", "email", "user:read", "error_tracking:read"])).toBe(true);
  // What PostHog grants a read-only reconnect: the reads asked for, plus `introspection`, which it adds to every token.
  expect(readOnlyGrant(["openid", "profile", "email", "introspection", "user:read", "query:read"])).toBe(true);
  expect(readOnlyGrant(["introspection", "query:read", "insight:write"])).toBe(false);
  for (const grant of [null, [], ["*"], ["insight:read", "insight:write"], ["Insight:READ"], ["read"], ["insight:read:all"]]) expect(readOnlyGrant(grant), JSON.stringify(grant)).toBe(false);
});

test("PostHog's exec reaches research only with a read-only grant; a write or unknown grant is skipped with a plain reason on the run and its Tools entry", async () => {
  expect(addToolTo(store, repo, connectedSpec("posthog")!, "connected by signing in", "alex", T0, { home: dir })).toMatchObject({ ok: true });
  store.recordProjectToolTest(repo, "posthog", JSON.stringify({ at: T0.toISOString(), ok: true, tools: ["exec"], problem: null }));
  const research = () => researchToolsOf(projectToolsOf(store, repo), null, tool => grantOf(repo, tool, dir));
  const grant = (scope: string) => setToolSecrets(repo, "posthog", { OAUTH_ACCESS_TOKEN: "ph-secret-token", OAUTH_GRANTED_SCOPE: scope }, dir);
  const runs = {
    projectTools: (one: string) => store.projectTools(one), orgPolicy: () => store.orgPolicy(),
    getRun: () => ({ taskRef: 1 }), refById: () => ({ repo, externalId: "research" }), getScope: () => null, toolSealFor: () => null,
    recordRunTools: (_run: number, json: string) => { recorded = json; },
  } as unknown as Parameters<typeof prepareRunTools>[0];
  let recorded = "";

  grant("openid profile email user:read query:read error_tracking:read");
  expect(research()).toEqual({ services: [{ id: "posthog", label: "PostHog" }], allowed: ["mcp__posthog__exec"], reads: { posthog: ["exec"] }, local: [] });
  expect(connectionsOf(store, repo, dir).find(one => one.id === "posthog")).toEqual({ id: "posthog", label: "PostHog", about: "Product analytics, funnels and events.", state: "connected" });
  const allowed = await prepareRunTools(runs, 7, "codex", { home: dir, now: T0, containment: FENCED, readOnly: research().reads });
  try {
    expect(allowed.argv.join(" ")).toContain('mcp_servers.posthog.enabled_tools=["exec"]');
    expect(JSON.parse(recorded)).toEqual({ provider: "codex", tools: [{ name: "posthog", digest: expect.any(String) }], skipped: [] });
    // Its token stays in the run's broker, never argv, the record or the launch file; the saved grant isn't there either.
    expect(allowed.argv.join(" ")).not.toContain("ph-secret-token");
    expect(recorded).not.toContain("ph-secret-token");
    const file = allowed.argv.find(one => one.startsWith("mcp_servers.posthog.args="))!;
    const launchFile = readFileSync(JSON.parse(file.slice("mcp_servers.posthog.args=".length))[1], "utf8");
    expect(launchFile).not.toContain("OAUTH_GRANTED_SCOPE");
    expect(launchFile).not.toContain("ph-secret-token");
  } finally {
    allowed.cleanup();
  }

  grant("user:read insight:read insight:write");
  expect(research()).toEqual({ services: [], allowed: [], reads: {}, local: [], withheld: { posthog: WRITE_REASON } });
  expect(connectionsOf(store, repo, dir).find(one => one.id === "posthog")?.research).toBe("PostHog is connected with write access, so research runs can't use it.");
  const { reads, withheld } = research();
  const skipped = await prepareRunTools(runs, 7, "claude", { home: dir, now: T0, containment: FENCED, readOnly: reads, withheld: withheld! });
  skipped.cleanup();
  expect(JSON.parse(recorded)).toEqual({ provider: "claude", tools: [], skipped: [{ name: "posthog", reason: WRITE_REASON }] });

  // Anything outside the allow-list (a wildcard) is no safer than a write; introspection alone grants no reads.
  for (const scope of ["*", "introspection"]) { grant(scope); expect(research().withheld).toEqual({ posthog: WRITE_REASON }); }
  // PostHog adds introspection to every token, asked for or not: with reads only, research may use it.
  grant("openid profile email introspection user:read query:read");
  expect(research()).toMatchObject({ reads: { posthog: ["exec"] } });
  expect(research().withheld).toBeUndefined();
  // A connection from before grants were saved, or one whose grant was never said: withheld, saying so.
  setToolSecrets(repo, "posthog", { OAUTH_GRANTED_SCOPE: "" }, dir);
  expect(research()).toEqual({ services: [], allowed: [], reads: {}, local: [], withheld: { posthog: UNKNOWN_REASON } });
  expect(researchToolsOf(projectToolsOf(store, repo)).withheld).toEqual({ posthog: UNKNOWN_REASON });
  expect(connectionsOf(store, repo, dir).find(one => one.id === "posthog")?.research).toBe("PostHog didn't say what access it granted, so research runs can't use it.");

  // A builder launch is unchanged whatever the grant: the whole server, no allow-list, nothing skipped.
  grant("insight:read insight:write");
  const build = await prepareRunTools(runs, 7, "codex", { home: dir, now: T0, containment: FENCED });
  try {
    expect(build.argv.join(" ")).toContain("mcp_servers.posthog.command");
    expect(build.argv.join(" ")).not.toContain("enabled_tools");
    expect(JSON.parse(recorded)).toMatchObject({ tools: [{ name: "posthog" }], skipped: [] });
  } finally {
    build.cleanup();
  }
});

test("other services are unchanged by grants: names that only read, whatever is saved beside their tokens", () => {
  const connect = (id: string, tools: string[]) => {
    expect(addToolTo(store, repo, connectedSpec(id)!, "connected by signing in", "alex", T0, { home: dir })).toMatchObject({ ok: true });
    store.recordProjectToolTest(repo, id, JSON.stringify({ at: T0.toISOString(), ok: true, tools, problem: null }));
    setToolSecrets(repo, id, { OAUTH_ACCESS_TOKEN: "access", OAUTH_GRANTED_SCOPE: "issues:write" }, dir);
  };
  connect("linear", ["list_issues", "get_issue", "create_issue", "exec"]);
  connect("mobbin", ["search_screens", "save_to_collection"]);
  connect("stripe", ["list_customers", "create_refund"]);
  const expected = { services: [{ id: "linear", label: "Linear" }, { id: "mobbin", label: "Mobbin" }], allowed: ["mcp__linear__list_issues", "mcp__linear__get_issue", "mcp__mobbin__search_screens"],
    reads: { linear: ["list_issues", "get_issue"], mobbin: ["search_screens"] }, local: [] };
  expect(researchToolsOf(projectToolsOf(store, repo), null, tool => grantOf(repo, tool, dir))).toEqual(expected);
  expect(researchToolsOf(projectToolsOf(store, repo), null, () => ["openid", "user:read"])).toEqual(expected);
  expect(connectionsOf(store, repo, dir).filter(one => one.research !== undefined)).toEqual([]);
});

test("Reconnect read-only asks PostHog for its listed reads and identity only; the usual Connect still asks for nothing", async () => {
  const { fetcher } = posthog();
  const read = await startConnect({ service: "posthog", repo, by: "alex", origin: "http://127.0.0.1:4180", readOnly: true }, fetcher, T0.getTime());
  if (!read.ok) throw new Error(read.said);
  const asked = "openid profile email action:read error_tracking:read insight:read query:read user:read";
  expect(new URL(read.go).searchParams.get("scope")).toBe(asked);
  expect(read.visit.scope).toBe(asked);
  const usual = await startConnect({ service: "posthog", repo, by: "alex", origin: "http://127.0.0.1:4180" }, fetcher, T0.getTime());
  if (!usual.ok) throw new Error(usual.said);
  expect(new URL(usual.go).searchParams.has("scope")).toBe(false);
  expect(usual.visit.scope).toBeNull();
  // A service that can't name research actions has no read-only sign-in: asked for one, it signs in as usual.
  const { fetcher: stripeFetch } = stripe();
  const plain = await startConnect({ service: "stripe", repo, by: "alex", origin: "http://127.0.0.1:4180", readOnly: true }, stripeFetch, T0.getTime());
  expect(plain.ok && new URL(plain.go).searchParams.has("scope")).toBe(false);
});

test("the grant is saved from the token answer (or the scope asked for, when it says none), replaced on each sign-in, and kept through a refresh that doesn't say", async () => {
  let answer: Record<string, unknown> = { access_token: "ph-access-1", refresh_token: "ph-refresh-1", expires_in: 60, scope: "user:read insight:write insight:read" };
  const { fetcher, seen } = posthog(() => answer);
  const visit = async (readOnly: boolean) => { const started = await startConnect({ service: "posthog", repo, by: "alex", origin: "http://127.0.0.1:4180", readOnly }, fetcher, T0.getTime()); if (!started.ok) throw new Error(started.said); return started.visit; };
  // The usual Connect: PostHog says what it granted, writes included.
  expect(await finishConnect(store, await visit(false), "code-1", T0, { fetcher, home: dir, test: false })).toMatchObject({ ok: true });
  expect(grantOf(repo, "posthog", dir)).toEqual(["insight:read", "insight:write", "user:read"]);
  // The tool's spec (and so its approval seal and what a build launches with) is unchanged by the grant.
  expect(projectToolsOf(store, repo)[0]!.spec).toEqual(connectedSpec("posthog"));
  // Reconnect read-only, answered without `scope`: the grant is what was asked for.
  answer = { access_token: "ph-access-2", refresh_token: "ph-refresh-2", expires_in: 60 };
  expect(await finishConnect(store, await visit(true), "code-2", T0, { fetcher, home: dir, test: false })).toMatchObject({ ok: true });
  expect(grantOf(repo, "posthog", dir)).toEqual(["action:read", "email", "error_tracking:read", "insight:read", "openid", "profile", "query:read", "user:read"]);
  expect(readToolSecrets(repo, "posthog", dir)["OAUTH_ACCESS_TOKEN"]).toBe("ph-access-2");
  // A refresh that doesn't say keeps it; one that narrows it says so.
  answer = { access_token: "ph-access-3", refresh_token: "ph-refresh-3", expires_in: 3600 };
  expect(await refreshConnections(store, [repo], T0, { fetcher, home: dir })).toEqual({ refreshed: 1, problems: [] });
  expect(grantOf(repo, "posthog", dir)).toContain("error_tracking:read");
  setToolSecrets(repo, "posthog", { OAUTH_EXPIRES_AT: T0.toISOString() }, dir);
  answer = { access_token: "ph-access-4", expires_in: 3600, scope: "user:read" };
  expect(await refreshConnections(store, [repo], new Date(T0.getTime() + 6 * 60_000), { fetcher, home: dir })).toEqual({ refreshed: 1, problems: [] });
  expect(grantOf(repo, "posthog", dir)).toEqual(["user:read"]);
  // The usual Connect again, answered without `scope`: nothing proves what it granted, so the read-only grant isn't kept.
  answer = { access_token: "ph-access-5", expires_in: 3600 };
  expect(await finishConnect(store, await visit(false), "code-5", T0, { fetcher, home: dir, test: false })).toMatchObject({ ok: true });
  expect(grantOf(repo, "posthog", dir)).toBeNull();
  // Tokens went only to PostHog's token address, in the request body.
  expect(seen.filter(one => one.body.includes("ph-refresh")).every(one => one.url === "https://oauth.posthog.com/oauth/token/")).toBe(true);
});

test("a build's MCP servers are exactly its project's named, sealed tools: none is an explicit empty list, and Codex carries nothing of the operator's config", async () => {
  let recorded = "";
  let seal: { name: string; digest: string }[] | null = null;
  const runs = {
    projectTools: (one: string) => store.projectTools(one), orgPolicy: () => store.orgPolicy(),
    getRun: () => ({ taskRef: 1 }), refById: () => ({ repo, externalId: "named-tools" }), getScope: () => ({ approvedDigest: "d1" }), toolSealFor: () => seal,
    recordRunTools: (_run: number, json: string) => { recorded = json; },
  } as unknown as Parameters<typeof prepareRunTools>[0];
  // No opt-in: Claude gets its strict list, written out empty; Codex names no server.
  const none = await prepareRunTools(runs, 11, "claude", { home: dir, now: T0, containment: FENCED });
  try {
    expect(none.argv).toEqual(["--mcp-config", expect.stringMatching(/mcp\.json$/)]);
    expect(JSON.parse(readFileSync(none.argv[1]!, "utf8"))).toEqual({ mcpServers: {} });
  } finally { none.cleanup(); }
  const noneCodex = await prepareRunTools(runs, 11, "codex", { home: dir, now: T0, containment: FENCED });
  expect(noneCodex.argv).toEqual([]);
  noneCodex.cleanup();

  // Two named tools; the task's approval sealed only one of them.
  const token = ["sk", "test", "4f".repeat(12)].join("_");
  const spec = (name: string) => ({ name, transport: "stdio" as const, command: "node", args: [`${name}.mjs`], url: null, secrets: [{ name: "NOTES_TOKEN", optional: false }], bearer: null, headerSecrets: {}, about: `the ${name} server` });
  for (const name of ["notes", "later"]) {
    expect(addToolTo(store, repo, spec(name), "custom", "alex", T0, { home: dir })).toMatchObject({ ok: true });
    setToolSecrets(repo, name, { NOTES_TOKEN: token }, dir);
  }
  seal = projectToolsOf(store, repo).filter(one => one.name === "notes").map(one => ({ name: one.name, digest: one.digest }));
  const claude = await prepareRunTools(runs, 12, "claude", { home: dir, now: T0, containment: FENCED });
  try {
    expect(claude.argv.filter(one => one === "--mcp-config")).toHaveLength(1);
    const file = claude.argv[claude.argv.indexOf("--mcp-config") + 1]!;
    expect(Object.keys(JSON.parse(readFileSync(file, "utf8")).mcpServers)).toEqual(["notes"]);
    // The value reaches neither the argv nor the file: the file names the run's broker and its token (tool-broker.ts).
    expect(claude.argv.join(" ")).not.toContain(token);
    expect(readFileSync(file, "utf8")).not.toContain(token);
    expect(JSON.parse(readFileSync(file, "utf8")).mcpServers.notes).toEqual({ type: "http", url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/notes$/), headers: { Authorization: expect.stringMatching(/^Bearer [\w-]{43}$/) } });
    expect(JSON.parse(recorded)).toMatchObject({ provider: "claude", tools: [{ name: "notes" }], skipped: [{ name: "later", reason: expect.stringContaining("after this task was approved") }] });
  } finally { claude.cleanup(); }

  // Codex in its own profile (no OS fence: off a Mac) can't hide a server's environment; inside the macOS sandbox it
  // takes Claude's rule (secretToolRefusal's table).
  const codex = await prepareRunTools(runs, 13, "codex", { home: dir, now: T0, containment: { platform: "darwin", fence: "codex-profile" } });
  try {
    const argv = codex.argv.join(" ");
    expect(codex.argv).toEqual([]);
    expect(JSON.parse(recorded)).toMatchObject({ provider: "codex", tools: [], skipped: [
      { name: "later", reason: expect.stringContaining("after this task was approved") },
      { name: "notes", reason: "This tool needs a Claude build to protect its sign-in details." },
    ] });
    expect(argv).not.toContain("mcp_servers.later.");
    expect(argv).not.toContain(token);
    // The operator's config.toml is ignored by the provider's own flags; nothing of it is carried here.
    for (const carried of ["model=", "model_reasoning_effort", "personality", "service_tier"]) expect(argv).not.toContain(carried);
  } finally { codex.cleanup(); }
});

test("a local tool with secrets starts only for a build behind the macOS sandbox (Claude, Codex, OpenRouter); every other launch leaves it out, saying why", () => {
  const unsandboxed = "This agent runs without the macOS sandbox here, so it could read this tool's sign-in details. Toolroll didn't start it.";
  const linux = "Toolroll doesn't start tools with sign-in details on Linux: a build there could read them from the running tool.";
  const codex = "This tool needs a Claude build to protect its sign-in details.";
  expect(secretToolRefusal("claude", FENCED)).toBeNull();
  for (const fence of ["claude-rules", "none", "codex-profile", "linux-bubblewrap"] as const) expect(secretToolRefusal("claude", { platform: "darwin", fence })).toBe(unsandboxed);
  // Linux refuses outright, whatever fence it reports: hidepid hides nothing from the same user.
  for (const fence of ["linux-bubblewrap", "claude-rules", "none", "macos-sandbox"] as const) expect(secretToolRefusal("claude", { platform: "linux", fence })).toBe(linux);
  expect(secretToolRefusal("claude", { platform: "win32", fence: "macos-sandbox" })).toBe(unsandboxed);
  // Codex and OpenRouter take Claude's rule inside the macOS sandbox; in Codex's own profile they never start one.
  for (const provider of ["codex", "openrouter"] as const) {
    expect(secretToolRefusal(provider, FENCED)).toBeNull();
    for (const fence of ["codex-profile", "none"] as const) expect(secretToolRefusal(provider, { platform: "darwin", fence })).toBe(codex);
    expect(secretToolRefusal(provider, { platform: "linux", fence: "codex-profile" })).toBe(codex);
  }
});

test("a Linux build keeps its web and secret-free tools; only the local one with secrets is left out, and it never starts", async () => {
  let recorded = "";
  const runs = {
    projectTools: (one: string) => store.projectTools(one), orgPolicy: () => store.orgPolicy(),
    getRun: () => ({ taskRef: 1 }), refById: () => ({ repo, externalId: "linux-tools" }), getScope: () => null, toolSealFor: () => null,
    recordRunTools: (_run: number, json: string) => { recorded = json; },
  } as unknown as Parameters<typeof prepareRunTools>[0];
  const marker = ["linux", "stdio", "marker", "9d".repeat(12)].join("-");
  const log = join(dir, "started.log");
  const stdio = (name: string, secrets: { name: string; optional: boolean }[]) => ({ name, transport: "stdio" as const, command: "/bin/sh", args: ["-c", `echo ${name} >> ${log}`], url: null, secrets, bearer: null, headerSecrets: {}, about: name });
  expect(addToolTo(store, repo, stdio("vault", [{ name: "VAULT_TOKEN", optional: false }]), "custom", "alex", T0, { home: dir })).toMatchObject({ ok: true });
  expect(addToolTo(store, repo, stdio("browser", []), "custom", "alex", T0, { home: dir })).toMatchObject({ ok: true });
  expect(addToolTo(store, repo, { name: "issues", transport: "http", command: null, args: [], url: "https://issues.example.test/mcp", secrets: [{ name: "ISSUES_TOKEN", optional: false }], bearer: "ISSUES_TOKEN", headerSecrets: {}, about: "Issues" }, "custom", "alex", T0, { home: dir })).toMatchObject({ ok: true });
  setToolSecrets(repo, "vault", { VAULT_TOKEN: marker }, dir);
  setToolSecrets(repo, "issues", { ISSUES_TOKEN: ["issues", "4b".repeat(12)].join("-") }, dir);
  const launched = await prepareRunTools(runs, 21, "claude", { home: dir, now: T0, containment: { platform: "linux", fence: "linux-bubblewrap" } });
  try {
    const file = launched.argv[launched.argv.indexOf("--mcp-config") + 1]!;
    expect(Object.keys(JSON.parse(readFileSync(file, "utf8")).mcpServers).sort()).toEqual(["browser", "issues"]);
    expect(readFileSync(file, "utf8")).not.toContain(marker);
    expect(launched.serverPids?.() ?? []).toEqual([]);
    expect(existsSync(log)).toBe(false);
    expect(JSON.parse(recorded)).toMatchObject({ provider: "claude", skipped: [{ name: "vault", reason: "Toolroll doesn't start tools with sign-in details on Linux: a build there could read them from the running tool." }] });
    expect(JSON.parse(recorded).tools.map((one: { name: string }) => one.name).sort()).toEqual(["browser", "issues"]);
  } finally { launched.cleanup(); }
});

/** A sign-in service that takes the request and never answers, ignoring every abort (the hang seen 2026-12-06). */
const neverAnswers = (() => new Promise<Response>(() => undefined)) as unknown as typeof fetch;

test("a renewal that never settles holds no build: the run starts without that tool, and the next renewal is not stuck behind it", async () => {
  expect(addToolTo(store, repo, connectedSpec("mobbin")!, "connected by signing in", "alex", T0, { home: dir })).toMatchObject({ ok: true });
  setToolSecrets(repo, "mobbin", { OAUTH_ACCESS_TOKEN: "access", OAUTH_REFRESH_TOKEN: "refresh", OAUTH_CLIENT_ID: "client", OAUTH_TOKEN_URL: "https://api.mobbin.com/oauth/token" }, dir);
  let recorded = "";
  const runs = {
    projectTools: (one: string) => store.projectTools(one), orgPolicy: () => store.orgPolicy(),
    getRun: () => ({ taskRef: 1 }), refById: () => ({ repo, externalId: "build" }), getScope: () => null, toolSealFor: () => null,
    recordRunTools: (_run: number, json: string) => { recorded = json; },
  } as unknown as Parameters<typeof prepareRunTools>[0];
  const started = Date.now();
  // Eight builds at once behind one hung renewal: every one starts, each without the tool, within its wait.
  const launches = await Promise.all(Array.from({ length: 8 }, (_, run) =>
    prepareRunTools(runs, run + 1, "claude", { home: dir, now: T0, containment: FENCED, fetcher: neverAnswers, signInWaitMs: 150 })));
  try {
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(JSON.parse(recorded)).toMatchObject({ skipped: [{ name: "mobbin", reason: "its sign-in didn't renew in time, so this run started without it" }] });
  } finally { for (const one of launches) one.cleanup(); }
  // The line moved on: a later renewal with a service that answers is not queued behind the hung one forever.
  const answers = (async () => new Response(JSON.stringify({ access_token: "access-2", expires_in: 3600 }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
  // Builds that stopped waiting gave their places up, so a healthy renewal is not queued behind seven hung ones.
  const later = await prepareRunTools(runs, 9, "claude", { home: dir, now: T0, containment: FENCED, fetcher: answers, signInWaitMs: 1_000 });
  later.cleanup();
  expect(JSON.parse(recorded).tools).toEqual(expect.arrayContaining([expect.objectContaining({ name: "mobbin" })]));
}, 60_000);

test("an answer that arrives after its deadline saves nothing over the sign-in, and its token is revoked at once", async () => {
  expect(addToolTo(store, repo, connectedSpec("mobbin")!, "connected by signing in", "alex", T0, { home: dir })).toMatchObject({ ok: true });
  setToolSecrets(repo, "mobbin", { OAUTH_ACCESS_TOKEN: "access", OAUTH_REFRESH_TOKEN: "refresh-0", OAUTH_CLIENT_ID: "client", OAUTH_TOKEN_URL: "https://api.mobbin.com/oauth/token", OAUTH_REVOKE_URL: "https://api.mobbin.com/oauth/revoke" }, dir);
  const revoked: string[] = [];
  const slow = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith("/revoke")) { revoked.push(new URLSearchParams(String(init?.body ?? "")).get("token") ?? ""); return new Response("{}", { status: 200 }); }
    // A server that ignores the abort: it answers only once the turn's deadline has aborted the request.
    const signal = init?.signal;
    if (signal && !signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    return new Response(JSON.stringify({ access_token: "late-access", refresh_token: "refresh-late", expires_in: 3600 }), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  let recorded = "";
  const runs = {
    projectTools: (one: string) => store.projectTools(one), orgPolicy: () => store.orgPolicy(),
    getRun: () => ({ taskRef: 1 }), refById: () => ({ repo, externalId: "build" }), getScope: () => null, toolSealFor: () => null,
    recordRunTools: (_run: number, json: string) => { recorded = json; },
  } as unknown as Parameters<typeof prepareRunTools>[0];
  const launch = await prepareRunTools(runs, 1, "claude", { home: dir, now: T0, containment: FENCED, fetcher: slow, signInWaitMs: 100 });
  launch.cleanup();
  expect(JSON.parse(recorded)).toMatchObject({ skipped: [{ name: "mobbin", reason: "its sign-in didn't renew in time, so this run started without it" }] });
  await vi.waitFor(() => { if (revoked.length === 0) throw new Error("not revoked yet"); }, { timeout: 3_000, interval: 20 });
  expect(revoked).toEqual(["late-access"]);
  // The answer came after the turn's deadline, when the lock was no longer its own: the saved sign-in is untouched.
  expect(readToolSecrets(repo, "mobbin", dir).OAUTH_REFRESH_TOKEN).toBe("refresh-0");
});

test("the worker's renewal answered after its deadline saves nothing and revokes that access token at the sign-in's revoke address", async () => {
  expect(addToolTo(store, repo, connectedSpec("mobbin")!, "connected by signing in", "alex", T0, { home: dir })).toMatchObject({ ok: true });
  setToolSecrets(repo, "mobbin", { OAUTH_ACCESS_TOKEN: "access", OAUTH_REFRESH_TOKEN: "refresh-0", OAUTH_CLIENT_ID: "client", OAUTH_EXPIRES_AT: T0.toISOString(),
    OAUTH_TOKEN_URL: "https://api.mobbin.com/oauth/token", OAUTH_REVOKE_URL: "https://api.mobbin.com/oauth/revoke" }, dir);
  const revoked: { url: string; form: Record<string, string> }[] = [];
  const slow = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith("/revoke")) { revoked.push({ url: String(input), form: Object.fromEntries(new URLSearchParams(String(init?.body ?? ""))) }); return new Response("{}", { status: 200 }); }
    // A server that ignores the abort: it answers only once the turn's deadline has aborted the request.
    const signal = init?.signal;
    if (signal && !signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    return new Response(JSON.stringify({ access_token: "late-access", refresh_token: "refresh-late", expires_in: 3600 }), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  expect(await refreshConnections(store, [repo], T0, { fetcher: slow, home: dir, signInWaitMs: 100 })).toEqual({ refreshed: 0, problems: ["mobbin: its sign-in didn't renew in time; it is tried again on a later pass"] });
  await vi.waitFor(() => { if (revoked.length === 0) throw new Error("not revoked yet"); }, { timeout: 3_000, interval: 20 });
  expect(revoked).toEqual([{ url: "https://api.mobbin.com/oauth/revoke", form: { token: "late-access", token_type_hint: "access_token", client_id: "client" } }]);
  expect(readToolSecrets(repo, "mobbin", dir)).toMatchObject({ OAUTH_ACCESS_TOKEN: "access", OAUTH_REFRESH_TOKEN: "refresh-0" });
});

test("a reconnection during a slow renewal waits for it and is what's saved: a renewal of the earlier sign-in never lands over it", async () => {
  const first = stripe(() => ({ access_token: "access-1", refresh_token: "refresh-1", expires_in: 300 }));
  const visit = async (fetcher: typeof fetch) => { const started = await startConnect({ service: "stripe", repo, by: "alex", origin: "http://127.0.0.1:4180" }, fetcher, T0.getTime()); if (!started.ok) throw new Error(started.said); return started.visit; };
  await finishConnect(store, await visit(first.fetcher), "code-1", T0, { fetcher: first.fetcher, home: dir, test: false });
  // The worker's renewal reaches a token endpoint that holds its answer until released.
  let release!: () => void, asked!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; }), renewalAsked = new Promise<void>(resolve => { asked = resolve; });
  const slow = (async () => { asked(); await held; return new Response(JSON.stringify({ access_token: "access-renewed", refresh_token: "refresh-renewed", expires_in: 3600 }), { status: 200, headers: { "content-type": "application/json" } }); }) as unknown as typeof fetch;
  const renewing = refreshConnections(store, [repo], T0, { fetcher: slow, home: dir });
  await renewalAsked;
  // Connected again meanwhile, with another grant.
  const again = stripe(() => ({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600, scope: "accounts:read" }));
  let settled = false;
  const connecting = finishConnect(store, await visit(again.fetcher), "code-2", T0, { fetcher: again.fetcher, home: dir, test: false }).finally(() => { settled = true; });
  await vi.waitFor(() => { if (!again.seen.some(one => one.url.endsWith("/oauth2/token"))) throw new Error("code not traded yet"); }, { timeout: 3_000, interval: 5 });
  await new Promise(resolve => setTimeout(resolve, 100)); // guard: bound a reconnection not held behind the renewal saves within a few ticks
  // The code is traded at once; the save waits for the renewal in flight.
  expect(settled).toBe(false);
  expect(readToolSecrets(repo, "stripe", dir).OAUTH_ACCESS_TOKEN).toBe("access-1");
  release();
  expect(await renewing).toEqual({ refreshed: 1, problems: [] });
  expect(await connecting).toEqual({ ok: true, said: "Stripe is signed in for shop. Not checked yet." });
  expect(readToolSecrets(repo, "stripe", dir)).toMatchObject({ OAUTH_ACCESS_TOKEN: "access-2", OAUTH_REFRESH_TOKEN: "refresh-2", OAUTH_GRANTED_SCOPE: "accounts:read", OAUTH_EXPIRES_AT: "2026-09-27T00:00:00.000Z" });
  // A renewal's save that outlives its turn is made only over the refresh token it spent: after the reconnection, nothing.
  expect(await setToolSecretsAsync(repo, "stripe", { OAUTH_ACCESS_TOKEN: "access-stale", OAUTH_REFRESH_TOKEN: "refresh-stale" }, dir, { expectRefresh: "refresh-1" })).toBe("superseded");
  expect(readToolSecrets(repo, "stripe", dir)).toMatchObject({ OAUTH_ACCESS_TOKEN: "access-2", OAUTH_REFRESH_TOKEN: "refresh-2" });
});
