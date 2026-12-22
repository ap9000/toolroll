/**
 * Settings → Models over real HTTP (docs/plans/spend-dashboard.md slice 3): changing a model is an instance
 * operator's browser step-up. The shared guard refuses a missing or doubled form token and a foreign origin; bearers
 * (an API token, a password used as a token) never reach it; an ended session and a project approver are refused; a
 * stale form writes nothing; a Passwordless session passes with no password; a preset applies exactly the diff it
 * showed. An identity-provider re-check is proved the same way, through the shared prover, and reaches the same write.
 */
import { listenLocal } from "../test/test-world.js";
import { afterEach, beforeEach, expect, test } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { openStore, type Store } from "./store.js";
import { addApprover, approve, approvalOf, authenticateApprover, freshFacts, propose, type FreshFacts } from "./scope.js";
import { createDecisionServer } from "./serve.js";
import { mintApiToken } from "./api-tokens.js";
import { INSTALLATION_SCOPE, resolveRouteCandidates } from "./agentconfig.js";
import { applyModelChoices, HAIKU, OPUS, presetChange, presetInUse, previewModelChange, SONNET } from "./model-choices.js";
import { legOf, recommendRoute, routeFromJson, routeProblems } from "./phase-routing.js";
import { approveSetup, previewSetup } from "./control-setup.js";
import { setOwnerMode } from "./owner-mode.js";
import { runOperate } from "./operate.js";

let dir: string, repo: string, store: Store, server: Server, base: string, password: string;

beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "so-models-http-")));
  repo = realpathSync(mkdtempSync(join(tmpdir(), "so-models-repo-")));
  store = openStore(join(dir, "orders.db"));
  const added = addApprover(store, "alex", new Date());
  if (!added.ok) throw new Error("bootstrap");
  password = added.token;
  server = createDecisionServer({ store, evidenceRoot: join(dir, "evidence"), repos: [repo], configDir: dir, terminalHost: null } as Parameters<typeof createDecisionServer>[0]);
  base = await listenLocal(server);
});
afterEach(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  store.close();
  for (const one of [dir, repo]) rmSync(one, { recursive: true, force: true });
});

const login = async (name: string, token: string) => (await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ name, token }), redirect: "manual" }))
  .headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
const page = async (cookie: string, path = "/settings/models") => (await fetch(`${base}${path}`, { headers: { cookie } })).text();
const field = (html: string, name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? "";
const post = async (headers: Record<string, string>, path: string, body: URLSearchParams) => {
  const response = await fetch(`${base}${path}`, { method: "POST", headers: { origin: base, ...headers }, body, redirect: "manual" });
  return { status: response.status, location: decodeURIComponent(response.headers.get("location") ?? "") };
};
const rows = () => store.listPhaseConfig(INSTALLATION_SCOPE).map(one => `${one.phase}:${one.model}`);

test("the editor's save: forged, foreign, bearer, ended and limited callers change nothing; the operator's password saves", async () => {
  const cookie = await login("alex", password);
  const html = await page(cookie);
  const csrf = field(html, "csrf"), digest = field(html, "digest");
  expect(csrf).not.toBe("");
  expect(digest).toMatch(/^[0-9a-f]{64}$/);
  const form = (over: Record<string, string> = {}) => new URLSearchParams({ csrf, digest, scope: INSTALLATION_SCOPE, build: `claude|${SONNET}`, plan: `claude|${OPUS}`, review: `claude|${OPUS}`, password, ...over });

  // The shared guard: a missing or doubled form token, and another site's page.
  const noToken = form(); noToken.delete("csrf");
  expect((await post({ cookie }, "/settings/models/agent", noToken)).status).toBe(403);
  const twice = form(); twice.append("csrf", csrf);
  expect((await post({ cookie }, "/settings/models/agent", twice)).status).toBe(400);
  expect((await post({ cookie, origin: "https://evil.example" }, "/settings/models/agent", form())).status).toBe(403);
  // A doubled digest is refused by the same guard.
  const twoDigests = form(); twoDigests.append("digest", digest);
  expect((await post({ cookie }, "/settings/models/agent", twoDigests)).status).toBe(400);
  // Bearers never reach a step-up: the password as a token, and a full-access API token.
  const minted = mintApiToken();
  store.createApiToken({ id: minted.id, account: "alex", name: "act", secretHash: minted.hash, access: "act", projects: null, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), by: "alex" }, new Date());
  for (const bearer of [password, minted.token]) expect([401, 403]).toContain((await post({ authorization: `Bearer ${bearer}` }, "/settings/models/agent", form())).status);
  // A wrong password, and a stale form.
  expect((await post({ cookie }, "/settings/models/agent", form({ password: "wrong" }))).location).toMatch(/problem=Enter your Toolroll password/);
  expect((await post({ cookie }, "/settings/models/agent", form({ digest: "0".repeat(64) }))).location).toMatch(/problem=Models changed since this page loaded/);
  // A project approver is not an instance operator.
  const sam = addApprover(store, "sam", new Date(), { name: "alex", token: password });
  if (!sam.ok) throw new Error("sam");
  expect(store.setAccountProjects("sam", [repo], "alex", new Date())).toEqual({ ok: true });
  const samCookie = await login("sam", sam.token);
  const samPage = await page(samCookie);
  expect(samPage).not.toContain('action="/settings/models/agent"');
  expect((await post({ cookie: samCookie }, "/settings/models/agent", new URLSearchParams({ csrf: field(samPage, "csrf"), digest, scope: INSTALLATION_SCOPE, build: `claude|${SONNET}`, password: sam.token }))).status).toBe(403);
  expect(rows()).toEqual([]);

  // The operator, with the password: one save, every role.
  expect((await post({ cookie }, "/settings/models/agent", form())).location).toMatch(/said=All projects: 3 changes saved/);
  expect(rows()).toEqual([`build:${SONNET}`, `plan:${OPUS}`, `review:${OPUS}`]);

  // An ended session changes nothing, even with the right password and form.
  const ended = await login("alex", password);
  const endedPage = await page(ended);
  await post({ cookie: ended }, "/logout", new URLSearchParams({ csrf: field(endedPage, "csrf") }));
  expect((await post({ cookie: ended }, "/settings/models/agent", new URLSearchParams({ csrf: field(endedPage, "csrf"), digest: field(endedPage, "digest"), scope: INSTALLATION_SCOPE, build: `claude|${OPUS}`, password }))).location).not.toMatch(/said=/);
  expect(rows()).toEqual([`build:${SONNET}`, `plan:${OPUS}`, `review:${OPUS}`]);
});

test("a preset shows its exact diff first; applying it carries that diff's digest; Passwordless needs no password", async () => {
  const cookie = await login("alex", password);
  const csrf = field(await page(cookie), "csrf");
  expect((await post({ cookie }, "/settings/passwordless", new URLSearchParams({ csrf, action: "on", password }))).location).toMatch(/Passwordless is on/);
  const preview = await page(cookie, "/settings/models?preset=sized");
  expect(preview).toContain('action="/settings/models/apply"');
  expect(preview).not.toMatch(/type="password" name="password"/);
  expect(preview).toContain("claude-haiku-5-5");
  expect(preview).toContain("claude-opus-5-6");
  expect(preview).toContain("claude-sonnet-5-6");
  const hidden = (name: string) => field(preview.slice(preview.indexOf('action="/settings/models/apply"')), name);
  const apply = (over: Record<string, string> = {}) => new URLSearchParams({ csrf, scope: hidden("scope"), preset: hidden("preset"), digest: hidden("digest"), change: hidden("change"), ...over });
  // A different preset under this preview's digest is not what was reviewed.
  expect((await post({ cookie }, "/settings/models/apply", apply({ preset: "opus" }))).location).toMatch(/problem=This change is not the one you reviewed/);
  expect(rows()).toEqual([]);
  expect((await post({ cookie }, "/settings/models/apply", apply())).location).toMatch(/said=Sized by job: 7 changes saved/);
  expect(store.phaseTierConfig(INSTALLATION_SCOPE, "build", "light")?.model).toBe("claude-haiku-5-5");
  expect(store.phaseConfig(INSTALLATION_SCOPE, "plan")?.model).toBe("claude-opus-5-6");
  expect(store.phaseConfig(INSTALLATION_SCOPE, "build")?.model).toBe("claude-sonnet-5-6");
  // The same preview, applied again, is stale: the rows it was computed from moved.
  expect((await post({ cookie }, "/settings/models/apply", apply())).location).toMatch(/problem=Models changed since this page loaded/);
});

test("an identity-provider re-check stands in for the password, through the shared prover, and reaches the same write", () => {
  let spent = false;
  const facts: FreshFacts = { actor: "alex", local: true, allowlisted: false, live: () => true, passwordAt: () => null, ssoReauthAt: () => null,
    ssoNow: () => (spent ? null : Date.now()), consumeSsoNow: () => { spent = true; return () => {}; }, floor: () => 0, stamp: () => {} };
  const proved = freshFacts.run(facts, () => authenticateApprover(store, "alex", ""));
  expect(proved).toMatchObject({ ok: true, method: "sso-now" });
  const change = presetChange("opus");
  const preview = previewModelChange(store, INSTALLATION_SCOPE, change);
  const result = applyModelChoices(store, { scope: INSTALLATION_SCOPE, change, expected: { state: preview.state, change: preview.change }, strict: true, knownProject: () => false },
    { actor: "alex", generation: store.accountOf("alex")!.generation, method: proved.ok ? proved.method : "", live: facts.live }, new Date());
  expect(result).toMatchObject({ ok: true });
  // Spent: the same re-check doesn't prove a second change.
  expect(freshFacts.run(facts, () => authenticateApprover(store, "alex", ""))).toMatchObject({ ok: false });
});

test("a fresh installation: the page opens on Sized by job, ready to apply, with no terminal command; setup applies it", async () => {
  const cookie = await login("alex", password);
  const html = await page(cookie);
  expect(html).toContain("Start with Sized by job");
  expect(html).not.toMatch(/config set|toolroll config/);
  // Project setup on a fresh installation previews and applies the whole default, through the same write path.
  const inputs = { provider: "claude", model: SONNET, command: "", seconds: "300" };
  const preview = previewSetup(store, repo, inputs);
  if (!preview.ok) throw new Error(preview.message);
  expect(preview.models?.rows.length).toBe(7);
  expect(approveSetup(store, repo, inputs, preview.fingerprint, "alex", password, new Date())).toEqual({ ok: true });
  expect(presetInUse(store, INSTALLATION_SCOPE)).toBe("sized");
  expect(presetInUse(store, repo)).toBe("sized");
  expect(store.phaseConfig(repo, "build")).toBeNull(); // Sonnet 5.6 is what it inherits: no project row of its own
  // A second project's setup leaves the chosen installation alone.
  expect(previewSetup(store, repo, inputs)).toMatchObject({ ok: true, models: null });
});

test("nothing detected and nothing chosen: the menus list the recommended preset's agents, the rest behind More agents; a hidden one still saves", async () => {
  const cookie = await login("alex", password);
  const short = await page(cookie);
  // The page draws each role's current choice only (nothing is chosen yet): no agent's option list rides along.
  expect(short).not.toContain(`value="claude|${SONNET}"`);
  expect(short).not.toContain('value="codex|');
  expect(short).not.toContain('value="antigravity|__custom__"');
  expect(short).toContain("agents=all#models-roles");
  // The menus, read when opened: Sized by job runs on Claude, so the short menus list Claude; every agent with
  // agents=all. Each agent's options come once, however many roles offer it.
  type Menus = { agents: { all: boolean; hidden: number }; providers: Record<string, { label: string; options: { value: string }[] }>; roles: Record<string, string[]> };
  const menus = async (query: string, headers: Record<string, string> = { cookie }) => fetch(`${base}/settings/models/menus${query}`, { headers: { accept: "application/json", ...headers }, redirect: "manual" });
  const shortMenus = await (await menus("?agents=short")).json() as Menus;
  expect(shortMenus.agents).toMatchObject({ all: false });
  expect(shortMenus.agents.hidden).toBeGreaterThan(0);
  expect(Object.keys(shortMenus.providers)).toContain("claude");
  expect(Object.keys(shortMenus.providers)).not.toContain("codex");
  expect(shortMenus.roles["build"]).toEqual(["claude"]);
  expect(shortMenus.providers["claude"]!.options.map(one => one.value)).toContain(SONNET);
  const allText = await (await menus(`?agents=all&scope=${INSTALLATION_SCOPE}`)).text();
  const allMenus = JSON.parse(allText) as Menus;
  expect(allMenus.agents.all).toBe(true);
  expect(Object.keys(allMenus.providers)).toEqual(expect.arrayContaining(["claude", "codex", "antigravity"]));
  expect(allMenus.roles["build"]).toEqual(expect.arrayContaining(["claude", "codex", "antigravity"]));
  expect(allText.split(`"value":"${SONNET}"`).length - 1).toBe(1);
  // The menus are the page's own read: a bearer (an API token) and no session are refused.
  const minted = mintApiToken();
  store.createApiToken({ id: minted.id, account: "alex", name: "read", secretHash: minted.hash, access: "act", projects: null, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), by: "alex" }, new Date());
  expect([401, 403]).toContain((await menus("", { authorization: `Bearer ${minted.token}` })).status);
  expect((await menus("", {})).status).not.toBe(200);
  // Without the page's script, More agents and ?menus=1 draw the full menus.
  const all = await page(cookie, "/settings/models?agents=all");
  expect(all).toContain('value="codex|');
  expect(all).toContain('value="antigravity|__custom__"');
  expect(all).toContain("Fewer agents");
  expect(await page(cookie, "/settings/models?menus=1")).toContain(`value="claude|${SONNET}"`);
  expect(Buffer.byteLength(short)).toBeLessThan(Buffer.byteLength(all));
  // Saving an agent the short menus leave out still works, and the page then draws that choice (and only it).
  const save = new URLSearchParams({ csrf: field(short, "csrf"), digest: field(short, "digest"), scope: INSTALLATION_SCOPE, build: "antigravity|gemini-4-neon", password });
  expect((await post({ cookie }, "/settings/models/agent", save)).location).toMatch(/said=/);
  expect(store.phaseConfig(INSTALLATION_SCOPE, "build")).toMatchObject({ provider: "antigravity", model: "gemini-4-neon" });
  store.setPhaseConfig(INSTALLATION_SCOPE, "plan", "claude", SONNET, "alex", new Date());
  const after = await page(cookie);
  expect(after).toContain(`value="claude|${SONNET}"`);
  expect(after).not.toContain(`value="claude|${OPUS}"`);
});

test("Settings -> Models lists Gemini (antigravity), Pi and ACP agents, supports free-text model fallback, and moves repair-strong with build", async () => {
  const cookie = await login("alex", password);
  const modelsJson = JSON.parse(await (await fetch(`${base}/engine/models`, { headers: { cookie, accept: "application/json" } })).text()) as {
    roles: { key: string; choices: { provider: string; label: string; models: { value: string; label: string }[] }[] }[];
  };
  const buildChoices = modelsJson.roles.find(one => one.key === "build")!.choices;
  expect(buildChoices.find(one => one.provider === "antigravity")?.label).toMatch(/^Gemini/);
  expect(buildChoices.find(one => one.provider === "gemini")?.label).toMatch(/^Gemini CLI/);
  expect(buildChoices.some(one => one.provider === "pi")).toBe(true);
  expect(buildChoices.some(one => one.provider === "opencode")).toBe(true);
  // buildsOnly agents are not offered for planning or review.
  const planChoices = modelsJson.roles.find(one => one.key === "plan")!.choices;
  expect(planChoices.some(one => one.provider === "antigravity" || one.provider === "pi")).toBe(false);

  // Set up claude with explicit repair + repair-strong, then save build + build-strong to antigravity via free-text id.
  const now = new Date();
  store.setPhaseConfig(INSTALLATION_SCOPE, "plan", "claude", OPUS, "alex", now);
  store.setPhaseConfig(INSTALLATION_SCOPE, "build", "claude", SONNET, "alex", now);
  store.setPhaseConfig(INSTALLATION_SCOPE, "repair", "claude", SONNET, "alex", now);
  store.setPhaseTierConfig(INSTALLATION_SCOPE, "build", "strong", "claude", OPUS, "alex", now);
  store.setPhaseTierConfig(INSTALLATION_SCOPE, "repair", "strong", "claude", OPUS, "alex", now);
  store.setPhaseConfig(INSTALLATION_SCOPE, "review", "codex", "gpt-5.4", "alex", now);

  // The page's menus list the agents in use (claude, codex) and leave the rest behind "More agents"; ?agents=all lists
  // every one. Saving one the shorter menus leave out still works (below): only the menus are shorter.
  const short = await page(cookie);
  expect(short).toContain('value="codex|gpt-5.4"');
  expect(short).not.toContain('value="antigravity|__custom__"');
  expect(short).toContain("agents=all#models-roles");
  const html = await page(cookie, "/settings/models?agents=all");
  expect(html).toContain('value="antigravity|__custom__"');
  expect(html).toContain("Fewer agents");
  const csrf = field(html, "csrf"), digest = field(html, "digest");

  // Blank custom model is cleanly rejected.
  const blank = new URLSearchParams({ csrf, digest, scope: INSTALLATION_SCOPE, build: "antigravity|", password });
  expect((await post({ cookie }, "/settings/models/agent", blank)).location).toMatch(/problem=Enter a model id/);

  // Saving antigravity build + build-strong moves both routine repair and repair-strong along in one transaction.
  const save = new URLSearchParams({
    csrf, digest, scope: INSTALLATION_SCOPE, password,
    plan: `claude|${OPUS}`,
    build: "antigravity|gemini-4-neon",
    "build-strong": "antigravity|gemini-4-neon",
    repair: `claude|${SONNET}`,
    review: "codex|gpt-5.4",
  });
  expect((await post({ cookie }, "/settings/models/agent", save)).location).toMatch(/Repairs now follow the builder/);
  expect(store.phaseConfig(INSTALLATION_SCOPE, "build")).toMatchObject({ provider: "antigravity", model: "gemini-4-neon" });
  expect(store.phaseConfig(INSTALLATION_SCOPE, "repair")).toBeNull();
  expect(store.phaseTierConfig(INSTALLATION_SCOPE, "repair", "strong")).toBeNull();
});

test("Settings -> Models project save with mixed tiers (build=antigravity, build-strong=clear/inherit claude) writes explicit repair-strong and passes routeProblems for small and large tasks", async () => {
  const cookie = await login("alex", password);
  const now = new Date();
  store.setPhaseConfig(INSTALLATION_SCOPE, "plan", "claude", OPUS, "alex", now);
  store.setPhaseConfig(INSTALLATION_SCOPE, "build", "claude", SONNET, "alex", now);
  store.setPhaseTierConfig(INSTALLATION_SCOPE, "build", "strong", "claude", OPUS, "alex", now);
  store.setPhaseConfig(INSTALLATION_SCOPE, "repair", "claude", HAIKU, "alex", now);
  store.setPhaseConfig(INSTALLATION_SCOPE, "review", "codex", "gpt-5.4", "alex", now);

  const html = await page(cookie, `/settings/models?scope=${encodeURIComponent(repo)}`);
  const csrf = field(html, "csrf"), digest = field(html, "digest");

  const save = new URLSearchParams({
    csrf, digest, scope: repo, password,
    plan: "clear",
    "plan-strong": "clear",
    "build-light": "clear",
    build: "antigravity|gemini-4-neon",
    "build-strong": "clear",
    repair: "clear",
    review: "clear",
    "review-strong": "clear",
  });
  const res = await post({ cookie }, "/settings/models/agent", save);
  expect(res.location).toMatch(/said=.*Repairs now follow the builder/);
  expect(store.phaseConfig(repo, "build")).toMatchObject({ provider: "antigravity", model: "gemini-4-neon" });
  expect(store.phaseTierConfig(repo, "build", "strong")).toBeNull();
  expect(store.phaseConfig(repo, "repair")).toMatchObject({ provider: "antigravity", model: "gemini-4-neon" });
  expect(store.phaseTierConfig(repo, "repair", "strong")).toMatchObject({ provider: "claude", model: OPUS });

  const candidates = resolveRouteCandidates(store, repo);
  expect(candidates.ok).toBe(true);
  if (!candidates.ok) throw new Error(candidates.problem);
  for (const size of ["small", "large"] as const) {
    const route = recommendRoute({
      qualityMode: "default", evidence: [], publication: "none", overrides: [],
      candidates: candidates.candidates,
      size: { size, risky: false, source: "heuristic", reason: "" },
    });
    expect(routeProblems(route), `http settings size=${size}`).toEqual([]);
  }
});

test("waiting tasks follow model changes: Fast mode auto-reroutes (Settings and CLI); Secure mode offers Re-route N tasks (button and --reroute)", async () => {
  const cookie = await login("alex", password);
  const now = new Date();
  for (const phase of ["plan", "build", "review"] as const) store.setPhaseConfig(INSTALLATION_SCOPE, phase, "claude", SONNET, "alex", now);

  const fileApproved = (id: string) => {
    store.createTask({ id, title: `Waiting ${id}` }, now);
    const ref = store.refFor("built-in", id).id;
    store.placeTask(ref, repo, {}, now);
    const sc = propose(store, { taskId: id, goal: `Goal ${id}`, touches: ["a.ts"], acceptance: [{ id: "c1", statement: "ok", how: null, evidence: ["check"] }], now });
    const yes = approve(store, id, "alex", now, sc.digest, password);
    if (!yes.ok) throw new Error(`approve ${id}: ${yes.reason}`);
    return ref;
  };

  // --- Secure mode: saving in Settings -> Models does NOT auto-reroute; shows "Re-route N tasks" button ---
  setOwnerMode(store, "secure", "alex", now);
  fileApproved("t-sec-1");
  fileApproved("t-sec-2");

  const secBefore = await page(cookie);
  const secSave = await post({ cookie }, "/settings/models/agent", new URLSearchParams({
    csrf: field(secBefore, "csrf"),
    digest: field(secBefore, "digest"),
    scope: INSTALLATION_SCOPE,
    password,
    plan: `claude|${SONNET}`,
    build: `claude|${OPUS}`,
    review: `claude|${SONNET}`,
  }));
  expect(secSave.location).toMatch(/said=.*Re-route 2 tasks below to match/);
  // Tasks stayed on sonnet and still approved.
  for (const id of ["t-sec-1", "t-sec-2"]) {
    expect(approvalOf(store.getScope(id)).approved).toBe(true);
    expect(legOf(routeFromJson(store.getScope(id)!.approvedRouteJson!)!, "build").model).toBe(SONNET);
  }
  // Settings -> Models renders the "Re-route 2 tasks" form button.
  const secAfter = await page(cookie);
  expect(secAfter).toContain("Re-route 2 tasks");
  expect(secAfter).toContain('name="reroute" value="1"');

  // Clicking "Re-route 2 tasks" requires step-up auth in Secure mode, then re-routes them and requires re-approval.
  const badReroute = await post({ cookie }, "/settings/models/apply", new URLSearchParams({
    csrf: field(secAfter, "csrf"),
    scope: INSTALLATION_SCOPE,
    reroute: "1",
    password: "wrong",
  }));
  expect(badReroute.location).toMatch(/problem=Enter your Toolroll password/);
  expect(approvalOf(store.getScope("t-sec-1")).approved).toBe(true);

  const okReroute = await post({ cookie }, "/settings/models/apply", new URLSearchParams({
    csrf: field(secAfter, "csrf"),
    scope: INSTALLATION_SCOPE,
    reroute: "1",
    password,
  }));
  expect(okReroute.location).toMatch(/said=2 waiting tasks moved to Claude .*they need your approval again/);
  for (const id of ["t-sec-1", "t-sec-2"]) {
    const sc = store.getScope(id)!;
    expect(approvalOf(sc).approved).toBe(false);
    expect(legOf(routeFromJson(sc.proposedRouteJson!)!, "build").model).toBe(OPUS);
  }
  // Once re-routed, the "Re-route N tasks" button disappears.
  expect(await page(cookie)).not.toContain('name="reroute" value="1"');

  // --- Secure mode CLI `config set`: offers `--reroute`, moves when `--reroute` is passed ---
  const dbPath = join(dir, "orders.db");
  const runCli = async (argv: string[]) => {
    const out: string[] = [];
    const code = await runOperate("config", argv, line => out.push(line), { databaseFile: dbPath });
    return { code, text: out.join("\n") };
  };
  const secCli1 = await runCli(["set", "build", "--provider", "claude", "--model", HAIKU, "--as", "alex", "--token", password]);
  expect(secCli1.code).toBe(0);
  expect(secCli1.text).toContain("Re-route 2 tasks to match: re-run with --reroute");
  expect(legOf(routeFromJson(store.getScope("t-sec-1")!.proposedRouteJson!)!, "build").model).toBe(OPUS);

  const secCli2 = await runCli(["set", "build", "--provider", "claude", "--model", HAIKU, "--reroute", "--as", "alex", "--token", password]);
  expect(secCli2.code).toBe(0);
  expect(secCli2.text).toMatch(/2 waiting tasks moved to Claude .*they need your approval again/);
  expect(legOf(routeFromJson(store.getScope("t-sec-1")!.proposedRouteJson!)!, "build").model).toBe(HAIKU);

  // --- Fast mode: both Settings -> Models save and CLI `config set` auto-reroute immediately ---
  setOwnerMode(store, "fast", "alex", now);
  const fastBefore = await page(cookie);
  const fastSave = await post({ cookie }, "/settings/models/agent", new URLSearchParams({
    csrf: field(fastBefore, "csrf"),
    digest: field(fastBefore, "digest"),
    scope: INSTALLATION_SCOPE,
    password,
    plan: `claude|${SONNET}`,
    build: `claude|${OPUS}`,
    review: `claude|${SONNET}`,
  }));
  expect(fastSave.location).toMatch(/said=.*2 waiting tasks moved to Claude .*they need your approval again/);
  for (const id of ["t-sec-1", "t-sec-2"]) {
    expect(legOf(routeFromJson(store.getScope(id)!.proposedRouteJson!)!, "build").model).toBe(OPUS);
    expect(approvalOf(store.getScope(id)).approved).toBe(false);
  }

  // Fast mode CLI `config set`: auto-reroutes without needing `--reroute`.
  const fastCli = await runCli(["set", "build", "--provider", "claude", "--model", SONNET, "--as", "alex", "--token", password]);
  expect(fastCli.code).toBe(0);
  expect(fastCli.text).toMatch(/2 waiting tasks moved to Claude .*they need your approval again/);
  expect(legOf(routeFromJson(store.getScope("t-sec-1")!.proposedRouteJson!)!, "build").model).toBe(SONNET);
});
