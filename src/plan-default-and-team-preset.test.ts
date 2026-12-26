/**
 * Slice B item 7: Plan-first default in fast mode when an explicit planner is configured, a mixed route
 * ("Opus plans -> Gemini Neon builds -> Codex reviews"), and mixed-tier repair inheritance (Codex round-2 finding).
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { INSTALLATION_SCOPE } from "./agentconfig.js";
import { prepareFastStart, type PasswordFacts } from "./fast-start.js";
import {
  applyModelChoices,
  checkScope,
  CODEX_FRONTIER,
  effectiveRoutes,
  GEMINI_NEON,
  HAIKU,
  OPUS,
  SLOTS,
  type ModelChange,
  rowAt,
  SONNET,
  stateDigest,
  type ModelAuthority,
} from "./model-choices.js";
import { defaultChainFor, hasExplicitPlanner, ownerMode, setOwnerMode } from "./owner-mode.js";
import { legOf, routeProblems } from "./phase-routing.js";
import { fileTaskProposal } from "./proposal.js";
import { register } from "./runner.js";
import { freshFacts, hashPassword, type FreshFacts } from "./scope.js";
import { createDecisionServer } from "./serve.js";
import { openStore, type Store } from "./store.js";
import { serverRequest } from "../test/server-request.js";

const NOW = new Date("2026-12-04T15:00:00.000Z");
const BIG = "Refactor the checkout flow across the payments and orders modules";
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  }).trim();

const FACTS: PasswordFacts = { passwordless: true, localOwner: false, freshAt: null, returnTo: "/" };
const liveSession = (name = "alex"): FreshFacts => ({
  actor: name,
  local: true,
  allowlisted: false,
  live: () => true,
  passwordAt: () => null,
  ssoReauthAt: () => null,
  ssoNow: () => null,
  consumeSsoNow: () => () => {},
  floor: () => 0,
  stamp: () => {},
});

let dir = "";
let repo = "";
let store: Store;
const password = "owner-password-1";

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "so-plan-team-")));
  repo = join(dir, "shop");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "app.ts"), "export const v = 1;\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  store = openStore(join(dir, "orders.db"));
  expect(store.bootstrapApproverIfNone("alex", hashPassword(password), NOW)).toEqual({ ok: true });
  store.upsertProject(repo, "shop", NOW);
  register(store, { name: "mac", host: "fixture", capacity: 4, repos: [repo], now: NOW, newToken: () => "tok" });
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function operator(): ModelAuthority {
  return {
    actor: "alex",
    generation: store.accountOf("alex")!.generation,
    method: "session",
    live: () => true,
  };
}

describe("plan-first default in fast mode (B7)", () => {
  test("fast mode with an explicit planner defaults new filings to plan-first; explicit choice wins; no planner keeps Solo just-code", async () => {
    expect(ownerMode(store, NOW)).toBe("fast");
    // No explicit planner configured yet -> Solo's just-code default applies.
    expect(hasExplicitPlanner(store, repo)).toBe(false);
    expect(defaultChainFor(store, repo, NOW)).toBe("just-code");
    const noPlanFiled = fileTaskProposal(store, { title: "Fix typo", repo, filedVia: "console" }, NOW);
    expect(noPlanFiled).toMatchObject({ ok: true, planning: false });

    // An installation planner (a starter route) never turns on the plan-first default...
    store.setPhaseConfig(INSTALLATION_SCOPE, "plan", "claude", OPUS, "alex", NOW);
    expect(hasExplicitPlanner(store, repo)).toBe(false);
    // ...a planner chosen for this project does. Configure it (Claude Opus) + routine builder.
    store.setPhaseConfig(repo, "plan", "claude", OPUS, "alex", NOW);
    store.setPhaseConfig(INSTALLATION_SCOPE, "build", "claude", SONNET, "alex", NOW);
    expect(hasExplicitPlanner(store, repo)).toBe(true);
    expect(defaultChainFor(store, repo, NOW)).toBe("plan-first");

    // New filing with default/auto planning plans first even for a short title.
    const planned = fileTaskProposal(store, { title: "Fix typo", repo, filedVia: "chat:claude" }, NOW);
    expect(planned).toMatchObject({ ok: true, planning: true });
    if (planned.ok) expect(store.lookupRef(planned.id)?.plan).toBe("requested");

    // Filing's own explicit choice (`planning: "skip"`) always wins.
    const skipped = fileTaskProposal(store, { title: "Fix typo", repo, planning: "skip", filedVia: "console" }, NOW);
    expect(skipped).toMatchObject({ ok: true, planning: false });

    // prepareFastStart skips Solo's just-code when planFirst is omitted in fast mode with an explicit planner...
    const omitted = await freshFacts.run(liveSession(), () =>
      prepareFastStart(store, { actor: "alex", repo, title: BIG, via: "console", password: FACTS }, NOW),
    );
    expect(omitted).toMatchObject({ eligible: false });

    // ...and honors an explicit opt-out (`planFirst: false`).
    const optOut = await freshFacts.run(liveSession(), () =>
      prepareFastStart(store, { actor: "alex", repo, title: BIG, via: "console", password: FACTS, planFirst: false }, NOW),
    );
    expect(optOut).toMatchObject({ eligible: true });
  });

  test("console /tasks/new and /engine/hello reflect plan-first default when planner is set", async () => {
    store.setPhaseConfig(repo, "plan", "claude", OPUS, "alex", NOW);
    store.setPhaseConfig(INSTALLATION_SCOPE, "build", "antigravity", GEMINI_NEON, "alex", NOW);
    const server = createDecisionServer({
      store,
      evidenceRoot: join(dir, "evidence"),
      repo,
      configDir: join(dir, "config"),
      allowedHosts: ["127.0.0.1:49153"],
    });
    try {
      const login = await serverRequest(
        server,
        "/login",
        { origin: "http://127.0.0.1:49153", host: "127.0.0.1:49153", "content-type": "application/x-www-form-urlencoded" },
        { method: "POST", body: new URLSearchParams({ name: "alex", token: password }).toString() },
      );
      const cookie = login.headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
      const hello = await serverRequest(server, "/engine/hello", { host: "127.0.0.1:49153", cookie });
      expect(JSON.parse(hello.body)).toMatchObject({ mode: "solo", defaultChain: "plan-first" });

      const form = await serverRequest(server, "/tasks/new", { host: "127.0.0.1:49153", cookie });
      expect(form.status).toBe(200);
      expect(form.body).toContain('"planOn":true');

      store.setPhaseConfig(INSTALLATION_SCOPE, "build", "claude", SONNET, "alex", NOW);
      // A refused filing, a preview and an actual filing are distinct replies to the same composer.
      const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(form.body)![1]!;
      const send = (values: Record<string, string>) => serverRequest(server, "/tasks/add", {
        host: "127.0.0.1:49153", origin: "http://127.0.0.1:49153", cookie, "content-type": "application/x-www-form-urlencoded", "x-toolroll-act": "file-task",
      }, { method: "POST", body: new URLSearchParams({ csrf, repo, "planning-policy": "choice", ...values }).toString() });
      const refused = await send({ title: "", "plan-first": "1" });
      expect(refused.status).toBe(400);
      expect(JSON.parse(refused.body)).toMatchObject({ outcome: "refused", words: expect.any(String) });
      const review = await send({ title: BIG });
      expect(JSON.parse(review.body)).toMatchObject({ kind: "fast-start", title: BIG, preview: expect.any(String), digest: expect.any(String), terms: expect.any(Array) });
      const draft = { title: BIG, "plan-first": "1", "filing-key": "a".repeat(32) };
      const filed = await send(draft);
      expect(JSON.parse(filed.body)).toMatchObject({ outcome: "filed", task: expect.any(String), problem: null });
      // The first response is lost. The same draft gets the same receipt, with no second task.
      const retry = await send(draft);
      expect(JSON.parse(retry.body)).toEqual(JSON.parse(filed.body));
      expect((await send({ ...draft, title: "Different request" })).status).toBe(409);
      expect(store.handle.prepare("SELECT count(*) AS n FROM task WHERE title = ?").get(BIG)?.["n"]).toBe(1);
      // A separate draft from the Mac gets its own task. Losing the redirect is safe too.
      const mac = () => serverRequest(server, "/tasks/add", {
        host: "127.0.0.1:49153", origin: "http://127.0.0.1:49153", cookie, "content-type": "application/x-www-form-urlencoded",
        "x-toolroll-act": "in-place", "x-toolroll-client": "terminal", accept: "application/json",
      }, { method: "POST", body: new URLSearchParams({
        csrf, repo, ...draft, "planning-policy": "choice", plain: "1", "filing-key": "b".repeat(32),
        goal: "Round only the final total.", acceptance: "What the description asks for is done. | manual-review",
      }).toString() });
      const other = await mac();
      expect(other.status).toBe(303);
      expect(other.headers.get("location")).toMatch(/^\/t\//);
      expect((await mac()).headers.get("location")).toBe(other.headers.get("location"));
      expect(store.handle.prepare("SELECT count(*) AS n FROM task WHERE title = ?").get(BIG)?.["n"]).toBe(2);
      // Canvas retries by batch ID. Its proposal receipt must produce the same filing result.
      const canvas = { id: "canvas-" + "c".repeat(32), title: "Align the filters", plain: "1",
        goal: "Align the filters on mobile.", acceptance: "Check the alignment. | manual-review" };
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(JSON.parse((await send(canvas)).body)).toEqual({ outcome: "filed", task: canvas.id, problem: null });
      }
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

const mixed = (): ModelChange[] => SLOTS.map(slot => ({
  slot, to: slot.phase === "plan" ? { provider: "claude", model: OPUS }
    : slot.phase === "review" ? { provider: "codex", model: CODEX_FRONTIER }
    : slot.phase === "build" ? { provider: "antigravity", model: GEMINI_NEON } : null,
}));

describe("Mixed agents and mixed-tier repair inheritance (B7 + Codex round-2)", () => {
  test("One save sets Opus plans -> Gemini Neon builds -> Codex reviews across every tier and clears stale repair rows in one transaction", () => {
    // Seed old Claude rows including explicit repair and repair-strong rows.
    store.setPhaseConfig(INSTALLATION_SCOPE, "plan", "claude", SONNET, "alex", NOW);
    store.setPhaseConfig(INSTALLATION_SCOPE, "build", "claude", SONNET, "alex", NOW);
    store.setPhaseConfig(INSTALLATION_SCOPE, "repair", "claude", HAIKU, "alex", NOW);
    store.setPhaseTierConfig(INSTALLATION_SCOPE, "repair", "strong", "claude", OPUS, "alex", NOW);
    store.setPhaseConfig(INSTALLATION_SCOPE, "review", "claude", SONNET, "alex", NOW);

    const applied = applyModelChoices(
      store,
      {
        scope: INSTALLATION_SCOPE,
        change: mixed(), followRepair: true,
        expected: { state: stateDigest(store, INSTALLATION_SCOPE) },
        strict: true,
        knownProject: () => false,
      },
      operator(),
      NOW,
    );
    expect(applied).toMatchObject({ ok: true });
    expect(checkScope(store, null)).toEqual({ kind: "ok" });
    expect(rowAt(store, INSTALLATION_SCOPE, { phase: "repair", tier: "routine" })).toBeNull();
    expect(rowAt(store, INSTALLATION_SCOPE, { phase: "repair", tier: "strong" })).toBeNull();

    const effective = effectiveRoutes(store, null, { rules: false });
    expect(effective.ok).toBe(true);
    if (effective.ok) {
      for (const { label, route } of effective.routes) {
        expect(routeProblems(route), label).toEqual([]);
        expect(legOf(route, "plan"), label).toMatchObject({ provider: "claude", model: OPUS });
        expect(legOf(route, "build"), label).toMatchObject({ provider: "antigravity", model: GEMINI_NEON });
        expect(legOf(route, "repair"), label).toMatchObject({ provider: "antigravity", model: GEMINI_NEON, problem: null });
        expect(legOf(route, "review"), label).toMatchObject({ provider: "codex", model: CODEX_FRONTIER });
      }
    }
  });

  test("A project save overrides inherited installation repair rows in one transaction", () => {
    store.setPhaseConfig(INSTALLATION_SCOPE, "plan", "claude", OPUS, "alex", NOW);
    store.setPhaseConfig(INSTALLATION_SCOPE, "build", "claude", SONNET, "alex", NOW);
    store.setPhaseConfig(INSTALLATION_SCOPE, "repair", "claude", HAIKU, "alex", NOW);
    store.setPhaseTierConfig(INSTALLATION_SCOPE, "repair", "strong", "claude", OPUS, "alex", NOW);
    store.setPhaseConfig(INSTALLATION_SCOPE, "review", "claude", OPUS, "alex", NOW);

    const applied = applyModelChoices(
      store,
      {
        scope: repo,
        change: mixed(), followRepair: true,
        expected: { state: stateDigest(store, repo) },
        strict: true,
        knownProject: candidate => candidate === repo,
      },
      operator(),
      NOW,
    );
    expect(applied).toMatchObject({ ok: true });
    expect(checkScope(store, repo)).toEqual({ kind: "ok" });
    expect(rowAt(store, repo, { phase: "repair", tier: "routine" })).toEqual({ provider: "antigravity", model: GEMINI_NEON, effort: null });
    expect(rowAt(store, repo, { phase: "repair", tier: "strong" })).toEqual({ provider: "antigravity", model: GEMINI_NEON, effort: null });
  });

  test("mixed tiers stay valid when switching routine build while light/strong builders remain on another provider (Codex round-2)", () => {
    // Installation has Claude across all tiers plus explicit Claude repair and repair-strong.
    store.setPhaseConfig(INSTALLATION_SCOPE, "plan", "claude", OPUS, "alex", NOW);
    store.setPhaseTierConfig(INSTALLATION_SCOPE, "build", "light", "claude", HAIKU, "alex", NOW);
    store.setPhaseConfig(INSTALLATION_SCOPE, "build", "claude", SONNET, "alex", NOW);
    store.setPhaseTierConfig(INSTALLATION_SCOPE, "build", "strong", "claude", OPUS, "alex", NOW);
    store.setPhaseConfig(INSTALLATION_SCOPE, "repair", "claude", HAIKU, "alex", NOW);
    store.setPhaseTierConfig(INSTALLATION_SCOPE, "repair", "strong", "claude", OPUS, "alex", NOW);
    store.setPhaseConfig(INSTALLATION_SCOPE, "review", "codex", CODEX_FRONTIER, "alex", NOW);

    // Switching routine build to Antigravity Neon with followRepair clears routine repair to inherit so light
    // (Claude Haiku), routine (Antigravity Neon) and strong (Claude Opus) all stay valid with repair following each tier.
    const switched = applyModelChoices(
      store,
      {
        scope: INSTALLATION_SCOPE,
        change: [{ slot: { phase: "build", tier: "routine" }, to: { provider: "antigravity", model: GEMINI_NEON } }],
        expected: { state: stateDigest(store, INSTALLATION_SCOPE) },
        strict: true,
        knownProject: () => false,
        followRepair: true,
      },
      operator(),
      NOW,
    );
    expect(switched).toMatchObject({ ok: true });
    expect(rowAt(store, INSTALLATION_SCOPE, { phase: "repair", tier: "routine" })).toBeNull();
    expect(checkScope(store, null)).toEqual({ kind: "ok" });

    // A project inheriting a mixed route can also mix a single tier (e.g., Claude Haiku for small tasks) cleanly.
    const effective = effectiveRoutes(store, null, { rules: false });
    expect(effective.ok).toBe(true);
    if (effective.ok) {
      const byLabel = Object.fromEntries(effective.routes.map(one => [one.label, one.route]));
      for (const { label, route } of effective.routes) expect(routeProblems(route), label).toEqual([]);
      expect(legOf(byLabel["small"]!, "build")).toMatchObject({ provider: "claude", model: HAIKU });
      expect(legOf(byLabel["small"]!, "repair")).toMatchObject({ provider: "claude", model: HAIKU, problem: null });
      expect(legOf(byLabel["routine"]!, "build")).toMatchObject({ provider: "antigravity", model: GEMINI_NEON });
      expect(legOf(byLabel["routine"]!, "repair")).toMatchObject({ provider: "antigravity", model: GEMINI_NEON, problem: null });
      expect(legOf(byLabel["large"]!, "build")).toMatchObject({ provider: "claude", model: OPUS });
      expect(legOf(byLabel["large"]!, "repair")).toMatchObject({ provider: "claude", model: OPUS, problem: null });
    }
  });

  test("Settings -> Models saves a mixed route without password in fast mode", async () => {
    setOwnerMode(store, "fast", "alex", NOW);
    const server = createDecisionServer({
      store,
      evidenceRoot: join(dir, "evidence"),
      repo,
      configDir: join(dir, "config"),
      allowedHosts: ["127.0.0.1:49153"],
    });
    try {
      const login = await serverRequest(
        server,
        "/login",
        { origin: "http://127.0.0.1:49153", host: "127.0.0.1:49153", "content-type": "application/x-www-form-urlencoded" },
        { method: "POST", body: new URLSearchParams({ name: "alex", token: password }).toString() },
      );
      const cookie = login.headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
      const page = await serverRequest(server, "/tasks/new", { host: "127.0.0.1:49153", cookie });
      expect(page.status).toBe(200);
      const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(page.body)![1]!;
      const digest = stateDigest(store, INSTALLATION_SCOPE);
      const fields = Object.fromEntries(mixed().map(({ slot, to }) => [slot.tier === "routine" ? slot.phase : `${slot.phase}-${slot.tier}`, to ? `${to.provider}|${to.model}` : "clear"]));
      const apply = await serverRequest(
        server,
        "/settings/models/agent",
        { origin: "http://127.0.0.1:49153", host: "127.0.0.1:49153", cookie, "content-type": "application/x-www-form-urlencoded" },
        { method: "POST", body: new URLSearchParams({ csrf, scope: INSTALLATION_SCOPE, ...fields, digest, password: "" }).toString() },
      );
      expect(apply.status).toBe(303);
      expect(store.phaseConfig(INSTALLATION_SCOPE, "review")).toMatchObject({ provider: "codex", model: CODEX_FRONTIER });
      expect(store.phaseConfig(INSTALLATION_SCOPE, "build")).toMatchObject({ provider: "antigravity", model: GEMINI_NEON });
      } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
