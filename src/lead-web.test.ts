import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { openQuietWorld, type QuietWorld } from "../test/quiet-world.js";
import { CHAT_ACTION_PARITY } from "./chat-channel.js";
import { clearGitHubPublicCache } from "./github-public.js";
import { LEAD_CONTRACT } from "./lead-contract.js";
import { executeLeadTool, findLeadTools, LEAD_TOOLS, type LeadToolContext } from "./lead-tools.js";
import { runLeadWebTool } from "./lead-web.js";
import { answeredWords, callWords, phrase } from "./lead-words.js";
import { verifyApproverStanding, type VerifiedApprover } from "./principal.js";
import { addApprover } from "./scope.js";
import { leadQuickAnswersOn, openStore, type Store } from "./store.js";
import { readableFrom } from "./web-research.js";

const T0 = new Date("2026-12-20T12:00:00Z");
const PUBLIC_LOOKUP = async () => ["93.184.216.34"];

describe("Lead web search tools, capabilities, standing checks, contract, and work rows", () => {
  let dir: string;
  let repo: string;
  let store: Store;
  let alexToken: string;
  let who: VerifiedApprover;

  beforeEach(() => {
    clearGitHubPublicCache();
    dir = mkdtempSync(join(tmpdir(), "so-lead-web-test-"));
    repo = join(dir, "demo-app");
    mkdirSync(repo, { recursive: true });
    store = openStore(join(dir, "orders.db"));
    const added = addApprover(store, "alex", T0);
    if (!added.ok) throw new Error(added.reason);
    alexToken = added.token;
    const verified = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repo]);
    if (!verified.ok) throw new Error(verified.reason);
    who = verified.who;
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function ctx(extra: Partial<LeadToolContext> = {}): LeadToolContext {
    return {
      store,
      who,
      now: T0,
      draft: () => 1,
      step: 1,
      readDecisions: new Map(),
      integrations: () => [],
      authMode: () => "subscription",
      ...extra,
    };
  }

  test("web search, page reading, and GitHub reading are always on by default and ignore any old lead-web-search row", async () => {
    // Even if an older installation saved a disabled or corrupt `lead-web-search` fact, it is ignored.
    store.handle
      .prepare("INSERT OR REPLACE INTO installation_fact (key, value, created_at) VALUES (?, ?, ?)")
      .run("lead-web-search", JSON.stringify({ enabled: false, updatedBy: "alex", updatedAt: T0.toISOString() }), T0.toISOString());

    let searches = 0;
    const deps = {
      completedSearches: new Map(),
      search: {
        runner: async () => {
          searches++;
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Node 22 LTS. https://nodejs.org" }),
            stderr: "",
            timedOut: false,
            notFound: false,
          };
        },
        claudeToken: () => "test-access-token",
        locate: (bin: string) => (bin === "claude" ? "/bin/claude" : null),
        lookup: PUBLIC_LOOKUP,
      },
      http: {
        lookup: PUBLIC_LOOKUP,
        transport: async (req: { url: URL }) => {
          if (req.url.hostname === "api.github.com") {
            return {
              statusCode: 200,
              headers: { "content-type": "application/json" },
              body: readableFrom(JSON.stringify([{ sha: "0123456789ab", commit: { message: "Initial" } }])),
              destroy: () => {},
            };
          }
          return {
            statusCode: 200,
            headers: { "content-type": "text/plain" },
            body: readableFrom("Public page text"),
            destroy: () => {},
          };
        },
      },
    };

    const searchRes = await runLeadWebTool(ctx(), "search_web", { question: "Latest Node LTS" }, deps);
    expect(searchRes).toMatchObject({ ok: true, body: { enabled: true, searcher: "claude" } });

    const repeated = await runLeadWebTool(ctx(), "search_web", { question: "Latest Node LTS" }, deps);
    expect(repeated).toMatchObject({ ok: true, body: { reused: true, sources: expect.any(Array) } });
    expect(searches).toBe(1);
    const stopped = await runLeadWebTool(ctx(), "search_web", { question: "Latest Node LTS" }, { ...deps, signal: AbortSignal.abort() });
    expect(stopped.ok).toBe(false);
    expect(searches).toBe(1);

    const fresh = await runLeadWebTool(ctx(), "search_web", { question: "Latest Node LTS" }, { ...deps, completedSearches: new Map() });
    expect(fresh).toEqual(searchRes);
    expect(searches).toBe(2);

    const pageRes = await runLeadWebTool(ctx(), "read_web_page", { url: "https://nodejs.org/en" }, deps);
    expect(pageRes).toMatchObject({ ok: true, body: { enabled: true, finalUrl: "https://nodejs.org/en" } });

    const ghRes = await runLeadWebTool(ctx(), "read_github", { repo: "nodejs/node", what: "commits" }, deps);
    expect(ghRes).toMatchObject({ ok: true, body: { enabled: true, repo: "nodejs/node", what: "commits" } });
  });

  test("stillAllowed refuses and drops results when the person's access is revoked or the turn stops, without 'turned off' wording", async () => {
    const samAdded = addApprover(store, "sam", T0, { name: "alex", token: alexToken });
    if (!samAdded.ok) throw new Error(samAdded.reason);
    const samVerified = verifyApproverStanding(store, "sam", store.accountOf("sam")!.generation, [repo]);
    if (!samVerified.ok) throw new Error(samVerified.reason);
    const sam = samVerified.who;

    // 1. Running turn stops mid-flight -> result is dropped.
    const credentialKey = "sub:claude-subscription";
    const sessionId = store.mintLeadSession(
      {
        approver: sam.name,
        approverGeneration: sam.generation,
        credentialKey,
        ceilingMicrousd: 1_000_000,
        ceilingDigest: sam.ceilingDigest,
        termsDigest: "t".repeat(64),
      },
      T0,
    );
    const { thread } = store.openLeadThread(sam.name, sam, T0);
    const opened = store.openLeadTurn(
      {
        approver: sam.name,
        session: sessionId,
        thread: thread.id,
        credentialKey,
        reservedMicrousd: 0,
        dailyTurns: 0,
        weeklyCeilingMicrousd: 1_000_000,
        deadlineMs: 60_000,
        principal: sam,
      },
      T0,
    );
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const turnId = opened.id;
    const started = store.startLeadTurn(turnId, T0);
    expect(started.ok).toBe(true);

    const stoppedTurnRes = await runLeadWebTool(
      ctx({ who: sam, thread: thread.id, turn: turnId }),
      "read_web_page",
      { url: "https://public.example/doc" },
      {
        http: {
          lookup: PUBLIC_LOOKUP,
          transport: async () => {
            store.failLiveLeadTurnsFor(sam.name, "stopped", T0, false, turnId);
            return { statusCode: 200, headers: { "content-type": "text/plain" }, body: readableFrom("SHOULD_NOT_RETURN"), destroy: () => {} };
          },
        },
      },
    );
    expect(stoppedTurnRes.ok).toBe(false);
    expect(JSON.stringify(stoppedTurnRes)).not.toContain("SHOULD_NOT_RETURN");
    if (!stoppedTurnRes.ok) {
      expect(stoppedTurnRes.message.toLowerCase()).not.toContain("turned off");
      expect(stoppedTurnRes.message).toMatch(/access|ended/i);
    }

    // 2. Revoking the person's account blocks before running AND drops precomputed results in executeLeadTool.
    expect(store.revokeAccount("sam", "alex", T0)).toMatchObject({ ok: true });
    let ran = 0;
    const blocked = await runLeadWebTool(
      ctx({ who: sam }),
      "read_web_page",
      { url: "https://public.example/doc" },
      {
        http: {
          lookup: PUBLIC_LOOKUP,
          transport: async () => {
            ran += 1;
            return { statusCode: 200, headers: { "content-type": "text/plain" }, body: readableFrom("nope"), destroy: () => {} };
          },
        },
      },
    );
    expect(ran).toBe(0);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.message.toLowerCase()).not.toContain("turned off");
    }

    const gated = executeLeadTool(
      ctx({ who: sam, webResult: { ok: true, body: { enabled: true, answer: "STALE_DATA", notice: "notice" } } }),
      "search_web",
      { question: "hello" },
    );
    expect(gated.ok).toBe(false);
    expect(JSON.stringify(gated)).not.toContain("STALE_DATA");
  });

  test("find_tools discovers all three web tools, get_capabilities always reports On, and descriptions never say to turn it on", () => {
    expect(findLeadTools("search the web").map(one => one.name)).toContain("search_web");
    expect(findLeadTools("read web page url").map(one => one.name)).toContain("read_web_page");
    expect(findLeadTools("github commits releases").map(one => one.name)).toContain("read_github");

    const caps = executeLeadTool(ctx(), "get_capabilities", {});
    expect(caps.ok).toBe(true);
    if (caps.ok) {
      expect((caps.body as Record<string, unknown>)["webSearch"]).toMatchObject({
        name: "Search the web",
        state: "On",
        ok: true,
        next: null,
        link: null,
      });
    }

    expect(LEAD_CONTRACT).toContain("search_web");
    expect(LEAD_CONTRACT).toContain("read_web_page");
    expect(LEAD_CONTRACT).toContain("read_github");
    expect(LEAD_CONTRACT).toMatch(/never say you can't search/i);
    expect(LEAD_CONTRACT).not.toMatch(/Search the web is off/i);

    for (const toolName of ["search_web", "read_web_page", "read_github"] as const) {
      const def = LEAD_TOOLS.find(one => one.name === toolName)!;
      expect(def.description, toolName).not.toMatch(/is off|If off|show_control lead|turn.*on/i);
      const parity = CHAT_ACTION_PARITY[toolName]!;
      expect(parity.how, toolName).not.toMatch(/when Search the web is on|Lead settings/i);
    }
  });

  test("work rows read 'Searched the web for …', 'Read “commits in owner/repo”', and have no 'off in Settings' state", () => {
    expect(phrase([callWords("search_web")], "doing")).toBe("Searching the web for an answer");
    expect(phrase([answeredWords("search_web", { enabled: true, question: "latest Node LTS" })], "did")).toBe(
      "Searched the web for “latest Node LTS”",
    );
    expect(phrase([answeredWords("read_web_page", { enabled: true, finalUrl: "https://nodejs.org/en/about" })], "did")).toBe(
      "Read “nodejs.org”",
    );
    expect(phrase([answeredWords("read_github", { enabled: true, repo: "nodejs/node", what: "commits" })], "did")).toBe(
      "Read “commits in nodejs/node”",
    );
    expect(phrase([answeredWords("read_github", { enabled: true, repo: "nodejs/node", what: "pulls" })], "did")).toBe(
      "Read “pull requests in nodejs/node”",
    );
    expect(answeredWords("search_web", { question: "node" }).found).toBeUndefined();
  });

  test("executeLeadTool preserves public URLs and 12-char GitHub commit SHAs through leadView scrubbing", async () => {
    const pre = await runLeadWebTool(
      ctx(),
      "read_github",
      { repo: "octo/demo", what: "commits" },
      {
        http: {
          lookup: PUBLIC_LOOKUP,
          transport: async () => ({
            statusCode: 200,
            headers: { "content-type": "application/json" },
            body: readableFrom(
              JSON.stringify([
                {
                  sha: "abcdef0123456789abcdef0123456789abcdef01",
                  html_url: "https://github.com/octo/demo/commit/abcdef0123456789abcdef0123456789abcdef01",
                  commit: { message: "Ship feature", author: { name: "Octo", date: "2026-12-19T10:00:00Z" } },
                  author: { login: "octocat" },
                },
              ]),
            ),
            destroy: () => {},
          }),
        },
      },
    );
    expect(pre.ok).toBe(true);
    const out = executeLeadTool(ctx({ webResult: pre }), "read_github", { repo: "octo/demo", what: "commits" });
    expect(out.ok).toBe(true);
    if (out.ok) {
      const body = out.body as { items: { sha: string; url: string }[] };
      expect(body.items[0]!.sha).toBe("abcdef012345");
      expect(body.items[0]!.url).toBe("https://github.com/octo/demo/commit/abcdef012345");
    }
  });
});

describe("Settings → Lead removes Search the web switch while keeping Quick answers", () => {
  let world: QuietWorld;
  let cookie: string;
  let csrf: string;

  beforeEach(async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("no network in this test");
    });
    world = await openQuietWorld(() => {});
    ({ cookie, csrf } = await world.signIn());
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await world.close();
  });

  test("GET /settings/lead omits Search the web and POST /settings/lead/quick keeps Quick answers working", async () => {
    const initial = await world.send("/settings/lead", "GET", { cookie });
    expect(initial.status).toBe(200);
    expect(initial.body).not.toContain("Search the web");
    expect(initial.body).not.toContain("lead-web");

    // Quick answers still toggles on and off cleanly.
    expect(leadQuickAnswersOn(world.store)).toBe(false);
    const on = await world.post("/settings/lead/quick", cookie, { csrf, enabled: "on" });
    expect(on.status).toBe(303);
    expect(on.headers["location"]).toBe("/settings/lead?saved=quick");
    expect(leadQuickAnswersOn(world.store)).toBe(true);

    // A stale setting=web field no longer branches to a web search setting or writes installation_fact.
    const stale = await world.post("/settings/lead/quick", cookie, { csrf, setting: "web", enabled: "off" });
    expect(stale.status).toBe(303);
    expect(stale.headers["location"]).toBe("/settings/lead?saved=quick");
    expect(leadQuickAnswersOn(world.store)).toBe(false);
    const fact = world.store.handle.prepare("SELECT value FROM installation_fact WHERE key = 'lead-web-search'").get();
    expect(fact).toBeUndefined();
  });
});
