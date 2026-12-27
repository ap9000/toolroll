import type { PlanOwnerQuestion } from "./contracts/plan.js";
import { describe, expect, test, beforeEach, afterEach } from "vitest";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authorityStandsSql } from "./approval-authority.js";
import { build, proveApprovedProfile } from "./builder.js";
import { acquire, acquireIfReady, finalize } from "./claim.js";
import { scopeApprovedForDispatch } from "./dispatch.js";
import { evidencePack, standaloneEvidenceHtml } from "./evidence-pack.js";
import { storeEvidence } from "./evidence.js";
import {
  LEAD_PLAN_APPROVAL_ACTION,
  LEAD_PLAN_APPROVED_ACTION,
  approvePlanForOwner,
  leadPlanApprovalSetting,
  leadPlanApprovalSql,
  noteLeadPlanApproved,
  setLeadPlanApproval,
} from "./lead-plan-approval.js";
import { ownerMode, setOwnerMode } from "./owner-mode.js";
import { encodePlannerSource, plannerSourceOf } from "./planner-source.js";
import { register } from "./runner.js";
import { addApprover, approvalOf, personApprovalOf, propose } from "./scope.js";
import { createDecisionServer } from "./serve.js";
import { openStore, type Store } from "./store.js";
import { approvedKitOf } from "./task-projection.js";
import { stepRowsOf } from "./workspace-projection.js";
import { YOUIYOUX_FILED_VIA } from "./contracts/youiyoux-request.js";
import { ISSUE_IMPORT_FILED_VIA } from "./task-source.js";
import { serverRequest } from "../test/server-request.js";

const T0 = new Date("2026-12-05T10:00:00.000Z");
const later = (ms: number) => new Date(T0.getTime() + ms);
const REPO = "/repo/lead-plan-test";
const RUNNER_TOKEN = "tok-runner-a";
/** What the builder hands its dispatch proof when nothing overrides the sealed profile. */
const builderGiven = { provider: "claude", model: undefined, maxTurns: undefined, timeoutMs: undefined, skipPermissions: false };

const VALID_PLAN_DOC = [
  "## Approach",
  "Implement the filed change.",
  "## Milestones",
  "- Change the named file.",
  "## Dependencies",
  "- None.",
  "## Risks",
  "- Existing behavior must hold.",
  "## Proof",
  "- Run the existing checks.",
].join("\n");

function setupStore(mode: "fast" | "secure" = "fast"): { store: Store; token: string } {
  const store = openStore(":memory:");
  for (const phase of ["plan", "build", "review"]) {
    store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", T0);
  }
  const added = addApprover(store, "alex", T0);
  if (!added.ok) throw new Error("bootstrap failed");
  setOwnerMode(store, mode, "alex", T0);
  register(store, {
    name: "runner-a",
    host: "test",
    capacity: 4,
    repos: [REPO],
    now: T0,
    newToken: () => RUNNER_TOKEN,
  });
  return { store, token: added.token };
}

function finalizePlannedTask(
  store: Store,
  evidenceRoot: string,
  options: {
    taskId?: string;
    title?: string;
    touches?: string[];
    proposedVia?: "mate" | "coordinator" | "scout" | "lead" | null;
    filedBy?: { name: string; kind: "person" | "coordinator" };
    amendGoal?: boolean;
    /** The owner choices the plan lists: none by default, "unsaid" when the planner left the field out. */
    ownerQuestions?: PlanOwnerQuestion[] | "unsaid";
    missingPlan?: boolean;
    tamperPlan?: boolean;
    candidate?: string | null;
    beforeFinalize?: (taskId: string, taskRef: number) => void;
    at?: Date;
  } = {},
): { taskId: string; taskRef: number; runId: number; result: ReturnType<typeof finalize> } {
  const taskId = options.taskId ?? "t-plan-1";
  const at = options.at ?? later(1_000);
  store.createTask(
    {
      id: taskId,
      title: options.title ?? "Fix invoice totals",
      ...(options.filedBy ? { filedBy: options.filedBy } : {}),
    },
    T0,
  );
  const taskRef = store.refFor("built-in", taskId).id;
  store.placeTask(taskRef, REPO);
  const initial = propose(store, {
    taskId,
    goal: "Fix invoice totals in billing",
    outOfScope: "No schema changes",
    touches: options.touches ?? ["src/billing.ts"],
    acceptance: [{ id: "c1", statement: "Totals match", how: null, evidence: ["check"] }],
    ...(options.proposedVia !== undefined ? { proposedVia: options.proposedVia } : {}),
    ...(options.candidate !== undefined ? { candidate: options.candidate } : {}),
    now: T0,
  });
  expect(store.requestPlan(taskRef, T0).ok).toBe(true);
  const claimed = acquire(store, taskRef, "runner-a", {
    token: RUNNER_TOKEN,
    now: T0,
    newLeaseId: () => `lease-${taskId}`,
    ttlMs: 60 * 60_000,
  });
  expect(claimed.ok).toBe(true);
  const authority = store.routeAuthorityFor(taskRef, "planner");
  const runId = store.startRun({
    taskRef,
    leaseId: `lease-${taskId}`,
    runner: "runner-a",
    role: "planner",
    provider: "claude",
    sessionId: `planner-${taskId}`,
    branch: `standing-orders/${taskId}`,
    worktree: `/pool/${taskId}`,
    now: T0,
    ...(authority?.ok ? { route: authority.stamp } : {}),
  });
  store.stampRun(runId, { baseRevision: "a".repeat(40) });
  store.stampProviderStart(runId, T0);
  const sourced = plannerSourceOf(store, evidenceRoot, taskId, []);
  if (!sourced.ok) throw new Error(sourced.message);
  store.stampRun(runId, { scopeDigest: initial.digest });
  const sourceArtifact = storeEvidence(
    store,
    evidenceRoot,
    runId,
    "plan-contract",
    "planner-source.json",
    encodePlannerSource(sourced.source),
    "recorded before spend",
    T0,
  );
  const artifactId = storeEvidence(
    store,
    evidenceRoot,
    runId,
    "plan",
    "plan.md",
    Buffer.from(VALID_PLAN_DOC),
    "verified tree",
    T0,
  );
  const artifact = store.getArtifact(artifactId)!;
  if (options.tamperPlan) writeFileSync(join(evidenceRoot, artifact.key), "tampered plan");
  options.beforeFinalize?.(taskId, taskRef);
  const result = finalize(store, `lease-${taskId}`, {
    kind: "plan",
    runId,
    taskId,
    plan: {
      ...initial,
      goal: options.amendGoal ? "Rewrite billing completely" : initial.goal,
      amendment: options.amendGoal ? "Needed a rewrite" : null,
      plan: VALID_PLAN_DOC,
      ...(options.ownerQuestions === "unsaid" ? {} : { ownerQuestions: options.ownerQuestions ?? [] }),
    },
    artifact: options.missingPlan ? null : artifact,
    source: sourced.source,
    sourceArtifact,
    evidenceRoot,
    now: at,
  });
  return { taskId, taskRef, runId, result };
}

describe("lead-for-owner plan auto-approval", () => {
  let evidenceRoot: string;

  beforeEach(() => {
    evidenceRoot = mkdtempSync(join(tmpdir(), "so-lead-plan-"));
  });

  afterEach(() => {
    rmSync(evidenceRoot, { recursive: true, force: true });
  });

  test("Fast mode default-on auto-approves verified unchanged plan, records ledger & lead thread note, and builds", async () => {
    const { store } = setupStore("fast");
    try {
      const { thread } = store.openLeadThread("alex", "c".repeat(64), T0);
      const { taskId, taskRef, runId, result } = finalizePlannedTask(store, evidenceRoot);
      expect(result).toMatchObject({ ok: true, changes: 0 });

      const scope = store.getScope(taskId)!;
      expect(scope.approvalBasis).toBe("lead-for-owner");
      expect(scope.approvedBy).toBe("alex");
      expect(scope.approvedDigest).toBe(scope.digest);
      expect(scope.modeDigest).toMatch(/^lead:\d+$/);
      expect(approvalOf(scope)).toMatchObject({ approved: true, by: "alex" });
      expect(personApprovalOf(store, taskId)).toEqual({
        ok: false,
        why: "approved by your lead, not by a person",
      });

      // Ledger reason row matches modeDigest
      const rowId = Number(scope.modeDigest!.slice("lead:".length));
      const ledgerRow = store.handle.prepare("SELECT * FROM action_ledger WHERE id = ?").get(rowId) as Record<string, unknown>;
      expect(ledgerRow).toMatchObject({
        actor: "alex",
        repo: REPO,
        task_id: taskId,
        run_id: runId,
        action: LEAD_PLAN_APPROVED_ACTION,
        outcome: "lead-for-owner",
      });
      expect(JSON.parse(String(ledgerRow["detail"]))).toMatchObject({
        v: 1,
        via: "lead",
        owner: "alex",
        digest: scope.digest,
      });

      // Plan-ready notification says approved by your lead for you
      const notifications = store.handle
        .prepare("SELECT subject, body FROM notification WHERE kind = 'plan-ready' ORDER BY id DESC")
        .all() as Array<{ subject: string; body: string }>;
      expect(notifications.some(n => /approved by your lead for you/i.test(n.subject) && /approved by your lead for you/i.test(n.body))).toBe(true);

      // Lead thread gets one deduped line
      const messages = store.handle
        .prepare("SELECT role, text, activity FROM lead_message WHERE thread = ?")
        .all(thread.id) as Array<{ role: string; text: string; activity: string | null }>;
      expect(messages).toEqual([
        {
          role: "assistant",
          text: "I approved the plan for Fix invoice totals for you.",
          activity: `lead-approved:${taskId}:${scope.digest}`,
        },
      ]);
      // Calling noteLeadPlanApproved again dedupes on activity tag
      expect(noteLeadPlanApproved(store, "alex", taskId, scope.digest, later(2_000))).toBe(false);
      expect(store.handle.prepare("SELECT COUNT(*) AS n FROM lead_message WHERE thread = ?").get(thread.id)).toEqual({ n: 1 });

      // Dispatch + builder claim succeed
      expect(scopeApprovedForDispatch(store, taskRef, later(2_000))).toBe(true);
      expect(store.modeApprovalLive(taskRef, later(2_000))).toBe(true);
      const buildClaim = acquireIfReady(store, taskRef, "runner-a", {
        token: RUNNER_TOKEN,
        now: later(2_000),
        newLeaseId: () => "lease-build-1",
      });
      expect(buildClaim.ok).toBe(true);

      // The builder's own startup check: the mode belt and the dispatch proof both pass the lead seal.
      expect(store.modeApprovalLive(taskRef, later(3_000))).toBe(true);
      expect(proveApprovedProfile(store.getScope(taskId), builderGiven).ok).toBe(true);

      // The real builder passes every approval gate (approval, mode belt, walk, dispatch proof, settings, policy)
      // and stops only at the checkout check, which this test leaves unleased on purpose.
      const built = await build(store, {
        taskId,
        taskRef,
        runner: "runner-a",
        leaseId: "lease-build-1",
        worktree: `/pool/${taskId}`,
        branch: `standing-orders/${taskId}`,
        now: later(4_000),
        runId,
        git: () => {
          throw new Error("the build must stop at the unleased checkout before touching git");
        },
      });
      expect(built).toMatchObject({ ok: false, reason: "not-leased" });
    } finally {
      store.close();
    }
  });

  test("narrowing settings after the builder claimed makes the builder's startup check refuse, and the seal is kept", async () => {
    const { store } = setupStore("fast");
    try {
      store.setProjectCheckAccess(REPO, "sign-ins", "alex", T0, { may: "widen" });
      const { taskId, taskRef } = finalizePlannedTask(store, evidenceRoot, { taskId: "t-startup" });
      expect(store.getScope(taskId)?.approvalBasis).toBe("lead-for-owner");
      expect(acquireIfReady(store, taskRef, "runner-a", { token: RUNNER_TOKEN, now: later(2_000), newLeaseId: () => "lease-startup" }).ok).toBe(true);
      expect(store.modeApprovalLive(taskRef, later(2_500))).toBe(true);

      expect(store.setProjectCheckAccess(REPO, "sandboxed", "alex", later(3_000), { may: "narrow" })).not.toBeNull();
      // Claimed: the seal stays (history kept); only the start refuses.
      expect(store.getScope(taskId)?.approvalBasis).toBe("lead-for-owner");
      const result = await build(store, {
        taskId,
        taskRef,
        runner: "runner-a",
        leaseId: "lease-startup",
        worktree: `/pool/${taskId}`,
        branch: `standing-orders/${taskId}`,
        now: later(4_000),
        runId: 1,
        git: () => {
          throw new Error("the build must refuse before touching git");
        },
      });
      expect(result).toMatchObject({ ok: false, reason: "mode-ended" });
      expect(result.ok === false && result.message).toMatch(/a person approves it again/);
    } finally {
      store.close();
    }
  });

  test("falls back to open task lead thread when no general lead thread is open, and never opens a new thread", () => {
    const { store } = setupStore("fast");
    try {
      // No thread open: seal still succeeds and creates no thread
      const first = finalizePlannedTask(store, evidenceRoot, { taskId: "t-no-thread" });
      expect(first.result.ok).toBe(true);
      expect(store.getScope("t-no-thread")?.approvalBasis).toBe("lead-for-owner");
      expect(store.handle.prepare("SELECT COUNT(*) AS n FROM lead_thread").get()).toEqual({ n: 0 });

      // Open task thread only: receives the one-line note
      const { thread: taskThread } = store.openLeadThread("alex", "c".repeat(64), T0, { kind: "task", key: "t-task-thread" });
      const second = finalizePlannedTask(store, evidenceRoot, { taskId: "t-task-thread", title: "Tighten parser" });
      expect(second.result.ok).toBe(true);
      const msgs = store.handle.prepare("SELECT text FROM lead_message WHERE thread = ?").all(taskThread.id) as Array<{ text: string }>;
      expect(msgs).toEqual([{ text: "I approved the plan for Tighten parser for you." }]);
    } finally {
      store.close();
    }
  });

  test.each([
    ["mate-filed", { mode: "fast" as const, expected: true }],
    ["matching-check-access", { mode: "fast" as const, expected: true }],
    ["matching-mach-lookup", { mode: "fast" as const, expected: true }],
    ["secure-mode", { mode: "secure" as const, expected: false }],
    ["setting-off", { mode: "fast" as const, expected: false }],
    ["amended-contract", { mode: "fast" as const, expected: false }],
    ["missing-plan", { mode: "fast" as const, expected: false }],
    ["tampered-plan", { mode: "fast" as const, expected: false }],
    ["protected-path", { mode: "fast" as const, expected: false }],
    ["protect-project", { mode: "fast" as const, expected: false }],
    ["requester-rule", { mode: "fast" as const, expected: false }],
    ["wider-check-access", { mode: "fast" as const, expected: false }],
    ["wider-mach-lookup", { mode: "fast" as const, expected: process.platform !== "win32" }],
    ["youiyoux-intake", { mode: "fast" as const, expected: false }],
    ["github-import", { mode: "fast" as const, expected: false }],
    ["release-check", { mode: "fast" as const, expected: false }],
    ["release-terms", { mode: "fast" as const, expected: false }],
    ["coordinator-author", { mode: "fast" as const, expected: false }],
    ["scout-author", { mode: "fast" as const, expected: false }],
    ["second-approver", { mode: "fast" as const, expected: false }],
    ["open-owner-choice", { mode: "fast" as const, expected: false }],
    ["owner-choices-unsaid", { mode: "fast" as const, expected: false }],
  ])("policy wall matrix: %s", (scenario, { mode, expected }) => {
    const { store, token } = setupStore(mode);
    try {
      const { thread } = store.openLeadThread("alex", "c".repeat(64), T0);
      if (scenario === "setting-off") setLeadPlanApproval(store, REPO, false, "alex", T0);
      if (scenario === "protected-path") {
        store.setApprovalRules(REPO, { notRequester: false, protectProject: false, protectedPaths: ["src/billing.ts"] }, "alex", T0);
      }
      if (scenario === "protect-project") {
        store.setApprovalRules(REPO, { notRequester: false, protectProject: true, protectedPaths: [] }, "alex", T0);
      }
      if (scenario === "requester-rule") {
        store.setApprovalRules(REPO, { notRequester: true, protectProject: false, protectedPaths: [] }, "alex", T0);
      }
      if (scenario === "matching-check-access" || scenario === "wider-check-access") {
        store.setProjectCheckAccess(REPO, "sign-ins", "alex", T0, { may: "widen" });
      }
      if (scenario === "matching-mach-lookup" || scenario === "wider-mach-lookup") {
        store.setProjectSandbox(REPO, { readDeny: [], machLookup: ["com.example.tool"] }, "alex", T0);
      }

      const { taskId, taskRef } = finalizePlannedTask(store, evidenceRoot, {
        taskId: `t-${scenario}`,
        proposedVia:
          scenario === "mate-filed"
            ? "mate"
            : scenario === "coordinator-author"
              ? "coordinator"
              : scenario === "scout-author"
                ? "scout"
                : null,
        ...(scenario === "requester-rule" ? { filedBy: { name: "alex", kind: "person" as const } } : {}),
        amendGoal: scenario === "amended-contract",
        ...(scenario === "owner-choices-unsaid" ? { ownerQuestions: "unsaid" as const } : scenario !== "open-owner-choice" ? {} : { ownerQuestions: [{
          recap: "Orders need a fee.", question: "What share do you keep?", recommendation: "ten",
          options: [{ id: "ten", label: "10%", consequence: "You keep 10%", reversible: true }, { id: "twenty", label: "20%", consequence: "You keep 20%", reversible: true }],
        }] }),
        missingPlan: scenario === "missing-plan",
        tamperPlan: scenario === "tampered-plan",
        beforeFinalize: (id) => {
          if (scenario === "wider-check-access") {
            // Narrow the project setting back to sandboxed after the scope was filed with sign-ins
            store.setProjectCheckAccess(REPO, "sandboxed", "alex", later(10), { may: "narrow" });
          }
          if (scenario === "wider-mach-lookup") {
            // Remove machLookup from project sandbox after the scope was filed with it
            store.setProjectSandbox(REPO, { readDeny: [], machLookup: [] }, "alex", later(10));
          }
          if (scenario === "youiyoux-intake") {
            store.handle.prepare("UPDATE task_ref SET filed_via = ? WHERE external_id = ?").run(YOUIYOUX_FILED_VIA, id);
          }
          if (scenario === "github-import") {
            store.handle.prepare("UPDATE task_ref SET filed_via = ? WHERE external_id = ?").run(ISSUE_IMPORT_FILED_VIA, id);
          }
          if (scenario === "release-check") {
            store.handle.prepare("UPDATE task_scope SET release_check_json = ? WHERE task_id = ?").run(
              JSON.stringify({ v: 1, repo: REPO, packageVersion: "1.2.3", pr: 42, branch: "release/1.2.3", base: "main", approvedSha: "a".repeat(40) }),
              id,
            );
          }
          if (scenario === "release-terms") {
            store.handle.prepare("UPDATE task_scope SET release_terms_json = ? WHERE task_id = ?").run(
              JSON.stringify({
                v: 1,
                repo: REPO,
                packageVersion: "1.2.3",
                pr: 42,
                branch: "release/1.2.3",
                base: "main",
                approvedSha: "a".repeat(40),
                policy: {
                  carry: true,
                  limits: { lines: 200, files: 10, churn: 400 },
                  protectProject: false,
                  protectedPaths: [],
                  unsandboxedCarry: false,
                },
                grant: { id: 1, digest: "g".repeat(32) },
                access: "sandboxed",
                expiresAt: later(86_400_000).toISOString(),
              }),
              id,
            );
          }
          if (scenario === "second-approver") {
            addApprover(store, "vera", later(10), { name: "alex", token });
            expect(ownerMode(store, later(20))).toBe("secure");
          }
        },
      });

      const scope = store.getScope(taskId)!;
      if (scenario === "wider-mach-lookup" && process.platform !== "win32") {
        expect(scope.profile?.fencePolicy).toBe(3);
        expect(scope.profile?.machLookup).toBeUndefined();
      }
      expect(store.scopeSealed(taskId)).toBe(expected);
      expect(scopeApprovedForDispatch(store, taskRef, later(2_000))).toBe(expected);
      if (expected) expect(store.modeApprovalLive(taskRef, later(2_000))).toBe(true);

      const msgs = store.handle.prepare("SELECT text FROM lead_message WHERE thread = ?").all(thread.id);
      if (expected) {
        expect(scope.approvalBasis).toBe("lead-for-owner");
        expect(scope.approvedBy).toBe("alex");
        expect(msgs).toHaveLength(1);
      } else {
        expect(scope.approvalBasis).toBeNull();
        expect(msgs).toHaveLength(0);
      }
    } finally {
      store.close();
    }
  });

  test("switching to Secure mode or turning the setting off takes back unstarted lead-for-owner seals in the same transaction", () => {
    const { store } = setupStore("fast");
    try {
      const { taskId: t1, taskRef: ref1 } = finalizePlannedTask(store, evidenceRoot, { taskId: "t-unstarted-1" });
      expect(store.getScope(t1)?.approvalBasis).toBe("lead-for-owner");
      expect(scopeApprovedForDispatch(store, ref1, later(2_000))).toBe(true);

      // Switching to Secure withdraws unstarted seal
      setOwnerMode(store, "secure", "alex", later(3_000));
      expect(store.scopeSealed(t1)).toBe(false);
      expect(store.getScope(t1)?.approvalBasis).toBeNull();
      expect(scopeApprovedForDispatch(store, ref1, later(3_000))).toBe(false);

      // Back to Fast mode: turning the project setting off also withdraws unstarted seal and records before -> after
      setOwnerMode(store, "fast", "alex", later(4_000));
      const { taskId: t2, taskRef: ref2 } = finalizePlannedTask(store, evidenceRoot, { taskId: "t-unstarted-2", at: later(5_000) });
      expect(store.getScope(t2)?.approvalBasis).toBe("lead-for-owner");
      const off = setLeadPlanApproval(store, REPO, false, "alex", later(6_000));
      expect(off).toEqual({ before: true, after: false, changed: true, withdrawn: [t2] });
      expect(store.scopeSealed(t2)).toBe(false);
      expect(scopeApprovedForDispatch(store, ref2, later(6_000))).toBe(false);
      const ledger = store.handle
        .prepare("SELECT outcome, detail FROM action_ledger WHERE repo = ? AND action = ? ORDER BY id DESC LIMIT 1")
        .get(REPO, LEAD_PLAN_APPROVAL_ACTION);
      expect(ledger).toEqual({ outcome: "off", detail: "The lead approves build plans: On → Off" });
    } finally {
      store.close();
    }
  });

  test.each([
    ["protected-path", { notRequester: false, protectProject: false, protectedPaths: ["src/billing.ts"] }],
    ["protect-project", { notRequester: false, protectProject: true, protectedPaths: [] as string[] }],
    ["requester-rule", { notRequester: true, protectProject: false, protectedPaths: [] as string[] }],
  ])("approval rules changed after the lead approved (%s) withdraw the queued seal and refuse dispatch", (scenario, rules) => {
    const { store } = setupStore("fast");
    try {
      const { taskId, taskRef } = finalizePlannedTask(store, evidenceRoot, {
        taskId: `t-rules-${scenario}`,
        filedBy: { name: "alex", kind: "person" },
      });
      // A second queued task, not touching the path and not filed by the owner, keeps its seal unless the whole project is protected.
      const other = finalizePlannedTask(store, evidenceRoot, { taskId: `t-other-${scenario}`, touches: ["docs/readme.md"] });
      expect(store.getScope(taskId)?.approvalBasis).toBe("lead-for-owner");
      expect(scopeApprovedForDispatch(store, taskRef, later(2_000))).toBe(true);

      store.setApprovalRules(REPO, rules, "alex", later(3_000));

      expect(store.scopeSealed(taskId)).toBe(false);
      expect(store.getScope(taskId)?.approvalBasis).toBeNull();
      expect(scopeApprovedForDispatch(store, taskRef, later(4_000))).toBe(false);
      expect(store.modeApprovalLive(taskRef, later(4_000))).toBe(true); // unsealed: no mode authority to remove
      expect(acquireIfReady(store, taskRef, "runner-a", { token: RUNNER_TOKEN, now: later(4_000), newLeaseId: () => `lease-b-${scenario}` }).ok).toBe(false);
      const withdrawn = store.handle
        .prepare("SELECT subject, body FROM notification WHERE dedupe_key LIKE ?")
        .all(`lead-plan-withdrawn:${taskId}:%`);
      expect(withdrawn).toEqual([{ subject: "Plan needs your approval", body: "This project's approval rules changed. Approve this plan before it builds." }]);

      const otherSealed = store.getScope(other.taskId)?.approvalBasis === "lead-for-owner";
      expect(otherSealed).toBe(scenario !== "protect-project");
      expect(scopeApprovedForDispatch(store, other.taskRef, later(4_000))).toBe(scenario !== "protect-project");
    } finally {
      store.close();
    }
  });

  test("a rules change that races the withdrawal still refuses dispatch at both belts", () => {
    const { store } = setupStore("fast");
    try {
      const { taskId, taskRef } = finalizePlannedTask(store, evidenceRoot, { taskId: "t-race" });
      expect(scopeApprovedForDispatch(store, taskRef, later(2_000))).toBe(true);
      // Written straight to the table: no withdrawal ran, the seal is still on the row.
      store.handle
        .prepare("INSERT INTO approval_policy (repo, not_requester, protect_project, protected_paths, updated_by, updated_at) VALUES (?,?,?,?,?,?)")
        .run(REPO, 0, 0, JSON.stringify(["src/billing.ts"]), "alex", later(3_000).toISOString());
      expect(store.getScope(taskId)?.approvalBasis).toBe("lead-for-owner");
      expect(scopeApprovedForDispatch(store, taskRef, later(4_000))).toBe(false);
      expect(store.modeApprovalLive(taskRef, later(4_000))).toBe(false);
      expect(acquireIfReady(store, taskRef, "runner-a", { token: RUNNER_TOKEN, now: later(4_000), newLeaseId: () => "lease-race" }).ok).toBe(false);
    } finally {
      store.close();
    }
  });

  test("a running lead-approved task keeps its seal when approval rules change", () => {
    const { store } = setupStore("fast");
    try {
      const { taskId, taskRef } = finalizePlannedTask(store, evidenceRoot, { taskId: "t-running" });
      expect(acquireIfReady(store, taskRef, "runner-a", { token: RUNNER_TOKEN, now: later(2_000), newLeaseId: () => "lease-running" }).ok).toBe(true);
      store.setApprovalRules(REPO, { notRequester: false, protectProject: false, protectedPaths: ["src/billing.ts"] }, "alex", later(3_000));
      expect(store.getScope(taskId)?.approvalBasis).toBe("lead-for-owner");
      expect(store.handle.prepare("SELECT COUNT(*) AS n FROM notification WHERE dedupe_key LIKE 'lead-plan-withdrawn:%'").get()).toEqual({ n: 0 });
    } finally {
      store.close();
    }
  });

  const withdrawnNotes = (store: Store, taskId: string) =>
    store.handle.prepare("SELECT kind, subject, body FROM notification WHERE dedupe_key LIKE ?").all(`lead-plan-withdrawn:${taskId}:%`);

  test.each([
    [
      "narrowed check access", false,
      (store: Store) => store.setProjectCheckAccess(REPO, "sign-ins", "alex", T0, { may: "widen" }),
      (store: Store, at: Date) => expect(store.setProjectCheckAccess(REPO, "sandboxed", "alex", at, { may: "narrow" })).not.toBeNull(),
      "This project's check access changed. Approve this plan before it builds.",
    ],
    [
      "removed macOS service", process.platform !== "win32",
      (store: Store) => store.setProjectSandbox(REPO, { readDeny: [], machLookup: ["com.example.tool"] }, "alex", T0),
      (store: Store, at: Date) => expect(store.setProjectSandbox(REPO, { readDeny: [], machLookup: [] }, "alex", at)).not.toBeNull(),
      "This project's sandbox settings changed. Approve this plan before it builds.",
    ],
  ])("%s after the lead approved only withdraws a plan that used that access", (_name, stillApproved, widen, narrow, reason) => {
    const { store } = setupStore("fast");
    try {
      // A plain plan filed before the widening (default sandbox) is untouched by the narrowing.
      const plain = finalizePlannedTask(store, evidenceRoot, { taskId: "t-plain" });
      widen(store);
      const { taskId, taskRef } = finalizePlannedTask(store, evidenceRoot, { taskId: "t-narrowed" });
      expect(store.getScope(taskId)?.approvalBasis).toBe("lead-for-owner");
      expect(scopeApprovedForDispatch(store, taskRef, later(2_000))).toBe(true);
      const planBefore = store.refForId(taskRef)?.plan;

      const before = store.getScope(taskId);
      narrow(store, later(3_000));
      if (stillApproved) expect(store.getScope(taskId)).toEqual(before);

      expect(store.scopeSealed(taskId)).toBe(stillApproved);
      expect(store.getScope(taskId)?.approvalBasis).toBe(stillApproved ? "lead-for-owner" : null);
      expect(approvalOf(store.getScope(taskId)).approved).toBe(stillApproved);
      expect(scopeApprovedForDispatch(store, taskRef, later(4_000))).toBe(stillApproved);
      expect(store.modeApprovalLive(taskRef, later(4_000))).toBe(true);
      expect(acquireIfReady(store, taskRef, "runner-a", { token: RUNNER_TOKEN, now: later(4_000), newLeaseId: () => "lease-narrowed" }).ok).toBe(stillApproved);
      expect(withdrawnNotes(store, taskId)).toEqual(stillApproved ? [] : [{ kind: "plan-ready", subject: "Plan needs your approval", body: reason }]);
      // Never reruns work: the planner is not asked again.
      expect(store.refForId(taskRef)?.plan).toBe(planBefore);
      expect(planBefore).not.toBe("requested");

      expect(store.getScope(plain.taskId)?.approvalBasis).toBe("lead-for-owner");
      expect(scopeApprovedForDispatch(store, plain.taskRef, later(4_000))).toBe(true);
      expect(withdrawnNotes(store, plain.taskId)).toEqual([]);
    } finally {
      store.close();
    }
  });

  test.each([
    [
      "check access", false,
      (store: Store) => store.setProjectCheckAccess(REPO, "sign-ins", "alex", T0, { may: "widen" }),
      (store: Store) => store.handle.prepare("UPDATE project_check_access SET level = 'sandboxed' WHERE repo = ?").run(REPO),
    ],
    [
      "macOS services", process.platform !== "win32",
      (store: Store) => store.setProjectSandbox(REPO, { readDeny: [], machLookup: ["com.example.tool"] }, "alex", T0),
      (store: Store) => store.handle.prepare("UPDATE project_sandbox SET mach_lookup_json = '[]' WHERE repo = ?").run(REPO),
    ],
  ])("%s narrowed straight in the table affects dispatch and claims only for access in the plan", (_name, stillApproved, widen, narrowRaw) => {
    const { store } = setupStore("fast");
    try {
      widen(store);
      const { taskId, taskRef } = finalizePlannedTask(store, evidenceRoot, { taskId: "t-raw" });
      expect(scopeApprovedForDispatch(store, taskRef, later(2_000))).toBe(true);
      const planBefore = store.refForId(taskRef)?.plan;

      const before = store.getScope(taskId);
      narrowRaw(store);
      // No writer ran, so the seal is still on the row until the claim.
      expect(store.getScope(taskId)?.approvalBasis).toBe("lead-for-owner");
      expect(scopeApprovedForDispatch(store, taskRef, later(4_000))).toBe(stillApproved);
      expect(store.modeApprovalLive(taskRef, later(4_000))).toBe(stillApproved);
      expect(withdrawnNotes(store, taskId)).toEqual([]);

      // The claim returns the plan to the person only when the approved access changed.
      expect(acquireIfReady(store, taskRef, "runner-a", { token: RUNNER_TOKEN, now: later(4_000), newLeaseId: () => "lease-raw" }).ok).toBe(stillApproved);
      expect(store.getScope(taskId)?.approvalBasis).toBe(stillApproved ? "lead-for-owner" : null);
      expect(store.scopeSealed(taskId)).toBe(stillApproved);
      if (stillApproved) expect(store.getScope(taskId)).toEqual(before);
      expect(withdrawnNotes(store, taskId)).toEqual(stillApproved ? [] : [
        { kind: "plan-ready", subject: "Plan needs your approval", body: "This project's settings changed since your lead approved this plan. Approve it before it builds." },
      ]);
      expect(store.refForId(taskRef)?.plan).toBe(planBefore);
    } finally {
      store.close();
    }
  });

  test("the raw claim's mode belt also returns a lead plan the current settings no longer cover", () => {
    const { store } = setupStore("fast");
    try {
      store.setProjectCheckAccess(REPO, "sign-ins", "alex", T0, { may: "widen" });
      const { taskId, taskRef } = finalizePlannedTask(store, evidenceRoot, { taskId: "t-raw-acquire" });
      store.handle.prepare("UPDATE project_check_access SET level = 'sandboxed' WHERE repo = ?").run(REPO);
      const refused = acquire(store, taskRef, "runner-a", { token: RUNNER_TOKEN, now: later(4_000), newLeaseId: () => "lease-raw-acquire" });
      expect(refused).toMatchObject({ ok: false, reason: "mode-ended" });
      expect(store.getScope(taskId)?.approvalBasis).toBeNull();
      expect(withdrawnNotes(store, taskId)).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  test("pending notes from a removed project stay out of a narrowed account's new conversation", async () => {
    const { store } = setupStore("fast");
    try {
      finalizePlannedTask(store, evidenceRoot, { taskId: "t-private" });
      store.saveApprover("admin", "h".repeat(64), T0);
      expect(store.setAccountProjects("alex", ["/another"], "admin", later(1)).ok).toBe(true);
      const { verifyApproverStanding } = await import("./principal.js");
      const me = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, ["/another"], "personal");
      if (!me.ok) throw Error(me.reason);
      const { thread } = store.openLeadThread("alex", me.who, later(5000));
      expect(store.listLeadMessages(thread.id, 10)).toEqual([]);
    } finally { store.close(); }
  });

  test("a plan approved before any lead thread existed shows its note once, on the owner's lead thread", () => {
    const { store, token } = setupStore("fast");
    try {
      const { taskId } = finalizePlannedTask(store, evidenceRoot, { taskId: "t-late-note" });
      const digest = store.getScope(taskId)!.digest;
      expect(store.handle.prepare("SELECT COUNT(*) AS n FROM lead_thread").get()).toEqual({ n: 0 });

      const { thread } = store.openLeadThread("alex", "c".repeat(64), later(5_000));
      const notes = () => store.handle.prepare("SELECT thread, text, activity FROM lead_message WHERE activity LIKE 'lead-approved:%' ORDER BY id").all();
      expect(notes()).toEqual([{ thread: thread.id, text: "I approved the plan for Fix invoice totals for you.", activity: `lead-approved:${taskId}:${digest}` }]);

      // Reopening the live thread, or opening under a new ceiling, adds none.
      expect(store.openLeadThread("alex", "c".repeat(64), later(6_000)).thread.id).toBe(thread.id);
      const changed = store.openLeadThread("alex", "d".repeat(64), later(7_000));
      expect(changed.ceilingChanged).toBe(true);
      expect(notes()).toHaveLength(1);

      // Another approver never sees it.
      addApprover(store, "vera", later(8_000), { name: "alex", token });
      const vera = store.openLeadThread("vera", "c".repeat(64), later(9_000)).thread;
      expect(store.handle.prepare("SELECT COUNT(*) AS n FROM lead_message WHERE thread = ?").get(vera.id)).toEqual({ n: 0 });

      // Outside the 14-day window, nothing is delivered.
      store.closeLeadThreadsFor("alex", later(10_000));
      store.handle.prepare("DELETE FROM lead_message WHERE activity LIKE 'lead-approved:%'").run();
      const stale = store.openLeadThread("alex", "c".repeat(64), new Date(T0.getTime() + 15 * 24 * 60 * 60_000)).thread;
      expect(store.handle.prepare("SELECT COUNT(*) AS n FROM lead_message WHERE thread = ?").get(stale.id)).toEqual({ n: 0 });
    } finally {
      store.close();
    }
  });

  test("21 plans approved before the first lead thread: the oldest note arrives on the next thread, once", () => {
    const { store } = setupStore("fast");
    try {
      const ids = Array.from({ length: 21 }, (_, i) => `t-many-${String(i).padStart(2, "0")}`);
      for (const id of ids) expect(finalizePlannedTask(store, evidenceRoot, { taskId: id, title: `Task ${id}` }).result.ok).toBe(true);
      const notes = () =>
        (store.handle.prepare("SELECT activity FROM lead_message WHERE activity LIKE 'lead-approved:%' ORDER BY id").all() as Array<{ activity: string }>)
          .map(row => row.activity.split(":")[1]);

      store.openLeadThread("alex", "c".repeat(64), later(5_000));
      expect(notes()).toEqual(ids.slice(1));

      // A new ceiling closes that thread (its text kept) and opens another, which catches up on the rest.
      expect(store.openLeadThread("alex", "d".repeat(64), later(7_000)).ceilingChanged).toBe(true);
      expect(notes()).toEqual([...ids.slice(1), ids[0]]);
    } finally {
      store.close();
    }
  });

  test("a plan approved before any lead thread existed shows its note once on that task's own lead thread", () => {
    const { store } = setupStore("fast");
    try {
      const { taskId } = finalizePlannedTask(store, evidenceRoot, { taskId: "t-task-late" });
      const other = finalizePlannedTask(store, evidenceRoot, { taskId: "t-task-other" });
      const digest = store.getScope(taskId)!.digest;
      const notes = () => store.handle.prepare("SELECT thread, activity FROM lead_message WHERE activity LIKE 'lead-approved:%' ORDER BY id").all();

      const { thread } = store.openLeadThread("alex", "c".repeat(64), later(5_000), { kind: "task", key: taskId });
      expect(notes()).toEqual([{ thread: thread.id, activity: `lead-approved:${taskId}:${digest}` }]);

      // Reopening adds none; the general thread later gets only the other task's note.
      expect(store.openLeadThread("alex", "c".repeat(64), later(6_000), { kind: "task", key: taskId }).thread.id).toBe(thread.id);
      const general = store.openLeadThread("alex", "c".repeat(64), later(7_000)).thread;
      expect(notes()).toEqual([
        { thread: thread.id, activity: `lead-approved:${taskId}:${digest}` },
        { thread: general.id, activity: `lead-approved:${other.taskId}:${store.getScope(other.taskId)!.digest}` },
      ]);
    } finally {
      store.close();
    }
  });

  test("forged or stale lead-for-owner rows fail closed at seal and dispatch, and SQL uses work_completion index", () => {
    const { store } = setupStore("fast");
    try {
      // Forged evidence refused at sealScopeApproval
      store.createTask({ id: "t-forged", title: "Forged" }, T0);
      const ref = store.refFor("built-in", "t-forged").id;
      store.placeTask(ref, REPO);
      propose(store, {
        taskId: "t-forged",
        goal: "Forged",
        touches: ["src/a.ts"],
        acceptance: [{ id: "c1", statement: "ok", how: null, evidence: ["check"] }],
        now: T0,
      });
      expect(store.sealScopeApproval("t-forged", "alex", T0, {}, { kind: "lead-for-owner", modeDigest: "lead:999999" })).toBe(false);

      // Hand-written DB row stands on nothing in SQL dispatch
      store.handle
        .prepare("UPDATE task_scope SET approved_at = ?, approved_by = 'alex', approved_digest = digest, approval_basis = 'lead-for-owner', mode_digest = 'lead:999999' WHERE task_id = 't-forged'")
        .run(T0.toISOString());
      expect(scopeApprovedForDispatch(store, ref, later(1_000))).toBe(false);
      expect(store.modeApprovalLive(ref, later(1_000))).toBe(false);

      // Prepared candidate (deploy gate) is refused by both approvePlanForOwner and direct sealScopeApproval
      store.createTask({ id: "t-cand", title: "Release candidate" }, T0);
      const candRef = store.refFor("built-in", "t-cand").id;
      store.placeTask(candRef, REPO);
      propose(store, {
        taskId: "t-cand",
        goal: "Ship candidate",
        touches: ["src/a.ts"],
        candidate: "b".repeat(40),
        acceptance: [{ id: "c1", statement: "ok", how: null, evidence: ["check"] }],
        now: T0,
      });
      expect(approvePlanForOwner(store, "t-cand", 1, true, later(1_000))).toBe(false);
      expect(store.scopeSealed("t-cand")).toBe(false);

      // Query plan seeks work_completion index, never scanning project ledger
      const plan = store.handle
        .prepare(`EXPLAIN QUERY PLAN SELECT ${authorityStandsSql("sc", "r.repo", "?")} FROM task_scope sc JOIN task_ref r ON r.external_id = sc.task_id`)
        .all(T0.toISOString(), T0.toISOString(), T0.toISOString(), T0.toISOString())
        .map(row => String(row["detail"]))
        .join("\n");
      expect(plan).toMatch(/SEARCH lp_set USING (COVERING )?INDEX work_completion \(task_id=\? AND action=\?\)/);
      const settingPlan = store.handle
        .prepare(`EXPLAIN QUERY PLAN SELECT ${leadPlanApprovalSql("?")}`)
        .all(REPO)
        .map(row => String(row["detail"]))
        .join("\n");
      expect(settingPlan).toMatch(/USING (COVERING )?INDEX work_completion \(task_id=\? AND action=\?\)/);
    } finally {
      store.close();
    }
  });

  test("approval words read 'Approved by your lead for <owner>' across projections and evidence pack", () => {
    const { store } = setupStore("fast");
    try {
      const { taskId } = finalizePlannedTask(store, evidenceRoot, { taskId: "t-words" });
      const scope = store.getScope(taskId)!;
      const approval = approvalOf(scope);
      expect(approval.approved).toBe(true);

      const kit = approvedKitOf(scope, approval, null);
      expect(kit).toMatchObject({ by: "alex", viaLead: true, automatic: false });

      const rows = stepRowsOf({
        journey: [{ key: "approve", label: "Approval", state: "done" }],
        scout: false,
        status: null,
        approved: kit,
      });
      expect(rows?.[0]?.sentence).toBe("Approved by your lead for alex");

      const pack = evidencePack(store, taskId, { repos: [REPO], principal: "operator" }, "alex", later(2_000), evidenceRoot);
      expect(pack?.versions[0]?.scope?.approved?.basis).toBe("lead-for-owner");
      expect(standaloneEvidenceHtml(pack!)).toContain("Approved by your lead for alex");
    } finally {
      store.close();
    }
  });

  test("Settings -> Project switch and POST /settings/project/lead-plans over HTTP (Fast & Secure)", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-lead-plans-http-")));
    const store = openStore(":memory:");
    const added = addApprover(store, "alex", T0);
    if (!added.ok) throw new Error("bootstrap failed");
    setOwnerMode(store, "fast", "alex", T0);
    const server = createDecisionServer({
      store,
      evidenceRoot: dir,
      repos: [dir],
      terminalHost: null,
      configDir: dir,
      publicUrl: "https://console.example.com",
      allowedHosts: ["127.0.0.1:4180", "console.example.com"],
    } as Parameters<typeof createDecisionServer>[0]);
    try {
      const login = await serverRequest(
        server,
        "/login",
        { origin: "http://127.0.0.1:4180", "content-type": "application/x-www-form-urlencoded" },
        { method: "POST", body: new URLSearchParams({ name: "alex", token: added.token }).toString() },
      );
      const cookie = login.headers
        .getSetCookie()
        .map(one => one.split(";")[0]!)
        .find(one => one.startsWith("standing-orders_session="))!;

      const pageFast = await serverRequest(server, `/settings/project?repo=${encodeURIComponent(dir)}`, { cookie });
      expect(pageFast.status).toBe(200);
      expect(pageFast.body).toContain("The lead approves build plans");
      expect(pageFast.body).not.toContain("Only in Fast mode");
      const csrfMatch = /name="csrf" value="([^"]+)"/.exec(pageFast.body);
      expect(csrfMatch).not.toBeNull();
      const csrf = csrfMatch![1]!;

      // Off takes one click (no password)
      const turnOff = await serverRequest(
        server,
        "/settings/project/lead-plans",
        { cookie, origin: "http://127.0.0.1:4180", "content-type": "application/x-www-form-urlencoded" },
        { method: "POST", body: new URLSearchParams({ csrf, repo: dir, action: "off" }).toString() },
      );
      expect(turnOff.status).toBe(303);
      expect(leadPlanApprovalSetting(store, dir, later(1_000)).enabled).toBe(false);

      // On over public HTTPS (not fast-owner) refuses without password
      const publicNoPw = await serverRequest(
        server,
        "/settings/project/lead-plans",
        {
          cookie,
          host: "console.example.com",
          origin: "https://console.example.com",
          "x-forwarded-proto": "https",
          "x-forwarded-for": "203.0.113.10",
          "content-type": "application/x-www-form-urlencoded",
        },
        { method: "POST", body: new URLSearchParams({ csrf, repo: dir, action: "on" }).toString() },
      );
      expect(publicNoPw.status).toBe(303);
      expect(publicNoPw.headers.get("location")).toContain("problem=");
      expect(leadPlanApprovalSetting(store, dir, later(1_000)).enabled).toBe(false);

      // Enabling delegation requires a fresh credential even on loopback.
      const fastOn = await serverRequest(
        server,
        "/settings/project/lead-plans",
        { cookie, origin: "http://127.0.0.1:4180", "content-type": "application/x-www-form-urlencoded" },
        { method: "POST", body: new URLSearchParams({ csrf, repo: dir, action: "on" }).toString() },
      );
      expect(fastOn.status).toBe(303);
      expect(fastOn.headers.get("location")).toContain("problem=");
      expect(leadPlanApprovalSetting(store, dir, later(1_000)).enabled).toBe(false);
      const confirmed = await serverRequest(
        server,
        "/settings/project/lead-plans",
        { cookie, origin: "http://127.0.0.1:4180", "content-type": "application/x-www-form-urlencoded" },
        { method: "POST", body: new URLSearchParams({ csrf, repo: dir, action: "on", password: added.token }).toString() },
      );
      expect(confirmed.headers.get("location")).toContain("said=");
      expect(leadPlanApprovalSetting(store, dir, later(1_000)).enabled).toBe(true);

      // In Secure mode, Settings -> Project shows "Only in Fast mode."
      setOwnerMode(store, "secure", "alex", later(2_000));
      const pageSecure = await serverRequest(server, `/settings/project?repo=${encodeURIComponent(dir)}`, { cookie });
      expect(pageSecure.status).toBe(200);
      expect(pageSecure.body).toContain("The lead approves build plans");
      expect(pageSecure.body).toContain("Only in Fast mode");
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
