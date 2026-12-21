/**
 * Turbo Mode: policy-gated auto-approvals (RM-TURBO-MODE).
 *
 * Manual is the default and the only mode a fresh install has. A person turns Turbo on from their own browser session
 * with their password typed now, and writes the criteria that say which surfaces may be approved without them, per
 * project. `evaluateTurboApproval` is the one pure decision: it checks the unbreakable hard stops first, so no mode
 * and no criterion can ever auto-approve a gate change, an instruction or auth/security file, a force-push or a push
 * to main, or a spend-limit breach. Anything it does not allow stays in the person's Decision Queue.
 *
 * State, criteria and the audit feed live in the append-only action ledger (never pruned, no schema change), and every
 * auto-approval, pause and undo is also recorded as a project-memory decision with its criterion and reason.
 */
import { currentActor, withActor } from "./actor.js";
import { activeRemote } from "./remote-run.js";
import { listDecisions, recordDecision } from "./project-memory.js";
import type { Store } from "./store.js";

export const TURBO_SURFACES = ["roadmap_triage", "page_doc_update", "release_batch_start", "low_risk_pr_merge"] as const;
export type TurboSurface = (typeof TURBO_SURFACES)[number];
export const TURBO_SURFACE_LABELS: Readonly<Record<TurboSurface, string>> = {
  roadmap_triage: "Roadmap triage",
  page_doc_update: "Page and doc updates",
  release_batch_start: "Release batch start",
  low_risk_pr_merge: "Low-risk PR merge",
};

export type TurboMode = "manual" | "turbo";
/** One human-authored criterion: this project, this surface, this label. */
export type TurboCriterion = { id: string; repo: string; surface: TurboSurface; label: string };

const MODE_ACTION = "turbo mode";
const CRITERIA_ACTION = "turbo criteria";
const APPROVED_ACTION = "turbo auto-approved";
const PAUSED_ACTION = "turbo paused";
const UNDONE_ACTION = "turbo undone";
const MAX_CRITERIA = 100;
const MAX_LABEL = 80;

/** The judges listed in scripts/gate-files.json, kept here so the evaluator stays pure; a test holds the two equal. */
export const TURBO_GATE_PATHS: readonly string[] = [
  "scripts/gate-files.json", "scripts/gate-changes.mjs", "scripts/guard-checks.mjs", ".github/workflows/**",
  "src/ci-workflow.test.ts", "src/release.ts", "src/release-stops.ts", "src/release-supervise.ts", "src/heal-stops.ts",
  "scripts/ci-shards.mjs", "scripts/ci-no-skips.mjs", "scripts/ci-scope.mjs", "scripts/ci-reuse.mjs", "scripts/ci-native-wait.mjs",
  "scripts/release-verify.mjs", "scripts/package-reuse.mjs", "vitest.config.ts", "test/destinations.json",
  "src/team-substrate.test.ts", "src/server/password-policy.test.ts", "src/password-freshness.test.ts",
  "src/server/adapter-inventory.test.ts", "test/perf/*ceilings.json", "test/click-path-ceilings.json", "scripts/clean-baseline.json",
  "scripts/settings-journey/allowlist.json", "test/fixtures/engine-api/**", "test/timings.json",
  "tui/crates/toolroll-tui/tests/snapshots/**",
];

/** Budget and ceiling files that are not all in the gate list but decide how strict the gates are. */
const CEILING_PATHS: readonly string[] = [
  "scripts/speed-budget.mjs", "scripts/wire-budgets.json", "scripts/wire-report.mjs", "knip.json", "knip.jsonc",
  "scripts/clean-gates.mjs", "test/perf/*ceilings.json", "test/click-path-ceilings.json",
];

/** Instruction files, auth, the password gate and security boundaries. */
const PROTECTED_PATHS: readonly string[] = [
  "AGENTS.md", "**/AGENTS.md", "CLAUDE.md", "**/CLAUDE.md", "SECURITY.md", "**/SECURITY.md",
  "src/password*", "src/**/password*", "src/auth*", "src/**/auth*", "src/**/*auth*", "src/**/*oauth*", "src/approval-password*",
  "src/local-owner*", "src/server/guards*", "src/csrf*", "src/server/csrf*", "src/session*", "src/server/session*",
  "src/api-tokens*", "src/person-proof*", "src/passkey*", "src/**/passkey*", "src/turbo-mode*", "install.sh",
  ".github/**", "scripts/install*",
];

/** A path as rules compare it: forward slashes, no leading ./, lower case. A path that climbs out never matches a rule,
 * so it is treated as protected. */
function normalPath(path: string): string | null {
  const parts: string[] = [];
  for (const part of path.trim().replace(/\\/g, "/").split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") return null;
    parts.push(part);
  }
  return parts.join("/").toLowerCase();
}

function globRegex(glob: string): RegExp {
  let out = "";
  const parts = glob.toLowerCase().split("/");
  parts.forEach((part, at) => {
    if (part === "**") { out += at === parts.length - 1 ? ".*" : "(?:.*/)?"; return; }
    for (const c of part) out += c === "*" ? "[^/]*" : c === "?" ? "[^/]" : c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    if (at < parts.length - 1) out += "/";
  });
  return new RegExp(`^${out}$`);
}
const matchesAny = (path: string, globs: readonly string[]) => globs.some(glob => globRegex(glob).test(path));

export type TurboAction = {
  repo: string;
  /** The surface the action belongs to; only a surface a person enabled for this project can be auto-approved. */
  surface: string;
  summary: string;
  /** Files the action changes (repository-relative). */
  paths?: readonly string[];
  /** Commit messages the action would land, checked for `Gate-change:` trailers. */
  commitMessages?: readonly string[];
  forcePush?: boolean;
  /** The branch the action pushes or merges into. */
  targetBranch?: string | null;
  /** Whether it pushes straight to the target branch (not through a pull request). */
  directPush?: boolean;
  spendLimitBreached?: boolean;
};

export type TurboPolicy = { mode: TurboMode; criteria: readonly TurboCriterion[] };
export type TurboVerdict = { allowed: boolean; reason: string; matchedCriterion?: string; hardStop?: string };

const GATE_TRAILER = /^[ \t]*gate-change[ \t]*:/im;
const PROTECTED_BRANCHES = new Set(["main", "master"]);
const branchName = (branch: string) => branch.trim().replace(/^refs\/heads\//, "").toLowerCase();

/** The hard stop an action hits, or null. Checked before mode and criteria, so nothing can override it. */
function turboHardStop(action: TurboAction): { hardStop: string; reason: string } | null {
  if ((action.commitMessages ?? []).some(message => GATE_TRAILER.test(message)))
    return { hardStop: "gate-change", reason: "A commit carries a Gate-change: trailer, which a person reviews." };
  for (const raw of action.paths ?? []) {
    const path = normalPath(raw);
    if (path === null) return { hardStop: "protected-path", reason: `The path ${raw} climbs out of the repository.` };
    if (matchesAny(path, TURBO_GATE_PATHS) || matchesAny(path, CEILING_PATHS))
      return { hardStop: "gate-file", reason: `${raw} is a gate or ceiling file, which a person reviews.` };
    if (matchesAny(path, PROTECTED_PATHS))
      return { hardStop: "protected-path", reason: `${raw} is an instruction, auth, password-gate or security file, which a person reviews.` };
  }
  if (action.forcePush === true) return { hardStop: "force-push", reason: "A force-push is always a person's decision." };
  if (action.directPush === true && action.targetBranch != null && PROTECTED_BRANCHES.has(branchName(action.targetBranch)))
    return { hardStop: "protected-branch-push", reason: `A direct push to ${action.targetBranch} is always a person's decision.` };
  if (action.spendLimitBreached === true) return { hardStop: "spend-limit", reason: "The action breaches a spend limit or budget." };
  return null;
}

/** Whether Turbo may approve this action. Pure and deterministic: same policy and action, same verdict. */
export function evaluateTurboApproval(policy: TurboPolicy, action: TurboAction): TurboVerdict {
  const stop = turboHardStop(action);
  if (stop !== null) return { allowed: false, reason: stop.reason, hardStop: stop.hardStop };
  if (policy.mode !== "turbo") return { allowed: false, reason: "Turbo Mode is off (Manual), so a person decides.", hardStop: "manual" };
  if (!(TURBO_SURFACES as readonly string[]).includes(action.surface))
    return { allowed: false, reason: `${action.surface || "This surface"} is not a surface Turbo Mode can approve.`, hardStop: "surface-not-enabled" };
  const match = policy.criteria.find(one => one.repo === action.repo && one.surface === action.surface);
  if (match === undefined)
    return { allowed: false, reason: `No criterion enables ${TURBO_SURFACE_LABELS[action.surface as TurboSurface]} for this project.`, hardStop: "surface-not-enabled" };
  return { allowed: true, reason: `Matched "${match.label}".`, matchedCriterion: match.label };
}

type LedgerRow = { id: number; at: string; actor: string; repo: string | null; outcome: string; detail: string | null };
const rowsOf = (store: Store, action: string, limit = 200): LedgerRow[] =>
  store.handle.prepare("SELECT id, at, actor, repo, outcome, detail FROM action_ledger WHERE action = ? ORDER BY id DESC LIMIT ?")
    .all(action, limit) as LedgerRow[];

function parseJson(text: string | null): unknown {
  try { return text === null ? null : JSON.parse(text); } catch { return null; }
}

function criterionOf(value: unknown): TurboCriterion | null {
  if (value === null || typeof value !== "object") return null;
  const one = value as Record<string, unknown>;
  if (typeof one["id"] !== "string" || typeof one["repo"] !== "string" || typeof one["label"] !== "string") return null;
  if (!(TURBO_SURFACES as readonly unknown[]).includes(one["surface"])) return null;
  return { id: one["id"], repo: one["repo"], surface: one["surface"] as TurboSurface, label: one["label"] };
}

/** The saved criteria. An unreadable record reads as none, which allows nothing. */
export function turboCriteria(store: Store): TurboCriterion[] {
  const last = rowsOf(store, CRITERIA_ACTION, 1)[0];
  if (last === undefined) return [];
  const parsed = parseJson(last.detail);
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap(one => { const c = criterionOf(one); return c === null ? [] : [c]; });
}

/** The mode now. Anything but a readable `on` is Manual. */
export function turboMode(store: Store): TurboMode {
  return rowsOf(store, MODE_ACTION, 1)[0]?.outcome === "on" ? "turbo" : "manual";
}

export function turboPolicy(store: Store): TurboPolicy {
  return { mode: turboMode(store), criteria: turboCriteria(store) };
}

/** Why this writer may not change Turbo Mode or its criteria, or null. Only a person at their own browser session may. */
function turboWriterRefusal(store: Store, by: string, via: "cookie" | "bearer" | "agent"): string | null {
  const actor = currentActor();
  if (via !== "cookie") return "Only a person signed in to the console changes Turbo Mode.";
  if (actor?.lead === true || actor?.grok === true || activeRemote() !== null) return "Agents and API tokens never change Turbo Mode or its criteria.";
  if (store.isDemo()) return "The demo doesn't change Turbo Mode.";
  const account = store.accountOf(by);
  if (account === null || account.revokedAt !== null || account.role !== "approver") return "An approver changes Turbo Mode.";
  return null;
}

function writeLedger(store: Store, at: Date, actor: string, repo: string | null, action: string, outcome: string, detail: unknown): number {
  return Number(store.handle.prepare("INSERT INTO action_ledger(at,actor,repo,task_id,run_id,action,outcome,source,detail) VALUES (?,?,?,NULL,NULL,?,?,'policy',?)")
    .run(at.toISOString(), actor, repo, action, outcome, JSON.stringify(detail)).lastInsertRowid);
}

/** Record the decision in project memory as the person whose policy it is, even when an agent's request triggered it. */
function rememberDecision(store: Store, repo: string, person: string, claim: string, why: string, sourceRef: string, now: Date): number | null {
  if (!store.listProjects().some(project => project.path === repo)) return null;
  try {
    return withActor({ account: person, lead: false }, () =>
      recordDecision(store, { repo, actor: person, draft: { claim: claim.slice(0, 200), why: why.slice(0, 1900), decidedBy: person, sourceKind: "manual", sourceRef } }, now).id);
  } catch {
    return null;
  }
}

export type TurboWriteResult = { ok: true } | { ok: false; error: string };

/** Turn Turbo on or back to Manual. Turning it on needs the password proved by the caller (`passwordProved`). */
export function setTurboMode(store: Store, args: { by: string; via: "cookie" | "bearer" | "agent"; mode: TurboMode; passwordProved: boolean }, now = new Date()): TurboWriteResult {
  const refusal = turboWriterRefusal(store, args.by, args.via);
  if (refusal !== null) return { ok: false, error: refusal };
  if (args.mode === "turbo" && !args.passwordProved) return { ok: false, error: "Enter your Toolroll password to turn Turbo Mode on." };
  return store.transact(() => {
    const before = turboMode(store);
    if (before === args.mode) return { ok: true } as const;
    writeLedger(store, now, args.by, null, MODE_ACTION, args.mode === "turbo" ? "on" : "manual", { by: args.by });
    if (args.mode === "manual" && before === "turbo") writeLedger(store, now, args.by, null, PAUSED_ACTION, "paused", { by: args.by });
    return { ok: true } as const;
  });
}

/** One-tap Pause Turbo: back to Manual, always allowed for the person (it only narrows). */
export function pauseTurbo(store: Store, args: { by: string; via: "cookie" | "bearer" | "agent" }, now = new Date()): TurboWriteResult {
  return setTurboMode(store, { ...args, mode: "manual", passwordProved: false }, now);
}

/** Replace the human-authored criteria. Changing them needs the password proved by the caller. */
export function saveTurboCriteria(store: Store, args: { by: string; via: "cookie" | "bearer" | "agent"; criteria: readonly unknown[]; passwordProved: boolean }, now = new Date()): TurboWriteResult {
  const refusal = turboWriterRefusal(store, args.by, args.via);
  if (refusal !== null) return { ok: false, error: refusal };
  if (!args.passwordProved) return { ok: false, error: "Enter your Toolroll password to change Turbo Mode criteria." };
  if (args.criteria.length > MAX_CRITERIA) return { ok: false, error: `Keep at most ${MAX_CRITERIA} criteria.` };
  const clean: TurboCriterion[] = [];
  for (const [at, raw] of args.criteria.entries()) {
    const one = raw !== null && typeof raw === "object" ? raw as Record<string, unknown> : {};
    const repo = typeof one["repo"] === "string" ? one["repo"].trim() : "";
    const label = typeof one["label"] === "string" ? one["label"].trim().replace(/\s+/g, " ") : "";
    const surface = one["surface"];
    if (repo === "" || !store.listProjects().some(project => project.path === repo)) return { ok: false, error: "Choose a project for every criterion." };
    if (!(TURBO_SURFACES as readonly unknown[]).includes(surface)) return { ok: false, error: "Choose a known surface for every criterion." };
    if (label === "" || Buffer.byteLength(label) > MAX_LABEL) return { ok: false, error: `Give every criterion a label of up to ${MAX_LABEL} bytes.` };
    const id = typeof one["id"] === "string" && /^[a-z0-9-]{1,40}$/.test(one["id"]) ? one["id"] : `c${at + 1}-${now.getTime().toString(36)}`;
    clean.push({ id, repo, surface: surface as TurboSurface, label });
  }
  writeLedger(store, now, args.by, null, CRITERIA_ACTION, "saved", clean);
  return { ok: true };
}

export type TurboApprovalRecord = { id: number; at: string; repo: string | null; summary: string; surface: string; criterion: string; reason: string; undone: boolean; memoryDecision: number | null };

/** Evaluate one action against the saved policy and, only when allowed, record the auto-approval in the ledger and
 * project memory. Returns the verdict either way; nothing is recorded when it is not allowed. */
export function applyTurboApproval(store: Store, action: TurboAction, now = new Date()): TurboVerdict & { recordId?: number } {
  return store.transact(() => {
    const verdict = evaluateTurboApproval(turboPolicy(store), action);
    if (!verdict.allowed) return verdict;
    const person = rowsOf(store, MODE_ACTION, 1)[0]?.actor ?? "system";
    const criterion = verdict.matchedCriterion ?? "";
    const memoryDecision = rememberDecision(store, action.repo, person, `Turbo Mode auto-approved: ${action.summary}`,
      `Matched criterion "${criterion}" for ${action.surface}. ${verdict.reason}`, `turbo:auto-approved`, now);
    const id = writeLedger(store, now, person, action.repo, APPROVED_ACTION, "approved",
      { summary: action.summary.slice(0, 300), surface: action.surface, criterion, reason: verdict.reason, memoryDecision });
    return { ...verdict, recordId: id };
  });
}

/** Recent auto-approvals, newest first, with whether each was undone. */
export function turboAuditFeed(store: Store, limit = 20): TurboApprovalRecord[] {
  const undone = new Set(rowsOf(store, UNDONE_ACTION, 1000).map(row => Number((parseJson(row.detail) as Record<string, unknown> | null)?.["approval"])));
  return rowsOf(store, APPROVED_ACTION, Math.min(100, Math.max(1, limit))).map(row => {
    const d = (parseJson(row.detail) ?? {}) as Record<string, unknown>;
    return {
      id: row.id, at: row.at, repo: row.repo,
      summary: typeof d["summary"] === "string" ? d["summary"] : "",
      surface: typeof d["surface"] === "string" ? d["surface"] : "",
      criterion: typeof d["criterion"] === "string" ? d["criterion"] : "",
      reason: typeof d["reason"] === "string" ? d["reason"] : "",
      undone: undone.has(row.id),
      memoryDecision: typeof d["memoryDecision"] === "number" ? d["memoryDecision"] : null,
    };
  });
}

/** Undo / Revert one auto-approval: recorded in the ledger and in project memory. Turbo also pauses, so the same
 * kind of action waits for the person again. */
export function undoTurboApproval(store: Store, args: { by: string; via: "cookie" | "bearer" | "agent"; approval: number }, now = new Date()): TurboWriteResult {
  const refusal = turboWriterRefusal(store, args.by, args.via);
  if (refusal !== null) return { ok: false, error: refusal };
  return store.transact(() => {
    const record = turboAuditFeed(store, 100).find(one => one.id === args.approval);
    if (record === undefined) return { ok: false, error: "That auto-approval is not in the recent feed." } as const;
    if (record.undone) return { ok: false, error: "That auto-approval was already undone." } as const;
    writeLedger(store, now, args.by, record.repo, UNDONE_ACTION, "undone", { approval: record.id, by: args.by });
    if (record.repo !== null) rememberDecision(store, record.repo, args.by, `Undid Turbo Mode auto-approval: ${record.summary}`,
      `Auto-approved by criterion "${record.criterion}"; ${args.by} reverted it.`, `turbo:undone:${record.id}`, now);
    if (turboMode(store) === "turbo") {
      writeLedger(store, now, args.by, null, MODE_ACTION, "manual", { by: args.by, undo: record.id });
      writeLedger(store, now, args.by, null, PAUSED_ACTION, "paused", { by: args.by, undo: record.id });
    }
    return { ok: true } as const;
  });
}

/** Pause and undo are also remembered per project in project memory when a project is known. */
export function rememberTurboPause(store: Store, repo: string, by: string, now = new Date()): void {
  rememberDecision(store, repo, by, "Paused Turbo Mode: back to Manual", `${by} paused Turbo Mode; every action waits for a person again.`, "turbo:paused", now);
}

/** Decisions project memory holds about Turbo Mode for one project (for tests and the feed). */
export function turboMemoryDecisions(store: Store, repo: string, actor: string): { id: number; claim: string; why: string }[] {
  return listDecisions(store, repo, actor, { status: "all", limit: 200 }).filter(d => d.sourceRef?.startsWith("turbo:") === true)
    .map(d => ({ id: d.id, claim: d.claim, why: d.why }));
}
