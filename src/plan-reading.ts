import { requireAnswers } from "./asked-first.js";
import { fitsPlan, planBriefSchema } from "./contracts/plan-brief.js";
import { currentDocument, PLAN_UNAVAILABLE, verifiedPlanArtifact } from "./plan-approval.js";
import { broadFiles, protectedChanges } from "./approval-policy.js";
import { approvalSummaryFor, type ApprovalSummary } from "./approval-summary.js";
import { storeEvidence } from "./evidence.js";
import { isRecord } from "./is-record.js";
import { parseExecutionPlanDocument, type ParsedPlan } from "./plan.js";
import { contractChangesOf, decodePlanContractRecord, describeContractChanges } from "./planner-source.js";
import type { Scope } from "./scope.js";
import type { Artifact, Store } from "./store.js";
import { parseAgentJson } from "./structured-json.js";

export function savePlanBrief(store: Store, root: string, task: string, run: number, now: Date, sha: string, plan: ParsedPlan): void {
  try {
    const scope = store.getScope(task);
    const terms = approvalSummaryFor(store, task, now);
    if (!scope || !terms || contractChangesOf(plan, scope).length) return;
    const bytes = Buffer.from(JSON.stringify({ sha, scopeDigest: scope.digest, terms: terms.key, brief: plan.brief }));
    storeEvidence(store, root, run, "plan-contract", "plan-brief.json", bytes, "Planner’s summary", now);
  } catch {
    requireAnswers();
    // A missing summary must never cost another planning turn.
  }
}

function briefFor(store: Store, root: string, plan: Artifact, scope: Scope, terms: string, milestones: string[]) {
  try {
    const bytes = verifiedPlanArtifact(root, store.planBriefFor(plan.run));
    if (!bytes) return;
    const saved = parseAgentJson(bytes.toString("utf8"));
    if (!isRecord(saved) || saved["sha"] !== plan.sha256 || saved["scopeDigest"] !== scope.digest || saved["terms"] !== terms) return;
    const brief = planBriefSchema.safeParse(saved["brief"]);
    if (brief.success && fitsPlan(brief.data, scope.acceptance, milestones)) return brief.data;
  } catch { return undefined; }
}

export function planReadingFor(store: Store, root: string, ref: number, scope: Scope, summary: ApprovalSummary, expectedSha?: string | null, saved = currentDocument(store, root, ref)) {
  const { plan, current, document, missing } = saved;
  const parsed = document && parseExecutionPlanDocument(document);
  const milestones = parsed && parsed.ok ? parsed.document.milestones : [];
  const risks = parsed && parsed.ok ? parsed.document.risks.filter(line => !/^none( found)?\.?$/i.test(line)) : [];
  if (missing) risks.push(PLAN_UNAVAILABLE);
  const contract = store.latestPlanContractArtifact(ref);
  const bytes = contract?.run === plan?.run && verifiedPlanArtifact(root, contract);
  const record = bytes ? decodePlanContractRecord(bytes) : null;
  const matches = record && contractChangesOf(record.proposed, scope).length === 0;
  const changes: string[] = [];
  if (contract && contract.run === plan?.run && !record) changes.push("The changes to this plan could not be verified.");
  if (matches && record.changes.length && (record.filed || store.revisionSourceOf(ref))) {
    changes.push(...describeContractChanges(record.changes));
    if (record.amendment) changes.push(record.amendment);
  }
  const repo = store.refById(ref)?.repo;
  const rules = repo && store.approvalRules(repo);
  const protectedPaths = !rules || rules.protectProject ? [] :
    scope.touches.length ? protectedChanges(rules, scope.touches) : rules.protectedPaths;
  const samePlan = plan && current?.id === plan.id && (!contract || matches) && (expectedSha === undefined || expectedSha === plan.sha256);
  const brief = samePlan && parsed && parsed.ok ? briefFor(store, root, plan, scope, summary.key, milestones) : undefined;
  const checks = scope.acceptance.map(({ id, statement, evidence }) => ({ id, statement, evidence }));
  const risky = [...summary.decisions, ...summary.differs].filter(row => row.risky).map(row => row.label);
  return { ...(brief && { brief }), document, milestones, risks, protectedPaths, changes, checks, risky,
    usualLabel: summary.usualLabel, differs: [...summary.differs.map(row => row.label), ...(summary.toolsDiffer ? ["Tools"] : [])], broadFiles: broadFiles(scope.touches), plannedAt: current?.createdAt };
}
