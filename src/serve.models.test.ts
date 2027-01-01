/**
 * Settings → Models through the HTTP handler (docs/plans/spend-dashboard.md slice 3): changing a model is an instance
 * operator's browser step-up. The shared guard refuses a missing or doubled form token and a foreign origin; bearers
 * (an API token, a password used as a token) never reach it; an ended session and a project approver are refused; a
 * stale form writes nothing; a Passwordless session passes with no password; a switch applies exactly the diff it
 * showed. An identity-provider re-check is proved the same way, through the shared prover, and reaches the same write.
 */
import { recordCatalog } from "./model-catalog.js";
import { astra, leadModels } from "../test/lead-effort.js";
import { leadConfigFor, saveSubscriptionLead } from "./project-lead.js";
import { serverRequest } from "../test/server-request.js";
import type { ModelsMenus, ModelsView } from "./settings-data.js";
import { chatModels } from "./agent-thread/chat-models.js";
import { editStep, isSingle, singleSteps, stepFields } from "./step-draft.js";
import { stepModels, stepRows } from "./server/step-models.js";
import { pickerModels } from "./browser/models/model-options.js";
import { launchOf } from "./acp-attest.js";
import { register } from "./runner.js";
import { afterEach, beforeEach, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { openStore, type Store } from "./store.js";
import { addApprover, approve, approvalOf, authenticateApprover, freshFacts, propose, type FreshFacts } from "./scope.js";
import { createDecisionServer } from "./serve.js";
import { mintApiToken } from "./api-tokens.js";
import { INSTALLATION_SCOPE, resolvePhaseAgent, resolveRouteCandidates } from "./agentconfig.js";
import { applyModelChoices, HAIKU, OPUS, starterChange, previewModelChange, SONNET } from "./model-choices.js";
import { legOf, recommendRoute, routeFromJson, routeProblems } from "./phase-routing.js";
import { approveSetup, previewSetup } from "./control-setup.js";
import { setOwnerMode } from "./owner-mode.js";
import { runOperate } from "./operate.js";

let dir: string, repo: string, store: Store, server: Server, password: string;
let codexSignedIn: boolean;
const host = "127.0.0.1:49211";

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "so-models-http-")));
  repo = realpathSync(mkdtempSync(join(tmpdir(), "so-models-repo-")));
  store = openStore(join(dir, "orders.db"));
  const added = addApprover(store, "alex", new Date());
  if (!added.ok) throw new Error("bootstrap");
  password = added.token;
  codexSignedIn = true;
  server = createDecisionServer({ store, evidenceRoot: join(dir, "evidence"), repos: [repo], configDir: dir, allowedHosts: [host], terminalHost: null,
    connectionHome: dir, connectionProbe: async (file: string) => ({ code: file === "codex" && !codexSignedIn ? 1 : 0,
      stdout: file !== "codex" ? JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }) : codexSignedIn ? "Logged in using ChatGPT" : "Not logged in",
      stderr: "", timedOut: false, notFound: false }) } as Parameters<typeof createDecisionServer>[0]);
});
afterEach(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  store.close();
  for (const one of [dir, repo]) rmSync(one, { recursive: true, force: true });
});

const send = (path: string, headers: Record<string, string>, body: URLSearchParams) => serverRequest(server, path,
  { host, origin: `http://${host}`, "content-type": "application/x-www-form-urlencoded", ...headers }, { method: "POST", body: body.toString() });
const login = async (name: string, token: string) => (await send("/login", {}, new URLSearchParams({ name, token })))
  .headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
const page = async (cookie: string, path = "/settings/models") => {
  const response = await serverRequest(server, path + (path.includes("?") ? "&" : "?") + "format=workspace", { host, cookie });
  expect(response.status).toBe(200);
  return (JSON.parse(response.body) as { view: { view: ModelsView } }).view.view;
};
const post = async (headers: Record<string, string>, path: string, body: URLSearchParams) => {
  const response = await send(path, headers, body);
  return { status: response.status, location: decodeURIComponent(response.headers.get("location") ?? "") };
};
const rows = () => store.listPhaseConfig(INSTALLATION_SCOPE).map(one => `${one.phase}:${one.model}`);

test("Lead effort belongs to one model and scope, with a fresh operator proof and a safe fallback", async () => {
  leadModels(dir);
  const cache = join(dir, ".claude", "cache", "model-catalog");
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, "active-cc.json"), JSON.stringify({ catalog: { config: { models: [
    { id: "claude-fable-5-2", name: "Fable 5.2" }, { id: "claude-test-9", disabled: true },
  ] } } }));
  const state = join(dir, ".local", "state", "opencode");
  mkdirSync(state, { recursive: true });
  const recent = { providerID: "openrouter", modelID: "deepseek/deepseek-v4.1-flash" };
  writeFileSync(join(state, "model.json"), JSON.stringify({ recent: [recent] }));
  const index = join(dir, ".cache", "opencode");
  mkdirSync(index, { recursive: true });
  writeFileSync(join(index, "models.json"), JSON.stringify({ openrouter: { models: {
    "deepseek/deepseek-v4-pro": {}, "unrelated/other": {},
  } } }));
  const cookie = await login("alex", password);
  const { csrf } = await page(cookie);
  const read = async (scope: string) => JSON.parse((await serverRequest(server, "/engine/models?lead=1&scope=" + encodeURIComponent(scope), { host, cookie })).body).lead;
  const provider = "codex-subscription", lead = provider + "|" + astra;
  const now = new Date("2026-12-27T12:00:00Z");
  recordCatalog(store, [{ source: "codex", id: astra, name: "Astra", inputUsd: 1, outputUsd: 4,
    context: null, tools: true, releasedAt: null }], now);
  const label = astra + " · $1 / $4 per 1M tokens";
  const roles = async (suffix: string) => {
    const reply = await serverRequest(server, "/engine/models" + suffix, { host, cookie });
    return (JSON.parse(reply.body) as { roles: { choices: { models: { value: string; label: string; name?: string }[] }[] }[] })
      .roles.flatMap(role => role.choices.flatMap(choice => choice.models));
  };
  const original = await roles("");
  expect(original).toContainEqual({ value: astra, label });
  expect(original).toContainEqual({ value: "claude-fable-5-2", label: "Claude Fable 5.2" });
  expect(original.some(one => one.value === "claude-test-9")).toBe(false);
  expect(original.some(one => one.value === "openrouter/deepseek/deepseek-v4.1-flash")).toBe(true);
  expect(original.some(one => one.value === "openrouter/deepseek/deepseek-v4-pro")).toBe(true);
  expect(original.some(one => one.value === "openrouter/unrelated/other")).toBe(false);
  expect(chatModels(store).some(one => one.provider === "opencode")).toBe(false);
  const named = await roles("?names=1");
  expect(named).toContainEqual({ value: astra, label, name: astra });
  expect(named.map(({ value, label }) => ({ value, label }))).toEqual(original);
  for (const scope of [INSTALLATION_SCOPE, repo]) {
    const project = scope === repo ? repo : null;
    const initial = await read(scope);
    expect(initial.catalog.find((one: { provider: string }) => one.provider === provider).options).toContainEqual(
      { value: astra, label, name: astra, efforts: ["low", "high", "persistent"] });
    expect(initial.catalog.find((one: { provider: string }) => one.provider === provider).options).toContainEqual(
      expect.objectContaining({ value: "gpt-6.2-astra", earlier: true, efforts: ["high"] }));
    expect(initial.catalog.find((one: { provider: string }) => one.provider === "claude-subscription").options)
      .toContainEqual(expect.objectContaining({ value: "claude-fable-5-2" }));
    const geminiOptions = initial.catalog.find((one: { provider: string }) => one.provider === "gemini-subscription").options;
    expect(geminiOptions).toContainEqual(expect.objectContaining({ value: "gemini-4-neon", label: "Gemini 4 Neon" }));
    expect(geminiOptions).toContainEqual(expect.objectContaining({ value: "gemini-helium", label: "Gemini Helium" }));
    const save = (digest: string, effort: string, proof = password, pair = lead) => post({ cookie }, "/settings/models/agent",
      new URLSearchParams({ csrf, scope, digest, lead: pair, "lead-effort": effort, password: proof }));
    expect((await save(initial.digest, "persistent", "")).location).toContain("problem=");
    expect((await save(initial.digest, "persistent")).location).toContain("said=");
    expect((await save(initial.digest, "high")).location).toContain("problem=");
    expect(leadConfigFor(store, project)?.effort).toBe("persistent");
    const saved = await read(scope);
    for (const pair of ["codex-subscription|gpt-6.2-astra", "codex-subscription|default", "claude-subscription|opus",
      "gemini-subscription|neon", "grok-subscription|grok", "openrouter-api|model"]) {
      expect((await save(saved.digest, "persistent", password, pair)).location).toContain("problem=");
    }
    for (const model of ["haiku", HAIKU]) {
      expect((await save(saved.digest, "max", password, "claude-subscription|" + model)).location).toContain("problem=");
    }
    leadModels(dir, false);
    const missing = await read(scope);
    expect(missing).toMatchObject({ effort: null, effortUnavailable: true });
    expect(missing.catalog.find((one: { provider: string }) => one.provider === provider).options).toContainEqual(
      expect.objectContaining({ value: astra, efforts: ["low", "high"] }));
    if (project === null) {
      await post({ cookie }, "/chat/config", new URLSearchParams({ csrf, token: password, provider, model: astra, "daily-turns": "23" }));
      expect(store.getChatConfig()).toMatchObject({ dailyTurns: 23, effort: "persistent" });
      saveSubscriptionLead(store, repo, { provider, model: astra }, "alex", now);
      expect(leadConfigFor(store, repo)?.effort).toBe("persistent");
      saveSubscriptionLead(store, repo, null, "alex", now);
    }
    leadModels(dir);
    expect(await read(scope)).toMatchObject({ effort: "persistent" });
    for (const effort of ["high", null, "persistent"] as const) {
      saveSubscriptionLead(store, project, { provider, model: astra, effort }, "alex", now);
      expect(leadConfigFor(store, project)?.effort).toBe(effort);
    }
    saveSubscriptionLead(store, project, { provider, model: astra }, "alex", now);
    expect(leadConfigFor(store, project)?.effort).toBe("persistent");
    saveSubscriptionLead(store, project, { provider, model: "gpt-6.2-astra" }, "alex", now);
    expect(leadConfigFor(store, project)?.effort).toBeNull();
    saveSubscriptionLead(store, project, { provider, model: astra, effort: "persistent" }, "alex", now);
  }
  saveSubscriptionLead(store, repo, null, "alex", now);
  expect(leadConfigFor(store, repo)?.effort).toBe("persistent");
  store.handle.prepare("UPDATE chat_config SET model = ? WHERE id = 1").run("gpt-6.2-astra");
  expect(store.getChatConfig()?.effort).toBeNull();
  store.handle.prepare("UPDATE chat_config SET provider = ?, model = ? WHERE id = 1").run("claude-subscription", astra);
  expect(store.getChatConfig()?.effort).toBeNull();
  const web = (model: string, effort: string) => post({ cookie }, "/chat/config",
    new URLSearchParams({ csrf, token: password, return: "/settings/lead", provider, model, effort }));
  expect((await web(astra, "persistent")).location).not.toContain("problem=");
  expect(store.getChatConfig()?.effort).toBe("persistent");
  expect((await web("gpt-6.2-astra", "persistent")).location).toContain("problem=");
  expect(store.getChatConfig()?.model).toBe(astra);
  await web(astra, "auto");
  expect(store.getChatConfig()?.effort).toBeNull();
  store.clearChatConfig();
  expect(store.installationFact("lead-effort.v1")).toBeNull();
});

test("a second signed-in agent is an offer only, saved through the model guard or dismissed across sessions", async () => {
  const owner = store.listApprovers()[0]!.name;
  const cookie = await login(owner, password);
  const now = new Date();
  store.setPhaseConfig(INSTALLATION_SCOPE, "plan", "claude", OPUS, owner, now);
  store.setPhaseConfig(INSTALLATION_SCOPE, "build", "claude", SONNET, owner, now);
  const before = await page(cookie);
  expect(before.reviewSuggestion).toBeUndefined();
  const csrf = before.csrf;
  expect((await post({ cookie }, "/engine/agents/check", new URLSearchParams({ csrf }))).status).toBe(200);
  const offered = await page(cookie);
  expect(offered.reviewSuggestion).toMatchObject({ provider: "codex", model: expect.any(String) });
  const engine = async (suffix: string) => JSON.parse((await serverRequest(server, "/engine/models" + suffix, { host, cookie })).body);
  expect((await engine("")).reviewSuggestion).toBeUndefined();
  expect((await engine("?reviewSuggestion=1")).reviewSuggestion).toEqual(offered.reviewSuggestion);
  const check = () => post({ cookie }, "/settings/connection/check", new URLSearchParams({ csrf, provider: "codex" }));
  codexSignedIn = false;
  await check();
  expect((await page(cookie)).reviewSuggestion).toBeUndefined();
  codexSignedIn = true;
  await check();
  expect((await page(cookie)).reviewSuggestion).toEqual(offered.reviewSuggestion);
  expect(store.reviewSwitch(repo, now).on).toBe(false);
  const review = "codex|" + offered.reviewSuggestion!.model;
  const save = (proof: string) => post({ cookie }, "/settings/models/agent", new URLSearchParams({ csrf, digest: offered.scope.digest, review, password: proof }));
  expect((await save("")).location).toContain("problem=");
  expect(store.reviewSwitch(repo, now).on).toBe(false);
  expect((await save(password)).location).toContain("said=");
  expect(store.reviewSwitch(repo, now).on).toBe(true);
  expect((await page(cookie)).reviewSuggestion).toBeUndefined();
  store.setPhaseConfig(INSTALLATION_SCOPE, "build", "codex", offered.reviewSuggestion!.model, owner, now);
  expect((await page(cookie)).reviewSuggestion?.provider).toBe("claude");
  store.setReviewSwitch(repo, false, owner, now);
  expect((await page(cookie, "/settings/models?scope=" + encodeURIComponent(repo))).reviewSuggestion).toBeUndefined();
  const previous = rows();
  const dismiss = (token: string) => post({ cookie }, "/settings/models/not-now", new URLSearchParams({ csrf: token, id: "review-default" }));
  expect((await dismiss("")).status).toBe(403);
  expect((await dismiss(csrf)).location).toContain("said=");
  expect((await page(await login(owner, password))).reviewSuggestion).toBeUndefined();
  expect((await engine("?reviewSuggestion=1")).reviewSuggestion).toBeUndefined();
  expect(store.reviewSwitch(repo, now).on).toBe(false);
  expect(rows()).toEqual(previous);
});

test("the editor's save: forged, foreign, bearer, ended and limited callers change nothing; the operator's password saves", async () => {
  const cookie = await login("alex", password);
  const html = await page(cookie);
  const csrf = html.csrf, digest = html.scope.digest;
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
  for (const key of ["build-effort", "repair-strong", "repair-strong-effort"]) {
    const doubled = form({ [key]: "low" });
    doubled.append(key, "high");
    expect((await post({ cookie }, "/settings/models/agent", doubled)).location).toMatch(/problem=That form was sent twice over/);
  }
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
  expect((await serverRequest(server, "/settings/models?format=workspace", { host, cookie: samCookie })).status).toBe(403);
  const samPage = JSON.parse((await serverRequest(server, "/?format=workspace", { host, cookie: samCookie })).body) as { csrf: string };
  expect(samPage.csrf).toBeTruthy();
  expect((await post({ cookie: samCookie }, "/settings/models/agent", new URLSearchParams({ csrf: samPage.csrf, digest, scope: INSTALLATION_SCOPE, build: `claude|${SONNET}`, password: sam.token }))).status).toBe(403);
  expect(rows()).toEqual([]);

  // The operator, with the password: one save, every role.
  expect((await post({ cookie }, "/settings/models/agent", form())).location).toMatch(/said=All projects: 3 changes saved/);
  expect(rows()).toEqual([`build:${SONNET}`, `plan:${OPUS}`, `review:${OPUS}`]);

  // An ended session changes nothing, even with the right password and form.
  const ended = await login("alex", password);
  const endedPage = await page(ended);
  await post({ cookie: ended }, "/logout", new URLSearchParams({ csrf: endedPage.csrf }));
  expect((await post({ cookie: ended }, "/settings/models/agent", new URLSearchParams({ csrf: endedPage.csrf, digest: endedPage.scope.digest, scope: INSTALLATION_SCOPE, build: `claude|${OPUS}`, password }))).location).not.toMatch(/said=/);
  expect(rows()).toEqual([`build:${SONNET}`, `plan:${OPUS}`, `review:${OPUS}`]);
});

test("a previewed switch binds its exact diff and becomes stale after applying without a password in Passwordless", async () => {
  const cookie = await login("alex", password);
  const { csrf } = await page(cookie);
  expect((await post({ cookie }, "/settings/passwordless", new URLSearchParams({ csrf, action: "on", password }))).location).toMatch(/Passwordless is on/);
  const initial = await page(cookie);
  const form = new URLSearchParams({ csrf, scope: INSTALLATION_SCOPE, digest: initial.scope.digest, build: `claude|${SONNET}`, "build-effort": "high" });
  expect((await post({ cookie }, "/settings/models/agent", form)).location).toMatch(/said=/);
  const { preview } = await page(cookie, `/settings/models?switch=${SONNET}&to=${OPUS}`);
  expect(preview?.rows).toMatchObject([{ before: expect.stringContaining("high"), after: expect.stringContaining("automatic") }]);
  const apply = (over: Record<string, string> = {}) => new URLSearchParams({ csrf, ...preview!.hidden, ...over });
  expect((await post({ cookie }, "/settings/models/apply", apply({ to: HAIKU }))).location).toMatch(/problem=This change is not the one you reviewed/);
  expect(rows()).toEqual([`build:${SONNET}`]);
  expect((await post({ cookie }, "/settings/models/apply", apply())).location).toMatch(/said=/);
  expect(store.phaseConfig(INSTALLATION_SCOPE, "build")).toMatchObject({ model: OPUS, effort: null });
  expect((await post({ cookie }, "/settings/models/apply", apply())).location).toMatch(/problem=Models changed since this page loaded/);
});

test("effort submits once, auto clears, and an old client keeps it only with an unchanged pair", async () => {
  const cookie = await login("alex", password);
  const save = async (model: string, effort?: string) => {
    const { csrf, scope } = await page(cookie);
    const form = new URLSearchParams({ csrf, digest: scope.digest, scope: scope.value, password, build: `codex|${model}` });
    if (effort !== undefined) form.set("build-effort", effort);
    return post({ cookie }, "/settings/models/agent", form);
  };
  const model = "gpt-6-astra";
  expect((await save(model, "persistent")).location).toMatch(/problem=.*effort/);
  expect((await save(model, "ultra")).location).toMatch(/said=/);
  await save(model);
  expect(store.phaseConfig(INSTALLATION_SCOPE, "build")?.effort).toBe("ultra");
  await save(model, "auto");
  expect(store.phaseConfig(INSTALLATION_SCOPE, "build")?.effort).toBeNull();
  await save(model, "high");
  await save("gpt-6-sol");
  expect(store.phaseConfig(INSTALLATION_SCOPE, "build")).toMatchObject({ model: "gpt-6-sol", effort: null });
});

test("an identity-provider re-check stands in for the password, through the shared prover, and reaches the same write", () => {
  let spent = false;
  const facts: FreshFacts = { actor: "alex", local: true, allowlisted: false, live: () => true, passwordAt: () => null, ssoReauthAt: () => null,
    ssoNow: () => (spent ? null : Date.now()), consumeSsoNow: () => { spent = true; return () => {}; }, floor: () => 0, stamp: () => {} };
  const proved = freshFacts.run(facts, () => authenticateApprover(store, "alex", ""));
  expect(proved).toMatchObject({ ok: true, method: "sso-now" });
  const change = starterChange("claude");
  const preview = previewModelChange(store, INSTALLATION_SCOPE, change);
  const result = applyModelChoices(store, { scope: INSTALLATION_SCOPE, change, expected: { state: preview.state, change: preview.change }, strict: true, knownProject: () => false },
    { actor: "alex", generation: store.accountOf("alex")!.generation, method: proved.ok ? proved.method : "", live: facts.live }, new Date());
  expect(result).toMatchObject({ ok: true });
  // Spent: the same re-check doesn't prove a second change.
  expect(freshFacts.run(facts, () => authenticateApprover(store, "alex", ""))).toMatchObject({ ok: false });
});

test("a fresh installation: the page starts empty and setup applies starter routes", async () => {
  const cookie = await login("alex", password);
  const html = await page(cookie);
  expect(html.steps.map(one => one.key)).toEqual(["plan", "build", "repair", "review"]);
  expect(html.steps.every(one => one.own === null && one.effective === null)).toBe(true);
  expect(isSingle(html.steps)).toBe(true);
  expect(html.preview).toBeNull();
  expect(html.unresolved).not.toMatch(/config set|toolroll config/);
  expect(html).not.toHaveProperty("presets");
  // Project setup on a fresh installation previews and applies the whole default, through the same write path.
  const inputs = { provider: "claude", model: SONNET, command: "", seconds: "300" };
  const preview = previewSetup(store, repo, inputs);
  if (!preview.ok) throw new Error(preview.message);
  expect(preview.models?.rows.length).toBe(7);
  expect(approveSetup(store, repo, inputs, preview.fingerprint, "alex", password, new Date())).toEqual({ ok: true });
  expect(store.phaseConfig(INSTALLATION_SCOPE, "build")?.model).toBe(SONNET);
  const project = await page(cookie, `/settings/models?scope=${encodeURIComponent(repo)}`);
  // Before the first catalogue check, the menu must keep the starter's exact ids and first-paint names.
  const build = project.steps.find(row => row.key === "build")!;
  const menu = pickerModels(stepModels(store, repo), build.effective);
  for (const item of [build.effective!, ...build.sizes.map(size => size.choice)]) {
    expect(item.label).not.toBe(item.model);
    expect(menu.filter(model => model.provider === "claude" && model.label === item.label).map(model => model.id)).toEqual([item.model]);
  }
  expect(project.steps.find(one => one.key === "build")).toMatchObject({ follows: "installation", effective: { model: SONNET },
    sizes: [{ key: "build-light", choice: { model: HAIKU } }, { key: "build-strong", choice: { model: OPUS } }] });
  expect(project.steps.find(one => one.key === "repair")).toMatchObject({
    follows: "build", own: null, effective: { model: SONNET, effort: null }, sizes: [],
  });
  expect(store.phaseConfig(repo, "build")).toBeNull(); // Sonnet 5.6 is what it inherits: no project row of its own
  // A second project's setup leaves the chosen installation alone.
  expect(previewSetup(store, repo, inputs)).toMatchObject({ ok: true, models: null });
});

async function saveSteps(cookie: string, view: ModelsView, steps: ModelsView["steps"]) {
  const body = new URLSearchParams({ csrf: view.csrf, scope: view.scope.value, digest: view.scope.digest, password, ...stepFields(steps) });
  const reply = await post({ cookie }, "/settings/models/agent", body);
  expect(reply.location).toMatch(/said=/);
}

test.each(["installation", "project"])("a sized setup's hidden strong planner moves with the edited plan at %s scope", async target => {
  const cookie = await login("alex", password);
  const initial = await page(cookie);
  // The actual startup rows, including equal routine and strong planners.
  const fields = Object.fromEntries(starterChange("claude").map(({ slot, to }) =>
    [slot.tier === "routine" ? slot.phase : `${slot.phase}-${slot.tier}`, to ? `${to.provider}|${to.model}` : "clear"]));
  expect((await post({ cookie }, "/settings/models/agent", new URLSearchParams({
    csrf: initial.csrf, scope: initial.scope.value, digest: initial.scope.digest, password, ...fields,
  }))).location).toMatch(/said=/);
  const path = target === "project" ? `/settings/models?scope=${encodeURIComponent(repo)}` : "/settings/models";
  const view = await page(cookie, path);
  const plan = view.steps.find(row => row.key === "plan")!;
  expect(plan.sizes).toHaveLength(0);
  expect(plan.slots[0]?.installation ?? plan.slots[0]?.own).toEqual(plan.effective);
  const choice = { provider: "claude", model: "custom-plan", label: "custom-plan", effort: "max" };
  await saveSteps(cookie, view, editStep(view.steps, "plan", choice));
  const candidates = resolveRouteCandidates(store, repo);
  if (!candidates.ok) throw Error(candidates.problem);
  const route = recommendRoute({ qualityMode: "default", evidence: [], publication: "none", overrides: [],
    candidates: candidates.candidates, size: { size: "large", risky: false, source: "heuristic", reason: "" } });
  expect(legOf(route, "plan")).toMatchObject({ model: choice.model, effort: choice.effort });
  expect(legOf(route, "build").model).toBe(OPUS);
});

test.each(["single", "steps"])("%s saves from empty and over a project's incompatible inherited repair, including repair-strong", async mode => {
  const cookie = await login("alex", password);
  const empty = await page(cookie);
  const claude = { provider: "claude", model: SONNET, label: SONNET, effort: "medium" };
  await saveSteps(cookie, empty, singleSteps(empty.steps, claude));
  const initial = await page(cookie);
  expect(isSingle(initial.steps)).toBe(true);
  const routine = editStep(initial.steps, "repair", claude);
  await saveSteps(cookie, initial, editStep(routine, "repair", { ...claude, model: OPUS, effort: "max" }, "repair-strong"));
  expect(store.phaseTierConfig(INSTALLATION_SCOPE, "repair", "strong")).toMatchObject({ model: OPUS, effort: "max" });
  const path = `/settings/models?scope=${encodeURIComponent(repo)}`;
  const view = await page(cookie, path);
  const build = { provider: "codex", model: "gpt-6-sol", label: "Sol", effort: "high" };
  const draft = mode === "single" ? singleSteps(view.steps, build) : editStep(view.steps, "build", build);
  await saveSteps(cookie, view, draft);
  const saved = await page(cookie, path);
  expect(stepFields(saved.steps)).toEqual(stepFields(draft));
  expect(isSingle(saved.steps)).toBe(mode === "single");
  expect(store.phaseConfig(repo, "repair")).toMatchObject({ provider: build.provider, model: build.model, effort: null });
  expect(store.phaseTierConfig(repo, "repair", "strong")).toMatchObject({ provider: build.provider, model: build.model });
});

test("menus load separately, share Threads' models and retain a saved id missing from the catalogue", async () => {
  const cookie = await login("alex", password);
  const short = await page(cookie);
  expect(short).not.toHaveProperty("models");
  const menus = (query: string, headers: Record<string, string> = { cookie }) =>
    serverRequest(server, `/settings/models/menus${query}`, { host, accept: "application/json", ...headers });
  const list = JSON.parse((await menus("")).body) as ModelsMenus;
  expect(list.scope).toBe(INSTALLATION_SCOPE);
  expect(list.custom).toContainEqual(expect.objectContaining({ provider: "opencode", steps: ["build", "repair"] }));
  expect(list.custom).toContainEqual(expect.objectContaining({ provider: "antigravity", steps: ["build", "repair"] }));
  expect(list.custom.some(one => one.provider === "gemini")).toBe(false);
  const shared = chatModels(store);
  expect(list.models.map(one => one.id)).toEqual(shared.map(one => one.id));
  for (const model of shared.filter(one => one.provider === "codex" || one.provider === "claude")) {
    expect(list.models).toContainEqual(expect.objectContaining({ provider: model.provider, id: model.id, label: model.label,
      efforts: model.efforts, defaultEffort: model.defaultEffort, steps: ["plan", "build", "repair", "review"] }));
  }
  // The menus are the page's own read: a bearer (an API token) and no session are refused.
  const minted = mintApiToken();
  store.createApiToken({ id: minted.id, account: "alex", name: "read", secretHash: minted.hash, access: "act", projects: null, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), by: "alex" }, new Date());
  expect([401, 403]).toContain((await menus("", { authorization: `Bearer ${minted.token}` })).status);
  expect((await menus("", {})).status).not.toBe(200);
  const save = new URLSearchParams({ csrf: short.csrf, digest: short.scope.digest, scope: INSTALLATION_SCOPE, build: "codex|archived-model", "build-effort": "high", password });
  expect((await post({ cookie }, "/settings/models/agent", save)).location).toMatch(/said=/);
  expect((JSON.parse((await menus("")).body) as ModelsMenus).models).toContainEqual(expect.objectContaining({ provider: "codex", id: "archived-model", efforts: ["high"] }));
  expect((await page(cookie)).steps.find(one => one.key === "build")?.own).toMatchObject({ model: "archived-model", effort: "high" });
});

test("saved custom Pi and attested Antigravity efforts agree before and after loading the picker", () => {
  const now = new Date();
  register(store, { name: "local", host: hostname(), capacity: 1, repos: [repo], now });
  const launch = launchOf(realpathSync(process.execPath), "");
  if ("problem" in launch) throw Error(launch.problem);
  store.recordAcpAttestation({ provider: "antigravity", runner: "local", launch, agent: { name: "agy", version: "1" },
    cliVersion: "1", models: ["gemini-4-neon"], checks: ["test"], recordedBy: "alex" }, now);
  store.setPhaseConfig(INSTALLATION_SCOPE, "build", "pi", "team/my-model", "alex", now);
  store.setPhaseTierConfig(INSTALLATION_SCOPE, "build", "strong", "antigravity", "gemini-4-neon", "alex", now);
  const { savedEfforts } = stepRows(store, INSTALLATION_SCOPE);
  const menu = stepModels(store);
  for (const [provider, id, levels] of [
    ["pi", "team/my-model", ["low", "medium", "high", "xhigh"]], ["antigravity", "gemini-4-neon", []],
  ] as const) {
    expect.soft(savedEfforts[`${provider}|${id}`]).toEqual(levels);
    expect.soft(menu.find(model => model.provider === provider && model.id === id)?.efforts).toEqual(levels);
  }
});

test("Gemini models route exclusively to Antigravity (agy) and migrate legacy saved Gemini CLI build/repair selections", () => {
  const now = new Date("2026-12-31T00:00:00Z");
  store.setPhaseConfig(INSTALLATION_SCOPE, "build", "gemini", "gemini-4-neon", "alex", now);
  store.setPhaseConfig(INSTALLATION_SCOPE, "plan", "gemini", "gemini-4-neon", "alex", now);
  expect(resolvePhaseAgent(store, "build", null, {})).toMatchObject({ok:true, spec:{provider:"antigravity",model:"gemini-4-neon"}});
  const geminiModels = stepModels(store, INSTALLATION_SCOPE).filter(one => one.agent === "Gemini");
  const id = chatModels(store).find(one => one.provider === "gemini")!.id;
  expect(geminiModels.filter(one => one.id === id)).toMatchObject([
    { provider: "antigravity", steps: ["build", "repair"] },
  ]);
  expect(geminiModels.some(one => one.provider === "gemini")).toBe(false);
  const rows = stepRows(store, INSTALLATION_SCOPE).steps;
  expect(rows.find(one => one.key === "build")?.effective).toMatchObject({ provider: "antigravity", model: "gemini-4-neon" });
  expect(rows.find(one => one.key === "plan")?.effective).toBeNull();
  store.clearPhaseConfig(INSTALLATION_SCOPE, "build");
  store.clearPhaseConfig(INSTALLATION_SCOPE, "plan");
});

test("Settings -> Models lists Gemini (antigravity), Pi and ACP agents, supports free-text model fallback, and moves repair-strong with build", async () => {
  const cookie = await login("alex", password);
  const wire = await serverRequest(server, "/engine/models", { host, cookie, accept: "application/json" });
  expect(Buffer.byteLength(wire.body)).toBeLessThanOrEqual(6510);
  const modelsJson = JSON.parse(wire.body) as {
    roles: { key: string; choices: { provider: string; label: string; models: { value: string; label: string }[] }[] }[];
  };
  const buildChoices = modelsJson.roles.find(one => one.key === "build")!.choices;
  expect(buildChoices.find(one => one.provider === "antigravity")?.label).toMatch(/^Gemini/);
  expect(buildChoices.some(one => one.provider === "gemini")).toBe(false);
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

  const html = await page(cookie);
  expect(html.steps.find(one => one.key === "review")?.own?.model).toBe("gpt-5.4");
  const csrf = html.csrf, digest = html.scope.digest;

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
  const csrf = html.csrf, digest = html.scope.digest;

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
    csrf: secBefore.csrf,
    digest: secBefore.scope.digest,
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
  const secAfter = await page(cookie);
  expect(secAfter.reroutable?.count).toBe(2);

  // Clicking "Re-route 2 tasks" requires step-up auth in Secure mode, then re-routes them and requires re-approval.
  const badReroute = await post({ cookie }, "/settings/models/apply", new URLSearchParams({
    csrf: secAfter.csrf,
    scope: INSTALLATION_SCOPE,
    reroute: "1",
    password: "wrong",
  }));
  expect(badReroute.location).toMatch(/problem=Enter your Toolroll password/);
  expect(approvalOf(store.getScope("t-sec-1")).approved).toBe(true);

  const okReroute = await post({ cookie }, "/settings/models/apply", new URLSearchParams({
    csrf: secAfter.csrf,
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
  expect((await page(cookie)).reroutable?.count).toBe(0);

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
    csrf: fastBefore.csrf,
    digest: fastBefore.scope.digest,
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

test("New task uses the project settings proof and starts only the displayed version", async () => {
  const cookie = await login("alex", password);
  const { csrf } = await page(cookie);
  const read = async () => JSON.parse((await serverRequest(server, "/engine/workflows/presets?newTask=1&project=" + encodeURIComponent(repo), { host, cookie })).body).newTask as ReturnType<typeof import("./new-task-workflows.js").newTaskWorkflows>;
  const initial = await read();
  const start = initial.choices.find(c => c.id === "bug-fix")!.start!;
  const change = (proof: string) => post({ cookie }, "/settings/models/agent", new URLSearchParams({
    csrf, password: proof, scope: repo, digest: initial.digest, "new-task": JSON.stringify({ all: false, starts: [start] }),
  }));
  expect((await change("")).location).toContain("problem=");
  expect((await read()).project).toEqual([]);
  expect((await change(password)).location).toContain("said=");
  expect((await change(password)).location).toContain("problem=");
  expect((await read()).project).toEqual(["bug-fix"]);
  const run = (preset: string) => post({ cookie }, "/tasks/add", new URLSearchParams({ csrf, title: "Round to cents", repo, plain: "1", preset }));
  expect((await run(start + "x")).status).toBe(400);
  expect((await run(start)).location).toMatch(/^\/flows\/\d+\?card=/);
  const [flow] = store.listFlows([repo]);
  const again = await read();
  const copy = again.choices.find(c => c.id === "bug-fix")!;
  expect(copy.workflow).toBe(String(flow!.id));
  expect((await run(copy.start!)).location).toContain("/flows/" + flow!.id + "?card=");
  const pick = again.choices.find(c => c.id === "saved-" + flow!.id)!.start!;
  store.archiveFlow(flow!.id, "alex", new Date("2026-12-29T00:00:00Z"));
  expect((await run(pick)).status).toBeGreaterThanOrEqual(400);
  expect(store.flowCards(flow!.id, false)).toHaveLength(2);
  expect(store.listTasks()).toEqual([]);
});

test.each([["auto", "auto"], ["auto", "crew"], ["dynamic", "auto"], ["dynamic", "crew"]] as const)(
  "on the web a project default of %s planning and %s chat never refuses a task or a workflow that didn't ask for it", async (planning, communication) => {
    const cookie = await login("alex", password);
    const { csrf } = await page(cookie);
    const read = async () => JSON.parse((await serverRequest(server, "/engine/workflows/presets?newTask=1&project=" + encodeURIComponent(repo), { host, cookie })).body).newTask as ReturnType<typeof import("./new-task-workflows.js").newTaskWorkflows>;
    expect((await post({ cookie }, "/settings/models/agent", new URLSearchParams({ csrf, password, scope: repo, digest: (await read()).digest,
      "new-task": JSON.stringify({ all: false, starts: [], setups: { project: { planning, communication } } }) }))).location).toContain("said=");
    expect((await read()).projectSetup).toEqual({ planning, communication });
    const add = (more: Record<string, string>) => post({ cookie }, "/tasks/add", new URLSearchParams({ csrf, title: "Round to cents", repo, plain: "1", ...more }));
    const once = { "filing-key": "a".repeat(32) };
    const filed = await add(once);
    expect(filed).toMatchObject({ status: 303, location: expect.stringMatching(/^\/t\//) });
    expect(await add(once)).toEqual(filed);
    expect(store.listTasks()).toHaveLength(1);
    expect((await add({ preset: "bug-fix" })).location).toMatch(/^\/flows\/\d+\?card=/);
    // Asked for by name, it is still refused.
    expect((await add({ planning: "dynamic" })).status).toBeGreaterThanOrEqual(400);
    expect((await add({ communication: "crew" })).status).toBe(409);
    expect(store.listTasks()).toHaveLength(1);
  });
