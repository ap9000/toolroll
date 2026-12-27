import { createHash } from "node:crypto";
import { promisedLimit } from "./launch-access.js";
import { personProof } from "./person-proof.js";
import type { FlowRow, Store } from "./store.js";

const words = "This workflow’s scripts can use this computer and the network. They can’t access Toolroll’s own data. Approve again to let them run, including on a schedule.";

export function flowAccess(store: Store, flow: FlowRow) {
  const policy = store.flowFencePolicy(flow.id);
  if (!promisedLimit({ flow: policy }) || flow.state !== "active") return undefined;
  const scripts = store.flowScripts(flow.repo).map(({ name, version, digest }) => [name, version, digest]);
  const triggers = store.flowTriggers(flow.id).map(({ id, state, configJson }) => [id, state, configJson]);
  const digest = createHash("sha256").update(JSON.stringify(["flow-access", policy, 3, words, flow, scripts, triggers])).digest("hex");
  return { digest, words };
}

export function renewFlowAccess(store: Store, id: number, input: { signer: string; generation: number; proof: string | null; digest: string }, now: Date) {
  return store.transact(() => {
    const flow = store.getFlow(id);
    const account = store.accountOf(input.signer);
    if (!flow || !personProof(input.proof) || !account || account.generation !== input.generation || account.projects !== null ||
        flow.owner !== input.signer || !store.listApprovers().some(one => one.name === input.signer) ||
        flowAccess(store, flow)?.digest !== input.digest) return false;
    // A new revision ends both the old unattended grant and any browser approval.
    if (!store.saveFlow(id, { ...flow, sawRevision: flow.revision, by: input.signer }, now)) return false;
    store.handle.prepare("UPDATE flow SET fence_policy=3 WHERE id=?").run(id);
    store.recordAction({ at: now.toISOString(), actor: input.signer, repo: flow.repo, taskId: null, runId: null, source: "policy",
      action: "flow computer access", outcome: "signed", detail: JSON.stringify({ id, digest: input.digest, words }) });
    return true;
  });
}
