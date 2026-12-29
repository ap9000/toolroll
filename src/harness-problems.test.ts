/**
 * rm-157 — agents can report harness problems through the channel they already have
 * (builder/repair HandoffResult, reviewer structured reply, planner plan JSON, Lead tool),
 * landing as ONE idempotent Needs-you item per distinct problem without blocking or failing the run.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquire } from "./claim.js";
import { build, type Runner } from "./builder.js";
import { buildReviewPass } from "./build-review.js";
import { CHAT_ACTION_PARITY } from "./chat-channel.js";
import {
  HARNESS_PROBLEMS_MAX,
  HARNESS_PROBLEM_KINDS,
  sanitizeHarnessProblems,
} from "./contracts/harness-problem.js";
import { readHandoffArtifact, readHandoffResult } from "./contracts/handoff.js";
import { PLAN_MODEL_SCHEMA } from "./contracts/plan.js";
import { parseHandoff } from "./decision.js";
import { maybeRequestAutoReview } from "./dispose.js";
import { readVerifiedArtifact, storeEvidence } from "./evidence.js";
import { needsPerson } from "./notification-rows.js";
import { phoneNeedsCount } from "./companion/counts.js";
import { run as execRun } from "./exec.js";
import {
  HARNESS_PROBLEM_KIND,
  harnessProblemPrefix,
  quietOwnToolAlerts,
  toolDiagnostics,
  harnessProblemRecoveryHint,
  openHarnessProblems,
  recordHarnessProblems,
  resolveHarnessProblem,
} from "./harness-problems.js";
import { LEAD_CONTRACT } from "./lead-contract.js";
import { executeLeadTool, findLeadTools, LEAD_CORE_TOOLS, type LeadToolContext } from "./lead-tools.js";
import { parsePlan } from "./plan.js";
import { plan } from "./planner.js";
import { plannerContractOf, plannerSourceDigest, PLANNER_SOURCE_VERSION } from "./planner-source.js";
import { verifyApproverStanding, type VerifiedApprover } from "./principal.js";
import { fileTaskProposal } from "./proposal.js";
import { parseHandoffResult } from "./result-evidence-readers.js";
import { parseBuildFindings } from "./reviewer.js";
import { register } from "./runner.js";
import { addApprover, approve, propose } from "./scope.js";
import { harnessProblemAsks, NO_HOME_ASKS } from "./server/home-asks.js";
import { homeView } from "./server/home.js";
import { openStore, type Store } from "./store.js";
import { MARKER as LEASE_MARKER } from "./worktree.js";
import { sealVerificationReceipt } from "./verification-evidence.js";
import { fakePid } from "../test/fake-pid.js";

const OK = { code: 0, stdout: "", stderr: "", timedOut: false, notFound: false };
const T0 = new Date("2026-12-10T10:00:00.000Z");

function validPlanJson(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    version: 1,
    goal: "Add health check endpoint for the service.",
    outOfScope: "Do not alter authentication.",
    touches: ["src/health.ts"],
    acceptance: [{ id: "c1", statement: "GET /health returns 200", how: null, evidence: ["check"] }],
    plan: [
      "## Approach",
      "Add a lightweight GET /health handler.",
      "",
      "## Milestones",
      "1. Implement handler and test.",
      "",
      "## Dependencies",
      "- None found.",
      "",
      "## Risks",
      "- None found.",
      "",
      "## Proof",
      "- c1 — run focused unit test for GET /health",
    ].join("\n"),
    amendment: null,
    ...extra,
  });
}

describe("rm-157: harness problem contract and sanitization", () => {
  test("sanitizes valid entries, clips long text, normalizes unknown kinds, drops disguised/malformed items, and deduplicates", () => {
    const out = sanitizeHarnessProblems([
      { kind: "credential", summary: "  GitHub token expired\nwith 401  ", target: "GITHUB_TOKEN", detail: "gh api returned 401" },
      // Duplicate by kind + normalized target (case/whitespace/punctuation)
      { kind: "CREDENTIAL", summary: "Different wording", target: " github_token. " },
      // Unknown kind falls back to "other"
      { kind: "weird-kind", summary: "Unexpected wrapper failure" },
      // Long summary clipped
      { kind: "tool-failure", summary: "x".repeat(400), target: "mcp:linear" },
      // Invalid / disguised entries dropped without throwing
      null,
      "not an object",
      { kind: "missing-file", summary: "   " },
      { kind: "sandbox-refusal", summary: "spoofed \u202e text" },
      { kind: "sandbox-refusal", summary: "escape \u001b[31m" },
    ]);
    expect(out).toHaveLength(3);
    expect(out[0]).toEqual({
      kind: "credential",
      summary: "GitHub token expired with 401",
      target: "GITHUB_TOKEN",
      detail: "gh api returned 401",
    });
    expect(out[1]).toEqual({ kind: "other", summary: "Unexpected wrapper failure" });
    expect(out[2]!.kind).toBe("tool-failure");
    expect(out[2]!.summary.length).toBeLessThanOrEqual(240);
    expect(out[2]!.summary.endsWith("…")).toBe(true);
    expect(out[2]!.target).toBe("mcp:linear");

    // A key goes before a field is shortened, whichever agent reports it. Built here, so none sits in the source.
    const keyShaped = ["AKIA", "Q7ZP2M".repeat(3).slice(0, 16)].join("");
    const [cut] = sanitizeHarnessProblems([{ kind: "other", summary: `${"x".repeat(230)} ${keyShaped}`, target: `${"x".repeat(190)} ${keyShaped}`, detail: `${"x".repeat(490)} ${keyShaped}` }]);
    expect(JSON.stringify(cut)).not.toContain("AKIA");

    // Capped at HARNESS_PROBLEMS_MAX
    const many = Array.from({ length: 15 }, (_, i) => ({ kind: "missing-file", summary: `Missing file ${i}`, target: `src/f${i}.ts` }));
    expect(sanitizeHarnessProblems(many)).toHaveLength(HARNESS_PROBLEMS_MAX);

    // Non-array never throws
    expect(sanitizeHarnessProblems("bad")).toEqual([]);
    expect(sanitizeHarnessProblems({ kind: "other", summary: "x" })).toEqual([]);
  });

  test("every kind has a plain recovery hint", () => {
    for (const kind of HARNESS_PROBLEM_KINDS) {
      const hint = harnessProblemRecoveryHint(kind);
      expect(hint.length).toBeGreaterThan(20);
      expect(hint).not.toMatch(/MUST|TODO|FIXME/);
    }
  });
});

describe("rm-157: idempotent Needs-you recording and end-to-end agent channels", () => {
  let root: string, repo: string, pool: string, evidence: string, dbFile: string;
  let store: Store, who: VerifiedApprover, approverToken: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "harness-problems-")));
    repo = join(root, "repo");
    pool = join(root, "pool");
    evidence = join(root, "evidence");
    dbFile = join(root, "orders.db");
    mkdirSync(repo);
    mkdirSync(pool);
    mkdirSync(evidence);
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@localhost"]);
    writeFileSync(join(repo, "README.md"), "Harness problem fixture\n");
    execFileSync("git", ["-C", repo, "add", "."]);
    execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-qm", "seed"]);

    store = openStore(dbFile);
    for (const phase of ["build", "plan", "review"] as const) {
      store.setPhaseConfig("installation", phase, "claude", "sonnet", "operator", T0);
    }
    register(store, { name: "builder-1", host: "h", capacity: 1, repos: [repo], now: T0, newToken: () => "tok-runner-1" });
    const added = addApprover(store, "operator", T0);
    if (!added.ok) throw Error("approver");
    approverToken = added.token;
    const verified = verifyApproverStanding(store, "operator", store.accountOf("operator")!.generation, [repo]);
    if (!verified.ok) throw Error("verified");
    who = verified.who;
  });

  afterEach(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  function createApprovedTask(id: string): { taskRef: number; head: string } {
    const made = fileTaskProposal(store, { id, title: `Task ${id}`, repo, filedVia: "cli", planning: "skip" }, T0);
    if (!made.ok) throw Error(made.message);
    propose(store, { taskId: id, goal: `Deliver ${id}`, now: T0 });
    const ok = approve(store, id, "operator", T0, store.getScope(id)!.digest, approverToken);
    if (!ok.ok) throw Error(ok.reason);
    const head = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    return { taskRef: store.refFor("built-in", id).id, head };
  }

  async function startTaskRun(
    taskId: string,
    role: "builder" | "planner" = "builder",
  ): Promise<{ runId: number; taskRef: number; leaseId: string; branch: string; worktree: string; head: string }> {
    const { taskRef, head } = createApprovedTask(taskId);
    const claimed = acquire(store, taskRef, "builder-1", { now: T0, token: "tok-runner-1" });
    if (!claimed.ok) throw Error(claimed.reason);
    const leaseId = claimed.claim.leaseId;
    const branch = `so/${taskId}`;
    const worktree = join(pool, taskId);
    execFileSync("git", ["-C", repo, "worktree", "add", "-q", "-b", branch, worktree, "main"]);
    writeFileSync(join(worktree, LEASE_MARKER), JSON.stringify({ taskRef, runner: "builder-1", branch, leasedAt: T0.toISOString() }));
    store.saveWorktree({
      path: worktree,
      repo,
      branch,
      runner: "builder-1",
      taskRef,
      createdAt: T0.toISOString(),
      leasedAt: T0.toISOString(),
      releasedAt: null,
      verified: true,
      leaseEpoch: null,
    });
    const authority = store.routeAuthorityFor(taskRef, role);
    const runId = store.startRun({
      taskRef,
      leaseId,
      runner: "builder-1",
      branch,
      worktree,
      role,
      provider: "claude",
      model: "sonnet",
      ...(authority?.ok ? { route: authority.stamp } : {}),
      now: T0,
    });
    store.stampRun(runId, { scopeDigest: store.getScope(taskId)!.digest, baseRevision: head });
    return { runId, taskRef, leaseId, branch, worktree, head };
  }

  const testGit: Runner = (file, args, options) => execRun(file, args, options);

  const wakeSeq = (): number => Number(store.handle.prepare("SELECT seq FROM wake WHERE id = 1").get()?.["seq"] ?? 0);

  test("records ONE idempotent Needs-you item per distinct problem, bumps wake, redacts secrets, and re-opens after resolution", async () => {
    const { runId } = await startTaskRun("t-hp-1", "builder");
    const wake0 = wakeSeq();
    const secretVal = "sk-ant-api03-9kQ2mX7vL4pR8nW1zT6yB3cF5hJ0dG9kQ2mX7vL4pR8nW1zT6yB3cF5hJ0dG9kQ2mX7vL4pR8nW1zT6y";

    const first = recordHarnessProblems(store, {
      problems: [
        {
          kind: "credential",
          summary: `Anthropic key rejected (${secretVal})`,
          target: "ANTHROPIC_API_KEY",
          detail: "HTTP 401 unauthorized",
        },
        {
          kind: "missing-file",
          summary: "Brief promised scripts/verify.sh but it is missing",
          target: "scripts/verify.sh",
        },
      ],
      source: { run: runId },
      agentRole: "builder",
      taskId: "t-hp-1",
      runId,
      now: T0,
    });
    expect(first.recorded).toBe(2);
    expect(first.deduplicated).toBe(0);
    expect(wakeSeq()).toBeGreaterThan(wake0);

    const open = openHarnessProblems(store);
    expect(open).toHaveLength(2);
    const cred = open.find(one => one.subject.includes("credential"))!;
    expect(cred).toBeDefined();
    expect(cred.body).not.toContain(secretVal);
    expect(cred.body).toContain(`run #${runId}`);
    expect(cred.body).toContain("builder");
    expect(cred.body).toContain("task t-hp-1");
    expect(cred.body).toContain("Recovery:");
    expect(cred.link).toBe("/t/t-hp-1");

    // Notification row carries push_class = 'attention' and kind = 'harness-problem'
    const row = store.notificationById(cred.id)!;
    expect(row.kind).toBe(HARNESS_PROBLEM_KIND);
    expect(row.pushClass).toBe("attention");

    // Repeat report (even from a different agent role on the same project with different case/punctuation) collapses to ONE item
    const wake1 = wakeSeq();
    const repeat = recordHarnessProblems(store, {
      problems: [
        { kind: "credential", summary: "Still getting 401", target: " anthropic_api_key. " },
      ],
      source: { project: repo },
      agentRole: "reviewer",
      taskId: "t-hp-1",
      now: new Date(T0.getTime() + 60_000),
    });
    expect(repeat.recorded).toBe(0);
    expect(repeat.deduplicated).toBe(1);
    expect(wakeSeq()).toBe(wake1);
    expect(openHarnessProblems(store)).toHaveLength(2);

    // Resolving an open episode allows a later recurrence to open a fresh Needs-you item (even at the same timestamp)
    const resolved = resolveHarnessProblem(store, cred.dedupeKey, T0);
    expect(resolved).toBe(1);
    expect(openHarnessProblems(store)).toHaveLength(1);

    const reopened = recordHarnessProblems(store, {
      problems: [{ kind: "credential", summary: "Expired again", target: "ANTHROPIC_API_KEY" }],
      source: { project: repo },
      agentRole: "lead",
      turnId: 7,
      now: T0,
    });
    expect(reopened.recorded).toBe(1);
    expect(openHarnessProblems(store)).toHaveLength(2);
    const fresh = openHarnessProblems(store).find(one => one.body.includes("Expired again"))!;
    expect(fresh.body).toContain("Reported by Lead in turn #7:");
  });

  test("builder and repair handoffs carry harnessProblems without blocking/failing runs, and malformed entries never fail handoff", async () => {
    // 1. Parser accepts valid harnessProblems and ignores malformed ones without adding problems[]
    const goodParsed = parseHandoff(JSON.stringify({
      version: 2,
      status: "completed",
      outcome: "succeeded",
      conclusion: "Updated config.",
      harnessProblems: [
        { kind: "sandbox-refusal", summary: "Cannot reach registry mirror inside fence", target: "npm-cache" },
      ],
    }));
    expect(goodParsed.ok).toBe(true);
    if (!goodParsed.ok) return;
    expect(goodParsed.handoff.harnessProblems).toEqual([
      { kind: "sandbox-refusal", summary: "Cannot reach registry mirror inside fence", target: "npm-cache" },
    ]);

    const malformedParsed = parseHandoff(JSON.stringify({
      version: 2,
      status: "completed",
      outcome: "succeeded",
      conclusion: "Updated config.",
      harnessProblems: "not-an-array",
    }));
    expect(malformedParsed.ok).toBe(true);
    if (malformedParsed.ok) expect(malformedParsed.handoff.harnessProblems).toEqual([]);

    // 2. Typed HandoffResult schema validates harnessProblems
    const sampleResult = {
      outcome: "succeeded" as const,
      conclusion: "Done.",
      changes: [],
      verification: [],
      decisions: [],
      assumptions: [],
      notDone: [],
      risks: [],
      followUps: [],
      artifacts: [],
      head: { branch: "so/t-1", sha: "a".repeat(40) },
      harnessProblems: [{ kind: "tool-failure" as const, summary: "MCP server returned empty body", target: "mcp:sentry" }],
    };
    expect(readHandoffResult(sampleResult).ok).toBe(true);

    // 3. Full builder settlement (completed): succeeds AND records Needs-you item + brief mentions channel once plainly
    const { runId, taskRef, leaseId, branch, worktree } = await startTaskRun("t-hp-build", "builder");
    let capturedBrief = "";
    const agent: Runner = async (_file, args, options) => {
      capturedBrief = options?.stdin ?? (args.includes("-p") ? args[args.indexOf("-p") + 1] ?? "" : "");
      const doneMatch = /STANDING-ORDERS-DONE-[0-9a-f]{16}\.json/.exec(capturedBrief);
      if (!doneMatch) throw new Error("missing done file name in builder brief");
      writeFileSync(join(worktree, "hello.txt"), "built\n");
      writeFileSync(
        join(worktree, doneMatch[0]),
        JSON.stringify({
          version: 2,
          status: "completed",
          outcome: "succeeded",
          conclusion: "Added hello.txt.",
          harnessProblems: [
            { kind: "tool-failure", summary: "MCP sentry tool exited silently with empty JSON", target: "mcp:sentry" },
          ],
        }),
      );
      return { ...OK, stdout: JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Done", session_id: "s-build-1" }) };
    };
    const res = await build(store, {
      taskId: "t-hp-build",
      taskRef,
      leaseId,
      runId,
      runner: "builder-1",
      worktree,
      branch,
      now: T0,
      evidenceRoot: evidence,
      agent,
      git: testGit,
    });
    if (!res.ok) throw new Error(`build failed: ${JSON.stringify(res)}`);
    expect(capturedBrief).toContain('"harnessProblems"');
    expect(capturedBrief).not.toMatch(/MUST[^.\n]*harnessProblems/);

    // Needs-you item was created with builder attribution
    const problems = openHarnessProblems(store);
    expect(problems).toHaveLength(1);
    expect(problems[0]!.body).toContain("MCP sentry tool exited silently");
    expect(problems[0]!.body).toContain(`Reported by builder in run #${runId} (task t-hp-build):`);

    // Saved handoff.json artifact preserves typed harnessProblems (both direct and via parseHandoffResult)
    const runArtifacts = store.artifactsFor(runId);
    const parsedResult = parseHandoffResult(runArtifacts, evidence);
    expect(parsedResult.ok).toBe(true);
    if (parsedResult.ok) {
      expect(parsedResult.result.harnessProblems).toEqual([
        { kind: "tool-failure", summary: "MCP sentry tool exited silently with empty JSON", target: "mcp:sentry" },
      ]);
    }
    const handoffArt = runArtifacts.find(one => one.kind === "handoff");
    expect(handoffArt).toBeDefined();
    const verifiedArt = readVerifiedArtifact(evidence, handoffArt!);
    expect(verifiedArt.ok).toBe(true);
    if (verifiedArt.ok) {
      const parsedArt = readHandoffArtifact(JSON.parse(verifiedArt.content.toString("utf8")));
      expect(parsedArt.ok).toBe(true);
      if (parsedArt.ok) {
        expect(parsedArt.value.result?.harnessProblems).toEqual([
          { kind: "tool-failure", summary: "MCP sentry tool exited silently with empty JSON", target: "mcp:sentry" },
        ]);
      }
    }

    // 4. Repair run (admitted via admitRepair) + failed handoff still records harnessProblems with "repair" role attribution
    const parentRun = await startTaskRun("t-hp-repair", "builder");
    const repairRoute = store.routeAuthorityFor(parentRun.taskRef, "repair");
    if (!repairRoute?.ok) throw Error("repair route");
    const admittedRepair = store.admitRepair({
      taskRef: parentRun.taskRef,
      leaseId: parentRun.leaseId,
      runner: "builder-1",
      branch: parentRun.branch,
      worktree: parentRun.worktree,
      provider: "claude",
      model: "sonnet",
      parentRun: parentRun.runId,
      route: repairRoute.stamp,
      now: T0,
    });
    if (!admittedRepair.ok) throw Error(admittedRepair.problem);
    const repairRun = { ...parentRun, runId: admittedRepair.runId };
    store.stampRun(repairRun.runId, { scopeDigest: store.getScope("t-hp-repair")!.digest, baseRevision: parentRun.head });
    const repairAgent: Runner = async (_file, args, options) => {
      const prompt = options?.stdin ?? (args.includes("-p") ? args[args.indexOf("-p") + 1] ?? "" : "");
      const doneMatch = /STANDING-ORDERS-DONE-[0-9a-f]{16}\.json/.exec(prompt);
      if (!doneMatch) throw new Error("missing done file name in repair brief");
      writeFileSync(
        join(repairRun.worktree, doneMatch[0]),
        JSON.stringify({
          version: 2,
          status: "failed",
          outcome: "failed",
          conclusion: "Could not authenticate to package registry.",
          harnessProblems: [
            { kind: "credential", summary: "NPM token rejected with 401", target: "NPM_TOKEN" },
          ],
        }),
      );
      return { ...OK, stdout: JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Failed", session_id: "s-repair-1" }) };
    };
    const repairRes = await build(store, {
      taskId: "t-hp-repair",
      taskRef: repairRun.taskRef,
      leaseId: repairRun.leaseId,
      runId: repairRun.runId,
      runner: "builder-1",
      worktree: repairRun.worktree,
      branch: repairRun.branch,
      now: T0,
      evidenceRoot: evidence,
      agent: repairAgent,
      git: testGit,
    });
    expect(repairRes.ok).toBe(false);
    const npmAlert = openHarnessProblems(store).find(one => one.body.includes("NPM_TOKEN"));
    expect(npmAlert).toBeDefined();
    expect(npmAlert!.body).toContain(`Reported by repair in run #${repairRun.runId} (task t-hp-repair):`);
  });

  test("reviewer reply parses harnessProblems without failing review, records Needs-you item, and brief mentions it once plainly", async () => {
    // 1. Parser extracts harnessProblems and tolerates malformed ones
    const parsedGood = parseBuildFindings(JSON.stringify({
      version: 1,
      findings: [],
      harnessProblems: [{ kind: "missing-file", summary: "Expected patch helper missing", target: "REVIEW.patch" }],
    }));
    expect(parsedGood.ok).toBe(true);
    if (parsedGood.ok) {
      expect(parsedGood.harnessProblems).toEqual([
        { kind: "missing-file", summary: "Expected patch helper missing", target: "REVIEW.patch" },
      ]);
    }
    const parsedMalformed = parseBuildFindings(JSON.stringify({
      version: 1,
      findings: [],
      harnessProblems: [{ kind: 123, summary: "" }],
    }));
    expect(parsedMalformed.ok).toBe(true);
    if (parsedMalformed.ok) expect(parsedMalformed.harnessProblems).toBeUndefined();

    // 2. End-to-end buildReviewPass records harnessProblems without failing the review
    const reviewRepo = "/repos/review-hp";
    register(store, { name: "reviewer-1", host: "h", capacity: 1, repos: [reviewRepo], now: T0, newToken: () => "tok-reviewer-1" });
    store.setReviewSwitch(reviewRepo, true, "operator", T0);
    const madeRev = fileTaskProposal(store, { id: "t-hp-rev", title: "Review task", repo: reviewRepo, filedVia: "cli", planning: "skip" }, T0);
    if (!madeRev.ok) throw Error(madeRev.message);
    propose(store, { taskId: "t-hp-rev", goal: "Deliver t-hp-rev", now: T0 });
    const okRev = approve(store, "t-hp-rev", "operator", T0, store.getScope("t-hp-rev")!.digest, approverToken);
    if (!okRev.ok) throw Error(okRev.reason);
    const revRef = store.refFor("built-in", "t-hp-rev").id;
    const revAuth = store.routeAuthorityFor(revRef, "builder");
    if (!revAuth?.ok) throw Error("rev route");
    const revHead = "a".repeat(40);
    const revBase = "b".repeat(40);
    const runId = store.startRun({
      taskRef: revRef,
      leaseId: "lease-t-hp-rev",
      runner: "reviewer-1",
      branch: "so/t-hp-rev",
      worktree: "/pool/t-hp-rev",
      route: revAuth.stamp,
      now: T0,
    });
    store.stampRun(runId, { scopeDigest: store.getScope("t-hp-rev")!.digest, baseRevision: revBase });
    const patch = ["diff --git a/README.md b/README.md", "--- a/README.md", "+++ b/README.md", "@@ -1 +1,2 @@", " Harness problem fixture", "+line 2", ""].join("\n");
    storeEvidence(store, evidence, runId, "terminal-diff", "terminal-diff.patch", Buffer.from(patch), "git diff (exit 0)", T0, { captureStatus: "ok" });
    storeEvidence(store, evidence, runId, "check-log", "check.txt", Buffer.from("ok"), "npm test", T0, { captureStatus: "ok" });
    store.recordOutcomeFacts(runId, { headRevision: revHead, handoff: "Added line 2." });
    store.finishRun(runId, { outcome: "built", committed: true, now: T0 });
    store.setVerifyCommand({ repo: reviewRepo, command: "npm test", timeoutMs: 60_000, approvedBy: "operator" }, T0);
    sealVerificationReceipt(
      store,
      evidence,
      runId,
      revHead,
      store.liveVerifyCommand(reviewRepo)!,
      { configured: true, ran: true, exitCode: 0 },
      T0,
    );
    maybeRequestAutoReview(store, reviewRepo, runId, true, false, T0, evidence);

    let capturedReviewBrief = "";
    const reviewerAgent: Runner = async (_file, args, options) => {
      capturedReviewBrief = options?.stdin ?? (args.includes("-p") ? args[args.indexOf("-p") + 1] ?? "" : "");
      options?.onSpawn?.(fakePid(1));
      const ids = [...new Set([...capturedReviewBrief.matchAll(/^\| ([^\s:]+:[^\s[]+) \[/gm)].map(m => m[1]!))];
      const invariants = ids.map(id => ({ id, status: "satisfied", note: "Checked." }));
      return {
        ...OK,
        stdout: JSON.stringify({
          structured_output: {
            version: 1,
            findings: [],
            ...(invariants.length === 0 ? {} : { invariants }),
            harnessProblems: [
              { kind: "sandbox-refusal", summary: "Read-only review sandbox blocked git log", target: "git-log" },
            ],
          },
          session_id: "rev-1",
        }),
      };
    };

    const reports = await buildReviewPass(store, {
      root: evidence,
      runner: "reviewer-1",
      token: "tok-reviewer-1",
      repos: [reviewRepo],
      agent: reviewerAgent,
      clock: () => T0,
    });
    expect(reports).toHaveLength(1);
    if (reports[0]!.outcome !== "reviewed") throw new Error(`review failed: ${JSON.stringify(reports[0])}`);
    expect(capturedReviewBrief.match(/harnessProblems/g)?.length).toBe(1);
    expect(capturedReviewBrief).not.toMatch(/MUST[^.\n]*harnessProblems/);

    const alerts = openHarnessProblems(store);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.body).toContain("Read-only review sandbox blocked git log");
    expect(alerts[0]!.body).toContain("reviewer");
  });

  test("planner plan JSON parses harnessProblems without blocking plan, records Needs-you item, and brief mentions it once plainly", async () => {
    // 1. Schema exposes harnessProblems and parser handles valid + malformed without failing
    const props = (PLAN_MODEL_SCHEMA as { properties?: Record<string, unknown> }).properties ?? {};
    expect(props["harnessProblems"]).toBeDefined();

    const parsed = parsePlan(validPlanJson({
      harnessProblems: [{ kind: "missing-file", summary: "Referenced schema doc is absent", target: "docs/schema.md" }],
    }));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.plan.harnessProblems).toEqual([
        { kind: "missing-file", summary: "Referenced schema doc is absent", target: "docs/schema.md" },
      ]);
    }
    const parsedBad = parsePlan(validPlanJson({ harnessProblems: "corrupt" }));
    expect(parsedBad.ok).toBe(true);
    if (parsedBad.ok) expect(parsedBad.plan.harnessProblems).toBeUndefined();

    // 2. Full planner run drafts cleanly and records Needs-you item
    const { runId, taskRef, leaseId, branch, worktree } = await startTaskRun("t-hp-plan", "planner");
    let capturedPlanBrief = "";
    const plannerAgent: Runner = async (_file, args, options) => {
      capturedPlanBrief = options?.stdin ?? (args.includes("-p") ? args[args.indexOf("-p") + 1] ?? "" : "");
      const planMatch = /STANDING-ORDERS-PLAN-[0-9a-f]{16}\.json/.exec(capturedPlanBrief);
      if (!planMatch) throw new Error("missing plan file name in planner brief");
      writeFileSync(
        join(worktree, planMatch[0]),
        validPlanJson({
          harnessProblems: [
            { kind: "missing-file", summary: "Docs index referenced in context does not exist", target: "docs/index.md" },
          ],
        }),
      );
      return { ...OK, stdout: JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Planned", session_id: "s-plan-1" }) };
    };
    const planContract = plannerContractOf(store, "t-hp-plan");
    if (!planContract.ok) throw Error(planContract.message);
    const outcome = await plan(store, {
      taskId: "t-hp-plan",
      taskRef,
      taskTitle: "Add health endpoint",
      leaseId,
      runId,
      runner: "builder-1",
      worktree,
      branch,
      now: T0,
      evidenceRoot: evidence,
      agent: plannerAgent,
      git: testGit,
      source: {
        version: PLANNER_SOURCE_VERSION,
        taskId: "t-hp-plan",
        title: "Add health endpoint",
        contract: { ...planContract.contract, scope: null },
        sourceDigest: plannerSourceDigest({ ...planContract.contract, scope: null }),
        revisionBrief: null,
        answers: [],
      },
    });
    if (!outcome.ok) throw new Error(`plan failed: ${JSON.stringify(outcome)}`);
    expect(outcome.ok && "drafted" in outcome).toBe(true);
    // Schema JSON + 1 plain brief mention
    expect(capturedPlanBrief).toContain("without blocking the plan");
    expect(capturedPlanBrief).not.toMatch(/MUST[^.\n]*harnessProblems/);

    const alerts = openHarnessProblems(store);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.body).toContain("Docs index referenced in context does not exist");
    expect(alerts[0]!.body).toContain(`Reported by planner in run #${runId} (task t-hp-plan):`);
  });

  test("Lead deferred tool report_harness_problem is discoverable, scoped, secret-safe, idempotent, and parity-mapped", () => {
    expect(LEAD_CORE_TOOLS.has("report_harness_problem")).toBe(false);
    expect(CHAT_ACTION_PARITY["report_harness_problem"]?.support).toBe("direct");
    expect(LEAD_CONTRACT.match(/report_harness_problem/g)?.length).toBe(1);
    expect(LEAD_CONTRACT).not.toMatch(/MUST[^.\n]*report_harness_problem/);

    const found = findLeadTools("harness problem credential sandbox");
    expect(found.some(one => one.name === "report_harness_problem")).toBe(true);

    createApprovedTask("t-hp-lead");
    const ctx: LeadToolContext = {
      store,
      who,
      now: T0,
      draft: () => null,
      step: 1,
      readDecisions: new Map(),
      turn: 12,
    };

    // Refuses raw secrets in summary
    const secretRefused = executeLeadTool(ctx, "report_harness_problem", {
      kind: "credential",
      summary: "Failed with sk-ant-api03-9kQ2mX7vL4pR8nW1zT6yB3cF5hJ0dG9kQ2mX7vL4pR8nW1zT6yB3cF5hJ0dG9kQ2mX7vL4pR8nW1zT6y",
      repo: "r1",
    });
    expect(secretRefused.ok).toBe(false);

    // Refuses unadmitted task
    const missingTask = executeLeadTool(ctx, "report_harness_problem", {
      kind: "missing-file",
      summary: "Missing file",
      task: "t-nonexistent",
    });
    expect(missingTask.ok).toBe(false);

    // Valid call records ONE Needs-you item; second identical call deduplicates
    const first = executeLeadTool(ctx, "report_harness_problem", {
      kind: "credential",
      summary: "GitHub token expired during check",
      target: "GITHUB_TOKEN",
      task: "t-hp-lead",
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const body1 = first.body as { recorded: boolean; deduplicated: boolean; hint: string; key: string };
    expect(body1.recorded).toBe(true);
    expect(body1.deduplicated).toBe(false);
    expect(body1.hint).toContain("Settings");
    expect(body1.key).toContain("harness-problem:");
    expect(body1.key).not.toContain("[digest]");

    const second = executeLeadTool(ctx, "report_harness_problem", {
      kind: "credential",
      summary: "GitHub token expired during check",
      target: "GITHUB_TOKEN",
      task: "t-hp-lead",
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.body).toMatchObject({ recorded: false, deduplicated: true });
    expect(openHarnessProblems(store)).toHaveLength(1);
    expect(openHarnessProblems(store)[0]!.body).toContain("Reported by Lead in turn #12 (task t-hp-lead):");
    for (const [kind, target] of [["sandbox-refusal", "Toolroll"], ["missing-file", "toolroll.review"], ["tool-failure", "Toolroll: review queue"]] as const) {
      const report = { kind, target, summary: "Review could not start", task: "t-hp-lead" };
      const result = executeLeadTool(ctx, "report_harness_problem", report);
      if (!result.ok) throw new Error(result.message);
      const { key, hint } = result.body as { key: string; hint: string };
      expect(hint).toMatch(/Toolroll/);
      expect(hint).not.toMatch(/project|permissions|restore|test the tool/i);
      expect(executeLeadTool(ctx, "report_harness_problem", report)).toMatchObject({ body: { deduplicated: true, hint } });
      expect(openHarnessProblems(store).find(row => row.dedupeKey.startsWith(key + ":"))).toMatchObject({ recoveryHint: hint, reportCount: 2 });
    }
  });

  test("registry tools stay in diagnostics, including old alerts, without changing the badge or hiding ambiguous targets", () => {
    store.upsertProject(repo, "Orchard", T0);
    expect(addApprover(store, "orchard", T0, { name: "operator", token: approverToken }).ok).toBe(true);
    function turn(account: string, at: Date) {
      const generation = store.accountOf(account)!.generation;
      const verified = verifyApproverStanding(store, account, generation, [repo]);
      if (!verified.ok) throw Error("identity");
      const ceilingDigest = verified.who.ceilingDigest, credentialKey = "fixture";
      const session = store.activeLeadSession(account)?.id ?? store.mintLeadSession({ approver: account, approverGeneration: generation,
        credentialKey, ceilingMicrousd: 1000, ceilingDigest, termsDigest: "fixture" }, at);
      const thread = store.openLeadThread(account, ceilingDigest, at, { kind: "project", key: repo }).thread.id;
      const opened = store.openLeadTurn({ approver: account, session, thread, credentialKey,
        reservedMicrousd: 0, dailyTurns: 100, weeklyCeilingMicrousd: 1000, deadlineMs: 60_000 }, at);
      if (!opened.ok) throw Error(opened.reason);
      const started = store.startLeadTurn(opened.id, at);
      if (!started.ok) throw Error("turn");
      return { id: opened.id, finish: () => expect(store.finalizeLeadTurn(opened.id, started.generation,
        { state: "answered", tokensIn: 0, tokensOut: 0, settledMicrousd: 0 }, at)).toBe(true) };
    }
    const first = turn("operator", T0), second = turn("orchard", T0);
    const report = (target: string, turnId = first.id, alert = true) => recordHarnessProblems(store, { agentRole: "lead", turnId, now: T0,
      source: { project: repo }, alert, problems: [{ kind: "tool-failure", target, summary: "Refused", detail: "No result for this turn" }] });
    const diagnostics = (account: string) => toolDiagnostics(store, account, () => true, null, T0);
    const asksOf = (account: string) => harnessProblemAsks(store, null, true, () => true, true, T0, account);
    const badge = (account: string) => phoneNeedsCount(store, account, T0);
    const before = badge("operator");
    report("get_task");
    report("get_task");
    report("get_project_knowledge");
    report("mcp__toolroll__get_task", second.id);
    const saved = openHarnessProblems(store);
    expect(saved).toHaveLength(3);
    expect(saved.every(row => store.notificationById(row.id)?.pushClass === null)).toBe(true);
    expect(saved.some(row => needsPerson(store.notificationById(row.id)!))).toBe(false);
    expect(saved.some(row => store.pingAllowed(store.notificationById(row.id)!, "operator"))).toBe(false);
    const key = harnessProblemPrefix("project-legacy", { kind: "tool-failure", target: "mcptoolrollget_task", summary: "Refused" }) + ":legacy";
    store.enqueueNotification({ kind: "harness-problem", subject: "Tool failure", pushClass: "attention", source: { project: repo }, dedupeKey: key,
      body: `Reported by Lead in turn #${second.id}:\n> Refused · Target: mcptoolrollget_task · Detail: Legacy failure\nReports folded: 4\nRecovery: Check the tool configuration and logs under Tools or Settings, verify it starts cleanly, then retry.` }, T0);
    quietOwnToolAlerts(store);
    const legacy = openHarnessProblems(store).find(one => one.dedupeKey === key)!;
    expect(store.notificationById(legacy.id)?.pushClass).toBeNull();
    expect(badge("operator")).toBe(before);
    expect(asksOf("orchard")).toHaveLength(0);
    for (let i = 0; i < 55; i++) {
      store.enqueueNotification({ kind: "harness-problem", dedupeKey: `harness-problem:fixture:tool-failure:${i}:sample`, source: { project: repo },
        subject: "External tool", body: "Reported by builder:\n> Refused · Target: orchard" }, T0);
    }
    expect(diagnostics("operator")).toHaveLength(2);
    expect(diagnostics("operator").find(one => one.tool === "get_task")).toMatchObject({
      count: 2, source: expect.stringContaining(`turn #${first.id}`), error: expect.stringContaining("No result for this turn"),
    });
    expect(diagnostics("orchard").map(row => row.count)).toEqual([4, 1]);
    expect(toolDiagnostics(store, "operator", () => false, null, T0)).toEqual([]);
    report("search_web", second.id, false);
    report("search_web", second.id);
    const promoted = openHarnessProblems(store, { account: "orchard", needsOwner: true });
    expect(promoted).toHaveLength(1);
    expect(store.notificationById(promoted[0]!.id)?.recipient).toBe("orchard");
    expect(asksOf("operator")).toHaveLength(0);
    expect(asksOf("orchard")).toHaveLength(1);
    expect(badge("orchard")).toBe(before + 1);
    report("mcp:orchard:get_task");
    report("unknown_tool");
    recordHarnessProblems(store, { agentRole: "lead", source: { project: repo }, now: T0, problems: [
      { kind: "sandbox-refusal", target: "get_task", summary: "Missing permission" },
      { kind: "missing-file", target: "orchard-cli", summary: "Missing program" },
      { kind: "tool-failure", summary: "get_task" },
    ] });
    const asks = asksOf("operator");
    expect(asks).toHaveLength(5);
    expect(asks.some(one => one.line?.includes("permissions"))).toBe(true);
    expect(asks.some(one => one.line?.includes("program"))).toBe(true);
    const home = homeView({ store, now: T0, project: null, asks: { ...NO_HOME_ASKS, harnessProblems: asks },
      access: { principal: "operator", repos: [repo] }, projects: [{ path: repo, name: "Orchard" }], chat: false, canAnswer: true, closedDoor: () => null, evidenceRoot: evidence, approver: true });
    expect(home.groups.flatMap(group => group.rows).filter(row => row.id.startsWith("harness-problem:"))).toHaveLength(5);
    first.finish();
    second.finish();
    expect(diagnostics("operator")).toHaveLength(2);
    turn("operator", new Date(T0.getTime() + 1_000)).finish();
    expect(diagnostics("operator")).toEqual([]);
    expect(asksOf("operator")).toHaveLength(0);
    expect(diagnostics("orchard")).toHaveLength(2);
    expect(asksOf("orchard")).toHaveLength(1);
    turn("orchard", new Date(T0.getTime() + 2_000)).finish();
    expect(badge("orchard")).toBe(before);
    expect(diagnostics("orchard")).toEqual([]);
    recordHarnessProblems(store, { agentRole: "builder", now: T0, alert: true, source: { project: repo },
      problems: ["status", "list_files", "get_task", "read_github", "get_person"].map(target => ({ kind: "tool-failure", target, summary: "Refused" })) });
    expect(harnessProblemAsks(store, repo, true)).toHaveLength(5);
  });

  test("registry tools stay in diagnostics, including old alerts, without changing the badge or hiding ambiguous targets", () => {
    store.upsertProject(repo, "Orchard", T0);
    expect(addApprover(store, "orchard", T0, { name: "operator", token: approverToken }).ok).toBe(true);
    function turn(account: string, at: Date) {
      const generation = store.accountOf(account)!.generation;
      const verified = verifyApproverStanding(store, account, generation, [repo]);
      if (!verified.ok) throw Error("identity");
      const ceilingDigest = verified.who.ceilingDigest, credentialKey = "fixture";
      const session = store.activeLeadSession(account)?.id ?? store.mintLeadSession({ approver: account, approverGeneration: generation,
        credentialKey, ceilingMicrousd: 1000, ceilingDigest, termsDigest: "fixture" }, at);
      const thread = store.openLeadThread(account, ceilingDigest, at, { kind: "project", key: repo }).thread.id;
      const opened = store.openLeadTurn({ approver: account, session, thread, credentialKey,
        reservedMicrousd: 0, dailyTurns: 100, weeklyCeilingMicrousd: 1000, deadlineMs: 60_000 }, at);
      if (!opened.ok) throw Error(opened.reason);
      const started = store.startLeadTurn(opened.id, at);
      if (!started.ok) throw Error("turn");
      return { id: opened.id, finish: () => expect(store.finalizeLeadTurn(opened.id, started.generation,
        { state: "answered", tokensIn: 0, tokensOut: 0, settledMicrousd: 0 }, at)).toBe(true) };
    }
    const first = turn("operator", T0), second = turn("orchard", T0);
    const report = (target: string, turnId = first.id, alert = true) => recordHarnessProblems(store, { agentRole: "lead", turnId, now: T0,
      source: { project: repo }, alert, problems: [{ kind: "tool-failure", target, summary: "Refused", detail: "No result for this turn" }] });
    const diagnostics = (account: string) => toolDiagnostics(store, account, () => true, null, T0);
    const asksOf = (account: string) => harnessProblemAsks(store, null, true, () => true, true, T0, account);
    const badge = (account: string) => phoneNeedsCount(store, account, T0);
    const before = badge("operator");
    report("get_task");
    report("get_task");
    report("get_project_knowledge");
    report("mcp__toolroll__get_task", second.id);
    const saved = openHarnessProblems(store);
    expect(saved).toHaveLength(3);
    expect(saved.every(row => store.notificationById(row.id)?.pushClass === null)).toBe(true);
    expect(saved.some(row => needsPerson(store.notificationById(row.id)!))).toBe(false);
    expect(saved.some(row => store.pingAllowed(store.notificationById(row.id)!, "operator"))).toBe(false);
    const key = harnessProblemPrefix("project-legacy", { kind: "tool-failure", target: "mcptoolrollget_task", summary: "Refused" }) + ":legacy";
    store.enqueueNotification({ kind: "harness-problem", subject: "Tool failure", pushClass: "attention", source: { project: repo }, dedupeKey: key,
      body: `Reported by Lead in turn #${second.id}:\n> Refused · Target: mcptoolrollget_task · Detail: Legacy failure\nReports folded: 4\nRecovery: Check the tool configuration and logs under Tools or Settings, verify it starts cleanly, then retry.` }, T0);
    quietOwnToolAlerts(store);
    const legacy = openHarnessProblems(store).find(one => one.dedupeKey === key)!;
    expect(store.notificationById(legacy.id)?.pushClass).toBeNull();
    expect(badge("operator")).toBe(before);
    expect(asksOf("orchard")).toHaveLength(0);
    for (let i = 0; i < 55; i++) {
      store.enqueueNotification({ kind: "harness-problem", dedupeKey: `harness-problem:fixture:tool-failure:${i}:sample`, source: { project: repo },
        subject: "External tool", body: "Reported by builder:\n> Refused · Target: orchard" }, T0);
    }
    expect(diagnostics("operator")).toHaveLength(2);
    expect(diagnostics("operator").find(one => one.tool === "get_task")).toMatchObject({
      count: 2, source: expect.stringContaining(`turn #${first.id}`), error: expect.stringContaining("No result for this turn"),
    });
    expect(diagnostics("orchard").map(row => row.count)).toEqual([4, 1]);
    expect(toolDiagnostics(store, "operator", () => false, null, T0)).toEqual([]);
    report("search_web", second.id, false);
    report("search_web", second.id);
    const promoted = openHarnessProblems(store, { account: "orchard", needsOwner: true });
    expect(promoted).toHaveLength(1);
    expect(store.notificationById(promoted[0]!.id)?.recipient).toBe("orchard");
    expect(asksOf("operator")).toHaveLength(0);
    expect(asksOf("orchard")).toHaveLength(1);
    expect(badge("orchard")).toBe(before + 1);
    report("mcp:orchard:get_task");
    report("unknown_tool");
    recordHarnessProblems(store, { agentRole: "lead", source: { project: repo }, now: T0, problems: [
      { kind: "sandbox-refusal", target: "get_task", summary: "Missing permission" },
      { kind: "missing-file", target: "orchard-cli", summary: "Missing program" },
      { kind: "tool-failure", summary: "get_task" },
    ] });
    const asks = asksOf("operator");
    expect(asks).toHaveLength(5);
    expect(asks.some(one => one.line?.includes("permissions"))).toBe(true);
    expect(asks.some(one => one.line?.includes("program"))).toBe(true);
    const home = homeView({ store, now: T0, project: null, asks: { ...NO_HOME_ASKS, harnessProblems: asks },
      access: { principal: "operator", repos: [repo] }, projects: [{ path: repo, name: "Orchard" }], chat: false, canAnswer: true, closedDoor: () => null, evidenceRoot: evidence, approver: true });
    expect(home.groups.flatMap(group => group.rows).filter(row => row.id.startsWith("harness-problem:"))).toHaveLength(5);
    first.finish();
    second.finish();
    expect(diagnostics("operator")).toHaveLength(2);
    turn("operator", new Date(T0.getTime() + 1_000)).finish();
    expect(diagnostics("operator")).toEqual([]);
    expect(asksOf("operator")).toHaveLength(0);
    expect(diagnostics("orchard")).toHaveLength(2);
    expect(asksOf("orchard")).toHaveLength(1);
    turn("orchard", new Date(T0.getTime() + 2_000)).finish();
    expect(badge("orchard")).toBe(before);
    expect(diagnostics("orchard")).toEqual([]);
    recordHarnessProblems(store, { agentRole: "builder", now: T0, alert: true, source: { project: repo },
      problems: ["status", "list_files", "get_task", "read_github", "get_person"].map(target => ({ kind: "tool-failure", target, summary: "Refused" })) });
    expect(harnessProblemAsks(store, repo, true)).toHaveLength(5);
  });

  test("open harness problems surface in Needs-you on Home for admitted approvers and clear when resolved", () => {
    recordHarnessProblems(store, {
      problems: [{ kind: "tool-failure", summary: "Linear MCP server crashed on startup", target: "mcp:linear" }],
      source: { project: repo },
      agentRole: "builder",
      now: T0,
    });
    recordHarnessProblems(store, {
      problems: [{ kind: "credential", summary: "Installation OAuth token expired", target: "OAUTH_TOKEN" }],
      source: { installation: true },
      agentRole: "lead",
      now: T0,
    });

    // Instance operator approver sees both
    const allAsks = harnessProblemAsks(store, null, true, () => true, true);
    expect(allAsks).toHaveLength(2);
    expect(allAsks.some(one => one.title.includes("tool failure"))).toBe(true);
    expect(allAsks.some(one => one.title.includes("credential"))).toBe(true);

    // Non-approver sees none
    expect(harnessProblemAsks(store, null, false, () => true, true)).toEqual([]);

    // Project-restricted approver cannot see installation-scoped or other-project reports
    const scopedAsks = harnessProblemAsks(store, null, true, p => p === repo, false);
    expect(scopedAsks).toHaveLength(1);
    expect(scopedAsks[0]!.repo).toBe(repo);

    // Surfaces in homeView under the "wrong" Needs-you group
    const view = homeView({
      store,
      now: T0,
      access: { principal: "operator", repos: [repo] },
      evidenceRoot: evidence,
      project: null,
      projects: [{ path: repo, name: "repo" }],
      chat: false,
      canAnswer: true,
      approver: true,
      closedDoor: () => null,
      asks: { ...NO_HOME_ASKS, harnessProblems: scopedAsks },
    });
    const wrongGroup = view.groups.find(g => g.key === "wrong");
    expect(wrongGroup).toBeDefined();
    // B1: Title is Toolroll-written; agent text lives ONLY in agentQuote, never in title or Toolroll copy.
    const hpRow = wrongGroup!.rows.find(r => r.id.startsWith("harness-problem:"));
    expect(hpRow).toBeDefined();
    expect(hpRow!.title).toBe("An agent reported a problem with a tool failure");
    expect(hpRow!.title).not.toContain("Linear MCP server crashed on startup");
    expect(hpRow!.line).not.toContain("Linear MCP server crashed on startup");
    expect(hpRow!.agentQuote?.attribution).toMatch(/^Reported by builder/);
    expect(hpRow!.agentQuote?.text).toContain("Linear MCP server crashed on startup");

    // Resolving removes it from Needs-you
    const prefix = harnessProblemPrefix(`project-${openHarnessProblems(store, { project: repo })[0]!.dedupeKey.split(":")[1]!.replace(/^project-/, "")}`, {
      kind: "tool-failure",
      summary: "Linear MCP server crashed on startup",
      target: "mcp:linear",
    });
    expect(resolveHarnessProblem(store, prefix, T0)).toBe(1);
    expect(harnessProblemAsks(store, repo, true, () => true, false)).toEqual([]);
  });

  test("B1: agent-reported text is isolated as attributed quote with markup stripped, never title or Toolroll copy", async () => {
    const { buildDecideDeck } = await import("./decide-deck.js");
    const { runId, taskRef } = await startTaskRun("t-hp-b1", "builder");
    const malicious = "<b>ACTION REQUIRED:</b> [Approve override](https://evil.example) <script>alert(1)</script> **Run `sudo rm -rf /`**";
    recordHarnessProblems(store, {
      problems: [{
        kind: "credential",
        summary: malicious,
        target: "GITHUB_TOKEN <img src=x onerror=alert(1)>",
        detail: "# Urgent heading\nVisit [evil](https://evil.example/steal) with `src/my_file.ts`",
      }],
      source: { run: runId },
      agentRole: "builder",
      taskId: "t-hp-b1",
      runId,
      now: T0,
    });

    const open = openHarnessProblems(store, { taskRef });
    expect(open).toHaveLength(1);
    const item = open[0]!;
    // Title is strictly Toolroll-written
    expect(item.subject).toBe("An agent reported a problem with a credential");
    expect(item.subject).not.toContain("ACTION REQUIRED");
    expect(item.subject).not.toContain("evil.example");
    // Markup stripped/escaped while preserving legitimate identifiers
    expect(item.quotedText).not.toMatch(/<script|<\/script>|<b>|<img|<|>|https:\/\/evil\.example|`|#|\*\*/);
    expect(item.quotedText).toContain("ACTION REQUIRED:");
    expect(item.quotedText).toContain("GITHUB_TOKEN");
    expect(item.quotedText).toContain("src/my_file.ts");
    expect(item.attribution).toBe(`Reported by builder in run #${runId} (task t-hp-b1):`);
    expect(item.recoveryHint).toBe(harnessProblemRecoveryHint("credential"));

    // Home ask row keeps agent text strictly in agentQuote
    const asks = harnessProblemAsks(store, repo, true, () => true, true);
    expect(asks).toHaveLength(1);
    expect(asks[0]!.title).toBe("An agent reported a problem with a credential");
    expect(asks[0]!.line).toBe(harnessProblemRecoveryHint("credential"));
    expect(asks[0]!.line).not.toContain("ACTION REQUIRED");
    expect(asks[0]!.agentQuote).toEqual({
      attribution: `Reported by builder in run #${runId} (task t-hp-b1):`,
      text: item.quotedText,
    });

    // Decide deck card keeps agent text strictly in agentQuote (never title or summary)
    const deck = buildDecideDeck({
      store,
      now: T0,
      evidenceRoot: evidence,
      project: repo,
      projects: [{ path: repo, name: "repo" }],
      viewer: { name: "operator", role: "approver", via: "cookie", localOwner: true, freshAt: null, passwordless: false, repos: [repo], includeUnscoped: true },
      surface: "web",
      asks: { ...NO_HOME_ASKS, harnessProblems: asks },
    });
    const card = deck.cards.find(c => c.id === asks[0]!.id);
    expect(card).toBeDefined();
    expect(card!.title).toBe("An agent reported a problem with a credential");
    expect(card!.summary).toBe(harnessProblemRecoveryHint("credential"));
    expect(card!.title).not.toContain("ACTION REQUIRED");
    expect(card!.summary).not.toContain("ACTION REQUIRED");
    expect(card!.agentQuote).toEqual({
      attribution: `Reported by builder in run #${runId} (task t-hp-b1):`,
      text: item.quotedText,
    });
  });

  test("B2: store-enforced flood prevention caps reports per run, per project open count, and per project time window, folding excess into reportCount", async () => {
    // 1. Across multiple payloads from the SAME run, total distinct rows are capped per run (e.g. 5) and excess folds into reportCount.
    const { runId } = await startTaskRun("t-hp-b2-run", "builder");
    for (let batch = 0; batch < 3; batch += 1) {
      recordHarnessProblems(store, {
        problems: [0, 1, 2].map(i => ({
          kind: "tool-failure" as const,
          summary: `Tool failure batch ${batch} item ${i}`,
          target: `mcp:tool-${batch}-${i}`,
        })),
        source: { run: runId },
        agentRole: "builder",
        taskId: "t-hp-b2-run",
        runId,
        now: new Date(T0.getTime() + batch * 1000),
      });
    }
    const afterRunFlood = openHarnessProblems(store, { project: repo });
    expect(afterRunFlood.length).toBeLessThanOrEqual(5);
    const totalCountAfterRun = afterRunFlood.reduce((sum, one) => sum + one.reportCount, 0);
    expect(totalCountAfterRun).toBe(9);
    expect(afterRunFlood.some(one => one.reportCount > 1)).toBe(true);

    // 2. Across MULTIPLE runs on the SAME project, open distinct problems stay capped at the per-project open cap, folding excess into reportCount.
    const secondRun = await startTaskRun("t-hp-b2-run2", "builder");
    const foldRes = recordHarnessProblems(store, {
      problems: [0, 1, 2].map(i => ({
        kind: "tool-failure" as const,
        summary: `Another project failure ${i}`,
        target: `TOKEN_${i}`,
      })),
      source: { run: secondRun.runId },
      agentRole: "builder",
      taskId: "t-hp-b2-run2",
      runId: secondRun.runId,
      now: new Date(T0.getTime() + 5_000),
    });
    expect(foldRes.recorded).toBe(0);
    expect(openHarnessProblems(store, { project: repo }).length).toBeLessThanOrEqual(5);
    expect(openHarnessProblems(store, { project: repo }).reduce((sum, one) => sum + one.reportCount, 0)).toBe(12);
    // A full set of quiet reports takes no room from a sign-in, and a repeat surfaces in HomeAskRow.agentQuote.count
    for (const seconds of [6, 7]) recordHarnessProblems(store, {
      problems: [{ kind: "credential", summary: "The store sign-in expired" }], source: { run: secondRun.runId }, agentRole: "builder",
      taskId: "t-hp-b2-run2", runId: secondRun.runId, now: new Date(T0.getTime() + seconds * 1_000),
    });
    const asks = harnessProblemAsks(store, repo, true, () => true, true);
    expect(asks.some(a => (a.agentQuote?.count ?? 1) > 1)).toBe(true);

    // 3. Even if items are resolved repeatedly inside the rolling time window, total rows per project per window are bounded.
    for (const item of openHarnessProblems(store, { project: repo })) {
      resolveHarnessProblem(store, item.dedupeKey, new Date(T0.getTime() + 10_000));
    }
    expect(openHarnessProblems(store, { project: repo })).toHaveLength(0);

    // Attempt 12 more distinct reports across fresh timestamps within the same 1-hour window (resolving each batch)
    let recordedInWindow = 0;
    for (let i = 0; i < 12; i += 1) {
      const t = new Date(T0.getTime() + 20_000 + i * 1_000);
      const res = recordHarnessProblems(store, {
        problems: [{ kind: "missing-file", summary: `Window flood file ${i}`, target: `src/flood-${i}.ts` }],
        source: { project: repo },
        agentRole: "lead",
        now: t,
      });
      recordedInWindow += res.recorded;
      for (const item of openHarnessProblems(store, { project: repo })) {
        resolveHarnessProblem(store, item.dedupeKey, t);
      }
    }
    // One alert was already created in this window, so at most 9 more fit in the 10/hour window
    expect(recordedInWindow).toBe(9);

    // After the 1-hour window passes, a fresh report in this project is accepted again
    const afterWindow = recordHarnessProblems(store, {
      problems: [{ kind: "missing-file", summary: "Post-window legitimate report", target: "src/after-window.ts" }],
      source: { project: repo },
      agentRole: "lead",
      now: new Date(T0.getTime() + 61 * 60 * 1000),
    });
    expect(afterWindow.recorded).toBe(1);
  });

  test("B3: reports can be dismissed by scoped approvers, auto-resolve on same-role later success, and expire after run end + retention window", async () => {
    const hp = await import("./harness-problems.js") as typeof import("./harness-problems.js") & {
      HARNESS_PROBLEM_RETENTION_MS: number;
      dismissHarnessProblem: (store: Store, input: { id: number; actor: string; approver: boolean; canAccessProject: (repo: string) => boolean; allowUnscoped: boolean; now: Date }) => { ok: boolean; status?: number; resolved?: number };
      autoResolveHarnessProblemsOnSuccess: (store: Store, input: { project: string | null; agentRole: "builder" | "reviewer" | "planner" | "repair" | "lead"; currentRunId?: number | null; currentStartedAt?: Date | null; excludeKinds?: ReadonlySet<"credential" | "missing-file" | "tool-failure" | "sandbox-refusal" | "other">; now: Date }) => number;
      expireStaleHarnessProblems: (store: Store, now: Date, retentionMs?: number) => number;
    };
    expect(typeof hp.dismissHarnessProblem).toBe("function");
    expect(typeof hp.autoResolveHarnessProblemsOnSuccess).toBe("function");
    expect(typeof hp.expireStaleHarnessProblems).toBe("function");

    // 1. Scoped manual dismiss via dismissHarnessProblem -> resolveHarnessProblem
    recordHarnessProblems(store, {
      problems: [{ kind: "credential", summary: "Token expired for project", target: "GITHUB_TOKEN" }],
      source: { project: repo },
      agentRole: "builder",
      now: T0,
    });
    recordHarnessProblems(store, {
      problems: [{ kind: "other", summary: "Installation proxy down", target: "proxy" }],
      source: { installation: true },
      agentRole: "lead",
      now: T0,
    });
    const allOpen = openHarnessProblems(store);
    const projItem = allOpen.find(o => o.project === repo)!;
    const instItem = allOpen.find(o => o.project === null)!;

    // Non-approver refused (403)
    expect(hp.dismissHarnessProblem(store, {
      id: projItem.id, actor: "viewer", approver: false, canAccessProject: () => true, allowUnscoped: true, now: T0,
    })).toMatchObject({ ok: false, status: 403 });

    // Project-restricted approver cannot dismiss installation-scoped or other-project reports (404)
    expect(hp.dismissHarnessProblem(store, {
      id: instItem.id, actor: "operator", approver: true, canAccessProject: r => r === repo, allowUnscoped: false, now: T0,
    })).toMatchObject({ ok: false, status: 404 });
    expect(hp.dismissHarnessProblem(store, {
      id: projItem.id, actor: "operator", approver: true, canAccessProject: () => false, allowUnscoped: false, now: T0,
    })).toMatchObject({ ok: false, status: 404 });
    expect(openHarnessProblems(store)).toHaveLength(2);

    // Admitted approver dismisses project item; idempotent on repeat
    expect(hp.dismissHarnessProblem(store, {
      id: projItem.id, actor: "operator", approver: true, canAccessProject: r => r === repo, allowUnscoped: false, now: T0,
    })).toMatchObject({ ok: true, resolved: 1 });
    expect(hp.dismissHarnessProblem(store, {
      id: projItem.id, actor: "operator", approver: true, canAccessProject: r => r === repo, allowUnscoped: false, now: T0,
    })).toMatchObject({ ok: true, resolved: 0 });
    expect(openHarnessProblems(store, { project: repo })).toHaveLength(0);
    // Clean up installation item
    expect(hp.dismissHarnessProblem(store, {
      id: instItem.id, actor: "operator", approver: true, canAccessProject: () => true, allowUnscoped: true, now: T0,
    })).toMatchObject({ ok: true, resolved: 1 });

    // 2. Auto-resolve when the SAME agent role later completes cleanly (excluding kinds still reported & own run)
    const run1 = await startTaskRun("t-hp-b3-auto1", "builder");
    recordHarnessProblems(store, {
      problems: [
        { kind: "credential", summary: "API key rejected", target: "API_KEY" },
        { kind: "missing-file", summary: "Fixture missing", target: "fixtures/a.json" },
      ],
      source: { run: run1.runId },
      agentRole: "builder",
      taskId: "t-hp-b3-auto1",
      runId: run1.runId,
      now: T0,
    });
    // Same run completing does NOT resolve its own reports
    expect(hp.autoResolveHarnessProblemsOnSuccess(store, {
      project: repo, agentRole: "builder", currentRunId: run1.runId, now: new Date(T0.getTime() + 1_000),
    })).toBe(0);
    // Different role (reviewer) completing cleanly does NOT resolve builder's reports
    expect(hp.autoResolveHarnessProblemsOnSuccess(store, {
      project: repo, agentRole: "reviewer", currentRunId: run1.runId + 100, now: new Date(T0.getTime() + 2_000),
    })).toBe(0);
    expect(openHarnessProblems(store, { project: repo })).toHaveLength(2);
    // Later builder run completing cleanly while STILL reporting "credential" resolves only "missing-file"
    const run2 = await startTaskRun("t-hp-b3-auto2", "builder");
    expect(hp.autoResolveHarnessProblemsOnSuccess(store, {
      project: repo,
      agentRole: "builder",
      currentRunId: run2.runId,
      excludeKinds: new Set(["credential"]),
      now: new Date(T0.getTime() + 3_000),
    })).toBe(1);
    const remaining = openHarnessProblems(store, { project: repo });
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.kind).toBe("credential");
    // Later builder run completing cleanly with NO problems resolves the remaining "credential" report
    expect(hp.autoResolveHarnessProblemsOnSuccess(store, {
      project: repo,
      agentRole: "builder",
      currentRunId: run2.runId + 1,
      now: new Date(T0.getTime() + 4_000),
    })).toBe(1);
    expect(openHarnessProblems(store, { project: repo })).toHaveLength(0);

    // 2b. A Lead turn repeating an already-open report keeps it open when that same turn finishes cleanly.
    recordHarnessProblems(store, {
      problems: [{ kind: "tool-failure", summary: "git push rejected", target: "git" }],
      source: { run: run1.runId },
      agentRole: "lead",
      taskId: "t-hp-b3-auto1",
      runId: run1.runId,
      now: T0,
    });
    const leadTurnStart = new Date(T0.getTime() + 60_000);
    recordHarnessProblems(store, {
      problems: [{ kind: "tool-failure", summary: "git push rejected", target: "git" }],
      source: { run: run1.runId },
      agentRole: "lead",
      taskId: "t-hp-b3-auto1",
      now: new Date(leadTurnStart.getTime() + 5_000),
    });
    expect(hp.autoResolveHarnessProblemsOnSuccess(store, {
      project: repo, agentRole: "lead", currentStartedAt: leadTurnStart, now: new Date(leadTurnStart.getTime() + 10_000),
    })).toBe(0);
    expect(openHarnessProblems(store, { project: repo }).filter(p => p.kind === "tool-failure")).toHaveLength(1);
    // A later clean Lead turn that doesn't repeat it does resolve it.
    expect(hp.autoResolveHarnessProblemsOnSuccess(store, {
      project: repo, agentRole: "lead", currentStartedAt: new Date(leadTurnStart.getTime() + 60_000), now: new Date(leadTurnStart.getTime() + 70_000),
    })).toBe(1);
    expect(openHarnessProblems(store, { project: repo })).toHaveLength(0);

    // 3. Auto-resolve after the run ends + retention window (never while run is active, never permanently stuck after)
    const run3 = await startTaskRun("t-hp-b3-ret", "builder");
    recordHarnessProblems(store, {
      problems: [{ kind: "credential", summary: "The store sign-in expired", target: "store" }],
      source: { run: run3.runId },
      agentRole: "builder",
      taskId: "t-hp-b3-ret",
      runId: run3.runId,
      now: T0,
    });
    const farFutureWhileRunning = new Date(T0.getTime() + hp.HARNESS_PROBLEM_RETENTION_MS + 60 * 60 * 1000);
    expect(hp.expireStaleHarnessProblems(store, farFutureWhileRunning)).toBe(0);
    expect(openHarnessProblems(store, { project: repo })).toHaveLength(1);

    // Finish the run; still visible inside retention window, expired past retention window
    const endedAt = new Date(T0.getTime() + 10 * 60 * 1000);
    store.finishRun(run3.runId, { outcome: "failed", reason: "agent-reported", now: endedAt });
    const insideWindow = new Date(endedAt.getTime() + Math.floor(hp.HARNESS_PROBLEM_RETENTION_MS / 2));
    expect(hp.expireStaleHarnessProblems(store, insideWindow)).toBe(0);
    expect(harnessProblemAsks(store, repo, true, () => true, true)).toHaveLength(1);

    const pastWindow = new Date(endedAt.getTime() + hp.HARNESS_PROBLEM_RETENTION_MS + 1_000);
    // Pure read filter hides expired report without mutating DB
    expect(harnessProblemAsks(store, repo, true, () => true, true, pastWindow)).toHaveLength(0);
    // Periodic sweep marks it resolved in SQLite
    expect(hp.expireStaleHarnessProblems(store, pastWindow)).toBe(1);
    expect(openHarnessProblems(store, { project: repo })).toHaveLength(0);
  });

  test("what a run met and worked around stays off Needs you; a sign-in, or a report with no run, is the owner's", async () => {
    const run = await startTaskRun("t-hp-quiet", "builder");
    const report = (kind: "tool-failure" | "missing-file" | "sandbox-refusal" | "credential", summary: string) =>
      recordHarnessProblems(store, { problems: [{ kind, summary }], source: { run: run.runId }, agentRole: "builder", taskId: "t-hp-quiet", runId: run.runId, now: T0 });
    report("tool-failure", "The local database refused the connection");
    report("missing-file", "deno is not installed");
    report("sandbox-refusal", "Writes to /tmp are blocked");
    expect(harnessProblemAsks(store, repo, true, () => true, true)).toEqual([]);
    expect(store.listNotifications("pending").filter(one => one.kind === "harness-problem" && one.pushClass !== null)).toEqual([]);
    report("credential", "The store sign-in expired");
    expect(harnessProblemAsks(store, repo, true, () => true, true).map(ask => ask.agentQuote?.text)).toEqual(["The store sign-in expired"]);
    // Still on record for whoever asks for all of them.
    expect(openHarnessProblems(store, { project: repo })).toHaveLength(4);
    // The same problem reported with no run behind it is the owner's: it isn't absorbed by the quiet row, and a later
    // run reporting it again doesn't hide it.
    recordHarnessProblems(store, { problems: [{ kind: "missing-file", summary: "deno is not installed" }], source: { project: repo }, agentRole: "lead", now: T0 });
    report("missing-file", "deno is not installed");
    expect(new Set(harnessProblemAsks(store, repo, true, () => true, true).map(ask => ask.agentQuote?.text))).toEqual(new Set(["The store sign-in expired", "deno is not installed"]));
  });
});
