import { createHash } from "node:crypto";
import { approvalFormDigest } from "./approval-fingerprint.js";
import { approvalSummaryOf, summaryContextOf } from "./approval-summary.js";
import { readVerifiedArtifact } from "./evidence.js";
import { approve, type ApproveResult } from "./scope.js";
import type { Artifact, Store } from "./store.js";

export function verifiedPlanArtifact(root: string, artifact: Artifact | null) {
  if (!artifact || artifact.truncated || artifact.redacted || artifact.captureStatus === "failed") return null;
  try {
    const read = readVerifiedArtifact(root, artifact);
    return read.ok ? read.content : null;
  } catch { return null; }
}

export function currentDocument(store: Store, root: string | undefined, ref: number) {
  const { plan, revision, current } = store.planInForce(ref);
  const belongs = current && current.kind === "plan" && (current === plan || store.getRun(current.run)?.taskRef === ref);
  const document = belongs && root ? verifiedPlanArtifact(root, current)?.toString("utf8") : undefined;
  const missing = !document && (!!current || !!revision || store.refForId(ref)?.plan === "drafted");
  return { plan, current, revision, document, missing };
}

// A note may ask to replace an unreadable draft. This key can never approve it.
export function recoveryKey(store: Store, root: string, task: string) {
  const ref = store.lookupRef(task);
  if (ref?.plan !== "drafted") return null;
  const saved = currentDocument(store, root, ref.id);
  if (!saved.missing) return null;
  return createHash("sha256").update(JSON.stringify(["replan", task, ref.planningGeneration, store.getScope(task)?.digest, saved.current?.id])).digest("hex");
}

export function requestPlanOrRecover(store: Store, root: string | undefined, ref: number, now: Date) {
  return store.transact(() => {
    const row = store.refForId(ref);
    if (root && row?.plan === "drafted" && store.getTask(row.externalId)?.state === "queued" &&
        !store.scopeSealed(row.externalId) && !store.hasLiveClaim(ref, now) && currentDocument(store, root, ref).missing &&
        store.restartPlanning(ref, now)) return { ok: true as const, restarted: true };
    return store.requestPlan(ref, now);
  });
}

export const PLAN_UNAVAILABLE = "The saved plan could not be verified. Ask for a new plan.";

export function planApprovalFor(store: Store, root: string | undefined, task: string, now: Date) {
  const ref = store.lookupRef(task);
  const scope = store.getScope(task);
  if (!ref || !scope || ref.plan === "requested") return null;
  const summary = approvalSummaryOf(scope, summaryContextOf(store, task, scope, now));
  const saved = currentDocument(store, root, ref.id);
  if (saved.missing) return null;
  const binding = { documentHash: saved.current?.sha256 ?? null, termsKey: summary.key };
  return { scope, summary, binding, ...saved, digest: approvalFormDigest(scope.digest, binding.documentHash, binding.termsKey) };
}

export function approvePlan(store: Store, root: string | undefined, task: string, by: string, now: Date,
  digest: string, token: string, options: { mutation?: Parameters<typeof approve>[6]; chat?: Parameters<typeof approve>[8]; passkey?: Parameters<typeof approve>[9] } = {}): ApproveResult {
  return store.transact(() => {
    const current = planApprovalFor(store, root, task, now);
    if (!current) return { ok: false as const, reason: "policy" as const, message: PLAN_UNAVAILABLE };
    if (current.digest !== digest) return { ok: false as const, reason: "changed" as const };
    return approve(store, task, by, now, current.scope.digest, token, options.mutation, undefined, options.chat, options.passkey, current.binding);
  });
}
