/**
 * Per-step Lead prompt-cache ledger (schema v210: `lead_step`), 7-day hit-rate & cold-later-steps reporting,
 * and baseline drop detection (>20 percentage points below a path's first-week baseline).
 *
 * Unreported counts stay `null` — never coerced to zero — so CLIs that do not expose cache metrics never
 * drag down reported hit rates or look like cold steps.
 */
import { createHash } from "node:crypto";
import { deterministicJson } from "./canonical-json.js";
import type { LeadToolSchema } from "./converse.js";
import type { LeadReplyPath } from "./lead-route.js";
import { briefly, isDatabaseBusy, type Store } from "./store.js";

export type LeadCacheTtl = "5m" | "1h";

export type LeadStepInput = {
  replyId: number;
  step: number;
  path: LeadReplyPath;
  provider: string;
  model: string;
  effort: string | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  uncachedIn: number | null;
  output: number | null;
  ttl: LeadCacheTtl | null;
  prefixSha: string;
  startedAt: Date;
  ms: number;
};

export type LeadStepRow = {
  id: number;
  replyId: number;
  step: number;
  path: LeadReplyPath;
  provider: string;
  model: string;
  effort: string | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  uncachedIn: number | null;
  output: number | null;
  ttl: LeadCacheTtl | null;
  prefixSha: string;
  startedAt: string;
  ms: number;
};

type LeadCacheBucket = {
  path: LeadReplyPath;
  provider: string;
  model: string;
  steps: number;
  reportedSteps: number;
  cacheRead: number;
  cacheWrite: number | null;
  uncachedIn: number;
  totalInput: number;
  /** Fraction of cache-reported input tokens served from prompt cache (0..1), or null when unreported / zero input. */
  hitRate: number | null;
  /** Fraction of cache-write-reported input tokens written to prompt cache (0..1), or null when unreported / zero input. */
  writeShare: number | null;
  laterSteps: number;
  laterReportedSteps: number;
  /** Steps with `step > 1` where cache usage was reported and `cache_read = 0`. */
  coldLaterSteps: number;
  distinctPrefixes: number;
};

type LeadCacheAlert = {
  path: LeadReplyPath;
  day: string;
  dailyHitRate: number;
  baselineHitRate: number;
  dropPoints: number;
  baselineFrom: string;
  baselineTo: string;
  dailySteps: number;
  baselineSteps: number;
};

export type LeadCacheSummary = {
  days: number;
  asOf: string;
  totalSteps: number;
  reportedSteps: number;
  hitRate: number | null;
  laterSteps: number;
  coldLaterSteps: number;
  rows: LeadCacheBucket[];
  alerts: LeadCacheAlert[];
};

const DAY_MS = 86_400_000;
const BASELINE_DAYS = 7;

/** Deterministic SHA-256 digest of the static/semi-static Lead request prefix (contract + tools + directions). */
export function leadPrefixSha(input: {
  contract: string;
  tools: readonly LeadToolSchema[];
  directions: string;
  deferredTools?: ReadonlySet<string>;
}): string {
  const payload = deterministicJson({
    contract: input.contract,
    directions: input.directions.trim(),
    tools: input.tools.map(tool => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      ...(input.deferredTools?.has(tool.name) ? { deferLoading: true } : {}),
    })),
  });
  return createHash("sha256").update(payload).digest("hex");
}

function cleanCount(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Insert one row into `lead_step` for a single Lead provider request. */
export function recordLeadStep(store: Store, input: LeadStepInput): number {
  const ms = Number.isFinite(input.ms) && input.ms > 0 ? Math.round(input.ms) : 0;
  const info = store.handle.prepare(`
    INSERT INTO lead_step (
      reply_id, step, path, provider, model, effort,
      cache_read, cache_write, uncached_in, output, ttl,
      prefix_sha, started_at, ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    input.replyId,
    input.step,
    input.path,
    input.provider,
    input.model,
    input.effort,
    cleanCount(input.cacheRead),
    cleanCount(input.cacheWrite),
    cleanCount(input.uncachedIn),
    cleanCount(input.output),
    input.ttl,
    input.prefixSha,
    input.startedAt.toISOString(),
    ms,
  );
  return Number(info.lastInsertRowid);
}

/**
 * Best-effort insert into `lead_step`, called off the response-return path after settlement.
 * Uses `busy_timeout = 0` so a locked SQLite database fails immediately with zero busy wait,
 * and swallows+logs any failure. Synchronous disk I/O can still block, so callers must defer it.
 */
export function recordLeadStepBestEffort(
  store: Store,
  input: LeadStepInput,
  logError: (message: string) => void = message => console.warn(message),
): { ok: true; id: number } | { ok: false; busy: boolean } {
  try {
    const id = briefly(store, () => recordLeadStep(store, input), 0);
    return { ok: true, id };
  } catch (error) {
    const busy = isDatabaseBusy(error);
    const detail = error instanceof Error ? error.message : String(error);
    try {
      logError(`lead-cache: skipped lead_step telemetry (reply ${input.replyId}, step ${input.step}): ${detail}`);
    } catch {
      /* logging never throws */
    }
    return { ok: false, busy };
  }
}

/** Read recorded `lead_step` rows (optionally filtered to one reply id), ordered chronologically. */
export function listLeadSteps(store: Store, replyId?: number): LeadStepRow[] {
  const raw = replyId === undefined
    ? store.handle.prepare("SELECT * FROM lead_step ORDER BY id ASC").all()
    : store.handle.prepare("SELECT * FROM lead_step WHERE reply_id = ? ORDER BY step ASC, id ASC").all(replyId);
  return raw.map(row => ({
    id: Number(row["id"]),
    replyId: Number(row["reply_id"]),
    step: Number(row["step"]),
    path: String(row["path"]) as LeadReplyPath,
    provider: String(row["provider"]),
    model: String(row["model"]),
    effort: row["effort"] === null ? null : String(row["effort"]),
    cacheRead: row["cache_read"] === null ? null : Number(row["cache_read"]),
    cacheWrite: row["cache_write"] === null ? null : Number(row["cache_write"]),
    uncachedIn: row["uncached_in"] === null ? null : Number(row["uncached_in"]),
    output: row["output"] === null ? null : Number(row["output"]),
    ttl: row["ttl"] === null ? null : (String(row["ttl"]) as LeadCacheTtl),
    prefixSha: String(row["prefix_sha"]),
    startedAt: String(row["started_at"]),
    ms: Number(row["ms"]),
  }));
}

function addUtcDays(isoDay: string, days: number): string {
  const ts = Date.parse(`${isoDay}T00:00:00.000Z`);
  return new Date(ts + days * DAY_MS).toISOString().slice(0, 10);
}

/** Aggregate 7-day prompt-cache hit rates per (path, provider, model), cold later steps, and >20pt daily drop alerts. */
export function leadCacheReport(store: Store, now: Date = new Date(), days = 7): LeadCacheSummary {
  const windowDays = Math.max(1, Math.min(90, Math.floor(days)));
  const cutoff = new Date(now.getTime() - windowDays * DAY_MS).toISOString();

  const grouped = store.handle.prepare(`
    SELECT
      path,
      provider,
      model,
      COUNT(*) AS steps,
      SUM(CASE WHEN cache_read IS NOT NULL THEN 1 ELSE 0 END) AS reported_steps,
      SUM(CASE WHEN cache_read IS NOT NULL THEN cache_read ELSE 0 END) AS cache_read_sum,
      SUM(CASE WHEN cache_read IS NOT NULL THEN COALESCE(uncached_in, 0) ELSE 0 END) AS uncached_in_sum,
      SUM(CASE WHEN cache_read IS NOT NULL THEN cache_read + COALESCE(cache_write, 0) + COALESCE(uncached_in, 0) ELSE 0 END) AS input_sum,
      SUM(CASE WHEN cache_write IS NOT NULL THEN 1 ELSE 0 END) AS write_reported_steps,
      SUM(CASE WHEN cache_write IS NOT NULL THEN cache_write ELSE 0 END) AS cache_write_sum,
      SUM(CASE WHEN cache_write IS NOT NULL THEN COALESCE(cache_read, 0) + cache_write + COALESCE(uncached_in, 0) ELSE 0 END) AS write_input_sum,
      SUM(CASE WHEN step > 1 THEN 1 ELSE 0 END) AS later_steps,
      SUM(CASE WHEN step > 1 AND cache_read IS NOT NULL THEN 1 ELSE 0 END) AS later_reported_steps,
      SUM(CASE WHEN step > 1 AND cache_read = 0 THEN 1 ELSE 0 END) AS cold_later_steps,
      COUNT(DISTINCT prefix_sha) AS distinct_prefixes
    FROM lead_step
    WHERE started_at >= ?
    GROUP BY path, provider, model
    ORDER BY path ASC, provider ASC, model ASC
  `).all(cutoff);

  let totalSteps = 0;
  let reportedSteps = 0;
  let overallRead = 0;
  let overallInput = 0;
  let laterSteps = 0;
  let coldLaterSteps = 0;

  const rows: LeadCacheBucket[] = grouped.map(row => {
    const steps = Number(row["steps"] ?? 0);
    const repSteps = Number(row["reported_steps"] ?? 0);
    const cacheRead = Number(row["cache_read_sum"] ?? 0);
    const uncachedIn = Number(row["uncached_in_sum"] ?? 0);
    const totalInput = Number(row["input_sum"] ?? 0);
    const writeReported = Number(row["write_reported_steps"] ?? 0);
    const cacheWrite = writeReported > 0 ? Number(row["cache_write_sum"] ?? 0) : null;
    const writeInput = Number(row["write_input_sum"] ?? 0);
    const lSteps = Number(row["later_steps"] ?? 0);
    const lReported = Number(row["later_reported_steps"] ?? 0);
    const cold = Number(row["cold_later_steps"] ?? 0);
    const distinctPrefixes = Number(row["distinct_prefixes"] ?? 0);

    totalSteps += steps;
    reportedSteps += repSteps;
    overallRead += cacheRead;
    overallInput += totalInput;
    laterSteps += lSteps;
    coldLaterSteps += cold;

    return {
      path: String(row["path"]) as LeadReplyPath,
      provider: String(row["provider"]),
      model: String(row["model"]),
      steps,
      reportedSteps: repSteps,
      cacheRead,
      cacheWrite,
      uncachedIn,
      totalInput,
      hitRate: repSteps > 0 && totalInput > 0 ? cacheRead / totalInput : null,
      writeShare: cacheWrite !== null && writeInput > 0 ? cacheWrite / writeInput : null,
      laterSteps: lSteps,
      laterReportedSteps: lReported,
      coldLaterSteps: cold,
      distinctPrefixes,
    };
  });

  // Daily hit-rate drop alerts: per path, compare today's UTC hit rate against the path's first-week baseline
  // (the 7 UTC days starting from that path's first cache-reported step). Alert strictly when drop > 20 points.
  const todayDay = now.toISOString().slice(0, 10);
  const firstDays = store.handle.prepare(`
    SELECT
      path,
      MIN(substr(started_at, 1, 10)) AS first_day
    FROM lead_step
    WHERE cache_read IS NOT NULL
      AND (cache_read + COALESCE(cache_write, 0) + COALESCE(uncached_in, 0)) > 0
    GROUP BY path
    ORDER BY path ASC
  `).all();

  const windowSumStmt = store.handle.prepare(`
    SELECT
      COUNT(*) AS steps,
      COALESCE(SUM(cache_read), 0) AS read_sum,
      COALESCE(SUM(cache_read + COALESCE(cache_write, 0) + COALESCE(uncached_in, 0)), 0) AS input_sum
    FROM lead_step
    WHERE path = ?
      AND cache_read IS NOT NULL
      AND (cache_read + COALESCE(cache_write, 0) + COALESCE(uncached_in, 0)) > 0
      AND substr(started_at, 1, 10) >= ?
      AND substr(started_at, 1, 10) < ?
  `);

  const alerts: LeadCacheAlert[] = [];
  for (const row of firstDays) {
    const path = String(row["path"]) as LeadReplyPath;
    const firstDay = typeof row["first_day"] === "string" ? row["first_day"] : null;
    if (firstDay === null) continue;
    const baselineEndExclusive = addUtcDays(firstDay, BASELINE_DAYS);
    if (todayDay < baselineEndExclusive) continue;

    const base = windowSumStmt.get(path, firstDay, baselineEndExclusive);
    const today = windowSumStmt.get(path, todayDay, addUtcDays(todayDay, 1));
    const baseRead = Number(base?.["read_sum"] ?? 0);
    const baseIn = Number(base?.["input_sum"] ?? 0);
    const baseSteps = Number(base?.["steps"] ?? 0);
    const dayRead = Number(today?.["read_sum"] ?? 0);
    const dayIn = Number(today?.["input_sum"] ?? 0);
    const daySteps = Number(today?.["steps"] ?? 0);
    if (baseIn <= 0 || dayIn <= 0) continue;

    // Exact rational comparison avoids IEEE-754 boundary rounding: (baseRead/baseIn - dayRead/dayIn) > 20/100 (= 1/5).
    const droppedOver20Pts = 5n * (BigInt(baseRead) * BigInt(dayIn) - BigInt(dayRead) * BigInt(baseIn)) > BigInt(baseIn) * BigInt(dayIn);
    if (!droppedOver20Pts) continue;

    const baselineHitRate = baseRead / baseIn;
    const dailyHitRate = dayRead / dayIn;
    const dropPoints = Math.round((baselineHitRate - dailyHitRate) * 1000) / 10;
    alerts.push({
      path,
      day: todayDay,
      dailyHitRate,
      baselineHitRate,
      dropPoints,
      baselineFrom: firstDay,
      baselineTo: addUtcDays(firstDay, BASELINE_DAYS - 1),
      dailySteps: daySteps,
      baselineSteps: baseSteps,
    });
  }

  return {
    days: windowDays,
    asOf: now.toISOString(),
    totalSteps,
    reportedSteps,
    hitRate: reportedSteps > 0 && overallInput > 0 ? overallRead / overallInput : null,
    laterSteps,
    coldLaterSteps,
    rows,
    alerts,
  };
}

function pct(rate: number | null): string {
  return rate === null ? "unreported" : `${Math.round(rate * 100)}%`;
}

/** Human-readable lines for `toolroll lead cache`. */
export function formatLeadCacheLines(summary: LeadCacheSummary): string[] {
  const lines: string[] = [];
  for (const alert of summary.alerts) {
    lines.push(
      `Alert: ${alert.path} prompt-cache hit rate dropped to ${pct(alert.dailyHitRate)} today (${alert.day}), `
      + `${alert.dropPoints.toFixed(1)} points below its first-week baseline (${pct(alert.baselineHitRate)}, ${alert.baselineFrom}..${alert.baselineTo}).`,
    );
  }
  if (summary.totalSteps === 0) {
    lines.push(`Lead prompt cache (last ${summary.days} days): no Lead requests recorded yet.`);
    return lines;
  }
  const coldText = summary.laterSteps === 0
    ? "0 cold later steps"
    : `${summary.coldLaterSteps}/${summary.laterSteps} cold later steps`;
  lines.push(
    `Lead prompt cache (last ${summary.days} days): ${pct(summary.hitRate)} hit rate · ${summary.totalSteps} step${summary.totalSteps === 1 ? "" : "s"} · ${coldText}`,
  );
  for (const row of summary.rows) {
    const cold = row.laterSteps === 0
      ? "no later steps"
      : row.laterReportedSteps === 0
        ? "later steps unreported"
        : `${row.coldLaterSteps}/${row.laterReportedSteps} cold later steps`;
    lines.push(
      `  ${row.path} · ${row.provider} · ${row.model}: ${pct(row.hitRate)} hit · ${cold} · ${row.steps} step${row.steps === 1 ? "" : "s"} · ${row.distinctPrefixes} prefix${row.distinctPrefixes === 1 ? "" : "es"}`,
    );
  }
  return lines;
}
