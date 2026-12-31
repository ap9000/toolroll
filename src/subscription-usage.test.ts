import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { capabilitiesOf } from "./lead-capabilities.js";
import { headroomFrom, recommendRoute } from "./phase-routing.js";
import { saveProviderKey } from "./keys.js";
import { forgetOpenRouterKey, forgetOpenRouterManagementKey, saveOpenRouterManagementKey } from "./openrouter-key.js";
import { OPENROUTER_CREDITS_URL, OPENROUTER_KEY_URL } from "./openrouter-usage.js";
import { openStore, providerLimitSamples } from "./store.js";
import { openRouterCreditsNeedManagementKey, readGeminiSubscription, readSavedOpenRouterUsage, readStoredGeminiStatus, refreshSubscriptions, savedOpenRouterKeys } from "./subscription-usage.js";
import { limitsView, spendLineOf, usageChipOf } from "./settings-data.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function makeFakeAgy(usagePayload: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "so-sub-usage-"));
  dirs.push(dir);
  const bin = join(dir, "agy");
  writeFileSync(
    bin,
    `#!/bin/sh
if [ "$1" = "models" ]; then
  echo "gemini-4-neon  Gemini 4 Neon"
  exit 0
fi
if [ "$1" = "usage" ] && [ "$2" = "--json" ]; then
  printf '%s\\n' '${JSON.stringify(usagePayload)}'
  exit 0
fi
exit 1
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

describe("subscription-usage headroom attribution", () => {
  test("agy usage --json readings record as provider 'antigravity' and are visible to headroom routing and lead capabilities", async () => {
    const now = new Date("2026-12-04T12:00:00.000Z");
    const reset = "2026-12-04T17:00:00.000Z";
    const agy = makeFakeAgy({
      status: "SUCCESS",
      num_turns: 0,
      command: {
        name: "usage",
        data: {
          groups: [
            { name: "Gemini Models", buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 0.1, reset_time: reset }, { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.75, reset_time: reset }] },
            { name: "Partner", buckets: [{ id: "3p-5h", window: "5h", remaining_fraction: 0, reset_time: reset }] },
          ],
        },
      },
    });

    const reading = await readGeminiSubscription({ command: agy, now });
    const unavailable = makeFakeAgy({});
    writeFileSync(unavailable, '#!/bin/sh\n[ "$1 $2" = "login --status" ] || exit 1\necho "Signed in as account@example.invalid"\n');
    const login = await readGeminiSubscription({ command: unavailable, now });
    expect(login).toMatchObject({ connected: true, modelCount: 0, limits: null });
    expect(JSON.stringify(login)).not.toContain("account@example.invalid");
    expect(reading.connected).toBe(true);
    expect(reading.provider).toBe("antigravity");
    expect(reading.limits?.provider).toBe("antigravity");

    const store = openStore(":memory:");
    try {
      await refreshSubscriptions(store, null, {
        skipCodex: true,
        forceClaude: false,
        forceGemini: true,
        now,
        readers: { gemini: async () => reading },
      });
      const unexpected = (): never => { throw new Error("Gemini discovery must not consult other accounts"); };
      const single = await refreshSubscriptions(store, null, {
        geminiOnly: true, forceGemini: true, forceClaude: true, now,
        readers: { gemini: async () => reading, claude: unexpected, codex: unexpected, openrouter: unexpected, openrouterKeys: unexpected },
      });
      expect(single).toMatchObject({ gemini: reading, claude: null, codex: null, openrouter: null });
      // Stored under "antigravity", never "gemini".
      expect(store.providerLimits().filter(one => one.provider === "antigravity").length).toBe(3);
      expect(store.providerLimits().filter(one => one.provider === "gemini")).toEqual([]);

      // headroomFrom sees antigravity's 5h/weekly windows, and its partner bucket apart (only non-Gemini models count it).
      const rooms = headroomFrom(store.providerLimits(), now);
      expect(rooms).toEqual([{ provider: "antigravity", fiveHour: 90, weekly: 25, partner: { fiveHour: 100, weekly: null } }]);

      // withHeadroom (via recommendRoute) sees antigravity is past 80% 5h and moves to an alternate with room.
      const route = recommendRoute({
        qualityMode: "default",
        evidence: [],
        publication: "none",
        overrides: [],
        size: { size: "medium", risky: false, source: "heuristic", reason: "" },
        candidates: {
          plan: { routine: { provider: "claude", model: "claude-opus-4-6", source: "installation" }, strong: null },
          build: {
            routine: { provider: "antigravity", model: "gemini-4-neon", source: "installation" },
            strong: null,
            alternates: { routine: [{ provider: "claude", model: "claude-sonnet-4-6", source: "installation" }] },
          },
          repair: { routine: null, strong: null },
          review: { routine: { provider: "codex", model: "gpt-5.4", source: "installation" }, strong: null },
        },
        headroom: [...rooms, { provider: "claude", fiveHour: 10, weekly: 10 }],
      });
      expect(route.legs.find(one => one.phase === "build")?.provider).toBe("claude");

      // Gemini CLI readings recorded under "gemini" stay "gemini".
      store.recordProviderLimits({ provider: "gemini", plan: null, windows: [{ window: "five_hour", usedPercent: 20, windowMinutes: 300, resetsAt: reset, reached: false }] }, now);
      expect(headroomFrom(store.providerLimits(), now)).toEqual(
        expect.arrayContaining([
          { provider: "gemini", fiveHour: 20, weekly: null },
          { provider: "antigravity", fiveHour: 90, weekly: 25, partner: { fiveHour: 100, weekly: null } },
        ]),
      );

      // lead-capabilities ignores partner window exhaustion, and sees an exhausted antigravity window as Out of plan budget.
      const repo = "/repo-cap";
      store.setPhaseConfig("installation", "plan", "claude", "claude-opus-4-6", "alex", now);
      store.setPhaseConfig("installation", "build", "antigravity", "gemini-4-neon", "alex", now);
      store.setPhaseConfig("installation", "review", "codex", "gpt-5.4", "alex", now);
      const beforeExhaust = capabilitiesOf(store, { repos: [repo], admitted: [repo], actor: "alex", integrations: [], authMode: () => "subscription", now });
      expect(beforeExhaust.projects[0]?.agents.find(one => one.provider === "antigravity")?.state).not.toBe("Out of plan budget");
      store.recordProviderLimits({ provider: "antigravity", plan: null, partial: true, windows: [{ window: "five_hour", usedPercent: 100, windowMinutes: 300, resetsAt: reset, reached: true }] }, now);
      const caps = capabilitiesOf(store, { repos: [repo], admitted: [repo], actor: "alex", integrations: [], authMode: () => "subscription", now });
      const agyAgent = caps.projects[0]?.agents.find(one => one.provider === "antigravity");
      expect(agyAgent).toMatchObject({ state: "Out of plan budget", ok: false });
    } finally {
      store.close();
    }
  });
});

describe("subscription-usage OpenRouter credits", () => {
  test("OpenRouter's reading lands in providerLimits and the limits tiles, never in plan headroom, and re-reads only when stale", async () => {
    const now = new Date("2026-12-05T12:00:00.000Z");
    const store = openStore(":memory:");
    try {
      let reads = 0;
      const openrouter = async () => {
        reads += 1;
        return { creditsNeedManagementKey: false, reading: { provider: "openrouter" as const, plan: null, partial: true, windows: [
          { window: "credits", usedPercent: 25, windowMinutes: null, resetsAt: null, reached: false },
          { window: "key_limit", usedPercent: 60, windowMinutes: 1440, resetsAt: null, reached: false },
        ] } };
      };
      const openrouterKeys = () => ({ key: true, managementKey: true });
      const result = await refreshSubscriptions(store, null, { skipCodex: true, now, readers: { openrouter, openrouterKeys } });
      expect(result.openrouter?.windows.map(one => one.window)).toEqual(["credits", "key_limit"]);
      expect(store.providerLimits().filter(one => one.provider === "openrouter").map(one => [one.window, one.usedPercent, one.reached])).toEqual([["key_limit", 60, false], ["credits", 25, false]]);
      const tiles = limitsView(store.providerLimits(), [], { project: repo => repo, subagent: id => String(id) }, now)?.tiles ?? [];
      expect(tiles.filter(one => one.key.startsWith("openrouter:")).map(one => [one.name, one.window, one.value, one.detail])).toEqual([
        ["OpenRouter", "Key limit", "60", "Resets later"], ["OpenRouter", "Credits", "25", "Prepaid"]]);
      // API money, not a plan: no headroom room, no plan percent, no usage chip.
      // (an all-null room is no room: withHeadroom's roomOf skips it, exactly as an absent one)
      expect(headroomFrom(store.providerLimits(), now)).toEqual([{ provider: "openrouter", fiveHour: null, weekly: null }]);
      expect(spendLineOf([], store.providerLimits(), now).planPercent).toBeNull();
      expect(usageChipOf(store.providerLimits(), now)).toBeNull();
      // A fresh reading isn't read again; a stale one is; a demand that went away starts nothing.
      await refreshSubscriptions(store, null, { skipCodex: true, now: new Date(now.getTime() + 60_000), readers: { openrouter, openrouterKeys } });
      expect(reads).toBe(1);
      await refreshSubscriptions(store, null, { skipCodex: true, now: new Date(now.getTime() + 16 * 60_000), readers: { openrouter, openrouterKeys }, stillWanted: () => false });
      expect(reads).toBe(1);
      await refreshSubscriptions(store, null, { skipCodex: true, now: new Date(now.getTime() + 16 * 60_000), readers: { openrouter, openrouterKeys } });
      expect(reads).toBe(2);
    } finally {
      store.close();
    }
  });
});

describe("subscription-usage OpenRouter keys: an uncapped key clears the old limit, credits read with the management key", () => {
  const KEY = "sk-or-v1-inference-0000000000000000000000";
  const MANAGEMENT = "sk-or-v1-management-111111111111111111111";
  type Call = { url: string; auth: string };
  /** OpenRouter as it answers: /credits only for the management key; /key with `limit` as given. */
  function openRouter(limit: () => number | null): { fetcher: typeof fetch; calls: Call[] } {
    const calls: Call[] = [];
    const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input), auth = String((init?.headers as Record<string, string> | undefined)?.["authorization"]);
      calls.push({ url, auth });
      if (url === OPENROUTER_CREDITS_URL) return auth === `Bearer ${MANAGEMENT}` ? Response.json({ data: { total_credits: 40, total_usage: 10 } }) : new Response("{}", { status: 403 });
      if (url === OPENROUTER_KEY_URL) return Response.json({ data: { limit: limit(), usage: 6, limit_remaining: null, limit_reset: null } });
      return new Response("", { status: 404 });
    }) as typeof fetch;
    return { fetcher, calls };
  }

  test("capped, then uncapped: the Key limit tile goes; the credits hint is kept beside Gemini until a management key reads credits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "so-or-refresh-"));
    dirs.push(dir);
    const home = join(dir, "home"), databaseFile = join(dir, "orders.db");
    expect(saveProviderKey("openrouter", KEY, home)).toEqual({ ok: true });
    let limit: number | null = 10;
    const { fetcher, calls } = openRouter(() => limit);
    const readers = {
      openrouter: () => readSavedOpenRouterUsage({ home, env: {}, fetcher }),
      openrouterKeys: () => savedOpenRouterKeys({ home, env: {} }),
      gemini: async (at: Date) => ({ connected: true, provider: "antigravity" as const, topModel: "Gemini 4 Neon", modelCount: 1, observedAt: at.toISOString(), note: null }),
    };
    const T0 = Date.parse("2026-12-05T12:00:00.000Z"), at = (minutes: number) => new Date(T0 + minutes * 60_000);
    const tiles = (store: ReturnType<typeof openStore>, now: Date) => (limitsView(store.providerLimits(), [], { project: repo => repo, subagent: id => String(id) }, now)?.tiles ?? [])
      .filter(one => one.key.startsWith("openrouter:")).map(one => one.window);
    const store = openStore(":memory:");
    try {
      await refreshSubscriptions(store, databaseFile, { skipCodex: true, now: at(0), readers });
      expect(tiles(store, at(0))).toEqual(["Key limit"]);
      expect(openRouterCreditsNeedManagementKey(databaseFile)).toBe(true);
      // The hint shares subscription-status.json with Gemini; neither write loses the other.
      expect(readStoredGeminiStatus(databaseFile)?.topModel).toBe("Gemini 4 Neon");

      // The key is replaced by one without a limit: OpenRouter answers 200 with limit null, and the old limit goes.
      limit = null;
      await refreshSubscriptions(store, databaseFile, { skipCodex: true, now: at(16), readers });
      expect(tiles(store, at(16))).toEqual([]);
      expect(providerLimitSamples(store, "openrouter", "key_limit", at(-1)).map(one => one.usedPercent)).toEqual([60]);
      expect(openRouterCreditsNeedManagementKey(databaseFile)).toBe(true);

      // A management key is saved: credits are read with it, the hint clears, and Gemini status is still there.
      expect(saveOpenRouterManagementKey(MANAGEMENT, home)).toEqual({ ok: true });
      calls.length = 0;
      await refreshSubscriptions(store, databaseFile, { skipCodex: true, now: at(32), readers });
      expect(tiles(store, at(32))).toEqual(["Credits"]);
      expect(store.providerLimits().find(one => one.window === "credits")?.usedPercent).toBe(25);
      expect(openRouterCreditsNeedManagementKey(databaseFile)).toBe(false);
      expect(readStoredGeminiStatus(databaseFile)?.topModel).toBe("Gemini 4 Neon");
      // The management key went only to /credits, the inference key only to /key; neither is in a URL or the status file.
      expect(calls.map(one => [one.url, one.auth]).sort((x, y) => String(x).localeCompare(String(y)))).toEqual([[OPENROUTER_CREDITS_URL, `Bearer ${MANAGEMENT}`], [OPENROUTER_KEY_URL, `Bearer ${KEY}`]]);
      for (const call of calls) expect(call.url).not.toMatch(/sk-or/);
      const status = readFileSync(join(dir, ".toolroll-run", "subscription-status.json"), "utf8");
      expect(status).not.toMatch(/sk-or/);
      expect(statSync(join(dir, ".toolroll-run", "subscription-status.json")).mode & 0o777).toBe(0o600);
    } finally {
      store.close();
    }
  });

  test("removing the keys within 15 minutes: each tile goes on the next refresh, its samples stay, and with no key nothing is fetched", async () => {
    const dir = mkdtempSync(join(tmpdir(), "so-or-remove-"));
    dirs.push(dir);
    const home = join(dir, "home"), databaseFile = join(dir, "orders.db");
    expect(saveProviderKey("openrouter", KEY, home)).toEqual({ ok: true });
    expect(saveOpenRouterManagementKey(MANAGEMENT, home)).toEqual({ ok: true });
    let offline = false;
    const { fetcher: answering, calls } = openRouter(() => 10);
    const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      if (offline) { calls.push({ url: String(input), auth: "offline" }); throw new Error("offline"); }
      return answering(input, init);
    }) as typeof fetch;
    const readers = { openrouter: () => readSavedOpenRouterUsage({ home, env: {}, fetcher }), openrouterKeys: () => savedOpenRouterKeys({ home, env: {} }) };
    const T0 = Date.parse("2026-12-05T12:00:00.000Z"), at = (minutes: number) => new Date(T0 + minutes * 60_000);
    const tiles = (store: ReturnType<typeof openStore>, now: Date) => (limitsView(store.providerLimits(), [], { project: repo => repo, subagent: id => String(id) }, now)?.tiles ?? [])
      .filter(one => one.key.startsWith("openrouter:")).map(one => one.window).sort();
    const store = openStore(":memory:");
    try {
      await refreshSubscriptions(store, databaseFile, { skipCodex: true, now: at(0), readers });
      expect(tiles(store, at(0))).toEqual(["Credits", "Key limit"]);

      // Fresh readings with every key still saved aren't read again.
      calls.length = 0;
      await refreshSubscriptions(store, databaseFile, { skipCodex: true, now: at(1), readers });
      expect(calls).toEqual([]);

      // A failure or timeout clears nothing, even once the reading is stale.
      offline = true;
      await refreshSubscriptions(store, databaseFile, { skipCodex: true, now: at(16), readers });
      expect(calls.length).toBeGreaterThan(0);
      expect(tiles(store, at(16))).toEqual(["Credits", "Key limit"]);
      offline = false;
      await refreshSubscriptions(store, databaseFile, { skipCodex: true, now: at(17), readers });

      // The management key that read credits is removed: the next refresh (2 minutes on, not 15) asks /credits with the
      // inference key, OpenRouter refuses it, and the Credits tile goes. The Key limit tile stays.
      expect(forgetOpenRouterManagementKey(home)).toBe(true);
      calls.length = 0;
      await refreshSubscriptions(store, databaseFile, { skipCodex: true, now: at(19), readers });
      expect(calls.map(one => one.auth).sort()).toEqual([`Bearer ${KEY}`, `Bearer ${KEY}`]);
      expect(tiles(store, at(19))).toEqual(["Key limit"]);
      expect(openRouterCreditsNeedManagementKey(databaseFile)).toBe(true);

      // The inference key is removed too: the next refresh fetches nothing and the Key limit tile goes.
      forgetOpenRouterKey(home);
      calls.length = 0;
      await refreshSubscriptions(store, databaseFile, { skipCodex: true, now: at(21), readers });
      expect(calls).toEqual([]);
      expect(tiles(store, at(21))).toEqual([]);
      expect(store.providerLimits().filter(one => one.provider === "openrouter")).toEqual([]);
      // The history stays for forecasts.
      expect(providerLimitSamples(store, "openrouter", "key_limit", at(-1)).length).toBeGreaterThan(0);
      expect(providerLimitSamples(store, "openrouter", "credits", at(-1)).map(one => one.usedPercent)).toEqual([25, 25]);
    } finally {
      store.close();
    }
  });

  test("an inference key and its management key removed together: both tiles go on the next refresh with no fetch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "so-or-remove-both-"));
    dirs.push(dir);
    const home = join(dir, "home");
    expect(saveProviderKey("openrouter", KEY, home)).toEqual({ ok: true });
    expect(saveOpenRouterManagementKey(MANAGEMENT, home)).toEqual({ ok: true });
    const { fetcher, calls } = openRouter(() => 10);
    // No database file: which key read credits isn't kept, so Credits is backed by any key.
    const readers = { openrouter: () => readSavedOpenRouterUsage({ home, env: {}, fetcher }), openrouterKeys: () => savedOpenRouterKeys({ home, env: {} }) };
    const T0 = Date.parse("2026-12-05T12:00:00.000Z"), at = (minutes: number) => new Date(T0 + minutes * 60_000);
    const store = openStore(":memory:");
    try {
      await refreshSubscriptions(store, null, { skipCodex: true, now: at(0), readers });
      expect(store.providerLimits().filter(one => one.provider === "openrouter").map(one => one.window).sort()).toEqual(["credits", "key_limit"]);
      forgetOpenRouterKey(home);
      expect(forgetOpenRouterManagementKey(home)).toBe(true);
      calls.length = 0;
      await refreshSubscriptions(store, null, { skipCodex: true, now: at(5), readers });
      expect(calls).toEqual([]);
      expect(store.providerLimits().filter(one => one.provider === "openrouter")).toEqual([]);
      expect(providerLimitSamples(store, "openrouter", "credits", at(-1)).map(one => one.usedPercent)).toEqual([25]);
    } finally {
      store.close();
    }
  });

  test("keys by the one rule: stored, then the environment; with no key at all nothing is asked and both windows clear", async () => {
    const dir = mkdtempSync(join(tmpdir(), "so-or-env-"));
    dirs.push(dir);
    const { fetcher, calls } = openRouter(() => 5);
    expect((await readSavedOpenRouterUsage({ home: dir, env: {}, fetcher })).reading).toEqual({ provider: "openrouter", plan: null, partial: true, windows: [], cleared: ["credits", "key_limit"] });
    expect(calls).toEqual([]);
    expect(savedOpenRouterKeys({ home: dir, env: {} })).toEqual({ key: false, managementKey: false });
    expect(savedOpenRouterKeys({ home: dir, env: { OPENROUTER_API_KEY: KEY } })).toEqual({ key: true, managementKey: false });
    const usage = await readSavedOpenRouterUsage({ home: dir, env: { OPENROUTER_API_KEY: KEY, OPENROUTER_MANAGEMENT_KEY: MANAGEMENT }, fetcher });
    expect(usage?.reading?.windows.map(one => one.window)).toEqual(["credits", "key_limit"]);
    expect(usage?.creditsNeedManagementKey).toBe(false);
  });
});
