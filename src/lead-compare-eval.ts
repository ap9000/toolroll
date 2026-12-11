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
 *  - `real`: disabled for this release until spend gating is redesigned (refuses with `CompareEvalRefusedError`).
 */
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants as fsConstants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { LeadCompareViewData } from "./browser/views/settings-types.js";
import { PACKAGE_VERSION } from "./version.js";

export const REAL_COMPARE_DISABLED_MESSAGE = "real-mode comparisons are disabled until spend gating is redesigned";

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

export type CompareBuildIdentity = {
  version: string;
  gitSha: string | null;
  dirty: boolean | null;
  buildDigest?: string;
};

export type LeadCompareReport = {
  version: 1;
  id: string;
  createdAt: string;
  mode: CompareMode;
  k: number;
  arms: CompareArm[];
  tasks: string[];
  taskDefinitionDigest: string;
  taskDigests: Record<string, string>;
  buildIdentity: CompareBuildIdentity;
  summary: Record<CompareArm, CompareArmSummary>;
  trials: CompareTrialResult[];
};

export type CompareArmRunner = (input: {
  arm: CompareArm;
  task: CompareTask;
  n: number;
  mode: "scripted";
}) => Promise<Omit<CompareTrialResult, "arm" | "taskId" | "n" | "outcome"> & {
  outcome?: CompareTrialResult["outcome"];
}>;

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

/** Deterministic SHA-256 digest of a single compare task's exact definition (metadata + sorted fixture files). */
export function compareTaskDigest(task: CompareTask): string {
  const sortedFixture = Object.entries(task.fixture).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return createHash("sha256")
    .update(JSON.stringify({ id: task.id, title: task.title, goal: task.goal, verifyCmd: task.verifyCmd, fixture: sortedFixture }))
    .digest("hex");
}

function compareManifestDigest(tasks: readonly CompareTask[]): string {
  const ordered = [...tasks].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return createHash("sha256")
    .update(JSON.stringify(ordered.map(t => [t.id, compareTaskDigest(t)])))
    .digest("hex");
}

const HARDENED_EVAL_GIT_ARGS = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];
const HARDENED_EVAL_GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
};

function resolveCompareBuildIdentity(override?: Partial<CompareBuildIdentity>): CompareBuildIdentity {
  const version = override?.version ?? PACKAGE_VERSION;
  let gitSha: string | null = override?.gitSha ?? null;
  let dirty: boolean | null = override?.dirty ?? null;
  if (override?.gitSha === undefined) {
    try {
      const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
      const gitEnv = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", ...HARDENED_EVAL_GIT_ENV };
      const head = execFileSync("git", ["-C", repoRoot, ...HARDENED_EVAL_GIT_ARGS, "rev-parse", "--verify", "HEAD"], {
        encoding: "utf8",
        env: gitEnv,
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      if (/^[0-9a-f]{40,64}$/.test(head)) {
        gitSha = head;
        if (override?.dirty === undefined) {
          const status = execFileSync("git", ["-C", repoRoot, ...HARDENED_EVAL_GIT_ARGS, "status", "--porcelain"], {
            encoding: "utf8",
            env: gitEnv,
            stdio: ["ignore", "pipe", "pipe"],
          });
          dirty = status.trim().length > 0;
        }
      }
    } catch {
      gitSha = null;
      dirty = null;
    }
  }
  return {
    version,
    gitSha,
    dirty,
    ...(override?.buildDigest === undefined ? {} : { buildDigest: override.buildDigest }),
  };
}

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

export async function runLeadCompareEval(options: {
  mode?: CompareMode;
  arms?: readonly CompareArm[];
  cases?: readonly string[];
  k?: number;
  now?: () => Date;
  runner?: CompareArmRunner;
  buildIdentity?: Partial<CompareBuildIdentity>;
} = {}): Promise<LeadCompareReport> {
  const mode: CompareMode = options.mode ?? "scripted";
  if (mode !== "scripted") {
    throw new CompareEvalRefusedError("disabled", REAL_COMPARE_DISABLED_MESSAGE);
  }
  const arms: CompareArm[] = options.arms && options.arms.length > 0 ? [...options.arms] : [...COMPARE_ARMS];
  const tasks = compareTasks(options.cases);
  const taskDefinitionDigest = compareManifestDigest(tasks);
  const taskDigests: Record<string, string> = Object.fromEntries(tasks.map(t => [t.id, compareTaskDigest(t)]));
  const k = Math.max(1, Math.min(10, Math.trunc(options.k ?? 1)));
  const clock = options.now ?? (() => new Date());
  const exec = options.runner ?? scriptedCompareRunner;
  const buildIdentity = resolveCompareBuildIdentity(options.buildIdentity);

  const trials: CompareTrialResult[] = [];
  for (const task of tasks) {
    for (const arm of arms) {
      for (let n = 1; n <= k; n++) {
        const res = await exec({ arm, task, n, mode: "scripted" });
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

  const summary = Object.fromEntries(COMPARE_ARMS.map(arm => [arm, summarizeArm(arm, trials)])) as Record<CompareArm, CompareArmSummary>;
  const createdAt = clock().toISOString();
  return {
    version: 1,
    id: `cmp-${createdAt.replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomUUID().slice(0, 6)}`,
    createdAt,
    mode: "scripted",
    k,
    arms,
    tasks: tasks.map(t => t.id),
    taskDefinitionDigest,
    taskDigests,
    buildIdentity,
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
  const buildTag = report.buildIdentity
    ? `, v${report.buildIdentity.version}${report.buildIdentity.gitSha ? `@${report.buildIdentity.gitSha.slice(0, 8)}${report.buildIdentity.dirty ? "-dirty" : ""}` : ""}`
    : "";
  const taskTag = report.taskDefinitionDigest ? `, tasks:${report.taskDefinitionDigest.slice(0, 12)}` : "";
  const lines: string[] = [
    `Lead head-to-head eval (${report.mode}, ${report.tasks.length} tasks, k=${report.k}${buildTag}${taskTag}, ${report.id}):`,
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
