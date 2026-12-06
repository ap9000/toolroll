/** A throwaway store with one approver in Fast mode and finished, checked builds a person could accept: the
 * world auto-finish.test.ts uses. Its own temp folder; nothing of the person's setup. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type Store } from "../src/store.js";
import { addApprover, approve, propose } from "../src/scope.js";
import { storeEvidence } from "../src/evidence.js";
import { sealVerificationReceipt } from "../src/verification-evidence.js";
import { recordRunCheckLevel } from "../src/check-levels.js";
import { setOwnerMode } from "../src/owner-mode.js";

export const NOW = new Date("2026-12-05T12:00:00.000Z");
export const REPO = "/repo/green-results";

/** `repo`: the project its builds belong to (REPO unless a test gives a real checkout, as the watch test does). */
export type GreenWorld = { dir: string; db: string; repo: string; store: Store; root: string; password: string; close(): void };

export function greenWorld(prefix: string, repo: string = REPO): GreenWorld {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const db = join(dir, "orders.db");
  const store = openStore(db);
  const alex = addApprover(store, "alex", NOW);
  if (!alex.ok) throw new Error("alex");
  for (const phase of ["build", "plan", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", NOW);
  store.setVerifyCommand({ repo, command: "true", timeoutMs: 60_000, approvedBy: "alex" }, NOW);
  // Fast mode, chosen (a Solo install may also read Fast without a choice).
  setOwnerMode(store, "fast", "alex", NOW);
  return { dir, db, repo, store, root: join(dir, "evidence"), password: alex.token, close() { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

/** A finished, checked build of `id` (its check exits `exit`), Ready for a person. Its automatic review finished with no
 * findings unless `review` is false. Returns its run. */
export function greenBuild(world: GreenWorld, id: string, options: { exit?: number; head?: string; touches?: string[]; review?: boolean } = {}): number {
  const { store, root, password, repo } = world;
  const exit = options.exit ?? 0;
  const head = options.head ?? createHashLike(id);
  store.createTask({ id, title: `Change ${id}` }, NOW);
  const ref = store.refFor("built-in", id).id;
  store.placeTask(ref, repo, {}, NOW);
  const proposed = propose(store, { taskId: id, goal: `Do ${id}`, touches: options.touches ?? ["src/a.ts"], acceptance: [{ id: "c1", statement: "it works", how: null, evidence: ["check"] }], now: NOW });
  const ok = approve(store, id, "alex", NOW, proposed.digest, password);
  if (!ok.ok) throw new Error(ok.reason);
  const authority = store.routeAuthorityFor(ref, "builder");
  if (!authority?.ok) throw new Error("route");
  const runId = store.startRun({ taskRef: ref, leaseId: `l-${id}`, runner: "r", branch: `toolroll/${id}`, worktree: `/pool/${id}`, route: authority.stamp, now: NOW });
  store.stampRun(runId, { scopeDigest: store.getScope(id)!.digest, baseRevision: "1".repeat(40) });
  store.recordOutcomeFacts(runId, { headRevision: head, handoff: "Done." });
  store.finishRun(runId, { outcome: "built", committed: true, now: NOW });
  store.setTaskState(id, "done", NOW);
  recordRunCheckLevel(store, { id: runId, taskId: id, repo: repo }, "full", "project", NOW);
  store.saveProofVerdict(runId, "verified", [], NOW, [{ id: "c1", statement: "it works", requiredEvidence: ["check"], state: "pass", detail: [], answered: [{ kind: "check", ref: "true" }], review: null }] as never, "verified");
  storeEvidence(store, root, runId, "terminal-diff", "diff.patch", Buffer.from("diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n"), "git diff (exit 0)", NOW, { captureStatus: "ok" });
  storeEvidence(store, root, runId, "check-log", "checks.txt", Buffer.from(exit === 0 ? "1 passed\n" : "1 failed\n"), "true", NOW, { captureStatus: "ok" });
  sealVerificationReceipt(store, root, runId, head, store.liveVerifyCommand(repo)!, { configured: true, ran: true, exitCode: exit }, NOW);
  store.recordRunCheck(runId, { status: exit === 0 ? "passed" : "failed", exitCode: exit, suites: [] }, NOW);
  if (options.review !== false) {
    store.handle.prepare("INSERT INTO build_review (run, task_id, repo, state, findings_json, queued_at, finished_at) VALUES (?, ?, ?, 'reviewed', ?, ?, ?)")
      .run(runId, id, repo, JSON.stringify({ version: 1, findings: [] }), NOW.toISOString(), NOW.toISOString());
  }
  return runId;
}

/** A stable 40-hex commit id per task. */
function createHashLike(id: string): string {
  let hex = "";
  for (const char of id) hex += char.charCodeAt(0).toString(16).padStart(2, "0");
  return (hex + "a".repeat(40)).slice(0, 40);
}
