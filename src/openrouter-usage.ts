/**
 * OpenRouter usage as plan limits: how much of the account's prepaid credits and of this key's own spending limit is
 * used, read from OpenRouter's own answers (GET /api/v1/key and GET /api/v1/credits). Both reads spend nothing.
 *
 * - `credits`: total_usage / total_credits from /credits. Only a management key may read it (openrouter-key.ts keeps an
 *   optional one); a refusal there is "not available", never an error, and Settings says a management key is needed.
 * - `key_limit`: what this key has used of its own limit, from /key, only when the key has one. With a periodic reset
 *   (limit_reset) the period's remaining amount is used, else the key's total usage.
 *
 * Each key goes only to openrouter.ai, in the Authorization header, with redirects refused (keys.ts verifyProviderKey's
 * rule); it is never logged, kept or put in a URL. A malformed, negative or non-finite figure drops its window only.
 * `reached` stays false: these windows show what's left, and nothing routes or pauses on them (a spent key is the
 * provider's own refusal, which the run already reports).
 */
import { record, type LimitReading, type LimitWindow } from "./provider-limits.js";

export const OPENROUTER_KEY_URL = "https://openrouter.ai/api/v1/key";
export const OPENROUTER_CREDITS_URL = "https://openrouter.ai/api/v1/credits";
/** An answer bigger than this is not OpenRouter's small JSON and is dropped. */
const MAX_BODY_BYTES = 64 * 1024;
const RESET_MINUTES: Record<string, number> = { daily: 1_440, weekly: 10_080 };

const amount = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
const percent = (used: number, of: number) => Math.max(0, Math.min(100, Math.round((used / of) * 1000) / 10));

/** One authenticated GET's answer: its `data` object (HTTP 200 with a parsed `data` object), refused (401 or 403), or
 * failed (anything else: another status, a failure, a timeout or a malformed body). */
type Answer = { kind: "data"; data: Record<string, unknown> } | { kind: "refused" } | { kind: "failed" };
async function dataOf(url: string, key: string, fetcher: typeof fetch, timeoutMs: number): Promise<Answer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetcher(url, { headers: { authorization: `Bearer ${key}` }, redirect: "error", signal: controller.signal });
    if (response.status === 401 || response.status === 403) return { kind: "refused" };
    if (response.status !== 200) return { kind: "failed" };
    const text = await response.text();
    if (Buffer.byteLength(text) > MAX_BODY_BYTES) return { kind: "failed" };
    const data = record(record(JSON.parse(text))?.["data"]);
    return data === null ? { kind: "failed" } : { kind: "data", data };
  } catch {
    return { kind: "failed" };
  } finally {
    clearTimeout(timer);
  }
}
const dataIn = (answer: Answer): Record<string, unknown> | null => answer.kind === "data" ? answer.data : null;

/** The account's credits window from /credits' `data`, or null. */
export function creditsWindowOf(data: Record<string, unknown> | null): LimitWindow | null {
  const total = amount(data?.["total_credits"]), used = amount(data?.["total_usage"]);
  if (total === null || used === null || total <= 0) return null;
  return { window: "credits", usedPercent: percent(used, total), windowMinutes: null, resetsAt: null, reached: false };
}

/** This key's limit window from /key's `data`, or null when the key has no limit or the figures don't hold. */
export function keyLimitWindowOf(data: Record<string, unknown> | null): LimitWindow | null {
  if (data === null || data["limit"] === null || data["limit"] === undefined) return null;
  const limit = amount(data["limit"]);
  if (limit === null || limit <= 0) return null;
  const reset = typeof data["limit_reset"] === "string" ? data["limit_reset"] : null;
  const remaining = amount(data["limit_remaining"]);
  const used = reset !== null && remaining !== null ? Math.max(0, limit - remaining) : amount(data["usage"]);
  if (used === null) return null;
  return { window: "key_limit", usedPercent: percent(used, limit), windowMinutes: reset !== null && Object.hasOwn(RESET_MINUTES, reset) ? RESET_MINUTES[reset]! : null, resetsAt: null, reached: false };
}

/** What one usage read found. `reading` is a partial reading (a window it can't read keeps its last reading), or null
 * when nothing could be read and nothing was cleared. `creditsNeedManagementKey`: true when /credits refused the
 * inference key and no management key was given (Settings says so in one line), false when that isn't the case, null
 * when /credits couldn't be asked or failed (the last answer stands). `creditsFrom`: which key read the credits window
 * (refreshSubscriptions keeps it, so removing that key clears the window without waiting), null when none did. */
export type OpenRouterUsage = { reading: LimitReading | null; creditsNeedManagementKey: boolean | null; creditsFrom?: "management" | "key" | null };

/**
 * OpenRouter's credits and key-limit windows. /key is asked with the inference key; /credits with the management key
 * when there is one (only a management key may read credits), else the inference key (which works when it is itself a
 * management key). A /key answer of HTTP 200 whose `limit` is null or absent clears `key_limit`: the key has no limit
 * now, so an earlier key's limit must not stay on show. A window whose credential is gone clears too: no inference key
 * clears `key_limit`, and no key that may ask /credits, or a refusal there (401/403), clears `credits`. With no key at
 * all both clear and nothing is asked. A failed, timed-out or malformed answer clears nothing.
 */
export async function readOpenRouterUsage(
  keys: { key: string | null; managementKey?: string | null },
  fetcher: typeof fetch = fetch,
  timeoutMs = 10_000,
): Promise<OpenRouterUsage> {
  const key = keys.key?.trim() || null, management = keys.managementKey?.trim() || null;
  const creditsKey = management ?? key;
  const [keyAnswer, creditAnswer] = await Promise.all([
    key === null ? Promise.resolve<Answer>({ kind: "failed" }) : dataOf(OPENROUTER_KEY_URL, key, fetcher, timeoutMs),
    creditsKey === null ? Promise.resolve<Answer>({ kind: "failed" }) : dataOf(OPENROUTER_CREDITS_URL, creditsKey, fetcher, timeoutMs),
  ]);
  const keyData = dataIn(keyAnswer);
  const windows = [creditsWindowOf(dataIn(creditAnswer)), keyLimitWindowOf(keyData)].filter((one): one is LimitWindow => one !== null);
  const uncapped = keyData !== null && (keyData["limit"] === null || keyData["limit"] === undefined);
  const cleared = [
    ...(creditsKey === null || creditAnswer.kind === "refused" ? ["credits"] : []),
    ...(key === null || uncapped ? ["key_limit"] : []),
  ];
  const creditsNeedManagementKey = creditsKey === null ? null
    : creditAnswer.kind === "refused" ? management === null
    : creditAnswer.kind === "data" ? false : null;
  // No `billing`: a usage read says nothing about how any run was billed (provider_account stays as the runs set it).
  const reading: LimitReading | null = windows.length === 0 && cleared.length === 0 ? null
    : { provider: "openrouter", plan: null, windows, partial: true, ...(cleared.length > 0 ? { cleared } : {}) };
  const creditsFrom = creditAnswer.kind === "data" && creditsWindowOf(creditAnswer.data) !== null ? (management !== null ? "management" : "key") : null;
  return { reading, creditsNeedManagementKey, creditsFrom };
}
