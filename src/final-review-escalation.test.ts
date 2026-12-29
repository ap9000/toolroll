/**
 * rm-86: Independent final review pass + escalation (plan-v2 §2.4 & §2.6).
 *
 * Proves:
 *  1. After a review loop converges cleanly with a second review-eligible model configured, Toolroll queues one
 *     independent `final` pass on a DIFFERENT model over the WHOLE change (`pass_mode = 'full'`, never incremental).
 *  2. Pending final pass holds `candidateReviewStanding` (`finalPassBlocker: "pending"`) and `build_review.state = 'pending'`.
 *  3. Agreement on the final pass settles cleanly and never loops (bounded: one pass).
 *  4. Disagreement (primary clean vs final HIGH blocker) escalates to the person with BOTH views, without sending
 *     back or looping (`sentBackAs: null`, `state = 'with-person'`, `escalation = 'person'`, notification + artifact).
 *  5. 3-boundary admission refuses a `final` pass before a clean `primary` pass and refuses unconfigured models.
 *  6. Escalation (§2.6): immediate `question` / `bounces > 2` goes to active Lead owner for 1 triage hop (cannot close
 *     blockers), then post-Lead bounce escalates to `person`; solo mode goes straight to `person`.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { stubReviewRemote } from "../test/review-remotes.js";
import { assignmentCardOf } from "./assignment-presentation.js";
import { stepCardsOf } from "./engine-reads.js";
import { resultStep } from "./companion/result-step.js";
import { assignmentOf } from "./assignment.js";
import { buildReviewOf, buildReviewPass, finalReviewDisagreementOf, selectIndependentFinalReviewer } from "./build-review.js";
import type { Runner } from "./builder.js";
import type { BuildFinding } from "./contracts/review-findings.js";
import { maybeRequestAutoReview } from "./dispose.js";
import { readVerifiedArtifact, storeEvidence } from "./evidence.js";
import {
  attachFindings,
  candidateReviewStanding,
  escalateFindingToPerson,
  findingsOfTask,
  getFinding,
  resendFinding,
  saveFindingAnswer,
  sendFinding,
  settleFindingAnswers,
} from "./findings.js";
import { modeDigestOf, modeTermsJson, presetTerms } from "./modes.js";
import { runOperate } from "./operate.js";
import { register } from "./runner.js";
import { addApprover, approve, propose } from "./scope.js";
import { openStore, type Store } from "./store.js";
import { sealVerificationReceipt } from "./verification-evidence.js";
import { fakePid } from "../test/fake-pid.js";

const REPO = "/repos/final-review";
const BASE = "b".repeat(40);
const HEAD_1 = "2".repeat(40);
const HEAD_2 = "3".repeat(40);
const PATCH = [
  "diff --git a/src/payouts.ts b/src/payouts.ts",
  "--- a/src/payouts.ts",
  "+++ b/src/payouts.ts",
  "@@ -1,2 +1,4 @@",
  "+export const limit = 100;",
  "+export const allowed = (n: number) => n > 0 && n <= limit;",
  "",
].join("\n");
const OK = { code: 0, stdout: "", stderr: "", timedOut: false, notFound: false };

let dir: string;
let db: string;
let root: string;
let store: Store;
let token: string;
let reviewPatch = PATCH;

const now = () => new Date();

function invariantsFromPrompt(prompt: string): { id: string; status: "satisfied"; note: string }[] {
  const ids = [...new Set([...prompt.matchAll(/^\| ([^\s:]+:[^\s[]+) \[/gm)].map(m => m[1]!))];
  return ids.map(id => ({ id, status: "satisfied" as const, note: "Verified." }));
}

function scriptedReviewer(
  replyFor: (call: { file: string; args: readonly string[]; prompt: string; index: number }) => BuildFinding[],
  calls: { file: string; args: string[]; prompt: string }[] = [],
): Runner {
  return async (file, args, options) => {
    const prompt = options?.stdin ?? (args.includes("-p") ? args[args.indexOf("-p") + 1] ?? "" : "");
    const index = calls.length;
    calls.push({ file, args: [...args], prompt });
    options?.onSpawn?.(fakePid(index + 1));
    const findings = replyFor({ file, args, prompt, index });
    const invariants = invariantsFromPrompt(prompt);
    const payload = { version: 1, findings, ...(invariants.length === 0 ? {} : { invariants }) };
    // Codex returns JSONL turn/item events; Claude returns structured_output JSON.
    if (file === "codex" || args.includes("exec")) {
      const line = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(payload) } });
      return { ...OK, stdout: `${line}\n` };
    }
    return { ...OK, stdout: JSON.stringify({ structured_output: payload, session_id: `rev-${index + 1}` }) };
  };
}

function fileTask(taskId: string, opts: { goal?: string; size?: "small" | "medium" | "large" } = {}): void {
  const at = now();
  store.createTask({ id: taskId, title: "Enforce payout limits" }, at);
  store.placeTask(store.lookupRef(taskId)!.id, REPO);
  propose(store, {
    taskId,
    goal: opts.goal ?? "Reject oversized or negative payouts safely across checkout flows",
    acceptance: [{ id: "c1", statement: "Oversized payouts are rejected", how: null, evidence: ["check"] }],
    ...(opts.size === undefined ? {} : { size: { size: opts.size, risky: false, source: "person", reason: "test size" } }),
    now: at,
  });
  expect(approve(store, taskId, "alex", at, store.getScope(taskId)!.digest, token).ok).toBe(true);
}

function finishedBuild(taskId: string, opts: { head?: string; base?: string; worktree?: string; patch?: string } = {}): number {
  const patch = opts.patch ?? PATCH;
  reviewPatch = patch;
  const ref = store.lookupRef(taskId)!;
  const authority = store.routeAuthorityFor(ref.id, "builder");
  if (!authority?.ok) throw new Error("fixture route");
  const at = now();
  const buildHead = opts.head ?? HEAD_1;
  const buildBase = opts.base ?? BASE;
  const run = store.startRun({
    taskRef: ref.id,
    leaseId: `lease-${taskId}-${buildHead.slice(0, 6)}`,
    runner: "builder-1",
    branch: `so/${taskId}`,
    worktree: opts.worktree ?? `/pool/${taskId}`,
    route: authority.stamp,
    now: at,
  });
  store.stampRun(run, { scopeDigest: store.getScope(taskId)!.digest, baseRevision: buildBase });
  storeEvidence(store, root, run, "terminal-diff", "terminal-diff.patch", Buffer.from(patch), "git diff (exit 0)", at, { captureStatus: "ok" });
  storeEvidence(store, root, run, "check-log", "check.txt", Buffer.from("1 passed"), "npm test", at, { captureStatus: "ok" });
  store.recordOutcomeFacts(run, { headRevision: buildHead, handoff: "Implemented payout limit check." });
  store.finishRun(run, { outcome: "built", committed: true, now: at });
  store.setTaskState(taskId, "done", at);
  sealVerificationReceipt(store, root, run, buildHead, store.liveVerifyCommand(REPO)!, { configured: true, ran: true, exitCode: 0 }, at);
  return run;
}

function signHandsOff(): void {
  const terms = presetTerms("hands-off", new Date(Date.now() + 86_400_000).toISOString());
  store.signMode({
    repo: REPO,
    name: "hands-off",
    termsJson: modeTermsJson(terms),
    digest: modeDigestOf(terms),
    signedBy: "alex",
    absoluteExpiry: terms.absoluteExpiry,
    publication: terms.publication,
  }, now());
}

const runPass = (agent: Runner) =>
  buildReviewPass(store, { runner: "builder-1", token: "tok-builder-1", repos: [REPO], root, clock: now, agent });

beforeEach(() => {
  reviewPatch = PATCH;
  stubReviewRemote(() => reviewPatch);
  dir = mkdtempSync(join(tmpdir(), "so-rm86-"));
  db = join(dir, "orders.db");
  root = join(dir, "evidence");
  store = openStore(db);
  const alex = addApprover(store, "alex", now());
  if (!alex.ok) throw new Error("fixture approver");
  token = alex.token;
  // Primary reviewer: claude · opus; alternate review-eligible model: codex · gpt-5.4.
  store.setPhaseConfig("installation", "plan", "claude", "sonnet", "alex", now());
  store.setPhaseConfig("installation", "build", "claude", "sonnet", "alex", now());
  store.setPhaseConfig("installation", "review", "claude", "opus", "alex", now());
  store.setPhaseTierAlternate("installation", "plan", "routine", "codex", "gpt-5.4", "alex", now());
  register(store, { name: "builder-1", host: "test", capacity: 4, repos: [REPO], now: now(), newToken: () => "tok-builder-1" });
  store.setVerifyCommand({ repo: REPO, command: "npm test", timeoutMs: 60_000, approvedBy: "alex" }, new Date(Date.now() - 60_000));
});

afterEach(() => {
  vi.restoreAllMocks();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("rm-86: independent final review pass", () => {
  test("selects a different review-eligible model than the primary reviewer", () => {
    const picked = selectIndependentFinalReviewer(store, REPO, { provider: "claude", model: "opus" });
    expect(picked).toMatchObject({ provider: "codex", model: "gpt-5.4" });
  });

  test("converged review loop triggers one whole-change final pass on a different model; agreement settles cleanly with no loop", async () => {
    signHandsOff();
    fileTask("work");
    const run1 = finishedBuild("work", { head: HEAD_1 });
    maybeRequestAutoReview(store, REPO, run1, true, false, now(), root);

    const calls: { file: string; args: string[]; prompt: string }[] = [];
    // Round 1 primary review raises a HIGH -> sends back as a revision.
    const r1 = await runPass(scriptedReviewer(
      () => [{ severity: "HIGH", file: "src/payouts.ts", line: 1, scenario: "Negative payout bypasses limit.", invariantClass: "functional" }],
      calls,
    ));
    expect(r1[0]?.outcome).toBe("sent-back");
    const revId = buildReviewOf(store, run1)!.sentBackAs!;
    expect(revId).toBeTruthy();

    // Round 2 build fixes the finding on the same base; primary review runs incremental and converges cleanly -> queues ONE independent final pass!
    const run2 = finishedBuild(revId, { head: HEAD_2, base: BASE });
    maybeRequestAutoReview(store, REPO, run2, true, false, now(), root);

    const r2 = await runPass(scriptedReviewer(() => [], calls));
    expect(r2).toHaveLength(1);
    expect(r2[0]?.outcome).toBe("reviewed");

    // Final pass must now be queued and pending, holding candidate standing & build_review closed.
    const pendingPasses = store.handle.prepare("SELECT pass_kind, pass_mode, state FROM review_pass WHERE source_run = ? ORDER BY id ASC").all(run2);
    expect(pendingPasses).toEqual([
      { pass_kind: "primary", pass_mode: "incremental", state: "reviewed" },
      { pass_kind: "final", pass_mode: "full", state: "pending" },
    ]);
    expect(buildReviewOf(store, run2)?.state).toBe("pending");
    expect(candidateReviewStanding(store, run2, HEAD_2, store.getScope(revId)!.digest)).toMatchObject({
      passed: false,
      finalPassBlocker: "pending",
    });

    // Execute the final pass: MUST use codex · gpt-5.4 (different model), full-change (not incremental), and settle cleanly.
    const finalCalls: { file: string; args: string[]; prompt: string }[] = [];
    const r3 = await runPass(scriptedReviewer(() => [], finalCalls));
    expect(r3).toHaveLength(1);
    expect(r3[0]?.outcome).toBe("reviewed");
    expect(finalCalls).toHaveLength(1);
    expect(finalCalls[0]!.file).toBe("codex");
    expect(finalCalls[0]!.prompt).toContain("FINAL REVIEWER");
    expect(finalCalls[0]!.prompt).not.toContain("Incremental review since prior reviewed commit");

    const revRuns = store.runsFor(store.lookupRef(revId)!.id)
      .filter(r => r.role === "reviewer")
      .sort((a, b) => a.id - b.id);
    expect(revRuns.map(r => ({ provider: r.provider, model: r.model, passKind: r.passKind }))).toEqual([
      { provider: "claude", model: "opus", passKind: "primary" },
      { provider: "codex", model: "gpt-5.4", passKind: "final" },
    ]);

    const finalPasses = store.handle.prepare("SELECT pass_kind, pass_mode, state FROM review_pass WHERE source_run = ? ORDER BY id ASC").all(run2);
    expect(finalPasses).toEqual([
      { pass_kind: "primary", pass_mode: "incremental", state: "reviewed" },
      { pass_kind: "final", pass_mode: "full", state: "reviewed" },
    ]);

    // Bounded: a subsequent review pass queues nothing else (no loops).
    expect(store.openReviewRequests()).toEqual([]);
    expect(await runPass(scriptedReviewer(() => []))).toEqual([]);
  });

  test("disagreement on final pass escalates to the person with BOTH views and never sends back or loops", async () => {
    signHandsOff();
    fileTask("disagree-task", { size: "medium" });
    store.setApprovalRules(REPO, { notRequester: false, protectProject: false, protectedPaths: ["src/payouts.ts"] }, "alex", now());
    const run = finishedBuild("disagree-task", { head: HEAD_1 });
    maybeRequestAutoReview(store, REPO, run, true, false, now(), root);

    // Primary pass (claude · opus) clears the change cleanly -> queues independent final pass (codex · gpt-5.4).
    await runPass(scriptedReviewer(() => []));
    expect(store.openReviewRequests()).toHaveLength(1);
    expect(store.openReviewRequests()[0]!.passKind).toBe("final");

    // Final pass (codex · gpt-5.4) disagrees and raises a HIGH blocker!
    const blocker: BuildFinding = {
      severity: "HIGH",
      file: "src/payouts.ts",
      line: 2,
      scenario: "NaN payout bypasses `n > 0 && n <= limit` in fallback path.",
      invariantClass: "trust-boundary",
    };
    const reports = await runPass(scriptedReviewer(() => [blocker]));
    expect(reports).toHaveLength(1);
    // Bounded: NEVER sends back (no loop!), escalates directly to person.
    expect(reports[0]!.outcome).toBe("reviewed");
    expect(buildReviewOf(store, run)?.sentBackAs).toBeNull();
    expect(store.revisionsFromRun(run)).toEqual([]);
    expect(store.openReviewRequests()).toEqual([]);

    // Disagreement artifact and reader expose BOTH views (primary clean + final blocker).
    const disagreement = finalReviewDisagreementOf(store, root, run);
    expect(disagreement).not.toBeNull();
    expect(disagreement!.primary).toMatchObject({ provider: "claude", model: "opus", highCount: 0 });
    expect(disagreement!.final).toMatchObject({ provider: "codex", model: "gpt-5.4", highFindings: [expect.objectContaining({ scenario: blocker.scenario })] });
    expect(disagreement!.escalatedTo).toBe("person");

    // Finding is escalated to person (`with-person`, `escalation = 'person'`) with both views in the escalation event.
    const taskFindings = findingsOfTask(store, "disagree-task").filter(f => f.tier === "blocker");
    expect(taskFindings).toHaveLength(1);
    expect(taskFindings[0]).toMatchObject({ state: "with-person", escalation: "person" });

    // Candidate standing blocks completion until the person resolves the disagreement.
    const standing = candidateReviewStanding(store, run, HEAD_1, store.getScope("disagree-task")!.digest);
    expect(standing.passed).toBe(false);
    expect(standing.unresolvedBlockers).toHaveLength(1);

    // Attention notification names both reviewers' views.
    const notifs = store.handle.prepare("SELECT subject, body FROM notification WHERE kind = 'finding' ORDER BY id DESC LIMIT 1").get() as { subject: string; body: string } | undefined;
    expect(notifs).toBeDefined();
    expect(notifs!.body).toContain("claude · opus");
    expect(notifs!.body).toContain("codex · gpt-5.4");
    expect(notifs!.body).toContain(blocker.scenario);

    // Assignment shows the disagreement cleanly and never queues another review.
    const snap = assignmentOf(store, "disagree-task", now(), { principal: "operator", repos: [REPO] }, root)!;
    expect(snap.readiness?.blockers.map(b => b.key)).toContain("high");
    const revArtifact = store.artifactsFor(disagreement!.final.reviewerRun).find(a => a.capture === "final-review-disagreement.json");
    expect(revArtifact).toBeDefined();
    expect(readVerifiedArtifact(root, revArtifact!).ok).toBe(true);
  });

  test("3-boundary admission refuses final pass before clean primary and refuses unconfigured models", () => {
    fileTask("gate-task");
    const run = finishedBuild("gate-task", { head: HEAD_1 });

    // Refused before primary pass exists.
    const premature = store.requestReview(run, "alex", now(), undefined, "operator", "final", true);
    expect(premature.ok).toBe(false);
    if (!premature.ok) expect(premature.detail ?? premature.reason).toMatch(/primary/i);

    // Seed a clean primary pass, then queue final pass, then try admitting an unconfigured model.
    store.handle.prepare(`INSERT INTO review_pass (
      source_run, task_id, repo, pass_kind, pass_mode, state, base_head, reviewed_head, scope_digest, queued_at, finished_at
    ) VALUES (?, 'gate-task', ?, 'primary', 'full', 'reviewed', ?, ?, ?, ?, ?)`)
      .run(run, REPO, BASE, HEAD_1, store.getScope("gate-task")!.digest, now().toISOString(), now().toISOString());

    const queued = store.requestReview(run, "alex", now(), undefined, "operator", "final", true);
    expect(queued.ok).toBe(true);
    if (!queued.ok) return;

    const bogus = store.admitReview(queued.id, {
      runner: "builder-1",
      token: "tok-builder-1",
      provider: "openrouter",
      model: "evil/unconfigured-model",
    }, now());
    expect(bogus.ok).toBe(false);
    if (!bogus.ok) expect(bogus.reason).toBe("route-mismatch");
  });

  test("required final review with no independent model records a visible BLOCKED final pass and unlocks after configuring one", async () => {
    // Only one review model configured (claude · opus); remove the codex alternate.
    store.clearPhaseTierAlternates("installation", "plan", "routine", null);
    signHandsOff();
    fileTask("blocked-final", { size: "medium" });
    store.setApprovalRules(REPO, { notRequester: false, protectProject: false, protectedPaths: ["src/payouts.ts"] }, "alex", now());
    const run = finishedBuild("blocked-final", { head: HEAD_1 });
    maybeRequestAutoReview(store, REPO, run, true, false, now(), root);

    // Primary pass clears with 0 HIGH, but final pass is REQUIRED and no independent model is configured.
    const reports = await runPass(scriptedReviewer(() => []));
    expect(reports).toHaveLength(1);
    expect(store.openReviewRequests()).toEqual([]);

    // Must record a BLOCKED final pass (never silently skipped).
    const passes = store.handle.prepare("SELECT pass_kind, pass_mode, state, reason FROM review_pass WHERE source_run = ? ORDER BY id ASC").all(run) as {
      pass_kind: string; pass_mode: string; state: string; reason: string | null;
    }[];
    expect(passes).toHaveLength(2);
    expect(passes[0]).toMatchObject({ pass_kind: "primary", state: "reviewed" });
    expect(passes[1]).toMatchObject({ pass_kind: "final", pass_mode: "full", state: "not-reviewed" });
    expect(passes[1]!.reason).toMatch(/Final review blocked/i);
    expect(passes[1]!.reason).toMatch(/claude · opus/);
    expect(passes[1]!.reason).toMatch(/config set review/);

    // build_review, candidateReviewStanding, assignment blockers, and notification all expose the blocked final pass.
    const review = buildReviewOf(store, run);
    expect(review).toMatchObject({ state: "not-reviewed" });
    expect(review?.reason).toMatch(/Final review blocked/i);
    expect(review?.reason).toMatch(/config set review/);

    const standing = candidateReviewStanding(store, run, HEAD_1, store.getScope("blocked-final")!.digest);
    expect(standing.passed).toBe(false);
    expect(standing.reviewState).toBe("not-reviewed");
    expect(standing.finalPassBlocker).toBe("blocked");
    expect(standing.final?.reason).toMatch(/Final review blocked/i);

    const snap = assignmentOf(store, "blocked-final", now(), { principal: "operator", repos: [REPO] }, root)!;
    const finalBlocker = snap.readiness?.blockers.find(b => b.key === "review-final");
    expect(finalBlocker).toBeDefined();
    expect(finalBlocker!.message).toMatch(/Final review blocked/i);
    expect(finalBlocker!.message).toMatch(/config set review/);

    const notif = store.handle.prepare("SELECT subject, body FROM notification WHERE dedupe_key = ?").get(`final-review-blocked:${run}`) as { subject: string; body: string } | undefined;
    expect(notif).toBeDefined();
    expect(notif!.body).toMatch(/config set review/);

    const cards = stepCardsOf({ store, family: store.taskFamilyOf("blocked-final", [REPO], false)!, now: now(),
      access: { principal: "operator", repos: [REPO] }, evidenceRoot: root, viewer: "alex" });
    const status = assignmentCardOf(snap).status;
    const canAct = (id: number) => id === run;
    const ask = () => resultStep(store, cards, status, snap, REPO, canAct);
    expect(ask()).toMatchObject({ act: "models" });

    // Retrying before configuring a second model is refused without burning an attempt.
    store.close();
    const retryRefusedLines: string[] = [];
    const retryRefusedCode = await runOperate("task", ["review", String(run), "--retry", "--as", "alex", "--token", token, "--json"], line => retryRefusedLines.push(line), { databaseFile: db, now: now() });
    expect(retryRefusedCode).not.toBe(0);
    expect(JSON.parse(retryRefusedLines.join("\n"))).toMatchObject({ ok: false });

    // Once an independent review model is configured, retrying queues and completes the final pass on that different model.
    store = openStore(db);
    store.setPhaseTierConfig("installation", "review", "strong", "codex", "gpt-5.4", "alex", now());
    expect.soft(ask()).toMatchObject({ act: "review", pass: "final", attempt: 1, head: HEAD_1 });
    expect(resultStep(store, cards, status, snap, REPO, () => false)?.act).toBe("mac");
    for (const bad of [{ head: null }, { scopeDigest: null }, { head: BASE }, { scopeDigest: "another" }]) {
      const wrong = { ...snap, receipt: { ...snap.receipt!, ...bad } };
      expect.soft(resultStep(store, cards, status, wrong, REPO, canAct)?.act).toBe("mac");
      const checks = { ...cards, runChecks: { level: "full" as const, run } };
      expect.soft(resultStep(store, checks, { ...status, check: "stale" },
        { ...wrong, readiness: { ...snap.readiness!, blockers: [] } }, REPO, canAct)?.act).toBe("mac");
    }
    store.close();

    const retryOkLines: string[] = [];
    const retryOkCode = await runOperate("task", ["review", String(run), "--retry", "--as", "alex", "--token", token, "--json"], line => retryOkLines.push(line), { databaseFile: db, now: now() });
    expect(retryOkCode).toBe(0);
    expect(JSON.parse(retryOkLines.join("\n"))).toMatchObject({ ok: true, passKind: "final" });

    store = openStore(db);
    const finalCalls: { file: string; args: string[]; prompt: string }[] = [];
    const rFinal = await runPass(scriptedReviewer(() => [], finalCalls));
    expect(rFinal).toHaveLength(1);
    expect(rFinal[0]?.outcome).toBe("reviewed");
    expect(finalCalls).toHaveLength(1);
    expect(finalCalls[0]!.file).toBe("codex");
    expect(candidateReviewStanding(store, run, HEAD_1, store.getScope("blocked-final")!.digest)).toMatchObject({
      passed: true,
      finalPassBlocker: null,
    });
  });

  test("default attended single-model path completes without blocking on an unconfigured final reviewer", async () => {
    store.clearPhaseTierAlternates("installation", "plan", "routine", null);
    fileTask("default-single-model", { size: "medium" });
    const run = finishedBuild("default-single-model", { head: HEAD_1 });
    maybeRequestAutoReview(store, REPO, run, true, false, now(), root);

    const reports = await runPass(scriptedReviewer(() => []));
    expect(reports).toHaveLength(1);
    expect(reports[0]?.outcome).toBe("reviewed");
    expect(store.openReviewRequests()).toEqual([]);
    expect(buildReviewOf(store, run)).toMatchObject({ state: "reviewed" });
    expect(candidateReviewStanding(store, run, HEAD_1, store.getScope("default-single-model")!.digest)).toMatchObject({
      passed: true,
      reviewState: "reviewed",
      finalPassBlocker: null,
    });
  });

  test("CLI `toolroll task review <run> --final` requires an independent model different from the rounds' reviewer", async () => {
    store.clearPhaseTierAlternates("installation", "plan", "routine", null);
    fileTask("cli-final");
    const run = finishedBuild("cli-final", { head: HEAD_1 });
    maybeRequestAutoReview(store, REPO, run, true, false, now(), root);
    await runPass(scriptedReviewer(() => []));
    // Small task with no triggers -> no automatic final pass queued.
    expect(store.openReviewRequests()).toEqual([]);

    // Without a second review-eligible model, operator --final MUST refuse (never fall back to the rounds' reviewer).
    const directRefused = store.requestReview(run, "alex", now(), undefined, "operator", "final", true);
    expect(directRefused.ok).toBe(false);
    if (!directRefused.ok) expect(directRefused.detail ?? directRefused.reason).toMatch(/independent|config set review/i);

    store.close();
    const refusedLines: string[] = [];
    const refusedCode = await runOperate("task", ["review", String(run), "--final", "--as", "alex", "--token", token, "--json"], line => refusedLines.push(line), { databaseFile: db, now: now() });
    expect(refusedCode).not.toBe(0);
    const refusedBody = JSON.parse(refusedLines.join("\n"));
    expect(refusedBody).toMatchObject({ ok: false });
    expect(String(refusedBody.message)).toMatch(/config set review/i);

    // Configure a second review-eligible model -> operator --final now succeeds and refuses the original rounds' model at admission.
    store = openStore(db);
    store.setPhaseTierConfig("installation", "review", "strong", "codex", "gpt-5.4", "alex", now());
    store.close();

    const lines: string[] = [];
    const code = await runOperate("task", ["review", String(run), "--final", "--as", "alex", "--token", token, "--json"], line => lines.push(line), { databaseFile: db, now: now() });
    expect(code).toBe(0);
    const body = JSON.parse(lines.join("\n"));
    expect(body).toMatchObject({ ok: true, passKind: "final" });

    store = openStore(db);
    expect(store.openReviewRequests()).toHaveLength(1);
    const req = store.openReviewRequests()[0]!;
    expect(req.passKind).toBe("final");

    // Admission MUST refuse the primary rounds' model (claude · opus) even for an operator-requested final pass.
    const sameModel = store.admitReview(req.id, {
      runner: "builder-1",
      token: "tok-builder-1",
      provider: "claude",
      model: "opus",
    }, now());
    expect(sameModel.ok).toBe(false);
    if (!sameModel.ok) expect(sameModel.reason).toBe("route-mismatch");

    // Executing the queued operator final pass runs on the independent model (codex · gpt-5.4).
    const finalCalls: { file: string; args: string[]; prompt: string }[] = [];
    const reports = await runPass(scriptedReviewer(() => [], finalCalls));
    expect(reports).toHaveLength(1);
    expect(reports[0]?.outcome).toBe("reviewed");
    expect(finalCalls).toHaveLength(1);
    expect(finalCalls[0]!.file).toBe("codex");
  });
});

describe("rm-86: finding escalation (solo vs active Lead 1-hop triage)", () => {
  test("solo mode: immediate question and bounces > 2 escalate straight to person", () => {
    fileTask("solo-esc");
    const wt = join(dir, "solo-wt");
    mkdirSync(join(wt, "src"), { recursive: true });
    const git = (...args: string[]) => execFileSync("git", args, {
      cwd: wt, encoding: "utf8",
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
    }).trim();
    git("init", "-q");
    writeFileSync(join(wt, "src/payouts.ts"), "export const limit = 100;\n");
    git("add", "."); git("commit", "-qm", "init");
    const head = git("rev-parse", "HEAD");
    const run = finishedBuild("solo-esc", { head, worktree: wt });

    const sent = sendFinding(store, {
      taskId: "solo-esc",
      source: "build-review",
      by: "automatic review",
      summary: "Limit check misses zero.",
      file: "src/payouts.ts",
      line: 1,
      severity: "HIGH",
      run,
      revision: head,
    }, now());
    if (!sent.ok) throw new Error(sent.message);
    attachFindings(store, store.lookupRef("solo-esc")!.id, run, now());
    expect(saveFindingAnswer(store, run, { key: "k", finding: sent.id, answer: "question", detail: "Should zero be rejected too?" }, now())).toBe(true);
    expect(getFinding(store, sent.id)).toMatchObject({ state: "with-person", escalation: "person" });

    // Bounces > 2 on disagree also escalate straight to person in solo mode.
    const sent2 = sendFinding(store, {
      taskId: "solo-esc",
      source: "build-review",
      by: "automatic review",
      summary: "Threshold constant duplicated across modules.",
      file: "src/payouts.ts",
      line: 1,
      severity: "HIGH",
      run,
      revision: head,
    }, now());
    if (!sent2.ok) throw new Error(sent2.message);
    store.handle.prepare("UPDATE finding SET bounces = 2 WHERE id = ?").run(sent2.id);
    attachFindings(store, store.lookupRef("solo-esc")!.id, run, now());
    expect(saveFindingAnswer(store, run, { key: "k2", finding: sent2.id, answer: "disagree", file: "src/payouts.ts", detail: "Intentional single export." }, now())).toBe(true);
    expect(settleFindingAnswers(store, run, wt, now())).toBe(1);
    expect(getFinding(store, sent2.id)).toMatchObject({ state: "with-person", escalation: "person", bounces: 3 });
  });

  test("active Lead owner gets 1 triage hop on escalation, then post-Lead bounce escalates to person", () => {
    fileTask("lead-esc");
    const ref = store.lookupRef("lead-esc")!;
    // Assign an active team Lead owner to this task.
    store.handle.prepare("INSERT INTO team_lead (id, name, instructions, status, created_by, created_at) VALUES ('lead-1', 'Maya', 'Triage review findings.', 'active', 'alex', ?)").run(now().toISOString());
    store.handle.prepare("INSERT INTO team_task_owner (task_ref, lead, changed_by, changed_at) VALUES (?, 'lead-1', 'alex', ?)").run(ref.id, now().toISOString());

    const run = finishedBuild("lead-esc", { head: HEAD_1 });
    const sent = sendFinding(store, {
      taskId: "lead-esc",
      source: "build-review",
      by: "automatic review",
      summary: "Race condition in payout guard.",
      file: "src/payouts.ts",
      line: 1,
      severity: "HIGH",
      run,
      revision: HEAD_1,
    }, now());
    if (!sent.ok) throw new Error(sent.message);
    attachFindings(store, ref.id, run, now());

    // Immediate question escalates to the active Lead FIRST (1 triage hop).
    expect(saveFindingAnswer(store, run, { key: "k", finding: sent.id, answer: "question", detail: "Need guidance on locking strategy." }, now())).toBe(true);
    expect(getFinding(store, sent.id)).toMatchObject({ state: "with-person", escalation: "lead" });

    // Lead takes its 1 triage hop via resendFinding -> reopens for another round.
    const triaged = resendFinding(store, sent.id, now());
    expect(triaged).toMatchObject({ ok: true, standing: "next-attempt" });
    expect(getFinding(store, sent.id)).toMatchObject({ state: "open", escalation: "lead" });

    // Post-Lead bounce (another question or bounce) goes straight to PERSON — never a second Lead hop.
    attachFindings(store, ref.id, run, now());
    expect(saveFindingAnswer(store, run, { key: "k", finding: sent.id, answer: "question", detail: "Still ambiguous after Lead note." }, now())).toBe(true);
    expect(getFinding(store, sent.id)).toMatchObject({ state: "with-person", escalation: "person" });

    // Explicit escalation helper also moves a Lead-triaged finding directly to person.
    const sent2 = sendFinding(store, {
      taskId: "lead-esc",
      source: "build-review",
      by: "automatic review",
      summary: "Second finding for explicit Lead escalation.",
      file: "src/payouts.ts",
      line: 2,
      severity: "HIGH",
      run,
      revision: HEAD_1,
    }, now());
    if (!sent2.ok) throw new Error(sent2.message);
    attachFindings(store, ref.id, run, now());
    saveFindingAnswer(store, run, { key: "k", finding: sent2.id, answer: "question", detail: "Escalate me?" }, now());
    expect(getFinding(store, sent2.id)?.escalation).toBe("lead");
    const esc = escalateFindingToPerson(store, sent2.id, "lead:lead-1", "Needs owner decision on scope tradeoff.", now());
    expect(esc).toEqual({ ok: true });
    expect(getFinding(store, sent2.id)).toMatchObject({ state: "with-person", escalation: "person" });
  });
});
