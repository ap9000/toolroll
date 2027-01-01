import { compareVersions, stableVersion } from "./cli-freshness.js";
import { record, type LimitReading, type LimitWindow } from "./provider-limits.js";
import type { Store } from "./store.js";

/** A statusLine reports percentages, unlike the stream's fractional utilization.
 * Only read known fields. The rest can include paths, transcripts and session identifiers. */
export function claudeStatusLineLimits(payload: unknown, version?: string): LimitReading | null {
  if (typeof payload === "string") {
    if (Buffer.byteLength(payload) > 64_000) return null;
    try { payload = JSON.parse(payload); } catch { return null; }
  }
  const body = record(payload);
  const installed = version ?? body?.["version"];
  const limits = record(body?.["rate_limits"]);
  if (!limits || !stableVersion(installed) || compareVersions(installed, "2.1.80") < 0) return null;
  const windows: LimitWindow[] = [];
  for (const span of ["five_hour", "seven_day"]) {
    for (const family of ["", "_opus", "_sonnet", "_haiku"]) {
      const window = span + family;
      const row = record(limits[window]);
      const used = row?.["used_percentage"], seconds = row?.["resets_at"];
      if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || used > 100 ||
          typeof seconds !== "number" || !Number.isSafeInteger(seconds) || seconds < 1_000_000_000 || seconds > 10_000_000_000) continue;
      windows.push({ window, usedPercent: Math.round(used * 10) / 10, windowMinutes: span === "five_hour" ? 300 : 10_080,
        resetsAt: new Date(seconds * 1000).toISOString(), reached: false });
    }
  }
  return windows.length ? { provider: "claude", plan: null, billing: "subscription", partial: true, windows } : null;
}

/** Return a display snapshot only. A passive observation must never become
 * evidence of exhaustion or recovery in the provider and fallback tables. */
export function captureClaudeStatusLine(store: Store, payload: unknown, observed: Date, currentSession: () => boolean): LimitReading | null {
  const sample = claudeStatusLineLimits(payload);
  if (!sample || !currentSession()) return null;
  const stamp = observed.toISOString();
  const windows = new Map(sample.windows.filter(w => w.resetsAt && w.resetsAt > stamp).map(w => [w.window, w]));
  if (!windows.size) return null;
  for (const row of store.providerLimits()) {
    if (row.provider !== "claude" || (row.resetsAt && row.resetsAt <= stamp)) continue;
    if (row.reached || row.observedAt >= stamp || !windows.has(row.window)) {
      const { window, usedPercent, windowMinutes, resetsAt, reached } = row;
      windows.set(window, { window, usedPercent, windowMinutes, resetsAt, reached });
    }
  }
  return { ...sample, windows: [...windows.values()] };
}
