/** OpenRouter usage as plan limits: both answers parsed, a refused /credits leaves the key's limit and says a
 * management key is needed, a key with no limit clears the old key-limit window, garbage reads as nothing, and each key
 * goes only to openrouter.ai — the management key only to /credits — in its Authorization header, with redirects
 * refused. */
import { expect, test } from "vitest";
import { OPENROUTER_CREDITS_URL, OPENROUTER_KEY_URL, readOpenRouterUsage } from "./openrouter-usage.js";

const KEY = "sk-or-v1-0123456789abcdef0123456789abcdef";
const MANAGEMENT = "sk-or-v1-manage00000000000000000000000000";
type Call = { url: string; init: RequestInit | undefined };

/** A fetcher answering each URL from `answers` (status and body), recording every call. */
function fake(answers: Record<string, { status: number; body: string } | Error>): { fetcher: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    const answer = answers[url];
    if (answer === undefined) return new Response("not found", { status: 404 });
    if (answer instanceof Error) throw answer;
    return new Response(answer.body, { status: answer.status });
  }) as typeof fetch;
  return { fetcher, calls };
}

const keyBody = (data: Record<string, unknown>) => ({ status: 200, body: JSON.stringify({ data }) });
const refused = { status: 403, body: JSON.stringify({ error: { message: "Only management keys can fetch credits" } }) };
const read = (fetcher: typeof fetch, managementKey: string | null = null) => readOpenRouterUsage({ key: KEY, managementKey }, fetcher);

test("both answers parse into credits and key-limit windows, as a partial reading that never claims a limit is reached", async () => {
  const { fetcher } = fake({
    [OPENROUTER_KEY_URL]: keyBody({ label: "sk-or-v1-012...def", limit: 20, usage: 5, limit_remaining: 15, limit_reset: null }),
    [OPENROUTER_CREDITS_URL]: keyBody({ total_credits: 50, total_usage: 12.5 }),
  });
  expect(await read(fetcher)).toEqual({ creditsNeedManagementKey: false, creditsFrom: "key", reading: { provider: "openrouter", plan: null, partial: true, windows: [
    { window: "credits", usedPercent: 25, windowMinutes: null, resetsAt: null, reached: false },
    { window: "key_limit", usedPercent: 25, windowMinutes: null, resetsAt: null, reached: false },
  ] } });
  // A key whose limit resets daily counts this period's use (limit - remaining), not its lifetime usage.
  const daily = fake({ [OPENROUTER_KEY_URL]: keyBody({ limit: 10, usage: 400, limit_remaining: 9, limit_reset: "daily" }) });
  expect((await read(daily.fetcher)).reading?.windows).toEqual([{ window: "key_limit", usedPercent: 10, windowMinutes: 1440, resetsAt: null, reached: false }]);
});

test("a refused /credits with no management key leaves only the key's limit, clears credits and says a management key is needed", async () => {
  const { fetcher } = fake({ [OPENROUTER_KEY_URL]: keyBody({ limit: 4, usage: 3 }), [OPENROUTER_CREDITS_URL]: refused });
  expect(await read(fetcher)).toEqual({ creditsNeedManagementKey: true, creditsFrom: null, reading: { provider: "openrouter", plan: null, partial: true, cleared: ["credits"],
    windows: [{ window: "key_limit", usedPercent: 75, windowMinutes: null, resetsAt: null, reached: false }] } });
  // 401 is a refusal too; a failed /credits (500, offline) says nothing either way.
  expect((await read(fake({ [OPENROUTER_CREDITS_URL]: { status: 401, body: "{}" } }).fetcher)).creditsNeedManagementKey).toBe(true);
  expect((await read(fake({ [OPENROUTER_CREDITS_URL]: { status: 500, body: "{}" } }).fetcher)).creditsNeedManagementKey).toBeNull();
  expect((await read(fake({ [OPENROUTER_CREDITS_URL]: new Error("offline") }).fetcher)).creditsNeedManagementKey).toBeNull();
  // A refused management key isn't "you have none": no hint.
  expect((await read(fake({ [OPENROUTER_CREDITS_URL]: refused }).fetcher, MANAGEMENT)).creditsNeedManagementKey).toBe(false);
  // Either refusal clears the Credits window (the key that read it can't any more); a failure or timeout clears nothing.
  expect((await read(fake({ [OPENROUTER_CREDITS_URL]: refused }).fetcher, MANAGEMENT)).reading?.cleared).toEqual(["credits"]);
  expect((await read(fake({ [OPENROUTER_CREDITS_URL]: { status: 500, body: "{}" } }).fetcher)).reading).toBeNull();
  expect((await readOpenRouterUsage({ key: KEY }, fake({ [OPENROUTER_CREDITS_URL]: keyBody({ total_credits: 1, total_usage: 0 }) }).fetcher, 20)).creditsFrom).toBe("key");
});

test("the management key goes only to /credits and the inference key only to /key; with no management key /credits gets the inference key", async () => {
  const answers = { [OPENROUTER_KEY_URL]: keyBody({ limit: 10, usage: 1 }), [OPENROUTER_CREDITS_URL]: keyBody({ total_credits: 40, total_usage: 10 }) };
  const both = fake(answers);
  const usage = await read(both.fetcher, `  ${MANAGEMENT}\n`);
  expect(usage.reading?.windows.map(one => one.window)).toEqual(["credits", "key_limit"]);
  const authOf = (calls: Call[], url: string) => calls.filter(one => one.url === url).map(one => one.init?.headers);
  expect(authOf(both.calls, OPENROUTER_CREDITS_URL)).toEqual([{ authorization: `Bearer ${MANAGEMENT}` }]);
  expect(authOf(both.calls, OPENROUTER_KEY_URL)).toEqual([{ authorization: `Bearer ${KEY}` }]);
  const inferenceOnly = fake(answers);
  await read(inferenceOnly.fetcher);
  expect(authOf(inferenceOnly.calls, OPENROUTER_CREDITS_URL)).toEqual([{ authorization: `Bearer ${KEY}` }]);
  expect(usage.creditsFrom).toBe("management");
  // A management key alone reads credits and never asks /key; with no inference key, key_limit clears.
  const managementOnly = fake(answers);
  const alone = await readOpenRouterUsage({ key: null, managementKey: MANAGEMENT }, managementOnly.fetcher);
  expect(alone.reading?.windows.map(one => one.window)).toEqual(["credits"]);
  expect(alone.reading?.cleared).toEqual(["key_limit"]);
  expect(managementOnly.calls.map(one => one.url)).toEqual([OPENROUTER_CREDITS_URL]);
});

test("a /key answer of 200 with no limit clears key_limit, even with nothing else read; a failed or malformed /key clears nothing", async () => {
  for (const data of [{ limit: null, usage: 3 }, { usage: 3 }]) {
    const uncapped = fake({ [OPENROUTER_KEY_URL]: keyBody(data), [OPENROUTER_CREDITS_URL]: refused });
    expect((await read(uncapped.fetcher)).reading).toEqual({ provider: "openrouter", plan: null, partial: true, windows: [], cleared: ["credits", "key_limit"] });
  }
  const withCredits = fake({ [OPENROUTER_KEY_URL]: keyBody({ limit: null, usage: 3 }), [OPENROUTER_CREDITS_URL]: keyBody({ total_credits: 10, total_usage: 5 }) });
  expect((await read(withCredits.fetcher)).reading).toEqual({ provider: "openrouter", plan: null, partial: true, cleared: ["key_limit"],
    windows: [{ window: "credits", usedPercent: 50, windowMinutes: null, resetsAt: null, reached: false }] });
  const notCleared: Record<string, { status: number; body: string } | Error>[] = [
    { [OPENROUTER_KEY_URL]: { status: 500, body: JSON.stringify({ data: { limit: null } }) } },
    { [OPENROUTER_KEY_URL]: { status: 401, body: "{}" } },
    { [OPENROUTER_KEY_URL]: { status: 200, body: "<html>" } },
    { [OPENROUTER_KEY_URL]: { status: 200, body: JSON.stringify({ limit: null }) } },
    { [OPENROUTER_KEY_URL]: { status: 200, body: JSON.stringify({ data: null }) } },
    { [OPENROUTER_KEY_URL]: new Error("offline") },
  ];
  for (const answers of notCleared) expect((await read(fake(answers).fetcher)).reading).toBeNull();
  const kept = fake({ [OPENROUTER_KEY_URL]: { status: 502, body: "{}" }, [OPENROUTER_CREDITS_URL]: keyBody({ total_credits: 10, total_usage: 1 }) });
  expect((await read(kept.fetcher)).reading).not.toHaveProperty("cleared");
});

test("garbage, refusals, failures and impossible figures read as nothing, each window on its own", async () => {
  const cases: Record<string, { status: number; body: string } | Error>[] = [
    { [OPENROUTER_KEY_URL]: { status: 200, body: "<html>" }, [OPENROUTER_CREDITS_URL]: { status: 200, body: "null" } },
    { [OPENROUTER_KEY_URL]: { status: 401, body: "{}" }, [OPENROUTER_CREDITS_URL]: { status: 500, body: "{}" } },
    { [OPENROUTER_KEY_URL]: new Error("offline"), [OPENROUTER_CREDITS_URL]: new Error("offline") },
    { [OPENROUTER_KEY_URL]: keyBody({ limit: 10, usage: -1 }), [OPENROUTER_CREDITS_URL]: keyBody({ total_credits: 0, total_usage: 0 }) },
    { [OPENROUTER_KEY_URL]: keyBody({ limit: "10", usage: 1 }), [OPENROUTER_CREDITS_URL]: { status: 200, body: '{"data":{"total_credits":1e999,"total_usage":1}}' } },
    { [OPENROUTER_KEY_URL]: { status: 200, body: JSON.stringify({ data: { limit: 10, usage: 1, pad: "x".repeat(70_000) } }) } },
  ];
  for (const answers of cases) expect((await read(fake(answers).fetcher)).reading).toBeNull();
  // A refused /key (a revoked key) clears nothing by itself: the key is still saved.
  expect((await read(fake({ [OPENROUTER_KEY_URL]: { status: 401, body: "{}" } }).fetcher)).reading).toBeNull();
  // A good /credits beside a bad /key keeps the good window.
  const mixed = fake({ [OPENROUTER_KEY_URL]: keyBody({ limit: Number.NaN, usage: 1 }), [OPENROUTER_CREDITS_URL]: keyBody({ total_credits: 10, total_usage: 15 }) });
  expect((await read(mixed.fetcher)).reading?.windows).toEqual([{ window: "credits", usedPercent: 100, windowMinutes: null, resetsAt: null, reached: false }]);
});

test("each key goes only to openrouter.ai, only in the Authorization header, with redirects refused and a deadline", async () => {
  const { fetcher, calls } = fake({ [OPENROUTER_KEY_URL]: keyBody({ limit: 1, usage: 0 }), [OPENROUTER_CREDITS_URL]: keyBody({ total_credits: 1, total_usage: 0 }) });
  await readOpenRouterUsage({ key: `  ${KEY}\n`, managementKey: MANAGEMENT }, fetcher);
  expect(calls.map(one => one.url).sort()).toEqual([OPENROUTER_CREDITS_URL, OPENROUTER_KEY_URL]);
  for (const call of calls) {
    const url = new URL(call.url);
    expect([url.protocol, url.host, url.search, url.username, url.password]).toEqual(["https:", "openrouter.ai", "", "", ""]);
    expect(call.url).not.toContain(KEY);
    expect(call.url).not.toContain(MANAGEMENT);
    expect(call.init?.redirect).toBe("error");
    expect(call.init?.signal).toBeInstanceOf(AbortSignal);
    expect(Object.keys(call.init?.headers ?? {})).toEqual(["authorization"]);
    expect(call.init?.body).toBeUndefined();
  }
  // No key, no request: both windows clear (a removed key's tiles go) and the hint stands.
  const none = fake({});
  expect(await readOpenRouterUsage({ key: "   ", managementKey: null }, none.fetcher)).toEqual({ creditsNeedManagementKey: null, creditsFrom: null,
    reading: { provider: "openrouter", plan: null, partial: true, windows: [], cleared: ["credits", "key_limit"] } });
  expect(none.calls).toEqual([]);
});
