/**
 * The console server: fleet chat, the lead's thread and scout digests —
 * the model drafts, the ceremony approves.
 */

import type { DecisionServer } from "./server/session.js";
import { createTestWorld } from "../test/test-world.js";
import { describe, test, expect, beforeEach } from "vitest";
import { sizingOn } from "../test/sizing-on.js";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync, readFileSync, writeFileSync } from "node:fs";
import { saveSlackCredentials } from "./slack-api.js";
import { mintApiToken } from "./api-tokens.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIFT_OLD_SUBSCRIPTION_TURN_DEFAULT_FACT, leadTimeoutNotice, openStore, type Store } from "./store.js";
import { addApprover, approvalOf, approve, propose } from "./scope.js";
import { createDecisionServer } from "./serve.js";
import { applyLiveDelta } from "./browser/live-delta.js";
import { parseWorkspaceText } from "./browser/workspace-client.js";
import { PersistentSessions } from "./server/session.js";
import { TURN_WALL_CLOCK_MS, type LeadProviderAnswer } from "./converse.js";
import { leadFailureText } from "./lead.js";
import { saveSubscriptionLead } from "./project-lead.js";
import { leadFollowStatus } from "./lead-follow.js";
import { presented, T0, workspaceOf, sealScopeFixture } from "../test/serve-kit.js";
import { TeamLeads } from './team-leads.js';
import { installFilingSizer } from "./task-sizing.js";
import type { TeamOperation, TeamResponse } from './team-contract.js';
import { htmlString } from "./html.js";

describe("fleet chat — the LLM drafts, the ceremony approves (v13)", () => {
  const T0 = new Date("2026-08-14T12:00:00.000Z");
  const w = createTestWorld({ approverAt: T0, serve: false });
  const { url, login } = w;
  let store: Store;
  let base: string;
  let approverToken: string;
  let evidenceRoot: string;
  let repoDir: string;
  let fetcherResult: () => Promise<Response>;
  let clockNow: Date;

  const csrfFrom = async (cookie: string): Promise<string> => {
    const html = await (await fetch(url("/chat"), { headers: { cookie } })).text();
    const match = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(html);
    if (match === null) throw new Error("no csrf on /chat");
    return match[1] as string;
  };

  const envelope = (reply: string, proposals: unknown[] = []) =>
    JSON.stringify({ chatEnvelope: 1, reply, proposals });

  const anthropicWrapper = (text: string) =>
    new Response(
      JSON.stringify({
        type: "message",
        content: [{ type: "text", text }],
        stop_reason: "end_turn",
        usage: { input_tokens: 500, output_tokens: 100 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );

  const settle = async (): Promise<void> => {
    for (let i = 0; i < 100; i++) {
      const busy = store.recentChatTurns("alex", 5).some(one => one.state === "queued" || one.state === "running");
      if (!busy) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error("turn never settled");
  };

  const boot = async (options: Record<string, unknown> = {}) => {
    await w.boot({ clock: () => clockNow, repo: repoDir, chatEnv: { ANTHROPIC_API_KEY: "sk-test-key" }, chatFetcher: (async () => fetcherResult()) as typeof fetch, ...options });
    base = w.base;
  };

  beforeEach(() => {
    ({ store, evidenceRoot, approverToken } = w);
    repoDir = w.dir("standing-orders-chat-repo-", true);
    clockNow = T0;
    fetcherResult = async () => anthropicWrapper(envelope("all quiet"));
    store.setChatConfig(
      { provider: "anthropic-api", model: "claude-sonnet-5", dailyTurns: 50, weeklyCeilingMicrousd: 25_000_000, priceInMicrousd: 2, priceOutMicrousd: 10 },
      "alex",
      T0,
    );
  });

  test("a demo database refuses chat outright", async () => {
    store.recordInstallationFact("demo", "1", T0);
    await boot();
    const cookie = await login();
    const html = await (await fetch(url("/chat"), { headers: { cookie } })).text();
    expect(html).toContain("Chat isn’t available in demo mode");
  });

  test("the whole loop: password-gated ask, reply, draft card, password-gated file through the door", async () => {
    fetcherResult = async () =>
      anthropicWrapper(
        envelope("One draft ready.", [
          { kind: "task", repoId: "r1", title: "Deflake the webhook test", goal: "Pin the clock in the retry test.", outOfScope: null, touches: [], acceptance: [{ id: "c1", statement: "The retry test's clock is pinned.", how: "Run it with the clock moved", evidence: ["check"] }] },
        ]),
      );
    await boot();
    const cookie = await login();
    const csrf = await csrfFrom(cookie);

    // No password (and the sign-in's remembered one forgotten: cockpit B2) → no turn.
    await w.post("/session/forget-password", cookie, { csrf, return: "/chat" });
    const refused = await w.post("/chat", cookie, { csrf, message: "anything stuck?" });
    expect(refused.headers.get("location") ?? "").toContain("password");
    expect(store.recentChatTurns("alex", 5)).toHaveLength(0);

    const asked = await w.post("/chat", cookie, { csrf, message: "anything stuck?", token: approverToken });
    expect(asked.status).toBe(303);
    await settle();
    const turn = store.recentChatTurns("alex", 1)[0];
    expect(turn?.state).toBe("answered");
    expect(turn?.settledMicrousd).toBe(500 * 2 + 100 * 10);

    const html = await (await fetch(url("/chat"), { headers: { cookie } })).text();
    expect(html).toContain("One draft ready.");
    expect(html).toContain("Deflake the webhook test");
    // Everything filing saves is on the card, the lines that say when it's done included.
    expect(html).toContain("The retry test's clock is pinned. (Run it with the clock moved)".replace("'", "&#x27;"));
    const fileAction = /action="(\/chat\/file\/[0-9a-f]{32})"/.exec(html)?.[1];
    if (fileAction === undefined) throw new Error("no file form");

    // Filing also takes the password; then the door files it UNAPPROVED.
    const filed = await w.post(fileAction, cookie, { csrf, token: approverToken });
    expect(filed.status).toBe(303);
    const where = filed.headers.get("location") as string;
    expect(where).toMatch(/^\/t\//);
    const taskId = where.slice(3);
    expect(store.getScope(taskId)?.approvedAt).toBeNull();
    expect(store.filedViaOf(taskId)).toBe("chat:anthropic-api");
    // The draft is spent: filing again 404s.
    const again = await w.post(fileAction, cookie, { csrf, token: approverToken });
    expect(again.status).toBe(404);
  });

  test("a credential-shaped message refuses BEFORE any row or request", async () => {
    let called = 0;
    fetcherResult = async () => {
      called++;
      return anthropicWrapper(envelope("x"));
    };
    await boot();
    const cookie = await login();
    const csrf = await csrfFrom(cookie);
    const posted = await w.post("/chat", cookie, { csrf, message: "my token is ghp_" + "a".repeat(36), token: approverToken });
    expect(posted.headers.get("location") ?? "").toContain("credential");
    expect(store.recentChatTurns("alex", 5)).toHaveLength(0);
    expect(called).toBe(0);
  });

  test("a malformed reply renders ONLY the static line, and script tags in replies stay inert", async () => {
    fetcherResult = async () => anthropicWrapper("here is my answer, no JSON");
    await boot();
    const cookie = await login();
    const csrf = await csrfFrom(cookie);
    await w.post("/chat", cookie, { csrf, message: "hello", token: approverToken });
    await settle();
    let html = await (await fetch(url("/chat"), { headers: { cookie } })).text();
    expect(html).toContain("malformed and was discarded");
    expect(html).not.toContain("here is my answer");

    fetcherResult = async () => anthropicWrapper(envelope('<script>alert(1)</script>'));
    const csrf2 = await csrfFrom(cookie);
    await w.post("/chat", cookie, { csrf: csrf2, message: "again", token: approverToken });
    await settle();
    html = await (await fetch(url("/chat"), { headers: { cookie } })).text();
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>alert");
  });

  test.each([true, false])("standalone overage keeps the full bill and stops the reply (valid content %s)", async valid => {
    store.setChatConfig({ provider: "openrouter-api", model: "openai/gpt-5", dailyTurns: 50, weeklyCeilingMicrousd: 1_000_000, priceInMicrousd: 2, priceOutMicrousd: 10 }, "alex", T0);
    fetcherResult = async () => Response.json({
      choices: valid ? [{ message: { content: envelope("over the limit") } }] : [],
      usage: { prompt_tokens: 100, completion_tokens: 20, cost: 1.2 },
    });
    await boot({ chatEnv: { OPENROUTER_API_KEY: "sk-or-v1-fleet-0000000000000000000000000" } });
    const cookie = await login();
    await w.post("/chat", cookie, { csrf: await csrfFrom(cookie), message: "hello", token: approverToken });
    await settle();
    const [turn] = store.recentChatTurns("alex", 1);
    expect(turn).toMatchObject({ state: "failed", failureReason: "over-budget", settledMicrousd: 1_200_000, unknownSpend: false });
    expect(store.chatWeeklySpendMicrousd(turn!.credentialKey, new Date(turn!.createdAt))).toBe(1_200_000);
  });

  test("fleet chat handles halted replies without showing partial text or losing usage", async () => {
    fetcherResult = async () =>
      new Response(
        JSON.stringify({
          type: "message",
          content: [{ type: "text", text: envelope("truncated reply that looks valid") }],
          stop_reason: "max_tokens",
          usage: { input_tokens: 200, output_tokens: 1_000 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    await boot();
    const cookie = await login();
    const csrf = await csrfFrom(cookie);
    await w.post("/chat", cookie, { csrf, message: "give a long report", token: approverToken });
    await settle();
    const cutTurn = store.recentChatTurns("alex", 1)[0];
    expect(cutTurn).toMatchObject({ state: "failed", failureReason: "over-cap", unknownSpend: false });
    let html = await (await fetch(url("/chat"), { headers: { cookie } })).text();
    expect(html).toMatch(/cut off/i);
    expect(html).not.toContain("truncated reply that looks valid");

    fetcherResult = async () =>
      new Response(
        JSON.stringify({
          type: "message",
          content: [{ type: "text", text: envelope("refused partial text") }],
          stop_reason: "refusal",
          usage: { input_tokens: 120, output_tokens: 20 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const csrf2 = await csrfFrom(cookie);
    await w.post("/chat", cookie, { csrf: csrf2, message: "declined ask", token: approverToken });
    await settle();
    const refTurn = store.recentChatTurns("alex", 1)[0];
    expect(refTurn).toMatchObject({ state: "failed", failureReason: "provider-error", unknownSpend: false });
    html = await (await fetch(url("/chat"), { headers: { cookie } })).text();
    expect(html).toMatch(/declined/i);
    expect(html).not.toContain("refused partial text");

    fetcherResult = async () => Response.json({
      type: "message", stop_reason: "schema_enforcement_failed",
      content: [{ type: "text", text: envelope("invalid answer") }, { type: "tool_use", id: "bad", name: "recap", input: {} }],
      usage: { input_tokens: 120, output_tokens: 20 },
    });
    await w.post("/chat", cookie, { csrf: await csrfFrom(cookie), message: "check again", token: approverToken });
    await settle();
    expect(store.recentChatTurns("alex", 1)[0]).toMatchObject({
      state: "failed", failureReason: "provider-error", unknownSpend: false, settledMicrousd: 440,
    });
    expect(await (await fetch(url("/chat"), { headers: { cookie } })).text()).not.toContain("invalid answer");
  });

  test("a network failure counts at the reservation and an old review link goes to Chat", async () => {
    fetcherResult = async () => {
      throw new Error("connection reset");
    };
    await boot();
    const cookie = await login();
    const csrf = await csrfFrom(cookie);
    await w.post("/chat", cookie, { csrf, message: "hello", token: approverToken });
    await settle();
    const turn = store.recentChatTurns("alex", 1)[0];
    expect(turn?.unknownSpend).toBe(true);

    const legacy = await fetch(url(`/chat/ack/${turn?.id}`), { headers: { cookie }, redirect: "manual" });
    expect(legacy.headers.get("location")).toBe("/chat");
    expect(store.getChatTurn(turn!.id)).toMatchObject({ settledMicrousd: null });
    fetcherResult = async () => anthropicWrapper(envelope("back"));
    const unblocked = await w.post("/chat", cookie, { csrf, message: "back?", token: approverToken });
    expect(unblocked.headers.get("location")).toBe("/chat#latest");
  });


  test("Settings → Lead names the lead and edits its persona; the console's chat then says that name", async () => {
    await boot();
    const cookie = await login();
    const html = await (await fetch(url("/settings/lead"), { headers: { cookie } })).text();
    const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(html)?.[1] as string;
    const save = (fields: Record<string, string>) => w.post("/settings/lead/identity", cookie, { csrf, ...fields });
    // A name that isn't plain words is refused and nothing is saved.
    const refused = await save({ name: "<b>Maya</b>", persona: "x" });
    expect(refused.headers.get("location")).toContain("said=");
    expect(store.leadConfig("alex")).toBeNull();
    const saved = await save({ name: "Maya", persona: "Dry humour. Keep it short." });
    expect(saved.status).toBe(303);
    expect(saved.headers.get("location")).toBe("/settings/lead?saved=1");
    expect(store.leadConfig("alex")).toEqual({ name: "Maya", persona: "Dry humour. Keep it short." });
    const workspace = await (await fetch(url("/chat?format=workspace"), { headers: { cookie } })).json() as { leadName?: string };
    expect(workspace.leadName).toBe("Maya");
  });

  test("c1: Settings → Lead edits what your lead knows about you, one line each, and refuses a note that is too long", async () => {
    await boot();
    const cookie = await login();
    const html = await (await fetch(url("/settings/lead"), { headers: { cookie } })).text();
    const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(html)?.[1] as string;
    const save = (about: string) => w.post("/settings/lead/about", cookie, { csrf, about });
    const refused = await save(Array.from({ length: 21 }, (_, index) => `Line ${index}`).join("\n"));
    expect(decodeURIComponent(refused.headers.get("location") ?? "")).toContain("Keep it to 20 lines.");
    expect(store.leadAbout("alex")).toEqual([]);
    const saved = await save("Keep copy terse.\n\nI test changes myself.\n");
    expect(saved.headers.get("location")).toBe("/settings/lead?saved=about");
    expect(store.leadAbout("alex")).toEqual(["Keep copy terse.", "I test changes myself."]);
    // Saving the name and persona keeps the note.
    await w.post("/settings/lead/identity", cookie, { csrf, name: "Maya", persona: "Short." });
    expect(store.leadAbout("alex")).toEqual(["Keep copy terse.", "I test changes myself."]);
  });

  test("chat is configurable from the console itself — password-gated, key stays environment-only", async () => {
    store.clearChatConfig();
    await boot();
    const cookie = await login();
    const html = await (await fetch(url("/settings/lead"), { headers: { cookie } })).text();
    // The setup form is in Settings → Lead (Advanced), and it says where the key lives.
    const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(html)?.[1] as string;

    // Wrong password: nothing written.
    const refused = await w.post("/chat/config", cookie, { csrf, provider: "anthropic-api", model: "claude-sonnet-5", "weekly-usd": "10", token: "wrong" });
    expect(refused.headers.get("location") ?? "").toContain("password");
    expect(store.getChatConfig()).toBeNull();

    // Unpriced model: refused with the reason.
    const unpriced = await w.post("/chat/config", cookie, { csrf, provider: "anthropic-api", model: "gpt-99", "weekly-usd": "10", token: approverToken });
    expect(unpriced.headers.get("location") ?? "").toContain("pinned");
    expect(store.getChatConfig()).toBeNull();

    // The real thing: written whole, audited under the session's name.
    const set = await w.post("/chat/config", cookie, { csrf, provider: "anthropic-api", model: "claude-sonnet-5", "weekly-usd": "12.50", "daily-turns": "25", token: approverToken });
    expect(set.status).toBe(303);
    expect(store.getChatConfig()).toMatchObject({
      provider: "anthropic-api",
      model: "claude-sonnet-5",
      dailyTurns: 25,
      weeklyCeilingMicrousd: 12_500_000,
      updatedBy: "alex",
    });

    // Off again — password too.
    const off = await w.post("/chat/config", cookie, { csrf, off: "1", token: approverToken });
    expect(off.status).toBe(303);
    expect(store.getChatConfig()).toBeNull();
  });


  test("key onboarding lives in the UI: pasted once, stored 0600, never echoed, env wins, forgettable", async () => {
    const configDir = mkdtempSync(join(tmpdir(), "standing-orders-chat-cfg-"));
    try {
      store.clearChatConfig();
      await boot({ chatEnv: {}, configDir });
      const cookie = await login();
      let html = await (await fetch(url("/settings/lead"), { headers: { cookie } })).text();
      const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(html)?.[1] as string;

      // A password pasted as a "key" is refused loudly, nothing stored.
      const badKey = await w.post("/chat/config", cookie, { csrf, provider: "anthropic-api", model: "claude-sonnet-5", "weekly-usd": "5", key: "hunter2", token: approverToken });
      expect(decodeURIComponent(badKey.headers.get("location") ?? "")).toContain("does not look like an API key");
      expect(existsSync(join(configDir, "chat-key-anthropic-api"))).toBe(false);

      // The real thing: config + key in one authenticated save.
      const secret = "sk-ant-" + "a".repeat(40);
      const set = await w.post("/chat/config", cookie, { csrf, provider: "anthropic-api", model: "claude-sonnet-5", "weekly-usd": "5", key: secret, token: approverToken });
      expect(set.status).toBe(303);
      const keyFile = join(configDir, "chat-key-anthropic-api");
      expect(readFileSync(keyFile, "utf8").trim()).toBe(secret);
      expect((statSync(keyFile).mode & 0o777).toString(8)).toBe("600");

      // Chat is ON with the stored key; the page shows a tail, never the key.
      html = await (await fetch(url("/chat"), { headers: { cookie } })).text();
      expect(html).not.toContain(secret);
      const lead = await (await fetch(url("/settings/lead"), { headers: { cookie } })).text();
      expect(lead).toContain("stored");
      expect(lead).not.toContain(secret);
      // The database carries no key anywhere.
      expect(store.installationFact("chat-key")).toBeNull();

      // Forgetting removes the file (password again).
      const forget = await w.post("/chat/config", cookie, { csrf, "forget-key": "anthropic-api", token: approverToken });
      expect(forget.status).toBe(303);
      expect(existsSync(keyFile)).toBe(false);
      html = await (await fetch(url("/chat"), { headers: { cookie } })).text();
      expect(html).toContain("no anthropic-api key");
    } finally {
      rmSync(configDir, { recursive: true, force: true });
    }
  });

  test("Settings → Lead lists the lead's open promises, and the owner cancels one", async () => {
    await boot();
    const cookie = await login();
    const thread = store.openLeadThread("alex", "ceiling", T0).thread.id;
    const { recordCommitment, getCommitment } = await import("./lead-commitments.js");
    const made = recordCommitment(store, { owner: "alex", repo: null, thread, turn: null, what: "Tell you when the release check passes",
      condition: { kind: "time", at: new Date(T0.getTime() + 3_600_000).toISOString() } }, T0);
    let html = await (await fetch(url("/settings/lead"), { headers: { cookie } })).text();
    expect(html).toContain("Tell you when the release check passes");
    const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(html)?.[1] as string;
    const cancelled = await w.post("/settings/lead/promise/cancel", cookie, { csrf, promise: String(made.id) });
    expect(cancelled.status).toBe(303);
    expect(getCommitment(store, made.id)).toMatchObject({ state: "cancelled", closedBy: "alex" });
    html = await (await fetch(url("/settings/lead"), { headers: { cookie } })).text();
  });

  test("bearer callers are refused — drafts have nowhere to live", async () => {
    await boot();
    const bearer = await fetch(url("/chat"), { headers: { authorization: `Bearer alex:${approverToken}` } });
    expect([401, 403]).toContain(bearer.status);
  });
});

describe("the lead's thread (mate arc, slice 2): one ceremony, then a conversation whose acts are cards", () => {
  const T0 = new Date("2026-09-02T12:00:00.000Z");
  const w = createTestWorld({ phasesAt: T0, approverAt: T0, serve: false });
  const { url, login } = w;
  let store: Store;
  let server: DecisionServer;
  let base: string;
  let approverToken: string;
  let evidenceRoot: string;
  let repoDir: string;
  let script: (() => Response)[];
  /** A membership step's answer, or a function that plays it (streaming text through `onText`) and settles it. */
  type SubscriptionStep = (request: { onText?: (text: string) => void }) => Promise<{ ok: true; answer: LeadProviderAnswer } | { ok: false; problem: string }>;
  let subscriptionAnswers: (LeadProviderAnswer | SubscriptionStep)[];
  /** What the scripted subscription runner was handed (package 2): the
   * exact history — with its task context — the provider would see. */
  let subscriptionRequests: { provider: string; history: { role: string; text?: string }[] }[];
  let clockNow: Date;
  let admittedRepos: string[];
  /** Each request body the scripted provider was sent (a tool's result rides the next one). */
  let sentBodies: string[];
  /** What the stood-in workbench writer was asked to do. */
  let viewCalls: { verb: string; input?: string }[];

  type Block = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> };
  const answer = (blocks: Block[]) =>
    new Response(JSON.stringify({ type: "message", content: blocks, usage: { input_tokens: 100, output_tokens: 20 } }), { status: 200, headers: { "content-type": "application/json" } });

  const page = async (cookie: string): Promise<string> => (await fetch(url("/chat"), { headers: { cookie } })).text();
  const csrfFrom = (html: string): string => {
    const match = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(html);
    if (match === null) throw new Error("no csrf on /chat");
    return match[1] as string;
  };
  const post = (cookie: string, path: string, fields: Record<string, string> | [string, string][]) =>
    w.post(path, cookie, fields);
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 200; i++) {
      if (store.liveLeadTurnFor("alex") === null) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error("the lead turn never settled");
  };
  const mint = async (cookie: string, ceilingUsd = "50"): Promise<string> => {
    const csrf = csrfFrom(await page(cookie));
    const minted = await post(cookie, "/chat/mate/mint", { csrf, "ceiling-usd": ceilingUsd, token: approverToken });
    expect(minted.status).toBe(303);
    expect(minted.headers.get("location")).toBe("/chat");
    return csrf;
  };

  beforeEach(async () => {
    ({ store, evidenceRoot, approverToken } = w);
    repoDir = w.dir("standing-orders-mate-repo-", true);
    admittedRepos = [repoDir];
    clockNow = T0;
    script = [];
    subscriptionAnswers = [];
    subscriptionRequests = [];
    sentBodies = [];
    viewCalls = [];
    store.setChatConfig({ provider: "anthropic-api", model: "claude-sonnet-5", dailyTurns: 50, weeklyCeilingMicrousd: 100_000_000, priceInMicrousd: 2, priceOutMicrousd: 10 }, "alex", T0);
    for (const id of ["a", "b"]) {
      const made = store.createConsoleTask({ id, title: `task ${id}`, repo: repoDir, goal: `do ${id}`, acceptance: [{ id: "c1", statement: `${id} is done.`, evidence: ["manual-review"] }], filedVia: "cli" }, T0);
      if (!made.ok) throw new Error(made.reason);
    }
    await w.boot({
      clock: () => clockNow,
      repo: repoDir,
      admittedRepos: () => admittedRepos,
      chatEnv: { ANTHROPIC_API_KEY: "sk-test-key" },
      chatFetcher: (async (_url: unknown, init?: { body?: unknown }) => {
        sentBodies.push(String(init?.body ?? ""));
        const next = script.shift();
        if (next === undefined) throw new Error("the script ran out");
        return next();
      }) as typeof fetch,
      // The workbench's writer, stood in: whether a lead turn was handed it at all is what the route decides.
      viewRunner: (verb, input) => {
        viewCalls.push({ verb, ...(input === undefined ? {} : { input }) });
        return verb === "read" ? { ok: true, body: { settings: { theme: "dark" }, colors: {}, themes: { built_in: ["dark"], saved: [] } } } : { ok: true, body: { changed: ["theme → light"] } };
      },
      subscriptionChatRunner: async request => {
        subscriptionRequests.push(request as unknown as { provider: string; history: { role: string; text?: string }[] });
        const next = subscriptionAnswers.shift();
        if (next === undefined) throw new Error("the subscription script ran out");
        if (typeof next === "function") return next(request) as never;
        return { ok: true, answer: next };
      },
    });
    base = w.base;
    server = w.server;
  });

  /** The status poll's JSON (package 2). */
  const status = async (cookie: string, query = ""): Promise<Record<string, unknown>> => (await fetch(url(`/chat/mate/status${query}`), { headers: { cookie } })).json() as Promise<Record<string, unknown>>;
  /** The enhanced send: the same endpoint and fields, asking for JSON. */
  const sendJson = (cookie: string, fields: Record<string, string>) =>
    w.postTo("/chat", { cookie, origin: base, accept: "application/json" }, fields);

  describe("restyling the workbench (toolroll_view_set) through the real chat route", () => {
    const VIEW_REFUSAL = "person's own conversation in the console on this computer";
    const loginAs = async (name: string, token: string): Promise<string> => {
      const response = await fetch(url("/login"), { method: "POST", body: new URLSearchParams({ name, token }), redirect: "manual" });
      expect(response.status).toBe(303);
      return (response.headers.get("set-cookie") ?? "").split(";")[0] as string;
    };
    const mintAs = async (cookie: string, token: string): Promise<string> => {
      const csrf = csrfFrom(await page(cookie));
      const minted = await post(cookie, "/chat/mate/mint", { csrf, "ceiling-usd": "50", token });
      expect(minted.status).toBe(303);
      return csrf;
    };
    /** The lead asks for the tool, then for a restyle, then answers. */
    const restyleTurn = () => script.push(
      () => answer([{ type: "tool_use", id: "f1", name: "find_tools", input: { query: "restyle the workbench theme" } }]),
      () => answer([{ type: "tool_use", id: "v1", name: "toolroll_view_set", input: { theme: "light" } }]),
      () => answer([{ type: "text", text: "Done." }]),
    );
    const ledgered = () => store.handle.prepare("SELECT actor, outcome FROM action_ledger WHERE action = 'workbench look changed' ORDER BY id").all();

    test("the one person of this install, in a browser on this computer: the writer is handed the change", async () => {
      const cookie = await login(); const csrf = await mint(cookie);
      restyleTurn();
      expect((await sendJson(cookie, { csrf, message: "Make my workbench light" })).status).toBe(202);
      await settle();
      expect(viewCalls.filter(one => one.verb === "set")).toEqual([{ verb: "set", input: JSON.stringify({ theme: "light" }) }]);
      expect(sentBodies.at(-1)).not.toContain(VIEW_REFUSAL);
      expect(ledgered()).toEqual([{ actor: "alex", outcome: "pending" }, { actor: "alex", outcome: "done" }]);
    });

    test("another person (a second approver of a team install), in their own browser session: refused, the writer never runs", async () => {
      const sam = addApprover(store, "sam", T0, { name: "alex", token: approverToken });
      if (!sam.ok) throw new Error("sam");
      const cookie = await loginAs("sam", sam.token); const csrf = await mintAs(cookie, sam.token);
      restyleTurn();
      expect((await sendJson(cookie, { csrf, message: "Make the workbench light" })).status).toBe(202);
      await settle();
      expect(viewCalls).toEqual([]);
      expect(sentBodies.at(-1)).toContain(VIEW_REFUSAL);
      expect(ledgered()).toEqual([]);
      // Nor alex, once the install has two people: the computer's look is no longer one person's.
      const alex = await login(); const alexCsrf = await mint(alex);
      restyleTurn();
      expect((await sendJson(alex, { csrf: alexCsrf, message: "Make my workbench light" })).status).toBe(202);
      await settle();
      expect(viewCalls).toEqual([]);
      expect(sentBodies.at(-1)).toContain(VIEW_REFUSAL);
    });

    // (A token's MCP tool list, a person's agent's: serve.mcp.test.ts; a task agent's: mcp.test.ts.)
    test("a token (an API client or a person's agent) can't reach the conversation at all: refused, the writer never runs", async () => {
      restyleTurn();
      const minted = mintApiToken();
      store.createApiToken({ id: minted.id, account: "alex", name: "alex-agent", secretHash: minted.hash, access: "act", expiresAt: new Date(T0.getTime() + 86_400_000).toISOString(), by: "alex" }, T0);
      for (const authorization of [`Bearer alex:${approverToken}`, `Bearer ${minted.token}`]) {
        const refused = await w.postTo("/chat", { authorization, origin: base, accept: "application/json" }, { message: "Make my workbench light" });
        expect([401, 403]).toContain(refused.status);
      }
      expect(script).toHaveLength(3);
      expect(viewCalls).toEqual([]);
    });
  });

  test('team cards reuse the review projection, retain CLI summaries, and confirm or dismiss through the existing door', async () => {
    const cookie = await login(), csrf = csrfFrom(await page(cookie));
    const actor = { name: 'alex', generation: store.accountOf('alex')!.generation };
    const domain = new TeamLeads(store, () => [repoDir]);
    const team = async (operation: TeamOperation, args: Record<string, unknown>): Promise<TeamResponse> => {
      const response = await fetch(url('/api/team'), { method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json', 'x-csrf-token': csrf }, body: JSON.stringify({ operation, args }) });
      expect(response.status).toBe(200);
      return response.json() as Promise<TeamResponse>;
    };
    const createdLead = await team('create-lead', { name: 'Launch lead', projects: [repoDir] });
    const leadId = (createdLead.result as { leadId: string }).leadId;
    const created = await team('create-conversation', { leadId, title: 'Launch', visibility: 'team', projects: [repoDir] });
    const conversationId = created.snapshot!.selected!.id, thread = created.snapshot!.selected!.threadId;
    await team('authorize', { conversationId, termsDigest: created.snapshot!.chatAuthorization!.termsDigest, ceilingUsd: created.snapshot!.chatAuthorization!.conversationCeilingUsd });
    const session = store.teamMateSession('alex', thread)!;
    const openTurn = () => {
      const opened = store.openLeadTurn({ approver: 'alex', session: session.id, thread, credentialKey: session.credentialKey, reservedMicrousd: 0, dailyTurns: 50, weeklyCeilingMicrousd: 100_000_000, deadlineMs: 60_000 }, T0);
      if (!opened.ok) throw Error(opened.reason);
      const started = store.startLeadTurn(opened.id, T0);
      if (!started.ok) throw Error('start');
      return { id: opened.id, generation: started.generation };
    };
    // Existing rows need no migration or new linkage: the saved turn is enough.
    const turn = openTurn();
    const draft = (kind: 'hold' | 'unhold', task: string) => store.draftLeadProposal({ thread, turn: turn.id, kind, payload: { task, reason: 'Wait for the audit.', sawHold: null }, ceilingDigest: session.ceilingDigest }, T0);
    const held = draft('hold', 'a'), dismissed = draft('hold', 'b'), unauthorized = draft('hold', 'b');
    expect(store.finalizeLeadTurn(turn.id, turn.generation, { state: 'answered', settledMicrousd: 0, tokensIn: 0, tokensOut: 0, message: { text: 'Here are the proposed holds.', activity: '' } }, T0)).toBe(true);
    const read = async () => (await team('show', { conversationId })).snapshot!;
    let snapshot = await read();
    expect(snapshot.proposals).toMatchObject([{ id: held, turnId: turn.id, state: 'pending', card: { kind: 'hold', state: 'pending', primary: { kind: 'confirm', label: 'Hold' }, dismissable: true } }, { id: dismissed }, { id: unauthorized }]);
    const inline = snapshot.proposals![0]!.card!;
    const review = async () => (await fetch(url(snapshot.proposals![0]!.href), { headers: { cookie } })).text();
    expect(await review()).toContain("Hold");
    expect(await review()).toContain("Wait for the audit.");
    expect(await review()).toContain('data-card-confirm="true"');
    const workspace = await (await fetch(url(`/chat?conversation=${conversationId}&format=workspace`), { headers: { cookie } })).json();
    expect(workspace.team.proposals).toEqual(snapshot.proposals);
    const cli = await (await fetch(url(`/api/team?conversation=${conversationId}`), { headers: { authorization: `Bearer alex:${approverToken}` } })).json() as TeamResponse;
    expect(cli.snapshot!.proposals![0]).toEqual({ id: held, turnId: turn.id, title: 'Review hold', state: 'pending', href: snapshot.proposals![0]!.href });

    // Provider terms changed after rendering: inline, Review and direct POST agree.
    const config = store.getChatConfig()!;
    const { priceInMicrousd, priceOutMicrousd } = config;
    if (priceInMicrousd === null || priceOutMicrousd === null) throw Error('priced');
    const terms = { ...config, priceInMicrousd, priceOutMicrousd };
    store.setChatConfig({ ...terms, dailyTurns: config.dailyTurns + 1 }, 'alex', T0);
    snapshot = await read();
    expect(snapshot.proposals![0]!.card).toMatchObject({ primary: null, dismissable: false, note: 'Enable chat in this conversation before acting on a proposal.' });
    expect(await review()).toContain(snapshot.proposals![0]!.card!.note!);
    expect(await review()).not.toContain('data-card-confirm');
    const before = store.getLeadProposal(held);
    const stale = await w.postTo(`/chat/proposal/${held}/confirm`, { cookie, origin: base, accept: 'application/json' }, { csrf });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ ok: false, said: snapshot.proposals![0]!.card!.note, taskId: null });
    expect(store.getLeadProposal(held)).toEqual(before);
    expect(store.handle.prepare('SELECT 1 FROM hold').get()).toBeUndefined();
    store.setChatConfig(terms, 'alex', T0);

    store.handle.prepare("UPDATE team_participant SET role='viewer' WHERE conversation=? AND account='alex'").run(conversationId);
    snapshot = await read();
    expect(snapshot.proposals![0]!.card).toMatchObject({ primary: null, dismissable: false, note: 'An authorized contributor can act on this proposal.' });
    expect(await review()).toContain(snapshot.proposals![0]!.card!.note!);
    store.handle.prepare("UPDATE team_participant SET role='manager' WHERE conversation=? AND account='alex'").run(conversationId);

    domain.execute(actor, { operation: 'send', args: { conversationId, requestId: 'running-turn', text: 'Check the launch plan.' } }, T0);
    const claim = domain.claimNext('fixture', T0)!;
    const running = openTurn();
    expect(domain.bindTurn(claim, running.id)).toBe(true);
    const own = store.draftLeadProposal({ thread, turn: running.id, kind: 'hold', payload: { task: 'b', reason: 'Its own turn.', sawHold: null }, ceilingDigest: session.ceilingDigest }, T0);
    snapshot = await read();
    expect(snapshot.proposals![0]!.card).toMatchObject({ primary: null, dismissable: false, note: 'Available when the current reply finishes.' });
    expect(await review()).toContain('Available when the current reply finishes.');
    const decide = (id: number, verb: 'confirm' | 'dismiss', token = csrf) => w.postTo(`/chat/proposal/${id}/${verb}`, { cookie, origin: base, accept: 'application/json' }, { csrf: token });
    const holdOf = (task: string) => store.handle.prepare('SELECT reason FROM hold WHERE task_ref=?').get(store.lookupRef(task)!.id);
    // A direct POST mid-turn gets the card's words and changes nothing; dismissing stays available.
    let refused = await decide(held, 'confirm');
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ ok: false, said: snapshot.proposals![0]!.card!.note, taskId: null });
    expect(store.getLeadProposal(held)?.state).toBe('pending');
    expect(holdOf('a')).toBeUndefined();
    expect(await (await decide(dismissed, 'dismiss')).json()).toMatchObject({ ok: true });
    // The proposal's own turn has finished while its message row still says running: not a live turn.
    store.finalizeLeadTurn(running.id, running.generation, { state: 'answered', settledMicrousd: 0, tokensIn: 0, tokensOut: 0, message: { text: 'The plan is saved.', activity: '' } }, T0);
    expect(store.handle.prepare('SELECT status FROM team_message WHERE turn_id=?').get(running.id)).toMatchObject({ status: 'running' });
    expect((await read()).proposals!.find(one => one.id === own)!.card).toMatchObject({ primary: { kind: 'confirm' }, dismissable: true });
    expect(await (await decide(own, 'confirm')).json()).toMatchObject({ ok: true });
    expect(holdOf('b')).toMatchObject({ reason: 'Its own turn.' });
    domain.finish(claim, { status: 'answered', turnId: running.id }, T0);

    expect((await decide(held, 'confirm', 'wrong')).status).toBe(403);
    expect((await read()).proposals![0]!.state).toBe('pending');
    expect(await (await decide(held, 'confirm')).json()).toMatchObject({ ok: true });
    expect(holdOf('a')).toMatchObject({ reason: 'Wait for the audit.' });
    expect((await read()).proposals![0]!.card).toMatchObject({ state: 'confirmed', primary: null, dismissable: false });
    expect((await read()).proposals![1]!.card).toMatchObject({ state: 'dismissed', primary: null, dismissable: false, note: 'Dismissed.' });
    expect(await (await decide(dismissed, 'dismiss')).json()).toMatchObject({ ok: false });

    store.handle.prepare('UPDATE lead_session SET ended_at=? WHERE id=?').run(T0.toISOString(), session.id);
    snapshot = await read();
    expect(snapshot.proposals![2]!.card).toMatchObject({ primary: null, dismissable: false, note: 'Enable chat in this conversation before acting on a proposal.' });
    expect(await (await fetch(url(snapshot.proposals![2]!.href), { headers: { cookie } })).text()).toContain(snapshot.proposals![2]!.card!.note!);
    // Without chat authorization a direct POST is refused with the same words.
    refused = await decide(unauthorized, 'confirm');
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ ok: false, said: snapshot.proposals![2]!.card!.note, taskId: null });
    expect(store.getLeadProposal(unauthorized)?.state).toBe('pending');
    expect(holdOf('b')).toMatchObject({ reason: 'Its own turn.' });
  });

  test('React workspace reads the saved conversation and receipt without replaying work', async () => {
    const cookie = await login(); const csrf = await mint(cookie);
    const initial = await fetch(url('/chat'), { headers: { cookie } });
    const initialHtml = await initial.text();
    // The page the server drew asks for its bundle from its one inline script, under the same nonce as every script.
    const loader = /<script nonce="([^"]+)">(?:(?!<\/script>)[\s\S])*?document\.currentScript\.nonce(?:(?!<\/script>)[\s\S])*?s\.src="(\/assets\/workspace\.[0-9a-f]{64}\.js)"/.exec(initialHtml);
    const module = loader === null ? null : [loader[0], loader[2]!, loader[1]!];
    expect(module).not.toBeNull();
    expect(initial.headers.get('content-security-policy')).toContain(`script-src 'nonce-${module![2]}'`);
    expect(initial.headers.get('content-security-policy')).not.toContain("script-src 'self'");
    expect(initialHtml).toContain('standing-orders:workspace-rendered');
    expect((await fetch(url(module![1]!))).headers.get('content-type')).toContain('javascript');
    const sheet = /<link rel="stylesheet" href="(\/assets\/workspace\.[0-9a-f]{64}\.css)">/.exec(initialHtml)![1]!;
    expect((await fetch(url(sheet), { method: 'HEAD' })).status).toBe(200);
    expect((await fetch(url('/assets/unknown.js'), { redirect: 'manual' })).status).not.toBe(200);
    const read = async (query = '') => {
      const response = await fetch(url(`/chat?format=workspace${query}`), { headers: { cookie } });
      expect(response.headers.get('content-type')).toContain('application/json');
      // As the page reads it: its form token restored from the answer's masks (csrf-mask.ts).
      return parseWorkspaceText(await response.text()) as import('./browser-workspace.js').BrowserWorkspace;
    };
    const before = await read();
    expect(before).toMatchObject({ version: 1, user: 'alex', csrf, conversation: { messages: [], taskId: null } });
    expect(before.crew.map(one => one.id).sort()).toEqual(['a', 'b']);
    expect(before.crew.every(one => one.href.startsWith("/chat?task="))).toBe(true);
    const request = before.conversation!.requestId;
    script.push(() => answer([{ type: 'text', text: 'Inspect <script>unsafe</script> as text.' }]));
    expect((await sendJson(cookie, { csrf, message: 'Summarize current work', request, 'request-session': String(before.conversation!.sessionId) })).status).toBe(202);
    await settle();
    const after = await read(`&request=${request}`);
    expect(after.receipt).toEqual({ request, received: true });
    expect(after.conversation!.messages.map(one => one.role)).toEqual(['operator', 'assistant']);
    expect(after.conversation!.messages.at(-1)!.text).toContain('Inspect <script>unsafe</script> as text.');
    expect(await page(cookie)).toContain('&lt;script&gt;unsafe&lt;/script&gt;');
    await read(`&request=${request}`);
    expect(store.recentLeadTurns('alex', 10)).toHaveLength(1);
    expect((await fetch(url('/chat?format=workspace'), { headers: { authorization: `Bearer alex:${approverToken}` } })).status).toBe(403);
    expect((await fetch(url('/chat?format=workspace'), { redirect: 'manual' })).status).toBe(303);
  });

  test("a reply that runs past its deadline after proposing: the thread says so once, keeps the proposal's card, and the next message answers", async () => {
    const cookie = await login(); const csrf = await mint(cookie);
    const read = async () => (await (await fetch(url('/chat?format=workspace'), { headers: { cookie } })).json()) as import('./browser-workspace.js').BrowserWorkspace;
    // The proposing step comes back as the turn's two minutes run out (release check 2438); its final reply never starts.
    script.push(() => {
      clockNow = new Date(T0.getTime() + TURN_WALL_CLOCK_MS + 1_000);
      return answer([{ type: 'tool_use', id: 'h1', name: 'propose_hold', input: { task: 'a', reason: 'not this week' } }]);
    });
    expect((await sendJson(cookie, { csrf, message: 'Hold task a for now' })).status).toBe(202);
    await settle();
    // Said once: in the thread, not again as a one-off warning above it, and still there after a refresh.
    for (let view = 0; view < 2; view++) {
      const html = await page(cookie);
      expect(html.match(/<div class="lc-body">[\s\S]*?<p>The reply took too long/g)).toHaveLength(1);
      expect(html).not.toContain('<div class="problem"');
    }
    const proposal = store.listLeadProposals(store.liveLeadThreadFor('alex')!.id)[0]!;
    expect(proposal).toMatchObject({ kind: 'hold', state: 'pending' });
    const stopped = (await read()).conversation!.messages;
    expect(stopped.map(one => one.role)).toEqual(['operator', 'assistant']);
    expect(stopped[1]!.text).toBe(leadTimeoutNotice(true));
    expect(stopped.map(one => one.cards.length)).toEqual([0, 1]);
    expect(stopped[1]!.cards[0]).toMatchObject({ id: proposal.id, primary: { kind: "confirm" } });
    script.push(() => answer([{ type: 'text', text: 'Nothing else needs you.' }]));
    expect((await sendJson(cookie, { csrf, message: 'Anything else?' })).status).toBe(202);
    await settle();
    expect((await read()).conversation!.messages.at(-1)).toMatchObject({ role: 'assistant', text: 'Nothing else needs you.' });
  });

  /** The page's live stream for its conversation (GET /live, the chat room): turn snapshots as they arrive. */
  const chatRoom = async (cookie: string, room = 'chat', others: string[] = []) => {
    const controller = new AbortController();
    const response = await fetch(url(`/live?${[room, ...others].map(one => `room=${encodeURIComponent(one)}`).join("&")}`), { headers: { cookie }, signal: controller.signal });
    const reader = response.status === 200 ? response.body!.getReader() : null;
    const decoder = new TextDecoder();
    const turns: { steps: { text?: string; tools: string[]; toolCalls: Record<string, unknown>[] }[]; done: boolean; ok: boolean }[] = [];
    const gone: string[] = [], changes: string[] = [];
    let buffer = '';
    const until = async (done: () => boolean) => {
      while (!done() && reader !== null) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        for (let cut = buffer.indexOf('\n\n'); cut >= 0; cut = buffer.indexOf('\n\n')) {
          const block = buffer.slice(0, cut); buffer = buffer.slice(cut + 2);
          if (block.startsWith("event: turn\n")) turns.push(JSON.parse(block.split('\ndata: ')[1]!));
          if (block.startsWith("event: gone\n")) gone.push(JSON.parse(block.split('\ndata: ')[1]!).room);
          if (block.startsWith("event: change\n")) changes.push(JSON.parse(block.split('\ndata: ')[1]!).room);
        }
      }
      return turns;
    };
    return { response, turns, gone, changes, until, close: () => controller.abort() };
  };

  test('chat streaming: the conversation\'s room previews a running reply\'s steps until done, and stays open for the next', async () => {
    const cookie = await login(); const csrf = await mint(cookie);
    const page = await chatRoom(cookie, 'chat?task=a');
    expect(page.response.headers.get('content-type')).toBe('text/event-stream');
    expect(page.response.headers.get('cache-control')).toBe('no-store');
    // A turn waiting on the provider: its step shows, then done once it answers.
    let finish!: (value: Response) => void;
    script.push(() => new Promise<Response>(resolve => { finish = resolve; }) as unknown as Response);
    expect((await sendJson(cookie, { csrf, task: 'a', message: 'Where is this?', request: 'c'.repeat(32), 'request-session': '1' })).status).toBe(202);
    await page.until(() => page.turns.some(turn => turn.steps.length > 0));
    expect(page.turns.at(-1)!.done).toBe(false);
    finish(answer([{ type: 'text', text: 'Here.' }]));
    await page.until(() => page.turns.at(-1)?.done === true);
    expect(page.turns.at(-1)).toMatchObject({ done: true, ok: true });
    await settle();
    page.close();
    // An unknown task or a signed-out caller opens no stream.
    const unknown = await chatRoom(cookie, 'chat?task=nope');
    expect(unknown.response.status).toBe(404);
    expect(await unknown.response.json()).toEqual({ error: 'task' });
    expect((await fetch(url('/live?room=chat'), { redirect: 'manual' })).status).not.toBe(200);
  });

  test('agents view slice 8: the Live grid shows the owner\'s own running reply, and only to them', async () => {
    const cookie = await login(), csrf = await mint(cookie);
    const robin = addApprover(store, 'robin', T0, { name: 'alex', token: approverToken });
    if (!robin.ok) throw new Error(robin.reason);
    const robinCookie = ((await fetch(url('/login'), { method: 'POST', body: new URLSearchParams({ name: 'robin', token: robin.token }), redirect: 'manual' })).headers.get('set-cookie') ?? '').split(';')[0]!;
    const leadsOf = async (who: string) => ((await (await fetch(url('/agents/live'), { headers: { cookie: who } })).json()) as { leads: { thread: number; turn: number | null; state: string; scope: string; title: string; lines: string[]; chatHref: string; taskHref: string | null; stepAt: string[] }[] }).leads;
    let finish!: (value: Response) => void;
    script.push(() => new Promise<Response>(resolve => { finish = resolve; }) as unknown as Response);
    expect((await sendJson(cookie, { csrf, task: 'a', message: 'Where is this?', request: 'd'.repeat(32), 'request-session': '1' })).status).toBe(202);
    let leads = await leadsOf(cookie);
    for (let i = 0; i < 100 && leads.length === 0; i++) { await new Promise(resolve => setTimeout(resolve, 10)); leads = await leadsOf(cookie); }
    expect(leads).toMatchObject([{ scope: 'task', title: 'task a', state: 'working', chatHref: '/chat?task=a', taskHref: '/t/a' }]);
    expect(leads[0]!.turn).toEqual(expect.any(Number));
    expect(leads[0]!.stepAt.length).toBeGreaterThan(0);
    // Another approver never sees it.
    expect(await leadsOf(robinCookie)).toEqual([]);
    // Codex av8 r2 #4: the thread closes after the tile was projected and before delivery: nothing of it is delivered.
    const thread = leads[0]!.thread, real = store.liveLeadThreadFor.bind(store);
    let closing = true;
    store.liveLeadThreadFor = (...args: Parameters<Store["liveLeadThreadFor"]>) => {
      const read = real(...args);
      if (closing && read?.id === thread) { closing = false; store.handle.prepare("UPDATE lead_thread SET closed_at = ? WHERE id = ?").run(T0.toISOString(), thread); }
      return read;
    };
    try { expect(await leadsOf(cookie)).toEqual([]); } finally { store.liveLeadThreadFor = real; }
    store.handle.prepare("UPDATE lead_thread SET closed_at = NULL WHERE id = ?").run(thread);
    expect(await leadsOf(cookie)).toHaveLength(1);
    finish(answer([{ type: 'text', text: 'Here.' }]));
    await settle();
    leads = await leadsOf(cookie);
    expect(leads).toMatchObject([{ state: 'done' }]);
    // The account loses the project: the ended turn's tile goes with it.
    store.handle.prepare("UPDATE approver SET projects_json = '[]' WHERE name = 'alex'").run();
    expect(await leadsOf(cookie)).toEqual([]);
  });

  test('agents view slice 8 r2: a membership reply\'s finished answer shows whole on its lead tile', async () => {
    store.setChatConfig({ provider: 'claude-subscription', model: 'default', dailyTurns: 50, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 }, 'alex', T0);
    const cookie = await login(), csrf = csrfFrom(await page(cookie));
    if (store.activeLeadSession('alex') === null) expect((await post(cookie, '/chat/mate/mint', { csrf, token: approverToken })).status).toBe(303);
    subscriptionAnswers.push({ text: 'All 24 tests passed.', calls: [], tokensIn: 10, tokensOut: 5, reportedCostMicrousd: null });
    expect((await sendJson(cookie, { csrf, task: 'a', message: 'How did the tests go?', request: 'e'.repeat(32), 'request-session': String(store.activeLeadSession('alex')!.id) })).status).toBe(202);
    await settle();
    const leads = ((await (await fetch(url('/agents/live'), { headers: { cookie } })).json()) as { leads: { state: string; lines: string[] }[] }).leads;
    expect(leads).toMatchObject([{ state: 'done', lines: ['All 24 tests passed.'] }]);
  });

  test('fluid pages 1b: a frames reader hears where the conversation stands before `synced` (none running, running, just finished); a plain reader is unchanged', async () => {
    store.setChatConfig({ provider: 'claude-subscription', model: 'default', dailyTurns: 50, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 }, 'alex', T0);
    const cookie = await login(), csrf = csrfFrom(await page(cookie));
    if (store.activeLeadSession('alex') === null) expect((await post(cookie, '/chat/mate/mint', { csrf, token: approverToken })).status).toBe(303);
    const session = String(store.activeLeadSession('alex')!.id);
    /** A frames stream's events until `synced` (or the wait runs out), then closed. */
    const framesUntilSynced = async (room: string, framed = true) => {
      const controller = new AbortController();
      const response = await fetch(url(`/live?room=${encodeURIComponent(room)}`), { headers: { cookie, ...(framed ? { 'x-toolroll-live': '1' } : {}) }, signal: controller.signal });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader(), decoder = new TextDecoder();
      const events: { event: string; data: Record<string, unknown> }[] = [];
      let buffer = '';
      const deadline = Date.now() + (framed ? 3_000 : 400);
      while (!events.some(one => one.event === 'synced') && Date.now() < deadline) {
        const next = await Promise.race([reader.read(), new Promise<null>(resolve => setTimeout(() => resolve(null), Math.max(1, deadline - Date.now())))]);
        if (next === null || next.done) break;
        buffer += decoder.decode(next.value, { stream: true });
        for (let cut = buffer.indexOf('\n\n'); cut >= 0; cut = buffer.indexOf('\n\n')) {
          const block = buffer.slice(0, cut); buffer = buffer.slice(cut + 2);
          const name = /^event: (.+)$/m.exec(block)?.[1], data = /^data: (.+)$/m.exec(block)?.[1];
          if (name !== undefined && data !== undefined) events.push({ event: name, data: JSON.parse(data) as Record<string, unknown> });
        }
      }
      controller.abort();
      return events;
    };
    // None running: an explicit idle word, then `synced`.
    expect((await framesUntilSynced('chat?task=a')).map(one => [one.event, one.data['state'] ?? null])).toEqual([['hello', null], ['turn', 'idle'], ['synced', null]]);
    // Running: its first snapshot, then `synced`.
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    subscriptionAnswers.push(async request => {
      request.onText?.('Looking at the run now.');
      await gate;
      return { ok: true, answer: { text: 'All done.', calls: [], tokensIn: 10, tokensOut: 5, reportedCostMicrousd: null } };
    });
    expect((await sendJson(cookie, { csrf, task: 'a', message: 'How is it going?', request: 'a'.repeat(32), 'request-session': session })).status).toBe(202);
    for (let wait = 0; wait < 100 && (await framesUntilSynced('chat?task=a')).every(one => one.event !== 'turn' || one.data['done'] !== false); wait += 1) await new Promise(done => setTimeout(done, 20));
    const running = await framesUntilSynced('chat?task=a');
    expect(running.map(one => one.event)).toEqual(['hello', 'turn', 'synced']);
    expect(running[1]!.data).toMatchObject({ done: false, seq: expect.any(Number) });
    // Just finished: the finished reply's last snapshot, then `synced` (never nothing, so a replacement can't keep a partial one).
    release();
    await settle();
    const finished = await framesUntilSynced('chat?task=a');
    expect(finished.map(one => one.event)).toEqual(['hello', 'turn', 'synced']);
    expect(finished[1]!.data).toMatchObject({ done: true, ok: true });
    // A plain (EventSource) reader hears nothing new: no hello, no idle or finished word, no `synced`.
    expect(await framesUntilSynced('chat?task=a', false)).toEqual([]);
  });

  test('responsive chat slice 1: membership partials reach the room settled, shaped and checked, never raw; a held-back key closes the preview; a failed reply is read back from its saved turn', async () => {
    store.setChatConfig({ provider: 'claude-subscription', model: 'default', dailyTurns: 50, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 }, 'alex', T0);
    const cookie = await login(), csrf = csrfFrom(await page(cookie));
    if (store.activeLeadSession('alex') === null) expect((await post(cookie, '/chat/mate/mint', { csrf, token: approverToken })).status).toBe(303);
    const session = String(store.activeLeadSession('alex')!.id);
    const room = await chatRoom(cookie, 'chat?task=a');
    let next!: () => void;
    const step = () => new Promise<void>(resolve => { next = resolve; });
    const key = `AKIA${'Q7'.repeat(8)}`;
    try {
      let gate = step();
      subscriptionAnswers.push(async request => {
        request.onText?.('Checking run #12 now, **bo');
        await gate; gate = step();
        request.onText?.(`Checking run #12 now, **bold** and ${key.slice(0, 6)}`);
        await gate; gate = step();
        request.onText?.(`Checking run #12 now, **bold** and ${key} `);
        await gate;
        return { ok: true, answer: { text: 'All done.', calls: [], tokensIn: 10, tokensOut: 5, reportedCostMicrousd: null } };
      });
      expect((await sendJson(cookie, { csrf, task: 'a', message: 'How is it going?', request: 'f'.repeat(32), 'request-session': session })).status).toBe(202);
      type Shown = { text: string; phase: string; status: string; done: boolean; ok: boolean; steps: Record<string, unknown>[] };
      const shown = () => room.turns as unknown as Shown[];
      // Settled and shaped: the unfinished bold run waits, and the run's id is dropped as in the final reply.
      await room.until(() => shown().some(one => one.text === 'Checking the run now,'));
      expect(shown().at(-1)).toMatchObject({ phase: 'writing', status: 'Writing…', done: false });
      next();
      // The tail could be the start of a key: nothing new shows while it can.
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(shown().every(one => !one.text.includes('AKIA'))).toBe(true);
      next();
      // The whole key arrives: the engine holds it back and every preview closes and clears at once.
      await room.until(() => shown().some(one => one.phase === 'closed'));
      expect(shown().find(one => one.phase === 'closed')).toMatchObject({ text: '', done: false });
      next();
      await room.until(() => shown().at(-1)?.done === true);
      expect(shown().at(-1)).toMatchObject({ done: true, ok: true });
      const everything = JSON.stringify(room.turns);
      for (const raw of ['#12', '**bo', 'AKIA']) expect(everything).not.toContain(raw);
      expect(shown().every(one => one.steps.every(entry => !('text' in entry)))).toBe(true);
      await settle();

      // A failed reply: its reason comes from the saved turn (a restart keeps it), not from process memory. The provider
      // didn't refuse the sign-in, so the read-back doesn't guess at one.
      subscriptionAnswers.push(async () => ({ ok: false, problem: 'provider-error' }));
      expect((await sendJson(cookie, { csrf, task: 'a', message: 'And now?', request: 'e'.repeat(32), 'request-session': session })).status).toBe(202);
      await room.until(() => shown().at(-1)?.done === true && shown().at(-1)?.ok === false);
      await settle();
      const read = await (await fetch(url('/t/a?format=workspace'), { headers: { cookie } })).json() as import('./browser-workspace.js').BrowserWorkspace;
      expect(read.conversation?.failure).toBe(leadFailureText('provider-error', null));
    } finally { room.close(); }
  });

  test('a revoked browser stream gets no reply started later by another session', async () => {
    const oldCookie = await login(); await mint(oldCookie);
    const old = await chatRoom(oldCookie, 'chat?task=a');
    const validCookie = await login(), csrf = csrfFrom(await page(validCookie));
    store.dropWebSession(PersistentSessions.hash(oldCookie.split('=')[1]!));
    const current = await chatRoom(validCookie, 'chat?task=a');
    try {
      script.push(() => answer([{ type: 'text', text: 'Private reply for the current session.' }]));
      expect((await sendJson(validCookie, { csrf, task: 'a', message: 'Read this task.', request: 'e'.repeat(32), 'request-session': '1' })).status).toBe(202);
      await current.until(() => current.turns.at(-1)?.done === true);
      await old.until(() => old.gone.length > 0);
      expect(current.turns.at(-1)).toMatchObject({ done: true, ok: true });
      expect(old.gone).toEqual(['chat?task=a']);
      expect(old.turns).toEqual([]);
      await settle();
    } finally { old.close(); current.close(); }
  });

  test('losing a chat project detaches only that room from the page stream', async () => {
    const cookie = await login(); await mint(cookie);
    const room = `chat?project=${encodeURIComponent(repoDir)}`;
    const current = await chatRoom(cookie, room, ['workspace']);
    try {
      await current.until(() => current.changes.includes('workspace'));
      store.handle.prepare("UPDATE approver SET projects_json = '[]' WHERE name = 'alex'").run();
      await current.until(() => current.gone.includes(room));
      const before = current.changes.length;
      store.createTask({ id: 'workspace-still-live', title: 'Another saved task' }, T0);
      await current.until(() => current.changes.length > before);
      expect(current.gone).toEqual([room]);
      expect(current.changes.at(-1)).toBe('workspace');
    } finally { current.close(); }
  });

  test.each(['session', 'generation', 'role', 'task access', 'project access'])(
    'a running chat re-proves %s before delivering another snapshot', async loss => {
      const cookie = await login(), csrf = await mint(cookie);
      const room = loss === 'project access' ? `chat?project=${encodeURIComponent(repoDir)}` : 'chat?task=a';
      const current = await chatRoom(cookie, room);
      let finish!: (value: Response) => void;
      script.push(() => new Promise<Response>(resolve => { finish = resolve; }) as unknown as Response);
      const fields = loss === 'project access' ? { project: repoDir } : { task: 'a' };
      try {
        expect((await sendJson(cookie, { csrf, ...fields, message: 'Read this work.', request: 'f'.repeat(32), 'request-session': '1' })).status).toBe(202);
        await current.until(() => current.turns.some(turn => turn.steps.length > 0));
        const before = current.turns.length;
        if (loss === 'session') store.dropWebSession(PersistentSessions.hash(cookie.split('=')[1]!));
        if (loss === 'generation') store.handle.prepare("UPDATE approver SET generation = generation + 1 WHERE name = 'alex'").run();
        if (loss === 'role') store.handle.prepare("UPDATE approver SET role = 'viewer' WHERE name = 'alex'").run();
        if (loss === 'task access' || loss === 'project access') store.handle.prepare("UPDATE approver SET projects_json = '[]' WHERE name = 'alex'").run();
        finish(answer([{ type: 'text', text: 'Private content after access ended.' }]));
        await current.until(() => current.gone.length > 0);
        expect(current.gone).toEqual([room]);
        expect(current.turns).toHaveLength(before);
        expect(JSON.stringify(current.turns)).not.toContain('Private content after access ended.');
        await settle();
      } finally { current.close(); }
    });

  test('the default chat room drops a delayed reply when its saved project ceiling is no longer admitted', async () => {
    const cookie = await login(), csrf = await mint(cookie);
    const current = await chatRoom(cookie);
    let finish!: (value: Response) => void;
    script.push(() => new Promise<Response>(resolve => { finish = resolve; }) as unknown as Response);
    try {
      expect((await sendJson(cookie, { csrf, message: 'Read the current project.', request: 'a'.repeat(32), 'request-session': '1' })).status).toBe(202);
      await current.until(() => current.turns.some(turn => turn.steps.length > 0));
      const before = current.turns.length;
      admittedRepos = [];
      finish(answer([{ type: 'text', text: 'Private content after project admission ended.' }]));
      await current.until(() => current.gone.length > 0 || current.turns.at(-1)?.done === true);
      expect(current.gone).toEqual(['chat']);
      expect(current.turns).toHaveLength(before);
      expect(JSON.stringify(current.turns)).not.toContain('Private content after project admission ended.');
      await settle();
    } finally { current.close(); }
  });

  test('the lead queue: a message sent while the lead answers waits, joins that answer where it was read, and a removed one is never sent', async () => {
    const cookie = await login(); const csrf = await mint(cookie);
    let finish!: (value: Response) => void;
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    script.push(
      () => new Promise<Response>(resolve => { finish = resolve; entered(); }) as unknown as Response,
      () => answer([{ type: 'text', text: 'Second answered.' }]),
    );
    expect((await sendJson(cookie, { csrf, message: 'First question.', request: 'a'.repeat(32), 'request-session': '1' })).status).toBe(202);
    await waiting;
    // The lead is answering: the next message is saved and waits — never refused.
    const second = await sendJson(cookie, { csrf, message: 'Second question.', request: 'b'.repeat(32), 'request-session': '1' });
    expect(second.status).toBe(202);
    const queued = await second.json() as { ok: boolean; queued: boolean; request: string; message: number };
    expect(queued).toMatchObject({ ok: true, queued: true, request: 'b'.repeat(32) });
    // A queued send counts as received: an acknowledgement lost on the way never holds the draft.
    expect(await (await fetch(url(`/chat/mate/status?request=${'b'.repeat(32)}`), { headers: { cookie } })).json()).toMatchObject({ received: true });
    // A message with a key in it never waits: nothing is saved, and the engine refuses it as when the lead is free —
    // without touching the running reply's live display (the first finished snapshot is the first reply's own).
    const room = await chatRoom(cookie);
    await room.until(() => room.turns.length > 0);
    expect(room.turns.at(-1)).toMatchObject({ done: false });
    const secret = await sendJson(cookie, { csrf, message: `Use AKIA${'Q'.repeat(16)} for this.`, request: 'e'.repeat(32), 'request-session': '1' });
    expect(secret.status).toBe(202);
    expect(await secret.json()).not.toHaveProperty('queued');
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(store.handle.prepare("SELECT COUNT(*) AS n FROM lead_message WHERE text LIKE '%AKIA%'").get()).toEqual({ n: 0 });
    expect(store.handle.prepare("SELECT COUNT(*) AS n FROM lead_queue WHERE request_id = ?").get('e'.repeat(32))).toEqual({ n: 0 });
    // A retry of the same request is the same message, not a second one.
    expect(await (await sendJson(cookie, { csrf, message: 'Second question.', request: 'b'.repeat(32), 'request-session': '1' })).json()).toMatchObject({ queued: true, message: queued.message });
    const third = await (await sendJson(cookie, { csrf, message: 'Never mind that.', request: 'c'.repeat(32), 'request-session': '1' })).json() as { message: number };
    const removed = await w.postTo(`/chat/queued/${third.message}/remove`, { cookie, origin: base, accept: 'application/json' }, { csrf });
    expect(removed.status).toBe(200);
    // The Mac app removes through the engine route: the same rule, one message at a time.
    const fourth = await (await sendJson(cookie, { csrf, message: 'Nor that.', request: 'd'.repeat(32), 'request-session': '1' })).json() as { message: number };
    const engineRemove = async (message: number | string) => (await w.postTo('/engine/chat/queued-remove', { cookie, origin: base, accept: 'application/json' }, { csrf, message: String(message) })).status;
    expect(await engineRemove('not-a-number')).toBe(404);
    expect(await engineRemove(fourth.message + 1000)).toBe(404);
    expect(await engineRemove(fourth.message)).toBe(200);
    expect(await engineRemove(fourth.message)).toBe(409);
    expect(store.handle.prepare("SELECT status FROM lead_queue WHERE message = ?").get(fourth.message)).toEqual({ status: 'cancelled' });
    // The thread shows it waiting, with Remove; the removed one says it was not sent.
    const shown = await (await fetch(url('/chat?format=workspace'), { headers: { cookie } })).json() as { conversation: { messages: { blocks: unknown[] }[] } };
    expect(JSON.stringify(shown.conversation.messages)).toContain(`"messageId":${queued.message}`);
    const html = await page(cookie);
    expect(html).toContain(`data-queued="${queued.message}" data-queue-state="queued"`);
    expect(html).toContain(`/chat/queued/${queued.message}/remove`);
    expect(html).toContain(`data-queued="${third.message}" data-queue-state="cancelled"`);
    // The step ends; the same answer reads the second message and goes on (requirement 1.2), in order.
    finish(answer([{ type: 'text', text: 'First answered.' }]));
    await room.until(() => room.turns.some(one => one.done));
    expect(room.turns.find(one => one.done)).toMatchObject({ done: true, ok: true });
    room.close();
    for (let i = 0; i < 300 && store.handle.prepare("SELECT status FROM lead_queue WHERE message = ?").get(queued.message)?.['status'] !== 'answered'; i++) await new Promise(resolve => setTimeout(resolve, 20));
    expect(store.handle.prepare("SELECT status FROM lead_queue WHERE message = ?").get(queued.message)).toEqual({ status: 'answered' });
    expect(store.handle.prepare("SELECT pending, turn IS NOT NULL AS bound FROM lead_message WHERE id = ?").get(queued.message)).toEqual({ pending: 0, bound: 1 });
    const texts = store.listLeadMessages(store.getLeadThread(store.handle.prepare("SELECT thread FROM lead_queue WHERE message = ?").get(queued.message)!['thread'] as number)!.id, 20).map(one => one.text);
    expect(texts).toEqual(['First question.', 'Second question.', '', '', 'Second answered.']);
    // What it had already said stays above the message it then read.
    const saved = JSON.parse(String(store.handle.prepare("SELECT work FROM lead_message WHERE text = 'Second answered.'").get()!['work'])) as { parts: { kind: string; text?: string; message?: number }[] };
    expect(saved.parts).toEqual([expect.objectContaining({ kind: 'say', text: 'First answered.' }), expect.objectContaining({ kind: 'message', message: queued.message, text: 'Second question.' })]);
    // The removed message never ran: never admitted, its words forgotten, and one turn answered both.
    expect(store.handle.prepare("SELECT status FROM lead_queue WHERE message = ?").get(third.message)).toEqual({ status: 'cancelled' });
    expect(store.handle.prepare("SELECT pending, text, turn FROM lead_message WHERE id = ?").get(third.message)).toEqual({ pending: 1, text: '', turn: null });
    expect(store.handle.prepare("SELECT COUNT(*) AS n FROM mate_turn").get()).toEqual({ n: 1 });
    expect(script).toHaveLength(0);
    await settle();
  });

  test('chat streaming preserves each tool outcome, including failure in an answered turn, alongside legacy labels', async () => {
    const cookie = await login(); const csrf = await mint(cookie);
    let finish!: (value: Response) => void;
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    script.push(
      // get_flows is found first (lead tools on demand); the two calls run in the next step.
      () => answer([{ type: 'tool_use', id: 'ft', name: 'find_tools', input: { query: 'read the flows' } }]),
      () => answer([
        { type: 'tool_use', id: 'f1', name: 'get_flows', input: { flow: 999 } },
        { type: 'tool_use', id: 'f2', name: 'get_flows', input: {} },
      ]),
      () => new Promise<Response>(resolve => { finish = resolve; entered(); }) as unknown as Response,
    );
    expect((await sendJson(cookie, { csrf, message: 'Read the flows.', request: 'd'.repeat(32), 'request-session': '1' })).status).toBe(202);
    await waiting;
    // A page that opens while the reply runs hears where it stands at once.
    const page = await chatRoom(cookie);
    try {
      const [snapshot] = await page.until(() => page.turns.length > 0 && (page.turns.at(-1)?.steps.length ?? 0) >= 2);
      expect(snapshot!.done).toBe(false);
      expect(snapshot!.steps[1]!.tools).toEqual(['Reading the flows', 'Reading the flows']);
      expect(snapshot!.steps[1]!.toolCalls).toEqual([
        { id: expect.any(String), label: 'Reading the flows', state: 'failed', reason: 'No such flow in your projects.' },
        { id: expect.any(String), label: 'Reading the flows', state: 'succeeded' },
      ]);
      expect(snapshot!.steps[1]!.toolCalls[0]!.id).not.toBe(snapshot!.steps[1]!.toolCalls[1]!.id);
    } finally {
      finish(answer([{ type: 'text', text: 'That flow is unavailable. I checked the list.' }]));
      await page.until(() => page.turns.at(-1)?.done === true);
      page.close();
    }
    expect(page.turns.at(-1)).toMatchObject({ done: true, ok: true, steps: [{ toolCalls: [{ state: 'succeeded' }] }, { toolCalls: [{ state: 'failed', reason: 'No such flow in your projects.' }, { state: 'succeeded' }] }, { tools: [] }] });
    await settle();
  });

  test('v77: task and project pages dock their own threads, and the chat list names them', async () => {
    const cookie = await login(); const csrf = await mint(cookie);
    type Workspace = import('./browser-workspace.js').BrowserWorkspace;
    // The task page docks task a's own conversation beside its view, and
    // drops its own Ask tab (the panel is the Ask view).
    const taskRead = await (await fetch(url('/t/a?format=workspace'), { headers: { cookie } })).json() as Workspace;
    expect(taskRead.view?.kind).toBe('task');
    expect(taskRead.conversation).toMatchObject({ taskId: 'a', messages: [] });
    expect((taskRead.view as import('./browser-workspace.js').BrowserTaskView).tabs).toEqual([]);
    // A project message lands in the project's thread, not the lead's.
    script.push(() => answer([{ type: 'text', text: 'Two tasks are queued here.' }]));
    const sent = await sendJson(cookie, { csrf, project: repoDir, message: 'What is queued?', request: 'a'.repeat(32), 'request-session': '1' });
    expect(sent.status).toBe(202);
    expect(await sent.json()).toMatchObject({ ok: true, project: repoDir });
    await settle();
    const projectThread = store.liveLeadThreadFor('alex', { kind: 'project', key: repoDir })!;
    expect(store.listLeadMessages(projectThread.id, 10).map(one => one.text)).toEqual(['What is queued?', 'Two tasks are queued here.']);
    const lead = store.liveLeadThreadFor('alex');
    expect(lead === null ? [] : store.listLeadMessages(lead.id, 10)).toEqual([]);
    // The chat list names it on every page (Work for that project included: Work docks no conversation, S2a).
    const projectRead = await (await fetch(url(`/?project=${encodeURIComponent(repoDir)}&format=workspace`), { headers: { cookie } })).json() as Workspace;
    expect(projectRead.view?.kind).toBe('work');
    expect(projectRead.conversation).toBeNull();
    expect(projectRead.chats).toEqual([expect.objectContaining({ kind: 'project', href: `/chat?project=${encodeURIComponent(repoDir)}`, active: false })]);
    // The project's own chat page speaks in the same thread.
    const projectChat = await (await fetch(url(`/chat?project=${encodeURIComponent(repoDir)}&format=workspace`), { headers: { cookie } })).json() as Workspace;
    expect(projectChat.conversation!.messages).toHaveLength(2);
    expect(projectChat.chats![0]).toMatchObject({ active: true });
    // A project outside this console is refused, on the page and on send.
    expect((await fetch(url('/chat?project=%2Fnot%2Fhere'), { headers: { cookie }, redirect: 'manual' })).status).toBe(404);
    expect((await sendJson(cookie, { csrf, project: '/not/here', message: 'Hi', request: 'b'.repeat(32), 'request-session': '1' })).status).toBe(404);
  });

  test('React task page frames the same parts as the HTML fallback', async () => {
    const cookie = await login();
    // The approval box's frame (`decide=0`: the decision card is the default for a waiting plan).
    const response = await fetch(url('/t/a?format=workspace&decide=0'), { headers: { cookie } });
    expect(response.status).toBe(200);
    const data = await response.json() as import('./browser-workspace.js').BrowserWorkspace;
    // The scope awaits a signature, so the page is sensitive (no chrome
    // scripts); the rebuilt view still frames the exact ceremony.
    expect(data.sensitive).toBe(true);
    expect(data.view?.kind).toBe('task');
    const task = data.view as import('./browser-workspace.js').BrowserTaskView;
    expect(task).toMatchObject({ id: 'a', title: 'task a', tabs: [{ label: 'Overview', href: '/t/a', active: true }, { label: 'Ask', active: false }] });
    expect(task.status).toMatchObject({ status: { headline: 'Needs you' } });
    expect(task.approve).toMatchObject({ action: '/t/a/approve' });
    expect(task.approve!.facts.passwordless).toBe(false);
    expect(task.facts.find(fact => fact.label === 'Plan')?.parts).toEqual(['not approved']);
    expect(task.sections.map(one => one.id)).toContain('scope');
    expect(task.manage.map(one => one.id)).toContain('task-diagnostics');
    expect(task.cancel).toMatchObject({ open: false, action: '/t/a/cancel' });
    const { drawView } = await import('./workspace-ssr.js');
    const rendered = htmlString(drawView(task, data.csrf, { zone: 'UTC', locale: 'en-US', width: 1280 }, Date.now())!);
    expect(rendered).toContain('data-task-approval="true"');
    expect(rendered).toContain('data-approval-kind="standard"');
    expect(rendered).toContain('action="/t/a/cancel"');
  });

  test('React project links narrow reads without changing the selected project', async () => {
    const cookie = await login();
    const target = `/?project=${encodeURIComponent(repoDir)}&format=workspace`;
    const response = await fetch(url(target), { headers: { cookie } });
    expect(response.status).toBe(200);
    const data = await response.json() as import('./browser-workspace.js').BrowserWorkspace;
    expect(data.crew.map(one => one.id).sort()).toEqual(['a', 'b']);
    expect(data.path).toBe(`/?project=${encodeURIComponent(repoDir)}`);
    // Work's list (S2a): its segments keep the project filter, rows keep their ids and task links.
    expect(data.view?.kind).toBe('work');
    const tasksView = (data.view as import('./browser-workspace.js').BrowserWorkView).list;
    expect(tasksView.tabs.map(tab => new URL(tab.href, base).searchParams.get('project'))).toEqual(tasksView.tabs.map(() => repoDir));
    expect(tasksView.tabs.map(tab => tab.label)).toEqual(['All', 'Needs you', 'Ready', 'Running', 'Queued', 'Complete']);
    expect(tasksView.tabs.find(tab => tab.active)?.label).toBe('All');
    expect(tasksView.rows.map(row => row.id).sort()).toEqual(['a', 'b']);
    expect(tasksView.rows.every(row => row.href.startsWith("/t/"))).toBe(true);
    expect((await fetch(url('/?project=%2Fforeign&format=workspace'), { headers: { cookie } })).status).toBe(404);
    expect((await fetch(url(`/?project=${encodeURIComponent(repoDir)}&project=%2Fforeign&format=workspace`), { headers: { cookie } })).status).toBe(404);
  });

  test("the mint card is the one password ceremony; the thread then takes messages without one", async () => {
    const cookie = await login();
    const before = await page(cookie);
    expect(before).toContain('action="/chat/mate/mint"');
    expect(before).not.toContain('class="thread"');
    const csrf = csrfFrom(before);
    expect(before).not.toContain('name="hours"');
    // The signed-in approver starts their own conversation without a second
    // password; a wrong password, when one is sent, is still refused.
    const wrong = await post(cookie, "/chat/mate/mint", { csrf, "ceiling-usd": "5", token: "not-the-password" });
    expect(decodeURIComponent(wrong.headers.get("location") ?? "")).toContain("That password did not match.");
    expect(store.activeLeadSession("alex")).toBeNull();
    const badTerms = await post(cookie, "/chat/mate/mint", { csrf, "ceiling-usd": "0", token: approverToken });
    expect(badTerms.headers.get("location") ?? "").toContain("dollar");
    await mint(cookie, "5");
    const session = store.activeLeadSession("alex");
    expect(session).toMatchObject({ approver: "alex", ceilingMicrousd: 5_000_000, spentMicrousd: 0 });
    const thread = await page(cookie);
    const workspace = workspaceOf(thread);
    expect(workspace).toMatchObject({ csrf, user: 'alex', conversation: { sessionId: session!.id, pendingTurnId: null, taskId: null } });
    expect(JSON.stringify(workspace.controls)).not.toContain('name="token"');
    expect(thread).not.toContain('name="token"');
    expect(workspace.controls).toMatchObject({ spentWords: "$0.00", ceilingWords: "$5.00" });
    expect(workspace.controls?.startedAt).toBeDefined();
  });

  test("the start form's follow field: no field keeps the default, follow=no turns it off, a later follow=yes turns it on", async () => {
    const cookie = await login();
    const before = await page(cookie);
    const csrf = csrfFrom(before);
    // The form always sends follow=no and, ticked, also follow=yes; a first-time owner sees the box ticked.
    expect(before).toContain('<input type="hidden" name="follow" value="no"/>');
    expect(before).toContain('<input type="checkbox" name="follow" checked="" value="yes"/>');
    const start = async (follow: [string, string][]) => {
      expect((await post(cookie, "/chat/mate/mint", [["csrf", csrf], ["ceiling-usd", "5"], ["token", approverToken], ...follow])).status).toBe(303);
      expect(store.activeLeadSession("alex")).not.toBeNull();
      return leadFollowStatus(store, "alex").enabled;
    };
    // A first-time owner who sends no follow field gets an enabled grant.
    expect(await start([])).toBe(true);
    // Only an explicit follow=no turns it off on the new conversation.
    expect(await start([["follow", "no"]])).toBe(false);
    // No field after that keeps the carried off, and the form now shows the box unticked.
    expect(await start([])).toBe(false);
    await post(cookie, "/chat/mate/end", { csrf });
    expect(await page(cookie)).toContain('<input type="checkbox" name="follow" value="yes"/>');
    // An explicit on wins over the earlier off, whichever order the fields arrive in.
    expect(await start([["follow", "no"], ["follow", "yes"]])).toBe(true);
    expect(await start([["follow", "no"]])).toBe(false);
    expect(await start([["follow", "yes"]])).toBe(true);
    expect(await start([["follow", "yes"], ["follow", "no"]])).toBe(true);
    expect(await start([])).toBe(true);
  });

  test("a Start card on web chat: Review and start opens the whole terms; I confirm this exact action files, approves and marks one small task and wakes the builder", async () => {
    const dropSizer = installFilingSizer(async () => ({ size: "small", risky: false, reason: "one word" })); sizingOn(store);
    try {
      const cookie = await login(); const csrf = await mint(cookie);
      script.push(
        () => answer([{ type: "tool_use", id: "cap", name: "get_capabilities", input: { repo: "r1" } }]),
        () => answer([{ type: "tool_use", id: "start", name: "propose_start", input: { repo: "r1", title: "Fix the typo in the footer" } }]),
        () => answer([{ type: "text", text: "Review it and start." }]),
      );
      expect((await post(cookie, "/chat", { csrf, message: "just fix the typo in the footer" })).status).toBe(303);
      await settle();
      const html = await page(cookie);
      const card = /<li[^>]*data-card-kind="action"[^>]*>([\s\S]*?)<\/li>/.exec(html)?.[1] ?? "";
      expect(card).toContain("Start work in ");
      expect(card).toContain("Review and start");
      // The web card leaves the terms to the review page and confirms nothing itself.
      expect(card).not.toContain("/confirm");
      const proposal = store.handle.prepare("SELECT id FROM lead_proposal WHERE kind = 'action'").get()!["id"];
      const review = await (await fetch(url(`/chat/action/${proposal}`), { headers: { cookie } })).text();
      expect(review).toContain("Starts now as a small change. If it grows past 3 files or 150 changed lines, it waits for you to approve it again.");
      expect(review).toContain("I confirm this exact action");
      const nonce = /name="nonce" value="([0-9a-f]+)"/.exec(review)?.[1] ?? "";
      expect(store.handle.prepare("SELECT COUNT(*) AS n FROM task WHERE id NOT IN ('a','b')").get()?.["n"]).toBe(0);
      const wake = store.wakeSeq();
      expect((await post(cookie, `/chat/proposal/${proposal}/confirm`, { csrf, nonce, confirm: "yes", return: "/chat" })).status).toBe(303);
      const started = store.handle.prepare("SELECT external_id FROM task_ref WHERE fast_start_at IS NOT NULL").get();
      expect(started).toBeDefined();
      expect(store.getScope(String(started!["external_id"]))).toMatchObject({ approvalBasis: "chat" });
      expect(store.wakeSeq()).toBeGreaterThan(wake);
      expect(store.getLeadProposal(Number(proposal))?.outcome).toMatchObject({ ok: true, via: "web", said: "Started. It's building now." });
    } finally { dropSizer(); }
  });

  test("navigation cards offer one labelled link without implying a pending approval", async () => {
    const cookie = await login(); const csrf = await mint(cookie);
    script.push(
      () => answer([
        { type: "tool_use", id: "open-a", name: "show_control", input: { control: "result", task: "a" } },
        { type: "tool_use", id: "hold-b", name: "propose_hold", input: { task: "b", reason: "Wait for the operator's review." } },
      ]),
      () => answer([{ type: "text", text: "Review task a. The pause for task b still needs your confirmation." }]),
    );
    expect((await post(cookie, "/chat", { csrf, message: "Show task a and propose pausing b" })).status).toBe(303);
    await settle();
    const html = await page(cookie);
    const card = /<li[^>]*data-card-kind="control"[^>]*>([\s\S]*?)<\/li>/.exec(html)?.[1];
    expect(card).toBeDefined();
    expect(card?.match(/<a /g)).toHaveLength(1);
    expect(card).not.toMatch(/pending|proposed by|Open control|<form/);
    const hold = /<li[^>]*data-card-kind="hold"[^>]*>([\s\S]*?)<\/li>/.exec(html)?.[1];
    expect(hold).toContain("Needs you");
    expect(hold).toContain("data-card-confirm");
    expect(store.activeHold(store.refFor("built-in", "b").id, clockNow)).toBeNull();
  });

  test("browser send receipts survive repeated POSTs without duplicating a completed turn", async () => {
    const cookie = await login(); const csrf = await mint(cookie);
    const html = await page(cookie);
    const request = /name="request" value="([a-f0-9]{32})"/.exec(html)![1]!;
    const session = store.activeLeadSession("alex")!.id;
    const fields = { csrf, message: "What needs me?", request, "request-session": String(session) };
    script.push(() => answer([{ type: "text", text: "Here is the current picture." }]));
    expect((await post(cookie, "/chat", fields)).status).toBe(303); await settle();
    expect((await post(cookie, "/chat", fields)).status).toBe(303); await settle();
    expect(store.recentLeadTurns("alex", 10)).toHaveLength(1);
    const state = await fetch(url(`/chat/mate/status?request=${request}`), { headers: { cookie } });
    expect(await state.json()).toMatchObject({ session, task: "", received: true, pending: false, version: expect.stringMatching(/^[a-f0-9]{16}$/) });
    expect(await (await fetch(url("/chat/mate/status?request=bad"), { headers: { cookie } })).json()).toMatchObject({ received: false });
    await post(cookie, "/chat", { ...fields, message: "Different work" }); await settle();
    expect(store.recentLeadTurns("alex", 10)).toHaveLength(1);
    expect(await page(cookie)).toContain("different text or task context");
    const wrongSession = await post(cookie, "/chat", { ...fields, "request-session": String(session + 1) });
    expect(decodeURIComponent(wrongSession.headers.get("location")!)).toContain("conversation changed");
    expect((await post(cookie, "/chat", { ...fields, csrf: "bad" })).status).toBe(403);
    expect((await fetch(url("/chat/mate/status"), { redirect: "manual" })).status).toBe(303);
    expect((await fetch(url("/chat/mate/status"), { headers: { authorization: `Bearer alex:${approverToken}` } })).status).toBe(403);
  });

  test("a task's Ask view stays in the unified thread and confirms guidance without losing context", async () => {
    const cookie = await login();

    let html = await (await fetch(url("/chat?task=a"), { headers: { cookie } })).text();
    expect(html).toContain('<p class="plan-sheet-lead">do a</p>');
    expect(html).toContain('<h3 class="plan-sheet-h">Done when</h3>');
    expect(html).toContain('type="password"');
    expect(html.match(/<button type="submit" data-primary-action="">Approve<\/button>/g)).toHaveLength(1);
    expect(html).toContain('action="/t/a/approve"');
    expect(html).toContain('name="return" value="/chat?task=a"');
    // Under its open approval form the status doesn't follow the task's room (focus.live; the form keeps its terms).
    expect(workspaceOf(html).focus?.live).toBeNull();
    const csrf = csrfFrom(html);
    const safeFragment = await (await fetch(url("/chat/task-status?task=a"), { headers: { cookie } })).text();
    expect(safeFragment).toContain('data-primary-action="">Review plan</a>');
    expect(safeFragment).not.toContain('type="password"');

    const nonce = /name="nonce" value="([0-9a-f]+)"/.exec(html)?.[1];
    const digest = /name="digest" value="([0-9a-f]+)"/.exec(html)?.[1];
    if (nonce === undefined || digest === undefined) throw new Error("no focused-chat approval ceremony");
    const approved = await post(cookie, "/t/a/approve", { csrf, nonce, digest, token: approverToken, return: "/chat?task=a" });
    expect(approved.status).toBe(303);
    expect(approved.headers.get("location")).toBe("/chat?task=a");
    expect(approvalOf(store.getScope("a"))).toMatchObject({ approved: true, by: "alex" });
    html = await (await fetch(url("/chat?task=a"), { headers: { cookie } })).text();
    // Approved, the status follows the task's room again: the page reads itself on its change (live-task.tsx).
    expect(workspaceOf(html).focus?.live).toEqual({ room: "task:a" });
    expect(html).not.toContain('action="/t/a/approve"');
    const fragment = await (await fetch(url("/chat/task-status?task=a"), { headers: { cookie } })).text();
    expect(fragment).toContain('id="task-chat-live"');

    const minted = await post(cookie, "/chat/mate/mint", { csrf, "ceiling-usd": "5", token: approverToken, return: "/chat?task=a" });
    expect(minted.status).toBe(303);
    expect(minted.headers.get("location")).toBe("/chat?task=a");

    const unknown = await post(cookie, "/chat", { csrf, task: "not-in-this-workspace", message: "do something" });
    expect(decodeURIComponent(unknown.headers.get("location") ?? "")).toContain("not available in this workspace");
    expect(store.recentLeadTurns("alex", 5)).toEqual([]);

    script.push(
      () => answer([
        { type: "tool_use", id: "r1", name: "get_task", input: { task: "a" } },
        { type: "tool_use", id: "s1", name: "propose_steer", input: { task: "a", note: "Polish the compact mobile navigation before broadening the sidebar." } },
      ]),
      () => answer([{ type: "text", text: "I drafted focused guidance for the next attempt." }]),
    );
    const sent = await post(cookie, "/chat", { csrf, task: "a", message: "Make the next pass focus on the mobile navigation." });
    expect(sent.status).toBe(303);
    expect(sent.headers.get("location")).toBe("/chat?task=a#latest");
    await settle();

    html = await (await fetch(url("/chat?task=a"), { headers: { cookie } })).text();
    expect(html).toContain('data-card-kind="steer"');
    expect(html).toContain("Guidance for the agent");
    expect(html).toContain("The task’s scope doesn’t change.");
    expect(html).toContain('name="task" value="a"');
    expect(html).toContain("data-card-confirm");
    expect(html).toContain("I drafted focused guidance for the next attempt.");
    expect(store.listSteerNotes(store.refFor("built-in", "a").id)).toEqual([]);

    const confirmed = await post(cookie, "/chat/proposal/1/confirm", { csrf, return: "/chat?task=a" });
    expect(confirmed.status).toBe(303);
    expect(confirmed.headers.get("location")).toBe("/chat?task=a#latest");
    expect(store.listSteerNotes(store.refFor("built-in", "a").id)).toMatchObject([
      { note: "Polish the compact mobile navigation before broadening the sidebar.", author: "lead for alex, confirmed", authorshipState: "verified", attachedRun: null },
    ]);
  });

  test("chat-steer: the lead reads the current agents, proposes a confirmation-gated agent change, the card says exactly what changes, and confirming goes through the authenticated route edit", async () => {
    store.setPhaseTierConfig("installation", "plan", "strong", "codex", "gpt-5-codex", "test", T0);
    const cookie = await login();
    let html = await (await fetch(url("/chat?task=a"), { headers: { cookie } })).text();
    const csrf = csrfFrom(html);
    const minted = await post(cookie, "/chat/mate/mint", { csrf, "ceiling-usd": "5", token: approverToken, return: "/chat?task=a" });
    expect(minted.status).toBe(303);
    // Approve the scope as it stands so the change has an approval to stale.
    const scope = store.getScope("a")!;
    expect(approve(store, "a", "alex", clockNow, scope.digest, approverToken).ok).toBe(true);
    script.push(
      () => answer([{ type: "tool_use", id: "load", name: "find_tools", input: { query: "get_agents, propose_agents" } }]),
      () => answer([{ type: "tool_use", id: "g1", name: "get_agents", input: { task: "a" } }]),
      () => {
        return answer([{ type: "tool_use", id: "p1", name: "propose_agents", input: { task: "a", role: "planner", agent: { provider: "codex", model: "gpt-5-codex" }, why: "the change touches money" } }]);
      },
      () => answer([{ type: "text", text: "I propose planning on codex · gpt-5-codex." }]),
    );
    const sent = await post(cookie, "/chat", { csrf, task: "a", message: "Who plans this, and can we use the stronger planner?" });
    expect(sent.status).toBe(303);
    await settle();
    // The turn ran both tools and answered; the proposal waits pending.
    expect(store.recentLeadTurns("alex", 1)[0]).toMatchObject({ state: "answered" });
    expect(store.getLeadProposal(1)).toMatchObject({ kind: "agents", state: "pending", payload: expect.objectContaining({ task: "a", phase: "plan", provider: "codex", model: "gpt-5-codex", approval: "approved", before: "claude · sonnet plans, builds, and repairs" }) });
    // The card: the role, the exact agent, the approval consequence.
    html = (await (await fetch(url("/chat?task=a"), { headers: { cookie } })).text()).replace(/<!-- -->/g, "");
    expect(html).toContain('data-card-kind="agents"');
    expect(html).toContain("Agents change");
    expect(html).toContain("planner on <span class=\"mono\">codex · gpt-5-codex</span>");
    expect(html).toContain("<dt>agents now</dt><dd>claude · sonnet plans, builds, and repairs</dd>");
    expect(html).toContain("The current approval no longer covers the task afterwards — approve it again on the task.");
    expect(store.refFor("built-in", "a").routeOverrides).toEqual([]);
    expect(approvalOf(store.getScope("a"))).toMatchObject({ approved: true });
    // Confirming is the operator's own act through the one route edit: recorded as alex, the approval staled.
    const confirmed = await post(cookie, "/chat/proposal/1/confirm", { csrf, return: "/chat?task=a" });
    expect(confirmed.status).toBe(303);
    const ref = store.refFor("built-in", "a");
    expect(ref.routeOverrides).toEqual([expect.objectContaining({ phase: "plan", provider: "codex", model: "gpt-5-codex", by: "alex" })]);
    expect(approvalOf(store.getScope("a"))).toMatchObject({ approved: false, reason: "changed" });
    html = await (await fetch(url("/chat?task=a"), { headers: { cookie } })).text();
    expect(html).toContain("the planner is now codex · gpt-5-codex — the earlier approval no longer covers this task; approve it again");
  });

  test("a focused chat answers a blocking decision and returns to the same conversation", async () => {
    const ref = store.refFor("built-in", "a").id;
    const scope = store.getScope("a");
    if (scope === null) throw new Error("no scope");
    expect(approve(store, "a", "alex", clockNow, scope.digest, approverToken)).toMatchObject({ ok: true });
    const run = store.startRun({ taskRef: ref, leaseId: "decision-lease", runner: "builder", branch: "standing-orders/a", worktree: "/tmp/a", now: clockNow, ...presented(store, ref, "builder") });
    const decision = store.saveDecision({
      run,
      urgency: "blocking",
      recap: "The layout can preserve or replace the existing navigation.",
      question: "Keep the familiar navigation structure?",
      options: [
        { id: "keep", label: "Keep it", consequence: "The information architecture stays familiar.", reversible: true },
        { id: "replace", label: "Replace it", consequence: "The old structure is removed.", reversible: false },
      ],
      recommendation: "keep",
    }, clockNow);
    const cookie = await login();
    const html = await (await fetch(url("/chat?task=a"), { headers: { cookie } })).text();
    const csrf = csrfFrom(html);
    expect(html).toContain("Needs your answer");
    expect(html).toContain('The old structure is removed.');
    expect(html).toContain('Can&#x27;t be undone');
    expect(html).toContain(`action="/d/${decision}/answer"`);
    expect(html).toContain('name="return" value="/chat?task=a"');
    expect(html).toContain(`/d/${decision}?return=%2Fchat%3Ftask%3Da`);

    const answered = await post(cookie, `/d/${decision}/answer`, { csrf, choice: "keep", return: "/chat?task=a" });
    expect(answered.status).toBe(303);
    expect(answered.headers.get("location")).toBe("/chat?task=a");
    expect(store.getDecision(decision)).toMatchObject({ state: "answered", choice: "keep", answeredBy: "alex" });
    const refreshed = await (await fetch(url("/chat?task=a"), { headers: { cookie } })).text();
    expect(refreshed).not.toContain("Keep the familiar navigation structure?");
  });

  test("a task filed from chat hands off directly to its focused conversation", async () => {
    const cookie = await login();
    const csrf = await mint(cookie, "5");
    script.push(
      () => answer([{ type: "tool_use", id: "g0", name: "get_capabilities", input: { repo: "r1" } }]),
      () => answer([{ type: "tool_use", id: "p1", name: "propose_task", input: {
        repo: "r1",
        title: "Polish the result cockpit",
        goal: "Make completed work faster to review.",
        acceptance: [{ id: "c1", statement: "A reviewer can understand the result quickly.", evidence: ["manual-review"] }],
        planning: "required",
      } }]),
      () => answer([{ type: "text", text: "I drafted the task for confirmation." }]),
    );
    const sent = await post(cookie, "/chat", { csrf, message: "Add a focused result cockpit." });
    expect(sent.status).toBe(303);
    await settle();
    let html = await page(cookie);
    expect(html).toContain('data-card-kind="task"');
    expect(html).toContain("inspect the project and draft a plan first");
    const confirmed = await post(cookie, "/chat/proposal/1/confirm", { csrf });
    expect(confirmed.status).toBe(303);
    const proposal = store.getLeadProposal(1);
    const taskId = typeof proposal?.outcome?.["taskId"] === "string" ? proposal.outcome["taskId"] : null;
    if (taskId === null) throw new Error("the task proposal did not file");
    expect(store.lookupRef(taskId)?.plan).toBe("requested");
    // Package 2: the confirmation leads to the task it actually created —
    // the id is the door's recorded outcome — and the card names it.
    expect(confirmed.headers.get("location")).toBe(`/chat?task=${taskId}#task-chat-live`);
    html = await page(cookie);
    expect(html).toContain("the planner is reading the project before you approve anything");
    const focused = await (await fetch(url(`/chat?task=${taskId}`), { headers: { cookie } })).text();
    // Since f53b7f1 the task status card alone names planning: the live
    // region carries the requested plan and no second planning card.
    expect(focused).toContain('data-plan="requested"');
    expect(focused).toContain(`data-chat-task="${taskId}"`);
    // Confirming again creates no second task: the door says so, no redirect into a lens.
    const again = await post(cookie, "/chat/proposal/1/confirm", { csrf });
    expect(again.headers.get("location")).toBe("/chat#latest");
    expect(store.listTasks().filter(one => one.title === "Polish the result cockpit")).toHaveLength(1);
    expect(store.getLeadProposal(1)?.state).toBe("confirmed");
  });

  test("a logged-in Codex membership has no dollar maximum in setup, minting, or the live conversation", async () => {
    const cookie = await login();
    let html = await page(cookie);
    const csrf = csrfFrom(html);
    const configured = await post(cookie, "/chat/config", {
      csrf,
      provider: "codex-subscription",
      model: "default",
      "weekly-usd": "100",
      "daily-turns": "25",
      token: approverToken,
    });
    expect(configured.status).toBe(303);
    expect(store.getChatConfig()).toMatchObject({ provider: "codex-subscription", model: "default", dailyTurns: 25, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 });

    // A membership conversation starts on its own; its settings live one tap away.
    html = await (await fetch(url("/chat?settings=1"), { headers: { cookie } })).text();
    expect(html).toContain("membership login · no dollar limit");
    expect(html).toContain('href="/settings/lead"');
    expect(html).toContain('Chat settings');
    html = await (await fetch(url("/settings/lead"), { headers: { cookie } })).text();
    expect(html).toContain("no dollar spend");
    expect(html).not.toContain('name="ceiling-usd"');
    expect(html).not.toMatch(/name="weekly-usd"[^>]*value="[^"]+"/);

    const minted = await post(cookie, "/chat/mate/mint", { csrf, token: approverToken });
    expect(minted.status).toBe(303);
    expect(store.activeLeadSession("alex")).toMatchObject({ ceilingMicrousd: 0, spentMicrousd: 0 });
    // The live pilot's chat message overflowed at 390px; the allowed-files
    // path is a separate case. Keep this exact path in both message roles.
    const path = "docs/assessments/WORKSPACE_5_REAL_WORK_PILOT_2026-09-14.md";
    const message = `Read AGENTS.md and ${path}.`;
    subscriptionAnswers.push({ text: `## Fleet status\n\n- **Queue:** calm\n- Run \`smoke\` next.\n\n<script>bad()</script>\n\n${message}\n\nKeep \`${path}\` visible. Rename me at https://so.example.com/settings/lead (run #3). Your settings: ${base}/settings/lead`, calls: [], tokensIn: 21, tokensOut: 5, reportedCostMicrousd: null });
    const sent = await post(cookie, "/chat", { csrf, message });
    expect(sent.status).toBe(303);
    await settle();

    html = await page(cookie);
    expect(html).not.toContain("<script>bad()</script>");
    expect(workspaceOf(html).controls).toMatchObject({ subscription: true });
    expect(html).not.toContain("this session: $0.00 of $0.00");
    expect(html).not.toContain('name="token"');
    const turn = store.recentLeadTurns("alex", 1)[0];
    expect(turn).toMatchObject({ state: "answered", reservedMicrousd: 0, settledMicrousd: 0, tokensIn: 21, tokensOut: 5 });
    expect(store.raw().prepare("SELECT provider, reserved_microusd, settled_microusd FROM chat_turn WHERE mate_turn = ?").get(turn?.id)).toEqual({ provider: "codex-subscription", reserved_microusd: 0, settled_microusd: 0 });
  });

  test("blank Settings save removes the subscription cap, and switching subscription (0) to direct API defaults to 50", async () => {
    const cookie = await login();
    const csrf = csrfFrom(await page(cookie));
    // Start with an explicit subscription cap of 25, then save with daily-turns blank to remove it.
    await post(cookie, "/chat/config", { csrf, provider: "codex-subscription", model: "default", "daily-turns": "25", token: approverToken });
    expect(store.getChatConfig()).toMatchObject({ provider: "codex-subscription", dailyTurns: 25 });
    const cleared = await post(cookie, "/chat/config", { csrf, provider: "codex-subscription", model: "default", "daily-turns": "", token: approverToken });
    expect(cleared.status).toBe(303);
    expect(store.getChatConfig()).toMatchObject({ provider: "codex-subscription", dailyTurns: 0 });
    const settingsHtml = await (await fetch(url("/settings/lead"), { headers: { cookie } })).text();
    expect(settingsHtml).toContain("no daily limit");
    expect(settingsHtml).toContain("Blank means no limit on a membership; 50 on a direct API.");
    expect(settingsHtml).not.toContain("up to 0 turns");

    // Web form refuses "off" (takes blank or 1-1000 only).
    const offRes = await post(cookie, "/chat/config", { csrf, provider: "codex-subscription", model: "default", "daily-turns": "off", token: approverToken });
    expect(offRes.status).toBe(303);
    expect(decodeURIComponent(offRes.headers.get("location") ?? "")).toContain("daily turns");

    // Switching from an uncapped subscription (0) to a direct API via /settings/lead/on (from /chat) yields 50, never 0.
    const switchedOn = await post(cookie, "/settings/lead/on", { csrf, agent: "anthropic-api", return: "/chat" });
    expect(switchedOn.status).toBe(303);
    expect(store.getChatConfig()).toMatchObject({ provider: "anthropic-api", dailyTurns: 50 });

    // Switching back to subscription (0) and then to direct API via /engine/lead/provider also yields 50, never 0.
    store.setChatConfig({ provider: "codex-subscription", model: "default", dailyTurns: 0, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 }, "alex", T0);
    const apiSwitch = await fetch(url("/engine/lead/provider"), {
      method: "POST",
      headers: { cookie, origin: base, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf, provider: "anthropic-api" }),
    });
    expect(apiSwitch.status).toBe(200);
    expect(store.getChatConfig()).toMatchObject({ provider: "anthropic-api", dailyTurns: 50 });

    // Blank daily-turns on a direct API form save defaults to 50.
    await post(cookie, "/chat/config", { csrf, provider: "anthropic-api", model: "claude-sonnet-5", "weekly-usd": "25", "daily-turns": "", token: approverToken });
    expect(store.getChatConfig()).toMatchObject({ provider: "anthropic-api", dailyTurns: 50 });

    // Saving Settings → Lead after switching from anthropic-api (50) to claude-subscription with blank daily-turns stores no limit (0).
    const switchedToSub = await post(cookie, "/chat/config", { csrf, provider: "claude-subscription", model: "default", "weekly-usd": "", "daily-turns": "", token: approverToken });
    expect(switchedToSub.status).toBe(303);
    expect(store.getChatConfig()).toMatchObject({ provider: "claude-subscription", model: "default", dailyTurns: 0, weeklyCeilingMicrousd: 0 });
  });

  test("switching from direct API (50) to a subscription drops the API cap, while an opted-in subscription cap carries between subscriptions", async () => {
    const notFound = { code: 127, stdout: "", stderr: "", timedOut: false, notFound: true };
    await w.boot({
      clock: () => clockNow,
      repo: repoDir,
      admittedRepos: () => admittedRepos,
      chatEnv: { ANTHROPIC_API_KEY: "sk-test-key" },
      connectionProbe: (async (file: string) =>
        file === "codex"
          ? { code: 0, stdout: "Logged in using ChatGPT\n", stderr: "", timedOut: false, notFound: false }
          : file === "claude"
            ? { code: 0, stdout: JSON.stringify({ loggedIn: true }), stderr: "", timedOut: false, notFound: false }
            : notFound) as never,
    });
    base = w.base;
    server = w.server;
    const cookie = await login();
    const csrf = csrfFrom(await page(cookie));

    // Start from direct API with its default 50-turn spend guard.
    store.setChatConfig({ provider: "anthropic-api", model: "claude-sonnet-5", dailyTurns: 50, weeklyCeilingMicrousd: 25_000_000, priceInMicrousd: 3, priceOutMicrousd: 15 }, "alex", T0);

    // Switching to a subscription through /settings/lead/on (from /chat) drops the API cap to 0.
    const onSwitch = await post(cookie, "/settings/lead/on", { csrf, agent: "codex-subscription", return: "/chat" });
    expect(onSwitch.status).toBe(303);
    expect(store.getChatConfig()).toMatchObject({ provider: "codex-subscription", dailyTurns: 0 });

    // Reset to direct API with 50; switching through /engine/lead/provider also saves 0.
    store.setChatConfig({ provider: "anthropic-api", model: "claude-sonnet-5", dailyTurns: 50, weeklyCeilingMicrousd: 25_000_000, priceInMicrousd: 3, priceOutMicrousd: 15 }, "alex", T0);
    const engineSwitch = await fetch(url("/engine/lead/provider"), {
      method: "POST",
      headers: { cookie, origin: base, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf, provider: "codex-subscription" }),
    });
    expect(engineSwitch.status).toBe(200);
    expect(store.getChatConfig()).toMatchObject({ provider: "codex-subscription", dailyTurns: 0 });

    // An opted-in subscription cap (25) carries when switching between subscriptions.
    store.setChatConfig({ provider: "codex-subscription", model: "default", dailyTurns: 25, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 }, "alex", T0);
    const subEngineSwitch = await fetch(url("/engine/lead/provider"), {
      method: "POST",
      headers: { cookie, origin: base, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf, provider: "claude-subscription" }),
    });
    expect(subEngineSwitch.status).toBe(200);
    expect(store.getChatConfig()).toMatchObject({ provider: "claude-subscription", dailyTurns: 25 });

    // Same preservation through /settings/lead/on (from /chat).
    const subOnSwitch = await post(cookie, "/settings/lead/on", { csrf, agent: "codex-subscription", return: "/chat" });
    expect(subOnSwitch.status).toBe(303);
    expect(store.getChatConfig()).toMatchObject({ provider: "codex-subscription", dailyTurns: 25 });
  });

  test("server startup lifts a pre-release subscription lead at the old default 50 to 0 once, demo stores included, and preserves a typed Settings 50 across restarts", async () => {
    const seedOldSubscription50 = (target: Store) => {
      target.handle
        .prepare("INSERT INTO chat_config (id, provider, model, daily_turns, weekly_ceiling_microusd, price_in_microusd, price_out_microusd, updated_at, updated_by) VALUES (1, 'claude-subscription', 'default', 50, 0, 0, 0, ?, 'alex')")
        .run(T0.toISOString());
    };

    const upgraded = openStore(":memory:");
    try {
      seedOldSubscription50(upgraded);
      const s = createDecisionServer({
        store: upgraded,
        evidenceRoot,
        clock: () => clockNow,
        repo: repoDir,
        chatEnv: {},
        chatFetcher: (async () => { throw new Error("no provider call expected"); }) as typeof fetch,
      });
      s.close();
      expect(upgraded.getChatConfig()).toMatchObject({ provider: "claude-subscription", model: "default", dailyTurns: 0 });
      const entries = upgraded.actionLedger({ repos: null, instance: true, source: "policy" }).filter((e) => e.action === "lead turn limit lifted");
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ actor: "system", source: "policy", action: "lead turn limit lifted", detail: "subscription, was the old default 50" });
    } finally { upgraded.close(); }

    const demo = openStore(":memory:");
    try {
      demo.recordInstallationFact("demo", "1", T0);
      seedOldSubscription50(demo);
      const s = createDecisionServer({
        store: demo,
        evidenceRoot,
        clock: () => clockNow,
        repo: repoDir,
        chatEnv: {},
        chatFetcher: (async () => { throw new Error("no provider call expected"); }) as typeof fetch,
      });
      s.close();
      // Follow-up finding (src/serve.ts:1480): an upgraded demo store is lifted too, with its one ledger entry.
      expect(demo.getChatConfig()).toMatchObject({ provider: "claude-subscription", dailyTurns: 0 });
      expect(demo.actionLedger({ repos: null, instance: true, source: "policy" }).filter((e) => e.action === "lead turn limit lifted")).toHaveLength(1);
      expect(demo.installationFact(LIFT_OLD_SUBSCRIPTION_TURN_DEFAULT_FACT)).toBe("claude-subscription");
    } finally { demo.close(); }

    const fresh = openStore(":memory:");
    try {
      const added = addApprover(fresh, "alex", T0);
      if (!added.ok) throw new Error("bootstrap failed");
      const first = createDecisionServer({
        store: fresh,
        evidenceRoot,
        clock: () => clockNow,
        repo: repoDir,
        chatEnv: {},
        chatFetcher: (async () => { throw new Error("no provider call expected"); }) as typeof fetch,
      });
      await new Promise<void>(resolve => first.listen(0, "127.0.0.1", resolve));
      const addr = first.address();
      if (typeof addr !== "object" || addr === null) throw new Error("no address");
      const freshBase = `http://127.0.0.1:${addr.port}`;
      try {
        const signedIn = await fetch(`${freshBase}/login`, { method: "POST", body: new URLSearchParams({ name: "alex", token: added.token }), redirect: "manual" });
        expect(signedIn.status).toBe(303);
        const freshCookie = (signedIn.headers.get("set-cookie") ?? "").split(";")[0] as string;
        const settingsHtml = await (await fetch(`${freshBase}/settings/lead`, { headers: { cookie: freshCookie } })).text();
        const freshCsrf = csrfFrom(settingsHtml);
        const saved = await fetch(`${freshBase}/chat/config`, {
          method: "POST",
          headers: { cookie: freshCookie, origin: freshBase },
          body: new URLSearchParams({ csrf: freshCsrf, provider: "claude-subscription", model: "default", "daily-turns": "50", token: added.token }),
          redirect: "manual",
        });
        expect(saved.status).toBe(303);
        expect(fresh.getChatConfig()).toMatchObject({ provider: "claude-subscription", model: "default", dailyTurns: 50 });
      } finally {
        first.closeAllConnections();
        await new Promise<void>(resolve => first.close(() => resolve()));
      }

      const restarted = createDecisionServer({
        store: fresh,
        evidenceRoot,
        clock: () => clockNow,
        repo: repoDir,
        chatEnv: {},
        chatFetcher: (async () => { throw new Error("no provider call expected"); }) as typeof fetch,
      });
      restarted.close();
      expect(fresh.getChatConfig()).toMatchObject({ provider: "claude-subscription", model: "default", dailyTurns: 50 });
      expect(fresh.actionLedger({ repos: null, instance: true, source: "policy" }).filter((e) => e.action === "lead turn limit lifted")).toHaveLength(0);
    } finally { fresh.close(); }
  });

  test("server startup reconciles a pre-existing stale superseded price pin once (idempotent)", () => {
    const stale = openStore(":memory:");
    try {
      stale.setChatConfig({ provider: "anthropic-api", model: "claude-opus-5", dailyTurns: 50, weeklyCeilingMicrousd: 200_000_000, priceInMicrousd: 15, priceOutMicrousd: 75 }, "alex", T0);
      const s1 = createDecisionServer({
        store: stale,
        evidenceRoot,
        clock: () => clockNow,
        repo: repoDir,
        chatEnv: {},
        chatFetcher: (async () => { throw new Error("no provider call expected"); }) as typeof fetch,
      });
      s1.close();
      expect(stale.getChatConfig()).toMatchObject({ provider: "anthropic-api", model: "claude-opus-5", priceInMicrousd: 5, priceOutMicrousd: 25 });
      expect(stale.actionLedger({ repos: null, instance: true, source: "policy" }).filter((e) => e.action === "lead price pin corrected")).toHaveLength(1);

      const s2 = createDecisionServer({
        store: stale,
        evidenceRoot,
        clock: () => clockNow,
        repo: repoDir,
        chatEnv: {},
        chatFetcher: (async () => { throw new Error("no provider call expected"); }) as typeof fetch,
      });
      s2.close();
      expect(stale.actionLedger({ repos: null, instance: true, source: "policy" }).filter((e) => e.action === "lead price pin corrected")).toHaveLength(1);
    } finally { stale.close(); }
  });

  test("lead chat: a direct confirm POST is refused mid-turn and without chat enabled, with the card's words, then confirms", async () => {
    const cookie = await login();
    const csrf = await mint(cookie);
    script.push(
      () => answer([{ type: "tool_use", id: "load", name: "find_tools", input: { query: "propose_next" } }]),
      () => answer([{ type: "tool_use", id: "c1", name: "propose_next", input: { task: "b" } }]),
      () => answer([{ type: "text", text: "I propose moving b to the front." }]),
    );
    await post(cookie, "/chat", { csrf, message: "what next?" });
    await settle();
    const proposal = store.getLeadProposal(1)!;
    expect(proposal.state).toBe("pending");
    const confirm = () => w.postTo("/chat/proposal/1/confirm", { cookie, origin: base, accept: "application/json" }, { csrf });
    const before = store.queuePosition("b")?.position;
    // A live turn in the same thread: the card waits and the door says why.
    const session = store.activeLeadSession("alex")!;
    const { verifyApproverStanding } = await import("./principal.js");
    const alex = verifyApproverStanding(store, "alex", session.approverGeneration, [], "personal");
    if (!alex.ok) throw Error("verify");
    const opened = store.openLeadTurn({ approver: "alex", principal: alex.who, session: session.id, thread: proposal.thread, credentialKey: session.credentialKey, reservedMicrousd: 0, dailyTurns: 50, weeklyCeilingMicrousd: 100_000_000, deadlineMs: 60_000 }, T0);
    if (!opened.ok) throw Error(opened.reason);
    const started = store.startLeadTurn(opened.id, T0);
    if (!started.ok) throw Error("start");
    expect(await page(cookie)).toContain("Available when the current reply finishes.");
    let refused = await confirm();
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ ok: false, said: "Available when the current reply finishes.", taskId: null });
    expect(store.getLeadProposal(1)?.state).toBe("pending");
    expect(store.queuePosition("b")?.position).toBe(before);
    store.finalizeLeadTurn(opened.id, started.generation, { state: "answered", settledMicrousd: 0, tokensIn: 0, tokensOut: 0 }, T0);
    // Chat turned off: refused with the same plain reason, nothing moves.
    store.endLeadSession(session.id, "alex", T0);
    refused = await confirm();
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ ok: false, said: "Enable chat in this conversation before acting on a proposal.", taskId: null });
    expect(store.getLeadProposal(1)?.state).toBe("pending");
    expect(store.queuePosition("b")?.position).toBe(before);
    // Enabled again, with no live turn: the same POST confirms, once.
    store.mintLeadSession({ approver: "alex", approverGeneration: session.approverGeneration, credentialKey: session.credentialKey, ceilingMicrousd: session.ceilingMicrousd, ceilingDigest: session.ceilingDigest, termsDigest: session.termsDigest }, T0);
    expect(await (await confirm()).json()).toMatchObject({ ok: true });
    expect(store.getLeadProposal(1)).toMatchObject({ state: "confirmed", resolvedBy: "alex" });
    expect(store.queuePosition("b")?.position).toBe(1);
    expect(await (await confirm()).json()).toMatchObject({ ok: false });
  });

  test("a turn: the model reads and proposes, the card confirms through the door, a stale card refuses", async () => {
    const cookie = await login();
    const csrf = await mint(cookie);
    script.push(
      () => answer([{ type: "tool_use", id: "load", name: "find_tools", input: { query: "queue, propose_next" } }]),
      () => answer([{ type: "tool_use", id: "c1", name: "queue", input: { repo: "r1" } }, { type: "tool_use", id: "c2", name: "propose_next", input: { task: "b" } }]),
      () => answer([{ type: "text", text: "I propose moving b to the front." }]),
    );
    const sent = await post(cookie, "/chat", { csrf, message: "what is queued?" });
    expect(sent.status).toBe(303);
    await settle();
    const turn = store.recentLeadTurns("alex", 1)[0];
    expect(turn).toMatchObject({ state: "answered", steps: 3 });
    let html = await page(cookie);
    expect(html).toContain("I propose moving b to the front.");
    expect(html).toContain("read 1");
    expect(html).toContain("proposed 1");
    expect(html).toContain("3 steps");
    expect(html).toContain('data-card-kind="next"');
    expect(html).toContain('data-card-confirm="true"');
    expect(html).toContain('data-card-dismiss="true"');
    // No csrf: the central gate refuses, nothing moves.
    const forged = await w.post("/chat/proposal/1/confirm", cookie, {});
    expect(forged.status).toBe(403);
    expect(store.getLeadProposal(1)?.state).toBe("pending");
    const confirmed = await post(cookie, "/chat/proposal/1/confirm", { csrf });
    expect(confirmed.status).toBe(303);
    expect(store.getLeadProposal(1)).toMatchObject({ state: "confirmed", resolvedBy: "alex" });
    expect(store.queuePosition("b")?.position).toBe(1);
    html = await page(cookie);
    expect(html).toContain("b moved to the front of its column");
    expect(html).not.toContain('data-card-confirm="true"');
    // A second act on the same card is a no-op with a note.
    await post(cookie, "/chat/proposal/1/confirm", { csrf });
    expect(store.getLeadProposal(1)?.state).toBe("confirmed");
    // A proposal the queue outran: the door refuses with the typed reason, rendered on the card.
    script.push(
      () => answer([{ type: "tool_use", id: "load", name: "find_tools", input: { query: "propose_next" } }]),
      () => answer([{ type: "tool_use", id: "c3", name: "propose_next", input: { task: "a" } }]),
      () => answer([{ type: "text", text: "Now a." }]),
    );
    await post(cookie, "/chat", { csrf, message: "and a?" });
    await settle();
    expect(store.getLeadProposal(2)?.state).toBe("pending");
    store.moveTaskNext("a", clockNow);
    await post(cookie, "/chat/proposal/2/confirm", { csrf });
    expect(store.getLeadProposal(2)).toMatchObject({ state: "refused" });
    html = await page(cookie);
    expect(html).toContain("the queue moved since this was proposed");
    // Session spend is the two turns' settled cost, shown on the page.
    const session = store.activeLeadSession("alex");
    expect(session?.spentMicrousd).toBe(6 * (100 * 2 + 20 * 10));
    expect(workspaceOf(html).controls).toMatchObject({ spentWords: "Estimated <$0.01", ceilingWords: "$50.00" });
  });

  test("unified chat renders and confirms a rich dependency repair card", async () => {
    expect(store.addEdge("b", "a")).toEqual({ ok: true });
    expect(store.cancelTask("a", T0, "obsolete")).toMatchObject({ ok: true });
    const cookie = await login();
    const csrf = await mint(cookie);
    script.push(
      () => answer([{ type: "tool_use", id: "load", name: "find_tools", input: { query: "propose_dependency_repair" } }]),
      () => answer([
        { type: "tool_use", id: "c1", name: "get_task", input: { task: "b" } },
        { type: "tool_use", id: "c2", name: "propose_dependency_repair", input: { task: "b", blocker: "a", operation: "unlink" } },
      ]),
      () => answer([{ type: "text", text: "I prepared the safe repair for confirmation." }]),
    );
    await post(cookie, "/chat", { csrf, message: "repair b's cancelled dependency" });
    await settle();

    let html = await page(cookie);
    expect(html).toContain('data-card-kind="repair"');
    expect(html).toContain("Task is waiting");
    expect(html).toContain("task b may be ready to run once it no longer waits for task a");
    expect(html).toContain(">Continue without it</span></button>");
    expect(store.blockers("b")).toEqual(["a"]);

    const confirmed = await post(cookie, "/chat/proposal/1/confirm", { csrf });
    expect(confirmed.status).toBe(303);
    expect(store.getLeadProposal(1)).toMatchObject({ state: "confirmed", outcome: { taskId: "b" } });
    expect(store.blockers("b")).toEqual([]);
    html = await page(cookie);
    expect(html).toContain("task b can now continue without task a");
  });

  test("a cancel card only points at the task; dismiss retires a card; ending the session forgets the thread", async () => {
    const cookie = await login();
    const csrf = await mint(cookie);
    script.push(
      () => answer([{ type: "tool_use", id: "load", name: "find_tools", input: { query: "propose_cancel" } }]),
      () => answer([{ type: "tool_use", id: "c1", name: "propose_cancel", input: { task: "a", reason: "superseded" } }, { type: "tool_use", id: "c2", name: "propose_hold", input: { task: "b", reason: "not yet" } }]),
      () => answer([{ type: "text", text: "Two suggestions." }]),
    );
    await post(cookie, "/chat", { csrf, message: "tidy up" });
    await settle();
    let html = await page(cookie);
    expect(html).toContain("Cancelling is confirmed on the task itself.");
    const firstCard = /<li[^>]*data-action-card="1"[^>]*>([\s\S]*?)<\/li>/.exec(html)?.[0] ?? "";
    const secondCard = /<li[^>]*data-action-card="2"[^>]*>([\s\S]*?)<\/li>/.exec(html)?.[0] ?? "";
    expect(firstCard).not.toContain('data-card-confirm');
    expect(secondCard).toContain('data-card-confirm="true"');
    await post(cookie, "/chat/proposal/1/confirm", { csrf });
    expect(store.getLeadProposal(1)?.state).toBe("pending");
    await post(cookie, "/chat/proposal/2/dismiss", { csrf });
    expect(store.getLeadProposal(2)?.state).toBe("dismissed");
    expect(store.activeHolds(store.refFor("built-in", "b").id, clockNow)).toEqual([]);
    const threadId = store.liveLeadThreadFor("alex")!.id;
    expect(store.listLeadMessages(threadId, 10)).toHaveLength(2);
    const ended = await post(cookie, "/chat/mate/end", { csrf });
    expect(ended.status).toBe(303);
    expect(store.activeLeadSession("alex")).toBeNull();
    expect(store.listLeadMessages(threadId, 10)).toEqual([]);
    expect(store.listLeadProposals(threadId)).toEqual([]);
    html = await page(cookie);
    expect(html).toContain('action="/chat/mate/mint"');
    expect(html).not.toContain('class="thread"');
  });

  test("a membership chat opens ready to talk: no password card, a visit starts nothing, the first message starts the conversation", async () => {
    store.setChatConfig({ provider: "codex-subscription", model: "default", dailyTurns: 50, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 }, "alex", T0);
    const cookie = await login();
    const counts = () => store.raw().prepare("SELECT (SELECT COUNT(*) FROM lead_session) AS sessions, (SELECT COUNT(*) FROM lead_thread) AS threads").get();
    expect(store.activeLeadSession("alex")).toBeNull();
    const html = await page(cookie);
    // Quiet page visits: the page shows the composer, and nothing was started.
    expect(store.activeLeadSession("alex")).toBeNull();
    expect(counts()).toEqual({ sessions: 0, threads: 0 });
    expect(html).not.toContain('action="/chat/mate/mint"');
    expect(html).not.toContain('autocomplete="current-password"');
    expect(html).toContain('href="/settings/lead"');
    expect(html).toContain('Chat settings');
    expect(html).toContain('name="request-session" value="0"');
    // The first message starts it: one session, one thread.
    subscriptionAnswers.push({ text: "Hello.", calls: [], tokensIn: 10, tokensOut: 5, reportedCostMicrousd: null });
    expect((await post(cookie, "/chat", { csrf: csrfFrom(html), message: "Hi", "request-session": "0" })).status).toBe(303);
    await settle();
    expect(counts()).toEqual({ sessions: 1, threads: 1 });
    // Reloading keeps the same conversation rather than starting another.
    const first = store.activeLeadSession("alex")!.id;
    await page(cookie);
    expect(store.activeLeadSession("alex")!.id).toBe(first);
    // The settings view starts nothing and opens the settings.
    store.endLeadSessionsFor("alex", "alex", T0);
    await (await fetch(url("/chat?settings=1"), { headers: { cookie } })).text();
    expect(store.activeLeadSession("alex")).toBeNull();
  });

  test("New conversation keeps the earlier one: its words stay, it lists under Earlier and opens read only, only for its owner", async () => {
    store.setChatConfig({ provider: "codex-subscription", model: "default", dailyTurns: 50, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 }, "alex", T0);
    const cookie = await login();
    const csrf = csrfFrom(await page(cookie));
    // Nothing to keep yet: a new conversation changes nothing.
    const empty = await w.postTo("/chat/mate/new", { cookie, origin: base, accept: "application/json" }, { csrf, return: "/chat" });
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ ok: true, said: "New conversation.", past: null });
    subscriptionAnswers.push({ text: "Hello.", calls: [], tokensIn: 10, tokensOut: 5, reportedCostMicrousd: null });
    expect((await post(cookie, "/chat", { csrf, message: "Plan the launch", "request-session": "0" })).status).toBe(303);
    await settle();
    const first = store.liveLeadThreadFor("alex")!;
    // A bearer caller is refused, as its neighbours /chat/mate/end and /chat/mate/stop are.
    expect((await w.postTo("/chat/mate/new", { authorization: `Bearer ${approverToken}`, origin: base }, { return: "/chat" })).status).toBeGreaterThanOrEqual(400);
    expect(store.liveLeadThreadFor("alex")?.id).toBe(first.id);
    const started = await post(cookie, "/chat/mate/new", { csrf, return: "/chat" });
    expect(started.status).toBe(303);
    expect(started.headers.get("location")).toContain("/chat?said=");
    // The words are kept; the thread is closed and no longer the live one.
    expect(store.liveLeadThreadFor("alex")).toBeNull();
    expect(store.listLeadMessages(first.id, 10).map(one => one.text)).toEqual(["Plan the launch", "Hello."]);
    const listed = await (await fetch(url("/chat?format=workspace"), { headers: { cookie } })).json() as import("./browser-workspace.js").BrowserWorkspace;
    expect(listed.conversation?.messages).toEqual([]);
    expect(listed.conversation?.earlier).toEqual([{ id: first.id, title: "Plan the launch", place: null, at: expect.any(String), href: `/chat?past=${first.id}` }]);
    // It opens read only in its own place.
    const shown = await (await fetch(url(`/chat?past=${first.id}&format=workspace`), { headers: { cookie } })).json() as import("./browser-workspace.js").BrowserWorkspace;
    expect(shown.conversation?.past).toMatchObject({ id: first.id, title: "Earlier conversation", current: "/chat" });
    expect(shown.conversation?.messages.map(one => one.text)).toEqual(["Plan the launch", "Hello."]);
    // The next message opens a fresh thread; the earlier one stays closed and listed.
    subscriptionAnswers.push({ text: "Fresh.", calls: [], tokensIn: 10, tokensOut: 5, reportedCostMicrousd: null });
    expect((await post(cookie, "/chat", { csrf, message: "Something else", "request-session": String(store.activeLeadSession("alex")?.id ?? 0) })).status).toBe(303);
    await settle();
    expect(store.liveLeadThreadFor("alex")?.id).not.toBe(first.id);
    expect(store.pastLeadThreads("alex").map(one => one.id)).toEqual([first.id]);
    // Someone else's, a made-up one, and a malformed id read as unavailable; the Mac's read refuses the same way.
    const sam = addApprover(store, "sam", T0, { name: "alex", token: approverToken });
    if (!sam.ok) throw new Error("sam");
    const samCookie = (await fetch(url("/login"), { method: "POST", body: new URLSearchParams({ name: "sam", token: sam.token }), redirect: "manual" })).headers.get("set-cookie")!.split(";")[0]!;
    for (const asked of [`/chat?past=${first.id}`, "/chat?past=99999", "/chat?past=abc"]) {
      expect((await fetch(url(asked), { headers: { cookie: samCookie }, redirect: "manual" })).status, asked).toBe(404);
    }
    expect((await fetch(url(`/engine/chat?past=${first.id}`), { headers: { cookie: samCookie } })).status).toBe(404);
    const mac = await (await fetch(url(`/engine/chat?past=${first.id}`), { headers: { cookie } })).json() as Record<string, unknown>;
    expect(mac).toMatchObject({ canSend: false, past: { id: first.id }, earlier: [{ id: first.id, title: "Plan the launch" }] });
    // A busy thread refuses: a reply running keeps the conversation where it is.
    subscriptionAnswers.push(() => new Promise(() => undefined));
    expect((await post(cookie, "/chat", { csrf, message: "Long one", "request-session": String(store.activeLeadSession("alex")!.id) })).status).toBe(303);
    const live = store.liveLeadThreadFor("alex")!;
    const busy = await w.postTo("/chat/mate/new", { cookie, origin: base, accept: "application/json" }, { csrf, return: "/chat" });
    expect(busy.status).toBe(409);
    expect(store.liveLeadThreadFor("alex")?.id).toBe(live.id);
  });

  test("a setup chosen on the Mac is kept with its message, and one task's chat is read only where its project is allowed", async () => {
    store.setChatConfig({ provider: "codex-subscription", model: "default", dailyTurns: 50, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 }, "alex", T0);
    const cookie = await login();
    const csrf = csrfFrom(await page(cookie));
    const read = async (query: string, as = cookie) => {
      const reply = await fetch(url("/engine/chat" + query), { headers: { cookie: as } });
      return { status: reply.status, body: await reply.json() as { room?: string; canSend?: boolean; earlier?: unknown[]; messages?: { id: number; role: string; setup?: unknown }[] } };
    };
    subscriptionAnswers.push({ text: "Here is a draft.", calls: [], tokensIn: 10, tokensOut: 5, reportedCostMicrousd: null });
    // The Lead is idle, so without a setup this would run without waiting and leave no record of the choice.
    const sent = await (await sendJson(cookie, { csrf, message: "Make lists work offline", "request-session": "0", request: "a".repeat(32),
      planning: "dynamic", communication: "isolated" })).json() as { message: number };
    expect(sent.message).toBeGreaterThan(0);
    await settle();
    expect((await read("")).body.messages?.find(one => one.id === sent.message)?.setup).toEqual({ planning: "dynamic", communication: "isolated" });

    subscriptionAnswers.push({ text: "Working.", calls: [], tokensIn: 10, tokensOut: 5, reportedCostMicrousd: null });
    expect((await sendJson(cookie, { csrf, message: "How is it going?", task: "a", "request-session": String(store.activeLeadSession("alex")!.id), request: "b".repeat(32) })).status).toBe(202);
    await settle();
    const task = await read("?task=a");
    expect(task).toMatchObject({ status: 200, body: { room: "chat?task=a", canSend: false, earlier: [] } });
    expect(task.body.messages?.map(one => one.role)).toEqual(["operator", "assistant"]);
    expect((await read("?task=b")).body.messages).toEqual([]);
    for (const query of ["?task=", "?task=a&task=b", "?task=a&past=1", "?task=a&project=" + encodeURIComponent(repoDir)]) expect((await read(query)).status, query).toBe(400);
    expect((await read("?task=nope")).status).toBe(404);
    // A task in a project this console doesn't have open looks like no task, until the project is opened.
    const other = w.dir("standing-orders-mate-other-", true);
    expect(store.createConsoleTask({ id: "c", title: "task c", repo: other, goal: "do c", acceptance: [{ id: "c1", statement: "c is done.", evidence: ["manual-review"] }], filedVia: "cli" }, T0).ok).toBe(true);
    expect(await read("?task=c")).toEqual({ status: 404, body: (await read("?task=nope")).body });
    admittedRepos = [repoDir, other];
    expect(await read("?task=c")).toMatchObject({ status: 200, body: { room: "chat?task=c", messages: [] } });
    // Someone limited to a project can't read this address at all, even for their own project's task. Nor can an API token.
    const sam = addApprover(store, "sam", T0, { name: "alex", token: approverToken });
    if (!sam.ok) throw new Error("sam");
    expect(store.setAccountProjects("sam", [repoDir], "alex", T0).ok).toBe(true);
    const samCookie = (await fetch(url("/login"), { method: "POST", body: new URLSearchParams({ name: "sam", token: sam.token }), redirect: "manual" })).headers.get("set-cookie")!.split(";")[0]!;
    const denied = await fetch(url("/engine/chat?task=a"), { headers: { cookie: samCookie } });
    expect(denied.status).toBe(403);
    expect(await denied.text()).not.toContain("How is it going");
    expect((await fetch(url("/engine/chat?task=a"), { headers: { authorization: `Bearer alex:${approverToken}` } })).ok).toBe(false);
  });

  test("quiet page visits: no chat, task or project page view starts a session, thread or turn, or reaches the provider", async () => {
    store.setChatConfig({ provider: "codex-subscription", model: "default", dailyTurns: 50, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 }, "alex", T0);
    const cookie = await login();
    const counts = () => store.raw().prepare(`SELECT (SELECT COUNT(*) FROM lead_session) AS sessions, (SELECT COUNT(*) FROM lead_thread) AS threads,
      (SELECT COUNT(*) FROM lead_message) AS messages, (SELECT COUNT(*) FROM mate_turn) AS turns`).get();
    const project = encodeURIComponent(repoDir);
    const pages = ["/chat", "/chat?task=a", `/chat?project=${project}`, "/t/a", `/tasks?project=${project}`, "/chat/mate/status?task=a", "/lead/status", "/chat/task-status?task=a"];
    const visitAll = async () => {
      for (const path of pages) {
        for (const shown of [path, path + (path.includes("?") ? "&" : "?") + "format=workspace"]) {
          const response = await fetch(url(shown), { headers: { cookie } });
          await response.text();
          expect(response.status, shown).toBeLessThan(400);
        }
      }
    };
    await visitAll();
    expect(counts()).toEqual({ sessions: 0, threads: 0, messages: 0, turns: 0 });
    expect(subscriptionRequests).toHaveLength(0);
    // The task page's own panel says there is no conversation yet: its sends bind to session 0.
    const task = await (await fetch(url("/t/a?format=workspace"), { headers: { cookie } })).json() as import("./browser-workspace.js").BrowserWorkspace;
    expect(task.conversation?.sessionId).toBe(0);
    expect(task.conversation?.messages).toEqual([]);
    // With a conversation running (started by a send), a visit to another scope still opens no thread there.
    const csrf = csrfFrom(await page(cookie));
    subscriptionAnswers.push({ text: "Hello.", calls: [], tokensIn: 10, tokensOut: 5, reportedCostMicrousd: null });
    expect((await sendJson(cookie, { csrf, message: "Hi", request: "d".repeat(32), "request-session": "0" })).status).toBe(202);
    await settle();
    const started = counts();
    expect(started).toMatchObject({ sessions: 1, threads: 1, turns: 1 });
    await visitAll();
    expect(counts()).toEqual(started);
    expect(subscriptionRequests).toHaveLength(1);
  });

  test.each([true, false])("a project and general chat cannot replace an active reply (project first: %s)", async projectFirst => {
    saveSubscriptionLead(store, null, { provider: "claude-subscription", model: "default" }, "alex", T0);
    saveSubscriptionLead(store, repoDir, { provider: "codex-subscription", model: "default" }, "alex", T0);
    const cookie = await login(), csrf = csrfFrom(await page(cookie));
    const send = (project: boolean, key: string) => sendJson(cookie, { csrf, message: "What is ready?", request: key.repeat(32),
      "request-session": "0", ...(project ? { project: repoDir } : {}) });
    const answer = { text: "Ready.", calls: [], tokensIn: 1, tokensOut: 1, reportedCostMicrousd: null };
    let started!: () => void, finish!: () => void;
    const running = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { finish = resolve; });
    subscriptionAnswers.push(async () => { started(); await gate; return { ok: true, answer }; }, answer);
    try {
      expect((await send(projectFirst, "a")).status).toBe(202);
      await running;
      const turn = store.liveLeadTurnFor("alex")!;
      expect((await send(!projectFirst, "b")).status).toBe(409);
      expect(store.liveLeadTurnFor("alex")).toMatchObject({ id: turn.id, state: "running" });
      expect(store.leadStartReceipt("alex", "b".repeat(32))).toBeNull();
    } finally { finish(); }
    await settle();
    expect((await send(!projectFirst, "b")).status).toBe(202);
    await settle();
    expect(subscriptionRequests).toHaveLength(2);
  });

  test("switching memberships keeps the thread and admits the next send under the new provider", async () => {
    const config = { model: "default", dailyTurns: 50, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 };
    store.setChatConfig({ ...config, provider: "claude-subscription" }, "alex", T0);
    const cookie = await login(), csrf = csrfFrom(await page(cookie));
    const send = (message: string, request: string, session: number) =>
      w.postTo("/chat", { cookie, accept: "application/json", "x-toolroll-client": "terminal" }, { csrf, message, request: request.repeat(32), "request-session": String(session) });
    const answer = { text: "Ready.", calls: [], tokensIn: 1, tokensOut: 1, reportedCostMicrousd: null };
    subscriptionAnswers.push(answer);
    expect((await send("Hello", "a", 0)).status).toBe(202);
    await settle();
    const original = store.activeLeadSession("alex")!;
    store.setChatConfig({ ...config, provider: "codex-subscription" }, "alex", T0);
    const read = () => fetch(url("/engine/chat"), { headers: { cookie } }).then(res => res.json());
    expect(await read()).toMatchObject({ canSend: true, session: 0, problem: null });
    expect((await send("Stale screen", "b", original.id)).status).toBe(409);
    expect(store.activeLeadSession("alex")?.id).toBe(original.id);
    subscriptionAnswers.push(answer);
    expect((await send("Hello again", "c", 0)).status).toBe(202);
    await settle();
    expect(subscriptionRequests.map(req => req.provider)).toEqual(["claude-subscription", "codex-subscription"]);
    expect(store.activeLeadSession("alex")?.id).not.toBe(original.id);
    expect(await read()).toMatchObject({ messages: [ { text: "Hello" }, { text: "Ready." }, { text: "Hello again" }, { text: "Ready." } ] });
  });

  test("the first send starts exactly one conversation, and a retry or double submit of it starts nothing more", async () => {
    store.setChatConfig({ provider: "codex-subscription", model: "default", dailyTurns: 50, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 }, "alex", T0);
    const cookie = await login();
    const counts = () => store.raw().prepare(`SELECT (SELECT COUNT(*) FROM lead_session) AS sessions, (SELECT COUNT(*) FROM lead_thread) AS threads,
      (SELECT COUNT(*) FROM lead_message WHERE role = 'operator') AS messages, (SELECT COUNT(*) FROM mate_turn) AS turns`).get();
    const csrf = csrfFrom(await (await fetch(url("/t/a"), { headers: { cookie } })).text());
    // Nothing starts for a message that would be refused.
    expect((await sendJson(cookie, { csrf, task: "a", message: "  ", request: "e".repeat(32), "request-session": "0" })).status).toBe(400);
    expect((await sendJson(cookie, { csrf, task: "a", message: "my key is ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789", request: "e".repeat(32), "request-session": "0" })).status).toBe(400);
    expect(counts()).toEqual({ sessions: 0, threads: 0, messages: 0, turns: 0 });
    // A double submit: the same request, twice at once.
    subscriptionAnswers.push({ text: "On it.", calls: [], tokensIn: 10, tokensOut: 5, reportedCostMicrousd: null });
    const fields = { csrf, task: "a", message: "What is left on this task?", request: "f".repeat(32), "request-session": "0" };
    const both = await Promise.all([sendJson(cookie, fields), sendJson(cookie, fields)]);
    expect(both.map(one => one.status).sort((a, b) => a - b)).toEqual([202, 202]);
    await settle();
    // And a retry after it settled.
    expect((await sendJson(cookie, fields)).status).toBe(202);
    await settle();
    expect(counts()).toEqual({ sessions: 1, threads: 1, messages: 1, turns: 1 });
    expect(subscriptionRequests).toHaveLength(1);
    // A different message from a page that still shows no conversation is refused, not sent into this one.
    const other = await sendJson(cookie, { ...fields, request: "0".repeat(31) + "1", message: "Another" });
    expect(other.status).toBe(409);
    expect(counts()).toEqual({ sessions: 1, threads: 1, messages: 1, turns: 1 });
    // The task page now shows the started conversation.
    const task = await (await fetch(url("/t/a?format=workspace"), { headers: { cookie } })).json() as import("./browser-workspace.js").BrowserWorkspace;
    expect(task.conversation?.sessionId).toBe(store.activeLeadSession("alex")!.id);
    // A retry after registry churn replays the start, but after an explicit end is refused:
    // the start is recorded with the request, durably (a restart forgets nothing).
    const first = store.activeLeadSession("alex")!;
    store.raw().prepare("UPDATE lead_session SET ceiling_digest = ? WHERE id = ?").run("f".repeat(64), first.id);
    expect((await sendJson(cookie, fields)).status).toBe(202);
    expect((await post(cookie, "/chat/mate/end", { csrf })).status).toBe(303);
    expect((await sendJson(cookie, fields)).status).toBe(409);
    expect(counts()).toMatchObject({ sessions: 1, turns: 1 });
    expect(store.leadStartReceipt("alex", "f".repeat(32))).toEqual({ session: first.id });
    expect(subscriptionRequests).toHaveLength(1);
  });

  test("quiet page visits: a task chat not started yet still follows its task, read only, and a result page docks the conversation without starting it", async () => {
    store.setChatConfig({ provider: "codex-subscription", model: "default", dailyTurns: 50, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 }, "alex", T0);
    const cookie = await login();
    const counts = () => store.raw().prepare(`SELECT (SELECT COUNT(*) FROM lead_session) AS sessions, (SELECT COUNT(*) FROM lead_thread) AS threads,
      (SELECT COUNT(*) FROM mate_turn) AS turns`).get();
    const status = await (await fetch(url("/chat/mate/status?task=a&version=old"), { headers: { cookie } })).json() as { session: number | null; task: string };
    expect(status.session).toBe(0);
    expect(status.task).toBe("a");
    const liveHtml = await (await fetch(url("/chat/task-status?task=a"), { headers: { cookie } })).text();
    expect(liveHtml).toContain("task-chat-live");
    // A finished build's result page: its task's conversation docks beside it, not started.
    sealScopeFixture(store, "a", approverToken);
    const ref = store.refFor("built-in", "a").id;
    const run = store.startRun({ taskRef: ref, leaseId: "l", runner: "r", branch: "b", worktree: "/w", now: clockNow, ...presented(store, ref, "builder") });
    store.stampRun(run, { scopeDigest: store.getScope("a")!.digest, baseRevision: "1".repeat(40) });
    store.recordOutcomeFacts(run, { headRevision: "2".repeat(40), handoff: "Done." });
    store.finishRun(run, { outcome: "built", committed: true, now: clockNow });
    store.setTaskState("a", "done", clockNow);
    const result = await fetch(url(`/t/a?tab=result&run=${run}&format=workspace`), { headers: { cookie } });
    expect(result.status).toBe(200);
    const shown = await result.json() as import("./browser-workspace.js").BrowserWorkspace;
    expect(shown.conversation?.sessionId).toBe(0);
    expect(counts()).toEqual({ sessions: 0, threads: 0, turns: 0 });
    subscriptionAnswers.push({ text: "The totals match.", calls: [], tokensIn: 10, tokensOut: 5, reportedCostMicrousd: null });
    expect((await sendJson(cookie, { csrf: shown.csrf, task: "a", message: "Check the totals", request: "e".repeat(32), "request-session": "0" })).status).toBe(202);
    await settle();
    const threadId = store.liveLeadThreadFor("alex", { kind: "task", key: "a" })!.id;
    for (const path of ["/t/a?format=workspace", `/t/a?tab=result&run=${run}&format=workspace`]) {
      const dock = await (await fetch(url(path), { headers: { cookie } })).json() as import("./browser-workspace.js").BrowserWorkspace;
      const { sessionId, messages } = dock.conversation!;
      expect(applyLiveDelta(dock, { kind: "chat-read", threadId, readMark: { key: `lm:${messages[0]!.id}`, at: messages[0]!.createdAt } })).toMatchObject({ patched: true });
      expect(applyLiveDelta(dock, { kind: "chat-message", threadId, sessionId, messages: [], messageIds: messages.map(m => m.id), pendingTurnId: null, version: "next", failure: null }))
        .toMatchObject({ patched: true, workspace: { conversation: { version: "next" } } });
    }
  });

  test("an unrestricted membership keeps its conversation and model history across registry changes", async () => {
    store.setChatConfig({ provider: "codex-subscription", model: "default", dailyTurns: 50, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 }, "alex", T0);
    const cookie = await login();
    const workspaceOf = (html: string) => JSON.parse(/<script type="application\/json" id="standing-orders-workspace-data"[^>]*>([\s\S]*?)<\/script>/.exec(html)![1]!) as import("./browser-workspace.js").BrowserWorkspace;
    const counts = () => store.raw().prepare("SELECT (SELECT COUNT(*) FROM lead_session) AS sessions, (SELECT COUNT(*) FROM lead_thread) AS threads").get();
    const csrf = csrfFrom(await page(cookie));
    subscriptionAnswers.push({ text: "The old route was through the payments project.", calls: [], tokensIn: 10, tokensOut: 5, reportedCostMicrousd: null });
    expect((await post(cookie, "/chat", { csrf, message: "Remember the payments route" })).status).toBe(303);
    await settle();
    let html = await page(cookie);
    expect(workspaceOf(html).conversation?.previous ?? null).toBeNull();
    expect(html).not.toContain("data-thread-divider");
    // The projects this lead could reach changed under the live conversation.
    const old = store.activeLeadSession("alex")!;
    store.raw().prepare("UPDATE lead_session SET ceiling_digest = ? WHERE id = ?").run("f".repeat(64), old.id);
    store.raw().prepare("UPDATE lead_thread SET ceiling_digest = ? WHERE approver = 'alex' AND closed_at IS NULL").run("f".repeat(64));
    const before = counts() as { sessions: number; threads: number };
    html = await page(cookie);
    // Quiet page visits: the same conversation is immediately visible without any writes.
    expect(counts()).toEqual(before);
    const workspace = workspaceOf(html);
    expect(workspace.conversation?.sessionId).toBe(old.id);
    expect(workspace.conversation?.previous).toBeUndefined();
    expect(workspace.conversation?.messages.map(one => one.text)).toEqual(["Remember the payments route", "The old route was through the payments project."]);
    // Reading again, or refreshing the workspace, writes nothing more.
    await page(cookie);
    const refreshed = await (await fetch(url("/chat?format=workspace"), { headers: { cookie } })).json() as import("./browser-workspace.js").BrowserWorkspace;
    expect(refreshed.conversation?.messages).toHaveLength(2);
    expect(counts()).toEqual(before);
    // The next turn uses the same session, history and thread.
    const fresh = csrfFrom(html);
    subscriptionAnswers.push({ text: "Continuing.", calls: [], tokensIn: 10, tokensOut: 5, reportedCostMicrousd: null });
    expect((await post(cookie, "/chat", { csrf: fresh, message: "What can you reach now?", "request-session": String(old.id) })).status).toBe(303);
    await settle();
    expect(counts()).toEqual(before);
    expect(workspaceOf(await page(cookie)).conversation?.messages).toHaveLength(4);
    expect(subscriptionRequests).toHaveLength(2);
    const input = JSON.stringify(subscriptionRequests[1]);
    expect(input).toContain("What can you reach now?");
    expect(input).toContain("payments route");
    expect(input).toContain("The old route was through the payments project.");
    // Ending the conversation forgets the current thread; the replaced one is not shown after it.
    expect((await post(cookie, "/chat/mate/end", { csrf: fresh })).status).toBe(303);
    expect(workspaceOf(await page(cookie)).conversation?.previous ?? null).toBeNull();
  });

  test("UI polish 2026-09-13: a membership never shows a dollar figure as a charge on the chat page", async () => {
    store.setChatConfig({ provider: "codex-subscription", model: "default", dailyTurns: 50, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 }, "alex", T0);
    const cookie = await login();
    const html = await (await fetch(url("/chat?settings=1"), { headers: { cookie } })).text();
    expect(html).toContain("<span>membership login · no dollar limit</span>");
    const limits = /<details class="chat-limits">.*?<\/details>/s.exec(html)?.[0] ?? "";
    expect(limits).not.toContain("$0.00");
  });

  test("a viewer sees no mint card and cannot mint; a stale-ceiling GET writes nothing", async () => {
    const cookie = await login();
    const csrf = csrfFrom(await page(cookie));
    // A viewer, joined through the real invite road.
    const invite = store.mintInvite("viewer", "alex", clockNow);
    const joined = await w.postTo(`/join/${invite.token}`, { origin: base }, { name: "vic", password: "watching-only-1" });
    expect(joined.status).toBe(303);
    const viewerCookie = (joined.headers.get("set-cookie") ?? "").split(";")[0] as string;
    const viewerPage = await (await fetch(url("/chat"), { headers: { cookie: viewerCookie } })).text();
    expect(viewerPage).not.toContain('action="/chat/mate/mint"');
    expect(viewerPage).not.toContain('action="/chat/config"');
    expect(viewerPage).toContain("Read-only view");
    const viewerCsrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(viewerPage)?.[1] ?? csrf;
    const viewerMint = await w.postTo("/chat/mate/mint", { cookie: viewerCookie, origin: base }, { csrf: viewerCsrf, "ceiling-usd": "5", token: "watching-only-1" });
    expect(viewerMint.status).toBe(403);
    expect(store.activeLeadSession("vic")).toBeNull();
    // The all-projects owner can immediately read and continue a legacy conversation without rewriting it on GET.
    await mint(cookie);
    const live = store.activeLeadSession("alex")!;
    store.handle.prepare("UPDATE lead_session SET ceiling_digest = ? WHERE id = ?").run("f".repeat(64), live.id);
    const thread = store.liveLeadThreadFor("alex")!;
    store.handle.prepare("UPDATE lead_thread SET ceiling_digest = ? WHERE id = ?").run("e".repeat(64), thread.id);
    store.appendLeadMessage({ thread: thread.id, turn: null, role: "operator", text: "Where were we?" }, clockNow);
    expect(await page(cookie)).toContain("Where were we?");
    expect((await status(cookie))["session"]).toBe(live.id);
    expect(store.liveLeadThreadFor("alex")?.ceilingDigest).toBe("e".repeat(64));
    script.push(() => answer([{ type: "text", text: "Back to work." }]));
    expect((await sendJson(cookie, { csrf, message: "Continue", request: "d".repeat(32), "request-session": String(live.id) })).status).toBe(202);
    await settle();
    expect(store.listLeadMessages(thread.id, 3).at(-1)?.text).toBe("Back to work.");
  });

  test("an operator can stop one in-flight turn without ending the conversation", async () => {
    const cookie = await login();
    const csrf = await mint(cookie);
    const session = store.activeLeadSession("alex");
    if (session === null) throw new Error("missing session");
    const { verifyApproverStanding } = await import("./principal.js");
    const actor = verifyApproverStanding(store, "alex", session.approverGeneration, admittedRepos, "personal");
    if (!actor.ok) throw Error(actor.reason);
    const thread = store.liveLeadThreadFor("alex")!;
    const opened = store.openLeadTurn(
      {
        approver: "alex",
        session: session.id,
        thread: thread.id,
        principal: actor.who,
        credentialKey: session.credentialKey,
        reservedMicrousd: 100,
        dailyTurns: 50,
        weeklyCeilingMicrousd: 100_000_000,
        deadlineMs: 60_000,
      },
      clockNow,
    );
    if (!opened.ok) throw new Error(opened.reason);
    expect(store.startLeadTurn(opened.id, clockNow)).toMatchObject({ ok: true });

    const html = await page(cookie);
    expect(workspaceOf(html).conversation?.pendingTurnId).toBe(opened.id);
    expect(html).toContain('class="k-send k-stop"');
    const stopped = await post(cookie, "/chat/mate/stop", { csrf, turn: String(opened.id) });
    expect(stopped.status).toBe(303);
    expect(stopped.headers.get("location")).toBe("/chat#latest");
    expect(store.liveLeadTurnFor("alex")).toBeNull();
    expect(store.activeLeadSession("alex")).not.toBeNull();
    expect(store.recentLeadTurns("alex", 1)[0]).toMatchObject({ state: "failed", failureReason: "stopped" });

  });

  test("coordinator proposals are cards on /chat and the task page; an irreversible answer confirms only with the field", async () => {
    const { mintCoordinator } = await import("./coordinator.js");
    const { proposeAsCoordinator } = await import("./coordinator-proposals.js");
    const minted = mintCoordinator(store, { name: "planner-bot", repos: [repoDir], by: "alex", now: new Date() });
    if (!minted.ok) throw new Error("mint");
    sealScopeFixture(store, "a", approverToken);
    const run = store.startRun({ taskRef: store.refFor("built-in", "a").id, leaseId: "l", runner: "r", branch: "b", worktree: "/w", now: clockNow, ...presented(store, store.refFor("built-in", "a").id, "builder") });
    store.saveDecision({ run, urgency: "blocking", recap: "RECAP-CANARY", question: "Ship it?", options: [{ id: "go", label: "Ship", consequence: "it ships", reversible: false }], recommendation: "go" }, clockNow);
    expect(proposeAsCoordinator(store, minted.token, "next", { ref: "b" }, clockNow)).toMatchObject({ ok: true, id: 1 });
    expect(proposeAsCoordinator(store, minted.token, "answer", { decision: 1, option: "go", rationale: "tests are green" }, clockNow, { readDecisions: new Set([1]) })).toMatchObject({ ok: true, id: 2 });
    const cookie = await login();
    const html = await page(cookie);
    const csrf = csrfFrom(html);
    expect(html).toContain('action="/proposals/1/confirm"');
    expect(html).toContain('action="/proposals/2/confirm"');
    expect(html).toContain("it ships");
    expect(html).toContain('name="confirm" value="yes"');
    expect(html).not.toContain("RECAP-CANARY");
    // The task page carries the same card, returning to the task after the act.
    const taskPage = await (await fetch(url("/t/b"), { headers: { cookie } })).text();
    expect(taskPage).toContain('action="/proposals/1/confirm"');
    expect(taskPage).toContain('name="return" value="/t/b"');
    // A backslash return is not same-site to a browser: refused to "/" (v3 review, finding 10).
    const crooked = await post(cookie, "/proposals/999/dismiss", { csrf, return: "/\\evil.example" });
    expect(crooked.headers.get("location")).toBe("/");
    const confirmed = await post(cookie, "/proposals/1/confirm", { csrf, return: "/t/b" });
    expect(confirmed.headers.get("location")).toBe("/t/b");
    expect(store.getCoordinatorProposal(1)).toMatchObject({ state: "confirmed", resolvedBy: "alex" });
    expect(store.queuePosition("b")?.position).toBe(1);
    // The irreversible answer: no field, no answer; with the field, answered as alex via the web.
    await post(cookie, "/proposals/2/confirm", { csrf });
    expect(store.getDecision(1)?.state).toBe("open");
    expect(store.getCoordinatorProposal(2)?.state).toBe("pending");
    await post(cookie, "/proposals/2/confirm", { csrf, confirm: "yes" });
    expect(store.getDecision(1)).toMatchObject({ state: "answered", answeredBy: "alex", answeredVia: "web" });
  });

  test("a refused turn is said once on the thread; a bearer caller and a viewer have no mate", async () => {
    const cookie = await login();
    const csrf = await mint(cookie);
    const empty = await post(cookie, "/chat", { csrf, message: "   " });
    expect(empty.headers.get("location") ?? "").toContain("characters");
    script.push(() => new Response("<html>", { status: 200, headers: { "content-type": "text/html" } }));
    await post(cookie, "/chat", { csrf, message: "hello" });
    await settle();
    let html = await page(cookie);
    expect(html).toContain("malformed");
    expect(store.recentChatTurns("alex")[0]?.unknownSpend).toBe(true);
    html = await page(cookie);
    expect(html).not.toContain("malformed and was discarded");
    const bearer = await w.postTo("/chat/mate/mint", { authorization: `Bearer ${approverToken}`, origin: base }, { "ceiling-usd": "5", token: approverToken });
    expect([401, 403]).toContain(bearer.status);
  });
  test("package 2: the status poll versions the displayed facts — no churn on time or minted nonces — and returns fragments only on change, bound to the lens", async () => {
    const cookie = await login(); const csrf = await mint(cookie);
    const html = await page(cookie);
    const version = /data-chat-version="([a-f0-9]{16})"/.exec(html)?.[1];
    if (version === undefined) throw new Error("no version on the composer");
    const same = await status(cookie, `?version=${version}`);
    expect(same).toEqual({ session: 1, task: "", version, pending: false, received: false, approval: "" });
    // Ten minutes later, with nothing changed, the version is the same:
    // relative ages are not facts, and no token was minted.
    clockNow = new Date(T0.getTime() + 10 * 60_000);
    expect((await status(cookie, `?version=${version}`))["version"]).toBe(version);
    // A reply changes the version; the workspace carries the pending turn and message.
    let finish!: (value: Response) => void;
    script.push(() => new Promise<Response>(resolve => { finish = resolve; }) as unknown as Response);
    await post(cookie, "/chat", { csrf, message: "What is queued?" });
    const live = await status(cookie, `?version=${version}`);
    expect(live["pending"]).toBe(true);
    expect(live["version"]).not.toBe(version);
    const liveWs = await (await fetch(url("/chat?format=workspace"), { headers: { cookie } })).json() as import("./browser-workspace.js").BrowserWorkspace;
    expect(liveWs.conversation?.pendingTurnId).not.toBeNull();
    finish(answer([{ type: "text", text: "Two tasks are queued." }])); await settle();
    const answered = await status(cookie, `?version=${String(live["version"])}`);
    expect(answered["pending"]).toBe(false);
    expect(answered["version"]).not.toBe(live["version"]);
    const answeredWs = await (await fetch(url("/chat?format=workspace"), { headers: { cookie } })).json() as import("./browser-workspace.js").BrowserWorkspace;
    expect(answeredWs.conversation?.messages.at(-1)).toMatchObject({ role: "assistant", text: "Two tasks are queued." });
    // The task lens: its own version, its approval digest, a live fragment
    // WITHOUT a password or a nonce, and no churn across polls.
    const focused = await (await fetch(url("/chat?task=a"), { headers: { cookie } })).text();
    const focusedVersion = /data-chat-version="([a-f0-9]{16})"/.exec(focused)?.[1] ?? "";
    const digest = /name="digest" value="([0-9a-f]+)"/.exec(focused)?.[1];
    expect(focused).toContain(`data-approval="${digest}"`);
    const lens = await status(cookie, `?task=a&version=${focusedVersion}`);
    expect(lens).toMatchObject({ session: 1, task: "a", version: focusedVersion, approval: digest });
    const lensLive = await (await fetch(url("/chat/task-status?task=a"), { headers: { cookie } })).text();
    expect(lensLive).toContain('id="task-chat-live"');
    expect(lensLive).toContain('data-primary-action="">Review plan</a>');
    expect(lensLive).not.toContain('type="password"');
    expect(lensLive).not.toContain('name="nonce"');
    // The task keeps its own thread (v77): the lead conversation's message
    // is not in it.
    const lensWs = await (await fetch(url("/chat?task=a&format=workspace"), { headers: { cookie } })).json() as import("./browser-workspace.js").BrowserWorkspace;
    expect(lensWs.conversation?.messages).toEqual([]);
    expect(focusedVersion).not.toBe(String(answered["version"]));
    // Another lens answers with ITS task; an unavailable one says so.
    expect(await status(cookie, "?task=b&version=x")).toMatchObject({ task: "b" });
    expect(await status(cookie, "?task=not-here&version=x")).toEqual({ session: 1, task: "not-here", unavailable: true, received: false });
    const raw = await fetch(url("/chat/mate/status?version=x"), { headers: { cookie } });
    expect(raw.headers.get("cache-control")).toBe("no-store");
  });

  test("package 2: the enhanced send answers JSON on the same endpoint, stays one turn across a lost response and a reload, and refuses a changed session, an empty message, and an unavailable task in JSON", async () => {
    const cookie = await login(); const csrf = await mint(cookie);
    const request = /name="request" value="([a-f0-9]{32})"/.exec(await page(cookie))![1]!;
    const fields = { csrf, message: "What needs me?", request, "request-session": "1" };
    script.push(() => answer([{ type: "text", text: "Nothing needs you." }]));
    const first = await sendJson(cookie, fields);
    expect(first.status).toBe(202);
    expect(first.headers.get("content-type")).toContain("application/json");
    expect(await first.json()).toEqual({ ok: true, session: 1, task: "", request });
    await settle();
    // The response was lost and the page reloaded: the same send, resent
    // by the person, is the same turn — no second dispatch, one message.
    const again = await sendJson(cookie, fields);
    expect(again.status).toBe(202); await settle();
    expect(store.recentLeadTurns("alex", 10)).toHaveLength(1);
    expect(script).toHaveLength(0);
    expect(await status(cookie, `?request=${request}`)).toMatchObject({ received: true, pending: false });
    // The native form still redirects.
    const native = await post(cookie, "/chat", fields);
    expect(native.status).toBe(303); await settle();
    expect(store.recentLeadTurns("alex", 10)).toHaveLength(1);
    // Refusals carry the server's words, and nothing is dispatched.
    const changed = await sendJson(cookie, { ...fields, "request-session": "2" });
    expect(changed.status).toBe(409);
    expect(await changed.json()).toEqual({ ok: false, said: "This conversation changed. Reload it before sending your message.", session: null });
    const empty = await sendJson(cookie, { ...fields, message: "   " });
    expect(empty.status).toBe(400);
    expect(await empty.json()).toMatchObject({ ok: false, said: expect.stringContaining("1 to"), session: 1 });
    const gone = await sendJson(cookie, { ...fields, task: "not-here" });
    expect(gone.status).toBe(404);
    expect(await gone.json()).toMatchObject({ ok: false, said: "That task is not available in this workspace." });
    expect((await sendJson(cookie, { ...fields, csrf: "bad" })).status).toBe(403);
    expect(store.recentLeadTurns("alex", 10)).toHaveLength(1);
    // After the conversation ends, a JSON send says so instead of minting.
    await post(cookie, "/chat/mate/end", { csrf });
    const ended = await sendJson(cookie, fields);
    expect(ended.status).toBe(409);
    expect(await ended.json()).toEqual({ ok: false, said: "This conversation ended. Reload to continue.", session: null });
    expect((await status(cookie))["session"]).toBeNull();
  });

  test("package 2: two task lenses keep their own drafts' context — each send carries its task to the provider, and one lens's receipt cannot settle or submit the other's", async () => {
    const cookie = await login();
    let html = await page(cookie);
    let csrf = csrfFrom(html);
    await post(cookie, "/chat/config", { csrf, provider: "codex-subscription", model: "default", "weekly-usd": "100", "daily-turns": "25", token: approverToken });
    expect((await post(cookie, "/chat/mate/mint", { csrf, token: approverToken })).status).toBe(303);
    html = await (await fetch(url("/chat?task=a"), { headers: { cookie } })).text();
    csrf = csrfFrom(html);
    expect(html).toContain('data-chat-task="a"');
    const requestA = /name="request" value="([a-f0-9]{32})"/.exec(html)![1]!;
    const requestB = /name="request" value="([a-f0-9]{32})"/.exec(await (await fetch(url("/chat?task=b"), { headers: { cookie } })).text())![1]!;
    expect(requestA).not.toBe(requestB);
    subscriptionAnswers.push({ text: "About a.", calls: [], tokensIn: 10, tokensOut: 5, reportedCostMicrousd: null });
    expect((await sendJson(cookie, { csrf, task: "a", message: "Where is this?", request: requestA, "request-session": "1" })).status).toBe(202);
    await settle();
    subscriptionAnswers.push({ text: "About b.", calls: [], tokensIn: 10, tokensOut: 5, reportedCostMicrousd: null });
    expect((await sendJson(cookie, { csrf, task: "b", message: "Where is this?", request: requestB, "request-session": "1" })).status).toBe(202);
    await settle();
    expect(subscriptionRequests).toHaveLength(2);
    const contextOf = (index: number): string => [...subscriptionRequests[index]!.history].reverse().find(one => one.role === "operator")?.text ?? "";
    expect(contextOf(0)).toContain("Current task: a.");
    expect(contextOf(0)).toContain("Where is this?");
    expect(contextOf(1)).toContain("Current task: b.");
    // Each lens's status answers with its task; the receipt is per request.
    expect(await status(cookie, `?task=a&request=${requestA}`)).toMatchObject({ task: "a", received: true });
    expect(await status(cookie, `?task=b&request=${requestB}`)).toMatchObject({ task: "b", received: true });
    expect(await status(cookie, `?task=a&request=${requestB}`)).toMatchObject({ task: "a", received: true });
    // The same request key under the OTHER task's context is a different
    // message: the engine refuses it rather than replaying a's turn as b's.
    expect((await sendJson(cookie, { csrf, task: "b", message: "Where is this?", request: requestA, "request-session": "1" })).status).toBe(202);
    await settle();
    expect(store.recentLeadTurns("alex", 10)).toHaveLength(2);
    expect(subscriptionRequests).toHaveLength(2);
    expect(await (await fetch(url("/chat?task=b"), { headers: { cookie } })).text()).toContain("different text or task context");
    // Each task keeps its own thread (v77): the lead conversation shows
    // neither message, and each lens's page shows only its own.
    const unified = await page(cookie);
    expect(unified.match(/class="lc-msg lc-you/g)).toBeNull();
    expect(unified).toContain('data-chat-task=""');
    for (const lens of ["a", "b"]) expect((await (await fetch(url(`/chat?task=${lens}`), { headers: { cookie } })).text()).match(/class="lc-msg lc-you/g)).toHaveLength(1);
  });

  test("package 2: changed terms during password entry — the stale form is refused by the server, the status names the new digest, and the fresh page's form approves", async () => {
    const cookie = await login();
    const opening = csrfFrom(await page(cookie));
    expect((await post(cookie, "/chat/mate/mint", { csrf: opening, "ceiling-usd": "5", token: approverToken, return: "/chat?task=a" })).status).toBe(303);
    const before = await (await fetch(url("/chat?task=a"), { headers: { cookie } })).text();
    const csrf = csrfFrom(before);
    const oldNonce = /name="nonce" value="([0-9a-f]+)"/.exec(before)?.[1] ?? "";
    const oldDigest = /name="digest" value="([0-9a-f]+)"/.exec(before)?.[1] ?? "";
    expect(oldNonce).not.toBe(""); expect(oldDigest).not.toBe("");
    expect(await status(cookie, "?task=a")).toMatchObject({ approval: oldDigest });
    // The scope changes while the form is open (the console's own edit).
    const edited = await post(cookie, "/t/a/scope", { csrf, acceptance: "c1: a is done. | manual-review", sawDigest: store.getScope("a")!.digest, goal: "do a, but narrower", not: "", touches: "" });
    expect(edited.status).toBe(303);
    const after = await status(cookie, "?task=a");
    expect(after["approval"]).not.toBe(oldDigest);
    // The status names the new form's digest (the new scope's with the approval summary's key; checked against the fresh
    // page's form below).
    expect(after["approval"]).toMatch(/^[0-9a-f]{32,64}$/);
    // The old form, submitted anyway: refused, nothing approved.
    const stale = await post(cookie, "/t/a/approve", { csrf, nonce: oldNonce, digest: oldDigest, token: approverToken, return: "/chat?task=a" });
    expect(stale.status).toBe(303);
    expect(decodeURIComponent(stale.headers.get("location") ?? "")).toContain("changed while this form was open");
    expect(approvalOf(store.getScope("a"))).toMatchObject({ approved: false });
    // Explicit review: the fresh page restates the current terms and its
    // form — new nonce, new digest — approves.
    const fresh = await (await fetch(url("/chat?task=a"), { headers: { cookie } })).text();
    expect(fresh).toContain("do a, but narrower");
    const newNonce = /name="nonce" value="([0-9a-f]+)"/.exec(fresh)?.[1] ?? "";
    const newDigest = /name="digest" value="([0-9a-f]+)"/.exec(fresh)?.[1] ?? "";
    expect(newDigest).toBe(after["approval"]); expect(newNonce).not.toBe(oldNonce);
    const approved = await post(cookie, "/t/a/approve", { csrf, nonce: newNonce, digest: newDigest, token: approverToken, return: "/chat?task=a" });
    expect(approved.headers.get("location")).toBe("/chat?task=a");
    expect(approvalOf(store.getScope("a"))).toMatchObject({ approved: true, by: "alex" });
    expect(await status(cookie, "?task=a")).toMatchObject({ approval: "" });
  });

  test("package 2 revision: from All projects (two admitted projects, none chosen) the status poll and the task fragment answer, never bounce to the opener; a task outside the ceiling is unavailable; the page's other guards stay exact", async () => {
    // Build 1550 annotation 100: `needsProject` exempted `/chat` but not
    // its read-only refresh routes, so a signed-in reader in All projects
    // got a 303 to /projects (HTML) on every poll and the page said the
    // sign-in was lost. The exemption is these two exact paths only.
    const repoTwo = realpathSync(mkdtempSync(join(tmpdir(), "standing-orders-mate-repo2-")));
    const repoOutside = realpathSync(mkdtempSync(join(tmpdir(), "standing-orders-mate-repo3-")));
    for (const [id, repo] of [["c", repoTwo], ["z", repoOutside]] as const) {
      const made = store.createConsoleTask({ id, title: `task ${id}`, repo, goal: `do ${id}`, acceptance: [{ id: "c1", statement: `${id} is done.`, evidence: ["manual-review"] }], filedVia: "cli" }, T0);
      if (!made.ok) throw new Error(made.reason);
    }
    const two = createDecisionServer({
      store, evidenceRoot, clock: () => clockNow, repos: [repoDir, repoTwo], chatEnv: { ANTHROPIC_API_KEY: "sk-test-key" },
      chatFetcher: (async () => { throw new Error("no provider call expected"); }) as typeof fetch,
      subscriptionChatRunner: async () => { throw new Error("no provider call expected"); },
    });
    await new Promise<void>(resolve => two.listen(0, "127.0.0.1", resolve));
    const twoAddress = two.address();
    if (typeof twoAddress !== "object" || twoAddress === null) throw new Error("no address");
    const twoBase = `http://127.0.0.1:${twoAddress.port}`;
    try {
      const signedIn = await fetch(`${twoBase}/login`, { method: "POST", body: new URLSearchParams({ name: "alex", token: approverToken }), redirect: "manual" });
      const cookie = (signedIn.headers.get("set-cookie") ?? "").split(";")[0] as string;
      // No project chosen: the chat page opens (as before) and mints.
      const opener = await fetch(`${twoBase}/chat`, { headers: { cookie }, redirect: "manual" });
      expect(opener.status).toBe(200);
      const html = await opener.text();
      expect(html).toContain('action="/chat/mate/mint"');
      const csrf = csrfFrom(html);
      const minted = await fetch(`${twoBase}/chat/mate/mint`, { method: "POST", headers: { cookie, origin: twoBase }, body: new URLSearchParams({ csrf, "ceiling-usd": "5", token: approverToken }), redirect: "manual" });
      expect(minted.headers.get("location")).toBe("/chat");
      const composer = await (await fetch(`${twoBase}/chat`, { headers: { cookie } })).text();
      expect(composer).toContain('data-chat-task="" data-chat-user="alex"');
      const poll = async (query: string) => fetch(`${twoBase}/chat/mate/status${query}`, { headers: { cookie }, redirect: "manual" });
      // The poll from All projects: JSON, no-store, the live session.
      const all = await poll("?version=x");
      expect(all.status).toBe(200);
      expect(all.headers.get("content-type")).toContain("application/json");
      expect(all.headers.get("cache-control")).toBe("no-store");
      const allBody = await all.json() as Record<string, unknown>;
      expect(allBody).toMatchObject({ task: "", pending: false, received: false, approval: "" });
      expect(typeof allBody["session"]).toBe("number");
      expect(typeof allBody["version"]).toBe("string");
      // A task lens in EITHER admitted project answers with its live region, still without choosing a project.
      for (const id of ["a", "c"]) {
        const lens = await (await poll(`?task=${id}&version=x`)).json() as Record<string, unknown>;
        expect(lens).toMatchObject({ task: id, pending: false });
        const fragment = await fetch(`${twoBase}/chat/task-status?task=${id}`, { headers: { cookie }, redirect: "manual" });
        expect(fragment.status).toBe(200);
        const liveHtml = await fragment.text();
        expect(liveHtml).toContain('id="task-chat-live"');
        expect(liveHtml).toContain(`data-task="${id}"`);
        expect((await fetch(`${twoBase}/chat?task=${id}`, { headers: { cookie }, redirect: "manual" })).status).toBe(200);
      }
      // A task outside the ceiling, like an unknown one, is unavailable — never rendered, never a redirect.
      const denied = await poll("?task=z&version=x");
      expect(denied.status).toBe(200);
      expect(await denied.json()).toMatchObject({ task: "z", unavailable: true, received: false });
      expect((await fetch(`${twoBase}/chat/task-status?task=z`, { headers: { cookie }, redirect: "manual" })).status).toBe(404);
      expect(await (await poll("?task=nope&version=x")).json()).toMatchObject({ task: "nope", unavailable: true });
      // The route's own guards are untouched: no cookie, a bearer, and a
      // viewer-only standing are refused; a page that needs one project
      // still bounces to the opener from All projects.
      expect((await fetch(`${twoBase}/chat/mate/status`, { redirect: "manual" })).status).toBe(303);
      expect((await fetch(`${twoBase}/chat/task-status?task=a`, { redirect: "manual" })).status).toBe(303);
      expect((await fetch(`${twoBase}/chat/mate/status`, { headers: { authorization: `Bearer alex:${approverToken}` }, redirect: "manual" })).status).toBe(403);
      const bounced = await fetch(`${twoBase}/mode`, { headers: { cookie }, redirect: "manual" });
      expect(bounced.status).toBe(303);
      expect(bounced.headers.get("location")).toBe("/projects?return=%2Fmode");
      // The board is a Work view now: it reads across the admitted projects, and the ceiling still holds there.
      const retired = await fetch(`${twoBase}/board`, { headers: { cookie }, redirect: "manual" });
      expect(retired.status).toBe(301);
      expect(retired.headers.get("location")).toBe("/?view=board");
      const board = await fetch(`${twoBase}/?view=board`, { headers: { cookie }, redirect: "manual" });
      expect(board.status).toBe(200);
      const boardView = (workspaceOf(await board.text()).view as import("./browser-workspace.js").BrowserWorkView).list;
      expect(boardView.rows.map(row => row.id).sort()).toEqual(["a", "b", "c"]);
      // Choosing a project afterwards keeps polling (the earlier behaviour).
      const chosen = await fetch(`${twoBase}/projects/select`, { method: "POST", headers: { cookie, origin: twoBase }, body: new URLSearchParams({ csrf, path: repoTwo, return: "/chat" }), redirect: "manual" });
      expect(chosen.status).toBe(303);
      expect((await (await poll("?task=c&version=x")).json() as Record<string, unknown>)["task"]).toBe("c");
    } finally {
      await new Promise<void>(resolve => two.close(() => resolve()));
      rmSync(repoTwo, { recursive: true, force: true });
      rmSync(repoOutside, { recursive: true, force: true });
    }
  });

  test("package 2: revoked standing, a changed ceiling, and an anonymous or bearer caller fail the poll and the send safely", async () => {
    const cookie = await login(); const csrf = await mint(cookie);
    const request = "b".repeat(32);
    expect((await status(cookie))["session"]).toBe(1);
    // A viewer-only login (approver standing lost) is refused, never
    // answered with somebody else's thread.
    expect((await fetch(url("/chat/mate/status"), { redirect: "manual" })).status).toBe(303);
    expect((await fetch(url("/chat/mate/status"), { headers: { authorization: `Bearer alex:${approverToken}` } })).status).toBe(403);
    // Revocation bumps the approver generation and ends the session's
    // authority: the poll reports no session (or refuses outright) and the
    // send refuses — no turn is dispatched under the old standing.
    const other = addApprover(store, "sam", clockNow, { name: "alex", token: approverToken });
    if (!other.ok) throw new Error(`second approver failed: ${other.reason}`);
    const revoked = store.revokeAccount("alex", "sam", clockNow);
    if (!revoked.ok) throw new Error(`revoke failed: ${revoked.reason}`);
    const gone = await fetch(url("/chat/mate/status"), { headers: { cookie }, redirect: "manual" });
    expect([200, 303, 403]).toContain(gone.status);
    if (gone.status === 200) expect(await gone.json()).toEqual({ session: null });
    const refused = await sendJson(cookie, { csrf, message: "Still me?", request, "request-session": "1" });
    expect([303, 401, 403, 409]).toContain(refused.status);
    expect(store.recentLeadTurns("alex", 10)).toHaveLength(0);
  });
});

describe("scout tasks and the digest card on the console (mate arc §10)", () => {
  let dir: string;
  const w = createTestWorld({ serve: world => {
    dir = world.dir("standing-orders-serve-scout-");
    writeFileSync(join(dir, "telegram-token"), "777000:AAExampleExampleExample123\n", { mode: 0o600 });
    return { clock: () => new Date(), telegramTokenFile: join(dir, "telegram-token") };
  } });
  let store: Store;
  let base: string;
  let evidenceRoot: string;
  let approverToken: string;
  beforeEach(() => { ({ store, base, evidenceRoot, approverToken } = w); });

  const login = async (at = base): Promise<string> => {
    const response = await fetch(`${at}/login`, {
      method: "POST",
      body: new URLSearchParams({ name: "alex", token: approverToken }),
      redirect: "manual",
    });
    return (response.headers.get("set-cookie") ?? "").split(";")[0] as string;
  };


  test("the new-task form files a scout; the task page says so; the report renders verified and a follow-up files with the scout's authorship", async () => {
    const cookie = await login();
    const form = await (await fetch(`${base}/tasks/new`, { headers: { cookie } })).text();
    expect(form).toContain('name="scout"');
    const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(form)?.[1] ?? "";
    const revision = /name="projectRevision" value="(\d+)"/.exec(form)?.[1] ?? "0";
    const filed = await fetch(`${base}/tasks/add`, {
      method: "POST",
      headers: { cookie, origin: base },
      body: new URLSearchParams({ acceptance: "c1: ok | manual-review", csrf, projectRevision: revision, title: "why does login flake", goal: "find out", repo: "/repo/main", scout: "1" }),
      redirect: "manual",
    });
    expect(filed.status).toBe(303);
    const taskId = /\/t\/([^/?]+)/.exec(filed.headers.get("location") ?? "")?.[1] ?? "";
    const ref = store.refFor("built-in", taskId);
    expect(ref.deliverable).toBe("report");
    let page = await (await fetch(`${base}/t/${taskId}`, { headers: { cookie } })).text();
    expect(page).toContain("research only");
    // Said INSIDE the ceremony: the yes buys a report, not a branch.
    expect(page).toContain("Read-only: it reports back and changes nothing in the repository.");

    // The report lands as evidence; the page renders it only once verified.
    sealScopeFixture(store, taskId, approverToken);
    const run = store.startRun({ taskRef: ref.id, leaseId: "scout-lease", runner: "b", role: "scout", branch: "standing-orders-scout/x", worktree: "/pool/scout", now: new Date(), ...presented(store, ref.id, "scout") });
    const { mkdirSync: mkdirS, writeFileSync: writeS } = await import("node:fs");
    mkdirS(join(evidenceRoot, String(run)), { recursive: true });
    // A screenshot the scout saved, stored as evidence and tied to its item.
    const shot = Buffer.alloc(600);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(shot, 0);
    writeS(join(evidenceRoot, String(run), "report-image-1.png"), shot);
    const shotSha = createHash("sha256").update(shot).digest("hex");
    const shotId = store.saveArtifact({ run, kind: "screenshot", key: `${run}/report-image-1.png`, bytesOriginal: shot.length, bytesStored: shot.length, truncated: false, sha256: shotSha, capture: "scout screenshot login.png (validated png) from https://app.example.com/login" }, new Date());
    const report = { title: "The cookie races the assertion", summary: "The read wins under load.", report: "## Findings\nAsync cookie in src/session.ts.\n", followUps: [{ title: "Await the cookie", goal: "Wait for it before asserting." }],
      items: [{ title: "The login page sets the cookie late", why: "The response sets it after the redirect.", url: "https://app.example.com/login", image: "login.png" }],
      images: [{ file: "login.png", caption: "The login page after submitting", url: "https://app.example.com/login", sha256: shotSha, artifact: shotId }] };
    const content = Buffer.from(JSON.stringify(report, null, 2), "utf8");
    writeS(join(evidenceRoot, String(run), "report.json"), content);
    store.saveArtifact({ run, kind: "report", key: `${run}/report.json`, bytesOriginal: content.length, bytesStored: content.length, truncated: false, sha256: createHash("sha256").update(content).digest("hex"), capture: "scout handoff (verified tree)" }, new Date());
    store.finishRun(run, { outcome: "built", reason: "report-delivered", now: new Date() });
    page = await (await fetch(`${base}/t/${taskId}`, { headers: { cookie } })).text();
    expect(page).toContain("The cookie races the assertion");
    expect(page).toContain("Async cookie in src/session.ts.");
    expect(page).toContain("The login page sets the cookie late");
    expect(page).toContain('href="https://app.example.com/login" rel="noopener noreferrer nofollow"');
    const image = await fetch(`${base}/r/${run}/evidence/${shotId}`, { headers: { cookie } });
    expect(image.headers.get("content-type")).toBe("image/png");

    // A tampered file never renders: the problem is named instead.
    writeS(join(evidenceRoot, String(run), "report.json"), content.toString("utf8").replace("Async", "Sync"));
    const tampered = await (await fetch(`${base}/t/${taskId}`, { headers: { cookie } })).text();
    expect(tampered).not.toContain("cookie in src/session.ts");
    expect(tampered).toContain("does not verify");
    const noFile = await fetch(`${base}/t/${taskId}/follow-up`, { method: "POST", headers: { cookie, origin: base }, body: new URLSearchParams({ csrf, index: "0" }), redirect: "manual" });
    expect(noFile.status).toBe(409);
    writeS(join(evidenceRoot, String(run), "report.json"), content);

    // The follow-up files through the one door: same repo, the scout's authorship, and where the scouted work came from.
    const from = JSON.stringify({ label: "GitHub", verified: "read:github", external: { id: null, url: null }, receipt: null });
    store.recordTaskSource(taskId, { flow: 0, card: 0, entry: 0 }, from, new Date());
    const followUp = await fetch(`${base}/t/${taskId}/follow-up`, { method: "POST", headers: { cookie, origin: base }, body: new URLSearchParams({ csrf, index: "0" }), redirect: "manual" });
    expect(followUp.status).toBe(303);
    const filedId = /\/t\/([^/?]+)/.exec(followUp.headers.get("location") ?? "")?.[1] ?? "";
    expect(store.getTask(filedId)?.title).toBe("Await the cookie");
    expect(store.refFor("built-in", filedId).repo).toBe("/repo/main");
    expect(store.handle.prepare("SELECT proposed_via FROM task_scope WHERE task_id = ?").get(filedId)?.["proposed_via"]).toBe("scout");
    expect(store.taskSourceOf(filedId)?.sourceJson).toBe(from);
    const missing = await fetch(`${base}/t/${taskId}/follow-up`, { method: "POST", headers: { cookie, origin: base }, body: new URLSearchParams({ csrf, index: "7" }), redirect: "manual" });
    expect(missing.status).toBe(409);
    // Idempotent (v4 review, finding 10): the same tap again lands on the same task, no twin.
    const again = await fetch(`${base}/t/${taskId}/follow-up`, { method: "POST", headers: { cookie, origin: base }, body: new URLSearchParams({ csrf, index: "0" }), redirect: "manual" });
    expect(again.status).toBe(303);
    expect(again.headers.get("location")).toBe(followUp.headers.get("location"));
    expect(store.listTasksScoped(null, undefined, 100, null).filter(one => one.title === "Await the cookie")).toHaveLength(1);
  });

  test("the approval ceremony says the yes buys a report, not a branch (v4 review, finding 9)", async () => {
    const cookie = await login();
    const form = await (await fetch(`${base}/tasks/new`, { headers: { cookie } })).text();
    const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(form)?.[1] ?? "";
    const revision = /name="projectRevision" value="(\d+)"/.exec(form)?.[1] ?? "0";
    const filed = await fetch(`${base}/tasks/add`, { method: "POST", headers: { cookie, origin: base }, body: new URLSearchParams({ acceptance: "c1: ok | manual-review", csrf, projectRevision: revision, title: "scout me", goal: "find out", repo: "/repo/main", scout: "1" }), redirect: "manual" });
    const taskPath = /^\/t\/[^/?#]+/.exec(filed.headers.get("location") ?? "")?.[0] ?? "";
    expect(taskPath).not.toBe("");
    const ceremony = new RegExp(`<form[^>]*action="${taskPath}/approve"[^>]*>(.*?)</form>`, "s").exec(await (await fetch(`${base}${taskPath}`, { headers: { cookie } })).text())?.[1] ?? "";
    expect(ceremony).toContain("data-ink-approve");
    expect(ceremony).toContain("Read-only: it reports back and changes nothing in the repository.");
    expect(ceremony.indexOf("Read-only: it reports back")).toBeLessThan(ceremony.indexOf("data-ink-approve"));
  });

  test("Settings → Notifications saves each person's own choice: Only when I'm needed, Every step, an evening digest", async () => {
    const cookie = await login();
    const page = await (await fetch(`${base}/settings`, { headers: { cookie } })).text();
    const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(page)?.[1] ?? "";
    const post = (fields: Record<string, string>) => fetch(`${base}/settings/notifications`, { method: "POST", headers: { cookie, origin: base }, body: new URLSearchParams({ csrf, ...fields }), redirect: "manual" });
    expect((await post({ mode: "loud" })).status).toBe(400);
    expect((await post({ mode: "quiet", digest: "25:00" })).status).toBe(400);
    expect((await post({ mode: "all", digest: "19:00" })).status).toBe(303);
    expect(store.notificationPreference("alex")).toMatchObject({ mode: "all", digestAt: "19:00" });
    expect((await post({ mode: "quiet", digest: "off" })).status).toBe(303);
    expect(store.notificationPreference("alex")).toMatchObject({ mode: "quiet", digestAt: null });
    // Screenshots with results: Off by default, then First one or Up to 4; nothing else.
    expect(store.notificationPreference("alex").screenshots).toBe("off");
    expect((await post({ screenshots: "some" })).status).toBe(400);
    expect((await post({ screenshots: "first" })).status).toBe(303);
    expect(store.notificationPreference("alex")).toMatchObject({ mode: "quiet", screenshots: "first" });
    expect((await post({ screenshots: "all" })).status).toBe(303);
    expect((await post({ screenshots: "off" })).status).toBe(303);
    expect(store.notificationPreference("alex").screenshots).toBe("off");
    expect((await fetch(`${base}/settings/notifications`, { method: "POST", body: new URLSearchParams({ mode: "all" }) })).status).toBe(401);
  });

  test("c3: Settings → Notifications mutes one project's pings; Tasks and the evening digest still show it", async () => {
    store.upsertProject("/repo/main", "main", T0);
    store.upsertProject("/repo/side", "side", T0);
    const cookie = await login();
    const page = await (await fetch(`${base}/settings`, { headers: { cookie } })).text();
    const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(page)?.[1] ?? "";
    const post = (fields: Record<string, string>) => fetch(`${base}/settings/notifications/mute`, { method: "POST", headers: { cookie, origin: base }, body: new URLSearchParams({ csrf, ...fields }), redirect: "manual" });
    expect((await post({ repo: "/repo/nowhere" })).status).toBe(400);
    // A switch turned off sends no `pings`: the project is muted.
    const muted = await post({ repo: "/repo/main" });
    expect(muted.status).toBe(303);
    expect(store.mutedProjects("alex")).toEqual(["/repo/main"]);
    // A muted project's fact pings nobody here, but the console's facts and the evening digest keep it.
    store.createTask({ id: "quiet-one", title: "Tidy the release notes" }, T0);
    store.placeTask(store.refFor("built-in", "quiet-one").id, "/repo/main", {}, T0);
    const fact = store.listNotifications("all").find(one => one.taskId === "quiet-one")!;
    expect(store.pingAllowed(fact, "alex")).toBe(false);
    expect(store.taskFactsSince(new Date(T0.getTime() - 1000).toISOString()).some(one => one.taskId === "quiet-one")).toBe(true);
    expect((await post({ repo: "/repo/main", pings: "on" })).status).toBe(303);
    expect(store.mutedProjects("alex")).toEqual([]);
    expect(store.pingAllowed(fact, "alex")).toBe(true);
    expect((await fetch(`${base}/settings/notifications/mute`, { method: "POST", body: new URLSearchParams({ repo: "/repo/main" }) })).status).toBe(401);
  });

  test("the digest card sets the cadence from a closed list; the choice lands in the store and says so", async () => {
    const cookie = await login();
    // The installation's cadence bundles Every step updates only; quiet chat has no routine messages to bundle.
    let page = await (await fetch(`${base}/settings/alerts`, { headers: { cookie } })).text();
    expect(page).not.toContain("Telegram digest");
    store.setNotificationPreference("alex", { mode: "all" }, "alex", T0);
    page = await (await fetch(`${base}/settings/alerts`, { headers: { cookie } })).text();
    expect(page).toContain("Telegram digest");
    const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(page)?.[1] ?? "";
    const bad = await fetch(`${base}/settings/telegram-digest`, { method: "POST", headers: { cookie, origin: base }, body: new URLSearchParams({ csrf, every: "17" }), redirect: "manual" });
    expect(bad.status).toBe(400);
    const saved = await fetch(`${base}/settings/telegram-digest`, { method: "POST", headers: { cookie, origin: base }, body: new URLSearchParams({ csrf, every: "240" }), redirect: "manual" });
    expect(saved.status).toBe(303);
    expect(store.telegramDigest()).toMatchObject({ everyMs: 4 * 3_600_000, setBy: "alex" });
    const off = await fetch(`${base}/settings/telegram-digest`, { method: "POST", headers: { cookie, origin: base }, body: new URLSearchParams({ csrf, every: "off" }), redirect: "manual" });
    expect(off.status).toBe(303);
    expect(store.telegramDigest().everyMs).toBeNull();
    const anonymous = await fetch(`${base}/settings/telegram-digest`, { method: "POST", body: new URLSearchParams({ every: "60" }) });
    expect(anonymous.status).toBe(401);
  });

  test("Settings groups every destination once, the same with and without the script, and each chat app says its state", async () => {
    const withApps = createDecisionServer({ store, evidenceRoot, clock: () => new Date(), telegramTokenFile: join(dir, "telegram-token"), configDir: dir });
    await new Promise<void>(resolve => withApps.listen(0, "127.0.0.1", resolve));
    const address = withApps.address();
    if (typeof address !== "object" || address === null) throw new Error("no address");
    const at = `http://127.0.0.1:${address.port}`;
    const cookie = await login(at);
    // Settings → Chat apps and alerts: one row per chat app, each saying its state.
    const overview = async () => {
      const page = (await (await fetch(`${at}/settings/alerts`, { headers: { cookie } })).text()).replace(/<script[\s\S]*?<\/script>/g, "");
      const chat = Object.fromEntries([...page.matchAll(/<a class="k-slink" href="\/settings\/(telegram|slack|discord|teams)">[\s\S]*?<span class="k-slink-t">([^<]+)(?:<!-- -->)?(?:<span class="k-count">[^<]*<\/span>)?<\/span>[\s\S]*?<span class="k-slink-s">([^<]+)<\/span>/g)].map(match => [match[2]!, match[3]!]));
      return { page, chat };
    };
    try {
      // Only a Telegram token: it is the one service, so it gets the alerts.
      let { page, chat } = await overview();
      expect(chat).toEqual({ Telegram: "Alerts go here", Slack: "Not set up", Discord: "Not set up", Teams: "Not set up" });

      // Two services and no choice: neither claims the alerts.
      saveSlackCredentials(dir, { installation: "installation-test", team: "TTEST", app: "ATEST", bot: "UBOT", workspace: "Test workspace", appToken: "xapp-fixture", botToken: "xoxb-fixture" });
      ({ chat } = await overview());
      expect(chat).toMatchObject({ Telegram: "Connected", Slack: "Connected" });

      // A saved delivery problem waits on the person, never "Connected".
      store.acquireBridgeLease("777000", "bridge", 60_000, T0);
      store.setTelegramPush("777000", { url: "https://console.example/telegram", problem: "Telegram could not reach that address" }, T0);
      ({ page, chat } = await overview());
      expect(chat.Telegram).toBe("Has a problem");
      expect(page).toContain('<span class="k-count">1</span>');
      const hub = await (await fetch(`${at}/settings`, { headers: { cookie } })).text();
      expect(hub).toContain("Telegram isn’t delivering");
    } finally {
      await new Promise<void>(resolve => withApps.close(() => resolve()));
    }
  });

  const radioChecked = (source: string, name: string, value: string): boolean =>
    [...source.matchAll(/<input\b[^>]*>/g)].some(([tag]) => tag.includes(`name="${name}"`) && tag.includes(`value="${value}"`) && /\bchecked(?:="")?(?=[\s/>])/.test(tag));

  test("Settings chooses the global permission default and each task can override the sealed profile", async () => {
    store.createTask({ id: "existing-auto", title: "existing automatic task" }, T0);
    propose(store, { taskId: "existing-auto", goal: "keep the current permission profile", now: T0 });
    const cookie = await login();
    let settings = await (await fetch(`${base}/settings/approval`, { headers: { cookie } })).text();
    expect(radioChecked(settings, "permission-mode", "auto")).toBe(true);
    expect(radioChecked(settings, "quality-mode", "default")).toBe(true);
    const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(settings)?.[1] ?? "";

    // Widening to Full access takes the password (chat-management.md §0a.3): without it nothing changes.
    const unproved = await fetch(`${base}/settings/permission-default`, {
      method: "POST",
      headers: { cookie, origin: base },
      body: new URLSearchParams({ csrf, "permission-mode": "bypassPermissions" }),
      redirect: "manual",
    });
    expect(unproved.status).toBe(303);
    expect(store.permissionDefault().mode).toBe("auto");
    const global = await fetch(`${base}/settings/permission-default`, {
      method: "POST",
      headers: { cookie, origin: base },
      body: new URLSearchParams({ csrf, "permission-mode": "bypassPermissions", password: approverToken }),
      redirect: "manual",
    });
    expect(global.status).toBe(303);
    expect(store.permissionDefault()).toMatchObject({ mode: "bypassPermissions", updatedBy: "alex" });

    const existingPage = await (await fetch(`${base}/t/existing-auto`, { headers: { cookie } })).text();
    const existingPermissionField = /<div class="permission-toggle"[^>]*aria-label="agent permissions">[\s\S]*?<\/div>/.exec(existingPage)?.[0] ?? "";
    expect(radioChecked(existingPermissionField, "permission-mode", "auto")).toBe(true);

    const fresh = await (await fetch(`${base}/tasks/new`, { headers: { cookie } })).text();
    expect(radioChecked(fresh, "permission-mode", "bypassPermissions")).toBe(true);
    const revision = /name="projectRevision" value="(\d+)"/.exec(fresh)?.[1] ?? "0";
    const filed = await fetch(`${base}/tasks/add`, {
      method: "POST",
      headers: { cookie, origin: base },
      body: new URLSearchParams({ acceptance: "c1: ok | manual-review",
        csrf,
        projectRevision: revision,
        title: "unattended permissions proof",
        goal: "prove the permission policy flows end to end",
        repo: "/repo/main",
        "plan-first": "0",
        "planning-policy": "choice",
        "permission-mode": "bypassPermissions",
      }),
      redirect: "manual",
    });
    expect(filed.status).toBe(303);
    const taskId = decodeURIComponent((filed.headers.get("location") ?? "").split("/").at(-1) ?? "");
    const full = store.getScope(taskId);
    expect(store.refFor("built-in", taskId).permissionMode).toBe("bypassPermissions");
    expect(full?.profile).toMatchObject({ provider: "claude", permissionArgv: "bypassPermissions" });

    const taskPage = await (await fetch(`${base}/t/${encodeURIComponent(taskId)}`, { headers: { cookie } })).text();
    expect(radioChecked(taskPage, "permission-mode", "bypassPermissions")).toBe(true);
    const sawDigest = /name="sawDigest" value="([0-9a-f]{32})"/.exec(taskPage)?.[1] ?? "";
    const changed = await fetch(`${base}/t/${encodeURIComponent(taskId)}/scope`, {
      method: "POST",
      headers: { cookie, origin: base },
      body: new URLSearchParams({ acceptance: "c1: ok | manual-review",
        csrf,
        sawDigest,
        goal: "prove the permission policy flows end to end",
        not: "",
        touches: "",
        "permission-mode": "auto",
      }),
      redirect: "manual",
    });
    expect(changed.status).toBe(303);
    const automatic = store.getScope(taskId);
    expect(automatic?.digest).not.toBe(full?.digest);
    expect(store.refFor("built-in", taskId).permissionMode).toBe("auto");
    expect(automatic?.profile).toMatchObject({ provider: "claude", permissionArgv: "auto" });
    settings = await (await fetch(`${base}/settings/approval`, { headers: { cookie } })).text();
    expect(radioChecked(settings, "permission-mode", "bypassPermissions")).toBe(true);

    // A Codex task also keeps the profile it already filed if the global
    // starting value changes later; editing unrelated scope text must not
    // silently re-sandbox it.
    store.setPhaseConfig("installation", "build", "codex", "gpt-5-codex", "alex", T0);
    store.setPhaseConfig("installation", "plan", "codex", "gpt-5-codex", "alex", T0); // v47: every phase names an exact model
    store.setPhaseConfig("installation", "review", "codex", "gpt-5-codex", "alex", T0);
    store.createTask({ id: "existing-codex-full", title: "existing Codex full task" }, T0);
    propose(store, {
      taskId: "existing-codex-full",
      goal: "keep the current Codex permission profile",
      now: T0,
    });
    store.setPermissionDefault("auto", "alex", T0);
    const codexPage = await (await fetch(`${base}/t/existing-codex-full`, { headers: { cookie } })).text();
    const codexPermissionField = /<div class="permission-toggle"[^>]*aria-label="agent permissions">[\s\S]*?<\/div>/.exec(codexPage)?.[0] ?? "";
    expect(radioChecked(codexPermissionField, "permission-mode", "bypassPermissions")).toBe(true);
  });

  test("Settings chooses the global quality default and a task can sign its own override", async () => {
    const cookie = await login();
    const settings = await (await fetch(`${base}/settings/approval`, { headers: { cookie } })).text();
    expect(radioChecked(settings, "quality-mode", "default")).toBe(true);
    const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(settings)?.[1] ?? "";

    const global = await fetch(`${base}/settings/quality-default`, {
      method: "POST",
      headers: { cookie, origin: base },
      body: new URLSearchParams({ csrf, "quality-mode": "strict" }),
      redirect: "manual",
    });
    expect(global.status).toBe(303);
    expect(store.qualityDefault()).toMatchObject({ mode: "strict", updatedBy: "alex" });

    const fresh = await (await fetch(`${base}/tasks/new`, { headers: { cookie } })).text();
    expect(fresh).toMatch(/<option[^>]*value="strict"[^>]*selected[^>]*>Strict \(release\)<\/option>/);
    const revision = /name="projectRevision" value="(\d+)"/.exec(fresh)?.[1] ?? "0";
    const filed = await fetch(`${base}/tasks/add`, {
      method: "POST",
      headers: { cookie, origin: base },
      body: new URLSearchParams({
        csrf,
        projectRevision: revision,
        title: "fast evidence exception",
        goal: "use the fast path for this task",
        acceptance: "c1: output is reviewed | manual-review",
        "plan-first": "0",
        "planning-policy": "choice",
        "permission-mode": "auto",
        "quality-mode": "default",
      }),
      redirect: "manual",
    });
    expect(filed.status).toBe(303);
    const taskId = decodeURIComponent((filed.headers.get("location") ?? "").split("/").at(-1) ?? "");
    expect(store.refFor("built-in", taskId).qualityMode).toBe("default");
    expect(store.getScope(taskId)?.qualityMode).toBe("default");

    const taskPage = await (await fetch(`${base}/t/${encodeURIComponent(taskId)}`, { headers: { cookie } })).text();
    expect(radioChecked(taskPage, "quality-mode", "default")).toBe(true);
  });
});
