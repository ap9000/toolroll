import { createHash, randomUUID } from "node:crypto";
import type { VerifiedApprover } from "./principal.js";
import type { TaskSetup } from "./contracts/task-setup.js";
import type { ImportedWorkflow } from "./contracts/workflow-draft.js";
import { PersonalQueue } from "./lead-queue.js";
import type { Store } from "./store.js";
import { unsafeOnPhone } from "./workflow-secrets.js";

export function queueWorkflow(store: Store, who: VerifiedApprover, repo: string, text: string, setup: TaskSetup, now: Date, key?: string | null, imported?: ImportedWorkflow) {
  const requestId = createHash("sha256").update("workflow:" + (key ?? randomUUID())).digest("hex").slice(0, 32);
  // Said on a refusal, so a repeat of a request the Lead already has is never filed a second time some other way.
  const sent = key != null && store.handle.prepare("SELECT 1 FROM lead_queue WHERE approver=? AND request_id=? LIMIT 1").get(who.name, requestId) !== undefined;
  const session = store.activeLeadSession(who.name);
  if (!session || session.approverGeneration !== who.generation || !who.acceptsCeiling(session.ceilingDigest)
    || !who.repos.includes(repo) || !store.accountCanAccess(who.name, repo) || store.isDemo())
    return { ok: false as const, sent, reason: "unavailable", message: "Start a Lead conversation in this project first." };
  if (!text.trim() || text.length > 2000 || unsafeOnPhone(text) || imported && (imported.goal.length > 2000 || unsafeOnPhone(imported)))
    return { ok: false as const, sent, reason: "invalid", message: "Use up to 2,000 characters without secrets or hidden text." };
  const { thread } = store.openLeadThread(who.name, who, now, { kind: "project", key: repo });
  const result = new PersonalQueue(store).sendOrQueue({ approver: who.name, approverGeneration: who.generation,
    session: session.id, ceilingDigest: who.ceilingDigest, thread: thread.id, text, requestId, context: { project: repo, setup, ...(imported && { imported }) }, enqueue: true }, now);
  if (result.kind !== "queued") return { ok: false as const, sent, reason: "changed",
    message: result.kind === "full" ? result.message : "This request changed. Check the conversation." };
  return { ok: true as const, thread: thread.id, message: result.row.message };
}
