import { PhoneProofRequired } from "./companion/phone-policy.js";
import type { SharedAction } from "./contracts/chat-actions.js";
import type { VerifiedApprover } from "./principal.js";
import type { Store } from "./store.js";
import { verifyBoundPhoneAction, type PasskeyActionProof } from "./companion/passkey-gate.js";
import { passkeyProofDetail, type VerbChallengeBinding } from "./companion/webauthn.js";

export type WorkflowBinding = Extract<VerbChallengeBinding, { verb: "flow"; action: "workflow" }>;
export type WorkflowTap = { principal: VerifiedApprover; stamp: string; proposal: number; device: string };
const live = new WeakSet<WorkflowTap>();

/** Only a verified assertion, during the synchronous write that spends it. No request flag or chat action can mint a tap. */
export function withWorkflowTap<T>(store: Store, who: VerifiedApprover, repo: string, binding: WorkflowBinding,
  proof: PasskeyActionProof, now: Date, run: (tap: WorkflowTap) => T): T {
  const verified = verifyBoundPhoneAction(store, { accountName: who.name, repo, verb: "flow", expectedBinding: binding, proof, now });
  if (!verified.ok && proof.kind === "lease") throw new PhoneProofRequired(true);
  if (!verified.ok) throw Error(verified.message);
  store.recordAction({ at: now.toISOString(), actor: who.name, repo, taskId: null, runId: null, action: "workflow confirmed", outcome: proof.kind === "lease" ? "paired-device" : "passkey", source: "request",
    detail: passkeyProofDetail({ at: now, provedAtMs: verified.provedAtMs, generation: verified.accountGeneration, digest: binding.sawDigest, verb: "flow",
      credentialId: verified.credentialId, pairedDeviceId: verified.deviceId, be: verified.be, bs: verified.bs }) });
  const tap = Object.freeze({ principal: who, proposal: binding.proposal, device: verified.deviceId, stamp: binding.stamp });
  live.add(tap);
  try { return run(tap); } finally { live.delete(tap); }
}

export function matchesWorkflowTap(tap: WorkflowTap | undefined, who: VerifiedApprover, proposal: number, action: SharedAction | null, device?: string) {
  return !!tap && live.has(tap) && tap.principal === who && tap.device === device && tap.proposal === proposal &&
    (action?.operation === "flow_create" || action?.operation === "flow_card_add") && tap.stamp === action.stamp;
}
