/** Read-only proposals. This module has no signing path and produces no executable mode or grant. */
import { createHash } from "node:crypto";
import type { ApproverKind } from "./approval-policy.js";
import { MODE_MAX_DAYS } from "./modes.js";
import { carriesKey } from "./secret-shapes.js";
import type { Store } from "./store.js";
import { scopeLabels, scopes, type Scope } from "./turbo-guardrails.js";

const SUGGEST_AFTER = 5;
const MAX_DAILY_CENTS = 500;

type Action =
  | { kind: "lead-plan"; plan: string }
  | { kind: "ci-fix"; flow: number; revision: number }
  | { kind: "turbo"; scope: Scope };

/** A complete window of Toolroll decisions, including refusals and unfinished work. Never accept browser-supplied
 * evidence. termsDigest identifies the recurring terms, including permissions, independently of the task/run. */
export type AutonomyDecision = {
  id: number; actor: string; repo: string; action: Action; termsDigest: string;
  taskId: string | null; runId: number | null;
  approver: ApproverKind; decision: "approved" | "denied"; edited: boolean;
  outcome: "succeeded" | "failed" | "pending" | "cancelled";
};

type Request = {
  actor: string; repo: string; now: Date; history: readonly AutonomyDecision[];
  days?: number; dailyCapCents?: number;
};

const positive = (n: number) => Number.isSafeInteger(n) && n > 0;

function actionOf(action: Action): Action | null {
  switch (action.kind) {
    case "lead-plan": {
      // Plan class names are case-insensitive. Paths, project identities and terms are always exact.
      const plan = action.plan.trim().replace(/\s+/g, " ").toLowerCase();
      return /^[a-z0-9][a-z0-9 _-]{0,59}$/.test(plan) && !carriesKey(action.plan) ? { kind: action.kind, plan } : null;
    }
    case "ci-fix": return positive(action.flow) && positive(action.revision)
      ? { kind: action.kind, flow: action.flow, revision: action.revision } : null;
    case "turbo": return scopes.includes(action.scope) ? { kind: action.kind, scope: action.scope } : null;
  }
}

function titleOf(action: Action): string {
  switch (action.kind) {
    case "lead-plan": return `Lead plans · ${action.plan}`;
    case "ci-fix": return `CI fixes · Flow #${action.flow}, revision ${action.revision}`;
    case "turbo": return `Turbo · ${scopeLabels[action.scope]}`;
  }
}

type Streak = { action: Action; termsDigest: string; evidence: AutonomyDecision[]; tasks: Set<string>; runs: Set<number> };

/** One suggestion per action class. Read the human's saved dismissal by scope, independently of the rolling
 * evidence and proposed expiry. The owner of a dismissal can persist its key with Store.setServiceCursor(key, 1, now). */
export function suggestAutonomy(store: Store, request: Request) {
  const { actor, repo, history, now, days = MODE_MAX_DAYS, dailyCapCents = MAX_DAILY_CENTS } = request;
  if (store.isDemo() || !positive(days) || days > MODE_MAX_DAYS || !positive(dailyCapCents) || dailyCapCents > MAX_DAILY_CENTS ||
      !store.handle.prepare("SELECT 1 FROM project WHERE path = ?").get(repo) ||
      !store.accountCanAccess(actor, repo) || store.accountOf(actor)?.role !== "approver") return [];
  const expiry = new Date(now.getTime() + days * 86_400_000);
  if (!Number.isFinite(expiry.getTime())) return [];
  const rules = store.approvalRules(repo);
  if (rules.protectProject || rules.protectedPaths.length || rules.notRequester) return [];

  const groups = new Map<string, Streak>();
  const ordered = history.filter(row => row.actor === actor && row.repo === repo).sort((a, b) => a.id - b.id);
  let lastId = 0;
  for (const row of ordered) {
    const action = actionOf(row.action);
    if (!action || !positive(row.id) || row.id <= lastId || !/^[a-f0-9]{64}$/.test(row.termsDigest)) return [];
    lastId = row.id;
    const key = JSON.stringify(action);
    let group = groups.get(key);
    if (!group || group.termsDigest !== row.termsDigest) {
      group = { action, termsDigest: row.termsDigest, evidence: [], tasks: new Set(), runs: new Set() };
      groups.set(key, group);
    }
    const { taskId, runId } = row;
    if (row.approver !== "person" || row.decision !== "approved" || row.edited !== false || row.outcome !== "succeeded" ||
        (taskId === null && runId === null) || (taskId !== null && (!taskId || taskId.trim() !== taskId)) || (runId !== null && !positive(runId))) {
      group.evidence = [];
      group.tasks.clear();
      group.runs.clear();
    } else if ((taskId === null || !group.tasks.has(taskId)) && (runId === null || !group.runs.has(runId))) {
      if (taskId !== null) group.tasks.add(taskId);
      if (runId !== null) group.runs.add(runId);
      group.evidence.push(row);
    }
  }

  const absoluteExpiry = expiry.toISOString();
  const dollars = (dailyCapCents / 100).toFixed(2).replace(/\.00$/, "");
  return [...groups.values()].flatMap(({ action, termsDigest, evidence }) => {
    if (evidence.length < SUGGEST_AFTER) return [];
    const scope = { actor, repo, action, termsDigest };
    const dismissalKey = "autonomy-dismissed:" + createHash("sha256").update(JSON.stringify(scope)).digest("hex");
    if (store.serviceCursor(dismissalKey) !== 0) return [];
    return [{
      scope, dismissalKey, absoluteExpiry, dailyMeasuredCapMicrousd: dailyCapCents * 10_000,
      evidence: evidence.map(({ id, taskId, runId }) => ({ id, taskId, runId })),
      title: titleOf(action), summary: `You approved ${evidence.length} without changes. Try a signed mode for ${days} ${days === 1 ? "day" : "days"} at $${dollars}/day?`,
      capDetail: "New runs pause at the measured daily limit. Running work can finish.",
      nextAction: "Review mode", requiresSignature: true as const,
    }];
  });
}
