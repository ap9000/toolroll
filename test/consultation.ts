import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "../src/store.js";
import { TeamLeads } from "../src/team-leads.js";
import { verifyApproverStanding } from "../src/principal.js";
import { fileTaskProposal } from "../src/proposal.js";

export function consultationFixture() {
  const root = mkdtempSync(join(tmpdir(), "consult-"));
  const store = openStore(join(root, "orders.db")), now = new Date("2026-12-31T10:00:00Z");
  const repos = ["/shop", "/web", "/payments"];
  for (const path of repos) store.upsertProject(path, path.slice(1), now);
  store.saveApprover("lee", "b".repeat(64), now);
  store.saveApprover("alex", "a".repeat(64), now);
  const actor = { name: "alex", generation: store.accountOf("alex")!.generation, role: "approver" as const, via: "cookie" as const };
  const team = new TeamLeads(store, () => repos);
  const proof = verifyApproverStanding(store, actor.name, actor.generation, repos, "personal");
  if (!proof.ok) throw Error(proof.reason);
  const ctx = { store, who: proof.who, now };
  const personal = store.openLeadThread(actor.name, proof.who, now).thread;
  function room(name: string, projects: string[], visibility: "team" | "private") {
    const made = team.execute(actor, { operation: "create-lead", args: { name, projects } }, now);
    const leadId = (made.result as { leadId: string }).leadId;
    const created = team.execute(actor, { operation: "create-conversation", args: { leadId, title: name + " chat", projects, visibility } }, now);
    const { conversationId, threadId } = created.result as { conversationId: string; threadId: number };
    return { lead: { kind: "lead", leadId, conversationId } as const, thread: { kind: "thread", conversationId } as const, threadId };
  }
  const design = room("Design", ["/shop", "/web"], "private");
  const security = room("Security", ["/shop", "/payments"], "team");
  const task = { kind: "task" as const, taskId: "checkout" };
  if (!fileTaskProposal(store, { id: task.taskId, title: "Check totals", repo: "/shop", filedVia: "cli" }, now).ok) throw Error("task");
  const run = () => Number(store.handle.prepare(`INSERT INTO run(task_ref,lease_id,runner,branch,worktree,started_at,finished_at,outcome,head_revision)
    VALUES(?, 'lease', 'runner', 'branch', 'folder', ?, ?, 'built', 'abc')`).run(store.lookupRef(task.taskId)!.id, now.toISOString(), now.toISOString()).lastInsertRowid);
  const input = { requestId: "checkout-review", purpose: "review" as const, source: design.lead, destination: security.lead,
    brief: { objective: "Check checkout totals", acceptance: ["Include tax"], constraints: [], currentState: "Ready", refs: ["src/tax.ts"] } };
  return { root, ctx, actor, team, repos, personal, design, security, task, run, room, input,
    dispose() { store.close(); rmSync(root, { recursive: true, force: true }); } };
}
