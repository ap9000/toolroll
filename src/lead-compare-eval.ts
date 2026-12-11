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
import { closeSync, constants as fsConstants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolveRouteCandidates } from "./agentconfig.js";
import type { LeadCompareViewData } from "./browser/views/settings-types.js";
import { buildReviewOf } from "./build-review.js";
import { EVAL_GATE_ENV, evalGateOverLimit, evalGateSlots, evalGateSpendRefusal, openEvalGate, registerEvalSpendGate, takeEvalDispatch } from "./eval-gate.js";
import { evalCliEntry } from "./eval-world.js";
import { admitEvalCampaign, EVALS_ROOT, finishEvalCampaign, installedBuildDigest, recordEvalAttempt, startEvalAttempt, type EvalDispatchRecord } from "./evals.js";
import { run as execRun } from "./exec.js";
import { candidateReviewStanding } from "./findings.js";
import type { AuthMode } from "./keys.js";
import { modeDigestOf, modeTermsJson, presetTerms } from "./modes.js";
import { withoutLeadTokenEnv } from "./names.js";
import { ALL_CREDENTIAL_ENV } from "./provider.js";
import { register } from "./runner.js";
import { addApprover, approve, propose } from "./scope.js";
import { authorizeProviderSpend, billingOf, priceWork, type Billing } from "./spend.js";
import { chatTurnAccounting, forgetSpendCache, openStore, runAccounting, type Store } from "./store.js";
import { verificationEvidence } from "./verification-evidence.js";
import { PACKAGE_VERSION } from "./version.js";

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
  campaignId?: string;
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

type LeadWorldContext = {
  worldDir: string;
  worldDb: string;
  evidenceRoot: string;
  repo: string;
  pool: string;
  gateDir: string;
  workerName: string;
  workerToken: string;
  task: CompareTask;
  now: () => Date;
};

export type LeadWorldDriver = (context: LeadWorldContext) => Promise<void>;

export type CompareArmRunner = (input: {
  arm: CompareArm;
  task: CompareTask;
  n: number;
  mode: CompareMode;
  store?: Store;
  gateDir?: string;
  billingByProvider?: ReadonlyMap<string, Billing>;
  clock?: () => Date;
  realAuth?: RealCompareAuth;
  leadWorldDriver?: LeadWorldDriver;
}) => Promise<Omit<CompareTrialResult, "arm" | "taskId" | "n" | "outcome"> & {
  outcome?: CompareTrialResult["outcome"];
  invocations?: EvalDispatchRecord[];
}>;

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

type RoutePair = { provider: string; model: string };

type LeadWorldRoutes = {
  planRoutine: RoutePair;
  buildRoutine: RoutePair;
  reviewRoutine: RoutePair;
  repairRoutine: RoutePair | null;
  repairStrong: RoutePair | null;
  planStrong: RoutePair | null;
  buildStrong: RoutePair | null;
  buildLight: RoutePair | null;
  reviewStrong: RoutePair | null;
  planRoutineAlternates: RoutePair[];
  planStrongAlternates: RoutePair[];
};

/** Single source of truth for every provider/model copied into a real Lead compare world (routine, strong, light, repair, alternates). */
function leadWorldRoutesOf(hostStore: Store | undefined): LeadWorldRoutes {
  const cand = hostStore === undefined ? null : resolveRouteCandidates(hostStore, null);
  if (cand !== null && cand.ok) {
    const { plan, build, repair, review } = cand.candidates;
    return {
      planRoutine: { provider: plan.routine.provider, model: plan.routine.model },
      buildRoutine: { provider: build.routine.provider, model: build.routine.model },
      reviewRoutine: { provider: review.routine.provider, model: review.routine.model },
      repairRoutine: repair.routine === null ? null : { provider: repair.routine.provider, model: repair.routine.model },
      repairStrong: repair.strong === null ? null : { provider: repair.strong.provider, model: repair.strong.model },
      planStrong: plan.strong === null ? null : { provider: plan.strong.provider, model: plan.strong.model },
      buildStrong: build.strong === null ? null : { provider: build.strong.provider, model: build.strong.model },
      buildLight: build.light == null ? null : { provider: build.light.provider, model: build.light.model },
      reviewStrong: review.strong === null ? null : { provider: review.strong.provider, model: review.strong.model },
      planRoutineAlternates: (plan.alternates?.routine ?? []).map(a => ({ provider: a.provider, model: a.model })),
      planStrongAlternates: (plan.alternates?.strong ?? []).map(a => ({ provider: a.provider, model: a.model })),
    };
  }
  return {
    planRoutine: { provider: "claude", model: COMPARE_ARM_META.claude.defaultModel },
    buildRoutine: { provider: "claude", model: COMPARE_ARM_META.claude.defaultModel },
    reviewRoutine: { provider: "claude", model: "claude-opus-5-5" },
    repairRoutine: null,
    repairStrong: null,
    planStrong: null,
    buildStrong: null,
    buildLight: null,
    reviewStrong: null,
    planRoutineAlternates: [],
    planStrongAlternates: [],
  };
}

function armProvidersFor(store: Store, arm: CompareArm): RoutePair[] {
  if (arm !== "lead") {
    const meta = COMPARE_ARM_META[arm];
    return [{ provider: meta.provider, model: meta.defaultModel }];
  }
  const routes = leadWorldRoutesOf(store);
  const all: (RoutePair | null)[] = [
    routes.planRoutine,
    routes.buildRoutine,
    routes.reviewRoutine,
    routes.repairRoutine,
    routes.repairStrong,
    routes.planStrong,
    routes.buildStrong,
    routes.buildLight,
    routes.reviewStrong,
    ...routes.planRoutineAlternates,
    ...routes.planStrongAlternates,
  ];
  const out: RoutePair[] = [];
  for (const one of all) {
    if (one === null) continue;
    if (!out.some(existing => existing.provider === one.provider)) {
      out.push(one);
    }
  }
  return out.length > 0 ? out : [{ provider: "claude", model: COMPARE_ARM_META.claude.defaultModel }];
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

const HARDENED_EVAL_GIT_ARGS = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];
const HARDENED_EVAL_GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
};

function copyHostPhaseRouting(hostStore: Store | undefined, world: Store, at: Date): void {
  const routes = leadWorldRoutesOf(hostStore);
  world.setPhaseConfig("installation", "plan", routes.planRoutine.provider, routes.planRoutine.model, "eval", at);
  world.setPhaseConfig("installation", "build", routes.buildRoutine.provider, routes.buildRoutine.model, "eval", at);
  world.setPhaseConfig("installation", "review", routes.reviewRoutine.provider, routes.reviewRoutine.model, "eval", at);
  if (routes.repairRoutine !== null && (routes.repairRoutine.provider !== routes.buildRoutine.provider || routes.repairRoutine.model !== routes.buildRoutine.model)) {
    world.setPhaseConfig("installation", "repair", routes.repairRoutine.provider, routes.repairRoutine.model, "eval", at);
  }
  if (routes.repairStrong !== null) world.setPhaseTierConfig("installation", "repair", "strong", routes.repairStrong.provider, routes.repairStrong.model, "eval", at);
  if (routes.planStrong !== null) world.setPhaseTierConfig("installation", "plan", "strong", routes.planStrong.provider, routes.planStrong.model, "eval", at);
  if (routes.buildStrong !== null) world.setPhaseTierConfig("installation", "build", "strong", routes.buildStrong.provider, routes.buildStrong.model, "eval", at);
  if (routes.buildLight !== null) world.setPhaseTierConfig("installation", "build", "light", routes.buildLight.provider, routes.buildLight.model, "eval", at);
  if (routes.reviewStrong !== null) world.setPhaseTierConfig("installation", "review", "strong", routes.reviewStrong.provider, routes.reviewStrong.model, "eval", at);
  for (const alt of routes.planRoutineAlternates) {
    world.setPhaseTierAlternate("installation", "plan", "routine", alt.provider, alt.model, "eval", at);
  }
  for (const alt of routes.planStrongAlternates) {
    world.setPhaseTierAlternate("installation", "plan", "strong", alt.provider, alt.model, "eval", at);
  }
}

function seedLeadCompareWorld(
  hostStore: Store | undefined,
  task: CompareTask,
  worldDir: string,
  at: Date,
): { repo: string; pool: string; worldDb: string; evidenceRoot: string; workerName: string; workerToken: string; workerTokenFile: string } {
  const repo = join(worldDir, "repo");
  const pool = join(worldDir, "pool");
  const stateDir = join(worldDir, "toolroll");
  const worldDb = join(stateDir, "orders.db");
  const evidenceRoot = join(stateDir, "evidence");
  const workerTokenFile = join(stateDir, "worker-token");
  mkdirSync(repo, { recursive: true, mode: 0o700 });
  mkdirSync(pool, { recursive: true, mode: 0o700 });
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  for (const [rel, content] of Object.entries(task.fixture)) {
    const full = join(repo, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, { mode: 0o600 });
  }
  const gitEnv = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", ...HARDENED_EVAL_GIT_ENV };
  for (const args of [
    ["init", "-q", "-b", "main"],
    ["config", "user.name", "Toolroll eval"],
    ["config", "user.email", "eval@toolroll.invalid"],
    ["config", "user.useConfigOnly", "true"],
    ["add", "."],
    ["commit", "-q", "-m", `Compare eval fixture ${task.id}`],
  ]) {
    execFileSync("git", [...HARDENED_EVAL_GIT_ARGS, ...args], { cwd: repo, env: gitEnv });
  }

  const world = openStore(worldDb);
  try {
    const added = addApprover(world, "eval", at);
    if (!added.ok) throw new Error(`failed to seed eval approver: ${added.reason}`);
    const workerName = "worker";
    const reg = register(world, { name: workerName, host: "eval", capacity: 4, repos: [repo], now: at });
    copyHostPhaseRouting(hostStore, world, at);

    // Hands-off mode + automatic review switch so Lead orchestration runs builds, real automatic reviews,
    // send-back revisions, and final reviews end-to-end inside this isolated world.
    const terms = presetTerms("hands-off", new Date(at.getTime() + 86_400_000).toISOString());
    world.signMode({
      repo,
      name: "hands-off",
      termsJson: modeTermsJson(terms),
      digest: modeDigestOf(terms),
      signedBy: "eval",
      absoluteExpiry: terms.absoluteExpiry,
      publication: terms.publication,
    }, at);
    world.setReviewSwitch(repo, true, "eval", at);
    world.setVerifyCommand({ repo, command: task.verifyCmd, timeoutMs: 120_000, approvedBy: "eval" }, new Date(at.getTime() - 60_000));

    const hostDbFile = hostStore?.databaseFile() ?? null;
    const denyPaths = [
      EVALS_ROOT.replace(/\/$/, ""),
      ...(hostDbFile !== null && hostDbFile !== "" && hostDbFile !== ":memory:" ? [dirname(hostDbFile)] : []),
    ];
    world.setProjectSandbox(repo, { readDeny: denyPaths, machLookup: [] }, "eval", at);

    // File and approve the task under an active Lead owner.
    world.createTask({ id: "work", title: task.title }, at);
    const ref = world.lookupRef("work")!;
    world.placeTask(ref.id, repo);
    world.handle.prepare("INSERT INTO team_lead (id, name, instructions, status, created_by, created_at) VALUES ('lead-eval', 'Lead', 'Orchestrate task delivery and review.', 'active', 'eval', ?)").run(at.toISOString());
    world.handle.prepare("INSERT INTO team_task_owner (task_ref, lead, changed_by, changed_at) VALUES (?, 'lead-eval', 'eval', ?)").run(ref.id, at.toISOString());
    propose(world, {
      taskId: "work",
      goal: task.goal,
      touches: Object.keys(task.fixture),
      acceptance: [{ id: "c1", statement: task.goal, how: null, evidence: ["check"] }],
      now: at,
    });
    const scope = world.getScope("work");
    if (scope === null) throw new Error("failed to create eval world scope");
    const approved = approve(world, "work", "eval", at, scope.digest, added.token);
    if (!approved.ok) throw new Error(`failed to approve eval world task: ${approved.reason}`);

    writeFileSync(workerTokenFile, reg.token, { mode: 0o600 });
    return { repo, pool, worldDb, evidenceRoot, workerName, workerToken: reg.token, workerTokenFile };
  } finally {
    world.close();
  }
}

async function defaultLeadWorldDriver(ctx: LeadWorldContext, workerTokenFile: string): Promise<void> {
  const cli = evalCliEntry();
  const keep = ["PATH", "HOME", "USER", "LOGNAME", "LANG", "SHELL", "TMPDIR"];
  const childEnv = withoutLeadTokenEnv({
    ...Object.fromEntries(keep.flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]!]])),
    XDG_CONFIG_HOME: join(ctx.worldDir, "config"),
    [EVAL_GATE_ENV]: ctx.gateDir,
  });
  const deadline = Date.now() + 8 * 60_000;
  for (let round = 0; round < 6 && Date.now() < deadline; round++) {
    const remainingMs = Math.max(10_000, deadline - Date.now());
    await execRun(
      cli.file,
      [
        ...cli.args, "watch",
        "--runner", ctx.workerName,
        "--token-file", workerTokenFile,
        "--repo", ctx.repo,
        "--pool", ctx.pool,
        "--for", "2000",
        "--tick-every", "200",
        "--reconcile-every", "1000",
        "--bridge-every", "3600000",
        "--db", ctx.worldDb,
        "--json",
      ],
      { cwd: ctx.worldDir, env: childEnv, timeoutMs: remainingMs, maxBuffer: 4 * 1024 * 1024 },
    );
    if (evalGateOverLimit(ctx.gateDir) || evalGateSpendRefusal(ctx.gateDir) !== null) break;
    const world = openStore(ctx.worldDb);
    try {
      const openTasks = Number(world.handle.prepare("SELECT COUNT(*) AS n FROM task WHERE state IN ('queued','running')").get()?.["n"] ?? 0);
      const openReviews = world.openReviewRequests().length;
      if (openTasks === 0 && openReviews === 0) break;
    } finally {
      world.close();
    }
  }
}

function collectLeadWorldTrial(
  worldDb: string,
  evidenceRoot: string,
  gateDir: string,
  task: CompareTask,
  n: number,
  startedMs: number,
): Omit<CompareTrialResult, "arm" | "taskId" | "n" | "outcome"> & {
  outcome: CompareTrialResult["outcome"];
  invocations: EvalDispatchRecord[];
} {
  const meta = COMPARE_ARM_META.lead;
  const world = openStore(worldDb);
  try {
    const slots = evalGateSlots(gateDir);
    const runs = world.handle.prepare(
      "SELECT id, task_ref, role, provider, model, outcome, head_revision, base_revision, scope_digest FROM run WHERE provider_started_at IS NOT NULL ORDER BY id ASC",
    ).all() as {
      id: number; task_ref: number; role: string; provider: string; model: string | null;
      outcome: string | null; head_revision: string | null; base_revision: string | null; scope_digest: string | null;
    }[];
    const runSlots = new Set((slots ?? []).filter(s => s.kind.startsWith("run:")).map(s => s.kind));
    const chatSlots = (slots ?? []).filter(s => !s.kind.startsWith("run:"));

    const invocations: EvalDispatchRecord[] = [];
    let unaccounted = slots === null;
    for (const run of runs) {
      const read = runAccounting(world, Number(run.id));
      if (!runSlots.has(`run:${Number(run.id)}`)) unaccounted = true;
      invocations.push({
        kind: `${String(run.provider)}:${String(run.role)}`,
        worldRef: `compare:lead:${task.id}:${n}:run:${Number(run.id)}`,
        recorded: true,
        amount: read?.amount ?? { kind: "unknown" },
        modelReported: read?.modelReported ?? run.model,
      });
    }
    const chats = world.handle.prepare(
      "SELECT id FROM chat_turn WHERE state IN ('running','answered','failed') ORDER BY id ASC",
    ).all().map(r => Number(r["id"]));
    for (const id of chats) {
      const read = chatTurnAccounting(world, id);
      invocations.push({
        kind: "claude:lead",
        worldRef: `compare:lead:${task.id}:${n}:chat:${id}`,
        recorded: true,
        amount: read?.amount ?? { kind: "unknown" },
        modelReported: read?.modelReported ?? null,
      });
    }
    if (chats.length > chatSlots.length) unaccounted = true;
    for (const slot of slots ?? []) {
      if (!slot.kind.startsWith("run:")) continue;
      const runId = Number(slot.kind.slice(4));
      if (Number.isSafeInteger(runId) && world.handle.prepare("SELECT 1 FROM run WHERE id = ?").get(runId) !== undefined) continue;
      invocations.push({ kind: "unrecorded", worldRef: `compare:lead:${task.id}:${n}:slot:${slot.n}`, recorded: false, amount: { kind: "unknown" }, modelReported: null });
      unaccounted = true;
    }
    for (const slot of chatSlots.slice(chats.length)) {
      invocations.push({ kind: "unrecorded", worldRef: `compare:lead:${task.id}:${n}:slot:${slot.n}`, recorded: false, amount: { kind: "unknown" }, modelReported: null });
      unaccounted = true;
    }

    const dispatches = slots === null ? invocations.length : Math.max(invocations.length, slots.length);
    const overLimit = evalGateOverLimit(gateDir);
    const spendRefusal = evalGateSpendRefusal(gateDir);
    const moneyUnknown = unaccounted || invocations.some(i => i.amount.kind === "unknown");
    const subUnknown = invocations.some(i => i.amount.kind === "subscription" && i.amount.reportedUsd === null);
    const apiMicrousd = moneyUnknown
      ? null
      : invocations.reduce((sum, i) => sum + (i.amount.kind === "api" ? i.amount.microusd : 0), 0);
    const subscriptionMicrousd = moneyUnknown || subUnknown
      ? null
      : invocations.reduce((sum, i) => sum + (i.amount.kind === "subscription" && i.amount.reportedUsd !== null ? Math.round(i.amount.reportedUsd * 1_000_000) : 0), 0);
    const cost: CompareTrialCost = {
      apiMicrousd,
      subscriptionMicrousd,
      unknown: moneyUnknown || subUnknown,
    };

    const latestBuild = world.handle.prepare(
      "SELECT id, task_ref, head_revision, base_revision, scope_digest FROM run WHERE role IN ('builder','repair') AND outcome = 'built' ORDER BY id DESC LIMIT 1",
    ).get() as { id: number; task_ref: number; head_revision: string | null; base_revision: string | null; scope_digest: string | null } | undefined;

    if (latestBuild === undefined) {
      return {
        provider: meta.provider,
        model: meta.defaultModel,
        checksPassed: false,
        reviewFindings: { high: 0, medium: 0, low: 0, total: 0 },
        cost,
        wallMs: Math.max(1, Date.now() - startedMs),
        dispatches,
        outcome: spendRefusal !== null || dispatches === 0 ? "error" : "fail",
        why: spendRefusal ?? (dispatches === 0 ? "Lead orchestration did not start any run" : "Lead orchestration ended without a built commit"),
        invocations,
      };
    }

    const buildRunId = Number(latestBuild.id);
    let checksPassed = false;
    try {
      const gate = verificationEvidence(world, evidenceRoot, buildRunId);
      if (gate.ok && gate.bytes !== null) {
        const receipt = JSON.parse(gate.bytes) as { result?: { ran?: unknown; exitCode?: unknown } };
        checksPassed = receipt.result?.ran === true && receipt.result.exitCode === 0;
      }
    } catch {
      checksPassed = false;
    }

    const latestTaskId = world.externalIdFor(Number(latestBuild.task_ref));
    const head = latestBuild.head_revision ?? latestBuild.base_revision ?? null;
    const scopeDigest = latestBuild.scope_digest ?? (latestTaskId === null ? null : world.getScope(latestTaskId)?.digest ?? null);
    const review = buildReviewOf(world, buildRunId);
    const standing = candidateReviewStanding(world, buildRunId, head, scopeDigest);
    const high = Math.max(review?.high.length ?? 0, standing.unresolvedBlockers.length);
    const medium = (review?.followUps ?? []).filter(f => f.severity === "MEDIUM").length;
    const low = (review?.followUps ?? []).filter(f => f.severity === "LOW").length;
    const reviewFindings: CompareFindings = { high, medium, low, total: high + medium + low };

    let outcome: CompareTrialResult["outcome"];
    let why: string | null = null;
    if (unaccounted) {
      outcome = "error";
      why = "a provider dispatch and the Lead world's records did not agree";
    } else if (spendRefusal !== null) {
      outcome = "error";
      why = spendRefusal;
    } else if (overLimit) {
      outcome = "fail";
      why = "Lead orchestration exceeded its dispatch limit";
    } else if (!checksPassed) {
      outcome = "fail";
      why = "verification checks did not pass";
    } else if (high > 0) {
      outcome = "fail";
      why = `${high} unresolved high review finding${high === 1 ? "" : "s"}`;
    } else if (!standing.passed) {
      outcome = "fail";
      why = standing.final?.reason ?? review?.reason ?? `review standing ${standing.reviewState}`;
    } else {
      outcome = "pass";
      why = null;
    }

    const modelsUsed = [...new Set(runs.map(r => r.model).filter((m): m is string => m !== null && m !== ""))];
    return {
      provider: meta.provider,
      model: modelsUsed.length > 0 ? modelsUsed.join("+") : meta.defaultModel,
      checksPassed,
      reviewFindings,
      cost,
      wallMs: Math.max(1, Date.now() - startedMs),
      dispatches,
      outcome,
      why,
      invocations,
    };
  } finally {
    world.close();
  }
}

async function runLeadOrchestratedTrial(input: {
  task: CompareTask;
  n: number;
  store?: Store;
  realAuth?: RealCompareAuth;
  clock: () => Date;
  leadWorldDriver?: LeadWorldDriver;
}): Promise<Omit<CompareTrialResult, "arm" | "taskId" | "n" | "outcome"> & {
  outcome: CompareTrialResult["outcome"];
  invocations: EvalDispatchRecord[];
}> {
  const started = Date.now();
  const rawWorldDir = join(tmpdir(), `toolroll-compare-lead-${input.task.id}-${randomUUID().slice(0, 8)}`);
  mkdirSync(rawWorldDir, { recursive: true, mode: 0o700 });
  const worldDir = realpathSync(rawWorldDir);
  let unregisterSpendGate: (() => void) | null = null;
  try {
    const seeded = seedLeadCompareWorld(input.store, input.task, worldDir, input.clock());
    // Place the eval dispatch gate inside the world's fenced `toolroll/` state directory (denied to build agents)
    // and bind it to live host spend authorization + this world's DB so EVERY invocation checks live billing,
    // paid-model approval, and uncached host + in-trial budgets immediately before spawning any provider.
    const gateDir = join(worldDir, "toolroll", "eval-gate");
    mkdirSync(gateDir, { recursive: true, mode: 0o700 });
    const hostStore = input.realAuth?.store ?? input.store;
    const hostDbFile = hostStore?.databaseFile() ?? null;
    const spend = input.realAuth === undefined
      ? undefined
      : {
          hostDb: hostDbFile !== null && hostDbFile !== "" ? hostDbFile : ":memory:",
          worldDb: seeded.worldDb,
          person: input.realAuth.as,
          paidApproved: input.realAuth.paidApproved === true,
        };
    openEvalGate(gateDir, { v: 2, max: 10, ...(spend === undefined ? {} : { spend }) });
    if (input.realAuth !== undefined) {
      const auth = input.realAuth;
      unregisterSpendGate = registerEvalSpendGate(gateDir, {
        hostDb: auth.store.raw(),
        worldDbPath: seeded.worldDb,
        person: auth.as,
        paidApproved: auth.paidApproved === true,
        ...(auth.authModeOf === undefined ? {} : { authModeOf: p => auth.authModeOf!(p) }),
        ...(auth.billingOf === undefined ? {} : { billingOf: auth.billingOf }),
      });
    }
    const ctx: LeadWorldContext = {
      worldDir,
      worldDb: seeded.worldDb,
      evidenceRoot: seeded.evidenceRoot,
      repo: seeded.repo,
      pool: seeded.pool,
      gateDir,
      workerName: seeded.workerName,
      workerToken: seeded.workerToken,
      task: input.task,
      now: input.clock,
    };
    if (input.leadWorldDriver !== undefined) {
      await input.leadWorldDriver(ctx);
    } else {
      await defaultLeadWorldDriver(ctx, seeded.workerTokenFile);
    }
    return collectLeadWorldTrial(seeded.worldDb, seeded.evidenceRoot, gateDir, input.task, input.n, started);
  } finally {
    unregisterSpendGate?.();
    rmSync(worldDir, { recursive: true, force: true });
  }
}

/** Opt-in real runner: Lead arm runs Toolroll's real orchestration + review world; standalone arms run their CLI in an isolated repo under the eval dispatch gate. */
const realCompareRunner: CompareArmRunner = async ({ arm, task, n, store, gateDir, billingByProvider, clock, realAuth, leadWorldDriver }) => {
  if (arm === "lead") {
    return await runLeadOrchestratedTrial({
      task,
      n,
      ...(store === undefined ? {} : { store }),
      ...(realAuth === undefined ? {} : { realAuth }),
      clock: clock ?? (() => new Date()),
      ...(leadWorldDriver === undefined ? {} : { leadWorldDriver }),
    });
  }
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
    execFileSync("git", [...HARDENED_EVAL_GIT_ARGS, "init", "-q"], { cwd: work, env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", ...HARDENED_EVAL_GIT_ENV } });
    execFileSync("git", [...HARDENED_EVAL_GIT_ARGS, "add", "."], { cwd: work, env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", ...HARDENED_EVAL_GIT_ENV } });
    execFileSync("git", [...HARDENED_EVAL_GIT_ARGS, "commit", "-qm", "fixture"], {
      cwd: work,
      env: {
        PATH: process.env["PATH"] ?? "/usr/bin:/bin",
        ...HARDENED_EVAL_GIT_ENV,
        GIT_AUTHOR_NAME: "eval",
        GIT_AUTHOR_EMAIL: "eval@example.com",
        GIT_COMMITTER_NAME: "eval",
        GIT_COMMITTER_EMAIL: "eval@example.com",
      },
    });
    const prompt = `Task: ${task.title}\nGoal: ${task.goal}\nRun ${task.verifyCmd} after editing.`;
    const binary = arm === "codex" ? "codex" : arm === "neon" ? "agy" : "claude";
    const provider = meta.provider;
    if (gateDir !== undefined) {
      const slot = takeEvalDispatch(`${provider}:compare`, { [EVAL_GATE_ENV]: gateDir }, clock?.() ?? new Date(), provider);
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
  leadWorldDriver?: LeadWorldDriver;
  buildIdentity?: Partial<CompareBuildIdentity>;
} = {}): Promise<LeadCompareReport> {
  const mode: CompareMode = options.mode ?? "scripted";
  const arms: CompareArm[] = options.arms && options.arms.length > 0 ? [...options.arms] : [...COMPARE_ARMS];
  const tasks = compareTasks(options.cases);
  const taskDefinitionDigest = compareManifestDigest(tasks);
  const taskDigests: Record<string, string> = Object.fromEntries(tasks.map(t => [t.id, compareTaskDigest(t)]));
  const k = Math.max(1, Math.min(10, Math.trunc(options.k ?? 1)));
  const clock = options.now ?? (() => new Date());
  const exec = options.runner ?? (mode === "real" ? realCompareRunner : scriptedCompareRunner);

  let campaignId: string | undefined;
  const realAuth = options.real;
  const effectiveVersion = options.buildIdentity?.version ?? realAuth?.version ?? PACKAGE_VERSION;
  const effectiveBuildDigest = options.buildIdentity?.buildDigest ?? realAuth?.buildDigest;
  const buildIdentity = resolveCompareBuildIdentity({
    ...options.buildIdentity,
    version: effectiveVersion,
    ...(effectiveBuildDigest === undefined ? {} : { buildDigest: effectiveBuildDigest }),
  });
  if (mode === "real") {
    if (realAuth === undefined) {
      throw new CompareEvalRefusedError(
        "person-only",
        "Real head-to-head evals require an authorized person session (store, approver name, and password) via `toolroll evals compare --real --as <you> --token <password>`.",
      );
    }
    const version = buildIdentity.version;
    const admitted = admitEvalCampaign(realAuth.store, {
      kind: "eval",
      canonical: false,
      manifestDigest: taskDefinitionDigest,
      buildDigest: buildIdentity.buildDigest ?? installedBuildDigest(version),
      version,
      k,
      sealed: {
        kind: "lead-compare",
        arms,
        tasks: tasks.map(t => ({ id: t.id, digest: taskDigests[t.id] })),
        taskDefinitionDigest,
        buildIdentity,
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

            forgetSpendCache(realAuth.store);
            for (const entry of providers) {
              const auth = authorizeProviderSpend(realAuth.store.raw(), {
                provider: entry.provider,
                paidApproved: realAuth.paidApproved === true,
                project: null,
                person: realAuth.as,
                subagent: null,
                now: at,
                checkPlanLimits: true,
                ...(realAuth.authModeOf === undefined ? {} : { authModeOf: p => realAuth.authModeOf!(p) }),
                ...(realAuth.billingOf === undefined ? {} : { billingOf: realAuth.billingOf }),
              });
              if (!auth.ok) {
                gateFailure = auth.message;
                break;
              }
              billingByProvider.set(entry.provider, auth.billing);
            }

            const startedAttempt = startEvalAttempt(realAuth.store, {
              campaign: campaignId,
              caseId: `${task.id}:${arm}`,
              caseVersion: taskDigests[task.id]!,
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
            const hostDbFile = realAuth.store.databaseFile();
            openEvalGate(gateRoot, {
              v: 2,
              max: arm === "lead" ? 10 : 1,
              spend: {
                hostDb: hostDbFile !== null && hostDbFile !== "" ? hostDbFile : ":memory:",
                person: realAuth.as,
                paidApproved: realAuth.paidApproved === true,
              },
            });
            const unregisterRootGate = registerEvalSpendGate(gateRoot, {
              hostDb: realAuth.store.raw(),
              person: realAuth.as,
              paidApproved: realAuth.paidApproved === true,
              ...(realAuth.authModeOf === undefined ? {} : { authModeOf: p => realAuth.authModeOf!(p) }),
              ...(realAuth.billingOf === undefined ? {} : { billingOf: realAuth.billingOf }),
            });
            let trial: CompareTrialResult;
            let trialInvocations: EvalDispatchRecord[] | undefined;
            try {
              const res = await exec({
                arm,
                task,
                n,
                mode,
                store: realAuth.store,
                gateDir: gateRoot,
                billingByProvider,
                clock,
                realAuth,
                ...(options.leadWorldDriver === undefined ? {} : { leadWorldDriver: options.leadWorldDriver }),
              });
              const outcome: CompareTrialResult["outcome"] = res.outcome ?? (res.checksPassed && res.reviewFindings.high === 0 ? "pass" : "fail");
              trialInvocations = res.invocations;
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
              unregisterRootGate();
              rmSync(gateRoot, { recursive: true, force: true });
            }

            const invocations = trialInvocations ?? invocationsForTrial(arm, trial, billingByProvider);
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
