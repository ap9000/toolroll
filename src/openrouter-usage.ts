/**
 * OpenRouter usage as plan limits: how much of the account's prepaid credits and of this key's own spending limit is
 * used, read from OpenRouter's own answers (GET /api/v1/key and GET /api/v1/credits). Both reads spend nothing.
 *
 * - `credits`: total_usage / total_credits from /credits. That route may need a management key; a refusal there is
 *   "not available", never an error.
 * - `key_limit`: what this key has used of its own limit, from /key, only when the key has one. With a periodic reset
 *   (limit_reset) the period's remaining amount is used, else the key's total usage.
 *
 * The key goes only to openrouter.ai, in the Authorization header, with redirects refused (keys.ts verifyProviderKey's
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

/** One authenticated GET's `data` object, or null for any refusal, failure, timeout or malformed body. */
async function dataOf(url: string, key: string, fetcher: typeof fetch, timeoutMs: number): Promise<Record<string, unknown> | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetcher(url, { headers: { authorization: `Bearer ${key}` }, redirect: "error", signal: controller.signal });
    if (response.status !== 200) return null;
    const text = await response.text();
    if (Buffer.byteLength(text) > MAX_BODY_BYTES) return null;
    return record(record(JSON.parse(text))?.["data"]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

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

/** OpenRouter's credits and key-limit windows as a partial reading (a window it can't read keeps its last reading),
 * or null when neither could be read. */
export async function readOpenRouterUsage(key: string, fetcher: typeof fetch = fetch, timeoutMs = 10_000): Promise<LimitReading | null> {
  const trimmed = key.trim();
  if (trimmed === "") return null;
  const [keyData, creditData] = await Promise.all([
    dataOf(OPENROUTER_KEY_URL, trimmed, fetcher, timeoutMs),
    dataOf(OPENROUTER_CREDITS_URL, trimmed, fetcher, timeoutMs),
  ]);
  const windows = [creditsWindowOf(creditData), keyLimitWindowOf(keyData)].filter((one): one is LimitWindow => one !== null);
  // No `billing`: a usage read says nothing about how any run was billed (provider_account stays as the runs set it).
  return windows.length === 0 ? null : { provider: "openrouter", plan: null, windows, partial: true };
}
