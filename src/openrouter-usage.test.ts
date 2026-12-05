/** OpenRouter usage as plan limits: both answers parsed, a refused /credits leaves the key's limit, garbage reads as
 * nothing, and the key goes only to openrouter.ai, in its Authorization header, with redirects refused. */
import { expect, test } from "vitest";
import { OPENROUTER_CREDITS_URL, OPENROUTER_KEY_URL, readOpenRouterUsage } from "./openrouter-usage.js";

const KEY = "sk-or-v1-0123456789abcdef0123456789abcdef";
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

test("both answers parse into credits and key-limit windows, as a partial reading that never claims a limit is reached", async () => {
  const { fetcher } = fake({
    [OPENROUTER_KEY_URL]: keyBody({ label: "sk-or-v1-012...def", limit: 20, usage: 5, limit_remaining: 15, limit_reset: null }),
    [OPENROUTER_CREDITS_URL]: keyBody({ total_credits: 50, total_usage: 12.5 }),
  });
  expect(await readOpenRouterUsage(KEY, fetcher)).toEqual({ provider: "openrouter", plan: null, partial: true, windows: [
    { window: "credits", usedPercent: 25, windowMinutes: null, resetsAt: null, reached: false },
    { window: "key_limit", usedPercent: 25, windowMinutes: null, resetsAt: null, reached: false },
  ] });
  // A key whose limit resets daily counts this period's use (limit - remaining), not its lifetime usage.
  const daily = fake({ [OPENROUTER_KEY_URL]: keyBody({ limit: 10, usage: 400, limit_remaining: 9, limit_reset: "daily" }) });
  expect((await readOpenRouterUsage(KEY, daily.fetcher))?.windows).toEqual([{ window: "key_limit", usedPercent: 10, windowMinutes: 1440, resetsAt: null, reached: false }]);
});

test("a refused /credits (it may need a management key) leaves only the key's limit; a key without a limit has none", async () => {
  const { fetcher } = fake({
    [OPENROUTER_KEY_URL]: keyBody({ limit: 4, usage: 3 }),
    [OPENROUTER_CREDITS_URL]: { status: 403, body: JSON.stringify({ error: { message: "Only management keys can fetch credits" } }) },
  });
  expect((await readOpenRouterUsage(KEY, fetcher))?.windows).toEqual([{ window: "key_limit", usedPercent: 75, windowMinutes: null, resetsAt: null, reached: false }]);
  const unlimited = fake({ [OPENROUTER_KEY_URL]: keyBody({ limit: null, usage: 3 }), [OPENROUTER_CREDITS_URL]: { status: 403, body: "{}" } });
  expect(await readOpenRouterUsage(KEY, unlimited.fetcher)).toBeNull();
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
  for (const answers of cases) expect(await readOpenRouterUsage(KEY, fake(answers).fetcher)).toBeNull();
  // A good /credits beside a bad /key keeps the good window.
  const mixed = fake({ [OPENROUTER_KEY_URL]: keyBody({ limit: Number.NaN, usage: 1 }), [OPENROUTER_CREDITS_URL]: keyBody({ total_credits: 10, total_usage: 15 }) });
  expect((await readOpenRouterUsage(KEY, mixed.fetcher))?.windows).toEqual([{ window: "credits", usedPercent: 100, windowMinutes: null, resetsAt: null, reached: false }]);
});

test("the key goes only to openrouter.ai, only in the Authorization header, with redirects refused and a deadline", async () => {
  const { fetcher, calls } = fake({ [OPENROUTER_KEY_URL]: keyBody({ limit: 1, usage: 0 }), [OPENROUTER_CREDITS_URL]: keyBody({ total_credits: 1, total_usage: 0 }) });
  await readOpenRouterUsage(`  ${KEY}\n`, fetcher);
  expect(calls.map(one => one.url).sort()).toEqual([OPENROUTER_CREDITS_URL, OPENROUTER_KEY_URL]);
  for (const call of calls) {
    const url = new URL(call.url);
    expect([url.protocol, url.host, url.search, url.username, url.password]).toEqual(["https:", "openrouter.ai", "", "", ""]);
    expect(call.url).not.toContain(KEY);
    expect(call.init?.redirect).toBe("error");
    expect(call.init?.signal).toBeInstanceOf(AbortSignal);
    expect(call.init?.headers).toEqual({ authorization: `Bearer ${KEY}` });
    expect(call.init?.body).toBeUndefined();
  }
  // No key, no request.
  const none = fake({});
  expect(await readOpenRouterUsage("   ", none.fetcher)).toBeNull();
  expect(none.calls).toEqual([]);
});
