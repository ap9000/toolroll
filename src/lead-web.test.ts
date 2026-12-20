import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { openQuietWorld, type QuietWorld } from "../test/quiet-world.js";
import { clearGitHubPublicCache } from "./github-public.js";
import { LEAD_CONTRACT } from "./lead-contract.js";
import { executeLeadTool, findLeadTools, type LeadToolContext } from "./lead-tools.js";
import { runLeadWebTool } from "./lead-web.js";
import { answeredWords, callWords, phrase } from "./lead-words.js";
import { verifyApproverStanding, type VerifiedApprover } from "./principal.js";
import { addApprover } from "./scope.js";
import {
  LEAD_WEB_SEARCH_ACTION,
  LEAD_WEB_SEARCH_FACT,
  leadWebSearchOn,
  leadWebSearchSetting,
  openStore,
  setLeadWebSearch,
  type Store,
} from "./store.js";
import { readableFrom } from "./web-research.js";

const T0 = new Date("2026-12-20T12:00:00Z");
const PUBLIC_LOOKUP = async () => ["93.184.216.34"];

describe("Lead web search setting, tools, capabilities, contract, and work rows", () => {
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

  test("Search the web defaults off, fails closed on corrupt row, requires instance operator, and audits changes", () => {
    expect(leadWebSearchOn(store)).toBe(false);
    expect(leadWebSearchSetting(store)).toEqual({ enabled: false, updatedBy: null, updatedAt: null });

    // Corrupt row fails closed.
    store.handle
      .prepare("INSERT OR REPLACE INTO installation_fact (key, value, created_at) VALUES (?, ?, ?)")
      .run(LEAD_WEB_SEARCH_FACT, "{broken-json", T0.toISOString());
    expect(leadWebSearchOn(store)).toBe(false);

    // Project-limited account cannot toggle installation-wide Search the web.
    const scopedAdded = addApprover(store, "scoped", T0, { name: "alex", token: alexToken });
    if (!scopedAdded.ok) throw new Error(scopedAdded.reason);
    store.setAccountProjects("scoped", [repo], "alex", T0);
    expect(setLeadWebSearch(store, true, "scoped", T0)).toMatchObject({ ok: false });
    expect(leadWebSearchOn(store)).toBe(false);

    // Instance operator can turn it on and off, and each change is audited in action_ledger.
    expect(setLeadWebSearch(store, true, "alex", T0)).toEqual({ ok: true, enabled: true, changed: true });
    expect(leadWebSearchOn(store)).toBe(true);
    expect(leadWebSearchSetting(store)).toEqual({ enabled: true, updatedBy: "alex", updatedAt: T0.toISOString() });

    const t1 = new Date(T0.getTime() + 5_000);
    expect(setLeadWebSearch(store, false, "alex", t1)).toEqual({ ok: true, enabled: false, changed: true });
    expect(setLeadWebSearch(store, false, "alex", t1)).toEqual({ ok: true, enabled: false, changed: false });
    expect(leadWebSearchOn(store)).toBe(false);

    const ledger = store.handle
      .prepare("SELECT actor, action, outcome, detail FROM action_ledger WHERE action = ? ORDER BY id ASC")
      .all(LEAD_WEB_SEARCH_ACTION) as { actor: string; action: string; outcome: string; detail: string }[];
    expect(ledger).toHaveLength(2);
    expect(ledger[0]).toMatchObject({
      actor: "alex",
      action: LEAD_WEB_SEARCH_ACTION,
      outcome: "on",
      detail: "Search the web: off → on",
    });
    expect(ledger[1]).toMatchObject({
      actor: "alex",
      action: LEAD_WEB_SEARCH_ACTION,
      outcome: "off",
      detail: "Search the web: on → off",
    });
  });

  test("while off, all three tools run nothing, explain how to turn it on, and show_control lead works", async () => {
    let called = 0;
    const toolCtx = ctx();
    const deps = {
      search: {
        runner: async () => {
          called += 1;
          return { code: 0, signal: null, stdout: "", stderr: "", timedOut: false, notFound: false };
        },
        claudeToken: () => "test-access-token",
        locate: () => "/bin/claude",
      },
      http: {
        lookup: PUBLIC_LOOKUP,
        transport: async () => {
          called += 1;
          return { statusCode: 200, headers: { "content-type": "text/plain" }, body: readableFrom("hi"), destroy: () => {} };
        },
      },
    };

    for (const [name, args] of [
      ["search_web", { question: "Latest Node LTS" }],
      ["read_web_page", { url: "https://nodejs.org/en" }],
      ["read_github", { repo: "nodejs/node", what: "commits" }],
    ] as const) {
      const asyncRes = await runLeadWebTool(toolCtx, name, { ...args }, deps);
      expect(asyncRes.ok, name).toBe(true);
      if (asyncRes.ok) {
        expect(asyncRes.body).toMatchObject({
          enabled: false,
          setting: "Search the web",
          control: "lead",
          message: expect.stringMatching(/Settings → Lead.*show_control/i),
        });
      }
      const syncRes = executeLeadTool(toolCtx, name, { ...args });
      expect(syncRes.ok, name).toBe(true);
      if (syncRes.ok) {
        expect(syncRes.body).toMatchObject({ enabled: false, control: "lead" });
      }
    }
    expect(called).toBe(0);

    // Lead offers the switch with the existing show_control mechanism.
    const control = executeLeadTool(ctx({ draft: () => 9 }), "show_control", { control: "lead" });
    expect(control).toMatchObject({ ok: true, body: { card: 9, label: "Name your lead" } });
  });

  test("find_tools discovers all three web tools, get_capabilities reports webSearch, and LEAD_CONTRACT guides outside-world search", () => {
    expect(findLeadTools("search the web").map(one => one.name)).toContain("search_web");
    expect(findLeadTools("read web page url").map(one => one.name)).toContain("read_web_page");
    expect(findLeadTools("github commits releases").map(one => one.name)).toContain("read_github");

    const capsOff = executeLeadTool(ctx(), "get_capabilities", {});
    expect(capsOff.ok).toBe(true);
    if (capsOff.ok) {
      expect((capsOff.body as Record<string, unknown>)["webSearch"]).toMatchObject({
        name: "Search the web",
        state: "Off",
        ok: false,
        link: "lead",
      });
    }

    setLeadWebSearch(store, true, "alex", T0);
    const capsOn = executeLeadTool(ctx(), "get_capabilities", {});
    expect(capsOn.ok).toBe(true);
    if (capsOn.ok) {
      expect((capsOn.body as Record<string, unknown>)["webSearch"]).toMatchObject({
        name: "Search the web",
        state: "On",
        ok: true,
        link: null,
      });
    }

    expect(LEAD_CONTRACT).toContain("search_web");
    expect(LEAD_CONTRACT).toContain("read_web_page");
    expect(LEAD_CONTRACT).toContain("read_github");
    expect(LEAD_CONTRACT).toContain("show_control lead");
    expect(LEAD_CONTRACT).toMatch(/never say you can't search/i);
  });

  test("work rows read 'Searched the web for …', 'Read “commits in owner/repo”', and hide subjects when off", () => {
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

    const offSearch = answeredWords("search_web", { enabled: false, question: "should-not-show" });
    expect(offSearch.subject).toBeUndefined();
    expect(offSearch.found).toBe("off in Settings");
  });

  test("executeLeadTool preserves public URLs and 12-char GitHub commit SHAs through leadView scrubbing", async () => {
    setLeadWebSearch(store, true, "alex", T0);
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

describe("Settings → Lead web search switch over HTTP", () => {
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

  test("GET /settings/lead renders Search the web off by default, and POST toggles it on and off with audit trail", async () => {
    const initial = await world.send("/settings/lead", "GET", { cookie });
    expect(initial.status).toBe(200);
    expect(initial.body).toContain("Search the web");
    expect(initial.body).toContain("Turn on");
    expect(leadWebSearchOn(world.store)).toBe(false);

    // Invalid enabled value is refused with 400.
    const bad = await world.post("/settings/lead/quick", cookie, { csrf, setting: "web", enabled: "maybe" });
    expect(bad.status).toBe(400);
    expect(leadWebSearchOn(world.store)).toBe(false);

    // Turn on.
    const on = await world.post("/settings/lead/quick", cookie, { csrf, setting: "web", enabled: "on" });
    expect(on.status).toBe(303);
    expect(on.headers["location"]).toBe("/settings/lead?saved=web#lead-web");
    expect(leadWebSearchOn(world.store)).toBe(true);

    const afterOn = await world.send("/settings/lead?saved=web", "GET", { cookie });
    expect(afterOn.status).toBe(200);
    expect(afterOn.body).toContain("Turn off");
    expect(afterOn.body).toContain("Saved.");

    // Turn back off.
    const off = await world.post("/settings/lead/quick", cookie, { csrf, setting: "web", enabled: "off" });
    expect(off.status).toBe(303);
    expect(leadWebSearchOn(world.store)).toBe(false);

    const rows = world.store.handle
      .prepare("SELECT actor, outcome FROM action_ledger WHERE action = ? ORDER BY id ASC")
      .all(LEAD_WEB_SEARCH_ACTION);
    expect(rows).toHaveLength(2);
  });
});
