/**
 * Onboarding (docs/design/onboarding.md): the one-time sign-in link, the
 * wrong-host page, this computer's tailnet name, the lead on by default with
 * the signed-in agent, Chat asking again on its own while none is, and
 * Settings → Lead. Real console, stubbed sign-in checks: no model, no network.
 */
import { execFileSync } from "node:child_process";
import { sizingOn } from "../test/sizing-on.js";
import { serverRequest } from "../test/server-request.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ExecResult } from "./exec.js";
import { htmlString } from "./html.js";
import { addApprover, hashPassword } from "./scope.js";
import { createDecisionServer, redactedPath, SIGN_IN_LINK_MS, wrongHostPage, type DecisionServer } from "./serve.js";
import { enrollOwnerPassword, initLocalMode, openStore, setLocalModeOff, type Store } from "./store.js";
import { setOwnerMode } from "./owner-mode.js";
import { LEAD_BY_DEFAULT_FACT } from "./server/chat-projection.js";
import { updateProjectRegistry } from "./repos.js";
import { nativePage } from "../test/native-page.js";

const answer = (stdout: string, code = 0): ExecResult => ({ code, stdout, stderr: "", timedOut: false, notFound: false });
const notInstalled: ExecResult = { code: -1, stdout: "", stderr: "", timedOut: false, notFound: true };
/** Who is signed in on this pretend computer: "claude", "codex", or nobody. */
let signedIn: "claude" | "codex" | null = null;
/** How many sign-in checks ran: a page or engine read never starts one. */
let probes = 0;
const probe = async (file: string): Promise<ExecResult> => {
  probes++;
  if (file === "claude") return signedIn === "claude" ? answer(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" })) : notInstalled;
  if (file === "codex") return signedIn === "codex" ? answer("Logged in using ChatGPT\n") : notInstalled;
  return notInstalled;
};

let dir: string, store: Store, server: DecisionServer, base: string, port: number, password: string;

function createConsole(extra: Partial<Parameters<typeof createDecisionServer>[0]>) {
  server = createDecisionServer({ store, evidenceRoot: join(dir, "evidence"), repo: join(dir, "shop"), configDir: dir, connectionHome: join(dir, "home"),
    connectionProbe: probe as never, firstTaskRunner: async () => answer("", 1), chatEnv: {}, platform: "darwin", ...extra });
}
async function start(extra: Partial<Parameters<typeof createDecisionServer>[0]> = {}) {
  createConsole(extra);
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  port = typeof address === "object" && address !== null ? address.port : 0;
  base = `http://127.0.0.1:${port}`;
}

beforeEach(() => {
  signedIn = null;
  probes = 0;
  dir = mkdtempSync(join(tmpdir(), "toolroll-onboarding-"));
  mkdirSync(join(dir, "shop")); mkdirSync(join(dir, "home")); mkdirSync(join(dir, "evidence"));
  writeFileSync(join(dir, "shop", "README.md"), "# Shop\n");
  execFileSync("git", ["init", "-q"], { cwd: join(dir, "shop") });
  store = openStore(":memory:");
  const added = addApprover(store, "alex", new Date());
  if (!added.ok) throw new Error("no approver");
  password = added.token;
});
afterEach(async () => {
  vi.useRealTimers();
  await new Promise<void>(done => server.close(() => done()));
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A raw request, so the Host header and the peer are exactly what's given (fetch corrects a spoofed Host). */
function raw(path: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, headers: { Host: `127.0.0.1:${port}`, ...headers } }, response => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", chunk => { body += chunk; });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}
const cookieOf = (headers: Record<string, string | string[] | undefined>) => String([headers["set-cookie"] ?? ""].flat()[0]).split(";")[0]!;
async function signIn(): Promise<string> {
  const response = await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ name: "alex", token: password }), redirect: "manual" });
  return (response.headers.get("set-cookie") ?? "").split(";")[0]!;
}
const workspace = async (cookie: string, path = "/chat") => (await fetch(`${base}${path}${path.includes("?") ? "&" : "?"}format=workspace`, { headers: { cookie } })).json() as Promise<import("./browser-workspace.js").BrowserWorkspace>;
const until = async (what: () => boolean, tries = 100) => { for (let i = 0; i < tries && !what(); i++) await new Promise(done => setTimeout(done, 20)); };

test("the one-time sign-in link: this computer only, once, for ten minutes, and never in the ledger", async () => {
  await start({ allowedHosts: ["pi.local:4180"] });
  const link = server.mintSignInLink("alex")!;
  expect(link).toMatch(/^\/login\/once\/[A-Za-z0-9_-]{43}$/);
  expect(server.mintSignInLink("nobody")).toBeNull();

  const first = await raw(link);
  expect(first.status).toBe(303);
  expect(first.headers.location).toBe("/chat");
  const chat = await fetch(`${base}/chat`, { headers: { cookie: cookieOf(first.headers) }, redirect: "manual" });
  expect(chat.status).toBe(200);
  // Single use.
  const again = await raw(link);
  expect(again.status).toBe(410);
  expect(again.headers["set-cookie"]).toBeUndefined();
  expect(again.body).toContain("That sign-in link has been used or has expired.");

  // Not from another device: a forwarded request, or one that names another address, is refused (and spends the link).
  const forwarded = server.mintSignInLink("alex")!;
  expect((await raw(forwarded, { "X-Forwarded-For": "100.64.0.7" })).status).toBe(403);
  expect((await raw(forwarded)).status).toBe(410);
  const elsewhere = server.mintSignInLink("alex")!;
  const named = await raw(elsewhere, { Host: "pi.local:4180" });
  expect(named.status).toBe(403);
  expect(named.body).toContain("works only in a browser on the computer running Toolroll");

  // Ten minutes.
  const late = server.mintSignInLink("alex")!;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + SIGN_IN_LINK_MS + 1000);
  expect((await raw(late)).status).toBe(410);
  vi.useRealTimers();

  // The ledger notes the sign-in, never the link.
  const ledger = JSON.stringify(store.handle.prepare("SELECT * FROM action_ledger").all());
  expect(ledger).toContain("one-time link");
  for (const one of [link, forwarded, elsewhere, late]) expect(ledger).not.toContain(one.slice("/login/once/".length));
  expect(redactedPath(link)).toBe("/login/once/…");
});

test("local mode's one-time link (easy-start C4): a local-owner session only, bound to local mode and the owner as they are when it is spent", async () => {
  // A laptop install: the owner has no password; local mode is on at generation 1.
  store.close();
  store = openStore(join(dir, "laptop.db"), { createdBy: "laptop" });
  expect(initLocalMode(store, { owner: "alex", fenceAvailable: true, now: new Date() }).ok).toBe(true);
  await start();
  // No full link for an account with no password; the local link names no account.
  expect(server.mintSignInLink("alex")).toBeNull();
  const link = server.mintLocalLink()!;
  expect(link).toMatch(/^\/login\/once\/[A-Za-z0-9_-]{43}$/);
  const first = await raw(link);
  expect(first.status).toBe(303);
  const cookie = cookieOf(first.headers);
  expect(store.webSessions("alex")).toMatchObject([{ authority: "local-owner", localGeneration: 1, keyEpoch: null, keyHash: null }]);
  expect((await fetch(`${base}/chat`, { headers: { cookie }, redirect: "manual" })).status).toBe(200);
  expect((await raw(link)).status).toBe(410);
  expect(JSON.stringify(store.handle.prepare("SELECT * FROM action_ledger").all())).toContain("local link");
  // Until the local owner's allowlist lands (wave 1b), its session changes nothing through the console's one POST gate.
  const csrf = (await workspace(cookie)).csrf;
  expect(csrf).not.toBe("");
  const posted = await fetch(`${base}/lead/check`, { method: "POST", headers: { cookie, origin: base, accept: "application/json" }, body: new URLSearchParams({ csrf }) });
  expect(posted.status).toBe(403);
  expect(await posted.text()).toContain("Set a password to do this.");
  expect(store.getChatConfig()).toBeNull();

  // The owner's account moved (a password was set) between minting and spending: the link is dead, and so is the session.
  const stale = server.mintLocalLink()!;
  expect(enrollOwnerPassword(store, "alex", hashPassword("pw"), 1, new Date()).ok).toBe(true);
  expect((await raw(stale)).status).toBe(410);
  expect((await fetch(`${base}/chat`, { headers: { cookie }, redirect: "manual" })).status).toBe(303);

  // Local mode turned off (or moved on): a link minted before is refused, a local session made before is dropped at
  // its next request, and no new local link is minted.
  const before = server.mintLocalLink()!;
  const kept = cookieOf((await raw(server.mintLocalLink()!)).headers);
  expect((await fetch(`${base}/chat`, { headers: { cookie: kept }, redirect: "manual" })).status).toBe(200);
  store.handle.prepare("UPDATE local_mode SET generation = generation + 1").run();
  expect((await raw(before)).status).toBe(410);
  expect((await fetch(`${base}/chat`, { headers: { cookie: kept }, redirect: "manual" })).status).toBe(303);
  expect(setLocalModeOff(store, { name: "alex", authority: "full" }, new Date()).ok).toBe(true);
  expect(server.mintLocalLink()).toBeNull();
  // Every start has its own key epoch (C2), minted by the server unless the start gives it one.
  expect(server.keyEpoch).toMatch(/^[0-9a-f]{32}$/);
});

test("a wrong host explains itself: the address opened, where it answers, and the exact command", async () => {
  await start({ upConsole: true, allowedHosts: ["pi.local:4180"] });
  const refused = await raw("/chat", { Host: "studio.lan:8080" });
  expect(refused.status).toBe(421);
  expect(refused.headers["content-type"]).toContain("text/html");
  expect(refused.body).toContain("Toolroll isn't set up for this address");
  expect(refused.body).toContain(`You opened it at <code>studio.lan:8080</code>. It answers at <code>127.0.0.1:${port}</code>`);
  expect(refused.body).toContain(`toolroll up --port ${port} --allow-host pi.local:4180,studio.lan:8080`);
  expect(refused.body).not.toContain("<script");
  // A name that isn't a host gets no command, and nothing it sent comes back.
  const odd = await raw("/", { Host: "<b>x</b>" });
  expect(odd.status).toBe(421);
  expect(odd.body).not.toContain("<b>x</b>");
  expect(odd.body).not.toContain("--allow-host");
  expect(htmlString(wrongHostPage({ opened: "a.b:1", served: "127.0.0.1:4180", command: "toolroll up --allow-host a.b:1" }))).toContain("<pre><code>toolroll up --allow-host a.b:1</code></pre>");
});

test("localhost, 127.0.0.1 and this computer's own tailnet name on the served port are allowed without asking", async () => {
  await start({ tailnetNames: async () => ["mac.tail1234.ts.net", "mac"] });
  await until(() => false);
  for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `mac.tail1234.ts.net:${port}`, `mac:${port}`]) {
    expect((await raw("/login", { Host: host })).status, host).toBe(200);
  }
  for (const host of ["mac.tail1234.ts.net:1", `other.tail1234.ts.net:${port}`, "mac.tail1234.ts.net"]) {
    expect((await raw("/login", { Host: host })).status, host).toBe(421);
  }
});

test("with Claude Code signed in, the lead is on by default, says so in one line, and nothing was typed", async () => {
  signedIn = "claude";
  await start({ leadByDefault: true });
  await until(() => store.getChatConfig() !== null);
  expect(store.getChatConfig()).toMatchObject({ provider: "claude-subscription", model: "default", dailyTurns: 0, weeklyCeilingMicrousd: 0, updatedBy: "toolroll" });
  const cookie = cookieOf((await raw(server.mintSignInLink("alex")!)).headers);
  // The link lands on Chat, which opens ready to talk: no password, no form; the first message starts it.
  expect((await fetch(`${base}/chat`, { headers: { cookie } })).status).toBe(200);
  const shown = await workspace(cookie);
  expect(shown.conversation).not.toBeNull();
  expect(shown.firstRun?.lead).toEqual({ words: "Chat uses your Claude Code sign-in", href: "/settings/lead" });
  expect(shown.firstRun?.intro).toBe("Ask for a change. You approve a short plan; an agent builds it on its own branch; it comes back Ready with the result and its check status.");
  expect(shown.firstRun?.suggestions).toHaveLength(3);
  expect(shown.firstRun?.recheck).toBeNull();
});

test("with only Codex signed in, Codex runs the lead", async () => {
  signedIn = "codex";
  await start({ leadByDefault: true });
  await until(() => store.getChatConfig() !== null);
  expect(store.getChatConfig()?.provider).toBe("codex-subscription");
});

test("with no agent signed in, Chat shows the install-and-sign-in command for this computer and asks again on its own", async () => {
  await start({ leadByDefault: true });
  const cookie = await signIn();
  await workspace(cookie); // the first look starts this computer's check
  await new Promise(done => setTimeout(done, 100));
  const shown = await workspace(cookie);
  expect(shown.conversation).toBeNull();
  const agent = shown.firstRun!.steps.find(one => one.key === "agent")!;
  expect(agent.done).toBe(false);
  expect(agent.action).toEqual({ kind: "command", command: "npm install -g @anthropic-ai/claude-code && claude auth login" });
  expect(shown.firstRun!.recheck).toBe("/lead/check");
  // The page may ask: its policy lets it reach this server.
  const chatRes = await fetch(`${base}/chat`, { headers: { cookie } });
  expect(chatRes.headers.get("content-security-policy")).toContain("connect-src 'self'");
  // No jargon form on Chat any more.
  const chatHtml = await chatRes.text();
  expect(chatHtml).not.toContain('action="/chat/config"');
  expect(chatHtml).not.toContain("Weekly ceiling");

  expect(await (await fetch(`${base}/lead/status`, { headers: { cookie } })).json()).toMatchObject({ lead: "off", agent: false });
  // The person runs the command. Reading the status only reads (docs/plans/get-side-effects.md): nothing is asked and
  // the lead stays off, however often a prefetch or a preview reads it.
  signedIn = "claude";
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 4100);
  expect(await (await fetch(`${base}/lead/status`, { headers: { cookie } })).json()).toMatchObject({ lead: "off", agent: false });
  expect(store.getChatConfig()).toBeNull();
  // The page's own check (a POST with its form token) finds it, and the lead turns on.
  expect((await fetch(`${base}/lead/check`, { method: "POST", headers: { cookie, origin: base, accept: "application/json" }, body: new URLSearchParams({}) })).status).toBe(403);
  const csrf = shown.csrf;
  expect(await (await fetch(`${base}/lead/check`, { method: "POST", headers: { cookie, origin: base, accept: "application/json" }, body: new URLSearchParams({ csrf }) })).json()).toMatchObject({ lead: "on", agent: true });
  expect(store.getChatConfig()?.provider).toBe("claude-subscription");
  expect((await fetch(`${base}/lead/status`, { redirect: "manual" })).status).toBe(303);
}, 15_000);

test("Settings → Lead: one line, the full form under Advanced, and a lead turned off stays off", async () => {
  signedIn = "claude";
  await start({ leadByDefault: true });
  await until(() => store.getChatConfig() !== null);
  const cookie = await signIn();
  const page = await (await fetch(`${base}/settings/lead`, { headers: { cookie } })).text();
  expect(page).toContain("The membership provider runs without repository tools");
  expect(page).toContain('action="/chat/config"');
  expect(page).toContain('name="weekly-usd"');
  expect(page).toContain('name="key"');
  const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(page)![1]!;
  const off = await fetch(`${base}/chat/config`, { method: "POST", headers: { cookie, origin: base }, redirect: "manual",
    body: new URLSearchParams({ csrf, return: "/settings/lead", off: "1", token: password }) });
  expect(off.headers.get("location")).toMatch(/^\/settings\/lead\?said=/);
  expect(store.getChatConfig()).toBeNull();
  // The next check is due 4 s on: move the clock, not the wall.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 4100);
  expect(await (await fetch(`${base}/lead/status`, { headers: { cookie } })).json()).toMatchObject({ lead: "off", agent: true });
  expect(store.getChatConfig()).toBeNull();
  // One tap turns it back on with the signed-in agent; no password, it spends no dollars.
  const again = await (await fetch(`${base}/settings/lead`, { headers: { cookie } })).text();
  expect(again).toContain("Use your Claude Code sign-in");
  const on = await fetch(`${base}/settings/lead/on`, { method: "POST", headers: { cookie, origin: base }, redirect: "manual", body: new URLSearchParams({ csrf }) });
  expect(on.headers.get("location")).toBe("/chat");
  expect(store.getChatConfig()?.provider).toBe("claude-subscription");
}, 15_000);

test("the welcome: Use this one turns on exactly the agent named, only when it is signed in, and comes back; the sample project is made and added", async () => {
  signedIn = "codex";
  const root = join(dir, "Projects");
  mkdirSync(root);
  // A project folder beside the one project: nothing filed yet, so the first run is open and the sample has somewhere to go.
  await start({ projectRoots: [root], registryPath: join(dir, "repos.json") });
  const cookie = await signIn();
  // A page never checks; the welcome's own check button would. Ask once, as the background check does.
  await fetch(`${base}/lead/check`, { method: "POST", headers: { cookie, origin: base, accept: "application/json" }, body: new URLSearchParams({ csrf: (await workspace(cookie)).csrf }) });
  const page = nativePage(await (await fetch(`${base}/welcome`, { headers: { cookie } })).text());
  expect([...page.matchAll(/data-step="([a-z]+)"/g)].map(one => one[1])).toEqual(["agent", "project", "task"]);
  const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(page)![1]!;
  store.setChatConfig({ provider: "claude-subscription", model: "default", dailyTurns: 50, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 }, "alex", new Date());
  const use = (agent: string) => fetch(`${base}/settings/lead/on`, { method: "POST", headers: { cookie, origin: base }, redirect: "manual", body: new URLSearchParams({ csrf, agent, return: "/welcome" }) });
  // Claude isn't signed in here: nothing changes, back to the welcome.
  expect((await use("claude")).headers.get("location")).toBe("/welcome");
  expect(store.getChatConfig()?.provider).toBe("claude-subscription");
  expect((await use("codex")).headers.get("location")).toBe("/welcome");
  expect(store.getChatConfig()?.provider).toBe("codex-subscription");
  // Gemini is a choice now (the branch's Gemini lead), but it isn't ready here: nothing changes.
  expect((await use("gemini")).status).toBe(303);
  expect(store.getChatConfig()?.provider).toBe("codex-subscription");
  expect((await use("nonsense")).status).toBe(400);
  store.setChatConfig({ provider: "claude-subscription", model: "default", dailyTurns: 7, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 }, "alex", new Date());
  const switchLead = (agent: string) => fetch(`${base}/settings/lead/on`, { method: "POST", headers: { cookie, origin: base }, redirect: "manual", body: new URLSearchParams({ csrf, agent, return: "/chat" }) });
  expect((await switchLead("claude")).headers.get("location")).toMatch(/^\/settings\/lead\?said=/);
  expect((await switchLead("codex")).headers.get("location")).toBe("/chat");
  expect(store.getChatConfig()).toMatchObject({ provider: "codex-subscription", model: "default", dailyTurns: 7 });
  // A full session's choice is as before: its models stay Settings → Models' step-up.
  expect(store.phaseConfig("installation", "build")).toBeNull();

  const sample = await fetch(`${base}/welcome/sample`, { method: "POST", headers: { cookie, origin: base }, redirect: "manual", body: new URLSearchParams({ csrf }) });
  expect(sample.headers.get("location")).toBe("/welcome");
  const added = realpathSync(join(root, "toolroll-sample"));
  expect(existsSync(join(added, ".git"))).toBe(true);
  // Added with its own fixed check, so its first result reads checked.
  expect(store.liveVerifyCommand(added)).toMatchObject({ command: "node --test", approvedBy: "toolroll" });
  // Cleared, then the sample added again (found, not made): the clear stays.
  store.clearVerifyCommand(added, "alex", new Date());
  await fetch(`${base}/welcome/sample`, { method: "POST", headers: { cookie, origin: base }, redirect: "manual", body: new URLSearchParams({ csrf }) });
  expect(store.liveVerifyCommand(added)).toBeNull();
  const after = await (await fetch(`${base}/welcome`, { headers: { cookie } })).text();
  expect(after).toContain("toolroll-sample");
  expect(after).toContain("Round prices to whole cents");
}, 20_000);

test("an up console decides the sample on the registry's projects folders as they are now; a flag-only serve keeps its own", async () => {
  const root = join(dir, "Projects");
  mkdirSync(root);
  const registry = join(dir, "repos.json");
  const listed = () => JSON.parse(readFileSync(registry, "utf8")) as { repos: string[]; roots: string[] };
  // An `up` console: it serves the registry's admitted set, and started with this projects folder in the registry.
  await updateProjectRegistry(registry, () => ({ repos: [], roots: [realpathSync(root)] }));
  await start({ projectRoots: [root], registryPath: registry, admittedRepos: () => [] });
  const cookie = await signIn();
  const { csrf } = await workspace(cookie);
  const post = () => fetch(`${base}/welcome/sample`, { method: "POST", headers: { cookie, origin: base }, redirect: "manual", body: new URLSearchParams({ csrf }) });
  // The projects folder taken out of the registry while the console runs: the sample is no longer added there.
  await updateProjectRegistry(registry, current => ({ ...current, roots: [] }));
  expect((await post()).headers.get("location")).toBe("/welcome?sample=no-root#welcome-project");
  expect(listed().repos).toEqual([]);
  expect(store.listProjects().some(one => one.path.endsWith("toolroll-sample"))).toBe(false);
  expect(existsSync(join(root, "toolroll-sample"))).toBe(false);
  // Back in the registry: added.
  await updateProjectRegistry(registry, current => ({ ...current, roots: [realpathSync(root)] }));
  expect((await post()).headers.get("location")).toBe("/welcome");
  expect(listed().repos).toEqual([realpathSync(join(root, "toolroll-sample"))]);
  // (A flag-only `serve --project-root`, whose registry names no projects folder, is the test above: it adds the sample.)
}, 20_000);

test("a laptop install: choosing the agent starts its models on that agent's default preset, once, and never overwrites", async () => {
  store.close();
  store = openStore(join(dir, "laptop.db"), { createdBy: "laptop" });
  expect(initLocalMode(store, { owner: "alex", fenceAvailable: true, now: new Date() }).ok).toBe(true);
  // The first start chooses the agent signed in here (Codex), and its models with it.
  signedIn = "codex";
  await start({ leadByDefault: true });
  await until(() => store.getChatConfig() !== null && store.phaseConfig("installation", "build") !== null);
  expect(store.getChatConfig()?.provider).toBe("codex-subscription");
  expect(store.phaseConfig("installation", "build")).toMatchObject({ provider: "codex", model: "gpt-6-sol" });
  expect(store.phaseConfig("installation", "plan")).toMatchObject({ provider: "codex", model: "gpt-6.3-astra" });
  // The local owner's "Use this one" for Claude Code moves the lead, and leaves the models as they are.
  signedIn = "claude";
  const cookie = cookieOf((await raw(server.mintLocalLink()!)).headers);
  const csrf = (await workspace(cookie)).csrf;
  const use = (agent: string) => fetch(`${base}/settings/lead/on`, { method: "POST", headers: { cookie, origin: base }, redirect: "manual", body: new URLSearchParams({ csrf, agent, return: "/welcome" }) });
  expect((await use("claude")).headers.get("location")).toBe("/welcome");
  expect(store.getChatConfig()?.provider).toBe("claude-subscription");
  expect(store.phaseConfig("installation", "build")).toMatchObject({ provider: "codex", model: "gpt-6-sol" });
  // With nothing set, the same act fills Claude Code's Sized by job in the same write.
  store.handle.exec("DELETE FROM phase_config; DELETE FROM phase_tier_config;");
  expect((await use("claude")).headers.get("location")).toBe("/welcome");
  expect(store.phaseConfig("installation", "build")).toMatchObject({ provider: "claude", model: "claude-sonnet-5-6" });
  expect(store.phaseTierConfig("installation", "build", "light")).toMatchObject({ provider: "claude", model: "claude-haiku-5-5" });
  // In Secure mode, Settings → Models stays an operator's step-up: the local owner can't switch models there.
  setOwnerMode(store, "secure", "alex", new Date());
  const models = await fetch(`${base}/settings/models/apply`, { method: "POST", redirect: "manual", headers: { cookie, origin: base, accept: "application/json" }, body: new URLSearchParams({ csrf, switch: "claude-sonnet-5-5", to: "claude-opus-5-5" }) });
  expect(models.status).toBe(303);
  expect(decodeURIComponent(models.headers.get("location") ?? "")).toContain("Only an instance operator");
  expect(store.phaseConfig("installation", "build")).toMatchObject({ provider: "claude", model: "claude-sonnet-5-6" });
}, 20_000);

test("instant start: the first start finds the signed-in agent, files the first task to it, and every screen says so; a read starts no check", async () => {
  store.close();
  store = openStore(join(dir, "laptop.db"), { createdBy: "laptop" });
  expect(initLocalMode(store, { owner: "alex", fenceAvailable: true, now: new Date() }).ok).toBe(true);
  // Only Codex is signed in on this computer (Claude Code isn't installed): the first task goes to Codex.
  signedIn = "codex";
  await start({ leadByDefault: true });
  await until(() => store.phaseConfig("installation", "build") !== null);
  expect(store.phaseConfig("installation", "build")).toMatchObject({ provider: "codex" });
  const cookie = cookieOf((await raw(server.mintLocalLink()!)).headers);
  const read = async (path: string) => (await fetch(`${base}${path}`, { headers: { cookie, accept: "application/json" } }));
  const { agentsReadSchema } = await import("./contracts/engine-api.js");
  // The detection answers just after the first start's fill (the same check pass): wait for its answer, not a window.
  let agents = agentsReadSchema.parse(await (await read("/engine/agents")).json());
  for (let i = 0; i < 100 && agents.checkedAt === null; i++) {
    await new Promise(done => setTimeout(done, 20));
    agents = agentsReadSchema.parse(await (await read("/engine/agents")).json());
  }
  const checks = probes;
  expect(agents.firstTask).toEqual({ id: "codex", name: "Codex" });
  expect(agents.lines).toEqual(["Your first task goes to Codex."]);
  expect(agents.agents.find(one => one.id === "claude")?.state).toBe("not-installed");
  expect(agents.checkedAt).not.toBeNull();
  // The welcome says the same, in its own words.
  const welcome = await (await read("/welcome")).text();
  expect(welcome).toContain("Your first task goes to Codex.");
  // Reads only: no sign-in check ran for any of them (docs/plans/get-side-effects.md).
  await read("/engine/agents");
  await read("/welcome");
  expect(probes).toBe(checks);
}, 20_000);

test("a password install with nothing chosen: the first task goes to the agent found signed in, its models filled once and recorded", async () => {
  signedIn = "codex";
  await start({ leadByDefault: true });
  await until(() => store.phaseConfig("installation", "build") !== null);
  expect(store.phaseConfig("installation", "build")).toMatchObject({ provider: "codex", model: "gpt-6-sol", updatedBy: "toolroll" });
  const { FIRST_TASK_AGENT_FACT } = await import("./model-choices.js");
  expect(store.installationFact(FIRST_TASK_AGENT_FACT)).toBe("codex");
  const ledger = store.handle.prepare("SELECT detail FROM action_ledger WHERE actor = 'toolroll' AND detail LIKE '%found signed in on this computer%'").all();
  expect(ledger.length).toBeGreaterThan(0);
});

test("a password install whose models were chosen and then cleared: the sign-in check fills nothing", async () => {
  store.setPhaseConfig("installation", "build", "claude", "claude-sonnet-5-5", "alex", new Date());
  expect(store.clearPhaseConfig("installation", "build")).toBe(true);
  signedIn = "codex";
  await start({ leadByDefault: true });
  await until(() => store.getChatConfig() !== null);
  await new Promise(done => setTimeout(done, 200));
  for (const phase of ["plan", "build", "review"]) expect(store.phaseConfig("installation", phase), phase).toBeNull();
  const { FIRST_TASK_AGENT_FACT } = await import("./model-choices.js");
  expect(store.installationFact(FIRST_TASK_AGENT_FACT)).toBeNull();
});

test("a laptop install whose lead was already settled when no agent was signed in: the later sign-in fills its models from the background check, and the lead stays off", async () => {
  store.close();
  store = openStore(join(dir, "laptop.db"), { createdBy: "laptop" });
  expect(initLocalMode(store, { owner: "alex", fenceAvailable: true, now: new Date() }).ok).toBe(true);
  // A lead someone turned off before any coding agent was signed in here: the lead-by-default rule is spent.
  store.recordInstallationFact(LEAD_BY_DEFAULT_FACT, "claude-subscription", new Date());
  // The console's own background pass asks this computer's agents (a page read never does), here every 50 ms.
  await start({ leadByDefault: true, backgroundChecks: true, backgroundChecksMs: 50 });
  await new Promise(done => setTimeout(done, 300));
  expect(store.phaseConfig("installation", "plan")).toBeNull();
  // The person runs `claude auth login`: the next check sees it and fills the default models; the lead stays off.
  signedIn = "claude";
  // Past the sign-in check's own 30-second memory (move the clock, not the wall).
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 31_000);
  // Wait for the check itself, not a 2-second window: the console's first background pass also reads project learning
  // and Codex's tools in processes of their own, and no pass starts until it finishes — on a loaded runner that ran
  // past 2 s. The sign-in check after it is exactly one (Date stands still from here) and sees the sign-in.
  await until(() => store.phaseConfig("installation", "plan") !== null, 750);
  expect(store.phaseConfig("installation", "plan")).toMatchObject({ provider: "claude", model: "claude-opus-5-6", updatedBy: "toolroll" });
  expect(store.phaseConfig("installation", "build")).toMatchObject({ provider: "claude", model: "claude-sonnet-5-6" });
  expect(store.getChatConfig()).toBeNull();
}, 20_000);

test("models a person chose and then cleared stay cleared through the whole sign-in check: the lead turns on, the models don't come back", async () => {
  store.close();
  store = openStore(join(dir, "laptop.db"), { createdBy: "laptop" });
  expect(initLocalMode(store, { owner: "alex", fenceAvailable: true, now: new Date() }).ok).toBe(true);
  // Chosen in Settings → Models, then cleared, before any coding agent was signed in here.
  store.setPhaseConfig("installation", "build", "claude", "claude-sonnet-5-5", "alex", new Date());
  expect(store.clearPhaseConfig("installation", "build")).toBe(true);
  await start({ leadByDefault: true, backgroundChecks: true, backgroundChecksMs: 50 });
  await new Promise(done => setTimeout(done, 300));
  // The person signs in: the console's check turns the lead on by default (leadByDefault) and asks for models too.
  signedIn = "claude";
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 31_000);
  // As above: wait for the check, however long the first pass's own reads take.
  await until(() => store.getChatConfig() !== null, 750);
  await new Promise(done => setTimeout(done, 300));
  expect(store.getChatConfig()?.provider).toBe("claude-subscription");
  for (const phase of ["plan", "build", "review"]) expect(store.phaseConfig("installation", phase), phase).toBeNull();
  expect(store.handle.prepare("SELECT COUNT(*) n FROM phase_tier_config").get()?.["n"]).toBe(0);
}, 20_000);

describe("instant start on a busy computer: a sign-in check past its deadline", () => {
  /** What the console's status probe answers when its deadline ends the command (status-probe.ts runBoundedStatus). */
  const pastDeadline: ExecResult = { code: 124, stdout: "", stderr: "", timedOut: true, notFound: false };
  const claudeSignedIn = answer(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }));
  const later = (ms: number) => new Promise(done => setTimeout(done, ms));

  async function prepareLaptop() {
    store.close();
    store = openStore(join(dir, "laptop.db"), { createdBy: "laptop" });
    expect(initLocalMode(store, { owner: "alex", fenceAvailable: true, now: new Date() }).ok).toBe(true);
    const shop = join(dir, "shop");
    execFileSync("git", ["-C", shop, "-c", "user.email=q@example.com", "-c", "user.name=q", "add", "README.md"], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    execFileSync("git", ["-C", shop, "-c", "user.email=q@example.com", "-c", "user.name=q", "commit", "-qm", "readme"], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    const { installFilingSizer } = await import("./task-sizing.js");
    const dropSizer = installFilingSizer(async () => ({ size: "small", risky: false, reason: "one word" })); sizingOn(store);
    return { shop, dropSizer };
  }

  test("the first task, filed while the first check is still answering and that check runs out of time, still goes the fast road to the signed-in agent", async () => {
    const { shop, dropSizer } = await prepareLaptop();
    try {
      // Claude Code is signed in, but the first status command is ended at its deadline (a slow check), after a delay;
      // asked again, it answers. Codex isn't installed.
      // Hold the first answer until the filing request arrives, even on a cold console.
      const filing = Promise.withResolvers<void>();
      let claudeAsked = 0;
      const slow = async (file: string): Promise<ExecResult> => {
        if (file !== "claude") return notInstalled;
        claudeAsked++;
        if (claudeAsked === 1) await filing.promise;
        return claudeAsked === 1 ? pastDeadline : claudeSignedIn;
      };
      await start({ leadByDefault: true, connectionProbe: slow as never });
      // The local owner files a small task at once, while that first check is still answering.
      const cookie = cookieOf((await raw(server.mintLocalLink()!)).headers);
      const csrf = (await workspace(cookie)).csrf;
      expect(store.phaseConfig("installation", "build")).toBeNull();
      expect(claudeAsked).toBe(1);
      server.once("request", request => {
        expect([request.method, request.url]).toEqual(["POST", "/tasks/add"]);
        filing.resolve();
      });
      const filed = await fetch(`${base}/tasks/add`, { method: "POST", redirect: "manual", headers: { cookie, origin: base, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ csrf, title: "Fix the typo in the README", repo: realpathSync(shop) }).toString() });
      // The fast road: the exact terms and Build, not a filing for a plan.
      expect(filed.status).toBe(200);
      expect(await filed.text()).toContain("Build approves exactly these terms.");
      expect(claudeAsked).toBe(2);
      expect(store.phaseConfig("installation", "build")).toMatchObject({ provider: "claude" });
      expect(store.handle.prepare("SELECT COUNT(*) AS n FROM task WHERE id LIKE 'task-%'").get()?.["n"]).toBe(0);
    } finally { dropSizer(); }
  }, 20_000);

  const signedOut = answer('{"loggedIn":false}', 1);
  test.each([
    ["after startup times out the terminal gets Build terms", pastDeadline, null, claudeSignedIn, 1],
    ["two concurrent filings share one check after startup times out", pastDeadline, null, claudeSignedIn, 2],
    ["filings during startup's second try share the remaining wait", pastDeadline, 7_999, claudeSignedIn, 2],
    ["joining startup and retrying together cost at most eight seconds", pastDeadline, 8_000, claudeSignedIn, 1],
    ["a newer sign-in in Settings gives the terminal Build terms", pastDeadline, claudeSignedIn, claudeSignedIn, 1],
    ["a newer timeout in Settings still gets one check", pastDeadline, pastDeadline, claudeSignedIn, 1],
    ["a newer signed-out answer in Settings stands", pastDeadline, signedOut, null, 1],
    ["signed out at startup needs no extra check", signedOut, null, null, 1],
    ["a timeout at filing does not start another check", pastDeadline, null, pastDeadline, 1],
  ] as const)("%s", async (_, startup, between, atFiling, filings) => {
    const { shop, dropSizer } = await prepareLaptop();
    try {
      const second = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
      const checking = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      // A number is the time of the retry answer, measured from filing during startup's second try.
      const joining = typeof between === "number";
      const settings = joining ? null : between;
      let claudeAsked = 0, codexAsked = 0;
      createConsole({ leadByDefault: true, browserKey: true, connectionProbe: async file => {
        if (file === "codex") codexAsked++;
        if (file !== "claude") return notInstalled;
        if (++claudeAsked === 2 && joining) {
          second.resolve();
          await resume.promise;
        }
        if (claudeAsked <= 2) return startup;
        if (claudeAsked === 3 && settings) return settings;
        checking.resolve();
        if (joining || filings === 2) await release.promise;
        return atFiling ?? notInstalled;
      } });
      server.address = () => ({ address: "127.0.0.1", family: "IPv4", port: 4180 });
      const { agentsReadSchema, linkRedemptionSchema } = await import("./contracts/engine-api.js");
      // Settings needs a full session. The other cases use the passwordless workbench.
      if (settings) expect(enrollOwnerPassword(store, "alex", hashPassword("pw"), 1, new Date()).ok).toBe(true);
      const login = settings
        ? await serverRequest(server, "/login", { "content-type": "application/x-www-form-urlencoded", "x-toolroll-client": "terminal", accept: "application/json" },
          { method: "POST", body: new URLSearchParams({ name: "alex", token: "pw" }).toString() })
        : await serverRequest(server, "/login/once", { "content-type": "application/json", "x-toolroll-client": "terminal" },
          { method: "POST", body: JSON.stringify({ code: server.mintLocalLink()!.slice("/login/once/".length) }) });
      expect(login.status).toBe(200);
      const { cookie, csrf, key } = linkRedemptionSchema.parse(JSON.parse(login.body));
      const headers = { cookie: `${cookie.name}=${cookie.value}`, "x-toolroll-client": "terminal", "x-toolroll-key": key };
      const detection = async () => agentsReadSchema.parse(JSON.parse((await serverRequest(server, "/engine/agents", headers)).body));
      if (joining) await second.promise;
      else await expect.poll(async () => (await detection()).checkedAt).not.toBeNull();
      expect(claudeAsked).toBe(startup.timedOut ? 2 : 1);
      if (settings) {
        const checked = await serverRequest(server, "/settings/connection/check", { ...headers, origin: "http://127.0.0.1:4180",
          "content-type": "application/x-www-form-urlencoded" },
        { method: "POST", body: new URLSearchParams({ csrf, provider: "claude" }).toString() });
        expect(checked.status).toBe(303);
        expect(claudeAsked).toBe(3);
      }
      expect(store.phaseConfig("installation", "build")).toBeNull();
      const file = (title: string) => serverRequest(server, "/tasks/add", { ...headers, origin: "http://127.0.0.1:4180",
        "content-type": "application/x-www-form-urlencoded", "x-toolroll-act": "in-place" },
      { method: "POST", body: new URLSearchParams({ csrf, title, repo: realpathSync(shop) }).toString() });
      const beforeFiling = claudeAsked;
      if (joining) vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const requests = [file("Fix the typo in the README")];
      if (filings === 2) {
        if (!joining) await Promise.race([checking.promise, requests[0]!]);
        requests.push(file("Fix the README heading"));
      }
      if (joining) {
        await new Promise<void>(done => setImmediate(done));
        await vi.advanceTimersByTimeAsync(2_000);
        resume.resolve();
        await Promise.race([checking.promise, ...requests]);
        await vi.advanceTimersByTimeAsync(between - 2_000);
      }
      release.resolve();
      const responses = await Promise.all(requests);
      const offered = atFiling === claudeSignedIn && between !== 8_000;
      expect(store.handle.prepare("SELECT COUNT(*) AS n FROM task").get()?.["n"]).toBe(offered ? 0 : 1);
      for (const response of responses) {
        if (offered) {
          expect(response.status).toBe(200);
          expect(JSON.parse(response.body)).toMatchObject({ outcome: "terms", terms: expect.any(Array), preview: expect.any(String), digest: expect.any(String) });
        } else expect(response.status).toBe(303);
      }
      expect(claudeAsked).toBe(beforeFiling + (atFiling ? 1 : 0));
      if (settings === signedOut) expect((await detection()).agents.find(one => one.id === "claude")?.state).toBe("signed-out");
      expect(codexAsked).toBe(1);
    } finally { dropSizer(); }
  });

  test("a check that times out never takes back a sign-in seen minutes ago; a signed-out answer does at once, and so does the end of the hold", async () => {
    store.close();
    store = openStore(join(dir, "laptop.db"), { createdBy: "laptop" });
    expect(initLocalMode(store, { owner: "alex", fenceAvailable: true, now: new Date() }).ok).toBe(true);
    let claude: "in" | "slow" | "out" = "in";
    let asked = 0;
    const flaky = async (file: string): Promise<ExecResult> => {
      if (file !== "claude") return notInstalled;
      asked++;
      return claude === "in" ? claudeSignedIn : claude === "slow" ? pastDeadline : answer(JSON.stringify({ loggedIn: false }), 1);
    };
    await start({ leadByDefault: true, backgroundChecks: true, backgroundChecksMs: 50, connectionProbe: flaky as never });
    const cookie = cookieOf((await raw(server.mintLocalLink()!)).headers);
    const { agentsReadSchema } = await import("./contracts/engine-api.js");
    const agents = async () => agentsReadSchema.parse(await (await fetch(`${base}/engine/agents`, { headers: { cookie, accept: "application/json" } })).json());
    for (let i = 0; i < 200 && (await agents()).firstTask === null; i++) await later(20);
    expect((await agents()).firstTask).toEqual({ id: "claude", name: "Claude Code" });
    // Now every check runs out of time. Past the check's own 30-second memory, the next pass asks, can't conclude, and
    // asks once more (Date stands still from here, so exactly one pass runs).
    claude = "slow";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 31_000);
    const before = asked;
    for (let i = 0; i < 200 && asked < before + 2; i++) await later(20);
    await later(100);
    expect(asked).toBe(before + 2);
    expect((await agents()).firstTask?.id).toBe("claude");
    expect((await agents()).agents.find(one => one.id === "claude")?.state).toBe("signed-in");
    // Ten minutes on, the hold is over: a check that still can't conclude says so.
    vi.setSystemTime(Date.now() + 10 * 60_000);
    // Wait for the state itself (a loaded runner's pass can take longer than a few seconds), then check it.
    const claudeState = async () => (await agents()).agents.find(one => one.id === "claude")?.state;
    for (let i = 0; i < 750 && (await claudeState()) !== "unknown"; i++) await later(20);
    expect(await claudeState()).toBe("unknown");
    expect((await agents()).firstTask).toBeNull();
    // Signed in again, then signed out: a conclusive answer takes the sign-in back at once.
    claude = "in";
    vi.setSystemTime(Date.now() + 31_000);
    for (let i = 0; i < 200 && (await agents()).firstTask === null; i++) await later(20);
    expect((await agents()).firstTask?.id).toBe("claude");
    claude = "out";
    vi.setSystemTime(Date.now() + 31_000);
    for (let i = 0; i < 200 && (await agents()).firstTask !== null; i++) await later(20);
    expect((await agents()).agents.find(one => one.id === "claude")?.state).toBe("signed-out");
  }, 30_000);
});
