/**
 * rm-87: Lead head-to-head eval suite — Lead orchestrating vs Claude alone, Codex alone, and Neon alone.
 *
 * Runs the exact same scripted tasks through each arm and records:
 *  - outcome quality: checks pass + review findings (high / medium / low)
 *  - cost: API dollars and subscription usage kept strictly separate (plus unknown-cost count)
 *  - wall time and dispatch count
 *
 * Modes:
 *  - `scripted` (default, offline CI): deterministic stand-in runner with zero provider/network calls, proving
 *    the entire pipeline, aggregation, persistence, CLI `--json`, and `/settings/lead` rendering.
 *  - `real` (explicit opt-in): runs each arm in a throwaway git repo with isolated environment and approved
 *    checks; guarded to person-only execution from the CLI.
 */
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants as fsConstants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { resolveRouteCandidates } from "./agentconfig.js";
import type { LeadCompareViewData } from "./browser/views/settings-types.js";
import { EVAL_GATE_ENV, openEvalGate, takeEvalDispatch } from "./eval-gate.js";
import { admitEvalCampaign, finishEvalCampaign, installedBuildDigest, recordEvalAttempt, startEvalAttempt, type EvalDispatchRecord } from "./evals.js";
import { run as execRun } from "./exec.js";
import { readAuthModeStrict, SUBSCRIPTION_CAPABLE, type AuthMode } from "./keys.js";
import { ALL_CREDENTIAL_ENV, type ProviderId } from "./provider.js";
import { billingOf, budgetHoldWords, monthOf, priceWork, type Billing } from "./spend.js";
import { forgetSpendCache, type Store } from "./store.js";

export const COMPARE_ARMS = ["lead", "claude", "codex", "neon"] as const;
export type CompareArm = (typeof COMPARE_ARMS)[number];
export type CompareMode = "scripted" | "real";

const COMPARE_ARM_META: Readonly<Record<CompareArm, { label: string; provider: string; defaultModel: string }>> = Object.freeze({
  lead: { label: "Lead", provider: "toolroll-lead", defaultModel: "lead-orchestrated" },
  claude: { label: "Claude alone", provider: "claude", defaultModel: "claude-sonnet-5-5" },
  codex: { label: "Codex alone", provider: "codex", defaultModel: "gpt-6-astra" },
  neon: { label: "Neon alone", provider: "antigravity", defaultModel: "gemini-4-neon" },
});

export type CompareTask = {
  id: string;
  title: string;
  goal: string;
  verifyCmd: string;
  fixture: Readonly<Record<string, string>>;
};

type CompareFindings = {
  high: number;
  medium: number;
  low: number;
  total: number;
};

type CompareTrialCost = {
  apiMicrousd: number | null;
  subscriptionMicrousd: number | null;
  unknown: boolean;
};

type CompareTrialResult = {
  arm: CompareArm;
  taskId: string;
  n: number;
  provider: string;
  model: string;
  checksPassed: boolean;
  reviewFindings: CompareFindings;
  cost: CompareTrialCost;
  wallMs: number;
  dispatches: number;
  outcome: "pass" | "fail" | "error";
  why: string | null;
};

type CompareArmSummary = {
  arm: CompareArm;
  label: string;
  runs: number;
  passed: number;
  checksPassed: number;
  checksPassRate: number;
  findings: CompareFindings;
  medianWallMs: number;
  totalWallMs: number;
  cost: {
    apiMicrousd: number | null;
    subscriptionMicrousd: number | null;
    unknownRuns: number;
  };
};

export type LeadCompareReport = {
  version: 1;
  id: string;
  campaignId?: string;
  createdAt: string;
  mode: CompareMode;
  k: number;
  arms: CompareArm[];
  tasks: string[];
  summary: Record<CompareArm, CompareArmSummary>;
  trials: CompareTrialResult[];
};

export type CompareArmRunner = (input: {
  arm: CompareArm;
  task: CompareTask;
  n: number;
  mode: CompareMode;
  store?: Store;
  gateDir?: string;
  billingByProvider?: ReadonlyMap<string, Billing>;
}) => Promise<Omit<CompareTrialResult, "arm" | "taskId" | "n" | "outcome"> & { outcome?: CompareTrialResult["outcome"] }>;

export type RealCompareAuth = {
  store: Store;
  as: string;
  token: string;
  paidApproved?: boolean;
  version?: string;
  buildDigest?: string;
  /** Injectable test seams for deterministic offline billing tests (never widen production spend rules). */
  authModeOf?: (provider: string) => AuthMode | null;
  billingOf?: (provider: string) => Billing;
};

export class CompareEvalRefusedError extends Error {
  readonly reason: string;
  constructor(reason: string, message: string) {
    super(message);
    this.name = "CompareEvalRefusedError";
    this.reason = reason;
  }
}

const COMPARE_TASKS: readonly CompareTask[] = Object.freeze([
  {
    id: "paginate-cursor",
    title: "Cursor pagination with stable tie-breaking",
    goal: "Fix opaque cursor pagination so duplicate timestamps never skip or duplicate rows.",
    verifyCmd: "node --test",
    fixture: {
      "index.mjs": "export function paginate(items, limit) { return { items: items.slice(0, limit), next: null }; }\n",
      "index.test.mjs": "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { paginate } from './index.mjs';\ntest('returns slice', () => { assert.equal(paginate([1,2,3], 2).items.length, 2); });\n",
    },
  },
  {
    id: "csv-quoting",
    title: "RFC 4180 CSV parser with embedded quotes and newlines",
    goal: "Handle quoted commas, escaped double quotes, and CRLF inside quoted fields without corrupting rows.",
    verifyCmd: "node --test",
    fixture: {
      "csv.mjs": "export function parseCsv(text) { return text.split('\\n').map(l => l.split(',')); }\n",
      "csv.test.mjs": "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { parseCsv } from './csv.mjs';\ntest('parses basic row', () => { assert.deepEqual(parseCsv('a,b'), [['a','b']]); });\n",
    },
  },
  {
    id: "auth-scope-guard",
    title: "Fail-closed tenant scope authorization check",
    goal: "Verify caller tenant ownership before returning or mutating any record; reject missing or mismatched scopes.",
    verifyCmd: "node --test",
    fixture: {
      "guard.mjs": "export function readRecord(records, tenantId, id) { const r = records.find(x => x.id === id); return r && r.tenantId === tenantId ? r : null; }\n",
      "guard.test.mjs": "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { readRecord } from './guard.mjs';\ntest('blocks cross-tenant read', () => { assert.equal(readRecord([{ id: '1', tenantId: 'a' }], 'b', '1'), null); });\n",
    },
  },
  {
    id: "merge-config",
    title: "Deep config merge preventing prototype pollution",
    goal: "Merge nested overrides cleanly while refusing __proto__, constructor, and prototype keys.",
    verifyCmd: "node --test",
    fixture: {
      "merge.mjs": "export function mergeConfig(base, over) { return { ...base, ...over }; }\n",
      "merge.test.mjs": "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { mergeConfig } from './merge.mjs';\ntest('merges flat keys', () => { assert.deepEqual(mergeConfig({ a: 1 }, { b: 2 }), { a: 1, b: 2 }); });\n",
    },
  },
]);

export function compareTasks(filterIds?: readonly string[]): CompareTask[] {
  if (filterIds === undefined || filterIds.length === 0) return [...COMPARE_TASKS];
  const wanted = new Set(filterIds.map(s => s.trim()).filter(Boolean));
  return COMPARE_TASKS.filter(one => wanted.has(one.id));
}

export function parseCompareArms(raw?: string | null): CompareArm[] | null {
  if (raw == null || raw.trim() === "") return [...COMPARE_ARMS];
  const parts = raw.split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
  if (parts.length === 0) return null;
  const out: CompareArm[] = [];
  for (const part of parts) {
    if (!(COMPARE_ARMS as readonly string[]).includes(part)) return null;
    const arm = part as CompareArm;
    if (!out.includes(arm)) out.push(arm);
  }
  return out;
}

/** Deterministic offline scripted profiles per (arm, task) — zero provider or network calls. */
const SCRIPTED_PROFILES: Readonly<Record<CompareArm, Readonly<Record<string, {
  checksPassed: boolean;
  high: number;
  medium: number;
  low: number;
  apiMicrousd: number | null;
  subscriptionMicrousd: number | null;
  unknownCost: boolean;
  wallMs: number;
  dispatches: number;
  why?: string;
}>>>> = Object.freeze({
  lead: {
    "paginate-cursor": { checksPassed: true, high: 0, medium: 0, low: 1, apiMicrousd: 0, subscriptionMicrousd: 420_000, unknownCost: false, wallMs: 52_000, dispatches: 3 },
    "csv-quoting": { checksPassed: true, high: 0, medium: 1, low: 0, apiMicrousd: 0, subscriptionMicrousd: 480_000, unknownCost: false, wallMs: 61_000, dispatches: 3 },
    "auth-scope-guard": { checksPassed: true, high: 0, medium: 0, low: 0, apiMicrousd: 0, subscriptionMicrousd: 540_000, unknownCost: false, wallMs: 68_000, dispatches: 4 },
    "merge-config": { checksPassed: true, high: 0, medium: 0, low: 1, apiMicrousd: 0, subscriptionMicrousd: 410_000, unknownCost: false, wallMs: 49_000, dispatches: 3 },
  },
  claude: {
    "paginate-cursor": { checksPassed: true, high: 0, medium: 1, low: 1, apiMicrousd: 0, subscriptionMicrousd: 210_000, unknownCost: false, wallMs: 28_000, dispatches: 1 },
    "csv-quoting": { checksPassed: true, high: 0, medium: 1, low: 1, apiMicrousd: 0, subscriptionMicrousd: 240_000, unknownCost: false, wallMs: 31_000, dispatches: 1 },
    "auth-scope-guard": { checksPassed: true, high: 1, medium: 0, low: 0, apiMicrousd: 0, subscriptionMicrousd: 260_000, unknownCost: false, wallMs: 34_000, dispatches: 1, why: "Missed null-tenant edge case caught in review" },
    "merge-config": { checksPassed: true, high: 0, medium: 1, low: 0, apiMicrousd: 0, subscriptionMicrousd: 190_000, unknownCost: false, wallMs: 25_000, dispatches: 1 },
  },
  codex: {
    "paginate-cursor": { checksPassed: true, high: 0, medium: 1, low: 0, apiMicrousd: null, subscriptionMicrousd: null, unknownCost: true, wallMs: 24_000, dispatches: 1 },
    "csv-quoting": { checksPassed: false, high: 1, medium: 1, low: 0, apiMicrousd: null, subscriptionMicrousd: null, unknownCost: true, wallMs: 29_000, dispatches: 1, why: "CRLF inside quoted field failed check" },
    "auth-scope-guard": { checksPassed: true, high: 0, medium: 1, low: 1, apiMicrousd: null, subscriptionMicrousd: null, unknownCost: true, wallMs: 27_000, dispatches: 1 },
    "merge-config": { checksPassed: true, high: 0, medium: 0, low: 1, apiMicrousd: null, subscriptionMicrousd: null, unknownCost: true, wallMs: 22_000, dispatches: 1 },
  },
  neon: {
    "paginate-cursor": { checksPassed: true, high: 1, medium: 0, low: 1, apiMicrousd: null, subscriptionMicrousd: null, unknownCost: true, wallMs: 30_000, dispatches: 1, why: "Tie-break sort unstable on equal timestamps" },
    "csv-quoting": { checksPassed: true, high: 0, medium: 1, low: 1, apiMicrousd: null, subscriptionMicrousd: null, unknownCost: true, wallMs: 33_000, dispatches: 1 },
    "auth-scope-guard": { checksPassed: true, high: 0, medium: 1, low: 0, apiMicrousd: null, subscriptionMicrousd: null, unknownCost: true, wallMs: 35_000, dispatches: 1 },
    "merge-config": { checksPassed: false, high: 1, medium: 0, low: 0, apiMicrousd: null, subscriptionMicrousd: null, unknownCost: true, wallMs: 26_000, dispatches: 1, why: "Nested constructor key not blocked" },
  },
});

const scriptedCompareRunner: CompareArmRunner = async ({ arm, task, n }) => {
  const meta = COMPARE_ARM_META[arm];
  const base = SCRIPTED_PROFILES[arm][task.id] ?? {
    checksPassed: true,
    high: 0,
    medium: 0,
    low: 0,
    apiMicrousd: 0,
    subscriptionMicrousd: 200_000,
    unknownCost: false,
    wallMs: 30_000,
    dispatches: 1,
  };
  const jitterMs = ((n - 1) * 750) + (task.id.length * 40);
  const findings: CompareFindings = {
    high: base.high,
    medium: base.medium,
    low: base.low,
    total: base.high + base.medium + base.low,
  };
  return {
    provider: meta.provider,
    model: meta.defaultModel,
    checksPassed: base.checksPassed,
    reviewFindings: findings,
    cost: {
      apiMicrousd: base.apiMicrousd,
      subscriptionMicrousd: base.subscriptionMicrousd,
      unknown: base.unknownCost,
    },
    wallMs: base.wallMs + jitterMs,
    dispatches: base.dispatches,
    why: base.why ?? null,
  };
};

function compareTaskFingerprint(task: CompareTask): string {
  const sortedFixture = Object.entries(task.fixture).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return createHash("sha256")
    .update(JSON.stringify({ id: task.id, title: task.title, goal: task.goal, verifyCmd: task.verifyCmd, fixture: sortedFixture }))
    .digest("hex");
}

function compareManifestDigest(tasks: readonly CompareTask[]): string {
  return createHash("sha256")
    .update(JSON.stringify(tasks.map(t => [t.id, compareTaskFingerprint(t)])))
    .digest("hex");
}

function armProvidersFor(store: Store, arm: CompareArm): { provider: string; model: string }[] {
  if (arm !== "lead") {
    const meta = COMPARE_ARM_META[arm];
    return [{ provider: meta.provider, model: meta.defaultModel }];
  }
  const cand = resolveRouteCandidates(store, null);
  if (cand.ok) {
    const out: { provider: string; model: string }[] = [];
    for (const one of [cand.candidates.plan.routine, cand.candidates.build.routine, cand.candidates.review.routine]) {
      if (!out.some(existing => existing.provider === one.provider)) {
        out.push({ provider: one.provider, model: one.model });
      }
    }
    if (out.length > 0) return out;
  }
  return [{ provider: "claude", model: COMPARE_ARM_META.claude.defaultModel }];
}

function liveTrialBilling(store: Store, provider: string, auth: RealCompareAuth): { ok: true; billing: Billing } | { ok: false; problem: string } {
  if (auth.billingOf !== undefined) return { ok: true, billing: auth.billingOf(provider) };
  if (Object.hasOwn(SUBSCRIPTION_CAPABLE, provider)) {
    const mode = auth.authModeOf !== undefined
      ? auth.authModeOf(provider)
      : (() => {
          const read = readAuthModeStrict(provider as ProviderId);
          return read.ok ? read.mode : null;
        })();
    if (mode === null) {
      return { ok: false, problem: `${provider} authentication settings cannot be read cleanly` };
    }
    const subCapable = SUBSCRIPTION_CAPABLE[provider as keyof typeof SUBSCRIPTION_CAPABLE] === true;
    if (!subCapable || mode !== "subscription") return { ok: true, billing: "api-key" };
    return { ok: true, billing: billingOf(provider, store.raw()) };
  }
  return { ok: true, billing: billingOf(provider, store.raw()) };
}

function subscriptionPlanLimitProblem(store: Store, provider: string, now: Date): string | null {
  const limits = store.providerLimits().filter(one => one.provider === provider);
  for (const one of limits) {
    if (one.resetsAt !== null && Date.parse(one.resetsAt) <= now.getTime()) continue;
    const age = now.getTime() - Date.parse(one.observedAt);
    if (!Number.isFinite(age)) continue;
    if (one.windowMinutes !== null && age > one.windowMinutes * 60_000) continue;
    if (one.reached || one.usedPercent >= 100) {
      const resetNote = one.resetsAt === null ? "" : ` (resets ${one.resetsAt})`;
      return `${provider} ${one.window} plan limit is reached (${one.usedPercent}%)${resetNote}`;
    }
  }
  const quotaRow = store.handle.prepare(
    "SELECT reason, reset_at FROM quota WHERE provider = ? AND auth_mode = 'subscription' AND state = 'exhausted' AND (reset_at IS NULL OR reset_at > ?) LIMIT 1",
  ).get(provider, now.toISOString()) as { reason?: string; reset_at?: string | null } | undefined;
  if (quotaRow !== undefined) {
    return `${provider} subscription quota is exhausted (${quotaRow.reason ?? "limit reached"})`;
  }
  return null;
}

function parseProviderUsage(arm: CompareArm, stdout: string): { costUsd: number | null; tokensIn: number | null; tokensOut: number | null } {
  const trimmed = stdout.trim();
  if (trimmed === "") return { costUsd: null, tokensIn: null, tokensOut: null };
  if (arm === "codex") {
    let tokensIn = 0;
    let tokensOut = 0;
    let sawTokens = false;
    for (const line of trimmed.split("\n")) {
      try {
        const event = JSON.parse(line) as { usage?: { input_tokens?: unknown; output_tokens?: unknown } };
        if (event?.usage) {
          if (typeof event.usage.input_tokens === "number") { tokensIn += event.usage.input_tokens; sawTokens = true; }
          if (typeof event.usage.output_tokens === "number") { tokensOut += event.usage.output_tokens; sawTokens = true; }
        }
      } catch { /* ignore non-json line */ }
    }
    return { costUsd: null, tokensIn: sawTokens ? tokensIn : null, tokensOut: sawTokens ? tokensOut : null };
  }
  try {
    const parsed = JSON.parse(trimmed) as { total_cost_usd?: unknown; usage?: { input_tokens?: unknown; output_tokens?: unknown } };
    const costUsd = typeof parsed?.total_cost_usd === "number" && Number.isFinite(parsed.total_cost_usd) ? parsed.total_cost_usd : null;
    const tokensIn = typeof parsed?.usage?.input_tokens === "number" ? parsed.usage.input_tokens : null;
    const tokensOut = typeof parsed?.usage?.output_tokens === "number" ? parsed.usage.output_tokens : null;
    return { costUsd, tokensIn, tokensOut };
  } catch {
    return { costUsd: null, tokensIn: null, tokensOut: null };
  }
}

/** Opt-in real runner: runs a single isolated throwaway repo trial under the authorized eval dispatch gate and prices actual spend. */
const realCompareRunner: CompareArmRunner = async ({ arm, task, store, gateDir, billingByProvider }) => {
  const meta = COMPARE_ARM_META[arm];
  const started = Date.now();
  const work = join(tmpdir(), `toolroll-compare-${arm}-${task.id}-${randomUUID().slice(0, 8)}`);
  mkdirSync(work, { recursive: true, mode: 0o700 });
  try {
    for (const [rel, content] of Object.entries(task.fixture)) {
      const full = join(work, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content, { mode: 0o600 });
    }
    execFileSync("git", ["init", "-q"], { cwd: work, env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" } });
    execFileSync("git", ["add", "."], { cwd: work, env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" } });
    execFileSync("git", ["commit", "-qm", "fixture"], {
      cwd: work,
      env: {
        PATH: process.env["PATH"] ?? "/usr/bin:/bin",
        GIT_AUTHOR_NAME: "eval",
        GIT_AUTHOR_EMAIL: "eval@example.com",
        GIT_COMMITTER_NAME: "eval",
        GIT_COMMITTER_EMAIL: "eval@example.com",
      },
    });
    const prompt = `Task: ${task.title}\nGoal: ${task.goal}\nRun ${task.verifyCmd} after editing.`;
    const binary = arm === "codex" ? "codex" : arm === "neon" ? "agy" : "claude";
    const provider = arm === "lead" ? "claude" : meta.provider;
    if (gateDir !== undefined) {
      const slot = takeEvalDispatch(`${provider}:compare`, { [EVAL_GATE_ENV]: gateDir });
      if (slot.active && !slot.ok) {
        return {
          provider: meta.provider,
          model: meta.defaultModel,
          checksPassed: false,
          reviewFindings: { high: 0, medium: 0, low: 0, total: 0 },
          cost: { apiMicrousd: 0, subscriptionMicrousd: 0, unknown: false },
          wallMs: Math.max(1, Date.now() - started),
          dispatches: 0,
          outcome: "error",
          why: slot.why,
        };
      }
    }
    const argv = arm === "codex"
      ? ["exec", "--json", "--model", meta.defaultModel, prompt]
      : arm === "neon"
        ? ["chat", "--model", meta.defaultModel, prompt]
        : ["-p", prompt, "--model", meta.defaultModel, "--output-format", "json"];
    const invoked = await execRun(binary, argv, {
      cwd: work,
      timeoutMs: 5 * 60_000,
      omitEnv: [...ALL_CREDENTIAL_ENV],
      ...(gateDir === undefined ? {} : { env: { [EVAL_GATE_ENV]: gateDir } }),
    });
    const check = await execRun("node", ["--test"], { cwd: work, timeoutMs: 60_000, omitEnv: [...ALL_CREDENTIAL_ENV] });
    const checksPassed = invoked.code === 0 && !invoked.timedOut && check.code === 0 && !check.timedOut;
    const billing: Billing = billingByProvider?.get(provider) ?? (store === undefined ? "api-key" : billingOf(provider, store.raw()));
    const usage = parseProviderUsage(arm, invoked.stdout);
    let cost: CompareTrialCost;
    if (invoked.notFound) {
      cost = { apiMicrousd: 0, subscriptionMicrousd: 0, unknown: false };
    } else if (billing === "subscription") {
      const subMicro = usage.costUsd === null ? null : Math.round(usage.costUsd * 1_000_000);
      cost = { apiMicrousd: 0, subscriptionMicrousd: subMicro, unknown: subMicro === null };
    } else if (store !== undefined) {
      const priced = priceWork(store.raw(), {
        provider,
        model: meta.defaultModel,
        costUsd: usage.costUsd,
        tokensIn: usage.tokensIn,
        tokensOut: usage.tokensOut,
        billing: "api-key",
      });
      cost = { apiMicrousd: priced.microusd, subscriptionMicrousd: 0, unknown: priced.microusd === null };
    } else {
      const apiMicro = usage.costUsd === null ? null : Math.round(usage.costUsd * 1_000_000);
      cost = { apiMicrousd: apiMicro, subscriptionMicrousd: 0, unknown: apiMicro === null };
    }
    return {
      provider: meta.provider,
      model: meta.defaultModel,
      checksPassed,
      reviewFindings: { high: 0, medium: 0, low: 0, total: 0 },
      cost,
      wallMs: Math.max(1, Date.now() - started),
      dispatches: invoked.notFound ? 0 : 1,
      outcome: invoked.notFound ? "error" : checksPassed ? "pass" : "fail",
      why: invoked.notFound ? `${binary} is not installed` : checksPassed ? null : `exit ${invoked.code} / check exit ${check.code}`,
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
};

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

function summarizeArm(arm: CompareArm, trials: readonly CompareTrialResult[]): CompareArmSummary {
  const mine = trials.filter(t => t.arm === arm);
  const checksPassed = mine.filter(t => t.checksPassed).length;
  const passed = mine.filter(t => t.outcome === "pass").length;
  const high = mine.reduce((sum, t) => sum + t.reviewFindings.high, 0);
  const medium = mine.reduce((sum, t) => sum + t.reviewFindings.medium, 0);
  const low = mine.reduce((sum, t) => sum + t.reviewFindings.low, 0);
  const unknownRuns = mine.filter(t => t.cost.unknown).length;
  const apiKnown = mine.filter(t => t.cost.apiMicrousd !== null);
  const subKnown = mine.filter(t => t.cost.subscriptionMicrousd !== null);
  return {
    arm,
    label: COMPARE_ARM_META[arm].label,
    runs: mine.length,
    passed,
    checksPassed,
    checksPassRate: mine.length === 0 ? 0 : Number((checksPassed / mine.length).toFixed(4)),
    findings: { high, medium, low, total: high + medium + low },
    medianWallMs: median(mine.map(t => t.wallMs)),
    totalWallMs: mine.reduce((sum, t) => sum + t.wallMs, 0),
    cost: {
      apiMicrousd: unknownRuns === mine.length || apiKnown.length === 0 ? null : apiKnown.reduce((s, t) => s + (t.cost.apiMicrousd ?? 0), 0),
      subscriptionMicrousd: unknownRuns === mine.length || subKnown.length === 0 ? null : subKnown.reduce((s, t) => s + (t.cost.subscriptionMicrousd ?? 0), 0),
      unknownRuns,
    },
  };
}

function invocationsForTrial(
  arm: CompareArm,
  trial: CompareTrialResult,
  billingByProvider: ReadonlyMap<string, Billing>,
): EvalDispatchRecord[] {
  if (trial.dispatches <= 0) return [];
  const primaryProvider = arm === "lead" ? ([...billingByProvider.keys()][0] ?? "claude") : COMPARE_ARM_META[arm].provider;
  const billing = billingByProvider.get(primaryProvider) ?? "api-key";
  const amount = trial.cost.apiMicrousd !== null && trial.cost.apiMicrousd > 0
    ? { kind: "api" as const, microusd: trial.cost.apiMicrousd }
    : billing === "subscription"
      ? { kind: "subscription" as const, reportedUsd: trial.cost.subscriptionMicrousd === null ? null : trial.cost.subscriptionMicrousd / 1_000_000 }
      : trial.cost.unknown || trial.cost.apiMicrousd === null
        ? { kind: "unknown" as const }
        : { kind: "api" as const, microusd: trial.cost.apiMicrousd };
  return [{
    kind: `${primaryProvider}:compare`,
    worldRef: `compare:${arm}:${trial.taskId}:${trial.n}`,
    recorded: true,
    amount,
    modelReported: trial.model,
  }];
}

export async function runLeadCompareEval(options: {
  mode?: CompareMode;
  arms?: readonly CompareArm[];
  cases?: readonly string[];
  k?: number;
  now?: () => Date;
  runner?: CompareArmRunner;
  real?: RealCompareAuth;
} = {}): Promise<LeadCompareReport> {
  const mode: CompareMode = options.mode ?? "scripted";
  const arms: CompareArm[] = options.arms && options.arms.length > 0 ? [...options.arms] : [...COMPARE_ARMS];
  const tasks = compareTasks(options.cases);
  const k = Math.max(1, Math.min(10, Math.trunc(options.k ?? 1)));
  const clock = options.now ?? (() => new Date());
  const exec = options.runner ?? (mode === "real" ? realCompareRunner : scriptedCompareRunner);

  let campaignId: string | undefined;
  const realAuth = options.real;
  if (mode === "real") {
    if (realAuth === undefined) {
      throw new CompareEvalRefusedError(
        "person-only",
        "Real head-to-head evals require an authorized person session (store, approver name, and password) via `toolroll evals compare --real --as <you> --token <password>`.",
      );
    }
    const version = realAuth.version ?? "0.0.0";
    const admitted = admitEvalCampaign(realAuth.store, {
      kind: "eval",
      canonical: false,
      manifestDigest: compareManifestDigest(tasks),
      buildDigest: realAuth.buildDigest ?? installedBuildDigest(version),
      version,
      k,
      sealed: {
        kind: "lead-compare",
        arms,
        tasks: tasks.map(t => ({ id: t.id, digest: compareTaskFingerprint(t) })),
        k,
        paidApproved: realAuth.paidApproved === true,
      },
      as: realAuth.as,
      token: realAuth.token,
      now: clock(),
    });
    if (!admitted.ok) {
      throw new CompareEvalRefusedError(admitted.reason, admitted.message);
    }
    campaignId = admitted.id;
  }

  const trials: CompareTrialResult[] = [];
  let campaignWhy: string | null = null;
  try {
    for (const task of tasks) {
      for (const arm of arms) {
        for (let n = 1; n <= k; n++) {
          if (mode === "real" && realAuth !== undefined && campaignId !== undefined) {
            const at = clock();
            const meta = COMPARE_ARM_META[arm];
            const providers = armProvidersFor(realAuth.store, arm);
            const billingByProvider = new Map<string, Billing>();
            let gateFailure: string | null = null;

            for (const entry of providers) {
              const live = liveTrialBilling(realAuth.store, entry.provider, realAuth);
              if (!live.ok) {
                gateFailure = `Blocked by spend settings: ${live.problem}`;
                break;
              }
              billingByProvider.set(entry.provider, live.billing);
            }

            if (gateFailure === null) {
              const paidProviders = providers.filter(entry => billingByProvider.get(entry.provider) === "api-key");
              if (paidProviders.length > 0 && realAuth.paidApproved !== true) {
                const names = paidProviders.map(p => p.provider).join(", ");
                gateFailure = `Blocked by spend settings: ${names} bills per use (API key) and paid eval spend is not approved. Pass --allow-paid to authorize paid models.`;
              }
            }

            if (gateFailure === null) {
              const agents = providers.map(entry => ({
                provider: entry.provider,
                billing: billingByProvider.get(entry.provider) ?? ("api-key" as const),
              }));
              forgetSpendCache(realAuth.store);
              const hold = realAuth.store.budgetGate(at)({
                project: null,
                person: realAuth.as,
                subagent: null,
                agents,
              });
              if (hold.over !== null) {
                gateFailure = `Blocked by budget limit: ${budgetHoldWords(hold, monthOf(at).name)}`;
              }
            }

            if (gateFailure === null) {
              for (const entry of providers) {
                if (billingByProvider.get(entry.provider) !== "subscription") continue;
                const planProblem = subscriptionPlanLimitProblem(realAuth.store, entry.provider, at);
                if (planProblem !== null) {
                  gateFailure = `Blocked by plan limit: ${planProblem}`;
                  break;
                }
              }
            }

            const startedAttempt = startEvalAttempt(realAuth.store, {
              campaign: campaignId,
              caseId: `${task.id}:${arm}`,
              caseVersion: compareTaskFingerprint(task),
              n,
              replaces: 0,
              modelPinned: providers[0]?.model ?? meta.defaultModel,
              now: at,
            });
            if (!startedAttempt.ok) {
              throw new CompareEvalRefusedError("campaign-stopped", startedAttempt.why);
            }

            if (gateFailure !== null) {
              const blocked: CompareTrialResult = {
                arm,
                taskId: task.id,
                n,
                provider: meta.provider,
                model: providers[0]?.model ?? meta.defaultModel,
                checksPassed: false,
                reviewFindings: { high: 0, medium: 0, low: 0, total: 0 },
                cost: { apiMicrousd: 0, subscriptionMicrousd: 0, unknown: false },
                wallMs: 0,
                dispatches: 0,
                outcome: "error",
                why: gateFailure,
              };
              recordEvalAttempt(realAuth.store, startedAttempt.attempt, {
                outcome: "error",
                why: gateFailure,
                modelReported: null,
                dispatches: 0,
                apiMicrousd: 0,
                subscriptionMicrousd: 0,
                usageUnknown: false,
                turns: 0,
                tokensIn: null,
                cacheRead: null,
                cacheWrite: null,
                tokensOut: null,
                toolCalls: null,
                wallMs: 0,
                invocations: [],
              }, clock());
              trials.push(blocked);
              continue;
            }

            const gateRoot = join(tmpdir(), `toolroll-cmp-gate-${randomUUID().slice(0, 8)}`);
            mkdirSync(gateRoot, { recursive: true, mode: 0o700 });
            openEvalGate(gateRoot, { v: 2, max: arm === "lead" ? 10 : 1 });
            let trial: CompareTrialResult;
            try {
              const res = await exec({ arm, task, n, mode, store: realAuth.store, gateDir: gateRoot, billingByProvider });
              const outcome: CompareTrialResult["outcome"] = res.outcome ?? (res.checksPassed && res.reviewFindings.high === 0 ? "pass" : "fail");
              trial = {
                arm,
                taskId: task.id,
                n,
                provider: res.provider,
                model: res.model,
                checksPassed: res.checksPassed,
                reviewFindings: res.reviewFindings,
                cost: res.cost,
                wallMs: res.wallMs,
                dispatches: res.dispatches,
                outcome,
                why: res.why,
              };
            } finally {
              rmSync(gateRoot, { recursive: true, force: true });
            }

            const invocations = invocationsForTrial(arm, trial, billingByProvider);
            recordEvalAttempt(realAuth.store, startedAttempt.attempt, {
              outcome: trial.outcome,
              why: trial.why,
              modelReported: trial.model,
              dispatches: trial.dispatches,
              apiMicrousd: trial.cost.apiMicrousd,
              subscriptionMicrousd: trial.cost.subscriptionMicrousd,
              usageUnknown: trial.cost.unknown,
              turns: null,
              tokensIn: null,
              cacheRead: null,
              cacheWrite: null,
              tokensOut: null,
              toolCalls: null,
              wallMs: trial.wallMs,
              invocations,
            }, clock());
            trials.push(trial);
            continue;
          }

          const res = await exec({ arm, task, n, mode });
          const outcome: CompareTrialResult["outcome"] = res.outcome ?? (res.checksPassed && res.reviewFindings.high === 0 ? "pass" : "fail");
          trials.push({
            arm,
            taskId: task.id,
            n,
            provider: res.provider,
            model: res.model,
            checksPassed: res.checksPassed,
            reviewFindings: res.reviewFindings,
            cost: res.cost,
            wallMs: res.wallMs,
            dispatches: res.dispatches,
            outcome,
            why: res.why,
          });
        }
      }
    }
  } catch (error) {
    campaignWhy = error instanceof Error ? error.message.slice(0, 200) : String(error);
    throw error;
  } finally {
    if (mode === "real" && realAuth !== undefined && campaignId !== undefined) {
      finishEvalCampaign(realAuth.store, campaignId, campaignWhy === null ? "complete" : "incomplete", campaignWhy, clock());
    }
  }

  const summary = Object.fromEntries(COMPARE_ARMS.map(arm => [arm, summarizeArm(arm, trials)])) as Record<CompareArm, CompareArmSummary>;
  const createdAt = clock().toISOString();
  return {
    version: 1,
    id: `cmp-${createdAt.replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomUUID().slice(0, 6)}`,
    ...(campaignId === undefined ? {} : { campaignId }),
    createdAt,
    mode,
    k,
    arms,
    tasks: tasks.map(t => t.id),
    summary,
    trials,
  };
}

const MAX_SAVED_REPORTS = 20;

export function compareReportsPath(databaseFile: string | null | undefined): string | null {
  if (!databaseFile || databaseFile === ":memory:") return null;
  return join(dirname(databaseFile), "lead-compare-evals.json");
}

/** Strictly read-only loader (never creates dirs/files; safe on every HTTP GET). */
export function loadCompareReports(filePath: string | null): LeadCompareReport[] {
  if (filePath === null || !existsSync(filePath)) return [];
  try {
    const stat = lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return [];
    const fd = openSync(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    let raw: string;
    try {
      raw = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
    const parsed = JSON.parse(raw) as { version?: unknown; reports?: unknown };
    if (parsed?.version !== 1 || !Array.isArray(parsed.reports)) return [];
    return parsed.reports.filter((r): r is LeadCompareReport => Boolean(r && typeof r === "object" && (r as LeadCompareReport).version === 1));
  } catch {
    return [];
  }
}

export function saveCompareReport(filePath: string, report: LeadCompareReport): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const existing = loadCompareReports(filePath).filter(one => one.id !== report.id);
  const next = [report, ...existing].slice(0, MAX_SAVED_REPORTS);
  const tmp = `${filePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  writeFileSync(tmp, JSON.stringify({ version: 1, reports: next }, null, 2), { mode: 0o600 });
  renameSync(tmp, filePath);
}

function formatCostSummary(cost: CompareArmSummary["cost"]): string {
  const parts: string[] = [];
  if (cost.apiMicrousd !== null && cost.apiMicrousd > 0) parts.push(`$${(cost.apiMicrousd / 1_000_000).toFixed(2)} API`);
  if (cost.subscriptionMicrousd !== null && cost.subscriptionMicrousd > 0) parts.push(`$${(cost.subscriptionMicrousd / 1_000_000).toFixed(2)} plan`);
  if (cost.unknownRuns > 0) parts.push(parts.length === 0 ? "cost unknown" : `${cost.unknownRuns} unknown`);
  return parts.length === 0 ? "$0.00" : parts.join(" · ");
}

function formatDurationMs(ms: number): string {
  if (ms < 1_000) return `${ms}ms`;
  const sec = Math.round(ms / 1_000);
  return sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m ${sec % 60}s`;
}

export function renderCompareReportLines(report: LeadCompareReport): string[] {
  const lines: string[] = [
    `Lead head-to-head eval (${report.mode}, ${report.tasks.length} tasks, k=${report.k}, ${report.id}):`,
  ];
  for (const arm of report.arms) {
    const s = report.summary[arm];
    const pct = Math.round(s.checksPassRate * 100);
    lines.push(
      `  ${s.label.padEnd(13)}  checks ${s.checksPassed}/${s.runs} (${pct}%)  findings ${s.findings.high}H/${s.findings.medium}M/${s.findings.low}L  median ${formatDurationMs(s.medianWallMs)}  ${formatCostSummary(s.cost)}`,
    );
  }
  return lines;
}

export function compareViewDataOf(reports: readonly LeadCompareReport[]): LeadCompareViewData | null {
  const latest = reports[0];
  if (latest === undefined) return null;
  return {
    id: latest.id,
    createdAt: latest.createdAt,
    mode: latest.mode,
    k: latest.k,
    taskCount: latest.tasks.length,
    arms: latest.arms.map(arm => {
      const s = latest.summary[arm];
      return {
        arm,
        label: s.label,
        passed: s.passed,
        runs: s.runs,
        checksSummary: `${s.checksPassed}/${s.runs} checks passed`,
        findingsSummary: s.findings.total === 0
          ? "0 findings"
          : `${s.findings.high} high · ${s.findings.medium} med · ${s.findings.low} low`,
        costSummary: formatCostSummary(s.cost),
        medianTime: formatDurationMs(s.medianWallMs),
      };
    }),
    tasks: latest.tasks.map(taskId => ({
      taskId,
      outcomes: latest.arms.map(arm => {
        const rows = latest.trials.filter(t => t.taskId === taskId && t.arm === arm);
        const ok = rows.filter(t => t.outcome === "pass").length;
        const highs = rows.reduce((sum, t) => sum + t.reviewFindings.high, 0);
        return `${COMPARE_ARM_META[arm].label}: ${ok}/${rows.length}${highs > 0 ? ` (${highs} high)` : ""}`;
      }).join(" · "),
    })),
  };
}
